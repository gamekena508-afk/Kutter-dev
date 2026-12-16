import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';

const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');

const base = await mkdtemp(join(tmpdir(), 'kutter-v09-e04-'));
const workspace = join(base, 'workspace');
const capturesDir = join(base, 'captures');
await mkdir(join(workspace, '.agents', 'skills', 'e04-skill'), { recursive: true });
await mkdir(capturesDir, { recursive: true });
await writeFile(
  join(workspace, '.agents', 'skills', 'e04-skill', 'SKILL.md'),
  '---\nname: e04-skill\ndescription: Skill E04 para homologação live agent\n---\nSempre valide leitura, diff e testes.\n',
  'utf8'
);
await writeFile(join(workspace, 'alpha.txt'), 'E04-ALPHA-MARKER-7721\n', 'utf8');
await writeFile(join(workspace, 'beta.txt'), 'E04-BETA-ORIGINAL\nline-2\n', 'utf8');
await writeFile(
  join(workspace, 'check-e04.mjs'),
  [
    'import { existsSync, writeFileSync } from "node:fs";',
    'process.stdout.write("\\x1b[33mE04-TERM-CHUNK-1\\x1b[0m\\n");',
    'setTimeout(() => {',
    '  if (!existsSync("e04-pass.flag")) { writeFileSync("e04-pass.flag", "1"); process.stderr.write("FIRST-FAIL\\n"); process.exit(1); }',
    '  process.stdout.write("SECOND-PASS\\n");',
    '  process.exit(0);',
    '}, 40);'
  ].join('\n'),
  'utf8'
);

const onePixelPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pQAAAABJRU5ErkJggg==', 'base64');
await writeFile(join(workspace, 'vision-check.png'), onePixelPng);

let fixtureStage = 'ANTES-V09';
const pageFixture = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(
    `<!doctype html><html><body style="margin:0;padding:24px;font-family:sans-serif;background:${
      fixtureStage === 'ANTES-V09' ? '#1f2937' : '#065f46'
    };color:#fff"><h1>${fixtureStage}</h1><p>Fixture isolada V09 E04</p></body></html>`
  );
});
await new Promise(ok => pageFixture.listen(0, '127.0.0.1', ok));
const fixtureUrl = loopbackOrigin(pageFixture.address().port) + '/';

const noni = createServer(async (req, res) => {
  if (req.url === '/v1/models') {
    res.setHeader('content-type', 'application/json');
    return res.end(
      JSON.stringify({
        data: [
          {
            id: 'fixture/v09-homolog',
            owned_by: 'fixture',
            capabilities: { tools: true, vision: true, streaming: true, streamUsage: true, contextWindow: 128000 }
          }
        ]
      })
    );
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404);
    return res.end();
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const messages = body.messages || [];
  const lastUser = [...messages].reverse().find(m => m.role === 'user');

  // Direct analyze_image vision call
  if (Array.isArray(lastUser?.content) && lastUser.content.some(c => c?.type === 'image_url')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { role: 'assistant', content: 'Análise visual E04: captura DEPOIS-V09 confirmada em verde.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 45, completion_tokens: 16, total_tokens: 61 }
      })
    );
  }

  const isSubagent = messages.some(m => m.role === 'system' && String(m.content || '').includes('investigator'));
  const toolMsgs = messages.filter(m => m.role === 'tool');
  const promptText = String(lastUser?.content || '');

  const reply = async (content, toolCalls = null) => {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const writeFrame = (delta, finish = null, usage = null) => {
        const frame = { model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] };
        if (usage) frame.usage = usage;
        res.write('data: ' + JSON.stringify(frame) + '\n\n');
      };
      if (toolCalls) {
        if (content) {
          writeFrame({ role: 'assistant', content });
          await new Promise(r => setTimeout(r, 20));
        }
        writeFrame(
          {
            role: 'assistant',
            tool_calls: toolCalls.map((tc, index) => ({
              index,
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.args) }
            }))
          },
          'tool_calls'
        );
        return res.end('data: [DONE]\n\n');
      }
      const chunks = String(content).match(/.{1,18}/gs) || [String(content)];
      for (let i = 0; i < chunks.length; i++) {
        writeFrame(
          i === 0 ? { role: 'assistant', content: chunks[i] } : { content: chunks[i] },
          i === chunks.length - 1 ? 'stop' : null,
          i === chunks.length - 1 ? { prompt_tokens: 180, completion_tokens: 48, total_tokens: 228, prompt_tokens_details: { cached_tokens: 60 } } : null
        );
        await new Promise(r => setTimeout(r, 12));
      }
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
                  content: content || null,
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

  if (isSubagent) {
    if (toolMsgs.length === 0) {
      return await reply(null, [{ id: 'sub_read_alpha', name: 'read_file', args: { path: 'alpha.txt' } }]);
    }
    return await reply('Subagente verificou E04-ALPHA-MARKER-7721.');
  }

  if (promptText.includes('E04_MIXED_VISION_ERRORS')) {
    if (toolMsgs.length === 0) {
      return await reply(null, [
        { id: 'c_e04_plan_block', name: 'run_command', args: { executable: 'node', args: ['--version'] } },
        { id: 'c_e04_other_model', name: 'analyze_image', args: { path: 'vision-check.png', model: 'fixture/unselected' } }
      ]);
    }
    return await reply('As duas causas devem aparecer separadamente.');
  }

  if (promptText.includes('E04_APPROVAL_DENY')) {
    if (toolMsgs.length === 0) {
      return await reply(null, [
        { id: 'c_e04_refuse', name: 'write_file', args: { path: 'must-not-be-created.txt', content: 'synthetic fixture' } }
      ]);
    }
    return await reply('A recusa explícita deve aparecer no resumo.');
  }

  if (promptText.includes('E04_APPROVAL_FLOW')) {
    if (toolMsgs.length === 0) {
      return await reply('Propondo criação de arquivo para aprovação.', [
        { id: 'c_e04_approve', name: 'write_file', args: { path: 'approved-e04.txt', content: 'APROVADO-INLINE-E04\n' } }
      ]);
    }
    return await reply('Arquivo approved-e04.txt aprovado e gravado.');
  }

  // Main full scenario: reads -> search -> edit -> fail test -> rerun test -> 2 screenshots -> analyze -> subagent -> final
  if (toolMsgs.length === 0) {
    return await reply('Iniciando investigação do workspace.', [
      { id: 'c_read_a', name: 'read_file', args: { path: 'alpha.txt' } },
      { id: 'c_search', name: 'search_text', args: { query: 'E04-BETA' } }
    ]);
  }
  if (toolMsgs.length === 2) {
    return await reply('Editando beta.txt com diff verificável.', [
      { id: 'c_edit_b', name: 'edit_file', args: { path: 'beta.txt', oldText: 'E04-BETA-ORIGINAL', newText: 'E04-BETA-ATUALIZADO' } }
    ]);
  }
  if (toolMsgs.length === 3) {
    return await reply('Executando script de verificação.', [
      { id: 'c_term_fail', name: 'run_script', args: { path: 'check-e04.mjs' } }
    ]);
  }
  if (toolMsgs.length === 4) {
    return await reply('Primeira tentativa falhou com exit 1; executando nova tentativa.', [
      { id: 'c_term_pass', name: 'run_script', args: { path: 'check-e04.mjs' } }
    ]);
  }
  if (toolMsgs.length === 5) {
    fixtureStage = 'ANTES-V09';
    return await reply('Capturando estado visual antes.', [
      { id: 'c_shot_before', name: 'screenshot', args: { target: 'browser', url: fixtureUrl } }
    ]);
  }
  if (toolMsgs.length === 6) {
    fixtureStage = 'DEPOIS-V09';
    return await reply('Capturando estado visual depois.', [
      { id: 'c_shot_after', name: 'screenshot', args: { target: 'browser', url: fixtureUrl } }
    ]);
  }
  if (toolMsgs.length === 7) {
    const afterData = JSON.parse(toolMsgs[6].content);
    return await reply('Analisando captura depois e delegando investigador.', [
      { id: 'c_vision', name: 'analyze_image', args: { artifactId: afterData?.data?.artifactId, model: 'vision', prompt: 'Verifique a tela' } },
      { id: 'c_subagent', name: 'delegate_subagent', args: { role: 'investigator', task: 'Confirme alpha.txt', resource: '.' } }
    ]);
  }
  return await reply('Homologação V09 E04 concluída com todas as evidências reais verificadas.');
});
await new Promise(ok => noni.listen(0, '127.0.0.1', ok));

const server = spawn(
  process.execPath,
  ['scripts/web-local.mjs', '--production', '--no-open', '--port', '0', '--workspace', workspace],
  {
    cwd: resolve('.'),
    windowsHide: true,
    env: { ...process.env, KUTTER_DATA_DIR: join(base, 'data'), KUTTER_NONI_URL: loopbackOrigin(noni.address().port) },
    stdio: ['ignore', 'pipe', 'pipe']
  }
);
const url = await new Promise((ok, fail) => {
  const timer = setTimeout(() => fail(Error('web timeout')), 20000);
  server.stdout.on('data', d => {
    const m = String(d).match(/KUTTER_WEB_READY\s+(http:\/\/\S+)/);
    if (m) {
      clearTimeout(timer);
      ok(m[1]);
    }
  });
  server.stderr.on('data', d => process.stderr.write(d));
  server.once('exit', c => fail(Error(`web exit ${c}`)));
});

const browser = await chromium.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true
});
const errors = [];

async function pageRpc(page, method, params = {}) {
  return page.evaluate(
    async ({ method, params }) => {
      let proof = sessionStorage.getItem('kutter-web-proof');
      if (!proof) {
        const r = await fetch('/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-kutter-local': '1' },
          body: '{}'
        });
        proof = (await r.json()).proof;
        sessionStorage.setItem('kutter-web-proof', proof);
      }
      const r = await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kutter-local': '1', 'x-kutter-session': proof },
        body: JSON.stringify({ method, params })
      });
      const j = await r.json();
      if (!j.ok) throw Error(method + ': ' + j.error);
      return j.result;
    },
    { method, params }
  );
}

async function waitJob(page, sessionId, id, states) {
  for (let i = 0; i < 160; i++) {
    const j = await pageRpc(page, 'chat.poll', { sessionId, id });
    if (states.includes(j.state)) return j;
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error('job timeout ' + id);
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push('console.error: ' + msg.text());
  });
  await page.addInitScript(() => localStorage.setItem('kutter-v07-wizard-dismissed', '1'));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.v07-exec-trigger');

  // 1. Full scenario session (orchestrate + auto) with memory, skill, reads, edit+diff, terminal fail->rerun, screenshots before/after, vision, subagent, checklist
  const sess = await pageRpc(page, 'sessions.create', { workspace });
  await pageRpc(page, 'sessions.setExecution', { sessionId: sess.id, mode: 'orchestrate', permission: 'auto' });
  await pageRpc(page, 'memory.write', {
    sessionId: sess.id,
    key: 'homologacao-e04',
    text: 'Sempre validar evidências reais durante a homologação',
    layer: 'PROJECT'
  });

  await page.evaluate(
    ({ id, workspace }) => {
      const key = 'kutter-v07-ui-state';
      const s = JSON.parse(localStorage.getItem(key) || '{}');
      s.selectedSessionId = id;
      s.selectedWorkspace = workspace;
      s.panel = 'conversation';
      s.inspectorOpen = false;
      localStorage.setItem(key, JSON.stringify(s));
    },
    { id: sess.id, workspace }
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.v07-exec-trigger');

  const tStart = performance.now();
  const longPrompt =
    'Use e04-skill para homologação completa: leia alpha.txt, pesquise beta.txt, edite beta.txt, execute check-e04.mjs (com retry), capture antes/depois, analise visualmente e delegue subagente. ' +
    'Contexto adicional de verificação detalhada. '.repeat(8);

  const started = await pageRpc(page, 'chat.start', {
    sessionId: sess.id,
    model: 'fixture/v09-homolog',
    text: longPrompt
  });

  await pageRpc(page, 'chat.planUpdate', {
    sessionId: sess.id,
    id: started.id,
    items: [
      { id: 'P00', description: 'Investigar arquivos e contexto', status: 'completed', evidence: 'alpha.txt + beta.txt', evidenceVerified: true },
      { id: 'P01', description: 'Editar, testar e capturar antes/depois', status: 'running', dependencies: ['P00'] }
    ]
  });

  // Trigger UI reattach while running so we capture an intermediate live state screenshot!
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await page.waitForSelector('[data-live-run-id]', { timeout: 15000 });
  } catch (err) {
    const diag = await page.evaluate(() => ({
      uiState: localStorage.getItem('kutter-v07-ui-state'),
      bodyText: document.body.innerText.slice(0, 600),
      liveNodes: document.querySelectorAll('[data-live-run-id]').length
    }));
    const pollNow = await pageRpc(page, 'chat.poll', { sessionId: sess.id, id: started.id }).catch(e => String(e));
    const evNow = await pageRpc(page, 'chat.events', { sessionId: sess.id, runId: started.id, afterSeq: 0, limit: 20 }).catch(e => String(e));
    console.error('DIAG:', JSON.stringify({ errors, diag, pollNow, evCount: Array.isArray(evNow) ? evNow.length : evNow }));
    throw err;
  }
  await page.screenshot({ path: join(capturesDir, '01-intermediate-live.png') });

  const finished = await waitJob(page, sess.id, started.id, ['completed', 'failed', 'cancelled']);
  assert.equal(finished.state, 'completed', JSON.stringify(finished));
  const e2eMs = performance.now() - tStart;

  // F5 reload reconstruction check
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-live-summary="1"]', { timeout: 15000 });

  // Expand history to inspect all live components in DOM
  const expandBtn = page.getByRole('button', { name: 'Expandir tudo' });
  if (await expandBtn.count()) {
    await expandBtn.first().click();
  }
  await page.locator('[data-live-before-after="1"]').waitFor({ timeout: 15000 });
  await page.locator('[data-live-diff="1"]').first().waitFor({ timeout: 10000 });
  await page.locator('[data-live-terminal="1"]').first().waitFor({ timeout: 10000 });
  await page.locator('[data-live-vision-analysis="1"]').waitFor({ timeout: 10000 });
  await page.locator('[data-live-subagents-count="1"]').waitFor({ timeout: 10000 });
  await page.locator('[data-live-plan="1"]').waitFor({ timeout: 10000 });
  await page.locator('[data-live-memory="1"]').waitFor({ timeout: 10000 });
  await page.locator('[data-live-checkpoints-count]').waitFor({ timeout: 10000 });

  // Check manual scroll preservation (scroll up -> stays up)
  const scrollPreserved = await page.evaluate(() => {
    const el = document.querySelector('.conversation');
    if (!el) return true;
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
    return el.scrollTop === 0;
  });
  assert.equal(scrollPreserved, true, 'Manual scroll position must be respected');

  // Capture final dark theme (1440)
  await page.screenshot({ path: join(capturesDir, '02-final-dark-1440.png') });

  // Switch to light theme & capture (1440)
  await page.evaluate(() => {
    localStorage.setItem('kutter-v02-theme', 'light');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-live-summary="1"]', { timeout: 15000 });
  await page.screenshot({ path: join(capturesDir, '03-final-light-1440.png') });

  // Verify responsive widths (390, 768, 1440, 1920) with zero horizontal overflow
  const responsiveReport = [];
  for (const vp of [
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 }
  ]) {
    await page.setViewportSize(vp);
    if (vp.width <= 768) {
      const collapseBtn = page.getByRole('button', { name: 'Recolher menu' });
      if (await collapseBtn.isVisible().catch(() => false)) {
        await collapseBtn.click().catch(() => {});
      }
    }
    await new Promise(r => setTimeout(r, 120));
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      domNodes: document.querySelectorAll('*').length,
      jsHeapMb: (performance && 'memory' in performance && performance.memory?.usedJSHeapSize)
        ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2))
        : null
    }));
    assert.ok(
      metrics.scrollWidth <= metrics.innerWidth + 2,
      `Horizontal overflow at ${vp.width}px: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
    );
    responsiveReport.push({ viewport: `${vp.width}x${vp.height}`, ...metrics });
    if (vp.width === 390) {
      await page.screenshot({ path: join(capturesDir, '04-mobile-390.png') });
    }
  }

  // 2. Inline approval flow (ask permission -> intermediate waiting_approval -> Permitir -> file written)
  await page.setViewportSize({ width: 1440, height: 900 });
  const sApp = await pageRpc(page, 'sessions.create', { workspace });
  await pageRpc(page, 'sessions.setExecution', { sessionId: sApp.id, mode: 'execute', permission: 'ask' });
  const jobApp = await pageRpc(page, 'chat.start', {
    sessionId: sApp.id,
    model: 'fixture/v09-homolog',
    text: 'E04_APPROVAL_FLOW'
  });
  const waitingApp = await waitJob(page, sApp.id, jobApp.id, ['waiting_approval', 'failed']);
  assert.equal(waitingApp.state, 'waiting_approval');

  await page.evaluate(
    ({ id, workspace }) => {
      const key = 'kutter-v07-ui-state';
      const s = JSON.parse(localStorage.getItem(key) || '{}');
      s.selectedSessionId = id;
      s.selectedWorkspace = workspace;
      s.panel = 'conversation';
      localStorage.setItem(key, JSON.stringify(s));
    },
    { id: sApp.id, workspace }
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-live-approval-id]').waitFor({ timeout: 15000 });
  await page.screenshot({ path: join(capturesDir, '05-inline-approval.png') });

  // Trigger inline "Permitir" button handler directly inside timeline (also closes V08 modal automatically)
  const inlinePermit = page.locator('[data-live-approval-id] button.v09-approve-btn');
  await inlinePermit.waitFor({ state: 'attached', timeout: 10000 });
  await inlinePermit.evaluate(el => el.click());
  const doneApp = await waitJob(page, sApp.id, jobApp.id, ['completed', 'failed', 'cancelled']);
  assert.equal(doneApp.state, 'completed');
  assert.equal(await readFile(join(workspace, 'approved-e04.txt'), 'utf8'), 'APROVADO-INLINE-E04\n');
  assert.equal(await stat(join(workspace, 'beta.txt')).then(() => true, () => false), true);
  assert.ok((await readFile(join(workspace, 'beta.txt'), 'utf8')).includes('E04-BETA-ATUALIZADO'));

  async function showSessionAfterReload(sessionId) {
    await page.evaluate(({ sessionId, workspace }) => {
      const key = 'kutter-v07-ui-state';
      const state = JSON.parse(localStorage.getItem(key) || '{}');
      localStorage.setItem(key, JSON.stringify({ ...state, selectedSessionId: sessionId, selectedWorkspace: workspace, panel: 'conversation' }));
    }, { sessionId, workspace });
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  const sMixed = await pageRpc(page, 'sessions.create', { workspace });
  await pageRpc(page, 'sessions.setExecution', { sessionId: sMixed.id, mode: 'plan', permission: 'ask' });
  const jMixed = await pageRpc(page, 'chat.start', { sessionId: sMixed.id, model: 'fixture/v09-homolog', text: 'E04_MIXED_VISION_ERRORS' });
  assert.equal((await waitJob(page, sMixed.id, jMixed.id, ['completed', 'failed'])).state, 'completed');
  await showSessionAfterReload(sMixed.id);
  const mixedCard = page.locator('[data-live-summary="1"]');
  await mixedCard.getByText(/Bloqueado pela política: run_command/).waitFor({ timeout: 15000 });
  await mixedCard.getByText(/Modelo da sessão incompatível: analyze_image/).waitFor({ timeout: 15000 });
  assert.equal(await mixedCard.getByText(/Negado pelo operador/).count(), 0);
  assert.equal(await mixedCard.getAttribute('data-live-summary-success'), '0');
  await page.screenshot({ path: join(capturesDir, '06-causes-after-reload.png') });

  const sRefuse = await pageRpc(page, 'sessions.create', { workspace });
  await pageRpc(page, 'sessions.setExecution', { sessionId: sRefuse.id, mode: 'execute', permission: 'ask' });
  const jRefuse = await pageRpc(page, 'chat.start', { sessionId: sRefuse.id, model: 'fixture/v09-homolog', text: 'E04_APPROVAL_DENY' });
  const pRefuse = await waitJob(page, sRefuse.id, jRefuse.id, ['waiting_approval', 'failed']);
  assert.equal(pRefuse.state, 'waiting_approval');
  await pageRpc(page, 'tools.confirm', { sessionId: sRefuse.id, id: pRefuse.pendingApprovals[0].approvalId, approved: false });
  assert.equal((await waitJob(page, sRefuse.id, jRefuse.id, ['completed', 'failed'])).state, 'completed');
  assert.equal(await stat(join(workspace, 'must-not-be-created.txt')).then(() => true, () => false), false);
  await showSessionAfterReload(sRefuse.id);
  const refusal = page.locator('[data-live-summary="1"]');
  await refusal.getByText(/Negado pelo operador: write_file/).waitFor({ timeout: 15000 });
  assert.equal(await refusal.getByText(/Bloqueado pela política/).count(), 0);
  assert.equal(await refusal.getAttribute('data-live-summary-success'), '0');
  await page.screenshot({ path: join(capturesDir, '07-real-refusal-after-reload.png') });

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      ok: true,
      mode: 'fixture-isolated',
      modelMismatchAndPolicyBlockSeparateAfterReload: true,
      explicitRefusalLabelAfterReload: true,
      e2eMs: Number(e2eMs.toFixed(1)),
      responsiveReport,
      capturesDir,
      errors
    })
  );
} finally {
  await browser.close();
  server.kill();
  pageFixture.closeAllConnections();
  await new Promise(ok => pageFixture.close(ok));
  noni.closeAllConnections();
  await new Promise(ok => noni.close(ok));
}
