import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_TIMEOUT_MS,
  HOST_NAME,
  bootstrapRelay,
  encodeMessage,
  execCommand,
  handleFs,
  handleRequest,
  isUnderAgentRoot,
  parseCallerExtensionId,
  safeJoinRoot,
  tryReadMessage,
} from "./pagelens-host.mjs";
import {
  ensureSecurePrivateDirAndStderrLog,
  launchAgent,
} from "./install-relay-daemon.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const ping = await handleRequest({ op: "ping" });
assert(ping.ok && ping.name === HOST_NAME && ping.version, "ping");
assert(
  ping.repoRoot
    && fs.existsSync(path.join(ping.repoRoot, "package.json"))
    && fs.existsSync(path.join(ping.repoRoot, "native/pagelens-host.mjs")),
  "ping repoRoot",
);
assert(!fs.existsSync(path.join(ping.repoRoot, "tools/media_helper.py")), "audio helper stays out of this project");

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

console.log("PASS native-host");
