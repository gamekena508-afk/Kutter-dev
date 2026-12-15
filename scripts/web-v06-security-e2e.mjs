import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startWeb } from './web-v06-test-host.mjs';

const root = resolve(import.meta.dirname, '..');
const data = mkdtempSync(join(tmpdir(), 'kutter-web-security-'));
const project = join(data, 'workspace');
mkdirSync(project);
mkdirSync(join(project, 'sub'));
writeFileSync(join(project, 'example.txt'), 'authenticated test');

const evidence = {
  date: new Date().toISOString(),
  method: 'actual Vite middleware development server + Chrome headless + real gateway (transparent local technical session)',
  passed: false,
  steps: []
};
const check = label => {
  evidence.steps.push(label);
  console.log('PASS ' + label);
};

let web, browser;
const css = join(root, 'apps/desktop/src/redesign-v05.css');
let old = null;

try {
  web = await startWeb(root, project, data, { production: false });
  const origin = web.origin;
  assert.equal(new URL(web.url).hash, '');

  const post = (path, payload, headers = {}) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin, ...headers },
      body: JSON.stringify(payload)
    });

  // 1. Favicon public route before session (GET/HEAD + Host enforcement + exact PNG hash)
  const expectedIconHash = createHash('sha256')
    .update(readFileSync(join(root, 'apps/desktop/src-tauri/icons/icon.png')))
    .digest('hex');
  const iconGet = await fetch(origin + '/kutter-icon.png');
  assert.equal(iconGet.status, 200);
  assert.equal(iconGet.headers.get('content-type'), 'image/png');
  const iconBytes = Buffer.from(await iconGet.arrayBuffer());
  assert.equal(createHash('sha256').update(iconBytes).digest('hex'), expectedIconHash);
  const iconHead = await fetch(origin + '/kutter-icon.png', { method: 'HEAD' });
  assert.equal(iconHead.status, 200);
  assert.equal(iconHead.headers.get('content-type'), 'image/png');
  check('Favicon GET/HEAD returns exact image/png before session');

  // 2. Health endpoint distinguishes HTTP + gateway readiness without exposing secrets
  const healthRes = await fetch(origin + '/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.http, 'ready');
  assert.equal(health.gateway, 'ready');
  assert.equal(health.ready, true);
  assert.equal(JSON.stringify(health).includes('kutter_web_session'), false);
  check('/api/health reports HTTP + gateway ready without sensitive fields');

  // 3. Unauthorized RPC/assets, foreign Origin, cross-site Sec-Fetch-Site, and DNS rebinding Host denied
  assert.equal((await post('/api/rpc', { method: 'status', params: {} })).status, 401);
  assert.equal((await fetch(origin + '/src/main.tsx')).status, 401);
  assert.equal((await post('/api/rpc', { method: 'status', params: {} }, { origin: 'http://evil.invalid' })).status, 403);
  assert.equal((await post('/api/session', {}, { origin: 'http://evil.invalid' })).status, 403);
  assert.equal((await post('/api/session', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('/api/rpc', { method: 'status', params: {} }, { 'sec-fetch-site': 'cross-site' })).status, 403);

  const { request } = await import('node:http');
  const badHostRpc = await new Promise((resolveReq, rejectReq) => {
    const req = request(
      origin + '/api/rpc',
      { method: 'POST', headers: { host: 'evil.invalid', origin, 'content-type': 'application/json', 'x-kutter-local': '1' } },
      res => { res.resume(); resolveReq(res.statusCode); }
    );
    req.on('error', rejectReq);
    req.end(JSON.stringify({ method: 'status', params: {} }));
  });
  assert.equal(badHostRpc, 403);
  const badHostIcon = await new Promise((resolveReq, rejectReq) => {
    const req = request(origin + '/kutter-icon.png', { method: 'GET', headers: { host: 'evil.invalid' } }, res => {
      res.resume();
      resolveReq(res.statusCode);
    });
    req.on('error', rejectReq);
    req.end();
  });
  assert.equal(badHostIcon, 403);
  check('Unauthorized RPC/source, foreign Origin, cross-site Sec-Fetch-Site, and DNS rebinding Host denied');

  // 4. Direct browser access to http://127.0.0.1:PORT/ opens without login/hash token & keeps HttpOnly cookie + CSRF proof
  browser = await chromium.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true
  });
  const page = await browser.newPage({ viewport: { width: 1465, height: 1002 } });
  const sockets = [];
  page.on('websocket', ws => sockets.push(ws.url()));
  await page.goto(origin + '/');
  await page.locator('.composer textarea').waitFor({ timeout: 30000 });
  await page.waitForFunction(() => Boolean(sessionStorage.getItem('kutter-web-proof')), null, { timeout: 10000 });
  assert.equal(new URL(page.url()).hash, '');
  const cookies = await page.context().cookies();
  assert.ok(cookies.some(c => c.name === 'kutter_web_session' && c.httpOnly && c.sameSite === 'Strict'));
  assert.equal(await page.evaluate(() => document.cookie.includes('kutter_web_session')), false);

  // Cookie alone (without X-Kutter-Session CSRF proof) must be rejected with 401
  const cookieHeader = cookies.map(c => c.name + '=' + c.value).join('; ');
  const pageProof = await page.evaluate(() => sessionStorage.getItem('kutter-web-proof') || '');
  assert.equal((await post('/api/rpc', { method: 'status', params: {} }, { cookie: cookieHeader })).status, 401);
  // Legacy /api/login is gone (401 unauthenticated, 404 authenticated)
  assert.equal((await post('/api/login', { token: 'anything' })).status, 401);
  assert.equal((await post('/api/login', { token: 'anything' }, { cookie: cookieHeader, 'x-kutter-session': pageProof })).status, 404);
  check('Direct open on / works with transparent HttpOnly SameSite=Strict cookie + per-tab CSRF proof');

  // 5. RPC allowlist, explicit session and authorized root enforcement
  const rpc = web.rpc;
  assert.equal((await rpc('status')).version, 'v07-dev');
  await assert.rejects(rpc('sessions.create', { workspace: data }), /outside/);
  await assert.rejects(rpc('workspace.folders', { path: data }), /outside/);
  await assert.rejects(rpc('tools.prepare', { name: 'write_file', args: { path: 'unscoped.txt', content: 'bad' } }), /session/);
  await assert.rejects(rpc('unknown.rpc'), /Unknown/);
  check('RPC allowlist, explicit session and authorized root enforcement');

  // Dismiss wizard once config.get finishes loading
  const wizardSkip = page.getByRole('button', { name: 'Configurar depois' });
  await wizardSkip.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  if (await wizardSkip.isVisible().catch(() => false)) {
    await wizardSkip.click();
    await page.waitForSelector('.v07-wizard-modal', { state: 'detached', timeout: 5000 }).catch(() => {});
  }

  // 6. Web-native folder picker selects actual authorized directory
  await page.getByRole('button', { name: 'Selecionar pasta do projeto' }).click();
  await page.getByRole('dialog', { name: 'Selecionar pasta autorizada' }).getByRole('button', { name: 'sub', exact: true }).click();
  await page.getByRole('button', { name: 'Usar pasta', exact: true }).click();
  await page.getByRole('button', { name: 'Selecionar pasta do projeto' }).getByText('sub', { exact: true }).waitFor();
  check('Web-native folder picker selects actual authorized directory');

  // 7. Real Vite HMR CSS edit reaches browser without losing draft
  await page.locator('.composer textarea').fill('HMR retains unsent draft');
  old = readFileSync(css, 'utf8');
  writeFileSync(css, old + '\n:root{--v06-hmr-proof:live-update-verified}\n');
  await page.waitForFunction(
    () => getComputedStyle(document.documentElement).getPropertyValue('--v06-hmr-proof').trim() === 'live-update-verified',
    {},
    { timeout: 20000 }
  );
  assert.equal(await page.locator('.composer textarea').inputValue(), 'HMR retains unsent draft');
  assert.ok(sockets.some(x => x.startsWith('ws://127.0.0.1:')));
  check('Real Vite HMR CSS edit reaches browser without losing draft');

  // 8. Source restored byte-for-byte and verified on reload
  await new Promise(r => setTimeout(r, 700));
  writeFileSync(css, old);
  assert.equal(readFileSync(css, 'utf8'), old);
  old = null;
  await page.reload();
  await page.locator('.composer textarea').waitFor();
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--v06-hmr-proof').trim()), '');
  check('Source restored byte-for-byte and verified on reload');
  evidence.passed = true;
} catch (e) {
  evidence.error = String(e.stack || e);
  console.error(e);
  process.exitCode = 1;
} finally {
  if (old !== null) writeFileSync(css, old);
  mkdirSync(join(root, '.cache'), {recursive:true});
  writeFileSync(join(root, '.cache/V06-SECURITY-HMR.json'), JSON.stringify(evidence, null, 2));
  await browser?.close();
  await web?.stop();
}
