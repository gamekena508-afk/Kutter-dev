import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const mock=createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'fixture/demo-reasoning',capabilities:{reasoning:true,thinkingFormat:'openai'}}]}));});
await new Promise(ok=>mock.listen(0,'127.0.0.1',ok));
const dataDir = await mkdtemp(join(tmpdir(), 'kutter-v07-e2e-'));
const evidDir = resolve('.cache/public-e2e');
await mkdir(evidDir, { recursive: true });

const srv = spawn(process.execPath, ['scripts/web-local.mjs', '--production', '--no-open', '--port', '0'], {
  cwd: resolve('.'),
  windowsHide: true,
  env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_NONI_URL:'http://127.0.0.1:'+mock.address().port },
  stdio: ['ignore', 'pipe', 'pipe']
});

const readyUrl = await new Promise((res, rej) => {
  const timer = setTimeout(() => rej(new Error('Timeout starting web-local')), 15000);
  srv.stdout.on('data', d => {
    const m = d.toString().match(/KUTTER_WEB_READY\s+(http:\/\/\S+)/);
    if (m) {
      clearTimeout(timer);
      res(m[1]);
    }
  });
  srv.stderr.on('data', d => process.stderr.write(d));
  srv.once('exit', c => {
    clearTimeout(timer);
    rej(new Error('Exited ' + c));
  });
});

const browser = await chromium.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', e => pageErrors.push(String(e)));

try {
  await page.goto(readyUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('.v07-wizard-modal', { timeout: 10000 });
  await page.screenshot({ path: join(evidDir, '01-wizard-inicial.png') });

  // 1. Testar configurar nome do usuário no Wizard (Configuração manual)
  await page.getByRole('button', { name: /Configuração manual/i }).click();
  await page.fill('input[placeholder="Seu nome ou apelido"]', 'Pessoa de teste');
  await page.getByRole('button', { name: 'Concluir configuração' }).click();
  await page.waitForSelector('.v07-wizard-modal', { state: 'detached', timeout: 10000 });
  const profileLabel = await page.locator('button.v05-profile').textContent();
  if (profileLabel?.trim() !== 'Pessoa de teste') throw new Error('Nome do usuário não aplicado na sidebar: ' + profileLabel);

  // 2. Testar modelo inicial (modelo de exemplo com Thinking habilitado), troca de Esforço e troca de Modo
  await page.waitForFunction(() => {
    const sel = document.querySelector('select[aria-label="Modelo"]');
    return sel && sel.value && sel.value.length > 0;
  }, { timeout: 10000 });
  const initialModel = await page.locator('select[aria-label="Modelo"]').inputValue();
  const thinkingDisabled = await page.locator('select[aria-label="Thinking"]').isDisabled();
  if (thinkingDisabled) throw new Error('Seletor Thinking veio desabilitado para o modelo inicial: ' + initialModel);

  await page.locator('select[aria-label="Thinking"]').selectOption('high');
  await page.locator('select[aria-label="Modo"]').selectOption('execute');
  await page.locator('select[aria-label="Permissões"]').selectOption('edits');

  // 3. Testar persistência após F5: nome, rascunho, modo, permissões e esforço
  const testDraft = 'Rascunho persistente V07 apos F5';
  await page.fill('textarea[aria-label="Mensagem para o Kutter"]', testDraft);
  await page.waitForTimeout(250);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('textarea[aria-label="Mensagem para o Kutter"]');

  const restoredDraft = await page.inputValue('textarea[aria-label="Mensagem para o Kutter"]');
  const restoredMode = await page.locator('select[aria-label="Modo"]').inputValue();
  const restoredPerm = await page.locator('select[aria-label="Permissões"]').inputValue();
  const restoredEffort = await page.locator('select[aria-label="Thinking"]').inputValue();
  const restoredProfile = (await page.locator('button.v05-profile').textContent())?.trim();

  if (restoredDraft !== testDraft) throw new Error('Draft não restaurado após F5: ' + restoredDraft);
  if (restoredMode !== 'execute') throw new Error('Modo não persistiu após F5: ' + restoredMode);
  if (restoredPerm !== 'edits') throw new Error('Permissão não persistiu após F5: ' + restoredPerm);
  if (restoredEffort !== 'high') throw new Error('Esforço (Thinking) não persistiu após F5: ' + restoredEffort);
  if (restoredProfile !== 'Pessoa de teste') throw new Error('Nome do perfil não persistiu após F5: ' + restoredProfile);

  await page.screenshot({ path: join(evidDir, '02-conversa-e-inspector-v07.png') });

  // 4. Testar Pesquisa Universal Ctrl+K
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.v07-palette-input');
  await page.screenshot({ path: join(evidDir, '03-pesquisa-universal-ctrlk.png') });
  await page.keyboard.press('Escape');

  // 5. Testar Studios sem sessão aberta
  await page.getByRole('button', { name: 'Prompts' }).click();
  await page.waitForSelector('text=Prompt Studio');
  await page.getByRole('button', { name: 'Skills' }).click();
  await page.waitForSelector('text=Skill Studio');
  await page.getByRole('button', { name: 'Agentes' }).click();
  await page.waitForSelector('text=Perfis de agentes');
  await page.screenshot({ path: join(evidDir, '04-agentes-sem-sessao.png') });

  // 6. Testar edição de nome em Configurações -> Perfil
  await page.getByRole('button', { name: 'Configurações' }).click();
  await page.waitForSelector('text=Como deseja ser chamado?');
  const nameInput = page.locator('label:has-text("Como deseja ser chamado?") input');
  await nameInput.fill('Pessoa de teste Dev');
  await page.getByRole('button', { name: 'Salvar perfil' }).click();
  await page.waitForSelector('text=Configuração salva na fonte central.');
  const updatedProfile = (await page.locator('button.v05-profile').textContent())?.trim();
  if (updatedProfile !== 'Pessoa de teste Dev') throw new Error('Nome não atualizou ao salvar Perfil: ' + updatedProfile);
  await page.screenshot({ path: join(evidDir, '05-configuracoes-v07.png') });

  const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);

  console.log(
    JSON.stringify(
      {
        ok: pageErrors.length === 0 && !hasHorizontalOverflow,
        initialModel,
        restoredProfile,
        updatedProfile,
        restoredMode,
        restoredPerm,
        restoredEffort,
        restoredDraft,
        hasHorizontalOverflow,
        pageErrorsCount: pageErrors.length,
        pageErrors
      },
      null,
      2
    )
  );
  if (pageErrors.length > 0 || hasHorizontalOverflow) process.exitCode = 1;
} finally {
  await browser.close();
  srv.kill();
  await new Promise(ok=>mock.close(ok));
}
