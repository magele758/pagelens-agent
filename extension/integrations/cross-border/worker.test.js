import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { CGW_WORKER_CONTENT_TYPE, WORKER_MEDIA_MAX_BYTES, createContentWorkbenchTransport, createWorkerFetcher } from './worker-transport.js';
import { createCrossBorderWorker, focusTemuTaskTab } from './worker.js';
import {
  isWorkbenchPage,
  loadConfiguredWorkbenchOrigins,
  platformAccountContentSender,
  platformAccountSender,
  resetConfiguredWorkbenchOrigins,
} from './platform-account-bridge.js';
import { loopbackMediaWorkerBase, materializeProduct } from './media.js';

const configKey = 'pl.crossBorderWorker.connection';
const statusKey = 'pl.crossBorderWorker.status';
const journalKey = 'pl.crossBorderWorker.journal';
const token = 'x'.repeat(43);
const job = { id: 'test-task', action: 'collect', lease: 'test-lease' };
const json = value => Response.json(value);
const workbenchOrigin = 'https://workbench.example:8443';
const gatewayWorker = workbenchOrigin + '/gateway/api/worker';
const workbenchUrl = workbenchOrigin + '/workspace/bot';
const workbenchTab = workbenchUrl + '/?view=tools#/market';
const directWorker = 'https://worker.example/api/worker';

function fixture({ api, fetcher, execute, focusTab, now, temuLogin, readWorkbenchScope, contentWorkbench, loginPermissionFlow } = {}) {
  const state = { [configKey]: { base: 'http://127.0.0.1:5188/api/worker', deviceId: 'device', name: 'Browser', token } };
  let timer;
  let alarmCleared = 0;
  const intervals = new Map();
  const worker = createCrossBorderWorker({
    storage: {
      async get() { return structuredClone(state); },
      async set(values) { Object.assign(state, structuredClone(values)); },
      async remove(keys) { for (const key of [keys].flat()) delete state[key]; },
    },
    api, fetcher, execute, focusTab, now, temuLogin, readWorkbenchScope, contentWorkbench, loginPermissionFlow,
    schedule(run, delay) { return timer = { run, delay }; },
    unschedule(current) { if (timer === current) timer = undefined; },
    interval(run, delay) { intervals.set(delay, run); return delay; },
    clearInterval(delay) { intervals.delete(delay); },
    setAlarm: async () => {},
    clearAlarm: async () => { alarmCleared++; },
  });
  return { state, worker, intervals, get timer() { return timer; }, get alarmCleared() { return alarmCleared; } };
}

const workbenchSender = {
  origin: 'http://127.0.0.1:3012', url: 'http://127.0.0.1:3012/ai-shop-cross-country/#/ai-tools-kj-cross',
  frameId: 0, tab: { id: 12 }, documentId: 'current-document', documentLifecycle: 'active',
};

test('account management admits only the workbench top-level document', () => {
  assert.equal(platformAccountSender(workbenchSender)?.documentId, 'current-document');
  assert.equal(platformAccountSender({ ...workbenchSender, frameId: 2 }), null);
  assert.equal(platformAccountSender({ ...workbenchSender, documentLifecycle: 'cached' }), null);
  assert.equal(platformAccountSender({ ...workbenchSender, origin: 'null' }), null);
  assert.equal(platformAccountSender({ ...workbenchSender, id: 'different-extension' }), null);
  assert.equal(platformAccountSender({ ...workbenchSender, url: 'http://127.0.0.1:3012/ai-shop-cross-country-fake' }), null);
  assert.equal(platformAccountSender({
    ...workbenchSender, origin: 'http://127.0.0.1:3013', url: 'http://127.0.0.1:3013/ai-shop-cross-country/',
  }), null);
  const own = { ...workbenchSender, id: 'pagelens-extension' };
  assert.equal(platformAccountContentSender(own, own.id)?.tabId, 12);
  assert.equal(platformAccountContentSender(own, 'other-extension'), null);
  assert.equal(platformAccountContentSender({ ...own, frameId: 2 }, own.id), null);
});

test('account management rejects an identity mismatch and keeps credentials off the worker HTTP requests', async () => {
  const calls = [];
  const scope = { userId: '101', tenantId: '42', identify: '1', edition: '0-6' };
  let browserScope = { ...scope, tenantId: '43' };
  const { worker } = fixture({
    fetcher: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      if (url.endsWith('/next')) return json({ task: null });
      assert.ok(url.endsWith('/device-scope'));
      assert.equal(options.body, '{}');
      return json({ scope });
    },
    readWorkbenchScope: async () => browserScope,
    temuLogin: {
      isSwitching: () => false,
      managePlatformAccounts: async (...args) => { calls.push(args); return { accounts: [] }; },
    },
  });
  const payload = { action: 'save', platformId: 'temu', label: '演示', password: 'local-only-fixture',
    agreementRevision: 'accepted-revision-fixture' };
  const sender = platformAccountSender(workbenchSender);
  await assert.rejects(worker.managePlatformAccounts(payload, sender), { code: 'platform-account-identity' });
  assert.deepEqual(calls, []);
  browserScope = scope;
  assert.deepEqual(await worker.managePlatformAccounts(payload, sender), { accounts: [] });
  assert.equal(calls[0][1].password, 'local-only-fixture');
  assert.equal(Object.hasOwn(calls[0][1], 'agreementRevision'), false);
  assert.deepEqual(calls[0][3], scope);
});

const browserIdentity = { userId: '101', tenantId: '42', identify: '1', edition: '0-6' };
const actualSource = platformAccountSender(workbenchSender);
const accountOverview = { accounts: [{ id: 'remembered' }] };
const accountStore = {
  isSwitching: () => false,
  managePlatformAccounts: async () => accountOverview,
};
const localWorkbench = workbenchSender.origin + '/ai-shop-cross-country';
const localGateway = workbenchSender.origin + '/aipaas-cgw/ai-agent-node/api/worker';
const localMediaAlias = 'http://localhost:18881/api/worker';
const assetToken = 'm'.repeat(43);
const assetFrame = assetToken + '\n{"index":2}';
const assetBytes = Uint8Array.of(255, 216, 255, 0, 243);

test('a workbench without a verified browser identity cannot read, pair, or update account data', async () => {
  const unexpected = () => assert.fail('Unverified identity used worker or account data');
  const { state, worker } = fixture({
    fetcher: unexpected,
    readWorkbenchScope: async () => null,
    contentWorkbench: { register: unexpected, request: unexpected },
    temuLogin: { ...accountStore, managePlatformAccounts: unexpected },
  });
  const old = structuredClone(state[configKey]);
  for (const action of ['list', 'connect']) {
    await assert.rejects(worker.managePlatformAccounts({ action }, actualSource), { code: 'platform-account-workbench' });
  }
  await assert.rejects(worker.managePlatformAccounts({ action: 'connect', userId: '101' }, actualSource),
    { code: 'platform-account-invalid' });
  assert.deepEqual(state[configKey], old);
});

test('account overview checks that workbench identity did not change during device verification', async () => {
  let scope = browserIdentity;
  const { worker } = fixture({
    fetcher: async url => {
      assert.ok(url.endsWith('/device-scope'));
      scope = { ...browserIdentity, tenantId: '52' };
      return json({ scope: browserIdentity });
    },
    readWorkbenchScope: async () => scope,
    temuLogin: { ...accountStore, managePlatformAccounts() { assert.fail('The previous account overview was exposed'); } },
  });
  await assert.rejects(worker.managePlatformAccounts({ action: 'list' }, actualSource), { code: 'platform-account-identity' });
});

test('workbench connection reuses the current healthy device and account owner', async () => {
  const unexpected = () => assert.fail('Healthy connection triggered a new pairing');
  const { state, worker } = fixture({
    fetcher: async url => {
      assert.ok(url.endsWith('/device-scope'));
      return json({ scope: browserIdentity });
    },
    readWorkbenchScope: async () => browserIdentity,
    contentWorkbench: { register: unexpected, request: unexpected },
    temuLogin: accountStore,
  });
  const old = structuredClone(state[configKey]);
  assert.deepEqual(await worker.managePlatformAccounts({ action: 'connect' }, actualSource), accountOverview);
  assert.deepEqual(state[configKey], old);
});

for (const scenario of ['verified', 'candidate-mismatch', 'workbench-changed', 'expired']) {
  test('workbench pairing preserves connection isolation for ' + scenario, async () => {
    const selected = [];
    let browserScope = browserIdentity;
    const oldScope = { ...browserIdentity, tenantId: '45' };
    const { state, worker } = fixture({
      fetcher: async url => url.endsWith('/next') ? json({ task: null }) : json({ scope: oldScope }),
      readWorkbenchScope: async () => browserScope,
      temuLogin: accountStore,
      contentWorkbench: {
        async register(source) { assert.equal(source, actualSource); },
        async request(url, options, { workbenchUrl: page, source }) {
          assert.equal(page, localWorkbench);
          if (url === localGateway + '/next') return json({ task: null });
          assert.equal(source, actualSource);
          selected.push(url.slice(localGateway.length + 1));
          if (url === localGateway + '/workbench-pair') {
            const { edition, ...payload } = browserIdentity;
            assert.deepEqual(JSON.parse(options.body), payload);
            return json({ code: 'test-pair-01', workerUrl: localMediaAlias });
          }
          if (url === localGateway + '/pair') {
            assert.deepEqual(JSON.parse(options.body), { code: 'test-pair-01', deviceName: '本机 Chrome' });
            if (scenario === 'workbench-changed') browserScope = oldScope;
            return json({ deviceId: 'new-device', token });
          }
          assert.equal(url, localGateway + '/device-scope');
          assert.equal(options.body, token + '\n{}');
          assert.equal(options.headers.Authorization, undefined);
          if (scenario === 'expired') return new Response(null, { status: 401 });
          return json({ scope: scenario === 'candidate-mismatch' ? oldScope : browserIdentity });
        },
      },
    });
    const old = structuredClone(state[configKey]);
    const previousJournal = { deviceId: 'older-device', id: 'previous-result' };
    state[journalKey] = previousJournal;
    const result = worker.managePlatformAccounts({ action: 'connect' }, actualSource);
    if (scenario === 'verified') {
      assert.deepEqual(await result, accountOverview);
      assert.equal(state[configKey].deviceId, 'new-device');
      assert.equal(state[configKey].workbenchTransport, 'content-script');
      assert.equal(state[configKey].base, localGateway);
      assert.equal(state[configKey].loopbackMediaBase, localMediaAlias);
      assert.equal(state[journalKey], null);
    } else {
      await assert.rejects(result, { code: scenario === 'expired' ? 'platform-account-pairing' : 'platform-account-identity' });
      assert.deepEqual(state[configKey], old);
      assert.deepEqual(state[journalKey], previousJournal);
    }
    assert.deepEqual(selected, ['workbench-pair', 'pair', 'device-scope']);
  });
}

test('missing seller permission opens a guide and resume checks the active workbench again', async () => {
  const payload = { id: 'remembered', platformId: 'temu' };
  let guidePending = false;
  let calls = 0;
  let scope = browserIdentity;
  const { state, worker } = fixture({
    fetcher: async url => json(url.endsWith('/next') ? { task: null } : { scope: browserIdentity }),
    readWorkbenchScope: async () => scope,
    temuLogin: {
      ...accountStore,
      async managePlatformAccounts(action, account) {
        if (action === 'list') return accountOverview;
        assert.equal(action, 'login');
        assert.deepEqual(account, payload);
        if (++calls === 1) throw Object.assign(new Error(), { code: 'platform-account-seller-permission' });
        return { current: { status: 'connected' } };
      },
    },
    loginPermissionFlow: {
      async pendingFor() { return guidePending; },
      async focusFor() { return guidePending; },
      async open({ payload: requested, sender }) {
        assert.deepEqual(requested, payload);
        assert.equal(sender, actualSource);
        return guidePending = true;
      },
    },
  });
  const expected = { ...state[configKey], workbenchUrl: '' };
  assert.deepEqual(await worker.managePlatformAccounts({ action: 'login', ...payload }, actualSource),
    { ...accountOverview, loginPermissionPending: true });
  for (const action of ['list', 'open']) {
    assert.equal((await worker.managePlatformAccounts({ action }, actualSource)).loginPermissionPending, true);
  }
  scope = null;
  await assert.rejects(worker.resumeTemuLogin(payload, actualSource, expected), { code: 'platform-account-workbench' });
  scope = browserIdentity;
  await assert.rejects(worker.resumeTemuLogin(payload, actualSource, { ...expected, deviceId: 'changed' }),
    { code: 'platform-account-pairing' });
  guidePending = false;
  assert.deepEqual(await worker.resumeTemuLogin(payload, actualSource, expected), { current: { status: 'connected' } });
  assert.equal(calls, 2);
});

test('the isolated workbench relay uses only a registered document and fixed same-origin routes', async () => {
  const state = {};
  const sent = [];
  const stale = { ...actualSource, tabId: 13, documentId: 'closed-document' };
  const transport = createContentWorkbenchTransport({
    storage: { session: {
      async get(key) { return { [key]: structuredClone(state[key]) }; },
      async set(values) { Object.assign(state, structuredClone(values)); },
    } },
    tabs: { async sendMessage(tabId, message, { documentId }) {
      sent.push({ tabId, documentId, ...message });
      if (tabId === stale.tabId) throw new Error('Could not establish connection. Receiving end does not exist.');
      if (message.route === 'media') {
        return { status: 200, media: Buffer.from(assetBytes).toString('base64') };
      }
      return { status: 200, body: '{"ok":true}' };
    } },
  });
  await transport.register(actualSource);
  await transport.register(stale);
  const options = {
    body: '{}', headers: { 'Content-Type': 'application/json' }, signal: new AbortController().signal,
  };
  const route = { workbenchUrl: localWorkbench, timeout: 12000 };
  for (const url of [localGateway + '/workbench-pair', localGateway + '/unknown', localGateway + '/next?token=test',
    localGateway.replace('3012', '3013') + '/next', localGateway.replace('/api/worker', '/other/api/worker') + '/next']) {
    await assert.rejects(transport.request(url, options, route));
  }
  assert.deepEqual(sent, []);
  const response = await transport.request(localGateway + '/next', options, route);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(sent.map(({ tabId, documentId }) => [tabId, documentId]),
    [[stale.tabId, stale.documentId], [actualSource.tabId, actualSource.documentId]]);
  assert.equal(sent[1].origin, workbenchSender.origin);
  assert.equal(sent[1].pathname, actualSource.page.pathname);
  sent.length = 0;
  await transport.request(localGateway + '/workbench-pair', options, { ...route, source: actualSource });
  assert.deepEqual(sent.map(({ tabId, route }) => [tabId, route]), [[actualSource.tabId, 'workbench-pair']]);
  const mediaOpts = {
    ...options, method: 'POST', headers: { 'Content-Type': CGW_WORKER_CONTENT_TYPE }, body: assetFrame,
  };
  for (const unsupported of [{ ...mediaOpts, method: 'GET' }, { ...mediaOpts, body: token },
    { ...mediaOpts, body: assetFrame.replace('2}', '24}') }, { ...mediaOpts, headers: options.headers }]) {
    await assert.rejects(transport.request(localGateway + '/media', unsupported, route));
  }
  const media = await transport.request(localGateway + '/media', mediaOpts, route);
  assert.deepEqual(new Uint8Array(await media.arrayBuffer()), assetBytes);
  assert.deepEqual(sent.at(-1).body, assetFrame);
});

test('the static workbench script keeps pairing responses off the page and refuses non-extension requests', async () => {
  const register = [];
  const markup = [];
  const network = [];
  let receive;
  let mediaResponse;
  const page = new URL(workbenchSender.url);
  vm.runInNewContext(readFileSync(new URL('./platform-account-marker.js', import.meta.url), 'utf8'), {
    location: page, AbortController, AbortSignal, btoa,
    document: { createElement: () => ({ dataset: {} }), head: { append: marker => markup.push(marker) } },
    chrome: { runtime: {
      id: 'own-extension', onMessage: { addListener: listen => { receive = listen; } },
      async sendMessage(message) { register.push(message.type); },
    } },
    async fetch(path, options) {
      network.push({ path, credentials: options.credentials, body: options.body });
      return path.endsWith('/media') ? mediaResponse : json({ code: 'private-pair-code' });
    },
  });
  assert.deepEqual(register, ['pl.crossBorder.workbench-ready']);
  assert.equal(markup[0].dataset.workbenchConnect, '1');
  const valid = {
    type: 'pl.crossBorder.workbench-worker-request',
    origin: page.origin, pathname: page.pathname, requestId: '123456ab-cdef-4010-8fed-cba987654321',
    route: 'workbench-pair', contentType: 'application/json', body: '{}', timeout: 12000,
  };
  const own = { id: 'own-extension' };
  const refuse = () => assert.fail('An invalid route received a response');
  assert.equal(receive(valid, { id: 'outside-extension' }, refuse), false);
  assert.equal(receive({ ...valid, route: '../../elsewhere' }, own, refuse), false);
  assert.equal(receive({ ...valid, origin: page.origin.replace('3012', '3013') }, own, refuse), false);
  assert.deepEqual(network, []);
  const { status, body } = await new Promise(resolve => assert.equal(receive(valid, own, resolve), true));
  assert.deepEqual(JSON.parse(body), { code: 'private-pair-code' });
  assert.equal(status, 200);
  assert.deepEqual(network, [{
    path: '/aipaas-cgw/ai-agent-node/api/worker/workbench-pair', credentials: 'same-origin', body: '{}',
  }]);
  assert.equal(JSON.stringify(markup).includes('private-pair-code'), false);

  const media = { ...valid, route: 'media', contentType: CGW_WORKER_CONTENT_TYPE, body: assetFrame };
  assert.equal(receive({ ...media, contentType: 'application/json' }, own, refuse), false);
  assert.equal(receive({ ...media, timeout: 20001 }, own, refuse), false);
  assert.equal(receive({ ...media, body: assetFrame.replace('2}', '24}') }, own, refuse), false);
  assert.equal(network.length, 1);
  const read = () => new Promise(resolve => assert.equal(receive(media, own, resolve), true));
  mediaResponse = new Response(assetBytes);
  assert.equal((await read()).media, Buffer.from(assetBytes).toString('base64'));
  let canceled = false;
  mediaResponse = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(WORKER_MEDIA_MAX_BYTES + 1)); },
    cancel() { canceled = true; },
  }));
  assert.equal((await read()).media, null);
  assert.equal(canceled, true);
});

test('staged material uses a dedicated capability and auto-paired loopback never downloads from its alias', async () => {
  const requests = [];
  const signal = new AbortController().signal;
  const prodGateway = 'https://allinone.uban360.com/aipaas-cgw/ai-agent-node/api/worker';
  const context = {
    signal, async fs(action, data) {
      if (action === 'openCrossBorderMedia') return { root: '/tmp/native', folder: 'materials' };
      if (action === 'writeHostedFile') {
        assert.deepEqual(Buffer.from(data.data, 'base64'), Buffer.from(assetBytes));
        return { offset: assetBytes.byteLength };
      }
    },
  };
  const record = type => async (url, options) => {
    requests.push([type, url, options.method, options.body]);
    return new Response(assetBytes);
  };
  for (const workerBase of [localGateway, prodGateway]) {
    const local = workerBase === localGateway;
    const reference = (local ? localMediaAlias : prodGateway) + '/media/' + assetToken + '/2.jpg';
    const staged = await materializeProduct({ imagePath: reference }, {
      ...context, workerBase, workerOrigin: new URL(workerBase).origin,
      fetchWorkerMedia: record('isolated'), fetcher: record('direct'), loopbackMediaBase: localMediaAlias,
    });
    assert.match(staged.product.imagePath, /^\/tmp\/native\/materials\/[\w-]+\.jpg$/u);
    assert.deepEqual(requests.pop(), ['isolated', workerBase + '/media', 'POST', assetFrame]);
    await staged.release();
  }
  const file = '/media/' + assetToken + '/2.jpg';
  const legacy = await materializeProduct({ imagePath: localMediaAlias + file }, {
    ...context, workerBase: localMediaAlias, workerOrigin: new URL(localMediaAlias).origin, fetcher: record('direct'),
  });
  assert.deepEqual(requests.pop(), ['direct', localMediaAlias + file, undefined, undefined]);
  await legacy.release();
  assert.equal(loopbackMediaWorkerBase(localMediaAlias, new URL(prodGateway).origin), undefined);
  for (const value of [localMediaAlias + '/', localMediaAlias + '?query=1', localMediaAlias.replace('localhost', 'bad.example'),
    localMediaAlias.replace('localhost', 'user@localhost'), localMediaAlias.replace('http:', 'https:')]) {
    assert.equal(loopbackMediaWorkerBase(value, workbenchSender.origin), undefined);
  }
  for (const reference of [localMediaAlias.replace('18881', '18880') + file, localMediaAlias + file + '?extra=1',
    localMediaAlias + file.replace('2.jpg', '24.jpg'), localMediaAlias + file.replace('2.jpg', 'preview.jpg'),
    localMediaAlias.replace('/api/worker', '/unsafe/../api/worker') + file]) {
    await assert.rejects(materializeProduct({ imagePath: reference }, {
      ...context, workerBase: localGateway, workerOrigin: workbenchSender.origin,
      fetchWorkerMedia: record('isolated'), fetcher: record('direct'), loopbackMediaBase: localMediaAlias,
    }));
  }
  assert.deepEqual(requests, []);
});

test('an idle worker coalesces alarm and manual polls, then drains the queue after completing once', async () => {
  const requests = [];
  const result = { status: 'completed' };
  let pollStarted;
  let releaseClaim;
  let resumeTask;
  let taskStarted;
  const polling = new Promise(resolve => { pollStarted = resolve; });
  const started = new Promise(resolve => { taskStarted = resolve; });
  const receive = new Promise(resolve => { releaseClaim = resolve; });
  const executing = new Promise(resolve => { resumeTask = resolve; });
  const instance = fixture({
    fetcher: async (url, options) => {
      requests.push(JSON.parse(options.body));
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      if (url.endsWith('/next')) {
        if (requests.length > 1) return json({ task: null });
        pollStarted();
        return receive;
      }
      assert.ok(url.endsWith('/complete'));
      return json({ task: { id: job.id } });
    },
    execute: async (task, { signal }) => {
      assert.deepEqual(task, job);
      assert.equal(signal.aborted, false);
      taskStarted();
      return executing;
    },
  });
  const first = instance.worker.tick();
  assert.equal(instance.worker.tick(), first);
  await instance.worker.manage({ type: 'pl.crossBorder.poll' });
  await polling;
  assert.deepEqual(requests, [{ waitMs: 18000 }]);
  releaseClaim(json({ task: job }));
  await started;
  await assert.rejects(instance.worker.manage({ type: 'pl.crossBorder.disconnect' }), /当前插件任务/u);
  resumeTask(result);
  await first;
  assert.deepEqual(requests, [{ waitMs: 18000 }, { id: job.id, lease: job.lease, result }]);
  assert.equal(instance.state[journalKey], undefined);
  assert.equal(instance.timer.delay, 0);
  instance.timer.run();
  await instance.worker.tick();
  assert.equal(instance.timer.delay, 500);
});

test('configured gateway pairing uses the browser session and polling sends its Worker token only in the body', async () => {
  const requests = [];
  const instance = fixture({
    fetcher: async (url, options, transport) => {
      requests.push({ url, workbenchUrl: transport.workbenchUrl, credentials: options.credentials,
        redirect: options.redirect, headers: options.headers, body: options.body });
      return url.endsWith('/pair') ? json({ token, deviceId: 'device' }) : json({ task: null });
    },
  });
  delete instance.state[configKey];
  await instance.worker.manage({
    type: 'pl.crossBorder.pair', url: gatewayWorker, code: 'sample-pair-code', name: 'Chrome',
    workbenchUrl: workbenchUrl + '?view=tools#/market',
  });
  await instance.worker.tick();
  assert.equal(instance.state[configKey].workbenchUrl, workbenchUrl);
  assert.deepEqual(requests, [
    {
      url: gatewayWorker + '/pair', workbenchUrl, credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'sample-pair-code', deviceName: 'Chrome' }),
    },
    {
      url: gatewayWorker + '/next', workbenchUrl, credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/x-kj-worker+json' },
      body: token + '\n' + JSON.stringify({ waitMs: 18000 }),
    },
  ]);
});

test('an unconfigured worker retains the original bearer protocol', async () => {
  const instance = fixture({ fetcher: async (url, options) => {
    assert.equal(url, directWorker + '/next');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token });
    assert.deepEqual(JSON.parse(options.body), { waitMs: 18000 });
    return json({ task: null });
  } });
  instance.state[configKey].base = directWorker;
  await instance.worker.tick();
  assert.equal(instance.timer.delay, 500);
});

test('the relay posts through the configured workbench origin and exact page', async () => {
  const relayed = [];
  const portMismatch = workbenchTab.replace(':8443', ':8444');
  const nestedPage = workbenchUrl + '/other';
  let currentLocation = workbenchTab;
  const api = {
    tabs: {
      async query() {
        return [
          { id: 10, url: portMismatch, active: true, status: 'complete' },
          { id: 11, url: nestedPage, active: true, status: 'complete' },
          { id: 14, url: workbenchTab, active: true, incognito: true },
          { id: 15, url: workbenchTab, active: true, pendingUrl: 'https://other.example/' },
          { id: 12, url: workbenchTab, active: true, status: 'complete' },
        ];
      },
    },
    scripting: {
      async executeScript({ target, world, func, args }) {
        assert.deepEqual(target, { tabId: 12, frameIds: [0] });
        assert.equal(world, 'ISOLATED');
        const result = await vm.runInNewContext('(' + func.toString() + ')(...args)', {
          args,
          location: new URL(currentLocation),
          URL,
          AbortSignal,
          AbortController,
          setTimeout,
          clearTimeout,
          async fetch(path, request) {
            relayed.push({
              url: new URL(path, workbenchTab).href,
              method: request.method,
              credentials: request.credentials,
              redirect: request.redirect,
              contentType: new Headers(request.headers).get('content-type'),
              body: request.body,
            });
            return json({ task: null });
          },
        });
        return [{ frameId: 0, result }];
      },
    },
  };
  const fetchWorker = createWorkerFetcher(api, () => assert.fail('The configured request left the workbench'));
  const transport = { workbenchUrl, timeout: 24_000 };
  for (const [route, contentType, body] of [
    ['pair', 'application/json', '{"code":"sample-pair-code","deviceName":"Chrome"}'],
    ['next', 'application/x-kj-worker+json', token + '\n{"waitMs":18000}'],
  ]) {
    const request = { method: 'POST', headers: { 'Content-Type': contentType }, body,
      signal: new AbortController().signal };
    const response = await fetchWorker(gatewayWorker + '/' + route, request, transport);
    assert.deepEqual(await response.json(), { task: null });
    assert.deepEqual(relayed.at(-1), {
      url: gatewayWorker + '/' + route, method: 'POST', credentials: 'same-origin',
      redirect: 'error', contentType, body,
    });
  }
  assert.equal(relayed.length, 2);
  for (const location of [portMismatch, nestedPage]) {
    currentLocation = location;
    await assert.rejects(fetchWorker(gatewayWorker + '/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      signal: new AbortController().signal,
    }, transport), /工作台/u);
  }
  assert.equal(relayed.length, 2);
});

test('the configured relay requires its workbench tab and is opt-in for the same worker address', async () => {
  const api = {
    tabs: { query: async () => [{ id: 1, url: workbenchOrigin + '/login', status: 'complete' }] },
    scripting: { executeScript: async () => assert.fail('An unrelated tab must not receive Worker data') },
  };
  const directRequests = [];
  const fetchWorker = createWorkerFetcher(api, async (url, options) => {
    directRequests.push({ url, options });
    return json({ task: null });
  });
  const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    signal: new AbortController().signal };
  const url = gatewayWorker + '/pair';
  const transport = { workbenchUrl, timeout: 12_000 };
  await assert.rejects(fetchWorker(url, options, transport), /工作台/u);
  await assert.rejects(fetchWorker(gatewayWorker + '/unknown', options, transport), /未知/u);
  assert.deepEqual(directRequests, []);
  assert.deepEqual(await (await fetchWorker(url, options, { timeout: 12_000 })).json(), { task: null });
  assert.deepEqual(directRequests, [{ url, options }]);
});

test('the worker rejects a cross-origin workbench before pairing', async () => {
  const instance = fixture({
    fetcher: () => assert.fail('The worker sent the pairing code for an invalid workbench'),
  });
  delete instance.state[configKey];
  await assert.rejects(instance.worker.manage({
    type: 'pl.crossBorder.pair', url: gatewayWorker, code: 'sample-pair-code', name: 'Chrome',
    workbenchUrl: 'https://other.example/workspace/bot',
  }), /工作台/u);
  assert.equal(instance.state[configKey], undefined);
});

test('updating a connected workbench keeps the device credentials and uses the new page on the next poll', async () => {
  const polls = [];
  const instance = fixture({ fetcher: async (url, options, transport) => {
    assert.equal(url, gatewayWorker + '/next');
    polls.push({ body: options.body, workbenchUrl: transport.workbenchUrl });
    return json({ task: null });
  } });
  const connection = { base: gatewayWorker, deviceId: 'existing-device', name: 'Chrome', token,
    mediaOrigins: ['https://images.example'], workbenchUrl };
  instance.state[configKey] = { ...connection };
  const nextPage = workbenchOrigin + '/workspace/other';
  await instance.worker.manage({
    type: 'pl.crossBorder.configure-workbench', workbenchUrl: nextPage + '?view=tasks#latest',
  });
  await instance.worker.tick();
  assert.deepEqual(instance.state[configKey], { ...connection, workbenchUrl: nextPage });
  assert.deepEqual(polls, [{ body: token + '\n' + JSON.stringify({ waitMs: 18000 }), workbenchUrl: nextPage }]);
});

test('only the gateway login failure asks the user to log into the workbench', async () => {
  for (const [body, expected] of [
    [{ code: -702, msg: 'token校验失败' }, '请先在当前 Chrome 登录已配置的工作台。'],
    [{ code: -702, msg: 'token不存在' }, '请先在当前 Chrome 登录已配置的工作台。'],
    [{ error: '插件凭据缺失。' }, '任务服务请求失败（HTTP 401）。'],
  ]) {
    const instance = fixture({ fetcher: async () => Response.json(body, { status: 401 }) });
    Object.assign(instance.state[configKey], { base: gatewayWorker, workbenchUrl });
    await instance.worker.tick();
    assert.equal(instance.state[statusKey].message, expected);
  }
});

test('business preflight receives only authorized Temu recovery and leaves other tasks alone', async () => {
  const recoveries = [];
  for (const platform of ['temu', 'shopee']) {
    const task = { ...job, action: 'list', params: { platform } };
    const { worker, state } = fixture({
      fetcher: async url => url.endsWith('/next') ? json({ task }) : json({ task: { id: task.id } }),
      execute: async (_, { recoverAuthorizedTemuLogin }) => {
        if (platform === 'temu') {
          assert.equal(await recoverAuthorizedTemuLogin({ sourceTabId: 21 }), null);
        } else {
          assert.equal(recoverAuthorizedTemuLogin, undefined);
        }
        return { status: 'completed' };
      },
      temuLogin: { isSwitching: () => false, async recoverForBot(config, input) {
        assert.equal(config.deviceId, 'device');
        recoveries.push(input);
        return null;
      } },
    });
    await worker.tick();
    assert.equal(state[statusKey].status, 'completed');
  }
  assert.deepEqual(recoveries, [{ savedAccountOnly: true, sourceTabId: 21 }]);
});

test('disconnect cancels an idle request and its retries but preserves the running-task guard', async () => {
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let signal;
  const instance = fixture({
    fetcher: async (_url, options) => {
      signal = options.signal;
      markStarted();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  void instance.worker.tick();
  await started;
  assert.deepEqual(await instance.worker.manage({ type: 'pl.crossBorder.disconnect' }), { paired: false });
  assert.equal(signal.aborted, true);
  assert.equal(instance.alarmCleared, 1);
  assert.equal(instance.state[configKey], undefined);
  assert.equal(instance.state[statusKey], undefined);
  assert.equal(instance.timer, undefined);
});

test('running progress acknowledges focus only for the current task tab and ignores an old target', async () => {
  const campaign = { ...job, action: 'campaign_preview' };
  const focusCalls = [];
  const acknowledgements = [];
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  let stopTask;
  const finish = new Promise(resolve => { stopTask = resolve; });
  let asked;
  let afterAck;
  const instance = fixture({
    fetcher: async (url, options) => {
      if (url.endsWith('/next')) return json({ task: campaign });
      if (url.endsWith('/complete')) return json({ task: { id: campaign.id } });
      assert.ok(url.endsWith('/progress'));
      const body = JSON.parse(options.body);
      assert.equal(body.id, campaign.id);
      assert.equal(body.lease, campaign.lease);
      if (body.focusResult) {
        acknowledgements.push(body.focusResult);
        asked = undefined;
        afterAck();
        return json({});
      }
      if (body.progress) {
        assert.deepEqual(body.progress, { step: '核对活动报价', tabId: 27 });
        return json({});
      }
      return json({ focus: asked });
    },
    execute: async (_task, { reportProgress }) => {
      await reportProgress({ step: '核对活动报价', tabId: 27 });
      signalStarted();
      await finish;
      return { status: 'needs_review' };
    },
    focusTab: async (tabId, isCurrent) => {
      assert.equal(isCurrent(), true);
      focusCalls.push(tabId);
      return true;
    },
  });
  const task = instance.worker.tick();
  await started;
  const pollFocus = async (id, tabId) => {
    asked = { id, tabId };
    await new Promise(resolve => {
      afterAck = resolve;
      instance.intervals.get(2000)();
    });
    // Let the completed browser request clear its in-flight state before the next poll.
    await new Promise(resolve => setImmediate(resolve));
  };
  await pollFocus('old-tab', 49);
  await pollFocus('current-tab', 27);
  assert.deepEqual(focusCalls, [27]);
  assert.deepEqual(acknowledgements, [{ id: 'old-tab', status: 'unavailable' }, { id: 'current-tab', status: 'focused' }]);
  stopTask();
  await task;
  assert.equal(instance.intervals.size, 0);
});

test('remote stop aborts the exact live lease and preserves write uncertainty and confirmed receipts', async () => {
  const cases = [
    { action: 'temu_inventory', expected: 'cancelled' },
    { action: 'list', expected: 'submission_unknown' },
    { action: 'list', params: { platform: 'temu', mode: 'fill' }, expected: 'cancelled' },
    { action: 'campaign_preview', params: { phase: 'auto', submitEnrollment: true }, expected: 'submission_unknown' },
    { action: 'campaign_preview', params: { phase: 'auto' }, expected: 'cancelled' },
    { action: 'pricing_preview', params: { executionMode: 'configured' }, expected: 'submission_unknown' },
    { action: 'pricing_preview', params: { executionMode: 'demo' }, expected: 'cancelled' },
    { action: 'list', preserve: { status: 'completed', data: { submitted: true } }, expected: 'completed' },
  ];
  for (const { action, params, preserve, expected } of cases) {
    const lease = { ...job, action, params };
    const started = Promise.withResolvers();
    const receipts = [];
    const { intervals, state, worker } = fixture({
      async fetcher(url, options) {
        if (url.endsWith('/next')) return json({ task: lease });
        const body = JSON.parse(options.body);
        assert.equal(body.id, lease.id);
        assert.equal(body.lease, lease.lease);
        if (url.endsWith('/renew')) return json({ cancelRequested: true });
        assert.ok(url.endsWith('/complete'));
        receipts.push(body.result);
        return json({ task: { id: lease.id } });
      },
      async execute(_task, { signal }) {
        const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        started.resolve(signal);
        await stopped;
        if (preserve) return preserve;
        signal.throwIfAborted();
      },
    });
    const pending = worker.tick();
    const signal = await started.promise;
    assert.equal(signal.aborted, false);
    intervals.get(30000)();
    await pending;
    assert.equal(signal.reason.name, 'AbortError');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].status, expected);
    if (preserve) assert.deepEqual(receipts[0], preserve);
    assert.equal(state[statusKey].status, expected);
    assert.equal(state[journalKey], undefined);
    assert.equal(intervals.size, 0);
  }
});

test('progress stop is handled before any focus action and can stop the initial inventory step', async () => {
  const actions = [];
  const { worker, state } = fixture({
    async fetcher(url, options) {
      if (url.endsWith('/next')) return json({ task: { ...job, action: 'temu_inventory' } });
      const { id, lease, result } = JSON.parse(options.body);
      assert.equal(id, job.id);
      assert.equal(lease, job.lease);
      if (url.endsWith('/progress')) {
        actions.push('progress');
        return json({ cancelRequested: true, focus: { id: 'old-focus', tabId: 42 } });
      }
      assert.ok(url.endsWith('/complete'));
      assert.equal(result.status, 'cancelled');
      actions.push('complete');
      return json({ task: { id: job.id } });
    },
    focusTab: () => assert.fail('Cancelled operation tried to focus a managed tab'),
    async execute(_task, { reportProgress, signal }) {
      await reportProgress({ step: '读 Temu 店铺', tabId: 42 });
      signal.throwIfAborted();
      assert.fail('Cancelled operation continued its inventory read');
    },
  });
  await worker.tick();
  assert.deepEqual(actions, ['progress', 'complete']);
  assert.equal(state[statusKey].status, 'cancelled');
});

test('task center verifies its paired workbench while busy and only a matching server acknowledgement stops execution', async () => {
  const began = Promise.withResolvers();
  const forwarded = [];
  const { worker, state } = fixture({
    async fetcher(url, options) {
      if (url.endsWith('/next')) return json({ task: { ...job, action: 'temu_inventory' } });
      if (url.endsWith('/device-scope')) return json({ scope: browserIdentity });
      assert.ok(url.endsWith('/complete'));
      assert.equal(JSON.parse(options.body).result.status, 'cancelled');
      return json({ task: { id: job.id } });
    },
    readWorkbenchScope: async () => currentScope,
    temuLogin: {
      ...accountStore,
      async managePlatformAccounts(action) {
        assert.equal(action, 'list');
        return accountOverview;
      },
    },
    contentWorkbench: {
      request: async (url, options, { source, workbenchUrl: page }) => {
        assert.equal(url, localGateway + '/task-center');
        assert.equal(page, localWorkbench);
        assert.equal(source, actualSource);
        assert.equal(options.headers['Content-Type'], CGW_WORKER_CONTENT_TYPE);
        const [authority, jsonBody] = options.body.split('\n');
        assert.equal(authority, token);
        const payload = JSON.parse(jsonBody);
        forwarded.push(payload);
        const active = { id: job.id, status: 'running' };
        if (payload.action === 'list') return json({ tasks: [active] });
        return json({ task: { id: payload.id, status: invalidAck ? 'running' : 'stopping' } });
      },
    },
    async execute(_task, { signal }) {
      const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      began.resolve(signal);
      await stopped;
      signal.throwIfAborted();
    },
  });
  let currentScope = browserIdentity;
  let invalidAck = true;
  const task = worker.tick();
  const signal = await began.promise;
  const request = (command, fields) => worker.managePlatformAccounts({ action: 'task-center', command, ...fields }, actualSource);
  currentScope = { ...browserIdentity, tenantId: '93' };
  await assert.rejects(request('cancel', { id: job.id }), { code: 'platform-account-identity' });
  assert.deepEqual(forwarded, []);
  currentScope = browserIdentity;
  assert.deepEqual(await worker.managePlatformAccounts({ action: 'refresh' }, actualSource), accountOverview);
  assert.deepEqual(await request('list'), { tasks: [{ id: job.id, status: 'running' }] });
  await request('cancel', { id: job.id });
  invalidAck = false;
  await request('cancel', { id: 'another-task' });
  assert.equal(signal.aborted, false);
  assert.deepEqual(await request('cancel', { id: job.id }), { task: { id: job.id, status: 'stopping' } });
  await task;
  assert.equal(signal.aborted, true);
  assert.equal(state[statusKey].status, 'cancelled');
});

test('focus activation never navigates or activates a tab outside the current Temu seller route', async () => {
  const seller = { url: 'https://agentseller.temu.com/activity/marketing-activity', windowId: 13 };
  let tab = seller;
  const writes = [];
  const api = {
    tabs: { get: async id => { assert.equal(id, 27); return tab; },
      update: async (id, options) => { writes.push({ id, options }); return tab; } },
    windows: { update: async (windowId, options) => { writes.push({ windowId, options }); return { focused: true }; } },
  };
  assert.equal(await focusTemuTaskTab(api, 27, () => false), false);
  tab = { ...seller, pendingUrl: 'https://example.com/' };
  assert.equal(await focusTemuTaskTab(api, 27, () => true), false);
  tab = seller;
  assert.equal(await focusTemuTaskTab(api, 27, () => true), true);
  assert.deepEqual(writes, [{ id: 27, options: { active: true } }, { windowId: 13, options: { focused: true } }]);
});

test('supports an older queue and backs off temporary connection failures until recovery', async () => {
  let now = 1_000;
  let available = false;
  const requests = [];
  const instance = fixture({
    now: () => now,
    fetcher: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (body.waitMs && now === 1_000) return new Response(null, { status: 400 });
      return available ? json({ task: null }) : new Response(null, { status: 503 });
    },
  });
  await instance.worker.tick();
  assert.deepEqual(requests, [{ waitMs: 18000 }, {}]);
  assert.equal(instance.timer.delay, 1500);
  instance.timer.run();
  await instance.worker.tick();
  assert.deepEqual(requests.at(-1), {});
  assert.equal(instance.timer.delay, 3000);
  assert.equal(instance.state[statusKey].status, 'connection-error');
  available = true;
  instance.timer.run();
  await instance.worker.tick();
  assert.equal(instance.timer.delay, 5000);
  assert.equal(instance.state[statusKey].status, 'paired');
  now += 5 * 60 * 1000;
  instance.timer.run();
  await instance.worker.tick();
  assert.deepEqual(requests.at(-1), { waitMs: 18000 });
  assert.equal(instance.timer.delay, 500);
});

test('restored workbenches share a single verified pairing and reuse the device on later loads', async () => {
  const routes = [];
  const { worker, state } = fixture({
    readWorkbenchScope: async () => browserIdentity, temuLogin: accountStore,
    contentWorkbench: {
      async register() {},
      async request(url) {
        const route = url.split('/').at(-1);
        routes.push(route);
        if (route === 'next') return json({ task: null });
        if (route === 'workbench-pair') return json({ code: 'test-pair-01' });
        if (route === 'pair') return json({ deviceId: 'merchant', token });
        assert.equal(route, 'device-scope');
        return json({ scope: browserIdentity });
      },
    },
  });
  delete state[configKey];
  await Promise.all([worker.recoverConnection(actualSource), worker.recoverConnection(actualSource)]);
  await worker.recoverConnection(actualSource);
  assert.equal(state[configKey].deviceId, 'merchant');
  assert.equal(routes.filter(route => route === 'workbench-pair').length, 1);
  assert.equal(routes.filter(route => route === 'pair').length, 1);
});

test('automatic recovery never replaces a different owner, another gateway, or an unacknowledged task', async () => {
  const { worker, state } = fixture({
    readWorkbenchScope: async () => browserIdentity, temuLogin: accountStore,
    contentWorkbench: {
      async register() { assert.fail('unexpected new device'); },
      async request(url) {
        assert.ok(url.endsWith('/device-scope'));
        return json({ scope: { ...browserIdentity, tenantId: '45' } });
      },
    },
  });
  state[configKey] = { ...state[configKey], workbenchTransport: 'content-script', base: localGateway, workbenchUrl: localWorkbench };
  const original = structuredClone(state[configKey]);
  await assert.rejects(worker.recoverConnection(actualSource), { code: 'platform-account-identity' });
  await assert.rejects(worker.recoverConnection({ ...actualSource, page: new URL('https://allinone.uban360.com/ai-shop-cross-country/') }),
    { code: 'platform-account-pairing' });
  assert.deepEqual(state[configKey], original);
  delete state[configKey];
  state[journalKey] = { id: 'pending' };
  await assert.rejects(worker.recoverConnection(actualSource), { code: 'platform-account-busy' });
  assert.equal(state[journalKey].id, 'pending');
});

test('an unpaired background workbench cannot claim the queue and an update keeps the paired origin', async () => {
  const { worker, state } = fixture({
    readWorkbenchScope: async () => browserIdentity, temuLogin: accountStore,
    contentWorkbench: {
      async register() { assert.fail('unexpected pairing'); },
      async request(url) {
        assert.equal(new URL(url).origin, actualSource.page.origin);
        if (url.endsWith('/next')) return json({ task: null });
        assert.ok(url.endsWith('/device-scope'));
        return json({ scope: browserIdentity });
      },
    },
  });
  const config = state[configKey];
  delete state[configKey];
  const preferred = async () => 'https://allinone.uban360.com';
  await assert.rejects(worker.recoverConnection(actualSource, preferred), { code: 'platform-account-pairing' });
  assert.equal(state[configKey], undefined);
  state[configKey] = { ...config, workbenchTransport: 'content-script', base: localGateway, workbenchUrl: localWorkbench };
  await worker.recoverConnection(actualSource, preferred);
  assert.equal(state[configKey].deviceId, config.deviceId);
});

const productionSource = { ...actualSource, page: new URL('https://allinone.uban360.com/ai-shop-cross-country/') };
const stagingSource = { ...actualSource, page: new URL('https://10.2.31.12:21006/ai-shop-cross-country/') };
const savedKey = 'pl.crossBorderWorker.savedWorkbenches';

function switchingFixture() {
  const devices = new Map();
  const session = { scope: browserIdentity, devices };
  const { worker, state } = fixture({
    readWorkbenchScope: async () => session.scope,
    temuLogin: accountStore,
    contentWorkbench: {
      async register() {},
      async request(url, options, { source }) {
        const { origin, pathname } = new URL(url);
        if (pathname.endsWith('/next')) return json({ task: null });
        assert.equal(origin, source.page.origin);
        if (pathname.endsWith('/workbench-pair')) return json({ code: 'test-pair-01' });
        if (pathname.endsWith('/pair')) {
          if (session.full) return Response.json({ error: '当前账号已达到插件设备数上限。' }, { status: 409 });
          const deviceId = String(devices.size + 1);
          const credential = deviceId.padStart(43, 'a');
          devices.set(credential, { origin, scope: session.scope });
          return json({ deviceId, token: credential });
        }
        assert.ok(pathname.endsWith('/device-scope'));
        const record = devices.get(options.body.split('\n')[0]);
        assert.equal(record.origin, origin, 'token sent to the wrong environment');
        if (record.status) return new Response(null, { status: record.status });
        return json({ scope: record.scope });
      },
    },
  });
  delete state[configKey];
  const connect = async source => {
    await worker.managePlatformAccounts({ action: 'connect' }, source);
    await worker.tick();
    return state[configKey].deviceId;
  };
  return Object.assign(session, { state, worker, connect });
}

test('switching local, production and staging revalidates each device without allocating duplicates', async () => {
  const { connect, state, worker, devices } = switchingFixture();
  assert.equal(await connect(actualSource), '1');
  delete state[savedKey]; // Installed version only recorded the active connection.
  assert.equal(await connect(productionSource), '2');
  await assert.rejects(worker.recoverConnection(actualSource), { code: 'platform-account-pairing' });
  assert.equal(state[configKey].deviceId, '2');
  assert.equal(await connect(stagingSource), '3');
  assert.equal(await connect(actualSource), '1');
  assert.equal(await connect(productionSource), '2');
  assert.equal(await connect(actualSource), '1');
  assert.equal(devices.size, 3);
  await worker.manage({ type: 'pl.crossBorder.disconnect' });
  assert.equal(state[savedKey], undefined);
  assert.equal(state[configKey], undefined);
});

test('a temporary failure or full device list preserves the active connection, revoked devices can be replaced', async () => {
  const session = switchingFixture();
  const { connect, state, devices } = session;
  await connect(actualSource);
  const local = devices.get(state[configKey].token);
  await connect(productionSource);
  local.status = 503;
  await assert.rejects(connect(actualSource), { status: 503 });
  assert.equal(devices.size, 2);
  assert.equal(state[configKey].deviceId, '2');
  local.status = 403;
  session.full = true;
  await assert.rejects(connect(actualSource), { code: 'platform-account-device-limit' });
  assert.equal(state[configKey].deviceId, '2');
  session.full = false;
  assert.equal(await connect(actualSource), '3');
  assert.equal(state[savedKey].length, 2);
});

test('saved workbench connections cannot cross tenants or interrupt pending results', async () => {
  const session = switchingFixture();
  const { connect, state, devices } = session;
  await connect(actualSource);
  await connect(productionSource);
  session.scope = { ...browserIdentity, tenantId: '84' };
  assert.equal(await connect(actualSource), '3');
  state[journalKey] = { id: 'pending', deviceId: '3' };
  await assert.rejects(connect(productionSource), { code: 'platform-account-busy' });
  assert.equal(state[journalKey].id, 'pending');
  delete state[journalKey];
  session.scope = browserIdentity;
  assert.equal(await connect(actualSource), '1');
  assert.equal(devices.size, 3);
});

test('dynamic workbench origins merge ui-profile and flow-release defaults without opening arbitrary hosts', async t => {
  t.after(() => resetConfiguredWorkbenchOrigins());
  resetConfiguredWorkbenchOrigins();
  const test1Origin = 'https://aio-test.uban360.com';
  const devOrigin = 'https://10.2.31.10:21006';
  const senderFor = origin => ({
    origin,
    url: origin + '/ai-shop-cross-country/#/ai-tools-kj-cross',
    frameId: 0,
    tab: { id: 18 },
    documentId: 'doc-dynamic',
    documentLifecycle: 'active',
  });
  assert.equal(platformAccountSender(senderFor(test1Origin)), null);
  assert.equal(platformAccountSender(senderFor(devOrigin)), null);

  await loadConfiguredWorkbenchOrigins({
    force: true,
    runtime: { getURL: path => 'chrome-extension://ext/' + path },
    fetchImpl: async url => {
      if (url.endsWith('/ui-profile.json')) {
        return json({ workbenchUrl: test1Origin + '/ai-shop-cross-country', gatewayBaseUrl: test1Origin + '/aipaas-cgw/ai-agent-node' });
      }
      if (url.endsWith('/flow-release-defaults.json')) {
        return json({ baseUrl: devOrigin + '/aipaas-cgw/ai-agent-node' });
      }
      return new Response('', { status: 404 });
    },
  });

  assert.equal(isWorkbenchPage(new URL(test1Origin + '/ai-shop-cross-country')), true);
  assert.equal(isWorkbenchPage(new URL(devOrigin + '/ai-shop-cross-country/')), true);
  assert.equal(platformAccountSender(senderFor(test1Origin))?.tabId, 18);
  assert.equal(platformAccountContentSender({ ...senderFor(devOrigin), id: 'ext-1' }, 'ext-1')?.tabId, 18);
  // Unconfigured hosts and lookalike ports remain strictly blocked.
  assert.equal(platformAccountSender(senderFor('https://evil.example')), null);
  assert.equal(platformAccountSender(senderFor('https://10.2.31.12:21007')), null);
});

test('TikTok Shop reads only from a paired workbench with matching identity, independent of Temu login', async () => {
  let calls = 0;
  let current = { ...browserIdentity, tenantId: 'different' };
  const { worker } = fixture({
    api: { tabs: { query: async () => { calls++; return []; } } },
    fetcher: async () => json({ scope: browserIdentity }),
    readWorkbenchScope: async () => current,
  });
  const command = { action: 'tiktok-shop', operation: 'shops' };
  await assert.rejects(worker.managePlatformAccounts(command, actualSource), { code: 'platform-account-identity' });
  assert.equal(calls, 0);
  current = browserIdentity;
  assert.deepEqual(await worker.managePlatformAccounts(command, actualSource), { shops: [] });
  assert.equal(calls, 1);
});

test('the workbench can delete an account during login but cannot start a second login', async () => {
  const calls = [];
  const { worker } = fixture({
    fetcher: async url => json(url.endsWith('/next') ? { task: null } : { scope: browserIdentity }),
    readWorkbenchScope: async () => browserIdentity,
    temuLogin: {
      ...accountStore,
      isSwitching: () => true,
      async managePlatformAccounts(action, payload) {
        calls.push({ action, payload });
        return accountOverview;
      },
    },
  });
  const fields = { platformId: 'temu', id: 'other' };
  await assert.rejects(worker.managePlatformAccounts({ action: 'login', ...fields }, actualSource),
    { code: 'platform-account-busy' });
  await worker.managePlatformAccounts({ action: 'delete', ...fields }, actualSource);
  assert.deepEqual(calls, [{ action: 'delete', payload: fields }]);
});

test('inventory hands off only the verified shop on the current lease and accepts a legacy host', async () => {
  for (const legacy of [false, true]) {
    const requests = [];
    const { worker } = fixture({
      async fetcher(url, options) {
        if (url.endsWith('/next')) return json({ task: { ...job, action: 'temu_inventory', catalogMode: 'parallel' } });
        if (url.endsWith('/inventory-snapshot')) {
          requests.push(JSON.parse(options.body));
          return legacy ? new Response('', { status: 400 }) : json({ source: 'background' });
        }
        assert.ok(url.endsWith('/complete'));
        requests.push(JSON.parse(options.body).result.status);
        return json({});
      },
      async execute(_task, { startCatalog, signal }) {
        const response = await startCatalog({ shopName: 'Cup', shopId: '11' }, { signal });
        assert.deepEqual(response, legacy ? null : { source: 'background' });
        return { status: 'completed' };
      },
    });
    await worker.tick();
    assert.deepEqual(requests, [{ shopName: 'Cup', shopId: '11', phase: 'background', id: job.id, lease: job.lease }, 'completed']);
  }
});
