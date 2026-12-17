#!/usr/bin/env node
/**
 * PageLens Chrome Native Messaging host.
 * Protocol: 4-byte native-endian length + UTF-8 JSON. Logs go to stderr only.
 */

import { accountStore } from "./temu-account-store.mjs";
import { draftPort } from "./mx-draft-port.mjs";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_PORT_MESSAGE_BYTES, SOCKET_PROTOCOL, connectGateway, createBroker, defaultSocketPath } from "./gateway.mjs";
import { createBinResolver } from "./hubs/bin-resolver.mjs";
import { assertWithinNativeFrame, createPayloadStore } from "./hubs/payload-store.mjs";
import { createHubRegistry } from "./hubs/registry.mjs";
import {
  HUB_ERROR_CODES,
  HUB_PROTOCOL,
  HubError,
  MAX_NATIVE_FRAME_BYTES,
  isValidProfileMarker,
  serializeHubError,
  utf8ByteLength,
} from "./hubs/types.mjs";
import { shellPolicyBlock } from "../extension/lib/agent/shell-policy.js";
import { loadProductDirectory, readProductSizeChartChunk } from "./product-directory.mjs";
import { pickProductDirectory, reapPickerProcesses } from "./product-directory-picker.mjs";
import {
  expandUserPath,
  fileExt,
  isSkillFile,
  looksAbsolutePath,
  MAX_FS_TEXT,
  MAX_SKILL_COUNT,
  MAX_SKILL_DEPTH,
  parseSkillMeta,
  SKILL_META_HEAD,
  shouldSkipDir,
  splitRelParts,
  TEXT_FILE_EXT,
} from "../extension/lib/fs-path.js";

const activeExecChildren = new Set();
const stubbornPids = new Map();
let activePickerRequests = 0;
// Timeout snapshots the group before SIGTERM. The shell can fork a replacement
// in that handler and exit, which drops it from activeExecChildren. The leader
// pid stays here so a later close can still signal the process group.
const liveGroups = new Map();
// Close only used to snapshot children that had already reached spawn. An exec
// accepted earlier can still be inside its async import and call spawn after
// that snapshot. Count those launches and refuse them once shutdown begins.
let execEpoch = 0;
let execSetup = 0;
const execSetupWaiters = new Set();
let beforeExecSpawn = null;
const FORCE_KILL_GRACE_MS = 1500;
// Chrome SIGKILLs a native host about 2s after the port closes. Shutdown must
// finish inside that window, so it cannot use the longer command-timeout grace.
const SHUTDOWN_GRACE_MS = 700;

export const HOST_NAME = "com.pagelens.agent.host";
export const HOST_VERSION = "1.5.0";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 300_000;
export const MAX_OUTPUT = 200_000;
export const MAX_COMMAND = 32_000;

function safeRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const isMain =
  Boolean(process.argv[1]) && safeRealpath(fileURLToPath(import.meta.url)) === safeRealpath(process.argv[1]);

export function encodeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function tryReadMessage(buf) {
  if (buf.length < 4) return null;
  const len = buf.readUInt32LE(0);
  if (len < 0 || len > 8 * 1024 * 1024) {
    throw new Error(`native message too large: ${len}`);
  }
  if (buf.length < 4 + len) return null;
  const json = buf.subarray(4, 4 + len).toString("utf8");
  const msg = JSON.parse(json);
  return { msg, rest: buf.subarray(4 + len) };
}

function clip(text, max = MAX_OUTPUT) {
  const s = String(text || "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n【已截断，共 ${s.length} 字】`;
}

function resolveCwd(raw) {
  const cwd = String(raw || "").trim() || os.homedir();
  if (!path.isAbsolute(cwd)) throw new Error("cwd 必须是绝对路径。");
  if (cwd.includes("\0")) throw new Error("cwd 不合法。");
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`cwd 不存在或不是目录：${cwd}`);
  }
  return cwd;
}

function resolveTimeout(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_TIMEOUT_MS);
}

function loginShell() {
  const fallback = fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
  const sh = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : fallback;
  if (process.platform === "win32") return { bin: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c"] };
  return { bin: sh, args: ["-lc"] };
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

function processQuery(command, args, timeout) {
  return spawnSync(command, args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
}

function psTable() {
  if (process.platform === "win32") return [];
  const { stdout, status } = processQuery("ps", ["-axo", "pid=,ppid=,pgid="]);
  if (status !== 0) return [];
  const rows = [];
  for (const line of (stdout || "").split("\n")) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/u).map(Number);
    if (pid > 0 && pid !== process.pid && Number.isInteger(ppid) && Number.isInteger(pgid)) {
      rows.push({ pid, ppid, pgid });
    }
  }
  return rows;
}

function linuxPidStat(pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

function alivePid(pid) {
  try {
    process.kill(pid, 0);
    // An adopted zombie can be visible until its new parent collects it.
    return linuxPidStat(pid)?.[0] !== "Z";
  } catch {
    return false;
  }
}

function pidIdentity(pid) {
  if (process.platform === "win32") return "";
  const { stdout } = processQuery("ps", ["-p", String(pid), "-o", "lstart="]);
  const started = stdout?.trim();
  const ticks = linuxPidStat(pid)?.[19];
  return started || ticks ? `${started || ""}:${ticks || ""}` : "";
}

function openPipeFd(stream) {
  const fd = stream?._handle?.fd;
  return Number.isInteger(fd) && fd >= 0 && !stream.destroyed && !stream.readableEnded ? fd : null;
}

function openPipeChildren() {
  return [...activeExecChildren].filter((child) => openPipeFd(child.stdout) !== null || openPipeFd(child.stderr) !== null);
}

function localPipeIds(fds) {
  const ids = new Set();
  const { stdout } = processQuery("lsof", ["-nP", "-p", String(process.pid), "-a", "-d", fds.join(",")]);
  for (const row of (stdout || "").split("\n")) {
    // The child's NAME column points back to the device ID on the host row.
    const id = row.match(/(0x[0-9a-f]+).*\s->0x[0-9a-f]+/iu)?.[1];
    if (id) ids.add(id.toLowerCase());
  }
  return ids;
}

function linuxPipeHolderPids(fds) {
  const sockets = new Set();
  const peers = new Set();
  for (const fd of fds) {
    try {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (target.startsWith("pipe:[")) peers.add(target);
      const inode = target.match(/^socket:\[(\d+)\]$/u)?.[1];
      if (inode) sockets.add(inode);
    } catch { /* fd already closed */ }
  }
  if (sockets.size) {
    // Node uses UNIX socket pairs for child stdio on Linux. Map each host
    // socket to its peer before identifying which processes still own it.
    const { stdout } = processQuery("ss", ["-H", "-x", "-a"]);
    for (const line of (stdout || "").split("\n")) {
      const cols = line.trim().split(/\s+/u);
      const base = cols[0] === "u_str" || cols[0] === "u_dgr" || cols[0] === "u_seq" ? 4 : 3;
      if (cols.length <= base + 3) continue;
      const localInode = cols[base + 1];
      const peerInode = cols[base + 3];
      if (sockets.has(localInode) && /^\d+$/u.test(peerInode)) peers.add(`socket:[${peerInode}]`);
      if (sockets.has(peerInode) && /^\d+$/u.test(localInode)) peers.add(`socket:[${localInode}]`);
    }
  }
  if (!peers.size) return [];
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 0 || pid === process.pid) continue;
    const dir = `/proc/${pid}/fd`;
    let descriptors;
    try {
      descriptors = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const descriptor of descriptors) {
      try {
        if (!peers.has(fs.readlinkSync(`${dir}/${descriptor}`))) continue;
        found.push(pid);
        break;
      } catch {
        /* process or fd disappeared */
      }
    }
  }
  return found;
}

function pipeHolderPids(children) {
  if (process.platform === "win32") return [];
  const fds = [...new Set(children.flatMap((child) => [openPipeFd(child.stdout), openPipeFd(child.stderr)]))]
    .filter((fd) => fd !== null);
  if (!fds.length) return [];
  if (process.platform === "linux") return linuxPipeHolderPids(fds);

  const pipeIds = localPipeIds(fds);
  if (!pipeIds.size) return [];
  const { stdout } = processQuery("lsof", ["-nP", "-d", "1,2", "-F", "pn"]);
  const found = new Set();
  let pid = 0;
  for (const row of (stdout || "").split("\n")) {
    if (row.startsWith("p")) {
      pid = Number(row.slice(1));
    } else if (row.startsWith("n")) {
      const id = row.match(/^n->(0x[0-9a-f]+)/iu)?.[1]?.toLowerCase();
      if (pipeIds.has(id) && pid > 0 && pid !== process.pid) found.add(pid);
    }
  }
  return [...found];
}

function trackPipeHolders(children, leader, pipeLeaders) {
  // A reparented process can leave the group but still hold the exec pipe.
  for (const pid of pipeHolderPids(children)) {
    if (stubbornPids.has(pid) || !alivePid(pid)) continue;
    const identity = pidIdentity(pid);
    if (!identity) continue;
    pipeLeaders?.add(pid);
    stubbornPids.set(pid, { leader: leader ?? pid, identity });
    signalPid(pid, "SIGTERM");
  }
}

function groupExists(leader) {
  if (process.platform === "win32" || !Number.isInteger(leader) || leader <= 0) return false;
  try {
    process.kill(-leader, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function snapshotTree(leader, rows) {
  // The group also finds children reparented after the login shell exited.
  const group = new Set();
  const byParent = new Map();
  for (const { pid, ppid, pgid } of rows) {
    if (pgid === leader) group.add(pid);
    if (!byParent.has(ppid)) byParent.set(ppid, []);
    byParent.get(ppid).push(pid);
  }
  const pids = new Set();
  const pending = [leader, ...group];
  while (pending.length) {
    const pid = pending.pop();
    if (pids.has(pid)) continue;
    pids.add(pid);
    for (const childPid of byParent.get(pid) || []) pending.push(childPid);
  }
  return { group, pids };
}

function signalTree(leader, group, pids, signal) {
  if (process.platform === "win32") {
    const args = ["/PID", String(leader), "/T"];
    if (signal === "SIGKILL") args.push("/F");
    processQuery("taskkill", args, 300);
    return;
  }
  let groupSignalled = false;
  if (group) {
    try {
      process.kill(-leader, signal);
      groupSignalled = true;
    } catch { /* group already gone */ }
  }
  for (const pid of pids) {
    if (!groupSignalled || !group.has(pid)) signalPid(pid, signal);
  }
}

function sameProcess(pid, item) {
  if (!alivePid(pid)) return false;
  return process.platform === "win32" || Boolean(item.identity && pidIdentity(pid) === item.identity);
}

function groupStillOwned(leader, item) {
  return !item.pipeOnly && groupExists(leader) && (!alivePid(leader) || sameProcess(leader, item));
}

function forceKillLeader(leader, item = liveGroups.get(leader), rows) {
  if (!item) return;
  item.escalated = true;
  const group = groupStillOwned(leader, item)
    ? new Set((rows ?? psTable()).filter((row) => row.pgid === leader).map((row) => row.pid))
    : null;
  const live = [];
  for (const [pid, tracked] of stubbornPids) {
    if (tracked.leader !== leader) continue;
    if (group?.has(pid) || sameProcess(pid, tracked)) live.push(pid);
  }
  if (group || live.length) signalTree(leader, group, live, "SIGKILL");
}

// Remember the PGID even after Node has reaped the login shell. Timeout and
// host close both rescan the group and inherited pipes before escalation.
function beginTerminate(leader, rows) {
  const existing = liveGroups.get(leader);
  if (existing?.terminating) return existing;
  if (existing && !groupStillOwned(leader, existing)) {
    liveGroups.delete(leader);
    return;
  }
  const { group, pids } = snapshotTree(leader, rows ?? psTable());
  const item = { identity: existing ? existing.identity : pidIdentity(leader), terminating: true, timer: null };
  liveGroups.set(leader, item);
  for (const pid of pids) {
    if (!alivePid(pid) || stubbornPids.has(pid)) continue;
    stubbornPids.set(pid, { leader, identity: pid === leader ? item.identity : pidIdentity(pid) });
  }
  if (!item.identity && process.platform !== "win32") pids.delete(leader);
  signalTree(leader, group, pids, "SIGTERM");
  return item;
}

function rememberOrphanGroup(leader) {
  if (!leader || liveGroups.has(leader) || alivePid(leader) || !groupExists(leader)) return;
  liveGroups.set(leader, { identity: "", terminating: false, timer: null });
}

function clearTerminations(leaders) {
  for (const leader of leaders) {
    clearTimeout(liveGroups.get(leader)?.timer);
    liveGroups.delete(leader);
  }
  for (const [pid, item] of stubbornPids) {
    if (leaders.has(item.leader)) stubbornPids.delete(pid);
  }
}

async function reapExecProcesses({ graceMs = FORCE_KILL_GRACE_MS } = {}) {
  const until = Date.now() + graceMs;
  let rows;
  for (const child of activeExecChildren) {
    if (!child.pid || liveGroups.has(child.pid)) continue;
    if (child.exitCode != null || child.signalCode != null) rememberOrphanGroup(child.pid);
    else beginTerminate(child.pid, rows ??= psTable());
  }
  const leaders = new Set(liveGroups.keys());
  const pipeLeaders = new Set();
  for (const leader of leaders) {
    const item = liveGroups.get(leader);
    clearTimeout(item.timer);
    if (!item.terminating) beginTerminate(leader, rows ??= psTable());
  }
  if (!leaders.size && !openPipeChildren().length) return;
  const occupied = () => [...stubbornPids].some(([pid, item]) =>
    (leaders.has(item.leader) || pipeLeaders.has(pid)) && alivePid(pid))
    || [...leaders].some((leader) => groupExists(leader));
  let scannedPipes = false;
  let wasClear = false;
  while (Date.now() < until) {
    let clear = !occupied();
    if (clear) {
      const open = openPipeChildren();
      clear = open.length === 0;
      if (open.length && !scannedPipes) {
        scannedPipes = true;
        trackPipeHolders(open, undefined, pipeLeaders);
      }
    }
    if (clear && wasClear) {
      clearTerminations(new Set([...leaders, ...pipeLeaders]));
      return;
    }
    wasClear = clear;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  rows = [...leaders].some((leader) => groupExists(leader)) ? psTable() : [];
  for (const leader of leaders) forceKillLeader(leader, liveGroups.get(leader), rows);
  for (const pid of pipeLeaders) {
    const item = stubbornPids.get(pid);
    if (item && sameProcess(pid, item)) signalPid(pid, "SIGKILL");
  }
  const killUntil = Date.now() + 250;
  while (Date.now() < killUntil && occupied()) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Let Node observe EOF after SIGKILL before looking for a late detached heir.
  await new Promise((resolve) => setImmediate(resolve));
  const lateHolders = pipeHolderPids(openPipeChildren());
  for (const pid of lateHolders) signalPid(pid, "SIGKILL");
  const lateUntil = Date.now() + 250;
  while (Date.now() < lateUntil && lateHolders.some(alivePid)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  clearTerminations(new Set([...leaders, ...pipeLeaders]));
}

function releaseExecSetup() {
  execSetup -= 1;
  if (execSetup > 0) return;
  for (const wake of execSetupWaiters) wake();
  execSetupWaiters.clear();
}

function waitForExecSetup() {
  if (execSetup === 0) return Promise.resolve();
  return new Promise((resolve) => execSetupWaiters.add(resolve));
}

const CLOSING_EXEC = { ok: false, error: "Native host is closing." };

// Tests hold the launch here so close() can be observed before spawn.
export function setBeforeExecSpawn(fn) {
  beforeExecSpawn = typeof fn === "function" ? fn : null;
}

export async function execCommand({ command, cwd, timeoutMs } = {}) {
  const epoch = execEpoch;
  execSetup += 1;
  let launched = null;
  try {
    if (epoch !== execEpoch) return CLOSING_EXEC;
    const cmd = String(command || "").trim();
    if (!cmd) return { ok: false, error: "command 不能为空。" };
    if (cmd.length > MAX_COMMAND) return { ok: false, error: "command 过长。" };
    const blocked = shellPolicyBlock(cmd);
    if (blocked) return { ok: false, error: blocked };

    let workdir;
    try {
      workdir = resolveCwd(cwd);
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }

    const timeout = resolveTimeout(timeoutMs);
    const shell = loginShell();
    if (beforeExecSpawn) await beforeExecSpawn();
    if (epoch !== execEpoch) return CLOSING_EXEC;
    const started = Date.now();

    launched = new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const child = spawn(shell.bin, [...shell.args, cmd], {
        cwd: workdir,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group so shutdown can signal the shell and its children together.
        detached: process.platform !== "win32",
      });
      activeExecChildren.add(child);
      child.once("close", () => {
        activeExecChildren.delete(child);
        rememberOrphanGroup(child.pid);
      });
      child.once("error", () => activeExecChildren.delete(child));

      const finish = (extra) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: true,
          code: extra.code,
          stdout: clip(stdout),
          stderr: clip(stderr),
          timedOut,
          ms: Date.now() - started,
          cwd: workdir,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        if (!child.pid || epoch !== execEpoch) return;
        const leader = child.pid;
        const graceAt = Date.now() + FORCE_KILL_GRACE_MS;
        const exited = child.exitCode != null || child.signalCode != null;
        if (exited) rememberOrphanGroup(leader);
        const group = !exited || liveGroups.has(leader) ? beginTerminate(leader) : null;
        // A detached holder can keep the pipes open after the whole group exits.
        const item = group ?? { identity: "", terminating: true, pipeOnly: true, timer: null };
        liveGroups.set(leader, item);
        let timerFired = false;
        const armHolders = () => trackPipeHolders([child], leader);
        item.timer = setTimeout(() => {
          timerFired = true;
          forceKillLeader(leader, item);
          if (settled) clearTerminations(new Set([leader]));
        }, Math.max(0, graceAt - Date.now()));
        item.timer.unref?.();

        const cut = () => {
          armHolders();
          // Shutdown or the timeout timer may have escalated while the
          // shell was still alive. Apply that escalation to late holders too.
          if (item.escalated) forceKillLeader(leader, item);
          if (timerFired) clearTerminations(new Set([leader]));
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ code: 124 });
        };
        if (exited) cut();
        else child.once("exit", cut);
      }, timeout);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        stderr += err?.message || String(err);
        finish({ code: 127 });
      });
      child.on("close", (code, signal) => {
        finish({ code: timedOut ? 124 : code == null ? (signal ? 1 : 0) : code });
      });
    });
  } finally {
    releaseExecSetup();
  }
  return launched || CLOSING_EXEC;
}

function resolveAbs(raw) {
  const expanded = expandUserPath(raw, os.homedir());
  if (!expanded) throw new Error("路径不能为空。");
  if (expanded.includes("\0")) throw new Error("路径不合法。");
  if (!path.isAbsolute(expanded) && !looksAbsolutePath(expanded)) {
    throw new Error("必须是绝对路径（或以 ~ 开头）。");
  }
  const abs = path.resolve(expanded);
  if (!path.isAbsolute(abs)) throw new Error("必须是绝对路径（或以 ~ 开头）。");
  return abs;
}

export function safeJoinRoot(root, rel) {
  const base = resolveAbs(root);
  const parts = String(rel || "").trim() ? splitRelParts(rel) : [];
  const abs = path.resolve(base, ...parts);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(prefix)) throw new Error("路径超出目录。");
  return abs;
}

const AGENT_DENY_SEG = new Set([".pagelens-private", ".ssh", ".aws", ".gnupg", ".kube", ".netrc"]);

export function agentFsRoots(extra = []) {
  const home = os.homedir();
  const roots = [
    home,
    path.join(home, "Downloads"),
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    os.tmpdir(),
    path.join(home, ".cache", "pagelens-docs"),
    path.join(home, ".agent-reach"),
  ];
  for (const raw of extra || []) {
    try {
      if (raw) roots.push(resolveAbs(raw));
    } catch {
      /* skip bad extra root */
    }
  }
  return [...new Set(roots.map((r) => path.resolve(r)))];
}

export function isUnderAgentRoot(abs, extraRoots) {
  const target = path.resolve(abs);
  return agentFsRoots(extraRoots).some((root) => {
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return target === root || target.startsWith(prefix);
  });
}

function denyAgentAbs(abs, extraRoots) {
  const segs = String(abs || "").split(/[/\\]/);
  if (segs.some((s) => AGENT_DENY_SEG.has(s))) return `已拦截敏感路径：${abs}`;
  if (!isUnderAgentRoot(abs, extraRoots)) {
    return `已拦截：只能访问家目录、下载/桌面/文档、临时目录、字幕缓存或 ~/.agent-reach。收到：${abs}`;
  }
  return "";
}

function sortEntries(entries) {
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

function readFileHead(filePath, max = SKILL_META_HEAD) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function scanSkillTreeFromPath(root, { maxSkills = MAX_SKILL_COUNT, maxDepth = MAX_SKILL_DEPTH } = {}) {
  const files = [];
  let truncated = false;

  const walk = (dir, prefix, depth) => {
    if (truncated) return;
    if (depth > maxDepth) return;
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of names) {
      if (truncated) return;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (shouldSkipDir(name)) continue;
        walk(path.join(dir, name), prefix ? `${prefix}/${name}` : name, depth + 1);
        continue;
      }
      if (!ent.isFile() || !isSkillFile(name)) continue;
      if (files.length >= maxSkills) {
        truncated = true;
        return;
      }
      const rel = prefix ? `${prefix}/${name}` : name;
      let text = "";
      try {
        text = readFileHead(path.join(dir, name));
      } catch {
        continue;
      }
      const meta = parseSkillMeta(text);
      files.push({
        path: rel,
        name: meta?.name || "",
        when: meta?.when || "",
      });
    }
  };

  walk(root, "", 0);
  return { files, truncated };
}

function productDirectoryResponse(directory) {
  if (Buffer.byteLength(JSON.stringify(directory), "utf8") > MAX_PORT_MESSAGE_BYTES) {
    return { ok: false, error: "商品目录资料超过 Chrome 单次读取上限，请分成较小的目录读取。" };
  }
  return directory;
}

function writeHostedFile({ root, rel, offset, data, final }) {
  if (!Number.isSafeInteger(offset) || offset < 0 || typeof final !== "boolean" ||
      typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data) || data.length % 4 ||
      data.length > 640 * 1024 || !/\.(?:jpe?g|png|webp|json)$/iu.test(rel || "")) {
    throw new Error("全托管文件分块无效。");
  }
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || offset + bytes.length > 8 * 1024 * 1024) throw new Error("全托管文件大小无效。");
  const base = fs.realpathSync(resolveAbs(root));
  const target = safeJoinRoot(base, rel);
  const parent = path.dirname(target);
  if (fs.realpathSync(parent).normalize("NFC") !== parent.normalize("NFC")) throw new Error("输出目录包含符号链接。");
  const part = target + ".part";
  const flags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (offset === 0 ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0);
  const file = fs.openSync(part, flags, 0o600);
  try {
    const state = fs.fstatSync(file);
    if (!state.isFile() || state.nlink !== 1 || state.size !== offset) throw new Error("全托管文件分块顺序已变化。");
    if (fs.writeSync(file, bytes, 0, bytes.length, offset) !== bytes.length) throw new Error("全托管文件未完整写入。");
  } finally { fs.closeSync(file); }
  if (final) {
    fs.linkSync(part, target);
    fs.unlinkSync(part);
  }
  return { ok: true, offset: offset + bytes.length };
}

function handleCrossBorderMedia(action, req) {
  const parent = fs.realpathSync(os.tmpdir());
  if (action === "openCrossBorderMedia") {
    const root = fs.mkdtempSync(path.join(parent, "pagelens-cross-border-"));
    return { ok: true, root, folder: path.basename(root) };
  }
  if (!/^pagelens-cross-border-[A-Za-z0-9]{6}$/u.test(req.folder || "")) {
    throw Error("无效的派单素材临时目录。");
  }
  const root = path.join(parent, req.folder);
  if (!fs.existsSync(root)) return { ok: true };
  if (fs.realpathSync(root) !== root) throw Error("派单素材目录不能是符号链接。");
  fs.rmSync(root, { recursive: true });
  return { ok: true };
}

export function handleFs(req) {
  const action = String(req?.action || "").trim();
  const agentScope = req?.scope === "agent";
  try {
    if (action === "loadProductDirectory") {
      if (agentScope) return { ok: false, op: "fs", action, error: "请在 PageLens 中手动选择商品目录。" };
      return productDirectoryResponse(loadProductDirectory(resolveAbs(req.path)));
    }
    if (action === "readProductSizeChartChunk") {
      if (agentScope) return { ok: false, op: "fs", action, error: "请通过 PageLens 商品目录读取图片。" };
      const { folder, expectedPath, offset, revision, asset } = req;
      return readProductSizeChartChunk({ root: resolveAbs(req.root), folder, expectedPath, offset, revision, asset });
    }
    if (agentScope && ["writeText", "deleteFile", "ensureDir", "claimInboxJob", "writeHostedFile"].includes(action)) {
      return { ok: false, op: "fs", action, error: "已拦截：agent 不能通过此接口写文件。" };
    }
    if (action === "openCrossBorderMedia" || action === "closeCrossBorderMedia") {
      if (agentScope) throw Error("只能由扩展派单执行器访问临时素材。");
      return handleCrossBorderMedia(action, req);
    }
    if (action === "writeHostedFile") return writeHostedFile(req);
    if (action === "stat") {
      const abs = resolveAbs(req.path);
      if (!fs.existsSync(abs)) return { ok: false, op: "fs", action, error: `路径不存在：${abs}` };
      const st = fs.statSync(abs);
      return {
        ok: true,
        op: "fs",
        action,
        path: abs,
        name: path.basename(abs) || abs,
        kind: st.isDirectory() ? "directory" : "file",
      };
    }
    if (action === "ensureDir") {
      const abs = resolveAbs(req.path);
      fs.mkdirSync(abs, { recursive: true });
      const st = fs.statSync(abs);
      if (!st.isDirectory()) return { ok: false, op: "fs", action, error: `不是目录：${abs}` };
      return {
        ok: true,
        op: "fs",
        action,
        path: abs,
        name: path.basename(abs) || abs,
        kind: "directory",
      };
    }
    if (action === "readdir") {
      const abs = safeJoinRoot(req.root || req.path, req.rel || "");
      if (agentScope) {
        const denied = denyAgentAbs(abs, req.extraRoots);
        if (denied) return { ok: false, op: "fs", action, error: denied };
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { ok: false, op: "fs", action, error: `不是目录：${abs}` };
      }
      const relParts = String(req.rel || "").trim() ? splitRelParts(req.rel) : [];
      const list = (directory, prefix) => sortEntries(fs.readdirSync(directory, { withFileTypes: true }).slice(0, 200).map(ent => ({
        name: ent.name,
        kind: ent.isDirectory() ? "directory" : "file",
        path: [...prefix, ent.name].join("/"),
      })));
      const entries = list(abs, relParts);
      let directedEntries;
      if (!agentScope && /^[a-p]{32}$/.test(req.inboxId || "")) {
        const directedDir = path.join(abs, req.inboxId);
        try { directedEntries = list(directedDir, [req.inboxId]); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      return {
        ok: true,
        op: "fs",
        action,
        folder: path.basename(abs),
        path: relParts.join("/"),
        count: entries.length,
        entries,
        ...(directedEntries && { directedEntries }),
      };
    }
    if (action === "readText") {
      const rel = String(req.rel || "").trim();
      const parts = rel ? splitRelParts(rel) : [];
      const abs = safeJoinRoot(req.root || req.path, rel);
      if (agentScope) {
        const denied = denyAgentAbs(abs, req.extraRoots);
        if (denied) return { ok: false, op: "fs", action, error: denied };
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { ok: false, op: "fs", action, code: "ENOENT", error: `文件不存在：${abs}` };
      }
      const text = fs.readFileSync(abs, "utf8");
      if (text.length > MAX_FS_TEXT) {
        return {
          ok: true,
          op: "fs",
          action,
          text: `${text.slice(0, MAX_FS_TEXT)}\n【已截断】`,
          bytes: text.length,
          path: parts.join("/") || path.basename(abs),
          abs,
          truncated: true,
        };
      }
      return { ok: true, op: "fs", action, text, bytes: text.length, path: parts.join("/") || path.basename(abs), abs };
    }
    if (action === "writeText") {
      const rel = String(req.rel || "").trim();
      const parts = splitRelParts(rel);
      const name = parts[parts.length - 1];
      if (!TEXT_FILE_EXT.has(fileExt(name))) {
        return { ok: false, op: "fs", action, error: `只能写入 ${[...TEXT_FILE_EXT].join("、")} 文件。` };
      }
      const body = String(req.text ?? "");
      if (body.length > MAX_FS_TEXT) {
        return { ok: false, op: "fs", action, error: `文件太大（>${MAX_FS_TEXT} 字）。` };
      }
      const abs = safeJoinRoot(req.root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, "utf8");
      return { ok: true, op: "fs", action, path: parts.join("/"), bytes: body.length };
    }
    if (action === "claimInboxJob") {
      const rel = String(req.rel || "");
      if (!/^[^/\\]+\.json$/i.test(rel)) throw Error("Expected a flat JSON inbox filename");
      const pending = safeJoinRoot(req.root, rel);
      const claim = `processing/${rel}`;
      const processing = safeJoinRoot(req.root, claim);
      fs.mkdirSync(path.dirname(processing), { recursive: true, mode: 0o700 });
      try {
        // Reserve the name even if another producer submits it while the job is running.
        if (!fs.lstatSync(pending).isFile()) throw Error("Expected a regular inbox file");
        fs.linkSync(pending, processing);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "EEXIST") return { ok: true, claimed: false };
        throw error;
      }
      fs.unlinkSync(pending);
      return { ok: true, claimed: true, rel: claim };
    }
    if (action === "deleteFile") {
      const rel = String(req.rel || "").trim();
      const parts = splitRelParts(rel);
      const abs = safeJoinRoot(req.root, rel);
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
      return { ok: true, op: "fs", action, path: parts.join("/") };
    }
    if (action === "scanSkills") {
      const abs = resolveAbs(req.path);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { ok: false, op: "fs", action, error: `不是目录：${abs}` };
      }
      const scanned = scanSkillTreeFromPath(abs, {
        maxSkills: Number(req.maxSkills) || MAX_SKILL_COUNT,
        maxDepth: Number(req.maxDepth) || MAX_SKILL_DEPTH,
      });
      return {
        ok: true,
        op: "fs",
        action,
        path: abs,
        name: path.basename(abs) || abs,
        count: scanned.files.length,
        truncated: scanned.truncated,
        files: scanned.files,
      };
    }
    return { ok: false, op: "fs", action, error: `未知 fs action：${action || "(空)"}` };
  } catch (err) {
    return { ok: false, op: "fs", action, code: err.code, error: err.message || String(err) };
  }
}

let defaultHubRegistry = null;

function getDefaultHubRegistry() {
  if (!defaultHubRegistry) {
    defaultHubRegistry = createHubRegistry({
      payloadStore: createPayloadStore(),
      binResolver: createBinResolver(),
    });
  }
  return defaultHubRegistry;
}

/**
 * Guarantees every outbound host->extension frame is strictly < 1 MiB UTF-8.
 * Oversized hub frames are auto-externalized via payloadStore (0600 by-ref);
 * if still >= 1 MiB (or no store), returns a clean PAYLOAD_TOO_LARGE error frame.
 */
export function prepareOutboundHubFrame(frame, payloadStore) {
  try {
    assertWithinNativeFrame(frame, MAX_NATIVE_FRAME_BYTES);
    return frame;
  } catch (err) {
    if (!(err instanceof HubError) || err.code !== HUB_ERROR_CODES.PAYLOAD_TOO_LARGE) {
      throw err;
    }
  }

  if (payloadStore && frame && typeof frame === "object") {
    try {
      if (frame.type === "hub.result" && frame.ok) {
        const payloadRef = payloadStore.put(JSON.stringify(frame.result), { mime: "application/json" });
        const slim = {
          type: "hub.result",
          callId: frame.callId ?? null,
          ok: true,
          externalized: true,
          payloadRef,
        };
        assertWithinNativeFrame(slim, MAX_NATIVE_FRAME_BYTES);
        return slim;
      }
      if (frame.type === "hub.event") {
        const payloadRef = payloadStore.put(JSON.stringify(frame.event), { mime: "application/json" });
        const slim = {
          type: "hub.event",
          profileMarker: frame.profileMarker,
          hubId: frame.hubId,
          seq: frame.seq,
          event: {
            type: typeof frame.event?.type === "string" ? frame.event.type : "externalized",
            externalized: true,
            payloadRef,
          },
        };
        assertWithinNativeFrame(slim, MAX_NATIVE_FRAME_BYTES);
        return slim;
      }
      if (frame.op === "hub" && frame.ok) {
        const payloadRef = payloadStore.put(JSON.stringify(frame.result), { mime: "application/json" });
        const slim = {
          ok: true,
          op: "hub",
          method: frame.method,
          externalized: true,
          payloadRef,
        };
        assertWithinNativeFrame(slim, MAX_NATIVE_FRAME_BYTES);
        return slim;
      }
    } catch {
      /* fall through to PAYLOAD_TOO_LARGE error */
    }
  }

  const bytes = utf8ByteLength(frame);
  const errorObj = serializeHubError(
    new HubError(
      HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
      `Native frame exceeds 1 MiB limit (${bytes} bytes >= ${MAX_NATIVE_FRAME_BYTES} bytes)`,
      {
        retryable: false,
        hint: "Use payloadStore by-ref payloadRef or chunked transfer.",
        details: { bytes, maxBytes: MAX_NATIVE_FRAME_BYTES },
      },
    ),
  );

  if (frame?.type === "hub.result") {
    return {
      type: "hub.result",
      callId: typeof frame.callId === "string" ? frame.callId.slice(0, 128) : frame.callId ?? null,
      ok: false,
      error: errorObj,
    };
  }
  if (frame?.type === "hub.event") {
    return {
      type: "hub.event",
      profileMarker: typeof frame.profileMarker === "string" ? frame.profileMarker.slice(0, 128) : "default",
      hubId: typeof frame.hubId === "string" ? frame.hubId.slice(0, 64) : "unknown",
      seq: frame.seq,
      event: { type: "hub.error", error: errorObj },
    };
  }
  if (frame?.op === "hub") {
    return { ok: false, op: "hub", method: frame.method, error: errorObj };
  }
  return {
    ...(typeof frame?.type === "string" ? { type: frame.type } : {}),
    ...(frame && Object.hasOwn(frame, "callId")
      ? { callId: typeof frame.callId === "string" ? frame.callId.slice(0, 128) : null }
      : {}),
    ok: false,
    ...(typeof frame?.op === "string" ? { op: frame.op } : {}),
    code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
    error: errorObj.message,
  };
}

const CALLER_EXT_RE = /chrome-extension:\/\/([a-p]{32})(?:\/|$)/;

export function parseCallerExtensionId(argv = process.argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (const arg of list) {
    const matched = String(arg).match(CALLER_EXT_RE);
    if (matched) return matched[1];
  }
  return "";
}

function relayPrivateDir(opts = {}) {
  if (opts.privateDir) return opts.privateDir;
  if (opts.home) return path.join(opts.home, ".pagelens-private");
  return process.env.PAGELENS_RELAY_PRIVATE_DIR || path.join(os.homedir(), ".pagelens-private");
}

function readRelayDiscovery(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return {
    port: parsed.port,
    pid: parsed.pid,
    relayId: parsed.relayId,
    machineId: parsed.machineId,
  };
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function relayHealthOk(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v1/health",
        headers: { Host: `127.0.0.1:${port}` },
      },
      (res) => {
        res.resume();
        finish(res.statusCode === 200);
      },
    );
    req.setTimeout(400, () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
  });
}

async function relayPresence(record, opts) {
  if (typeof opts.isAlive === "function") {
    if (await opts.isAlive(record)) return "ready";
    return pidIsAlive(record?.pid) ? "starting" : "down";
  }
  if (!pidIsAlive(record?.pid)) return "down";
  return (await relayHealthOk(record.port)) ? "ready" : "starting";
}

function publicError(err, fallback = "Relay bootstrap 失败。") {
  const raw = typeof err === "string"
    ? err
    : err && typeof err === "object" && typeof err.message === "string"
      ? err.message
      : "";
  const line = raw.split("\n")[0].trim().replace(/plr_[A-Za-z0-9_-]+/g, "[redacted]");
  return line.slice(0, 300) || fallback;
}

async function defaultRequestControl(action, body, ctx) {
  let mod;
  try {
    mod = await import("./relay-daemon.mjs");
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") {
      return { ok: false, error: "无法加载 relay-daemon.mjs。" };
    }
    return { ok: false, error: publicError(err) };
  }
  if (typeof mod.requestRelayControl !== "function") {
    return { ok: false, error: "relay-daemon.mjs 未导出 requestRelayControl。" };
  }
  return mod.requestRelayControl(action, body, ctx);
}

function spawnRelayDaemon(opts) {
  const spawnImpl = opts.spawnImpl || spawn;
  const execPath = opts.execPath || process.execPath;
  const relayDaemonPath = opts.relayDaemonPath
    || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "relay-daemon.mjs");
  const child = spawnImpl(execPath, [relayDaemonPath, "--private-dir", relayPrivateDir(opts)], { detached: true, stdio: "ignore" });
  if (typeof child?.on === "function") child.on("error", () => {});
  if (typeof child?.unref === "function") child.unref();
}

export async function bootstrapRelay(req, opts = {}) {
  // The extension message is not a trust source. Only the native host's caller id is.
  const extensionId = String(opts.callerExtensionId ?? "");
  if (!/^[a-p]{32}$/.test(extensionId)) {
    return { ok: false, op: "relay.bootstrap", error: "缺少可信的扩展 Origin，拒绝签发 browserToken。" };
  }

  const privateDir = relayPrivateDir(opts);
  const discoveryPath = path.join(privateDir, "relay.json");
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const sleep = typeof opts.sleep === "function"
    ? opts.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 8000;
  const deadline = now() + timeoutMs;

  let spawned = false;
  let record = null;
  for (;;) {
    record = readRelayDiscovery(discoveryPath);
    let presence;
    try {
      presence = await relayPresence(record, opts);
    } catch (err) {
      return { ok: false, op: "relay.bootstrap", error: publicError(err) };
    }
    if (presence === "ready") break;
    if (presence === "down" && !spawned) {
      try {
        spawnRelayDaemon(opts);
      } catch (err) {
        return { ok: false, op: "relay.bootstrap", error: publicError(err) };
      }
      spawned = true;
    }
    if (now() >= deadline) {
      return { ok: false, op: "relay.bootstrap", error: "Relay Daemon 未就绪。" };
    }
    await sleep(50);
  }

  const body = { extensionId };
  if (req?.deviceId !== undefined) body.deviceId = req.deviceId;
  const requestControl = typeof opts.requestControl === "function" ? opts.requestControl : defaultRequestControl;
  let result;
  try {
    result = await requestControl("bootstrap", body, { privateDir });
  } catch (err) {
    return { ok: false, op: "relay.bootstrap", error: publicError(err) };
  }
  if (!result || result.ok !== true) {
    return {
      ok: false,
      op: "relay.bootstrap",
      ...(result?.code ? { code: result.code } : {}),
      ...(result?.code === "device_revoked" ? { status: 410 } : {}),
      ...(result?.overflow === true ? { overflow: true } : {}),
      error: publicError(result?.error || result?.code),
    };
  }
  const out = {
    ok: true,
    op: "relay.bootstrap",
    port: result.port ?? record?.port,
    relayId: result.relayId ?? record?.relayId,
    machineId: result.machineId ?? record?.machineId,
    browserToken: result.browserToken,
  };
  if (result.deviceId !== undefined) out.deviceId = result.deviceId;
  if (result.authSeq !== undefined) out.authSeq = result.authSeq;
  return out;
}

const RELAY_DEVICE_ID_RE = /^pl-[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/u;
const RELAY_HEX_SHA256_RE = /^[a-f0-9]{64}$/iu;
const RELAY_BROWSER_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/u;
const PENDING_UNREGISTERS_FILE = "relay-pending-unregisters.json";
const PENDING_UNREGISTERS_LOCK = "relay-pending-unregisters.lock";
const MAX_PENDING_UNREGISTERS = 1_000;
const MAX_PENDING_PROOFS_PER_DEVICE = 8;
const MAX_PENDING_UNREGISTERS_BYTES = 1024 * 1024;

function isDaemonUnavailableError(err) {
  const code = err?.code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "relay_unavailable";
}

function resolveUnregisterProof(req, deviceId) {
  const rawProof = typeof req?.proof === "string" ? req.proof.trim() : "";
  const rawToken = typeof req?.browserToken === "string" ? req.browserToken.trim() : "";
  if (rawProof && RELAY_HEX_SHA256_RE.test(rawProof)) {
    return { proof: rawProof.toLowerCase(), rawToken };
  }
  if (rawToken && deviceId) {
    const proof = crypto.createHmac("sha256", rawToken).update(`unregister:${deviceId}`).digest("hex");
    return { proof, rawToken };
  }
  return { proof: "", rawToken: "" };
}

async function withPendingUnregisterLock(privateDir, fn) {
  const { acquireLock } = await import("./relay-daemon.mjs");
  const lockFile = path.join(privateDir, PENDING_UNREGISTERS_LOCK);
  const deadline = Date.now() + 2_000;
  let release;
  while (!release) {
    try {
      release = acquireLock(lockFile);
    } catch (err) {
      if (err?.code !== "relay_already_running" && err?.code !== "invalid_relay_lock") throw err;
      if (Date.now() >= deadline) throw new Error("pending_unregister_lock_timeout");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  try {
    return fn();
  } finally {
    try {
      release();
    } catch {
      /* ignore */
    }
  }
}

async function enqueuePendingUnregister(privateDir, entry) {
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(privateDir);
  if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700 ||
      (process.getuid && dirStat.uid !== process.getuid())) {
    throw new Error("unsafe_private_storage");
  }
  return withPendingUnregisterLock(privateDir, () => {
    const queueFile = path.join(privateDir, PENDING_UNREGISTERS_FILE);
    let items = [];
    try {
      const fd = fs.openSync(queueFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || (st.mode & 0o777) !== 0o600 ||
            (process.getuid && st.uid !== process.getuid()) || st.size > MAX_PENDING_UNREGISTERS_BYTES) {
          throw new Error("unsafe_private_storage");
        }
        const parsed = JSON.parse(fs.readFileSync(fd, "utf8"));
        if (Array.isArray(parsed)) items = parsed;
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if (err?.code === "ENOENT" || err instanceof SyntaxError) {
        items = [];
      } else {
        throw err;
      }
    }
    // Never let a sibling profile overwrite a valid queued entry for the same deviceId with a forged proof:
    // only deduplicate identical (extensionId, deviceId, proof) tuples and cap distinct proofs per device.
    const sameDevice = (item) => Boolean(item && typeof item === "object"
      && item.deviceId === entry.deviceId && item.extensionId === entry.extensionId);
    const exactMatch = (item) => sameDevice(item) && item.proof === entry.proof;
    items = items.filter((item) => !exactMatch(item));
    const existingForDevice = items.filter(sameDevice).length;
    if (existingForDevice >= MAX_PENDING_PROOFS_PER_DEVICE) return false;
    items.push(entry);
    if (items.length > MAX_PENDING_UNREGISTERS) {
      items.splice(0, items.length - MAX_PENDING_UNREGISTERS);
    }
    const tmpFile = `${queueFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(items, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmpFile, queueFile);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
    return true;
  });
}

export async function unregisterRelay(req, opts = {}) {
  const extensionId = String(opts.callerExtensionId ?? "");
  if (!/^[a-p]{32}$/.test(extensionId)) {
    return { ok: false, op: "relay.unregister", error: "缺少可信的扩展 Origin，拒绝注销 Relay 设备。" };
  }

  const deviceId = typeof req?.deviceId === "string" ? req.deviceId.trim() : "";
  if (!RELAY_DEVICE_ID_RE.test(deviceId)) {
    return {
      ok: false,
      op: "relay.unregister",
      code: "invalid_device_id",
      unregistered: false,
      pendingQueued: false,
      vaultCleared: false,
      remainingSiblings: 0,
      error: "无效的 deviceId，拒绝注销 Relay 设备。",
    };
  }

  const privateDir = relayPrivateDir(opts);
  const discoveryPath = path.join(privateDir, "relay.json");
  const record = readRelayDiscovery(discoveryPath);
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  let presence = "down";
  try {
    presence = await relayPresence(record, opts);
  } catch {
    presence = "down";
  }

  const { proof, rawToken } = resolveUnregisterProof(req, deviceId);
  if (!proof) {
    return {
      ok: false,
      op: "relay.unregister",
      daemonRunning: presence === "ready",
      unregistered: false,
      pendingQueued: false,
      vaultCleared: false,
      remainingSiblings: 0,
      code: "device_auth_required",
      error: "缺少有效的设备持有证明，拒绝注销 Relay 设备。",
    };
  }

  const clearVaultIfLast = req?.clearVaultIfLast !== false;
  const queueOffline = async () => {
    try {
      const queued = await enqueuePendingUnregister(privateDir, {
        deviceId,
        extensionId,
        proof,
        clearVaultIfLast,
        queuedAt: now(),
      });
      return {
        ok: queued,
        op: "relay.unregister",
        daemonRunning: false,
        unregistered: false,
        pendingQueued: queued,
        vaultCleared: false,
        remainingSiblings: 0,
        ...(!queued ? { code: "pending_queue_full" } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        op: "relay.unregister",
        daemonRunning: false,
        unregistered: false,
        pendingQueued: false,
        vaultCleared: false,
        remainingSiblings: 0,
        error: publicError(err, "写入待注销队列失败。"),
      };
    }
  };

  // Never spawn a new daemon solely to unregister a device; persist into pending queue for next startup.
  if (presence !== "ready") {
    return await queueOffline();
  }

  const body = { extensionId, deviceId, clearVaultIfLast, proof };
  if (rawToken) body.browserToken = rawToken;
  const requestControl = typeof opts.requestControl === "function" ? opts.requestControl : defaultRequestControl;
  let result;
  try {
    result = await requestControl("unregister-device", body, { privateDir });
  } catch (err) {
    if (isDaemonUnavailableError(err)) {
      return await queueOffline();
    }
    return {
      ok: false,
      op: "relay.unregister",
      daemonRunning: true,
      unregistered: false,
      pendingQueued: false,
      error: publicError(err, "Relay 注销设备失败。"),
    };
  }
  if (!result || result.ok !== true) {
    if (result?.code === "relay_unavailable") {
      return await queueOffline();
    }
    return {
      ok: false,
      op: "relay.unregister",
      daemonRunning: true,
      unregistered: false,
      pendingQueued: false,
      ...(result?.code ? { code: result.code } : {}),
      error: publicError(result?.error || result?.code, "Relay 注销设备失败。"),
    };
  }
  return {
    ...result,
    ok: true,
    op: "relay.unregister",
    daemonRunning: true,
    pendingQueued: false,
  };
}

export async function revokeLocalRelay(req, opts = {}) {
  const extensionId = String(opts.callerExtensionId ?? "");
  if (!/^[a-p]{32}$/.test(extensionId)) {
    return { ok: false, op: "relay.revokeLocal", error: "缺少可信的扩展 Origin，拒绝清理本地 Relay 凭据。" };
  }

  const deviceId = typeof req?.deviceId === "string" ? req.deviceId.trim() : "";
  let proof = typeof req?.proof === "string" ? req.proof.trim() : "";
  const browserToken = typeof req?.browserToken === "string" ? req.browserToken.trim() : "";
  if (!proof && browserToken && deviceId) {
    proof = crypto.createHmac("sha256", browserToken).update(`revoke_local:${deviceId}`).digest("hex");
  }
  if (!RELAY_DEVICE_ID_RE.test(deviceId) ||
      (!RELAY_HEX_SHA256_RE.test(proof) && !RELAY_BROWSER_TOKEN_RE.test(proof))) {
    return {
      ok: false,
      op: "relay.revokeLocal",
      status: 403,
      code: "device_auth_required",
      revoked: false,
      vaultCleared: false,
      error: "缺少有效的设备持有证明，拒绝清理本地 Relay 凭据。",
    };
  }

  const privateDir = relayPrivateDir(opts);
  const discoveryPath = path.join(privateDir, "relay.json");
  const record = readRelayDiscovery(discoveryPath);
  let presence = "down";
  try {
    presence = await relayPresence(record, opts);
  } catch {
    presence = "down";
  }
  // Never spawn a new daemon solely to revoke local credentials.
  if (presence !== "ready") {
    return {
      ok: true,
      op: "relay.revokeLocal",
      daemonRunning: false,
      revoked: false,
      vaultCleared: false,
    };
  }

  const body = { extensionId, deviceId, proof };
  if (req?.scope !== undefined) body.scope = req.scope;
  if (req?.baseUrl !== undefined) body.baseUrl = req.baseUrl;
  if (req?.reason !== undefined) body.reason = req.reason;
  const requestControl = typeof opts.requestControl === "function" ? opts.requestControl : defaultRequestControl;
  let result;
  try {
    result = await requestControl("revoke-local", body, { privateDir });
  } catch (err) {
    if (isDaemonUnavailableError(err)) {
      return {
        ok: true,
        op: "relay.revokeLocal",
        daemonRunning: false,
        revoked: false,
        vaultCleared: false,
      };
    }
    return { ok: false, op: "relay.revokeLocal", daemonRunning: true, error: publicError(err, "Relay 本地凭据清理失败。") };
  }
  if (!result || result.ok !== true) {
    if (result?.code === "relay_unavailable") {
      return {
        ok: true,
        op: "relay.revokeLocal",
        daemonRunning: false,
        revoked: false,
        vaultCleared: false,
      };
    }
    return {
      ok: false,
      op: "relay.revokeLocal",
      daemonRunning: true,
      ...(result?.code ? { code: result.code } : {}),
      ...(result?.code === "device_auth_required" || result?.code === "leader_required" ? { status: 403 } : {}),
      error: publicError(result?.error || result?.code, "Relay 本地凭据清理失败。"),
    };
  }
  return {
    ...result,
    ok: true,
    op: "relay.revokeLocal",
    daemonRunning: true,
  };
}

function frameBytes(frame) {
  return Buffer.byteLength(JSON.stringify(frame), "utf8");
}

function writeChunkedRpcResult(write, callId, result) {
  let json;
  try {
    json = JSON.stringify(result);
  } catch {
    return false;
  }
  if (typeof json !== "string") return false;
  const parts = [];
  let offset = 0;
  while (offset < json.length) {
    let size = Math.min(json.length - offset, 512 * 1024);
    let frame = null;
    while (size > 0) {
      const candidate = { type: "rpc.chunk", callId, index: parts.length, data: json.slice(offset, offset + size) };
      if (frameBytes(candidate) < MAX_NATIVE_FRAME_BYTES) {
        frame = candidate;
        break;
      }
      size = Math.floor(size * 0.75);
    }
    if (!frame) return false;
    parts.push(frame);
    offset += frame.data.length;
  }
  const done = { type: "rpc.result", callId, ok: true, chunked: true, count: parts.length };
  if (!parts.length || frameBytes(done) >= MAX_NATIVE_FRAME_BYTES) return false;
  for (const part of parts) write(part);
  write(done);
  return true;
}

// A bare result under 1 MiB used to fit in one native frame. Wrapping it in
// rpc.result can cross that limit; deliver the same result in chunks instead
// of turning a successful read into PAYLOAD_TOO_LARGE.
export function emitRpcResult(write, callId, result) {
  const frame = { type: "rpc.result", callId, ok: true, result };
  let encoded;
  try {
    encoded = JSON.stringify(frame);
  } catch {
    write(prepareOutboundHubFrame({ type: "rpc.result", callId, ok: false, error: "RPC result is not JSON serializable" }, null));
    return;
  }
  if (typeof encoded === "string" && Buffer.byteLength(encoded, "utf8") < MAX_NATIVE_FRAME_BYTES) {
    write(frame);
    return;
  }
  if (!writeChunkedRpcResult(write, callId, result)) write(prepareOutboundHubFrame(frame, null));
}

// PID plus Date.now() collides when two clipboard writes start in the same
// millisecond and the second write replaces the script the first one runs.
export function writeClipboardScript(script) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tmp = path.join(os.tmpdir(), `pagelens-clip-${process.pid}-${crypto.randomUUID()}.js`);
    let fd;
    try {
      fd = fs.openSync(tmp, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      continue;
    }
    try {
      try {
        fs.writeFileSync(fd, script);
      } finally {
        fs.closeSync(fd);
      }
      return tmp;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }
  throw new Error("clipboard script path collided");
}

async function pickTrackedProductDirectory() {
  activePickerRequests += 1;
  try {
    return await pickProductDirectory();
  } finally {
    activePickerRequests -= 1;
  }
}

export async function handleRequest(req, opts = {}) {
  const { pickDirectory = pickTrackedProductDirectory, hubRegistry } = opts;
  const op = String(req?.op || "").trim();
  if (op === "hub") {
    const registry = hubRegistry || getDefaultHubRegistry();
    const method = String(req.method || req.action || "").trim();
    const profileMarker = req.profileMarker || "default";
    try {
      if (!method) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "hub method is required");
      }
      const result =
        method === "reconcile" || method === "hub.reconcile"
          ? await registry.reconcile({ profileMarker, cursors: req.cursors || req.args?.cursors || {} })
          : await registry.call(method, req.args || {}, { profileMarker });
      return prepareOutboundHubFrame({ ok: true, op: "hub", method, result }, registry.payloadStore);
    } catch (err) {
      return { ok: false, op: "hub", method, error: serializeHubError(err) };
    }
  }
  if (op === "ping") {
    return {
      ok: true,
      op: "ping",
      name: HOST_NAME,
      version: HOST_VERSION,
      shell: process.env.SHELL || "",
      platform: process.platform,
      capabilities: { rpcMultiplex: true },
      repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    };
  }
  if (op === "exec") {
    const out = await execCommand({
      command: req.command,
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
    });
    return { op: "exec", ...out };
  }
  if (op === "fs") {
    return handleFs(req);
  }
  if (op === "temuAccountStore") return accountStore(req);
  if (op === "marketOutputDirectory") {
    if (req.scope || !["default", "choose"].includes(req.mode)) return { ok: false, error: "选品目录请求无效。" };
    const dir = req.mode === "choose" ? await pickDirectory() : path.join(os.homedir(), "PageLens", "Temu");
    if (dir === null) return { ok: true, cancelled: true };
    if (typeof dir !== "string" || !path.isAbsolute(dir) || /[\0\r\n]/u.test(dir))
      return { ok: false, error: "目录路径无效。" };
    if (req.mode === "default") fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return fs.statSync(dir).isDirectory() ? { ok: true, path: dir } : { ok: false, error: "请指定文件夹。" };
  }
  if (op === "chooseProductDirectory") {
    if (req.scope === "agent") return { ok: false, error: "请在 PageLens 中手动选择商品目录。" };
    try {
      const selected = await pickDirectory();
      if (selected === null) return { ok: true, cancelled: true };
      if (typeof selected !== "string" || !path.isAbsolute(selected) || /[\0\r\n]/u.test(selected)) {
        return { ok: false, error: "系统返回了无效的商品目录。" };
      }
      return productDirectoryResponse({ ...loadProductDirectory(selected), directoryName: path.basename(selected) });
    } catch (error) {
      return { ok: false, error: error?.code === "ENOENT" ? "所选目录已不存在，请重新选择。" : error.message };
    }
  }
  if (op === "clipboard_write") {
    const textIn = String(req.text ?? "");
    const htmlIn = String(req.html ?? "");
    if (!textIn && !htmlIn) return { ok: false, op: "clipboard_write", error: "需要 text 或 html。" };
    const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");
    const plainB64 = b64(textIn || htmlIn.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    const htmlB64 = b64(htmlIn || "");
    const script =
      "ObjC.import('AppKit');\n" +
      "function fromB64(b64) {\n" +
      "  if (!b64) return '';\n" +
      "  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(b64, 0);\n" +
      "  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));\n" +
      "}\n" +
      `const plain = fromB64(${JSON.stringify(plainB64)});\n` +
      `const html = fromB64(${JSON.stringify(htmlB64)});\n` +
      "const pb = $.NSPasteboard.generalPasteboard;\n" +
      "pb.clearContents;\n" +
      "const types = html ? $([$.NSPasteboardTypeString, $.NSPasteboardTypeHTML]) : $([$.NSPasteboardTypeString]);\n" +
      "pb.declareTypesOwner(types, null);\n" +
      "pb.setStringForType($(plain), $.NSPasteboardTypeString);\n" +
      "if (html) pb.setStringForType($(html), $.NSPasteboardTypeHTML);\n" +
      "'ok';\n";
    let tmp;
    try {
      tmp = writeClipboardScript(script);
      const out = await execCommand({
        command: `osascript -l JavaScript ${JSON.stringify(tmp)}`,
        timeoutMs: 12000,
      });
      if (out.code !== 0) {
        return { ok: false, op: "clipboard_write", error: out.stderr || out.stdout || `exit ${out.code}` };
      }
      return { ok: true, op: "clipboard_write", text: textIn.length, html: htmlIn.length };
    } catch (err) {
      return { ok: false, op: "clipboard_write", error: err?.message || String(err) };
    } finally {
      try {
        if (tmp) fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
  if (op === "relay.bootstrap") return bootstrapRelay(req, opts);
  if (op === "relay.unregister") return unregisterRelay(req, opts);
  if (op === "relay.revokeLocal") return revokeLocalRelay(req, opts);

  return { ok: false, error: `未知 op：${op || "(空)"}` };
}

export const MCP_TOOLS = [
  {
    name: "exec_command",
    description: "Execute a shell command on the host system (with timeout and output clipping)",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to execute" },
        cwd: { type: "string", description: "Working directory (absolute path). Defaults to home dir." },
        timeoutMs: { type: "number", description: "Timeout in milliseconds (default 60000, max 300000)" },
      },
      required: ["command"],
    },
  },
  {
    name: "read_file",
    description: "Read text contents of a file from the host filesystem",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path or root directory path" },
        rel: { type: "string", description: "Optional relative path under root" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write text contents to a file on the host filesystem",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Root directory path" },
        rel: { type: "string", description: "Relative file path under root" },
        text: { type: "string", description: "Text content to write" },
      },
      required: ["root", "rel", "text"],
    },
  },
  {
    name: "list_directory",
    description: "List files and directories within a directory on the host filesystem",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to directory" },
        rel: { type: "string", description: "Optional relative path under path" },
      },
      required: ["path"],
    },
  },
  {
    name: "scan_skills",
    description: "Scan and parse Antigravity/Agent skill definitions (.md files) in a directory tree",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path to scan" },
        maxSkills: { type: "number", description: "Maximum skills to return (default 200)" },
        maxDepth: { type: "number", description: "Maximum directory recursion depth (default 4)" },
      },
      required: ["path"],
    },
  },
];

function mcpText(text, isError) {
  return { content: [{ type: "text", text }], isError };
}

/** 本机 shell/fs MCP 工具；未知工具返回 null。 */
export async function callLocalMcpTool(name, args = {}) {
  if (name === "exec_command") {
    const res = await execCommand({
      command: args.command,
      cwd: args.cwd,
      timeoutMs: args.timeoutMs,
    });
    const text = res.ok
      ? [res.stdout, res.stderr].filter(Boolean).join("\n") || `(Command exited with code ${res.code})`
      : `Error: ${res.error}`;
    return mcpText(text, !res.ok || (res.code != null && res.code !== 0));
  }
  if (name === "read_file") {
    const res = handleFs({
      action: "readText",
      path: args.path,
      root: args.root || args.path,
      rel: args.rel || "",
    });
    return mcpText(res.ok ? res.text : `Error: ${res.error}`, !res.ok);
  }
  if (name === "write_file") {
    const res = handleFs({
      action: "writeText",
      root: args.root,
      rel: args.rel,
      text: args.text,
    });
    return mcpText(res.ok ? `Successfully wrote ${res.bytes} characters to ${res.path}` : `Error: ${res.error}`, !res.ok);
  }
  if (name === "list_directory") {
    const res = handleFs({
      action: "readdir",
      path: args.path,
      root: args.path,
      rel: args.rel || "",
    });
    return mcpText(res.ok ? JSON.stringify(res.entries, null, 2) : `Error: ${res.error}`, !res.ok);
  }
  if (name === "scan_skills") {
    const res = handleFs({
      action: "scanSkills",
      path: args.path,
      maxSkills: args.maxSkills,
      maxDepth: args.maxDepth,
    });
    return mcpText(res.ok ? JSON.stringify(res.files, null, 2) : `Error: ${res.error}`, !res.ok);
  }
  return null;
}

function mcpInitialize(id, name, capabilities = {}) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2024-11-05",
      capabilities: {
        tools: {},
        ...capabilities,
      },
      serverInfo: {
        name,
        version: HOST_VERSION,
      },
    },
  };
}

/** 无 token 的旧 MCP 模式：只有本机 shell/fs 工具，不连扩展。 */
export async function handleMcpRequest(req) {
  if (!req || typeof req !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  const { id, method, params } = req;

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "initialize") {
    return mcpInitialize(id, "pagelens-host");
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === "tools/call") {
    const name = String(params?.name || "");
    const result = await callLocalMcpTool(name, params?.arguments || {});
    if (result) return { jsonrpc: "2.0", id, result };
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Tool not found: ${name}` },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/** 本机工具在网关模式下要求 token 持有的 scope。 */
export const LOCAL_TOOL_SCOPES = Object.freeze({
  exec_command: "host:shell",
  read_file: "host:fs",
  write_file: "host:fs",
  list_directory: "host:fs",
  scan_skills: "host:fs",
});

/** 网关里不需要暴露给 MCP 的元工具（tools/list 已覆盖）。 */
const HIDDEN_BRIDGE_TOOLS = new Set(["list_tools"]);

export function bridgeToolToMcp(tool) {
  const notes = [tool.scope ? `scope: ${tool.scope}` : "", tool.focus && tool.focus !== "none" ? `focus: ${tool.focus}` : ""]
    .filter(Boolean)
    .join("; ");
  return {
    name: tool.name,
    description: notes ? `${tool.description}（${notes}）` : tool.description,
    inputSchema: tool.parameters || { type: "object", properties: {} },
  };
}

/** bridge 响应 → MCP tools/call result；截图等图片 artifact 变成 image 内容。 */
export function bridgeResponseToMcp(res) {
  const content = [];
  if (res?.ok) {
    content.push({ type: "text", text: JSON.stringify(res.result ?? null, null, 2) });
  } else {
    const e = res?.error || { code: "TOOL_FAILED", message: "未知错误" };
    const lines = [`${e.code}: ${e.message}`];
    if (e.hint) lines.push(`提示：${e.hint}`);
    if (e.retryable) lines.push("（可重试）");
    if (e.details !== undefined) lines.push(`details: ${JSON.stringify(e.details).slice(0, 4000)}`);
    content.push({ type: "text", text: lines.join("\n") });
  }
  for (const a of res?.artifacts || []) {
    if (a.encoding === "base64" && /^image\//.test(a.mime || "")) {
      content.push({ type: "image", data: a.data, mimeType: a.mime });
    } else if (a.encoding === "base64") {
      content.push({ type: "resource", resource: { uri: `pagelens://artifact/${a.name}`, mimeType: a.mime, blob: a.data } });
    } else {
      content.push({ type: "resource", resource: { uri: `pagelens://artifact/${a.name}`, mimeType: a.mime, text: a.data } });
    }
  }
  return { content, isError: !res?.ok };
}

export const MCP_LOG_LEVELS = Object.freeze(["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"]);
export const PAGELENS_EVENT_CAPABILITY = "pagelens/events";

/** 扩展推送的事件 → MCP 通知：logging 风格的 notifications/message（level info），声明了实验能力的客户端另收 notifications/pagelens/event。 */
export function eventNotifications(event, { logLevel = "info", custom = false } = {}) {
  const out = [];
  if (MCP_LOG_LEVELS.indexOf(logLevel) <= MCP_LOG_LEVELS.indexOf("info")) {
    out.push({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", logger: "pagelens", data: event } });
  }
  if (custom) out.push({ jsonrpc: "2.0", method: "notifications/pagelens/event", params: { event } });
  return out;
}

/**
 * 带 token 的 MCP 模式：tools/list 来自扩展的会话工具（按 token scope 过滤），
 * 本机 shell/fs 工具只在 token 有 host:shell / host:fs 时出现。
 * notify：把服务端主动通知（事件）写给 MCP 客户端。
 */
export function createGatewayMcpHandler({
  token,
  socketPath = defaultSocketPath(),
  agentName = "",
  connect = connectGateway,
  connectTimeoutMs = 5000,
  notify = () => {},
  targetDeviceId,
  profileMarker,
} = {}) {
  let client = null;
  let connecting = null;
  let clientName = "";
  let logLevel = "info";
  let customEvents = false;
  let closed = false;

  function onEvent(event) {
    if (closed) return;
    for (const msg of eventNotifications(event, { logLevel, custom: customEvents })) notify(msg);
  }

  async function ensure() {
    if (closed) throw new Error("MCP gateway is closed");
    if (client && !client.closed) return client;
    connecting ||= connect({
      socketPath,
      token,
      agentName: agentName || clientName || "mcp",
      timeoutMs: connectTimeoutMs,
      onEvent,
      targetDeviceId,
      profileMarker,
    })
      .then((c) => {
        if (closed) {
          c.close();
          throw new Error("MCP gateway is closed");
        }
        client = c;
        return c;
      })
      .finally(() => {
        connecting = null;
      });
    return connecting;
  }

  const scopes = () => client?.agent?.scopes || [];
  const localAllowed = (name) => Boolean(LOCAL_TOOL_SCOPES[name]) && scopes().includes(LOCAL_TOOL_SCOPES[name]);

  function connectError(id, err) {
    const hint = err?.hint ? `\n提示：${err.hint}` : "";
    return { jsonrpc: "2.0", id, error: { code: -32000, message: `${err?.code && err.code !== "GATEWAY_UNAVAILABLE" ? `${err.code}: ` : ""}${err?.message || err}${hint}` } };
  }

  async function handle(req) {
    if (!req || typeof req !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
    }
    const { id, method, params } = req;
    if (method === "notifications/initialized" || (typeof method === "string" && method.startsWith("notifications/"))) return null;
    if (method === "initialize") {
      clientName = String(params?.clientInfo?.name || "").slice(0, 60);
      customEvents = Boolean(params?.capabilities?.experimental?.[PAGELENS_EVENT_CAPABILITY]);
      return mcpInitialize(id, "pagelens", { logging: {}, experimental: { [PAGELENS_EVENT_CAPABILITY]: {} } });
    }
    if (method === "logging/setLevel") {
      const level = String(params?.level || "");
      if (!MCP_LOG_LEVELS.includes(level)) return { jsonrpc: "2.0", id, error: { code: -32602, message: `未知日志级别：${level}` } };
      logLevel = level;
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") {
      let c;
      try {
        c = await ensure();
      } catch (err) {
        return connectError(id, err);
      }
      const tools = c.tools.filter((t) => !HIDDEN_BRIDGE_TOOLS.has(t.name)).map(bridgeToolToMcp);
      for (const t of MCP_TOOLS) if (localAllowed(t.name)) tools.push(t);
      return { jsonrpc: "2.0", id, result: { tools } };
    }
    if (method === "tools/call") {
      const name = String(params?.name || "");
      const args = params?.arguments || {};
      let c;
      try {
        c = await ensure();
      } catch (err) {
        return { jsonrpc: "2.0", id, result: mcpText(err?.message || String(err), true) };
      }
      if (closed) return { jsonrpc: "2.0", id, result: mcpText("MCP gateway is closed", true) };
      if (LOCAL_TOOL_SCOPES[name]) {
        if (!localAllowed(name)) {
          return { jsonrpc: "2.0", id, result: mcpText(`SCOPE_DENIED: token 没有 ${LOCAL_TOOL_SCOPES[name]} 权限，不能调用 ${name}。`, true) };
        }
        return { jsonrpc: "2.0", id, result: await callLocalMcpTool(name, args) };
      }
      let res;
      try {
        res = await c.call({ id: `mcp-${crypto.randomUUID()}`, tool: name, args });
      } catch (err) {
        return { jsonrpc: "2.0", id, result: mcpText(err?.message || String(err), true) };
      }
      return { jsonrpc: "2.0", id, result: bridgeResponseToMcp(res) };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return {
    handle,
    close() {
      closed = true;
      client?.close();
    },
  };
}

export function resolveMcpToken({ argv = process.argv, env = process.env, home = os.homedir() } = {}) {
  const i = argv.indexOf("--token-file");
  if (i >= 0) {
    const raw = String(argv[i + 1] || "").trim();
    if (!raw) throw new Error("--token-file 需要路径。");
    const file = expandUserPath(raw, home);
    return { token: fs.readFileSync(file, "utf8").trim(), source: file };
  }
  const token = String(env.PAGELENS_TOKEN || "").trim();
  return token ? { token, source: "PAGELENS_TOKEN" } : { token: "", source: "" };
}

export function attachMcpStdio(
  stdin = process.stdin,
  stdout = process.stdout,
  handler = handleMcpRequest,
  { close = () => {}, exit = (code) => process.exit(code) } = {},
) {
  let lineBuf = "";
  let finishing = false;
  function finish(code) {
    if (finishing) return;
    finishing = true;
    execEpoch += 1;
    const gateway = Promise.resolve().then(close);
    const children = waitForExecSetup().then(() => reapExecProcesses({ graceMs: SHUTDOWN_GRACE_MS }));
    Promise.allSettled([gateway, children]).then(() => exit(code));
  }
  stdin.setEncoding("utf8");
  stdin.on("data", async (chunk) => {
    if (finishing) return;
    lineBuf += chunk;
    const lines = lineBuf.split("\n");
    lineBuf = lines.pop();
    for (const line of lines) {
      if (finishing) return;
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const reply = await handler(parsed);
        if (reply && !finishing) {
          stdout.write(JSON.stringify(reply) + "\n");
        }
      } catch (err) {
        if (finishing) return;
        stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: `JSON parse error: ${err.message || String(err)}` },
          }) + "\n",
        );
      }
    }
  });
  stdin.on("end", () => finish(0));
  stdin.on("error", () => finish(1));
  if (stdout === process.stdout) stdout.on("error", (err) => finish(brokenPipe(err) ? 0 : 1));
}

function brokenPipe(err) {
  return err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED";
}

const stdoutFlushes = new Set();

function writeReply(obj) {
  // Chrome can close the stdout read end while an earlier command is still
  // writing its reply. An unhandled EPIPE kills the host before siblings are reaped.
  // process.exit drops bytes still queued behind a full pipe, so the callback
  // is part of shutdown instead of a no-op.
  const frame = encodeMessage(obj);
  let settle = () => {};
  const flushed = new Promise((resolve) => { settle = resolve; });
  stdoutFlushes.add(flushed);
  const done = () => {
    stdoutFlushes.delete(flushed);
    settle();
  };
  try {
    process.stdout.write(frame, () => done());
  } catch (err) {
    done();
    if (!brokenPipe(err)) throw err;
  }
}

/**
 * Chrome 端口上的消息分发。一次性 op（ping/exec/fs/clipboard_write/hub/relay.bootstrap）照旧一问一答；
 * connectNative 长连接可独立发 hub.attach（出站 External Agent Hub，不绑定 bridge.sock）
 * 或 broker.start（入站 MCP 网关，绑定 bridge.sock），两者互不影响。
 */
export function createHostMessageHandler({
  write,
  socketPath = defaultSocketPath(),
  makeBroker = createBroker,
  log = () => {},
  hubRegistry,
  makeHubRegistry = createHubRegistry,
  payloadStore,
  binResolver,
  tasksDir,
  callerExtensionId,
}) {
  const trustedCallerExtensionId = callerExtensionId ?? parseCallerExtensionId();
  let broker = null;
  let starting = null;
  let registryInstance = hubRegistry || null;
  const ownsRegistry = !hubRegistry;
  const attachedProfiles = new Map();
  let activeProfileMarker = "default";

  function getHubRegistry() {
    if (!registryInstance) {
      const store = payloadStore || createPayloadStore();
      const resolver = binResolver || createBinResolver();
      registryInstance = makeHubRegistry({ payloadStore: store, binResolver: resolver, tasksDir });
    }
    return registryInstance;
  }

  function safeWrite(obj) {
    if (obj?.type === "bridge.call") {
      const bytes = utf8ByteLength(obj);
      if (bytes >= MAX_NATIVE_FRAME_BYTES) {
        broker?.handleExtensionMessage({
          type: "bridge.result",
          sessionId: obj.sessionId,
          callId: obj.callId,
          response: {
            v: 1,
            id: obj.request?.id ?? null,
            ok: false,
            error: {
              code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
              message: `bridge.call exceeds 1 MiB native frame limit (${bytes} bytes >= ${MAX_NATIVE_FRAME_BYTES} bytes)`,
              retryable: false,
              hint: "Pass large data by payloadStore reference instead of inline.",
              details: { bytes, maxBytes: MAX_NATIVE_FRAME_BYTES },
            },
            meta: {},
          },
        });
        return;
      }
      write(obj);
      return;
    }
    const store = registryInstance?.payloadStore || payloadStore || null;
    write(prepareOutboundHubFrame(obj, store));
  }

  const draft = draftPort(safeWrite);
  let closed = false;
  let closing;
  let reaping;
  let pendingRead;
  let inspecting = false;

  async function startBroker() {
    if (broker) return broker;
    starting ||= (async () => {
      const b = makeBroker({ socketPath, post: safeWrite, log });
      await b.start();
      broker = b;
      return b;
    })().finally(() => {
      starting = null;
    });
    return starting;
  }

  function reapChildren() {
    if (reaping) return reaping;
    execEpoch += 1;
    const exec = waitForExecSetup().then(() => reapExecProcesses({ graceMs: SHUTDOWN_GRACE_MS }));
    const picker = reapPickerProcesses({ graceMs: SHUTDOWN_GRACE_MS });
    reaping = Promise.allSettled([exec, picker]).then((results) => {
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    return reaping;
  }

  return {
    async onMessage(msg) {
      if (closed || reaping) return;
      if (msg?.type === "rpc.call") {
        if (typeof msg.callId !== "string" || !msg.callId || !msg.payload || typeof msg.payload !== "object") {
          safeWrite({ type: "rpc.result", callId: msg.callId ?? null, ok: false, error: "Invalid rpc.call frame" });
          return;
        }
        try {
          const opts = { callerExtensionId: trustedCallerExtensionId };
          if (msg.payload.op === "hub") opts.hubRegistry = getHubRegistry();
          const result = await handleRequest(msg.payload, opts);
          emitRpcResult(write, msg.callId, result);
        } catch (err) {
          safeWrite({
            type: "rpc.result",
            callId: msg.callId,
            ok: false,
            error: err?.message || String(err),
            ...(err?.code ? { code: err.code } : {}),
          });
        }
        return;
      }
      if (msg?.type === "mx.create" || msg?.type === "mx.repair" || msg?.type === "mx.seller") {
        try { safeWrite({ type: "mx.done", ok: true, result: await draft.start(msg) }); }
        catch (e) { safeWrite({ type: "mx.done", ok: false, error: e.message }); }
        return;
      }
      if (msg?.type === "mx.tool_result") { draft.reply(msg); return; }
      if (msg?.type === "ptc.inspect_mx") {
        if (inspecting) return;
        inspecting = true;
        try {
          const { inspectWithPtc } = await import("./mx-ptc-inspect.mjs");
          if (closed) return;
          const result = await inspectWithPtc(msg, () => new Promise((resolve, reject) => {
            if (closed) {
              reject(Error("Native port closed"));
              return;
            }
            pendingRead = { resolve, reject };
            safeWrite({ type: "ptc.read_saved" });
          }));
          safeWrite({ type: "ptc.done", ok: true, result });
        } catch (error) {
          safeWrite({ type: "ptc.done", ok: false, error: error.message });
        } finally { pendingRead = null; inspecting = false; }
        return;
      }
      if (msg?.type === "ptc.read_result") {
        const pending = pendingRead;
        pendingRead = null;
        if (msg.ok) pending?.resolve(msg.result);
        else pending?.reject(Error(msg.error || "Browser read failed"));
        return;
      }
      if (msg?.type === "hub.attach") {
        const registry = getHubRegistry();
        const protocol = msg.protocol ?? HUB_PROTOCOL;
        if (protocol !== HUB_PROTOCOL) {
          safeWrite({
            type: "hub.error",
            protocol: HUB_PROTOCOL,
            error: serializeHubError(new HubError(HUB_ERROR_CODES.BAD_ARGS, `Unsupported hub protocol: ${protocol}`)),
          });
          return;
        }
        const marker =
          msg.profileMarker === undefined || msg.profileMarker === null || msg.profileMarker === ""
            ? "default"
            : msg.profileMarker;
        if (!isValidProfileMarker(marker)) {
          safeWrite({
            type: "hub.error",
            protocol: HUB_PROTOCOL,
            error: serializeHubError(new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid profileMarker: ${String(marker)}`)),
          });
          return;
        }
        const prevSink = attachedProfiles.get(marker);
        if (prevSink) {
          registry.detachTransport(marker, prevSink);
        }
        const sink = (evt) => {
          safeWrite({
            type: "hub.event",
            profileMarker: evt.profileMarker || marker,
            hubId: evt.hubId,
            seq: evt.seq,
            event: evt.event,
          });
        };
        registry.attachTransport(marker, sink, { defaultHub: msg.defaultHub, config: msg.config });
        attachedProfiles.set(marker, sink);
        activeProfileMarker = marker;
        try {
          const listed = await registry.listHubs({ profileMarker: marker });
          safeWrite({
            type: "hub.ready",
            protocol: HUB_PROTOCOL,
            hostVersion: HOST_VERSION,
            profileMarker: marker,
            defaultHub: listed.defaultHub,
            defaultAvailable: listed.defaultAvailable,
            fallbackHub: listed.fallbackHub,
            fallbackReason: listed.fallbackReason,
            hubs: listed.hubs,
          });
        } catch (err) {
          safeWrite({
            type: "hub.error",
            protocol: HUB_PROTOCOL,
            error: serializeHubError(err),
          });
        }
        return;
      }
      if (msg?.type === "hub.reconcile") {
        const registry = getHubRegistry();
        const callId = msg.callId ?? null;
        const marker = msg.profileMarker || activeProfileMarker || "default";
        try {
          const result = await registry.reconcile({ profileMarker: marker, cursors: msg.cursors || {} });
          safeWrite({ type: "hub.result", callId, ok: true, result });
        } catch (err) {
          safeWrite({ type: "hub.result", callId, ok: false, error: serializeHubError(err) });
        }
        return;
      }
      if (msg?.type === "hub.call") {
        const registry = getHubRegistry();
        const callId = msg.callId ?? null;
        const marker = msg.profileMarker || activeProfileMarker || "default";
        try {
          const result = await registry.call(msg.method, msg.args || {}, { profileMarker: marker });
          safeWrite({ type: "hub.result", callId, ok: true, result });
        } catch (err) {
          safeWrite({ type: "hub.result", callId, ok: false, error: serializeHubError(err) });
        }
        return;
      }
      if (msg?.type === "broker.start") {
        try {
          const b = await startBroker();
          safeWrite({ type: "broker.ready", socketPath: b.socketPath, version: HOST_VERSION, protocol: SOCKET_PROTOCOL });
        } catch (err) {
          safeWrite({ type: "broker.error", error: err?.message || String(err) });
        }
        return;
      }
      if (typeof msg?.type === "string" && msg.type.startsWith("bridge.")) {
        if (msg.type === "bridge.result") {
          const bytes = utf8ByteLength(msg);
          if (bytes >= MAX_NATIVE_FRAME_BYTES) {
            broker?.handleExtensionMessage({
              type: "bridge.result",
              sessionId: msg.sessionId,
              callId: msg.callId,
              response: {
                v: 1,
                id: msg.response?.id ?? null,
                ok: false,
                error: {
                  code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
                  message: `bridge.result exceeds 1 MiB frame limit (${bytes} bytes >= ${MAX_NATIVE_FRAME_BYTES} bytes)`,
                  retryable: false,
                  hint: "Use payloadStore by-ref payloadRef or chunked transfer.",
                  details: { bytes, maxBytes: MAX_NATIVE_FRAME_BYTES },
                },
                meta: {},
              },
            });
            return;
          }
        }
        broker?.handleExtensionMessage(msg);
        return;
      }
      try {
        const opts = msg?.op === "hub" ? { hubRegistry: getHubRegistry() } : {};
        opts.callerExtensionId = trustedCallerExtensionId;
        safeWrite(await handleRequest(msg, opts));
      } catch (err) {
        safeWrite({ ok: false, error: err.message || String(err) });
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = Promise.allSettled([reapChildren(), closeTransports()]).then((results) => {
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      });
      return closing;
    },
    reapChildren,
    hasActiveChildren: () => Boolean(
      execSetup || activeExecChildren.size || liveGroups.size || stubbornPids.size || activePickerRequests,
    ),
    isBroker: () => Boolean(broker),
    isHubAttached: () => attachedProfiles.size > 0,
  };

  async function closeTransports() {
    draft.close();
    pendingRead?.reject(Error("Native port closed"));
    if (registryInstance) {
      for (const [marker, sink] of attachedProfiles.entries()) {
        try {
          registryInstance.detachTransport(marker, sink);
        } catch {
          /* ignore */
        }
      }
      if (ownsRegistry) await registryInstance.close();
    }
    attachedProfiles.clear();
    await starting?.catch(() => {});
    await broker?.close();
    broker = null;
  }
}

export function attachStdio(
  stdin = process.stdin,
  stdoutWrite = writeReply,
  {
    log = (m) => process.stderr.write(`[pagelens-host] ${m}\n`),
    hubRegistry,
    makeHubRegistry,
    payloadStore,
    binResolver,
    tasksDir,
    callerExtensionId,
    exit = (code) => process.exit(code),
  } = {},
) {
  const host = createHostMessageHandler({ write: stdoutWrite, log, hubRegistry, makeHubRegistry, payloadStore, binResolver, tasksDir, callerExtensionId });
  let buf = Buffer.alloc(0);
  let finishing = false;
  let stopWaitingForReplies;
  const inFlight = new Set();
  const finish = (code, { pipeBroken = false } = {}) => {
    if (finishing) {
      if (pipeBroken) stopWaitingForReplies?.();
      return;
    }
    finishing = true;
    const replyWaitMs = pipeBroken || host.hasActiveChildren() ? 1500 : 3500;
    // Reap immediately inside Chrome's kill window. Keep the registry and
    // transports alive so requests already read from stdin can finish.
    host.reapChildren().catch(() => {});
    let replyTimeout;
    const replies = Promise.race([
      (async () => {
        await Promise.allSettled([...inFlight]);
        // The handler can return as soon as write() queues the frame. Wait
        // until that frame is in the kernel before exiting.
        await Promise.allSettled([...stdoutFlushes]);
      })(),
      new Promise((resolve) => {
        stopWaitingForReplies = resolve;
        replyTimeout = setTimeout(resolve, replyWaitMs);
      }),
    ]).finally(() => {
      clearTimeout(replyTimeout);
      stopWaitingForReplies = undefined;
    });
    log("stdio shutdown");
    replies.then(() => host.close().catch(() => {})).then(() => exit(code));
  };
  if (stdoutWrite === writeReply) {
    process.stdout.on("error", (err) => {
      if (brokenPipe(err)) {
        finish(0, { pipeBroken: true });
        return;
      }
      try { process.stderr.write(`[pagelens-host] stdout: ${err?.stack || err}\n`); } catch { /* stderr may be gone too */ }
      finish(1);
    });
  }
  stdin.on("data", (chunk) => {
    // EPIPE on stdout starts shutdown while Chrome can still deliver stdin.
    // A command accepted in that window used to spawn and outlive the host.
    if (finishing) return;
    buf = Buffer.concat([buf, chunk]);
    while (!finishing) {
      let parsed;
      try {
        parsed = tryReadMessage(buf);
      } catch (err) {
        stdoutWrite({ ok: false, error: err.message || String(err) });
        finish(1);
        return;
      }
      if (!parsed) break;
      buf = parsed.rest;
      if (finishing) return;
      const task = Promise.resolve(host.onMessage(parsed.msg));
      inFlight.add(task);
      task.finally(() => inFlight.delete(task)).catch(() => {});
    }
  });
  stdin.on("end", () => finish(0));
  stdin.on("error", () => finish(1));
  return host;
}

function startMcp() {
  let resolved;
  try {
    resolved = resolveMcpToken();
  } catch (err) {
    process.stderr.write(`[pagelens-mcp] 读取 token 失败：${err.message || err}\n`);
    process.exit(1);
  }
  if (!resolved.token) {
    process.stderr.write("[pagelens-mcp] 未提供 token：只提供本机 shell/fs 工具。浏览器工具需要 PAGELENS_TOKEN 或 --token-file。\n");
    attachMcpStdio();
    return;
  }
  const nameIdx = process.argv.indexOf("--agent-name");
  const agentName = nameIdx >= 0 ? String(process.argv[nameIdx + 1] || "") : String(process.env.PAGELENS_AGENT_NAME || "");
  const gateway = createGatewayMcpHandler({
    token: resolved.token,
    agentName,
    targetDeviceId: process.env.PAGELENS_TARGET_DEVICE_ID || undefined,
    profileMarker: process.env.PAGELENS_PROFILE_MARKER || undefined,
    notify: (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`),
  });
  attachMcpStdio(process.stdin, process.stdout, (req) => gateway.handle(req), { close: gateway.close });
}

if (isMain) {
  const isMcp = process.argv.includes("--mcp") || Boolean(process.env.PAGELENS_MCP);
  process.stdin.resume();
  if (isMcp) {
    startMcp();
  } else {
    attachStdio();
  }
}
