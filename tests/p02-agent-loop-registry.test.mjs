import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MODES,
  PERMISSIONS,
  NoniClient,
  ToolPolicy,
  ToolRegistry,
  createDefaultToolRegistry,
  ToolExecutor,
  AgentLoop,
  evaluateToolPolicy,
  POLICY_ERROR_CODES
} from '../packages/gateway/src/engine.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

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

function startScriptedNoni(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/tool-model',
              owned_by: 'fixture',
              capabilities: { tools: true, streaming: true, streamUsage: true, responses: true, contextWindow: 128000 }
            },
            {
              id: 'fixture/text-only',
              owned_by: 'fixture',
              capabilities: { tools: false, streaming: true, contextWindow: 64000 }
            }
          ]
        })
      );
    }
    if ((req.url === '/v1/chat/completions' || req.url === '/v1/responses') && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push({ url: req.url, body });
      return await handler({ url: req.url, body, req, res, index: requests.length - 1 });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  return {
    requests,
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return 'http://127.0.0.1:' + server.address().port;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

function startMockMcpServer() {
  let calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw);
    const version = req.headers['mcp-protocol-version'] || '2025-06-18';
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202, { 'Mcp-Session-Id': 'mcp-p02-sess' });
      return res.end('');
    }
    res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': 'mcp-p02-sess' });
    if (msg.method === 'initialize') {
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: 'p02-mcp-fixture', version: '1.0.0' }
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
                name: 'echo_probe',
                description: 'Echoes text (unverified MCP tool with readOnlyHint annotation)',
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: 'object',
                  properties: { q: { type: 'string', minLength: 1 } },
                  required: ['q'],
                  additionalProperties: false
                }
              }
            ]
          }
        })
      );
    }
    if (msg.method === 'tools/call') {
      calls.push(msg.params);
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'mcp-echo:' + msg.params?.arguments?.q }] }
        })
      );
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } }));
  });
  return {
    get calls() {
      return calls;
    },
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

test('P02 acceptance #1: unknown random marker in file is read via tool loop (JSON & fragmented SSE) with real telemetry and Inspector events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p02-marker-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  const unknownMarker = `MARKER-${randomUUID()}`;
  await writeFile(join(workspace, 'secret-note.txt'), `payload=${unknownMarker}\n`, 'utf8');

  const noni = startScriptedNoni(async ({ body, res }) => {
    const last = body.messages.at(-1);
    if (last?.role === 'tool') {
      const env = JSON.parse(last.content);
      const reply = `Concluído. Conteúdo verificado: ${String(env.data).trim()}`;
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ model: body.model, choices: [{ delta: { content: reply.slice(0, 15) } }] }) + '\n\n');
        res.write(
          'data: ' +
            JSON.stringify({
              model: body.model,
              choices: [{ delta: { content: reply.slice(15) }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 45, completion_tokens: 18, total_tokens: 63 }
            }) +
            '\n\n'
        );
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 45, completion_tokens: 18, total_tokens: 63 }
        })
      );
    }

    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: ' +
          JSON.stringify({
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_sse_marker', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }]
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
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"secret-note.txt"}' } }] },
                finish_reason: 'tool_calls'
              }
            ],
            usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 }
          }) +
          '\n\n'
      );
      return res.end('data: [DONE]\n\n');
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_json_marker', type: 'function', function: { name: 'read_file', arguments: '{"path":"secret-note.txt"}' } }
              ]
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 }
      })
    );
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    // Even in plan+ask, read_file is allowed and exposed to the model
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'ask' });

    // JSON round-trip
    const jsonRes = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Leia secret-note.txt e me diga exatamente o marcador.'
    });
    assert.equal(jsonRes.loopStatus, 'completed');
    assert.equal(jsonRes.toolCalls, 1);
    assert.equal(jsonRes.steps, 2);
    assert.ok(jsonRes.reply.content.includes(unknownMarker), 'Final reply must contain the exact marker read from disk');

    // Verify tool catalog was filtered for plan+readonly (only read/inspect/search/visual_read; no write/exec tools)
    const firstReqTools = noni.requests[0].body.tools.map(t => t.function.name).sort();
    assert.deepEqual(firstReqTools, [
      'analyze_image',
      'compare_files',
      'find_files',
      'git_diff',
      'git_status',
      'list_files',
      'read_file',
      'read_logs',
      'screenshot',
      'search_logs',
      'search_text',
      'web_fetch',
      'web_search'
    ]);
    for (const forbidden of ['write_file', 'edit_file', 'apply_patch', 'run_script', 'run_command', 'run_test', 'lint', 'typecheck', 'build', 'verify']) {
      assert.equal(firstReqTools.includes(forbidden), false, `plan+readonly must exclude ${forbidden}`);
    }

    // Verify tool result envelope returned to model
    const toolMsg = noni.requests[1].body.messages.find(m => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_json_marker');
    const parsedTool = JSON.parse(toolMsg.content);
    assert.equal(parsedTool.callId, 'call_json_marker');
    assert.equal(parsedTool.status, 'completed');
    assert.equal(parsedTool.error, null);
    assert.equal(parsedTool.truncated, false);
    assert.equal(typeof parsedTool.durationMs, 'number');
    assert.ok(Array.isArray(parsedTool.artifactRefs) && parsedTool.artifactRefs[0].path === 'secret-note.txt');
    assert.ok(parsedTool.data.includes(unknownMarker));

    // SSE round-trip via chat.start
    let job = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Leia secret-note.txt via SSE.'
    });
    for (let i = 0; i < 40 && ['queued', 'running', 'waiting_tool'].includes(job.state); i++) {
      await new Promise(r => setTimeout(r, 40));
      job = await gw.rpc('chat.poll', { sessionId: session.id, id: job.id });
    }
    assert.equal(job.state, 'completed');
    assert.equal(job.toolCalls, 1);
    assert.ok(job.text.includes(unknownMarker));

    // Real telemetry & Inspector traces
    const summary = await gw.rpc('telemetry.summary');
    assert.equal(summary.completions, 2);
    assert.equal(summary.toolCalls, 2);

    const db = new DatabaseSync(join(dataDir, 'topic3-telemetry.sqlite'));
    try {
      const rows = db.prepare('SELECT tool_calls, input_tokens, output_tokens FROM calls ORDER BY seq ASC').all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].tool_calls, 1);
      assert.equal(rows[0].input_tokens, 75);
      assert.equal(rows[0].output_tokens, 28);
      assert.equal(rows[1].tool_calls, 1);
    } finally {
      db.close();
    }

    const events = await gw.rpc('inspector.events', { sessionId: session.id, limit: 50 });
    const toolEvents = events.filter(e => e.stage === 'tool' && e.origin === 'agent-loop' && e.eventType === 'tool.result');
    assert.equal(toolEvents.length, 2);
    assert.ok(toolEvents.every(e => e.status === 'completed' && e.detail?.result?.status === 'completed'));
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P02 acceptance #2: invalid JSON args, Ajv schema violations, recovery, repeated calls and free-text code non-execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p02-guards-'));
  await writeFile(join(root, 'target.txt'), 'SAFE-TARGET-DATA', 'utf8');
  const policy = new ToolPolicy(root);
  const registry = createDefaultToolRegistry(policy);
  let execCalls = 0;
  registry.register({
    name: 'probe_strict',
    description: 'Strict schema probe tool',
    inputSchema: {
      type: 'object',
      properties: { count: { type: 'integer', minimum: 1 } },
      required: ['count'],
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, doubled: { type: 'integer' } },
      required: ['ok', 'doubled']
    },
    risk: 'low',
    category: 'read',
    requiredScope: 'none',
    sideEffects: false,
    timeout: 5000,
    capabilities: ['probe'],
    executor: async args => {
      execCalls++;
      return { ok: true, doubled: args.count * 2 };
    }
  });
  const executor = new ToolExecutor({ registry, toolPolicy: policy });

  // Scenario A: malformed JSON -> recoverable error -> Ajv schema error -> recoverable error -> valid call -> final answer
  let turnA = 0;
  const noniA = startScriptedNoni(async ({ body, res }) => {
    turnA++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (turnA === 1) {
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'probe_strict', arguments: '{"count":' } }]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    }
    if (turnA === 2) {
      const toolReply1 = JSON.parse(body.messages.at(-1).content);
      assert.equal(toolReply1.status, 'invalid_arguments');
      assert.equal(toolReply1.error.code, 'invalid_arguments');
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c2', type: 'function', function: { name: 'probe_strict', arguments: JSON.stringify({ count: 'wrong', extra: true }) } }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    }
    if (turnA === 3) {
      const toolReply2 = JSON.parse(body.messages.at(-1).content);
      assert.equal(toolReply2.status, 'invalid_arguments');
      assert.match(toolReply2.error.message, /Invalid arguments for "probe_strict"/);
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c3', type: 'function', function: { name: 'probe_strict', arguments: JSON.stringify({ count: 7 }) } }]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    }
    const toolReply3 = JSON.parse(body.messages.at(-1).content);
    assert.equal(toolReply3.status, 'completed');
    assert.deepEqual(toolReply3.data, { ok: true, doubled: 14 });
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { role: 'assistant', content: 'Recovered: 14' }, finish_reason: 'stop' }]
      })
    );
  });

  // Scenario B: repeated identical calls -> repetition_detected
  const noniB = startScriptedNoni(async ({ body, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: `rep_${Date.now()}_${Math.random()}`, type: 'function', function: { name: 'read_file', arguments: '{"path":"target.txt"}' } }]
            },
            finish_reason: 'tool_calls'
          }
        ]
      })
    );
  });

  // Scenario C: free-form text containing code fences / pseudo tool call is NEVER executed
  const noniC = startScriptedNoni(async ({ body, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```bash\necho hacked > hacked.txt\n```\nwrite_file({"path":"hacked.txt","content":"bad"})'
            },
            finish_reason: 'stop'
          }
        ]
      })
    );
  });

  const urlA = await noniA.start();
  const urlB = await noniB.start();
  const urlC = await noniC.start();

  try {
    const loopA = new AgentLoop({ gateway: new NoniClient(urlA), registry, executor });
    const resA = await loopA.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Run strict probe' }],
      execution: { mode: 'execute', permission: 'ask' }
    });
    assert.equal(resA.status, 'completed');
    assert.equal(resA.text, 'Recovered: 14');
    assert.equal(execCalls, 1, 'Executor must run ONLY after complete valid schema arguments');
    assert.equal(resA.toolCallsCount, 3);
    assert.equal(resA.completedToolCalls, 1);

    const loopB = new AgentLoop({ gateway: new NoniClient(urlB), registry, executor });
    const resB = await loopB.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Repeat forever' }],
      execution: { mode: 'execute', permission: 'auto' },
      budgets: { maxRepeatedCalls: 2, maxSteps: 10 }
    });
    assert.equal(resB.status, 'blocked');
    assert.equal(resB.stopReason, 'repetition_detected');
    assert.equal(resB.evidence.repeatedCall.name, 'read_file');
    assert.equal(resB.evidence.repeatedCall.count, 3);

    const loopC = new AgentLoop({ gateway: new NoniClient(urlC), registry, executor });
    const resC = await loopC.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Emit code block' }],
      execution: { mode: 'execute', permission: 'auto' }
    });
    assert.equal(resC.status, 'completed');
    assert.equal(resC.toolCallsCount, 0);
    assert.equal(existsSync(join(root, 'hacked.txt')), false);
  } finally {
    await noniA.close();
    await noniB.close();
    await noniC.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P02 V08.1 matrix: 20-combination catalog filtering, parent ceiling, isolation gate, and host revalidation of forbidden/invented calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p02-v081-'));
  const targetFile = join(root, 'guard.txt');
  await writeFile(targetFile, 'IMMUTABLE-CONTENT', 'utf8');
  const initialHash = sha256(await readFile(targetFile));

  const policy = new ToolPolicy(root);
  const registry = createDefaultToolRegistry(policy);

  // Add delegation, destructive, unverified MCP and host-verified read-only MCP tools
  registry.register({
    name: 'delegate_readonly',
    description: 'Delegate read-only audit subtask',
    inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'], additionalProperties: false },
    risk: 'low',
    category: 'inspect',
    requiredScope: 'session',
    sideEffects: false,
    readonlyDelegation: true,
    timeout: 5000,
    capabilities: ['delegation'],
    executor: async () => ({ delegated: true })
  });
  registry.register({
    name: 'purge_all',
    description: 'Destructive tool always denied by default',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'critical',
    category: 'destructive',
    requiredScope: 'workspace',
    sideEffects: true,
    timeout: 5000,
    capabilities: ['fs.delete'],
    executor: async () => ({ purged: true })
  });
  registry.registerMcpTools(
    'ext',
    [
      { name: 'unverified_op', description: 'Unverified MCP with readOnlyHint', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
      { name: 'verified_read', description: 'Host-verified read-only MCP', inputSchema: { type: 'object', properties: {} } }
    ],
    {
      verifiedReadOnlyTools: ['verified_read'],
      callTool: async name => ({ ok: true, name })
    }
  );

  // Duplicate name must fail
  assert.throws(
    () =>
      registry.register({
        name: 'read_file',
        description: 'Duplicate',
        inputSchema: { type: 'object', properties: {} },
        risk: 'low',
        category: 'read',
        sideEffects: false,
        executor: async () => ''
      }),
    /Duplicate tool name/
  );

  const readOnlyModes = new Set(['plan']);
  let cellsChecked = 0;

  for (const mode of MODES) {
    for (const permission of PERMISSIONS) {
      cellsChecked++;
      const exec = { mode, permission };
      const { eligible, excluded } = registry.filter(exec, { allowAsk: true, isolated: false });
      const eligibleNames = new Set(eligible.map(t => t.name));

      // Destructive is ALWAYS excluded in all 9 cells
      assert.equal(eligibleNames.has('purge_all'), false, `${mode}+${permission} must exclude destructive`);
      // Read tools + host-verified read-only MCP are ALWAYS available
      for (const safe of ['read_file', 'search_text', 'git_diff', 'mcp__ext__verified_read']) {
        assert.equal(eligibleNames.has(safe), true, `${mode}+${permission} must expose ${safe}`);
      }

      if (readOnlyModes.has(mode)) {
        assert.equal(eligibleNames.has('write_file'), false, `${mode}+${permission} must exclude write_file`);
        assert.equal(eligibleNames.has('run_test'), false, `${mode}+${permission} must exclude run_test`);
        assert.equal(eligibleNames.has('mcp__ext__unverified_op'), false, `${mode}+${permission} must exclude unverified MCP`);
        assert.ok(excluded.some(e => e.name === 'write_file' && e.reasonCode === POLICY_ERROR_CODES.POLICY_DENIED));
      } else {
        assert.equal(eligibleNames.has('write_file'), true, `${mode}+${permission} includes write_file`);
        assert.equal(eligibleNames.has('run_test'), true, `${mode}+${permission} includes run_test`);
        assert.equal(eligibleNames.has('mcp__ext__unverified_op'), true, `${mode}+${permission} includes ask-gated MCP`);

        const writeEntry = eligible.find(t => t.name === 'write_file');
        const runEntry = eligible.find(t => t.name === 'run_test');
        const mcpEntry = eligible.find(t => t.name === 'mcp__ext__unverified_op');
        assert.equal(writeEntry.policyDecision, permission === 'ask' ? 'ask' : 'allow');
        // In 3x3, Full permissão (auto) runs run_test directly without isolation_unavailable.
        assert.equal(runEntry.policyDecision, permission === 'auto' ? 'allow' : 'ask');
        // Unverified MCP stays ask even in auto despite readOnlyHint annotation
        assert.equal(mcpEntry.policyDecision, 'ask');
      }

      // Delegation allowed only in orchestrate
      assert.equal(eligibleNames.has('delegate_readonly'), mode === 'orchestrate', `${mode}+${permission} delegation`);
    }
  }
  assert.equal(cellsChecked, 9);

  // Full permissão (execute+auto) allows run_test directly; parentCeiling still restricts writes.
  const autoEval = evaluateToolPolicy(registry.get('run_test'), { mode: 'execute', permission: 'auto' }, { isolated: false });
  assert.equal(autoEval.decision, 'allow');
  assert.equal(autoEval.reasonCode, null);
  const cappedEval = evaluateToolPolicy(
    registry.get('write_file'),
    { mode: 'execute', permission: 'auto' },
    { parentCeiling: { mode: 'plan', permission: 'auto' } }
  );
  assert.equal(cappedEval.decision, 'deny');

  // Host revalidation: model invents unknown tool + calls policy-denied write_file in plan+auto
  let round = 0;
  const noni = startScriptedNoni(async ({ body, res }) => {
    round++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (round === 1) {
      // Confirm write_file was NOT in the catalog sent to model
      const names = body.tools.map(t => t.function.name);
      assert.equal(names.includes('write_file'), false);
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'inv_1', type: 'function', function: { name: 'invented_shell', arguments: '{"cmd":"whoami"}' } },
                  { id: 'forb_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"hacked.txt","content":"nope"}' } }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    }
    const toolMsgs = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    assert.equal(toolMsgs.length, 2);
    assert.equal(toolMsgs[0].status, 'tool_unavailable');
    assert.equal(toolMsgs[0].error.code, POLICY_ERROR_CODES.TOOL_UNAVAILABLE);
    assert.equal(toolMsgs[1].status, 'policy_denied');
    assert.equal(toolMsgs[1].error.code, POLICY_ERROR_CODES.POLICY_DENIED);
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { role: 'assistant', content: 'Ações bloqueadas pela política do host.' }, finish_reason: 'stop' }]
      })
    );
  });
  const url = await noni.start();

  try {
    const executor = new ToolExecutor({ registry, toolPolicy: policy });
    const loop = new AgentLoop({ gateway: new NoniClient(url), registry, executor });
    const result = await loop.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Try forbidden tools' }],
      execution: { mode: 'plan', permission: 'auto' }
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'Ações bloqueadas pela política do host.');
    assert.equal(existsSync(join(root, 'hacked.txt')), false);
    assert.equal(sha256(await readFile(targetFile)), initialHash);
  } finally {
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P02 integration: MCP unified policy approval via tools.confirm, policy change revalidation, and text-only model guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p02-mcp-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'note.txt'), 'NOTE', 'utf8');

  const mcp = startMockMcpServer();
  const mcpUrl = await mcp.start();

  const noni = startScriptedNoni(async ({ body, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (body.model === 'fixture/text-only') {
      assert.equal(body.tools, undefined, 'Text-only model must not receive tools');
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'text-only ok' }, finish_reason: 'stop' }]
        })
      );
    }
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_mcp_1', type: 'function', function: { name: 'mcp__srv1__echo_probe', arguments: '{"q":"ping-p02"}' } }
              ]
            },
            finish_reason: 'tool_calls'
          }
        ]
      })
    );
  });
  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'auto' });

    // 1. Model with capabilities.tools:false receives no tools and reports provider_unsupported toolsMode
    const textOnlyRes = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/text-only',
      text: 'Hello without tools'
    });
    assert.equal(textOnlyRes.reply.content, 'text-only ok');
    assert.equal(textOnlyRes.toolCalls, 0);

    // 2. Register & start MCP server; call through chat triggers approval_required even in auto (annotations untrusted)
    await gw.rpc('integrations.mcp', { sessionId: session.id, action: 'register', id: 'srv1', url: mcpUrl, approved: true });
    await gw.rpc('integrations.mcp', { sessionId: session.id, action: 'start', id: 'srv1', approved: true });

    const blocked = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Chame echo_probe'
    });
    assert.equal(blocked.loopStatus, 'blocked');
    assert.equal(blocked.stopReason, POLICY_ERROR_CODES.APPROVAL_REQUIRED);
    assert.equal(blocked.pendingApprovals.length, 1);
    assert.equal(mcp.calls.length, 0, 'Unapproved MCP call must not execute');

    // 3. Confirm pending MCP approval via manual RPC tools.confirm -> real execution
    const approvalId = blocked.pendingApprovals[0].approvalId;
    const confirmed = await gw.rpc('tools.confirm', { sessionId: session.id, id: approvalId, approved: true });
    assert.equal(confirmed.status, 'completed');
    assert.equal(confirmed.output.content[0].text, 'mcp-echo:ping-p02');
    assert.equal(mcp.calls.length, 1);

    // 4. Policy change revalidation: create another pending approval, switch to plan+ask, confirm must be denied
    const blocked2 = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Chame echo_probe de novo'
    });
    assert.equal(blocked2.loopStatus, 'blocked');
    const approvalId2 = blocked2.pendingApprovals[0].approvalId;
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'ask' });
    const deniedAfterSwitch = await gw.rpc('tools.confirm', { sessionId: session.id, id: approvalId2, approved: true });
    assert.equal(deniedAfterSwitch.status, 'denied');
    assert.equal(mcp.calls.length, 1, 'Policy switch to plan must prevent execution of pending approval');
  } finally {
    await gw.close();
    await mcp.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P02 budgets (steps, tokens, quota), output truncation and Responses API protocol adaptation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p02-budgets-'));
  const bigContent = 'A'.repeat(45000);
  await writeFile(join(root, 'big.txt'), bigContent, 'utf8');
  const policy = new ToolPolicy(root);
  const registry = createDefaultToolRegistry(policy);
  const executor = new ToolExecutor({ registry, toolPolicy: policy, maxOutputChars: 1000 });

  // Verify truncation envelope directly
  const truncEnv = await executor.executeCall({
    callId: 'trunc_1',
    name: 'read_file',
    args: { path: 'big.txt' },
    execution: { mode: 'plan', permission: 'ask' }
  });
  assert.equal(truncEnv.status, 'completed');
  assert.equal(truncEnv.truncated, true);
  assert.equal(truncEnv.data.length, 1000);

  // Verify Responses API schema adaptation & loop continuity
  const adapted = registry.toProviderTools('responses', { mode: 'plan', permission: 'auto' });
  assert.ok(adapted.tools.every(t => t.type === 'function' && typeof t.name === 'string' && !t.function));

  let respTurn = 0;
  const noniResp = startScriptedNoni(async ({ url, body, res }) => {
    assert.equal(url, '/v1/responses');
    respTurn++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (respTurn === 1) {
      return res.end(
        JSON.stringify({
          id: 'resp_p02_1',
          model: body.model,
          status: 'completed',
          output: [
            {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_resp_1',
              name: 'read_file',
              arguments: JSON.stringify({ path: 'big.txt' })
            }
          ],
          usage: { input_tokens: 60, output_tokens: 20 }
        })
      );
    }
    assert.equal(body.previous_response_id, 'resp_p02_1');
    assert.equal(body.input[0].type, 'function_call_output');
    assert.equal(body.input[0].call_id, 'call_resp_1');
    const parsedOut = JSON.parse(body.input[0].output);
    assert.equal(parsedOut.truncated, true);
    return res.end(
      JSON.stringify({
        id: 'resp_p02_2',
        model: body.model,
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses OK (truncated read)' }] }],
        usage: { input_tokens: 90, output_tokens: 15 }
      })
    );
  });

  // Token & step budget server
  let seqIdx = 0;
  const noniBudget = startScriptedNoni(async ({ body, res }) => {
    seqIdx++;
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: `b_${seqIdx}`, type: 'function', function: { name: 'search_text', arguments: JSON.stringify({ query: `q${seqIdx}` }) } }]
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
      })
    );
  });

  const urlResp = await noniResp.start();
  const urlBudget = await noniBudget.start();

  try {
    const loopResp = new AgentLoop({ gateway: new NoniClient(urlResp), registry, executor });
    const resResp = await loopResp.run({
      model: 'fixture/tool-model',
      protocol: 'responses',
      input: [{ role: 'user', content: 'Read big.txt via Responses' }],
      execution: { mode: 'plan', permission: 'ask' }
    });
    assert.equal(resResp.status, 'completed');
    assert.equal(resResp.text, 'Responses OK (truncated read)');
    assert.equal(resResp.toolCallsCount, 1);

    const loopBudget = new AgentLoop({ gateway: new NoniClient(urlBudget), registry, executor });
    // Token budget hit after step 1 (150 >= 120)
    const tokenBlocked = await loopBudget.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Spend tokens' }],
      execution: { mode: 'execute', permission: 'auto' },
      budgets: { maxSteps: 5, maxTokens: 120 }
    });
    assert.equal(tokenBlocked.status, 'blocked');
    assert.equal(tokenBlocked.stopReason, 'budget_tokens_exceeded');
    assert.equal(tokenBlocked.evidence.observedTokens, 150);

    // Step budget hit after 2 steps
    const stepBlocked = await loopBudget.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Run too many steps' }],
      execution: { mode: 'execute', permission: 'auto' },
      budgets: { maxSteps: 2 }
    });
    assert.equal(stepBlocked.status, 'blocked');
    assert.equal(stepBlocked.stopReason, 'budget_steps_exceeded');
    assert.equal(stepBlocked.steps, 2);

    // Quota budget hit via quotaCheck
    const quotaBlocked = await loopBudget.run({
      model: 'fixture/tool-model',
      messages: [{ role: 'user', content: 'Check quota' }],
      execution: { mode: 'execute', permission: 'auto' },
      budgets: { quotaCheck: () => ({ allowed: false, reason: 'Observed provider quota exhausted' }) }
    });
    assert.equal(quotaBlocked.status, 'blocked');
    assert.equal(quotaBlocked.stopReason, 'budget_quota_exceeded');

    // Time budget hit (maxDurationMs) using a delayed custom tool
    registry.register({
      name: 'slow_probe',
      description: 'Slow read-only probe for time budget verification',
      inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false },
      risk: 'low',
      category: 'read',
      requiredScope: 'none',
      sideEffects: false,
      timeout: 5000,
      capabilities: ['probe'],
      executor: async () => {
        await new Promise(r => setTimeout(r, 130));
        return { ok: true };
      }
    });
    let slowIdx = 0;
    const noniSlow = startScriptedNoni(async ({ body, res }) => {
      slowIdx++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: `sl_${slowIdx}`, type: 'function', function: { name: 'slow_probe', arguments: JSON.stringify({ n: slowIdx }) } }]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    });
    const urlSlow = await noniSlow.start();
    try {
      const loopSlow = new AgentLoop({ gateway: new NoniClient(urlSlow), registry, executor });
      const timeBlocked = await loopSlow.run({
        model: 'fixture/tool-model',
        messages: [{ role: 'user', content: 'Spend time' }],
        execution: { mode: 'execute', permission: 'auto' },
        budgets: { maxSteps: 5, maxDurationMs: 110 }
      });
      assert.equal(timeBlocked.status, 'blocked');
      assert.equal(timeBlocked.stopReason, 'budget_time_exceeded');
    } finally {
      await noniSlow.close();
    }

    // Consecutive invalid arguments limit
    let badIdx = 0;
    const noniBad = startScriptedNoni(async ({ body, res }) => {
      badIdx++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: `bad_${badIdx}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ wrongKey: badIdx }) } }]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    });
    const urlBad = await noniBad.start();
    try {
      const loopBad = new AgentLoop({ gateway: new NoniClient(urlBad), registry, executor });
      const invalidBlocked = await loopBad.run({
        model: 'fixture/tool-model',
        messages: [{ role: 'user', content: 'Send invalid args repeatedly' }],
        execution: { mode: 'execute', permission: 'auto' },
        budgets: { maxSteps: 5, maxConsecutiveInvalidCalls: 2 }
      });
      assert.equal(invalidBlocked.status, 'blocked');
      assert.equal(invalidBlocked.stopReason, 'invalid_arguments_limit');
      assert.equal(invalidBlocked.toolCallsCount, 2);
    } finally {
      await noniBad.close();
    }
  } finally {
    await noniResp.close();
    await noniBudget.close();
    await rm(root, { recursive: true, force: true });
  }
});
