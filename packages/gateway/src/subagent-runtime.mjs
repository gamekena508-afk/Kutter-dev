import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import {
  MODES,
  PERMISSIONS,
  READ_ONLY_CATEGORIES,
  POLICY_ERROR_CODES,
  normalizePolicyExecution,
  resolveEffectivePolicy,
  composeExecutionSystemPrompt,
  computeSubagentPolicy
} from './execution-policy.mjs';
import { ToolRegistry } from './tool-registry.mjs';
import { ToolExecutor } from './tool-executor.mjs';
import { AgentLoop } from './agent-loop.mjs';
import { captureWorkspaceSnapshot, compareSnapshots } from './goal-runtime.mjs';

export const SUBAGENT_ROLES = Object.freeze(['investigator', 'executor', 'reviewer']);
export const READONLY_SUBAGENT_ROLES = new Set(['investigator', 'reviewer']);
export const MAX_SUBAGENT_DEPTH = 2;

export const DEFAULT_SUBAGENT_BUDGETS = Object.freeze({
  maxSteps: 6,
  maxDurationMs: 60000,
  maxToolCalls: 16,
  maxRepeatedCalls: 2,
  maxParallelReads: 4
});

// ============================================================================
// Reader-Writer Resource Lock Manager (parallel reads, exclusive overlapping writes)
// ============================================================================

const resourceLockState = {
  active: [],
  waiters: []
};

function normalizeResourcePath(workspace, resource = '.') {
  const base = resolve(workspace);
  const full = resolve(base, resource || '.');
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function resourcesOverlap(a, b) {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

function canAcquireLock(normPath, mode) {
  for (const holder of resourceLockState.active) {
    if (!resourcesOverlap(normPath, holder.path)) continue;
    // Concurrent readers on overlapping paths are allowed; any writer conflicts with readers and writers.
    if (mode === 'write' || holder.mode === 'write') {
      return false;
    }
  }
  return true;
}

function drainResourceLockWaiters() {
  for (let i = 0; i < resourceLockState.waiters.length; ) {
    const waiter = resourceLockState.waiters[i];
    if (waiter.aborted) {
      resourceLockState.waiters.splice(i, 1);
      continue;
    }
    if (canAcquireLock(waiter.path, waiter.mode)) {
      resourceLockState.waiters.splice(i, 1);
      const entry = { id: waiter.id, path: waiter.path, mode: waiter.mode };
      resourceLockState.active.push(entry);
      waiter.resolve(entry);
    } else {
      i++;
    }
  }
}

export async function withResourceLock(workspace, resource, mode, fn, { signal = null } = {}) {
  const normPath = normalizeResourcePath(workspace, resource);
  const lockMode = mode === 'write' ? 'write' : 'read';
  if (signal?.aborted) throw new Error('Cancelled by user');

  let acquired = null;
  if (canAcquireLock(normPath, lockMode)) {
    acquired = { id: randomUUID(), path: normPath, mode: lockMode };
    resourceLockState.active.push(acquired);
  } else {
    acquired = await new Promise((resolveLock, rejectLock) => {
      const waiter = {
        id: randomUUID(),
        path: normPath,
        mode: lockMode,
        aborted: false,
        resolve: entry => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolveLock(entry);
        }
      };
      const onAbort = () => {
        waiter.aborted = true;
        const idx = resourceLockState.waiters.indexOf(waiter);
        if (idx >= 0) resourceLockState.waiters.splice(idx, 1);
        rejectLock(new Error('Cancelled by user'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      resourceLockState.waiters.push(waiter);
    });
  }

  try {
    return await fn();
  } finally {
    const idx = resourceLockState.active.indexOf(acquired);
    if (idx >= 0) resourceLockState.active.splice(idx, 1);
    drainResourceLockWaiters();
  }
}

// ============================================================================
// Role, Policy Ceiling & Tool-Capability Enforcement
// ============================================================================

export function normalizeSubagentRole(role = 'investigator') {
  const r = String(role || 'investigator').trim().toLowerCase();
  if (r === 'executor' || r === 'builder' || r === 'implementer') return 'executor';
  if (r === 'reviewer' || r === 'critic' || r === 'auditor') return 'reviewer';
  if (r === 'investigator' || r === 'researcher' || r === 'readonly' || r === 'planner') return 'investigator';
  throw new Error(`Invalid subagent role: "${String(role)}" (expected investigator, executor or reviewer)`);
}

/**
 * Resolves the effective subagent execution policy strictly bounded by parent ceiling, role and profile.
 * - investigator / reviewer are ALWAYS read-only (mode: 'plan', permission: 'ask').
 * - executor requires parent permission/mode that permits mutation (never allowed when parent is in 'plan').
 * - Subagent can NEVER exceed parent permission level (ask < edits < auto).
 * - Requires delegation depth < MAX_SUBAGENT_DEPTH (prevents unbounded recursion).
 */
export function resolveSubagentPolicy({
  parentExecution = { mode: 'orchestrate', permission: 'ask' },
  role = 'investigator',
  requestedPermission = null,
  profile = null,
  depth = 0,
  requireOrchestrateMode = false
} = {}) {
  const normalizedRole = normalizeSubagentRole(role);
  const parent = normalizePolicyExecution(parentExecution);
  const currentDepth = Number.isSafeInteger(Number(depth)) ? Number(depth) : 0;

  if (currentDepth >= MAX_SUBAGENT_DEPTH) {
    return {
      allowed: false,
      role: normalizedRole,
      reasonCode: POLICY_ERROR_CODES.POLICY_DENIED,
      reason: `Subagent recursion depth limit reached (${currentDepth}/${MAX_SUBAGENT_DEPTH}).`,
      execution: null,
      parentCeiling: parent,
      effective: null,
      allowedTools: null
    };
  }

  if (requireOrchestrateMode && parent.mode !== 'orchestrate') {
    const check = computeSubagentPolicy(parent, { role: normalizedRole });
    return {
      allowed: false,
      role: normalizedRole,
      reasonCode: check.reasonCode || POLICY_ERROR_CODES.POLICY_DENIED,
      reason: check.reason || `Mode "${parent.mode}" does not permit delegation`,
      execution: null,
      parentCeiling: parent,
      effective: null,
      allowedTools: null
    };
  }

  const profileTools = Array.isArray(profile?.tools) && profile.tools.length > 0
    ? new Set(profile.tools.map(t => String(t).trim()).filter(Boolean))
    : null;

  if (READONLY_SUBAGENT_ROLES.has(normalizedRole)) {
    const childExecution = { mode: 'plan', permission: 'ask' };
    return {
      allowed: true,
      role: normalizedRole,
      reasonCode: null,
      reason: null,
      execution: childExecution,
      parentCeiling: { mode: 'plan', permission: 'ask' },
      effective: resolveEffectivePolicy(childExecution, { parentCeiling: parent }),
      allowedTools: profileTools,
      readOnly: true
    };
  }

  // Executor role: strictly forbidden if parent is read-only ('plan')
  if (parent.mode === 'plan') {
    return {
      allowed: false,
      role: normalizedRole,
      reasonCode: POLICY_ERROR_CODES.POLICY_DENIED,
      reason: 'Cannot delegate mutable executor subagent while parent session is in read-only "plan" mode.',
      execution: null,
      parentCeiling: parent,
      effective: null,
      allowedTools: null
    };
  }

  const permOrder = ['ask', 'edits', 'auto'];
  const parentRank = permOrder.indexOf(parent.permission);
  const profilePermRaw = typeof profile?.permission === 'string' && PERMISSIONS.includes(profile.permission)
    ? profile.permission
    : null;
  const reqPermRaw = typeof requestedPermission === 'string' && PERMISSIONS.includes(requestedPermission)
    ? requestedPermission
    : null;

  let effectiveRank = parentRank;
  if (profilePermRaw !== null) effectiveRank = Math.min(effectiveRank, permOrder.indexOf(profilePermRaw));
  if (reqPermRaw !== null) effectiveRank = Math.min(effectiveRank, permOrder.indexOf(reqPermRaw));

  const childPermission = permOrder[Math.max(0, effectiveRank)];
  const childExecution = { mode: 'execute', permission: childPermission };

  return {
    allowed: true,
    role: normalizedRole,
    reasonCode: null,
    reason: null,
    execution: childExecution,
    parentCeiling: parent,
    effective: resolveEffectivePolicy(childExecution, { parentCeiling: parent }),
    allowedTools: profileTools,
    readOnly: false
  };
}

/**
 * Verifies that the target model actually supports tool calling before running a subagent.
 * Per P09: an agent whose model does not support tools MUST NOT execute (returns provider_unsupported).
 */
export async function checkModelSupportsTools(gateway, model) {
  if (!gateway || typeof model !== 'string' || !model.trim()) {
    return { supported: false, reason: 'Model is required for subagent execution', source: 'unknown' };
  }
  if (!gateway.capabilities?.entries?.has(model)) {
    try {
      await gateway.models({ fresh: false });
    } catch {}
  }
  const caps = gateway.getModelCapabilities ? gateway.getModelCapabilities(model) : null;
  if (caps?.tools?.supported === false) {
    return {
      supported: false,
      reason: `Model "${model}" does not support tool calling (tools=false); subagent execution refused.`,
      source: caps.tools.source || 'advertised'
    };
  }
  return {
    supported: true,
    reason: null,
    source: caps?.tools?.source || 'unknown'
  };
}

/**
 * Clones a scoped ToolRegistry for a subagent:
 * - Filters strictly by role/policy ceiling (read-only roles only get READ_ONLY_CATEGORIES && !sideEffects).
 * - Applies optional profile/request tool allowlist intersection.
 * - Strips delegation tools whenever depth + 1 >= MAX_SUBAGENT_DEPTH or role !== 'orchestrate'.
 */
export function createScopedSubagentRegistry(baseRegistry, {
  role = 'investigator',
  allowedTools = null,
  allowDelegation = false
} = {}) {
  const normalizedRole = normalizeSubagentRole(role);
  const readOnly = READONLY_SUBAGENT_ROLES.has(normalizedRole);
  const allowSet = allowedTools instanceof Set
    ? allowedTools
    : Array.isArray(allowedTools) && allowedTools.length > 0
      ? new Set(allowedTools.map(x => String(x).trim()).filter(Boolean))
      : null;

  const scoped = new ToolRegistry({ limits: baseRegistry.limits });
  for (const entry of baseRegistry.tools.values()) {
    const isDelegation = entry.capabilities.includes('delegation');
    if (isDelegation && (!allowDelegation || readOnly)) continue;
    if (readOnly && (!READ_ONLY_CATEGORIES.has(entry.category) || entry.sideEffects !== false)) continue;
    if (allowSet && !allowSet.has(entry.name)) continue;
    scoped.register({
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputSchema,
      outputSchema: entry.outputSchema,
      risk: entry.risk,
      category: entry.category,
      requiredScope: entry.requiredScope,
      sideEffects: entry.sideEffects,
      timeout: entry.timeout,
      executor: entry.executor,
      capabilities: [...entry.capabilities],
      source: entry.source,
      serverId: entry.serverId,
      requiresIsolation: entry.requiresIsolation,
      readonlyDelegation: entry.readonlyDelegation,
      annotations: entry.annotations
    });
  }
  return scoped;
}

function buildRolePrompt(role, { task, criteria = [], dependencyOutputs = [], resource = '.', profile = null, execution }) {
  const roleHeader =
    role === 'investigator'
      ? 'Subagente Investigador (somente leitura): use ferramentas reais de leitura, busca, inspeção e logs para coletar fatos e evidências; nunca altere arquivos nem execute comandos.'
      : role === 'reviewer'
        ? 'Subagente Revisor Independente (somente leitura): inspecione arquivos, diffs, hashes e resultados reais para validar os critérios; separe fatos e hipóteses; nunca aplique correções.'
        : 'Subagente Executor autorizado: implemente apenas o escopo atribuído usando ferramentas reais dentro do teto de permissão herdado; verifique antes de concluir e relate evidências reais.';

  const lines = [
    roleHeader,
    composeExecutionSystemPrompt(execution, { isolated: false }),
    `Escopo de recurso autorizado: ${resource || '.'}`
  ];
  if (profile?.instructions && typeof profile.instructions === 'string' && profile.instructions.trim()) {
    lines.push(`Instruções do perfil (${profile.name || profile.id || role}): ${profile.instructions.trim().slice(0, 2000)}`);
  }
  const systemText = lines.join('\n\n');

  const userParts = [`Tarefa delegada (${role}): ${task}`];
  if (Array.isArray(criteria) && criteria.length > 0) {
    userParts.push(`Critérios de aceite: ${JSON.stringify(criteria)}`);
  }
  if (Array.isArray(dependencyOutputs) && dependencyOutputs.length > 0) {
    userParts.push(`Saídas e evidências de dependências aceitas: ${JSON.stringify(dependencyOutputs).slice(0, 7000)}`);
  }
  userParts.push('Use ferramentas reais e baseie sua resposta exclusivamente em evidências observadas.');

  return { systemText, userText: userParts.join('\n') };
}

function summarizeSubagentEvidence({ toolExecutions = [], comparison = null, pendingApprovals = [], role }) {
  const artifactRefs = [];
  const toolsUsed = [];
  for (const exec of toolExecutions) {
    toolsUsed.push({
      callId: exec.callId,
      toolName: exec.toolName,
      status: exec.status,
      durationMs: exec.durationMs ?? 0,
      errorCode: exec.error?.code ?? null
    });
    if (Array.isArray(exec.artifactRefs)) {
      artifactRefs.push(...exec.artifactRefs);
    }
  }
  return {
    role,
    toolsUsedCount: toolsUsed.length,
    completedToolsCount: toolsUsed.filter(t => t.status === 'completed').length,
    toolsUsed,
    artifactRefs: artifactRefs.slice(0, 40),
    pendingApprovals,
    comparison: comparison
      ? {
          filesAdded: comparison.filesAdded,
          filesModified: comparison.filesModified,
          filesRemoved: comparison.filesRemoved,
          hashesBefore: comparison.hashesBefore,
          hashesAfter: comparison.hashesAfter,
          diffs: comparison.diffs,
          exitCodes: comparison.exitCodes,
          screenshots: comparison.screenshots,
          metrics: comparison.metrics
        }
      : null
  };
}

/**
 * Executes a single isolated subagent (investigator, executor or reviewer) on the SAME AgentLoop.
 * Enforces tool-support check, parent ceiling, resource locking, isolated context, dedicated budgets,
 * AbortSignal propagation, approval propagation, and real before/after evidence collection.
 */
export async function runSubagent({
  gateway,
  baseRegistry,
  toolPolicy,
  effectLedger = null,
  sessionId = null,
  workspace,
  parentExecution = { mode: 'orchestrate', permission: 'ask' },
  getParentExecution = null,
  getPolicyRevision = null,
  parentRunId = null,
  runId = `sub_${randomUUID().slice(0, 12)}`,
  role = 'investigator',
  model,
  task,
  resource = '.',
  criteria = [],
  dependencyOutputs = [],
  requestedPermission = null,
  allowedTools = null,
  profile = null,
  budgets = {},
  depth = 0,
  requireOrchestrateMode = false,
  signal = null,
  onEvent = null,
  waitForApproval = null
}) {
  const startedAt = Date.now();
  const currentParent = typeof getParentExecution === 'function' ? getParentExecution() : parentExecution;

  // 1. Policy & depth check
  const policyResolution = resolveSubagentPolicy({
    parentExecution: currentParent,
    role,
    requestedPermission,
    profile,
    depth,
    requireOrchestrateMode
  });
  if (!policyResolution.allowed) {
    return {
      runId,
      parentRunId,
      role: policyResolution.role,
      status: 'policy_denied',
      stopReason: policyResolution.reasonCode || POLICY_ERROR_CODES.POLICY_DENIED,
      text: policyResolution.reason,
      model,
      toolCallsCount: 0,
      completedToolCalls: 0,
      pendingApprovals: [],
      toolsExposed: [],
      evidence: summarizeSubagentEvidence({ role: policyResolution.role }),
      durationMs: Date.now() - startedAt,
      error: { code: policyResolution.reasonCode || POLICY_ERROR_CODES.POLICY_DENIED, message: policyResolution.reason }
    };
  }

  // 2. Mandatory tool-support check (P09: model without tool support MUST NOT execute)
  const toolCap = await checkModelSupportsTools(gateway, model);
  if (!toolCap.supported) {
    return {
      runId,
      parentRunId,
      role: policyResolution.role,
      status: 'provider_unsupported',
      stopReason: POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED,
      text: toolCap.reason,
      model,
      toolCallsCount: 0,
      completedToolCalls: 0,
      pendingApprovals: [],
      toolsExposed: [],
      evidence: summarizeSubagentEvidence({ role: policyResolution.role }),
      durationMs: Date.now() - startedAt,
      error: { code: POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED, message: toolCap.reason }
    };
  }

  // 3. Intersect profile allowedTools + caller allowedTools
  let intersectedTools = policyResolution.allowedTools;
  if (Array.isArray(allowedTools) && allowedTools.length > 0) {
    const reqSet = new Set(allowedTools.map(x => String(x).trim()).filter(Boolean));
    intersectedTools = intersectedTools
      ? new Set([...intersectedTools].filter(t => reqSet.has(t)))
      : reqSet;
  }

  const scopedRegistry = createScopedSubagentRegistry(baseRegistry, {
    role: policyResolution.role,
    allowedTools: intersectedTools,
    allowDelegation: false
  });
  const scopedExecutor = new ToolExecutor({
    registry: scopedRegistry,
    toolPolicy,
    effectLedger
  });

  const lockMode = policyResolution.readOnly ? 'read' : 'write';
  const effectiveBudgets = {
    ...DEFAULT_SUBAGENT_BUDGETS,
    ...(profile?.maxSteps ? { maxSteps: Math.min(12, Math.max(1, Number(profile.maxSteps) || DEFAULT_SUBAGENT_BUDGETS.maxSteps)) } : {}),
    ...budgets
  };

  const { systemText, userText } = buildRolePrompt(policyResolution.role, {
    task,
    criteria,
    dependencyOutputs,
    resource,
    profile,
    execution: policyResolution.execution
  });

  const readEffectiveChildExecution = () => {
    const latestParent = typeof getParentExecution === 'function' ? getParentExecution() : currentParent;
    const latest = resolveSubagentPolicy({
      parentExecution: latestParent,
      role: policyResolution.role,
      requestedPermission,
      profile,
      depth,
      requireOrchestrateMode: false
    });
    return latest.allowed && latest.execution ? latest.execution : { mode: 'plan', permission: 'ask' };
  };

  const readLatestParentCeiling = () => {
    const latestParent = typeof getParentExecution === 'function' ? getParentExecution() : currentParent;
    return policyResolution.readOnly ? { mode: 'plan', permission: 'ask' } : latestParent;
  };

  return await withResourceLock(
    workspace,
    resource,
    lockMode,
    async () => {
      if (signal?.aborted) throw new Error('Cancelled by user');

      const beforeSnap = !policyResolution.readOnly && workspace
        ? await captureWorkspaceSnapshot(workspace).catch(() => null)
        : null;

      const loop = new AgentLoop({
        gateway,
        registry: scopedRegistry,
        executor: scopedExecutor,
        defaultBudgets: effectiveBudgets
      });

      const loopOptions = {
        model,
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: userText }
        ],
        sessionId,
        runId: parentRunId || runId,
        execution: policyResolution.execution,
        getExecution: readEffectiveChildExecution,
        getPolicyRevision,
        parentCeiling: readLatestParentCeiling(),
        budgets: effectiveBudgets,
        allowAsk: !policyResolution.readOnly,
        isolated: false,
        signal,
        onEvent
      };
      let loopResult = await loop.run(loopOptions);
      const approvalHistory = [];
      const approvedToolResults = [];
      while (
        typeof waitForApproval === 'function' &&
        loopResult.status === 'blocked' &&
        ['approval_required', 'isolation_unavailable'].includes(loopResult.stopReason) &&
        loopResult.evidence?.checkpoint?.pendingApprovalCall &&
        loopResult.pendingApprovals?.length
      ) {
        const approval = loopResult.pendingApprovals[0];
        const checkpoint = loopResult.evidence.checkpoint;
        approvalHistory.push(approval);
        const preApprovedResult = await waitForApproval({
          approval,
          checkpoint,
          sessionId,
          runId,
          parentRunId,
          role: policyResolution.role,
          signal
        });
        if (signal?.aborted) throw new Error('Cancelled by user');
        if (!preApprovedResult) break;
        approvedToolResults.push({
          call: checkpoint.pendingApprovalCall,
          result: preApprovedResult
        });
        loopResult = await loop.run({
          ...loopOptions,
          resumeState: {
            ...checkpoint,
            preApprovedResult,
            pendingApprovalCall: checkpoint.pendingApprovalCall
          }
        });
      }

      const observedToolExecutions = (loopResult.toolExecutions || []).map(execution => {
        const approved = approvedToolResults.find(item => item.result.callId === execution.callId);
        if (!approved) return execution;
        return {
          ...execution,
          args: approved.call?.arguments ?? execution.args,
          data: approved.result.data ?? execution.data,
          artifactRefs: approved.result.artifactRefs ?? execution.artifactRefs,
          status: approved.result.status === 'completed' ? 'completed' : execution.status,
          error: approved.result.error ?? execution.error
        };
      });

      const afterSnap = beforeSnap && workspace
        ? await captureWorkspaceSnapshot(workspace).catch(() => null)
        : null;
      const comparison = beforeSnap && afterSnap
        ? compareSnapshots(beforeSnap, afterSnap, {
            toolExecutions: observedToolExecutions,
            durationMs: Date.now() - startedAt
          })
        : null;

      const evidence = summarizeSubagentEvidence({
        toolExecutions: observedToolExecutions,
        comparison,
        pendingApprovals: loopResult.pendingApprovals || [],
        role: policyResolution.role
      });
      if (approvalHistory.length) evidence.approvalHistory = approvalHistory;

      return {
        runId,
        parentRunId,
        role: policyResolution.role,
        execution: policyResolution.execution,
        parentCeiling: policyResolution.parentCeiling,
        status: loopResult.status,
        stopReason: loopResult.stopReason,
        text: loopResult.text,
        model: loopResult.model || model,
        steps: loopResult.steps,
        toolCallsCount: loopResult.toolCallsCount,
        completedToolCalls: loopResult.completedToolCalls,
        pendingApprovals: loopResult.pendingApprovals || [],
        approvalHistory,
        toolsExposed: (loopResult.toolCatalogSent || []).map(t => t.name),
        usage: loopResult.normalizedUsage || null,
        evidence,
        durationMs: Date.now() - startedAt,
        error: loopResult.status === 'blocked' ? { code: loopResult.stopReason, message: loopResult.text } : null
      };
    },
    { signal }
  );
}

/**
 * Registers the host-controlled `delegate_subagent` tool into a ToolRegistry.
 * Policy: ONLY eligible in `orchestrate` mode (denied in `plan` and `execute` by execution-policy.mjs).
 * Depth guard prevents recursive subagent storms (`depth >= MAX_SUBAGENT_DEPTH`).
 */
export function registerDelegationTool(registry, {
  gateway,
  toolPolicy,
  effectLedger = null,
  sessionId = null,
  workspace,
  getParentExecution,
  getPolicyRevision = null,
  getActiveModel = null,
  depth = 0,
  onSubagentEvent = null
}) {
  if (!registry || registry.has('delegate_subagent')) return null;
  if (depth >= MAX_SUBAGENT_DEPTH) return null;

  return registry.register({
    name: 'delegate_subagent',
    description:
      'Delegate a scoped subtask to an isolated subagent (investigator read-only, reviewer read-only, or authorized executor) running the same AgentLoop without exceeding parent permissions.',
    category: 'inspect',
    risk: 'medium',
    requiredScope: 'session',
    sideEffects: false,
    readonlyDelegation: true,
    capabilities: ['delegation', 'agent.delegate'],
    timeout: 90000,
    source: 'native',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['investigator', 'executor', 'reviewer'] },
        task: { type: 'string', minLength: 1, maxLength: 4000 },
        resource: { type: 'string', maxLength: 500 },
        model: { type: 'string', maxLength: 160 },
        permission: { type: 'string', enum: ['ask', 'edits', 'auto'] },
        allowedTools: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 30 },
        maxSteps: { type: 'integer', minimum: 1, maximum: 10 }
      },
      required: ['role', 'task'],
      additionalProperties: false
    },
    executor: async (args, callCtx) => {
      const parentExec = typeof getParentExecution === 'function' ? getParentExecution() : callCtx?.execution || { mode: 'orchestrate', permission: 'ask' };
      const activeModel = typeof getActiveModel === 'function' ? getActiveModel() : null;
      if (!activeModel) {
        const err = new Error('No explicitly selected parent model is available for delegated execution');
        err.code = POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED;
        throw err;
      }
      const requestedModel = typeof args.model === 'string' ? args.model.trim() : '';
      const isCurrentAlias =
        !requestedModel || ['current', 'active', 'default', 'self'].includes(requestedModel.toLowerCase());
      if (!isCurrentAlias && requestedModel !== activeModel) {
        const err = new Error('A delegated tool call cannot select another model; choose the model explicitly in AgentStudio');
        err.code = POLICY_ERROR_CODES.POLICY_DENIED;
        throw err;
      }
      const targetModel = activeModel;
      if (!targetModel) {
        const err = new Error('No model specified or active for delegated subagent');
        err.code = POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED;
        throw err;
      }

      const subRunId = `sub_${randomUUID().slice(0, 12)}`;
      onSubagentEvent?.('subagent.started', {
        runId: subRunId,
        parentRunId: callCtx?.runId ?? null,
        callId: callCtx?.callId ?? null,
        role: args.role,
        model: targetModel,
        resource: args.resource || '.',
        depth: depth + 1
      });

      const outcome = await runSubagent({
        gateway,
        baseRegistry: registry,
        toolPolicy,
        effectLedger,
        sessionId,
        workspace,
        parentExecution: parentExec,
        getParentExecution,
        getPolicyRevision,
        parentRunId: callCtx?.runId ?? null,
        runId: subRunId,
        role: args.role,
        model: targetModel,
        task: args.task,
        resource: args.resource || '.',
        requestedPermission: args.permission || null,
        allowedTools: args.allowedTools || null,
        budgets: args.maxSteps ? { maxSteps: args.maxSteps } : {},
        depth: depth + 1,
        requireOrchestrateMode: true,
        signal: callCtx?.signal ?? null
      });

      onSubagentEvent?.('subagent.completed', {
        runId: subRunId,
        parentRunId: callCtx?.runId ?? null,
        callId: callCtx?.callId ?? null,
        role: outcome.role,
        model: targetModel,
        resource: args.resource || '.',
        status: outcome.status,
        stopReason: outcome.stopReason,
        durationMs: outcome.durationMs ?? null,
        toolCallsCount: outcome.toolCallsCount,
        pendingApprovals: outcome.pendingApprovals,
        evidence: outcome.evidence
      });

      if (outcome.status === 'policy_denied') {
        const err = new Error(outcome.error?.message || 'Delegation denied by policy');
        err.code = POLICY_ERROR_CODES.POLICY_DENIED;
        throw err;
      }
      if (outcome.status === 'provider_unsupported') {
        const err = new Error(outcome.error?.message || 'Subagent model does not support tools');
        err.code = POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED;
        throw err;
      }

      return {
        runId: outcome.runId,
        role: outcome.role,
        status: outcome.status,
        stopReason: outcome.stopReason,
        model: outcome.model,
        execution: outcome.execution,
        answer: outcome.text,
        toolCallsCount: outcome.toolCallsCount,
        toolsExposed: outcome.toolsExposed,
        pendingApprovals: outcome.pendingApprovals,
        evidence: outcome.evidence,
        durationMs: outcome.durationMs
      };
    }
  });
}
