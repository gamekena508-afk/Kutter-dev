import {
  ERROR_CODES,
  PROVIDER_LIMITS,
  ProviderError,
  TOOL_NAME_RE,
  isPlainObject
} from './provider-adapters.mjs';
import { POLICY_ERROR_CODES, READ_ONLY_CATEGORIES } from './tool-registry.mjs';
import { redact } from '../../inspector/src/index.mjs';


export const DEFAULT_AGENT_BUDGETS = Object.freeze({
  maxSteps: 8,
  maxDurationMs: 120000,
  maxTokens: null,
  maxToolCalls: 24,
  maxRepeatedCalls: 2,
  maxConsecutiveInvalidCalls: 3,
  maxParallelReads: 4,
  maxToolResultChars: PROVIDER_LIMITS.maxToolResultChars
});

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalStringify(value[k])).join(',') + '}';
}

function callSignature(tc) {
  const name = typeof tc.name === 'string' ? tc.name : '';
  const body = tc.valid && tc.arguments ? canonicalStringify(tc.arguments) : String(tc.rawArguments ?? '');
  return `${name}:${body}`;
}

export function formatToolResultForModel(envelope, maxChars = PROVIDER_LIMITS.maxToolResultChars) {
  const safeMax = Math.max(180, Number(maxChars) || PROVIDER_LIMITS.maxToolResultChars);
  const payload = {
    callId: envelope.callId,
    toolName: envelope.toolName,
    status: envelope.status,
    data: envelope.data,
    artifactRefs: envelope.artifactRefs,
    error: envelope.error,
    durationMs: envelope.durationMs,
    truncated: Boolean(envelope.truncated)
  };
  const full = JSON.stringify(payload);
  if (full.length <= safeMax) return full;

  // Stage 1: Compact `data` and keep valid JSON envelope intact (NEVER slice raw JSON string mid-object)
  const rawDataStr = typeof payload.data === 'string'
    ? payload.data
    : (() => { try { return JSON.stringify(payload.data); } catch { return String(payload.data); } })();
  const baseSkeleton = {
    callId: payload.callId,
    toolName: payload.toolName,
    status: payload.status,
    artifactRefs: Array.isArray(payload.artifactRefs) ? payload.artifactRefs.slice(0, 6) : [],
    error: payload.error ? { code: payload.error.code ?? null, message: String(payload.error.message || '').slice(0, 240), recoverable: Boolean(payload.error.recoverable) } : null,
    durationMs: payload.durationMs,
    truncated: true
  };
  const overhead = JSON.stringify({ ...baseSkeleton, data: '' }).length + 32;
  const availableForData = Math.max(0, safeMax - overhead);
  if (availableForData > 24) {
    const trimmed = {
      ...baseSkeleton,
      data: typeof payload.data === 'string'
        ? rawDataStr.slice(0, availableForData)
        : { preview: rawDataStr.slice(0, Math.max(0, availableForData - 24)), truncatedJsonPreview: true }
    };
    const stage1 = JSON.stringify(trimmed);
    if (stage1.length <= safeMax) return stage1;
  }

  // Stage 2: Minimal valid JSON envelope preserving callId, toolName, status and error code
  const minimal = {
    callId: String(payload.callId || '').slice(0, 80),
    toolName: String(payload.toolName || '').slice(0, 80),
    status: String(payload.status || 'unknown').slice(0, 40),
    truncated: true,
    errorCode: payload.error?.code ?? null
  };
  const stage2 = JSON.stringify(minimal);
  if (stage2.length <= safeMax) return stage2;

  return JSON.stringify({ callId: String(payload.callId || '').slice(0, 40), status: String(payload.status || 'unknown').slice(0, 24), truncated: true });
}

/**
 * Prunes older conversation turns while strictly preserving tool call/result pairs and IDs:
 * - Never leaves an orphan `role: 'tool'` without its `assistant.tool_calls` (chat_completions)
 * - Never leaves an orphan `function_call_output` without its `function_call` (responses)
 * - Always preserves leading system messages and the latest user turn + latest tool pair.
 */
export function pruneWorkingContextPreservingPairs(items, protocol = 'chat_completions', maxMessages = PROVIDER_LIMITS.maxMessages) {
  if (!Array.isArray(items) || items.length <= maxMessages) {
    return { items: Array.isArray(items) ? items : [], prunedCount: 0, preservedPairs: true };
  }

  // Group items into atomic units that must either stay together or be removed together
  const groups = [];
  let i = 0;
  while (i < items.length) {
    const cur = items[i];
    if (protocol === 'chat_completions' && cur?.role === 'assistant' && Array.isArray(cur.tool_calls) && cur.tool_calls.length > 0) {
      const wantedIds = new Set(cur.tool_calls.map(tc => tc.id).filter(Boolean));
      const unit = [cur];
      let j = i + 1;
      while (j < items.length && items[j]?.role === 'tool' && (wantedIds.size === 0 || wantedIds.has(items[j].tool_call_id))) {
        unit.push(items[j]);
        j++;
      }
      groups.push({ kind: 'tool_pair', protected: false, items: unit });
      i = j;
    } else if (protocol === 'responses' && cur?.type === 'function_call') {
      const unit = [cur];
      let j = i + 1;
      while (j < items.length && items[j]?.type === 'function_call_output' && items[j].call_id === cur.call_id) {
        unit.push(items[j]);
        j++;
      }
      groups.push({ kind: 'tool_pair', protected: false, items: unit });
      i = j;
    } else {
      groups.push({
        kind: cur?.role === 'system' ? 'system' : cur?.role === 'user' ? 'user' : 'other',
        protected: cur?.role === 'system',
        items: [cur]
      });
      i++;
    }
  }

  // Protect leading system groups, the last user group, and the most recent group
  const lastUserIdx = [...groups].map(g => g.kind).lastIndexOf('user');
  if (lastUserIdx >= 0) groups[lastUserIdx].protected = true;
  if (groups.length > 0) groups[groups.length - 1].protected = true;

  const totalLen = () => groups.reduce((n, g) => n + g.items.length, 0);
  let prunedCount = 0;
  for (let idx = 0; idx < groups.length && totalLen() > maxMessages; ) {
    if (groups[idx].protected) {
      idx++;
      continue;
    }
    prunedCount += groups[idx].items.length;
    groups.splice(idx, 1);
  }

  return {
    items: groups.flatMap(g => g.items),
    prunedCount,
    preservedPairs: true
  };
}

function accumulateNormalizedUsage(acc, incoming) {
  if (!incoming) return acc;
  const sumNullable = (a, b) => {
    if (a === null && b === null) return null;
    return (a ?? 0) + (b ?? 0);
  };
  const inputTokens = sumNullable(acc.inputTokens, incoming.inputTokens ?? null);
  const outputTokens = sumNullable(acc.outputTokens, incoming.outputTokens ?? null);
  const cacheTokens = sumNullable(acc.cacheTokens, incoming.cacheTokens ?? null);
  const cacheWriteTokens = sumNullable(acc.cacheWriteTokens, incoming.cacheWriteTokens ?? null);
  const uncachedTokens = sumNullable(acc.uncachedTokens, incoming.uncachedTokens ?? null);
  const cacheStatus =
    cacheTokens === null
      ? acc.cacheStatus
      : cacheTokens > 0
        ? 'hit'
        : acc.cacheStatus === 'hit'
          ? 'hit'
          : 'miss';
  return { inputTokens, outputTokens, cacheTokens, cacheWriteTokens, uncachedTokens, cacheStatus };
}

function observedTotalTokens(normalized) {
  if (normalized.inputTokens === null && normalized.outputTokens === null) return null;
  return (normalized.inputTokens ?? 0) + (normalized.outputTokens ?? 0);
}

function buildBlockedText(stopReason, detail, evidence) {
  const header = `[Execução interrompida: ${stopReason}]`;
  const parts = [header, detail];
  if (Array.isArray(evidence?.pendingApprovals) && evidence.pendingApprovals.length > 0) {
    const first = evidence.pendingApprovals[0];
    parts.push(`Aprovação pendente (${first.approvalId}): ${first.description}`);
  }
  if (typeof evidence?.steps === 'number') {
    parts.push(`Passos executados: ${evidence.steps}; chamadas de ferramenta: ${evidence.toolCallsCount ?? 0}.`);
  }
  if (stopReason === 'budget_steps_exceeded' && evidence?.observedVision) {
    parts.push(`Resultado visual já obtido (parcial): ${evidence.observedVision}`);
    if (evidence.partialSynthesis) parts.push(`Síntese parcial: ${evidence.partialSynthesis}`);
    parts.push('O resultado continua registrado no cartão da análise e no Inspector; a execução não foi declarada concluída.');
  }
  return parts.filter(Boolean).join(' ').slice(0, 19500);
}

/**
 * Core AgentLoop for Kutter V08 (P02 + V08.1).
 * Connects filtered tools from ToolRegistry to ProviderAdapters via NoniClient.completeTurn,
 * dispatches ONLY validated structured tool_calls through ToolExecutor, feeds recoverable
 * errors back to the model as real tool results, enforces budgets & repetition guards,
 * and never executes code embedded in free-form assistant text.
 */
export class AgentLoop {
  constructor({ gateway, registry, executor, defaultBudgets = {} }) {
    if (!gateway) throw new Error('AgentLoop requires a gateway (NoniClient)');
    if (!registry) throw new Error('AgentLoop requires a ToolRegistry');
    if (!executor) throw new Error('AgentLoop requires a ToolExecutor');
    this.gateway = gateway;
    this.registry = registry;
    this.executor = executor;
    this.defaultBudgets = { ...DEFAULT_AGENT_BUDGETS, ...defaultBudgets };
  }

  async resolveModelCapabilities(model) {
    // Load cached catalog if the capability matrix doesn't have this model yet
    if (!this.gateway.capabilities?.entries?.has(model)) {
      try {
        await this.gateway.models({ fresh: false });
      } catch {
        // Offline/unlisted route falls back to unknown capabilities
      }
    }
    return this.gateway.getModelCapabilities ? this.gateway.getModelCapabilities(model) : null;
  }

  async run({
    model,
    messages = null,
    input = null,
    execution = { mode: 'orchestrate', permission: 'ask' },
    getExecution = null,
    getPolicyRevision = null,
    sessionId = null,
    runId = null,
    effort = undefined,
    protocol = 'chat_completions',
    previousResponseId = null,
    stream = false,
    onDelta = null,
    onToolCallDelta = null,
    onEvent = null,
    onCheckpoint = null,
    isPaused = null,
    drainGuidance = null,
    resumeState = null,
    signal = null,
    budgets = {},
    allowAsk = true,
    isolated = false,
    parentCeiling = null,
    fallback = null,
    allowPaidFallback = false,
    maxRetries = 0
  }) {
    if (protocol !== 'chat_completions' && protocol !== 'responses') {
      throw new ProviderError(ERROR_CODES.PROVIDER_UNSUPPORTED, `Unsupported protocol: ${protocol}`, { protocol, model });
    }

    const effectiveBudgets = {
      ...this.defaultBudgets,
      ...budgets,
      maxSteps: Math.max(1, Math.min(24, Number(budgets.maxSteps ?? this.defaultBudgets.maxSteps) || DEFAULT_AGENT_BUDGETS.maxSteps)),
      maxDurationMs: Math.max(100, Number(budgets.maxDurationMs ?? this.defaultBudgets.maxDurationMs) || DEFAULT_AGENT_BUDGETS.maxDurationMs),
      maxToolCalls: Math.max(1, Math.min(100, Number(budgets.maxToolCalls ?? this.defaultBudgets.maxToolCalls) || DEFAULT_AGENT_BUDGETS.maxToolCalls)),
      maxRepeatedCalls: Math.max(1, Math.min(10, Number(budgets.maxRepeatedCalls ?? this.defaultBudgets.maxRepeatedCalls) || DEFAULT_AGENT_BUDGETS.maxRepeatedCalls)),
      maxConsecutiveInvalidCalls: Math.max(
        1,
        Math.min(10, Number(budgets.maxConsecutiveInvalidCalls ?? this.defaultBudgets.maxConsecutiveInvalidCalls) || DEFAULT_AGENT_BUDGETS.maxConsecutiveInvalidCalls)
      ),
      maxParallelReads: Math.max(1, Math.min(8, Number(budgets.maxParallelReads ?? this.defaultBudgets.maxParallelReads) || DEFAULT_AGENT_BUDGETS.maxParallelReads)),
      maxTokens:
        typeof budgets.maxTokens === 'number' && Number.isSafeInteger(budgets.maxTokens) && budgets.maxTokens > 0
          ? budgets.maxTokens
          : this.defaultBudgets.maxTokens
    };

    const startedAt = Date.now();
    const readExecution = () => (typeof getExecution === 'function' ? getExecution() : execution);
    const readPolicyRevision = () => (typeof getPolicyRevision === 'function' ? getPolicyRevision() : null);
    const initialExecution = readExecution();
    const initialMode = initialExecution?.mode || 'orchestrate';
    const routeCaps = await this.resolveModelCapabilities(model);
    const modelExplicitlyNoTools = routeCaps?.tools?.supported === false;

    const workingItems = Array.isArray(resumeState?.workingItems)
      ? structuredClone(resumeState.workingItems)
      : protocol === 'responses'
        ? (Array.isArray(input) ? structuredClone(input) : [])
        : (Array.isArray(messages) ? structuredClone(messages) : []);
    const lastUserMessage = [...workingItems].reverse().find(m => m?.role === 'user');
    const preservedUserPrompt = typeof lastUserMessage?.content === 'string' ? lastUserMessage.content : null;

    let currentPrevResponseId = resumeState?.previousResponseId ?? previousResponseId;
    let steps = Number.isSafeInteger(resumeState?.steps) ? resumeState.steps : 0;
    let toolCallsCount = Number.isSafeInteger(resumeState?.toolCallsCount) ? resumeState.toolCallsCount : 0;
    let completedToolCalls = Number.isSafeInteger(resumeState?.completedToolCalls) ? resumeState.completedToolCalls : 0;
    let consecutiveInvalidCalls = Number.isSafeInteger(resumeState?.consecutiveInvalidCalls) ? resumeState.consecutiveInvalidCalls : 0;
    let hasSideEffects = Boolean(resumeState?.hasSideEffects);
    let streamed = false;
    let firstTokenMs = null;
    let lastModel = model;
    let lastUsage = null;
    let responseId = resumeState?.responseId ?? null;
    let lastToolCatalogSent = [];
    let lastToolCatalogExcluded = [];

    let normalizedUsage = resumeState?.normalizedUsage
      ? structuredClone(resumeState.normalizedUsage)
      : {
          inputTokens: null,
          outputTokens: null,
          cacheTokens: null,
          cacheWriteTokens: null,
          uncachedTokens: null,
          cacheStatus: 'unknown'
        };

    let observedVision = typeof resumeState?.observedVision === 'string' ? resumeState.observedVision : null;
    const safeObservation = value => String(redact(value || '')).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 480);
    const toolExecutions = Array.isArray(resumeState?.toolExecutions) ? structuredClone(resumeState.toolExecutions) : [];
    const pendingApprovals = [];
    const callCounts = new Map(Array.isArray(resumeState?.callCounts) ? resumeState.callCounts : []);
    const rounds = Array.isArray(resumeState?.rounds) ? structuredClone(resumeState.rounds) : [];

    const buildCheckpoint = (remainingToolCalls = []) => ({
      protocol,
      workingItems: structuredClone(workingItems),
      previousResponseId: currentPrevResponseId,
      responseId,
      steps,
      toolCallsCount,
      completedToolCalls,
      consecutiveInvalidCalls,
      hasSideEffects,
      normalizedUsage: structuredClone(normalizedUsage),
      rounds: structuredClone(rounds),
      toolExecutions: structuredClone(toolExecutions),
      callCounts: [...callCounts.entries()],
      remainingToolCalls: structuredClone(remainingToolCalls),
      observedVision,
      preservedUserPrompt
    });

    const appendToolOutput = (tcCallId, envelope, responsesOutputs) => {
      const serialized = formatToolResultForModel(envelope, effectiveBudgets.maxToolResultChars);
      if (protocol === 'chat_completions') {
        workingItems.push({
          role: 'tool',
          tool_call_id: tcCallId,
          content: serialized
        });
      } else {
        responsesOutputs.push({
          type: 'function_call_output',
          call_id: tcCallId,
          output: serialized
        });
      }
    };

    const makeBlocked = (stopReason, detail, extraEvidence = {}) => {
      const evidence = {
        stopReason,
        detail,
        steps,
        toolCallsCount,
        completedToolCalls,
        durationMs: Date.now() - startedAt,
        budgets: {
          maxSteps: effectiveBudgets.maxSteps,
          maxDurationMs: effectiveBudgets.maxDurationMs,
          maxTokens: effectiveBudgets.maxTokens,
          maxToolCalls: effectiveBudgets.maxToolCalls,
          maxRepeatedCalls: effectiveBudgets.maxRepeatedCalls
        },
        observedTokens: observedTotalTokens(normalizedUsage),
        toolCatalogSent: lastToolCatalogSent,
        toolCatalogExcluded: lastToolCatalogExcluded,
        toolExecutions,
        pendingApprovals,
        rounds,
        ...extraEvidence
      };
      const text = buildBlockedText(stopReason, detail, evidence);
      onEvent?.('loop.blocked', { stopReason, detail, steps, toolCallsCount, pendingApprovals });
      return {
        status: 'blocked',
        stopReason,
        text,
        model: lastModel,
        streamed,
        firstTokenMs,
        steps,
        toolCallsCount,
        completedToolCalls,
        toolExecutions,
        pendingApprovals,
        usage: lastUsage,
        normalizedUsage,
        toolsMode: modelExplicitlyNoTools ? 'provider_unsupported' : 'enabled',
        toolCatalogSent: lastToolCatalogSent,
        toolCatalogExcluded: lastToolCatalogExcluded,
        responseId,
        durationMs: Date.now() - startedAt,
        evidence
      };
    };

    const completed = (text, finishReason) => {
      return {
        status: 'completed',
        stopReason: finishReason || 'stop',
        text,
        model: lastModel,
        streamed,
        firstTokenMs,
        steps,
        toolCallsCount,
        completedToolCalls,
        toolExecutions,
        pendingApprovals,
        usage: lastUsage,
        normalizedUsage,
        toolsMode: modelExplicitlyNoTools ? 'provider_unsupported' : 'enabled',
        toolCatalogSent: lastToolCatalogSent,
        toolCatalogExcluded: lastToolCatalogExcluded,
        responseId,
        durationMs: Date.now() - startedAt,
        evidence: {
          steps,
          toolCallsCount,
          completedToolCalls,
          rounds,
          toolExecutions,
          toolCatalogSent: lastToolCatalogSent,
          toolCatalogExcluded: lastToolCatalogExcluded
        }
      };
    };

    const finishAtStepLimit = (finalText = '') => makeBlocked(
      'budget_steps_exceeded',
      `Orçamento máximo de passos atingido (${effectiveBudgets.maxSteps}); nenhuma ação extra foi executada.`,
      observedVision ? { observedVision, partialSynthesis: safeObservation(finalText) || null } : {}
    );

    const wrappedOnDelta = onDelta
      ? delta => {
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          streamed = true;
          onDelta(delta);
        }
      : undefined;

    const isSafeParallelRead = tc => {
      if (!tc?.valid) return false;
      const entry = this.registry.get(tc.name);
      return Boolean(entry && READ_ONLY_CATEGORIES.has(entry.category) && entry.sideEffects === false);
    };

    const runToolBatch = async (toolCallsList, currentStep) => {
      const responsesOutputs = [];
      let idx = 0;

      while (idx < toolCallsList.length) {
        if (signal?.aborted) throw new Error('Cancelled by user');
        if (typeof isPaused === 'function' && isPaused()) {
          const cp = buildCheckpoint(toolCallsList.slice(idx));
          onCheckpoint?.(cp);
          return {
            blocked: makeBlocked(
              'paused',
              'Execução pausada pelo operador na fronteira de ferramenta; histórico e contexto preservados.',
              { checkpoint: cp, preservedContext: true, preservedUserPrompt }
            )
          };
        }

        // Collect a contiguous batch of independent safe read-only calls (up to maxParallelReads)
        // OR a single mutating / exec / unknown / invalid call (always serialized).
        const batch = [];
        if (effectiveBudgets.maxParallelReads > 1 && isSafeParallelRead(toolCallsList[idx])) {
          while (
            idx < toolCallsList.length &&
            batch.length < effectiveBudgets.maxParallelReads &&
            (batch.length === 0 || toolCallsCount + batch.length < effectiveBudgets.maxToolCalls) &&
            isSafeParallelRead(toolCallsList[idx])
          ) {
            batch.push(toolCallsList[idx++]);
          }
        } else {
          batch.push(toolCallsList[idx++]);
        }

        const remainingAfterBatch = toolCallsList.slice(idx);

        // Pre-check budgets, repetition and strategy boundary before starting batch
        const latestExecution = readExecution();
        const latestRevision = readPolicyRevision();
        if (latestExecution?.mode && latestExecution.mode !== initialMode) {
          const cp = buildCheckpoint([...batch, ...remainingAfterBatch]);
          onCheckpoint?.(cp);
          return {
            blocked: makeBlocked(
              'strategy_changed',
              `Estratégia alterada de "${initialMode}" para "${latestExecution.mode}" antes de executar "${batch[0].name}"; execução pausada preservando contexto e prompt do usuário.`,
              {
                previousMode: initialMode,
                currentMode: latestExecution.mode,
                currentPermission: latestExecution.permission,
                policyRevision: latestRevision,
                blockedTool: batch[0].name,
                preservedContext: true,
                preservedUserPrompt,
                checkpoint: cp
              }
            )
          };
        }

        for (const tc of batch) {
          if (toolCallsCount >= effectiveBudgets.maxToolCalls) {
            return {
              blocked: makeBlocked(
                'budget_tool_calls_exceeded',
                `Limite de chamadas de ferramentas por turno atingido (${effectiveBudgets.maxToolCalls}).`
              )
            };
          }
          const sig = callSignature(tc);
          const seenCount = (callCounts.get(sig) || 0) + 1;
          callCounts.set(sig, seenCount);
          if (seenCount > effectiveBudgets.maxRepeatedCalls) {
            return {
              blocked: makeBlocked(
                'repetition_detected',
                `Chamada repetida detectada para "${tc.name}" (${seenCount}ª tentativa idêntica; limite ${effectiveBudgets.maxRepeatedCalls}).`,
                { repeatedCall: { name: tc.name, callId: tc.callId, count: seenCount } }
              )
            };
          }
        }

        const executeOne = async tc => {
          const safeArgs = tc.valid && isPlainObject(tc.arguments) ? tc.arguments : { rawArguments: tc.rawArguments };
          onEvent?.('tool.request', {
            step: currentStep,
            callId: tc.callId,
            name: tc.name,
            args: safeArgs,
            valid: Boolean(tc.valid),
            mode: latestExecution?.mode ?? null,
            permission: latestExecution?.permission ?? null,
            policyRevision: latestRevision
          });
          onEvent?.('tool.start', {
            step: currentStep,
            callId: tc.callId,
            name: tc.name,
            args: safeArgs
          });
          const res = await this.executor.executeCall({
            callId: tc.callId,
            runId,
            name: tc.name,
            args: tc.arguments,
            valid: tc.valid,
            parseError: tc.parseError,
            execution: latestExecution,
            parentCeiling,
            isolated,
            sessionId,
            policyRevision: latestRevision,
            onStdout: chunk => onEvent?.('process.stdout', { step: currentStep, callId: tc.callId, name: tc.name, ...chunk }),
            onStderr: chunk => onEvent?.('process.stderr', { step: currentStep, callId: tc.callId, name: tc.name, ...chunk }),
            onProgress: info => {
              onEvent?.('tool.progress', { step: currentStep, callId: tc.callId, name: tc.name, ...info });
              onEvent?.('mcp.progress', { step: currentStep, callId: tc.callId, name: tc.name, ...info });
            },
            onLog: info => onEvent?.('mcp.log', { step: currentStep, callId: tc.callId, name: tc.name, ...info }),
            onTaskUpdate: task => onEvent?.('mcp.task', { step: currentStep, callId: tc.callId, name: tc.name, task }),
            signal
          });
          onEvent?.('tool.validated', {
            step: currentStep,
            callId: res.callId,
            name: res.toolName,
            valid: res.status !== POLICY_ERROR_CODES.INVALID_ARGUMENTS && res.status !== POLICY_ERROR_CODES.TOOL_UNAVAILABLE,
            decision: res.status === POLICY_ERROR_CODES.POLICY_DENIED ? 'deny' : (res.status === POLICY_ERROR_CODES.APPROVAL_REQUIRED || res.status === POLICY_ERROR_CODES.ISOLATION_UNAVAILABLE) ? 'ask' : 'allow',
            reason: res.error?.message ?? null,
            errorCode: res.error?.code ?? null,
            mode: latestExecution?.mode ?? null,
            permission: latestExecution?.permission ?? null,
            policyRevision: latestRevision
          });
          if (typeof res.data?.code === 'number') {
            onEvent?.('process.exit', {
              step: currentStep,
              callId: res.callId,
              name: res.toolName,
              exitCode: res.data.code,
              cwd: res.data.cwd ?? this.executor?.toolPolicy?.workspace ?? null,
              durationMs: res.durationMs,
              artifactRefs: res.artifactRefs
            });
          }
          return { tc, result: res };
        };

        const batchOutcomes =
          batch.length > 1
            ? await Promise.all(batch.map(executeOne))
            : [await executeOne(batch[0])];

        // Process outcomes in deterministic original order
        for (let b = 0; b < batchOutcomes.length; b++) {
          const { tc, result } = batchOutcomes[b];
          const entry = this.registry.get(tc.name);

          toolCallsCount++;
          toolExecutions.push({
            step: currentStep,
            callId: result.callId,
            toolName: result.toolName,
            args: tc.valid && isPlainObject(tc.arguments) ? tc.arguments : null,
            status: result.status,
            error: result.error,
            artifactRefs: result.artifactRefs,
            durationMs: result.durationMs,
            truncated: result.truncated
          });

          onEvent?.('tool.result', {
            step: currentStep,
            callId: result.callId,
            name: result.toolName,
            args: tc.valid && isPlainObject(tc.arguments) ? tc.arguments : { rawArguments: tc.rawArguments },
            result
          });

          if (result.status === 'cancelled') {
            throw new Error('Cancelled by user');
          }

          if (result.status === 'completed') {
            completedToolCalls++;
            consecutiveInvalidCalls = 0;
            if (result.toolName === 'analyze_image' && typeof result.data?.analysis === 'string') {
              observedVision = safeObservation(result.data.analysis) || observedVision;
            }
            if (entry?.sideEffects) hasSideEffects = true;
          } else if (
            result.status === POLICY_ERROR_CODES.APPROVAL_REQUIRED ||
            result.status === POLICY_ERROR_CODES.ISOLATION_UNAVAILABLE
          ) {
            if (result.data?.approvalId) {
              pendingApprovals.push(result.data);
            }
            const remaining = [...batch.slice(b + 1), ...remainingAfterBatch];
            const cp = buildCheckpoint(remaining);
            cp.pendingApprovalCall = structuredClone(tc);
            onCheckpoint?.(cp);
            return {
              blocked: makeBlocked(
                result.status,
                result.error?.message || `Confirmação explícita obrigatória para "${tc.name}".`,
                { checkpoint: cp }
              )
            };
          } else if (result.status === 'uncertain_effect') {
            const cp = buildCheckpoint([...batch.slice(b + 1), ...remainingAfterBatch]);
            onCheckpoint?.(cp);
            return {
              blocked: makeBlocked(
                'uncertain_effect',
                result.error?.message || `Efeito incerto detectado em "${tc.name}"; reconciliação explícita obrigatória.`,
                { checkpoint: cp }
              )
            };
          } else if (result.status === POLICY_ERROR_CODES.INVALID_ARGUMENTS) {
            consecutiveInvalidCalls++;
            if (consecutiveInvalidCalls >= effectiveBudgets.maxConsecutiveInvalidCalls) {
              return {
                blocked: makeBlocked(
                  'invalid_arguments_limit',
                  `Limite de argumentos inválidos consecutivos atingido (${consecutiveInvalidCalls}) em "${tc.name}".`,
                  { lastError: result.error }
                )
              };
            }
          } else {
            consecutiveInvalidCalls = 0;
          }

          appendToolOutput(tc.callId, result, responsesOutputs);
        }

        onCheckpoint?.(buildCheckpoint(remainingAfterBatch));
      }

      if (protocol === 'responses' && responsesOutputs.length > 0) {
        if (currentPrevResponseId) {
          workingItems.length = 0;
          workingItems.push(...responsesOutputs);
        } else {
          workingItems.push(...responsesOutputs);
        }
      }
      return { blocked: null };
    };

    // If resuming from a waiting_approval or paused checkpoint, apply preApprovedResult and drain remainingToolCalls first
    if (resumeState) {
      const resumeResponses = [];
      if (resumeState.preApprovedResult && resumeState.pendingApprovalCall) {
        const approvedEnv = resumeState.preApprovedResult;
        const approvedTc = resumeState.pendingApprovalCall;
        // The call was counted before suspension. Confirmation completes that same call.
        if (approvedEnv.status === 'completed') {
          completedToolCalls++;
          const entry = this.registry.get(approvedTc.name);
          if (entry?.sideEffects) hasSideEffects = true;
        }
        if (toolExecutions.at(-1)?.callId === approvedEnv.callId) toolExecutions.pop();
        toolExecutions.push({
          step: steps || 1,
          callId: approvedEnv.callId,
          toolName: approvedEnv.toolName,
          args: approvedTc.valid && isPlainObject(approvedTc.arguments) ? approvedTc.arguments : null,
          status: approvedEnv.status,
          error: approvedEnv.error,
          artifactRefs: approvedEnv.artifactRefs,
          durationMs: approvedEnv.durationMs,
          truncated: approvedEnv.truncated
        });
        appendToolOutput(approvedTc.callId, approvedEnv, resumeResponses);
        if (protocol === 'responses' && resumeResponses.length > 0) {
          if (currentPrevResponseId) {
            workingItems.length = 0;
            workingItems.push(...resumeResponses);
          } else {
            workingItems.push(...resumeResponses);
          }
        }
      }
      if (Array.isArray(resumeState.remainingToolCalls) && resumeState.remainingToolCalls.length > 0) {
        const drained = await runToolBatch(resumeState.remainingToolCalls, steps || 1);
        if (drained.blocked) return drained.blocked;
      }
    }

    const startStep = steps + 1;
    for (let step = startStep; step <= effectiveBudgets.maxSteps; step++) {
      if (signal?.aborted) {
        throw new Error('Cancelled by user');
      }
      if (typeof isPaused === 'function' && isPaused()) {
        const cp = buildCheckpoint([]);
        onCheckpoint?.(cp);
        return makeBlocked(
          'paused',
          'Execução pausada pelo operador na fronteira de passo; histórico e contexto preservados.',
          { checkpoint: cp, preservedContext: true, preservedUserPrompt }
        );
      }

      if (typeof drainGuidance === 'function') {
        const queued = drainGuidance();
        if (Array.isArray(queued) && queued.length > 0) {
          const texts = queued.map(g => (typeof g === 'string' ? g.trim() : '')).filter(Boolean);
          if (texts.length > 0) {
            const combined = texts.join('\n');
            workingItems.push({
              role: 'user',
              content: `[Orientação do operador na fronteira de passo]\n${combined}`
            });
            onEvent?.('run.guidance.applied', {
              step,
              count: texts.length,
              preview: combined.slice(0, 240)
            });
          }
        }
      }

      if (Date.now() - startedAt >= effectiveBudgets.maxDurationMs) {
        return makeBlocked(
          'budget_time_exceeded',
          `Tempo máximo do ciclo atingido (${effectiveBudgets.maxDurationMs} ms).`
        );
      }

      const usedTokens = observedTotalTokens(normalizedUsage);
      if (effectiveBudgets.maxTokens !== null && usedTokens !== null && usedTokens >= effectiveBudgets.maxTokens) {
        return makeBlocked(
          'budget_tokens_exceeded',
          `Orçamento de tokens observados atingido (${usedTokens} / ${effectiveBudgets.maxTokens}).`
        );
      }

      if (typeof budgets.quotaCheck === 'function') {
        const quotaDecision = await budgets.quotaCheck({ steps, toolCallsCount, normalizedUsage });
        if (quotaDecision && quotaDecision.allowed === false) {
          return makeBlocked(
            'budget_quota_exceeded',
            quotaDecision.reason || 'Cota/orçamento observado atingido.'
          );
        }
      }

      if (workingItems.length > PROVIDER_LIMITS.maxMessages) {
        const pruned = pruneWorkingContextPreservingPairs(workingItems, protocol, PROVIDER_LIMITS.maxMessages);
        if (pruned.prunedCount > 0 && pruned.items.length <= PROVIDER_LIMITS.maxMessages) {
          workingItems.length = 0;
          workingItems.push(...pruned.items);
        } else {
          return makeBlocked(
            'budget_context_exceeded',
            `Limite de mensagens por requisição (${PROVIDER_LIMITS.maxMessages}) excedido durante o ciclo.`
          );
        }
      }

      // Re-evaluate effective V08.1 policy before every model call
      const currentExecution = readExecution();
      const currentRevision = readPolicyRevision();
      if (step > 1 && currentExecution?.mode && currentExecution.mode !== initialMode) {
        return makeBlocked(
          'strategy_changed',
          `Estratégia alterada de "${initialMode}" para "${currentExecution.mode}" na fronteira de passo; execução pausada preservando contexto e prompt do usuário.`,
          {
            previousMode: initialMode,
            currentMode: currentExecution.mode,
            currentPermission: currentExecution.permission,
            policyRevision: currentRevision,
            preservedContext: true,
            preservedUserPrompt
          }
        );
      }
      let providerTools = undefined;
      let toolChoice = undefined;

      const closingWithEvidence = step === effectiveBudgets.maxSteps && Boolean(observedVision);
      if (!modelExplicitlyNoTools && !closingWithEvidence) {
        const adapted = this.registry.toProviderTools(protocol, currentExecution, {
          allowAsk,
          parentCeiling,
          isolated
        });
        lastToolCatalogSent = adapted.eligible.map(t => ({
          name: t.name,
          category: t.category,
          source: t.source,
          policyDecision: t.policyDecision
        }));
        lastToolCatalogExcluded = adapted.excluded;
        if (adapted.tools.length > 0) {
          providerTools = adapted.tools;
          toolChoice = 'auto';
        }
      } else {
        lastToolCatalogSent = [];
        lastToolCatalogExcluded = this.registry.list().map(t => ({
          name: t.name,
          category: t.category,
          source: t.source,
          decision: 'excluded',
          reasonCode: closingWithEvidence ? 'final_synthesis_only' : POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED,
          reason: closingWithEvidence ? 'Fechamento textual no último passo do orçamento' : `Model ${model} does not support tool calling`
        }));
      }

      steps = step;
      const toolSchemaChars = providerTools ? JSON.stringify(providerTools).length : 0;
      const toolSchemaEstimatedTokens = Math.ceil(toolSchemaChars / 4);
      const requestStreams = !closingWithEvidence && Boolean(stream || onDelta || onToolCallDelta);
      onEvent?.('model.request', {
        step,
        model,
        protocol,
        stream: requestStreams,
        toolsSent: providerTools?.length ?? 0,
        toolSchemaEstimatedTokens,
        workingMessagesCount: workingItems.length,
        mode: currentExecution?.mode ?? null,
        permission: currentExecution?.permission ?? null,
        policyRevision: currentRevision
      });
      const providerItems = closingWithEvidence
        ? [...workingItems, { role: 'system', content: 'Último passo permitido: sintetize somente os resultados já observados em texto, sem ferramentas. Indique explicitamente o que está comprovado e o que ainda falta. Não declare a tarefa completa só porque houve uma captura.' }]
        : workingItems;
      let turn;
      try {
        turn = await this.gateway.completeTurn({
          model,
          messages: protocol === 'chat_completions' ? providerItems : undefined,
          input: protocol === 'responses' ? providerItems : undefined,
          tools: providerTools,
          toolChoice,
          effort,
          protocol,
          previousResponseId: protocol === 'responses' ? currentPrevResponseId : null,
          stream: requestStreams,
          onDelta: closingWithEvidence ? null : wrappedOnDelta,
          onToolCallDelta: closingWithEvidence ? null : onToolCallDelta,
          signal,
          fallback: closingWithEvidence ? null : fallback,
          hasSideEffects,
          allowPaidFallback: closingWithEvidence ? false : allowPaidFallback,
          maxRetries: closingWithEvidence ? 0 : maxRetries,
          ...(closingWithEvidence ? { timeoutMs: Math.max(1, Math.min(10000, effectiveBudgets.maxDurationMs - (Date.now() - startedAt))) } : {})
        });
      } catch (err) {
        if (signal?.aborted || err?.code === ERROR_CODES.CANCELLED) {
          throw new Error('Cancelled by user');
        }
        if (closingWithEvidence) return finishAtStepLimit();
        if (err instanceof ProviderError && err.code === ERROR_CODES.PROVIDER_UNSUPPORTED) {
          return makeBlocked(
            POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED,
            err.message,
            { providerError: { code: err.code, status: err.status, protocol: err.protocol } }
          );
        }
        throw err;
      }

      if (signal?.aborted) {
        throw new Error('Cancelled by user');
      }

      lastModel = turn.model || lastModel;
      responseId = turn.responseId ?? responseId;
      if (protocol === 'responses' && turn.responseId) {
        currentPrevResponseId = turn.responseId;
      }
      if (turn.streamed) streamed = true;
      if (firstTokenMs === null && typeof turn.ttftMs === 'number') {
        firstTokenMs = turn.ttftMs;
      }
      lastUsage = turn.usage ?? lastUsage;
      normalizedUsage = accumulateNormalizedUsage(normalizedUsage, turn.normalizedUsage);

      const roundPayload = {
        step,
        model: turn.model,
        effort: effort || null,
        finishReason: turn.finishReason,
        latencyMs: turn.latencyMs,
        ttftMs: turn.ttftMs,
        thinkingMs: typeof turn.thinkingMs === 'number' ? turn.thinkingMs : null,
        reasoningTokens: typeof turn.reasoningTokens === 'number' ? turn.reasoningTokens : null,
        streamed: Boolean(turn.streamed),
        toolCallsRequested: turn.toolCalls.length,
        invalidToolCalls: turn.invalidToolCalls,
        toolsExposed: providerTools?.length ?? 0,
        toolSchemaEstimatedTokens,
        usage: turn.normalizedUsage
      };
      rounds.push(roundPayload);

      onEvent?.('model.completed', roundPayload);
      onEvent?.('model.round', roundPayload);

      // Close within the existing budget. Do not dispatch any tool proposed by a provider on this step.
      if (closingWithEvidence) {
        return finishAtStepLimit(turn.toolCalls.length === 0 ? turn.text : '');
      }

      // Final textual turn (no structured tool_calls). NEVER execute code embedded in free text.
      if (!Array.isArray(turn.toolCalls) || turn.toolCalls.length === 0) {
        return completed(turn.text, turn.finishReason);
      }

      // Append assistant tool call turn to working conversation
      const clampRawArgs = raw => {
        const s = typeof raw === 'string' ? raw : '';
        return Buffer.byteLength(s, 'utf8') <= PROVIDER_LIMITS.maxToolCallArgsBytes
          ? s
          : s.slice(0, Math.floor(PROVIDER_LIMITS.maxToolCallArgsBytes / 2));
      };
      if (protocol === 'chat_completions') {
        workingItems.push({
          role: 'assistant',
          content: turn.content,
          tool_calls: turn.toolCalls.map(tc => ({
            id: tc.callId,
            type: 'function',
            function: {
              name: TOOL_NAME_RE.test(tc.name) ? tc.name : 'invalid_tool_name',
              arguments: clampRawArgs(tc.rawArguments)
            }
          }))
        });
      } else if (!currentPrevResponseId) {
        for (const tc of turn.toolCalls) {
          workingItems.push({
            type: 'function_call',
            call_id: tc.callId,
            name: TOOL_NAME_RE.test(tc.name) ? tc.name : 'invalid_tool_name',
            arguments: clampRawArgs(tc.rawArguments)
          });
        }
      }

      // Execute tool calls: independent safe reads in bounded parallel (default 4), writes/exec/unknown serialized
      const batchRes = await runToolBatch(turn.toolCalls, step);
      if (batchRes.blocked) {
        return batchRes.blocked;
      }
      if (step === effectiveBudgets.maxSteps) {
        onCheckpoint?.(buildCheckpoint([]));
      }
    }

    return finishAtStepLimit();
  }
}
