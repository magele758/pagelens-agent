import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { acceptWebSocket, connectWebSocket } from "./relay-ws.mjs";

const FRAME_LIMIT = 4 * 1024 * 1024;
const EVENT_TIMEOUT_MS = 10_000;
const testOptions = { timeout: 30_000 };

function nextEvent(target, name) {
  return once(target, name, { signal: AbortSignal.timeout(EVENT_TIMEOUT_MS) }).catch((error) => {
    if (error.name === "AbortError") throw new Error(`Timed out waiting for ${name}`, { cause: error });
    throw error;
  });
}

async function createFixture(t, { acceptOptions, onPeer } = {}) {
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    socket.cork();
    const peer = acceptWebSocket(request, socket, head, acceptOptions);
    if (peer) {
      onPeer?.(peer);
      server.emit("relay-peer", peer);
    }
    socket.uncork();
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const listening = nextEvent(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return { server, url: `ws://127.0.0.1:${server.address().port}/relay` };
}

async function connectPair(fixture) {
  const peer = nextEvent(fixture.server, "relay-peer");
  const [client, [server]] = await Promise.all([
    connectWebSocket(fixture.url, { headerTimeoutMs: EVENT_TIMEOUT_MS }),
    peer,
  ]);
  return { client, server };
}

function requestUpgrade(url, headers = {}) {
  const httpUrl = new URL(url);
  httpUrl.protocol = "http:";
  return new Promise((resolve, reject) => {
    const req = request(httpUrl, {
      agent: false,
      headers: {
        Connection: "keep-alive, Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    const timer = setTimeout(() => req.destroy(new Error("Timed out waiting for the upgrade response")), EVENT_TIMEOUT_MS).unref();
    req.once("close", () => clearTimeout(timer));
    req.once("error", reject);
    req.once("upgrade", (response, socket, head) => {
      clearTimeout(timer);
      resolve({ response, socket, head });
    });
    req.once("response", (response) => {
      response.once("end", () => resolve({ response }));
      response.once("error", reject);
      response.resume();
    });
    req.end();
  });
}

async function openRawSocket(url) {
  const { response, socket, head } = await requestUpgrade(url);
  assert.equal(response.statusCode, 101);
  assert.equal(head.length, 0);
  return socket;
}

function maskedFrame(firstByte, body) {
  assert.ok(body.length <= 125);
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = body.map((byte, i) => byte ^ mask[i % mask.length]);
  return Buffer.concat([Buffer.from([firstByte, 0x80 | body.length]), mask, masked]);
}

async function assertCloseCode(socket, expectedCode) {
  let frame = Buffer.alloc(0);
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    frame = Buffer.concat([frame, chunk]);
    if (frame.length < 2 || frame.length < 2 + (frame[1] & 0x7f)) continue;
    assert.equal(frame[0], 0x88, "FIN + close opcode");
    assert.equal(frame[1] & 0x80, 0, "server frames are unmasked");
    assert.ok(frame[1] >= 2 && frame[1] <= 125, "valid control payload length");
    assert.equal(frame.readUInt16BE(2), expectedCode);
    return;
  }
  assert.fail(`Connection closed before receiving a WebSocket close frame with code ${expectedCode}`);
}

test("upgrades an independent WebSocket client and echoes UTF-8 text", testOptions, async (t) => {
  const fixture = await createFixture(t, {
    onPeer: (peer) => peer.on("message", (text) => peer.send(text)),
  });
  const client = new WebSocket(fixture.url);
  await nextEvent(client, "open");
  const response = nextEvent(client, "message");
  client.send("你好 👋 · PageLens");
  assert.equal((await response)[0].data, "你好 👋 · PageLens");
  const done = nextEvent(client, "close");
  client.close(1000, "done");
  assert.equal((await done)[0].code, 1000);
});

test("rejects an invalid key and advertises version 13 on unsupported versions", testOptions, async (t) => {
  const { url } = await createFixture(t);
  const invalidKey = await requestUpgrade(url, { "Sec-WebSocket-Key": "bad-key" });
  assert.equal(invalidKey.response.statusCode, 400);
  const invalidVersion = await requestUpgrade(url, { "Sec-WebSocket-Version": "12" });
  assert.equal(invalidVersion.response.statusCode, 426);
  assert.equal(invalidVersion.response.headers["sec-websocket-version"], "13");
});

test("returns the RFC 6455 accept key for the example nonce", testOptions, async (t) => {
  const { url } = await createFixture(t);
  const { response, socket } = await requestUpgrade(url, {
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  });
  assert.equal(response.statusCode, 101);
  assert.equal(response.headers["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  socket.destroy();
});

test("delivers a server message sent with the upgrade response", testOptions, async (t) => {
  const { url } = await createFixture(t, { onPeer: (peer) => peer.send("challenge") });
  const client = await connectWebSocket(url, { headerTimeoutMs: EVENT_TIMEOUT_MS });
  assert.deepEqual(await nextEvent(client, "message"), ["challenge"]);
});

test("round trips text across all three payload length formats and the exact frame limit", testOptions, async (t) => {
  const fixture = await createFixture(t, {
    onPeer: (peer) => peer.on("message", (text) => peer.send(text)),
  });
  const { client } = await connectPair(fixture);
  for (const length of [0, 125, 126, 65_000, 65_535, 65_536, 1024 * 1024, FRAME_LIMIT]) {
    const payload = "x".repeat(length);
    const response = nextEvent(client, "message");
    client.send(payload);
    const [received] = await response;
    assert.equal(received.length, length);
    assert.ok(received === payload, `payload integrity at ${length} bytes`);
  }
});

test("decodes text split inside UTF-8 code points while control frames interleave", testOptions, async (t) => {
  const { client, server } = await connectPair(await createFixture(t));
  const serverMessages = [];
  server.on("message", (text) => serverMessages.push(text));
  const message = "a👋中文";
  const bytes = Buffer.from(message);
  const pingPong = Promise.all([nextEvent(server, "ping"), nextEvent(client, "pong")]);
  const pingPayload = Buffer.from([0, 1, 255]);
  client.send(bytes.subarray(0, 2), { fin: false });
  client.ping(pingPayload);
  assert.deepEqual(await pingPong, [[pingPayload], [pingPayload]]);
  assert.deepEqual(serverMessages, []);
  const received = nextEvent(server, "message");
  client.sendContinuation(bytes.subarray(2, 4), { fin: false });
  client.sendContinuation(bytes.subarray(4));
  assert.deepEqual(await received, [message]);

  const messageAndPong = Promise.all([nextEvent(client, "message"), nextEvent(server, "pong")]);
  server.send("反", { fin: false });
  server.ping();
  server.sendContinuation("向");
  assert.deepEqual(await messageAndPong, [["反向"], [Buffer.alloc(0)]]);
});

test("returns the same close code and UTF-8 reason to both peers", testOptions, async (t) => {
  const { client, server } = await connectPair(await createFixture(t));
  const closed = Promise.all([nextEvent(server, "close"), nextEvent(client, "close")]);
  server.close(1001, "离开");
  assert.deepEqual(await closed, [[1001, "离开"], [1001, "离开"]]);
});

test("rejects a frame over 4 MiB from its advertised length", testOptions, async (t) => {
  const { url } = await createFixture(t);
  const socket = await openRawSocket(url);
  const closed = assertCloseCode(socket, 1009);
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 0xff;
  header.writeBigUInt64BE(BigInt(FRAME_LIMIT + 1), 2);
  socket.write(header);
  await closed;
});

test("caps the combined size of a fragmented message", testOptions, async (t) => {
  const { url } = await createFixture(t, { acceptOptions: { maxMessageBytes: 8 } });
  const socket = await openRawSocket(url);
  const closed = assertCloseCode(socket, 1009);
  socket.write(Buffer.concat([
    maskedFrame(0x01, Buffer.from("hello")),
    maskedFrame(0x80, Buffer.from("there")),
  ]));
  await closed;
});

test("accepts a fragmented message larger than the individual frame limit", testOptions, async (t) => {
  const { client, server } = await connectPair(await createFixture(t));
  const received = nextEvent(server, "message");
  const first = "x".repeat(FRAME_LIMIT);
  client.send(first, { fin: false });
  client.sendContinuation("end");
  assert.ok((await received)[0] === first + "end");
});

test("rejects invalid UTF-8 and an unmasked client frame", testOptions, async (t) => {
  const { url } = await createFixture(t);
  const invalidText = await openRawSocket(url);
  const textClose = assertCloseCode(invalidText, 1007);
  invalidText.write(maskedFrame(0x81, Buffer.from([0xc3, 0x28])));
  await textClose;

  const unmasked = await openRawSocket(url);
  const maskClose = assertCloseCode(unmasked, 1002);
  unmasked.write(Buffer.from([0x81, 1, 0x61]));
  await maskClose;
});

test("disconnects a peer that trickles an incomplete frame", testOptions, async (t) => {
  const fixture = await createFixture(t, { acceptOptions: { frameTimeoutMs: 250 } });
  const [socket, [peer]] = await Promise.all([
    openRawSocket(fixture.url),
    nextEvent(fixture.server, "relay-peer"),
  ]);
  const transportClosed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for the raw socket to close")), EVENT_TIMEOUT_MS).unref();
    socket.on("error", (error) => {
      // A timeout can reset the connection with a trickle write in flight.
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") reject(error);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const closed = Promise.all([nextEvent(peer, "close"), transportClosed]);
  socket.resume();
  socket.write(Buffer.from([0x81, 0xfe, 0xff, 0xff, 0x12, 0x34, 0x56, 0x78]));
  const trickle = setInterval(() => {
    if (!socket.destroyed && socket.writable) socket.write(Buffer.from([0]));
  }, 10);
  try {
    const [peerClose] = await closed;
    assert.deepEqual(peerClose, [1006, ""]);
  } finally {
    clearInterval(trickle);
    socket.destroy();
  }
});

test("disconnects a peer that leaves a fragmented message open", testOptions, async (t) => {
  const fixture = await createFixture(t, { acceptOptions: { frameTimeoutMs: 100 } });
  const { client } = await connectPair(fixture);
  const closed = nextEvent(client, "close");
  client.send("partial message", { fin: false });
  assert.deepEqual(await closed, [1006, ""]);
});
