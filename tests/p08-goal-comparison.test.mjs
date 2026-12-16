import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  GoalStore,
  parseSlashCommand,
  captureWorkspaceSnapshot,
  compareSnapshots,
  verifyAcceptanceCriteria
} from '../packages/gateway/src/engine.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const loopbackOrigin = port => ['http', '://', '127.0.0.1:', String(port)].join('');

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
      }, 25000);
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

function startScriptedNoni(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/p08-agent',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: true, streaming: true, streamUsage: true, contextWindow: 128000 }
            }
          ]
        })
      );
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      return await handler({ body, req, res, index: requests.length - 1 });
    }
    res.writeHead(404).end();
  });
  return {
    requests,
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return loopbackOrigin(server.address().port);
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

test('P08-1: Slash command parser, GoalStore SQLite persistence across reload, pause/resume/edit/clear, and fail-closed crash recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p08-store-'));
  const ws = join(root, 'workspace');
  const dbPath = join(root, 'goals-v08.sqlite');
  await mkdir(ws, { recursive: true });

  try {
    // 1. Verify all required slash commands parse deterministically
    const pCreate = parseSlashCommand('/goal Corrigir calculo --file src/calc.mjs --contains FIXED --test --max-attempts 2');
    assert.equal(pCreate.command, 'goal');
    assert.equal(pCreate.subcommand, 'create');
    assert.equal(pCreate.objective, 'Corrigir calculo');
    assert.equal(pCreate.budgets.maxAttempts, 2);
    assert.equal(pCreate.criteria.length, 3);
    assert.deepEqual(
      pCreate.criteria.map(c => c.kind),
      ['file_exists', 'file_contains', 'test_pass']
    );

    assert.equal(parseSlashCommand('/goal status').subcommand, 'status');
    assert.equal(parseSlashCommand('/goal').subcommand, 'status');
    assert.equal(parseSlashCommand('/goal pause aguardando revisao').subcommand, 'pause');
    assert.equal(parseSlashCommand('/goal resume --verified').verifiedStopped, true);
    assert.equal(parseSlashCommand('/goal clear').subcommand, 'clear');
    assert.equal(parseSlashCommand('/goal edit Novo objetivo --max-attempts 4').subcommand, 'edit');
    assert.equal(parseSlashCommand('/plan mapear arquitetura').command, 'plan');
    assert.equal(parseSlashCommand('/review auditar diff').command, 'review');
    assert.equal(parseSlashCommand('/status').command, 'status');
    assert.equal(parseSlashCommand('/mcp').command, 'mcp');
    assert.equal(parseSlashCommand('/skills').command, 'skills');
    assert.equal(parseSlashCommand('/compact manter foco no bug').command, 'compact');
    assert.equal(parseSlashCommand('mensagem normal sem barra'), null);

    // 2. GoalStore persistence, pause, edit, resume and reload
    let store = new GoalStore(dbPath);
    const created = store.create({
      sessionId: 'sess-1',
      workspace: ws,
      objective: 'Atualizar modulo calc',
      acceptanceCriteria: [{ kind: 'file_contains', path: 'calc.mjs', pattern: 'FIXED' }],
      budgets: { maxAttempts: 3, maxStepsPerAttempt: 4 }
    });
    assert.equal(created.status, 'active');
    assert.equal(created.attempts, 0);

    const paused = store.pause(created.id, 'Pausa manual');
    assert.equal(paused.status, 'paused');

    const edited = store.edit(created.id, { objective: 'Atualizar modulo calc v2', budgets: { maxAttempts: 4 } });
    assert.equal(edited.objective, 'Atualizar modulo calc v2');
    assert.equal(edited.budgets.maxAttempts, 4);

    const resumed = store.resume(created.id);
    assert.equal(resumed.status, 'active');

    // Simulate an in-flight crash while executing
    store.updateProgress(created.id, { status: 'executing', attempts: 1 });
    store.close();

    // 3. Reopen after crash: goal MUST be marked interrupted, never auto-running, and require verifiedStopped=true
    store = new GoalStore(dbPath);
    const reloaded = store.get(created.id);
    assert.equal(reloaded.status, 'interrupted');
    assert.equal(reloaded.objective, 'Atualizar modulo calc v2');
    assert.equal(reloaded.attempts, 1);
    assert.ok(reloaded.blockers.some(b => b.code === 'interrupted_by_restart'));

    assert.throws(() => store.resume(created.id, { verifiedStopped: false }), /verifiedStopped=true/);
    assert.throws(() => store.reconcile(created.id, { verifiedStopped: false, action: 'resume' }), /verifiedStopped=true/);

    const reconciled = store.reconcile(created.id, { verifiedStopped: true, action: 'resume' });
    assert.equal(reconciled.status, 'active');

    const cleared = store.clear(created.id, 'Encerrado');
    assert.equal(cleared.status, 'cleared');
    assert.equal(store.activeForSession('sess-1'), null);
    assert.ok(store.events(created.id).length >= 6);
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P08-2: Real before/after comparison (SHA-256, diff, exit codes, screenshots, metrics) and objective verification rejecting model text-only claims', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p08-compare-'));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'app.mjs'), 'export const version = 1;\n', 'utf8');

  try {
    const before = await captureWorkspaceSnapshot(root);
    assert.equal(before.fileCount, 1);
    const beforeHash = before.files['src/app.mjs'].sha256;

    // Without real changes or tool evidence, criteria MUST fail even if model says "concluído"
    const emptyCmp = compareSnapshots(before, before, { toolExecutions: [], durationMs: 25 });
    const fakeCheck = await verifyAcceptanceCriteria({
      workspace: root,
      criteria: [
        { id: 'c1', kind: 'file_hash_changed', path: 'src/app.mjs', description: 'Alterar src/app.mjs' },
        { id: 'c2', kind: 'test_pass', description: 'Testes passando' },
        { id: 'c3', kind: 'custom_evidence', description: 'Evidência real' }
      ],
      beforeSnap: before,
      afterSnap: before,
      comparison: emptyCmp,
      toolExecutions: []
    });
    assert.equal(fakeCheck.allPassed, false);
    assert.equal(fakeCheck.verifiedCount, 0);

    // Apply real edit + new file + real exit 0 and screenshot SHA-256 evidence
    await writeFile(join(root, 'src', 'app.mjs'), 'export const version = 2;\nexport const ok = true;\n', 'utf8');
    await writeFile(join(root, 'src', 'notes.txt'), 'READY\n', 'utf8');
    const after = await captureWorkspaceSnapshot(root);
    const fakeShotHash = sha256('real-png-bytes');
    const realToolExecs = [
      { callId: 'c_test', toolName: 'run_test', status: 'completed', data: { code: 0 }, artifactRefs: [{ kind: 'process_log', code: 0 }] },
      { callId: 'c_shot', toolName: 'screenshot', status: 'completed', data: { sha256: fakeShotHash }, artifactRefs: [{ kind: 'screenshot', artifactId: 'shot-1', sha256: fakeShotHash, bytes: 1024 }] }
    ];
    const cmp = compareSnapshots(before, after, { toolExecutions: realToolExecs, durationMs: 120 });

    assert.deepEqual(cmp.filesModified, ['src/app.mjs']);
    assert.deepEqual(cmp.filesAdded, ['src/notes.txt']);
    assert.equal(cmp.hashesBefore['src/app.mjs'], beforeHash);
    assert.notEqual(cmp.hashesAfter['src/app.mjs'], beforeHash);
    assert.ok(cmp.diffs.some(d => d.path === 'src/app.mjs' && d.diff.includes('+export const version = 2;')));
    assert.equal(cmp.metrics.passedCommands, 1);
    assert.equal(cmp.metrics.screenshotsCount, 1);

    const realCheck = await verifyAcceptanceCriteria({
      workspace: root,
      criteria: [
        { id: 'c1', kind: 'file_hash_changed', path: 'src/app.mjs', description: 'Hash alterado' },
        { id: 'c2', kind: 'file_contains', path: 'src/app.mjs', pattern: 'version = 2', description: 'Versão 2' },
        { id: 'c3', kind: 'file_diff_nonempty', path: 'src/app.mjs', description: 'Diff real' },
        { id: 'c4', kind: 'test_pass', description: 'Exit 0' },
        { id: 'c5', kind: 'screenshot_captured', description: 'Screenshot SHA-256' },
        { id: 'c6', kind: 'metric_threshold', metric: 'totalChangedFiles', op: '>=', threshold: 2, description: 'Pelo menos 2 arquivos' }
      ],
      beforeSnap: before,
      afterSnap: after,
      comparison: cmp,
      toolExecutions: realToolExecs
    });
    assert.equal(realCheck.allPassed, true);
    assert.equal(realCheck.verifiedCount, 6);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P08-3: Gateway E2E — /goal cycle (plan->exec->verify->continue), fake-completion rejection & budget stop, policy enforcement without elevation, /compact preservation, reload & slash commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p08-e2e-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(workspace, '.agents', 'skills', 'demo-skill'), { recursive: true });
  await writeFile(join(workspace, 'src', 'bug.mjs'), 'export const value = "BROKEN";\n', 'utf8');
  await writeFile(
    join(workspace, 'package.json'),
    JSON.stringify({
      name: 'p08-fixture',
      scripts: {
        test: 'node -e "const fs=require(\'fs\'); const t=fs.readFileSync(\'src/bug.mjs\',\'utf8\'); if(!t.includes(\'FIXED\')){console.error(\'STILL_BROKEN\');process.exit(1);} console.log(\'TEST_PASSED\');"'
      }
    }),
    'utf8'
  );
  await writeFile(
    join(workspace, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for /skills command\n---\nDemo body\n',
    'utf8'
  );

  let scenario = 'fake_claim';
  let multiAttemptStage = 0;

  const noni = startScriptedNoni(async ({ body, res }) => {
    const lastUser = [...body.messages].reverse().find(m => m.role === 'user');
    const lastUserIdx = body.messages.lastIndexOf(lastUser);
    const toolMsgs = body.messages.slice(lastUserIdx + 1).filter(m => m.role === 'tool');

    const respond = (content, toolCalls = null) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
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
          ],
          usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 }
        })
      );
    };

    if (scenario === 'fake_claim') {
      // Model falsely claims completion without calling any tools or modifying disk
      return respond('Pronto! Já corrigi tudo e os testes passaram com sucesso!');
    }

    if (scenario === 'real_two_attempt_fix') {
      if (toolMsgs.length === 0) {
        multiAttemptStage++;
        if (multiAttemptStage === 1) {
          // Attempt 1 applies an incomplete edit; objective verification fails and the loop continues.
          return respond(null, [
            { id: 'c_e1', name: 'edit_file', args: { path: 'src/bug.mjs', oldText: 'BROKEN', newText: 'PARTIAL' } }
          ]);
        }
        // Attempt 2 completes the edit; objective verification succeeds without unisolated execution.
        return respond(null, [
          { id: 'c_e2', name: 'edit_file', args: { path: 'src/bug.mjs', oldText: 'PARTIAL', newText: 'FIXED' } }
        ]);
      }
      return respond(`Tentativa ${multiAttemptStage} concluída com ferramentas reais.`);
    }

    if (scenario === 'auto_exec_requires_approval') {
      if (toolMsgs.length === 0) return respond(null, [{ id: 'c_goal_unisolated_test', name: 'run_test', args: {} }]);
      return respond('Teste autorizado pelo operador.');
    }

    if (scenario === 'plan_mode_readonly') {
      if (toolMsgs.length === 0) {
        return respond(null, [{ id: 'c_plan_read', name: 'read_file', args: { path: 'src/bug.mjs' } }]);
      }
      return respond('Plano investigado sem alterar arquivos.');
    }

    if (scenario === 'ask_requires_approval') {
      if (toolMsgs.length === 0) {
        return respond(null, [
          { id: 'c_ask_edit', name: 'edit_file', args: { path: 'src/bug.mjs', oldText: 'FIXED', newText: 'V2' } }
        ]);
      }
      return respond('done');
    }

    return respond('ok');
  });

  const noniUrl = await noni.start();
  let gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'auto' });

    // 1. Model claiming fake completion MUST NOT mark goal completed; budget stops honestly
    scenario = 'fake_claim';
    const fakeRes = await gw.rpc('commands.execute', {
      sessionId: session.id,
      model: 'fixture/p08-agent',
      text: '/goal Corrigir src/bug.mjs --file src/bug.mjs --contains FIXED --test --max-attempts 2'
    });
    assert.equal(fakeRes.handled, true);
    assert.equal(fakeRes.goal.status, 'budget_exhausted');
    assert.equal(fakeRes.goal.attempts, 2);
    assert.equal(fakeRes.goal.acceptanceCriteria.every(c => c.verified), false);
    assert.ok(fakeRes.goal.blockers.some(b => b.code === 'budget_attempts_exceeded'));
    assert.ok((await readFile(join(workspace, 'src', 'bug.mjs'), 'utf8')).includes('BROKEN'));

    // execute+edits must stop at an approval boundary before running a test.
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'edits' });
    scenario = 'auto_exec_requires_approval';
    const editsExecGoal = await gw.rpc('commands.execute', {
      sessionId: session.id,
      model: 'fixture/p08-agent',
      text: '/goal Run the test --test --max-attempts 1'
    });
    assert.equal(editsExecGoal.goal.status, 'waiting_approval');
    assert.equal(editsExecGoal.cycle.lastAttemptOutcome.stopReason, 'approval_required');
    assert.equal(editsExecGoal.cycle.lastAttemptOutcome.pendingApprovals.length, 1);

    // 2. Plan mode: /goal NEVER auto-elevates from plan to execute; blocks honestly when criteria require mutation
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'auto' });
    scenario = 'plan_mode_readonly';
    const planGoal = await gw.rpc('commands.execute', {
      sessionId: session.id,
      model: 'fixture/p08-agent',
      text: '/goal Corrigir bug em modo plan --file src/bug.mjs --contains FIXED --test --max-attempts 3'
    });
    assert.equal(planGoal.goal.status, 'blocked');
    assert.equal(planGoal.goal.attempts, 1);
    assert.ok(planGoal.goal.blockers.some(b => b.code === 'mode_plan_forbids_mutation'));
    const execAfterPlanGoal = await gw.rpc('sessions.execution', { sessionId: session.id });
    assert.equal(execAfterPlanGoal.mode, 'plan', '/goal must NEVER elevate mode from plan to execute');
    // Verify zero external schedules were created by /goal
    const scheds = await gw.rpc('integrations.schedule', { sessionId: session.id, action: 'list' });
    assert.equal(scheds.items.length, 0, '/goal must NEVER create external schedules');

    // 3. Real two-attempt Plan->Execute->Verify->Continue cycle in execute+edits.
    // The earlier run_test-on-auto expectation was invalid without an isolated runner.
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'edits' });
    scenario = 'real_two_attempt_fix';
    multiAttemptStage = 0;
    const realGoal = await gw.rpc('commands.execute', {
      sessionId: session.id,
      model: 'fixture/p08-agent',
      text: '/goal Corrigir src/bug.mjs para FIXED --file src/bug.mjs --contains FIXED --changed src/bug.mjs --max-attempts 3'
    });
    assert.equal(realGoal.goal.status, 'completed');
    assert.equal(realGoal.goal.attempts, 2);
    assert.equal(realGoal.goal.acceptanceCriteria.every(c => c.verified), true);
    assert.deepEqual(realGoal.goal.comparison.filesModified, ['src/bug.mjs']);
    assert.ok(realGoal.goal.comparison.diffs.some(d => d.path === 'src/bug.mjs' && d.diff.includes('+export const value = "FIXED";')));
    assert.equal(realGoal.goal.comparison.exitCodes.length, 0, 'No command ran in the two-edit continuation test');
    assert.equal(realGoal.goal.evidence.length, 2, 'Both objective-verification attempts must retain evidence');
    assert.ok((await readFile(join(workspace, 'src', 'bug.mjs'), 'utf8')).includes('FIXED'));

    // 4. Ask mode: /goal stops at waiting_approval without elevating permission
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'ask' });
    scenario = 'ask_requires_approval';
    const askGoal = await gw.rpc('commands.execute', {
      sessionId: session.id,
      model: 'fixture/p08-agent',
      text: '/goal Atualizar para V2 --file src/bug.mjs --contains V2 --max-attempts 2'
    });
    assert.equal(askGoal.goal.status, 'waiting_approval');
    assert.equal(askGoal.cycle.lastAttemptOutcome.pendingApprovals.length, 1);

    // 5. /goal pause, /goal edit, /goal status, /compact (preserves goal + full DB history!), /plan, /review, /status, /mcp, /skills
    const pausedRes = await gw.rpc('commands.execute', { sessionId: session.id, text: '/goal pause esperando aprovacao', run: false });
    assert.equal(pausedRes.goal.status, 'paused');

    const editedRes = await gw.rpc('commands.execute', { sessionId: session.id, text: '/goal edit Objetivo editado persistente', run: false });
    assert.equal(editedRes.goal.objective, 'Objetivo editado persistente');

    const statusGoalRes = await gw.rpc('commands.execute', { sessionId: session.id, text: '/goal status', run: false });
    assert.ok(statusGoalRes.reply.content.includes('Objetivo editado persistente'));

    const msgsBeforeCompact = await gw.rpc('sessions.messages', { sessionId: session.id });
    assert.ok(msgsBeforeCompact.length >= 6);

    const compactRes = await gw.rpc('commands.execute', { sessionId: session.id, text: '/compact foco no objetivo', run: false });
    assert.equal(compactRes.command, 'compact');
    assert.ok(compactRes.compaction.compactedCount > 0);
    assert.equal(compactRes.goal.objective, 'Objetivo editado persistente');

    // Original messages are preserved in SQLite, while inspector.context includes protected active-goal + compaction-summary
    const msgsAfterCompact = await gw.rpc('sessions.messages', { sessionId: session.id });
    assert.ok(msgsAfterCompact.length >= msgsBeforeCompact.length, 'Compaction must be non-destructive in SQLite');
    const ctxAfterCompact = await gw.rpc('inspector.context', { sessionId: session.id, draft: 'continuar' });
    assert.ok(ctxAfterCompact.components.some(c => c.id === 'active-goal' && c.content.includes('Objetivo editado persistente')));
    assert.ok(ctxAfterCompact.components.some(c => c.id === 'compaction-summary'));

    const planCmd = await gw.rpc('commands.execute', { sessionId: session.id, text: '/plan', run: false });
    assert.equal(planCmd.executionState.mode, 'plan');
    const reviewCmd = await gw.rpc('commands.execute', { sessionId: session.id, text: '/review', run: false });
    assert.equal(reviewCmd.executionState.mode, 'plan');
    const statusCmd = await gw.rpc('commands.execute', { sessionId: session.id, text: '/status', run: false });
    assert.ok(statusCmd.reply.content.includes('Objetivo editado persistente'));
    const mcpCmd = await gw.rpc('commands.execute', { sessionId: session.id, text: '/mcp', run: false });
    assert.equal(mcpCmd.command, 'mcp');
    const skillsCmd = await gw.rpc('commands.execute', { sessionId: session.id, text: '/skills', run: false });
    assert.ok(skillsCmd.skills.some(s => s.name === 'demo-skill'));

    // 6. Reload persistence: close gateway and reopen; goal & compaction survive reload
    await gw.close();
    gw = startGateway(dataDir, workspace, noniUrl);
    const reloadedGoal = await gw.rpc('goals.get', { sessionId: session.id });
    assert.equal(reloadedGoal.objective, 'Objetivo editado persistente');
    assert.equal(reloadedGoal.status, 'paused');

    const ctxAfterReload = await gw.rpc('inspector.context', { sessionId: session.id, draft: 'apos reload' });
    assert.ok(ctxAfterReload.components.some(c => c.id === 'active-goal' && c.content.includes('Objetivo editado persistente')));
    assert.ok(ctxAfterReload.components.some(c => c.id === 'compaction-summary'));

    // Verify Inspector recorded real goal events
    const trace = await gw.rpc('inspector.events', { sessionId: session.id, limit: 150 });
    assert.ok(trace.some(e => e.stage === 'goal'));
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P08-4: web-local HTTP RPC + UI composer parity for slash commands, /goal and /compact', async () => {
  const mainTsx = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
  const inspectorTsx = await readFile(resolve('apps/desktop/src/inspector-v04.tsx'), 'utf8');
  assert.ok(mainTsx.includes('commands.execute'), 'Composer must dispatch slash commands via commands.execute');
  assert.ok(mainTsx.includes('goals.get'), 'UI must restore active goal on session load/reload');
  assert.ok(mainTsx.includes('v07-goal-bar'), 'UI must render compact persistent goal bar');
  assert.ok(inspectorTsx.includes("goal: 'Objetivo (/goal)'"), 'Inspector must label goal stage');

  const root = await mkdtemp(join(tmpdir(), 'kutter-p08-web-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  const noni = startScriptedNoni(async ({ body, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });
  const noniUrl = await noni.start();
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

    const created = await webRpc('sessions.create', { workspace });
    assert.equal(created.status, 200);
    const sid = created.body.result.id;

    const goalCmd = await webRpc('commands.execute', {
      sessionId: sid,
      text: '/goal Validar integracao web-local --file README.md',
      run: false
    });
    assert.equal(goalCmd.status, 200);
    assert.equal(goalCmd.body.result.handled, true);
    assert.equal(goalCmd.body.result.goal.objective, 'Validar integracao web-local');

    const fetched = await webRpc('goals.get', { sessionId: sid });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.result.id, goalCmd.body.result.goal.id);

    const statusCmd = await webRpc('commands.execute', { sessionId: sid, text: '/status', run: false });
    assert.equal(statusCmd.status, 200);
    assert.ok(statusCmd.body.result.reply.content.includes('Validar integracao web-local'));

    const cleared = await webRpc('commands.execute', { sessionId: sid, text: '/goal clear', run: false });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.result.goal.status, 'cleared');
  } finally {
    if (web.exitCode === null) {
      web.kill();
      await new Promise(ok => {
        web.once('exit', ok);
        setTimeout(ok, 4000).unref();
      });
    }
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
