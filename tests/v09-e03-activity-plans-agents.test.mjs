import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyLiveJobEvents,
  computeLiveRunMetrics,
  computeLiveRunSummary,
  createEmptySessionTimeline,
  deriveLiveActivity,
  groupConsecutiveReadBlocks,
  reconcileLiveJobSnapshot,
  sanitizeSafeExternalUrl,
  validatePlanTransition
} from '../apps/desktop/src/live-agent-events.ts';

const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');

function makeEv(overrides) {
  return {
    seq: 1,
    runId: 'run-e03',
    sessionId: 'sess-e03',
    turnId: 'turn-e03',
    callId: null,
    parentRunId: null,
    type: 'run.running',
    state: 'running',
    payload: null,
    at: '2026-12-15T23:45:00.000Z',
    ...overrides
  };
}

test('V09-E03-1 (P03/P06/P07 unit): Activity phases, plan transitions/evidence, safe URLs, read grouping, N/D metrics & honest failure summary', () => {
  // 1. Safe external URLs
  assert.equal(sanitizeSafeExternalUrl('https://example.com/docs?q=1'), 'https://example.com/docs?q=1');
  assert.equal(sanitizeSafeExternalUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSafeExternalUrl('data:text/html,<h1>x</h1>'), null);
  assert.equal(sanitizeSafeExternalUrl('file:///C:/Windows/win.ini'), null);

  // 2. Plan transitions distinguish verified vs declaredOnly and block invalid regression
  const declared = validatePlanTransition('running', 'completed', { evidenceVerified: false });
  assert.equal(declared.allowed, true);
  assert.equal(declared.declaredOnly, true);
  const verified = validatePlanTransition('running', 'completed', { evidenceVerified: true });
  assert.equal(verified.allowed, true);
  assert.equal(verified.declaredOnly, false);
  const regressed = validatePlanTransition('completed', 'pending');
  assert.equal(regressed.allowed, false);
  assert.equal(regressed.status, 'completed');

  // 3. Activity indicator: before text arrives -> "Consultando modelo" (never private thought)
  let tl = createEmptySessionTimeline('sess-e03');
  tl = applyLiveJobEvents(tl, [
    makeEv({ seq: 1, type: 'run.queued', state: 'queued', payload: { model: 'fixture/luna' } }),
    makeEv({ seq: 2, type: 'model.request', state: 'running', payload: { step: 1, model: 'fixture/luna', stream: true } })
  ]);
  const actModel = deriveLiveActivity(tl.runs['run-e03']);
  assert.equal(actModel.phase, 'consulting_model');
  assert.equal(actModel.label, 'Consultando modelo');

  // During read_file -> Investigando
  tl = applyLiveJobEvents(tl, [
    makeEv({ seq: 3, type: 'tool.start', state: 'waiting_tool', callId: 'c1', payload: { name: 'read_file', step: 1, target: 'a.ts' } })
  ]);
  assert.equal(deriveLiveActivity(tl.runs['run-e03']).label, 'Investigando');

  // Complete c1 and c2 consecutive reads, start c3 running read -> group only completed reads, keep c3 ungrouped
  tl = applyLiveJobEvents(tl, [
    makeEv({ seq: 4, type: 'tool.result', state: 'running', callId: 'c1', payload: { name: 'read_file', status: 'completed', target: 'a.ts', durationMs: 10 } }),
    makeEv({ seq: 5, type: 'tool.start', state: 'waiting_tool', callId: 'c2', payload: { name: 'search_text', step: 1, target: 'foo' } }),
    makeEv({ seq: 6, type: 'tool.result', state: 'running', callId: 'c2', payload: { name: 'search_text', status: 'completed', target: 'foo', count: 2, durationMs: 12 } }),
    makeEv({ seq: 7, type: 'tool.start', state: 'waiting_tool', callId: 'c3', payload: { name: 'read_file', step: 1, target: 'b.ts' } })
  ]);
  const grouped = groupConsecutiveReadBlocks(tl.runs['run-e03'].blocks, { groupReads: true });
  assert.equal(grouped.length, 2, '2 completed consecutive reads grouped + 1 running read kept expanded');
  assert.equal(grouped[0].kind, 'read_group');
  assert.equal(grouped[0].blocks.length, 2);
  assert.equal(grouped[1].kind, 'single');
  assert.equal(grouped[1].block.callId, 'c3');

  // During run_test -> Verificando
  tl = applyLiveJobEvents(tl, [
    makeEv({ seq: 8, type: 'tool.result', state: 'running', callId: 'c3', payload: { name: 'read_file', status: 'completed', target: 'b.ts', durationMs: 5 } }),
    makeEv({ seq: 9, type: 'tool.start', state: 'waiting_tool', callId: 'c4', payload: { name: 'run_test', step: 2, command: 'npm test' } })
  ]);
  assert.equal(deriveLiveActivity(tl.runs['run-e03']).label, 'Verificando');

  // Absent metrics stay null (never invented) and failed run forbids declaredSuccessAllowed
  tl = applyLiveJobEvents(tl, [
    makeEv({ seq: 10, type: 'tool.result', state: 'running', callId: 'c4', payload: { name: 'run_test', status: 'completed', exitCode: 1, durationMs: 50 } }),
    makeEv({ seq: 11, type: 'run.failed', state: 'failed', payload: { error: 'Test suite failed' } })
  ]);
  const metrics = computeLiveRunMetrics(tl.runs['run-e03']);
  assert.equal(metrics.ttftMs, null, 'Absent TTFT must remain null (N/D)');
  assert.equal(metrics.inputTokens, null, 'Absent inputTokens must remain null (N/D)');
  assert.equal(metrics.tokensPerSec, null, 'Absent token rate must remain null (N/D)');
  const summary = computeLiveRunSummary(tl.runs['run-e03']);
  assert.equal(summary.status, 'failed');
  assert.equal(summary.declaredSuccessAllowed, false, 'Failed job must NEVER declare success');
  assert.equal(summary.testsFailed, 1);
  assert.ok(summary.blockers.length >= 1);
});

test('V09-E03-2 (P03/P06/P07 E2E): Skill + memory count + subagent card + checkpoint + planUpdate + chat.guide at safe boundary + F5 persistence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-v09-e03-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(join(workspace, '.agents', 'skills', 'e03-skill'), { recursive: true });
  await writeFile(
    join(workspace, '.agents', 'skills', 'e03-skill', 'SKILL.md'),
    '---\nname: e03-skill\ndescription: Skill E03 para auditoria segura\n---\nUse read_file antes de editar.\n',
    'utf8'
  );
  await writeFile(join(workspace, 'one.txt'), 'FILE-ONE-E03\n', 'utf8');
  await writeFile(join(workspace, 'two.txt'), 'FILE-TWO-E03\n', 'utf8');

  let receivedGuidanceInPrompt = false;
  const noni = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/e03-orch',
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
      const messages = body.messages || [];
      if (messages.some(m => m.role === 'user' && String(m.content || '').includes('GUIDANCE-E03-OK'))) {
        receivedGuidanceInPrompt = true;
      }

      // Detect subagent investigator call (read-only system prompt)
      const isSubagent = messages.some(m => m.role === 'system' && String(m.content || '').includes('investigator'));
      const toolMsgs = messages.filter(m => m.role === 'tool');

      const replyJsonOrSse = (content, toolCalls = null) => {
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const delta = toolCalls
            ? {
                role: 'assistant',
                tool_calls: toolCalls.map((tc, index) => ({
                  index,
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) }
                }))
              }
            : { role: 'assistant', content };
          const frame = {
            model: body.model,
            choices: [{ index: 0, delta, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40 } }
          };
          res.write('data: ' + JSON.stringify(frame) + '\n\n');
          return res.end('data: [DONE]\n\n');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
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
            usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 }
          })
        );
      };

      if (isSubagent) {
        if (toolMsgs.length === 0) {
          return replyJsonOrSse(null, [{ id: 'sub_read', name: 'read_file', args: { path: 'one.txt' } }]);
        }
        return replyJsonOrSse('Subagente confirmou FILE-ONE-E03.');
      }

      // Parent orchestrator: 2 consecutive reads -> slow pause for guidance -> delegate_subagent -> write_file -> finish
      if (toolMsgs.length === 0) {
        // Small delay so test can enqueue chat.guide while job is running
        await new Promise(r => setTimeout(r, 250));
        return replyJsonOrSse(null, [
          { id: 'c_r1', name: 'read_file', args: { path: 'one.txt' } },
          { id: 'c_r2', name: 'read_file', args: { path: 'two.txt' } }
        ]);
      }
      if (toolMsgs.length === 2) {
        return replyJsonOrSse(null, [
          {
            id: 'c_sub',
            name: 'delegate_subagent',
            args: { role: 'investigator', task: 'Verifique one.txt', resource: '.' }
          }
        ]);
      }
      if (toolMsgs.length === 3) {
        return replyJsonOrSse(null, [
          { id: 'c_w1', name: 'write_file', args: { path: 'e03-out.txt', content: 'CHECKPOINT-E03\n' } }
        ]);
      }
      return replyJsonOrSse('Execução E03 concluída com sucesso.');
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

    const sess = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sess.id, mode: 'orchestrate', permission: 'auto' });

    // Seed one project memory relevant to the audit prompt so memory.context emits count >= 1 without leaking content
    await webRpc('memory.write', {
      sessionId: sess.id,
      key: 'padrao-auditar',
      text: 'Ao auditar arquivos, preferir evidência objetiva em testes E03',
      layer: 'PROJECT'
    });

    // Start run
    const started = await webRpc('chat.start', {
      sessionId: sess.id,
      model: 'fixture/e03-orch',
      text: 'Use e03-skill para auditar one.txt, delegar e gravar e03-out.txt'
    });

    // Enqueue operator guidance at safe step boundary + update structured plan metadata
    const guided = await webRpc('chat.guide', {
      sessionId: sess.id,
      id: started.id,
      text: 'GUIDANCE-E03-OK manter formato conciso'
    });
    assert.equal(guided.queued, true);

    await webRpc('chat.planUpdate', {
      sessionId: sess.id,
      id: started.id,
      items: [
        { id: 'P00', description: 'Ler arquivos base', status: 'completed', evidence: 'one.txt + two.txt', evidenceVerified: true },
        { id: 'P01', description: 'Delegar investigador e gerar saída', status: 'running', dependencies: ['P00'] }
      ]
    });

    // Wait for completion
    let job = started;
    for (let i = 0; i < 120; i++) {
      job = await webRpc('chat.poll', { sessionId: sess.id, id: started.id });
      if (['completed', 'failed', 'cancelled'].includes(job.state)) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(job.state, 'completed');
    assert.equal(receivedGuidanceInPrompt, true, 'Queued guidance must be injected at safe step boundary');

    // Reconstruct timeline from persisted job_events (F5 simulation)
    const events = await webRpc('chat.events', { sessionId: sess.id, runId: started.id, afterSeq: 0, limit: 200 });
    const tl = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sess.id), events), job);
    const run = tl.runs[started.id];

    // Verify P03 checklist persisted across F5
    assert.equal(run.planItems.length, 2);
    assert.equal(run.planItems[0].id, 'P00');
    assert.equal(run.planItems[0].evidenceVerified, true);
    assert.equal(run.planItems[0].declaredOnly, false);

    // Verify P06 subagent card grouped with real role and real model separated
    assert.equal(run.subagentOrder.length, 1);
    const sub = run.subagents[run.subagentOrder[0]];
    assert.equal(sub.role, 'investigator');
    assert.equal(sub.model, 'fixture/e03-orch');
    assert.equal(sub.status, 'completed');

    // Verify P06 memory count without leaking content
    assert.ok(run.memorySummary && run.memorySummary.count >= 1);
    assert.equal(JSON.stringify(run.memorySummary).includes('Preferir evidência objetiva'), false);

    // Verify P07 guidance queued -> applied
    assert.ok(run.guidance.some(g => g.status === 'queued'));
    assert.ok(run.guidance.some(g => g.status === 'applied'));

    // Verify P07 checkpoint generated from confirmed write_file
    assert.ok(run.checkpoints.some(c => c.kind === 'file_edit' && c.path === 'e03-out.txt' && Boolean(c.sha256)));

    // Verify P07 consecutive reads grouping + final summary + observed metrics
    const grouped = groupConsecutiveReadBlocks(run.blocks, { groupReads: true });
    assert.ok(grouped.some(g => g.kind === 'read_group' && g.blocks.length === 2));

    const summary = computeLiveRunSummary(run);
    assert.equal(summary.declaredSuccessAllowed, true);
    assert.deepEqual(summary.uniqueFilesRead.sort(), ['one.txt', 'two.txt']);
    assert.deepEqual(summary.uniqueFilesChanged, ['e03-out.txt']);
    assert.equal(summary.confirmedDiffsCount, 1);
    assert.equal(summary.subagentsCount, 1);
    assert.ok(summary.metrics.totalDurationMs !== null && summary.metrics.totalDurationMs >= 0);
    assert.ok(summary.metrics.inputTokens > 0 && summary.metrics.outputTokens > 0);

    // UI wiring parity checks
    const intelUi = await readFile(resolve('apps/desktop/src/live-agent-intelligence-v09.tsx'), 'utf8');
    assert.ok(intelUi.includes('LiveActivityBarV09'));
    assert.ok(intelUi.includes('LivePlanChecklistV09'));
    assert.ok(intelUi.includes('LiveIntelligencePanelV09'));
    assert.ok(intelUi.includes('LiveGuidanceBarV09'));
    assert.ok(intelUi.includes('LiveCheckpointsV09'));
    assert.ok(intelUi.includes('LiveFinalSummaryV09'));
    // Verify thinking time panel, show/hide toggle and input/output copy buttons exist in UI source
    const liveViewSrc = await readFile(resolve('apps/desktop/src/live-agent-v09.tsx'), 'utf8');
    const liveIntelSrc = await readFile(resolve('apps/desktop/src/live-agent-intelligence-v09.tsx'), 'utf8');
    const mainSrc = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
    assert.ok(liveIntelSrc.includes('LiveThinkingTimePanelV09'), 'Thinking time panel component must exist');
    assert.ok(liveIntelSrc.includes('Ocultar thinking') && liveIntelSrc.includes('Ver tempo de thinking'), 'Thinking panel must support hide/show toggle');
    assert.ok(liveViewSrc.includes('Copiar output') && mainSrc.includes('Copiar input'), 'Input and output copy actions must be exposed');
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

test('V09-E03-3: Thinking duration and reasoning tokens are computed strictly from observed telemetry without fabrication', () => {
  // 1. Explicit reasoning stream timing + reasoning tokens
  let tlReasoning = createEmptySessionTimeline('sess-think');
  tlReasoning = applyLiveJobEvents(tlReasoning, [
    makeEv({ seq: 1, runId: 'r-think', sessionId: 'sess-think', type: 'run.queued', state: 'queued', payload: { model: 'fixture/reasoner' } }),
    makeEv({
      seq: 2,
      runId: 'r-think',
      sessionId: 'sess-think',
      type: 'model.completed',
      state: 'completed',
      payload: {
        step: 1,
        model: 'fixture/reasoner',
        effort: 'high',
        latencyMs: 2400,
        ttftMs: 1850,
        thinkingMs: 1720,
        reasoningTokens: 412,
        streamed: true,
        usage: { inputTokens: 120, outputTokens: 540, cacheTokens: 0 }
      }
    })
  ]);
  const m1 = computeLiveRunMetrics(tlReasoning.runs['r-think']);
  assert.equal(m1.thinkingDurationMs, 1720);
  assert.equal(m1.thinkingSource, 'reasoning_stream');
  assert.equal(m1.reasoningTokens, 412);
  assert.equal(m1.effort, 'high');

  // 2. Streaming model without explicit reasoning deltas falls back to observed TTFT wait
  let tlTtft = createEmptySessionTimeline('sess-think');
  tlTtft = applyLiveJobEvents(tlTtft, [
    makeEv({ seq: 1, runId: 'r-ttft', sessionId: 'sess-think', type: 'run.queued', state: 'queued', payload: { model: 'fixture/flash' } }),
    makeEv({
      seq: 2,
      runId: 'r-ttft',
      sessionId: 'sess-think',
      type: 'model.completed',
      state: 'completed',
      payload: { step: 1, model: 'fixture/flash', latencyMs: 1100, ttftMs: 640, streamed: true }
    })
  ]);
  const m2 = computeLiveRunMetrics(tlTtft.runs['r-ttft']);
  assert.equal(m2.thinkingDurationMs, 640);
  assert.equal(m2.thinkingSource, 'ttft_wait');
  assert.equal(m2.reasoningTokens, null);

  // 3. Absent thinking & TTFT stays null (N/D), never invented
  let tlAbsent = createEmptySessionTimeline('sess-think');
  tlAbsent = applyLiveJobEvents(tlAbsent, [
    makeEv({ seq: 1, runId: 'r-none', sessionId: 'sess-think', type: 'run.queued', state: 'queued', payload: { model: 'fixture/basic' } }),
    makeEv({ seq: 2, runId: 'r-none', sessionId: 'sess-think', type: 'model.completed', state: 'completed', payload: { step: 1, model: 'fixture/basic', streamed: false } })
  ]);
  const m3 = computeLiveRunMetrics(tlAbsent.runs['r-none']);
  assert.equal(m3.thinkingDurationMs, null);
  assert.equal(m3.thinkingSource, null);
  assert.equal(m3.reasoningTokens, null);
});
