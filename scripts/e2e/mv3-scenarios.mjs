import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  DEFAULT_FIXTURE_PAGES,
  EXTENSION_DIR,
  LOOPBACK_HOST_PATTERN,
  assertLoopbackUrl,
  createStagedLoopbackExtension,
  launchMv3ExtensionContext,
  openNativeSidePanel,
  startLocalFixtureServer,
  waitUntil,
} from './mv3-harness.mjs';

function parseCharCount(noteText) {
  const match = String(noteText || '').match(/(\d+)\s*字/);
  return match ? Number(match[1]) : 0;
}

function buildOfflineModelSettings(port) {
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  assertLoopbackUrl(baseUrl);
  return {
    textProviders: [
      {
        id: 'e2e-loopback',
        name: 'Offline Loopback Mock',
        baseUrl,
        apiKey: 'e2e-offline-placeholder',
        models: [{ id: 'offline-mock-model', name: 'Offline Mock Model' }],
      },
    ],
    textRef: { providerId: 'e2e-loopback', modelId: 'offline-mock-model' },
    text: {
      preset: 'custom',
      baseUrl,
      apiKey: 'e2e-offline-placeholder',
      model: 'offline-mock-model',
    },
  };
}

function buildSeededSessions(fixture) {
  const now = Date.now();
  const shared = {
    id: 'e2e-session-shared',
    createdAt: now - 120_000,
    updatedAt: now - 60_000,
    title: 'E2E 共享会话冲突验证',
    pages: [{ url: fixture.url('/alpha'), title: DEFAULT_FIXTURE_PAGES['/alpha'].title, hostname: '127.0.0.1', kind: 'page' }],
    messages: [
      { id: 'm-0', role: 'user', text: 'E2E_SHARED_USER_MSG_WIN_A' },
      { id: 'm-1', role: 'bot', text: 'E2E_SHARED_BOT_REPLY_WIN_A' },
    ],
    sideChats: [],
  };
  const winB = {
    id: 'e2e-session-win-b',
    createdAt: now - 240_000,
    updatedAt: now - 30_000,
    title: 'E2E 窗口二号独立会话',
    pages: [{ url: fixture.url('/gamma'), title: DEFAULT_FIXTURE_PAGES['/gamma'].title, hostname: '127.0.0.1', kind: 'page' }],
    messages: [
      { id: 'm-0', role: 'user', text: 'E2E_WIN_B_USER_MSG_ISOLATED' },
      { id: 'm-1', role: 'bot', text: 'E2E_WIN_B_BOT_REPLY_ISOLATED' },
    ],
    sideChats: [],
  };
  const toSummary = (s) => ({
    id: s.id,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    title: s.title,
    messageCount: s.messages.length,
    sideChatCount: 0,
    unresolvedSideChatCount: 0,
    pages: s.pages,
  });
  return {
    'pl.sessions.index': [toSummary(winB), toSummary(shared)],
    [`pl.sessions.item.${shared.id}`]: shared,
    [`pl.sessions.item.${winB.id}`]: winB,
  };
}

function watchConsoleWarnings(emitter, source, bucket) {
  if (!emitter || typeof emitter.on !== 'function') return;
  emitter.on('console', (msg) => {
    if (msg.type() !== 'warning') return;
    bucket.push({ source, text: msg.text() });
  });
}

async function readSidePanelState(sidePanel) {
  return sidePanel.evaluate(() => ({
    surface: document.documentElement.dataset.surface || '',
    wired: document.documentElement.dataset.pagelensWired === '1',
    viewChatHidden: document.getElementById('view-chat')?.classList.contains('hidden') ?? true,
    windowId: document.getElementById('window-mail')?.dataset?.windowId || '',
    chipLabel: document.getElementById('compose-chip-label')?.textContent?.trim() || '',
    chipNote: document.getElementById('compose-note')?.textContent?.trim() || '',
    chipIsOff: document.getElementById('compose-chip')?.classList.contains('is-off') ?? false,
    clearBtnText: document.getElementById('btn-clear-ref')?.textContent?.trim() || '',
    conflictHidden: document.getElementById('surface-conflict-bar')?.hidden ?? true,
    conflictText: document.getElementById('surface-conflict-bar')?.textContent?.trim() || '',
    msgsText: document.getElementById('msgs')?.textContent?.trim() || '',
    mailLogText: document.getElementById('window-mail-log')?.textContent?.trim() || '',
    mailStatus: document.getElementById('window-mail-status')?.textContent?.trim() || '',
  }));
}

async function openHistorySessionInSidePanel(sidePanel, sessionId) {
  await sidePanel.evaluate(() => {
    document.getElementById('btn-history')?.click();
  });
  await waitUntil(async () => sidePanel.evaluate((sid) => {
    const view = document.getElementById('view-history');
    const item = document.querySelector(`.hist-item[data-session-id="${sid}"] .hist-main`);
    return Boolean(view && !view.classList.contains('hidden') && item);
  }, sessionId), { timeoutMs: 8_000, label: `history row ${sessionId}` });

  await sidePanel.evaluate((sid) => {
    document.querySelector(`.hist-item[data-session-id="${sid}"] .hist-main`)?.click();
  }, sessionId);

  await waitUntil(async () => sidePanel.evaluate(() => {
    const chat = document.getElementById('view-chat');
    return Boolean(chat && !chat.classList.contains('hidden'));
  }), { timeoutMs: 8_000, label: `return to chat after opening ${sessionId}` });
}

async function captureFailureArtifacts({ outputDir, scenarioId, pages = [], sidePanels = [] }) {
  const saved = [];
  if (!outputDir) return saved;
  const shotDir = join(outputDir, 'screenshots');
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    if (!page || page.isClosed?.()) continue;
    const file = join(shotDir, `${scenarioId}-page-${i + 1}.png`);
    try {
      await page.screenshot({ path: file, fullPage: true });
      saved.push(file);
    } catch {
      /* best-effort failure screenshot */
    }
  }
  for (let i = 0; i < sidePanels.length; i += 1) {
    const sp = sidePanels[i];
    if (!sp) continue;
    const file = join(shotDir, `${scenarioId}-sidepanel-${i + 1}.png`);
    try {
      const out = await sp.screenshot(file);
      if (out) saved.push(out);
    } catch {
      /* best-effort failure screenshot */
    }
  }
  return saved;
}

async function runScenarioStep(reportList, { id, title, mode, outputDir, getCaptureTargets }, fn) {
  const started = Date.now();
  const assertions = [];
  const check = (name, ok, detail = '') => {
    assertions.push({ name, ok: Boolean(ok), detail: String(detail || '') });
    assert.ok(ok, `${name}${detail ? `: ${detail}` : ''}`);
  };
  try {
    const details = (await fn({ check })) || {};
    reportList.push({
      id,
      title,
      mode,
      status: 'passed',
      elapsedMs: Date.now() - started,
      assertions,
      details,
      error: null,
      screenshots: [],
    });
    return true;
  } catch (err) {
    const targets = getCaptureTargets ? getCaptureTargets() : {};
    const screenshots = await captureFailureArtifacts({
      outputDir,
      scenarioId: id,
      pages: targets.pages || [],
      sidePanels: targets.sidePanels || [],
    });
    reportList.push({
      id,
      title,
      mode,
      status: 'failed',
      elapsedMs: Date.now() - started,
      assertions,
      details: {},
      error: {
        message: err?.message || String(err),
        stack: err?.stack || '',
      },
      screenshots,
    });
    return false;
  }
}

export async function runAllMv3Scenarios({ headless = true, outputDir = '' } = {}) {
  const scenarios = [];
  const aggregatedErrors = {
    consoleErrors: [],
    unexpectedConsoleErrors: [],
    expectedOptionalProbeErrors: [],
    pageErrors: [],
    swErrors: [],
    blockedExternalRequests: [],
  };
  let primaryExtensionId = '';
  let loopbackExtensionId = '';
  let chromiumExecutable = '';
  let chromiumSource = '';

  const mergeErrors = (snapshot) => {
    for (const key of Object.keys(aggregatedErrors)) {
      if (Array.isArray(snapshot?.[key])) aggregatedErrors[key].push(...snapshot[key]);
    }
  };

  // ---------------------------------------------------------------------------
  // Phase 1: Exact unmodified `extension/` verification
  // Covers MV3 Service Worker lifecycle, extensionId, least-privilege defaults,
  // SW message routing, chrome.storage.local persistence & cross-page broadcast.
  // ---------------------------------------------------------------------------
  let unmodifiedSession = null;
  let phase1Fixture = null;
  const phase1Panels = [];
  try {
    unmodifiedSession = await launchMv3ExtensionContext({
      extensionDir: EXTENSION_DIR,
      headless,
    });
    primaryExtensionId = unmodifiedSession.extensionId;
    chromiumExecutable = unmodifiedSession.chromiumExecutable;
    chromiumSource = unmodifiedSession.chromiumSource;

    const { context, serviceWorker, extensionId, browserCdp, tracker } = unmodifiedSession;
    const activePages = [];

    await runScenarioStep(
      scenarios,
      {
        id: 'sw-lifecycle-routing-and-storage',
        title: 'MV3 Service Worker 生命周期、消息路由与 chrome.storage.local 跨页面同步（未改写原始扩展）',
        mode: 'unmodified-extension',
        outputDir,
        getCaptureTargets: () => ({ pages: activePages }),
      },
      async ({ check }) => {
        check('service-worker-registered', /^[a-p]{32}$/.test(extensionId), `extensionId=${extensionId}`);

        const swRuntime = await serviceWorker.evaluate(async () => {
          const perms = await chrome.permissions.getAll();
          const contexts = await chrome.runtime.getContexts({});
          return {
            id: chrome.runtime.id,
            manifestVersion: chrome.runtime.getManifest().manifest_version,
            permissions: perms.permissions || [],
            origins: perms.origins || [],
            hasBackgroundContext: contexts.some((c) => c.contextType === 'BACKGROUND'),
          };
        });
        check('manifest-v3-runtime', swRuntime.manifestVersion === 3 && swRuntime.id === extensionId);
        check('sw-background-context-alive', swRuntime.hasBackgroundContext);
        check(
          'least-privilege-default-permissions',
          !swRuntime.permissions.includes('tabs') && !swRuntime.origins.includes(LOOPBACK_HOST_PATTERN),
          `permissions=${swRuntime.permissions.join(',')}`,
        );
        check(
          'install-hosts-include-preauthorized-sites',
          swRuntime.origins.includes('https://docs.qq.com/*')
            && swRuntime.origins.includes('https://www.xiaohongshu.com/*'),
          swRuntime.origins.filter((origin) => /docs\.qq\.com|xiaohongshu\.com/.test(origin)).join(','),
        );
        check(
          'install-hosts-exclude-loopback-wildcards-and-zhihu',
          !swRuntime.origins.includes(LOOPBACK_HOST_PATTERN)
            && !swRuntime.origins.includes('<all_urls>')
            && !swRuntime.origins.includes('http://*/*')
            && swRuntime.origins.every((origin) => !String(origin).includes('zhihu.com'))
            && !swRuntime.permissions.includes('tabs'),
          `origins=${swRuntime.origins.join(',')}`,
        );

        const panelUrl = `chrome-extension://${extensionId}/sidepanel/index.html?mode=tab`;
        assertLoopbackUrl(panelUrl, { allowExtension: true, extensionId });

        const page1 = await context.newPage();
        activePages.push(page1);
        await page1.goto(panelUrl, { waitUntil: 'load' });
        await page1.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });

        // 1. SW message routing: pl.flowTasks.status & pl.agentInbox.poll & pl.surface.openFullTab
        const flowStatusResp = await page1.evaluate(() => chrome.runtime.sendMessage({ type: 'pl.flowTasks.status' }));
        check('sw-route-flow-tasks-status', flowStatusResp?.ok === true && typeof flowStatusResp.value === 'object');

        const inboxPollResp = await page1.evaluate(() => chrome.runtime.sendMessage({ type: 'pl.agentInbox.poll' }));
        check('sw-route-agent-inbox-poll', inboxPollResp != null && inboxPollResp.ok !== false);

        const page1TabId = await page1.evaluate(async () => (await chrome.tabs.getCurrent())?.id ?? null);
        check('page1-current-tab-id-resolved', Number.isInteger(page1TabId), `tabId=${page1TabId}`);

        // Default openFullTab: Chromium 146+ exposes own-extension tab URLs without global `tabs` permission
        // and reuses page1 (`reused: true`), whereas earlier Chromium falls back to creating a tab (`reused: false`).
        const openFullTabResp = await page1.evaluate(() => chrome.runtime.sendMessage({
          type: 'pl.surface.openFullTab',
          sessionId: '',
        }));
        check(
          'sw-route-open-full-tab-default',
          openFullTabResp?.ok === true
            && Number.isInteger(openFullTabResp.tabId)
            && Number.isInteger(openFullTabResp.windowId)
            && (openFullTabResp.reused ? openFullTabResp.tabId === page1TabId : openFullTabResp.tabId !== page1TabId),
          JSON.stringify(openFullTabResp),
        );

        // Explicit newTab=true must always create a fresh standalone focus tab in SW across all Chromium versions.
        const createdTabResp = await page1.evaluate(() => chrome.runtime.sendMessage({
          type: 'pl.surface.openFullTab',
          sessionId: '',
          newTab: true,
        }));
        check(
          'sw-route-open-full-tab-new-tab',
          createdTabResp?.ok === true
            && createdTabResp.reused === false
            && Number.isInteger(createdTabResp.tabId)
            && createdTabResp.tabId !== page1TabId,
          JSON.stringify(createdTabResp),
        );
        const createdFocusPage = await waitUntil(async () => {
          const candidates = context.pages().filter((p) => p !== page1 && p.url().startsWith(panelUrl));
          for (const candidate of candidates) {
            const tabId = await candidate
              .evaluate(async () => (await chrome.tabs.getCurrent())?.id ?? null)
              .catch(() => null);
            if (tabId === createdTabResp.tabId) return candidate;
          }
          return null;
        }, { timeoutMs: 12_000, label: `SW-created standalone focus tab (tabId=${createdTabResp.tabId})` });
        activePages.push(createdFocusPage);
        await createdFocusPage.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });
        const createdSurface = await createdFocusPage.evaluate(() => document.documentElement.dataset.surface || '');
        check('sw-created-focus-tab-wired', createdSurface === 'tab', `surface=${createdSurface}`);

        // 2. chrome.storage.local persistence & cross-page chrome.storage.onChanged broadcast
        const page2 = await context.newPage();
        activePages.push(page2);
        await page2.goto(panelUrl, { waitUntil: 'load' });
        await page2.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });

        const probeValue = `mv3-persist-${Date.now()}`;
        await page2.evaluate(() => {
          window.__e2eStorageEvents = [];
          chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes['e2e.mv3.probe']) {
              window.__e2eStorageEvents.push(changes['e2e.mv3.probe'].newValue);
            }
          });
        });

        await page1.evaluate(async (marker) => {
          const current = (await chrome.storage.local.get('settings'))?.settings || {};
          await chrome.storage.local.set({
            'e2e.mv3.probe': marker,
            settings: { ...current, uiTheme: 'cyber' },
          });
        }, probeValue);

        await waitUntil(async () => page2.evaluate((marker) => (
          window.__e2eStorageEvents?.includes(marker)
          && document.documentElement.dataset.theme === 'cyber'
        ), probeValue), { timeoutMs: 8_000, label: 'cross-page storage.local broadcast & theme sync' });
        check('storage-local-cross-page-broadcast', true, 'page2 received onChanged and synced data-theme=cyber');

        const swPersisted = await serviceWorker.evaluate(async () => chrome.storage.local.get(['e2e.mv3.probe', 'settings']));
        check(
          'storage-local-sw-readback',
          swPersisted['e2e.mv3.probe'] === probeValue && swPersisted.settings?.uiTheme === 'cyber',
        );

        // Reload page2 and confirm persistence survives document reload
        await page2.reload({ waitUntil: 'load' });
        await page2.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });
        const afterReload = await page2.evaluate(async () => ({
          theme: document.documentElement.dataset.theme || '',
          probe: (await chrome.storage.local.get('e2e.mv3.probe'))['e2e.mv3.probe'],
        }));
        check(
          'storage-local-persists-across-reload',
          afterReload.theme === 'cyber' && afterReload.probe === probeValue,
          JSON.stringify(afterReload),
        );

        const errs = tracker.snapshot();
        check('unmodified-zero-page-errors', errs.pageErrors.length === 0, JSON.stringify(errs.pageErrors));
        check('unmodified-zero-sw-errors', errs.swErrors.length === 0, JSON.stringify(errs.swErrors));
        check(
          'unmodified-zero-unexpected-console-errors',
          errs.unexpectedConsoleErrors.length === 0,
          JSON.stringify(errs.unexpectedConsoleErrors),
        );
        check(
          'unmodified-zero-external-requests',
          errs.blockedExternalRequests.length === 0,
          JSON.stringify(errs.blockedExternalRequests),
        );

        return {
          extensionId,
          swUrl: unmodifiedSession.swUrl,
          openFullTabDefaultReused: Boolean(openFullTabResp.reused),
          createdFocusTabId: createdTabResp.tabId,
          persistedTheme: afterReload.theme,
        };
      },
    );

    // Unpreauthorized loopback must fail closed: same shape as a site that is
    // not in the install host list (for example zhihu.com). identify-tab uses
    // addHostAccessRequest, a non-blocking toolbar request, so the click must
    // not open a modal permission bubble or ask for the tabs permission.
    phase1Fixture = await startLocalFixtureServer();
    const phase1Warnings = [];
    await runScenarioStep(
        scenarios,
        {
          id: 'unpreauthorized-origin-fail-closed',
          title: '未改清单时本机回环未预授权，侧栏挂载但不读取页面正文',
          mode: 'unmodified-extension',
          outputDir,
          getCaptureTargets: () => ({ pages: activePages, sidePanels: phase1Panels }),
        },
        async ({ check }) => {
          const errorsBefore = tracker.snapshot();
          watchConsoleWarnings(serviceWorker, 'service-worker', phase1Warnings);
          await serviceWorker.evaluate(async (settings) => {
            await chrome.storage.local.set({ settings });
          }, buildOfflineModelSettings(phase1Fixture.port));

          const tabsBefore = await serviceWorker.evaluate(async () => {
            const wins = await chrome.windows.getAll({ populate: true });
            return wins.flatMap((win) => (win.tabs || []).map((tab) => tab.id));
          });
          const alphaPage = await context.newPage();
          activePages.push(alphaPage);
          watchConsoleWarnings(alphaPage, 'alpha', phase1Warnings);
          await alphaPage.goto(phase1Fixture.url('/alpha'), { waitUntil: 'load' });
          const alphaTab = await waitUntil(async () => {
            const wins = await serviceWorker.evaluate(async () => {
              const all = await chrome.windows.getAll({ populate: true });
              return all.flatMap((win) => (win.tabs || []).map((tab) => ({ id: tab.id, windowId: win.id })));
            });
            return wins.find((tab) => !tabsBefore.includes(tab.id)) || null;
          }, { timeoutMs: 8_000, label: 'unpreauthorized alpha tab id' });

          const gesturePage = await context.newPage();
          activePages.push(gesturePage);
          watchConsoleWarnings(gesturePage, 'gesture', phase1Warnings);
          const panelUrl = `chrome-extension://${extensionId}/sidepanel/index.html?mode=tab`;
          await gesturePage.goto(panelUrl, { waitUntil: 'load' });
          await gesturePage.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });
          const gestureTab = await gesturePage.evaluate(async () => {
            const tab = await chrome.tabs.getCurrent();
            return { id: tab?.id ?? null, windowId: tab?.windowId ?? null };
          });
          check('gesture-tab-same-window-as-alpha', gestureTab.windowId === alphaTab.windowId, JSON.stringify({ gestureTab, alphaTab }));

          await serviceWorker.evaluate(async (tabId) => {
            await chrome.tabs.update(tabId, { active: true });
          }, alphaTab.id);

          const sidePanel = await openNativeSidePanel({
            gesturePage,
            browserCdp,
            extensionId,
            windowId: alphaTab.windowId,
            tracker,
          });
          phase1Panels.push(sidePanel);

          const permission = await serviceWorker.evaluate(async () => ({
            containsLoopback: await chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }),
            all: await chrome.permissions.getAll(),
          }));
          check('unpreauthorized-loopback-contains-false', permission.containsLoopback === false);
          check(
            'unpreauthorized-getall-still-least-privilege',
            permission.all.origins?.includes('https://docs.qq.com/*')
              && permission.all.origins?.includes('https://www.xiaohongshu.com/*')
              && !permission.all.origins?.includes('http://127.0.0.1/*')
              && !permission.all.origins?.includes('<all_urls>')
              && !permission.all.origins?.includes('http://*/*')
              && (permission.all.origins || []).every((origin) => !String(origin).includes('zhihu.com'))
              && !(permission.all.permissions || []).includes('tabs'),
          );

          const panel = await sidePanel.evaluate((marker) => ({
            wired: document.documentElement.dataset.pagelensWired || '',
            permissionDialogs: document.querySelectorAll('.pl-permission').length,
            text: document.body?.innerText || '',
            leaked: (document.body?.innerText || '').includes(marker),
          }), 'ALPHA_OFFLINE_MARKER_01');
          check('unpreauthorized-sidepanel-wired', panel.wired === '1', JSON.stringify(panel));
          check('unpreauthorized-no-permission-dialog', panel.permissionDialogs === 0, JSON.stringify(panel));
          check('unpreauthorized-no-alpha-body-leak', panel.leaked === false, panel.text.slice(0, 500));

          const identifyReady = await waitUntil(async () => sidePanel.evaluate(() => {
            const addHostAccessRequest = typeof chrome.permissions?.addHostAccessRequest;
            const button = document.querySelector('#workflow-shortcuts [data-workflow="identify-tab"]');
            return addHostAccessRequest === 'function' && button ? { addHostAccessRequest } : null;
          }), { timeoutMs: 8_000, label: 'identify-tab on unpreauthorized loopback tab' });
          check(
            'unpreauthorized-add-host-access-request-present',
            identifyReady.addHostAccessRequest === 'function',
          );
          check('unpreauthorized-identify-tab-rendered', true);

          // Forward to the real native bindings and only record JSON-safe facts.
          // A thrown addHostAccessRequest still returns the same toolbar sentence,
          // so the status text alone cannot prove Chromium accepted the call.
          await sidePanel.evaluate(() => {
            'use strict';
            const permissions = globalThis.chrome?.permissions;
            if (!permissions) throw new Error('chrome.permissions is missing in the side panel');

            const probe = {
              addHostCalls: [],
              requestCalls: [],
              resolved: [],
              rejectedErrors: [],
            };
            globalThis.__mv3PermProbe = probe;

            const snapshotArg = (value) => {
              if (!value || typeof value !== 'object') {
                return { invalid: true, type: value === null ? 'null' : typeof value };
              }
              const out = {};
              for (const key of Object.keys(value)) {
                const item = value[key];
                if (item == null || typeof item === 'number' || typeof item === 'string' || typeof item === 'boolean') {
                  out[key] = item;
                } else if (Array.isArray(item)) {
                  out[key] = item.filter((entry) => (
                    entry == null || typeof entry === 'number' || typeof entry === 'string' || typeof entry === 'boolean'
                  ));
                }
              }
              return out;
            };
            const safeValue = (value) => {
              if (value === undefined) return null;
              if (value === null || typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
                return value;
              }
              return null;
            };
            const recordRejection = (api, error) => {
              probe.rejectedErrors.push({
                api,
                name: error?.name || 'Error',
                message: error?.message || String(error),
              });
            };
            const track = (api, native, args, calls) => {
              calls.push(snapshotArg(args[0]));
              let result;
              try {
                result = native.apply(permissions, args);
              } catch (error) {
                recordRejection(api, error);
                throw error;
              }
              if (result && typeof result.then === 'function') {
                return result.then((value) => {
                  probe.resolved.push({ api, value: safeValue(value) });
                  return value;
                }, (error) => {
                  recordRejection(api, error);
                  throw error;
                });
              }
              probe.resolved.push({ api, value: safeValue(result) });
              return result;
            };
            const install = (name, calls) => {
              const native = permissions[name];
              if (typeof native !== 'function') {
                throw new Error(`chrome.permissions.${name} is not a function (${typeof native})`);
              }
              const wrapped = function mv3PermProbe(...args) {
                return track(name, native, args, calls);
              };
              try {
                permissions[name] = wrapped;
              } catch {
                Object.defineProperty(permissions, name, {
                  configurable: true,
                  writable: true,
                  enumerable: true,
                  value: wrapped,
                });
              }
              if (permissions[name] !== wrapped) {
                throw new Error(`chrome.permissions.${name} probe did not stick`);
              }
            };

            install('addHostAccessRequest', probe.addHostCalls);
            install('request', probe.requestCalls);
          });

          await sidePanel.evaluate(() => {
            document.querySelector('#workflow-shortcuts [data-workflow="identify-tab"]').click();
          });
          const guided = await waitUntil(async () => {
            const status = await sidePanel.evaluate(() => document.getElementById('workflow-shortcut-status')?.textContent || '');
            return /工具栏/.test(status) && /当前网站/.test(status) ? status : null;
          }, { timeoutMs: 8_000, label: 'identify-tab toolbar site guidance' });
          const afterClick = await sidePanel.evaluate(async (marker) => {
            const all = await chrome.permissions.getAll();
            const probe = globalThis.__mv3PermProbe;
            return {
              permissions: all.permissions || [],
              leaked: (document.body?.innerText || '').includes(marker),
              permissionDialogs: document.querySelectorAll('.pl-permission').length,
              permProbe: probe ? {
                addHostCalls: probe.addHostCalls,
                requestCalls: probe.requestCalls,
                resolved: probe.resolved,
                rejectedErrors: probe.rejectedErrors,
              } : null,
            };
          }, 'ALPHA_OFFLINE_MARKER_01');
          const swAfterClick = await serviceWorker.evaluate(async () => {
            const all = await chrome.permissions.getAll();
            return all.permissions || [];
          });
          const permProbe = afterClick.permProbe;
          const addHostResolved = (permProbe?.resolved || []).filter((entry) => entry?.api === 'addHostAccessRequest');
          // Measured on Chrome for Testing (playwright chromium-1208, --headless=new):
          // addHostAccessRequest({ tabId }) runs once for the alpha tab, permissions.request
          // is never called, and the native promise rejects with this exact message.
          // permissions.getAll() still omits "tabs" and "http://127.0.0.1/*".
          const nativeAlreadyHasHostAccess = 'Extension cannot add a host access request for a host it already has access to.';
          check('identify-tab-toolbar-guidance', /Chrome 工具栏/.test(guided), guided);
          check(
            'identify-tab-click-still-no-tabs',
            !afterClick.permissions.includes('tabs') && !swAfterClick.includes('tabs'),
            JSON.stringify({ panel: afterClick.permissions, sw: swAfterClick }),
          );
          check(
            'identify-tab-permissions-request-not-called',
            Array.isArray(permProbe?.requestCalls) && permProbe.requestCalls.length === 0,
            JSON.stringify(permProbe),
          );
          check(
            'identify-tab-add-host-called-for-alpha-tab',
            Array.isArray(permProbe?.addHostCalls)
              && permProbe.addHostCalls.length >= 1
              && permProbe.addHostCalls.every((call) => call?.tabId === alphaTab.id),
            JSON.stringify({ alphaTabId: alphaTab.id, probe: permProbe }),
          );
          check(
            'identify-tab-add-host-native-result',
            permProbe?.rejectedErrors?.length === 1
              && permProbe.rejectedErrors[0]?.api === 'addHostAccessRequest'
              && permProbe.rejectedErrors[0]?.name === 'Error'
              && permProbe.rejectedErrors[0]?.message === nativeAlreadyHasHostAccess
              && addHostResolved.length === 0,
            JSON.stringify(permProbe),
          );
          check('identify-tab-click-no-alpha-body-leak', afterClick.leaked === false, guided);
          check('identify-tab-click-no-permission-dialog', afterClick.permissionDialogs === 0);

          const errs = tracker.snapshot();
          const fresh = (key) => errs[key].length - errorsBefore[key].length;
          check('unpreauthorized-zero-page-errors', fresh('pageErrors') === 0, JSON.stringify(errs.pageErrors));
          check('unpreauthorized-zero-sw-errors', fresh('swErrors') === 0, JSON.stringify(errs.swErrors));
          check(
            'unpreauthorized-zero-unexpected-console-errors',
            fresh('unexpectedConsoleErrors') === 0,
            JSON.stringify(errs.unexpectedConsoleErrors),
          );
          check('unpreauthorized-zero-unexpected-warnings', phase1Warnings.length === 0, JSON.stringify(phase1Warnings));
          return { alphaTabId: alphaTab.id, windowId: alphaTab.windowId, permProbe };
        },
      );

    mergeErrors(tracker.snapshot());
  } finally {
    for (const panel of phase1Panels) await panel.detach().catch(() => {});
    if (unmodifiedSession) await unmodifiedSession.close();
    if (phase1Fixture) await phase1Fixture.close();
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Loopback-authorized (`http://127.0.0.1/*` only) real MV3 session
  // Covers single-window native sidePanel tab context binding/refresh/clear/reattach,
  // standalone `?mode=tab` explicit page picker + surface conflict coordination,
  // and cross-window multi-tab + session + window-mail isolation.
  // ---------------------------------------------------------------------------
  const fixture = await startLocalFixtureServer();
  const staged = createStagedLoopbackExtension({
    sourceExtensionDir: EXTENSION_DIR,
    loopbackHostPattern: LOOPBACK_HOST_PATTERN,
  });

  let loopbackSession = null;
  const attachedSidePanels = [];
  try {
    loopbackSession = await launchMv3ExtensionContext({
      extensionDir: staged.stagedDir,
      headless,
      allowedOrigin: fixture.baseUrl,
    });
    loopbackExtensionId = loopbackSession.extensionId;
    if (!primaryExtensionId) primaryExtensionId = loopbackExtensionId;
    if (!chromiumExecutable) chromiumExecutable = loopbackSession.chromiumExecutable;
    if (!chromiumSource) chromiumSource = loopbackSession.chromiumSource;

    const { context, serviceWorker, extensionId, browserCdp, tracker } = loopbackSession;

    // Seed offline loopback settings + two isolated test sessions into chrome.storage.local
    await serviceWorker.evaluate(async ({ settings, seededSessions }) => {
      await chrome.storage.local.set({ settings, ...seededSessions });
    }, {
      settings: buildOfflineModelSettings(fixture.port),
      seededSessions: buildSeededSessions(fixture),
    });

    // Open offline loopback tabs Alpha & Beta in Window A
    const tabAlphaPage = await context.newPage();
    await tabAlphaPage.goto(fixture.url('/alpha'), { waitUntil: 'load' });
    const tabBetaPage = await context.newPage();
    await tabBetaPage.goto(fixture.url('/beta'), { waitUntil: 'load' });

    // Create a hidden helper focus tab temporarily to trigger real user-gesture chrome.sidePanel.open()
    const gesturePage = await context.newPage();
    await gesturePage.goto(`chrome-extension://${extensionId}/sidepanel/index.html?mode=tab`, { waitUntil: 'load' });
    await gesturePage.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });

    const windowATabs = await serviceWorker.evaluate(async () => {
      const wins = await chrome.windows.getAll({ populate: true });
      const winA = wins[0];
      return {
        winAId: winA.id,
        alphaTabId: winA.tabs.find((t) => t.url?.endsWith('/alpha'))?.id ?? null,
        betaTabId: winA.tabs.find((t) => t.url?.endsWith('/beta'))?.id ?? null,
      };
    });
    assert.ok(Number.isInteger(windowATabs.winAId), 'Window A id resolved');
    assert.ok(Number.isInteger(windowATabs.alphaTabId), 'Alpha tab id resolved');
    assert.ok(Number.isInteger(windowATabs.betaTabId), 'Beta tab id resolved');

    // Open REAL native Chrome Side Panel on Window A
    const sidePanelA = await openNativeSidePanel({
      gesturePage,
      browserCdp,
      extensionId,
      windowId: windowATabs.winAId,
      tracker,
    });
    attachedSidePanels.push(sidePanelA);
    // Close temporary gesture page so Scenario 2 starts cleanly with only Alpha, Beta, and native Side Panel A
    await gesturePage.close();

    // Activate Alpha tab in Window A
    await serviceWorker.evaluate(async (tabId) => {
      await chrome.tabs.update(tabId, { active: true });
    }, windowATabs.alphaTabId);

    // -------------------------------------------------------------------------
    // Scenario 2: Single-window native Side Panel tab context binding, switching,
    // clearing, and automatic re-mount on tab switch.
    // -------------------------------------------------------------------------
    let alphaChars = 0;
    let betaChars = 0;
    await runScenarioStep(
      scenarios,
      {
        id: 'single-window-sidepanel-tab-context',
        title: '单窗口原生侧栏真实活动标签识别、切换刷新、清除后切标签自动重新挂载',
        mode: 'loopback-authorized-mv3',
        outputDir,
        getCaptureTargets: () => ({ pages: [tabAlphaPage, tabBetaPage], sidePanels: [sidePanelA] }),
      },
      async ({ check }) => {
        const loopbackWarnings = [];
        watchConsoleWarnings(serviceWorker, 'service-worker', loopbackWarnings);
        watchConsoleWarnings(tabAlphaPage, 'alpha', loopbackWarnings);
        watchConsoleWarnings(tabBetaPage, 'beta', loopbackWarnings);
        const errorsBefore = tracker.snapshot();

        const granted = await serviceWorker.evaluate(async () => {
          const all = await chrome.permissions.getAll();
          return {
            containsLoopback: await chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }),
            containsTabs: await chrome.permissions.contains({ permissions: ['tabs'] }),
            permissions: all.permissions || [],
            origins: all.origins || [],
          };
        });
        check('loopback-origin-contains-true', granted.containsLoopback === true && granted.origins.includes('http://127.0.0.1/*'));
        check(
          'loopback-still-no-tabs-permission',
          granted.containsTabs === false && !granted.permissions.includes('tabs'),
          granted.permissions.join(','),
        );
        const listenerState = await sidePanelA.evaluate(async () => {
          const all = await chrome.permissions.getAll();
          return {
            onAdded: chrome.permissions.onAdded?.hasListeners?.() === true,
            onRemoved: chrome.permissions.onRemoved?.hasListeners?.() === true,
            permissions: all.permissions || [],
          };
        });
        check(
          'production-onAdded-onRemoved-listeners',
          listenerState.onAdded === true && listenerState.onRemoved === true,
          JSON.stringify(listenerState),
        );
        check(
          'production-listeners-context-still-no-tabs',
          !listenerState.permissions.includes('tabs'),
          listenerState.permissions.join(','),
        );

        const stateAlpha = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelA);
          return s.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title) && parseCharCount(s.chipNote) > 30 ? s : null;
        }, { timeoutMs: 10_000, label: 'sidepanel A binding Alpha' });

        alphaChars = parseCharCount(stateAlpha.chipNote);
        const alphaUi = await sidePanelA.evaluate(() => ({
          permissionDialogs: document.querySelectorAll('.pl-permission').length,
          identify: document.querySelector('#workflow-shortcuts [data-workflow="identify-tab"]') ? 1 : 0,
        }));
        check('sidepanel-a-native-surface', stateAlpha.surface === 'sidepanel' && !stateAlpha.viewChatHidden);
        check('sidepanel-a-binds-alpha-title-and-body', stateAlpha.chipNote.includes('127.0.0.1') && alphaChars > 30, JSON.stringify(stateAlpha));
        check('sidepanel-a-no-permission-dialog', alphaUi.permissionDialogs === 0);
        check('sidepanel-a-no-identify-tab-button', alphaUi.identify === 0);

        // Switch active tab in Window A from Alpha -> Beta
        await serviceWorker.evaluate(async (tabId) => {
          await chrome.tabs.update(tabId, { active: true });
        }, windowATabs.betaTabId);

        const stateBeta = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelA);
          return s.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/beta'].title) && parseCharCount(s.chipNote) > alphaChars ? s : null;
        }, { timeoutMs: 10_000, label: 'sidepanel A switching to Beta' });

        betaChars = parseCharCount(stateBeta.chipNote);
        check('sidepanel-a-refreshes-to-beta', betaChars > alphaChars, `alpha=${alphaChars}字 -> beta=${betaChars}字`);

        // Clear page context via #btn-clear-ref
        await sidePanelA.evaluate(() => document.getElementById('btn-clear-ref')?.click());
        const stateCleared = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelA);
          return s.chipIsOff && s.chipLabel === '未带网页' ? s : null;
        }, { timeoutMs: 8_000, label: 'sidepanel A clearing context' });
        check('sidepanel-a-context-cleared', stateCleared.chipNote.includes('切到其他页会再带上'), JSON.stringify(stateCleared));

        // Switch active tab back to Alpha -> context must auto-remount
        await serviceWorker.evaluate(async (tabId) => {
          await chrome.tabs.update(tabId, { active: true });
        }, windowATabs.alphaTabId);

        const stateReattached = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelA);
          return !s.chipIsOff && s.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title) && parseCharCount(s.chipNote) === alphaChars ? s : null;
        }, { timeoutMs: 10_000, label: 'sidepanel A auto-remounting Alpha after clear' });
        check('sidepanel-a-auto-remount-after-tab-switch', true, JSON.stringify(stateReattached));
        const betaUi = await sidePanelA.evaluate(() => ({
          permissionDialogs: document.querySelectorAll('.pl-permission').length,
          identify: document.querySelector('#workflow-shortcuts [data-workflow="identify-tab"]') ? 1 : 0,
          note: document.getElementById('compose-note')?.textContent || '',
        }));
        check('sidepanel-a-read-beta-without-permission-ui', betaChars > alphaChars && betaUi.permissionDialogs === 0 && betaUi.identify === 0, betaUi.note);

        const errs = tracker.snapshot();
        const fresh = (key) => errs[key].length - errorsBefore[key].length;
        check('loopback-tab-context-zero-page-errors', fresh('pageErrors') === 0, JSON.stringify(errs.pageErrors));
        check('loopback-tab-context-zero-sw-errors', fresh('swErrors') === 0, JSON.stringify(errs.swErrors));
        check(
          'loopback-tab-context-zero-unexpected-console-errors',
          fresh('unexpectedConsoleErrors') === 0,
          JSON.stringify(errs.unexpectedConsoleErrors),
        );
        check('loopback-tab-context-zero-unexpected-warnings', loopbackWarnings.length === 0, JSON.stringify(loopbackWarnings));

        return {
          windowAId: windowATabs.winAId,
          alphaChars,
          betaChars,
        };
      },
    );

    // -------------------------------------------------------------------------
    // Create Window B with Gamma & Delta tabs for Scenarios 3 and 4
    // -------------------------------------------------------------------------
    const windowBTabs = await serviceWorker.evaluate(async ({ gammaUrl, deltaUrl }) => {
      const winB = await chrome.windows.create({
        type: 'normal',
        focused: false,
        url: [gammaUrl, deltaUrl],
      });
      return {
        winBId: winB.id,
        gammaTabId: winB.tabs?.[0]?.id ?? null,
        deltaTabId: winB.tabs?.[1]?.id ?? null,
      };
    }, { gammaUrl: fixture.url('/gamma'), deltaUrl: fixture.url('/delta') });
    assert.ok(Number.isInteger(windowBTabs.winBId) && windowBTabs.winBId !== windowATabs.winAId, 'Window B created separately from Window A');

    // Wait until both tabs in Window B finish loading with titles
    await waitUntil(async () => serviceWorker.evaluate(async ({ gammaTabId, deltaTabId, gammaTitle, deltaTitle }) => {
      const [g, d] = await Promise.all([chrome.tabs.get(gammaTabId), chrome.tabs.get(deltaTabId)]);
      return g.status === 'complete' && d.status === 'complete' && g.title === gammaTitle && d.title === deltaTitle;
    }, {
      gammaTabId: windowBTabs.gammaTabId,
      deltaTabId: windowBTabs.deltaTabId,
      gammaTitle: DEFAULT_FIXTURE_PAGES['/gamma'].title,
      deltaTitle: DEFAULT_FIXTURE_PAGES['/delta'].title,
    }), { timeoutMs: 15_000, label: 'Window B Gamma & Delta tabs loaded' });

    // Ensure Gamma is active in Window B
    await serviceWorker.evaluate(async (tabId) => {
      await chrome.tabs.update(tabId, { active: true });
    }, windowBTabs.gammaTabId);

    // -------------------------------------------------------------------------
    // Scenario 3: Standalone focus tab (`?mode=tab`) explicit webpage binding,
    // pinned stability on tab switch, and native sidepanel conflict coordination.
    // -------------------------------------------------------------------------
    let focusTabPage = null;
    await runScenarioStep(
      scenarios,
      {
        id: 'focus-tab-binding-and-surface-coordination',
        title: '独立专注标签页（?mode=tab）显式网页绑定、固定隔离与侧栏会话冲突协调',
        mode: 'loopback-authorized-mv3',
        outputDir,
        getCaptureTargets: () => ({ pages: focusTabPage ? [focusTabPage] : [], sidePanels: [sidePanelA] }),
      },
      async ({ check }) => {
        // First open `e2e-session-shared` inside Window A's real native Side Panel via History UI
        await openHistorySessionInSidePanel(sidePanelA, 'e2e-session-shared');
        await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelA);
          return s.msgsText.includes('E2E_SHARED_USER_MSG_WIN_A');
        }, { timeoutMs: 8_000, label: 'sidepanel A loaded e2e-session-shared' });

        // Open Focus Tab (`?mode=tab&session=e2e-session-shared`) in Window A
        focusTabPage = await context.newPage();
        await focusTabPage.goto(
          `chrome-extension://${extensionId}/sidepanel/index.html?mode=tab&session=e2e-session-shared`,
          { waitUntil: 'load' },
        );
        await focusTabPage.waitForFunction(() => document.documentElement.dataset.pagelensWired === '1', { timeout: 15_000 });

        const initialFocus = await focusTabPage.evaluate(() => ({
          surface: document.documentElement.dataset.surface || '',
          title: document.title,
          chipLabel: document.getElementById('compose-chip-label')?.textContent?.trim() || '',
          pickerVisible: !document.querySelector('.page-picker-wrap')?.hidden,
        }));
        check('focus-tab-surface-and-default-unbound', initialFocus.surface === 'tab' && initialFocus.chipLabel === '未带网页' && initialFocus.pickerVisible, JSON.stringify(initialFocus));

        // 1. Verify conflict detection on BOTH real surfaces sharing `e2e-session-shared`
        const conflictOnBoth = await waitUntil(async () => {
          const tabConflict = await focusTabPage.evaluate(() => ({
            hidden: document.getElementById('surface-conflict-bar')?.hidden ?? true,
            text: document.getElementById('surface-conflict-bar')?.textContent?.trim() || '',
          }));
          const spState = await readSidePanelState(sidePanelA);
          if (!tabConflict.hidden && !spState.conflictHidden) return { tabConflict, spState };
          return null;
        }, { timeoutMs: 10_000, label: 'surface conflict bar on both focus tab and native sidepanel' });

        check(
          'surface-conflict-detected-in-focus-tab',
          conflictOnBoth.tabConflict.text.includes('当前会话正在侧栏中打开'),
          conflictOnBoth.tabConflict.text,
        );
        check(
          'surface-conflict-detected-in-native-sidepanel',
          conflictOnBoth.spState.conflictText.includes('当前会话正在独立标签页中打开'),
          conflictOnBoth.spState.conflictText,
        );

        // Verify prompt routing priority: native sidepanel answers ping for Window A
        const pingReply = await serviceWorker.evaluate(async (winId) => chrome.runtime.sendMessage({
          type: 'pl.agentPrompt.ping',
          windowId: winId,
        }), windowATabs.winAId);
        check('prompt-route-sidepanel-priority', pingReply?.ok === true && pingReply.windowId === windowATabs.winAId, JSON.stringify(pingReply));

        // Click "新开独立会话" in Focus Tab conflict bar -> resolves conflict on BOTH surfaces
        await focusTabPage.click('#surface-conflict-bar .surface-conflict-btn');
        await waitUntil(async () => {
          const tabHidden = await focusTabPage.evaluate(() => document.getElementById('surface-conflict-bar')?.hidden ?? false);
          const spHidden = (await readSidePanelState(sidePanelA)).conflictHidden;
          return tabHidden && spHidden;
        }, { timeoutMs: 8_000, label: 'surface conflict resolved on both surfaces' });
        check('surface-conflict-resolved-by-new-session', true);

        // 2. Explicit webpage picker: verify grouping ("当前窗口" & "其他窗口") and bind Window B's Gamma tab
        await focusTabPage.click('#btn-pick-page');
        const pickerSnapshot = await waitUntil(async () => focusTabPage.evaluate(() => {
          const menu = document.getElementById('page-picker-menu');
          if (!menu || menu.hidden) return null;
          const headings = [...menu.querySelectorAll('.page-picker-heading')].map((el) => el.textContent?.trim());
          const items = [...menu.querySelectorAll('.page-picker-item')].map((el) => ({
            tabId: el.dataset.tabId || '',
            text: el.textContent?.trim() || '',
          }));
          return items.length >= 5 ? { headings, items } : null;
        }), { timeoutMs: 8_000, label: 'page picker populated with current and other window tabs' });

        check(
          'page-picker-groups-current-and-other-windows',
          pickerSnapshot.headings.includes('当前窗口') && pickerSnapshot.headings.includes('其他窗口'),
          JSON.stringify(pickerSnapshot.headings),
        );
        check(
          'page-picker-excludes-extension-self-tab',
          pickerSnapshot.items.every((item) => !item.text.includes('专注工作区')),
        );

        await focusTabPage.click(`#page-picker-menu .page-picker-item[data-tab-id="${windowBTabs.gammaTabId}"]`);
        const boundGamma = await waitUntil(async () => focusTabPage.evaluate((gammaTitle) => {
          const label = document.getElementById('compose-chip-label')?.textContent?.trim() || '';
          const note = document.getElementById('compose-note')?.textContent?.trim() || '';
          return label.includes(gammaTitle) && note.includes('127.0.0.1') && /\d+\s*字/.test(note)
            ? { label, note }
            : null;
        }, DEFAULT_FIXTURE_PAGES['/gamma'].title), { timeoutMs: 10_000, label: 'focus tab bound cross-window Gamma page' });
        check('focus-tab-explicit-cross-window-bind', true, JSON.stringify(boundGamma));

        // Switch active tab in Window A to Beta -> Focus Tab must keep Gamma pinned!
        await serviceWorker.evaluate(async (tabId) => {
          await chrome.tabs.update(tabId, { active: true });
        }, windowATabs.betaTabId);
        await waitUntil(async () => (await readSidePanelState(sidePanelA)).chipLabel.includes(DEFAULT_FIXTURE_PAGES['/beta'].title), {
          timeoutMs: 8_000,
          label: 'sidepanel A updated to Beta while focus tab stays pinned',
        });
        const stillGamma = await focusTabPage.evaluate(() => document.getElementById('compose-chip-label')?.textContent?.trim() || '');
        check('focus-tab-pinned-binding-unaffected-by-tab-switch', stillGamma.includes(DEFAULT_FIXTURE_PAGES['/gamma'].title), stillGamma);

        // Clear pinned binding in Focus Tab -> stays unbound even after switching Window A back to Alpha
        await focusTabPage.click('#btn-clear-ref');
        await waitUntil(async () => focusTabPage.evaluate(() => (
          document.getElementById('compose-chip-label')?.textContent?.trim() === '未带网页'
        )), { timeoutMs: 6_000, label: 'focus tab cleared pinned page' });

        await serviceWorker.evaluate(async (tabId) => {
          await chrome.tabs.update(tabId, { active: true });
        }, windowATabs.alphaTabId);
        await waitUntil(async () => (await readSidePanelState(sidePanelA)).chipLabel.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title), {
          timeoutMs: 8_000,
          label: 'sidepanel A back on Alpha',
        });
        const focusRemainsUnbound = await focusTabPage.evaluate(() => (
          document.getElementById('compose-chip-label')?.textContent?.trim() === '未带网页'
        ));
        check('focus-tab-stays-unbound-after-clear-and-tab-switch', focusRemainsUnbound);

        return {
          pinnedGammaTabId: windowBTabs.gammaTabId,
          gammaBindingNote: boundGamma.note,
        };
      },
    );

    // -------------------------------------------------------------------------
    // Scenario 4: Cross-window multi-tab context & session isolation + window-mail
    // -------------------------------------------------------------------------
    // Open REAL native Chrome Side Panel on Window B using the already-open focusTabPage as user gesture host
    const sidePanelB = await openNativeSidePanel({
      gesturePage: focusTabPage,
      browserCdp,
      extensionId,
      windowId: windowBTabs.winBId,
      tracker,
      excludeTargetIds: new Set([sidePanelA.targetId]),
    });
    attachedSidePanels.push(sidePanelB);
    await focusTabPage.close();

    // Switch Window A back to Alpha so Window A is cleanly on Alpha while Window B is on Gamma
    await serviceWorker.evaluate(async ({ alphaTabId, gammaTabId }) => {
      await chrome.tabs.update(alphaTabId, { active: true });
      await chrome.tabs.update(gammaTabId, { active: true });
    }, { alphaTabId: windowATabs.alphaTabId, gammaTabId: windowBTabs.gammaTabId });

    // Re-establish Window A's active session pointer (Scenario 3's Focus Tab in Window A cleared it via "新开独立会话")
    await sidePanelA.evaluate(() => document.getElementById('btn-new')?.click());
    await openHistorySessionInSidePanel(sidePanelA, 'e2e-session-shared');

    await runScenarioStep(
      scenarios,
      {
        id: 'cross-window-context-and-session-isolation',
        title: '跨窗口多标签上下文隔离、窗口级会话指针隔离与窗口协作消息投递',
        mode: 'loopback-authorized-mv3',
        outputDir,
        getCaptureTargets: () => ({ pages: [tabAlphaPage, tabBetaPage], sidePanels: [sidePanelA, sidePanelB] }),
      },
      async ({ check }) => {
        const initA = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelA);
          return s.windowId === String(windowATabs.winAId) && s.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title) ? s : null;
        }, { timeoutMs: 10_000, label: 'Window A sidepanel ready on Alpha' });

        const initB = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelB);
          return s.windowId === String(windowBTabs.winBId) && s.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/gamma'].title) && parseCharCount(s.chipNote) > 30 ? s : null;
        }, { timeoutMs: 10_000, label: 'Window B sidepanel ready on Gamma' });

        const gammaChars = parseCharCount(initB.chipNote);
        check('dual-window-distinct-bindings', initA.windowId !== initB.windowId && initA.chipLabel !== initB.chipLabel, `winA=${initA.chipLabel}, winB=${initB.chipLabel}`);

        // 1. Switch Window B active tab Gamma -> Delta: Window B updates, Window A must NOT change!
        await serviceWorker.evaluate(async (tabId) => {
          await chrome.tabs.update(tabId, { active: true });
        }, windowBTabs.deltaTabId);

        const afterBDelta = await waitUntil(async () => {
          const s = await readSidePanelState(sidePanelB);
          return s.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/delta'].title) && parseCharCount(s.chipNote) > gammaChars ? s : null;
        }, { timeoutMs: 10_000, label: 'Window B sidepanel switched to Delta' });

        const aAfterBSwitch = await readSidePanelState(sidePanelA);
        check(
          'window-b-tab-switch-does-not-pollute-window-a',
          aAfterBSwitch.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title) && !aAfterBSwitch.chipIsOff,
          `winA=${aAfterBSwitch.chipLabel}, winB=${afterBDelta.chipLabel}`,
        );

        // Clear context in Window B -> Window A remains bound to Alpha
        await sidePanelB.evaluate(() => document.getElementById('btn-clear-ref')?.click());
        await waitUntil(async () => (await readSidePanelState(sidePanelB)).chipLabel === '未带网页', {
          timeoutMs: 6_000,
          label: 'Window B context cleared',
        });
        const aAfterBClear = await readSidePanelState(sidePanelA);
        check('window-b-clear-does-not-affect-window-a', aAfterBClear.chipLabel.includes(DEFAULT_FIXTURE_PAGES['/alpha'].title) && !aAfterBClear.chipIsOff);

        // 2. Per-window active session isolation: open `e2e-session-win-b` in Window B
        await openHistorySessionInSidePanel(sidePanelB, 'e2e-session-win-b');
        await waitUntil(async () => (await readSidePanelState(sidePanelB)).msgsText.includes('E2E_WIN_B_USER_MSG_ISOLATED'), {
          timeoutMs: 8_000,
          label: 'Window B loaded e2e-session-win-b',
        });

        const [finalA, finalB, activePointers] = await Promise.all([
          readSidePanelState(sidePanelA),
          readSidePanelState(sidePanelB),
          serviceWorker.evaluate(async ({ winAId, winBId }) => {
            const keyA = `pl.sessions.active.win.${winAId}`;
            const keyB = `pl.sessions.active.win.${winBId}`;
            const data = await chrome.storage.local.get([keyA, keyB]);
            return { activeA: data[keyA] || '', activeB: data[keyB] || '' };
          }, { winAId: windowATabs.winAId, winBId: windowBTabs.winBId }),
        ]);

        check(
          'per-window-session-ui-isolation',
          finalA.msgsText.includes('E2E_SHARED_USER_MSG_WIN_A')
            && !finalA.msgsText.includes('E2E_WIN_B_USER_MSG_ISOLATED')
            && finalB.msgsText.includes('E2E_WIN_B_USER_MSG_ISOLATED')
            && !finalB.msgsText.includes('E2E_SHARED_USER_MSG_WIN_A'),
        );
        check(
          'per-window-active-session-storage-pointers',
          activePointers.activeA === 'e2e-session-shared' && activePointers.activeB === 'e2e-session-win-b',
          JSON.stringify(activePointers),
        );

        // 3. Cross-window `window-mail` peer discovery and SW port-verified message delivery
        await sidePanelA.evaluate(() => {
          const box = document.getElementById('window-mail');
          if (box && !box.open) box.open = true;
          box?.dispatchEvent(new Event('toggle'));
        });
        await waitUntil(async () => sidePanelA.evaluate((winBId) => {
          const select = document.getElementById('window-peer');
          return Boolean(select && [...select.options].some((o) => o.value === String(winBId) && !o.disabled));
        }, windowBTabs.winBId), { timeoutMs: 8_000, label: 'Window A peer selector lists Window B' });

        const mailPayload = 'E2E_WINDOW_MAIL_A_TO_B_VERIFIED';
        await sidePanelA.evaluate(({ winBId, text }) => {
          const select = document.getElementById('window-peer');
          const draft = document.getElementById('window-mail-text');
          select.value = String(winBId);
          draft.value = text;
          document.querySelector('#window-mail button[data-kind="message"]')?.click();
        }, { winBId: windowBTabs.winBId, text: mailPayload });

        await waitUntil(async () => {
          const [sA, sB] = await Promise.all([readSidePanelState(sidePanelA), readSidePanelState(sidePanelB)]);
          return sA.mailStatus.includes('消息已送达')
            && sA.mailLogText.includes(mailPayload)
            && sB.mailLogText.includes(mailPayload);
        }, { timeoutMs: 8_000, label: 'Window mail delivered from Window A to Window B' });
        check('cross-window-mail-port-verified-delivery', true, mailPayload);

        const errs = tracker.snapshot();
        check('loopback-zero-page-errors', errs.pageErrors.length === 0, JSON.stringify(errs.pageErrors));
        check('loopback-zero-sw-errors', errs.swErrors.length === 0, JSON.stringify(errs.swErrors));
        check(
          'loopback-zero-unexpected-console-errors',
          errs.unexpectedConsoleErrors.length === 0,
          JSON.stringify(errs.unexpectedConsoleErrors),
        );
        check(
          'loopback-zero-external-requests',
          errs.blockedExternalRequests.length === 0,
          JSON.stringify(errs.blockedExternalRequests),
        );

        return {
          windowAId: windowATabs.winAId,
          windowBId: windowBTabs.winBId,
          activePointers,
          gammaChars,
          deltaChars: parseCharCount(afterBDelta.chipNote),
        };
      },
    );

    mergeErrors(tracker.snapshot());
  } finally {
    for (const sp of attachedSidePanels) {
      await sp.detach().catch(() => {});
    }
    if (loopbackSession) await loopbackSession.close();
    staged.cleanup();
    await fixture.close();
  }

  const passed = scenarios.filter((s) => s.status === 'passed').length;
  const failed = scenarios.length - passed;
  const failureScreenshots = scenarios.flatMap((s) => s.screenshots || []);

  return {
    extensionId: primaryExtensionId,
    loopbackExtensionId,
    chromiumExecutable,
    chromiumSource,
    extensionPermissionsNote:
      'Phase 1 loads unmodified extension/ (verifying least-privilege defaults without tabs or 127.0.0.1 host grants); '
      + 'Phase 2 stages an ephemeral temp copy adding only loopback http://127.0.0.1/* (a subset of declared optional_host_permissions) '
      + 'so headless Chromium can exercise real chrome.tabs title/URL binding and chrome.scripting.executeScript extraction.',
    summary: { total: scenarios.length, passed, failed },
    scenarios,
    errors: aggregatedErrors,
    failureScreenshots,
  };
}
