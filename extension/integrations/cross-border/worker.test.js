import assert from 'node:assert/strict';
import test from 'node:test';
import { materializeProduct } from './media.js';
import { createCrossBorderWorker, focusTemuTaskTab } from './worker.js';

const configKey = 'pl.crossBorderWorker.connection';
const statusKey = 'pl.crossBorderWorker.status';
const journalKey = 'pl.crossBorderWorker.journal';
const token = 'x'.repeat(43);
const job = { id: 'test-task', action: 'collect', lease: 'test-lease' };
const json = value => Response.json(value);
const gatewayOrigin = 'https://test.example:21006';
const gatewayWorker = gatewayOrigin + '/aipaas-cgw/ai-agent-node/api/worker';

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
      assert.equal(options.credentials, 'omit');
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

test('gateway pairing uses the browser session and polling sends its Worker token only in the body', async () => {
  const requests = [];
  const instance = fixture({
    fetcher: async (url, options) => {
      requests.push({ url, credentials: options.credentials, redirect: options.redirect, headers: options.headers, body: options.body });
      return url.endsWith('/pair') ? json({ token, deviceId: 'device' }) : json({ task: null });
    },
  });
  delete instance.state[configKey];
  await instance.worker.manage({
    type: 'pl.crossBorder.pair', url: gatewayWorker, code: 'sample-pair-code', name: 'Chrome',
  });
  await instance.worker.tick();
  assert.deepEqual(requests, [
    {
      url: gatewayWorker + '/pair', credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'sample-pair-code', deviceName: 'Chrome' }),
    },
    {
      url: gatewayWorker + '/next', credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/x-kj-worker+json' },
      body: token + '\n' + JSON.stringify({ waitMs: 18000 }),
    },
  ]);
});

test('only the gateway login failure asks the user to log into the workbench', async () => {
  for (const [body, expected] of [
    [{ code: -702, msg: 'token校验失败' }, '请先在当前 Chrome 登录派单地址所属的跨境工作台，再接收任务。'],
    [{ code: -702, msg: 'token不存在' }, '请先在当前 Chrome 登录派单地址所属的跨境工作台，再接收任务。'],
    [{ error: '插件凭据缺失。' }, '任务服务请求失败（HTTP 401）。'],
  ]) {
    const instance = fixture({ fetcher: async () => Response.json(body, { status: 401 }) });
    instance.state[configKey].base = gatewayWorker;
    await instance.worker.tick();
    assert.equal(instance.state[statusKey].message, expected);
  }
});

test('gateway media uses a fixed URL and body token while legacy and ordinary images use anonymous GET', async () => {
  const mediaPath = '/media/' + token + '/0.jpg';
  const requests = [];
  const plainImages = [
    gatewayOrigin + '/ai-shop-cross-country/api/worker' + mediaPath,
    gatewayOrigin + '/images/main.jpg',
    'https://assets.example/main.jpg',
  ];
  const context = {
    signal: new AbortController().signal,
    workerBase: gatewayWorker,
    workerOrigin: gatewayOrigin,
    mediaOrigins: ['https://assets.example'],
    fetcher: async (url, options) => {
      const { signal, cache, ...request } = options;
      requests.push({ url, ...request });
      return new Response(new Uint8Array([255, 216, 255, 1]));
    },
    fs: async (action, input) => {
      if (action === 'openCrossBorderMedia') return { root: '/tmp', folder: 'gateway-media' };
      if (action === 'writeHostedFile') return { offset: input.offset + Buffer.from(input.data, 'base64').byteLength };
      return {};
    },
  };
  const staged = await materializeProduct({ mainImages: [gatewayWorker + mediaPath, ...plainImages] }, context);
  await staged.release();
  assert.deepEqual(requests, [
    {
      url: gatewayWorker + '/media', credentials: 'include', redirect: 'error', method: 'POST',
      headers: { 'Content-Type': 'application/x-kj-worker+json' },
      body: token + '\n' + JSON.stringify({ index: 0 }),
    },
    ...plainImages.map(url => ({ url, credentials: 'omit', redirect: 'error' })),
  ]);
  requests.length = 0;
  for (const url of [gatewayWorker + mediaPath + '?other=1', gatewayWorker + '/media/not-signed/0.jpg',
    gatewayWorker.replace(gatewayOrigin, 'https://assets.example') + mediaPath]) {
    await assert.rejects(materializeProduct({ mainImages: [url] }, context), /派单素材链接无效或与当前工作台不匹配/u);
  }
  assert.equal(requests.length, 0);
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
