/**
 * Cross-process Phase 2 relay E2E.
 *
 * Starts a real local mock ai-agent-node, a real `native/relay-daemon.mjs`
 * child process, and two extension clients (`extension/lib/relay/client.js`)
 * whose WebSocket is `connectWebSocket` from `native/relay-ws.mjs`.
 *
 * Browser A is the logged-in leader. Browser B is a zero-login AdsPower
 * follower joined with a pairing code. A second account proves 4-tuple isolation.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { createMemoryStorage } from "../extension/lib/flow-release/cache.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../extension/lib/flow-release/contract.js";
import { encodeBase64, hashPayload } from "../extension/lib/flow-release/verify.js";
import { FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_DEVICE_NAME_KEY } from "../extension/lib/flow-release/index.js";
import { createFlowTaskPoller } from "../extension/lib/flow-release/task-poller.js";
import { createBridgeExecutor } from "../extension/lib/relay/bridge-executor.js";
import { createRelayClient } from "../extension/lib/relay/client.js";
import {
  loadRelayConfig,
  PROFILE_MARKER_STORAGE_KEY,
  RELAY_CONFIG_STORAGE_KEY,
  saveRelayConfig,
} from "../extension/lib/relay/identity.js";
import { connectWebSocket } from "./relay-ws.mjs";
import { requestRelayControl } from "./relay-daemon.mjs";

const EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const SCOPE_A = Object.freeze({ tenantId: "acme", userId: "9001", identify: "1", edition: "pro" });
const SCOPE_C = Object.freeze({ tenantId: "acme", userId: "9002", identify: "1", edition: "pro" });
const SCOPES = new Map([
  [SCOPE_A.userId, SCOPE_A],
  [SCOPE_C.userId, SCOPE_C],
]);
const DAEMON_ENTRY = fileURLToPath(new URL("./relay-daemon.mjs", import.meta.url));

function scopeKey(scope) {
  return [scope.tenantId, scope.userId, scope.identify, scope.edition].join("|");
}

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

async function readRaw(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("cloud body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseIncoming(req, raw) {
  const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (contentType === "application/x-pl-relay+json") {
    const splitAt = raw.indexOf("\n");
    return {
      token: splitAt >= 0 ? raw.slice(0, splitAt) : "",
      body: splitAt >= 0 && raw.slice(splitAt + 1) ? JSON.parse(raw.slice(splitAt + 1)) : {},
      relayFrame: true,
    };
  }
  const authorization = String(req.headers.authorization || "");
  const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  let body = {};
  if (raw) body = JSON.parse(raw);
  return { token, body, relayFrame: false };
}

function publicTask(task) {
  const copy = { ...task };
  delete copy.scopeKey;
  return copy;
}

async function createSignedRelease(flowId = "web-page-collector") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    privateKey.export({ type: "pkcs8", format: "der" }),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const payload = { flowId, implVersion: "1.0.0", selectors: { title: "h1" } };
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
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(buildReleaseSignatureMessage(envelope)),
  ));
  envelope.signature = encodeBase64(signature);
  return { spki, envelope, payload };
}

function startCloud(signedRelease) {
  const tasks = [];
  const calls = [];
  const reports = [];
  const streams = new Map();
  const tokenScope = new Map();
  let machineDenied = false;
  let releaseEpoch = 0;

  const flowBody = (kind) => {
    if (kind === "resolve") {
      return {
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
      };
    }
    if (kind === "payload") {
      return {
        ok: true,
        serverTime: new Date().toISOString(),
        payload: signedRelease.payload,
        release: signedRelease.envelope,
      };
    }
    return { ok: true, keys: { "alpha-key": signedRelease.spki } };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    try {
      if (req.method === "GET" && pathname === "/api/identity") {
        const scope = SCOPES.get(String(req.headers["x-pl-test-user"] || ""));
        calls.push({ path: pathname, userId: scope?.userId || "" });
        if (!scope) {
          json(res, 401, { ok: false, code: "auth_required" });
          return;
        }
        json(res, 200, scope);
        return;
      }

      const raw = req.method === "GET" ? "" : await readRaw(req);
      const incoming = raw ? parseIncoming(req, raw) : { token: bearer(req), body: {}, relayFrame: false };
      const headerUser = String(req.headers["x-pl-test-user"] || "");
      const tokenUser = tokenScope.get(incoming.token)?.userId || "";
      calls.push({
        path: pathname,
        method: req.method,
        token: incoming.token,
        userId: tokenUser || headerUser,
        deviceId: incoming.body?.deviceId || "",
        relayFrame: incoming.relayFrame,
        relayMode: incoming.body?.relayMode || "",
      });

      if (req.method === "POST" && pathname === "/api/pagelens/relays/issue") {
        const scope = SCOPES.get(headerUser);
        if (!scope) {
          json(res, 401, { ok: false, code: "auth_required" });
          return;
        }
        const relayToken = `plr_${scope.userId}_${releaseEpoch += 1}`;
        tokenScope.set(relayToken, scope);
        json(res, 201, {
          ok: true,
          relayToken,
          credential: {
            credentialId: `cred_${scope.userId}`,
            relayId: incoming.body.relayId,
            machineId: incoming.body.machineId,
            title: incoming.body.title || "PageLens",
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            createdAt: new Date().toISOString(),
          },
        });
        return;
      }

      const machineRoute = pathname === "/api/pagelens/relays/stream"
        || pathname === "/api/pagelens/relays/poll"
        || pathname === "/api/pagelens/relays/flows/resolve"
        || pathname === "/api/pagelens/relays/flows/payload"
        || pathname === "/api/pagelens/relays/flows/keys"
        || /^\/api\/pagelens\/relays\/tasks\/[^/]+\/report$/u.test(pathname);
      if (machineRoute && machineDenied) {
        if (pathname === "/api/pagelens/relays/stream") {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        json(res, 200, { ok: false, data: { code: -702 } });
        return;
      }

      if (req.method === "GET" && pathname === "/api/pagelens/relays/stream") {
        const scope = tokenScope.get(incoming.token);
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ serverTime: new Date().toISOString() })}\n\n`);
        const previous = streams.get(scope.userId);
        if (previous && previous !== res) previous.end();
        streams.set(scope.userId, res);
        req.on("close", () => {
          if (streams.get(scope.userId) === res) streams.delete(scope.userId);
        });
        return;
      }

      const relayReport = pathname.match(/^\/api\/pagelens\/relays\/tasks\/([^/]+)\/report$/u);
      const legacyReport = pathname.match(/^\/api\/pagelens\/flows\/tasks\/([^/]+)\/report$/u);
      if (req.method === "POST" && (relayReport || legacyReport)) {
        const scope = relayReport ? tokenScope.get(incoming.token) : SCOPES.get(headerUser);
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        reports.push({
          path: pathname,
          taskId: decodeURIComponent((relayReport || legacyReport)[1]),
          deviceId: incoming.body.deviceId,
          status: incoming.body.status,
          result: incoming.body.result,
          errorCode: incoming.body.errorCode || null,
          errorMessage: incoming.body.errorMessage || null,
          userId: scope.userId,
          relayFrame: incoming.relayFrame,
        });
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && (pathname === "/api/pagelens/relays/poll" || pathname === "/api/pagelens/flows/tasks/poll")) {
        const scope = pathname.endsWith("/relays/poll") ? tokenScope.get(incoming.token) : SCOPES.get(headerUser);
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        const index = tasks.findIndex(task => task.scopeKey === scopeKey(scope) && task.targetDeviceId === incoming.body.deviceId);
        const task = index >= 0 ? publicTask(tasks.splice(index, 1)[0]) : null;
        json(res, 200, { ok: true, nextPollAfterMs: 100, ...(task ? { task } : {}) });
        return;
      }

      const relayFlow = pathname.match(/^\/api\/pagelens\/relays\/flows\/(resolve|payload|keys)$/u);
      const legacyFlow = pathname.match(/^\/api\/pagelens\/flows\/(resolve|payload|keys)$/u);
      if (req.method === "POST" && (relayFlow || legacyFlow)) {
        const scope = relayFlow ? tokenScope.get(incoming.token) : SCOPES.get(headerUser);
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        json(res, 200, flowBody((relayFlow || legacyFlow)[1]));
        return;
      }

      json(res, 404, { ok: false, code: "unexpected_route", path: pathname });
    } catch (error) {
      if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message || error) });
      else res.destroy();
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  const sockets = new Set();
  server.on("connection", (socket) => {
    socket.unref();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  function bearer(req) {
    const authorization = String(req.headers.authorization || "");
    return authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  }

  return {
    calls,
    reports,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address();
          resolve(`http://127.0.0.1:${port}`);
        });
      });
    },
    setMachineDenied(value) {
      machineDenied = value === true;
    },
    enqueue(scope, task) {
      tasks.push({ ...task, scopeKey: scopeKey(scope) });
    },
    queued(taskId) {
      return tasks.some(task => task.taskId === taskId);
    },
    wake(userId, data) {
      const stream = streams.get(userId);
      if (!stream) return false;
      stream.write(`event: task.available\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    },
    async close() {
      for (const stream of streams.values()) stream.destroy();
      streams.clear();
      for (const socket of sockets) {
        socket.unref();
        socket.destroy();
      }
      server.unref();
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      if (!server.listening) return;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 500);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out${last == null ? "" : `: ${JSON.stringify(last)}`}`);
}

function browserFetch(daemonPort, userId) {
  return async (url, init = {}) => {
    const target = String(url);
    const headers = new Headers(init.headers || {});
    if (target.startsWith(`http://127.0.0.1:${daemonPort}/`)) {
      headers.set("origin", EXT_ORIGIN);
      return fetch(target, { ...init, headers });
    }
    if (!userId) {
      return new Response(JSON.stringify({ error: "login_required" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    headers.set("x-pl-test-user", userId);
    return fetch(target, { ...init, headers });
  };
}

function runtimeFor() {
  return {
    id: EXT_ID,
    getManifest: () => ({ version: "0.12.19" }),
    getURL: () => "",
  };
}

function alarmsStub() {
  return { async create() {}, async clear() {} };
}

function openSocket(url) {
  return connectWebSocket(url, { headers: { origin: EXT_ORIGIN } });
}

async function startDaemon(privateDir) {
  const port = await reservePort();
  let stderr = "";
  const child = spawn(process.execPath, [
    DAEMON_ENTRY,
    "--port", String(port),
    "--private-dir", privateDir,
    "--allowed-extension-id", EXT_ID,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", () => {});
  child.stderr.on("data", chunk => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.unref();
  child.stderr.unref();
  child.unref();
  const deadline = Date.now() + 8_000;
  let healthy = null;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (response.ok) {
        healthy = await response.json();
        if (healthy?.ok === true) break;
      }
    } catch {
      healthy = null;
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  if (!healthy?.ok) {
    child.kill("SIGKILL");
    throw new Error(`relay daemon did not become healthy${stderr ? `: ${stderr.trim()}` : ""}`);
  }
  return {
    port,
    privateDir,
    async stop() {
      if (child.exitCode == null) {
        child.kill("SIGTERM");
        await new Promise(resolve => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 1_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
}

function createLeader({ daemon, baseUrl, scope, storage }) {
  const poller = createFlowTaskPoller({
    storage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: browserFetch(daemon.port, scope.userId),
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [daemon.port],
    flowTasks: poller,
    fetchImpl: browserFetch(daemon.port, scope.userId),
    createWebSocket: openSocket,
    nativeSend: async (msg) => {
      const booted = await requestRelayControl("bootstrap", {
        extensionId: EXT_ID,
        deviceId: msg.deviceId,
        scope: msg.scope,
        baseUrl: msg.baseUrl,
      }, { privateDir: daemon.privateDir });
      return { ok: true, op: "relay.bootstrap", ...booted };
    },
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  poller.attachRelayClient(client);
  return { client, poller };
}

function createFollower({ daemon, storage, onBridge, executor }) {
  const bridgeCalls = [];
  const poller = createFlowTaskPoller({
    storage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: browserFetch(daemon.port, ""),
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
    executors: executor ? { "web-page-collector": executor } : {},
  });
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [daemon.port],
    flowTasks: poller,
    bridgeExecutor: createBridgeExecutor({
      bridge: {
        async call(request) {
          bridgeCalls.push(request);
          if (onBridge) return onBridge(request);
          return { ok: true, result: { extracted: true, tool: request.tool } };
        },
      },
    }),
    fetchImpl: browserFetch(daemon.port, ""),
    createWebSocket: openSocket,
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
  });
  poller.attachRelayClient(client);
  return { client, poller, bridgeCalls };
}

async function bootLeader(leader, baseUrl, scope, deviceId, deviceName) {
  await leader.storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl,
    deviceId,
    deviceName,
    accountSlot: `slot-${scope.userId}`,
    trustedPublicKeys: { "alpha-key": leader.spki },
  });
  await saveRelayConfig({ enabled: true }, leader.storage);
  await leader.client.connect();
  return waitFor(async () => {
    const status = await leader.client.getStatus();
    return status.connected && status.isAuthLeader && status.mode === leader.expectMode ? status : null;
  }, `${deviceName} ${leader.expectMode}`);
}

test("Phase 2 direct relay keeps serving B after A closes, isolates accounts, and heals a stale authSeq clone", async () => {
  const signedRelease = await createSignedRelease();
  const cloud = startCloud(signedRelease);
  const privateDir = mkdtempSync(path.join(os.tmpdir(), "pl-relay-e2e-direct-"));
  const baseUrl = await cloud.listen();
  const daemon = await startDaemon(privateDir);
  const storageA = createMemoryStorage();
  const storageC = createMemoryStorage();
  const storageB = createMemoryStorage();
  const storageD = createMemoryStorage();
  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const leaderC = createLeader({ daemon, baseUrl, scope: SCOPE_C, storage: storageC });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    executor: async (params, opts) => ({
      collectedFrom: params.url,
      verifiedSelector: opts.remotePayload.selectors.title,
    }),
  });
  const followerD = createFollower({ daemon, storage: storageD });
  let clone = null;
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    leaderC.storage = storageC;
    leaderC.spki = signedRelease.spki;
    leaderC.expectMode = "relay_token";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-leader-a", "Leader Chrome A");
    await bootLeader(leaderC, baseUrl, SCOPE_C, "pl-e2e-leader-c", "Leader Chrome C");

    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      baseUrl: "",
      deviceName: "AdsPower B",
      accountSlot: "slot-b",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    await storageB.set(PROFILE_MARKER_STORAGE_KEY, "adspower-b-marker");
    await storageD.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "AdsPower D",
      accountSlot: "slot-d",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });

    const codeB = await leaderA.client.requestPairCode();
    assert.equal(codeB.ok, true);
    const pairedB = await followerB.client.pair({ code: codeB.code, port: daemon.port });
    assert.equal(pairedB.ok, true);
    const codeD = await leaderC.client.requestPairCode();
    assert.equal(codeD.ok, true);
    const pairedD = await followerD.client.pair({ code: codeD.code, port: daemon.port });
    assert.equal(pairedD.ok, true);
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.role === "follower" && status.mode === "relay_token" ? status : null;
    }, "follower B relay_token");

    const keys = await followerB.client.fetchUpstreamOperation("keys", { shell_version: "0.12.19" });
    assert.equal(keys.status, 200);
    assert.equal(keys.body.ok, true);
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/keys" && call.deviceId === pairedB.deviceId && call.userId === SCOPE_A.userId),
      true,
    );

    await leaderA.client.disconnect({ keepEnabled: false });
    assert.equal(leaderA.client.isActiveAndConnected(), false);
    const stillUp = await fetch(`http://127.0.0.1:${daemon.port}/v1/health`);
    assert.equal(stillUp.ok, true);

    cloud.enqueue(SCOPE_C, {
      taskId: "plt_e2e_other_account",
      flowId: "extract_page",
      leaseToken: "lease_e2e_other",
      capabilityKind: "bridge",
      targetDeviceId: pairedD.deviceId,
      params: {},
    });
    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_flow",
      flowId: "web-page-collector",
      leaseToken: "lease_e2e_flow",
      capabilityKind: "flow",
      targetDeviceId: pairedB.deviceId,
      params: { url: "https://example.com/product" },
    });
    assert.equal(cloud.wake(SCOPE_A.userId, {
      taskId: "plt_e2e_flow",
      targetDeviceId: pairedB.deviceId,
      flowId: "web-page-collector",
      capabilityKind: "flow",
    }), true);
    await waitFor(() => cloud.reports.find(report => report.taskId === "plt_e2e_flow") || null, "flow report");
    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_bridge",
      flowId: "extract_page",
      leaseToken: "lease_e2e_bridge",
      capabilityKind: "bridge",
      targetDeviceId: pairedB.deviceId,
      params: {},
    });
    assert.equal(cloud.wake(SCOPE_A.userId, {
      taskId: "plt_e2e_bridge",
      targetDeviceId: pairedB.deviceId,
      flowId: "extract_page",
      capabilityKind: "bridge",
    }), true);

    await waitFor(() => cloud.reports.find(report => report.taskId === "plt_e2e_bridge") || null, "bridge report");
    const flowReport = cloud.reports.find(report => report.taskId === "plt_e2e_flow");
    const bridgeReport = cloud.reports.find(report => report.taskId === "plt_e2e_bridge");
    assert.equal(flowReport.deviceId, pairedB.deviceId);
    assert.equal(flowReport.status, "succeeded", `${flowReport.errorCode || ""} ${flowReport.errorMessage || ""}`);
    assert.equal(flowReport.relayFrame, true);
    assert.equal(flowReport.userId, SCOPE_A.userId);
    assert.deepEqual(flowReport.result, {
      collectedFrom: "https://example.com/product",
      verifiedSelector: "h1",
    });
    assert.equal(bridgeReport.deviceId, pairedB.deviceId);
    assert.equal(bridgeReport.status, "succeeded", `${bridgeReport.errorCode || ""} ${bridgeReport.errorMessage || ""}`);
    assert.deepEqual(bridgeReport.result, { extracted: true, tool: "extract_page" });
    assert.equal(followerB.bridgeCalls.length, 1);
    assert.equal(cloud.reports.some(report => report.deviceId === pairedD.deviceId || report.taskId === "plt_e2e_other_account"), false);
    assert.equal(cloud.queued("plt_e2e_other_account"), true);
    assert.equal(cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/resolve" && call.userId === SCOPE_A.userId), true);
    assert.equal(cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/payload" && call.userId === SCOPE_A.userId), true);
    assert.equal(cloud.calls.some(call => call.path === "/api/pagelens/relays/poll" && call.deviceId === pairedB.deviceId && call.userId === SCOPE_C.userId), false);
    assert.equal(cloud.calls.some(call => call.path === "/api/identity" && call.userId === SCOPE_A.userId), true);

    const clonedStorage = createMemoryStorage();
    for (const key of [
      RELAY_CONFIG_STORAGE_KEY,
      FLOW_RELEASE_STORAGE_KEYS.config,
      FLOW_RELEASE_DEVICE_ID_KEY,
      FLOW_RELEASE_DEVICE_NAME_KEY,
      PROFILE_MARKER_STORAGE_KEY,
    ]) {
      const value = await storageB.get(key);
      if (value !== undefined) await clonedStorage.set(key, value);
    }
    await saveRelayConfig({ authSeq: 1 }, clonedStorage);
    const clonedSession = createMemoryStorage();
    clone = createRelayClient({
      storage: clonedStorage,
      sessionStorage: clonedSession,
      ports: [daemon.port],
      fetchImpl: browserFetch(daemon.port, ""),
      createWebSocket: openSocket,
      alarms: alarmsStub(),
      runtime: runtimeFor(),
      navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
    });
    await clone.connect();
    await waitFor(async () => {
      const deviceId = await clonedStorage.get(FLOW_RELEASE_DEVICE_ID_KEY);
      return deviceId && deviceId !== pairedB.deviceId && clone.isActiveAndConnected() ? deviceId : null;
    }, "clone rebind");
    assert.notEqual(await clonedStorage.get(PROFILE_MARKER_STORAGE_KEY), "adspower-b-marker");
    assert.equal((await loadRelayConfig(clonedStorage)).authSeq >= 1, true);
    assert.deepEqual(
      (await clonedStorage.get(FLOW_RELEASE_STORAGE_KEYS.config)).trustedPublicKeys,
      { "alpha-key": signedRelease.spki },
    );
    assert.equal(await storageB.get(FLOW_RELEASE_DEVICE_ID_KEY), pairedB.deviceId);
    assert.equal(followerB.client.isActiveAndConnected(), true);
  } finally {
    await clone?.disconnect({ keepEnabled: false }).catch(() => {});
    await followerD.client.disconnect({ keepEnabled: false }).catch(() => {});
    await followerB.client.disconnect({ keepEnabled: false }).catch(() => {});
    await leaderC.client.disconnect({ keepEnabled: false }).catch(() => {});
    await leaderA.client.disconnect({ keepEnabled: false }).catch(() => {});
    await daemon.stop();
    await cloud.close();
    rmSync(privateDir, { recursive: true, force: true });
  }
});

// Daemon stdio pipes stay referenced after the child exits and would hold this
// process open until the repo runner's timeout. Leave the test's own stdio alone.
after(() => {
  for (const handle of process._getActiveHandles?.() || []) {
    if (handle === process.stdout || handle === process.stderr || handle === process.stdin) continue;
    handle.unref?.();
  }
});

test("machine-route 401 and -702 fall back through the leader proxy and B still completes", async () => {
  const signedRelease = await createSignedRelease();
  const cloud = startCloud(signedRelease);
  cloud.setMachineDenied(true);
  const privateDir = mkdtempSync(path.join(os.tmpdir(), "pl-relay-e2e-fallback-"));
  const baseUrl = await cloud.listen();
  const daemon = await startDaemon(privateDir);
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const followerB = createFollower({ daemon, storage: storageB });
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "leader_proxy";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-proxy-leader", "Proxy Leader");
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "AdsPower Fallback",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const paired = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(paired.ok, true);
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.role === "follower" && status.mode === "leader_proxy" ? status : null;
    }, "follower B leader_proxy");

    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_proxy",
      flowId: "extract_page",
      leaseToken: "lease_e2e_proxy",
      capabilityKind: "bridge",
      targetDeviceId: paired.deviceId,
      params: { selector: "h1" },
    });
    const saved = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.config);
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, accountSlot: "slot-fallback" });
    await followerB.client.pushDeviceStatus();

    const report = await waitFor(
      () => cloud.reports.find(entry => entry.taskId === "plt_e2e_proxy") || null,
      "leader proxy report",
    );
    assert.equal(report.deviceId, paired.deviceId);
    assert.equal(report.status, "succeeded");
    assert.equal(report.path, "/api/pagelens/flows/tasks/plt_e2e_proxy/report");
    assert.equal(report.relayFrame, false);
    assert.equal(report.userId, SCOPE_A.userId);
    assert.deepEqual(report.result, { extracted: true, tool: "extract_page" });
    assert.equal(cloud.calls.some(call => call.path === "/api/pagelens/relays/stream"), true);
    assert.equal(cloud.calls.some(call => call.path === "/api/pagelens/flows/tasks/poll" && call.deviceId === paired.deviceId && call.relayMode === "loopback"), true);
    assert.equal(cloud.reports.some(entry => entry.path.startsWith("/api/pagelens/relays/tasks/")), false);
    const deniedStream = cloud.calls.filter(call => call.path === "/api/pagelens/relays/stream").length;
    const deniedPoll = cloud.calls.filter(call => call.path === "/api/pagelens/relays/poll").length;
    assert.equal(deniedStream + deniedPoll > 0, true);
  } finally {
    await followerB.client.disconnect({ keepEnabled: false }).catch(() => {});
    await leaderA.client.disconnect({ keepEnabled: false }).catch(() => {});
    await daemon.stop();
    await cloud.close();
    rmSync(privateDir, { recursive: true, force: true });
  }
});
