import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createMemoryStorage } from "../lib/flow-release/cache.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { encodeBase64, hashPayload } from "../lib/flow-release/verify.js";
import { FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_DEVICE_NAME_KEY } from "../lib/flow-release/index.js";
import { FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
import {
  createFlowTaskPoller,
  listCapabilities,
  registerRemoteFlowExecutor,
} from "../lib/flow-release/task-poller.js";
import {
  BRIDGE_ACT_TOOLS,
  BRIDGE_READ_TOOLS,
  hmacSha256Hex,
  RELAY_MESSAGE_TYPES,
} from "../lib/relay/protocol.js";
import {
  applyIdentityRebind,
  loadRelayConfig,
  PROFILE_MARKER_STORAGE_KEY,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_LEASES_STORAGE_KEY,
  saveRelayConfig,
} from "../lib/relay/identity.js";
import {
  executeLeaderMintRelayToken,
  executeLeaderProxyFetch,
  isAllowedLeaderProxyPath,
  scopesEqual,
} from "../lib/relay/leader-proxy.js";
import {
  clampBridgeResult,
  createBridgeExecutor,
  isAllowedBridgeTool,
  isForbiddenBridgeTool,
  MAX_BRIDGE_RESULT_BYTES,
} from "../lib/relay/bridge-executor.js";
import {
  createRelayClient,
  discoverRelayPort,
  RELAY_KEEPALIVE_ALARM,
  RELAY_WS_PING_INTERVAL_MS,
} from "../lib/relay/client.js";
import { createRelayDaemon, requestRelayControl } from "../../native/relay-daemon.mjs";
import { connectWebSocket } from "../../native/relay-ws.mjs";

const GATEWAY = "https://gateway.example";
const EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const SCOPE_A = Object.freeze({ tenantId: "acme", userId: "9001", identify: "1", edition: "pro" });
const SCOPE_B = Object.freeze({ tenantId: "acme", userId: "9002", identify: "1", edition: "pro" });
const SCOPE_INDUSTRY_6 = Object.freeze({ ...SCOPE_A, edition: "0-6" });
const SCOPE_INDUSTRY_88 = Object.freeze({ ...SCOPE_A, edition: "0-88" });

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function createFakeTimerHarness() {
  let seq = 1;
  const timers = [];
  return {
    timers,
    setTimer(fn, ms) {
      const id = seq++;
      const entry = { id, fn, ms, armed: true };
      timers.push(entry);
      return id;
    },
    clearTimer(id) {
      const found = timers.find((t) => t.id === id);
      if (found) found.armed = false;
    },
    armed() {
      return timers.filter((t) => t.armed);
    },
    fire(entry) {
      if (!entry?.armed) return;
      entry.armed = false;
      entry.fn();
    },
  };
}

function createMockWebSocket() {
  const listeners = new Map();
  const sent = [];
  const ws = {
    readyState: 0,
    sent,
    closedWith: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    send(text) {
      sent.push(JSON.parse(text));
    },
    close(code = 1000, reason = "") {
      if (ws.readyState === 3) return;
      ws.readyState = 3;
      ws.closedWith = { code, reason };
      for (const fn of listeners.get("close") || []) fn({ code, reason });
    },
    serverOpen() {
      ws.readyState = 1;
      for (const fn of listeners.get("open") || []) fn({});
    },
    serverSend(obj) {
      const data = JSON.stringify(obj);
      for (const fn of listeners.get("message") || []) fn({ data });
    },
    serverClose(code = 1006, reason = "dropped") {
      ws.readyState = 3;
      for (const fn of listeners.get("close") || []) fn({ code, reason });
    },
  };
  return ws;
}

async function signWelcomeHmac(token, serverNonce, clientNonce, relayId, deviceId) {
  return hmacSha256Hex(token, `${serverNonce}:${clientNonce}:${relayId}:${deviceId}`);
}

async function signRebindHmac(token, rebindNonce, relayId, newDeviceId) {
  return hmacSha256Hex(token, `rebind:${rebindNonce}:${relayId}:${newDeviceId}`);
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("waitFor timed out");
}

async function createSignedRelease(flowId = "web-page-collector", { tamperSignature = false } = {}) {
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
    flowId,
    implVersion: "1.0.0",
    selectors: { title: "h1" },
  };
  const hashed = await hashPayload(payload);
  const envelope = {
    flowId,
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
  if (tamperSignature) signature[0] ^= 0xff;
  envelope.signature = encodeBase64(signature);
  return { spki, envelope, payload, hashed };
}

test("20s application-layer JSON ping, alarm keepalive fallback, HMAC auth, and zero offscreen documents", async () => {
  const storage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const alarmCalls = [];
  let rejectSubMinuteAlarm = true;
  const sockets = [];
  let nowMs = 1_700_000_000_000;

  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-chrome-leader-001",
    deviceName: "Main Chrome",
    accountSlot: "slot-main",
    trustedPublicKeys: { "alpha-key": "pub" },
  });
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId: "plr_host_11111111-1111-4111-8111-111111111111",
    browserToken: "secret-browser-token-001",
    authSeq: 3,
    machineId: "plm-must-never-be-stored",
  }, storage);

  // Hard invariant: machineId must never be persisted to browser storage
  const rawSavedRelay = await storage.get(RELAY_CONFIG_STORAGE_KEY);
  assert.equal(Object.hasOwn(rawSavedRelay, "machineId"), false);

  const client = createRelayClient({
    storage,
    sessionStorage,
    now: () => nowMs,
    random: () => 0.5,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: {
      async create(name, info) {
        alarmCalls.push({ op: "create", name, info });
        if (rejectSubMinuteAlarm && info.periodInMinutes < 1) {
          throw new Error("periodInMinutes must be at least 1");
        }
      },
      async clear(name) {
        alarmCalls.push({ op: "clear", name });
      },
    },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0 Safari/537.36", platform: "MacIntel" },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_11111111-1111-4111-8111-111111111111" });
      }
      if (target === `${GATEWAY}/api/identity`) {
        return jsonResponse(SCOPE_A);
      }
      return new Response("not found", { status: 404 });
    },
    createWebSocket: (url) => {
      assert.equal(url, "ws://127.0.0.1:47821/v1/ws");
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  const res = await client.connect();
  assert.equal(res.ok, true);
  assert.equal(sockets.length, 1);

  // Alarm fell back from 0.5 min to 1 min gracefully
  assert.equal(alarmCalls[0].name, RELAY_KEEPALIVE_ALARM);
  assert.equal(alarmCalls[0].info.periodInMinutes, 0.5);
  assert.equal(alarmCalls[1].name, RELAY_KEEPALIVE_ALARM);
  assert.equal(alarmCalls[1].info.periodInMinutes, 1);
  rejectSubMinuteAlarm = false;

  const ws = sockets[0];
  ws.serverOpen();
  const nonce = "challenge-nonce-xyz-123";
  ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce });
  await flushMicrotasks();

  // Verify Challenge-Response HMAC-SHA256 + 32-byte hex clientNonce
  assert.equal(ws.sent.length, 1);
  const authMsg = ws.sent[0];
  assert.equal(authMsg.type, RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
  assert.equal(authMsg.deviceId, "pl-chrome-leader-001");
  assert.equal(authMsg.authSeq, 3);
  assert.match(authMsg.clientNonce, /^[a-f0-9]{64}$/u);
  assert.equal(authMsg.hmac, await hmacSha256Hex("secret-browser-token-001", nonce));
  assert.equal(await storage.get(FLOW_TASK_STORAGE_KEYS.instanceId), undefined, "instanceId must never be in local storage");
  assert.equal(await sessionStorage.get(FLOW_TASK_STORAGE_KEYS.instanceId), authMsg.instanceId);

  // Server sends welcome (incremented authSeq=4) with valid bidirectional serverHmac
  const welcomeRelayId = "plr_host_11111111-1111-4111-8111-111111111111";
  const serverHmac = await signWelcomeHmac(
    "secret-browser-token-001",
    nonce,
    authMsg.clientNonce,
    welcomeRelayId,
    "pl-chrome-leader-001",
  );
  let seqInStorageWhenAckSent = 0;
  const origSend = ws.send;
  ws.send = (text) => {
    const parsed = JSON.parse(text);
    if (parsed.type === RELAY_MESSAGE_TYPES.AUTH_ACK) {
      // Capture persisted authSeq synchronously via storage snapshot check right before send
      storage.get(RELAY_CONFIG_STORAGE_KEY).then((cfg) => {
        seqInStorageWhenAckSent = cfg?.authSeq ?? 0;
      });
    }
    origSend(text);
  };
  ws.serverSend({
    type: RELAY_MESSAGE_TYPES.WELCOME,
    deviceId: "pl-chrome-leader-001",
    authSeq: 4,
    relayId: welcomeRelayId,
    machineId: "plm-99999999-9999-4999-8999-999999999999",
    serverHmac,
  });
  await flushMicrotasks();

  // authSeq=4 persisted BEFORE auth.ack, and auth.ack sent BEFORE auth.report
  const updatedRelayCfg = await loadRelayConfig(storage);
  assert.equal(updatedRelayCfg.authSeq, 4);
  assert.equal(seqInStorageWhenAckSent, 4);
  assert.equal(Object.hasOwn(await storage.get(RELAY_CONFIG_STORAGE_KEY), "machineId"), false);
  assert.equal(client.getMachineId(), "plm-99999999-9999-4999-8999-999999999999");

  const ackIndex = ws.sent.findIndex((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_ACK);
  const reportIndex = ws.sent.findIndex((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT);
  assert.ok(ackIndex > 0, "auth.ack must be sent after welcome");
  assert.equal(ws.sent[ackIndex].authSeq, 4);
  assert.ok(reportIndex > ackIndex, "auth.ack must be sent before auth.report");

  // auth.report sent with probed identity & device metadata
  const reportMsg = ws.sent[reportIndex];
  assert.ok(reportMsg);
  assert.equal(reportMsg.loggedIn, true);
  assert.equal(reportMsg.baseUrl, GATEWAY);
  assert.deepEqual(reportMsg.scope, SCOPE_A);
  assert.equal(reportMsg.device.deviceName, "Main Chrome");
  assert.equal(reportMsg.device.browserVendor, "chrome");

  // 20_000ms application-layer JSON ping loop
  assert.equal(RELAY_WS_PING_INTERVAL_MS, 20_000);
  const ping1 = timers.armed().find((t) => t.ms === 20_000);
  assert.ok(ping1, "20s ping timer must be armed after welcome");
  timers.fire(ping1);
  assert.equal(ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.PING).length, 1);

  nowMs += 20_000;
  ws.serverSend({ type: RELAY_MESSAGE_TYPES.PONG });
  await flushMicrotasks();
  assert.equal((await client.getStatus()).lastPongAt, nowMs);

  const ping2 = timers.armed().find((t) => t.ms === 20_000);
  assert.ok(ping2, "20s ping timer must re-arm after each tick");
  timers.fire(ping2);
  assert.equal(ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.PING).length, 2);

  // Unrelated alarm ignored; keepalive alarm sends ping when connected
  assert.deepEqual(await client.onAlarm({ name: "other.alarm" }), { skipped: true });
  const keepaliveRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
  assert.equal(keepaliveRes.action, "keepalive");
  assert.equal(ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.PING).length, 3);

  // Disconnect & verify alarm reconnects cleanly
  ws.serverClose(1006, "network_drop");
  await flushMicrotasks();
  assert.equal(client.isActiveAndConnected(), false);
  const reconnectTimer = timers.armed().find((t) => t.ms >= 250 && t.ms <= 60_000);
  assert.ok(reconnectTimer, "jittered reconnect timer must be armed on unexpected disconnect");
  await client.disconnect({ keepEnabled: false });

  // Static guard: zero offscreen document usage in relay modules, sw.js wires installRelayClient & alarm
  for (const rel of [
    "../lib/relay/identity.js",
    "../lib/relay/leader-proxy.js",
    "../lib/relay/bridge-executor.js",
    "../lib/relay/client.js",
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /chrome\.offscreen|createDocument/u, `${rel} must never create Offscreen Documents`);
  }
  const swSrc = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
  assert.match(swSrc, /installRelayClient/);
  assert.match(swSrc, /RELAY_KEEPALIVE_ALARM/);
  assert.match(swSrc, /pl\.relay\./);

  // Manifest guard: http://127.0.0.1/* covered by optional_host_permissions without breaking least-privilege host_permissions
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.ok(manifest.optional_host_permissions.includes("http://*/*"));
  assert.equal(manifest.host_permissions.includes("http://127.0.0.1/*"), false);
});

test("port discovery probes 47821..47830, native bootstrap acquires token, and /v1/pair handles success & lockout", async () => {
  const probed = [];
  const discovered = await discoverRelayPort({
    preferredPort: 47821,
    expectedRelayId: "plr_host_22222222-2222-4222-8222-222222222222",
    fetchImpl: async (url) => {
      probed.push(String(url));
      if (String(url).includes(":47823/v1/health")) {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_22222222-2222-4222-8222-222222222222" });
      }
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(discovered.port, 47823);
  assert.equal(probed[0], "http://127.0.0.1:47821/v1/health");

  // Native bootstrap path
  const storageA = createMemoryStorage();
  await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-native-dev-0001",
    trustedPublicKeys: { "k1": "pub1" },
  });
  await saveRelayConfig({ enabled: true }, storageA);
  const nativeCalls = [];
  const socketsA = [];
  const clientA = createRelayClient({
    storage: storageA,
    sessionStorage: createMemoryStorage(),
    nativeSend: async (msg) => {
      nativeCalls.push(msg);
      return {
        ok: true,
        op: "relay.bootstrap",
        port: 47824,
        relayId: "plr_host_33333333-3333-4333-8333-333333333333",
        machineId: "plm-33333333-3333-4333-8333-333333333333",
        browserToken: "bootstrapped-token-xyz",
        deviceId: "pl-native-dev-0001",
        authSeq: 1,
      };
    },
    fetchImpl: async (url) => {
      if (String(url) === `${GATEWAY}/api/identity`) return jsonResponse(SCOPE_A);
      if (String(url) === "http://127.0.0.1:47824/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_33333333-3333-4333-8333-333333333333" });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      socketsA.push(ws);
      return ws;
    },
  });
  const bootConnect = await clientA.connect();
  assert.equal(bootConnect.ok, true);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].op, "relay.bootstrap");
  assert.deepEqual(nativeCalls[0].scope, SCOPE_A);
  assert.equal(nativeCalls[0].baseUrl, GATEWAY);
  assert.equal((await loadRelayConfig(storageA)).browserToken, "bootstrapped-token-xyz");
  assert.equal(Object.hasOwn(await storageA.get(RELAY_CONFIG_STORAGE_KEY), "machineId"), false);
  await clientA.disconnect({ keepEnabled: false });

  // Pairing path (/v1/pair): 429 pair_locked + success
  const storageB = createMemoryStorage();
  const socketsB = [];
  let pairAttempt = 0;
  const clientB = createRelayClient({
    storage: storageB,
    sessionStorage: createMemoryStorage(),
    fetchImpl: async (url, init) => {
      if (String(url) === "http://127.0.0.1:47825/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_33333333-3333-4333-8333-333333333333" });
      }
      if (String(url) === "http://127.0.0.1:47825/v1/pair") {
        pairAttempt += 1;
        assert.equal(init.method, "POST");
        const body = JSON.parse(init.body);
        if (body.code === "BADCODE1") {
          return jsonResponse({ ok: false, code: "pair_locked" }, 429);
        }
        assert.equal(body.code, "GOOD1234");
        return jsonResponse({
          ok: true,
          port: 47825,
          relayId: "plr_host_33333333-3333-4333-8333-333333333333",
          machineId: "plm-33333333-3333-4333-8333-333333333333",
          deviceId: "pl-paired-follower-01",
          browserToken: "paired-token-abc",
          authSeq: 1,
        });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      socketsB.push(ws);
      return ws;
    },
  });

  const locked = await clientB.pair({ code: "BADCODE1" });
  assert.equal(locked.ok, false);
  assert.equal(locked.code, "pair_locked");

  const paired = await clientB.pair({ code: "GOOD1234" });
  assert.equal(paired.ok, true);
  assert.equal(paired.deviceId, "pl-paired-follower-01");
  assert.equal(socketsB.length, 1);
  assert.equal(pairAttempt, 2);
  const cfgB = await loadRelayConfig(storageB);
  assert.equal(cfgB.enabled, true);
  assert.equal(cfgB.port, 47825);
  assert.equal(cfgB.browserToken, "paired-token-abc");
  assert.equal(cfgB.authSeq, 1);
  assert.equal(await storageB.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-paired-follower-01");
  await clientB.disconnect({ keepEnabled: false });
});

test("identity.rebind atomically updates deviceId/token/authSeq=1, resets profile marker, clears leases, and preserves Ed25519 keys", async () => {
  const storage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const trustedKeys = { "root-key-1": "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
  const keySetDoc = { keys: { "root-key-1": trustedKeys["root-key-1"] }, version: 2 };

  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-cloned-original-01",
    deviceName: "AdsPower Shop",
    accountSlot: "slot-shop",
    trustedPublicKeys: trustedKeys,
    allowUnverifiedDev: true,
  });
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.keys, keySetDoc);
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.decisions, { version: 1, byFlow: { old: { decision: "allow" } } });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-cloned-original-01");
  await storage.set(FLOW_RELEASE_DEVICE_NAME_KEY, "AdsPower Shop");
  await storage.set(PROFILE_MARKER_STORAGE_KEY, "marker-before-clone");
  await storage.set(RELAY_LEASES_STORAGE_KEY, [{ taskId: "plt_stale", leaseToken: "lease_stale" }]);
  await sessionStorage.set(RELAY_LEASES_STORAGE_KEY, [{ taskId: "plt_stale", leaseToken: "lease_stale" }]);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId: "plr_host_44444444-4444-4444-8444-444444444444",
    browserToken: "old-token-cloned",
    authSeq: 12,
    preferredLeader: false,
  }, storage);

  let leasesClearedCallback = 0;
  const result = await applyIdentityRebind({
    deviceId: "pl-rebound-new-99ab",
    browserToken: "fresh-token-99ab",
    authSeq: 1,
    port: 47822,
    relayId: "plr_host_44444444-4444-4444-8444-444444444444",
    machineId: "plm-must-be-ignored",
  }, {
    storage,
    sessionStorage,
    onClearLeases: () => {
      leasesClearedCallback += 1;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.deviceId, "pl-rebound-new-99ab");
  assert.equal(result.authSeq, 1);
  assert.equal(result.browserToken, "fresh-token-99ab");
  assert.equal(result.deviceName, "AdsPower Shop-99ab");
  assert.notEqual(result.profileMarker, "marker-before-clone");
  assert.equal(leasesClearedCallback, 1);

  // Verify persisted storage state
  const relayCfg = await storage.get(RELAY_CONFIG_STORAGE_KEY);
  assert.equal(relayCfg.browserToken, "fresh-token-99ab");
  assert.equal(relayCfg.authSeq, 1);
  assert.equal(relayCfg.port, 47822);
  assert.equal(Object.hasOwn(relayCfg, "machineId"), false);

  const flowCfg = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
  assert.equal(flowCfg.deviceId, "pl-rebound-new-99ab");
  assert.equal(flowCfg.deviceName, "AdsPower Shop-99ab");
  assert.equal(flowCfg.deviceNameHealed, true);
  assert.equal(flowCfg.allowUnverifiedDev, false);
  // Ed25519 keys MUST be preserved
  assert.deepEqual(flowCfg.trustedPublicKeys, trustedKeys);
  assert.deepEqual(await storage.get(FLOW_RELEASE_STORAGE_KEYS.keys), keySetDoc);

  // Profile marker reset & old lease caches purged
  assert.equal(await storage.get(PROFILE_MARKER_STORAGE_KEY), result.profileMarker);
  assert.equal(await storage.get(RELAY_LEASES_STORAGE_KEY), undefined);
  assert.equal(await sessionStorage.get(RELAY_LEASES_STORAGE_KEY), undefined);
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.decisions), undefined);
  assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-rebound-new-99ab");
});

test("leader-proxy enforces strict PageLens path whitelist, never forwards arbitrary URLs or cookies, and guards scope", async () => {
  // Whitelist matrix
  for (const [method, allowedPath] of [
    ["GET", "/api/identity"],
    ["POST", "/api/pagelens/flows/catalog"],
    ["POST", "/api/pagelens/flows/resolve"],
    ["POST", "/api/pagelens/flows/payload"],
    ["POST", "/api/pagelens/flows/keys"],
    ["POST", "/api/pagelens/flows/report"],
    ["POST", "/api/pagelens/flows/tasks/poll"],
    ["POST", "/api/pagelens/flows/tasks/plt_12345/report"],
    ["POST", "/api/pagelens/relays/issue"],
  ]) {
    assert.equal(isAllowedLeaderProxyPath(allowedPath, method), true, `expected allowed: ${method} ${allowedPath}`);
  }

  for (const [method, blockedPath] of [
    ["POST", "/api/identity"],
    ["GET", "/api/pagelens/flows/tasks/poll"],
    ["GET", "/api/pagelens/relays/issue"],
    ["POST", "/api/pagelens/relays/revoke"],
    ["POST", "/api/worker/execute"],
    ["GET", "https://evil.example/api/identity"],
    ["GET", "//evil.example/api/identity"],
    ["POST", "/api/pagelens/flows/tasks/..%2fadmin/report"],
    ["POST", "/api/pagelens/flows/tasks/a/b/report"],
    ["GET", "/api/identity?token=1"],
    ["POST", "/api/pagelens/flows/tasks/plt_1/report#frag"],
    ["POST", "/api/admin/users"],
  ]) {
    assert.equal(isAllowedLeaderProxyPath(blockedPath, method), false, `expected blocked: ${method} ${blockedPath}`);
  }

  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    if (String(url) === `${GATEWAY}/api/identity`) {
      return jsonResponse({ ...SCOPE_A, cookie: "should-strip" });
    }
    if (String(url) === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
      return jsonResponse({ ok: true, nextPollAfterMs: 15_000, setCookie: "secret=1", nested: { cgw_cookie: "bad" } });
    }
    if (String(url) === `${GATEWAY}/api/pagelens/relays/issue`) {
      return jsonResponse({
        ok: true,
        relayToken: "plr_issued_token_abc",
        credential: {
          relayId: "plr_host_1",
          machineId: "plm-1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }, 201);
    }
    return new Response("unexpected", { status: 500 });
  };

  // Disallowed path must never call fetch
  const blocked = await executeLeaderProxyFetch({
    baseUrl: GATEWAY,
    method: "POST",
    path: "/api/admin/steal",
    body: {},
  }, { fetchImpl, allowedBaseUrl: GATEWAY });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.code, "path_not_allowed");
  assert.equal(fetchCalls.length, 0);

  // Disallowed baseUrl must never call fetch
  const wrongOrigin = await executeLeaderProxyFetch({
    baseUrl: "https://evil.example",
    method: "GET",
    path: "/api/identity",
  }, { fetchImpl, allowedBaseUrl: GATEWAY });
  assert.equal(wrongOrigin.ok, false);
  assert.equal(wrongOrigin.code, "base_url_not_allowed");
  assert.equal(fetchCalls.length, 0);

  // Whitelisted POST checks identity, uses include/no-store/error, ignores caller headers, strips cookies
  const okRes = await executeLeaderProxyFetch({
    baseUrl: GATEWAY,
    method: "POST",
    path: "/api/pagelens/flows/tasks/poll",
    scope: SCOPE_A,
    headers: { Cookie: "injected=1", Authorization: "Bearer evil" },
    body: { deviceId: "pl-dev-1", cookie: "must-strip" },
  }, { fetchImpl, allowedBaseUrl: GATEWAY });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.verifiedScope, SCOPE_A);
  assert.equal(Object.hasOwn(okRes.body, "setCookie"), false);
  assert.equal(Object.hasOwn(okRes.body.nested, "cgw_cookie"), false);

  const postCall = fetchCalls.find((c) => c.url.endsWith("/tasks/poll"));
  assert.equal(postCall.init.credentials, "include");
  assert.equal(postCall.init.cache, "no-store");
  assert.equal(postCall.init.redirect, "error");
  assert.equal(postCall.init.headers.Cookie, undefined);
  assert.equal(postCall.init.headers.Authorization, undefined);
  assert.equal(Object.hasOwn(JSON.parse(postCall.init.body), "cookie"), false);

  // Scope mismatch during mint aborts without returning token
  let identityToggle = 0;
  const switchedMint = await executeLeaderMintRelayToken({
    requestId: "mint-switch-1",
    baseUrl: GATEWAY,
    scope: SCOPE_A,
    relayId: "plr_host_1",
    machineId: "plm-1",
  }, {
    fetchImpl,
    allowedBaseUrl: GATEWAY,
    getIdentity: async () => (++identityToggle === 1 ? SCOPE_A : SCOPE_B),
  });
  assert.equal(switchedMint.ok, false);
  assert.equal(switchedMint.code, "proxy_scope_mismatch");
});

test("leader proxy and token mint share an account across industries and reject every other account tuple", async () => {
  let currentScope = SCOPE_INDUSTRY_6;
  let targetPosts = 0;
  const deps = {
    allowedBaseUrl: GATEWAY,
    async fetchImpl(url, init) {
      if (url === `${GATEWAY}/api/identity`) return jsonResponse(currentScope);
      assert.equal(init.method, "POST");
      targetPosts++;
      if (url === `${GATEWAY}/api/pagelens/relays/issue`) {
        return jsonResponse({ relayToken: "plr_industry_switch", credential: {} }, 201);
      }
      assert.equal(url, `${GATEWAY}/api/pagelens/flows/tasks/poll`);
      return jsonResponse({ ok: true });
    },
  };
  const fetchIdentity = scope => executeLeaderProxyFetch({
    baseUrl: GATEWAY, scope, method: "GET", path: "/api/identity",
  }, deps);
  const proxyPoll = scope => executeLeaderProxyFetch({
    baseUrl: GATEWAY, scope, method: "POST", path: "/api/pagelens/flows/tasks/poll",
  }, deps);
  const mintToken = scope => executeLeaderMintRelayToken({ baseUrl: GATEWAY, scope }, deps);

  assert.equal(scopesEqual(SCOPE_INDUSTRY_6, SCOPE_INDUSTRY_88), true);
  assert.equal(scopesEqual(SCOPE_INDUSTRY_6, { ...SCOPE_INDUSTRY_88, edition: "" }), false);

  const identity = await fetchIdentity(SCOPE_INDUSTRY_88);
  assert.equal(identity.ok, true);
  assert.deepEqual(identity.verifiedScope, SCOPE_INDUSTRY_6);
  // Steady cross-industry request: daemon passes SCOPE_INDUSTRY_6 while browser is in SCOPE_INDUSTRY_88.
  currentScope = SCOPE_INDUSTRY_88;
  const poll = await proxyPoll(SCOPE_INDUSTRY_6);
  assert.equal(poll.ok, true);
  assert.deepEqual(poll.verifiedScope, SCOPE_INDUSTRY_88);
  const mint = await mintToken(SCOPE_INDUSTRY_6);
  assert.equal(mint.ok, true);
  assert.equal(mint.relayToken, "plr_industry_switch");
  assert.deepEqual(mint.verifiedScope, SCOPE_INDUSTRY_88);

  for (const [field, value] of [["tenantId", "other"], ["userId", "9002"], ["identify", "0"]]) {
    const wrongAccount = { ...SCOPE_INDUSTRY_6, [field]: value };
    assert.equal(scopesEqual(currentScope, wrongAccount), false, field);
    for (const execute of [fetchIdentity, proxyPoll, mintToken]) {
      const result = await execute(wrongAccount);
      assert.equal(result.status, 403, field);
      assert.equal(result.code, "proxy_scope_mismatch", field);
      assert.equal(result.verifiedScope, null, field);
    }
  }
  assert.equal(targetPosts, 2, "mismatched accounts must not reach an upstream POST");
});

test("bridge-executor strictly enforces allowlist/denylist and clamps output to <= 256 KiB", async () => {
  const called = [];
  const executor = createBridgeExecutor({
    bridge: {
      async call(req) {
        called.push(req);
        if (req.tool === "extract_page") {
          return {
            ok: true,
            result: {
              text: "测".repeat(150_000),
              cookie: "leaked=1",
            },
          };
        }
        return { ok: true, result: { tool: req.tool, args: req.args } };
      },
    },
  });

  // All allowlisted read + act tools pass validation
  for (const tool of BRIDGE_READ_TOOLS) {
    assert.equal(isAllowedBridgeTool(tool), true);
    assert.equal(isAllowedBridgeTool(`bridge.read:${tool}`), true);
    assert.equal(isAllowedBridgeTool(`bridge.act:${tool}`), false, `read tool ${tool} must reject bridge.act prefix`);
  }
  for (const tool of BRIDGE_ACT_TOOLS) {
    assert.equal(isAllowedBridgeTool(tool), true);
    assert.equal(isAllowedBridgeTool(`bridge.act:${tool}`), true);
    assert.equal(isAllowedBridgeTool(`bridge.read:${tool}`), false, `act tool ${tool} must reject bridge.read prefix`);
  }

  // All forbidden tools are firmly blocked without ever invoking bridge
  const forbidden = [
    "run_js",
    "bridge.act:run_js",
    "cookies",
    "get_cookies",
    "set_cookie",
    "host:shell",
    "host:fs",
    "host:anything",
    "clipboard",
    "clipboard_write",
    "copy_selection_trusted",
    "paste_rich_trusted",
    "downloads",
    "download_file",
    "list_downloads",
    "upload",
    "upload_file",
    "settings:write",
    "update_settings",
    "agent:delegate",
    "run_agent_task",
    "run_flow",
    "unknown_tool_xyz",
  ];
  for (const tool of forbidden) {
    const res = await executor.execute(tool, {});
    assert.equal(res.ok, false, `forbidden tool ${tool} must be rejected`);
    assert.equal(res.errorCode, "bridge_tool_forbidden");
  }
  assert.equal(called.length, 0, "forbidden tools must never touch underlying bridge");
  assert.equal(isForbiddenBridgeTool("host:exec"), true);
  assert.equal(isForbiddenBridgeTool("run_js"), true);

  // Allowed tool executes, strips cookies, and clamps oversized result <= 256 KiB
  const extracted = await executor.execute("bridge.read:extract_page", { tabId: 7 });
  assert.equal(extracted.ok, true);
  assert.equal(called.length, 1);
  assert.equal(called[0].tool, "extract_page");
  assert.equal(extracted.result.truncated, true);
  assert.ok(extracted.result.originalBytes > MAX_BRIDGE_RESULT_BYTES);
  const byteLen = new TextEncoder().encode(JSON.stringify(extracted.result)).byteLength;
  assert.ok(byteLen <= MAX_BRIDGE_RESULT_BYTES);
  assert.equal(JSON.stringify(extracted.result).includes("leaked=1"), false);

  // clampBridgeResult directly respects byte cap with multi-byte UTF-8
  const clamped = clampBridgeResult({ blob: "😀".repeat(20_000) }, 1024);
  assert.equal(clamped.truncated, true);
  assert.ok(new TextEncoder().encode(JSON.stringify(clamped)).byteLength <= 1024);
});

test("dynamic remote flow registry, Ed25519 verification preservation, and smooth relay-to-direct fallback", async () => {
  const storage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const validRelease = await createSignedRelease("custom-price-sync");
  const badRelease = await createSignedRelease("custom-price-sync", { tamperSignature: true });
  const unregister = registerRemoteFlowExecutor("custom-price-sync", async (params, opts) => ({
    synced: true,
    sku: params.sku,
    selectors: opts.remotePayload.selectors,
  }), { title: "价格同步", sideEffect: "write" });

  try {
    const caps = listCapabilities();
    assert.ok(caps.some((c) => c.kind === "flow" && c.id === "web-page-collector"));
    assert.ok(caps.some((c) => c.kind === "flow" && c.id === "custom-price-sync" && c.sideEffect === "write"));
    assert.ok(caps.some((c) => c.kind === "bridge" && c.id === "bridge.read:extract_page" && c.sideEffect === "read"));
    assert.ok(caps.some((c) => c.kind === "bridge" && c.id === "bridge.act:navigate_tab" && c.sideEffect === "write"));

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: "pl-fallback-dev-01",
      deviceName: "Fallback Browser",
      trustedPublicKeys: { "alpha-key": validRelease.spki },
    });

    let directPollCount = 0;
    let relayConnected = true;
    let useTampered = true;

    const fakeRelay = {
      isActiveAndConnected: () => relayConnected,
      async fetchUpstreamOperation(op) {
        const active = useTampered ? badRelease : validRelease;
        if (op === "resolve") {
          return {
            status: 200,
            verifiedScope: SCOPE_A,
            body: {
              ok: true,
              serverTime: new Date().toISOString(),
              flows: [{
                flow_id: "custom-price-sync",
                decision: "allow",
                unchanged: false,
                release: active.envelope,
                params_cap: { maxItems: 50 },
                offline_policy: "fail_closed",
                ttl_sec: 0,
              }],
            },
          };
        }
        if (op === "payload") {
          return {
            status: 200,
            verifiedScope: SCOPE_A,
            body: {
              ok: true,
              serverTime: new Date().toISOString(),
              payload: active.payload,
              release: active.envelope,
            },
          };
        }
        return { status: 404, body: { ok: false } };
      },
    };

    const poller = createFlowTaskPoller({
      storage,
      sessionStorage,
      relayClient: fakeRelay,
      packagedDefaults: { enabled: false },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/identity")) {
          // Simulate zero-login follower (no CGW cookie)
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        if (String(url).endsWith("/api/pagelens/flows/tasks/poll")) {
          directPollCount += 1;
          return jsonResponse({ nextPollAfterMs: 60_000 });
        }
        return jsonResponse({ ok: true });
      },
      alarms: { async create() {}, async clear() {} },
      setTimer: () => 1,
      clearTimer: () => {},
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    });

    // While relay is connected, direct polling is suppressed
    const suppressed = await poller.poll();
    assert.equal(suppressed.mode, "relay");
    assert.equal(suppressed.skipped, true);
    assert.equal(directPollCount, 0);

    // Dispatched task with tampered Ed25519 signature MUST FAIL verification
    const denied = await poller.executeDispatchedTask({
      taskId: "plt_bad_sig",
      flowId: "custom-price-sync",
      leaseToken: "lease_bad",
      capabilityKind: "flow",
      params: { sku: "SKU-1" },
    }, {
      relayClient: fakeRelay,
      relayScope: SCOPE_A,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    });
    assert.equal(denied.status, "failed");
    assert.match(denied.errorCode, /signature|verify/i);

    // Dispatched task with valid Ed25519 signature passes verification on zero-login Follower
    useTampered = false;
    const ok = await poller.executeDispatchedTask({
      taskId: "plt_good_sig",
      flowId: "custom-price-sync",
      leaseToken: "lease_good",
      capabilityKind: "flow",
      params: { sku: "SKU-42" },
    }, {
      relayClient: fakeRelay,
      relayScope: SCOPE_A,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    });
    assert.equal(ok.status, "succeeded");
    assert.deepEqual(ok.result, {
      synced: true,
      sku: "SKU-42",
      selectors: { title: "h1" },
    });

    // Relay disconnects -> smooth fallback to direct short polling
    relayConnected = false;
    await poller.onRelayStateChanged({ connected: false });
    assert.equal(directPollCount, 1);
  } finally {
    unregister();
  }
});

test("live integration with real native/relay-daemon: Leader token mint, /v1/pair follower, Ed25519 flow + bridge dispatch, and clone rebind", async () => {
  const privateDir = mkdtempSync(path.join(os.tmpdir(), "pl-relay-client-test-"));
  const signedRelease = await createSignedRelease("web-page-collector");
  const cloudReports = [];
  let pendingFollowerTasks = [];
  let issuedRelayToken = "";

  const mockCloudFetch = async (url, init = {}) => {
    const target = String(url);
    const parseBody = () => {
      if (!init?.body) return {};
      const raw = String(init.body);
      if (raw.startsWith("plr_")) {
        const nl = raw.indexOf("\n");
        return JSON.parse(raw.slice(nl + 1));
      }
      return JSON.parse(raw);
    };

    if (target === `${GATEWAY}/api/identity`) {
      return jsonResponse(SCOPE_A);
    }
    if (target === `${GATEWAY}/api/pagelens/relays/issue`) {
      const reqBody = parseBody();
      issuedRelayToken = "plr_live_integration_token_001";
      return jsonResponse({
        ok: true,
        relayToken: issuedRelayToken,
        credential: {
          credentialId: "cred_1",
          relayId: reqBody.relayId,
          machineId: reqBody.machineId,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      }, 201);
    }
    if (target === `${GATEWAY}/api/pagelens/relays/stream`) {
      // Keep SSE stream open cleanly until aborted
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: ready\ndata: {"relayId":"ok"}\n\n`));
          init.signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {}
          }, { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (target === `${GATEWAY}/api/pagelens/relays/poll`) {
      const reqBody = parseBody();
      const idx = pendingFollowerTasks.findIndex((t) => t.targetDeviceId === reqBody.deviceId);
      if (idx >= 0 && !reqBody.busy) {
        const [task] = pendingFollowerTasks.splice(idx, 1);
        return jsonResponse({ ok: true, nextPollAfterMs: 100, task });
      }
      return jsonResponse({ ok: true, nextPollAfterMs: 100 });
    }
    if (target === `${GATEWAY}/api/pagelens/relays/flows/resolve`) {
      return jsonResponse({
        ok: true,
        serverTime: new Date().toISOString(),
        flows: [{
          flow_id: "web-page-collector",
          decision: "allow",
          unchanged: false,
          release: signedRelease.envelope,
          params_cap: { maxChars: 100 },
          offline_policy: "fail_closed",
          ttl_sec: 0,
        }],
      });
    }
    if (target === `${GATEWAY}/api/pagelens/relays/flows/payload`) {
      return jsonResponse({
        ok: true,
        serverTime: new Date().toISOString(),
        payload: signedRelease.payload,
        release: signedRelease.envelope,
      });
    }
    if (target.includes("/api/pagelens/relays/tasks/") && target.endsWith("/report")) {
      const body = parseBody();
      cloudReports.push({ url: target, body });
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ ok: false, code: "unexpected_route" }, 404);
  };

  const daemon = createRelayDaemon({
    port: 0,
    privateDir,
    fetchImpl: mockCloudFetch,
    pollIntervalMs: 60,
    fallbackPollIntervalMs: 60,
    allowedExtensionIds: [EXT_ID],
  });

  let clientA = null;
  let clientB = null;
  let clientClone = null;
  let pollerA = null;
  let pollerB = null;

  try {
    const info = await daemon.start();

    // Helper fetch that routes 127.0.0.1 to real Node fetch (with Extension Origin) and gateway to mockCloudFetch
    const makeBrowserFetch = ({ loggedIn }) => async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith(`http://127.0.0.1:${info.port}/`)) {
        const headers = new Headers(init.headers || {});
        headers.set("Origin", EXT_ORIGIN);
        return globalThis.fetch(target, { ...init, headers });
      }
      if (!loggedIn) return jsonResponse({ error: "login_required" }, 401);
      return mockCloudFetch(target, init);
    };

    const makeWsFactory = () => (wsUrl) => connectWebSocket(wsUrl, { headers: { origin: EXT_ORIGIN } });

    // 1. Browser A (Leader Chrome) bootstraps via real daemon control plane
    const storageA = createMemoryStorage();
    await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: "pl-live-leader-0001",
      deviceName: "Leader Chrome",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    await saveRelayConfig({ enabled: true }, storageA);

    pollerA = createFlowTaskPoller({
      storage: storageA,
      sessionStorage: createMemoryStorage(),
      packagedDefaults: { enabled: false },
      fetchImpl: makeBrowserFetch({ loggedIn: true }),
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
      navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
    });

    clientA = createRelayClient({
      storage: storageA,
      sessionStorage: createMemoryStorage(),
      ports: [info.port],
      flowTasks: pollerA,
      fetchImpl: makeBrowserFetch({ loggedIn: true }),
      createWebSocket: makeWsFactory(),
      nativeSend: async (msg) => {
        const booted = await requestRelayControl("bootstrap", {
          extensionId: EXT_ID,
          deviceId: msg.deviceId,
          scope: msg.scope,
          baseUrl: msg.baseUrl,
        }, { privateDir });
        return { ok: true, op: "relay.bootstrap", ...booted };
      },
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
    });
    pollerA.attachRelayClient(clientA);

    await clientA.connect();
    await waitFor(async () => {
      const s = await clientA.getStatus();
      return s.connected && s.isAuthLeader && s.mode === "relay_token";
    });
    assert.equal(issuedRelayToken, "plr_live_integration_token_001");

    // 2. Leader requests an 8-char pair code from real daemon
    const pairGrant = await clientA.requestPairCode();
    assert.equal(pairGrant.ok, true);
    assert.match(pairGrant.code, /^[\w-]{8}$/);

    // 3. Browser B (Zero-login AdsPower Follower) pairs via real POST /v1/pair
    const storageB = createMemoryStorage();
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      baseUrl: "",
      deviceName: "AdsPower 07",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    await storageB.set(PROFILE_MARKER_STORAGE_KEY, "adspower-original-marker");

    const bridgeCalls = [];
    pollerB = createFlowTaskPoller({
      storage: storageB,
      sessionStorage: createMemoryStorage(),
      packagedDefaults: { enabled: false },
      fetchImpl: makeBrowserFetch({ loggedIn: false }),
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
      navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
      executors: {
        "web-page-collector": async (params, opts) => ({
          collectedFrom: params.url,
          verifiedSelector: opts.remotePayload.selectors.title,
        }),
      },
    });

    clientB = createRelayClient({
      storage: storageB,
      sessionStorage: createMemoryStorage(),
      ports: [info.port],
      flowTasks: pollerB,
      bridgeExecutor: createBridgeExecutor({
        bridge: {
          async call(req) {
            bridgeCalls.push(req);
            return { ok: true, result: { tabs: [{ id: 1, url: "https://shop.example" }] } };
          },
        },
      }),
      fetchImpl: makeBrowserFetch({ loggedIn: false }),
      createWebSocket: makeWsFactory(),
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
    });
    pollerB.attachRelayClient(clientB);

    const pairedB = await clientB.pair({ code: pairGrant.code });
    assert.equal(pairedB.ok, true);
    const deviceB = pairedB.deviceId;
    await waitFor(async () => {
      const s = await clientB.getStatus();
      return s.connected && s.mode === "relay_token" && s.role === "follower" && s.browserCount === 2;
    });

    // 4. Close Leader A! Relay Token keeps Daemon running with 0ms interruption!
    await clientA.disconnect({ keepEnabled: false });
    await pollerA.stop();

    // 5. Dispatch both an Ed25519-verified Flow task and a controlled Bridge task to zero-login Follower B
    pendingFollowerTasks.push(
      {
        taskId: "plt_live_flow_1",
        flowId: "web-page-collector",
        leaseToken: "lease_live_flow_1",
        capabilityKind: "flow",
        targetDeviceId: deviceB,
        params: { url: "https://example.com/product" },
      },
      {
        taskId: "plt_live_bridge_1",
        flowId: "bridge.read:list_tabs",
        leaseToken: "lease_live_bridge_1",
        capabilityKind: "bridge",
        targetDeviceId: deviceB,
        params: {},
      },
    );

    await waitFor(() => cloudReports.length >= 2);
    const flowReport = cloudReports.find((r) => r.url.includes("plt_live_flow_1"));
    const bridgeReport = cloudReports.find((r) => r.url.includes("plt_live_bridge_1"));
    assert.equal(flowReport.body.status, "succeeded");
    assert.equal(flowReport.body.deviceId, deviceB);
    assert.deepEqual(flowReport.body.result, {
      collectedFrom: "https://example.com/product",
      verifiedSelector: "h1",
    });
    assert.equal(bridgeReport.body.status, "succeeded");
    assert.equal(bridgeReport.body.deviceId, deviceB);
    assert.deepEqual(bridgeReport.body.result, { tabs: [{ id: 1, url: "https://shop.example" }] });
    assert.equal(bridgeCalls.length, 1);

    // 6. Snapshot-clone of Follower B connects with stale authSeq -> real daemon sends identity.rebind!
    const clonedStorage = createMemoryStorage();
    for (const key of [
      RELAY_CONFIG_STORAGE_KEY,
      FLOW_RELEASE_STORAGE_KEYS.config,
      FLOW_RELEASE_DEVICE_ID_KEY,
      FLOW_RELEASE_DEVICE_NAME_KEY,
      PROFILE_MARKER_STORAGE_KEY,
    ]) {
      const val = await storageB.get(key);
      if (val !== undefined) await clonedStorage.set(key, val);
    }
    // Simulate offline snapshot with stale authSeq=1 (while live B already advanced to authSeq=2)
    await saveRelayConfig({ authSeq: 1 }, clonedStorage);

    clientClone = createRelayClient({
      storage: clonedStorage,
      sessionStorage: createMemoryStorage(), // fresh sessionStorage => distinct instanceId
      ports: [info.port],
      fetchImpl: makeBrowserFetch({ loggedIn: false }),
      createWebSocket: makeWsFactory(),
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
    });

    await clientClone.connect();
    await waitFor(async () => {
      const cloneDev = await clonedStorage.get(FLOW_RELEASE_DEVICE_ID_KEY);
      return cloneDev && cloneDev !== deviceB && clientClone.isActiveAndConnected();
    });

    const newCloneDeviceId = await clonedStorage.get(FLOW_RELEASE_DEVICE_ID_KEY);
    assert.notEqual(newCloneDeviceId, deviceB);
    assert.notEqual(await clonedStorage.get(PROFILE_MARKER_STORAGE_KEY), "adspower-original-marker");
    assert.equal((await loadRelayConfig(clonedStorage)).authSeq, 2);
    assert.deepEqual(
      (await clonedStorage.get(FLOW_RELEASE_STORAGE_KEYS.config)).trustedPublicKeys,
      { "alpha-key": signedRelease.spki },
    );
    // Original Follower B remains online and untouched
    assert.equal(clientB.isActiveAndConnected(), true);
    assert.equal(await storageB.get(FLOW_RELEASE_DEVICE_ID_KEY), deviceB);
  } finally {
    await clientClone?.disconnect({ keepEnabled: false }).catch(() => {});
    await clientB?.disconnect({ keepEnabled: false }).catch(() => {});
    await clientA?.disconnect({ keepEnabled: false }).catch(() => {});
    await pollerB?.stop().catch(() => {});
    await pollerA?.stop().catch(() => {});
    await daemon.close();
    rmSync(privateDir, { recursive: true, force: true });
  }
});

test("live Leader Proxy fallback via real daemon + task.cancel aborts active task without stale report + pl.relay.* message handlers", async () => {
  const privateDir = mkdtempSync(path.join(os.tmpdir(), "pl-relay-proxy-test-"));
  const proxyPaths = [];
  const legacyReports = [];
  let pendingTask = null;

  const mockCloudFetch = async (url, init = {}) => {
    const target = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (target === `${GATEWAY}/api/identity`) return jsonResponse(SCOPE_A);
    if (target === `${GATEWAY}/api/pagelens/relays/issue`) {
      // Simulate cloud environment where Phase 2 relay/issue is not yet enabled -> triggers Leader Proxy fallback
      return jsonResponse({ ok: false, code: "-702", error: "cgw_gate" }, 403);
    }
    if (target === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
      proxyPaths.push("/api/pagelens/flows/tasks/poll");
      if (pendingTask && pendingTask.targetDeviceId === body.deviceId && !body.busy) {
        const task = pendingTask;
        pendingTask = null;
        return jsonResponse({ ok: true, nextPollAfterMs: 100, task });
      }
      return jsonResponse({ ok: true, nextPollAfterMs: 100 });
    }
    if (target.includes("/api/pagelens/flows/tasks/") && target.endsWith("/report")) {
      proxyPaths.push(new URL(target).pathname);
      legacyReports.push({ url: target, body });
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ ok: false }, 404);
  };

  const daemon = createRelayDaemon({
    port: 0,
    privateDir,
    fetchImpl: mockCloudFetch,
    pollIntervalMs: 60,
    fallbackPollIntervalMs: 60,
    allowedExtensionIds: [EXT_ID],
  });

  let clientA = null;
  let clientB = null;
  try {
    const info = await daemon.start();
    const makeBrowserFetch = ({ loggedIn }) => async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith(`http://127.0.0.1:${info.port}/`)) {
        const headers = new Headers(init.headers || {});
        headers.set("Origin", EXT_ORIGIN);
        return globalThis.fetch(target, { ...init, headers });
      }
      if (!loggedIn) return jsonResponse({ error: "login_required" }, 401);
      return mockCloudFetch(target, init);
    };
    const makeWsFactory = () => (wsUrl) => connectWebSocket(wsUrl, { headers: { origin: EXT_ORIGIN } });

    const storageA = createMemoryStorage();
    await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: "pl-proxy-leader-001",
      deviceName: "Proxy Leader",
      trustedPublicKeys: { "alpha-key": "pub" },
    });
    clientA = createRelayClient({
      storage: storageA,
      sessionStorage: createMemoryStorage(),
      ports: [info.port],
      fetchImpl: makeBrowserFetch({ loggedIn: true }),
      createWebSocket: makeWsFactory(),
      nativeSend: async (msg) => {
        const booted = await requestRelayControl("bootstrap", {
          extensionId: EXT_ID,
          deviceId: msg.deviceId,
          scope: msg.scope,
          baseUrl: msg.baseUrl,
        }, { privateDir });
        return { ok: true, op: "relay.bootstrap", ...booted };
      },
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
    });

    // Enable via sidepanel runtime message API
    await clientA.handleMessage({ type: "pl.relay.setEnabled", enabled: true });
    await waitFor(async () => {
      const st = await clientA.handleMessage({ type: "pl.relay.status" });
      return st.connected && st.isAuthLeader && st.mode === "leader_proxy" && st.relayMode === "loopback";
    });

    const ticketRes = await clientA.handleMessage({ type: "pl.relay.createBatchTicket", maxUses: 5 });
    assert.equal(ticketRes.ok, true);
    assert.ok(ticketRes.ticket.length >= 32);
    assert.equal(ticketRes.maxUses, 5);

    const pairCodeRes = await clientA.handleMessage({ type: "pl.relay.createPairCode" });
    assert.equal(pairCodeRes.ok, true);
    assert.match(pairCodeRes.code, /^[\w-]{8}$/);

    // Pair Follower B via pl.relay.pair
    const storageB = createMemoryStorage();
    clientB = createRelayClient({
      storage: storageB,
      sessionStorage: createMemoryStorage(),
      ports: [info.port],
      bridgeExecutor: createBridgeExecutor({
        bridge: {
          async call(req) {
            return { ok: true, result: { windows: [{ id: 1, focused: true }], echoed: req.tool } };
          },
        },
      }),
      fetchImpl: makeBrowserFetch({ loggedIn: false }),
      createWebSocket: makeWsFactory(),
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 BitBrowser Chrome/124.0.0.0", platform: "MacIntel" },
    });

    const pairReply = await clientB.handleMessage({ type: "pl.relay.pair", code: pairCodeRes.code });
    assert.equal(pairReply.ok, true);
    const deviceB = pairReply.deviceId;
    await waitFor(async () => {
      const st = await clientB.handleMessage({ type: "pl.relay.status" });
      return st.connected && st.mode === "leader_proxy" && st.role === "follower";
    });

    // Follower B receives a bridge task proxied entirely through Leader A
    pendingTask = {
      taskId: "plt_proxy_bridge_1",
      flowId: "list_windows",
      leaseToken: "lease_proxy_1",
      capabilityKind: "bridge",
      targetDeviceId: deviceB,
      params: {},
    };
    await waitFor(() => legacyReports.length >= 1);
    assert.equal(legacyReports[0].body.status, "succeeded");
    assert.equal(legacyReports[0].body.deviceId, deviceB);
    assert.deepEqual(legacyReports[0].body.result, { windows: [{ id: 1, focused: true }], echoed: "list_windows" });
    assert.ok(proxyPaths.includes("/api/pagelens/flows/tasks/poll"));
    assert.ok(proxyPaths.includes("/api/pagelens/flows/tasks/plt_proxy_bridge_1/report"));

    // Verify task.cancel aborts an in-flight task without sending a stale task.report
    const wsCancel = createMockWebSocket();
    const cancelStorage = createMemoryStorage();
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId: "plr_host_cancel",
      browserToken: "cancel-token",
      authSeq: 1,
    }, cancelStorage);
    await cancelStorage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-cancel-dev-0001");
    let abortedSignal = false;
    let releaseSlowTask;
    const cancelClient = createRelayClient({
      storage: cancelStorage,
      sessionStorage: createMemoryStorage(),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_cancel" });
        }
        return new Response("404", { status: 404 });
      },
      createWebSocket: () => wsCancel,
      onTaskDispatch: async (_task, { signal }) => {
        signal.addEventListener("abort", () => {
          abortedSignal = true;
        });
        await new Promise((resolve) => {
          releaseSlowTask = resolve;
        });
        return { status: "succeeded", result: { late: true } };
      },
      alarms: { async create() {}, async clear() {} },
    });
    try {
      await cancelClient.connect();
      wsCancel.serverOpen();
      wsCancel.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "n-cancel" });
      await flushMicrotasks();
      const cancelAuth = wsCancel.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      wsCancel.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId: "pl-cancel-dev-0001",
        authSeq: 2,
        relayId: "plr_host_cancel",
        serverHmac: await signWelcomeHmac("cancel-token", "n-cancel", cancelAuth.clientNonce, "plr_host_cancel", "pl-cancel-dev-0001"),
      });
      await flushMicrotasks();

      wsCancel.serverSend({
        type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
        task: { taskId: "plt_slow", flowId: "web-page-collector", leaseToken: "lease_slow", capabilityKind: "flow", params: {} },
      });
      await flushMicrotasks();
      wsCancel.serverSend({ type: RELAY_MESSAGE_TYPES.TASK_CANCEL, taskId: "plt_slow" });
      await flushMicrotasks();
      assert.equal(abortedSignal, true);
      releaseSlowTask();
      await flushMicrotasks();
      assert.equal(wsCancel.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.TASK_REPORT).length, 0);
    } finally {
      await cancelClient.disconnect({ keepEnabled: false });
    }
  } finally {
    await clientB?.disconnect({ keepEnabled: false }).catch(() => {});
    await clientA?.disconnect({ keepEnabled: false }).catch(() => {});
    await daemon.close();
    rmSync(privateDir, { recursive: true, force: true });
  }
});

test("security hardening: leader-proxy fails closed without allowedBaseUrl, non-leader refuses proxy, dead daemon auto-bootstraps, and handshake timeout recovers", async () => {
  let leakedFetches = 0;
  const spyFetch = async () => {
    leakedFetches += 1;
    return jsonResponse({ ok: true });
  };

  // 1. leader-proxy MUST fail closed when allowedBaseUrl is omitted/empty
  const noAllow = await executeLeaderProxyFetch({
    baseUrl: GATEWAY,
    method: "GET",
    path: "/api/identity",
  }, { fetchImpl: spyFetch });
  assert.equal(noAllow.ok, false);
  assert.equal(noAllow.status, 403);
  assert.equal(noAllow.code, "base_url_not_allowed");
  assert.equal(leakedFetches, 0);

  // 2. Non-leader browser refuses upstream.fetch and auth.mint_relay_token from daemon
  const wsFollower = createMockWebSocket();
  const storageFollower = createMemoryStorage();
  const followerTimers = createFakeTimerHarness();
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId: "plr_host_sec",
    browserToken: "tok-sec",
    authSeq: 1,
  }, storageFollower);
  await storageFollower.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-follower-sec-01");
  const followerClient = createRelayClient({
    storage: storageFollower,
    sessionStorage: createMemoryStorage(),
    setTimer: followerTimers.setTimer,
    clearTimer: followerTimers.clearTimer,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/health")) {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_sec" });
      }
      leakedFetches += 1;
      return jsonResponse({});
    },
    createWebSocket: () => wsFollower,
    alarms: { async create() {}, async clear() {} },
  });
  try {
    await followerClient.connect();
    wsFollower.serverOpen();
    wsFollower.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "n-sec" });
    await flushMicrotasks();
    const secAuth = wsFollower.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    wsFollower.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-follower-sec-01",
      authSeq: 2,
      relayId: "plr_host_sec",
      serverHmac: await signWelcomeHmac("tok-sec", "n-sec", secAuth.clientNonce, "plr_host_sec", "pl-follower-sec-01"),
    });
    wsFollower.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId: "plr_host_sec",
      mode: "leader_proxy",
      relayMode: "loopback",
      isAuthLeader: false,
      browserCount: 2,
      scope: SCOPE_A,
      baseUrl: "https://daemon-injected.example",
    });
    await flushMicrotasks();

    wsFollower.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "evil-proxy-1",
      baseUrl: "https://daemon-injected.example",
      method: "POST",
      path: "/api/pagelens/flows/tasks/poll",
      body: {},
    });
    wsFollower.serverSend({
      type: RELAY_MESSAGE_TYPES.AUTH_MINT_RELAY_TOKEN,
      requestId: "evil-mint-1",
      baseUrl: "https://daemon-injected.example",
      method: "POST",
      path: "/api/pagelens/relays/issue",
      body: {},
    });
    await flushMicrotasks();

    const proxyDenied = wsFollower.sent.find((m) => m.requestId === "evil-proxy-1");
    const mintDenied = wsFollower.sent.find((m) => m.requestId === "evil-mint-1");
    assert.equal(proxyDenied?.status, 403);
    assert.equal(proxyDenied?.body?.code, "leader_required");
    assert.equal(mintDenied?.ok, false);
    assert.equal(mintDenied?.error, "leader_required");
    assert.equal(leakedFetches, 0);
  } finally {
    await followerClient.disconnect({ keepEnabled: false });
  }

  // 3. Dead daemon on persisted port triggers native bootstrap respawn (and never connects to dead port)
  const storageDead = createMemoryStorage();
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId: "plr_host_old",
    browserToken: "existing-token",
    authSeq: 5,
  }, storageDead);
  await storageDead.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-respawn-dev-01");
  let respawned = false;
  let wsAttempted = 0;
  const timers = createFakeTimerHarness();
  const respawnClient = createRelayClient({
    storage: storageDead,
    sessionStorage: createMemoryStorage(),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    nativeSend: async (req) => {
      if (req.op === "relay.bootstrap") {
        respawned = true;
        return {
          ok: true,
          op: "relay.bootstrap",
          port: 47822,
          relayId: "plr_host_old",
          browserToken: "ignored-since-same-relay",
          deviceId: "pl-different-id",
          authSeq: 1,
        };
      }
      return { ok: false };
    },
    fetchImpl: async (url) => {
      if (respawned && String(url) === "http://127.0.0.1:47822/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_old" });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: (url) => {
      wsAttempted += 1;
      assert.equal(url, "ws://127.0.0.1:47822/v1/ws");
      return createMockWebSocket();
    },
    alarms: { async create() {}, async clear() {} },
  });
  const respawnRes = await respawnClient.connect();
  assert.equal(respawnRes.ok, true);
  assert.equal(respawned, true);
  assert.equal(wsAttempted, 1);
  // Existing credentials preserved because relayId matched
  const cfgAfterRespawn = await loadRelayConfig(storageDead);
  assert.equal(cfgAfterRespawn.port, 47822);
  assert.equal(cfgAfterRespawn.browserToken, "existing-token");
  assert.equal(cfgAfterRespawn.authSeq, 5);

  // 4. Stalled handshake times out cleanly instead of wedging connecting=true
  const hsTimer = timers.armed().find((t) => t.ms === 10_000);
  assert.ok(hsTimer, "handshake timeout timer must be armed");
  timers.fire(hsTimer);
  await flushMicrotasks();
  const statusAfterTimeout = await respawnClient.getStatus();
  assert.equal(statusAfterTimeout.connected, false);
  assert.notEqual(statusAfterTimeout.state, "connecting");
  await respawnClient.disconnect({ keepEnabled: false });
});

test("mutual HMAC rejects spoofed server welcome/rebind and gates pre-auth dispatch, cancel, proxy, and mint", async () => {
  // 1. Spoofed server: pre-auth messages ignored, bad welcome serverHmac closes with state=error & lastError=server_auth_failed
  const storage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const relayId = "plr_host_spoof_check";
  const token = "secret-real-browser-token";
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-victim-browser-01",
    deviceName: "Victim",
    trustedPublicKeys: { "k1": "pub1" },
  });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-victim-browser-01");
  await storage.set(PROFILE_MARKER_STORAGE_KEY, "orig-marker");
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: token,
    authSeq: 5,
  }, storage);

  let dispatchedCount = 0;
  let proxyFetchCount = 0;
  const sockets = [];
  const client = createRelayClient({
    storage,
    sessionStorage,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    fetchImpl: async (url) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      proxyFetchCount += 1;
      return jsonResponse(SCOPE_A);
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
    onTaskDispatch: async () => {
      dispatchedCount += 1;
      return { status: "succeeded", result: {} };
    },
    alarms: { async create() {}, async clear() {} },
  });

  try {
    await client.connect();
    const ws1 = sockets[0];
    ws1.serverOpen();
    ws1.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "srv-nonce-1" });
    await flushMicrotasks();

    // Pre-auth task.dispatch / task.cancel / upstream.fetch / auth.mint_relay_token MUST be ignored
    ws1.serverSend({
      type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
      task: { taskId: "plt_preauth", flowId: "extract_page", leaseToken: "lease_pre", capabilityKind: "bridge", params: {} },
    });
    ws1.serverSend({ type: RELAY_MESSAGE_TYPES.TASK_CANCEL, taskId: "plt_preauth" });
    ws1.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "preauth-fetch",
      baseUrl: GATEWAY,
      method: "GET",
      path: "/api/identity",
      scope: SCOPE_A,
    });
    ws1.serverSend({
      type: RELAY_MESSAGE_TYPES.AUTH_MINT_RELAY_TOKEN,
      requestId: "preauth-mint",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/relays/issue",
      scope: SCOPE_A,
    });
    await flushMicrotasks();
    assert.equal(dispatchedCount, 0);
    assert.equal(proxyFetchCount, 0);
    assert.equal(ws1.sent.length, 1, "only auth.response should be sent before welcome");

    // Spoofed welcome with wrong serverHmac -> closes connection, state=error, lastError=server_auth_failed, authSeq unchanged
    ws1.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-victim-browser-01",
      authSeq: 6,
      relayId,
      serverHmac: "0".repeat(64),
    });
    await flushMicrotasks();

    assert.deepEqual(ws1.closedWith, { code: 1008, reason: "server_auth_failed" });
    const badStatus = await client.getStatus();
    assert.equal(badStatus.authenticated, false);
    assert.equal(badStatus.connected, false);
    assert.equal(badStatus.state, "error");
    assert.equal(badStatus.lastError, "server_auth_failed");
    assert.equal((await loadRelayConfig(storage)).authSeq, 5);
    assert.equal(ws1.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_ACK), false);
    assert.equal(timers.armed().length, 0, "must not auto-reconnect into error state after server_auth_failed");

    // 2. Spoofed handshake identity.rebind (bad rebindHmac) MUST NOT overwrite credentials
    await client.connect({ forceReconnect: true });
    const ws2 = sockets[1];
    ws2.serverOpen();
    ws2.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "srv-nonce-2" });
    await flushMicrotasks();
    const auth2 = ws2.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    const validHsHmac = await signWelcomeHmac(token, "srv-nonce-2", auth2.clientNonce, relayId, "pl-victim-browser-01");
    ws2.serverSend({
      type: RELAY_MESSAGE_TYPES.IDENTITY_REBIND,
      deviceId: "pl-hijacked-device-99",
      browserToken: "attacker-token",
      authSeq: 1,
      relayId,
      serverHmac: validHsHmac,
      rebindNonce: "a".repeat(64),
      rebindHmac: "f".repeat(64),
    });
    await flushMicrotasks();

    assert.deepEqual(ws2.closedWith, { code: 1008, reason: "server_auth_failed" });
    assert.equal((await loadRelayConfig(storage)).browserToken, token);
    assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-victim-browser-01");
    assert.equal(await storage.get(PROFILE_MARKER_STORAGE_KEY), "orig-marker");
    assert.equal((await client.getStatus()).state, "error");
    assert.equal((await client.getStatus()).lastError, "server_auth_failed");

    // 3. Valid handshake + valid post-auth cloud rebind succeeds, then spoofed post-auth rebind with old token is rejected
    await client.connect({ forceReconnect: true });
    const ws3 = sockets[2];
    ws3.serverOpen();
    ws3.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "srv-nonce-3" });
    await flushMicrotasks();
    const auth3 = ws3.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws3.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-victim-browser-01",
      authSeq: 6,
      relayId,
      serverHmac: await signWelcomeHmac(token, "srv-nonce-3", auth3.clientNonce, relayId, "pl-victim-browser-01"),
    });
    await flushMicrotasks();
    assert.equal((await client.getStatus()).authenticated, true);

    const validRebindNonce = "b".repeat(64);
    const rotatedToken = "rotated-token-after-conflict";
    ws3.serverSend({
      type: RELAY_MESSAGE_TYPES.IDENTITY_REBIND,
      deviceId: "pl-rotated-device-02",
      browserToken: rotatedToken,
      authSeq: 1,
      relayId,
      rebindNonce: validRebindNonce,
      serverHmac: await signRebindHmac(token, validRebindNonce, relayId, "pl-rotated-device-02"),
    });
    await flushMicrotasks();
    assert.equal((await loadRelayConfig(storage)).browserToken, rotatedToken);
    assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-rotated-device-02");

    // Attempt second post-auth rebind signed with the OLD token -> MUST be rejected and credentials untouched
    const badPostNonce = "c".repeat(64);
    ws3.serverSend({
      type: RELAY_MESSAGE_TYPES.IDENTITY_REBIND,
      deviceId: "pl-hijacked-post-03",
      browserToken: "attacker-post-token",
      authSeq: 1,
      relayId,
      rebindNonce: badPostNonce,
      serverHmac: await signRebindHmac(token, badPostNonce, relayId, "pl-hijacked-post-03"),
    });
    await flushMicrotasks();
    assert.deepEqual(ws3.closedWith, { code: 1008, reason: "server_auth_failed" });
    assert.equal((await loadRelayConfig(storage)).browserToken, rotatedToken);
    assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-rotated-device-02");
    assert.equal((await client.getStatus()).state, "error");
    assert.equal((await client.getStatus()).lastError, "server_auth_failed");
  } finally {
    await client.disconnect({ keepEnabled: false });
  }
});

test("leader-proxy dual-checks identity before and after POST/mint, rejects mid-request switch/logout, and refreshes auth.report", async () => {
  // 1. Direct unit test: POST mid-request account switch drops cross-account body & returns verifiedScope=null
  let identityStep = 0;
  const pollBodyLeaked = { ok: true, task: { taskId: "plt_wrong_account_task" } };
  const switchedPost = await executeLeaderProxyFetch({
    requestId: "req-switch-1",
    baseUrl: GATEWAY,
    method: "POST",
    path: "/api/pagelens/flows/tasks/poll",
    scope: SCOPE_A,
    body: { deviceId: "pl-dev-1" },
  }, {
    allowedBaseUrl: GATEWAY,
    getIdentity: async () => (++identityStep === 1 ? SCOPE_A : SCOPE_B),
    fetchImpl: async (url) => {
      if (String(url).endsWith("/tasks/poll")) return jsonResponse(pollBodyLeaked);
      return jsonResponse({ ok: false }, 404);
    },
  });
  assert.equal(switchedPost.ok, false);
  assert.equal(switchedPost.status, 403);
  assert.equal(switchedPost.code, "proxy_scope_mismatch");
  assert.equal(switchedPost.verifiedScope, null);
  assert.deepEqual(switchedPost.body, { ok: false, code: "proxy_scope_mismatch" });
  assert.equal(identityStep, 2);

  // 2. Direct unit test: POST mid-request logout returns auth_required & verifiedScope=null
  let logoutStep = 0;
  const loggedOutPost = await executeLeaderProxyFetch({
    requestId: "req-logout-1",
    baseUrl: GATEWAY,
    method: "POST",
    path: "/api/pagelens/flows/tasks/plt_9/report",
    scope: SCOPE_A,
    body: { status: "succeeded" },
  }, {
    allowedBaseUrl: GATEWAY,
    fetchImpl: async (url) => {
      if (String(url) === `${GATEWAY}/api/identity`) {
        logoutStep += 1;
        return logoutStep === 1 ? jsonResponse(SCOPE_A) : jsonResponse({ error: "unauthorized" }, 401);
      }
      return jsonResponse({ ok: true });
    },
  });
  assert.equal(loggedOutPost.ok, false);
  assert.equal(loggedOutPost.status, 401);
  assert.equal(loggedOutPost.code, "auth_required");
  assert.equal(loggedOutPost.verifiedScope, null);
  assert.deepEqual(loggedOutPost.body, { ok: false, code: "auth_required" });

  // 3. Direct unit test: mint mid-request switch returns verifiedScope=null
  let mintStep = 0;
  const switchedMint = await executeLeaderMintRelayToken({
    requestId: "mint-switch-2",
    baseUrl: GATEWAY,
    scope: SCOPE_A,
    relayId: "plr_host_1",
    machineId: "plm-1",
  }, {
    allowedBaseUrl: GATEWAY,
    getIdentity: async () => (++mintStep === 1 ? SCOPE_A : SCOPE_B),
    fetchImpl: async () => jsonResponse({
      ok: true,
      relayToken: "plr_should_not_return",
      credential: { relayId: "plr_host_1", machineId: "plm-1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    }, 201),
  });
  assert.equal(switchedMint.ok, false);
  assert.equal(switchedMint.code, "proxy_scope_mismatch");
  assert.equal(switchedMint.verifiedScope, null);

  // 4. RelayClient integration: Leader switches from SCOPE_A to SCOPE_B mid-POST -> refuses & sends refreshed auth.report with SCOPE_B
  const storage = createMemoryStorage();
  const relayId = "plr_host_switch_client";
  const token = "tok-leader-switch";
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-leader-switch-01",
    deviceName: "Leader Switch",
    trustedPublicKeys: { "k1": "pub1" },
  });
  await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: token, authSeq: 1 }, storage);
  const ws = createMockWebSocket();
  let currentAccount = SCOPE_A;
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    fetchImpl: async (url) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (String(url) === `${GATEWAY}/api/identity`) {
        return jsonResponse(currentAccount);
      }
      if (String(url) === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
        // Account switches to SCOPE_B while the POST is in flight!
        currentAccount = SCOPE_B;
        return jsonResponse({ ok: true, task: { taskId: "plt_leaked_b" } });
      }
      return jsonResponse({ ok: false }, 404);
    },
    createWebSocket: () => ws,
    alarms: { async create() {}, async clear() {} },
  });

  try {
    await client.connect();
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "n-sw" });
    await flushMicrotasks();
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-leader-switch-01",
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac(token, "n-sw", auth.clientNonce, relayId, "pl-leader-switch-01"),
    });
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "leader_proxy",
      relayMode: "loopback",
      isAuthLeader: true,
      paired: false,
      browserCount: 1,
      scope: SCOPE_A,
      baseUrl: GATEWAY,
    });
    await flushMicrotasks();

    const reportsBefore = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length;
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "proxy-mid-switch",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/tasks/poll",
      scope: SCOPE_A,
      body: { deviceId: "pl-follower-01" },
    });
    await flushMicrotasks(16);

    const proxyReply = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE && m.requestId === "proxy-mid-switch");
    assert.ok(proxyReply);
    assert.equal(proxyReply.status, 403);
    assert.equal(proxyReply.verifiedScope, null);
    assert.deepEqual(proxyReply.body, { ok: false, code: "proxy_scope_mismatch" });

    const reportsAfter = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT);
    assert.ok(reportsAfter.length > reportsBefore, "mid-request account switch must trigger refreshed auth.report");
    assert.equal(reportsAfter.at(-1).loggedIn, true);
    assert.deepEqual(reportsAfter.at(-1).scope, SCOPE_B, "unpaired leader must report the new candidate scope after switching accounts");
  } finally {
    await client.disconnect({ keepEnabled: false });
  }
});

test("follower verify_fail never posts /api/pagelens/flows/report with own cookies, and relay waiting preserves direct polling", async () => {
  // 1. Follower logged into SCOPE_B executing tampered SCOPE_A task must never hit browser /api/pagelens/flows/report
  const storage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const validRelease = await createSignedRelease("web-page-collector");
  const tamperedRelease = await createSignedRelease("web-page-collector", { tamperSignature: true });
  const relayId = "plr_host_waiting_and_telem";
  const token = "tok-waiting-telem";

  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-wait-telem-01",
    deviceName: "Waiting Browser",
    taskPollingEnabled: true,
    trustedPublicKeys: { "alpha-key": validRelease.spki },
  });
  await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: token, authSeq: 1 }, storage);

  const timers = createFakeTimerHarness();
  const alarmLog = [];
  const directPolls = [];
  const directFlowReports = [];
  const ws = createMockWebSocket();

  const browserFetch = async (url) => {
    const target = String(url);
    if (target === "http://127.0.0.1:47821/v1/health") {
      return jsonResponse({ ok: true, protocolVersion: 1, relayId });
    }
    if (target === `${GATEWAY}/api/identity`) {
      return jsonResponse(SCOPE_B);
    }
    if (target === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
      directPolls.push(target);
      return jsonResponse({ nextPollAfterMs: 15_000 });
    }
    if (target === `${GATEWAY}/api/pagelens/flows/report`) {
      directFlowReports.push(target);
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ ok: false }, 404);
  };

  const poller = createFlowTaskPoller({
    storage,
    sessionStorage,
    packagedDefaults: { enabled: false },
    fetchImpl: browserFetch,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: {
      async create(name, info) { alarmLog.push({ op: "create", name, info }); },
      async clear(name) { alarmLog.push({ op: "clear", name }); },
    },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });

  const client = createRelayClient({
    storage,
    sessionStorage,
    flowTasks: poller,
    fetchImpl: browserFetch,
    createWebSocket: () => ws,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  poller.attachRelayClient(client);

  try {
    // Start direct short polling before Relay connects
    await poller.poll();
    assert.equal(directPolls.length, 1);
    const directTimer = timers.armed().find((t) => t.ms >= 10_000 && t.ms <= 20_000);
    assert.ok(directTimer, "direct short polling timer must be armed");

    // Relay completes handshake (WELCOME) and receives STATUS_UPDATE mode=waiting
    await client.connect();
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "n-wait" });
    await flushMicrotasks();
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-wait-telem-01",
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac(token, "n-wait", auth.clientNonce, relayId, "pl-wait-telem-01"),
    });
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "waiting",
      relayMode: "loopback",
      isAuthLeader: false,
      paired: true,
      browserCount: 1,
      scope: SCOPE_A,
      baseUrl: GATEWAY,
    });
    await flushMicrotasks();

    // Direct polling MUST NOT be killed while Relay is in waiting!
    assert.equal(client.isActiveAndConnected(), true);
    assert.equal(client.isAggregating(), false);
    assert.equal(directTimer.armed, true, "WELCOME + waiting must not kill existing direct poll timer");
    assert.equal(alarmLog.some((entry) => entry.op === "clear"), false, "waiting must not clear direct poll alarm");
    await poller.pollNow();
    assert.equal(directPolls.length, 2, "direct short polling must keep running while relay is waiting");

    // Transition to active upstream (relay_token) -> NOW Relay takes over and stops direct timer/alarm
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "relay_token",
      relayMode: "relay_token",
      isAuthLeader: false,
      paired: true,
      browserCount: 2,
      scope: SCOPE_A,
      baseUrl: GATEWAY,
    });
    await flushMicrotasks();
    assert.equal(client.isAggregating(), true);
    assert.equal(alarmLog.some((entry) => entry.op === "clear"), true, "relay_token takeover must clear direct poll alarm");
    const skipped = await poller.poll();
    assert.equal(skipped.mode, "relay");
    assert.equal(directPolls.length, 2);

    // Dispatch a Flow task whose payload signature is tampered -> verify_fail MUST NOT call browser /api/pagelens/flows/report
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
      task: {
        taskId: "plt_verify_fail_iso",
        flowId: "web-page-collector",
        leaseToken: "lease_verify_fail",
        capabilityKind: "flow",
        params: { url: "https://example.com" },
      },
    });
    await flushMicrotasks();
    const resolveReq = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.UPSTREAM_FETCH && m.operation === "resolve");
    assert.ok(resolveReq);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE,
      requestId: resolveReq.requestId,
      status: 200,
      verifiedScope: SCOPE_A,
      body: {
        ok: true,
        serverTime: new Date().toISOString(),
        flows: [{
          flow_id: "web-page-collector",
          decision: "allow",
          unchanged: false,
          release: tamperedRelease.envelope,
          offline_policy: "fail_closed",
          ttl_sec: 0,
        }],
      },
    });
    await flushMicrotasks();
    const payloadReq = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.UPSTREAM_FETCH && m.operation === "payload");
    assert.ok(payloadReq);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE,
      requestId: payloadReq.requestId,
      status: 200,
      verifiedScope: SCOPE_A,
      body: {
        ok: true,
        serverTime: new Date().toISOString(),
        payload: tamperedRelease.payload,
        release: tamperedRelease.envelope,
      },
    });
    await flushMicrotasks(16);

    const taskReport = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.TASK_REPORT && m.taskId === "plt_verify_fail_iso");
    assert.ok(taskReport, "verify_fail must still report failure via task.report to scoped daemon");
    assert.equal(taskReport.body.status, "failed");
    assert.match(taskReport.body.errorCode, /signature|verify/i);
    assert.equal(directFlowReports.length, 0, "Follower verify_fail must NEVER POST /api/pagelens/flows/report with browser cookies");

    // Falling back from relay_token to waiting smoothly resumes direct polling
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "waiting",
      relayMode: "loopback",
      isAuthLeader: false,
      paired: true,
      browserCount: 1,
      scope: SCOPE_A,
      baseUrl: GATEWAY,
    });
    await flushMicrotasks(12);
    assert.equal(client.isAggregating(), false);
    assert.equal(directPolls.length, 3, "fallback from relay_token to waiting must smoothly resume direct polling");
  } finally {
    await client.disconnect({ keepEnabled: false });
    await poller.stop();
  }
});

test("unauthenticated /v1/health never poisons stored relayId/port before HMAC verification, and paired follower self-heals scope detachment", async () => {
  // 1. Spoofed /v1/health on a different port must not overwrite persisted relayId/port before serverHmac succeeds
  const storage = createMemoryStorage();
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId: "pl-pin-relay-01",
    trustedPublicKeys: { "k1": "pub1" },
  });
  await saveRelayConfig({
    enabled: true,
    port: 47822,
    relayId: "plr_host_real_pinned",
    browserToken: "pinned-secret-token",
    authSeq: 4,
  }, storage);
  const wsSpoof = createMockWebSocket();
  const pinnedClient = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821, 47822],
    fetchImpl: async (url) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_spoof_rogue" });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => wsSpoof,
    alarms: { async create() {}, async clear() {} },
  });
  try {
    await pinnedClient.connect();
    // Before WS handshake succeeds, persisted port/relayId MUST remain untouched
    const cfgBeforeWs = await loadRelayConfig(storage);
    assert.equal(cfgBeforeWs.port, 47822);
    assert.equal(cfgBeforeWs.relayId, "plr_host_real_pinned");

    wsSpoof.serverOpen();
    wsSpoof.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "n-spoof" });
    await flushMicrotasks();
    const authMsg = wsSpoof.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    // Even if rogue server guesses or replays a welcome with spoofed relayId, pinned relayId rejects it
    wsSpoof.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-pin-relay-01",
      authSeq: 5,
      relayId: "plr_host_spoof_rogue",
      serverHmac: await signWelcomeHmac("pinned-secret-token", "n-spoof", authMsg.clientNonce, "plr_host_spoof_rogue", "pl-pin-relay-01"),
    });
    await flushMicrotasks();
    assert.deepEqual(wsSpoof.closedWith, { code: 1008, reason: "server_auth_failed" });
    const cfgAfterSpoof = await loadRelayConfig(storage);
    assert.equal(cfgAfterSpoof.port, 47822);
    assert.equal(cfgAfterSpoof.relayId, "plr_host_real_pinned");
    assert.equal(cfgAfterSpoof.authSeq, 4);
  } finally {
    await pinnedClient.disconnect({ keepEnabled: false });
  }

  // 2. Paired follower logged into SCOPE_B whose initial auth.report raced ahead of STATUS_UPDATE self-heals with loggedIn=false
  const pairedStorage = createMemoryStorage();
  const relayId = "plr_host_paired_heal";
  const token = "tok-paired-heal";
  let pairedAccount = SCOPE_B;
  const gatewayIndustries = [];
  await pairedStorage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    industryCode: "88",
    deviceId: "pl-paired-heal-01",
    trustedPublicKeys: { "k1": "pub1" },
  });
  await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: token, authSeq: 1 }, pairedStorage);
  const wsPaired = createMockWebSocket();
  const pairedClient = createRelayClient({
    storage: pairedStorage,
    sessionStorage: createMemoryStorage(),
    fetchImpl: async (url, init) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        assert.equal(new Headers(init?.headers).has("x-industry-code"), false);
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (String(url) === `${GATEWAY}/api/identity`) {
        gatewayIndustries.push(new Headers(init?.headers).get("x-industry-code"));
        return jsonResponse(pairedAccount);
      }
      return jsonResponse({ ok: false }, 404);
    },
    createWebSocket: () => wsPaired,
    alarms: { async create() {}, async clear() {} },
  });
  try {
    await pairedClient.connect();
    wsPaired.serverOpen();
    wsPaired.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "n-paired" });
    await flushMicrotasks();
    const auth = wsPaired.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    wsPaired.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-paired-heal-01",
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac(token, "n-paired", auth.clientNonce, relayId, "pl-paired-heal-01"),
    });
    await flushMicrotasks(12);
    // Initial auth.report fired before STATUS_UPDATE arrived and reported local SCOPE_B
    const initialReport = wsPaired.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT);
    assert.equal(initialReport?.loggedIn, true);
    assert.deepEqual(initialReport?.scope, SCOPE_B);

    // Daemon detaches on scope_mismatch and sends STATUS_UPDATE { paired: true, mode: "waiting" } with no scope
    wsPaired.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "waiting",
      relayMode: "loopback",
      isAuthLeader: false,
      paired: true,
      browserCount: 1,
    });
    await flushMicrotasks(12);

    const reports = wsPaired.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT);
    assert.equal(reports.length, 2, "client must immediately self-heal with loggedIn=false once paired=true detached status arrives");
    assert.equal(reports[1].loggedIn, false);

    // Restored pairing in industry 6 accepts the same local account in industry 88.
    pairedAccount = SCOPE_INDUSTRY_88;
    const pairedStatus = {
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "leader_proxy",
      paired: true,
      scope: SCOPE_INDUSTRY_6,
      baseUrl: GATEWAY,
    };
    wsPaired.serverSend(pairedStatus);
    await flushMicrotasks(12);
    assert.deepEqual((await pairedClient.reportAuthAndDevice()).scope, SCOPE_INDUSTRY_88);
    const reportCount = wsPaired.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length;
    assert.equal(reportCount, 3);

    // A repeated status from the original industry leaves that login report in effect.
    wsPaired.serverSend(pairedStatus);
    await flushMicrotasks(12);
    assert.equal(wsPaired.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length, reportCount);
    assert.deepEqual(gatewayIndustries, ["88", "88", "88"]);
  } finally {
    await pairedClient.disconnect({ keepEnabled: false });
  }
});

test("relay flow execution rejects mid-flight edition shift via verifiedScope and never poisons stale edition cache", async () => {
  const storage = createMemoryStorage();
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: false,
    baseUrl: GATEWAY,
    deviceId: "pl-edition-guard-01",
    accountSlot: "slot-edition-guard",
    trustedPublicKeys: {},
  });
  const poller = createFlowTaskPoller({
    storage,
    fetchImpl: async () => assert.fail("must not direct-fetch during relay execution"),
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    executors: { "web-page-collector": async () => assert.fail("mismatched edition must never execute flow") },
  });
  const relayStub = {
    async fetchUpstreamOperation(operation) {
      assert.equal(operation, "resolve");
      return {
        status: 200,
        verifiedScope: SCOPE_INDUSTRY_88,
        body: {
          ok: true,
          flows: [{ flow_id: "web-page-collector", decision: "allow", release: { content_sha256: "a".repeat(64) } }],
        },
      };
    },
  };
  const outcome = await poller.executeDispatchedTask(
    { taskId: "t-edition-shift", flowId: "web-page-collector", leaseToken: "lease-1", capabilityKind: "flow", params: {} },
    {
      relayClient: relayStub,
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => SCOPE_INDUSTRY_6,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.errorCode, "identity_changed");
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.decisions), undefined);
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.cache), undefined);

  // Missing verifiedScope on a 200 resolve response MUST fail closed with identity_unavailable.
  const missingScopeOutcome = await poller.executeDispatchedTask(
    { taskId: "t-missing-scope", flowId: "web-page-collector", leaseToken: "lease-2", capabilityKind: "flow", params: {} },
    {
      relayClient: {
        async fetchUpstreamOperation() {
          return {
            status: 200,
            body: {
              ok: true,
              flows: [{ flow_id: "web-page-collector", decision: "allow", release: { content_sha256: "b".repeat(64) } }],
            },
          };
        },
      },
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => SCOPE_INDUSTRY_6,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(missingScopeOutcome.status, "failed");
  assert.equal(missingScopeOutcome.errorCode, "identity_unavailable");

  // If resolve matches 0-6, then STATUS_UPDATE switches live scope to 0-88 before payload fails with 503 (no verifiedScope),
  // offline degradation MUST fail closed with identity_changed instead of serving stale 0-6 cache.
  const offlineStorage = createMemoryStorage();
  const signed = await createSignedRelease("web-page-collector");
  await offlineStorage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: false,
    baseUrl: GATEWAY,
    deviceId: "pl-offline-guard-01",
    accountSlot: "slot-offline-guard",
    trustedPublicKeys: { "alpha-key": signed.spki },
  });
  let liveScope = SCOPE_INDUSTRY_6;
  let executorCalls = 0;
  const offlinePoller = createFlowTaskPoller({
    storage: offlineStorage,
    fetchImpl: async () => assert.fail("must not direct-fetch"),
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    executors: {
      "web-page-collector": async () => {
        executorCalls += 1;
        return { ok: true };
      },
    },
  });
  // First seed the 0-6 offline cache cleanly.
  const seeded = await offlinePoller.executeDispatchedTask(
    { taskId: "t-seed-06", flowId: "web-page-collector", leaseToken: "lease-seed", capabilityKind: "flow", params: {} },
    {
      relayClient: {
        async fetchUpstreamOperation(op) {
          if (op === "resolve") {
            return {
              status: 200,
              verifiedScope: SCOPE_INDUSTRY_6,
              body: {
                ok: true,
                serverTime: new Date().toISOString(),
                flows: [{
                  flow_id: "web-page-collector",
                  decision: "allow",
                  release: signed.envelope,
                  offline_policy: "cache_ttl",
                  ttl_sec: 600,
                }],
              },
            };
          }
          return {
            status: 200,
            verifiedScope: SCOPE_INDUSTRY_6,
            body: { ok: true, serverTime: new Date().toISOString(), payload: signed.payload, release: signed.envelope },
          };
        },
      },
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => liveScope,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(seeded.status, "succeeded");
  assert.equal(executorCalls, 1);

  // Now resolve matches 0-6, STATUS_UPDATE switches liveScope to 0-88, and payload fails with 503 (no verifiedScope).
  const blockedOffline = await offlinePoller.executeDispatchedTask(
    { taskId: "t-stale-offline", flowId: "web-page-collector", leaseToken: "lease-offline", capabilityKind: "flow", params: {} },
    {
      relayClient: {
        async fetchUpstreamOperation(op) {
          if (op === "resolve") {
            return {
              status: 200,
              verifiedScope: SCOPE_INDUSTRY_6,
              body: {
                ok: true,
                serverTime: new Date().toISOString(),
                flows: [{
                  flow_id: "web-page-collector",
                  decision: "allow",
                  unchanged: false,
                  release: signed.envelope,
                  offline_policy: "cache_ttl",
                  ttl_sec: 600,
                }],
              },
            };
          }
          // STATUS_UPDATE switches edition to 0-88 before payload fails.
          liveScope = SCOPE_INDUSTRY_88;
          return { status: 503, body: { ok: false, code: "leader_unavailable" } };
        },
      },
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => liveScope,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(blockedOffline.status, "failed");
  assert.equal(blockedOffline.errorCode, "identity_changed");
  assert.equal(executorCalls, 1, "stale 0-6 offline cache must NOT execute after STATUS_UPDATE switched edition");

  // If Relay disconnects (getRelayScope() returns null) and payload fails, offline fallback MUST NOT fall back to stale relayScope.
  liveScope = SCOPE_INDUSTRY_6;
  const disconnectedOffline = await offlinePoller.executeDispatchedTask(
    { taskId: "t-disconnected-offline", flowId: "web-page-collector", leaseToken: "lease-disc", capabilityKind: "flow", params: {} },
    {
      relayClient: {
        async fetchUpstreamOperation(op) {
          if (op === "resolve") {
            return {
              status: 200,
              verifiedScope: SCOPE_INDUSTRY_6,
              body: {
                ok: true,
                serverTime: new Date().toISOString(),
                flows: [{
                  flow_id: "web-page-collector",
                  decision: "allow",
                  unchanged: false,
                  release: signed.envelope,
                  offline_policy: "cache_ttl",
                  ttl_sec: 600,
                }],
              },
            };
          }
          liveScope = null;
          return { status: 503, body: { ok: false, code: "relay_disconnected" } };
        },
      },
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => liveScope,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(disconnectedOffline.status, "failed");
  assert.equal(disconnectedOffline.errorCode, "identity_unavailable");
  assert.equal(executorCalls, 1, "disconnected relay must not serve stale relayScope offline cache");

  // If edition shifts during async offline storage reads inside degradeOffline, admission is blocked before execution.
  let asyncSwitchScope = SCOPE_INDUSTRY_6;
  let storageGetCalls = 0;
  const racingStorage = {
    async get(key) {
      const val = await offlineStorage.get(key);
      if (key === FLOW_RELEASE_STORAGE_KEYS.cache && ++storageGetCalls === 1) {
        // Edition switches AFTER degradeOffline entered and read cache, BEFORE admission!
        asyncSwitchScope = SCOPE_INDUSTRY_88;
      }
      return val;
    },
    async set(key, value) { return offlineStorage.set(key, value); },
    async remove(key) { return offlineStorage.remove(key); },
  };
  const racingPoller = createFlowTaskPoller({
    storage: racingStorage,
    fetchImpl: async () => assert.fail("must not direct-fetch"),
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    executors: {
      "web-page-collector": async () => {
        executorCalls += 1;
        return { ok: true };
      },
    },
  });
  const asyncOfflineBlocked = await racingPoller.executeDispatchedTask(
    { taskId: "t-async-offline-race", flowId: "web-page-collector", leaseToken: "lease-race", capabilityKind: "flow", params: {} },
    {
      relayClient: {
        async fetchUpstreamOperation() {
          return { status: 503, body: { ok: false, code: "leader_unavailable" } };
        },
      },
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => asyncSwitchScope,
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(asyncOfflineBlocked.status, "failed");
  assert.equal(asyncOfflineBlocked.errorCode, "identity_changed");
  assert.equal(executorCalls, 1, "edition change during async offline read must block admission");

  // Online admission also re-checks live generation-bound identity AFTER async commit/cap write before starting executor,
  // so disconnect + same-tuple reconnect still prevents an old connection's task from starting.
  let currentSocketGen = 1;
  const dispatchSocketGen = 1;
  const disconnectStorage = {
    async get(key) { return offlineStorage.get(key); },
    async set(key, value) {
      await offlineStorage.set(key, value);
      if (String(key).includes("cap")) {
        // Simulate WS disconnect + immediate reconnect on the SAME four-tuple (socketGeneration incremented).
        currentSocketGen = 2;
      }
    },
    async remove(key) { return offlineStorage.remove(key); },
  };
  const disconnectPoller = createFlowTaskPoller({
    storage: disconnectStorage,
    fetchImpl: async () => assert.fail("must not direct-fetch"),
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    executors: {
      "web-page-collector": async () => {
        executorCalls += 1;
        return { ok: true };
      },
    },
  });
  const onlineDisconnected = await disconnectPoller.executeDispatchedTask(
    { taskId: "t-online-disconnect-race", flowId: "web-page-collector", leaseToken: "lease-online-disc", capabilityKind: "flow", params: {} },
    {
      relayClient: {
        async fetchUpstreamOperation(op) {
          if (op === "resolve") {
            return {
              status: 200,
              verifiedScope: SCOPE_INDUSTRY_6,
              body: {
                ok: true,
                serverTime: new Date().toISOString(),
                flows: [{
                  flow_id: "web-page-collector",
                  decision: "allow",
                  unchanged: false,
                  release: signed.envelope,
                  params_cap: { maxChars: 120 },
                  offline_policy: "cache_ttl",
                  ttl_sec: 600,
                }],
              },
            };
          }
          return {
            status: 200,
            verifiedScope: SCOPE_INDUSTRY_6,
            body: { ok: true, serverTime: new Date().toISOString(), payload: signed.payload, release: signed.envelope },
          };
        },
      },
      relayScope: SCOPE_INDUSTRY_6,
      getRelayScope: () => (currentSocketGen === dispatchSocketGen ? SCOPE_INDUSTRY_6 : null),
      relayBaseUrl: GATEWAY,
      reportViaRelay: true,
    },
  );
  assert.equal(onlineDisconnected.status, "failed");
  assert.equal(onlineDisconnected.errorCode, "identity_unavailable");
  assert.equal(executorCalls, 1, "disconnect + same-tuple reconnect during async commit must block old task executor");

  // exactEdition: true prevents forwarding a stale-edition lease report under a different active edition.
  let reportForwarded = 0;
  const exactMismatch = await executeLeaderProxyFetch(
    {
      requestId: "exact-edition-report",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/tasks/task-1/report",
      scope: SCOPE_INDUSTRY_6,
      exactEdition: true,
      body: { leaseToken: "old-06-lease", status: "succeeded" },
    },
    {
      allowedBaseUrl: GATEWAY,
      getIdentity: async () => SCOPE_INDUSTRY_88,
      fetchImpl: async () => {
        reportForwarded += 1;
        return jsonResponse({ ok: true });
      },
    },
  );
  assert.equal(exactMismatch.ok, false);
  assert.equal(exactMismatch.status, 403);
  assert.equal(exactMismatch.code, "proxy_scope_mismatch");
  assert.equal(reportForwarded, 0);

  // Leader proxy also rejects mid-POST edition switches on the same request.
  let checks = 0;
  const midSwitch = await executeLeaderProxyFetch(
    {
      requestId: "mid-edition-switch",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/resolve",
      scope: SCOPE_INDUSTRY_6,
      body: {},
    },
    {
      allowedBaseUrl: GATEWAY,
      getIdentity: async () => (++checks === 1 ? SCOPE_INDUSTRY_6 : SCOPE_INDUSTRY_88),
      fetchImpl: async () => jsonResponse({ ok: true }),
    },
  );
  assert.equal(midSwitch.ok, false);
  assert.equal(midSwitch.status, 403);
  assert.equal(midSwitch.code, "proxy_scope_mismatch");
  assert.equal(midSwitch.verifiedScope, null);
});

test("real RelayClient isolates forceReconnect and post-cleanup disconnect across same-tuple reconnects", { timeout: 10_000 }, async () => {
  const baseStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const relayId = "plr_host_22222222-2222-4222-8222-222222222222";
  const browserToken = "secret-browser-token-gen-isolation";
  const deviceId = "pl-chrome-gen-iso-001";
  let authSeq = 5;

  await baseStorage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId,
    deviceName: "Gen Iso Chrome",
    accountSlot: "slot-gen-iso",
  });
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken,
    authSeq,
  }, baseStorage);

  let leaseWriteHook = null;
  let leaseRemoveHook = null;
  const storage = {
    async get(key) {
      return baseStorage.get(key);
    },
    async set(key, value) {
      if (key === RELAY_LEASES_STORAGE_KEY && typeof leaseWriteHook === "function") {
        const hook = leaseWriteHook;
        leaseWriteHook = null;
        await hook(value);
      }
      return baseStorage.set(key, value);
    },
    async remove(key) {
      if (key === RELAY_LEASES_STORAGE_KEY && typeof leaseRemoveHook === "function") {
        const hook = leaseRemoveHook;
        leaseRemoveHook = null;
        await hook();
      }
      return baseStorage.remove(key);
    },
  };

  let bridgeCalls = 0;
  let onTaskDispatchCalls = 0;
  const client = createRelayClient({
    storage,
    sessionStorage,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0 Safari/537.36", platform: "MacIntel" },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (target === `${GATEWAY}/api/identity`) {
        return jsonResponse(SCOPE_INDUSTRY_6);
      }
      return new Response("not found", { status: 404 });
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
    bridgeExecutor: {
      async execute() {
        bridgeCalls += 1;
        return { ok: true, result: { leaked: true } };
      },
    },
    onTaskDispatch: async () => {
      onTaskDispatchCalls += 1;
      return { status: "succeeded", result: { done: true } };
    },
  });

  async function authenticateSocket(ws) {
    ws.serverOpen();
    const nonce = `nonce-${sockets.length}`;
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const authResp = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    authSeq += 1;
    const serverHmac = await signWelcomeHmac(browserToken, nonce, authResp.clientNonce, relayId, deviceId);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      relayId,
      machineId: "plm-11111111-1111-4111-8111-111111111111",
      deviceId,
      authSeq,
      serverHmac,
    });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_ACK));
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "relay_token",
      relayMode: "relay_token",
      isAuthLeader: true,
      paired: false,
      browserCount: 1,
      scope: SCOPE_INDUSTRY_6,
      baseUrl: GATEWAY,
    });
    await flushMicrotasks();
  }

  // 1) Force reconnect while an old Bridge task is awaiting persistActiveLeases(), then reconnect on the SAME 4-tuple.
  assert.equal((await client.connect()).ok, true);
  const ws1 = sockets[0];
  await authenticateSocket(ws1);

  let releasePreExecLeaseWrite;
  const preExecLeasePaused = new Promise((resolve) => {
    leaseWriteHook = async () => {
      resolve();
      await new Promise((r) => { releasePreExecLeaseWrite = r; });
    };
  });

  ws1.serverSend({
    type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
    task: {
      taskId: "t-force-reconnect-bridge",
      flowId: "read_dom",
      leaseToken: "lease-force-reconnect",
      capabilityKind: "bridge",
      params: {},
    },
  });
  await preExecLeasePaused;

  assert.equal((await client.connect({ forceReconnect: true })).ok, true);
  const ws2 = sockets[1];
  await authenticateSocket(ws2);

  releasePreExecLeaseWrite();
  await flushMicrotasks(12);
  assert.equal(bridgeCalls, 0, "forceReconnect before execution must prevent old bridge task from starting on same-tuple reconnect");
  assert.equal(
    ws2.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.TASK_REPORT).length,
    0,
    "old bridge task must never report over the new socket",
  );

  // 2) Ordinary disconnect during finally persistActiveLeases() cleanup (after activeTasks.delete) + same-tuple reconnect.
  let releaseCleanupLeaseRemove;
  let cleanupPauseArmed = false;
  const cleanupLeasePaused = new Promise((resolve) => {
    leaseRemoveHook = async () => {
      cleanupPauseArmed = true;
      resolve();
      await new Promise((r) => { releaseCleanupLeaseRemove = r; });
    };
  });

  ws2.serverSend({
    type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
    task: {
      taskId: "t-disconnect-during-cleanup",
      flowId: "custom-flow",
      leaseToken: "lease-cleanup-race",
      capabilityKind: "custom",
      params: {},
    },
  });
  await cleanupLeasePaused;
  assert.equal(cleanupPauseArmed, true);
  assert.equal(onTaskDispatchCalls, 1);

  // Socket closes after task finished and was deleted from activeTasks, before finally persistActiveLeases resolves.
  ws2.close(1006, "network_drop");
  await flushMicrotasks();
  assert.equal((await client.connect()).ok, true);
  const ws3 = sockets[2];
  await authenticateSocket(ws3);

  releaseCleanupLeaseRemove();
  await flushMicrotasks(12);
  assert.equal(
    ws3.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.TASK_REPORT).length,
    0,
    "disconnect during post-execution cleanup must never send stale TASK_REPORT over new socket",
  );

  await client.disconnect();
});
