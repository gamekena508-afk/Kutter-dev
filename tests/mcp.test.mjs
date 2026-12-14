import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { McpRegistry } from '../packages/mcp/src/index.mjs';

test('stdio MCP lifecycle, discovery, and fail-closed tool authorization', async t => {
  let authorized = true;
  const registry = new McpRegistry({
    endpoints: [{ id: 'fixture', transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('../packages/mcp/fixtures/stdio-server.mjs', import.meta.url))] }],
    authorize: async () => authorized,
  });
  t.after(() => registry.stop('fixture'));
  assert.deepEqual(await registry.health('fixture'), { id: 'fixture', status: 'stopped', transport: 'stdio', initialized: false });
  await registry.start('fixture');
  assert.equal((await registry.health('fixture')).initialized, true);
  assert.equal((await registry.listTools('fixture'))[0].name, 'echo');
  for (const denial of [false, 'deny', 'ask', { allowed: false }]) {
    authorized = denial;
    await assert.rejects(registry.callTool('fixture', 'echo', { value: 1 }), /denied/);
    await assert.rejects(registry.listTools('fixture'), /denied/);
  }
  authorized = true;
  const result = await registry.callTool('fixture', 'echo', { value: 2 });
  assert.equal(result.content[0].text, '{"value":2}');
  await registry.stop('fixture');
  assert.equal((await registry.health('fixture')).status, 'stopped');
});

test('stdio call dispatches the same JSON values that the gate reviewed', async t => {
  const release = Promise.withResolvers();
  const reviewing = Promise.withResolvers();
  const registry = new McpRegistry({
    endpoints: [{ id: 'fixture', transport: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('../packages/mcp/fixtures/stdio-server.mjs', import.meta.url))] }],
    async authorize({ toolName, args }) {
      if (toolName === 'echo') {
        assert.equal(args.message, 'original');
        reviewing.resolve();
        await release.promise;
      }
      return true;
    },
  });
  t.after(() => registry.stop('fixture'));
  await registry.start('fixture');
  const input = { message: 'original' };
  const pending = registry.callTool('fixture', 'echo', input);
  await reviewing.promise;
  input.message = 'changed';
  release.resolve();
  const reply = await pending;
  assert.equal(JSON.parse(reply.content[0].text).message, 'original');
});

test('HTTP MCP uses loopback fixture, rejects redirects, and gates calls', async () => {
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const message = JSON.parse(body); const { id, method } = message;
    if (method.startsWith('notifications/')) { assert.equal(Object.hasOwn(message, 'id'), false); res.writeHead(202).end(); return; }
    if (method === 'tools/list' && req.url.endsWith('/redirect')) { res.writeHead(302, { location: '/other' }).end(); return; }
    assert.equal(req.headers['mcp-protocol-version'], '2025-06-18');
    if (method !== 'initialize') assert.equal(req.headers['mcp-session-id'], 'fixture-session');
    const results = {
      initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'http-fixture', version: '1.0' } },
      'tools/list': { tools: [{ name: 'read', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'ok' }] },
    };
    const result = results[method];
    if (method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': 'fixture-session' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    let allowed = true;
    const registry = new McpRegistry({ endpoints: [{ id: 'http', transport: 'http', url }], authorize: async () => allowed });
    await registry.start('http');
    assert.equal((await registry.listTools('http'))[0].name, 'read');
    allowed = false;
    await assert.rejects(registry.callTool('http', 'read'), /denied/);
    allowed = true;
    assert.equal((await registry.callTool('http', 'read')).content[0].text, 'ok');
    const redirectRegistry = new McpRegistry({ endpoints: [{ id: 'redirect', transport: 'http', url: `${url}/redirect` }], authorize: async () => true });
    await redirectRegistry.start('redirect');
    await assert.rejects(redirectRegistry.listTools('redirect'));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('endpoint descriptors are allowlisted, immutable, and reject unsafe targets/env', () => {
  const registry = new McpRegistry({ endpoints: [{ id: 'safe', transport: 'stdio', command: 'node', args: [] }], authorize: async () => false });
  assert.equal(Object.isFrozen(registry.descriptors()[0]), true);
  assert.throws(() => new McpRegistry({ endpoints: [{ id: 'bad', transport: 'stdio', command: 'node', args: [], env: { API_TOKEN: 'x' } }], authorize: async () => true }), /not allowlisted/);
  for (const url of ['https://127.0.0.1:443/mcp', 'http://192.168.1.2/mcp', 'http://localhost.evil/mcp']) {
    assert.throws(() => new McpRegistry({ endpoints: [{ id: 'bad', transport: 'http', url }], authorize: async () => true }), /loopback/);
  }
  assert.throws(() => new McpRegistry({ endpoints: [{ id: 'bad', transport: 'stdio', command: 'node', args: [], shell: true }], authorize: async () => true }), /unsupported|invalid/i);
  assert.throws(() => new McpRegistry({ endpoints: [] }), /authorization gate/);
});
