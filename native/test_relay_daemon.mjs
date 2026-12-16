import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FLOW_TASK_ROUTES, RELAY_ROUTES } from "../extension/lib/flow-release/task-contract.js";
import { RELAY_CONTENT_TYPE, RELAY_MESSAGE_TYPES as TYPE, hmacSha256Hex } from "../extension/lib/relay/protocol.js";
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
      const denial = account.denials.get(path);
      if (denial) {
        if (denial.headers) outgoing.writeHead(denial.status, denial.headers).end(denial.body);
        else sendJson(outgoing, denial.status, denial.body);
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
    addAccount(token, relayId) {
      const account = {
        relayId, conflicts: new Set(), denials: new Map(), streams: new Set(), tasks: new Map(), claims: new Map(),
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
  await mode(followerB, "revoked", false);
  await until(() => cloudB.streams.size === 0, "revoked stream to close");
  const revokedKeysId = randomUUID();
  followerB.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: revokedKeysId });
  const revokedReply = await followerB.waitFor(TYPE.UPSTREAM_RESPONSE, (reply) => reply.requestId === revokedKeysId);
  assert.equal(revokedReply.status, 403);
  assert.equal(revokedReply.body.code, "relay_revoked");
  assert.equal(cloud.requests.some((entry) => entry.path === RELAY_ROUTES.keys && entry.token === tokenB), false);

  await local.daemon.close();
  const restartOffset = cloud.requests.length;
  const restarted = await startDaemon(local.directory, { pollIntervalMs: 60_000 });
  const restored = await connectBrowser(t, restarted, { ...followerCredential, authSeq: followerA.welcome.authSeq });
  const revokedAfterRestart = await connectBrowser(t, restarted, { ...followerBCredential, authSeq: followerB.welcome.authSeq });
  await mode(revokedAfterRestart, "revoked", false);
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
      mode(follower, "revoked", false),
      mode(leader, "revoked", false),
      follower.waitFor(TYPE.TASK_CANCEL, (message) => message.taskId === lease.taskId),
      until(() => account.streams.size === 0, "revoked SSE stream closed"),
    ]);
    const requestId = randomUUID();
    follower.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId });
    const reply = await follower.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === requestId);
    assert.equal(reply.status, 403);
    assert.equal(reply.body.code, "relay_revoked");
    assert.equal(follower.messages.some(({ mode }) => mode === "leader_proxy"), false);
    assert.equal(leader.messages.some(({ mode }) => mode === "leader_proxy"), false);
    assert.deepEqual(proxyRequests, []);

    await local.daemon.close();
    const cloudRequests = cloud.requests.length;
    const restarted = await startDaemon(local.directory);
    const restored = await connectBrowser(t, restarted, { ...credential, authSeq: follower.welcome.authSeq });
    await mode(restored, "revoked", false);
    const lastFetchId = randomUUID();
    restored.send({ type: TYPE.UPSTREAM_FETCH, operation: "keys", requestId: lastFetchId });
    const restoredReply = await restored.waitFor(TYPE.UPSTREAM_RESPONSE, (message) => message.requestId === lastFetchId);
    assert.equal(restoredReply.body.code, "relay_revoked");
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
