import { deepStrictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_TIMEOUT_MS,
  HOST_NAME,
  HOST_VERSION,
  attachStdio,
  bootstrapRelay,
  createHostMessageHandler,
  emitRpcResult,
  encodeMessage,
  execCommand,
  handleFs,
  handleRequest,
  isUnderAgentRoot,
  parseCallerExtensionId,
  prepareOutboundHubFrame,
  safeJoinRoot,
  setBeforeExecSpawn,
  tryReadMessage,
  writeClipboardScript,
} from "./pagelens-host.mjs";
import {
  ensureSecurePrivateDirAndStderrLog,
  launchAgent,
} from "./install-relay-daemon.mjs";
import { pickProductDirectory, reapPickerProcesses } from "./product-directory-picker.mjs";
import { createRelayDaemon } from "./relay-daemon.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function within(promise, ms, timeoutMessage) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(timeoutMessage)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

{
  const bodies = ["first-clip", "second-clip"];
  const files = [];
  const realNow = Date.now;
  const timestamp = realNow();
  try {
    Date.now = () => timestamp;
    await Promise.all(bodies.map(async (body, index) => {
      await new Promise((resolve) => setImmediate(resolve));
      files[index] = writeClipboardScript(body);
    }));
    assert(new Set(files).size === bodies.length, "concurrent clipboard scripts must not share a path");
    files.forEach((file, index) => {
      assert(fs.readFileSync(file, "utf8") === bodies[index], "clipboard script was overwritten by the other request");
    });
  } finally {
    Date.now = realNow;
    for (const file of files.filter(Boolean)) fs.rmSync(file, { force: true });
  }
}

{
  const written = [];
  let exitCode = null;
  const stdin = new PassThrough();
  const registry = {
    async call(method, _args, { profileMarker }) {
      assert(method === "config.get" && profileMarker === "eof-delay", "use the stdio host's hub registry");
      await wait(200);
      return { defaultHub: "opc-os" };
    },
  };
  attachStdio(stdin, (message) => written.push(message), {
    hubRegistry: registry,
    exit: (code) => { exitCode = code; },
  });
  const request = { op: "hub", method: "config.get", profileMarker: "eof-delay" };
  stdin.write(encodeMessage(request));
  stdin.write(encodeMessage({ type: "rpc.call", callId: "eof-hub", payload: request }));
  stdin.end();
  const deadline = Date.now() + 3000;
  while (exitCode == null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(exitCode === 0, `delayed hub config.get exit ${exitCode}`);
  assert(written.some((frame) => frame.op === "hub" && frame.ok === true && frame.result?.defaultHub === "opc-os"), "EOF dropped the in-flight hub reply");
  assert(written.some((frame) => frame.callId === "eof-hub" && frame.result?.result?.defaultHub === "opc-os"), "RPC must use the same hub registry");
}

{
  const stdin = new PassThrough();
  const profileMarker = "eof-attach";
  const config = { defaultHub: "opc-os", repoMappings: [], hubEndpoints: {} };
  const listed = {
    defaultHub: config.defaultHub,
    defaultAvailable: true,
    fallbackHub: null,
    fallbackReason: null,
    hubs: [{ id: config.defaultHub, available: true }],
  };
  const written = [];
  const shutdownEvents = [];
  const registry = {
    attachTransport() {},
    detachTransport() {},
    async listHubs({ profileMarker: marker }) {
      assert(marker === profileMarker, "hub.attach must list the requested profile");
      // Exercise a probe that takes longer than the child-reaping reply budget.
      await wait(1600);
      assert(stdin.readableEnded, "the probe must still be running at stdin EOF");
      return listed;
    },
    async call(method, _args, { profileMarker: marker }) {
      assert(method === "config.get" && marker === profileMarker, "hub.config.get must use the requested profile");
      return config;
    },
    async close() {
      shutdownEvents.push("registry.close");
    },
  };
  const exited = new Promise((resolve) => {
    attachStdio(stdin, (frame) => {
      written.push(frame);
      if (frame.type === "hub.ready") shutdownEvents.push(frame.type);
    }, { makeHubRegistry: () => registry, exit: resolve });
  });
  stdin.write(encodeMessage({ type: "hub.attach", protocol: 1, profileMarker }));
  stdin.end(encodeMessage({ op: "hub", method: "config.get", profileMarker }));
  assert(await within(exited, 4000, "delayed hub.attach host did not exit") === 0, "delayed hub.attach host exit");
  deepStrictEqual(written.find((frame) => frame.type === "hub.ready"), {
    type: "hub.ready",
    protocol: 1,
    hostVersion: HOST_VERSION,
    profileMarker,
    ...listed,
  }, "EOF must preserve the complete hub.ready frame from the slow probe");
  deepStrictEqual(written.find((frame) => frame.op === "hub"), {
    ok: true,
    op: "hub",
    method: "config.get",
    result: config,
  }, "EOF must preserve the complete config.get reply");
  deepStrictEqual(shutdownEvents, ["hub.ready", "registry.close"], "close the owned registry after writing hub.ready");
}

assert(HOST_NAME === "com.pagelens.agent.host", "agent host uses its own native messaging name");
const ping = await handleRequest({ op: "ping" });
assert(ping.ok && ping.name === HOST_NAME && ping.version === "1.5.0", "ping");
assert(
  ping.repoRoot
    && fs.existsSync(path.join(ping.repoRoot, "package.json"))
    && fs.existsSync(path.join(ping.repoRoot, "native/pagelens-host.mjs")),
  "ping repoRoot",
);
assert(!fs.existsSync(path.join(ping.repoRoot, "tools/media_helper.py")), "audio helper stays out of this project");

assert(ping.capabilities?.rpcMultiplex === true && !Object.hasOwn(ping.capabilities, "fsCreateOnly"), "ping capabilities");

const hostWrites = [];
const rpcHost = createHostMessageHandler({ write: (message) => hostWrites.push(message) });
const rpcCall = (callId, payload) => rpcHost.onMessage({ type: "rpc.call", callId, payload });
const waitForWrites = async (count) => {
  for (let i = 0; hostWrites.length < count && i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert(hostWrites.length >= count, `expected ${count} RPC writes, got ${hostWrites.length}`);
};
const rpcPing = hostWrites.length;
await rpcCall("ping-capability", { op: "ping" });
await waitForWrites(rpcPing + 1);
assert(hostWrites[rpcPing].type === "rpc.result" && hostWrites[rpcPing].callId === "ping-capability" && hostWrites[rpcPing].ok === true, "RPC ping callId and success");
assert(hostWrites[rpcPing].result?.capabilities?.rpcMultiplex === true, "ping advertises RPC multiplex");
await rpcHost.onMessage({ op: "ping" });
await waitForWrites(rpcPing + 2);
assert(hostWrites[rpcPing + 1].ok && hostWrites[rpcPing + 1].op === "ping", "bare ping compatibility");

const rpcBase = hostWrites.length;
const rpcGate = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-rpc-order-"));
try {
  const releaseFile = path.join(rpcGate, "release");
  const slowRequest = rpcCall("slow-call", {
    op: "exec",
    command: `while [ ! -f ${JSON.stringify(releaseFile)} ]; do sleep 0.02; done; echo rpc-slow`,
    timeoutMs: 4000,
  });
  await rpcCall("fast-call", { op: "exec", command: "echo rpc-fast" });
  fs.writeFileSync(releaseFile, "");
  await slowRequest;
} finally {
  fs.rmSync(rpcGate, { recursive: true, force: true });
}
await waitForWrites(rpcBase + 2);
const rpcResults = hostWrites.slice(rpcBase, rpcBase + 2);
assert(rpcResults[0].type === "rpc.result" && rpcResults[1].type === "rpc.result", "concurrent calls return RPC results");
assert(rpcResults[0].callId === "fast-call" && rpcResults[1].callId === "slow-call", "RPC results preserve callId on out-of-order completion");
assert(rpcResults[0].ok && /rpc-fast/.test(rpcResults[0].result.stdout), "fast RPC response matches fast call");
assert(rpcResults[1].ok && /rpc-slow/.test(rpcResults[1].result.stdout), "slow RPC response matches slow call");

const errorBase = hostWrites.length;
await rpcCall("business-error", { op: "nope" });
await waitForWrites(errorBase + 1);
assert(hostWrites[errorBase].type === "rpc.result" && hostWrites[errorBase].callId === "business-error", "business error is RPC result");
assert(hostWrites[errorBase].ok === true && hostWrites[errorBase].result?.ok === false, "business error stays inside successful RPC envelope");
const afterErrorBase = hostWrites.length;
await rpcCall("after-business-error", { op: "ping" });
await waitForWrites(afterErrorBase + 1);
assert(hostWrites[afterErrorBase].callId === "after-business-error" && hostWrites[afterErrorBase].ok && hostWrites[afterErrorBase].result?.ok, "RPC remains usable after business error");

const invalidBase = hostWrites.length;
await rpcHost.onMessage({ type: "rpc.call", callId: "invalid-frame", payload: null });
await waitForWrites(invalidBase + 1);
assert(hostWrites[invalidBase].type === "rpc.result" && hostWrites[invalidBase].callId === "invalid-frame", "invalid RPC frame returns result");
assert(hostWrites[invalidBase].ok === false && hostWrites[invalidBase].error === "Invalid rpc.call frame", "invalid RPC frame reports a failure");
await rpcHost.close();
const closedBase = hostWrites.length;
await rpcCall("after-close", { op: "ping" });
assert(hostWrites.length === closedBase, "closed host ignores further RPC calls");

const unknown = await handleRequest({ op: "nope" });
assert(unknown.ok === false && /未知/.test(unknown.error), "unknown op");

const empty = await execCommand({ command: "  " });
assert(empty.ok === false && /不能为空/.test(empty.error), "empty command");

const rel = await execCommand({ command: "echo x", cwd: "tmp" });
assert(rel.ok === false && /绝对路径/.test(rel.error), "cwd relative");

const blockedOpen = await execCommand({ command: "open /tmp" });
assert(blockedOpen.ok === false && /已拦截/.test(blockedOpen.error), "block open");

const echo = await execCommand({ command: "echo pagelens-host-ok", cwd: os.tmpdir() });
assert(echo.ok && echo.code === 0 && /pagelens-host-ok/.test(echo.stdout), "echo: " + echo.stdout);
assert(echo.cwd === path.resolve(os.tmpdir()), "cwd resolved");

const fail = await execCommand({ command: "exit 7" });
assert(fail.ok && fail.code === 7, "exit code");

const timed = await execCommand({ command: "sleep 5", timeoutMs: 200 });
assert(timed.ok && timed.timedOut && timed.code === 124, "timeout");
assert(timed.ms < 4000, "timeout should not wait full sleep: " + timed.ms);

const framed = encodeMessage({ op: "ping" });
const decoded = tryReadMessage(framed);
assert(decoded.msg.op === "ping" && decoded.rest.length === 0, "frame");
assert(tryReadMessage(framed.subarray(0, 3)) === null, "partial header");
assert(DEFAULT_TIMEOUT_MS === 60_000, "default timeout");

const hostPath = fileURLToPath(new URL("./pagelens-host.mjs", import.meta.url));
const child = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
const reply = await new Promise((resolve, reject) => {
  let buf = Buffer.alloc(0);
  const timer = setTimeout(() => reject(new Error("stdio ping timeout")), 4000);
  child.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    try {
      const parsed = tryReadMessage(buf);
      if (parsed) {
        clearTimeout(timer);
        resolve(parsed.msg);
        child.kill();
      }
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
  child.on("error", reject);
  child.stdin.write(encodeMessage({ op: "ping" }));
  child.stdin.end();
});
assert(reply.ok && reply.op === "ping", "stdio ping");

{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-eof-"));
  const file = path.join(root, "big.txt");
  const text = "m".repeat(100_000);
  fs.writeFileSync(file, text);
  const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
  const chunks = [];
  hostProc.stdout.on("data", (chunk) => chunks.push(chunk));
  hostProc.stderr.on("data", () => {});
  hostProc.stdin.on("error", () => {});
  try {
    hostProc.stdin.write(encodeMessage({ op: "fs", action: "readText", path: file }));
    hostProc.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        hostProc.kill("SIGKILL");
        reject(new Error(`host still alive after large read EOF, stdout=${Buffer.concat(chunks).length}`));
      }, 4000);
      hostProc.once("exit", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    const buf = Buffer.concat(chunks);
    const parsed = tryReadMessage(buf);
    assert(code === 0, `large read host exit ${code}`);
    assert(buf.length > 65536, `stdout kept only ${buf.length} bytes after EOF`);
    assert(parsed?.msg?.text === text, "stdin EOF truncated the readText reply still queued on stdout");
  } finally {
    try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-fs-"));
try {
  const rel = await handleRequest({ op: "fs", action: "stat", path: "relative" });
  assert(rel.ok === false && /绝对路径/.test(rel.error), "fs relative");

  const missing = await handleRequest({ op: "fs", action: "stat", path: path.join(tmp, "nope") });
  assert(missing.ok === false && /不存在/.test(missing.error), "fs missing");

  const st = await handleRequest({ op: "fs", action: "stat", path: tmp });
  assert(st.ok && st.kind === "directory" && st.path === path.resolve(tmp), "fs stat dir");

  const nested = path.join(tmp, "cache", "docs");
  const ensured = await handleFs({ action: "ensureDir", path: nested });
  assert(ensured.ok && ensured.kind === "directory" && fs.existsSync(nested), "fs ensureDir");

  const inbox = path.join(tmp, "inbox");
  fs.mkdirSync(inbox);
  const extensionId = "a".repeat(32);
  const directed = path.join(inbox, extensionId);
  fs.mkdirSync(directed);
  fs.writeFileSync(path.join(directed, "private.json"), "{}");
  const listing = handleFs({ action: "readdir", root: inbox, inboxId: extensionId });
  assert(listing.ok && listing.directedEntries.some(entry => entry.name === "private.json"), "targeted inbox has its own listing");
  assert(!listing.entries.some(entry => entry.name === "private.json"), "legacy listing cannot consume targeted inbox files");
  assert(handleFs({ action: "readdir", root: inbox, inboxId: "b".repeat(32) }).directedEntries === undefined, "another extension cannot list this route");
  const job = { action: "claimInboxJob", root: inbox, rel: "draft.json" };
  fs.writeFileSync(path.join(inbox, job.rel), '{"action":"ptc_create_mx_draft"}');
  assert(!handleFs({ ...job, scope: "agent" }).ok, "agents cannot claim inbox jobs via file tools");
  const first = handleFs(job);
  assert(first.ok && first.claimed, "one inbox worker claims the job");
  assert(!fs.existsSync(path.join(inbox, job.rel)), "claimed job disappears from the pending queue");
  assert(fs.existsSync(path.join(inbox, first.rel)), "claimed payload is recoverable on disk");
  assert(!handleFs(job).claimed, "a second worker cannot claim the same pending file");
  assert(!handleFs({ ...job, rel: "../draft.json" }).ok, "claim is restricted to inbox filenames");

  const wrote = await handleFs({ action: "writeText", root: tmp, rel: "yt-x/meta.json", text: '{"ok":1}\n' });
  assert(wrote.ok && wrote.path === "yt-x/meta.json", "fs write");
  const read = await handleFs({ action: "readText", root: tmp, rel: "yt-x/meta.json" });
  assert(read.ok && read.text.includes('"ok":1'), "fs read");

  const listed = await handleFs({ action: "readdir", root: tmp, rel: "" });
  assert(listed.ok && listed.entries.some((e) => e.name === "yt-x" && e.kind === "directory"), "fs readdir");

  const escape = handleFs({ action: "writeText", root: tmp, rel: "../secret.md", text: "x" });
  assert(escape.ok === false && /不合法|超出/.test(escape.error), "fs escape " + escape.error);

  const badExt = handleFs({ action: "writeText", root: tmp, rel: "x.bin", text: "x" });
  assert(badExt.ok === false && /只能写入/.test(badExt.error), "fs ext");

  fs.mkdirSync(path.join(tmp, "find-skills"));
  fs.writeFileSync(path.join(tmp, "find-skills", "SKILL.md"), "---\nname: find-skills\ndescription: 搜\n---\n正文\n");
  fs.mkdirSync(path.join(tmp, "bulky"));
  fs.writeFileSync(path.join(tmp, "bulky", "SKILL.md"), `---\nname: bulky\ndescription: 头\n---\n${"x".repeat(80000)}`);
  fs.mkdirSync(path.join(tmp, "node_modules", "fake"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "node_modules", "fake", "SKILL.md"), "---\nname: leak\n---\nno\n");
  const scanned = await handleFs({ action: "scanSkills", path: tmp });
  assert(scanned.ok && scanned.count === 2, "scanSkills count " + scanned.count);
  assert(scanned.files.some((f) => f.path === "find-skills/SKILL.md"), "scanSkills path");
  assert(scanned.files.every((f) => !f.text && !f.body), "scanSkills meta only");
  assert(scanned.files.find((f) => f.name === "bulky")?.when === "头", "scanSkills head only");

  let joinThrew = false;
  try {
    safeJoinRoot(tmp, "../etc/passwd");
  } catch {
    joinThrew = true;
  }
  assert(joinThrew, "safeJoin");

  const agentRoot = handleFs({ action: "readdir", path: "/", scope: "agent" });
  assert(agentRoot.ok === false && /已拦截/.test(agentRoot.error), "agent blocks /");
  const agentTmp = handleFs({ action: "readdir", root: tmp, rel: "", scope: "agent" });
  assert(agentTmp.ok && agentTmp.entries.some((e) => e.name === "yt-x"), "agent lists tmp");
  const agentSsh = handleFs({ action: "readText", path: path.join(os.homedir(), ".ssh", "id_rsa"), scope: "agent" });
  assert(agentSsh.ok === false && /敏感|拦截/.test(agentSsh.error), "agent blocks .ssh");
  const agentWrite = handleFs({ action: "writeText", root: tmp, rel: "no.md", text: "x", scope: "agent" });
  assert(agentWrite.ok === false && /写文件/.test(agentWrite.error), "agent cannot write");
  assert(isUnderAgentRoot(tmp) === true, "tmp is under agent roots");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const callerId = "abcdefghijklmnopabcdefghijklmnop";
assert(parseCallerExtensionId(["node", "host.mjs", `chrome-extension://${callerId}/`]) === callerId, "caller origin");
assert(parseCallerExtensionId(["node", "host.mjs", `chrome-extension://${callerId}`]) === callerId, "caller origin without slash");
assert(parseCallerExtensionId(["node", "host.mjs", "chrome-extension://not-an-id/"]) === "", "reject non a-p origin");

const relayDaemonTests = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-relay-daemon-tests-"));
try {
  const secureDir = path.join(relayDaemonTests, "created-private");
  ensureSecurePrivateDirAndStderrLog(secureDir);
  assert((fs.statSync(secureDir).mode & 0o777) === 0o700, "private dir mode");
  const stderrLog = path.join(secureDir, "relay-daemon.stderr.log");
  assert((fs.statSync(stderrLog).mode & 0o777) === 0o600, "stderr log mode");

  const groupWritable = path.join(relayDaemonTests, "group-writable");
  fs.mkdirSync(groupWritable, { mode: 0o750 });
  fs.chmodSync(groupWritable, 0o750);
  let groupRejected = false;
  try {
    ensureSecurePrivateDirAndStderrLog(groupWritable);
  } catch (error) {
    groupRejected = /permissions/.test(error.message);
  }
  assert(groupRejected, "group-writable private dir rejected");

  const worldWritable = path.join(relayDaemonTests, "world-writable");
  fs.mkdirSync(worldWritable, { mode: 0o702 });
  fs.chmodSync(worldWritable, 0o702);
  let worldRejected = false;
  try {
    ensureSecurePrivateDirAndStderrLog(worldWritable);
  } catch (error) {
    worldRejected = /permissions/.test(error.message);
  }
  assert(worldRejected, "world-writable private dir rejected");

  const symlinkTarget = path.join(relayDaemonTests, "symlink-target");
  const symlinkDir = path.join(relayDaemonTests, "symlink-private");
  fs.mkdirSync(symlinkTarget, { mode: 0o700 });
  fs.symlinkSync(symlinkTarget, symlinkDir, "dir");
  let symlinkRejected = false;
  try {
    ensureSecurePrivateDirAndStderrLog(symlinkDir);
  } catch (error) {
    symlinkRejected = /real directory/.test(error.message);
  }
  assert(symlinkRejected, "symlink private dir rejected");

  const lazyPrivateDir = path.join(relayDaemonTests, "lazy-private");
  launchAgent([process.execPath, "relay-daemon.mjs"], {
    privateDir: lazyPrivateDir,
    serviceCommandFn: () => true,
  });
  assert(!fs.existsSync(lazyPrivateDir), "launchAgent construction does not create private dir");

  const statusPrivateDir = path.join(relayDaemonTests, "status-private");
  const relayInstaller = fileURLToPath(new URL("./install-relay-daemon.mjs", import.meta.url));
  const status = spawnSync(process.execPath, [relayInstaller, "status", "--private-dir", statusPrivateDir], {
    encoding: "utf8",
  });
  assert(status.status === 0 && /stopped/.test(status.stdout), "status without private dir");
  assert(!fs.existsSync(statusPrivateDir), "status does not create private dir");

  const mode500PrivateDir = path.join(relayDaemonTests, "mode-500-private");
  fs.mkdirSync(mode500PrivateDir, { mode: 0o500 });
  fs.chmodSync(mode500PrivateDir, 0o500);
  let mode500Rejected = false;
  try {
    ensureSecurePrivateDirAndStderrLog(mode500PrivateDir);
  } catch (error) {
    mode500Rejected = /permissions must be 0700/.test(error.message);
  }
  assert(mode500Rejected, "rejects private directory mode 0500");

  if (process.platform !== "win32") {
    const mode1700PrivateDir = path.join(relayDaemonTests, "mode-1700-private");
    fs.mkdirSync(mode1700PrivateDir, { mode: 0o700 });
    fs.chmodSync(mode1700PrivateDir, 0o1700);
    let mode1700Rejected = false;
    try {
      ensureSecurePrivateDirAndStderrLog(mode1700PrivateDir);
    } catch (error) {
      mode1700Rejected = /permissions must be 0700/.test(error.message);
    }
    assert(mode1700Rejected, "rejects private directory with sticky bit mode 01700");
  }

  if (process.platform !== "win32") {
    const fifoPrivateDir = path.join(relayDaemonTests, "fifo-private");
    fs.mkdirSync(fifoPrivateDir, { mode: 0o700 });
    fs.chmodSync(fifoPrivateDir, 0o700);
    const fifoLog = path.join(fifoPrivateDir, "relay-daemon.stderr.log");
    const mkfifo = spawnSync("mkfifo", [fifoLog], { encoding: "utf8" });
    assert(mkfifo.status === 0, `mkfifo: ${mkfifo.stderr}`);
    const fifoStarted = performance.now();
    let fifoRejected = false;
    try {
      ensureSecurePrivateDirAndStderrLog(fifoPrivateDir);
    } catch (error) {
      fifoRejected = error.code === "ENXIO" || /ENXIO/.test(error.message);
    }
    assert(fifoRejected, "FIFO stderr log rejected");
    assert(performance.now() - fifoStarted < 1000, "FIFO stderr open fails fast");
  }

  const stopCalls = [];
  let mockedNow = 5000;
  const service = launchAgent([process.execPath, "relay-daemon.mjs"], {
    privateDir: lazyPrivateDir,
    serviceCommandFn(program, args, required, timeoutMs) {
      stopCalls.push({ program, args, required, timeoutMs });
      if (args[0] === "print") mockedNow += 250;
      if (args[0] === "bootout") mockedNow += 2100;
      return true;
    },
  });
  const performanceNowDescriptor = Object.getOwnPropertyDescriptor(performance, "now");
  const originalPerformanceNow = performance.now;
  Object.defineProperty(performance, "now", {
    configurable: true,
    value: () => mockedNow,
  });
  try {
    let timedOut = false;
    try {
      service.stop();
    } catch (error) {
      timedOut = /Timed out waiting/.test(error.message);
    }
    assert(timedOut, "stop times out when bootout exceeds deadline");
    const bootout = stopCalls.find((call) => call.args[0] === "bootout");
    assert(bootout, "stop boots out launch agent");
    assert(bootout.timeoutMs === 1750, "bootout receives remaining deadline timeout: " + bootout.timeoutMs);

    // Sub-100ms remaining budget must NOT be inflated to 100ms for either bootout or post-bootout print.
    const tightCalls = [];
    mockedNow = 10000;
    const tightService = launchAgent([process.execPath, "relay-daemon.mjs"], {
      privateDir: lazyPrivateDir,
      serviceCommandFn(program, args, required, timeoutMs) {
        tightCalls.push({ args, timeoutMs });
        if (tightCalls.length === 1) {
          mockedNow += 1960; // leaves 40ms for bootout
          return true;
        }
        if (tightCalls.length === 2) {
          mockedNow += 25; // leaves 15ms for post-bootout print
          return true;
        }
        mockedNow += timeoutMs;
        return true;
      },
    });
    let tightTimedOut = false;
    try {
      tightService.stop();
    } catch (error) {
      tightTimedOut = /Timed out waiting/.test(error.message);
    }
    assert(tightTimedOut, "stop enforces strict sub-100ms remaining deadline");
    const tightBootout = tightCalls.find((call) => call.args[0] === "bootout");
    const postPrint = tightCalls[2];
    assert(tightBootout && tightBootout.timeoutMs === 40, "bootout caps timeout to exact 40ms remaining: " + tightBootout?.timeoutMs);
    assert(postPrint && postPrint.args[0] === "print" && postPrint.timeoutMs === 15, "post-bootout print caps timeout to exact 15ms remaining: " + postPrint?.timeoutMs);

    // Sub-1ms fractional remaining budget must fail immediately without rounding up to 1ms.
    const fracCalls = [];
    mockedNow = 20000;
    const fracService = launchAgent([process.execPath, "relay-daemon.mjs"], {
      privateDir: lazyPrivateDir,
      serviceCommandFn(program, args, required, timeoutMs) {
        fracCalls.push({ args, timeoutMs });
        mockedNow += 1999.75; // leaves 0.25ms
        return true;
      },
    });
    let fracTimedOut = false;
    try {
      fracService.stop();
    } catch (error) {
      fracTimedOut = /Timed out waiting/.test(error.message);
    }
    assert(fracTimedOut, "stop rejects fractional sub-1ms remaining budget without calling bootout");
    assert(fracCalls.length === 1, "bootout must not run when less than 1ms remains");
  } finally {
    if (performanceNowDescriptor) Object.defineProperty(performance, "now", performanceNowDescriptor);
    else delete performance.now;
    assert(performance.now === originalPerformanceNow, "restore monotonic clock");
  }
} finally {
  fs.rmSync(relayDaemonTests, { recursive: true, force: true });
}

const relayHome = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-relay-"));
try {
  const spoofed = await handleRequest({ op: "relay.bootstrap", extensionId: callerId });
  assert(spoofed.ok === false && /可信/.test(spoofed.error), "body extension id is not trusted: " + spoofed.error);

  const discovery = path.join(relayHome, "relay.json");
  let spawns = 0;
  let unrefed = false;
  const daemonPathSuffix = `${path.sep}relay-daemon.mjs`;
  const started = await handleRequest(
    {
      op: "relay.bootstrap",
      extensionId: "b".repeat(32),
      deviceId: "pl-dev",
      baseUrl: "https://example.test",
      scope: { tenantId: "t", userId: "u", identify: "1", edition: "ent" },
    },
    {
      callerExtensionId: callerId,
      privateDir: relayHome,
      timeoutMs: 2000,
      sleep: async () => {
        fs.writeFileSync(discovery, JSON.stringify({
          port: 47821,
          pid: process.pid,
          relayId: "plr_host_test",
          machineId: "plm-test",
        }));
      },
      isAlive: async (record) => record?.relayId === "plr_host_test",
      spawnImpl(exe, args, opts) {
        spawns += 1;
        assert(exe === process.execPath, "spawn uses process.execPath");
        assert(Array.isArray(args) && args.length === 3 && args[0].endsWith(daemonPathSuffix), "spawn daemon path and private-dir args");
        assert(args[1] === "--private-dir" && args[2] === relayHome, "spawn passes private dir");
        assert(opts?.detached === true && opts.stdio === "ignore", "detached stdio ignore");
        const emitter = new EventEmitter();
        emitter.unref = () => { unrefed = true; };
        process.nextTick(() => emitter.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" })));
        return emitter;
      },
      async requestControl(action, body, ctx) {
        assert(action === "bootstrap", action);
        assert(body.extensionId === callerId, "control uses the native caller id");
        assert(body.deviceId === "pl-dev", "control preserves the preferred device ID");
        assert(!Object.hasOwn(body, "scope") && !Object.hasOwn(body, "baseUrl"), "bootstrap drops unverified account claims");
        assert(ctx.privateDir === relayHome, "private dir");
        return {
          ok: true,
          port: 47821,
          relayId: "plr_host_test",
          machineId: "plm-test",
          browserToken: "plt_browser",
          deviceId: "pl-dev",
          authSeq: 1,
        };
      },
    },
  );
  assert(started.ok === true, JSON.stringify(started));
  assert(started.port === 47821 && started.relayId === "plr_host_test" && started.machineId === "plm-test", "bootstrap identity");
  assert(started.browserToken === "plt_browser" && started.authSeq === 1, "browser token");
  assert(spawns === 1 && unrefed, "daemon spawned once and unref'd");

  let respawns = 0;
  const again = await bootstrapRelay(
    { deviceId: "pl-2" },
    {
      callerExtensionId: callerId,
      privateDir: relayHome,
      isAlive: async () => true,
      spawnImpl() {
        respawns += 1;
        return { unref() {} };
      },
      requestControl: async (_action, body) => {
        assert(body.extensionId === callerId, "second call still uses caller id");
        return { ok: true, port: 47821, relayId: "plr_host_test", machineId: "plm-test", browserToken: "plt_2" };
      },
    },
  );
  assert(again.ok && again.browserToken === "plt_2" && respawns === 0, "live daemon is not spawned again");
} finally {
  fs.rmSync(relayHome, { recursive: true, force: true });
}

{
  const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-rpc-relay-"));
  const previousPrivateDir = process.env.PAGELENS_RELAY_PRIVATE_DIR;
  const daemon = createRelayDaemon({ privateDir, port: 0, allowedExtensionIds: [callerId] });
  const stdin = new PassThrough();
  let resolveReply;
  const reply = new Promise((resolve) => { resolveReply = resolve; });
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  const host = attachStdio(stdin, resolveReply, { callerExtensionId: callerId, exit: resolveExit });
  try {
    process.env.PAGELENS_RELAY_PRIVATE_DIR = privateDir;
    const info = await daemon.start();
    stdin.end(encodeMessage({
      type: "rpc.call",
      callId: "relay-bootstrap",
      payload: { op: "relay.bootstrap", extensionId: "b".repeat(32) },
    }));
    const frame = await within(reply, 2500, "relay bootstrap RPC did not reply");
    assert(frame.type === "rpc.result" && frame.callId === "relay-bootstrap" && frame.ok === true, "relay RPC envelope");
    assert(frame.result?.ok && frame.result.port === info.port && frame.result.browserToken,
      "relay accepts the trusted caller Origin even when the request body names a different extension");
    assert(await within(exited, 2000, "relay RPC host did not exit") === 0, "relay RPC host exit");
  } finally {
    stdin.destroy();
    await host.close();
    await daemon.close();
    if (previousPrivateDir === undefined) delete process.env.PAGELENS_RELAY_PRIVATE_DIR;
    else process.env.PAGELENS_RELAY_PRIVATE_DIR = previousPrivateDir;
    fs.rmSync(privateDir, { recursive: true, force: true });
  }
}

const FRAME_LIMIT = 1024 * 1024;
{
  const bare = { ok: true, op: "fs", action: "readText", text: "", bytes: 0, path: "read.txt" };
  const wrapper = Buffer.byteLength(JSON.stringify({ type: "rpc.result", callId: "file-read", ok: true, result: bare })) - Buffer.byteLength(JSON.stringify(bare));
  const target = 1_048_561;
  let text = "a".repeat(Math.max(0, target - Buffer.byteLength(JSON.stringify(bare))));
  for (let i = 0; i < 8; i += 1) {
    bare.text = text;
    bare.bytes = text.length;
    const size = Buffer.byteLength(JSON.stringify(bare));
    if (size === target) break;
    text = "a".repeat(Math.max(0, text.length + (target - size)));
  }
  assert(Buffer.byteLength(JSON.stringify(bare)) === target, `bare file read should be ${target} bytes`);
  assert(prepareOutboundHubFrame(bare, null) === bare, "bare read under 1 MiB is delivered unchanged");
  const wrapped = { type: "rpc.result", callId: "file-read", ok: true, result: bare };
  assert(Buffer.byteLength(JSON.stringify(wrapped)) === target + wrapper, "rpc envelope is what pushes the read over the limit");
  assert(Buffer.byteLength(JSON.stringify(wrapped)) >= FRAME_LIMIT, "wrapped read must cross the frame limit");
  const frames = [];
  emitRpcResult((message) => frames.push(message), "file-read", bare);
  assert(frames.length > 1 && frames.every((frame) => Buffer.byteLength(JSON.stringify(frame)) < FRAME_LIMIT), "borderline read is split into native frames");
  assert(!frames.some((frame) => frame.code === "PAYLOAD_TOO_LARGE"), "a bare read under 1 MiB must not become PAYLOAD_TOO_LARGE");
  const done = frames.at(-1);
  assert(done?.type === "rpc.result" && done.callId === "file-read" && done.ok === true && done.chunked === true, "chunked result keeps the call");
  const joined = JSON.parse(frames.slice(0, -1).map((frame) => frame.data).join(""));
  assert(joined.text === bare.text && joined.ok === true, "chunks reassemble to the original read");

  const longCallId = "c".repeat(300);
  const tooLarge = prepareOutboundHubFrame({ ...wrapped, callId: longCallId }, null);
  assert(tooLarge.type === "rpc.result" && tooLarge.callId === longCallId.slice(0, 128),
    "oversize error retains a bounded RPC correlation ID");
  assert(tooLarge.ok === false && tooLarge.code === "PAYLOAD_TOO_LARGE", "oversize RPC error code");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-big-read-"));
  const file = path.join(dir, "read.txt");
  const callId = "big-read";
  try {
    let count = 349000;
    let bare = null;
    let bareBytes = 0;
    let wrappedBytes = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      fs.writeFileSync(file, "中".repeat(count));
      bare = await handleRequest({ op: "fs", action: "readText", path: file });
      assert(bare.ok === true && bare.truncated !== true, "boundary fixture is a full successful read");
      bareBytes = Buffer.byteLength(JSON.stringify(bare));
      wrappedBytes = Buffer.byteLength(JSON.stringify({ type: "rpc.result", callId, ok: true, result: bare }));
      if (bareBytes < FRAME_LIMIT && wrappedBytes >= FRAME_LIMIT) break;
      const overhead = Math.max(1, wrappedBytes - bareBytes);
      const aim = FRAME_LIMIT - Math.ceil(overhead / 2);
      const delta = Math.round((aim - bareBytes) / 3);
      count = Math.min(390000, Math.max(1, count + (delta === 0 ? (bareBytes < FRAME_LIMIT ? 1 : -1) : delta)));
    }
    assert(bareBytes < FRAME_LIMIT && wrappedBytes >= FRAME_LIMIT, `read boundary bare=${bareBytes} wrapped=${wrappedBytes}`);
    const frames = [];
    const host = createHostMessageHandler({ write: (message) => frames.push(message) });
    try {
      await host.onMessage({ op: "fs", action: "readText", path: file });
      assert(frames[0]?.ok === true && frames[0].bytes === bare.bytes, "bare read still succeeds on the host");
      const before = frames.length;
      await Promise.all([
        host.onMessage({ type: "rpc.call", callId, payload: { op: "fs", action: "readText", path: file } }),
        host.onMessage({ type: "rpc.call", callId: "ping-beside-big", payload: { op: "ping" } }),
      ]);
      const related = frames.slice(before).filter((message) => message.callId === callId);
      const done = related.find((message) => message.type === "rpc.result");
      const ping = frames.slice(before).find((message) => message.callId === "ping-beside-big");
      assert(done?.type === "rpc.result" && done.callId === callId && done.ok === true && done.chunked === true, "borderline read is delivered with its callId");
      assert(!related.some((message) => message.code === "PAYLOAD_TOO_LARGE"), "readable file must not be marked too large");
      assert(related.every((message) => Buffer.byteLength(JSON.stringify(message)) < FRAME_LIMIT), "every rpc frame stays under 1 MiB");
      const delivered = JSON.parse(related.filter((message) => message.type === "rpc.chunk").sort((a, b) => a.index - b.index).map((message) => message.data).join(""));
      assert(delivered.ok === true && delivered.text === bare.text, "caller receives the original file text");
      assert(ping?.type === "rpc.result" && ping.ok === true && ping.result?.ok === true, "concurrent ping on the same host still returns");
    } finally {
      await host.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-rpc-products-"));
  const hostFrames = [];
  const host = createHostMessageHandler({ write: (message) => hostFrames.push(message) });
  const request = { op: "fs", action: "loadProductDirectory", path: dir };
  const callId = "big-product-directory";
  try {
    const manifests = ["first", "second", "third"].map((title) => {
      const folder = path.join(dir, title);
      fs.mkdirSync(folder);
      return { title, file: path.join(folder, "product.json") };
    });
    const writeManifest = ({ title, file }, description) => fs.writeFileSync(file, JSON.stringify({ title, description }));
    writeManifest(manifests[0], "a".repeat(425_000));
    writeManifest(manifests[1], "b".repeat(425_000));
    const padding = "中".repeat(30_000);
    writeManifest(manifests[2], padding);
    const limitPadding = FRAME_LIMIT - 16 - Buffer.byteLength(JSON.stringify(handleFs(request)));
    assert(limitPadding > 0, "product directory boundary fixture needs room for padding");
    writeManifest(manifests[2], padding + "x".repeat(limitPadding));
    const bare = handleFs(request);
    assert(bare.ok && bare.products.length === 3, "product directory loaded without dropping products");
    assert(Buffer.byteLength(JSON.stringify(bare)) === FRAME_LIMIT - 16, "product directory fits below the legacy limit");
    await host.onMessage({ type: "rpc.call", callId, payload: request });
    const tail = hostFrames.at(-1);
    const chunks = hostFrames.slice(0, -1);
    assert(tail.type === "rpc.result" && tail.ok && tail.chunked && tail.count === chunks.length && chunks.length > 1,
      "product directory is split into chunk frames plus the result");
    assert(hostFrames.every((frame) => frame.callId === callId && Buffer.byteLength(JSON.stringify(frame)) < FRAME_LIMIT),
      "product directory chunks correlate to their request and fit in native frames");
    assert(chunks.every((frame, index) => frame.type === "rpc.chunk" && frame.index === index), "product chunks are sequential");
    assert(chunks.map((frame) => frame.data).join("") === JSON.stringify(bare), "chunked product directory round-trips");
  } finally {
    await host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.platform !== "win32") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
  const shellFile = path.join(dir, "shell.pid");
  const sleepFile = path.join(dir, "sleep.pid");
  const processInfo = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const ps = spawnSync("ps", ["-o", "stat=,ppid=,pgid=", "-p", String(pid)], { encoding: "utf8" });
    const [status, parent, group] = String(ps.stdout || "").trim().split(/\s+/);
    if (ps.status !== 0 || !status || status.startsWith("Z")) return null;
    return { parent: Number(parent), group: Number(group) };
  };
  const alive = (pid) => Boolean(processInfo(pid));
  const readPid = (file) => fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8").trim()) : 0;
  const waitForPid = async (file) => {
    const start = Date.now();
    while (Date.now() - start < 4000) {
      const pid = readPid(file);
      if (alive(pid)) return pid;
      await wait(20);
    }
    throw new Error(`pid file not ready: ${file}`);
  };
  const waitForReparent = async (pid, originalParent, expectedGroup) => {
    assert(originalParent > 0, "fixture must record its original parent");
    const deadline = Date.now() + 4000;
    let child;
    while (Date.now() < deadline) {
      child = processInfo(pid);
      // Linux subreapers can adopt an orphan under a PID other than 1.
      if (child?.parent > 0 && child.parent !== originalParent && child.group === expectedGroup && !alive(originalParent)) return;
      await wait(20);
    }
    throw new Error(`pid ${pid} was not reparented from ${originalParent} into process group ${expectedGroup}: ${JSON.stringify(child)}`);
  };
  const killPid = (pid) => {
    if (!alive(pid)) return;
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  };
  let shellPid = 0;
  let sleepPid = 0;
  const frames = [];
  const host = createHostMessageHandler({ write: (message) => frames.push(message) });
  const pending = host.onMessage({
    type: "rpc.call",
    callId: "live-shell",
    payload: {
      op: "exec",
      command: `echo $$ > ${JSON.stringify(shellFile)}; sleep 30 & echo $! > ${JSON.stringify(sleepFile)}; wait`,
      cwd: dir,
      timeoutMs: 20000,
    },
  });
  try {
    shellPid = await waitForPid(shellFile);
    sleepPid = await waitForPid(sleepFile);
    assert(alive(shellPid) && alive(sleepPid), "shell and its sleep are both running before close");
    await host.close();
    let sleepGone = false;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (!alive(sleepPid)) { sleepGone = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(sleepGone, `sleep ${sleepPid} survived host.close()`);
    await Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after host.close()")), 2000)),
    ]);
    assert(!alive(shellPid), "login shell was not reaped");
    assert(!alive(sleepPid), "sleep descendant was not reaped");
  } finally {
    killPid(sleepPid || readPid(sleepFile));
    killPid(shellPid || readPid(shellFile));
    await host.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const writeStubborn = (root, { wait = true } = {}) => {
    const script = path.join(root, "ignore-term.mjs");
    const pidFile = path.join(root, "child.pid");
    fs.writeFileSync(script, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    return {
      pidFile,
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(pidFile)} & ${wait
        ? "wait"
        : `while [ ! -s ${JSON.stringify(pidFile)} ]; do sleep 0.02; done; exit 0`}`,
    };
  };

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const shellFile = path.join(root, "shell.pid");
    const { pidFile, command: childCommand } = writeStubborn(root);
    const command = `echo $$ > ${JSON.stringify(shellFile)}; ${childCommand}`;
    let shellPid = 0;
    let childPid = 0;
    try {
      // The timeout gives a SIGTERM-ignoring child a grace period after its shell exits.
      const timeoutMs = 1200;
      const started = Date.now();
      const pending = execCommand({ command, cwd: root, timeoutMs });
      shellPid = await waitForPid(shellFile);
      childPid = await waitForPid(pidFile);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, timeoutMs - (Date.now() - started)) + 500));
      assert(!alive(shellPid), "login shell exits on SIGTERM");
      assert(alive(childPid), "a descendant that ignores SIGTERM is still alive after the shell exits");
      let gone = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (!alive(childPid)) { gone = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(gone, `timeout left SIGTERM-ignoring descendant ${childPid} alive`);
      const result = await pending;
      assert(result.timedOut === true, "timeout path still reports the command as timed out");
    } finally {
      killPid(childPid);
      killPid(shellPid);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  for (const mode of ["native messaging", "MCP"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const mcp = mode === "MCP";
    const hostProc = spawn(process.execPath, [hostPath, ...(mcp ? ["--mcp"] : [])], {
      env: { ...process.env, PAGELENS_MCP: "", PAGELENS_TOKEN: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    hostProc.stdout.on("data", () => {});
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    hostProc.stdin.on("error", () => {});
    let childPid = 0;
    try {
      const args = { command, cwd: root, timeoutMs: 30000 };
      hostProc.stdin.write(mcp
        ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "exec_command", arguments: args } }) + "\n"
        : encodeMessage({ op: "exec", ...args }));
      childPid = await waitForPid(pidFile);
      const eofAt = Date.now();
      hostProc.stdin.end();
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const childAlive = alive(childPid);
          hostProc.kill("SIGKILL");
          reject(new Error(`${mode} host still alive ${Date.now() - eofAt}ms after EOF (childAlive=${childAlive})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      const elapsed = Date.now() - eofAt;
      assert(elapsed < 2000, `${mode} host exited ${elapsed}ms after EOF, past the shutdown window`);
      assert(code === 0, `${mode} host exit ${code} ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} survived ${mode} host exit`);
    } finally {
      killPid(childPid || readPid(pidFile));
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const fastPidFile = path.join(root, "fast.pid");
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    hostProc.stdout.on("error", () => {});
    hostProc.stdin.on("error", () => {});
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    let childPid = 0;
    let fastPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({
        op: "exec",
        command: `echo $$ > ${JSON.stringify(fastPidFile)}; sleep 5`,
        cwd: root,
        timeoutMs: 30000,
      }));
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 30000 }));
      fastPid = await waitForPid(fastPidFile);
      childPid = await waitForPid(pidFile);
      const closedAt = Date.now();
      hostProc.stdout.destroy();
      hostProc.stdin.end();
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive ${Date.now() - closedAt}ms after stdout EPIPE (childAlive=${alive(childPid)})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      assert(Date.now() - closedAt < 2000, "EPIPE must not skip shutdown, and shutdown must finish inside Chrome's kill window");
      assert(code === 0, `host exit ${code} after EPIPE ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} survived a reply written after stdout closed`);
    } finally {
      killPid(childPid);
      killPid(fastPid);
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const leaderFile = path.join(root, "leader.pid");
    const { pidFile, command } = writeStubborn(root, { wait: false });
    const frames = [];
    const host = createHostMessageHandler({ write: (message) => frames.push(message) });
    const pending = host.onMessage({
      op: "exec",
      command: `echo $$ > ${JSON.stringify(leaderFile)}; ${command}`,
      cwd: root,
      timeoutMs: 20000,
    });
    try {
      const childPid = await waitForPid(pidFile);
      const leaderPid = readPid(leaderFile);
      await waitForReparent(childPid, leaderPid, leaderPid);
      const started = Date.now();
      await host.close();
      assert(!alive(childPid), `reparented pid ${childPid} still alive ${Date.now() - started}ms after host.close()`);
      await within(pending, 2000, "exec still running after the leader's group was reaped");
    } finally {
      killPid(readPid(pidFile));
      killPid(readPid(leaderFile));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const parentFile = path.join(root, "parent.pid");
    const childFile = path.join(root, "spawned.pid");
    const childScript = path.join(root, "spawned.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "process.on('SIGTERM', () => {",
      "  const child = spawn(process.execPath, [process.argv[4], process.argv[3]], { stdio: 'ignore' });",
      "  child.unref();",
      "  setTimeout(() => process.exit(0), 40);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)} ${JSON.stringify(parentFile)} ${JSON.stringify(childFile)} ${JSON.stringify(childScript)}`;
    const host = createHostMessageHandler({ write: () => {} });
    let parentPid = 0;
    let childPid = 0;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 });
    try {
      parentPid = await waitForPid(parentFile);
      await host.close();
      assert(fs.existsSync(childFile), "SIGTERM handler did not start a same-group child");
      childPid = Number(fs.readFileSync(childFile, "utf8").trim());
      assert(!alive(childPid), `pid ${childPid} started from SIGTERM survived host.close()`);
      await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after SIGTERM replacement was reaped")), 2000)),
      ]);
    } finally {
      killPid(parentPid);
      killPid(childPid);
      if (!childPid && fs.existsSync(childFile)) killPid(Number(fs.readFileSync(childFile, "utf8").trim()));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const parentFile = path.join(root, "parent.pid");
    const childFile = path.join(root, "spawned.pid");
    const childScript = path.join(root, "spawned.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "process.on('SIGTERM', () => {",
      "  const child = spawn(process.execPath, [process.argv[4], process.argv[3]], { stdio: 'ignore' });",
      "  child.unref();",
      "  setTimeout(() => process.exit(0), 40);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)} ${JSON.stringify(parentFile)} ${JSON.stringify(childFile)} ${JSON.stringify(childScript)}`;
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    const stdout = [];
    hostProc.stdout.on("data", (chunk) => stdout.push(chunk));
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    hostProc.stdin.on("error", () => {});
    let childPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 1200 }));
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed-out exec produced no reply\n${stderr}`)), 8000);
        const pull = () => {
          const buf = Buffer.concat(stdout);
          try {
            const parsed = tryReadMessage(buf);
            if (!parsed) return;
            clearTimeout(timer);
            resolve(parsed.msg);
          } catch (err) {
            clearTimeout(timer);
            reject(err);
          }
        };
        hostProc.stdout.on("data", pull);
        pull();
      });
      assert(reply.code === 124 && reply.timedOut === true, `timeout reply ${JSON.stringify(reply)}`);
      assert(fs.existsSync(childFile), "SIGTERM handler did not start a same-group child");
      childPid = Number(fs.readFileSync(childFile, "utf8").trim());
      assert(alive(childPid), `replacement pid ${childPid} was already dead when the command returned 124`);
      const eofAt = Date.now();
      hostProc.stdin.end();
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive after timeout EOF (childAlive=${alive(childPid)})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      assert(Date.now() - eofAt < 2000, "reaping the timeout replacement must finish inside Chrome's kill window");
      assert(code === 0, `host exit ${code} ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} started from SIGTERM survived host exit after code 124`);
    } finally {
      killPid(childPid);
      if (!childPid && fs.existsSync(childFile)) killPid(Number(fs.readFileSync(childFile, "utf8").trim()));
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const lateFile = path.join(root, "after-epipe.pid");
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    hostProc.stdout.on("error", () => {});
    hostProc.stdin.on("error", () => {});
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    let childPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 30000 }));
      hostProc.stdin.write(encodeMessage({
        op: "exec",
        command: "sleep 0.8; echo trigger-reply",
        cwd: root,
        timeoutMs: 30000,
      }));
      childPid = await waitForPid(pidFile);
      hostProc.stdout.destroy();
      const shutdownAt = Date.now();
      while (!stderr.includes("stdio shutdown")) {
        if (Date.now() - shutdownAt > 4000) throw new Error(`stdout close did not start shutdown\n${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(hostProc.exitCode == null, "host exited before the stdin-open window");
      hostProc.stdin.write(encodeMessage({
        op: "exec",
        command: `echo $$ > ${JSON.stringify(lateFile)}; sleep 30`,
        cwd: root,
        timeoutMs: 30000,
      }));
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive after EPIPE with stdin open (childAlive=${alive(childPid)}, late=${fs.existsSync(lateFile)})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      assert(code === 0, `host exit ${code} ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} survived shutdown while stdin was still open`);
      assert(!fs.existsSync(lateFile), "exec sent after stdout EPIPE started a child");
    } finally {
      killPid(childPid);
      if (fs.existsSync(lateFile)) killPid(Number(fs.readFileSync(lateFile, "utf8").trim()));
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const pidFile = path.join(root, "late.pid");
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    setBeforeExecSpawn(() => gate);
    const frames = [];
    const host = createHostMessageHandler({ write: (message) => frames.push(message) });
    const pending = host.onMessage({
      op: "exec",
      command: `echo $$ > ${JSON.stringify(pidFile)}; sleep 30`,
      cwd: root,
      timeoutMs: 20000,
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      let closed = false;
      const closing = host.close().then(() => { closed = true; });
      await new Promise((resolve) => setImmediate(resolve));
      assert(!closed, "host.close() returned before the accepted exec reached spawn");
      assert(!fs.existsSync(pidFile), "child spawned while close was still waiting");
      release();
      await closing;
      await pending;
      assert(!fs.existsSync(pidFile), "child spawned after host.close() returned");
      assert(frames.some((frame) => frame.ok === false && /closing/.test(frame.error || "")), "closed host reported a successful exec");
    } finally {
      release();
      setBeforeExecSpawn(null);
      if (fs.existsSync(pidFile)) killPid(Number(fs.readFileSync(pidFile, "utf8").trim()));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const parentFile = path.join(root, "parent.pid");
    const pidFile = path.join(root, "child.pid");
    const marker = path.join(root, "after-close.txt");
    const childScript = path.join(root, "child.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setTimeout(() => fs.writeFileSync(process.argv[3], 'wrote-after-close'), 2500);",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "const child = spawn(process.execPath, process.argv.slice(3), { detached: true, stdio: 'inherit' });",
      "child.unref();",
      "process.exit(0);",
      "",
    ].join("\n"));
    const command = `exec ${[process.execPath, parentScript, parentFile, childScript, pidFile, marker]
      .map((value) => JSON.stringify(value)).join(" ")}`;
    const host = createHostMessageHandler({ write: () => {} });
    let childPid = 0;
    let settled = false;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 }).then((result) => {
      settled = true;
      return result;
    });
    try {
      childPid = await waitForPid(pidFile);
      await waitForReparent(childPid, readPid(parentFile), childPid);
      assert(!settled, "exec resolved while the reparented descendant still held stdout");
      await host.close();
      assert(!alive(childPid), `reparented pid ${childPid} survived host.close()`);
      await within(pending, 2000, "exec still running after the new process group was reaped");
      await wait(200);
      assert(!fs.existsSync(marker), "descendant wrote output after host.close() returned");
    } finally {
      killPid(childPid || readPid(pidFile));
      killPid(readPid(parentFile));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-late-pipe-"));
    const parentFile = path.join(root, "parent.pid");
    const replacementFile = path.join(root, "replacement.pid");
    const marker = path.join(root, "replacement-marker");
    const replacementScript = path.join(root, "replacement.mjs");
    const parentScript = path.join(root, "parent.mjs");
    const markerDelay = 1500;
    fs.writeFileSync(replacementScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      `setTimeout(() => fs.writeFileSync(process.argv[2], 'survived-close'), ${markerDelay});`,
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "const [parentFile, replacementFile, script, marker] = process.argv.slice(2);",
      "process.once('SIGTERM', () => {",
      "  setTimeout(() => {",
      "    const replacement = spawn(process.execPath, [script, marker], { detached: true, stdio: 'inherit' });",
      "    fs.writeFileSync(replacementFile, String(replacement.pid));",
      "    replacement.unref();",
      "    process.exit(0);",
      "  }, 80);",
      "});",
      "fs.writeFileSync(parentFile, String(process.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    const host = createHostMessageHandler({ write: () => {} });
    const command = `exec ${[process.execPath, parentScript, parentFile, replacementFile, replacementScript, marker]
      .map((value) => JSON.stringify(value)).join(" ")}`;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 });
    try {
      const parentPid = await waitForPid(parentFile);
      assert(!fs.existsSync(replacementFile), "replacement exists before SIGTERM");
      await within(host.close(), 2000, "host close exceeded Chrome's exit window for the late pipe holder");
      const replacementPid = readPid(replacementFile);
      assert(replacementPid > 0, "SIGTERM handler did not create a detached pipe holder");
      assert(!alive(parentPid), "SIGTERM handler's parent survived host.close");
      assert(!alive(replacementPid), `late detached pipe holder ${replacementPid} survived host.close`);
      await within(pending, 2000, "late pipe holder kept exec pending");
      await wait(Math.max(0, fs.statSync(replacementFile).mtimeMs + markerDelay + 250 - Date.now()));
      assert(!fs.existsSync(marker), "late pipe holder wrote a marker after host.close");
    } finally {
      killPid(readPid(replacementFile));
      killPid(readPid(parentFile));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-timeout-"));
    const parentFile = path.join(root, "parent.pid");
    const holderFile = path.join(root, "holder.pid");
    const termFile = path.join(root, "term.txt");
    const parentScript = path.join(root, "detach.mjs");
    const holderScript = path.join(root, "holder.mjs");
    // On Linux, move the inherited stdout to fd 7 and leave fd 1 and 2 closed
    // to the exec pipe. The holder scan has to inspect descriptors beyond stdio.
    const stdio = process.platform === "linux"
      ? ["ignore", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", 1]
      : ["ignore", 1, "ignore"];
    fs.writeFileSync(holderScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => fs.writeFileSync(process.argv[3], 'SIGTERM'));",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "const [parentFile, holderScript, holderFile, termFile] = process.argv.slice(2);",
      "fs.writeFileSync(parentFile, String(process.pid));",
      `spawn(process.execPath, [holderScript, holderFile, termFile], { detached: true, stdio: ${JSON.stringify(stdio)} }).unref();`,
    ].join("\n"));
    const command = `exec ${[process.execPath, parentScript, parentFile, holderScript, holderFile, termFile]
      .map((value) => JSON.stringify(value)).join(" ")}`;
    const timeoutMs = 1000;
    const returnBudgetMs = 2000;
    const started = performance.now();
    const pending = within(execCommand({ command, cwd: root, timeoutMs }), returnBudgetMs,
      "detached pipe holder kept the timed-out exec pending");
    try {
      const [holderPid, result] = await Promise.all([
        waitForPid(holderFile).then(async (pid) => {
          await waitForReparent(pid, readPid(parentFile), pid);
          return pid;
        }),
        pending,
      ]);
      assert(result.timedOut === true && result.code === 124, `timeout result ${JSON.stringify(result)}`);
      const elapsed = performance.now() - started;
      assert(elapsed < returnBudgetMs, `timed-out exec returned after ${Math.round(elapsed)}ms`);
      assert(alive(holderPid), "timeout result waited for the detached holder to exit");
      const killDeadline = performance.now() + 2000;
      while (alive(holderPid) && performance.now() < killDeadline) await wait(20);
      assert(fs.existsSync(termFile), "detached pipe holder did not receive SIGTERM");
      assert(!alive(holderPid), `timeout left detached pipe holder ${holderPid} alive`);
    } finally {
      killPid(readPid(holderFile));
      killPid(readPid(parentFile));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-picker-"));
    const pidFile = path.join(root, "picker.pid");
    const executable = path.join(root, "zenity");
    const pickerScript = path.join(root, "picker.mjs");
    const previousPath = process.env.PATH;
    const host = createHostMessageHandler({ write: () => {} });
    fs.writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(pickerScript)}\n`, { mode: 0o700 });
    fs.writeFileSync(pickerScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    try {
      process.env.PATH = root + path.delimiter + (previousPath || "");
      const startPicker = () => pickProductDirectory({ platform: "linux" }).catch((err) => err);
      const directPicker = startPicker();
      const directPid = await waitForPid(pidFile);
      assert(processInfo(directPid)?.group === directPid, "directory picker is a process group leader");
      await within(reapPickerProcesses({ graceMs: 100 }), 1500, "picker reaper did not finish");
      assert(!alive(directPid), "directory picker survived standalone reaping");
      await within(directPicker, 1000, "picker request is still pending after standalone reaping");

      fs.unlinkSync(pidFile);
      const hostPicker = process.platform === "linux"
        ? host.onMessage({ type: "rpc.call", callId: "choose-directory", payload: { op: "chooseProductDirectory" } })
        : startPicker();
      const hostPid = await waitForPid(pidFile);
      await within(host.close(), 2000, "directory picker delayed host shutdown");
      assert(!alive(hostPid), "active directory picker survived host.close");
      await within(hostPicker, 1000, "picker request is still pending after host.close");
    } finally {
      killPid(readPid(pidFile));
      await host.close().catch(() => {});
      await reapPickerProcesses({ graceMs: 0 });
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

console.log("PASS native-host");
