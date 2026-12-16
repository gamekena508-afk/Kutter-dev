import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { KutterInspector, projectKey, redact } from '../packages/inspector/src/index.mjs';
import {
  formatToolResultForModel,
  pruneWorkingContextPreservingPairs
} from '../packages/gateway/src/engine.mjs';

const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');

function startGateway(dataDir, workspace, noniUrl, extraEnv = {}) {
  const child = spawn(process.execPath, [resolve('packages/gateway/src/server.mjs')], {
    cwd: resolve('.'),
    windowsHide: true,
    env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_WORKSPACE: workspace, KUTTER_NONI_URL: noniUrl, ...extraEnv },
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
      }, 25000);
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
              id: 'fixture/obs-model',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: true, streaming: true, streamUsage: true, contextWindow: 128000, maxOutput: 8192 }
            }
          ]
        })
      );
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      return await handler({ body, req, res, index: requests.length - 1 });
    }
    res.writeHead(404).end();
  });
  return {
    requests,
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return loopbackOrigin(server.address().port);
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

test('P10-1: Cursor pagination (beforeSeq/afterSeq), filters, secret/private-reasoning redaction, settlePending, and sanitized export', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p10-unit-'));
  const ws = join(root, 'workspace');
  await mkdir(ws, { recursive: true });
  const projectId = projectKey(ws);
  const inspector = new KutterInspector(join(root, 'inspector'));
  const fixtureGh = ['ghp_', 'FixtureOnlyNotACredential000001'].join('');
  const fixtureGoogle = ['AIza', 'FixtureOnlyNotACredential00001'].join('');

  try {
    // Emit 7 typed events including secrets & private reasoning fields
    inspector.trace({
      projectId,
      sessionId: 'sess-p10',
      stage: 'run',
      eventType: 'run.started',
      runId: 'run-1',
      input: { runId: 'run-1', model: 'fixture/obs-model' },
      result: { phase: 'run.started' }
    });
    inspector.trace({
      projectId,
      sessionId: 'sess-p10',
      stage: 'model',
      status: 'pending',
      eventType: 'model.request',
      runId: 'run-1',
      input: {
        runId: 'run-1',
        authorization: 'Bearer SECRET_BEARER_TOKEN_123456',
        reasoning_content: 'PRIVATE_CHAIN_OF_THOUGHT_MUST_NOT_LEAK',
        observedInputTokens: 120,
        observedCacheTokens: 40
      },
      result: { note: fixtureGh + ' ' + fixtureGoogle }
    });
    for (let i = 1; i <= 4; i++) {
      inspector.trace({
        projectId,
        sessionId: 'sess-p10',
        stage: 'tool',
        eventType: 'tool.result',
        runId: 'run-1',
        callId: `call_${i}`,
        input: { callId: `call_${i}`, name: i === 2 ? 'run_test' : 'read_file', step: i },
        result: { status: 'completed', output: `marker-tool-${i}` },
        durationMs: 10 * i
      });
    }
    inspector.trace({
      projectId,
      sessionId: 'sess-p10',
      stage: 'run',
      eventType: 'run.end',
      runId: 'run-1',
      input: { runId: 'run-1' },
      result: { phase: 'run.end', steps: 2 },
      durationMs: 95
    });

    // Settle pending model event so no orphan pending remains
    const settledCount = inspector.settlePending({ projectId, sessionId: 'sess-p10', runId: 'run-1', stage: 'model', status: 'completed', durationMs: 33 });
    assert.equal(settledCount, 1);

    // Limit > 200 still fails closed
    assert.throws(() => inspector.eventsPage(projectId, 'sess-p10', { limit: 250 }), /Invalid event limit/);

    // Cursor pagination backwards via beforeSeq (page size 3 -> 3 + 3 + 1 = 7 unique items)
    const p1 = inspector.eventsPage(projectId, 'sess-p10', { limit: 3 });
    assert.equal(p1.items.length, 3);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.total, 7);
    const p2 = inspector.eventsPage(projectId, 'sess-p10', { limit: 3, beforeSeq: p1.nextBeforeSeq });
    assert.equal(p2.items.length, 3);
    assert.equal(p2.hasMore, true);
    const p3 = inspector.eventsPage(projectId, 'sess-p10', { limit: 3, beforeSeq: p2.nextBeforeSeq });
    assert.equal(p3.items.length, 1);
    assert.equal(p3.hasMore, false);

    const allSeqs = [...p1.items, ...p2.items, ...p3.items].map(x => x.seq);
    assert.equal(new Set(allSeqs).size, 7);
    assert.equal([...p1.items, ...p2.items, ...p3.items].some(x => x.status === 'pending'), false, 'No orphan pending events allowed');

    // Forward incremental cursor via afterSeq
    const tail = inspector.eventsPage(projectId, 'sess-p10', { limit: 10, afterSeq: p2.items[0].seq });
    assert.equal(tail.items.length, 3);
    assert.ok(tail.items[0].seq < tail.items[2].seq, 'afterSeq returns ascending chronological delta');

    // Stage, query & runId filters
    const filtered = inspector.eventsPage(projectId, 'sess-p10', { limit: 20, stage: 'tool', query: 'marker-tool-2', runId: 'run-1' });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].callId, 'call_2');

    // Sanitized export (JSON & TXT) redacts secrets & private reasoning while preserving numeric token metrics
    const expJson = inspector.exportSanitized(projectId, 'sess-p10', { format: 'json', limit: 20 });
    assert.equal(expJson.count, 7);
    assert.equal(expJson.content.includes('SECRET_BEARER_TOKEN_123456'), false);
    assert.equal(expJson.content.includes(fixtureGh), false);
    assert.equal(expJson.content.includes(fixtureGoogle), false);
    assert.equal(expJson.content.includes('PRIVATE_CHAIN_OF_THOUGHT_MUST_NOT_LEAK'), false);
    assert.ok(expJson.content.includes('[OCULTO: raciocínio privado não exibido]'));
    assert.ok(expJson.content.includes('"observedInputTokens": 120'));
    assert.ok(expJson.content.includes('"observedCacheTokens": 40'));

    const expTxt = inspector.exportSanitized(projectId, 'sess-p10', { format: 'txt', limit: 20 });
    assert.ok(expTxt.content.includes('run.started'));
    assert.ok(expTxt.content.includes('run.end'));
    assert.equal(expTxt.content.includes('SECRET_BEARER_TOKEN_123456'), false);
  } finally {
    inspector.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P10-2: Context safety — formatToolResultForModel never cuts JSON mid-object and pruneWorkingContextPreservingPairs keeps call/result pairs intact', () => {
  // 1. Oversized tool output MUST always produce valid, parseable JSON within maxChars
  const bigEnvelope = {
    callId: 'call_big_1',
    toolName: 'read_file',
    status: 'completed',
    data: { hugeText: 'X'.repeat(50000), nested: { a: 1, b: 'Y'.repeat(5000) } },
    artifactRefs: [{ kind: 'file', path: 'big.log' }],
    error: null,
    durationMs: 42,
    truncated: false
  };
  for (const limit of [220, 400, 1200, 4000]) {
    const out = formatToolResultForModel(bigEnvelope, limit);
    assert.ok(out.length <= limit, `Expected length <= ${limit}, got ${out.length}`);
    const parsed = JSON.parse(out);
    assert.equal(parsed.callId, 'call_big_1');
    assert.equal(parsed.truncated, true);
  }

  // 2. Chat Completions pruning preserves assistant.tool_calls + role:tool pairs atomically
  const chatItems = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old user 1' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'tc_old_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc_old_1', content: '{"ok":true}' },
    { role: 'assistant', content: 'old answer 1' },
    { role: 'user', content: 'latest user' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'tc_new_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc_new_1', content: '{"ok":true}' }
  ];
  const prunedChat = pruneWorkingContextPreservingPairs(chatItems, 'chat_completions', 5);
  assert.ok(prunedChat.items.length <= 5);
  assert.equal(prunedChat.items[0].role, 'system');
  // Every role:tool message in pruned output MUST have its matching assistant tool_call_id right before it
  const callIds = new Set(
    prunedChat.items
      .filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap(m => m.tool_calls.map(tc => tc.id))
  );
  for (const m of prunedChat.items.filter(x => x.role === 'tool')) {
    assert.ok(callIds.has(m.tool_call_id), `Orphan tool message detected: ${m.tool_call_id}`);
  }
  assert.ok(callIds.has('tc_new_1'), 'Latest tool call/result pair must be preserved');

  // 3. Responses API pruning preserves function_call + function_call_output pairs atomically
  const respItems = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old' },
    { type: 'function_call', call_id: 'fc_1', name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: 'fc_1', output: '{}' },
    { role: 'user', content: 'latest' },
    { type: 'function_call', call_id: 'fc_2', name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: 'fc_2', output: '{}' }
  ];
  const prunedResp = pruneWorkingContextPreservingPairs(respItems, 'responses', 4);
  assert.ok(prunedResp.items.length <= 4);
  const fcIds = new Set(prunedResp.items.filter(x => x.type === 'function_call').map(x => x.call_id));
  for (const out of prunedResp.items.filter(x => x.type === 'function_call_output')) {
    assert.ok(fcIds.has(out.call_id), `Orphan function_call_output detected: ${out.call_id}`);
  }
  assert.ok(fcIds.has('fc_2'));
});

test('P10-3: Gateway E2E — typed observability lifecycle (run.started -> model -> tool -> process.exit -> run.end), zero orphan pending, V08.1 policy events, inspector.logs/export & context.analyze', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p10-e2e-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'check.mjs'), 'console.log("P10_PROCESS_OK");\n', 'utf8');

  const noni = startScriptedNoni(async ({ body, res }) => {
    const lastMsg = body.messages.at(-1);
    const respond = (content, toolCalls = null) => {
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
          ],
          usage: {
            prompt_tokens: 150,
            completion_tokens: 35,
            total_tokens: 185,
            prompt_tokens_details: { cached_tokens: 50 }
          }
        })
      );
    };

    if (lastMsg?.role !== 'tool') {
      return respond(null, [{ id: 'call_p10_script', name: 'run_script', args: { path: 'check.mjs' } }]);
    }
    return respond('Script check.mjs executado com sucesso.');
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    const execSt = await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'edits' });
    assert.equal(execSt.mode, 'execute');

    const started = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/obs-model',
      text: 'Execute check.mjs e reporte o resultado'
    });
    const waitFor = async state => {
      for (let i=0;i<200;i++) {
        const job=await gw.rpc('chat.poll',{sessionId:session.id,id:started.id});
        if(job.state===state)return job;
        assert.notEqual(job.state,'failed',job.error);
        await new Promise(r=>setTimeout(r,25));
      }
      assert.fail('Timeout: '+state);
    };
    const waiting=await waitFor('waiting_approval');
    assert.equal(waiting.stopReason,'approval_required');
    await gw.rpc('tools.confirm',{sessionId:session.id,id:waiting.pendingApprovals[0].approvalId,approved:true});
    const sent=await waitFor('completed');
    assert.equal(sent.toolCalls, 1);
    assert.equal(sent.steps, 2);

    // Inspect typed events via cursor-paginated inspector.eventsPage
    const page = await gw.rpc('inspector.eventsPage', { sessionId: session.id, limit: 200 });
    assert.ok(page.items.length >= 8);
    const types = new Set(page.items.map(e => e.eventType));
    for (const expected of ['permission.changed', 'run.started', 'model.request', 'model.completed', 'tool.request', 'tool.validated', 'process.exit', 'tool.result', 'run.end']) {
      assert.ok(types.has(expected), `Expected typed event "${expected}" in ${JSON.stringify([...types])}`);
    }

    // Zero orphan pending events after completed run!
    const orphans = page.items.filter(e => e.status === 'pending');
    assert.equal(orphans.length, 0, `Unexpected orphan pending events: ${JSON.stringify(orphans.map(o => ({ stage: o.stage, eventType: o.eventType })))}`);

    // Verify process.exit has real exitCode 0 and authorized workspace cwd
    const procExit = page.items.find(e => e.eventType === 'process.exit');
    assert.equal(procExit.detail.result.exitCode, 0);
    assert.ok(procExit.detail.result.cwd === '.' || procExit.detail.result.cwd === workspace);

    // Verify V08.1 tool.validated carries decision & policyRevision
    const validated = page.items.find(e => e.eventType === 'tool.validated');
    assert.equal(validated.detail.result.decision, 'ask');
    assert.equal(validated.detail.input.policyRevision, execSt.revision);

    // Verify searchable Kutter logs (trace + ExecutionLogStore)
    const logs = await gw.rpc('inspector.logs', { sessionId: session.id, query: 'P10_PROCESS_OK' });
    assert.ok(logs.trace.items.length >= 1 || logs.executionLogs.length >= 1, 'Expected P10_PROCESS_OK in searchable Kutter logs');

    // Verify context.analyze accounts for tool schemas, tool results, output reserve and observed cache/rounds
    const ctxAnalysis = await gw.rpc('context.analyze', {
      sessionId: session.id,
      workspace,
      draft: 'próxima pergunta',
      model: 'fixture/obs-model'
    });
    assert.ok(ctxAnalysis.toolsSchemaEstimatedTokens > 0, 'Expected toolsSchemaEstimatedTokens > 0');
    assert.equal(ctxAnalysis.outputReserveTokens, 8192);
    assert.equal(ctxAnalysis.observedMetrics.rounds, 2);
    assert.equal(ctxAnalysis.observedMetrics.cacheTokens, 100);
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P10-4: web-local HTTP RPC + UI parity — inspector.eventsPage, inspector.logs, inspector.export and zero limit: 250 in UI', async () => {
  const inspectorUi = await readFile(resolve('apps/desktop/src/inspector-v04.tsx'), 'utf8');
  assert.equal(inspectorUi.includes('limit: 250'), false, 'UI must not request limit: 250');
  assert.ok(inspectorUi.includes('inspector.eventsPage'), 'UI must paginate via inspector.eventsPage');
  assert.ok(inspectorUi.includes('inspector.export'), 'UI must support sanitized backend export');
  assert.ok(inspectorUi.includes('data-policy-banner="1"'), 'UI must display effective V08.1 policy banner');

  const root = await mkdtemp(join(tmpdir(), 'kutter-p10-web-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  const noni = startScriptedNoni(async ({ body, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });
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
        rej(new Error('web-local exited ' + code + ': ' + stderr));
      });
    });

    const origin = new URL(readyUrl).origin;
    const sessRes = await fetch(origin + '/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin },
      body: '{}'
    });
    const cookie = sessRes.headers.get('set-cookie').split(';')[0];
    const { proof } = await sessRes.json();

    const webRpc = async (method, params = {}) => {
      const r = await fetch(origin + '/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kutter-local': '1', 'x-kutter-session': proof, origin, cookie },
        body: JSON.stringify({ method, params })
      });
      return { status: r.status, body: await r.json() };
    };

    const created = await webRpc('sessions.create', { workspace });
    assert.equal(created.status, 200);
    const sid = created.body.result.id;

    await webRpc('sessions.setExecution', { sessionId: sid, mode: 'plan', permission: 'ask' });
    const page = await webRpc('inspector.eventsPage', { sessionId: sid, limit: 10 });
    assert.equal(page.status, 200);
    assert.ok(page.body.result.items.some(e => e.eventType === 'permission.changed'));

    const logs = await webRpc('inspector.logs', { sessionId: sid, query: 'plan' });
    assert.equal(logs.status, 200);
    assert.ok(Array.isArray(logs.body.result.trace.items));

    const exported = await webRpc('inspector.export', { sessionId: sid, format: 'json', limit: 10 });
    assert.equal(exported.status, 200);
    assert.ok(typeof exported.body.result.content === 'string' && exported.body.result.count >= 1);
  } finally {
    if (web.exitCode === null) {
      web.kill();
      await new Promise(ok => {
        web.once('exit', ok);
        setTimeout(ok, 4000).unref();
      });
    }
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
