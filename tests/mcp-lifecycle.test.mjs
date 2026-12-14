import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { McpRegistry } from '../packages/mcp/src/index.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('stop aborts HTTP initialize and releases start slot for restart', async () => {
  let calls = 0; let observedAbort = false;
  const registry = new McpRegistry({
    endpoints: [{ id: 'http', transport: 'http', url: 'http://127.0.0.1:12345/mcp' }],
    authorize: async () => true,
    fetch: async (url, options) => {
      calls++;
      const request = JSON.parse(options.body);
      if (calls === 1) return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => { observedAbort = true; reject(new Error('aborted')); }, { once: true }));
      if (request.method.startsWith('notifications/')) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
    },
  });
  const pending = registry.start('http');
  await wait(10);
  await registry.stop('http');
  await assert.rejects(pending, /cancel|abort|fetch|stopped/i);
  assert.equal(observedAbort, true);
  await registry.start('http');
  assert.equal((await registry.health('http')).initialized, true);
  await registry.stop('http');
});

test('late HTTP initialize after stop cannot send initialized notification or install stale session', async () => {
  let calls = 0; let releaseFirst;
  const registry = new McpRegistry({ endpoints: [{ id: 'late', transport: 'http', url: 'http://127.0.0.1:12345/mcp' }], authorize: async () => true, fetch: async (url, options) => {
    calls++;
    const request = JSON.parse(options.body);
    if (calls === 1) return new Promise(resolve => { releaseFirst = () => resolve(Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stale', version: '1' } } })); });
    if (request.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fresh', version: '1' } } });
  } });
  const stale = registry.start('late');
  await wait(10);
  await registry.stop('late');
  await registry.start('late');
  releaseFirst();
  await assert.rejects(stale, /cancel/i);
  assert.equal(calls, 3, 'only the fresh start may send the initialized notification');
  assert.equal((await registry.health('late')).initialized, true);
  await registry.stop('late');
});

test('stop waits for stdio process close before reporting stopped', async () => {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stdin = new EventEmitter();
  child.stdin.write = line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') queueMicrotask(() => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } })}\n`));
    return true;
  };
  child.kill = () => { setTimeout(() => { child.emit('exit', 0); child.emit('close', 0); }, 100); return true; };
  const registry = new McpRegistry({ endpoints: [{ id: 'stdio', transport: 'stdio', command: 'fixture', args: [] }], authorize: async () => true, spawn: () => child });
  await registry.start('stdio');
  let closed = false;
  const stopping = registry.stop('stdio').then(value => { closed = true; return value; });
  await wait(20);
  assert.equal(closed, false);
  assert.equal((await stopping).status, 'stopped');
  assert.equal(closed, true);
});

test('HTTP URL query and privileged or secret stdio environment are rejected', () => {
  assert.throws(() => new McpRegistry({ endpoints: [{ id: 'http', transport: 'http', url: 'http://127.0.0.1:1234/mcp?token=x' }], authorize: async () => true }), /query/i);
  for (const key of ['PATH', 'COMSPEC', 'HOME', 'API_TOKEN']) {
    assert.throws(() => new McpRegistry({ endpoints: [{ id: 'stdio', transport: 'stdio', command: 'node', args: [], env: { [key]: 'x' } }], authorize: async () => true }), /env|allowlist|privileged|secret/i);
  }
});

test('HTTP 404 invalidates the endpoint session and invalid serverInfo fails initialization', async () => {
  const endpoint = { id: 'http404', transport: 'http', url: 'http://127.0.0.1:12345/mcp' };
  const registry = new McpRegistry({ endpoints: [endpoint], authorize: async () => true, fetch: async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (request.method === 'tools/list') return new Response('expired', { status: 404 });
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers: { 'Mcp-Session-Id': 'server-session' } });
  } });
  await registry.start('http404');
  await assert.rejects(registry.listTools('http404'), /404/);
  assert.equal((await registry.health('http404')).status, 'stopped');

  const invalid = new McpRegistry({ endpoints: [{ id: 'badinfo', transport: 'http', url: endpoint.url }], authorize: async () => true, fetch: async (url, options) => {
    const request = JSON.parse(options.body);
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'missing-version' } } });
  } });
  await assert.rejects(invalid.start('badinfo'), /initialize response/);
  assert.equal((await invalid.health('badinfo')).status, 'stopped');
});
