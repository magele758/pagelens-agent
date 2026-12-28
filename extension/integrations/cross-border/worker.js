import { routeFulfillment } from './fulfillment-route.js';
import { prepareTemuFulfillment } from './temu-fulfillment.js';
import { grantTemuToken } from './temu-grant.js';
import { manageTiktokShop } from './tiktok-shop.js';
import { loopbackMediaWorkerBase, normalizeMediaOrigins } from './media.js';
import { queryLocalTemuInventory } from '../../flows/temu/hosted/campaigns/inventory-cache.js';
import { CGW_NODE_PATH, CGW_WORKER_CONTENT_TYPE, WORKER_MEDIA_TIMEOUT, createContentWorkbenchTransport, createWorkerFetcher,
  gatewayWorkerBody, usesGatewaySession, workbenchEndpoint } from './worker-transport.js';
import { requestRichImageCatalog, RICH_IMAGE_CATALOG_MESSAGE } from "./rich-image-catalog.js";
import { createTemuLoginAccounts } from './temu-login-accounts.js';
import { readCurrentTemuPricingShop } from './temu-pricing-shop.js';
import { installTemuLoginPermissionFlow } from './temu-login-permission.js';
import { preferredWorkbench, preferredWorkbenchTab, workbenchOrigins } from './workbench-recovery.js';
import { checkPlatformAccountPairing, loadConfiguredWorkbenchOrigins, matchesPlatformAccountScope,
  PLATFORM_ACCOUNT_MESSAGE, platformAccountError, platformAccountFailure, platformAccountRequest,
  platformAccountSender, platformAccountContentSender, readPlatformAccountScope,
  validPlatformAccountScope } from './platform-account-bridge.js';

export const WORKER_ALARM = 'pagelens.crossBorderWorker';
const CONFIG = 'pl.crossBorderWorker.connection';
const SAVED_WORKBENCHES = 'pl.crossBorderWorker.savedWorkbenches';
const JOURNAL = 'pl.crossBorderWorker.journal';
const STATUS = 'pl.crossBorderWorker.status';
const tokenFormat = /^[A-Za-z0-9._~-]{24,700}$/u;
const nextWaitMs = 18000;
const nextRequestTimeout = 24000;
const retryMinMs = 1500;
const retryMaxMs = 60000;
const legacyRetryMs = 5000;
const focusPollMs = 2000;
const progressTimeoutMs = 2400;
const taskStop = new DOMException('已收到停止请求。', 'AbortError');
const mutatingActions = new Set(['list', 'temu_seller_support', 'temu_seller_support_batch']);
const temuSessionActions = new Set(['list', 'campaign_preview', 'pricing_preview', 'temu_shop_probe',
  'temu_inventory', 'temu_listing_review', 'temu_verify_created_product', 'temu_seller_support', 'temu_seller_support_batch']);
const progressActions = new Set(['campaign_preview', 'temu_shop_probe', 'temu_inventory', 'temu_listing_review', 'temu_workbook_read',
  'temu_seller_support', 'temu_seller_support_batch']);

function contentConnection(page) {
  return {
    base: page.origin + CGW_NODE_PATH + '/api/worker',
    workbenchUrl: page.origin + page.pathname.replace(/\/$/u, ''),
    workbenchTransport: 'content-script',
  };
}

const inventorySnapshotErrors = new Set([
  '插件请求超过大小限制。',
  '插件请求参数无效。',
  '当前任务已请求停止，未同步新的商品快照。',
  '仅完整的 Temu 在售商品任务可同步后台目录。',
  '商品快照店铺与当前任务不一致。',
  '商品快照任务已过期。',
  '商品快照范围、时间或数量无效。',
  '当前任务已在上传另一份商品快照。',
  '当前浏览器任务没有这份商品快照。',
  '商品快照已结束上传。',
  '商品快照分页的商品数量与全量读数不一致。',
  '商品快照包含无效的商品规格。',
  '同一页的商品快照内容发生变化。',
  '商品快照的规格规模超出浏览器任务上限。',
  '商品快照尚未接收完整。',
  '商品快照存在重复规格或未读全。',
]);

export function workerEndpoint(input) {
  const url = new URL(input);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.hash || url.search ||
      !url.pathname.replace(/\/$/u, '').endsWith('/api/worker')) {
    throw new Error('请输入 HTTPS 派单地址，开发环境可使用本机回环地址。');
  }
  return url.href.replace(/\/$/u, '');
}

export function createCrossBorderWorker({ api, storage, fetcher = fetch, execute, setAlarm, clearAlarm, temuLogin,
    focusTab = async () => false,
    fulfillmentRelay, readWorkbenchScope, contentWorkbench, loginPermissionFlow, readCurrentPricingShop,
    interval = setInterval, clearInterval: clear = clearInterval,
    schedule = setTimeout, unschedule = clearTimeout, now = Date.now } = {}) {
  let running;
  let receiving;
  let pairing;
  let executing;
  let retryTimer;
  let failures = 0;
  let legacyUntil = 0;
  const current = async () => (await storage.get([CONFIG, JOURNAL, STATUS]));
  const record = async (device, status) => storage.set({ [STATUS]: { deviceName: device?.name, ...status } });
  function cancelRetry() {
    if (retryTimer !== undefined) unschedule(retryTimer);
    retryTimer = undefined;
  }

  // Only browser-supplied sender IDs. Never accept a window ID from a task or a document.
  const workbookSenders = new Map();
  async function post({ base, token, workbenchUrl, workbenchTransport }, route, body, { timeout = 12000, signal, source } = {}) {
    const deadline = AbortSignal.timeout(timeout);
    const gatewaySession = workbenchUrl || usesGatewaySession(base);
    const gatewayToken = gatewaySession && token;
    const request = workbenchTransport === 'content-script' ? contentWorkbench.request : fetcher;
    const response = await request(base + '/' + route, {
      method: 'POST', credentials: gatewaySession ? 'include' : 'omit', redirect: 'error', cache: 'no-store',
      headers: {
        'Content-Type': gatewayToken ? CGW_WORKER_CONTENT_TYPE : 'application/json',
        ...(!gatewaySession && token && { Authorization: 'Bearer ' + token }),
      },
      body: gatewayToken ? gatewayWorkerBody(token, body) : JSON.stringify(body),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    }, { workbenchUrl, timeout, ...(source && { source }) });
    if (!response.ok) {
      if (route === 'pair' && response.status === 409) {
        const failure = await response.json().catch(() => null);
        if (failure?.error === '当前账号已达到插件设备数上限。')
          throw platformAccountError('platform-account-device-limit');
      }
      let message = '任务服务请求失败（HTTP ' + response.status + '）。';
      const inventoryUpload = route === 'inventory-snapshot';
      if ((gatewaySession && response.status === 401) || inventoryUpload) {
        const error = await response.json().catch(() => null);
        if (gatewaySession && response.status === 401 && String(error?.code) === '-702')
          message = '请先在当前 Chrome 登录已配置的工作台。';
        else if (inventoryUpload && inventorySnapshotErrors.has(error?.error))
          message = `${error.error.slice(0, -1)}（HTTP ${response.status}）。`;
      }
      throw Object.assign(new Error(message), { status: response.status, ...(inventoryUpload && { inventorySnapshotMessage: message }) });
    }
    return response.json();
  }

  async function complete(config, entry) {
    try {
      await post(config, 'complete', { id: entry.id, lease: entry.lease, result: entry.result });
    } catch (error) {
      if (![404, 409, 410].includes(error.status)) throw error;
      // Stale work has already been reconciled by the task service.
      await record(config, { status: 'lease-ended', taskId: entry.id });
      await storage.remove(JOURNAL);
      return;
    }
    await storage.remove(JOURNAL);
    await record(config, { status: entry.result.status, taskId: entry.id });
  }

  async function nextTask(config, signal) {
    if (now() >= legacyUntil) {
      try {
        return await post(config, 'next', { waitMs: nextWaitMs },
          { timeout: nextRequestTimeout, signal });
      } catch (error) {
        if (error?.status !== 400) throw error;
        // Hosts predating waitMs reject additional fields. Recheck on a later request.
        legacyUntil = now() + 5 * 60 * 1000;
      }
    }
    return post(config, 'next', {}, { signal });
  }

  async function receive(signal) {
    const stored = await current();
    const config = stored[CONFIG];
    if (!config || signal.aborted) return;
    const previous = stored[JOURNAL];
    if (previous?.deviceId === config.deviceId) {
      receiving = undefined;
      // A worker process may be stopped during a browser operation. Recover only
      // the receipt when a final click may already have happened.
      const mayWrite = previous.mayWrite ?? (mutatingActions.has(previous.action) || previous.action === 'pricing_preview');
      const result = previous.result || (mayWrite
        ? { status: 'submission_unknown', message: '插件在操作期间重启，请核对 Temu 操作回执。' }
        : { status: 'failed', message: '插件在读取期间重启，请重新派发读取任务。' });
      await complete(config, { ...previous, result });
      return 0;
    }
    const { task } = await nextTask(config, signal);
    if (!task) {
      if (!signal.aborted && stored[STATUS]?.status === 'connection-error') await record(config, { status: 'paired' });
      return now() < legacyUntil ? legacyRetryMs : 500;
    }
    receiving = undefined;
    if (typeof task.id !== 'string' || !task.id || typeof task.lease !== 'string' || !task.lease) {
      throw new Error('收到无效的任务或租约。');
    }
    const fillsTemuForm = task.action === 'list' && task.params?.platform === 'temu' && task.params.mode === 'fill';
    const mayWrite = mutatingActions.has(task.action) && !fillsTemuForm ||
      task.action === 'campaign_preview' && task.params?.submitEnrollment === true ||
      task.action === 'pricing_preview' && task.params?.executionMode === 'configured';
    const entry = { deviceId: config.deviceId, id: task.id, lease: task.lease, action: task.action, mayWrite };
    await storage.set({ [JOURNAL]: entry });
    await record(config, { status: 'running', taskId: task.id });
    const controller = new AbortController();
    const stop = () => controller.abort(taskStop);
    executing = { id: task.id, config, stop };
    const handleCancellation = response => {
      if (response?.cancelRequested !== true) return false;
      stop();
      return true;
    };
    let renewing = Promise.resolve();
    const renew = interval(() => {
      renewing = renewing.then(() => post(config, 'renew', { id: task.id, lease: task.lease }))
        .then(handleCancellation)
        .catch(() => controller.abort(new Error('任务租约无法续期。')));
    }, 30000);
    const supportsProgress = progressActions.has(task.action);
    const leaseBody = { id: task.id, lease: task.lease };
    let progressAvailable = supportsProgress;
    let progressActive = true;
    let lastFocus;
    let tabId;
    let pending = 0;
    let reporting = Promise.resolve();
    const isActiveTab = target => progressActive && !controller.signal.aborted && tabId === target;
    const sendProgress = body => post(config, 'progress', { ...leaseBody, ...body },
      { timeout: progressTimeoutMs, signal: controller.signal });
    function syncProgress(progress) {
      if (!progressAvailable || !progressActive) return Promise.resolve();
      pending++;
      reporting = reporting.then(async () => {
        if (!progressAvailable || !progressActive || controller.signal.aborted) return;
        const response = await sendProgress(progress ? { progress } : {});
        if (handleCancellation(response)) return;
        const focus = response?.focus;
        if (!progressActive || typeof focus?.id !== 'string' || !Number.isSafeInteger(focus.tabId)) return;
        if (lastFocus?.id !== focus.id) {
          let focused = false;
          if (isActiveTab(focus.tabId)) {
            try { focused = await focusTab(focus.tabId, () => isActiveTab(focus.tabId)); } catch { /* Closed or changed tab. */ }
          }
          lastFocus = { id: focus.id, status: focused ? 'focused' : 'unavailable' };
        }
        if (progressActive && !controller.signal.aborted)
          handleCancellation(await sendProgress({ focusResult: lastFocus }));
      }).catch(error => {
        if (error?.status === 404) progressAvailable = false;
      }).finally(() => { pending--; });
      return reporting;
    }
    function reportProgress(progress) {
      tabId = Number.isSafeInteger(progress?.tabId) && progress.tabId > 0 ? progress.tabId : undefined;
      return syncProgress(progress);
    }
    const focusPoll = supportsProgress ? interval(() => {
      if (tabId !== undefined && pending === 0) void syncProgress();
    }, focusPollMs) : undefined;
    let result;
    try {
      controller.signal.throwIfAborted();
      // Pin both worksheet readers to the paired workbench, even if another Chrome
      // window receives focus while the worker is waiting for the task.
      const workbookTab = ['temu_workbook_read', 'pricing_sheet_read'].includes(task.action) &&
        config.workbenchUrl && api?.tabs?.query &&
        await preferredWorkbenchTab(api, new Set([new URL(config.workbenchUrl).origin]), workbookSenders.get(task.id))
          .catch(() => null);
      workbookSenders.delete(task.id);
      controller.signal.throwIfAborted();
      result = await execute(task, { signal: controller.signal, mediaOrigins: config.mediaOrigins,
        ...(Number.isInteger(workbookTab?.windowId) && { workbookWindowId: workbookTab.windowId }),
        workerOrigin: new URL(config.base).origin, workerBase: config.base,
        ...(config.workbenchTransport === 'content-script' && {
          loopbackMediaBase: config.loopbackMediaBase,
          fetchWorkerMedia: (url, options) => contentWorkbench.request(url, options,
            { workbenchUrl: config.workbenchUrl, timeout: WORKER_MEDIA_TIMEOUT }),
        }),
        ...(task.action === 'temu_shop_probe' && temuLogin && {
          recoverTemuLogin: input => temuLogin.recoverForBot(config, input),
        }),
        ...(temuSessionActions.has(task.action) && task.params?.platform === 'temu' && temuLogin && {
          recoverAuthorizedTemuLogin: input => temuLogin.recoverForBot(config, { ...input, savedAccountOnly: true }),
          validateTemuSession: shop => temuLogin.validateBotSession(config, shop),
        }),
        ...(['temu_inventory', 'temu_listing_review'].includes(task.action) && {
          ...(task.action === 'temu_inventory' && {
            ...(task.catalogMode === 'parallel' && {
              async startCatalog(fields, { signal }) {
                try {
                  return await post(config, 'inventory-snapshot', { ...fields, phase: 'background', ...leaseBody }, { signal });
                } catch (error) {
                  // A rolling deployment may route this request to an older schema.
                  if (error?.status === 400) return null;
                  throw error;
                }
              },
            }),
            ...(task.catalogMode === 'supplement' && { supplementShopId: task.catalogShopId }),
            readCatalogPage: (fields, { signal }) =>
              post(config, 'inventory-snapshot', { ...fields, phase: 'catalog', ...leaseBody }, { signal, timeout: 95000 }),
          }),
          uploadInventory: (fields, { signal = controller.signal } = {}) =>
            post(config, 'inventory-snapshot', { ...fields, ...leaseBody }, { signal }),
          ...(temuLogin?.operationRegion && { resolveInventoryRegion: name => temuLogin.operationRegion(config, name) }),
          uploadOpsData: (fields, { signal = controller.signal } = {}) =>
            post(config, 'shop-ops-sync', { ...fields, ...leaseBody }, { signal }),
        }),
        ...(supportsProgress && { reportProgress }) });
    } catch (error) {
      if (controller.signal.reason !== taskStop)
        result = { status: mayWrite && controller.signal.aborted ? 'submission_unknown' : 'failed',
          message: controller.signal.aborted ? '插件失去任务租约，请核对结果。'
            : String(error?.message || '插件动作未完成。').slice(0, 400) };
    } finally {
      progressActive = false;
      if (focusPoll !== undefined) clear(focusPoll);
      clear(renew);
      await renewing;
      await reporting;
      executing = undefined;
    }
    if (controller.signal.reason === taskStop && !['completed', 'submission_unknown'].includes(result?.status)) {
      result = mayWrite
        ? { status: 'submission_unknown', message: '已停止浏览器后续操作，请在卖家中心核对是否已提交。' }
        : { status: 'cancelled', message: '已停止浏览器任务。' };
    }
    // Workbook rows belong to the scoped server receipt. Retry an interrupted read instead of journaling those rows.
    if (task.action !== 'temu_workbook_read') await storage.set({ [JOURNAL]: { ...entry, result } });
    await complete(config, { ...entry, result });
    return 0;
  }

  function tick() {
    if (running || pairing) return running;
    cancelRetry();
    if (temuLogin?.isSwitching()) {
      retryTimer = schedule(() => { retryTimer = undefined; void tick(); }, 1500);
      return;
    }
    const controller = new AbortController();
    receiving = controller;
    running = receive(controller.signal).then(delay => {
      failures = 0;
      return delay;
    }).catch(async error => {
      if (controller.signal.aborted) return;
      try {
        const state = await current();
        const last = state[STATUS];
        const message = error?.message || '暂时无法连接任务服务。';
        if (last?.status !== 'connection-error' || last.message !== message)
          await record(state[CONFIG], { status: 'connection-error', message });
      } catch { /* The next connection attempt also reopens local storage. */ }
      if (error?.status === 401 || error?.status === 403) return retryMaxMs;
      failures = Math.min(failures + 1, 7);
      return Math.min(retryMaxMs, retryMinMs * 2 ** (failures - 1));
    }).then(delay => {
      running = receiving = undefined;
      if (!pairing && delay !== undefined) {
        retryTimer = schedule(() => {
          retryTimer = undefined;
          void tick();
        }, delay);
      }
    });
    return running;
  }

  async function manage(message) {
    const { type, url, code, name, mediaOrigins, workbenchUrl } = message;
    if (temuLogin && type.startsWith('pl.crossBorder.temu-login-')) {
      const config = (await current())[CONFIG];
      if (type === 'pl.crossBorder.temu-login-status') return temuLogin.status(config);
      if (pairing || running && !receiving) throw Error('请等待当前浏览器任务结束后再操作 Temu 账号。');
      pairing = true;
      cancelRetry();
      receiving?.abort();
      try {
        await running;
        return await temuLogin.manage(message, config);
      } finally {
        pairing = false;
        if (config) void tick();
      }
    }
    if (type === 'pl.crossBorder.status') {
      const state = await current();
      const config = state[CONFIG];
      return { paired: Boolean(config), name: config?.name, workbenchUrl: config?.workbenchUrl,
        ...(state[STATUS] || {}), campaignImportMode: "independent-sites" };
    }
    if (type === 'pl.crossBorder.poll') {
      void tick();
      return { queued: true };
    }
    const disconnect = type === 'pl.crossBorder.disconnect';
    const configureWorkbench = type === 'pl.crossBorder.configure-workbench';
    if (!disconnect && !configureWorkbench && type !== 'pl.crossBorder.pair') throw new Error('未知的派单设置。');
    if (pairing || running && !receiving || temuLogin?.isSwitching()) throw new Error('请等待当前插件任务结束。');
    pairing = true;
    cancelRetry();
    receiving?.abort();
    let connected = true;
    try {
      await running;
      if (disconnect) {
        await storage.remove([CONFIG, JOURNAL, STATUS, SAVED_WORKBENCHES]);
        await clearAlarm();
        connected = false;
        return { paired: false };
      }
      if (configureWorkbench) {
        const config = (await current())[CONFIG];
        if (!config) throw new Error('请先连接派单服务。');
        const { workbenchTransport, loopbackMediaBase, ...legacy } = config;
        if (workbenchTransport === 'content-script' && workbenchUrl === config.workbenchUrl)
          return { paired: true };
        await storage.set({ [CONFIG]: { ...legacy, workbenchUrl: workbenchEndpoint(workbenchUrl, config.base) } });
        await record(config, { status: 'paired' });
        return { paired: true };
      }
      const base = workerEndpoint(url);
      const origins = normalizeMediaOrigins(mediaOrigins);
      const deviceName = String(name || '').trim().slice(0, 60);
      if (!deviceName || typeof code !== 'string' || !/^[A-Za-z0-9_-]{5,160}$/u.test(code.trim())) {
        throw new Error('请填写 Bot 提供的配对码和设备名称。');
      }
      const connection = { base, workbenchUrl: workbenchEndpoint(workbenchUrl, base) };
      const { token, deviceId } = await post(connection, 'pair', { code: code.trim(), deviceName });
      if (!tokenFormat.test(token || '') || typeof deviceId !== 'string' || !deviceId) throw new Error('配对响应无效。');
      const config = { ...connection, name: deviceName, deviceId, token, mediaOrigins: origins };
      await storage.remove(JOURNAL);
      await storage.set({ [CONFIG]: config });
      await record(config, { status: 'paired' });
      await setAlarm();
      return { paired: true, name: deviceName };
    } finally {
      pairing = false;
      failures = legacyUntil = 0;
      if (connected) void tick();
    }
  }

  async function pairedScope(config, source) {
    const { scope } = await post(config, 'device-scope', {}, { source }).catch(error => {
      if ([401, 403].includes(error?.status)) throw platformAccountError('platform-account-pairing');
      throw error;
    });
    if (!validPlatformAccountScope(scope)) throw platformAccountError('platform-account-pairing');
    return scope;
  }

  async function requireWorkbenchScope(sender, expected) {
    const scope = await readWorkbenchScope(sender);
    if (!validPlatformAccountScope(scope)) throw platformAccountError('platform-account-workbench');
    if (expected && !matchesPlatformAccountScope(expected, scope)) throw platformAccountError('platform-account-identity');
    return scope;
  }

  const sameConnection = (left, right) => [
    'deviceId', 'token', 'base', 'workbenchUrl', 'workbenchTransport', 'loopbackMediaBase',
  ].every(key => left?.[key] === right?.[key]);

  async function requireConnection(config) {
    const latest = (await current())[CONFIG];
    if (!sameConnection(config, latest)) throw platformAccountError('platform-account-pairing');
    return latest;
  }

  async function accountOverview(config, sender, scope) {
    const overview = await temuLogin.managePlatformAccounts('list', {}, config, scope);
    return await loginPermissionFlow?.pendingFor(sender, config)
      ? { ...overview, loginPermissionPending: true } : overview;
  }

  // Multiple restored tabs can announce readiness before the first pair completes.
  // Share only the in-flight operation. Every caller rechecks its own document/scope.
  let recovering;
  async function recoverConnection(sender, preferredOrigin) {
    const { origin } = sender.page;
    if (preferredOrigin && !(await current())[CONFIG] && await preferredOrigin() !== origin)
      throw platformAccountError('platform-account-pairing');
    if (recovering) {
      if (recovering.origin !== origin) throw platformAccountError('platform-account-pairing');
      return recovering.promise;
    }
    const promise = connectWorkbench(sender, true).then(() => undefined).finally(() => { recovering = undefined; });
    recovering = { origin, promise };
    return promise;
  }

  // Only the active CONFIG polls for tasks. Saved devices are candidates, never
  // proof of identity. Verify each token on its original gateway before reuse.
  async function resumeWorkbench(saved, connection, sender, scope, previous) {
    for (const row of saved) {
      const config = row?.config;
      if (config?.workbenchTransport !== 'content-script' || config.base !== connection.base ||
          config.workbenchUrl !== connection.workbenchUrl || sameConnection(config, previous) ||
          !config.deviceId || !tokenFormat.test(config.token || '') ||
          (row.scope && !matchesPlatformAccountScope(row.scope, scope))) continue;
      try {
        if (matchesPlatformAccountScope(await pairedScope(config, sender), scope)) return config;
      } catch (error) {
        if (error?.code !== 'platform-account-pairing') throw error;
      }
    }
  }

  async function pairWorkbench(sender, browserScope, connection) {
    const { userId, tenantId, identify } = browserScope;
    const { code, workerUrl } = await post(connection, 'workbench-pair', { userId, tenantId, identify },
      { timeout: 18000, source: sender });
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{5,160}$/u.test(code)) throw platformAccountError('platform-account-pairing');
    await requireWorkbenchScope(sender, browserScope);
    const name = '本机 Chrome';
    const { token, deviceId } = await post(connection, 'pair', { code, deviceName: name }, { source: sender });
    if (!tokenFormat.test(token || '') || typeof deviceId !== 'string' || !deviceId)
      throw platformAccountError('platform-account-pairing');
    const loopbackMediaBase = loopbackMediaWorkerBase(workerUrl, sender.page.origin);
    const config = { ...connection, name, deviceId, token, mediaOrigins: [], ...(loopbackMediaBase && { loopbackMediaBase }) };
    if (!matchesPlatformAccountScope(await pairedScope(config, sender), browserScope))
      throw platformAccountError('platform-account-identity');
    return config;
  }

  async function connectWorkbench(sender, automatic = false) {
    if (!contentWorkbench) throw platformAccountError('platform-account-unavailable');
    const browserScope = await requireWorkbenchScope(sender);
    const state = await current();
    const previous = state[CONFIG];
    let previousScope;
    if (previous) {
      if (automatic) {
        checkPlatformAccountPairing(previous, sender.page);
        if (previous.workbenchTransport !== 'content-script') return;
      }
      try {
        checkPlatformAccountPairing(previous, sender.page);
        previousScope = await pairedScope(previous, sender);
      } catch (error) {
        if (error?.code !== 'platform-account-pairing') throw error;
      }
      if (automatic && previousScope && !matchesPlatformAccountScope(previousScope, browserScope))
        throw platformAccountError('platform-account-identity');
      if (matchesPlatformAccountScope(previousScope, browserScope)) {
        if (automatic) { void tick(); return; }
        if (previous.workbenchTransport === 'content-script') await contentWorkbench.register(sender);
        await requireWorkbenchScope(sender, browserScope);
        return accountOverview(await requireConnection(previous), sender, browserScope);
      }
    }
    if (state[JOURNAL] && (automatic || state[JOURNAL].deviceId === previous?.deviceId))
      throw platformAccountError('platform-account-busy');
    if (pairing || running && !receiving || temuLogin.isSwitching())
      throw platformAccountError('platform-account-busy');
    pairing = true;
    cancelRetry();
    receiving?.abort();
    try {
      await running;
      await requireConnection(previous);
      if (previous && (await current())[JOURNAL]?.deviceId === previous.deviceId)
        throw platformAccountError('platform-account-busy');
      await requireWorkbenchScope(sender, browserScope);
      await contentWorkbench.register(sender);
      const connection = contentConnection(sender.page);
      const stored = (await storage.get(SAVED_WORKBENCHES))[SAVED_WORKBENCHES];
      const saved = Array.isArray(stored) ? stored : [];
      const restored = await resumeWorkbench(saved, connection, sender, browserScope, previous);
      const config = restored || await pairWorkbench(sender, browserScope, connection);
      await requireWorkbenchScope(sender, browserScope);
      // Migrate an existing pre-upgrade connection even when its tab is closed.
      if (previous?.workbenchTransport === 'content-script' &&
          (previous.base !== connection.base || previousScope) &&
          !saved.some(row => sameConnection(row?.config, previous)))
        saved.unshift({ config: previous, scope: previousScope });
      const others = saved.filter(row => row?.config && !sameConnection(row.config, config) &&
        !(row.config.base === config.base && matchesPlatformAccountScope(row.scope, browserScope)));
      // Save a verified device even if loading the local account directory fails.
      await storage.set({ [SAVED_WORKBENCHES]: [{ config, scope: browserScope }, ...others].slice(0, 12) });
      const overview = await accountOverview(config, sender, browserScope);
      await setAlarm();
      await requireConnection(previous);
      await requireWorkbenchScope(sender, browserScope);
      await storage.set({ [CONFIG]: config, [JOURNAL]: null, [STATUS]: { deviceName: config.name, status: 'paired' } });
      return overview;
    } finally {
      pairing = false;
      failures = legacyUntil = 0;
      void tick();
    }
  }

  async function requirePairedWorkbench(sender, expectedConfig) {
    const browserScope = await requireWorkbenchScope(sender);
    const config = (await current())[CONFIG];
    checkPlatformAccountPairing(config, sender.page);
    if (expectedConfig && (
      config.deviceId !== expectedConfig.deviceId || config.base !== expectedConfig.base ||
      (config.workbenchUrl || '') !== expectedConfig.workbenchUrl))
      throw platformAccountError('platform-account-pairing');
    if (!matchesPlatformAccountScope(await pairedScope(config, sender), browserScope))
      throw platformAccountError('platform-account-identity');
    return { config, browserScope };
  }

  async function manageWorkbenchRequest(action, payload, sender) {
    if (!contentWorkbench) throw platformAccountError('platform-account-unavailable');
    const { config, browserScope } = await requirePairedWorkbench(sender);
    await requireWorkbenchScope(sender, browserScope);
    await requireConnection(config);
    const connection = { ...contentConnection(sender.page), token: config.token };
    const route = action === 'task-center' ? 'task-center' : 'shop-pricing';
    const timeout = payload.action === 'workbook-sources' &&
      ['preview-association', 'base-asset'].includes(payload.operation) ? 50000 : undefined;
    const relay = async () => post(connection, route, payload, { source: sender, timeout }).catch(error => {
      if (route === 'shop-pricing' && error?.status >= 400 && error.status < 500)
        throw platformAccountError('platform-account-' + action);
      throw error;
    });
    if (action === 'shop-pricing' && ['inspect-current', 'register-current'].includes(payload.action)) {
      if (pairing || (running && !receiving) || temuLogin?.isSwitching())
        throw platformAccountError('platform-account-busy');
      pairing = true;
      cancelRetry();
      receiving?.abort();
      try {
        await running;
        await requireConnection(config);
        const shop = await readCurrentPricingShop?.({ windowId: sender.windowId });
        if (!shop) throw platformAccountError('platform-account-pricing-shop-unverified');
        await requireWorkbenchScope(sender, browserScope);
        await requireConnection(config);
        if (payload.action === 'inspect-current') return { shop };
        if (shop.shopId !== payload.shopId || shop.shopName !== payload.shopName)
          throw platformAccountError('platform-account-pricing-shop-changed');
        const result = await relay();
        await requireWorkbenchScope(sender, browserScope);
        await requireConnection(config);
        return result;
      } finally {
        pairing = false;
        void tick();
      }
    }
    const result = await relay();
    const props = result?.ui?.props;
    if (action === 'workbook-sources' && payload.operation === 'read' && props?.action === 'temu_workbook_read' &&
        props.taskId && Number.isInteger(sender.tabId)) {
      workbookSenders.set(props.taskId, sender.tabId);
      if (workbookSenders.size > 40) workbookSenders.delete(workbookSenders.keys().next().value);
    }
    const active = executing;
    if (payload.action === 'cancel' && result?.task?.id === payload.id && result.task.status === 'stopping' &&
        active?.id === payload.id && sameConnection(active.config, config))
      active.stop();
    await requireWorkbenchScope(sender, browserScope);
    await requireConnection(config);
    return result;
  }

  let catalogAuthorization;
  async function manageRichImageCatalog(payload, sender) {
    if (!readWorkbenchScope) throw platformAccountError('platform-account-unavailable');
    const config = (await current())[CONFIG];
    checkPlatformAccountPairing(config, sender.page);
    const connection = value => JSON.stringify([
      value?.token, value?.deviceId, value?.base, value?.workbenchUrl, value?.workbenchTransport,
    ]);
    const key = JSON.stringify([connection(config), sender.page.origin, sender.tabId, sender.documentId]);
    if (catalogAuthorization?.key !== key || catalogAuthorization.expires <= now()) {
      const verified = Promise.all([
        post(config, 'device-scope', {}, { source: sender }),
        readWorkbenchScope(sender),
      ]).then(([{ scope }, browserScope]) => {
        if (!matchesPlatformAccountScope(scope, browserScope)) throw platformAccountError('platform-account-identity');
      });
      const entry = { key, expires: now() + 10_000, verified };
      catalogAuthorization = entry;
      void verified.catch(() => {
        if (catalogAuthorization === entry) catalogAuthorization = undefined;
      });
    }
    await catalogAuthorization.verified;
    if (connection((await current())[CONFIG]) !== connection(config))
      throw platformAccountError('platform-account-pairing');
    return requestRichImageCatalog(payload);
  }

  const grantReceipts = new Map();
  async function managePlatformAccounts(input, sender, expectedConfig) {
    const { action, payload } = platformAccountRequest(input);
    if (!readWorkbenchScope) throw platformAccountError('platform-account-unavailable');
    if (['task-center', 'workbook-sources', 'temu-operations-probe', 'temu-inventory', 'shop-pricing'].includes(action))
      return manageWorkbenchRequest(action, payload, sender);
    if (action === 'connect') return connectWorkbench(sender);
    if (action === 'tiktok-shop') {
      if (!payload) throw platformAccountError('platform-account-invalid');
      const { config, browserScope } = await requirePairedWorkbench(sender, expectedConfig);
      const check = async () => {
        await requireWorkbenchScope(sender, browserScope);
        await requireConnection(config);
      };
      await check();
      const result = await manageTiktokShop(api, payload, check, sender.tabId, browserScope);
      await check();
      return result;
    }
    if (action === 'local-inventory-query') {
      const { config, browserScope } = await requirePairedWorkbench(sender, expectedConfig);
      await requireWorkbenchScope(sender, browserScope);
      return queryLocalTemuInventory(payload.shopName, { ...payload, scope: 'active', storage: api.storage.local, workerBase: config.base });
    }
    if (!temuLogin?.managePlatformAccounts) throw platformAccountError('platform-account-unavailable');
    const { config, browserScope } = await requirePairedWorkbench(sender, expectedConfig);

    if (action === 'temu-grant-saved') {
      const saved = grantReceipts.get(payload.receipt);
      if (!saved || saved.tab !== sender.tabId || !matchesPlatformAccountScope(saved.scope, browserScope))
        throw platformAccountError('platform-account-invalid');
      grantReceipts.delete(payload.receipt);
      await saved.close().catch(() => {});
      return { closed: true };
    }
    const invoke = async (operation = action) => {
      if (operation === 'temu-fulfillment-shop' || operation === 'temu-fulfillment-draft' && payload.route) {
        if (!fulfillmentRelay) throw platformAccountError('platform-account-fulfillment-route');
        return routeFulfillment({ ...fulfillmentRelay(), api, action, payload, scope: browserScope,
          recover: (region, page, signal) => temuLogin.recoverForGrant(config, { ...payload, region }, page.id, signal),
          normal: () => temuLogin.managePlatformAccounts('check-shop', {}, config, browserScope),
          check: async () => {
            await requireWorkbenchScope(sender, browserScope);
            await requireConnection(config);
          },
        });
      }
      if (operation === 'temu-grant' || operation === 'temu-fulfillment-draft') {
        const check = async () => {
          await requireConnection(config);
          await requireWorkbenchScope(sender, browserScope);
          const { current: shop } = await accountOverview(config, sender, browserScope);
          if (shop?.status !== 'logged-in' || shop.platformId !== 'temu' || (shop.accountId || '') !== payload.accountId ||
              shop.shopName !== payload.shopName || String(shop.shopId) !== payload.shopId)
            throw platformAccountError('platform-account-grant-shop');
        };
        if (operation === 'temu-fulfillment-draft') return prepareTemuFulfillment(api, payload, check,
          payload.accountId ? (region, page, signal) => temuLogin.recoverForGrant(config, { ...payload, region }, page.id, signal) : undefined);
        return grantTemuToken(api, payload, check, (key, close) => {
          grantReceipts.set(key, { tab: sender.tabId, scope: browserScope, close });
          setTimeout(() => grantReceipts.delete(key), 120000);
        }, (id, signal) => temuLogin.recoverForGrant(config, payload, id, signal));
      }
      const latest = await requireConnection(config);
      if (operation === 'list') return accountOverview(latest, sender, browserScope);
      if (operation === 'open' && await loginPermissionFlow?.focusFor(sender, config))
        return accountOverview(latest, sender, browserScope);
      return temuLogin.managePlatformAccounts(operation, payload, latest, browserScope);
    };
    if (action === 'list' || action === 'open' ||
        action === 'refresh' && (temuLogin.isSwitching() || running && !receiving)) {
      await requireWorkbenchScope(sender, browserScope);
      return invoke(action === 'refresh' ? 'list' : action);
    }
    if (pairing || (running && !receiving) || (temuLogin.isSwitching() && action !== 'delete'))
      throw platformAccountError('platform-account-busy');
    pairing = true;
    cancelRetry();
    receiving?.abort();
    try {
      await running;
      try {
        await requireWorkbenchScope(sender, browserScope);
        return await invoke();
      } catch (error) {
        if (action !== 'login' || expectedConfig || error?.code !== 'platform-account-seller-permission' || !loginPermissionFlow)
          throw error;
        await requireWorkbenchScope(sender, browserScope);
        const overview = await invoke('list');
        if (!await loginPermissionFlow.open({ payload, sender, config })) throw error;
        return { ...overview, loginPermissionPending: true };
      }
    } finally {
      pairing = false;
      void tick();
    }
  }

  const resumeTemuLogin = (payload, sender, expectedConfig) => managePlatformAccounts({ ...payload, action: 'login' }, sender, expectedConfig);
  async function relayListingContext(scope, baseUrl) {
    const config = (await current())[CONFIG];
    if (!config || new URL(config.base).origin !== new URL(baseUrl).origin) return {};
    const saved = (await storage.get(SAVED_WORKBENCHES))[SAVED_WORKBENCHES];
    const matched = Array.isArray(saved) && saved.some(row => sameConnection(row?.config, config) &&
      matchesPlatformAccountScope(row.scope, scope));
    if (!matched || !temuLogin) return {};
    return { mediaOrigins: config.mediaOrigins, validateTemuSession: async shop => {
      await requireConnection(config);
      return temuLogin.validateBotSession(config, shop);
    } };
  }
  async function privateAccount(scope, id, privateApi, verify) {
    const config = (await current())[CONFIG];
    const check = async () => {
      await verify();
      if (!config || !matchesPlatformAccountScope(await pairedScope(config), scope))
        throw platformAccountError('platform-account-identity');
      await requireConnection(config);
    };
    await check();
    return temuLogin.privateAccount(config, scope, id, privateApi, check);
  }
  return { privateAccount, manage, managePlatformAccounts, manageRichImageCatalog, resumeTemuLogin, recoverConnection, tick, relayListingContext, async start() {
    if ((await current())[CONFIG]) {
      await setAlarm();
      void tick();
    }
  } };
}

export function installCrossBorderWorker({ api = chrome, execute, fulfillmentRelay }) {
  const contentWorkbench = createContentWorkbenchTransport(api);
  const loginPermissionFlow = installTemuLoginPermissionFlow(api, (...args) => worker.resumeTemuLogin(...args));
  const worker = createCrossBorderWorker({
    fulfillmentRelay, api, storage: api.storage.local, fetcher: createWorkerFetcher(api), execute,
    temuLogin: api.storage.session && createTemuLoginAccounts(api),
    contentWorkbench, loginPermissionFlow,
    focusTab: (tabId, isCurrent) => focusTemuTaskTab(api, tabId, isCurrent),
    readWorkbenchScope: sender => readPlatformAccountScope(api, sender),
    readCurrentPricingShop: options => readCurrentTemuPricingShop(api, { ...options, create: false }),
    setAlarm: async () => {
      if (!await api.alarms.get(WORKER_ALARM)) await api.alarms.create(WORKER_ALARM, { periodInMinutes: 1 });
    },
    clearAlarm: () => api.alarms.clear(WORKER_ALARM),
  });
  api.alarms.onAlarm.addListener(alarm => { if (alarm.name === WORKER_ALARM) void worker.tick(); });
  api.runtime.onStartup?.addListener(() => { worker.start().catch(() => {}); });
  const originsReady = loadConfiguredWorkbenchOrigins({ runtime: api.runtime });
  const mayBeDynamicWorkbench = sender => {
    try {
      const page = new URL(sender?.url || '');
      return page.protocol === 'https:' && ['/ai-shop-cross-country', '/ai-shop-cross-country/'].includes(page.pathname);
    } catch { return false; }
  };
  const restore = async source => {
    const origins = await workbenchOrigins();
    if (!origins.has(source.page.origin)) throw platformAccountError('platform-account-pairing');
    await worker.recoverConnection(source, () => preferredWorkbench(api, origins));
  };
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === 'pl.crossBorder.workbench-allow-origin') {
      const immediate = platformAccountContentSender(sender, api.runtime.id);
      if (immediate) {
        respond({ allowed: true });
        return false;
      }
      if (!mayBeDynamicWorkbench(sender)) {
        respond({ allowed: false });
        return false;
      }
      void originsReady.then(
        () => respond({ allowed: Boolean(platformAccountContentSender(sender, api.runtime.id)) }),
        () => respond({ allowed: false }),
      );
      return true;
    }
    if (message?.type === 'pl.crossBorder.workbench-ready') {
      const immediate = platformAccountContentSender(sender, api.runtime.id);
      if (!immediate && !mayBeDynamicWorkbench(sender)) return false;
      void (async () => {
        const source = immediate || (await originsReady, platformAccountContentSender(sender, api.runtime.id));
        if (!source) return false;
        await contentWorkbench.register(source);
        await restore(source);
        return true;
      })().then(ok => respond(ok), () => respond(false));
      return true;
    }
    if (!message?.type?.startsWith?.('pl.crossBorder.') || sender?.id !== api.runtime.id ||
        sender.url !== api.runtime.getURL('sidepanel/index.html')) return false;
    worker.manage(message).then(value => respond({ ok: true, value }), error => respond({ ok: false, error: error.message }));
    return true;
  });
  api.runtime.onMessageExternal?.addListener((message, sender, respond) => {
    if (message?.type !== PLATFORM_ACCOUNT_MESSAGE && message?.type !== RICH_IMAGE_CATALOG_MESSAGE) return false;
    const immediate = platformAccountSender(sender);
    if (!immediate && !mayBeDynamicWorkbench(sender)) return false;
    const dispatchExternal = trustedSender => {
      if (message.type === RICH_IMAGE_CATALOG_MESSAGE) {
        return worker.manageRichImageCatalog(message.payload, trustedSender)
          .then(respond, error => respond(platformAccountFailure(error)));
      }
      // A logged-out page can become signed in after document_idle without navigating.
      const readAccount = ['list', 'observe', 'check-shop'].includes(message.payload?.action);
      const request = () => worker.managePlatformAccounts(message.payload, trustedSender);
      return request().catch(async error => {
        if (!readAccount || error.code !== 'platform-account-pairing') throw error;
        await restore(trustedSender);
        return request();
      }).then(result => respond({ ok: true, result }), error => respond(platformAccountFailure(error)));
    };
    if (immediate) {
      void dispatchExternal(immediate);
      return true;
    }
    void originsReady.then(() => {
      const trustedSender = platformAccountSender(sender);
      if (!trustedSender) {
        respond(platformAccountFailure(platformAccountError('platform-account-pairing')));
        return;
      }
      return dispatchExternal(trustedSender);
    });
    return true;
  });
  worker.start().catch(() => {});
  return worker;
}

export async function focusTemuTaskTab(api, tabId, isCurrent) {
  const matches = value => {
    try {
      const url = new URL(value);
      if (url.origin === 'https://seller.kuajingmaihuo.com')
        return url.pathname === '/settle/seller-login' && !url.username && !url.password;
      return ['https://agentseller.temu.com', 'https://agentseller-eu.temu.com', 'https://agentseller-us.temu.com'].includes(url.origin) &&
        !url.username && !url.password;
    } catch { return false; }
  };
  const tab = await api.tabs.get(tabId);
  if (!isCurrent() || !matches(tab.url) || tab.pendingUrl && !matches(tab.pendingUrl) || !Number.isInteger(tab.windowId)) return false;
  const activated = await api.tabs.update(tabId, { active: true });
  if (!isCurrent() || !matches(activated?.url) || activated.windowId !== tab.windowId ||
      activated.pendingUrl && !matches(activated.pendingUrl)) return false;
  const focused = await api.windows.update(tab.windowId, { focused: true });
  return focused?.focused === true;
}
