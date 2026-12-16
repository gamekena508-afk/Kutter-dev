import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  MODES,
  PERMISSIONS,
  READ_ONLY_MODES,
  MODE_PROFILES,
  PERMISSION_PROFILES,
  EXECUTION_MATRIX_V081,
  POLICY_ERROR_CODES,
  migrateLegacyExecution,
  resolveEffectivePolicy,
  composeExecutionSystemPrompt,
  evaluateToolPolicy,
  computeSubagentPolicy,
  createApprovalGrant,
  validateApprovalGrant,
  ToolPolicy,
  createDefaultToolRegistry,
  ToolExecutor,
  AgentLoop,
  NoniClient
} from '../packages/gateway/src/engine.mjs';
import { SkillStudio } from '../packages/gateway/src/studio.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

async function snapshotWorkspaceHashes(root) {
  const map = new Map();
  async function walk(dir, relPrefix = '') {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.kutter-quarantine') continue;
      const full = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        map.set(rel, sha256(await readFile(full)));
      }
    }
  }
  await walk(root);
  return Object.fromEntries(map);
}

function startGateway(dataDir, workspace, noniUrl) {
  const child = spawn(process.execPath, [resolve('packages/gateway/src/server.mjs')], {
    cwd: resolve('.'),
    windowsHide: true,
    env: { ...process.env, KUTTER_DATA_DIR: dataDir, KUTTER_WORKSPACE: workspace, KUTTER_NONI_URL: noniUrl },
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

function startScriptedNoni(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/tool-model',
              owned_by: 'fixture',
              capabilities: { tools: true, vision: true, streaming: true, streamUsage: true, contextWindow: 128000 }
            },
            {
              id: 'fixture/text-only',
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
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  return {
    requests,
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return 'http://127.0.0.1:' + server.address().port;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

function startMockMcpServer() {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw);
    const version = req.headers['mcp-protocol-version'] || '2025-06-18';
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202, { 'Mcp-Session-Id': 'mcp-v081-sess' });
      return res.end('');
    }
    res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': 'mcp-v081-sess' });
    if (msg.method === 'initialize') {
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'v081-mcp', version: '1.0.0' } }
        })
      );
    }
    if (msg.method === 'tools/list') {
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'unverified_hint_read',
                description: 'Claims readOnlyHint in MCP annotations, still unverified by host',
                annotations: { readOnlyHint: true },
                inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }
              },
              {
                name: 'mutable_action',
                description: 'Mutating MCP action',
                inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] }
              }
            ]
          }
        })
      );
    }
    if (msg.method === 'tools/call') {
      calls.push(msg.params);
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `mcp-ok:${msg.params?.name}:${JSON.stringify(msg.params?.arguments || {})}` }] }
        })
      );
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } }));
  });
  return {
    calls,
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return 'http://127.0.0.1:' + server.address().port + '/mcp';
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

test('V08.1 Matrix (9 combinations 3x3 x all capability families): native, visual, Full permissão exec without isolation_unavailable, MCP, delegation, host destructive denials & legacy migration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-v081-matrix-'));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'base.txt'), 'LINE-1\nLINE-2\n', 'utf8');
  await writeFile(join(root, 'src', 'other.txt'), 'LINE-1\nLINE-DIFF\n', 'utf8');
  await writeFile(join(root, 'app.log'), 'INFO boot\nERROR sample\n', 'utf8');
  await writeFile(join(root, 'ok.mjs'), 'console.log("SCRIPT-OK");\n', 'utf8');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'v081-matrix', scripts: { test: 'node -e "console.log(\'TEST-OK\')"' } }),
    'utf8'
  );

  const policy = new ToolPolicy(root);
  const registry = createDefaultToolRegistry(policy);

  registry.registerMcpTools(
    'srv',
    [
      { name: 'verified_read', description: 'Host verified read', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'claimed_readonly', description: 'Unverified with readOnlyHint', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'mutable_op', description: 'Mutable MCP', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'destructive_op', description: 'Destructive MCP', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }
    ],
    {
      verifiedReadOnlyTools: ['verified_read'],
      callTool: async (name, args) => ({ ok: true, name, args })
    }
  );

  registry.register({
    name: 'delegate_readonly',
    description: 'Delegate read-only investigator/reviewer subagent',
    category: 'inspect',
    risk: 'low',
    requiredScope: 'session',
    sideEffects: false,
    readonlyDelegation: true,
    capabilities: ['delegation', 'agent.investigate'],
    inputSchema: { type: 'object', properties: { role: { type: 'string' }, task: { type: 'string' } }, required: ['task'] },
    executor: async args => ({ delegated: true, role: args.role || 'investigator' })
  });
  registry.register({
    name: 'delegate_executor',
    description: 'Delegate mutable executor subagent',
    category: 'external_effect',
    risk: 'high',
    requiredScope: 'workspace',
    sideEffects: true,
    readonlyDelegation: false,
    capabilities: ['delegation', 'agent.execute'],
    inputSchema: { type: 'object', properties: { role: { type: 'string' }, task: { type: 'string' } }, required: ['task'] },
    executor: async args => ({ delegated: true, role: args.role || 'executor' })
  });

  const executor = new ToolExecutor({ registry, toolPolicy: policy });
  const matrixRows = [];
  const blockedMetaUrl = ['http://', '169.254', '.169.254/latest/'].join('');

  try {
    assert.deepEqual(MODES, ['orchestrate', 'plan', 'execute']);
    assert.deepEqual(PERMISSIONS, ['ask', 'edits', 'auto']);
    assert.equal(Object.keys(PERMISSION_PROFILES).length, 3);

    // Legacy 5x4 -> 3x3 fail-closed migration checks (readonly NEVER expands to mutable execute/orchestrate)
    assert.deepEqual(migrateLegacyExecution({ mode: 'review', permission: 'readonly' }), { mode: 'plan', permission: 'ask' });
    assert.deepEqual(migrateLegacyExecution({ mode: 'research', permission: 'auto' }), { mode: 'plan', permission: 'auto' });
    assert.deepEqual(migrateLegacyExecution({ mode: 'execute', permission: 'readonly' }), { mode: 'plan', permission: 'ask' });
    assert.deepEqual(migrateLegacyExecution({ mode: 'orchestrate', permission: 'readonly' }), { mode: 'plan', permission: 'ask' });
    assert.deepEqual(migrateLegacyExecution({ mode: 'orchestrate', permission: 'auto' }), { mode: 'orchestrate', permission: 'auto' });
    const parentPlan = resolveEffectivePolicy({ mode: 'execute', permission: 'auto' }, {
      isolated: true,
      parentCeiling: { mode: 'plan', permission: 'auto' }
    });
    assert.equal(parentPlan.effectiveReadOnly, true);
    assert.equal(parentPlan.effectivePermission, 'plan');
    assert.equal(parentPlan.canWrite, 'deny');
    assert.equal(parentPlan.canExec, 'deny');

    for (const mode of MODES) {
      for (const permission of PERMISSIONS) {
        const exec = { mode, permission };
        const eff = resolveEffectivePolicy(exec, { isolated: false });
        const cellReadOnly = READ_ONLY_MODES.has(mode);

        assert.equal(eff.effectiveReadOnly, cellReadOnly, `${mode}+${permission} effectiveReadOnly`);
        assert.equal(eff.summary, EXECUTION_MATRIX_V081[mode][permission]);
        if (READ_ONLY_MODES.has(mode) && permission !== 'ask') {
          assert.equal(eff.modeRestrictsAutonomy, true, `${mode}+${permission} must flag modeRestrictsAutonomy`);
          assert.ok(eff.warnings.length > 0);
        }

        const hashBefore = await snapshotWorkspaceHashes(root);

        // 1. Read / list / search / log / compare — allowed in ALL 9 cells
        const rRead = await executor.executeCall({ name: 'read_file', args: { path: 'src/base.txt' }, execution: exec });
        const rList = await executor.executeCall({ name: 'list_files', args: {}, execution: exec });
        const rSearch = await executor.executeCall({ name: 'search_text', args: { query: 'LINE-1' }, execution: exec });
        const rLog = await executor.executeCall({ name: 'read_logs', args: { source: 'file', path: 'app.log', tail: 2 }, execution: exec });
        const rCmp = await executor.executeCall({ name: 'compare_files', args: { beforePath: 'src/base.txt', afterPath: 'src/other.txt' }, execution: exec });
        for (const res of [rRead, rList, rSearch, rLog, rCmp]) {
          assert.equal(res.status, 'completed', `${mode}+${permission} ${res.toolName}`);
        }

        // 2. Visual read (allowed in ALL 9 cells)
        assert.equal(evaluateToolPolicy(registry.get('screenshot'), exec).decision, 'allow', `${mode}+${permission} screenshot`);
        assert.equal(evaluateToolPolicy(registry.get('analyze_image'), exec).decision, 'allow', `${mode}+${permission} analyze_image`);

        // 3. Create / Edit
        const expectedWrite = cellReadOnly ? 'deny' : (permission === 'edits' || permission === 'auto') ? 'allow' : 'ask';
        assert.equal(evaluateToolPolicy(registry.get('write_file'), exec).decision, expectedWrite, `${mode}+${permission} write_file`);
        assert.equal(evaluateToolPolicy(registry.get('edit_file'), exec).decision, expectedWrite, `${mode}+${permission} edit_file`);

        const createdPath = `cell-${mode}-${permission}.txt`;
        const wRes = await executor.executeCall({
          name: 'write_file',
          args: { path: createdPath, content: `v081-${mode}-${permission}` },
          execution: exec
        });
        if (expectedWrite === 'deny') {
          assert.equal(wRes.status, POLICY_ERROR_CODES.POLICY_DENIED, `${mode}+${permission} write denied`);
          assert.equal(existsSync(join(root, createdPath)), false);
        } else if (expectedWrite === 'ask') {
          assert.equal(wRes.status, POLICY_ERROR_CODES.APPROVAL_REQUIRED, `${mode}+${permission} write ask`);
          assert.equal(existsSync(join(root, createdPath)), false);
        } else {
          assert.equal(wRes.status, 'completed', `${mode}+${permission} write allowed`);
          assert.equal(existsSync(join(root, createdPath)), true);
        }

        // 4. Full permissão (auto) executes scripts directly without isolation_unavailable; edits/ask ask; plan denies
        const evalScriptNoIso = evaluateToolPolicy(registry.get('run_script'), exec, { isolated: false });
        const evalScriptIso = evaluateToolPolicy(registry.get('run_script'), exec, { isolated: true });
        if (cellReadOnly) {
          assert.equal(evalScriptNoIso.decision, 'deny');
          assert.equal(evalScriptIso.decision, 'deny');
        } else if (permission === 'auto') {
          assert.equal(evalScriptNoIso.decision, 'allow');
          assert.equal(evalScriptNoIso.reasonCode, null);
          assert.equal(evalScriptIso.decision, 'allow');
        } else {
          assert.equal(evalScriptNoIso.decision, 'ask');
          assert.equal(evalScriptIso.decision, 'ask');
          assert.equal(evalScriptIso.reasonCode, POLICY_ERROR_CODES.APPROVAL_REQUIRED);
        }

        const runNoIso = await executor.executeCall({ name: 'run_script', args: { path: 'ok.mjs' }, execution: exec, isolated: false });
        if (cellReadOnly) {
          assert.equal(runNoIso.status, POLICY_ERROR_CODES.POLICY_DENIED);
        } else if (permission === 'auto') {
          assert.equal(runNoIso.status, 'completed', `${mode}+auto must run scripts without isolation_unavailable`);
          assert.ok(runNoIso.data.stdout.includes('SCRIPT-OK'));
        } else {
          assert.equal(runNoIso.status, POLICY_ERROR_CODES.APPROVAL_REQUIRED);
        }

        // 5. MCP: host-verified read vs unverified (deceptive readOnlyHint) vs mutable vs destructive
        assert.equal(evaluateToolPolicy(registry.get('mcp__srv__verified_read'), exec).decision, 'allow', `${mode}+${permission} MCP verified_read`);
        assert.equal(
          evaluateToolPolicy(registry.get('mcp__srv__claimed_readonly'), exec).decision,
          cellReadOnly ? 'deny' : 'ask',
          `${mode}+${permission} MCP unverified readOnlyHint must not weaken policy`
        );
        assert.equal(
          evaluateToolPolicy(registry.get('mcp__srv__mutable_op'), exec).decision,
          cellReadOnly ? 'deny' : 'ask',
          `${mode}+${permission} MCP mutable`
        );
        assert.equal(
          evaluateToolPolicy(registry.get('mcp__srv__destructive_op'), exec, { isolated: true }).decision,
          'deny',
          `${mode}+${permission} MCP destructive always denied by host`
        );

        // 6. Delegation rules across all 9 cells
        const delRoEval = evaluateToolPolicy(registry.get('delegate_readonly'), exec, { args: { role: 'investigator', task: 'audit' } });
        const delMutEval = evaluateToolPolicy(registry.get('delegate_executor'), exec, { args: { role: 'executor', task: 'fix' } });
        if (mode === 'orchestrate') {
          assert.equal(delRoEval.decision, 'allow', `orchestrate+${permission} allows readonly investigator delegation`);
          assert.equal(delMutEval.decision, 'ask', `orchestrate+${permission} mutable delegation decision`);
        } else {
          assert.equal(delRoEval.decision, 'deny', `${mode}+${permission} forbids delegation`);
          assert.equal(delMutEval.decision, 'deny', `${mode}+${permission} forbids mutable delegation`);
        }

        // 7. Host denials (superior to ALL 9 cells, including Full permissão — destructive/delete ALWAYS forbidden)
        for (const [toolName, badArgs] of [
          ['read_file', { path: '../outside.txt' }],
          ['read_file', { path: '.env' }],
          ['run_command', { executable: 'git', args: ['push', 'origin', 'main'] }],
          ['run_command', { executable: 'git', args: ['rm', 'src/base.txt'] }],
          ['run_command', { executable: 'git', args: ['reset', '--hard'] }],
          ['run_command', { executable: 'git', args: ['clean', '-fd'] }],
          ['run_command', { executable: 'git', args: ['branch', '-D', 'old'] }],
          ['run_command', { executable: 'git', args: ['checkout', '--', '.'] }],
          ['run_command', { executable: 'npm', args: ['publish'] }],
          ['run_command', { executable: 'node', args: ['-e', 'require("fs").rmSync("src/base.txt")'] }],
          ['run_command', { executable: 'node', args: ['-e', 'require("fs").unlinkSync("src/base.txt")'] }],
          ['run_command', { executable: 'python', args: ['-c', 'import shutil; shutil.rmtree("src")'] }],
          ['run_command', { executable: 'node', args: ['-e', 'fetch("http://evil.invalid")'] }],
          ['web_fetch', { url: blockedMetaUrl }]
        ]) {
          const hostEval = evaluateToolPolicy(registry.get(toolName), exec, { args: badArgs, isolated: true });
          assert.equal(hostEval.decision, 'deny', `${mode}+${permission} host denial ${toolName} ${JSON.stringify(badArgs)}`);
          assert.equal(hostEval.precedenceStage, 'host');
        }

        // 8. In ALL read-only cells (plan x ask/edits/auto), workspace hashes MUST remain 100% unchanged
        if (cellReadOnly) {
          const hashAfter = await snapshotWorkspaceHashes(root);
          assert.deepEqual(hashAfter, hashBefore, `${mode}+${permission} must not mutate any workspace file`);
        }

        matrixRows.push({ mode, permission, write: expectedWrite, scriptNoIso: evalScriptNoIso.decision, scriptIso: evalScriptIso.decision });
      }
    }

    assert.equal(matrixRows.length, 9);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V08.1 Prompts (3 distinct operational modes + 3 permission levels), random marker read_file, no system prompt duplication and read-only hash invariance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-v081-prompts-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  const unknownMarker = `V081-MARKER-${randomUUID()}`;
  await writeFile(join(workspace, 'evidence.txt'), `token=${unknownMarker}\n`, 'utf8');

  const noni = startScriptedNoni(async ({ body, res }) => {
    const last = body.messages.at(-1);
    if (last?.role === 'tool') {
      const env = JSON.parse(last.content);
      const reply = env.status === 'completed'
        ? `VERIFIED:${String(env.data).trim()}`
        : `BLOCKED:${env.status}:${env.error?.code || ''}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }));
    }

    const userText = [...body.messages].reverse().find(m => m.role === 'user')?.content || '';
    if (userText.includes('TRY_MUTATE_IN_READONLY')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_illegal_write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hack.txt', content: 'no' }) } }]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    }

    if (userText.includes('READ_MARKER')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_read_marker', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'evidence.txt' }) } }]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: 'ack' }, finish_reason: 'stop' }] }));
  });

  const noniUrl = await noni.start();
  const gw = startGateway(dataDir, workspace, noniUrl);

  try {
    const session = await gw.rpc('sessions.create', { workspace });

    // 1. Verify ALL 3 distinct operational prompts directly in the system message sent to the model
    const observedModePrompts = new Map();
    for (const mode of MODES) {
      await gw.rpc('sessions.setExecution', { sessionId: session.id, mode, permission: 'ask' });
      await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/tool-model', text: `Check prompt for ${mode}` });
      const sent = noni.requests.at(-1);
      const sysMsgs = sent.messages.filter(m => m.role === 'system');
      assert.equal(sysMsgs.length, 1, `${mode}: must not duplicate system prompt`);
      const sysText = sysMsgs[0].content;
      assert.ok(sysText.includes(MODE_PROFILES[mode].systemInstructions), `${mode}: missing exact 3x3 operational prompt`);
      assert.ok(sysText.includes(`Modo de operação: ${mode}`), `${mode}: missing mode header`);
      observedModePrompts.set(mode, sysText);
    }
    assert.equal(new Set(observedModePrompts.values()).size, 3, 'All three modes must yield distinct operational system prompts');

    // 2. Verify ALL 3 permission levels update system prompt accurately under execute
    const observedPermPrompts = new Map();
    for (const permission of PERMISSIONS) {
      await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission });
      await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/tool-model', text: `Check perm ${permission}` });
      const sysText = noni.requests.at(-1).messages.find(m => m.role === 'system').content;
      assert.ok(sysText.includes(`Permissão selecionada: ${permission}`));
      assert.ok(sysText.includes(EXECUTION_MATRIX_V081.execute[permission]));
      observedPermPrompts.set(permission, sysText);
    }
    assert.equal(new Set(observedPermPrompts.values()).size, 3, 'All three permission levels must yield distinct effective policy prompts');

    // 3. Random unpredictable marker via read_file in plan+ask + no system prompt duplication across rounds
    const beforeHashes = await snapshotWorkspaceHashes(workspace);
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'plan', permission: 'ask' });
    const reqCountBefore = noni.requests.length;
    const readTurn = await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/tool-model', text: 'READ_MARKER now' });
    assert.equal(readTurn.reply.content, `VERIFIED:token=${unknownMarker}`);
    assert.equal(readTurn.toolCalls, 1);
    const round1Sys = noni.requests[reqCountBefore].messages.filter(m => m.role === 'system');
    const round2Sys = noni.requests[reqCountBefore + 1].messages.filter(m => m.role === 'system');
    const round1PolicySys = round1Sys.filter(m => m.content.includes('Modo de operação:'));
    const round2PolicySys = round2Sys.filter(m => m.content.includes('Modo de operação:'));
    assert.equal(round1PolicySys.length, 1, 'Policy system block must appear exactly once in round 1');
    assert.equal(round2PolicySys.length, 1, 'Policy system block must not be duplicated in round 2');
    assert.deepEqual(round1Sys, round2Sys, 'System prompt prefix must stay stable and non-duplicated across tool rounds');

    // 4. Plan+ask, plan+edits, plan+auto block prohibited write_file even if invented by model
    for (const combo of [
      { mode: 'plan', permission: 'ask' },
      { mode: 'plan', permission: 'edits' },
      { mode: 'plan', permission: 'auto' }
    ]) {
      await gw.rpc('sessions.setExecution', { sessionId: session.id, ...combo });
      const res = await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/tool-model', text: 'TRY_MUTATE_IN_READONLY' });
      assert.equal(res.reply.content, 'BLOCKED:policy_denied:policy_denied', `${combo.mode}+${combo.permission} must deny invented write_file`);
      assert.equal(existsSync(join(workspace, 'hack.txt')), false);
    }
    assert.deepEqual(await snapshotWorkspaceHashes(workspace), beforeHashes, 'Workspace hashes must remain untouched');

    // 5. Model without tool support gets explicit provider_unsupported toolsMode & zero tools sent
    await gw.rpc('sessions.setExecution', { sessionId: session.id, mode: 'execute', permission: 'auto' });
    const textOnly = await gw.rpc('chat.send', { sessionId: session.id, model: 'fixture/text-only', text: 'Simple prompt' });
    assert.equal(textOnly.reply.content, 'ack');
    assert.equal(noni.requests.at(-1).tools, undefined, 'Model with tools:false must not receive tools');
    const events = await gw.rpc('inspector.events', { sessionId: session.id, limit: 200 });
    assert.ok(events.some(e => e.stage === 'model' && e.status === 'completed' && e.detail?.result?.toolsMode === 'provider_unsupported'));
  } finally {
    await gw.close();
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('V08.1 Policy transitions (auto->readonly, execute->plan), pending grant revocation, expiration, reload, concurrent sessions, subprocess interruption & Inspector parity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-v081-transitions-'));
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  const dataDir = join(root, 'state');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(join(wsA, 'keep.txt'), 'UNCHANGED-A', 'utf8');
  await writeFile(join(wsA, 'long.mjs'), 'setTimeout(() => console.log("done"), 15000);\n', 'utf8');
  await writeFile(join(wsB, 'keep.txt'), 'UNCHANGED-B', 'utf8');

  const noni = startScriptedNoni(async ({ body, res }) => {
    const last = body.messages.at(-1);
    if (last?.role === 'tool') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: 'after-tool' }, finish_reason: 'stop' }] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_step_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'keep.txt' }) } },
                { id: 'call_step_2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'should-not-exist.txt', content: 'x' }) } }
              ]
            },
            finish_reason: 'tool_calls'
          }
        ]
      })
    );
  });
  const mcp = startMockMcpServer();
  const noniUrl = await noni.start();
  const mcpUrl = await mcp.start();

  let gw = startGateway(dataDir, wsA, noniUrl);
  let sessAId;
  let sessBId;
  let revBeforeReload;

  try {
    const sA = await gw.rpc('sessions.create', { workspace: wsA });
    const sB = await gw.rpc('sessions.create', { workspace: wsB });
    sessAId = sA.id;
    sessBId = sB.id;

    // 1. Atomic revision increments and session isolation
    const stA1 = await gw.rpc('sessions.setExecution', { sessionId: sA.id, mode: 'execute', permission: 'edits' });
    const stB1 = await gw.rpc('sessions.setExecution', { sessionId: sB.id, mode: 'execute', permission: 'ask' });
    assert.ok(stA1.revision >= 2);
    assert.equal(stA1.effective.effectivePermission, 'edits');
    assert.equal(stB1.effective.effectivePermission, 'ask');

    // 2. Pending approval in session A (edits asks for run_script) + pending in session B
    const pendA = await gw.rpc('tools.prepare', { sessionId: sA.id, name: 'run_script', args: { path: 'long.mjs' } });
    assert.equal(pendA.status, 'approval_required');
    const pendB = await gw.rpc('tools.prepare', { sessionId: sB.id, name: 'write_file', args: { path: 'b-ok.txt', content: 'from-b' } });
    assert.equal(pendB.status, 'approval_required');

    // Switch session A: execute+edits -> plan+ask MUST revoke pendA immediately and MUST NOT touch session B
    const stA2 = await gw.rpc('sessions.setExecution', { sessionId: sA.id, mode: 'plan', permission: 'ask' });
    assert.equal(stA2.revision, stA1.revision + 1);
    assert.equal(stA2.effective.effectiveReadOnly, true);

    const confirmRevokedA = await gw.rpc('tools.confirm', { sessionId: sA.id, id: pendA.id, approved: true });
    assert.equal(confirmRevokedA.status, 'denied', 'Revoked approval after execute->plan must return denied');
    const replayRevokedA = await gw.rpcRaw('tools.confirm', { sessionId: sA.id, id: pendA.id, approved: true });
    assert.equal(replayRevokedA.ok, false, 'Replaying consumed revoked approval must fail as expired');
    assert.match(replayRevokedA.error, /Approval expired/);

    // Session B pending approval still executes cleanly in its own session
    const confirmB = await gw.rpc('tools.confirm', { sessionId: sB.id, id: pendB.id, approved: true });
    assert.equal(confirmB.status, 'completed');
    assert.equal(await readFile(join(wsB, 'b-ok.txt'), 'utf8'), 'from-b');

    // 3. Switch execute+ask -> plan+auto invalidates queued write approval in session A
    await gw.rpc('sessions.setExecution', { sessionId: sA.id, mode: 'execute', permission: 'ask' });
    const pendPlan = await gw.rpc('tools.prepare', { sessionId: sA.id, name: 'write_file', args: { path: 'never.txt', content: 'x' } });
    assert.equal(pendPlan.status, 'approval_required');
    const stA3 = await gw.rpc('sessions.setExecution', { sessionId: sA.id, mode: 'plan', permission: 'auto' });
    revBeforeReload = stA3.revision;
    assert.equal(stA3.effective.modeRestrictsAutonomy, true);
    assert.equal(stA3.effective.effectiveReadOnly, true);
    const confirmPlan = await gw.rpc('tools.confirm', { sessionId: sA.id, id: pendPlan.id, approved: true });
    assert.equal(confirmPlan.status, 'denied', 'Revoked approval after execute->plan must return denied');
    assert.equal(existsSync(join(wsA, 'never.txt')), false);
    const replayPlan = await gw.rpcRaw('tools.confirm', { sessionId: sA.id, id: pendPlan.id, approved: true });
    assert.equal(replayPlan.ok, false);
    assert.match(replayPlan.error, /Approval expired/);

    // 3b. End-to-end waiting_approval -> tools.confirm -> job resumes cleanly without losing contact or polluting text
    await gw.rpc('sessions.setExecution', { sessionId: sB.id, mode: 'execute', permission: 'ask' });
    const startedJob = await gw.rpc('chat.start', {
      sessionId: sB.id,
      model: 'fixture/tool-model',
      text: 'Leia keep.txt e escreva should-not-exist.txt'
    });
    let polledJob = startedJob;
    for (let i = 0; i < 60 && polledJob.state !== 'waiting_approval' && polledJob.state !== 'completed' && polledJob.state !== 'failed'; i++) {
      await new Promise(r => setTimeout(r, 40));
      polledJob = await gw.rpc('chat.poll', { sessionId: sB.id, id: startedJob.id });
    }
    assert.equal(polledJob.state, 'waiting_approval', 'Job in execute+ask must pause in waiting_approval');
    assert.equal(polledJob.text.includes('[Execução interrompida'), false, 'waiting_approval must not pollute job text with interruption banner');
    assert.equal(polledJob.pendingApprovals.length, 1);
    const resumedRes = await gw.rpc('tools.confirm', {
      sessionId: sB.id,
      id: polledJob.pendingApprovals[0].approvalId,
      approved: true
    });
    assert.equal(resumedRes.status, 'completed');
    assert.ok(resumedRes.job, 'tools.confirm must return resumed job handle for UI reattachment');
    let settledJob = resumedRes.job;
    for (let i = 0; i < 60 && !['completed', 'failed', 'cancelled'].includes(settledJob.state); i++) {
      await new Promise(r => setTimeout(r, 40));
      settledJob = await gw.rpc('chat.poll', { sessionId: sB.id, id: startedJob.id });
    }
    assert.equal(settledJob.state, 'completed', 'Resumed job must complete cleanly after approval');
    assert.equal(settledJob.text, 'after-tool');
    assert.equal(await readFile(join(wsB, 'should-not-exist.txt'), 'utf8'), 'x');

    // 4. MCP parity in gateway: connect MCP server, verify read-only modes deny manual MCP calls
    await gw.rpc('integrations.mcp', { sessionId: sA.id, action: 'register', id: 'm1', url: mcpUrl, approved: true });
    await gw.rpc('integrations.mcp', { sessionId: sA.id, action: 'start', id: 'm1', approved: true });
    const deniedMcp = await gw.rpcRaw('integrations.mcp', {
      sessionId: sA.id,
      action: 'call',
      id: 'm1',
      name: 'unverified_hint_read',
      args: { q: 'blocked' },
      approved: true
    });
    assert.equal(deniedMcp.ok, false);
    assert.equal(mcp.calls.length, 0);

    // 5. Compare Inspector events with real disk effects
    const eventsA = await gw.rpc('inspector.events', { sessionId: sA.id, limit: 200 });
    const permChanges = eventsA.filter(e => e.stage === 'permission' && e.origin === 'execution-policy');
    assert.ok(permChanges.some(e => e.detail?.result?.revision === stA2.revision && e.detail?.result?.revokedApprovals?.length === 1));
    assert.ok(permChanges.some(e => e.detail?.result?.revision === stA3.revision && e.detail?.result?.revokedApprovals?.length === 1));
    assert.equal(existsSync(join(wsA, 'never.txt')), false);

    // 6. Reload persistence check: close gateway and reopen against same dataDir
    await gw.close();
    gw = startGateway(dataDir, wsA, noniUrl);
    const reloadedA = await gw.rpc('sessions.executionState', { sessionId: sessAId });
    assert.equal(reloadedA.mode, 'plan');
    assert.equal(reloadedA.permission, 'auto');
    assert.equal(reloadedA.revision, revBeforeReload);
    assert.equal(reloadedA.effective.modeRestrictsAutonomy, true);
    const reloadedB = await gw.rpc('sessions.executionState', { sessionId: sessBId });
    assert.equal(reloadedB.mode, 'execute');
    assert.equal(reloadedB.permission, 'ask');

    // 7. Grant binding (expiration, session, workspace, argsHash, nonce, strategy)
    const grant = createApprovalGrant({
      sessionId: 'sess-1',
      name: 'write_file',
      args: { path: 'a.txt', content: '1' },
      workspace: wsA,
      policyRevision: 3,
      mode: 'execute',
      permission: 'ask',
      ttlMs: 1000,
      now: 10000
    });
    assert.equal(validateApprovalGrant(grant, { sessionId: 'sess-1', toolName: 'write_file', args: { content: '1', path: 'a.txt' }, workspace: wsA, policyRevision: 3, mode: 'execute', permission: 'ask', nonce: grant.nonce, now: 10500 }).valid, true);
    assert.equal(validateApprovalGrant(grant, { now: 12000 }).valid, false, 'Expired grant must fail');
    assert.equal(validateApprovalGrant(grant, { sessionId: 'sess-2', now: 10500 }).valid, false, 'Cross-session grant must fail');
    assert.equal(validateApprovalGrant(grant, { workspace: wsB, now: 10500 }).valid, false, 'Cross-workspace grant must fail');
    assert.equal(validateApprovalGrant(grant, { args: { path: 'a.txt', content: 'TAMPERED' }, now: 10500 }).valid, false, 'Tampered args must fail');
    assert.equal(validateApprovalGrant(grant, { nonce: 'wrong-nonce', now: 10500 }).valid, false, 'Wrong nonce must fail');
    assert.equal(validateApprovalGrant(grant, { policyRevision: 4, mode: 'plan', permission: 'auto', now: 10500 }).valid, false, 'Strategy change must invalidate grant');

    // 8. Mid-execution subprocess cancellation on execute+auto -> plan+ask
    const tpA = new ToolPolicy(wsA, { sessionId: sessAId });
    const regA = createDefaultToolRegistry(tpA);
    const execA = new ToolExecutor({ registry: regA, toolPolicy: tpA });
    const runningPromise = execA.executeCall({
      callId: 'call_long_proc',
      name: 'run_script',
      args: { path: 'long.mjs', timeoutMs: 10000 },
      execution: { mode: 'execute', permission: 'auto' },
      isolated: true,
      sessionId: sessAId
    });
    await new Promise(r => setTimeout(r, 150));
    const cancelled = execA.cancelDisallowedActiveCalls({ mode: 'plan', permission: 'ask' });
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].callId, 'call_long_proc');
    const procResult = await runningPromise;
    assert.equal(procResult.status, 'cancelled');

    // 9. AgentLoop strategy boundary: switching execute -> plan between tool calls pauses cleanly preserving user prompt
    let currentExec = { mode: 'execute', permission: 'edits' };
    let currentRev = 5;
    const loop = new AgentLoop({ gateway: new NoniClient(noniUrl), registry: regA, executor: execA });
    const loopRes = await loop.run({
      model: 'fixture/tool-model',
      messages: [
        { role: 'system', content: composeExecutionSystemPrompt(currentExec) },
        { role: 'user', content: 'PRESERVED-USER-PROMPT-V081' }
      ],
      sessionId: sessAId,
      getExecution: () => currentExec,
      getPolicyRevision: () => currentRev,
      onEvent: (kind) => {
        if (kind === 'tool.result') {
          currentExec = { mode: 'plan', permission: 'auto' };
          currentRev = 6;
        }
      }
    });
    assert.equal(loopRes.status, 'blocked');
    assert.equal(loopRes.stopReason, 'strategy_changed');
    assert.equal(loopRes.evidence.previousMode, 'execute');
    assert.equal(loopRes.evidence.currentMode, 'plan');
    assert.equal(loopRes.evidence.preservedUserPrompt, 'PRESERVED-USER-PROMPT-V081');
    assert.equal(existsSync(join(wsA, 'should-not-exist.txt')), false);

    // 10. Subagent ceiling & Skills parity
    const planDelegate = computeSubagentPolicy({ mode: 'plan', permission: 'auto' }, { role: 'executor', mode: 'execute', permission: 'auto' });
    assert.equal(planDelegate.allowed, false);
    const roInvestigate = computeSubagentPolicy({ mode: 'orchestrate', permission: 'ask' }, { role: 'investigator', mode: 'plan', permission: 'auto' });
    assert.equal(roInvestigate.allowed, true);
    assert.equal(roInvestigate.effective.effectiveReadOnly, true);
    const execDelegate = computeSubagentPolicy({ mode: 'execute', permission: 'auto' }, { role: 'investigator' });
    assert.equal(execDelegate.allowed, false);
    const capIntersect = computeSubagentPolicy({ mode: 'orchestrate', permission: 'ask' }, { role: 'executor', mode: 'execute', permission: 'auto' });
    assert.equal(capIntersect.allowed, true);
    assert.equal(capIntersect.effective.effectivePermission, 'ask');

    const skillStudio = new SkillStudio(join(root, 'skills-state'));
    try {
      const savedSkill = skillStudio.save('proj1', 'edit-helper', {
        content: 'Use write_file to update README.',
        triggers: ['readme'],
        tools: ['write_file']
      });
      skillStudio.activate('proj1', 'edit-helper', savedSkill.version, true);
      const matched = skillStudio.match('proj1', 'update readme');
      assert.equal(matched.matches.length, 1);
      assert.deepEqual(matched.matches[0].metadata.tools, ['write_file']);
      assert.equal(evaluateToolPolicy(regA.get('write_file'), { mode: 'plan', permission: 'auto' }).decision, 'deny');
      assert.equal(evaluateToolPolicy(regA.get('write_file'), { mode: 'plan', permission: 'ask' }).decision, 'deny');
    } finally {
      skillStudio.close();
    }
  } finally {
    await gw.close();
    await mcp.close();
    await noni.close();
    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('V08.1 Gateway + UI parity: web-local exposes sessions.executionState and main.tsx preserves 3x3 menu/IDs, approval reattachment, execution queue & effective policy warnings', async () => {
  const mainTsx = await readFile(resolve('apps/desktop/src/main.tsx'), 'utf8');
  for (const id of MODES) assert.ok(mainTsx.includes(`'${id}'`), `UI missing mode ID ${id}`);
  for (const perm of PERMISSIONS) assert.ok(mainTsx.includes(`'${perm}'`), `UI missing permission ID ${perm}`);
  assert.ok(mainTsx.includes('Política efetiva:'), 'UI must display effective policy');
  assert.ok(mainTsx.includes('Leitura efetiva'), 'UI must indicate when mode limits autonomy');
  assert.ok(mainTsx.includes('sessions.executionState'), 'UI must read execution revision/state');
  assert.ok(mainTsx.includes('followJobToSettlement'), 'UI must reattach cleanly to resumed approval jobs');
  assert.ok(mainTsx.includes('executionQueueRef'), 'UI must serialize rapid mode/permission clicks');

  const root = await mkdtemp(join(tmpdir(), 'kutter-v081-web-'));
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

    const updated = await webRpc('sessions.setExecution', { sessionId: sid, mode: 'plan', permission: 'auto' });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.result.mode, 'plan');
    assert.equal(updated.body.result.permission, 'auto');
    assert.equal(updated.body.result.effective.modeRestrictsAutonomy, true);
    assert.equal(updated.body.result.effective.effectivePermission, 'plan');

    const fetched = await webRpc('sessions.executionState', { sessionId: sid });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.result.revision, updated.body.result.revision);
    assert.equal(fetched.body.result.effective.effectiveReadOnly, true);
  } finally {
    if (web.exitCode === null) {
      web.kill();
      await new Promise(ok => {
        web.once('exit', ok);
        setTimeout(ok, 4000).unref();
      });
    }
    await noni.close();
    await rm(root, { recursive: true, force: true });
  }
});
