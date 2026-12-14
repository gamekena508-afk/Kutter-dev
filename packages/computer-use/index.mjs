import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inheritedDecision } from '@kutter/policy';

const runFile = promisify(execFile);
export const fixtureTarget = 'kutter.fixture.checkbox';
const actions = Object.freeze(['inspect', 'probeToggle']);

/**
 * Composition root supplies trusted adapters and grants. Callers can request
 * a named operation on the single fixture, never a PID, HWND or input event.
 * Adapter port: perform(action) -> { before, changed?, after } (booleans).
 */
export function desktopCapability({ enabled = false, adapter, parent = {}, grants = {} } = {}) {
  const decision = (rules, action) =>
    rules && Object.hasOwn(rules, action) && ['allow', 'ask', 'deny'].includes(rules[action])
      ? rules[action] : 'ask';
  const allowed = new Set(actions.filter(action =>
    inheritedDecision(decision(parent, action), decision(grants, action)) === 'allow'));
  return Object.freeze({
    async execute(target, action) {
      if (enabled !== true || target !== fixtureTarget || !allowed.has(action)) {
        throw new Error('Desktop action denied');
      }
      const result = await adapter.perform(action);
      if (typeof result?.before !== 'boolean' || result.after !== result.before ||
          (action === 'probeToggle' && result.changed !== !result.before)) {
        throw new Error('Unverified desktop fixture state');
      }
      return Object.freeze({ target, action, before: result.before, after: result.after,
        ...(action === 'probeToggle' && { changed: result.changed }) });
    },
  });
}

export function windowsFixtureAdapter() {
  return Object.freeze({
    async perform(action) {
      if (process.platform !== 'win32' || !actions.includes(action)) {
        throw new Error('Unsupported Windows fixture operation');
      }
      const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = join(import.meta.dirname, 'uia-fixture.ps1');
      const { stdout } = await runFile(shell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', script, action],
        { windowsHide: true, timeout: 20000, maxBuffer: 16384,
          env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } });
      return JSON.parse(stdout.trim());
    },
  });
}
