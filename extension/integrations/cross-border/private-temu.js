import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { readTemuAccountShops } from './temu-account-shops.js';
import { createCrossBorderRelay } from './relay.js';
import { sessionApi, privateBindingKey as bindingKey } from './browser-session.js';
import { matchesPlatformAccountScope } from './platform-account-bridge.js';
import { createRelayClient } from '../../lib/relay/client.js';
import { RELAY_CONFIG_STORAGE_KEY } from '../../lib/relay/identity.js';
import { FLOW_RELEASE_STORAGE_KEYS } from '../../lib/flow-release/contract.js';

const prefix = 'pl.temu.private.';
const allowed = new Set(['temu_shop_probe', 'temu_orders', 'temu_collect']);
const fail = message => ({ status: 'failed', errorCode: 'private_session', errorMessage: message });
const mismatch = '登录账号、店铺或中继已变化，请重新连接隐身窗口。';

// Namespace the entire relay protocol, including device id, auth sequence,
// outstanding leases and revocations. Never copy the normal browser token.
export function privateStore(area) {
  const key = k => prefix + k;
  return {
    async get(k) { return (await area.get(key(k)))[key(k)]; },
    async set(k, value) { await area.set({ [key(k)]: value }); },
    async setMany(values) {
      await area.set(Object.fromEntries(Object.entries(values).map(([k, v]) => [key(k), v])));
    },
    async remove(k) { await area.remove(key(k)); },
    async removeMany(keys) { await area.remove(keys.map(key)); },
  };
}

// Only the explicit local connect action may log in. A remote task can neither
// choose credentials nor force logout, including on a stale or ambiguous page.
export async function verifyPrivateShop(api, account, signal, login = false, {
  session = hostedSession, membership = readTemuAccountShops,
} = {}) {
  const privateWindowId = api.privateWindowId;
  const read = keepLoginTab => session('temu', { chromeApi: api, windowId: privateWindowId, signal,
    accountOnly: true, region: 'global', fresh: true, keep: true, keepLoginTab, waitForSellerRedirect: true });
  let seller;
  try {
    seller = await read(login);
  } catch (error) {
    if (!login || error.code !== 'hosted-login' || !error.login?.owned ||
        error.login.windowId !== privateWindowId) throw error;
    const source = await api.tabs.get(error.login.tabId);
    await account.login(source, signal);
    seller = await read(false);
  }
  try {
    if (!seller.tab?.incognito || seller.tab.windowId !== privateWindowId) throw Error(mismatch);
    const info = await membership(api, seller, signal, { privateWindowId });
    if (!info?.shopId || (account && !account.shops.some(row => String(row.shopId) === info.shopId && row.shopName === seller.name)))
      throw Error('隐身窗口的当前店铺与所选账号不符或登录已失效，已停止，未退出登录。');
    return { shopName: seller.name, shopId: info.shopId, ...(account === null && { shopIds: info.shops.map(row => row.shopId) }) };
  } finally { await seller.release(); }
}

export function privateTasks({ api, binding, verify, account, signal, probe = verifyPrivateShop,
  executor = createCrossBorderRelay({ api }) }) {
  let queue = Promise.resolve();
  const capabilities = executor.capabilities.filter(c => allowed.has(c.id) && c.sideEffect === 'read');
  async function run(task, options) {
    const scopedSignal = AbortSignal.any([signal, options.signal, AbortSignal.timeout(300000)]);
    const check = async () => {
      scopedSignal.throwIfAborted();
      if (options.relayBaseUrl !== binding.baseUrl ||
          !matchesPlatformAccountScope(options.getRelayScope(), binding.scope) ||
          !matchesPlatformAccountScope(options.relayScope, binding.scope)) throw Error(mismatch);
      await verify();
      scopedSignal.throwIfAborted();
    };
    await check();
    await account?.check?.();
    const confirmShop = async () => {
      const current = await probe(api, account, scopedSignal);
      if (current.shopId !== binding.shopId || current.shopName !== binding.shopName) throw Error(mismatch);
      await check();
    };
    const params = { ...task.params };
    if (params.shopName && params.shopName !== binding.shopName || params.shopId && String(params.shopId) !== binding.shopId)
      return fail('指定店铺与隐身窗口不一致。');
    await confirmShop();
    if (task.flowId === 'temu_shop_probe') {
      delete params.shopName;
      delete params.shopId;
    } else params.shopName = binding.shopName;
    if (task.flowId === 'temu_orders' && account && !params.orderRegion) {
      params.orderRegion = account.shops.find(shop => String(shop.shopId) === binding.shopId)?.orderRegion;
    }
    const receipt = await executor.execute({ ...task, params }, { signal: scopedSignal, scope: binding.scope,
      baseUrl: binding.baseUrl, check });
    const reported = receipt.result?.data?.shopName;
    if (reported && reported !== binding.shopName) return fail(mismatch);
    await confirmShop();
    await account?.check?.();
    scopedSignal.throwIfAborted();
    return receipt;
  }
  return {
    listSupportedFlows: () => [],
    listCapabilities: () => capabilities,
    executeDispatchedTask(task, options) {
      if (task.capabilityKind !== 'cross_border' || !capabilities.some(c => c.id === task.flowId))
        return Promise.resolve(fail('隐身窗口仅支持已授权的 Temu 读取任务。'));
      queue = queue.then(() => run(task, options)).catch(() => fail(mismatch));
      return queue;
    },
  };
}

function checkPrimary(status, binding) {
  if (!status?.authenticated || !status.enabled || !status.relayId || !status.deviceId ||
      !status.baseUrl || !matchesPlatformAccountScope(status.scope, binding.scope) ||
      status.relayId !== binding.relayId || status.baseUrl !== binding.baseUrl ||
      status.deviceId !== binding.primaryId) throw Error('请核对本机中继登录状态，并在设备标识中选择跨境电商行业。');
}

export function createPrivateRunner({ api, primary, worker, makeClient = createRelayClient, probe = verifyPrivateShop }) {
  let current, pending;
  const session = api.storage.session;
  const store = privateStore(api.storage.local);
  async function stop(preserve = false) {
    const previous = current;
    current = undefined;
    previous?.controller.abort();
    if (!preserve) await session.remove(bindingKey);
    await previous?.client?.disconnect();
  }
  async function start(binding, explicit) {
    const scoped = sessionApi(api, binding.windowId);
    const controller = new AbortController();
    const active = { binding, controller };
    current = active;
    const verify = async () => {
      const win = await api.windows.get(binding.windowId);
      if (active !== current || !win.incognito || win.type !== 'normal') throw Error(mismatch);
      checkPrimary(await primary.getStatus(), binding);
      controller.signal.throwIfAborted();
    };
    try {
      await verify();
      // The existing-session option never loads a saved account or calls login.
      const account = binding.existingOnly ? null : await worker.privateAccount(binding.scope, binding.id, scoped, verify);
      if (explicit) {
        // Reserve the account before any credentials can be used in either window.
        await verify();
        await session.set({ [bindingKey]: binding });
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
        Object.assign(binding, await probe(scoped, account, signal, !binding.existingOnly));
        await verify();
        await session.set({ [bindingKey]: binding });
      }
      const config = (await store.get(FLOW_RELEASE_STORAGE_KEYS.config)) || {};
      const relay = await store.get(RELAY_CONFIG_STORAGE_KEY);
      await store.setMany({
        [FLOW_RELEASE_STORAGE_KEYS.config]: { ...config, enabled: true, baseUrl: binding.baseUrl, industryCode: '6',
          taskPollingEnabled: true, deviceName: 'Chrome · Temu 隐身窗口', accountSlot: 'temu-private' },
        [RELAY_CONFIG_STORAGE_KEY]: { ...relay, enabled: true, preferredLeader: false },
      });
      await verify();
      const tasks = privateTasks({ api: scoped, binding, verify, account, signal: controller.signal, probe });
      const client = makeClient({ chrome: api, storage: store, sessionStorage: privateStore(session),
        flowTasks: tasks, alarms: { async create() {}, async clear() {} },
        bridgeExecutor: { async execute() { return { ok: false, errorCode: 'unsupported_capability' }; } },
      });
      active.client = client;
      await client.connect();
    } catch (error) {
      if (current === active) await stop();
      throw error;
    }
  }
  async function status() {
    const active = current;
    const state = await active?.client?.getStatus();
    if (active !== current) return { enabled: false };
    const binding = active?.binding || (await session.get(bindingKey))[bindingKey];
    return { enabled: Boolean(binding), shopName: binding?.shopName, online: Boolean(state?.authenticated &&
      state.relayId === active.binding.relayId && matchesPlatformAccountScope(state.scope, active.binding.scope)),
      message: state?.bootstrapError || '' };
  }
  async function connect(id) {
    if (pending) await pending;
    if (current || (await session.get(bindingKey))[bindingKey]) throw Error('隐身执行端已启动，请先停止接单。');
    const windows = (await api.windows.getAll({ windowTypes: ['normal'] })).filter(w => w.incognito);
    if (windows.length !== 1) throw Error('请允许插件在隐身模式下运行，并只打开一个目标隐身窗口。');
    const { scope, relayId, baseUrl, deviceId } = await primary.getStatus();
    if (current || pending) throw Error('正在连接隐身窗口。');
    await start({ scope, relayId, baseUrl, primaryId: deviceId, windowId: windows[0].id, id, existingOnly: id === null }, true);
    return status();
  }
  async function wake() {
    if (pending) return pending;
    pending = (async () => {
      if (current) {
        const active = current;
        const status = await primary.getStatus();
        if (active !== current) return;
        if (status.enabled && !status.authenticated) {
          if (active.client) await stop(true);
          return;
        }
        try { checkPrimary(status, active.binding); }
        catch { if (current === active) await stop(); return; }
        await active.client?.kick();
        return;
      }
      const binding = (await session.get(bindingKey))[bindingKey];
      if (!binding || current) return;
      const status = await primary.getStatus();
      if (current) return;
      if (!binding.shopId || !status.enabled) return stop();
      if (status.authenticated) await start(binding, false);
    })().finally(() => { pending = null; });
    return pending;
  }
  async function removed(id) {
    const binding = current?.binding || (await session.get(bindingKey))[bindingKey];
    if (binding?.windowId === id && (!current || current.binding.windowId === id)) await stop();
  }
  return { connect, stop, status, wake, removed };
}
