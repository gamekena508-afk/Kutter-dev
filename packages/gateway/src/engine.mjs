import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath, stat, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CatalogCache } from './optimization.mjs';
import {
  ChatCompletionsAdapter,
  ResponsesAdapter,
  ModelCapabilityMatrix,
  ProviderError,
  ERROR_CODES,
  executeWithProviderPolicy
} from './provider-adapters.mjs';
import {
  ToolRegistry,
  createDefaultToolRegistry,
  registerNativeWorkspaceTools,
  NATIVE_POLICY_DESCRIPTORS,
  NATIVE_TOOL_NAMES
} from './tool-registry.mjs';
import {
  MODES,
  PERMISSIONS,
  READ_ONLY_MODES,
  MODE_PROFILES,
  PERMISSION_PROFILES,
  EXECUTION_MATRIX_V081,
  POLICY_ERROR_CODES,
  migrateLegacyExecution,
  normalizePolicyExecution,
  getModeProfile,
  getPermissionProfile,
  resolveEffectivePolicy,
  composeExecutionSystemPrompt,
  assessActionRisk,
  evaluateToolPolicy,
  computeSubagentPolicy,
  createApprovalGrant,
  validateApprovalGrant,
  revalidatePendingGrants,
  canonicalArgsHash
} from './execution-policy.mjs';
import { ToolExecutor } from './tool-executor.mjs';
import {
  AgentLoop,
  formatToolResultForModel,
  pruneWorkingContextPreservingPairs
} from './agent-loop.mjs';
import {
  JobManager,
  JOB_STATES,
  ACTIVE_EXECUTION_STATES,
  REATTACHABLE_STATES,
  TERMINAL_STATES
} from './job-manager.mjs';
import {
  parseSkillMarkdown,
  parseConfiguredSkillDirs,
  discoverSkillsCatalog,
  loadSkillBody,
  loadSkillReference,
  formatSkillMetadataIndex,
  selectFilesystemSkillsForTurn,
  discoverScopedInstructions,
  registerSkillLoaderTool
} from './skills-runtime.mjs';
import {
  GoalStore,
  GOAL_STATUSES,
  CRITERION_KINDS,
  DEFAULT_GOAL_BUDGETS,
  normalizeGoalBudgets,
  normalizeCriteria,
  parseSlashCommand,
  captureWorkspaceSnapshot,
  compareSnapshots,
  verifyAcceptanceCriteria,
  formatGoalContextBlock,
  formatGoalStatusReport,
  goalRequiresMutation,
  runGoalCycle
} from './goal-runtime.mjs';
import {
  SUBAGENT_ROLES,
  READONLY_SUBAGENT_ROLES,
  MAX_SUBAGENT_DEPTH,
  DEFAULT_SUBAGENT_BUDGETS,
  withResourceLock,
  normalizeSubagentRole,
  resolveSubagentPolicy,
  checkModelSupportsTools,
  createScopedSubagentRegistry,
  runSubagent,
  registerDelegationTool
} from './subagent-runtime.mjs';
import {
  isPathContained,
  resolveWorkspaceFile,
  resolveWorkspaceDir,
  ExecutionLogStore,
  readFileTool,
  writeFileTool,
  editFileTool,
  applyPatchTool,
  runScriptTool,
  runCommandTool,
  runPackageScriptTool,
  screenshotTool,
  analyzeImageTool,
  listFilesTool,
  findFilesTool,
  searchTextTool,
  readLogsTool,
  searchLogsTool,
  webSearchTool,
  webFetchTool,
  gitStatusTool,
  gitDiffTool,
  compareFilesTool,
  computeUnifiedDiff,
  applyUnifiedPatch,
  extractPdfText,
  resolveNpmCliPath,
  resolvePythonExecutable
} from './native-tools.mjs';

export {
  ToolRegistry,
  createDefaultToolRegistry,
  registerNativeWorkspaceTools,
  MODES,
  PERMISSIONS,
  READ_ONLY_MODES,
  MODE_PROFILES,
  PERMISSION_PROFILES,
  EXECUTION_MATRIX_V081,
  POLICY_ERROR_CODES,
  migrateLegacyExecution,
  normalizePolicyExecution,
  getModeProfile,
  getPermissionProfile,
  resolveEffectivePolicy,
  composeExecutionSystemPrompt,
  assessActionRisk,
  evaluateToolPolicy,
  computeSubagentPolicy,
  createApprovalGrant,
  validateApprovalGrant,
  revalidatePendingGrants,
  canonicalArgsHash,
  NATIVE_POLICY_DESCRIPTORS,
  NATIVE_TOOL_NAMES,
  ToolExecutor,
  AgentLoop,
  formatToolResultForModel,
  pruneWorkingContextPreservingPairs,
  JobManager,
  JOB_STATES,
  ACTIVE_EXECUTION_STATES,
  REATTACHABLE_STATES,
  TERMINAL_STATES,
  parseSkillMarkdown,
  parseConfiguredSkillDirs,
  discoverSkillsCatalog,
  loadSkillBody,
  loadSkillReference,
  formatSkillMetadataIndex,
  selectFilesystemSkillsForTurn,
  discoverScopedInstructions,
  registerSkillLoaderTool,
  GoalStore,
  GOAL_STATUSES,
  CRITERION_KINDS,
  DEFAULT_GOAL_BUDGETS,
  normalizeGoalBudgets,
  normalizeCriteria,
  parseSlashCommand,
  captureWorkspaceSnapshot,
  compareSnapshots,
  verifyAcceptanceCriteria,
  formatGoalContextBlock,
  formatGoalStatusReport,
  goalRequiresMutation,
  runGoalCycle,
  SUBAGENT_ROLES,
  READONLY_SUBAGENT_ROLES,
  MAX_SUBAGENT_DEPTH,
  DEFAULT_SUBAGENT_BUDGETS,
  withResourceLock,
  normalizeSubagentRole,
  resolveSubagentPolicy,
  checkModelSupportsTools,
  createScopedSubagentRegistry,
  runSubagent,
  registerDelegationTool,
  isPathContained,
  ExecutionLogStore,
  computeUnifiedDiff,
  applyUnifiedPatch,
  extractPdfText,
  resolveNpmCliPath,
  resolvePythonExecutable
};

export const HARNESS_CONTEXT_LIMITS = Object.freeze({
  maxMessages: 30,
  maxMessageChars: 20000,
  maxUserDraftAndAttachmentsChars: 20000,
  historyBudgetChars: 24000,
  maxHistoryMessages: 16,
  optionalMemoryBudgetChars: 6000,
  recallBudgetChars: 6000
});
const positiveInt = value => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
const advertisedContext = item => {
  if (!item || typeof item !== 'object') return null;
  for (const candidate of [
    item?.capabilities?.contextWindow,
    item?.capabilities?.context_window,
    item?.capabilities?.contextLength,
    item?.capabilities?.context_length,
    item?.context_window,
    item?.context_length,
    item?.contextWindow,
    item?.max_context_tokens
  ]) {
    const parsed = positiveInt(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
};
const advertisedMaxOutput = item => {
  if (!item || typeof item !== 'object') return null;
  for (const candidate of [
    item?.capabilities?.maxOutput,
    item?.capabilities?.max_output,
    item?.capabilities?.maxOutputTokens,
    item?.capabilities?.max_output_tokens,
    item?.max_output_tokens,
    item?.maxOutput
  ]) {
    const parsed = positiveInt(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
};
function resolveContextInfo(candidate, found) {
  const verified = positiveInt(candidate?.contextVerified);
  const liveCtx = advertisedContext(found);
  const catalogCtx = positiveInt(candidate?.context);
  let context = null;
  let contextSource = 'unavailable';
  if (verified !== null) {
    context = verified;
    contextSource = 'verified';
  } else if (liveCtx !== null) {
    context = liveCtx;
    contextSource = 'advertised';
  } else if (catalogCtx !== null) {
    context = catalogCtx;
    contextSource = 'local-catalog';
  }
  const liveOut = advertisedMaxOutput(found);
  const catalogOut = positiveInt(candidate?.maxOutput);
  let maxOutput = null;
  let maxOutputSource = 'unavailable';
  if (liveOut !== null) {
    maxOutput = liveOut;
    maxOutputSource = 'advertised';
  } else if (catalogOut !== null) {
    maxOutput = catalogOut;
    maxOutputSource = 'local-catalog';
  }
  return { context, contextSource, maxOutput, maxOutputSource };
}

const allowedEffort = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking']);
// Router capability metadata declares format, not measured thinking quality.
// Prefer explicit thinkingLevels advertised by the local router; otherwise keep
// conservative OpenAI-style choices only when provider advertises openai format.
const advertisedStreamUsage=item=>item?.capabilities?.streamUsage===true||Array.isArray(item?.supported_parameters)&&item.supported_parameters.includes('stream_options');
const advertisedEffort = item => {
  if (item?.capabilities?.reasoning !== true) return [];
  if (Array.isArray(item?.capabilities?.thinkingLevels)) {
    return [...new Set(item.capabilities.thinkingLevels.filter(x => allowedEffort.has(x)))];
  }
  return item?.capabilities?.thinkingFormat === 'openai' ? ['low', 'medium', 'high'] : [];
};
const safeModel = new RegExp('^[A-Za-z0-9_@./:+-]{1,160}$');
const safeID = /^[a-zA-Z0-9][\w.:-]{0,127}$/;
export function normalizeExecution(value = {}) {
  return normalizePolicyExecution(value);
}
export function toolDecision(name, execution = {}, context = {}) {
  const descriptor = Object.hasOwn(NATIVE_POLICY_DESCRIPTORS, name)
    ? NATIVE_POLICY_DESCRIPTORS[name]
    : { name: String(name || ''), category: 'unknown', sideEffects: true, capabilities: [] };
  return evaluateToolPolicy(descriptor, normalizeExecution(execution), context).decision;
}
export class ToolPolicy {
  constructor(workspace, runtimeContext = {}) {
    this.workspace = resolve(workspace);
    this.pending = new Map();
    this.tasks = new Map();
    this.logStore = new ExecutionLogStore();
    this.artifactStore = new Map();
    this.runtimeContext = runtimeContext || {};
  }
  async resolveFile(input, allowNew = false, options = {}) {
    return await resolveWorkspaceFile(this.workspace, input, { allowNew, ...options });
  }
  async resolveDir(input = '.') {
    return await resolveWorkspaceDir(this.workspace, input);
  }
  revalidatePending(execution = {}, { isolated = false, parentCeiling = null } = {}) {
    return revalidatePendingGrants(this.pending, execution, {
      descriptorFor: grant =>
        Object.hasOwn(NATIVE_POLICY_DESCRIPTORS, grant.name)
          ? NATIVE_POLICY_DESCRIPTORS[grant.name]
          : { name: grant.name, source: grant.source || 'native', category: 'unknown', sideEffects: true },
      isolated,
      parentCeiling
    });
  }
  policySnapshot(execution, runtimeCtx = {}) {
    const merged = { ...this.runtimeContext, ...runtimeCtx };
    const policyRevision = typeof merged.getPolicyRevision === 'function'
      ? merged.getPolicyRevision()
      : merged.policyRevision ?? null;
    const latestExecution = typeof merged.getExecution === 'function' ? merged.getExecution() : execution;
    return { merged, policyRevision, execution: normalizeExecution(latestExecution) };
  }
  revalidateBeforeEffect(name, args, expected, runtimeCtx = {}, { approved = false } = {}) {
    const { merged, policyRevision, execution } = this.policySnapshot(expected.execution, runtimeCtx);
    if (expected.policyRevision !== null && policyRevision !== expected.policyRevision) {
      const err = new Error('Execution policy revision changed before effect');
      err.code = 'POLICY_CHANGED';
      throw err;
    }
    if (execution.mode !== expected.execution.mode || execution.permission !== expected.execution.permission) {
      const err = new Error('Execution policy changed before effect');
      err.code = 'POLICY_CHANGED';
      throw err;
    }
    const decision = evaluateToolPolicy(NATIVE_POLICY_DESCRIPTORS[name], execution, {
      args,
      isolated: merged.isolated === true,
      parentCeiling: merged.parentCeiling ?? null,
      sessionId: merged.sessionId ?? null,
      workspace: this.workspace,
      policyRevision
    });
    if (decision.decision === 'deny' || (decision.decision === 'ask' && !approved)) {
      const err = new Error(decision.reason || 'Execution policy no longer permits this effect');
      err.code = decision.reasonCode || 'policy_denied';
      throw err;
    }
    return true;
  }
  async prepare(name, args = {}, execution = {}, runtimeCtx = {}) {
    if (!Object.hasOwn(NATIVE_POLICY_DESCRIPTORS, name)) throw new Error('Unknown tool');
    const normalized = normalizeExecution(execution);
    const snapshot = this.policySnapshot(normalized, runtimeCtx);
    const expected = { execution: snapshot.execution, policyRevision: snapshot.policyRevision };
    const descriptor = NATIVE_POLICY_DESCRIPTORS[name];
    const evalRes = evaluateToolPolicy(descriptor, normalized, {
      args,
      isolated: snapshot.merged.isolated === true,
      parentCeiling: snapshot.merged.parentCeiling ?? null,
      sessionId: snapshot.merged.sessionId ?? null,
      workspace: this.workspace,
      policyRevision: snapshot.policyRevision
    });
    if (evalRes.decision === 'deny') {
      // Preserve explicit path containment/security error semantics for out-of-workspace / sensitive paths
      if (['read_file', 'write_file', 'edit_file', 'apply_patch'].includes(name) && typeof args?.path === 'string') {
        await this.resolveFile(args.path, name === 'write_file', {
          createParentDirs: name === 'write_file' && args.createDirs === true
        });
      }
      return { status: 'denied', reason: evalRes.reason || 'Execution policy forbids this action', reasonCode: evalRes.reasonCode };
    }
    if (['write_file', 'edit_file', 'apply_patch'].includes(name)) {
      await this.resolveFile(args.path, name === 'write_file', {
        createParentDirs: name === 'write_file' && args.createDirs === true
      });
    }
    if (evalRes.decision === 'ask') {
      const grant = createApprovalGrant({
        sessionId: snapshot.merged.sessionId ?? null,
        name,
        args,
        source: 'native',
        workspace: this.workspace,
        policyRevision: snapshot.policyRevision,
        mode: normalized.mode,
        permission: normalized.permission,
        ttlMs: 120000
      });
      this.pending.set(grant.id, grant);
      return {
        status: 'approval_required',
        id: grant.id,
        reasonCode: evalRes.reasonCode,
        policyRevision: grant.policyRevision,
        argsHash: grant.argsHash,
        expiresAt: grant.expiresAt,
        description: `${name}: ${JSON.stringify(args).slice(0, 250)}`
      };
    }
    try {
      this.revalidateBeforeEffect(name, args, expected, runtimeCtx);
      const beforeEffect = () => this.revalidateBeforeEffect(name, args, expected, runtimeCtx);
      return { status: 'completed', output: await this.execute(name, args, { ...snapshot.merged, ...runtimeCtx, beforeEffect }) };
    } catch (err) {
      if (err?.code === 'POLICY_CHANGED' || ['policy_denied', 'isolation_unavailable'].includes(err?.code)) {
        return { status: 'denied', reason: String(err.message), reasonCode: err.code === 'POLICY_CHANGED' ? 'policy_denied' : err.code };
      }
      throw err;
    }
  }
  async confirm(id, approved, execution = {}, runtimeCtx = {}) {
    const request = this.pending.get(id);
    this.pending.delete(id);
    if (!request || request.expiresAt < Date.now()) throw new Error('Approval expired');
    if (approved !== true) return {
      status: 'denied',
      reason: approved === false ? 'Operator denied tool approval' : 'Tool approval was not granted',
      reasonCode: approved === false ? 'operator_denied' : 'approval_not_granted'
    };
    const normalized = normalizeExecution(execution);
    const snapshot = this.policySnapshot(normalized, runtimeCtx);
    if (request.policyRevision !== null && snapshot.policyRevision !== request.policyRevision) {
      return { status: 'denied', reason: 'Execution policy revision changed since approval', reasonCode: 'policy_denied' };
    }
    if (snapshot.execution.mode !== normalized.mode || snapshot.execution.permission !== normalized.permission) {
      return { status: 'denied', reason: 'Execution policy changed since approval', reasonCode: 'policy_denied' };
    }
    const grantCheck = validateApprovalGrant(request, {
      sessionId: runtimeCtx.sessionId ?? this.runtimeContext?.sessionId ?? null,
      toolName: request.name,
      args: request.args,
      workspace: this.workspace,
      policyRevision: snapshot.policyRevision,
      mode: normalized.mode,
      permission: normalized.permission,
      nonce: request.nonce
    });
    if (!grantCheck.valid) {
      return { status: 'denied', reason: grantCheck.reason || 'Approval grant invalidated' };
    }
    const evalRes = evaluateToolPolicy(
      Object.hasOwn(NATIVE_POLICY_DESCRIPTORS, request.name)
        ? NATIVE_POLICY_DESCRIPTORS[request.name]
        : { name: request.name, category: 'unknown', sideEffects: true },
      normalized,
      {
        args: request.args,
        isolated: snapshot.merged.isolated === true,
        parentCeiling: snapshot.merged.parentCeiling ?? null,
        sessionId: snapshot.merged.sessionId ?? null,
        workspace: this.workspace,
        policyRevision: snapshot.policyRevision
      }
    );
    if (evalRes.decision === 'deny') {
      return { status: 'denied', reason: evalRes.reason || 'Execution policy forbids this action' };
    }
    try {
      const expected = { execution: normalized, policyRevision: snapshot.policyRevision };
      this.revalidateBeforeEffect(request.name, request.args, expected, runtimeCtx, { approved: true });
      const beforeEffect = () => this.revalidateBeforeEffect(request.name, request.args, expected, runtimeCtx, { approved: true });
      return { status: 'completed', output: await this.execute(request.name, request.args, { ...snapshot.merged, ...runtimeCtx, beforeEffect }) };
    } catch (err) {
      if (err?.code === 'POLICY_CHANGED' || ['policy_denied', 'isolation_unavailable'].includes(err?.code)) {
        return { status: 'denied', reason: String(err.message), reasonCode: err.code === 'POLICY_CHANGED' ? 'policy_denied' : err.code };
      }
      throw err;
    }
  }
  async execute(name, args = {}, runtimeCtx = {}) {
    const ctx = {
      ...this.runtimeContext,
      logStore: this.logStore,
      artifactStore: this.artifactStore,
      ...runtimeCtx
    };
    switch (name) {
      case 'read_file':
        return await readFileTool(this.workspace, args);
      case 'write_file':
        return await writeFileTool(this.workspace, args, ctx);
      case 'edit_file':
        return await editFileTool(this.workspace, args, ctx);
      case 'apply_patch':
        return await applyPatchTool(this.workspace, args, ctx);
      case 'run_script':
        return await runScriptTool(this.workspace, args, ctx);
      case 'run_command':
        return await runCommandTool(this.workspace, args, ctx);
      case 'run_test':
        return await runPackageScriptTool(this.workspace, 'test', args, ctx);
      case 'screenshot':
        return await screenshotTool(args, ctx);
      case 'analyze_image':
        return await analyzeImageTool(this.workspace, args, ctx);
      case 'list_files':
        return await listFilesTool(this.workspace, args);
      case 'find_files':
        return await findFilesTool(this.workspace, args);
      case 'search_text':
        return await searchTextTool(this.workspace, args);
      case 'read_logs':
        return await readLogsTool(this.workspace, args, ctx);
      case 'search_logs':
        return await searchLogsTool(this.workspace, args, ctx);
      case 'web_search':
        return await webSearchTool(args, ctx);
      case 'web_fetch':
        return await webFetchTool(args, ctx);
      case 'git_status':
        return await gitStatusTool(this.workspace, args);
      case 'git_diff':
        return await gitDiffTool(this.workspace, args);
      case 'compare_files':
        return await compareFilesTool(this.workspace, args);
      case 'lint':
        return await runPackageScriptTool(this.workspace, 'lint', args, ctx);
      case 'typecheck':
        return await runPackageScriptTool(this.workspace, 'typecheck', args, ctx);
      case 'build':
        return await runPackageScriptTool(this.workspace, 'build', args, ctx);
      case 'verify':
        return await runPackageScriptTool(this.workspace, 'verify', args, ctx);
      default:
        throw new Error('No tool implementation');
    }
  }
}

export class SessionStore {
  constructor(file) {
    if (!isAbsolute(file)) throw new Error('DB path must be absolute');
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, created_at);
      CREATE TABLE IF NOT EXISTS session_favorites (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_execution (session_id TEXT PRIMARY KEY REFERENCES sessions(id), mode TEXT NOT NULL, permission TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS session_compactions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, compacted_before_rowid INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '', compacted_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);`);
    // Migrate pre-V08.1 databases safely without touching existing rows
    try {
      this.db.exec('ALTER TABLE session_execution ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;');
    } catch {
      // Column already exists
    }
  }
  create(workspace) {
    const id = randomUUID(), now = new Date().toISOString();
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(id, 'Nova sessão', workspace, now);
    return { id, title: 'Nova sessão', workspace, createdAt: now };
  }
  list() {
    return this.db.prepare('SELECT s.id,s.title,s.workspace,s.created_at as createdAt, '+
      'EXISTS(SELECT 1 FROM session_favorites f WHERE f.session_id=s.id) as favorite '+
      'FROM sessions s ORDER BY s.created_at DESC,s.rowid DESC LIMIT 200').all();
  }
  execution(sessionId) {
    if(!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId))throw Error('Unknown session');
    const row = this.db.prepare('SELECT mode,permission FROM session_execution WHERE session_id=?').get(sessionId);
    return row ? migrateLegacyExecution(row) : normalizeExecution({});
  }
  executionRevision(sessionId) {
    if(!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId))throw Error('Unknown session');
    const row = this.db.prepare('SELECT revision FROM session_execution WHERE session_id=?').get(sessionId);
    return Number.isSafeInteger(row?.revision) && row.revision >= 1 ? row.revision : 1;
  }
  executionState(sessionId, { isolated = false } = {}) {
    if(!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId))throw Error('Unknown session');
    const row = this.db.prepare('SELECT mode,permission,revision FROM session_execution WHERE session_id=?').get(sessionId);
    const { mode, permission } = row ? migrateLegacyExecution(row) : normalizeExecution({});
    const revision = Number.isSafeInteger(row?.revision) && row.revision >= 1 ? row.revision : 1;
    return {
      mode,
      permission,
      revision,
      effective: resolveEffectivePolicy({ mode, permission }, { isolated, revision })
    };
  }
  setExecution(sessionId,value) {
    this.execution(sessionId);const {mode,permission}=normalizeExecution(value);
    this.db.prepare('INSERT INTO session_execution(session_id,mode,permission,revision) VALUES(?,?,?,2) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,permission=excluded.permission,revision=session_execution.revision+1').run(sessionId,mode,permission);
    return {mode,permission};
  }
  favorite(sessionId, enabled) {
    if (!safeID.test(sessionId) || typeof enabled !== 'boolean') throw new Error('Invalid favorite request');
    if (!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId)) throw new Error('Unknown session');
    if (enabled) this.db.prepare('INSERT OR IGNORE INTO session_favorites(session_id,created_at) VALUES(?,?)').run(sessionId,new Date().toISOString());
    else this.db.prepare('DELETE FROM session_favorites WHERE session_id=?').run(sessionId);
    return {sessionId,favorite:enabled};
  }
  messages(sessionId) {
    if (!safeID.test(sessionId)) throw new Error('Invalid session ID');
    return this.db.prepare('SELECT id,role,content,created_at as createdAt FROM messages WHERE session_id=? ORDER BY rowid ASC').all(sessionId);
  }
  recentMessages(sessionId,limit=100,{applyCompaction=false}={}) {
    if (!safeID.test(sessionId)||!Number.isSafeInteger(limit)||limit<1||limit>200) throw Error('Invalid history window');
    const total=this.db.prepare('SELECT count(*) n FROM messages WHERE session_id=?').get(sessionId).n;
    const comp=applyCompaction?this.compactionState(sessionId):null;
    const minRowId=comp?.compactedBeforeRowid??0;
    const messages=minRowId>0
      ? this.db.prepare('SELECT id,role,content,created_at as createdAt FROM messages WHERE session_id=? AND rowid>? ORDER BY rowid DESC LIMIT ?').all(sessionId,minRowId,limit).reverse()
      : this.db.prepare('SELECT id,role,content,created_at as createdAt FROM messages WHERE session_id=? ORDER BY rowid DESC LIMIT ?').all(sessionId,limit).reverse();
    return {total,messages,compaction:comp};
  }
  compactionState(sessionId) {
    if (!safeID.test(sessionId)) throw new Error('Invalid session ID');
    const row=this.db.prepare('SELECT compacted_before_rowid as compactedBeforeRowid, summary, compacted_count as compactedCount, updated_at as updatedAt FROM session_compactions WHERE session_id=?').get(sessionId);
    return row ?? null;
  }
  compact(sessionId, { keepLast = 4, instruction = '' } = {}) {
    if (!safeID.test(sessionId)) throw new Error('Invalid session ID');
    if (!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId)) throw new Error('Unknown session');
    const safeKeep = Math.max(0, Math.min(20, Number(keepLast) || 0));
    const rows = this.db.prepare('SELECT rowid, role, content, created_at as createdAt FROM messages WHERE session_id=? ORDER BY rowid ASC').all(sessionId);
    if (rows.length <= safeKeep) {
      return {
        sessionId,
        totalMessages: rows.length,
        compactedCount: 0,
        keptCount: rows.length,
        summary: this.compactionState(sessionId)?.summary || '',
        preservedInDatabase: true
      };
    }
    const cutoffIdx = rows.length - safeKeep;
    const toCompact = rows.slice(0, cutoffIdx);
    const cutoffRowid = toCompact.at(-1).rowid;
    const bullets = toCompact.slice(-12).map(m => `- [${m.role}] ${String(m.content).replace(/\s+/g, ' ').trim().slice(0, 180)}`);
    const header = `Compactação não destrutiva (${toCompact.length} mensagens anteriores preservadas no banco; ${safeKeep} recentes mantidas na janela).`;
    const extra = instruction ? `\nFoco solicitado: ${String(instruction).slice(0, 300)}` : '';
    const summary = `${header}${extra}\n${bullets.join('\n')}`.slice(0, 4000);
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO session_compactions(session_id, compacted_before_rowid, summary, compacted_count, updated_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET
        compacted_before_rowid=excluded.compacted_before_rowid,
        summary=excluded.summary,
        compacted_count=excluded.compacted_count,
        updated_at=excluded.updated_at
    `).run(sessionId, cutoffRowid, summary, toCompact.length, now);
    return {
      sessionId,
      totalMessages: rows.length,
      compactedCount: toCompact.length,
      keptCount: safeKeep,
      compactedBeforeRowid: cutoffRowid,
      summary,
      preservedInDatabase: true,
      updatedAt: now
    };
  }
  add(sessionId, role, content) {
    if (!safeID.test(sessionId) || !['user','assistant'].includes(role) || typeof content !== 'string' || content.length > 20000) throw new Error('Invalid message');
    const id = randomUUID(), at = new Date().toISOString();
    this.db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(id, sessionId, role, content, at);
    if (role === 'user') {
      const firstLine = content.trim().split(/\r?\n/)[0].slice(0, 64).trim();
      if (firstLine) this.db.prepare('UPDATE sessions SET title=? WHERE id=? AND title=?')
        .run(firstLine,sessionId,'Nova sessão');
    }
    return { id, role, content, createdAt: at };
  }
  close() { this.db.close(); }
}
export class NoniClient {
  constructor(baseUrl='http://127.0.0.1:20127', {catalogPath=process.env.KUTTER_CATALOG_PATH}={}) {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.pathname !== '/' || u.search || u.hash) throw new Error('Only local Noni gateway permitted');
    this.baseUrl = u.origin;
    this.catalogCache = new CatalogCache();
    this.catalogPath = catalogPath || new URL('../../../config/noni-routes.json', import.meta.url);
    this.capabilities = new ModelCapabilityMatrix();
    const dynamicFetch = (...args) => globalThis.fetch(...args);
    const onHttpError = () => this.catalogCache.invalidate();
    this.adapters = {
      chat_completions: new ChatCompletionsAdapter({ baseUrl: this.baseUrl, fetchImpl: dynamicFetch, onHttpError }),
      responses: new ResponsesAdapter({ baseUrl: this.baseUrl, fetchImpl: dynamicFetch, onHttpError })
    };
  }
  async call(path, options={}) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(this.baseUrl + path, { ...options, signal: options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {this.catalogCache.invalidate();throw new Error(`Noni returned HTTP ${res.status}`);}
      return payload;
    } finally { clearTimeout(timer); }
  }
  async models(options={fresh:true}) { return this.catalogCache.get(()=>this.loadModels(),options); }
  getModelCapabilities(modelId) { return this.capabilities.get(modelId); }
  async loadModels() {
    // Keep audited routes visible as offline metadata when Noni is unavailable.
    let values = [], cacheable=false;
    try {
      const response = await this.call('/v1/models');
      cacheable=Array.isArray(response.data);
      values = cacheable ? response.data : [];
    } catch { /* An offline route is never available for inferencing. */ }
    const live = new Map(values.filter(x => x && typeof x.id === 'string' && safeModel.test(x.id)).map(x => [x.id, x]));
    let catalog = { providers: [] };
    try {
      catalog = JSON.parse(await readFile(this.catalogPath, 'utf8'));
    } catch { /* Development can show live routes when local snapshot is missing. */ }
    const rows = [];
    const auditedOnly = new Set((catalog.providers || []).filter(group => group.onlyAuditedModels === true).map(group => group.id));
    for (const group of catalog.providers || []) {
      for (const candidate of group.models || []) {
        if (!safeModel.test(candidate.id)) continue;
        const found = live.get(candidate.id);
        const verified = Array.isArray(candidate.effortLevelsVerified) ? candidate.effortLevelsVerified.filter(x => allowedEffort.has(x)) : [];
        const levels = verified.length ? verified : advertisedEffort(found);
        const ctxInfo = resolveContextInfo(candidate, found);
        const capabilityMatrix = this.capabilities.upsertDerived(candidate.id, { catalogEntry: candidate, liveEntry: found || null });
        rows.push({
          id: candidate.id, label: candidate.label, providerId: group.id, provider: group.label,
          source: 'audit', auditStatus: candidate.auditStatus === 'APPROVED' ? 'approved' : 'smoke',
          online: !!found, thinkingSupported: !!found && levels.length > 0,
          effortLevels: !!found ? levels : [], effortStatus: verified.length ? 'verified' : levels.length ? 'advertised' : 'unavailable',
          vision: found?.capabilities?.vision===true, streamUsage: advertisedStreamUsage(found),
          capabilityMatrix,
          ...ctxInfo
        });
        live.delete(candidate.id);
      }
    }
    for (const [id, item] of live) {
      const prefix = id.includes('/') ? id.split('/')[0] : (item.owned_by === 'combo' ? 'combos' : item.owned_by || 'other');
      const providerId = /^[a-z0-9-]{1,50}$/.test(prefix) ? prefix : 'other';
      if (auditedOnly.has(providerId)) continue;
      const ctxInfo = resolveContextInfo(null, item);
      const capabilityMatrix = this.capabilities.upsertDerived(id, { catalogEntry: null, liveEntry: item });
      rows.push({
        id, label: id, providerId, provider: providerId === 'combos' ? 'Combos (Noni)' : providerId,
        source: 'live', auditStatus: 'experimental', online: true, vision:item?.capabilities?.vision===true, streamUsage:advertisedStreamUsage(item),
        thinkingSupported: advertisedEffort(item).length > 0,
        effortLevels: advertisedEffort(item), effortStatus: advertisedEffort(item).length ? 'advertised' : 'unavailable',
        capabilityMatrix,
        ...ctxInfo
      });
    }
    return {value:rows,cacheable};
  }
  async completeTurn({
    model,
    messages,
    input,
    tools,
    toolChoice,
    effort,
    protocol = 'chat_completions',
    previousResponseId = null,
    stream = false,
    onDelta,
    onToolCallDelta,
    signal,
    timeoutMs,
    fallback = null,
    hasSideEffects = false,
    reconciled = false,
    allowPaidFallback = false,
    maxRetries = 0
  }) {
    if (!safeModel.test(model)) throw new Error('Invalid model request');
    if (protocol !== 'chat_completions' && protocol !== 'responses') {
      throw new ProviderError(ERROR_CODES.PROVIDER_UNSUPPORTED, `Unsupported protocol: ${protocol}`, { protocol, model });
    }
    const items = protocol === 'responses' ? input : messages;
    const hasMultimodal = Array.isArray(items) && items.some(m => Array.isArray(m?.content));
    if (hasMultimodal) {
      const route = (await this.models({ fresh: false })).find(x => x.id === model);
      if (!route?.online || !route.vision) throw new Error('Selected route has no advertised vision capability');
    }
    if (effort !== undefined) {
      if (!allowedEffort.has(effort)) throw new Error('Invalid thinking effort');
      const routes = await this.models({ fresh: false });
      const selected = routes.find(x => x.id === model);
      if (!selected?.online || !selected.effortLevels.includes(effort)) throw new Error('Thinking effort not advertised by this model');
    }

    const invokeOne = async req => {
      const cachedRoutes = this.catalogCache.peek();
      const cachedRoute = cachedRoutes?.find(x => x.id === req.model);
      const routeCaps = this.capabilities.entries.has(req.model)
        ? this.capabilities.get(req.model)
        : cachedRoute?.capabilityMatrix ?? null;
      const streamUsage = Boolean(cachedRoute?.online && cachedRoute?.streamUsage);
      const adapter = this.adapters[req.protocol];
      if (!adapter) {
        throw new ProviderError(ERROR_CODES.PROVIDER_UNSUPPORTED, `Unsupported protocol: ${req.protocol}`, {
          protocol: req.protocol,
          model: req.model
        });
      }
      if (req.protocol === 'responses') {
        return await adapter.complete({
          model: req.model,
          input: req.input,
          tools: req.tools,
          toolChoice: req.toolChoice,
          previousResponseId: req.previousResponseId,
          effort: req.effort,
          stream: req.stream,
          onDelta: req.onDelta,
          onToolCallDelta: req.onToolCallDelta,
          signal: req.signal,
          timeoutMs: req.timeoutMs,
          routeCapabilities: routeCaps
        });
      }
      return await adapter.complete({
        model: req.model,
        messages: req.messages,
        tools: req.tools,
        toolChoice: req.toolChoice,
        effort: req.effort,
        stream: req.stream,
        onDelta: req.onDelta,
        onToolCallDelta: req.onToolCallDelta,
        signal: req.signal,
        timeoutMs: req.timeoutMs,
        streamUsage,
        routeCapabilities: routeCaps
      });
    };

    return await executeWithProviderPolicy({
      invoke: invokeOne,
      request: {
        model,
        messages,
        input,
        tools,
        toolChoice,
        effort,
        protocol,
        previousResponseId,
        stream: Boolean(stream || onDelta || onToolCallDelta),
        onDelta,
        onToolCallDelta,
        signal,
        timeoutMs
      },
      fallback,
      hasSideEffects,
      reconciled,
      allowPaidFallback,
      maxRetries
    });
  }
  async chat({
    model,
    messages,
    effort,
    onDelta,
    signal,
    tools,
    toolChoice,
    allowToolOnly = false,
    protocol = 'chat_completions',
    previousResponseId = null,
    onToolCallDelta,
    fallback = null,
    hasSideEffects = false,
    reconciled = false,
    allowPaidFallback = false,
    maxRetries = 0
  }) {
    if (!safeModel.test(model) || !Array.isArray(messages) || (!tools?.length && !allowToolOnly && messages.length > 30) || !messages.length) {
      throw new Error('Invalid model request');
    }
    const turn = await this.completeTurn({
      model,
      messages: protocol === 'chat_completions' ? messages : undefined,
      input: protocol === 'responses' ? messages : undefined,
      tools,
      toolChoice,
      effort,
      protocol,
      previousResponseId,
      stream: Boolean(onDelta || onToolCallDelta),
      onDelta,
      onToolCallDelta,
      signal,
      fallback,
      hasSideEffects,
      reconciled,
      allowPaidFallback,
      maxRetries
    });
    const expectsTextOnly = !Array.isArray(tools) || tools.length === 0 ? !allowToolOnly : false;
    if (expectsTextOnly && turn.toolCalls.length > 0 && !turn.text) {
      throw new Error(turn.streamed ? 'Model did not return streamed text' : 'Model did not return text');
    }
    const base = { text: turn.text, usage: turn.usage ?? null, model: turn.model };
    if (onDelta || turn.streamed) base.streamed = turn.streamed;
    if (tools?.length || allowToolOnly || turn.toolCalls.length) {
      base.toolCalls = turn.toolCalls;
      base.invalidToolCalls = turn.invalidToolCalls;
      base.finishReason = turn.finishReason;
      base.latencyMs = turn.latencyMs;
      base.ttftMs = turn.ttftMs;
      base.responseId = turn.responseId;
    }
    return base;
  }
}
export class OpenCodeCli {
  async health() {
    // Node on Windows cannot launch .cmd scripts with shell:false (spawn EINVAL).
    const binary = process.platform === 'win32'
      ? join(process.env.APPDATA || '', 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      : 'opencode';
    return await new Promise(resolveHealth => {
      let done = false;
      let timer;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveHealth(value);
      };
      let proc;
      try {
        proc = spawn(binary, ['--version'], {
          shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
        });
      } catch {
        finish({ available: false });
        return;
      }
      let out = '';
      proc.stdout?.on('data', b => { if (out.length < 160) out += b.toString().slice(0, 160 - out.length); });
      proc.once('error', () => finish({ available: false }));
      proc.once('close', code => finish({ available: code === 0, version: code === 0 ? out.trim() : undefined }));
      timer = setTimeout(() => { proc.kill(); finish({ available: false, reason: 'timeout' }); }, 6000);
    });
  }
}
