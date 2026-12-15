import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const EXTENSION_DIR = resolve(REPO_ROOT, 'extension');
export const AGENT_LOOP_BUNDLE = resolve(EXTENSION_DIR, 'vendor/agent-loop-mini.mjs');

export const ALLOWED_LOOPBACK_HOST = '127.0.0.1';
export const LOOPBACK_HOST_PATTERN = 'http://127.0.0.1/*';
export const PROFILE_DIR_PREFIX = 'pagelens-mv3-e2e-';

const EXPECTED_OPTIONAL_EXTENSION_PROBES = new Set([
  '/local-settings.json',
  '/ui-profile.json',
  '/flow-release-defaults.json',
]);

const FORBIDDEN_PROFILE_FRAGMENTS = [
  'library/application support/google/chrome',
  'library/application support/chromium',
  'library/application support/microsoft edge',
  'library/application support/bravesoftware',
  '.config/google-chrome',
  '.config/chromium',
  '.config/microsoft-edge',
  '.config/bravesoftware',
  'appdata/local/google/chrome',
  'appdata/local/chromium',
  'appdata/local/microsoft/edge',
];

function normalizedLowerPath(targetPath) {
  return normalize(resolve(String(targetPath || ''))).replaceAll('\\', '/').toLowerCase();
}

function isPathInside(childPath, parentPath) {
  const child = resolve(childPath);
  const parent = resolve(parentPath);
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

/**
 * Safety guard: only allow offline loopback `http://127.0.0.1:<port>/...` URLs
 * (or the loaded extension's own `chrome-extension://<id>/...` URLs when opted in).
 */
export function assertLoopbackUrl(rawUrl, { allowExtension = false, extensionId = '' } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error(`Refusing invalid E2E URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'chrome-extension:') {
    if (!allowExtension) {
      throw new Error(`Refusing extension URL where loopback HTTP page is required: ${rawUrl}`);
    }
    if (extensionId && parsed.host !== extensionId) {
      throw new Error(`Refusing foreign extension origin ${parsed.host}; expected ${extensionId}`);
    }
    return parsed;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== ALLOWED_LOOPBACK_HOST) {
    throw new Error(
      `Refusing non-loopback E2E target "${rawUrl}". Only local http://127.0.0.1 offline fixture URLs are allowed.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing credentials in E2E URL: ${rawUrl}`);
  }
  return parsed;
}

/**
 * Safety guard: Chromium must ONLY use a dedicated ephemeral temp profile directory,
 * never the developer's real Chrome/Chromium user profile.
 */
export function assertSafeProfileDir(dirPath, { homeDir = homedir(), tempRoot = tmpdir() } = {}) {
  const raw = String(dirPath || '').trim();
  if (!raw) throw new Error('Isolated Chromium userDataDir must be a non-empty path.');
  const resolvedDir = resolve(raw);
  const lower = normalizedLowerPath(resolvedDir);

  if (homeDir && resolve(homeDir) === resolvedDir) {
    throw new Error(`Refusing home directory as Chromium userDataDir: ${resolvedDir}`);
  }
  for (const fragment of FORBIDDEN_PROFILE_FRAGMENTS) {
    if (lower.includes(fragment)) {
      throw new Error(`Refusing browser user profile directory as E2E userDataDir: ${resolvedDir}`);
    }
  }
  const allowedRoots = [resolve(tempRoot), resolve('/tmp')];
  if (process.platform === 'darwin') allowedRoots.push(resolve('/private/tmp'), resolve('/private/var/folders'));
  const insideTemp = allowedRoots.some((root) => isPathInside(resolvedDir, root));
  if (!insideTemp) {
    throw new Error(
      `Refusing non-temporary Chromium userDataDir "${resolvedDir}". Profile must live under temp root (${tempRoot}).`,
    );
  }
  if (!lower.includes(PROFILE_DIR_PREFIX)) {
    throw new Error(
      `Refusing unlabeled Chromium userDataDir "${resolvedDir}". Expected isolated prefix "${PROFILE_DIR_PREFIX}".`,
    );
  }
  return resolvedDir;
}

// Safety guard: staged manifest host grants may ONLY promote loopback 127.0.0.1.
export function assertSafeHostGrant(pattern) {
  const value = String(pattern || '').trim();
  if (value !== LOOPBACK_HOST_PATTERN) {
    throw new Error(
      `Refusing host grant "${value}". E2E staging may only grant loopback "${LOOPBACK_HOST_PATTERN}".`,
    );
  }
  return value;
}

/**
 * Safety guard: local E2E fixture server only accepts read-only HTTP methods.
 */
export function assertReadOnlyHttpMethod(method) {
  const upper = String(method || '').toUpperCase();
  if (upper !== 'GET' && upper !== 'HEAD') {
    throw new Error(`Refusing mutating HTTP method "${upper}" in offline read-only E2E fixture server.`);
  }
  return upper;
}

export function isExpectedOptionalProbeUrl(url, extensionId = '') {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'chrome-extension:') return false;
    if (extensionId && parsed.host !== extensionId) return false;
    return EXPECTED_OPTIONAL_EXTENSION_PROBES.has(parsed.pathname);
  } catch {
    return false;
  }
}

export function isRequestAllowedByGuard(rawUrl, { allowedOrigin, extensionId }) {
  const value = String(rawUrl || '');
  if (value === 'about:blank' || value.startsWith('data:') || value.startsWith('blob:')) return true;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol === 'chrome-extension:') {
    return !extensionId || parsed.host === extensionId;
  }
  if (parsed.protocol === 'http:' && parsed.hostname === ALLOWED_LOOPBACK_HOST) {
    if (!allowedOrigin) return true;
    return parsed.origin === allowedOrigin;
  }
  return false;
}

function findCachedPlaywrightChromium({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
} = {}) {
  const cacheDirs = [];
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    cacheDirs.push(resolve(env.PLAYWRIGHT_BROWSERS_PATH));
  }
  if (platform === 'darwin') {
    cacheDirs.push(join(homeDir, 'Library', 'Caches', 'ms-playwright'));
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    cacheDirs.push(join(localAppData, 'ms-playwright'));
  } else {
    cacheDirs.push(join(homeDir, '.cache', 'ms-playwright'));
  }

  for (const cacheDir of cacheDirs) {
    if (!existsSyncFn(cacheDir)) continue;
    let entries = [];
    try {
      entries = readdirSyncFn(cacheDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const revisions = entries
      .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
      .map((entry) => ({ name: entry.name, rev: Number(entry.name.slice('chromium-'.length)) }))
      .sort((a, b) => b.rev - a.rev);

    for (const { name } of revisions) {
      const base = join(cacheDir, name);
      const candidates = platform === 'darwin'
        ? [
            join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            join(base, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          ]
        : platform === 'win32'
          ? [join(base, 'chrome-win', 'chrome.exe'), join(base, 'chrome-win64', 'chrome.exe')]
          : [join(base, 'chrome-linux', 'chrome'), join(base, 'chrome-linux64', 'chrome')];

      for (const candidate of candidates) {
        if (existsSyncFn(candidate)) return { executablePath: candidate, source: `playwright-cache:${name}` };
      }
    }
  }
  return null;
}

export function resolveChromiumExecutable({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
  playwrightExecutablePath = '',
} = {}) {
  const fromPlaywrightEnv = String(env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '').trim();
  if (fromPlaywrightEnv) {
    if (!existsSyncFn(fromPlaywrightEnv)) {
      throw new Error(`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist: ${fromPlaywrightEnv}`);
    }
    return { executablePath: fromPlaywrightEnv, source: 'env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH' };
  }

  const fromChromeEnv = String(env.CHROME || '').trim();
  if (fromChromeEnv) {
    if (!existsSyncFn(fromChromeEnv)) {
      throw new Error(`CHROME executable does not exist: ${fromChromeEnv}`);
    }
    return { executablePath: fromChromeEnv, source: 'env:CHROME' };
  }

  let defaultPwPath = playwrightExecutablePath;
  if (!defaultPwPath) {
    try {
      defaultPwPath = chromium.executablePath();
    } catch {
      defaultPwPath = '';
    }
  }
  if (defaultPwPath && existsSyncFn(defaultPwPath)) {
    return { executablePath: defaultPwPath, source: 'playwright-default' };
  }

  const cached = findCachedPlaywrightChromium({ env, platform, homeDir, existsSyncFn, readdirSyncFn });
  if (cached) return cached;

  const systemCandidates = platform === 'darwin'
    ? [
        '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : platform === 'linux'
      ? [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome-for-testing',
        ]
      : [];

  for (const candidate of systemCandidates) {
    if (existsSyncFn(candidate)) return { executablePath: candidate, source: 'system-chromium' };
  }

  throw new Error(
    'No MV3-capable Chromium / Chrome for Testing binary found. '
    + 'Run `npx playwright-core install chromium` or set CHROME / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.',
  );
}

export function buildChromiumLaunchOptions({
  extensionDir,
  userDataDir,
  executablePath,
  headless = true,
  env = process.env,
  platform = process.platform,
  tempRoot = tmpdir(),
  homeDir = homedir(),
  skipDirExistenceCheck = false,
} = {}) {
  const safeProfile = assertSafeProfileDir(userDataDir, { homeDir, tempRoot });
  const resolvedExt = resolve(String(extensionDir || ''));
  if (!skipDirExistenceCheck) {
    const manifestFile = join(resolvedExt, 'manifest.json');
    if (!existsSync(manifestFile)) {
      throw new Error(`Extension manifest.json not found at ${manifestFile}`);
    }
  }

  const args = [
    `--disable-extensions-except=${resolvedExt}`,
    `--load-extension=${resolvedExt}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  if (headless) {
    // Full Chromium new headless supports MV3 extensions and native chrome.sidePanel.
    // Playwright's own `headless: true` switches to chromium_headless_shell, which lacks extensions.
    args.unshift('--headless=new');
  }
  if (platform === 'linux' && (env.CI || env.RUNNER_ENVIRONMENT === 'github-hosted')) {
    args.push('--no-sandbox', '--disable-dev-shm-usage');
  }

  return {
    executablePath,
    headless: false,
    args,
    viewport: { width: 1280, height: 800 },
    userDataDir: safeProfile,
  };
}

export function createIsolatedWorkDir(prefix = PROFILE_DIR_PREFIX, tempRoot = tmpdir()) {
  const safePrefix = String(prefix || PROFILE_DIR_PREFIX).startsWith(PROFILE_DIR_PREFIX)
    ? prefix
    : `${PROFILE_DIR_PREFIX}${prefix}`;
  const root = mkdtempSync(join(resolve(tempRoot), safePrefix));
  const userDataDir = join(root, 'profile');
  mkdirSync(userDataDir, { recursive: true });
  assertSafeProfileDir(userDataDir, { tempRoot });
  return {
    root,
    userDataDir,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// Stages a temporary unpacked copy of `extension/` where ONLY loopback `127.0.0.1`
// (strictly a subset of PageLens's declared optional_host_permissions) is promoted
// to install-time host_permissions so headless Chromium can verify real chrome.tabs
// title/URL binding and chrome.scripting.executeScript DOM extraction without
// modifying the repository's extension/manifest.json or clicking OS permission dialogs.
export function createStagedLoopbackExtension({
  sourceExtensionDir = EXTENSION_DIR,
  tempRoot = tmpdir(),
  loopbackHostPattern = LOOPBACK_HOST_PATTERN,
} = {}) {
  assertSafeHostGrant(loopbackHostPattern);
  const resolvedSource = resolve(sourceExtensionDir);
  const srcManifestPath = join(resolvedSource, 'manifest.json');
  if (!existsSync(srcManifestPath)) {
    throw new Error(`Source extension manifest missing: ${srcManifestPath}`);
  }

  const stageRoot = mkdtempSync(join(resolve(tempRoot), `${PROFILE_DIR_PREFIX}stage-`));
  const stagedDir = join(stageRoot, 'extension');
  cpSync(resolvedSource, stagedDir, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(resolvedSource.length).replaceAll('\\', '/');
      if (rel === '/tools' || rel.startsWith('/tools/')) return false;
      return true;
    },
  });

  const stagedManifestPath = join(stagedDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(stagedManifestPath, 'utf8'));
  const optionalHosts = Array.isArray(manifest.optional_host_permissions) ? manifest.optional_host_permissions : [];
  if (!optionalHosts.includes('http://*/*')) {
    rmSync(stageRoot, { recursive: true, force: true });
    throw new Error('Source manifest.json does not declare http://*/* in optional_host_permissions.');
  }

  const currentHosts = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  if (!currentHosts.includes(loopbackHostPattern)) {
    manifest.host_permissions = [...currentHosts, loopbackHostPattern];
  }
  writeFileSync(stagedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    stageRoot,
    stagedDir,
    addedHostPermissions: [loopbackHostPattern],
    cleanup() {
      rmSync(stageRoot, { recursive: true, force: true });
    },
  };
}

export const DEFAULT_FIXTURE_PAGES = Object.freeze({
  '/alpha': {
    title: 'Alpha 离线架构笔记',
    heading: 'Alpha 本地回环测试文档',
    marker: 'ALPHA_OFFLINE_MARKER_01',
    paragraphs: [
      '这是专供 PageLens MV3 E2E 测试使用的第一篇离线模拟文章，运行在 127.0.0.1 本地回环地址。',
      '正文包含可验证的唯一标识 ALPHA_OFFLINE_MARKER_01，用于确认 chrome.scripting.executeScript 真实提取了正文内容。',
    ],
  },
  '/beta': {
    title: 'Beta 并发隔离手册',
    heading: 'Beta 标签切换与重新挂载验证页',
    marker: 'BETA_OFFLINE_MARKER_02',
    paragraphs: [
      '这是第二篇离线模拟文档，故意设计为比 Alpha 更长的正文结构，以便区分页面上下文提取字数变化。',
      '当原生侧栏在同窗口从 Alpha 切换到 Beta 时，chrome.tabs.onActivated 应自动触发 refreshTab 并更新绑定标题与摘要信息。',
      '如果在侧栏点击清除上下文后再切回其他标签，状态机应清掉 dismissedPage 并重新挂载新标签的正文包。',
      '唯一校验标识：BETA_OFFLINE_MARKER_02，绝不访问任何外部商业站点或真实账号。',
    ],
  },
  '/gamma': {
    title: 'Gamma 窗口二号基准页',
    heading: 'Gamma 独立浏览器窗口初始页面',
    marker: 'GAMMA_OFFLINE_MARKER_03',
    paragraphs: [
      '这是打开在独立浏览器窗口 B 中的第一篇离线文档，用于校验跨窗口侧栏上下文隔离。',
      '窗口 B 的原生侧栏应只绑定窗口 B 自己的活动标签 Gamma，而不能干扰窗口 A 的标签绑定与会话指针。',
      '唯一校验标识：GAMMA_OFFLINE_MARKER_03。',
    ],
  },
  '/delta': {
    title: 'Delta 窗口二号切换页',
    heading: 'Delta 跨窗口隔离对照页面',
    marker: 'DELTA_OFFLINE_MARKER_04',
    paragraphs: [
      '这是窗口 B 内用于触发标签切换的第二篇离线文档，内容长度与 Gamma 及 Alpha 均明显不同。',
      '在窗口 B 从 Gamma 切到 Delta 后，只有窗口 B 的侧栏应刷新到 Delta，窗口 A 侧栏必须保持原绑定不动。',
      '同时在专注模式独立标签页的页面选择器中，应清晰按当前窗口与其他窗口分组列出所有离线 127.0.0.1 标签。',
      '此外，本页面还可验证独立专注模式显式绑定跨窗口标签后，常规标签切换不会篡改已固定目标。',
      '唯一校验标识：DELTA_OFFLINE_MARKER_04。',
    ],
  },
});

function renderFixtureHtml(spec) {
  const body = spec.paragraphs.map((line) => `<p>${line}</p>`).join('\n      ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
</head>
<body>
  <main data-e2e-marker="${spec.marker}">
    <article>
      <h1>${spec.heading}</h1>
      ${body}
    </article>
  </main>
</body>
</html>`;
}

export async function startLocalFixtureServer(pages = DEFAULT_FIXTURE_PAGES) {
  const requests = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', `http://${ALLOWED_LOOPBACK_HOST}`).pathname;
    requests.push({ method: req.method, pathname, at: Date.now() });
    try {
      assertReadOnlyHttpMethod(req.method);
    } catch {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Method Not Allowed');
      return;
    }
    const spec = pages[pathname];
    if (!spec) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    const html = renderFixtureHtml(spec);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(html);
  });

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, ALLOWED_LOOPBACK_HOST, ok);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://${ALLOWED_LOOPBACK_HOST}:${port}`;
  assertLoopbackUrl(baseUrl);

  return {
    server,
    port,
    baseUrl,
    requests,
    url(pathname) {
      const full = `${baseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
      assertLoopbackUrl(full);
      return full;
    },
    async close() {
      await new Promise((done) => server.close(() => done()));
    },
  };
}

export function createErrorTracker({ extensionId = '' } = {}) {
  const consoleErrors = [];
  const unexpectedConsoleErrors = [];
  const expectedOptionalProbeErrors = [];
  const pageErrors = [];
  const swErrors = [];
  const blockedExternalRequests = [];

  function recordConsoleError(entry) {
    consoleErrors.push(entry);
    const isOptionalProbe = entry.text.includes('ERR_FILE_NOT_FOUND')
      && isExpectedOptionalProbeUrl(entry.url || '', extensionId);
    if (isOptionalProbe) expectedOptionalProbeErrors.push(entry);
    else unexpectedConsoleErrors.push(entry);
  }

  function attachPage(page, label = '') {
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const loc = msg.location?.() || {};
      recordConsoleError({
        source: label || page.url() || 'page',
        text: msg.text(),
        url: loc.url || '',
        lineNumber: loc.lineNumber ?? null,
      });
    });
    page.on('pageerror', (err) => {
      pageErrors.push({
        source: label || page.url() || 'page',
        message: err?.message || String(err),
        stack: err?.stack || '',
      });
    });
  }

  function recordSwError(entry) {
    swErrors.push(entry);
  }

  function recordBlockedExternal(url) {
    blockedExternalRequests.push({ url, at: Date.now() });
  }

  function snapshot() {
    return {
      consoleErrors: [...consoleErrors],
      unexpectedConsoleErrors: [...unexpectedConsoleErrors],
      expectedOptionalProbeErrors: [...expectedOptionalProbeErrors],
      pageErrors: [...pageErrors],
      swErrors: [...swErrors],
      blockedExternalRequests: [...blockedExternalRequests],
    };
  }

  return {
    attachPage,
    recordConsoleError,
    recordSwError,
    recordBlockedExternal,
    snapshot,
  };
}

export async function installNetworkSafetyGuard(context, { allowedOrigin = '', extensionId = '', tracker = null } = {}) {
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (isRequestAllowedByGuard(url, { allowedOrigin, extensionId })) {
      await route.continue();
      return;
    }
    tracker?.recordBlockedExternal(url);
    await route.abort('blockedbyclient');
  });
}

export async function attachToCdpTarget(browserCdp, targetId, { tracker = null, label = 'cdp-target', isServiceWorker = false } = {}) {
  const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: false });
  let nextId = 1;
  const pending = new Map();

  const onMessage = (event) => {
    if (event.sessionId !== sessionId) return;
    let payload;
    try {
      payload = JSON.parse(event.message);
    } catch {
      return;
    }
    if (payload.id != null && pending.has(payload.id)) {
      const { resolve: ok, reject: fail, timer } = pending.get(payload.id);
      clearTimeout(timer);
      pending.delete(payload.id);
      if (payload.error) fail(new Error(payload.error.message || JSON.stringify(payload.error)));
      else ok(payload.result);
      return;
    }
    if (!tracker) return;
    if (payload.method === 'Runtime.exceptionThrown') {
      const details = payload.params?.exceptionDetails || {};
      const message = details.exception?.description || details.text || 'Uncaught exception';
      if (isServiceWorker) tracker.recordSwError({ source: label, message, url: details.url || '' });
      else tracker.recordConsoleError({ source: label, text: `exceptionThrown: ${message}`, url: details.url || '' });
    } else if (payload.method === 'Log.entryAdded') {
      const entry = payload.params?.entry;
      if (entry?.level === 'error') {
        const record = { source: label, text: entry.text || 'Log error', url: entry.url || '' };
        if (isServiceWorker) tracker.recordSwError(record);
        else tracker.recordConsoleError(record);
      }
    } else if (payload.method === 'Runtime.consoleAPICalled' && payload.params?.type === 'error') {
      const text = (payload.params?.args || [])
        .map((arg) => arg.value ?? arg.description ?? '')
        .filter(Boolean)
        .join(' ');
      const topFrame = payload.params?.stackTrace?.callFrames?.[0];
      const record = { source: label, text: text || 'console.error', url: topFrame?.url || '' };
      if (isServiceWorker) tracker.recordSwError(record);
      else tracker.recordConsoleError(record);
    }
  };

  browserCdp.on('Target.receivedMessageFromTarget', onMessage);

  function send(method, params = {}, timeoutMs = 10_000) {
    return new Promise((ok, fail) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(new Error(`CDP ${method} timed out after ${timeoutMs}ms on ${label}`));
      }, timeoutMs);
      pending.set(id, { resolve: ok, reject: fail, timer });
      browserCdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      }).catch((err) => {
        clearTimeout(timer);
        pending.delete(id);
        fail(err);
      });
    });
  }

  await send('Runtime.enable').catch(() => {});
  await send('Log.enable').catch(() => {});

  return {
    targetId,
    sessionId,
    send,
    async evaluate(fnOrExpr, arg, timeoutMs = 10_000) {
      const expression = typeof fnOrExpr === 'function'
        ? `(${fnOrExpr.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`
        : String(fnOrExpr);
      const res = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      }, timeoutMs);
      if (res?.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
        throw new Error(`CDP evaluate error on ${label}: ${desc}`);
      }
      return res?.result?.value;
    },
    async screenshot(filePath) {
      const res = await send('Page.captureScreenshot', { format: 'png' }, 10_000);
      if (!res?.data) return null;
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, Buffer.from(res.data, 'base64'));
      return filePath;
    },
    async detach() {
      browserCdp.off('Target.receivedMessageFromTarget', onMessage);
      for (const { timer, reject: fail } of pending.values()) {
        clearTimeout(timer);
        fail(new Error(`Detached from ${label}`));
      }
      pending.clear();
      await browserCdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    },
  };
}

export async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await delay(intervalMs);
  }
  const suffix = lastError ? `: ${lastError.message || lastError}` : '';
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

export async function launchMv3ExtensionContext({
  extensionDir = EXTENSION_DIR,
  headless = true,
  allowedOrigin = '',
  env = process.env,
  platform = process.platform,
} = {}) {
  if (!existsSync(AGENT_LOOP_BUNDLE) || statSync(AGENT_LOOP_BUNDLE).size === 0) {
    throw new Error(`Missing bundled agent loop at ${AGENT_LOOP_BUNDLE}. Run \`npm run bundle:agent-loop\` first.`);
  }
  const resolvedBrowser = resolveChromiumExecutable({ env, platform });
  const work = createIsolatedWorkDir(PROFILE_DIR_PREFIX);
  const launchOpts = buildChromiumLaunchOptions({
    extensionDir,
    userDataDir: work.userDataDir,
    executablePath: resolvedBrowser.executablePath,
    headless,
    env,
    platform,
  });

  let context = null;
  let browserCdp = null;
  let swCdp = null;
  try {
    context = await chromium.launchPersistentContext(work.userDataDir, {
      executablePath: launchOpts.executablePath,
      headless: launchOpts.headless,
      args: launchOpts.args,
      viewport: launchOpts.viewport,
    });

    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker', { timeout: 20_000 });
    }
    const swUrl = serviceWorker.url();
    const extensionId = new URL(swUrl).host;
    if (!/^[a-p]{32}$/.test(extensionId)) {
      throw new Error(`Unexpected MV3 extension ID "${extensionId}" from Service Worker URL ${swUrl}`);
    }

    const tracker = createErrorTracker({ extensionId });
    for (const page of context.pages()) tracker.attachPage(page);
    context.on('page', (page) => tracker.attachPage(page));
    await installNetworkSafetyGuard(context, { allowedOrigin, extensionId, tracker });

    browserCdp = await context.browser().newBrowserCDPSession();
    const { targetInfos } = await browserCdp.send('Target.getTargets');
    const swTarget = targetInfos.find((t) => t.type === 'service_worker' && t.url === swUrl);
    if (swTarget) {
      swCdp = await attachToCdpTarget(browserCdp, swTarget.targetId, {
        tracker,
        label: 'service-worker',
        isServiceWorker: true,
      });
    }

    return {
      context,
      serviceWorker,
      extensionId,
      swUrl,
      browserCdp,
      tracker,
      workDir: work.root,
      userDataDir: work.userDataDir,
      chromiumExecutable: resolvedBrowser.executablePath,
      chromiumSource: resolvedBrowser.source,
      async close() {
        if (swCdp) await swCdp.detach().catch(() => {});
        if (browserCdp) await browserCdp.detach().catch(() => {});
        if (context) await context.close().catch(() => {});
        work.cleanup();
      },
    };
  } catch (err) {
    if (swCdp) await swCdp.detach().catch(() => {});
    if (browserCdp) await browserCdp.detach().catch(() => {});
    if (context) await context.close().catch(() => {});
    work.cleanup();
    if (/serviceworker/i.test(err?.message || '')) {
      throw new Error(
        `MV3 Service Worker did not register (${err.message}). `
        + `Browser=${resolvedBrowser.executablePath} (${resolvedBrowser.source}). `
        + 'Note: branded Google Chrome 137+ disabled --load-extension; use Chrome for Testing / Chromium.',
      );
    }
    throw err;
  }
}

export async function openNativeSidePanel({
  gesturePage,
  browserCdp,
  extensionId,
  windowId,
  tracker = null,
  excludeTargetIds = new Set(),
}) {
  const buttonId = `__e2e_open_sp_${windowId}_${Date.now()}`;
  const resultVar = `__e2e_sp_res_${windowId}`;
  await gesturePage.evaluate(({ id, winId, resVar }) => {
    delete window[resVar];
    const btn = document.createElement('button');
    btn.id = id;
    btn.type = 'button';
    btn.textContent = `Open SidePanel ${winId}`;
    btn.style.cssText = 'position:fixed;top:4px;left:4px;z-index:2147483647;';
    btn.addEventListener('click', async () => {
      try {
        await chrome.sidePanel.open({ windowId: winId });
        window[resVar] = { ok: true };
      } catch (error) {
        window[resVar] = { ok: false, error: error?.message || String(error) };
      }
    }, { once: true });
    document.body.appendChild(btn);
  }, { id: buttonId, winId: windowId, resVar: resultVar });

  await gesturePage.click(`#${buttonId}`);
  await gesturePage.waitForFunction((resVar) => window[resVar] !== undefined, resultVar, { timeout: 10_000 });
  const openRes = await gesturePage.evaluate(({ id, resVar }) => {
    document.getElementById(id)?.remove();
    return window[resVar];
  }, { id: buttonId, resVar: resultVar });
  if (!openRes?.ok) {
    throw new Error(`chrome.sidePanel.open({ windowId: ${windowId} }) failed: ${openRes?.error || 'unknown'}`);
  }

  const expectedUrl = `chrome-extension://${extensionId}/sidepanel/index.html`;
  const attached = await waitUntil(async () => {
    const { targetInfos } = await browserCdp.send('Target.getTargets');
    const candidates = targetInfos.filter((t) => t.url === expectedUrl && !excludeTargetIds.has(t.targetId));
    for (const candidate of candidates) {
      let handle = null;
      try {
        handle = await attachToCdpTarget(browserCdp, candidate.targetId, {
          tracker,
          label: `sidepanel-win-${windowId}`,
        });
        const info = await handle.evaluate(() => ({
          wired: document.documentElement.dataset.pagelensWired === '1',
          surface: document.documentElement.dataset.surface || '',
          windowId: document.getElementById('window-mail')?.dataset?.windowId || '',
        }));
        if (info?.wired && info.surface === 'sidepanel' && info.windowId === String(windowId)) {
          return handle;
        }
        await handle.detach();
      } catch {
        if (handle) await handle.detach().catch(() => {});
      }
    }
    return null;
  }, { timeoutMs: 15_000, intervalMs: 150, label: `native sidepanel for window ${windowId}` });

  return attached;
}
