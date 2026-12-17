#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { get } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const daemonPath = fileURLToPath(new URL("./relay-daemon.mjs", import.meta.url));
const launchLabel = "com.pagelens.relay-daemon";
const systemdUnit = "pagelens-relay-daemon.service";
const healthTimeoutMs = 500;
const processTimeoutMs = 7000;

function readOptions(args) {
  const options = { extensionIds: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (["install", "uninstall", "start", "stop", "status"].includes(arg) && !options.action) {
      options.action = arg;
    } else if (arg === "--manual") {
      options.manual = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (["--private-dir", "--port", "--allowed-extension-id"].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      if (arg === "--private-dir") options.privateDir = value;
      if (arg === "--port") options.port = value;
      if (arg === "--allowed-extension-id") options.extensionIds.push(value);
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }
  options.action ||= "install";
  options.privateDir = path.resolve(options.privateDir || process.env.PAGELENS_RELAY_PRIVATE_DIR ||
    path.join(os.homedir(), ".pagelens-private"));
  if (options.port !== undefined && (!/^\d+$/.test(options.port) || Number(options.port) > 65535)) {
    throw new Error("Port must be an integer from 0 through 65535");
  }
  if (!options.extensionIds.length) {
    options.extensionIds = (process.env.PAGELENS_RELAY_ALLOWED_EXTENSION_IDS || "")
      .split(",").map((id) => id.trim()).filter(Boolean);
  }
  if (options.extensionIds.some((id) => !/^[a-p]{32}$/.test(id))) {
    throw new Error("Allowed extension IDs must each contain 32 characters from a through p");
  }
  return options;
}

function daemonCommand(options) {
  const command = [process.execPath, daemonPath, "--private-dir", options.privateDir];
  if (options.port !== undefined) command.push("--port", options.port);
  for (const id of options.extensionIds) command.push("--allowed-extension-id", id);
  return command;
}

function writeServiceFile(file, contents) {
  try {
    if (fs.readFileSync(file, "utf8") === contents) return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return true;
}

export function serviceCommand(program, args, required = true, timeoutMs = 10000) {
  const result = spawnSync(program, args, { encoding: "utf8", timeout: Math.max(1, Math.floor(timeoutMs)) });
  if (result.error) throw new Error(`${program} could not run: ${result.error.message}`);
  if (required && result.status !== 0) {
    throw new Error(`${program} ${args.join(" ")} failed: ${result.stderr.trim() || result.status}`);
  }
  return result.status === 0;
}

export function ensureSecurePrivateDirAndStderrLog(privateDir) {
  if (!fs.existsSync(privateDir)) {
    fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(privateDir, 0o700);
  }
  const dirStat = fs.lstatSync(privateDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Relay private directory must be a real directory: ${privateDir}`);
  }
  if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
    throw new Error(`Relay private directory must be owned by the current user: ${privateDir}`);
  }
  if ((dirStat.mode & 0o7777) !== 0o700) {
    throw new Error(`Relay private directory permissions must be 0700: ${privateDir}`);
  }

  const logPath = path.join(privateDir, "relay-daemon.stderr.log");
  const fd = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT |
    fs.constants.O_APPEND | (fs.constants.O_NONBLOCK || 0) | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const logStat = fs.fstatSync(fd);
    if (!logStat.isFile() || (typeof process.getuid === "function" && logStat.uid !== process.getuid())) {
      throw new Error(`Relay stderr log must be a regular file owned by the current user: ${logPath}`);
    }
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

export function waitForLaunchAgentUnload(launchctl, target, deadline = performance.now() + 2000) {
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const probeTimeoutMs = Math.min(2000, Math.max(1, Math.floor(remaining)));
    const loaded = launchctl(["print", target], false, probeTimeoutMs);
    if (performance.now() >= deadline) break;
    if (!loaded) return;
    const sleepRemaining = deadline - performance.now();
    if (sleepRemaining <= 0) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, Math.floor(sleepRemaining)));
  }
  throw new Error(`Timed out waiting for ${launchLabel} to unload after launchctl bootout`);
}

export function launchAgent(command, { privateDir, serviceCommandFn = serviceCommand } = {}) {
  const file = path.join(os.homedir(), "Library", "LaunchAgents", `${launchLabel}.plist`);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${launchLabel}`;
  const launchctl = (args, required = true, timeoutMs = 10000) =>
    serviceCommandFn("/bin/launchctl", args, required, timeoutMs);
  const loaded = () => launchctl(["print", target], false);
  const stop = () => {
    const deadline = performance.now() + 2000;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for ${launchLabel} to unload after launchctl bootout`);
    }
    const probeTimeoutMs = Math.min(2000, Math.max(1, Math.floor(remaining)));
    if (!launchctl(["print", target], false, probeTimeoutMs)) {
      if (performance.now() >= deadline) {
        throw new Error(`Timed out waiting for ${launchLabel} to unload after launchctl bootout`);
      }
      return;
    }
    const bootoutRemaining = deadline - performance.now();
    if (bootoutRemaining <= 0) {
      throw new Error(`Timed out waiting for ${launchLabel} to unload after launchctl bootout`);
    }
    const bootoutTimeoutMs = Math.min(2000, Math.max(1, Math.floor(bootoutRemaining)));
    launchctl(["bootout", target], true, bootoutTimeoutMs);
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for ${launchLabel} to unload after launchctl bootout`);
    }
    waitForLaunchAgentUnload(launchctl, target, deadline);
  };
  const start = () => {
    ensureSecurePrivateDirAndStderrLog(privateDir);
    if (loaded()) return;
    launchctl(["enable", target]);
    launchctl(["bootstrap", domain, file]);
  };
  const xml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const contents = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${launchLabel}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardErrorPath</key><string>${xml(path.join(privateDir, "relay-daemon.stderr.log"))}</string>
</dict>
</plist>
`;
  return {
    file,
    start,
    stop,
    install() {
      ensureSecurePrivateDirAndStderrLog(privateDir);
      if (writeServiceFile(file, contents)) stop();
      start();
    },
    uninstall() {
      stop();
      fs.rmSync(file, { force: true });
    },
  };
}

function systemdService(command) {
  const configDir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const file = path.join(configDir, "systemd", "user", systemdUnit);
  const systemctl = (...args) => serviceCommand("systemctl", ["--user", ...args]);
  const stop = () => systemctl("stop", systemdUnit);
  const start = () => systemctl("start", systemdUnit);
  const execArgs = [`:${command[0]}`, ...command.slice(1)]
    .map((arg) => JSON.stringify(arg.replaceAll("%", "%%"))).join(" ");
  const contents = `[Unit]
Description=PageLens Loopback Relay Daemon

[Service]
Type=simple
ExecStart=${execArgs}
Restart=on-failure
RestartSec=2
UMask=0077

[Install]
WantedBy=default.target
`;
  return {
    file,
    start,
    stop,
    install() {
      const existed = fs.existsSync(file);
      if (writeServiceFile(file, contents)) {
        systemctl("daemon-reload");
        if (existed) systemctl("try-restart", systemdUnit);
      }
      systemctl("enable", "--now", systemdUnit);
    },
    uninstall() {
      systemctl("disable", "--now", systemdUnit);
      fs.rmSync(file);
      systemctl("daemon-reload");
    },
  };
}

function readDiscovery(privateDir) {
  let fd;
  try {
    fd = fs.openSync(path.join(privateDir, "relay.json"), fs.constants.O_RDONLY |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid())) return null;
    const data = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!Number.isInteger(data?.pid) || data.pid < 2 || data.pid > 0x7fffffff ||
      !Number.isInteger(data.port) || data.port < 1 || data.port > 65535 ||
      typeof data.relayId !== "string" || !data.relayId) return null;
    return data;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function hasLiveRelay(data) {
  return new Promise((resolve) => {
    const request = get({
      host: "127.0.0.1",
      port: data.port,
      path: "/v1/health",
      agent: false,
      signal: AbortSignal.timeout(healthTimeoutMs),
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(false);
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 4096) {
          response.destroy();
          resolve(false);
        }
      });
      response.on("error", () => resolve(false));
      response.on("aborted", () => resolve(false));
      response.on("end", () => {
        try {
          const status = JSON.parse(body);
          resolve(status.ok === true && status.relayId === data.relayId);
        } catch {
          resolve(false);
        }
      });
    });
    request.on("error", () => resolve(false));
  });
}

async function relayStatus(privateDir) {
  const data = readDiscovery(privateDir);
  return data && await hasLiveRelay(data) ? data : null;
}

async function waitFor(readState, isReady, isStillPossible = () => true) {
  const deadline = Date.now() + processTimeoutMs;
  do {
    const state = await readState();
    if (isReady(state)) return state;
    if (!isStillPossible()) break;
    await delay(75);
  } while (Date.now() < deadline);
  return undefined;
}

async function startManual(command, readState) {
  const running = await readState();
  if (running) return running;
  const [executable, ...args] = command;
  const child = spawn(executable, args, { detached: true, stdio: "ignore" });
  let failure;
  child.once("error", (error) => { failure = error.message; });
  child.unref();
  const started = await waitFor(readState, Boolean,
    () => !failure && child.exitCode === null && child.signalCode === null);
  if (started) return started;
  if (child.exitCode === null && child.signalCode === null && !failure) child.kill("SIGTERM");
  throw new Error(`Relay daemon failed to start${failure ? `: ${failure}` : ""}`);
}

async function stopManual(readState) {
  const running = await readState();
  if (!running) return;
  const result = spawnSync("ps", ["-ww", "-p", String(running.pid), "-o", "command="], {
    encoding: "utf8", timeout: 1000,
  });
  const command = result.stdout?.trim() || "";
  const expected = `${process.execPath} ${daemonPath}`;
  if (result.status !== 0 || (command !== expected && !command.startsWith(`${expected} `))) {
    throw new Error("Could not verify the relay daemon process identity");
  }
  try {
    process.kill(running.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  if (await waitFor(readState, (state) => state === null) === undefined) {
    throw new Error("Relay daemon is still responding after SIGTERM");
  }
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  if (options.help) {
    console.log(`Usage: node native/install-relay-daemon.mjs [install|uninstall|start|stop|status]
  install      Register and start the per-user launchd or systemd service (default)
  uninstall    Stop and remove the per-user service
  start|stop    Manage the installed service, or a detached process if no service is installed
  status       Read current daemon health and loopback port
  --manual     Manage a detached process independently of the service
  --private-dir <path>  Relay state directory (default ~/.pagelens-private)
  --port <port>        Override the listen port when installing or starting a process
  --allowed-extension-id <id>  Restrict extension origins (repeatable)`);
    return;
  }
  const { action, manual, privateDir } = options;
  const command = daemonCommand(options);
  const service = process.platform === "darwin" ? launchAgent(command, { privateDir }) :
    process.platform === "linux" ? systemdService(command) : null;
  const installed = service && fs.existsSync(service.file);
  const readState = () => relayStatus(privateDir);
  if (action === "install" || action === "uninstall") {
    if (manual || !service) throw new Error("Automatic service installation requires macOS or Linux");
    if (action === "install") {
      if (!installed) await stopManual(readState);
      service.install();
      const running = await waitFor(readState, Boolean);
      if (!running) throw new Error("Service was registered but the relay daemon did not become healthy");
      console.log(`Installed ${service.file}\nRelay daemon running at 127.0.0.1:${running.port} (PID ${running.pid})`);
    } else if (installed) {
      service.uninstall();
      console.log(`Removed ${service.file}`);
    } else {
      console.log("Relay daemon service is not installed");
    }
  } else if (action === "start") {
    let running;
    if (installed && !manual) {
      service.start();
      running = await waitFor(readState, Boolean);
      if (!running) throw new Error("Service started but the relay daemon did not become healthy");
    } else {
      running = await startManual(command, readState);
    }
    console.log(`Relay daemon running at 127.0.0.1:${running.port} (PID ${running.pid})`);
  } else if (action === "stop") {
    if (installed && !manual) {
      service.stop();
      if (await waitFor(readState, (state) => state === null) === undefined) {
        throw new Error("Relay daemon is still responding after service stop");
      }
    } else {
      await stopManual(readState);
    }
    console.log("Relay daemon stopped");
  } else {
    const running = await readState();
    console.log(running ? `Relay daemon running at 127.0.0.1:${running.port} (PID ${running.pid})` :
      "Relay daemon stopped");
  }
}

function safeRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const entryPath = process.argv[1];
if (entryPath && safeRealpath(entryPath) === safeRealpath(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
