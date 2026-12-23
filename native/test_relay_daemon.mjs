import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FLOW_TASK_ROUTES, RELAY_ROUTES } from "../extension/lib/flow-release/task-contract.js";
import {
  RELAY_CONTENT_TYPE, RELAY_MESSAGE_TYPES as TYPE, buildDeviceRevokedHmacPayload, hmacSha256Hex,
} from "../extension/lib/relay/protocol.js";
import { bootstrapRelay, revokeLocalRelay, unregisterRelay } from "./pagelens-host.mjs";
import { createRelayDaemon, requestRelayControl } from "./relay-daemon.mjs";
import { connectWebSocket } from "./relay-ws.mjs";

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const OTHER_EXTENSION_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const FRAME_LIMIT = 4 * 1024 * 1024;
const WAIT_TIMEOUT_MS = 5_000;
const testOptions = { timeout: 20_000 };
const IDENTITY_PATH = "/api/identity";

async function until(read, label, timeout = WAIT_TIMEOUT_MS) {
  const untilAt = performance.now() + timeout;
  do {
    const found = read();
    if (found) return found;
    await delay(10);
  } while (performance.now() < untilAt);
  assert.fail(`Timed out waiting for ${label}`);
}

function sendJson(response, status, payload) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

function event(response, name, data) {
  if (response.destroyed || response.writableEnded) return;
  response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function peerDisconnected(error) {
  return error.code === "ECONNRESET" || error.code === "EPIPE";
}

async function mockCloud(t) {
  const accounts = new Map();
  const requests = [];
  const responses = new Map();
  const failures = [];
  const server = createServer(async (incoming, outgoing) => {
    outgoing.on("error", (error) => {
      if (!peerDisconnected(error)) failures.push(error);
    });
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const relayFrame = incoming.headers["content-type"] === RELAY_CONTENT_TYPE;
      const delimiter = rawBody.indexOf("\n");
      const token = relayFrame
        ? rawBody.slice(0, delimiter)
        : incoming.headers.authorization?.replace(/^Bearer /, "");
      const bodyText = relayFrame ? rawBody.slice(delimiter + 1) : rawBody;
      const body = bodyText ? JSON.parse(bodyText) : null;
      const path = new URL(incoming.url, "http://127.0.0.1").pathname;
      const entry = {
        path,
        method: incoming.method,
        token,
        body,
        headers: incoming.headers,
        relayFrame,
      };
      requests.push(entry);
      const account = accounts.get(token);
      if (!account) {
        sendJson(outgoing, 401, { ok: false, code: "relay_unauthorized" });
        return;
      }
      if (account.beforeRequest) {
        const handled = await account.beforeRequest(entry, incoming, outgoing);
        if (handled || outgoing.writableEnded || outgoing.destroyed) return;
      }
      const denial = account.denials.get(path);
      if (denial) {
        if (denial.headers) outgoing.writeHead(denial.status, denial.headers).end(denial.body);
        else sendJson(outgoing, denial.status, denial.body);
        return;
      }
      if (body?.deviceId && account.revokedDevices.has(body.deviceId)) {
        sendJson(outgoing, 410, { ok: false, code: "device_revoked" });
        return;
      }
      if (path === RELAY_ROUTES.stream) {
        outgoing.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        account.streams.add(outgoing);
        outgoing.once("close", () => account.streams.delete(outgoing));
        event(outgoing, "ready", { relayId: account.relayId, serverTime: new Date().toISOString() });
        return;
      }
      if (path === RELAY_ROUTES.poll) {
        if (account.beforePoll) await account.beforePoll(devicesOf(entry));
        const poll = (device) => {
          if (account.conflicts.delete(device.deviceId)) {
            return { ok: true, deviceIdConflict: true, task: null, nextPollAfterMs: 60_000 };
          }
          const task = device.busy ? null : (account.tasks.get(device.deviceId) ?? null);
          if (task) {
            account.tasks.delete(device.deviceId);
            account.claims.set(task.taskId, device);
          }
          return { ok: true, task, nextPollAfterMs: 60_000 };
        };
        sendJson(outgoing, 200, Array.isArray(body.devices)
          ? { ok: true, results: Object.fromEntries(body.devices.map((device) => [device.deviceId, poll(device)])) }
          : poll(body));
        return;
      }
      sendJson(outgoing, 200, responses.get(path) ?? { ok: true });
    } catch (error) {
      if (incoming.aborted || peerDisconnected(error)) return;
      failures.push(error);
      if (!outgoing.headersSent) sendJson(outgoing, 500, { ok: false });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    assert.deepEqual(failures, []);
  });
  function emit(token, name, data) {
    for (const stream of accounts.get(token).streams) event(stream, name, data);
  }
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    emit,
    requests,
    responses,
    totalOpenStreams: () => [...accounts.values()].reduce((sum, account) => sum + account.streams.size, 0),
    addAccount(token, relayId) {
      const account = {
        relayId,
        conflicts: new Set(),
        denials: new Map(),
        revokedDevices: new Set(),
        streams: new Set(),
        tasks: new Map(),
        claims: new Map(),
      };
      accounts.set(token, account);
      return account;
    },
    enqueue(token, task) {
      accounts.get(token).tasks.set(task.targetDeviceId, task);
      emit(token, "task.available", {
        taskId: task.taskId,
        targetDeviceId: task.targetDeviceId,
        capabilityKind: task.capabilityKind,
        flowId: task.flowId,
      });
    },
  };
}

function taskFor(deviceId, { taskId = `plt_${randomUUID()}`, flowId = "web-page-collector", capabilityKind = "flow" } = {}) {
  return {
    taskId,
    targetDeviceId: deviceId,
    routingMode: "device",
    flowId,
    capabilityKind,
    params: {},
    leaseToken: randomUUID(),
  };
}

function httpCall(baseUrl, path, { method = "GET", body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(new URL(path, baseUrl), {
      method,
      headers: {
        ...(payload && { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
        ...headers,
      },
      agent: false,
    }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(rawBody); } catch {}
        resolve({ status: response.statusCode, headers: response.headers, json, rawBody });
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
    req.setTimeout(WAIT_TIMEOUT_MS, () => req.destroy(new Error(`Request timed out for ${path}`)));
    req.end(payload);
  });
}

async function openBrowser(t, url, origin = ORIGIN, headers = {}) {
  const ws = await connectWebSocket(url, { headers: { origin, ...headers } });
  const messages = [];
  ws.on("message", (text) => messages.push(JSON.parse(text)));
  const closed = new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason })));
  t.after(() => ws.destroy());
  return {
    ws,
    messages,
    closed,
    send: (message) => ws.send(JSON.stringify(message)),
    waitFor: (type, predicate = () => true, timeout) => until(
      () => messages.find((message) => message.type === type && predicate(message)),
      type,
      timeout,
    ),
    async disconnect() {
      ws.close(1000, "test finished");
      await closed;
    },
  };
}

async function tempPrivateDir(t) {
  const privateDir = await mkdtemp(join(tmpdir(), "pagelens-relay-test-"));
  const daemons = [];
  t.after(async () => {
    await Promise.all(daemons.map((daemon) => daemon.close()));
    await rm(privateDir, { recursive: true, force: true });
  });
  return { privateDir, daemons };
}

async function startDaemon(directory, options = {}) {
  const { privateDir, daemons } = directory;
  const daemon = createRelayDaemon({ privateDir, port: 0, allowedExtensionIds: [EXTENSION_ID], ...options });
  daemons.push(daemon);
  const info = await daemon.start();
  return {
    daemon,
    directory,
    info,
    privateDir,
    baseUrl: `http://127.0.0.1:${info.port}`,
    wsUrl: `ws://127.0.0.1:${info.port}/v1/ws`,
  };
}

async function fixture(t, options) {
  return startDaemon(await tempPrivateDir(t), options);
}

function pair(fixture, body, headers) {
  return httpCall(fixture.baseUrl, "/v1/pair", {
    method: "POST",
    body,
    headers: { origin: ORIGIN, ...headers },
  });
}

async function authenticate(browser, credential, {
  instanceId = randomUUID(), secret = credential.browserToken, clientNonce = randomBytes(32).toString("hex"),
} = {}) {
  const challenge = await browser.waitFor(TYPE.AUTH_CHALLENGE);
  assert.equal(typeof challenge.nonce, "string");
  assert.ok(challenge.nonce.length >= 24);
  browser.send({
    type: TYPE.AUTH_RESPONSE,
    deviceId: credential.deviceId,
    instanceId,
    authSeq: credential.authSeq,
    hmac: await hmacSha256Hex(secret, challenge.nonce),
    ...(clientNonce && { clientNonce }),
  });
  return { serverNonce: challenge.nonce, clientNonce };
}

async function connectBrowser(t, fixture, credential, options = {}) {
  const browser = await openBrowser(t, fixture.wsUrl, options.origin, options.headers);
  const handshake = await authenticate(browser, credential, options);
  const welcome = await browser.waitFor(TYPE.WELCOME);
  const rebind = browser.messages.find((message) => message.type === TYPE.IDENTITY_REBIND);
  if (handshake.clientNonce) {
    const handshakeProof = await hmacSha256Hex(credential.browserToken,
      `${handshake.serverNonce}:${handshake.clientNonce}:${fixture.info.relayId}:${credential.deviceId}`);
    assert.equal(welcome.serverHmac, handshakeProof);
    if (rebind) {
      assert.equal(rebind.serverHmac, handshakeProof);
      await assertRebindProof(rebind, credential.browserToken, fixture.info.relayId, rebind.rebindHmac);
    }
  } else {
    assert.equal(welcome.serverHmac, undefined);
  }
  if (options.ack !== false) await acknowledge(browser, welcome.authSeq);
  return { ...browser, welcome, rebind };
}

async function assertRebindProof(rebind, previousToken, relayId, hmac) {
  assert.match(rebind.rebindNonce, /^[a-f0-9]{64}$/u);
  assert.equal(hmac, await hmacSha256Hex(previousToken, `rebind:${rebind.rebindNonce}:${relayId}:${rebind.deviceId}`));
}

async function acknowledge(browser, authSeq) {
  browser.send({ type: TYPE.AUTH_ACK, authSeq });
  await ping(browser);
}

async function ping(browser) {
  const seen = browser.messages.length;
  browser.send({ type: TYPE.PING });
  await until(() => browser.messages.slice(seen).some(({ type }) => type === TYPE.PONG), "new browser PONG");
}

async function mode(browser, expected, isAuthLeader) {
  return browser.waitFor(TYPE.STATUS_UPDATE, (message) => message.mode === expected
    && (isAuthLeader === undefined || message.isAuthLeader === isAuthLeader));
}

function reportLogin(browser, cloud, scope, device = {}) {
  browser.ws.on("message", (text) => {
    const message = JSON.parse(text);
    if (message.type === TYPE.UPSTREAM_FETCH && message.path === IDENTITY_PATH) replyToIdentity(browser, message, scope);
  });
  sendLoginReport(browser, cloud, scope, device);
}

function sendLoginReport(browser, cloud, scope, device = {}, requestId) {
  browser.send({
    type: TYPE.AUTH_REPORT,
    loggedIn: true,
    baseUrl: cloud.baseUrl,
    scope,
    ...(requestId && { requestId }),
    device: {
      browserVendor: "chrome",
      status: 1,
      supportedFlows: ["web-page-collector"],
      capabilities: [{ kind: "flow", id: "web-page-collector", sideEffect: "read" }],
      ...device,
    },
  });
}

function replyToIdentity(browser, fetch, verifiedScope, identity = verifiedScope) {
  assert.equal(fetch.method, "GET");
  assert.equal(fetch.path, IDENTITY_PATH);
  browser.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: fetch.requestId,
    status: 200,
    verifiedScope,
    body: { ok: true, data: identity },
  });
}

async function pairWithLeader(local, leader, kind = "code") {
  const requestId = randomUUID();
  leader.send({ type: TYPE.STATUS_UPDATE, action: kind === "code" ? "pair-code" : "batch-ticket", requestId });
  const grant = await leader.waitFor(TYPE.STATUS_UPDATE, (reply) => reply.requestId === requestId);
  assert.equal(grant.ok, true);
  const paired = await pair(local, { [kind]: grant[kind] });
  assert.equal(paired.status, 200);
  assert.equal(paired.json.ok, true);
  return paired.json;
}

function replyToMint(browser, mint, fixture, token, verifiedScope) {
  assert.equal(mint.path, RELAY_ROUTES.issue);
  assert.equal(mint.body.relayId, fixture.info.relayId);
  assert.equal(mint.body.machineId, fixture.info.machineId);
  browser.send({
    type: TYPE.AUTH_RELAY_TOKEN_GRANTED,
    requestId: mint.requestId,
    relayToken: token,
    verifiedScope,
    credential: {
      relayId: fixture.info.relayId,
      machineId: fixture.info.machineId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
}

function scope(tenantId) {
  return { tenantId, userId: "same-user", identify: "1", edition: "enterprise" };
}

function localBootstrap(fixture, details = {}) {
  const result = fixture.daemon.bootstrap({ extensionId: EXTENSION_ID, ...details });
  assert.equal(result.ok, true);
  assert.equal(result.port, fixture.info.port);
  assert.equal(result.relayId, fixture.info.relayId);
  assert.equal(result.machineId, fixture.info.machineId);
  assert.match(result.deviceId, /^pl-/u);
  assert.ok(result.browserToken.length >= 32);
  assert.ok(Number.isSafeInteger(result.authSeq));
  return result;
}

async function assertPrivate(path) {
  assert.equal((await stat(path)).mode & 0o777, 0o600, path);
}

async function oversizeFrameClose(url) {
  const endpoint = new URL(url);
  endpoint.protocol = "http:";
  return new Promise((resolve, reject) => {
    const req = request(endpoint, {
      agent: false,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        origin: ORIGIN,
      },
    });
    req.once("error", reject);
    req.once("response", (response) => {
      response.resume();
      reject(new Error(`Upgrade rejected with status ${response.statusCode}`));
    });
    req.setTimeout(WAIT_TIMEOUT_MS, () => req.destroy(new Error("Timed out waiting for upgrade")));
    req.once("upgrade", (_response, socket, head) => {
      let buffered = head;
      function readFrames() {
        while (buffered.length >= 2) {
          const length = buffered[1] & 0x7f;
          const headerBytes = length === 126 ? 4 : length === 127 ? 10 : 2;
          if (buffered.length < headerBytes) return;
          const payloadBytes = length === 126 ? buffered.readUInt16BE(2)
            : length === 127 ? Number(buffered.readBigUInt64BE(2)) : length;
          if (buffered.length < headerBytes + payloadBytes) return;
          if (buffered[0] === 0x88) {
            resolve(buffered.readUInt16BE(headerBytes));
            socket.destroy();
            return;
          }
          buffered = buffered.subarray(headerBytes + payloadBytes);
        }
      }
      socket.on("data", (bytes) => {
        buffered = Buffer.concat([buffered, bytes]);
        readFrames();
      });
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Socket closed without a close frame")));
      socket.setTimeout(WAIT_TIMEOUT_MS, () => socket.destroy(new Error("Timed out waiting for close frame")));
      const header = Buffer.alloc(14);
      header[0] = 0x81;
      header[1] = 0xff;
      header.writeBigUInt64BE(BigInt(FRAME_LIMIT + 1), 2);
      socket.write(header);
      readFrames();
    });
    req.end();
  });
}

test("publishes private discovery and health and validates exact loopback Host and extension Origin", testOptions, async (t) => {
  const local = await fixture(t);
  const { privateDir, info } = local;
  assert.ok(info.port > 0);
  assert.equal(info.pid, process.pid);
  assert.match(info.relayId, /^(?:plr_host_|plm-)/u);
  assert.match(info.machineId, /^plm-/u);
  const discoveryFile = join(privateDir, "relay.json");
  const machineFile = join(privateDir, "machine.id");
  await assertPrivate(discoveryFile);
  await assertPrivate(machineFile);
  assert.deepEqual(JSON.parse(await readFile(discoveryFile, "utf8")), info);
  assert.equal((await readFile(machineFile, "utf8")).trim(), info.machineId);

  const health = await httpCall(local.baseUrl, "/v1/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.relayId, info.relayId);
  assert.equal(health.json.protocolVersion, 1);
  assert.doesNotMatch(health.rawBody, /token|secret|cookie|scope/iu);
  for (const host of [`localhost:${info.port}`, `127.0.0.1:0${info.port}`, "relay.test", "127.0.0.1"]) {
    assert.ok((await httpCall(local.baseUrl, "/v1/health", { headers: { host } })).status >= 400);
    await assert.rejects(connectWebSocket(local.wsUrl, { headers: { host, origin: ORIGIN } }), /upgrade rejected/u);
  }
  await assert.rejects(connectWebSocket(local.wsUrl), /upgrade rejected/u);
  for (const origin of [
    "http://localhost",
    "https://example.test",
    "null",
    "file://",
    `${ORIGIN}/`,
    `chrome-extension://${OTHER_EXTENSION_ID}`,
    "chrome-extension://abc",
    "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
  ]) {
    await assert.rejects(connectWebSocket(local.wsUrl, { headers: { origin } }), /upgrade rejected/u);
    assert.ok((await pair(local, { code: "00000000" }, { origin })).status >= 400);
  }
  const preflight = await httpCall(local.baseUrl, "/v1/pair", {
    method: "OPTIONS",
    headers: { origin: ORIGIN, "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], ORIGIN);
  assert.equal(preflight.headers["access-control-allow-methods"], "POST");

  const bootstrapBody = { extensionId: EXTENSION_ID };
  for (const headers of [{ origin: ORIGIN }, { authorization: `RelayControl ${"0".repeat(64)}` }]) {
    const unauthorized = await httpCall(local.baseUrl, "/v1/control/bootstrap", {
      method: "POST", headers, body: bootstrapBody,
    });
    assert.equal(unauthorized.status, 403);
  }
  const credential = await requestRelayControl("bootstrap", bootstrapBody, { privateDir });
  assert.equal(credential.ok, true);
  const browser = await connectBrowser(t, local, credential);
  assert.equal(browser.welcome.relayId, info.relayId);
});

test("rejects bad HMAC and unauthenticated connections, caps sockets, and refuses oversized frames", testOptions, async (t) => {
  const local = await fixture(t, { maxConnections: 2 });
  const credential = localBootstrap(local);
  const wrong = await openBrowser(t, local.wsUrl);
  await authenticate(wrong, credential, { secret: "not-the-browser-token" });
  assert.deepEqual(await wrong.closed, { code: 1008, reason: "auth_failed" });
  assert.deepEqual(wrong.messages.map((message) => message.type), [TYPE.AUTH_CHALLENGE]);
  await until(() => local.daemon.sockets.size === 0, "rejected connection to close");

  const first = await connectBrowser(t, local, credential);
  const second = await connectBrowser(t, local, localBootstrap(local));
  const [nonce1, nonce2] = await Promise.all([
    first.waitFor(TYPE.AUTH_CHALLENGE),
    second.waitFor(TYPE.AUTH_CHALLENGE),
  ]);
  assert.notEqual(nonce1.nonce, nonce2.nonce);
  await assert.rejects(connectWebSocket(local.wsUrl, { headers: { origin: ORIGIN } }), peerDisconnected);
  await Promise.all([first.disconnect(), second.disconnect()]);
  await until(() => local.daemon.sockets.size === 0, "capped connections to close");
  assert.equal(await oversizeFrameClose(local.wsUrl), 1009);
  await connectBrowser(t, local, { ...credential, authSeq: first.welcome.authSeq }, { clientNonce: null, ack: false });

  const timeoutLocal = await fixture(t, { authTimeoutMs: 250 });
  const idle = await openBrowser(t, timeoutLocal.wsUrl);
  assert.deepEqual(await idle.closed, { code: 1008, reason: "auth_timeout" });
  assert.deepEqual(idle.messages.map((message) => message.type), [TYPE.AUTH_CHALLENGE]);
});

test("pairs once, rate limits brute force, and applies code and batch ticket expiry", testOptions, async (t) => {
  let currentTime = Date.now();
  const local = await fixture(t, { now: () => currentTime });
  const first = await requestRelayControl("pair-code", {
    extensionId: EXTENSION_ID,
    scope: scope("unverified-control-scope"),
    baseUrl: local.baseUrl,
  }, { privateDir: local.privateDir });
  assert.equal(first.ok, true);
  assert.equal(first.code.length, 8);
  assert.equal(first.expiresAt, currentTime + 120_000);
  const falseCode = first.code === "00000000" ? "11111111" : "00000000";
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    assert.equal((await pair(local, { code: falseCode })).status, attempt === 5 ? 429 : 403);
  }
  assert.equal((await pair(local, { code: first.code })).status, 429);
  currentTime += 60_001;
  const redeemed = await pair(local, { code: first.code });
  assert.ok(redeemed.status < 300);
  assert.equal(redeemed.json.ok, true);
  const unbound = await connectBrowser(t, local, redeemed.json);
  const waiting = await mode(unbound, "waiting", false);
  assert.equal(waiting.scope, undefined);
  assert.equal(waiting.paired, false);
  assert.ok((await pair(local, { code: first.code })).status >= 400);

  const expiringCode = local.daemon.createPairCode({ extensionId: EXTENSION_ID });
  currentTime += 120_001;
  assert.ok((await pair(local, { code: expiringCode.code })).status >= 400);
  const batch = local.daemon.createBatchTicket({ extensionId: EXTENSION_ID, maxUses: 2 });
  assert.equal(batch.ok, true);
  assert.equal(batch.maxUses, 2);
  assert.equal(batch.expiresAt, currentTime + 600_000);
  const [firstUse, secondUse, overLimit] = await Promise.all(
    Array.from({ length: 3 }, () => pair(local, { ticket: batch.ticket })),
  );
  const uses = [firstUse, secondUse, overLimit].filter((response) => response.status < 300);
  assert.equal(uses.length, 2);
  assert.notEqual(uses[0].json.deviceId, uses[1].json.deviceId);
  assert.notEqual(uses[0].json.browserToken, uses[1].json.browserToken);
  const expiringTicket = local.daemon.createBatchTicket({ extensionId: EXTENSION_ID, maxUses: 1 });
  currentTime += 600_001;
  assert.ok((await pair(local, { ticket: expiringTicket.ticket })).status >= 400);
});

test("retains identity in a current profile and rebinds online and offline clones across daemon restart", testOptions, async (t) => {
  const directory = await tempPrivateDir(t);
  const { privateDir } = directory;
  const firstDaemon = await startDaemon(directory);
  const credential = localBootstrap(firstDaemon);
  const original = await connectBrowser(t, firstDaemon, credential);
  assert.equal(original.welcome.deviceId, credential.deviceId);
  assert.equal(original.welcome.authSeq, credential.authSeq + 1);
  const snapshot = { ...credential, authSeq: original.welcome.authSeq };
  const simultaneous = await connectBrowser(t, firstDaemon, snapshot);
  assert.equal(simultaneous.rebind.authSeq, 1);
  assert.notEqual(simultaneous.rebind.deviceId, credential.deviceId);
  assert.notEqual(simultaneous.rebind.browserToken, credential.browserToken);
  assert.equal(simultaneous.welcome.deviceId, simultaneous.rebind.deviceId);
  await ping(original);
  await simultaneous.disconnect();
  await original.disconnect();

  const current = await connectBrowser(t, firstDaemon, snapshot);
  assert.equal(current.welcome.deviceId, credential.deviceId);
  assert.equal(current.rebind, undefined);
  assert.ok(current.welcome.authSeq > snapshot.authSeq);
  const next = { ...credential, authSeq: current.welcome.authSeq };
  await current.disconnect();
  const beforeRestart = await readdir(privateDir);
  assert.ok(beforeRestart.some((name) => name.endsWith(".vault")));
  for (const name of beforeRestart.filter((entry) => entry.endsWith(".vault") || entry === "local.key")) {
    const path = join(privateDir, name);
    await assertPrivate(path);
    assert.equal((await readFile(path)).includes(credential.browserToken), false);
  }
  await assertPrivate(join(privateDir, "local.key"));
  assert.equal((await readFile(join(privateDir, "local.key"))).length, 32);

  await firstDaemon.daemon.close();
  const restarted = await startDaemon(directory);
  assert.equal(restarted.info.relayId, firstDaemon.info.relayId);
  assert.equal(restarted.info.machineId, firstDaemon.info.machineId);
  const offline = await connectBrowser(t, restarted, snapshot);
  assert.equal(offline.rebind.authSeq, 1);
  assert.notEqual(offline.rebind.deviceId, credential.deviceId);
  assert.notEqual(offline.rebind.browserToken, credential.browserToken);
  await offline.disconnect();
  const currentAfterRestart = await connectBrowser(t, restarted, next);
  assert.equal(currentAfterRestart.welcome.deviceId, credential.deviceId);
  assert.equal(currentAfterRestart.rebind, undefined);
});

test("only advances the restart-safe auth sequence after the exact welcome ACK", testOptions, async (t) => {
  const directory = await tempPrivateDir(t);
  const firstDaemon = await startDaemon(directory);
  const credential = localBootstrap(firstDaemon);
  const abandoned = await connectBrowser(t, firstDaemon, credential, { ack: false });
  assert.equal(abandoned.welcome.authSeq, credential.authSeq + 1);
  await abandoned.disconnect();
  await firstDaemon.daemon.close();

  const restarted = await startDaemon(directory);
  const retried = await connectBrowser(t, restarted, credential, { ack: false });
  assert.equal(retried.welcome.deviceId, credential.deviceId);
  assert.equal(retried.welcome.authSeq, abandoned.welcome.authSeq);
  assert.equal(retried.rebind, undefined);
  await acknowledge(retried, retried.welcome.authSeq + 1);
  await retried.disconnect();

  const savedBeforeAck = await connectBrowser(t, restarted, { ...credential, authSeq: retried.welcome.authSeq }, { ack: false });
  assert.equal(savedBeforeAck.welcome.deviceId, credential.deviceId);
  assert.equal(savedBeforeAck.welcome.authSeq, abandoned.welcome.authSeq);
  assert.equal(savedBeforeAck.rebind, undefined);
  await savedBeforeAck.disconnect();

  const confirmed = await connectBrowser(t, restarted, credential);
  assert.equal(confirmed.welcome.deviceId, credential.deviceId);
  assert.equal(confirmed.welcome.authSeq, abandoned.welcome.authSeq);
  assert.equal(confirmed.rebind, undefined);
  await restarted.daemon.close();

  const afterAck = await startDaemon(directory);
  const stale = await connectBrowser(t, afterAck, credential);
  assert.notEqual(stale.welcome.deviceId, credential.deviceId);
  assert.equal(stale.welcome.deviceId, stale.rebind.deviceId);
  const current = await connectBrowser(t, afterAck, { ...credential, authSeq: confirmed.welcome.authSeq });
  assert.equal(current.welcome.deviceId, credential.deviceId);
  assert.equal(current.welcome.authSeq, confirmed.welcome.authSeq + 1);
  assert.equal(current.rebind, undefined);
});

test("migrates a legacy auth sequence without trusting legacy native bootstrap scope", testOptions, async (t) => {
  const directory = await tempPrivateDir(t);
  const firstDaemon = await startDaemon(directory);
  const bootstrap = localBootstrap(firstDaemon);
  const legacyCredential = { ...bootstrap, authSeq: 11 };
  const { store } = firstDaemon.daemon;
  const { confirmedAuthSeq, ...record } = store.devices.credentials[bootstrap.deviceId];
  assert.equal(confirmedAuthSeq, bootstrap.authSeq);
  store.saveDevices({
    ...store.devices,
    credentials: {
      ...store.devices.credentials,
      [bootstrap.deviceId]: {
        ...record, authSeq: legacyCredential.authSeq, scope: scope("legacy-company"), baseUrl: firstDaemon.baseUrl,
      },
    },
  });
  await firstDaemon.daemon.close();

  const restarted = await startDaemon(directory);
  const browser = await connectBrowser(t, restarted, legacyCredential);
  assert.equal(browser.welcome.deviceId, legacyCredential.deviceId);
  assert.equal(browser.welcome.authSeq, legacyCredential.authSeq + 1);
  assert.equal(browser.rebind, undefined);
  const waiting = await mode(browser, "waiting", false);
  assert.equal(waiting.scope, undefined);
  assert.equal(waiting.paired, false);
  await restarted.daemon.close();

  const afterAck = await startDaemon(directory);
  const stale = await connectBrowser(t, afterAck, legacyCredential);
  assert.notEqual(stale.rebind.deviceId, legacyCredential.deviceId);
  assert.equal((await mode(stale, "waiting", false)).scope, undefined);
});

test("restores edition-keyed vaults and applies legacy revocation only at its gateway", testOptions, async (t) => {
  const local = await fixture(t);
  const cloud = await mockCloud(t);
  const otherCloud = await mockCloud(t);
  const company = { ...scope("legacy-shared-company"), edition: "0-6" };
  const otherEdition = { ...company, edition: "0-88" };
  const otherGatewayScope = { ...company, edition: "0-42" };
  const token = "plr_mock-legacy-vault-token";
  const otherToken = "plr_mock-legacy-other-gateway-token";
  const account = cloud.addAccount(token, local.info.relayId);
  otherCloud.addAccount(otherToken, local.info.relayId);
  const accountKey = [company.tenantId, company.userId, company.identify].join("|");
  const vaultName = (key) => `relay-auth.${createHash("sha256").update(key).digest("hex")}.vault`;
  const canonicalName = vaultName(JSON.stringify([cloud.baseUrl, accountKey]));
  const otherCanonicalName = vaultName(JSON.stringify([otherCloud.baseUrl, accountKey]));
  const legacyName = vaultName(`${accountKey}|${company.edition}`);
  const binding = { scope: company, baseUrl: cloud.baseUrl };
  const otherBinding = { scope: otherGatewayScope, baseUrl: otherCloud.baseUrl };
  const grant = local.daemon.createPairCode({}, binding);
  const otherGrant = local.daemon.createPairCode({}, otherBinding);
  const { json: credential } = await pair(local, { code: grant.code });
  const { json: otherCredential } = await pair(local, { code: otherGrant.code });
  assert.equal(credential.ok, true);
  assert.equal(otherCredential.ok, true);
  local.daemon.store.writeVault(legacyName, { ...binding, relayToken: token, expiresAt: Date.now() + 60_000 });
  local.daemon.store.writeVault(vaultName(`${accountKey}|${otherGatewayScope.edition}`), {
    ...otherBinding, relayToken: otherToken, expiresAt: Date.now() + 60_000,
  });
  await local.daemon.close();

  const restored = await startDaemon(local.directory);
  const browser = await connectBrowser(t, restored, credential);
  const otherBrowser = await connectBrowser(t, restored, otherCredential);
  reportDevice(browser);
  reportDevice(otherBrowser);
  await mode(browser, "relay_token", false);
  await mode(otherBrowser, "relay_token", false);
  await waitForRegistration(restored, cloud, token, browser.welcome.deviceId);
  await waitForRegistration(restored, otherCloud, otherToken, otherBrowser.welcome.deviceId);
  assert.equal(restored.daemon.store.readVault(canonicalName).relayToken, token);
  assert.equal(restored.daemon.store.readVault(otherCanonicalName).relayToken, otherToken);
  assert.equal(fs.existsSync(join(restored.daemon.store.dir, legacyName)), false, "migrated legacy vault must be removed from disk");
  assert.equal(restored.daemon.scopes.size, 2);
  await until(() => account.streams.size, "restored legacy SSE stream");

  // An earlier daemon could revoke a sibling edition while leaving the first token live on disk.
  restored.daemon.store.writeVault(vaultName(`${accountKey}|${otherEdition.edition}`), {
    ...binding, scope: otherEdition, revoked: true,
  });
  await restored.daemon.close();
  const requestCount = cloud.requests.length;
  const otherRequestCount = otherCloud.requests.length;
  const afterRevocation = await startDaemon(local.directory);
  const revoked = await connectBrowser(t, afterRevocation, { ...credential, authSeq: browser.welcome.authSeq });
  const unaffected = await connectBrowser(t, afterRevocation, { ...otherCredential, authSeq: otherBrowser.welcome.authSeq });
  reportDevice(revoked);
  reportDevice(unaffected);
  await mode(revoked, "revoked", false);
  await mode(unaffected, "relay_token", false);
  await waitForRegistration(afterRevocation, otherCloud, otherToken, unaffected.welcome.deviceId, otherRequestCount);
  assert.deepEqual(afterRevocation.daemon.store.readVault(canonicalName), { ...binding, revoked: true });
  const requestId = randomUUID();
  revoked.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId });
  const response = await revoked.waitFor(TYPE.UPSTREAM_RESPONSE, (entry) => entry.requestId === requestId);
  assert.equal(response.status, 403);
  assert.equal(response.body.code, "relay_revoked");
  assert.equal(cloud.requests.length, requestCount);
});

function reportDevice(browser, device = {}) {
  browser.send({
    type: TYPE.STATUS_UPDATE,
    device: {
      browserVendor: "adspower",
      status: 1,
      supportedFlows: ["web-page-collector"],
      capabilities: [
        { kind: "flow", id: "web-page-collector", sideEffect: "read" },
        { kind: "bridge", id: "extract_page", sideEffect: "read" },
        { kind: "bridge", id: "run_js", sideEffect: "write" },
      ],
      ...device,
    },
  });
}

function devicesOf(entry) {
  return entry.body.devices ?? [entry.body];
}

function pollsOf(cloud, token, deviceId, since = 0) {
  return cloud.requests.slice(since).flatMap((entry) => entry.path === RELAY_ROUTES.poll && entry.token === token
    ? devicesOf(entry).filter((device) => device.deviceId === deviceId) : []);
}

async function waitForRegistration(local, cloud, token, deviceId, since = 0) {
  return until(() => {
    const session = local.daemon.activeByDeviceId.get(deviceId);
    if (session && !session.polling && session.nextPoll > local.daemon.now()) {
      return pollsOf(cloud, token, deviceId, since)[0];
    }
  }, `registration poll and backoff for ${deviceId}`);
}

function proxyResponses(browser, verifiedScope, queue = new Map()) {
  const requests = [];
  browser.ws.on("message", (text) => {
    const message = JSON.parse(text);
    if (message.type !== TYPE.UPSTREAM_FETCH || message.path === IDENTITY_PATH) return;
    requests.push(message);
    const task = message.path === FLOW_TASK_ROUTES.poll ? queue.get(message.body.deviceId) : undefined;
    if (task) queue.delete(message.body.deviceId);
    browser.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: message.requestId,
      status: 200,
      verifiedScope,
      body: message.path === FLOW_TASK_ROUTES.poll ? { ok: true, task: task ?? null } : { ok: true },
    });
  });
  return requests;
}

test("requires identity proof on the reporting connection before sharing an existing relay scope", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("verified-company");
  const token = "plr_mock-verified-token";
  const account = cloud.addAccount(token, local.info.relayId);
  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await mode(leader, "relay_token", true);
  await until(() => account.streams.size, "verified scope SSE stream");

  const credential = localBootstrap(local, { scope: company, baseUrl: cloud.baseUrl });
  const browser = await connectBrowser(t, local, credential);
  const waiting = await mode(browser, "waiting", false);
  assert.equal(waiting.scope, undefined);
  assert.equal(waiting.paired, false);
  const followerReportId = randomUUID();
  browser.send({
    type: TYPE.AUTH_REPORT, requestId: followerReportId, loggedIn: false, scope: company, baseUrl: cloud.baseUrl,
  });
  const followerStatus = await browser.waitFor(TYPE.STATUS_UPDATE, (message) => message.requestId === followerReportId);
  assert.equal(followerStatus.mode, "waiting");
  assert.equal(followerStatus.scope, undefined);
  reportDevice(browser);
  const task = taskFor(browser.welcome.deviceId);
  cloud.enqueue(token, task);

  const reportId = randomUUID();
  sendLoginReport(browser, cloud, company, {}, reportId);
  const identity = await browser.waitFor(TYPE.UPSTREAM_FETCH, (message) => message.path === IDENTITY_PATH);
  assert.deepEqual(identity.scope, company);
  assert.equal(identity.baseUrl, cloud.baseUrl);
  const fetchId = randomUUID();
  browser.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: fetchId });
  assert.equal((await browser.waitFor(TYPE.UPSTREAM_RESPONSE, (reply) => reply.requestId === fetchId)).status, 403);

  replyToIdentity(browser, identity, company, scope("other-company"));
  const rejected = await browser.waitFor(TYPE.UPSTREAM_RESPONSE, (reply) => reply.requestId === reportId);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, "scope_not_verified");
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.poll
    && devicesOf(entry).some((device) => device.deviceId === browser.welcome.deviceId)), false);
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.keys), false);
  assert.equal(browser.messages.some((entry) => entry.mode === "relay_token" || entry.type === TYPE.TASK_DISPATCH), false);
  assert.equal(account.claims.has(task.taskId), false);

  sendLoginReport(browser, cloud, company);
  const retry = await browser.waitFor(TYPE.UPSTREAM_FETCH, (message) => message.path === IDENTITY_PATH
    && message.requestId !== identity.requestId);
  const { edition, ...accountIdentity } = company;
  const otherEdition = `${edition}-other-industry`;
  replyToIdentity(browser, retry, { ...company, edition: otherEdition }, { ...accountIdentity, clientType: otherEdition });
  const verified = await mode(browser, "relay_token", false);
  assert.deepEqual(verified.scope, company);
  assert.equal(verified.paired, false);
  await browser.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === task.taskId);
  assert.equal(account.claims.get(task.taskId).deviceId, browser.welcome.deviceId);
});

test("shares token, paired devices and fallback proxy across editions of the same account", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = { ...scope("shared-company"), edition: "0-6" };
  const otherEdition = { ...company, edition: "0-88" };
  const token = "plr_mock-shared-editions";
  const account = cloud.addAccount(token, local.info.relayId);
  const leader = await connectBrowser(t, local, localBootstrap(local));
  const proxied = proxyResponses(leader, otherEdition);
  reportLogin(leader, cloud, company);
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  assert.deepEqual(mint.scope, company);
  replyToMint(leader, mint, local, token, otherEdition);
  await mode(leader, "relay_token", true);

  const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
  reportLogin(follower, cloud, otherEdition);
  await waitForRegistration(local, cloud, token, follower.welcome.deviceId);
  await until(() => local.daemon.activeByDeviceId.get(follower.welcome.deviceId)?.loggedIn,
    "same-account identity verification for the paired browser");
  const shared = await follower.waitFor(TYPE.STATUS_UPDATE, (entry) => entry.mode === "relay_token" && entry.browserCount === 2);
  assert.equal(shared.paired, true);
  assert.equal(shared.isAuthLeader, false);
  assert.deepEqual(shared.scope, otherEdition);
  assert.equal(local.daemon.scopes.size, 1);
  assert.equal(follower.messages.some((entry) => entry.type === TYPE.AUTH_MINT_RELAY_TOKEN), false);

  account.denials.set(RELAY_ROUTES.keys, { status: 403, body: { ok: false, code: "gateway_forbidden" } });
  const requestId = randomUUID();
  follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId });
  const response = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (entry) => entry.requestId === requestId);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true });
  assert.deepEqual(response.verifiedScope, otherEdition);
  const keys = proxied.find(({ path }) => path === "/api/pagelens/flows/keys");
  assert.deepEqual(keys.scope, otherEdition);
  assert.equal(keys.body.deviceId, follower.welcome.deviceId);
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.keys && entry.token === token), true);

  // When the Leader switches edition in leader_proxy mode, daemon re-verifies and broadcasts the updated edition.
  const statusBeforeSwitch = follower.messages.length;
  reportLogin(leader, cloud, company);
  const switchedStatus = await until(
    () => follower.messages.slice(statusBeforeSwitch).find(
      (entry) => entry.type === TYPE.STATUS_UPDATE && entry.mode === "leader_proxy" && entry.scope?.edition === company.edition,
    ),
    "follower status updated with new Leader edition",
  );
  assert.deepEqual(switchedStatus.scope, company);

  await leader.disconnect();
  const promoted = await mode(follower, "leader_proxy", true);
  assert.deepEqual(promoted.scope, otherEdition);
});

test("delivers scoped SSE tasks with no Leader and uses encrypted credentials for direct poll, report and flows", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const scopeA = scope("company-a");
  const scopeB = scope("company-b");
  const tokenA = "plr_mock-company-a";
  const tokenB = "plr_mock-company-b";
  const cloudA = cloud.addAccount(tokenA, local.info.relayId);
  const cloudB = cloud.addAccount(tokenB, local.info.relayId);
  const fakeCookie = "phase2-test-cookie=never-forward";
  const leaderA = await connectBrowser(t, local, localBootstrap(local), { headers: { cookie: fakeCookie } });
  const leaderB = await connectBrowser(t, local, localBootstrap(local));
  proxyResponses(leaderA, scopeA);
  proxyResponses(leaderB, scopeB);
  reportLogin(leaderA, cloud, scopeA);
  reportLogin(leaderB, cloud, scopeB);
  const [mintA, mintB] = await Promise.all([
    leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN),
    leaderB.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN),
  ]);
  replyToMint(leaderA, mintA, local, tokenA, scopeA);
  replyToMint(leaderB, mintB, local, tokenB, scopeB);

  const [followerCredential, followerBCredential] = await Promise.all([
    pairWithLeader(local, leaderA), pairWithLeader(local, leaderB, "ticket"),
  ]);
  const followerA = await connectBrowser(t, local, followerCredential);
  const followerB = await connectBrowser(t, local, followerBCredential);
  reportDevice(followerA);
  reportDevice(followerB);

  const wrongLoginId = randomUUID();
  followerA.send({ type: TYPE.AUTH_REPORT, requestId: wrongLoginId, loggedIn: true, scope: scopeB, baseUrl: cloud.baseUrl });
  const wrongLogin = await followerA.waitFor(TYPE.UPSTREAM_RESPONSE, (reply) => reply.requestId === wrongLoginId);
  assert.equal(wrongLogin.status, 403);
  assert.equal(wrongLogin.body.code, "scope_mismatch");
  const correctLoginId = randomUUID();
  followerA.send({ type: TYPE.AUTH_REPORT, requestId: correctLoginId, loggedIn: false, scope: scopeA, baseUrl: cloud.baseUrl });
  await followerA.waitFor(TYPE.STATUS_UPDATE, (reply) => reply.requestId === correctLoginId && reply.mode === "relay_token");

  const deviceA = followerA.welcome.deviceId;
  const deviceB = followerB.welcome.deviceId;
  const [pairedByCode, pairedByTicket] = await Promise.all([
    mode(followerA, "relay_token", false),
    mode(followerB, "relay_token", false),
    until(() => cloudA.streams.size && cloudB.streams.size, "both scope streams"),
    waitForRegistration(local, cloud, tokenA, deviceA),
    waitForRegistration(local, cloud, tokenB, deviceB),
  ]);
  assert.equal(pairedByCode.paired, true);
  assert.equal(pairedByTicket.paired, true);
  const devicesA = [leaderA.welcome.deviceId, deviceA];
  const devicesB = [leaderB.welcome.deviceId, deviceB];
  const scopedVaults = (await readdir(local.privateDir)).filter((name) => /^relay-auth\..+\.vault$/u.test(name));
  assert.equal(scopedVaults.length, 2);
  for (const name of scopedVaults) {
    const path = join(local.privateDir, name);
    await assertPrivate(path);
    const ciphertext = await readFile(path);
    assert.equal(ciphertext.includes(tokenA), false);
    assert.equal(ciphertext.includes(tokenB), false);
    assert.equal(ciphertext.includes(fakeCookie), false);
  }

  const currentStream = [...cloudA.streams][0];
  const statusOffset = followerA.messages.length;
  await leaderA.disconnect();
  await until(() => followerA.messages.slice(statusOffset).some((message) => message.type === TYPE.STATUS_UPDATE
    && message.mode === "relay_token" && message.browserCount === 1), "follower status after Leader departure");
  assert.equal([...cloudA.streams][0], currentStream);
  const wrongScopeTask = taskFor(deviceB);
  const taskA = taskFor(deviceA);
  const taskB = taskFor(deviceB);
  cloud.enqueue(tokenA, wrongScopeTask);
  cloud.enqueue(tokenA, taskA);
  cloud.enqueue(tokenB, taskB);
  const [dispatchA, dispatchB] = await Promise.all([
    followerA.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === taskA.taskId),
    followerB.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === taskB.taskId),
  ]);
  assert.equal(dispatchA.task.leaseToken, taskA.leaseToken);
  assert.equal(dispatchB.task.leaseToken, taskB.leaseToken);
  assert.equal([...cloudA.streams][0], currentStream);
  assert.equal(followerB.messages.some((message) => message.task?.taskId === wrongScopeTask.taskId), false);
  for (const entry of cloud.requests.filter(({ path }) => path === RELAY_ROUTES.poll)) {
    const allowed = entry.token === tokenA ? devicesA : devicesB;
    assert.ok(devicesOf(entry).every((device) => allowed.includes(device.deviceId)));
  }

  cloud.emit(tokenA, "task.cancelled", { taskId: taskB.taskId, targetDeviceId: deviceB });
  await until(() => local.daemon.activeByDeviceId.get(deviceA)?.scopeState?.cancelled.has(taskB.taskId),
    "wrong-account cancellation to be processed in its sending scope");
  await ping(followerB);
  assert.equal(followerB.messages.some((message) => message.type === TYPE.TASK_CANCEL), false);
  cloud.emit(tokenB, "task.cancelled", { taskId: taskA.taskId, targetDeviceId: deviceA });
  cloud.emit(tokenB, "task.cancelled", { taskId: taskB.taskId, targetDeviceId: deviceB });
  await followerB.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === taskB.taskId);
  await ping(followerA);
  assert.equal(followerA.messages.some((message) => message.type === TYPE.TASK_CANCEL), false);

  const reportRequestId = randomUUID();
  followerA.send({
    type: TYPE.TASK_REPORT,
    requestId: reportRequestId,
    taskId: taskA.taskId,
    body: {
      leaseToken: taskA.leaseToken,
      status: "succeeded",
      result: { title: "collected", Cookie: fakeCookie, headers: { "Set-Cookie": fakeCookie } },
    },
  });
  const completion = await until(() => cloud.requests.find((entry) => entry.path === RELAY_ROUTES.report(taskA.taskId)),
    "direct task report");
  assert.equal(completion.token, tokenA);
  assert.equal(completion.body.result.title, "collected");
  assert.equal(JSON.stringify(completion.body).includes(fakeCookie), false);
  assert.equal(completion.body.leaseToken, taskA.leaseToken);
  assert.equal((await followerA.waitFor(TYPE.UPSTREAM_RESPONSE, (reply) => reply.requestId === reportRequestId)).status, 200);

  const forbiddenBridge = taskFor(followerA.welcome.deviceId, { capabilityKind: "bridge", flowId: "run_js" });
  cloud.enqueue(tokenA, forbiddenBridge);
  const deniedBridge = await until(
    () => cloud.requests.find((entry) => entry.path === RELAY_ROUTES.report(forbiddenBridge.taskId)),
    "failed report for forbidden bridge tool",
  );
  assert.equal(deniedBridge.body.errorCode, "capability_forbidden");
  assert.equal(followerA.messages.some((message) => message.task?.taskId === forbiddenBridge.taskId), false);
  const allowedBridge = taskFor(followerA.welcome.deviceId, { capabilityKind: "bridge", flowId: "bridge.read:extract_page" });
  cloud.enqueue(tokenA, allowedBridge);
  await followerA.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === allowedBridge.taskId);

  for (const operation of ["resolve", "payload", "keys"]) {
    const body = { flowId: taskA.flowId };
    const requestId = randomUUID();
    const response = { ok: true, operation };
    cloud.responses.set(RELAY_ROUTES[operation], response);
    followerA.send({ type: TYPE.UPSTREAM_FETCH, operation, requestId, body });
    const received = await followerA.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === requestId);
    assert.equal(received.status, 200);
    assert.deepEqual(received.body, response);
    const cloudRequest = cloud.requests.find((entry) => entry.path === RELAY_ROUTES[operation]);
    assert.equal(cloudRequest.token, tokenA);
    assert.equal(cloudRequest.method, "POST");
    assert.equal(cloudRequest.body.flowId, taskA.flowId);
  }
  assert.ok(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.stream
    && entry.headers.authorization === `Bearer ${tokenA}`));
  assert.ok(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.poll && entry.relayFrame));
  assert.ok(cloud.requests.every((entry) => !entry.headers.cookie && !entry.headers["set-cookie"]));

  cloud.emit(tokenB, "relay.revoked", { relayId: local.info.relayId });
  await Promise.all([
    followerB.waitFor(TYPE.RELAY_REVOKED),
    mode(followerB, "revoked", false),
    until(() => cloudB.streams.size === 0, "revoked stream to close"),
  ]);
  assert.deepEqual(await followerB.closed, { code: 1000, reason: "relay_revoked" });
  assert.deepEqual(await leaderB.closed, { code: 1000, reason: "relay_revoked" });
  const remainingVaults = (await readdir(local.privateDir)).filter((name) => /^relay-auth\..+\.vault$/u.test(name));
  assert.equal(remainingVaults.length, 1);
  assert.equal(local.daemon.store.devices.credentials[followerBCredential.deviceId], undefined);
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.keys && entry.token === tokenB), false);

  await local.daemon.close();
  const restartOffset = cloud.requests.length;
  const restarted = await startDaemon(local.directory, { pollIntervalMs: 60_000 });
  const restored = await connectBrowser(t, restarted, { ...followerCredential, authSeq: followerA.welcome.authSeq });
  const revokedAfterRestart = await openBrowser(t, restarted.wsUrl);
  await authenticate(revokedAfterRestart, { ...followerBCredential, authSeq: followerB.welcome.authSeq });
  assert.deepEqual(await revokedAfterRestart.closed, { code: 1008, reason: "auth_failed" });
  assert.equal(revokedAfterRestart.messages.some((message) => message.type === TYPE.WELCOME), false);
  reportDevice(restored);
  await Promise.all([
    until(() => [...cloudA.streams].some((stream) => stream !== currentStream), "restored scope stream"),
    waitForRegistration(restarted, cloud, tokenA, restored.welcome.deviceId, restartOffset),
  ]);
  const restoredTask = taskFor(restored.welcome.deviceId);
  cloud.enqueue(tokenA, restoredTask);
  await restored.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === restoredTask.taskId);
});

test("rebinds a cloud-conflicted device on its open socket and resumes polling after a lease expires", testOptions, async (t) => {
  let currentTime = Date.now();
  const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("conflict-company");
  const token = "plr_mock-conflict-token";
  const account = cloud.addAccount(token, local.info.relayId);
  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  replyToMint(leader, mint, local, token, company);
  const original = await pairWithLeader(local, leader);
  account.conflicts.add(original.deviceId);
  const follower = await connectBrowser(t, local, original);
  reportDevice(follower);

  const rebound = await follower.waitFor(TYPE.IDENTITY_REBIND);
  assert.notEqual(rebound.deviceId, original.deviceId);
  assert.notEqual(rebound.browserToken, original.browserToken);
  assert.equal(rebound.authSeq, 1);
  await assertRebindProof(rebound, original.browserToken, local.info.relayId, rebound.serverHmac);
  const polls = (deviceId) => pollsOf(cloud, token, deviceId);
  const freshPoll = await waitForRegistration(local, cloud, token, rebound.deviceId);
  assert.equal(freshPoll.authSeq, rebound.authSeq);
  assert.equal(freshPoll.instanceId, polls(original.deviceId)[0].instanceId);
  assert.equal(polls(original.deviceId).length, 1);
  await until(() => account.streams.size, "conflict scope SSE stream");

  const first = { ...taskFor(rebound.deviceId), leaseExpiresAt: new Date(currentTime + 1_000).toISOString() };
  cloud.enqueue(token, first);
  await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === first.taskId);

  const busyPoll = Promise.withResolvers();
  account.beforePoll = (devices) => devices.some((device) => device.deviceId === rebound.deviceId && device.busy)
    ? busyPoll.promise : undefined;
  const pollCount = polls(rebound.deviceId).length;
  const next = taskFor(rebound.deviceId);
  cloud.enqueue(token, next);
  try {
    await until(() => polls(rebound.deviceId).slice(pollCount).some(({ busy }) => busy), "busy poll before lease expiry");
    assert.equal(account.claims.has(next.taskId), false);
    currentTime += 1_001;
    await follower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === first.taskId);
  } finally {
    busyPoll.resolve();
  }
  await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === next.taskId);
  assert.equal(account.claims.get(next.taskId)?.busy, false);
  assert.equal(polls(original.deviceId).length, 1);

  await follower.disconnect();
  const reconnected = await connectBrowser(t, local, rebound);
  assert.equal(reconnected.welcome.deviceId, rebound.deviceId);
  assert.equal(reconnected.rebind, undefined);
});

for (const [label, mismatch] of [
  ["missing", null],
  ["different-tenant", { tenantId: "other-tenant" }],
  ["different-user", { userId: "other-user" }],
  ["different-identity-type", { identify: "0" }],
]) {
  test(`rejects mint and proxy responses with ${label} account proof`, testOptions, async (t) => {
    const local = await fixture(t);
    const cloud = await mockCloud(t);
    const company = scope("proof-company");
    const verifiedScope = mismatch ? { ...company, ...mismatch } : undefined;
    const token = "plr_mock_unverified_token";
    cloud.addAccount(token, local.info.relayId);
    const leader = await connectBrowser(t, local, localBootstrap(local));
    reportLogin(leader, cloud, company);
    const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
    replyToMint(leader, mint, local, token, verifiedScope);
    const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
    await mode(follower, "leader_proxy", false);

    const requestId = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId });
    const fetch = await leader.waitFor(TYPE.UPSTREAM_FETCH, (message) => message.path === "/api/pagelens/flows/keys");
    leader.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: fetch.requestId,
      status: 200,
      verifiedScope,
      body: { ok: true, keys: ["unverified-account-key"] },
    });
    const reply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === requestId);
    assert.equal(reply.status, 403);
    assert.deepEqual(reply.body, { ok: false, code: "proxy_scope_mismatch" });
    assert.equal(cloud.requests.some((request) => request.token === token), false);
    assert.equal((await readdir(local.privateDir)).some((name) => name.startsWith("relay-auth.")), false);
  });
}

for (const { route, response, label } of [
  {
    route: RELAY_ROUTES.stream,
    response: { status: 401, body: { ok: false, code: "_local_user_info" } },
    label: "HTTP 401 gateway stream",
  },
  {
    route: RELAY_ROUTES.stream,
    response: { status: 302, headers: { "content-type": "text/html", location: "/login" }, body: "<html>Login</html>" },
    label: "HTTP stream redirect to gateway login",
  },
  {
    route: RELAY_ROUTES.poll,
    response: { status: 302, headers: { "content-type": "text/html", location: "/login" }, body: "<html>Login</html>" },
    label: "HTTP machine poll redirect to gateway login",
  },
  { route: RELAY_ROUTES.poll, response: { status: 403, body: { ok: false } }, label: "HTTP 403 poll" },
  { route: RELAY_ROUTES.poll, response: { status: 200, body: { data: { code: -702 } } }, label: "CGW -702 poll" },
]) {
  test(`falls back to the authenticated browser on ${label}`, testOptions, async (t) => {
    const useBearer = response.status === 403;
    const local = await fixture(t, {
      pollIntervalMs: 60_000,
      fallbackPollIntervalMs: 50,
      ...(useBearer && { tokenCarrier: "bearer" }),
    });
    const cloud = await mockCloud(t);
    const company = scope("fallback-company");
    const token = "plr_mock-fallback-token";
    const account = cloud.addAccount(token, local.info.relayId);
    account.denials.set(route, response);
    const queue = new Map();
    const alternate = await connectBrowser(t, local, localBootstrap(local));
    const alternateRequests = proxyResponses(alternate, company, queue);
    const leader = await connectBrowser(t, local, localBootstrap(local));
    const leaderRequests = proxyResponses(leader, company, queue);
    reportLogin(alternate, cloud, company, { browserVendor: "adspower" });
    await alternate.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
    reportLogin(leader, cloud, company, { browserVendor: "chrome" });
    const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
    assert.equal(mint.baseUrl, cloud.baseUrl);
    replyToMint(leader, mint, local, token, company);
    const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
    reportDevice(follower);
    const denied = await until(() => cloud.requests.find((entry) => entry.path === route && entry.token === token), label);
    if (useBearer) {
      assert.equal(denied.headers.authorization, `Bearer ${token}`);
      assert.equal(denied.relayFrame, false);
    }
    await mode(follower, "leader_proxy", false);
    const firstTask = taskFor(follower.welcome.deviceId);
    queue.set(firstTask.targetDeviceId, firstTask);
    await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === firstTask.taskId);
    const firstPoll = leaderRequests.find((entry) => entry.path === FLOW_TASK_ROUTES.poll
      && entry.body.deviceId === follower.welcome.deviceId);
    assert.equal(firstPoll.body.relayMode, "loopback");
    assert.equal(firstPoll.body.relayId, local.info.relayId);
    assert.equal(firstPoll.body.machineId, local.info.machineId);
    assert.ok(firstPoll.body.capabilities.some(({ id }) => id === "web-page-collector"));
    assert.ok(firstPoll.body.capabilities.some(({ id }) => id === "extract_page"));
    assert.equal(firstPoll.body.capabilities.some(({ id }) => id === "run_js"), false);

    if (response.status === 401) {
      const firstReportId = randomUUID();
      follower.send({
        type: TYPE.TASK_REPORT,
        requestId: firstReportId,
        taskId: firstTask.taskId,
        body: { leaseToken: firstTask.leaseToken, status: "succeeded" },
      });
      const firstReport = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (reply) => reply.requestId === firstReportId);
      assert.equal(firstReport.status, 200);
      await leader.disconnect();
      await mode(alternate, "leader_proxy", true);
      const nextTask = taskFor(follower.welcome.deviceId);
      queue.set(nextTask.targetDeviceId, nextTask);
      await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === nextTask.taskId);
      assert.ok(alternateRequests.some((entry) => entry.path === FLOW_TASK_ROUTES.poll
        && entry.body.deviceId === follower.welcome.deviceId));
      follower.send({
        type: TYPE.TASK_REPORT,
        taskId: nextTask.taskId,
        body: { leaseToken: nextTask.leaseToken, status: "succeeded", result: { count: 1 } },
      });
      const report = await until(() => alternateRequests.find((entry) => entry.path === FLOW_TASK_ROUTES.report(nextTask.taskId)),
        "report proxied by replacement Leader");
      assert.equal(report.body.leaseToken, nextTask.leaseToken);
      assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.report(nextTask.taskId)), false);
    }
  });
}

for (const [label, route] of [["SSE", RELAY_ROUTES.stream], ["machine poll", RELAY_ROUTES.poll]]) {
  test(`revokes the scope and cancels active leases on ${label} 401 relay_unauthorized`, testOptions, async (t) => {
    const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 50 });
    const cloud = await mockCloud(t);
    const company = scope("revoked-company");
    const token = "plr_mock-revoked-token";
    const account = cloud.addAccount(token, local.info.relayId);
    const leader = await connectBrowser(t, local, localBootstrap(local));
    const proxyRequests = proxyResponses(leader, company);
    reportLogin(leader, cloud, company);
    replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
    const credential = await pairWithLeader(local, leader);
    const follower = await connectBrowser(t, local, credential);
    reportDevice(follower);
    await Promise.all([
      mode(follower, "relay_token", false),
      until(() => account.streams.size, "active SSE stream"),
      waitForRegistration(local, cloud, token, follower.welcome.deviceId),
    ]);
    const lease = taskFor(follower.welcome.deviceId);
    cloud.enqueue(token, lease);
    await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === lease.taskId);

    const requestCount = cloud.requests.length;
    account.denials.set(route, { status: 401, body: { ok: false, code: "relay_unauthorized" } });
    if (route === RELAY_ROUTES.stream) {
      for (const stream of account.streams) stream.end();
    } else {
      cloud.emit(token, "task.available", { targetDeviceId: follower.welcome.deviceId });
    }
    await until(() => cloud.requests.slice(requestCount).some((entry) => entry.path === route && entry.token === token),
      `${label} revocation response`);
    await Promise.all([
      follower.waitFor(TYPE.RELAY_REVOKED),
      leader.waitFor(TYPE.RELAY_REVOKED),
      mode(follower, "revoked", false),
      mode(leader, "revoked", false),
      follower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === lease.taskId),
      until(() => account.streams.size === 0, "revoked SSE stream closed"),
    ]);
    assert.deepEqual(await follower.closed, { code: 1000, reason: "relay_revoked" });
    assert.deepEqual(await leader.closed, { code: 1000, reason: "relay_revoked" });
    assert.equal(follower.messages.some(({ mode }) => mode === "leader_proxy"), false);
    assert.equal(leader.messages.some(({ mode }) => mode === "leader_proxy"), false);
    assert.deepEqual(proxyRequests, []);
    assert.equal((await readdir(local.privateDir)).some((name) => /^relay-auth\..+\.vault$/u.test(name)), false);

    await local.daemon.close();
    const cloudRequests = cloud.requests.length;
    const restarted = await startDaemon(local.directory);
    assert.equal(restarted.daemon.scopes.size, 0);
    assert.equal(cloud.requests.length, cloudRequests);
    const rejected = await openBrowser(t, restarted.wsUrl);
    await authenticate(rejected, { ...credential, authSeq: follower.welcome.authSeq });
    assert.deepEqual(await rejected.closed, { code: 1008, reason: "auth_failed" });
    assert.equal(rejected.messages.some((message) => message.type === TYPE.WELCOME), false);
    assert.equal(cloud.requests.length, cloudRequests);
  });
}

test("edition rotation proactively closes old SSE stream, cancels old leases, rejects stale reports, and clears persisted old token", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const editionA = { ...scope("rotate-company"), edition: "0-6" };
  const editionB = { ...editionA, edition: "0-88" };
  const tokenA = "plr_mock-rotate-06";
  const accountA = cloud.addAccount(tokenA, local.info.relayId);

  const leader = await connectBrowser(t, local, localBootstrap(local));
  sendLoginReport(leader, cloud, editionA);
  const idA = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === IDENTITY_PATH);
  replyToIdentity(leader, idA, editionA);
  const mintA = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  replyToMint(leader, mintA, local, tokenA, editionA);
  await mode(leader, "relay_token", true);
  await until(() => accountA.streams.size === 1, "initial 0-6 SSE stream opened");

  const credential = await pairWithLeader(local, leader);
  const follower = await connectBrowser(t, local, credential);
  follower.send({ type: TYPE.STATUS_UPDATE, device: { deviceName: "Rotate Follower", browserVendor: "chrome" } });
  await mode(follower, "relay_token", false);
  await waitForRegistration(local, cloud, tokenA, follower.welcome.deviceId);

  // Give follower an active lease under edition 0-6.
  const leaseA = taskFor(follower.welcome.deviceId);
  cloud.enqueue(tokenA, leaseA);
  cloud.emit(tokenA, "task.available", { targetDeviceId: follower.welcome.deviceId });
  await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === leaseA.taskId);

  // Now Leader switches to edition 0-88 (and re-mint is NOT answered yet so no new stream opens).
  sendLoginReport(leader, cloud, editionB);
  const idB = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === IDENTITY_PATH && m.requestId !== idA.requestId);
  replyToIdentity(leader, idB, editionB);

  // 1) Daemon proactively closes the old 0-6 SSE stream and cancels the old 0-6 lease BEFORE any new stream exists.
  await Promise.all([
    until(() => accountA.streams.size === 0, "daemon proactively closed old 0-6 SSE stream"),
    follower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === leaseA.taskId),
    leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN, (message) => message.requestId !== mintA.requestId),
  ]);

  // 2) Submitting a report for the cancelled old-edition lease is rejected with 403 invalid_task_lease.
  const lateReportId = randomUUID();
  follower.send({
    type: TYPE.TASK_REPORT,
    requestId: lateReportId,
    taskId: leaseA.taskId,
    body: { leaseToken: leaseA.leaseToken, status: "succeeded", result: { stale: true } },
  });
  const lateReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === lateReportId);
  assert.equal(lateReply.status, 403);
  assert.equal(lateReply.body.code, "invalid_task_lease");

  // 3) Migrated legacy edition-keyed vault files + writeVault/rmSync failure + staleVaultPending retry + stopServer cleanup:
  //    Restart MUST NEVER resurrect an obsolete edition token from either canonical or leftover legacy vault files.
  const state = [...local.daemon.scopes.values()][0];
  const accountKey = [editionA.tenantId, editionA.userId, editionA.identify].join("|");
  const legacyVaultA = `relay-auth.${createHash("sha256").update(`${accountKey}|${editionA.edition}`).digest("hex")}.vault`;
  const origWriteVault = local.daemon.store.writeVault.bind(local.daemon.store);
  const origRmSync = fs.rmSync;
  // Seed BOTH canonical vault and a leftover legacy edition-keyed vault for 0-6 on disk.
  origWriteVault(state.vault, { scope: editionA, baseUrl: state.baseUrl, relayToken: tokenA, expiresAt: Date.now() + 60_000 });
  origWriteVault(legacyVaultA, { scope: editionA, baseUrl: state.baseUrl, relayToken: tokenA, expiresAt: Date.now() + 60_000 });
  // Case 3a: writeVault throws AND rmSync throws -> staleVaultPending stays true until disk recovers.
  local.daemon.store.writeVault = () => {
    throw new Error("transient disk error");
  };
  fs.rmSync = () => {
    throw new Error("transient unlink error");
  };
  state.token = tokenA;
  state.tokenScope = editionA;
  try {
    local.daemon.clearStaleToken(state, editionB);
    assert.equal(state.staleVaultPending, true, "when both writeVault and rmSync fail, staleVaultPending must remain true for retry/stopServer");
  } finally {
    fs.rmSync = origRmSync;
  }
  // Case 3b: writeVault STILL fails, rmSync recovers -> stopServer() flushes staleVaultPending and removes BOTH canonical and legacy files.
  await local.daemon.close();
  local.daemon.store.writeVault = origWriteVault;
  assert.equal(state.staleVaultPending, false, "stopServer must flush staleVaultPending and delete canonical + legacy vaults");
  assert.equal(fs.existsSync(join(local.daemon.store.dir, legacyVaultA)), false, "legacy edition vault must be deleted");

  // 4) Restart daemon immediately without tick() or new mint: vault MUST NOT resurrect the old 0-6 token or edition.
  const restarted = await startDaemon(local.directory);
  const restoredFollower = await connectBrowser(t, restarted, { ...credential, authSeq: follower.welcome.authSeq });
  const restoredStatus = await restoredFollower.waitFor(TYPE.STATUS_UPDATE);
  assert.notEqual(restoredStatus.mode, "relay_token", "restarted daemon must not resurrect stale 0-6 token from vault");
  assert.equal(accountA.streams.size, 0);
});

test("concurrent leader_proxy polls across edition shift keep new-edition leases and ignore delayed stale-edition responses", testOptions, async (t) => {
  const local = await fixture(t);
  const cloud = await mockCloud(t);
  const editionA = { ...scope("concurrent-poll-shift"), edition: "0-6" };
  const editionB = { ...editionA, edition: "0-88" };
  const editionC = { ...editionA, edition: "0-99" };

  const leader = await connectBrowser(t, local, localBootstrap(local));
  sendLoginReport(leader, cloud, editionA);
  const idA = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === IDENTITY_PATH);
  replyToIdentity(leader, idA, editionA);
  const mintA = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  // Decline mint so daemon operates in leader_proxy mode.
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mintA.requestId, error: "mint_disabled" });
  await mode(leader, "leader_proxy", true);

  const cred1 = await pairWithLeader(local, leader);
  const cred2 = await pairWithLeader(local, leader);

  const follower1 = await connectBrowser(t, local, cred1);
  const follower2 = await connectBrowser(t, local, cred2);

  // Stop periodic tick interference during deterministic concurrent poll ordering.
  clearInterval(local.daemon.timer);
  reportDevice(follower1);
  reportDevice(follower2);

  // Collect the two concurrent follower poll proxy requests initiated while daemon still records editionA ("0-6").
  const poll1 = await leader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (m) => m.path === FLOW_TASK_ROUTES.poll && m.body?.deviceId === follower1.welcome.deviceId,
  );
  const poll2 = await leader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (m) => m.path === FLOW_TASK_ROUTES.poll && m.body?.deviceId === follower2.welcome.deviceId,
  );
  const state = [...local.daemon.scopes.values()][0];
  assert.equal(state.scope.edition, "0-6");

  // Both concurrent polls were executed by Leader on editionB ("0-88") and claimed valid tasks.
  const taskB1 = {
    taskId: "task-b-1",
    flowId: "web-page-collector",
    leaseToken: "lease-b-1",
    capabilityKind: "flow",
    params: {},
    leaseExpiresAt: Date.now() + 60_000,
  };
  const taskB2 = {
    taskId: "task-b-2",
    flowId: "web-page-collector",
    leaseToken: "lease-b-2",
    capabilityKind: "flow",
    params: {},
    leaseExpiresAt: Date.now() + 60_000,
  };
  leader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: poll1.requestId, status: 200, verifiedScope: editionB, body: { ok: true, task: taskB1 } });
  leader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: poll2.requestId, status: 200, verifiedScope: editionB, body: { ok: true, task: taskB2 } });

  const [disp1, disp2] = await Promise.all([
    follower1.waitFor(TYPE.TASK_DISPATCH),
    follower2.waitFor(TYPE.TASK_DISPATCH),
  ]);
  assert.deepEqual([disp1.task.taskId, disp2.task.taskId].sort(), ["task-b-1", "task-b-2"]);
  assert.equal(state.scope.edition, "0-88");
  // Neither valid B lease should have triggered a spurious release report.
  assert.equal(
    leader.messages.filter((m) => m.type === TYPE.UPSTREAM_FETCH && m.path?.includes("/report")).length,
    0,
    "second concurrent B poll must NOT be falsely released as stale",
  );

  // Drain any auto-queued busy polls from the edition shift, then clear leases for the reverse delayed-poll scenario (0-88 -> 0-99).
  const f1Session = [...state.members].find((s) => s.deviceId === follower1.welcome.deviceId);
  const f2Session = [...state.members].find((s) => s.deviceId === follower2.welcome.deviceId);
  for (const session of state.members) session.lease = null;
  for (const m of leader.messages) {
    if (m.type === TYPE.UPSTREAM_FETCH && m.path === FLOW_TASK_ROUTES.poll && m.body?.busy) {
      leader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: m.requestId, status: 200, verifiedScope: editionB, body: { ok: true } });
    }
  }
  await until(() => !f1Session.polling && !f2Session.polling, "followers idle after editionB shift");
  const seenPollIds = new Set(leader.messages.filter((m) => m.type === TYPE.UPSTREAM_FETCH).map((m) => m.requestId));
  local.daemon.pollSession(f1Session);
  local.daemon.pollSession(f2Session);
  const pollSlowB = await leader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (m) => m.path === FLOW_TASK_ROUTES.poll && m.body?.deviceId === follower1.welcome.deviceId && !m.body?.busy && !seenPollIds.has(m.requestId),
  );
  const pollFastC = await leader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (m) => m.path === FLOW_TASK_ROUTES.poll && m.body?.deviceId === follower2.welcome.deviceId && !m.body?.busy && !seenPollIds.has(m.requestId),
  );

  // Poll 2 (editionC "0-99") returns FIRST -> rotates state to 0-99 and dispatches taskC to follower2.
  const taskC = {
    taskId: "task-c-live",
    flowId: "web-page-collector",
    leaseToken: "lease-c-live",
    capabilityKind: "flow",
    params: {},
    leaseExpiresAt: Date.now() + 60_000,
  };
  leader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: pollFastC.requestId, status: 200, verifiedScope: editionC, body: { ok: true, task: taskC } });
  const dispC = await follower2.waitFor(TYPE.TASK_DISPATCH, (m) => m.task?.taskId === "task-c-live");
  assert.equal(dispC.task.taskId, "task-c-live");
  assert.equal(state.scope.edition, "0-99");

  // Now delayed Poll 1 (editionB "0-88") arrives AFTER daemon already moved to 0-99.
  leader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: pollSlowB.requestId,
    status: 200,
    verifiedScope: editionB,
    body: {
      ok: true,
      task: {
        taskId: "task-b-delayed",
        flowId: "web-page-collector",
        leaseToken: "lease-b-delayed",
        capabilityKind: "flow",
        params: {},
        leaseExpiresAt: Date.now() + 60_000,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 80));

  // Delayed 0-88 response must NEVER revert state to 0-88, must NEVER cancel follower2's 0-99 task,
  // and must NEVER dispatch stale task-b-delayed to follower1.
  assert.equal(state.scope.edition, "0-99", "delayed old-edition response must not revert current edition");
  assert.equal(f2Session.lease?.taskId, "task-c-live", "active new-edition lease must stay intact");
  assert.equal(
    follower2.messages.some((m) => m.type === TYPE.TASK_CANCEL && m.taskId === "task-c-live"),
    false,
    "active new-edition task must not be cancelled by delayed old-edition poll",
  );
  assert.equal(
    follower1.messages.some((m) => m.type === TYPE.TASK_DISPATCH && m.task?.taskId === "task-b-delayed"),
    false,
    "stale old-edition task must not be dispatched",
  );
});

function scopeVaultNames(baseUrl, targetScope) {
  const accountKey = [targetScope.tenantId, targetScope.userId, targetScope.identify].join("|");
  const vaultName = (key) => `relay-auth.${createHash("sha256").update(key).digest("hex")}.vault`;
  return {
    canonical: vaultName(JSON.stringify([baseUrl, accountKey])),
    legacy: vaultName(`${accountKey}|${targetScope.edition}`),
  };
}

function replyToMintAt(browser, mint, local, token, verifiedScope, expiresAt) {
  assert.equal(mint.path, RELAY_ROUTES.issue);
  assert.equal(mint.body.relayId, local.info.relayId);
  assert.equal(mint.body.machineId, local.info.machineId);
  browser.send({
    type: TYPE.AUTH_RELAY_TOKEN_GRANTED,
    requestId: mint.requestId,
    relayToken: token,
    verifiedScope,
    credential: {
      relayId: local.info.relayId,
      machineId: local.info.machineId,
      expiresAt: typeof expiresAt === "number" ? new Date(expiresAt).toISOString() : expiresAt,
    },
  });
}

function signedControlCall(local, action, payload) {
  const body = JSON.stringify(payload);
  const mac = createHmac("sha256", local.daemon.store.key)
    .update(JSON.stringify(["pagelens-relay-control-v1", local.info.relayId, local.info.pid, action, body]))
    .digest("hex");
  return httpCall(local.baseUrl, `/v1/control/${action}`, {
    method: "POST",
    body: payload,
    headers: { authorization: `RelayControl ${mac}` },
  });
}

async function completeRelayTask(cloud, token, browser, task = taskFor(browser.welcome.deviceId)) {
  cloud.enqueue(token, task);
  await browser.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === task.taskId);
  const reportId = randomUUID();
  browser.send({
    type: TYPE.TASK_REPORT,
    requestId: reportId,
    taskId: task.taskId,
    body: { leaseToken: task.leaseToken, status: "succeeded", result: { done: task.taskId } },
  });
  const reply = await browser.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === reportId);
  assert.equal(reply.status, 200);
  const reported = await until(
    () => cloud.requests.find((entry) => entry.path === RELAY_ROUTES.report(task.taskId) && entry.token === token),
    `cloud report for ${task.taskId}`,
  );
  assert.equal(reported.body.leaseToken, task.leaseToken);
  return { task, reply, reported };
}

for (const scenario of [
  { label: "SSE relay.revoked", kind: "sse_event", expectedReason: "relay_revoked" },
  { label: "HTTP 401 relay_unauthorized on poll", kind: "poll", status: 401, code: "relay_unauthorized", expectedReason: "relay_unauthorized" },
  { label: "HTTP 403 relay_revoked on poll", kind: "poll", status: 403, code: "relay_revoked", expectedReason: "relay_revoked" },
  { label: "HTTP 403 relay_revoked on SSE", kind: "sse_http", status: 403, code: "relay_revoked", expectedReason: "relay_revoked" },
  { label: "HTTP 403 relay_revoked on mint", kind: "mint", status: 403, code: "relay_revoked", expectedReason: "relay_revoked" },
  { label: "HTTP 410 relay_revoked on poll", kind: "poll", status: 410, code: "relay_revoked", expectedReason: "relay_revoked" },
  { label: "HTTP 410 relay_revoked on SSE", kind: "sse_http", status: 410, code: "relay_revoked", expectedReason: "relay_revoked" },
  { label: "HTTP 410 relay_revoked on mint", kind: "mint", status: 410, code: "relay_revoked", expectedReason: "relay_revoked" },
]) {
  test(`D1: Scenario A (${scenario.label}) wipes vaults, isolates sibling scopeB, and recovers on fresh login`, testOptions, async (t) => {
    let currentTime = Date.now();
    const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    const cloud = await mockCloud(t);
    const scopeA = { ...scope("d1-company-a"), edition: "0-6" };
    const scopeB = { ...scope("d1-company-b"), edition: "0-6" };
    const tokenA = `plr_d1_a_${randomUUID().slice(0, 8)}`;
    const tokenB = `plr_d1_b_${randomUUID().slice(0, 8)}`;
    const accountA = cloud.addAccount(tokenA, local.info.relayId);
    const accountB = cloud.addAccount(tokenB, local.info.relayId);

    const leaderA = await connectBrowser(t, local, localBootstrap(local));
    const leaderB = await connectBrowser(t, local, localBootstrap(local));
    reportLogin(leaderA, cloud, scopeA);
    reportLogin(leaderB, cloud, scopeB);
    const [mintA, mintB] = await Promise.all([
      leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN),
      leaderB.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN),
    ]);
    replyToMintAt(leaderA, mintA, local, tokenA, scopeA, currentTime + (scenario.kind === "mint" ? 1_000 : 600_000));
    replyToMintAt(leaderB, mintB, local, tokenB, scopeB, currentTime + 600_000);
    await Promise.all([mode(leaderA, "relay_token", true), mode(leaderB, "relay_token", true)]);

    const [credA, credB] = await Promise.all([pairWithLeader(local, leaderA), pairWithLeader(local, leaderB)]);
    const followerA = await connectBrowser(t, local, credA);
    const followerB = await connectBrowser(t, local, credB);
    reportDevice(followerA);
    reportDevice(followerB);
    await Promise.all([
      mode(followerA, "relay_token", false),
      mode(followerB, "relay_token", false),
      until(() => accountA.streams.size === 1 && accountB.streams.size === 1, "both scope streams opened"),
      waitForRegistration(local, cloud, tokenA, followerA.welcome.deviceId),
      waitForRegistration(local, cloud, tokenB, followerB.welcome.deviceId),
    ]);

    const streamB = [...accountB.streams][0];
    const stateA = local.daemon.activeByDeviceId.get(followerA.welcome.deviceId).scopeState;
    const leaseA = { ...taskFor(followerA.welcome.deviceId), leaseExpiresAt: new Date(currentTime + 600_000).toISOString() };
    cloud.enqueue(tokenA, leaseA);
    await followerA.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === leaseA.taskId);

    const vaultsA = scopeVaultNames(cloud.baseUrl, scopeA);
    const vaultsB = scopeVaultNames(cloud.baseUrl, scopeB);
    local.daemon.store.writeVault(vaultsA.legacy, {
      scope: scopeA, baseUrl: cloud.baseUrl, relayToken: tokenA, expiresAt: currentTime + 600_000,
    });
    assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), true);
    assert.equal(fs.existsSync(join(local.privateDir, vaultsA.legacy)), true);
    assert.equal(fs.existsSync(join(local.privateDir, vaultsB.canonical)), true);

    if (scenario.kind === "sse_event") {
      cloud.emit(tokenA, "relay.revoked", { relayId: local.info.relayId, reason: "relay_revoked" });
    } else if (scenario.kind === "poll") {
      accountA.denials.set(RELAY_ROUTES.poll, { status: scenario.status, body: { ok: false, code: scenario.code } });
      cloud.emit(tokenA, "task.available", { targetDeviceId: followerA.welcome.deviceId });
    } else if (scenario.kind === "sse_http") {
      accountA.denials.set(RELAY_ROUTES.stream, { status: scenario.status, body: { ok: false, code: scenario.code } });
      for (const stream of accountA.streams) stream.end();
      await until(() => accountA.streams.size === 0 && !stateA.stream, "scopeA SSE closed before HTTP revocation reconnect");
      currentTime += 5_000;
      local.daemon.tick();
    } else if (scenario.kind === "mint") {
      currentTime += 1_500;
      local.daemon.tick();
      const reMint = await leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN, (message) => message.requestId !== mintA.requestId);
      leaderA.send({
        type: TYPE.AUTH_RELAY_TOKEN_GRANTED,
        requestId: reMint.requestId,
        status: scenario.status,
        body: { ok: false, code: scenario.code },
      });
    }

    await Promise.all([
      followerA.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === leaseA.taskId),
      followerA.waitFor(TYPE.RELAY_REVOKED, (message) => message.reason === scenario.expectedReason),
      leaderA.waitFor(TYPE.RELAY_REVOKED, (message) => message.reason === scenario.expectedReason),
      mode(followerA, "revoked", false),
      mode(leaderA, "revoked", false),
      until(() => accountA.streams.size === 0, "scopeA SSE stopped"),
    ]);
    assert.deepEqual(await followerA.closed, { code: 1000, reason: "relay_revoked" });
    assert.deepEqual(await leaderA.closed, { code: 1000, reason: "relay_revoked" });
    assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), false, "scopeA canonical vault must be deleted");
    assert.equal(fs.existsSync(join(local.privateDir, vaultsA.legacy)), false, "scopeA legacy vault must be deleted");
    assert.equal(local.daemon.store.devices.credentials[credA.deviceId], undefined);
    assert.equal(local.daemon.scopes.size, 1);

    // Sibling account scopeB must remain completely untouched and operational.
    assert.equal(fs.existsSync(join(local.privateDir, vaultsB.canonical)), true);
    assert.equal(local.daemon.store.readVault(vaultsB.canonical).relayToken, tokenB);
    assert.equal(accountB.streams.size, 1);
    assert.equal([...accountB.streams][0], streamB);
    await completeRelayTask(cloud, tokenB, followerB);

    // Fresh login on scopeA must recover cleanly (scope is not permanently bricked).
    const tokenA2 = `plr_d1_recovered_${randomUUID().slice(0, 8)}`;
    const accountA2 = cloud.addAccount(tokenA2, local.info.relayId);
    const freshLeaderA = await connectBrowser(t, local, localBootstrap(local));
    reportLogin(freshLeaderA, cloud, scopeA);
    const mintA2 = await freshLeaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
    replyToMintAt(freshLeaderA, mintA2, local, tokenA2, scopeA, currentTime + 600_000);
    await Promise.all([
      mode(freshLeaderA, "relay_token", true),
      until(() => accountA2.streams.size === 1, "recovered scopeA SSE stream"),
      waitForRegistration(local, cloud, tokenA2, freshLeaderA.welcome.deviceId),
    ]);
    await completeRelayTask(cloud, tokenA2, freshLeaderA);
  });
}

for (const gatewayCase of [
  {
    label: "HTTP 401 _local_user_info on stream",
    route: RELAY_ROUTES.stream,
    denial: { status: 401, body: { ok: false, code: "_local_user_info" } },
  },
  {
    label: "bare HTTP 403 on poll",
    route: RELAY_ROUTES.poll,
    denial: { status: 403, body: { ok: false } },
  },
]) {
  test(`D1: CGW gateway interception (${gatewayCase.label}) falls back to leader_proxy and wipes old token from memory and disk`, testOptions, async (t) => {
    let currentTime = Date.now();
    const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000, fallbackPollIntervalMs: 50 });
    const cloud = await mockCloud(t);
    const company = { ...scope("d1-cgw-company"), edition: "0-6" };
    const token = `plr_d1_cgw_${randomUUID().slice(0, 8)}`;
    const account = cloud.addAccount(token, local.info.relayId);
    const queue = new Map();

    const leader = await connectBrowser(t, local, localBootstrap(local));
    const proxyRequests = proxyResponses(leader, company, queue);
    reportLogin(leader, cloud, company);
    const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
    replyToMintAt(leader, mint, local, token, company, currentTime + 600_000);
    await mode(leader, "relay_token", true);

    const followerCred = await pairWithLeader(local, leader);
    const follower = await connectBrowser(t, local, followerCred);
    reportDevice(follower);
    await Promise.all([
      mode(follower, "relay_token", false),
      until(() => account.streams.size === 1, "CGW test initial SSE stream"),
      waitForRegistration(local, cloud, token, follower.welcome.deviceId),
    ]);

    const followerSession = local.daemon.activeByDeviceId.get(follower.welcome.deviceId);
    const state = followerSession.scopeState;
    const vaults = scopeVaultNames(cloud.baseUrl, company);
    local.daemon.store.writeVault(vaults.legacy, {
      scope: company, baseUrl: cloud.baseUrl, relayToken: token, expiresAt: currentTime + 600_000,
    });
    assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), true);
    assert.equal(fs.existsSync(join(local.privateDir, vaults.legacy)), true);

    account.denials.set(gatewayCase.route, gatewayCase.denial);
    if (gatewayCase.route === RELAY_ROUTES.stream) {
      for (const stream of account.streams) stream.end();
      await until(() => account.streams.size === 0 && !state.stream, "stream closed before CGW 401 reconnect");
      currentTime += 5_000;
      local.daemon.tick();
    } else {
      cloud.emit(token, "task.available", { targetDeviceId: follower.welcome.deviceId });
    }

    await Promise.all([
      mode(follower, "leader_proxy", false),
      mode(leader, "leader_proxy", true),
      until(() => account.streams.size === 0, "SSE paused after CGW fallback"),
    ]);
    assert.equal(state.token, null, "rejected relayToken must be wiped from memory");
    assert.equal(state.tokenScope, null);
    assert.equal(state.expiresAt, 0);
    assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false, "canonical vault must be wiped on CGW fallback");
    assert.equal(fs.existsSync(join(local.privateDir, vaults.legacy)), false, "legacy vault must be wiped on CGW fallback");

    await until(() => !followerSession.polling && followerSession.nextPoll > currentTime &&
      proxyRequests.some(request => request.path === FLOW_TASK_ROUTES.poll && request.body.deviceId === followerSession.deviceId),
    "follower initial proxy poll and backoff");
    const proxyTask = taskFor(follower.welcome.deviceId);
    queue.set(proxyTask.targetDeviceId, proxyTask);
    currentTime = followerSession.nextPoll;
    local.daemon.tick();
    await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === proxyTask.taskId);
    const proxyReportId = randomUUID();
    follower.send({
      type: TYPE.TASK_REPORT,
      requestId: proxyReportId,
      taskId: proxyTask.taskId,
      body: { leaseToken: proxyTask.leaseToken, status: "succeeded", result: { via: "leader_proxy" } },
    });
    assert.equal((await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === proxyReportId)).status, 200);

    await local.daemon.close();
    const requestsBeforeRestart = cloud.requests.length;
    const restarted = await startDaemon(local.directory, { pollIntervalMs: 60_000 });
    assert.equal(restarted.daemon.scopes.size, 0);
    const restoredFollower = await connectBrowser(t, restarted, { ...followerCred, authSeq: follower.welcome.authSeq });
    reportDevice(restoredFollower);
    const restoredStatus = await restoredFollower.waitFor(TYPE.STATUS_UPDATE);
    assert.equal(restoredStatus.mode, "waiting", "daemon restart must never resurrect wiped CGW relayToken");
    assert.equal(account.streams.size, 0);
    assert.equal(cloud.requests.length, requestsBeforeRestart);
  });
}

test("D2: SSE device.revoked isolates online Follower (deviceId/browserId), online Leader, and wakes offline browser with signed DEVICE_REVOKED", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = { ...scope("d2-device-revoked"), edition: "0-6" };
  const token = "plr_d2_device_revoked";
  const account = cloud.addAccount(token, local.info.relayId);

  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company, { browserVendor: "chrome" });
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await Promise.all([
    mode(leader, "relay_token", true),
    until(() => account.streams.size === 1, "D2 initial SSE stream"),
  ]);

  const altLeader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(altLeader, cloud, company, { browserVendor: "adspower" });
  await Promise.all([
    mode(altLeader, "relay_token", false),
    until(() => local.daemon.activeByDeviceId.get(altLeader.welcome.deviceId)?.loggedIn, "altLeader verified"),
  ]);

  const [credByDevice, credByBrowser, healthyCred, offlineCred] = await Promise.all([
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
  ]);
  const followerByBrowserInstanceId = `browser-${randomUUID()}`;
  const followerByDevice = await connectBrowser(t, local, credByDevice);
  const followerByBrowser = await connectBrowser(t, local, credByBrowser, { instanceId: followerByBrowserInstanceId });
  const healthyFollower = await connectBrowser(t, local, healthyCred);
  const offlineBrowser = await connectBrowser(t, local, offlineCred);
  reportDevice(followerByDevice);
  reportDevice(followerByBrowser);
  reportDevice(healthyFollower);
  reportDevice(offlineBrowser);

  await Promise.all([
    mode(followerByDevice, "relay_token", false),
    mode(followerByBrowser, "relay_token", false),
    mode(healthyFollower, "relay_token", false),
    mode(offlineBrowser, "relay_token", false),
    waitForRegistration(local, cloud, token, followerByDevice.welcome.deviceId),
    waitForRegistration(local, cloud, token, followerByBrowser.welcome.deviceId),
    waitForRegistration(local, cloud, token, healthyFollower.welcome.deviceId),
    waitForRegistration(local, cloud, token, offlineBrowser.welcome.deviceId),
  ]);

  // Disconnect offlineBrowser so it becomes an offline paired credential while siblings stay online.
  await offlineBrowser.disconnect();
  await until(() => !local.daemon.activeByDeviceId.has(offlineCred.deviceId), "offlineBrowser departed");

  const initialStream = [...account.streams][0];
  const vaults = scopeVaultNames(cloud.baseUrl, company);

  // 1) Online Follower targeted by deviceId with an active lease.
  const lease1 = taskFor(followerByDevice.welcome.deviceId);
  cloud.enqueue(token, lease1);
  await followerByDevice.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === lease1.taskId);
  const healthyOffset1 = healthyFollower.messages.length;
  const leaderOffset1 = leader.messages.length;

  cloud.emit(token, "device.revoked", { deviceId: followerByDevice.welcome.deviceId, reason: "device_revoked" });
  const [cancel1, revoked1] = await Promise.all([
    followerByDevice.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === lease1.taskId),
    followerByDevice.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.equal(cancel1.taskId, lease1.taskId);
  assert.equal(revoked1.deviceId, followerByDevice.welcome.deviceId);
  assert.deepEqual(await followerByDevice.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(local.daemon.store.devices.credentials[followerByDevice.welcome.deviceId], undefined);
  assert.equal(local.daemon.store.readVault("relay-devices.vault").credentials[followerByDevice.welcome.deviceId], undefined);
  await Promise.all([
    until(
      () => healthyFollower.messages.slice(healthyOffset1).some((m) => m.type === TYPE.STATUS_UPDATE && m.browserCount === 4),
      "healthyFollower browserCount updated to 4",
    ),
    until(
      () => leader.messages.slice(leaderOffset1).some((m) => m.type === TYPE.STATUS_UPDATE && m.browserCount === 4),
      "leader browserCount updated to 4",
    ),
  ]);
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.report(lease1.taskId)), false, "must NOT send second cloud report for cancelled lease");
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token);
  assert.equal([...account.streams][0], initialStream);

  // 2) Online Follower targeted by browserId (instanceId, no deviceId field) with an active lease.
  const lease2 = taskFor(followerByBrowser.welcome.deviceId);
  cloud.enqueue(token, lease2);
  await followerByBrowser.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === lease2.taskId);
  const healthyOffset2 = healthyFollower.messages.length;

  cloud.emit(token, "device.revoked", { browserId: followerByBrowserInstanceId, reason: "device_revoked" });
  const [cancel2, revoked2] = await Promise.all([
    followerByBrowser.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === lease2.taskId),
    followerByBrowser.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.equal(cancel2.taskId, lease2.taskId);
  assert.equal(revoked2.deviceId, followerByBrowser.welcome.deviceId);
  assert.equal(revoked2.browserId, followerByBrowserInstanceId);
  assert.deepEqual(await followerByBrowser.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(local.daemon.store.devices.credentials[followerByBrowser.welcome.deviceId], undefined);
  await until(
    () => healthyFollower.messages.slice(healthyOffset2).some((m) => m.type === TYPE.STATUS_UPDATE && m.browserCount === 3),
    "healthyFollower browserCount updated to 3",
  );
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.report(lease2.taskId)), false, "must NOT send second cloud report for browserId-cancelled lease");
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token);
  assert.equal([...account.streams][0], initialStream);
  await completeRelayTask(cloud, token, healthyFollower);

  // 3) Online Leader targeted by device.revoked: only Leader closes; altLeader & healthyFollower stay intact.
  const altOffset = altLeader.messages.length;
  const healthyOffset3 = healthyFollower.messages.length;
  cloud.emit(token, "device.revoked", { deviceId: leader.welcome.deviceId });
  const leaderRevoked = await leader.waitFor(TYPE.DEVICE_REVOKED);
  assert.equal(leaderRevoked.deviceId, leader.welcome.deviceId);
  assert.deepEqual(await leader.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(local.daemon.store.devices.credentials[leader.welcome.deviceId], undefined);
  await Promise.all([
    until(
      () => altLeader.messages.slice(altOffset).some((m) => m.type === TYPE.STATUS_UPDATE && m.isAuthLeader === true && m.browserCount === 2),
      "altLeader promoted to Auth Leader with browserCount 2",
    ),
    until(
      () => healthyFollower.messages.slice(healthyOffset3).some((m) => m.type === TYPE.STATUS_UPDATE && m.browserCount === 2),
      "healthyFollower updated to browserCount 2",
    ),
  ]);
  assert.equal(altLeader.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  assert.equal(healthyFollower.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token);
  assert.equal([...account.streams][0], initialStream);
  await completeRelayTask(cloud, token, healthyFollower);

  // 4) Offline browser wakeup: queued in pendingDeviceRevocations, bootstrap refuses ID reuse, signed DEVICE_REVOKED on reconnect, purged immediately, second reconnect fails.
  const offlineId = offlineCred.deviceId;
  cloud.emit(token, "device.revoked", { deviceId: offlineId, browserId: offlineId, reason: "device_revoked" });
  const pendingEntry = await until(
    () => local.daemon.store.devices.pendingDeviceRevocations[offlineId],
    "offline browser moved into pendingDeviceRevocations",
  );
  assert.equal(local.daemon.store.devices.credentials[offlineId], undefined);
  assert.equal(pendingEntry.browserToken, offlineCred.browserToken);
  assert.equal(pendingEntry.extensionId, EXTENSION_ID);

  assert.throws(
    () => local.daemon.bootstrap({ extensionId: EXTENSION_ID, deviceId: offlineId }),
    (err) => err?.code === "device_revoked" && err?.status === 410,
    "direct bootstrap must reject pending-revoked deviceId with 410 device_revoked",
  );
  const httpReBoot = await signedControlCall(local, "bootstrap", { extensionId: EXTENSION_ID, deviceId: offlineId });
  assert.equal(httpReBoot.status, 410);
  assert.deepEqual(httpReBoot.json, { ok: false, code: "device_revoked" });

  const freshBoot = local.daemon.bootstrap({ extensionId: EXTENSION_ID });
  assert.equal(freshBoot.ok, true);
  assert.notEqual(freshBoot.deviceId, offlineId, "bootstrap without old deviceId must succeed with a new deviceId");

  const waking = await openBrowser(t, local.wsUrl);
  const handshake = await authenticate(waking, { ...offlineCred, authSeq: offlineBrowser.welcome.authSeq });
  const wakeupRevoked = await waking.waitFor(TYPE.DEVICE_REVOKED);
  const expectedServerHmac = await hmacSha256Hex(
    offlineCred.browserToken,
    buildDeviceRevokedHmacPayload(handshake.serverNonce, handshake.clientNonce, local.info.relayId, offlineId),
  );
  assert.equal(wakeupRevoked.deviceId, offlineId);
  assert.equal(wakeupRevoked.relayId, local.info.relayId);
  assert.equal(wakeupRevoked.serverHmac, expectedServerHmac);
  assert.deepEqual(await waking.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(waking.messages.some((m) => m.type === TYPE.WELCOME), false);
  assert.equal(local.daemon.store.devices.pendingDeviceRevocations[offlineId], undefined);
  assert.equal(local.daemon.store.readVault("relay-devices.vault").pendingDeviceRevocations[offlineId], undefined);

  const secondReconnect = await openBrowser(t, local.wsUrl);
  await authenticate(secondReconnect, { ...offlineCred, authSeq: offlineBrowser.welcome.authSeq });
  assert.deepEqual(await secondReconnect.closed, { code: 1008, reason: "auth_failed" });
  assert.equal(secondReconnect.messages.some((m) => m.type === TYPE.WELCOME), false);
  assert.equal(secondReconnect.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);

  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token);
  assert.equal([...account.streams][0], initialStream);
  await completeRelayTask(cloud, token, healthyFollower);
});

test("D3: HTTP 410 device_revoked in relay_token mode revokes only the targeted device across poll, report, and flow fetch with zero retry loop", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 80, fallbackPollIntervalMs: 80 });
  const cloud = await mockCloud(t);
  const company = { ...scope("d3-relay-token"), edition: "0-6" };
  const token = "plr_d3_relay_token";
  const account = cloud.addAccount(token, local.info.relayId);

  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await Promise.all([
    mode(leader, "relay_token", true),
    until(() => account.streams.size === 1, "D3 relay_token SSE stream"),
  ]);

  const [pollCred, reportCred, flowCred, healthyCred] = await Promise.all([
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
  ]);
  const pollTarget = await connectBrowser(t, local, pollCred);
  const reportTarget = await connectBrowser(t, local, reportCred);
  const flowTarget = await connectBrowser(t, local, flowCred);
  const healthySibling = await connectBrowser(t, local, healthyCred);
  for (const browser of [pollTarget, reportTarget, flowTarget, healthySibling]) reportDevice(browser);
  await Promise.all([
    mode(pollTarget, "relay_token", false),
    mode(reportTarget, "relay_token", false),
    mode(flowTarget, "relay_token", false),
    mode(healthySibling, "relay_token", false),
    waitForRegistration(local, cloud, token, pollTarget.welcome.deviceId),
    waitForRegistration(local, cloud, token, reportTarget.welcome.deviceId),
    waitForRegistration(local, cloud, token, flowTarget.welcome.deviceId),
    waitForRegistration(local, cloud, token, healthySibling.welcome.deviceId),
  ]);

  const initialStream = [...account.streams][0];
  const vaults = scopeVaultNames(cloud.baseUrl, company);

  // 1) Poll returns 410 device_revoked.
  const pollLease = taskFor(pollTarget.welcome.deviceId);
  cloud.enqueue(token, pollLease);
  await pollTarget.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === pollLease.taskId);
  account.revokedDevices.add(pollTarget.welcome.deviceId);
  cloud.emit(token, "task.available", { targetDeviceId: pollTarget.welcome.deviceId });
  await Promise.all([
    pollTarget.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === pollLease.taskId),
    pollTarget.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.deepEqual(await pollTarget.closed, { code: 1000, reason: "device_revoked" });
  const pollTargetCount = cloud.requests.filter((entry) => entry.body?.deviceId === pollTarget.welcome.deviceId).length;

  // 2) Report returns 410 device_revoked.
  const reportLease = taskFor(reportTarget.welcome.deviceId);
  cloud.enqueue(token, reportLease);
  await reportTarget.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === reportLease.taskId);
  account.revokedDevices.add(reportTarget.welcome.deviceId);
  const reportReqId = randomUUID();
  reportTarget.send({
    type: TYPE.TASK_REPORT,
    requestId: reportReqId,
    taskId: reportLease.taskId,
    body: { leaseToken: reportLease.leaseToken, status: "succeeded", result: { ok: 1 } },
  });
  const [reportReply] = await Promise.all([
    reportTarget.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === reportReqId),
    reportTarget.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === reportLease.taskId),
    reportTarget.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.equal(reportReply.status, 410);
  assert.equal(reportReply.body.code, "device_revoked");
  assert.deepEqual(await reportTarget.closed, { code: 1000, reason: "device_revoked" });
  const reportTargetCount = cloud.requests.filter((entry) => entry.body?.deviceId === reportTarget.welcome.deviceId).length;

  // 3) Flow fetch returns 410 device_revoked.
  account.revokedDevices.add(flowTarget.welcome.deviceId);
  const flowReqId = randomUUID();
  flowTarget.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: flowReqId, body: { flowId: "web-page-collector" } });
  const [flowReply] = await Promise.all([
    flowTarget.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === flowReqId),
    flowTarget.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.equal(flowReply.status, 410);
  assert.equal(flowReply.body.code, "device_revoked");
  assert.deepEqual(await flowTarget.closed, { code: 1000, reason: "device_revoked" });
  const flowTargetCount = cloud.requests.filter((entry) => entry.body?.deviceId === flowTarget.welcome.deviceId).length;

  // Confirm zero retry loops across multiple poll intervals for all 3 revoked devices.
  await delay(250);
  assert.equal(cloud.requests.filter((entry) => entry.body?.deviceId === pollTarget.welcome.deviceId).length, pollTargetCount);
  assert.equal(cloud.requests.filter((entry) => entry.body?.deviceId === reportTarget.welcome.deviceId).length, reportTargetCount);
  assert.equal(cloud.requests.filter((entry) => entry.body?.deviceId === flowTarget.welcome.deviceId).length, flowTargetCount);

  // Healthy sibling and Leader remain in relay_token with untouched vault and SSE stream.
  assert.equal(healthySibling.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  assert.equal(leader.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token);
  assert.equal([...account.streams][0], initialStream);
  await completeRelayTask(cloud, token, healthySibling);
});

test("D3: HTTP 410 device_revoked in leader_proxy mode revokes only the targeted Follower while Leader stays logged in", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 80 });
  const cloud = await mockCloud(t);
  const company = { ...scope("d3-leader-proxy"), edition: "0-6" };
  const queue = new Map();
  const pollRevokedIds = new Set();
  const reportRevokedIds = new Set();
  const proxiedRequests = [];

  const leader = await connectBrowser(t, local, localBootstrap(local));
  leader.ws.on("message", (raw) => {
    const message = JSON.parse(raw);
    if (message.type !== TYPE.UPSTREAM_FETCH || message.path === IDENTITY_PATH) return;
    proxiedRequests.push(message);
    const devId = message.body?.deviceId;
    if (message.path === FLOW_TASK_ROUTES.poll && pollRevokedIds.has(devId)) {
      leader.send({
        type: TYPE.UPSTREAM_RESPONSE,
        requestId: message.requestId,
        status: 410,
        verifiedScope: null,
        body: { ok: false, code: "device_revoked" },
      });
      return;
    }
    if (message.path.includes("/report") && reportRevokedIds.has(devId)) {
      leader.send({
        type: TYPE.UPSTREAM_RESPONSE,
        requestId: message.requestId,
        status: 410,
        verifiedScope: company,
        body: { ok: false, code: "device_revoked" },
      });
      return;
    }
    const task = message.path === FLOW_TASK_ROUTES.poll ? queue.get(devId) : undefined;
    if (task) queue.delete(devId);
    leader.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: message.requestId,
      status: 200,
      verifiedScope: company,
      body: message.path === FLOW_TASK_ROUTES.poll ? { ok: true, task: task ?? null } : { ok: true },
    });
  });

  reportLogin(leader, cloud, company);
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
  await mode(leader, "leader_proxy", true);

  const [pollCred, reportCred, healthyCred] = await Promise.all([
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
    pairWithLeader(local, leader),
  ]);
  const pollFollower = await connectBrowser(t, local, pollCred);
  const reportFollower = await connectBrowser(t, local, reportCred);
  const healthyFollower = await connectBrowser(t, local, healthyCred);
  for (const browser of [pollFollower, reportFollower, healthyFollower]) reportDevice(browser);
  await Promise.all([
    mode(pollFollower, "leader_proxy", false),
    mode(reportFollower, "leader_proxy", false),
    mode(healthyFollower, "leader_proxy", false),
  ]);

  const state = local.daemon.activeByDeviceId.get(leader.welcome.deviceId).scopeState;
  const vaults = scopeVaultNames(cloud.baseUrl, company);
  local.daemon.store.writeVault(vaults.canonical, { scope: company, baseUrl: cloud.baseUrl, relayToken: null, expiresAt: 0 });

  // 1) Proxied poll returns 410 device_revoked.
  const pollLease = taskFor(pollFollower.welcome.deviceId);
  queue.set(pollLease.targetDeviceId, pollLease);
  await pollFollower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === pollLease.taskId);
  pollRevokedIds.add(pollFollower.welcome.deviceId);
  await Promise.all([
    pollFollower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === pollLease.taskId),
    pollFollower.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.deepEqual(await pollFollower.closed, { code: 1000, reason: "device_revoked" });
  const pollFollowerCount = proxiedRequests.filter((r) => r.body?.deviceId === pollFollower.welcome.deviceId).length;

  // 2) Proxied report returns 410 device_revoked.
  const reportLease = taskFor(reportFollower.welcome.deviceId);
  queue.set(reportLease.targetDeviceId, reportLease);
  await reportFollower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === reportLease.taskId);
  reportRevokedIds.add(reportFollower.welcome.deviceId);
  const reportId = randomUUID();
  reportFollower.send({
    type: TYPE.TASK_REPORT,
    requestId: reportId,
    taskId: reportLease.taskId,
    body: { leaseToken: reportLease.leaseToken, status: "succeeded", result: { ok: 1 } },
  });
  const [reportReply] = await Promise.all([
    reportFollower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === reportId),
    reportFollower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === reportLease.taskId),
    reportFollower.waitFor(TYPE.DEVICE_REVOKED),
  ]);
  assert.equal(reportReply.status, 410);
  assert.equal(reportReply.body.code, "device_revoked");
  assert.deepEqual(await reportFollower.closed, { code: 1000, reason: "device_revoked" });
  const reportFollowerCount = proxiedRequests.filter((r) => r.body?.deviceId === reportFollower.welcome.deviceId).length;

  // Zero retry loop for both revoked Followers across multiple fallbackPollIntervalMs ticks.
  await delay(250);
  assert.equal(proxiedRequests.filter((r) => r.body?.deviceId === pollFollower.welcome.deviceId).length, pollFollowerCount);
  assert.equal(proxiedRequests.filter((r) => r.body?.deviceId === reportFollower.welcome.deviceId).length, reportFollowerCount);

  // Healthy Leader stays loggedIn and isAuthLeader; vault untouched; healthy sibling continues working.
  const leaderSession = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
  assert.equal(leaderSession.loggedIn, true);
  assert.equal(state.leader, leaderSession);
  const latestLeaderStatus = [...leader.messages].reverse().find((m) => m.type === TYPE.STATUS_UPDATE);
  assert.equal(latestLeaderStatus.isAuthLeader, true);
  assert.equal(latestLeaderStatus.mode, "leader_proxy");
  assert.equal(latestLeaderStatus.browserCount, 2);
  assert.equal(leader.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), true);

  const healthyTask = taskFor(healthyFollower.welcome.deviceId);
  queue.set(healthyTask.targetDeviceId, healthyTask);
  await healthyFollower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === healthyTask.taskId);
  const healthyReportId = randomUUID();
  healthyFollower.send({
    type: TYPE.TASK_REPORT,
    requestId: healthyReportId,
    taskId: healthyTask.taskId,
    body: { leaseToken: healthyTask.leaseToken, status: "succeeded", result: { ok: true } },
  });
  assert.equal((await healthyFollower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === healthyReportId)).status, 200);
});

test("D4: UNREGISTER_DEVICE, /v1/control/unregister-device, idle SSE pause, last-device vault wipe, and host no-spawn", testOptions, async (t) => {
  const local = await fixture(t, {
    allowedExtensionIds: [EXTENSION_ID, OTHER_EXTENSION_ID],
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  });
  const cloud = await mockCloud(t);
  const company = { ...scope("d4-unregister-company"), edition: "0-6" };
  const token1 = "plr_d4_token_1";
  const account1 = cloud.addAccount(token1, local.info.relayId);

  const leaderCred = localBootstrap(local);
  const leader = await connectBrowser(t, local, leaderCred);
  reportLogin(leader, cloud, company);
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token1, company);
  await Promise.all([
    mode(leader, "relay_token", true),
    until(() => account1.streams.size === 1, "D4 initial SSE stream"),
  ]);

  const followerCred = await pairWithLeader(local, leader);
  const follower = await connectBrowser(t, local, followerCred);
  reportDevice(follower);
  await Promise.all([
    mode(follower, "relay_token", false),
    waitForRegistration(local, cloud, token1, follower.welcome.deviceId),
  ]);

  const initialStream = [...account1.streams][0];
  const vaults = scopeVaultNames(cloud.baseUrl, company);

  // 1) Cross-device guard: Follower cannot unregister Leader.
  const crossId = randomUUID();
  follower.send({ type: TYPE.UNREGISTER_DEVICE, requestId: crossId, deviceId: leader.welcome.deviceId });
  const crossReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === crossId);
  assert.equal(crossReply.status, 403);
  assert.equal(crossReply.body.code, "forbidden_device_target");
  await ping(leader);
  assert.ok(local.daemon.store.devices.credentials[leader.welcome.deviceId]);

  // 2) Self unregister with healthy sibling present: active lease cancelled, ACK received, vault preserved, SSE stays open.
  const lease = taskFor(follower.welcome.deviceId);
  cloud.enqueue(token1, lease);
  await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === lease.taskId);
  const leaderOffset = leader.messages.length;
  const selfUnregId = randomUUID();
  follower.send({ type: TYPE.UNREGISTER_DEVICE, requestId: selfUnregId, clearVaultIfLast: true });
  const [, ack] = await Promise.all([
    follower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === lease.taskId),
    follower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === selfUnregId),
  ]);
  assert.equal(ack.status, 200);
  assert.deepEqual(ack.body, { ok: true, unregistered: true, vaultCleared: false, remainingSiblings: 1 });
  assert.deepEqual(await follower.closed, { code: 1000, reason: "device_unregistered" });
  assert.equal(local.daemon.store.devices.credentials[followerCred.deviceId], undefined);
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token1);
  assert.equal([...account1.streams][0], initialStream);
  await until(
    () => leader.messages.slice(leaderOffset).some((m) => m.type === TYPE.STATUS_UPDATE && m.browserCount === 1),
    "Leader received updated browserCount 1",
  );

  // 3) members.size === 0 idle SSE pause while an offline paired sibling credential still exists -> vault preserved.
  const offlineSiblingCred = await pairWithLeader(local, leader);
  await leader.disconnect();
  await until(() => account1.streams.size === 0, "idle SSE paused when members.size === 0");
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token1, "vault must remain preserved while offline sibling exists");

  const leaderRe = await connectBrowser(t, local, { ...leaderCred, authSeq: leader.welcome.authSeq });
  reportLogin(leaderRe, cloud, company);
  await Promise.all([
    mode(leaderRe, "relay_token", true),
    until(() => account1.streams.size === 1, "SSE resumed when Leader reconnected"),
  ]);

  // 4) /v1/control/unregister-device rejects wrong extensionId (403).
  const wrongOwnerRes = await signedControlCall(local, "unregister-device", {
    extensionId: OTHER_EXTENSION_ID,
    deviceId: offlineSiblingCred.deviceId,
  });
  assert.equal(wrongOwnerRes.status, 403);
  assert.equal(wrongOwnerRes.json.code, "forbidden_extension");
  const unlistedExtRes = await signedControlCall(local, "unregister-device", {
    extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    deviceId: offlineSiblingCred.deviceId,
  });
  assert.equal(unlistedExtRes.status, 403);
  assert.equal(unlistedExtRes.json.code, "invalid_extension");
  assert.ok(local.daemon.store.devices.credentials[offlineSiblingCred.deviceId]);

  const removeOffline = await requestRelayControl("unregister-device", {
    extensionId: EXTENSION_ID,
    deviceId: offlineSiblingCred.deviceId,
    proof: await hmacSha256Hex(offlineSiblingCred.browserToken, `unregister:${offlineSiblingCred.deviceId}`),
    clearVaultIfLast: true,
  }, { privateDir: local.privateDir });
  assert.equal(removeOffline.ok, true);
  assert.equal(removeOffline.unregistered, true);
  assert.equal(removeOffline.vaultCleared, false);
  assert.equal(removeOffline.remainingSiblings, 1);

  // 5) Last device unregister via WS UNREGISTER_DEVICE clears canonical + legacy vaults and removes scope.
  local.daemon.store.writeVault(vaults.legacy, {
    scope: company, baseUrl: cloud.baseUrl, relayToken: token1, expiresAt: Date.now() + 60_000,
  });
  const lastWsId = randomUUID();
  leaderRe.send({ type: TYPE.UNREGISTER_DEVICE, requestId: lastWsId, clearVaultIfLast: true });
  const lastWsAck = await leaderRe.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === lastWsId);
  assert.equal(lastWsAck.status, 200);
  assert.deepEqual(lastWsAck.body, { ok: true, unregistered: true, vaultCleared: true, remainingSiblings: 0 });
  assert.deepEqual(await leaderRe.closed, { code: 1000, reason: "device_unregistered" });
  await until(() => account1.streams.size === 0, "SSE stopped on last WS unregister");
  assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false);
  assert.equal(fs.existsSync(join(local.privateDir, vaults.legacy)), false);
  assert.equal(local.daemon.scopes.size, 0);

  await local.daemon.close();
  const requestsBeforeRestart1 = cloud.requests.length;
  const restarted1 = await startDaemon(local.directory, {
    allowedExtensionIds: [EXTENSION_ID, OTHER_EXTENSION_ID],
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  });
  assert.equal(restarted1.daemon.scopes.size, 0);
  assert.equal(account1.streams.size, 0);
  assert.equal(cloud.requests.length, requestsBeforeRestart1);

  // 6) Last device unregister via HTTP Control /v1/control/unregister-device clears canonical + legacy vaults and prevents resurrection.
  const token2 = "plr_d4_token_2";
  const account2 = cloud.addAccount(token2, restarted1.info.relayId);
  const soloCred = localBootstrap(restarted1);
  const soloLeader = await connectBrowser(t, restarted1, soloCred);
  reportLogin(soloLeader, cloud, company);
  replyToMint(soloLeader, await soloLeader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), restarted1, token2, company);
  await Promise.all([
    mode(soloLeader, "relay_token", true),
    until(() => account2.streams.size === 1, "D4 second SSE stream"),
  ]);
  restarted1.daemon.store.writeVault(vaults.legacy, {
    scope: company, baseUrl: cloud.baseUrl, relayToken: token2, expiresAt: Date.now() + 60_000,
  });

  const ctrlRes = await requestRelayControl("unregister-device", {
    extensionId: EXTENSION_ID,
    deviceId: soloLeader.welcome.deviceId,
    proof: await hmacSha256Hex(soloCred.browserToken, `unregister:${soloLeader.welcome.deviceId}`),
    clearVaultIfLast: true,
  }, { privateDir: local.privateDir });
  assert.deepEqual(ctrlRes, {
    ok: true,
    unregistered: true,
    deviceId: soloLeader.welcome.deviceId,
    vaultCleared: true,
    remainingSiblings: 0,
  });
  const soloRevoked = await soloLeader.waitFor(TYPE.DEVICE_REVOKED);
  assert.equal(soloRevoked.reason, "device_unregistered");
  assert.deepEqual(await soloLeader.closed, { code: 1000, reason: "device_unregistered" });
  await until(() => account2.streams.size === 0, "SSE stopped on last control unregister");
  assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false);
  assert.equal(fs.existsSync(join(local.privateDir, vaults.legacy)), false);
  assert.equal(restarted1.daemon.scopes.size, 0);

  await restarted1.daemon.close();
  const requestsBeforeRestart2 = cloud.requests.length;
  const restarted2 = await startDaemon(local.directory, { pollIntervalMs: 60_000 });
  assert.equal(restarted2.daemon.scopes.size, 0);
  assert.equal(account2.streams.size, 0);
  const rejectedSolo = await openBrowser(t, restarted2.wsUrl);
  await authenticate(rejectedSolo, { ...soloCred, authSeq: soloLeader.welcome.authSeq });
  assert.deepEqual(await rejectedSolo.closed, { code: 1008, reason: "auth_failed" });
  assert.equal(cloud.requests.length, requestsBeforeRestart2);

  // 7) pagelens-host unregisterRelay & revokeLocalRelay do NOT spawn a daemon when no daemon is running.
  const emptyDir = await tempPrivateDir(t);
  let spawnCalls = 0;
  const spawnImpl = () => {
    spawnCalls += 1;
    throw new Error("must not spawn relay daemon");
  };
  const offlineDeviceId = `pl-${randomUUID()}`;
  const hostUnregMissing = await unregisterRelay(
    { deviceId: offlineDeviceId },
    { privateDir: emptyDir.privateDir, callerExtensionId: EXTENSION_ID, spawnImpl },
  );
  assert.equal(hostUnregMissing.ok, false);
  assert.equal(hostUnregMissing.code, "device_auth_required");
  assert.equal(hostUnregMissing.daemonRunning, false);
  assert.equal(hostUnregMissing.unregistered, false);
  assert.equal(hostUnregMissing.pendingQueued, false);
  assert.equal(spawnCalls, 0);

  const hostUnreg = await unregisterRelay(
    {
      deviceId: offlineDeviceId,
      proof: await hmacSha256Hex("offline-browser-token", `unregister:${offlineDeviceId}`),
    },
    { privateDir: emptyDir.privateDir, callerExtensionId: EXTENSION_ID, spawnImpl },
  );
  assert.equal(hostUnreg.ok, true);
  assert.equal(hostUnreg.daemonRunning, false);
  assert.equal(hostUnreg.unregistered, false);
  assert.equal(hostUnreg.pendingQueued, true);
  assert.equal(spawnCalls, 0);

  const hostRevokeMissing = await revokeLocalRelay(
    { reason: "logout" },
    { privateDir: emptyDir.privateDir, callerExtensionId: EXTENSION_ID, spawnImpl },
  );
  assert.equal(hostRevokeMissing.ok, false);
  assert.equal(hostRevokeMissing.code, "device_auth_required");
  assert.equal(hostRevokeMissing.revoked, false);

  const hostRevoke = await revokeLocalRelay(
    { deviceId: offlineDeviceId, proof: await hmacSha256Hex("offline-browser-token", `revoke_local:${offlineDeviceId}`) },
    { privateDir: emptyDir.privateDir, callerExtensionId: EXTENSION_ID, spawnImpl },
  );
  assert.equal(hostRevoke.ok, true);
  assert.equal(hostRevoke.daemonRunning, false);
  assert.equal(hostRevoke.revoked, false);
  assert.equal(spawnCalls, 0);
});

test("R3: native host preserves an aged live PID lock and reaps a fresh dead PID lock", testOptions, async (t) => {
  const { privateDir } = await tempPrivateDir(t);
  const lockFile = join(privateDir, "relay-pending-unregisters.lock");
  const queueFile = join(privateDir, "relay-pending-unregisters.json");
  const seed = { deviceId: `pl-${randomUUID()}`, proof: randomBytes(32).toString("hex") };
  const opts = { privateDir, callerExtensionId: EXTENSION_ID };
  const old = new Date(Date.now() - 11_000);
  const liveOwner = JSON.stringify({ pid: process.pid, createdAt: old.getTime() });
  fs.writeFileSync(lockFile, liveOwner, { mode: 0o600 });
  fs.utimesSync(lockFile, old, old);

  const blocked = await unregisterRelay(seed, opts);
  assert.equal(blocked.pendingQueued, false);
  assert.equal(fs.readFileSync(lockFile, "utf8"), liveOwner);
  assert.equal(fs.existsSync(queueFile), false);

  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
  fs.writeFileSync(lockFile, `${child.pid}\n`);

  const queued = await unregisterRelay(seed, opts);
  assert.equal(queued.pendingQueued, true);
  assert.equal(fs.existsSync(lockFile), false);
  const [entry] = JSON.parse(fs.readFileSync(queueFile, "utf8"));
  assert.equal(entry.deviceId, seed.deviceId);
  assert.equal(entry.proof, seed.proof);
});

test("D5: proxyRequest passes through 401/403/410 without logging out Leader on business 403 and supports catalog in both modes", testOptions, async (t) => {
  // Part A: operation "catalog" in relay_token mode.
  const cloud = await mockCloud(t);
  const directLocal = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const directScope = scope("d5-catalog-direct");
  const directToken = "plr_d5_catalog_direct";
  cloud.addAccount(directToken, directLocal.info.relayId);
  const directLeader = await connectBrowser(t, directLocal, localBootstrap(directLocal));
  reportLogin(directLeader, cloud, directScope);
  replyToMint(directLeader, await directLeader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), directLocal, directToken, directScope);
  await mode(directLeader, "relay_token", true);
  const directFollower = await connectBrowser(t, directLocal, await pairWithLeader(directLocal, directLeader));
  await mode(directFollower, "relay_token", false);

  const directCatalogPath = "/api/pagelens/relays/flows/catalog";
  cloud.responses.set(directCatalogPath, { ok: true, items: [{ id: "flow-direct" }] });
  const directCatId = randomUUID();
  directFollower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: directCatId, body: { limit: 5 } });
  const directCatReply = await directFollower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === directCatId);
  assert.equal(directCatReply.status, 200);
  assert.deepEqual(directCatReply.body, { ok: true, items: [{ id: "flow-direct" }] });
  const directCatReq = cloud.requests.find((entry) => entry.path === directCatalogPath && entry.token === directToken);
  assert.equal(directCatReq.body.deviceId, directFollower.welcome.deviceId);
  assert.equal(directCatReq.body.limit, 5);

  // Part B: leader_proxy mode pass-through & catalog & Leader demotion/retry.
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const company = scope("d5-proxy-company");
  const altLeader = await connectBrowser(t, local, localBootstrap(local));
  const leader = await connectBrowser(t, local, localBootstrap(local));
  for (const l of [leader, altLeader]) {
    l.ws.on("message", (raw) => {
      const message = JSON.parse(raw);
      if (message.type === TYPE.UPSTREAM_FETCH && message.path === FLOW_TASK_ROUTES.poll) {
        l.send({
          type: TYPE.UPSTREAM_RESPONSE,
          requestId: message.requestId,
          status: 200,
          verifiedScope: company,
          body: { ok: true, task: null },
        });
      }
    });
  }
  reportLogin(altLeader, cloud, company, { browserVendor: "adspower" });
  await altLeader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  reportLogin(leader, cloud, company, { browserVendor: "chrome" });
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
  await Promise.all([mode(leader, "leader_proxy", true), mode(altLeader, "leader_proxy", false)]);

  const follower1 = await connectBrowser(t, local, await pairWithLeader(local, leader));
  const follower2 = await connectBrowser(t, local, await pairWithLeader(local, leader));
  await Promise.all([mode(follower1, "leader_proxy", false), mode(follower2, "leader_proxy", false)]);

  const state = local.daemon.activeByDeviceId.get(leader.welcome.deviceId).scopeState;
  const leaderSession = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
  const altSession = local.daemon.activeByDeviceId.get(altLeader.welcome.deviceId);
  const seenLeaderFetches = new Set();
  const seenAltFetches = new Set();

  async function proxyExchange(follower, operation, targetLeader, seenSet, response) {
    const requestId = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation, requestId, body: { op: operation } });
    const fetch = await targetLeader.waitFor(
      TYPE.UPSTREAM_FETCH,
      (message) => message.path === `/api/pagelens/flows/${operation}` && !seenSet.has(message.requestId),
    );
    seenSet.add(fetch.requestId);
    targetLeader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: fetch.requestId, ...response });
    return follower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === requestId);
  }

  // 1) operation: "catalog" succeeds in leader_proxy mode.
  const proxyCatReply = await proxyExchange(follower1, "catalog", leader, seenLeaderFetches, {
    status: 200,
    verifiedScope: company,
    body: { ok: true, items: [{ id: "flow-proxy" }] },
  });
  assert.equal(proxyCatReply.status, 200);
  assert.deepEqual(proxyCatReply.body, { ok: true, items: [{ id: "flow-proxy" }] });
  assert.deepEqual(proxyCatReply.verifiedScope, company);

  // 2) Business 403 with verifiedScope: null passes through; Leader stays logged in & Auth Leader.
  const forbiddenReply = await proxyExchange(follower1, "resolve", leader, seenLeaderFetches, {
    status: 403,
    verifiedScope: null,
    body: { ok: false, code: "flow_forbidden" },
  });
  assert.equal(forbiddenReply.status, 403);
  assert.deepEqual(forbiddenReply.body, { ok: false, code: "flow_forbidden" });
  assert.equal(leaderSession.loggedIn, true);
  assert.equal(state.leader, leaderSession);

  // 3) Business 403 with verifiedScope: company passes through; Leader stays logged in & Auth Leader.
  const quotaReply = await proxyExchange(follower1, "payload", leader, seenLeaderFetches, {
    status: 403,
    verifiedScope: company,
    body: { ok: false, code: "quota_exceeded" },
  });
  assert.equal(quotaReply.status, 403);
  assert.deepEqual(quotaReply.body, { ok: false, code: "quota_exceeded" });
  assert.equal(leaderSession.loggedIn, true);
  assert.equal(state.leader, leaderSession);

  // 4) Contrast: status 200 with verifiedScope: null STILL returns 403 proxy_scope_mismatch.
  const mismatchReply = await proxyExchange(follower1, "keys", leader, seenLeaderFetches, {
    status: 200,
    verifiedScope: null,
    body: { ok: true, keys: ["unverified"] },
  });
  assert.equal(mismatchReply.status, 403);
  assert.deepEqual(mismatchReply.body, { ok: false, code: "proxy_scope_mismatch" });
  assert.equal(leaderSession.loggedIn, true);
  assert.equal(state.leader, leaderSession);

  // 5) 410 device_revoked with verifiedScope: null passes through; Leader stays logged in, Follower revoked.
  const revokedReply = await proxyExchange(follower2, "keys", leader, seenLeaderFetches, {
    status: 410,
    verifiedScope: null,
    body: { ok: false, code: "device_revoked" },
  });
  assert.equal(revokedReply.status, 410);
  assert.deepEqual(revokedReply.body, { ok: false, code: "device_revoked" });
  await follower2.waitFor(TYPE.DEVICE_REVOKED);
  assert.deepEqual(await follower2.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(leaderSession.loggedIn, true);
  assert.equal(state.leader, leaderSession);

  // 6a) 401 auth_required with verifiedScope: null demotes Leader and retries on alternate Leader.
  const retryReqId = randomUUID();
  follower1.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: retryReqId });
  const primary401Fetch = await leader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (message) => message.path === "/api/pagelens/flows/keys" && !seenLeaderFetches.has(message.requestId),
  );
  seenLeaderFetches.add(primary401Fetch.requestId);
  leader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: primary401Fetch.requestId,
    status: 401,
    verifiedScope: null,
    body: { ok: false, code: "auth_required" },
  });
  const altRetryFetch = await altLeader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (message) => message.path === "/api/pagelens/flows/keys" && !seenAltFetches.has(message.requestId),
  );
  seenAltFetches.add(altRetryFetch.requestId);
  assert.equal(leaderSession.loggedIn, false);
  assert.equal(state.leader, altSession);
  altLeader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: altRetryFetch.requestId,
    status: 200,
    verifiedScope: company,
    body: { ok: true, keys: ["retried-on-alt"] },
  });
  const retriedReply = await follower1.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === retryReqId);
  assert.equal(retriedReply.status, 200);
  assert.deepEqual(retriedReply.body, { ok: true, keys: ["retried-on-alt"] });

  // 6b) A JSON 401 with only a message still passes through after Leader demotion.
  const lone401Reply = await proxyExchange(follower1, "keys", altLeader, seenAltFetches, {
    status: 401,
    verifiedScope: null,
    body: { message: "Unauthorized" },
  });
  assert.equal(lone401Reply.status, 401);
  assert.deepEqual(lone401Reply.body, { message: "Unauthorized" });
  assert.equal(altSession.loggedIn, false);
  assert.equal(state.leader, undefined);
});

test("R3: native AuthLeader receives its own proxied JSON 401 after demotion", testOptions, async (t) => {
  const local = await fixture(t);
  const cloud = await mockCloud(t);
  const company = scope("r3-leader-own-401");
  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
  await mode(leader, "leader_proxy", true);

  const session = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
  const requestId = randomUUID();
  leader.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId });
  const proxy = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === "/api/pagelens/flows/catalog");
  const body = { message: "Unauthorized" };
  leader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: proxy.requestId, status: 401, body, verifiedScope: null });

  const result = await leader.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === requestId);
  assert.deepEqual(result, { type: TYPE.UPSTREAM_RESPONSE, requestId, status: 401, body });
  assert.equal(session.loggedIn, false);
  assert.equal(session.scopeState, null);
  await ping(leader);
});

test("R4: native AuthLeader self-401 delivers 401 before demotion even with standby Leader, while paired Leader retries on standby", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("r4-leader-standby-401");

  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
  await mode(leader, "leader_proxy", true);

  const altLeader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(altLeader, cloud, company, { browserVendor: "other" });
  await mode(altLeader, "leader_proxy", false);

  const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
  await mode(follower, "leader_proxy", false);

  const leaderSession = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
  const altSession = local.daemon.activeByDeviceId.get(altLeader.welcome.deviceId);
  const state = leaderSession.scopeState;

  const leaderWireBefore = leader.messages.length;
  const altCatalogFetchesBefore = altLeader.messages.filter(
    (m) => m.type === TYPE.UPSTREAM_FETCH && m.path === "/api/pagelens/flows/catalog",
  ).length;
  const requestId = randomUUID();
  leader.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId });
  const proxy = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === "/api/pagelens/flows/catalog");
  const body = { message: "Unauthorized" };
  leader.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: proxy.requestId, status: 401, body, verifiedScope: null });

  const result = await leader.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === requestId);
  assert.deepEqual(result, { type: TYPE.UPSTREAM_RESPONSE, requestId, status: 401, body });
  await mode(leader, "waiting", false);
  await mode(altLeader, "leader_proxy", true);

  const leaderAfter = leader.messages.slice(leaderWireBefore);
  const replyIndex = leaderAfter.findIndex((m) => m.type === TYPE.UPSTREAM_RESPONSE && m.requestId === requestId);
  const demoteStatusIndex = leaderAfter.findIndex((m) => m.type === TYPE.STATUS_UPDATE && m.mode === "waiting");
  assert.ok(replyIndex >= 0 && demoteStatusIndex > replyIndex,
    "401 response must be written before the demotion STATUS_UPDATE");
  assert.equal(leaderSession.loggedIn, false);
  assert.equal(leaderSession.scopeState, null);
  assert.equal(state.leader, altSession);
  assert.equal(
    altLeader.messages.filter((m) => m.type === TYPE.UPSTREAM_FETCH && m.path === "/api/pagelens/flows/catalog").length,
    altCatalogFetchesBefore,
    "unpaired native leader self-401 must not retry onto standby leader",
  );

  // Standby leader now serves remaining scope members cleanly.
  const followerReqId = randomUUID();
  follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: followerReqId });
  const altProxy = await altLeader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === "/api/pagelens/flows/catalog");
  altLeader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: altProxy.requestId,
    status: 200,
    verifiedScope: company,
    body: { ok: true, items: ["served-by-standby"] },
  });
  const followerReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === followerReqId);
  assert.equal(followerReply.status, 200);
  assert.deepEqual(followerReply.body, { ok: true, items: ["served-by-standby"] });

  // Paired leader whose own session gets 401 stays bound to scope and receives standby leader's 200 retry.
  reportLogin(follower, cloud, company, { browserVendor: "chrome" });
  await mode(follower, "leader_proxy", true);
  const pairedReqId = randomUUID();
  follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: pairedReqId });
  const pairedProxy = await follower.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === "/api/pagelens/flows/keys");
  follower.send({ type: TYPE.UPSTREAM_RESPONSE, requestId: pairedProxy.requestId, status: 401, body, verifiedScope: null });
  const standbyRetry = await altLeader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === "/api/pagelens/flows/keys");
  altLeader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: standbyRetry.requestId,
    status: 200,
    verifiedScope: company,
    body: { ok: true, keys: ["paired-standby-ok"] },
  });
  const pairedReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pairedReqId);
  assert.equal(pairedReply.status, 200);
  assert.deepEqual(pairedReply.body, { ok: true, keys: ["paired-standby-ok"] });
});

test("R5: unpaired native AuthLeader TASK_REPORT 401 forwards completion through standby Leader", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("r5-leader-report-standby-401");

  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company, { browserVendor: "chrome" });
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
  await mode(leader, "leader_proxy", true);

  const altLeader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(altLeader, cloud, company, { browserVendor: "other" });
  await mode(altLeader, "leader_proxy", false);

  const leased = taskFor(leader.welcome.deviceId, { flowId: "web-page-collector" });
  reportDevice(leader);
  const pollFetch = await leader.waitFor(
    TYPE.UPSTREAM_FETCH,
    (m) => m.path === "/api/pagelens/flows/tasks/poll" && m.body?.deviceId === leader.welcome.deviceId,
  );
  leader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: pollFetch.requestId,
    status: 200,
    verifiedScope: company,
    body: { ok: true, task: leased },
  });
  const dispatched = await leader.waitFor(TYPE.TASK_DISPATCH, (m) => m.task?.taskId === leased.taskId);
  assert.equal(dispatched.task.leaseToken, leased.leaseToken);

  const reportReqId = randomUUID();
  const reportPath = `/api/pagelens/flows/tasks/${leased.taskId}/report`;
  leader.send({
    type: TYPE.TASK_REPORT,
    requestId: reportReqId,
    taskId: leased.taskId,
    body: { leaseToken: leased.leaseToken, status: "succeeded", result: { ok: true, count: 42 } },
  });
  const leaderReportProxy = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === reportPath);
  leader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: leaderReportProxy.requestId,
    status: 401,
    verifiedScope: null,
    body: { message: "Unauthorized" },
  });

  // Standby Leader must receive and forward the completed TASK_REPORT to the gateway.
  const standbyReportProxy = await altLeader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === reportPath);
  assert.equal(standbyReportProxy.body?.deviceId, leader.welcome.deviceId);
  assert.equal(standbyReportProxy.body?.leaseToken, leased.leaseToken);
  assert.equal(standbyReportProxy.body?.status, "succeeded");
  assert.deepEqual(standbyReportProxy.body?.result, { ok: true, count: 42 });
  altLeader.send({
    type: TYPE.UPSTREAM_RESPONSE,
    requestId: standbyReportProxy.requestId,
    status: 200,
    verifiedScope: company,
    body: { ok: true, delivered: true },
  });

  await mode(altLeader, "leader_proxy", true);
  await mode(leader, "waiting", false);
  const leaderSession = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
  assert.equal(leaderSession.loggedIn, false);
  assert.equal(leaderSession.scopeState, null);
});

test("D6: continuous 0-0 <-> 0-6 <-> 1 switching with slow old-edition mintToken race and 8 rounds of SSE drop and reconnect", testOptions, async (t) => {
  let currentTime = Date.now();
  const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const baseScope = scope("d6-edition-switch");
  const scopeOf = (edition) => ({ ...baseScope, edition });

  let tokenSeq = 0;
  function createTokenAccount(label) {
    tokenSeq += 1;
    const token = `plr_d6_${label}_${tokenSeq}`;
    return { token, account: cloud.addAccount(token, local.info.relayId) };
  }

  async function switchLeaderEdition(browser, targetScope, seenIdentityIds) {
    sendLoginReport(browser, cloud, targetScope);
    const idFetch = await browser.waitFor(
      TYPE.UPSTREAM_FETCH,
      (message) => message.path === IDENTITY_PATH && !seenIdentityIds.has(message.requestId),
    );
    seenIdentityIds.add(idFetch.requestId);
    replyToIdentity(browser, idFetch, targetScope);
  }

  async function nextMint(browser, seenMintIds) {
    const mint = await browser.waitFor(
      TYPE.AUTH_MINT_RELAY_TOKEN,
      (message) => !seenMintIds.has(message.requestId),
    );
    seenMintIds.add(mint.requestId);
    return mint;
  }

  const seenIdentityIds = new Set();
  const seenMintIds = new Set();
  const allBrowsers = [];

  const leaderCred = localBootstrap(local);
  let curLeader = await connectBrowser(t, local, leaderCred);
  let leaderSeq = curLeader.welcome.authSeq;
  allBrowsers.push(curLeader);

  // Initial login on edition "0-0".
  await switchLeaderEdition(curLeader, scopeOf("0-0"), seenIdentityIds);
  const initialMint = await nextMint(curLeader, seenMintIds);
  let activeTok = createTokenAccount("00_init");
  replyToMintAt(curLeader, initialMint, local, activeTok.token, scopeOf("0-0"), currentTime + 600_000);
  await Promise.all([
    mode(curLeader, "relay_token", true),
    until(() => activeTok.account.streams.size === 1, "initial 0-0 SSE stream"),
  ]);
  assert.equal(cloud.totalOpenStreams(), 1);

  const followerCred = await pairWithLeader(local, curLeader);
  let curFollower = await connectBrowser(t, local, followerCred);
  let followerSeq = curFollower.welcome.authSeq;
  allBrowsers.push(curFollower);
  reportDevice(curFollower);
  await Promise.all([
    mode(curFollower, "relay_token", false),
    waitForRegistration(local, cloud, activeTok.token, curFollower.welcome.deviceId),
  ]);
  const state = [...local.daemon.scopes.values()][0];
  assert.equal(state.scope.edition, "0-0");

  // Slow old-edition mintToken race (Case 1): late mint_06 delivered BEFORE mint_1.
  await switchLeaderEdition(curLeader, scopeOf("0-6"), seenIdentityIds);
  const mint06Before = await nextMint(curLeader, seenMintIds);
  assert.equal(mint06Before.scope.edition, "0-6");
  await until(() => cloud.totalOpenStreams() === 0, "0-0 stream closed on switch to 0-6");

  await switchLeaderEdition(curLeader, scopeOf("1"), seenIdentityIds);
  const mint1Before = await nextMint(curLeader, seenMintIds);
  assert.equal(mint1Before.scope.edition, "1");

  const staleTok06Before = createTokenAccount("06_stale_before");
  replyToMintAt(curLeader, mint06Before, local, staleTok06Before.token, scopeOf("0-6"), currentTime + 600_000);
  await ping(curLeader);
  assert.equal(state.scope.edition, "1");
  assert.equal(state.token, null);
  assert.equal(staleTok06Before.account.streams.size, 0);
  assert.equal(cloud.totalOpenStreams(), 0);

  activeTok = createTokenAccount("1_race1");
  replyToMintAt(curLeader, mint1Before, local, activeTok.token, scopeOf("1"), currentTime + 600_000);
  await until(() => activeTok.account.streams.size === 1, "edition 1 stream opened after race 1");
  assert.equal(state.scope.edition, "1");
  assert.equal(state.token, activeTok.token);
  assert.equal(staleTok06Before.account.streams.size, 0);
  assert.equal(cloud.totalOpenStreams(), 1);

  // Slow old-edition mintToken race (Case 2): late mint_06 delivered AFTER mint_1.
  await switchLeaderEdition(curLeader, scopeOf("0-6"), seenIdentityIds);
  const mint06After = await nextMint(curLeader, seenMintIds);
  assert.equal(mint06After.scope.edition, "0-6");
  await until(() => cloud.totalOpenStreams() === 0, "edition 1 stream closed on switch to 0-6");

  await switchLeaderEdition(curLeader, scopeOf("1"), seenIdentityIds);
  const mint1After = await nextMint(curLeader, seenMintIds);
  assert.equal(mint1After.scope.edition, "1");

  activeTok = createTokenAccount("1_race2");
  replyToMintAt(curLeader, mint1After, local, activeTok.token, scopeOf("1"), currentTime + 600_000);
  await until(() => activeTok.account.streams.size === 1, "edition 1 stream opened before late mint_06");
  const staleTok06After = createTokenAccount("06_stale_after");
  replyToMintAt(curLeader, mint06After, local, staleTok06After.token, scopeOf("0-6"), currentTime + 600_000);
  await ping(curLeader);
  assert.equal(state.scope.edition, "1");
  assert.equal(state.token, activeTok.token);
  assert.equal(staleTok06After.account.streams.size, 0);
  assert.equal(cloud.totalOpenStreams(), 1);

  // Continuous cycle: 0-0 -> 0-6 -> 1 -> 0-6 -> 0-0 -> 1.
  let activeEdition = "1";
  for (const nextEdition of ["0-0", "0-6", "1", "0-6", "0-0", "1"]) {
    const previousTok = activeTok;
    const followerOffset = curFollower.messages.length;
    await switchLeaderEdition(curLeader, scopeOf(nextEdition), seenIdentityIds);
    const mint = await nextMint(curLeader, seenMintIds);
    assert.equal(mint.scope.edition, nextEdition);
    await until(() => cloud.totalOpenStreams() === 0, `previous ${activeEdition} stream closed before ${nextEdition}`);

    const nextTok = createTokenAccount(`cycle_${nextEdition.replace("-", "_")}`);
    replyToMintAt(curLeader, mint, local, nextTok.token, scopeOf(nextEdition), currentTime + 600_000);
    await Promise.all([
      until(() => nextTok.account.streams.size === 1, `stream opened for ${nextEdition}`),
      until(
        () => curFollower.messages.slice(followerOffset).some(
          (m) => m.type === TYPE.STATUS_UPDATE && m.mode === "relay_token" && m.scope?.edition === nextEdition,
        ),
        `follower received edition ${nextEdition} status`,
      ),
    ]);
    assert.equal(state.scope.edition, nextEdition);
    assert.equal(previousTok.account.streams.size, 0);
    assert.equal(cloud.totalOpenStreams(), 1);

    const checkId = randomUUID();
    curFollower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: checkId });
    const checkReply = await curFollower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === checkId);
    assert.equal(checkReply.status, 200);
    activeTok = nextTok;
    activeEdition = nextEdition;
  }

  // 8 rounds of SSE drop + browser disconnect/reconnect.
  for (let round = 1; round <= 8; round += 1) {
    const previousStream = [...activeTok.account.streams][0];
    assert.ok(previousStream, `round ${round} expects an open SSE stream`);
    previousStream.end();
    await until(() => activeTok.account.streams.size === 0 && !state.stream, `round ${round} SSE drop observed`);
    currentTime += 2_000;
    local.daemon.tick();
    await until(
      () => activeTok.account.streams.size === 1 && [...activeTok.account.streams][0] !== previousStream,
      `round ${round} SSE reconnected`,
    );
    assert.equal(cloud.totalOpenStreams(), 1);

    await Promise.all([curFollower.disconnect(), curLeader.disconnect()]);
    await until(() => cloud.totalOpenStreams() === 0 && state.members.size === 0, `round ${round} idle SSE paused`);

    curFollower = await connectBrowser(t, local, { ...followerCred, authSeq: followerSeq });
    followerSeq = curFollower.welcome.authSeq;
    reportDevice(curFollower);
    curLeader = await connectBrowser(t, local, { ...leaderCred, authSeq: leaderSeq });
    leaderSeq = curLeader.welcome.authSeq;
    allBrowsers.push(curFollower, curLeader);

    await switchLeaderEdition(curLeader, scopeOf(activeEdition), new Set());
    await Promise.all([
      mode(curFollower, "relay_token", false),
      mode(curLeader, "relay_token", true),
      until(() => activeTok.account.streams.size === 1, `round ${round} SSE resumed after reconnect`),
    ]);
    assert.equal(cloud.totalOpenStreams(), 1);
    assert.equal(state.scope.edition, activeEdition);
  }

  for (const browser of allBrowsers) {
    assert.equal(
      browser.messages.some((m) => m.body?.code === "proxy_scope_mismatch"),
      false,
      "must never hit proxy_scope_mismatch across continuous edition switching",
    );
  }

  await local.daemon.close();
  await until(
    () => cloud.totalOpenStreams() === 0 && local.daemon.sockets.size === 0,
    "daemon.close() drains all SSE streams and sockets",
  );
  assert.equal(cloud.totalOpenStreams(), 0);
  assert.equal(local.daemon.sockets.size, 0);
  assert.equal(local.daemon.requests.size, 0);
});

async function flushSse(cloud, token, state) {
  const sentinelTaskId = `sentinel-${randomUUID()}`;
  cloud.emit(token, "task.cancelled", { taskId: sentinelTaskId });
  await until(() => state.cancelled.has(sentinelTaskId), `SSE flush sentinel ${sentinelTaskId}`);
}

async function assertPairRejectsRevokedWithoutBurning(local, leader, revokedDeviceId) {
  const reqId = randomUUID();
  leader.send({ type: TYPE.STATUS_UPDATE, action: "pair-code", requestId: reqId });
  const grant = await leader.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === reqId);
  assert.equal(grant.ok, true);
  const rejected = await pair(local, { code: grant.code, deviceId: revokedDeviceId });
  assert.equal(rejected.status, 410);
  assert.deepEqual(rejected.json, { ok: false, code: "device_revoked" });
  const succeeded = await pair(local, { code: grant.code });
  assert.equal(succeeded.status, 200);
  assert.equal(succeeded.json.ok, true);
  assert.notEqual(succeeded.json.deviceId, revokedDeviceId);
  return succeeded.json;
}

async function assertRevokedDeviceIdRejectedEverywhere(local, leader, revokedDeviceId) {
  assert.throws(
    () => local.daemon.bootstrap({ extensionId: EXTENSION_ID, deviceId: revokedDeviceId }),
    (err) => err?.code === "device_revoked" && err?.status === 410,
  );
  const httpBoot = await signedControlCall(local, "bootstrap", {
    extensionId: EXTENSION_ID,
    deviceId: revokedDeviceId,
  });
  assert.equal(httpBoot.status, 410);
  assert.deepEqual(httpBoot.json, { ok: false, code: "device_revoked" });

  const hostBoot = await bootstrapRelay(
    { deviceId: revokedDeviceId },
    { privateDir: local.privateDir, callerExtensionId: EXTENSION_ID },
  );
  assert.equal(hostBoot.ok, false);
  assert.equal(hostBoot.code, "device_revoked");
  assert.equal(hostBoot.status, 410);

  await assertPairRejectsRevokedWithoutBurning(local, leader, revokedDeviceId);
}

function holdHttpRequest(outgoing) {
  const aborted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let wasAborted = false;
  const onClose = () => {
    if (!outgoing.writableFinished) {
      wasAborted = true;
      aborted.resolve(performance.now());
      release.resolve("aborted");
    }
  };
  outgoing.once("close", onClose);
  return {
    aborted: aborted.promise,
    isAborted: () => wasAborted,
    release: () => {
      outgoing.off("close", onClose);
      release.resolve("released");
    },
    wait: release.promise,
  };
}

test("P1 #1: /v1/control/unregister-device and unregisterRelay enforce per-device ownership proof across same-extension profiles", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = { ...scope("p1-1-ownership"), edition: "0-6" };
  const token = "plr_p1_1_ownership";
  const account = cloud.addAccount(token, local.info.relayId);

  const credA = localBootstrap(local);
  const credB = localBootstrap(local);
  const credC = localBootstrap(local);
  const credD = localBootstrap(local);

  const profileA = await connectBrowser(t, local, credA);
  const profileB = await connectBrowser(t, local, credB);
  const profileC = await connectBrowser(t, local, credC);
  const profileD = await connectBrowser(t, local, credD);

  reportLogin(profileA, cloud, company, { browserVendor: "chrome" });
  replyToMint(profileA, await profileA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await Promise.all([
    mode(profileA, "relay_token", true),
    until(() => account.streams.size === 1, "P1 #1 SSE stream"),
  ]);

  reportLogin(profileB, cloud, company, { browserVendor: "adspower" });
  reportLogin(profileC, cloud, company, { browserVendor: "adspower" });
  reportLogin(profileD, cloud, company, { browserVendor: "adspower" });
  await Promise.all([
    mode(profileB, "relay_token", false),
    mode(profileC, "relay_token", false),
    mode(profileD, "relay_token", false),
  ]);

  const wrongHexProof = await hmacSha256Hex(credA.browserToken, `unregister:${credB.deviceId}`);
  const malformedProof = "not-a-valid-64-hex-proof";

  // Profile A attempts to unregister Profile B via /v1/control/unregister-device with missing, empty, wrong hex, and malformed proof.
  for (const extra of [
    {},
    { proof: "" },
    { proof: wrongHexProof },
    { proof: malformedProof },
    { browserToken: credA.browserToken },
  ]) {
    const res = await signedControlCall(local, "unregister-device", {
      extensionId: EXTENSION_ID,
      deviceId: credB.deviceId,
      ...extra,
    });
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { ok: false, code: "device_auth_required" });
  }

  // Profile A attempts to unregister Profile B via pagelens-host unregisterRelay with missing, empty, wrong hex, malformed proof, and wrong token.
  for (const extra of [
    {},
    { proof: "" },
    { proof: wrongHexProof },
    { proof: malformedProof },
    { browserToken: credA.browserToken },
  ]) {
    const res = await unregisterRelay(
      { deviceId: credB.deviceId, ...extra },
      { privateDir: local.privateDir, callerExtensionId: EXTENSION_ID },
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, "device_auth_required");
    assert.equal(res.unregistered, false);
  }

  // Profile B's credential and active WS must remain completely intact.
  assert.ok(local.daemon.store.devices.credentials[credB.deviceId]);
  assert.ok(local.daemon.activeByDeviceId.get(credB.deviceId));
  assert.equal(profileB.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  await ping(profileB);

  // Profile B's valid HMAC proof via /v1/control/unregister-device succeeds cleanly.
  const validProofB = await hmacSha256Hex(credB.browserToken, `unregister:${credB.deviceId}`);
  const unregB = await signedControlCall(local, "unregister-device", {
    extensionId: EXTENSION_ID,
    deviceId: credB.deviceId,
    proof: validProofB,
  });
  assert.equal(unregB.status, 200);
  assert.equal(unregB.json.ok, true);
  assert.equal(unregB.json.unregistered, true);
  assert.equal(unregB.json.vaultCleared, false);
  assert.equal(unregB.json.remainingSiblings, 3);
  assert.equal((await profileB.waitFor(TYPE.DEVICE_REVOKED)).reason, "device_unregistered");
  assert.deepEqual(await profileB.closed, { code: 1000, reason: "device_unregistered" });
  assert.equal(local.daemon.store.devices.credentials[credB.deviceId], undefined);

  // Another device (Profile C) succeeds using plaintext browserToken on /v1/control/unregister-device.
  const unregC = await signedControlCall(local, "unregister-device", {
    extensionId: EXTENSION_ID,
    deviceId: credC.deviceId,
    browserToken: credC.browserToken,
  });
  assert.equal(unregC.status, 200);
  assert.equal(unregC.json.ok, true);
  assert.equal(unregC.json.unregistered, true);
  assert.equal(unregC.json.remainingSiblings, 2);
  assert.equal((await profileC.waitFor(TYPE.DEVICE_REVOKED)).reason, "device_unregistered");
  assert.deepEqual(await profileC.closed, { code: 1000, reason: "device_unregistered" });
  assert.equal(local.daemon.store.devices.credentials[credC.deviceId], undefined);

  // Profile D succeeds via pagelens-host unregisterRelay with valid HMAC proof.
  const validProofD = await hmacSha256Hex(credD.browserToken, `unregister:${credD.deviceId}`);
  const unregD = await unregisterRelay(
    { deviceId: credD.deviceId, proof: validProofD },
    { privateDir: local.privateDir, callerExtensionId: EXTENSION_ID },
  );
  assert.equal(unregD.ok, true);
  assert.equal(unregD.daemonRunning, true);
  assert.equal(unregD.unregistered, true);
  assert.equal(unregD.pendingQueued, false);
  assert.equal(unregD.remainingSiblings, 1);
  assert.equal((await profileD.waitFor(TYPE.DEVICE_REVOKED)).reason, "device_unregistered");
  assert.deepEqual(await profileD.closed, { code: 1000, reason: "device_unregistered" });
  assert.equal(local.daemon.store.devices.credentials[credD.deviceId], undefined);

  // Profile A remains healthy.
  await ping(profileA);
});

test("P1 #2: WS and native local revocation enforce device proof and scope leadership", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = { ...scope("p1-2-leader-guard"), edition: "0-6" };
  const token1 = "plr_p1_2_token_1";
  const account1 = cloud.addAccount(token1, local.info.relayId);

  const leaderCred = localBootstrap(local);
  const leader = await connectBrowser(t, local, leaderCred);
  reportLogin(leader, cloud, company, { browserVendor: "chrome" });
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token1, company);
  await Promise.all([
    mode(leader, "relay_token", true),
    until(() => account1.streams.size === 1, "P1 #2 initial SSE stream"),
  ]);

  const altCred = localBootstrap(local);
  const altLeader = await connectBrowser(t, local, altCred);
  reportLogin(altLeader, cloud, company, { browserVendor: "adspower" });
  await Promise.all([
    mode(altLeader, "relay_token", false),
    until(() => local.daemon.activeByDeviceId.get(altLeader.welcome.deviceId)?.loggedIn === true, "altLeader verified"),
  ]);

  const followerCred = await pairWithLeader(local, leader);
  const follower = await connectBrowser(t, local, followerCred);
  reportDevice(follower);
  await Promise.all([
    mode(follower, "relay_token", false),
    waitForRegistration(local, cloud, token1, follower.welcome.deviceId),
  ]);

  const initialStream = [...account1.streams][0];
  const vaults = scopeVaultNames(cloud.baseUrl, company);

  // 1) Zero-login paired Follower is rejected with 403 leader_required.
  const followerReqId = randomUUID();
  follower.send({ type: TYPE.REVOKE_LOCAL_CREDENTIALS, requestId: followerReqId, reason: "rogue_follower" });
  const followerReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === followerReqId);
  assert.equal(followerReply.status, 403);
  assert.deepEqual(followerReply.body, { ok: false, code: "leader_required" });

  // 2) Logged-in non-Leader (altLeader) is rejected with 403 leader_required.
  const altReqId = randomUUID();
  altLeader.send({ type: TYPE.REVOKE_LOCAL_CREDENTIALS, requestId: altReqId, reason: "rogue_alt" });
  const altReply = await altLeader.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === altReqId);
  assert.equal(altReply.status, 403);
  assert.deepEqual(altReply.body, { ok: false, code: "leader_required" });

  for (const binding of [{ scope: company, baseUrl: cloud.baseUrl }, {}]) {
    const siblingProof = await hmacSha256Hex(altCred.browserToken, `revoke_local:${leaderCred.deviceId}`);
    const followerProof = await hmacSha256Hex(followerCred.browserToken, `unregister:${followerCred.deviceId}`);
    for (const [credentials, code] of [
      [{}, "device_auth_required"],
      [{ deviceId: leaderCred.deviceId }, "device_auth_required"],
      [{ deviceId: leaderCred.deviceId, proof: siblingProof }, "device_auth_required"],
      [{ deviceId: altCred.deviceId, proof: altCred.browserToken }, "leader_required"],
      [{ deviceId: followerCred.deviceId, proof: followerProof }, "leader_required"],
    ]) {
      const denied = await signedControlCall(local, "revoke-local", {
        extensionId: EXTENSION_ID,
        ...binding,
        ...credentials,
      });
      assert.equal(denied.status, 403);
      assert.deepEqual(denied.json, { ok: false, code });
    }

    const hostDenied = await revokeLocalRelay(
      { ...binding, deviceId: leaderCred.deviceId, proof: siblingProof },
      { privateDir: local.privateDir, callerExtensionId: EXTENSION_ID },
    );
    assert.equal(hostDenied.ok, false);
    assert.equal(hostDenied.status, 403);
    assert.equal(hostDenied.code, "device_auth_required");
  }

  const persisted = local.daemon.store.readVault("relay-devices.vault");
  for (const cred of [leaderCred, altCred, followerCred]) {
    assert.equal(persisted.credentials[cred.deviceId]?.browserToken, cred.browserToken);
  }
  assert.equal(local.daemon.store.readVault(vaults.canonical).relayToken, token1);
  assert.equal(account1.streams.size, 1);
  assert.equal([...account1.streams][0], initialStream);
  assert.equal(leader.messages.some((m) => m.type === TYPE.RELAY_REVOKED), false);
  assert.equal(altLeader.messages.some((m) => m.type === TYPE.RELAY_REVOKED), false);
  assert.equal(follower.messages.some((m) => m.type === TYPE.RELAY_REVOKED), false);
  await completeRelayTask(cloud, token1, follower);

  // 3) Current authenticated & logged-in AuthLeader succeeds (200), wiping vault and revoking scope.
  const leaderReqId = randomUUID();
  leader.send({ type: TYPE.REVOKE_LOCAL_CREDENTIALS, requestId: leaderReqId, reason: "leader_logout" });
  const [leaderReply] = await Promise.all([
    leader.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === leaderReqId),
    leader.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === "leader_logout"),
    altLeader.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === "leader_logout"),
    follower.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === "leader_logout"),
    until(() => account1.streams.size === 0, "SSE closed on AuthLeader revoke"),
  ]);
  assert.equal(leaderReply.status, 200);
  assert.deepEqual(leaderReply.body, { ok: true, vaultCleared: true });
  assert.deepEqual(await leader.closed, { code: 1000, reason: "relay_revoked" });
  assert.deepEqual(await altLeader.closed, { code: 1000, reason: "relay_revoked" });
  assert.deepEqual(await follower.closed, { code: 1000, reason: "relay_revoked" });
  assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false);

  // 4) A proved AuthLeader can revoke through the local control route.
  const token2 = "plr_p1_2_token_2";
  const account2 = cloud.addAccount(token2, local.info.relayId);
  const leader2Cred = localBootstrap(local);
  const leader2 = await connectBrowser(t, local, leader2Cred);
  reportLogin(leader2, cloud, company, { browserVendor: "chrome" });
  replyToMint(leader2, await leader2.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token2, company);
  await Promise.all([
    mode(leader2, "relay_token", true),
    until(() => account2.streams.size === 1, "P1 #2 second SSE stream"),
  ]);
  const follower2 = await connectBrowser(t, local, await pairWithLeader(local, leader2));
  reportDevice(follower2);
  await mode(follower2, "relay_token", false);

  const ctrlRevoke = await signedControlCall(local, "revoke-local", {
    extensionId: EXTENSION_ID,
    deviceId: leader2Cred.deviceId,
    proof: await hmacSha256Hex(leader2Cred.browserToken, `revoke_local:${leader2Cred.deviceId}`),
    scope: company,
    baseUrl: cloud.baseUrl,
    reason: "control_local_revoke",
  });
  assert.equal(ctrlRevoke.status, 200);
  assert.deepEqual(ctrlRevoke.json, { ok: true, revoked: true, vaultCleared: true });
  await Promise.all([
    leader2.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === "control_local_revoke"),
    follower2.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === "control_local_revoke"),
    until(() => account2.streams.size === 0, "SSE closed on /v1/control/revoke-local"),
  ]);
  assert.deepEqual(await leader2.closed, { code: 1000, reason: "relay_revoked" });
  assert.deepEqual(await follower2.closed, { code: 1000, reason: "relay_revoked" });
  assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false);

  // The only verified device in the scope can prove ownership after detaching from login.
  const soloCred = localBootstrap(local);
  const solo = await connectBrowser(t, local, soloCred);
  const soloToken = "plr_p1_2_solo";
  cloud.addAccount(soloToken, local.info.relayId);
  reportLogin(solo, cloud, company);
  replyToMint(solo, await solo.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, soloToken, company);
  await mode(solo, "relay_token", true);
  await solo.disconnect();
  await until(() => !local.daemon.activeByDeviceId.has(soloCred.deviceId), "sole scope device offline");
  const offlineRevoke = await signedControlCall(local, "revoke-local", {
    extensionId: EXTENSION_ID,
    deviceId: soloCred.deviceId,
    proof: await hmacSha256Hex(soloCred.browserToken, `unregister:${soloCred.deviceId}`),
  });
  assert.equal(offlineRevoke.status, 200);
  assert.deepEqual(offlineRevoke.json, { ok: true, revoked: true, vaultCleared: true });
  assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false);
  assert.equal(local.daemon.store.devices.credentials[soloCred.deviceId], undefined);
});

test("P1 #3: Scenario A and B retain permanent revokedDeviceIds tombstones across wakeup, restart, and 31-day TTL expiry", testOptions, async (t) => {
  let currentTime = Date.now();
  const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const scopeA = { ...scope("p1-3-tombstones"), edition: "0-6" };
  const tokenA1 = "plr_p1_3_token_1";
  const accountA1 = cloud.addAccount(tokenA1, local.info.relayId);
  const longExpiry = () => currentTime + (90 * 24 * 60 * 60 * 1000);

  const leaderA = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leaderA, cloud, scopeA, { browserVendor: "chrome" });
  replyToMintAt(leaderA, await leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA1, scopeA, longExpiry());
  await Promise.all([
    mode(leaderA, "relay_token", true),
    until(() => accountA1.streams.size === 1, "P1 #3 initial SSE"),
  ]);

  // Create offline paired Follower, offline nativeBootstrap device (with lastScopeKey === scopeA), and a 3rd offline paired device for TTL expiry.
  const offlinePairedCred = await pairWithLeader(local, leaderA);
  const offlinePaired = await connectBrowser(t, local, offlinePairedCred);
  const offlinePairedSeq = offlinePaired.welcome.authSeq;
  reportDevice(offlinePaired);

  const offlineExpiredCred = await pairWithLeader(local, leaderA);
  const offlineExpired = await connectBrowser(t, local, offlineExpiredCred);
  reportDevice(offlineExpired);

  const offlineNativeCred = localBootstrap(local);
  const offlineNative = await connectBrowser(t, local, offlineNativeCred);
  const offlineNativeSeq = offlineNative.welcome.authSeq;
  reportLogin(offlineNative, cloud, scopeA, { browserVendor: "adspower" });

  const detachedCred = localBootstrap(local);
  const detached = await connectBrowser(t, local, detachedCred);
  reportLogin(detached, cloud, scopeA, { browserVendor: "adspower" });

  await Promise.all([
    mode(offlinePaired, "relay_token", false),
    mode(offlineExpired, "relay_token", false),
    mode(offlineNative, "relay_token", false),
    mode(detached, "relay_token", false),
    waitForRegistration(local, cloud, tokenA1, offlinePairedCred.deviceId),
    waitForRegistration(local, cloud, tokenA1, offlineExpiredCred.deviceId),
    until(
      () => Boolean(local.daemon.store.devices.credentials[offlineNativeCred.deviceId]?.lastScopeKey),
      "offlineNative lastScopeKey persisted",
    ),
  ]);

  await Promise.all([
    offlinePaired.disconnect(),
    offlineExpired.disconnect(),
    offlineNative.disconnect(),
  ]);
  await until(
    () => !local.daemon.activeByDeviceId.has(offlinePairedCred.deviceId)
      && !local.daemon.activeByDeviceId.has(offlineExpiredCred.deviceId)
      && !local.daemon.activeByDeviceId.has(offlineNativeCred.deviceId),
    "offline Scenario A devices departed",
  );

  const state = local.daemon.activeByDeviceId.get(leaderA.welcome.deviceId).scopeState;
  const detachedSession = local.daemon.activeByDeviceId.get(detachedCred.deviceId);
  const logoutRequestId = randomUUID();
  detached.send({ type: TYPE.AUTH_REPORT, loggedIn: false, requestId: logoutRequestId });
  const logout = await detached.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === logoutRequestId);
  assert.equal(logout.mode, "waiting");
  assert.equal(state.members.has(detachedSession), false);
  assert.equal(detachedSession.scopeState, null);
  assert.equal(local.daemon.activeByDeviceId.get(detachedCred.deviceId), detachedSession);
  await ping(detached);

  // Trigger Scenario A (revokeScope).
  cloud.emit(tokenA1, "relay.revoked", { relayId: local.info.relayId, reason: "relay_revoked" });
  const [, detachedRevoke] = await Promise.all([
    leaderA.waitFor(TYPE.RELAY_REVOKED),
    detached.waitFor(TYPE.RELAY_REVOKED),
  ]);
  assert.equal(detachedRevoke.relayId, local.info.relayId);
  assert.equal(detachedRevoke.reason, "relay_revoked");
  assert.deepEqual(detachedRevoke.scope, scopeA);
  assert.deepEqual(await leaderA.closed, { code: 1000, reason: "relay_revoked" });
  assert.deepEqual(await detached.closed, { code: 1000, reason: "relay_revoked" });

  const vaultAfterScenA = local.daemon.store.readVault("relay-devices.vault");
  assert.equal(vaultAfterScenA.credentials[detachedCred.deviceId], undefined);
  assert.equal(vaultAfterScenA.pendingDeviceRevocations[detachedCred.deviceId], undefined);
  assert.ok(vaultAfterScenA.revokedDeviceIds[detachedCred.deviceId] > 0);
  assert.equal(local.daemon.activeByDeviceId.has(detachedCred.deviceId), false);

  const detachedRetry = await openBrowser(t, local.wsUrl);
  await authenticate(detachedRetry, { ...detachedCred, authSeq: detached.welcome.authSeq });
  assert.deepEqual(await detachedRetry.closed, { code: 1008, reason: "auth_failed" });

  for (const cred of [offlinePairedCred, offlineNativeCred, offlineExpiredCred]) {
    assert.equal(vaultAfterScenA.credentials[cred.deviceId], undefined);
    assert.ok(vaultAfterScenA.pendingDeviceRevocations[cred.deviceId], `expected pending revocation for ${cred.deviceId}`);
    assert.ok(vaultAfterScenA.revokedDeviceIds[cred.deviceId] > 0, `expected revokedDeviceIds tombstone for ${cred.deviceId}`);
  }

  // Re-establish a fresh healthy Leader so we can mint pair codes for /v1/pair checks.
  const tokenA2 = "plr_p1_3_token_2";
  const accountA2 = cloud.addAccount(tokenA2, local.info.relayId);
  const freshLeaderCred = localBootstrap(local);
  let freshLeader = await connectBrowser(t, local, freshLeaderCred);
  let freshLeaderSeq = freshLeader.welcome.authSeq;
  reportLogin(freshLeader, cloud, scopeA, { browserVendor: "chrome" });
  replyToMintAt(freshLeader, await freshLeader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA2, scopeA, longExpiry());
  await Promise.all([
    mode(freshLeader, "relay_token", true),
    until(() => accountA2.streams.size === 1, "P1 #3 recovered SSE"),
  ]);

  // (a) While still pending: bootstrap, bootstrapRelay, and /v1/pair (without burning code) all reject 410 device_revoked.
  await assertRevokedDeviceIdRejectedEverywhere(local, freshLeader, offlinePairedCred.deviceId);
  await assertRevokedDeviceIdRejectedEverywhere(local, freshLeader, offlineNativeCred.deviceId);
  await assertRevokedDeviceIdRejectedEverywhere(local, freshLeader, detachedCred.deviceId);

  // (b) Wake up BOTH offline devices -> signed DEVICE_REVOKED delivered, pendingDeviceRevocations purged, revokedDeviceIds retained.
  for (const [cred, seq] of [[offlinePairedCred, offlinePairedSeq], [offlineNativeCred, offlineNativeSeq]]) {
    const waking = await openBrowser(t, local.wsUrl);
    const handshake = await authenticate(waking, { ...cred, authSeq: seq });
    const msg = await waking.waitFor(TYPE.DEVICE_REVOKED);
    const expectedHmac = await hmacSha256Hex(
      cred.browserToken,
      buildDeviceRevokedHmacPayload(handshake.serverNonce, handshake.clientNonce, local.info.relayId, cred.deviceId),
    );
    assert.equal(msg.deviceId, cred.deviceId);
    assert.equal(msg.relayId, local.info.relayId);
    assert.equal(msg.serverHmac, expectedHmac);
    assert.deepEqual(await waking.closed, { code: 1000, reason: "device_revoked" });
    const vaultAfterWake = local.daemon.store.readVault("relay-devices.vault");
    assert.equal(vaultAfterWake.pendingDeviceRevocations[cred.deviceId], undefined);
    assert.ok(vaultAfterWake.revokedDeviceIds[cred.deviceId] > 0);
  }

  // Restart daemon -> verify revokedDeviceIds survives restart and STILL rejects reuse after wakeup.
  await freshLeader.disconnect();
  await local.daemon.close();
  const restarted = await startDaemon(local.directory, {
    now: () => currentTime,
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  });
  const vaultAfterRestart = restarted.daemon.store.readVault("relay-devices.vault");
  assert.ok(vaultAfterRestart.revokedDeviceIds[offlinePairedCred.deviceId] > 0);
  assert.ok(vaultAfterRestart.revokedDeviceIds[offlineNativeCred.deviceId] > 0);
  assert.ok(vaultAfterRestart.revokedDeviceIds[offlineExpiredCred.deviceId] > 0);

  freshLeader = await connectBrowser(t, restarted, { ...freshLeaderCred, authSeq: freshLeaderSeq });
  freshLeaderSeq = freshLeader.welcome.authSeq;
  reportLogin(freshLeader, cloud, scopeA, { browserVendor: "chrome" });
  await Promise.all([
    mode(freshLeader, "relay_token", true),
    until(() => accountA2.streams.size === 1, "P1 #3 restarted SSE"),
  ]);
  await assertRevokedDeviceIdRejectedEverywhere(restarted, freshLeader, offlinePairedCred.deviceId);
  await assertRevokedDeviceIdRejectedEverywhere(restarted, freshLeader, offlineNativeCred.deviceId);

  // Also create two offline Scenario B (revokeDevice) targets before advancing clock.
  const scenBWakeCred = await pairWithLeader(restarted, freshLeader);
  const scenBExpireCred = await pairWithLeader(restarted, freshLeader);
  const scenBWakeBrowser = await connectBrowser(t, restarted, scenBWakeCred);
  const scenBWakeSeq = scenBWakeBrowser.welcome.authSeq;
  reportDevice(scenBWakeBrowser);
  await waitForRegistration(restarted, cloud, tokenA2, scenBWakeCred.deviceId);
  await scenBWakeBrowser.disconnect();
  await until(() => !restarted.daemon.activeByDeviceId.has(scenBWakeCred.deviceId), "scenBWake departed");

  cloud.emit(tokenA2, "device.revoked", { deviceId: scenBWakeCred.deviceId, reason: "device_revoked" });
  cloud.emit(tokenA2, "device.revoked", { deviceId: scenBExpireCred.deviceId, reason: "device_revoked" });
  await until(
    () => restarted.daemon.store.devices.pendingDeviceRevocations[scenBWakeCred.deviceId]
      && restarted.daemon.store.devices.pendingDeviceRevocations[scenBExpireCred.deviceId],
    "Scenario B offline devices queued in pendingDeviceRevocations",
  );

  // Wake up Scenario B target -> pending purged, revokedDeviceIds retained, reuse rejected.
  const wakingB = await openBrowser(t, restarted.wsUrl);
  const handshakeB = await authenticate(wakingB, { ...scenBWakeCred, authSeq: scenBWakeSeq });
  const revokedMsgB = await wakingB.waitFor(TYPE.DEVICE_REVOKED);
  assert.equal(
    revokedMsgB.serverHmac,
    await hmacSha256Hex(
      scenBWakeCred.browserToken,
      buildDeviceRevokedHmacPayload(handshakeB.serverNonce, handshakeB.clientNonce, restarted.info.relayId, scenBWakeCred.deviceId),
    ),
  );
  assert.deepEqual(await wakingB.closed, { code: 1000, reason: "device_revoked" });
  const vaultAfterScenBWake = restarted.daemon.store.readVault("relay-devices.vault");
  assert.equal(vaultAfterScenBWake.pendingDeviceRevocations[scenBWakeCred.deviceId], undefined);
  assert.ok(vaultAfterScenBWake.revokedDeviceIds[scenBWakeCred.deviceId] > 0);
  await assertRevokedDeviceIdRejectedEverywhere(restarted, freshLeader, scenBWakeCred.deviceId);

  // (c) Advance fake clock past PENDING_REVOCATION_TTL_MS (> 31 days) so pendingDeviceRevocations expires.
  await freshLeader.disconnect();
  currentTime += 31 * 24 * 60 * 60 * 1000;
  // Trigger a clean bootstrap (without old deviceId) to flush pruned pendingDeviceRevocations to disk.
  const cleanBoot = restarted.daemon.bootstrap({ extensionId: EXTENSION_ID });
  assert.equal(cleanBoot.ok, true);
  const vaultAfterTtl = restarted.daemon.store.readVault("relay-devices.vault");
  assert.equal(vaultAfterTtl.pendingDeviceRevocations[offlineExpiredCred.deviceId], undefined, "Scenario A pending entry must expire past TTL");
  assert.equal(vaultAfterTtl.pendingDeviceRevocations[scenBExpireCred.deviceId], undefined, "Scenario B pending entry must expire past TTL");
  assert.ok(vaultAfterTtl.revokedDeviceIds[offlineExpiredCred.deviceId] > 0, "Scenario A tombstone must survive TTL expiry");
  assert.ok(vaultAfterTtl.revokedDeviceIds[scenBExpireCred.deviceId] > 0, "Scenario B tombstone must survive TTL expiry");

  freshLeader = await connectBrowser(t, restarted, { ...freshLeaderCred, authSeq: freshLeaderSeq });
  reportLogin(freshLeader, cloud, scopeA, { browserVendor: "chrome" });
  await mode(freshLeader, "relay_token", true);

  await assertRevokedDeviceIdRejectedEverywhere(restarted, freshLeader, offlineExpiredCred.deviceId);
  await assertRevokedDeviceIdRejectedEverywhere(restarted, freshLeader, scenBExpireCred.deviceId);
});

test("R4: revocation overflow allows blank bootstrap, rejects non-active bootstrap IDs with 410, and replaces pair IDs", testOptions, async (t) => {
  let currentTime = Date.now();
  const options = {
    now: () => currentTime,
    maxRevokedDeviceIds: 3,
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  };
  const local = await fixture(t, options);
  const cloud = await mockCloud(t);
  const company = scope("r2-p1-revoked-overflow");
  const token = "plr_r2_p1_revoked_overflow";
  const account = cloud.addAccount(token, local.info.relayId);
  const leaderCred = localBootstrap(local);
  const leader = await connectBrowser(t, local, leaderCred);
  reportLogin(leader, cloud, company);
  replyToMintAt(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company,
    currentTime + 90 * 24 * 60 * 60 * 1000);
  await Promise.all([
    mode(leader, "relay_token", true),
    until(() => account.streams.size === 1, "overflow test SSE connected"),
  ]);

  async function revokeOfflinePair() {
    const cred = await pairWithLeader(local, leader);
    currentTime += 1;
    cloud.emit(token, "device.revoked", { deviceId: cred.deviceId, reason: "device_revoked" });
    await until(() => local.daemon.store.devices.pendingDeviceRevocations[cred.deviceId], "offline revocation persisted");
    return cred;
  }

  const consumed = await revokeOfflinePair();
  const waking = await openBrowser(t, local.wsUrl);
  await authenticate(waking, consumed);
  assert.equal((await waking.waitFor(TYPE.DEVICE_REVOKED)).deviceId, consumed.deviceId);
  assert.deepEqual(await waking.closed, { code: 1000, reason: "device_revoked" });

  const expiring = await revokeOfflinePair();
  for (let index = 0; index < options.maxRevokedDeviceIds; index += 1) await revokeOfflinePair();
  const overflow = local.daemon.store.readVault("relay-devices.vault");
  assert.equal(overflow.revokedOverflow, true);
  assert.equal(Object.keys(overflow.revokedDeviceIds).length, 3);
  assert.equal(overflow.revokedDeviceIds[consumed.deviceId], undefined);
  assert.equal(overflow.pendingDeviceRevocations[consumed.deviceId], undefined);
  assert.equal(overflow.revokedDeviceIds[expiring.deviceId], undefined);
  assert.ok(overflow.pendingDeviceRevocations[expiring.deviceId]);
  await assertRevokedDeviceIdRejectedEverywhere(local, leader, expiring.deviceId);

  await local.daemon.close();
  currentTime += 31 * 24 * 60 * 60 * 1000;
  const restarted = await startDaemon(local.directory, options);
  const newCredential = localBootstrap(restarted);
  const restored = restarted.daemon.store.readVault("relay-devices.vault");
  assert.equal(restored.revokedOverflow, true);
  assert.equal(Object.keys(restored.revokedDeviceIds).length, 3);
  for (const cred of [consumed, expiring]) {
    assert.equal(restored.credentials[cred.deviceId], undefined);
    assert.equal(restored.pendingDeviceRevocations[cred.deviceId], undefined);
  }

  const restoredLeader = await connectBrowser(t, restarted, { ...leaderCred, authSeq: leader.welcome.authSeq });
  reportLogin(restoredLeader, cloud, company);
  await mode(restoredLeader, "relay_token", true);

  const [retainedId] = Object.keys(restored.revokedDeviceIds);
  await assertRevokedDeviceIdRejectedEverywhere(restarted, restoredLeader, retainedId);

  const blankBoot = await signedControlCall(restarted, "bootstrap", { extensionId: EXTENSION_ID });
  assert.equal(blankBoot.status, 200);
  assert.equal(blankBoot.json.ok, true);
  assert.match(blankBoot.json.deviceId, /^pl-[a-f0-9-]{36}$/u);
  const blankBrowser = await connectBrowser(t, restarted, blankBoot.json);
  assert.equal(blankBrowser.welcome.deviceId, blankBoot.json.deviceId);

  const blankProfileId = `pl-${randomUUID()}`;
  const rejectedIds = [consumed.deviceId, expiring.deviceId, blankProfileId];
  for (const protoProp of ["constructor", "toString", "hasOwnProperty"]) {
    const protoBoot = await signedControlCall(restarted, "bootstrap", { extensionId: EXTENSION_ID, deviceId: protoProp });
    assert.equal(protoBoot.status, 410);
    assert.equal(protoBoot.json.ok, false);
    assert.equal(protoBoot.json.code, "device_revoked");
  }
  for (const deviceId of rejectedIds) {
    const boot = await signedControlCall(restarted, "bootstrap", { extensionId: EXTENSION_ID, deviceId });
    assert.equal(boot.status, 410);
    assert.equal(boot.json.ok, false);
    assert.equal(boot.json.code, "device_revoked");
    assert.equal(restarted.daemon.store.devices.credentials[deviceId], undefined);

    const requestId = randomUUID();
    restoredLeader.send({ type: TYPE.STATUS_UPDATE, action: "pair-code", requestId });
    const grant = await restoredLeader.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === requestId);
    assert.equal(grant.ok, true);
    const paired = await pair(restarted, { code: grant.code, deviceId });
    assert.equal(paired.status, 200);
    assert.equal(paired.json.ok, true);
    assert.match(paired.json.deviceId, /^pl-[a-f0-9-]{36}$/u);
    assert.ok(!rejectedIds.includes(paired.json.deviceId));
  }

  const knownBoot = await signedControlCall(restarted, "bootstrap", {
    extensionId: EXTENSION_ID,
    deviceId: newCredential.deviceId,
  });
  assert.equal(knownBoot.status, 200);
});

test("P1 #5: cloud-conflict rebind preserves instanceId without letting stale deviceId or mismatched browserId revoke the rebound device", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = { ...scope("p1-5-rebind-match"), edition: "0-6" };
  const token = "plr_p1_5_rebind";
  const account = cloud.addAccount(token, local.info.relayId);

  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company, { browserVendor: "chrome" });
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await Promise.all([
    mode(leader, "relay_token", true),
    until(() => account.streams.size === 1, "P1 #5 SSE stream"),
  ]);

  const original = await pairWithLeader(local, leader);
  const plOld = original.deviceId;
  const instanceId = `inst-${randomUUID()}`;
  account.conflicts.add(plOld);

  const follower = await connectBrowser(t, local, original, { instanceId });
  reportDevice(follower);
  const rebound = await follower.waitFor(TYPE.IDENTITY_REBIND);
  const plNew = rebound.deviceId;
  assert.notEqual(plNew, plOld);
  await waitForRegistration(local, cloud, token, plNew);

  const state = local.daemon.activeByDeviceId.get(plNew).scopeState;
  assert.equal(local.daemon.activeByDeviceId.get(plNew).instanceId, instanceId);

  // 1) Late SSE device.revoked with old deviceId + preserved instanceId MUST NOT revoke plNew.
  cloud.emit(token, "device.revoked", { deviceId: plOld, browserId: instanceId, reason: "device_revoked" });
  await flushSse(cloud, token, state);
  assert.ok(local.daemon.activeByDeviceId.get(plNew), "plNew session must remain active after late plOld revocation");
  assert.ok(local.daemon.store.devices.credentials[plNew], "plNew credential must remain intact");
  assert.equal(follower.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  await completeRelayTask(cloud, token, follower, taskFor(plNew));

  // 2) When target session explicitly records a browserId, SSE device.revoked with plNew + wrong browserId
  //    MUST NOT kill plNew or delete its credential.
  const plNewSession = local.daemon.activeByDeviceId.get(plNew);
  plNewSession.browserId = instanceId;
  cloud.emit(token, "device.revoked", { deviceId: plNew, browserId: "wrong-browser-id", reason: "device_revoked" });
  await flushSse(cloud, token, state);
  assert.ok(local.daemon.activeByDeviceId.get(plNew), "plNew session must survive mismatched browserId");
  assert.ok(local.daemon.store.devices.credentials[plNew], "plNew credential must NOT be deleted by offline fallback");
  assert.equal(local.daemon.store.devices.pendingDeviceRevocations[plNew], undefined);
  assert.equal(follower.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  await ping(follower);

  // 2b) When target session has NO explicit browserId, cloud-assigned browserId UUID still revokes matching deviceId.
  const cloudRowFollower = await connectBrowser(t, local, await pairWithLeader(local, leader));
  reportDevice(cloudRowFollower);
  await waitForRegistration(local, cloud, token, cloudRowFollower.welcome.deviceId);
  cloud.emit(token, "device.revoked", {
    deviceId: cloudRowFollower.welcome.deviceId,
    browserId: `cloud-row-${randomUUID()}`,
    reason: "device_revoked",
  });
  const cloudRowRevoked = await cloudRowFollower.waitFor(TYPE.DEVICE_REVOKED);
  assert.equal(cloudRowRevoked.deviceId, cloudRowFollower.welcome.deviceId);
  assert.deepEqual(await cloudRowFollower.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(local.daemon.store.devices.credentials[cloudRowFollower.welcome.deviceId], undefined);
  assert.ok(local.daemon.activeByDeviceId.get(plNew), "plNew remains unaffected");

  // 3) SSE device.revoked with empty deviceId and matching browserId (instanceId) STILL revokes plNew cleanly.
  cloud.emit(token, "device.revoked", { deviceId: "", browserId: instanceId, reason: "device_revoked" });
  const revoked = await follower.waitFor(TYPE.DEVICE_REVOKED);
  assert.equal(revoked.deviceId, plNew);
  assert.equal(revoked.browserId, instanceId);
  assert.deepEqual(await follower.closed, { code: 1000, reason: "device_revoked" });
  assert.equal(local.daemon.store.devices.credentials[plNew], undefined);
  assert.ok(local.daemon.store.devices.revokedDeviceIds[plNew] > 0);
  await ping(leader);
});

test("P1 #7: isDeviceRevokedResponse handles 503/500/200 and bare 410 in relay_token & leader_proxy; SSE empty/text 401/403 revokes while CGW JSON/302 falls back", testOptions, async (t) => {
  // Part A: relay_token mode — 503/500/200 with DEVICE_REVOKED/device_revoked + bare 410 across poll, report, flow fetch.
  {
    const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    const cloud = await mockCloud(t);
    const company = { ...scope("p1-7-relay-token"), edition: "0-6" };
    const token = "plr_p1_7_relay_token";
    const account = cloud.addAccount(token, local.info.relayId);

    const leader = await connectBrowser(t, local, localBootstrap(local));
    reportLogin(leader, cloud, company, { browserVendor: "chrome" });
    replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
    await Promise.all([
      mode(leader, "relay_token", true),
      until(() => account.streams.size === 1, "P1 #7 Part A SSE"),
    ]);

    const [poll503Cred, report500Cred, flow200Cred, bare410Cred, healthyCred] = await Promise.all([
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
    ]);
    const poll503 = await connectBrowser(t, local, poll503Cred);
    const report500 = await connectBrowser(t, local, report500Cred);
    const flow200 = await connectBrowser(t, local, flow200Cred);
    const bare410 = await connectBrowser(t, local, bare410Cred);
    const healthy = await connectBrowser(t, local, healthyCred);
    for (const b of [poll503, report500, flow200, bare410, healthy]) reportDevice(b);
    await Promise.all([
      waitForRegistration(local, cloud, token, poll503.welcome.deviceId),
      waitForRegistration(local, cloud, token, report500.welcome.deviceId),
      waitForRegistration(local, cloud, token, flow200.welcome.deviceId),
      waitForRegistration(local, cloud, token, bare410.welcome.deviceId),
      waitForRegistration(local, cloud, token, healthy.welcome.deviceId),
    ]);

    const reportLease = taskFor(report500.welcome.deviceId);
    cloud.enqueue(token, reportLease);
    await report500.waitFor(TYPE.TASK_DISPATCH, (m) => m.task?.taskId === reportLease.taskId);

    const overrides = new Map([
      [`${RELAY_ROUTES.poll}:${poll503.welcome.deviceId}`, { status: 503, body: { ok: false, code: "DEVICE_REVOKED" } }],
      [`${RELAY_ROUTES.report(reportLease.taskId)}:${report500.welcome.deviceId}`, { status: 500, body: { ok: false, code: "device_revoked" } }],
      [`/api/pagelens/relays/flows/keys:${flow200.welcome.deviceId}`, { status: 200, body: { ok: false, code: "DEVICE_REVOKED" } }],
      [`${RELAY_ROUTES.poll}:${bare410.welcome.deviceId}`, { status: 410, body: {} }],
    ]);
    account.beforeRequest = (entry, _incoming, outgoing) => {
      const hit = overrides.get(`${entry.path}:${entry.body?.deviceId}`);
      if (!hit) return false;
      sendJson(outgoing, hit.status, hit.body);
      return true;
    };

    cloud.emit(token, "task.available", { targetDeviceId: poll503.welcome.deviceId });
    await poll503.waitFor(TYPE.DEVICE_REVOKED);
    assert.deepEqual(await poll503.closed, { code: 1000, reason: "device_revoked" });

    const reportReqId = randomUUID();
    report500.send({
      type: TYPE.TASK_REPORT,
      requestId: reportReqId,
      taskId: reportLease.taskId,
      body: { leaseToken: reportLease.leaseToken, status: "succeeded", result: { ok: true } },
    });
    const [reportReply] = await Promise.all([
      report500.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === reportReqId),
      report500.waitFor(TYPE.DEVICE_REVOKED),
    ]);
    assert.equal(reportReply.status, 500);
    assert.deepEqual(await report500.closed, { code: 1000, reason: "device_revoked" });

    const flowReqId = randomUUID();
    flow200.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: flowReqId, body: { flowId: "web-page-collector" } });
    const [flowReply] = await Promise.all([
      flow200.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === flowReqId),
      flow200.waitFor(TYPE.DEVICE_REVOKED),
    ]);
    assert.equal(flowReply.status, 200);
    assert.deepEqual(await flow200.closed, { code: 1000, reason: "device_revoked" });

    cloud.emit(token, "task.available", { targetDeviceId: bare410.welcome.deviceId });
    await bare410.waitFor(TYPE.DEVICE_REVOKED);
    assert.deepEqual(await bare410.closed, { code: 1000, reason: "device_revoked" });

    // Healthy sibling and scope vault remain intact.
    assert.equal(healthy.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
    assert.equal(account.streams.size, 1);
    await completeRelayTask(cloud, token, healthy);
  }

  // Part B: leader_proxy mode — 503/500/200 with verifiedScope: null + bare 410 all revoke target cleanly without demoting Leader.
  {
    const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    const cloud = await mockCloud(t);
    const company = { ...scope("p1-7-leader-proxy"), edition: "0-6" };
    const proxyOverrides = new Map();
    const proxyQueue = new Map();

    const leader = await connectBrowser(t, local, localBootstrap(local));
    leader.ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== TYPE.UPSTREAM_FETCH || msg.path === IDENTITY_PATH) return;
      const devId = msg.body?.deviceId;
      const hit = proxyOverrides.get(`${msg.path}:${devId}`);
      if (hit) {
        leader.send({
          type: TYPE.UPSTREAM_RESPONSE,
          requestId: msg.requestId,
          status: hit.status,
          verifiedScope: null,
          body: hit.body,
        });
        return;
      }
      const task = msg.path === FLOW_TASK_ROUTES.poll ? proxyQueue.get(devId) : undefined;
      if (task) proxyQueue.delete(devId);
      leader.send({
        type: TYPE.UPSTREAM_RESPONSE,
        requestId: msg.requestId,
        status: 200,
        verifiedScope: company,
        body: msg.path === FLOW_TASK_ROUTES.poll ? { ok: true, task: task ?? null } : { ok: true },
      });
    });

    reportLogin(leader, cloud, company, { browserVendor: "chrome" });
    const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
    leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
    await mode(leader, "leader_proxy", true);

    const [p503Cred, r500Cred, f200Cred, b410Cred, okCred] = await Promise.all([
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
      pairWithLeader(local, leader),
    ]);
    const p503 = await connectBrowser(t, local, p503Cred);
    const r500 = await connectBrowser(t, local, r500Cred);
    const f200 = await connectBrowser(t, local, f200Cred);
    const b410 = await connectBrowser(t, local, b410Cred);
    const okSib = await connectBrowser(t, local, okCred);
    for (const b of [p503, r500, f200, b410, okSib]) reportDevice(b);
    await Promise.all([
      mode(p503, "leader_proxy", false),
      mode(r500, "leader_proxy", false),
      mode(f200, "leader_proxy", false),
      mode(b410, "leader_proxy", false),
      mode(okSib, "leader_proxy", false),
    ]);
    await until(
      () => [p503, r500, f200, b410, okSib].every((b) => !local.daemon.activeByDeviceId.get(b.welcome.deviceId)?.polling),
      "initial proxy polls settled",
    );

    const rLease = taskFor(r500.welcome.deviceId);
    proxyQueue.set(rLease.targetDeviceId, rLease);
    local.daemon.pollSession(local.daemon.activeByDeviceId.get(r500.welcome.deviceId));
    await r500.waitFor(TYPE.TASK_DISPATCH, (m) => m.task?.taskId === rLease.taskId);

    proxyOverrides.set(`${FLOW_TASK_ROUTES.poll}:${p503.welcome.deviceId}`, { status: 503, body: { ok: false, code: "DEVICE_REVOKED" } });
    proxyOverrides.set(`${FLOW_TASK_ROUTES.report(rLease.taskId)}:${r500.welcome.deviceId}`, { status: 500, body: { ok: false, code: "device_revoked" } });
    const wrappedRevocation = { ok: true, data: { code: "DEVICE_REVOKED" } };
    proxyOverrides.set(`/api/pagelens/flows/keys:${f200.welcome.deviceId}`, { status: 200, body: wrappedRevocation });
    proxyOverrides.set(`${FLOW_TASK_ROUTES.poll}:${b410.welcome.deviceId}`, { status: 410, body: {} });

    local.daemon.pollSession(local.daemon.activeByDeviceId.get(p503.welcome.deviceId));
    await p503.waitFor(TYPE.DEVICE_REVOKED);
    assert.deepEqual(await p503.closed, { code: 1000, reason: "device_revoked" });

    const rReqId = randomUUID();
    r500.send({
      type: TYPE.TASK_REPORT,
      requestId: rReqId,
      taskId: rLease.taskId,
      body: { leaseToken: rLease.leaseToken, status: "succeeded", result: { ok: true } },
    });
    const [rReply] = await Promise.all([
      r500.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === rReqId),
      r500.waitFor(TYPE.DEVICE_REVOKED),
    ]);
    assert.equal(rReply.status, 500);
    assert.deepEqual(await r500.closed, { code: 1000, reason: "device_revoked" });

    const fReqId = randomUUID();
    f200.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: fReqId });
    const [fReply] = await Promise.all([
      f200.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === fReqId),
      f200.waitFor(TYPE.DEVICE_REVOKED),
    ]);
    assert.equal(fReply.status, 200);
    assert.deepEqual(fReply.body, wrappedRevocation);
    assert.deepEqual(await f200.closed, { code: 1000, reason: "device_revoked" });

    local.daemon.pollSession(local.daemon.activeByDeviceId.get(b410.welcome.deviceId));
    await b410.waitFor(TYPE.DEVICE_REVOKED);
    assert.deepEqual(await b410.closed, { code: 1000, reason: "device_revoked" });

    const leaderSession = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
    assert.equal(leaderSession.loggedIn, true);
    assert.equal(leaderSession.scopeState.leader, leaderSession);
    assert.equal(okSib.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
    await ping(okSib);
  }

  // Part C: openStream() SSE empty/plain-text 401 & 403 revoke scope with zero leader_proxy fallback,
  // while CGW JSON 401, JSON 403, and 302 redirect still fall back to leader_proxy.
  const sseRevokeCases = [
    { label: "empty 401", denial: { status: 401, headers: { "content-type": "text/plain" }, body: "" }, expectedReason: "relay_unauthorized" },
    { label: "plain-text 401", denial: { status: 401, headers: { "content-type": "text/plain" }, body: "Unauthorized" }, expectedReason: "relay_unauthorized" },
    { label: "empty 403", denial: { status: 403, headers: { "content-type": "text/plain" }, body: "" }, expectedReason: "relay_revoked" },
    { label: "plain-text 403", denial: { status: 403, headers: { "content-type": "text/plain" }, body: "Forbidden" }, expectedReason: "relay_revoked" },
  ];
  for (const sseCase of sseRevokeCases) {
    let currentTime = Date.now();
    const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    const cloud = await mockCloud(t);
    const company = { ...scope(`p1-7-sse-${sseCase.label.replace(/\s+/g, "-")}`), edition: "0-6" };
    const token = `plr_p1_7_${randomUUID().slice(0, 8)}`;
    const account = cloud.addAccount(token, local.info.relayId);

    const leader = await connectBrowser(t, local, localBootstrap(local));
    reportLogin(leader, cloud, company, { browserVendor: "chrome" });
    replyToMintAt(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company, currentTime + 600_000);
    await Promise.all([
      mode(leader, "relay_token", true),
      until(() => account.streams.size === 1, `${sseCase.label} initial SSE`),
    ]);
    const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
    reportDevice(follower);
    await mode(follower, "relay_token", false);

    const state = local.daemon.activeByDeviceId.get(leader.welcome.deviceId).scopeState;
    const vaults = scopeVaultNames(cloud.baseUrl, company);
    assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), true);

    account.denials.set(RELAY_ROUTES.stream, sseCase.denial);
    for (const stream of account.streams) stream.end();
    await until(() => account.streams.size === 0 && !state.stream, `${sseCase.label} old SSE dropped`);
    currentTime += 5_000;
    local.daemon.tick();

    await Promise.all([
      leader.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === sseCase.expectedReason),
      follower.waitFor(TYPE.RELAY_REVOKED, (m) => m.reason === sseCase.expectedReason),
    ]);
    assert.deepEqual(await leader.closed, { code: 1000, reason: "relay_revoked" });
    assert.deepEqual(await follower.closed, { code: 1000, reason: "relay_revoked" });
    assert.equal(fs.existsSync(join(local.privateDir, vaults.canonical)), false, `${sseCase.label} must delete vault`);
    assert.equal(
      leader.messages.some((m) => m.type === TYPE.STATUS_UPDATE && m.mode === "leader_proxy"),
      false,
      `${sseCase.label} must NOT fall back to leader_proxy`,
    );
    assert.equal(
      follower.messages.some((m) => m.type === TYPE.STATUS_UPDATE && m.mode === "leader_proxy"),
      false,
      `${sseCase.label} follower must NOT enter leader_proxy`,
    );
  }

  const sseFallbackCases = [
    { label: "CGW JSON 401 _local_user_info", denial: { status: 401, body: { ok: false, code: "_local_user_info" } } },
    { label: "CGW JSON 403 { ok: false }", denial: { status: 403, body: { ok: false } } },
    { label: "302 redirect", denial: { status: 302, headers: { "content-type": "text/html", location: "/login" }, body: "<html>Login</html>" } },
  ];
  for (const fbCase of sseFallbackCases) {
    let currentTime = Date.now();
    const local = await fixture(t, { now: () => currentTime, pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    const cloud = await mockCloud(t);
    const company = { ...scope(`p1-7-fb-${randomUUID().slice(0, 6)}`), edition: "0-6" };
    const token = `plr_p1_7_fb_${randomUUID().slice(0, 8)}`;
    const account = cloud.addAccount(token, local.info.relayId);

    const leader = await connectBrowser(t, local, localBootstrap(local));
    proxyResponses(leader, company, new Map());
    reportLogin(leader, cloud, company, { browserVendor: "chrome" });
    replyToMintAt(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company, currentTime + 600_000);
    await Promise.all([
      mode(leader, "relay_token", true),
      until(() => account.streams.size === 1, `${fbCase.label} initial SSE`),
    ]);
    const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
    reportDevice(follower);
    await mode(follower, "relay_token", false);

    const state = local.daemon.activeByDeviceId.get(leader.welcome.deviceId).scopeState;
    account.denials.set(RELAY_ROUTES.stream, fbCase.denial);
    for (const stream of account.streams) stream.end();
    await until(() => account.streams.size === 0 && !state.stream, `${fbCase.label} old SSE dropped`);
    currentTime += 5_000;
    local.daemon.tick();

    await Promise.all([
      mode(leader, "leader_proxy", true),
      mode(follower, "leader_proxy", false),
    ]);
    assert.equal(leader.messages.some((m) => m.type === TYPE.RELAY_REVOKED), false, `${fbCase.label} must NOT revoke`);
    assert.equal(follower.messages.some((m) => m.type === TYPE.RELAY_REVOKED), false, `${fbCase.label} must NOT revoke follower`);
  }
});

test("P1 #9: Scenario A revokeScope preserves offline pre-upgrade nativeBootstrap credentials without lastScopeKey", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const scopeA = { ...scope("p1-9-scope-a"), edition: "0-6" };
  const scopeB = { ...scope("p1-9-scope-b"), edition: "0-6" };
  const tokenA = "plr_p1_9_token_a";
  const tokenB = "plr_p1_9_token_b";
  const accountA = cloud.addAccount(tokenA, local.info.relayId);
  const accountB = cloud.addAccount(tokenB, local.info.relayId);

  const leaderA = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leaderA, cloud, scopeA, { browserVendor: "chrome" });
  replyToMint(leaderA, await leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA, scopeA);
  await Promise.all([
    mode(leaderA, "relay_token", true),
    until(() => accountA.streams.size === 1, "P1 #9 scopeA SSE"),
  ]);

  const followerACred = await pairWithLeader(local, leaderA);
  const followerA = await connectBrowser(t, local, followerACred);
  reportDevice(followerA);
  await Promise.all([
    mode(followerA, "relay_token", false),
    waitForRegistration(local, cloud, tokenA, followerACred.deviceId),
  ]);

  // Positive control: an offline nativeBootstrap device that HAS lastScopeKey === scopeA.
  const offlineNativeACred = localBootstrap(local);
  const offlineNativeA = await connectBrowser(t, local, offlineNativeACred);
  reportLogin(offlineNativeA, cloud, scopeA, { browserVendor: "adspower" });
  await until(
    () => Boolean(local.daemon.store.devices.credentials[offlineNativeACred.deviceId]?.lastScopeKey),
    "offlineNativeA lastScopeKey persisted",
  );
  await offlineNativeA.disconnect();
  await until(() => !local.daemon.activeByDeviceId.has(offlineNativeACred.deviceId), "offlineNativeA departed");

  // Seed an offline pre-upgrade nativeBootstrap credential for scopeB WITHOUT lastScopeKey, while scopeB has NO active scope in memory.
  const preUpgradeCredB = {
    deviceId: `pl-${randomUUID()}`,
    browserToken: randomBytes(32).toString("base64url"),
    authSeq: 1,
  };
  const currentDevices = local.daemon.store.devices;
  local.daemon.store.saveDevices({
    ...currentDevices,
    credentials: {
      ...currentDevices.credentials,
      [preUpgradeCredB.deviceId]: {
        browserToken: preUpgradeCredB.browserToken,
        confirmedAuthSeq: 1,
        extensionId: EXTENSION_ID,
        nativeBootstrap: true,
      },
    },
  });
  const preVault = local.daemon.store.readVault("relay-devices.vault");
  assert.equal(preVault.credentials[preUpgradeCredB.deviceId].nativeBootstrap, true);
  assert.equal(preVault.credentials[preUpgradeCredB.deviceId].lastScopeKey, undefined);
  assert.equal(local.daemon.lastScopeByDeviceId.has(preUpgradeCredB.deviceId), false);
  assert.equal(local.daemon.scopes.size, 1, "scopeB must have no active scope in memory before revocation");

  const vaultsA = scopeVaultNames(cloud.baseUrl, scopeA);
  local.daemon.store.writeVault(vaultsA.legacy, {
    scope: scopeA, baseUrl: cloud.baseUrl, relayToken: tokenA, expiresAt: Date.now() + 60_000,
  });

  // Trigger Scenario A revokeScope(scopeA).
  cloud.emit(tokenA, "relay.revoked", { relayId: local.info.relayId, reason: "relay_revoked" });
  await Promise.all([
    leaderA.waitFor(TYPE.RELAY_REVOKED),
    followerA.waitFor(TYPE.RELAY_REVOKED),
    until(() => accountA.streams.size === 0, "scopeA SSE closed"),
  ]);
  assert.deepEqual(await leaderA.closed, { code: 1000, reason: "relay_revoked" });
  assert.deepEqual(await followerA.closed, { code: 1000, reason: "relay_revoked" });

  // scopeA vaults and scopeA devices (including offlineNativeA) must be deleted.
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), false);
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.legacy)), false);
  const postVault = local.daemon.store.readVault("relay-devices.vault");
  assert.equal(postVault.credentials[leaderA.welcome.deviceId], undefined);
  assert.equal(postVault.credentials[followerACred.deviceId], undefined);
  assert.equal(postVault.credentials[offlineNativeACred.deviceId], undefined);
  assert.ok(postVault.pendingDeviceRevocations[offlineNativeACred.deviceId]);
  assert.ok(postVault.revokedDeviceIds[offlineNativeACred.deviceId] > 0);

  // Pre-upgrade offline scopeB credential MUST remain untouched and NOT revoked.
  assert.ok(postVault.credentials[preUpgradeCredB.deviceId], "pre-upgrade offline scopeB credential must NOT be deleted");
  assert.equal(postVault.pendingDeviceRevocations[preUpgradeCredB.deviceId], undefined);
  assert.equal(postVault.revokedDeviceIds[preUpgradeCredB.deviceId], undefined);

  // scopeB wakes up, authenticates cleanly, and operates normally.
  const browserB = await connectBrowser(t, local, preUpgradeCredB);
  assert.equal(browserB.welcome.deviceId, preUpgradeCredB.deviceId);
  assert.equal(browserB.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);
  reportLogin(browserB, cloud, scopeB, { browserVendor: "chrome" });
  replyToMint(browserB, await browserB.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenB, scopeB);
  await Promise.all([
    mode(browserB, "relay_token", true),
    until(() => accountB.streams.size === 1, "scopeB SSE opened after wakeup"),
    waitForRegistration(local, cloud, tokenB, preUpgradeCredB.deviceId),
  ]);
  await completeRelayTask(cloud, tokenB, browserB);
});

test("P1 #10: temporarily logged-out online nativeBootstrap sibling preserves lastScopeKey and shared vault until switching accounts", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const scopeA = { ...scope("p1-10-scope-a"), edition: "0-6" };
  const scopeB = { ...scope("p1-10-scope-b"), edition: "0-6" };
  const tokenA = "plr_p1_10_token_a";
  const tokenB = "plr_p1_10_token_b";
  const accountA = cloud.addAccount(tokenA, local.info.relayId);
  const accountB = cloud.addAccount(tokenB, local.info.relayId);

  const scopeKeyA = JSON.stringify([cloud.baseUrl, [scopeA.tenantId, scopeA.userId, scopeA.identify].join("|")]);
  const scopeKeyB = JSON.stringify([cloud.baseUrl, [scopeB.tenantId, scopeB.userId, scopeB.identify].join("|")]);
  const vaultsA = scopeVaultNames(cloud.baseUrl, scopeA);
  const vaultsB = scopeVaultNames(cloud.baseUrl, scopeB);

  const credA1 = localBootstrap(local);
  const devA1 = await connectBrowser(t, local, credA1);
  reportLogin(devA1, cloud, scopeA, { browserVendor: "chrome" });
  replyToMint(devA1, await devA1.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA, scopeA);
  await Promise.all([
    mode(devA1, "relay_token", true),
    until(() => accountA.streams.size === 1, "P1 #10 scopeA SSE"),
  ]);

  // Connect online nativeBootstrap sibling B with a switchable identity responder.
  const credB = localBootstrap(local);
  const devB = await connectBrowser(t, local, credB);
  const seenBIdentity = new Set();
  async function loginDevB(targetScope) {
    sendLoginReport(devB, cloud, targetScope, { browserVendor: "adspower" });
    const idFetch = await devB.waitFor(
      TYPE.UPSTREAM_FETCH,
      (m) => m.path === IDENTITY_PATH && !seenBIdentity.has(m.requestId),
    );
    seenBIdentity.add(idFetch.requestId);
    replyToIdentity(devB, idFetch, targetScope);
  }

  await loginDevB(scopeA);
  await until(
    () => local.daemon.store.devices.credentials[credB.deviceId]?.lastScopeKey === scopeKeyA
      && local.daemon.activeByDeviceId.get(credB.deviceId)?.loggedIn === true,
    "devB verified on scopeA",
  );

  // devB temporarily logs out of gateway while keeping its WS open (without switching accounts).
  const logoutReq1 = randomUUID();
  devB.send({ type: TYPE.AUTH_REPORT, requestId: logoutReq1, loggedIn: false });
  const logoutStatus1 = await devB.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === logoutReq1);
  assert.equal(logoutStatus1.mode, "waiting");
  assert.equal(local.daemon.activeByDeviceId.get(credB.deviceId)?.scopeState, null);

  // record.lastScopeKey must be preserved and hasHealthySiblingCredentials must be true.
  assert.equal(local.daemon.store.devices.credentials[credB.deviceId]?.lastScopeKey, scopeKeyA);
  assert.equal(local.daemon.store.readVault("relay-devices.vault").credentials[credB.deviceId]?.lastScopeKey, scopeKeyA);
  assert.equal(local.daemon.hasHealthySiblingCredentials(scopeKeyA, credA1.deviceId), true);

  // Unregistering devA1 (clearVaultIfLast: true) must preserve scopeA's shared vault (vaultCleared: false, remainingSiblings: 1).
  const unregA1Id = randomUUID();
  devA1.send({ type: TYPE.UNREGISTER_DEVICE, requestId: unregA1Id, clearVaultIfLast: true });
  const unregA1Ack = await devA1.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === unregA1Id);
  assert.equal(unregA1Ack.status, 200);
  assert.deepEqual(unregA1Ack.body, { ok: true, unregistered: true, vaultCleared: false, remainingSiblings: 1 });
  assert.deepEqual(await devA1.closed, { code: 1000, reason: "device_unregistered" });
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), true, "scopeA vault must be preserved for logged-out sibling B");
  assert.equal(local.daemon.store.readVault(vaultsA.canonical).relayToken, tokenA);

  // Re-attach a new scopeA device devA2 so we can test cleanup once devB moves to a different account.
  const credA2 = localBootstrap(local);
  const devA2 = await connectBrowser(t, local, credA2);
  reportLogin(devA2, cloud, scopeA, { browserVendor: "chrome" });
  await Promise.all([
    mode(devA2, "relay_token", true),
    until(() => accountA.streams.size === 1, "scopeA SSE resumed with preserved tokenA"),
  ]);

  // devB verifies login on a DIFFERENT account (scopeB) and then logs out of scopeB.
  await loginDevB(scopeB);
  replyToMint(devB, await devB.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenB, scopeB);
  await Promise.all([
    mode(devB, "relay_token", true),
    until(() => accountB.streams.size === 1, "scopeB SSE opened"),
    until(() => local.daemon.store.devices.credentials[credB.deviceId]?.lastScopeKey === scopeKeyB, "devB lastScopeKey updated to scopeB"),
  ]);

  const logoutReq2 = randomUUID();
  devB.send({ type: TYPE.AUTH_REPORT, requestId: logoutReq2, loggedIn: false });
  const logoutStatus2 = await devB.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === logoutReq2);
  assert.equal(logoutStatus2.mode, "waiting");
  assert.equal(local.daemon.store.devices.credentials[credB.deviceId]?.lastScopeKey, scopeKeyB);
  assert.equal(local.daemon.hasHealthySiblingCredentials(scopeKeyA, credA2.deviceId), false);

  // Now unregistering the last scopeA device (devA2) DOES delete scopeA's vault while leaving scopeB's vault intact.
  const unregA2Id = randomUUID();
  devA2.send({ type: TYPE.UNREGISTER_DEVICE, requestId: unregA2Id, clearVaultIfLast: true });
  const unregA2Ack = await devA2.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === unregA2Id);
  assert.equal(unregA2Ack.status, 200);
  assert.deepEqual(unregA2Ack.body, { ok: true, unregistered: true, vaultCleared: true, remainingSiblings: 0 });
  assert.deepEqual(await devA2.closed, { code: 1000, reason: "device_unregistered" });
  await until(() => accountA.streams.size === 0, "scopeA SSE closed");
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), false, "scopeA vault must be deleted once no scopeA siblings remain");
  assert.equal(local.daemon.scopes.has(scopeKeyA), false);
  assert.equal(fs.existsSync(join(local.privateDir, vaultsB.canonical)), true, "scopeB vault must remain preserved for devB");
  await ping(devB);
});

test("P1 #11: offline unregisterRelay queues with 0o600 + PAGELENS_RELAY_PRIVATE_DIR fallback and daemon drains before SSE/poll while rejecting forged entries", testOptions, async (t) => {
  const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const scopeA = { ...scope("p1-11-scope-a"), edition: "0-6" };
  const scopeB = { ...scope("p1-11-scope-b"), edition: "0-6" };
  const tokenA = "plr_p1_11_token_a";
  const tokenB = "plr_p1_11_token_b";
  const accountA = cloud.addAccount(tokenA, local.info.relayId);
  const accountB = cloud.addAccount(tokenB, local.info.relayId);

  const credA = localBootstrap(local);
  const leaderA = await connectBrowser(t, local, credA);
  const seqA = leaderA.welcome.authSeq;
  reportLogin(leaderA, cloud, scopeA, { browserVendor: "chrome" });
  replyToMint(leaderA, await leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA, scopeA);

  const credC = localBootstrap(local);
  const leaderC = await connectBrowser(t, local, credC);
  const seqC = leaderC.welcome.authSeq;
  reportLogin(leaderC, cloud, scopeB, { browserVendor: "chrome" });
  replyToMint(leaderC, await leaderC.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenB, scopeB);

  await Promise.all([
    mode(leaderA, "relay_token", true),
    mode(leaderC, "relay_token", true),
    until(() => accountA.streams.size === 1 && accountB.streams.size === 1, "both P1 #11 scopes active"),
  ]);

  const vaultsA = scopeVaultNames(cloud.baseUrl, scopeA);
  const vaultsB = scopeVaultNames(cloud.baseUrl, scopeB);
  const scopeKeyA = JSON.stringify([cloud.baseUrl, [scopeA.tenantId, scopeA.userId, scopeA.identify].join("|")]);
  local.daemon.store.writeVault(vaultsA.legacy, {
    scope: scopeA, baseUrl: cloud.baseUrl, relayToken: tokenA, expiresAt: Date.now() + 60_000,
  });
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), true);
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.legacy)), true);
  assert.equal(fs.existsSync(join(local.privateDir, vaultsB.canonical)), true);

  // Stop the daemon completely while scopeA and scopeB have valid vaults.
  await local.daemon.close();
  await until(() => accountA.streams.size === 0 && accountB.streams.size === 0, "daemon stopped cleanly");

  // Enqueue offline unregister using PAGELENS_RELAY_PRIVATE_DIR env fallback (omitting opts.privateDir & opts.home).
  let spawnCalls = 0;
  const spawnImpl = () => {
    spawnCalls += 1;
    throw new Error("must not spawn relay daemon on offline unregister");
  };
  const queueFile = join(local.privateDir, "relay-pending-unregisters.json");
  const prevPrivateDirEnv = process.env.PAGELENS_RELAY_PRIVATE_DIR;
  process.env.PAGELENS_RELAY_PRIVATE_DIR = local.privateDir;
  try {
    const queuedA = await unregisterRelay(
      {
        deviceId: credA.deviceId,
        proof: await hmacSha256Hex(credA.browserToken, `unregister:${credA.deviceId}`),
        clearVaultIfLast: true,
      },
      { callerExtensionId: EXTENSION_ID, spawnImpl },
    );
    assert.equal(queuedA.ok, true);
    assert.equal(queuedA.daemonRunning, false);
    assert.equal(queuedA.unregistered, false);
    assert.equal(queuedA.pendingQueued, true);
    assert.equal(spawnCalls, 0);

    // Sibling profile trying to clobber A's valid queued entry with a forged proof MUST NOT overwrite A's valid entry.
    const clobberA = await unregisterRelay(
      {
        deviceId: credA.deviceId,
        proof: "0".repeat(64),
        clearVaultIfLast: true,
      },
      { callerExtensionId: EXTENSION_ID, spawnImpl },
    );
    assert.equal(clobberA.ok, true);
    assert.equal(clobberA.pendingQueued, true);
    assert.equal(spawnCalls, 0);

    // Enqueue a forged wrong-proof entry targeting scopeB's device C.
    const queuedForgedC = await unregisterRelay(
      {
        deviceId: credC.deviceId,
        proof: await hmacSha256Hex(credA.browserToken, `unregister:${credC.deviceId}`),
        clearVaultIfLast: true,
      },
      { callerExtensionId: EXTENSION_ID, spawnImpl },
    );
    assert.equal(queuedForgedC.ok, true);
    assert.equal(queuedForgedC.daemonRunning, false);
    assert.equal(queuedForgedC.unregistered, false);
    assert.equal(queuedForgedC.pendingQueued, true);
    assert.equal(spawnCalls, 0);
  } finally {
    if (prevPrivateDirEnv === undefined) delete process.env.PAGELENS_RELAY_PRIVATE_DIR;
    else process.env.PAGELENS_RELAY_PRIVATE_DIR = prevPrivateDirEnv;
  }

  // Verify relay-pending-unregisters.json exists with mode 0o600 and preserved A's valid proof alongside forged attempts.
  assert.equal(fs.existsSync(queueFile), true);
  await assertPrivate(queueFile);
  const queuedEntries = JSON.parse(await readFile(queueFile, "utf8"));
  assert.equal(queuedEntries.length, 3);
  assert.equal(queuedEntries.filter((e) => e.deviceId === credA.deviceId).length, 2);
  assert.equal(queuedEntries.filter((e) => e.deviceId === credC.deviceId).length, 1);

  // Restart daemon on the same privateDir -> drainPendingUnregisters() runs BEFORE SSE/poll.
  const requestsBeforeRestart = cloud.requests.length;
  const restarted = await startDaemon(local.directory, {
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  });

  // Pending file and any draining files must be cleared; scopeA credential & vaults deleted; ZERO requests for scopeA.
  assert.equal(fs.existsSync(queueFile), false, "relay-pending-unregisters.json must be cleared after drain");
  assert.equal(
    (await readdir(local.privateDir)).some((name) => name.startsWith("relay-pending-unregisters")),
    false,
    "no draining files may remain",
  );
  assert.equal(restarted.daemon.store.devices.credentials[credA.deviceId], undefined);
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.canonical)), false);
  assert.equal(fs.existsSync(join(local.privateDir, vaultsA.legacy)), false);
  assert.equal(restarted.daemon.scopes.has(scopeKeyA), false);

  // Attempting to reconnect credA fails auth, and ZERO SSE/poll requests are ever made for tokenA.
  const rejectedA = await openBrowser(t, restarted.wsUrl);
  await authenticate(rejectedA, { ...credA, authSeq: seqA });
  assert.deepEqual(await rejectedA.closed, { code: 1008, reason: "auth_failed" });
  assert.equal(accountA.streams.size, 0);
  assert.equal(
    cloud.requests.slice(requestsBeforeRestart).filter((r) => r.token === tokenA).length,
    0,
    "ZERO SSE/poll requests must be made for drained scopeA",
  );

  // Forged entry targeting scopeB's device C must have been rejected safely: device C and vaultB remain intact.
  assert.ok(restarted.daemon.store.devices.credentials[credC.deviceId], "device C credential must remain intact");
  assert.equal(fs.existsSync(join(local.privateDir, vaultsB.canonical)), true);
  assert.equal(restarted.daemon.store.readVault(vaultsB.canonical).relayToken, tokenB);
  const restoredC = await connectBrowser(t, restarted, { ...credC, authSeq: seqC });
  reportLogin(restoredC, cloud, scopeB, { browserVendor: "chrome" });
  await Promise.all([
    mode(restoredC, "relay_token", true),
    until(() => accountB.streams.size === 1, "scopeB SSE resumed for intact device C"),
    waitForRegistration(restarted, cloud, tokenB, credC.deviceId, requestsBeforeRestart),
  ]);
  await completeRelayTask(cloud, tokenB, restoredC);
});

test("R2 P1 #11: offline host reports an unwritten ninth proof as pending_queue_full", testOptions, async (t) => {
  const { privateDir } = await tempPrivateDir(t);
  const deviceId = `pl-${randomUUID()}`;
  const proofs = Array.from({ length: 9 }, () => randomBytes(32).toString("hex"));
  const enqueue = (proof) => unregisterRelay({ deviceId, proof }, { privateDir, callerExtensionId: EXTENSION_ID });

  for (const proof of proofs.slice(0, 8)) {
    const queued = await enqueue(proof);
    assert.equal(queued.ok, true);
    assert.equal(queued.pendingQueued, true);
  }

  const queueFile = join(privateDir, "relay-pending-unregisters.json");
  const filledQueue = await readFile(queueFile, "utf8");
  assert.deepEqual(JSON.parse(filledQueue).map((entry) => entry.proof), proofs.slice(0, 8));
  const denied = await enqueue(proofs[8]);
  assert.equal(denied.ok, false);
  assert.equal(denied.daemonRunning, false);
  assert.equal(denied.unregistered, false);
  assert.equal(denied.pendingQueued, false);
  assert.equal(denied.code, "pending_queue_full");
  assert.equal(await readFile(queueFile, "utf8"), filledQueue);

  const alreadyQueued = await enqueue(proofs[0]);
  assert.equal(alreadyQueued.ok, true);
  assert.equal(alreadyQueued.pendingQueued, true);
  assert.equal(JSON.parse(await readFile(queueFile, "utf8")).length, 8);
});

test("R2 P1 #11: failed device-vault write requeues a valid proof and drops an invalid proof", testOptions, async (t) => {
  const local = await fixture(t);
  const credential = localBootstrap(local);
  const queueFile = join(local.privateDir, "relay-pending-unregisters.json");
  const valid = {
    extensionId: EXTENSION_ID,
    deviceId: credential.deviceId,
    proof: await hmacSha256Hex(credential.browserToken, `unregister:${credential.deviceId}`),
    clearVaultIfLast: true,
    queuedAt: Date.now(),
  };
  const invalid = { ...valid, proof: randomBytes(32).toString("hex") };
  fs.writeFileSync(queueFile, JSON.stringify([valid, invalid]), { mode: 0o600 });

  const store = local.daemon.store;
  const failure = Object.assign(new Error("test device-vault write failed"), { code: "EIO" });
  const write = t.mock.method(store, "saveDevices", () => { throw failure; });
  try {
    local.daemon.drainPendingUnregisters();
    assert.equal(write.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, "utf8")), [valid]);
    await assertPrivate(queueFile);
    assert.ok(store.readVault("relay-devices.vault").credentials[credential.deviceId]);
  } finally {
    write.mock.restore();
  }

  local.daemon.drainPendingUnregisters();
  assert.equal(store.readVault("relay-devices.vault").credentials[credential.deviceId], undefined);
  assert.equal((await readdir(local.privateDir)).some((name) => name.startsWith("relay-pending-unregisters")), false);
});

test("R2 P1 #11: final-device unregister stays queued when the scope vault cannot be cleared", testOptions, async (t) => {
  const local = await fixture(t);
  const cloud = await mockCloud(t);
  const company = scope("r2-p1-queued-vault-cleanup");
  const token = "plr_r2_p1_queued_vault_cleanup";
  cloud.addAccount(token, local.info.relayId);
  const credential = localBootstrap(local);
  const browser = await connectBrowser(t, local, credential);
  reportLogin(browser, cloud, company);
  replyToMint(browser, await browser.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await mode(browser, "relay_token", true);
  await browser.disconnect();
  await until(() => !local.daemon.activeByDeviceId.has(credential.deviceId), "last scope device offline");

  const queueFile = join(local.privateDir, "relay-pending-unregisters.json");
  const queued = {
    extensionId: EXTENSION_ID,
    deviceId: credential.deviceId,
    proof: await hmacSha256Hex(credential.browserToken, `unregister:${credential.deviceId}`),
    clearVaultIfLast: true,
    queuedAt: Date.now(),
  };
  fs.writeFileSync(queueFile, JSON.stringify([queued]), { mode: 0o600 });

  const store = local.daemon.store;
  const name = scopeVaultNames(cloud.baseUrl, company).canonical;
  const vaultFile = join(local.privateDir, name);
  const failure = Object.assign(new Error("test scope-vault cleanup failed"), { code: "EIO" });
  const removeFile = fs.rmSync;
  const writeVault = store.writeVault.bind(store);
  const remove = t.mock.method(fs, "rmSync", (path, ...options) => {
    if (path === vaultFile) throw failure;
    return removeFile(path, ...options);
  });
  const write = t.mock.method(store, "writeVault", (target, value) => {
    if (target === name) throw failure;
    return writeVault(target, value);
  });
  try {
    local.daemon.drainPendingUnregisters();
    assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, "utf8")), [queued]);
    assert.equal(store.readVault(name).relayToken, token);
    assert.ok(store.readVault("relay-devices.vault").credentials[credential.deviceId]);
  } finally {
    remove.mock.restore();
    write.mock.restore();
  }

  local.daemon.drainPendingUnregisters();
  assert.equal(store.readVault("relay-devices.vault").credentials[credential.deviceId], undefined);
  assert.equal(fs.existsSync(vaultFile), false);
  assert.equal(fs.existsSync(queueFile), false);
});

test("R3: SSE scope revocation stops requests and closes verified sessions despite ENOSPC", testOptions, async (t) => {
  const local = await fixture(t, { upstreamTimeoutMs: 15_000, pollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("r3-revoke-scope-enospc");
  const token = "plr_r3_scope_enospc";
  const account = cloud.addAccount(token, local.info.relayId);
  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  await mode(leader, "relay_token", true);
  await until(() => account.streams.size === 1, "active SSE before revocation");

  const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
  reportDevice(follower);
  await waitForRegistration(local, cloud, token, follower.welcome.deviceId);
  const offline = await pairWithLeader(local, leader);
  const leased = taskFor(follower.welcome.deviceId);
  cloud.enqueue(token, leased);
  await follower.waitFor(TYPE.TASK_DISPATCH, (m) => m.task?.taskId === leased.taskId);

  const detached = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(detached, cloud, company);
  await mode(detached, "relay_token", false);
  const logoutId = randomUUID();
  detached.send({ type: TYPE.AUTH_REPORT, loggedIn: false, requestId: logoutId });
  const logout = await detached.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === logoutId);
  assert.equal(logout.mode, "waiting");

  let held;
  account.beforeRequest = async (entry, _incoming, outgoing) => {
    if (entry.path !== "/api/pagelens/relays/flows/catalog") return false;
    held = holdHttpRequest(outgoing);
    await held.wait;
    return held.isAborted();
  };
  t.after(() => held?.release());
  follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: randomUUID() });
  await until(() => held, "in-flight upstream catalog before revocation");

  const browsers = [leader, follower, detached];
  const onlineIds = browsers.map((browser) => browser.welcome.deviceId);
  const sessions = onlineIds.map((deviceId) => local.daemon.activeByDeviceId.get(deviceId));
  const revokedIds = [...onlineIds, offline.deviceId];
  const state = sessions[0].scopeState;
  assert.equal(sessions[2].scopeState, null);
  const stream = state.stream;
  const store = local.daemon.store;
  const { canonical, legacy } = scopeVaultNames(cloud.baseUrl, company);
  const binding = store.readVault(canonical);
  assert.equal(binding.relayToken, token);
  store.writeVault(legacy, binding);

  let beforeDiskWrite;
  const writeVault = store.writeVault.bind(store);
  const failDeviceWrite = t.mock.method(store, "writeVault", (name, value) => {
    if (name !== "relay-devices.vault") return writeVault(name, value);
    beforeDiskWrite = {
      mode: state.mode,
      token: state.token,
      streamAborted: stream.signal.aborted,
      upstreamAborted: state.upstreamAbort.signal.aborted,
      sessionsClosing: sessions.every((session) => session.closing),
      sessionsWsClosing: sessions.every((session) => session.ws.readyState >= 2),
      credentialsRemoved: revokedIds.every((deviceId) => !store.devices.credentials[deviceId]),
      vaultsRemoved: [canonical, legacy].every((vault) => !fs.existsSync(join(local.privateDir, vault))),
    };
    throw Object.assign(new Error("device vault disk full"), { code: "ENOSPC" });
  });

  cloud.emit(token, "relay.revoked", { relayId: local.info.relayId });
  assert.deepEqual(await until(() => beforeDiskWrite, "device vault write attempt"), {
    mode: "revoked", token: null, streamAborted: true, upstreamAborted: true,
    sessionsClosing: true, sessionsWsClosing: true, credentialsRemoved: true, vaultsRemoved: true,
  });
  await until(() => held.isAborted() && account.streams.size === 0, "upstream and SSE closed after ENOSPC");
  assert.equal(state.tokenScope, null);
  assert.equal(state.expiresAt, 0);
  assert.equal(state.minting, null);
  assert.equal(state.upstreamAbort.signal.reason, "relay_revoked");
  assert.equal(state.nextStream, Infinity);
  assert.equal(state.members.size, 0);

  await Promise.all(browsers.map(async (browser) => {
    assert.equal((await browser.waitFor(TYPE.RELAY_REVOKED)).reason, "relay_revoked");
    await mode(browser, "revoked", false);
    assert.deepEqual(await browser.closed, { code: 1000, reason: "relay_revoked" });
  }));
  assert.ok(follower.messages.some((m) => m.type === TYPE.TASK_CANCEL && m.taskId === leased.taskId));
  for (const deviceId of revokedIds) {
    assert.ok(store.devices.revokedDeviceIds[deviceId] > 0);
  }
  assert.equal(store.devices.pendingDeviceRevocations[offline.deviceId]?.reason, "relay_revoked");
  failDeviceWrite.mock.restore();
  const persisted = await until(() => {
    const vault = store.readVault("relay-devices.vault");
    return revokedIds.every((deviceId) => vault.revokedDeviceIds[deviceId] > 0) && vault;
  }, "device vault persists after disk space recovers");
  assert.ok(revokedIds.every((deviceId) => !persisted.credentials[deviceId]));
  assert.equal(persisted.pendingDeviceRevocations[offline.deviceId]?.reason, "relay_revoked");
});

test("P1 #12: revokeScope, revokeDevice, and UNREGISTER_DEVICE immediately abort hung upstream HTTP requests without affecting siblings or other scopes", testOptions, async (t) => {
  const local = await fixture(t, {
    upstreamTimeoutMs: 15_000,
    pollIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
  });
  const cloud = await mockCloud(t);
  const scopeA = { ...scope("p1-12-abort-a"), edition: "0-6" };
  const scopeB = { ...scope("p1-12-abort-b"), edition: "0-6" };
  const tokenA = "plr_p1_12_token_a";
  const tokenB = "plr_p1_12_token_b";
  const accountA = cloud.addAccount(tokenA, local.info.relayId);
  const accountB = cloud.addAccount(tokenB, local.info.relayId);

  const leaderA = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leaderA, cloud, scopeA, { browserVendor: "chrome" });
  replyToMint(leaderA, await leaderA.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA, scopeA);

  const leaderB = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leaderB, cloud, scopeB, { browserVendor: "chrome" });
  replyToMint(leaderB, await leaderB.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenB, scopeB);

  await Promise.all([
    mode(leaderA, "relay_token", true),
    mode(leaderB, "relay_token", true),
    until(() => accountA.streams.size === 1 && accountB.streams.size === 1, "P1 #12 both scopes active"),
  ]);

  const [pollACred, reportACred, catACred, catBCred] = await Promise.all([
    pairWithLeader(local, leaderA),
    pairWithLeader(local, leaderA),
    pairWithLeader(local, leaderA),
    pairWithLeader(local, leaderB),
  ]);
  const devPollA = await connectBrowser(t, local, pollACred);
  const devReportA = await connectBrowser(t, local, reportACred);
  const devCatA = await connectBrowser(t, local, catACred);
  const devCatB = await connectBrowser(t, local, catBCred);
  for (const b of [devPollA, devReportA, devCatA, devCatB]) reportDevice(b);
  await Promise.all([
    waitForRegistration(local, cloud, tokenA, devPollA.welcome.deviceId),
    waitForRegistration(local, cloud, tokenA, devReportA.welcome.deviceId),
    waitForRegistration(local, cloud, tokenA, devCatA.welcome.deviceId),
    waitForRegistration(local, cloud, tokenB, devCatB.welcome.deviceId),
  ]);

  // Give devReportA an active lease so its report hits RELAY_ROUTES.report(taskId).
  const reportLease = taskFor(devReportA.welcome.deviceId);
  cloud.enqueue(tokenA, reportLease);
  await devReportA.waitFor(TYPE.TASK_DISPATCH, (m) => m.task?.taskId === reportLease.taskId);

  // Part 1: Hold poll, report, and catalog on scopeA AND catalog + poll on scopeB; revokeScope(scopeA) aborts scopeA immediately (< 1s).
  const heldGates = [];
  const registerGate = (outgoing) => {
    const gate = holdHttpRequest(outgoing);
    heldGates.push(gate);
    return gate;
  };
  t.after(() => {
    for (const gate of heldGates) gate.release();
  });

  let pollAGate = null;
  let reportAGate = null;
  let catalogAGate = null;
  let catalogBGate = null;
  let pollBGate = null;

  accountA.beforeRequest = async (entry, _incoming, outgoing) => {
    if (entry.path === RELAY_ROUTES.poll && entry.body?.deviceId === devPollA.welcome.deviceId && !pollAGate) {
      pollAGate = registerGate(outgoing);
      await pollAGate.wait;
      return pollAGate.isAborted();
    }
    if (entry.path === RELAY_ROUTES.report(reportLease.taskId) && !reportAGate) {
      reportAGate = registerGate(outgoing);
      await reportAGate.wait;
      return reportAGate.isAborted();
    }
    if (entry.path === "/api/pagelens/relays/flows/catalog" && entry.body?.deviceId === devCatA.welcome.deviceId && !catalogAGate) {
      catalogAGate = registerGate(outgoing);
      await catalogAGate.wait;
      return catalogAGate.isAborted();
    }
    return false;
  };

  accountB.beforeRequest = async (entry, _incoming, outgoing) => {
    if (entry.path === "/api/pagelens/relays/flows/catalog" && entry.body?.deviceId === devCatB.welcome.deviceId && !catalogBGate) {
      catalogBGate = registerGate(outgoing);
      await catalogBGate.wait;
      return catalogBGate.isAborted();
    }
    if (entry.path === RELAY_ROUTES.poll && entry.body?.deviceId === devCatB.welcome.deviceId && !pollBGate) {
      pollBGate = registerGate(outgoing);
      await pollBGate.wait;
      return pollBGate.isAborted();
    }
    return false;
  };

  cloud.emit(tokenA, "task.available", { targetDeviceId: devPollA.welcome.deviceId });
  devReportA.send({
    type: TYPE.TASK_REPORT,
    requestId: randomUUID(),
    taskId: reportLease.taskId,
    body: { leaseToken: reportLease.leaseToken, status: "succeeded", result: { ok: true } },
  });
  devCatA.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: randomUUID(), body: {} });

  const catBReqId = randomUUID();
  devCatB.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: catBReqId, body: {} });
  cloud.emit(tokenB, "task.available", { targetDeviceId: devCatB.welcome.deviceId });

  await until(
    () => pollAGate && reportAGate && catalogAGate && catalogBGate && pollBGate,
    "all 5 upstream HTTP requests held in flight",
  );

  const revokeStart = performance.now();
  cloud.emit(tokenA, "relay.revoked", { relayId: local.info.relayId, reason: "relay_revoked" });
  const abortTimes = await Promise.all([
    pollAGate.aborted,
    reportAGate.aborted,
    catalogAGate.aborted,
  ]);
  const maxAbortMs = Math.max(...abortTimes) - revokeStart;
  assert.ok(maxAbortMs < 1_000, `revokeScope must abort hung HTTP requests immediately (< 1s), took ${Math.round(maxAbortMs)}ms`);

  assert.equal(catalogBGate.isAborted(), false, "scopeB catalog request must NOT be aborted");
  assert.equal(pollBGate.isAborted(), false, "scopeB poll request must NOT be aborted");
  catalogBGate.release();
  pollBGate.release();
  const catBReply = await devCatB.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === catBReqId);
  assert.equal(catBReply.status, 200);

  // Part 2: revokeDevice and UNREGISTER_DEVICE on sibling A1 abort A1 immediately while sibling A2 on the SAME scope completes 200.
  const tokenA2 = "plr_p1_12_token_a2";
  const accountA2 = cloud.addAccount(tokenA2, local.info.relayId);
  const leaderA2 = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leaderA2, cloud, scopeA, { browserVendor: "chrome" });
  replyToMint(leaderA2, await leaderA2.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, tokenA2, scopeA);
  await Promise.all([
    mode(leaderA2, "relay_token", true),
    until(() => accountA2.streams.size === 1, "scopeA2 SSE open"),
  ]);

  const [sibRevokeCred, sibUnregCred, sibHealthyCred] = await Promise.all([
    pairWithLeader(local, leaderA2),
    pairWithLeader(local, leaderA2),
    pairWithLeader(local, leaderA2),
  ]);
  const sibRevoke = await connectBrowser(t, local, sibRevokeCred);
  const sibUnreg = await connectBrowser(t, local, sibUnregCred);
  const sibHealthy = await connectBrowser(t, local, sibHealthyCred);
  for (const b of [sibRevoke, sibUnreg, sibHealthy]) reportDevice(b);
  await Promise.all([
    waitForRegistration(local, cloud, tokenA2, sibRevoke.welcome.deviceId),
    waitForRegistration(local, cloud, tokenA2, sibUnreg.welcome.deviceId),
    waitForRegistration(local, cloud, tokenA2, sibHealthy.welcome.deviceId),
  ]);

  const activeHoldByDevice = new Map();
  accountA2.beforeRequest = async (entry, _incoming, outgoing) => {
    if (entry.path === "/api/pagelens/relays/flows/catalog" && activeHoldByDevice.has(entry.body?.deviceId)) {
      const slot = activeHoldByDevice.get(entry.body.deviceId);
      const gate = registerGate(outgoing);
      slot.gate = gate;
      await gate.wait;
      return gate.isAborted();
    }
    return false;
  };

  // 2a) revokeDevice on sibRevoke while sibHealthy has a hung request on the same scope.
  const revokeSlot = { gate: null };
  const healthySlot1 = { gate: null };
  activeHoldByDevice.set(sibRevoke.welcome.deviceId, revokeSlot);
  activeHoldByDevice.set(sibHealthy.welcome.deviceId, healthySlot1);

  sibRevoke.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: randomUUID(), body: {} });
  const healthyReq1 = randomUUID();
  sibHealthy.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: healthyReq1, body: {} });
  await until(() => revokeSlot.gate && healthySlot1.gate, "revokeDevice pair held in flight");

  const tRevokeDev = performance.now();
  cloud.emit(tokenA2, "device.revoked", { deviceId: sibRevoke.welcome.deviceId, reason: "device_revoked" });
  const revokeDevAbortAt = await revokeSlot.gate.aborted;
  assert.ok(revokeDevAbortAt - tRevokeDev < 1_000, `revokeDevice must abort target immediately, took ${Math.round(revokeDevAbortAt - tRevokeDev)}ms`);
  assert.equal(healthySlot1.gate.isAborted(), false, "same-scope sibling request must NOT be aborted by revokeDevice");
  healthySlot1.gate.release();
  assert.equal((await sibHealthy.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === healthyReq1)).status, 200);
  assert.deepEqual(await sibRevoke.closed, { code: 1000, reason: "device_revoked" });

  // 2b) UNREGISTER_DEVICE on sibUnreg while sibHealthy has a hung request on the same scope.
  activeHoldByDevice.clear();
  const unregSlot = { gate: null };
  const healthySlot2 = { gate: null };
  activeHoldByDevice.set(sibUnreg.welcome.deviceId, unregSlot);
  activeHoldByDevice.set(sibHealthy.welcome.deviceId, healthySlot2);

  sibUnreg.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: randomUUID(), body: {} });
  const healthyReq2 = randomUUID();
  sibHealthy.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: healthyReq2, body: {} });
  await until(() => unregSlot.gate && healthySlot2.gate, "UNREGISTER_DEVICE pair held in flight");

  const tUnregDev = performance.now();
  const unregReqId = randomUUID();
  sibUnreg.send({ type: TYPE.UNREGISTER_DEVICE, requestId: unregReqId, clearVaultIfLast: true });
  const unregAbortAt = await unregSlot.gate.aborted;
  assert.ok(unregAbortAt - tUnregDev < 1_000, `UNREGISTER_DEVICE must abort target immediately, took ${Math.round(unregAbortAt - tUnregDev)}ms`);
  assert.equal(healthySlot2.gate.isAborted(), false, "same-scope sibling request must NOT be aborted by UNREGISTER_DEVICE");
  healthySlot2.gate.release();
  assert.equal((await sibHealthy.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === healthyReq2)).status, 200);
  assert.equal((await sibUnreg.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === unregReqId)).status, 200);
  assert.deepEqual(await sibUnreg.closed, { code: 1000, reason: "device_unregistered" });
});

test("P1 #13: stale-edition 2xx responses return 409 stale_edition across continuous switching and ABA races in both relay_token and leader_proxy", testOptions, async (t) => {
  // Part A: relay_token mode — continuous switch (0-0 -> 0-6 -> 1) and ABA race (0-0 -> 0-6 -> 1 -> 0-0).
  {
    const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    const cloud = await mockCloud(t);
    const baseScope = scope("p1-13-relay-token");
    const scopeOf = (edition) => ({ ...baseScope, edition });
    const seenIdentity = new Set();
    const seenMint = new Set();

    async function switchRelayEdition(leader, edition, tokenLabel) {
      const targetScope = scopeOf(edition);
      sendLoginReport(leader, cloud, targetScope, { browserVendor: "chrome" });
      const idFetch = await leader.waitFor(
        TYPE.UPSTREAM_FETCH,
        (m) => m.path === IDENTITY_PATH && !seenIdentity.has(m.requestId),
      );
      seenIdentity.add(idFetch.requestId);
      replyToIdentity(leader, idFetch, targetScope);
      const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN, (m) => !seenMint.has(m.requestId));
      seenMint.add(mint.requestId);
      const tok = `plr_p1_13_${tokenLabel}_${randomUUID().slice(0, 6)}`;
      const acc = cloud.addAccount(tok, local.info.relayId);
      replyToMint(leader, mint, local, tok, targetScope);
      await until(() => acc.streams.size === 1, `relay_token stream for ${tokenLabel}`);
      return { token: tok, account: acc };
    }

    const leader = await connectBrowser(t, local, localBootstrap(local));
    const tok00 = await switchRelayEdition(leader, "0-0", "00_init");
    await mode(leader, "relay_token", true);
    const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
    reportDevice(follower);
    await Promise.all([
      mode(follower, "relay_token", false),
      waitForRegistration(local, cloud, tok00.token, follower.welcome.deviceId),
    ]);
    const state = [...local.daemon.scopes.values()][0];
    assert.equal(state.scope.edition, "0-0");

    // 1) Continuous switch: hold 0-0 catalog & resolve in flight, switch 0-0 -> 0-6 -> 1, then release stale 0-0 200 responses.
    const held1 = new Map();
    t.after(() => {
      for (const item of held1.values()) item.release.resolve();
    });
    tok00.account.beforeRequest = async (entry, _incoming, outgoing) => {
      if (entry.path === "/api/pagelens/relays/flows/catalog" || entry.path === "/api/pagelens/relays/flows/resolve") {
        const release = Promise.withResolvers();
        held1.set(entry.path, { release, outgoing });
        await release.promise;
        sendJson(outgoing, 200, { ok: true, stale: true, edition: "0-0", path: entry.path });
        return true;
      }
      return false;
    };

    const catReq1 = randomUUID();
    const resolveReq1 = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: catReq1, body: {} });
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "resolve", requestId: resolveReq1, body: { flowId: "f" } });
    await until(
      () => held1.has("/api/pagelens/relays/flows/catalog") && held1.has("/api/pagelens/relays/flows/resolve"),
      "0-0 catalog & resolve held in relay_token mode",
    );

    await switchRelayEdition(leader, "0-6", "06_step");
    const tok1 = await switchRelayEdition(leader, "1", "1_step");
    assert.equal(state.scope.edition, "1");

    for (const item of held1.values()) item.release.resolve();
    const [catReply1, resolveReply1] = await Promise.all([
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === catReq1),
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === resolveReq1),
    ]);
    assert.equal(catReply1.status, 409);
    assert.deepEqual(catReply1.body, { ok: false, code: "stale_edition", retryable: true });
    assert.equal(resolveReply1.status, 409);
    assert.deepEqual(resolveReply1.body, { ok: false, code: "stale_edition", retryable: true });

    // Fresh catalog on edition "1" succeeds with 200.
    cloud.responses.set("/api/pagelens/relays/flows/catalog", { ok: true, edition: "1", items: ["fresh-1"] });
    const freshCat1 = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: freshCat1, body: {} });
    const freshCatReply1 = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === freshCat1);
    assert.equal(freshCatReply1.status, 200);
    assert.equal(freshCatReply1.body.edition, "1");
    assert.equal(tok1.account.streams.size, 1);

    // 2) ABA race: hold 0-0 catalog/payload/keys, switch 0-0 -> 0-6 -> 1 -> 0-0, then release stale epoch-0 200 responses.
    const tok00AbaStart = await switchRelayEdition(leader, "0-0", "00_aba_start");
    const epochBeforeAba = state.editionEpoch;
    assert.equal(state.scope.edition, "0-0");

    const heldAba = new Map();
    t.after(() => {
      for (const item of heldAba.values()) item.release.resolve();
    });
    tok00AbaStart.account.beforeRequest = async (entry, _incoming, outgoing) => {
      if (entry.path.startsWith("/api/pagelens/relays/flows/")) {
        const release = Promise.withResolvers();
        heldAba.set(entry.path, { release, outgoing });
        await release.promise;
        sendJson(outgoing, 200, { ok: true, staleAba: true, edition: "0-0", path: entry.path });
        return true;
      }
      return false;
    };

    const abaCatId = randomUUID();
    const abaPayloadId = randomUUID();
    const abaKeysId = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: abaCatId, body: {} });
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "payload", requestId: abaPayloadId, body: { flowId: "f" } });
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: abaKeysId, body: { flowId: "f" } });
    await until(
      () => heldAba.has("/api/pagelens/relays/flows/catalog")
        && heldAba.has("/api/pagelens/relays/flows/payload")
        && heldAba.has("/api/pagelens/relays/flows/keys"),
      "ABA 0-0 catalog/payload/keys held in relay_token mode",
    );

    await switchRelayEdition(leader, "0-6", "06_aba");
    await switchRelayEdition(leader, "1", "1_aba");
    await switchRelayEdition(leader, "0-0", "00_aba_end");
    assert.equal(state.scope.edition, "0-0");
    assert.ok(state.editionEpoch > epochBeforeAba);

    for (const item of heldAba.values()) item.release.resolve();
    const [abaCatReply, abaPayloadReply, abaKeysReply] = await Promise.all([
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === abaCatId),
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === abaPayloadId),
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === abaKeysId),
    ]);
    for (const reply of [abaCatReply, abaPayloadReply, abaKeysReply]) {
      assert.equal(reply.status, 409);
      assert.deepEqual(reply.body, { ok: false, code: "stale_edition", retryable: true });
    }

    cloud.responses.set("/api/pagelens/relays/flows/catalog", { ok: true, edition: "0-0", items: ["fresh-aba-0-0"] });
    const freshAbaCat = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: freshAbaCat, body: {} });
    const freshAbaReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === freshAbaCat);
    assert.equal(freshAbaReply.status, 200);
    assert.deepEqual(freshAbaReply.body.items, ["fresh-aba-0-0"]);
  }

  // Part B: leader_proxy mode — continuous switch (0-0 -> 0-6 -> 1) and ABA race (0-0 -> 0-6 -> 1 -> 0-0).
  {
    const local = await fixture(t, { pollIntervalMs: 60_000, fallbackPollIntervalMs: 60_000 });
    clearInterval(local.daemon.timer);
    const cloud = await mockCloud(t);
    const baseScope = scope("p1-13-leader-proxy");
    const scopeOf = (edition) => ({ ...baseScope, edition });
    let currentProxyScope = scopeOf("0-0");
    let holdIdentity = false;

    const leader = await connectBrowser(t, local, localBootstrap(local));
    leader.ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === TYPE.AUTH_MINT_RELAY_TOKEN) {
        leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: msg.requestId, error: "mint_disabled" });
        return;
      }
      if (msg.type === TYPE.UPSTREAM_FETCH && msg.path === IDENTITY_PATH) {
        if (!holdIdentity) replyToIdentity(leader, msg, currentProxyScope);
        return;
      }
      if (msg.type === TYPE.UPSTREAM_FETCH && msg.path === FLOW_TASK_ROUTES.poll) {
        leader.send({
          type: TYPE.UPSTREAM_RESPONSE,
          requestId: msg.requestId,
          status: 200,
          verifiedScope: currentProxyScope,
          body: { ok: true, task: null },
        });
      }
    });

    sendLoginReport(leader, cloud, currentProxyScope, { browserVendor: "chrome" });
    await mode(leader, "leader_proxy", true);

    const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
    reportDevice(follower);
    await mode(follower, "leader_proxy", false);

    const state = [...local.daemon.scopes.values()][0];
    const followerSession = local.daemon.activeByDeviceId.get(follower.welcome.deviceId);
    const leaderSession = local.daemon.activeByDeviceId.get(leader.welcome.deviceId);
    await until(() => !followerSession.polling && !leaderSession.polling, "initial leader_proxy polls idle");

    async function switchProxyEdition(edition) {
      currentProxyScope = scopeOf(edition);
      local.daemon.pollSession(followerSession);
      await until(
        () => state.scope.edition === edition && !followerSession.polling && !leaderSession.polling,
        `leader_proxy edition switched to ${edition}`,
      );
    }

    const seenProxyFetches = new Set();
    async function captureProxyFetch(path) {
      const fetchMsg = await leader.waitFor(
        TYPE.UPSTREAM_FETCH,
        (m) => m.path === path && !seenProxyFetches.has(m.requestId),
      );
      seenProxyFetches.add(fetchMsg.requestId);
      return fetchMsg;
    }

    // 1) Continuous switch: hold 0-0 catalog & resolve in flight, switch 0-0 -> 0-6 -> 1, release stale 0-0 200 responses.
    const pCatReq1 = randomUUID();
    const pResolveReq1 = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: pCatReq1, body: {} });
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "resolve", requestId: pResolveReq1, body: { flowId: "f" } });
    const [heldCat1, heldResolve1] = await Promise.all([
      captureProxyFetch("/api/pagelens/flows/catalog"),
      captureProxyFetch("/api/pagelens/flows/resolve"),
    ]);

    await switchProxyEdition("0-6");
    await switchProxyEdition("1");
    assert.equal(state.scope.edition, "1");

    leader.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: heldCat1.requestId,
      status: 200,
      verifiedScope: scopeOf("0-0"),
      body: { ok: true, staleProxy: true, edition: "0-0" },
    });
    leader.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: heldResolve1.requestId,
      status: 200,
      verifiedScope: scopeOf("0-0"),
      body: { ok: true, staleProxy: true, edition: "0-0" },
    });

    const [pCatReply1, pResolveReply1] = await Promise.all([
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pCatReq1),
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pResolveReq1),
    ]);
    assert.equal(pCatReply1.status, 409);
    assert.deepEqual(pCatReply1.body, { ok: false, code: "stale_edition", retryable: true });
    assert.equal(pResolveReply1.status, 409);
    assert.deepEqual(pResolveReply1.body, { ok: false, code: "stale_edition", retryable: true });
    assert.equal(state.scope.edition, "1", "stale 0-0 response must not revert edition 1");

    // 2) ABA race in leader_proxy: hold 0-0 catalog/payload/keys, switch 0-0 -> 0-6 -> 1 -> 0-0, release stale epoch-0 200 responses.
    await switchProxyEdition("0-0");
    const epochBeforeProxyAba = state.editionEpoch;

    const pAbaCat = randomUUID();
    const pAbaPayload = randomUUID();
    const pAbaKeys = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: pAbaCat, body: {} });
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "payload", requestId: pAbaPayload, body: { flowId: "f" } });
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: pAbaKeys, body: { flowId: "f" } });
    const [heldAbaCat, heldAbaPayload, heldAbaKeys] = await Promise.all([
      captureProxyFetch("/api/pagelens/flows/catalog"),
      captureProxyFetch("/api/pagelens/flows/payload"),
      captureProxyFetch("/api/pagelens/flows/keys"),
    ]);

    await switchProxyEdition("0-6");
    await switchProxyEdition("1");
    await switchProxyEdition("0-0");
    assert.equal(state.scope.edition, "0-0");
    assert.ok(state.editionEpoch > epochBeforeProxyAba);

    for (const held of [heldAbaCat, heldAbaPayload, heldAbaKeys]) {
      leader.send({
        type: TYPE.UPSTREAM_RESPONSE,
        requestId: held.requestId,
        status: 200,
        verifiedScope: scopeOf("0-0"),
        body: { ok: true, staleProxyAba: true, edition: "0-0" },
      });
    }

    const [pAbaCatReply, pAbaPayloadReply, pAbaKeysReply] = await Promise.all([
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pAbaCat),
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pAbaPayload),
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pAbaKeys),
    ]);
    for (const reply of [pAbaCatReply, pAbaPayloadReply, pAbaKeysReply]) {
      assert.equal(reply.status, 409);
      assert.deepEqual(reply.body, { ok: false, code: "stale_edition", retryable: true });
    }

    // Fresh catalog on the current 0-0 epoch succeeds with 200.
    const pFreshCat = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: pFreshCat, body: {} });
    const freshFetch = await captureProxyFetch("/api/pagelens/flows/catalog");
    leader.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: freshFetch.requestId,
      status: 200,
      verifiedScope: scopeOf("0-0"),
      body: { ok: true, items: ["fresh-proxy-0-0"] },
    });
    const pFreshReply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === pFreshCat);
    assert.equal(pFreshReply.status, 200);
    assert.deepEqual(pFreshReply.body, { ok: true, items: ["fresh-proxy-0-0"] });

    // 3) Real AUTH_REPORT temporarily leaves the scope without a Leader until identity returns.
    holdIdentity = true;
    for (const edition of ["0-6", "1"]) {
      const followerRequest = randomUUID();
      const leaderRequest = randomUUID();
      follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: followerRequest, body: {} });
      await captureProxyFetch("/api/pagelens/flows/catalog");
      leader.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: leaderRequest, body: {} });
      await captureProxyFetch("/api/pagelens/flows/catalog");

      const authRequestId = randomUUID();
      currentProxyScope = scopeOf(edition);
      sendLoginReport(leader, cloud, currentProxyScope, {}, authRequestId);
      const identity = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) =>
        m.path === IDENTITY_PATH && m.scope?.edition === edition);
      assert.equal(state.leader, undefined);
      assert.equal(leaderSession.scopeState, null);

      const canceled = await Promise.all([
        follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === followerRequest),
        leader.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === leaderRequest),
      ]);
      const waitingRequest = randomUUID();
      follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: waitingRequest, body: {} });
      const waiting = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === waitingRequest);
      for (const reply of [...canceled, waiting]) {
        assert.equal(reply.status, 409);
        assert.deepEqual(reply.body, { ok: false, code: "stale_edition", retryable: true });
      }

      replyToIdentity(leader, identity, currentProxyScope);
      const authStatus = await leader.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === authRequestId);
      assert.equal(authStatus.mode, "leader_proxy");
      assert.equal(authStatus.scope?.edition, edition);
      assert.equal(authStatus.isAuthLeader, true);
    }

    // 4) Process the two frames in order within one turn, before the accepted response resumes the proxy.
    const revokeAcrossShiftReq = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId: revokeAcrossShiftReq, body: {} });
    const heldRevokeFetch = await captureProxyFetch("/api/pagelens/flows/catalog");
    const nextEdition = scopeOf("0-0");
    const authRequestId = randomUUID();
    const authFrame = Promise.withResolvers();
    const handleMessage = local.daemon.onMessage.bind(local.daemon);
    const ordered = t.mock.method(local.daemon, "onMessage", (session, message) => {
      if (session === leaderSession && message.type === TYPE.AUTH_REPORT && message.requestId === authRequestId) {
        authFrame.resolve(message);
        return;
      }
      handleMessage(session, message);
      if (session === leaderSession && message.type === TYPE.UPSTREAM_RESPONSE && message.requestId === heldRevokeFetch.requestId) {
        handleMessage(session, bufferedReport);
      }
    });
    sendLoginReport(leader, cloud, nextEdition, {}, authRequestId);
    const bufferedReport = await authFrame.promise;
    const wrappedRevocation = { ok: true, data: { error: "device_revoked" } };
    const seen = leader.messages.length;
    leader.send({
      type: TYPE.UPSTREAM_RESPONSE,
      requestId: heldRevokeFetch.requestId,
      status: 200,
      verifiedScope: null,
      body: wrappedRevocation,
    });
    const identity = await until(() => leader.messages.slice(seen).find((m) =>
      m.type === TYPE.UPSTREAM_FETCH && m.path === IDENTITY_PATH && m.scope?.edition === nextEdition.edition),
    "identity probe for accepted-revocation race");
    assert.equal(leaderSession.scopeState, null);
    const [revokeShiftReply, revokedMsg] = await Promise.all([
      follower.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === revokeAcrossShiftReq),
      follower.waitFor(TYPE.DEVICE_REVOKED),
    ]);
    assert.equal(revokeShiftReply.status, 200);
    assert.deepEqual(revokeShiftReply.body, wrappedRevocation);
    assert.equal(revokedMsg.deviceId, follower.welcome.deviceId);
    assert.deepEqual(await follower.closed, { code: 1000, reason: "device_revoked" });
    ordered.mock.restore();

    currentProxyScope = nextEdition;
    replyToIdentity(leader, identity, currentProxyScope);
    const newLeader = await leader.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === authRequestId);
    assert.equal(newLeader.isAuthLeader, true);
    assert.equal(newLeader.scope?.edition, nextEdition.edition);
  }
});

test("R3: AUTH_REPORT-first cancellation still honors late device revocation from the original leader", testOptions, async (t) => {
  const local = await fixture(t, { fallbackPollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const initialScope = { ...scope("r3-late-proxy-revoke"), edition: "0-0" };
  const leader = await connectBrowser(t, local, localBootstrap(local));
  sendLoginReport(leader, cloud, initialScope);
  replyToIdentity(leader, await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === IDENTITY_PATH), initialScope);
  const mint = await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN);
  leader.send({ type: TYPE.AUTH_RELAY_TOKEN_GRANTED, requestId: mint.requestId, error: "mint_disabled" });
  await mode(leader, "leader_proxy", true);

  const sibling = await connectBrowser(t, local, await pairWithLeader(local, leader));
  await mode(sibling, "leader_proxy", false);
  const { store } = local.daemon;

  for (const [status, edition] of [[410, "0-6"], [200, "1"]]) {
    const target = await connectBrowser(t, local, await pairWithLeader(local, leader));
    await mode(target, "leader_proxy", false);
    const deviceId = target.welcome.deviceId;
    const requestId = randomUUID();
    target.send({ type: TYPE.UPSTREAM_FETCH, operation: "catalog", requestId });
    const proxy = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) =>
      m.path === "/api/pagelens/flows/catalog" && m.body.deviceId === deviceId);
    assert.equal(local.daemon.requests.has(proxy.requestId), true);

    const nextScope = { ...initialScope, edition };
    const authId = randomUUID();
    sendLoginReport(leader, cloud, nextScope, {}, authId);
    const identity = await leader.waitFor(TYPE.UPSTREAM_FETCH, (m) => m.path === IDENTITY_PATH && m.scope.edition === edition);
    const stale = await target.waitFor(TYPE.UPSTREAM_RESPONSE, (m) => m.requestId === requestId);
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { ok: false, code: "stale_edition", retryable: true });
    assert.equal(local.daemon.requests.has(proxy.requestId), false);

    const response = { type: TYPE.UPSTREAM_RESPONSE, requestId: proxy.requestId, status, body: { code: "DEVICE_REVOKED" } };
    sibling.send(response);
    await ping(sibling);
    assert.ok(store.devices.credentials[deviceId]);
    assert.equal(target.messages.some((m) => m.type === TYPE.DEVICE_REVOKED), false);

    leader.send(response);
    const revoked = await target.waitFor(TYPE.DEVICE_REVOKED);
    assert.equal(revoked.deviceId, deviceId);
    assert.equal(revoked.reason, "device_revoked");
    assert.deepEqual(await target.closed, { code: 1000, reason: "device_revoked" });
    assert.equal(store.devices.credentials[deviceId], undefined);
    assert.equal(store.readVault("relay-devices.vault").credentials[deviceId], undefined);
    assert.equal(target.messages.filter((m) => m.type === TYPE.UPSTREAM_RESPONSE && m.requestId === requestId).length, 1);
    assert.ok(store.devices.credentials[sibling.welcome.deviceId]);
    assert.ok(store.devices.credentials[leader.welcome.deviceId]);

    replyToIdentity(leader, identity, nextScope);
    const auth = await leader.waitFor(TYPE.STATUS_UPDATE, (m) => m.requestId === authId);
    assert.equal(auth.isAuthLeader, true);
    await ping(sibling);
  }
});

test("relay hands off only a confirmed, disconnected browser instance and isolates live clones", testOptions, async t => {
  const local = await fixture(t, { pollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("reload-company");
  const token = "plr_mock-reload-token";
  cloud.addAccount(token, local.info.relayId);
  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  replyToMint(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company);
  const cred = await pairWithLeader(local, leader);
  const id = cred.deviceId;
  const first = await connectBrowser(t, local, cred);
  reportDevice(first, { previousInstanceId: "untrusted" });
  const original = await waitForRegistration(local, cloud, token, id);
  assert.equal(original.previousInstanceId, undefined);
  await first.disconnect();
  const interrupted = await connectBrowser(t, local, { ...cred, authSeq: first.welcome.authSeq });
  await interrupted.disconnect();
  const since = cloud.requests.length;
  const next = await connectBrowser(t, local, { ...cred, authSeq: interrupted.welcome.authSeq });
  reportDevice(next);
  const poll = await waitForRegistration(local, cloud, token, id, since);
  assert.notEqual(poll.instanceId, original.instanceId);
  assert.equal(poll.previousInstanceId, original.instanceId);
  assert.equal(local.daemon.pollBody(local.daemon.activeByDeviceId.get(id),
    local.daemon.activeByDeviceId.get(id).scopeState).previousInstanceId, undefined);
  const clone = await connectBrowser(t, local, { ...cred, authSeq: next.welcome.authSeq });
  assert.notEqual(clone.welcome.deviceId, id);
  reportDevice(clone);
  const clonePoll = await waitForRegistration(local, cloud, token, clone.welcome.deviceId);
  assert.equal(clonePoll.previousInstanceId, undefined);
});

test("renews only the active relay lease and stops on cloud rejection", testOptions, async (t) => {
  let now = Date.now();
  const local = await fixture(t, { now: () => now, pollIntervalMs: 60_000 });
  const cloud = await mockCloud(t);
  const company = scope("lease-renewal");
  const token = "plr_mock-lease-renewal";
  const account = cloud.addAccount(token, local.info.relayId);
  const leader = await connectBrowser(t, local, localBootstrap(local));
  reportLogin(leader, cloud, company);
  replyToMintAt(leader, await leader.waitFor(TYPE.AUTH_MINT_RELAY_TOKEN), local, token, company, now + 600_000);
  const follower = await connectBrowser(t, local, await pairWithLeader(local, leader));
  reportDevice(follower);
  const { deviceId } = follower.welcome;
  await waitForRegistration(local, cloud, token, deviceId);
  await until(() => account.streams.size, "lease renewal stream");
  const task = { ...taskFor(deviceId), leaseExpiresAt: new Date(now + 60_000).toISOString() };
  cloud.enqueue(token, task);
  await follower.waitFor(TYPE.TASK_DISPATCH, (message) => message.task?.taskId === task.taskId);
  const route = RELAY_ROUTES.heartbeat(task.taskId);
  const session = [...local.daemon.sessions].find((s) => s.deviceId === deviceId);
  const extended = now + 225_000;
  cloud.responses.set(route, { ok: true, task: {
    taskId: task.taskId, status: "claimed", leaseExpiresAt: new Date(extended).toISOString(),
  } });
  now += 45_001;
  local.daemon.tick();
  await until(() => session.lease?.expiresAt === extended, "renewed deadline");
  const heartbeats = () => cloud.requests.filter((r) => r.path === route);
  assert.equal(heartbeats().length, 1);
  assert.equal(heartbeats()[0].token, token);
  assert.equal(heartbeats()[0].body.deviceId, deviceId);
  assert.equal(heartbeats()[0].body.leaseToken, task.leaseToken);
  await until(() => !session.awaitingPong, "pong after heartbeat");
  now += 20_000;
  local.daemon.tick();
  assert.equal(session.lease.taskId, task.taskId);
  account.denials.set(route, { status: 409, body: { code: "lease_mismatch" } });
  now += 26_000;
  local.daemon.tick();
  await follower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === task.taskId);
  assert.equal(session.lease, null);
  assert.equal(heartbeats().length, 2);
});
