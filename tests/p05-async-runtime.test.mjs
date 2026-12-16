import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  NoniClient,
  ToolPolicy,
  ToolRegistry,
  ToolExecutor,
  AgentLoop,
  JobManager
} from '../packages/gateway/src/engine.mjs';

function startMockNoni(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/p05-agent',
              owned_by: 'fixture',
              capabilities: { tools: true, parallelToolCalls: true, streamUsage: true, contextWindow: 128000 }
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
      return await handler(body, req, res, requests);
    }
    res.writeHead(404);
    res.end();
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

function writeSse(res, model, { content = null, toolCalls = null, finishReason = 'stop' }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (content) {
    res.write('data: ' + JSON.stringify({ model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n');
  }
  if (Array.isArray(toolCalls) && toolCalls.length) {
    res.write(
      'data: ' +
        JSON.stringify({
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: toolCalls.map((tc, index) => ({
                  index,
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) }
                }))
              },
              finish_reason: 'tool_calls'
            }
          ]
        }) +
        '\n\n'
    );
  } else {
    res.write('data: ' + JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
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
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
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
        rej(new Error(`RPC timeout: ${method} (${stderr.slice(0, 300)})`));
      }, 20000);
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
      if (child.exitCode !== null) return ok();
      const t = setTimeout(() => { child.kill(); ok(); }, 4000);
      t.unref();
      child.once('exit', () => { clearTimeout(t); ok(); });
    });
  };
  return { rpc, rpcRaw, close, get stderr() { return stderr; } };
}

async function pollUntil(fn, predicate, { timeoutMs = 10000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error('pollUntil timeout; last value: ' + JSON.stringify(last));
}

test('P05-1: slow job and waiting_approval on Session A never block RPC loop or Session B execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-concurrency-'));
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  const dataDir = join(root, 'state');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(join(wsB, 'beta.txt'), 'BETA-MARKER-902', 'utf8');

  let releaseSlowSessionA = null;
  const noni = startMockNoni(async (body, req, res) => {
    const lastUser = [...body.messages].reverse().find(m => m.role === 'user');
    const userText = String(lastUser?.content || '');
    const lastUserIdx = body.messages.lastIndexOf(lastUser);
    const toolMsgs = body.messages.slice(lastUserIdx + 1).filter(m => m.role === 'tool');

    if (userText.includes('SLOW-SESSION-A')) {
      if (toolMsgs.length === 0) {
        // Hold briefly to verify stdio RPC stays non-blocking while model call is in-flight
        await new Promise(resolveWait => {
          releaseSlowSessionA = resolveWait;
          setTimeout(resolveWait, 350);
        });
        return writeSse(res, body.model, {
          toolCalls: [{ id: 'call_a_write', name: 'write_file', args: { path: 'a-created.txt', content: 'from A' } }]
        });
      }
      return writeSse(res, body.model, { content: 'Session A finished after approval.' });
    }

    if (userText.includes('FAST-SESSION-B')) {
      if (toolMsgs.length === 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'call_b_read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'beta.txt' }) } }]
                },
                finish_reason: 'tool_calls'
              }
            ]
          })
        );
      }
      const readPayload = JSON.parse(toolMsgs.at(-1).content);
      const readText = typeof readPayload.data === 'string' ? readPayload.data : readPayload.data?.content;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: `Session B read: ${readText}` }, finish_reason: 'stop' }]
        })
      );
    }

    return writeSse(res, body.model, { content: 'ok' });
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, wsA, noniUrl);

  try {
    const sA = await gw.rpc('sessions.create', { workspace: wsA });
    const sB = await gw.rpc('sessions.create', { workspace: wsB });
    await gw.rpc('sessions.setExecution', { sessionId: sA.id, mode: 'execute', permission: 'ask' });
    await gw.rpc('sessions.setExecution', { sessionId: sB.id, mode: 'plan', permission: 'ask' });

    // Start slow job on Session A (will pause in-flight then enter waiting_approval)
    const jobA = await gw.rpc('chat.start', {
      sessionId: sA.id,
      model: 'fixture/p05-agent',
      text: 'SLOW-SESSION-A create a-created.txt'
    });
    assert.equal(jobA.sessionId, sA.id);
    assert.ok(['queued', 'running'].includes(jobA.state));

    // Immediately execute Session B while Session A is in-flight
    const statusWhileRunning = await gw.rpc('status');
    assert.equal(statusWhileRunning.name, 'Kutter');
    const resB = await gw.rpc('chat.send', {
      sessionId: sB.id,
      model: 'fixture/p05-agent',
      text: 'FAST-SESSION-B read beta.txt'
    });
    assert.match(resB.reply.content, /BETA-MARKER-902/);

    // Release slow call if still pending and wait for Session A to suspend in waiting_approval
    releaseSlowSessionA?.();
    const waitingA = await pollUntil(
      () => gw.rpc('chat.poll', { sessionId: sA.id, id: jobA.id }),
      j => j.state === 'waiting_approval'
    );
    assert.equal(waitingA.pendingApprovals.length, 1);
    assert.equal(existsSync(join(wsA, 'a-created.txt')), false);

    // Session B can STILL execute another job while Session A sits in waiting_approval
    const resB2 = await gw.rpc('chat.send', {
      sessionId: sB.id,
      model: 'fixture/p05-agent',
      text: 'FAST-SESSION-B read again'
    });
    assert.match(resB2.reply.content, /BETA-MARKER-902/);
    // Zero cross-contamination: Session A still waiting_approval and Session B workspace untouched
    const stillWaitingA = await gw.rpc('chat.poll', { sessionId: sA.id, id: jobA.id });
    assert.equal(stillWaitingA.state, 'waiting_approval');
    assert.equal(existsSync(join(wsB, 'a-created.txt')), false);
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P05-2: waiting_approval persists checkpoint, tools.confirm resumes job and drains remainingToolCalls without duplicates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-approval-resume-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });

  const noni = startMockNoni(async (body, req, res) => {
    const toolMsgs = body.messages.filter(m => m.role === 'tool');
    if (toolMsgs.length === 0) {
      // Request write_file (needs approval in ask) followed by read_file on that newly created file
      return writeSse(res, body.model, {
        toolCalls: [
          { id: 'call_create_1', name: 'write_file', args: { path: 'resumed.txt', content: 'RESUMED-CONTENT-551' } },
          { id: 'call_read_after_2', name: 'read_file', args: { path: 'resumed.txt' } }
        ]
      });
    }
    const outputs = toolMsgs.map(m => JSON.parse(m.content));
    const readOut = outputs.find(o => o.callId === 'call_read_after_2');
    const readText = typeof readOut?.data === 'string' ? readOut.data : readOut?.data?.content;
    return writeSse(res, body.model, {
      content: `Confirmed and read: ${readText || 'MISSING'}`
    });
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'ask' });

    const started = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/p05-agent',
      text: 'Create resumed.txt and read it back'
    });
    const waiting = await pollUntil(
      () => gw.rpc('chat.poll', { sessionId: session.id, id: started.id }),
      j => j.state === 'waiting_approval'
    );
    assert.equal(waiting.pendingApprovals.length, 1);
    const approvalId = waiting.pendingApprovals[0].approvalId;
    assert.equal(existsSync(join(workspace, 'resumed.txt')), false);

    // chat.active must expose waiting_approval job for reload/reattach
    const active = await gw.rpc('chat.active', { sessionId: session.id });
    assert.equal(active?.id, started.id);
    assert.equal(active?.state, 'waiting_approval');

    // Approve via tools.confirm -> writes file, drains remaining read_file, finishes model turn
    const confirmed = await gw.rpc('tools.confirm', { sessionId: session.id, id: approvalId, approved: true });
    assert.equal(confirmed.status, 'completed');
    assert.ok(confirmed.job);

    const finished = await pollUntil(
      () => gw.rpc('chat.poll', { sessionId: session.id, id: started.id }),
      j => j.state === 'completed' || j.state === 'failed'
    );
    assert.equal(finished.state, 'completed');
    assert.equal(finished.toolCalls, 2, 'one approved write and one read');
    assert.match(finished.text, /RESUMED-CONTENT-551/);
    assert.equal(await readFile(join(workspace, 'resumed.txt'), 'utf8'), 'RESUMED-CONTENT-551');

    // Ordered events by seq with runId & turnId
    const events = await gw.rpc('chat.events', { sessionId: session.id, runId: started.id, afterSeq: 0 });
    assert.ok(events.length >= 4);
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i].seq > events[i - 1].seq, 'Events must be strictly ordered by seq');
    }
    assert.ok(events.some(e => e.type === 'run.waiting_approval'));
    assert.ok(events.some(e => e.type === 'run.completed'));
    assert.ok(events.every(e => e.runId === started.id && typeof e.turnId === 'string'));
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P05-3: AgentLoop runs independent safe reads in bounded parallel (max 4) and strictly serializes writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-parallel-'));
  const tp = new ToolPolicy(root);
  const registry = new ToolRegistry();

  let activeReads = 0;
  let maxConcurrentReads = 0;
  let activeWrites = 0;
  let maxConcurrentWrites = 0;

  registry.register({
    name: 'slow_read',
    description: 'Safe read tool with measurable latency',
    inputSchema: { type: 'object', properties: { idx: { type: 'integer' } }, required: ['idx'] },
    category: 'read',
    risk: 'low',
    requiredScope: 'workspace',
    sideEffects: false,
    timeout: 5000,
    executor: async ({ idx }) => {
      activeReads++;
      if (activeReads > maxConcurrentReads) maxConcurrentReads = activeReads;
      await new Promise(r => setTimeout(r, 45));
      activeReads--;
      return { idx, ok: true };
    }
  });

  registry.register({
    name: 'slow_write',
    description: 'Mutating write tool that must serialize',
    inputSchema: { type: 'object', properties: { idx: { type: 'integer' } }, required: ['idx'] },
    category: 'write',
    risk: 'medium',
    requiredScope: 'workspace',
    sideEffects: true,
    timeout: 5000,
    executor: async ({ idx }) => {
      activeWrites++;
      if (activeWrites > maxConcurrentWrites) maxConcurrentWrites = activeWrites;
      await new Promise(r => setTimeout(r, 35));
      activeWrites--;
      return { idx, written: true };
    }
  });

  let round = 0;
  const fakeGateway = {
    capabilities: { entries: new Map([['mock/parallel', { tools: { supported: true, source: 'tested' } }]]) },
    getModelCapabilities: () => ({ tools: { supported: true, source: 'tested' } }),
    async completeTurn({ messages }) {
      round++;
      if (round === 1) {
        // 6 independent reads -> should run in bounded parallel (<= 4, > 1)
        return {
          model: 'mock/parallel',
          text: '',
          content: null,
          finishReason: 'tool_calls',
          toolCalls: [1, 2, 3, 4, 5, 6].map(idx => ({
            id: `read_${idx}`,
            callId: `read_${idx}`,
            name: 'slow_read',
            rawArguments: JSON.stringify({ idx }),
            arguments: { idx },
            valid: true,
            parseError: null
          })),
          invalidToolCalls: 0,
          usage: null,
          normalizedUsage: null,
          streamed: false,
          latencyMs: 1,
          ttftMs: null,
          responseId: null
        };
      }
      if (round === 2) {
        // Verify deterministic ordering of all 6 read tool messages
        const toolMsgs = messages.filter(m => m.role === 'tool');
        assert.deepEqual(toolMsgs.map(m => m.tool_call_id), ['read_1', 'read_2', 'read_3', 'read_4', 'read_5', 'read_6']);
        // Now emit 3 writes -> must serialize (maxConcurrentWrites === 1)
        return {
          model: 'mock/parallel',
          text: '',
          content: null,
          finishReason: 'tool_calls',
          toolCalls: [1, 2, 3].map(idx => ({
            id: `write_${idx}`,
            callId: `write_${idx}`,
            name: 'slow_write',
            rawArguments: JSON.stringify({ idx }),
            arguments: { idx },
            valid: true,
            parseError: null
          })),
          invalidToolCalls: 0,
          usage: null,
          normalizedUsage: null,
          streamed: false,
          latencyMs: 1,
          ttftMs: null,
          responseId: null
        };
      }
      return {
        model: 'mock/parallel',
        text: 'All reads and writes completed.',
        content: 'All reads and writes completed.',
        finishReason: 'stop',
        toolCalls: [],
        invalidToolCalls: 0,
        usage: null,
        normalizedUsage: null,
        streamed: false,
        latencyMs: 1,
        ttftMs: null,
        responseId: null
      };
    }
  };

  try {
    const executor = new ToolExecutor({ registry, toolPolicy: tp });
    const loop = new AgentLoop({ gateway: fakeGateway, registry, executor });
    const res = await loop.run({
      model: 'mock/parallel',
      messages: [{ role: 'user', content: 'run parallel reads then serialized writes' }],
      execution: { mode: 'execute', permission: 'auto' },
      budgets: { maxParallelReads: 4 }
    });
    assert.equal(res.status, 'completed');
    assert.ok(maxConcurrentReads >= 2 && maxConcurrentReads <= 4, `Expected 2..4 parallel reads, got ${maxConcurrentReads}`);
    assert.equal(maxConcurrentWrites, 1, `Writes must be serialized, got concurrency ${maxConcurrentWrites}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P05-4: progressive stdout/stderr events, subprocess cancellation via chat.cancel, and timeout recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-stdio-cancel-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(workspace, 'emit.mjs'),
    `
      process.stdout.write('STDOUT-LINE-1\\n');
      process.stderr.write('STDERR-LINE-1\\n');
      setTimeout(() => {
        process.stdout.write('STDOUT-LINE-2\\n');
        process.exit(0);
      }, 60);
    `,
    'utf8'
  );
  await writeFile(
    join(workspace, 'hang.mjs'),
    `
      process.stdout.write('HANG-STARTED\\n');
      setInterval(() => {}, 1000);
    `,
    'utf8'
  );

  const noni = startMockNoni(async (body, req, res) => {
    const lastUser = [...body.messages].reverse().find(m => m.role === 'user');
    const userText = String(lastUser?.content || '');
    const lastUserIdx = body.messages.lastIndexOf(lastUser);
    const toolMsgs = body.messages.slice(lastUserIdx + 1).filter(m => m.role === 'tool');

    if (userText.includes('RUN-EMIT')) {
      if (toolMsgs.length === 0) {
        return writeSse(res, body.model, {
          toolCalls: [{ id: 'call_emit_1', name: 'run_script', args: { runtime: 'node', path: 'emit.mjs' } }]
        });
      }
      return writeSse(res, body.model, { content: 'Script completed cleanly.' });
    }
    if (userText.includes('RUN-HANG')) {
      if (toolMsgs.length === 0) {
        return writeSse(res, body.model, {
          toolCalls: [{ id: 'call_hang_1', name: 'run_script', args: { runtime: 'node', path: 'hang.mjs', timeoutMs: 3000 } }]
        });
      }
      return writeSse(res, body.model, { content: 'done' });
    }
    if (userText.includes('RUN-TIMEOUT')) {
      if (toolMsgs.length === 0) {
        return writeSse(res, body.model, {
          toolCalls: [{ id: 'call_timeout_1', name: 'run_script', args: { runtime: 'node', path: 'hang.mjs', timeoutMs: 500 } }]
        });
      }
      const env = JSON.parse(toolMsgs.at(-1).content);
      return writeSse(res, body.model, { content: `Timeout observed: timedOut=${env.data?.timedOut ?? false}` });
    }
    return writeSse(res, body.model, { content: 'ok' });
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'ask' });

    // 1. Progressive stdout/stderr via approved run_script
    const job1 = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/p05-agent',
      text: 'RUN-EMIT'
    });
    const wait1 = await pollUntil(() => gw.rpc('chat.poll', { sessionId: session.id, id: job1.id }), j => j.state === 'waiting_approval');
    await gw.rpc('tools.confirm', { sessionId: session.id, id: wait1.pendingApprovals[0].approvalId, approved: true });
    const done1 = await pollUntil(() => gw.rpc('chat.poll', { sessionId: session.id, id: job1.id }), j => j.state === 'completed' || j.state === 'failed');
    assert.equal(done1.state, 'completed');

    const evs1 = await gw.rpc('chat.events', { sessionId: session.id, runId: job1.id, afterSeq: 0 });
    const stdoutText = evs1.filter(e => e.type === 'process.stdout').map(e => e.payload?.chunk || '').join('');
    const stderrText = evs1.filter(e => e.type === 'process.stderr').map(e => e.payload?.chunk || '').join('');
    assert.match(stdoutText, /STDOUT-LINE-1/);
    assert.match(stdoutText, /STDOUT-LINE-2/);
    assert.match(stderrText, /STDERR-LINE-1/);

    // 2. Timeout terminates hanging script cleanly and reports back to model
    const job2 = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/p05-agent',
      text: 'RUN-TIMEOUT'
    });
    const wait2 = await pollUntil(() => gw.rpc('chat.poll', { sessionId: session.id, id: job2.id }), j => j.state === 'waiting_approval');
    await gw.rpc('tools.confirm', { sessionId: session.id, id: wait2.pendingApprovals[0].approvalId, approved: true });
    const done2 = await pollUntil(() => gw.rpc('chat.poll', { sessionId: session.id, id: job2.id }), j => j.state === 'completed' || j.state === 'failed');
    assert.equal(done2.state, 'completed');
    assert.match(done2.text, /timedOut=true/);

    // 3. Cancellation on waiting/running job aborts cleanly without saving bogus completion
    const msgCountBeforeCancel = (await gw.rpc('sessions.messages', { sessionId: session.id })).length;
    const job3 = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/p05-agent',
      text: 'RUN-HANG'
    });
    const wait3 = await pollUntil(() => gw.rpc('chat.poll', { sessionId: session.id, id: job3.id }), j => j.state === 'waiting_approval');
    const approval = gw.rpc('tools.confirm', {sessionId:session.id,id:wait3.pendingApprovals[0].approvalId,approved:true});
    await pollUntil(() => gw.rpc('chat.events',{sessionId:session.id,runId:wait3.id}), evs => evs.some(e=>e.type==='process.stdout'));
    const cancelled3 = await gw.rpc('chat.cancel', { sessionId: session.id, id: wait3.id });
    assert.equal((await approval).status,'cancelled');
    assert.equal((await gw.rpc('chat.poll',{sessionId:session.id,id:wait3.id})).state,'cancelled');
    assert.equal(cancelled3.state, 'cancelled');
    const msgsAfter = await gw.rpc('sessions.messages', { sessionId: session.id });
    assert.equal(msgsAfter.length, msgCountBeforeCancel + 1); // Only user prompt saved, no fake assistant completion
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P05-5: V08.1 mid-job policy transitions (auto->readonly revokes approval; pause + resume with new instruction preserves history)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-v081-transitions-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'note.txt'), 'NOTE-V081', 'utf8');

  const noni = startMockNoni(async (body, req, res) => {
    const userMsgs = body.messages.filter(m => m.role === 'user').map(m => String(m.content));
    const toolMsgs = body.messages.filter(m => m.role === 'tool');

    if (userMsgs.some(u => u.includes('NOVA-INSTRUCAO-POS-PAUSA'))) {
      return writeSse(res, body.model, { content: 'Resumed with new instruction and preserved history.' });
    }
    if (userMsgs.some(u => u.includes('TRIGGER-WRITE-ASK')) && toolMsgs.length === 0) {
      return writeSse(res, body.model, {
        toolCalls: [{ id: 'call_revoked_1', name: 'write_file', args: { path: 'should-not-exist.txt', content: 'nope' } }]
      });
    }
    return writeSse(res, body.model, { content: 'Default completion.' });
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'ask' });

    const job = await gw.rpc('chat.start', {
      sessionId: session.id,
      model: 'fixture/p05-agent',
      text: 'TRIGGER-WRITE-ASK create should-not-exist.txt'
    });
    const waiting = await pollUntil(() => gw.rpc('chat.poll', { sessionId: session.id, id: job.id }), j => j.state === 'waiting_approval');
    const approvalId = waiting.pendingApprovals[0].approvalId;
    const revBefore = waiting.policyRevision;

    // Switch execute -> plan while approval is pending -> must revoke approval & pause job
    const nextPolicy = await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'auto' });
    assert.ok(nextPolicy.revision > revBefore);

    const pausedJob = await gw.rpc('chat.poll', { sessionId: session.id, id: job.id });
    assert.equal(pausedJob.state, 'paused');
    assert.equal(pausedJob.stopReason, 'policy_changed_approval_revoked');
    assert.equal(pausedJob.policyMode, 'plan');

    // Trying to confirm the revoked approval must fail/deny and NEVER write file
    const confirmAttempt = await gw.rpcRaw('tools.confirm', { sessionId: session.id, id: approvalId, approved: true });
    if (confirmAttempt.ok) {
      assert.equal(confirmAttempt.result.status, 'denied');
    }
    assert.equal(existsSync(join(workspace, 'should-not-exist.txt')), false);

    // Resume the paused job in plan mode with a new instruction without losing history
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'ask' });
    const resumed = await gw.rpc('chat.resume', {
      sessionId: session.id,
      id: job.id,
      text: 'NOVA-INSTRUCAO-POS-PAUSA apenas planeje sem editar'
    });
    assert.ok(['queued', 'running', 'completed'].includes(resumed.state));

    const completed = await pollUntil(
      () => gw.rpc('chat.poll', { sessionId: session.id, id: job.id }),
      j => j.state === 'completed' || j.state === 'failed'
    );
    assert.equal(completed.state, 'completed');
    assert.match(completed.text, /Resumed with new instruction/);
    assert.equal(existsSync(join(workspace, 'should-not-exist.txt')), false);

    const history = await gw.rpc('sessions.messages', { sessionId: session.id });
    assert.ok(history.some(m => m.role === 'user' && m.content.includes('TRIGGER-WRITE-ASK')));
    assert.ok(history.some(m => m.role === 'user' && m.content.includes('NOVA-INSTRUCAO-POS-PAUSA')));
    assert.ok(history.some(m => m.role === 'assistant' && m.content.includes('Resumed with new instruction')));
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P05-6: effect ledger callId dedupe, crash recovery to interrupted+uncertain, and explicit reconciliation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-ledger-'));
  const dbPath = join(root, 'jobs-v08.sqlite');
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });

  let realWrites = 0;
  const tp = new ToolPolicy(workspace);
  const registry = new ToolRegistry();
  registry.register({
    name: 'counted_write',
    description: 'Counts how many times side-effecting write ran',
    inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    category: 'write',
    risk: 'medium',
    requiredScope: 'workspace',
    sideEffects: true,
    timeout: 5000,
    executor: async ({ tag }) => {
      realWrites++;
      return { tag, writesSoFar: realWrites };
    }
  });

  let jm = new JobManager(dbPath);
  try {
    // 1. callId deduplication prevents duplicate side effects
    const job1 = jm.createJob({
      sessionId: 'sess-1',
      workspace,
      model: 'fixture/m',
      text: 'dedupe test',
      policyMode: 'execute',
      policyPermission: 'auto',
      policyRevision: 1
    });
    const dedupEvents = [];
    const executor = new ToolExecutor({
      registry,
      toolPolicy: tp,
      effectLedger: jm,
      onEvent: kind => dedupEvents.push(kind)
    });

    const first = await executor.executeCall({
      callId: 'call_dedupe_99',
      runId: job1.id,
      sessionId: 'sess-1',
      name: 'counted_write',
      args: { tag: 'alpha' },
      execution: { mode: 'execute', permission: 'auto' }
    });
    assert.equal(first.status, 'completed');
    assert.equal(first.data.writesSoFar, 1);

    const second = await executor.executeCall({
      callId: 'call_dedupe_99',
      runId: job1.id,
      sessionId: 'sess-1',
      name: 'counted_write',
      args: { tag: 'alpha' },
      execution: { mode: 'execute', permission: 'auto' }
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.data.writesSoFar, 1);
    assert.equal(realWrites, 1, 'Mutating tool must NOT execute twice for same callId');
    assert.ok(dedupEvents.includes('tool.deduped'));

    // 2. Simulate crash mid-mutation (job running + mutating effect left in phase='executing')
    const job2 = jm.createJob({
      sessionId: 'sess-2',
      workspace,
      model: 'fixture/m',
      text: 'crash test',
      policyMode: 'execute',
      policyPermission: 'auto',
      policyRevision: 1
    });
    jm.transition(job2.id, 'running');
    jm.checkAndBeginEffect({
      callId: 'call_crashed_mut',
      runId: job2.id,
      sessionId: 'sess-2',
      toolName: 'counted_write',
      argsHash: 'abc123',
      sideEffects: true
    });
    jm.close();

    // Reopen JobManager -> boot reconciliation marks job interrupted & effect uncertain
    jm = new JobManager(dbPath);
    const recovered = jm.getJob(job2.id);
    assert.equal(recovered.state, 'interrupted');
    const eff = jm.getEffect('call_crashed_mut');
    assert.equal(eff.phase, 'uncertain');

    // Attempting to re-execute the uncertain callId MUST fail closed with uncertain_effect
    const executorAfterCrash = new ToolExecutor({ registry, toolPolicy: tp, effectLedger: jm });
    const blockedRetry = await executorAfterCrash.executeCall({
      callId: 'call_crashed_mut',
      runId: job2.id,
      sessionId: 'sess-2',
      name: 'counted_write',
      args: { tag: 'after-crash' },
      execution: { mode: 'execute', permission: 'auto' }
    });
    assert.equal(blockedRetry.status, 'uncertain_effect');
    assert.equal(realWrites, 1, 'Uncertain mutation after crash must NEVER auto-re-execute');

    // Explicit reconciliation requires verifiedStopped: true
    assert.throws(() => jm.reconcile(job2.id, { verifiedStopped: false, action: 'cancel' }), /verifiedStopped/);
    const reconciled = jm.reconcile(job2.id, { verifiedStopped: true, action: 'cancel' });
    assert.equal(reconciled.state, 'cancelled');
    assert.equal(reconciled.stopReason, 'reconciled_cancelled');
  } finally {
    jm.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P05-7: web-local /api/events SSE security, cursor replay (afterSeq & Last-Event-ID), reload reattach and approval completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p05-web-sse-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });

  const noni = startMockNoni(async (body, req, res) => {
    const toolMsgs = body.messages.filter(m => m.role === 'tool');
    if (toolMsgs.length === 0) {
      return writeSse(res, body.model, {
        toolCalls: [{ id: 'call_web_sse_1', name: 'write_file', args: { path: 'web-sse.txt', content: 'WEB-SSE-OK' } }]
      });
    }
    return writeSse(res, body.model, { content: 'Web SSE job completed after approval.' });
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
  let webStderr = '';
  web.stderr.on('data', d => { webStderr += d.toString(); });

  const readSseEvents = async (url, headers, { count = 1, timeoutMs = 6000 } = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const events = [];
    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      assert.equal(response.status, 200, `Expected 200 for SSE, got ${response.status}`);
      assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (events.length < count) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split(/\r?\n\r?\n/);
        buf = frames.pop() || '';
        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(':')) continue;
          const dataLine = frame.split(/\r?\n/).find(l => l.startsWith('data:'));
          if (dataLine) events.push(JSON.parse(dataLine.slice(5).trim()));
        }
      }
      controller.abort();
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      clearTimeout(timer);
    }
    return events;
  };

  try {
    const readyUrl = await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('web-local startup timeout: ' + webStderr)), 20000);
      createInterface({ input: web.stdout }).on('line', line => {
        if (line.startsWith('KUTTER_WEB_READY ')) {
          clearTimeout(timer);
          res(line.slice('KUTTER_WEB_READY '.length).trim());
        }
      });
      web.once('exit', code => {
        clearTimeout(timer);
        rej(new Error(`web-local exited ${code}: ${webStderr}`));
      });
    });

    const origin = new URL(readyUrl).origin;

    // 1. SSE security guards: unauthenticated -> 401, foreign Origin -> 403, cross-site -> 403
    assert.equal((await fetch(origin + '/api/events?sessionId=x')).status, 401);
    assert.equal((await fetch(origin + '/api/events?sessionId=x', { headers: { origin: 'http://evil.invalid' } })).status, 403);
    assert.equal((await fetch(origin + '/api/events?sessionId=x', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);

    // 2. Bootstrap local technical session
    const boot = await fetch(origin + '/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin },
      body: '{}'
    });
    assert.equal(boot.status, 200);
    const cookie = boot.headers.get('set-cookie').split(';')[0];
    const { proof } = await boot.json();

    const webRpc = async (method, params = {}) => {
      const r = await fetch(origin + '/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kutter-local': '1', 'x-kutter-session': proof, origin, cookie },
        body: JSON.stringify({ method, params })
      });
      const data = await r.json();
      assert.equal(r.status, 200, `RPC ${method} failed: ${JSON.stringify(data)}`);
      return data.result;
    };

    const sess = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sess.id, mode: 'execute', permission: 'ask' });

    const started = await webRpc('chat.start', {
      sessionId: sess.id,
      model: 'fixture/p05-agent',
      text: 'Create web-sse.txt'
    });

    const waiting = await pollUntil(
      () => webRpc('chat.poll', { sessionId: sess.id, id: started.id }),
      j => j.state === 'waiting_approval'
    );

    // 3. Read backlog over SSE from cursor 0
    const initialEvents = await readSseEvents(
      `${origin}/api/events?sessionId=${encodeURIComponent(sess.id)}&runId=${encodeURIComponent(started.id)}&afterSeq=0`,
      { origin, cookie, 'x-kutter-session': proof },
      { count: 3 }
    );
    assert.ok(initialEvents.length >= 3);
    const midSeq = initialEvents[initialEvents.length - 1].seq;

    // 4. Simulate reload: chat.active reattaches to waiting_approval job, approve, then reconnect SSE with Last-Event-ID cursor
    const reattached = await webRpc('chat.active', { sessionId: sess.id });
    assert.equal(reattached?.id, started.id);
    assert.equal(reattached?.state, 'waiting_approval');

    await webRpc('tools.confirm', { sessionId: sess.id, id: waiting.pendingApprovals[0].approvalId, approved: true });

    const done = await pollUntil(
      () => webRpc('chat.poll', { sessionId: sess.id, id: started.id }),
      j => j.state === 'completed' || j.state === 'failed'
    );
    assert.equal(done.state, 'completed');
    assert.equal(await readFile(join(workspace, 'web-sse.txt'), 'utf8'), 'WEB-SSE-OK');

    // Reconnect SSE using Last-Event-ID: midSeq -> MUST only deliver events strictly after midSeq
    const resumedEvents = await readSseEvents(
      `${origin}/api/events?sessionId=${encodeURIComponent(sess.id)}&runId=${encodeURIComponent(started.id)}`,
      { origin, cookie, 'x-kutter-session': proof, 'last-event-id': String(midSeq) },
      { count: 1 }
    );
    assert.ok(resumedEvents.length >= 1);
    assert.ok(resumedEvents.every(e => e.seq > midSeq), 'SSE cursor must never replay already-seen seqs');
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
