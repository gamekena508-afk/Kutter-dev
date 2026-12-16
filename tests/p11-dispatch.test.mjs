import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolPolicy } from '../packages/gateway/src/engine.mjs';

const onePixelPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pQAAAABJRU5ErkJggg==', 'base64');

test('P11 manual write revalidates current revision after async preflight before mutation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p11-preflight-'));
  let revision = 1;
  let current = { mode: 'execute', permission: 'edits' };
  const policy = new ToolPolicy(root, {
    getPolicyRevision: () => revision,
    getExecution: () => current
  });
  const originalResolveFile = policy.resolveFile.bind(policy);
  let startPreflight;
  let finishPreflight;
  const preflightStarted = new Promise(resolve => { startPreflight = resolve; });
  const preflightGate = new Promise(resolve => { finishPreflight = resolve; });
  policy.resolveFile = async (...args) => {
    startPreflight();
    await preflightGate;
    return originalResolveFile(...args);
  };

  try {
    const pending = policy.prepare('write_file', { path: 'change.txt', content: 'changed' }, current, {
      policyRevision: revision
    });
    await preflightStarted;
    revision++;
    current = { mode: 'execute', permission: 'edits' };
    finishPreflight();
    const result = await pending;
    assert.equal(result.status, 'denied');
    assert.equal(result.reasonCode, 'policy_denied');
    await assert.rejects(readFile(join(root, 'change.txt')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 manual approval is revoked when execution revision changes before confirm effect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p11-confirm-'));
  let revision = 1;
  let current = { mode: 'execute', permission: 'ask' };
  const policy = new ToolPolicy(root, { sessionId: 's1', getPolicyRevision: () => revision, getExecution: () => current });
  try {
    const requested = await policy.prepare('write_file', { path: 'change.txt', content: 'changed' }, current, {
      sessionId: 's1', policyRevision: revision
    });
    assert.equal(requested.status, 'approval_required');
    revision++;
    current = { mode: 'plan', permission: 'ask' };
    const result = await policy.confirm(requested.id, true, current, { sessionId: 's1', policyRevision: revision });
    assert.equal(result.status, 'denied');
    await assert.rejects(readFile(join(root, 'change.txt')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 analyze_image rejects model mismatch without dispatching while preserving explicit routing outside of a session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p11-vision-'));
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'pixel.png'), onePixelPng);
  let calls = 0;
  const gateway = {
    async models() { return [{ id: 'vision-a', online: true, vision: true }, { id: 'vision-b', online: true, vision: true }]; },
    getModelCapabilities() { return { vision: { supported: true, source: 'tested' } }; },
    async completeTurn({ model }) { calls++; return { text: 'seen', model, latencyMs: 1 }; }
  };
  const policy = new ToolPolicy(root, { gateway, getActiveModel: () => 'vision-a' });
  try {
    const activeResult = await policy.execute('analyze_image', { path: 'pixel.png', model: 'active' });
    assert.equal(activeResult.model, 'vision-a');
    await assert.rejects(
      policy.execute('analyze_image', { path: 'pixel.png', model: 'vision-b' }),
      err => err.code === 'model_selection_mismatch'
    );
    assert.equal(calls, 1, 'host must reject before any model request');

    const noActiveModel = new ToolPolicy(root, { gateway, getActiveModel: () => null });
    const result = await noActiveModel.execute('analyze_image', { path: 'pixel.png', model: 'vision-b' });
    assert.equal(result.model, 'vision-b');
    assert.equal(calls, 2);
    await assert.rejects(
      noActiveModel.execute('analyze_image', { path: 'pixel.png', model: 'active' }),
      err => err.code === 'provider_unsupported'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 manual write revalidates again after waiting on the per-file lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kutter-p11-lock-'));
  let revision = 1;
  let current = { mode: 'execute', permission: 'edits' };
  const policy = new ToolPolicy(root, { getPolicyRevision: () => revision, getExecution: () => current });
  let entered;
  let release;
  const lockEntered = new Promise(resolve => { entered = resolve; });
  const lockGate = new Promise(resolve => { release = resolve; });
  const expected = { execution: current, policyRevision: revision };
  const first = policy.execute('write_file', { path: 'same.txt', content: 'first' }, {
    beforeEffect: async () => {
      entered();
      await lockGate;
      policy.revalidateBeforeEffect('write_file', { path: 'same.txt', content: 'first' }, expected);
    }
  });
  await lockEntered;
  const second = policy.execute('write_file', { path: 'same.txt', content: 'second' }, {
    beforeEffect: () => policy.revalidateBeforeEffect('write_file', { path: 'same.txt', content: 'second' }, expected)
  });
  revision++;
  current = { mode: 'plan', permission: 'ask' };
  release();
  try {
    await assert.rejects(first, err => err.code === 'POLICY_CHANGED');
    await assert.rejects(second, err => err.code === 'POLICY_CHANGED');
    await assert.rejects(readFile(join(root, 'same.txt')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
