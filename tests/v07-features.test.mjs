import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { CentralConfigStore, validateV07Config } from '../packages/config/src/store.mjs';

function startGateway(dataDir, workspace) {
  const proc = spawn(process.execPath, [resolve('packages/gateway/src/server.mjs')], {
    cwd: resolve('.'),
    windowsHide: true,
    env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_WORKSPACE: workspace },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let seq = 0;
  const pending = new Map();
  createInterface({ input: proc.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error));
      }
    } catch {}
  });
  const call = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { resolve: res, reject: rej });
      proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  const close = async () => {
    proc.stdin.end();
    await new Promise(r => proc.once('close', r));
  };
  return { call, close };
}

test('V07-04: CentralConfigStore validates, snapshots history, restores, isolates secrets and exports safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kutter-v07-cfg-'));
  const store = new CentralConfigStore(dir);
  const initial = await store.read();
  assert.equal(initial.schemaVersion, 2);
  assert.equal(initial.profile.userName, 'Usuário');

  // Must reject API keys embedded directly in central config
  await assert.rejects(
    () => store.write({ profile: { personalInstructions: 'use sk-FIXTURENOTACREDENTIALV07000000000001' } }),
    /Chaves de API\/segredos/
  );

  // Valid update creates history snapshot
  const updated = await store.write({ profile: { userName: 'Ana', theme: 'light' } }, 'profile-test');
  assert.equal(updated.config.profile.userName, 'Ana');
  const hist = await store.history();
  assert.ok(hist.length >= 1);

  // Restore previous snapshot
  const restored = await store.restore(hist[0].id);
  assert.equal(restored.config.profile.userName, 'Usuário');

  // Secrets stay isolated and never appear in safe export
  await store.setSecret('demo_api_key', 'sk-fixture-not-a-credential-0000001');
  const secrets = await store.listSecrets();
  assert.equal(secrets.length, 1);
  assert.equal(secrets[0].name, 'demo_api_key');

  const safeExport = await store.exportSafe({ stripPrivatePaths: true });
  assert.ok(!JSON.stringify(safeExport).includes('sk-fixture-not-a-credential-0000001'));
  assert.deepEqual(safeExport.projects, []);
});

test('V07-03/05/09/10/11/12/14: Gateway supports sessionless studios, uploads, safe editor backup, search, context analysis and chat.active', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kutter-v07-data-'));
  const workspace = await mkdtemp(join(tmpdir(), 'kutter-v07-ws-'));
  await writeFile(join(workspace, 'hello.ts'), 'export const greeting = "hello kutter v07";\n', 'utf8');

  const gw = startGateway(dataDir, workspace);
  try {
    // 1. Sessionless Prompt Studio, Skill Studio & Agent Profiles (V07-11, V07-12)
    const prompts = await gw.call('prompts.list', { workspace });
    assert.ok(Array.isArray(prompts) && prompts.length > 0);
    const savedSkill = await gw.call('skills.studioSave', {
      workspace,
      id: 'v07-sessionless-skill',
      content: '# Skill sem sessão\nFunciona fora de conversa.',
      triggers: ['sessionless'],
      agents: ['executor'],
      references: [],
      tools: ['read_file']
    });
    assert.equal(savedSkill.id, 'v07-sessionless-skill');
    const agentUpsert = await gw.call('agents.profiles.upsert', {
      agent: { name: 'Auditor V07', role: 'Qualidade', permission: 'readonly', tools: ['read_file'] }
    });
    assert.equal(agentUpsert.agent.name, 'Auditor V07');

    // 2. Persistent project registration (V07-05)
    const proj = await gw.call('projects.upsert', {
      project: { name: 'Projeto Demo', path: workspace, permission: 'ask', mode: 'orchestrate' }
    });
    assert.equal(proj.project.name, 'Projeto Demo');

    // 3. Multimodal attachment upload validation (V07-03)
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const imgUp = await gw.call('attachments.upload', { name: 'shot.png', mime: 'image/png', dataBase64: png1x1 });
    assert.equal(imgUp.kind, 'image');
    assert.ok(imgUp.src.startsWith('data:image/png;base64,'));

    const codeUp = await gw.call('attachments.upload', {
      name: 'snippet.lua',
      mime: 'text/plain',
      dataBase64: Buffer.from('print("hi")', 'utf8').toString('base64')
    });
    assert.equal(codeUp.kind, 'text');
    assert.equal(codeUp.textPreview, 'print("hi")');

    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj<< /Type /Page >>\n(Texto do PDF V07) Tj\n%%EOF', 'latin1').toString('base64');
    const pdfUp = await gw.call('attachments.upload', { name: 'doc.pdf', mime: 'application/pdf', dataBase64: fakePdf });
    assert.equal(pdfUp.kind, 'pdf');
    assert.ok(pdfUp.textPreview.includes('Texto do PDF V07'));

    await assert.rejects(
      () => gw.call('attachments.upload', { name: 'bad.exe', mime: 'application/octet-stream', dataBase64: 'TVqQ' }),
      /Tipo de anexo não suportado/
    );

    // 4. Safe code editor with explicit confirmation & quarantine backup (V07-09)
    await assert.rejects(
      () => gw.call('editor.save', { workspace, path: 'hello.ts', content: 'changed', confirmed: false }),
      /Confirmação explícita/
    );
    const saved = await gw.call('editor.save', { workspace, path: 'hello.ts', content: 'export const greeting = "updated v07";\n', confirmed: true });
    assert.ok(saved.backup && saved.backup.includes('.kutter-quarantine'));
    const backupContent = await readFile(join(workspace, saved.backup), 'utf8');
    assert.ok(backupContent.includes('hello kutter v07'));

    // 5. Universal search (V07-10)
    const searchRes = await gw.call('search.universal', { query: 'updated v07', workspace });
    assert.ok(searchRes.code.some(c => c.path === 'hello.ts'));
    const searchAgent = await gw.call('search.universal', { query: 'Auditor V07', workspace });
    assert.ok(searchAgent.agents.some(a => a.name === 'Auditor V07'));

    // 6. Context Inspector analysis (V07-14)
    const ctx = await gw.call('context.analyze', { workspace, draft: 'analisar contexto' });
    assert.ok(ctx.totalEstimatedTokens > 0);
    assert.ok(ctx.components.some(c => c.id === 'security-policy' && c.protected === true));

    // 7. chat.active returns null when idle (V07-01)
    const sess = await gw.call('sessions.create', { workspace });
    const active = await gw.call('chat.active', { sessionId: sess.id });
    assert.equal(active, null);
  } finally {
    await gw.close();
  }
});

test('V07-17: Public source and example configs contain no hardcoded personal user name', async () => {
  const mainTsx = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
  assert.ok(!mainTsx.includes('>Julian<'), 'Personal name must not be hardcoded in public UI');
  for (const example of ['config/examples/local-ollama.json', 'config/examples/hibrido-equilibrado.json']) {
    const parsed = JSON.parse(await readFile(resolve(example), 'utf8'));
    const validated = validateV07Config(parsed);
    assert.equal(validated.schemaVersion, 2);
  }
});
