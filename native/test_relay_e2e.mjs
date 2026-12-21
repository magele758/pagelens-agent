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
import { createDecipheriv, createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createMemoryStorage } from "../extension/lib/flow-release/cache.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../extension/lib/flow-release/contract.js";
import { encodeBase64, hashPayload } from "../extension/lib/flow-release/verify.js";
import { FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_DEVICE_NAME_KEY } from "../extension/lib/flow-release/index.js";
import { FLOW_TASK_POLL_ALARM } from "../extension/lib/flow-release/task-contract.js";
import { createFlowTaskPoller } from "../extension/lib/flow-release/task-poller.js";
import { createBridgeExecutor } from "../extension/lib/relay/bridge-executor.js";
import { createRelayClient, RELAY_KEEPALIVE_ALARM } from "../extension/lib/relay/client.js";
import {
  loadRelayConfig,
  PROFILE_MARKER_STORAGE_KEY,
  RELAY_CONFIG_STORAGE_KEY,
  saveRelayConfig,
} from "../extension/lib/relay/identity.js";
import { hmacSha256Hex } from "../extension/lib/relay/protocol.js";
import { bootstrapRelay, unregisterRelay } from "./pagelens-host.mjs";
import { acceptWebSocket, connectWebSocket } from "./relay-ws.mjs";
import { createRelayDaemon, requestRelayControl } from "./relay-daemon.mjs";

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

function editionForIndustry(industryCode) {
  const code = String(industryCode ?? "").trim();
  if (!code) return "1";
  if (/^\d+$/u.test(code)) return `0-${code}`;
  return "1";
}

function scopeVaultFile(baseUrl, scope) {
  const key = JSON.stringify([baseUrl, scopeKey(scope)]);
  const digest = createHash("sha256").update(key).digest("hex");
  return `relay-auth.${digest}.vault`;
}

function listScopeVaults(privateDir) {
  return readdirSync(privateDir)
    .filter(name => /^relay-auth\.[a-f0-9]{64}\.vault$/u.test(name))
    .sort();
}

function readDeviceVault(privateDir) {
  const name = "relay-devices.vault";
  const bytes = readFileSync(path.join(privateDir, name));
  const key = readFileSync(path.join(privateDir, "local.key"));
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(name));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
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

async function createSignedRelease(flowId = "web-page-collector", { keyPair = null } = {}) {
  const { publicKey, privateKey } = keyPair ?? generateKeyPairSync("ed25519");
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

async function createSignedReleaseSet(flowIds) {
  const keyPair = generateKeyPairSync("ed25519");
  const releases = new Map();
  for (const flowId of flowIds) {
    releases.set(flowId, await createSignedRelease(flowId, { keyPair }));
  }
  const spki = keyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { spki, releases };
}

function startCloud(signedRelease, options = {}) {
  const tasks = [];
  const calls = [];
  const reports = [];
  const activeStreams = new Set();
  const streamsByScope = new Map();
  const tokenScope = new Map();
  const revokedDevices = new Set();
  let machineDenied = false;
  let streamRevoked = false;
  let releaseEpoch = 0;
  let requestHook = typeof options?.onRequest === "function" ? options.onRequest : null;

  const releaseMap = new Map();
  const extraReleases = options?.flowReleases;
  if (extraReleases instanceof Map) {
    for (const [id, rel] of extraReleases.entries()) {
      releaseMap.set(rel?.envelope?.flowId || id, rel);
    }
  } else if (Array.isArray(extraReleases)) {
    for (const rel of extraReleases) {
      if (rel?.envelope?.flowId) releaseMap.set(rel.envelope.flowId, rel);
    }
  } else if (extraReleases && typeof extraReleases === "object") {
    for (const [id, rel] of Object.entries(extraReleases)) {
      releaseMap.set(rel?.envelope?.flowId || id, rel);
    }
  }
  if (releaseMap.size === 0 && signedRelease) {
    releaseMap.set(signedRelease.envelope?.flowId || "web-page-collector", signedRelease);
  }
  const signingKeys = {};
  if (signedRelease?.spki) {
    signingKeys[signedRelease.envelope?.signingKeyId || "alpha-key"] = signedRelease.spki;
  }
  for (const rel of releaseMap.values()) {
    if (rel?.spki) {
      signingKeys[rel.envelope?.signingKeyId || "alpha-key"] = rel.spki;
    }
  }

  const flowBody = (kind, body = {}) => {
    const serverTime = new Date().toISOString();
    if (kind === "catalog") {
      return {
        ok: true,
        serverTime,
        flows: [...releaseMap.values()].map(rel => ({
          flow_id: rel.envelope.flowId,
          decision: "allow",
          title: `Flow ${rel.envelope.flowId}`,
          version: rel.envelope.version,
          channel: rel.envelope.channel,
          release: rel.envelope,
          params_cap: { maxChars: 100 },
          offline_policy: "fail_closed",
          ttl_sec: 0,
        })),
      };
    }
    if (kind === "resolve") {
      const requested = Array.isArray(body?.flows) && body.flows.length > 0
        ? body.flows
          .map(item => (typeof item === "string" ? item : String(item?.flow_id || item?.flowId || "").trim()))
          .filter(Boolean)
        : [...releaseMap.keys()];
      return {
        ok: true,
        serverTime,
        flows: requested.map(flowId => {
          const rel = releaseMap.get(flowId);
          if (!rel) return { flow_id: flowId, decision: "none" };
          return {
            flow_id: flowId,
            decision: "allow",
            unchanged: false,
            release: rel.envelope,
            params_cap: { maxChars: 100 },
            offline_policy: "fail_closed",
            ttl_sec: 0,
          };
        }),
      };
    }
    if (kind === "payload") {
      const requestedFlowId = String(body?.flow_id || body?.flowId || "").trim();
      const rel = releaseMap.get(requestedFlowId) ?? releaseMap.values().next().value ?? signedRelease;
      return {
        ok: true,
        serverTime,
        payload: rel.payload,
        release: rel.envelope,
      };
    }
    return { ok: true, keys: { ...signingKeys } };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    try {
      const industryCode = String(req.headers["x-industry-code"] || "");
      const headerUser = String(req.headers["x-pl-test-user"] || "");
      const baseScope = SCOPES.get(headerUser);
      const browserScope = baseScope
        ? { ...baseScope, edition: editionForIndustry(industryCode) }
        : undefined;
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
      const reqDeviceId = String(incoming.body?.deviceId || incoming.body?.device_id || "");
      calls.push({
        path: pathname,
        method: req.method,
        token: incoming.token,
        userId: relayScope?.userId || headerUser,
        edition: (relayScope || browserScope)?.edition,
        industryCode,
        deviceId: reqDeviceId,
        relayFrame: incoming.relayFrame,
        relayMode: incoming.body?.relayMode || "",
        busy: incoming.body?.busy === true,
      });

      const rejectIfDeviceRevoked = () => {
        if (reqDeviceId && revokedDevices.has(reqDeviceId)) {
          json(res, 410, { ok: false, code: "device_revoked", error: "device_revoked", deviceId: reqDeviceId });
          return true;
        }
        return false;
      };

      const maybeAwaitHook = async (scope, routeKind) => {
        if (!requestHook) return true;
        let aborted = false;
        const abortListeners = new Set();
        const markAborted = () => {
          if (aborted || res.writableEnded) return;
          aborted = true;
          for (const listener of abortListeners) {
            try { listener(); } catch {}
          }
          abortListeners.clear();
        };
        const onResClose = () => {
          if (!res.writableEnded) markAborted();
        };
        req.once("aborted", markAborted);
        res.once("close", onResClose);
        try {
          await requestHook({
            req,
            res,
            pathname,
            routeKind,
            method: req.method,
            scope,
            token: incoming.token,
            body: incoming.body,
            deviceId: reqDeviceId,
            industryCode,
            isAborted: () => aborted || req.aborted || (res.destroyed && !res.writableEnded),
            onAbort(fn) {
              if (aborted || req.aborted || (res.destroyed && !res.writableEnded)) {
                fn();
                return;
              }
              abortListeners.add(fn);
            },
          });
        } finally {
          req.off("aborted", markAborted);
          res.off("close", onResClose);
          abortListeners.clear();
        }
        return !aborted && !req.aborted && !res.destroyed && !res.writableEnded;
      };

      if (req.method === "POST" && pathname === "/api/pagelens/relays/issue") {
        const scope = browserScope;
        if (!scope) {
          json(res, 401, { ok: false, code: "auth_required" });
          return;
        }
        if (options?.denyRelayIssue) {
          json(res, 503, { ok: false, code: "mint_unavailable" });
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
        || /^\/api\/pagelens\/relays\/flows\/(catalog|resolve|payload|keys)$/u.test(pathname)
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
        if (rejectIfDeviceRevoked()) return;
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
        activeStreams.add(res);
        let scopeSet = streamsByScope.get(key);
        if (!scopeSet) {
          scopeSet = new Set();
          streamsByScope.set(key, scopeSet);
        }
        scopeSet.add(res);
        res.once("close", () => {
          activeStreams.delete(res);
          const currentSet = streamsByScope.get(key);
          if (currentSet) {
            currentSet.delete(res);
            if (currentSet.size === 0) streamsByScope.delete(key);
          }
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
        if (rejectIfDeviceRevoked()) return;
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
        if (rejectIfDeviceRevoked()) return;
        if (!(await maybeAwaitHook(scope, "poll"))) return;
        const index = incoming.body.busy ? -1 : tasks.findIndex(
          task => task.scopeKey === scopeKey(scope) && task.targetDeviceId === incoming.body.deviceId,
        );
        const task = index >= 0 ? publicTask(tasks.splice(index, 1)[0]) : null;
        json(res, 200, { ok: true, nextPollAfterMs: 100, ...(task ? { task } : {}) });
        return;
      }

      const relayFlow = pathname.match(/^\/api\/pagelens\/relays\/flows\/(catalog|resolve|payload|keys)$/u);
      const legacyFlow = pathname.match(/^\/api\/pagelens\/flows\/(catalog|resolve|payload|keys)$/u);
      if (req.method === "POST" && (relayFlow || legacyFlow)) {
        const scope = relayFlow ? relayScope : browserScope;
        if (!scope) {
          json(res, 401, { ok: false, code: "relay_unauthorized" });
          return;
        }
        if (rejectIfDeviceRevoked()) return;
        const flowOp = (relayFlow || legacyFlow)[1];
        if (!(await maybeAwaitHook(scope, flowOp))) return;
        json(res, 200, flowBody(flowOp, incoming.body));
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

  function liveStreams(scope) {
    const key = scopeKey(scope);
    const set = streamsByScope.get(key);
    if (!set) return [];
    const live = [];
    for (const stream of set) {
      if (!stream.destroyed && !stream.writableEnded) {
        live.push(stream);
      } else {
        set.delete(stream);
        activeStreams.delete(stream);
      }
    }
    if (set.size === 0) streamsByScope.delete(key);
    return live;
  }

  function emitEvent(scope, eventName, data = {}) {
    const streams = liveStreams(scope);
    if (!streams.length) return false;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of streams) stream.write(frame);
    return true;
  }

  return {
    calls,
    reports,
    activeStreams,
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
    setRequestHook(fn) {
      requestHook = typeof fn === "function" ? fn : null;
    },
    revokeDevice(deviceId) {
      if (deviceId) revokedDevices.add(String(deviceId));
    },
    unrevokeDevice(deviceId) {
      if (deviceId) revokedDevices.delete(String(deviceId));
    },
    hasStream(scope) {
      return liveStreams(scope).length > 0;
    },
    closeStream(scope) {
      const streams = liveStreams(scope);
      if (!streams.length) return false;
      streamsByScope.delete(scopeKey(scope));
      for (const stream of streams) {
        activeStreams.delete(stream);
        stream.end();
      }
      return true;
    },
    enqueue(scope, task) {
      tasks.push({ ...task, scopeKey: scopeKey(scope) });
    },
    queued(taskId) {
      return tasks.some(task => task.taskId === taskId);
    },
    emitEvent,
    wake(scope, data) {
      return emitEvent(scope, "task.available", data);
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

function createAlarmsSpy() {
  const created = [];
  const cleared = [];
  const active = new Map();
  return {
    created,
    cleared,
    active,
    async create(name, info = {}) {
      const entry = { name, ...info };
      created.push(entry);
      active.set(name, entry);
    },
    async clear(name) {
      cleared.push(name);
      return active.delete(name);
    },
    async get(name) {
      return active.get(name);
    },
  };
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
    if (child.exitCode != null || child.signalCode != null) {
      await closed;
      return;
    }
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
    return { port, privateDir, stop, getStderr: () => stderr };
  } catch (error) {
    await stop();
    throw new Error(`relay daemon did not become healthy: ${error.message}${stderr ? `\n${stderr.trim()}` : ""}`, { cause: error });
  }
}

async function startRelayFixture(t, signedRelease, label, cloudOptions) {
  const cloud = startCloud(signedRelease, cloudOptions);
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
  alarms = createAlarmsSpy(),
}) {
  const fetchFn = fetchImpl ?? browserFetch(daemon.port, scope.userId);
  const poller = createFlowTaskPoller({
    storage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: fetchFn,
    alarms,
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
      if (msg?.op === "relay.unregister") {
        return unregisterRelay(msg, {
          callerExtensionId: EXT_ID,
          privateDir: daemon.privateDir,
        });
      }
      if (msg?.op === "relay.bootstrap") {
        const booted = await requestRelayControl("bootstrap", {
          extensionId: EXT_ID,
          deviceId: msg.deviceId,
          scope: msg.scope,
          baseUrl: msg.baseUrl,
        }, { privateDir: daemon.privateDir });
        return {
          op: "relay.bootstrap",
          ...booted,
          ...(booted?.ok === false && booted?.code === "device_revoked" && booted?.status == null ? { status: 410 } : {}),
        };
      }
      return { ok: false, op: msg?.op || "", code: "unsupported" };
    },
    alarms,
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
  });
  poller.attachRelayClient(client);
  return { client, poller, alarms };
}

function createFollower({
  daemon,
  storage,
  onBridge,
  executor,
  executors,
  userId = "",
  fetchImpl,
  createWebSocket = openSocket,
  onStatusChange,
  alarms = createAlarmsSpy(),
}) {
  const bridgeCalls = [];
  const fetchFn = fetchImpl ?? browserFetch(daemon.port, userId);
  const poller = createFlowTaskPoller({
    storage,
    sessionStorage: createMemoryStorage(),
    packagedDefaults: { enabled: false },
    fetchImpl: fetchFn,
    alarms,
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
    executors: executors ?? (executor ? { "web-page-collector": executor } : {}),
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
    alarms,
    runtime: runtimeFor(),
    navigator: { userAgent: "Mozilla/5.0 AdsPower Chrome/124.0.0.0", platform: "MacIntel" },
  });
  poller.attachRelayClient(client);
  return { client, poller, bridgeCalls, alarms };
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
      alarms: createAlarmsSpy(),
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

test("401 relay_unauthorized permanently revokes scope without leader_proxy fallback and blocks direct polling resurrection", { timeout: 30_000 }, async (t) => {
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
    const [revokedA, revokedB, pollerRevokedA, pollerRevokedB] = await Promise.all([
      waitFor(async () => {
        const status = await leaderA.client.getStatus();
        return status.state === "revoked" ? status : null;
      }, "leader A client revoked"),
      waitFor(async () => {
        const status = await followerB.client.getStatus();
        return status.state === "revoked" ? status : null;
      }, "follower B client revoked"),
      waitFor(async () => {
        const status = await leaderA.poller.getStatus();
        return status.state === "revoked" ? status : null;
      }, "leader A poller revoked"),
      waitFor(async () => {
        const status = await followerB.poller.getStatus();
        return status.state === "revoked" ? status : null;
      }, "follower B poller revoked"),
    ]);

    assert.equal(revokedA.connected, false);
    assert.equal(revokedA.isAuthLeader, false);
    assert.equal(revokedA.hasBrowserToken, false);
    assert.equal(revokedB.connected, false);
    assert.equal(revokedB.hasBrowserToken, false);
    assert.equal(leaderA.client.isActiveAndConnected(), false);
    assert.equal(followerB.client.isActiveAndConnected(), false);

    assert.equal(pollerRevokedA.state, "revoked");
    assert.equal(pollerRevokedA.deviceId, "");
    assert.equal(pollerRevokedB.state, "revoked");
    assert.equal(pollerRevokedB.deviceId, "");

    const persistedRevokedA = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
    assert.equal(persistedRevokedA?.revoked, true);
    assert.equal(persistedRevokedA?.revokedDeviceId, "pl-e2e-revoke-leader");
    assert.equal(await storageA.get(FLOW_RELEASE_DEVICE_ID_KEY), undefined);
    assert.equal((await loadRelayConfig(storageA)).browserToken, "");
    assert.equal((await loadRelayConfig(storageA)).enabled, false);
    assert.equal((await loadRelayConfig(storageB)).browserToken, "");
    assert.equal((await loadRelayConfig(storageB)).enabled, false);
    assert.deepEqual(listScopeVaults(daemon.privateDir), []);
    assert.equal(leaderA.alarms.active.size, 0);
    assert.equal(followerB.alarms.active.size, 0);

    // Firing keepalive/poll alarms or kicking after revocation must NOT resurrect direct polling or relay reconnect.
    const callsAfterRevoke = cloud.calls.length;
    await Promise.all([
      leaderA.client.onAlarm({ name: RELAY_KEEPALIVE_ALARM }),
      leaderA.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }),
      leaderA.poller.kick(),
      followerB.client.onAlarm({ name: RELAY_KEEPALIVE_ALARM }),
      followerB.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 150));

    assert.equal(
      cloud.calls.some(call => call.path === "/api/pagelens/flows/tasks/poll"),
      false,
      "revoked leader MUST send zero direct /api/pagelens/flows/tasks/poll requests",
    );
    assert.equal(cloud.calls.length, callsAfterRevoke);
    assert.equal(cloud.activeStreams.size, 0);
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
    alarms: createAlarmsSpy(),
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

test("E1: Scenario A relay.revoked deletes SCOPE_A vault, aborts in-flight task without late report, stops alarms, and isolates SCOPE_C", { timeout: 30_000 }, async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "e1-scenario-a");
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const storageC = createMemoryStorage();
  const storageD = createMemoryStorage();

  let taskStarted = false;
  let taskAborted = false;

  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    executor: async (_params, opts) => {
      taskStarted = true;
      await new Promise(resolve => {
        if (opts.signal?.aborted) {
          taskAborted = true;
          resolve();
          return;
        }
        opts.signal?.addEventListener("abort", () => {
          taskAborted = true;
          resolve();
        }, { once: true });
      });
      return { shouldNeverReport: true };
    },
  });
  const leaderC = createLeader({ daemon, baseUrl, scope: SCOPE_C, storage: storageC });
  const followerD = createFollower({
    daemon,
    storage: storageD,
    executor: async (params, opts) => ({
      collectedFrom: params.url,
      verifiedSelector: opts.remotePayload.selectors.title,
    }),
  });

  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    leaderC.storage = storageC;
    leaderC.spki = signedRelease.spki;
    leaderC.expectMode = "relay_token";

    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e1-leader-a", "E1 Leader A");
    await bootLeader(leaderC, baseUrl, SCOPE_C, "pl-e1-leader-c", "E1 Leader C");

    const seedKeys = { "alpha-key": signedRelease.spki };
    await storageA.set(FLOW_RELEASE_STORAGE_KEYS.keys, { keys: seedKeys });
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "E1 Follower B",
      accountSlot: "slot-e1-b",
      trustedPublicKeys: seedKeys,
    });
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.keys, { keys: seedKeys });
    await storageD.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "E1 Follower D",
      accountSlot: "slot-e1-d",
      trustedPublicKeys: seedKeys,
    });

    const codeB = await leaderA.client.requestPairCode();
    assert.equal(codeB.ok, true);
    const pairedB = await followerB.client.pair({ code: codeB.code, port: daemon.port });
    assert.equal(pairedB.ok, true);

    const codeD = await leaderC.client.requestPairCode();
    assert.equal(codeD.ok, true);
    const pairedD = await followerD.client.pair({ code: codeD.code, port: daemon.port });
    assert.equal(pairedD.ok, true);

    await Promise.all([
      waitFor(async () => {
        const status = await followerB.client.getStatus();
        return status.connected && status.mode === "relay_token" && status.browserCount === 2 ? status : null;
      }, "E1 follower B relay_token"),
      waitFor(async () => {
        const status = await followerD.client.getStatus();
        return status.connected && status.mode === "relay_token" && status.browserCount === 2 ? status : null;
      }, "E1 follower D relay_token"),
      waitFor(() => cloud.hasStream(SCOPE_A) && cloud.hasStream(SCOPE_C) && cloud.activeStreams.size === 2, "E1 both SSE streams open"),
      waitForIdlePoll(cloud, SCOPE_A, pairedB.deviceId),
      waitForIdlePoll(cloud, SCOPE_C, pairedD.deviceId),
    ]);

    const vaultA = path.join(daemon.privateDir, scopeVaultFile(baseUrl, SCOPE_A));
    const vaultC = path.join(daemon.privateDir, scopeVaultFile(baseUrl, SCOPE_C));
    assert.equal(existsSync(vaultA), true, "SCOPE_A vault must exist before revocation");
    assert.equal(existsSync(vaultC), true, "SCOPE_C vault must exist before revocation");
    assert.equal(leaderA.alarms.active.has(RELAY_KEEPALIVE_ALARM), true);
    assert.equal(followerB.alarms.active.has(RELAY_KEEPALIVE_ALARM), true);

    // Dispatch an in-flight Flow task on Follower B and wait until executor is actively running.
    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e1_inflight",
      flowId: "web-page-collector",
      leaseToken: "lease_e1_inflight",
      capabilityKind: "flow",
      targetDeviceId: pairedB.deviceId,
      params: { url: "https://example.com/e1-inflight" },
    });
    assert.equal(cloud.wake(SCOPE_A, {
      taskId: "plt_e1_inflight",
      targetDeviceId: pairedB.deviceId,
      flowId: "web-page-collector",
      capabilityKind: "flow",
    }), true);
    await waitFor(() => taskStarted, "E1 in-flight task started");

    // Trigger Scenario A revocation on SCOPE_A via SSE relay.revoked.
    assert.equal(cloud.emitEvent(SCOPE_A, "relay.revoked", { reason: "relay_revoked" }), true);

    const [clientRevokedA, clientRevokedB, pollerRevokedA, pollerRevokedB] = await Promise.all([
      waitFor(async () => {
        const s = await leaderA.client.getStatus();
        return s.state === "revoked" ? s : null;
      }, "E1 leader A client revoked"),
      waitFor(async () => {
        const s = await followerB.client.getStatus();
        return s.state === "revoked" ? s : null;
      }, "E1 follower B client revoked"),
      waitFor(async () => {
        const s = await leaderA.poller.getStatus();
        return s.state === "revoked" ? s : null;
      }, "E1 leader A poller revoked"),
      waitFor(async () => {
        const s = await followerB.poller.getStatus();
        return s.state === "revoked" ? s : null;
      }, "E1 follower B poller revoked"),
      waitFor(() => taskAborted, "E1 in-flight task aborted"),
      waitFor(() => !existsSync(vaultA), "E1 SCOPE_A vault deleted"),
      waitFor(() => cloud.activeStreams.size === 1 && !cloud.hasStream(SCOPE_A) && cloud.hasStream(SCOPE_C), "E1 only SCOPE_C SSE remains"),
    ]);

    // Vault isolation: SCOPE_A deleted, SCOPE_C intact.
    assert.equal(existsSync(vaultA), false);
    assert.equal(existsSync(vaultC), true);
    assert.deepEqual(listScopeVaults(daemon.privateDir), [scopeVaultFile(baseUrl, SCOPE_C)]);

    // Revoked state, cleared credentials & deviceId, persisted revokedState, preserved Ed25519 keys.
    assert.equal(clientRevokedA.connected, false);
    assert.equal(clientRevokedB.connected, false);
    assert.equal(pollerRevokedA.state, "revoked");
    assert.equal(pollerRevokedA.deviceId, "");
    assert.equal(pollerRevokedB.state, "revoked");
    assert.equal(pollerRevokedB.deviceId, "");

    const [relayCfgA, relayCfgB] = await Promise.all([loadRelayConfig(storageA), loadRelayConfig(storageB)]);
    assert.equal(relayCfgA.browserToken, "");
    assert.equal(relayCfgA.enabled, false);
    assert.equal(relayCfgB.browserToken, "");
    assert.equal(relayCfgB.enabled, false);

    const [flowCfgA, flowCfgB, devIdA, devIdB, revokedStateA, revokedStateB, keysA, keysB] = await Promise.all([
      storageA.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storageB.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storageA.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storageB.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storageA.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
      storageB.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
      storageA.get(FLOW_RELEASE_STORAGE_KEYS.keys),
      storageB.get(FLOW_RELEASE_STORAGE_KEYS.keys),
    ]);
    assert.equal(devIdA, undefined);
    assert.equal(devIdB, undefined);
    assert.equal(flowCfgA.deviceId, undefined);
    assert.equal(flowCfgB.deviceId, undefined);
    assert.equal(revokedStateA?.revoked, true);
    assert.equal(revokedStateA?.revokedDeviceId, "pl-e1-leader-a");
    assert.equal(revokedStateB?.revoked, true);
    assert.equal(revokedStateB?.revokedDeviceId, pairedB.deviceId);
    assert.deepEqual(flowCfgA.trustedPublicKeys, seedKeys);
    assert.deepEqual(flowCfgB.trustedPublicKeys, seedKeys);
    assert.deepEqual(keysA, { keys: seedKeys });
    assert.deepEqual(keysB, { keys: seedKeys });

    // In-flight task aborted with ZERO late task.report reaching cloud.
    assert.equal(taskAborted, true);

    // Keepalive & poll alarms cleared; invoking onAlarm() produces ZERO reconnect or direct poll requests.
    assert.equal(leaderA.alarms.active.size, 0);
    assert.equal(followerB.alarms.active.size, 0);
    assert.equal(leaderA.alarms.cleared.includes(RELAY_KEEPALIVE_ALARM), true);
    assert.equal(leaderA.alarms.cleared.includes(FLOW_TASK_POLL_ALARM), true);
    assert.equal(followerB.alarms.cleared.includes(RELAY_KEEPALIVE_ALARM), true);
    assert.equal(followerB.alarms.cleared.includes(FLOW_TASK_POLL_ALARM), true);

    const callsBeforeAlarms = cloud.calls.length;
    await Promise.all([
      leaderA.client.onAlarm({ name: RELAY_KEEPALIVE_ALARM }),
      leaderA.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }),
      followerB.client.onAlarm({ name: RELAY_KEEPALIVE_ALARM }),
      followerB.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 150));

    const scopeACallsAfterAlarms = cloud.calls.slice(callsBeforeAlarms).filter(c => c.userId === SCOPE_A.userId);
    assert.equal(scopeACallsAfterAlarms.length, 0, "revoked SCOPE_A must emit zero reconnect/poll requests on alarm");
    assert.equal(cloud.calls.some(c => c.path === "/api/pagelens/flows/tasks/poll"), false);
    assert.equal(cloud.reports.some(r => r.taskId === "plt_e1_inflight"), false, "aborted task must never send a late report");

    // Account C remains completely isolated: SSE open (size === 1) and Follower D completes a real task cleanly.
    assert.equal(cloud.activeStreams.size, 1);
    assert.equal(cloud.hasStream(SCOPE_C), true);
    cloud.enqueue(SCOPE_C, {
      taskId: "plt_e1_scope_c_ok",
      flowId: "web-page-collector",
      leaseToken: "lease_e1_scope_c",
      capabilityKind: "flow",
      targetDeviceId: pairedD.deviceId,
      params: { url: "https://example.com/scope-c-isolated" },
    });
    assert.equal(cloud.wake(SCOPE_C, {
      taskId: "plt_e1_scope_c_ok",
      targetDeviceId: pairedD.deviceId,
      flowId: "web-page-collector",
      capabilityKind: "flow",
    }), true);
    const reportD = await waitFor(
      () => cloud.reports.find(r => r.taskId === "plt_e1_scope_c_ok") || null,
      "E1 SCOPE_C follower D task report",
    );
    assert.equal(reportD.status, "succeeded");
    assert.equal(reportD.deviceId, pairedD.deviceId);
    assert.equal(reportD.userId, SCOPE_C.userId);
    assert.deepEqual(reportD.result, {
      collectedFrom: "https://example.com/scope-c-isolated",
      verifiedSelector: "h1",
    });
    assert.equal(cloud.activeStreams.size, 1);
    assert.equal(cloud.reports.some(r => r.taskId === "plt_e1_inflight"), false);
  } finally {
    await stopBrowser(followerD);
    await stopBrowser(leaderC);
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});

test("E2: Scenario B single-device revocation (SSE device.revoked in relay_token AND 410 device_revoked in leader_proxy)", { timeout: 30_000 }, async (t) => {
  await t.test("SSE device.revoked in relay_token mode revokes only Follower B1 while Leader A & Follower B2 keep serving", { timeout: 30_000 }, async (st) => {
    const signedRelease = await createSignedRelease();
    const { cloud, baseUrl, daemon } = await startRelayFixture(st, signedRelease, "e2-sse-device-revoke");
    const storageA = createMemoryStorage();
    const storageB1 = createMemoryStorage();
    const storageB2 = createMemoryStorage();

    const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
    const followerB1 = createFollower({ daemon, storage: storageB1 });
    const followerB2 = createFollower({
      daemon,
      storage: storageB2,
      executor: async (params, opts) => ({
        collectedFrom: params.url,
        verifiedSelector: opts.remotePayload.selectors.title,
      }),
    });

    try {
      leaderA.storage = storageA;
      leaderA.spki = signedRelease.spki;
      leaderA.expectMode = "relay_token";
      await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2-sse-leader", "E2 SSE Leader");

      for (const [store, name, slot] of [
        [storageB1, "E2 Follower B1", "slot-e2-b1"],
        [storageB2, "E2 Follower B2", "slot-e2-b2"],
      ]) {
        await store.set(FLOW_RELEASE_STORAGE_KEYS.config, {
          enabled: false,
          deviceName: name,
          accountSlot: slot,
          trustedPublicKeys: { "alpha-key": signedRelease.spki },
        });
      }

      const code1 = await leaderA.client.requestPairCode();
      assert.equal(code1.ok, true);
      const pairedB1 = await followerB1.client.pair({ code: code1.code, port: daemon.port });
      assert.equal(pairedB1.ok, true);

      const code2 = await leaderA.client.requestPairCode();
      assert.equal(code2.ok, true);
      const pairedB2 = await followerB2.client.pair({ code: code2.code, port: daemon.port });
      assert.equal(pairedB2.ok, true);

      await Promise.all([
        waitFor(async () => {
          const s = await followerB1.client.getStatus();
          return s.connected && s.mode === "relay_token" && s.browserCount === 3 ? s : null;
        }, "E2-1 follower B1 connected"),
        waitFor(async () => {
          const s = await followerB2.client.getStatus();
          return s.connected && s.mode === "relay_token" && s.browserCount === 3 ? s : null;
        }, "E2-1 follower B2 connected"),
        waitFor(() => cloud.hasStream(SCOPE_A) && cloud.activeStreams.size === 1, "E2-1 SSE open"),
        waitForIdlePoll(cloud, SCOPE_A, pairedB1.deviceId),
        waitForIdlePoll(cloud, SCOPE_A, pairedB2.deviceId),
      ]);

      const vaultA = path.join(daemon.privateDir, scopeVaultFile(baseUrl, SCOPE_A));
      assert.equal(existsSync(vaultA), true);

      // Emit SSE device.revoked targeting only Follower B1.
      assert.equal(cloud.emitEvent(SCOPE_A, "device.revoked", {
        deviceId: pairedB1.deviceId,
        browserId: pairedB1.deviceId,
        reason: "device_revoked",
      }), true);

      const [clientB1, pollerB1] = await Promise.all([
        waitFor(async () => {
          const s = await followerB1.client.getStatus();
          return s.state === "revoked" ? s : null;
        }, "E2-1 follower B1 client revoked"),
        waitFor(async () => {
          const s = await followerB1.poller.getStatus();
          return s.state === "revoked" ? s : null;
        }, "E2-1 follower B1 poller revoked"),
        waitFor(async () => {
          const [sA, sB2] = await Promise.all([leaderA.client.getStatus(), followerB2.client.getStatus()]);
          return sA.connected && sA.mode === "relay_token" && sA.browserCount === 2
            && sB2.connected && sB2.mode === "relay_token" && sB2.browserCount === 2
            ? { sA, sB2 } : null;
        }, "E2-1 Leader A and Follower B2 stay connected with browserCount=2"),
      ]);

      assert.equal(clientB1.connected, false);
      assert.equal(clientB1.hasBrowserToken, false);
      assert.equal(pollerB1.state, "revoked");
      assert.equal(pollerB1.deviceId, "");
      const relayCfgB1 = await loadRelayConfig(storageB1);
      assert.equal(relayCfgB1.browserToken, "");
      assert.equal(relayCfgB1.enabled, false);
      assert.equal(await storageB1.get(FLOW_RELEASE_DEVICE_ID_KEY), undefined);
      assert.equal((await storageB1.get(FLOW_RELEASE_STORAGE_KEYS.revokedState))?.revoked, true);
      assert.equal(followerB1.alarms.active.size, 0);

      // Firing alarms on B1 must not reconnect or direct poll.
      const callsBeforeB1Alarm = cloud.calls.length;
      await Promise.all([
        followerB1.client.onAlarm({ name: RELAY_KEEPALIVE_ALARM }),
        followerB1.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM }),
      ]);
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(
        cloud.calls.slice(callsBeforeB1Alarm).some(c => c.deviceId === pairedB1.deviceId || c.path === "/api/pagelens/flows/tasks/poll"),
        false,
        "revoked B1 must produce zero polls or reconnects",
      );

      // Vault intact, single SSE stream open, Follower B2 receives & completes a real task.
      assert.equal(existsSync(vaultA), true);
      assert.equal(cloud.activeStreams.size, 1);
      assert.equal(cloud.hasStream(SCOPE_A), true);

      cloud.enqueue(SCOPE_A, {
        taskId: "plt_e2_sse_b2_ok",
        flowId: "web-page-collector",
        leaseToken: "lease_e2_sse_b2",
        capabilityKind: "flow",
        targetDeviceId: pairedB2.deviceId,
        params: { url: "https://example.com/e2-b2-sse" },
      });
      assert.equal(cloud.wake(SCOPE_A, {
        taskId: "plt_e2_sse_b2_ok",
        targetDeviceId: pairedB2.deviceId,
        flowId: "web-page-collector",
        capabilityKind: "flow",
      }), true);
      const reportB2 = await waitFor(
        () => cloud.reports.find(r => r.taskId === "plt_e2_sse_b2_ok") || null,
        "E2-1 follower B2 report",
      );
      assert.equal(reportB2.status, "succeeded");
      assert.equal(reportB2.deviceId, pairedB2.deviceId);
      assert.equal(reportB2.relayFrame, true);
      assert.deepEqual(reportB2.result, {
        collectedFrom: "https://example.com/e2-b2-sse",
        verifiedSelector: "h1",
      });
      assert.equal(cloud.activeStreams.size, 1);
    } finally {
      await stopBrowser(followerB2);
      await stopBrowser(followerB1);
      await stopBrowser(leaderA);
    }
  });

  await t.test("leader_proxy 410 device_revoked revokes Follower B1 without logging out Leader A or entering a 2s retry loop", { timeout: 30_000 }, async (st) => {
    const signedRelease = await createSignedRelease();
    const { cloud, baseUrl, daemon } = await startRelayFixture(st, signedRelease, "e2-proxy-410");
    cloud.setMachineDenied(true);

    const storageA = createMemoryStorage();
    const storageB1 = createMemoryStorage();
    const storageB2 = createMemoryStorage();

    const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
    const followerB1 = createFollower({ daemon, storage: storageB1 });
    const followerB2 = createFollower({
      daemon,
      storage: storageB2,
      executor: async (params, opts) => ({
        collectedFrom: params.url,
        verifiedSelector: opts.remotePayload.selectors.title,
      }),
    });

    try {
      leaderA.storage = storageA;
      leaderA.spki = signedRelease.spki;
      leaderA.expectMode = "leader_proxy";
      await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e2-proxy-leader", "E2 Proxy Leader");

      for (const [store, name, slot] of [
        [storageB1, "E2 Proxy B1", "slot-e2-proxy-b1"],
        [storageB2, "E2 Proxy B2", "slot-e2-proxy-b2"],
      ]) {
        await store.set(FLOW_RELEASE_STORAGE_KEYS.config, {
          enabled: false,
          deviceName: name,
          accountSlot: slot,
          trustedPublicKeys: { "alpha-key": signedRelease.spki },
        });
      }

      const code1 = await leaderA.client.requestPairCode();
      assert.equal(code1.ok, true);
      const pairedB1 = await followerB1.client.pair({ code: code1.code, port: daemon.port });
      assert.equal(pairedB1.ok, true);

      const code2 = await leaderA.client.requestPairCode();
      assert.equal(code2.ok, true);
      const pairedB2 = await followerB2.client.pair({ code: code2.code, port: daemon.port });
      assert.equal(pairedB2.ok, true);

      await Promise.all([
        waitFor(async () => {
          const s = await followerB1.client.getStatus();
          return s.connected && s.mode === "leader_proxy" && s.browserCount === 3 ? s : null;
        }, "E2-2 follower B1 leader_proxy"),
        waitFor(async () => {
          const s = await followerB2.client.getStatus();
          return s.connected && s.mode === "leader_proxy" && s.browserCount === 3 ? s : null;
        }, "E2-2 follower B2 leader_proxy"),
        waitForIdlePoll(cloud, SCOPE_A, pairedB1.deviceId, { route: "/api/pagelens/flows/tasks/poll" }),
        waitForIdlePoll(cloud, SCOPE_A, pairedB2.deviceId, { route: "/api/pagelens/flows/tasks/poll" }),
      ]);

      // Mark Follower B1 revoked on cloud (returns 410 device_revoked) and trigger an immediate poll for B1.
      cloud.revokeDevice(pairedB1.deviceId);
      const savedB1 = await storageB1.get(FLOW_RELEASE_STORAGE_KEYS.config);
      await storageB1.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...savedB1, accountSlot: "slot-e2-proxy-b1-trigger" });
      assert.equal(await followerB1.client.pushDeviceStatus(), true);

      const [clientB1, pollerB1, leaderStatusAfter] = await Promise.all([
        waitFor(async () => {
          const s = await followerB1.client.getStatus();
          return s.state === "revoked" ? s : null;
        }, "E2-2 follower B1 client revoked on 410"),
        waitFor(async () => {
          const s = await followerB1.poller.getStatus();
          return s.state === "revoked" ? s : null;
        }, "E2-2 follower B1 poller revoked on 410"),
        waitFor(async () => {
          const s = await leaderA.client.getStatus();
          return s.connected && s.isAuthLeader && s.mode === "leader_proxy" && s.browserCount === 2 ? s : null;
        }, "E2-2 Leader A stays AuthLeader in leader_proxy with browserCount=2"),
      ]);

      assert.equal(clientB1.connected, false);
      assert.equal(clientB1.hasBrowserToken, false);
      assert.equal(pollerB1.state, "revoked");
      assert.equal(pollerB1.deviceId, "");
      const relayCfgB1 = await loadRelayConfig(storageB1);
      assert.equal(relayCfgB1.browserToken, "");
      assert.equal(relayCfgB1.enabled, false);
      assert.equal(await storageB1.get(FLOW_RELEASE_DEVICE_ID_KEY), undefined);
      assert.equal((await storageB1.get(FLOW_RELEASE_STORAGE_KEYS.revokedState))?.revoked, true);
      assert.equal(followerB1.alarms.active.size, 0);

      assert.equal(leaderStatusAfter.connected, true);
      assert.equal(leaderStatusAfter.isAuthLeader, true);
      assert.equal(leaderStatusAfter.mode, "leader_proxy");

      const b1PollCountAfterRevoke = cloud.calls.filter(
        c => c.path === "/api/pagelens/flows/tasks/poll" && c.deviceId === pairedB1.deviceId,
      ).length;

      // Enqueue a real task for Follower B2 through Leader A, and wait >2.2s to verify zero 2s retry loop for B1.
      cloud.enqueue(SCOPE_A, {
        taskId: "plt_e2_proxy_b2_ok",
        flowId: "web-page-collector",
        leaseToken: "lease_e2_proxy_b2",
        capabilityKind: "flow",
        targetDeviceId: pairedB2.deviceId,
        params: { url: "https://example.com/e2-b2-proxy" },
      });
      const savedB2 = await storageB2.get(FLOW_RELEASE_STORAGE_KEYS.config);
      await storageB2.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...savedB2, accountSlot: "slot-e2-proxy-b2-run" });
      assert.equal(await followerB2.client.pushDeviceStatus(), true);

      const [reportB2] = await Promise.all([
        waitFor(
          () => cloud.reports.find(r => r.taskId === "plt_e2_proxy_b2_ok") || null,
          "E2-2 follower B2 task report via Leader A",
        ),
        (async () => {
          await followerB1.client.onAlarm({ name: RELAY_KEEPALIVE_ALARM });
          await followerB1.poller.onAlarm({ name: FLOW_TASK_POLL_ALARM });
          await new Promise(resolve => setTimeout(resolve, 2_300));
        })(),
      ]);

      assert.equal(reportB2.status, "succeeded");
      assert.equal(reportB2.deviceId, pairedB2.deviceId);
      assert.equal(reportB2.relayFrame, false);
      assert.deepEqual(reportB2.result, {
        collectedFrom: "https://example.com/e2-b2-proxy",
        verifiedSelector: "h1",
      });

      const b1PollCountFinal = cloud.calls.filter(
        c => c.path === "/api/pagelens/flows/tasks/poll" && c.deviceId === pairedB1.deviceId,
      ).length;
      assert.equal(b1PollCountFinal, b1PollCountAfterRevoke, "revoked B1 must NOT enter a 2s polling retry loop");

      const finalLeader = await leaderA.client.getStatus();
      assert.equal(finalLeader.connected, true);
      assert.equal(finalLeader.isAuthLeader, true);
      assert.equal(finalLeader.mode, "leader_proxy");
    } finally {
      await stopBrowser(followerB2);
      await stopBrowser(followerB1);
      await stopBrowser(leaderA);
    }
  });
});

test("E3: Extension active unregister preserves vault while sibling remains, deletes vault when last device unregisters, and prevents token resurrection across daemon restart", { timeout: 30_000 }, async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "e3-unregister");
  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const followerB = createFollower({ daemon, storage: storageB });

  let freshDaemon = null;
  let staleClient = null;
  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e3-leader-a", "E3 Leader A");

    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "E3 Follower B",
      accountSlot: "slot-e3-b",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const pairedB = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(pairedB.ok, true);

    await Promise.all([
      waitFor(async () => {
        const s = await followerB.client.getStatus();
        return s.connected && s.mode === "relay_token" && s.browserCount === 2 ? s : null;
      }, "E3 follower B relay_token"),
      waitFor(() => cloud.hasStream(SCOPE_A) && cloud.activeStreams.size === 1, "E3 initial SSE open"),
      waitForIdlePoll(cloud, SCOPE_A, pairedB.deviceId),
    ]);

    const vaultPath = path.join(daemon.privateDir, scopeVaultFile(baseUrl, SCOPE_A));
    assert.equal(existsSync(vaultPath), true);

    const oldStreamCall = cloud.calls.find(c => c.path === "/api/pagelens/relays/stream");
    assert.ok(oldStreamCall?.token, "initial relay token must be issued");
    const oldRelayToken = oldStreamCall.token;
    const savedLeaderRelayConfig = await loadRelayConfig(storageA);
    assert.ok(savedLeaderRelayConfig.browserToken);

    // Step 1: Follower B unregisters while Leader A sibling remains -> vault MUST be preserved.
    const unregB = await followerB.client.handleMessage({ type: "pl.relay.unregister", clearVaultIfLast: true });
    assert.equal(unregB.ok, true);

    await waitFor(async () => {
      const s = await leaderA.client.getStatus();
      return s.connected && s.mode === "relay_token" && s.browserCount === 1 ? s : null;
    }, "E3 Leader A stays connected with browserCount=1");

    assert.equal(existsSync(vaultPath), true, "vault MUST stay preserved while Leader A sibling remains");
    assert.equal(cloud.activeStreams.size, 1);
    assert.equal(cloud.hasStream(SCOPE_A), true);
    const relayCfgB = await loadRelayConfig(storageB);
    assert.equal(relayCfgB.browserToken, "");
    assert.equal(relayCfgB.enabled, false);
    assert.equal(relayCfgB.relayId, "");
    assert.equal(followerB.alarms.active.size, 0);

    // Step 2: Leader A (now last device) unregisters -> SSE closes and vault MUST be deleted.
    const unregA = await leaderA.client.unregisterAndDisconnect({ clearVaultIfLast: true });
    assert.equal(unregA.ok, true);
    await leaderA.poller.stop();

    await waitFor(
      () => cloud.activeStreams.size === 0 && !cloud.hasStream(SCOPE_A) && listScopeVaults(daemon.privateDir).length === 0,
      "E3 SSE closed and vault deleted after last device unregistered",
    );

    assert.equal(cloud.activeStreams.size, 0);
    assert.deepEqual(listScopeVaults(daemon.privateDir), []);
    const relayCfgA = await loadRelayConfig(storageA);
    assert.equal(relayCfgA.browserToken, "");
    assert.equal(relayCfgA.enabled, false);
    assert.equal(relayCfgA.relayId, "");
    assert.equal(leaderA.alarms.active.has(RELAY_KEEPALIVE_ALARM), false);
    assert.equal(leaderA.alarms.cleared.includes(RELAY_KEEPALIVE_ALARM), true);

    // Step 3: Stop daemon and start a FRESH daemon on the same privateDir -> ZERO old token resurrection!
    await daemon.stop();
    const callsBeforeRestart = cloud.calls.length;
    freshDaemon = await startDaemon(daemon.privateDir);
    await new Promise(resolve => setTimeout(resolve, 250));

    assert.equal(cloud.activeStreams.size, 0, "fresh daemon must NOT resurrect any SSE stream");
    assert.equal(
      cloud.calls.slice(callsBeforeRestart).some(c => c.token === oldRelayToken),
      false,
      "fresh daemon must NEVER make cloud calls with the old relay token",
    );
    assert.equal(cloud.calls.length, callsBeforeRestart);

    // Reconnecting with old saved browser credentials must fail auth against the fresh daemon.
    const staleStorage = createMemoryStorage();
    await staleStorage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: true,
      baseUrl,
      deviceId: "pl-e3-leader-a",
      deviceName: "Stale Leader A",
    });
    await saveRelayConfig({
      enabled: true,
      port: freshDaemon.port,
      relayId: savedLeaderRelayConfig.relayId,
      browserToken: savedLeaderRelayConfig.browserToken,
      authSeq: savedLeaderRelayConfig.authSeq,
    }, staleStorage);

    staleClient = createRelayClient({
      storage: staleStorage,
      sessionStorage: createMemoryStorage(),
      ports: [freshDaemon.port],
      fetchImpl: browserFetch(freshDaemon.port, SCOPE_A.userId),
      createWebSocket: openSocket,
      nativeSend: async () => null,
      alarms: createAlarmsSpy(),
      runtime: runtimeFor(),
      navigator: { userAgent: "Mozilla/5.0 Chrome/124.0.0.0", platform: "MacIntel" },
    });
    await staleClient.connect();
    const staleStatus = await waitFor(async () => {
      const s = await staleClient.getStatus();
      return s.lastError === "auth_failed" && s.state === "pair_required" ? s : null;
    }, "E3 stale credentials rejected with auth_failed");

    assert.equal(staleStatus.connected, false);
    assert.equal(staleStatus.authenticated, false);
    assert.equal(staleClient.isActiveAndConnected(), false);
    assert.equal(cloud.activeStreams.size, 0);
    assert.equal(cloud.calls.slice(callsBeforeRestart).some(c => c.token === oldRelayToken), false);
  } finally {
    await staleClient?.disconnect({ keepEnabled: false }).catch(() => {});
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
    await freshDaemon?.stop().catch(() => {});
  }
});

test("E4: Cross-industry 0-0 <-> 0-6 <-> 1 continuous switching, 20-flow sync, 5 reconnect rounds, zero errors, and new-deviceId recovery", { timeout: 45_000 }, async (t) => {
  const flowIds = Array.from({ length: 20 }, (_, i) => `flow-${String(i + 1).padStart(2, "0")}`);
  const { spki, releases } = await createSignedReleaseSet(flowIds);
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, releases.get("flow-01"), "e4-matrix", {
    flowReleases: releases,
  });

  const consoleErrors = [];
  const consoleWarns = [];
  const origConsoleError = console.error;
  const origConsoleWarn = console.warn;
  console.error = (...args) => {
    consoleErrors.push(args);
    origConsoleError.apply(console, args);
  };
  console.warn = (...args) => {
    consoleWarns.push(args);
    origConsoleWarn.apply(console, args);
  };

  const leaderSentMessages = [];
  const leaderSnapshots = [];
  const followerSnapshots = [];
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

  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const leaderA = createLeader({
    daemon,
    baseUrl,
    scope: SCOPE_A,
    storage: storageA,
    createWebSocket: spyLeaderSocket,
    onStatusChange: snap => leaderSnapshots.push(snap),
  });
  const followerB = createFollower({
    daemon,
    storage: storageB,
    executors: {
      "flow-01": async (params, opts) => ({
        flowId: opts.remotePayload.flowId,
        collectedFrom: params.url,
        verifiedSelector: opts.remotePayload.selectors.title,
      }),
    },
    onStatusChange: snap => followerSnapshots.push(snap),
  });

  const assertNoProxyScopeMismatch = () => {
    assert.equal(
      leaderSentMessages.some(
        msg => msg?.body?.code === "proxy_scope_mismatch"
          || msg?.code === "proxy_scope_mismatch"
          || msg?.error === "proxy_scope_mismatch",
      ),
      false,
      "Leader WS replies must contain ZERO proxy_scope_mismatch",
    );
    assert.equal(
      leaderSnapshots.some(snap => snap.lastError === "proxy_scope_mismatch"),
      false,
      "Leader snapshots must contain ZERO proxy_scope_mismatch",
    );
    assert.equal(
      followerSnapshots.some(snap => snap.lastError === "proxy_scope_mismatch"),
      false,
      "Follower snapshots must contain ZERO proxy_scope_mismatch",
    );
  };

  try {
    leaderA.storage = storageA;
    leaderA.spki = spki;
    leaderA.expectMode = "relay_token";
    await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e4-leader-a", "E4 Leader A", { industryCode: "0" });

    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "E4 Follower B",
      accountSlot: "slot-e4-b",
      trustedPublicKeys: { "alpha-key": spki },
    });
    const code = await leaderA.client.requestPairCode();
    assert.equal(code.ok, true);
    const pairedB = await followerB.client.pair({ code: code.code, port: daemon.port });
    assert.equal(pairedB.ok, true);

    const industrySteps = [
      { industryCode: "0", expectedEdition: "0-0" },
      { industryCode: "6", expectedEdition: "0-6" },
      { industryCode: "", expectedEdition: "1" },
      { industryCode: "6", expectedEdition: "0-6" },
      { industryCode: "0", expectedEdition: "0-0" },
      { industryCode: "", expectedEdition: "1" },
    ];

    for (let idx = 0; idx < industrySteps.length; idx += 1) {
      const { industryCode, expectedEdition } = industrySteps[idx];
      if (idx > 0) {
        const saved = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.config);
        await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode });
        await leaderA.client.onConfigChanged();
      }

      await waitFor(async () => {
        const [statusA, statusB] = await Promise.all([
          leaderA.client.getStatus(),
          followerB.client.getStatus(),
        ]);
        return statusA.connected && statusA.mode === "relay_token" && statusA.scope?.edition === expectedEdition
          && statusB.connected && statusB.mode === "relay_token" && statusB.scope?.edition === expectedEdition
          && statusB.browserCount === 2
          && cloud.hasStream(SCOPE_A) && cloud.activeStreams.size === 1
          ? { statusA, statusB }
          : null;
      }, `E4 industry step ${idx} (${industryCode || "standard"} -> ${expectedEdition})`);

      const catalogRes = await followerB.client.fetchUpstreamOperation("catalog", {
        shell_version: "0.12.19",
        schema_version_max: 1,
      });
      assert.equal(catalogRes.status, 200);
      assert.equal(catalogRes.body.ok, true);
      assert.equal(catalogRes.body.flows.length, 20);
      assert.equal(catalogRes.verifiedScope?.edition, expectedEdition);

      const resolveRes = await followerB.client.fetchUpstreamOperation("resolve", {
        shell_version: "0.12.19",
        schema_version_max: 1,
        flows: flowIds.map(id => ({ flow_id: id })),
      });
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.body.ok, true);
      assert.equal(resolveRes.body.flows.length, 20);
      assert.equal(resolveRes.body.flows.every(f => f.decision === "allow"), true);
      assert.equal(resolveRes.verifiedScope?.edition, expectedEdition);
      assert.equal(cloud.activeStreams.size, 1);
    }

    // 5 rounds of disconnect/reconnect (SSE close + client forceReconnect).
    for (let round = 1; round <= 5; round += 1) {
      assert.equal(cloud.closeStream(SCOPE_A), true, `E4 round ${round} closeStream`);
      if (round % 2 === 1) {
        await followerB.client.connect({ forceReconnect: true });
      } else {
        await leaderA.client.connect({ forceReconnect: true });
      }
      await waitFor(async () => {
        const [statusA, statusB] = await Promise.all([
          leaderA.client.getStatus(),
          followerB.client.getStatus(),
        ]);
        return statusA.connected && statusA.mode === "relay_token" && statusA.scope?.edition === "1"
          && statusA.isAuthLeader === true
          && statusB.connected && statusB.mode === "relay_token" && statusB.scope?.edition === "1"
          && statusB.browserCount === 2
          && cloud.hasStream(SCOPE_A) && cloud.activeStreams.size === 1
          ? { statusA, statusB }
          : null;
      }, `E4 reconnect round ${round}`);
    }

    assertNoProxyScopeMismatch();
    assert.equal(cloud.activeStreams.size, 1);
    assert.equal(consoleErrors.length, 0, `unexpected console.error: ${JSON.stringify(consoleErrors)}`);
    assert.equal(consoleWarns.length, 0, `unexpected console.warn: ${JSON.stringify(consoleWarns)}`);
    assert.equal(daemon.getStderr(), "", `unexpected daemon stderr: ${daemon.getStderr()}`);

    // Revoke Follower B, clear revoked state, explicitly reconnect with a brand new deviceId !== oldDeviceId,
    // verify clean recovery in relay_token mode, and complete a real signed Flow task.
    const oldDeviceId = pairedB.deviceId;
    assert.equal(cloud.emitEvent(SCOPE_A, "device.revoked", {
      deviceId: oldDeviceId,
      browserId: oldDeviceId,
      reason: "device_revoked",
    }), true);

    await Promise.all([
      waitFor(async () => (await followerB.client.getStatus()).state === "revoked", "E4 follower B client revoked"),
      waitFor(async () => (await followerB.poller.getStatus()).state === "revoked", "E4 follower B poller revoked"),
    ]);

    const newDeviceId = `pl-e4-reconnected-${Date.now()}`;
    assert.notEqual(newDeviceId, oldDeviceId);
    const savedB = await storageB.get(FLOW_RELEASE_STORAGE_KEYS.config);
    await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...savedB, deviceId: newDeviceId });
    await storageB.set(FLOW_RELEASE_DEVICE_ID_KEY, newDeviceId);
    await storageB.remove(FLOW_RELEASE_STORAGE_KEYS.revokedState);

    const reconnectedPoller = await followerB.poller.reconnectDevice({ deviceId: newDeviceId });
    assert.notEqual(reconnectedPoller.state, "revoked");
    const clearedClient = await followerB.client.clearRevokedAndReconnect();
    assert.equal(clearedClient.ok, true);

    const rePairCode = await leaderA.client.requestPairCode();
    assert.equal(rePairCode.ok, true);
    const rePairedB = await followerB.client.pair({ code: rePairCode.code, port: daemon.port });
    assert.equal(rePairedB.ok, true);
    assert.equal(rePairedB.deviceId, newDeviceId);
    assert.notEqual(rePairedB.deviceId, oldDeviceId);

    await Promise.all([
      waitFor(async () => {
        const s = await followerB.client.getStatus();
        return s.connected && s.mode === "relay_token" && s.deviceId === newDeviceId
          && s.scope?.edition === "1" && s.browserCount === 2 ? s : null;
      }, "E4 reconnected follower B relay_token"),
      waitForIdlePoll(cloud, SCOPE_A, newDeviceId),
    ]);

    cloud.enqueue(SCOPE_A, {
      taskId: "plt_e4_recovered_flow",
      flowId: "flow-01",
      leaseToken: "lease_e4_recovered",
      capabilityKind: "flow",
      targetDeviceId: newDeviceId,
      params: { url: "https://example.com/e4-recovered" },
    });
    assert.equal(cloud.wake(SCOPE_A, {
      taskId: "plt_e4_recovered_flow",
      targetDeviceId: newDeviceId,
      flowId: "flow-01",
      capabilityKind: "flow",
    }), true);

    const recoveredReport = await waitFor(
      () => cloud.reports.find(r => r.taskId === "plt_e4_recovered_flow") || null,
      "E4 recovered follower B flow report",
    );
    assert.equal(recoveredReport.status, "succeeded");
    assert.equal(recoveredReport.deviceId, newDeviceId);
    assert.equal(recoveredReport.relayFrame, true);
    assert.deepEqual(recoveredReport.result, {
      flowId: "flow-01",
      collectedFrom: "https://example.com/e4-recovered",
      verifiedSelector: "h1",
    });
    assert.equal(
      cloud.calls.some(c => c.path === "/api/pagelens/relays/flows/payload" && c.deviceId === newDeviceId),
      true,
      "recovered device must fetch signed payload via relay",
    );

    assertNoProxyScopeMismatch();
    assert.equal(cloud.activeStreams.size, 1);
    assert.equal(consoleErrors.length, 0, `unexpected console.error: ${JSON.stringify(consoleErrors)}`);
    assert.equal(consoleWarns.length, 0, `unexpected console.warn: ${JSON.stringify(consoleWarns)}`);
    assert.equal(daemon.getStderr(), "", `unexpected daemon stderr: ${daemon.getStderr()}`);
  } finally {
    console.error = origConsoleError;
    console.warn = origConsoleWarn;
    await stopBrowser(followerB);
    await stopBrowser(leaderA);
  }
});

test("E5: Cross-profile unregister proof check, offline pending-unregister queue without spawn, startup drain before cloud traffic, and revoked deviceId 410 bootstrap rejection", { timeout: 30_000 }, async (t) => {
  const signedRelease = await createSignedRelease();
  const { cloud, baseUrl, daemon } = await startRelayFixture(t, signedRelease, "e5-p1-unregister-bootstrap");
  const storageA = createMemoryStorage();
  const storageC = createMemoryStorage();
  const storageD = createMemoryStorage();
  const deviceIdA = "pl-e5-leader-a";
  const deviceIdC = "pl-e5-leader-c";

  const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
  const leaderC = createLeader({ daemon, baseUrl, scope: SCOPE_C, storage: storageC });
  let freshDaemon = null;
  let leaderCReconnected = null;
  let followerD = null;

  try {
    leaderA.storage = storageA;
    leaderA.spki = signedRelease.spki;
    leaderA.expectMode = "relay_token";
    leaderC.storage = storageC;
    leaderC.spki = signedRelease.spki;
    leaderC.expectMode = "relay_token";

    await bootLeader(leaderA, baseUrl, SCOPE_A, deviceIdA, "E5 Leader A");
    await bootLeader(leaderC, baseUrl, SCOPE_C, deviceIdC, "E5 Leader C");

    await Promise.all([
      waitFor(() => cloud.hasStream(SCOPE_A) && cloud.hasStream(SCOPE_C) && cloud.activeStreams.size === 2, "E5 both SSE streams open"),
      waitForIdlePoll(cloud, SCOPE_A, deviceIdA),
      waitForIdlePoll(cloud, SCOPE_C, deviceIdC),
    ]);

    const vaultA = path.join(daemon.privateDir, scopeVaultFile(baseUrl, SCOPE_A));
    const vaultC = path.join(daemon.privateDir, scopeVaultFile(baseUrl, SCOPE_C));
    assert.equal(existsSync(vaultA), true);
    assert.equal(existsSync(vaultC), true);

    const relayCfgA = await loadRelayConfig(storageA);
    const relayCfgC = await loadRelayConfig(storageC);
    assert.ok(relayCfgA.browserToken, "Leader A must have a persisted browserToken");
    assert.ok(relayCfgC.browserToken, "Leader C must have a persisted browserToken");

    // P1 #1: Profile A (same EXT_ID) attempting unregisterRelay targeting Leader C with empty or wrong proof is rejected.
    const emptyProofRes = await unregisterRelay(
      { deviceId: deviceIdC, clearVaultIfLast: true },
      { callerExtensionId: EXT_ID, privateDir: daemon.privateDir },
    );
    assert.equal(emptyProofRes.ok, false);
    assert.equal(emptyProofRes.code, "device_auth_required");
    assert.equal(emptyProofRes.unregistered, false);

    const forgedProofFromA = await hmacSha256Hex(relayCfgA.browserToken, `unregister:${deviceIdC}`);
    const wrongProofRes = await unregisterRelay(
      { deviceId: deviceIdC, proof: forgedProofFromA, clearVaultIfLast: true },
      { callerExtensionId: EXT_ID, privateDir: daemon.privateDir },
    );
    assert.equal(wrongProofRes.ok, false);
    assert.equal(wrongProofRes.code, "device_auth_required");
    assert.equal(wrongProofRes.unregistered, false);

    // Leader C & SCOPE_C must remain completely intact after rejected cross-profile unregister attempts.
    assert.equal(existsSync(vaultC), true);
    assert.equal(cloud.hasStream(SCOPE_C), true);
    const intactStatusC = await leaderC.client.getStatus();
    assert.equal(intactStatusC.connected, true);
    assert.equal(intactStatusC.mode, "relay_token");
    assert.equal(intactStatusC.isAuthLeader, true);
    assert.equal(intactStatusC.deviceId, deviceIdC);
    const keysC = await leaderC.client.fetchUpstreamOperation("keys", { shell_version: "0.12.19" });
    assert.equal(keysC.status, 200);
    assert.equal(keysC.body.ok, true);

    // P1 #3: Stop the real daemon and unregister Leader A offline -> queues pending file (0o600), zero spawns.
    await daemon.stop();
    await stopBrowser(leaderA);
    await stopBrowser(leaderC);
    assert.equal(daemon.getStderr(), "", `unexpected initial daemon stderr: ${daemon.getStderr()}`);
    assert.equal(existsSync(vaultA), true);
    assert.equal(existsSync(vaultC), true);

    let spawnCount = 0;
    const proofA = await hmacSha256Hex(relayCfgA.browserToken, `unregister:${deviceIdA}`);
    const offlineUnreg = await unregisterRelay(
      { deviceId: deviceIdA, proof: proofA, clearVaultIfLast: true },
      {
        callerExtensionId: EXT_ID,
        privateDir: daemon.privateDir,
        spawnImpl: () => {
          spawnCount += 1;
          throw new Error("unregisterRelay must NEVER spawn relay-daemon");
        },
      },
    );
    assert.equal(offlineUnreg.ok, true);
    assert.equal(offlineUnreg.daemonRunning, false);
    assert.equal(offlineUnreg.unregistered, false);
    assert.equal(offlineUnreg.pendingQueued, true);
    assert.equal(spawnCount, 0);

    const pendingFile = path.join(daemon.privateDir, "relay-pending-unregisters.json");
    assert.equal(existsSync(pendingFile), true, "relay-pending-unregisters.json must exist after offline unregister");
    assert.equal(statSync(pendingFile).mode & 0o777, 0o600, "relay-pending-unregisters.json must have mode 0o600");

    // Start a FRESH real daemon child process on the same privateDir -> drains pending queue BEFORE any cloud traffic.
    const callsBeforeFreshDaemon = cloud.calls.length;
    freshDaemon = await startDaemon(daemon.privateDir);

    assert.equal(existsSync(pendingFile), false, "relay-pending-unregisters.json must be drained and removed on startup");
    assert.equal(
      readdirSync(daemon.privateDir).some(name => /^relay-pending-unregisters\..*\.draining$/u.test(name)),
      false,
      "no leftover .draining files should remain",
    );
    assert.equal(existsSync(vaultA), false, "SCOPE_A vault must be deleted before any cloud traffic");
    assert.equal(existsSync(vaultC), true, "SCOPE_C vault must remain intact after startup drain");
    assert.deepEqual(listScopeVaults(daemon.privateDir), [scopeVaultFile(baseUrl, SCOPE_C)]);

    await new Promise(resolve => setTimeout(resolve, 250));
    const postStartupScopeACalls = cloud.calls.slice(callsBeforeFreshDaemon).filter(c => c.userId === SCOPE_A.userId);
    assert.equal(postStartupScopeACalls.length, 0, "ZERO cloud SSE/poll calls may occur for drained SCOPE_A");
    assert.equal(cloud.hasStream(SCOPE_A), false);

    const verifyAbsentA = await unregisterRelay(
      { deviceId: deviceIdA, proof: proofA, clearVaultIfLast: true },
      { callerExtensionId: EXT_ID, privateDir: freshDaemon.privateDir },
    );
    assert.equal(verifyAbsentA.ok, true);
    assert.equal(verifyAbsentA.unregistered, false);
    assert.equal(verifyAbsentA.alreadyAbsent, true);

    // Reconnect Leader C using its preserved credential & vault (no new token mint required).
    await saveRelayConfig({ enabled: true, port: freshDaemon.port }, storageC);
    leaderCReconnected = createLeader({ daemon: freshDaemon, baseUrl, scope: SCOPE_C, storage: storageC });
    await leaderCReconnected.client.connect();
    await waitFor(async () => {
      const s = await leaderCReconnected.client.getStatus();
      return s.connected && s.mode === "relay_token" && s.isAuthLeader && s.deviceId === deviceIdC
        && cloud.hasStream(SCOPE_C) && cloud.activeStreams.size === 1
        ? s
        : null;
    }, "E5 Leader C reconnected with preserved SCOPE_C vault and credential");
    assert.equal(
      cloud.calls.slice(callsBeforeFreshDaemon).some(c => c.path === "/api/pagelens/relays/issue" && c.userId === SCOPE_C.userId),
      false,
      "SCOPE_C must reuse its preserved vault relayToken without re-issuing",
    );
    assert.equal(
      cloud.calls.slice(callsBeforeFreshDaemon).some(c => c.userId === SCOPE_A.userId),
      false,
      "SCOPE_A must still have zero cloud calls",
    );

    // P1 #11: Scenario B revocation on a device followed by bootstrapRelay with that revoked deviceId returns 410 device_revoked.
    followerD = createFollower({ daemon: freshDaemon, storage: storageD });
    await storageD.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      enabled: false,
      deviceName: "E5 Follower D",
      accountSlot: "slot-e5-d",
      trustedPublicKeys: { "alpha-key": signedRelease.spki },
    });
    const codeD = await leaderCReconnected.client.requestPairCode();
    assert.equal(codeD.ok, true);
    const pairedD = await followerD.client.pair({ code: codeD.code, port: freshDaemon.port });
    assert.equal(pairedD.ok, true);
    await Promise.all([
      waitFor(async () => {
        const s = await followerD.client.getStatus();
        return s.connected && s.mode === "relay_token" && s.browserCount === 2 ? s : null;
      }, "E5 follower D connected"),
      waitForIdlePoll(cloud, SCOPE_C, pairedD.deviceId),
    ]);

    assert.equal(cloud.emitEvent(SCOPE_C, "device.revoked", {
      deviceId: pairedD.deviceId,
      browserId: pairedD.deviceId,
      reason: "device_revoked",
    }), true);

    await Promise.all([
      waitFor(async () => (await followerD.client.getStatus()).state === "revoked", "E5 follower D client revoked"),
      waitFor(async () => (await followerD.poller.getStatus()).state === "revoked", "E5 follower D poller revoked"),
    ]);

    const revokedBootstrap = await bootstrapRelay(
      { deviceId: pairedD.deviceId },
      {
        callerExtensionId: EXT_ID,
        privateDir: freshDaemon.privateDir,
        spawnImpl: () => {
          throw new Error("bootstrapRelay must not spawn when freshDaemon is running");
        },
      },
    );
    assert.equal(revokedBootstrap.ok, false);
    assert.equal(revokedBootstrap.code, "device_revoked");
    assert.equal(revokedBootstrap.status, 410);
    assert.equal(freshDaemon.getStderr(), "", `unexpected fresh daemon stderr: ${freshDaemon.getStderr()}`);
  } finally {
    await stopBrowser(followerD);
    await stopBrowser(leaderCReconnected);
    await stopBrowser(leaderC);
    await stopBrowser(leaderA);
    await freshDaemon?.stop().catch(() => {});
  }
});

test("E6: Cross-process edition-epoch stale_edition rejection (including ABA) and prompt HTTP abort on SSE relay.revoked", { timeout: 45_000 }, async (t) => {
  await t.test("P1 #13: held 0-0 catalog across 0-0 -> 0-6 -> 1 and ABA 0-0 -> 0-6 -> 1 -> 0-0 returns 409 stale_edition", { timeout: 30_000 }, async (st) => {
    const signedRelease = await createSignedRelease();
    const { cloud, baseUrl, daemon } = await startRelayFixture(st, signedRelease, "e6-stale-edition");
    const storageA = createMemoryStorage();
    const storageB = createMemoryStorage();
    const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
    const followerB = createFollower({ daemon, storage: storageB });

    let releaseHeld = null;
    try {
      leaderA.storage = storageA;
      leaderA.spki = signedRelease.spki;
      leaderA.expectMode = "relay_token";
      await bootLeader(leaderA, baseUrl, SCOPE_A, "pl-e6-stale-leader", "E6 Stale Leader", { industryCode: "0" });

      await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
        enabled: false,
        deviceName: "E6 Stale Follower B",
        accountSlot: "slot-e6-b",
        trustedPublicKeys: { "alpha-key": signedRelease.spki },
      });
      const code = await leaderA.client.requestPairCode();
      assert.equal(code.ok, true);
      const pairedB = await followerB.client.pair({ code: code.code, port: daemon.port });
      assert.equal(pairedB.ok, true);

      const waitBothOnEdition = (expectedEdition, label) => waitFor(async () => {
        const [statusA, statusB] = await Promise.all([
          leaderA.client.getStatus(),
          followerB.client.getStatus(),
        ]);
        return statusA.connected && statusA.mode === "relay_token" && statusA.scope?.edition === expectedEdition
          && statusB.connected && statusB.mode === "relay_token" && statusB.scope?.edition === expectedEdition
          && statusB.browserCount === 2
          && cloud.hasStream(SCOPE_A) && cloud.activeStreams.size === 1
          ? { statusA, statusB }
          : null;
      }, label);

      const switchEdition = async (industryCode, expectedEdition) => {
        const saved = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.config);
        await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode });
        await leaderA.client.onConfigChanged();
        await waitBothOnEdition(expectedEdition, `E6 switch to ${expectedEdition}`);
      };

      await waitBothOnEdition("0-0", "E6 initial edition 0-0");

      const runHeldCatalogRace = async (switches, label) => {
        let heldEdition = "";
        let markHeld;
        const heldReached = new Promise(resolve => { markHeld = resolve; });
        const holdGate = new Promise(resolve => { releaseHeld = resolve; });
        let intercepted = false;

        cloud.setRequestHook(async (ctx) => {
          if (intercepted) return;
          if (ctx.routeKind !== "catalog" || ctx.scope?.userId !== SCOPE_A.userId || ctx.deviceId !== pairedB.deviceId) {
            return;
          }
          intercepted = true;
          heldEdition = ctx.scope?.edition || "";
          markHeld();
          await holdGate;
        });

        const catalogPromise = followerB.client.fetchUpstreamOperation("catalog", {
          shell_version: "0.12.19",
          schema_version_max: 1,
        });

        await waitFor(() => intercepted, `${label}: held 0-0 catalog reached cloud`);
        await heldReached;
        assert.equal(heldEdition, "0-0", `${label}: held request must have started on edition 0-0`);

        for (const [industryCode, expectedEdition] of switches) {
          await switchEdition(industryCode, expectedEdition);
        }

        const release = releaseHeld;
        releaseHeld = null;
        cloud.setRequestHook(null);
        release();

        const res = await catalogPromise;
        assert.equal(res.status, 409, `${label}: stale 0-0 catalog must return 409`);
        assert.deepEqual(
          res.body,
          { ok: false, code: "stale_edition", retryable: true },
          `${label}: must return stale_edition retryable error and never stale 0-0 catalog`,
        );
        assert.equal(res.body.flows, undefined);
      };

      // Case 1: 0-0 -> 0-6 -> 1 while 0-0 catalog is held in flight.
      await runHeldCatalogRace(
        [["6", "0-6"], ["", "1"]],
        "E6 0-0 -> 0-6 -> 1",
      );

      // Return to 0-0, then verify Case 2: ABA 0-0 -> 0-6 -> 1 -> 0-0 while 0-0 catalog is held in flight.
      await switchEdition("0", "0-0");
      await runHeldCatalogRace(
        [["6", "0-6"], ["", "1"], ["0", "0-0"]],
        "E6 ABA 0-0 -> 0-6 -> 1 -> 0-0",
      );

      // Subsequent fresh catalog request on current 0-0 edition succeeds cleanly.
      const freshCatalog = await followerB.client.fetchUpstreamOperation("catalog", {
        shell_version: "0.12.19",
        schema_version_max: 1,
      });
      assert.equal(freshCatalog.status, 200);
      assert.equal(freshCatalog.body.ok, true);
      assert.equal(freshCatalog.verifiedScope?.edition, "0-0");
      assert.equal(daemon.getStderr(), "", `unexpected daemon stderr: ${daemon.getStderr()}`);
    } finally {
      cloud.setRequestHook(null);
      releaseHeld?.();
      await stopBrowser(followerB);
      await stopBrowser(leaderA);
    }
  });

  await t.test("P1 #13: leader_proxy AUTH_REPORT transitions cancel stale catalog and preserve device revocation", { timeout: 30_000 }, async (st) => {
    const signedRelease = await createSignedRelease();
    const { cloud, baseUrl, daemon } = await startRelayFixture(st, signedRelease, "e6-proxy-edition", { denyRelayIssue: true });
    const storageA = createMemoryStorage();
    const storageB = createMemoryStorage();
    const leaderDeviceId = "pl-e6-proxy-leader";
    const authEditions = [];
    let verificationRequested = false;
    let verificationStarted = false;
    let releaseVerification;
    const verificationGate = new Promise(resolve => { releaseVerification = resolve; });
    let releaseCatalog;
    const catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
    let bufferedRevocation;

    const leaderA = createLeader({
      daemon,
      baseUrl,
      scope: SCOPE_A,
      storage: storageA,
      fetchImpl: browserFetch(daemon.port, SCOPE_A.userId, {
        async onRequest(url, init) {
          if (verificationRequested && url.endsWith("/api/identity")
              && new Headers(init.headers).get("x-industry-code") === "6") {
            verificationStarted = true;
            await verificationGate;
          }
        },
      }),
      createWebSocket: async (url) => {
        const ws = await openSocket(url);
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw);
          if (msg.type === "upstream.fetch" && msg.path === "/api/identity" && msg.scope?.edition === "0-6") {
            verificationRequested = true;
          }
        });
        const send = ws.send.bind(ws);
        ws.send = (raw, options) => {
          const msg = JSON.parse(raw);
          if (msg.type === "upstream.response" && msg.body?.code === "DEVICE_REVOKED") {
            bufferedRevocation = { raw, options, msg };
            return true;
          }
          if (msg.type === "auth.report" && msg.loggedIn === true) {
            authEditions.push(msg.scope?.edition);
            if (msg.scope?.edition === "0-0" && bufferedRevocation) {
              // Deliver the confirmed revocation and the genuine next AUTH_REPORT consecutively.
              send(bufferedRevocation.raw, bufferedRevocation.options);
              bufferedRevocation = null;
            }
          }
          return send(raw, options);
        };
        return ws;
      },
    });
    const followerB = createFollower({ daemon, storage: storageB });
    const catalogBody = { shell_version: "0.12.19", schema_version_max: 1 };
    const legacyCatalog = "/api/pagelens/flows/catalog";

    const changeIndustry = async (industryCode) => {
      const saved = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.config);
      await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode });
      await leaderA.client.onConfigChanged();
    };
    const waitForLeader = (edition, browserCount) => waitFor(async () => {
      const status = await leaderA.client.getStatus();
      return status.connected && status.isAuthLeader && status.mode === "leader_proxy"
        && status.scope?.edition === edition && status.browserCount === browserCount;
    }, `E6 proxy AuthLeader on ${edition} with ${browserCount} browsers`);

    try {
      leaderA.storage = storageA;
      leaderA.spki = signedRelease.spki;
      leaderA.expectMode = "leader_proxy";
      await bootLeader(leaderA, baseUrl, SCOPE_A, leaderDeviceId, "E6 Proxy Leader", { industryCode: "0" });
      await storageB.set(FLOW_RELEASE_STORAGE_KEYS.config, {
        enabled: false,
        deviceName: "E6 Proxy Follower",
        accountSlot: "slot-e6-proxy-b",
      });
      const code = await leaderA.client.requestPairCode();
      assert.equal(code.ok, true);
      const pairedB = await followerB.client.pair({ code: code.code, port: daemon.port });
      assert.equal(pairedB.ok, true);
      await waitForLeader("0-0", 2);
      await waitForIdlePoll(cloud, SCOPE_A, pairedB.deviceId, { route: "/api/pagelens/flows/tasks/poll" });

      const heldEditions = new Map();
      let staleReplies;
      cloud.setRequestHook(async (ctx) => {
        if (ctx.pathname !== legacyCatalog || ![leaderDeviceId, pairedB.deviceId].includes(ctx.deviceId)) return;
        heldEditions.set(ctx.deviceId, ctx.scope.edition);
        await catalogGate;
      });
      const staleCatalogs = Promise.all([
        leaderA.client.fetchUpstreamOperation("catalog", catalogBody),
        followerB.client.fetchUpstreamOperation("catalog", catalogBody),
      ]);
      void staleCatalogs.then(replies => { staleReplies = replies; }, error => { staleReplies = error; });
      await waitFor(() => heldEditions.size === 2, "E6 both proxied catalogs reached gateway");
      assert.equal(heldEditions.get(leaderDeviceId), "0-0");
      assert.equal(heldEditions.get(pairedB.deviceId), "0-0");

      await changeIndustry("6");
      await waitFor(() => verificationStarted, "E6 daemon requested new-edition identity proof");
      const stale = await waitFor(() => staleReplies, "E6 stale proxy replies while edition proof is held", 2_000);
      const expectedStale = { status: 409, body: { ok: false, code: "stale_edition", retryable: true } };
      assert.deepEqual(stale, [expectedStale, expectedStale]);
      releaseVerification();
      await waitForLeader("0-6", 2);
      await changeIndustry("");
      await waitForLeader("1", 2);
      assert.ok(authEditions.indexOf("0-6") < authEditions.indexOf("1"));
      cloud.setRequestHook(null);
      releaseCatalog();

      const fresh = await followerB.client.fetchUpstreamOperation("catalog", catalogBody);
      assert.equal(fresh.status, 200);
      assert.equal(fresh.body.ok, true);
      assert.equal(fresh.verifiedScope?.edition, "1");

      cloud.setRequestHook((ctx) => {
        if (ctx.pathname !== legacyCatalog || ctx.deviceId !== pairedB.deviceId) return;
        json(ctx.res, 200, { ok: true, data: { code: "DEVICE_REVOKED" } });
      });
      const revokedCatalog = followerB.client.fetchUpstreamOperation("catalog", catalogBody);
      void revokedCatalog.catch(() => {});
      const revocation = await waitFor(() => bufferedRevocation?.msg, "E6 LeaderProxy normalized HTTP 200 device revocation");
      assert.equal(revocation.status, 410);
      assert.equal(revocation.verifiedScope, null);
      assert.equal(revocation.body.error, "device_revoked");
      await changeIndustry("0");
      assert.equal(bufferedRevocation, null);
      const revoked = await revokedCatalog;
      assert.equal(revoked.status, 410);
      assert.equal(revoked.body.code, "DEVICE_REVOKED");
      const follower = await waitFor(async () => {
        const status = await followerB.client.getStatus();
        return status.state === "revoked" ? status : null;
      }, "E6 Follower revoked during AUTH_REPORT transition");
      assert.equal(follower.hasBrowserToken, false);
      await waitForLeader("0-0", 1);
      assert.equal(daemon.getStderr(), "", `unexpected daemon stderr: ${daemon.getStderr()}`);
    } finally {
      cloud.setRequestHook(null);
      releaseCatalog();
      releaseVerification();
      await stopBrowser(followerB);
      await stopBrowser(leaderA);
    }
  });

  await t.test("AUTH_REPORT cancels a proxy catalog with stale_edition and its late 410 still revokes the target device", { timeout: 30_000 }, async (st) => {
    const signedRelease = await createSignedRelease();
    const { cloud, baseUrl, daemon } = await startRelayFixture(st, signedRelease, "e6-late-revocation", { denyRelayIssue: true });
    const storageA = createMemoryStorage();
    const storageB = createMemoryStorage();
    const leaderDeviceId = "pl-e6-late-revocation-leader";
    const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
    let revocationNotice;
    const followerB = createFollower({
      daemon,
      storage: storageB,
      createWebSocket: async (url) => {
        const ws = await openSocket(url);
        ws.on("message", raw => {
          const message = JSON.parse(raw);
          if (message.type === "device.revoked") revocationNotice = message;
        });
        return ws;
      },
    });
    let releaseCatalog;
    const catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
    let heldEdition;
    const catalogBody = { shell_version: "0.12.19", schema_version_max: 1 };

    try {
      leaderA.storage = storageA;
      leaderA.spki = signedRelease.spki;
      leaderA.expectMode = "leader_proxy";
      await bootLeader(leaderA, baseUrl, SCOPE_A, leaderDeviceId, "E6 Late Revocation Leader", { industryCode: "0" });
      const code = await leaderA.client.requestPairCode();
      assert.equal(code.ok, true);
      const pairedB = await followerB.client.pair({ code: code.code, port: daemon.port });
      assert.equal(pairedB.ok, true);
      await waitForIdlePoll(cloud, SCOPE_A, pairedB.deviceId, { route: "/api/pagelens/flows/tasks/poll" });
      assert.ok(readDeviceVault(daemon.privateDir).credentials[pairedB.deviceId]);

      cloud.setRequestHook(async (ctx) => {
        if (ctx.pathname !== "/api/pagelens/flows/catalog" || ctx.deviceId !== pairedB.deviceId) return;
        heldEdition = ctx.scope.edition;
        await catalogGate;
        if (!ctx.isAborted()) json(ctx.res, 410, { ok: false, code: "DEVICE_REVOKED" });
      });
      let catalogReply;
      void followerB.client.fetchUpstreamOperation("catalog", catalogBody)
        .then(reply => { catalogReply = reply; }, error => { catalogReply = error; });
      assert.equal(await waitFor(() => heldEdition, "E6 follower catalog held at gateway"), "0-0");

      const saved = await storageA.get(FLOW_RELEASE_STORAGE_KEYS.config);
      await storageA.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode: "6" });
      await leaderA.client.onConfigChanged();
      const stale = await waitFor(() => catalogReply, "E6 stale catalog reply before gateway 410", 2_000);
      assert.deepEqual(stale, { status: 409, body: { ok: false, code: "stale_edition", retryable: true } });
      assert.equal(revocationNotice, undefined);

      releaseCatalog();
      const notice = await waitFor(() => revocationNotice, "E6 late 410 device.revoked notification");
      assert.equal(notice.deviceId, pairedB.deviceId);
      assert.equal(notice.reason, "device_revoked");
      await waitFor(async () => (await followerB.client.getStatus()).state === "revoked", "E6 revoked follower status");
      await waitFor(async () => {
        const status = await leaderA.client.getStatus();
        return status.connected && status.isAuthLeader && status.scope?.edition === "0-6" && status.browserCount === 1;
      }, "E6 leader remains active in the new edition");

      const savedDevices = readDeviceVault(daemon.privateDir);
      assert.equal(Object.hasOwn(savedDevices.credentials, pairedB.deviceId), false);
      assert.equal(Object.hasOwn(savedDevices.revokedDeviceIds, pairedB.deviceId), true);
      assert.ok(savedDevices.credentials[leaderDeviceId]);
      const fresh = await leaderA.client.fetchUpstreamOperation("catalog", catalogBody);
      assert.equal(fresh.status, 200);
      assert.equal(fresh.verifiedScope?.edition, "0-6");
      assert.equal(daemon.getStderr(), "", `unexpected daemon stderr: ${daemon.getStderr()}`);
    } finally {
      cloud.setRequestHook(null);
      releaseCatalog();
      await stopBrowser(followerB);
      await stopBrowser(leaderA);
    }
  });

  await t.test("P1 #12: SSE relay.revoked on SCOPE_A promptly aborts held SCOPE_A HTTP request while concurrent SCOPE_C catalog succeeds 200", { timeout: 30_000 }, async (st) => {
    const signedRelease = await createSignedRelease();
    const { cloud, baseUrl, daemon } = await startRelayFixture(st, signedRelease, "e6-revoke-abort");
    const storageA = createMemoryStorage();
    const storageC = createMemoryStorage();
    const deviceIdA = "pl-e6-abort-leader-a";
    const deviceIdC = "pl-e6-abort-leader-c";
    const leaderA = createLeader({ daemon, baseUrl, scope: SCOPE_A, storage: storageA });
    const leaderC = createLeader({ daemon, baseUrl, scope: SCOPE_C, storage: storageC });

    let releaseScopeA = null;
    let releaseScopeC = null;
    try {
      leaderA.storage = storageA;
      leaderA.spki = signedRelease.spki;
      leaderA.expectMode = "relay_token";
      leaderC.storage = storageC;
      leaderC.spki = signedRelease.spki;
      leaderC.expectMode = "relay_token";

      await bootLeader(leaderA, baseUrl, SCOPE_A, deviceIdA, "E6 Abort Leader A");
      await bootLeader(leaderC, baseUrl, SCOPE_C, deviceIdC, "E6 Abort Leader C");

      await Promise.all([
        waitFor(() => cloud.hasStream(SCOPE_A) && cloud.hasStream(SCOPE_C) && cloud.activeStreams.size === 2, "E6 both SSE streams open"),
        waitForIdlePoll(cloud, SCOPE_A, deviceIdA),
        waitForIdlePoll(cloud, SCOPE_C, deviceIdC),
      ]);

      let scopeAHeld = false;
      let scopeCHeld = false;
      let scopeAAborted = false;
      let scopeCAborted = false;
      let scopeAAbortedAt = 0;

      const scopeAGate = new Promise(resolve => { releaseScopeA = resolve; });
      const scopeCGate = new Promise(resolve => { releaseScopeC = resolve; });

      cloud.setRequestHook(async (ctx) => {
        if (ctx.routeKind !== "catalog") return;
        if (ctx.scope?.userId === SCOPE_A.userId && !scopeAHeld) {
          scopeAHeld = true;
          ctx.onAbort(() => {
            if (!scopeAAborted) {
              scopeAAborted = true;
              scopeAAbortedAt = performance.now();
            }
            releaseScopeA?.();
          });
          await scopeAGate;
          return;
        }
        if (ctx.scope?.userId === SCOPE_C.userId && !scopeCHeld) {
          scopeCHeld = true;
          ctx.onAbort(() => {
            scopeCAborted = true;
            releaseScopeC?.();
          });
          await scopeCGate;
        }
      });

      const catalogAPromise = leaderA.client.fetchUpstreamOperation("catalog", {
        shell_version: "0.12.19",
        schema_version_max: 1,
      }).catch(err => ({ rejected: true, code: err?.code || "", message: err?.message || "" }));

      const catalogCPromise = leaderC.client.fetchUpstreamOperation("catalog", {
        shell_version: "0.12.19",
        schema_version_max: 1,
      });

      await waitFor(() => scopeAHeld && scopeCHeld, "both SCOPE_A and SCOPE_C catalog requests held on cloud");
      assert.equal(scopeAAborted, false);
      assert.equal(scopeCAborted, false);

      const revokeSentAt = performance.now();
      assert.equal(cloud.emitEvent(SCOPE_A, "relay.revoked", { reason: "relay_revoked" }), true);

      // Held SCOPE_A HTTP request must be aborted promptly on the cloud server (well below 7s upstream timeout).
      await waitFor(() => scopeAAborted, "SCOPE_A held catalog HTTP request aborted on cloud server", 2_000);
      const abortElapsedMs = scopeAAbortedAt - revokeSentAt;
      assert.ok(
        abortElapsedMs < 2_000,
        `SCOPE_A in-flight HTTP request must abort promptly after relay.revoked (elapsed ${Math.round(abortElapsedMs)}ms)`,
      );
      assert.equal(scopeCAborted, false, "SCOPE_C in-flight HTTP request must NOT be aborted by SCOPE_A revocation");

      // Release concurrent SCOPE_C catalog response and confirm it succeeds 200.
      cloud.setRequestHook(null);
      const releaseC = releaseScopeC;
      releaseScopeC = null;
      releaseC();

      const [resA, resC] = await Promise.all([catalogAPromise, catalogCPromise]);
      if (resA.rejected) {
        assert.equal(resA.code, "relay_revoked");
      } else {
        assert.equal(resA.status, 403);
        assert.equal(resA.body?.code, "relay_revoked");
      }

      assert.equal(resC.status, 200);
      assert.equal(resC.body.ok, true);
      assert.ok(Array.isArray(resC.body.flows) && resC.body.flows.length >= 1);
      assert.equal(scopeCAborted, false);

      await Promise.all([
        waitFor(async () => (await leaderA.client.getStatus()).state === "revoked", "E6 leader A revoked"),
        waitFor(() => !cloud.hasStream(SCOPE_A) && cloud.hasStream(SCOPE_C) && cloud.activeStreams.size === 1, "E6 only SCOPE_C stream remains"),
        waitFor(() => listScopeVaults(daemon.privateDir).length === 1, "E6 SCOPE_A vault removed"),
      ]);
      assert.deepEqual(listScopeVaults(daemon.privateDir), [scopeVaultFile(baseUrl, SCOPE_C)]);
      assert.equal(daemon.getStderr(), "", `unexpected daemon stderr: ${daemon.getStderr()}`);
    } finally {
      cloud.setRequestHook(null);
      releaseScopeA?.();
      releaseScopeC?.();
      await stopBrowser(leaderC);
      await stopBrowser(leaderA);
    }
  });
});

for (const fallback of ["expired certificate", "cookie poll refused"]) {
  test(`authenticated browser relay keeps polling and reports once after ${fallback}`, async t => {
    const signedRelease = await createSignedRelease();
    const cloud = startCloud(signedRelease);
    const baseUrl = await cloud.listen();
    const privateDir = mkdtempSync(path.join(os.tmpdir(), "pl-relay-auth-"));
    const server = createRelayDaemon({
      privateDir, port: 0, allowedExtensionIds: [EXT_ID], fallbackPollIntervalMs: 100,
      fetchImpl: async () => {
        if (fallback === "expired certificate") throw new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } });
        return Response.json({ ok: false, code: -702 });
      },
    });
    t.after(async () => {
      await server.close();
      await cloud.close();
      rmSync(privateDir, { recursive: true, force: true });
    });
    const { port } = await server.start();
    const daemon = { privateDir, port };
    const sessionFetch = browserFetch(port, SCOPE_A.userId);
    const storage = createMemoryStorage();
    let cookiePolls = 0;
    const leader = createLeader({
      daemon, baseUrl, scope: SCOPE_A, storage,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/flows/tasks/poll") && JSON.parse(init.body).relayMode === "loopback") {
          cookiePolls++;
          return Response.json({ ok: false, code: "relay_unauthorized" }, { status: 401 });
        }
        return sessionFetch(url, init);
      },
    });
    leader.storage = storage;
    leader.spki = signedRelease.spki;
    leader.expectMode = "leader_proxy";
    const follower = createFollower({ daemon, storage: createMemoryStorage() });
    try {
      await bootLeader(leader, baseUrl, SCOPE_A, "pl-auth-leader", "Auth Leader");
      const { code } = await leader.client.requestPairCode();
      const { deviceId } = await follower.client.pair({ code, port });
      const polls = () => cloud.calls.filter(call => call.path === "/api/pagelens/relays/poll" && call.deviceId === deviceId);
      await waitFor(() => polls().length >= 2, "consecutive relay-authenticated polls");
      cloud.enqueue(SCOPE_A, {
        taskId: "plt_auth_test", flowId: "extract_page", leaseToken: "lease_auth_test",
        capabilityKind: "bridge", targetDeviceId: deviceId, params: { selector: "h1" },
      });
      const report = await waitFor(() => cloud.reports.find(item => item.taskId === "plt_auth_test"), "authenticated report");
      assert.equal(report.path, "/api/pagelens/relays/tasks/plt_auth_test/report");
      assert.equal(report.status, "succeeded");
      assert.equal(report.relayFrame, true);
      assert.ok(polls().every(call => call.relayFrame));
      assert.equal(cloud.reports.length, 1);
      assert.equal(cookiePolls, fallback === "expired certificate" ? 0 : 1);
      assert.equal(cloud.calls.filter(call => call.path === "/api/pagelens/relays/issue").length, 1);
    } finally {
      await stopBrowser(follower);
      await stopBrowser(leader);
    }
  });
}
