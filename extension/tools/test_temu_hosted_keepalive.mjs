import assert from "node:assert/strict";
import { dayInChina } from "../flows/daily-operations/history.js";
import { hostedCursorKey, hostedStateKey } from "../flows/temu/hosted/flow.js";
import { hostedListUrl } from "../flows/temu/hosted/sessions.js";
import {
  NATIVE_HOST_NAME,
  closeIdleNativeTransport,
  closeNativeTransport,
  getNativeTransportStats,
  nativeSend,
  retainNativeKeepalive,
} from "../lib/native-host.js";

const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeEvent() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    emit(...args) {
      for (const listener of [...listeners]) listener(...args);
    },
  };
}

function replyTo(port, message) {
  if (port.disconnectCount || message?.type !== "rpc.call") return;
  port.onMessage.emit({
    type: "rpc.result",
    callId: message.callId,
    ok: true,
    result: {
      ok: true,
      op: message.payload?.op,
      path: message.payload?.path || "/tmp/hosted",
      kind: "directory",
    },
  });
}

async function withFakeClock(run) {
  const previous = {
    chrome: globalThis.chrome,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const ports = [];
  const timers = new Set();
  let now = 0;
  let maxLive = 0;
  const liveCount = () => ports.filter(port => port.disconnectCount === 0).length;
  const noteLive = () => { maxLive = Math.max(maxLive, liveCount()); };
  globalThis.chrome = {
    runtime: {
      id: "a".repeat(32),
      connectNative(name) {
        assert.equal(name, NATIVE_HOST_NAME);
        const port = {
          sent: [],
          disconnectCount: 0,
          onMessage: fakeEvent(),
          onDisconnect: fakeEvent(),
          postMessage(message) {
            assert.equal(port.disconnectCount, 0, "cannot post on a closed port");
            port.sent.push(message);
            queueMicrotask(() => replyTo(port, message));
          },
          disconnect() {
            port.disconnectCount += 1;
            noteLive();
          },
        };
        ports.push(port);
        noteLive();
        return port;
      },
    },
  };
  globalThis.setTimeout = (fn, ms) => {
    const timer = { fn, at: now + ms, unref() {} };
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = timer => { timers.delete(timer); };
  const advance = ms => {
    now += ms;
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at <= now && timers.delete(timer)) timer.fn();
    }
    noteLive();
  };
  try {
    await run({ ports, advance, liveCount, maxLive: () => maxLive });
  } finally {
    closeNativeTransport("test_cleanup");
    globalThis.setTimeout = previous.setTimeout;
    globalThis.clearTimeout = previous.clearTimeout;
    if (previous.chrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous.chrome;
  }
}

await withFakeClock(async ({ ports, advance, liveCount, maxLive }) => {
  const before = getNativeTransportStats().connectCount;
  const first = retainNativeKeepalive("temu_hosted");
  await flush();
  assert.equal(ports.length, 1, "retainNativeKeepalive opens one shared port");
  assert.equal(getNativeTransportStats().connectCount, before + 1);
  assert.equal(getNativeTransportStats().keepaliveLeases, 1);
  assert.equal(getNativeTransportStats().connected, true);
  assert.equal(ports[0].sent[0]?.type, "rpc.call");
  assert.equal(ports[0].sent[0]?.payload?.op, "ping");

  const listed = await nativeSend({ op: "fs", action: "stat", path: "/tmp/hosted" }, { interactive: false });
  assert.equal(listed.ok, true);
  assert.equal(ports.length, 1, "nativeSend shares the keepalive connectNative port");
  assert.equal(getNativeTransportStats().connectCount, before + 1, "connectCount stays 1 while leased");

  const second = retainNativeKeepalive("temu_hosted");
  await flush();
  assert.equal(ports.length, 1, "another temu_hosted lease must not start a second host");
  assert.equal(getNativeTransportStats().keepaliveLeases, 2);
  advance(90_000);
  closeIdleNativeTransport("idle");
  assert.equal(ports[0].disconnectCount, 0, "leases keep the shared port inside the idle window");

  first.release();
  advance(90_000);
  assert.equal(ports[0].disconnectCount, 0, "one remaining lease still blocks idle close");
  second.release();
  second.release();
  assert.equal(getNativeTransportStats().keepaliveLeases, 0);
  advance(89_999);
  assert.equal(ports[0].disconnectCount, 0, "release restarts the full idle timeout");
  advance(1);
  assert.equal(ports[0].disconnectCount, 1, "idle timeout reclaims the port after a normal release");
  assert.equal(liveCount(), 0);

  async function span(fail) {
    const opened = getNativeTransportStats().connectCount;
    let keepalive;
    let caught;
    try {
      keepalive = retainNativeKeepalive("temu_hosted");
      await flush();
      assert.equal(liveCount(), 1, "a released port is replaced by one shared host");
      assert.equal(getNativeTransportStats().connectCount, opened + 1);
      const reply = await nativeSend({ op: "fs", action: "ensureDir", path: "/tmp/hosted" }, { interactive: false });
      assert.equal(reply.ok, true);
      assert.equal(getNativeTransportStats().connectCount, opened + 1, "nativeSend does not open a second host");
      if (fail) throw new Error("hosted failed");
    } catch (error) {
      caught = error;
    } finally {
      keepalive?.release();
    }
    assert.equal(caught?.message, fail ? "hosted failed" : undefined);
    assert.equal(getNativeTransportStats().keepaliveLeases, 0);
    advance(89_999);
    assert.equal(ports.at(-1).disconnectCount, 0, "release waits the full idle timeout");
    advance(1);
    assert.equal(ports.at(-1).disconnectCount, 1, fail
      ? "release after an exception restores idle reclamation"
      : "release after a normal finish restores idle reclamation");
  }

  await span(false);
  await span(true);
  assert.equal(maxLive(), 1, "temu hosted keepalive never has two host processes");
});

assert.equal(getNativeTransportStats().connected, false);
assert.equal(getNativeTransportStats().keepaliveLeases, 0);

const storage = {};
const ports = [];
const alarms = new Map();
const tabs = new Map([
  [1, { id: 1, windowId: 2, status: "complete", url: hostedListUrl("temu"), active: false }],
  [2, { id: 2, windowId: 2, status: "complete", url: hostedListUrl("shopee"), active: false }],
]);
storage.settings = {
  textProviders: [
    {
      id: "vision",
      name: "Vision",
      baseUrl: "https://api.example.com/v1",
      apiKey: "test-key",
      models: [{ id: "gpt-4o", enabled: true }],
    },
    {
      id: "images",
      name: "Images",
      baseUrl: "https://ark.example.com/v1",
      apiKey: "test-key",
      models: [{ id: "doubao-seedream-5-0-flash", enabled: true }],
    },
  ],
  textRef: { providerId: "vision", modelId: "gpt-4o" },
};
storage[hostedCursorKey] = { daily: dayInChina() };

const previousFetch = globalThis.fetch;
globalThis.fetch = (_url, init) => new Promise((resolve, reject) => {
  const signal = init?.signal;
  const fail = () => reject(signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("aborted"), { name: "AbortError" }));
  if (signal?.aborted) fail();
  else signal?.addEventListener("abort", fail, { once: true });
});
globalThis.chrome = {
  runtime: {
    id: "a".repeat(32),
    getURL: path => path,
    connectNative(name) {
      assert.equal(name, NATIVE_HOST_NAME);
      const port = {
        sent: [],
        disconnected: false,
        disconnectCount: 0,
        onMessage: fakeEvent(),
        onDisconnect: fakeEvent(),
        postMessage(message) {
          assert.equal(port.disconnected, false, "hosted runtime posted on a closed port");
          port.sent.push(message);
          queueMicrotask(() => replyTo(port, message));
        },
        disconnect() {
          port.disconnected = true;
          port.disconnectCount += 1;
        },
      };
      ports.push(port);
      return port;
    },
  },
  alarms: {
    async create(name, options) { alarms.set(name, { name, ...options }); },
    async clear(name) { return alarms.delete(name); },
    async get(name) { return alarms.get(name); },
  },
  storage: {
    local: {
      async get(keys) {
        if (typeof keys === "string") return { [keys]: storage[keys] };
        if (Array.isArray(keys)) return Object.fromEntries(keys.map(key => [key, storage[key]]));
        return { ...storage };
      },
      async set(entries) { Object.assign(storage, structuredClone(entries)); },
    },
  },
  tabs: {
    async query() { return [...tabs.values()]; },
    async get(id) {
      if (!tabs.has(id)) throw new Error("No tab");
      return { ...tabs.get(id) };
    },
    async create(args) {
      const tab = { id: tabs.size + 1, windowId: 2, status: "complete", active: false, ...args };
      tabs.set(tab.id, tab);
      return tab;
    },
    async update(id, args) { return Object.assign(tabs.get(id), args); },
    async remove(id) { tabs.delete(id); },
  },
  scripting: {
    async executeScript() { return [{ result: { status: "ready", name: "店铺甲" } }]; },
  },
};

try {
  const { handleHostedMessage } = await import("../flows/temu/hosted/runtime.js");
  const before = getNativeTransportStats().connectCount;
  await handleHostedMessage({
    type: "pl.hosted.run",
    config: { root: "/tmp/x", approved: true, dataSource: "demo", count: 1 },
  });
  const deadline = Date.now() + 8000;
  while (getNativeTransportStats().keepaliveLeases !== 1 || ports.length < 1) {
    const state = storage[hostedStateKey];
    if (state?.status === "failed" || state?.status === "stopped") {
      throw new Error(`hosted ended before keepalive: ${state.error || state.status}`);
    }
    assert.ok(Date.now() < deadline, `timed out waiting for temu_hosted lease: ${JSON.stringify(state || null)}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(ports.length, 1, "hosted run must not open a second pagelens-host");
  assert.equal(getNativeTransportStats().connectCount, before + 1, "connectCount === 1 for the shared port");
  assert.equal(getNativeTransportStats().connected, true);
  closeIdleNativeTransport("idle");
  assert.equal(ports[0].disconnectCount, 0, "temu_hosted lease blocks idle close");
  const sent = ports[0].sent.length;
  const ping = await nativeSend({ op: "ping" }, { interactive: false });
  assert.equal(ping.ok, true);
  assert.equal(ports.length, 1, "nativeSend during hosted run reuses connectNative");
  assert.equal(getNativeTransportStats().connectCount, before + 1);
  assert.ok(ports[0].sent.length > sent, "nativeSend writes the shared port");

  await handleHostedMessage({ type: "pl.hosted.stop" });
  const stopBy = Date.now() + 8000;
  while (true) {
    const stats = getNativeTransportStats();
    const state = storage[hostedStateKey];
    if (state?.status === "stopped" && state.finishedAt && stats.keepaliveLeases === 0 && stats.inFlight === 0) break;
    assert.ok(Date.now() < stopBy, `timed out waiting for keepalive release: ${JSON.stringify(state || null)} ${JSON.stringify(stats)}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(ports.length, 1, "stopping the hosted run must not spawn another host");
  closeIdleNativeTransport("idle");
  assert.equal(ports[0].disconnectCount, 1, "release after the hosted run restores idle reclamation");
  assert.equal(getNativeTransportStats().connected, false);
} finally {
  closeNativeTransport("test_cleanup");
  globalThis.fetch = previousFetch;
  delete globalThis.chrome;
}

console.log("PASS temu hosted keepalive");
