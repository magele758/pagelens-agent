import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createWorkerFetcher } from './worker-transport.js';
import { createCrossBorderWorker, focusTemuTaskTab } from './worker.js';

const configKey = 'pl.crossBorderWorker.connection';
const statusKey = 'pl.crossBorderWorker.status';
const journalKey = 'pl.crossBorderWorker.journal';
const token = 'x'.repeat(43);
const job = { id: 'test-task', action: 'collect', lease: 'test-lease' };
const json = value => Response.json(value);
const test2Origin = 'https://10.2.31.12:21006';
const test2Worker = test2Origin + '/aipaas-cgw/ai-agent-node/api/worker';
const test2Workbench = test2Origin + '/ai-shop-cross-country/#/ai-tools-kj-cross?view=tools&menu=market';
const productionWorker = 'https://allinone.uban360.com/aipaas-cgw/ai-agent-node/api/worker';

function fixture({ fetcher, execute, focusTab, now } = {}) {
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
    fetcher, execute, focusTab, now,
    schedule(run, delay) { return timer = { run, delay }; },
    unschedule(current) { if (timer === current) timer = undefined; },
    interval(run, delay) { intervals.set(delay, run); return delay; },
    clearInterval(delay) { intervals.delete(delay); },
    setAlarm: async () => {},
    clearAlarm: async () => { alarmCleared++; },
  });
  return { state, worker, intervals, get timer() { return timer; }, get alarmCleared() { return alarmCleared; } };
}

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

test('Test2 gateway pairing uses the browser session and polling sends its Worker token only in the body', async () => {
  const requests = [];
  const instance = fixture({
    fetcher: async (url, options) => {
      requests.push({ url, credentials: options.credentials, redirect: options.redirect, headers: options.headers, body: options.body });
      return url.endsWith('/pair') ? json({ token, deviceId: 'device' }) : json({ task: null });
    },
  });
  delete instance.state[configKey];
  await instance.worker.manage({
    type: 'pl.crossBorder.pair', url: test2Worker, code: 'sample-pair-code', name: 'Chrome',
  });
  await instance.worker.tick();
  assert.deepEqual(requests, [
    {
      url: test2Worker + '/pair', credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'sample-pair-code', deviceName: 'Chrome' }),
    },
    {
      url: test2Worker + '/next', credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/x-kj-worker+json' },
      body: token + '\n' + JSON.stringify({ waitMs: 18000 }),
    },
  ]);
});

test('the production gateway retains the original bearer protocol', async () => {
  const instance = fixture({ fetcher: async (url, options) => {
    assert.equal(url, productionWorker + '/next');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token });
    assert.deepEqual(JSON.parse(options.body), { waitMs: 18000 });
    return json({ task: null });
  } });
  instance.state[configKey].base = productionWorker;
  await instance.worker.tick();
  assert.equal(instance.timer.delay, 500);
});

test('Test2 relays pair and poll through the exact workbench origin', async () => {
  const relayed = [];
  const portMismatch = test2Workbench.replace(':21006', ':21009');
  let currentLocation = test2Workbench;
  const api = {
    tabs: {
      async query() {
        return [
          { id: 10, url: portMismatch, active: true, status: 'complete' },
          { id: 11, url: test2Origin + '/login', active: true, status: 'complete' },
          { id: 14, url: test2Workbench, active: true, incognito: true },
          { id: 15, url: test2Workbench, active: true, pendingUrl: 'https://example.com/' },
          { id: 12, url: test2Workbench, active: true, status: 'complete' },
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
              url: new URL(path, test2Workbench).href,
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
  const fetchWorker = createWorkerFetcher(api, () => assert.fail('Test2 request left the workbench'));
  for (const [route, contentType, body] of [
    ['pair', 'application/json', '{"code":"sample-pair-code","deviceName":"Chrome"}'],
    ['next', 'application/x-kj-worker+json', token + '\n{"waitMs":18000}'],
  ]) {
    const request = { method: 'POST', headers: { 'Content-Type': contentType }, body,
      signal: new AbortController().signal };
    const response = await fetchWorker(test2Worker + '/' + route, request, 24_000);
    assert.deepEqual(await response.json(), { task: null });
    assert.deepEqual(relayed.at(-1), {
      url: test2Worker + '/' + route, method: 'POST', credentials: 'same-origin',
      redirect: 'error', contentType, body,
    });
  }
  assert.equal(relayed.length, 2);
  currentLocation = portMismatch;
  await assert.rejects(fetchWorker(test2Worker + '/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    signal: new AbortController().signal,
  }, 12_000), /测.?2|工作台/u);
  assert.equal(relayed.length, 2);
});

test('Test2 requires a workbench tab and other environments retain the direct transport', async () => {
  const api = {
    tabs: { query: async () => [{ id: 1, url: test2Origin + '/login', status: 'complete' }] },
    scripting: { executeScript: async () => assert.fail('An unrelated tab must not receive Worker data') },
  };
  const directRequests = [];
  const fetchWorker = createWorkerFetcher(api, async (url, options) => {
    directRequests.push({ url, options });
    return json({ task: null });
  });
  const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    signal: new AbortController().signal };
  await assert.rejects(fetchWorker(test2Worker + '/pair', options, 12_000), /测.?2|工作台/u);
  await assert.rejects(fetchWorker(test2Worker + '/unknown', options, 12_000), /未知/u);
  assert.deepEqual(directRequests, []);
  const url = productionWorker + '/pair';
  assert.deepEqual(await (await fetchWorker(url, options, 12_000)).json(), { task: null });
  assert.deepEqual(directRequests, [{ url, options }]);
});

test('only the gateway login failure asks the user to log into the workbench', async () => {
  for (const [body, expected] of [
    [{ code: -702, msg: 'token校验失败' }, '请先在当前 Chrome 登录测 2 跨境工作台。'],
    [{ code: -702, msg: 'token不存在' }, '请先在当前 Chrome 登录测 2 跨境工作台。'],
    [{ error: '插件凭据缺失。' }, '任务服务请求失败（HTTP 401）。'],
  ]) {
    const instance = fixture({ fetcher: async () => Response.json(body, { status: 401 }) });
    instance.state[configKey].base = test2Worker;
    await instance.worker.tick();
    assert.equal(instance.state[statusKey].message, expected);
  }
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
