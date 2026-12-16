import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { redact } from '../../inspector/src/index.mjs';

export const JOB_STATES = Object.freeze([
  'queued',
  'running',
  'waiting_approval',
  'waiting_tool',
  'paused',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
]);

const JOB_STATE_SET = new Set(JOB_STATES);
export const ACTIVE_EXECUTION_STATES = new Set(['queued', 'running', 'waiting_tool']);
export const REATTACHABLE_STATES = new Set(['queued', 'running', 'waiting_tool', 'waiting_approval', 'paused']);
export const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

const MAX_PAYLOAD_CHARS = 32000;

function safeJson(value, maxChars = MAX_PAYLOAD_CHARS) {
  if (value === undefined || value === null) return null;
  try {
    const redacted = redact(value);
    const str = JSON.stringify(redacted);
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

/**
 * Durable SQLite Job Manager for Kutter V08 (P05 + V08.1).
 * Tracks job lifecycle states, ordered event stream (seq), effect ledger for
 * pre/post checkpoints and callId deduplication, and fail-closed crash recovery.
 */
export class JobManager {
  constructor(dbFile) {
    if (!isAbsolute(dbFile)) throw new Error('JobManager DB path must be absolute');
    mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;');
    const legacyEffects = this.db.prepare('PRAGMA table_info(job_effects)').all()
      .some(c => c.name === 'run_id' && c.pk === 0);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (legacyEffects) this.db.exec('ALTER TABLE job_effects RENAME TO job_effects_v1');
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        parent_run_id TEXT,
        workspace TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT,
        text_input TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        budgets_json TEXT NOT NULL,
        state TEXT NOT NULL,
        policy_mode TEXT NOT NULL,
        policy_permission TEXT NOT NULL,
        policy_revision INTEGER NOT NULL DEFAULT 1,
        output_text TEXT NOT NULL DEFAULT '',
        error TEXT,
        streamed INTEGER,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        steps INTEGER NOT NULL DEFAULT 0,
        loop_status TEXT,
        stop_reason TEXT,
        pending_approvals_json TEXT NOT NULL DEFAULT '[]',
        checkpoint_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS jobs_session_idx ON jobs(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS jobs_state_idx ON jobs(state, updated_at DESC);

      CREATE TABLE IF NOT EXISTS job_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        call_id TEXT,
        parent_run_id TEXT,
        type TEXT NOT NULL,
        state TEXT,
        payload_json TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS job_events_run_seq_idx ON job_events(run_id, seq);
      CREATE INDEX IF NOT EXISTS job_events_session_seq_idx ON job_events(session_id, seq);

      CREATE TABLE IF NOT EXISTS job_effects (
        call_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        side_effects INTEGER NOT NULL,
        phase TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(run_id, call_id)
      );
      CREATE INDEX IF NOT EXISTS job_effects_run_phase_idx ON job_effects(run_id, phase);
      `);
      if (legacyEffects) this.db.exec('INSERT INTO job_effects SELECT * FROM job_effects_v1');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.listeners = new Set();
    this.reconcileInFlightOnBoot();
  }

  /**
   * On process restart/crash recovery:
   * - Any job left in queued/running/waiting_tool/waiting_approval becomes 'interrupted'.
   * - Any in-flight mutating effect (phase='executing', side_effects=1) becomes 'uncertain'
   *   so it is NEVER automatically re-executed without explicit operator reconciliation.
   */
  reconcileInFlightOnBoot() {
    const now = new Date().toISOString();
    const stuck = this.db
      .prepare("SELECT id, session_id, turn_id, parent_run_id, state FROM jobs WHERE state IN ('queued','running','waiting_tool','waiting_approval')")
      .all();

    if (stuck.length > 0) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of stuck) {
          this.db
            .prepare("UPDATE jobs SET state='interrupted', error=COALESCE(error, 'Interrupted by process restart; explicit reconciliation required'), pending_approvals_json='[]', updated_at=?, finished_at=? WHERE id=?")
            .run(now, now, row.id);
          this.db
            .prepare("UPDATE job_effects SET phase='uncertain', updated_at=? WHERE run_id=? AND phase='executing' AND side_effects=1")
            .run(now, row.id);
          this.db
            .prepare("UPDATE job_effects SET phase='cancelled', updated_at=? WHERE run_id=? AND phase='executing' AND side_effects=0")
            .run(now, row.id);
          this.db
            .prepare('INSERT INTO job_events(run_id,session_id,turn_id,call_id,parent_run_id,type,state,payload_json,at) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(
              row.id,
              row.session_id,
              row.turn_id,
              null,
              row.parent_run_id,
              'run.interrupted',
              'interrupted',
              safeJson({ previousState: row.state, reason: 'restart_requires_reconciliation' }),
              now
            );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitEvent({
    runId,
    sessionId,
    turnId,
    callId = null,
    parentRunId = null,
    type,
    state = null,
    payload = null
  }) {
    const at = new Date().toISOString();
    const serialized = payload === null || payload === undefined ? null : safeJson(payload);
    const info = this.db
      .prepare('INSERT INTO job_events(run_id,session_id,turn_id,call_id,parent_run_id,type,state,payload_json,at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(runId, sessionId, turnId, callId, parentRunId, String(type || 'job.event'), state, serialized, at);
    const event = {
      seq: Number(info.lastInsertRowid),
      runId,
      sessionId,
      turnId,
      callId,
      parentRunId,
      type: String(type || 'job.event'),
      state,
      payload: serialized ? parseJson(serialized, null) : null,
      at
    };
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {}
    }
    return event;
  }

  createJob({
    id = randomUUID(),
    sessionId,
    turnId = `turn_${randomUUID().slice(0, 12)}`,
    parentRunId = null,
    workspace,
    model,
    effort = null,
    text,
    attachments = [],
    budgets = {},
    policyMode = 'orchestrate',
    policyPermission = 'ask',
    policyRevision = 1
  }) {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO jobs(
          id, session_id, turn_id, parent_run_id, workspace, model, effort,
          text_input, attachments_json, budgets_json, state,
          policy_mode, policy_permission, policy_revision,
          output_text, error, streamed, tool_calls, steps, loop_status, stop_reason,
          pending_approvals_json, checkpoint_json, created_at, updated_at, started_at, finished_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `)
      .run(
        id,
        sessionId,
        turnId,
        parentRunId,
        workspace,
        model,
        effort || null,
        text,
        JSON.stringify(Array.isArray(attachments) ? attachments : []),
        JSON.stringify(budgets && typeof budgets === 'object' ? budgets : {}),
        'queued',
        policyMode,
        policyPermission,
        Number.isSafeInteger(policyRevision) ? policyRevision : 1,
        '',
        null,
        null,
        0,
        0,
        null,
        null,
        '[]',
        null,
        now,
        now,
        null,
        null
      );

    this.emitEvent({
      runId: id,
      sessionId,
      turnId,
      parentRunId,
      type: 'run.queued',
      state: 'queued',
      payload: { model, effort: effort || null, policyMode, policyPermission, policyRevision }
    });
    return this.getJob(id);
  }

  fromRow(row) {
    if (!row) return null;
    const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM job_events WHERE run_id=?').get(row.id);
    return {
      id: row.id,
      runId: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      parentRunId: row.parent_run_id ?? null,
      workspace: row.workspace,
      model: row.model,
      effort: row.effort ?? undefined,
      textInput: row.text_input,
      attachments: parseJson(row.attachments_json, []),
      budgets: parseJson(row.budgets_json, {}),
      state: row.state,
      policyMode: row.policy_mode,
      policyPermission: row.policy_permission,
      policyRevision: row.policy_revision,
      text: row.output_text || '',
      error: row.error ?? null,
      streamed: row.streamed === null || row.streamed === undefined ? null : Boolean(row.streamed),
      toolCalls: row.tool_calls ?? 0,
      steps: row.steps ?? 0,
      loopStatus: row.loop_status ?? null,
      stopReason: row.stop_reason ?? null,
      pendingApprovals: parseJson(row.pending_approvals_json, []),
      checkpoint: parseJson(row.checkpoint_json, null),
      lastSeq: Number(seqRow?.maxSeq ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at ?? null,
      finishedAt: row.finished_at ?? null
    };
  }

  publicJob(jobOrId) {
    const job = typeof jobOrId === 'string' ? this.getJob(jobOrId) : jobOrId;
    if (!job) return null;
    return {
      id: job.id,
      runId: job.runId,
      sessionId: job.sessionId,
      turnId: job.turnId,
      parentRunId: job.parentRunId,
      state: job.state,
      text: job.text,
      error: job.error ?? null,
      streamed: job.streamed ?? null,
      toolCalls: job.toolCalls ?? 0,
      steps: job.steps ?? 0,
      ...(job.loopStatus ? { loopStatus: job.loopStatus } : {}),
      ...(job.stopReason ? { stopReason: job.stopReason } : {}),
      ...(Array.isArray(job.pendingApprovals) && job.pendingApprovals.length ? { pendingApprovals: job.pendingApprovals } : {}),
      policyMode: job.policyMode,
      policyPermission: job.policyPermission,
      policyRevision: job.policyRevision,
      lastSeq: job.lastSeq ?? 0,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt
    };
  }

  getJob(id) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    return this.fromRow(row);
  }

  activeForSession(sessionId, { includePausedAndApproval = true } = {}) {
    const statesSql = includePausedAndApproval
      ? "('queued','running','waiting_tool','waiting_approval','paused')"
      : "('queued','running','waiting_tool')";
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE session_id=? AND state IN ${statesSql} ORDER BY rowid DESC LIMIT 1`)
      .get(sessionId);
    return this.fromRow(row);
  }

  findByApprovalId(sessionId, approvalId) {
    const rows = this.db
      .prepare("SELECT * FROM jobs WHERE session_id=? AND state='waiting_approval' ORDER BY rowid DESC LIMIT 10")
      .all(sessionId);
    for (const row of rows) {
      const job = this.fromRow(row);
      if (job.pendingApprovals.some(a => a.approvalId === approvalId)) {
        return job;
      }
    }
    return null;
  }

  listJobs(sessionId, { limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const rows = sessionId
      ? this.db.prepare('SELECT * FROM jobs WHERE session_id=? ORDER BY rowid DESC LIMIT ?').all(sessionId, safeLimit)
      : this.db.prepare('SELECT * FROM jobs ORDER BY rowid DESC LIMIT ?').all(safeLimit);
    return rows.map(r => this.publicJob(this.fromRow(r)));
  }

  transition(runId, nextState, patch = {}) {
    if (!JOB_STATE_SET.has(nextState)) throw new Error(`Invalid job state: ${nextState}`);
    const current = this.getJob(runId);
    if (!current) throw new Error('Job unavailable');
    const now = new Date().toISOString();

    const outputText = patch.text !== undefined ? String(patch.text) : current.text;
    const error = patch.error !== undefined ? (patch.error === null ? null : String(patch.error).slice(0, 2000)) : current.error;
    const streamed = patch.streamed !== undefined ? (patch.streamed === null ? null : Number(Boolean(patch.streamed))) : (current.streamed === null ? null : Number(current.streamed));
    const toolCalls = patch.toolCalls !== undefined ? Number(patch.toolCalls) || 0 : current.toolCalls;
    const steps = patch.steps !== undefined ? Number(patch.steps) || 0 : current.steps;
    const loopStatus = patch.loopStatus !== undefined ? patch.loopStatus : current.loopStatus;
    const stopReason = patch.stopReason !== undefined ? patch.stopReason : current.stopReason;
    const pendingApprovals = patch.pendingApprovals !== undefined ? patch.pendingApprovals : current.pendingApprovals;
    const checkpoint = patch.checkpoint !== undefined ? patch.checkpoint : current.checkpoint;
    const policyMode = patch.policyMode ?? current.policyMode;
    const policyPermission = patch.policyPermission ?? current.policyPermission;
    const policyRevision = patch.policyRevision ?? current.policyRevision;
    const startedAt = nextState === 'running' && !current.startedAt ? now : current.startedAt;
    const finishedAt = TERMINAL_STATES.has(nextState) ? now : null;

    this.db
      .prepare(`
        UPDATE jobs SET
          state=?, policy_mode=?, policy_permission=?, policy_revision=?,
          output_text=?, error=?, streamed=?, tool_calls=?, steps=?,
          loop_status=?, stop_reason=?, pending_approvals_json=?, checkpoint_json=?,
          updated_at=?, started_at=?, finished_at=?
        WHERE id=?
      `)
      .run(
        nextState,
        policyMode,
        policyPermission,
        policyRevision,
        outputText,
        error,
        streamed,
        toolCalls,
        steps,
        loopStatus,
        stopReason,
        JSON.stringify(Array.isArray(pendingApprovals) ? pendingApprovals : []),
        checkpoint ? JSON.stringify(checkpoint) : null,
        now,
        startedAt,
        finishedAt,
        runId
      );

    if (patch.emit !== false) {
      this.emitEvent({
        runId,
        sessionId: current.sessionId,
        turnId: current.turnId,
        callId: patch.callId ?? null,
        parentRunId: current.parentRunId,
        type: patch.eventType || `run.${nextState}`,
        state: nextState,
        payload: patch.eventPayload ?? {
          previousState: current.state,
          stopReason,
          error,
          toolCalls,
          steps,
          policyMode,
          policyPermission,
          policyRevision
        }
      });
    }
    return this.getJob(runId);
  }

  updateOutput(runId, text, { streamed = true } = {}) {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE jobs SET output_text=?, streamed=?, updated_at=? WHERE id=?')
      .run(String(text || ''), Number(Boolean(streamed)), now, runId);
  }

  saveCheckpoint(runId, checkpoint) {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE jobs SET checkpoint_json=?, updated_at=? WHERE id=?')
      .run(checkpoint ? JSON.stringify(checkpoint) : null, now, runId);
  }

  getEvents({ runId = null, sessionId = null, afterSeq = 0, limit = 200 } = {}) {
    const safeAfter = Number.isSafeInteger(Number(afterSeq)) && Number(afterSeq) >= 0 ? Number(afterSeq) : 0;
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 200));
    let rows;
    if (runId && sessionId) {
      rows = this.db.prepare('SELECT * FROM job_events WHERE run_id=? AND session_id=? AND seq>? ORDER BY seq ASC LIMIT ?')
        .all(runId, sessionId, safeAfter, safeLimit);
    } else if (runId) {
      rows = this.db
        .prepare('SELECT * FROM job_events WHERE run_id=? AND seq>? ORDER BY seq ASC LIMIT ?')
        .all(runId, safeAfter, safeLimit);
    } else if (sessionId) {
      rows = this.db
        .prepare('SELECT * FROM job_events WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT ?')
        .all(sessionId, safeAfter, safeLimit);
    } else {
      throw new Error('runId or sessionId required for job events');
    }
    return rows.map(r => ({
      seq: Number(r.seq),
      runId: r.run_id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      callId: r.call_id ?? null,
      parentRunId: r.parent_run_id ?? null,
      type: r.type,
      state: r.state ?? null,
      payload: parseJson(r.payload_json, null),
      at: r.at
    }));
  }

  // ============================================================================
  // Effect Ledger: checkpoint before/after effects + callId deduplication
  // ============================================================================

  getEffect(callId, runId = null) {
    const row = runId
      ? this.db.prepare('SELECT * FROM job_effects WHERE run_id=? AND call_id=?').get(runId,callId)
      : this.db.prepare('SELECT * FROM job_effects WHERE call_id=? ORDER BY rowid DESC LIMIT 1').get(callId);
    if (!row) return null;
    return {
      callId: row.call_id,
      runId: row.run_id,
      sessionId: row.session_id,
      toolName: row.tool_name,
      argsHash: row.args_hash,
      sideEffects: Boolean(row.side_effects),
      phase: row.phase,
      result: parseJson(row.result_json, null),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listEffects(runId) {
    return this.db
      .prepare('SELECT * FROM job_effects WHERE run_id=? ORDER BY created_at ASC')
      .all(runId)
      .map(row => ({
        callId: row.call_id,
        runId: row.run_id,
        sessionId: row.session_id,
        toolName: row.tool_name,
        argsHash: row.args_hash,
        sideEffects: Boolean(row.side_effects),
        phase: row.phase,
        result: parseJson(row.result_json, null),
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));
  }

  checkAndBeginEffect({ callId, runId, sessionId, toolName, argsHash, sideEffects }) {
    if (!callId || !runId) return { proceed: true };
    // Subagent/mission runs not backed by a row in jobs table skip job_effects FK insert safely
    if (!this.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(runId)) {
      return { proceed: true };
    }
    const existing = this.getEffect(callId, runId);
    if (existing && existing.runId === runId) {
      if(existing.toolName!==toolName || existing.argsHash!==(argsHash||'') || existing.sessionId!==(sessionId||'')){
        return {proceed:false,uncertain:true,collision:true,existing};
      }
      if (existing.phase === 'completed') {
        return { proceed: false, deduped: true, existing };
      }
      if (existing.sideEffects && (existing.phase === 'uncertain' || existing.phase === 'executing')) {
        return { proceed: false, uncertain: true, existing };
      }
    }
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO job_effects(call_id, run_id, session_id, tool_name, args_hash, side_effects, phase, result_json, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(run_id, call_id) DO UPDATE SET
          run_id=excluded.run_id,
          session_id=excluded.session_id,
          tool_name=excluded.tool_name,
          args_hash=excluded.args_hash,
          side_effects=excluded.side_effects,
          phase='executing',
          result_json=NULL,
          updated_at=excluded.updated_at
      `)
      .run(callId, runId, sessionId || '', toolName, argsHash || '', Number(Boolean(sideEffects)), 'executing', null, now, now);
    return { proceed: true, deduped: false, uncertain: false };
  }

  finishEffect({ callId, runId, phase, result = null }) {
    if (!callId || !runId) return;
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE job_effects SET phase=?, result_json=?, updated_at=? WHERE call_id=? AND run_id=?')
      .run(String(phase || 'completed'), result === null ? null : safeJson(result), now, callId, runId);
  }

  /**
   * Explicit crash reconciliation for an 'interrupted' job.
   * Never automatically re-executes uncertain side-effecting calls.
   */
  reconcile(runId, { verifiedStopped = false, action = 'cancel' } = {}) {
    const job = this.getJob(runId);
    if (!job) throw new Error('Job unavailable');
    if (job.state !== 'interrupted') throw new Error(`Job is not interrupted (current state: ${job.state})`);
    if (verifiedStopped !== true) throw new Error('Explicit verifiedStopped confirmation required for crash reconciliation');

    const uncertainEffects = this.listEffects(runId).filter(e => e.phase === 'uncertain');
    if (action === 'cancel') {
      return this.transition(runId, 'cancelled', {
        error: null,
        stopReason: 'reconciled_cancelled',
        eventType: 'run.reconciled',
        eventPayload: { action: 'cancel', uncertainEffects: uncertainEffects.map(e => e.callId) }
      });
    }
    if (action === 'pause') {
      return this.transition(runId, 'paused', {
        error: null,
        stopReason: uncertainEffects.length ? 'reconciled_with_uncertain_effects' : 'reconciled_paused',
        eventType: 'run.reconciled',
        eventPayload: { action: 'pause', uncertainEffects: uncertainEffects.map(e => e.callId) }
      });
    }
    throw new Error(`Unsupported reconcile action: ${String(action)}`);
  }

  close() {
    this.listeners.clear();
    this.db.close();
  }
}
