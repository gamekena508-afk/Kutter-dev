import { randomUUID } from 'node:crypto';
import { isPlainObject } from './provider-adapters.mjs';
import {
  evaluateToolPolicy,
  POLICY_ERROR_CODES,
  createApprovalGrant,
  validateApprovalGrant,
  revalidatePendingGrants,
  canonicalArgsHash
} from './execution-policy.mjs';

export const DEFAULT_MAX_OUTPUT_CHARS = 32000;
export const DEFAULT_APPROVAL_TTL_MS = 120000;

const SECURITY_ERROR_RE = /(?:Out of workspace|Sensitive path forbidden|Symlink\/junction escapes workspace|Invalid file path|Execution policy forbids|Read-only execution policy)/i;

function safeDuration(startedAt) {
  const delta = Date.now() - startedAt;
  return Number.isSafeInteger(delta) && delta >= 0 ? delta : 0;
}

function makeEnvelope({
  callId,
  toolName = '',
  status,
  data = null,
  artifactRefs = [],
  error = null,
  durationMs = 0,
  truncated = false
}) {
  return {
    callId: typeof callId === 'string' && callId.trim() ? callId.trim() : `call_${randomUUID()}`,
    toolName: String(toolName || ''),
    status,
    data,
    artifactRefs: Array.isArray(artifactRefs) ? artifactRefs : [],
    error,
    durationMs: Number.isSafeInteger(durationMs) && durationMs >= 0 ? durationMs : 0,
    truncated: Boolean(truncated)
  };
}

function extractArtifactRefs(toolName, args, data) {
  const refs = [];
  if (['write_file', 'edit_file', 'apply_patch'].includes(toolName) && isPlainObject(data) && typeof data.path === 'string') {
    refs.push({
      kind: data.created === true ? 'file_created' : 'file_edited',
      path: data.relativePath || args?.path || data.path,
      resolvedPath: data.path,
      bytes: typeof data.bytes === 'number' ? data.bytes : null,
      sha256: typeof data.sha256 === 'string' ? data.sha256 : null,
      previousSha256: typeof data.previousSha256 === 'string' ? data.previousSha256 : null,
      backup: typeof data.backup === 'string' ? data.backup : null
    });
  } else if (toolName === 'read_file' && typeof args?.path === 'string') {
    if (typeof data === 'string') {
      refs.push({
        kind: 'file_read',
        path: args.path,
        bytes: Buffer.byteLength(data, 'utf8')
      });
    } else if (isPlainObject(data)) {
      refs.push({
        kind: data.kind === 'pdf' ? 'pdf_read' : 'file_read',
        path: data.path || args.path,
        bytes: typeof data.bytes === 'number' ? data.bytes : null,
        sha256: typeof data.sha256 === 'string' ? data.sha256 : null
      });
    }
  } else if (toolName === 'screenshot' && isPlainObject(data) && typeof data.artifactId === 'string') {
    refs.push({
      kind: 'screenshot',
      artifactId: data.artifactId,
      path: data.artifactPath || null,
      mime: data.mime || 'image/png',
      sha256: data.sha256 || null,
      bytes: typeof data.bytes === 'number' ? data.bytes : null,
      url: data.url || null
    });
  } else if (toolName === 'analyze_image' && isPlainObject(data) && typeof data.sha256 === 'string') {
    refs.push({
      kind: 'image_analyzed',
      artifactId: data.artifactId || null,
      path: data.sourcePath || args?.path || null,
      mime: data.mime || null,
      sha256: data.sha256
    });
  } else if (isPlainObject(data) && typeof data.runId === 'string') {
    refs.push({
      kind: 'process_log',
      runId: data.runId,
      code: data.code ?? null
    });
  } else if (isPlainObject(data) && Array.isArray(data.content)) {
    for (const item of data.content) {
      if (!isPlainObject(item)) continue;
      if (item.type === 'image' && typeof item.mimeType === 'string' && typeof item.data === 'string') {
        refs.push({
          kind: 'mcp_image',
          mime: item.mimeType,
          bytes: Math.floor((item.data.length * 3) / 4)
        });
      } else if (item.type === 'resource' && isPlainObject(item.resource) && typeof item.resource.uri === 'string') {
        refs.push({
          kind: 'mcp_resource',
          uri: item.resource.uri,
          mime: item.resource.mimeType || null
        });
      } else if (item.type === 'resource_link' && typeof item.uri === 'string') {
        refs.push({
          kind: 'mcp_resource_link',
          uri: item.uri,
          name: item.name || null
        });
      }
    }
  }
  return refs;
}

function boundToolData(value, maxChars = DEFAULT_MAX_OUTPUT_CHARS) {
  if (value === undefined || value === null) {
    return { data: null, truncated: false };
  }
  if (typeof value === 'string') {
    if (value.length <= maxChars) return { data: value, truncated: false };
    return { data: value.slice(0, maxChars), truncated: true };
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    const str = String(value);
    return str.length <= maxChars
      ? { data: str, truncated: false }
      : { data: str.slice(0, maxChars), truncated: true };
  }
  if (serialized.length <= maxChars) {
    return { data: JSON.parse(serialized), truncated: false };
  }
  // Truncate structured payloads cleanly without leaving malformed JSON strings
  if (Array.isArray(value)) {
    const kept = [];
    let used = 2;
    for (const item of value) {
      const s = JSON.stringify(item);
      if (used + s.length + 1 > maxChars) break;
      kept.push(JSON.parse(s));
      used += s.length + 1;
    }
    return { data: { items: kept, totalItems: value.length, omittedItems: value.length - kept.length }, truncated: true };
  }
  if (isPlainObject(value) && typeof value.output === 'string') {
    const budget = Math.max(256, maxChars - 256);
    return {
      data: { ...value, output: value.output.slice(0, budget) },
      truncated: true
    };
  }
  return {
    data: { preview: serialized.slice(0, Math.max(256, maxChars - 64)) },
    truncated: true
  };
}

function runWithTimeoutAndAbort(fn, { timeoutMs, signal }) {
  if (signal?.aborted) {
    const err = new Error('Tool execution cancelled');
    err.code = 'CANCELLED';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (cb, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      cb(value);
    };
    const onAbort = () => {
      const err = new Error('Tool execution cancelled');
      err.code = 'CANCELLED';
      finish(reject, err);
    };
    const timer = setTimeout(() => {
      const err = new Error(`Tool execution timed out after ${timeoutMs} ms`);
      err.code = 'ETIMEDOUT';
      finish(reject, err);
    }, timeoutMs);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve()
      .then(() => fn())
      .then(val => finish(resolve, val))
      .catch(err => finish(reject, err));
  });
}

/**
 * Host-authoritative tool executor.
 * Revalidates every call (including calls invented by the model) against:
 * 1) completeness of JSON arguments,
 * 2) ToolRegistry existence,
 * 3) Ajv inputSchema validation,
 * 4) V08.1 effective execution policy + parent ceiling + isolation,
 * 5) workspace containment / scope preflight,
 * 6) bounded timeout & AbortSignal.
 *
 * Always returns { callId, toolName, status, data, artifactRefs, error, durationMs, truncated }.
 */
export class ToolExecutor {
  constructor({
    registry,
    toolPolicy = null,
    effectLedger = null,
    maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
    approvalTtlMs = DEFAULT_APPROVAL_TTL_MS,
    onEvent = null
  }) {
    if (!registry) throw new Error('ToolExecutor requires a ToolRegistry');
    this.registry = registry;
    this.toolPolicy = toolPolicy;
    this.effectLedger = effectLedger;
    this.maxOutputChars = maxOutputChars;
    this.approvalTtlMs = approvalTtlMs;
    this.onEvent = onEvent;
    // Share pending approval map with ToolPolicy when available so manual tools.confirm works uniformly
    this.pendingApprovals = toolPolicy?.pending instanceof Map ? toolPolicy.pending : new Map();
    this.activeCalls = new Map();
  }

  revalidatePending(execution = {}, { isolated = false, parentCeiling = null } = {}) {
    return revalidatePendingGrants(this.pendingApprovals, execution, {
      descriptorFor: grant => this.registry.get(grant.name) || {
        name: grant.name,
        source: grant.source || 'native',
        category: 'unknown',
        sideEffects: true
      },
      isolated,
      parentCeiling
    });
  }

  cancelDisallowedActiveCalls(execution = {}, { isolated = false, parentCeiling = null } = {}) {
    const cancelled = [];
    for (const [callId, active] of [...this.activeCalls.entries()]) {
      try {
        const evalRes = evaluateToolPolicy(active.entry, execution, {
          args: active.args,
          isolated,
          parentCeiling,
          sessionId: active.sessionId,
          workspace: this.toolPolicy?.workspace ?? null
        });
        if (evalRes.decision === 'deny' || (active.mode && active.mode !== evalRes.mode)) {
          active.controller.abort(new Error(evalRes.reason || 'Policy changed during execution'));
          cancelled.push({ callId, name: active.entry.name, reason: evalRes.reason || 'mode_or_policy_changed' });
        }
      } catch {
        active.controller.abort(new Error('Policy revalidation failed'));
        cancelled.push({ callId, name: active.entry?.name ?? '', reason: 'policy_error' });
      }
    }
    return cancelled;
  }

  /**
   * Executes a single tool call after full host validation and policy re-evaluation.
   */
  async executeCall({
    callId = `call_${randomUUID()}`,
    runId = null,
    name,
    args,
    valid = true,
    parseError = null,
    execution = {},
    parentCeiling = null,
    isolated = false,
    approved = false,
    grant = null,
    nonce = undefined,
    sessionId = null,
    policyRevision = null,
    onStdout = null,
    onStderr = null,
    onProgress = null,
    onLog = null,
    onTaskUpdate = null,
    signal = null
  }) {
    const startedAt = Date.now();
    const safeName = typeof name === 'string' ? name : '';

    if (signal?.aborted) {
      return makeEnvelope({
        callId,
        toolName: safeName,
        status: 'cancelled',
        error: { code: 'cancelled', message: 'Tool execution cancelled before start', recoverable: false },
        durationMs: safeDuration(startedAt)
      });
    }

    // 1. Actions only after complete, parsed JSON arguments
    if (valid === false || parseError) {
      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: 'invalid_arguments',
        error: {
          code: POLICY_ERROR_CODES.INVALID_ARGUMENTS,
          message: parseError || 'Tool call arguments are incomplete or invalid JSON',
          recoverable: true
        },
        durationMs: safeDuration(startedAt)
      });
      this.onEvent?.('tool.rejected', result);
      return result;
    }

    // 2. Existence check (catches model-invented or unregistered tools)
    const entry = this.registry.get(safeName);
    if (!entry) {
      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: 'tool_unavailable',
        error: {
          code: POLICY_ERROR_CODES.TOOL_UNAVAILABLE,
          message: `Tool "${safeName || '(empty)'}" is not registered or unavailable in this session`,
          recoverable: true
        },
        durationMs: safeDuration(startedAt)
      });
      this.onEvent?.('tool.rejected', result);
      return result;
    }

    // 3. Host schema validation via Ajv
    const validation = this.registry.validateInput(safeName, args);
    if (!validation.valid) {
      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: 'invalid_arguments',
        error: {
          code: POLICY_ERROR_CODES.INVALID_ARGUMENTS,
          message: `Invalid arguments for "${safeName}": ${validation.message}`,
          recoverable: true,
          details: validation.errors
        },
        durationMs: safeDuration(startedAt)
      });
      this.onEvent?.('tool.rejected', result);
      return result;
    }

    // 4. Effective V08.1 policy revalidation (even for tools omitted from model catalog)
    const effectiveSessionId = sessionId ?? this.toolPolicy?.runtimeContext?.sessionId ?? null;
    const workspaceRoot = this.toolPolicy?.workspace ?? null;
    let policyEval;
    try {
      policyEval = evaluateToolPolicy(entry, execution, {
        parentCeiling,
        isolated,
        args,
        sessionId: effectiveSessionId,
        workspace: workspaceRoot,
        policyRevision,
        grant,
        nonce
      });
    } catch (err) {
      return makeEnvelope({
        callId,
        toolName: safeName,
        status: 'policy_denied',
        error: {
          code: POLICY_ERROR_CODES.POLICY_DENIED,
          message: String(err?.message || err),
          recoverable: false
        },
        durationMs: safeDuration(startedAt)
      });
    }

    if (policyEval.decision === 'deny') {
      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: 'policy_denied',
        error: {
          code: POLICY_ERROR_CODES.POLICY_DENIED,
          message: policyEval.reason || `Execution policy forbids "${safeName}"`,
          recoverable: true,
          details: {
            mode: policyEval.mode,
            permission: policyEval.permission,
            category: policyEval.category,
            precedenceStage: policyEval.precedenceStage,
            policyRevision
          }
        },
        durationMs: safeDuration(startedAt)
      });
      this.onEvent?.('tool.denied', result);
      return result;
    }

    // 5. Preflight workspace containment for mutating workspace writes before prompting approval
    if (entry.source === 'native' && ['write_file', 'edit_file', 'apply_patch'].includes(safeName) && this.toolPolicy) {
      try {
        await this.toolPolicy.resolveFile(args.path, safeName === 'write_file', { createParentDirs: safeName === 'write_file' && args.createDirs === true });
      } catch (err) {
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'policy_denied',
          error: {
            code: POLICY_ERROR_CODES.POLICY_DENIED,
            message: String(err?.message || err),
            recoverable: true
          },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.denied', result);
        return result;
      }
    }

    // 6. Explicit approval gate when decision === 'ask' (including isolation_unavailable in auto)
    if (policyEval.decision === 'ask' && approved !== true) {
      const boundGrant = createApprovalGrant({
        callId,
        sessionId: effectiveSessionId,
        name: safeName,
        args,
        source: entry.source,
        serverId: entry.serverId,
        workspace: workspaceRoot,
        policyRevision,
        mode: policyEval.mode,
        permission: policyEval.permission,
        ttlMs: this.approvalTtlMs
      });
      const approvalId = boundGrant.id;
      const description = `${safeName}: ${JSON.stringify(args).slice(0, 250)}`;
      this.pendingApprovals.set(approvalId, boundGrant);

      const statusCode =
        policyEval.reasonCode === POLICY_ERROR_CODES.ISOLATION_UNAVAILABLE
          ? POLICY_ERROR_CODES.ISOLATION_UNAVAILABLE
          : POLICY_ERROR_CODES.APPROVAL_REQUIRED;

      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: statusCode,
        data: {
          approvalId,
          callId,
          toolName: safeName,
          description,
          reasonCode: statusCode,
          policyRevision,
          argsHash: boundGrant.argsHash,
          expiresAt: boundGrant.expiresAt
        },
        error: {
          code: statusCode,
          message: policyEval.reason || `Approval required for "${safeName}"`,
          recoverable: false
        },
        durationMs: safeDuration(startedAt)
      });
      this.onEvent?.('tool.approval_required', result);
      return result;
    }

    // 7. Effect ledger dedupe & checkpoint BEFORE real execution
    const useLedger = Boolean(this.effectLedger && runId);
    if (useLedger) {
      const check = this.effectLedger.checkAndBeginEffect({
        callId,
        runId,
        sessionId: effectiveSessionId,
        toolName: safeName,
        argsHash: canonicalArgsHash(isPlainObject(args) ? args : {}),
        sideEffects: entry.sideEffects
      });
      if (check.deduped && check.existing?.result) {
        const cached = check.existing.result;
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'completed',
          data: cached.data ?? cached,
          artifactRefs: Array.isArray(cached.artifactRefs) ? cached.artifactRefs : [],
          error: null,
          durationMs: safeDuration(startedAt),
          truncated: Boolean(cached.truncated)
        });
        this.onEvent?.('tool.deduped', result);
        return result;
      }
      if (check.uncertain) {
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'uncertain_effect',
          error: {
            code: 'uncertain_effect',
            message: `Mutating call "${safeName}" (${callId}) has uncertain prior state after interruption; automatic re-execution is forbidden.`,
            recoverable: false
          },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.error', result);
        return result;
      }
    }

    // 8. Execute real tool with timeout, abort propagation, progressive stdout/stderr and mid-execution policy-change guard
    const callController = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, callController.signal]) : callController.signal;
    this.activeCalls.set(callId, {
      controller: callController,
      entry,
      args,
      sessionId: effectiveSessionId,
      mode: policyEval.mode
    });
    try {
      const rawOutput = await runWithTimeoutAndAbort(
        () => entry.executor(structuredClone(args), {
          callId,
          runId,
          execution: { mode: policyEval.mode, permission: policyEval.permission },
          policyRevision,
          isolated,
          signal: combinedSignal,
          workspace: workspaceRoot,
          onStdout,
          onStderr,
          onProgress,
          onLog,
          onTaskUpdate
        }),
        { timeoutMs: entry.timeout, signal: combinedSignal }
      );

      // Handle MCP tools returning isError: true honestly as a recoverable tool error
      if (entry.source === 'mcp' && isPlainObject(rawOutput) && rawOutput.isError === true) {
        const artifactRefs = extractArtifactRefs(safeName, args, rawOutput);
        const { data, truncated } = boundToolData(rawOutput, this.maxOutputChars);
        const firstText = Array.isArray(rawOutput.content)
          ? rawOutput.content.find(c => c?.type === 'text' && typeof c.text === 'string')?.text
          : null;
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'error',
          data,
          artifactRefs,
          error: {
            code: 'mcp_tool_error',
            message: firstText || `MCP tool "${safeName}" returned isError: true`,
            recoverable: true
          },
          durationMs: safeDuration(startedAt),
          truncated
        });
        if (useLedger) {
          this.effectLedger.finishEffect({ callId, runId, phase: 'failed', result: { data, error: result.error.message } });
        }
        this.onEvent?.('tool.error', result);
        return result;
      }

      // Optional outputSchema validation
      const outCheck = this.registry.validateOutput(safeName, rawOutput);
      if (!outCheck.valid) {
        if (useLedger) this.effectLedger.finishEffect({ callId, runId, phase: 'failed', result: { error: outCheck.message } });
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'error',
          error: {
            code: 'invalid_tool_output',
            message: `Tool "${safeName}" produced output violating outputSchema: ${outCheck.message}`,
            recoverable: true,
            details: outCheck.errors
          },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.error', result);
        return result;
      }

      const artifactRefs = extractArtifactRefs(safeName, args, rawOutput);
      const { data, truncated } = boundToolData(rawOutput, this.maxOutputChars);
      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: 'completed',
        data,
        artifactRefs,
        error: null,
        durationMs: safeDuration(startedAt),
        truncated
      });
      if (useLedger) {
        this.effectLedger.finishEffect({
          callId, runId,
          phase: 'completed',
          result: { data, artifactRefs, truncated }
        });
      }
      this.onEvent?.('tool.completed', result);
      return result;
    } catch (err) {
      const msg = String(err?.message || err);
      const code = err?.code || null;
      if (useLedger) {
        const failPhase = (code === 'CANCELLED' || signal?.aborted || callController.signal.aborted) ? 'cancelled' : 'failed';
        this.effectLedger.finishEffect({ callId, runId, phase: failPhase, result: { error: msg, code } });
      }
      if (code === 'CANCELLED' || signal?.aborted || callController.signal.aborted) {
        return makeEnvelope({
          callId,
          toolName: safeName,
          status: 'cancelled',
          error: { code: 'cancelled', message: 'Tool execution cancelled', recoverable: false },
          durationMs: safeDuration(startedAt)
        });
      }
      if (code === 'ETIMEDOUT') {
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'timeout',
          error: { code: 'timeout', message: msg, recoverable: true },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.error', result);
        return result;
      }
      if (code === POLICY_ERROR_CODES.POLICY_DENIED || SECURITY_ERROR_RE.test(msg)) {
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: 'policy_denied',
          error: { code: POLICY_ERROR_CODES.POLICY_DENIED, message: msg, recoverable: true },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.denied', result);
        return result;
      }
      if (code === POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED) {
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED,
          error: { code: POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED, message: msg, recoverable: true },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.error', result);
        return result;
      }
      if (['connector_unconfigured', 'desktop_capture_unavailable', 'browser_unavailable', 'executable_unavailable'].includes(code)) {
        const result = makeEnvelope({
          callId,
          toolName: safeName,
          status: POLICY_ERROR_CODES.TOOL_UNAVAILABLE,
          error: { code, message: msg, recoverable: true },
          durationMs: safeDuration(startedAt)
        });
        this.onEvent?.('tool.error', result);
        return result;
      }
      const result = makeEnvelope({
        callId,
        toolName: safeName,
        status: 'error',
        error: {
          code: typeof code === 'string' ? code : 'tool_execution_error',
          message: msg,
          recoverable: true
        },
        durationMs: safeDuration(startedAt)
      });
      this.onEvent?.('tool.error', result);
      return result;
    } finally {
      this.activeCalls.delete(callId);
    }
  }

  /**
   * Revalidates and executes a previously created single-use approval request.
   * Verifies expiration, session, workspace root, argsHash, mode/policy revision and nonce.
   */
  async confirmApproval(
    approvalId,
    approved,
    execution = {},
    {
      parentCeiling = null,
      isolated = false,
      signal = null,
      sessionId = null,
      policyRevision = null,
      runId = null,
      onStdout = null,
      onStderr = null,
      onProgress = null,
      onLog = null,
      onTaskUpdate = null
    } = {}
  ) {
    const request = this.pendingApprovals.get(approvalId);
    this.pendingApprovals.delete(approvalId);
    if (!request || request.expiresAt < Date.now()) {
      throw new Error('Approval expired');
    }
    if (approved !== true) {
      return makeEnvelope({
        callId: request.callId || `call_${approvalId}`,
        toolName: request.name,
        status: 'policy_denied',
        error: {
          code: approved === false ? 'operator_denied' : 'approval_not_granted',
          message: approved === false ? 'Operator denied tool approval' : 'Tool approval was not granted',
          recoverable: false
        },
        durationMs: 0
      });
    }
    const grantCheck = validateApprovalGrant(request, {
      sessionId: sessionId ?? this.toolPolicy?.runtimeContext?.sessionId ?? null,
      toolName: request.name,
      args: request.args,
      workspace: this.toolPolicy?.workspace ?? null,
      policyRevision,
      mode: execution?.mode,
      permission: execution?.permission,
      nonce: request.nonce
    });
    if (!grantCheck.valid) {
      return makeEnvelope({
        callId: request.callId || `call_${approvalId}`,
        toolName: request.name,
        status: 'policy_denied',
        error: {
          code: POLICY_ERROR_CODES.POLICY_DENIED,
          message: grantCheck.reason || 'Approval grant invalidated by policy/context change',
          recoverable: false
        },
        durationMs: 0
      });
    }
    return await this.executeCall({
      callId: request.callId || `call_${approvalId}`,
      runId,
      name: request.name,
      args: request.args,
      valid: true,
      execution,
      parentCeiling,
      isolated,
      approved: true,
      grant: request,
      nonce: request.nonce,
      sessionId: sessionId ?? request.sessionId ?? null,
      policyRevision,
      onStdout,
      onStderr,
      onProgress,
      onLog,
      onTaskUpdate,
      signal
    });
  }
}
