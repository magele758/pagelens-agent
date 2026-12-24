import assert from 'node:assert/strict';
import test from 'node:test';
import { createCrossBorderRelay } from './relay.js';
import { authorizeTemuWindows, mergeTemuGrant } from './temu-connector.js';
import { sessionApi } from './browser-session.js';
import { privateStore, privateTasks, createPrivateRunner, verifyPrivateShop } from './private-temu.js';

const scope = { tenantId: 'tenant', userId: 'operator', identify: '1', edition: '0-6' };
const binding = { scope, baseUrl: 'https://gateway.example', windowId: 2, shopId: '72', shopName: 'Store B' };
const request = { capabilityKind: 'cross_border', flowId: 'temu_shop_probe', params: {} };
const options = { signal: new AbortController().signal, relayBaseUrl: binding.baseUrl, relayScope: scope, getRelayScope: () => scope };

function area() {
  const data = {};
  return { async get(k) { return { [k]: data[k] }; }, async set(obj) { Object.assign(data, obj); },
    async remove(key) { for (const k of [key].flat()) delete data[k]; } };
}
function browser() {
  const windows = [{ id: 1, type: 'normal', incognito: false }, { id: 2, incognito: true, type: 'normal', focused: true }];
  const tabs = windows.map(win => ({ id: win.id, windowId: win.id, incognito: win.incognito }));
  return {
    storage: { local: area(), session: area() },
    windows: { get: async id => windows.find(w => w.id === id), getAll: async () => windows },
    tabs: { get: async id => tabs.find(t => t.id === id), query: async () => tabs, remove: async id => tabs.splice(tabs.findIndex(t => t.id === id), 1),
      async create({ windowId }) {
        const tab = { id: tabs.length + 1, windowId, incognito: windowId === 2 };
        tabs.push(tab);
        return tab;
      } },
    scripting: { executeScript: async () => [] },
  };
}

test('regular and private tabs stay separate despite focus changes, including cleanup', async () => {
  const api = browser(), regular = sessionApi(api), other = sessionApi(api, 2);
  const [a, b] = await Promise.all([regular.tabs.create({}), other.tabs.create({})]);
  assert.equal(a.windowId, 1);
  assert.equal(b.windowId, 2);
  assert.deepEqual((await regular.tabs.query({})).map(t => t.id), [1, a.id]);
  await assert.rejects(regular.tabs.update(b.id, {}), /不匹配/);
  await assert.rejects(other.scripting.executeScript({ target: { tabId: a.id } }), /不匹配/);
  await assert.rejects(other.tabs.remove(2), /不匹配/);
  await other.tabs.remove(b.id);
  assert.ok(await api.tabs.get(2));
  (await api.windows.getAll()).pop();
  await assert.rejects(other.tabs.create({}), /窗口/);
});

test('private verification never logs out an existing seller and requires both name and ID', async () => {
  const api = sessionApi(browser(), 2);
  let logins = 0, releases = 0;
  const account = { shops: [binding], login() { logins++; } };
  const session = async () => ({ tab: await api.tabs.get(2), name: binding.shopName, release: async () => { releases++; } });
  const deps = { session, membership: async () => binding };
  const read = () => verifyPrivateShop(api, account, options.signal, true, deps);
  assert.equal((await read()).shopId, '72');
  await assert.rejects(readWithWrongShop(), /不符/);
  function readWithWrongShop() {
    return verifyPrivateShop(api, account, options.signal, true, { ...deps, membership: async () => ({ shopId: '73' }) });
  }
  assert.equal(logins, 0);
  assert.equal(releases, 2);
  const needLogin = Object.assign(Error('未登录'), { code: 'hosted-login', login: { owned: true, tabId: 2, windowId: 2 } });
  deps.session = async () => { if (!logins) throw needLogin; return session(); };
  await assert.rejects(verifyPrivateShop(api, account, options.signal, false, deps), /未登录/);
  await read();
  assert.equal(logins, 1);
});

test('only approved reads run, in order per endpoint, with independent queues and a fresh identity check', async () => {
  const events = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let shop = binding;
  const make = () => privateTasks({ binding, verify: async () => {}, probe: async () => shop, signal: options.signal,
    executor: { capabilities: [{ kind: 'cross_border', id: request.flowId, sideEffect: 'read' }],
      async execute(task) { events.push(task.taskId); if (task.taskId === 1) await gate; return { status: 'succeeded' }; } } });
  const first = make(), second = make();
  const a = first.executeDispatchedTask({ ...request, taskId: 1 }, options);
  const b = first.executeDispatchedTask({ ...request, taskId: 2 }, options);
  await second.executeDispatchedTask({ ...request, taskId: 3 }, options);
  assert.deepEqual(events, [1, 3]);
  release();
  assert.equal((await a).status, 'succeeded');
  await b;
  assert.deepEqual(events, [1, 3, 2]);
  for (const override of [{ flowId: 'temu_list' }, { capabilityKind: 'bridge' }, { params: { shopName: 'Store A' } }])
    assert.equal((await first.executeDispatchedTask({ ...request, ...override }, options)).status, 'failed');
  assert.equal((await first.executeDispatchedTask(request, { ...options, getRelayScope: () => null })).status, 'failed');
  shop = { ...binding, shopId: '99' };
  assert.equal((await first.executeDispatchedTask(request, options)).status, 'failed');
  assert.equal(events.length, 3);
});

test('independent storage, close or account change stops routing, never closes user tabs', async () => {
  const api = browser();
  const store = privateStore(api.storage.local);
  await store.set('device', 2);
  await api.storage.local.set({ device: 1 });
  assert.equal(await store.get('device'), 2);
  let disconnected = 0;
  const status = { scope, baseUrl: binding.baseUrl, enabled: true, authenticated: true, deviceId: 'main', relayId: 'relay' };
  const deps = { api, primary: { getStatus: async () => status }, worker: { privateAccount: async () => ({}) },
    probe: async () => ({ shopId: '72', shopName: 'Store B' }),
    makeClient: ({ flowTasks }) => {
      assert.deepEqual(flowTasks.listCapabilities(), createCrossBorderRelay({}).capabilities.filter(c => c.id.startsWith('temu_')));
      return { connect: async () => {}, disconnect: async () => { disconnected++; }, getStatus: async () => status };
    } };
  const runner = createPrivateRunner(deps);
  assert.equal((await runner.connect('target')).online, true);
  await runner.withShop(scope, 'main', async (scoped, read) => {
    assert.equal(scoped.privateWindowId, 2);
    assert.equal((await read()).shopId, '72');
  });
  await assert.rejects(runner.withShop({ ...scope, userId: 'other' }, 'main', assert.fail));
  await assert.rejects(runner.withShop(scope, 'other', assert.fail));
  await runner.removed(1);
  assert.equal(disconnected, 0);
  await runner.removed(2);
  assert.equal(disconnected, 1);
  assert.ok(await api.tabs.get(2));
  await runner.connect('target');
  status.authenticated = false;
  await runner.wake();
  assert.equal((await runner.status()).online, false);
  assert.equal((await runner.status()).enabled, true);
  status.authenticated = true;
  await runner.wake();
  assert.equal((await runner.status()).online, true);
  status.scope = { ...scope, userId: 'other' };
  await runner.wake();
  assert.equal(disconnected, 3);
  assert.equal((await runner.status()).enabled, false);
});

test('two device identities share an actual local relay and report independently', { timeout: 15000 }, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createRelayDaemon, requestRelayControl } = await import('../../../native/relay-daemon.mjs');
  const { connectWebSocket } = await import('../../../native/relay-ws.mjs');
  const { createRelayClient } = await import('../../lib/relay/client.js');
  const { RELAY_CONFIG_STORAGE_KEY } = await import('../../lib/relay/identity.js');
  const { FLOW_RELEASE_STORAGE_KEYS } = await import('../../lib/flow-release/contract.js');
  const privateDir = await mkdtemp(join(tmpdir(), 'private-relay-'));
  const extensionId = 'a'.repeat(32);
  const origin = 'chrome-extension://' + extensionId;
  const sent = [], reports = [];
  const cloud = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/identity') return Response.json(scope);
    const body = JSON.parse(String(init.body || '{}').split('\n').at(-1));
    if (pathname.endsWith('/issue')) return Response.json({ ok: true, relayToken: 'plr_test_private_integration_001',
      credential: { credentialId: 'cred-test', relayId: body.relayId, machineId: body.machineId,
        expiresAt: new Date(Date.now() + 86400000).toISOString() } }, { status: 201 });
    if (pathname.endsWith('/poll')) {
      const i = sent.findIndex(task => task.targetDeviceId === body.deviceId);
      return Response.json({ ok: true, nextPollAfterMs: 100, task: i >= 0 && !body.busy ? sent.splice(i, 1)[0] : undefined });
    }
    if (pathname.endsWith('/report')) reports.push(body);
    return Response.json({ ok: true });
  };
  const daemon = createRelayDaemon({ port: 0, privateDir, fetchImpl: cloud, pollIntervalMs: 60, fallbackPollIntervalMs: 60,
    allowedExtensionIds: [extensionId] });
  const api = browser();
  const until = async condition => {
    for (let i = 0; i < 160; i++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('Timed out: ' + condition);
  };
  let primary, runner, follower;
  try {
    const { port } = await daemon.start();
    const create = settings => createRelayClient({ ...settings, ports: [port],
      runtime: { id: extensionId, getManifest: () => ({ version: '1.0' }) },
      fetchImpl: (url, init) => String(url).startsWith('http://127.0.0.1:' + port + '/') ?
        fetch(url, { ...init, headers: { ...init?.headers, origin } }) : cloud(url, init),
      createWebSocket: url => connectWebSocket(url, { headers: { origin } }),
      nativeSend: async msg => ({ ok: true, ...await requestRelayControl('bootstrap', {
        extensionId, deviceId: msg.deviceId, scope: msg.scope, baseUrl: msg.baseUrl }, { privateDir }) }),
    });
    const regularId = 'pl-regular-device-001';
    await api.storage.local.set({ [FLOW_RELEASE_STORAGE_KEYS.config]: { enabled: true, baseUrl: binding.baseUrl,
      industryCode: '6', deviceId: regularId }, [RELAY_CONFIG_STORAGE_KEY]: { enabled: true } });
    // Chrome StorageArea supports clear, distinguishing it from a key-value adapter.
    api.storage.local.clear = api.storage.session.clear = async () => {};
    primary = create({ chrome: api, flowTasks: { listSupportedFlows: () => [], listCapabilities: () => [
      { kind: 'cross_border', id: request.flowId, sideEffect: 'read' }],
      executeDispatchedTask: async () => ({ status: 'succeeded', result: { shopName: 'Store A' } }) } });
    await primary.connect();
    await until(async () => (await primary.getStatus()).mode === 'relay_token');
    runner = createPrivateRunner({ api, primary, worker: { privateAccount: async () => ({}) },
      probe: async () => ({ shopName: binding.shopName, shopId: binding.shopId }),
      makeClient: settings => {
        // Keep the real transport, dispatcher and queue. Replace only Temu page interactions.
        const tasks = privateTasks({ ...options, binding, verify: async () => {}, probe: async () => binding,
          executor: { capabilities: settings.flowTasks.listCapabilities(), execute: async () => ({
            status: 'succeeded', result: { data: { shopName: binding.shopName } } }) } });
        follower = create({ ...settings, flowTasks: tasks });
        return follower;
      } });
    await runner.connect('shop-b');
    await until(async () => (await runner.status()).online && (await primary.getStatus()).browserCount === 2);
    const privateId = (await follower.getStatus()).deviceId;
    assert.ok(privateId && privateId !== regularId);
    for (const targetDeviceId of [regularId, privateId]) sent.push({ ...request, targetDeviceId,
      taskId: 'plt_' + targetDeviceId, leaseToken: 'lease_' + targetDeviceId });
    await until(() => reports.length === 2);
    assert.deepEqual(reports.map(r => r.result?.data?.shopName || r.result?.shopName).sort(), ['Store A', 'Store B']);
    assert.equal((await primary.getStatus()).deviceId, regularId);
  } finally {
    await runner?.stop();
    await primary?.disconnect();
    await daemon.close();
    await rm(privateDir, { recursive: true, force: true });
  }
});

test('existing session uses authenticated relay without opening the credential directory or logging in', async () => {
  const api = browser();
  const status = { scope, baseUrl: binding.baseUrl, enabled: true, authenticated: true, deviceId: 'main', relayId: 'relay' };
  const runner = createPrivateRunner({ api, primary: { getStatus: async () => status },
    worker: { privateAccount() { assert.fail('must not load saved credentials'); } },
    probe: async (scoped, account, signal, login) => {
      assert.equal(login, false);
      assert.equal(account, null);
      return verifyPrivateShop(scoped, account, signal, login, {
        session: async () => ({ tab: await scoped.tabs.get(2), name: binding.shopName, release: async () => {} }),
        membership: async () => ({ shopId: '72', shops: [binding, { shopId: '73' }] }),
      });
    },
    makeClient: () => ({ connect: async () => {}, disconnect: async () => {}, getStatus: async () => status }) });
  assert.equal((await runner.connect(null)).shopName, binding.shopName);
  assert.deepEqual((await api.storage.session.get('pl.temu.private.window'))['pl.temu.private.window'].shopIds, ['72', '73']);
  await runner.stop();
  assert.ok(await api.tabs.get(2));
});

test('Temu operations use the private API, enforce local approval and recheck shop after approval', async () => {
  const api = sessionApi(browser(), 2);
  let approval = false, shop = binding;
  const runs = [];
  const executor = createCrossBorderRelay({ api, confirm: () => ({ approved: approval }),
    temu(task, context, deps) {
      assert.equal(deps.api.privateWindowId, 2);
      runs.push(task);
      return { status: 'completed' };
    } });
  const tasks = privateTasks({ api, binding, executor, verify: async () => {}, probe: async () => shop, signal: options.signal });
  const send = (flowId, params = {}) => tasks.executeDispatchedTask({ ...request, flowId, params }, options);
  assert.equal((await send('temu_shop_probe', { identityOnly: true })).result.data.shopName, binding.shopName);
  assert.equal((await send('temu_inventory')).status, 'succeeded');
  assert.equal(runs[0].params.inventoryWorkerMode, 'tabs');
  assert.equal((await send('temu_list', { approved: true })).errorCode, 'approval_required');
  assert.equal((await send('tiktok_products')).status, 'failed');
  approval = true;
  for (const cap of tasks.listCapabilities().filter(c => c.sideEffect === 'write')) {
    assert.equal((await send(cap.id)).status, 'succeeded', cap.id);
    assert.equal(runs.at(-1).approved, true);
  }
  const count = runs.length;
  assert.equal((await send('temu_list', { pricingShop: { mallId: '88' } })).status, 'failed');
  const changed = privateTasks({ binding, api, signal: options.signal, verify: async () => {}, probe: async () => shop,
    executor: createCrossBorderRelay({ api, confirm: () => { shop = { ...binding, shopId: '88' }; return { approved: true }; },
      temu: () => { runs.push(null); } }) });
  assert.equal((await changed.executeDispatchedTask({ ...request, flowId: 'temu_list' }, options)).status, 'failed');
  assert.equal(runs.length, count);
});

test('waiting for gateway and extension reload preserve the pinned shop, disconnect removes opt-in', async () => {
  const api = browser();
  const status = { scope, baseUrl: binding.baseUrl, enabled: true, authenticated: true, deviceId: 'main', relayId: 'relay' };
  const deps = { api, primary: { getStatus: async () => status }, probe: async (_, account, signal, login) => {
    assert.equal(login, false); return binding;
  }, makeClient: () => ({ connect: async () => {}, kick: async () => {}, disconnect: async () => {}, getStatus: async () => status }) };
  const runner = createPrivateRunner(deps);
  await runner.connect(null);
  status.scope = null;
  await runner.wake();
  assert.equal((await runner.status()).enabled, true);
  status.scope = scope;
  await runner.wake();
  assert.equal((await runner.status()).online, true);
  api.storage.session = area();
  const next = createPrivateRunner(deps);
  await next.wake();
  assert.equal((await next.status()).online, true);
  await next.stop();
  await next.wake();
  assert.equal((await next.status()).enabled, false);
});

test('one local grant binds only both local devices and Temu capabilities with revision checks', async () => {
  const primary = { getStatus: async () => ({ enabled: true, authenticated: true, scope, baseUrl: binding.baseUrl,
    relayId: 'relay', deviceId: 'main' }) };
  const privateRunner = { status: async () => ({ online: true, deviceId: 'second' }) };
  let saved = null;
  const capabilities = createCrossBorderRelay({}).capabilities;
  await authorizeTemuWindows(primary, privateRunner, capabilities, async (url, init) => {
    if (url.endsWith('/identity')) return Response.json(scope);
    if (url.endsWith('/bots')) return Response.json({ bots: [{ name: '跨境助手', botId: 'installed-123' }] });
    if (init.method === 'PUT') saved = JSON.parse(init.body);
    return Response.json({ revision: 4, binding: saved?.binding || null });
  });
  assert.equal(saved.expectedRevision, 4);
  const rule = saved.binding.relays[0];
  assert.deepEqual(rule.browserIds, ['main', 'second']);
  assert.deepEqual(rule.cronAllowedCapabilityIds, []);
  assert.deepEqual(rule.capabilities.map(c => c.id), capabilities.filter(c => c.id.startsWith('temu_')).map(c => c.id));
  assert.throws(() => mergeTemuGrant(saved.binding, 'relay', ['main', 'third'], capabilities), /其他设备/);
});

test('private login can only act on its observed official popup while the opener remains pinned', async () => {
  const api = browser(), scoped = sessionApi(api, 2);
  const source = await scoped.tabs.create({});
  const popup = { id: 99, windowId: 9, incognito: true, openerTabId: source.id, url: 'https://seller.kuajingmaihuo.com/settle/seller-login' };
  (await api.tabs.query({})).push(popup);
  const observed = new Set();
  const valid = tab => tab.url === 'https://seller.kuajingmaihuo.com/settle/seller-login' && tab.openerTabId === source.id;
  const login = scoped.privateLoginPopup(source.id, observed, valid);
  const options = { target: { tabId: popup.id } };
  await assert.rejects(login.execute(options));
  observed.add(popup.id);
  assert.deepEqual(await login.execute(options), []);
  await assert.rejects(scoped.tabs.get(popup.id));
  await assert.rejects(scoped.scripting.executeScript(options));
  for (const change of [{ incognito: false }, { url: 'https://example.org' }, { openerTabId: 1 }]) {
    const before = { ...popup };
    Object.assign(popup, change);
    await assert.rejects(login.execute(options));
    await assert.rejects(login.close(popup.id));
    Object.assign(popup, before);
  }
  source.windowId = 7;
  await assert.rejects(login.execute(options));
});
