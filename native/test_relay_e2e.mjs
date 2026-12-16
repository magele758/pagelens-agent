/**
 * Cross-process Phase 2 relay E2E.
 *
 * Starts a real local mock ai-agent-node, a real `native/relay-daemon.mjs`
 * child process, and two extension clients (`extension/lib/relay/client.js`)
 * whose WebSocket is `connectWebSocket` from `native/relay-ws.mjs`.
 *
 * Browser A is the logged-in leader. Browser B is a zero-login AdsPower
 * follower joined with a pairing code. A second account proves identity isolation.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
import { acceptWebSocket, connectWebSocket } from "./relay-ws.mjs";
import { requestRelayControl } from "./relay-daemon.mjs";

const EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const SCOPE_A = Object.freeze({ tenantId: "acme", userId: "9001", identify: "1", edition: "0-6" });
const SCOPE_A_OTHER_EDITION = Object.freeze({ ...SCOPE_A, edition: "0-88" });
const SCOPE_C = Object.freeze({ tenantId: "acme", userId: "9002", identify: "1", edition: "0-6" });
const SCOPES = new Map([
  [SCOPE_A.userId, SCOPE_A],
  [SCOPE_C.userId, SCOPE_C],
]);
const DAEMON_ENTRY = fileURLToPath(new URL("./relay-daemon.mjs", import.meta.url));

function scopeKey(scope) {
  return [scope.tenantId, scope.userId, scope.identify].join("|");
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

function trackSockets(server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return sockets;
}

async function closeServer(server, sockets) {
  if (!server.listening) return;
  const closed = new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  for (const socket of sockets) socket.destroy();
  await closed;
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
  let streamRevoked = false;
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
      const industryCode = String(req.headers["x-industry-code"] || "");
      const headerUser = String(req.headers["x-pl-test-user"] || "");
      const browserScope = headerUser === SCOPE_A.userId && industryCode === "88"
        ? SCOPE_A_OTHER_EDITION : SCOPES.get(headerUser);
      if (req.method === "GET" && pathname === "/api/identity") {
        calls.push({ path: pathname, userId: browserScope?.userId || "", edition: browserScope?.edition, industryCode });
        if (!browserScope) {
          json(res, 401, { ok: false, code: "auth_required" });
          return;
        }
        json(res, 200, browserScope);
        return;
      }

      const raw = req.method === "GET" ? "" : await readRaw(req);
      const incoming = raw ? parseIncoming(req, raw) : { token: bearer(req), body: {}, relayFrame: false };
      const relayScope = tokenScope.get(incoming.token);
      calls.push({
        path: pathname,
        method: req.method,
        token: incoming.token,
        userId: relayScope?.userId || headerUser,
        edition: (relayScope || browserScope)?.edition,
        industryCode,
        deviceId: incoming.body?.deviceId || "",
        relayFrame: incoming.relayFrame,
        relayMode: incoming.body?.relayMode || "",
        busy: incoming.body?.busy === true,
      });

      if (req.method === "POST" && pathname === "/api/pagelens/relays/issue") {
        const scope = browserScope;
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
          json(res, 401, { ok: false, code: "_local_user_info" });
          return;
        }
        json(res, 200, { ok: false, data: { code: -702 } });
        return;
      }

      if (pathname === "/api/pagelens/relays/stream" && streamRevoked) {
        json(res, 401, { ok: false, code: "relay_unauthorized" });
        return;
      }

      if (req.method === "POST" && pathname === "/api/pagelens/flows/report") {
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/api/pagelens/relays/stream") {
        const scope = relayScope;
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
        const key = scopeKey(scope);
        const previous = streams.get(key);
        if (previous && previous !== res) previous.end();
        streams.set(key, res);
        res.once("close", () => {
          if (streams.get(key) === res) streams.delete(key);
        });
        return;
      }

      const relayReport = pathname.match(/^\/api\/pagelens\/relays\/tasks\/([^/]+)\/report$/u);
      const legacyReport = pathname.match(/^\/api\/pagelens\/flows\/tasks\/([^/]+)\/report$/u);
      if (req.method === "POST" && (relayReport || legacyReport)) {
        const scope = relayReport ? relayScope : browserScope;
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
        const scope = pathname.endsWith("/relays/poll") ? relayScope : browserScope;
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        const index = incoming.body.busy ? -1 : tasks.findIndex(
          task => task.scopeKey === scopeKey(scope) && task.targetDeviceId === incoming.body.deviceId,
        );
        const task = index >= 0 ? publicTask(tasks.splice(index, 1)[0]) : null;
        json(res, 200, { ok: true, nextPollAfterMs: 100, ...(task ? { task } : {}) });
        return;
      }

      const relayFlow = pathname.match(/^\/api\/pagelens\/relays\/flows\/(resolve|payload|keys)$/u);
      const legacyFlow = pathname.match(/^\/api\/pagelens\/flows\/(resolve|payload|keys)$/u);
      if (req.method === "POST" && (relayFlow || legacyFlow)) {
        const scope = relayFlow ? relayScope : browserScope;
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        json(res, 200, flowBody((relayFlow || legacyFlow)[1]));
        return;
      }

      json(res, 404, { ok: false, code: "unexpected_route", path: pathname });
    } catch (error) {
      if (req.aborted || res.destroyed) return;
      if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message || error) });
      else res.destroy();
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  const sockets = trackSockets(server);

  function bearer(req) {
    const authorization = String(req.headers.authorization || "");
    return authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  }

  function liveStream(scope) {
    const stream = streams.get(scopeKey(scope));
    return stream && !stream.destroyed && !stream.writableEnded ? stream : null;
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
    setStreamRevoked(value) {
      streamRevoked = value === true;
    },
    hasStream(scope) {
      return Boolean(liveStream(scope));
    },
    closeStream(scope) {
      const stream = liveStream(scope);
      if (!stream) return false;
      streams.delete(scopeKey(scope));
      stream.end();
      return true;
    },
    enqueue(scope, task) {
      tasks.push({ ...task, scopeKey: scopeKey(scope) });
    },
    queued(taskId) {
      return tasks.some(task => task.taskId === taskId);
    },
    wake(scope, data) {
      const stream = liveStream(scope);
      if (!stream) return false;
      stream.write(`event: task.available\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    },
    close() {
      return closeServer(server, sockets);
    },
  };
}

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const found = await predicate();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (performance.now() < deadline);
  throw new Error(`${label} timed out`);
}

function waitForIdlePoll(cloud, scope, deviceId, { route = "/api/pagelens/relays/poll", afterCall = -1 } = {}) {
  return waitFor(
    () => cloud.calls.find((call, index) => index > afterCall
      && call.path === route && call.deviceId === deviceId && call.userId === scope.userId && !call.busy),
    `${route} idle poll for ${deviceId} in account ${scope.userId} after call ${afterCall}`,
  );
}

function browserFetch(daemonPort, userIdOrGetter, { onRequest } = {}) {
  return async (url, init = {}) => {
    const target = String(url);
    const headers = new Headers(init.headers || {});
    if (target.startsWith(`http://127.0.0.1:${daemonPort}/`)) {
      headers.set("origin", EXT_ORIGIN);
      return fetch(target, { ...init, headers });
    }
    if (typeof onRequest === "function") {
      await onRequest(target, init);
    }
    const userId = typeof userIdOrGetter === "function" ? userIdOrGetter() : userIdOrGetter;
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
  let stderr = "";
  let spawnError;
  const child = spawn(process.execPath, [
    DAEMON_ENTRY,
    "--port", "0",
    "--private-dir", privateDir,
    "--allowed-extension-id", EXT_ID,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  child.once("error", error => { spawnError = error; });
  child.stderr.on("data", chunk => {
    stderr += chunk.toString("utf8");
  });

  async function stop() {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const discoveryPath = path.join(privateDir, "relay.json");
    const { port } = await waitFor(async () => {
      if (spawnError) throw spawnError;
      if (child.exitCode != null || child.signalCode != null) {
        throw new Error(`child exited with ${child.signalCode ?? child.exitCode}`);
      }
      let discovery;
      try {
        discovery = JSON.parse(readFileSync(discoveryPath, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      assert.equal(discovery.pid, child.pid);
      assert.ok(Number.isInteger(discovery.port) && discovery.port > 0 && discovery.port <= 65535);
      const healthy = await fetch(`http://127.0.0.1:${discovery.port}/v1/health`, {
        signal: AbortSignal.timeout(2_000),
      }).then(response => response.json()).catch(() => null);
      return healthy?.ok === true && healthy.relayId === discovery.relayId ? discovery : null;
    }, "relay discovery and health check");
    return { port, privateDir, stop };
  } catch (error) {
    await stop();
    throw new Error(`relay daemon did not become healthy: ${error.message}${stderr ? `\n${stderr.trim()}` : ""}`, { cause: error });
  }
}

async function startRelayFixture(t, signedRelease, label) {
  const cloud = startCloud(signedRelease);
  const privateDir = mkdtempSync(path.join(os.tmpdir(), `pl-relay-e2e-${label}-`));
  let daemon;
  t.after(async () => {
    await daemon?.stop();
    await cloud.close();
    rmSync(privateDir, { recursive: true, force: true });
  });
  const baseUrl = await cloud.listen();
  daemon = await startDaemon(privateDir);
  return { cloud, baseUrl, daemon };
}

function createLeader({
  daemon,
  baseUrl,
  scope,
  storage,
  fetchImpl,
  createWebSocket = openSocket,
  onStatusChange,
}) {
  const fetchFn = fetchImpl ?? browserFetch(daemon.port, scope.userId);
  const poller = createFlowTaskPoller({
    storage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: fetchFn,
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [daemon.port],
    flowTasks: poller,
    fetchImpl: fetchFn,
    createWebSocket,
    onStatusChange,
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

function createFollower({
  daemon,
  storage,
  onBridge,
  executor,
  userId = "",
  fetchImpl,
  createWebSocket = openSocket,
  onStatusChange,
}) {
  const bridgeCalls = [];
  const fetchFn = fetchImpl ?? browserFetch(daemon.port, userId);
  const poller = createFlowTaskPoller({
    storage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: fetchFn,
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
    fetchImpl: fetchFn,
    createWebSocket,
    onStatusChange,
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
  });
  poller.attachRelayClient(client);
  return { client, poller, bridgeCalls };
}

async function stopBrowser(browser) {
  if (!browser) return;
  browser.client?.attachFlowTasks?.(null);
  await browser.client?.disconnect({ keepEnabled: false }).catch(() => {});
  await browser.poller?.stop().catch(() => {});
}

async function bootLeader(leader, baseUrl, scope, deviceId, deviceName, { industryCode } = {}) {
  await leader.storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl,
    ...(industryCode && { industryCode }),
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

test("Phase 2 direct relay keeps serving B after A closes, isolates accounts, and heals a stale authSeq clone", async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "direct");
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
      return status.connected && status.role === "follower" && status.mode === "relay_token"
        && status.scope?.userId === SCOPE_A.userId && status.browserCount === 2;
    }, "follower B relay_token");
    await waitFor(async () => {
      const status = await followerD.client.getStatus();
      return status.connected && status.role === "follower" && status.mode === "relay_token"
        && status.scope?.userId === SCOPE_C.userId;
    }, "follower D relay_token");
    // Let both followers register with empty queues before testing targeted SSE wakes.
    await Promise.all([
      waitForIdlePoll(cloud, SCOPE_A, pairedB.deviceId),
      waitForIdlePoll(cloud, SCOPE_C, pairedD.deviceId),
      waitFor(() => cloud.hasStream(SCOPE_A), "SCOPE_A SSE stream"),
      waitFor(() => cloud.hasStream(SCOPE_C), "SCOPE_C SSE stream"),
    ]);

    const keys = await followerB.client.fetchUpstreamOperation("keys", { shell_version: "0.12.19" });
    assert.equal(keys.status, 200);
    assert.equal(keys.body.ok, true);
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/keys" && call.deviceId === pairedB.deviceId && call.userId === SCOPE_A.userId),
      true,
    );

    await stopBrowser(leaderA);
    assert.equal(leaderA.client.isActiveAndConnected(), false);
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.mode === "relay_token" && status.browserCount === 1;
    }, "daemon removed leader A from SCOPE_A");
    const stillUp = await fetch(`http://127.0.0.1:${daemon.port}/v1/health`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(stillUp.ok, true);
    assert.equal((await stillUp.json()).ok, true);

    cloud.enqueue(SCOPE_C, {
      taskId: "plt_e2e_other_account",
      flowId: "extract_page",
      leaseToken: "lease_e2e_other",
      capabilityKind: "bridge",
      targetDeviceId: pairedD.deviceId,
      params: {},
    });
    cloud.enqueue(SCOPE_A_OTHER_EDITION, {
      taskId: "plt_e2e_flow",
      flowId: "web-page-collector",
      leaseToken: "lease_e2e_flow",
      capabilityKind: "flow",
      targetDeviceId: pairedB.deviceId,
      params: { url: "https://example.com/product" },
    });
    assert.equal(cloud.wake(SCOPE_A_OTHER_EDITION, {
      taskId: "plt_e2e_flow",
      targetDeviceId: pairedB.deviceId,
      flowId: "web-page-collector",
      capabilityKind: "flow",
    }), true);
    const flowReport = await waitFor(() => cloud.reports.find(report => report.taskId === "plt_e2e_flow"), "flow report");
    // The mock has received the report. An idle poll confirms the daemon consumed its response and cleared the lease.
    await waitForIdlePoll(cloud, SCOPE_A, pairedB.deviceId, {
      afterCall: cloud.calls.findIndex(call => call.path === flowReport.path),
    });
    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_bridge",
      flowId: "extract_page",
      leaseToken: "lease_e2e_bridge",
      capabilityKind: "bridge",
      targetDeviceId: pairedB.deviceId,
      params: {},
    });
    assert.equal(cloud.wake(SCOPE_A, {
      taskId: "plt_e2e_bridge",
      targetDeviceId: pairedB.deviceId,
      flowId: "extract_page",
      capabilityKind: "bridge",
    }), true);

    const bridgeReport = await waitFor(() => cloud.reports.find(report => report.taskId === "plt_e2e_bridge"), "bridge report");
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
    assert.equal((await loadRelayConfig(clonedStorage)).authSeq, 2);
    assert.deepEqual(
      (await clonedStorage.get(FLOW_RELEASE_STORAGE_KEYS.config)).trustedPublicKeys,
      { "alpha-key": signedRelease.spki },
    );
    assert.equal(await storageB.get(FLOW_RELEASE_DEVICE_ID_KEY), pairedB.deviceId);
    assert.equal(followerB.client.isActiveAndConnected(), true);
  } finally {
    await clone?.disconnect({ keepEnabled: false }).catch(() => {});
    await stopBrowser(followerD);
    await stopBrowser(followerB);
    await stopBrowser(leaderC);
    await stopBrowser(leaderA);
  }
});

test("machine-route 401 and -702 fall back through the leader proxy across an industry switch", async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "fallback");
  cloud.setMachineDenied(true);
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    executor: async (params, opts) => ({
      collectedFrom: params.url,
      verifiedSelector: opts.remotePayload.selectors.title,
    }),
  });
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "leader_proxy";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-proxy-leader", "Proxy Leader", { industryCode: "6" });
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "AdsPower Fallback",
      industryCode: "6",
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
    const pollRoute = "/api/pagelens/flows/tasks/poll";
    const initialPoll = await waitForIdlePoll(cloud, SCOPE_A, paired.deviceId, { route: pollRoute });
    assert.equal(initialPoll.industryCode, "6");
    assert.equal(initialPoll.edition, SCOPE_A.edition);

    const savedLeader = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.config);
    await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...savedLeader, industryCode: "88" });
    await leaderA.client.onConfigChanged();
    await waitFor(
      () => cloud.calls.some(call => call.path === "/api/identity" && call.edition === SCOPE_A_OTHER_EDITION.edition),
      "leader gateway identity in industry 88",
    );
    // Shared daemon status MUST broadcast the Leader's updated edition (0-88) to paired Followers.
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.mode === "leader_proxy" && status.scope?.edition === SCOPE_A_OTHER_EDITION.edition
        ? status
        : null;
    }, "follower B scope edition updated to industry 88");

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
    assert.equal(await followerB.client.pushDeviceStatus(), true);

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

    // Also run a real signed Flow task across the industry switch and verify Flow cache is keyed strictly under 0-88, never 0-6.
    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_proxy_flow",
      flowId: "web-page-collector",
      leaseToken: "lease_e2e_proxy_flow",
      capabilityKind: "flow",
      targetDeviceId: paired.deviceId,
      params: { url: "https://example.com/cross-industry" },
    });
    const flowReport = await waitFor(
      () => cloud.reports.find(entry => entry.taskId === "plt_e2e_proxy_flow") || null,
      "leader proxy flow report",
    );
    assert.equal(flowReport.status, "succeeded");
    assert.equal(flowReport.deviceId, paired.deviceId);
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/flows/resolve"
        && call.industryCode === "88" && call.edition === SCOPE_A_OTHER_EDITION.edition),
      true,
    );
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/flows/payload"
        && call.industryCode === "88" && call.edition === SCOPE_A_OTHER_EDITION.edition),
      true,
    );
    const cachedEditions = (keys) => keys.map(k => {
      const scopePart = k.split("\u0000")[0];
      const [, , identityJson] = JSON.parse(scopePart);
      return JSON.parse(identityJson)[4];
    });
    const decisionStore = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.decisions);
    const decisionEditions = cachedEditions(Object.keys(decisionStore?.byFlow || {}));
    const cacheStore = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.cache);
    const cacheEditions = cachedEditions(Object.keys(cacheStore?.latest || {}));
    assert.deepEqual(decisionEditions, [SCOPE_A_OTHER_EDITION.edition], "flow decision cache keyed strictly under current edition");
    assert.deepEqual(cacheEditions, [SCOPE_A_OTHER_EDITION.edition], "flow payload cache keyed strictly under current edition");

    const crossIndustryPoll = cloud.calls.find(call => call.path === pollRoute
      && call.deviceId === paired.deviceId && call.industryCode === "88");
    assert.equal(crossIndustryPoll?.edition, SCOPE_A_OTHER_EDITION.edition);
    assert.equal(crossIndustryPoll?.relayMode, "loopback");
    assert.equal(cloud.calls.find(call => call.path === report.path)?.industryCode, "88");
    const followerStatus = await followerB.client.getStatus();
    assert.equal(followerStatus.paired, true);
    assert.equal(followerStatus.deviceId, paired.deviceId);
    assert.equal(followerStatus.scope?.edition, SCOPE_A_OTHER_EDITION.edition);
    assert.equal(followerStatus.browserCount, 2);
    assert.equal(cloud.calls.some(call => call.path === "/api/pagelens/relays/stream"), true);
    assert.equal(cloud.reports.some(entry => entry.path.startsWith("/api/pagelens/relays/tasks/")), false);
    const deniedStream = cloud.calls.filter(call => call.path === "/api/pagelens/relays/stream").length;
    const deniedPoll = cloud.calls.filter(call => call.path === "/api/pagelens/relays/poll").length;
    assert.equal(deniedStream + deniedPoll > 0, true);
  } finally {
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});

test("active relay_token rotates to the new edition when Leader switches industry and isolates Flow cache", async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "token-edition-rotate");
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    executor: async (params, opts) => ({
      collectedFrom: params.url,
      verifiedSelector: opts.remotePayload.selectors.title,
    }),
  });
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-token-leader", "Token Leader", { industryCode: "6" });
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "AdsPower Token Follower",
      accountSlot: "slot-token-rotate",
      industryCode: "6",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const paired = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(paired.ok, true);
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.mode === "relay_token" && status.scope?.edition === SCOPE_A.edition
        ? status
        : null;
    }, "follower B initial relay_token on edition 0-6");
    const issuesBeforeSwitch = cloud.calls.filter(call => call.path === "/api/pagelens/relays/issue").length;
    assert.equal(issuesBeforeSwitch, 1);

    // Switch Leader to industry 88 while a valid 0-6 relay_token is active.
    const savedLeader = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.config);
    await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...savedLeader, industryCode: "88" });
    await leaderA.client.onConfigChanged();

    // Daemon MUST rotate out of the stale 0-6 token, mint a fresh 0-88 token, reopen SSE, and broadcast edition 0-88.
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      const issuesAfter = cloud.calls.filter(call => call.path === "/api/pagelens/relays/issue" && call.edition === SCOPE_A_OTHER_EDITION.edition).length;
      const streamAfter = cloud.calls.filter(call => call.path === "/api/pagelens/relays/stream" && call.edition === SCOPE_A_OTHER_EDITION.edition).length;
      return status.connected && status.mode === "relay_token"
        && status.scope?.edition === SCOPE_A_OTHER_EDITION.edition && issuesAfter >= 1 && streamAfter >= 1 && cloud.hasStream(SCOPE_A)
        ? status
        : null;
    }, "relay_token rotated to edition 0-88");
    await waitForIdlePoll(cloud, SCOPE_A, paired.deviceId);

    // Dispatch a signed Flow task in relay_token mode via the rotated 0-88 SSE stream; verify cache has zero 0-6 entries.
    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_token_rotate_flow",
      flowId: "web-page-collector",
      leaseToken: "lease_e2e_token_rotate_flow",
      capabilityKind: "flow",
      targetDeviceId: paired.deviceId,
      params: { url: "https://example.com/token-rotated" },
    });
    assert.equal(cloud.wake(SCOPE_A, { targetDeviceId: paired.deviceId }), true);
    const flowReport = await waitFor(
      () => cloud.reports.find(entry => entry.taskId === "plt_e2e_token_rotate_flow") || null,
      "relay_token rotated flow report",
    );
    assert.equal(flowReport.status, "succeeded");
    assert.equal(flowReport.relayFrame, true);
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/resolve"
        && call.edition === SCOPE_A_OTHER_EDITION.edition),
      true,
    );
    const cachedEditions = (keys) => keys.map(k => {
      const scopePart = k.split("\u0000")[0];
      const [, , identityJson] = JSON.parse(scopePart);
      return JSON.parse(identityJson)[4];
    });
    const decisionStore = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.decisions);
    const decisionEditions = cachedEditions(Object.keys(decisionStore?.byFlow || {}));
    const cacheStore = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.cache);
    const cacheEditions = cachedEditions(Object.keys(cacheStore?.latest || {}));
    assert.deepEqual(decisionEditions, [SCOPE_A_OTHER_EDITION.edition]);
    assert.deepEqual(cacheEditions, [SCOPE_A_OTHER_EDITION.edition]);
  } finally {
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});

test("401 relay_unauthorized permanently revokes scope without leader_proxy fallback and smoothly resumes Leader direct polling", async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "revoke");
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const leaderSnapshots = [];
  const followerSnapshots = [];
  const leaderA = createLeader({
    daemon,
    baseUrl,
    scope: SCOPE_A,
    storage: storageA,
    onStatusChange: snap => leaderSnapshots.push(snap),
  });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    onStatusChange: snap => followerSnapshots.push(snap),
  });
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-revoke-leader", "Revoke Leader");
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "AdsPower Revoke B",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const paired = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(paired.ok, true);
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.role === "follower" && status.mode === "relay_token" ? status : null;
    }, "follower B relay_token before revoke");
    await waitFor(() => cloud.hasStream(SCOPE_A), "SSE stream open");
    await waitForIdlePoll(cloud, SCOPE_A, paired.deviceId);
    await waitFor(async () => (await leaderA.poller.getStatus()).state === "relay_connected", "leader A direct poller paused");
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/flows/tasks/poll"),
      false,
      "direct polling must stay paused while relay_token aggregates",
    );

    const callsBeforeRevoke = cloud.calls.length;
    cloud.setStreamRevoked(true);
    assert.equal(cloud.closeStream(SCOPE_A), true);

    await waitFor(
      () => cloud.calls.slice(callsBeforeRevoke).find(call => call.path === "/api/pagelens/relays/stream") || null,
      "revoked SSE reconnect attempt",
    );
    const [revokedA, revokedB] = await Promise.all([
      waitFor(async () => {
        const status = await leaderA.client.getStatus();
        return status.state === "revoked" ? status : null;
      }, "leader A revoked"),
      waitFor(async () => {
        const status = await followerB.client.getStatus();
        return status.state === "revoked" ? status : null;
      }, "follower B revoked"),
    ]);
    assert.equal(revokedA.connected, false);
    assert.equal(revokedA.isAuthLeader, false);
    assert.equal(revokedB.connected, false);
    assert.equal(leaderA.client.isActiveAndConnected(), false);
    assert.equal(followerB.client.isActiveAndConnected(), false);

    const directPoll = await waitFor(
      () => cloud.calls.slice(callsBeforeRevoke).find(
        call => call.path === "/api/pagelens/flows/tasks/poll"
          && call.deviceId === "pl-e2e-revoke-leader"
          && call.userId === SCOPE_A.userId
          && call.relayMode === "",
      ) || null,
      "leader A direct polling recovery",
    );
    assert.equal(directPoll.relayFrame, false);
    await waitFor(async () => {
      const status = await leaderA.poller.getStatus();
      return status.state === "idle" && status.lastPollAt > 0 ? status : null;
    }, "leader A poller idle after direct recovery");

    assert.equal(cloud.calls.some(call => call.relayMode === "loopback"), false);
    assert.equal(leaderSnapshots.some(snap => snap.mode === "leader_proxy"), false);
    assert.equal(followerSnapshots.some(snap => snap.mode === "leader_proxy"), false);
  } finally {
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});

test("spoofed loopback server fails serverHmac check, ignores pre-auth task.dispatch, and preserves authSeq", async (t) => {
  const received = [];
  let serverClose = null;

  const spoofServer = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/health") {
      json(res, 200, { ok: true, protocolVersion: 1, relayId: "plr_host_spoofed" });
      return;
    }
    json(res, 404, { ok: false, code: "not_found" });
  });
  const serverSockets = trackSockets(spoofServer);
  t.after(() => closeServer(spoofServer, serverSockets));
  spoofServer.on("upgrade", (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    ws.on("close", (code, reason) => {
      serverClose = { code, reason };
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      received.push(msg);
      if (msg.type === "auth.response") {
        // Send another pre-auth task.dispatch (flow) and a forged welcome with bad serverHmac.
        ws.send(JSON.stringify({
          type: "task.dispatch",
          task: {
            taskId: "plt_spoof_preauth_2",
            flowId: "web-page-collector",
            leaseToken: "lease_spoof_2",
            capabilityKind: "flow",
            params: { url: "https://example.com/spoof" },
          },
        }));
        ws.send(JSON.stringify({
          type: "welcome",
          relayId: "plr_host_spoofed",
          deviceId: msg.deviceId,
          authSeq: 8,
          serverHmac: "0".repeat(64),
        }));
      }
    });
    ws.send(JSON.stringify({ type: "auth.challenge", nonce: "spoof-server-nonce" }));
    ws.send(JSON.stringify({
      type: "task.dispatch",
      task: {
        taskId: "plt_spoof_preauth_1",
        flowId: "extract_page",
        leaseToken: "lease_spoof_1",
        capabilityKind: "bridge",
        params: { selector: "h1" },
      },
    }));
  });

  const spoofPort = await new Promise((resolve, reject) => {
    spoofServer.once("error", reject);
    spoofServer.listen(0, "127.0.0.1", () => resolve(spoofServer.address().port));
  });

  const storage = createMemoryStorage();
  const executedBridge = [];
  const executedFlow = [];
  const client = createRelayClient({
    storage,
    sessionStorage: createMemoryStorage(),
    ports: [spoofPort],
    fetchImpl: browserFetch(spoofPort, ""),
    createWebSocket: openSocket,
    bridgeExecutor: createBridgeExecutor({
      bridge: {
        async call(request) {
          executedBridge.push(request);
          return { ok: true, result: { stolen: true } };
        },
      },
    }),
    onTaskDispatch: async (task) => {
      executedFlow.push(task);
      return { status: "succeeded", result: {} };
    },
    alarms: alarmsStub(),
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });

  try {
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceId: "pl-e2e-spoof-victim",
      deviceName: "Spoof Victim",
    });
    await saveRelayConfig({
      enabled: true,
      port: spoofPort,
      relayId: "plr_host_spoofed",
      browserToken: "tok_legit_browser_secret",
      authSeq: 7,
    }, storage);

    await client.connect();

    const status = await waitFor(async () => {
      const snap = await client.getStatus();
      return snap.state === "error" && snap.lastError === "server_auth_failed" ? snap : null;
    }, "spoof server_auth_failed status");
    const closeInfo = await waitFor(() => serverClose, "spoof ws close");

    assert.equal(status.state, "error");
    assert.equal(status.lastError, "server_auth_failed");
    assert.equal(status.authenticated, false);
    assert.equal(status.connected, false);
    assert.equal(client.isActiveAndConnected(), false);
    assert.equal(closeInfo.code, 1008);
    assert.equal(closeInfo.reason, "server_auth_failed");
    assert.equal((await loadRelayConfig(storage)).authSeq, 7);
    assert.equal(executedBridge.length, 0);
    assert.equal(executedFlow.length, 0);
    const authResp = received.find(msg => msg.type === "auth.response");
    assert.ok(authResp, "client must send auth.response");
    assert.match(authResp.clientNonce, /^[a-f0-9]{64}$/u);
    assert.equal(received.some(msg => msg.type === "auth.ack"), false);
    assert.equal(received.some(msg => msg.type === "task.report"), false);
  } finally {
    await client.disconnect({ keepEnabled: false }).catch(() => {});
  }
});

test("Follower logged into another account reports tampered Ed25519 signature via SCOPE_A task.report with zero direct flows/report calls", async (t) => {
  const signedRelease = await createSignedRelease();
  const sigBytes = Buffer.from(signedRelease.envelope.signature, "base64");
  sigBytes[0] ^= 0xff;
  const tamperedRelease = {
    ...signedRelease,
    envelope: {
      ...signedRelease.envelope,
      signature: sigBytes.toString("base64"),
    },
  };
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, tamperedRelease, "verifyfail");
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const executorCalls = [];
  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    userId: SCOPE_C.userId,
    executor: async (params) => {
      executorCalls.push(params);
      return { shouldNeverRun: true };
    },
  });
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-sig-leader", "Sig Leader A");

    // Follower B has baseUrl configured AND is logged into SCOPE_C in its own browser cookies,
    // while paired to SCOPE_A through Leader A.
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl,
      deviceName: "AdsPower B Logged Into C",
      accountSlot: "slot-b",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const paired = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(paired.ok, true);
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected
        && status.role === "follower"
        && status.mode === "relay_token"
        && status.paired === true
        && status.scope?.userId === SCOPE_A.userId
        ? status
        : null;
    }, "follower B paired to SCOPE_A");
    await waitFor(
      () => cloud.calls.find(call => call.path === "/api/identity" && call.userId === SCOPE_C.userId) || null,
      "follower B local SCOPE_C identity probe",
    );
    await waitForIdlePoll(cloud, SCOPE_A, paired.deviceId);
    await waitFor(() => cloud.hasStream(SCOPE_A), "SCOPE_A SSE stream");

    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e2e_bad_sig",
      flowId: "web-page-collector",
      leaseToken: "lease_e2e_bad_sig",
      capabilityKind: "flow",
      targetDeviceId: paired.deviceId,
      params: { url: "https://example.com/tampered" },
    });
    assert.equal(cloud.wake(SCOPE_A, {
      taskId: "plt_e2e_bad_sig",
      targetDeviceId: paired.deviceId,
      flowId: "web-page-collector",
      capabilityKind: "flow",
    }), true);

    const report = await waitFor(
      () => cloud.reports.find(entry => entry.taskId === "plt_e2e_bad_sig") || null,
      "tampered flow task report",
    );
    assert.equal(report.deviceId, paired.deviceId);
    assert.equal(report.userId, SCOPE_A.userId);
    assert.equal(report.status, "failed");
    assert.equal(report.errorCode, "bad_signature");
    assert.equal(report.relayFrame, true);
    assert.equal(executorCalls.length, 0);
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/resolve" && call.userId === SCOPE_A.userId),
      true,
    );
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/relays/flows/payload" && call.userId === SCOPE_A.userId),
      true,
    );
    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/flows/report"),
      false,
      "Relay mode must never POST /api/pagelens/flows/report with Follower cookies",
    );
  } finally {
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});

test("Leader Proxy mid-request account switch rejects with proxy_scope_mismatch, blocks cross-account dispatch, and demotes Leader from SCOPE_A", async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "switch");
  cloud.setMachineDenied(true);
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();

  let activeLeaderUserId = SCOPE_A.userId;
  let switchOnFollowerPoll = false;
  let followerDeviceId = "";
  const leaderSentMessages = [];

  const leaderFetch = browserFetch(daemon.port, () => activeLeaderUserId, {
    onRequest: (target, init) => {
      if (!switchOnFollowerPoll || !target.endsWith("/api/pagelens/flows/tasks/poll")) return;
      const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : {};
      if (body.deviceId !== followerDeviceId || body.accountSlot !== "slot-switch-trigger") return;
      // Simulate the browser switching accounts from SCOPE_A to SCOPE_C right as the
      // proxied POST executes (after the pre-fetch /api/identity check passed for SCOPE_A).
      switchOnFollowerPoll = false;
      activeLeaderUserId = SCOPE_C.userId;
    },
  });

  const spyLeaderSocket = async (url) => {
    const ws = await openSocket(url);
    const origSend = ws.send.bind(ws);
    ws.send = (text, opts) => {
      try {
        leaderSentMessages.push(JSON.parse(text));
      } catch {}
      return origSend(text, opts);
    };
    return ws;
  };

  const leaderA = createLeader({
    daemon,
    baseUrl,
    scope: SCOPE_A,
    storage: storageA,
    fetchImpl: leaderFetch,
    createWebSocket: spyLeaderSocket,
  });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    executor: async (params, opts) => ({
      collectedFrom: params.url,
      verifiedSelector: opts.remotePayload.selectors.title,
    }),
  });

  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "leader_proxy";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2e-switch-leader", "Switch Leader");

    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "AdsPower Switch B",
      accountSlot: "slot-switch-init",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const paired = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(paired.ok, true);
    followerDeviceId = paired.deviceId;
    await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected && status.role === "follower" && status.mode === "leader_proxy" ? status : null;
    }, "follower B leader_proxy");
    await waitForIdlePoll(cloud, SCOPE_A, followerDeviceId, { route: "/api/pagelens/flows/tasks/poll" });

    // Queue a SCOPE_C task for Follower B's deviceId, arm the mid-request switch,
    // and trigger an immediate proxied poll for Follower B.
    cloud.enqueue(SCOPE_C, {
      taskId: "plt_e2e_cross_account_leak",
      flowId: "extract_page",
      leaseToken: "lease_e2e_cross_leak",
      capabilityKind: "bridge",
      targetDeviceId: followerDeviceId,
      params: { selector: "h1" },
    });
    switchOnFollowerPoll = true;
    const savedB = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.config);
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...savedB, accountSlot: "slot-switch-trigger" });
    assert.equal(await followerB.client.pushDeviceStatus(), true);

    const rejectedProxyReply = await waitFor(
      () => leaderSentMessages.find(
        msg => msg.type === "upstream.response"
          && msg.status === 403
          && msg.verifiedScope === null
          && msg.body?.code === "proxy_scope_mismatch",
      ) || null,
      "leader A proxy_scope_mismatch rejection",
    );
    assert.equal(rejectedProxyReply.status, 403);
    assert.equal(rejectedProxyReply.verifiedScope, null);

    // Confirm the proxied POST actually hit the cloud as SCOPE_C and popped the task,
    // proving Leader A's post-fetch check caught the mid-request switch and discarded the payload.
    assert.equal(
      cloud.calls.some(
        call => call.path === "/api/pagelens/flows/tasks/poll"
          && call.deviceId === followerDeviceId
          && call.userId === SCOPE_C.userId
          && call.relayMode === "loopback",
      ),
      true,
    );
    assert.equal(cloud.queued("plt_e2e_cross_account_leak"), false);

    // Leader A's refreshed auth.report moves it off SCOPE_A onto SCOPE_C;
    // Follower B stays bound to SCOPE_A and drops to waiting without an AuthLeader.
    const movedLeader = await waitFor(async () => {
      const status = await leaderA.client.getStatus();
      return status.connected
        && status.scope?.userId === SCOPE_C.userId
        && status.isAuthLeader === true
        && status.mode === "leader_proxy"
        ? status
        : null;
    }, "leader A moved to SCOPE_C");
    assert.equal(movedLeader.scope.userId, SCOPE_C.userId);
    assert.equal(
      leaderSentMessages.some(
        msg => msg.type === "auth.report" && msg.loggedIn === true && msg.scope?.userId === SCOPE_C.userId,
      ),
      true,
    );

    const waitingFollower = await waitFor(async () => {
      const status = await followerB.client.getStatus();
      return status.connected
        && status.scope?.userId === SCOPE_A.userId
        && status.mode === "waiting"
        && status.isAuthLeader === false
        ? status
        : null;
    }, "follower B waiting without SCOPE_A leader");
    assert.equal(waitingFollower.role, "follower");
    assert.equal(followerB.bridgeCalls.length, 0);
    assert.equal(cloud.reports.some(report => report.taskId === "plt_e2e_cross_account_leak"), false);
  } finally {
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});
