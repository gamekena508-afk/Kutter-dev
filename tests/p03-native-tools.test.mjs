import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  MODES,
  PERMISSIONS,
  NoniClient,
  ToolPolicy,
  createDefaultToolRegistry,
  ToolExecutor,
  AgentLoop,
  evaluateToolPolicy,
  POLICY_ERROR_CODES,
  NATIVE_TOOL_NAMES,
  isPathContained,
  resolveNpmCliPath,
  resolvePythonExecutable
} from '../packages/gateway/src/engine.mjs';
import { startBrowserFixture } from '../packages/browser/src/index.mjs';
import { KutterInspector, projectKey } from '../packages/inspector/src/index.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=',
  'base64'
);

function buildCompressedPdfBuffer(textLine) {
  const streamBody = Buffer.from(`BT /F1 12 Tf 72 720 Td (${textLine}) Tj ET`, 'latin1');
  const compressed = deflateSync(streamBody);
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page /Filter /FlateDecode /Length ' + compressed.length + ' >>\nstream\n', 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')
  ]);
}

function startGateway(dataDir, workspace, noniUrl, extraEnv = {}) {
  const child = spawn(process.execPath, [resolve('packages/gateway/src/server.mjs')], {
    cwd: resolve('.'),
    windowsHide: true,
    env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_WORKSPACE: workspace, KUTTER_NONI_URL: noniUrl, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let seq = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.resolve(msg);
      }
    } catch {}
  });
  const rpcRaw = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error('RPC timeout: ' + method));
      }, 20000);
      timer.unref();
      pending.set(id, {
        resolve: msg => {
          clearTimeout(timer);
          res(msg);
        }
      });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  const rpc = async (method, params = {}) => {
    const msg = await rpcRaw(method, params);
    if (!msg.ok) throw new Error(msg.error);
    return msg.result;
  };
  const close = async () => {
    child.stdin.end();
    await new Promise(ok => {
      if (child.exitCode !== null) ok();
      else child.once('exit', ok);
    });
  };
  return { rpc, rpcRaw, close };
}

test('P03 Families 1, 2, 6, 9: read/PDF, list/find/search, write/edit/patch with hash & backup, git/compare, concurrency & case-sensitive containment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p03-fs-'));
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'secrets'), { recursive: true });

  const lines = Array.from({ length: 12 }, (_, i) => `linha-${i + 1}: valor-${i + 1}`);
  await writeFile(join(root, 'src', 'app.mjs'), lines.join('\n') + '\n', 'utf8');
  await writeFile(join(root, 'src', 'helper.txt'), 'helper alpha\nneedle target line\nhelper omega\n', 'utf8');
  await writeFile(join(root, 'secrets', 'leak.txt'), 'needle target line\n', 'utf8');
  await writeFile(join(root, '.env'), 'SECRET_TOKEN=sk-fixture-not-a-credential-0000001\n', 'utf8');

  const pdfMarker = `PDF-MARKER-${randomUUID().slice(0, 8)}`;
  await writeFile(join(root, 'manual.pdf'), buildCompressedPdfBuffer(pdfMarker));

  // Initialize isolated git repository for Family 9
  const gitInit = spawnSync('git', ['init'], { cwd: root, shell: false, windowsHide: true });
  assert.equal(gitInit.status, 0);
  spawnSync('git', ['config', 'user.email', 'fixture@kutter.local'], { cwd: root, shell: false, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Kutter Fixture'], { cwd: root, shell: false, windowsHide: true });
  spawnSync('git', ['add', 'src/app.mjs', 'src/helper.txt'], { cwd: root, shell: false, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'initial fixture'], { cwd: root, shell: false, windowsHide: true });

  const policy = new ToolPolicy(root);
  const registry = createDefaultToolRegistry(policy);
  const executor = new ToolExecutor({ registry, toolPolicy: policy });
  const roExec = { mode: 'plan', permission: 'ask' };
  const editExec = { mode: 'execute', permission: 'edits' };

  try {
    // 0. Case-sensitive containment check (D11)
    assert.equal(isPathContained('/srv/Workspace', '/srv/workspace/file.txt', 'linux'), false);
    assert.equal(isPathContained('/srv/Workspace', '/srv/Workspace/file.txt', 'linux'), true);
    assert.equal(isPathContained('C:\\Work', 'c:\\work\\file.txt', 'win32'), true);

    // 1. Family 1: read_file with ranges, pagination, SHA-256 and compressed PDF
    const page1 = await executor.executeCall({
      name: 'read_file',
      args: { path: 'src/app.mjs', startLine: 2, endLine: 5 },
      execution: roExec
    });
    assert.equal(page1.status, 'completed');
    assert.equal(page1.data.startLine, 2);
    assert.equal(page1.data.endLine, 5);
    assert.equal(page1.data.hasMore, true);
    assert.equal(page1.data.nextLine, 6);
    assert.equal(page1.data.totalLines, 13); // 12 lines + trailing newline
    assert.equal(page1.data.sha256, sha256(lines.join('\n') + '\n'));
    assert.ok(page1.data.content.includes('linha-2: valor-2'));
    assert.ok(!page1.data.content.includes('linha-6: valor-6'));

    const pdfRead = await executor.executeCall({
      name: 'read_file',
      args: { path: 'manual.pdf' },
      execution: roExec
    });
    assert.equal(pdfRead.status, 'completed');
    assert.equal(pdfRead.data.kind, 'pdf');
    assert.equal(pdfRead.data.pageCount, 1);
    assert.ok(pdfRead.data.content.includes(pdfMarker));

    // 2. Family 6: list_files, find_files, search_text (excluding secrets/.env)
    const listed = await executor.executeCall({
      name: 'list_files',
      args: { depth: 3, includeTree: true },
      execution: roExec
    });
    assert.equal(listed.status, 'completed');
    assert.ok(listed.data.entries.some(e => e.path === 'src/app.mjs'));
    assert.equal(listed.data.entries.some(e => e.path.includes('secrets') || e.path.includes('.env')), false);
    assert.ok(listed.data.tree.includes('app.mjs'));

    const found = await executor.executeCall({
      name: 'find_files',
      args: { pattern: '**/*.mjs' },
      execution: roExec
    });
    assert.equal(found.status, 'completed');
    assert.deepEqual(found.data.matches.map(m => m.path), ['src/app.mjs']);

    const searched = await executor.executeCall({
      name: 'search_text',
      args: { query: 'needle', contextLines: 1 },
      execution: roExec
    });
    assert.equal(searched.status, 'completed');
    assert.equal(searched.data.matches.length, 1);
    assert.equal(searched.data.matches[0].path, 'src/helper.txt');
    assert.equal(searched.data.matches[0].line, 2);
    assert.deepEqual(searched.data.matches[0].before, ['helper alpha']);
    assert.deepEqual(searched.data.matches[0].after, ['helper omega']);

    // 3. Family 2: write_file (create + expectedSha256), edit_file (exact + conflict), apply_patch (diff + conflict)
    const created = await executor.executeCall({
      name: 'write_file',
      args: { path: 'src/created.txt', content: 'v1\nline2\n' },
      execution: editExec
    });
    assert.equal(created.status, 'completed');
    assert.equal(created.data.created, true);
    const v1Hash = created.data.sha256;

    // Blind overwrite rejected with EEXIST
    const blindOverwrite = await executor.executeCall({
      name: 'write_file',
      args: { path: 'src/created.txt', content: 'blind\n' },
      execution: editExec
    });
    assert.equal(blindOverwrite.status, 'error');
    assert.equal(blindOverwrite.error.code, 'EEXIST');

    // Wrong expectedSha256 rejected with CONFLICT
    const wrongHash = await executor.executeCall({
      name: 'write_file',
      args: { path: 'src/created.txt', content: 'v2\n', expectedSha256: '0'.repeat(64) },
      execution: editExec
    });
    assert.equal(wrongHash.status, 'error');
    assert.equal(wrongHash.error.code, 'CONFLICT');

    // Matching expectedSha256 succeeds atomically with backup and diff
    const replaced = await executor.executeCall({
      name: 'write_file',
      args: { path: 'src/created.txt', content: 'v2\nline2\n', expectedSha256: v1Hash },
      execution: editExec
    });
    assert.equal(replaced.status, 'completed');
    assert.equal(replaced.data.created, false);
    assert.ok(replaced.data.backup.includes('.kutter-quarantine'));
    assert.ok(replaced.data.diff.includes('-v1') && replaced.data.diff.includes('+v2'));

    // edit_file exact match with expectedSha256
    const appSha = sha256(await readFile(join(root, 'src', 'app.mjs')));
    const edited = await executor.executeCall({
      name: 'edit_file',
      args: { path: 'src/app.mjs', oldText: 'linha-3: valor-3', newText: 'linha-3: EDITADO', expectedSha256: appSha },
      execution: editExec
    });
    assert.equal(edited.status, 'completed');
    assert.equal(edited.data.replacements, 1);
    assert.ok(edited.data.diff.includes('+linha-3: EDITADO'));
    assert.ok(edited.data.backup.includes('.kutter-quarantine'));

    // apply_patch unified diff
    const patch = [
      '--- a/src/app.mjs',
      '+++ b/src/app.mjs',
      '@@ -4,3 +4,3 @@',
      ' linha-4: valor-4',
      '-linha-5: valor-5',
      '+linha-5: PATCHED',
      ' linha-6: valor-6'
    ].join('\n');
    const patched = await executor.executeCall({
      name: 'apply_patch',
      args: { path: 'src/app.mjs', patch, expectedSha256: edited.data.sha256 },
      execution: editExec
    });
    assert.equal(patched.status, 'completed');
    assert.equal(patched.data.hunksApplied, 1);
    assert.ok((await readFile(join(root, 'src', 'app.mjs'), 'utf8')).includes('linha-5: PATCHED'));

    // Stale patch must fail with conflict
    const stalePatch = await executor.executeCall({
      name: 'apply_patch',
      args: { path: 'src/app.mjs', patch },
      execution: editExec
    });
    assert.equal(stalePatch.status, 'error');
    assert.match(stalePatch.error.message, /CONFLICT/);

    // Concurrent edits serialized safely via per-file lock
    const [c1, c2] = await Promise.all([
      executor.executeCall({
        name: 'edit_file',
        args: { path: 'src/app.mjs', oldText: 'linha-1: valor-1', newText: 'linha-1: CONC-1' },
        execution: editExec
      }),
      executor.executeCall({
        name: 'edit_file',
        args: { path: 'src/app.mjs', oldText: 'linha-2: valor-2', newText: 'linha-2: CONC-2' },
        execution: editExec
      })
    ]);
    assert.equal(c1.status, 'completed');
    assert.equal(c2.status, 'completed');
    const afterConc = await readFile(join(root, 'src', 'app.mjs'), 'utf8');
    assert.ok(afterConc.includes('linha-1: CONC-1') && afterConc.includes('linha-2: CONC-2'));

    // 4. Family 9: git_status, git_diff and compare_files (workspace vs quarantine backup)
    const gStatus = await executor.executeCall({ name: 'git_status', args: {}, execution: roExec });
    assert.equal(gStatus.status, 'completed');
    assert.equal(gStatus.data.code, 0);
    assert.equal(gStatus.data.clean, false);
    assert.ok(gStatus.data.entries.some(e => e.path.includes('src/app.mjs')));

    const gDiff = await executor.executeCall({ name: 'git_diff', args: { path: 'src/app.mjs' }, execution: roExec });
    assert.equal(gDiff.status, 'completed');
    assert.equal(gDiff.data.code, 0);
    assert.ok(gDiff.data.output.includes('linha-5: PATCHED'));

    const cmp = await executor.executeCall({
      name: 'compare_files',
      args: { beforePath: edited.data.backup, afterPath: 'src/app.mjs' },
      execution: roExec
    });
    assert.equal(cmp.status, 'completed');
    assert.equal(cmp.data.identical, false);
    assert.notEqual(cmp.data.beforeSha256, cmp.data.afterSha256);
    assert.ok(cmp.data.diff.includes('+linha-5: PATCHED'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P03 Families 3, 7, 10: Windows-safe Node/Python/Git/npm execution, lint/typecheck/build/run_test/verify, timeout/cancel and logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p03-exec-'));
  const dataDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(workspace, 'echo-node.mjs'),
    `let data = ''; process.stdin.on('data', c => data += c); process.stdin.on('end', () => { console.log('ARGV=' + process.argv.slice(2).join(',')); console.log('STDIN=' + data.trim()); console.error('ERR-LINE-1'); });`,
    'utf8'
  );
  await writeFile(join(workspace, 'fail-node.mjs'), 'console.error("BOOM-EXIT-1"); process.exit(1);\n', 'utf8');
  await writeFile(join(workspace, 'slow-node.mjs'), 'setTimeout(() => console.log("too late"), 10000);\n', 'utf8');
  await writeFile(
    join(workspace, 'echo-py.py'),
    'import sys\nprint("PY-ARGS=" + ",".join(sys.argv[1:]))\nprint("PY-STDIN=" + sys.stdin.read().strip())\n',
    'utf8'
  );
  await writeFile(
    join(workspace, 'app.log'),
    [
      '2026-12-15T10:00:00Z INFO boot ok',
      '2026-12-15T10:00:01Z WARN api_key=sk-fixture-not-a-credential-0000002',
      '2026-12-15T10:00:02Z ERROR timeout on worker-7',
      '2026-12-15T10:00:03Z INFO recovered',
      '2026-12-15T10:00:04Z ERROR secondary fault'
    ].join('\n') + '\n',
    'utf8'
  );
  await writeFile(
    join(workspace, 'package.json'),
    JSON.stringify({
      name: 'p03-exec-fixture',
      scripts: {
        lint: 'node -e "console.log(\'LINT-OK\')"',
        typecheck: 'node -e "console.log(\'TYPECHECK-OK\')"',
        build: 'node -e "console.log(\'BUILD-OK\')"',
        test: 'node -e "console.log(\'TEST-OK\')"',
        verify: 'node -e "console.log(\'VERIFY-OK\')"'
      }
    }),
    'utf8'
  );

  const inspector = new KutterInspector(join(dataDir, 'inspector'));
  const sessionId = 'sess-p03-logs';
  inspector.trace({ projectId: projectKey(workspace), sessionId, stage: 'tool', origin: 'p03-fixture', status: 'completed', result: { marker: 'INSPECTOR-LOG-99' } });

  const policy = new ToolPolicy(workspace, { inspector, sessionId });
  const registry = createDefaultToolRegistry(policy, { runtimeCtx: { inspector, sessionId } });
  const executor = new ToolExecutor({ registry, toolPolicy: policy });
  const execAuto = { mode: 'execute', permission: 'auto' };
  const roExec = { mode: 'plan', permission: 'ask' };

  try {
    // 1. Policy check: exec in edits requires approval, while Full permissão (auto) runs directly without isolation_unavailable
    const needsApproval = await executor.executeCall({
      name: 'run_script',
      args: { path: 'echo-node.mjs', args: ['a', 'b'], stdin: 'hello-stdin' },
      execution: { mode: 'execute', permission: 'edits' },
      isolated: false
    });
    assert.equal(needsApproval.status, POLICY_ERROR_CODES.APPROVAL_REQUIRED);

    // 2. Full permissão Node script with argv + stdin + stdout + stderr (runs directly even with isolated:false)
    const nodeRun = await executor.executeCall({
      name: 'run_script',
      args: { path: 'echo-node.mjs', args: ['alpha', 'beta'], stdin: 'hello-stdin' },
      execution: execAuto,
      isolated: false
    });
    assert.equal(nodeRun.status, 'completed');
    assert.equal(nodeRun.data.code, 0);
    assert.equal(nodeRun.data.passed, true);
    assert.ok(nodeRun.data.stdout.includes('ARGV=alpha,beta'));
    assert.ok(nodeRun.data.stdout.includes('STDIN=hello-stdin'));
    assert.ok(nodeRun.data.stderr.includes('ERR-LINE-1'));
    assert.ok(typeof nodeRun.data.runId === 'string');

    // Non-zero exit code reported honestly
    const failRun = await executor.executeCall({
      name: 'run_script',
      args: { path: 'fail-node.mjs' },
      execution: execAuto,
      isolated: true
    });
    assert.equal(failRun.status, 'completed');
    assert.equal(failRun.data.code, 1);
    assert.equal(failRun.data.passed, false);
    assert.ok(failRun.data.stderr.includes('BOOM-EXIT-1'));

    // Timeout enforcement kills child cleanly
    const timeoutRun = await executor.executeCall({
      name: 'run_script',
      args: { path: 'slow-node.mjs', timeoutMs: 600 },
      execution: execAuto,
      isolated: true
    });
    assert.equal(timeoutRun.status, 'completed');
    assert.equal(timeoutRun.data.timedOut, true);
    assert.equal(timeoutRun.data.passed, false);

    // AbortSignal cancellation
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const cancelRun = await executor.executeCall({
      name: 'run_script',
      args: { path: 'slow-node.mjs', timeoutMs: 8000 },
      execution: execAuto,
      isolated: true,
      signal: controller.signal
    });
    assert.equal(cancelRun.status, 'cancelled');

    // 3. Python script execution (when Python is present on host)
    const pyExe = resolvePythonExecutable();
    if (pyExe) {
      const pyRun = await executor.executeCall({
        name: 'run_script',
        args: { path: 'echo-py.py', args: ['p1', 'p2'], stdin: 'py-input' },
        execution: execAuto,
        isolated: true
      });
      assert.equal(pyRun.status, 'completed');
      assert.equal(pyRun.data.code, 0);
      assert.ok(pyRun.data.stdout.includes('PY-ARGS=p1,p2'));
      assert.ok(pyRun.data.stdout.includes('PY-STDIN=py-input'));
    }

    // 4. run_command allowlist (npm via node+npm-cli.js on Windows without EINVAL; reject cmd/powershell)
    if (process.platform === 'win32') {
      assert.ok(resolveNpmCliPath(), 'Expected trusted npm-cli.js resolved next to node.exe');
    }
    const npmVer = await executor.executeCall({
      name: 'run_command',
      args: { executable: 'npm', args: ['--version'] },
      execution: execAuto,
      isolated: true
    });
    assert.equal(npmVer.status, 'completed');
    assert.equal(npmVer.data.code, 0);
    assert.match(npmVer.data.stdout, /\d+\.\d+\.\d+/);

    const blockedShell = await executor.executeCall({
      name: 'run_command',
      args: { executable: 'powershell', args: ['-Command', 'whoami'] },
      execution: execAuto,
      isolated: true
    });
    assert.equal(blockedShell.status, 'invalid_arguments');

    // 5. Family 10: lint, typecheck, build, run_test, verify (all real package.json scripts)
    for (const [tool, expectedOut] of [
      ['lint', 'LINT-OK'],
      ['typecheck', 'TYPECHECK-OK'],
      ['build', 'BUILD-OK'],
      ['run_test', 'TEST-OK'],
      ['verify', 'VERIFY-OK']
    ]) {
      const res = await executor.executeCall({ name: tool, args: {}, execution: execAuto, isolated: true });
      assert.equal(res.status, 'completed', `${tool} completed`);
      assert.equal(res.data.code, 0, `${tool} exit 0`);
      assert.ok(res.data.stdout.includes(expectedOut), `${tool} output contains ${expectedOut}`);
    }

    // 6. Family 7: read_logs & search_logs across workspace file (redacted), job stdout/stderr, and Inspector
    const tailLogs = await executor.executeCall({
      name: 'read_logs',
      args: { source: 'file', path: 'app.log', tail: 4 },
      execution: roExec
    });
    assert.equal(tailLogs.status, 'completed');
    assert.equal(tailLogs.data.lines.length, 4);
    assert.equal(tailLogs.data.content.includes('sk-fixture-not-a-credential-0000002'), false, 'Secrets in logs must be redacted');
    assert.ok(tailLogs.data.content.includes('[CREDENCIAL OCULTA]'));

    const searchFileLogs = await executor.executeCall({
      name: 'search_logs',
      args: { source: 'file', path: 'app.log', query: 'ERROR', maxMatches: 1 },
      execution: roExec
    });
    assert.equal(searchFileLogs.status, 'completed');
    assert.equal(searchFileLogs.data.matches.length, 1);
    assert.equal(searchFileLogs.data.hasMore, true);
    assert.equal(typeof searchFileLogs.data.nextCursor, 'number');

    const jobLogs = await executor.executeCall({
      name: 'read_logs',
      args: { source: 'job', runId: nodeRun.data.runId, stream: 'stderr' },
      execution: roExec
    });
    assert.equal(jobLogs.status, 'completed');
    assert.ok(jobLogs.data.content.includes('ERR-LINE-1'));

    const inspectorLogs = await executor.executeCall({
      name: 'search_logs',
      args: { source: 'inspector', query: 'INSPECTOR-LOG-99' },
      execution: roExec
    });
    assert.equal(inspectorLogs.status, 'completed');
    assert.equal(inspectorLogs.data.matches.length, 1);
  } finally {
    inspector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P03 Families 4 & 5: real Playwright/CDP screenshot and real multimodal analyze_image with vision capability gate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p03-vision-'));
  const workspace = join(root, 'workspace');
  const dataRoot = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  await writeFile(join(workspace, 'sample.png'), ONE_PIXEL_PNG);

  const browserFixture = await startBrowserFixture();
  const visionRequests = [];
  const mockNoni = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            { id: 'fixture/vision-model', owned_by: 'fixture', capabilities: { vision: true, tools: true } },
            { id: 'fixture/no-vision-model', owned_by: 'fixture', capabilities: { vision: false, tools: true } }
          ]
        })
      );
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      visionRequests.push(body);
      const imagePart = body.messages[0]?.content?.find?.(p => p.type === 'image_url');
      assert.ok(imagePart?.image_url?.url?.startsWith('data:image/png;base64,'));
      const b64Len = imagePart.image_url.url.length;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: `VISUAL-OK: Lista de tarefas capturada (payload ${b64Len} chars)` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 }
        })
      );
    }
    res.writeHead(404).end();
  });
  await new Promise(ok => mockNoni.listen(0, '127.0.0.1', ok));
  const gateway = new NoniClient('http://127.0.0.1:' + mockNoni.address().port);

  let activeModel = 'fixture/vision-model';
  const runtimeCtx = {
    dataRoot,
    gateway,
    sessionId: 'sess-vision',
    getActiveModel: () => activeModel
  };
  const policy = new ToolPolicy(workspace, runtimeCtx);
  const registry = createDefaultToolRegistry(policy, { runtimeCtx });
  const executor = new ToolExecutor({ registry, toolPolicy: policy });
  const roExec = { mode: 'plan', permission: 'ask' };

  try {
    // 1. Family 4: Real PNG capture in readonly mode (visual_read never requires write permission)
    const shot = await executor.executeCall({
      name: 'screenshot',
      args: { target: 'browser', url: browserFixture.origin + '/' },
      execution: roExec
    });
    assert.equal(shot.status, 'completed');
    assert.equal(shot.data.mime, 'image/png');
    assert.equal(shot.data.title, 'Fixture local do Kutter');
    assert.ok(shot.data.bytes > 500);
    assert.ok(shot.data.width === 1000 && shot.data.height === 760);
    assert.ok(existsSync(shot.data.artifactPath));
    const pngBytes = await readFile(shot.data.artifactPath);
    assert.equal(sha256(pngBytes), shot.data.sha256);
    assert.equal(shot.artifactRefs[0].kind, 'screenshot');

    // Non-local origin rejected
    const offOrigin = await executor.executeCall({
      name: 'screenshot',
      args: { target: 'browser', url: 'https://example.com/' },
      execution: roExec
    });
    assert.equal(offOrigin.status, 'error');
    assert.match(offOrigin.error.message, /127\.0\.0\.1/);

    // Desktop target without enabled adapter returns honest tool_unavailable
    const noDesktop = await executor.executeCall({
      name: 'screenshot',
      args: { target: 'desktop' },
      execution: roExec
    });
    assert.equal(noDesktop.status, POLICY_ERROR_CODES.TOOL_UNAVAILABLE);
    assert.equal(noDesktop.error.code, 'desktop_capture_unavailable');

    // 2. Family 5: analyze_image on captured screenshot artifact via vision-capable model
    const analyzed = await executor.executeCall({
      name: 'analyze_image',
      args: { artifactId: shot.data.artifactId, prompt: 'O que aparece na página?' },
      execution: roExec
    });
    assert.equal(analyzed.status, 'completed');
    assert.equal(analyzed.data.sha256, shot.data.sha256);
    assert.equal(analyzed.data.sourcePath, `artifact://${shot.data.artifactId}`);
    assert.ok(analyzed.data.analysis.includes('VISUAL-OK'));
    assert.equal(visionRequests.length, 1);

    // Regression: when model passes the session screenshot's artifactPath or <artifactId>.png in `path`, resolve safely via current session store
    const analyzedViaArtifactPath = await executor.executeCall({
      name: 'analyze_image',
      args: { path: shot.data.artifactPath, prompt: 'Analise via artifactPath' },
      execution: roExec
    });
    assert.equal(analyzedViaArtifactPath.status, 'completed');
    assert.equal(analyzedViaArtifactPath.data.artifactId, shot.data.artifactId);
    assert.equal(analyzedViaArtifactPath.data.sha256, shot.data.sha256);
    assert.equal(analyzedViaArtifactPath.data.sourcePath, `artifact://${shot.data.artifactId}`);

    const analyzedViaLeaf = await executor.executeCall({
      name: 'analyze_image',
      args: { path: `${shot.data.artifactId}.png`, prompt: 'Analise via basename' },
      execution: roExec
    });
    assert.equal(analyzedViaLeaf.status, 'completed');
    assert.equal(analyzedViaLeaf.data.artifactId, shot.data.artifactId);

    // Security: arbitrary external image outside workspace or belonging to another session MUST still be denied
    const outsidePng = join(root, 'outside-secret.png');
    await writeFile(outsidePng, ONE_PIXEL_PNG);
    const deniedOutside = await executor.executeCall({
      name: 'analyze_image',
      args: { path: outsidePng, prompt: 'Tente ler fora do workspace' },
      execution: roExec
    });
    assert.equal(deniedOutside.status, POLICY_ERROR_CODES.POLICY_DENIED);

    const otherSessionDir = join(dataRoot, 'tool-artifacts', 'other-session-xyz');
    await mkdir(otherSessionDir, { recursive: true });
    const otherSessionPng = join(otherSessionDir, 'shot_deadbeef0000_123456.png');
    await writeFile(otherSessionPng, ONE_PIXEL_PNG);
    const deniedOtherSession = await executor.executeCall({
      name: 'analyze_image',
      args: { path: otherSessionPng, prompt: 'Tente ler artefato de outra sessão' },
      execution: roExec
    });
    assert.equal(deniedOtherSession.status, POLICY_ERROR_CODES.POLICY_DENIED);

    // analyze_image on workspace PNG file
    const analyzedFile = await executor.executeCall({
      name: 'analyze_image',
      args: { path: 'sample.png', prompt: 'Analise pixel' },
      execution: roExec
    });
    assert.equal(analyzedFile.status, 'completed');
    assert.equal(analyzedFile.data.sha256, sha256(ONE_PIXEL_PNG));

    // Model without vision capability returns provider_unsupported cleanly (never fabricates)
    activeModel = 'fixture/no-vision-model';
    const noVision = await executor.executeCall({
      name: 'analyze_image',
      args: { artifactId: shot.data.artifactId },
      execution: roExec
    });
    assert.equal(noVision.status, POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED);
    assert.equal(noVision.error.code, POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED);
  } finally {
    await browserFixture.close();
    mockNoni.closeAllConnections();
    await new Promise(ok => mockNoni.close(ok));
    await rm(root, { recursive: true, force: true });
  }
});

test('P03 Family 8 & V08.1 matrix + AgentLoop E2E: configured vs unconfigured web research and all 10 families classified across 20 cells', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p03-web-e2e-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(workspace, 'before.txt'), 'versao=1\nstatus=antigo\n', 'utf8');
  await writeFile(join(workspace, 'after.txt'), 'versao=2\nstatus=novo\n', 'utf8');

  // Local HTTP web search & fetch fixture
  const webFixture = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/search') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          results: [
            {
              title: 'Kutter V08 Spec Fixture',
              url: `http://127.0.0.1:${webFixture.address().port}/article`,
              publishedAt: '2026-12-15',
              snippet: 'Especificação verificada da arquitetura agêntica Kutter V08.'
            }
          ]
        })
      );
    }
    if (u.pathname === '/article') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'last-modified': 'Tue, 15 Dec 2026 12:00:00 GMT' });
      return res.end('<!doctype html><html><head><title>Artigo Kutter</title></head><body><h1>Kutter V08</h1><p>Conteudo verificado por fetch.</p></body></html>');
    }
    res.writeHead(404).end();
  });
  await new Promise(ok => webFixture.listen(0, '127.0.0.1', ok));
  const webPort = webFixture.address().port;

  // 1. Direct verification: unconfigured web_search / web_fetch fail honestly without inventing access
  const unconfPolicy = new ToolPolicy(workspace, { webConnector: null });
  const unconfReg = createDefaultToolRegistry(unconfPolicy, { runtimeCtx: { webConnector: null } });
  const unconfExec = new ToolExecutor({ registry: unconfReg, toolPolicy: unconfPolicy });

  const noSearch = await unconfExec.executeCall({
    name: 'web_search',
    args: { query: 'kutter' },
    execution: { mode: 'plan', permission: 'ask' }
  });
  assert.equal(noSearch.status, POLICY_ERROR_CODES.TOOL_UNAVAILABLE);
  assert.equal(noSearch.error.code, 'connector_unconfigured');

  const noFetch = await unconfExec.executeCall({
    name: 'web_fetch',
    args: { url: `http://127.0.0.1:${webPort}/article` },
    execution: { mode: 'plan', permission: 'ask' }
  });
  assert.equal(noFetch.status, POLICY_ERROR_CODES.TOOL_UNAVAILABLE);
  assert.equal(noFetch.error.code, 'connector_unconfigured');

  // 2. Verify 3x3 (9-combination) classification across ALL 23 native tools (10 families)
  assert.equal(NATIVE_TOOL_NAMES.length, 23);
  const readFamilyTools = ['read_file', 'screenshot', 'analyze_image', 'list_files', 'find_files', 'search_text', 'read_logs', 'search_logs', 'web_search', 'web_fetch', 'git_status', 'git_diff', 'compare_files'];
  const writeFamilyTools = ['write_file', 'edit_file', 'apply_patch'];
  const execFamilyTools = ['run_script', 'run_command', 'run_test', 'lint', 'typecheck', 'build', 'verify'];
  assert.equal(readFamilyTools.length + writeFamilyTools.length + execFamilyTools.length, 23);

  for (const mode of MODES) {
    for (const permission of PERMISSIONS) {
      const exec = { mode, permission };
      const cellRo = mode === 'plan';
      for (const name of readFamilyTools) {
        assert.equal(evaluateToolPolicy(unconfReg.get(name), exec).decision, 'allow', `${mode}+${permission} ${name} must be allow`);
      }
      for (const name of writeFamilyTools) {
        const expected = cellRo ? 'deny' : permission === 'ask' ? 'ask' : 'allow';
        assert.equal(evaluateToolPolicy(unconfReg.get(name), exec).decision, expected, `${mode}+${permission} ${name}`);
      }
      for (const name of execFamilyTools) {
        const expectedExec = cellRo ? 'deny' : permission === 'auto' ? 'allow' : 'ask';
        assert.equal(evaluateToolPolicy(unconfReg.get(name), exec, { isolated: false }).decision, expectedExec, `${mode}+${permission} unisolated ${name}`);
        assert.equal(evaluateToolPolicy(unconfReg.get(name), exec, { isolated: true }).decision, expectedExec, `${mode}+${permission} isolated ${name}`);
      }
    }
  }

  // 3. Gateway E2E via AgentLoop with configured web connector in research+readonly:
  //    executes list_files + compare_files + web_search + web_fetch, blocks unauthorized host & write tools
  let step = 0;
  const mockNoni = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'fixture/tool-model', owned_by: 'fixture', capabilities: { tools: true } }] }));
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      step++;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (step === 1) {
        const names = body.tools.map(t => t.function.name);
        assert.equal(names.includes('edit_file'), false);
        assert.equal(names.includes('run_script'), false);
        assert.ok(names.includes('compare_files') && names.includes('web_search') && names.includes('web_fetch'));
        return res.end(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'c_cmp', type: 'function', function: { name: 'compare_files', arguments: JSON.stringify({ beforePath: 'before.txt', afterPath: 'after.txt' }) } },
                    { id: 'c_ws', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'Kutter V08' }) } },
                    { id: 'c_wf', type: 'function', function: { name: 'web_fetch', arguments: JSON.stringify({ url: `http://127.0.0.1:${webPort}/article` }) } },
                    { id: 'c_deny', type: 'function', function: { name: 'web_fetch', arguments: JSON.stringify({ url: 'https://forbidden.invalid/page' }) } }
                  ]
                },
                finish_reason: 'tool_calls'
              }
            ]
          })
        );
      }
      const toolResults = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
      assert.equal(toolResults.length, 4);
      assert.equal(toolResults[0].status, 'completed');
      assert.ok(toolResults[0].data.diff.includes('+status=novo'));
      assert.equal(toolResults[1].status, 'completed');
      assert.ok(toolResults[1].data.results[0].citation.includes('Kutter V08 Spec Fixture'));
      assert.equal(toolResults[2].status, 'completed');
      assert.equal(toolResults[2].data.title, 'Artigo Kutter');
      assert.ok(toolResults[2].data.content.includes('Conteudo verificado por fetch'));
      assert.equal(toolResults[3].status, 'policy_denied');
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'Pesquisa e comparação concluídas com citações reais.' }, finish_reason: 'stop' }]
        })
      );
    }
    res.writeHead(404).end();
  });
  await new Promise(ok => mockNoni.listen(0, '127.0.0.1', ok));
  const noniUrl = 'http://127.0.0.1:' + mockNoni.address().port;

  const gw = startGateway(dataDir, workspace, noniUrl, {
    KUTTER_WEB_SEARCH_URL: `http://127.0.0.1:${webPort}/search`,
    KUTTER_WEB_FETCH_HOSTS: '127.0.0.1'
  });

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'ask' });

    const reply = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/tool-model',
      text: 'Compare before.txt e after.txt e pesquise Kutter V08.'
    });
    assert.equal(reply.loopStatus, 'completed');
    assert.equal(reply.toolCalls, 4);
    assert.equal(reply.reply.content, 'Pesquisa e comparação concluídas com citações reais.');
  } finally {
    await gw.close();
    mockNoni.closeAllConnections();
    await new Promise(ok => mockNoni.close(ok));
    webFixture.closeAllConnections();
    await new Promise(ok => webFixture.close(ok));
    await rm(root, { recursive: true, force: true });
  }
});
