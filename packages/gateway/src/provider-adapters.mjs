import { normalizeUsage } from './optimization.mjs';

export const SAFE_MODEL_RE = /^[A-Za-z0-9_@./:+-]{1,160}$/;
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const ALLOWED_EFFORT = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking']);
export const CAPABILITY_SOURCES = new Set(['advertised', 'tested', 'failed', 'unknown']);
export const FINISH_REASONS = Object.freeze(['stop', 'tool_calls', 'length', 'content_filter', 'error', 'unknown']);

export const PROVIDER_LIMITS = Object.freeze({
  maxMessages: 60,
  maxMessageChars: 20000,
  maxToolResultChars: 50000,
  maxResponseTextChars: 20000,
  maxImageUrlChars: 6000000,
  maxImagePartsPerMessage: 5,
  maxTools: 64,
  maxToolNameLength: 64,
  maxToolDescriptionChars: 2048,
  maxToolSchemaBytes: 32768,
  maxTotalToolsBytes: 262144,
  maxToolCallsPerTurn: 32,
  maxToolCallArgsBytes: 65536,
  defaultTimeoutMs: 45000,
  defaultStreamTimeoutMs: 90000
});

export const ERROR_CODES = Object.freeze({
  PROVIDER_UNSUPPORTED: 'provider_unsupported',
  PROTOCOL_ERROR: 'protocol_error',
  INVALID_TOOL_ARGUMENTS: 'invalid_tool_arguments',
  INVALID_SCHEMA: 'invalid_schema',
  TIMEOUT: 'timeout',
  HTTP_ERROR: 'http_error',
  STREAM_INCOMPLETE: 'stream_incomplete',
  FALLBACK_BLOCKED: 'fallback_blocked',
  CANCELLED: 'cancelled'
});

export class ProviderError extends Error {
  constructor(code, message, { status = null, retryable = false, protocol = null, model = null, details = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.retryable = Boolean(retryable);
    this.protocol = protocol;
    this.model = model;
    this.details = details;
  }
}

export function normalizeFinishReason(raw, hasToolCalls = false) {
  if (raw === 'tool_calls' || raw === 'function_call' || raw === 'tool_use') return 'tool_calls';
  if (raw === 'length' || raw === 'max_tokens' || raw === 'incomplete') return 'length';
  if (raw === 'content_filter') return 'content_filter';
  if (raw === 'error' || raw === 'failed') return 'error';
  if (hasToolCalls) return 'tool_calls';
  if (raw === 'stop' || raw === 'completed' || raw === 'end_turn') return 'stop';
  return 'unknown';
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseToolCallArguments(rawArguments, maxBytes = PROVIDER_LIMITS.maxToolCallArgsBytes) {
  if (typeof rawArguments !== 'string') {
    return { valid: false, arguments: null, parseError: 'Tool call arguments must be a JSON string' };
  }
  const bytes = Buffer.byteLength(rawArguments, 'utf8');
  if (bytes === 0) {
    return { valid: false, arguments: null, parseError: 'Tool call arguments are empty' };
  }
  if (bytes > maxBytes) {
    return { valid: false, arguments: null, parseError: `Tool call arguments exceed ${maxBytes} bytes` };
  }
  try {
    const parsed = JSON.parse(rawArguments);
    if (!isPlainObject(parsed)) {
      return { valid: false, arguments: null, parseError: 'Tool call arguments must decode to a JSON object' };
    }
    return { valid: true, arguments: parsed, parseError: null };
  } catch (err) {
    return { valid: false, arguments: null, parseError: `Invalid tool call JSON: ${err?.message || err}` };
  }
}

export function validateToolDefinitions(tools, limits = PROVIDER_LIMITS) {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools)) {
    throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, 'Tools must be an array');
  }
  if (tools.length > limits.maxTools) {
    throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Tool count exceeds limit (${limits.maxTools})`);
  }
  const seen = new Set();
  const normalized = [];
  let totalBytes = 0;

  for (const raw of tools) {
    if (!isPlainObject(raw)) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, 'Each tool definition must be an object');
    }
    const fn = raw.type === 'function' && isPlainObject(raw.function) ? raw.function : raw;
    const name = fn.name;
    const description = fn.description ?? '';
    const parameters = fn.parameters ?? fn.inputSchema ?? { type: 'object', properties: {} };

    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name) || name.length > limits.maxToolNameLength) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Invalid tool name: ${String(name)}`);
    }
    if (seen.has(name)) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Duplicate tool name: ${name}`);
    }
    seen.add(name);

    if (typeof description !== 'string' || description.length > limits.maxToolDescriptionChars) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Invalid tool description for ${name}`);
    }
    if (!isPlainObject(parameters)) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Tool schema for ${name} must be an object`);
    }
    if (parameters.type !== undefined && parameters.type !== 'object') {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Tool schema root type for ${name} must be "object"`);
    }

    let serialized;
    try {
      serialized = JSON.stringify(parameters);
    } catch {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Tool schema for ${name} is not JSON-serializable`);
    }
    const schemaBytes = Buffer.byteLength(serialized, 'utf8');
    if (schemaBytes > limits.maxToolSchemaBytes) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Tool schema for ${name} exceeds ${limits.maxToolSchemaBytes} bytes`);
    }
    totalBytes += schemaBytes + Buffer.byteLength(name, 'utf8') + Buffer.byteLength(description, 'utf8');
    if (totalBytes > limits.maxTotalToolsBytes) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `Combined tool schemas exceed ${limits.maxTotalToolsBytes} bytes`);
    }

    normalized.push({
      name,
      description,
      parameters: JSON.parse(serialized)
    });
  }
  return normalized;
}

export function validateToolChoice(toolChoice, normalizedTools) {
  if (toolChoice === undefined || toolChoice === null) return undefined;
  if (!normalizedTools.length) {
    throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, 'tool_choice cannot be set when no tools are provided');
  }
  if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') {
    return toolChoice;
  }
  if (isPlainObject(toolChoice) && toolChoice.type === 'function') {
    const fnName = toolChoice.function?.name ?? toolChoice.name;
    if (typeof fnName !== 'string' || !normalizedTools.some(t => t.name === fnName)) {
      throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, `tool_choice references unknown tool: ${String(fnName)}`);
    }
    return { type: 'function', function: { name: fnName } };
  }
  throw new ProviderError(ERROR_CODES.INVALID_SCHEMA, 'Unsupported tool_choice value');
}

function isValidUserContent(content, limits) {
  if (typeof content === 'string') return content.length <= limits.maxMessageChars;
  if (!Array.isArray(content) || !content.length || content.length > limits.maxImagePartsPerMessage) return false;
  return content.every(part => {
    if (!isPlainObject(part)) return false;
    if (part.type === 'text') return typeof part.text === 'string' && part.text.length <= limits.maxMessageChars;
    if (part.type === 'image_url') {
      return (
        typeof part.image_url?.url === 'string' &&
        /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(part.image_url.url) &&
        part.image_url.url.length <= limits.maxImageUrlChars
      );
    }
    return false;
  });
}

export function validateChatMessages(messages, limits = PROVIDER_LIMITS) {
  if (!Array.isArray(messages) || !messages.length || messages.length > limits.maxMessages) {
    throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message history');
  }
  const hasMultimodal = messages.some(m => Array.isArray(m?.content));
  for (const m of messages) {
    if (!isPlainObject(m)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message history');
    }
    // Never mix Responses items into Chat Completions messages
    if (m.type === 'function_call' || m.type === 'function_call_output') {
      throw new ProviderError(
        ERROR_CODES.PROTOCOL_ERROR,
        'Cannot mix Responses API items (function_call/function_call_output) into Chat Completions messages',
        { protocol: 'chat_completions' }
      );
    }
    if (!['system', 'user', 'assistant', 'tool'].includes(m.role)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message history');
    }
    if (m.role === 'system') {
      if (typeof m.content !== 'string' || m.content.length > limits.maxMessageChars) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message history');
      }
      continue;
    }
    if (m.role === 'user') {
      if (!isValidUserContent(m.content, limits)) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message history');
      }
      continue;
    }
    if (m.role === 'assistant') {
      const hasCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      if (m.content === null || m.content === undefined) {
        if (!hasCalls) {
          throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Assistant message with null content requires tool_calls');
        }
      } else if (typeof m.content !== 'string' || m.content.length > limits.maxMessageChars) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message history');
      }
      if (hasCalls) {
        if (m.tool_calls.length > limits.maxToolCallsPerTurn) {
          throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Assistant tool_calls exceed per-turn limit');
        }
        for (const tc of m.tool_calls) {
          if (
            !isPlainObject(tc) ||
            typeof tc.id !== 'string' ||
            !tc.id.trim() ||
            tc.type !== 'function' ||
            !isPlainObject(tc.function) ||
            typeof tc.function.name !== 'string' ||
            !TOOL_NAME_RE.test(tc.function.name) ||
            typeof tc.function.arguments !== 'string' ||
            Buffer.byteLength(tc.function.arguments, 'utf8') > limits.maxToolCallArgsBytes
          ) {
            throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid assistant tool_calls entry');
          }
        }
      }
      continue;
    }
    if (m.role === 'tool') {
      if (
        typeof m.tool_call_id !== 'string' ||
        !m.tool_call_id.trim() ||
        typeof m.content !== 'string' ||
        m.content.length > limits.maxToolResultChars
      ) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid tool message: tool_call_id and bounded string content required');
      }
    }
  }
  return { hasMultimodal };
}

export function validateResponsesInput(input, { previousResponseId = null } = {}, limits = PROVIDER_LIMITS) {
  if (!Array.isArray(input) || !input.length || input.length > limits.maxMessages) {
    throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid Responses input array', { protocol: 'responses' });
  }
  const declaredCallIds = new Set();
  let hasMultimodal = false;

  for (const item of input) {
    if (!isPlainObject(item)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid Responses input item', { protocol: 'responses' });
    }
    // Never mix Chat Completions tool format into Responses input
    if (item.role === 'tool' || Array.isArray(item.tool_calls)) {
      throw new ProviderError(
        ERROR_CODES.PROTOCOL_ERROR,
        'Cannot mix Chat Completions tool messages/tool_calls into Responses API input',
        { protocol: 'responses' }
      );
    }
    if (item.type === 'function_call') {
      if (
        typeof item.call_id !== 'string' ||
        !item.call_id.trim() ||
        typeof item.name !== 'string' ||
        !TOOL_NAME_RE.test(item.name) ||
        typeof item.arguments !== 'string' ||
        Buffer.byteLength(item.arguments, 'utf8') > limits.maxToolCallArgsBytes
      ) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid Responses function_call item', { protocol: 'responses' });
      }
      declaredCallIds.add(item.call_id);
      continue;
    }
    if (item.type === 'function_call_output') {
      if (
        typeof item.call_id !== 'string' ||
        !item.call_id.trim() ||
        typeof item.output !== 'string' ||
        item.output.length > limits.maxToolResultChars
      ) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid Responses function_call_output item', { protocol: 'responses' });
      }
      if (!previousResponseId && !declaredCallIds.has(item.call_id)) {
        throw new ProviderError(
          ERROR_CODES.PROTOCOL_ERROR,
          `Responses function_call_output requires continuity via previousResponseId or matching function_call (${item.call_id})`,
          { protocol: 'responses' }
        );
      }
      continue;
    }
    if (['system', 'developer', 'user', 'assistant'].includes(item.role)) {
      if (item.role === 'user' && Array.isArray(item.content)) {
        hasMultimodal = true;
        if (item.content.length > limits.maxImagePartsPerMessage) {
          throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Too many multimodal parts in Responses input', { protocol: 'responses' });
        }
      } else if (typeof item.content !== 'string' || item.content.length > limits.maxMessageChars) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid message content in Responses input', { protocol: 'responses' });
      }
      continue;
    }
    throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Unsupported Responses input item', { protocol: 'responses' });
  }
  return { hasMultimodal };
}

function advertisedEffortLevels(liveEntry) {
  if (liveEntry?.capabilities?.reasoning !== true) return [];
  if (Array.isArray(liveEntry?.capabilities?.thinkingLevels)) {
    return [...new Set(liveEntry.capabilities.thinkingLevels.filter(x => ALLOWED_EFFORT.has(x)))];
  }
  return liveEntry?.capabilities?.thinkingFormat === 'openai' ? ['low', 'medium', 'high'] : [];
}

/**
 * Derives P01 per-model capability matrix with explicit provenance:
 * advertised | tested | failed | unknown.
 * Textual WORKS/smoke status NEVER marks a model as tool-ready.
 */
export function deriveModelCapabilities({ id, catalogEntry = null, liveEntry = null, observations = null } = {}) {
  const supportedParams = Array.isArray(liveEntry?.supported_parameters) ? liveEntry.supported_parameters : [];
  const caps = isPlainObject(liveEntry?.capabilities) ? liveEntry.capabilities : {};

  // Text: catalog WORKS/APPROVED represents prior textual smoke/audit, NOT tool readiness
  let text = { supported: null, source: 'unknown' };
  if (catalogEntry && ['WORKS', 'APPROVED'].includes(catalogEntry.auditStatus)) {
    text = { supported: true, source: 'tested' };
  } else if (liveEntry) {
    text = { supported: true, source: 'advertised' };
  }

  // Vision
  let vision = { supported: null, source: 'unknown' };
  if (typeof caps.vision === 'boolean') {
    vision = { supported: caps.vision, source: 'advertised' };
  }

  // Tools: NEVER derived from catalogEntry.auditStatus === 'WORKS'
  let tools = { supported: null, source: 'unknown' };
  if (typeof caps.tools === 'boolean') {
    tools = { supported: caps.tools, source: 'advertised' };
  } else if (supportedParams.includes('tools')) {
    tools = { supported: true, source: 'advertised' };
  }

  // Multi-call (parallel tool calls)
  let multiCall = { supported: null, source: 'unknown' };
  if (typeof caps.parallelToolCalls === 'boolean') {
    multiCall = { supported: caps.parallelToolCalls, source: 'advertised' };
  } else if (typeof caps.multiCall === 'boolean') {
    multiCall = { supported: caps.multiCall, source: 'advertised' };
  } else if (supportedParams.includes('parallel_tool_calls')) {
    multiCall = { supported: true, source: 'advertised' };
  }

  // Streaming
  let streaming = { supported: null, source: 'unknown' };
  if (typeof caps.streaming === 'boolean') {
    streaming = { supported: caps.streaming, source: 'advertised' };
  } else if (caps.streamUsage === true || supportedParams.includes('stream_options') || liveEntry) {
    streaming = { supported: true, source: 'advertised' };
  }

  // Effort / reasoning
  const verifiedLevels = Array.isArray(catalogEntry?.effortLevelsVerified)
    ? catalogEntry.effortLevelsVerified.filter(x => ALLOWED_EFFORT.has(x))
    : [];
  const liveLevels = advertisedEffortLevels(liveEntry);
  const effortFormat = caps.thinkingFormat ?? catalogEntry?.thinkingFormat ?? null;
  let effort;
  if (verifiedLevels.length) {
    effort = { supported: true, levels: verifiedLevels, format: effortFormat, source: 'tested' };
  } else if (liveLevels.length) {
    effort = { supported: true, levels: liveLevels, format: effortFormat, source: 'advertised' };
  } else if (caps.reasoning === false) {
    effort = { supported: false, levels: [], format: effortFormat, source: 'advertised' };
  } else {
    effort = { supported: null, levels: [], format: effortFormat, source: 'unknown' };
  }

  // Continuation protocol (Chat Completions vs Responses)
  let continuation = { supported: null, protocol: 'unknown', source: 'unknown' };
  if (caps.responses === true || caps.responsesApi === true) {
    continuation = {
      supported: true,
      protocol: caps.chatCompletions === false ? 'responses' : 'both',
      source: 'advertised'
    };
  } else if (caps.responses === false) {
    continuation = { supported: true, protocol: 'chat_completions', source: 'advertised' };
  } else if (liveEntry) {
    continuation = { supported: true, protocol: 'chat_completions', source: 'advertised' };
  }

  const matrix = {
    modelId: id || liveEntry?.id || catalogEntry?.id || null,
    text,
    vision,
    tools,
    multiCall,
    streaming,
    effort,
    continuation
  };

  if (isPlainObject(observations)) {
    for (const key of ['text', 'vision', 'tools', 'multiCall', 'streaming', 'effort', 'continuation']) {
      if (isPlainObject(observations[key])) {
        matrix[key] = { ...matrix[key], ...observations[key] };
      }
    }
  }
  return matrix;
}

export class ModelCapabilityMatrix {
  constructor() {
    this.entries = new Map();
    this.observations = new Map();
  }

  upsertDerived(modelId, { catalogEntry = null, liveEntry = null } = {}) {
    const obs = this.observations.get(modelId) || null;
    const derived = deriveModelCapabilities({ id: modelId, catalogEntry, liveEntry, observations: obs });
    this.entries.set(modelId, derived);
    return structuredClone(derived);
  }

  recordObservation(modelId, capability, { supported, source = 'tested', protocol = undefined, levels = undefined, note = null } = {}) {
    if (!SAFE_MODEL_RE.test(modelId)) throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid model id');
    if (!['text', 'vision', 'tools', 'multiCall', 'streaming', 'effort', 'continuation'].includes(capability)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, `Unknown capability: ${capability}`);
    }
    if (!CAPABILITY_SOURCES.has(source)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, `Invalid capability source: ${source}`);
    }
    const currentObs = this.observations.get(modelId) || {};
    const nextPatch = {
      supported: typeof supported === 'boolean' ? supported : null,
      source,
      ...(protocol !== undefined ? { protocol } : {}),
      ...(Array.isArray(levels) ? { levels: [...levels] } : {}),
      ...(note ? { note: String(note).slice(0, 200) } : {})
    };
    currentObs[capability] = nextPatch;
    this.observations.set(modelId, currentObs);

    const existing = this.entries.get(modelId) || deriveModelCapabilities({ id: modelId });
    existing[capability] = { ...existing[capability], ...nextPatch };
    this.entries.set(modelId, existing);
    return structuredClone(existing);
  }

  get(modelId) {
    const entry = this.entries.get(modelId);
    return entry ? structuredClone(entry) : deriveModelCapabilities({ id: modelId });
  }

  isToolReady(modelId) {
    const entry = this.get(modelId);
    const t = entry.tools;
    return {
      supported: t.supported,
      source: t.source,
      ready: t.supported === true && (t.source === 'tested' || t.source === 'advertised'),
      verified: t.supported === true && t.source === 'tested'
    };
  }

  snapshot() {
    const out = {};
    for (const [id, value] of this.entries) out[id] = structuredClone(value);
    return out;
  }
}

function mergeUsage(previous, incoming) {
  if (!isPlainObject(incoming)) return previous;
  const merged = { ...(previous || {}), ...incoming };
  for (const key of ['prompt_tokens_details', 'input_tokens_details', 'output_tokens_details']) {
    if (isPlainObject(incoming[key])) {
      merged[key] = { ...(previous?.[key] || {}), ...incoming[key] };
    }
  }
  return merged;
}

function buildCombinedSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    isTimeout: () => timeout.aborted && !signal?.aborted,
    isCancelled: () => Boolean(signal?.aborted)
  };
}

function classifyFetchFailure(err, { isTimeout, isCancelled, protocol, model }) {
  if (err instanceof ProviderError) return err;
  if (isCancelled()) {
    return new ProviderError(ERROR_CODES.CANCELLED, 'Request cancelled', { retryable: false, protocol, model });
  }
  if (isTimeout() || err?.name === 'TimeoutError') {
    return new ProviderError(ERROR_CODES.TIMEOUT, 'Provider request timed out', { retryable: true, protocol, model });
  }
  return new ProviderError(ERROR_CODES.HTTP_ERROR, String(err?.message || err), { retryable: true, protocol, model });
}

export class ChatCompletionsAdapter {
  constructor({ baseUrl, fetchImpl = globalThis.fetch, limits = PROVIDER_LIMITS, onHttpError = null } = {}) {
    this.protocol = 'chat_completions';
    this.baseUrl = baseUrl;
    this.fetch = fetchImpl;
    this.limits = { ...PROVIDER_LIMITS, ...limits };
    this.onHttpError = onHttpError;
  }

  buildRequest({ model, messages, tools, toolChoice, effort, stream = false, streamUsage = false, routeCapabilities = null }) {
    if (!SAFE_MODEL_RE.test(model)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid model request', { protocol: this.protocol, model });
    }
    const { hasMultimodal } = validateChatMessages(messages, this.limits);
    const normalizedTools = validateToolDefinitions(tools, this.limits);
    const normalizedChoice = validateToolChoice(toolChoice, normalizedTools);

    if (normalizedTools.length > 0 && routeCapabilities?.tools?.supported === false) {
      throw new ProviderError(
        ERROR_CODES.PROVIDER_UNSUPPORTED,
        `Selected route ${model} does not support tool calling`,
        { protocol: this.protocol, model, details: { source: routeCapabilities.tools.source } }
      );
    }

    const body = {
      model,
      messages,
      stream: Boolean(stream)
    };
    if (normalizedTools.length > 0) {
      body.tools = normalizedTools.map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters }
      }));
      if (normalizedChoice !== undefined) body.tool_choice = normalizedChoice;
    }
    if (effort !== undefined) {
      if (!ALLOWED_EFFORT.has(effort)) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid thinking effort', { protocol: this.protocol, model });
      }
      body.reasoning_effort = effort;
    }
    if (body.stream && streamUsage) {
      body.stream_options = { include_usage: true };
    }
    return { body, hasMultimodal, normalizedTools };
  }

  finalizeToolCalls(rawCalls) {
    if (rawCalls.length > this.limits.maxToolCallsPerTurn) {
      throw new ProviderError(
        ERROR_CODES.PROTOCOL_ERROR,
        `Model emitted ${rawCalls.length} tool calls, exceeding limit (${this.limits.maxToolCallsPerTurn})`,
        { protocol: this.protocol }
      );
    }
    const toolCalls = [];
    let invalidToolCalls = 0;
    for (let i = 0; i < rawCalls.length; i++) {
      const item = rawCalls[i];
      const name = typeof item.name === 'string' ? item.name : '';
      const rawArguments = typeof item.rawArguments === 'string' ? item.rawArguments : '';
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `call_${item.choiceIndex ?? 0}_${item.index ?? i}`;
      let parsed = parseToolCallArguments(rawArguments, this.limits.maxToolCallArgsBytes);
      if (!TOOL_NAME_RE.test(name)) {
        parsed = { valid: false, arguments: null, parseError: `Invalid tool name: ${name}` };
      }
      if (!parsed.valid) invalidToolCalls++;
      toolCalls.push({
        id,
        callId: id,
        choiceIndex: item.choiceIndex ?? 0,
        index: item.index ?? i,
        name,
        rawArguments,
        arguments: parsed.arguments,
        valid: parsed.valid,
        parseError: parsed.parseError
      });
    }
    return { toolCalls, invalidToolCalls };
  }

  parseJsonResponse(payload, { requestedModel, startedAt }) {
    const choice = payload?.choices?.[0];
    const message = choice?.message;
    const rawFinish = choice?.finish_reason ?? null;
    const content = typeof message?.content === 'string' ? message.content : null;
    const rawCalls = Array.isArray(message?.tool_calls)
      ? message.tool_calls.map((tc, idx) => ({
          choiceIndex: choice?.index ?? 0,
          index: tc?.index ?? idx,
          id: tc?.id ?? null,
          name: tc?.function?.name ?? '',
          rawArguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : ''
        }))
      : [];

    const { toolCalls, invalidToolCalls } = this.finalizeToolCalls(rawCalls);
    if (content !== null && content.length > this.limits.maxResponseTextChars) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Response exceeds storage bound', {
        protocol: this.protocol,
        model: requestedModel
      });
    }
    if (content === null && toolCalls.length === 0) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Model did not return text', {
        protocol: this.protocol,
        model: requestedModel
      });
    }

    const usage = payload?.usage ?? null;
    const rawReasoningTok =
      usage?.completion_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      usage?.usageMetadata?.thoughtsTokenCount ??
      null;
    const reasoningTokens = Number.isSafeInteger(rawReasoningTok) && rawReasoningTok >= 0 ? rawReasoningTok : null;
    return {
      adapter: 'ChatCompletionsAdapter',
      protocol: this.protocol,
      model: payload?.model ?? requestedModel,
      text: content ?? '',
      content,
      toolCalls,
      invalidToolCalls,
      finishReason: normalizeFinishReason(rawFinish, toolCalls.length > 0),
      rawFinishReason: rawFinish,
      usage,
      normalizedUsage: normalizeUsage(usage),
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      thinkingMs: null,
      reasoningTokens,
      streamed: false,
      responseId: payload?.id ?? null
    };
  }

  async parseSseResponse(response, { requestedModel, startedAt, onDelta, onToolCallDelta }) {
    let pending = '';
    let text = '';
    let usage = null;
    let returnedModel = requestedModel;
    let responseId = null;
    let done = false;
    let finished = false;
    let rawFinishReason = null;
    let ttftMs = null;
    let thinkingStartedAt = null;
    let thinkingMs = null;

    // Group tool call deltas by choiceIndex + toolCall.index (and correlate id)
    const groupedCalls = new Map();
    const idToKey = new Map();

    const consumeLine = line => {
      if (!line.startsWith('data:')) return;
      const value = line.slice(5).trim();
      if (value === '[DONE]') {
        done = true;
        return;
      }
      if (!value) return;
      let payload;
      try {
        payload = JSON.parse(value);
      } catch (err) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, `Malformed SSE JSON chunk: ${err?.message || err}`, {
          protocol: this.protocol,
          model: requestedModel
        });
      }
      if (payload.error) {
        throw new ProviderError(
          ERROR_CODES.HTTP_ERROR,
          payload.error?.message ? `Upstream streaming error: ${payload.error.message}` : 'Upstream streaming error',
          { protocol: this.protocol, model: requestedModel, details: payload.error }
        );
      }
      if (payload.id) responseId = payload.id;
      if (payload.model) returnedModel = payload.model;
      if (isPlainObject(payload.usage)) usage = mergeUsage(usage, payload.usage);

      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      for (const choice of choices) {
        const choiceIndex = Number.isInteger(choice?.index) ? choice.index : 0;
        if (choiceIndex !== 0) continue; // Primary choice drives turn output

        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          finished = true;
          rawFinishReason = choice.finish_reason;
        }

        const delta = choice.delta;
        if (!isPlainObject(delta)) continue;

        const hasReasoningDelta =
          (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
          (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) ||
          (typeof delta.thinking === 'string' && delta.thinking.length > 0) ||
          (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0);
        if (hasReasoningDelta && thinkingStartedAt === null && ttftMs === null) {
          thinkingStartedAt = Date.now();
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          const now = Date.now();
          if (ttftMs === null) ttftMs = now - startedAt;
          if (thinkingStartedAt !== null && thinkingMs === null) {
            thinkingMs = Math.max(1, now - thinkingStartedAt);
          }
          text += delta.content;
          if (text.length > this.limits.maxResponseTextChars) {
            throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Response exceeds storage bound', {
              protocol: this.protocol,
              model: requestedModel
            });
          }
          onDelta?.(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (let pos = 0; pos < delta.tool_calls.length; pos++) {
            const tc = delta.tool_calls[pos];
            if (!isPlainObject(tc)) continue;
            const now = Date.now();
            if (ttftMs === null) ttftMs = now - startedAt;
            if (thinkingStartedAt !== null && thinkingMs === null) {
              thinkingMs = Math.max(1, now - thinkingStartedAt);
            }

            const tcIndex = Number.isInteger(tc.index)
              ? tc.index
              : tc.id && idToKey.has(tc.id)
                ? groupedCalls.get(idToKey.get(tc.id)).index
                : pos;
            const key = `${choiceIndex}:${tcIndex}`;
            let acc = groupedCalls.get(key);
            if (!acc) {
              acc = { choiceIndex, index: tcIndex, id: null, name: '', rawArguments: '' };
              groupedCalls.set(key, acc);
            }
            if (typeof tc.id === 'string' && tc.id.trim()) {
              acc.id = tc.id.trim();
              idToKey.set(acc.id, key);
            }
            if (typeof tc.function?.name === 'string' && tc.function.name) {
              acc.name += tc.function.name;
            }
            const argsDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : '';
            if (argsDelta) {
              acc.rawArguments += argsDelta;
              if (Buffer.byteLength(acc.rawArguments, 'utf8') > this.limits.maxToolCallArgsBytes) {
                throw new ProviderError(
                  ERROR_CODES.INVALID_TOOL_ARGUMENTS,
                  `Streamed tool call arguments exceed ${this.limits.maxToolCallArgsBytes} bytes`,
                  { protocol: this.protocol, model: requestedModel }
                );
              }
            }
            onToolCallDelta?.({
              choiceIndex,
              index: tcIndex,
              id: acc.id,
              name: acc.name,
              argumentsDelta: argsDelta
            });
          }
        }
      }
    };

    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) consumeLine(line.trimEnd());
      if (done) break;
    }
    pending += decoder.decode();
    if (pending.trim()) consumeLine(pending.trimEnd());

    if (!done && !finished) {
      throw new ProviderError(ERROR_CODES.STREAM_INCOMPLETE, 'Upstream SSE closed before completion', {
        protocol: this.protocol,
        model: requestedModel,
        retryable: true
      });
    }

    const orderedRawCalls = [...groupedCalls.values()].sort((a, b) => a.choiceIndex - b.choiceIndex || a.index - b.index);
    const { toolCalls, invalidToolCalls } = this.finalizeToolCalls(orderedRawCalls);

    if (!text && toolCalls.length === 0) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Model did not return streamed text', {
        protocol: this.protocol,
        model: requestedModel
      });
    }

    const rawReasoningTok =
      usage?.completion_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      usage?.usageMetadata?.thoughtsTokenCount ??
      null;
    const reasoningTokens = Number.isSafeInteger(rawReasoningTok) && rawReasoningTok >= 0 ? rawReasoningTok : null;
    return {
      adapter: 'ChatCompletionsAdapter',
      protocol: this.protocol,
      model: returnedModel,
      text,
      content: text.length > 0 ? text : null,
      toolCalls,
      invalidToolCalls,
      finishReason: normalizeFinishReason(rawFinishReason, toolCalls.length > 0),
      rawFinishReason,
      usage,
      normalizedUsage: normalizeUsage(usage),
      latencyMs: Date.now() - startedAt,
      ttftMs,
      thinkingMs: thinkingMs ?? (thinkingStartedAt !== null ? Math.max(1, Date.now() - thinkingStartedAt) : null),
      reasoningTokens,
      streamed: true,
      responseId
    };
  }

  async complete({
    model,
    messages,
    tools,
    toolChoice,
    effort,
    stream = false,
    onDelta,
    onToolCallDelta,
    signal,
    timeoutMs,
    streamUsage = false,
    routeCapabilities = null
  }) {
    const wantsStream = Boolean(stream || onDelta || onToolCallDelta);
    const { body } = this.buildRequest({
      model,
      messages,
      tools,
      toolChoice,
      effort,
      stream: wantsStream,
      streamUsage,
      routeCapabilities
    });

    const startedAt = Date.now();
    const effectiveTimeout = timeoutMs ?? (wantsStream ? this.limits.defaultStreamTimeoutMs : this.limits.defaultTimeoutMs);
    const combined = buildCombinedSignal(signal, effectiveTimeout);

    try {
      const response = await this.fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(wantsStream ? { accept: 'text/event-stream, application/json' } : {})
        },
        body: JSON.stringify(body),
        signal: combined.signal
      });

      if (!response.ok) {
        this.onHttpError?.(response.status);
        const retryable = response.status === 429 || response.status >= 500;
        throw new ProviderError(ERROR_CODES.HTTP_ERROR, `Noni returned HTTP ${response.status}`, {
          status: response.status,
          retryable,
          protocol: this.protocol,
          model
        });
      }

      if (wantsStream && response.headers.get('content-type')?.includes('text/event-stream')) {
        return await this.parseSseResponse(response, {
          requestedModel: model,
          startedAt,
          onDelta,
          onToolCallDelta
        });
      }

      const payload = await response.json().catch(() => ({}));
      return this.parseJsonResponse(payload, { requestedModel: model, startedAt });
    } catch (err) {
      throw classifyFetchFailure(err, {
        isTimeout: combined.isTimeout,
        isCancelled: combined.isCancelled,
        protocol: this.protocol,
        model
      });
    }
  }
}

export class ResponsesAdapter {
  constructor({ baseUrl, fetchImpl = globalThis.fetch, limits = PROVIDER_LIMITS, onHttpError = null } = {}) {
    this.protocol = 'responses';
    this.baseUrl = baseUrl;
    this.fetch = fetchImpl;
    this.limits = { ...PROVIDER_LIMITS, ...limits };
    this.onHttpError = onHttpError;
  }

  buildRequest({ model, input, tools, toolChoice, previousResponseId = null, effort, stream = false, routeCapabilities = null }) {
    if (!SAFE_MODEL_RE.test(model)) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid model request', { protocol: this.protocol, model });
    }
    if (routeCapabilities?.continuation?.protocol === 'chat_completions' || routeCapabilities?.continuation?.supported === false) {
      throw new ProviderError(
        ERROR_CODES.PROVIDER_UNSUPPORTED,
        `Selected route ${model} does not advertise Responses API support`,
        { protocol: this.protocol, model }
      );
    }
    const { hasMultimodal } = validateResponsesInput(input, { previousResponseId }, this.limits);
    const normalizedTools = validateToolDefinitions(tools, this.limits);
    const normalizedChoice = validateToolChoice(toolChoice, normalizedTools);

    if (normalizedTools.length > 0 && routeCapabilities?.tools?.supported === false) {
      throw new ProviderError(
        ERROR_CODES.PROVIDER_UNSUPPORTED,
        `Selected route ${model} does not support tool calling`,
        { protocol: this.protocol, model }
      );
    }

    const body = {
      model,
      input,
      stream: Boolean(stream)
    };
    if (previousResponseId) {
      if (typeof previousResponseId !== 'string' || !previousResponseId.trim()) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid previousResponseId', { protocol: this.protocol, model });
      }
      body.previous_response_id = previousResponseId;
    }
    if (normalizedTools.length > 0) {
      body.tools = normalizedTools.map(t => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }));
      if (normalizedChoice !== undefined) {
        body.tool_choice =
          isPlainObject(normalizedChoice) && normalizedChoice.type === 'function'
            ? { type: 'function', name: normalizedChoice.function.name }
            : normalizedChoice;
      }
    }
    if (effort !== undefined) {
      if (!ALLOWED_EFFORT.has(effort)) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Invalid thinking effort', { protocol: this.protocol, model });
      }
      body.reasoning = { effort };
    }
    return { body, hasMultimodal, normalizedTools };
  }

  finalizeFunctionCalls(rawCalls) {
    if (rawCalls.length > this.limits.maxToolCallsPerTurn) {
      throw new ProviderError(
        ERROR_CODES.PROTOCOL_ERROR,
        `Model emitted ${rawCalls.length} function calls, exceeding limit (${this.limits.maxToolCallsPerTurn})`,
        { protocol: this.protocol }
      );
    }
    const toolCalls = [];
    let invalidToolCalls = 0;
    for (let i = 0; i < rawCalls.length; i++) {
      const item = rawCalls[i];
      const callId = typeof item.callId === 'string' && item.callId.trim() ? item.callId.trim() : `resp_call_${i}`;
      const name = typeof item.name === 'string' ? item.name : '';
      const rawArguments = typeof item.rawArguments === 'string' ? item.rawArguments : '';
      let parsed = parseToolCallArguments(rawArguments, this.limits.maxToolCallArgsBytes);
      if (!TOOL_NAME_RE.test(name)) {
        parsed = { valid: false, arguments: null, parseError: `Invalid tool name: ${name}` };
      }
      if (!parsed.valid) invalidToolCalls++;
      toolCalls.push({
        id: item.itemId || callId,
        callId,
        choiceIndex: 0,
        index: item.index ?? i,
        name,
        rawArguments,
        arguments: parsed.arguments,
        valid: parsed.valid,
        parseError: parsed.parseError
      });
    }
    return { toolCalls, invalidToolCalls };
  }

  parseJsonResponse(payload, { requestedModel, startedAt }) {
    if (payload?.status === 'failed' || payload?.error) {
      throw new ProviderError(
        ERROR_CODES.HTTP_ERROR,
        payload?.error?.message || 'Responses API returned failed status',
        { protocol: this.protocol, model: requestedModel, details: payload?.error || null }
      );
    }
    const output = Array.isArray(payload?.output) ? payload.output : [];
    const textParts = [];
    const rawCalls = [];

    for (let i = 0; i < output.length; i++) {
      const item = output[i];
      if (!isPlainObject(item)) continue;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') {
            textParts.push(part.text);
          }
        }
      } else if (item.type === 'function_call') {
        rawCalls.push({
          itemId: item.id ?? null,
          callId: item.call_id ?? item.id ?? null,
          index: rawCalls.length,
          name: item.name ?? '',
          rawArguments: typeof item.arguments === 'string' ? item.arguments : ''
        });
      }
    }

    const joined = textParts.length ? textParts.join('') : typeof payload?.output_text === 'string' ? payload.output_text : null;
    const { toolCalls, invalidToolCalls } = this.finalizeFunctionCalls(rawCalls);

    if (joined !== null && joined.length > this.limits.maxResponseTextChars) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Response exceeds storage bound', {
        protocol: this.protocol,
        model: requestedModel
      });
    }
    if ((joined === null || joined === '') && toolCalls.length === 0) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Responses API did not return text or function_call', {
        protocol: this.protocol,
        model: requestedModel
      });
    }

    const rawFinish =
      payload?.status === 'incomplete'
        ? payload?.incomplete_details?.reason === 'max_output_tokens'
          ? 'length'
          : 'incomplete'
        : payload?.status ?? null;
    const usage = payload?.usage ?? null;
    const rawReasoningTok =
      usage?.output_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      null;
    const reasoningTokens = Number.isSafeInteger(rawReasoningTok) && rawReasoningTok >= 0 ? rawReasoningTok : null;
    return {
      adapter: 'ResponsesAdapter',
      protocol: this.protocol,
      model: payload?.model ?? requestedModel,
      text: joined ?? '',
      content: joined !== null && joined.length > 0 ? joined : null,
      toolCalls,
      invalidToolCalls,
      finishReason: normalizeFinishReason(rawFinish, toolCalls.length > 0),
      rawFinishReason: rawFinish,
      usage,
      normalizedUsage: normalizeUsage(usage),
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      thinkingMs: null,
      reasoningTokens,
      streamed: false,
      responseId: payload?.id ?? null
    };
  }

  async parseSseResponse(response, { requestedModel, startedAt, onDelta, onToolCallDelta }) {
    let pending = '';
    let text = '';
    let usage = null;
    let returnedModel = requestedModel;
    let responseId = null;
    let completed = false;
    let rawFinish = null;
    let ttftMs = null;

    const callsByOutputIndex = new Map();
    const callsByItemId = new Map();

    const getOrCreateCall = (outputIndex, itemId = null) => {
      if (itemId && callsByItemId.has(itemId)) return callsByItemId.get(itemId);
      const key = Number.isInteger(outputIndex) ? outputIndex : callsByOutputIndex.size;
      let acc = callsByOutputIndex.get(key);
      if (!acc) {
        acc = { index: key, itemId, callId: null, name: '', rawArguments: '' };
        callsByOutputIndex.set(key, acc);
      }
      if (itemId) {
        acc.itemId = itemId;
        callsByItemId.set(itemId, acc);
      }
      return acc;
    };

    const consumeLine = line => {
      if (!line.startsWith('data:')) return;
      const value = line.slice(5).trim();
      if (!value || value === '[DONE]') {
        if (value === '[DONE]') completed = true;
        return;
      }
      let ev;
      try {
        ev = JSON.parse(value);
      } catch (err) {
        throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, `Malformed Responses SSE JSON: ${err?.message || err}`, {
          protocol: this.protocol,
          model: requestedModel
        });
      }

      const type = ev.type;
      if (type === 'error' || type === 'response.failed') {
        throw new ProviderError(
          ERROR_CODES.HTTP_ERROR,
          ev.error?.message || ev.response?.error?.message || 'Upstream Responses streaming error',
          { protocol: this.protocol, model: requestedModel, details: ev.error || ev.response?.error || null }
        );
      }
      if (type === 'response.created' && ev.response) {
        if (ev.response.id) responseId = ev.response.id;
        if (ev.response.model) returnedModel = ev.response.model;
        return;
      }
      if (type === 'response.output_text.delta' && typeof ev.delta === 'string' && ev.delta) {
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        text += ev.delta;
        if (text.length > this.limits.maxResponseTextChars) {
          throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Response exceeds storage bound', {
            protocol: this.protocol,
            model: requestedModel
          });
        }
        onDelta?.(ev.delta);
        return;
      }
      if (type === 'response.output_item.added' && ev.item?.type === 'function_call') {
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        const acc = getOrCreateCall(ev.output_index, ev.item.id ?? null);
        if (ev.item.call_id) acc.callId = ev.item.call_id;
        if (ev.item.name) acc.name = ev.item.name;
        if (typeof ev.item.arguments === 'string' && ev.item.arguments) acc.rawArguments = ev.item.arguments;
        return;
      }
      if (type === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        const acc = getOrCreateCall(ev.output_index, ev.item_id ?? null);
        acc.rawArguments += ev.delta;
        if (Buffer.byteLength(acc.rawArguments, 'utf8') > this.limits.maxToolCallArgsBytes) {
          throw new ProviderError(ERROR_CODES.INVALID_TOOL_ARGUMENTS, 'Streamed function_call arguments exceed limit', {
            protocol: this.protocol,
            model: requestedModel
          });
        }
        onToolCallDelta?.({
          choiceIndex: 0,
          index: acc.index,
          id: acc.callId || acc.itemId,
          name: acc.name,
          argumentsDelta: ev.delta
        });
        return;
      }
      if (type === 'response.function_call_arguments.done') {
        const acc = getOrCreateCall(ev.output_index, ev.item_id ?? null);
        if (typeof ev.arguments === 'string') acc.rawArguments = ev.arguments;
        if (typeof ev.name === 'string' && ev.name) acc.name = ev.name;
        return;
      }
      if (type === 'response.completed' || type === 'response.incomplete') {
        completed = true;
        const r = ev.response || {};
        if (r.id) responseId = r.id;
        if (r.model) returnedModel = r.model;
        if (isPlainObject(r.usage)) usage = mergeUsage(usage, r.usage);
        rawFinish = type === 'response.incomplete' ? 'length' : r.status || 'completed';
      }
    };

    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) consumeLine(line.trimEnd());
    }
    pending += decoder.decode();
    if (pending.trim()) consumeLine(pending.trimEnd());

    if (!completed) {
      throw new ProviderError(ERROR_CODES.STREAM_INCOMPLETE, 'Upstream Responses SSE closed before completion', {
        protocol: this.protocol,
        model: requestedModel,
        retryable: true
      });
    }

    const ordered = [...callsByOutputIndex.values()].sort((a, b) => a.index - b.index);
    const { toolCalls, invalidToolCalls } = this.finalizeFunctionCalls(ordered);
    if (!text && toolCalls.length === 0) {
      throw new ProviderError(ERROR_CODES.PROTOCOL_ERROR, 'Responses stream returned neither text nor function_call', {
        protocol: this.protocol,
        model: requestedModel
      });
    }

    const rawReasoningTok =
      usage?.output_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      null;
    const reasoningTokens = Number.isSafeInteger(rawReasoningTok) && rawReasoningTok >= 0 ? rawReasoningTok : null;
    return {
      adapter: 'ResponsesAdapter',
      protocol: this.protocol,
      model: returnedModel,
      text,
      content: text.length > 0 ? text : null,
      toolCalls,
      invalidToolCalls,
      finishReason: normalizeFinishReason(rawFinish, toolCalls.length > 0),
      rawFinishReason: rawFinish,
      usage,
      normalizedUsage: normalizeUsage(usage),
      latencyMs: Date.now() - startedAt,
      ttftMs,
      thinkingMs: null,
      reasoningTokens,
      streamed: true,
      responseId
    };
  }

  async complete({
    model,
    input,
    tools,
    toolChoice,
    previousResponseId = null,
    effort,
    stream = false,
    onDelta,
    onToolCallDelta,
    signal,
    timeoutMs,
    routeCapabilities = null
  }) {
    const wantsStream = Boolean(stream || onDelta || onToolCallDelta);
    const { body } = this.buildRequest({
      model,
      input,
      tools,
      toolChoice,
      previousResponseId,
      effort,
      stream: wantsStream,
      routeCapabilities
    });

    const startedAt = Date.now();
    const effectiveTimeout = timeoutMs ?? (wantsStream ? this.limits.defaultStreamTimeoutMs : this.limits.defaultTimeoutMs);
    const combined = buildCombinedSignal(signal, effectiveTimeout);

    try {
      const response = await this.fetch(`${this.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(wantsStream ? { accept: 'text/event-stream, application/json' } : {})
        },
        body: JSON.stringify(body),
        signal: combined.signal
      });

      if (!response.ok) {
        this.onHttpError?.(response.status);
        if (response.status === 404 || response.status === 405) {
          throw new ProviderError(
            ERROR_CODES.PROVIDER_UNSUPPORTED,
            `Router does not support /v1/responses (HTTP ${response.status})`,
            { status: response.status, retryable: false, protocol: this.protocol, model }
          );
        }
        throw new ProviderError(ERROR_CODES.HTTP_ERROR, `Noni returned HTTP ${response.status}`, {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
          protocol: this.protocol,
          model
        });
      }

      if (wantsStream && response.headers.get('content-type')?.includes('text/event-stream')) {
        return await this.parseSseResponse(response, {
          requestedModel: model,
          startedAt,
          onDelta,
          onToolCallDelta
        });
      }

      const payload = await response.json().catch(() => ({}));
      return this.parseJsonResponse(payload, { requestedModel: model, startedAt });
    } catch (err) {
      throw classifyFetchFailure(err, {
        isTimeout: combined.isTimeout,
        isCancelled: combined.isCancelled,
        protocol: this.protocol,
        model
      });
    }
  }
}

/**
 * Guardrails for retries & fallback in P01:
 * - Never retry mutable calls after timeout.
 * - Never silently drop tools to fallback to plain chat.
 * - Never silently fallback to a paid route.
 * - Configured fallback is permitted only before side effects (or after explicit reconciliation).
 */
export async function executeWithProviderPolicy({
  invoke,
  request,
  fallback = null,
  hasSideEffects = false,
  reconciled = false,
  allowPaidFallback = false,
  maxRetries = 0
}) {
  const attempts = [];
  const allowedRetries = hasSideEffects ? 0 : Math.max(0, Math.min(2, Number(maxRetries) || 0));

  let lastError = null;
  for (let attempt = 0; attempt <= allowedRetries; attempt++) {
    try {
      const result = await invoke(request);
      return { ...result, attempts: attempt + 1, usedFallback: false };
    } catch (err) {
      lastError = err;
      attempts.push({ model: request.model, code: err?.code || 'unknown', message: String(err?.message || err) });
      // Never retry after timeout if side effects may have occurred, or if error is non-retryable/cancelled
      if (hasSideEffects || err?.code === ERROR_CODES.CANCELLED || !err?.retryable) break;
    }
  }

  // No configured fallback -> rethrow primary error (never silent fallback to plain chat)
  if (!fallback) throw lastError;

  if (lastError?.code === ERROR_CODES.CANCELLED) throw lastError;
  if (hasSideEffects && !reconciled) {
    throw new ProviderError(
      ERROR_CODES.FALLBACK_BLOCKED,
      'Fallback blocked because side effects already occurred without reconciliation',
      { model: request.model, details: { primaryError: lastError?.message, attempts } }
    );
  }
  if (fallback.paid === true && !allowPaidFallback) {
    throw new ProviderError(
      ERROR_CODES.FALLBACK_BLOCKED,
      'Silent fallback to a paid route is forbidden',
      { model: fallback.model || request.model, details: { primaryError: lastError?.message } }
    );
  }
  if (Array.isArray(request.tools) && request.tools.length > 0 && fallback.stripTools === true) {
    throw new ProviderError(
      ERROR_CODES.FALLBACK_BLOCKED,
      'Silent fallback to plain chat by stripping tools is forbidden',
      { model: fallback.model || request.model }
    );
  }

  const fallbackRequest = {
    ...request,
    model: fallback.model ?? request.model,
    protocol: fallback.protocol ?? request.protocol
  };
  const fallbackResult = await invoke(fallbackRequest);
  return { ...fallbackResult, attempts: attempts.length + 1, usedFallback: true, fallbackFrom: request.model };
}
