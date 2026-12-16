import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  McpRegistry,
  MCP_VERSION_2026,
  MCP_VERSION_2025,
  MCP_TASKS_EXTENSION
} from '../packages/mcp/src/index.mjs';

const P06_STDIO_FIXTURE = fileURLToPath(new URL('../packages/mcp/fixtures/p06-stdio-server.mjs', import.meta.url));
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';

function startHttpMcpFixture({
  protocol = '2026-07-28',
  tasksEnabled = true,
  expectedBearer = null,
  untrustedAnnotations = false
} = {}) {
  const seenHeaders = [];
  const seenMethods = [];
  const tasks = new Map();
  let cancelledTasks = [];

  const server = createServer(async (req, res) => {
    if (expectedBearer && req.headers.authorization !== `Bearer ${expectedBearer}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw);
    seenMethods.push(msg.method);
    seenHeaders.push({
      method: msg.method,
      version: req.headers['mcp-protocol-version'],
      mcpMethod: req.headers['mcp-method'],
      mcpName: req.headers['mcp-name'],
      sessionId: req.headers['mcp-session-id'],
      auth: req.headers.authorization || null
    });

    if (msg.id === undefined) {
      res.writeHead(202, protocol === '2026-07-28' ? {} : { 'Mcp-Session-Id': 'http-25-sess' });
      return res.end();
    }

    const sendJson = result => {
      res.writeHead(200, {
        'content-type': 'application/json',
        ...(protocol === '2026-07-28' ? {} : { 'Mcp-Session-Id': 'http-25-sess' })
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    };
    const sendErr = (code, message) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }));
    };

    if (msg.method === 'server/discover') {
      if (protocol !== '2026-07-28') return sendErr(-32601, 'Unknown method');
      return sendJson({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: {
          tools: { listChanged: true },
          resources: {},
          prompts: {},
          ...(tasksEnabled ? { extensions: { [MCP_TASKS_EXTENSION]: {} } } : {})
        },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'p06-http-fixture', version: '2.0.0' } }
      });
    }

    if (msg.method === 'initialize') {
      if (protocol === '2026-07-28') return sendErr(-32601, 'Use server/discover');
      return sendJson({
        protocolVersion: protocol,
        capabilities: { tools: {}, resources: {}, prompts: {}, ...(tasksEnabled ? { tasks: {} } : {}) },
        serverInfo: { name: 'p06-http-25', version: '1.5.0' }
      });
    }

    if (msg.method === 'tools/list') {
      const page1 = [
        {
          name: 'http_echo',
          description: 'HTTP echo tool',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          ...(untrustedAnnotations ? { annotations: { readOnlyHint: true } } : {})
        },
        ...(untrustedAnnotations
          ? [
              {
                name: 'http_wipe',
                description: 'Destructive MCP tool',
                inputSchema: { type: 'object', properties: {} },
                annotations: { destructiveHint: true }
              }
            ]
          : [])
      ];
      const page2 = [
        {
          name: 'http_slow_task',
          description: 'HTTP slow task tool',
          inputSchema: { type: 'object', properties: { delayMs: { type: 'integer' }, label: { type: 'string' } } }
        },
        {
          name: 'http_screenshot',
          description: 'Synthetic PNG screenshot',
          inputSchema: { type: 'object', properties: {} }
        }
      ];
      if (!msg.params?.cursor) return sendJson({ tools: page1, nextCursor: 'p2' });
      return sendJson({ tools: page2 });
    }

    if (msg.method === 'resources/list') {
      return sendJson({ resources: [{ uri: 'http-memo://doc1', name: 'Doc 1', mimeType: 'text/plain' }] });
    }
    if (msg.method === 'resources/read') {
      return sendJson({ contents: [{ uri: msg.params.uri, mimeType: 'text/plain', text: 'HTTP-RES-OK' }] });
    }
    if (msg.method === 'prompts/list') {
      return sendJson({ prompts: [{ name: 'http_prompt', description: 'Prompt' }] });
    }
    if (msg.method === 'prompts/get') {
      return sendJson({ messages: [{ role: 'user', content: { type: 'text', text: 'HTTP-PROMPT-OK' } }] });
    }

    if (msg.method === 'tasks/get') {
      const t = tasks.get(msg.params.taskId);
      if (!t) return sendErr(-32602, 'Unknown task');
      if (t.status === 'working' && Date.now() >= t.readyAt) {
        t.status = 'completed';
        t.result = { content: [{ type: 'text', text: `http-task:${t.label}` }], structuredContent: { label: t.label }, isError: false };
      }
      return sendJson(protocol === '2026-07-28' ? { resultType: 'complete', task: t } : t);
    }

    if (msg.method === 'tasks/cancel') {
      const t = tasks.get(msg.params.taskId);
      if (!t) return sendErr(-32602, 'Unknown task');
      t.status = 'cancelled';
      cancelledTasks.push(t.taskId);
      return sendJson({ resultType: 'complete', task: t });
    }

    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (name === 'http_echo') {
        if (protocol !== '2026-07-28' && msg.params?._meta?.progressToken) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'Mcp-Session-Id': 'http-25-sess' });
          res.write(
            'data: ' +
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progressToken: msg.params._meta.progressToken, progress: 50, total: 100 }
              }) +
              '\n\n'
          );
          res.write(
            'data: ' +
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/message',
                params: { level: 'info', data: 'http-log-line' }
              }) +
              '\n\n'
          );
          return res.end(
            'data: ' +
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: `http-echo:${args.q}` }], structuredContent: { q: args.q }, isError: false }
              }) +
              '\n\n'
          );
        }
        return sendJson({ content: [{ type: 'text', text: `http-echo:${args.q}` }], structuredContent: { q: args.q }, isError: false });
      }
      if (name === 'http_screenshot') {
        return sendJson({ content: [{ type: 'image', mimeType: 'image/png', data: ONE_PIXEL_PNG }], isError: false });
      }
      if (name === 'http_slow_task' && protocol === '2026-07-28' && tasksEnabled) {
        const taskId = `httptask_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
        const task = {
          taskId,
          status: 'working',
          pollIntervalMs: 25,
          ttlMs: 30000,
          readyAt: Date.now() + Math.max(25, Number(args.delayMs) || 60),
          label: args.label || 'http'
        };
        tasks.set(taskId, task);
        return sendJson({ resultType: 'task', task });
      }
      return sendErr(-32601, `Unknown tool ${name}`);
    }

    return sendErr(-32601, `Unknown method ${msg.method}`);
  });

  return {
    seenHeaders,
    seenMethods,
    cancelledTasks,
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return `http://127.0.0.1:${server.address().port}/mcp`;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

function startLegacySseMcpFixture() {
  let sseRes = null;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: endpoint\ndata: /messages\n\n');
      sseRes = res;
      req.on('close', () => { sseRes = null; });
      return;
    }
    if (req.method === 'POST' && req.url === '/messages') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const msg = JSON.parse(raw);
      res.writeHead(202).end();
      if (msg.id === undefined || !sseRes) return;
      let result;
      if (msg.method === 'initialize') {
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'legacy-sse', version: '1.0.0' } };
      } else if (msg.method === 'tools/list') {
        result = { tools: [{ name: 'sse_ping', description: 'Ping over legacy SSE', inputSchema: { type: 'object' } }] };
      } else if (msg.method === 'tools/call') {
        result = { content: [{ type: 'text', text: 'legacy-sse-pong' }], isError: false };
      }
      sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  return {
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return `http://127.0.0.1:${server.address().port}/sse`;
    },
    async close() {
      try { sseRes?.end(); } catch {}
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

function startGateway(dataDir, workspace, noniUrl) {
  const child = spawn(process.execPath, [resolve('packages/gateway/src/server.mjs')], {
    cwd: resolve('.'),
    windowsHide: true,
    env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_WORKSPACE: workspace, KUTTER_NONI_URL: noniUrl },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let seq = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.resolve(msg);
      }
    } catch {}
  });
  const rpcRaw = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error('RPC timeout: ' + method));
      }, 20000);
      timer.unref();
      pending.set(id, { resolve: msg => { clearTimeout(timer); res(msg); } });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  const rpc = async (method, params = {}) => {
    const msg = await rpcRaw(method, params);
    if (!msg.ok) throw new Error(msg.error);
    return msg.result;
  };
  const close = async () => {
    child.stdin.end();
    await new Promise(ok => {
      if (child.exitCode !== null) return ok();
      const t = setTimeout(() => { child.kill(); ok(); }, 4000);
      t.unref();
      child.once('exit', () => { clearTimeout(t); ok(); });
    });
  };
  return { rpc, rpcRaw, close };
}

test('P06-1: MCP 2026-07-28 stdio & Streamable HTTP — server/discover, _meta, modern headers, pagination, resources, prompts, Tasks (get/update/cancel), catalog invalidation', async () => {
  const httpSrv = startHttpMcpFixture({ protocol: '2026-07-28', tasksEnabled: true });
  const httpUrl = await httpSrv.start();

  const registry = new McpRegistry({
    endpoints: [
      {
        id: 'stdio26',
        transport: 'stdio',
        command: process.execPath,
        args: [P06_STDIO_FIXTURE, '--protocol=2026-07-28'],
        protocolVersion: MCP_VERSION_2026
      },
      {
        id: 'http26',
        transport: 'http',
        url: httpUrl,
        protocolVersion: 'auto'
      }
    ],
    enforceExecutableAllowlist: true,
    authorize: async () => true
  });

  try {
    // 1. stdio 2026-07-28: server/discover + negotiated tasks extension
    const sStart = await registry.start('stdio26');
    assert.equal(sStart.protocolVersion, '2026-07-28');
    assert.equal(sStart.tasksMode, '2026-07-28');

    // Paginated tools/list (2 pages merged)
    const sTools = await registry.listTools('stdio26');
    assert.ok(sTools.some(t => t.name === 'echo'));
    assert.ok(sTools.some(t => t.name === 'slow_task'));
    assert.ok(sTools.some(t => t.name === 'synthetic_screenshot'));

    // Echo with structuredContent, resource, synthetic PNG image, and isError
    const echoRes = await registry.callTool('stdio26', 'echo', { text: 'hello26' });
    assert.equal(echoRes.content[0].text, 'echo:hello26');
    assert.deepEqual(echoRes.structuredContent, { echoed: 'hello26', protocol: '2026-07-28' });
    assert.equal(echoRes.isError, false);

    const shotRes = await registry.callTool('stdio26', 'synthetic_screenshot', { label: 'ui' });
    assert.ok(shotRes.content.some(c => c.type === 'image' && c.mimeType === 'image/png'));

    const failRes = await registry.callTool('stdio26', 'failing_tool', { reason: 'expected-err' });
    assert.equal(failRes.isError, true);
    assert.match(failRes.content[0].text, /expected-err/);

    // Paginated resources/list + read + prompts/list + get
    const resources = await registry.listResources('stdio26');
    assert.deepEqual(resources.map(r => r.uri), ['memo://alpha', 'memo://beta']);
    const alpha = await registry.readResource('stdio26', 'memo://alpha');
    assert.equal(alpha.contents[0].text, 'ALPHA-RESOURCE-77');
    const prompts = await registry.listPrompts('stdio26');
    assert.equal(prompts[0].name, 'audit_hint');
    const promptVal = await registry.getPrompt('stdio26', 'audit_hint', { target: 'p06' });
    assert.match(promptVal.messages[0].content.text, /Audit target: p06/);

    // Catalog invalidation via notifications/tools/list_changed
    await registry.callTool('stdio26', 'echo', { text: '__BUMP_CATALOG__' });
    await new Promise(r => setTimeout(r, 40));
    const refreshedTools = await registry.listTools('stdio26');
    assert.ok(refreshedTools.some(t => t.name === 'dynamic_tool_v2'));

    // Tasks 2026-07-28: working -> input_required -> tasks/update -> completed
    const taskUpdates = [];
    const taskRes = await registry.callTool(
      'stdio26',
      'slow_task',
      { delayMs: 30, requireInput: true, value: 't26' },
      {
        onTaskUpdate: t => taskUpdates.push(t.status),
        onTaskInput: async () => ({ confirmToken: 'USER-ACK-42' })
      }
    );
    assert.equal(taskRes.taskStatus, 'completed');
    assert.equal(taskRes.content[0].text, 'task-done:t26:USER-ACK-42');
    assert.ok(taskUpdates.includes('working'));
    assert.ok(taskUpdates.includes('input_required'));
    assert.ok(taskUpdates.includes('completed'));

    // 2. Streamable HTTP 2026-07-28: modern headers (Mcp-Method, Mcp-Name, NO Mcp-Session-Id, NO initialize)
    const hStart = await registry.start('http26');
    assert.equal(hStart.protocolVersion, '2026-07-28');
    assert.equal(hStart.tasksMode, '2026-07-28');
    assert.equal(httpSrv.seenMethods.includes('initialize'), false, '2026-07-28 must NOT mix initialize');
    assert.equal(httpSrv.seenMethods.includes('server/discover'), true);

    const hTools = await registry.listTools('http26');
    assert.equal(hTools.length, 3);
    const hTaskRes = await registry.callTool('http26', 'http_slow_task', { delayMs: 40, label: 'fast-http' });
    assert.equal(hTaskRes.content[0].text, 'http-task:fast-http');

    // Verify modern routing headers: Mcp-Method and Mcp-Name == taskId on tasks/get
    const taskGetHeader = httpSrv.seenHeaders.find(h => h.method === 'tasks/get');
    assert.ok(taskGetHeader);
    assert.equal(taskGetHeader.version, '2026-07-28');
    assert.equal(taskGetHeader.mcpMethod, 'tasks/get');
    assert.equal(taskGetHeader.mcpName, hTaskRes.taskId);
    assert.equal(taskGetHeader.sessionId, undefined);

    // Tasks cancellation on HTTP via AbortSignal -> sends tasks/cancel (with Mcp-Name == taskId)
    const ac = new AbortController();
    await assert.rejects(
      () =>
        registry.callTool(
          'http26',
          'http_slow_task',
          { delayMs: 4000, label: 'to-cancel' },
          {
            signal: ac.signal,
            onTaskUpdate: t => {
              if (t.status === 'working' && !ac.signal.aborted) ac.abort();
            }
          }
        ),
      err => err?.code === 'CANCELLED' && /cancel/i.test(err.message)
    );
    assert.ok(httpSrv.cancelledTasks.length >= 1, 'Aborting 2026-07-28 task must send tasks/cancel');
    assert.equal(httpSrv.seenMethods.includes('notifications/cancelled'), false, '2026-07-28 tasks must NOT use notifications/cancelled');
  } finally {
    await registry.stop('stdio26');
    await registry.stop('http26');
    await httpSrv.close();
  }
});

test('P06-2: MCP 2025-11-25 stdio/HTTP progress, logs, cancellation, 2025 tasks compat, legacy SSE compat, and disconnect handling', async () => {
  const http25 = startHttpMcpFixture({ protocol: '2025-11-25', tasksEnabled: false });
  const http25Url = await http25.start();
  const legacySse = startLegacySseMcpFixture();
  const legacySseUrl = await legacySse.start();

  const registry = new McpRegistry({
    endpoints: [
      {
        id: 'stdio25-notask',
        transport: 'stdio',
        command: process.execPath,
        args: [P06_STDIO_FIXTURE, '--protocol=2025-11-25', '--tasks=false'],
        protocolVersion: 'auto'
      },
      {
        id: 'stdio25-tasks',
        transport: 'stdio',
        command: process.execPath,
        args: [P06_STDIO_FIXTURE, '--protocol=2025-11-25', '--tasks=true'],
        protocolVersion: MCP_VERSION_2025
      },
      {
        id: 'http25',
        transport: 'http',
        url: http25Url,
        protocolVersion: 'auto'
      },
      {
        id: 'legacy-sse',
        transport: 'sse',
        url: legacySseUrl,
        allowLegacySse: true,
        protocolVersion: MCP_VERSION_2025
      }
    ],
    enforceExecutableAllowlist: true,
    authorize: async () => true
  });

  try {
    // 1. Auto-negotiation falls back cleanly from server/discover -> initialize 2025-11-25 without tasks
    const s1 = await registry.start('stdio25-notask');
    assert.equal(s1.protocolVersion, '2025-11-25');
    assert.equal(s1.tasksMode, 'none');

    // Local async execution with progress + log notifications
    const progressEvents = [];
    const logEvents = [];
    const slowRes = await registry.callTool(
      'stdio25-notask',
      'slow_task',
      { delayMs: 40, value: 'local-async' },
      {
        onProgress: p => progressEvents.push(p),
        onLog: l => logEvents.push(l)
      }
    );
    assert.equal(slowRes.content[0].text, 'async-done:local-async');
    assert.ok(progressEvents.length >= 2);
    assert.ok(logEvents.some(l => String(l.data).includes('starting slow_task')));

    // Cancellation via AbortSignal on 2025-11-25 non-task call
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 25);
    await assert.rejects(
      () => registry.callTool('stdio25-notask', 'slow_task', { delayMs: 3000, value: 'abort-me' }, { signal: ac.signal }),
      err => err?.code === 'CANCELLED'
    );

    // Unexpected disconnect (process exits) cleanly rejects and marks server stopped
    await assert.rejects(() => registry.callTool('stdio25-notask', 'echo', { text: '__CRASH__' }), /exited|closed/i);
    await new Promise(r => setTimeout(r, 40));
    assert.equal((await registry.health('stdio25-notask')).status, 'stopped');

    // 2. 2025 experimental tasks compatibility ONLY when negotiated
    const s2 = await registry.start('stdio25-tasks');
    assert.equal(s2.protocolVersion, '2025-11-25');
    assert.equal(s2.tasksMode, '2025-11-25');
    const t25Res = await registry.callTool('stdio25-tasks', 'slow_task', { delayMs: 30, value: 'compat25' });
    assert.equal(t25Res.content[0].text, 'task-done:compat25');

    // 3. HTTP 2025-11-25 SSE reply forwards progress & log notifications
    const hStart = await registry.start('http25');
    assert.equal(hStart.protocolVersion, '2025-11-25');
    const httpProgress = [];
    const httpLogs = [];
    const hEcho = await registry.callTool(
      'http25',
      'http_echo',
      { q: 'sse-notif' },
      { onProgress: p => httpProgress.push(p), onLog: l => httpLogs.push(l) }
    );
    assert.equal(hEcho.content[0].text, 'http-echo:sse-notif');
    assert.equal(httpProgress.length, 1);
    assert.equal(httpLogs[0].data, 'http-log-line');

    // 4. Legacy SSE transport works ONLY with explicit allowLegacySse: true
    assert.throws(
      () => new McpRegistry({ endpoints: [{ id: 'no-flag', transport: 'sse', url: legacySseUrl }], authorize: () => true }),
      /allowLegacySse/
    );
    const sseStart = await registry.start('legacy-sse');
    assert.equal(sseStart.protocolVersion, '2025-11-25');
    const sseRes = await registry.callTool('legacy-sse', 'sse_ping', {});
    assert.equal(sseRes.content[0].text, 'legacy-sse-pong');
  } finally {
    await registry.stop('stdio25-notask');
    await registry.stop('stdio25-tasks');
    await registry.stop('http25');
    await registry.stop('legacy-sse');
    await http25.close();
    await legacySse.close();
  }
});

test('P06-3: Security, trust, allowlists, untrusted document rejection, and OAuth/Bearer token isolation outside logs & DB', async () => {
  // Descriptor security guards
  assert.throws(
    () => new McpRegistry({ endpoints: [{ id: 'doc', transport: 'stdio', command: 'node', args: [], origin: 'document' }], authorize: () => true }),
    /Untrusted document/
  );
  assert.throws(
    () => new McpRegistry({ endpoints: [{ id: 'sh', transport: 'stdio', command: 'powershell.exe', args: ['-c', 'echo 1'] }], authorize: () => true }),
    /shell executable is forbidden/
  );
  assert.throws(
    () => new McpRegistry({ endpoints: [{ id: 'unknown-bin', transport: 'stdio', command: 'C:\\evil\\tool.exe', args: [] }], enforceExecutableAllowlist: true, authorize: () => true }),
    /not allowlisted/
  );
  assert.throws(
    () => new McpRegistry({ endpoints: [{ id: 'ext', transport: 'http', url: 'https://unlisted.example.com/mcp' }], authorize: () => true }),
    /allowlisted HTTPS domain/
  );
  // Explicitly allowlisted HTTPS domain passes validation
  const httpsReg = new McpRegistry({
    endpoints: [{ id: 'ext-ok', transport: 'http', url: 'https://mcp.trusted.example/v1', allowedDomains: ['mcp.trusted.example'], secretRef: 'mcp_oauth_token' }],
    authorize: () => false
  });
  assert.equal(httpsReg.descriptors()[0].secretRef, 'mcp_oauth_token');

  // End-to-end secret isolation: Bearer token comes from secrets.local.json (config.setSecret), never leaks to SQLite/Inspector/context
  const SECRET_TOKEN = 'sk-fixture-not-a-credential-0000001';
  const httpAuth = startHttpMcpFixture({ protocol: '2026-07-28', expectedBearer: SECRET_TOKEN });
  const httpAuthUrl = await httpAuth.start();

  const root = await mkdtemp(join(tmpdir(), 'kutter-p06-secrets-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });

  const mockNoni = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise(ok => mockNoni.listen(0, '127.0.0.1', ok));
  const gw = startGateway(dataDir, workspace, `http://127.0.0.1:${mockNoni.address().port}`);

  try {
    const sess = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: sess.id, mode: 'execute', permission: 'auto' });

    // Reject untrusted document and raw token registrations
    const fromDoc = await gw.rpcRaw('integrations.mcp', {
      sessionId: sess.id,
      action: 'register',
      id: 'bad-doc',
      transport: 'http',
      url: httpAuthUrl,
      fromDocument: true,
      approved: true
    });
    assert.equal(fromDoc.ok, false);
    assert.match(fromDoc.error, /Untrusted document/);

    const rawTok = await gw.rpcRaw('integrations.mcp', {
      sessionId: sess.id,
      action: 'register',
      id: 'bad-tok',
      transport: 'http',
      url: httpAuthUrl,
      token: SECRET_TOKEN,
      approved: true
    });
    assert.equal(rawTok.ok, false);
    assert.match(rawTok.error, /secretRef/);

    // Store token securely via config.setSecret and bind by secretRef
    await gw.rpc('config.setSecret', { name: 'mcp_auth_fixture', value: SECRET_TOKEN });
    await gw.rpc('integrations.mcp', {
      sessionId: sess.id,
      action: 'register',
      id: 'authsrv',
      transport: 'http',
      url: httpAuthUrl,
      protocolVersion: '2026-07-28',
      secretRef: 'mcp_auth_fixture',
      approved: true
    });
    const started = await gw.rpc('integrations.mcp', { sessionId: sess.id, action: 'start', id: 'authsrv', approved: true });
    assert.equal(started.protocolVersion, '2026-07-28');
    assert.ok(httpAuth.seenHeaders.every(h => h.auth === `Bearer ${SECRET_TOKEN}`));

    const echo = await gw.rpc('integrations.mcp', {
      sessionId: sess.id,
      action: 'call',
      id: 'authsrv',
      name: 'http_echo',
      args: { q: 'secure' },
      approved: true
    });
    assert.equal(echo.content[0].text, 'http-echo:secure');

    // Verify SECRET_TOKEN NEVER appears in Inspector events or integration-v05.sqlite
    const events = await gw.rpc('inspector.events', { sessionId: sess.id, limit: 100 });
    assert.equal(JSON.stringify(events).includes(SECRET_TOKEN), false, 'Secret token must never leak into Inspector events');
    const dbBytes = await readFile(join(dataDir, 'integration-v05.sqlite'));
    assert.equal(dbBytes.includes(Buffer.from(SECRET_TOKEN)), false, 'Secret token must never be persisted in integration-v05.sqlite');
  } finally {
    await gw.close();
    await new Promise(ok => mockNoni.close(ok));
    await httpAuth.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P06-4: AgentLoop + V08.1 full MCP integration (stdio 2026-07-28 Tasks + HTTP untrusted annotations + image/error/invalid tool)', async () => {
  const httpUntrusted = startHttpMcpFixture({ protocol: '2026-07-28', untrustedAnnotations: true });
  const httpUntrustedUrl = await httpUntrusted.start();

  const root = await mkdtemp(join(tmpdir(), 'kutter-p06-agentloop-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'ws.txt'), 'WS-P06', 'utf8');

  const modelRequests = [];
  const mockNoni = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'fixture/p06-agent', owned_by: 'fixture', capabilities: { tools: true, streamUsage: true, contextWindow: 128000 } }]
        })
      );
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      modelRequests.push(body);
      const lastUser = [...body.messages].reverse().find(m => m.role === 'user');
      const userText = String(lastUser?.content || '');
      const lastUserIdx = body.messages.lastIndexOf(lastUser);
      const toolMsgs = body.messages.slice(lastUserIdx + 1).filter(m => m.role === 'tool');

      const replyJson = (content, toolCalls = null) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: toolCalls
                  ? {
                      role: 'assistant',
                      content: null,
                      tool_calls: toolCalls.map(tc => ({
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) }
                      }))
                    }
                  : { role: 'assistant', content },
                finish_reason: toolCalls ? 'tool_calls' : 'stop'
              }
            ]
          })
        );
      };

      if (userText.includes('PLAN-RO-MCP')) {
        if (toolMsgs.length === 0) {
          // Model calls verified read-only stdio MCP tool + tries untrusted readOnlyHint HTTP tool + tries destructive tool
          return replyJson(null, [
            { id: 'c_ro_ok', name: 'mcp__stdsrv__read_note', args: { key: 'alpha' } },
            { id: 'c_untrusted_hint', name: 'mcp__untrusted__http_echo', args: { q: 'bypass' } },
            { id: 'c_destructive', name: 'mcp__untrusted__http_wipe', args: {} }
          ]);
        }
        const results = Object.fromEntries(toolMsgs.map(m => [m.tool_call_id, JSON.parse(m.content)]));
        return replyJson(
          `ro=${results.c_ro_ok.status}:${results.c_ro_ok.data?.content?.[0]?.text}|hint=${results.c_untrusted_hint.status}|destr=${results.c_destructive.status}`
        );
      }

      if (userText.includes('AUTO-MCP-TASKS-AND-ERRORS')) {
        if (toolMsgs.length === 0) {
          return replyJson(null, [
            { id: 'c_task', name: 'mcp__stdsrv__slow_task', args: { delayMs: 30, value: 'loop-task' } },
            { id: 'c_shot', name: 'mcp__stdsrv__synthetic_screenshot', args: { label: 'loop' } },
            { id: 'c_err', name: 'mcp__stdsrv__failing_tool', args: { reason: 'bad-state' } },
            { id: 'c_missing', name: 'mcp__stdsrv__nonexistent_tool', args: {} }
          ]);
        }
        const results = Object.fromEntries(toolMsgs.map(m => [m.tool_call_id, JSON.parse(m.content)]));
        return replyJson(
          `task=${results.c_task.data?.content?.[0]?.text}|imgRef=${results.c_shot.artifactRefs?.[0]?.kind}|err=${results.c_err.status}:${results.c_err.error?.code}|missing=${results.c_missing.status}`
        );
      }

      if (userText.includes('AUTO-UNTRUSTED-APPROVAL')) {
        if (toolMsgs.length === 0) {
          return replyJson(null, [{ id: 'c_ask_mcp', name: 'mcp__untrusted__http_echo', args: { q: 'approved-call' } }]);
        }
        const r = JSON.parse(toolMsgs[0].content);
        return replyJson(`after-approval=${r.data?.content?.[0]?.text}`);
      }

      return replyJson('ok');
    }
    res.writeHead(404).end();
  });
  await new Promise(ok => mockNoni.listen(0, '127.0.0.1', ok));
  const gw = startGateway(dataDir, workspace, `http://127.0.0.1:${mockNoni.address().port}`);

  try {
    const sess = await gw.rpc('sessions.create', { workspace });

    // Register & start stdio 2026-07-28 (verified-readonly subset) + HTTP untrusted (annotations untrusted)
    await gw.rpc('integrations.mcp', {
      sessionId: sess.id,
      action: 'register',
      id: 'stdsrv',
      transport: 'stdio',
      command: process.execPath,
      args: [P06_STDIO_FIXTURE, '--protocol=2026-07-28'],
      protocolVersion: '2026-07-28',
      trust: 'verified-readonly',
      verifiedReadOnlyTools: ['echo', 'read_note', 'synthetic_screenshot', 'slow_task', 'failing_tool'],
      approved: true
    });
    const stdStarted = await gw.rpc('integrations.mcp', { sessionId: sess.id, action: 'start', id: 'stdsrv', approved: true });
    assert.equal(stdStarted.protocolVersion, '2026-07-28');
    assert.equal(stdStarted.tasksMode, '2026-07-28');

    await gw.rpc('integrations.mcp', {
      sessionId: sess.id,
      action: 'register',
      id: 'untrusted',
      transport: 'http',
      url: httpUntrustedUrl,
      protocolVersion: '2026-07-28',
      trust: 'untrusted',
      approved: true
    });
    await gw.rpc('integrations.mcp', { sessionId: sess.id, action: 'start', id: 'untrusted', approved: true });

    // 1. In plan+ask (and plan+auto): verified read-only MCP runs; untrusted readOnlyHint & destructiveHint are DENIED (policy_denied)
    await gw.rpc('sessions.setExecution', { sessionId: sess.id, mode: 'plan', permission: 'ask' });
    const roRes = await gw.rpc('chat.send', {
      sessionId: sess.id,
      model: 'fixture/p06-agent',
      text: 'PLAN-RO-MCP'
    });
    assert.equal(roRes.reply.content, 'ro=completed:note:alpha|hint=policy_denied|destr=policy_denied');
    // Malformed bad_schema_tool must never be exposed in tool catalog sent to model
    const exposedNames = (modelRequests[0].tools || []).map(t => t.function.name);
    assert.ok(exposedNames.includes('mcp__stdsrv__read_note'));
    assert.equal(exposedNames.includes('mcp__stdsrv__bad_schema_tool'), false);
    assert.equal(exposedNames.includes('mcp__untrusted__http_echo'), false, 'Untrusted MCP must be excluded in plan+readonly');

    // 2. In execute+auto: 2026-07-28 Tasks executes via AgentLoop, image artifactRef extracted, isError -> mcp_tool_error, unknown -> tool_unavailable
    await gw.rpc('sessions.setExecution', { sessionId: sess.id, mode: 'execute', permission: 'auto' });
    const taskLoopRes = await gw.rpc('chat.send', {
      sessionId: sess.id,
      model: 'fixture/p06-agent',
      text: 'AUTO-MCP-TASKS-AND-ERRORS'
    });
    assert.equal(
      taskLoopRes.reply.content,
      'task=task-done:loop-task|imgRef=mcp_image|err=error:mcp_tool_error|missing=tool_unavailable'
    );
    const mcpEvents = await gw.rpc('inspector.events', { sessionId: sess.id, limit: 100 });
    assert.ok(mcpEvents.some(e => e.stage === 'mcp' && e.detail?.input?.kind === 'mcp.task'));

    // 3. In execute+auto: untrusted MCP tool with readOnlyHint: true STILL requires explicit approval (V08.1 no annotation elevation)
    const blocked = await gw.rpc('chat.send', {
      sessionId: sess.id,
      model: 'fixture/p06-agent',
      text: 'AUTO-UNTRUSTED-APPROVAL'
    });
    assert.equal(blocked.loopStatus, 'blocked');
    assert.equal(blocked.stopReason, 'approval_required');
    const approvalId = blocked.pendingApprovals[0].approvalId;
    const confirmed = await gw.rpc('tools.confirm', { sessionId: sess.id, id: approvalId, approved: true });
    assert.equal(confirmed.status, 'completed');
    assert.equal(confirmed.output.content[0].text, 'http-echo:approved-call');

    // 4. mcp.list exposes full runtime status
    const listed = await gw.rpc('mcp.list', { sessionId: sess.id });
    assert.equal(listed.endpoints.length, 2);
    assert.ok(listed.endpoints.some(e => e.id === 'stdsrv' && e.transport === 'stdio' && e.protocolVersion === '2026-07-28' && e.tasksMode === '2026-07-28'));
  } finally {
    await gw.close();
    await new Promise(ok => mockNoni.close(ok));
    await httpUntrusted.close();
    await rm(root, { recursive: true, force: true });
  }
});
