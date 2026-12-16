import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  MODES,
  PERMISSIONS,
  normalizeExecution,
  toolDecision,
  ToolPolicy,
  SessionStore
} from '../packages/gateway/src/engine.mjs';
import { discoverLocalServices } from '../packages/config/src/store.mjs';
import { inheritedDecision } from '../packages/policy/dist/index.js';

const sha256 = value => createHash('sha256').update(value).digest('hex');

test('P00-V08.1: mode and permission IDs match the documented 3x3 model', async () => {
  assert.deepEqual(MODES, ['orchestrate', 'plan', 'execute']);
  assert.deepEqual(PERMISSIONS, ['ask', 'edits', 'auto']);

  const mainTsx = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
  for (const [id, label] of [
    ['orchestrate', 'Orquestrador'],
    ['plan', 'Planejador'],
    ['execute', 'Executador']
  ]) {
    assert.ok(
      mainTsx.includes(`['${id}', '${label}'`),
      `Expected mode ${id}/${label} in apps/desktop/src/main.tsx`
    );
  }
  for (const [id, label] of [
    ['ask', 'Pedir permissão'],
    ['edits', 'Aceitar edições'],
    ['auto', 'Full permissão']
  ]) {
    assert.ok(
      mainTsx.includes(`['${id}', '${label}'`),
      `Expected permission ${id}/${label} in apps/desktop/src/main.tsx`
    );
  }
  assert.ok(mainTsx.includes("['auto', 'Full permissão', 'Full permissão'"));
});

test('P00-V08.1: 9-combination (3x3) audit of ToolPolicy and toolDecision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p00-matrix-'));
  const marker = `KUTTER-MARKER-${randomUUID()}`;
  const fixturePath = join(root, 'fixture.txt');
  await writeFile(fixturePath, marker, 'utf8');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'p00-fixture', scripts: { test: 'node --version' } }),
    'utf8'
  );
  const initialHash = sha256(await readFile(fixturePath));
  const policy = new ToolPolicy(root);

  try {
    const auditedCells = [];
    const readOnlyModes = new Set(['plan']);

    for (const mode of MODES) {
      for (const permission of PERMISSIONS) {
        const exec = normalizeExecution({ mode, permission });
        const cellReadOnly = readOnlyModes.has(mode);

        // Read-family tools work in all 9 cells when called directly via ToolPolicy
        const readRes = await policy.prepare('read_file', { path: 'fixture.txt' }, exec);
        assert.equal(readRes.status, 'completed', `${mode}+${permission} read_file`);
        assert.equal(readRes.output, marker, `${mode}+${permission} read_file exact marker`);

        const searchRes = await policy.prepare('search_text', { query: marker }, exec);
        assert.equal(searchRes.status, 'completed', `${mode}+${permission} search_text`);
        assert.ok(searchRes.output.some(m => m.path === 'fixture.txt'));

        const diffRes = await policy.prepare('git_diff', {}, exec);
        assert.equal(diffRes.status, 'completed', `${mode}+${permission} git_diff`);

        // write_file (create new file)
        const expectedWriteDecision = cellReadOnly
          ? 'deny'
          : ['edits', 'auto'].includes(permission)
            ? 'allow'
            : 'ask';
        assert.equal(toolDecision('write_file', exec), expectedWriteDecision, `${mode}+${permission} write decision`);

        const newFile = `cell-${mode}-${permission}.txt`;
        const writeRes = await policy.prepare('write_file', { path: newFile, content: `ok-${mode}-${permission}` }, exec);
        if (expectedWriteDecision === 'deny') {
          assert.equal(writeRes.status, 'denied', `${mode}+${permission} write denied`);
          assert.equal(existsSync(join(root, newFile)), false);
        } else if (expectedWriteDecision === 'ask') {
          assert.equal(writeRes.status, 'approval_required', `${mode}+${permission} write ask`);
          assert.equal(existsSync(join(root, newFile)), false);
        } else {
          assert.equal(writeRes.status, 'completed', `${mode}+${permission} write completed`);
          assert.equal(existsSync(join(root, newFile)), true);
          assert.equal(writeRes.output.sha256, sha256(`ok-${mode}-${permission}`));
        }

        // Full permissão (auto) runs run_test directly without isolation_unavailable; edits/ask require approval; plan denies
        const expectedRunDecision = cellReadOnly ? 'deny' : permission === 'auto' ? 'allow' : 'ask';
        assert.equal(toolDecision('run_test', exec), expectedRunDecision, `${mode}+${permission} run_test decision`);
        const runRes = await policy.prepare('run_test', {}, exec);
        const expectedRunStatus =
          expectedRunDecision === 'deny' ? 'denied' : expectedRunDecision === 'allow' ? 'completed' : 'approval_required';
        assert.equal(runRes.status, expectedRunStatus, `${mode}+${permission} run_test prepare`);

        auditedCells.push({ mode, permission, write: writeRes.status, runTest: runRes.status });
      }
    }

    assert.equal(auditedCells.length, 9);
    // Original fixture must remain byte-identical after all 9 cells
    assert.equal(sha256(await readFile(fixturePath)), initialHash);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P00/P03 defects resolved: safe write_file without blind overwrite, list_files/edit_file available, Windows run_test in Full permissão & store.mjs CLI probe work without EINVAL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p00-defects-'));
  const marker = 'ORIGINAL-CONTENT-DO-NOT-OVERWRITE';
  await writeFile(join(root, 'fixture.txt'), marker, 'utf8');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'p00-run-test-fixture', scripts: { test: 'node --version' } }),
    'utf8'
  );
  const policy = new ToolPolicy(root);
  const execAuto = { mode: 'execute', permission: 'auto' };
  const execEdits = { mode: 'execute', permission: 'edits' };

  try {
    // 1. write_file on existing file without expectedSha256 still fails with EEXIST (no blind overwrite)
    await assert.rejects(
      () => policy.prepare('write_file', { path: 'fixture.txt', content: 'mutated' }, execAuto),
      err => err?.code === 'EEXIST'
    );
    assert.equal(await readFile(join(root, 'fixture.txt'), 'utf8'), marker);

    // 2. list_files and edit_file are now registered and operational (D04/D05 resolved in P03)
    const listed = await policy.prepare('list_files', {}, execAuto);
    assert.equal(listed.status, 'completed');
    assert.ok(listed.output.entries.some(e => e.path === 'fixture.txt'));

    const edited = await policy.prepare(
      'edit_file',
      { path: 'fixture.txt', oldText: 'ORIGINAL', newText: 'UPDATED', expectedSha256: sha256(marker) },
      execAuto
    );
    assert.equal(edited.status, 'completed');
    assert.equal(await readFile(join(root, 'fixture.txt'), 'utf8'), 'UPDATED-CONTENT-DO-NOT-OVERWRITE');
    assert.ok(edited.output.backup && edited.output.backup.includes('.kutter-quarantine'));

    // 3. run_test in Full permissão runs directly without isolation_unavailable; edits still asks.
    const runAuto = await policy.prepare('run_test', {}, execAuto);
    assert.equal(runAuto.status, 'completed');
    assert.equal(runAuto.output.code, 0);
    assert.match(runAuto.output.output, /v\d+\.\d+\.\d+/);

    const runEdits = await policy.prepare('run_test', {}, execEdits);
    assert.equal(runEdits.status, 'approval_required');
    const confirmed = await policy.confirm(runEdits.id, true, execEdits);
    assert.equal(confirmed.status, 'completed');
    assert.equal(confirmed.output.code, 0);

    // 4. packages/config/src/store.mjs discovers CLIs cleanly on Windows without spawn EINVAL (D09 resolved)
    const discovered = await discoverLocalServices({ checkRouter: false, checkOllama: false, checkClis: true });
    assert.ok(Array.isArray(discovered.clis) && discovered.clis.length === 3);
    assert.ok(discovered.clis.some(c => c.name === 'Node.js' && c.available === true));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P00 security & isolation: containment, sensitive paths, approval revalidation, single-use nonce, session isolation', async () => {
  const outer = await mkdtemp(join(tmpdir(), 'kutter-p00-iso-'));
  const wsA = join(outer, 'ws-a');
  const wsB = join(outer, 'ws-b');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(join(outer, 'outside.txt'), 'OUTSIDE-SECRET', 'utf8');
  await writeFile(join(wsA, '.env'), 'API_KEY=secret', 'utf8');
  await mkdir(join(wsA, '.git'), { recursive: true });
  await writeFile(join(wsA, '.git', 'config'), '[core]', 'utf8');
  await writeFile(join(wsA, 'private.pem'), '-----BEGIN PRIVATE KEY-----', 'utf8');
  await mkdir(join(wsA, 'node_modules'), { recursive: true });
  await writeFile(join(wsA, 'node_modules', 'dep.js'), 'module.exports={}', 'utf8');
  await writeFile(join(wsA, 'ok.txt'), 'WS-A-OK', 'utf8');
  await writeFile(join(wsB, 'ok.txt'), 'WS-B-OK', 'utf8');

  const policyA = new ToolPolicy(wsA);
  try {
    // Path traversal & sensitive paths denied
    await assert.rejects(() => policyA.prepare('read_file', { path: '../outside.txt' }, { mode: 'execute', permission: 'auto' }), /Out of workspace/);
    await assert.rejects(() => policyA.prepare('read_file', { path: '.env' }, { mode: 'execute', permission: 'auto' }), /Sensitive path forbidden/);
    await assert.rejects(() => policyA.prepare('read_file', { path: '.git/config' }, { mode: 'execute', permission: 'auto' }), /Sensitive path forbidden/);
    await assert.rejects(() => policyA.prepare('read_file', { path: 'private.pem' }, { mode: 'execute', permission: 'auto' }), /Sensitive path forbidden/);
    await assert.rejects(() => policyA.prepare('read_file', { path: 'node_modules/dep.js' }, { mode: 'execute', permission: 'auto' }), /Sensitive path forbidden/);
    await assert.rejects(() => policyA.prepare('read_file', { path: 'bad\0path.txt' }, { mode: 'execute', permission: 'auto' }), /Invalid file path/);

    // Symlink escape denied when host allows symlink creation
    const linkPath = join(wsA, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      await symlink(join(outer, 'outside.txt'), linkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may return EPERM
    }
    if (symlinkCreated) {
      await assert.rejects(
        () => policyA.prepare('read_file', { path: 'escape-link.txt' }, { mode: 'execute', permission: 'auto' }),
        /escapes workspace/
      );
    }

    // Revalidation on policy change: pending approval created in execute+ask is denied after switch to plan+ask or plan+auto
    const pending1 = await policyA.prepare('write_file', { path: 'reval-ro.txt', content: 'no' }, { mode: 'execute', permission: 'ask' });
    assert.equal(pending1.status, 'approval_required');
    const deniedRo = await policyA.confirm(pending1.id, true, { mode: 'plan', permission: 'ask' });
    assert.equal(deniedRo.status, 'denied');
    assert.equal(existsSync(join(wsA, 'reval-ro.txt')), false);

    // Single-use nonce: replaying consumed approval throws Approval expired
    await assert.rejects(() => policyA.confirm(pending1.id, true, { mode: 'execute', permission: 'ask' }), /Approval expired/);

    const pending2 = await policyA.prepare('write_file', { path: 'reval-plan.txt', content: 'no' }, { mode: 'execute', permission: 'ask' });
    assert.equal(pending2.status, 'approval_required');
    const deniedPlan = await policyA.confirm(pending2.id, true, { mode: 'plan', permission: 'auto' });
    assert.equal(deniedPlan.status, 'denied');
    assert.equal(existsSync(join(wsA, 'reval-plan.txt')), false);

    // Foundation policy helper remains separate from engine.mjs (fail-closed composition verified)
    assert.equal(inheritedDecision('deny', 'allow'), 'deny');
    assert.equal(inheritedDecision('ask', 'allow'), 'ask');
    assert.equal(inheritedDecision('allow', 'allow'), 'allow');

    // SessionStore persistence, cross-session isolation and legacy migration
    const dbFile = join(outer, 'sessions.sqlite');
    let store = new SessionStore(dbFile);
    const sA = store.create(wsA);
    const sB = store.create(wsB);
    store.setExecution(sA.id, { mode: 'execute', permission: 'auto' });
    store.setExecution(sB.id, { mode: 'plan', permission: 'ask' });
    store.add(sA.id, 'user', 'msg in A');
    store.close();

    store = new SessionStore(dbFile);
    assert.deepEqual(store.execution(sA.id), { mode: 'execute', permission: 'auto' });
    assert.deepEqual(store.execution(sB.id), { mode: 'plan', permission: 'ask' });
    assert.equal(store.messages(sA.id).length, 1);
    assert.equal(store.messages(sB.id).length, 0);
    store.close();
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});
