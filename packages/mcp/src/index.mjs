import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { basename, isAbsolute } from 'node:path';
import { readHttpReply } from './http-reply.mjs';

const SAFE_ENV = new Set(['LANG', 'LC_ALL', 'TZ', 'NO_COLOR']);
const RPC_VERSION = '2.0';

export const MCP_VERSION_2026 = '2026-07-28';
export const MCP_VERSION_2025 = '2025-11-25';
export const MCP_VERSION_LEGACY = '2025-06-18';
export const MCP_PROTOCOL_VERSIONS = Object.freeze([MCP_VERSION_2026, MCP_VERSION_2025, MCP_VERSION_LEGACY]);
export const MCP_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const MCP_TRUST_LEVELS = new Set(['untrusted', 'trusted', 'verified-readonly']);

const FORBIDDEN_SHELL_COMMANDS = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'fish', 'wsl', 'wsl.exe', 'wscript', 'cscript'
]);

const DEFAULT_ALLOWED_STDIO_BINARIES = new Set(['node', 'node.exe', 'python', 'python.exe', 'python3', 'python3.exe', 'npx', 'uvx']);

const CLIENT_INFO = Object.freeze({ name: 'Kutter', version: '0.1.0' });
const MAX_CATALOG_PAGES = 50;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_STDIO_TIMEOUT_MS = 15000;

const isLoopback = url =>
  url.hostname === 'localhost' ||
  url.hostname === '::1' ||
  url.hostname === '[::1]' ||
  (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'));

function normalizeAllowedDomains(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const raw of input) {
    if (typeof raw !== 'string') throw new Error('Invalid MCP allowedDomains entry');
    const host = raw.trim().toLowerCase();
    if (!host || host.includes('/') || host.includes(':') || host.includes('*') || host.includes(' ')) {
      throw new Error(`Invalid MCP allowed domain: ${raw}`);
    }
    out.push(host);
  }
  return [...new Set(out)];
}

function assertStdioCommandAllowed(command, { allowedExecutables = null, enforceExecutableAllowlist = false } = {}) {
  const leaf = basename(command).toLowerCase();
  if (FORBIDDEN_SHELL_COMMANDS.has(leaf)) {
    throw new Error(`MCP stdio shell executable is forbidden: ${command}`);
  }
  if (!enforceExecutableAllowlist && !Array.isArray(allowedExecutables)) {
    return;
  }
  const allowSet = new Set(
    Array.isArray(allowedExecutables) && allowedExecutables.length
      ? allowedExecutables.map(x => String(x).toLowerCase())
      : [...DEFAULT_ALLOWED_STDIO_BINARIES, process.execPath.toLowerCase()]
  );
  const fullLower = command.toLowerCase();
  if (allowSet.has(fullLower) || allowSet.has(leaf)) return;
  if (isAbsolute(command) && allowSet.has(basename(command).toLowerCase())) return;
  throw new Error(`MCP stdio executable is not allowlisted: ${command}`);
}

function freezeDescriptor(input, registryOptions = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid MCP descriptor');
  if (input.origin === 'document' || input.fromDocument === true) {
    throw new Error('Untrusted document cannot register MCP server or process');
  }
  if (typeof input.id !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(input.id)) {
    throw new Error('Invalid MCP endpoint id');
  }

  const allowedByTransport = {
    stdio: new Set(['id', 'transport', 'command', 'args', 'cwd', 'env', 'protocolVersion', 'trust', 'tasksEnabled', 'allowedExecutables', 'origin']),
    http: new Set(['id', 'transport', 'url', 'protocolVersion', 'trust', 'tasksEnabled', 'allowedDomains', 'secretRef', 'origin']),
    sse: new Set(['id', 'transport', 'url', 'allowLegacySse', 'protocolVersion', 'trust', 'allowedDomains', 'secretRef', 'origin'])
  };

  const allowed = allowedByTransport[input.transport];
  if (!allowed) throw new Error('Unsupported MCP transport');
  if (Object.keys(input).some(key => !allowed.has(key))) {
    throw new Error('Unsupported MCP descriptor property');
  }

  const protocolVersion = input.protocolVersion ?? MCP_VERSION_LEGACY;
  if (protocolVersion !== 'auto' && !MCP_PROTOCOL_VERSIONS.includes(protocolVersion)) {
    throw new Error(`Unsupported MCP protocolVersion: ${String(protocolVersion)}`);
  }
  const trust = input.trust ?? 'untrusted';
  if (!MCP_TRUST_LEVELS.has(trust)) {
    throw new Error(`Invalid MCP server trust level: ${String(trust)}`);
  }
  const tasksEnabled = input.tasksEnabled !== false;

  if (input.transport === 'stdio') {
    if (typeof input.command !== 'string' || !input.command || input.command.includes('\0')) {
      throw new Error('Invalid MCP command');
    }
    assertStdioCommandAllowed(input.command, {
      allowedExecutables: input.allowedExecutables ?? registryOptions.allowedExecutables ?? null,
      enforceExecutableAllowlist: Boolean(registryOptions.enforceExecutableAllowlist || input.allowedExecutables)
    });
    if (!Array.isArray(input.args) || input.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error('Invalid MCP args');
    }
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.includes('\0'))) {
      throw new Error('Invalid MCP cwd');
    }
    const env = {};
    for (const [key, value] of Object.entries(input.env || {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || !SAFE_ENV.has(key)) {
        throw new Error('MCP env key is not allowlisted');
      }
      env[key] = value;
    }
    return Object.freeze({
      id: input.id,
      transport: 'stdio',
      command: input.command,
      args: Object.freeze([...input.args]),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: Object.freeze(env),
      protocolVersion,
      trust,
      tasksEnabled
    });
  }

  if (input.transport === 'sse' && input.allowLegacySse !== true) {
    throw new Error('Legacy SSE MCP transport requires explicit allowLegacySse: true');
  }

  let url;
  try {
    url = new URL(input.url);
  } catch {
    throw new Error('Invalid MCP HTTP URL');
  }
  if (url.username || url.password || url.hash || url.search) {
    throw new Error('MCP HTTP must not include credentials, hash or query parameters');
  }
  const allowedDomains = normalizeAllowedDomains(input.allowedDomains ?? registryOptions.allowedDomains ?? []);
  const hostLower = url.hostname.toLowerCase();
  const isLoop = isLoopback(url);
  if (isLoop) {
    if (url.protocol !== 'http:') {
      throw new Error('MCP HTTP must use an unauthenticated loopback URL without query');
    }
  } else {
    if (url.protocol !== 'https:' || !allowedDomains.includes(hostLower)) {
      throw new Error('MCP HTTP must use an unauthenticated loopback URL or an explicitly allowlisted HTTPS domain');
    }
  }
  if (input.secretRef !== undefined && (typeof input.secretRef !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(input.secretRef))) {
    throw new Error('Invalid MCP secretRef');
  }

  return Object.freeze({
    id: input.id,
    transport: input.transport,
    url: url.href,
    ...(input.transport === 'sse' ? { allowLegacySse: true } : {}),
    protocolVersion,
    trust,
    tasksEnabled,
    allowedDomains: Object.freeze(allowedDomains),
    ...(input.secretRef ? { secretRef: input.secretRef } : {})
  });
}

function validServerInfo(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.name === 'string' &&
      value.name.trim() &&
      typeof value.version === 'string' &&
      value.version.trim()
  );
}

function buildMeta2026({ tasksEnabled = true, extraMeta = null } = {}) {
  const clientCapabilities = tasksEnabled
    ? { extensions: { [MCP_TASKS_EXTENSION]: {} } }
    : {};
  return {
    ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
    'io.modelcontextprotocol/protocolVersion': MCP_VERSION_2026,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    'io.modelcontextprotocol/clientCapabilities': clientCapabilities
  };
}

function mcpNameHeaderFor(method, params) {
  if (!params || typeof params !== 'object') return null;
  if (method === 'tools/call' || method === 'prompts/get') {
    return typeof params.name === 'string' ? params.name : null;
  }
  if (method === 'resources/read') {
    return typeof params.uri === 'string' ? params.uri : null;
  }
  if (method === 'tasks/get' || method === 'tasks/update' || method === 'tasks/cancel') {
    return typeof params.taskId === 'string' ? params.taskId : null;
  }
  return null;
}

export function normalizeMcpToolResult(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid MCP tools/call response');
  }
  if (raw.resultType === 'task' && raw.task && typeof raw.task === 'object') {
    return raw;
  }
  const items = Array.isArray(raw.content) ? raw.content : [];
  const content = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      content.push({ type: 'text', text: item.text });
    } else if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      content.push({ type: 'image', data: item.data, mimeType: item.mimeType });
    } else if (item.type === 'resource' && item.resource && typeof item.resource === 'object') {
      content.push({
        type: 'resource',
        resource: {
          uri: String(item.resource.uri || ''),
          ...(typeof item.resource.mimeType === 'string' ? { mimeType: item.resource.mimeType } : {}),
          ...(typeof item.resource.text === 'string' ? { text: item.resource.text } : {}),
          ...(typeof item.resource.blob === 'string' ? { blob: item.resource.blob } : {})
        }
      });
    } else if (item.type === 'resource_link' && typeof item.uri === 'string') {
      content.push({
        type: 'resource_link',
        uri: item.uri,
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {})
      });
    }
  }
  const normalized = {
    content,
    isError: raw.isError === true
  };
  if (raw.structuredContent !== undefined && raw.structuredContent !== null && typeof raw.structuredContent === 'object') {
    normalized.structuredContent = raw.structuredContent;
  }
  if (raw._meta && typeof raw._meta === 'object') {
    normalized._meta = raw._meta;
  }
  return normalized;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('MCP request cancelled');
      err.code = 'CANCELLED';
      return reject(err);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('MCP request cancelled');
      err.code = 'CANCELLED';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class McpRegistry {
  #endpoints;
  #sessions = new Map();
  #starting = new Map();
  #stopping = new Map();
  #startControllers = new Map();
  #epochs = new Map();
  #spawn;
  #fetch;
  #authorize;
  #getAuthHeader;
  #notificationListeners = new Set();
  #requestTimeoutMs;

  constructor({
    endpoints = [],
    authorize,
    spawn = nodeSpawn,
    fetch = globalThis.fetch,
    getAuthHeader = null,
    allowedDomains = null,
    allowedExecutables = null,
    enforceExecutableAllowlist = false,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
  } = {}) {
    if (typeof authorize !== 'function') throw new Error('MCP authorization gate is required');
    if (typeof fetch !== 'function') throw new Error('Fetch implementation required');
    const opts = { allowedDomains, allowedExecutables, enforceExecutableAllowlist };
    const frozen = endpoints.map(ep => freezeDescriptor(ep, opts));
    if (new Set(frozen.map(item => item.id)).size !== frozen.length) {
      throw new Error('Duplicate MCP endpoint id');
    }
    this.#endpoints = new Map(frozen.map(item => [item.id, item]));
    this.#authorize = authorize;
    this.#spawn = spawn;
    this.#fetch = fetch;
    this.#getAuthHeader = typeof getAuthHeader === 'function' ? getAuthHeader : null;
    this.#requestTimeoutMs = Math.max(500, Math.min(120000, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS));
  }

  descriptors() {
    return [...this.#endpoints.values()];
  }

  onNotification(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  invalidateCatalog(id, kind = 'all') {
    const session = this.#sessions.get(id);
    if (!session) return;
    if (kind === 'all' || kind === 'tools') session.catalogCache.tools = null;
    if (kind === 'all' || kind === 'resources') session.catalogCache.resources = null;
    if (kind === 'all' || kind === 'prompts') session.catalogCache.prompts = null;
  }

  #dispatchNotification(session, message) {
    if (!message || typeof message.method !== 'string') return;
    const method = message.method;
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    if (method === 'notifications/tools/list_changed') {
      session.catalogCache.tools = null;
    } else if (method === 'notifications/resources/list_changed') {
      session.catalogCache.resources = null;
    } else if (method === 'notifications/prompts/list_changed') {
      session.catalogCache.prompts = null;
    }

    if (method === 'notifications/progress' && params.progressToken !== undefined) {
      const cb = session.progressCallbacks?.get(String(params.progressToken));
      if (cb) {
        try { cb(params); } catch {}
      }
    }

    if (method === 'notifications/message') {
      for (const cb of session.logCallbacks || []) {
        try { cb(params); } catch {}
      }
    }

    for (const listener of this.#notificationListeners) {
      try {
        listener({ endpointId: session.id, protocolVersion: session.negotiatedVersion, method, params });
      } catch {}
    }
  }

  async start(id) {
    const endpoint = this.#get(id);
    if (this.#starting.has(id)) return this.#starting.get(id);
    if (this.#sessions.has(id)) return { id, status: 'running' };
    if (this.#stopping.has(id)) {
      await this.#stopping.get(id);
      return this.start(id);
    }
    const epoch = (this.#epochs.get(id) || 0) + 1;
    this.#epochs.set(id, epoch);
    const operation = (async () => {
      if ((await this.#authorize({ endpointId: id, operation: 'start' })) !== true) {
        throw new Error('MCP endpoint start denied');
      }
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      const controller = new AbortController();
      this.#startControllers.set(id, controller);
      try {
        return await this.#start(endpoint, epoch, controller);
      } finally {
        if (this.#startControllers.get(id) === controller) this.#startControllers.delete(id);
      }
    })();
    this.#starting.set(id, operation);
    try {
      return await operation;
    } finally {
      if (this.#starting.get(id) === operation) this.#starting.delete(id);
    }
  }

  async #negotiateSession(endpoint, session, epoch, signal) {
    const id = endpoint.id;
    const requested = endpoint.protocolVersion || MCP_VERSION_LEGACY;

    const tryDiscover2026 = async () => {
      const meta = buildMeta2026({ tasksEnabled: endpoint.tasksEnabled });
      const result = await this.#sendRaw(endpoint, session, 'server/discover', { _meta: meta }, {
        signal,
        protocolVersionOverride: MCP_VERSION_2026
      });
      if (!result || typeof result !== 'object') {
        throw new Error('Invalid MCP server/discover response');
      }
      const versions = Array.isArray(result.supportedVersions) ? result.supportedVersions : [];
      if (!versions.includes(MCP_VERSION_2026)) {
        const err = new Error('Server does not support MCP 2026-07-28');
        err.fallbackEligible = true;
        throw err;
      }
      const serverInfo = result._meta?.['io.modelcontextprotocol/serverInfo'] ?? result.serverInfo ?? null;
      if (!result.capabilities?.tools || typeof result.capabilities.tools !== 'object' || !validServerInfo(serverInfo)) {
        throw new Error('Invalid MCP server/discover response');
      }
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      session.negotiatedVersion = MCP_VERSION_2026;
      session.serverInfo = serverInfo;
      session.capabilities = result.capabilities;
      session.instructions = typeof result.instructions === 'string' ? result.instructions : null;
      session.tasksMode =
        endpoint.tasksEnabled && Boolean(result.capabilities?.extensions?.[MCP_TASKS_EXTENSION])
          ? MCP_VERSION_2026
          : 'none';
      session.initialized = true;
      return { id, status: 'running', serverInfo, protocolVersion: MCP_VERSION_2026, tasksMode: session.tasksMode };
    };

    const tryInitializeLegacyOr2025 = async (targetVersion, { acceptLegacyFallback = false } = {}) => {
      const clientCaps =
        targetVersion === MCP_VERSION_2025 && endpoint.tasksEnabled
          ? { tasks: {} }
          : {};
      const result = await this.#sendRaw(
        endpoint,
        session,
        'initialize',
        { protocolVersion: targetVersion, capabilities: clientCaps, clientInfo: CLIENT_INFO },
        { signal, protocolVersionOverride: targetVersion }
      );
      const validVersion =
        result?.protocolVersion === targetVersion ||
        (acceptLegacyFallback && MCP_PROTOCOL_VERSIONS.includes(result?.protocolVersion) && result.protocolVersion !== MCP_VERSION_2026);
      if (!result || !validVersion || !result.capabilities?.tools || typeof result.capabilities.tools !== 'object' || !validServerInfo(result.serverInfo)) {
        throw new Error('Invalid MCP initialize response');
      }
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      session.negotiatedVersion = result.protocolVersion;
      session.serverInfo = result.serverInfo;
      session.capabilities = result.capabilities;
      session.instructions = typeof result.instructions === 'string' ? result.instructions : null;
      session.tasksMode =
        result.protocolVersion === MCP_VERSION_2025 &&
        endpoint.tasksEnabled &&
        Boolean(result.capabilities?.tasks && typeof result.capabilities.tasks === 'object')
          ? MCP_VERSION_2025
          : 'none';

      await this.#sendNotificationRaw(endpoint, session, 'notifications/initialized', {}, { signal });
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      session.initialized = true;
      return { id, status: 'running', serverInfo: result.serverInfo, protocolVersion: session.negotiatedVersion, tasksMode: session.tasksMode };
    };

    if (requested === MCP_VERSION_2026) {
      return await tryDiscover2026();
    }
    if (requested === MCP_VERSION_2025 || requested === MCP_VERSION_LEGACY) {
      return await tryInitializeLegacyOr2025(requested);
    }
    // protocolVersion === 'auto': probe 2026-07-28 server/discover first, then cleanly negotiate 2025-11-25 / 2025-06-18
    try {
      return await tryDiscover2026();
    } catch (err) {
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      const canFallback =
        err?.fallbackEligible === true ||
        err?.mcpCode === -32601 ||
        err?.mcpCode === -32600 ||
        /HTTP status (?:400|404|405)/.test(String(err?.message || '')) ||
        /Unknown method|Unsupported|Invalid fixture request/i.test(String(err?.message || ''));
      if (!canFallback) throw err;
      return await tryInitializeLegacyOr2025(MCP_VERSION_2025, { acceptLegacyFallback: true });
    }
  }

  async #start(endpoint, epoch, controller) {
    const id = endpoint.id;
    const baseSession = {
      id,
      transport: endpoint.transport,
      initialized: false,
      negotiatedVersion: null,
      capabilities: null,
      serverInfo: null,
      instructions: null,
      tasksMode: 'none',
      controller,
      catalogCache: { tools: null, resources: null, prompts: null },
      progressCallbacks: new Map(),
      logCallbacks: new Set()
    };

    if (endpoint.transport === 'http') {
      const session = { ...baseSession };
      const outcome = await this.#negotiateSession(endpoint, session, epoch, controller.signal);
      this.#sessions.set(id, session);
      return outcome;
    }

    if (endpoint.transport === 'sse') {
      const session = { ...baseSession, postUrl: null, pending: new Map(), sseAbort: new AbortController() };
      const combined = AbortSignal.any([controller.signal, session.sseAbort.signal]);
      await this.#connectLegacySse(endpoint, session, combined);
      try {
        const outcome = await this.#negotiateSession(endpoint, session, epoch, combined);
        this.#sessions.set(id, session);
        return outcome;
      } catch (err) {
        session.sseAbort.abort();
        throw err;
      }
    }

    // stdio transport
    const child = this.#spawn(endpoint.command, [...endpoint.args], {
      cwd: endpoint.cwd,
      env: {
        PATH: process.env.PATH || '',
        ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...endpoint.env
      },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const session = { ...baseSession, child, buffer: '', pending: new Map(), closed: false };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => this.#consumeStdio(session, data));
    child.stdout.on('error', error => {
      for (const p of session.pending.values()) p.reject(error);
      session.pending.clear();
    });
    child.stdin.on('error', error => {
      for (const p of session.pending.values()) p.reject(error);
      session.pending.clear();
    });
    child.on('error', error => {
      for (const p of session.pending.values()) p.reject(error);
      session.pending.clear();
      if (this.#sessions.get(id) === session) this.#sessions.delete(id);
    });
    child.on('exit', () => {
      for (const p of session.pending.values()) p.reject(new Error('MCP process exited'));
      session.pending.clear();
    });
    child.on('close', () => {
      session.closed = true;
      if (this.#sessions.get(id) === session) this.#sessions.delete(id);
    });
    this.#sessions.set(id, session);
    try {
      return await this.#negotiateSession(endpoint, session, epoch, controller.signal);
    } catch (error) {
      if (this.#sessions.get(id) === session) await this.#stopSession(session);
      throw error;
    }
  }

  async #connectLegacySse(endpoint, session, signal) {
    const authHeader = await this.#resolveAuthHeader(endpoint);
    const headers = { accept: 'text/event-stream' };
    if (authHeader) headers.Authorization = authHeader;
    const response = await this.#fetch(endpoint.url, { method: 'GET', redirect: 'error', headers, signal });
    if (!response.ok || !response.body) {
      throw new Error(`Legacy MCP SSE connection failed (HTTP ${response.status})`);
    }
    const baseOrigin = new URL(endpoint.url).origin;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const endpointReady = Promise.withResolvers();

    const pump = (async () => {
      let pending = '';
      let eventName = 'message';
      let dataLines = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split(/\r?\n/);
          pending = lines.pop() || '';
          for (const line of lines) {
            if (!line) {
              if (dataLines.length) {
                const payload = dataLines.join('\n');
                if (eventName === 'endpoint') {
                  const target = new URL(payload.trim(), endpoint.url);
                  if (target.origin !== baseOrigin) {
                    endpointReady.reject(new Error('Legacy SSE endpoint escaped original origin'));
                    return;
                  }
                  session.postUrl = target.href;
                  endpointReady.resolve(target.href);
                } else if (eventName === 'message') {
                  this.#handleIncomingJsonRpc(session, payload);
                }
              }
              eventName = 'message';
              dataLines = [];
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).replace(/^ /, ''));
            }
          }
        }
      } catch (err) {
        endpointReady.reject(err);
      } finally {
        for (const p of session.pending.values()) p.reject(new Error('Legacy SSE stream closed'));
        session.pending.clear();
        if (this.#sessions.get(session.id) === session) this.#sessions.delete(session.id);
        try { reader.releaseLock(); } catch {}
      }
    })();
    session.ssePump = pump;

    const timer = setTimeout(() => endpointReady.reject(new Error('Legacy SSE endpoint handshake timed out')), 5000);
    timer.unref?.();
    try {
      await endpointReady.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(id) {
    this.#epochs.set(id, (this.#epochs.get(id) || 0) + 1);
    this.#starting.delete(id);
    this.#startControllers.get(id)?.abort(new Error('MCP stopped'));
    if (this.#stopping.has(id)) {
      await this.#stopping.get(id);
      return { id, status: 'stopped' };
    }
    const session = this.#sessions.get(id);
    if (!session) return { id, status: 'stopped' };
    const stopping = this.#stopSession(session);
    this.#stopping.set(id, stopping);
    try {
      await stopping;
    } finally {
      if (this.#stopping.get(id) === stopping) this.#stopping.delete(id);
    }
    return { id, status: 'stopped' };
  }

  async #stopSession(session) {
    const id = session.id;
    if (this.#sessions.get(id) === session) this.#sessions.delete(id);
    if (session.transport === 'http') {
      session.controller?.abort(new Error('MCP stopped'));
      return;
    }
    if (session.transport === 'sse') {
      session.sseAbort?.abort(new Error('MCP stopped'));
      session.controller?.abort(new Error('MCP stopped'));
      for (const p of session.pending.values()) p.reject(new Error('MCP stopped'));
      session.pending.clear();
      return;
    }
    for (const p of session.pending.values()) p.reject(new Error('MCP stopped'));
    session.pending.clear();
    if (session.closed) return;
    await new Promise((resolve, reject) => {
      const force = setTimeout(() => session.child.kill('SIGKILL'), 1000);
      const deadline = setTimeout(() => {
        session.child.removeListener('close', done);
        reject(new Error('MCP process did not confirm closure'));
      }, 5000);
      const done = () => {
        clearTimeout(force);
        clearTimeout(deadline);
        resolve();
      };
      session.child.once('close', done);
      session.child.kill();
    });
  }

  async health(id) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    return {
      id,
      status: session ? 'running' : 'stopped',
      transport: endpoint.transport,
      initialized: Boolean(session?.initialized ?? session?.transport === 'http')
    };
  }

  async inspect(id) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    return {
      id,
      status: session ? 'running' : 'stopped',
      transport: endpoint.transport,
      initialized: Boolean(session?.initialized),
      protocolVersion: session?.negotiatedVersion ?? endpoint.protocolVersion,
      serverInfo: session?.serverInfo ?? null,
      capabilities: session?.capabilities ?? null,
      tasksMode: session?.tasksMode ?? 'none',
      trust: endpoint.trust,
      hasSecretRef: Boolean(endpoint.secretRef),
      cachedTools: session?.catalogCache?.tools?.length ?? null
    };
  }

  async #paginateList(endpoint, session, method, listKey, { signal } = {}) {
    const items = [];
    let cursor = undefined;
    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      const params = cursor !== undefined ? { cursor } : {};
      const result = await this.#callMethod(endpoint, session, method, params, { signal });
      if (!result || !Array.isArray(result[listKey])) {
        throw new Error(`Invalid MCP ${method} response`);
      }
      items.push(...result[listKey]);
      if (typeof result.nextCursor === 'string' && result.nextCursor) {
        cursor = result.nextCursor;
      } else {
        break;
      }
    }
    return items;
  }

  async listTools(id, { fresh = false, signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if ((await this.#authorize({ endpointId: id, operation: 'tools/list' })) !== true) {
      throw new Error('MCP tool listing denied');
    }
    if (this.#sessions.get(id) !== session) throw new Error('MCP session changed during authorization');
    if (!fresh && Array.isArray(session.catalogCache.tools)) {
      return structuredClone(session.catalogCache.tools);
    }
    const rawTools = await this.#paginateList(endpoint, session, 'tools/list', 'tools', { signal });
    const normalized = rawTools.map(tool => ({
      name: tool.name,
      description: tool.description || '',
      inputSchema: tool.inputSchema || { type: 'object' },
      ...(tool.outputSchema && typeof tool.outputSchema === 'object' ? { outputSchema: tool.outputSchema } : {}),
      ...(tool.annotations && typeof tool.annotations === 'object' ? { annotations: tool.annotations } : {})
    }));
    session.catalogCache.tools = normalized;
    return structuredClone(normalized);
  }

  async listResources(id, { fresh = false, signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (!session.capabilities?.resources) throw new Error('MCP server does not support resources');
    if ((await this.#authorize({ endpointId: id, operation: 'resources/list' })) !== true) {
      throw new Error('MCP resource listing denied');
    }
    if (!fresh && Array.isArray(session.catalogCache.resources)) {
      return structuredClone(session.catalogCache.resources);
    }
    const raw = await this.#paginateList(endpoint, session, 'resources/list', 'resources', { signal });
    session.catalogCache.resources = raw;
    return structuredClone(raw);
  }

  async readResource(id, uri, { signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (!session.capabilities?.resources) throw new Error('MCP server does not support resources');
    if (typeof uri !== 'string' || !uri.trim() || uri.length > 2000) throw new Error('Invalid MCP resource URI');
    if ((await this.#authorize({ endpointId: id, operation: 'resources/read', uri })) !== true) {
      throw new Error('MCP resource read denied');
    }
    const result = await this.#callMethod(endpoint, session, 'resources/read', { uri }, { signal });
    if (!result || !Array.isArray(result.contents)) throw new Error('Invalid MCP resources/read response');
    return result;
  }

  async listPrompts(id, { fresh = false, signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (!session.capabilities?.prompts) throw new Error('MCP server does not support prompts');
    if ((await this.#authorize({ endpointId: id, operation: 'prompts/list' })) !== true) {
      throw new Error('MCP prompt listing denied');
    }
    if (!fresh && Array.isArray(session.catalogCache.prompts)) {
      return structuredClone(session.catalogCache.prompts);
    }
    const raw = await this.#paginateList(endpoint, session, 'prompts/list', 'prompts', { signal });
    session.catalogCache.prompts = raw;
    return structuredClone(raw);
  }

  async getPrompt(id, name, args = {}, { signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (!session.capabilities?.prompts) throw new Error('MCP server does not support prompts');
    if (typeof name !== 'string' || !name.trim() || name.length > 128) throw new Error('Invalid MCP prompt name');
    const safeArgs = structuredClone(args || {});
    if ((await this.#authorize({ endpointId: id, operation: 'prompts/get', promptName: name, args: structuredClone(safeArgs) })) !== true) {
      throw new Error('MCP prompt get denied');
    }
    return await this.#callMethod(endpoint, session, 'prompts/get', { name, arguments: safeArgs }, { signal });
  }

  async getTask(id, taskId, { signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (session.tasksMode === 'none') throw new Error('MCP server did not negotiate Tasks support');
    if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('Invalid MCP taskId');
    if ((await this.#authorize({ endpointId: id, operation: 'tasks/get', taskId })) !== true) {
      throw new Error('MCP task read denied');
    }
    return await this.#callMethod(endpoint, session, 'tasks/get', { taskId }, { signal });
  }

  async updateTask(id, taskId, inputResponses, { signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (session.tasksMode !== MCP_VERSION_2026) {
      throw new Error('tasks/update requires negotiated MCP 2026-07-28 Tasks extension');
    }
    if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('Invalid MCP taskId');
    if ((await this.#authorize({ endpointId: id, operation: 'tasks/update', taskId })) !== true) {
      throw new Error('MCP task update denied');
    }
    return await this.#callMethod(endpoint, session, 'tasks/update', { taskId, inputResponses: structuredClone(inputResponses || {}) }, { signal });
  }

  async cancelTask(id, taskId, { signal } = {}) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (session.tasksMode === 'none') throw new Error('MCP server did not negotiate Tasks support');
    if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('Invalid MCP taskId');
    if ((await this.#authorize({ endpointId: id, operation: 'tasks/cancel', taskId })) !== true) {
      throw new Error('MCP task cancel denied');
    }
    return await this.#callMethod(endpoint, session, 'tasks/cancel', { taskId }, { signal });
  }

  async callTool(
    id,
    name,
    args = {},
    {
      signal = null,
      onProgress = null,
      onLog = null,
      onTaskUpdate = null,
      onTaskInput = null,
      timeoutMs = null,
      waitForTask = true,
      pollIntervalMs = null
    } = {}
  ) {
    const endpoint = this.#get(id);
    const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (typeof name !== 'string' || !name || name.length > 128) throw new Error('Invalid MCP tool name');
    const safeArgs = structuredClone(args);
    if ((await this.#authorize({ endpointId: id, operation: 'tools/call', toolName: name, args: structuredClone(safeArgs) })) !== true) {
      throw new Error('MCP tool call denied');
    }
    if (this.#sessions.get(id) !== session) throw new Error('MCP session changed during authorization');

    const progressToken = onProgress && session.negotiatedVersion !== MCP_VERSION_2026 ? `prog_${randomUUID().slice(0, 12)}` : null;
    if (progressToken) session.progressCallbacks.set(progressToken, onProgress);
    if (typeof onLog === 'function') session.logCallbacks.add(onLog);

    try {
      const params = { name, arguments: safeArgs };
      if (progressToken) params._meta = { progressToken };

      const rawResult = await this.#callMethod(endpoint, session, 'tools/call', params, {
        signal,
        timeoutMs,
        cancellableViaNotification: session.negotiatedVersion !== MCP_VERSION_2026
      });

      // 2026-07-28 Tasks extension handling (io.modelcontextprotocol/tasks)
      if (session.tasksMode === MCP_VERSION_2026 && rawResult?.resultType === 'task' && rawResult?.task?.taskId) {
        return await this.#handleTask2026(endpoint, session, rawResult.task, {
          signal,
          onTaskUpdate,
          onTaskInput,
          waitForTask,
          pollIntervalMs,
          timeoutMs
        });
      }

      // 2025-11-25 experimental tasks compatibility ONLY when negotiated
      if (session.tasksMode === MCP_VERSION_2025 && rawResult?.task?.taskId && !Array.isArray(rawResult?.content)) {
        return await this.#handleTask2025(endpoint, session, rawResult.task, {
          signal,
          onTaskUpdate,
          waitForTask,
          pollIntervalMs,
          timeoutMs
        });
      }

      return normalizeMcpToolResult(rawResult);
    } finally {
      if (progressToken) session.progressCallbacks.delete(progressToken);
      if (typeof onLog === 'function') session.logCallbacks.delete(onLog);
    }
  }

  async #handleTask2026(endpoint, session, initialTask, { signal, onTaskUpdate, onTaskInput, waitForTask, pollIntervalMs, timeoutMs }) {
    let task = initialTask;
    onTaskUpdate?.(structuredClone(task));
    if (!waitForTask) {
      return { resultType: 'task', task: structuredClone(task) };
    }
    const deadline = Date.now() + Math.max(2000, Math.min(180000, Number(timeoutMs) || 60000));
    const cancelAndThrow = async () => {
      // Per 2026-07-28 Tasks spec: cancel using tasks/cancel, NEVER notifications/cancelled
      try {
        await this.#callMethod(endpoint, session, 'tasks/cancel', { taskId: task.taskId });
      } catch {}
      const err = new Error(`MCP task ${task.taskId} cancelled`);
      err.code = 'CANCELLED';
      err.taskId = task.taskId;
      throw err;
    };

    while (true) {
      if (task.status === 'completed') {
        const result = task.result ? normalizeMcpToolResult(task.result) : normalizeMcpToolResult({ content: [] });
        return { ...result, taskId: task.taskId, taskStatus: 'completed' };
      }
      if (task.status === 'failed') {
        const msg = task.error?.message || `MCP task ${task.taskId} failed`;
        const err = new Error(msg);
        err.mcpCode = task.error?.code;
        err.taskId = task.taskId;
        throw err;
      }
      if (task.status === 'cancelled') {
        const err = new Error(`MCP task ${task.taskId} cancelled`);
        err.code = 'CANCELLED';
        err.taskId = task.taskId;
        throw err;
      }
      if (signal?.aborted) {
        await cancelAndThrow();
      }
      if (task.status === 'input_required') {
        if (typeof onTaskInput === 'function' && task.inputRequests) {
          try {
            const responses = await onTaskInput(task);
            const updated = await this.#callMethod(endpoint, session, 'tasks/update', {
              taskId: task.taskId,
              inputResponses: responses
            }, { signal });
            if (updated?.task) {
              task = updated.task;
              onTaskUpdate?.(structuredClone(task));
              continue;
            }
          } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
              await cancelAndThrow();
            }
            throw err;
          }
        } else {
          return { resultType: 'task', task: structuredClone(task) };
        }
      }

      if (Date.now() >= deadline) {
        try {
          await this.#callMethod(endpoint, session, 'tasks/cancel', { taskId: task.taskId });
        } catch {}
        const err = new Error(`MCP task ${task.taskId} timed out`);
        err.code = 'ETIMEDOUT';
        throw err;
      }

      const waitMs = Math.max(20, Math.min(2000, Number(pollIntervalMs ?? task.pollIntervalMs) || 80));
      try {
        await sleepAbortable(waitMs, signal);
        const next = await this.#callMethod(endpoint, session, 'tasks/get', { taskId: task.taskId }, { signal });
        task = next?.task ?? next;
        onTaskUpdate?.(structuredClone(task));
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
          await cancelAndThrow();
        }
        throw err;
      }
    }
  }

  async #handleTask2025(endpoint, session, initialTask, { signal, onTaskUpdate, waitForTask, pollIntervalMs, timeoutMs }) {
    let task = initialTask;
    onTaskUpdate?.(structuredClone(task));
    if (!waitForTask) {
      return { resultType: 'task', task: structuredClone(task) };
    }
    const deadline = Date.now() + Math.max(2000, Math.min(180000, Number(timeoutMs) || 60000));
    const cancelAndThrow = async () => {
      try { await this.#callMethod(endpoint, session, 'tasks/cancel', { taskId: task.taskId }); } catch {}
      const err = new Error(`MCP 2025 task ${task.taskId} cancelled`);
      err.code = 'CANCELLED';
      err.taskId = task.taskId;
      throw err;
    };
    while (true) {
      if (task.status === 'completed') {
        const resPayload = task.result ?? (await this.#callMethod(endpoint, session, 'tasks/result', { taskId: task.taskId }, { signal }));
        const normalized = normalizeMcpToolResult(resPayload);
        return { ...normalized, taskId: task.taskId, taskStatus: 'completed' };
      }
      if (task.status === 'failed') {
        throw new Error(task.statusMessage || task.error?.message || `MCP 2025 task ${task.taskId} failed`);
      }
      if (task.status === 'cancelled') {
        const err = new Error(`MCP 2025 task ${task.taskId} cancelled`);
        err.code = 'CANCELLED';
        throw err;
      }
      if (signal?.aborted) {
        await cancelAndThrow();
      }
      if (Date.now() >= deadline) {
        try { await this.#callMethod(endpoint, session, 'tasks/cancel', { taskId: task.taskId }); } catch {}
        const err = new Error(`MCP 2025 task ${task.taskId} timed out`);
        err.code = 'ETIMEDOUT';
        throw err;
      }
      const waitMs = Math.max(20, Math.min(2000, Number(pollIntervalMs ?? task.pollInterval) || 80));
      try {
        await sleepAbortable(waitMs, signal);
        task = await this.#callMethod(endpoint, session, 'tasks/get', { taskId: task.taskId }, { signal });
        onTaskUpdate?.(structuredClone(task));
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
          await cancelAndThrow();
        }
        throw err;
      }
    }
  }

  async #callMethod(endpoint, session, method, params = {}, { signal = null, timeoutMs = null, cancellableViaNotification = false } = {}) {
    const version = session.negotiatedVersion || endpoint.protocolVersion || MCP_VERSION_LEGACY;
    const wireParams =
      version === MCP_VERSION_2026
        ? {
            ...params,
            _meta: buildMeta2026({
              tasksEnabled: endpoint.tasksEnabled,
              extraMeta: params._meta
            })
          }
        : params;
    return await this.#sendRaw(endpoint, session, method, wireParams, {
      signal,
      timeoutMs,
      cancellableViaNotification
    });
  }

  async #sendRaw(endpoint, session, method, params, { signal = null, timeoutMs = null, protocolVersionOverride = null, cancellableViaNotification = false } = {}) {
    if (endpoint.transport === 'http') {
      const combined = signal && session.controller?.signal
        ? AbortSignal.any([session.controller.signal, signal])
        : (signal || session.controller?.signal);
      return await this.#http(endpoint, method, params, session, combined, {
        timeoutMs,
        protocolVersionOverride,
        cancellableViaNotification
      });
    }
    if (endpoint.transport === 'sse') {
      return await this.#ssePost(endpoint, method, params, session, signal, { timeoutMs, cancellableViaNotification });
    }
    return await this.#stdioRequest(session, method, params, { signal, timeoutMs, cancellableViaNotification });
  }

  async #sendNotificationRaw(endpoint, session, method, params, { signal = null } = {}) {
    if (endpoint.transport === 'http') {
      const combined = signal && session.controller?.signal
        ? AbortSignal.any([session.controller.signal, signal])
        : (signal || session.controller?.signal);
      return await this.#httpNotification(endpoint, method, params, session, combined);
    }
    if (endpoint.transport === 'sse') {
      const authHeader = await this.#resolveAuthHeader(endpoint);
      const headers = { 'content-type': 'application/json' };
      if (authHeader) headers.Authorization = authHeader;
      await this.#fetch(session.postUrl, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({ jsonrpc: RPC_VERSION, method, params }),
        signal: signal || AbortSignal.timeout(5000)
      });
      return;
    }
    this.#notifyStdio(session, method, params);
  }

  #get(id) {
    const endpoint = this.#endpoints.get(id);
    if (!endpoint) throw new Error('Unknown MCP endpoint');
    return endpoint;
  }

  async #resolveAuthHeader(endpoint) {
    if (!this.#getAuthHeader) return null;
    try {
      const val = await this.#getAuthHeader(endpoint);
      if (typeof val === 'string' && val.trim()) return val.trim();
    } catch {}
    return null;
  }

  #consumeStdio(session, data) {
    session.buffer += data;
    if (session.buffer.length > 4 * 1024 * 1024) {
      session.child.kill();
      return;
    }
    let newline;
    while ((newline = session.buffer.indexOf('\n')) >= 0) {
      const line = session.buffer.slice(0, newline).trim();
      session.buffer = session.buffer.slice(newline + 1);
      if (!line) continue;
      this.#handleIncomingJsonRpc(session, line);
    }
  }

  #handleIncomingJsonRpc(session, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || message.jsonrpc !== RPC_VERSION) return;

    // Server-to-client notification
    if (typeof message.method === 'string' && message.id === undefined) {
      this.#dispatchNotification(session, message);
      return;
    }

    if (message.id === undefined) return;
    const pending = session.pending.get(message.id);
    if (!pending) return;
    const hasResult = Object.hasOwn(message, 'result');
    const hasError = Object.hasOwn(message, 'error');
    if (hasResult === hasError) {
      session.pending.delete(message.id);
      pending.reject(new Error('Invalid MCP JSON-RPC response'));
      return;
    }
    session.pending.delete(message.id);
    if (hasError) {
      const err = new Error(message.error?.message || 'MCP error');
      err.mcpCode = message.error?.code;
      err.mcpData = message.error?.data;
      pending.reject(err);
    } else {
      pending.resolve(message.result);
    }
  }

  #stdioRequest(session, method, params, { signal = null, timeoutMs = null, cancellableViaNotification = false } = {}) {
    const id = randomUUID();
    const effectiveTimeout = Math.max(500, Math.min(120000, Number(timeoutMs) || DEFAULT_STDIO_TIMEOUT_MS));
    if (signal?.aborted) {
      const err = new Error('MCP request cancelled');
      err.code = 'CANCELLED';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        session.pending.delete(id);
        if (cancellableViaNotification) {
          try {
            this.#notifyStdio(session, 'notifications/cancelled', { requestId: id, reason: 'Client cancelled request' });
          } catch {}
        }
        const err = new Error('MCP request cancelled');
        err.code = 'CANCELLED';
        reject(err);
      };
      const timer = setTimeout(() => {
        cleanup();
        session.pending.delete(id);
        const err = new Error('MCP request timed out');
        err.code = 'ETIMEDOUT';
        reject(err);
      }, effectiveTimeout);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });

      session.pending.set(id, {
        resolve: value => {
          cleanup();
          resolve(value);
        },
        reject: error => {
          cleanup();
          reject(error);
        }
      });
      session.child.stdin.write(`${JSON.stringify({ jsonrpc: RPC_VERSION, id, method, params })}\n`, error => {
        if (error) {
          cleanup();
          session.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  #notifyStdio(session, method, params = undefined) {
    const frame = params && Object.keys(params).length ? { jsonrpc: RPC_VERSION, method, params } : { jsonrpc: RPC_VERSION, method };
    session.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  async #ssePost(endpoint, method, params, session, signal, { timeoutMs = null, cancellableViaNotification = false } = {}) {
    const id = randomUUID();
    const effectiveTimeout = Math.max(500, Math.min(120000, Number(timeoutMs) || this.#requestTimeoutMs));
    const authHeader = await this.#resolveAuthHeader(endpoint);
    const headers = { 'content-type': 'application/json' };
    if (authHeader) headers.Authorization = authHeader;

    const replyPromise = new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        session.pending.delete(id);
        if (cancellableViaNotification) {
          void this.#sendNotificationRaw(endpoint, session, 'notifications/cancelled', { requestId: id, reason: 'Client cancelled' }).catch(() => {});
        }
        const err = new Error('MCP request cancelled');
        err.code = 'CANCELLED';
        reject(err);
      };
      const timer = setTimeout(() => {
        cleanup();
        session.pending.delete(id);
        reject(new Error('MCP legacy SSE request timed out'));
      }, effectiveTimeout);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      session.pending.set(id, {
        resolve: v => { cleanup(); resolve(v); },
        reject: e => { cleanup(); reject(e); }
      });
    });

    const res = await this.#fetch(session.postUrl, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ jsonrpc: RPC_VERSION, id, method, params }),
      signal: signal || AbortSignal.timeout(effectiveTimeout)
    });
    if (!res.ok) {
      session.pending.delete(id);
      throw new Error(`MCP legacy SSE POST status ${res.status}`);
    }
    return await replyPromise;
  }

  async #http(endpoint, method, params, session, signal, { timeoutMs = null, protocolVersionOverride = null, cancellableViaNotification = false } = {}) {
    const id = randomUUID();
    const version = protocolVersionOverride || session?.negotiatedVersion || endpoint.protocolVersion || MCP_VERSION_LEGACY;
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version
    };
    if (version === MCP_VERSION_2026) {
      headers['Mcp-Method'] = method;
      const mcpName = mcpNameHeaderFor(method, params);
      if (mcpName) headers['Mcp-Name'] = mcpName;
    } else if (session?.sessionId) {
      headers['Mcp-Session-Id'] = session.sessionId;
    }
    const authHeader = await this.#resolveAuthHeader(endpoint);
    if (authHeader) headers.Authorization = authHeader;

    const effectiveTimeout = Math.max(500, Math.min(120000, Number(timeoutMs) || this.#requestTimeoutMs));
    const timeout = AbortSignal.timeout(effectiveTimeout);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const onAbortNotify = () => {
      if (cancellableViaNotification && version !== MCP_VERSION_2026) {
        void this.#httpNotification(endpoint, 'notifications/cancelled', { requestId: id, reason: 'Client cancelled request' }, session, null).catch(() => {});
      }
    };
    if (signal && cancellableViaNotification) {
      signal.addEventListener('abort', onAbortNotify, { once: true });
    }

    try {
      const response = await this.#fetch(endpoint.url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({ jsonrpc: RPC_VERSION, id, method, params }),
        signal: requestSignal
      });
      if (!response.ok) {
        if (response.status === 404 && version !== MCP_VERSION_2026 && session && this.#sessions.get(session.id) === session) {
          this.#sessions.delete(session.id);
          session.initialized = false;
          session.controller?.abort(new Error('MCP session invalidated'));
        }
        throw new Error(`MCP HTTP status ${response.status}`);
      }
      if (version !== MCP_VERSION_2026) {
        const sessionId = response.headers.get('Mcp-Session-Id');
        if (session && sessionId) session.sessionId = sessionId;
      }
      return await readHttpReply(response, id, {
        onNotification: msg => this.#dispatchNotification(session, msg)
      });
    } finally {
      if (signal && cancellableViaNotification) {
        signal.removeEventListener('abort', onAbortNotify);
      }
    }
  }

  async #httpNotification(endpoint, method, params, session, signal) {
    const version = session?.negotiatedVersion || endpoint.protocolVersion || MCP_VERSION_LEGACY;
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version
    };
    if (version !== MCP_VERSION_2026 && session?.sessionId) {
      headers['Mcp-Session-Id'] = session.sessionId;
    }
    const authHeader = await this.#resolveAuthHeader(endpoint);
    if (authHeader) headers.Authorization = authHeader;

    const timeout = AbortSignal.timeout(5000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.#fetch(endpoint.url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ jsonrpc: RPC_VERSION, method, params }),
      signal: requestSignal
    });
    if (response.status === 404 && version !== MCP_VERSION_2026 && session && this.#sessions.get(session.id) === session) {
      this.#sessions.delete(session.id);
      session.initialized = false;
      session.controller?.abort(new Error('MCP session invalidated'));
    }
    if (response.status !== 202) {
      throw new Error(`MCP notification expected HTTP 202, received ${response.status}`);
    }
    if (version !== MCP_VERSION_2026) {
      const sessionId = response.headers.get('Mcp-Session-Id');
      if (session && sessionId) session.sessionId = sessionId;
    }
  }
}

export function createMcpRegistry(options) {
  return new McpRegistry(options);
}
