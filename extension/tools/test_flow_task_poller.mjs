import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as flushTasks } from "node:timers/promises";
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
  loadXhsNoteLedger,
  recordXhsNotesToLedger,
  resolveXhsDedupScope,
} from "../flows/xiaohongshu/note-ledger.js";
import {
  computeJitteredDelay,
  detectBrowserProfileHint,
  detectBrowserVendor,
  FLOW_RELEASE_MESSAGES,
  FLOW_TASK_DEFAULTS,
  FLOW_TASK_POLL_ALARM,
  FLOW_TASK_ROUTES,
  FLOW_TASK_STORAGE_KEYS,
  PENDING_REPLACED_DEVICE_ID_KEY,
} from "../lib/flow-release/task-contract.js";
import {
  getOrCreateProfileMarker,
  PROFILE_MARKER_STORAGE_KEY,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_STATUS_STORAGE_KEY,
  rotateProfileMarker,
} from "../lib/relay/identity.js";
import { createCrossBorderRelay } from "../integrations/cross-border/relay.js";
import { createBridgeExecutor } from "../lib/relay/bridge-executor.js";
import { inject, injectFrames } from "../lib/chrome.js";

const GATEWAY = "https://gateway.example";
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
  const messages = [];
  const timers = [];
  const sleepLog = [];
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
    ...(Object.hasOwn(overrides, "permissions") ? { permissions: overrides.permissions } : {}),
    ...(Object.hasOwn(overrides, "flowRelease") ? { flowRelease: overrides.flowRelease } : {}),
    ...(Object.hasOwn(overrides, "taskHeartbeatMs") ? { taskHeartbeatMs: overrides.taskHeartbeatMs } : {}),
    packagedDefaults: Object.hasOwn(overrides, "packagedDefaults") ? overrides.packagedDefaults : PACKAGED,
    fetchImpl: async (url, init) => {
      const call = { url: String(url), init, body: init?.body ? JSON.parse(init.body) : null };
      calls.push(call);
      if (overrides.onFetch) return overrides.onFetch(call, calls);
      return jsonResponse({ nextPollAfterMs: 60_000 });
    },
    now: () => clock.now,
    random: overrides.random ?? (() => 0.5),
    sleep: overrides.sleep ?? (async (ms) => { sleepLog.push(ms); }),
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
        if (overrides.onAlarmCreate) await overrides.onAlarmCreate(name, info);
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
      sendMessage: (message) => { messages.push(message); },
    },
    navigator,
    flowReleaseClient: Object.hasOwn(overrides, "flowReleaseClient") ? overrides.flowReleaseClient : {
      async prepareFlowExecution() {
        throw new Error("prepareFlowExecution should not run");
      },
    },
    executors: overrides.executors,
    bridgeExecutor: overrides.bridgeExecutor,
    crossBorder: overrides.crossBorder,
  });
  return {
    local,
    session,
    calls,
    messages,
    timers,
    sleepLog,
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

function assertAbortableOptions({ signal, ...options }, expected) {
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
  assert.deepEqual(options, expected);
}

async function assertRevoked(h, status, deviceId = SAVED.deviceId, scope = "device") {
  assert.equal(status.state, "revoked");
  assert.equal(status.deviceId, "");
  assert.equal(status.nextPollAt, 0);
  assert.equal(status.revokedState.revoked, true);
  assert.equal(status.revokedState.revokedDeviceId, deviceId);
  assert.equal(status.revokedState.scope, scope);
  assert.equal(status.revokedState.gatewayBase, GATEWAY);
  assert.ok(status.lastError);
  assert.deepEqual(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), status.revokedState);
  const storedStatus = await h.local.get(FLOW_TASK_STORAGE_KEYS.status);
  assert.equal(storedStatus.state, "revoked");
  assert.equal(storedStatus.deviceId, "");
  assert.deepEqual(storedStatus.revokedState, status.revokedState);
  assert.equal((await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config))?.deviceId, undefined);
  assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_ID_KEY), undefined);
  assert.equal(await h.session.get(FLOW_TASK_STORAGE_KEYS.instanceId), undefined);
  assert.equal(h.alarms.has(FLOW_TASK_POLL_ALARM), false);
  assert.equal(h.armed().length, 0);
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
  assert.equal(h.lastAlarm().info.delayInMinutes, 0.5);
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
  assert.equal(active.lastAlarm().info.delayInMinutes, 0.5);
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
    ["idle", -90_000, 0.5],
    ["polling", 15_000, 0.5],
    ["running", 0, 0.5],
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
  for (const { status, config, relay, relayConfig, packagedDefaults = PACKAGED } of [
    {},
    { status: { ...direct, deviceId: "pl-other-device" } },
    { status: { ...direct, state: "disabled" } },
    { status: { ...direct, state: "relay_connected" }, relayConfig: { enabled: true } },
    { status: direct, config: { taskPollingEnabled: false } },
    { status: direct, packagedDefaults: { enabled: false } },
    { status: direct, relay: true },
  ]) {
    const h = await createHarness({ packagedDefaults });
    await seed(h, config);
    if (status) await h.local.set(FLOW_TASK_STORAGE_KEYS.status, status);
    if (relayConfig) await h.local.set(RELAY_CONFIG_STORAGE_KEY, relayConfig);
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

test("429 honors Retry-After with a 60s floor, and 401/403 back off for thirty seconds", async () => {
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
    assert.equal(FLOW_TASK_DEFAULTS.authBackoffMs, 30_000, "auth/permission recovery never stalls for 5 minutes");
    assert.equal(auth.armed().length, 1, "30s auth backoff rides a short timer");
    assert.equal(auth.armed()[0].ms, FLOW_TASK_DEFAULTS.authBackoffMs);
    assert.equal(auth.lastAlarm().info.delayInMinutes, 0.5, "alarm safety net is floored at 0.5min");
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
  // Fast ladder capped at 30s: every step rides a short timer (alarm floored at 0.5min as a safety net),
  // well inside the server's 210s online window so a degraded browser is never judged offline.
  assert.deepEqual(h.timers.map(item => item.ms), [3_000, 8_000, 15_000, 30_000, 30_000, 30_000]);
  assert.deepEqual(h.alarmLog.filter(item => item.op === "create").map(item => item.info.delayInMinutes), [0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 30_000);
  assert.equal((await h.poller.getStatus()).state, "backoff");
  await h.poller.poll();
  assert.equal(h.armed().length, 0);
  assert.equal(h.lastAlarm().info.delayInMinutes, 1);
  await h.poller.poll();
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 3_000, "success resets the ladder back to the first 3s step");
  assert.equal(h.lastAlarm().info.delayInMinutes, 0.5);
  assert.match((await h.poller.getStatus()).lastError, /offline|http_5/);
});

test("Ed25519 denial and local mode never execute the flow", async () => {
  const runs = [];
  const denied = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution(flowId, options) {
        assert.equal(flowId, "web-page-collector");
        assertAbortableOptions(options, { requireWrite: false });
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
  const autoMarker = await h.local.get(PROFILE_MARKER_STORAGE_KEY);
  assert.match(autoMarker, UUID_V4_RE, "direct poll lazily creates a stable per-profile UUID marker");
  assert.equal(h.polls()[0].body.browserProfileHint, detectBrowserProfileHint(h.navigator, { profileMarker: autoMarker }));
  assert.deepEqual(h.polls()[0].body.supportedFlows, ["web-page-collector", "xhs-lead-discovery"]);
  assert.equal(h.polls()[0].body.busy, false);
  assert.equal(seen.prepare.flowId, "web-page-collector");
  assertAbortableOptions(seen.prepare.options, { requireWrite: false });
  assert.deepEqual(seen.params, { url: "https://example.com/item", extractMode: "text" });
  assertAbortableOptions(seen.opts, {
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

test("pollNow waits for an overlapping poll that returns 401 when waitForInFlight is set", async () => {
  let releasePoll;
  const gate = new Promise(resolve => { releasePoll = resolve; });
  let markEntered;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const h = await createHarness({
    onFetch: async (call) => {
      if (String(call.url).endsWith("/tasks/poll")) {
        markEntered();
        await gate;
        return jsonResponse({ code: -702 }, 401);
      }
      return jsonResponse({ nextPollAfterMs: 60_000 });
    },
  });
  await seed(h);
  const background = h.poller.pollNow();
  await entered;
  assert.deepEqual(await h.poller.pollNow(), { ok: true, busy: true, skipped: true });
  assert.deepEqual(await h.poller.pollNow({ waitForInFlight: false }), { ok: true, busy: true, skipped: true });
  assert.deepEqual(
    await h.poller.handleMessage({ type: "pl.flowTasks.pollNow" }),
    { ok: true, busy: true, skipped: true },
  );
  let waitingDone = false;
  let messageDone = false;
  const waiting = h.poller.pollNow({ waitForInFlight: true }).then(result => {
    waitingDone = true;
    return result;
  });
  const messaged = h.poller.handleMessage({ type: "pl.flowTasks.pollNow", waitForInFlight: true }).then(result => {
    messageDone = true;
    return result;
  });
  await flushTasks();
  assert.equal(waitingDone, false);
  assert.equal(messageDone, false);
  releasePoll();
  const waited = await waiting;
  const viaMessage = await messaged;
  assert.equal(waitingDone, true);
  assert.equal(messageDone, true);
  assert.deepEqual(waited, { ok: false, code: "auth_required" });
  assert.deepEqual(viaMessage, { ok: false, code: "auth_required" });
  assert.equal(waited.skipped, undefined);
  assert.equal(viaMessage.busy, undefined);
  assert.deepEqual(await background, { ok: false, code: "auth_required" });
  const status = await h.poller.getStatus();
  assert.equal(status.state, "auth_required");
  assert.equal(status.lastError, "auth_required");
  assert.equal(h.polls().length, 1);
});

test("pollNow waitForInFlight joins a simultaneous onConfigChanged poll and returns its 401", async () => {
  let releasePoll;
  const gate = new Promise(resolve => { releasePoll = resolve; });
  let markEntered;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const h = await createHarness({
    onFetch: async (call) => {
      if (String(call.url).endsWith("/tasks/poll")) {
        markEntered();
        await gate;
        return jsonResponse({ code: -702 }, 401);
      }
      return jsonResponse({ nextPollAfterMs: 60_000 });
    },
  });
  await seed(h);
  let waitingSettled = false;
  const configChanged = h.poller.onConfigChanged();
  const waiting = h.poller.pollNow({ waitForInFlight: true }).then(result => {
    waitingSettled = true;
    return result;
  });
  await entered;
  await flushTasks();
  assert.equal(waitingSettled, false);
  releasePoll();
  const waited = await waiting;
  await configChanged;
  assert.equal(waitingSettled, true);
  assert.deepEqual(waited, { ok: false, code: "auth_required" });
  assert.equal(waited.busy, undefined);
  assert.equal(waited.skipped, undefined);
  assert.notEqual(waited.ok, true);
  assert.equal(h.polls().length, 1);
  const status = await h.poller.getStatus();
  assert.equal(status.state, "auth_required");
  assert.equal(status.lastError, "auth_required");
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
    assert.equal(h.reports().length, error === "network" ? 3 : 1);
    assert.deepEqual(h.sleepLog, error === "network" ? [2_000, 5_000] : []);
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
  assert.match(source, /const crossBorder = createCrossBorderRelay\(\{ api: regularSellerApi,/);
  assert.match(source, /installFlowTaskPoller\(\{\s*crossBorder,\s*\}\)/);
  assert.match(source, /FLOW_TASK_POLL_ALARM/);
  assert.equal(source.split("flowTasks.kick()").length - 1, 2);
  assert.match(source, /pl\.flowTasks\.status[\s\S]{0,280}isExtensionPanelSender\(_sender\)/);
  assert.match(source, /pl\.flowTasks\.pollNow/);
  assert.match(source, /pl\.flowTasks\.configChanged/);
  assert.match(source, /flowTasks\.onAlarm\(alarm\)/);
  assert.match(source, /flowTasks\.restoreAlarmOnWake\(\)/);
  assert.equal(FLOW_RELEASE_MESSAGES.REMOVE_DEVICE, "pl.flowTasks.removeDevice");
  assert.equal(FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE, "pl.flowTasks.reconnectDevice");
  assert.match(source, /if \(msg\?\.type === FLOW_RELEASE_MESSAGES\.REMOVE_DEVICE \|\| msg\?\.type === FLOW_RELEASE_MESSAGES\.RECONNECT_DEVICE[\s\S]{0,320}isExtensionPanelSender\(_sender\)[\s\S]{0,80}coordinateFlowDeviceChange\(msg\)/);
  assert.match(source, /await flowTasks\.removeDevice\(msg\)[\s\S]{0,420}relayClient\.unregisterAndDisconnect/);
  assert.match(source, /flowTasks\.reconnectDevice\(msg, \{\s*beforePolling: \(\) => relayClient\.clearRevokedAndReconnect/);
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
  assert.equal(failReport.errorCode.length, 64);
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

test("gateway revocation stops polling, reporting and execution preparation before retries", async t => {
  const release = await createSignedCollectorRelease();
  const task = { taskId: "task-revoked", flowId: "web-page-collector", leaseToken: "lease-revoked" };
  const conflict = {
    deviceId: "pl-other-stale",
    deviceIdConflict: true,
    suggestedDeviceId: "pl-would-resurrect",
  };
  const responses = {
    "410 JSON": () => jsonResponse(conflict, 410),
    "410 empty": () => new Response(null, { status: 410 }),
    "410 non-JSON": () => new Response("<html>gone</html>", { status: 410 }),
    "200 device_revoked": () => jsonResponse({ ...conflict, error: "device_revoked" }),
    "200 DEVICE_REVOKED": () => jsonResponse({ ...conflict, code: "DEVICE_REVOKED" }),
    "200 nested DEVICE_REVOKED": () => jsonResponse({ ...conflict, data: { code: "DEVICE_REVOKED" } }),
  };
  const phases = {
    doPoll: "/tasks/poll",
    reportTask: "/report",
    "prepareFlowExecution resolve": "/resolve",
    "prepareFlowExecution payload": "/payload",
  };

  for (const [phase, endpoint] of Object.entries(phases)) {
    for (const [label, revoke] of Object.entries(responses)) {
      await t.test(`${phase}: ${label}`, async () => {
        let runs = 0;
        const h = await createHarness({
          flowReleaseClient: null,
          packagedDefaults: { ...PACKAGED, trustedPublicKeys: { "alpha-key": release.spki } },
          executors: { "web-page-collector": async () => { runs += 1; return { title: "Example" }; } },
          onFetch(call) {
            if (call.url.endsWith("/tasks/poll") && h.polls().length === 1) {
              return jsonResponse({ nextPollAfterMs: 15_000 });
            }
            if (call.url.endsWith(endpoint)) return revoke();
            if (call.url.endsWith("/tasks/poll")) return jsonResponse({ task });
            if (call.url.endsWith("/api/identity")) {
              return jsonResponse({ tenantId: "acme", userId: "9001", identify: "1", clientType: "0" });
            }
            if (call.url.endsWith("/resolve")) {
              return jsonResponse({ flows: [{ flow_id: task.flowId, decision: "allow", release: release.envelope }] });
            }
            if (call.url.endsWith("/payload")) return jsonResponse({ payload: release.payload, release: release.envelope });
            assert.fail(`unexpected request: ${call.url}`);
          },
        });
        await seed(h);
        await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, SAVED.deviceId);
        assert.deepEqual(await h.poller.poll(), { ok: true, task: null });
        assert.equal(h.armed().length, 1);
        assert.equal(h.alarms.has(FLOW_TASK_POLL_ALARM), true);
        assert.ok(await h.session.get(FLOW_TASK_STORAGE_KEYS.instanceId));

        const revoked = await h.poller.poll();
        await assertRevoked(h, revoked);
        assert.equal(h.calls.at(-1).url.endsWith(endpoint), true);
        assert.equal(h.polls().length, 2);
        assert.equal(h.polls()[1].init.signal.aborted, true);
        assert.equal(runs, phase === "reportTask" ? 1 : 0);
        assert.equal(h.reports().length, phase === "reportTask" ? 1 : 0);
        if (phase === "reportTask") assert.equal(h.reports()[0].body.status, "succeeded");
        const [broadcast] = h.messages;
        assert.equal(h.messages.length, 1);
        assert.equal(broadcast.type, FLOW_RELEASE_MESSAGES.DEVICE_REVOKED);
        assert.equal(broadcast.deviceRevoked, true);
        assert.equal(broadcast.deviceId, SAVED.deviceId);
        const reportedId = label === "410 empty" || label === "410 non-JSON" ? undefined : conflict.deviceId;
        assert.equal(broadcast.reportedDeviceId, reportedId);
        assert.deepEqual(broadcast.revokedState, revoked.revokedState);

        const requestCount = h.calls.length;
        const alarmCreatesAtRevoke = h.alarmLog.filter(entry => entry.op === "create").length;
        assert.equal(alarmCreatesAtRevoke, phase === "doPoll" ? 1 : 2);
        const restored = await createHarness({ storage: h.local, sessionStorage: h.session });
        for (const current of [h, restored]) {
          const terminal = await current.poller.restoreAlarmOnWake();
          await assertRevoked(current, terminal);
          assert.equal(terminal.revokedState.revokedAt, revoked.revokedState.revokedAt);
          assert.equal(terminal.lastError, revoked.lastError);
          assert.deepEqual(await current.poller.kick(), terminal);
          assert.deepEqual(await current.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }), terminal);
          assert.deepEqual(await current.poller.onConfigChanged(), terminal);
          assert.deepEqual(await current.poller.pollNow(), terminal);
          assert.deepEqual(await current.poller.onIdentityRebound({ deviceId: conflict.suggestedDeviceId }), terminal);
          assert.deepEqual(await current.poller.getStatus(), terminal);
        }
        assert.equal(h.calls.length, requestCount);
        assert.deepEqual(restored.calls, []);
        assert.equal(h.alarmLog.filter(entry => entry.op === "create").length, alarmCreatesAtRevoke);
        assert.equal(restored.alarmLog.filter(entry => entry.op === "create").length, 0);
      });
    }
  }
});

test("every worker entry promotes a persisted Relay-only terminal before using the direct device", async t => {
  const entries = [
    ["readConfig", poller => poller.readConfig(), { state: "revoked" }],
    ["restoreAlarmOnWake", poller => poller.restoreAlarmOnWake(), { state: "revoked", revoked: true }],
    ["kick", poller => poller.kick(), { state: "revoked", revoked: true }],
    ["poll", poller => poller.poll(), { state: "revoked", revoked: true }],
    ["pollNow", poller => poller.pollNow(), { revoked: true }],
    ["onAlarm", poller => poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }), { state: "revoked", revoked: true }],
    ["onConfigChanged", poller => poller.onConfigChanged(), {
      revoked: true,
      deviceId: SAVED.deviceId,
      revokedReason: "gateway_revoked",
      revokedScope: "device",
    }],
  ];
  for (const [name, enter, relayStatus] of entries) {
    await t.test(name, async () => {
      const h = await createHarness();
      await seed(h);
      await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, SAVED.deviceId);
      await h.session.set(FLOW_TASK_STORAGE_KEYS.instanceId, "previous-worker");
      await h.local.set(FLOW_TASK_STORAGE_KEYS.status, {
        state: "idle",
        deviceId: SAVED.deviceId,
        nextPollAt: h.clock.now + 15_000,
      });
      if (name !== "restoreAlarmOnWake") {
        h.alarms.set(FLOW_TASK_POLL_ALARM, { name: FLOW_TASK_POLL_ALARM });
      }
      await h.local.set(RELAY_STATUS_STORAGE_KEY, relayStatus);
      assert.equal(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);

      const status = await enter(h.poller);
      await assertRevoked(h, status, SAVED.deviceId, relayStatus.revokedScope || "relay");
      assert.equal(status.lastError, relayStatus.revokedReason || "relay_revoked");
      assert.deepEqual(h.calls, []);
      assert.deepEqual(h.alarmLog, [{ op: "clear", name: FLOW_TASK_POLL_ALARM }]);
    });
  }
});

test("a persisted terminal for the prior Relay device leaves the replacement running", async () => {
  const h = await createHarness();
  const replacement = "pl-reconnected-device";
  await seed(h, { deviceId: replacement, deviceGeneration: 1 });
  await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, replacement);
  await h.local.set(RELAY_STATUS_STORAGE_KEY, { revoked: true, deviceId: SAVED.deviceId });

  assert.deepEqual(await h.poller.poll(), { ok: true, task: null });
  assert.deepEqual(h.polls().map(call => call.body.deviceId), [replacement]);
  assert.equal(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_ID_KEY), replacement);
});

test("a mismatched legacy Relay terminal still blocks polling without an explicit reconnect", async () => {
  const h = await createHarness();
  await seed(h);
  await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, SAVED.deviceId);
  await h.local.set(RELAY_STATUS_STORAGE_KEY, { revoked: true, deviceId: "pl-earlier-device" });

  await assertRevoked(h, await h.poller.poll(), SAVED.deviceId, "relay");
  assert.deepEqual(h.calls, []);
  assert.equal(h.messages[0].reportedDeviceId, "pl-earlier-device");
});

test("a late direct 410 cannot revoke the newer saved generation before SW receives the reconnect command", { timeout: 3000 }, async () => {
  const request = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const h = await createHarness({
    onFetch(call) {
      request.resolve(call);
      return reply.promise;
    },
  });
  await seed(h, { deviceGeneration: 1 });
  await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, SAVED.deviceId);

  const poll = h.poller.poll();
  assert.equal((await request.promise).body.deviceId, SAVED.deviceId);
  await seed(h, { deviceGeneration: 2 });
  reply.resolve(jsonResponse({ deviceId: "pl-other-stale" }, 410));

  assert.deepEqual(await poll, { skipped: true, reason: "stale_device" });
  assert.equal(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_ID_KEY), SAVED.deviceId);
  assert.equal(h.messages.length, 0);
});

test("explicit reconnect replaces a revoked packaged device and ignores its late conflict response", { timeout: 3000 }, async t => {
  const packaged = { ...PACKAGED, deviceId: "pl-00000000-0000-4000-8000-000000000001" };
  const oldDeviceId = packaged.deviceId;
  const pendingPoll = Promise.withResolvers();
  const respondLate = Promise.withResolvers();
  const h = await createHarness({
    packagedDefaults: packaged,
    onFetch(call) {
      assert.ok(call.url.endsWith("/tasks/poll"), call.url);
      if (h.polls().length === 2) {
        pendingPoll.resolve(call);
        return respondLate.promise;
      }
      return jsonResponse({ nextPollAfterMs: 15_000 });
    },
  });
  await seed(h, { deviceId: oldDeviceId });
  await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, oldDeviceId);
  await h.poller.poll();
  const oldInstanceId = h.polls()[0].body.instanceId;
  assert.equal(h.polls()[0].body.deviceId, oldDeviceId);
  assert.ok(oldInstanceId);

  const oldPoll = h.poller.poll();
  const oldRequest = await pendingPoll.promise;
  assert.equal(oldRequest.body.deviceId, oldDeviceId);
  const revoked = await h.poller.onDeviceRevoked({ deviceId: oldDeviceId });
  await assertRevoked(h, revoked, oldDeviceId);
  assert.equal(oldRequest.init.signal.aborted, true);
  assert.deepEqual(await h.poller.reconnectDevice({ deviceId: oldDeviceId }), revoked);
  assert.equal(h.polls().length, 2);

  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  });
  const commands = [];
  globalThis.chrome = {
    runtime: {
      getURL: path => `https://extension.invalid/${path}`,
      getManifest: () => ({ version: "0.12.2" }),
      async sendMessage(message) {
        commands.push(message);
        if (message.type === FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE) {
          return { ok: true, value: await h.poller.handleMessage(message) };
        }
        return { ok: true };
      },
    },
    storage: { local: {
      async get(key) { return { [key]: await h.local.get(key) }; },
      async set(values) {
        for (const [key, value] of Object.entries(values)) await h.local.set(key, value);
      },
      remove: key => h.local.remove(key),
    } },
  };
  globalThis.fetch = async url => {
    assert.ok(String(url).endsWith("/flow-release-defaults.json"), String(url));
    return jsonResponse(packaged);
  };

  const sidepanel = await createSidepanelFlowRelease();
  assert.equal((await sidepanel.getStatus()).deviceId, "");
  await h.local.set(RELAY_STATUS_STORAGE_KEY, { state: "revoked", revoked: true });
  const collidingUUID = t.mock.method(crypto, "randomUUID", () => oldDeviceId.slice(3), { times: 1 });
  const reconnected = await sidepanel.reconnectDevice({ userGesture: true });
  assert.equal(collidingUUID.mock.callCount(), 1);
  assert.equal(reconnected.ok, true);
  assert.equal(reconnected.status.lockedByPackagedDefaults, true);
  assert.ok(reconnected.deviceId);
  assert.notEqual(reconnected.deviceId, oldDeviceId);
  assert.equal(reconnected.status.deviceId, reconnected.deviceId);
  assert.equal(reconnected.status.revokedState, null);
  assert.deepEqual(commands[0], { type: FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE, deviceId: reconnected.deviceId });

  respondLate.resolve(jsonResponse({ deviceIdConflict: true, suggestedDeviceId: "pl-late-conflict-id" }));
  assert.deepEqual(await oldPoll, { skipped: true, reason: "stale_device" });
  await flushTasks();
  assert.deepEqual(h.polls().map(call => call.body.deviceId), [oldDeviceId, oldDeviceId, reconnected.deviceId]);
  assert.equal(h.reports().length, 0);
  assert.equal(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(await h.local.get(RELAY_STATUS_STORAGE_KEY) ?? null, null);
  assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_ID_KEY), reconnected.deviceId);
  assert.equal((await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId, reconnected.deviceId);
  const newInstanceId = await h.session.get(FLOW_TASK_STORAGE_KEYS.instanceId);
  assert.ok(newInstanceId);
  assert.notEqual(newInstanceId, oldInstanceId);
  assert.equal(h.polls()[2].body.instanceId, newInstanceId);
  assert.equal((await h.poller.getStatus()).state, "idle");
  assert.equal(h.alarms.has(FLOW_TASK_POLL_ALARM), true);
  assert.equal(h.armed().length, 1);
});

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
  assertAbortableOptions(runs[0].opts, {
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
  assertAbortableOptions(runs[0].opts, {
    headless: true,
    paramsCap: { maxChars: 200 },
    remotePayload: release.payload,
  });
  assert.deepEqual(relayOps.map(op => op.operation), ["resolve", "payload", "resolve", "payload"]);
  assert.equal(browserCalls.length, 0);
  assert.equal((await poller.getStatus()).lastTask.status, "succeeded");
});

test("relay waiting preserves direct short polling and resumes it after leader_proxy or relay_token", async () => {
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
  assert.equal(h.lastAlarm()?.info?.delayInMinutes, 0.5);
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

  // Relay Token takes over in the same way as leader_proxy.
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

  relayState.connected = false;
  relayState.aggregating = false;
  await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "waiting" });
  assert.equal(h.polls().length, 5);
  assert.equal(h.armed().length, 1);
  assert.equal(h.armed()[0].ms, 15_000);
  assert.equal((await h.poller.getStatus()).state, "idle");
});

test("idle relay revocation clears the active timer, alarm and device identity", async () => {
  const h = await createHarness({ onFetch: () => jsonResponse({ nextPollAfterMs: 15_000 }) });
  await seed(h);
  await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, SAVED.deviceId);
  await h.poller.onRelayStateChanged({ connected: true, aggregating: false, mode: "waiting" });
  assert.equal(h.polls().length, 1);
  assert.equal(h.alarms.has(FLOW_TASK_POLL_ALARM), true);
  assert.ok(await h.session.get(FLOW_TASK_STORAGE_KEYS.instanceId));
  const [timer] = h.armed();
  assert.ok(timer);

  const revoked = await h.poller.onRelayStateChanged({ connected: true, aggregating: false, mode: "revoked" });
  await assertRevoked(h, revoked, SAVED.deviceId, "relay");
  timer.fn();
  assert.deepEqual(
    await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "revoked" }),
    revoked,
  );
  assert.deepEqual(
    await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode: "waiting" }),
    revoked,
  );
  await flushTasks();
  assert.equal(h.polls().length, 1);
  assert.equal(h.alarmLog.filter(entry => entry.op === "create").length, 1);
  assert.deepEqual(h.messages.map(message => message.type), [FLOW_RELEASE_MESSAGES.DEVICE_REVOKED]);
});

for (const mode of ["waiting", "revoked"]) {
  test(`relay ${mode} while a dispatched task is busy`, async () => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const h = await createHarness({
      onFetch: () => jsonResponse({ nextPollAfterMs: 15_000 }),
      bridgeExecutor: {
        async execute(_flowId, _params, { signal }) {
          started.resolve(signal);
          await finish.promise;
          return { ok: true, result: { done: true } };
        },
      },
    });
    await seed(h);
    await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, SAVED.deviceId);
    await h.poller.poll();

    let aggregating = true;
    h.poller.attachRelayClient({
      isActiveAndConnected: () => aggregating,
      isAggregating: () => aggregating,
    });
    assert.equal(
      (await h.poller.onRelayStateChanged({ connected: true, aggregating: true, mode: "leader_proxy" })).state,
      "relay_connected",
    );
    const runningTask = h.poller.executeDispatchedTask({
      taskId: "plt_busy",
      flowId: "extract_page",
      leaseToken: "lease_busy",
      capabilityKind: "bridge",
      params: {},
    }, { reportViaRelay: true });
    const signal = await started.promise;
    assert.ok(signal instanceof AbortSignal);

    aggregating = false;
    const transition = await h.poller.onRelayStateChanged({ connected: false, aggregating: false, mode });
    assert.equal(h.polls().length, 1, "direct polling must wait while the bridge is busy");
    assert.equal(h.armed().length, 0);
    assert.equal(signal.aborted, mode === "revoked");
    finish.resolve();
    const outcome = await runningTask;
    await flushTasks();

    if (mode === "waiting") {
      assert.equal(outcome.status, "succeeded");
      assert.equal(h.polls().length, 2, "direct polling resumes when the bridge finishes");
      assert.equal(h.armed().length, 1);
      assert.equal(h.alarms.has(FLOW_TASK_POLL_ALARM), true);
      assert.equal((await h.poller.getStatus()).state, "idle");
    } else {
      assert.equal(outcome.deviceRevoked, true);
      assert.equal(outcome.skipReport, true);
      assert.equal(h.polls().length, 1);
      assert.equal(h.alarmLog.filter(entry => entry.op === "create").length, 1);
      await assertRevoked(h, transition, SAVED.deviceId, "relay");
      await assertRevoked(h, await h.poller.getStatus(), SAVED.deviceId, "relay");
    }
    assert.equal(h.reports().length, 0);
  });
}

test("relay dispatch without upstream access fails closed without browser fetch", async () => {
  const h = await createHarness();
  await seed(h);
  const injectedClientResult = await h.poller.executeDispatchedTask({
    taskId: "plt_no_upstream",
    flowId: "web-page-collector",
    leaseToken: "lease_no_upstream",
    capabilityKind: "flow",
    params: {},
  }, { reportViaRelay: true });
  assert.equal(injectedClientResult.status, "failed");
  assert.deepEqual(h.calls, []);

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
        if (origins.length === 1 && origins[0] === `${GATEWAY}/*`) return true;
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
      async set(values) {
        if (Object.prototype.hasOwnProperty.call(values, "pagelens.xhs.lastReport.v1")) {
          reports.push(values["pagelens.xhs.lastReport.v1"]);
        }
      },
    } },
  };
  let release = { allowed: true, mode: "remote", payload: { limits: { maxNotes: 2 } }, paramsCap: { maxNotes: 1 } };
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution(id, options) {
        assert.equal(id, flowId);
        assertAbortableOptions(options, { requireWrite: false });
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

test("direct XHS poll injects flowReleaseStatus and confirmCrmWrite validates write entitlement and config drift", async () => {
  const flowId = "xhs-lead-discovery";
  const verifiedIdentity = {
    tenantId: "acme",
    userId: "9001",
    identify: "1",
    edition: "0",
    scope: "acme:9001:1:0",
  };
  const baseConfig = {
    ...SAVED,
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-xhs-device",
    accountSlot: "slot-xhs",
    industryCode: "88",
  };
  const payload = { limits: { maxNotes: 4 } };
  const paramsCap = { maxNotes: 2 };
  const prepareCalls = [];
  let nextPrepared = {
    allowed: true,
    mode: "remote",
    payload,
    paramsCap,
    verifiedIdentity,
    degradedOffline: false,
  };
  let executorRan = 0;

  const h = await createHarness({
    packagedDefaults: { ...PACKAGED, locked: false },
    flowReleaseClient: {
      async prepareFlowExecution(id, options) {
        prepareCalls.push({ flowId: id, options });
        return nextPrepared;
      },
    },
    executors: {
      [flowId]: async (params, execOpts) => {
        executorRan += 1;
        assert.deepEqual(params, { keywords: ["AI 工具"] });
        assert.deepEqual(execOpts.flowReleaseStatus, {
          enabled: true,
          baseUrl: baseConfig.baseUrl,
          deviceId: baseConfig.deviceId,
          accountSlot: baseConfig.accountSlot,
          industryCode: baseConfig.industryCode,
          identity: verifiedIdentity,
          hasHostPermission: true,
        });
        assert.equal(typeof execOpts.confirmCrmWrite, "function");
        assert.equal(prepareCalls.length, 1);
        assert.equal(prepareCalls[0].flowId, flowId);
        assertAbortableOptions(prepareCalls[0].options, { requireWrite: false });
        assert.equal(prepareCalls[0].options.signal, execOpts.signal);

        // Unchanged config + matching scope + online write-entitled preparation => true
        assert.equal(await execOpts.confirmCrmWrite(), true);
        assert.equal(prepareCalls.length, 2);
        assert.equal(prepareCalls[1].flowId, flowId);
        assertAbortableOptions(prepareCalls[1].options, { requireWrite: true });
        assert.equal(prepareCalls[1].options.signal, execOpts.signal);

        // Fresh preparation drift/denials => false
        for (const [label, fresh] of [
          ["scope changed", {
            ...nextPrepared,
            verifiedIdentity: { ...verifiedIdentity, userId: "9002", scope: "acme:9002:1:0" },
          }],
          ["verifiedIdentity missing", { ...nextPrepared, verifiedIdentity: undefined }],
          ["degradedOffline", { ...nextPrepared, degradedOffline: true }],
          ["allowed false", { ...nextPrepared, allowed: false }],
          ["non-remote mode", { ...nextPrepared, mode: "local" }],
        ]) {
          nextPrepared = fresh;
          const before = prepareCalls.length;
          assert.equal(await execOpts.confirmCrmWrite(), false, label);
          assert.equal(prepareCalls.length, before + 1, label);
          assert.equal(prepareCalls.at(-1).flowId, flowId, label);
          assertAbortableOptions(prepareCalls.at(-1).options, { requireWrite: true });
          assert.equal(prepareCalls.at(-1).options.signal, execOpts.signal, label);
        }

        // Restore valid write-entitled preparation before testing mid-task config mutations
        nextPrepared = {
          allowed: true,
          mode: "remote",
          payload,
          paramsCap,
          verifiedIdentity,
          degradedOffline: false,
        };
        assert.equal(await execOpts.confirmCrmWrite(), true);

        // Stored config changes mid-task => false before re-calling prepareFlowExecution
        for (const [label, patch] of [
          ["industryCode changed", { industryCode: "99" }],
          ["enabled false", { enabled: false }],
          ["baseUrl changed", { baseUrl: "https://other-gateway.example" }],
          ["deviceId changed", { deviceId: "pl-other-device" }],
          ["accountSlot changed", { accountSlot: "slot-other" }],
        ]) {
          await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...baseConfig, ...patch });
          const before = prepareCalls.length;
          assert.equal(await execOpts.confirmCrmWrite(), false, label);
          assert.equal(prepareCalls.length, before, `${label} must short-circuit before prepareFlowExecution`);
        }

        // Restoring original config restores confirmation
        await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, baseConfig);
        assert.equal(await execOpts.confirmCrmWrite(), true);
        return { ok: true };
      },
    },
    onFetch: (call) => {
      if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
      return jsonResponse({
        nextPollAfterMs: 15_000,
        task: {
          taskId: "xhs-direct-verified",
          flowId,
          leaseToken: "lease-xhs-verified",
          params: { keywords: ["AI 工具"] },
        },
      });
    },
  });

  await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, baseConfig);
  const outcome = await h.poller.poll();
  assert.deepEqual(outcome, { ok: true, task: "xhs-direct-verified" });
  assert.equal(executorRan, 1);
  assert.equal(h.reports().length, 1);
  assert.equal(h.reports()[0].body.status, "succeeded");
});

test("direct polling skips flowReleaseStatus and confirmCrmWrite when offline, unverified, or non-XHS", async () => {
  const verifiedIdentity = {
    tenantId: "acme",
    userId: "9001",
    identify: "1",
    edition: "0",
    scope: "acme:9001:1:0",
  };
  const scenarios = [
    {
      label: "XHS degradedOffline with verifiedIdentity",
      flowId: "xhs-lead-discovery",
      prepared: {
        allowed: true,
        mode: "remote",
        payload: { limits: { maxNotes: 2 } },
        paramsCap: { maxNotes: 1 },
        verifiedIdentity,
        degradedOffline: true,
      },
    },
    {
      label: "XHS without verifiedIdentity",
      flowId: "xhs-lead-discovery",
      prepared: {
        allowed: true,
        mode: "remote",
        payload: { limits: { maxNotes: 2 } },
        paramsCap: { maxNotes: 1 },
        degradedOffline: false,
      },
    },
    {
      label: "non-XHS flow with verifiedIdentity and online",
      flowId: "web-page-collector",
      prepared: {
        allowed: true,
        mode: "remote",
        payload: { selector: "h1" },
        paramsCap: { maxChars: 100 },
        verifiedIdentity,
        degradedOffline: false,
      },
    },
  ];

  for (const { label, flowId, prepared } of scenarios) {
    const seen = [];
    const h = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution() {
          return prepared;
        },
      },
      executors: {
        [flowId]: async (_params, execOpts) => {
          seen.push(execOpts);
          return { ok: true };
        },
      },
      onFetch: (call) => {
        if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
        return jsonResponse({
          nextPollAfterMs: 15_000,
          task: {
            taskId: `task-${flowId}`,
            flowId,
            leaseToken: "lease-guardrail",
            params: {},
          },
        });
      },
    });
    await seed(h, { industryCode: "88" });
    const result = await h.poller.poll();
    assert.deepEqual(result, { ok: true, task: `task-${flowId}` }, label);
    assert.equal(seen.length, 1, label);
    assert.equal(seen[0].flowReleaseStatus, undefined, label);
    assert.equal(seen[0].confirmCrmWrite, undefined, label);
    assert.equal(Object.hasOwn(seen[0], "flowReleaseStatus"), false, label);
    assert.equal(Object.hasOwn(seen[0], "confirmCrmWrite"), false, label);
    assertAbortableOptions(seen[0], {
      headless: true,
      paramsCap: prepared.paramsCap,
      remotePayload: prepared.payload,
    });
    assert.equal(h.reports().length, 1, label);
    assert.equal(h.reports()[0].body.status, "succeeded", label);
  }
});

test("relay dispatch never injects flowReleaseStatus or confirmCrmWrite for XHS even with verified identity", async () => {
  const flowId = "xhs-lead-discovery";
  const verifiedIdentity = {
    tenantId: "acme",
    userId: "9001",
    identify: "1",
    edition: "0",
    scope: "acme:9001:1:0",
  };
  const prepared = {
    allowed: true,
    mode: "remote",
    payload: { limits: { maxNotes: 3 } },
    paramsCap: { maxNotes: 1 },
    verifiedIdentity,
    degradedOffline: false,
  };
  const task = {
    taskId: "xhs-relay-verified",
    flowId,
    capabilityKind: "flow",
    leaseToken: "lease-xhs-relay",
    params: { keywords: ["AI 工具"] },
  };
  const makeRelayClient = () => ({
    isActiveAndConnected: () => true,
    isAggregating: () => true,
    async fetchUpstreamOperation() {
      throw new Error("injected flowReleaseClient handles prepareFlowExecution");
    },
  });

  const modes = [
    {
      label: "active attached relay with reportViaRelay: true",
      attachRelay: true,
      dispatchOpts: () => ({
        reportViaRelay: true,
        relayScope: verifiedIdentity,
        relayBaseUrl: GATEWAY,
        getRelayScope: () => verifiedIdentity,
      }),
    },
    {
      label: "reportViaRelay: true without attached relay",
      attachRelay: false,
      dispatchOpts: () => ({
        reportViaRelay: true,
        getRelayScope: () => verifiedIdentity,
      }),
    },
    {
      label: "active relayClient option even when reportViaRelay: false",
      attachRelay: false,
      dispatchOpts: () => ({
        reportViaRelay: false,
        relayClient: makeRelayClient(),
        relayScope: verifiedIdentity,
        relayBaseUrl: GATEWAY,
        getRelayScope: () => verifiedIdentity,
      }),
    },
  ];

  for (const { label, attachRelay, dispatchOpts } of modes) {
    const seen = [];
    const h = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution(id, options) {
          assert.equal(id, flowId, label);
          assertAbortableOptions(options, { requireWrite: false });
          return prepared;
        },
      },
      executors: {
        [flowId]: async (_params, execOpts) => {
          seen.push(execOpts);
          return { ok: true };
        },
      },
      onFetch: (call) => {
        if (call.url.endsWith("/report")) return jsonResponse({ ok: true });
        assert.fail(`unexpected fetch during relay dispatch (${label}): ${call.url}`);
      },
    });
    await seed(h, { industryCode: "88" });
    if (attachRelay) h.poller.attachRelayClient(makeRelayClient());

    const outcome = await h.poller.executeDispatchedTask(task, dispatchOpts());
    assert.equal(outcome.status, "succeeded", label);
    assert.equal(seen.length, 1, label);
    assert.equal(seen[0].flowReleaseStatus, undefined, label);
    assert.equal(seen[0].confirmCrmWrite, undefined, label);
    assert.equal(Object.hasOwn(seen[0], "flowReleaseStatus"), false, label);
    assert.equal(Object.hasOwn(seen[0], "confirmCrmWrite"), false, label);
    assertAbortableOptions(seen[0], {
      headless: true,
      paramsCap: prepared.paramsCap,
      remotePayload: prepared.payload,
      dedupScopeStatus: {
        enabled: true,
        baseUrl: GATEWAY,
        deviceId: SAVED.deviceId,
        accountSlot: SAVED.accountSlot,
        industryCode: "88",
        identity: verifiedIdentity,
        readOnlyRelay: true,
      },
    });
  }
});

test("relay XHS tasks isolate verified accounts and stay read-only", async () => {
  const flowId = "xhs-lead-discovery";
  const accounts = [
    {
      label: "account-a",
      noteId: "relayNoteA1",
      identity: {
        tenantId: "tenant-a",
        userId: "user-a",
        identify: "0",
        edition: "0",
        scope: "tenant-a:user-a:0:0",
      },
    },
    {
      label: "account-b",
      noteId: "relayNoteB2",
      identity: {
        tenantId: "tenant-b",
        userId: "user-b",
        identify: "0",
        edition: "0",
        scope: "tenant-b:user-b:0:0",
      },
    },
    {
      label: "enterprise-user-1",
      noteId: "relayNoteEnt1",
      identity: {
        tenantId: "enterprise-co",
        userId: "user-100",
        identify: "1",
        edition: "0",
        scope: "enterprise-co:user-100:1:0",
      },
    },
    {
      label: "enterprise-user-2",
      noteId: "relayNoteEnt2",
      identity: {
        tenantId: "enterprise-co",
        userId: "user-200",
        identify: "1",
        edition: "2",
        scope: "enterprise-co:user-200:1:2",
      },
    },
  ];
  const seen = [];
  const crmOrModel = [];
  const h = await createHarness({
    flowReleaseClient: {
      async prepareFlowExecution(_id, _options) {
        const account = accounts[seen.length];
        return {
          allowed: true,
          mode: "remote",
          payload: { limits: { maxNotes: 2 } },
          paramsCap: { maxNotes: 1 },
          verifiedIdentity: account.identity,
          degradedOffline: false,
        };
      },
    },
    executors: {
      [flowId]: async (_params, execOpts) => {
        seen.push(execOpts);
        return { ok: true };
      },
    },
    onFetch: (call) => {
      const url = String(call.url);
      if (url.includes("/api/crm") || url.includes("/chat/completions") || url.includes("collected-notes")) {
        crmOrModel.push(url);
      }
      assert.fail(`relay dispatch must not call the network: ${url}`);
    },
  });
  await seed(h, { industryCode: "88" });

  for (const account of accounts) {
    const outcome = await h.poller.executeDispatchedTask({
      taskId: `xhs-relay-${account.label}`,
      flowId,
      capabilityKind: "flow",
      leaseToken: `lease-${account.label}`,
      params: { keywords: ["AI 工具"] },
    }, {
      reportViaRelay: true,
      relayScope: account.identity,
      relayBaseUrl: GATEWAY,
      getRelayScope: () => account.identity,
    });
    assert.equal(outcome.status, "succeeded", account.label);
  }

  assert.equal(seen.length, accounts.length);
  assert.equal(crmOrModel.length, 0);
  const enterprise = accounts.filter(account => account.identity.identify === "1");
  assert.equal(enterprise.length, 2);
  assert.equal(enterprise[0].identity.tenantId, enterprise[1].identity.tenantId);
  assert.notEqual(enterprise[0].identity.userId, enterprise[1].identity.userId);
  assert.notEqual(enterprise[0].identity.edition, enterprise[1].identity.edition);
  for (const account of enterprise) {
    const identity = seen[accounts.indexOf(account)].dedupScopeStatus.identity;
    assert.equal(identity.identify, "1", account.label);
    assert.equal(identity.tenantId, account.identity.tenantId, account.label);
    assert.equal(identity.userId, account.identity.userId, account.label);
    assert.equal(identity.edition, account.identity.edition, account.label);
  }
  assert.notDeepEqual(
    seen[accounts.indexOf(enterprise[0])].dedupScopeStatus.identity,
    seen[accounts.indexOf(enterprise[1])].dedupScopeStatus.identity,
  );
  assert.equal(h.calls.length, 0);
  const ledger = new Map();
  const scopes = [];
  for (const [index, account] of accounts.entries()) {
    const execOpts = seen[index];
    assert.equal(execOpts.flowReleaseStatus, undefined, account.label);
    assert.equal(execOpts.confirmCrmWrite, undefined, account.label);
    assert.equal(Object.hasOwn(execOpts, "flowReleaseStatus"), false, account.label);
    assert.equal(Object.hasOwn(execOpts, "confirmCrmWrite"), false, account.label);
    assert.equal(execOpts.dedupScopeStatus.readOnlyRelay, true, account.label);
    assert.deepEqual(execOpts.dedupScopeStatus.identity, account.identity, account.label);
    assert.equal(execOpts.dedupScopeStatus.enabled, true, account.label);
    assert.equal(execOpts.dedupScopeStatus.baseUrl, GATEWAY, account.label);
    const scope = resolveXhsDedupScope({ flowReleaseStatus: execOpts.dedupScopeStatus });
    scopes.push(scope);
    assert.notEqual(scope.scopeKey, "local:default", account.label);
    assert.equal(scope.scopeKey.startsWith("local:"), false, account.label);
    await recordXhsNotesToLedger(
      [{ noteId: account.noteId, status: "collected", at: 1_700_000_000_000 }],
      { storage: ledger, flowReleaseStatus: execOpts.dedupScopeStatus, now: 1_700_000_000_000 },
    );
  }
  assert.notEqual(scopes[0].scopeKey, scopes[1].scopeKey);
  const loadedA = await loadXhsNoteLedger({
    storage: ledger,
    flowReleaseStatus: seen[0].dedupScopeStatus,
    now: 1_700_000_000_000,
  });
  const loadedB = await loadXhsNoteLedger({
    storage: ledger,
    flowReleaseStatus: seen[1].dedupScopeStatus,
    now: 1_700_000_000_000,
  });
  assert.equal(loadedA.skipIds.has(accounts[0].noteId), true);
  assert.equal(loadedA.skipIds.has(accounts[1].noteId), false);
  assert.equal(loadedB.skipIds.has(accounts[1].noteId), true);
  assert.equal(loadedB.skipIds.has(accounts[0].noteId), false);
});

test("XHS Bot synthetic AbortError with active poller signal never leaks secret code or message", async (t) => {
  const flowId = "xhs-lead-discovery";
  const verifiedIdentity = {
    tenantId: "acme",
    userId: "9001",
    identify: "1",
    edition: "0-6",
    scope: "acme:9001:1:0-6",
  };
  const prepared = {
    allowed: true,
    mode: "remote",
    payload: { limits: { maxNotes: 2 } },
    paramsCap: { maxNotes: 1 },
    verifiedIdentity,
    degradedOffline: false,
  };
  const modelEndpoint = `${GATEWAY}/api/model-proxy/v1/chat/completions`;
  const notes = ["note001", "note002"].map(noteId => ({
    noteId,
    url: `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=private`,
    title: "AI 工具 效率提升实战",
    authorName: "测试作者",
    authorId: "author001",
    likes: 1000,
    comments: 10,
    commentsKnown: true,
  }));

  function installProbeEnv(subTest, { onExecuteScript, onModelFetch }) {
    const previousChrome = globalThis.chrome;
    const previousFetch = globalThis.fetch;
    subTest.after(() => {
      globalThis.chrome = previousChrome;
      globalThis.fetch = previousFetch;
    });

    let clock = Date.now();
    subTest.mock.method(Date, "now", () => clock);
    let nextTimerId = 1;
    const pendingShortTimers = new Set();
    const pendingLongTimers = new Map();
    let longTimersScheduled = 0;
    subTest.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
      const id = nextTimerId;
      nextTimerId += 1;
      const delay = Number(ms) || 0;
      if (delay >= 20_000) {
        longTimersScheduled += 1;
        pendingLongTimers.set(id, { fn, delay, args });
        return id;
      }
      pendingShortTimers.add(id);
      queueMicrotask(() => {
        if (!pendingShortTimers.delete(id)) return;
        clock += Math.max(0, delay);
        fn(...args);
      });
      return id;
    });
    subTest.mock.method(globalThis, "clearTimeout", (id) => {
      pendingShortTimers.delete(id);
      pendingLongTimers.delete(id);
    });

    const created = [];
    const removed = [];
    const scriptCalls = [];
    const modelFetchCalls = [];
    globalThis.chrome = {
      permissions: {
        async contains({ origins }) {
          if (origins.length === 1 && origins[0] === `${GATEWAY}/*`) return true;
          assert.deepEqual(origins, ["https://www.xiaohongshu.com/*"]);
          return true;
        },
        async request() {
          assert.fail("background tasks must not prompt for permission");
        },
      },
      tabs: {
        async create(options) {
          assert.equal(options.active, false);
          assert.equal(new URL(options.url).origin, "https://www.xiaohongshu.com");
          const tab = { ...options, id: 91 + created.length, status: "complete" };
          created.push(tab);
          return tab;
        },
        async get(id) {
          return created.find(tab => tab.id === id);
        },
        async remove(id) {
          removed.push(id);
        },
      },
      scripting: {
        async executeScript(invocation) {
          scriptCalls.push({ tabId: invocation.target.tabId, expectedTabId: created.at(-1)?.id });
          return onExecuteScript(invocation);
        },
      },
      storage: {
        local: {
          async get() { return {}; },
          async set() {},
        },
      },
    };

    globalThis.fetch = async (url, init) => {
      if (String(url) !== modelEndpoint) {
        return new Response("not found", { status: 404 });
      }
      const callIndex = modelFetchCalls.length + 1;
      const body = init?.body ? JSON.parse(init.body) : null;
      modelFetchCalls.push({
        callIndex,
        url: String(url),
        hasAbortSignal: init?.signal instanceof AbortSignal,
        signalAborted: init?.signal?.aborted,
        systemPrompt: body?.messages?.[0]?.content ?? "",
      });
      return onModelFetch({ url: String(url), init, body, callIndex });
    };

    return {
      created,
      removed,
      scriptCalls,
      modelFetchCalls,
      pendingShortTimers,
      pendingLongTimers,
      getModelCalls: () => modelFetchCalls.length,
      getLongTimersScheduled: () => longTimersScheduled,
    };
  }

  async function createDirectXhsHarness(task) {
    let pollerSignal = null;
    const h = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution(id, options) {
          assert.equal(id, flowId);
          assertAbortableOptions(options, { requireWrite: false });
          pollerSignal = options.signal;
          return prepared;
        },
      },
      onFetch: (call) => jsonResponse(call.url.endsWith("/report") ? { ok: true } : { nextPollAfterMs: 15_000, task }),
    });
    await seed(h, { industryCode: "6" });
    return { h, getPollerSignal: () => pollerSignal };
  }

  await t.test("lead analysis synthetic AbortError degrades to model_network without leaking code or message", async (st) => {
    let getPollerSignal = () => null;
    const pollerSignalStates = [];
    const env = installProbeEnv(st, {
      onExecuteScript: ({ args: [arg] }) => {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes, loggedIn: true } }];
        return [{
          result: {
            modalOpen: arg.action !== "close-note",
            note: notes.find(note => note.noteId === arg.expectedNoteId),
            comments: [{ nickname: "评论用户A", userId: "user001", text: "想了解这套 AI 工具怎么采购" }],
          },
        }];
      },
      onModelFetch: ({ callIndex }) => {
        const pollerSignal = getPollerSignal();
        pollerSignalStates.push({ isSignal: pollerSignal instanceof AbortSignal, aborted: pollerSignal?.aborted });
        if (callIndex === 1) {
          return jsonResponse({
            choices: [{
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  decisions: [{
                    noteId: "note001",
                    shouldOpen: true,
                    relevanceScore: 95,
                    category: "高相关",
                    reason: "匹配目标客群",
                  }],
                }),
              },
            }],
          });
        }
        throw Object.assign(new Error("secret_pii"), { name: "AbortError", code: "model_secret_pii" });
      },
    });

    const task = {
      taskId: "xhs-p2-analysis-abort",
      flowId,
      leaseToken: "lease-xhs-p2-1",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        keywords: ["AI 工具"],
        maxNotes: 2,
        minComments: 0,
        maxScrollRounds: 0,
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    getPollerSignal = harness.getPollerSignal;
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.ok(env.getModelCalls() >= 2, `expected screening + analysis model calls, got ${env.getModelCalls()}`);
    for (const call of env.modelFetchCalls) {
      assert.equal(call.url, modelEndpoint);
      assert.equal(call.hasAbortSignal, true);
      assert.equal(call.signalAborted, false, "model fetch signal must remain active");
    }
    assert.match(env.modelFetchCalls[0].systemPrompt, /信息流初筛/);
    assert.match(env.modelFetchCalls[1].systemPrompt, /获客线索分析/);
    assert.equal(pollerSignalStates.length, env.getModelCalls());
    for (const state of pollerSignalStates) {
      assert.equal(state.isSignal, true);
      assert.equal(state.aborted, false, "poller operation signal must stay active");
    }
    for (const call of env.scriptCalls) assert.equal(call.tabId, call.expectedTabId);
    assert.ok(env.getLongTimersScheduled() >= 4, "expected bot-model header and total timeout timers");
    assert.equal(env.pendingLongTimers.size, 0, "all long bot-model timers must be cleared");
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "succeeded");
    assert.equal(report.body.result.aiStatus, "degraded");
    assert.equal(report.body.result.aiErrorCode, "model_network");
    assert.equal(report.body.result.aiWarning, "工作流网关模型请求失败，请检查网络和登录状态。");
    assert.equal(report.body.errorCode, null);
    assert.equal(report.body.errorMessage, null);

    const serializedReport = JSON.stringify(report.body);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.doesNotMatch(serializedReport, /model_secret_pii|secret_pii/);
    assert.doesNotMatch(serializedStatus, /model_secret_pii|secret_pii/);
  });

  await t.test("keyword suggestion synthetic AbortError fails with xhs_target_required without leaking code or message", async (st) => {
    let getPollerSignal = () => null;
    const pollerSignalStates = [];
    const env = installProbeEnv(st, {
      onExecuteScript: () => {
        throw new Error("unexpected_execute_script");
      },
      onModelFetch: () => {
        const pollerSignal = getPollerSignal();
        pollerSignalStates.push({ isSignal: pollerSignal instanceof AbortSignal, aborted: pollerSignal?.aborted });
        throw Object.assign(new Error("secret_pii"), { name: "AbortError", code: "model_secret_pii" });
      },
    });

    const task = {
      taskId: "xhs-p2-keyword-abort",
      flowId,
      leaseToken: "lease-xhs-p2-2",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    getPollerSignal = harness.getPollerSignal;
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.equal(env.scriptCalls.length, 0, "executeScript must not run when keyword suggestion fails");
    assert.equal(env.getModelCalls(), 1);
    assert.equal(env.modelFetchCalls[0].url, modelEndpoint);
    assert.equal(env.modelFetchCalls[0].hasAbortSignal, true);
    assert.equal(env.modelFetchCalls[0].signalAborted, false, "model fetch signal must remain active");
    assert.match(env.modelFetchCalls[0].systemPrompt, /关键词/);
    assert.deepEqual(pollerSignalStates, [{ isSignal: true, aborted: false }]);
    assert.ok(env.getLongTimersScheduled() >= 2, "expected bot-model header and total timeout timers");
    assert.equal(env.pendingLongTimers.size, 0, "all long bot-model timers must be cleared");
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "failed");
    assert.equal(report.body.errorCode, "xhs_target_required");

    const serializedReport = JSON.stringify(report.body);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.doesNotMatch(serializedReport, /model_secret_pii|secret_pii/);
    assert.doesNotMatch(serializedStatus, /model_secret_pii|secret_pii/);
  });

  await t.test("executeScript synthetic AbortError is sanitized through buildXhsRunReportEvent without leaking secrets", async (st) => {
    let getPollerSignal = () => null;
    const pollerSignalStates = [];
    const env = installProbeEnv(st, {
      onExecuteScript: () => {
        const pollerSignal = getPollerSignal();
        pollerSignalStates.push({ isSignal: pollerSignal instanceof AbortSignal, aborted: pollerSignal?.aborted });
        throw Object.assign(
          new Error("nickname: secret_pii https://www.xiaohongshu.com/user/profile/u999"),
          { name: "AbortError", code: "sk_live_secret_pii" },
        );
      },
      onModelFetch: () => {
        throw new Error("unexpected_model_fetch");
      },
    });

    const task = {
      taskId: "xhs-p2-script-abort",
      flowId,
      leaseToken: "lease-xhs-p2-3",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        keywords: ["AI 工具"],
        maxNotes: 2,
        minComments: 0,
        maxScrollRounds: 0,
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    getPollerSignal = harness.getPollerSignal;
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.equal(env.getModelCalls(), 0, "model fetch must not run when executeScript fails first");
    assert.equal(env.scriptCalls.length, 1);
    assert.equal(env.scriptCalls[0].tabId, env.scriptCalls[0].expectedTabId);
    assert.deepEqual(pollerSignalStates, [{ isSignal: true, aborted: false }]);
    assert.equal(getPollerSignal().aborted, false);
    assert.equal(env.created.length, 1);
    assert.deepEqual(env.removed, [env.created[0].id], "background task tab must still be removed after error");
    assert.equal(env.pendingLongTimers.size, 0, "no long timers should remain pending");
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "failed");
    assert.equal(report.body.errorCode, "xhs_collection_failed");

    const serializedReport = JSON.stringify(report.body);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.doesNotMatch(serializedReport, /secret_pii|sk_live_secret_pii|u999/);
    assert.doesNotMatch(serializedStatus, /secret_pii|sk_live_secret_pii|u999/);
  });

  await t.test("lead analysis foreign AbortError with allowlisted code model_timeout degrades to model_network without leaking unlabeled message", async (st) => {
    let getPollerSignal = () => null;
    const pollerSignalStates = [];
    const env = installProbeEnv(st, {
      onExecuteScript: ({ args: [arg] }) => {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes, loggedIn: true } }];
        return [{
          result: {
            modalOpen: arg.action !== "close-note",
            note: notes.find(note => note.noteId === arg.expectedNoteId),
            comments: [{ nickname: "评论用户A", userId: "user001", text: "想了解这套 AI 工具怎么采购" }],
          },
        }];
      },
      onModelFetch: ({ callIndex }) => {
        const pollerSignal = getPollerSignal();
        pollerSignalStates.push({ isSignal: pollerSignal instanceof AbortSignal, aborted: pollerSignal?.aborted });
        if (callIndex === 1) {
          return jsonResponse({
            choices: [{
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  decisions: [{
                    noteId: "note001",
                    shouldOpen: true,
                    relevanceScore: 95,
                    category: "高相关",
                    reason: "匹配目标客群",
                  }],
                }),
              },
            }],
          });
        }
        throw Object.assign(new Error("unlabeled private secret"), { name: "AbortError", code: "model_timeout" });
      },
    });

    const task = {
      taskId: "xhs-p2-analysis-allowlisted-abort",
      flowId,
      leaseToken: "lease-xhs-p2-4",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        keywords: ["AI 工具"],
        maxNotes: 2,
        minComments: 0,
        maxScrollRounds: 0,
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    getPollerSignal = harness.getPollerSignal;
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.equal(env.getModelCalls(), 2, `expected screening + non-split analysis model calls, got ${env.getModelCalls()}`);
    for (const call of env.modelFetchCalls) {
      assert.equal(call.url, modelEndpoint);
      assert.equal(call.hasAbortSignal, true);
      assert.equal(call.signalAborted, false, "model fetch signal must remain active");
    }
    assert.match(env.modelFetchCalls[0].systemPrompt, /信息流初筛/);
    assert.match(env.modelFetchCalls[1].systemPrompt, /获客线索分析/);
    assert.equal(pollerSignalStates.length, env.getModelCalls());
    for (const state of pollerSignalStates) {
      assert.equal(state.isSignal, true);
      assert.equal(state.aborted, false, "poller operation signal must stay active");
    }
    assert.equal(getPollerSignal().aborted, false);
    for (const call of env.scriptCalls) assert.equal(call.tabId, call.expectedTabId);
    assert.equal(env.created.length, 1);
    assert.deepEqual(env.removed, [env.created[0].id]);
    assert.ok(env.getLongTimersScheduled() >= 4, "expected bot-model header and total timeout timers");
    assert.equal(env.pendingLongTimers.size, 0, "all long bot-model timers must be cleared");
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "succeeded");
    assert.equal(report.body.result.aiStatus, "degraded");
    assert.equal(report.body.result.aiErrorCode, "model_network");
    assert.notEqual(report.body.result.aiErrorCode, "model_timeout");
    assert.equal(report.body.result.aiWarning, "工作流网关模型请求失败，请检查网络和登录状态。");
    assert.equal(report.body.errorCode, null);
    assert.equal(report.body.errorMessage, null);

    const serializedReport = JSON.stringify(report);
    const serializedReportBody = JSON.stringify(report.body);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.equal(serializedReport.includes("unlabeled private secret"), false);
    assert.equal(serializedReport.includes("model_timeout"), false);
    assert.doesNotMatch(serializedReportBody, /unlabeled private secret|model_timeout/);
    assert.doesNotMatch(serializedStatus, /unlabeled private secret|model_timeout/);
  });

  await t.test("executeScript foreign AbortError with arbitrary code maps to xhs_collection_failed without leaking code or unlabeled message", async (st) => {
    let getPollerSignal = () => null;
    const pollerSignalStates = [];
    const env = installProbeEnv(st, {
      onExecuteScript: () => {
        const pollerSignal = getPollerSignal();
        pollerSignalStates.push({ isSignal: pollerSignal instanceof AbortSignal, aborted: pollerSignal?.aborted });
        throw Object.assign(new Error("unlabeled private secret"), { name: "AbortError", code: "arbitrary_code_99" });
      },
      onModelFetch: () => {
        throw new Error("unexpected_model_fetch");
      },
    });

    const task = {
      taskId: "xhs-p2-script-arbitrary-abort",
      flowId,
      leaseToken: "lease-xhs-p2-5",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        keywords: ["AI 工具"],
        maxNotes: 2,
        minComments: 0,
        maxScrollRounds: 0,
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    getPollerSignal = harness.getPollerSignal;
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.equal(env.getModelCalls(), 0, "model fetch must not run when executeScript fails first");
    assert.equal(env.scriptCalls.length, 1);
    assert.equal(env.scriptCalls[0].tabId, env.scriptCalls[0].expectedTabId);
    assert.deepEqual(pollerSignalStates, [{ isSignal: true, aborted: false }]);
    assert.equal(getPollerSignal().aborted, false);
    assert.equal(env.created.length, 1);
    assert.deepEqual(env.removed, [env.created[0].id], "background task tab must still be removed after error");
    assert.equal(env.pendingLongTimers.size, 0, "no long timers should remain pending");
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "failed");
    assert.equal(report.body.errorCode, "xhs_collection_failed");
    assert.equal(report.body.errorMessage, "小红书采集失败。");
    assert.notEqual(report.body.errorCode, "arbitrary_code_99");
    assert.equal(report.body.errorMessage.includes("unlabeled private secret"), false);
    assert.equal(report.body.errorMessage.includes("arbitrary_code_99"), false);

    const serializedReport = JSON.stringify(report);
    const serializedReportBody = JSON.stringify(report.body);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.equal(serializedReport.includes("arbitrary_code_99"), false);
    assert.equal(serializedReport.includes("unlabeled private secret"), false);
    assert.doesNotMatch(serializedReportBody, /arbitrary_code_99|unlabeled private secret/);
    assert.doesNotMatch(serializedStatus, /arbitrary_code_99|unlabeled private secret/);
  });

  await t.test("executeScript foreign AbortError with allowlisted code model_timeout replaces unlabeled message with fixed message", async (st) => {
    let getPollerSignal = () => null;
    const pollerSignalStates = [];
    const env = installProbeEnv(st, {
      onExecuteScript: () => {
        const pollerSignal = getPollerSignal();
        pollerSignalStates.push({ isSignal: pollerSignal instanceof AbortSignal, aborted: pollerSignal?.aborted });
        throw Object.assign(new Error("unlabeled private secret"), { name: "AbortError", code: "model_timeout" });
      },
      onModelFetch: () => {
        throw new Error("unexpected_model_fetch");
      },
    });

    const task = {
      taskId: "xhs-p2-script-allowlisted-abort",
      flowId,
      leaseToken: "lease-xhs-p2-6",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        keywords: ["AI 工具"],
        maxNotes: 2,
        minComments: 0,
        maxScrollRounds: 0,
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    getPollerSignal = harness.getPollerSignal;
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.equal(env.getModelCalls(), 0, "model fetch must not run when executeScript fails first");
    assert.equal(env.scriptCalls.length, 1);
    assert.equal(env.scriptCalls[0].tabId, env.scriptCalls[0].expectedTabId);
    assert.deepEqual(pollerSignalStates, [{ isSignal: true, aborted: false }]);
    assert.equal(getPollerSignal().aborted, false);
    assert.equal(env.created.length, 1);
    assert.deepEqual(env.removed, [env.created[0].id], "background task tab must still be removed after error");
    assert.equal(env.pendingLongTimers.size, 0, "no long timers should remain pending");
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "failed");
    assert.equal(report.body.errorCode, "model_timeout");
    assert.equal(report.body.errorMessage, "工作流网关模型请求超时，已保留规则评分，未触发严格 CRM 上传。");
    assert.equal(report.body.errorMessage.includes("unlabeled private secret"), false);

    const serializedReport = JSON.stringify(report);
    const serializedReportBody = JSON.stringify(report.body);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.equal(serializedReport.includes("unlabeled private secret"), false);
    assert.doesNotMatch(serializedReportBody, /unlabeled private secret/);
    assert.doesNotMatch(serializedStatus, /unlabeled private secret/);
  });

  await t.test("permission check rejection during setup is sanitized before poller gateway report and lastError", async (st) => {
    const env = installProbeEnv(st, {
      onExecuteScript: () => {
        throw new Error("unexpected_execute_script");
      },
      onModelFetch: () => {
        throw new Error("unexpected_model_fetch");
      },
    });
    globalThis.chrome.permissions.contains = async ({ origins }) => {
      if (origins?.length === 1 && origins[0] === `${GATEWAY}/*`) return true;
      throw Object.assign(new Error("permission_private_diagnostic"), { code: "perm_custom_leak_77" });
    };
    const task = {
      taskId: "xhs-p2-setup-permission-error",
      flowId,
      leaseToken: "lease-xhs-p2-7",
      params: {
        marketingGoal: "寻找需要 AI 效率工具的职场用户",
        keywords: ["AI 工具"],
        maxNotes: 2,
        minComments: 0,
        maxScrollRounds: 0,
        useModel: true,
      },
    };
    const harness = await createDirectXhsHarness(task);
    const outcome = await harness.h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: task.taskId });
    assert.equal(env.getModelCalls(), 0);
    assert.equal(env.scriptCalls.length, 0);
    assert.equal(harness.h.reports().length, 1);

    const report = harness.h.reports()[0];
    assert.equal(report.body.status, "failed");
    assert.equal(report.body.errorCode, "xhs_collection_failed");
    assert.equal(report.body.errorMessage, "小红书采集失败。");
    const serializedReport = JSON.stringify(report);
    const serializedStatus = JSON.stringify(await harness.h.poller.getStatus());
    assert.doesNotMatch(serializedReport, /perm_custom_leak_77|permission_private_diagnostic/);
    assert.doesNotMatch(serializedStatus, /perm_custom_leak_77|permission_private_diagnostic/);
  });
});

test("direct task execution sends periodic task heartbeats, cleans up before report, and aborts on revoke or cancel", async (t) => {
  await t.test("renews lease periodically during direct task execution and stops timer before report", async () => {
    let releaseTask;
    const taskGate = new Promise(resolve => { releaseTask = resolve; });
    const heartbeats = [];
    const h = await createHarness({
      taskHeartbeatMs: 25_000,
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async () => {
          await taskGate;
          return { ok: true, count: 3 };
        },
      },
      onFetch: (call) => {
        if (call.url.endsWith(FLOW_TASK_ROUTES.poll)) {
          return jsonResponse({
            nextPollAfterMs: 3_000,
            task: { taskId: "plt_hb_1", flowId: "web-page-collector", leaseToken: "lease-hb-1", params: { url: "https://example.com" } },
          });
        }
        if (call.url.endsWith(FLOW_TASK_ROUTES.heartbeat("plt_hb_1"))) {
          heartbeats.push(call);
          return jsonResponse({ ok: true, task: { taskId: "plt_hb_1", status: "claimed", leaseExpiresAt: "2026-12-20T10:05:00.000Z" } });
        }
        if (call.url.endsWith(FLOW_TASK_ROUTES.report("plt_hb_1"))) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: false }, 404);
      },
    });
    await seed(h);
    const pollPromise = h.poller.poll();
    for (let i = 0; i < 20 && h.armed().length === 0; i += 1) await flushTasks();
    assert.equal(h.armed().length, 1);
    assert.equal(h.armed()[0].ms, 25_000);

    // First heartbeat fires and re-arms.
    h.armed()[0].fn();
    for (let i = 0; i < 20 && heartbeats.length < 1; i += 1) await flushTasks();
    assert.equal(heartbeats.length, 1);
    assert.deepEqual(heartbeats[0].body, { deviceId: SAVED.deviceId, leaseToken: "lease-hb-1" });
    for (let i = 0; i < 20 && h.armed().length === 0; i += 1) await flushTasks();
    assert.equal(h.armed().length, 1);
    assert.equal(h.armed()[0].ms, 25_000);

    // Second heartbeat fires too.
    h.armed()[0].fn();
    for (let i = 0; i < 20 && heartbeats.length < 2; i += 1) await flushTasks();
    assert.equal(heartbeats.length, 2);

    // Completing task stops heartbeat timer and schedules fast 3s next poll.
    releaseTask();
    const outcome = await pollPromise;
    assert.deepEqual(outcome, { ok: true, task: "plt_hb_1" });
    assert.equal(h.reports().length, 1);
    assert.equal(h.reports()[0].body.status, "succeeded");
    assert.equal(h.armed().length, 1);
    assert.equal(h.armed()[0].ms, 3_000, "only the 3s next-poll timer should remain armed after completion");
  });

  await t.test("410 device_revoked on heartbeat revokes device and aborts running executor without reporting", async () => {
    let executorSignal = null;
    const h = await createHarness({
      taskHeartbeatMs: 25_000,
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async (_params, opts) => {
          executorSignal = opts.signal;
          await new Promise((_, reject) => {
            opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        },
      },
      onFetch: (call) => {
        if (call.url.endsWith(FLOW_TASK_ROUTES.poll)) {
          return jsonResponse({
            nextPollAfterMs: 3_000,
            task: { taskId: "plt_hb_rev", flowId: "web-page-collector", leaseToken: "lease-hb-rev", params: {} },
          });
        }
        if (call.url.endsWith(FLOW_TASK_ROUTES.heartbeat("plt_hb_rev"))) {
          return jsonResponse({ ok: false, error: "device_revoked", code: "DEVICE_REVOKED", deviceId: SAVED.deviceId }, 410);
        }
        return jsonResponse({ ok: true });
      },
    });
    await seed(h);
    const pollPromise = h.poller.poll();
    for (let i = 0; i < 20 && h.armed().length === 0; i += 1) await flushTasks();
    h.armed()[0].fn();
    const outcome = await pollPromise;
    assert.equal(executorSignal?.aborted, true);
    assert.equal(h.reports().length, 0);
    await assertRevoked(h, outcome);
  });

  await t.test("409 lease_mismatch cancelled on heartbeat aborts running executor", async () => {
    let executorSignal = null;
    const h = await createHarness({
      taskHeartbeatMs: 25_000,
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async (_params, opts) => {
          executorSignal = opts.signal;
          await new Promise((_, reject) => {
            opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        },
      },
      onFetch: (call) => {
        if (call.url.endsWith(FLOW_TASK_ROUTES.poll)) {
          return jsonResponse({
            nextPollAfterMs: 3_000,
            task: { taskId: "plt_hb_cancel", flowId: "web-page-collector", leaseToken: "lease-hb-cancel", params: {} },
          });
        }
        if (call.url.endsWith(FLOW_TASK_ROUTES.heartbeat("plt_hb_cancel"))) {
          return jsonResponse({ ok: false, code: "lease_mismatch", status: "cancelled", claimedDeviceId: SAVED.deviceId }, 409);
        }
        return jsonResponse({ ok: true });
      },
    });
    await seed(h);
    const pollPromise = h.poller.poll();
    for (let i = 0; i < 20 && h.armed().length === 0; i += 1) await flushTasks();
    h.armed()[0].fn();
    const outcome = await pollPromise;
    assert.equal(executorSignal?.aborted, true);
    assert.equal(h.reports().length, 0);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.task, "plt_hb_cancel");
  });

  await t.test("fast server poll hints (3s active / 8s idle) honor short timers below ALARM_ONLY_AFTER_MS", async () => {
    assert.equal(FLOW_TASK_DEFAULTS.minPollMs, 2_000);
    assert.equal(FLOW_TASK_DEFAULTS.activePollMs, 3_000);
    assert.equal(FLOW_TASK_DEFAULTS.idlePollMs, 8_000);
    const fast = await createHarness({
      onFetch: () => jsonResponse({ nextPollAfterMs: 3_000 }),
    });
    await seed(fast);
    await fast.poller.poll();
    assert.equal(fast.armed().length, 1);
    assert.equal(fast.armed()[0].ms, 3_000);
    assert.equal(fast.lastAlarm().info.delayInMinutes, 0.5);
  });
});

test("P0 #1: direct mode poll auto-heals 401 relay_unauthorized once without revoking, and respects bounds", async (t) => {
  await t.test("rotates deviceId in direct mode without setting revokedState and retries poll cleanly", async () => {
    const h = await createHarness({
      onFetch: (call) => {
        if (h.polls().length === 1) {
          return jsonResponse({ ok: false, code: "relay_unauthorized", error: "device belongs to relay" }, 401);
        }
        return jsonResponse({ nextPollAfterMs: 8_000, task: null });
      },
    });
    await seed(h, { deviceId: "pl-legacy-relay-device", deviceGeneration: 2 });
    await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-legacy-relay-device");
    await h.local.set(FLOW_RELEASE_STORAGE_KEYS.cache, {
      version: 1,
      entries: {
        abc: { scopeKey: "slot-9\u001fpl-legacy-relay-device", flowId: "web-page-collector" },
      },
      latest: { "slot-9\u001fpl-legacy-relay-device\u0000prod\u0000web-page-collector": "abc" },
      revoked: [],
      blocks: {},
    });

    const outcome = await h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: null });
    assert.equal(h.polls().length, 2);
    const firstId = h.polls()[0].body.deviceId;
    const rotatedId = h.polls()[1].body.deviceId;
    assert.equal(firstId, "pl-legacy-relay-device");
    assert.match(rotatedId, /^pl-[0-9a-f-]{36}$/i);
    assert.notEqual(rotatedId, firstId);
    assert.equal(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
    const saved = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
    assert.equal(saved.deviceId, rotatedId);
    assert.equal(saved.deviceGeneration, 3);
    assert.equal(await h.local.get(FLOW_RELEASE_DEVICE_ID_KEY), rotatedId);
    assert.equal(await h.local.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), rotatedId);
    const cacheDoc = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.cache);
    assert.deepEqual(cacheDoc.entries, {});
    const status = await h.poller.getStatus();
    assert.equal(status.state, "idle");
    assert.equal(status.deviceId, rotatedId);
    assert.equal(status.lastError, "");
  });

  await t.test("uses injected flowRelease.rotateDeviceIdForDirect when available", async () => {
    let rotateCalls = 0;
    const h = await createHarness({
      flowRelease: {
        async rotateDeviceIdForDirect() {
          rotateCalls += 1;
          const nextId = "pl-injected-direct-rotated";
          const current = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
          await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...current, deviceId: nextId });
          await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, nextId);
          return { ok: true, deviceId: nextId };
        },
      },
      onFetch: () => (
        h.polls().length === 1
          ? jsonResponse({ ok: false, code: "relay_unauthorized" }, 401)
          : jsonResponse({ nextPollAfterMs: 8_000 })
      ),
    });
    await seed(h);
    const outcome = await h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: null });
    assert.equal(rotateCalls, 1);
    assert.equal(h.polls().length, 2);
    assert.equal(h.polls()[1].body.deviceId, "pl-injected-direct-rotated");
  });

  await t.test("keeps the bound ID during a temporary relay disconnect", async () => {
    const h = await createHarness({
      onFetch: () => jsonResponse({ ok: false, code: "relay_unauthorized" }, 401),
    });
    await seed(h);
    h.poller.attachRelayClient({
      isAggregating: () => false,
      isActiveAndConnected: () => false,
      getStatus: async () => ({ enabled: true, connected: false, relayId: "plr_host_test", relayMode: "direct" }),
    });
    assert.deepEqual(await h.poller.poll(), { ok: false, code: "relay_pending" });
    assert.equal((await h.poller.getStatus()).state, "backoff");
    assert.equal(h.polls().length, 1);
    assert.equal((await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId, SAVED.deviceId);
  });

  await t.test("bounds auto-heal to max 1 per poll cycle and skips rotation when relay is connected in non-direct mode", async () => {
    const repeated = await createHarness({
      onFetch: () => jsonResponse({ ok: false, code: "relay_unauthorized" }, 401),
    });
    await seed(repeated);
    const failed = await repeated.poller.poll();
    assert.deepEqual(failed, { ok: false, code: "auth_required" });
    assert.equal(repeated.polls().length, 2, "must stop after 1 auto-heal retry");
    assert.equal((await repeated.poller.getStatus()).state, "auth_required");

    const loopback = await createHarness({
      onFetch: () => jsonResponse({ ok: false, code: "relay_unauthorized" }, 401),
    });
    await seed(loopback);
    loopback.poller.attachRelayClient({
      isAggregating: () => false,
      isActiveAndConnected: () => true,
      getStatus: async () => ({ enabled: true, connected: true, relayMode: "loopback" }),
    });
    const nonDirect = await loopback.poller.poll();
    assert.deepEqual(nonDirect, { ok: false, code: "relay_pending" });
    assert.equal(loopback.polls().length, 1, "must not rotate deviceId while relayMode !== direct");
    assert.equal((await loopback.local.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId, SAVED.deviceId);
  });
});

test("P0 #2: bridge array-returning tools (list_tabs, list_windows, query_dom) report plain objects accepted by /report", async () => {
  const isPlainObject = (v) => v != null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
  const mockTabs = [
    { id: 11, windowId: 1, groupId: -1, active: true, title: "Docs", url: "https://example.com/docs" },
  ];
  const mockWindows = [
    { id: 1, focused: true, state: "normal", type: "normal", incognito: false, tabs: mockTabs },
  ];
  const executor = createBridgeExecutor({
    allowedOrigins: ["*"],
    createEnv: () => ({
      getSettings: async () => ({ agentBridgeEnabled: true, agentBridgeOrigins: ["*"] }),
      tabs: {
        get: async (id) => mockTabs.find((t) => t.id === id),
        query: async () => mockTabs,
      },
      windows: {
        getAll: async () => mockWindows,
      },
      inject: async () => [{ tag: "H1", text: "Hello", href: "" }],
      injectFrames: async () => [],
      cdp: { send: async () => ({}) },
      clipboard: { write: async () => ({ via: "mock" }) },
      platform: () => "mac",
      sleep: async () => {},
      now: () => 1_700_000_000_000,
      extensionVersion: () => "0.12.2",
    }),
  });

  const tasks = [
    { taskId: "t-tabs", flowId: "bridge.read:list_tabs", capabilityKind: "bridge", leaseToken: "l-1", params: {} },
    { taskId: "t-wins", flowId: "bridge.read:list_windows", capabilityKind: "bridge", leaseToken: "l-2", params: {} },
    { taskId: "t-dom", flowId: "bridge.read:query_dom", capabilityKind: "bridge", leaseToken: "l-3", params: { tabId: 11, selector: "h1" } },
  ];
  let idx = 0;
  const h = await createHarness({
    bridgeExecutor: executor,
    onFetch: (call) => {
      if (call.url.endsWith("/report")) {
        if (!isPlainObject(call.body.result)) {
          return jsonResponse({ ok: false, code: "invalid_result" }, 400);
        }
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ nextPollAfterMs: 8_000, task: tasks[idx++] });
    },
  });
  await seed(h);

  for (const task of tasks) {
    const out = await h.poller.pollNow();
    assert.deepEqual(out, { ok: true, task: task.taskId });
  }
  assert.equal(h.reports().length, 3);
  assert.equal(h.reports()[0].body.status, "succeeded");
  assert.deepEqual(h.reports()[0].body.result, {
    data: [{ id: 11, windowId: 1, groupId: -1, active: true, title: "Docs", url: "https://example.com/docs" }],
  });
  assert.equal(h.reports()[1].body.status, "succeeded");
  assert.equal(Array.isArray(h.reports()[1].body.result.data), true);
  assert.equal(h.reports()[1].body.result.data[0].id, 1);
  assert.equal(h.reports()[2].body.status, "succeeded");
  assert.deepEqual(h.reports()[2].body.result, { data: [{ tag: "H1", text: "Hello", href: "" }] });
});

test("P1 #2: previousInstanceId carries across Chrome restart until first successful poll, and healDeviceConflict truncates base to 75 chars", async (t) => {
  await t.test("previousInstanceId handoff persists across failed poll and clears after first success", async () => {
    const local = createMemoryStorage();
    const first = await createHarness({
      storage: local,
      sessionStorage: createMemoryStorage(),
      onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }),
    });
    await seed(first);
    await first.poller.poll();
    const initialInstanceId = first.polls()[0].body.instanceId;
    assert.ok(initialInstanceId);
    assert.equal(first.polls()[0].body.previousInstanceId, undefined);
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), initialInstanceId);
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.instanceId), undefined);

    // Simulate Chrome restart / extension reload: fresh sessionStorage, same local storage.
    let restartAttempts = 0;
    const restarted = await createHarness({
      storage: local,
      sessionStorage: createMemoryStorage(),
      onFetch: () => {
        restartAttempts += 1;
        if (restartAttempts === 1) return jsonResponse({ error: "temporary" }, 503);
        return jsonResponse({ nextPollAfterMs: 8_000 });
      },
    });
    await restarted.poller.poll();
    const secondInstanceId = restarted.polls()[0].body.instanceId;
    assert.notEqual(secondInstanceId, initialInstanceId);
    assert.equal(restarted.polls()[0].body.previousInstanceId, initialInstanceId);
    // lastInstanceId only advances after the server acknowledges the new instance.
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), initialInstanceId);

    // Poll #2 retries with previousInstanceId still intact because poll #1 failed, then succeeds.
    await restarted.poller.pollNow();
    assert.equal(restarted.polls()[1].body.instanceId, secondInstanceId);
    assert.equal(restarted.polls()[1].body.previousInstanceId, initialInstanceId);
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), secondInstanceId);

    // Poll #3 omits previousInstanceId now that handoff succeeded.
    await restarted.poller.pollNow();
    assert.equal(restarted.polls()[2].body.instanceId, secondInstanceId);
    assert.equal(restarted.polls()[2].body.previousInstanceId, undefined);
  });

  await t.test("healDeviceConflict truncates 80-char deviceName to 75 chars before appending -<4hex>", async () => {
    const longName = "X".repeat(80);
    const h = await createHarness({
      onFetch: () => jsonResponse({
        deviceIdConflict: true,
        suggestedDeviceId: "pl-12345678-1234-4123-8123-12345678abcd",
      }),
    });
    await seed(h, { deviceName: longName });
    await h.poller.poll();
    const saved = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
    assert.equal(saved.deviceId, "pl-12345678-1234-4123-8123-12345678abcd");
    assert.equal(saved.deviceName.length, 80);
    assert.equal(saved.deviceName, `${"X".repeat(75)}-abcd`);
  });
});

test("P1 #3: 400 IDENTITY_ILLEGAL clears stale industryCode and retries once on poll, heartbeat, and report", async (t) => {
  await t.test("poll recovers from 400 IDENTITY_ILLEGAL without backoff and does not loop when industryCode is empty", async () => {
    const h = await createHarness({
      onFetch: (call) => {
        if (call.init.headers["x-industry-code"]) {
          return jsonResponse({ ok: false, code: "IDENTITY_ILLEGAL" }, 400);
        }
        return jsonResponse({ nextPollAfterMs: 8_000 });
      },
    });
    await seed(h, { industryCode: "6" });
    const outcome = await h.poller.poll();
    assert.deepEqual(outcome, { ok: true, task: null });
    assert.equal(h.polls().length, 2);
    assert.equal(h.polls()[0].init.headers["x-industry-code"], "6");
    assert.equal(h.polls()[1].init.headers["x-industry-code"], undefined);
    assert.equal((await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config)).industryCode, "");
    assert.equal((await h.poller.getStatus()).state, "idle");

    // When industryCode is already empty, 400 IDENTITY_ILLEGAL must not retry.
    const emptyIndustry = await createHarness({
      onFetch: () => jsonResponse({ ok: false, code: "IDENTITY_ILLEGAL" }, 400),
    });
    await seed(emptyIndustry, { industryCode: "" });
    const failed = await emptyIndustry.poller.poll();
    assert.equal(failed.ok, false);
    assert.equal(emptyIndustry.polls().length, 1);
  });

  await t.test("heartbeat and report recover from 400 IDENTITY_ILLEGAL by clearing industryCode once", async () => {
    let releaseTask;
    const taskGate = new Promise((resolve) => { releaseTask = resolve; });
    const heartbeats = [];
    const h = await createHarness({
      taskHeartbeatMs: 25_000,
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async () => {
          await taskGate;
          return { ok: true };
        },
      },
      onFetch: (call) => {
        if (call.url.endsWith("/tasks/poll")) {
          return jsonResponse({
            nextPollAfterMs: 8_000,
            task: { taskId: "plt-id-hb", flowId: "web-page-collector", leaseToken: "lease-id-hb", params: {} },
          });
        }
        if (call.url.endsWith("/heartbeat")) {
          heartbeats.push(call);
          if (call.init.headers["x-industry-code"]) {
            return jsonResponse({ ok: false, code: "IDENTITY_ILLEGAL" }, 400);
          }
          return jsonResponse({ ok: true });
        }
        if (call.url.endsWith("/report")) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: false }, 404);
      },
    });
    await seed(h, { industryCode: "88" });
    const pending = h.poller.poll();
    for (let i = 0; i < 20 && h.armed().length === 0; i += 1) await flushTasks();
    h.armed()[0].fn();
    for (let i = 0; i < 20 && heartbeats.length < 2; i += 1) await flushTasks();
    assert.equal(heartbeats.length, 2);
    assert.equal(heartbeats[0].init.headers["x-industry-code"], "88");
    assert.equal(heartbeats[1].init.headers["x-industry-code"], undefined);
    releaseTask();
    assert.deepEqual(await pending, { ok: true, task: "plt-id-hb" });
    assert.equal(h.reports().length, 1);
    assert.equal(h.reports()[0].init.headers["x-industry-code"], undefined);
    assert.equal((await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config)).industryCode, "");

    // Report-only IDENTITY_ILLEGAL recovery (when heartbeat never fired)
    const reportOnly = await createHarness({
      taskHeartbeatMs: 0,
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async () => ({ ok: true }),
      },
      onFetch: (call) => {
        if (call.url.endsWith("/tasks/poll")) {
          return jsonResponse({
            nextPollAfterMs: 8_000,
            task: { taskId: "plt-id-rep", flowId: "web-page-collector", leaseToken: "lease-id-rep", params: {} },
          });
        }
        if (call.url.endsWith("/report")) {
          if (call.init.headers["x-industry-code"]) {
            return jsonResponse({ ok: false, code: "IDENTITY_ILLEGAL" }, 400);
          }
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: false }, 404);
      },
    });
    await seed(reportOnly, { industryCode: "9" });
    assert.deepEqual(await reportOnly.poller.poll(), { ok: true, task: "plt-id-rep" });
    assert.equal(reportOnly.reports().length, 2);
    assert.equal(reportOnly.reports()[0].init.headers["x-industry-code"], "9");
    assert.equal(reportOnly.reports()[1].init.headers["x-industry-code"], undefined);
    assert.equal((await reportOnly.local.get(FLOW_RELEASE_STORAGE_KEYS.config)).industryCode, "");
  });
});

test("P1 #5: watchdog alarm, relay_connected wake recovery, /report retry & 409 cancelled, heartbeat 409/404, surrogate guard, unknown_key refresh", async (t) => {
  await t.test("restoreAlarmOnWake restores direct alarm when previous.state was relay_connected and Relay is now disabled", async () => {
    const h = await createHarness();
    await seed(h);
    await h.local.set(FLOW_TASK_STORAGE_KEYS.status, {
      state: "relay_connected",
      deviceId: SAVED.deviceId,
      nextPollAt: 0,
    });
    await h.local.set(RELAY_CONFIG_STORAGE_KEY, { enabled: false });
    await h.poller.restoreAlarmOnWake();
    assert.deepEqual(h.lastAlarm(), { op: "create", name: FLOW_TASK_POLL_ALARM, info: { delayInMinutes: 0.5 } });

    // Fallback to 1 min if alarms.create rejects sub-minute delay on older Chrome.
    let rejectedSubMinute = false;
    const legacy = await createHarness({
      onAlarmCreate: (_name, info) => {
        if (info.delayInMinutes < 1) {
          rejectedSubMinute = true;
          throw new Error("Alarm delayInMinutes must be at least 1");
        }
      },
    });
    await seed(legacy);
    await legacy.local.set(FLOW_TASK_STORAGE_KEYS.status, { state: "idle", deviceId: SAVED.deviceId, nextPollAt: 0 });
    await legacy.poller.restoreAlarmOnWake();
    assert.equal(rejectedSubMinute, true);
    assert.equal(legacy.lastAlarm().info.delayInMinutes, 1);
  });

  await t.test("mid-task watchdog alarm is armed on task start and re-armed when onAlarm fires while busy", async () => {
    let releaseTask;
    const taskGate = new Promise((resolve) => { releaseTask = resolve; });
    const h = await createHarness({
      taskHeartbeatMs: 0,
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async () => {
          await taskGate;
          return { ok: true };
        },
      },
      onFetch: (call) => (
        call.url.endsWith("/report")
          ? jsonResponse({ ok: true })
          : jsonResponse({
              nextPollAfterMs: 8_000,
              task: { taskId: "plt-wd-1", flowId: "web-page-collector", leaseToken: "lease-wd-1", params: {} },
            })
      ),
    });
    await seed(h);
    const pending = h.poller.poll();
    for (let i = 0; i < 20 && h.alarmLog.filter((e) => e.op === "create").length < 1; i += 1) await flushTasks();
    assert.deepEqual(h.lastAlarm(), { op: "create", name: FLOW_TASK_POLL_ALARM, info: { delayInMinutes: 1 } });

    // Simulate Chrome firing the one-shot alarm mid-task while busy === true.
    h.alarms.delete(FLOW_TASK_POLL_ALARM);
    const alarmRes = await h.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM });
    assert.deepEqual(alarmRes, { skipped: true, reason: "busy" });
    assert.equal(h.alarms.has(FLOW_TASK_POLL_ALARM), true);
    assert.equal(h.lastAlarm().info.delayInMinutes, 1);

    releaseTask();
    assert.deepEqual(await pending, { ok: true, task: "plt-wd-1" });
    assert.equal(h.lastAlarm().info.delayInMinutes, 0.5);
  });

  await t.test("/report retries transient 5xx and network errors up to 3 attempts (0s, +2s, +5s) and treats 409 cancelled cleanly", async () => {
    let reportCalls = 0;
    const transient = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: { "web-page-collector": async () => ({ ok: true }) },
      onFetch: (call) => {
        if (call.url.endsWith("/report")) {
          reportCalls += 1;
          if (reportCalls === 1) return jsonResponse({ error: "unavailable" }, 503);
          if (reportCalls === 2) throw new Error("socket reset");
          return jsonResponse({ ok: true });
        }
        return jsonResponse({
          nextPollAfterMs: 8_000,
          task: { taskId: "plt-rep-retry", flowId: "web-page-collector", leaseToken: "l-retry", params: {} },
        });
      },
    });
    await seed(transient);
    assert.deepEqual(await transient.poller.poll(), { ok: true, task: "plt-rep-retry" });
    assert.equal(reportCalls, 3);
    assert.deepEqual(transient.sleepLog, [2_000, 5_000]);
    assert.equal((await transient.poller.getStatus()).lastTask.status, "succeeded");

    const cancelled = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: { "web-page-collector": async () => ({ ok: true }) },
      onFetch: (call) => {
        if (call.url.endsWith("/report")) {
          return jsonResponse({ ok: false, code: "lease_mismatch", status: "cancelled" }, 409);
        }
        return jsonResponse({
          nextPollAfterMs: 8_000,
          task: { taskId: "plt-rep-cancel", flowId: "web-page-collector", leaseToken: "l-cancel", params: {} },
        });
      },
    });
    await seed(cancelled);
    assert.deepEqual(await cancelled.poller.poll(), { ok: true, task: "plt-rep-cancel" });
    assert.equal(cancelled.reports().length, 1, "409 must never retry");
    const status = await cancelled.poller.getStatus();
    assert.equal(status.state, "idle");
    assert.equal(status.lastTask.status, "cancelled");
    assert.equal(status.lastError, "");
    assert.equal(cancelled.armed()[0].ms, 8_000, "no 60s backoff on clean cancellation");
  });

  await t.test("heartbeat aborts executor and resets state out of running on 409 queued/reclaimed and 404 task_not_found", async () => {
    for (const [label, hbResponse] of [
      ["409 queued", () => jsonResponse({ ok: false, code: "lease_mismatch", status: "queued", claimedDeviceId: null }, 409)],
      ["409 same-device stale lease", () => jsonResponse({ ok: false, code: "lease_mismatch", status: "claimed", claimedDeviceId: SAVED.deviceId }, 409)],
      ["404 task_not_found", () => jsonResponse({ ok: false, code: "task_not_found" }, 404)],
      ["409 cancelled", () => jsonResponse({ ok: false, code: "lease_mismatch", status: "cancelled", claimedDeviceId: SAVED.deviceId }, 409)],
    ]) {
      let executorSignal = null;
      const h = await createHarness({
        taskHeartbeatMs: 25_000,
        flowReleaseClient: {
          async prepareFlowExecution() {
            return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
          },
        },
        executors: {
          "web-page-collector": async (_params, opts) => {
            executorSignal = opts.signal;
            await new Promise((_, reject) => {
              opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            });
          },
        },
        onFetch: (call) => {
          if (call.url.endsWith("/tasks/poll")) {
            return jsonResponse({
              nextPollAfterMs: 8_000,
              task: { taskId: "plt-hb-abort", flowId: "web-page-collector", leaseToken: "lease-hb-abort", params: {} },
            });
          }
          if (call.url.endsWith("/heartbeat")) return hbResponse();
          return jsonResponse({ ok: true });
        },
      });
      await seed(h);
      const pending = h.poller.poll();
      for (let i = 0; i < 20 && h.armed().length === 0; i += 1) await flushTasks();
      h.armed()[0].fn();
      const outcome = await pending;
      assert.equal(executorSignal?.aborted, true, label);
      assert.equal(h.reports().length, 0, label);
      assert.deepEqual(outcome, { ok: true, task: "plt-hb-abort" }, label);
      const status = await h.poller.getStatus();
      assert.equal(status.state, "idle", `${label} must reset persisted state out of running`);
      assert.equal(status.lastTask.taskId, "plt-hb-abort", label);
    }
  });

  await t.test("clampResult never emits lone UTF-16 surrogates when truncating emoji payloads", async () => {
    const h = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution() {
          return { allowed: true, mode: "remote", payload: {}, paramsCap: {} };
        },
      },
      executors: {
        "web-page-collector": async () => ({ emojis: "😀".repeat(100_000) }),
      },
      onFetch: (call) => (
        call.url.endsWith("/report")
          ? jsonResponse({ ok: true })
          : jsonResponse({
              nextPollAfterMs: 60_000,
              task: { taskId: "plt-emoji", flowId: "web-page-collector", leaseToken: "lease-emoji", params: {} },
            })
      ),
    });
    await seed(h);
    await h.poller.poll();
    const result = h.reports()[0].body.result;
    assert.equal(result.truncated, true);
    assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength <= FLOW_TASK_DEFAULTS.maxResultBytes);
    assert.equal(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(result.preview),
      false,
      "preview must not contain unpaired UTF-16 surrogates",
    );
  });

  await t.test("unknown_key triggers refreshSigningKeys once and retries prepareFlowExecution once", async () => {
    let prepareCount = 0;
    let refreshCount = 0;
    let execCount = 0;
    const h = await createHarness({
      flowReleaseClient: {
        async prepareFlowExecution() {
          prepareCount += 1;
          if (prepareCount === 1) {
            return { allowed: false, mode: "remote", decision: "unknown_key", message: "未知签名公钥" };
          }
          return { allowed: true, mode: "remote", payload: { v: 2 }, paramsCap: {} };
        },
        async refreshSigningKeys({ signal }) {
          assert.ok(signal instanceof AbortSignal);
          refreshCount += 1;
          return { ok: true, keys: { "key-2": "pub-2" } };
        },
      },
      executors: {
        "web-page-collector": async () => {
          execCount += 1;
          return { refreshed: true };
        },
      },
      onFetch: (call) => (
        call.url.endsWith("/report")
          ? jsonResponse({ ok: true })
          : jsonResponse({
              nextPollAfterMs: 8_000,
              task: { taskId: "plt-uk-1", flowId: "web-page-collector", leaseToken: "lease-uk-1", params: {} },
            })
      ),
    });
    await seed(h);
    assert.deepEqual(await h.poller.poll(), { ok: true, task: "plt-uk-1" });
    assert.equal(prepareCount, 2);
    assert.equal(refreshCount, 1);
    assert.equal(execCount, 1);
    assert.equal(h.reports()[0].body.status, "succeeded");
    assert.deepEqual(h.reports()[0].body.result, { refreshed: true });
  });
});

test("P1 #6: host permission pre-check, 403 cross_site_forbidden classification, and headless bridge fail-fast", async (t) => {
  await t.test("missing gateway host permission sets permission_required without sending poll requests", async () => {
    const checkedOrigins = [];
    const h = await createHarness({
      packagedDefaults: { enabled: true, locked: false, baseUrl: "https://10.2.31.12:21006/aipaas-cgw/ai-agent-node" },
      permissions: {
        async contains(query) {
          checkedOrigins.push(query);
          return false;
        },
      },
      onFetch: () => assert.fail("must not send fetch when host permission is missing"),
    });
    await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: "https://10.2.31.12:21006/aipaas-cgw/ai-agent-node",
      deviceId: "pl-perm-device",
      deviceName: "Test2 Browser",
    });
    const outcome = await h.poller.poll();
    assert.deepEqual(outcome, { ok: false, code: "permission_required" });
    assert.deepEqual(checkedOrigins, [{ origins: ["https://10.2.31.12/*"] }]);
    assert.equal(h.calls.length, 0);
    const status = await h.poller.getStatus();
    assert.equal(status.state, "permission_required");
    assert.equal(status.lastError, "permission_required");
  });

  await t.test("HTTP 403 cross_site_forbidden is classified distinctly from auth_required", async () => {
    const h = await createHarness({
      permissions: { async contains() { return true; } },
      onFetch: () => jsonResponse({ ok: false, code: "cross_site_forbidden" }, 403),
    });
    await seed(h);
    const outcome = await h.poller.poll();
    assert.deepEqual(outcome, { ok: false, code: "cross_site_forbidden" });
    const status = await h.poller.getStatus();
    assert.equal(status.state, "permission_required");
    assert.equal(status.lastError, "cross_site_forbidden");
  });

  await t.test("headless bridge execution forces interactive: false and fails fast with PAGE_ACCESS_DENIED", async (st) => {
    const previousChrome = globalThis.chrome;
    st.after(() => { globalThis.chrome = previousChrome; });
    const promptCalls = [];
    globalThis.chrome = {
      permissions: {
        async contains({ permissions }) {
          if (permissions?.includes("tabs")) return true;
          return false;
        },
        async request() {
          promptCalls.push("permissions.request");
          return false;
        },
        async addHostAccessRequest() {
          promptCalls.push("addHostAccessRequest");
        },
      },
      runtime: {
        async sendMessage(msg) {
          promptCalls.push(msg?.type || "sendMessage");
          return { granted: false };
        },
      },
      tabs: {
        async get(id) {
          return { id, windowId: 1, active: true, url: "https://ungranted.example/page" };
        },
      },
      scripting: {
        async executeScript() {
          assert.fail("must not execute script on ungranted origin");
        },
      },
    };

    const executor = createBridgeExecutor({
      allowedOrigins: ["*"],
      createEnv: () => ({
        getSettings: async () => ({ agentBridgeEnabled: true, agentBridgeOrigins: ["*"] }),
        tabs: {
          get: (id) => globalThis.chrome.tabs.get(id),
          query: async () => [{ id: 5, windowId: 1, active: true, url: "https://ungranted.example/page" }],
        },
        inject,
        injectFrames,
        cdp: { send: async () => ({}) },
        clipboard: { write: async () => ({ via: "mock" }) },
        platform: () => "mac",
        sleep: async () => {},
        now: () => 1_700_000_000_000,
        extensionVersion: () => "0.12.2",
      }),
    });

    const res = await executor.execute("bridge.read:extract_page", { tabId: 5 });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "PAGE_ACCESS_DENIED");
    assert.deepEqual(promptCalls, [], "headless bridge must never invoke interactive permission prompts");
  });
});

test("dedup: lastInstanceId only advances after a 2xx non-conflict poll, so quick reloads never fake a conflict", async (t) => {
  await t.test("two reloads before any accepted poll keep handing off the last acknowledged instance", async () => {
    const local = createMemoryStorage();
    const first = await createHarness({ storage: local, onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await seed(first);
    await first.poller.poll();
    const acknowledged = first.polls()[0].body.instanceId;
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), acknowledged);

    // Reload #1: fresh session, poll never reaches the server.
    const reload1 = await createHarness({
      storage: local,
      onFetch: () => { throw new Error("offline"); },
    });
    await reload1.poller.poll();
    const transient = reload1.polls()[0].body.instanceId;
    assert.notEqual(transient, acknowledged);
    assert.equal(reload1.polls()[0].body.previousInstanceId, acknowledged);
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), acknowledged, "unacknowledged mint must not clobber lastInstanceId");

    // Reload #2: still hands off the acknowledged id, never the transient one.
    const reload2 = await createHarness({ storage: local, onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await reload2.poller.poll();
    const current = reload2.polls()[0].body.instanceId;
    assert.notEqual(current, transient);
    assert.equal(reload2.polls()[0].body.previousInstanceId, acknowledged);
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), current);
    await reload2.poller.pollNow();
    assert.equal(reload2.polls()[1].body.previousInstanceId, undefined);
  });

  await t.test("service-worker restart inside the same browser session keeps the pending handoff", async () => {
    const local = createMemoryStorage();
    await local.set(FLOW_TASK_STORAGE_KEYS.lastInstanceId, "inst-acknowledged");
    const session = createMemoryStorage();
    const before = await createHarness({
      storage: local,
      sessionStorage: session,
      onFetch: () => jsonResponse({}, 503),
    });
    await seed(before);
    await before.poller.poll();
    const minted = before.polls()[0].body.instanceId;
    assert.equal(before.polls()[0].body.previousInstanceId, "inst-acknowledged");

    // Same session storage (SW restart), module memory lost.
    const after = await createHarness({
      storage: local,
      sessionStorage: session,
      onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }),
    });
    await after.poller.poll();
    assert.equal(after.polls()[0].body.instanceId, minted);
    assert.equal(after.polls()[0].body.previousInstanceId, "inst-acknowledged");
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), minted);
  });

  await t.test("a deviceIdConflict response does not persist lastInstanceId; the next accepted poll does", async () => {
    const local = createMemoryStorage();
    await local.set(FLOW_TASK_STORAGE_KEYS.lastInstanceId, "inst-old");
    const h = await createHarness({
      storage: local,
      onFetch: (call, calls) => (
        calls.filter(item => item.url.endsWith("/tasks/poll")).length === 1
          ? jsonResponse({ deviceIdConflict: true, suggestedDeviceId: "pl-conflict-healed-1234" })
          : jsonResponse({ nextPollAfterMs: 8_000 })
      ),
    });
    await seed(h);
    await h.poller.poll();
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), "inst-old");
    await h.poller.pollNow();
    assert.equal(h.polls()[1].body.deviceId, "pl-conflict-healed-1234");
    assert.equal(await local.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId), h.polls()[1].body.instanceId);
  });
});

test("dedup: stable per-profile UUID marker in browserProfileHint, rotated on clone heal", async (t) => {
  await t.test("direct poll creates the marker once and reuses it", async () => {
    const h = await createHarness({ onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await seed(h);
    assert.equal(await h.local.get(PROFILE_MARKER_STORAGE_KEY), undefined);
    await h.poller.poll();
    const marker = await h.local.get(PROFILE_MARKER_STORAGE_KEY);
    assert.match(marker, UUID_V4_RE);
    await h.poller.pollNow();
    assert.equal(await h.local.get(PROFILE_MARKER_STORAGE_KEY), marker);
    const expected = detectBrowserProfileHint(h.navigator, { profileMarker: marker });
    assert.ok(expected.endsWith(marker), "hint carries the UUID suffix instead of a generic macOS · chrome/N");
    assert.equal(h.polls()[0].body.browserProfileHint, expected);
    assert.equal(h.polls()[1].body.browserProfileHint, expected);
  });

  await t.test("an existing Hub/Relay marker is preserved as-is", async () => {
    const h = await createHarness({ onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await seed(h);
    await h.local.set(PROFILE_MARKER_STORAGE_KEY, "11111111-2222-4333-8444-555555555555");
    await h.poller.poll();
    assert.equal(await h.local.get(PROFILE_MARKER_STORAGE_KEY), "11111111-2222-4333-8444-555555555555");
    assert.equal(
      h.polls()[0].body.browserProfileHint,
      detectBrowserProfileHint(h.navigator, { profileMarker: "11111111-2222-4333-8444-555555555555" }),
    );
  });

  await t.test("read-only marker storage degrades to the generic hint without failing the poll", async () => {
    const inner = createMemoryStorage();
    const readOnlyMarker = {
      ...inner,
      async set(key, value) {
        if (key === PROFILE_MARKER_STORAGE_KEY) throw new Error("read-only");
        return inner.set(key, value);
      },
    };
    const h = await createHarness({ storage: readOnlyMarker, onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await seed(h);
    assert.deepEqual(await h.poller.poll(), { ok: true, task: null });
    assert.equal(h.polls()[0].body.browserProfileHint, detectBrowserProfileHint(h.navigator));
  });

  await t.test("getOrCreateProfileMarker / rotateProfileMarker work on chrome-style and broken areas", async () => {
    const bag = {};
    const chromeArea = {
      async get(key) { return Object.hasOwn(bag, key) ? { [key]: bag[key] } : {}; },
      async set(items) { Object.assign(bag, items); },
      async remove(key) { delete bag[key]; },
      async clear() {},
    };
    const created = await getOrCreateProfileMarker(chromeArea);
    assert.match(created, UUID_V4_RE);
    assert.equal(bag[PROFILE_MARKER_STORAGE_KEY], created);
    assert.equal(await getOrCreateProfileMarker(chromeArea), created);
    const rotated = await rotateProfileMarker(chromeArea);
    assert.match(rotated, UUID_V4_RE);
    assert.notEqual(rotated, created);
    assert.equal(bag[PROFILE_MARKER_STORAGE_KEY], rotated);

    assert.equal(await getOrCreateProfileMarker({ async get() { return {}; } }), "", "no setter → empty, never throws");
    assert.equal(await getOrCreateProfileMarker({ get: 1 }), "", "unusable area → empty, never throws");
    const silentNoop = { async get() { return undefined; }, async set(_key, _value) {} };
    assert.equal(await getOrCreateProfileMarker(silentNoop), "", "write that does not stick is not reported as stable");
  });

  await t.test("healDeviceConflict rotates the marker so cloned browsers diverge, without writing replacedDeviceId", async () => {
    const h = await createHarness({
      onFetch: (call, calls) => (
        calls.filter(item => item.url.endsWith("/tasks/poll")).length === 1
          ? jsonResponse({ deviceIdConflict: true, suggestedDeviceId: "pl-clone-healed-abcd" })
          : jsonResponse({ nextPollAfterMs: 8_000 })
      ),
    });
    await seed(h);
    await h.local.set(PROFILE_MARKER_STORAGE_KEY, "cloned-marker-shared");
    assert.deepEqual(await h.poller.poll(), { ok: true, healed: true });
    assert.match(h.polls()[0].body.browserProfileHint, /cloned-marker-shared$/);
    const rotated = await h.local.get(PROFILE_MARKER_STORAGE_KEY);
    assert.match(rotated, UUID_V4_RE);
    assert.notEqual(rotated, "cloned-marker-shared");
    assert.equal(await h.local.get(PENDING_REPLACED_DEVICE_ID_KEY), undefined, "clone heal must never mark a replacement");

    await h.poller.pollNow();
    assert.equal(h.polls()[1].body.deviceId, "pl-clone-healed-abcd");
    assert.equal(h.polls()[1].body.replacedDeviceId, undefined);
    assert.equal(h.polls()[1].body.browserProfileHint, detectBrowserProfileHint(h.navigator, { profileMarker: rotated }));
  });
});

test("dedup: 401 relay_unauthorized rotation sends explicit replacedDeviceId until the first accepted poll", async (t) => {
  assert.equal(PENDING_REPLACED_DEVICE_ID_KEY, "pagelens.flowRelease.pendingReplacedDeviceId.v1");
  assert.equal(FLOW_TASK_STORAGE_KEYS.pendingReplacedDeviceId, PENDING_REPLACED_DEVICE_ID_KEY);

  await t.test("inline rotation persists the old id, carries it, and clears it on 2xx", async () => {
    const h = await createHarness({
      onFetch: () => (
        h.polls().length === 1
          ? jsonResponse({ ok: false, code: "relay_unauthorized" }, 401)
          : jsonResponse({ nextPollAfterMs: 8_000 })
      ),
    });
    await seed(h, { deviceId: "pl-legacy-relay-device" });
    assert.equal(h.polls().length, 0);
    assert.deepEqual(await h.poller.poll(), { ok: true, task: null });
    assert.equal(h.polls()[0].body.replacedDeviceId, undefined);
    const rotatedId = h.polls()[1].body.deviceId;
    assert.notEqual(rotatedId, "pl-legacy-relay-device");
    assert.equal(h.polls()[1].body.replacedDeviceId, "pl-legacy-relay-device");
    assert.equal(await h.local.get(PENDING_REPLACED_DEVICE_ID_KEY), undefined, "cleared after accepted poll");
    await h.poller.pollNow();
    assert.equal(h.polls()[2].body.replacedDeviceId, undefined);
  });

  await t.test("a failed retry keeps replacedDeviceId pending for the next poll", async () => {
    let n = 0;
    const h = await createHarness({
      onFetch: (call) => {
        if (!call.url.endsWith("/tasks/poll")) return jsonResponse({ ok: true });
        n += 1;
        if (n === 1) return jsonResponse({ ok: false, code: "relay_unauthorized" }, 401);
        if (n === 2) return jsonResponse({}, 503);
        return jsonResponse({ nextPollAfterMs: 8_000 });
      },
    });
    await seed(h, { deviceId: "pl-legacy-relay-device" });
    await h.poller.poll();
    assert.equal(await h.local.get(PENDING_REPLACED_DEVICE_ID_KEY), "pl-legacy-relay-device");
    await h.poller.pollNow();
    assert.equal(h.polls()[2].body.replacedDeviceId, "pl-legacy-relay-device");
    assert.equal(h.polls()[2].body.deviceId, h.polls()[1].body.deviceId);
    assert.equal(await h.local.get(PENDING_REPLACED_DEVICE_ID_KEY), undefined);
  });

  await t.test("injected flowRelease.rotateDeviceIdForDirect also records the replaced id", async () => {
    const h = await createHarness({
      flowRelease: {
        async rotateDeviceIdForDirect() {
          const current = await h.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
          await h.local.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...current, deviceId: "pl-injected-rotated" });
          await h.local.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-injected-rotated");
          return { ok: true, deviceId: "pl-injected-rotated" };
        },
      },
      onFetch: () => (
        h.polls().length === 1
          ? jsonResponse({ ok: false, code: "relay_unauthorized" }, 401)
          : jsonResponse({ nextPollAfterMs: 8_000 })
      ),
    });
    await seed(h);
    await h.poller.poll();
    assert.equal(h.polls()[1].body.deviceId, "pl-injected-rotated");
    assert.equal(h.polls()[1].body.replacedDeviceId, SAVED.deviceId);
    assert.equal(await h.local.get(PENDING_REPLACED_DEVICE_ID_KEY), undefined);
  });

  await t.test("a pending id equal to the current deviceId is never sent", async () => {
    const h = await createHarness({ onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await seed(h);
    await h.local.set(PENDING_REPLACED_DEVICE_ID_KEY, SAVED.deviceId);
    await h.poller.poll();
    assert.equal(h.polls()[0].body.replacedDeviceId, undefined);
  });

  await t.test("revocation clears the pending replacement", async () => {
    const h = await createHarness({ onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }) });
    await seed(h);
    await h.local.set(PENDING_REPLACED_DEVICE_ID_KEY, "pl-some-old-device");
    const revoked = await h.poller.onDeviceRevoked({ deviceId: SAVED.deviceId });
    assert.equal(revoked.state, "revoked");
    assert.equal(await h.local.get(PENDING_REPLACED_DEVICE_ID_KEY), undefined);
  });
});

test("reconnect: fast backoff ladder, manual/event retries reset it, and sw.js wires online + permissions.onAdded", async (t) => {
  await t.test("pollNow resets the failure streak by default; resetBackoff:false escalates", async () => {
    const h = await createHarness({ onFetch: () => jsonResponse({}, 503) });
    await seed(h);
    for (let i = 0; i < 4; i += 1) await h.poller.poll();
    assert.equal(h.armed()[0].ms, 30_000, "4th failure reaches the 30s cap");
    await h.poller.pollNow();
    assert.equal(h.armed().length, 1);
    assert.equal(h.armed()[0].ms, 3_000, "manual retry restarts at 3s instead of escalating");
    await h.poller.pollNow({ resetBackoff: false });
    assert.equal(h.armed()[0].ms, 8_000);
    await h.poller.pollNow({ waitForInFlight: true });
    assert.equal(h.armed()[0].ms, 3_000, "joined manual poll also resets");
  });

  await t.test("kick({resetBackoff:true}) cancels the pending backoff and reconnects immediately", async () => {
    let online = false;
    const h = await createHarness({
      onFetch: () => {
        if (!online) throw new Error("offline");
        return jsonResponse({ nextPollAfterMs: 8_000 });
      },
    });
    await seed(h);
    for (let i = 0; i < 3; i += 1) await h.poller.poll();
    assert.equal(h.armed()[0].ms, 15_000);
    await h.poller.kick();
    assert.equal(h.armed()[0].ms, 30_000, "plain kick keeps escalating to the 30s cap");
    assert.equal(h.lastAlarm().info.delayInMinutes, 0.5);
    online = true;
    const pollsBefore = h.polls().length;
    const result = await h.poller.kick({ resetBackoff: true });
    assert.deepEqual(result, { ok: true, task: null });
    assert.equal(h.polls().length, pollsBefore + 1);
    assert.equal((await h.poller.getStatus()).state, "idle");
    online = false;
    await h.poller.poll();
    assert.equal(h.armed()[0].ms, 3_000, "streak was reset by the event-driven kick");
  });

  await t.test("permission grant + kick clears permission_required right away", async () => {
    let granted = false;
    const h = await createHarness({
      permissions: { async contains() { return granted; } },
      onFetch: () => jsonResponse({ nextPollAfterMs: 8_000 }),
    });
    await seed(h);
    assert.deepEqual(await h.poller.poll(), { ok: false, code: "permission_required" });
    assert.equal((await h.poller.getStatus()).state, "permission_required");
    granted = true;
    assert.deepEqual(await h.poller.kick({ resetBackoff: true }), { ok: true, task: null });
    assert.equal((await h.poller.getStatus()).state, "idle");
  });

  await t.test("sw.js routes online and permissions.onAdded through the guarded wakeIfDegraded", () => {
    const source = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
    assert.match(source, /flowTasks\.wakeIfDegraded\?\.\(\{ reason, force: true \}\)/);
    assert.doesNotMatch(source, /flowTasks\.kick\?\.\(\{ resetBackoff: true \}\)/, "online must not bypass 429/revoked via a raw kick");
    assert.match(source, /self\.addEventListener\("online", \(\) => wakeFlowTasks\("online"\)\)/);
    assert.match(source, /chrome\.permissions\?\.onAdded\?\.addListener\(\(added\) => \{\s*if \(added\?\.origins\?\.length\) wakeFlowTasks\("permissions_added"\);/);
  });
});

test("auto-reconnect: wakeIfDegraded wakes degraded direct polling and strictly skips terminal, relay, 429, foreign-origin, cooldown and healthy cases", async (t) => {
  // mode: "ok" (8s idle) | "ok60" (60s idle) | "offline" | "auth" | "429"
  async function degradedHarness(initialMode = "offline", overrides = {}) {
    const ctl = { mode: initialMode };
    const h = await createHarness({
      ...overrides,
      onFetch: () => {
        if (ctl.mode === "offline") throw new Error("offline");
        if (ctl.mode === "auth") return jsonResponse({ error: "login" }, 401);
        if (ctl.mode === "429") return jsonResponse({}, 429, { "Retry-After": "90" });
        return jsonResponse({ nextPollAfterMs: ctl.mode === "ok60" ? 60_000 : 8_000 });
      },
    });
    await seed(h);
    return { h, ctl };
  }

  await t.test("contract: message type, 30s auth backoff and the poller surface", () => {
    assert.equal(FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED, "pl.flowTasks.wakeIfDegraded");
    assert.equal(FLOW_TASK_DEFAULTS.authBackoffMs, 30_000);
    const installed = installFlowTaskPoller({
      packagedDefaults: { enabled: false },
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      alarms: { async create() {}, async clear() {} },
    });
    assert.equal(typeof installed.wakeIfDegraded, "function");
  });

  await t.test("backoff (network) wakes with resetBackoff and reconnects to idle", async () => {
    const { h, ctl } = await degradedHarness("offline");
    for (let i = 0; i < 4; i += 1) await h.poller.poll();
    assert.equal(h.armed()[0].ms, 30_000);
    assert.equal((await h.poller.getStatus()).state, "backoff");
    ctl.mode = "ok";
    const pollsBefore = h.polls().length;
    const result = await h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    assert.equal(result.woke, true);
    assert.equal(result.reason, "window_focus");
    assert.equal(result.trigger, "backoff");
    assert.equal(result.previousState, "backoff");
    assert.deepEqual(result.kick, { ok: true, task: null });
    assert.equal(h.polls().length, pollsBefore + 1);
    assert.equal((await h.poller.getStatus()).state, "idle");
    ctl.mode = "offline";
    await h.poller.poll();
    assert.equal(h.armed()[0].ms, 3_000, "the wake reset the failure ladder");
  });

  await t.test("fire-and-forget: reply returns before the poll finishes and polling follows", async () => {
    const { h, ctl } = await degradedHarness("offline");
    await h.poller.poll();
    ctl.mode = "ok";
    const result = await h.poller.wakeIfDegraded({ reason: "sidepanel_open" });
    assert.equal(result.woke, true);
    assert.equal(result.kick, undefined);
    for (let i = 0; i < 20 && (await h.poller.getStatus()).state !== "idle"; i += 1) await flushTasks();
    assert.equal((await h.poller.getStatus()).state, "idle");
  });

  await t.test("auth_required wakes immediately instead of waiting for the auth backoff", async () => {
    const { h, ctl } = await degradedHarness("auth");
    assert.equal((await h.poller.poll()).code, "auth_required");
    ctl.mode = "ok";
    const result = await h.poller.wakeIfDegraded({ reason: "gateway_nav", origin: GATEWAY, wait: true });
    assert.equal(result.trigger, "auth_required");
    assert.deepEqual(result.kick, { ok: true, task: null });
    assert.equal((await h.poller.getStatus()).state, "idle");
  });

  await t.test("permission_required wakes once the host permission is granted", async () => {
    let granted = false;
    const { h } = await degradedHarness("ok", { permissions: { async contains() { return granted; } } });
    assert.deepEqual(await h.poller.poll(), { ok: false, code: "permission_required" });
    granted = true;
    const result = await h.poller.wakeIfDegraded({ reason: "permissions_added", force: true, wait: true });
    assert.equal(result.trigger, "permission_required");
    assert.deepEqual(result.kick, { ok: true, task: null });
    assert.equal((await h.poller.getStatus()).state, "idle");
  });

  await t.test("429 rate_limited backoff is never bypassed (even with force) until Retry-After elapses", async () => {
    const { h, ctl } = await degradedHarness("429");
    assert.equal((await h.poller.poll()).code, "rate_limited");
    const status = await h.poller.getStatus();
    assert.equal(status.nextPollAt, h.clock.now + 90_000);
    ctl.mode = "ok";
    const pollsBefore = h.polls().length;
    for (const opts of [{ reason: "window_focus" }, { reason: "online", force: true }, { reason: "gateway_tab", origin: GATEWAY }]) {
      const skipped = await h.poller.wakeIfDegraded(opts);
      assert.equal(skipped.ok, true);
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, "rate_limited");
      assert.equal(skipped.nextPollAt, status.nextPollAt);
    }
    h.clock.now += 89_999;
    assert.equal((await h.poller.wakeIfDegraded({ reason: "window_focus" })).reason, "rate_limited");
    assert.equal(h.polls().length, pollsBefore, "no poll while Retry-After is pending");
    h.clock.now += 1;
    const woke = await h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(woke.trigger, "backoff");
    assert.equal(h.polls().length, pollsBefore + 1);
    assert.equal((await h.poller.getStatus()).state, "idle");
  });

  await t.test("revoked device is never woken", async () => {
    const { h, ctl } = await degradedHarness("offline");
    await h.poller.poll();
    await h.poller.onDeviceRevoked({ deviceId: SAVED.deviceId });
    ctl.mode = "ok";
    const pollsBefore = h.polls().length;
    for (const opts of [{ reason: "window_focus" }, { reason: "online", force: true }]) {
      const result = await h.poller.wakeIfDegraded(opts);
      assert.equal(result.skipped, true);
      assert.equal(result.reason, "revoked");
    }
    assert.equal(h.polls().length, pollsBefore);
    assert.equal((await h.poller.getStatus()).state, "revoked");
  });

  await t.test("disabled / paused polling is never woken", async () => {
    const stopped = await degradedHarness("offline");
    await stopped.h.poller.poll();
    await stopped.h.poller.stop();
    const disabled = await stopped.h.poller.wakeIfDegraded({ reason: "online", force: true });
    assert.equal(disabled.skipped, true);
    assert.equal(disabled.reason, "disabled");

    const off = await createHarness({ packagedDefaults: { ...PACKAGED, enabled: false, locked: false } });
    await seed(off);
    await off.local.set(FLOW_TASK_STORAGE_KEYS.status, { state: "backoff", deviceId: SAVED.deviceId, lastError: "network" });
    const notEnabled = await off.poller.wakeIfDegraded({ reason: "window_focus" });
    assert.equal(notEnabled.skipped, true);
    assert.equal(notEnabled.reason, "disabled");
    assert.equal(off.polls().length, 0);

    const paused = await createHarness();
    await seed(paused, { taskPollingEnabled: false });
    await paused.local.set(FLOW_RELEASE_TASK_POLLING_KEY, false);
    await paused.local.set(FLOW_TASK_STORAGE_KEYS.status, { state: "backoff", deviceId: SAVED.deviceId, lastError: "network" });
    assert.equal((await paused.poller.readConfig()).taskPollingEnabled, false);
    const pausedResult = await paused.poller.wakeIfDegraded({ reason: "window_focus", force: true });
    assert.equal(pausedResult.skipped, true);
    assert.equal(pausedResult.reason, "polling_disabled");
    assert.equal(paused.polls().length, 0);
  });

  await t.test("relay aggregation and relay_connected (relay enabled) are never woken; stale relay_connected with relay disabled is", async () => {
    const aggregating = await degradedHarness("offline");
    await aggregating.h.poller.poll();
    aggregating.h.poller.attachRelayClient({ isAggregating: () => true });
    const agg = await aggregating.h.poller.wakeIfDegraded({ reason: "online", force: true });
    assert.equal(agg.skipped, true);
    assert.equal(agg.reason, "relay_connected");

    const { h } = await degradedHarness("ok");
    await h.local.set(FLOW_TASK_STORAGE_KEYS.status, {
      state: "relay_connected",
      deviceId: SAVED.deviceId,
      nextPollAt: 0,
      lastPollAt: h.clock.now - 60_000,
    });
    await h.local.set(RELAY_CONFIG_STORAGE_KEY, { enabled: true });
    const relayOn = await h.poller.wakeIfDegraded({ reason: "window_focus" });
    assert.equal(relayOn.skipped, true);
    assert.equal(relayOn.reason, "relay_connected");
    assert.equal(h.polls().length, 0);

    await h.local.set(RELAY_CONFIG_STORAGE_KEY, { enabled: false });
    const relayOff = await h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(relayOff.woke, true);
    assert.equal(relayOff.trigger, "relay_connected_stale");
    assert.equal(h.polls().length, 1);
  });

  await t.test("an in-flight poll or task is never interrupted", async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const ctl = { block: false };
    const h = await createHarness({
      onFetch: async () => {
        if (ctl.block) await gate;
        return jsonResponse({}, 503);
      },
    });
    await seed(h);
    await h.poller.poll();
    ctl.block = true;
    const inflight = h.poller.poll();
    for (let i = 0; i < 20 && h.polls().length < 2; i += 1) await flushTasks();
    assert.equal(h.polls().length, 2);
    const result = await h.poller.wakeIfDegraded({ reason: "online", force: true });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "in_flight");
    release();
    await inflight;
    assert.equal(h.polls().length, 2);
  });

  await t.test("origin filter: only gateway-origin navigations wake; invalid origins/base URLs are ignored safely", async () => {
    const { h, ctl } = await degradedHarness("offline");
    await h.poller.poll();
    ctl.mode = "ok";
    for (const origin of ["https://other.example", "http://gateway.example", "not a url", "chrome://extensions", "https://gateway.example.evil.com"]) {
      const result = await h.poller.wakeIfDegraded({ reason: "gateway_nav", origin });
      assert.equal(result.skipped, true, origin);
      assert.equal(result.reason, "origin_mismatch", origin);
    }
    assert.equal(h.polls().length, 1);
    const woke = await h.poller.wakeIfDegraded({ reason: "gateway_tab", origin: `${GATEWAY}/workbench?x=1`, wait: true });
    assert.equal(woke.woke, true);
    assert.equal(h.polls().length, 2);

    const broken = await createHarness({ packagedDefaults: { ...PACKAGED, baseUrl: "::not-a-url::" } });
    await seed(broken);
    await broken.local.set(FLOW_TASK_STORAGE_KEYS.status, { state: "backoff", deviceId: SAVED.deviceId, lastError: "network" });
    const brokenResult = await broken.poller.wakeIfDegraded({ reason: "gateway_nav", origin: GATEWAY, force: true });
    assert.equal(brokenResult.ok, true, "an invalid gateway URL never throws");
    assert.equal(brokenResult.skipped, true);
    assert.ok(["disabled", "origin_mismatch"].includes(brokenResult.reason), brokenResult.reason);
    assert.equal(broken.polls().length, 0);
  });

  await t.test("passive 5s cooldown absorbs event storms; force skips the cooldown only", async () => {
    const { h, ctl } = await degradedHarness("offline");
    await h.poller.poll();
    const first = await h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(first.woke, true);
    assert.equal((await h.poller.getStatus()).state, "backoff", "still offline after the wake");
    const pollsAfterFirst = h.polls().length;
    for (const reason of ["gateway_tab", "gateway_nav", "window_focus"]) {
      const result = await h.poller.wakeIfDegraded({ reason, ...(reason === "window_focus" ? {} : { origin: GATEWAY }) });
      assert.equal(result.skipped, true);
      assert.equal(result.reason, "cooldown");
      assert.ok(result.retryInMs > 0 && result.retryInMs <= 5_000);
    }
    assert.equal(h.polls().length, pollsAfterFirst);
    const forced = await h.poller.wakeIfDegraded({ reason: "sidepanel_open", force: true, wait: true });
    assert.equal(forced.woke, true);
    assert.equal(h.polls().length, pollsAfterFirst + 1);
    h.clock.now += 4_999;
    assert.equal((await h.poller.wakeIfDegraded({ reason: "window_focus" })).reason, "cooldown");
    h.clock.now += 1;
    ctl.mode = "ok";
    const after = await h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(after.woke, true);
    assert.equal((await h.poller.getStatus()).state, "idle");
  });

  await t.test("concurrent wake events in the same tick only kick once", async () => {
    const { h, ctl } = await degradedHarness("offline");
    await h.poller.poll();
    ctl.mode = "ok";
    const pollsBefore = h.polls().length;
    const [a, b, c] = await Promise.all([
      h.poller.wakeIfDegraded({ reason: "window_focus", force: true, wait: true }),
      h.poller.wakeIfDegraded({ reason: "gateway_tab", origin: GATEWAY, force: true }),
      h.poller.wakeIfDegraded({ reason: "online", force: true }),
    ]);
    assert.equal(a.woke, true);
    assert.equal(b.skipped, true);
    assert.equal(c.skipped, true);
    assert.ok(["wake_in_flight", "in_flight"].includes(b.reason));
    assert.equal(h.polls().length, pollsBefore + 1);
  });

  await t.test("healthy idle is left alone; overdue or stale idle (sleep/lock) wakes", async () => {
    const stale = await degradedHarness("ok60");
    await stale.h.poller.poll();
    assert.equal((await stale.h.poller.getStatus()).state, "idle");
    assert.equal((await stale.h.poller.wakeIfDegraded({ reason: "window_focus" })).reason, "healthy");
    stale.h.clock.now += 34_999;
    assert.equal((await stale.h.poller.wakeIfDegraded({ reason: "window_focus" })).reason, "healthy");
    assert.equal(stale.h.polls().length, 1);
    stale.h.clock.now += 1;
    const staleWake = await stale.h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(staleWake.trigger, "idle_stale");
    assert.equal(stale.h.polls().length, 2);

    const overdue = await degradedHarness("ok");
    await overdue.h.poller.poll();
    overdue.h.clock.now += 7_999;
    assert.equal((await overdue.h.poller.wakeIfDegraded({ reason: "window_focus" })).reason, "healthy");
    overdue.h.clock.now += 1;
    const overdueWake = await overdue.h.poller.wakeIfDegraded({ reason: "window_focus", wait: true });
    assert.equal(overdueWake.trigger, "idle_overdue");
    assert.equal(overdue.h.polls().length, 2);
  });

  await t.test("handleMessage routes WAKE_IF_DEGRADED with sidepanel_open default reason", async () => {
    const { h, ctl } = await degradedHarness("offline");
    await h.poller.poll();
    ctl.mode = "ok";
    const result = await h.poller.handleMessage({ type: FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED });
    assert.equal(result.woke, true);
    assert.equal(result.reason, "sidepanel_open");
    const again = await h.poller.handleMessage({ type: FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED, reason: "sidepanel_visible" });
    assert.equal(again.skipped, true);
  });

  await t.test("sw.js wires zero-permission wake listeners and a panel-gated wake message", () => {
    const source = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
    assert.match(source, /chrome\.webNavigation\?\.onCompleted\?\.addListener\(\(details\) => \{\s*if \(details\?\.frameId !== 0\) return;[\s\S]{0,120}passiveWakeFlowTasks\("gateway_nav", origin\)/);
    assert.match(source, /chrome\.tabs\?\.onUpdated\?\.addListener\(\(_tabId, changeInfo, tab\) => \{\s*if \(changeInfo\?\.status !== "complete"\) return;[\s\S]{0,120}passiveWakeFlowTasks\("gateway_tab", origin\)/);
    assert.match(source, /chrome\.windows\?\.onFocusChanged\?\.addListener\(\(windowId\) => \{\s*if \(windowId === \(chrome\.windows\.WINDOW_ID_NONE \?\? -1\)\) return;\s*passiveWakeFlowTasks\("window_focus"\);/);
    assert.match(source, /\/\^https\?:\\\/\\\/\/i\.test\(url\)/);
    assert.match(source, /if \(msg\?\.type === FLOW_RELEASE_MESSAGES\.WAKE_IF_DEGRADED\) \{\s*if \(!isExtensionPanelSender\(_sender\)\) return false;\s*Promise\.resolve\(flowTasks\.wakeIfDegraded\(\{ reason: msg\.reason \|\| "sidepanel_open", force: msg\.force === true \}\)\)\s*\.then\(result => sendResponse\(\{ ok: true, result \}\)\)/);
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    assert.ok(!manifest.permissions.includes("tabs"), "no new tabs permission");
    assert.ok(manifest.permissions.includes("webNavigation"), "webNavigation was already granted");
  });
});

test("direct seller tasks advertise, check the poll owner and report through the same gateway", async () => {
  const owner = { tenantId: "tenant", userId: "operator", identify: "1", edition: "0" };
  for (const scenario of ["read", "noScope", "wrongUser", "denied", "changedDuringApproval", "changedAfterRead"]) {
    let live = owner;
    const actions = [];
    const write = ["denied", "changedDuringApproval"].includes(scenario);
    const task = { taskId: "seller-1", leaseToken: "lease", capabilityKind: "cross_border",
      flowId: write ? "temu_list" : "temu_shop_probe", params: { approved: true, gatewayScope: owner } };
    const h = await createHarness({
      crossBorder: createCrossBorderRelay({
        confirm() {
          live = { ...owner, edition: "2" };
          if (scenario === "denied") live = owner;
          return { approved: scenario !== "denied" };
        },
        temu(input, context) {
          actions.push(input.action);
          assert.equal(context.workerBase, GATEWAY);
          if (scenario === "changedAfterRead") live = { ...owner, identify: "0" };
          return { status: "completed", data: { shopName: "Store" } };
        },
      }),
      onFetch({ url }) {
        if (url.endsWith("/tasks/poll")) return jsonResponse({ task, gatewayScope: scenario === "noScope" ? null : owner });
        if (url.endsWith("/api/identity")) return jsonResponse(scenario === "wrongUser" ? { ...live, userId: "other" } : live);
        return jsonResponse({ ok: true });
      },
    });
    await seed(h);
    await h.poller.pollNow();
    assert.ok(h.polls()[0].body.capabilities.some(c => c.kind === "cross_border" && c.id === task.flowId));
    assert.deepEqual(actions, ["read", "changedAfterRead"].includes(scenario) ? ["temu_shop_probe"] : [], scenario);
    const [report] = h.reports();
    assert.equal(report.body.status, scenario === "read" ? "succeeded" : "failed", scenario);
    if (scenario === "read") assert.equal(report.body.result.data.shopName, "Store");
    else assert.ok(!report.body.result);
    if (scenario === "denied") assert.equal(report.body.errorCode, "approval_required");
  }
});
