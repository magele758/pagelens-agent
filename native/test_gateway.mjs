/**
 * 网关端到端：spawn pagelens-host（模拟 Chrome connectNative 的 stdio 端口）→ broker socket →
 * 直连客户端 / MCP 垫片。扩展一侧用真实 createBridge + token 鉴权，chrome API 用假的。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { HOST_NAME, encodeMessage, tryReadMessage } from "./pagelens-host.mjs";
import { connectGateway, createBroker, defaultSocketPath } from "./gateway.mjs";
import { MCP_SERVER_NAME, agentSlug, browserUserDataDirs, hostWrapperPath, hostWrapperSource, mcpConfigSnippets, saveTokenFile, writeCursorConfig } from "./install-native-host.mjs";
import { createBridge } from "../extension/lib/bridge/index.js";
import { createTokenRecord, generateToken } from "../extension/lib/bridge/auth.js";
import { createAuditLog } from "../extension/lib/bridge/audit.js";
import { DEFAULT_ALLOWED_ORIGINS } from "../extension/lib/bridge/policy.js";

const hostPath = fileURLToPath(new URL("./pagelens-host.mjs", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-gw-"));
const socketPath = path.join(tmp, "bridge.sock");
const children = [];

function cleanup() {
  for (const c of children) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error(`timeout: ${what}`)), ms);
    }),
  ]);
}

// ---- fake extension side ----
const tokens = [];
async function mint(name, scopes, origins) {
  const { token, record } = await createTokenRecord({ name, scopes, origins });
  tokens.push(record);
  return { token, record };
}
const readOnly = await mint("reader", ["tabs:read", "page:read"], ["http://localhost:*"]);
const full = await mint("cursor", ["tabs:read", "page:read", "page:act", "host:fs"], ["*"]);

const TABS = new Map([
  [1, { id: 1, windowId: 1, active: true, title: "Local", url: "http://localhost:8080/" }],
  [3, { id: 3, windowId: 1, active: false, title: "Bank", url: "https://bank.example/" }],
]);
const audit = createAuditLog({ load: async () => [], save: async () => true });
const bridge = createBridge({
  getSettings: async () => ({ agentBridgeEnabled: false, agentBridgeOrigins: [...DEFAULT_ALLOWED_ORIGINS], agentGatewayEnabled: true }),
  getAgentTokens: async () => tokens,
  auditLog: audit,
  tabs: {
    get: async (id) => {
      if (!TABS.has(id)) throw new Error(`No tab with id: ${id}`);
      return TABS.get(id);
    },
    query: async () => [...TABS.values()],
    create: async (props) => ({ id: 99, ...props }),
    update: async (id, props) => ({ id, ...props }),
  },
  inject: async () => ({ count: 0, items: [] }),
  runJs: async () => ({ ok: true, value: 1 }),
  cdp: { send: async (_tabId, method) => (method === "Page.captureScreenshot" ? { data: "/9j/AAAA" } : {}) },
  clipboard: { write: async () => ({ via: "fake" }) },
  platform: () => "other",
  sleep: async () => {},
  now: () => Date.now(),
  extensionVersion: () => "test",
});

/** 像 Chrome 一样拉起 host 并通过 stdio 帧对话；bridge.call 交给真实 bridge。 */
function spawnHostAsChrome(sock = socketPath) {
  const child = spawn(process.execPath, [hostPath, "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PAGELENS_SOCKET: sock },
  });
  children.push(child);
  const waiters = [];
  const inbox = [];
  let buf = Buffer.alloc(0);
  child.stdout.on("data", async (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let parsed;
    while ((parsed = tryReadMessage(buf))) {
      buf = parsed.rest;
      const msg = parsed.msg;
      if (msg.type === "bridge.call") {
        const response = await bridge.call(msg.request, {
          session: { token: msg.token, sessionId: msg.sessionId, agentName: msg.agentName },
        });
        child.stdin.write(encodeMessage({ type: "bridge.result", sessionId: msg.sessionId, callId: msg.callId, response }));
        continue;
      }
      if (msg.type === "bridge.session.closed") {
        bridge.closeSession(msg.sessionId);
        continue;
      }
      const i = waiters.findIndex((w) => w.match(msg));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else inbox.push(msg);
    }
  });
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  return {
    child,
    exited,
    stderr: () => stderr,
    send: (msg) => child.stdin.write(encodeMessage(msg)),
    next(match) {
      const i = inbox.findIndex(match);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
  };
}

async function leaveStaleGateway(sock) {
  const owner = spawnHostAsChrome(sock);
  owner.send({ type: "broker.start" });
  const started = await withTimeout(owner.next((m) => m.type === "broker.ready" || m.type === "broker.error"), 5000, "stale gateway start");
  assert.equal(started.type, "broker.ready", JSON.stringify(started));
  owner.child.kill("SIGKILL");
  await withTimeout(owner.exited, 5000, "stale gateway exit");
  assert.ok(fs.lstatSync(sock).isSocket());
  return owner.child.pid;
}

function spawnMcp(args, env) {
  const child = spawn(process.execPath, [hostPath, "--mcp", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PAGELENS_TOKEN: "", ...env },
  });
  children.push(child);
  let buf = "";
  const pending = new Map();
  const notes = [];
  const noteWaiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id == null && msg.method) {
        notes.push(msg);
        for (const w of noteWaiters.splice(0)) w();
        continue;
      }
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  let seq = 0;
  return {
    child,
    rpc(method, params = {}) {
      const id = ++seq;
      const p = new Promise((resolve) => pending.set(id, resolve));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return withTimeout(p, 8000, `mcp ${method}`);
    },
    notes,
    async waitNotes(n) {
      while (notes.length < n) await withTimeout(new Promise((r) => noteWaiters.push(r)), 5000, `mcp notifications (${notes.length}/${n})`);
      return notes;
    },
  };
}

try {
  assert.equal(HOST_NAME, "com.pagelens.agent.host");
  assert.equal(hostWrapperPath(tmp), path.join(tmp, ".pagelens", "pagelens-agent-host"));
  assert.equal(MCP_SERVER_NAME, "pagelens-agent");
  assert.equal(defaultSocketPath({ env: {}, platform: "linux", home: "/home/u" }), "/home/u/.pagelens/agent-bridge.sock");
  assert.equal(defaultSocketPath({ env: {}, platform: "win32", user: "a b" }), "\\\\.\\pipe\\pagelens-agent-bridge-a_b");
  assert.equal(defaultSocketPath({ env: { PAGELENS_SOCKET: "/x.sock" }, platform: "linux", home: "/home/u" }), "/x.sock");
  assert.equal(defaultSocketPath({ env: { PAGELENS_AGENT_SOCKET: "/agent.sock" }, platform: "linux", home: "/home/u" }), "/agent.sock");
  assert.equal(
    defaultSocketPath({ env: { PAGELENS_AGENT_SOCKET: "/agent.sock", PAGELENS_SOCKET: "/x.sock" }, platform: "linux", home: "/home/u" }),
    "/agent.sock",
  );

  // ---- gateway not running: clear MCP error ----
  {
    const mcp = spawnMcp([], { PAGELENS_TOKEN: full.token, PAGELENS_SOCKET: path.join(tmp, "missing.sock") });
    const init = await mcp.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.protocolVersion, "2024-11-05");
    const list = await mcp.rpc("tools/list");
    assert.ok(list.error && /网关未运行/.test(list.error.message), "gateway down → clear error: " + JSON.stringify(list));
    mcp.child.kill();
  }

  // ---- broker start ----
  const host = spawnHostAsChrome();
  bridge.events.setSink((sessionId, event) => host.send({ type: "bridge.event", sessionId, event }));
  host.send({ type: "broker.start", protocol: 2 });
  const ready = await withTimeout(host.next((m) => m.type === "broker.ready" || m.type === "broker.error"), 5000, "broker.ready");
  assert.equal(ready.type, "broker.ready", JSON.stringify(ready));
  assert.equal(ready.socketPath, socketPath);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600, "socket is 0600");

  // one-shot ops still work on the long-lived port
  host.send({ op: "ping" });
  const pong = await withTimeout(host.next((m) => m.op === "ping"), 5000, "ping on port");
  assert.ok(pong.ok);

  // second broker on the same socket refuses instead of hijacking it
  {
    const other = spawnHostAsChrome();
    other.send({ type: "broker.start" });
    const res = await withTimeout(other.next((m) => m.type), 5000, "second broker");
    assert.equal(res.type, "broker.error");
    assert.match(res.error, /已有 PageLens 网关/);
    other.child.stdin.end();
    await other.exited;
    assert.ok(fs.existsSync(socketPath), "losing broker must not unlink the live socket");
  }

  // ---- direct socket client ----
  await assert.rejects(connectGateway({ socketPath, token: "plk_nope" }), (e) => e.code === "UNAUTHORIZED");
  const reader = await connectGateway({ socketPath, token: readOnly.token, agentName: "script" });
  const names = reader.tools.map((t) => t.name);
  assert.ok(names.includes("list_tabs") && names.includes("screenshot") && names.includes("audit_log"), names.join());
  assert.ok(!names.includes("run_js") && !names.includes("paste_rich_trusted"), "scope-filtered tools");
  assert.equal(reader.agent.name, "reader");
  assert.ok(!("hash" in reader.agent), "hash never leaves the extension");

  const tabs = await reader.call({ id: "t1", tool: "list_tabs", args: {} });
  assert.ok(tabs.ok);
  assert.deepEqual(tabs.result.map((t) => t.id), [1], "only token origins visible");
  const js = await reader.call({ id: "t2", tool: "run_js", args: { tabId: 1, code: "1" } });
  assert.equal(js.error.code, "SCOPE_DENIED");
  const bank = await reader.call({ id: "t3", tool: "screenshot", args: { tabId: 3 } });
  assert.equal(bank.error.code, "ORIGIN_NOT_ALLOWED");
  const log = await reader.call({ id: "t4", tool: "audit_log", args: {} });
  assert.ok(log.ok && log.result.entries.length >= 3 && log.result.entries.every((e) => e.agent === "reader"));

  // ---- MCP shim (token file) ----
  const tokenFile = path.join(tmp, "cursor.token");
  fs.writeFileSync(tokenFile, `${full.token}\n`, { mode: 0o600 });
  const mcp = spawnMcp(["--token-file", tokenFile], { PAGELENS_SOCKET: socketPath });
  const mcpInit = await mcp.rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: { experimental: { "pagelens/events": {} } },
    clientInfo: { name: "cursor", version: "1" },
  });
  assert.deepEqual(mcpInit.result.capabilities.logging, {}, "logging capability declared for event notifications");
  assert.ok(mcpInit.result.capabilities.experimental["pagelens/events"]);
  const list = await mcp.rpc("tools/list");
  const mcpNames = list.result.tools.map((t) => t.name);
  assert.ok(mcpNames.includes("screenshot") && mcpNames.includes("trusted_click"), mcpNames.join());
  assert.ok(mcpNames.includes("read_file") && !mcpNames.includes("exec_command"), "host:fs yes, host:shell no");
  assert.ok(!mcpNames.includes("list_tools"));
  assert.ok(list.result.tools.every((t) => t.inputSchema?.type === "object"));

  const shot = await mcp.rpc("tools/call", { name: "screenshot", arguments: { tabId: 3 } });
  assert.equal(shot.result.isError, false, JSON.stringify(shot));
  const image = shot.result.content.find((c) => c.type === "image");
  assert.ok(image && image.mimeType === "image/jpeg" && image.data === "/9j/AAAA", "screenshot → MCP image");

  const shell = await mcp.rpc("tools/call", { name: "exec_command", arguments: { command: "echo hi" } });
  assert.ok(shell.result.isError && /SCOPE_DENIED/.test(shell.result.content[0].text));
  fs.writeFileSync(path.join(tmp, "note.md"), "hello-fs");
  const file = await mcp.rpc("tools/call", { name: "read_file", arguments: { path: tmp, rel: "note.md" } });
  assert.equal(file.result.content[0].text, "hello-fs");

  const bad = await mcp.rpc("tools/call", { name: "run_js", arguments: { tabId: 1, code: "1" } });
  assert.ok(bad.result.isError && /SCOPE_DENIED/.test(bad.result.content[0].text));

  // ---- P3: two concurrent socket sessions + events + leases + MCP notifications ----
  {
    const seenR = [];
    const seenF = [];
    const r2 = await connectGateway({ socketPath, token: readOnly.token, agentName: "watcher", onEvent: (e) => seenR.push(e) });
    const f2 = await connectGateway({ socketPath, token: full.token, agentName: "claude", onEvent: (e) => seenF.push(e) });
    assert.notEqual(r2.sessionId, f2.sessionId);
    assert.ok(r2.tools.some((t) => t.name === "events_poll") && f2.tools.some((t) => t.name === "tab_claim"));
    const [subR, subF] = await Promise.all([
      r2.call({ id: "s1", tool: "events_subscribe", args: { types: ["tab.updated"] } }),
      f2.call({ id: "s1", tool: "events_subscribe", args: { types: ["tab.*", "dialog.opened"] } }),
    ]);
    assert.ok(subR.ok && subF.ok, JSON.stringify([subR, subF]));
    assert.equal(subR.result.push, true);
    const mcpSub = await mcp.rpc("tools/call", { name: "events_subscribe", arguments: { types: ["tab.updated"] } });
    assert.equal(mcpSub.result.isError, false, JSON.stringify(mcpSub));

    await bridge.events.emit({ type: "tab.updated", tabId: 3, url: "https://bank.example/", title: "Bank", status: "complete" });
    await bridge.events.emit({ type: "tab.updated", tabId: 1, url: "http://localhost:8080/", title: "Local", status: "complete" });
    const until = async (fn, what) => {
      for (let i = 0; i < 100 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.ok(fn(), what);
    };
    await until(() => seenF.length >= 2 && seenR.length >= 1, "event frames relayed to both sessions");
    assert.deepEqual(seenR.map((e) => e.url), ["http://localhost:8080/"], "localhost token never gets the bank tab");
    assert.deepEqual(seenF.map((e) => [e.seq, e.tabId]), [[1, 3], [2, 1]]);
    const polled = await r2.call({ id: "p1", tool: "events_poll", args: {} });
    assert.deepEqual(polled.result.events.map((e) => e.seq), [1], "ring buffer matches pushed frames");

    const notes = await mcp.waitNotes(4);
    const logs = notes.filter((n) => n.method === "notifications/message");
    const custom = notes.filter((n) => n.method === "notifications/pagelens/event");
    assert.equal(logs.length, 2);
    assert.equal(logs[0].params.level, "info");
    assert.equal(logs[0].params.logger, "pagelens");
    assert.equal(logs[0].params.data.url, "https://bank.example/");
    assert.deepEqual(custom.map((n) => n.params.event.tabId), [3, 1]);
    const setLevel = await mcp.rpc("logging/setLevel", { level: "warning" });
    assert.deepEqual(setLevel.result, {});
    await bridge.events.emit({ type: "tab.updated", tabId: 1, url: "http://localhost:8080/2", status: "complete" });
    await mcp.waitNotes(5);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(mcp.notes.slice(4).map((n) => n.method), ["notifications/pagelens/event"], "level above info mutes notifications/message");

    // leases across sessions
    const claim = await f2.call({ id: "c1", tool: "tab_claim", args: { tabId: 1 } });
    assert.ok(claim.ok, JSON.stringify(claim));
    const leased = await mcp.rpc("tools/call", { name: "set_input_value", arguments: { tabId: 1, selector: "#q", value: "x" } });
    assert.ok(leased.result.isError && /TAB_LEASED/.test(leased.result.content[0].text) && /claude/.test(leased.result.content[0].text), JSON.stringify(leased));
    const readStill = await mcp.rpc("tools/call", { name: "query_dom", arguments: { tabId: 1, selector: "h1" } });
    assert.equal(readStill.result.isError, false, "reads ignore leases");

    // closing a socket session releases its lease and subscription in the extension
    f2.close();
    r2.close();
    await until(() => bridge.leases.size() === 0 && bridge.events.sessionCount() === 1, "session close propagated to the extension");
    const freed = await mcp.rpc("tools/call", { name: "set_input_value", arguments: { tabId: 1, selector: "#q", value: "x" } });
    assert.ok(!/TAB_LEASED/.test(freed.result.content[0].text), JSON.stringify(freed));
  }

  // revoke takes effect on the next call of an open session
  tokens.splice(tokens.indexOf(full.record), 1, { ...full.record, revokedAt: Date.now() });
  const revoked = await mcp.rpc("tools/call", { name: "list_tabs", arguments: {} });
  assert.ok(revoked.result.isError && /UNAUTHORIZED/.test(revoked.result.content[0].text));

  const entries = await audit.list({ agentId: full.record.id });
  assert.ok(entries.some((e) => e.tool === "screenshot" && e.ok && e.origin === "https://bank.example"));
  assert.ok(entries.some((e) => e.code === "UNAUTHORIZED") || (await audit.list()).some((e) => e.code === "UNAUTHORIZED"));

  // ---- Chrome disconnects → broker exits and removes the socket ----
  reader.close();
  host.child.stdin.end();
  const code = await withTimeout(host.exited, 5000, "host exit");
  assert.equal(code, 0);
  assert.ok(!fs.existsSync(socketPath), "socket removed on exit");

  const after = await mcp.rpc("tools/call", { name: "list_tabs", arguments: {} });
  assert.ok(after.result.isError && /网关未运行|断开/.test(after.result.content[0].text), JSON.stringify(after));
  mcp.child.kill();

  // ---- installer: token file 0600 + MCP config snippets ----
  const fakeHome = path.join(tmp, "home");
  const plain = generateToken();
  assert.equal(agentSlug("My Cursor!"), "my-cursor");
  assert.throws(() => saveTokenFile("cursor", "not-a-token", fakeHome), /plk_/);
  const saved = saveTokenFile("Cursor", plain, fakeHome);
  assert.equal(saved, path.join(fakeHome, ".pagelens", "agent-tokens", "cursor.token"));
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(saved)).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(saved, "utf8").trim(), plain);
  const snip = mcpConfigSnippets("cursor", { home: fakeHome, nodePath: "/usr/bin/node", host: "/opt/pl/host.mjs" });
  assert.deepEqual(snip.cursor.mcpServers["pagelens-agent"], {
    command: "/usr/bin/node",
    args: ["/opt/pl/host.mjs", "--mcp", "--token-file", saved],
  });
  assert.equal(snip.claude, `claude mcp add --scope user pagelens-agent -- /usr/bin/node /opt/pl/host.mjs --mcp --token-file ${saved}`);
  assert.match(snip.codex, /^\[mcp_servers\.pagelens-agent\]/);
  const cursorFile = path.join(fakeHome, ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: { other: { command: "x" } }, extra: 1 }));
  writeCursorConfig(snip.cursor, cursorFile);
  const merged = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
  assert.equal(merged.extra, 1);
  assert.ok(merged.mcpServers.other && merged.mcpServers["pagelens-agent"]);
  fs.writeFileSync(cursorFile, "{broken");
  assert.throws(() => writeCursorConfig(snip.cursor, cursorFile), /不是合法 JSON/);
  assert.equal(fs.readFileSync(cursorFile, "utf8"), "{broken");

  const wrapper = hostWrapperSource({ nodePath: "/usr/bin/node", hostPath: "/opt/pagelens-host.mjs", pathEnv: "/usr/bin" });
  assert.match(wrapper, /exec "\/usr\/bin\/node" "\/opt\/pagelens-host\.mjs" "\$@"\n$/);
  assert.equal(wrapper, '#!/bin/sh\nexport PATH="/usr/bin"\nexec "/usr/bin/node" "/opt/pagelens-host.mjs" "$@"\n');
  const escapedWrapper = hostWrapperSource({
    nodePath: "/usr/bin/node",
    hostPath: '/opt/pa$`g\\host.mjs',
    pathEnv: '/usr/bin/$`bin',
  });
  assert.equal(escapedWrapper, '#!/bin/sh\nexport PATH="/usr/bin/\\$\\`bin"\nexec "/usr/bin/node" "/opt/pa\\$\\`g\\\\host.mjs" "$@"\n');

  const shellValue = '/usr/bin/with $HOME `echo unsafe` "quoted" \\slash\nline\rreturn';
  const roundTripWrapper = hostWrapperSource({
    nodePath: "/bin/sh",
    hostPath: "-c",
    pathEnv: shellValue,
  });
  const roundTripResult = await new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", roundTripWrapper, "wrapper", 'printf "%s" "$PATH"']);
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output: Buffer.concat(chunks) }));
  });
  assert.equal(roundTripResult.code, 0);
  assert.deepEqual(roundTripResult.output, Buffer.from(shellValue));
  assert.throws(() => hostWrapperSource({ nodePath: "/bin/true", hostPath: "\0", pathEnv: "/usr/bin" }), /NUL/);
  const macDirs = browserUserDataDirs({ platform: "darwin", home: "/Users/u" });
  for (const suffix of ["Microsoft Edge", "BraveSoftware/Brave-Browser", "Arc/User Data", "com.operasoftware.Opera", "Vivaldi"]) {
    assert.ok(macDirs.some((dir) => dir.endsWith(suffix)), suffix);
  }
  const linuxDirs = browserUserDataDirs({ platform: "linux", home: "/home/u" });
  for (const suffix of [".config/google-chrome-beta", ".config/microsoft-edge", ".config/BraveSoftware/Brave-Browser", ".config/opera", ".config/vivaldi", ".config/arc"]) {
    assert.ok(linuxDirs.some((dir) => dir.endsWith(suffix)), suffix);
  }
  assert.throws(() => browserUserDataDirs({ platform: "win32", home: "/x" }), /暂不支持/);

  // Concurrent lock: one winner, losers must not delete the live socket.
  {
    const sock = path.join(tmp, "race.sock");
    const brokers = Array.from({ length: 8 }, () => createBroker({ socketPath: sock, post() {} }));
    const results = await Promise.all(brokers.map((broker) => broker.start().then(() => "ok", (err) => err)));
    const wins = results.filter((result) => result === "ok");
    assert.equal(wins.length, 1, `exactly one broker wins: ${results.map((result) => (result === "ok" ? "ok" : result.message)).join(" | ")}`);
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
    await Promise.all(brokers.map(async (broker, index) => {
      if (results[index] !== "ok") await broker.close();
    }));
    assert.ok(fs.existsSync(sock), "losing brokers must not unlink the live socket");
    const winner = brokers[results.findIndex((result) => result === "ok")];
    const ownedIno = fs.statSync(sock).ino;
    fs.unlinkSync(sock);
    const replacement = net.createServer();
    await new Promise((resolve, reject) => {
      replacement.once("error", reject);
      replacement.listen(sock, resolve);
    });
    const replacedIno = fs.statSync(sock).ino;
    assert.notEqual(ownedIno, replacedIno);
    await winner.close();
    assert.ok(fs.existsSync(sock), "close must not unlink a replacement inode");
    assert.equal(fs.statSync(sock).ino, replacedIno);
    assert.ok(!fs.existsSync(`${sock}.lock`), "owner releases the lock directory");
    await new Promise((resolve) => replacement.close(resolve));
    fs.rmSync(sock, { force: true });
  }

  // Concurrent recovery after a crash reaps stale paths and preserves the winner's lock.
  {
    const sock = path.join(tmp, "stale.sock");
    const lockDir = `${sock}.lock`;
    const deadOwner = await leaveStaleGateway(sock);
    fs.symlinkSync(`${deadOwner}:${randomUUID()}`, `${lockDir}.transition`);
    const contenders = Array.from({ length: 4 }, () => spawnHostAsChrome(sock));
    const outcomes = await Promise.all(contenders.map((contender) => {
      contender.send({ type: "broker.start" });
      return withTimeout(contender.next((m) => m.type === "broker.ready" || m.type === "broker.error"), 5000, "stale lock recovery");
    }));
    const winner = contenders[outcomes.findIndex((m) => m.type === "broker.ready")];
    assert.equal(outcomes.filter((m) => m.type === "broker.ready").length, 1, JSON.stringify(outcomes));
    assert.equal(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim(), String(winner.child.pid));
    assert.equal(fs.readFileSync(path.join(lockDir, "inode"), "utf8").trim(), String(fs.lstatSync(sock).ino));
    assert.ok(!fs.readdirSync(tmp).some((name) => name.startsWith(`${path.basename(lockDir)}.`)), "recovery cleans transition and stale paths");
    await Promise.all(contenders.map(async (contender) => {
      if (contender === winner) return;
      contender.child.stdin.end();
      await withTimeout(contender.exited, 5000, "losing gateway exit");
    }));
    assert.equal(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim(), String(winner.child.pid));
    assert.ok(fs.lstatSync(sock).isSocket());
    winner.child.stdin.end();
    await withTimeout(winner.exited, 5000, "recovered gateway exit");
  }

  // An inode change between the probe and cleanup must preserve the replacement socket.
  {
    const sock = path.join(tmp, "inode.sock");
    const standby = path.join(tmp, "standby.sock");
    await leaveStaleGateway(sock);
    fs.rmSync(`${sock}.lock`, { recursive: true });
    const replacement = net.createServer();
    await new Promise((resolve, reject) => {
      replacement.once("error", reject);
      replacement.listen(standby, resolve);
    });
    const replacementIno = fs.lstatSync(standby).ino;
    assert.notEqual(fs.lstatSync(sock).ino, replacementIno);
    const connect = net.connect;
    const probe = mock.method(net, "connect", (target, ...args) => {
      const connection = connect(target, ...args);
      if (target === sock) {
        connection.once("error", () => {
          fs.renameSync(sock, `${sock}.retired`);
          fs.renameSync(standby, sock);
        });
      }
      return connection;
    });
    const broker = createBroker({ socketPath: sock, post() {} });
    try {
      await assert.rejects(broker.start(), /已有 PageLens 网关/);
      assert.equal(fs.lstatSync(sock).ino, replacementIno);
      assert.ok(!fs.existsSync(`${sock}.lock`), "failed startup releases its lock");
    } finally {
      probe.mock.restore();
      await broker.close();
      await new Promise((resolve) => replacement.close(resolve));
    }
  }

  // Optional targetDeviceId / profileMarker ride hello and per-call frames; omitted fields stay omitted.
  {
    const sock = path.join(tmp, "meta.sock");
    const seen = [];
    const broker = createBroker({ socketPath: sock, post: (msg) => seen.push(msg) });
    await broker.start();
    const pending = connectGateway({
      socketPath: sock,
      token: "plk_meta",
      agentName: "meta",
      targetDeviceId: "pl-device-1",
      profileMarker: "profile-a",
      timeoutMs: 2000,
    });
    for (let i = 0; i < 50 && seen.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(seen[0]?.type, "bridge.call");
    assert.equal(seen[0].targetDeviceId, "pl-device-1");
    assert.equal(seen[0].profileMarker, "profile-a");
    assert.equal(seen[0].agentName, "meta");
    broker.handleExtensionMessage({
      type: "bridge.result",
      callId: seen[0].callId,
      response: { ok: true, result: { tools: [], agent: { name: "meta", scopes: [] } } },
    });
    const client = await pending;
    const callPending = client.call(
      { id: "m1", tool: "list_tabs", args: {} },
      { targetDeviceId: "pl-device-2" },
    );
    for (let i = 0; i < 50 && seen.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(seen[1].targetDeviceId, "pl-device-2");
    assert.equal(seen[1].profileMarker, "profile-a");
    broker.handleExtensionMessage({
      type: "bridge.result",
      callId: seen[1].callId,
      response: { ok: true, result: { tabs: [] } },
    });
    assert.equal((await callPending).ok, true);
    client.close();
    await broker.close();
    assert.ok(!fs.existsSync(sock), "owned socket is removed on close");
    assert.ok(!fs.existsSync(`${sock}.lock`));
  }

  console.log("PASS native-gateway");
} finally {
  cleanup();
}
process.exit(0);
