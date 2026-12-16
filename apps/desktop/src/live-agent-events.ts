/**
 * Kutter V09 (E01) — Pure, idempotent projection and contract types for Live Agent Timeline.
 *
 * Uses strictly erasable TypeScript syntax so both Vite/tsc and Node 24 (`node --test`)
 * can import and verify this module directly without a separate build step.
 *
 * Architectural guarantees:
 * - Reuses JobManager (`job_events`) as source of truth; never replaces JobManager.
 * - Strict separation between `consumedSeq` (events actually applied to UI state) and
 *   `pollLastSeq` (`job.lastSeq` observed via `chat.poll`) so no event is ever skipped.
 * - Idempotent deduplication by `seq` and deterministic out-of-order re-projection.
 * - Never duplicates `model.delta` streams with `job.text` snapshots.
 * - Never exposes raw tool arguments, private reasoning, or credential-shaped secrets.
 */

export type JobState =
  | 'queued'
  | 'running'
  | 'waiting_tool'
  | 'waiting_approval'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type JobStreamEvent = {
  seq: number;
  runId: string;
  sessionId: string;
  turnId: string;
  callId: string | null;
  parentRunId: string | null;
  type: string;
  state: string | null;
  payload: Record<string, unknown> | null;
  at: string;
};

export type LiveJobSnapshot = {
  id: string;
  runId?: string;
  sessionId: string;
  turnId?: string;
  parentRunId?: string | null;
  state: string;
  text: string;
  error: string | null;
  streamed: boolean | null;
  toolCalls?: number;
  steps?: number;
  lastSeq?: number;
  loopStatus?: string;
  stopReason?: string | null;
  policyMode?: string;
  policyPermission?: string;
  policyRevision?: number;
  pendingApprovals?: Array<{
    approvalId: string;
    callId?: string;
    toolName?: string;
    description: string;
    reasonCode?: string;
    expiresAt?: number;
  }>;
  createdAt?: string;
  updatedAt?: string;
};

export type LiveArtifactRef = {
  kind: string;
  artifactId?: string | null;
  path: string | null;
  mime: string | null;
  sha256: string | null;
  bytes?: number | null;
};

export type LiveImageMeta = {
  artifactId: string | null;
  path: string | null;
  mime: string | null;
  sha256: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  url: string | null;
  title: string | null;
  role: 'capture' | 'analyzed' | 'attachment';
};

export type LiveVisionAnalysis = {
  model: string | null;
  providerModel?: string | null;
  text: string;
  capabilitySource: string | null;
};

export type LiveDiffLine = {
  kind: 'meta' | 'hunk' | 'add' | 'remove' | 'context';
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type LiveTextSegmentBlock = {
  id: string;
  kind: 'text';
  runId: string;
  step: number;
  seq: number;
  at: string;
  text: string;
  streaming: boolean;
  source: 'delta' | 'snapshot';
  truncated: boolean;
};

export type LiveToolCallBlock = {
  id: string;
  kind: 'tool';
  runId: string;
  callId: string;
  step: number;
  seq: number;
  at: string;
  updatedAt: string;
  name: string;
  target: string | null;
  relativePath: string | null;
  command: string | null;
  cwd: string | null;
  status: 'running' | 'waiting_approval' | 'completed' | 'failed' | 'denied' | 'cancelled';
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  approvalId: string | null;
  approvalDescription: string | null;
  approvalReason: string | null;
  approvalExpiresAt: number | null;
  approvalResolution: 'pending' | 'approved' | 'denied' | 'expired' | 'revoked' | 'cancelled' | null;
  policyScope: { mode: string | null; permission: string | null; revision: number | null } | null;
  bytes: number | null;
  lines: number | null;
  count: number | null;
  engine: string | null;
  created: boolean | null;
  sha256: string | null;
  previousSha256: string | null;
  backup: string | null;
  diff: string | null;
  proposalDiff: string | null;
  addedLines: number | null;
  removedLines: number | null;
  writePhase: 'proposed' | 'awaiting_approval' | 'confirmed' | 'conflict' | 'denied' | 'cancelled' | 'failed' | null;
  retryOfCallId: string | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  truncated: boolean;
  exitCode: number | null;
  artifactRefs: LiveArtifactRef[];
  imageMeta: LiveImageMeta | null;
  visionAnalysis: LiveVisionAnalysis | null;
  query: string | null;
  sources: LiveSearchSource[];
  mcpServer: string | null;
  mcpTool: string | null;
  mcpPreview: string | null;
};

export type LiveActivityNoteBlock = {
  id: string;
  kind: 'activity';
  runId: string;
  step: number;
  seq: number;
  at: string;
  category: 'skill' | 'mcp' | 'subagent' | 'status';
  title: string;
  detail: string | null;
  status: 'running' | 'completed' | 'failed' | 'pending';
};

export type LiveTimelineBlock = LiveTextSegmentBlock | LiveToolCallBlock | LiveActivityNoteBlock;

export type LiveRoundMetrics = {
  step: number;
  model: string | null;
  effort?: string | null;
  finishReason: string | null;
  latencyMs: number | null;
  ttftMs: number | null;
  thinkingMs?: number | null;
  reasoningTokens?: number | null;
  streamed: boolean;
  toolCallsRequested: number;
  usage: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheTokens?: number | null;
  } | null;
};

export type LiveSearchSource = {
  title: string;
  url: string | null;
  snippet: string | null;
};

export type LivePlanItemStatus = 'pending' | 'running' | 'completed' | 'blocked' | 'failed' | 'skipped';

export type LivePlanItem = {
  id: string;
  description: string;
  status: LivePlanItemStatus;
  evidence: string | null;
  evidenceVerified: boolean;
  declaredOnly: boolean;
  dependencies: string[];
  source: 'goal' | 'job_metadata';
};

export type LiveSubagentCard = {
  subRunId: string;
  parentRunId: string;
  callId: string | null;
  role: string;
  model: string | null;
  resource: string | null;
  status: 'running' | 'completed' | 'failed' | 'blocked';
  startedAt: string;
  updatedAt: string;
  durationMs: number | null;
  toolCallsCount: number;
  stopReason: string | null;
  evidence: string | null;
};

export type LiveMemorySummary = {
  count: number;
  layers: string[];
  provenance: string[];
};

export type LiveSkillRecord = {
  id: string;
  version: string | null;
  provenance: string | null;
  action: 'loaded' | 'use';
  reference: string | null;
  at: string;
};

export type LiveGuidanceEntry = {
  seq: number;
  status: 'queued' | 'applied';
  preview: string;
  step: number | null;
  at: string;
};

export type LiveCheckpointEntry = {
  id: string;
  kind: 'file_edit' | 'goal' | 'test';
  label: string;
  path: string | null;
  sha256: string | null;
  previousSha256: string | null;
  diff: string | null;
  callId: string | null;
  at: string;
};

export type LiveActivityIndicator = {
  phase: 'consulting_model' | 'investigating' | 'elaborating' | 'comparing' | 'verifying' | 'waiting_approval' | 'paused' | 'idle';
  label: string;
  detail: string | null;
  elapsedMs: number | null;
  factualSummary: string[];
};

export type LiveRunMetrics = {
  totalDurationMs: number | null;
  toolDurationMs: number;
  ttftMs: number | null;
  thinkingDurationMs: number | null;
  thinkingSource: 'reasoning_stream' | 'ttft_wait' | null;
  reasoningTokens: number | null;
  effort: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheTokens: number | null;
  tokensPerSec: number | null;
};

export type LiveRunSummary = {
  status: 'completed' | 'failed' | 'cancelled' | 'blocked' | 'running';
  declaredSuccessAllowed: boolean;
  uniqueFilesRead: string[];
  uniqueFilesChanged: string[];
  confirmedDiffsCount: number;
  testsPassed: number;
  testsFailed: number;
  capturesCount: number;
  subagentsCount: number;
  blockers: string[];
  metrics: LiveRunMetrics;
};

export type LiveGroupedBlockItem =
  | { kind: 'single'; block: LiveTimelineBlock }
  | { kind: 'read_group'; id: string; blocks: LiveToolCallBlock[] };

export type LiveRunProjection = {
  runId: string;
  sessionId: string;
  turnId: string;
  parentRunId: string | null;
  state: string;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  currentStep: number;
  streamed: boolean | null;
  deltaCount: number;
  toolCallsCount: number;
  error: string | null;
  stopReason: string | null;
  finalText: string;
  blocks: LiveTimelineBlock[];
  rounds: LiveRoundMetrics[];
  planGoalId: string | null;
  planObjective: string | null;
  planItems: LivePlanItem[];
  subagents: Record<string, LiveSubagentCard>;
  subagentOrder: string[];
  memorySummary: LiveMemorySummary | null;
  skills: LiveSkillRecord[];
  guidance: LiveGuidanceEntry[];
  checkpoints: LiveCheckpointEntry[];
  observedUsage: {
    durationMs: number | null;
    ttftMs: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheTokens: number | null;
  } | null;
  events: JobStreamEvent[];
  droppedEventsCount: number;
};

export type LiveSessionTimelineState = {
  sessionId: string;
  /** Highest event seq actually consumed and applied into this state (never set from pollLastSeq). */
  consumedSeq: number;
  /** Highest job.lastSeq observed from chat.poll snapshots (used to detect catch-up gaps). */
  pollLastSeq: number;
  /** Idempotent registry of consumed seq numbers. */
  seenSeqs: Record<number, true>;
  /** Ordered run IDs (chronological). */
  runOrder: string[];
  /** Projected runs keyed by runId. */
  runs: Record<string, LiveRunProjection>;
  /** Currently active/live run ID if any. */
  activeRunId: string | null;
  /** Transport health indicator. */
  transportMode: 'idle' | 'sse' | 'polling-fallback';
};

export const LIVE_BUFFER_LIMITS = {
  maxEventsPerRun: 1500,
  maxBlocksPerRun: 400,
  maxProcessOutputChars: 24000,
  maxTextSegmentChars: 120000,
  maxRunsPerSession: 40
} as const;

export const RUNNING_JOB_STATES = new Set<string>(['queued', 'running', 'waiting_tool']);
export const REATTACHABLE_JOB_STATES = new Set<string>(['queued', 'running', 'waiting_tool', 'waiting_approval', 'paused']);
export const TERMINAL_JOB_STATES = new Set<string>(['completed', 'failed', 'cancelled', 'interrupted']);

const SECRET_TOKEN_PATTERNS =
  /((?:sk|rk|pk)[-_][A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~-]{12,})/gi;
const SECRET_KV_PATTERNS =
  /(?:api[_ -]?key|secret|token|password|authorization)\s*[:=]\s*["']?[^,\s"'<>]{6,}/gi;

const BLOCKED_PAYLOAD_KEYS =
  /^(?:reasoning|reasoning_content|reasoningContent|reasoning_details|reasoningDetails|thinking|thinkingContent|thought|thoughts|privateReasoning|chainOfThought|chain_of_thought|argumentsDelta|rawArguments|args|arguments|secret|password|authorization|apiKey|api_key|credential|credentials|accessToken|access_token|refreshToken|refresh_token)$/i;

const INSPECTOR_REFRESH_EVENTS = new Set<string>([
  'tool.result',
  'tool.approval',
  'tool.approval.resolved',
  'process.exit',
  'model.completed',
  'skill.loaded',
  'skill.use',
  'memory.context',
  'plan.sync',
  'plan.update',
  'run.guidance',
  'subagent.started',
  'subagent.completed',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.interrupted',
  'run.waiting_approval',
  'run.paused'
]);

const WRITE_TOOL_NAMES = new Set<string>(['write_file', 'edit_file', 'apply_patch']);
const READ_GROUPABLE_TOOLS = new Set<string>(['read_file', 'list_files', 'find_files', 'search_text', 'web_search', 'web_fetch']);
const VERIFY_TOOL_NAMES = new Set<string>(['run_test', 'lint', 'typecheck', 'build', 'verify', 'run_script']);
const COMPARE_TOOL_NAMES = new Set<string>(['git_diff', 'screenshot', 'analyze_image']);
const VALID_PLAN_STATUSES = new Set<LivePlanItemStatus>(['pending', 'running', 'completed', 'blocked', 'failed', 'skipped']);

export function sanitizeSafeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

export function validatePlanTransition(
  prevStatus: LivePlanItemStatus | null,
  nextStatus: LivePlanItemStatus,
  { evidenceVerified = false }: { evidenceVerified?: boolean } = {}
): { allowed: boolean; status: LivePlanItemStatus; declaredOnly: boolean; reason?: string } {
  if (!VALID_PLAN_STATUSES.has(nextStatus)) {
    return { allowed: false, status: prevStatus || 'pending', declaredOnly: false, reason: 'invalid_status' };
  }
  if (prevStatus === 'completed' && nextStatus === 'pending') {
    return { allowed: false, status: 'completed', declaredOnly: false, reason: 'cannot_regress_completed_to_pending' };
  }
  const declaredOnly = nextStatus === 'completed' && !evidenceVerified;
  return { allowed: true, status: nextStatus, declaredOnly };
}

// Strip ANSI CSI/OSC escape sequences and unsafe control chars (preserves \n and \t; never executable HTML)
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function stripAnsiAndControl(value: unknown, maxChars = 24000): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(UNSAFE_CONTROL_RE, '');
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

export function sanitizeLiveText(value: unknown, maxChars = 4000): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripAnsiAndControl(value, maxChars + 512)
    .replace(SECRET_TOKEN_PATTERNS, '[CREDENCIAL OCULTA]')
    .replace(SECRET_KV_PATTERNS, '[CREDENCIAL OCULTA]');
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

export function parseUnifiedDiffLines(
  diffText: string,
  maxLines = 240
): { lines: LiveDiffLine[]; addedLines: number; removedLines: number; truncated: boolean } {
  if (typeof diffText !== 'string' || !diffText.trim()) {
    return { lines: [], addedLines: 0, removedLines: 0, truncated: false };
  }
  const safe = sanitizeLiveText(diffText, 16000);
  const rawLines = safe.replace(/\r\n/g, '\n').split('\n');
  const out: LiveDiffLine[] = [];
  let oldNum: number | null = null;
  let newNum: number | null = null;
  let addedLines = 0;
  let removedLines = 0;

  for (const raw of rawLines) {
    if (raw.startsWith('@@')) {
      const match = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldNum = match ? Number(match[1]) : oldNum;
      newNum = match ? Number(match[2]) : newNum;
      if (out.length < maxLines) out.push({ kind: 'hunk', oldLine: null, newLine: null, text: raw });
      continue;
    }
    if (raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('diff --git ') || raw.startsWith('index ')) {
      if (out.length < maxLines) out.push({ kind: 'meta', oldLine: null, newLine: null, text: raw });
      continue;
    }
    if (raw.startsWith('+')) {
      addedLines++;
      const currentNew = newNum !== null ? newNum++ : null;
      if (out.length < maxLines) out.push({ kind: 'add', oldLine: null, newLine: currentNew, text: raw.slice(1) });
      continue;
    }
    if (raw.startsWith('-')) {
      removedLines++;
      const currentOld = oldNum !== null ? oldNum++ : null;
      if (out.length < maxLines) out.push({ kind: 'remove', oldLine: currentOld, newLine: null, text: raw.slice(1) });
      continue;
    }
    const text = raw.startsWith(' ') ? raw.slice(1) : raw;
    const currentOld = oldNum !== null ? oldNum++ : null;
    const currentNew = newNum !== null ? newNum++ : null;
    if (out.length < maxLines) out.push({ kind: 'context', oldLine: currentOld, newLine: currentNew, text });
  }

  return { lines: out, addedLines, removedLines, truncated: rawLines.length > maxLines };
}

/**
 * Bounded, read-only incremental parser for extracting safe preview strings (`path`, `content` / `newText` / `patch`)
 * ONLY if an adapter provides partial JSON fragments. Never executes or evaluates partial JSON, never leaks raw JSON
 * arguments or credentials, and returns `null` when fragments are incomplete/unreliable.
 */
export function extractSafeStreamingWritePreview(
  toolName: string,
  partialJson: string,
  maxPreviewChars = 4000
): { path: string | null; preview: string | null; complete: boolean } | null {
  if (!WRITE_TOOL_NAMES.has(toolName) || typeof partialJson !== 'string' || !partialJson.trim()) {
    return null;
  }
  const bounded = partialJson.slice(0, 32000);
  const extractJsonStringField = (src: string, key: string): { value: string; closed: boolean } | null => {
    const keyRe = new RegExp(`"${key}"\\s*:\\s*"`);
    const match = keyRe.exec(src);
    if (!match) return null;
    let i = match.index + match[0].length;
    let acc = '';
    while (i < src.length && acc.length < maxPreviewChars) {
      const ch = src[i];
      if (ch === '\\') {
        if (i + 1 >= src.length) return { value: acc, closed: false };
        const next = src[i + 1];
        if (next === 'n') acc += '\n';
        else if (next === 'r') acc += '\r';
        else if (next === 't') acc += '\t';
        else if (next === '"' || next === '\\' || next === '/') acc += next;
        else if (next === 'u' && i + 5 < src.length && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
          acc += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
          i += 4;
        } else {
          return { value: acc, closed: false };
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        return { value: acc, closed: true };
      }
      acc += ch;
      i += 1;
    }
    return { value: acc, closed: false };
  };

  const pathRes = extractJsonStringField(bounded, 'path');
  const contentKey = toolName === 'write_file' ? 'content' : toolName === 'edit_file' ? 'newText' : 'patch';
  const contentRes = extractJsonStringField(bounded, contentKey);
  if (!pathRes && !contentRes) return null;

  const safePath = pathRes?.closed ? sanitizeLiveText(pathRes.value, 240) : null;
  const safePreview = contentRes ? sanitizeLiveText(contentRes.value, maxPreviewChars) : null;
  return {
    path: safePath,
    preview: safePreview,
    complete: Boolean(pathRes?.closed && contentRes?.closed)
  };
}

export function sanitizeLivePayload(payload: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (BLOCKED_PAYLOAD_KEYS.test(key)) continue;
    if (typeof val === 'string') {
      const limit = key === 'diff' || key === 'proposalDiff' ? 12000 : key === 'delta' ? 8000 : 4000;
      out[key] = sanitizeLiveText(val, limit);
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 16).map(item => {
        if (typeof item === 'string') return sanitizeLiveText(item, 400);
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          return sanitizeLivePayload(item as Record<string, unknown>);
        }
        return item;
      });
    } else if (val && typeof val === 'object') {
      out[key] = sanitizeLivePayload(val as Record<string, unknown>);
    } else {
      out[key] = val;
    }
  }
  return out;
}

export function sanitizeJobStreamEvent(ev: JobStreamEvent): JobStreamEvent {
  return {
    seq: Number(ev.seq),
    runId: String(ev.runId || ''),
    sessionId: String(ev.sessionId || ''),
    turnId: String(ev.turnId || ev.runId || ''),
    callId: typeof ev.callId === 'string' && ev.callId ? ev.callId : null,
    parentRunId: typeof ev.parentRunId === 'string' && ev.parentRunId ? ev.parentRunId : null,
    type: String(ev.type || 'job.event'),
    state: typeof ev.state === 'string' ? ev.state : null,
    payload: sanitizeLivePayload(ev.payload),
    at: typeof ev.at === 'string' && ev.at ? ev.at : new Date().toISOString()
  };
}

/**
 * Returns true only for structural lifecycle events that warrant refreshing the side Inspector.
 * Strictly returns false for `model.delta`, `process.stdout`, and `process.stderr` to avoid
 * reloading the Inspector on every streamed token.
 */
export function shouldRefreshInspectorForEvent(ev: Pick<JobStreamEvent, 'type'>): boolean {
  return INSPECTOR_REFRESH_EVENTS.has(ev.type);
}

export function createEmptySessionTimeline(sessionId: string): LiveSessionTimelineState {
  return {
    sessionId,
    consumedSeq: 0,
    pollLastSeq: 0,
    seenSeqs: {},
    runOrder: [],
    runs: {},
    activeRunId: null,
    transportMode: 'idle'
  };
}

function createEmptyRun(
  runId: string,
  sessionId: string,
  turnId: string,
  parentRunId: string | null,
  at: string,
  initialState = 'queued'
): LiveRunProjection {
  return {
    runId,
    sessionId,
    turnId,
    parentRunId,
    state: initialState,
    model: null,
    createdAt: at,
    updatedAt: at,
    currentStep: 1,
    streamed: null,
    deltaCount: 0,
    toolCallsCount: 0,
    error: null,
    stopReason: null,
    finalText: '',
    blocks: [],
    rounds: [],
    planGoalId: null,
    planObjective: null,
    planItems: [],
    subagents: {},
    subagentOrder: [],
    memorySummary: null,
    skills: [],
    guidance: [],
    checkpoints: [],
    observedUsage: null,
    events: [],
    droppedEventsCount: 0
  };
}

function appendBoundedOutput(existing: string, incoming: string, maxChars: number): { text: string; truncated: boolean } {
  if (!incoming) return { text: existing, truncated: false };
  const combined = existing + incoming;
  if (combined.length <= maxChars) return { text: combined, truncated: false };
  return { text: combined.slice(combined.length - maxChars), truncated: true };
}

function parseArtifactRefs(raw: unknown): LiveArtifactRef[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveArtifactRef[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    out.push({
      kind: typeof obj.kind === 'string' ? obj.kind : 'artifact',
      artifactId: typeof obj.artifactId === 'string' ? obj.artifactId : null,
      path: typeof obj.path === 'string' ? sanitizeLiveText(obj.path, 240) : null,
      mime: typeof obj.mime === 'string' ? obj.mime : null,
      sha256: typeof obj.sha256 === 'string' ? obj.sha256 : null,
      bytes: typeof obj.bytes === 'number' ? obj.bytes : null
    });
  }
  return out;
}

function parseImageMeta(raw: unknown): LiveImageMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const role = obj.role === 'analyzed' ? 'analyzed' : obj.role === 'attachment' ? 'attachment' : 'capture';
  return {
    artifactId: typeof obj.artifactId === 'string' ? obj.artifactId : null,
    path: typeof obj.path === 'string' ? sanitizeLiveText(obj.path, 240) : null,
    mime: typeof obj.mime === 'string' ? obj.mime : null,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256 : null,
    bytes: typeof obj.bytes === 'number' ? obj.bytes : null,
    width: typeof obj.width === 'number' ? obj.width : null,
    height: typeof obj.height === 'number' ? obj.height : null,
    url: typeof obj.url === 'string' ? sanitizeLiveText(obj.url, 240) : null,
    title: typeof obj.title === 'string' ? sanitizeLiveText(obj.title, 160) : null,
    role
  };
}

function parseVisionAnalysis(raw: unknown): LiveVisionAnalysis | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text !== 'string') return null;
  return {
    model: typeof obj.model === 'string' ? obj.model : null,
    providerModel: typeof obj.providerModel === 'string' ? sanitizeLiveText(obj.providerModel, 160) : null,
    text: sanitizeLiveText(obj.text, 4000),
    capabilitySource: typeof obj.capabilitySource === 'string' ? obj.capabilitySource : null
  };
}

function findPriorFailedToolCallId(blocks: LiveTimelineBlock[], name: string, target: string | null, command: string | null): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind !== 'tool') continue;
    if (b.name !== name) continue;
    const failed = b.status === 'failed' || (b.exitCode !== null && b.exitCode !== 0);
    if (!failed) continue;
    if (target && b.target && b.target === target) return b.callId;
    if (command && b.command && b.command === command) return b.callId;
    if (!target && !command) return b.callId;
  }
  return null;
}

function findOrCreateToolBlock(
  blocks: LiveTimelineBlock[],
  runId: string,
  callId: string,
  step: number,
  seq: number,
  at: string,
  name: string
): LiveToolCallBlock {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === 'tool' && b.callId === callId) return b;
  }
  const created: LiveToolCallBlock = {
    id: `${runId}:tool:${callId}`,
    kind: 'tool',
    runId,
    callId,
    step,
    seq,
    at,
    updatedAt: at,
    name: name || 'tool',
    target: null,
    relativePath: null,
    command: null,
    cwd: null,
    status: 'running',
    durationMs: null,
    errorCode: null,
    errorMessage: null,
    approvalId: null,
    approvalDescription: null,
    approvalReason: null,
    approvalExpiresAt: null,
    approvalResolution: null,
    policyScope: null,
    bytes: null,
    lines: null,
    count: null,
    engine: null,
    created: null,
    sha256: null,
    previousSha256: null,
    backup: null,
    diff: null,
    proposalDiff: null,
    addedLines: null,
    removedLines: null,
    writePhase: WRITE_TOOL_NAMES.has(name) ? 'proposed' : null,
    retryOfCallId: null,
    stdout: '',
    stderr: '',
    outputTruncated: false,
    truncated: false,
    exitCode: null,
    artifactRefs: [],
    imageMeta: null,
    visionAnalysis: null,
    query: null,
    sources: [],
    mcpServer: null,
    mcpTool: null,
    mcpPreview: null
  };
  if (blocks.length < LIVE_BUFFER_LIMITS.maxBlocksPerRun) {
    blocks.push(created);
  }
  return created;
}

function closeOpenTextSegments(blocks: LiveTimelineBlock[]): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === 'text' && b.streaming) {
      b.streaming = false;
    }
  }
}

function applySingleEventToRunMutable(run: LiveRunProjection, ev: JobStreamEvent): void {
  const payload = ev.payload || {};
  run.updatedAt = ev.at;
  if (ev.state) run.state = ev.state;

  const payloadStep = typeof payload.step === 'number' && Number.isInteger(payload.step) && payload.step > 0 ? payload.step : null;
  if (payloadStep !== null && payloadStep > run.currentStep) {
    run.currentStep = payloadStep;
  }

  if (ev.type === 'run.queued') {
    if (typeof payload.model === 'string' && payload.model) run.model = payload.model;
    return;
  }

  if (ev.type === 'model.request') {
    const nextStep = payloadStep ?? run.currentStep;
    if (nextStep !== run.currentStep) {
      closeOpenTextSegments(run.blocks);
      run.currentStep = nextStep;
    }
    if (typeof payload.model === 'string' && payload.model) run.model = payload.model;
    return;
  }

  if (ev.type === 'model.delta') {
    const delta = typeof payload.delta === 'string' ? payload.delta : '';
    if (!delta) return;
    // Remove any temporary snapshot fallback block once real streamed deltas arrive
    if (run.deltaCount === 0) {
      for (let i = run.blocks.length - 1; i >= 0; i--) {
        const b = run.blocks[i];
        if (b.kind === 'text' && b.source === 'snapshot') {
          run.blocks.splice(i, 1);
        }
      }
    }
    run.streamed = true;
    run.deltaCount += 1;
    const step = payloadStep ?? run.currentStep;
    const last = run.blocks.at(-1);
    if (last && last.kind === 'text' && last.source === 'delta' && last.step === step) {
      const remaining = LIVE_BUFFER_LIMITS.maxTextSegmentChars - last.text.length;
      if (remaining > 0) {
        last.text += delta.length <= remaining ? delta : delta.slice(0, remaining);
        if (delta.length > remaining) last.truncated = true;
      } else {
        last.truncated = true;
      }
      last.streaming = true;
    } else if (run.blocks.length < LIVE_BUFFER_LIMITS.maxBlocksPerRun) {
      closeOpenTextSegments(run.blocks);
      const clipped =
        delta.length > LIVE_BUFFER_LIMITS.maxTextSegmentChars
          ? delta.slice(0, LIVE_BUFFER_LIMITS.maxTextSegmentChars)
          : delta;
      run.blocks.push({
        id: `${run.runId}:text:${step}:${ev.seq}`,
        kind: 'text',
        runId: run.runId,
        step,
        seq: ev.seq,
        at: ev.at,
        text: clipped,
        streaming: true,
        source: 'delta',
        truncated: delta.length > LIVE_BUFFER_LIMITS.maxTextSegmentChars
      });
    }
    return;
  }

  if (ev.type === 'model.completed') {
    closeOpenTextSegments(run.blocks);
    const step = payloadStep ?? run.currentStep;
    if (typeof payload.model === 'string' && payload.model) run.model = payload.model;
    if (typeof payload.streamed === 'boolean') run.streamed = run.streamed || payload.streamed;
    const round: LiveRoundMetrics = {
      step,
      model: typeof payload.model === 'string' ? payload.model : run.model,
      effort: typeof payload.effort === 'string' && payload.effort ? payload.effort : null,
      finishReason: typeof payload.finishReason === 'string' ? payload.finishReason : null,
      latencyMs: typeof payload.latencyMs === 'number' ? payload.latencyMs : null,
      ttftMs: typeof payload.ttftMs === 'number' ? payload.ttftMs : null,
      thinkingMs: typeof payload.thinkingMs === 'number' ? payload.thinkingMs : null,
      reasoningTokens: typeof payload.reasoningTokens === 'number' ? payload.reasoningTokens : null,
      streamed: Boolean(payload.streamed),
      toolCallsRequested: typeof payload.toolCallsRequested === 'number' ? payload.toolCallsRequested : 0,
      usage: payload.usage && typeof payload.usage === 'object' ? (payload.usage as LiveRoundMetrics['usage']) : null
    };
    const existingIdx = run.rounds.findIndex(r => r.step === step);
    if (existingIdx >= 0) run.rounds[existingIdx] = round;
    else run.rounds.push(round);
    return;
  }

  if (ev.type === 'tool.start') {
    closeOpenTextSegments(run.blocks);
    const callId = ev.callId || `call_seq_${ev.seq}`;
    const name = typeof payload.name === 'string' ? payload.name : 'tool';
    const step = payloadStep ?? run.currentStep;
    const target = typeof payload.target === 'string' && payload.target ? payload.target : null;
    const command = typeof payload.command === 'string' && payload.command ? payload.command : null;
    const priorFailed = findPriorFailedToolCallId(run.blocks, name, target, command);
    const toolBlock = findOrCreateToolBlock(run.blocks, run.runId, callId, step, ev.seq, ev.at, name);
    toolBlock.name = name || toolBlock.name;
    toolBlock.status = 'running';
    toolBlock.updatedAt = ev.at;
    if (target) toolBlock.target = target;
    if (command) toolBlock.command = command;
    if (typeof payload.cwd === 'string' && payload.cwd) toolBlock.cwd = payload.cwd;
    if (WRITE_TOOL_NAMES.has(name) && !toolBlock.writePhase) toolBlock.writePhase = 'proposed';
    if (priorFailed && priorFailed !== callId && !toolBlock.retryOfCallId) {
      toolBlock.retryOfCallId = priorFailed;
    }
    return;
  }

  if (ev.type === 'process.stdout' || ev.type === 'process.stderr') {
    const callId = ev.callId || `proc_seq_${ev.seq}`;
    const name = typeof payload.name === 'string' ? payload.name : 'process';
    const toolBlock = findOrCreateToolBlock(run.blocks, run.runId, callId, run.currentStep, ev.seq, ev.at, name);
    const chunk = typeof payload.chunk === 'string' ? stripAnsiAndControl(payload.chunk, 4000) : '';
    if (ev.type === 'process.stdout') {
      const next = appendBoundedOutput(toolBlock.stdout, chunk, LIVE_BUFFER_LIMITS.maxProcessOutputChars);
      toolBlock.stdout = next.text;
      if (next.truncated || payload.truncated === true) toolBlock.outputTruncated = true;
    } else {
      const next = appendBoundedOutput(toolBlock.stderr, chunk, LIVE_BUFFER_LIMITS.maxProcessOutputChars);
      toolBlock.stderr = next.text;
      if (next.truncated || payload.truncated === true) toolBlock.outputTruncated = true;
    }
    toolBlock.updatedAt = ev.at;
    return;
  }

  if (ev.type === 'process.exit') {
    const callId = ev.callId || `proc_seq_${ev.seq}`;
    const name = typeof payload.name === 'string' ? payload.name : 'process';
    const toolBlock = findOrCreateToolBlock(run.blocks, run.runId, callId, payloadStep ?? run.currentStep, ev.seq, ev.at, name);
    if (typeof payload.exitCode === 'number') toolBlock.exitCode = payload.exitCode;
    if (typeof payload.cwd === 'string' && payload.cwd) toolBlock.cwd = payload.cwd;
    if (typeof payload.command === 'string' && payload.command) toolBlock.command = payload.command;
    if (typeof payload.durationMs === 'number') toolBlock.durationMs = payload.durationMs;
    toolBlock.updatedAt = ev.at;
    return;
  }

  if (ev.type === 'tool.approval.resolved') {
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : null;
    let toolBlock: LiveToolCallBlock | null = null;
    if (ev.callId) {
      for (let i = run.blocks.length - 1; i >= 0; i--) {
        const b = run.blocks[i];
        if (b.kind === 'tool' && b.callId === ev.callId) {
          toolBlock = b;
          break;
        }
      }
    }
    if (!toolBlock && approvalId) {
      for (let i = run.blocks.length - 1; i >= 0; i--) {
        const b = run.blocks[i];
        if (b.kind === 'tool' && b.approvalId === approvalId) {
          toolBlock = b;
          break;
        }
      }
    }
    if (toolBlock) {
      const res = typeof payload.resolution === 'string' ? payload.resolution : payload.approved === true ? 'approved' : payload.approved === false ? 'denied' : 'cancelled';
      // Legacy events could say "denied" after the operator approved and policy revalidation blocked it.
      toolBlock.approvalResolution =
        res === 'denied' ? payload.approved === false ? 'denied' : payload.approved === true ? 'revoked' : 'cancelled'
          : res === 'approved' || res === 'expired' || res === 'revoked' || res === 'cancelled'
          ? res
          : 'cancelled';
      if (typeof payload.reason === 'string' && payload.reason) toolBlock.approvalReason = payload.reason;
      toolBlock.updatedAt = ev.at;
      if (toolBlock.approvalResolution === 'denied') {
        toolBlock.status = 'denied';
        toolBlock.errorCode = 'operator_denied';
        if (WRITE_TOOL_NAMES.has(toolBlock.name)) toolBlock.writePhase = 'denied';
      } else if (toolBlock.approvalResolution === 'cancelled' || toolBlock.approvalResolution === 'revoked' || toolBlock.approvalResolution === 'expired') {
        toolBlock.status = 'cancelled';
        if (WRITE_TOOL_NAMES.has(toolBlock.name)) toolBlock.writePhase = 'cancelled';
      }
    }
    return;
  }

  if (ev.type === 'tool.result' || ev.type === 'tool.approval') {
    closeOpenTextSegments(run.blocks);
    const callId = ev.callId || `call_seq_${ev.seq}`;
    const name = typeof payload.name === 'string' ? payload.name : 'tool';
    const step = payloadStep ?? run.currentStep;
    const toolBlock = findOrCreateToolBlock(run.blocks, run.runId, callId, step, ev.seq, ev.at, name);
    toolBlock.name = name || toolBlock.name;
    toolBlock.updatedAt = ev.at;
    if (typeof payload.target === 'string' && payload.target) toolBlock.target = payload.target;
    if (typeof payload.relativePath === 'string' && payload.relativePath) toolBlock.relativePath = payload.relativePath;
    if (typeof payload.command === 'string' && payload.command) toolBlock.command = payload.command;
    if (typeof payload.cwd === 'string' && payload.cwd) toolBlock.cwd = payload.cwd;
    if (typeof payload.durationMs === 'number') toolBlock.durationMs = payload.durationMs;
    if (typeof payload.errorCode === 'string') toolBlock.errorCode = payload.errorCode;
    if (typeof payload.errorMessage === 'string' && payload.errorMessage) toolBlock.errorMessage = payload.errorMessage;
    if (ev.type === 'tool.approval') {
      toolBlock.status = 'waiting_approval';
      toolBlock.approvalResolution = 'pending';
      if (typeof payload.approvalId === 'string') toolBlock.approvalId = payload.approvalId;
      if (typeof payload.description === 'string') toolBlock.approvalDescription = payload.description;
      if (typeof payload.reason === 'string') toolBlock.approvalReason = payload.reason;
      if (typeof payload.expiresAt === 'number') toolBlock.approvalExpiresAt = payload.expiresAt;
      if (typeof payload.proposalDiff === 'string' && payload.proposalDiff) toolBlock.proposalDiff = payload.proposalDiff;
      if (payload.policyMode || payload.policyPermission || payload.policyRevision) {
        toolBlock.policyScope = {
          mode: typeof payload.policyMode === 'string' ? payload.policyMode : null,
          permission: typeof payload.policyPermission === 'string' ? payload.policyPermission : null,
          revision: typeof payload.policyRevision === 'number' ? payload.policyRevision : null
        };
      }
      if (WRITE_TOOL_NAMES.has(toolBlock.name)) {
        toolBlock.writePhase = 'awaiting_approval';
      }
    } else {
      const rawStatus = typeof payload.status === 'string' ? payload.status : 'completed';
      toolBlock.errorMessage = typeof payload.errorMessage === 'string' && payload.errorMessage ? payload.errorMessage : null;
      toolBlock.errorCode = observedToolErrorCode(
        toolBlock.name, rawStatus,
        typeof payload.errorCode === 'string' ? payload.errorCode : null,
        toolBlock.errorMessage,
        toolBlock.approvalResolution === 'denied'
      );
      toolBlock.status =
        rawStatus === 'completed'
          ? 'completed'
          : toolBlock.errorCode === 'model_selection_mismatch'
          ? 'failed'
          : rawStatus === 'policy_denied'
          ? 'denied'
          : rawStatus === 'cancelled'
          ? 'cancelled'
          : 'failed';
      if (typeof payload.bytes === 'number') toolBlock.bytes = payload.bytes;
      if (typeof payload.lines === 'number') toolBlock.lines = payload.lines;
      if (typeof payload.count === 'number') toolBlock.count = payload.count;
      if (typeof payload.engine === 'string') toolBlock.engine = payload.engine;
      if (typeof payload.created === 'boolean') toolBlock.created = payload.created;
      if (typeof payload.sha256 === 'string') toolBlock.sha256 = payload.sha256;
      if (typeof payload.previousSha256 === 'string') toolBlock.previousSha256 = payload.previousSha256;
      if (typeof payload.backup === 'string') toolBlock.backup = payload.backup;
      if (typeof payload.diff === 'string') toolBlock.diff = payload.diff;
      if (typeof payload.addedLines === 'number') toolBlock.addedLines = payload.addedLines;
      if (typeof payload.removedLines === 'number') toolBlock.removedLines = payload.removedLines;
      if (typeof payload.exitCode === 'number') toolBlock.exitCode = payload.exitCode;
      if (payload.truncated === true) toolBlock.truncated = true;
      const refs = parseArtifactRefs(payload.artifactRefs);
      if (refs.length > 0) toolBlock.artifactRefs = refs;
      const imgMeta = parseImageMeta(payload.imageMeta);
      if (imgMeta) toolBlock.imageMeta = imgMeta;
      const vision = parseVisionAnalysis(payload.visionAnalysis);
      if (vision) toolBlock.visionAnalysis = vision;
      if (typeof payload.query === 'string' && payload.query) toolBlock.query = payload.query;
      if (Array.isArray(payload.sources)) {
        toolBlock.sources = (payload.sources as Array<Record<string, unknown>>)
          .slice(0, 8)
          .filter(s => s && typeof s === 'object')
          .map(s => ({
            title: typeof s.title === 'string' ? sanitizeLiveText(s.title, 160) : 'Fonte',
            url: sanitizeSafeExternalUrl(s.url),
            snippet: typeof s.snippet === 'string' ? sanitizeLiveText(s.snippet, 240) : null
          }));
      }
      if (typeof payload.mcpServer === 'string' && payload.mcpServer) toolBlock.mcpServer = payload.mcpServer;
      if (typeof payload.mcpTool === 'string' && payload.mcpTool) toolBlock.mcpTool = payload.mcpTool;
      if (typeof payload.mcpPreview === 'string' && payload.mcpPreview) toolBlock.mcpPreview = payload.mcpPreview;
      if (WRITE_TOOL_NAMES.has(toolBlock.name)) {
        if (toolBlock.status === 'completed') {
          toolBlock.writePhase = 'confirmed';
          if (toolBlock.sha256 && run.checkpoints.length < 40) {
            const cpId = `cp:${toolBlock.callId}`;
            if (!run.checkpoints.some(c => c.id === cpId)) {
              run.checkpoints.push({
                id: cpId,
                kind: 'file_edit',
                label: `${toolBlock.created ? 'Criado' : 'Editado'}: ${toolBlock.relativePath || toolBlock.target || toolBlock.name}`,
                path: toolBlock.relativePath || toolBlock.target,
                sha256: toolBlock.sha256,
                previousSha256: toolBlock.previousSha256,
                diff: toolBlock.diff,
                callId: toolBlock.callId,
                at: ev.at
              });
            }
          }
        } else if (toolBlock.status === 'denied') {
          toolBlock.writePhase = 'denied';
        } else if (toolBlock.status === 'cancelled') {
          toolBlock.writePhase = 'cancelled';
        } else if (
          toolBlock.errorCode === 'CONFLICT' ||
          toolBlock.errorCode === 'EEXIST' ||
          /CONFLICT|EEXIST/i.test(toolBlock.errorMessage || '')
        ) {
          toolBlock.writePhase = 'conflict';
        } else {
          toolBlock.writePhase = 'failed';
        }
      }
      // Process returning non-zero exitCode is a visible failure even if envelope completed
      if (toolBlock.exitCode !== null && toolBlock.exitCode !== 0 && toolBlock.status === 'completed') {
        toolBlock.status = 'failed';
      }
      if (VERIFY_TOOL_NAMES.has(toolBlock.name) && toolBlock.exitCode === 0 && run.checkpoints.length < 40) {
        const cpId = `cp:${toolBlock.callId}`;
        if (!run.checkpoints.some(c => c.id === cpId)) {
          run.checkpoints.push({
            id: cpId,
            kind: 'test',
            label: `Verificação aprovada: ${toolBlock.command || toolBlock.name}`,
            path: toolBlock.target,
            sha256: null,
            previousSha256: null,
            diff: null,
            callId: toolBlock.callId,
            at: ev.at
          });
        }
      }
    }
    run.toolCallsCount = run.blocks.filter(b => b.kind === 'tool').length;
    return;
  }

  if (ev.type === 'memory.context') {
    const count = typeof payload.count === 'number' && payload.count >= 0 ? payload.count : 0;
    const layers = Array.isArray(payload.layers) ? payload.layers.map(String).slice(0, 8) : [];
    const provenance = Array.isArray(payload.provenance) ? payload.provenance.map(String).slice(0, 8) : [];
    run.memorySummary = { count, layers, provenance };
    return;
  }

  if (ev.type === 'plan.sync' || ev.type === 'plan.update') {
    if (typeof payload.goalId === 'string' && payload.goalId) run.planGoalId = payload.goalId;
    if (typeof payload.objective === 'string' && payload.objective) run.planObjective = payload.objective;
    const rawItems = Array.isArray(payload.items) ? (payload.items as Array<Record<string, unknown>>) : [];
    const prevById = new Map<string, LivePlanItem>(run.planItems.map(item => [item.id, item]));
    const nextItems: LivePlanItem[] = [];
    for (let idx = 0; idx < Math.min(30, rawItems.length); idx++) {
      const raw = rawItems[idx];
      if (!raw || typeof raw !== 'object') continue;
      const id =
        typeof raw.id === 'string' && /^P\d{2,3}$/i.test(raw.id.trim())
          ? raw.id.trim().toUpperCase()
          : `P${String(idx).padStart(2, '0')}`;
      const requestedStatus: LivePlanItemStatus =
        typeof raw.status === 'string' && VALID_PLAN_STATUSES.has(raw.status as LivePlanItemStatus)
          ? (raw.status as LivePlanItemStatus)
          : 'pending';
      const evidence = typeof raw.evidence === 'string' && raw.evidence.trim() ? sanitizeLiveText(raw.evidence, 240) : null;
      const evidenceVerified = requestedStatus === 'completed' && Boolean(raw.evidenceVerified === true && evidence);
      const prev = prevById.get(id) || null;
      const checked = validatePlanTransition(prev ? prev.status : null, requestedStatus, { evidenceVerified });
      const finalStatus = checked.allowed ? checked.status : prev?.status || 'pending';
      nextItems.push({
        id,
        description: sanitizeLiveText(raw.description || prev?.description || id, 240),
        status: finalStatus,
        evidence: evidence ?? prev?.evidence ?? null,
        evidenceVerified: finalStatus === 'completed' ? evidenceVerified || Boolean(prev?.evidenceVerified) : false,
        declaredOnly: finalStatus === 'completed' ? checked.declaredOnly && !prev?.evidenceVerified : false,
        dependencies: Array.isArray(raw.dependencies) ? raw.dependencies.map(String).slice(0, 8) : prev?.dependencies || [],
        source: raw.source === 'goal' || ev.type === 'plan.sync' ? 'goal' : 'job_metadata'
      });
    }
    if (nextItems.length > 0) {
      run.planItems = nextItems;
      if (ev.type === 'plan.sync' && payload.goalStatus === 'completed' && run.planGoalId && run.checkpoints.length < 40) {
        const cpId = `cp:goal:${run.planGoalId}:${ev.seq}`;
        if (!run.checkpoints.some(c => c.id === cpId)) {
          run.checkpoints.push({
            id: cpId,
            kind: 'goal',
            label: `Objetivo verificado (${run.planGoalId})`,
            path: null,
            sha256: null,
            previousSha256: null,
            diff: null,
            callId: null,
            at: ev.at
          });
        }
      }
    }
    return;
  }

  if (ev.type === 'run.guidance') {
    const status = payload.status === 'applied' ? 'applied' : 'queued';
    const preview = typeof payload.preview === 'string' ? sanitizeLiveText(payload.preview, 240) : '';
    const step = typeof payload.step === 'number' ? payload.step : null;
    if (run.guidance.length < 30) {
      run.guidance.push({ seq: ev.seq, status, preview, step, at: ev.at });
    }
    return;
  }

  if (ev.type === 'skill.loaded' || ev.type === 'skill.use') {
    const skillId = typeof payload.id === 'string' ? payload.id : 'skill';
    const ref = typeof payload.reference === 'string' ? payload.reference : null;
    const action: 'loaded' | 'use' = ev.type === 'skill.loaded' ? 'loaded' : 'use';
    const existsSkill = run.skills.some(s => s.id === skillId && s.action === action && s.reference === ref);
    if (!existsSkill && run.skills.length < 30) {
      run.skills.push({
        id: skillId,
        version: typeof payload.version === 'string' || typeof payload.version === 'number' ? String(payload.version) : null,
        provenance: typeof payload.provenance === 'string' ? payload.provenance : null,
        action,
        reference: ref,
        at: ev.at
      });
    }
    if (run.blocks.length < LIVE_BUFFER_LIMITS.maxBlocksPerRun) {
      run.blocks.push({
        id: `${run.runId}:skill:${ev.seq}`,
        kind: 'activity',
        runId: run.runId,
        step: run.currentStep,
        seq: ev.seq,
        at: ev.at,
        category: 'skill',
        title: ev.type === 'skill.loaded' ? `Skill carregada · ${skillId}` : `Skill referência · ${skillId}`,
        detail: ref,
        status: 'completed'
      });
    }
    return;
  }

  if (ev.type === 'mcp.progress' || ev.type === 'mcp.log' || ev.type === 'mcp.task') {
    if (run.blocks.length < LIVE_BUFFER_LIMITS.maxBlocksPerRun) {
      const name = typeof payload.name === 'string' ? payload.name : 'MCP';
      run.blocks.push({
        id: `${run.runId}:mcp:${ev.seq}`,
        kind: 'activity',
        runId: run.runId,
        step: run.currentStep,
        seq: ev.seq,
        at: ev.at,
        category: 'mcp',
        title: `${ev.type} · ${name}`,
        detail: typeof payload.message === 'string' ? payload.message : null,
        status: 'completed'
      });
    }
    return;
  }

  if (ev.type.startsWith('subagent.')) {
    const subRunId = typeof payload.runId === 'string' && payload.runId ? payload.runId : `sub_${ev.seq}`;
    const role = typeof payload.role === 'string' && payload.role ? payload.role : 'subagente';
    const model = typeof payload.model === 'string' && payload.model ? payload.model : null;
    const resource = typeof payload.resource === 'string' && payload.resource ? payload.resource : null;
    const rawStatus =
      ev.type === 'subagent.started'
        ? 'running'
        : payload.status === 'blocked'
        ? 'blocked'
        : payload.status === 'failed' || payload.status === 'policy_denied' || payload.status === 'provider_unsupported'
        ? 'failed'
        : 'completed';
    const existing = run.subagents[subRunId];
    const evidenceText =
      typeof payload.evidence === 'string'
        ? sanitizeLiveText(payload.evidence, 300)
        : payload.evidence && typeof payload.evidence === 'object'
        ? sanitizeLiveText(JSON.stringify(payload.evidence), 300)
        : existing?.evidence ?? null;
    run.subagents[subRunId] = {
      subRunId,
      parentRunId: typeof payload.parentRunId === 'string' && payload.parentRunId ? payload.parentRunId : run.runId,
      callId: ev.callId || existing?.callId || null,
      role,
      model: model || existing?.model || null,
      resource: resource || existing?.resource || null,
      status: rawStatus,
      startedAt: existing?.startedAt || ev.at,
      updatedAt: ev.at,
      durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : existing?.durationMs ?? null,
      toolCallsCount: typeof payload.toolCallsCount === 'number' ? payload.toolCallsCount : existing?.toolCallsCount ?? 0,
      stopReason: typeof payload.stopReason === 'string' ? payload.stopReason : existing?.stopReason ?? null,
      evidence: evidenceText
    };
    if (!run.subagentOrder.includes(subRunId)) {
      run.subagentOrder.push(subRunId);
    }
    return;
  }

  if (ev.type.startsWith('run.')) {
    if (typeof payload.error === 'string' && payload.error) run.error = payload.error;
    if (typeof payload.stopReason === 'string' && payload.stopReason) run.stopReason = payload.stopReason;
    if (
      typeof payload.durationMs === 'number' ||
      typeof payload.inputTokens === 'number' ||
      typeof payload.outputTokens === 'number' ||
      typeof payload.ttftMs === 'number'
    ) {
      run.observedUsage = {
        durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : run.observedUsage?.durationMs ?? null,
        ttftMs: typeof payload.ttftMs === 'number' ? payload.ttftMs : run.observedUsage?.ttftMs ?? null,
        inputTokens: typeof payload.inputTokens === 'number' ? payload.inputTokens : run.observedUsage?.inputTokens ?? null,
        outputTokens: typeof payload.outputTokens === 'number' ? payload.outputTokens : run.observedUsage?.outputTokens ?? null,
        cacheTokens: typeof payload.cacheTokens === 'number' ? payload.cacheTokens : run.observedUsage?.cacheTokens ?? null
      };
    }
    if (ev.state && TERMINAL_JOB_STATES.has(ev.state)) {
      closeOpenTextSegments(run.blocks);
      for (const b of run.blocks) {
        if (b.kind === 'tool' && b.status === 'running') {
          b.status = ev.state === 'cancelled' ? 'cancelled' : ev.state === 'failed' ? 'failed' : 'completed';
        }
      }
    }
  }
}

function rebuildRunFromEvents(base: LiveRunProjection, sortedEvents: JobStreamEvent[]): LiveRunProjection {
  const firstAt = sortedEvents[0]?.at || base.createdAt;
  const rebuilt = createEmptyRun(base.runId, base.sessionId, base.turnId, base.parentRunId, firstAt, 'queued');
  rebuilt.events = sortedEvents;
  rebuilt.droppedEventsCount = base.droppedEventsCount;
  for (const ev of sortedEvents) {
    applySingleEventToRunMutable(rebuilt, ev);
  }
  if (base.finalText && rebuilt.deltaCount === 0) {
    rebuilt.finalText = base.finalText;
  } else {
    const lastTextBlock = [...rebuilt.blocks].reverse().find(b => b.kind === 'text') as LiveTextSegmentBlock | undefined;
    rebuilt.finalText = lastTextBlock?.text || base.finalText || '';
  }
  return rebuilt;
}

function cloneRunShallow(run: LiveRunProjection): LiveRunProjection {
  const clonedSubagents: Record<string, LiveSubagentCard> = {};
  for (const [k, v] of Object.entries(run.subagents)) clonedSubagents[k] = { ...v };
  return {
    ...run,
    blocks: run.blocks.map(b => ({ ...b })),
    rounds: run.rounds.map(r => ({ ...r })),
    planItems: run.planItems.map(p => ({ ...p, dependencies: [...p.dependencies] })),
    subagents: clonedSubagents,
    subagentOrder: [...run.subagentOrder],
    memorySummary: run.memorySummary ? { ...run.memorySummary, layers: [...run.memorySummary.layers], provenance: [...run.memorySummary.provenance] } : null,
    skills: run.skills.map(s => ({ ...s })),
    guidance: run.guidance.map(g => ({ ...g })),
    checkpoints: run.checkpoints.map(c => ({ ...c })),
    observedUsage: run.observedUsage ? { ...run.observedUsage } : null,
    events: [...run.events]
  };
}

/**
 * Pure, idempotent reducer applying a single JobStreamEvent into session timeline state.
 * - Rejects events belonging to a different sessionId (Session A/B isolation).
 * - Deduplicates by `seq`.
 * - Fast-path O(1) when arriving in-order; deterministic rebuild when arriving out-of-order.
 */
export function applyLiveJobEvent(state: LiveSessionTimelineState, rawEvent: JobStreamEvent): LiveSessionTimelineState {
  if (!rawEvent || typeof rawEvent.seq !== 'number' || !Number.isSafeInteger(rawEvent.seq) || rawEvent.seq <= 0) {
    return state;
  }
  if (rawEvent.sessionId !== state.sessionId) {
    return state;
  }
  if (state.seenSeqs[rawEvent.seq]) {
    return state;
  }

  const ev = sanitizeJobStreamEvent(rawEvent);
  const existingRun = state.runs[ev.runId];
  const isNewRun = !existingRun;
  let nextRun: LiveRunProjection;

  if (isNewRun) {
    nextRun = createEmptyRun(ev.runId, ev.sessionId, ev.turnId, ev.parentRunId, ev.at, ev.state || 'queued');
    nextRun.events.push(ev);
    applySingleEventToRunMutable(nextRun, ev);
  } else {
    const lastStoredSeq = existingRun.events.at(-1)?.seq ?? 0;
    if (ev.seq > lastStoredSeq) {
      nextRun = cloneRunShallow(existingRun);
      nextRun.events.push(ev);
      if (nextRun.events.length > LIVE_BUFFER_LIMITS.maxEventsPerRun) {
        const overflow = nextRun.events.length - LIVE_BUFFER_LIMITS.maxEventsPerRun;
        nextRun.events = nextRun.events.slice(overflow);
        nextRun.droppedEventsCount += overflow;
      }
      applySingleEventToRunMutable(nextRun, ev);
    } else {
      // Out-of-order delivery: insert sorted by seq and rebuild deterministically
      const merged = [...existingRun.events, ev].sort((a, b) => a.seq - b.seq);
      const bounded =
        merged.length > LIVE_BUFFER_LIMITS.maxEventsPerRun
          ? merged.slice(merged.length - LIVE_BUFFER_LIMITS.maxEventsPerRun)
          : merged;
      nextRun = rebuildRunFromEvents(existingRun, bounded);
    }
  }

  const lastTextBlock = [...nextRun.blocks].reverse().find(b => b.kind === 'text') as LiveTextSegmentBlock | undefined;
  if (lastTextBlock) {
    nextRun.finalText = lastTextBlock.text;
  }

  const nextRunOrder = isNewRun ? [...state.runOrder, ev.runId] : state.runOrder;
  const nextRuns: Record<string, LiveRunProjection> = { ...state.runs, [ev.runId]: nextRun };
  let trimmedOrder = nextRunOrder;
  if (trimmedOrder.length > LIVE_BUFFER_LIMITS.maxRunsPerSession) {
    const toDrop = trimmedOrder.slice(0, trimmedOrder.length - LIVE_BUFFER_LIMITS.maxRunsPerSession);
    trimmedOrder = trimmedOrder.slice(trimmedOrder.length - LIVE_BUFFER_LIMITS.maxRunsPerSession);
    for (const oldId of toDrop) {
      if (oldId !== state.activeRunId && oldId !== ev.runId) {
        delete nextRuns[oldId];
      }
    }
  }

  const nextActiveRunId =
    ev.state && TERMINAL_JOB_STATES.has(ev.state)
      ? state.activeRunId === ev.runId
        ? null
        : state.activeRunId
      : ev.state && REATTACHABLE_JOB_STATES.has(ev.state)
      ? ev.runId
      : state.activeRunId;

  return {
    ...state,
    consumedSeq: Math.max(state.consumedSeq, ev.seq),
    seenSeqs: { ...state.seenSeqs, [ev.seq]: true },
    runOrder: trimmedOrder,
    runs: nextRuns,
    activeRunId: nextActiveRunId
  };
}

export function applyLiveJobEvents(state: LiveSessionTimelineState, events: JobStreamEvent[]): LiveSessionTimelineState {
  if (!Array.isArray(events) || events.length === 0) return state;
  let next = state;
  for (const ev of events) {
    next = applyLiveJobEvent(next, ev);
  }
  return next;
}

/**
 * Reconciles a `chat.poll` / `chat.active` / `chat.list` snapshot WITHOUT advancing `consumedSeq`
 * and WITHOUT duplicating text when real `model.delta` chunks were already streamed.
 */
export function reconcileLiveJobSnapshot(state: LiveSessionTimelineState, snapshot: LiveJobSnapshot): LiveSessionTimelineState {
  if (!snapshot || !snapshot.id || snapshot.sessionId !== state.sessionId) return state;
  const runId = snapshot.id;
  const existing = state.runs[runId];
  const now = snapshot.updatedAt || snapshot.createdAt || new Date().toISOString();
  const nextRun = existing
    ? cloneRunShallow(existing)
    : createEmptyRun(
        runId,
        snapshot.sessionId,
        snapshot.turnId || runId,
        snapshot.parentRunId ?? null,
        snapshot.createdAt || now,
        snapshot.state
      );

  nextRun.state = snapshot.state;
  nextRun.updatedAt = now;
  if (snapshot.error !== undefined) nextRun.error = snapshot.error;
  if (snapshot.stopReason !== undefined) nextRun.stopReason = snapshot.stopReason;
  if (snapshot.streamed !== null && snapshot.streamed !== undefined) {
    nextRun.streamed = nextRun.deltaCount > 0 ? true : Boolean(snapshot.streamed);
  }
  if (typeof snapshot.steps === 'number' && snapshot.steps > nextRun.currentStep) {
    nextRun.currentStep = snapshot.steps;
  }

  const snapshotText = sanitizeLiveText(snapshot.text || '', LIVE_BUFFER_LIMITS.maxTextSegmentChars);
  const isTerminal = TERMINAL_JOB_STATES.has(snapshot.state);

  if (isTerminal) {
    closeOpenTextSegments(nextRun.blocks);
  }

  // Only inject a snapshot text block when NO real model.delta events exist for this run
  // AND we are not still waiting for streamed events via catch-up (e.g. SSE reconnect).
  // Never duplicate streamed model.delta chunks!
  const awaitingStreamCatchUp =
    snapshot.streamed === true &&
    typeof snapshot.lastSeq === 'number' &&
    snapshot.lastSeq > state.consumedSeq;

  if (nextRun.deltaCount > 0) {
    nextRun.blocks = nextRun.blocks.filter(b => !(b.kind === 'text' && b.source === 'snapshot'));
    if (isTerminal && snapshotText) {
      nextRun.finalText = snapshotText;
    }
  } else if (snapshotText && !awaitingStreamCatchUp) {
    const existingSnap = nextRun.blocks.find(b => b.kind === 'text' && b.source === 'snapshot') as LiveTextSegmentBlock | undefined;
    if (existingSnap) {
      existingSnap.text = snapshotText;
      existingSnap.streaming = false;
    } else if (nextRun.blocks.length < LIVE_BUFFER_LIMITS.maxBlocksPerRun) {
      nextRun.blocks.push({
        id: `${runId}:snapshot`,
        kind: 'text',
        runId,
        step: nextRun.currentStep,
        seq: Number.isSafeInteger(snapshot.lastSeq) ? snapshot.lastSeq! : 0,
        at: now,
        text: snapshotText,
        streaming: false,
        source: 'snapshot',
        truncated: false
      });
    }
    nextRun.finalText = snapshotText;
  } else if (isTerminal && snapshotText) {
    nextRun.finalText = snapshotText;
  }

  // Update pending approval state if present in snapshot (preserves F5 reload state)
  if (snapshot.state === 'waiting_approval' && Array.isArray(snapshot.pendingApprovals)) {
    for (const pa of snapshot.pendingApprovals) {
      if (!pa?.approvalId) continue;
      const callId = pa.callId || `approval_${pa.approvalId}`;
      const toolName = pa.toolName || 'tool';
      const toolBlock = findOrCreateToolBlock(
        nextRun.blocks,
        runId,
        callId,
        nextRun.currentStep,
        snapshot.lastSeq || 0,
        now,
        toolName
      );
      toolBlock.status = 'waiting_approval';
      toolBlock.approvalId = pa.approvalId;
      toolBlock.approvalDescription = sanitizeLiveText(pa.description || '', 240);
      if (typeof pa.expiresAt === 'number') toolBlock.approvalExpiresAt = pa.expiresAt;
      if (!toolBlock.approvalResolution) toolBlock.approvalResolution = 'pending';
      if (!toolBlock.policyScope && (snapshot.policyMode || snapshot.policyPermission || snapshot.policyRevision)) {
        toolBlock.policyScope = {
          mode: snapshot.policyMode || null,
          permission: snapshot.policyPermission || null,
          revision: typeof snapshot.policyRevision === 'number' ? snapshot.policyRevision : null
        };
      }
      if (WRITE_TOOL_NAMES.has(toolBlock.name)) {
        toolBlock.writePhase = 'awaiting_approval';
      }
    }
  }

  const nextRunOrder = existing ? state.runOrder : [...state.runOrder, runId];
  const nextPollLastSeq =
    typeof snapshot.lastSeq === 'number' && Number.isSafeInteger(snapshot.lastSeq)
      ? Math.max(state.pollLastSeq, snapshot.lastSeq)
      : state.pollLastSeq;

  const nextActiveRunId = isTerminal
    ? state.activeRunId === runId
      ? null
      : state.activeRunId
    : REATTACHABLE_JOB_STATES.has(snapshot.state)
    ? runId
    : state.activeRunId;

  return {
    ...state,
    pollLastSeq: nextPollLastSeq,
    runOrder: nextRunOrder,
    runs: { ...state.runs, [runId]: nextRun },
    activeRunId: nextActiveRunId
  };
}

/**
 * Returns true when `chat.poll` reported events beyond what has been consumed into UI state.
 */
export function needsCatchUp(state: LiveSessionTimelineState): boolean {
  return state.pollLastSeq > state.consumedSeq;
}

export function setLiveTransportMode(
  state: LiveSessionTimelineState,
  transportMode: LiveSessionTimelineState['transportMode']
): LiveSessionTimelineState {
  if (state.transportMode === transportMode) return state;
  return { ...state, transportMode };
}

/**
 * Returns the final textual content of a run (last text block or finalText) for clean
 * reconciliation against persisted assistant messages without duplicating content.
 */
export function getRunFinalText(run: LiveRunProjection): string {
  const lastText = [...run.blocks].reverse().find(b => b.kind === 'text') as LiveTextSegmentBlock | undefined;
  return (lastText?.text || run.finalText || '').trim();
}

/**
 * Pairs two real observed image captures/artifacts (before/after) ONLY when explicit
 * distinct real image blocks exist in the timeline; never fabricates a capture.
 */
export function findPairedBeforeAfterImages(
  blocks: LiveTimelineBlock[]
): { before: LiveToolCallBlock; after: LiveToolCallBlock } | null {
  const realImages = blocks.filter(
    (b): b is LiveToolCallBlock =>
      b.kind === 'tool' &&
      b.status === 'completed' &&
      Boolean(b.imageMeta && (b.imageMeta.artifactId || b.imageMeta.path) && b.imageMeta.sha256)
  );
  if (realImages.length < 2) return null;
  const before = realImages[0];
  const after = [...realImages].reverse().find(img => img.callId !== before.callId);
  if (!after) return null;
  return { before, after };
}

/**
 * Derives a factual real-time activity indicator strictly from observed job state and active tools.
 * Never fabricates private reasoning; while waiting for model output before text arrives, shows "Consultando modelo".
 */
export function deriveLiveActivity(run: LiveRunProjection, nowMs = Date.now()): LiveActivityIndicator {
  const createdMs = Date.parse(run.createdAt);
  const updatedMs = Date.parse(run.updatedAt);
  const isActive = RUNNING_JOB_STATES.has(run.state);
  const elapsedMs = Number.isFinite(createdMs)
    ? Math.max(0, (isActive ? nowMs : Number.isFinite(updatedMs) ? updatedMs : nowMs) - createdMs)
    : null;

  const factualSummary: string[] = [];
  const toolBlocks = run.blocks.filter((b): b is LiveToolCallBlock => b.kind === 'tool');
  if (toolBlocks.length > 0) {
    const completed = toolBlocks.filter(t => t.status === 'completed').length;
    const failed = toolBlocks.filter(t => t.status === 'failed' || t.status === 'denied').length;
    factualSummary.push(`${toolBlocks.length} chamada(s) de ferramenta (${completed} concluída(s)${failed ? `, ${failed} falha/negada(s)` : ''})`);
  }
  if (run.subagentOrder.length > 0) {
    factualSummary.push(`${run.subagentOrder.length} subagente(s) acionado(s)`);
  }
  if (run.skills.length > 0) {
    factualSummary.push(`${run.skills.length} skill(s) utilizada(s)`);
  }
  if (run.memorySummary && run.memorySummary.count > 0) {
    factualSummary.push(`${run.memorySummary.count} memória(s) recuperada(s)`);
  }

  if (run.state === 'waiting_approval') {
    const waiting = [...toolBlocks].reverse().find(t => t.status === 'waiting_approval');
    return {
      phase: 'waiting_approval',
      label: 'Aguardando aprovação',
      detail: waiting ? `${waiting.name}${waiting.target ? ` · ${waiting.target}` : ''}` : null,
      elapsedMs,
      factualSummary
    };
  }
  if (run.state === 'paused') {
    return {
      phase: 'paused',
      label: 'Pausado',
      detail: run.stopReason || 'Execução pausada na fronteira segura',
      elapsedMs,
      factualSummary
    };
  }
  if (!isActive) {
    return { phase: 'idle', label: 'Concluído', detail: null, elapsedMs, factualSummary };
  }

  const runningTool = [...toolBlocks].reverse().find(t => t.status === 'running');
  if (runningTool) {
    const targetSuffix = runningTool.target ? ` · ${runningTool.target}` : '';
    if (READ_GROUPABLE_TOOLS.has(runningTool.name)) {
      return { phase: 'investigating', label: 'Investigando', detail: `${runningTool.name}${targetSuffix}`, elapsedMs, factualSummary };
    }
    if (WRITE_TOOL_NAMES.has(runningTool.name)) {
      return { phase: 'elaborating', label: 'Elaborando', detail: `${runningTool.name}${targetSuffix}`, elapsedMs, factualSummary };
    }
    if (COMPARE_TOOL_NAMES.has(runningTool.name)) {
      return { phase: 'comparing', label: 'Comparando', detail: `${runningTool.name}${targetSuffix}`, elapsedMs, factualSummary };
    }
    if (VERIFY_TOOL_NAMES.has(runningTool.name)) {
      return { phase: 'verifying', label: 'Verificando', detail: `${runningTool.name}${targetSuffix}`, elapsedMs, factualSummary };
    }
    return { phase: 'investigating', label: 'Investigando', detail: `${runningTool.name}${targetSuffix}`, elapsedMs, factualSummary };
  }

  const runningSub = run.subagentOrder.map(id => run.subagents[id]).find(s => s && s.status === 'running');
  if (runningSub) {
    return {
      phase: runningSub.role === 'reviewer' ? 'verifying' : runningSub.role === 'executor' ? 'elaborating' : 'investigating',
      label: runningSub.role === 'reviewer' ? 'Verificando' : runningSub.role === 'executor' ? 'Elaborando' : 'Investigando',
      detail: `Subagente (${runningSub.role})${runningSub.model ? ` · ${runningSub.model}` : ''}`,
      elapsedMs,
      factualSummary
    };
  }

  const lastBlock = run.blocks.at(-1);
  if (lastBlock && lastBlock.kind === 'text' && lastBlock.streaming) {
    return {
      phase: 'elaborating',
      label: 'Elaborando',
      detail: run.model ? `Streaming · ${run.model}` : 'Streaming de resposta',
      elapsedMs,
      factualSummary
    };
  }

  // While model is responding without text yet: strictly "Consultando modelo" (never infer private thought)
  return {
    phase: 'consulting_model',
    label: 'Consultando modelo',
    detail: run.model ? `${run.model} · rodada ${run.currentStep}` : `Rodada ${run.currentStep}`,
    elapsedMs,
    factualSummary
  };
}

/**
 * Computes strictly observed metrics for a run. Never invents values: absent metrics stay `null` (rendered as "N/D").
 */
export function computeLiveRunMetrics(run: LiveRunProjection): LiveRunMetrics {
  const toolBlocks = run.blocks.filter((b): b is LiveToolCallBlock => b.kind === 'tool');
  const toolDurationMs = toolBlocks.reduce((acc, t) => acc + (typeof t.durationMs === 'number' && t.durationMs >= 0 ? t.durationMs : 0), 0);

  let totalDurationMs: number | null = run.observedUsage?.durationMs ?? null;
  if (totalDurationMs === null && TERMINAL_JOB_STATES.has(run.state)) {
    const startMs = Date.parse(run.createdAt);
    const endMs = Date.parse(run.updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      totalDurationMs = endMs - startMs;
    }
  }

  let ttftMs: number | null = run.observedUsage?.ttftMs ?? null;
  if (ttftMs === null) {
    const firstRoundWithTtft = run.rounds.find(r => typeof r.ttftMs === 'number' && r.ttftMs >= 0);
    if (firstRoundWithTtft && typeof firstRoundWithTtft.ttftMs === 'number') {
      ttftMs = firstRoundWithTtft.ttftMs;
    }
  }

  let inputTokens: number | null = run.observedUsage?.inputTokens ?? null;
  let outputTokens: number | null = run.observedUsage?.outputTokens ?? null;
  let cacheTokens: number | null = run.observedUsage?.cacheTokens ?? null;

  if (inputTokens === null && outputTokens === null && run.rounds.length > 0) {
    let inSum = 0;
    let outSum = 0;
    let cacheSum = 0;
    let hasIn = false;
    let hasOut = false;
    let hasCache = false;
    for (const r of run.rounds) {
      const u = r.usage as Record<string, unknown> | null;
      if (!u) continue;
      const inp = typeof u.inputTokens === 'number' ? u.inputTokens : typeof u.prompt_tokens === 'number' ? u.prompt_tokens : null;
      const outp = typeof u.outputTokens === 'number' ? u.outputTokens : typeof u.completion_tokens === 'number' ? u.completion_tokens : null;
      const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
      const cache =
        typeof u.cacheTokens === 'number'
          ? u.cacheTokens
          : typeof details?.cached_tokens === 'number'
          ? details.cached_tokens
          : null;
      if (inp !== null) { inSum += inp; hasIn = true; }
      if (outp !== null) { outSum += outp; hasOut = true; }
      if (cache !== null) { cacheSum += cache; hasCache = true; }
    }
    if (hasIn) inputTokens = inSum;
    if (hasOut) outputTokens = outSum;
    if (hasCache) cacheTokens = cacheSum;
  }

  let tokensPerSec: number | null = null;
  const genDurationMs = totalDurationMs !== null ? Math.max(0, totalDurationMs - toolDurationMs) : null;
  if (outputTokens !== null && outputTokens > 0 && genDurationMs !== null && genDurationMs > 0) {
    tokensPerSec = Number((outputTokens / (genDurationMs / 1000)).toFixed(1));
  }

  let explicitThinkingSum = 0;
  let hasExplicitThinking = false;
  let reasoningTokSum = 0;
  let hasReasoningTok = false;
  let effort: string | null = null;
  for (const r of run.rounds) {
    if (typeof r.thinkingMs === 'number' && r.thinkingMs >= 0) {
      explicitThinkingSum += r.thinkingMs;
      hasExplicitThinking = true;
    }
    if (typeof r.reasoningTokens === 'number' && r.reasoningTokens >= 0) {
      reasoningTokSum += r.reasoningTokens;
      hasReasoningTok = true;
    }
    if (!effort && typeof r.effort === 'string' && r.effort) {
      effort = r.effort;
    }
  }

  const thinkingDurationMs = hasExplicitThinking ? explicitThinkingSum : ttftMs;
  const thinkingSource: LiveRunMetrics['thinkingSource'] = hasExplicitThinking
    ? 'reasoning_stream'
    : ttftMs !== null
    ? 'ttft_wait'
    : null;

  return {
    totalDurationMs,
    toolDurationMs,
    ttftMs,
    thinkingDurationMs,
    thinkingSource,
    reasoningTokens: hasReasoningTok ? reasoningTokSum : null,
    effort,
    inputTokens,
    outputTokens,
    cacheTokens,
    tokensPerSec
  };
}

/** Classify old persisted observations without rewriting history or assuming a human denied. */
export function observedToolErrorCode(
  toolName: string,
  status: string,
  code: string | null,
  message: string | null,
  operatorRefused = false
): string | null {
  if (status === 'policy_denied' || status === 'denied') {
    if (operatorRefused) return 'operator_denied';
    if (toolName === 'analyze_image' && code === 'policy_denied' &&
        /^Model override "[^"\r\n]+" does not match the active session model$/.test(message || '')) {
      return 'model_selection_mismatch';
    }
  }
  return code;
}

export function describeObservedToolFailure(status: string, code: string | null): string | null {
  if (code === 'operator_denied') return 'Negado pelo operador';
  if (code === 'approval_not_granted') return 'Aprovação não concedida';
  if (code === 'model_selection_mismatch') return 'Modelo da sessão incompatível';
  if (code === 'capture_target_unreachable') return 'Página local não respondeu';
  if (code === 'image_reference_conflict') return 'Referência da imagem ambígua';
  if (code === 'image_artifact_unavailable') return 'Captura não encontrada nesta sessão';
  if (code === 'provider_unsupported') return 'Recurso não suportado pelo modelo ou provedor';
  if (status === 'denied' || status === 'policy_denied') return 'Bloqueado pela política';
  return null;
}

/**
 * Derives an automatic factual summary exclusively from observed run events.
 * Strictly sets `declaredSuccessAllowed: false` whenever the job failed, was cancelled, or is blocked.
 */
export function computeLiveRunSummary(run: LiveRunProjection): LiveRunSummary {
  const toolBlocks = run.blocks.filter((b): b is LiveToolCallBlock => b.kind === 'tool');
  const readSet = new Set<string>();
  const changedSet = new Set<string>();
  let confirmedDiffsCount = 0;
  let testsPassed = 0;
  let testsFailed = 0;
  let capturesCount = 0;
  const blockers: string[] = [];

  for (const t of toolBlocks) {
    const p = t.relativePath || t.target;
    if (t.name === 'read_file' && t.status === 'completed' && p) {
      readSet.add(p);
    }
    if (WRITE_TOOL_NAMES.has(t.name) && t.writePhase === 'confirmed') {
      if (p) changedSet.add(p);
      if (t.diff) confirmedDiffsCount += 1;
    }
    if (VERIFY_TOOL_NAMES.has(t.name) && t.exitCode !== null) {
      if (t.exitCode === 0) testsPassed += 1;
      else testsFailed += 1;
    }
    if (t.name === 'screenshot' && t.status === 'completed' && t.imageMeta?.sha256) {
      capturesCount += 1;
    }
    if (t.status === 'waiting_approval') {
      blockers.push(`Aprovação pendente: ${t.name}${p ? ` (${p})` : ''}`);
    } else if (t.status === 'denied' || t.status === 'failed') {
      const cause = describeObservedToolFailure(t.status, t.errorCode);
      blockers.push(cause
        ? `${cause}: ${t.name}${p ? ` (${p})` : ''}`
        : `Falha em ${t.name}${t.errorCode ? ` (${t.errorCode})` : t.exitCode !== null ? ` (exit ${t.exitCode})` : ''}`);
    }
  }

  for (const item of run.planItems) {
    if (item.status === 'blocked' || item.status === 'failed') {
      blockers.push(`${item.id} (${item.status}): ${item.description}`);
    }
  }

  if (run.error) blockers.push(run.error);
  if (run.stopReason && ['budget_time_exceeded', 'budget_tokens_exceeded', 'budget_quota_exceeded', 'approval_required', 'isolation_unavailable', 'policy_changed_approval_revoked'].includes(run.stopReason)) {
    blockers.push(`Interrompido: ${run.stopReason}`);
  }

  const status: LiveRunSummary['status'] =
    run.state === 'failed'
      ? 'failed'
      : run.state === 'cancelled' || run.state === 'interrupted'
      ? 'cancelled'
      : run.state === 'waiting_approval' || run.state === 'paused' || Boolean(run.stopReason && /budget|blocked|approval|revoked/i.test(run.stopReason))
      ? 'blocked'
      : RUNNING_JOB_STATES.has(run.state)
      ? 'running'
      : 'completed';

  const declaredSuccessAllowed = status === 'completed' && blockers.length === 0 && testsFailed === 0;

  return {
    status,
    declaredSuccessAllowed,
    uniqueFilesRead: [...readSet],
    uniqueFilesChanged: [...changedSet],
    confirmedDiffsCount,
    testsPassed,
    testsFailed,
    capturesCount,
    subagentsCount: run.subagentOrder.length,
    blockers: [...new Set(blockers)],
    metrics: computeLiveRunMetrics(run)
  };
}

/**
 * Groups consecutive completed read/search tool blocks (2+) to keep the timeline compact,
 * while always keeping any currently running operation ungrouped and expanded.
 */
export function groupConsecutiveReadBlocks(
  blocks: LiveTimelineBlock[],
  { groupReads = true }: { groupReads?: boolean } = {}
): LiveGroupedBlockItem[] {
  if (!groupReads) {
    return blocks.map(block => ({ kind: 'single', block }));
  }
  const result: LiveGroupedBlockItem[] = [];
  let pendingGroup: LiveToolCallBlock[] = [];

  const flushGroup = () => {
    if (pendingGroup.length === 0) return;
    if (pendingGroup.length === 1) {
      result.push({ kind: 'single', block: pendingGroup[0] });
    } else {
      result.push({
        kind: 'read_group',
        id: `rg:${pendingGroup[0].id}:${pendingGroup.length}`,
        blocks: pendingGroup
      });
    }
    pendingGroup = [];
  };

  for (const block of blocks) {
    const isCompletedRead =
      block.kind === 'tool' &&
      READ_GROUPABLE_TOOLS.has(block.name) &&
      block.status === 'completed';
    if (isCompletedRead) {
      pendingGroup.push(block);
    } else {
      flushGroup();
      result.push({ kind: 'single', block });
    }
  }
  flushGroup();
  return result;
}

/**
 * Computes the effective sort timestamp for each live run so a triggering user message
 * always renders above the run card, including legacy persisted sessions where `store.add`
 * ran milliseconds after `jobManager.createJob`.
 */
export function resolveLiveRunSortTimes(
  runs: readonly Pick<LiveRunProjection, 'runId' | 'createdAt' | 'updatedAt' | 'state'>[],
  userMessages: readonly { id: string; createdAt: string }[]
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!runs.length) return result;

  const sortedRuns = [...runs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const sortedUsers = [...userMessages]
    .map(m => ({ id: m.id, createdAt: m.createdAt, ms: Date.parse(m.createdAt) }))
    .filter(m => Number.isFinite(m.ms))
    .sort((a, b) => a.ms - b.ms);
  const claimedUsers = new Set<string>();

  for (let i = 0; i < sortedRuns.length; i++) {
    const run = sortedRuns[i];
    const runStartMs = Date.parse(run.createdAt);
    const runEndMs = Date.parse(run.updatedAt);
    const nextRunStartMs = i + 1 < sortedRuns.length ? Date.parse(sortedRuns[i + 1].createdAt) : null;
    result[run.runId] = run.createdAt;
    if (!Number.isFinite(runStartMs)) continue;

    const upperBoundMs = RUNNING_JOB_STATES.has(run.state)
      ? Math.max(Number.isFinite(runEndMs) ? runEndMs : runStartMs, runStartMs + 10000)
      : Number.isFinite(runEndMs)
      ? Math.min(runEndMs, runStartMs + 10000)
      : runStartMs + 2000;

    // Only align when a user message was persisted right AFTER runStartMs (the legacy race window),
    // before the run ended (or within active startup) and strictly before the next run starts.
    const delayedTrigger = sortedUsers.find(u => {
      if (claimedUsers.has(u.id)) return false;
      if (u.ms <= runStartMs || u.ms > upperBoundMs) return false;
      if (nextRunStartMs !== null && Number.isFinite(nextRunStartMs) && u.ms >= nextRunStartMs) return false;
      return true;
    });

    if (delayedTrigger) {
      claimedUsers.add(delayedTrigger.id);
      result[run.runId] = delayedTrigger.createdAt;
    }
  }
  return result;
}
