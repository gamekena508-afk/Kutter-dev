import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');

test('Workspace project modal: authorizeRoot security, parent browsing, project upsert and UI parity', async () => {
  const mainTsx = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
  assert.ok(mainTsx.includes('Criar projeto'), 'Modal must render Criar projeto');
  assert.ok(mainTsx.includes('Nome do projeto'), 'Modal must render Nome do projeto');
  assert.ok(mainTsx.includes('Pastas de origem'), 'Modal must render Pastas de origem');
  assert.ok(mainTsx.includes('workspace.pickNative'), 'Modal must invoke workspace.pickNative');
  assert.ok(mainTsx.includes('workspace.authorizeRoot'), 'Modal must invoke workspace.authorizeRoot');
  assert.ok(mainTsx.includes('Memória padrão'), 'Modal must expose Memória padrão option');
  assert.ok(mainTsx.includes('projects.upsert'), 'Modal must persist created project');

  const root = await mkdtemp(join(tmpdir(), 'kutter-proj-modal-'));
  const workspace = join(root, 'initial');
  const secondProject = join(root, 'novo-projeto');
  const nestedDir = join(secondProject, 'src');
  const secretDir = join(root, 'secrets');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(nestedDir, { recursive: true });
  await mkdir(secretDir, { recursive: true });

  const noni = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [] }));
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
      return { status: r.status, body: await r.json() };
    };

    // 1. Before authorization, secondProject is still rejected by sessions.create (preserving root isolation)
    const deniedBefore = await webRpc('sessions.create', { workspace: secondProject });
    assert.equal(deniedBefore.status, 400);
    assert.match(deniedBefore.body.error, /outside/);

    // 2. Blocked sensitive/system roots are refused by authorizeRoot
    const blockedSecret = await webRpc('workspace.authorizeRoot', { path: secretDir });
    assert.equal(blockedSecret.status, 400);
    assert.match(blockedSecret.body.error, /não pode ser autorizada/);

    if (process.platform === 'win32') {
      const blockedWin = await webRpc('workspace.authorizeRoot', { path: 'C:\\Windows' });
      assert.equal(blockedWin.status, 400);
      assert.match(blockedWin.body.error, /não pode ser autorizada/);
    }

    // 3. Explicit authorizeRoot authorizes secondProject and allows parent browsing + session creation
    const auth = await webRpc('workspace.authorizeRoot', { path: secondProject });
    assert.equal(auth.status, 200);
    assert.equal(auth.body.result.path.toLowerCase(), secondProject.toLowerCase());
    assert.ok(auth.body.result.roots.some(r => r.toLowerCase() === secondProject.toLowerCase()));

    const nestedBrowse = await webRpc('workspace.folders', { path: nestedDir });
    assert.equal(nestedBrowse.status, 200);
    assert.equal(nestedBrowse.body.result.parent.toLowerCase(), secondProject.toLowerCase());

    const createdSess = await webRpc('sessions.create', { workspace: secondProject });
    assert.equal(createdSess.status, 200);
    assert.equal(createdSess.body.result.workspace.toLowerCase(), secondProject.toLowerCase());

    if (process.platform === 'win32') {
      // 4. Drive root (e.g. C:\ or C:) is allowed when explicitly authorized by user
      const authDrive = await webRpc('workspace.authorizeRoot', { path: 'C:' });
      assert.equal(authDrive.status, 200);
      assert.equal(authDrive.body.result.path.toLowerCase(), 'c:\\');
      const browseDrive = await webRpc('workspace.folders', { path: 'C:\\' });
      assert.equal(browseDrive.status, 200);
      assert.equal(browseDrive.body.result.path.toLowerCase(), 'c:\\');
      assert.ok(Array.isArray(browseDrive.body.result.directories));
    }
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
