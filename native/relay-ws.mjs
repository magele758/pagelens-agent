import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { request } from "node:http";

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 2 * (MAX_FRAME_BYTES + 14);
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CONTINUATION = 0x0;
const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;
const EMPTY = Buffer.alloc(0);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function acceptKey(key) {
  return createHash("sha1").update(key + GUID).digest("base64");
}

function hasToken(header, token) {
  return typeof header === "string" && header.split(",").some((item) => item.trim().toLowerCase() === token);
}

function validKey(key) {
  return typeof key === "string" && /^[A-Za-z0-9+/]{22}==$/.test(key)
    && Buffer.from(key, "base64").toString("base64") === key;
}

function limit(name, value, maximum) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`${name} must be an integer in 1..${maximum}`);
  }
  return value;
}

function connectionLimits({
  maxFrameBytes = MAX_FRAME_BYTES,
  maxMessageBytes = MAX_MESSAGE_BYTES,
  frameTimeoutMs = 15_000,
  closeTimeoutMs = 3_000,
} = {}) {
  return {
    maxFrameBytes: limit("maxFrameBytes", maxFrameBytes, MAX_FRAME_BYTES),
    maxMessageBytes: limit("maxMessageBytes", maxMessageBytes, MAX_MESSAGE_BYTES),
    frameTimeoutMs: limit("frameTimeoutMs", frameTimeoutMs, 0x7fffffff),
    closeTimeoutMs: limit("closeTimeoutMs", closeTimeoutMs, 0x7fffffff),
  };
}

function payloadBytes(data) {
  if (typeof data === "string") return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("WebSocket payload must be a string or byte view");
}

function validCloseCode(code) {
  return Number.isInteger(code) && (
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
    || (code >= 3000 && code <= 4999)
  );
}

function xorMask(bytes, mask) {
  for (let i = 0; i < bytes.length; i += 1) bytes[i] ^= mask[i & 3];
}

function encodeFrame(opcode, fin, payload, masked) {
  const size = payload.length;
  const extended = size < 126 ? 0 : size <= 0xffff ? 2 : 8;
  const headerBytes = 2 + extended + (masked ? 4 : 0);
  const packet = Buffer.allocUnsafe(headerBytes + size);
  packet[0] = (fin ? 0x80 : 0) | opcode;
  packet[1] = (masked ? 0x80 : 0) | (extended === 0 ? size : extended === 2 ? 126 : 127);
  if (extended === 2) packet.writeUInt16BE(size, 2);
  if (extended === 8) {
    packet.writeUInt32BE(0, 2);
    packet.writeUInt32BE(size, 6);
  }
  payload.copy(packet, headerBytes);
  if (masked) {
    const mask = randomBytes(4);
    mask.copy(packet, headerBytes - 4);
    xorMask(packet.subarray(headerBytes), mask);
  }
  return packet;
}

// Grow with bytes actually received so a header alone cannot reserve a full frame.
function appendBytes(target, bytes) {
  const size = target.size + bytes.length;
  if (size > target.payload.length) {
    const capacity = Math.min(target.limit, Math.max(size, target.payload.length * 2, 1024));
    const payload = Buffer.allocUnsafe(capacity);
    target.payload.copy(payload, 0, 0, target.size);
    target.payload = payload;
  }
  bytes.copy(target.payload, target.size);
  target.size = size;
}

/**
 * Text-only RFC 6455 connection. Events are message(text), ping(bytes), pong(bytes),
 * drain() and close(code, reason). An abrupt transport failure reports 1006.
 */
class RelayWebSocket extends EventEmitter {
  #socket;
  #client;
  #limits;
  #header = Buffer.allocUnsafe(14);
  #headerBytes = 0;
  #frame = null;
  #fragment = null;
  #outgoingFragment = null;
  #frameTimer;
  #fragmentTimer;
  #closeTimer;
  #sentClose = false;
  #receivedClose = null;
  #failed = false;

  constructor(socket, head, client, limits) {
    super();
    this.#socket = socket;
    this.#client = client;
    this.#limits = limits;
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.pause();
    socket.on("data", (chunk) => this.#consume(chunk));
    socket.on("drain", () => this.emit("drain"));
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.#clearInput();
      this.#outgoingFragment = null;
      clearTimeout(this.#closeTimer);
      this.emit("close", this.#receivedClose?.code ?? 1006, this.#receivedClose?.reason ?? "");
    });

    // The HTTP parser can deliver early WS bytes in head. Let the caller subscribe first.
    setImmediate(() => {
      if (socket.destroyed) return;
      if (head.length) this.#consume(head);
      socket.resume();
    });
  }

  get readyState() {
    if (this.#socket.destroyed) return 3;
    return this.#sentClose ? 2 : 1;
  }

  send(text, { fin = true } = {}) {
    return this.#sendText(TEXT, text, fin);
  }

  sendContinuation(text, { fin = true } = {}) {
    return this.#sendText(CONTINUATION, text, fin);
  }

  ping(data = EMPTY) {
    this.#assertOpen();
    const payload = payloadBytes(data);
    if (payload.length > 125) throw new RangeError("WebSocket ping exceeds 125 bytes");
    return this.#writeFrame(PING, true, payload);
  }

  close(code = 1000, reason = "") {
    if (this.readyState !== 1) return;
    if (!validCloseCode(code)) throw new RangeError("Invalid WebSocket close code");
    if (typeof reason !== "string") throw new TypeError("WebSocket close reason must be a string");
    const bytes = Buffer.from(reason);
    if (bytes.length > 123) throw new RangeError("WebSocket close reason exceeds 123 bytes");
    const payload = Buffer.allocUnsafe(2 + bytes.length);
    payload.writeUInt16BE(code);
    bytes.copy(payload, 2);
    this.#finish(payload);
  }

  destroy() {
    this.#socket.destroy();
  }

  #assertOpen() {
    if (this.readyState !== 1) throw new Error("WebSocket connection is closing or closed");
  }

  #sendText(opcode, text, fin) {
    this.#assertOpen();
    const previous = this.#outgoingFragment;
    if ((opcode === CONTINUATION) !== Boolean(previous)) {
      throw new Error("Unexpected WebSocket data frame sequence");
    }
    const payload = payloadBytes(text);
    const size = (previous?.size ?? 0) + payload.length;
    if (payload.length > this.#limits.maxFrameBytes || size > this.#limits.maxMessageBytes) {
      throw new RangeError("WebSocket text exceeds the frame or message limit");
    }
    let decoder;
    if (previous || !fin || typeof text !== "string") {
      decoder = previous?.decoder ?? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      try {
        decoder.decode(payload, { stream: !fin });
      } catch (error) {
        if (previous) this.#fail(1007);
        throw error;
      }
    }
    this.#outgoingFragment = fin ? null : { size, decoder };
    return this.#writeFrame(opcode, fin, payload);
  }

  #writeFrame(opcode, fin, payload) {
    const buffered = this.#socket.writableLength + payload.length + this.#header.length;
    if (buffered > MAX_BUFFERED_BYTES) {
      this.destroy();
      return false;
    }
    return this.#socket.write(encodeFrame(opcode, fin, payload, this.#client));
  }

  #consume(chunk) {
    let offset = 0;
    while (offset < chunk.length && !this.#failed && !this.#receivedClose && !this.#socket.destroyed) {
      this.#frameTimer ??= setTimeout(() => this.destroy(), this.#limits.frameTimeoutMs).unref();
      if (!this.#frame) {
        offset = this.#readHeader(chunk, offset);
        if (!this.#frame) continue;
      }

      const frame = this.#frame;
      const end = Math.min(chunk.length, offset + frame.limit - frame.size);
      appendBytes(frame, chunk.subarray(offset, end));
      offset = end;
      if (frame.size === frame.limit) {
        this.#frame = null;
        this.#headerBytes = 0;
        clearTimeout(this.#frameTimer);
        this.#frameTimer = undefined;
        const payload = frame.payload.subarray(0, frame.size);
        if (!this.#client) xorMask(payload, this.#header.subarray(frame.maskOffset, frame.maskOffset + 4));
        this.#handleFrame(frame.opcode, frame.fin, payload);
      }
    }
  }

  #copyHeader(chunk, offset, size) {
    if (this.#headerBytes >= size) return offset;
    const end = Math.min(chunk.length, offset + size - this.#headerBytes);
    this.#headerBytes += chunk.copy(this.#header, this.#headerBytes, offset, end);
    return end;
  }

  #readHeader(chunk, offset) {
    offset = this.#copyHeader(chunk, offset, 2);
    if (this.#headerBytes < 2) return offset;

    const flags = this.#header[0];
    const opcode = flags & 0x0f;
    const fin = Boolean(flags & 0x80);
    const indicator = this.#header[1] & 0x7f;
    const masked = Boolean(this.#header[1] & 0x80);
    const knownOpcode = opcode === CONTINUATION || opcode === TEXT || opcode === BINARY
      || opcode === CLOSE || opcode === PING || opcode === PONG;
    if ((flags & 0x70) || masked === this.#client || !knownOpcode
      || (opcode >= CLOSE && (!fin || indicator > 125))
      || (opcode === CONTINUATION && !this.#fragment)
      || ((opcode === TEXT || opcode === BINARY) && this.#fragment)) {
      this.#fail(1002);
      return offset;
    }
    if (opcode === BINARY) {
      this.#fail(1003);
      return offset;
    }

    const maskOffset = indicator < 126 ? 2 : indicator === 126 ? 4 : 10;
    offset = this.#copyHeader(chunk, offset, maskOffset);
    if (this.#headerBytes < maskOffset) return offset;
    let size = indicator;
    if (indicator === 126) {
      size = this.#header.readUInt16BE(2);
      if (size < 126) {
        this.#fail(1002);
        return offset;
      }
    }
    if (indicator === 127) {
      const high = this.#header.readUInt32BE(2);
      size = this.#header.readUInt32BE(6);
      if (high >= 0x80000000 || (high === 0 && size <= 0xffff)) {
        this.#fail(1002);
        return offset;
      }
      if (high > 0) {
        this.#fail(1009);
        return offset;
      }
    }
    // Validate the advertised length before waiting for a mask or any payload bytes.
    if (opcode < CLOSE && (size > this.#limits.maxFrameBytes
      || size + (this.#fragment?.size ?? 0) > this.#limits.maxMessageBytes)) {
      this.#fail(1009);
      return offset;
    }
    const headerSize = maskOffset + (masked ? 4 : 0);
    offset = this.#copyHeader(chunk, offset, headerSize);
    if (this.#headerBytes === headerSize) {
      this.#frame = { opcode, fin, limit: size, payload: EMPTY, size: 0, maskOffset };
    }
    return offset;
  }

  #handleFrame(opcode, fin, payload) {
    if (opcode === CLOSE) {
      this.#handleClose(payload);
      return;
    }
    if (opcode === PING) {
      this.#writeFrame(PONG, true, payload);
      this.emit("ping", payload);
      return;
    }
    if (opcode === PONG) {
      this.emit("pong", payload);
      return;
    }
    if (!fin || this.#fragment) {
      if (!this.#fragment) {
        this.#fragment = { limit: this.#limits.maxMessageBytes, payload: EMPTY, size: 0 };
        this.#fragmentTimer = setTimeout(() => this.destroy(), this.#limits.frameTimeoutMs).unref();
      }
      appendBytes(this.#fragment, payload);
      if (!fin) return;
      payload = this.#fragment.payload.subarray(0, this.#fragment.size);
      this.#fragment = null;
      clearTimeout(this.#fragmentTimer);
    }
    let text;
    try {
      text = utf8.decode(payload);
    } catch {
      this.#fail(1007);
      return;
    }
    if (!this.#sentClose) this.emit("message", text);
  }

  #handleClose(payload) {
    if (payload.length === 1 || (payload.length >= 2 && !validCloseCode(payload.readUInt16BE()))) {
      this.#fail(1002);
      return;
    }
    const code = payload.length ? payload.readUInt16BE() : 1005;
    let reason;
    try {
      reason = utf8.decode(payload.subarray(2));
    } catch {
      this.#fail(1007);
      return;
    }
    this.#receivedClose = { code, reason };
    this.#clearInput();
    this.#finish(payload);
    this.#socket.end();
  }

  #finish(payload) {
    if (this.#sentClose) return;
    this.#sentClose = true;
    this.#outgoingFragment = null;
    this.#closeTimer = setTimeout(() => this.destroy(), this.#limits.closeTimeoutMs).unref();
    this.#writeFrame(CLOSE, true, payload);
  }

  #fail(code) {
    this.#failed = true;
    this.#clearInput();
    const payload = Buffer.allocUnsafe(2);
    payload.writeUInt16BE(code);
    this.#finish(payload);
    this.#socket.end(() => this.destroy());
  }

  #clearInput() {
    clearTimeout(this.#frameTimer);
    clearTimeout(this.#fragmentTimer);
    this.#frame = null;
    this.#fragment = null;
  }
}

function rejectUpgrade(socket, status, extraHeader = "") {
  socket.on("error", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${extraHeader}\r\n`, () => socket.destroy());
  return null;
}

/**
 * Accept a node:http upgrade after the caller has authorized the resource and Origin.
 * Invalid opening handshakes receive an HTTP error and return null.
 */
export function acceptWebSocket(req, socket, head = EMPTY, options) {
  const limits = connectionLimits(options);
  const headers = req.headers;
  const key = headers["sec-websocket-key"];
  if (req.method !== "GET" || req.httpVersion !== "1.1" || !headers.host
    || (req.headersDistinct?.host?.length ?? 1) !== 1
    || !hasToken(headers.upgrade, "websocket") || !hasToken(headers.connection, "upgrade")
    || !validKey(key) || headers["transfer-encoding"]
    || (headers["content-length"] != null && headers["content-length"] !== "0")) {
    return rejectUpgrade(socket, "400 Bad Request");
  }
  if (headers["sec-websocket-version"] !== "13") {
    return rejectUpgrade(socket, "426 Upgrade Required", "Sec-WebSocket-Version: 13\r\n");
  }
  const ws = new RelayWebSocket(socket, head, false, limits);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n"
    + "Upgrade: websocket\r\n"
    + "Connection: Upgrade\r\n"
    + `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  return ws;
}

/** Connect to a local ws:// endpoint; resolves before the first message is emitted. */
export async function connectWebSocket(url, options = {}) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "ws:" || endpoint.username || endpoint.password || endpoint.href.includes("#")) {
    throw new TypeError("Expected a ws:// URL without credentials or a fragment");
  }
  const limits = connectionLimits(options);
  const headerTimeoutMs = limit("headerTimeoutMs", options.headerTimeoutMs ?? 5_000, 0x7fffffff);
  const key = randomBytes(16).toString("base64");
  const headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  return new Promise((resolve, reject) => {
    const req = request({
      protocol: "http:",
      hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
      port: endpoint.port || 80,
      path: endpoint.pathname + endpoint.search,
      method: "GET",
      agent: false,
      headers: {
        ...headers,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": key,
      },
    });
    const deadline = setTimeout(() => req.destroy(new Error("WebSocket handshake timed out")), headerTimeoutMs).unref();
    req.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    req.once("response", (res) => {
      clearTimeout(deadline);
      res.destroy();
      reject(new Error(`WebSocket upgrade rejected (HTTP ${res.statusCode})`));
    });
    req.once("upgrade", (res, socket, head) => {
      clearTimeout(deadline);
      if (res.statusCode !== 101 || res.httpVersion !== "1.1"
        || res.headers.upgrade?.toLowerCase() !== "websocket"
        || !hasToken(res.headers.connection, "upgrade")
        || res.headers["sec-websocket-accept"] !== acceptKey(key)
        || res.headers["sec-websocket-protocol"] != null || res.headers["sec-websocket-extensions"] != null) {
        socket.destroy();
        reject(new Error("Invalid WebSocket upgrade response"));
        return;
      }
      resolve(new RelayWebSocket(socket, head, true, limits));
    });
    req.end();
  });
}
