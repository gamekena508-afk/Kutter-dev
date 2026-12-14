import { desktopCapability, fixtureTarget, windowsFixtureAdapter } from '../packages/computer-use/index.mjs';

const grants = { probeToggle: 'allow' };
const port = desktopCapability({ enabled: true, adapter: windowsFixtureAdapter(), parent: grants, grants });
try {
  console.log(JSON.stringify(await port.execute(fixtureTarget, 'probeToggle')));
} catch (error) {
  console.error('UI Automation smoke failed:', error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
