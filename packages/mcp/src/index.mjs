import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { readHttpReply } from './http-reply.mjs';

const SAFE_ENV = new Set(['LANG', 'LC_ALL', 'TZ', 'NO_COLOR']);
const RPC_VERSION = '2.0';
const MCP_VERSION = '2025-06-18';
const isLoopback = (url) => url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]' ||
  (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'));

function freezeDescriptor(input) {
  if (!input || typeof input.id !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(input.id)) throw new Error('Invalid MCP endpoint id');
  const allowed = input.transport === 'stdio' ? new Set(['id', 'transport', 'command', 'args', 'cwd', 'env']) : new Set(['id', 'transport', 'url']);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new Error('Unsupported MCP descriptor property');
  if (input.transport === 'stdio') {
    if (typeof input.command !== 'string' || !input.command || input.command.includes('\0')) throw new Error('Invalid MCP command');
    if (!Array.isArray(input.args) || input.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Invalid MCP args');
    if (input.cwd !== undefined && typeof input.cwd !== 'string') throw new Error('Invalid MCP cwd');
    const env = {};
    for (const [key, value] of Object.entries(input.env || {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || !SAFE_ENV.has(key)) throw new Error('MCP env key is not allowlisted');
      env[key] = value;
    }
    return Object.freeze({ id: input.id, transport: 'stdio', command: input.command, args: Object.freeze([...input.args]), ...(input.cwd ? { cwd: input.cwd } : {}), env: Object.freeze(env) });
  }
  if (input.transport === 'http') {
    let url;
    try { url = new URL(input.url); } catch { throw new Error('Invalid MCP HTTP URL'); }
    if (url.protocol !== 'http:' || !isLoopback(url) || url.username || url.password || url.hash || url.search) throw new Error('MCP HTTP must use an unauthenticated loopback URL without query');
    return Object.freeze({ id: input.id, transport: 'http', url: url.href });
  }
  throw new Error('Unsupported MCP transport');
}

export class McpRegistry {
  #endpoints; #sessions = new Map(); #starting = new Map(); #stopping = new Map(); #startControllers = new Map(); #epochs = new Map(); #spawn; #fetch; #authorize;
  constructor({ endpoints = [], authorize, spawn = nodeSpawn, fetch = globalThis.fetch } = {}) {
    if (typeof authorize !== 'function') throw new Error('MCP authorization gate is required');
    if (typeof fetch !== 'function') throw new Error('Fetch implementation required');
    const frozen = endpoints.map(freezeDescriptor);
    if (new Set(frozen.map(item => item.id)).size !== frozen.length) throw new Error('Duplicate MCP endpoint id');
    this.#endpoints = new Map(frozen.map(item => [item.id, item])); this.#authorize = authorize; this.#spawn = spawn; this.#fetch = fetch;
  }
  descriptors() { return [...this.#endpoints.values()]; }
  async start(id) {
    const endpoint = this.#get(id);
    if (this.#starting.has(id)) return this.#starting.get(id);
    if (this.#sessions.has(id)) return { id, status: 'running' };
    if (this.#stopping.has(id)) { await this.#stopping.get(id); return this.start(id); }
    const epoch = (this.#epochs.get(id) || 0) + 1; this.#epochs.set(id, epoch);
    const operation = (async () => {
      if (await this.#authorize({ endpointId: id, operation: 'start' }) !== true) throw new Error('MCP endpoint start denied');
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      const controller = new AbortController(); this.#startControllers.set(id, controller);
      try { return await this.#start(endpoint, epoch, controller); }
      finally { if (this.#startControllers.get(id) === controller) this.#startControllers.delete(id); }
    })();
    this.#starting.set(id, operation);
    try { return await operation; } finally { if (this.#starting.get(id) === operation) this.#starting.delete(id); }
  }
  async #start(endpoint, epoch, controller) {
    const id = endpoint.id;
    if (endpoint.transport === 'http') {
      const session = { id, transport: 'http', initialized: false, controller };
      const result = await this.#http(endpoint, 'initialize', { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: 'Kutter', version: '0.1.0' } }, session, controller.signal);
      if (!result || result.protocolVersion !== MCP_VERSION || !result.capabilities?.tools || typeof result.capabilities.tools !== 'object' || !validServerInfo(result.serverInfo)) throw new Error('Invalid MCP initialize response');
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      await this.#httpNotification(endpoint, 'notifications/initialized', {}, session, controller.signal);
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      session.initialized = true; session.serverInfo = result.serverInfo;
      this.#sessions.set(id, session);
      return { id, status: 'running', serverInfo: result.serverInfo || null };
    }
    const child = this.#spawn(endpoint.command, [...endpoint.args], { cwd: endpoint.cwd, env: { PATH: process.env.PATH || '', ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...endpoint.env }, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const session = { id, transport: 'stdio', child, buffer: '', pending: new Map(), initialized: false, closed: false };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => this.#consume(session, data));
    child.stdout.on('error', error => { for (const p of session.pending.values()) p.reject(error); session.pending.clear(); });
    child.stdin.on('error', error => { for (const p of session.pending.values()) p.reject(error); session.pending.clear(); });
    child.on('error', error => { for (const p of session.pending.values()) p.reject(error); session.pending.clear(); if (this.#sessions.get(id) === session) this.#sessions.delete(id); });
    child.on('exit', () => { for (const p of session.pending.values()) p.reject(new Error('MCP process exited')); session.pending.clear(); });
    child.on('close', () => { session.closed = true; if (this.#sessions.get(id) === session) this.#sessions.delete(id); });
    this.#sessions.set(id, session);
    try {
      const result = await this.#request(session, 'initialize', { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: 'Kutter', version: '0.1.0' } });
      if (!result || result.protocolVersion !== MCP_VERSION || !result.capabilities?.tools || typeof result.capabilities.tools !== 'object' || !validServerInfo(result.serverInfo)) throw new Error('Invalid MCP initialize response');
      if (this.#epochs.get(id) !== epoch) throw new Error('MCP start cancelled');
      session.initialized = true;
      this.#notify(session, 'notifications/initialized');
      return { id, status: 'running', serverInfo: result.serverInfo || null };
    } catch (error) {
      if (this.#sessions.get(id) === session) await this.#stopSession(session);
      throw error;
    }
  }
  async stop(id) {
    this.#epochs.set(id, (this.#epochs.get(id) || 0) + 1);
    this.#starting.delete(id);
    this.#startControllers.get(id)?.abort(new Error('MCP stopped'));
    if (this.#stopping.has(id)) { await this.#stopping.get(id); return { id, status: 'stopped' }; }
    const session = this.#sessions.get(id); if (!session) return { id, status: 'stopped' };
    const stopping = this.#stopSession(session); this.#stopping.set(id, stopping);
    try { await stopping; } finally { if (this.#stopping.get(id) === stopping) this.#stopping.delete(id); }
    return { id, status: 'stopped' };
  }
  async #stopSession(session) {
    const id = session.id;
    if (this.#sessions.get(id) === session) this.#sessions.delete(id);
    if (session.transport === 'http') { session.controller?.abort(new Error('MCP stopped')); return; }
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
    const endpoint = this.#get(id); const session = this.#sessions.get(id);
    return { id, status: session ? 'running' : 'stopped', transport: endpoint.transport, initialized: Boolean(session?.initialized ?? session?.transport === 'http') };
  }
  async listTools(id) {
    const endpoint = this.#get(id); const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (await this.#authorize({ endpointId: id, operation: 'tools/list' }) !== true) throw new Error('MCP tool listing denied');
    if (this.#sessions.get(id) !== session) throw new Error('MCP session changed during authorization');
    const result = endpoint.transport === 'http' ? await this.#http(endpoint, 'tools/list', {}, session, session.controller?.signal) : await this.#request(session, 'tools/list', {});
    if (!Array.isArray(result.tools)) throw new Error('Invalid MCP tools/list response');
    return result.tools.map(tool => ({ name: tool.name, description: tool.description || '', inputSchema: tool.inputSchema || { type: 'object' } }));
  }
  async callTool(id, name, args = {}) {
    const endpoint = this.#get(id); const session = this.#sessions.get(id);
    if (!session?.initialized) throw new Error('MCP endpoint is not running');
    if (typeof name !== 'string' || !name || name.length > 128) throw new Error('Invalid MCP tool name');
    const safeArgs = structuredClone(args);
    if (await this.#authorize({ endpointId: id, operation: 'tools/call', toolName: name, args: structuredClone(safeArgs) }) !== true) throw new Error('MCP tool call denied');
    if (this.#sessions.get(id) !== session) throw new Error('MCP session changed during authorization');
    return endpoint.transport === 'http' ? this.#http(endpoint, 'tools/call', { name, arguments: safeArgs }, session, session.controller?.signal) : this.#request(session, 'tools/call', { name, arguments: safeArgs });
  }
  #get(id) { const endpoint = this.#endpoints.get(id); if (!endpoint) throw new Error('Unknown MCP endpoint'); return endpoint; }
  #consume(session, data) {
    session.buffer += data;
    if (session.buffer.length > 4 * 1024 * 1024) { session.child.kill(); return; }
    let newline;
    while ((newline = session.buffer.indexOf('\n')) >= 0) {
      const line = session.buffer.slice(0, newline).trim(); session.buffer = session.buffer.slice(newline + 1);
      if (!line) continue;
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (!message || typeof message !== 'object' || message.jsonrpc !== RPC_VERSION || message.id === undefined) continue;
      const pending = session.pending.get(message.id); if (!pending) continue;
      const hasResult = Object.hasOwn(message, 'result'); const hasError = Object.hasOwn(message, 'error');
      if (hasResult === hasError) { session.pending.delete(message.id); pending.reject(new Error('Invalid MCP JSON-RPC response')); continue; }
      session.pending.delete(message.id); hasError ? pending.reject(new Error(message.error?.message || 'MCP error')) : pending.resolve(message.result);
    }
  }
  #request(session, method, params) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { session.pending.delete(id); reject(new Error('MCP request timed out')); }, 5000);
      session.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      session.child.stdin.write(`${JSON.stringify({ jsonrpc: RPC_VERSION, id, method, params })}\n`, error => { if (error) { clearTimeout(timer); session.pending.delete(id); reject(error); } });
    });
  }
  #notify(session, method) { session.child.stdin.write(`${JSON.stringify({ jsonrpc: RPC_VERSION, method })}\n`); }
  async #http(endpoint, method, params, session, signal) {
    const id = randomUUID();
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MCP_VERSION };
    if (session?.sessionId) headers['Mcp-Session-Id'] = session.sessionId;
    const timeout = AbortSignal.timeout(5000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.#fetch(endpoint.url, { method: 'POST', redirect: 'error', headers, body: JSON.stringify({ jsonrpc: RPC_VERSION, id, method, params }), signal: requestSignal });
    if (!response.ok) {
      if (response.status === 404 && session && this.#sessions.get(session.id) === session) {
        this.#sessions.delete(session.id); session.initialized = false; session.controller?.abort(new Error('MCP session invalidated'));
      }
      throw new Error(`MCP HTTP status ${response.status}`);
    }
    const sessionId = response.headers.get('Mcp-Session-Id');
    if (session && sessionId) session.sessionId = sessionId;
    return readHttpReply(response, id);
  }
  async #httpNotification(endpoint, method, params, session, signal) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MCP_VERSION };
    if (session?.sessionId) headers['Mcp-Session-Id'] = session.sessionId;
    const timeout = AbortSignal.timeout(5000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.#fetch(endpoint.url, { method: 'POST', redirect: 'error', headers, body: JSON.stringify({ jsonrpc: RPC_VERSION, method, params }), signal: requestSignal });
    if (response.status === 404 && session && this.#sessions.get(session.id) === session) {
      this.#sessions.delete(session.id); session.initialized = false; session.controller?.abort(new Error('MCP session invalidated'));
    }
    if (response.status !== 202) throw new Error(`MCP notification expected HTTP 202, received ${response.status}`);
    const sessionId = response.headers.get('Mcp-Session-Id'); if (session && sessionId) session.sessionId = sessionId;
  }
}

function validServerInfo(value) { return Boolean(value && typeof value === 'object' && typeof value.name === 'string' && value.name && typeof value.version === 'string' && value.version); }

export function createMcpRegistry(options) { return new McpRegistry(options); }
