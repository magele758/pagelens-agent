/**
 * PageLens 外部 Agent 网关（本机部分）。
 *
 *   Agent / MCP 垫片 ──NDJSON──▶ ~/.pagelens/agent-bridge.sock（0600；Windows 命名管道）
 *                                   │  broker（Chrome 用 connectNative 拉起的 pagelens-host）
 *                                   ▼
 *                          Native Messaging port ──▶ 扩展 SW：bridge.call(request, { session })
 *
 * socket 帧（每行一个 JSON）：
 *   → {type:"hello", token, agentName, targetDeviceId?, profileMarker?}
 *        ← {type:"welcome", sessionId, protocol:2, tools, agent} | {type:"error", error}
 *   → {type:"call", callId?, request, targetDeviceId?, profileMarker?}  ← {type:"result", callId, response}
 *   ← {type:"event", event}                    （订阅后由扩展推送，见 extension/lib/bridge/events.js）
 * port 消息：{type:"bridge.call", sessionId, callId, token, agentName, request, targetDeviceId?, profileMarker?}
 *            ↔ {type:"bridge.result", sessionId, callId, response}
 *            ← {type:"bridge.event", sessionId|null, event}；→ {type:"bridge.session.closed", sessionId}（socket 断开）
 * broker 不校验 token：每次调用都把 token 交给扩展，由扩展按 token 记录判定 scope / origin。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const SOCKET_PROTOCOL = 2;
/** Chrome 限制 host → 扩展单条消息 1 MB。 */
export const MAX_PORT_MESSAGE_BYTES = 1024 * 1024;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_AGENT_NAME = 80;

export function defaultSocketPath({ env = process.env, platform = process.platform, home = os.homedir(), user } = {}) {
  if (env.PAGELENS_AGENT_SOCKET || env.PAGELENS_SOCKET) return env.PAGELENS_AGENT_SOCKET || env.PAGELENS_SOCKET;
  if (platform === "win32") {
    const name = String(user || os.userInfo().username || "user").replace(/[^A-Za-z0-9_.-]/g, "_");
    return `\\\\.\\pipe\\pagelens-agent-bridge-${name}`;
  }
  return path.join(home, ".pagelens", "agent-bridge.sock");
}

const isPipe = (p) => String(p).startsWith("\\\\.\\pipe\\");

/** NDJSON 读取；单行超过 maxBytes 时调 onOverflow 并停止。 */
export function createLineReader(onLine, { maxBytes = MAX_FRAME_BYTES, onOverflow = () => {} } = {}) {
  let buf = "";
  let dead = false;
  return (chunk) => {
    if (dead) return;
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
    if (Buffer.byteLength(buf) > maxBytes) {
      dead = true;
      buf = "";
      onOverflow();
    }
  };
}

function writeFrame(sock, obj) {
  if (sock.destroyed || !sock.writable) return;
  sock.write(`${JSON.stringify(obj)}\n`);
}

function brokerError(id, code, message, hint) {
  return { v: 1, id: id ?? null, ok: false, error: { code, message, retryable: false, ...(hint ? { hint } : {}) }, meta: {} };
}

function probeSocket(socketPath, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.connect(socketPath);
    const done = (occupied) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(occupied);
    };
    const timer = setTimeout(() => done(true), timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("error", (err) => done(err.code !== "ECONNREFUSED" && err.code !== "ENOENT"));
  });
}

function lstatIfExists(file) {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function readLockOwner(file) {
  try {
    return fs.readlinkSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function processAlive(pid) {
  const text = String(pid ?? "").trim();
  if (!/^[1-9]\d*$/.test(text)) return false;
  const n = Number(text);
  if (!Number.isInteger(n)) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sanitizeMeta(value) {
  if (value == null) return undefined;
  const s = String(value).replace(/[\u0000\r\n]/g, "").slice(0, 128);
  return s || undefined;
}

function pickMeta(override, fallback) {
  if (override != null) {
    const cleaned = sanitizeMeta(override);
    if (cleaned) return cleaned;
  }
  return sanitizeMeta(fallback);
}

export function createBroker({ socketPath = defaultSocketPath(), post, log = () => {} }) {
  const sessions = new Map();
  const pending = new Map();
  const lockDir = `${socketPath}.lock`;
  let server = null;
  let seq = 0;
  let listeningIno = null;
  let lockHeld = false;

  function alreadyRunning() {
    return new Error(`已有 PageLens 网关在 ${socketPath} 上运行（另一个 Chrome / profile 已启用网关？）`);
  }

  function readLockPid() {
    try {
      return fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim();
    } catch (err) {
      if (err?.code === "ENOENT") return "";
      throw err;
    }
  }

  function releaseLock() {
    if (!lockHeld) return;
    lockHeld = false;
    try {
      if (readLockPid() !== String(process.pid)) return;
      const releasedDir = `${lockDir}.released.${crypto.randomUUID()}`;
      fs.renameSync(lockDir, releasedDir);
      fs.rmSync(releasedDir, { recursive: true, force: true });
    } catch {
      /* leave a detached directory for later cleanup if removal fails */
    }
  }

  // Serialize lock creation and reaping so a rename can only move the owner we checked.
  function holdLockTransition(file = `${lockDir}.transition`) {
    const owner = `${process.pid}:${crypto.randomUUID()}`;
    for (;;) {
      try {
        fs.symlinkSync(owner, file);
        return () => fs.unlinkSync(file);
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }
      const prior = readLockOwner(file);
      if (!prior) continue;
      const [pid, nonce] = prior.split(":");
      if (!/^[a-f0-9-]{36}$/i.test(nonce) || processAlive(pid)) throw alreadyRunning();
      // Recover a transition abandoned by a crashed owner under that owner's own guard.
      const finishReaping = holdLockTransition(`${lockDir}.transition.${nonce}`);
      try {
        if (readLockOwner(file) === prior) fs.unlinkSync(file);
      } finally {
        finishReaping();
      }
    }
  }

  function acquireLock() {
    const finishTransition = holdLockTransition();
    try {
      const existing = lstatIfExists(lockDir);
      if (existing) {
        if (!existing.isDirectory() || processAlive(readLockPid())) throw alreadyRunning();
        const staleDir = `${lockDir}.stale.${process.pid}.${Date.now()}`;
        try {
          fs.renameSync(lockDir, staleDir);
          fs.rmSync(staleDir, { recursive: true, force: true });
        } catch (err) {
          // The owner may have released the lock since the ownership check.
          if (err?.code !== "ENOENT" && lstatIfExists(lockDir)) throw err;
        }
      }
      fs.mkdirSync(lockDir, { mode: 0o700 });
      try {
        fs.writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`, { mode: 0o600 });
        lockHeld = true;
      } catch (err) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        throw err;
      }
    } finally {
      finishTransition();
    }
  }

  function forward(session, request, kind, clientCallId, override) {
    const callId = `b${++seq}`;
    const msg = {
      type: "bridge.call",
      sessionId: session.sessionId,
      callId,
      token: session.token,
      agentName: session.agentName,
      request,
    };
    const targetDeviceId = pickMeta(override?.targetDeviceId, session.targetDeviceId);
    const profileMarker = pickMeta(override?.profileMarker, session.profileMarker);
    if (targetDeviceId) msg.targetDeviceId = targetDeviceId;
    if (profileMarker) msg.profileMarker = profileMarker;
    if (Buffer.byteLength(JSON.stringify(msg)) > MAX_PORT_MESSAGE_BYTES) {
      const response = brokerError(request?.id, "BAD_REQUEST", "请求超过 1 MB（Chrome Native Messaging 上限）。", "大段 HTML 先写到本机文件，再用 inbox htmlFile 或分段发送。");
      deliver(session, kind, clientCallId, response);
      return;
    }
    pending.set(callId, { sessionId: session.sessionId, kind, clientCallId });
    post(msg);
  }

  function deliver(session, kind, clientCallId, response) {
    if (kind === "hello") {
      if (response?.ok) {
        session.welcomed = true;
        writeFrame(session.sock, {
          type: "welcome",
          sessionId: session.sessionId,
          protocol: SOCKET_PROTOCOL,
          tools: response.result?.tools || [],
          agent: response.result?.agent || null,
        });
      } else {
        writeFrame(session.sock, { type: "error", error: response?.error || { code: "UNAUTHORIZED", message: "握手失败" } });
        session.sock.end();
      }
      return;
    }
    writeFrame(session.sock, { type: "result", callId: clientCallId ?? null, response });
  }

  function handleFrame(session, line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      writeFrame(session.sock, { type: "error", error: { code: "BAD_REQUEST", message: "帧不是合法 JSON。" } });
      return;
    }
    if (frame?.type === "hello") {
      if (session.helloSent) {
        writeFrame(session.sock, { type: "error", error: { code: "BAD_REQUEST", message: "重复 hello。" } });
        return;
      }
      session.helloSent = true;
      session.token = String(frame.token || "");
      session.agentName = String(frame.agentName || "").slice(0, MAX_AGENT_NAME);
      session.targetDeviceId = sanitizeMeta(frame.targetDeviceId);
      session.profileMarker = sanitizeMeta(frame.profileMarker);
      forward(session, { id: `hello-${session.sessionId}`, tool: "list_tools", args: {} }, "hello");
      return;
    }
    if (frame?.type === "call") {
      if (!session.welcomed) {
        const response = brokerError(frame.request?.id, "UNAUTHORIZED", "先发 hello 并等到 welcome。");
        writeFrame(session.sock, { type: "result", callId: frame.callId ?? null, response });
        return;
      }
      forward(session, frame.request, "call", frame.callId, frame);
      return;
    }
    if (frame?.type === "ping") {
      writeFrame(session.sock, { type: "pong" });
      return;
    }
    writeFrame(session.sock, { type: "error", error: { code: "BAD_REQUEST", message: `未知帧类型：${frame?.type ?? "(空)"}` } });
  }

  function onConnection(sock) {
    const session = { sessionId: crypto.randomUUID(), sock, token: "", agentName: "", helloSent: false, welcomed: false };
    sessions.set(session.sessionId, session);
    const feed = createLineReader((line) => handleFrame(session, line), {
      onOverflow: () => {
        writeFrame(sock, { type: "error", error: { code: "BAD_REQUEST", message: "单帧过大。" } });
        sock.destroy();
      },
    });
    sock.on("data", feed);
    sock.on("error", () => {});
    sock.on("close", () => {
      sessions.delete(session.sessionId);
      for (const [id, p] of pending) if (p.sessionId === session.sessionId) pending.delete(id);
      if (session.helloSent) {
        try {
          post({ type: "bridge.session.closed", sessionId: session.sessionId });
        } catch {
          /* Chrome 端口已断开 */
        }
      }
    });
  }

  async function close() {
    for (const s of sessions.values()) s.sock.destroy();
    sessions.clear();
    pending.clear();
    // server.close() unlinks the bound path by name. Move a replacement aside first.
    let parked = null;
    if (!isPipe(socketPath) && listeningIno != null) {
      try {
        const st = fs.lstatSync(socketPath);
        if (!(st.isSocket() && st.ino === listeningIno)) {
          parked = `${socketPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.park`;
          fs.renameSync(socketPath, parked);
        }
      } catch {
        /* ENOENT: path already gone */
      }
    }
    if (server) {
      const current = server;
      server = null;
      await new Promise((resolve) => current.close(() => resolve()));
    }
    if (parked) {
      try {
        if (!fs.existsSync(socketPath)) fs.renameSync(parked, socketPath);
      } catch {
        /* keep the parked file; do not delete a foreign socket */
      }
    } else if (!isPipe(socketPath) && listeningIno != null) {
      try {
        const st = fs.lstatSync(socketPath);
        if (st.isSocket() && st.ino === listeningIno) fs.unlinkSync(socketPath);
      } catch {
        /* gone */
      }
    }
    listeningIno = null;
    releaseLock();
  }

  return {
    socketPath,
    async start() {
      if (!isPipe(socketPath)) {
        fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        const stale = lstatIfExists(socketPath);
        const staleInode = stale?.ino;
        if (stale && (!stale.isSocket() || (await probeSocket(socketPath)))) throw alreadyRunning();
        acquireLock();
        try {
          const current = lstatIfExists(socketPath);
          if (current) {
            if (!current.isSocket() || current.ino !== staleInode || current.dev !== stale?.dev) throw alreadyRunning();
            fs.unlinkSync(socketPath);
          }
        } catch (err) {
          releaseLock();
          throw err;
        }
      }
      server = net.createServer(onConnection);
      try {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, () => {
            server.off("error", reject);
            resolve();
          });
        });
      } catch (err) {
        const current = server;
        server = null;
        if (current) await new Promise((resolve) => current.close(() => resolve()));
        if (listeningIno == null) releaseLock();
        throw err;
      }
      if (!isPipe(socketPath)) {
        try {
          fs.chmodSync(socketPath, 0o600);
          listeningIno = fs.statSync(socketPath).ino;
          fs.writeFileSync(path.join(lockDir, "inode"), `${listeningIno}\n`, { mode: 0o600 });
        } catch (err) {
          await close();
          throw err;
        }
      }
      log(`broker listening on ${socketPath}`);
    },
    handleExtensionMessage(msg) {
      if (msg?.type === "bridge.result") {
        const p = pending.get(msg.callId);
        if (!p) return;
        pending.delete(msg.callId);
        const session = sessions.get(p.sessionId);
        if (session) deliver(session, p.kind, p.clientCallId, msg.response);
        return;
      }
      if (msg?.type === "bridge.event") {
        const targets = msg.sessionId ? [sessions.get(msg.sessionId)].filter(Boolean) : [...sessions.values()];
        for (const s of targets) if (s.welcomed) writeFrame(s.sock, { type: "event", event: msg.event });
      }
    },
    sessionCount: () => sessions.size,
    close,
  };
}

export class GatewayUnavailableError extends Error {
  constructor(socketPath, cause) {
    super(
      `PageLens 网关未运行（${socketPath}）。请确认：Chrome 已打开；PageLens 设置 → 外部 Agent 已启用网关且至少有一个有效 token；` +
        `Native Host 已登记（node native/install-native-host.mjs）。${cause ? `（${cause}）` : ""}`,
    );
    this.name = "GatewayUnavailableError";
    this.code = "GATEWAY_UNAVAILABLE";
  }
}

/** 连 socket → hello → welcome。返回 { sessionId, tools, agent, call(request), close(), closed }。 */
export function connectGateway({
  socketPath = defaultSocketPath(),
  token,
  agentName = "",
  timeoutMs = 5000,
  onEvent = () => {},
  onClose = () => {},
  targetDeviceId,
  profileMarker,
} = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    const pending = new Map();
    let seq = 0;
    let client = null;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new GatewayUnavailableError(socketPath, "握手超时：扩展没有响应")), timeoutMs);

    const feed = createLineReader((line) => {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      if (!client) {
        if (frame.type === "welcome") {
          settled = true;
          clearTimeout(timer);
          client = {
            sessionId: frame.sessionId,
            protocol: frame.protocol,
            tools: frame.tools || [],
            agent: frame.agent || null,
            closed: false,
            call(request, { timeoutMs: callTimeout = 130_000, targetDeviceId: callDevice, profileMarker: callMarker } = {}) {
              if (client.closed) return Promise.reject(new GatewayUnavailableError(socketPath, "连接已断开"));
              const callId = `c${++seq}`;
              return new Promise((res, rej) => {
                const t = setTimeout(() => {
                  pending.delete(callId);
                  rej(new Error(`调用 ${request?.tool} 超时`));
                }, callTimeout);
                pending.set(callId, { res, rej, t });
                const frame = { type: "call", callId, request };
                const device = sanitizeMeta(callDevice);
                const marker = sanitizeMeta(callMarker);
                if (device) frame.targetDeviceId = device;
                if (marker) frame.profileMarker = marker;
                writeFrame(sock, frame);
              });
            },
            close() {
              sock.end();
            },
          };
          resolve(client);
        } else if (frame.type === "error") {
          const err = new Error(frame.error?.message || "网关拒绝连接");
          err.code = frame.error?.code || "UNAUTHORIZED";
          err.hint = frame.error?.hint;
          fail(err);
        }
        return;
      }
      if (frame.type === "result") {
        const p = pending.get(frame.callId);
        if (!p) return;
        pending.delete(frame.callId);
        clearTimeout(p.t);
        p.res(frame.response);
      } else if (frame.type === "event") {
        onEvent(frame.event);
      }
    });

    sock.on("connect", () => {
      const hello = { type: "hello", token: String(token || ""), agentName: String(agentName || "") };
      const device = sanitizeMeta(targetDeviceId);
      const marker = sanitizeMeta(profileMarker);
      if (device) hello.targetDeviceId = device;
      if (marker) hello.profileMarker = marker;
      writeFrame(sock, hello);
    });
    sock.on("data", feed);
    sock.on("error", (err) => {
      if (!client) fail(new GatewayUnavailableError(socketPath, err.code || err.message));
    });
    sock.on("close", () => {
      if (!client) {
        fail(new GatewayUnavailableError(socketPath, "连接被关闭"));
        return;
      }
      client.closed = true;
      for (const p of pending.values()) {
        clearTimeout(p.t);
        p.rej(new GatewayUnavailableError(socketPath, "连接已断开"));
      }
      pending.clear();
      onClose();
    });
  });
}
