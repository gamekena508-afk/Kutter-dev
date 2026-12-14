import { existsSync } from 'node:fs';

const installedBrowsers = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
];

export function findInstalledBrowser() {
  return installedBrowsers.find(existsSync);
}

export async function launchRestrictedBrowser(chromium, executablePath, allowedOrigin) {
  let parsedOrigin;
  try { parsedOrigin = new URL(allowedOrigin); }
  catch { throw new TypeError('Allowed origin must be a canonical local HTTP origin.'); }
  if (parsedOrigin.protocol !== 'http:' || parsedOrigin.hostname !== '127.0.0.1' ||
      parsedOrigin.username || parsedOrigin.password || parsedOrigin.pathname !== '/' ||
      parsedOrigin.search || parsedOrigin.hash || parsedOrigin.origin !== allowedOrigin ||
      !parsedOrigin.port || Number(parsedOrigin.port) < 1 || Number(parsedOrigin.port) > 65535) {
    throw new TypeError('Allowed origin must be http://127.0.0.1:<port> with no credentials or path.');
  }
  if (!installedBrowsers.includes(executablePath) || !existsSync(executablePath)) {
    throw new TypeError('Browser executable must be an installed, allowlisted Chrome or Edge binary.');
  }
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    chromiumSandbox: true,
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' },
    args: [
      '--no-first-run', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1000, height: 760 },
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const blockedRequests = [];
  await context.routeWebSocket('**/*', socket => socket.close());
  const blockUnlessLocal = async route => {
    const requestUrl = route.request().url();
    if (new URL(requestUrl).origin === allowedOrigin) return route.continue();
    blockedRequests.push(requestUrl);
    return route.abort('blockedbyclient');
  };
  await context.route('http://**/*', blockUnlessLocal);
  await context.route('https://**/*', blockUnlessLocal);
  return { browser, context, blockedRequests, version: browser.version() };
}
