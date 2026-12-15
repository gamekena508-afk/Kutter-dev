import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NoniClient } from '../packages/gateway/src/engine.mjs';

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(err => (err ? rej(err) : res(port)));
    });
  });
}

function startGateway(dataDir, workspace, noniUrl) {
  const proc = spawn(process.execPath, [resolve('packages/gateway/src/server.mjs')], {
    cwd: resolve('.'),
    windowsHide: true,
    env: {
      ...process.env,
      KUTTER_DATA_DIR: dataDir,
      KUTTER_WORKSPACE: workspace,
      ...(noniUrl ? { KUTTER_NONI_URL: noniUrl } : {})
    },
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

function startWebFixture(port, dataDir, workspace) {
  const child = spawn(
    process.execPath,
    [resolve('scripts/web-local.mjs'), '--production', '--no-open', '--port', String(port), '--workspace', workspace],
    {
      cwd: resolve('.'),
      windowsHide: true,
      env: { ...process.env, KUTTER_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const ready = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('web-local startup timeout: ' + stderr)), 20000);
    createInterface({ input: child.stdout }).on('line', line => {
      stdout += line + '\n';
      if (line.startsWith('KUTTER_WEB_READY ')) {
        clearTimeout(timer);
        res(line.slice('KUTTER_WEB_READY '.length).trim());
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      rej(new Error('web-local exited prematurely with ' + code + ': ' + stderr));
    });
  });
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill();
    await new Promise(r => {
      child.once('exit', r);
      setTimeout(r, 4000).unref();
    });
  };
  return { ready, stop, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

test('P02: NoniClient normalizes explicit capacity sources without inferring by model name', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        {
          id: 'cx/gpt-5.6-luna',
          owned_by: 'cx',
          capabilities: { vision: true, reasoning: true, thinkingFormat: 'openai', contextWindow: 272000, maxOutput: 128000 }
        },
        {
          id: 'groq/openai/gpt-oss-120b',
          owned_by: 'groq',
          capabilities: { reasoning: true, thinkingFormat: 'openai', contextWindow: 128000, maxOutput: 64000 }
        },
        {
          id: 'nvidia/moonshotai/kimi-k3.1-pro',
          owned_by: 'nvidia',
          capabilities: { contextWindow: 1048576, maxOutput: 131072 }
        },
        {
          id: 'gpt-6-luna',
          owned_by: 'combo'
        },
        {
          id: 'live/unknown-gpt-4o-128k',
          owned_by: 'live',
          capabilities: { contextWindow: -5, maxOutput: '64000' }
        },
        {
          id: 'live/custom-snake-case',
          owned_by: 'live',
          context_length: 65536,
          max_output_tokens: 8192
        }
      ]
    })
  });
  try {
    const client = new NoniClient(undefined,{catalogPath:new URL('./fixtures/catalog.json',import.meta.url)});
    const models = await client.models({ fresh: true });
    const luna = models.find(m => m.id === 'cx/gpt-5.6-luna');
    assert.equal(luna.context, 272000);
    assert.equal(luna.contextSource, 'advertised');
    assert.equal(luna.maxOutput, 128000);

    const groq = models.find(m => m.id === 'groq/openai/gpt-oss-120b');
    assert.equal(groq.context, 128000);
    assert.equal(groq.contextSource, 'advertised');

    const kimi = models.find(m => m.id === 'nvidia/moonshotai/kimi-k3.1-pro');
    assert.equal(kimi.context, 1048576);
    assert.equal(kimi.contextSource, 'advertised');

    const combo = models.find(m => m.id === 'gpt-6-luna');
    assert.equal(combo.context, null);
    assert.equal(combo.contextSource, 'unavailable');

    const invalid = models.find(m => m.id === 'live/unknown-gpt-4o-128k');
    assert.equal(invalid.context, null);
    assert.equal(invalid.maxOutput, null);
    assert.equal(invalid.contextSource, 'unavailable');

    const snake = models.find(m => m.id === 'live/custom-snake-case');
    assert.equal(snake.context, 65536);
    assert.equal(snake.maxOutput, 8192);
    assert.equal(snake.contextSource, 'advertised');

    // Offline audited route falls back to local-catalog source
    const offline = models.find(m => m.id === 'cf/@cf/qwen/qwen2.5-coder-32b-instruct');
    assert.equal(offline.online, false);
    assert.equal(offline.context, 128000); // The public fixture deliberately uses 128k.
    assert.equal(offline.contextSource, 'local-catalog');
  } finally {
    globalThis.fetch = previous;
  }
});

test('P03: context.analyze separates planning vs effective tokens and warns proportionally by model window', async t => {
  const mockNoni = createHttpServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'cx/gpt-5.6-luna', owned_by: 'cx', capabilities: { contextWindow: 272000, maxOutput: 128000 } },
            { id: 'custom/tiny-4k', owned_by: 'custom', capabilities: { contextWindow: 4000, maxOutput: 1000 } },
            { id: 'gpt-6-luna', owned_by: 'combo' }
          ]
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(ok => mockNoni.listen(0, '127.0.0.1', ok));
  t.after(() => mockNoni.close());

  const noniUrl = 'http://127.0.0.1:' + mockNoni.address().port;
  const dataDir = await mkdtemp(join(tmpdir(), 'kutter-ctx-data-'));
  const workspace = await mkdtemp(join(tmpdir(), 'kutter-ctx-ws-'));
  await writeFile(join(workspace, 'README.md'), '# test\n', 'utf8');
  const gw = startGateway(dataDir, workspace, noniUrl);
  t.after(() => gw.close());

  // 15,000-char (~3,750 tokens) or large planning draft: test ~14k tokens via large prompt module?
  // Using a ~56,000-char draft in planning vs effective: wait, draft is capped at 20,000 chars in chat,
  // so let's add long memory + draft to inspect planning vs effective and proportional warnings.
  const sess = await gw.call('sessions.create', { workspace });
  for (let i = 0; i < 6; i++) {
    await gw.call('memory.write', {
      sessionId: sess.id,
      key: 'note-' + i,
      layer: 'PROJECT',
      text: 'memória detalhada ' + i + ' ' + 'x'.repeat(2500)
    });
  }
  const largeDraft = 'A'.repeat(16000); // ~4,000 tokens + system + memory > 4,000 tiny window, << 272k Luna window
  const lunaRes = await gw.call('context.analyze', {
    sessionId: sess.id,
    workspace,
    draft: largeDraft,
    model: 'cx/gpt-5.6-luna',
    effort: 'high'
  });
  assert.ok(lunaRes.planningEstimatedTokens > lunaRes.effectiveEstimatedTokens);
  assert.equal(lunaRes.modelCapacity.advertisedContextTokens, 272000);
  assert.equal(lunaRes.modelCapacity.contextSource, 'advertised');
  assert.ok(!lunaRes.warnings.some(w => w.kind === 'excess' || w.kind === 'capacity-exceeded' || w.kind === 'capacity-high'));
  assert.ok(lunaRes.modelCapacity.effortNote.includes('high'));
  assert.equal(lunaRes.harnessLimits.maxMessages, 30);

  // Switch to tiny-4k model: same draft must trigger capacity-exceeded proportionally
  const tinyRes = await gw.call('context.analyze', {
    sessionId: sess.id,
    workspace,
    draft: largeDraft,
    model: 'custom/tiny-4k'
  });
  assert.equal(tinyRes.modelCapacity.advertisedContextTokens, 4000);
  assert.equal(tinyRes.modelCapacity.exceedsAdvertisedWindow, true);
  assert.ok(tinyRes.warnings.some(w => w.kind === 'capacity-exceeded'));

  // Switch to combo without capacity: must NOT inherit 4000 or 272000
  const comboRes = await gw.call('context.analyze', {
    sessionId: sess.id,
    workspace,
    draft: 'curto',
    model: 'gpt-6-luna'
  });
  assert.equal(comboRes.modelCapacity.advertisedContextTokens, null);
  assert.equal(comboRes.modelCapacity.contextSource, 'unavailable');
});

test('P00/P01: web-local opens directly without manual login, avoids duplicate servers, enforces security, and restarts cleanly', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kutter-web-life-'));
  const workspace = await mkdtemp(join(tmpdir(), 'kutter-web-ws-'));
  await writeFile(join(workspace, 'sample.txt'), 'ok\n', 'utf8');
  const port = await getFreePort();

  const srv1 = startWebFixture(port, dataDir, workspace);
  try {
    const readyUrl = await srv1.ready;
    assert.equal(readyUrl, `http://127.0.0.1:${port}/`);
    assert.equal(new URL(readyUrl).hash, '');

    // Health endpoint
    const health = await (await fetch(readyUrl + 'api/health')).json();
    assert.equal(health.http, 'ready');
    assert.equal(health.gateway, 'ready');
    assert.equal(health.port, port);

    // Duplicate launch on same port reuses existing instance instead of failing or spawning a second server
    const dup = await new Promise((res, rej) => {
      const p = spawn(
        process.execPath,
        [resolve('scripts/web-local.mjs'), '--production', '--no-open', '--port', String(port), '--workspace', workspace],
        { cwd: resolve('.'), windowsHide: true, env: { ...process.env, KUTTER_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let out = '';
      let err = '';
      p.stdout.on('data', d => { out += d.toString(); });
      p.stderr.on('data', d => { err += d.toString(); });
      const timer = setTimeout(() => { p.kill(); rej(new Error('Duplicate launch check timed out')); }, 10000);
      p.once('exit', code => { clearTimeout(timer); res({ code, out, err }); });
    });
    assert.equal(dup.code, 0, 'Duplicate launch stderr: ' + dup.err);
    assert.ok(dup.out.includes('KUTTER_WEB_READY http://127.0.0.1:' + port + '/'));
    assert.ok(dup.out.includes('Reutilizando instância existente'));

    // Favicon GET/HEAD + hash + Host enforcement
    const expectedHash = createHash('sha256')
      .update(await readFile(resolve('apps/desktop/src-tauri/icons/icon.png')))
      .digest('hex');
    const iconGet = await fetch(readyUrl + 'kutter-icon.png');
    assert.equal(iconGet.status, 200);
    assert.equal(iconGet.headers.get('content-type'), 'image/png');
    assert.equal(createHash('sha256').update(Buffer.from(await iconGet.arrayBuffer())).digest('hex'), expectedHash);
    const iconHead = await fetch(readyUrl + 'kutter-icon.png', { method: 'HEAD' });
    assert.equal(iconHead.status, 200);

    const badHost = await new Promise((res, rej) => {
      const req = httpRequest(readyUrl + 'kutter-icon.png', { method: 'GET', headers: { host: 'evil.invalid' } }, r => {
        r.resume();
        res(r.statusCode);
      });
      req.on('error', rej);
      req.end();
    });
    assert.equal(badHost, 403);

    // Transparent technical session via GET / sets HttpOnly SameSite=Strict cookie; POST /api/session issues proof
    const origin = 'http://127.0.0.1:' + port;
    const homeRes = await fetch(readyUrl);
    assert.equal(homeRes.status, 200);
    const homeCookie = homeRes.headers.get('set-cookie');
    assert.ok(homeCookie && homeCookie.includes('kutter_web_session=') && homeCookie.includes('HttpOnly') && homeCookie.includes('SameSite=Strict'));

    const cookiePair = homeCookie.split(';')[0];
    const sessRes = await fetch(origin + '/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin, cookie: cookiePair },
      body: '{}'
    });
    assert.equal(sessRes.status, 200);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.ok, true);
    assert.equal(sessJson.reused, true);

    // Cookie without X-Kutter-Session denied
    const missingCsrf = await fetch(origin + '/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', origin, cookie: cookiePair },
      body: JSON.stringify({ method: 'status', params: {} })
    });
    assert.equal(missingCsrf.status, 401);

    // Valid RPC succeeds
    const rpcRes = await fetch(origin + '/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kutter-local': '1', 'x-kutter-session': sessJson.proof, origin, cookie: cookiePair },
      body: JSON.stringify({ method: 'status', params: {} })
    });
    assert.equal(rpcRes.status, 200);
    assert.equal((await rpcRes.json()).result.name, 'Kutter');
  } finally {
    await srv1.stop();
  }

  // Restart cleanly on the same port in the isolated fixture
  const srv2 = startWebFixture(port, dataDir, workspace);
  try {
    const restartedUrl = await srv2.ready;
    assert.equal(restartedUrl, `http://127.0.0.1:${port}/`);
    const health2 = await (await fetch(restartedUrl + 'api/health')).json();
    assert.equal(health2.gateway, 'ready');
  } finally {
    await srv2.stop();
  }
});

test('Multi-provider thinkingLevels: NoniClient exposes explicit thinkingLevels and never invents non-openai effort', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        {
          id: 'gemini/gemini-3-flash-preview',
          owned_by: 'gemini',
          capabilities: {
            reasoning: true,
            thinkingFormat: 'gemini-level',
            thinkingLevels: ['minimal', 'low', 'medium', 'high', 'invalid_lvl'],
            contextWindow: 1048576
          }
        },
        {
          id: 'nvidia/moonshotai/kimi-k3.1-pro',
          owned_by: 'nvidia',
          capabilities: {
            reasoning: true,
            thinkingFormat: 'kimi',
            thinkingLevels: ['low', 'medium', 'high', 'max'],
            contextWindow: 1048576
          }
        },
        {
          id: 'nvidia/z-ai/glm-5.3-flash',
          owned_by: 'nvidia',
          capabilities: {
            reasoning: true,
            thinkingFormat: 'zai',
            thinkingLevels: ['none', 'thinking'],
            contextWindow: 200000
          }
        },
        {
          id: 'cf/@cf/qwen/qwen2.5-coder-32b-instruct',
          owned_by: 'cf',
          capabilities: {
            reasoning: true,
            thinkingFormat: 'qwen',
            thinkingLevels: ['none', 'low', 'medium', 'high'],
            contextWindow: 1000000
          }
        },
        {
          id: 'cx/gpt-6-luna',
          owned_by: 'cx',
          capabilities: {
            reasoning: true,
            thinkingFormat: 'openai',
            thinkingLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            contextWindow: 272000
          }
        },
        {
          id: 'live/no-levels-qwen',
          owned_by: 'live',
          capabilities: { reasoning: true, thinkingFormat: 'qwen', contextWindow: 128000 }
        }
      ]
    })
  });
  try {
    const client = new NoniClient(undefined,{catalogPath:new URL('./fixtures/catalog.json',import.meta.url)});
    const models = await client.models({ fresh: true });
    assert.deepEqual(models.find(m => m.id === 'gemini/gemini-3-flash-preview').effortLevels, ['minimal', 'low', 'medium', 'high']);
    assert.deepEqual(models.find(m => m.id === 'nvidia/moonshotai/kimi-k3.1-pro').effortLevels, ['low', 'medium', 'high', 'max']);
    assert.deepEqual(models.find(m => m.id === 'nvidia/z-ai/glm-5.3-flash').effortLevels, ['none', 'thinking']);
    assert.deepEqual(models.find(m => m.id === 'cf/@cf/qwen/qwen2.5-coder-32b-instruct').effortLevels, ['none', 'low', 'medium', 'high']);
    assert.deepEqual(models.find(m => m.id === 'cx/gpt-6-luna').effortLevels, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(models.find(m => m.id === 'live/no-levels-qwen').effortLevels, []);
  } finally {
    globalThis.fetch = previous;
  }
});
