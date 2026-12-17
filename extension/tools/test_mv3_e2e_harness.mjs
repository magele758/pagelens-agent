import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_FIXTURE_PAGES,
  EXTENSION_DIR,
  LOOPBACK_HOST_PATTERN,
  PROFILE_DIR_PREFIX,
  REPO_ROOT,
  assertLoopbackUrl,
  assertReadOnlyHttpMethod,
  assertSafeHostGrant,
  assertSafeProfileDir,
  buildChromiumLaunchOptions,
  createIsolatedWorkDir,
  createStagedLoopbackExtension,
  isExpectedOptionalProbeUrl,
  isRequestAllowedByGuard,
  resolveChromiumExecutable,
  startLocalFixtureServer,
} from '../../scripts/e2e/mv3-harness.mjs';
import { parseCliArgs } from '../../scripts/e2e/run-mv3-e2e.mjs';

test('assertLoopbackUrl allows only local 127.0.0.1 pages and explicitly opted-in own extension pages', () => {
  assert.equal(assertLoopbackUrl('http://127.0.0.1:43210/alpha').hostname, '127.0.0.1');
  assert.equal(
    assertLoopbackUrl('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sidepanel/index.html?mode=tab', {
      allowExtension: true,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }).protocol,
    'chrome-extension:',
  );

  for (const forbidden of [
    'https://seller.tiktokshopglobalselling.com/product/manage',
    'https://agentseller.temu.com/main/authentication',
    'https://seller.shopee.cn/',
    'https://www.xiaohongshu.com/explore',
    'https://example.com/',
    'http://localhost:8080/alpha',
    'https://127.0.0.1:8080/alpha',
    'http://user:pass@127.0.0.1:8080/alpha',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/sidepanel/index.html',
  ]) {
    assert.throws(() => assertLoopbackUrl(forbidden), /Refusing/, `must block ${forbidden}`);
  }

  assert.throws(
    () => assertLoopbackUrl('chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/sidepanel/index.html', {
      allowExtension: true,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }),
    /foreign extension origin/i,
  );
});

test('assertSafeProfileDir enforces isolated temp directory and rejects user browser profiles', () => {
  const safePath = join(tmpdir(), `${PROFILE_DIR_PREFIX}unit-check`, 'profile');
  assert.equal(assertSafeProfileDir(safePath), resolve(safePath));

  const fakeHome = '/Users/devuser';
  for (const dangerous of [
    '',
    fakeHome,
    `${fakeHome}/Library/Application Support/Google/Chrome`,
    `${fakeHome}/Library/Application Support/Google/Chrome/Default`,
    `${fakeHome}/.config/google-chrome`,
    `${fakeHome}/.config/chromium`,
    `${fakeHome}/AppData/Local/Google/Chrome/User Data`,
    join(REPO_ROOT, 'profile'),
    join(tmpdir(), 'unlabeled-chrome-profile'),
  ]) {
    assert.throws(
      () => assertSafeProfileDir(dangerous, { homeDir: fakeHome, tempRoot: tmpdir() }),
      /Refusing|non-empty/,
      `must reject ${dangerous}`,
    );
  }
});

test('assertSafeHostGrant and assertReadOnlyHttpMethod reject broad hosts and write methods', () => {
  assert.equal(assertSafeHostGrant(LOOPBACK_HOST_PATTERN), 'http://127.0.0.1/*');
  for (const pattern of [
    '<all_urls>',
    'http://*/*',
    'https://*/*',
    'http://localhost/*',
    'https://seller.tiktokshopglobalselling.com/*',
    'https://www.xiaohongshu.com/*',
    '',
  ]) {
    assert.throws(() => assertSafeHostGrant(pattern), /Refusing host grant/);
  }

  assert.equal(assertReadOnlyHttpMethod('get'), 'GET');
  assert.equal(assertReadOnlyHttpMethod('HEAD'), 'HEAD');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.throws(() => assertReadOnlyHttpMethod(method), /Refusing mutating HTTP method/);
  }
});

test('network guard and optional probe classifier allow only loopback/extension traffic and known optional probes', () => {
  const extId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const opts = { allowedOrigin: 'http://127.0.0.1:41234', extensionId: extId };

  assert.equal(isRequestAllowedByGuard('http://127.0.0.1:41234/alpha', opts), true);
  assert.equal(isRequestAllowedByGuard(`chrome-extension://${extId}/sidepanel/index.html`, opts), true);
  assert.equal(isRequestAllowedByGuard('about:blank', opts), true);
  assert.equal(isRequestAllowedByGuard('data:text/plain,ok', opts), true);

  for (const blocked of [
    'http://127.0.0.1:9999/other-server',
    'https://api.openai.com/v1/chat/completions',
    'https://seller.tiktokshopglobalselling.com/',
    'https://www.xiaohongshu.com/',
    'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/sw.js',
  ]) {
    assert.equal(isRequestAllowedByGuard(blocked, opts), false, `must block ${blocked}`);
  }

  for (const probe of ['/local-settings.json', '/ui-profile.json', '/flow-release-defaults.json']) {
    assert.equal(isExpectedOptionalProbeUrl(`chrome-extension://${extId}${probe}`, extId), true);
  }
  assert.equal(isExpectedOptionalProbeUrl(`chrome-extension://${extId}/sidepanel/app.js`, extId), false);
  assert.equal(isExpectedOptionalProbeUrl('chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/ui-profile.json', extId), false);
});

test('resolveChromiumExecutable follows env overrides, default Playwright path, and newest cached Chromium revision', () => {
  const existing = new Set([
    '/custom/pw-chrome',
    '/custom/env-chrome',
    '/default/pw-chrome',
    '/Users/tester/Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Users/tester/Library/Caches/ms-playwright/chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Users/tester/Library/Caches/ms-playwright/chromium-1259',
    '/Users/tester/Library/Caches/ms-playwright',
  ]);
  const existsSyncFn = (p) => existing.has(p);
  const readdirSyncFn = () => [
    { name: 'chromium_headless_shell-1300', isDirectory: () => true },
    { name: 'chromium-1208', isDirectory: () => true },
    { name: 'chromium-1259', isDirectory: () => true },
  ];

  assert.deepEqual(
    resolveChromiumExecutable({
      env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '/custom/pw-chrome', CHROME: '/custom/env-chrome' },
      existsSyncFn,
      playwrightExecutablePath: '/default/pw-chrome',
    }),
    { executablePath: '/custom/pw-chrome', source: 'env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH' },
  );

  assert.deepEqual(
    resolveChromiumExecutable({
      env: { CHROME: '/custom/env-chrome' },
      existsSyncFn,
      playwrightExecutablePath: '/default/pw-chrome',
    }),
    { executablePath: '/custom/env-chrome', source: 'env:CHROME' },
  );

  assert.deepEqual(
    resolveChromiumExecutable({
      env: {},
      existsSyncFn,
      playwrightExecutablePath: '/default/pw-chrome',
    }),
    { executablePath: '/default/pw-chrome', source: 'playwright-default' },
  );

  assert.deepEqual(
    resolveChromiumExecutable({
      env: {},
      platform: 'darwin',
      homeDir: '/Users/tester',
      existsSyncFn,
      readdirSyncFn,
      playwrightExecutablePath: '/missing/default-chrome',
    }),
    {
      executablePath: '/Users/tester/Library/Caches/ms-playwright/chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      source: 'playwright-cache:chromium-1259',
    },
  );

  assert.throws(
    () => resolveChromiumExecutable({
      env: { CHROME: '/does/not/exist' },
      existsSyncFn: () => false,
    }),
    /CHROME executable does not exist/,
  );

  assert.throws(
    () => resolveChromiumExecutable({
      env: {},
      platform: 'linux',
      homeDir: '/home/nobody',
      existsSyncFn: () => false,
      playwrightExecutablePath: '/missing/chrome',
    }),
    /No MV3-capable Chromium/,
  );
});

test('buildChromiumLaunchOptions configures MV3 extension flags, --headless=new, and Linux CI sandbox flags', () => {
  const work = createIsolatedWorkDir(`${PROFILE_DIR_PREFIX}opts-`);
  try {
    const headlessOpts = buildChromiumLaunchOptions({
      extensionDir: EXTENSION_DIR,
      userDataDir: work.userDataDir,
      executablePath: '/opt/chromium',
      headless: true,
      platform: 'linux',
      env: { CI: 'true' },
    });
    assert.equal(headlessOpts.headless, false);
    assert.ok(headlessOpts.args.includes('--headless=new'));
    assert.ok(headlessOpts.args.includes(`--load-extension=${EXTENSION_DIR}`));
    assert.ok(headlessOpts.args.includes(`--disable-extensions-except=${EXTENSION_DIR}`));
    assert.ok(headlessOpts.args.includes('--no-sandbox'));
    assert.ok(headlessOpts.args.includes('--disable-dev-shm-usage'));

    const headedOpts = buildChromiumLaunchOptions({
      extensionDir: EXTENSION_DIR,
      userDataDir: work.userDataDir,
      executablePath: '/opt/chromium',
      headless: false,
      platform: 'darwin',
      env: {},
    });
    assert.equal(headedOpts.args.includes('--headless=new'), false);
    assert.equal(headedOpts.args.includes('--no-sandbox'), false);
  } finally {
    work.cleanup();
  }
  assert.equal(existsSync(work.root), false, 'isolated work dir must be removed on cleanup');
});

test('createStagedLoopbackExtension promotes only http://127.0.0.1/* in a temp copy without touching repo manifest', () => {
  const repoManifestPath = join(EXTENSION_DIR, 'manifest.json');
  const beforeRaw = readFileSync(repoManifestPath, 'utf8');
  const beforeManifest = JSON.parse(beforeRaw);

  const staged = createStagedLoopbackExtension({ sourceExtensionDir: EXTENSION_DIR });
  try {
    const stagedManifest = JSON.parse(readFileSync(join(staged.stagedDir, 'manifest.json'), 'utf8'));
    assert.ok(stagedManifest.host_permissions.includes(LOOPBACK_HOST_PATTERN));
    assert.equal(stagedManifest.host_permissions.length, beforeManifest.host_permissions.length + 1);
    assert.deepEqual(stagedManifest.permissions, beforeManifest.permissions);
    assert.equal(existsSync(join(staged.stagedDir, 'tools')), false, 'test files are excluded from staged extension');
    assert.equal(readFileSync(repoManifestPath, 'utf8'), beforeRaw, 'repo manifest.json must remain untouched');
  } finally {
    staged.cleanup();
  }
  assert.equal(existsSync(staged.stageRoot), false, 'staged temp directory must be removed on cleanup');
});

test('startLocalFixtureServer serves offline 127.0.0.1 pages and rejects mutating HTTP methods', async () => {
  const fixture = await startLocalFixtureServer();
  try {
    assert.match(fixture.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

    const alphaRes = await fetch(fixture.url('/alpha'));
    assert.equal(alphaRes.status, 200);
    const alphaHtml = await alphaRes.text();
    assert.ok(alphaHtml.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title));
    assert.ok(alphaHtml.includes(DEFAULT_FIXTURE_PAGES['/alpha'].marker));

    const betaRes = await fetch(fixture.url('/beta'));
    assert.equal(betaRes.status, 200);
    const betaHtml = await betaRes.text();
    assert.ok(betaHtml.length > alphaHtml.length, 'Beta body should be longer than Alpha for length-diff assertions');

    const postRes = await fetch(fixture.url('/alpha'), { method: 'POST', body: 'blocked' });
    assert.equal(postRes.status, 405, 'mutating POST must be rejected by read-only fixture server');

    const missingRes = await fetch(fixture.url('/does-not-exist'));
    assert.equal(missingRes.status, 404);
  } finally {
    await fixture.close();
  }
});

test('parseCliArgs handles --output, --headed, --headless, and MV3_E2E_HEADED env', () => {
  assert.deepEqual(parseCliArgs([], {}), { outputDir: '', headless: true });
  assert.deepEqual(parseCliArgs(['--output', '/tmp/mv3-out'], {}), {
    outputDir: resolve('/tmp/mv3-out'),
    headless: true,
  });
  assert.deepEqual(parseCliArgs(['--headed'], {}), { outputDir: '', headless: false });
  assert.deepEqual(parseCliArgs([], { MV3_E2E_HEADED: '1' }), { outputDir: '', headless: false });
  assert.deepEqual(parseCliArgs(['--headless'], { MV3_E2E_HEADED: '1' }), { outputDir: '', headless: true });
});

test('package.json, MV3 E2E workflow, and native acceptance doc satisfy repo conventions', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.devDependencies?.['playwright-core'], 'string');
  assert.match(pkg.scripts?.['test:e2e:mv3'] || '', /bundle-agent-loop\.mjs.*scripts\/e2e\/run-mv3-e2e\.mjs/);

  const workflowPath = join(REPO_ROOT, '.github/workflows/mv3-e2e.yml');
  assert.equal(existsSync(workflowPath), true, '.github/workflows/mv3-e2e.yml must exist');
  const workflow = readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.match(workflow, /^concurrency:/m);
  assert.match(workflow, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  assert.match(workflow, /uses:\s*actions\/checkout@v7\b/);
  assert.match(workflow, /uses:\s*actions\/setup-node@v7\b/);
  assert.match(workflow, /uses:\s*actions\/upload-artifact@v7\b/);
  assert.match(workflow, /node-version:\s*22\b/);
  assert.match(workflow, /retention-days:\s*7\b/);
  assert.match(workflow, /npm run test:e2e:mv3/);

  const docPath = join(REPO_ROOT, 'docs/mv3-native-acceptance.md');
  assert.equal(existsSync(docPath), true, 'docs/mv3-native-acceptance.md must exist');
  const doc = readFileSync(docPath, 'utf8');
  for (const requiredRef of [
    'chrome.sidePanel',
    '#btn-library-pick',
    '#btn-skills-pick',
    'com.pagelens.agent.host',
    '用 PageLens 问选区',
    '剪藏到 PageLens 智库',
  ]) {
    assert.ok(doc.includes(requiredRef), `docs/mv3-native-acceptance.md must cover ${requiredRef}`);
  }
});
