import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createWorkerFetcher } from './worker-transport.js';
import { createCrossBorderWorker, focusTemuTaskTab } from './worker.js';
import { platformAccountSender, readPlatformAccountScope } from './platform-account-bridge.js';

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

function fixture({ fetcher, execute, focusTab, now, temuLogin, readWorkbenchScope } = {}) {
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
    fetcher, execute, focusTab, now, temuLogin, readWorkbenchScope,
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
});

test('an open workbench reconnects its document-scoped bridge after an extension reload', async () => {
  const sender = platformAccountSender(workbenchSender);
  const scope = { userId: '101', tenantId: '42', identify: '1', edition: '0-6' };
  const injections = [];
  const api = {
    tabs: { async sendMessage(tabId, message, target) {
      assert.equal(tabId, sender.tabId);
      assert.equal(message.origin, sender.page.origin);
      assert.deepEqual(target, { documentId: sender.documentId });
      if (!injections.length) throw Error('Receiving end does not exist.');
      return scope;
    } },
    scripting: { async executeScript(options) { injections.push(options); } },
  };
  assert.deepEqual(await readPlatformAccountScope(api, sender), scope);
  assert.deepEqual(injections, [{
    target: { tabId: sender.tabId, documentIds: [sender.documentId] },
    files: ['integrations/cross-border/platform-account-marker.js'],
  }]);
  api.tabs.sendMessage = async () => null;
  assert.equal(await readPlatformAccountScope(api, sender), null);
  assert.equal(injections.length, 1);
});

test('account management rejects an identity mismatch and keeps credentials off the worker HTTP requests', async () => {
  const calls = [];
  const scope = { userId: '101', tenantId: '42', identify: '1', edition: '0-6' };
  let browserScope = null;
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
  const payload = { action: 'save', platformId: 'temu', label: '演示', password: 'local-only-fixture' };
  const sender = platformAccountSender(workbenchSender);
  await assert.rejects(worker.managePlatformAccounts(payload, sender), { code: 'platform-account-workbench' });
  assert.deepEqual(calls, []);
  browserScope = { ...scope, tenantId: '43' };
  await assert.rejects(worker.managePlatformAccounts(payload, sender), { code: 'platform-account-identity' });
  assert.deepEqual(calls, []);
  browserScope = scope;
  assert.deepEqual(await worker.managePlatformAccounts(payload, sender), { accounts: [] });
  assert.equal(calls[0][1].password, 'local-only-fixture');
  assert.deepEqual(calls[0][3], scope);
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
  assert.deepEqual(recoveries, [{ requireAuthorization: true, sourceTabId: 21 }]);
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
