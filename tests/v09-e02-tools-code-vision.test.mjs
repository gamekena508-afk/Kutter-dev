import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyLiveJobEvents,
  createEmptySessionTimeline,
  extractSafeStreamingWritePreview,
  findPairedBeforeAfterImages,
  parseUnifiedDiffLines,
  reconcileLiveJobSnapshot,
  stripAnsiAndControl
} from '../apps/desktop/src/live-agent-events.ts';

const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');
const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

test('V09-E02-1 (P02/P04/P05 unit): ANSI sanitization, unified diff line numbers, bounded partial JSON preview, write phases, retry link & before/after pairing', () => {
  // 1. ANSI CSI/OSC escape sequences and unsafe control chars are stripped without executable HTML
  const dirtyTerminal = '\u001b[31mFAIL\u001b[0m: \u001b]0;title\u0007<script>alert(1)</script>\r\nline2\u0000\u0007';
  const cleanTerminal = stripAnsiAndControl(dirtyTerminal);
  assert.equal(cleanTerminal, 'FAIL: <script>alert(1)</script>\nline2');
  assert.equal(cleanTerminal.includes('\u001b'), false);

  // 2. Unified diff parser preserves real line numbers and +/- counts
  const diffSample = [
    '--- a/src/demo.ts',
    '+++ b/src/demo.ts',
    '@@ -10,3 +10,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 20;',
    '+const c = 30;',
    ' export { a, b };'
  ].join('\n');
  const parsed = parseUnifiedDiffLines(diffSample);
  assert.equal(parsed.addedLines, 2);
  assert.equal(parsed.removedLines, 1);
  const removed = parsed.lines.find(l => l.kind === 'remove');
  const added = parsed.lines.filter(l => l.kind === 'add');
  assert.equal(removed.oldLine, 11);
  assert.equal(removed.newLine, null);
  assert.equal(added[0].newLine, 11);
  assert.equal(added[1].newLine, 12);

  // 3. Safe incremental write preview parser handles incomplete JSON without executing or leaking secrets
  const incomplete = '{"path":"src/hello.ts","content":"const token = \\"Bearer SECRET_TOKEN_1234567890\\";\\nconsole.log(1';
  const preview = extractSafeStreamingWritePreview('write_file', incomplete);
  assert.equal(preview.path, 'src/hello.ts');
  assert.equal(preview.complete, false);
  assert.equal(preview.preview.includes('SECRET_TOKEN_1234567890'), false);
  assert.ok(preview.preview.includes('[CREDENCIAL OCULTA]'));
  assert.equal(extractSafeStreamingWritePreview('read_file', incomplete), null, 'Non-write tool must return null');
  assert.equal(extractSafeStreamingWritePreview('write_file', '{"broken": 123'), null, 'Unreliable JSON without fields returns null');

  // 4. Retry linkage & before/after pairing (requires 2 real distinct images, never fabricates)
  let tl = createEmptySessionTimeline('sess-u');
  tl = applyLiveJobEvents(tl, [
    {
      seq: 1,
      runId: 'r1',
      sessionId: 'sess-u',
      turnId: 't1',
      callId: 'c_fail',
      parentRunId: null,
      type: 'tool.start',
      state: 'waiting_tool',
      payload: { name: 'run_script', step: 1, target: 'flaky.mjs', command: 'node flaky.mjs' },
      at: '2026-12-15T23:30:00.000Z'
    },
    {
      seq: 2,
      runId: 'r1',
      sessionId: 'sess-u',
      turnId: 't1',
      callId: 'c_fail',
      parentRunId: null,
      type: 'process.exit',
      state: 'waiting_tool',
      payload: { name: 'run_script', step: 1, exitCode: 1, cwd: '.', durationMs: 20 },
      at: '2026-12-15T23:30:01.000Z'
    },
    {
      seq: 3,
      runId: 'r1',
      sessionId: 'sess-u',
      turnId: 't1',
      callId: 'c_fail',
      parentRunId: null,
      type: 'tool.result',
      state: 'running',
      payload: { name: 'run_script', step: 1, status: 'completed', exitCode: 1, target: 'flaky.mjs', command: 'node flaky.mjs' },
      at: '2026-12-15T23:30:01.050Z'
    },
    {
      seq: 4,
      runId: 'r1',
      sessionId: 'sess-u',
      turnId: 't1',
      callId: 'c_ok',
      parentRunId: null,
      type: 'tool.start',
      state: 'waiting_tool',
      payload: { name: 'run_script', step: 2, target: 'flaky.mjs', command: 'node flaky.mjs' },
      at: '2026-12-15T23:30:02.000Z'
    },
    {
      seq: 5,
      runId: 'r1',
      sessionId: 'sess-u',
      turnId: 't1',
      callId: 'c_ok',
      parentRunId: null,
      type: 'tool.result',
      state: 'running',
      payload: { name: 'run_script', step: 2, status: 'completed', exitCode: 0, target: 'flaky.mjs', command: 'node flaky.mjs' },
      at: '2026-12-15T23:30:02.100Z'
    }
  ]);
  const run = tl.runs.r1;
  assert.equal(run.blocks[0].status, 'failed', 'exitCode 1 must mark tool block as failed');
  assert.equal(run.blocks[1].status, 'completed');
  assert.equal(run.blocks[1].retryOfCallId, 'c_fail', 'Retry must link to prior failed callId');
  assert.equal(findPairedBeforeAfterImages(run.blocks), null, 'Never fabricate before/after when <2 real images');
});

test('V09-E02-2 (P02/P04/P05 E2E): Files/diff/deny/conflict, chunked terminal exit 1->rerun 0, inline approval lifecycle, real screenshot/vision/before-after & cross-session block', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-v09-e02-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'marker.txt'), 'E02-MARKER-READ-5190\nline-two\n', 'utf8');
  await writeFile(join(workspace, 'editable.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  await writeFile(
    join(workspace, 'flaky.mjs'),
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      'const flag = "flaky-ran.flag";',
      'process.stdout.write("\\x1b[32mCHUNK-1\\x1b[0m\\n");',
      'setTimeout(() => {',
      '  process.stderr.write("WARN-CHUNK-2\\n");',
      '  if (!existsSync(flag)) { writeFileSync(flag, "1"); process.exit(1); }',
      '  process.stdout.write("RERUN-PASS\\n");',
      '  process.exit(0);',
      '}, 40);'
    ].join('\n'),
    'utf8'
  );

  // Local fixture web page for real Playwright before/after screenshots
  let pageState = 'ANTES-E02';
  const pageFixture = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><body style="margin:0;padding:24px;font-family:sans-serif;background:${
        pageState === 'ANTES-E02' ? '#111827' : '#064e3b'
      };color:#fff"><h1>${pageState}</h1></body></html>`
    );
  });
  await new Promise(ok => pageFixture.listen(0, '127.0.0.1', ok));
  const fixtureUrl = loopbackOrigin(pageFixture.address().port) + '/';

  const noni = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/e02-vision',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: true, streaming: true, streamUsage: true, contextWindow: 128000 }
            },
            {
              id: 'fixture/e02-novision',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: false, streaming: true, streamUsage: true, contextWindow: 128000 }
            }
          ]
        })
      );
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);

      // Direct vision analyze_image call (content array with image_url)
      const lastUser = [...body.messages].reverse().find(m => m.role === 'user');
      if (Array.isArray(lastUser?.content) && lastUser.content.some(c => c?.type === 'image_url')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { role: 'assistant', content: 'Análise real: página exibe título visível.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 }
          })
        );
      }

      const userPrompt = String(lastUser?.content || '');
      const toolMsgs = body.messages.filter(m => m.role === 'tool');

      const sendReply = (content, toolCalls = null) => {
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
          res.write(
            'data: ' +
              JSON.stringify({
                model: body.model,
                choices: [{ index: 0, delta, finish_reason: toolCalls ? 'tool_calls' : 'stop' }]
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

      // Scenario 1: P02 read + create + edit + conflict
      if (userPrompt.includes('CASE_FILES')) {
        if (toolMsgs.length === 0) {
          return sendReply(null, [{ id: 'c_read', name: 'read_file', args: { path: 'marker.txt' } }]);
        }
        if (toolMsgs.length === 1) {
          return sendReply(null, [{ id: 'c_create', name: 'write_file', args: { path: 'created.txt', content: 'linha1\nlinha2\n' } }]);
        }
        if (toolMsgs.length === 2) {
          return sendReply(null, [{ id: 'c_edit', name: 'edit_file', args: { path: 'editable.txt', oldText: 'beta', newText: 'BETA_EDITADO' } }]);
        }
        if (toolMsgs.length === 3) {
          return sendReply(null, [{ id: 'c_conflict', name: 'edit_file', args: { path: 'editable.txt', oldText: 'NAO_EXISTE', newText: 'X' } }]);
        }
        return sendReply('Fluxo de arquivos concluído.');
      }

      // Scenario 2: P02/P04 deny edit under ask permission
      if (userPrompt.includes('CASE_DENY_EDIT')) {
        if (toolMsgs.length === 0) {
          return sendReply(null, [{ id: 'c_deny_write', name: 'write_file', args: { path: 'denied.txt', content: 'NAO_GRAVAR' } }]);
        }
        return sendReply('Edição foi negada pelo operador.');
      }

      // Scenario 3: P04 flaky terminal (exit 1 then rerun exit 0)
      if (userPrompt.includes('CASE_TERMINAL')) {
        if (toolMsgs.length === 0) {
          return sendReply(null, [{ id: 'c_term_1', name: 'run_script', args: { path: 'flaky.mjs' } }]);
        }
        if (toolMsgs.length === 1) {
          return sendReply(null, [{ id: 'c_term_2', name: 'run_script', args: { path: 'flaky.mjs' } }]);
        }
        return sendReply('Rerun passou com exit 0.');
      }

      // Scenario 4: P05 real screenshots (before + after) + analyze_image
      if (userPrompt.includes('CASE_VISION')) {
        if (toolMsgs.length === 0) {
          pageState = 'ANTES-E02';
          return sendReply(null, [{ id: 'c_shot_1', name: 'screenshot', args: { target: 'browser', url: fixtureUrl } }]);
        }
        if (toolMsgs.length === 1) {
          pageState = 'DEPOIS-E02';
          return sendReply(null, [{ id: 'c_shot_2', name: 'screenshot', args: { target: 'browser', url: fixtureUrl } }]);
        }
        if (toolMsgs.length === 2) {
          return sendReply(null, [{ id: 'c_ambiguous', name: 'analyze_image', args: { artifactId: 'x', path: 'irrelevant-local.png', model: 'vision' } }]);
        }
        if (toolMsgs.length === 3) {
          const rejected = JSON.parse(toolMsgs[2].content);
          if (rejected?.error?.code !== 'image_reference_conflict') return sendReply('O erro tipado esperado não foi retornado.');
          const parsedShot = JSON.parse(toolMsgs[1].content);
          const artId = parsedShot?.data?.artifactId;
          return sendReply(null, [{ id: 'c_analyze', name: 'analyze_image', args: { artifactId: artId, model: 'vision', prompt: 'Descreva a tela' } }]);
        }
        return sendReply('Capturas antes/depois e análise visual concluídas.');
      }

      // Scenario 5: P05 vision unavailable on text-only model
      if (userPrompt.includes('CASE_NO_VISION')) {
        if (toolMsgs.length === 0) {
          return sendReply(null, [{ id: 'c_shot_nv', name: 'screenshot', args: { target: 'browser', url: fixtureUrl } }]);
        }
        if (toolMsgs.length === 1) {
          const parsedShot = JSON.parse(toolMsgs[0].content);
          return sendReply(null, [{ id: 'c_analyze_nv', name: 'analyze_image', args: { artifactId: parsedShot?.data?.artifactId, model: 'vision' } }]);
        }
        return sendReply('Modelo sem visão reportou erro honesto.');
      }

      return sendReply('ok');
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

    const webRpcRaw = async (method, params = {}) => {
      const r = await fetch(origin + '/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kutter-local': '1', 'x-kutter-session': proof, origin, cookie },
        body: JSON.stringify({ method, params })
      });
      return { status: r.status, body: await r.json() };
    };
    const webRpc = async (method, params = {}) => {
      const r = await webRpcRaw(method, params);
      if (r.status !== 200 || !r.body?.ok) throw new Error(method + ': ' + r.body?.error);
      return r.body.result;
    };
    const waitJob = async (sessionId, id, targets = ['completed', 'failed', 'cancelled']) => {
      for (let i = 0; i < 120; i++) {
        const j = await webRpc('chat.poll', { sessionId, id });
        if (targets.includes(j.state)) return j;
        await new Promise(r => setTimeout(r, 80));
      }
      throw new Error('Job timeout: ' + id);
    };

    // === 1. P02: read, create, edit (bytes/sha256/diff), conflict ===
    const sFiles = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sFiles.id, mode: 'execute', permission: 'auto' });
    const jobFiles = await webRpc('chat.start', { sessionId: sFiles.id, model: 'fixture/e02-vision', text: 'CASE_FILES' });
    const doneFiles = await waitJob(sFiles.id, jobFiles.id);
    assert.equal(doneFiles.state, 'completed');

    const evFiles = await webRpc('chat.events', { sessionId: sFiles.id, runId: jobFiles.id, afterSeq: 0, limit: 200 });
    const tlFiles = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sFiles.id), evFiles), doneFiles);
    const blocksFiles = tlFiles.runs[jobFiles.id].blocks.filter(b => b.kind === 'tool');
    assert.equal(blocksFiles.length, 4);

    // read_file
    assert.equal(blocksFiles[0].name, 'read_file');
    assert.equal(blocksFiles[0].status, 'completed');
    assert.equal(blocksFiles[0].target, 'marker.txt');
    assert.ok(blocksFiles[0].bytes > 0);

    // write_file created
    const createdDisk = await readFile(join(workspace, 'created.txt'));
    assert.equal(blocksFiles[1].name, 'write_file');
    assert.equal(blocksFiles[1].writePhase, 'confirmed');
    assert.equal(blocksFiles[1].created, true);
    assert.equal(blocksFiles[1].bytes, createdDisk.length);
    assert.equal(blocksFiles[1].sha256, sha256Hex(createdDisk));
    assert.ok(blocksFiles[1].diff.includes('+linha1'));

    // edit_file modified
    const editedDisk = await readFile(join(workspace, 'editable.txt'));
    assert.equal(blocksFiles[2].name, 'edit_file');
    assert.equal(blocksFiles[2].writePhase, 'confirmed');
    assert.equal(blocksFiles[2].sha256, sha256Hex(editedDisk));
    assert.equal(blocksFiles[2].addedLines, 1);
    assert.equal(blocksFiles[2].removedLines, 1);
    assert.ok(blocksFiles[2].diff.includes('-beta') && blocksFiles[2].diff.includes('+BETA_EDITADO'));

    // conflict error
    assert.equal(blocksFiles[3].name, 'edit_file');
    assert.equal(blocksFiles[3].writePhase, 'conflict');
    assert.equal(blocksFiles[3].status, 'failed');

    // === 2. P02/P04: deny edit under ask permission (file NOT created, phase denied) ===
    const sDeny = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sDeny.id, mode: 'execute', permission: 'ask' });
    const jobDeny = await webRpc('chat.start', { sessionId: sDeny.id, model: 'fixture/e02-vision', text: 'CASE_DENY_EDIT' });
    const waitDeny = await waitJob(sDeny.id, jobDeny.id, ['waiting_approval', 'failed']);
    assert.equal(waitDeny.state, 'waiting_approval');
    const approvalId = waitDeny.pendingApprovals[0].approvalId;

    // Verify F5 reload state while waiting_approval shows proposalDiff and awaiting_approval
    const evDenyPending = await webRpc('chat.events', { sessionId: sDeny.id, runId: jobDeny.id, afterSeq: 0, limit: 200 });
    const tlDenyPending = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sDeny.id), evDenyPending), waitDeny);
    const pendingTool = tlDenyPending.runs[jobDeny.id].blocks.find(b => b.kind === 'tool');
    assert.equal(pendingTool.writePhase, 'awaiting_approval');
    assert.equal(pendingTool.approvalId, approvalId);
    assert.ok(pendingTool.proposalDiff.includes('+NAO_GRAVAR'));

    // Deny via tools.confirm -> file must NOT exist & writePhase must become denied
    await webRpc('tools.confirm', { sessionId: sDeny.id, id: approvalId, approved: false });
    const doneDeny = await waitJob(sDeny.id, jobDeny.id);
    assert.equal(doneDeny.state, 'completed');
    const deniedExists = await stat(join(workspace, 'denied.txt')).then(() => true, () => false);
    assert.equal(deniedExists, false, 'Denied file must NEVER be written to disk');

    const evDenyFinal = await webRpc('chat.events', { sessionId: sDeny.id, runId: jobDeny.id, afterSeq: 0, limit: 200 });
    const tlDenyFinal = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sDeny.id), evDenyFinal), doneDeny);
    const deniedTool = tlDenyFinal.runs[jobDeny.id].blocks.find(b => b.kind === 'tool');
    assert.equal(deniedTool.writePhase, 'denied');
    assert.equal(deniedTool.approvalResolution, 'denied');
    assert.equal(deniedTool.errorCode, 'operator_denied');
    const denyInspector = await webRpc('inspector.events', { sessionId: sDeny.id, runId: jobDeny.id });
    assert.ok(denyInspector.some(ev => ev.callId === deniedTool.callId && ev.detail?.result?.errorCode === 'operator_denied'));

    // === 3. P04: chunked terminal stdout/stderr, ANSI sanitized, exit 1 -> linked rerun exit 0 ===
    const sTerm = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sTerm.id, mode: 'execute', permission: 'auto' });
    const jobTerm = await webRpc('chat.start', { sessionId: sTerm.id, model: 'fixture/e02-vision', text: 'CASE_TERMINAL' });
    const doneTerm = await waitJob(sTerm.id, jobTerm.id);
    assert.equal(doneTerm.state, 'completed');

    const evTerm = await webRpc('chat.events', { sessionId: sTerm.id, runId: jobTerm.id, afterSeq: 0, limit: 200 });
    const tlTerm = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sTerm.id), evTerm), doneTerm);
    const termBlocks = tlTerm.runs[jobTerm.id].blocks.filter(b => b.kind === 'tool');
    assert.equal(termBlocks.length, 2);
    assert.equal(termBlocks[0].exitCode, 1);
    assert.equal(termBlocks[0].status, 'failed');
    assert.ok(termBlocks[0].stdout.includes('CHUNK-1'));
    assert.equal(termBlocks[0].stdout.includes('\u001b'), false, 'ANSI codes must be stripped');
    assert.ok(termBlocks[0].stderr.includes('WARN-CHUNK-2'));
    assert.equal(termBlocks[1].exitCode, 0);
    assert.equal(termBlocks[1].status, 'completed');
    assert.equal(termBlocks[1].retryOfCallId, termBlocks[0].callId, 'Second run must link to failed attempt');
    assert.ok(termBlocks[1].stdout.includes('RERUN-PASS'));

    // === 4. P05: real screenshots before/after + artifacts.toolImage same sha256 + vision + cross-session block ===
    const sVis = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sVis.id, mode: 'execute', permission: 'auto' });
    const jobVis = await webRpc('chat.start', { sessionId: sVis.id, model: 'fixture/e02-vision', text: 'CASE_VISION' });
    const doneVis = await waitJob(sVis.id, jobVis.id);
    assert.equal(doneVis.state, 'completed');

    const evVis = await webRpc('chat.events', { sessionId: sVis.id, runId: jobVis.id, afterSeq: 0, limit: 200 });
    const tlVis = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sVis.id), evVis), doneVis);
    const visRun = tlVis.runs[jobVis.id];
    const visTools = visRun.blocks.filter(b => b.kind === 'tool');
    assert.equal(visTools.length, 4);
    assert.equal(visTools[2].status, 'failed');
    assert.equal(visTools[2].errorCode, 'image_reference_conflict');
    assert.equal(visTools[2].imageMeta, null);
    assert.equal(visTools[0].imageMeta.role, 'capture');
    assert.equal(visTools[1].imageMeta.role, 'capture');
    assert.notEqual(visTools[0].imageMeta.sha256, visTools[1].imageMeta.sha256, 'Before/after screenshots must differ in pixels/sha256');
    assert.equal(visTools[3].imageMeta.role, 'analyzed');
    assert.ok(visTools[3].visionAnalysis.text.includes('Análise real'));
    assert.equal(visTools[3].visionAnalysis.model, 'fixture/e02-vision');

    const paired = findPairedBeforeAfterImages(visRun.blocks);
    assert.ok(paired, 'Two real screenshots must pair for before/after comparison');
    assert.equal(paired.before.callId, visTools[0].callId);

    // Fetch real PNG via authenticated artifacts.toolImage and verify exact sha256 match
    const fetchedImg = await webRpc('artifacts.toolImage', {
      sessionId: sVis.id,
      artifactId: visTools[0].imageMeta.artifactId
    });
    assert.equal(fetchedImg.mime, 'image/png');
    assert.equal(fetchedImg.sha256, visTools[0].imageMeta.sha256);
    assert.ok(fetchedImg.width > 0 && fetchedImg.height > 0);
    assert.ok(fetchedImg.src.startsWith('data:image/png;base64,'));

    // Cross-session access to another session's screenshot artifact MUST be blocked
    const crossImg = await webRpcRaw('artifacts.toolImage', {
      sessionId: sFiles.id,
      artifactId: visTools[0].imageMeta.artifactId
    });
    assert.equal(crossImg.status, 400);
    assert.match(crossImg.body.error, /unavailable/i);

    // === 5. P05: vision unavailable on non-vision model reports honest failure (no auto-delegation) ===
    const sNoVis = await webRpc('sessions.create', { workspace });
    await webRpc('sessions.setExecution', { sessionId: sNoVis.id, mode: 'execute', permission: 'auto' });
    const jobNoVis = await webRpc('chat.start', { sessionId: sNoVis.id, model: 'fixture/e02-novision', text: 'CASE_NO_VISION' });
    const doneNoVis = await waitJob(sNoVis.id, jobNoVis.id);
    assert.equal(doneNoVis.state, 'completed');
    const evNoVis = await webRpc('chat.events', { sessionId: sNoVis.id, runId: jobNoVis.id, afterSeq: 0, limit: 200 });
    const tlNoVis = reconcileLiveJobSnapshot(applyLiveJobEvents(createEmptySessionTimeline(sNoVis.id), evNoVis), doneNoVis);
    const analyzeFailed = tlNoVis.runs[jobNoVis.id].blocks.find(b => b.kind === 'tool' && b.name === 'analyze_image');
    assert.equal(analyzeFailed.status, 'failed');
    assert.equal(analyzeFailed.errorCode, 'provider_unsupported');
    const visionInspector = await webRpc('inspector.events', { sessionId: sNoVis.id, runId: jobNoVis.id });
    assert.ok(visionInspector.some(ev => ev.callId === analyzeFailed.callId &&
      ev.stage === 'tool' && ev.status === 'failed' && ev.detail?.result?.errorCode === 'provider_unsupported'));

    // UI wiring parity checks
    const toolsUi = await readFile(resolve('apps/desktop/src/live-agent-tools-v09.tsx'), 'utf8');
    assert.ok(toolsUi.includes('artifacts.toolImage'));
    assert.ok(toolsUi.includes('LiveBeforeAfterComparison'));
    assert.ok(toolsUi.includes('Permitir') && toolsUi.includes('Negar'));
    assert.ok(toolsUi.includes('Lado a lado') && toolsUi.includes('Slider'));
  } finally {
    if (web.exitCode === null) {
      web.kill();
      await new Promise(ok => {
        web.once('exit', ok);
        setTimeout(ok, 4000).unref();
      });
    }
    pageFixture.closeAllConnections();
    await new Promise(ok => pageFixture.close(ok));
    noni.closeAllConnections();
    await new Promise(ok => noni.close(ok));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
