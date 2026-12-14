import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { findInstalledBrowser, launchRestrictedBrowser } from '../packages/browser/src/benchmark.mjs';
import { startBrowserFixture } from '../packages/browser/src/index.mjs';

const executablePath = findInstalledBrowser();
const browserTest = executablePath ? test : test.skip;

test('browser security guard rejects non-local origin before launch', async () => {
  let launched = false;
  const fakeChromium = { launch: async () => { launched = true; throw new Error('must not launch'); } };
  await assert.rejects(
    launchRestrictedBrowser(fakeChromium, executablePath, 'https://example.invalid/'),
    /Allowed origin must be http/,
  );
  assert.equal(launched, false);
});

test('browser fixture serves only a synthetic local page with restrictive headers', async () => {
  const fixture = await startBrowserFixture();
  try {
    const response = await fetch(fixture.origin);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(response.headers.get('referrer-policy'), /no-referrer/);
    assert.match(await response.text(), /Lista de tarefas/);
    assert.equal((await fetch(`${fixture.origin}/missing`)).status, 404);
    assert.equal((await fetch(fixture.origin, { method: 'POST', body: 'synthetic' })).status, 404);
  } finally {
    await fixture.close();
  }
});

function flow(name, body) {
  return browserTest(`browser benchmark: ${name}`, async t => {
    if (runtimeUnavailable) return t.skip(runtimeUnavailable);
    const startedAt = performance.now();
    try { await body(); }
    finally { console.log(`Browser flow "${name}": ${(performance.now() - startedAt).toFixed(1)} ms`); }
  });
}

let fixture;
let browser;
let context;
let blockedRequests = [];
let runtimeUnavailable = executablePath ? '' : 'nenhum Chrome ou Edge allowlisted instalado';

function bounded(promise, label, milliseconds) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timeout (${milliseconds} ms)`)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

before(async () => {
  if (!executablePath) return;
  try {
    fixture = await bounded(startBrowserFixture(), 'fixture startup', 3000);
    ({ browser, context, blockedRequests } = await bounded(
      launchRestrictedBrowser(chromium, executablePath, fixture.origin), 'browser launch and security setup', 7000,
    ));
    console.log(`Browser benchmark executable: ${executablePath}; version: ${browser.version()}`);
    await bounded(context.newPage(), 'first page creation', 7000);
  } catch (error) {
    runtimeUnavailable = `browser local indisponível: ${error.message}`;
    await Promise.race([context?.close() ?? Promise.resolve(), new Promise(resolve => setTimeout(resolve, 1000))]);
    await Promise.race([browser?.close() ?? Promise.resolve(), new Promise(resolve => setTimeout(resolve, 1000))]);
    await Promise.race([fixture?.close() ?? Promise.resolve(), new Promise(resolve => setTimeout(resolve, 1000))]);
    context = undefined; browser = undefined; fixture = undefined;
  }
});

after(async () => {
  await context?.close();
  await browser?.close();
  await fixture?.close();
});

async function openPage() {
  const page = await context.newPage();
  await page.goto(fixture.origin);
  // Each benchmark starts empty; reload tests persist only their own synthetic state.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  return page;
}

flow('carrega fixture somente na origem local', async () => {
  const page = await openPage();
  assert.equal(await page.title(), 'Fixture local do Kutter');
  assert.equal(await page.getByRole('heading', { name: 'Lista de tarefas' }).count(), 1);
  assert.equal(new URL(page.url()).origin, fixture.origin);
  await page.close();
});

flow('envia formulário local e adiciona tarefa', async () => {
  const page = await openPage();
  await page.getByLabel('Nova tarefa').fill('Revisar contrato');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  await page.getByText('Revisar contrato').waitFor();
  assert.equal(await page.locator('#tasks li').count(), 1);
  await page.close();
});

flow('valida entrada vazia sem criar item', async () => {
  const page = await openPage();
  await page.getByRole('button', { name: 'Adicionar' }).click();
  assert.equal(await page.locator('#task-title').evaluate(input => input.validity.valueMissing), true);
  assert.equal(await page.locator('#tasks li').count(), 0);
  await page.close();
});

flow('filtra tarefas por texto', async () => {
  const page = await openPage();
  const input = page.getByLabel('Nova tarefa');
  for (const title of ['Revisar contrato', 'Ajustar interface']) {
    await input.fill(title); await page.getByRole('button', { name: 'Adicionar' }).click();
  }
  await page.getByLabel('Buscar').fill('contrato');
  assert.equal(await page.locator('#tasks li').count(), 1);
  assert.match(await page.locator('#tasks li').innerText(), /^Revisar contrato/);
  assert.equal(await page.locator('#tasks li').getByRole('button').count(), 3);
  await page.close();
});

flow('altera elemento ao concluir e reabrir tarefa', async () => {
  const page = await openPage();
  await page.getByLabel('Nova tarefa').fill('Validar fluxo');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  const row = page.locator('#tasks li');
  await row.getByRole('button', { name: 'Concluir' }).click();
  assert.equal(await row.locator('[data-role="title"]').evaluate(node => node.style.textDecoration), 'line-through');
  await row.getByRole('button', { name: 'Reabrir' }).click();
  assert.equal(await row.locator('[data-role="title"]').evaluate(node => node.style.textDecoration), '');
  await page.close();
});

flow('edita tarefa com texto saneado', async () => {
  const page = await openPage();
  await page.getByLabel('Nova tarefa').fill('Nome antigo');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  const row = page.locator('#tasks li');
  await row.getByRole('button', { name: 'Editar' }).click();
  await page.getByRole('textbox', { name: 'Editar tarefa' }).fill('Nome atualizado');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await page.getByText('Nome atualizado').waitFor();
  assert.equal(await page.getByText('Nome antigo').count(), 0);
  await page.close();
});

flow('remove item e mostra estado vazio', async () => {
  const page = await openPage();
  await page.getByLabel('Nova tarefa').fill('Item temporário');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  await page.getByRole('button', { name: 'Remover' }).click();
  assert.equal(await page.locator('#tasks li').count(), 0);
  assert.equal(await page.getByText('Nenhuma tarefa').isVisible(), true);
  await page.close();
});

flow('bloqueia tentativa off-origin antes de sair do navegador', async () => {
  const page = await openPage();
  const beforeCount = blockedRequests.length;
  const result = await page.evaluate(async () => {
    try { await fetch('https://example.invalid/collect', { method: 'POST', body: 'synthetic' }); return 'unexpected-success'; }
    catch { return 'blocked'; }
  });
  assert.equal(result, 'blocked');
  // The browser CSP may stop this before Playwright sees a route; both are safe.
  assert.ok(blockedRequests.length === beforeCount || blockedRequests.length === beforeCount + 1);
  if (blockedRequests.length > beforeCount) assert.equal(blockedRequests.at(-1), 'https://example.invalid/collect');
  await page.close();
});

flow('navega para nova aba mantendo a origem local', async () => {
  const page = await openPage();
  const [help] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('link', { name: 'Abrir ajuda local em nova aba' }).click(),
  ]);
  await help.waitForLoadState();
  assert.equal(new URL(help.url()).origin, fixture.origin);
  assert.equal(await help.getByRole('heading', { name: 'Ajuda local' }).count(), 1);
  await help.close(); await page.close();
});

flow('preserva estado sintético após reload', async () => {
  const page = await openPage();
  await page.getByLabel('Nova tarefa').fill('Estado persistido local');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  await page.reload();
  await page.getByText('Estado persistido local').waitFor();
  assert.equal(await page.locator('#tasks li').count(), 1);
  await page.close();
});
