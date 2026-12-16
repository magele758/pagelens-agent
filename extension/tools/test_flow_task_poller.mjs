import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createMemoryStorage } from "../lib/flow-release/cache.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { encodeBase64, hashPayload } from "../lib/flow-release/verify.js";
import {
  createSidepanelFlowRelease,
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
  FLOW_RELEASE_TASK_POLLING_KEY,
} from "../lib/flow-release/index.js";
import { createFlowTaskPoller, installFlowTaskPoller } from "../lib/flow-release/task-poller.js";
import {
  computeJitteredDelay,
  detectBrowserProfileHint,
  detectBrowserVendor,
  FLOW_TASK_DEFAULTS,
  FLOW_TASK_POLL_ALARM,
  FLOW_TASK_STORAGE_KEYS,
} from "../lib/flow-release/task-contract.js";

const GATEWAY = "https://gateway.example";
const PACKAGED = Object.freeze({
  enabled: true,
  locked: true,
  baseUrl: GATEWAY,
  trustedPublicKeys: { "alpha-key": "pub" },
  allowUnverifiedDev: true,
  deviceId: "pl-packaged-device",
});
const SAVED = Object.freeze({
  deviceId: "pl-custom-device",
  accountSlot: "slot-9",
  deviceName: "Window A",
  allowUnverifiedDev: true,
  baseUrl: "https://evil.example",
  enabled: false,
  trustedPublicKeys: { evil: "nope" },
});

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function createHarness(overrides = {}) {
  const local = overrides.storage ?? createMemoryStorage();
  const session = overrides.sessionStorage ?? createMemoryStorage();
  const calls = [];
  const timers = [];
  const alarmLog = [];
  const alarms = new Map();
  let seq = 1;
  const clock = { now: overrides.nowStart ?? 1_700_000_000_000 };
  const navigator = {
    userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    platform: "MacIntel",
  };
  const poller = createFlowTaskPoller({
    storage: local,
    sessionStorage: session,
    packagedDefaults: Object.hasOwn(overrides, "packagedDefaults") ? overrides.packagedDefaults : PACKAGED,
    fetchImpl: async (url, init) => {
      const call = { url: String(url), init, body: init?.body ? JSON.parse(init.body) : null };
      calls.push(call);
      if (overrides.onFetch) return overrides.onFetch(call, calls);
      return jsonResponse({ nextPollAfterMs: 60_000 });
    },
    now: () => clock.now,
    random: overrides.random ?? (() => 0.5),
    setTimer: (fn, ms) => {
      const id = seq;
      seq += 1;
      timers.push({ id, fn, ms, armed: true });
      return id;
    },
    clearTimer: (id) => {
      const row = timers.find(item => item.id === id);
      if (row) row.armed = false;
    },
    alarms: {
      async get(name) {
        alarmLog.push({ op: "get", name });
        return alarms.get(name);
      },
      async create(name, info) {
        alarms.set(name, { name, ...info });
        alarmLog.push({ op: "create", name, info: { ...info } });
      },
      async clear(name) {
        alarmLog.push({ op: "clear", name });
        return alarms.delete(name);
      },
    },
    runtime: {
      id: "ext-test",
      getManifest: () => ({ version: "0.12.2" }),
      getURL: (path) => `https://extension.invalid/${path}`,
    },
    navigator,
    flowReleaseClient: overrides.flowReleaseClient ?? {
      async prepareFlowExecution() {
        throw new Error("prepareFlowExecution should not run");
      },
    },
    executors: overrides.executors,
    bridgeExecutor: overrides.bridgeExecutor,
  });
  return {
    local,
    session,
    calls,
    timers,
    alarmLog,
    alarms,
    clock,
    navigator,
    poller,
    armed: () => timers.filter(item => item.armed),
    lastAlarm: () => [...alarmLog].reverse().find(item => item.op === "create"),
    polls: () => calls.filter(call => call.url.endsWith("/tasks/poll")),
    reports: () => calls.filter(call => call.url.includes("/tasks/") && call.url.endsWith("/report")),
  };
}

async function seed(h, patch = {}) {
  await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...SAVED, ...patch });
}

function assertShortPost(call) {
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.credentials, "include");
  assert.equal(call.init.cache, "no-store");
  assert.equal(call.init.redirect, "error");
  assert.ok(call.init.signal);
}

test("storage keys match the task contract and locked profiles keep their own name and polling switch", async () => {
  assert.equal(FLOW_RELEASE_DEVICE_NAME_KEY, "pagelens.flowRelease.deviceName.v1");
  assert.equal(FLOW_RELEASE_TASK_POLLING_KEY, "pagelens.flowRelease.taskPollingEnabled.v1");
  assert.equal(FLOW_RELEASE_DEVICE_NAME_KEY, FLOW_TASK_STORAGE_KEYS.deviceName);
  assert.equal(FLOW_RELEASE_TASK_POLLING_KEY, FLOW_TASK_STORAGE_KEYS.taskPollingEnabled);

  const memory = new Map();
  const messages = [];
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  globalThis.chrome = {
    runtime: {
      getURL: (path) => `https://extension.invalid/${path}`,
      getManifest: () => ({ version: "0.12.2" }),
      sendMessage: (msg) => {
        messages.push(msg);
        return Promise.resolve({ ok: true });
      },
    },
    storage: {
      local: {
        async get(key) {
          return memory.has(key) ? { [key]: memory.get(key) } : {};
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) memory.set(key, value);
        },
        async remove(key) { memory.delete(key); },
      },
    },
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/flow-release-defaults.json")) {
      return Response.json({ ...PACKAGED });
    }
    return new Response("missing", { status: 404 });
  };
  try {
    const release = await createSidepanelFlowRelease();
    const status = await release.getStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.lockedByPackagedDefaults, true);
    assert.equal(status.baseUrl, GATEWAY);
    assert.equal(status.deviceName, "");
    assert.equal(status.taskPollingEnabled, true);
    assert.equal(status.shellVersion, "0.12.2");
    assert.equal(status.browserVendor, detectBrowserVendor());
    assert.equal(status.browserProfileHint, detectBrowserProfileHint());
    await assert.rejects(release.saveConfig({ industryCode: "6\nX-Other: bad" }), /行业码/);
    const beforeConnect = messages.length;
    const connected = await release.connectGateway({ signingKeys: { "alpha-key": "pub" }, fetchKeys: false });
    assert.equal(connected.ok, true);
    assert.equal(messages.at(-1)?.type, "pl.flowTasks.configChanged");
    assert.ok(messages.length > beforeConnect);
    const saved = await release.saveConfig({
      baseUrl: "https://evil.example",
      enabled: false,
      allowUnverifiedDev: true,
      trustedPublicKeys: { injected: "nope" },
      deviceName: "  Fingerprint 01  ",
      taskPollingEnabled: false,
      accountSlot: "acct-a",
      deviceId: "pl-custom-device",
    });
    assert.equal(saved.baseUrl, GATEWAY);
    assert.equal(saved.enabled, true);
    assert.equal(saved.allowUnverifiedDev, false);
    assert.equal(saved.deviceId, "pl-custom-device");
    assert.equal(saved.accountSlot, "acct-a");
    assert.deepEqual(Object.keys(saved.trustedPublicKeys).sort(), ["alpha-key"]);
    assert.equal(messages.at(-1)?.type, "pl.flowTasks.configChanged");
    assert.equal(memory.get(FLOW_RELEASE_DEVICE_NAME_KEY), "Fingerprint 01");
    assert.equal(memory.get(FLOW_RELEASE_TASK_POLLING_KEY), false);
    await release.saveConfig({ industryCode: "88" });
    const again = await release.getStatus();
    assert.equal(again.industryCode, "88");
    assert.equal(again.deviceName, "Fingerprint 01");
    assert.equal(again.taskPollingEnabled, false);
    assert.equal(again.deviceId, "pl-custom-device");
    const lockedDisconnect = await release.disconnectGateway();
    assert.equal(lockedDisconnect.ok, false);
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  }
});

test("disconnecting an unlocked gateway notifies the poller and turns polling off", async () => {
  const memory = new Map();
  const messages = [];
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  globalThis.chrome = {
    runtime: {
      getURL: (path) => `https://extension.invalid/${path}`,
      getManifest: () => ({ version: "0.12.2" }),
      sendMessage: (msg) => {
        messages.push(msg);
        return Promise.resolve({ ok: true });
      },
    },
    storage: {
      local: {
        async get(key) { return memory.has(key) ? { [key]: memory.get(key) } : {}; },
        async set(values) {
          for (const [key, value] of Object.entries(values)) memory.set(key, value);
        },
        async remove(key) { memory.delete(key); },
      },
    },
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/flow-release-defaults.json")) {
      return Response.json({ ...PACKAGED, locked: false });
    }
    return new Response("missing", { status: 404 });
  };
  try {
    const release = await createSidepanelFlowRelease();
    const disconnected = await release.disconnectGateway();
    assert.equal(disconnected.ok, true);
    assert.equal(disconnected.status.enabled, false);
    assert.equal(disconnected.status.taskPollingEnabled, false);
    assert.equal(messages.at(-1)?.type, "pl.flowTasks.configChanged");
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  }
});

test("locked defaults ignore cloned baseUrl and allowUnverifiedDev, and polling stays off when disabled", async () => {
  const h = await createHarness();
  await seed(h, { taskPollingEnabled: false });
  const config = await h.poller.readConfig();
  assert.equal(config.enabled, true);
  assert.equal(config.baseUrl, GATEWAY);
  assert.equal(config.deviceId, "pl-custom-device");
  assert.equal(config.accountSlot, "slot-9");
  assert.equal(config.deviceName, "Window A");
  assert.equal(config.allowUnverifiedDev, false);
  assert.equal(config.taskPollingEnabled, false);
  assert.deepEqual(Object.keys(config.trustedPublicKeys), ["alpha-key"]);
  const status = await h.poller.poll();
  assert.equal(status.state, "disabled");
  assert.equal(h.polls().length, 0);
  assert.equal(h.alarmLog.at(-1)?.op, "clear");
});

test("clone conflict rotates deviceId, suffixes deviceName once, and repolls in 5s", async () => {
  let prepares = 0;
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution() {
        prepares += 1;
        return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
      },
    },
    executors: {
      "web-page-collector": async () => {
        throw new Error("conflict response must not execute");
      },
    },
    onFetch: (call) => {
      assertShortPost(call);
      const seen = h.polls().length;
      if (seen === 1) {
        return jsonResponse({
          deviceIdConflict: true,
          suggestedDeviceId: "not-a-device",
          task: { taskId: "should-not-run", flowId: "web-page-collector", leaseToken: "lease-x", params: { url: "https://example.com" } },
        });
      }
      return jsonResponse({
        deviceIdConflict: true,
        suggestedDeviceId: "pl-suggested-device",
      });
    },
  });
  await seed(h);
  await h.poller.poll();
  const saved = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
  assert.match(saved.deviceId, /^pl-[0-9a-f-]{36}$/i);
  assert.notEqual(saved.deviceId, "pl-custom-device");
  assert.match(saved.deviceName, /^Window A-[a-z0-9]{4}$/);
  assert.equal(saved.deviceNameHealed, true);
  assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_ID_KEY), saved.deviceId);
  assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_NAME_KEY), saved.deviceName);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 5_000);
  assert.equal(h.lastAlarm().name, FLOW_TASK_POLL_ALARM);
  assert.equal(h.lastAlarm().info.delayInMinutes, 1);
  assert.equal(prepares, 0);
  assert.equal(h.reports().length, 0);
  const status = await h.poller.getStatus();
  assert.equal(status.deviceId, saved.deviceId);
  assert.equal(status.deviceName, saved.deviceName);
  const firstName = saved.deviceName;
  await h.poller.poll();
  const again = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
  assert.equal(again.deviceId, "pl-suggested-device");
  assert.equal(again.deviceName, firstName);
  const healed = await h.poller.readConfig();
  assert.equal(healed.allowUnverifiedDev, false);
  assert.equal(healed.baseUrl, GATEWAY);
  assert.equal(h.polls()[1].body.deviceId, saved.deviceId);
  assert.equal(h.polls()[0].body.deviceName, "Window A");
  assert.equal(await h.local.get(FLOW_TASK_STORAGE_KEYS.instanceId), undefined);
});

test("instanceId lives in session storage and is not shared by cloned profiles", async () => {
  const session = createMemoryStorage();
  const first = await createHarness({
    sessionStorage: session,
    onFetch: () => jsonResponse({ nextPollAfterMs: 60_000 }),
  });
  const second = await createHarness({
    sessionStorage: session,
    onFetch: () => jsonResponse({ nextPollAfterMs: 60_000 }),
  });
  await seed(first);
  await seed(second);
  await first.poller.poll();
  await second.poller.poll();
  assert.match(first.polls()[0].body.instanceId, /^[0-9a-f-]{36}$/i);
  assert.equal(second.polls()[0].body.instanceId, first.polls()[0].body.instanceId);
  assert.equal(await session.get(FLOW_TASK_STORAGE_KEYS.instanceId), first.polls()[0].body.instanceId);

  const broken = {
    async get() { throw new Error("session missing"); },
    async set() { throw new Error("session missing"); },
  };
  const left = await createHarness({ sessionStorage: broken });
  const right = await createHarness({ sessionStorage: broken });
  await seed(left);
  await seed(right);
  await left.poller.poll();
  await right.poller.poll();
  await left.poller.poll();
  assert.notEqual(left.polls()[0].body.instanceId, right.polls()[0].body.instanceId);
  assert.equal(left.polls()[1].body.instanceId, left.polls()[0].body.instanceId);
  assert.equal(await left.local.get(FLOW_TASK_STORAGE_KEYS.instanceId), undefined);
});

test("long delays use only an alarm; the active window keeps one timer and a 1-minute safety alarm", async () => {
  const idle = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs: 120_000 }),
  });
  await seed(idle);
  await idle.poller.poll();
  assert.equal(idle.armed().length, 0);
  assert.equal(idle.lastAlarm().name, FLOW_TASK_POLL_ALARM);
  assert.equal(idle.lastAlarm().info.delayInMinutes, 2);
  assert.equal((await idle.poller.getStatus()).nextPollAt, idle.clock.now + 120_000);
  assert.deepEqual(await idle.poller.onAlarm({ name: "pagelens.daily" }), { skipped: true });
  assert.equal(idle.polls().length, 1);
  await idle.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM });
  assert.equal(idle.polls().length, 2);

  const active = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs: 15_000 }),
  });
  await seed(active);
  await active.poller.poll();
  assert.equal(active.armed().length, 1);
  assert.equal(active.armed()[0].ms, 15_000);
  assert.equal(active.lastAlarm().info.delayInMinutes, 1);
  assert.deepEqual(await active.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }), { skipped: true, reason: "active_timer" });
  assert.equal(active.polls().length, 1);
  active.clock.now += 15_000;
  active.armed()[0].fn();
  for (let i = 0; i < 20 && active.polls().length < 2; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.equal(active.polls().length, 2);

  const jittered = await createHarness({
    random: () => 0,
    onFetch: () => jsonResponse({ nextPollAfterMs: 120_000 }),
  });
  await seed(jittered);
  await jittered.poller.poll();
  const jitterDelay = computeJitteredDelay(120_000, { random: () => 0 });
  assert.equal(jittered.armed().length, 0);
  assert.equal(jittered.lastAlarm().info.delayInMinutes, Math.max(1, jitterDelay / 60_000));
});

test("worker wake restores only a missing direct alarm, respecting backoff without polling", async () => {
  for (const [state, remainingMs, delayInMinutes] of [
    ["idle", -90_000, 1],
    ["polling", 15_000, 1],
    ["running", 0, 1],
    ["backoff", 150_000, 2.5],
    ["auth_required", 270_000, 4.5],
  ]) {
    const h = await createHarness();
    await seed(h);
    await h.local.set(FLOW_TASK_STORAGE_KEYS.status, {
      state, deviceId: SAVED.deviceId, nextPollAt: h.clock.now + remainingMs,
    });
    await h.poller.restoreAlarmOnWake();
    assert.deepEqual(h.alarmLog[0], { op: "get", name: FLOW_TASK_POLL_ALARM });
    assert.deepEqual(h.lastAlarm(), { op: "create", name: FLOW_TASK_POLL_ALARM, info: { delayInMinutes } }, state);
    // A second worker finds the original alarm and must not reset its deadline.
    const next = await createHarness({ storage: h.local });
    next.alarms.set(FLOW_TASK_POLL_ALARM, h.alarms.get(FLOW_TASK_POLL_ALARM));
    await next.poller.restoreAlarmOnWake();
    assert.deepEqual(next.alarmLog, [{ op: "get", name: FLOW_TASK_POLL_ALARM }]);
    assert.equal(h.calls.length + next.calls.length, 0);
    assert.equal(h.armed().length + next.armed().length, 0);
  }
});

test("worker wake does not start polling for a new, disabled, mismatched or relay-owned device", async () => {
  const direct = { deviceId: SAVED.deviceId, state: "idle" };
  for (const { status, config, relay, packagedDefaults = PACKAGED } of [
    {},
    { status: { ...direct, deviceId: "pl-other-device" } },
    { status: { ...direct, state: "disabled" } },
    { status: { ...direct, state: "relay_connected" } },
    { status: direct, config: { taskPollingEnabled: false } },
    { status: direct, packagedDefaults: { enabled: false } },
    { status: direct, relay: true },
  ]) {
    const h = await createHarness({ packagedDefaults });
    await seed(h, config);
    if (status) await h.local.set(FLOW_TASK_STORAGE_KEYS.status, status);
    if (relay) h.poller.attachRelayClient({ isAggregating: () => true });
    await h.poller.restoreAlarmOnWake();
    assert.equal(h.lastAlarm(), undefined);
    assert.equal(h.armed().length, 0);
    assert.equal(h.calls.length, 0);
  }
});

test("worker wake leaves active polling, timers and busy executors alone", async () => {
  const h = await createHarness({
    async onFetch() {
      await h.poller.restoreAlarmOnWake();
      assert.equal(h.lastAlarm(), undefined, "poll already in flight");
      return jsonResponse({ nextPollAfterMs: 15_000 });
    },
  });
  await seed(h);
  await h.poller.poll();
  assert.equal(h.armed().length, 1);
  h.alarms.delete(FLOW_TASK_POLL_ALARM);
  await h.poller.restoreAlarmOnWake();
  assert.equal(h.alarms.size, 0, "short timer is still active");
  assert.equal(h.calls.length, 1);

  const busy = await createHarness({
    bridgeExecutor: {
      async execute() {
        await busy.poller.restoreAlarmOnWake();
        return { ok: true, result: {} };
      },
    },
  });
  await seed(busy);
  await busy.poller.executeDispatchedTask({ taskId: "task-1", flowId: "bridge", capabilityKind: "bridge" });
  assert.equal(busy.lastAlarm(), undefined);
  assert.equal(busy.calls.length, 0);
});

test("429 honors Retry-After with a 60s floor, and 401/403 back off for five minutes", async () => {
  const limited = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs: 5_000 }, 429, { "Retry-After": "90" }),
  });
  await seed(limited);
  const limitedResult = await limited.poller.poll();
  assert.equal(limitedResult.code, "rate_limited");
  assert.equal(limited.polls().length, 1);
  assert.equal(limited.armed().length, 0);
  assert.equal(limited.lastAlarm().info.delayInMinutes, 1.5);
  assert.equal((await limited.poller.getStatus()).lastError, "rate_limited");

  const floored = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs: 10_000 }, 429),
  });
  await seed(floored);
  await floored.poller.poll();
  assert.equal(floored.armed().length, 0);
  assert.equal(floored.lastAlarm().info.delayInMinutes, 1);
  assert.equal((await floored.poller.getStatus()).nextPollAt, floored.clock.now + 60_000);

  for (const response of [
    jsonResponse({ error: "login" }, 401),
    jsonResponse({ error: "login" }, 403),
    jsonResponse({ code: -702 }),
    jsonResponse({ code: -702, task: null }),
    jsonResponse({ data: { code: "-702" }, nextPollAfterMs: 15_000 }),
  ]) {
    const auth = await createHarness({
      onFetch: () => response,
    });
    await seed(auth);
    const result = await auth.poller.poll();
    assert.equal(result.code, "auth_required");
    assert.equal((await auth.poller.getStatus()).state, "auth_required");
    assert.equal(auth.armed().length, 0);
    assert.equal(auth.lastAlarm().info.delayInMinutes, FLOW_TASK_DEFAULTS.authBackoffMs / 60_000);
    assert.equal((await auth.poller.getStatus()).nextPollAt, auth.clock.now + FLOW_TASK_DEFAULTS.authBackoffMs);
  }
});

test("poll reports gateway errors instead of showing a false idle heartbeat", async () => {
  for (const [response, error] of [
    [new Response("<html>login</html>"), "invalid_poll_response"],
    [jsonResponse({ ok: false, task: null }), "invalid_poll_response"],
    [jsonResponse({ success: false, task: null }), "invalid_poll_response"],
    [jsonResponse({ code: -701, task: null }), "invalid_poll_response"],
    [jsonResponse({ data: { error: "gateway error" }, task: null }), "invalid_poll_response"],
    [jsonResponse({ code: "invalid_device", message: "not for display" }, 400), "http_400 invalid_device"],
    [jsonResponse({ code: "unexpected text!" }, 502), "http_502"],
  ]) {
    const h = await createHarness({ onFetch: () => response });
    await seed(h);
    assert.equal((await h.poller.poll()).ok, false);
    const status = await h.poller.getStatus();
    assert.equal(status.state, "backoff");
    assert.equal(status.lastError, error);
  }
});

test("5xx and network failures use exponential backoff and reset after a success", async () => {
  let n = 0;
  const h = await createHarness({
    onFetch: () => {
      n += 1;
      if (n === 3) throw new Error("offline");
      if (n === 7) return jsonResponse({ nextPollAfterMs: 60_000 });
      if (n >= 8) return jsonResponse({}, 503);
      return jsonResponse({}, 500);
    },
  });
  await seed(h);
  for (let i = 0; i < 6; i += 1) await h.poller.poll();
  assert.deepEqual(h.alarmLog.filter(item => item.op === "create").map(item => item.info.delayInMinutes), [1, 2, 4, 8, 10, 10]);
  assert.equal(h.armed().length, 0);
  assert.equal((await h.poller.getStatus()).state, "backoff");
  await h.poller.poll();
  assert.equal(h.lastAlarm().info.delayInMinutes, 1);
  await h.poller.poll();
  assert.equal(h.lastAlarm().info.delayInMinutes, 1);
  assert.match((await h.poller.getStatus()).lastError, /offline|http_5/);
});

test("Ed25519 denial and local mode never execute the flow", async () => {
  const runs = [];
  const denied = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution(flowId, options) {
        assert.equal(flowId, "web-page-collector");
        assert.deepEqual(options, { requireWrite: false });
        return { allowed: false, mode: "remote", decision: "bad_signature", message: "签名无效", reason: "签名无效" };
      },
    },
    executors: {
      "web-page-collector": async () => {
        runs.push("ran");
        return { ok: true };
      },
    },
    onFetch: (call) => {
      if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
      return jsonResponse({
        nextPollAfterMs: 15_000,
        task: {
          taskId: "task/1",
          flowId: "web-page-collector",
          leaseToken: "lease-1",
          params: { url: "https://example.com/secret" },
        },
      });
    },
  });
  await seed(denied);
  await denied.poller.poll();
  assert.deepEqual(runs, []);
  assert.equal(denied.reports().length, 1);
  assert.equal(denied.reports()[0].url, `${GATEWAY}/api/pagelens/flows/tasks/${encodeURIComponent("task/1")}/report`);
  assert.equal(denied.reports()[0].body.status, "failed");
  assert.equal(denied.reports()[0].body.errorCode, "bad_signature");
  assert.equal(denied.reports()[0].body.errorMessage, "签名无效");
  assert.equal(denied.reports()[0].body.deviceId, "pl-custom-device");
  assert.equal(denied.reports()[0].body.leaseToken, "lease-1");
  assert.equal((await denied.poller.getStatus()).lastTask.status, "failed");
  assert.equal(denied.armed()[0].ms, 15_000);

  const localMode = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution() {
        return { allowed: true, mode: "local", payload: { open: true }, paramsCap: null };
      },
    },
    executors: {
      "web-page-collector": async () => {
        runs.push("local");
        return { ok: true };
      },
    },
    onFetch: (call) => {
      if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
      return jsonResponse({
        nextPollAfterMs: 60_000,
        task: { taskId: "task-local", flowId: "web-page-collector", leaseToken: "lease-local", params: {} },
      });
    },
  });
  await seed(localMode);
  await localMode.poller.poll();
  assert.deepEqual(runs, []);
  assert.equal(localMode.reports()[0].body.status, "failed");
  assert.equal(localMode.reports()[0].body.errorCode, "verify_failed");
});

test("poll verifies Ed25519, runs web-page-collector once, and reports provenance", async () => {
  const seen = {};
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution(flowId, options) {
        seen.prepare = { flowId, options };
        return {
          allowed: true,
          mode: "remote",
          payload: { selector: "h1" },
          paramsCap: { maxChars: 20 },
        };
      },
    },
    executors: {
      "web-page-collector": async (params, opts) => {
        seen.params = params;
        seen.opts = opts;
        seen.nested = await h.poller.pollNow();
        return { title: "Example", finalUrl: "https://example.com/item" };
      },
    },
    onFetch: (call) => {
      if (call.url.endsWith("/report")) return jsonResponse({ ok: true, task: { taskId: "task-9", status: "succeeded" } });
      return jsonResponse({
        nextPollAfterMs: 15_000,
        task: {
          taskId: "task-9",
          flowId: "web-page-collector",
          leaseToken: "lease-9",
          params: { url: "https://example.com/item", extractMode: "text" },
        },
      });
    },
  });
  await seed(h);
  const result = await h.poller.poll();
  assert.deepEqual(result, { ok: true, task: "task-9" });
  assert.equal(h.polls().length, 1);
  assertShortPost(h.polls()[0]);
  assert.equal(h.polls()[0].url, `${GATEWAY}/api/pagelens/flows/tasks/poll`);
  assert.equal(h.polls()[0].body.deviceId, "pl-custom-device");
  assert.equal(h.polls()[0].body.deviceName, "Window A");
  assert.equal(h.polls()[0].body.accountSlot, "slot-9");
  assert.equal(h.polls()[0].body.extensionId, "ext-test");
  assert.equal(h.polls()[0].body.shellVersion, "0.12.2");
  assert.equal(h.polls()[0].body.browserVendor, "chrome");
  assert.equal(h.polls()[0].body.browserProfileHint, detectBrowserProfileHint(h.navigator));
  assert.deepEqual(h.polls()[0].body.supportedFlows, ["web-page-collector", "xhs-lead-discovery"]);
  assert.equal(h.polls()[0].body.busy, false);
  assert.deepEqual(seen.prepare, { flowId: "web-page-collector", options: { requireWrite: false } });
  assert.deepEqual(seen.params, { url: "https://example.com/item", extractMode: "text" });
  assert.deepEqual(seen.opts, {
    headless: true,
    paramsCap: { maxChars: 20 },
    remotePayload: { selector: "h1" },
  });
  assert.equal(seen.nested.busy, true);
  assert.equal(seen.nested.skipped, true);
  const report = h.reports()[0];
  assertShortPost(report);
  assert.equal(report.body.status, "succeeded");
  assert.deepEqual(report.body.result, { title: "Example", finalUrl: "https://example.com/item" });
  assert.equal(report.body.deviceId, "pl-custom-device");
  assert.equal(report.body.leaseToken, "lease-9");
  assert.equal(report.body.deviceName, "Window A");
  assert.equal(report.body.accountSlot, "slot-9");
  assert.equal(report.body.extensionId, "ext-test");
  assert.equal(report.body.shellVersion, "0.12.2");
  assert.equal(report.body.browserVendor, "chrome");
  assert.equal((await h.poller.getStatus()).lastTask.status, "succeeded");
  assert.equal(h.armed()[0].ms, 15_000);
});

test("a rejected or lost report never records success or repeats the execution", async () => {
  for (const [respond, error] of [
    [() => jsonResponse({ ok: false, code: "lease_mismatch" }, 409), "http_409 lease_mismatch"],
    [() => jsonResponse({}), "invalid_report_response"],
    [() => jsonResponse({ ok: false }), "invalid_report_response"],
    [() => jsonResponse({ ok: true, data: { success: false } }), "invalid_report_response"],
    [() => jsonResponse({ code: -702 }), "auth_required"],
    [() => new Response("<html>login</html>"), "invalid_report_response"],
    [() => { throw new Error("offline"); }, "network"],
  ]) {
    let runs = 0;
    const task = { taskId: "task-9", flowId: "web-page-collector", leaseToken: "lease-9" };
    const h = await createHarness({
      onFetch: call => call.url.endsWith("/report") ? respond() : jsonResponse({ ok: true, task }),
      flowReleaseClient: { async prepareFlowExecution() { return { allowed: true, mode: "remote" }; } },
      executors: { "web-page-collector": async () => { runs++; return {}; } },
    });
    await seed(h);
    assert.deepEqual(await h.poller.poll(), { ok: false, code: "report_failed", task: task.taskId });
    const status = await h.poller.getStatus();
    assert.equal(status.lastTask.status, "report_failed");
    assert.equal(status.lastError, error);
    assert.equal(status.state, error === "auth_required" ? "auth_required" : "backoff");
    assert.ok(status.nextPollAt > h.clock.now);
    assert.equal(runs, 1);
    assert.equal(h.reports().length, 1);
    assert.equal(h.reports()[0].body.status, "succeeded");
  }
});

test("oversized collector results are clamped to 256 KiB before report", async () => {
  const blob = "测".repeat(200_000);
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution() {
        return { allowed: true, mode: "remote", payload: { ok: true }, paramsCap: { maxChars: 10 } };
      },
    },
    executors: {
      "web-page-collector": async () => ({ blob }),
    },
    onFetch: (call) => {
      if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
      return jsonResponse({
        nextPollAfterMs: 60_000,
        task: { taskId: "fat", flowId: "web-page-collector", leaseToken: "lease-fat", params: { url: "https://example.com" } },
      });
    },
  });
  await seed(h);
  await h.poller.poll();
  const result = h.reports()[0].body.result;
  assert.equal(result.truncated, true);
  assert.ok(result.originalBytes > FLOW_TASK_DEFAULTS.maxResultBytes);
  const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  assert.ok(bytes <= FLOW_TASK_DEFAULTS.maxResultBytes);
});

test("unsupported flows are reported and not executed", async () => {
  let ran = false;
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution() {
        return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
      },
    },
    executors: {
      "web-page-collector": async () => {
        ran = true;
        return { ok: true };
      },
    },
    onFetch: (call) => {
      if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
      return jsonResponse({
        nextPollAfterMs: 60_000,
        task: { taskId: "other", flowId: "not-a-flow", leaseToken: "lease-other", params: {} },
      });
    },
  });
  await seed(h);
  await h.poller.poll();
  assert.equal(ran, false);
  assert.equal(h.reports()[0].body.status, "failed");
  assert.equal(h.reports()[0].body.errorCode, "unsupported_flow");
});

test("config changes stop a pending active timer, and the service worker wires the alarm", async () => {
  const h = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs: 15_000 }),
  });
  await seed(h);
  await h.poller.poll();
  assert.equal(h.armed().length, 1);
  await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...SAVED, taskPollingEnabled: false });
  const stopped = await h.poller.handleMessage({ type: "pl.flowTasks.configChanged" });
  assert.equal(stopped.state, "disabled");
  assert.equal(h.armed().length, 0);
  assert.equal(h.alarmLog.at(-1)?.op, "clear");
  const status = await h.poller.handleMessage({ type: "pl.flowTasks.status" });
  assert.equal(status.state, "disabled");
  const installed = installFlowTaskPoller({
    packagedDefaults: { enabled: false },
    storage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    alarms: { async create() {}, async clear() {} },
  });
  assert.equal(typeof installed.kick, "function");
  assert.equal(typeof installed.onAlarm, "function");
  assert.equal((await installed.readConfig()).taskPollingEnabled, false);

  const source = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
  assert.match(source, /installFlowTaskPoller\(\)/);
  assert.match(source, /FLOW_TASK_POLL_ALARM/);
  assert.equal(source.split("flowTasks.kick()").length - 1, 2);
  assert.match(source, /pl\.flowTasks\.status[\s\S]{0,280}isExtensionPanelSender\(_sender\)/);
  assert.match(source, /pl\.flowTasks\.pollNow/);
  assert.match(source, /pl\.flowTasks\.configChanged/);
  assert.match(source, /flowTasks\.onAlarm\(alarm\)/);
  assert.match(source, /flowTasks\.restoreAlarmOnWake\(\)/);
});

test("reportTask clamps oversized errorCode and errorMessage and uses null error fields on success", async () => {
  let step = 0;
  const h = await createHarness({
    onFetch: call => {
      if (call.url.endsWith("/api/pagelens/flows/tasks/poll")) {
        step += 1;
        return jsonResponse({
          nextPollAfterMs: 15_000,
          task: {
            taskId: `plt_err_${step}`,
            flowId: "web-page-collector",
            params: { url: "https://example.com" },
            leaseToken: `lease_${step}`,
          },
        });
      }
      return jsonResponse({ ok: true });
    },
    flowReleaseClient: {
      async prepareFlowExecution() {
        return { allowed: true, mode: "remote", paramsCap: {}, payload: {} };
      },
    },
    executors: {
      "web-page-collector": async () => {
        if (step === 1) {
          const err = new Error("错".repeat(1500));
          err.code = "E".repeat(200);
          throw err;
        }
        return { ok: true, data: "clean" };
      },
    },
  });
  await seed(h);
  await h.poller.poll();
  const failReport = h.reports()[0].body;
  assert.equal(failReport.status, "failed");
  assert.equal(failReport.errorCode.length, 120);
  assert.equal(failReport.errorMessage.length, 1000);

  await h.poller.pollNow();
  const okReport = h.reports()[1].body;
  assert.equal(okReport.status, "succeeded");
  assert.equal(okReport.errorCode, null);
  assert.equal(okReport.errorMessage, null);
});

async function createSignedCollectorRelease() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    privateKey.export({ type: "pkcs8", format: "der" }),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const payload = {
    flowId: "web-page-collector",
    implVersion: "1.0.0",
    selectors: { title: "h1" },
  };
  const hashed = await hashPayload(payload);
  const envelope = {
    flowId: "web-page-collector",
    version: "1.0.0",
    channel: "prod",
    schemaVersion: 1,
    contentSha256: hashed.sha256,
    sizeBytes: hashed.sizeBytes,
    shellMinVersion: "0.12.0",
    shellMaxVersion: "0.13.0",
    notAfter: new Date(Date.now() + 86_400_000).toISOString(),
    signingKeyId: "alpha-key",
    serial: 1,
    rollbackEpoch: 0,
  };
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(buildReleaseSignatureMessage(envelope))),
  );
  envelope.signature = encodeBase64(signature);
  return { spki, envelope, payload, hashed };
}

test("default flowReleaseClient wiring enforces /api/identity before executing polled tasks", async () => {
  const release = await createSignedCollectorRelease();
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const calls = [];
  const runs = [];
  let identityMode = "missing";
  let taskSeq = 0;

  const poller = createFlowTaskPoller({
    storage: local,
    sessionStorage: session,
    packagedDefaults: {
      ...PACKAGED,
      trustedPublicKeys: { "alpha-key": release.spki },
    },
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url: target, init, body });
      if (target === `${GATEWAY}/api/identity`) {
        assert.equal(init.method, "GET");
        assert.equal(init.credentials, "include");
        assert.equal(init.cache, "no-store");
        assert.equal(init.redirect, "error");
        if (identityMode === "missing") return new Response("not found", { status: 404 });
        if (identityMode === "html") {
          return new Response("<!doctype html><html><body>SSO Login</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return jsonResponse({ tenantId: "acme", userId: "9001", identify: "1", clientType: "0" });
      }
      if (target === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
        taskSeq += 1;
        return jsonResponse({
          nextPollAfterMs: 60_000,
          task: {
            taskId: `task-id-${taskSeq}`,
            flowId: "web-page-collector",
            leaseToken: `lease-id-${taskSeq}`,
            params: { url: "https://example.com/item" },
          },
        });
      }
      if (target === `${GATEWAY}/api/pagelens/flows/resolve`) {
        return jsonResponse({
          ok: true,
          serverTime: new Date().toISOString(),
          flows: [{
            flow_id: "web-page-collector",
            decision: "allow",
            unchanged: false,
            release: release.envelope,
            params_cap: { maxChars: 200 },
            offline_policy: "fail_closed",
            ttl_sec: 0,
          }],
        });
      }
      if (target === `${GATEWAY}/api/pagelens/flows/payload`) {
        return jsonResponse({
          ok: true,
          serverTime: new Date().toISOString(),
          payload: release.payload,
          release: release.envelope,
        });
      }
      if (target.endsWith("/report")) return jsonResponse({ ok: true });
      throw new Error(`unexpected fetch url: ${target}`);
    },
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    setTimer: () => 1,
    clearTimer: () => {},
    alarms: { async create() {}, async clear() {} },
    runtime: {
      id: "ext-test",
      getManifest: () => ({ version: "0.12.2" }),
      getURL: path => `https://extension.invalid/${path}`,
    },
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
      platform: "MacIntel",
    },
    executors: {
      "web-page-collector": async (params, opts) => {
        runs.push({ params, opts });
        return { title: "Verified Page", finalUrl: params.url };
      },
    },
  });

  await local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...SAVED });

  const identityCalls = () => calls.filter(call => call.url === `${GATEWAY}/api/identity`);
  const resolveCalls = () => calls.filter(call => call.url === `${GATEWAY}/api/pagelens/flows/resolve`);
  const payloadCalls = () => calls.filter(call => call.url === `${GATEWAY}/api/pagelens/flows/payload`);
  const reports = () => calls.filter(call => call.url.includes("/tasks/") && call.url.endsWith("/report"));

  await poller.poll();
  assert.equal(runs.length, 0);
  assert.equal(identityCalls().length, 1);
  assert.equal(resolveCalls().length, 0);
  assert.equal(payloadCalls().length, 0);
  assert.equal(reports().length, 1);
  assert.equal(reports()[0].body.status, "failed");
  assert.equal(reports()[0].body.errorCode, "identity_unavailable");

  identityMode = "html";
  await poller.pollNow();
  assert.equal(runs.length, 0);
  assert.equal(identityCalls().length, 2);
  assert.equal(resolveCalls().length, 0);
  assert.equal(payloadCalls().length, 0);
  assert.equal(reports().length, 2);
  assert.equal(reports()[1].body.status, "failed");
  assert.equal(reports()[1].body.errorCode, "identity_unavailable");

  assert.ok(calls.every(call => !call.init.headers["x-industry-code"]));
  await local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...SAVED, industryCode: "88" });
  const scopedStart = calls.length;
  identityMode = "valid";
  await poller.pollNow();
  for (const {url, init} of calls.slice(scopedStart)) {
    assert.equal(init.headers["x-industry-code"], "88", url);
  }
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].params, { url: "https://example.com/item" });
  assert.deepEqual(runs[0].opts, {
    headless: true,
    paramsCap: { maxChars: 200 },
    remotePayload: release.payload,
  });
  assert.equal(resolveCalls().length, 1);
  assert.equal(payloadCalls().length, 1);
  assert.equal(identityCalls().length, 5);
  assert.equal(reports().length, 3);
  assert.equal(reports()[2].body.status, "succeeded");
  assert.deepEqual(reports()[2].body.result, { title: "Verified Page", finalUrl: "https://example.com/item" });
  assert.equal(reports()[2].body.errorCode, null);
  assert.equal(reports()[2].body.errorMessage, null);
  assert.equal((await poller.getStatus()).lastTask.status, "succeeded");
});

test("relay mode isolates Follower verify_fail telemetry and never calls browser fetchImpl", async () => {
  const release = await createSignedCollectorRelease();
  const tamperedSignature = encodeBase64(
    Uint8Array.from(Buffer.from(release.envelope.signature, "base64"), (byte, idx) => (idx === 0 ? byte ^ 0xff : byte)),
  );
  const tamperedEnvelope = {
    ...release.envelope,
    signature: tamperedSignature,
  };

  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const browserCalls = [];
  const relayOps = [];
  const runs = [];
  let activeEnvelope = tamperedEnvelope;

  const leaderScope = { tenantId: "leader-company", userId: "1001", identify: "1", edition: "0" };

  const relayClient = {
    isActiveAndConnected: () => true,
    isAggregating: () => true,
    async fetchUpstreamOperation(operation, body) {
      relayOps.push({ operation, body });
      if (operation === "resolve") {
        return {
          status: 200,
          verifiedScope: leaderScope,
          body: {
            ok: true,
            serverTime: new Date().toISOString(),
            flows: [{
              flow_id: "web-page-collector",
              decision: "allow",
              unchanged: false,
              release: activeEnvelope,
              params_cap: { maxChars: 200 },
              offline_policy: "fail_closed",
              ttl_sec: 0,
            }],
          },
        };
      }
      if (operation === "payload") {
        return {
          status: 200,
          verifiedScope: leaderScope,
          body: {
            ok: true,
            serverTime: new Date().toISOString(),
            payload: release.payload,
            release: activeEnvelope,
          },
        };
      }
      throw new Error(`unexpected relay upstream operation: ${operation}`);
    },
  };

  const poller = createFlowTaskPoller({
    storage: local,
    sessionStorage: session,
    packagedDefaults: {
      ...PACKAGED,
      trustedPublicKeys: { "alpha-key": release.spki },
    },
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      const body = init.body ? JSON.parse(init.body) : null;
      browserCalls.push({ url: target, init, body });
      if (target === `${GATEWAY}/api/identity`) {
        return jsonResponse({ tenantId: "other-company", userId: "7777", identify: "1", clientType: "0" });
      }
      if (target === `${GATEWAY}/api/pagelens/flows/report`) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    },
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    setTimer: () => 1,
    clearTimer: () => {},
    alarms: { async create() {}, async clear() {} },
    runtime: {
      id: "ext-test",
      getManifest: () => ({ version: "0.12.2" }),
      getURL: path => `https://extension.invalid/${path}`,
    },
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
      platform: "MacIntel",
    },
    executors: {
      "web-page-collector": async (params, opts) => {
        runs.push({ params, opts });
        return { title: "Relay Verified Page", finalUrl: params.url };
      },
    },
  });
  poller.attachRelayClient(relayClient);
  await local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...SAVED });

  // 1. Tampered Ed25519 signature via Relay: fails verification, skips executor, zero browser fetch calls
  const failed = await poller.executeDispatchedTask(
    {
      taskId: "relay-task-tampered",
      flowId: "web-page-collector",
      capabilityKind: "flow",
      leaseToken: "relay-lease-1",
      params: { url: "https://example.com/tampered" },
    },
    {
      relayScope: leaderScope,
      relayBaseUrl: GATEWAY,
    },
  );
  assert.equal(failed.status, "failed");
  assert.match(failed.errorCode, /signature|verify/i);
  assert.equal(failed.errorCode, "bad_signature");
  assert.equal(runs.length, 0);
  assert.deepEqual(relayOps.map(op => op.operation), ["resolve", "payload"]);
  assert.equal(browserCalls.filter(call => call.url.endsWith("/api/pagelens/flows/report")).length, 0);
  assert.equal(browserCalls.filter(call => call.url.endsWith("/api/identity")).length, 0);
  assert.equal(browserCalls.length, 0);
  assert.equal((await poller.getStatus()).lastTask.status, "failed");

  // 2. Valid Ed25519 signature via Relay: succeeds and still makes zero browser fetch calls
  activeEnvelope = release.envelope;
  const succeeded = await poller.executeDispatchedTask(
    {
      taskId: "relay-task-valid",
      flowId: "web-page-collector",
      capabilityKind: "flow",
      leaseToken: "relay-lease-2",
      params: { url: "https://example.com/valid" },
    },
    {
      relayScope: leaderScope,
      relayBaseUrl: GATEWAY,
    },
  );
  assert.equal(succeeded.status, "succeeded");
  assert.equal(succeeded.errorCode, null);
  assert.equal(succeeded.errorMessage, null);
  assert.deepEqual(succeeded.result, { title: "Relay Verified Page", finalUrl: "https://example.com/valid" });
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].params, { url: "https://example.com/valid" });
  assert.deepEqual(runs[0].opts, {
    headless: true,
    paramsCap: { maxChars: 200 },
    remotePayload: release.payload,
  });
  assert.deepEqual(relayOps.map(op => op.operation), ["resolve", "payload", "resolve", "payload"]);
  assert.equal(browserCalls.length, 0);
  assert.equal((await poller.getStatus()).lastTask.status, "succeeded");
});

test("relay waiting/revoked preserves direct short polling, leader_proxy/relay_token takes over, and fallback resumes cleanly", async () => {
  let nextPollAfterMs = 15_000;
  const h = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs }),
  });
  await seed(h);

  const relayState = { connected: true, aggregating: false };
  const relayClient = {
    isActiveAndConnected: () => relayState.connected,
    isAggregating: () => relayState.aggregating,
  };
  h.poller.attachRelayClient(relayClient);

  const clearCount = () => h.alarmLog.filter(item => item.op === "clear").length;

  // Start direct polling while Relay is connected in waiting (aggregating=false)
  await h.poller.poll();
  assert.equal(h.polls().length, 1);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 15_000);
  const initialTimerId = h.armed()[0].id;
  assert.equal(h.lastAlarm()?.name, FLOW_TASK_POLL_ALARM);
  assert.equal(h.lastAlarm()?.info?.delayInMinutes, 1);
  assert.equal(clearCount(), 0);

  // waiting state notifications (both explicit aggregating:false and omitted aggregating) preserve direct timer and alarm
  const waitingStatus = await h.poller.onRelayStateChanged({ connected: true, aggregating: false, mode: "waiting" });
  assert.equal(waitingStatus.state, "idle");
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].id, initialTimerId);
  assert.equal(clearCount(), 0);
  assert.equal(h.polls().length, 1);

  const implicitWaitingStatus = await h.poller.onRelayStateChanged({ connected: true });
  assert.equal(implicitWaitingStatus.state, "idle");
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].id, initialTimerId);
  assert.equal(clearCount(), 0);
  assert.equal(h.polls().length, 1);

  // Direct polling still runs on pollNow() and onAlarm() while in waiting
  assert.deepEqual(await h.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }), { skipped: true, reason: "active_timer" });
  nextPollAfterMs = 120_000;
  await h.poller.pollNow();
  assert.equal(h.polls().length, 2);
  assert.equal(h.armed().length, 0);
  assert.equal(h.lastAlarm()?.info?.delayInMinutes, 2);

  nextPollAfterMs = 15_000;
  await h.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM });
  assert.equal(h.polls().length, 3);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 15_000);
  assert.equal(clearCount(), 0);

  // Transition to leader_proxy (aggregating=true): clears timer and alarm, suppresses poll()/onAlarm()
  relayState.connected = true;
  relayState.aggregating = true;
  const proxyStatus = await h.poller.onRelayStateChanged({ connected: true, aggregating: true, mode: "leader_proxy" });
  assert.equal(proxyStatus.state, "relay_connected");
  assert.equal(proxyStatus.nextPollAt, 0);
  assert.equal((await h.poller.getStatus()).state, "relay_connected");
  assert.equal(h.armed().length, 0);
  assert.equal(clearCount(), 1);
  assert.equal(h.alarmLog.at(-1)?.op, "clear");
  assert.equal(h.alarmLog.at(-1)?.name, FLOW_TASK_POLL_ALARM);

  assert.deepEqual(await h.poller.poll(), { ok: true, mode: "relay", skipped: true });
  assert.deepEqual(await h.poller.pollNow(), { ok: true, mode: "relay", skipped: true });
  assert.deepEqual(await h.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }), { skipped: true, reason: "relay_connected" });
  assert.equal(h.polls().length, 3);

  // Transition back to waiting (aggregating=false): smoothly resumes direct polling without duplicating timer
  relayState.connected = false;
  relayState.aggregating = false;
  await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "waiting" });
  assert.equal(h.polls().length, 4);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 15_000);
  assert.equal((await h.poller.getStatus()).state, "idle");
  const resumedWaitingTimerId = h.armed()[0].id;

  await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "waiting" });
  assert.equal(h.polls().length, 4);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].id, resumedWaitingTimerId);

  // Transition to relay_token (aggregating=true), then to revoked (aggregating=false)
  relayState.connected = true;
  relayState.aggregating = true;
  const clearsBeforeTokenTakeover = clearCount();
  const tokenStatus = await h.poller.onRelayStateChanged({ connected: true, aggregating: true, mode: "relay_token" });
  assert.equal(tokenStatus.state, "relay_connected");
  assert.equal(tokenStatus.nextPollAt, 0);
  assert.equal(h.armed().length, 0);
  assert.equal(clearCount(), clearsBeforeTokenTakeover + 1);
  assert.deepEqual(await h.poller.poll(), { ok: true, mode: "relay", skipped: true });
  assert.deepEqual(await h.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }), { skipped: true, reason: "relay_connected" });
  assert.equal(h.polls().length, 4);

  relayState.connected = true;
  relayState.aggregating = false;
  await h.poller.onRelayStateChanged({ connected: true, aggregating: false, mode: "revoked" });
  assert.equal(h.polls().length, 5);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 15_000);
  assert.equal((await h.poller.getStatus()).state, "idle");
  const resumedRevokedTimerId = h.armed()[0].id;

  // Repeated revoked transition preserves already-armed timer without clearing alarm or duplicating poll
  const clearsBeforeRepeatRevoked = clearCount();
  await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "revoked" });
  assert.equal(h.polls().length, 5);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].id, resumedRevokedTimerId);
  assert.equal(clearCount(), clearsBeforeRepeatRevoked);

  // Fallback while busy === true (dispatched task running when revoked arrives) resumes direct polling after task finishes
  relayState.connected = true;
  relayState.aggregating = true;
  await h.poller.onRelayStateChanged({ connected: true, aggregating: true, mode: "relay_token" });
  assert.equal(h.armed().length, 0);

  let finishBridgeTask;
  const busyPoller = await createHarness({
    onFetch: () => jsonResponse({ nextPollAfterMs: 15_000 }),
    bridgeExecutor: {
      async execute() {
        await new Promise((resolve) => { finishBridgeTask = resolve; });
        return { ok: true, result: { done: true } };
      },
    },
  });
  await seed(busyPoller);
  const busyRelayState = { connected: true, aggregating: true };
  busyPoller.poller.attachRelayClient({
    isActiveAndConnected: () => busyRelayState.connected,
    isAggregating: () => busyRelayState.aggregating,
  });
  await busyPoller.poller.onRelayStateChanged({ connected: true, aggregating: true, mode: "relay_token" });

  // Also check defense-in-depth: reportViaRelay without fetchUpstreamOperation fails closed without touching browser fetch
  const failClosed = await busyPoller.poller.executeDispatchedTask({
    taskId: "plt_no_upstream",
    flowId: "web-page-collector",
    leaseToken: "lease_no_upstream",
    capabilityKind: "flow",
    params: {},
  }, { reportViaRelay: true });
  // Because createHarness injected flowReleaseClient stub, test with real poller without flowReleaseClient below
  assert.equal(failClosed.status, "failed");

  const runningTask = busyPoller.poller.executeDispatchedTask({
    taskId: "plt_busy_revoke",
    flowId: "extract_page",
    leaseToken: "lease_busy",
    capabilityKind: "bridge",
    params: {},
  }, { reportViaRelay: true });
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Relay revokes while bridge task is still executing (busy === true)
  busyRelayState.aggregating = false;
  await busyPoller.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "revoked" });
  assert.equal(busyPoller.polls().length, 0, "must not poll concurrently while busy");

  // Once dispatched task completes, direct polling MUST resume automatically
  finishBridgeTask();
  await runningTask;
  for (let i = 0; i < 10 && busyPoller.polls().length < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(busyPoller.polls().length, 1, "direct polling must resume automatically after busy dispatched task ends");
  assert.equal(busyPoller.armed().length, 1);

  // Defense-in-depth without injected flowReleaseClient: reportViaRelay with missing fetchUpstreamOperation fails closed
  const noCookieCalls = [];
  const isolatedPoller = createFlowTaskPoller({
    storage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: async (url) => {
      noCookieCalls.push(String(url));
      return jsonResponse({ ok: true });
    },
    alarms: { async create() {}, async clear() {} },
    setTimer: () => 1,
    clearTimer: () => {},
    runtime: { id: "ext-test", getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
  });
  const missingRelayResult = await isolatedPoller.executeDispatchedTask({
    taskId: "plt_missing_relay",
    flowId: "web-page-collector",
    leaseToken: "lease_missing",
    capabilityKind: "flow",
    params: {},
  }, { reportViaRelay: true });
  assert.equal(missingRelayResult.status, "failed");
  assert.equal(missingRelayResult.errorCode, "relay_not_connected");
  assert.deepEqual(noCookieCalls, []);
});

test("XHS direct and relay dispatch share a verified, capped, read-only background collector", async t => {
  const flowId = "xhs-lead-discovery";
  const task = {
    taskId: "xhs-1", flowId, leaseToken: "lease-xhs",
    params: {
      keywords: ["AI 工具"], maxNotes: 8, minComments: 0, maxScrollRounds: 0,
      tabId: 55, url: "https://example.invalid", useModel: true, autoUploadCrm: true,
      request: { autoUploadCrm: true, tabId: 55 },
    },
  };
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    clock += ms;
    queueMicrotask(fn);
  });
  const created = [];
  const removed = [];
  const reports = [];
  let authorized = true;
  let loginRequired = false;
  let redirected = false;
  const notes = ["note001", "note002"].map(noteId => ({
    noteId, url: `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=private`,
    title: "AI 工具 private-title", authorName: "private-author", authorId: "author001",
    likes: 1000, comments: 10, commentsKnown: true,
  }));
  globalThis.chrome = {
    permissions: {
      async contains({ origins }) {
        assert.deepEqual(origins, ["https://www.xiaohongshu.com/*"]);
        return authorized;
      },
      async request() { assert.fail("background tasks must not prompt for permission"); },
    },
    tabs: {
      async create(options) {
        assert.equal(options.active, false);
        assert.equal(new URL(options.url).origin, "https://www.xiaohongshu.com");
        assert.equal(new URL(options.url).searchParams.get("keyword"), "AI 工具");
        const tab = { ...options, id: 71 + created.length, status: "complete" };
        created.push(tab);
        return tab;
      },
      async get(id) { return created.find(tab => tab.id === id); },
      async remove(id) { removed.push(id); },
    },
    scripting: {
      async executeScript({ target, args: [arg] }) {
        assert.equal(target.tabId, created.at(-1).id);
        if (redirected) {
          assert.notEqual(created.at(-1).url, "https://example.invalid");
          created.at(-1).url = "https://example.invalid";
        }
        if (loginRequired) return [{ result: { riskSignal: { kind: "login", code: "XHS_LOGIN_REQUIRED" } } }];
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes, loggedIn: true } }];
        return [{ result: {
          modalOpen: arg.action !== "close-note",
          note: notes.find(note => note.noteId === arg.expectedNoteId),
          comments: [{ nickname: "private-user", userId: "user12345", text: "求教程 private-comment" }],
        } }];
      },
    },
    storage: { local: {
      async get() { return {}; },
      async set(values) { reports.push(values["pagelens.xhs.lastReport.v1"]); },
    } },
  };
  let release = { allowed: true, mode: "remote", payload: { limits: { maxNotes: 2 } }, paramsCap: { maxNotes: 1 } };
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution(id, options) {
        assert.equal(id, flowId);
        assert.deepEqual(options, { requireWrite: false });
        return release;
      },
    },
    onFetch: call => jsonResponse(call.url.endsWith("/report") ? { ok: true } : { task }),
  });
  await seed(h);
  await h.poller.poll();
  const meta = await h.poller.getDeviceMetadata();
  assert.ok(meta.supportedFlows.includes(flowId));
  for (const payload of [meta, h.polls()[0].body]) {
    assert.ok(payload.capabilities.some(cap => cap.kind === "flow" && cap.id === flowId && cap.sideEffect === "read"));
  }
  const direct = h.reports()[0].body;
  assert.equal(direct.status, "succeeded", direct.errorMessage);
  assert.equal(direct.result.scannedNotes, 2);
  assert.equal(direct.result.detailedNotes, 1);
  assert.equal(direct.result.leadsCount, 2);
  assert.equal(direct.result.autoUploadCrm, false);
  assert.doesNotMatch(JSON.stringify(direct.result), /private|xsec_token|user12345/);
  assert.equal(reports[0].leads.length, 2);
  assert.equal(reports[0].crmUpload, undefined);
  assert.equal(reports[0].aiAnalysis, undefined);
  release = { allowed: true, mode: "remote", payload: { limits: { maxNotes: 1 } }, paramsCap: { maxNotes: 2 } };
  const relay = await h.poller.executeDispatchedTask(task);
  assert.equal(relay.status, "succeeded", relay.errorMessage);
  assert.equal(relay.result.detailedNotes, 1);
  assert.equal(h.reports().length, 1, "relay reports do not go through the direct route");
  loginRequired = true;
  const login = await h.poller.executeDispatchedTask(task);
  assert.equal(login.status, "failed");
  assert.equal(login.errorCode, "XHS_LOGIN_REQUIRED");
  loginRequired = false;
  redirected = true;
  assert.equal((await h.poller.executeDispatchedTask(task)).errorCode, "xhs_tab_changed");
  authorized = false;
  assert.equal((await h.poller.executeDispatchedTask(task)).errorCode, "missing_permission");
  release = { allowed: false, mode: "remote", decision: "verify_fail" };
  assert.equal((await h.poller.executeDispatchedTask(task)).errorCode, "verify_fail");
  assert.equal(created.length, 4);
  assert.deepEqual(removed, [71, 72, 73], "leave the redirected tab alone");
});
