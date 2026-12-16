import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { redact } from '../../inspector/src/index.mjs';
import { computeUnifiedDiff, resolveWorkspaceFile, gitStatusTool } from './native-tools.mjs';
import { resolveEffectivePolicy } from './execution-policy.mjs';

export const GOAL_STATUSES = Object.freeze([
  'active',
  'planning',
  'executing',
  'verifying',
  'paused',
  'waiting_approval',
  'completed',
  'blocked',
  'budget_exhausted',
  'failed',
  'interrupted',
  'cleared'
]);

const GOAL_STATUS_SET = new Set(GOAL_STATUSES);
const IN_FLIGHT_STATUSES = new Set(['planning', 'executing', 'verifying']);
const MUTATING_CRITERION_KINDS = new Set([
  'file_hash_changed',
  'file_diff_nonempty',
  'test_pass',
  'command_exit_zero'
]);

export const CRITERION_KINDS = Object.freeze([
  'file_exists',
  'file_contains',
  'file_hash_changed',
  'file_diff_nonempty',
  'command_exit_zero',
  'test_pass',
  'screenshot_captured',
  'metric_threshold',
  'custom_evidence'
]);

const CRITERION_KIND_SET = new Set(CRITERION_KINDS);

export const DEFAULT_GOAL_BUDGETS = Object.freeze({
  maxAttempts: 3,
  maxStepsPerAttempt: 6,
  maxDurationMs: 180000,
  maxTokens: null,
  maxToolCalls: 32
});

const SNAPSHOT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.kutter-quarantine',
  'backups',
  'secrets',
  'credentials',
  'dist',
  'target',
  '.vite',
  '.cache'
]);
const SENSITIVE_NAME_RE = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|id_rsa|id_ed25519)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|p12|pfx|key|sqlite|sqlite-wal|sqlite-shm|db|db-wal|db-shm)$/i;
const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
const MAX_SNAPSHOT_FILES = 200;

function sha256(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

function safeJson(value, maxChars = 64000) {
  if (value === undefined || value === null) return null;
  try {
    const str = JSON.stringify(redact(value));
    if (str.length <= maxChars) return str;
    return JSON.stringify({ truncated: true, preview: str.slice(0, Math.max(256, maxChars - 64)) });
  } catch {
    return JSON.stringify({ text: String(value).slice(0, 1024) });
  }
}

function parseJson(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizeGoalBudgets(budgets = {}) {
  const b = budgets && typeof budgets === 'object' ? budgets : {};
  const maxAttempts = Number.isSafeInteger(Number(b.maxAttempts))
    ? Math.max(1, Math.min(12, Number(b.maxAttempts)))
    : DEFAULT_GOAL_BUDGETS.maxAttempts;
  const maxStepsPerAttempt = Number.isSafeInteger(Number(b.maxStepsPerAttempt))
    ? Math.max(1, Math.min(16, Number(b.maxStepsPerAttempt)))
    : DEFAULT_GOAL_BUDGETS.maxStepsPerAttempt;
  const maxDurationMs = Number.isSafeInteger(Number(b.maxDurationMs))
    ? Math.max(500, Math.min(600000, Number(b.maxDurationMs)))
    : DEFAULT_GOAL_BUDGETS.maxDurationMs;
  const maxToolCalls = Number.isSafeInteger(Number(b.maxToolCalls))
    ? Math.max(1, Math.min(100, Number(b.maxToolCalls)))
    : DEFAULT_GOAL_BUDGETS.maxToolCalls;
  const maxTokens =
    b.maxTokens !== null && b.maxTokens !== undefined && Number.isSafeInteger(Number(b.maxTokens)) && Number(b.maxTokens) > 0
      ? Number(b.maxTokens)
      : null;
  return { maxAttempts, maxStepsPerAttempt, maxDurationMs, maxTokens, maxToolCalls };
}

export function normalizeCriteria(criteria = []) {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return [
      {
        id: 'crit-evidence-1',
        kind: 'custom_evidence',
        description: 'Evidência verificada por ferramenta, diff real ou teste (declaração textual do modelo não basta).',
        requiresToolEvidence: true,
        verified: false,
        evidence: null
      }
    ];
  }
  return criteria.slice(0, 20).map((item, idx) => {
    if (typeof item === 'string') {
      return {
        id: `crit-${idx + 1}`,
        kind: 'custom_evidence',
        description: item.trim().slice(0, 500) || `Critério ${idx + 1}`,
        requiresToolEvidence: true,
        verified: false,
        evidence: null
      };
    }
    const kind = CRITERION_KIND_SET.has(item?.kind) ? item.kind : 'custom_evidence';
    return {
      id: typeof item?.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `crit-${idx + 1}`,
      kind,
      description: String(item?.description || `${kind}${item?.path ? `: ${item.path}` : ''}`).slice(0, 500),
      ...(typeof item?.path === 'string' && item.path.trim() ? { path: item.path.trim() } : {}),
      ...(typeof item?.pattern === 'string' && item.pattern ? { pattern: item.pattern } : {}),
      ...(item?.regex === true ? { regex: true } : {}),
      ...(typeof item?.command === 'string' && item.command.trim() ? { command: item.command.trim() } : {}),
      ...(typeof item?.metric === 'string' && item.metric.trim() ? { metric: item.metric.trim() } : {}),
      ...(typeof item?.op === 'string' && ['<=', '>=', '==', '<', '>'].includes(item.op) ? { op: item.op } : {}),
      ...(typeof item?.threshold === 'number' && Number.isFinite(item.threshold) ? { threshold: item.threshold } : {}),
      requiresToolEvidence: item?.requiresToolEvidence !== false,
      verified: Boolean(item?.verified),
      evidence: item?.evidence ?? null
    };
  });
}

/**
 * Parses inline goal flags like:
 *   /goal Corrigir app --file src/a.js --contains FIXED --test --max-attempts 2
 */
function parseGoalArguments(rawArgs) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(rawArgs)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  const objectiveParts = [];
  const criteria = [];
  const budgets = {};
  let pendingFile = null;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--file' && i + 1 < tokens.length) {
      pendingFile = tokens[++i];
      criteria.push({
        id: `crit-file-${criteria.length + 1}`,
        kind: 'file_exists',
        path: pendingFile,
        description: `Arquivo existe: ${pendingFile}`
      });
    } else if (t === '--contains' && i + 1 < tokens.length) {
      const pattern = tokens[++i];
      criteria.push({
        id: `crit-contains-${criteria.length + 1}`,
        kind: 'file_contains',
        ...(pendingFile ? { path: pendingFile } : {}),
        pattern,
        description: `Conteúdo verificado${pendingFile ? ` em ${pendingFile}` : ''}: ${pattern}`
      });
    } else if (t === '--changed') {
      const target = tokens[i + 1] && !tokens[i + 1].startsWith('--') ? tokens[++i] : pendingFile;
      criteria.push({
        id: `crit-changed-${criteria.length + 1}`,
        kind: target ? 'file_hash_changed' : 'file_diff_nonempty',
        ...(target ? { path: target } : {}),
        description: target ? `Hash SHA-256 alterado em ${target}` : 'Diff não vazio verificado no workspace'
      });
    } else if (t === '--test') {
      criteria.push({
        id: `crit-test-${criteria.length + 1}`,
        kind: 'test_pass',
        description: 'Teste real executado com exit 0'
      });
    } else if (t === '--screenshot') {
      criteria.push({
        id: `crit-shot-${criteria.length + 1}`,
        kind: 'screenshot_captured',
        description: 'Screenshot PNG real capturado com SHA-256'
      });
    } else if (t === '--criteria' && i + 1 < tokens.length) {
      const desc = tokens[++i];
      criteria.push({
        id: `crit-custom-${criteria.length + 1}`,
        kind: 'custom_evidence',
        description: desc
      });
    } else if (t === '--max-attempts' && i + 1 < tokens.length) {
      const n = Number(tokens[++i]);
      if (Number.isSafeInteger(n) && n >= 1) budgets.maxAttempts = n;
    } else if (t === '--max-steps' && i + 1 < tokens.length) {
      const n = Number(tokens[++i]);
      if (Number.isSafeInteger(n) && n >= 1) budgets.maxStepsPerAttempt = n;
    } else {
      objectiveParts.push(t);
    }
  }

  return {
    objective: objectiveParts.join(' ').trim(),
    criteria,
    budgets
  };
}

/**
 * Parses composer/backend slash commands for P08:
 * /goal <objetivo>, /goal status|pause|resume|clear|edit,
 * /plan, /review, /status, /mcp, /skills, /compact.
 */
export function parseSlashCommand(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) return null;

  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const command = match[1].toLowerCase();
  const rest = (match[2] || '').trim();

  if (command === 'goal') {
    if (!rest || rest.toLowerCase() === 'status') {
      return { command: 'goal', subcommand: 'status', raw: trimmed };
    }
    const subMatch = /^([a-zA-Z]+)(?:\s+([\s\S]*))?$/.exec(rest);
    const firstWord = subMatch ? subMatch[1].toLowerCase() : '';
    const subRest = subMatch ? (subMatch[2] || '').trim() : '';

    if (firstWord === 'status' && !subRest) {
      return { command: 'goal', subcommand: 'status', raw: trimmed };
    }
    if (firstWord === 'pause') {
      return { command: 'goal', subcommand: 'pause', reason: subRest || 'Paused by operator', raw: trimmed };
    }
    if (firstWord === 'resume') {
      const verifiedStopped = /(?:^|\s)--verified(?:\s|$)/i.test(subRest);
      const note = subRest.replace(/--verified/gi, '').trim();
      return { command: 'goal', subcommand: 'resume', verifiedStopped, note, raw: trimmed };
    }
    if (firstWord === 'clear') {
      return { command: 'goal', subcommand: 'clear', reason: subRest || 'Cleared by operator', raw: trimmed };
    }
    if (firstWord === 'edit') {
      const parsed = parseGoalArguments(subRest);
      return {
        command: 'goal',
        subcommand: 'edit',
        objective: parsed.objective,
        criteria: parsed.criteria,
        budgets: parsed.budgets,
        raw: trimmed
      };
    }

    const parsed = parseGoalArguments(rest);
    return {
      command: 'goal',
      subcommand: 'create',
      objective: parsed.objective || rest,
      criteria: parsed.criteria,
      budgets: parsed.budgets,
      raw: trimmed
    };
  }

  if (command === 'plan') {
    return { command: 'plan', text: rest, raw: trimmed };
  }
  if (command === 'review') {
    return { command: 'review', text: rest, raw: trimmed };
  }
  if (command === 'status') {
    return { command: 'status', raw: trimmed };
  }
  if (command === 'mcp') {
    return { command: 'mcp', raw: trimmed };
  }
  if (command === 'skills') {
    return { command: 'skills', raw: trimmed };
  }
  if (command === 'compact') {
    return { command: 'compact', instruction: rest, raw: trimmed };
  }

  return null;
}

/**
 * Durable SQLite GoalStore for Kutter V08 (P08).
 * Persists session goals, acceptance criteria, scope, budgets, attempts, status,
 * checkpoints, evidence, blockers and before/after comparisons.
 * Never auto-resumes interrupted goals on boot without conscious reconciliation.
 */
export class GoalStore {
  constructor(dbFile) {
    if (!isAbsolute(dbFile)) throw new Error('GoalStore DB path must be absolute');
    mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        objective TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        budgets_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        checkpoints_json TEXT NOT NULL DEFAULT '[]',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        baseline_json TEXT,
        comparison_json TEXT,
        last_run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS goals_session_idx ON goals(session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS goals_status_idx ON goals(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS goal_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS goal_events_goal_idx ON goal_events(goal_id, seq);
    `);

    this.reconcileInFlightOnBoot();
  }

  reconcileInFlightOnBoot() {
    const now = new Date().toISOString();
    const stuck = this.db
      .prepare("SELECT * FROM goals WHERE status IN ('planning','executing','verifying')")
      .all();
    if (!stuck.length) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of stuck) {
        const blockers = parseJson(row.blockers_json, []);
        blockers.push({
          code: 'interrupted_by_restart',
          message: `Goal interrompido por reinício do processo durante "${row.status}"; requer reconciliação/retomada consciente.`,
          at: now
        });
        this.db
          .prepare("UPDATE goals SET status='interrupted', blockers_json=?, updated_at=? WHERE id=?")
          .run(safeJson(blockers), now, row.id);
        this.db
          .prepare('INSERT INTO goal_events(goal_id,session_id,type,status,payload_json,at) VALUES(?,?,?,?,?,?)')
          .run(
            row.id,
            row.session_id,
            'goal.interrupted',
            'interrupted',
            safeJson({ previousStatus: row.status, reason: 'restart_requires_conscious_resume' }),
            now
          );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  recordEvent(goalId, sessionId, type, status, payload = null) {
    const at = new Date().toISOString();
    const info = this.db
      .prepare('INSERT INTO goal_events(goal_id,session_id,type,status,payload_json,at) VALUES(?,?,?,?,?,?)')
      .run(goalId, sessionId, String(type || 'goal.event'), String(status || 'active'), safeJson(payload), at);
    return {
      seq: Number(info.lastInsertRowid),
      goalId,
      sessionId,
      type: String(type || 'goal.event'),
      status: String(status || 'active'),
      payload: payload ? redact(payload) : null,
      at
    };
  }

  fromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      sessionId: row.session_id,
      workspace: row.workspace,
      objective: row.objective,
      acceptanceCriteria: parseJson(row.acceptance_criteria_json, []),
      scope: parseJson(row.scope_json, {}),
      budgets: parseJson(row.budgets_json, DEFAULT_GOAL_BUDGETS),
      attempts: row.attempts ?? 0,
      status: row.status,
      checkpoints: parseJson(row.checkpoints_json, []),
      evidence: parseJson(row.evidence_json, []),
      blockers: parseJson(row.blockers_json, []),
      baseline: parseJson(row.baseline_json, null),
      comparison: parseJson(row.comparison_json, null),
      lastRunId: row.last_run_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? null
    };
  }

  get(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    return this.fromRow(this.db.prepare('SELECT * FROM goals WHERE id=?').get(id));
  }

  activeForSession(sessionId) {
    const row = this.db
      .prepare("SELECT * FROM goals WHERE session_id=? AND status NOT IN ('cleared') ORDER BY rowid DESC LIMIT 1")
      .get(sessionId);
    return this.fromRow(row);
  }

  list({ sessionId = null, workspace = null, limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    if (sessionId) {
      return this.db
        .prepare('SELECT * FROM goals WHERE session_id=? ORDER BY rowid DESC LIMIT ?')
        .all(sessionId, safeLimit)
        .map(r => this.fromRow(r));
    }
    if (workspace) {
      return this.db
        .prepare('SELECT * FROM goals WHERE workspace=? ORDER BY rowid DESC LIMIT ?')
        .all(resolve(workspace), safeLimit)
        .map(r => this.fromRow(r));
    }
    return this.db
      .prepare('SELECT * FROM goals ORDER BY rowid DESC LIMIT ?')
      .all(safeLimit)
      .map(r => this.fromRow(r));
  }

  events(goalId, { limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
    return this.db
      .prepare('SELECT * FROM goal_events WHERE goal_id=? ORDER BY seq ASC LIMIT ?')
      .all(goalId, safeLimit)
      .map(r => ({
        seq: Number(r.seq),
        goalId: r.goal_id,
        sessionId: r.session_id,
        type: r.type,
        status: r.status,
        payload: parseJson(r.payload_json, null),
        at: r.at
      }));
  }

  create({
    id = `goal_${randomUUID().slice(0, 12)}`,
    sessionId,
    workspace,
    objective,
    acceptanceCriteria = [],
    scope = {},
    budgets = {}
  }) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('sessionId required');
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw new Error('Absolute workspace required');
    if (typeof objective !== 'string' || !objective.trim() || objective.length > 4000) {
      throw new Error('Goal objective must be 1-4000 characters');
    }

    const now = new Date().toISOString();
    const normCriteria = normalizeCriteria(acceptanceCriteria);
    const normBudgets = normalizeGoalBudgets(budgets);
    const normScope = {
      workspace: resolve(workspace),
      allowedPaths: Array.isArray(scope?.allowedPaths) ? scope.allowedPaths.slice(0, 50) : [],
      mode: scope?.mode || 'orchestrate',
      permission: scope?.permission || 'ask',
      policyRevision: Number.isSafeInteger(scope?.policyRevision) ? scope.policyRevision : 1
    };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Mark any prior non-terminal active goal in this session as cleared (audit preserved)
      const prior = this.db
        .prepare("SELECT id FROM goals WHERE session_id=? AND status NOT IN ('completed','cleared','failed')")
        .all(sessionId);
      for (const p of prior) {
        this.db.prepare("UPDATE goals SET status='cleared', updated_at=? WHERE id=?").run(now, p.id);
        this.db
          .prepare('INSERT INTO goal_events(goal_id,session_id,type,status,payload_json,at) VALUES(?,?,?,?,?,?)')
          .run(p.id, sessionId, 'goal.cleared', 'cleared', safeJson({ reason: 'superseded_by_new_goal', replacementId: id }), now);
      }

      this.db
        .prepare(`
          INSERT INTO goals(
            id, session_id, workspace, objective, acceptance_criteria_json, scope_json, budgets_json,
            attempts, status, checkpoints_json, evidence_json, blockers_json,
            baseline_json, comparison_json, last_run_id, created_at, updated_at, completed_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `)
        .run(
          id,
          sessionId,
          resolve(workspace),
          objective.trim(),
          safeJson(normCriteria),
          safeJson(normScope),
          safeJson(normBudgets),
          0,
          'active',
          '[]',
          '[]',
          '[]',
          null,
          null,
          null,
          now,
          now,
          null
        );
      this.db
        .prepare('INSERT INTO goal_events(goal_id,session_id,type,status,payload_json,at) VALUES(?,?,?,?,?,?)')
        .run(id, sessionId, 'goal.created', 'active', safeJson({ objective: objective.trim(), criteriaCount: normCriteria.length, budgets: normBudgets }), now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.get(id);
  }

  edit(id, { objective = undefined, acceptanceCriteria = undefined, budgets = undefined, scope = undefined } = {}) {
    const current = this.get(id);
    if (!current) throw new Error('Goal unavailable');
    if (current.status === 'cleared') throw new Error('Cannot edit a cleared goal');

    const nextObjective =
      typeof objective === 'string' && objective.trim()
        ? objective.trim().slice(0, 4000)
        : current.objective;
    const nextCriteria =
      Array.isArray(acceptanceCriteria) && acceptanceCriteria.length > 0
        ? normalizeCriteria(acceptanceCriteria)
        : current.acceptanceCriteria;
    const nextBudgets =
      budgets && typeof budgets === 'object' && Object.keys(budgets).length > 0
        ? normalizeGoalBudgets({ ...current.budgets, ...budgets })
        : current.budgets;
    const nextScope = scope && typeof scope === 'object' ? { ...current.scope, ...scope } : current.scope;
    const nextStatus = current.status === 'completed' || current.status === 'budget_exhausted' ? 'active' : current.status;
    const now = new Date().toISOString();

    this.db
      .prepare(`
        UPDATE goals SET
          objective=?, acceptance_criteria_json=?, budgets_json=?, scope_json=?,
          status=?, updated_at=?, completed_at=CASE WHEN ?='completed' THEN completed_at ELSE NULL END
        WHERE id=?
      `)
      .run(
        nextObjective,
        safeJson(nextCriteria),
        safeJson(nextBudgets),
        safeJson(nextScope),
        nextStatus,
        now,
        nextStatus,
        id
      );

    this.recordEvent(id, current.sessionId, 'goal.edited', nextStatus, {
      objective: nextObjective,
      criteriaCount: nextCriteria.length,
      budgets: nextBudgets
    });
    return this.get(id);
  }

  pause(id, reason = 'Paused by operator') {
    const current = this.get(id);
    if (!current) throw new Error('Goal unavailable');
    if (['completed', 'cleared'].includes(current.status)) return current;
    const now = new Date().toISOString();
    const blockers = [...current.blockers, { code: 'paused', message: String(reason).slice(0, 500), at: now }].slice(-30);
    this.db
      .prepare("UPDATE goals SET status='paused', blockers_json=?, updated_at=? WHERE id=?")
      .run(safeJson(blockers), now, id);
    this.recordEvent(id, current.sessionId, 'goal.paused', 'paused', { reason });
    return this.get(id);
  }

  resume(id, { verifiedStopped = false, note = '' } = {}) {
    const current = this.get(id);
    if (!current) throw new Error('Goal unavailable');
    if (current.status === 'cleared') throw new Error('Cannot resume a cleared goal');
    if (current.status === 'completed') return current;
    if (current.status === 'interrupted' && verifiedStopped !== true) {
      throw new Error('Goal interrupted by restart requires explicit verifiedStopped=true confirmation (--verified) before resuming');
    }
    const now = new Date().toISOString();
    const remainingBlockers = current.blockers.filter(b => b.code !== 'paused' && b.code !== 'interrupted_by_restart');
    this.db
      .prepare("UPDATE goals SET status='active', blockers_json=?, updated_at=? WHERE id=?")
      .run(safeJson(remainingBlockers), now, id);
    this.recordEvent(id, current.sessionId, 'goal.resumed', 'active', {
      previousStatus: current.status,
      verifiedStopped: Boolean(verifiedStopped),
      note: note || null
    });
    return this.get(id);
  }

  reconcile(id, { verifiedStopped = false, action = 'pause' } = {}) {
    const current = this.get(id);
    if (!current) throw new Error('Goal unavailable');
    if (current.status !== 'interrupted') {
      throw new Error(`Goal is not interrupted (current status: ${current.status})`);
    }
    if (verifiedStopped !== true) {
      throw new Error('Explicit verifiedStopped=true confirmation required for goal reconciliation');
    }
    if (action === 'resume') return this.resume(id, { verifiedStopped: true, note: 'reconciled_resume' });
    if (action === 'pause') {
      const now = new Date().toISOString();
      const remaining = current.blockers.filter(b => b.code !== 'interrupted_by_restart');
      this.db
        .prepare("UPDATE goals SET status='paused', blockers_json=?, updated_at=? WHERE id=?")
        .run(safeJson(remaining), now, id);
      this.recordEvent(id, current.sessionId, 'goal.reconciled', 'paused', { action: 'pause' });
      return this.get(id);
    }
    if (action === 'cancel' || action === 'clear') {
      return this.clear(id, 'reconciled_cancelled');
    }
    throw new Error(`Unsupported goal reconcile action: ${String(action)}`);
  }

  clear(id, reason = 'Cleared by operator') {
    const current = this.get(id);
    if (!current) throw new Error('Goal unavailable');
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE goals SET status='cleared', updated_at=? WHERE id=?")
      .run(now, id);
    this.recordEvent(id, current.sessionId, 'goal.cleared', 'cleared', { reason });
    return this.get(id);
  }

  updateProgress(id, patch = {}) {
    const current = this.get(id);
    if (!current) throw new Error('Goal unavailable');
    const nextStatus = patch.status ?? current.status;
    if (!GOAL_STATUS_SET.has(nextStatus)) throw new Error(`Invalid goal status: ${nextStatus}`);

    const now = new Date().toISOString();
    const attempts = patch.attempts !== undefined ? Number(patch.attempts) : current.attempts;
    const acceptanceCriteria = patch.acceptanceCriteria ?? current.acceptanceCriteria;
    const checkpoints = patch.checkpoints ?? current.checkpoints;
    const evidence = patch.evidence ?? current.evidence;
    const blockers = patch.blockers ?? current.blockers;
    const baseline = patch.baseline !== undefined ? patch.baseline : current.baseline;
    const comparison = patch.comparison !== undefined ? patch.comparison : current.comparison;
    const lastRunId = patch.lastRunId !== undefined ? patch.lastRunId : current.lastRunId;
    const scope = patch.scope ?? current.scope;
    const completedAt = nextStatus === 'completed' ? (current.completedAt || now) : current.completedAt;

    this.db
      .prepare(`
        UPDATE goals SET
          status=?, attempts=?, acceptance_criteria_json=?, scope_json=?,
          checkpoints_json=?, evidence_json=?, blockers_json=?,
          baseline_json=?, comparison_json=?, last_run_id=?,
          updated_at=?, completed_at=?
        WHERE id=?
      `)
      .run(
        nextStatus,
        attempts,
        safeJson(acceptanceCriteria),
        safeJson(scope),
        safeJson(checkpoints.slice(-24)),
        safeJson(evidence.slice(-40)),
        safeJson(blockers.slice(-30)),
        baseline ? safeJson(baseline) : null,
        comparison ? safeJson(comparison) : null,
        lastRunId,
        now,
        completedAt,
        id
      );

    if (patch.eventType !== false) {
      this.recordEvent(
        id,
        current.sessionId,
        patch.eventType || `goal.${nextStatus}`,
        nextStatus,
        patch.eventPayload ?? { attempts, blockersCount: blockers.length, evidenceCount: evidence.length }
      );
    }
    return this.get(id);
  }

  close() {
    this.db.close();
  }
}

// ============================================================================
// Before / After Snapshot & Objective Comparison
// ============================================================================

export async function captureWorkspaceSnapshot(workspace, { maxFiles = MAX_SNAPSHOT_FILES } = {}) {
  const rootReal = await realpath(resolve(workspace));
  const files = {};
  let count = 0;
  let truncated = false;

  async function walk(dir, relPrefix = '') {
    if (count >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (count >= maxFiles) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SNAPSHOT_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(join(dir, entry.name), relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        if (SENSITIVE_NAME_RE.test(entry.name) || SENSITIVE_EXT_RE.test(entry.name)) continue;
        const full = join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        try {
          const st = await lstat(full);
          if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_SNAPSHOT_FILE_BYTES) continue;
          const buf = await readFile(full);
          const hash = sha256(buf);
          const isText = !buf.includes(0);
          const text = isText ? buf.toString('utf8') : null;
          files[rel] = {
            sha256: hash,
            bytes: st.size,
            lines: text !== null ? (text.length ? text.replace(/\r\n/g, '\n').split('\n').length : 0) : null,
            text: text !== null && text.length <= 32000 ? text : null
          };
          count++;
        } catch {}
      }
    }
  }

  await walk(rootReal);

  let git = null;
  if (existsSync(join(rootReal, '.git'))) {
    try {
      const gs = await gitStatusTool(rootReal, {});
      git = { clean: gs.clean, entries: gs.entries?.slice(0, 50) ?? [] };
    } catch {}
  }

  return {
    capturedAt: new Date().toISOString(),
    workspace: rootReal,
    fileCount: count,
    truncated,
    files,
    git
  };
}

export function compareSnapshots(beforeSnap, afterSnap, { toolExecutions = [], durationMs = 0 } = {}) {
  const beforeFiles = beforeSnap?.files || {};
  const afterFiles = afterSnap?.files || {};
  const allPaths = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])].sort();

  const filesAdded = [];
  const filesModified = [];
  const filesRemoved = [];
  const hashesBefore = {};
  const hashesAfter = {};
  const diffs = [];
  let addedLines = 0;
  let removedLines = 0;

  for (const p of allPaths) {
    const b = beforeFiles[p] || null;
    const a = afterFiles[p] || null;
    if (b && !a) {
      filesRemoved.push(p);
      hashesBefore[p] = b.sha256;
    } else if (!b && a) {
      filesAdded.push(p);
      hashesAfter[p] = a.sha256;
      if (typeof a.text === 'string') {
        const d = computeUnifiedDiff('', a.text, { fromLabel: '/dev/null', toLabel: `b/${p}`, maxDiffChars: 4000 });
        addedLines += d.addedLines;
        diffs.push({ path: p, kind: 'added', addedLines: d.addedLines, removedLines: 0, diff: d.diff });
      }
    } else if (b && a && b.sha256 !== a.sha256) {
      filesModified.push(p);
      hashesBefore[p] = b.sha256;
      hashesAfter[p] = a.sha256;
      if (typeof b.text === 'string' && typeof a.text === 'string') {
        const d = computeUnifiedDiff(b.text, a.text, { fromLabel: `a/${p}`, toLabel: `b/${p}`, maxDiffChars: 4000 });
        addedLines += d.addedLines;
        removedLines += d.removedLines;
        diffs.push({ path: p, kind: 'modified', addedLines: d.addedLines, removedLines: d.removedLines, diff: d.diff });
      }
    }
  }

  const exitCodes = [];
  const screenshots = [];
  let passedCommands = 0;
  let failedCommands = 0;

  for (const exec of toolExecutions) {
    if (exec.status === 'completed') {
      if (['run_test', 'run_script', 'run_command', 'lint', 'typecheck', 'build', 'verify'].includes(exec.toolName)) {
        const code = exec.data?.code ?? exec.artifactRefs?.find(r => r.kind === 'process_log')?.code ?? null;
        if (code !== null) {
          exitCodes.push({ callId: exec.callId, toolName: exec.toolName, code, passed: code === 0 });
          if (code === 0) passedCommands++;
          else failedCommands++;
        }
      }
      for (const ref of exec.artifactRefs || []) {
        if (ref.kind === 'screenshot' && typeof ref.sha256 === 'string') {
          screenshots.push({
            callId: exec.callId,
            artifactId: ref.artifactId || null,
            sha256: ref.sha256,
            bytes: ref.bytes ?? null,
            url: ref.url ?? null
          });
        }
      }
    }
  }

  const totalChangedFiles = filesAdded.length + filesModified.length + filesRemoved.length;
  return {
    comparedAt: new Date().toISOString(),
    filesAdded,
    filesModified,
    filesRemoved,
    hashesBefore,
    hashesAfter,
    diffs: diffs.slice(0, 20),
    exitCodes,
    screenshots,
    metrics: {
      totalChangedFiles,
      addedLines,
      removedLines,
      toolCalls: toolExecutions.length,
      completedToolCalls: toolExecutions.filter(e => e.status === 'completed').length,
      passedCommands,
      failedCommands,
      screenshotsCount: screenshots.length,
      durationMs: Number.isSafeInteger(durationMs) ? durationMs : 0
    }
  };
}

// ============================================================================
// Objective Acceptance Criteria Verification (Never Trusts Model Claim Alone)
// ============================================================================

export async function verifyAcceptanceCriteria({
  workspace,
  criteria = [],
  beforeSnap = null,
  afterSnap = null,
  comparison = null,
  toolExecutions = []
}) {
  const results = [];

  for (const crit of criteria) {
    const base = { ...crit, verified: false, evidence: null };
    try {
      if (crit.kind === 'file_exists') {
        if (!crit.path) {
          base.evidence = { ok: false, reason: 'Critério file_exists sem path definido.' };
        } else {
          try {
            const full = await resolveWorkspaceFile(workspace, crit.path);
            const info = await stat(full);
            if (info.isFile()) {
              const hash = sha256(await readFile(full));
              base.verified = true;
              base.evidence = { ok: true, path: crit.path, sha256: hash, bytes: info.size };
            } else {
              base.evidence = { ok: false, path: crit.path, reason: 'Destino não é arquivo regular.' };
            }
          } catch (err) {
            base.evidence = { ok: false, path: crit.path, reason: String(err?.message || err) };
          }
        }
      } else if (crit.kind === 'file_contains') {
        if (!crit.path || !crit.pattern) {
          base.evidence = { ok: false, reason: 'Critério file_contains requer path e pattern.' };
        } else {
          try {
            const full = await resolveWorkspaceFile(workspace, crit.path);
            const buf = await readFile(full);
            const content = buf.toString('utf8');
            const matched = crit.regex
              ? new RegExp(crit.pattern).test(content)
              : content.includes(crit.pattern);
            base.verified = matched;
            base.evidence = {
              ok: matched,
              path: crit.path,
              sha256: sha256(buf),
              pattern: crit.pattern,
              reason: matched ? 'Conteúdo verificado em disco.' : 'Padrão não encontrado no arquivo.'
            };
          } catch (err) {
            base.evidence = { ok: false, path: crit.path, reason: String(err?.message || err) };
          }
        }
      } else if (crit.kind === 'file_hash_changed') {
        if (!crit.path) {
          base.evidence = { ok: false, reason: 'Critério file_hash_changed requer path.' };
        } else {
          const normPath = crit.path.replaceAll('\\', '/');
          const beforeHash = beforeSnap?.files?.[normPath]?.sha256 ?? null;
          let afterHash = afterSnap?.files?.[normPath]?.sha256 ?? null;
          if (!afterHash) {
            try {
              const full = await resolveWorkspaceFile(workspace, normPath);
              afterHash = sha256(await readFile(full));
            } catch {}
          }
          const changed = Boolean(afterHash && afterHash !== beforeHash);
          base.verified = changed;
          base.evidence = {
            ok: changed,
            path: normPath,
            beforeSha256: beforeHash,
            afterSha256: afterHash,
            reason: changed ? 'SHA-256 alterado com evidência real.' : 'Arquivo ausente ou hash inalterado.'
          };
        }
      } else if (crit.kind === 'file_diff_nonempty') {
        const target = crit.path ? crit.path.replaceAll('\\', '/') : null;
        const matchingDiffs = target
          ? (comparison?.diffs || []).filter(d => d.path === target)
          : (comparison?.diffs || []);
        const ok = matchingDiffs.length > 0;
        base.verified = ok;
        base.evidence = {
          ok,
          changedFiles: matchingDiffs.map(d => d.path),
          addedLines: matchingDiffs.reduce((s, d) => s + (d.addedLines || 0), 0),
          removedLines: matchingDiffs.reduce((s, d) => s + (d.removedLines || 0), 0),
          reason: ok ? 'Diff real não vazio confirmado.' : 'Nenhuma alteração real detectada.'
        };
      } else if (crit.kind === 'test_pass' || crit.kind === 'command_exit_zero') {
        const wanted = crit.command ? crit.command.toLowerCase() : null;
        const matching = (comparison?.exitCodes || []).filter(e => {
          if (crit.kind === 'test_pass' && !wanted) {
            return ['run_test', 'verify', 'run_script', 'run_command'].includes(e.toolName);
          }
          if (wanted) return e.toolName.toLowerCase() === wanted;
          return true;
        });
        const passed = matching.some(e => e.code === 0);
        base.verified = passed;
        base.evidence = {
          ok: passed,
          runs: matching,
          reason: passed
            ? 'Execução real concluída com exit 0.'
            : matching.length
              ? `Execução retornou código diferente de 0 (${matching.map(m => m.code).join(', ')}).`
              : 'Nenhuma execução real de teste/comando observada.'
        };
      } else if (crit.kind === 'screenshot_captured') {
        const shots = (comparison?.screenshots || []).filter(s => typeof s.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(s.sha256));
        const ok = shots.length > 0;
        base.verified = ok;
        base.evidence = {
          ok,
          screenshots: shots,
          reason: ok ? 'Screenshot PNG real verificado com SHA-256.' : 'Nenhum screenshot real capturado.'
        };
      } else if (crit.kind === 'metric_threshold') {
        const val = comparison?.metrics?.[crit.metric];
        const op = crit.op || '>=';
        const thr = crit.threshold;
        let ok = false;
        if (typeof val === 'number' && typeof thr === 'number') {
          if (op === '>=') ok = val >= thr;
          else if (op === '<=') ok = val <= thr;
          else if (op === '>') ok = val > thr;
          else if (op === '<') ok = val < thr;
          else if (op === '==') ok = val === thr;
        }
        base.verified = ok;
        base.evidence = {
          ok,
          metric: crit.metric,
          observed: val ?? null,
          op,
          threshold: thr ?? null,
          reason: ok ? 'Métrica verificada dentro do limiar.' : 'Métrica indisponível ou fora do limiar.'
        };
      } else {
        // custom_evidence: NEVER passes on model text alone — requires real observed tool/diff/test/screenshot evidence
        const hasRealDiff = (comparison?.metrics?.totalChangedFiles ?? 0) > 0;
        const hasPassedExec = (comparison?.metrics?.passedCommands ?? 0) > 0;
        const hasShot = (comparison?.metrics?.screenshotsCount ?? 0) > 0;
        const hasCompletedTool = toolExecutions.some(e => e.status === 'completed');
        const ok = hasRealDiff || hasPassedExec || hasShot || hasCompletedTool;
        base.verified = ok;
        base.evidence = {
          ok,
          hasRealDiff,
          hasPassedExec,
          hasShot,
          completedToolCalls: toolExecutions.filter(e => e.status === 'completed').length,
          reason: ok
            ? 'Evidência real de execução/verificação por ferramenta registrada.'
            : 'Nenhuma evidência objetiva de ferramenta/diff/teste observada (declaração textual do modelo não conclui o objetivo).'
        };
      }
    } catch (err) {
      base.verified = false;
      base.evidence = { ok: false, reason: String(err?.message || err) };
    }
    results.push(base);
  }

  const verifiedCount = results.filter(r => r.verified).length;
  const allPassed = results.length > 0 && verifiedCount === results.length;
  return {
    allPassed,
    verifiedCount,
    totalCount: results.length,
    criteria: results
  };
}

export function formatGoalContextBlock(goal) {
  if (!goal || goal.status === 'cleared') return '';
  const criteriaLines = (goal.acceptanceCriteria || []).map(
    c => `- [${c.verified ? 'VERIFICADO' : 'PENDENTE'}] (${c.kind}) ${c.description}`
  );
  const blockerLines = (goal.blockers || []).slice(-3).map(b => `- ${b.code}: ${b.message}`);
  const lines = [
    `Goal ID: ${goal.id}`,
    `Status atual: ${goal.status} (tentativas: ${goal.attempts}/${goal.budgets?.maxAttempts ?? DEFAULT_GOAL_BUDGETS.maxAttempts})`,
    `Objetivo persistente: ${goal.objective}`,
    'Critérios objetivos de aceitação (verificados pelo host, nunca por declaração textual):',
    ...(criteriaLines.length ? criteriaLines : ['- [PENDENTE] Evidência verificada por ferramenta/diff/teste'])
  ];
  if (goal.comparison?.metrics) {
    const m = goal.comparison.metrics;
    lines.push(
      `Última comparação verificada: arquivos alterados=${m.totalChangedFiles}, +${m.addedLines}/-${m.removedLines} linhas, comandos exit 0=${m.passedCommands}, falhas=${m.failedCommands}, screenshots=${m.screenshotsCount}.`
    );
  }
  if (blockerLines.length) {
    lines.push('Bloqueios recentes:', ...blockerLines);
  }
  lines.push(
    'Regras do Goal: siga Planejar → Executar → Verificar; respeite o modo e permissão vigentes sem elevar privilégios; não declare conclusão sem evidência verificada.'
  );
  return lines.join('\n');
}

export function formatGoalStatusReport(goal) {
  if (!goal) {
    return 'Nenhum objetivo persistente (/goal) ativo nesta sessão. Use `/goal <objetivo>` para definir um.';
  }
  const lines = [
    `Objetivo persistente (${goal.id})`,
    `Status: ${goal.status} · Tentativas: ${goal.attempts}/${goal.budgets?.maxAttempts ?? DEFAULT_GOAL_BUDGETS.maxAttempts}`,
    `Objetivo: ${goal.objective}`,
    'Critérios de aceitação:'
  ];
  for (const c of goal.acceptanceCriteria || []) {
    const detail = c.evidence?.reason ? ` — ${c.evidence.reason}` : '';
    lines.push(`- [${c.verified ? 'OK' : 'PENDENTE'}] ${c.description}${detail}`);
  }
  if (goal.comparison?.metrics) {
    const m = goal.comparison.metrics;
    lines.push(
      `Comparação antes/depois: ${m.totalChangedFiles} arquivo(s) alterado(s) (+${m.addedLines}/-${m.removedLines}), ${m.passedCommands} comando(s) exit 0, ${m.failedCommands} falha(s), ${m.screenshotsCount} screenshot(s).`
    );
  }
  if (goal.blockers?.length) {
    lines.push('Bloqueios:');
    for (const b of goal.blockers.slice(-5)) {
      lines.push(`- [${b.code}] ${b.message}`);
    }
  }
  return lines.join('\n');
}

export function goalRequiresMutation(goal) {
  return (goal?.acceptanceCriteria || []).some(c => {
    if (MUTATING_CRITERION_KINDS.has(c.kind)) return true;
    if (c.kind === 'file_exists' && c.path) {
      return !existsSync(resolve(goal.workspace, c.path));
    }
    return false;
  });
}

/**
 * Runs the bounded Plan -> Execute -> Verify -> Continue loop for a persisted goal.
 * Strictly obeys V08.1 mode/permission (never elevates mode or permission, never creates external schedules),
 * never declares completed on model text alone, and stops honestly on approval/pause/blocker/budget.
 */
export async function runGoalCycle({
  goalStore,
  goalId,
  getExecutionState,
  executeAttempt,
  isPaused = () => false,
  signal = null,
  onGoalEvent = null
}) {
  let goal = goalStore.get(goalId);
  if (!goal) throw new Error('Goal unavailable');
  if (goal.status === 'cleared') throw new Error('Goal is cleared');
  if (goal.status === 'interrupted') {
    throw new Error('Goal interrupted by restart; reconcile/resume explicitly with verifiedStopped=true first');
  }
  if (goal.status === 'completed') {
    return { goal, completed: true, attemptsRun: 0, lastAttemptOutcome: null };
  }

  const budgets = normalizeGoalBudgets(goal.budgets);
  const cycleStartedAt = Date.now();
  let baselineSnap = goal.baseline;
  if (!baselineSnap) {
    baselineSnap = await captureWorkspaceSnapshot(goal.workspace);
    goal = goalStore.updateProgress(goal.id, {
      status: 'planning',
      baseline: baselineSnap,
      eventType: 'goal.baseline_captured',
      eventPayload: { fileCount: baselineSnap.fileCount }
    });
    onGoalEvent?.('goal.baseline_captured', { goalId: goal.id, fileCount: baselineSnap.fileCount });
  }

  const accumulatedToolExecutions = [];
  let totalToolCalls = 0;
  let totalObservedTokens = 0;
  let attemptsRun = 0;
  let lastAttemptOutcome = null;

  while (true) {
    if (signal?.aborted) {
      goal = goalStore.pause(goal.id, 'Cancelled by operator');
      onGoalEvent?.('goal.paused', { goalId: goal.id, reason: 'cancelled' });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }
    if (isPaused()) {
      goal = goalStore.pause(goal.id, 'Paused by operator');
      onGoalEvent?.('goal.paused', { goalId: goal.id, reason: 'paused' });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    const execState = getExecutionState();
    const effective = resolveEffectivePolicy(
      { mode: execState.mode, permission: execState.permission },
      { isolated: false, revision: execState.revision }
    );

    if (goal.attempts >= budgets.maxAttempts) {
      const blockers = [
        ...goal.blockers,
        {
          code: 'budget_attempts_exceeded',
          message: `Orçamento máximo de tentativas atingido (${goal.attempts}/${budgets.maxAttempts}) sem satisfazer todos os critérios objetivos.`,
          at: new Date().toISOString()
        }
      ];
      goal = goalStore.updateProgress(goal.id, {
        status: 'budget_exhausted',
        blockers,
        eventType: 'goal.budget_exhausted',
        eventPayload: { attempts: goal.attempts, maxAttempts: budgets.maxAttempts }
      });
      onGoalEvent?.('goal.budget_exhausted', { goalId: goal.id, attempts: goal.attempts, maxAttempts: budgets.maxAttempts });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    if (Date.now() - cycleStartedAt >= budgets.maxDurationMs) {
      const blockers = [
        ...goal.blockers,
        {
          code: 'budget_duration_exceeded',
          message: `Orçamento máximo de duração do objetivo atingido (${budgets.maxDurationMs} ms).`,
          at: new Date().toISOString()
        }
      ];
      goal = goalStore.updateProgress(goal.id, {
        status: 'budget_exhausted',
        blockers,
        eventType: 'goal.budget_exhausted',
        eventPayload: { durationMs: Date.now() - cycleStartedAt, maxDurationMs: budgets.maxDurationMs }
      });
      onGoalEvent?.('goal.budget_exhausted', { goalId: goal.id, reason: 'duration' });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    const nextAttempt = goal.attempts + 1;
    const phase = effective.effectiveReadOnly ? 'planning' : 'executing';
    goal = goalStore.updateProgress(goal.id, {
      status: phase,
      attempts: nextAttempt,
      scope: {
        ...goal.scope,
        mode: execState.mode,
        permission: execState.permission,
        policyRevision: execState.revision
      },
      eventType: 'goal.attempt_started',
      eventPayload: { attempt: nextAttempt, phase, mode: execState.mode, permission: execState.permission }
    });
    onGoalEvent?.('goal.attempt_started', { goalId: goal.id, attempt: nextAttempt, phase, mode: execState.mode, permission: execState.permission });

    const attemptStart = Date.now();
    const pendingCriteriaSummary = goal.acceptanceCriteria
      .filter(c => !c.verified)
      .map(c => `- (${c.kind}) ${c.description}`)
      .join('\n');

    const promptForAttempt =
      nextAttempt === 1
        ? `Objetivo persistente (/goal): ${goal.objective}\nCritérios objetivos pendentes:\n${pendingCriteriaSummary}\nSiga Planejar → Executar → Verificar respeitando o modo "${execState.mode}" e permissão "${execState.permission}".`
        : `Continuação do objetivo (/goal — tentativa ${nextAttempt}/${budgets.maxAttempts}): ${goal.objective}\nCritérios objetivos ainda pendentes após verificação real anterior:\n${pendingCriteriaSummary}\nCorrija com ferramentas reais e evidências objetivas.`;

    let attemptRes;
    try {
      attemptRes = await executeAttempt({
        goal,
        attempt: nextAttempt,
        prompt: promptForAttempt,
        budgets: {
          maxSteps: budgets.maxStepsPerAttempt,
          maxToolCalls: Math.max(1, budgets.maxToolCalls - totalToolCalls),
          maxDurationMs: Math.max(1000, budgets.maxDurationMs - (Date.now() - cycleStartedAt)),
          ...(budgets.maxTokens !== null ? { maxTokens: Math.max(1, budgets.maxTokens - totalObservedTokens) } : {})
        }
      });
    } catch (err) {
      const msg = String(err?.message || err);
      const isCancel = signal?.aborted || /Cancelled by user/i.test(msg);
      const nextStatus = isCancel ? 'paused' : 'failed';
      const blockers = [...goal.blockers, { code: isCancel ? 'cancelled' : 'attempt_error', message: msg.slice(0, 500), at: new Date().toISOString() }];
      goal = goalStore.updateProgress(goal.id, { status: nextStatus, blockers });
      onGoalEvent?.(`goal.${nextStatus}`, { goalId: goal.id, attempt: nextAttempt, error: msg });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome: null };
    }

    attemptsRun++;
    lastAttemptOutcome = attemptRes;

    const attemptExecs = Array.isArray(attemptRes?.evidence?.toolExecutions)
      ? attemptRes.evidence.toolExecutions
      : [];
    accumulatedToolExecutions.push(...attemptExecs);
    totalToolCalls += Number(attemptRes?.toolCalls ?? attemptExecs.length ?? 0);
    const usage = attemptRes?.normalizedUsage || attemptRes?.usage || null;
    if (usage) {
      const obs = (usage.inputTokens ?? usage.prompt_tokens ?? 0) + (usage.outputTokens ?? usage.completion_tokens ?? 0);
      if (Number.isFinite(obs) && obs > 0) totalObservedTokens += obs;
    }

    // Waiting for approval: stop immediately without looping or claiming completion
    if (
      attemptRes?.loopStatus === 'blocked' &&
      (attemptRes?.stopReason === 'approval_required' || attemptRes?.stopReason === 'isolation_unavailable')
    ) {
      const blockers = [
        ...goal.blockers,
        {
          code: attemptRes.stopReason,
          message: `Aprovação pendente na tentativa ${nextAttempt}: ${attemptRes.pendingApprovals?.[0]?.description || 'confirmação obrigatória'}`,
          at: new Date().toISOString()
        }
      ];
      goal = goalStore.updateProgress(goal.id, {
        status: 'waiting_approval',
        blockers,
        lastRunId: attemptRes.jobId ?? goal.lastRunId,
        checkpoints: [
          ...goal.checkpoints,
          { attempt: nextAttempt, phase: 'waiting_approval', stopReason: attemptRes.stopReason, at: new Date().toISOString() }
        ],
        eventType: 'goal.waiting_approval',
        eventPayload: { attempt: nextAttempt, pendingApprovals: attemptRes.pendingApprovals ?? [] }
      });
      onGoalEvent?.('goal.waiting_approval', { goalId: goal.id, attempt: nextAttempt, pendingApprovals: attemptRes.pendingApprovals ?? [] });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    // Paused / strategy changed
    if (
      attemptRes?.loopStatus === 'blocked' &&
      (attemptRes?.stopReason === 'paused' || attemptRes?.stopReason === 'strategy_changed')
    ) {
      goal = goalStore.pause(goal.id, `Pausado na tentativa ${nextAttempt} (${attemptRes.stopReason}).`);
      onGoalEvent?.('goal.paused', { goalId: goal.id, attempt: nextAttempt, stopReason: attemptRes.stopReason });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    // Verification phase (objective, host-side)
    goal = goalStore.updateProgress(goal.id, {
      status: 'verifying',
      lastRunId: attemptRes?.jobId ?? goal.lastRunId,
      eventType: 'goal.verifying',
      eventPayload: { attempt: nextAttempt }
    });

    const afterSnap = await captureWorkspaceSnapshot(goal.workspace);
    const comparison = compareSnapshots(baselineSnap, afterSnap, {
      toolExecutions: accumulatedToolExecutions,
      durationMs: Date.now() - cycleStartedAt
    });
    const verification = await verifyAcceptanceCriteria({
      workspace: goal.workspace,
      criteria: goal.acceptanceCriteria,
      beforeSnap: baselineSnap,
      afterSnap,
      comparison,
      toolExecutions: accumulatedToolExecutions
    });

    const attemptCheckpoint = {
      attempt: nextAttempt,
      at: new Date().toISOString(),
      durationMs: Date.now() - attemptStart,
      mode: execState.mode,
      permission: execState.permission,
      verifiedCount: verification.verifiedCount,
      totalCount: verification.totalCount,
      changedFiles: comparison.metrics.totalChangedFiles,
      passedCommands: comparison.metrics.passedCommands,
      failedCommands: comparison.metrics.failedCommands,
      screenshotsCount: comparison.metrics.screenshotsCount,
      runId: attemptRes?.jobId ?? null
    };

    const newEvidence = [
      ...goal.evidence,
      {
        attempt: nextAttempt,
        at: new Date().toISOString(),
        verifiedCount: verification.verifiedCount,
        totalCount: verification.totalCount,
        comparisonSummary: comparison.metrics,
        filesAdded: comparison.filesAdded,
        filesModified: comparison.filesModified,
        filesRemoved: comparison.filesRemoved,
        exitCodes: comparison.exitCodes,
        screenshots: comparison.screenshots
      }
    ];

    if (verification.allPassed) {
      goal = goalStore.updateProgress(goal.id, {
        status: 'completed',
        acceptanceCriteria: verification.criteria,
        checkpoints: [...goal.checkpoints, attemptCheckpoint],
        evidence: newEvidence,
        comparison,
        blockers: [],
        eventType: 'goal.completed',
        eventPayload: {
          attempt: nextAttempt,
          verifiedCount: verification.verifiedCount,
          metrics: comparison.metrics
        }
      });
      onGoalEvent?.('goal.completed', { goalId: goal.id, attempt: nextAttempt, metrics: comparison.metrics });
      return { goal, completed: true, attemptsRun, lastAttemptOutcome };
    }

    // If current mode is read-only (plan) and unverified criteria require mutation, block honestly without elevating mode
    if (effective.effectiveReadOnly && goalRequiresMutation(goal)) {
      const blockers = [
        ...goal.blockers,
        {
          code: 'mode_plan_forbids_mutation',
          message: `Modo atual "${execState.mode}" é somente leitura e impede mutações/execução exigidas pelos critérios. Altere o modo manualmente para executar.`,
          at: new Date().toISOString()
        }
      ];
      goal = goalStore.updateProgress(goal.id, {
        status: 'blocked',
        acceptanceCriteria: verification.criteria,
        checkpoints: [...goal.checkpoints, attemptCheckpoint],
        evidence: newEvidence,
        comparison,
        blockers,
        eventType: 'goal.blocked',
        eventPayload: { attempt: nextAttempt, reason: 'mode_plan_forbids_mutation' }
      });
      onGoalEvent?.('goal.blocked', { goalId: goal.id, attempt: nextAttempt, reason: 'mode_plan_forbids_mutation' });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    // Check secondary budgets (tokens / toolCalls)
    if (budgets.maxTokens !== null && totalObservedTokens >= budgets.maxTokens) {
      const blockers = [
        ...goal.blockers,
        {
          code: 'budget_tokens_exceeded',
          message: `Orçamento de tokens do objetivo atingido (${totalObservedTokens}/${budgets.maxTokens}).`,
          at: new Date().toISOString()
        }
      ];
      goal = goalStore.updateProgress(goal.id, {
        status: 'budget_exhausted',
        acceptanceCriteria: verification.criteria,
        checkpoints: [...goal.checkpoints, attemptCheckpoint],
        evidence: newEvidence,
        comparison,
        blockers,
        eventType: 'goal.budget_exhausted',
        eventPayload: { totalObservedTokens, maxTokens: budgets.maxTokens }
      });
      onGoalEvent?.('goal.budget_exhausted', { goalId: goal.id, reason: 'tokens' });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    if (totalToolCalls >= budgets.maxToolCalls) {
      const blockers = [
        ...goal.blockers,
        {
          code: 'budget_tool_calls_exceeded',
          message: `Orçamento de chamadas de ferramenta do objetivo atingido (${totalToolCalls}/${budgets.maxToolCalls}).`,
          at: new Date().toISOString()
        }
      ];
      goal = goalStore.updateProgress(goal.id, {
        status: 'budget_exhausted',
        acceptanceCriteria: verification.criteria,
        checkpoints: [...goal.checkpoints, attemptCheckpoint],
        evidence: newEvidence,
        comparison,
        blockers,
        eventType: 'goal.budget_exhausted',
        eventPayload: { totalToolCalls, maxToolCalls: budgets.maxToolCalls }
      });
      onGoalEvent?.('goal.budget_exhausted', { goalId: goal.id, reason: 'tool_calls' });
      return { goal, completed: false, attemptsRun, lastAttemptOutcome };
    }

    // Record failed verification reasons and proceed to next attempt (or exit at top of loop if attempts reached)
    const unmet = verification.criteria.filter(c => !c.verified);
    const blockers = [
      ...goal.blockers,
      {
        code: 'criteria_unmet',
        message: `Tentativa ${nextAttempt}: ${unmet.length}/${verification.totalCount} critério(s) pendente(s) (${unmet.map(u => u.description).join('; ').slice(0, 350)})`,
        at: new Date().toISOString()
      }
    ];
    goal = goalStore.updateProgress(goal.id, {
      status: 'active',
      acceptanceCriteria: verification.criteria,
      checkpoints: [...goal.checkpoints, attemptCheckpoint],
      evidence: newEvidence,
      comparison,
      blockers,
      eventType: 'goal.verified',
      eventPayload: {
        attempt: nextAttempt,
        allPassed: false,
        verifiedCount: verification.verifiedCount,
        totalCount: verification.totalCount
      }
    });
    onGoalEvent?.('goal.verified', { goalId: goal.id, attempt: nextAttempt, allPassed: false, verifiedCount: verification.verifiedCount, totalCount: verification.totalCount });
  }
}
