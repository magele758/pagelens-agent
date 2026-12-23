import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createMemoryStorage, withFlowReleaseDeviceLock } from "../lib/flow-release/cache.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { encodeBase64, hashPayload } from "../lib/flow-release/verify.js";
import {
  createSidepanelFlowRelease,
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
  FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY,
  rotateDeviceIdForDirect,
} from "../lib/flow-release/index.js";
import { FLOW_TASK_POLL_ALARM, FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
import {
  createFlowTaskPoller,
  listCapabilities,
  registerRemoteFlowExecutor,
} from "../lib/flow-release/task-poller.js";
import {
  BRIDGE_ACT_TOOLS,
  BRIDGE_READ_TOOLS,
  buildDeviceRevokedHmacPayload,
  hmacSha256Hex,
  RELAY_MESSAGE_TYPES,
} from "../lib/relay/protocol.js";
import {
  applyIdentityRebind,
  loadRelayConfig,
  PROFILE_MARKER_STORAGE_KEY,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_DEFAULT_DIRECT_MIGRATION_KEY,
  RELAY_LEASES_STORAGE_KEY,
  RELAY_STATUS_STORAGE_KEY,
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
import { bootstrapRelay } from "../../native/pagelens-host.mjs";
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
    ["POST", "/api/pagelens/flows/tasks/plt_12345/heartbeat"],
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
    ["POST", "/api/pagelens/flows/tasks/..%2fadmin/heartbeat"],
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

test("bridge-executor removes sensitive URL query tokens from nested results", () => {
  const result = clampBridgeResult({
    url: "https://www.xiaohongshu.com/explore/note-1?xsec_token=private-token&xsec_source=pc_search#comments",
    nested: [
      "See https://example.test/page?access_token=private-access&keep=1 and https://example.test/ok?keep=2",
      { encoded: "https://example.test/page?%78%73%65%63_token=encoded-secret&safe=value" },
    ],
  });

  assert.equal(
    result.url,
    "https://www.xiaohongshu.com/explore/note-1?xsec_source=pc_search#comments",
  );
  assert.equal(
    result.nested[0],
    "See https://example.test/page?keep=1 and https://example.test/ok?keep=2",
  );
  assert.equal(result.nested[1].encoded, "https://example.test/page?safe=value");
  assert.doesNotMatch(JSON.stringify(result), /private-token|private-access|encoded-secret|xsec_token/iu);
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

test("C1: whole-Relay revocation (RELAY_REVOKED and STATUS_UPDATE mode=revoked) stops reconnect, aborts in-flight task, clears credentials/alarm, preserves Ed25519 keys, and blocks keepalive alarm", { timeout: 15_000 }, async () => {
  const variants = [
    {
      name: "RELAY_REVOKED",
      frame: (relayId) => ({
        type: RELAY_MESSAGE_TYPES.RELAY_REVOKED,
        relayId,
        reason: "relay_revoked",
      }),
    },
    {
      name: "STATUS_UPDATE(mode=revoked)",
      frame: (relayId) => ({
        type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
        relayId,
        mode: "revoked",
        relayMode: "loopback",
        isAuthLeader: false,
        reason: "relay_unauthorized",
      }),
    },
  ];

  for (const variant of variants) {
    const baseStorage = createMemoryStorage();
    const revocationWrites = [];
    const storage = {
      ...baseStorage,
      async set(key, value) {
        await baseStorage.set(key, value);
        revocationWrites.push({ key, value });
      },
      async remove(key) {
        await baseStorage.remove(key);
        revocationWrites.push({ key, removed: true });
      },
    };
    const sessionStorage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const alarmClears = [];
    const sockets = [];
    const relayId = `plr_host_c1_${variant.name.toLowerCase().replace(/[^a-z0-9]/gu, "")}`;
    const browserToken = `tok-c1-${variant.name}`;
    const deviceId = "pl-c1-revoked-dev-01";
    const trustedPublicKeys = { "root-ed25519-1": "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
    const storedKeySet = { keys: { ...trustedPublicKeys }, version: 3 };

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
      deviceName: "C1 Browser",
      trustedPublicKeys,
    });
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.keys, storedKeySet);
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken,
      authSeq: 4,
    }, storage);

    let healthFetchCount = 0;
    let taskSignal = null;
    let taskStartedResolve;
    const taskStarted = new Promise((resolve) => { taskStartedResolve = resolve; });
    let releaseTask;
    let finishPollerNotification;
    const notificationPending = new Promise(resolve => { finishPollerNotification = resolve; });

    const client = createRelayClient({
      storage,
      sessionStorage,
      flowTasks: {
        async onRelayStateChanged(state) {
          if (state.mode !== "revoked") return;
          revocationWrites.push({ pollerNotified: true });
          await notificationPending;
        },
      },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: {
        async create() {},
        async clear(name) { alarmClears.push(name); },
      },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.endsWith("/v1/health")) {
          healthFetchCount += 1;
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === `${GATEWAY}/api/identity`) {
          return jsonResponse(SCOPE_A);
        }
        return jsonResponse({ ok: false }, 404);
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
      onTaskDispatch: async (_task, { signal }) => {
        taskSignal = signal;
        taskStartedResolve();
        await new Promise((resolve) => { releaseTask = resolve; });
        return { status: "succeeded", result: { late: true } };
      },
    });

    try {
      const conn = await client.connect();
      assert.equal(conn.ok, true, variant.name);
      const ws = sockets[0];
      ws.serverOpen();
      const nonce = `c1-nonce-${variant.name}`;
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const authResp = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId,
        authSeq: 5,
        relayId,
        serverHmac: await signWelcomeHmac(browserToken, nonce, authResp.clientNonce, relayId, deviceId),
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
        scope: SCOPE_A,
        baseUrl: GATEWAY,
      });
      await waitFor(() => client.isActiveAndConnected());

      // Start an in-flight task
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
        task: {
          taskId: `plt_c1_${variant.name}`,
          flowId: "custom-flow",
          leaseToken: "lease_c1_inflight",
          capabilityKind: "flow",
          params: {},
        },
      });
      await taskStarted;
      assert.equal(taskSignal.aborted, false, variant.name);

      // Deliver whole-Relay revocation
      alarmClears.length = 0;
      revocationWrites.length = 0;
      ws.serverSend(variant.frame(relayId));
      await waitFor(() => revocationWrites.some(entry => entry.pollerNotified));
      const sharedIndex = revocationWrites.findIndex(entry => entry.key === FLOW_RELEASE_STORAGE_KEYS.revokedState);
      const configIndex = revocationWrites.findIndex(entry => entry.key === FLOW_RELEASE_STORAGE_KEYS.config && !entry.value.deviceId);
      const removalIndex = revocationWrites.findIndex(entry => entry.key === FLOW_RELEASE_STORAGE_KEYS.deviceId && entry.removed);
      const relayIndex = revocationWrites.findIndex(entry => entry.key === RELAY_STATUS_STORAGE_KEY && entry.value.revoked);
      const notificationIndex = revocationWrites.findIndex(entry => entry.pollerNotified);
      assert.ok(sharedIndex >= 0 && sharedIndex < relayIndex, variant.name);
      assert.ok(configIndex >= 0 && configIndex < relayIndex, variant.name);
      assert.ok(removalIndex >= 0 && removalIndex < relayIndex, variant.name);
      assert.ok(relayIndex < notificationIndex, variant.name);
      const marker = await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      assert.deepEqual(marker, {
        revoked: true,
        revokedAt: marker.revokedAt,
        revokedDeviceId: deviceId,
        scope: "relay",
        reason: variant.frame(relayId).reason,
        gatewayBase: GATEWAY,
        generation: marker.generation,
      });
      assert.ok(Number.isFinite(marker.revokedAt) && marker.revokedAt > 0, variant.name);
      assert.ok(Number.isSafeInteger(marker.generation) && marker.generation > 0, variant.name);
      assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId), undefined, variant.name);
      assert.equal(Boolean((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId), false, variant.name);

      // A fresh poller must stop from disk even while the old worker's notification is pending.
      let resumedFetches = 0;
      const restartedPoller = createFlowTaskPoller({
        storage,
        sessionStorage: createMemoryStorage(),
        packagedDefaults: { enabled: false },
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        fetchImpl: async () => {
          resumedFetches += 1;
          return jsonResponse(SCOPE_A);
        },
      });
      try {
        assert.equal((await restartedPoller.onAlarm({ name: FLOW_TASK_POLL_ALARM })).state, "revoked", variant.name);
        assert.equal(resumedFetches, 0, variant.name);
      } finally {
        await restartedPoller.stop();
      }

      // 1. Reconnect stops & terminal revoked state
      assert.equal(timers.armed().length, 0, `${variant.name}: reconnectTimer must not be armed`);
      assert.equal(client.isActiveAndConnected(), false, variant.name);
      const status = await client.getStatus();
      assert.equal(status.state, "revoked", variant.name);
      assert.equal(status.mode, "revoked", variant.name);
      assert.equal(status.revoked, true, variant.name);
      assert.equal(status.revokedScope, "relay", variant.name);
      const reconn = await client.connect();
      assert.deepEqual(reconn, { ok: false, code: "device_revoked" }, variant.name);

      // 2. In-flight task aborted & zero late TASK_REPORT after resolving
      assert.equal(taskSignal.aborted, true, `${variant.name}: in-flight task must receive abort`);
      releaseTask?.();
      await flushMicrotasks(12);
      assert.equal(
        ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.TASK_REPORT).length,
        0,
        `${variant.name}: zero late TASK_REPORT frames allowed`,
      );

      // 3. Local relay credentials & keepalive alarm cleared
      const clearedCfg = await loadRelayConfig(storage);
      assert.deepEqual(clearedCfg, {
        enabled: false,
        port: 0,
        relayId: "",
        browserToken: "",
        authSeq: 0,
        preferredLeader: false,
      }, variant.name);
      assert.ok(alarmClears.includes(RELAY_KEEPALIVE_ALARM), `${variant.name}: keepalive alarm must be cleared`);

      // 4. Ed25519 public keys preserved untouched
      const flowCfg = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
      assert.deepEqual(flowCfg.trustedPublicKeys, trustedPublicKeys, `${variant.name}: trustedPublicKeys preserved`);
      assert.deepEqual(await storage.get(FLOW_RELEASE_STORAGE_KEYS.keys), storedKeySet, `${variant.name}: keys preserved`);

      // 5. Keepalive alarm skips with reason="revoked" and zero reconnect attempts
      const fetchesBeforeAlarm = healthFetchCount;
      const socketsBeforeAlarm = sockets.length;
      const alarmRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      assert.deepEqual(alarmRes, { skipped: true, reason: "revoked" }, variant.name);
      assert.equal(healthFetchCount, fetchesBeforeAlarm, `${variant.name}: zero port discovery fetches on alarm`);
      assert.equal(sockets.length, socketsBeforeAlarm, `${variant.name}: zero new WebSockets on alarm`);
    } finally {
      finishPollerNotification();
      releaseTask?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("C2: targeted DEVICE_REVOKED coordinates with FlowTaskPoller, rejects forged pre-handshake frames, and accepts valid offline HMAC revocation", { timeout: 15_000 }, async () => {
  // Part A: Authenticated DEVICE_REVOKED with real createFlowTaskPoller wired via attachRelayClient
  {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const relayAlarmClears = [];
    const pollerAlarmClears = [];
    const relayId = "plr_host_c2_authenticated";
    const browserToken = "tok-c2-auth-device";
    const ownDeviceId = "pl-c2-own-device-001";
    const ws = createMockWebSocket();
    let directPollFetches = 0;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: ownDeviceId,
      deviceName: "C2 Poller Browser",
      taskPollingEnabled: true,
      trustedPublicKeys: { "k1": "pub1" },
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, ownDeviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken,
      authSeq: 2,
    }, storage);

    const browserFetch = async (url) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (target === `${GATEWAY}/api/identity`) {
        return jsonResponse(SCOPE_A);
      }
      if (target === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
        directPollFetches += 1;
        return jsonResponse({ nextPollAfterMs: 60_000 });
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
        async create() {},
        async clear(name) { pollerAlarmClears.push(name); },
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
      alarms: {
        async create() {},
        async clear(name) { relayAlarmClears.push(name); },
      },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
    });
    poller.attachRelayClient(client);

    try {
      await client.connect();
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c2-auth-nonce" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const authResp = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId: ownDeviceId,
        authSeq: 3,
        relayId,
        serverHmac: await signWelcomeHmac(browserToken, "c2-auth-nonce", authResp.clientNonce, relayId, ownDeviceId),
      });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_ACK));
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
      await waitFor(async () => client.isAggregating() && (await poller.getStatus()).state === "relay_connected");

      // 1. Authenticated DEVICE_REVOKED for a DIFFERENT deviceId must be ignored
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED,
        deviceId: "pl-c2-other-sibling-99",
        relayId,
        reason: "device_revoked",
      });
      await flushMicrotasks(12);
      assert.equal(client.isActiveAndConnected(), true);
      assert.equal(client.isAggregating(), true);
      assert.equal((await client.getStatus()).state, "connected");
      assert.equal((await loadRelayConfig(storage)).browserToken, browserToken);
      assert.equal((await poller.getStatus()).state, "relay_connected");
      assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);

      // 2. Authenticated DEVICE_REVOKED for own deviceId revokes client + poller & forbids direct-poll resurrection
      relayAlarmClears.length = 0;
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED,
        deviceId: ownDeviceId,
        relayId,
        reason: "device_revoked",
      });
      await waitFor(async () => (await client.getStatus()).state === "revoked");
      await waitFor(async () => (await poller.getStatus()).state === "revoked");

      assert.equal(client.isActiveAndConnected(), false);
      const clearedRelay = await loadRelayConfig(storage);
      assert.equal(clearedRelay.enabled, false);
      assert.equal(clearedRelay.browserToken, "");
      assert.equal(clearedRelay.authSeq, 0);
      assert.ok(relayAlarmClears.includes(RELAY_KEEPALIVE_ALARM));

      const pollerStatus = await poller.getStatus();
      assert.equal(pollerStatus.state, "revoked");
      assert.equal(pollerStatus.deviceId, "");
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), undefined);
      const persistedRevoked = await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      assert.equal(persistedRevoked?.revoked, true);
      assert.equal(persistedRevoked?.revokedDeviceId, ownDeviceId);
      assert.ok(pollerAlarmClears.includes(FLOW_TASK_POLL_ALARM));

      // Direct polling resurrection is strictly forbidden
      const pollAttempt = await poller.poll();
      const alarmAttempt = await poller.onAlarm({ name: FLOW_TASK_POLL_ALARM });
      const kickAttempt = await poller.kick();
      assert.equal(pollAttempt.state, "revoked");
      assert.equal(alarmAttempt.state, "revoked");
      assert.equal(kickAttempt.state, "revoked");
      assert.equal(directPollFetches, 0, "revoked poller must make ZERO direct poll fetches");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
      await poller.stop().catch(() => {});
    }
  }

  // Part B: Pre-handshake forged DEVICE_REVOKED (missing serverHmac, bad serverHmac, wrong relayId)
  {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const relayId = "plr_host_c2_pinned";
    const browserToken = "tok-c2-pinned-secret";
    const deviceId = "pl-c2-forged-target-01";

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
      trustedPublicKeys: { "k1": "pub1" },
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken,
      authSeq: 7,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        if (String(url) === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        return jsonResponse({ ok: false }, 404);
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const forgedCases = [
        {
          label: "missing serverHmac",
          build: () => ({
            type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED,
            deviceId,
            relayId,
            reason: "device_revoked",
          }),
        },
        {
          label: "bad serverHmac",
          build: () => ({
            type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED,
            deviceId,
            relayId,
            reason: "device_revoked",
            serverHmac: "f".repeat(64),
          }),
        },
        {
          label: "wrong relayId",
          build: async (nonce, clientNonce) => {
            const rogueRelayId = "plr_host_rogue_forged";
            return {
              type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED,
              deviceId,
              relayId: rogueRelayId,
              reason: "device_revoked",
              serverHmac: await hmacSha256Hex(
                browserToken,
                buildDeviceRevokedHmacPayload(nonce, clientNonce, rogueRelayId, deviceId),
              ),
            };
          },
        },
      ];

      for (let i = 0; i < forgedCases.length; i += 1) {
        const c = forgedCases[i];
        await client.connect({ forceReconnect: i > 0 });
        const ws = sockets[i];
        ws.serverOpen();
        const nonce = `c2-forged-nonce-${i}`;
        ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce });
        await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
        const authResp = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);

        ws.serverSend(await c.build(nonce, authResp.clientNonce));
        await waitFor(() => ws.closedWith != null);
        await flushMicrotasks(8);

        assert.deepEqual(ws.closedWith, { code: 1008, reason: "server_auth_failed" }, c.label);
        const status = await client.getStatus();
        assert.equal(status.lastError, "server_auth_failed", c.label);
        assert.notEqual(status.state, "revoked", c.label);
        const cfg = await loadRelayConfig(storage);
        assert.equal(cfg.browserToken, browserToken, `${c.label}: browserToken must NOT be wiped`);
        assert.equal(cfg.authSeq, 7, `${c.label}: authSeq must NOT be wiped`);
        assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined, c.label);
      }
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Part C: Pre-handshake valid offline DEVICE_REVOKED followed immediately by ws.serverClose(1000, "device_revoked")
  {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const relayAlarmClears = [];
    const relayId = "plr_host_c2_offline";
    const browserToken = "tok-c2-offline-valid";
    const deviceId = "pl-c2-offline-dev-01";
    const ws = createMockWebSocket();
    let directPollFetches = 0;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
      deviceName: "C2 Offline Browser",
      taskPollingEnabled: true,
      trustedPublicKeys: { "k1": "pub1" },
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken,
      authSeq: 4,
    }, storage);

    const browserFetch = async (url) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (target === `${GATEWAY}/api/pagelens/flows/tasks/poll`) {
        directPollFetches += 1;
        return jsonResponse({ nextPollAfterMs: 60_000 });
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
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }), getURL: () => "" },
    });

    const client = createRelayClient({
      storage,
      sessionStorage,
      flowTasks: poller,
      fetchImpl: browserFetch,
      createWebSocket: () => ws,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: {
        async create() {},
        async clear(name) { relayAlarmClears.push(name); },
      },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
    });
    poller.attachRelayClient(client);

    try {
      await client.connect();
      ws.serverOpen();
      const serverNonce = "c2-offline-srv-nonce";
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: serverNonce });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const authResp = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);

      const serverHmac = await hmacSha256Hex(
        browserToken,
        buildDeviceRevokedHmacPayload(serverNonce, authResp.clientNonce, relayId, deviceId),
      );
      relayAlarmClears.length = 0;
      // Deliver valid pre-handshake DEVICE_REVOKED and immediately follow with close(1000, "device_revoked")
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED,
        deviceId,
        relayId,
        reason: "device_revoked",
        serverHmac,
      });
      ws.serverClose(1000, "device_revoked");

      await waitFor(async () => (await client.getStatus()).state === "revoked");
      await waitFor(async () => (await poller.getStatus()).state === "revoked");

      assert.equal(client.isActiveAndConnected(), false);
      const cfg = await loadRelayConfig(storage);
      assert.equal(cfg.enabled, false);
      assert.equal(cfg.browserToken, "");
      assert.equal(cfg.authSeq, 0);
      assert.ok(relayAlarmClears.includes(RELAY_KEEPALIVE_ALARM));

      const pollerStatus = await poller.getStatus();
      assert.equal(pollerStatus.state, "revoked");
      assert.equal(pollerStatus.deviceId, "");
      const persisted = await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      assert.equal(persisted?.revoked, true);
      assert.equal(persisted?.revokedDeviceId, deviceId);

      assert.equal((await poller.poll()).state, "revoked");
      assert.equal((await poller.onAlarm({ name: FLOW_TASK_POLL_ALARM })).state, "revoked");
      assert.equal((await poller.kick()).state, "revoked");
      assert.equal(directPollFetches, 0, "valid offline revocation must block direct polling");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
      await poller.stop().catch(() => {});
    }
  }
});

test("C3: active pl.relay.unregister (online/offline/degraded), clearKeepaliveAlarm paths, and configuredLocalBaseUrl guard", { timeout: 15_000 }, async () => {
  // Part A: Online unregister via handleMessage("pl.relay.unregister")
  {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const alarmClears = [];
    const ws = createMockWebSocket();
    const relayId = "plr_host_c3_online";
    const browserToken = "tok-c3-online";
    const deviceId = "pl-c3-online-dev-01";
    let taskSignal = null;
    let taskStartedResolve;
    const taskStarted = new Promise((resolve) => { taskStartedResolve = resolve; });
    let releaseTask;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
      trustedPublicKeys: { "k1": "pub1" },
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken, authSeq: 2 }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: {
        async create() {},
        async clear(name) { alarmClears.push(name); },
      },
      fetchImpl: async (url) => {
        if (String(url) === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (String(url) === `${GATEWAY}/api/identity`) {
          return jsonResponse(SCOPE_A);
        }
        return jsonResponse({ ok: false }, 404);
      },
      createWebSocket: () => ws,
      onTaskDispatch: async (_task, { signal }) => {
        taskSignal = signal;
        taskStartedResolve();
        await new Promise((resolve) => { releaseTask = resolve; });
        return { status: "succeeded", result: { late: true } };
      },
    });

    try {
      await client.connect();
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c3-on-nonce" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId,
        authSeq: 3,
        relayId,
        serverHmac: await signWelcomeHmac(browserToken, "c3-on-nonce", auth.clientNonce, relayId, deviceId),
      });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_ACK));
      await waitFor(() => client.isActiveAndConnected());

      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.TASK_DISPATCH,
        task: {
          taskId: "plt_c3_online_task",
          flowId: "custom-flow",
          leaseToken: "lease_c3",
          capabilityKind: "flow",
          params: {},
        },
      });
      await taskStarted;

      alarmClears.length = 0;
      const unregPromise = client.handleMessage({ type: "pl.relay.unregister", clearVaultIfLast: true });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.UNREGISTER_DEVICE));
      const unregFrame = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.UNREGISTER_DEVICE);
      assert.ok(unregFrame.requestId);
      assert.equal(unregFrame.clearVaultIfLast, true);
      assert.equal(taskSignal.aborted, true, "active in-flight task must abort on unregister");

      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE,
        requestId: unregFrame.requestId,
        status: 200,
        ok: true,
        unregistered: true,
        vaultCleared: true,
        remainingSiblings: 0,
      });

      const res = await unregPromise;
      releaseTask?.();
      await flushMicrotasks(12);

      assert.equal(res.ok, true);
      assert.equal(res.connected, false);
      assert.equal(res.enabled, false);
      assert.equal(res.daemonUnregistered, true);
      assert.equal(res.daemonPending, false);
      assert.equal(res.daemonRunning, true);
      assert.equal(client.isActiveAndConnected(), false);
      assert.equal(ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.TASK_REPORT).length, 0);
      assert.ok(alarmClears.includes(RELAY_KEEPALIVE_ALARM));
      const cfg = await loadRelayConfig(storage);
      assert.equal(cfg.enabled, false);
      assert.equal(cfg.browserToken, "");
      assert.equal(cfg.port, 0);
      assert.equal(cfg.relayId, "");
      assert.equal(cfg.authSeq, 0);
    } finally {
      releaseTask?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Part B: Offline unregister through Native Host can succeed, queue, or fail.
  const nativeOutcomes = [
    {
      name: "removed",
      reply: { ok: true, daemonRunning: true, unregistered: true, vaultCleared: true },
      expected: { daemonUnregistered: true, daemonPending: false, daemonRunning: true },
    },
    {
      name: "queued",
      reply: { ok: true, daemonRunning: false, unregistered: false, pendingQueued: true },
      expected: { daemonUnregistered: false, daemonPending: true, daemonRunning: false },
    },
    {
      name: "failed",
      reply: null,
      expected: { daemonUnregistered: false, daemonPending: false, daemonRunning: null },
    },
  ];
  for (const { name, reply, expected } of nativeOutcomes) {
    const storage = createMemoryStorage();
    const alarmClears = [];
    const nativeCalls = [];
    const deviceId = `pl-c3-offline-${name}-01`;
    const browserToken = `tok-c3-offline-${name}`;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId: "plr_host_c3_offline",
      browserToken,
      authSeq: 3,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      alarms: {
        async create() {},
        async clear(name) { alarmClears.push(name); },
      },
      nativeSend: async (msg) => {
        nativeCalls.push(msg);
        if (!reply) throw new Error("native_host_crashed");
        return reply;
      },
    });

    const res = await client.unregisterAndDisconnect({ clearVaultIfLast: true });
    assert.equal(res.ok, true, name);
    for (const [key, value] of Object.entries(expected)) assert.equal(res[key], value, name);
    assert.equal(nativeCalls.length, 1, name);
    assert.deepEqual(nativeCalls[0], {
      op: "relay.unregister",
      deviceId,
      proof: createHmac("sha256", browserToken).update(`unregister:${deviceId}`).digest("hex"),
      clearVaultIfLast: true,
    }, name);
    assert.ok(alarmClears.includes(RELAY_KEEPALIVE_ALARM), name);
    const cfg = await loadRelayConfig(storage);
    assert.equal(cfg.enabled, false, name);
    assert.equal(cfg.browserToken, "", name);
    assert.equal(cfg.port, 0, name);
    assert.equal(cfg.authSeq, 0, name);
  }

  // Part C: clearKeepaliveAlarm across disconnect(), pair_required, failServerAuth(), and onAlarm(disabled/stopped)
  {
    const timers = createFakeTimerHarness();
    const relayId = "plr_host_c3_alarms";

    // C.1 disconnect() + onAlarm when stopped
    const storage1 = createMemoryStorage();
    const clears1 = [];
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: "tok-a1", authSeq: 1 }, storage1);
    const client1 = createRelayClient({
      storage: storage1,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear(name) { clears1.push(name); } },
      fetchImpl: async () => jsonResponse({ ok: true, protocolVersion: 1, relayId }),
      createWebSocket: () => createMockWebSocket(),
    });
    await client1.connect();
    clears1.length = 0;
    await client1.disconnect({ keepEnabled: true });
    assert.ok(clears1.includes(RELAY_KEEPALIVE_ALARM), "disconnect() must clear keepalive alarm");

    clears1.length = 0;
    const stoppedAlarm = await client1.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
    assert.deepEqual(stoppedAlarm, { skipped: true, reason: "stopped" });
    assert.ok(clears1.includes(RELAY_KEEPALIVE_ALARM), "onAlarm(stopped) must clear keepalive alarm");

    // C.2 onAlarm when disabled
    const storage2 = createMemoryStorage();
    const clears2 = [];
    await saveRelayConfig({ enabled: false }, storage2);
    const client2 = createRelayClient({
      storage: storage2,
      sessionStorage: createMemoryStorage(),
      alarms: { async create() {}, async clear(name) { clears2.push(name); } },
    });
    const disabledAlarm = await client2.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
    assert.deepEqual(disabledAlarm, { skipped: true, reason: "disabled" });
    assert.ok(clears2.includes(RELAY_KEEPALIVE_ALARM), "onAlarm(disabled) must clear keepalive alarm");

    // C.3 pair_required
    const storage3 = createMemoryStorage();
    const clears3 = [];
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage3);
    const client3 = createRelayClient({
      storage: storage3,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      alarms: { async create() {}, async clear(name) { clears3.push(name); } },
      nativeSend: async () => ({ ok: false }),
      fetchImpl: async () => jsonResponse({ ok: true, protocolVersion: 1, relayId }),
    });
    const pairReq = await client3.connect();
    assert.deepEqual(pairReq, { ok: false, code: "pair_required" });
    assert.ok(clears3.includes(RELAY_KEEPALIVE_ALARM), "pair_required must clear keepalive alarm");
    await client3.disconnect({ keepEnabled: false });

    // C.4 failServerAuth()
    const storage4 = createMemoryStorage();
    const clears4 = [];
    const ws4 = createMockWebSocket();
    await storage4.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-c3-bad-auth-01");
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: "tok-a4", authSeq: 1 }, storage4);
    const client4 = createRelayClient({
      storage: storage4,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear(name) { clears4.push(name); } },
      fetchImpl: async () => jsonResponse({ ok: true, protocolVersion: 1, relayId }),
      createWebSocket: () => ws4,
    });
    await client4.connect();
    ws4.serverOpen();
    ws4.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c3-fail-nonce" });
    await waitFor(() => ws4.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    clears4.length = 0;
    ws4.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-c3-bad-auth-01",
      authSeq: 2,
      relayId,
      serverHmac: "0".repeat(64),
    });
    await waitFor(() => ws4.closedWith != null);
    await flushMicrotasks(8);
    assert.deepEqual(ws4.closedWith, { code: 1008, reason: "server_auth_failed" });
    assert.ok(clears4.includes(RELAY_KEEPALIVE_ALARM), "failServerAuth() must clear keepalive alarm");
    await client4.disconnect({ keepEnabled: false });
  }

  // Part D: configuredLocalBaseUrl guard when flowConfig has enabled=false while baseUrl is still stored
  {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const ws = createMockWebSocket();
    const relayId = "plr_host_c3_base_guard";
    const browserToken = "tok-c3-base-guard";
    const deviceId = "pl-c3-base-guard-01";
    let identityFetches = 0;
    let upstreamFetches = 0;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
      trustedPublicKeys: { "k1": "pub1" },
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken, authSeq: 1 }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === `${GATEWAY}/api/identity`) {
          identityFetches += 1;
          return jsonResponse(SCOPE_A);
        }
        upstreamFetches += 1;
        return jsonResponse({ ok: true });
      },
      createWebSocket: () => ws,
    });

    try {
      await client.connect();
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c3-bg-nonce" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId,
        authSeq: 2,
        relayId,
        serverHmac: await signWelcomeHmac(browserToken, "c3-bg-nonce", auth.clientNonce, relayId, deviceId),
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
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT));
      assert.equal((await client.getStatus()).isAuthLeader, true);

      // Disconnect gateway locally: enabled=false while baseUrl=GATEWAY remains persisted
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
        enabled: false,
        baseUrl: GATEWAY,
        deviceId,
        trustedPublicKeys: { "k1": "pub1" },
      });
      identityFetches = 0;
      upstreamFetches = 0;

      // 1. reportAuthAndDevice() reports loggedIn=false without calling /api/identity
      const reported = await client.reportAuthAndDevice();
      assert.equal(identityFetches, 0, "disabled gateway config must not call /api/identity");
      assert.equal(reported.loggedIn, false);
      const lastAuthReport = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).at(-1);
      assert.equal(lastAuthReport.loggedIn, false);

      // 2. UPSTREAM_FETCH replies with base_url_not_allowed and does not proxy
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
        requestId: "c3-blocked-fetch",
        baseUrl: GATEWAY,
        method: "POST",
        path: "/api/pagelens/flows/tasks/poll",
        scope: SCOPE_A,
        body: {},
      });
      // 3. AUTH_MINT_RELAY_TOKEN replies with base_url_not_allowed and does not proxy
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.AUTH_MINT_RELAY_TOKEN,
        requestId: "c3-blocked-mint",
        baseUrl: GATEWAY,
        method: "POST",
        path: "/api/pagelens/relays/issue",
        scope: SCOPE_A,
        body: {},
      });

      await waitFor(() =>
        ws.sent.some((m) => m.requestId === "c3-blocked-fetch")
        && ws.sent.some((m) => m.requestId === "c3-blocked-mint"));

      const fetchReply = ws.sent.find((m) => m.requestId === "c3-blocked-fetch");
      const mintReply = ws.sent.find((m) => m.requestId === "c3-blocked-mint");
      assert.equal(fetchReply.status, 403);
      assert.equal(fetchReply.body?.code, "base_url_not_allowed");
      assert.equal(mintReply.ok, false);
      assert.equal(mintReply.error, "base_url_not_allowed");
      assert.equal(identityFetches, 0);
      assert.equal(upstreamFetches, 0);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("C4: leader-proxy passes through 410/401/403 and sanitized JSON across all 7 endpoints with zero retries and selective AUTH_REPORT refresh", { timeout: 15_000 }, async () => {
  const endpoints = [
    { method: "POST", path: "/api/pagelens/flows/tasks/poll", body: { deviceId: "pl-c4-dev" } },
    { method: "POST", path: "/api/pagelens/flows/tasks/plt_c4_1/report", body: { status: "succeeded" } },
    { method: "POST", path: "/api/pagelens/flows/resolve", body: { flowIds: ["web-page-collector"] } },
    { method: "POST", path: "/api/pagelens/flows/keys", body: {} },
    { method: "POST", path: "/api/pagelens/flows/catalog", body: {} },
    { method: "GET", path: "/api/identity", body: undefined },
    { method: "POST", path: "/api/pagelens/relays/issue", body: { relayId: "plr_host_c4", machineId: "plm-c4" } },
  ];

  const errorCases = [
    {
      status: 410,
      code: "DEVICE_REVOKED",
      payload: {
        ok: false,
        code: "device_revoked",
        error: "device_revoked",
        deviceId: "pl-c4-dev",
        cookie: "secret",
        setCookie: "s=1",
      },
    },
    {
      status: 401,
      code: "auth_required",
      payload: {
        ok: false,
        code: "auth_required",
        cookie: "secret",
      },
    },
    {
      status: 403,
      code: "business_forbidden",
      payload: {
        ok: false,
        code: "business_forbidden",
        cookie: "secret",
      },
    },
  ];

  // 1. Matrix across all 7 paths via executeLeaderProxyFetch (+ executeLeaderMintRelayToken for /relays/issue)
  for (const ep of endpoints) {
    for (const errCase of errorCases) {
      let targetCalls = 0;
      const fetchImpl = async (url) => {
        const target = String(url);
        if (target === `${GATEWAY}${ep.path}`) {
          targetCalls += 1;
          return jsonResponse(errCase.payload, errCase.status);
        }
        if (target === `${GATEWAY}/api/identity`) {
          return jsonResponse(SCOPE_A);
        }
        return jsonResponse({ ok: false }, 404);
      };

      const label = `proxy ${ep.method} ${ep.path} -> ${errCase.status}`;
      const res = await executeLeaderProxyFetch({
        requestId: `c4-${errCase.status}`,
        baseUrl: GATEWAY,
        method: ep.method,
        path: ep.path,
        scope: ep.method === "POST" ? SCOPE_A : undefined,
        ...(ep.body !== undefined ? { body: ep.body } : {}),
      }, { fetchImpl, allowedBaseUrl: GATEWAY });

      const expectedCode = ep.method === "GET" && errCase.status === 410 ? errCase.payload.code : errCase.code;
      assert.equal(res.ok, false, label);
      assert.equal(res.status, errCase.status, `${label}: exact HTTP status must pass through`);
      assert.equal(res.code, expectedCode, `${label}: error code must match`);
      assert.equal(res.body?.code, expectedCode, `${label}: sanitized JSON body must keep code`);
      assert.equal(Object.hasOwn(res.body, "cookie"), false, `${label}: cookie stripped`);
      assert.equal(Object.hasOwn(res.body, "setCookie"), false, `${label}: setCookie stripped`);
      assert.equal(targetCalls, 1, `${label}: zero retries allowed`);

      if (ep.path === "/api/pagelens/relays/issue") {
        let mintCalls = 0;
        const mintFetch = async (url) => {
          const target = String(url);
          if (target === `${GATEWAY}/api/pagelens/relays/issue`) {
            mintCalls += 1;
            return jsonResponse(errCase.payload, errCase.status);
          }
          if (target === `${GATEWAY}/api/identity`) {
            return jsonResponse(SCOPE_A);
          }
          return jsonResponse({ ok: false }, 404);
        };
        const mintLabel = `mint ${ep.path} -> ${errCase.status}`;
        const mintRes = await executeLeaderMintRelayToken({
          requestId: `c4-mint-${errCase.status}`,
          baseUrl: GATEWAY,
          scope: SCOPE_A,
          relayId: "plr_host_c4",
          machineId: "plm-c4",
        }, { fetchImpl: mintFetch, allowedBaseUrl: GATEWAY });

        assert.equal(mintRes.ok, false, mintLabel);
        assert.equal(mintRes.status, errCase.status, `${mintLabel}: exact HTTP status must pass through`);
        assert.equal(mintRes.code, errCase.code, `${mintLabel}: error code must match`);
        assert.equal(mintRes.body?.code, errCase.code, `${mintLabel}: sanitized JSON body must keep code`);
        assert.equal(Object.hasOwn(mintRes.body, "cookie"), false, `${mintLabel}: cookie stripped`);
        assert.equal(Object.hasOwn(mintRes.body, "setCookie"), false, `${mintLabel}: setCookie stripped`);
        assert.equal(mintCalls, 1, `${mintLabel}: zero retries allowed`);
      }
    }
  }

  // 2. On 410 device_revoked, even if post-fetch /api/identity fails, executeLeaderProxyFetch preserves 410 device_revoked
  for (const ep of endpoints.filter((e) => e.method === "POST")) {
    let identityCount = 0;
    let targetCalls = 0;
    const res = await executeLeaderProxyFetch({
      requestId: "c4-410-post-id-fail",
      baseUrl: GATEWAY,
      method: ep.method,
      path: ep.path,
      scope: SCOPE_A,
      body: ep.body,
    }, {
      allowedBaseUrl: GATEWAY,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target === `${GATEWAY}/api/identity`) {
          identityCount += 1;
          if (identityCount === 1) return jsonResponse(SCOPE_A);
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        if (target === `${GATEWAY}${ep.path}`) {
          targetCalls += 1;
          return jsonResponse(errorCases[0].payload, 410);
        }
        return jsonResponse({ ok: false }, 404);
      },
    });
    assert.equal(res.ok, false, ep.path);
    assert.equal(res.status, 410, `${ep.path}: 410 must survive post-fetch /api/identity failure`);
    assert.equal(res.code, "DEVICE_REVOKED", ep.path);
    assert.equal(res.verifiedScope, null, ep.path);
    assert.equal(res.body?.code, "DEVICE_REVOKED", ep.path);
    assert.equal(Object.hasOwn(res.body, "cookie"), false, ep.path);
    assert.equal(Object.hasOwn(res.body, "setCookie"), false, ep.path);
    assert.equal(targetCalls, 1, ep.path);
  }

  // 3. RelayClient UPSTREAM_FETCH: 410 device_revoked & business 403 do NOT trigger AUTH_REPORT; 401 auth_required DOES
  const storage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const ws = createMockWebSocket();
  const relayId = "plr_host_c4_client";
  const browserToken = "tok-c4-client";
  const deviceId = "pl-c4-leader-01";
  let nextUpstreamResponse = { status: 410, payload: errorCases[0].payload };
  let currentScope = SCOPE_A;

  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId,
    trustedPublicKeys: { "k1": "pub1" },
  });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken, authSeq: 1 }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (target === `${GATEWAY}/api/identity`) {
        return currentScope ? jsonResponse(currentScope) : jsonResponse({ error: "unauthorized" }, 401);
      }
      if (Object.hasOwn(nextUpstreamResponse, "afterScope")) currentScope = nextUpstreamResponse.afterScope;
      return jsonResponse(nextUpstreamResponse.payload, nextUpstreamResponse.status);
    },
    createWebSocket: () => ws,
  });

  try {
    await client.connect();
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c4-cli-nonce" });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId,
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac(browserToken, "c4-cli-nonce", auth.clientNonce, relayId, deviceId),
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
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT));
    const reportsBaseline = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length;

    // 410 device_revoked -> passthrough, ZERO extra AUTH_REPORT, leader stays online
    nextUpstreamResponse = { status: 410, payload: errorCases[0].payload };
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "c4-ws-410",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/tasks/poll",
      scope: SCOPE_A,
      body: { deviceId: "pl-c4-dev" },
    });
    await waitFor(() => ws.sent.some((m) => m.requestId === "c4-ws-410"));
    await flushMicrotasks(10);
    const reply410 = ws.sent.find((m) => m.requestId === "c4-ws-410");
    assert.equal(reply410.status, 410);
    assert.equal(reply410.body?.code, "DEVICE_REVOKED");
    assert.equal(Object.hasOwn(reply410.body, "cookie"), false);
    assert.equal(Object.hasOwn(reply410.body, "setCookie"), false);
    assert.equal(
      ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length,
      reportsBaseline,
      "410 device_revoked must NOT trigger leader AUTH_REPORT / logout",
    );
    assert.equal((await client.getStatus()).isAuthLeader, true);

    // 403 business_forbidden -> passthrough, ZERO extra AUTH_REPORT
    nextUpstreamResponse = { status: 403, payload: errorCases[2].payload };
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "c4-ws-403",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/catalog",
      scope: SCOPE_A,
      body: {},
    });
    await waitFor(() => ws.sent.some((m) => m.requestId === "c4-ws-403"));
    await flushMicrotasks(10);
    const reply403 = ws.sent.find((m) => m.requestId === "c4-ws-403");
    assert.equal(reply403.status, 403);
    assert.equal(reply403.body?.code, "business_forbidden");
    assert.equal(Object.hasOwn(reply403.body, "cookie"), false);
    assert.equal(
      ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length,
      reportsBaseline,
      "business 403 must NOT trigger leader AUTH_REPORT",
    );

    // 401 auth_required -> passthrough AND triggers AUTH_REPORT refresh
    nextUpstreamResponse = { status: 401, payload: errorCases[1].payload };
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "c4-ws-401",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/resolve",
      scope: SCOPE_A,
      body: {},
    });
    await waitFor(() => ws.sent.some((m) => m.requestId === "c4-ws-401"));
    const reply401 = ws.sent.find((m) => m.requestId === "c4-ws-401");
    assert.equal(reply401.status, 401);
    assert.equal(reply401.body?.code, "auth_required");
    assert.equal(Object.hasOwn(reply401.body, "cookie"), false);
    await waitFor(() => ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length === reportsBaseline + 1);

    nextUpstreamResponse = { status: 403, payload: errorCases[2].payload, afterScope: SCOPE_B };
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      requestId: "c4-ws-403-switch",
      baseUrl: GATEWAY,
      method: "POST",
      path: "/api/pagelens/flows/catalog",
      scope: SCOPE_A,
      body: {},
    });
    const switchedReply = await waitFor(() => ws.sent.find(m => m.requestId === "c4-ws-403-switch"));
    assert.equal(switchedReply.status, 403);
    assert.equal(switchedReply.verifiedScope, null);
    assert.deepEqual(switchedReply.body, { ok: false, code: "business_forbidden" });
    assert.equal(Object.hasOwn(switchedReply, "refreshAuthReport"), false);
    await waitFor(() => ws.sent.some(m => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT && m.scope?.userId === SCOPE_B.userId));

    nextUpstreamResponse = { status: 403, payload: { ok: false, code: "relay_revoked" }, afterScope: null };
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.AUTH_MINT_RELAY_TOKEN,
      requestId: "c4-ws-mint-revoked",
      baseUrl: GATEWAY,
      scope: SCOPE_B,
      relayId,
      machineId: "plm-c4-client",
    });
    const mintReply = await waitFor(() => ws.sent.find(m => m.requestId === "c4-ws-mint-revoked"));
    assert.equal(mintReply.type, RELAY_MESSAGE_TYPES.AUTH_RELAY_TOKEN_GRANTED);
    assert.equal(mintReply.status, 403);
    assert.equal(mintReply.code, "relay_revoked");
    assert.deepEqual(mintReply.body, { ok: false, code: "relay_revoked" });
    assert.equal(Object.hasOwn(mintReply, "refreshAuthReport"), false);
    await waitFor(() => ws.sent.some(m => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT && m.loggedIn === false));
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("leader POST and mint preserve terminal errors across a failed after-identity probe", async () => {
  const pollPath = "/api/pagelens/flows/tasks/poll";
  const mintPath = "/api/pagelens/relays/issue";
  const deviceRevoked = { ok: false, code: "DEVICE_REVOKED", error: "device_revoked" };
  const relayRevoked = { ok: false, code: "relay_revoked", error: "relay_revoked" };
  const afterLogout = () => jsonResponse({ error: "unauthorized" }, 401);
  const afterAccountSwitch = () => jsonResponse(SCOPE_B);
  const afterIndustrySwitch = () => jsonResponse(SCOPE_INDUSTRY_88);
  const afterNetworkError = () => { throw new Error("identity network failure"); };
  const scenarios = [
    ...[afterLogout, afterAccountSwitch, afterIndustrySwitch, afterNetworkError].map(after => ({
      name: `empty poll 410 plus ${after.name}`,
      response: () => new Response(null, { status: 410 }),
      after,
      status: 410,
      body: deviceRevoked,
    })),
    {
      name: "HTML poll 410 plus account switch",
      response: () => new Response("<html>Gone</html>", { status: 410, headers: { "Content-Type": "text/html" } }),
      after: afterAccountSwitch,
      status: 410,
      body: deviceRevoked,
    },
    {
      name: "explicit DEVICE_REVOKED keeps its 409 status",
      response: () => jsonResponse({ ok: false, code: "DEVICE_REVOKED", cookie: "secret" }, 409),
      after: afterIndustrySwitch,
      status: 409,
      body: deviceRevoked,
    },
    {
      name: "a 2xx revocation exposes only the terminal error when identity changed",
      response: () => jsonResponse({ ok: false, code: "device_revoked", task: { taskId: "wrong-account-task" } }),
      after: afterAccountSwitch,
      status: 410,
      body: deviceRevoked,
    },
    {
      name: "original 401 plus account switch",
      response: () => jsonResponse({ ok: false, code: "upstream_auth_denied", data: { setCookie: "secret", hint: "retry" } }, 401),
      after: afterAccountSwitch,
      status: 401,
      body: { ok: false, code: "upstream_auth_denied", data: { hint: "retry" } },
    },
    {
      name: "original 403 plus logout",
      response: () => jsonResponse({ ok: false, code: "business_forbidden", authorization: "secret" }, 403),
      after: afterLogout,
      status: 403,
      body: { ok: false, code: "business_forbidden" },
    },
    {
      name: "empty mint 410 plus network failure",
      mint: true,
      response: () => new Response(null, { status: 410 }),
      after: afterNetworkError,
      status: 410,
      body: relayRevoked,
    },
    ...[[403, "relay_revoked"], [401, "relay_unauthorized"], [403, "device_revoked"]].map(([status, code]) => ({
      name: `mint ${status} ${code} plus logout`,
      mint: true,
      response: () => jsonResponse({ ok: false, code, data: { browserToken: "secret", cookie: "secret", hint: "revoked" } }, status),
      after: afterLogout,
      status,
      body: { ...(code === "device_revoked" ? deviceRevoked : { ok: false, code }), data: { hint: "revoked" } },
    })),
  ];

  for (const scenario of scenarios) {
    const calls = [];
    const targetPath = scenario.mint ? mintPath : pollPath;
    const request = { requestId: scenario.name, baseUrl: GATEWAY, scope: SCOPE_INDUSTRY_6 };
    const deps = {
      allowedBaseUrl: GATEWAY,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === "/api/identity") return calls.length === 1 ? jsonResponse(SCOPE_INDUSTRY_6) : scenario.after();
        assert.equal(path, targetPath);
        return scenario.response();
      },
    };
    const result = scenario.mint
      ? await executeLeaderMintRelayToken({ ...request, relayId: "plr_host_mint", machineId: "plm-mint" }, deps)
      : await executeLeaderProxyFetch({ ...request, method: "POST", path: pollPath, body: { deviceId: "pl-device-1" } }, deps);
    assert.equal(result.ok, false, scenario.name);
    assert.equal(result.status, scenario.status, scenario.name);
    assert.equal(result.code, scenario.body.code, scenario.name);
    assert.deepEqual(result.body, scenario.body, scenario.name);
    assert.equal(result.verifiedScope, null, scenario.name);
    assert.equal(result.refreshAuthReport, true, scenario.name);
    assert.deepEqual(calls, ["/api/identity", targetPath, "/api/identity"], scenario.name);
  }
});

const LEADER_TERMINAL_ROUTES = [
  {
    path: "/api/pagelens/flows/tasks/poll",
    execute(path, deps) {
      return executeLeaderProxyFetch({
        baseUrl: GATEWAY, scope: SCOPE_A, method: "POST", path, body: { deviceId: "pl-device-1" },
      }, deps);
    },
  },
  {
    path: "/api/pagelens/relays/issue",
    execute(path, deps) {
      return executeLeaderMintRelayToken({
        baseUrl: GATEWAY, scope: SCOPE_A, path, relayId: "plr_host_mint", machineId: "plm-mint",
      }, deps);
    },
  },
];

test("leader POST and mint normalize HTTP 200 nested device revocation", async (t) => {
  const terminal = { ok: false, code: "DEVICE_REVOKED", error: "device_revoked" };

  for (const { path: targetPath, execute } of LEADER_TERMINAL_ROUTES) {
    for (const nested of [{ code: "DEVICE_REVOKED" }, { error: "device_revoked" }]) {
      for (const identityChanged of [false, true]) {
        const label = `${targetPath} ${Object.keys(nested)[0]}, identity ${identityChanged ? "changed" : "stable"}`;
        await t.test(label, async () => {
          const calls = [];
          const result = await execute(targetPath, {
            allowedBaseUrl: GATEWAY,
            fetchImpl: async (url) => {
              const path = new URL(url).pathname;
              calls.push(path);
              if (path === "/api/identity") {
                return jsonResponse(calls.length > 1 && identityChanged ? SCOPE_B : SCOPE_A);
              }
              assert.equal(path, targetPath);
              return jsonResponse({
                ok: true,
                cookie: "secret",
                data: { ...nested, browserToken: "secret", message: "Device access ended" },
              });
            },
          });

          assert.equal(result.ok, false);
          assert.equal(result.status, 410);
          assert.equal(result.code, "DEVICE_REVOKED");
          assert.equal(result.verifiedScope, null);
          assert.equal(Boolean(result.refreshAuthReport), identityChanged);
          assert.deepEqual(result.body, identityChanged ? terminal : {
            ...terminal,
            data: { ...nested, message: "Device access ended" },
          });
          assert.equal(result.relayToken, undefined);
          assert.deepEqual(calls, ["/api/identity", targetPath, "/api/identity"]);
        });
      }
    }
  }
});

test("leader POST and mint preserve a message-only 401 after identity becomes unavailable", async (t) => {
  for (const { path: targetPath, execute } of LEADER_TERMINAL_ROUTES) {
    await t.test(targetPath, async () => {
      const calls = [];
      const result = await execute(targetPath, {
        allowedBaseUrl: GATEWAY,
        fetchImpl: async (url) => {
          const path = new URL(url).pathname;
          calls.push(path);
          if (path === "/api/identity") {
            return calls.length === 1 ? jsonResponse(SCOPE_A) : jsonResponse({ message: "Identity unavailable" }, 503);
          }
          assert.equal(path, targetPath);
          return jsonResponse({ message: "Unauthorized" }, 401);
        },
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 401);
      assert.deepEqual(result.body, { message: "Unauthorized" });
      assert.equal(result.verifiedScope, null);
      assert.equal(result.refreshAuthReport, true);
      assert.deepEqual(calls, ["/api/identity", targetPath, "/api/identity"]);
    });
  }
});

test("native bootstrap and pairing revocation stop reconnect and persist the old device's terminal state", async () => {
  const cases = [
    { name: "native-status-and-code", nativeReply: { ok: false, status: 410, code: "device_revoked" } },
    { name: "native-status", nativeReply: { ok: false, status: 410 } },
    { name: "native-code", nativeReply: { ok: false, code: "device_revoked" } },
    { name: "native-old-token", nativeReply: { ok: false, status: 410 }, browserToken: "old-token" },
    { name: "pair-status", pairReply: () => new Response(null, { status: 410 }) },
    { name: "pair-code", pairReply: () => jsonResponse({ ok: false, code: "device_revoked" }, 403) },
  ];
  for (const { name, nativeReply, pairReply, browserToken = "" } of cases) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const deviceId = `pl-revocation-${name}`;
    const alarms = [];
    const nativeCalls = [];
    const pairCalls = [];
    let healthCalls = 0;
    let sockets = 0;
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId });
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, deviceId);
    await saveRelayConfig({ enabled: true, browserToken }, storage);

    const deps = {
      storage,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear(alarm) { alarms.push(alarm); } },
      nativeSend: async (request) => {
        nativeCalls.push(request);
        return nativeReply;
      },
      fetchImpl: async (url, init) => {
        if (String(url) === `${GATEWAY}/api/identity`) return jsonResponse(SCOPE_A);
        if (String(url).endsWith("/v1/pair")) {
          pairCalls.push(JSON.parse(init.body));
          return pairReply();
        }
        healthCalls += 1;
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_revoked" });
      },
      createWebSocket: () => {
        sockets += 1;
        return createMockWebSocket();
      },
    };
    const client = createRelayClient(deps);
    try {
      if (pairReply) {
        const result = await client.pair({ code: "ABCDEFGH", port: 47821 });
        assert.equal(result.ok, false, name);
        assert.equal(result.code, "device_revoked", name);
        assert.deepEqual(pairCalls, [{ code: "ABCDEFGH", deviceId }], name);
      } else {
        if (browserToken) {
          assert.deepEqual(await client.connect({ forceBootstrap: true }), { ok: false, code: "device_revoked" }, name);
        } else {
          assert.equal((await client.kick()).state, "revoked", name);
        }
        assert.equal(nativeCalls[0]?.op, "relay.bootstrap", name);
        assert.equal(nativeCalls[0]?.deviceId, deviceId, name);
      }
      const marker = await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      assert.equal(marker?.revoked, true, name);
      assert.equal(marker?.revokedDeviceId, deviceId, name);
      assert.equal(marker?.reason, "device_revoked", name);
      assert.equal(marker?.scope, "device", name);
      assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId), undefined, name);
      assert.equal(Boolean((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId), false, name);
      const config = await loadRelayConfig(storage);
      assert.equal(config.enabled, false, name);
      assert.equal(config.browserToken, "", name);

      const restarted = createRelayClient({ ...deps, sessionStorage: createMemoryStorage() });
      assert.deepEqual(await restarted.connect(), { ok: false, code: "device_revoked" }, name);
      assert.deepEqual(await restarted.onAlarm({ name: RELAY_KEEPALIVE_ALARM }), { skipped: true, reason: "revoked" }, name);
      assert.equal(nativeCalls.length, nativeReply ? 1 : 0, name);
      assert.equal(healthCalls, 0, name);
      assert.equal(sockets, 0, name);
      assert.equal(timers.armed().length, 0, name);
      assert.ok(alarms.includes(RELAY_KEEPALIVE_ALARM), name);
    } finally {
      await client.disconnect({ keepEnabled: false });
    }
  }
});

test("native bootstrap ignores a delayed 410 after replacing the stored device and credentials", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const oldDeviceId = "pl-old-bootstrap";
  const newDeviceId = "pl-new-bootstrap";
  const relayId = "plr_host_bootstrap_race";
  const newToken = "new-bootstrap-token";
  const flowConfig = { enabled: true, baseUrl: GATEWAY, deviceId: oldDeviceId };
  const relayConfig = { enabled: true, port: 47821, relayId, browserToken: "old-bootstrap-token", authSeq: 1 };
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, flowConfig);
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, oldDeviceId);
  await saveRelayConfig(relayConfig, storage);

  const revokedWrites = [];
  const originalSet = storage.set;
  storage.set = async (key, value) => {
    if (key === RELAY_STATUS_STORAGE_KEY && value?.revoked) revokedWrites.push(value);
    await originalSet(key, value);
  };
  const relayEvents = [];
  const nativeCalls = [];
  const sockets = [];
  const revokedReply = { ok: false, status: 410, code: "device_revoked" };
  let releaseBootstrap;
  const pendingBootstrap = new Promise((resolve) => { releaseBootstrap = resolve; });
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    flowTasks: { onRelayStateChanged(event) { relayEvents.push(event); } },
    nativeSend: async (request) => {
      nativeCalls.push(request);
      return pendingBootstrap;
    },
    fetchImpl: async (url) => {
      if (String(url) === `${GATEWAY}/api/identity`) return jsonResponse(SCOPE_A);
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      return new Response(null, { status: 404 });
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  const oldConnection = client.connect({ forceBootstrap: true });
  try {
    await waitFor(() => nativeCalls.length === 1);
    assert.equal(nativeCalls[0].op, "relay.bootstrap");
    assert.equal(nativeCalls[0].deviceId, oldDeviceId);
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...flowConfig, deviceId: newDeviceId });
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, newDeviceId);
    const installedRelay = await saveRelayConfig({ browserToken: newToken, authSeq: 3 }, storage);

    releaseBootstrap(revokedReply);
    await oldConnection;

    assert.deepEqual(await loadRelayConfig(storage), installedRelay);
    assert.equal((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId, newDeviceId);
    assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId), newDeviceId);
    assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
    assert.notEqual((await storage.get(RELAY_STATUS_STORAGE_KEY))?.state, "revoked");
    const status = await client.getStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.hasBrowserToken, true);
    assert.notEqual(status.state, "revoked");

    assert.deepEqual(await client.connect({ forceReconnect: true }), { ok: true, port: 47821 });
    const ws = sockets.at(-1);
    const nonce = "bootstrap-race-nonce";
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce });
    const auth = await waitFor(() => ws.sent.find((message) => message.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    assert.equal(auth.deviceId, newDeviceId);
    assert.equal(auth.authSeq, 3);
    assert.equal(auth.hmac, await hmacSha256Hex(newToken, nonce));
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: newDeviceId,
      relayId,
      authSeq: 4,
      serverHmac: await signWelcomeHmac(newToken, nonce, auth.clientNonce, relayId, newDeviceId),
    });
    await waitFor(async () => (await client.getStatus()).authenticated);
    assert.equal((await loadRelayConfig(storage)).authSeq, 4);
    assert.equal(nativeCalls.length, 1);
    assert.deepEqual(revokedWrites, []);
    assert.equal(relayEvents.some((event) => event.mode === "revoked" || event.deviceRevoked), false);
  } finally {
    releaseBootstrap(revokedReply);
    await oldConnection;
    await client.disconnect({ keepEnabled: false });
  }
});

test("stopRevoked aborts when a new device and relay credentials land while persistDeviceRevocation holds the lock", async () => {
  const storage = createMemoryStorage();
  const oldId = "pl-toctou-old-device";
  const newId = "pl-toctou-new-device";
  const newToken = "new-toctou-browser-token";
  const relayId = "plr_host_toctou_revoke";
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: oldId });
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, oldId);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: "old-toctou-browser-token",
    authSeq: 1,
  }, storage);

  let releaseLock;
  const lockGate = new Promise((resolve) => { releaseLock = resolve; });
  let lockEntered = false;
  const heldLock = withFlowReleaseDeviceLock(async () => {
    lockEntered = true;
    await lockGate;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lockEntered, true);

  let releasePrecheck;
  const precheckGate = new Promise((resolve) => { releasePrecheck = resolve; });
  const precheckKeys = new Set([
    FLOW_RELEASE_STORAGE_KEYS.config,
    FLOW_RELEASE_STORAGE_KEYS.deviceId,
    FLOW_RELEASE_DEVICE_NAME_KEY,
  ]);
  let gatedReads = 0;
  let revokedStateReads = 0;
  let firstConfigDeviceId;
  const originalGet = storage.get.bind(storage);
  storage.get = async (key) => {
    if (gatedReads < 3 && precheckKeys.has(key)) {
      gatedReads += 1;
      await precheckGate;
    }
    if (key === FLOW_RELEASE_STORAGE_KEYS.revokedState) revokedStateReads += 1;
    const value = await originalGet(key);
    if (key === FLOW_RELEASE_STORAGE_KEYS.config && firstConfigDeviceId === undefined) {
      firstConfigDeviceId = value?.deviceId ?? "";
    }
    return value;
  };

  const stateEvents = [];
  const relayEvents = [];
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    alarms: { async create() {}, async clear() {} },
    onStateChange(event) { stateEvents.push(event); },
    flowTasks: { onRelayStateChanged(event) { relayEvents.push(event); } },
  });

  const stopping = client.onDeviceRevoked({ deviceId: oldId, reason: "device_revoked", scope: "device" });
  assert.equal(gatedReads, 3, "stopRevoked must pass the pre-lock deviceId read before the swap");
  releasePrecheck();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(firstConfigDeviceId, oldId);
  assert.equal(revokedStateReads, 0, "persistDeviceRevocation must still be waiting on the device lock");

  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: newId });
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, newId);
  const installedRelay = await saveRelayConfig({ enabled: true, browserToken: newToken, authSeq: 4 }, storage);

  releaseLock();
  await heldLock;
  const status = await stopping;

  assert.ok(revokedStateReads >= 1, "persistDeviceRevocation must observe storage after the new install");
  assert.equal((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId, newId);
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId), newId);
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.deepEqual(await loadRelayConfig(storage), installedRelay);
  const relayStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
  assert.notEqual(relayStatus?.state, "revoked");
  assert.notEqual(relayStatus?.revoked, true);
  assert.equal(status.enabled, true);
  assert.equal(status.hasBrowserToken, true);
  assert.equal(status.deviceId, newId);
  assert.notEqual(status.state, "revoked");
  assert.equal(status.revoked, undefined);
  assert.equal(stateEvents.some((event) => event.mode === "revoked" || event.deviceRevoked), false);
  assert.equal(relayEvents.some((event) => event.mode === "revoked" || event.deviceRevoked), false);

  const followed = await client.getStatus();
  assert.equal(followed.enabled, true);
  assert.equal(followed.hasBrowserToken, true);
  assert.equal(followed.deviceId, newId);
  assert.notEqual(followed.state, "revoked");
});

test("stopRevoked aborts cleanly if a new device and relay token install right before clearRelayCredentials acquires the relay storage lock", async () => {
  const storage = createMemoryStorage();
  const oldId = "pl-postlock-old-device";
  const newId = "pl-postlock-new-device";
  const oldToken = "old-postlock-browser-token";
  const newToken = "new-postlock-browser-token";
  const relayId = "plr_host_postlock_revoke";
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: oldId });
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, oldId);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: oldToken,
    authSeq: 1,
  }, storage);

  const originalGet = storage.get.bind(storage);
  const originalSet = storage.set.bind(storage);
  const originalRemove = storage.remove.bind(storage);
  let injectedNewInstall = false;
  let sawRevokedWrite = false;
  storage.set = async (key, value) => {
    await originalSet(key, value);
    if (key === FLOW_RELEASE_STORAGE_KEYS.revokedState) sawRevokedWrite = true;
  };
  storage.get = async (key) => {
    // Inject a concurrent replacement immediately before clearRelayCredentials reads RELAY_CONFIG_STORAGE_KEY.
    if (sawRevokedWrite && !injectedNewInstall && key === RELAY_CONFIG_STORAGE_KEY) {
      injectedNewInstall = true;
      await originalRemove(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      await originalSet(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: newId });
      await originalSet(FLOW_RELEASE_STORAGE_KEYS.deviceId, newId);
      await originalSet(RELAY_CONFIG_STORAGE_KEY, {
        enabled: true,
        port: 47821,
        relayId,
        browserToken: newToken,
        authSeq: 5,
        preferredLeader: false,
      });
    }
    return originalGet(key);
  };

  const stateEvents = [];
  const relayEvents = [];
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    alarms: { async create() {}, async clear() {} },
    onStateChange(event) { stateEvents.push(event); },
    flowTasks: { onRelayStateChanged(event) { relayEvents.push(event); } },
  });

  const status = await client.onDeviceRevoked({ deviceId: oldId, reason: "device_revoked", scope: "device" });
  assert.equal(injectedNewInstall, true);
  const relayCfg = await loadRelayConfig(storage);
  assert.equal(relayCfg.enabled, true);
  assert.equal(relayCfg.browserToken, newToken);
  assert.equal(relayCfg.authSeq, 5);
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId), newId);
  assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  const relayStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
  assert.notEqual(relayStatus?.state, "revoked");
  assert.notEqual(relayStatus?.revoked, true);
  assert.equal(status.enabled, true);
  assert.equal(status.hasBrowserToken, true);
  assert.equal(status.deviceId, newId);
  assert.notEqual(status.state, "revoked");
  assert.equal(stateEvents.some((event) => event.mode === "revoked" || event.deviceRevoked), false);
  assert.equal(relayEvents.some((event) => event.mode === "revoked" || event.deviceRevoked), false);
});

test("R6: stopRevoked fires all three callbacks strictly inside the shared device lock before queued real reconnectDevice() installs a new deviceId", async (t) => {
  const backing = new Map();
  const asyncChromeLocal = {
    async get(keys) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (keys == null) return Object.fromEntries(backing);
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) {
        if (backing.has(k)) out[k] = backing.get(k);
      }
      return out;
    },
    async set(obj) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      for (const [k, v] of Object.entries(obj || {})) backing.set(k, v);
    },
    async remove(keys) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) backing.delete(k);
    },
  };
  const oldId = "pl-r6-queued-old-device";
  const oldToken = "old-r6-queued-token";
  const relayId = "plr_host_r6_queued_reconnect";
  await asyncChromeLocal.set({
    [FLOW_RELEASE_STORAGE_KEYS.config]: {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: oldId,
      deviceGeneration: 1,
    },
    [FLOW_RELEASE_STORAGE_KEYS.deviceId]: oldId,
  });
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: oldToken,
    authSeq: 1,
  }, asyncChromeLocal);

  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  globalThis.chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
      getManifest: () => ({ version: "0.12.29" }),
      sendMessage: async () => ({ ok: true }),
    },
    storage: { local: asyncChromeLocal },
    permissions: { contains: async () => true, request: async () => true },
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("flow-release-defaults.json")) return jsonResponse({}, 404);
    throw new Error(`unexpected fetch: ${url}`);
  };
  t.after(() => {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  });

  const sidepanelFlow = await createSidepanelFlowRelease();
  const timeline = [];
  let newInstalledId = "";
  let reconnectPromise = null;
  let reconnectQueued = false;
  const originalSet = asyncChromeLocal.set.bind(asyncChromeLocal);
  asyncChromeLocal.set = async (obj) => {
    const res = await originalSet(obj);
    if (!reconnectQueued && obj && Object.hasOwn(obj, FLOW_RELEASE_STORAGE_KEYS.revokedState)) {
      reconnectQueued = true;
      reconnectPromise = sidepanelFlow.reconnectDevice({ baseUrl: GATEWAY }).then((outcome) => {
        newInstalledId = outcome.deviceId;
        timeline.push({ kind: "reconnect.done", deviceId: outcome.deviceId });
        return outcome;
      });
    }
    if (obj && Object.hasOwn(obj, FLOW_RELEASE_STORAGE_KEYS.deviceId) && obj[FLOW_RELEASE_STORAGE_KEYS.deviceId] !== oldId) {
      timeline.push({ kind: "reconnect.installed", deviceId: obj[FLOW_RELEASE_STORAGE_KEYS.deviceId] });
    }
    return res;
  };

  const sockets = [];
  const client = createRelayClient({
    storage: asyncChromeLocal,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    fetchImpl: async () => jsonResponse({ ok: true, protocolVersion: 1, relayId }),
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
    alarms: { async create() {}, async clear() {} },
    onStatusChange(snap) {
      if (snap?.state === "revoked" || snap?.revoked === true) {
        timeline.push({ kind: "onStatusChange", deviceId: snap.deviceId, state: snap.state });
      }
    },
    onStateChange(event) {
      if (event?.mode === "revoked" || event?.deviceRevoked === true) {
        timeline.push({ kind: "onStateChange", deviceId: event.deviceId, mode: event.mode });
      }
    },
    flowTasks: {
      onRelayStateChanged(event) {
        if (event?.mode === "revoked" || event?.deviceRevoked === true) {
          timeline.push({ kind: "onRelayStateChanged", deviceId: event.deviceId, mode: event.mode });
        }
      },
    },
  });
  t.after(async () => {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  });

  // Authenticate over mock WS so DEVICE_REVOKED invokes stopRevoked with notifyPoller: true.
  const conn = await client.connect();
  assert.equal(conn.ok, true);
  const ws = sockets.at(-1);
  const nonce = "r6-linearizable-nonce";
  ws.serverOpen();
  ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce });
  const auth = await waitFor(() => ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
  ws.serverSend({
    type: RELAY_MESSAGE_TYPES.WELCOME,
    deviceId: oldId,
    relayId,
    authSeq: 2,
    serverHmac: await signWelcomeHmac(oldToken, nonce, auth.clientNonce, relayId, oldId),
  });
  await waitFor(async () => (await client.getStatus()).authenticated);

  ws.serverSend({ type: RELAY_MESSAGE_TYPES.DEVICE_REVOKED, deviceId: oldId, relayId, reason: "device_revoked" });
  await waitFor(() => reconnectQueued);
  const reconnectOutcome = await reconnectPromise;
  await waitFor(() => timeline.some((e) => e.kind === "reconnect.done"));

  assert.equal(reconnectOutcome.ok, true);
  assert.ok(newInstalledId && newInstalledId !== oldId);
  assert.equal(backing.get(FLOW_RELEASE_STORAGE_KEYS.deviceId), newInstalledId);
  assert.equal(backing.get(FLOW_RELEASE_STORAGE_KEYS.config)?.deviceId, newInstalledId);
  assert.equal(backing.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(backing.get(RELAY_STATUS_STORAGE_KEY), null,
    "stopRevoked must never overwrite RELAY_STATUS_STORAGE_KEY after reconnectDevice clears it");

  const installIndex = timeline.findIndex((e) => e.kind === "reconnect.installed");
  assert.ok(installIndex >= 3, `expected all 3 revoked callbacks before reconnect install, got ${JSON.stringify(timeline)}`);
  const callbackKindsBeforeInstall = timeline.slice(0, installIndex).map((e) => e.kind);
  assert.deepEqual(callbackKindsBeforeInstall, ["onStatusChange", "onStateChange", "onRelayStateChanged"]);
  const revokedAfterInstall = timeline.slice(installIndex + 1).filter(
    (e) => e.kind === "onStatusChange" || e.kind === "onStateChange" || e.kind === "onRelayStateChanged",
  );
  assert.deepEqual(revokedAfterInstall, [], "zero stale revoked callbacks may fire after new deviceId is installed");
});

test("R6: blank and enterprise first-time Relay bootstrap succeed 200 on an overflowed RelayDaemon while evicted deviceId gets 410", async (t) => {
  const privateDir = mkdtempSync(path.join(os.tmpdir(), "pagelens-r6-overflow-client-"));
  const daemon = createRelayDaemon({
    privateDir,
    port: 0,
    allowedExtensionIds: [EXT_ID],
    maxRevokedDeviceIds: 2,
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  });
  const info = await daemon.start();
  t.after(async () => {
    await daemon.close().catch(() => {});
    rmSync(privateDir, { recursive: true, force: true });
  });

  // Trigger revokedOverflow=true by revoking > maxRevokedDeviceIds devices.
  const evicted = await requestRelayControl("bootstrap", { extensionId: EXT_ID }, { privateDir });
  assert.equal(evicted.ok, true);
  daemon.revokeDevice({ deviceId: evicted.deviceId, reason: "device_revoked" });
  for (let i = 0; i < 3; i += 1) {
    const extra = await requestRelayControl("bootstrap", { extensionId: EXT_ID }, { privateDir });
    assert.equal(extra.ok, true);
    daemon.revokeDevice({ deviceId: extra.deviceId, reason: "device_revoked" });
  }
  assert.equal(daemon.store.devices.revokedOverflow, true);
  assert.equal(Object.hasOwn(daemon.store.devices.revokedDeviceIds, evicted.deviceId), false);

  const makeRealWsFactory = () => (wsUrl) => connectWebSocket(wsUrl, { headers: { origin: EXT_ORIGIN } });
  const localHealthFetch = async (url, init = {}) => {
    const target = String(url);
    if (target.startsWith(`http://127.0.0.1:${info.port}/`)) {
      const headers = new Headers(init.headers || {});
      headers.set("Origin", EXT_ORIGIN);
      return globalThis.fetch(target, { ...init, headers });
    }
    if (target === `${GATEWAY}/api/identity`) return jsonResponse({ error: "login_required" }, 401);
    throw new Error(`unexpected fetch: ${target}`);
  };
  const hostNativeSend = (calls) => async (msg) => {
    calls.push(msg);
    return bootstrapRelay(msg, { privateDir, callerExtensionId: EXT_ID });
  };

  // 1) Brand-new blank profile (no stored deviceId) succeeds 200 and authenticates on overflowed daemon.
  const blankStorage = createMemoryStorage();
  await saveRelayConfig({ enabled: true }, blankStorage);
  const blankNativeCalls = [];
  const blankClient = createRelayClient({
    storage: blankStorage,
    sessionStorage: createMemoryStorage(),
    ports: [info.port],
    fetchImpl: localHealthFetch,
    createWebSocket: makeRealWsFactory(),
    nativeSend: hostNativeSend(blankNativeCalls),
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.29" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  t.after(async () => {
    await blankClient.disconnect({ keepEnabled: false }).catch(() => {});
  });
  const blankConnect = await blankClient.connect();
  assert.equal(blankConnect.ok, true);
  assert.equal(blankNativeCalls.length, 1);
  assert.equal(Object.hasOwn(blankNativeCalls[0], "deviceId"), false,
    "blank profile must omit deviceId during native bootstrap");
  await waitFor(async () => (await blankClient.getStatus()).authenticated);
  const blankStatus = await blankClient.getStatus();
  assert.equal(blankStatus.authenticated, true);
  assert.notEqual(blankStatus.state, "revoked");
  assert.match(blankStatus.deviceId, /^pl-[a-f0-9-]{36}$/u);
  assert.equal(await blankStorage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);

  // 2) Brand-new Enterprise profile opens Settings (creating local deviceId) and then enables Relay on overflowed daemon.
  const entMap = new Map();
  const entChromeLocal = {
    async get(keys) {
      if (keys == null) return Object.fromEntries(entMap);
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) if (entMap.has(k)) out[k] = entMap.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj || {})) entMap.set(k, v);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) entMap.delete(k);
    },
  };
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  globalThis.chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
      getManifest: () => ({ version: "0.12.29" }),
    },
    storage: { local: entChromeLocal },
    permissions: { contains: async () => true, request: async () => true },
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("flow-release-defaults.json")) {
      return jsonResponse({ enabled: true, locked: true, baseUrl: GATEWAY });
    }
    throw new Error(`unexpected enterprise fetch: ${url}`);
  };
  let entInitialDeviceId = "";
  try {
    const entFlow = await createSidepanelFlowRelease();
    const entStatusBefore = await entFlow.getStatus();
    entInitialDeviceId = entStatusBefore.deviceId;
    assert.match(entInitialDeviceId, /^pl-[a-f0-9-]{36}$/u);
    assert.equal(entMap.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), entInitialDeviceId);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
  const entNativeCalls = [];
  const entClient = createRelayClient({
    storage: entChromeLocal,
    sessionStorage: createMemoryStorage(),
    ports: [info.port],
    fetchImpl: localHealthFetch,
    createWebSocket: makeRealWsFactory(),
    nativeSend: hostNativeSend(entNativeCalls),
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.29" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  t.after(async () => {
    await entClient.disconnect({ keepEnabled: false }).catch(() => {});
  });
  const entEnabled = await entClient.setEnabled(true);
  assert.notEqual(entEnabled.state, "revoked");
  await waitFor(async () => (await entClient.getStatus()).authenticated);
  const entStatusAfter = await entClient.getStatus();
  assert.equal(entStatusAfter.authenticated, true);
  assert.notEqual(entStatusAfter.state, "revoked");
  assert.match(entStatusAfter.deviceId, /^pl-[a-f0-9-]{36}$/u);
  assert.notEqual(entStatusAfter.deviceId, entInitialDeviceId,
    "overflow fallback must adopt the daemon-minted UUID");
  assert.equal(entMap.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(entMap.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), undefined);
  assert.equal(entNativeCalls.length, 2);
  assert.equal(entNativeCalls[0].deviceId, entInitialDeviceId);
  assert.equal(Object.hasOwn(entNativeCalls[1], "deviceId"), false);

  // 3) Transient Native Host timeout during overflow fallback preserves localUnenrolledDeviceId for subsequent retry.
  const timeoutMap = new Map();
  const timeoutChromeLocal = {
    async get(keys) {
      if (keys == null) return Object.fromEntries(timeoutMap);
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) if (timeoutMap.has(k)) out[k] = timeoutMap.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj || {})) timeoutMap.set(k, v);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) timeoutMap.delete(k);
    },
  };
  globalThis.chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
      getManifest: () => ({ version: "0.12.29" }),
    },
    storage: { local: timeoutChromeLocal },
    permissions: { contains: async () => true, request: async () => true },
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("flow-release-defaults.json")) {
      return jsonResponse({ enabled: true, locked: true, baseUrl: GATEWAY });
    }
    throw new Error(`unexpected enterprise timeout fetch: ${url}`);
  };
  let timeoutInitialId = "";
  try {
    const flow = await createSidepanelFlowRelease();
    timeoutInitialId = (await flow.getStatus()).deviceId;
    assert.equal(timeoutMap.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), timeoutInitialId);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
  const timeoutNativeCalls = [];
  let failFreshOnce = true;
  const timeoutClient = createRelayClient({
    storage: timeoutChromeLocal,
    sessionStorage: createMemoryStorage(),
    ports: [info.port],
    fetchImpl: localHealthFetch,
    createWebSocket: makeRealWsFactory(),
    nativeSend: async (msg) => {
      timeoutNativeCalls.push(msg);
      if (!Object.hasOwn(msg, "deviceId") && failFreshOnce) {
        failFreshOnce = false;
        throw new Error("native host timeout");
      }
      return bootstrapRelay(msg, { privateDir, callerExtensionId: EXT_ID });
    },
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.29" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  t.after(async () => {
    await timeoutClient.disconnect({ keepEnabled: false }).catch(() => {});
  });
  await timeoutClient.setEnabled(true);
  assert.equal(failFreshOnce, false);
  assert.equal(timeoutMap.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined,
    "transient timeout on fallback must not mark device revoked");
  assert.equal(timeoutMap.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), timeoutInitialId,
    "transient timeout must retain localUnenrolledDeviceId for next retry");
  assert.equal((await loadRelayConfig(timeoutChromeLocal)).enabled, true);

  const retryConnect = await timeoutClient.connect({ forceBootstrap: true });
  assert.equal(retryConnect.ok, true);
  await waitFor(async () => (await timeoutClient.getStatus()).authenticated);
  const timeoutStatus = await timeoutClient.getStatus();
  assert.equal(timeoutStatus.authenticated, true);
  assert.notEqual(timeoutStatus.state, "revoked");
  assert.notEqual(timeoutStatus.deviceId, timeoutInitialId);
  assert.equal(timeoutMap.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(timeoutMap.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), undefined);

  // 4) Enterprise profile whose deviceId rotates via healDeviceConflict (concurrent with enabling Relay!) still enrolls cleanly on overflowed daemon.
  const healStorage = createMemoryStorage();
  const healPoller = createFlowTaskPoller({
    storage: healStorage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: true, locked: true, baseUrl: GATEWAY },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target === `${GATEWAY}/api/identity`) return jsonResponse(SCOPE_A);
      if (target.endsWith("/api/pagelens/flows/tasks/poll")) {
        return jsonResponse({ ok: true, deviceIdConflict: true });
      }
      return jsonResponse({ ok: true });
    },
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.29" }), getURL: () => "" },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  t.after(async () => {
    await healPoller.stop?.();
  });
  const beforeHeal = await healPoller.readConfig();
  assert.equal(await healStorage.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), beforeHeal.deviceId);

  const healNativeCalls = [];
  const healClient = createRelayClient({
    storage: healStorage,
    sessionStorage: createMemoryStorage(),
    ports: [info.port],
    fetchImpl: localHealthFetch,
    createWebSocket: makeRealWsFactory(),
    nativeSend: hostNativeSend(healNativeCalls),
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.29" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  t.after(async () => {
    await healClient.disconnect({ keepEnabled: false }).catch(() => {});
  });

  // Pause healDeviceConflict right after config.deviceId becomes visible while enabling Relay concurrently.
  let releaseHeal;
  const healPause = new Promise((resolve) => { releaseHeal = resolve; });
  let healPaused = false;
  let concurrentEnable = null;
  let healedDeviceId = "";
  const rawHealSet = healStorage.set.bind(healStorage);
  healStorage.set = async (key, value) => {
    await rawHealSet(key, value);
    if (!healPaused && key === FLOW_RELEASE_STORAGE_KEYS.config && value?.deviceId && value.deviceId !== beforeHeal.deviceId) {
      healPaused = true;
      healedDeviceId = value.deviceId;
      assert.equal(await healStorage.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), healedDeviceId,
        "localUnenrolledDeviceId must already match newDeviceId before config.deviceId becomes visible");
      concurrentEnable = healClient.setEnabled(true);
      await healPause;
    }
  };
  const pollPromise = healPoller.pollNow();
  await waitFor(() => healPaused);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseHeal();
  await Promise.all([pollPromise, concurrentEnable]);

  await waitFor(async () => (await healClient.getStatus()).authenticated);
  const healStatus = await healClient.getStatus();
  assert.equal(healStatus.authenticated, true);
  assert.notEqual(healStatus.state, "revoked");
  assert.notEqual(healStatus.deviceId, healedDeviceId);
  assert.equal(await healStorage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
  assert.equal(await healStorage.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId), undefined);
  assert.equal(healNativeCalls.length, 2);
  assert.equal(healNativeCalls[0].deviceId, healedDeviceId);
  assert.equal(Object.hasOwn(healNativeCalls[1], "deviceId"), false);

  // 5) Old profile carrying an evicted revoked deviceId sends its persisted deviceId and receives 410.
  const evictedStorage = createMemoryStorage();
  await evictedStorage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: evicted.deviceId });
  await evictedStorage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, evicted.deviceId);
  await saveRelayConfig({ enabled: true }, evictedStorage);
  const evictedNativeCalls = [];
  const evictedClient = createRelayClient({
    storage: evictedStorage,
    sessionStorage: createMemoryStorage(),
    ports: [info.port],
    fetchImpl: localHealthFetch,
    createWebSocket: makeRealWsFactory(),
    nativeSend: hostNativeSend(evictedNativeCalls),
    alarms: { async create() {}, async clear() {} },
    runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.29" }) },
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  t.after(async () => {
    await evictedClient.disconnect({ keepEnabled: false }).catch(() => {});
  });
  const evictedConnect = await evictedClient.connect();
  assert.deepEqual(evictedConnect, { ok: false, code: "device_revoked" });
  assert.equal(evictedNativeCalls.length, 1);
  assert.equal(evictedNativeCalls[0].deviceId, evicted.deviceId);
  const evictedMarker = await evictedStorage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
  assert.equal(evictedMarker?.revoked, true);
  assert.equal(evictedMarker?.revokedDeviceId, evicted.deviceId);
});

test("C5: onAlarm() backoff discipline across all 5 states and concurrent connect() lock prevents duplicate port scans/sockets", { timeout: 15_000 }, async () => {
  // 1. daemon_unavailable (10 ports + armed reconnectTimer) -> skips with ZERO 10-port scans
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    let healthProbes = 0;
    await saveRelayConfig({
      enabled: true,
      relayId: "plr_host_c5_unavail",
      browserToken: "tok-c5-1",
      authSeq: 1,
    }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => ({ ok: false }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) healthProbes += 1;
        throw new Error("ECONNREFUSED");
      },
    });
    try {
      const conn = await client.connect();
      assert.deepEqual(conn, { ok: false, code: "daemon_unavailable" });
      assert.equal(healthProbes, 10, "initial failed connect probes all 10 relay ports");
      assert.equal(timers.armed().length, 1, "reconnectTimer must be armed");

      healthProbes = 0;
      const alarmRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      assert.equal(alarmRes.skipped, true);
      assert.equal(healthProbes, 0, "onAlarm in daemon_unavailable backoff must do ZERO port scans");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // 2. pair_required -> returns { skipped: true, reason: "pair_required" } with ZERO port scans
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    let healthProbes = 0;
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => ({ ok: false }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          healthProbes += 1;
          return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_c5_pair" });
        }
        return jsonResponse({ ok: false }, 404);
      },
    });
    try {
      const conn = await client.connect();
      assert.deepEqual(conn, { ok: false, code: "pair_required" });
      healthProbes = 0;
      const alarmRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      assert.deepEqual(alarmRes, { skipped: true, reason: "pair_required" });
      assert.equal(healthProbes, 0);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // 3. auth_failed (after WS 1008 auth_failed & failed native bootstrap) -> skips with reason="auth_failed", ZERO scans
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    let healthProbes = 0;
    const relayId = "plr_host_c5_auth_fail";
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-c5-authfail-01");
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: "stale-tok-c5",
      authSeq: 2,
    }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => ({ ok: false }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          healthProbes += 1;
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        return jsonResponse({ ok: false }, 404);
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    try {
      await client.connect();
      const ws = sockets[0];
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c5-af-nonce" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      ws.serverClose(1008, "auth_failed");
      await waitFor(() => timers.armed().some((t) => t.ms === 60_000));

      healthProbes = 0;
      const wsBefore = sockets.length;
      const alarmRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      assert.deepEqual(alarmRes, { skipped: true, reason: "auth_failed" });
      assert.equal(healthProbes, 0);
      assert.equal(sockets.length, wsBefore);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // 4. intentionallyStopped (after disconnect({ keepEnabled: true })) -> skipped "stopped", clears alarm, ZERO scans
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const alarmClears = [];
    const sockets = [];
    let healthProbes = 0;
    const relayId = "plr_host_c5_stopped";
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: "tok-c5-stop",
      authSeq: 1,
    }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear(name) { alarmClears.push(name); } },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          healthProbes += 1;
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        return jsonResponse({ ok: false }, 404);
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    try {
      await client.connect();
      await client.disconnect({ keepEnabled: true });
      healthProbes = 0;
      alarmClears.length = 0;
      const wsBefore = sockets.length;

      const alarmRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      assert.deepEqual(alarmRes, { skipped: true, reason: "stopped" });
      assert.ok(alarmClears.includes(RELAY_KEEPALIVE_ALARM));
      assert.equal(healthProbes, 0);
      assert.equal(sockets.length, wsBefore);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // 5. revoked -> skipped "revoked", clears alarm, ZERO scans
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const alarmClears = [];
    const sockets = [];
    let healthProbes = 0;
    const relayId = "plr_host_c5_revoked";
    const browserToken = "tok-c5-revoked";
    const deviceId = "pl-c5-revoked-01";
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken, authSeq: 1 }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear(name) { alarmClears.push(name); } },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          healthProbes += 1;
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        return jsonResponse({ ok: false }, 404);
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    try {
      await client.connect();
      const ws = sockets[0];
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "c5-rev-nonce" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId,
        authSeq: 2,
        relayId,
        serverHmac: await signWelcomeHmac(browserToken, "c5-rev-nonce", auth.clientNonce, relayId, deviceId),
      });
      await waitFor(() => client.isActiveAndConnected());
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.RELAY_REVOKED, relayId, reason: "relay_revoked" });
      await waitFor(async () => (await client.getStatus()).state === "revoked");

      healthProbes = 0;
      alarmClears.length = 0;
      const wsBefore = sockets.length;
      const alarmRes = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      assert.deepEqual(alarmRes, { skipped: true, reason: "revoked" });
      assert.ok(alarmClears.includes(RELAY_KEEPALIVE_ALARM));
      assert.equal(healthProbes, 0);
      assert.equal(sockets.length, wsBefore);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // 6. Concurrent connect() lock: stall /v1/health, fire 5 concurrent connect() + onAlarm()
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const relayId = "plr_host_c5_lock";
    let healthCalls = 0;
    let healthEnteredResolve;
    const healthEntered = new Promise((resolve) => { healthEnteredResolve = resolve; });
    let releaseHealth;

    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: "tok-c5-lock",
      authSeq: 1,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821, 47822, 47823],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        if (String(url) === "http://127.0.0.1:47821/v1/health") {
          healthCalls += 1;
          healthEnteredResolve();
          await new Promise((resolve) => { releaseHealth = resolve; });
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const p1 = client.connect();
      const concurrent = [client.connect(), client.connect(), client.connect(), client.connect()];
      await healthEntered;
      const alarmDuringConnect = await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
      const concurrentResults = await Promise.all(concurrent);

      for (const r of concurrentResults) {
        assert.deepEqual(r, { ok: true, connecting: true });
      }
      assert.equal(alarmDuringConnect.skipped, true);
      assert.equal(healthCalls, 1, "only 1 port discovery pass while stalled");

      releaseHealth();
      const r1 = await p1;
      assert.deepEqual(r1, { ok: true, port: 47821 });
      assert.equal(healthCalls, 1, "only 1 port discovery pass total");
      assert.equal(sockets.length, 1, "only 1 WebSocket created");
    } finally {
      releaseHealth?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("C6: continuous 0-0 <-> 0-6 <-> standard 1 switching with 20-flow sync, 8 disconnect/reconnect rounds, zero leaked timers and zero console warnings/errors", { timeout: 20_000 }, async () => {
  const privateDir = mkdtempSync(path.join(os.tmpdir(), "pl-relay-c6-test-"));
  const flowIds = Array.from({ length: 20 }, (_, i) => `flow-${String(i + 1).padStart(2, "0")}`);
  const editionForHeader = (raw) => {
    const code = String(raw || "").trim();
    if (code === "0") return "0-0";
    if (code === "6") return "0-6";
    return "1";
  };

  // Real local mock cloud HTTP server
  const cloudServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const edition = editionForHeader(req.headers["x-industry-code"]);
      const scope = { tenantId: "acme", userId: "9001", identify: "1", edition };
      const replyJson = (status, body) => {
        const text = JSON.stringify(body);
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(text),
        });
        res.end(text);
      };

      if (req.method === "GET" && req.url === "/api/identity") {
        replyJson(200, scope);
        return;
      }
      if (req.method === "POST" && req.url === "/api/pagelens/relays/issue") {
        // Operate in leader_proxy mode so every catalog & resolve exercises leader-proxy scope/edition verification
        replyJson(404, { ok: false, code: "relay_issue_disabled" });
        return;
      }
      if (req.method === "POST" && req.url === "/api/pagelens/flows/catalog") {
        replyJson(200, {
          ok: true,
          edition,
          flows: flowIds.map((flowId) => ({ flowId, edition, version: "1.0.0" })),
        });
        return;
      }
      if (req.method === "POST" && req.url === "/api/pagelens/flows/resolve") {
        replyJson(200, {
          ok: true,
          edition,
          serverTime: new Date().toISOString(),
          flows: flowIds.map((flowId) => ({ flow_id: flowId, decision: "allow", edition })),
        });
        return;
      }
      if (req.method === "POST" && req.url === "/api/pagelens/flows/tasks/poll") {
        replyJson(200, { ok: true, nextPollAfterMs: 60_000 });
        return;
      }
      replyJson(404, { ok: false, code: "not_found" });
    });
  });

  // Spy on console.error and console.warn (always restored in finally)
  const origConsoleError = console.error;
  const origConsoleWarn = console.warn;
  const consoleErrors = [];
  const consoleWarns = [];
  console.error = (...args) => { consoleErrors.push(args); };
  console.warn = (...args) => { consoleWarns.push(args); };

  // Real timer-leak tracker for the RelayClients
  const activeTimers = new Map();
  let timerSeq = 1;
  const trackedSetTimer = (fn, ms) => {
    const id = timerSeq++;
    const handle = setTimeout(() => {
      activeTimers.delete(id);
      fn();
    }, ms);
    activeTimers.set(id, { handle, ms });
    return id;
  };
  const trackedClearTimer = (id) => {
    const entry = activeTimers.get(id);
    if (!entry) return;
    activeTimers.delete(id);
    clearTimeout(entry.handle);
  };

  let daemon = null;
  let leader = null;
  let follower = null;
  const leaderSockets = [];
  const followerSockets = [];
  const proxyScopeMismatches = [];

  try {
    await new Promise((resolve, reject) => {
      cloudServer.once("error", reject);
      cloudServer.listen({ host: "127.0.0.1", port: 0 }, resolve);
    });
    const cloudBaseUrl = `http://127.0.0.1:${cloudServer.address().port}`;

    daemon = createRelayDaemon({
      port: 0,
      privateDir,
      pollIntervalMs: 5_000,
      fallbackPollIntervalMs: 5_000,
      allowedExtensionIds: [EXT_ID],
    });
    const info = await daemon.start();

    const makeBrowserFetch = ({ loggedIn }) => async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith(`http://127.0.0.1:${info.port}/`)) {
        const headers = new Headers(init.headers || {});
        headers.set("Origin", EXT_ORIGIN);
        return globalThis.fetch(target, { ...init, headers });
      }
      if (!loggedIn) return jsonResponse({ error: "login_required" }, 401);
      return globalThis.fetch(target, init);
    };

    const makeTrackedWs = (bucket) => async (wsUrl) => {
      const ws = await connectWebSocket(wsUrl, { headers: { origin: EXT_ORIGIN } });
      bucket.push(ws);
      return ws;
    };

    const storageLeader = createMemoryStorage();
    const sessionLeader = createMemoryStorage();
    const baseLeaderFlowConfig = {
      enabled: true,
      baseUrl: cloudBaseUrl,
      industryCode: "0",
      deviceId: "pl-c6-leader-0001",
      deviceName: "C6 Leader Chrome",
      trustedPublicKeys: { "k1": "pub1" },
    };
    await storageLeader.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...baseLeaderFlowConfig });
    await saveRelayConfig({ enabled: true }, storageLeader);

    leader = createRelayClient({
      storage: storageLeader,
      sessionStorage: sessionLeader,
      ports: [info.port],
      setTimer: trackedSetTimer,
      clearTimer: trackedClearTimer,
      fetchImpl: makeBrowserFetch({ loggedIn: true }),
      createWebSocket: makeTrackedWs(leaderSockets),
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

    await leader.connect();
    await waitFor(async () => {
      const s = await leader.getStatus();
      return s.connected && s.isAuthLeader && s.mode === "leader_proxy" && s.scope?.edition === "0-0";
    });

    const pairGrant = await leader.requestPairCode();
    assert.equal(pairGrant.ok, true);

    const storageFollower = createMemoryStorage();
    const sessionFollower = createMemoryStorage();
    follower = createRelayClient({
      storage: storageFollower,
      sessionStorage: sessionFollower,
      ports: [info.port],
      setTimer: trackedSetTimer,
      clearTimer: trackedClearTimer,
      fetchImpl: makeBrowserFetch({ loggedIn: false }),
      createWebSocket: makeTrackedWs(followerSockets),
      alarms: { async create() {}, async clear() {} },
      runtime: { id: EXT_ID, getManifest: () => ({ version: "0.12.19" }) },
      navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
    });

    const paired = await follower.pair({ code: pairGrant.code });
    assert.equal(paired.ok, true);

    async function waitForBothSynced(expectedEdition) {
      await waitFor(async () => {
        const [ls, fs] = await Promise.all([leader.getStatus(), follower.getStatus()]);
        return ls.connected
          && ls.isAuthLeader
          && ls.mode === "leader_proxy"
          && ls.scope?.edition === expectedEdition
          && fs.connected
          && fs.mode === "leader_proxy"
          && fs.browserCount === 2
          && fs.scope?.edition === expectedEdition;
      }, { timeoutMs: 6_000 });
    }

    async function verify20Flows(expectedEdition, label) {
      const catalog = await follower.fetchUpstreamOperation("catalog", {});
      const resolved = await follower.fetchUpstreamOperation("resolve", { flowIds });
      for (const [opName, res] of [["catalog", catalog], ["resolve", resolved]]) {
        if (res.body?.code === "proxy_scope_mismatch") {
          proxyScopeMismatches.push(`${label}:${opName}`);
        }
        assert.equal(res.status, 200, `${label} ${opName} status`);
        assert.equal(res.body?.ok, true, `${label} ${opName} ok`);
        assert.equal(res.body?.edition, expectedEdition, `${label} ${opName} body edition`);
        assert.equal(res.verifiedScope?.edition, expectedEdition, `${label} ${opName} verifiedScope edition`);
        assert.equal(res.body?.flows?.length, 20, `${label} ${opName} flow count`);
      }
      assert.deepEqual(catalog.body.flows.map((f) => f.flowId), flowIds, `${label} catalog flow IDs`);
      assert.deepEqual(resolved.body.flows.map((f) => f.flow_id), flowIds, `${label} resolve flow IDs`);
    }

    // 1. Cycle through 0-0 -> 0-6 -> 1 -> 0-6 -> 0-0 -> 1
    const switchCycle = [
      { code: "0", edition: "0-0" },
      { code: "6", edition: "0-6" },
      { code: "", edition: "1" },
      { code: "6", edition: "0-6" },
      { code: "0", edition: "0-0" },
      { code: "", edition: "1" },
    ];
    for (let idx = 0; idx < switchCycle.length; idx += 1) {
      const step = switchCycle[idx];
      await storageLeader.set(FLOW_RELEASE_STORAGE_KEYS.config, {
        ...baseLeaderFlowConfig,
        industryCode: step.code,
      });
      await leader.onConfigChanged();
      await waitForBothSynced(step.edition);
      await verify20Flows(step.edition, `cycle-${idx}-${step.edition}`);
    }

    // 2. 8 rounds of disconnect/reconnect (force-drop WS + forceReconnect), verifying recovery each round
    const activeEdition = "1";
    for (let round = 1; round <= 8; round += 1) {
      if (round % 2 === 1) {
        const dropLeader = round % 4 === 3;
        const targetClient = dropLeader ? leader : follower;
        const targetSocket = (dropLeader ? leaderSockets : followerSockets).at(-1);
        const socketClosed = new Promise((resolve) => targetSocket.once("close", resolve));
        targetSocket.destroy();
        await socketClosed;
        await waitFor(async () => {
          const s = await targetClient.getStatus();
          return !s.connected && !s.authenticated;
        });
        if (round === 1) {
          // Round 1 verifies natural timer-driven reconnect recovery
          await waitForBothSynced(activeEdition);
        } else {
          const reconn = await targetClient.connect();
          assert.equal(reconn.ok, true, `round-${round} reconnect`);
          await waitForBothSynced(activeEdition);
        }
      } else {
        const reconnectLeader = round % 4 === 0;
        const targetClient = reconnectLeader ? leader : follower;
        const reconn = await targetClient.connect({ forceReconnect: true });
        assert.equal(reconn.ok, true, `round-${round} forceReconnect`);
        await waitForBothSynced(activeEdition);
      }
      await verify20Flows(activeEdition, `reconnect-round-${round}`);
    }

    // 3. Clean disconnect -> assert ZERO leaked client timers, ZERO mismatches, ZERO console warnings/errors
    await follower.disconnect({ keepEnabled: false });
    await leader.disconnect({ keepEnabled: false });
    await flushMicrotasks(8);

    assert.equal(activeTimers.size, 0, `expected ZERO leaked client timers, found ${activeTimers.size}`);
    assert.equal(proxyScopeMismatches.length, 0, `proxy_scope_mismatch observed: ${proxyScopeMismatches.join(",")}`);
    assert.equal(consoleErrors.length, 0, `unexpected console.error: ${JSON.stringify(consoleErrors)}`);
    assert.equal(consoleWarns.length, 0, `unexpected console.warn: ${JSON.stringify(consoleWarns)}`);
  } finally {
    console.error = origConsoleError;
    console.warn = origConsoleWarn;
    await follower?.disconnect({ keepEnabled: false }).catch(() => {});
    await leader?.disconnect({ keepEnabled: false }).catch(() => {});
    for (const entry of activeTimers.values()) clearTimeout(entry.handle);
    activeTimers.clear();
    await daemon?.close().catch(() => {});
    cloudServer.closeAllConnections?.();
    await new Promise((resolve) => cloudServer.close(resolve));
    rmSync(privateDir, { recursive: true, force: true });
  }
});

test("bootstrapError classifies closed enum strictly, tracks daemonReachable, and never persists raw errors or secrets", async () => {
  const cases = [
    {
      name: "permission-code",
      reply: { ok: false, code: "native_permission_denied", error: "arbitrary detail" },
      expected: "native_permission_denied",
    },
    {
      name: "permission-zh",
      reply: { ok: false, error: "未授予权限。需要连接本机助手" },
      expected: "native_permission_denied",
    },
    {
      name: "permission-en",
      reply: { ok: false, error: "User denied nativeMessaging permission" },
      expected: "native_permission_denied",
    },
    {
      name: "host-missing-code",
      reply: { ok: false, code: "native_host_missing", error: "nativeMessaging host missing" },
      expected: "native_host_missing",
    },
    {
      name: "host-missing-zh",
      reply: { ok: false, error: "未安装 Native Host，或 allowed_origins 对不上当前扩展 ID。" },
      expected: "native_host_missing",
    },
    {
      name: "host-missing-en-forbidden",
      reply: { ok: false, error: "Access to the specified native messaging host is forbidden." },
      expected: "native_host_missing",
    },
    {
      name: "host-missing-no-api",
      reply: { ok: false, error: "当前环境没有 Native Messaging。" },
      expected: "native_host_missing",
    },
    {
      name: "host-outdated-code",
      reply: { ok: false, code: "native_host_outdated" },
      expected: "native_host_outdated",
    },
    {
      name: "host-outdated-zh",
      reply: { ok: false, error: "未知 op：relay.bootstrap" },
      expected: "native_host_outdated",
    },
    {
      name: "host-outdated-en",
      reply: { ok: false, error: "unsupported op" },
      expected: "native_host_outdated",
    },
    {
      name: "daemon-start-failed-timeout",
      reply: { ok: false, error: "Native Host 超时（12s）" },
      expected: "daemon_start_failed",
    },
    {
      name: "daemon-start-failed-sanitizes-raw",
      reply: { ok: false, code: "raw_secret_code_xyz", error: "raw_secret_token=abc123" },
      expected: "daemon_start_failed",
    },
    {
      name: "daemon-start-failed-empty",
      reply: null,
      expected: "daemon_start_failed",
    },
  ];

  const relayId = "plr_host_bootstrap_enum_01";
  for (const tc of cases) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);
    let daemonOnline = true;
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => tc.reply,
      fetchImpl: async (url) => {
        if (daemonOnline && String(url) === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        throw new Error("ECONNREFUSED");
      },
    });
    try {
      const resOnline = await client.connect();
      assert.deepEqual(resOnline, { ok: false, code: "pair_required" }, tc.name);
      const snapOnline = await client.getStatus();
      assert.equal(snapOnline.bootstrapError, tc.expected, `${tc.name} bootstrapError`);
      assert.equal(snapOnline.daemonReachable, true, `${tc.name} daemonReachable when health ok`);
      assert.equal(Object.hasOwn(snapOnline, "machineId"), false, `${tc.name} no machineId`);
      assert.equal(Object.hasOwn(snapOnline, "browserToken"), false, `${tc.name} no browserToken`);

      const persisted = await storage.get(RELAY_STATUS_STORAGE_KEY);
      assert.equal(persisted.bootstrapError, tc.expected, `${tc.name} persisted bootstrapError`);
      assert.equal(persisted.daemonReachable, true, `${tc.name} persisted daemonReachable`);
      assert.equal(Object.hasOwn(persisted, "machineId"), false);
      assert.equal(Object.hasOwn(persisted, "browserToken"), false);

      // When daemon goes down -> daemonReachable flips false
      daemonOnline = false;
      const resOffline = await client.connect({ forceReconnect: true });
      assert.deepEqual(resOffline, { ok: false, code: "daemon_unavailable" }, tc.name);
      const snapOffline = await client.getStatus();
      assert.equal(snapOffline.bootstrapError, tc.expected, `${tc.name} bootstrapError offline`);
      assert.equal(snapOffline.daemonReachable, false, `${tc.name} daemonReachable false when unavailable`);

      // disconnect() clears bootstrapError and daemonReachable
      const afterDisconnect = await client.disconnect({ keepEnabled: false });
      assert.equal(afterDisconnect.bootstrapError, "", `${tc.name} cleared on disconnect`);
      assert.equal(afterDisconnect.daemonReachable, false, `${tc.name} false on disconnect`);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Successful bootstrap + WS handshake clears bootstrapError and sets daemonReachable=true; stopRevoked clears both
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const deviceId = "pl-bootstrap-recover-01";
  const token = "boot-recover-tok-001";
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({ enabled: true, browserToken: "" }, storage);
  let allowBootstrap = false;
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => {
      if (!allowBootstrap) {
        return { ok: false, error: "未授予权限。需要连接本机助手" };
      }
      return {
        ok: true,
        op: "relay.bootstrap",
        port: 47821,
        relayId,
        machineId: "plm-secret-never-in-status",
        browserToken: token,
        deviceId,
        authSeq: 1,
      };
    },
    fetchImpl: async (url) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      return new Response("not found", { status: 404 });
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });
  try {
    await client.connect();
    let status = await client.getStatus();
    assert.equal(status.bootstrapError, "native_permission_denied");
    assert.equal(status.daemonReachable, true);

    allowBootstrap = true;
    const retry = await client.connect({ forceBootstrap: true, forceReconnect: true });
    assert.equal(retry.ok, true);
    const ws = sockets[0];
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "boot-nonce-1" });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId,
      authSeq: 2,
      relayId,
      machineId: "plm-secret-never-in-status",
      serverHmac: await signWelcomeHmac(token, "boot-nonce-1", auth.clientNonce, relayId, deviceId),
    });
    await waitFor(() => client.isActiveAndConnected());
    status = await client.getStatus();
    assert.equal(status.bootstrapError, "");
    assert.equal(status.daemonReachable, true);
    assert.equal(Object.hasOwn(status, "machineId"), false);
    assert.equal(Object.hasOwn(status, "browserToken"), false);

    // Revocation clears bootstrapError and daemonReachable
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.RELAY_REVOKED, relayId, reason: "relay_revoked" });
    await waitFor(async () => (await client.getStatus()).state === "revoked");
    const revokedStatus = await client.getStatus();
    assert.equal(revokedStatus.bootstrapError, "");
    assert.equal(revokedStatus.daemonReachable, false);
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("connect() invokes tryNativeBootstrap only once on terminal permission/host errors (no double bootstrap stall)", async () => {
  const terminalCases = [
    {
      name: "native_permission_denied",
      reply: { ok: false, error: "未授予权限。需要连接本机助手" },
      expected: "native_permission_denied",
    },
    {
      name: "native_host_missing",
      reply: { ok: false, error: "未安装 Native Host，或 allowed_origins 对不上当前扩展 ID。" },
      expected: "native_host_missing",
    },
    {
      name: "native_host_outdated",
      reply: { ok: false, error: "未知 op：relay.bootstrap" },
      expected: "native_host_outdated",
    },
  ];

  for (const tc of terminalCases) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);
    let nativeCallCount = 0;
    let healthCallCount = 0;

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821, 47822],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => {
        nativeCallCount += 1;
        return tc.reply;
      },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) healthCallCount += 1;
        throw new Error("ECONNREFUSED");
      },
    });
    try {
      const res = await client.connect();
      assert.deepEqual(res, { ok: false, code: "daemon_unavailable" }, tc.name);
      assert.equal(nativeCallCount, 1, `${tc.name} must call nativeSend exactly ONCE (no Step 2 double stall)`);
      assert.equal(healthCallCount, 2, `${tc.name} still probes relay ports once`);
      const snap = await client.getStatus();
      assert.equal(snap.bootstrapError, tc.expected, tc.name);
      assert.equal(snap.daemonReachable, false, tc.name);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("pair() clears reconnectTimer, blocks concurrent connect/kick/onAlarm mid-flight so single-use codes cannot be burned, and re-arms reconnect on failure", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const relayId = "plr_host_pair_race_01";
  const singleUseCode = "ONCE8888";
  let codeConsumed = false;
  let daemonUp = false;
  let healthProbes = 0;
  let pairEnteredResolve;
  const pairEntered = new Promise((resolve) => { pairEnteredResolve = resolve; });
  let releasePairFetch;

  await saveRelayConfig({ enabled: true, browserToken: "" }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => ({ ok: false, error: "未安装 Native Host" }),
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        healthProbes += 1;
        if (!daemonUp) throw new Error("ECONNREFUSED");
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (target === "http://127.0.0.1:47821/v1/pair") {
        const body = JSON.parse(init.body);
        if (body.code === "FAILCODE") {
          return jsonResponse({ ok: false, code: "invalid_pair_credential" }, 401);
        }
        assert.equal(body.code, singleUseCode);
        if (codeConsumed) {
          return jsonResponse({ ok: false, code: "invalid_pair_credential" }, 401);
        }
        codeConsumed = true;
        pairEnteredResolve();
        await new Promise((resolve) => { releasePairFetch = resolve; });
        return jsonResponse({
          ok: true,
          port: 47821,
          relayId,
          deviceId: "pl-paired-safe-0001",
          browserToken: "paired-safe-token-001",
          authSeq: 1,
        });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  try {
    // 1. Initial connect fails with daemon_unavailable and arms reconnectTimer
    const firstConn = await client.connect();
    assert.deepEqual(firstConn, { ok: false, code: "daemon_unavailable" });
    assert.equal(timers.armed().length, 1, "reconnectTimer must be armed after daemon_unavailable");
    const armedBeforeFailPair = timers.armed()[0];

    // 2. Failed pair() while daemon_unavailable clears timer mid-flight and re-arms reconnectTimer in finally
    const failPair = await client.pair({ code: "FAILCODE" });
    assert.equal(failPair.ok, false);
    assert.equal(failPair.code, "daemon_unavailable");
    assert.equal(armedBeforeFailPair.armed, false, "previous reconnectTimer must have been cleared");
    assert.equal(timers.armed().length, 1, "finally must re-arm reconnectTimer after failed pair while daemon_unavailable");

    // 3. Daemon comes online; start pair() with a single-use code and stall mid-flight
    daemonUp = true;
    const armedBeforeSuccessPair = timers.armed()[0];
    const pairPromise = client.pair({ code: singleUseCode });

    // Immediately after invoking pair(), reconnectTimer is already cleared and concurrent triggers are blocked
    assert.equal(armedBeforeSuccessPair.armed, false, "pair() must clear reconnectTimer synchronously");
    assert.equal(timers.armed().length, 0);

    await pairEntered;
    healthProbes = 0;

    // Concurrent connect(), onAlarm(), kick(), and duplicate pair() must all be blocked while pairingInFlight
    assert.deepEqual(await client.connect(), { ok: false, code: "pairing_in_progress" });
    assert.deepEqual(await client.onAlarm({ name: RELAY_KEEPALIVE_ALARM }), { skipped: true, reason: "pairing_in_progress" });
    await client.kick();
    const dupPair = await client.pair({ code: "OTHER999" });
    assert.equal(dupPair.ok, false);
    assert.equal(dupPair.code, "pairing_in_progress");
    assert.equal(healthProbes, 0, "no background connect port scan while pairing is in flight");
    assert.equal(sockets.length, 0, "no WebSocket opened while pairing is in flight");

    // Release stalled /v1/pair -> pair() saves credentials, clears pairingInFlight, and connects cleanly
    releasePairFetch();
    const pairResult = await pairPromise;
    assert.equal(pairResult.ok, true);
    assert.equal(pairResult.deviceId, "pl-paired-safe-0001");
    assert.equal(pairResult.status.bootstrapError, "");
    assert.equal(pairResult.status.daemonReachable, true);
    assert.equal(sockets.length, 1, "post-pair forceReconnect must open WebSocket");
    const cfg = await loadRelayConfig(storage);
    assert.equal(cfg.browserToken, "paired-safe-token-001");
    assert.equal(cfg.enabled, true);
  } finally {
    releasePairFetch?.();
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("setEnabled(true) returns structured { ok: false, code: 'device_revoked', error } when revoked", async () => {
  const expectedError = "当前设备已被移除或撤销，请先点击「重新连接」后再启用本机中继。";

  // Case A: Persisted Relay revocation in RELAY_STATUS_STORAGE_KEY
  {
    const storage = createMemoryStorage();
    await storage.set(RELAY_STATUS_STORAGE_KEY, {
      revoked: true,
      revokedScope: "device",
      revokedReason: "device_revoked",
      deviceId: "pl-revoked-relay-01",
      state: "revoked",
      enabled: false,
    });
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      alarms: { async create() {}, async clear() {} },
    });
    const res = await client.setEnabled(true);
    assert.equal(res.ok, false);
    assert.equal(res.code, "device_revoked");
    assert.equal(res.error, expectedError);
    assert.equal(res.state, "revoked");
    assert.equal(res.enabled, false);
    assert.equal(res.bootstrapError, "");
    assert.equal(res.daemonReachable, false);
    assert.equal((await loadRelayConfig(storage)).enabled, false);
  }

  // Case B: Shared revocation in FLOW_RELEASE_STORAGE_KEYS.revokedState via pl.relay.setEnabled message
  {
    const storage = createMemoryStorage();
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.revokedState, {
      revoked: true,
      revokedDeviceId: "pl-revoked-shared-02",
      reason: "device_revoked",
    });
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      alarms: { async create() {}, async clear() {} },
    });
    const res = await client.handleMessage({ type: "pl.relay.setEnabled", enabled: true });
    assert.equal(res.ok, false);
    assert.equal(res.code, "device_revoked");
    assert.equal(res.error, expectedError);
    assert.equal((await loadRelayConfig(storage)).enabled, false);
    assert.equal(Object.hasOwn(res, "machineId"), false);
    assert.equal(Object.hasOwn(res, "browserToken"), false);
  }
});

test("pl.relay.connect forwards forceReconnect and forceBootstrap to retry immediately without waiting for backoff", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const relayId = "plr_host_msg_force_reconn";
  const deviceId = "pl-force-reconn-01";
  const token = "tok-force-reconn-01";
  let daemonUp = false;
  let bootstrapCalls = 0;

  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: token,
    authSeq: 1,
  }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => {
      bootstrapCalls += 1;
      return { ok: false, error: "未授予权限" };
    },
    fetchImpl: async (url) => {
      if (daemonUp && String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  try {
    // 1. Initial connect fails and arms reconnect backoff timer
    const first = await client.connect();
    assert.deepEqual(first, { ok: false, code: "daemon_unavailable" });
    assert.equal(timers.armed().length, 1);
    assert.equal(bootstrapCalls, 1);

    // 2. Daemon starts; pl.relay.connect with forceReconnect: true connects immediately without firing backoff timer
    daemonUp = true;
    const retryRes = await client.handleMessage({ type: "pl.relay.connect", forceReconnect: true });
    assert.deepEqual(retryRes, { ok: true, port: 47821 });
    assert.equal(sockets.length, 1);

    // Complete handshake so client is actively connected
    const ws1 = sockets[0];
    ws1.serverOpen();
    ws1.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "fr-nonce-1" });
    await waitFor(() => ws1.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const auth1 = ws1.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws1.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId,
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac(token, "fr-nonce-1", auth1.clientNonce, relayId, deviceId),
    });
    await waitFor(() => client.isActiveAndConnected());

    // 3. Without forceReconnect, pl.relay.connect returns alreadyConnected
    const noopRes = await client.handleMessage({ type: "pl.relay.connect" });
    assert.deepEqual(noopRes, { ok: true, alreadyConnected: true });
    assert.equal(sockets.length, 1);

    // 4. With forceReconnect: true (and forceBootstrap omitted), pl.relay.connect tears down ws1 and opens ws2
    const forcedRes = await client.handleMessage({ type: "pl.relay.connect", forceReconnect: true });
    assert.deepEqual(forcedRes, { ok: true, port: 47821 });
    assert.equal(ws1.closedWith?.reason, "force_reconnect");
    assert.equal(sockets.length, 2);
    assert.equal(bootstrapCalls, 1, "forceReconnect without forceBootstrap must not trigger bootstrap when token exists");

    // 5. With forceBootstrap: true + forceReconnect: true, bootstrap runs again immediately
    const forcedBootRes = await client.handleMessage({
      type: "pl.relay.connect",
      forceBootstrap: true,
      forceReconnect: true,
    });
    assert.deepEqual(forcedBootRes, { ok: true, port: 47821 });
    assert.equal(bootstrapCalls, 2);
    assert.equal(sockets.length, 3);
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("P1-1: forced connect/bootstrap is serialized against pair() across /v1/pair, saveRelayConfig, syncDeviceIdToStorage, and post-pair connect", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const relayId = "plr_host_pair_force_guard";
  const singleUseCode = "ONCE9999";
  let codeConsumed = false;
  let healthProbes = 0;
  let nativeCalls = 0;

  let pairEnteredResolve;
  const pairEntered = new Promise((resolve) => { pairEnteredResolve = resolve; });
  let releasePairFetch;

  let saveRelayEnteredResolve;
  const saveRelayEntered = new Promise((resolve) => { saveRelayEnteredResolve = resolve; });
  let releaseSaveRelay;

  let syncDeviceEnteredResolve;
  const syncDeviceEntered = new Promise((resolve) => { syncDeviceEnteredResolve = resolve; });
  let releaseSyncDevice;

  let wsCreateEnteredResolve;
  const wsCreateEntered = new Promise((resolve) => { wsCreateEnteredResolve = resolve; });
  let releaseWsCreate;

  const origSet = storage.set.bind(storage);
  let gatedRelayWrite = false;
  let gatedDeviceSync = false;
  storage.set = async (key, value) => {
    if (!gatedRelayWrite && key === RELAY_CONFIG_STORAGE_KEY && value?.browserToken === "paired-guard-tok-001") {
      gatedRelayWrite = true;
      saveRelayEnteredResolve();
      await new Promise((resolve) => { releaseSaveRelay = resolve; });
    }
    if (!gatedDeviceSync && key === FLOW_RELEASE_DEVICE_ID_KEY && value === "pl-paired-guard-0001") {
      gatedDeviceSync = true;
      syncDeviceEnteredResolve();
      await new Promise((resolve) => { releaseSyncDevice = resolve; });
    }
    return origSet(key, value);
  };

  await saveRelayConfig({ enabled: true, browserToken: "" }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => {
      nativeCalls += 1;
      return { ok: false, error: "未安装 Native Host" };
    },
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target === "http://127.0.0.1:47821/v1/health") {
        healthProbes += 1;
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      if (target === "http://127.0.0.1:47821/v1/pair") {
        const body = JSON.parse(init.body);
        assert.equal(body.code, singleUseCode);
        if (codeConsumed) {
          return jsonResponse({ ok: false, code: "invalid_pair_credential" }, 401);
        }
        codeConsumed = true;
        pairEnteredResolve();
        await new Promise((resolve) => { releasePairFetch = resolve; });
        return jsonResponse({
          ok: true,
          port: 47821,
          relayId,
          deviceId: "pl-paired-guard-0001",
          browserToken: "paired-guard-tok-001",
          authSeq: 1,
        });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: async () => {
      wsCreateEnteredResolve();
      await new Promise((resolve) => { releaseWsCreate = resolve; });
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  const assertForcedConnectBlocked = async (stage) => {
    const probesBefore = healthProbes;
    const nativeBefore = nativeCalls;
    const socketsBefore = sockets.length;

    assert.deepEqual(
      await client.handleMessage({ type: "pl.relay.connect", forceReconnect: true, forceBootstrap: true }),
      { ok: false, code: "pairing_in_progress" },
      `${stage}: pl.relay.connect must be blocked while pairing`,
    );
    assert.deepEqual(
      await client.connect({ forceReconnect: true, forceBootstrap: true }),
      { ok: false, code: "pairing_in_progress" },
      `${stage}: client.connect(forceReconnect, forceBootstrap) must be blocked while pairing`,
    );
    assert.deepEqual(
      await client.connect({ forceReconnect: true, fromPair: true }),
      { ok: false, code: "pairing_in_progress" },
      `${stage}: external caller must not bypass pairingInFlight via fromPair`,
    );
    assert.equal(nativeCalls, nativeBefore, `${stage}: nativeSend must not run`);
    assert.equal(healthProbes, probesBefore, `${stage}: health probe must not run`);
    assert.equal(sockets.length, socketsBefore, `${stage}: no socket may open`);
  };

  try {
    const pairPromise = client.pair({ code: singleUseCode });

    // Stage 1: stalled inside /v1/pair HTTP request
    await pairEntered;
    await assertForcedConnectBlocked("during /v1/pair");

    // Stage 2: stalled inside saveRelayConfig()
    releasePairFetch();
    await saveRelayEntered;
    await assertForcedConnectBlocked("during saveRelayConfig");

    // Stage 3: stalled inside syncDeviceIdToStorage()
    releaseSaveRelay();
    await syncDeviceEntered;
    await assertForcedConnectBlocked("during syncDeviceIdToStorage");

    // Stage 4: stalled inside post-pair connectInternal()
    releaseSyncDevice();
    await wsCreateEntered;
    await assertForcedConnectBlocked("during post-pair connect");

    // Release post-pair WS creation -> pair() completes and connects with the new token
    releaseWsCreate();
    const pairResult = await pairPromise;
    assert.equal(pairResult.ok, true);
    assert.equal(pairResult.deviceId, "pl-paired-guard-0001");
    assert.equal(sockets.length, 1);

    const ws = sockets[0];
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "pair-guard-nonce" });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    assert.equal(auth.deviceId, "pl-paired-guard-0001");
    assert.equal(auth.hmac, await hmacSha256Hex("paired-guard-tok-001", "pair-guard-nonce"));
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId: "pl-paired-guard-0001",
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac("paired-guard-tok-001", "pair-guard-nonce", auth.clientNonce, relayId, "pl-paired-guard-0001"),
    });
    await waitFor(() => client.isActiveAndConnected());

    // After pair() finishes, pairingInFlight is cleared and pl.relay.connect works normally
    assert.deepEqual(
      await client.handleMessage({ type: "pl.relay.connect" }),
      { ok: true, alreadyConnected: true },
    );
  } finally {
    releasePairFetch?.();
    releaseSaveRelay?.();
    releaseSyncDevice?.();
    releaseWsCreate?.();
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("P1-1: existing open socket closing synchronously or asynchronously before/during pair() does not cancel pairing or burn single-use code", async () => {
  const relayId = "plr_host_existing_sock_pair";

  for (const mode of ["sync-close", "async-close"]) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const oldDeviceId = `pl-old-${mode}-0001`;
    const newDeviceId = `pl-new-${mode}-0002`;
    const oldToken = `old-tok-${mode}`;
    const newToken = `new-tok-${mode}`;
    const pairCode = mode === "sync-close" ? "SYNC1111" : "ASYN2222";
    let codeConsumed = false;
    let pairEnteredResolve;
    const pairEntered = new Promise((resolve) => { pairEnteredResolve = resolve; });
    let releasePair;

    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, oldDeviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: oldToken,
      authSeq: 1,
    }, storage);

    const createAsyncCloseSocket = () => {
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
          if (ws.closedWith) return;
          ws.closedWith = { code, reason };
          ws.readyState = 2; // CLOSING; server/network emits close later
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
    };

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === "http://127.0.0.1:47821/v1/pair") {
          const body = JSON.parse(init.body);
          assert.equal(body.code, pairCode);
          assert.equal(codeConsumed, false, `${mode}: single-use pair code must not be consumed twice`);
          codeConsumed = true;
          pairEnteredResolve();
          await new Promise((resolve) => { releasePair = resolve; });
          return jsonResponse({
            ok: true,
            port: 47821,
            relayId,
            deviceId: newDeviceId,
            browserToken: newToken,
            authSeq: 1,
          });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = mode === "async-close" && sockets.length === 0
          ? createAsyncCloseSocket()
          : createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      // Establish an actively connected WS first
      assert.deepEqual(await client.connect(), { ok: true, port: 47821 });
      const ws1 = sockets[0];
      ws1.serverOpen();
      ws1.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: `n1-${mode}` });
      await waitFor(() => ws1.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth1 = ws1.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws1.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId: oldDeviceId,
        authSeq: 2,
        relayId,
        serverHmac: await signWelcomeHmac(oldToken, `n1-${mode}`, auth1.clientNonce, relayId, oldDeviceId),
      });
      await waitFor(() => client.isActiveAndConnected());

      // Start pair() while ws1 is open -> pair() closes ws1 cleanly with reason "pairing" before /v1/pair
      const pairPromise = client.pair({ code: pairCode });
      assert.deepEqual(ws1.closedWith, { code: 1000, reason: "pairing" }, `${mode}: old socket closed cleanly for pairing`);

      await pairEntered;
      if (mode === "async-close") {
        // Delayed close arrives from the old socket while /v1/pair is in flight
        ws1.serverClose(1006, "late_close_from_old_socket");
        await flushMicrotasks();
      }
      assert.equal(timers.armed().length, 0, `${mode}: old socket close must not arm reconnect timer during pair()`);

      releasePair();
      const pairRes = await pairPromise;
      assert.equal(pairRes.ok, true, `${mode}: pair() must succeed without cancellation`);
      assert.equal(pairRes.deviceId, newDeviceId, mode);
      assert.equal(sockets.length, 2, `${mode}: fresh socket must open after pairing`);

      const savedCfg = await loadRelayConfig(storage);
      assert.equal(savedCfg.browserToken, newToken, mode);
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), newDeviceId, mode);

      const ws2 = sockets[1];
      ws2.serverOpen();
      ws2.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: `n2-${mode}` });
      await waitFor(() => ws2.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth2 = ws2.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      assert.equal(auth2.deviceId, newDeviceId, mode);
      assert.equal(auth2.hmac, await hmacSha256Hex(newToken, `n2-${mode}`), mode);
    } finally {
      releasePair?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Also verify an in-flight connect() (connecting === true, socket === null) is cleanly cancelled by pair()
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    let healthEnteredResolve;
    const healthEntered = new Promise((resolve) => { healthEnteredResolve = resolve; });
    let releaseStalledHealth;
    let firstHealthStalled = false;

    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-inflight-old-01");
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: "inflight-old-tok",
      authSeq: 1,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47821/v1/health") {
          if (!firstHealthStalled) {
            firstHealthStalled = true;
            healthEnteredResolve();
            await new Promise((resolve) => { releaseStalledHealth = resolve; });
          }
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === "http://127.0.0.1:47821/v1/pair") {
          const body = JSON.parse(init.body);
          assert.equal(body.code, "MIDC3333");
          return jsonResponse({
            ok: true,
            port: 47821,
            relayId,
            deviceId: "pl-inflight-new-02",
            browserToken: "inflight-new-tok",
            authSeq: 1,
          });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const stalledConnect = client.connect();
      await healthEntered;

      const pairRes = await client.pair({ code: "MIDC3333" });
      assert.equal(pairRes.ok, true);
      assert.equal(pairRes.deviceId, "pl-inflight-new-02");
      assert.equal(sockets.length, 1);

      releaseStalledHealth();
      assert.deepEqual(await stalledConnect, { ok: false, code: "cancelled" });
      assert.equal(sockets.length, 1, "cancelled pre-pair connect must not open a second socket");
    } finally {
      releaseStalledHealth?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P1-1: failed pair() re-arms reconnectTimer for any retryable lastError, respects ALARM_RECONNECT_BLOCKERS, and arms backoff if post-pair connect fails", async () => {
  const relayId = "plr_host_pair_rearm";

  // Case A: lastError = "ws_closed_1006" -> failed pair() re-arms reconnectTimer
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-rearm-1006-01");
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: "tok-1006", authSeq: 1 }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        if (String(url).endsWith("/v1/pair")) return jsonResponse({ ok: false, code: "invalid_pair_credential" }, 401);
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    try {
      await client.connect();
      sockets[0].serverOpen();
      sockets[0].serverClose(1006, "");
      await flushMicrotasks();
      assert.equal((await client.getStatus()).lastError, "ws_closed_1006");
      assert.equal(timers.armed().length, 1);
      const firstTimer = timers.armed()[0];

      const failRes = await client.pair({ code: "BAD1006A" });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.code, "invalid_pair_credential");
      assert.equal(firstTimer.armed, false, "previous reconnectTimer cleared on pair() entry");
      assert.equal(timers.armed().length, 1, "finally must re-arm reconnectTimer for ws_closed_1006");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Case B: lastError = "handshake_timeout" -> failed pair() re-arms reconnectTimer
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-rearm-hs-01");
    await saveRelayConfig({ enabled: true, port: 47821, relayId, browserToken: "tok-hs", authSeq: 1 }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      handshakeTimeoutMs: 5_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        if (String(url).endsWith("/v1/pair")) throw new Error("network_down");
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    try {
      await client.connect();
      const hsTimer = timers.armed().find((t) => t.ms === 5_000);
      assert.ok(hsTimer, "handshake timer must be armed");
      timers.fire(hsTimer);
      await flushMicrotasks();
      assert.equal((await client.getStatus()).lastError, "handshake_timeout");
      assert.equal(timers.armed().length, 1);
      const beforePair = timers.armed()[0];

      const failRes = await client.pair({ code: "BADHSTMO" });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.code, "network");
      assert.equal(beforePair.armed, false);
      assert.equal(timers.armed().length, 1, "finally must re-arm reconnectTimer for handshake_timeout");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Case C: lastError = "pair_required" (in ALARM_RECONNECT_BLOCKERS) -> failed pair() does NOT arm reconnectTimer
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => ({ ok: false, error: "未安装 Native Host" }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        if (String(url).endsWith("/v1/pair")) return jsonResponse({ ok: false, code: "invalid_pair_credential" }, 401);
        throw new Error("ECONNREFUSED");
      },
    });
    try {
      assert.deepEqual(await client.connect(), { ok: false, code: "pair_required" });
      assert.equal((await client.getStatus()).lastError, "pair_required");
      assert.equal(timers.armed().length, 0);

      const failRes = await client.pair({ code: "BADREQ01" });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.code, "invalid_pair_credential");
      assert.equal(timers.armed().length, 0, "pair_required is in ALARM_RECONNECT_BLOCKERS and must not arm reconnect");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Case D: post-pair connectInternal fails while pairingInFlight is still true -> finally arms reconnectTimer
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    let healthHealthy = true;
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => ({ ok: false, error: "未安装 Native Host" }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          if (!healthHealthy) throw new Error("ECONNREFUSED");
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (String(url).endsWith("/v1/pair")) {
          // Daemon goes down right after issuing pair credentials, before post-pair connectInternal probes health
          healthHealthy = false;
          return jsonResponse({
            ok: true,
            port: 47821,
            relayId,
            deviceId: "pl-postpair-fail-01",
            browserToken: "tok-postpair-fail",
            authSeq: 1,
          });
        }
        throw new Error("ECONNREFUSED");
      },
    });
    try {
      const pairRes = await client.pair({ code: "POSTFAIL" });
      assert.equal(pairRes.ok, true);
      assert.equal(timers.armed().length, 1, "finally must arm reconnectTimer when post-pair connect fails");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P2-2: daemonReachable clears to false immediately on unexpected socket close in getStatus() and persisted storage", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const relayId = "plr_host_reachable_drop";
  const deviceId = "pl-reachable-drop-01";
  const token = "tok-reachable-drop-01";

  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: token,
    authSeq: 1,
  }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    fetchImpl: async (url) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      return new Response("not found", { status: 404 });
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  try {
    await client.connect();
    const ws = sockets[0];
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "reach-nonce-1" });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId,
      authSeq: 2,
      relayId,
      machineId: "plm-secret-drop-test",
      serverHmac: await signWelcomeHmac(token, "reach-nonce-1", auth.clientNonce, relayId, deviceId),
    });
    await waitFor(() => client.isActiveAndConnected());

    const onlineSnap = await client.getStatus();
    assert.equal(onlineSnap.connected, true);
    assert.equal(onlineSnap.daemonReachable, true);
    const persistedOnline = await storage.get(RELAY_STATUS_STORAGE_KEY);
    assert.equal(persistedOnline.daemonReachable, true);

    // Unexpected socket drop must immediately clear daemonReachable in both live status and persisted snapshot
    ws.serverClose(1006, "dropped");
    const droppedSnap = await client.getStatus();
    assert.equal(droppedSnap.connected, false);
    assert.equal(droppedSnap.daemonReachable, false);
    assert.equal(droppedSnap.state, "reconnecting");
    assert.equal(Object.hasOwn(droppedSnap, "machineId"), false);
    assert.equal(Object.hasOwn(droppedSnap, "browserToken"), false);

    await flushMicrotasks();
    const persistedDropped = await storage.get(RELAY_STATUS_STORAGE_KEY);
    assert.equal(persistedDropped.connected, false);
    assert.equal(persistedDropped.daemonReachable, false);
    assert.equal(Object.hasOwn(persistedDropped, "machineId"), false);
    assert.equal(Object.hasOwn(persistedDropped, "browserToken"), false);
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("P2-2: classifyBootstrapError separates OS EACCES/permission errors, missing host, outdated op, and explicit optional permission denial", async () => {
  const cases = [
    {
      name: "os-eacces-open",
      reply: { ok: false, error: "EACCES: permission denied, open '/tmp/relay.json'" },
      expected: "daemon_start_failed",
    },
    {
      name: "os-eacces-spawn",
      reply: { ok: false, error: "spawn node EACCES permission denied" },
      expected: "daemon_start_failed",
    },
    {
      name: "os-zh-file-permission",
      reply: { ok: false, error: "文件权限不足" },
      expected: "daemon_start_failed",
    },
    {
      name: "host-missing-with-permission-text",
      reply: { ok: false, error: "Specified native messaging host not found (permission denied)" },
      expected: "native_host_missing",
    },
    {
      name: "host-outdated-with-permission-text",
      reply: { ok: false, error: "unsupported op relay.bootstrap: permission" },
      expected: "native_host_outdated",
    },
    {
      name: "chrome-optional-permission-zh",
      reply: { ok: false, error: "未授予权限。需要连接本机助手" },
      expected: "native_permission_denied",
    },
    {
      name: "chrome-optional-permission-en",
      reply: { ok: false, error: "optional permission denied" },
      expected: "native_permission_denied",
    },
    {
      name: "chrome-nativemessaging-denied",
      reply: { ok: false, error: "User denied nativeMessaging" },
      expected: "native_permission_denied",
    },
  ];

  const relayId = "plr_host_bootstrap_precise";
  for (const tc of cases) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => tc.reply,
      fetchImpl: async (url) => {
        if (String(url) === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        throw new Error("ECONNREFUSED");
      },
    });
    try {
      const res = await client.connect();
      assert.deepEqual(res, { ok: false, code: "pair_required" }, tc.name);
      const snap = await client.getStatus();
      assert.equal(snap.bootstrapError, tc.expected, `${tc.name} live bootstrapError`);
      assert.equal(Object.hasOwn(snap, "machineId"), false, tc.name);
      assert.equal(Object.hasOwn(snap, "browserToken"), false, tc.name);

      const persisted = await storage.get(RELAY_STATUS_STORAGE_KEY);
      assert.equal(persisted.bootstrapError, tc.expected, `${tc.name} persisted bootstrapError`);
      assert.equal(Object.hasOwn(persisted, "machineId"), false, tc.name);
      assert.equal(Object.hasOwn(persisted, "browserToken"), false, tc.name);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P2-2: shared-only revocation (FLOW_RELEASE_STORAGE_KEYS.revokedState without RELAY_STATUS_STORAGE_KEY) renders full revoked snapshot in getStatus() and setEnabled(true)", async () => {
  const expectedError = "当前设备已被移除或撤销，请先点击「重新连接」后再启用本机中继。";

  for (const scenario of ["fresh-storage", "stale-enabled-config"]) {
    const storage = createMemoryStorage();
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.revokedState, {
      revoked: true,
      revokedDeviceId: `pl-shared-only-${scenario}`,
      reason: "device_revoked",
    });
    if (scenario === "stale-enabled-config") {
      await saveRelayConfig({
        enabled: true,
        port: 47821,
        relayId: "plr_host_stale_shared",
        browserToken: "stale-secret-token-must-not-leak",
        authSeq: 5,
      }, storage);
    }
    assert.equal(await storage.get(RELAY_STATUS_STORAGE_KEY), undefined, `${scenario}: no RELAY_STATUS_STORAGE_KEY`);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      alarms: { async create() {}, async clear() {} },
    });

    const assertRevokedSnapshot = (snap, label) => {
      assert.equal(snap.state, "revoked", `${label} state`);
      assert.equal(snap.revoked, true, `${label} revoked`);
      assert.equal(snap.revokedScope, "device", `${label} revokedScope`);
      assert.equal(snap.revokedReason, "device_revoked", `${label} revokedReason`);
      assert.equal(snap.mode, "revoked", `${label} mode`);
      assert.equal(snap.role, "direct", `${label} role`);
      assert.equal(snap.enabled, false, `${label} enabled`);
      assert.equal(snap.connected, false, `${label} connected`);
      assert.equal(snap.authenticated, false, `${label} authenticated`);
      assert.equal(snap.daemonReachable, false, `${label} daemonReachable`);
      assert.equal(snap.bootstrapError, "", `${label} bootstrapError`);
      assert.equal(snap.hasBrowserToken, false, `${label} hasBrowserToken`);
      assert.equal(snap.deviceId, `pl-shared-only-${scenario}`, `${label} deviceId`);
      assert.equal(Object.hasOwn(snap, "machineId"), false, `${label} no machineId`);
      assert.equal(Object.hasOwn(snap, "browserToken"), false, `${label} no browserToken`);
    };

    const statusSnap = await client.getStatus();
    assertRevokedSnapshot(statusSnap, `${scenario} getStatus`);

    const setEnabledRes = await client.setEnabled(true);
    assert.equal(setEnabledRes.ok, false, `${scenario} setEnabled ok`);
    assert.equal(setEnabledRes.code, "device_revoked", `${scenario} setEnabled code`);
    assert.equal(setEnabledRes.error, expectedError, `${scenario} setEnabled error`);
    assertRevokedSnapshot(setEnabledRes, `${scenario} setEnabled`);

    const msgRes = await client.handleMessage({ type: "pl.relay.setEnabled", enabled: true });
    assert.equal(msgRes.ok, false, `${scenario} pl.relay.setEnabled ok`);
    assert.equal(msgRes.code, "device_revoked", `${scenario} pl.relay.setEnabled code`);
    assert.equal(msgRes.error, expectedError, `${scenario} pl.relay.setEnabled error`);
    assertRevokedSnapshot(msgRes, `${scenario} pl.relay.setEnabled`);
  }

  // Active leader session sees shared-only revocation in getStatus(): role drops to "direct" and daemonReachable clears
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const relayId = "plr_host_shared_active_leader";
    const deviceId = "pl-shared-leader-01";
    const token = "tok-shared-leader-01";

    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: token,
      authSeq: 1,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        if (String(url) === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        return new Response("not found", { status: 404 });
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      await client.connect();
      const ws = sockets[0];
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "shared-rev-nonce" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId,
        authSeq: 2,
        relayId,
        machineId: "plm-secret-shared-leader",
        serverHmac: await signWelcomeHmac(token, "shared-rev-nonce", auth.clientNonce, relayId, deviceId),
      });
      await waitFor(() => client.isActiveAndConnected());
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
        relayId,
        mode: "relay_token",
        relayMode: "relay_token",
        isAuthLeader: true,
        browserCount: 2,
        scope: SCOPE_A,
        baseUrl: GATEWAY,
      });
      await waitFor(async () => (await client.getStatus()).role === "leader");

      // Write ONLY shared revocation (remove RELAY_STATUS_STORAGE_KEY to simulate shared-only state)
      await storage.remove(RELAY_STATUS_STORAGE_KEY);
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.revokedState, {
        revoked: true,
        revokedDeviceId: deviceId,
        reason: "device_revoked",
      });

      const snap = await client.getStatus();
      assert.equal(snap.state, "revoked");
      assert.equal(snap.revoked, true);
      assert.equal(snap.revokedScope, "device");
      assert.equal(snap.revokedReason, "device_revoked");
      assert.equal(snap.mode, "revoked");
      assert.equal(snap.role, "direct");
      assert.equal(snap.enabled, false);
      assert.equal(snap.connected, false);
      assert.equal(snap.daemonReachable, false);
      assert.equal(snap.bootstrapError, "");
      assert.equal(snap.hasBrowserToken, false);
      assert.equal(Object.hasOwn(snap, "machineId"), false);
      assert.equal(Object.hasOwn(snap, "browserToken"), false);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P1-1: pair() serializes against an already-started tryNativeBootstrap(), avoids overlapping daemon calls or stale credential overwrite, and blocks new nativeSend while pairingInFlight", async () => {
  const relayId = "plr_host_bootstrap_pair_serial";

  // Case 1: connect() starts tryNativeBootstrap() first (blocked on deferred nativeSend), then pair() starts
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const events = [];
    let nativeCalls = 0;
    let healthCalls = 0;
    let pairCalls = 0;

    let nativeEnteredResolve;
    const nativeEntered = new Promise((resolve) => { nativeEnteredResolve = resolve; });
    let releaseNative;

    let pairFetchEnteredResolve;
    const pairFetchEntered = new Promise((resolve) => { pairFetchEnteredResolve = resolve; });
    let releasePairFetch;

    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-before-boot-01");
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async (req) => {
        nativeCalls += 1;
        events.push(`native.start:${req.op}`);
        nativeEnteredResolve();
        await new Promise((resolve) => { releaseNative = resolve; });
        events.push("native.resolve");
        return {
          ok: true,
          op: "relay.bootstrap",
          port: 47821,
          relayId: "plr_host_stale_bootstrap",
          machineId: "plm-stale-bootstrap-secret",
          browserToken: "stale-bootstrap-token-must-not-win",
          deviceId: "pl-stale-bootstrap-99",
          authSeq: 1,
        };
      },
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47821/v1/health") {
          healthCalls += 1;
          events.push("fetch.health");
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === "http://127.0.0.1:47821/v1/pair") {
          pairCalls += 1;
          events.push("fetch.pair.start");
          const body = JSON.parse(init.body);
          assert.equal(body.code, "SERP1111");
          pairFetchEnteredResolve();
          await new Promise((resolve) => { releasePairFetch = resolve; });
          events.push("fetch.pair.resolve");
          return jsonResponse({
            ok: true,
            port: 47821,
            relayId,
            machineId: "plm-paired-winner",
            deviceId: "pl-paired-winner-01",
            browserToken: "paired-winner-token-01",
            authSeq: 1,
          });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const connectPromise = client.connect();
      await nativeEntered;
      assert.equal(nativeCalls, 1);

      const pairPromise = client.pair({ code: "SERP1111" });
      await flushMicrotasks();

      // While in-flight tryNativeBootstrap() is still pending, pair() MUST wait before probing /v1/health or /v1/pair
      assert.equal(healthCalls, 0, "pair() must wait for activeBootstrapPromise before calling /v1/health");
      assert.equal(pairCalls, 0, "pair() must wait for activeBootstrapPromise before calling /v1/pair");

      // Concurrent forced connect/bootstrap while pair() is waiting MUST NOT call nativeSend
      assert.deepEqual(
        await client.connect({ forceBootstrap: true, forceReconnect: true }),
        { ok: false, code: "pairing_in_progress" },
      );
      assert.equal(nativeCalls, 1, "no new nativeSend while pairingInFlight is true");

      // Settle the in-flight bootstrap -> pair() proceeds only AFTER bootstrap settles
      releaseNative();
      assert.deepEqual(await connectPromise, { ok: false, code: "cancelled" });
      await pairFetchEntered;
      assert.equal(healthCalls, 1);
      assert.equal(pairCalls, 1);
      assert.deepEqual(
        events.slice(0, 4),
        ["native.start:relay.bootstrap", "native.resolve", "fetch.health", "fetch.pair.start"],
        "daemon calls must be strictly serialized (bootstrap settles before /v1/health and /v1/pair)",
      );

      // Even while /v1/pair is in flight, no new nativeSend can run
      assert.deepEqual(
        await client.connect({ forceBootstrap: true, forceReconnect: true }),
        { ok: false, code: "pairing_in_progress" },
      );
      assert.equal(nativeCalls, 1);

      releasePairFetch();
      const pairRes = await pairPromise;
      assert.equal(pairRes.ok, true);
      assert.equal(pairRes.deviceId, "pl-paired-winner-01");
      assert.equal(pairRes.relayId, relayId);

      // Cancelled bootstrap must not overwrite paired credentials or machineId
      const savedCfg = await loadRelayConfig(storage);
      assert.equal(savedCfg.browserToken, "paired-winner-token-01");
      assert.equal(savedCfg.relayId, relayId);
      assert.equal(savedCfg.port, 47821);
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-paired-winner-01");
      assert.notEqual(client.getMachineId(), "plm-stale-bootstrap-secret");
      assert.equal(sockets.length, 1);
      assert.equal(nativeCalls, 1);

      const ws = sockets[0];
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "serp-nonce-1" });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      assert.equal(auth.deviceId, "pl-paired-winner-01");
      assert.equal(auth.hmac, await hmacSha256Hex("paired-winner-token-01", "serp-nonce-1"));
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId: "pl-paired-winner-01",
        authSeq: 2,
        relayId,
        machineId: "plm-paired-winner",
        serverHmac: await signWelcomeHmac("paired-winner-token-01", "serp-nonce-1", auth.clientNonce, relayId, "pl-paired-winner-01"),
      });
      await waitFor(() => client.isActiveAndConnected());
      assert.equal(client.getMachineId(), "plm-paired-winner");
    } finally {
      releaseNative?.();
      releasePairFetch?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Case 2: tryNativeBootstrap() paused BEFORE nativeSend (during getIdentity), then pair() starts -> nativeSend is never called;
  // also if post-pair connectInternal() fails health while pairingInFlight is still true, step 2 does NOT call nativeSend.
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    let nativeCalls = 0;
    let healthHealthy = true;

    let identityEnteredResolve;
    const identityEntered = new Promise((resolve) => { identityEnteredResolve = resolve; });
    let releaseIdentity;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: "pl-pre-native-01",
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-pre-native-01");
    await saveRelayConfig({ enabled: true, browserToken: "" }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      getIdentity: async () => {
        identityEnteredResolve();
        await new Promise((resolve) => { releaseIdentity = resolve; });
        return SCOPE_A;
      },
      nativeSend: async () => {
        nativeCalls += 1;
        return {
          ok: true,
          op: "relay.bootstrap",
          port: 47821,
          relayId,
          browserToken: "must-never-be-called",
          deviceId: "pl-never-01",
          authSeq: 1,
        };
      },
      fetchImpl: async (url) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47821/v1/health") {
          if (!healthHealthy) throw new Error("ECONNREFUSED");
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === "http://127.0.0.1:47821/v1/pair") {
          // Drop health right after pair succeeds so post-pair connectInternal enters step 2 while pairingInFlight === true
          healthHealthy = false;
          return jsonResponse({
            ok: true,
            port: 47821,
            relayId,
            deviceId: "pl-pre-native-paired-02",
            browserToken: "paired-pre-native-tok",
            authSeq: 1,
          });
        }
        throw new Error("ECONNREFUSED");
      },
    });

    try {
      const connectPromise = client.connect();
      await identityEntered;

      const pairPromise = client.pair({ code: "PRENAT02" });
      await flushMicrotasks();

      // Release identity probe while pairingInFlight is true -> tryNativeBootstrap must bail before calling nativeSend
      releaseIdentity();
      assert.deepEqual(await connectPromise, { ok: false, code: "cancelled" });
      const pairRes = await pairPromise;
      assert.equal(pairRes.ok, true);
      assert.equal(pairRes.deviceId, "pl-pre-native-paired-02");
      assert.equal(nativeCalls, 0, "nativeSend must never be called once pairingInFlight is true");
    } finally {
      releaseIdentity?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P1-2: preserveExistingToken=true never overwrites paired credentials when bootstrap returns a different relayId or saved relayId is empty, while forceBootstrap=true still enrolls", async () => {
  for (const scenario of [
    { name: "different-relayId", savedRelayId: "plr_host_paired_A", bootRelayId: "plr_host_other_B" },
    { name: "empty-saved-relayId", savedRelayId: "", bootRelayId: "plr_host_other_B" },
  ]) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const savedDeviceId = `pl-paired-keep-${scenario.name}`;
    const savedToken = `tok-paired-keep-${scenario.name}`;
    const savedPort = 47821;
    const savedAuthSeq = 9;
    let bootPortHealthy = false;
    let nativeCalls = 0;

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: savedDeviceId,
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, savedDeviceId);
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId, "pl-keep-unenrolled-marker");
    await saveRelayConfig({
      enabled: true,
      port: savedPort,
      relayId: scenario.savedRelayId,
      browserToken: savedToken,
      authSeq: savedAuthSeq,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [savedPort],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => {
        nativeCalls += 1;
        return {
          ok: true,
          op: "relay.bootstrap",
          port: 47829,
          relayId: scenario.bootRelayId,
          machineId: "plm-other-host-B",
          browserToken: "tok-other-host-B",
          deviceId: "pl-other-device-B",
          authSeq: 1,
        };
      },
      fetchImpl: async (url) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47829/v1/health" && bootPortHealthy) {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId: scenario.bootRelayId });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: (url) => {
        const ws = createMockWebSocket();
        ws.url = url;
        sockets.push(ws);
        return ws;
      },
    });

    try {
      // Ordinary retry (forceBootstrap: false): step 2 calls tryNativeBootstrap(..., { preserveExistingToken: true })
      const retryRes = await client.connect();
      assert.deepEqual(retryRes, { ok: false, code: "daemon_unavailable" }, scenario.name);
      assert.equal(nativeCalls, 1, `${scenario.name}: step 2 invoked native bootstrap`);

      const afterRetry = await loadRelayConfig(storage);
      assert.equal(afterRetry.browserToken, savedToken, `${scenario.name}: browserToken must be preserved`);
      assert.equal(afterRetry.relayId, scenario.savedRelayId, `${scenario.name}: relayId must be preserved`);
      assert.equal(afterRetry.authSeq, savedAuthSeq, `${scenario.name}: authSeq must be preserved`);
      assert.equal(afterRetry.port, savedPort, `${scenario.name}: port must be preserved`);
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), savedDeviceId, `${scenario.name}: deviceId must be preserved`);
      assert.equal(
        (await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId,
        savedDeviceId,
        `${scenario.name}: flow config deviceId must be preserved`,
      );
      assert.equal(
        await storage.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId),
        "pl-keep-unenrolled-marker",
        `${scenario.name}: localUnenrolledDeviceId must not be removed`,
      );
      assert.equal(client.getMachineId(), "", `${scenario.name}: memoryMachineId must not be mutated`);
      assert.equal(sockets.length, 0, `${scenario.name}: no socket opened to mismatched relay`);

      // Explicit forceBootstrap: true still performs normal enrollment and writes new credentials
      bootPortHealthy = true;
      const forcedRes = await client.connect({ forceBootstrap: true, forceReconnect: true });
      assert.deepEqual(forcedRes, { ok: true, port: 47829 }, `${scenario.name}: forceBootstrap connects to new relay`);
      assert.equal(nativeCalls, 2);

      const afterForce = await loadRelayConfig(storage);
      assert.equal(afterForce.browserToken, "tok-other-host-B", `${scenario.name}: forceBootstrap updates browserToken`);
      assert.equal(afterForce.relayId, scenario.bootRelayId, `${scenario.name}: forceBootstrap updates relayId`);
      assert.equal(afterForce.authSeq, 1, `${scenario.name}: forceBootstrap updates authSeq`);
      assert.equal(afterForce.port, 47829, `${scenario.name}: forceBootstrap updates port`);
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), "pl-other-device-B", `${scenario.name}: forceBootstrap updates deviceId`);
      assert.equal(
        await storage.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId),
        undefined,
        `${scenario.name}: forceBootstrap clears localUnenrolledDeviceId`,
      );
      assert.equal(client.getMachineId(), "plm-other-host-B", `${scenario.name}: forceBootstrap sets memoryMachineId`);
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0].url, "ws://127.0.0.1:47829/v1/ws");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Same relayId with preserveExistingToken=true still performs port-only update without overwriting token/authSeq/deviceId
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const relayId = "plr_host_same_relay";
    const savedDeviceId = "pl-same-relay-dev-01";
    const savedToken = "tok-same-relay-keep";
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, savedDeviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: savedToken,
      authSeq: 5,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      nativeSend: async () => ({
        ok: true,
        op: "relay.bootstrap",
        port: 47828,
        relayId,
        machineId: "plm-same-relay",
        browserToken: "tok-must-not-replace-same-relay",
        deviceId: "pl-must-not-replace-same-relay",
        authSeq: 1,
      }),
      fetchImpl: async (url) => {
        if (String(url) === "http://127.0.0.1:47828/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: (url) => {
        const ws = createMockWebSocket();
        ws.url = url;
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const res = await client.connect();
      assert.deepEqual(res, { ok: true, port: 47828 });
      const cfg = await loadRelayConfig(storage);
      assert.equal(cfg.port, 47828);
      assert.equal(cfg.browserToken, savedToken);
      assert.equal(cfg.relayId, relayId);
      assert.equal(cfg.authSeq, 5);
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), savedDeviceId);
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0].url, "ws://127.0.0.1:47828/v1/ws");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P1-3: pair() awaits pendingRevocation before closeConnection(), completes revocation persistence and credential clearing, and blocks /v1/pair", async () => {
  for (const frameType of [RELAY_MESSAGE_TYPES.DEVICE_REVOKED, RELAY_MESSAGE_TYPES.RELAY_REVOKED]) {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const relayId = `plr_host_pending_rev_${frameType}`;
    const deviceId = `pl-pending-rev-${frameType === RELAY_MESSAGE_TYPES.DEVICE_REVOKED ? "dev" : "rel"}`;
    const token = `tok-pending-rev-${frameType}`;
    let pairHttpCalls = 0;

    let gateArmed = false;
    let statusWriteEnteredResolve;
    const statusWriteEntered = new Promise((resolve) => { statusWriteEnteredResolve = resolve; });
    let releaseStatusWrite;

    const origSet = storage.set.bind(storage);
    storage.set = async (key, value) => {
      if (gateArmed && key === RELAY_STATUS_STORAGE_KEY && value?.browserCount === 3) {
        gateArmed = false;
        statusWriteEnteredResolve();
        await new Promise((resolve) => { releaseStatusWrite = resolve; });
      }
      return origSet(key, value);
    };

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId,
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId,
      browserToken: token,
      authSeq: 1,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        const target = String(url);
        if (target === "http://127.0.0.1:47821/v1/health") {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId });
        }
        if (target === "http://127.0.0.1:47821/v1/pair") {
          pairHttpCalls += 1;
          return jsonResponse({
            ok: true,
            port: 47821,
            relayId,
            deviceId: "pl-must-never-pair",
            browserToken: "tok-must-never-pair",
            authSeq: 1,
          });
        }
        return new Response("not found", { status: 404 });
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      assert.deepEqual(await client.connect(), { ok: true, port: 47821 }, frameType);
      const ws = sockets[0];
      ws.serverOpen();
      ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: `rev-nonce-${frameType}` });
      await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
      const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.WELCOME,
        deviceId,
        authSeq: 2,
        relayId,
        serverHmac: await signWelcomeHmac(token, `rev-nonce-${frameType}`, auth.clientNonce, relayId, deviceId),
      });
      await waitFor(() => client.isActiveAndConnected());

      // Stall lifecycleChain on an in-flight STATUS_UPDATE write so the revocation frame sits in pendingRevocation
      // before stopRevoked() runs and sets `revocation`.
      gateArmed = true;
      ws.serverSend({
        type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
        relayId,
        mode: "waiting",
        relayMode: "loopback",
        isAuthLeader: false,
        browserCount: 3,
      });
      await statusWriteEntered;

      const expectedReason = frameType === RELAY_MESSAGE_TYPES.DEVICE_REVOKED ? "device_revoked" : "relay_revoked";
      ws.serverSend({
        type: frameType,
        relayId,
        ...(frameType === RELAY_MESSAGE_TYPES.DEVICE_REVOKED ? { deviceId } : {}),
        reason: expectedReason,
      });
      await flushMicrotasks();

      // Call pair() immediately while pendingRevocation is queued behind the stalled lifecycle step
      const pairPromise = client.pair({ code: "REVBLK01" });
      await flushMicrotasks();

      // pair() MUST NOT have called closeConnection() or /v1/pair while pendingRevocation is in flight
      assert.equal(ws.closedWith, null, `${frameType}: pair() must await pendingRevocation before closeConnection()`);
      assert.equal(pairHttpCalls, 0, `${frameType}: pair() must not call /v1/pair while pendingRevocation is pending`);

      // Release the stalled lifecycle step so handleRevocation -> stopRevoked runs to completion
      releaseStatusWrite();
      const pairRes = await pairPromise;
      assert.deepEqual(pairRes, { ok: false, code: "device_revoked" }, `${frameType}: pair() must be blocked with device_revoked`);
      assert.equal(pairHttpCalls, 0, `${frameType}: /v1/pair must never be called`);
      assert.deepEqual(
        ws.closedWith,
        { code: 1000, reason: expectedReason },
        `${frameType}: socket closed by revocation, not pairing`,
      );

      // Revocation persistence and credential clearing must be fully completed
      const sharedRevoked = await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      assert.equal(sharedRevoked?.revoked, true, `${frameType}: shared revokedState persisted`);
      assert.equal(sharedRevoked?.revokedDeviceId, deviceId, `${frameType}: revokedDeviceId persisted`);

      const cfgAfter = await loadRelayConfig(storage);
      assert.equal(cfgAfter.enabled, false, `${frameType}: relay disabled after revocation`);
      assert.equal(cfgAfter.browserToken, "", `${frameType}: browserToken cleared after revocation`);
      assert.equal(cfgAfter.relayId, "", `${frameType}: relayId cleared after revocation`);
      assert.equal(cfgAfter.port, 0, `${frameType}: port cleared after revocation`);

      const status = await client.getStatus();
      assert.equal(status.state, "revoked", `${frameType}: live state is revoked`);
      assert.equal(status.revoked, true, `${frameType}: live revoked flag is true`);
      assert.equal(
        status.revokedScope,
        frameType === RELAY_MESSAGE_TYPES.DEVICE_REVOKED ? "device" : "relay",
        `${frameType}: revokedScope matches`,
      );
      assert.equal(timers.armed().length, 0, `${frameType}: no reconnect timers armed after revocation`);
    } finally {
      releaseStatusWrite?.();
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P2: pl.relay.refreshAuth awaits daemon STATUS_UPDATE ack before returning promoted leader status and degrades safely offline", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  const relayId = "plr_host_refresh_auth_ack";
  const deviceId = "pl-refresh-auth-01";
  const token = "tok-refresh-auth-01";
  let identityLoggedIn = false;

  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId,
  });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: token,
    authSeq: 1,
  }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    getIdentity: async () => (identityLoggedIn ? SCOPE_A : null),
    fetchImpl: async (url) => {
      if (String(url) === "http://127.0.0.1:47821/v1/health") {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      return new Response("not found", { status: 404 });
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  try {
    // 1. Offline / disconnected: refreshAuth safely returns status snapshot without throwing
    const offlineSnap = await client.handleMessage({ type: "pl.relay.refreshAuth" });
    assert.equal(offlineSnap.connected, false);
    assert.equal(offlineSnap.authenticated, false);
    assert.equal(offlineSnap.isAuthLeader, false);
    assert.equal(offlineSnap.role, "direct");

    // 2. Connect & authenticate initially logged out -> follower
    assert.deepEqual(await client.connect(), { ok: true, port: 47821 });
    const ws = sockets[0];
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "refresh-ack-nonce-1" });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE));
    const auth = ws.sent.find((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId,
      authSeq: 2,
      relayId,
      serverHmac: await signWelcomeHmac(token, "refresh-ack-nonce-1", auth.clientNonce, relayId, deviceId),
    });
    await waitFor(() => ws.sent.some((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT));

    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      relayId,
      mode: "waiting",
      relayMode: "loopback",
      isAuthLeader: false,
      paired: false,
      browserCount: 2,
      scope: null,
      baseUrl: "",
    });
    await waitFor(async () => (await client.getStatus()).role === "follower");
    const beforeRefresh = await client.getStatus();
    assert.equal(beforeRefresh.isAuthLeader, false);
    assert.equal(beforeRefresh.role, "follower");

    // 3. Gateway logs in; pl.relay.refreshAuth sends AUTH_REPORT with requestId and waits for matching STATUS_UPDATE ack
    identityLoggedIn = true;
    const reportsBefore = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length;
    let refreshSettled = false;
    const refreshPromise = client.handleMessage({ type: "pl.relay.refreshAuth" }).then((snap) => {
      refreshSettled = true;
      return snap;
    });

    await waitFor(() => ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length > reportsBefore);
    const refreshReport = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).at(-1);
    assert.ok(refreshReport.requestId, "refreshAuth AUTH_REPORT must carry requestId for awaitAck");
    assert.equal(refreshReport.loggedIn, true);
    assert.deepEqual(refreshReport.scope, SCOPE_A);
    assert.equal(refreshReport.baseUrl, GATEWAY);

    // Must still be pending before matching STATUS_UPDATE ack arrives (even after an unrelated STATUS_UPDATE)
    await flushMicrotasks();
    assert.equal(refreshSettled, false, "pl.relay.refreshAuth must await daemon ack before returning");
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      requestId: "unrelated_req_id",
      relayId,
      mode: "waiting",
      relayMode: "loopback",
      isAuthLeader: false,
      paired: false,
      browserCount: 2,
    });
    await flushMicrotasks();
    assert.equal(refreshSettled, false, "unrelated STATUS_UPDATE must not settle refreshAuth");

    // Send matching STATUS_UPDATE promoting this browser to AuthLeader
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
      requestId: refreshReport.requestId,
      relayId,
      mode: "relay_token",
      relayMode: "relay_token",
      isAuthLeader: true,
      paired: false,
      browserCount: 2,
      scope: SCOPE_A,
      baseUrl: GATEWAY,
    });

    const refreshedSnap = await refreshPromise;
    assert.equal(refreshedSnap.connected, true);
    assert.equal(refreshedSnap.authenticated, true);
    assert.equal(refreshedSnap.isAuthLeader, true);
    assert.equal(refreshedSnap.role, "leader");
    assert.equal(refreshedSnap.mode, "relay_token");
    assert.deepEqual(refreshedSnap.scope, SCOPE_A);
    assert.equal(refreshedSnap.baseUrl, GATEWAY);

    // 4. Mid-ack socket drop resolves safely to disconnected snapshot without throwing
    const reportsBeforeDrop = ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length;
    const droppedRefreshPromise = client.handleMessage({ type: "pl.relay.refreshAuth" });
    await waitFor(() => ws.sent.filter((m) => m.type === RELAY_MESSAGE_TYPES.AUTH_REPORT).length > reportsBeforeDrop);
    ws.serverClose(1006, "dropped_mid_refresh");
    const droppedSnap = await droppedRefreshPromise;
    assert.equal(droppedSnap.connected, false);
    assert.equal(droppedSnap.isAuthLeader, false);
    assert.equal(droppedSnap.role, "direct");
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("R3r4 P1: pair() preserves active bootstrap generation while awaiting it so native 410 device_revoked persists revocation and blocks /v1/pair", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  let pairFetchCalls = 0;
  let nativeEnteredResolve;
  const nativeEntered = new Promise((resolve) => { nativeEnteredResolve = resolve; });
  let releaseNative;

  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-revoked-during-boot-01");
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId: "plr_old_relay",
    browserToken: "old-token-must-be-cleared",
    authSeq: 2,
  }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => {
      nativeEnteredResolve();
      await new Promise((resolve) => { releaseNative = resolve; });
      return { ok: false, op: "relay.bootstrap", status: 410, code: "device_revoked", error: "device_revoked" };
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/pair")) {
        pairFetchCalls += 1;
        return jsonResponse({ ok: false, code: "invalid_pair_credential" }, 403);
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => createMockWebSocket(),
  });

  try {
    const connectPromise = client.connect({ forceBootstrap: true });
    await nativeEntered;

    const pairPromise = client.pair({ code: "REVK1234" });
    await flushMicrotasks();

    // Release native 410 device_revoked while pair() is awaiting activeBootstrapPromise.
    releaseNative();

    const [connectRes, pairRes] = await Promise.all([connectPromise, pairPromise]);
    assert.equal(connectRes.ok, false);
    assert.equal(connectRes.code, "device_revoked");
    assert.equal(pairRes.ok, false);
    assert.equal(pairRes.code, "device_revoked");
    assert.equal(pairFetchCalls, 0, "pair() must NOT call /v1/pair after in-flight bootstrap receives 410 device_revoked");

    const snap = await client.getStatus();
    assert.equal(snap.state, "revoked");
    assert.equal(snap.revoked, true);
    assert.equal(snap.hasBrowserToken, false);
    const saved = await loadRelayConfig(storage);
    assert.equal(saved.browserToken, "", "old browserToken must be wiped on native 410 revocation");
    assert.equal(timers.armed().length, 0, "no reconnect timer may remain scheduled after revocation");
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("R3r5 P1: setEnabled(false) while pair() awaits in-flight bootstrap cancels pairing and keeps relay disabled", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  let pairFetchCalls = 0;
  let nativeEnteredResolve;
  const nativeEntered = new Promise((resolve) => { nativeEnteredResolve = resolve; });
  let releaseNative;

  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-disable-during-boot-01");
  await saveRelayConfig({ enabled: true, browserToken: "" }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => {
      nativeEnteredResolve();
      await new Promise((resolve) => { releaseNative = resolve; });
      return { ok: false, op: "relay.bootstrap", error: "daemon failed to start" };
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/health")) {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_disable_test" });
      }
      if (String(url).endsWith("/v1/pair")) {
        pairFetchCalls += 1;
        return jsonResponse({
          ok: true,
          port: 47821,
          relayId: "plr_host_disable_test",
          deviceId: "pl-must-not-pair-01",
          browserToken: "must-not-save-token",
          authSeq: 1,
        });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => createMockWebSocket(),
  });

  try {
    const connectPromise = client.connect();
    await nativeEntered;

    const pairPromise = client.pair({ code: "DISB1234" });
    await flushMicrotasks();

    // Disable relay completely while pair() is waiting for the in-flight bootstrap.
    const disabledSnap = await client.setEnabled(false);
    assert.equal(disabledSnap.enabled, false);
    assert.equal(disabledSnap.state, "disabled");

    // Release bootstrap with a non-revocation error; pair() must cancel and NOT call /v1/pair.
    releaseNative();
    const [connectRes, pairRes] = await Promise.all([connectPromise, pairPromise]);
    assert.equal(connectRes.ok, false);
    assert.equal(pairRes.ok, false);
    assert.equal(pairRes.code, "cancelled");
    assert.equal(pairFetchCalls, 0, "pair() must NOT call /v1/pair after intervening setEnabled(false)");

    const saved = await loadRelayConfig(storage);
    assert.equal(saved.enabled, false);
    assert.equal(saved.browserToken, "");
    const snap = await client.getStatus();
    assert.equal(snap.enabled, false);
    assert.equal(snap.state, "disabled");
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("R3r6 P1: setEnabled(false) started with pending storage read cancels pair() even when bootstrap settles before storage read completes", async () => {
  const baseStorage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  let pairFetchCalls = 0;
  let holdConfigGet = false;
  let configGetEnteredResolve;
  const configGetEntered = new Promise((resolve) => { configGetEnteredResolve = resolve; });
  let releaseConfigGet;

  const storage = {
    async get(key) {
      if (holdConfigGet && key === RELAY_CONFIG_STORAGE_KEY) {
        holdConfigGet = false;
        configGetEnteredResolve();
        await new Promise((resolve) => { releaseConfigGet = resolve; });
      }
      return baseStorage.get(key);
    },
    set: (key, value) => baseStorage.set(key, value),
    remove: (key) => baseStorage.remove(key),
  };

  let nativeEnteredResolve;
  const nativeEntered = new Promise((resolve) => { nativeEnteredResolve = resolve; });
  let releaseNative;

  await baseStorage.set(FLOW_RELEASE_DEVICE_ID_KEY, "pl-disable-pending-read-01");
  await saveRelayConfig({ enabled: true, browserToken: "" }, baseStorage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    nativeSend: async () => {
      nativeEnteredResolve();
      await new Promise((resolve) => { releaseNative = resolve; });
      return { ok: false, op: "relay.bootstrap", error: "daemon failed to start" };
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/health")) {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_host_disable_pending" });
      }
      if (String(url).endsWith("/v1/pair")) {
        pairFetchCalls += 1;
        releaseConfigGet?.();
        return jsonResponse({ ok: false, code: "unexpected_pair_call" }, 500);
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => createMockWebSocket(),
  });

  try {
    const connectPromise = client.connect();
    await nativeEntered;

    const pairPromise = client.pair({ code: "PEND1234" });
    await flushMicrotasks();

    // Start setEnabled(false) while storage.get for saveRelayConfig is suspended.
    holdConfigGet = true;
    const disablePromise = client.setEnabled(false);
    await configGetEntered;

    // Bootstrap settles BEFORE setEnabled(false)'s storage read completes!
    releaseNative();
    const [connectRes, pairRes] = await Promise.all([connectPromise, pairPromise]);
    assert.equal(connectRes.ok, false);
    assert.equal(pairRes.ok, false);
    assert.equal(pairRes.code, "cancelled");
    assert.equal(pairFetchCalls, 0, "pair() must NOT POST /v1/pair while setEnabled(false) has pending storage read");

    releaseConfigGet();
    const disabledSnap = await disablePromise;
    assert.equal(disabledSnap.enabled, false);
    assert.equal(disabledSnap.state, "disabled");

    const saved = await loadRelayConfig(baseStorage);
    assert.equal(saved.enabled, false);
    assert.equal(saved.browserToken, "");
  } finally {
    releaseConfigGet?.();
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("R3r7 P1/P2: setEnabled(false) survives rolled-back tentative revocation and publishes updated preferredLeader atomically", async () => {
  // Part A: setEnabled(false) during a tentative revocation that rolls back still disables relay
  {
    const storage = createMemoryStorage();
    const timers = createFakeTimerHarness();
    const sockets = [];
    const oldId = "pl-old-tentative-01";
    const newId = "pl-newer-device-02";

    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: oldId });
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, oldId);
    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId: "plr_tentative_host",
      browserToken: "tok-tentative-old",
      authSeq: 1,
      preferredLeader: true,
    }, storage);

    let releaseLock;
    const lockGate = new Promise((resolve) => { releaseLock = resolve; });
    let lockEntered = false;
    const heldLock = withFlowReleaseDeviceLock(async () => {
      lockEntered = true;
      await lockGate;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(lockEntered, true);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/health")) {
          return jsonResponse({ ok: true, protocolVersion: 1, relayId: "plr_tentative_host" });
        }
        throw new Error("ECONNREFUSED");
      },
      createWebSocket: () => {
        const ws = createMockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const revPromise = client.onDeviceRevoked({ deviceId: oldId, reason: "device_revoked", scope: "device" });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Newer device replaces oldId while stopRevoked is waiting on the shared lock so it will roll back.
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: newId });
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.deviceId, newId);

      // User disables relay while the tentative revocation is still in flight.
      const disablePromise = client.handleMessage({ type: "pl.relay.setEnabled", enabled: false, preferredLeader: false });
      await flushMicrotasks();

      // Release lock so tentative revocation rolls back -> setEnabled(false) must proceed and disable relay!
      releaseLock();
      await heldLock;
      await revPromise;
      const disabledSnap = await disablePromise;
      assert.equal(disabledSnap.enabled, false);
      assert.equal(disabledSnap.state, "disabled");
      assert.equal(disabledSnap.preferredLeader, false);

      const saved = await loadRelayConfig(storage);
      assert.equal(saved.enabled, false);
      assert.equal(saved.preferredLeader, false);

      const storedStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
      assert.equal(storedStatus.enabled, false);
      assert.equal(storedStatus.preferredLeader, false);

      await client.kick();
      assert.equal(sockets.length, 0, "kick() must NOT open a socket after setEnabled(false)");
    } finally {
      releaseLock?.();
      await heldLock.catch(() => {});
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Part B: setEnabled(false, { preferredLeader }) persists preferredLeader BEFORE publishing status snapshot / onStatusChange
  {
    const storage = createMemoryStorage();
    const published = [];
    await saveRelayConfig({ enabled: true, preferredLeader: true }, storage);
    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      alarms: { async create() {}, async clear() {} },
      onStatusChange: (snap) => published.push(snap),
    });

    try {
      const snap = await client.setEnabled(false, { preferredLeader: false });
      assert.equal(snap.enabled, false);
      assert.equal(snap.preferredLeader, false);
      const storedStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
      assert.equal(storedStatus.preferredLeader, false, "persisted status snapshot must reflect updated preferredLeader");
      assert.equal(published.at(-1)?.preferredLeader, false, "onStatusChange must reflect updated preferredLeader");
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }
});

test("P1: setEnabled(false, { ifDisconnected: true }) preserves a connected relay and disables a disconnected one", async () => {
  const relayId = "plr_host_if_disconnected";
  const deviceId = "pl-if-disconnected-01";
  const token = "secret-if-disconnected-token";
  const storage = createMemoryStorage();
  const timers = createFakeTimerHarness();
  const sockets = [];
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId,
    deviceName: "IfDisconnected",
  });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId,
    browserToken: token,
    authSeq: 5,
  }, storage);
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    alarms: { async create() {}, async clear() {} },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/health")) {
        return jsonResponse({ ok: true, protocolVersion: 1, relayId });
      }
      throw new Error("ECONNREFUSED");
    },
    createWebSocket: () => {
      const ws = createMockWebSocket();
      sockets.push(ws);
      return ws;
    },
  });

  try {
    await client.connect();
    const ws = sockets[0];
    ws.serverOpen();
    ws.serverSend({ type: RELAY_MESSAGE_TYPES.AUTH_CHALLENGE, nonce: "srv-nonce-ifdisc" });
    await flushMicrotasks();
    const auth = ws.sent.find((message) => message.type === RELAY_MESSAGE_TYPES.AUTH_RESPONSE);
    ws.serverSend({
      type: RELAY_MESSAGE_TYPES.WELCOME,
      deviceId,
      authSeq: 6,
      relayId,
      serverHmac: await signWelcomeHmac(token, "srv-nonce-ifdisc", auth.clientNonce, relayId, deviceId),
    });
    await flushMicrotasks();
    assert.equal((await client.getStatus()).connected, true);

    const kept = await client.setEnabled(false, { ifDisconnected: true });
    assert.equal(kept.enabled, true);
    assert.equal(kept.connected, true);
    assert.equal(ws.readyState, 1);
    assert.equal((await loadRelayConfig(storage)).enabled, true);

    const keptViaMessage = await client.handleMessage({
      type: "pl.relay.setEnabled",
      enabled: false,
      ifDisconnected: true,
    });
    assert.equal(keptViaMessage.enabled, true);
    assert.equal(keptViaMessage.connected, true);
    assert.equal(ws.readyState, 1);
    assert.equal((await loadRelayConfig(storage)).enabled, true);

    const disabled = await client.handleMessage({ type: "pl.relay.setEnabled", enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.connected, false);
    assert.equal((await loadRelayConfig(storage)).enabled, false);
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }

  const offlineStorage = createMemoryStorage();
  await saveRelayConfig({
    enabled: true,
    port: 47821,
    relayId: "plr_host_offline",
    browserToken: "offline-token",
    authSeq: 1,
  }, offlineStorage);
  const offline = createRelayClient({
    storage: offlineStorage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    alarms: { async create() {}, async clear() {} },
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    createWebSocket: () => createMockWebSocket(),
  });
  try {
    const direct = await offline.setEnabled(false, { ifDisconnected: true });
    assert.equal(direct.enabled, false);
    assert.equal(direct.connected, false);
    assert.equal((await loadRelayConfig(offlineStorage)).enabled, false);

    await saveRelayConfig({
      enabled: true,
      port: 47821,
      relayId: "plr_host_offline",
      browserToken: "offline-token",
      authSeq: 1,
    }, offlineStorage);
    const viaMessage = await offline.handleMessage({
      type: "pl.relay.setEnabled",
      enabled: false,
      ifDisconnected: true,
    });
    assert.equal(viaMessage.enabled, false);
    assert.equal(viaMessage.connected, false);
    assert.equal((await loadRelayConfig(offlineStorage)).enabled, false);
  } finally {
    await offline.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("bundled relay initializes once and respects saved preferences on upgrade", async () => {
  for (const enabled of [undefined, false, true]) {
    const storage = createMemoryStorage();
    if (enabled !== undefined) await saveRelayConfig({ enabled }, storage);
    const client = createRelayClient({ storage, sessionStorage: createMemoryStorage() });
    await client.migrateDefaultDirect({ bundledRelay: true });
    assert.equal((await loadRelayConfig(storage)).enabled, enabled ?? true);
    await saveRelayConfig({ enabled: false }, storage);
    const restarted = createRelayClient({ storage, sessionStorage: createMemoryStorage() });
    await restarted.migrateDefaultDirect({ bundledRelay: true });
    assert.equal((await loadRelayConfig(storage)).enabled, false);
  }
});

test("migrateDefaultDirect disables legacy relay once, wakes direct polling, and preserves later opt-in", async () => {
  const storage = createMemoryStorage();
  const pollerEvents = [];
  await saveRelayConfig({
    enabled: true,
    preferredLeader: true,
    port: 47821,
    relayId: "plr_host_legacy",
    browserToken: "legacy-token",
    authSeq: 2,
  }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    alarms: { async create() {}, async clear() {} },
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    createWebSocket: () => createMockWebSocket(),
    flowTasks: {
      onRelayStateChanged(event) {
        pollerEvents.push(event);
      },
    },
  });

  try {
    const first = await client.migrateDefaultDirect();
    assert.deepEqual(first, { migrated: true, disabledRelay: true });
    assert.equal(await storage.get(RELAY_DEFAULT_DIRECT_MIGRATION_KEY), true);
    const afterFirst = await loadRelayConfig(storage);
    assert.equal(afterFirst.enabled, false);
    assert.equal(afterFirst.preferredLeader, false);
    assert.equal(pollerEvents.some((ev) => ev?.aggregating === false), true);

    const second = await client.migrateDefaultDirect();
    assert.deepEqual(second, { migrated: false, disabledRelay: false });

    // User explicitly opts back into local relay later; a fresh client (SW restart) must keep it enabled.
    await client.setEnabled(true);
    assert.equal((await loadRelayConfig(storage)).enabled, true);

    const restarted = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
      createWebSocket: () => createMockWebSocket(),
    });
    try {
      const third = await restarted.migrateDefaultDirect();
      assert.deepEqual(third, { migrated: false, disabledRelay: false });
      assert.equal((await loadRelayConfig(storage)).enabled, true);
    } finally {
      await restarted.disconnect({ keepEnabled: true }).catch(() => {});
    }
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("relay->direct switch rotates deviceId without revokedState and cold-wake disabled relay avoids storage/poller churn", async () => {
  // Part A: migrateDefaultDirect rotates deviceId for a previously paired relay device
  {
    const storage = createMemoryStorage();
    const oldDeviceId = "pl-paired-relay-device-01";
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl: GATEWAY,
      deviceId: oldDeviceId,
      deviceGeneration: 3,
    });
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, oldDeviceId);
    await saveRelayConfig({
      enabled: true,
      preferredLeader: true,
      port: 47821,
      relayId: "plr_host_paired_01",
      browserToken: "paired-token-01",
      authSeq: 4,
    }, storage);

    const client = createRelayClient({
      storage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      alarms: { async create() {}, async clear() {} },
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
      createWebSocket: () => createMockWebSocket(),
    });
    try {
      const migrated = await client.migrateDefaultDirect();
      assert.deepEqual(migrated, { migrated: true, disabledRelay: true });
      const flowCfg = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
      assert.match(flowCfg.deviceId, /^pl-/);
      assert.notEqual(flowCfg.deviceId, oldDeviceId);
      assert.equal(flowCfg.deviceGeneration, 4);
      assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), flowCfg.deviceId);
      assert.equal(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState), undefined);
      // Intentional relay->direct rotation hands the old row to the server for supersede.
      assert.equal(await storage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), oldDeviceId);

      // Calling setEnabled(false) again while already disabled must NOT rotate a second time.
      const rotatedOnceId = flowCfg.deviceId;
      await client.setEnabled(false);
      assert.equal((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).deviceId, rotatedOnceId);
    } finally {
      await client.disconnect({ keepEnabled: false }).catch(() => {});
    }
  }

  // Part B: Cold-wake onConfigChanged & redundant disconnect({ keepEnabled: false }) cause zero storage/poller churn when already disabled
  {
    const baseStorage = createMemoryStorage();
    await saveRelayConfig({ enabled: false, preferredLeader: false }, baseStorage);
    await baseStorage.set(RELAY_STATUS_STORAGE_KEY, {
      enabled: false,
      connected: false,
      state: "disabled",
      role: "direct",
      mode: "direct",
      browserCount: 0,
    });
    const writes = [];
    const trackedStorage = {
      get: (key) => baseStorage.get(key),
      set: async (key, value) => {
        writes.push(key);
        await baseStorage.set(key, value);
      },
      remove: async (key) => {
        writes.push(`remove:${key}`);
        await baseStorage.remove(key);
      },
    };
    const pollerEvents = [];
    const client = createRelayClient({
      storage: trackedStorage,
      sessionStorage: createMemoryStorage(),
      ports: [47821],
      alarms: { async create() {}, async clear() {} },
      flowTasks: {
        onRelayStateChanged(event) {
          pollerEvents.push(event);
        },
      },
    });
    const snap1 = await client.onConfigChanged();
    assert.equal(snap1.enabled, false);
    assert.equal(snap1.state, "disabled");
    assert.deepEqual(writes, []);
    assert.deepEqual(pollerEvents, []);

    const snap2 = await client.disconnect({ keepEnabled: false });
    assert.equal(snap2.enabled, false);
    assert.equal(snap2.state, "disabled");
    assert.deepEqual(writes, []);
    assert.deepEqual(pollerEvents, []);
  }
});

test("migrateDefaultDirect already in Direct Mode clears stale relay credentials without rotating deviceId", async () => {
  const storage = createMemoryStorage();
  const deviceId = "pl-already-direct-device-01";
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: GATEWAY,
    deviceId,
    deviceGeneration: 2,
  });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
  await saveRelayConfig({
    enabled: false,
    preferredLeader: false,
    port: 47821,
    relayId: "plr_stale_relay_01",
    browserToken: "stale-browser-token-01",
    authSeq: 3,
  }, storage);

  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [47821],
    alarms: { async create() {}, async clear() {} },
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    createWebSocket: () => createMockWebSocket(),
  });
  try {
    const migrated = await client.migrateDefaultDirect();
    assert.deepEqual(migrated, { migrated: true, disabledRelay: false });
    const flowCfg = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
    assert.equal(flowCfg.deviceId, deviceId, "already-direct device keeps its deviceId");
    assert.equal(flowCfg.deviceGeneration, 2);
    assert.equal(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), deviceId);
    assert.equal(await storage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), undefined);
    const relayCfg = await loadRelayConfig(storage);
    assert.equal(relayCfg.enabled, false);
    assert.equal(relayCfg.relayId, "");
    assert.equal(relayCfg.browserToken, "");
    assert.equal(relayCfg.authSeq, 0);
    assert.equal(await storage.get(RELAY_DEFAULT_DIRECT_MIGRATION_KEY), true);
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("rotateDeviceIdForDirect records pendingReplacedDeviceId and keeps the earliest unacknowledged id", async () => {
  const storage = createMemoryStorage();
  // No previous device: nothing to supersede.
  const fresh = await rotateDeviceIdForDirect({ storage });
  assert.equal(fresh.rotated, true);
  assert.equal(fresh.previousDeviceId, "");
  assert.equal(await storage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), undefined);

  const oldId = "pl-rotate-old-01";
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { enabled: true, baseUrl: GATEWAY, deviceId: oldId, deviceGeneration: 1 });
  await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, oldId);
  const first = await rotateDeviceIdForDirect({ storage });
  assert.equal(first.rotated, true);
  assert.equal(first.previousDeviceId, oldId);
  assert.notEqual(first.deviceId, oldId);
  assert.equal(await storage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), oldId);

  // The intermediate id never reached the server, so the original row stays the one to supersede.
  const second = await rotateDeviceIdForDirect({ storage });
  assert.equal(second.rotated, true);
  assert.equal(second.previousDeviceId, first.deviceId);
  assert.equal(await storage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), oldId);

  // Once the poller acknowledges (clears) the key, the next rotation records the current id.
  await storage.remove(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY);
  const third = await rotateDeviceIdForDirect({ storage });
  assert.equal(await storage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), second.deviceId);
  assert.equal(third.previousDeviceId, second.deviceId);

  // A revoked device never rotates and never writes the key.
  const revokedStorage = createMemoryStorage();
  await revokedStorage.set(FLOW_RELEASE_STORAGE_KEYS.revokedState, { revoked: true, revokedDeviceId: "pl-revoked-01" });
  const refused = await rotateDeviceIdForDirect({ storage: revokedStorage });
  assert.equal(refused.rotated, false);
  assert.equal(await revokedStorage.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), undefined);
});

for (const [label, serverRemoval, expectPending] of [
  ["remote row left behind (remoteRemoved=false)", { outcome: "offline", remoteRemoved: false, httpStatus: null, message: "offline" }, true],
  ["remote row already deleted (remoteRemoved=true)", { outcome: "deleted", remoteRemoved: true, httpStatus: 200, message: "" }, false],
  ["server-side revocation without removal receipt", null, false],
]) {
  for (const entry of ["reconnectDevice", "connectGateway"]) {
    test(`${entry} revoked recovery persists pendingReplacedDeviceId only when ${label}`, async (t) => {
      const backing = new Map();
      const local = {
        async get(keys) {
          if (keys == null) return Object.fromEntries(backing);
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
          const out = {};
          for (const k of list) if (backing.has(k)) out[k] = backing.get(k);
          return out;
        },
        async set(obj) { for (const [k, v] of Object.entries(obj || {})) backing.set(k, v); },
        async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) backing.delete(k); },
      };
      const revokedId = "pl-revoked-before-reconnect";
      await local.set({
        [FLOW_RELEASE_STORAGE_KEYS.config]: {
          enabled: true,
          baseUrl: GATEWAY,
          deviceGeneration: 4,
          trustedPublicKeys: { "key-1": "MCowBQYDK2VwAyEAfixturefixturefixturefixturefixturefixture=" },
        },
        [FLOW_RELEASE_STORAGE_KEYS.revokedState]: {
          revoked: true,
          revokedDeviceId: revokedId,
          reason: "device_removed",
          gatewayBase: GATEWAY,
          ...(serverRemoval ? { serverRemoval } : {}),
        },
      });
      const prevChrome = globalThis.chrome;
      const prevFetch = globalThis.fetch;
      globalThis.chrome = {
        runtime: {
          id: EXT_ID,
          getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
          getManifest: () => ({ version: "0.12.32" }),
          sendMessage: async () => ({ ok: true }),
        },
        storage: { local },
        permissions: { contains: async () => true, request: async () => true },
      };
      globalThis.fetch = async (url) => {
        if (String(url).endsWith("flow-release-defaults.json")) return jsonResponse({}, 404);
        throw new Error(`unexpected fetch: ${url}`);
      };
      t.after(() => {
        globalThis.chrome = prevChrome;
        globalThis.fetch = prevFetch;
      });

      const flow = await createSidepanelFlowRelease();
      const result = entry === "reconnectDevice"
        ? await flow.reconnectDevice({ baseUrl: GATEWAY })
        : await flow.connectGateway({ baseUrl: GATEWAY, fetchKeys: false, signingKeys: { "key-1": "MCowBQYDK2VwAyEAfixturefixturefixturefixturefixturefixture=" } });
      assert.equal(result.ok, true, JSON.stringify(result));
      const newId = backing.get(FLOW_RELEASE_DEVICE_ID_KEY);
      assert.match(newId, /^pl-/);
      assert.notEqual(newId, revokedId);
      assert.equal(backing.has(FLOW_RELEASE_STORAGE_KEYS.revokedState), false);
      if (expectPending) {
        assert.equal(backing.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), revokedId);
      } else {
        assert.equal(backing.has(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), false);
      }
    });
  }
}
