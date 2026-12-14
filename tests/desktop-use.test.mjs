import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopCapability, fixtureTarget } from '../packages/computer-use/index.mjs';
import { FakeDesktopAdapter } from '../packages/computer-use/fake.mjs';
const allow = { inspect: 'allow', probeToggle: 'allow' };

test('desktop use defaults off, requires explicit grants on both levels and a fixture target', async () => {
  const adapter = new FakeDesktopAdapter();
  for (const options of [{}, { enabled: 'true' }, { enabled: true, parent: {} },
    { enabled: true, parent: { probeToggle: 'deny' } }, { enabled: true, grants: { probeToggle: 'ask' } },
    { enabled: true, grants: { probeToggle: true } }, { enabled: true, parent: Object.create(allow) }]) {
    const port = desktopCapability({ adapter, parent: allow, grants: allow, ...options });
    await assert.rejects(port.execute(fixtureTarget, 'probeToggle'), /denied/);
  }
  const port = desktopCapability({ adapter, parent: allow, grants: allow, enabled: true });
  await assert.rejects(port.execute('foreground', 'probeToggle'), /denied/);
  await assert.rejects(port.execute(fixtureTarget, 'sendKeys'), /denied/);
  assert.deepEqual(adapter.calls, []);
});

test('fake UIA port inspects and verifies a reversible toggle from either initial state', async () => {
  for (const initial of [true, false]) {
    const adapter = new FakeDesktopAdapter(initial);
    const port = desktopCapability({ adapter, enabled: true, parent: allow, grants: allow });
    assert.equal((await port.execute(fixtureTarget, 'inspect')).after, initial);
    assert.deepEqual(await port.execute(fixtureTarget, 'probeToggle'), {
      target: fixtureTarget, action: 'probeToggle', before: initial, changed: !initial, after: initial,
    });
    assert.equal(adapter.checked, initial);
    assert.deepEqual(adapter.calls, ['inspect', 'probeToggle']);
  }
});

test('desktop port rejects ineffective action, missing evidence or failed restoration', async () => {
  for (const evidence of [{}, { before: false, after: false }, { before: false, changed: true, after: true }]) {
    const port = desktopCapability({ enabled: true, parent: allow, grants: allow, adapter: { perform: () => evidence } });
    await assert.rejects(port.execute(fixtureTarget, 'probeToggle'), /Unverified/);
  }
});
