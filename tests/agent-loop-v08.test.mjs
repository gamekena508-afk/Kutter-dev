import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';

function startMockNoni() {
  const requests = [];
  let mode = 'text';
  let holdResponses = [];

  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/tool-model',
              owned_by: 'fixture',
              capabilities: {
                tools: true,
                vision: true,
                reasoning: true,
                thinkingFormat: 'openai',
                streamUsage: true,
                contextWindow: 128000,
                maxOutput: 16384
              }
            },
            {
              id: 'fixture/text-only-model',
              owned_by: 'fixture',
              capabilities: {
                tools: false,
                vision: false,
                reasoning: false,
                contextWindow: 64000,
                maxOutput: 8192
              }
            },
            {
              id: 'fixture/critic-model',
              owned_by: 'fixture',
              capabilities: { tools: false, vision: false, reasoning: false }
            }
          ]
        })
      );
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const parsed = JSON.parse(raw);
      requests.push({
        model: parsed.model,
        stream: Boolean(parsed.stream),
        keys: Object.keys(parsed),
        toolsCount: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
        toolNames: Array.isArray(parsed.tools) ? parsed.tools.map(t => t.function?.name || t.name) : [],
        toolChoice: parsed.tool_choice ?? null,
        roles: parsed.messages.map(m => m.role),
        messages: parsed.messages
      });

      const lastMsg = parsed.messages.at(-1);
      const lastUser = [...parsed.messages].reverse().find(m => m.role === 'user');
      const lastText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');

      if (mode === 'slow_sse' && parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ model: parsed.model, choices: [{ delta: { content: 'PARCIAL' } }] }) + '\n\n');
        holdResponses.push(res);
        req.on('close', () => {
          holdResponses = holdResponses.filter(r => r !== res);
        });
        return;
      }

      if (mode === 'tool_sse' && parsed.stream && lastMsg?.role !== 'tool') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: ' +
            JSON.stringify({
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [{ index: 0, id: 'call_sse_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }]
                  },
                  finish_reason: null
                }
              ]
            }) +
            '\n\n'
        );
        res.write(
          'data: ' +
            JSON.stringify({
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: '"fixture.txt"}' } }]
                  },
                  finish_reason: 'tool_calls'
                }
              ]
            }) +
            '\n\n'
        );
        res.end('data: [DONE]\n\n');
        return;
      }

      if (mode === 'tool_json' && lastMsg?.role !== 'tool') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            model: parsed.model,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_json_1',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'fixture.txt' }) }
                    }
                  ]
                },
                finish_reason: 'tool_calls'
              }
            ],
            usage: { prompt_tokens: 25, completion_tokens: 12, total_tokens: 37 }
          })
        );
      }

      let toolObserved = null;
      if (lastMsg?.role === 'tool') {
        try {
          const parsedTool = JSON.parse(lastMsg.content);
          toolObserved = parsedTool?.data ?? null;
        } catch {}
      }

      const replyText =
        toolObserved !== null
          ? `observed:${toolObserved}`
          : parsed.model === 'fixture/critic-model' && lastText.includes('Independently review')
            ? JSON.stringify({ accepted: true, reason: 'fixture review ok' })
            : `reply from ${parsed.model}`;

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ model: parsed.model, choices: [{ delta: { content: replyText } }] }) + '\n\n');
        res.write(
          'data: ' +
            JSON.stringify({
              model: parsed.model,
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }
            }) +
            '\n\n'
        );
        return res.end('data: [DONE]\n\n');
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: parsed.model,
          choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }
        })
      );
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return {
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return 'http://127.0.0.1:' + server.address().port;
    },
    setMode(next) {
      mode = next;
    },
    get requests() {
      return requests;
    },
    async close() {
      for (const r of holdResponses) {
        try { r.destroy(); } catch {}
      }
      holdResponses = [];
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
      }, 15000);
      timer.unref();
      pending.set(id, {
        resolve: msg => {
          clearTimeout(timer);
          res(msg);
        }
      });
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
      if (child.exitCode !== null) ok();
      else child.once('exit', ok);
    });
  };
  return { rpc, rpcRaw, close };
}

function startMockMcpHttp() {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw);
    const version = req.headers['mcp-protocol-version'] || '2025-06-18';
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202, { 'Mcp-Session-Id': 'mcp-fixture-sess' });
      return res.end('');
    }
    res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': 'mcp-fixture-sess' });
    if (msg.method === 'initialize') {
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: 'p00-mcp-fixture', version: '1.0.0' }
          }
        })
      );
    }
    if (msg.method === 'tools/list') {
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'echo_read',
                description: 'Read-only echo fixture tool',
                inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
              }
            ]
          }
        })
      );
    }
    if (msg.method === 'tools/call') {
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'echo:' + (msg.params?.arguments?.q || '') }] }
        })
      );
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } }));
  });
  return {
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return 'http://127.0.0.1:' + server.address().port + '/mcp';
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

test('P00/P02 integration: chat sends filtered tools, resolves tool-only JSON & SSE, records real toolCalls, preserves P10 inspector baseline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p00-loop-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'fixture.txt'), 'KUTTER-READ-731', 'utf8');

  const noni = startMockNoni();
  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'auto' });

    // 1. Plain chat.send now sends effective filtered tools when model advertises tools:true
    const plain = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Read fixture.txt using a tool'
    });
    assert.equal(plain.reply.content, 'reply from fixture/tool-model');
    assert.equal(plain.toolCalls, 0);
    const plainReq = noni.requests.at(-1);
    assert.equal(plainReq.toolsCount, 23);
    assert.equal(plainReq.toolChoice, 'auto');
    for (const required of ['read_file', 'write_file', 'edit_file', 'apply_patch', 'run_script', 'run_command', 'run_test', 'screenshot', 'analyze_image', 'list_files', 'find_files', 'search_text', 'read_logs', 'search_logs', 'web_search', 'web_fetch', 'git_status', 'git_diff', 'compare_files', 'lint', 'typecheck', 'build', 'verify']) {
      assert.ok(plainReq.toolNames.includes(required), `Expected native tool ${required}`);
    }

    // 2. Tool-only JSON response executes real read_file and concludes with file content
    noni.setMode('tool_json');
    const toolJson = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Read fixture.txt now'
    });
    assert.equal(toolJson.reply.content, 'observed:KUTTER-READ-731');
    assert.equal(toolJson.toolCalls, 1);
    assert.equal(toolJson.steps, 2);
    assert.ok(noni.requests.at(-1).roles.includes('tool'));

    // 3. Telemetry records real toolCalls count (D03 resolved)
    const summary = await gw.rpc('telemetry.summary');
    assert.equal(summary.completions, 2);
    assert.equal(summary.toolCalls, 1);
    const db = new DatabaseSync(join(dataDir, 'topic3-telemetry.sqlite'));
    try {
      const row = db.prepare('SELECT tool_calls, status FROM calls ORDER BY seq DESC LIMIT 1').get();
      assert.equal(row.status, 'completed');
      assert.equal(row.tool_calls, 1);
    } finally {
      db.close();
    }

    // 4. Streaming chat.start receiving JSON fallback tool-only executes tool and completes
    let job = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Stream tool-only JSON fallback'
    });
    for (let i = 0; i < 60 && ['queued', 'running', 'waiting_tool'].includes(job.state); i++) {
      await new Promise(r => setTimeout(r, 50));
      job = await gw.rpc('chat.poll', { sessionId: session.id, id: job.id });
    }
    assert.equal(job.state, 'completed');
    assert.equal(job.text, 'observed:KUTTER-READ-731');
    assert.equal(job.toolCalls, 1);

    // 5. Streaming chat.start receiving SSE fragmented delta.tool_calls executes tool and completes
    noni.setMode('tool_sse');
    job = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Stream tool-only SSE'
    });
    for (let i = 0; i < 60 && ['queued', 'running', 'waiting_tool'].includes(job.state); i++) {
      await new Promise(r => setTimeout(r, 50));
      job = await gw.rpc('chat.poll', { sessionId: session.id, id: job.id });
    }
    assert.equal(job.state, 'completed');
    assert.equal(job.text, 'observed:KUTTER-READ-731');
    assert.equal(job.toolCalls, 1);
    assert.equal(noni.requests.at(-1).stream, true);
    assert.equal(noni.requests.at(-1).toolsCount, 23);

    // 6. P10 (D08 resolved): backend enforces max 200, UI uses valid limit <= 200 and cursor pagination works
    const badLimit = await gw.rpcRaw('inspector.events', { sessionId: session.id, limit: 250 });
    assert.equal(badLimit.ok, false);
    assert.match(badLimit.error, /Invalid event limit/);
    const okLimit = await gw.rpc('inspector.events', { sessionId: session.id, limit: 200 });
    assert.ok(Array.isArray(okLimit) && okLimit.length > 0);
    const page1 = await gw.rpc('inspector.eventsPage', { sessionId: session.id, limit: 3 });
    assert.ok(Array.isArray(page1.items) && page1.items.length > 0);

    const inspectorUi = await readFile(resolve('apps/desktop/src/inspector-v04.tsx'), 'utf8');
    assert.equal(inspectorUi.includes('limit: 250'), false, 'D08 resolved: inspector-v04.tsx must not request limit: 250');
    assert.ok(inspectorUi.includes('inspector.eventsPage'), 'inspector-v04.tsx must use cursor pagination');
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P00 runtime audit: session isolation, model switch, history, attachments (text & vision), and streaming cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p00-session-'));
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  const dataDir = join(root, 'state');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(join(wsA, 'only-a.txt'), 'SECRET-A', 'utf8');
  await writeFile(join(wsB, 'only-b.txt'), 'SECRET-B', 'utf8');

  const noni = startMockNoni();
  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, wsA, noniUrl);

  try {
    const sA = await gw.rpc('sessions.create', { workspace: wsA });
    const sB = await gw.rpc('sessions.create', { workspace: wsB });
    await gw.rpc('sessions.setExecution', { sessionId: sA.id, mode: 'execute', permission: 'auto' });
    await gw.rpc('sessions.setExecution', { sessionId: sB.id, mode: 'plan', permission: 'ask' });

    // Workspace & policy isolation between sessions
    assert.deepEqual(await gw.rpc('sessions.execution', { sessionId: sA.id }), { mode: 'execute', permission: 'auto' });
    assert.deepEqual(await gw.rpc('sessions.execution', { sessionId: sB.id }), { mode: 'plan', permission: 'ask' });
    const readA = await gw.rpc('tools.prepare', { sessionId: sA.id, name: 'read_file', args: { path: 'only-a.txt' } });
    assert.equal(readA.output, 'SECRET-A');
    const crossRead = await gw.rpcRaw('tools.prepare', { sessionId: sB.id, name: 'read_file', args: { path: 'only-a.txt' } });
    assert.equal(crossRead.ok, false);

    // Multi-turn history + model switch on session A
    await gw.rpc('chat.send', { sessionId: sA.id, model: 'fixture/tool-model', text: 'Turno 1 inicial' });
    await gw.rpc('chat.send', { sessionId: sA.id, model: 'fixture/text-only-model', text: 'Turno 2 com outro modelo' });
    const turn2Req = noni.requests.at(-1);
    assert.equal(turn2Req.model, 'fixture/text-only-model');
    assert.ok(turn2Req.messages.some(m => m.role === 'user' && m.content === 'Turno 1 inicial'));
    assert.ok(turn2Req.messages.some(m => m.role === 'assistant' && m.content === 'reply from fixture/tool-model'));
    assert.equal((await gw.rpc('sessions.messages', { sessionId: sA.id })).length, 4);
    assert.equal((await gw.rpc('sessions.messages', { sessionId: sB.id })).length, 0);

    // Text attachment upload & prompt injection
    const textUpload = await gw.rpc('attachments.upload', {
      sessionId: sA.id,
      name: 'note.txt',
      mime: 'text/plain',
      dataBase64: Buffer.from('ANEXO-TEXTO-P00', 'utf8').toString('base64')
    });
    await gw.rpc('chat.send', {
      sessionId: sA.id,
      model: 'fixture/text-only-model',
      text: 'Leia o anexo',
      attachments: [textUpload.path]
    });
    const textAttachReq = noni.requests.at(-1);
    assert.ok(String(textAttachReq.messages.at(-1).content).includes('ANEXO-TEXTO-P00'));

    // Image attachment: rejected on non-vision route, accepted on vision route
    const imgUpload = await gw.rpc('attachments.upload', {
      sessionId: sA.id,
      name: 'pixel.png',
      mime: 'image/png',
      dataBase64: ONE_PIXEL_PNG_BASE64
    });
    const noVision = await gw.rpcRaw('chat.send', {
      sessionId: sA.id,
      model: 'fixture/text-only-model',
      text: 'Descreva a imagem',
      attachments: [imgUpload.path]
    });
    assert.equal(noVision.ok, false);
    assert.match(noVision.error, /vision capability/);

    await gw.rpc('chat.send', {
      sessionId: sA.id,
      model: 'fixture/tool-model',
      text: 'Descreva a imagem',
      attachments: [imgUpload.path]
    });
    const imgReq = noni.requests.at(-1);
    assert.ok(Array.isArray(imgReq.messages.at(-1).content));
    assert.ok(imgReq.messages.at(-1).content.some(part => part.type === 'image_url'));

    // Streaming cancellation does not save partial assistant message
    const countBeforeCancel = (await gw.rpc('sessions.messages', { sessionId: sA.id })).length;
    noni.setMode('slow_sse');
    const started = await gw.rpc('chat.start', {
      sessionId: sA.id,
      model: 'fixture/tool-model',
      text: 'Mensagem longa para cancelar'
    });
    let polled = started;
    for (let i = 0; i < 40 && !polled.text.includes('PARCIAL'); i++) {
      await new Promise(r => setTimeout(r, 40));
      polled = await gw.rpc('chat.poll', { sessionId: sA.id, id: started.id });
    }
    assert.ok(polled.text.includes('PARCIAL'));
    await gw.rpc('chat.cancel', { sessionId: sA.id, id: started.id });
    for (let i = 0; i < 40 && polled.state === 'running'; i++) {
      await new Promise(r => setTimeout(r, 40));
      polled = await gw.rpc('chat.poll', { sessionId: sA.id, id: started.id });
    }
    assert.equal(polled.state, 'cancelled');
    const msgsAfterCancel = await gw.rpc('sessions.messages', { sessionId: sA.id });
    // User message was recorded, cancelled partial assistant reply was not
    assert.equal(msgsAfterCancel.length, countBeforeCancel + 1);
    assert.equal(msgsAfterCancel.at(-1).role, 'user');
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P00/P09 runtime audit: AgentStudio uses AgentLoop with scoped read-only tools (D07 resolved), MCP read-only blocked in plan, OpenCode health non-concurrent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p00-studio-mcp-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'fixture.txt'), 'P00', 'utf8');

  const noni = startMockNoni();
  const noniUrl = await noni.start();
  const mcpServer = startMockMcpHttp();
  const mcpUrl = await mcpServer.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    // OpenCode inventory check via status RPC (never throws Windows EINVAL)
    const status = await gw.rpc('status');
    assert.equal(typeof status.opencode?.available, 'boolean');

    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'auto' });

    // P09 (D07 resolved): AgentStudio default investigator runs via AgentLoop with read-only tools only (never write/exec)
    const mission = await gw.rpc('agents.create', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      critic: 'fixture/critic-model',
      tasks: [{ task: 'Auditar fixture.txt' }]
    });
    await gw.rpc('agents.start', { sessionId: session.id, id: mission.id });
    let listed;
    for (let i = 0; i < 60; i++) {
      listed = await gw.rpc('agents.list', { sessionId: session.id });
      const current = listed.missions.find(m => m.id === mission.id);
      if (current && !current.running && current.jobs.every(j => j.state === 'accepted' || j.state === 'failed')) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const agentPromptReq = noni.requests.find(r => r.model === 'fixture/tool-model');
    assert.ok(agentPromptReq, 'Expected AgentStudio investigator call');
    assert.ok(agentPromptReq.toolsCount > 0, 'Investigator subagent must receive read-only tools');
    assert.ok(agentPromptReq.toolNames.includes('read_file'), 'Investigator must receive read_file');
    assert.equal(agentPromptReq.toolNames.includes('write_file'), false, 'Read-only investigator must never receive write_file');
    assert.equal(agentPromptReq.toolNames.includes('run_script'), false, 'Read-only investigator must never receive run_script');
    const agentEvents = listed.items.filter(e => e.detail?.input?.missionId === mission.id && Array.isArray(e.detail?.input?.tools));
    assert.ok(agentEvents.some(e => e.detail.input.permissions === 'readonly' && e.detail.input.tools.includes('read_file')));

    // MCP HTTP baseline: works manually in execute+auto, but read-only MCP tool is denied in plan+readonly
    await gw.rpc('integrations.mcp', { sessionId: session.id, action: 'register', id: 'p00mcp', url: mcpUrl, approved: true });
    await gw.rpc('integrations.mcp', { sessionId: session.id, action: 'start', id: 'p00mcp', approved: true });
    const tools = await gw.rpc('integrations.mcp', { sessionId: session.id, action: 'tools', id: 'p00mcp' });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'echo_read');

    const okCall = await gw.rpc('integrations.mcp', {
      sessionId: session.id,
      action: 'call',
      id: 'p00mcp',
      name: 'echo_read',
      args: { q: 'hello' },
      approved: true
    });
    assert.equal(okCall.content[0].text, 'echo:hello');

    // With MCP running in execute+auto, chat.send exposes unified native + MCP tools under effective policy
    await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/tool-model', text: 'Use MCP echo_read' });
    const mcpChatReq = noni.requests.at(-1);
    assert.ok(mcpChatReq.toolNames.includes('mcp__p00mcp__echo_read'));
    assert.ok(mcpChatReq.toolNames.includes('read_file'));

    // Switching to plan+ask blocks manual MCP call via mutate() AND excludes unverified MCP from chat catalog
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'ask' });
    await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/tool-model', text: 'Plan only' });
    const roChatReq = noni.requests.at(-1);
    assert.equal(roChatReq.toolNames.includes('mcp__p00mcp__echo_read'), false);
    assert.equal(roChatReq.toolNames.includes('write_file'), false);
    assert.ok(roChatReq.toolNames.includes('read_file'));
    const blockedMcp = await gw.rpcRaw('integrations.mcp', {
      sessionId: session.id,
      action: 'call',
      id: 'p00mcp',
      name: 'echo_read',
      args: { q: 'blocked' },
      approved: true
    });
    assert.equal(blockedMcp.ok, false);
    assert.match(blockedMcp.error, /Execution policy forbids external action/);
  } finally {
    await gw.close();
    await mcpServer.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P00/P02 runtime audit: web-local origin security, root isolation, and filtered tools over HTTP RPC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p00-web-'));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(workspace, 'demo.txt'), 'WEB-P00', 'utf8');

  const noni = startMockNoni();
  const noniUrl = await noni.start();

  const web = spawn(
    process.execPath,
    [resolve('scripts/web-local.mjs'), '--production', '--no-open', '--port', '0', '--workspace', workspace],
    {
      cwd: resolve('.'),
      windowsHide: true,
      env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_NONI_URL: noniUrl },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  let stderr = '';
  web.stderr.on('data', d => { stderr += d.toString(); });

  try {
    const readyUrl = await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('web-local timeout: ' + stderr)), 20000);
      createInterface({ input: web.stdout }).on('line', line => {
        if (line.startsWith('KUTTER_WEB_READY ')) {
          clearTimeout(timer);
          res(line.slice('KUTTER_WEB_READY '.length).trim());
        }
      });
      web.once('exit', code => {
        clearTimeout(timer);
        rej(new Error('web-local exited with ' + code + ': ' + stderr));
      });
    });

    const origin = new URL(readyUrl).origin;
    const health = await fetch(origin + '/api/health');
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.http, 'ready');
    assert.equal(healthBody.gateway, 'ready');

    // Origin, cross-site and unauthenticated checks
    const unauth = await fetch(origin + '/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin },
      body: JSON.stringify({ method: 'status', params: {} })
    });
    assert.equal(unauth.status, 401);

    const foreignOrigin = await fetch(origin + '/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin: 'http://evil.invalid' },
      body: JSON.stringify({ method: 'status', params: {} })
    });
    assert.equal(foreignOrigin.status, 403);

    const crossSite = await fetch(origin + '/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin, 'sec-fetch-site': 'cross-site' },
      body: '{}'
    });
    assert.equal(crossSite.status, 403);

    // Bootstrap transparent local technical session
    const sessRes = await fetch(origin + '/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin },
      body: '{}'
    });
    assert.equal(sessRes.status, 200);
    const cookie = sessRes.headers.get('set-cookie').split(';')[0];
    const { proof } = await sessRes.json();

    const webRpc = async (method, params = {}) => {
      const r = await fetch(origin + '/api/rpc', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-kutter-local': '1',
          'x-kutter-session': proof,
          origin,
          cookie
        },
        body: JSON.stringify({ method, params })
      });
      return { status: r.status, body: await r.json() };
    };

    // Workspace root isolation & explicit sessionId requirement
    const outsideCreate = await webRpc('sessions.create', { workspace: outside });
    assert.equal(outsideCreate.status, 400);
    assert.match(outsideCreate.body.error, /outside/);

    const noSessTool = await webRpc('tools.prepare', { name: 'read_file', args: { path: 'demo.txt' } });
    assert.equal(noSessTool.status, 400);
    assert.match(noSessTool.body.error, /Explicit session required/);

    const created = await webRpc('sessions.create', { workspace });
    assert.equal(created.status, 200);
    const sessionId = created.body.result.id;

    // Chat over web origin sends filtered tools matching session execution policy
    const sent = await webRpc('chat.send', { sessionId, model: 'fixture/tool-model', text: 'Read demo.txt' });
    assert.equal(sent.status, 200);
    assert.ok(noni.requests.at(-1).toolsCount > 0);
    assert.ok(noni.requests.at(-1).toolNames.includes('read_file'));
  } finally {
    if (web.exitCode === null) {
      web.kill();
      await new Promise(ok => {
        web.once('exit', ok);
        setTimeout(ok, 4000).unref();
      });
    }
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});
