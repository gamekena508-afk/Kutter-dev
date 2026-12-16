import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  MAX_SUBAGENT_DEPTH,
  POLICY_ERROR_CODES,
  resolveSubagentPolicy,
  withResourceLock,
  runSubagent,
  NoniClient,
  ToolPolicy,
  createDefaultToolRegistry
} from '../packages/gateway/src/engine.mjs';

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
              id: 'fixture/agent-primary',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: true, streaming: true, streamUsage: true, contextWindow: 128000 }
            },
            {
              id: 'fixture/reviewer-tools',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: false, streaming: true, streamUsage: true, contextWindow: 128000 }
            },
            {
              id: 'fixture/no-tools-model',
              owned_by: 'fixture',
              capabilities: { tools: false, vision: false, streaming: true, contextWindow: 64000 }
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

test('P09-1: Subagent policy ceiling, recursion guard, reader-writer resource locks, and refusal of models without tool support', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p09-unit-'));
  await mkdir(join(root, 'a'), { recursive: true });
  await mkdir(join(root, 'b'), { recursive: true });

  try {
    // 1. Investigator & reviewer are ALWAYS read-only regardless of parent Full permission
    const inv = resolveSubagentPolicy({ parentExecution: { mode: 'orchestrate', permission: 'auto' }, role: 'investigator' });
    assert.equal(inv.allowed, true);
    assert.equal(inv.readOnly, true);
    assert.equal(inv.execution.mode, 'plan');

    const rev = resolveSubagentPolicy({ parentExecution: { mode: 'orchestrate', permission: 'auto' }, role: 'reviewer' });
    assert.equal(rev.allowed, true);
    assert.equal(rev.readOnly, true);
    assert.equal(rev.execution.mode, 'plan');

    // 2. Executor NEVER escalates above parent permission or parent read-only mode
    const execInPlan = resolveSubagentPolicy({ parentExecution: { mode: 'plan', permission: 'auto' }, role: 'executor' });
    assert.equal(execInPlan.allowed, false);
    assert.equal(execInPlan.reasonCode, POLICY_ERROR_CODES.POLICY_DENIED);

    const execCappedAsk = resolveSubagentPolicy({
      parentExecution: { mode: 'orchestrate', permission: 'ask' },
      role: 'executor',
      requestedPermission: 'auto',
      profile: { permission: 'auto', tools: ['read_file', 'edit_file'] }
    });
    assert.equal(execCappedAsk.allowed, true);
    assert.equal(execCappedAsk.execution.permission, 'ask', 'Child executor cannot escalate from parent ask to auto');
    assert.deepEqual([...execCappedAsk.allowedTools].sort(), ['edit_file', 'read_file']);

    const execCappedProfile = resolveSubagentPolicy({
      parentExecution: { mode: 'orchestrate', permission: 'auto' },
      role: 'executor',
      requestedPermission: 'auto',
      profile: { permission: 'edits' }
    });
    assert.equal(execCappedProfile.allowed, true);
    assert.equal(execCappedProfile.execution.permission, 'edits', 'Profile ceiling must restrict child from auto to edits');

    // 3. Recursion depth limit blocks unbounded nesting
    const deepDenied = resolveSubagentPolicy({
      parentExecution: { mode: 'orchestrate', permission: 'auto' },
      role: 'investigator',
      depth: MAX_SUBAGENT_DEPTH
    });
    assert.equal(deepDenied.allowed, false);
    assert.match(deepDenied.reason, /recursion depth/);

    // 4. Reader-writer resource locks: parallel reads overlap concurrently; overlapping writes serialize; disjoint writes overlap
    let activeReads = 0;
    let maxReads = 0;
    await Promise.all([
      withResourceLock(root, '.', 'read', async () => {
        activeReads++;
        maxReads = Math.max(maxReads, activeReads);
        await new Promise(r => setTimeout(r, 80));
        activeReads--;
      }),
      withResourceLock(root, '.', 'read', async () => {
        activeReads++;
        maxReads = Math.max(maxReads, activeReads);
        await new Promise(r => setTimeout(r, 80));
        activeReads--;
      })
    ]);
    assert.equal(maxReads, 2, 'Read-only subagents must run concurrently on overlapping workspace');

    let activeSameWrites = 0;
    let maxSameWrites = 0;
    await Promise.all([
      withResourceLock(root, 'a', 'write', async () => {
        activeSameWrites++;
        maxSameWrites = Math.max(maxSameWrites, activeSameWrites);
        await new Promise(r => setTimeout(r, 60));
        activeSameWrites--;
      }),
      withResourceLock(root, 'a/sub.txt', 'write', async () => {
        activeSameWrites++;
        maxSameWrites = Math.max(maxSameWrites, activeSameWrites);
        await new Promise(r => setTimeout(r, 60));
        activeSameWrites--;
      })
    ]);
    assert.equal(maxSameWrites, 1, 'Overlapping write subagents must serialize exclusively');

    let activeDisjointWrites = 0;
    let maxDisjointWrites = 0;
    await Promise.all([
      withResourceLock(root, 'a', 'write', async () => {
        activeDisjointWrites++;
        maxDisjointWrites = Math.max(maxDisjointWrites, activeDisjointWrites);
        await new Promise(r => setTimeout(r, 80));
        activeDisjointWrites--;
      }),
      withResourceLock(root, 'b', 'write', async () => {
        activeDisjointWrites++;
        maxDisjointWrites = Math.max(maxDisjointWrites, activeDisjointWrites);
        await new Promise(r => setTimeout(r, 80));
        activeDisjointWrites--;
      })
    ]);
    assert.equal(maxDisjointWrites, 2, 'Disjoint write resources may execute concurrently');

    // 5. Model without tool support MUST NOT execute as a subagent
    const noni = startScriptedNoni(async ({ res }) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'fixture/no-tools-model', choices: [{ message: { role: 'assistant', content: 'should not run' }, finish_reason: 'stop' }] }));
    });
    const noniUrl = await noni.start();
    try {
      const gwClient = new NoniClient(noniUrl);
      const tp = new ToolPolicy(root);
      const reg = createDefaultToolRegistry(tp);
      const refused = await runSubagent({
        gateway: gwClient,
        baseRegistry: reg,
        toolPolicy: tp,
        workspace: root,
        parentExecution: { mode: 'orchestrate', permission: 'auto' },
        role: 'investigator',
        model: 'fixture/no-tools-model',
        task: 'Read files'
      });
      assert.equal(refused.status, POLICY_ERROR_CODES.PROVIDER_UNSUPPORTED);
      assert.equal(noni.requests.length, 0, 'Model with tools:false must never even be invoked by runSubagent');
    } finally {
      await noni.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P09-2: AgentStudio DAG E2E — parallel read-only investigators, dependent authorized executor with real edit+test evidence, and read-only tool-using independent reviewer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p09-dag-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(join(workspace, 'src'), { recursive: true });

  const markerA = `ALPHA-${randomUUID().slice(0, 8)}`;
  const markerB = `BETA-${randomUUID().slice(0, 8)}`;
  await writeFile(join(workspace, 'src', 'a.txt'), `${markerA}\n`, 'utf8');
  await writeFile(join(workspace, 'src', 'b.txt'), `${markerB}\n`, 'utf8');
  await writeFile(join(workspace, 'src', 'target.mjs'), 'export const combined = "PENDING";\n', 'utf8');
  await writeFile(
    join(workspace, 'package.json'),
    JSON.stringify({
      name: 'p09-dag-fixture',
      scripts: {
        test: `node -e "const fs=require('fs'); const t=fs.readFileSync('src/target.mjs','utf8'); if(!t.includes('${markerA}:${markerB}')) process.exit(1); console.log('DAG_TEST_OK');"`
      }
    }),
    'utf8'
  );

  let activeInvCalls = 0;
  let maxParallelInvCalls = 0;
  const reviewerObservedTools = [];

  const noni = startScriptedNoni(async ({ body, res }) => {
    const userMsg = body.messages.find(m => m.role === 'user')?.content || '';
    const toolMsgs = body.messages.filter(m => m.role === 'tool');
    const toolNames = Array.isArray(body.tools) ? body.tools.map(t => t.function?.name || t.name) : [];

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
          ]
        })
      );
    };

    // Independent read-only reviewer (fixture/reviewer-tools) uses read_file to inspect evidence!
    if (body.model === 'fixture/reviewer-tools') {
      reviewerObservedTools.push(toolNames);
      if (toolMsgs.length === 0) {
        return respond(null, [{ id: `rev_${randomUUID().slice(0, 6)}`, name: 'read_file', args: { path: 'src/target.mjs' } }]);
      }
      const env = JSON.parse(toolMsgs.at(-1).content);
      assert.equal(env.status, 'completed');
      return respond(JSON.stringify({ accepted: true, reason: `Verified on disk (${String(env.data).trim()})` }));
    }

    // Parallel Investigator A
    if (userMsg.includes('INVESTIGATE_A')) {
      if (toolMsgs.length === 0) {
        activeInvCalls++;
        maxParallelInvCalls = Math.max(maxParallelInvCalls, activeInvCalls);
        await new Promise(r => setTimeout(r, 120));
        activeInvCalls--;
        return respond(null, [{ id: 'c_inv_a', name: 'read_file', args: { path: 'src/a.txt' } }]);
      }
      const val = JSON.parse(toolMsgs[0].content).data.trim();
      return respond(`FOUND_A=${val}`);
    }

    // Parallel Investigator B
    if (userMsg.includes('INVESTIGATE_B')) {
      if (toolMsgs.length === 0) {
        activeInvCalls++;
        maxParallelInvCalls = Math.max(maxParallelInvCalls, activeInvCalls);
        await new Promise(r => setTimeout(r, 120));
        activeInvCalls--;
        return respond(null, [{ id: 'c_inv_b', name: 'read_file', args: { path: 'src/b.txt' } }]);
      }
      const val = JSON.parse(toolMsgs[0].content).data.trim();
      return respond(`FOUND_B=${val}`);
    }

    // Dependent Executor C (uses findings from A & B to edit src/target.mjs and run_test)
    if (userMsg.includes('EXECUTE_MERGE')) {
      assert.ok(userMsg.includes(markerA) && userMsg.includes(markerB), 'Executor must receive accepted dependency answers');
      if (toolMsgs.length === 0) {
        return respond(null, [
          {
            id: 'c_exec_edit',
            name: 'edit_file',
            args: { path: 'src/target.mjs', oldText: 'PENDING', newText: `${markerA}:${markerB}` }
          },
          { id: 'c_exec_test', name: 'run_test', args: {} }
        ]);
      }
      return respond(`Merged ${markerA}:${markerB} and verified with run_test.`);
    }

    return respond('ok');
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });

    // 1. Refuse mission creation when agent model does not support tools
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'auto' });
    const badModel = await gw.rpcRaw('agents.create', {
      sessionId: session.id,
      model: 'fixture/no-tools-model',
      critic: 'fixture/reviewer-tools',
      tasks: [{ task: 'Read files', role: 'investigator' }]
    });
    assert.equal(badModel.ok, false);
    assert.match(badModel.error, /provider_unsupported/);

    // 2. Refuse executor task when parent session is in read-only 'plan' mode
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'auto' });
    const badPlanExec = await gw.rpcRaw('agents.create', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      critic: 'fixture/reviewer-tools',
      tasks: [{ task: 'Mutate file', role: 'executor', resource: 'src/target.mjs' }]
    });
    assert.equal(badPlanExec.ok, false);
    assert.match(badPlanExec.error, /policy_denied/);

    // 3. Create and run real DAG under orchestrate + edits: 2 parallel investigators -> 1 dependent executor (auto edits, approves run_test)
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'edits' });
    const mission = await gw.rpc('agents.create', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      critic: 'fixture/reviewer-tools',
      tasks: [
        { task: 'INVESTIGATE_A: read src/a.txt', role: 'investigator', resource: '.' },
        { task: 'INVESTIGATE_B: read src/b.txt', role: 'investigator', resource: '.' },
        { task: 'EXECUTE_MERGE: update src/target.mjs and test', role: 'executor', resource: 'src/target.mjs', dependsOn: [0, 1] }
      ]
    });
    assert.equal(mission.jobs.length, 3);
    await gw.rpc('agents.start', { sessionId: session.id, id: mission.id });

    let finalMission;
    let executorApprovalConfirmed = false;
    for (let i = 0; i < 120; i++) {
      const listed = await gw.rpc('agents.list', { sessionId: session.id });
      finalMission = listed.missions.find(m => m.id === mission.id);
      const pending = finalMission?.jobs?.[2]?.pendingApprovals?.[0];
      if (pending?.approvalId && !executorApprovalConfirmed) {
        const approval = await gw.rpc('tools.confirm', { sessionId: session.id, id: pending.approvalId, approved: true });
        assert.equal(approval.status, 'completed', 'Explicitly approving an unisolated test must execute it once');
        executorApprovalConfirmed = true;
      }
      if (finalMission && !finalMission.running && finalMission.jobs.every(j => ['accepted', 'rejected', 'failed', 'cancelled'].includes(j.state))) {
        break;
      }
      await new Promise(r => setTimeout(r, 50));
    }

    assert.ok(finalMission, 'Mission must be listed');
    assert.ok(finalMission.jobs.every(j => j.state === 'accepted'), `Expected all 3 DAG jobs accepted, got ${JSON.stringify(finalMission.jobs.map(j => ({ state: j.state, res: j.result })))}`);
    assert.equal(executorApprovalConfirmed, true, 'AgentStudio must surface the run_test approval to the operator');
    assert.equal(maxParallelInvCalls, 2, 'Two read-only investigator jobs must run in parallel');

    // Verify disk mutation & real structured evidence (not text-only!)
    const targetContent = await readFile(join(workspace, 'src', 'target.mjs'), 'utf8');
    assert.ok(targetContent.includes(`${markerA}:${markerB}`));
    const execJob = finalMission.jobs[2];
    assert.equal(execJob.result.role, 'executor');
    assert.equal(execJob.result.evidence.completedToolsCount, 2);
    assert.deepEqual(execJob.result.evidence.comparison.filesModified, ['src/target.mjs']);
    assert.ok(execJob.result.evidence.comparison.exitCodes.some(e => e.toolName === 'run_test' && e.code === 0), JSON.stringify(execJob.result.evidence));

    // Verify independent reviewer received ONLY read-only tools (never write_file or run_test)
    assert.ok(reviewerObservedTools.length >= 3);
    for (const rTools of reviewerObservedTools) {
      assert.ok(rTools.includes('read_file'));
      assert.equal(rTools.includes('write_file'), false);
      assert.equal(rTools.includes('edit_file'), false);
      assert.equal(rTools.includes('run_test'), false);
    }
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P09-3: delegate_subagent in AgentLoop — orchestrate-only exposure, parent ceiling (ask->approval_required, edits->auto write + ask exec), and no recursive delegation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p09-delegate-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  const secretFact = `FACT-${randomUUID().slice(0, 8)}`;
  await writeFile(join(workspace, 'info.txt'), `${secretFact}\n`, 'utf8');
  await writeFile(join(workspace, 'code.txt'), 'OLD_VAL\n', 'utf8');

  const subagentToolCatalogs = [];

  const noni = startScriptedNoni(async ({ body, res }) => {
    const sys = body.messages.find(m => m.role === 'system')?.content || '';
    const lastUser = [...body.messages].reverse().find(m => m.role === 'user');
    const userText = String(lastUser?.content || '');
    const lastUserIdx = body.messages.lastIndexOf(lastUser);
    const toolMsgs = body.messages.slice(lastUserIdx + 1).filter(m => m.role === 'tool');
    const toolNames = Array.isArray(body.tools) ? body.tools.map(t => t.function?.name || t.name) : [];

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
          ]
        })
      );
    };

    // Subagent invocation (detected by Subagente header in isolated system prompt)
    if (sys.includes('Subagente ')) {
      subagentToolCatalogs.push({ sys: sys.slice(0, 80), toolNames });
      if (userText.includes('SUB_READ_INFO')) {
        if (toolMsgs.length === 0) {
          return respond(null, [{ id: 'c_sub_r', name: 'read_file', args: { path: 'info.txt' } }]);
        }
        return respond(`SUB_FACT=${JSON.parse(toolMsgs[0].content).data.trim()}`);
      }
      if (userText.includes('SUB_TRY_EDIT')) {
        if (toolMsgs.length === 0) {
          return respond(null, [
            { id: 'c_sub_w', name: 'edit_file', args: { path: 'code.txt', oldText: 'OLD_VAL', newText: 'NEW_VAL' } }
          ]);
        }
        return respond(`SUB_EDIT_DONE:${JSON.parse(toolMsgs[0].content).status}`);
      }
      if (userText.includes('SUB_TRY_SCRIPT')) {
        if (toolMsgs.length === 0) {
          return respond(null, [
            { id: 'c_sub_exec_unisolated', name: 'run_script', args: { path: 'script.mjs' } }
          ]);
        }
        return respond(`SUB_SCRIPT_RESULT=${JSON.parse(toolMsgs[0].content).status}`);
      }
      return respond('sub-ok');
    }

    // Main parent agent turns
    if (userText.includes('PARENT_DELEGATE_INVESTIGATOR')) {
      if (toolMsgs.length === 0) {
        return respond(null, [
          {
            id: 'c_del_inv',
            name: 'delegate_subagent',
            args: { role: 'investigator', task: 'SUB_READ_INFO read info.txt', resource: 'info.txt' }
          }
        ]);
      }
      const env = JSON.parse(toolMsgs[0].content);
      return respond(`PARENT_GOT:${env.data.answer}|TOOLS=${env.data.toolCallsCount}`);
    }

    if (userText.includes('PARENT_DELEGATE_OTHER_MODEL')) {
      if (toolMsgs.length === 0) {
        return respond(null, [{
          id: 'c_del_other_model', name: 'delegate_subagent',
          args: { role: 'investigator', task: 'SUB_READ_INFO inspect', resource: 'info.txt', model: 'fixture/other-route' }
        }]);
      }
      const env = JSON.parse(toolMsgs[0].content);
      return respond(`OTHER_MODEL_STATUS=${env.status}|CODE=${env.error?.code}`);
    }

    if (userText.includes('PARENT_DELEGATE_EXECUTOR') && !userText.includes('PARENT_DELEGATE_EXECUTOR_SCRIPT')) {
      if (toolMsgs.length === 0) {
        return respond(null, [
          {
            id: 'c_del_exec',
            name: 'delegate_subagent',
            args: { role: 'executor', task: 'SUB_TRY_EDIT edit code.txt', resource: 'code.txt', permission: 'auto' }
          }
        ]);
      }
      const env = JSON.parse(toolMsgs[0].content);
      return respond(
        `EXEC_STATUS=${env.data.status}|STOP=${env.data.stopReason}|PENDING=${env.data.pendingApprovals.length}|PERM=${env.data.execution.permission}`
      );
    }

    if (userText.includes('PARENT_DELEGATE_EXECUTOR_SCRIPT')) {
      if (toolMsgs.length === 0) {
        return respond(null, [
          {
            id: 'c_del_exec_script',
            name: 'delegate_subagent',
            args: { role: 'executor', task: 'SUB_TRY_SCRIPT execute script.mjs', resource: 'script.mjs', permission: 'auto' }
          }
        ]);
      }
      const env = JSON.parse(toolMsgs[0].content);
      return respond(
        `EXEC_STATUS=${env.data.status}|STOP=${env.data.stopReason}|PENDING=${env.data.pendingApprovals.length}|PERM=${env.data.execution.permission}`
      );
    }

    return respond(`TOOLS_EXPOSED:${toolNames.includes('delegate_subagent')}`);
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });

    // 1. delegate_subagent MUST NOT be exposed in plan or execute modes
    for (const mode of ['plan', 'execute']) {
      await gw.rpc('sessions.setExecution', { sessionId: session.id, mode, permission: 'auto' });
      const res = await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/agent-primary', text: `check ${mode}` });
      assert.equal(res.reply.content, 'TOOLS_EXPOSED:false', `delegate_subagent must be excluded in mode "${mode}"`);
    }

    // 2. In orchestrate + ask: delegate_subagent IS exposed; investigator reads real marker; subagent cannot recurse
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'ask' });
    const invRes = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      text: 'PARENT_DELEGATE_INVESTIGATOR'
    });
    assert.equal(invRes.reply.content, `PARENT_GOT:SUB_FACT=${secretFact}|TOOLS=1`);
    assert.equal(
      subagentToolCatalogs.at(-1).toolNames.includes('delegate_subagent'),
      false,
      'Subagent must NOT receive delegate_subagent (no unbounded recursion)'
    );

    // 3. In orchestrate + ask: executor requesting permission:'auto' is capped to 'ask' -> returns approval_required without editing disk!
    const execAskRes = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      text: 'PARENT_DELEGATE_EXECUTOR'
    });
    assert.equal(execAskRes.reply.content, 'EXEC_STATUS=blocked|STOP=approval_required|PENDING=1|PERM=ask');
    assert.equal((await readFile(join(workspace, 'code.txt'), 'utf8')).trim(), 'OLD_VAL', 'Disk must remain untouched before approval');

    // 4. In orchestrate + edits: executor inherits 'edits' -> edit_file succeeds automatically with real evidence
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'edits' });
    const execEditsRes = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      text: 'PARENT_DELEGATE_EXECUTOR'
    });
    assert.equal(execEditsRes.reply.content, 'EXEC_STATUS=completed|STOP=stop|PENDING=0|PERM=edits');
    assert.equal((await readFile(join(workspace, 'code.txt'), 'utf8')).trim(), 'NEW_VAL');

    // 5. A model cannot select another route programmatically. AgentStudio owns explicit route selection.
    const otherRouteRes = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      text: 'PARENT_DELEGATE_OTHER_MODEL'
    });
    assert.equal(otherRouteRes.reply.content, 'OTHER_MODEL_STATUS=policy_denied|CODE=policy_denied');

    // 6. Parent in edits requires approval for delegated script execution; Full permissão (auto) runs directly without isolation_unavailable.
    await writeFile(join(workspace, 'script.mjs'), 'import { writeFileSync } from "node:fs"; writeFileSync("script-ran.txt", "yes");\n', 'utf8');
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'edits' });
    const execEditsScript = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      text: 'PARENT_DELEGATE_EXECUTOR_SCRIPT'
    });
    assert.equal(execEditsScript.reply.content, 'EXEC_STATUS=blocked|STOP=approval_required|PENDING=1|PERM=edits');
    assert.equal(existsSync(join(workspace, 'script-ran.txt')), false, 'Script must not run without approval in edits');

    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'auto' });
    const execAutoScript = await gw.rpc('chat.send', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      text: 'PARENT_DELEGATE_EXECUTOR_SCRIPT'
    });
    assert.equal(execAutoScript.reply.content, 'EXEC_STATUS=completed|STOP=stop|PENDING=0|PERM=auto');
    assert.equal(existsSync(join(workspace, 'script-ran.txt')), true, 'Full permissão must run delegated script without isolation_unavailable');
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P09-4: Subagent cancellation propagation and profile allowedTools intersection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p09-cancel-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'slow.mjs'), 'setTimeout(() => console.log("LATE"), 15000);\n', 'utf8');
  await writeFile(join(workspace, 'note.txt'), 'PROFILE-OK\n', 'utf8');

  const seenProfileTools = [];
  const noni = startScriptedNoni(async ({ body, res }) => {
    const userText = body.messages.find(m => m.role === 'user')?.content || '';
    const toolMsgs = body.messages.filter(m => m.role === 'tool');
    const toolNames = Array.isArray(body.tools) ? body.tools.map(t => t.function?.name || t.name) : [];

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
          ]
        })
      );
    };

    if (body.model === 'fixture/reviewer-tools') {
      return respond(JSON.stringify({ accepted: true, reason: 'ok' }));
    }

    if (userText.includes('PROFILE_RESTRICTED')) {
      seenProfileTools.push(toolNames);
      return respond('checked');
    }

    if (userText.includes('SLOW_SUBPROCESS')) {
      if (toolMsgs.length === 0) {
        return respond(null, [{ id: 'c_slow_sub', name: 'run_script', args: { path: 'slow.mjs', timeoutMs: 12000 } }]);
      }
      return respond('done');
    }

    return respond('ok');
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'orchestrate', permission: 'auto' });

    // 1. Profile allowedTools intersection restricts executor to ONLY read_file + edit_file (no run_script, no write_file)
    await gw.rpc('agents.profiles.upsert', {
      agent: {
        id: 'tight-editor',
        name: 'Tight Editor',
        role: 'executor',
        model: 'fixture/agent-primary',
        permission: 'edits',
        tools: ['read_file', 'edit_file'],
        maxSteps: 3,
        enabled: true
      }
    });

    const profMission = await gw.rpc('agents.create', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      critic: 'fixture/reviewer-tools',
      tasks: [{ task: 'PROFILE_RESTRICTED check tools', role: 'executor', profileId: 'tight-editor' }]
    });
    await gw.rpc('agents.start', { sessionId: session.id, id: profMission.id });
    for (let i = 0; i < 80; i++) {
      const listed = await gw.rpc('agents.list', { sessionId: session.id });
      const cur = listed.missions.find(m => m.id === profMission.id);
      if (cur && !cur.running) break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.ok(seenProfileTools.length >= 1);
    assert.deepEqual([...seenProfileTools[0]].sort(), ['edit_file', 'read_file']);

    // 2. Cancellation propagation kills running subagent script cleanly
    const cancelMission = await gw.rpc('agents.create', {
      sessionId: session.id,
      model: 'fixture/agent-primary',
      critic: 'fixture/reviewer-tools',
      tasks: [{ task: 'SLOW_SUBPROCESS run slow.mjs', role: 'executor', resource: 'slow.mjs' }]
    });
    await gw.rpc('agents.start', { sessionId: session.id, id: cancelMission.id });
    await new Promise(r => setTimeout(r, 250));
    await gw.rpc('agents.cancel', { sessionId: session.id, id: cancelMission.id });

    let cancelledMission;
    for (let i = 0; i < 80; i++) {
      const listed = await gw.rpc('agents.list', { sessionId: session.id });
      cancelledMission = listed.missions.find(m => m.id === cancelMission.id);
      if (cancelledMission && !cancelledMission.running) break;
      await new Promise(r => setTimeout(r, 40));
    }
    assert.ok(cancelledMission);
    assert.equal(cancelledMission.jobs[0].state, 'cancelled');
    assert.equal(existsSync(join(workspace, 'unexpected.txt')), false);
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
