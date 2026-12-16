import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolPolicy } from '../packages/gateway/src/engine.mjs';
import { ToolExecutor } from '../packages/gateway/src/tool-executor.mjs';
import { createDefaultToolRegistry } from '../packages/gateway/src/tool-registry.mjs';
import {
  applyLiveJobEvent,
  applyLiveJobEvents,
  computeLiveRunSummary,
  createEmptySessionTimeline,
  reconcileLiveJobSnapshot
} from '../apps/desktop/src/live-agent-events.ts';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pQAAAABJRU5ErkJggg==', 'base64');
const execution = { mode: 'execute', permission: 'auto' };

async function testRig(activeModel) {
  const root = await mkdtemp(join(tmpdir(), 'kutter-vision-selection-'));
  await writeFile(join(root, 'pixel.png'), pixel);
  const requests = [];
  const gateway = {
    async models() {
      return [
        { id: 'fixture/vision', online: true, vision: true },
        { id: 'fixture/other', online: true, vision: true },
        { id: 'fixture/text', online: true, vision: false },
        { id: 'fixture/offline', online: false, vision: true }
      ];
    },
    async completeTurn(request) {
      requests.push(request);
      return { text: 'test image received', model: request.model.split('/').at(-1) };
    }
  };
  const runtimeCtx = { gateway, getActiveModel: () => activeModel, sessionId: 'fixture-session' };
  const policy = new ToolPolicy(root, runtimeCtx);
  const executor = new ToolExecutor({ registry: createDefaultToolRegistry(policy, { runtimeCtx }), toolPolicy: policy });
  const analyze = args => executor.executeCall({ name: 'analyze_image', args: { path: 'pixel.png', ...args }, execution });
  return { analyze, requests, executor };
}

test('vision role from a tool call analyzes in the active capable route and never selects another route', async () => {
  const { analyze, requests } = await testRig('fixture/vision');
  const result = await analyze({ model: 'vision' });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.model, 'fixture/vision');
  assert.equal(result.data.providerModel, 'vision');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'fixture/vision');
  assert.match(requests[0].messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

  const mismatch = await analyze({ model: 'fixture/other' });
  assert.equal(mismatch.status, 'error');
  assert.equal(mismatch.error.code, 'model_selection_mismatch');
  assert.equal(requests.length, 1, 'explicit different routes still cannot receive the image');
});

test('vision role in text-only, offline or unbound session fails honestly without a provider call', async () => {
  for (const activeModel of ['fixture/text', 'fixture/offline', null]) {
    const { analyze, requests } = await testRig(activeModel);
    const result = await analyze({ model: 'vision' });
    assert.equal(result.status, 'provider_unsupported', activeModel);
    assert.equal(result.error.code, 'provider_unsupported');
    assert.deepEqual(requests, []);
    if (!activeModel) {
      const forced = await analyze({ model: 'fixture/vision' });
      assert.equal(forced.status, 'provider_unsupported');
      assert.deepEqual(requests, [], 'unbound sessions must not send to an explicit model');
    }
  }
});

test('automatic policy block and explicit operator refusal report different reasons without running a command', async () => {
  const { executor, requests } = await testRig('fixture/vision');
  const command = { name: 'run_command', args: { executable: 'node', args: ['--version'] }, sessionId: 'fixture-session' };
  const policy = await executor.executeCall({ ...command, execution: { mode: 'plan', permission: 'ask' } });
  assert.equal(policy.status, 'policy_denied');
  assert.equal(policy.error.code, 'policy_denied');
  const pending = await executor.executeCall({ ...command, execution: { mode: 'execute', permission: 'ask' } });
  assert.equal(pending.status, 'approval_required');
  const refused = await executor.confirmApproval(pending.data.approvalId, false, { mode: 'execute', permission: 'ask' }, { sessionId: 'fixture-session' });
  assert.equal(refused.status, 'policy_denied');
  assert.equal(refused.error.code, 'operator_denied');
  assert.equal(refused.data, null);
  assert.deepEqual(requests, []);
});

test('mixed Inspector timeline separates the three outcomes on live projection and after replay', () => {
  const at = '2026-12-16T11:55:00.000Z';
  const sessionId = 'vision-inspector-test';
  const runId = 'mixed-calls';
  const ev = (seq, callId, type, payload) => ({ seq, callId, type, payload, runId, sessionId, turnId: 'mixed-turn', parentRunId: null, at, state: 'running' });
  const events = [
    ev(1, 'shell-auto', 'tool.result', { name: 'run_command', status: 'policy_denied', errorCode: 'policy_denied', errorMessage: 'Execution policy forbids this command' }),
    ev(2, 'image-model', 'tool.result', { name: 'analyze_image', status: 'error', errorCode: 'model_selection_mismatch', target: 'mixed.png', errorMessage: 'Route mismatch' }),
    ev(3, 'shell-operator', 'tool.approval', { name: 'run_command', approvalId: 'ask-one', status: 'approval_required' }),
    ev(4, 'shell-operator', 'tool.approval.resolved', { name: 'run_command', approvalId: 'ask-one', resolution: 'denied', approved: false }),
    ev(5, 'shell-operator', 'tool.result', { name: 'run_command', status: 'policy_denied', errorCode: 'operator_denied' }),
    ev(6, 'legacy-image', 'tool.result', { name: 'analyze_image', status: 'policy_denied', errorCode: 'policy_denied', target: 'older.png', errorMessage: 'Model override "vision" does not match the active session model' }),
  ];
  let live = createEmptySessionTimeline(sessionId);
  for (const event of events) live = applyLiveJobEvent(live, event);
  const restored = reconcileLiveJobSnapshot(
    applyLiveJobEvents(createEmptySessionTimeline(sessionId), JSON.parse(JSON.stringify(events))),
    { id: runId, sessionId, state: 'completed', lastSeq: 6 }
  );
  for (const state of [live, restored]) {
    const run = state.runs[runId];
    assert.deepEqual(run.blocks.filter(b => b.kind === 'tool').map(b => [b.callId, b.status, b.errorCode]), [
      ['shell-auto', 'denied', 'policy_denied'],
      ['image-model', 'failed', 'model_selection_mismatch'],
      ['shell-operator', 'denied', 'operator_denied'],
      ['legacy-image', 'failed', 'model_selection_mismatch']
    ]);
    const result = computeLiveRunSummary(run);
    assert.equal(result.declaredSuccessAllowed, false);
    const summary = result.blockers;
    assert.equal(summary.filter(x => /pelo operador/i.test(x)).length, 1);
    assert.equal(summary.filter(x => /pela pol.tica/i.test(x)).length, 1);
    assert.equal(summary.filter(x => /modelo da sess.o/i.test(x)).length, 2);
    assert.ok(!summary.some(x => /pol.tica\/operador/i.test(x)));
  }
});
