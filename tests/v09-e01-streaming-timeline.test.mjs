import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyLiveJobEvent,
  applyLiveJobEvents,
  createEmptySessionTimeline,
  getRunFinalText,
  needsCatchUp,
  reconcileLiveJobSnapshot,
  resolveLiveRunSortTimes,
  sanitizeJobStreamEvent,
  sanitizeLivePayload,
  shouldRefreshInspectorForEvent
} from '../apps/desktop/src/live-agent-events.ts';
import { fetchJobEventsPaginated } from '../apps/desktop/src/transport-v06.ts';

const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');

function makeEv(overrides) {
  return {
    seq: 1,
    runId: 'run-1',
    sessionId: 'sess-A',
    turnId: 'turn-1',
    callId: null,
    parentRunId: null,
    type: 'model.delta',
    state: 'running',
    payload: null,
    at: '2026-12-15T23:00:00.000Z',
    ...overrides
  };
}

test('V09-E01-1 (P00): Contract sanitization strips secrets, private reasoning and raw tool delta arguments', () => {
  const dirty = sanitizeLivePayload({
    delta: 'ok',
    authorization: 'Bearer SECRET_ABC_1234567890',
    api_key: 'sk-fixture-not-a-credential-0000001',
    reasoning: 'PRIVATE_THOUGHT_1',
    reasoning_content: 'PRIVATE_THOUGHT_2',
    thinking: 'PRIVATE_THOUGHT_3',
    argumentsDelta: '{"path":".env","secret":"123"}',
    rawArguments: '{"raw":true}',
    target: 'Bearer SHOULD_REDACT_TOKEN_99999',
    note: 'AIzaSyDummySecretKey123456789012345'
  });

  assert.equal(dirty.delta, 'ok');
  assert.equal('authorization' in dirty, false);
  assert.equal('api_key' in dirty, false);
  assert.equal('reasoning' in dirty, false);
  assert.equal('reasoning_content' in dirty, false);
  assert.equal('thinking' in dirty, false);
  assert.equal('argumentsDelta' in dirty, false);
  assert.equal('rawArguments' in dirty, false);
  assert.equal(dirty.target.includes('SHOULD_REDACT_TOKEN_99999'), false);
  assert.ok(dirty.target.includes('[CREDENCIAL OCULTA]'));
  assert.equal(dirty.note.includes('AIzaSyDummySecretKey123456789012345'), false);

  const sanitizedEv = sanitizeJobStreamEvent(
    makeEv({
      seq: 5,
      type: 'tool.start',
      payload: { name: 'read_file', target: 'README.md', argumentsDelta: '{"raw":1}', reasoning_content: 'hidden' }
    })
  );
  assert.equal(sanitizedEv.payload.name, 'read_file');
  assert.equal(sanitizedEv.payload.target, 'README.md');
  assert.equal('argumentsDelta' in sanitizedEv.payload, false);
  assert.equal('reasoning_content' in sanitizedEv.payload, false);

  // Inspector must NOT reload on high-frequency streaming tokens
  assert.equal(shouldRefreshInspectorForEvent({ type: 'model.delta' }), false);
  assert.equal(shouldRefreshInspectorForEvent({ type: 'process.stdout' }), false);
  assert.equal(shouldRefreshInspectorForEvent({ type: 'process.stderr' }), false);
  assert.equal(shouldRefreshInspectorForEvent({ type: 'tool.result' }), true);
  assert.equal(shouldRefreshInspectorForEvent({ type: 'tool.approval' }), true);
  assert.equal(shouldRefreshInspectorForEvent({ type: 'run.completed' }), true);
});

test('V09-E01-2 (P01): Fragmented deltas, interleaved texto->tool->texto, out-of-order delivery, idempotency, cursor separation & zero duplication', () => {
  const eventsInOrder = [
    makeEv({ seq: 1, type: 'run.queued', state: 'queued', payload: { model: 'fixture/luna' } }),
    makeEv({ seq: 2, type: 'model.request', state: 'running', payload: { step: 1, model: 'fixture/luna', stream: true } }),
    makeEv({ seq: 3, type: 'model.delta', state: 'running', payload: { delta: 'Vou ', step: 1 } }),
    makeEv({ seq: 4, type: 'model.delta', state: 'running', payload: { delta: 'ler o arquivo.', step: 1 } }),
    makeEv({ seq: 5, type: 'tool.start', state: 'waiting_tool', callId: 'call_1', payload: { name: 'read_file', step: 1, target: 'app.ts' } }),
    makeEv({ seq: 6, type: 'process.stdout', state: 'waiting_tool', callId: 'call_1', payload: { name: 'read_file', chunk: 'linha 1\n' } }),
    makeEv({ seq: 7, type: 'tool.result', state: 'running', callId: 'call_1', payload: { name: 'read_file', step: 1, status: 'completed', durationMs: 14, target: 'app.ts' } }),
    makeEv({ seq: 8, type: 'model.request', state: 'running', payload: { step: 2, model: 'fixture/luna', stream: true } }),
    makeEv({ seq: 9, type: 'model.delta', state: 'running', payload: { delta: 'Arquivo ', step: 2 } }),
    makeEv({ seq: 10, type: 'model.delta', state: 'running', payload: { delta: 'verificado!', step: 2 } }),
    makeEv({ seq: 11, type: 'model.completed', state: 'running', payload: { step: 2, model: 'fixture/luna', finishReason: 'stop', latencyMs: 42, streamed: true } }),
    makeEv({ seq: 12, type: 'run.completed', state: 'completed', payload: { toolCalls: 1, steps: 2 } })
  ];

  // 1. Apply in-order + duplicate replay (idempotency)
  let stInOrder = createEmptySessionTimeline('sess-A');
  stInOrder = applyLiveJobEvents(stInOrder, eventsInOrder);
  stInOrder = applyLiveJobEvents(stInOrder, [eventsInOrder[2], eventsInOrder[3], eventsInOrder[6], eventsInOrder[9]]);
  const runInOrder = stInOrder.runs['run-1'];
  assert.equal(runInOrder.blocks.length, 3, 'Expected interleaved texto -> tool -> texto');
  assert.equal(runInOrder.blocks[0].kind, 'text');
  assert.equal(runInOrder.blocks[0].text, 'Vou ler o arquivo.');
  assert.equal(runInOrder.blocks[0].streaming, false);
  assert.equal(runInOrder.blocks[1].kind, 'tool');
  assert.equal(runInOrder.blocks[1].name, 'read_file');
  assert.equal(runInOrder.blocks[1].target, 'app.ts');
  assert.equal(runInOrder.blocks[1].status, 'completed');
  assert.equal(runInOrder.blocks[2].kind, 'text');
  assert.equal(runInOrder.blocks[2].text, 'Arquivo verificado!');
  assert.equal(runInOrder.blocks[2].streaming, false);
  assert.equal(getRunFinalText(runInOrder), 'Arquivo verificado!');

  // 2. Out-of-order delivery produces identical interleaved blocks
  const shuffled = [
    eventsInOrder[9],
    eventsInOrder[4],
    eventsInOrder[1],
    eventsInOrder[11],
    eventsInOrder[2],
    eventsInOrder[8],
    eventsInOrder[6],
    eventsInOrder[0],
    eventsInOrder[3],
    eventsInOrder[5],
    eventsInOrder[10],
    eventsInOrder[7]
  ];
  let stShuffled = createEmptySessionTimeline('sess-A');
  stShuffled = applyLiveJobEvents(stShuffled, shuffled);
  const runShuffled = stShuffled.runs['run-1'];
  assert.equal(runShuffled.blocks.length, 3);
  assert.equal(runShuffled.blocks[0].text, 'Vou ler o arquivo.');
  assert.equal(runShuffled.blocks[1].name, 'read_file');
  assert.equal(runShuffled.blocks[2].text, 'Arquivo verificado!');

  // 3. Reconciling final job.text snapshot NEVER duplicates streamed model.delta text
  const reconciled = reconcileLiveJobSnapshot(stInOrder, {
    id: 'run-1',
    sessionId: 'sess-A',
    state: 'completed',
    text: 'Vou ler o arquivo.Arquivo verificado!',
    error: null,
    streamed: true,
    lastSeq: 12
  });
  assert.equal(reconciled.runs['run-1'].blocks.length, 3);
  assert.equal(reconciled.runs['run-1'].blocks[0].text, 'Vou ler o arquivo.');
  assert.equal(reconciled.runs['run-1'].blocks[2].text, 'Arquivo verificado!');

  // 4. Cursor separation: pollLastSeq NEVER overwrites consumedSeq, triggering catch-up
  let stCursor = createEmptySessionTimeline('sess-A');
  stCursor = applyLiveJobEvents(stCursor, eventsInOrder.slice(0, 3)); // consumedSeq = 3
  assert.equal(stCursor.consumedSeq, 3);
  stCursor = reconcileLiveJobSnapshot(stCursor, {
    id: 'run-1',
    sessionId: 'sess-A',
    state: 'running',
    text: 'Vou ler o arquivo.',
    error: null,
    streamed: true,
    lastSeq: 10
  });
  assert.equal(stCursor.consumedSeq, 3, 'pollLastSeq must NOT advance consumedSeq');
  assert.equal(stCursor.pollLastSeq, 10);
  assert.equal(needsCatchUp(stCursor), true, 'needsCatchUp must detect gap 10 > 3');

  // 5. Streaming disabled (zero model.delta) uses snapshot text cleanly without inventing deltas
  let stNoStream = createEmptySessionTimeline('sess-A');
  stNoStream = reconcileLiveJobSnapshot(stNoStream, {
    id: 'run-nostream',
    sessionId: 'sess-A',
    state: 'completed',
    text: 'Resposta direta sem streaming.',
    error: null,
    streamed: false,
    lastSeq: 2
  });
  assert.equal(stNoStream.runs['run-nostream'].deltaCount, 0);
  assert.equal(stNoStream.runs['run-nostream'].blocks.length, 1);
  assert.equal(stNoStream.runs['run-nostream'].blocks[0].source, 'snapshot');
  assert.equal(stNoStream.runs['run-nostream'].blocks[0].text, 'Resposta direta sem streaming.');

  // 6. Session A/B isolation: Session B events are strictly ignored by Session A timeline
  const beforeIso = stInOrder;
  const afterCross = applyLiveJobEvent(beforeIso, makeEv({ seq: 99, sessionId: 'sess-B', runId: 'run-B', payload: { delta: 'VAZAMENTO' } }));
  assert.equal(afterCross, beforeIso);
  assert.equal(afterCross.runs['run-B'], undefined);
});

test('V09-E01-3 (P01): Paginated catch-up over >200 events never skips events across pages', async () => {
  const total = 450;
  const allEvents = Array.from({ length: total }, (_, i) =>
    makeEv({ seq: i + 1, type: 'model.delta', payload: { delta: 'x', step: 1 } })
  );
  const calls = [];
  const fakeRpc = async (method, params) => {
    assert.equal(method, 'chat.events');
    calls.push(params);
    const after = Number(params.afterSeq || 0);
    const lim = Number(params.limit || 200);
    return allEvents.filter(e => e.seq > after).slice(0, lim);
  };

  const pageRes = await fetchJobEventsPaginated({
    sessionId: 'sess-A',
    runId: 'run-1',
    afterSeq: 0,
    pageSize: 200,
    rpc: fakeRpc
  });
  assert.equal(calls.length, 3, '450 events with pageSize 200 must fetch 3 pages (200 + 200 + 50)');
  assert.equal(pageRes.events.length, 450);
  assert.equal(pageRes.lastSeq, 450);
  assert.equal(pageRes.hasMore, false);

  const st = applyLiveJobEvents(createEmptySessionTimeline('sess-A'), pageRes.events);
  assert.equal(st.consumedSeq, 450);
  assert.equal(st.runs['run-1'].blocks[0].text.length, 450);
});

test('V09-E01-4 (E2E): Real web-local SSE + reconnection + fallback chat.events + Session A/B concurrency + F5 reconstruction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-v09-e01-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'marker.txt'), 'V09-E01-REAL-MARKER-8842', 'utf8');

  const noni = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/e01-stream',
              owned_by: 'fixture',
              capabilities: { tools: true, streaming: true, streamUsage: true, contextWindow: 128000 }
            }
          ]
        })
      );
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const lastMsg = body.messages.at(-1);
      const hasTool = lastMsg?.role === 'tool';
      const userMsg = [...body.messages].reverse().find(m => m.role === 'user')?.content || '';

      if (String(userMsg).includes('NO_STREAM')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { role: 'assistant', content: 'RESPOSTA-JSON-SEM-STREAM' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })
        );
      }

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const writeChunk = (delta, finish = null, usage = null) => {
          const frame = { model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] };
          if (usage) frame.usage = usage;
          res.write('data: ' + JSON.stringify(frame) + '\n\n');
        };
        if (!hasTool) {
          writeChunk({ role: 'assistant', content: 'Iniciando ' });
          await new Promise(r => setTimeout(r, 25));
          writeChunk({ content: 'leitura de marker.txt.' });
          await new Promise(r => setTimeout(r, 25));
          writeChunk({
            tool_calls: [{ index: 0, id: 'call_e01_read', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }]
          });
          writeChunk({ tool_calls: [{ index: 0, function: { arguments: '"marker.txt"}' } }] }, 'tool_calls');
          return res.end('data: [DONE]\n\n');
        }
        const observed = JSON.parse(lastMsg.content)?.data || '';
        writeChunk({ role: 'assistant', content: 'Confirmado: ' });
        await new Promise(r => setTimeout(r, 25));
        writeChunk({ content: String(observed) }, 'stop', { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 });
        return res.end('data: [DONE]\n\n');
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
    }
    res.writeHead(404).end();
  });

  await new Promise(ok => noni.listen(0, '127.0.0.1', ok));
  const noniUrl = loopbackOrigin(noni.address().port);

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
      const body = await r.json();
      if (!r.ok || !body.ok) throw new Error(method + ': ' + body.error);
      return body.result;
    };

    // Create two concurrent sessions A & B
    const sA = await webRpc('sessions.create', { workspace });
    const sB = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sA.id, mode: 'execute', permission: 'auto' });
    await webRpc('sessions.setExecution', { sessionId: sB.id, mode: 'execute', permission: 'auto' });

    const startedA = await webRpc('chat.start', { sessionId: sA.id, model: 'fixture/e01-stream', text: 'Leia marker.txt' });
    const startedB = await webRpc('chat.start', { sessionId: sB.id, model: 'fixture/e01-stream', text: 'NO_STREAM teste' });

    // Consume SSE for session A, abort mid-stream to simulate disconnect, then catch up via chat.events!
    const sseAbort = new AbortController();
    const sseEvents = [];
    const sseResp = await fetch(`${origin}/api/events?sessionId=${encodeURIComponent(sA.id)}&runId=${encodeURIComponent(startedA.id)}&afterSeq=0`, {
      headers: { 'x-kutter-local': '1', 'x-kutter-session': proof, origin, cookie },
      signal: sseAbort.signal
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    while (sseEvents.length < 3) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const frames = sseBuf.split(/\r?\n\r?\n/);
      sseBuf = frames.pop() || '';
      for (const f of frames) {
        const line = f.split(/\r?\n/).find(l => l.startsWith('data:'));
        if (line) sseEvents.push(JSON.parse(line.slice(5).trim()));
      }
    }
    // Simulate SSE failure/drop after 3 events
    sseAbort.abort();
    await reader.cancel().catch(() => {});

    // Wait for both concurrent runs to settle via chat.poll
    let pollA = startedA;
    let pollB = startedB;
    for (let i = 0; i < 60; i++) {
      if (['queued', 'running', 'waiting_tool'].includes(pollA.state)) {
        pollA = await webRpc('chat.poll', { sessionId: sA.id, id: startedA.id });
      }
      if (['queued', 'running', 'waiting_tool'].includes(pollB.state)) {
        pollB = await webRpc('chat.poll', { sessionId: sB.id, id: startedB.id });
      }
      if (pollA.state === 'completed' && pollB.state === 'completed') break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(pollA.state, 'completed');
    assert.equal(pollB.state, 'completed');

    // Reconnect/fallback catch-up from consumedSeq (NOT pollA.lastSeq!)
    let tlA = applyLiveJobEvents(createEmptySessionTimeline(sA.id), sseEvents);
    const consumedBeforeCatchup = tlA.consumedSeq;
    tlA = reconcileLiveJobSnapshot(tlA, pollA);
    assert.equal(tlA.consumedSeq, consumedBeforeCatchup, 'Reconcile must not skip consumedSeq');
    assert.equal(needsCatchUp(tlA), true);

    const catchup = await fetchJobEventsPaginated({
      sessionId: sA.id,
      runId: startedA.id,
      afterSeq: tlA.consumedSeq,
      rpc: webRpc
    });
    tlA = applyLiveJobEvents(tlA, catchup.events);
    tlA = reconcileLiveJobSnapshot(tlA, pollA);

    const runA = tlA.runs[startedA.id];
    assert.equal(runA.blocks.length, 3, `Expected texto -> tool -> texto, got ${JSON.stringify(runA.blocks)}`);
    assert.equal(runA.blocks[0].kind, 'text');
    assert.equal(runA.blocks[0].text, 'Iniciando leitura de marker.txt.');
    assert.equal(runA.blocks[1].kind, 'tool');
    assert.equal(runA.blocks[1].name, 'read_file');
    assert.equal(runA.blocks[1].target, 'marker.txt');
    assert.equal(runA.blocks[1].status, 'completed');
    assert.equal(runA.blocks[2].kind, 'text');
    assert.equal(runA.blocks[2].text, 'Confirmado: V09-E01-REAL-MARKER-8842');

    // Verify NO raw tool delta arguments were ever emitted in job_events
    const rawEventsA = await webRpc('chat.events', { sessionId: sA.id, runId: startedA.id, afterSeq: 0, limit: 200 });
    assert.equal(rawEventsA.some(e => e.payload && ('argumentsDelta' in e.payload || 'rawArguments' in e.payload)), false);

    // Simulate F5 fresh reload reconstruction on Session A & non-streaming Session B
    const f5EventsA = await fetchJobEventsPaginated({ sessionId: sA.id, afterSeq: 0, rpc: webRpc });
    let f5TlA = applyLiveJobEvents(createEmptySessionTimeline(sA.id), f5EventsA.events);
    f5TlA = reconcileLiveJobSnapshot(f5TlA, pollA);
    assert.equal(f5TlA.runs[startedA.id].blocks.length, 3);
    assert.equal(f5TlA.runs[startedA.id].blocks[2].text, 'Confirmado: V09-E01-REAL-MARKER-8842');

    const f5EventsB = await fetchJobEventsPaginated({ sessionId: sB.id, afterSeq: 0, rpc: webRpc });
    let f5TlB = applyLiveJobEvents(createEmptySessionTimeline(sB.id), f5EventsB.events);
    f5TlB = reconcileLiveJobSnapshot(f5TlB, pollB);
    assert.equal(f5TlB.runs[startedB.id].deltaCount, 0, 'Non-streamed response must not invent model.delta');
    assert.equal(f5TlB.runs[startedB.id].blocks[0].text, 'RESPOSTA-JSON-SEM-STREAM');
    assert.equal(f5TlB.runs[startedA.id], undefined, 'Session B must remain strictly isolated from Session A');

    // Regression: user message must be persisted before job creation (never below its own reply) and not duplicated
    const msgsA = await webRpc('sessions.messages', { sessionId: sA.id });
    const userMsgsA = msgsA.filter(m => m.role === 'user');
    assert.equal(userMsgsA.length, 1, 'User message must be stored exactly once');
    assert.equal(userMsgsA[0].content, 'Leia marker.txt');
    assert.ok(
      userMsgsA[0].createdAt <= pollA.createdAt,
      `Expected user message (${userMsgsA[0].createdAt}) <= job createdAt (${pollA.createdAt})`
    );

    // UI integration checks in main.tsx
    const mainTsx = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
    assert.ok(mainTsx.includes('LiveAgentRunView'), 'main.tsx must render LiveAgentRunView');
    assert.ok(mainTsx.includes('fetchJobEventsPaginated'), 'main.tsx must use paginated catch-up');
    assert.ok(mainTsx.includes('shouldRefreshInspectorForEvent'), 'main.tsx must gate Inspector refresh');
    assert.ok(mainTsx.includes('Voltar ao vivo'), 'main.tsx must expose Voltar ao vivo scroll button');
    assert.ok(mainTsx.includes('resolveLiveRunSortTimes'), 'main.tsx must align legacy user/run timestamps');
  } finally {
    if (web.exitCode === null) {
      web.kill();
      await new Promise(ok => {
        web.once('exit', ok);
        setTimeout(ok, 4000).unref();
      });
    }
    noni.closeAllConnections();
    await new Promise(ok => noni.close(ok));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('V09-E01-5: resolveLiveRunSortTimes keeps user input above live-run in both new and legacy persisted sessions', () => {
  // Legacy race: job created at .000Z, user message stored at .018Z, run completed at 36.9s later
  const runs = [
    { runId: 'run-1', createdAt: '2026-12-16T10:00:00.000Z', updatedAt: '2026-12-16T10:00:02.000Z', state: 'completed' },
    { runId: 'run-2', createdAt: '2026-12-16T10:01:00.000Z', updatedAt: '2026-12-16T10:01:36.900Z', state: 'completed' }
  ];
  const userMessages = [
    { id: 'u1', createdAt: '2026-12-16T09:59:59.990Z' }, // Normal order (fixed server)
    { id: 'u2', createdAt: '2026-12-16T10:01:00.025Z' }  // Legacy delayed persistence
  ];

  const sortTimes = resolveLiveRunSortTimes(runs, userMessages);
  assert.equal(sortTimes['run-1'], '2026-12-16T10:00:00.000Z');
  assert.equal(sortTimes['run-2'], '2026-12-16T10:01:00.025Z');

  const items = [
    ...userMessages.map(m => ({ id: m.id, time: m.createdAt, order: 0 })),
    ...runs.map((r, idx) => ({ id: r.runId, time: sortTimes[r.runId], order: 100000 + idx }))
  ].sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order);

  assert.deepEqual(items.map(x => x.id), ['u1', 'run-1', 'u2', 'run-2']);
});
