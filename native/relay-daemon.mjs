#!/usr/bin/env node
import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import { privateMode, verifyWindowsStorage } from "./private-storage.mjs";
import { createServer, request } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acceptWebSocket, MAX_FRAME_BYTES } from "./relay-ws.mjs";
import {
  BRIDGE_ACT_TOOLS, BRIDGE_READ_TOOLS, RELAY_CONTENT_TYPE, RELAY_MESSAGE_TYPES as MSG,
  RELAY_PORTS, buildDeviceRevokedHmacPayload, encodeRelayFrame,
} from "../extension/lib/relay/protocol.js";
import { FLOW_TASK_ROUTES, RELAY_ROUTES } from "../extension/lib/flow-release/task-contract.js";

const HOST = "127.0.0.1";
const EXTENSION_ID = /^[a-p]{32}$/u;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/u;
const DEVICE_ID = /^pl-[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/u;
const TOKEN = /^plr_[A-Za-z0-9_-]+$/u;
const SCOPED_VAULT = /^relay-auth\.([a-f0-9]{64})\.vault$/u;
const HTTP_BODY_LIMIT = 16 * 1024;
const VAULT_LIMIT = 8 * 1024 * 1024;
const MAX_DEVICES = 10_000;
const MAX_PENDING_REVOCATIONS = 1_000;
const MAX_REVOKED_DEVICE_IDS = 10_000;
const DEVICE_VAULT_RETRY_MS = 1_000;
const PENDING_REVOCATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_UNREGISTERS_FILE = "relay-pending-unregisters.json";
const PENDING_UNREGISTERS_LOCK = "relay-pending-unregisters.lock";
const PENDING_UNREGISTERS_DRAINING = /^relay-pending-unregisters\.[a-f0-9-]{36}\.draining$/u;
const PENDING_UNREGISTERS_LIMIT = 1024 * 1024;
const MALFORMED_LOCK_STALE_MS = 30_000;
const INVALID_UNREGISTER_CODES = new Set(["invalid_extension", "invalid_device_id", "forbidden_extension", "device_auth_required"]);
const PAIR_TTL = 120_000;
const TICKET_TTL = 600_000;
const PAIR_LOCK = 60_000;
const DESKTOP_VENDORS = new Set(["chrome", "chromium", "edge", "brave", "arc", "vivaldi", "opera"]);
const FLOW_OPERATIONS = new Set(["catalog", "resolve", "payload", "keys"]);
const CREDENTIAL_OPERATIONS = new Set(["bootstrap", "pair-code", "batch-ticket", "unregister-device", "revoke-local"]);
const EDITION_CHANGED = Symbol("edition_changed");
const staleEditionReply = () => ({ status: 409, body: { ok: false, code: "stale_edition", retryable: true } });
const SSE_BACKOFF_BASE_MS = 1_000;
const SSE_BACKOFF_MAX_MS = 30_000;
const SSE_BACKOFF_JITTER = 0.15;
const LEADER_PROXY_MAX_ERROR_BACKOFF_MS = 60_000;
const COOKIE_FIELD = /^(?:(?:set|cgw)[-_ ]?)?cookies?2?$/iu;
const HEX_SHA256 = /^[a-f0-9]{64}$/iu;
const CLIENT_TIMEOUT_MS = 7_000;
const SSE_IDLE_MS = 60_000;
const MAX_REQUESTS_PER_SESSION = 16;
const MAX_CANCELLED_PROXY_TARGETS = 512;
const CANCELLED_PROXY_TARGET_TTL_MS = 30_000;
const MAX_RESULT_BYTES = 256 * 1024;

const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const text = (value, max = 128) => typeof value === "string" && value.length <= max
  && !/[\x00-\x1f\x7f]/u.test(value) ? value.trim() : "";
const hash = value => createHash("sha256").update(value).digest("hex");
const privateDirectory = () => process.env.PAGELENS_RELAY_PRIVATE_DIR ?? path.join(os.homedir(), ".pagelens-private");
const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const safeHex = (received, expected) => typeof received === "string" && HEX_SHA256.test(received)
  && timingSafeEqual(Buffer.from(received, "hex"), expected);
const safeTextEqual = (received, expected) => {
  if (typeof received !== "string" || typeof expected !== "string" || !received || !expected) return false;
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};
const verifyDeviceUnregisterProof = (expectedSecret, deviceId, body) => {
  if (typeof expectedSecret !== "string" || !expectedSecret) return false;
  const expectedMac = createHmac("sha256", expectedSecret).update(`unregister:${deviceId}`).digest();
  const rawProof = typeof body?.proof === "string" ? body.proof.trim() : "";
  if (safeHex(rawProof, expectedMac)) return true;
  const rawToken = typeof body?.browserToken === "string" ? body.browserToken.trim() : "";
  if (safeTextEqual(rawToken, expectedSecret)) return true;
  return false;
};
const verifyDeviceRevokeProof = (secret, deviceId, body) => {
  if (typeof secret !== "string" || !secret) return false;
  const proof = typeof body.proof === "string" ? body.proof.trim() : "";
  const expected = createHmac("sha256", secret).update(`revoke_local:${deviceId}`).digest();
  return safeHex(proof, expected) || safeTextEqual(proof, secret) || verifyDeviceUnregisterProof(secret, deviceId, body);
};
const proofHex = (secret, message) => createHmac("sha256", secret).update(message).digest("hex");
const confirmedSequence = record => record.confirmedAuthSeq ?? record.authSeq;

function oneHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function verifyPrivateStat(stat, mode) {
  if (!privateMode(stat, mode)) {
    throw fail("unsafe_private_storage");
  }
}

function readPrivate(file, maxBytes = VAULT_LIMIT) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    verifyPrivateStat(stat, 0o600);
    if (!stat.isFile() || stat.size > maxBytes) throw fail("unsafe_private_storage");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readOptional(file, maxBytes) {
  try {
    return readPrivate(file, maxBytes);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function writePrivate(file, bytes, { exclusive = false } = {}) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
    if (exclusive) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readPendingUnregisters(file) {
  const raw = readOptional(file, PENDING_UNREGISTERS_LIMIT);
  if (!raw) return [];
  try {
    const entries = JSON.parse(raw.toString("utf8"));
    return Array.isArray(entries) ? entries : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

function readOrCreate(file, generate, maxBytes) {
  const prior = readOptional(file, maxBytes);
  if (prior) return prior;
  try {
    writePrivate(file, generate(), { exclusive: true });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  return readPrivate(file, maxBytes);
}

function validPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

function ownerAlive(pid) {
  if (!validPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function readLock(lockFile) {
  let fd;
  try {
    fd = fs.openSync(lockFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let stat;
  let raw;
  try {
    stat = fs.fstatSync(fd);
    verifyPrivateStat(stat, 0o600);
    if (!stat.isFile() || stat.size > 512) throw fail("unsafe_private_storage");
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let record;
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) {
    record = { pid: Number(trimmed) };
  } else {
    try {
      record = object(JSON.parse(trimmed));
    } catch {
      record = {};
    }
  }
  const identity = hash(JSON.stringify([stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size, raw]));
  return { ...record, identity, mtimeMs: stat.mtimeMs };
}

export function acquireLock(lockFile) {
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID(), createdAt: Date.now() });
  for (;;) {
    const existing = readLock(lockFile);
    if (!existing) {
      try {
        writePrivate(lockFile, owner, { exclusive: true });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        continue;
      }
      return () => {
        if (String(readOptional(lockFile, 512)) === owner) fs.unlinkSync(lockFile);
      };
    }
    if (validPid(existing.pid)) {
      if (ownerAlive(existing.pid)) throw fail("relay_already_running");
    } else if (Date.now() - existing.mtimeMs <= MALFORMED_LOCK_STALE_MS) {
      throw fail("invalid_relay_lock");
    }
    const reaperId = /^[a-f0-9-]{36}$/u.test(existing.nonce) ? existing.nonce : existing.identity;
    // Contenders reaping the same dead owner must never unlink its successor's lock.
    const finishReaping = acquireLock(`${lockFile}.reap-${reaperId}`);
    try {
      if (readLock(lockFile)?.identity === existing.identity) fs.unlinkSync(lockFile);
    } finally {
      finishReaping();
    }
  }
}

class RelayStore {
  constructor(dir, maxRevokedDeviceIds) {
    this.dir = dir;
    this.maxRevokedDeviceIds = maxRevokedDeviceIds;
    const key = readOrCreate(path.join(dir, "local.key"), () => randomBytes(32), 32);
    if (key.length !== 32) throw fail("invalid_local_key");
    this.key = key;
    this.machineId = readOrCreate(path.join(dir, "machine.id"), () => `plm-${randomUUID()}\n`, 128)
      .toString().trim();
    if (!/^plm-[a-f0-9-]{36}$/iu.test(this.machineId)) throw fail("invalid_machine_id");
    this.devices = this.readVault("relay-devices.vault") ?? {
      relayId: `plr_host_${randomUUID()}`, credentials: {}, grants: {}, pendingDeviceRevocations: {}, revokedDeviceIds: {}, failures: 0, lockedUntil: 0,
    };
    if (!this.devices.pendingDeviceRevocations || typeof this.devices.pendingDeviceRevocations !== "object" || Array.isArray(this.devices.pendingDeviceRevocations)) {
      this.devices.pendingDeviceRevocations = {};
    }
    const revokedIds = Object.fromEntries(Object.entries(object(this.devices.revokedDeviceIds))
      .filter(([id, ts]) => DEVICE_ID.test(id) && Number.isFinite(ts) && ts >= 0));
    if (this.devices.revokedOverflow !== true) {
      for (const [devId, entry] of Object.entries(this.devices.pendingDeviceRevocations)) {
        if (DEVICE_ID.test(devId) && !Object.hasOwn(revokedIds, devId)) {
          revokedIds[devId] = Number.isFinite(entry?.revokedAt) && entry.revokedAt > 0 ? entry.revokedAt : Date.now();
        }
      }
    }
    if (!/^plr_host_[a-f0-9-]{36}$/iu.test(this.devices.relayId)) throw fail("invalid_device_vault");
    this.relayId = this.devices.relayId;
    this.saveDevices({ ...this.devices, revokedDeviceIds: revokedIds });
  }

  readVault(name) {
    const bytes = readOptional(path.join(this.dir, name));
    if (!bytes) return null;
    const cipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
  }

  writeVault(name, value) {
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body) > VAULT_LIMIT - 28) throw fail("vault_capacity", 503);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(name));
    const encrypted = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
    writePrivate(path.join(this.dir, name), Buffer.concat([iv, cipher.getAuthTag(), encrypted]));
  }

  boundDeviceRevocations(next) {
    if (next.revokedDeviceIds !== this.devices.revokedDeviceIds) {
      const entries = Object.entries(next.revokedDeviceIds);
      if (entries.length > this.maxRevokedDeviceIds) {
        entries.sort((a, b) => a[1] - b[1]);
        next = { ...next, revokedOverflow: true, revokedDeviceIds: Object.fromEntries(entries.slice(-this.maxRevokedDeviceIds)) };
      }
    }
    return next;
  }

  saveDevices(next = this.devices) {
    next = this.boundDeviceRevocations(next);
    this.writeVault("relay-devices.vault", next);
    this.devices = next;
    this.devicesNeedSave = false;
  }

  scopeVaults() {
    return fs.readdirSync(this.dir).filter(name => SCOPED_VAULT.test(name)).sort()
      .map(name => ({ name, value: this.readVault(name) }));
  }
}

function normalizeScope(raw) {
  const values = ["tenantId", "userId", "identify", "edition"].map(key => {
    const value = key === "edition" ? raw?.edition ?? raw?.clientType : raw?.[key];
    return text(Number.isSafeInteger(value) ? String(value) : value, 256);
  });
  if (values.some(value => !value || value.includes("|")) || !["0", "1"].includes(values[2])) return null;
  const [tenantId, userId, identify, edition] = values;
  return { tenantId, userId, identify, edition };
}

function scopeKey(scope) {
  // Gateway editions can change with the selected industry for the same account.
  return [scope.tenantId, scope.userId, scope.identify].join("|");
}

function scopeStateKey({ scope, baseUrl }) {
  return JSON.stringify([baseUrl, scopeKey(scope)]);
}

function scopeVaultName(key) {
  return `relay-auth.${hash(key)}.vault`;
}

function baseUrlOf(raw) {
  const value = text(raw, 2048);
  if (!value) return "";
  try {
    const url = new URL(value);
    const local = ["localhost", HOST, "[::1]"].includes(url.hostname);
    if (url.username || url.password || value.includes("?") || value.includes("#") ||
        (url.protocol !== "https:" && !(local && url.protocol === "http:"))) return "";
    return url.href.replace(/\/+$/u, "");
  } catch {
    return "";
  }
}

function enrollment(body) {
  const scope = normalizeScope(body.scope);
  const baseUrl = baseUrlOf(body.baseUrl);
  if ((body.scope != null || body.baseUrl != null) && (!scope || !baseUrl)) throw fail("invalid_scope");
  return { scope, baseUrl };
}

function cookieFree(value, depth = 0) {
  if (depth > 48) throw fail("payload_too_deep");
  if (Array.isArray(value)) {
    if (typeof value[0] === "string" && COOKIE_FIELD.test(value[0].trim())) return [];
    return value.map(item => cookieFree(item, depth + 1));
  }
  if (!value || typeof value !== "object") return value;
  if (typeof value.name === "string" && COOKIE_FIELD.test(value.name.trim()) && Object.hasOwn(value, "value")) {
    return {};
  }
  return Object.fromEntries(Object.entries(value)
    .filter(([name]) => !COOKIE_FIELD.test(name.trim()))
    .map(([name, item]) => [name, cookieFree(item, depth + 1)]));
}

function metadata(raw) {
  const device = object(raw);
  const list = value => Array.isArray(value) ? value.slice(0, 128) : [];
  const capabilities = list(device.capabilities).flatMap(entry => {
    const { kind, sideEffect, requiresLeader } = object(entry);
    const id = text(entry?.id, 160);
    const title = text(entry?.title);
    if (!id || !["flow", "cross_border", "bridge"].includes(kind) || !["read", "write"].includes(sideEffect)) return [];
    if (kind === "bridge" && !bridgeAllowed(id, sideEffect)) return [];
    return [{ kind, id, sideEffect, ...(title && { title }), ...(requiresLeader === true && { requiresLeader }) }];
  });
  const siteSessions = list(device.siteSessions).flatMap(entry => {
    const siteId = text(entry?.siteId);
    return siteId ? [{ siteId, accountLabel: text(entry.accountLabel), loggedIn: entry.loggedIn === true }] : [];
  });
  return {
    deviceName: text(device.deviceName, 80), accountSlot: text(device.accountSlot, 80),
    shellVersion: text(device.shellVersion), browserVendor: text(device.browserVendor).toLowerCase(),
    browserProfileHint: text(device.browserProfileHint), supportedFlows: list(device.supportedFlows).map(id => text(id, 160)).filter(Boolean),
    capabilities, siteSessions, status: device.status === 2 ? 2 : 1, busy: device.busy === true,
  };
}

function bridgeAllowed(id, sideEffect) {
  const read = BRIDGE_READ_TOOLS.some(tool => id === tool || id === `bridge.read:${tool}`);
  const write = BRIDGE_ACT_TOOLS.some(tool => id === tool || id === `bridge.act:${tool}`);
  return (read && sideEffect !== "write") || (write && sideEffect !== "read");
}

function controlMac(key, discovery, action, body) {
  return createHmac("sha256", key)
    .update(JSON.stringify(["pagelens-relay-control-v1", discovery.relayId, discovery.pid, action, body])).digest();
}

async function readSized(stream, maxBytes) {
  let size = 0;
  const parts = [];
  if (!stream) return "";
  for await (const part of stream) {
    size += part.length;
    if (size > maxBytes) throw fail("payload_too_large", 413);
    parts.push(part);
  }
  return Buffer.concat(parts, size).toString();
}

async function requestBody(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw fail("expected_json", 415);
  }
  if (Number(req.headers["content-length"]) > HTTP_BODY_LIMIT) throw fail("payload_too_large", 413);
  return readSized(req.iterator({ destroyOnReturn: false }), HTTP_BODY_LIMIT);
}

function parseObject(body) {
  try {
    const value = JSON.parse(body);
    if (object(value) === value) return value;
  } catch {}
  throw fail("invalid_json");
}

function scopedResult(value) {
  return object(value?.data ?? value);
}

function errorCodesOf(body) {
  const codes = new Set();
  if (!body || typeof body !== "object" || Array.isArray(body)) return codes;
  const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : null;
  for (const candidate of [body.code, body.error, data?.code, data?.error]) {
    if (typeof candidate === "string" || (typeof candidate === "number" && Number.isFinite(candidate))) {
      const normalized = String(candidate).trim().toLowerCase();
      if (normalized) codes.add(normalized);
    }
  }
  return codes;
}

function isRelayRevokedResponse(status, body, { isRelayEndpoint = true } = {}) {
  const code = Number(status);
  const codes = errorCodesOf(body);
  if ((code === 401 || code === 403 || code === 410) &&
      (codes.has("relay_unauthorized") || codes.has("relay_revoked") || codes.has("invalid_relay_token"))) {
    return true;
  }
  if (isRelayEndpoint && code === 410 && !codes.has("device_revoked")) {
    return true;
  }
  if (isRelayEndpoint && (code === 401 || code === 403) && body === null) {
    return true;
  }
  return false;
}

function isDeviceRevokedResponse(status, body, { isDeviceEndpoint = true } = {}) {
  const code = Number(status);
  const codes = errorCodesOf(body);
  if (codes.has("device_revoked")) {
    return true;
  }
  const explicitRelayRevoked = codes.has("relay_unauthorized") || codes.has("relay_revoked") || codes.has("invalid_relay_token");
  if (code === 410 && isDeviceEndpoint && !explicitRelayRevoked) {
    return true;
  }
  return false;
}

function deviceRevokedReason(body) {
  const codes = errorCodesOf(body);
  if (codes.has("device_revoked")) return "device_revoked";
  const raw = text(body?.code) || text(body?.error);
  if (raw && raw.toLowerCase() !== "invalid_upstream_response") return raw;
  return "device_revoked";
}

function isLeaderSessionAuthError(status, body) {
  const code = Number(status);
  const codes = errorCodesOf(body);
  if (code === 410 || codes.has("device_revoked") || codes.has("relay_revoked") ||
      codes.has("relay_unauthorized") || codes.has("invalid_relay_token")) {
    return false;
  }
  if (code === 401) return true;
  return codes.has("-702") || codes.has("auth_required") || codes.has("identity_unavailable");
}

function gatewayRejected(status, body, { isRelayEndpoint = false } = {}) {
  if (isRelayRevokedResponse(status, body, { isRelayEndpoint }) ||
      isDeviceRevokedResponse(status, body, { isDeviceEndpoint: !isRelayEndpoint })) {
    return false;
  }
  const code = Number(status);
  const codes = errorCodesOf(body);
  return code === 401 || code === 403 || codes.has("-702") ||
    (body === null && [301, 302, 303, 307, 308].includes(code));
}

function boundedResult(result) {
  if (result == null) return null;
  const originalBytes = Buffer.byteLength(JSON.stringify(result));
  return originalBytes <= MAX_RESULT_BYTES ? result : { truncated: true, originalBytes };
}

function readPort(value) {
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw fail("invalid_port");
  return value;
}

function positiveOption(value, fallback, max = 2 ** 31 - 1) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw fail("invalid_option");
  return value;
}

async function listen(server, port) {
  await new Promise((resolve, reject) => {
    const onError = error => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host: HOST, port, exclusive: true });
  });
}

/** OS-user-only control transport for the Native Messaging host. */
export async function requestRelayControl(action, payload, { privateDir = privateDirectory(), timeoutMs = 2_000 } = {}) {
  if (!CREDENTIAL_OPERATIONS.has(action)) throw fail("invalid_control_action");
  const discovery = parseObject(readPrivate(path.join(privateDir, "relay.json"), HTTP_BODY_LIMIT));
  const key = readPrivate(path.join(privateDir, "local.key"), 32);
  if (key.length !== 32 || !ownerAlive(discovery.pid) || readPort(discovery.port) === 0) {
    throw fail("relay_unavailable");
  }
  const body = JSON.stringify(cookieFree(object(payload)));
  const response = await new Promise((resolve, reject) => {
    const req = request({
      hostname: HOST, port: discovery.port, path: `/v1/control/${action}`, agent: false,
      method: "POST", signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json", "content-length": Buffer.byteLength(body),
        authorization: `RelayControl ${controlMac(key, discovery, action, body).toString("hex")}`,
      },
    }, resolve);
    req.once("error", reject);
    req.end(body);
  });
  return parseObject(await readSized(response, HTTP_BODY_LIMIT));
}

class RelayDaemon {
  constructor(opts) {
    this.dir = path.resolve(opts.privateDir ?? privateDirectory());
    this.ports = opts.port == null ? RELAY_PORTS : [readPort(opts.port)];
    const allowed = opts.allowedExtensionIds ?? (process.env.PAGELENS_RELAY_ALLOWED_EXTENSION_IDS
      ? process.env.PAGELENS_RELAY_ALLOWED_EXTENSION_IDS.split(",").map(id => id.trim()) : null);
    if (allowed != null && (typeof allowed === "string" || [...allowed].some(id => !EXTENSION_ID.test(id)))) {
      throw fail("invalid_extension_allowlist");
    }
    this.allowed = allowed == null ? null : new Set(allowed);
    this.authTimeoutMs = positiveOption(opts.authTimeoutMs, 5_000, 5_000);
    this.pollIntervalMs = positiveOption(opts.pollIntervalMs, 30_000);
    this.fallbackPollIntervalMs = positiveOption(opts.fallbackPollIntervalMs, 2_000);
    this.upstreamTimeoutMs = positiveOption(opts.upstreamTimeoutMs, CLIENT_TIMEOUT_MS);
    this.maxConnections = positiveOption(opts.maxConnections, 200, 200);
    this.maxRevokedDeviceIds = positiveOption(opts.maxRevokedDeviceIds, MAX_REVOKED_DEVICE_IDS, MAX_REVOKED_DEVICE_IDS);
    this.now = opts.now ?? Date.now;
    this.fetch = opts.fetchImpl ?? globalThis.fetch;
    this.bearerOnly = opts.tokenCarrier === "bearer";
    this.sockets = new Set();
    this.sessions = new Set();
    this.activeByDeviceId = new Map();
    this.lastScopeByDeviceId = new Map();
    this.scopes = new Map();
    this.requests = new Map();
    this.cancelledProxyTargets = new Map();
    this.nextDeviceVaultRetry = Infinity;
    this.shutdown = new AbortController();
    this.generation = 0;
  }

  async start() {
    if (this.starting) return this.starting;
    if (this.shutdown.signal.aborted) throw fail("relay_closed");
    this.starting = this.startServer();
    return this.starting;
  }

  async startServer() {
    try {
      fs.mkdirSync(this.dir, { mode: 0o700, recursive: true });
      const stat = fs.lstatSync(this.dir);
      verifyWindowsStorage(this.dir);
      verifyPrivateStat(stat, 0o700);
      if (!stat.isDirectory()) throw fail("unsafe_private_storage");
      this.release = acquireLock(path.join(this.dir, "relay.lock"));
      this.store = new RelayStore(this.dir, this.maxRevokedDeviceIds);
      this.restoreScopes();
      this.drainPendingUnregisters();
      const server = this.server = createServer({
        headersTimeout: 5_000, requestTimeout: 10_000, connectionsCheckingInterval: 1_000,
        keepAliveTimeout: 1_000,
      }, (req, res) => void this.handleHttp(req, res));
      server.maxConnections = this.maxConnections;
      server.setTimeout(10_000, socket => socket.destroy());
      server.on("connection", socket => {
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
      });
      server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
      let lastError;
      for (const port of this.ports) {
        try {
          await listen(server, port);
          lastError = null;
          break;
        } catch (error) {
          if (error.code !== "EADDRINUSE") throw error;
          lastError = error;
        }
      }
      if (lastError) throw lastError;
      const port = server.address().port;
      this.discovery = Object.freeze({ port, pid: process.pid, relayId: this.store.relayId, machineId: this.store.machineId });
      writePrivate(path.join(this.dir, "relay.json"), JSON.stringify(this.discovery) + "\n");
      this.drainPendingUnregisters();
      this.timer = setInterval(() => this.tick(), Math.min(250, this.pollIntervalMs, this.fallbackPollIntervalMs)).unref();
      this.tick();
      return { ...this.discovery };
    } catch (error) {
      await this.stopServer();
      throw error;
    }
  }

  async close() {
    this.shutdown.abort();
    await this.starting?.catch(() => {});
    this.closing ??= this.stopServer();
    return this.closing;
  }

  async stopServer() {
    clearInterval(this.timer);
    this.shutdown.abort();
    if (this.nextDeviceVaultRetry !== Infinity) this.persistPendingDevices();
    for (const state of this.scopes.values()) {
      state.upstreamAbort?.abort("relay_closed");
      if (state.staleVaultPending) {
        if (state.mode === "revoked") this.deleteScopeVaults(state);
        else if (!state.token) this.clearStaleToken(state, state.scope);
        else this.removeLegacyVaults(state);
      }
    }
    for (const session of this.sessions) session.upstreamAbort?.abort("relay_closed");
    for (const request of this.requests.values()) request.finish(null);
    this.cancelledProxyTargets.clear();
    for (const socket of this.sockets) socket.destroy();
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve));
    try {
      if (this.discovery) {
        const file = path.join(this.dir, "relay.json");
        const existing = readOptional(file, HTTP_BODY_LIMIT);
        if (existing && parseObject(existing).relayId === this.discovery.relayId) fs.unlinkSync(file);
      }
    } finally {
      this.release?.();
      this.release = null;
    }
  }

  extensionAllowed(id) {
    return typeof id === "string" && EXTENSION_ID.test(id) && (!this.allowed || this.allowed.has(id));
  }

  validHost(req) {
    return req.socket.remoteAddress === HOST && oneHeader(req, "host") === `${HOST}:${this.discovery?.port}`;
  }

  extensionOrigin(req) {
    const origin = oneHeader(req, "origin");
    const id = EXTENSION_ORIGIN.exec(origin ?? "")?.[1];
    return this.extensionAllowed(id) ? { id, origin } : null;
  }

  async handleHttp(req, res) {
    const reply = (status, body) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(JSON.stringify(body));
    };
    try {
      if (!this.validHost(req)) throw fail("invalid_host", 403);
      const caller = this.extensionOrigin(req);
      if (req.headersDistinct.origin && !caller) throw fail("invalid_origin", 403);
      if (caller) {
        res.setHeader("access-control-allow-origin", caller.origin);
        res.setHeader("vary", "Origin");
      }
      if (req.method === "GET" && req.url === "/v1/health") {
        reply(200, { ok: true, protocolVersion: 1, relayId: this.discovery.relayId });
        return;
      }
      if (req.url === "/v1/pair" && caller) {
        if (req.method === "OPTIONS" && oneHeader(req, "access-control-request-method") === "POST") {
          res.writeHead(204, { "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type",
            "access-control-allow-private-network": "true", "cache-control": "no-store" });
          res.end();
          return;
        }
        if (req.method === "POST") {
          reply(200, this.consumeGrant(parseObject(await requestBody(req)), caller.id));
          return;
        }
      }
      if (req.url === "/v1/pair" && !caller) throw fail("invalid_origin", 403);
      const action = req.url?.startsWith("/v1/control/") ? req.url.slice("/v1/control/".length) : "";
      if (req.method === "POST" && CREDENTIAL_OPERATIONS.has(action)) {
        if (caller || !/^RelayControl [a-f0-9]{64}$/u.test(oneHeader(req, "authorization") ?? "")) {
          throw fail("control_unauthorized", 403);
        }
        const body = await requestBody(req);
        const digest = controlMac(this.store.key, this.discovery, action, body);
        if (!safeHex(oneHeader(req, "authorization").slice("RelayControl ".length), digest)) {
          throw fail("control_unauthorized", 403);
        }
        const data = parseObject(body);
        reply(200, this.credentialOperation(action, data));
        return;
      }
      throw fail("not_found", 404);
    } catch (error) {
      reply(error.status ?? 500, {
        ok: false,
        code: error.status ? error.code : "relay_error",
        ...(error.status && error.overflow === true ? { overflow: true } : {}),
      });
    }
  }

  credentialOperation(action, body, binding) {
    if (action === "bootstrap") return this.bootstrap(body);
    if (action === "pair-code") return this.createPairCode(body, binding);
    if (action === "unregister-device") return this.unregisterDeviceControl(body);
    if (action === "revoke-local") return this.revokeLocalControl(body);
    return this.createBatchTicket(body, binding);
  }

  assertRunning() {
    if (!this.discovery || this.shutdown.signal.aborted) throw fail("relay_unavailable", 503);
  }

  prunePendingRevocations(raw) {
    const now = this.now();
    const entries = Object.entries(object(raw)).filter(([, entry]) => {
      const item = object(entry);
      return typeof item.browserToken === "string" && item.browserToken.length > 0 &&
        typeof item.extensionId === "string" &&
        Number.isFinite(item.revokedAt) && (now - item.revokedAt) < PENDING_REVOCATION_TTL_MS;
    });
    if (entries.length > MAX_PENDING_REVOCATIONS) {
      entries.sort((a, b) => a[1].revokedAt - b[1].revokedAt);
      entries.splice(0, entries.length - MAX_PENDING_REVOCATIONS);
    }
    return Object.fromEntries(entries);
  }

  addPendingRevocation(raw, deviceId, entry) {
    const pruned = this.prunePendingRevocations(raw);
    const entries = Object.entries(pruned).filter(([id]) => id !== deviceId);
    if (entries.length >= MAX_PENDING_REVOCATIONS) {
      entries.sort((a, b) => (a[1]?.revokedAt ?? 0) - (b[1]?.revokedAt ?? 0));
      entries.splice(0, entries.length - MAX_PENDING_REVOCATIONS + 1);
    }
    const nextPending = Object.fromEntries(entries);
    nextPending[deviceId] = entry;
    return nextPending;
  }

  isRevokedDeviceId(devices, deviceId) {
    if (typeof deviceId !== "string" || !deviceId) return false;
    const revoked = object(devices?.revokedDeviceIds);
    if (Object.hasOwn(revoked, deviceId)) return true;
    const pending = object(devices?.pendingDeviceRevocations);
    if (Object.hasOwn(pending, deviceId)) return true;
    return false;
  }

  addCredential(next, extensionId, enrollmentInfo, preferredId) {
    if (Object.keys(next.credentials).length >= MAX_DEVICES) throw fail("device_capacity", 503);
    const cleanPreferred = typeof preferredId === "string" ? preferredId.trim() : "";
    if (cleanPreferred && this.isRevokedDeviceId(next, cleanPreferred)) {
      throw fail("device_revoked", 410);
    }
    let deviceId = cleanPreferred && DEVICE_ID.test(cleanPreferred) && !Object.hasOwn(next.credentials, cleanPreferred)
      ? cleanPreferred : "";
    while (!deviceId || Object.hasOwn(next.credentials, deviceId) || this.isRevokedDeviceId(next, deviceId)) {
      deviceId = `pl-${randomUUID()}`;
    }
    const record = { browserToken: randomBytes(32).toString("base64url"), confirmedAuthSeq: 1, extensionId, ...enrollmentInfo };
    next.credentials[deviceId] = record;
    return { deviceId, browserToken: record.browserToken, authSeq: record.confirmedAuthSeq };
  }

  publicCredentials(information) {
    const { port, relayId, machineId } = this.discovery;
    return { ok: true, port, relayId, machineId, ...information };
  }

  bootstrap(body = {}) {
    this.assertRunning();
    if (!this.extensionAllowed(body.extensionId)) throw fail("invalid_extension", 403);
    const current = this.store.devices;
    const preferredId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    if (this.isRevokedDeviceId(current, preferredId)) {
      throw fail("device_revoked", 410);
    }
    if (current.revokedOverflow === true && preferredId && !Object.hasOwn(current.credentials, preferredId)) {
      throw Object.assign(fail("device_revoked", 410), { overflow: true });
    }
    const pendingDeviceRevocations = this.prunePendingRevocations(current.pendingDeviceRevocations);
    const next = { ...current, credentials: { ...current.credentials }, pendingDeviceRevocations };
    const credentials = this.addCredential(next, body.extensionId, { nativeBootstrap: true }, preferredId);
    this.store.saveDevices(next);
    return this.publicCredentials(credentials);
  }

  createPairCode(body = {}, binding) {
    return this.createGrant(body, "code", PAIR_TTL, 1, binding);
  }

  createBatchTicket(body = {}, binding) {
    const maxUses = positiveOption(body.maxUses, 1, MAX_DEVICES);
    return this.createGrant(body, "ticket", TICKET_TTL, maxUses, binding);
  }

  createGrant(body, kind, ttl, maxUses, binding) {
    this.assertRunning();
    if (body.extensionId != null && !this.extensionAllowed(body.extensionId)) throw fail("invalid_extension", 403);
    const current = this.store.devices;
    const now = this.now();
    const grants = Object.fromEntries(Object.entries(current.grants).filter(([, grant]) => grant.expiresAt > now));
    if (Object.keys(grants).length >= 256) throw fail("grant_capacity", 503);
    const secret = randomBytes(kind === "code" ? 6 : 32).toString("base64url");
    const expiresAt = now + ttl;
    grants[hash(secret)] = { kind, expiresAt, maxUses, extensionId: body.extensionId ?? null, ...binding };
    this.store.saveDevices({ ...current, grants });
    return { ok: true, [kind]: secret, expiresAt, ...(kind === "ticket" && { maxUses }) };
  }

  consumeGrant(body, extensionId) {
    const current = this.store.devices;
    const now = this.now();
    if (current.lockedUntil > now) throw fail("pair_locked", 429);
    const kind = body.ticket != null && body.code == null ? "ticket" : "code";
    const value = body[kind];
    const possible = !(body.code != null && body.ticket != null) && typeof value === "string"
      && (kind === "ticket" ? /^[\w-]{43}$/u : /^[\w-]{8}$/u).test(value);
    const digest = possible ? hash(value) : "";
    const grant = current.grants[digest];
    if (!grant || grant.kind !== kind || grant.expiresAt <= now || (grant.extensionId && grant.extensionId !== extensionId)) {
      const failures = (current.lockedUntil ? 0 : current.failures) + 1;
      const locked = failures >= 5;
      this.store.saveDevices({ ...current, failures, lockedUntil: locked ? now + PAIR_LOCK : 0 });
      throw locked ? fail("pair_locked", 429) : fail("invalid_pair_credential", 403);
    }
    const preferredId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    if (this.isRevokedDeviceId(current, preferredId)) {
      throw fail("device_revoked", 410);
    }
    const next = {
      ...current,
      credentials: { ...current.credentials },
      grants: { ...current.grants },
      pendingDeviceRevocations: this.prunePendingRevocations(current.pendingDeviceRevocations),
      failures: 0,
      lockedUntil: 0,
    };
    const credentials = this.addCredential(next, extensionId, { scope: grant.scope, baseUrl: grant.baseUrl },
      current.revokedOverflow === true ? "" : preferredId);
    if (grant.maxUses === 1) delete next.grants[digest];
    else next.grants[digest] = { ...grant, maxUses: grant.maxUses - 1 };
    this.store.saveDevices(next);
    return this.publicCredentials(credentials);
  }

  upgrade(req, socket, head) {
    const caller = this.extensionOrigin(req);
    if (!this.validHost(req) || !caller || req.url !== "/v1/ws" || this.shutdown.signal.aborted) {
      socket.on("error", () => socket.destroy());
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
      return;
    }
    const ws = acceptWebSocket(req, socket, head, { maxFrameBytes: MAX_FRAME_BYTES, maxMessageBytes: MAX_FRAME_BYTES });
    if (!ws) return;
    const session = {
      ws, extensionId: caller.id, nonce: randomBytes(32).toString("base64url"), connectedAt: ++this.generation,
      device: metadata({}), nextPoll: 0, pollFailures: 0, inFlight: 0, nextPing: this.now() + 25_000, awaitingPong: false,
      upstreamAbort: new AbortController(),
    };
    this.sessions.add(session);
    const deadline = setTimeout(() => ws.close(1008, "auth_timeout"), this.authTimeoutMs).unref();
    ws.on("pong", () => { session.awaitingPong = false; });
    ws.once("close", () => {
      clearTimeout(deadline);
      if (session.closeTimer) {
        clearTimeout(session.closeTimer);
        session.closeTimer = null;
      }
      this.depart(session);
    });
    ws.on("message", raw => {
      if (session.closing) return;
      let message;
      try {
        message = parseObject(raw);
        if (!session.deviceId) {
          this.authenticate(session, message);
          clearTimeout(deadline);
          return;
        }
      } catch {
        ws.close(1008, session.deviceId ? "invalid_message" : "auth_failed");
        return;
      }
      if (this.activeByDeviceId.get(session.deviceId) !== session) return;
      try {
        this.onMessage(session, cookieFree(message));
      } catch (error) {
        this.sendError(session, message.requestId, error);
      }
    });
    this.send(session, MSG.AUTH_CHALLENGE, { nonce: session.nonce });
  }

  send(session, type, payload = {}) {
    if (session.ws.readyState !== 1) return false;
    try {
      session.ws.send(JSON.stringify({ ...payload, type }));
      return session.ws.readyState === 1;
    } catch {
      session.ws.close(1009, "message_too_large");
      return false;
    }
  }

  closeSessionNow(session, code, reason) {
    session.closing = true;
    if (session.closeTimer) {
      clearTimeout(session.closeTimer);
      session.closeTimer = null;
    }
    if (session.ws.readyState !== 1) return;
    session.ws.close(code, reason);
  }

  scheduleSessionClose(session, code, reason, delayMs = 50) {
    session.closing = true;
    if (session.closeTimer) clearTimeout(session.closeTimer);
    if (session.ws.readyState !== 1) return;
    session.closeTimer = setTimeout(() => {
      session.closeTimer = null;
      session.ws.close(code, reason);
    }, delayMs).unref();
  }

  authenticate(session, message) {
    const { type, deviceId, authSeq, hmac, clientNonce = "" } = message;
    const instanceId = text(message.instanceId);
    if (type !== MSG.AUTH_RESPONSE || typeof deviceId !== "string" || !DEVICE_ID.test(deviceId) || !instanceId ||
        typeof clientNonce !== "string" || (clientNonce && !HEX_SHA256.test(clientNonce)) ||
        !Number.isSafeInteger(authSeq) || authSeq < 0) throw fail("auth_failed");
    const current = this.store.devices;
    const record = current.credentials[deviceId];
    if (!record) {
      const pendingMap = this.prunePendingRevocations(current.pendingDeviceRevocations);
      const pendingRevoked = pendingMap[deviceId];
      if (pendingRevoked) {
        const expectedPending = createHmac("sha256", pendingRevoked.browserToken).update(session.nonce).digest();
        if (!safeHex(hmac, expectedPending) || pendingRevoked.extensionId !== session.extensionId) {
          throw fail("auth_failed");
        }
        const { relayId } = this.discovery;
        const serverHmac = clientNonce
          ? proofHex(pendingRevoked.browserToken, buildDeviceRevokedHmacPayload(session.nonce, clientNonce, relayId, deviceId))
          : undefined;
        const sent = this.send(session, MSG.DEVICE_REVOKED, {
          deviceId,
          ...(pendingRevoked.browserId ? { browserId: pendingRevoked.browserId } : {}),
          relayId,
          reason: pendingRevoked.reason || "device_revoked",
          ...(serverHmac ? { serverHmac } : {}),
        });
        if (sent) {
          const nextPending = { ...pendingMap };
          delete nextPending[deviceId];
          this.store.saveDevices({
            ...current,
            pendingDeviceRevocations: nextPending,
            revokedDeviceIds: { ...current.revokedDeviceIds, [deviceId]: this.now() },
          });
        }
        this.sessions.delete(session);
        session.nonce = null;
        this.scheduleSessionClose(session, 1000, "device_revoked");
        return;
      }
    }
    const secret = record?.browserToken ?? this.store.key;
    const expected = createHmac("sha256", secret).update(session.nonce).digest();
    const confirmed = record && confirmedSequence(record);
    // A browser can persist the offered sequence just before its ACK is lost.
    if (!safeHex(hmac, expected) || !record || record.extensionId !== session.extensionId ||
        !Number.isSafeInteger(confirmed + 1) || authSeq > confirmed + 1) {
      throw fail("auth_failed");
    }
    const active = this.activeByDeviceId.get(deviceId);
    const clone = authSeq < confirmed || (active && active.ws.readyState === 1 && active.instanceId !== instanceId);
    const binding = !record.nativeBootstrap && record.scope && record.baseUrl
      ? { scope: record.scope, baseUrl: record.baseUrl } : null;
    const { relayId, machineId } = this.discovery;
    const proof = clientNonce
      ? { serverHmac: proofHex(secret, `${session.nonce}:${clientNonce}:${relayId}:${deviceId}`) } : {};
    const credentials = clone ? this.rebindCredential(session, record, binding) : { deviceId, authSeq: confirmed };
    if (!clone && active) {
      this.depart(active);
      active.ws.close(1000, "reconnected");
    }
    session.deviceId = credentials.deviceId;
    session.browserToken = credentials.browserToken ?? record.browserToken;
    session.instanceId = instanceId;
    session.authSeq = credentials.authSeq;
    session.pendingAuthSeq = credentials.authSeq + 1;
    session.pairBinding = binding;
    session.nonce = null;
    this.activeByDeviceId.set(session.deviceId, session);
    if (clone) {
      const { rebindNonce, serverHmac: rebindHmac } = this.rebindProof(secret, credentials.deviceId);
      this.send(session, MSG.IDENTITY_REBIND, { ...this.publicCredentials(credentials), ...proof, rebindNonce, rebindHmac });
    }
    this.send(session, MSG.WELCOME, { deviceId: session.deviceId, authSeq: session.pendingAuthSeq, relayId, machineId, ...proof });
    if (binding) this.attachScope(session, this.scopeFor(binding), false);
    else this.sendStatus(session);
  }

  acknowledgeAuth(session, authSeq) {
    if (!Number.isSafeInteger(authSeq) || authSeq !== session.pendingAuthSeq) return;
    const current = this.store.devices;
    const record = current.credentials[session.deviceId];
    if (!record || authSeq !== confirmedSequence(record) + 1) return;
    const confirmed = { ...record, confirmedAuthSeq: authSeq };
    delete confirmed.authSeq;
    const credentials = { ...current.credentials, [session.deviceId]: confirmed };
    this.store.saveDevices({ ...current, credentials });
    session.authSeq = authSeq;
    session.pendingAuthSeq = null;
  }

  rebindCredential(session, record, binding) {
    const current = this.store.devices;
    const next = { ...current, credentials: { ...current.credentials } };
    const credentials = this.addCredential(next, session.extensionId, binding ?? { nativeBootstrap: record.nativeBootstrap === true });
    this.store.saveDevices(next);
    return credentials;
  }

  rebindProof(browserToken, deviceId) {
    const rebindNonce = randomBytes(32).toString("hex");
    const { relayId } = this.discovery;
    return { rebindNonce, serverHmac: proofHex(browserToken, `rebind:${rebindNonce}:${relayId}:${deviceId}`) };
  }

  onMessage(session, message) {
    switch (message.type) {
      case MSG.PING:
        this.send(session, MSG.PONG);
        break;
      case MSG.AUTH_ACK:
        this.acknowledgeAuth(session, message.authSeq);
        break;
      case MSG.AUTH_REPORT:
        this.runSessionRequest(session, message, () => this.authReport(session, message));
        break;
      case MSG.AUTH_RELAY_TOKEN_GRANTED:
      case MSG.UPSTREAM_RESPONSE: {
        const pending = this.requests.get(message.requestId);
        if (pending?.session === session && pending.state === session.scopeState &&
            pending.generation === session.generation && pending.type === message.type) {
          pending.finish(message);
        } else if (!pending && message.type === MSG.UPSTREAM_RESPONSE) {
          this.handleCancelledProxyResponse(session, message);
        }
        break;
      }
      case MSG.STATUS_UPDATE:
        this.statusUpdate(session, message);
        break;
      case MSG.TASK_REPORT:
        this.runSessionRequest(session, message, () => this.reportTask(session, message));
        break;
      case MSG.UPSTREAM_FETCH:
        this.runSessionRequest(session, message, () => this.browserFetch(session, message));
        break;
      case MSG.UNREGISTER_DEVICE:
        this.unregisterDeviceSession(session, message);
        break;
      case MSG.REVOKE_LOCAL_CREDENTIALS:
        this.revokeLocalSession(session, message);
        break;
    }
  }

  sendError(session, requestId, error) {
    if (text(requestId)) {
      this.send(session, MSG.UPSTREAM_RESPONSE, {
        requestId, status: error.status ?? 500, body: { ok: false, code: error.status ? error.code : "relay_error" },
      });
    }
  }

  runSessionRequest(session, message, operation) {
    if (session.inFlight >= MAX_REQUESTS_PER_SESSION) throw fail("too_many_requests", 429);
    session.inFlight++;
    void operation().catch(error => this.sendError(session, message.requestId, error))
      .finally(() => { session.inFlight--; });
  }

  async authReport(session, message) {
    this.updateDevice(session, message.device);
    const loggedIn = message.loggedIn === true;
    const reported = normalizeScope(message.scope);
    const reportedUrl = baseUrlOf(message.baseUrl);
    const key = reported && scopeKey(reported);
    const bound = session.pairBinding;
    const probe = session.authProbe;
    if (probe && (!loggedIn || probe.key !== key || probe.scope.edition !== reported?.edition || probe.baseUrl !== reportedUrl)) {
      session.authProbe = null;
      this.cancelPeerRequests(session);
    }
    if (bound && ((message.scope != null && scopeKey(bound.scope) !== key) ||
        (message.baseUrl != null && reportedUrl !== bound.baseUrl))) {
      this.attachScope(session, null, false);
      throw fail("scope_mismatch", 403);
    }
    if (loggedIn && (!reported || !reportedUrl)) {
      this.attachScope(session, null, false);
      throw fail("invalid_scope");
    }
    const state = session.scopeState;
    if (!loggedIn) {
      this.attachScope(session, bound ? this.scopeFor(bound) : null, false);
    } else if (session.loggedIn && state && scopeKey(state.scope) === key && state.baseUrl === reportedUrl &&
        session.verifiedScope?.edition === reported.edition) {
      this.attachScope(session, state, true);
    } else {
      if (!session.authProbe) {
        const previous = session.loggedIn ? state : probe?.switchingFrom;
        const switchingFrom = previous?.baseUrl === reportedUrl && scopeKey(previous.scope) === key &&
          (previous.scope.edition !== reported.edition || probe?.switchingFrom === previous) ? previous : null;
        const candidate = { scope: reported, baseUrl: reportedUrl, key, switchingFrom };
        switchingFrom?.editionProbes.add(candidate);
        session.authProbe = candidate;
        this.attachScope(session, bound ? this.scopeFor(bound) : null, false, switchingFrom ? EDITION_CHANGED : null);
        candidate.result = this.verifyLogin(session, candidate);
      }
      if (!await session.authProbe.result) throw fail("scope_not_verified", 403);
    }
    if (text(message.requestId)) this.sendStatus(session, { requestId: message.requestId });
  }

  async verifyLogin(session, candidate) {
    try {
      const reply = await this.requestPeer(session, candidate, MSG.UPSTREAM_FETCH, MSG.UPSTREAM_RESPONSE, {
        method: "GET", path: "/api/identity",
      });
      if (session.authProbe !== candidate || this.activeByDeviceId.get(session.deviceId) !== session) return false;
      const { body, status } = reply ?? {};
      const data = object(body?.data);
      const verified = normalizeScope(reply?.verifiedScope);
      const identity = normalizeScope({ ...object(body), ...data });
      if (!Number.isInteger(status) || status < 200 || status >= 300 ||
          body?.ok === false || data.ok === false || body?.success === false || data.success === false ||
          body?.error || data.error || isLeaderSessionAuthError(status, body) ||
          !verified || scopeKey(verified) !== candidate.key || !identity || scopeKey(identity) !== candidate.key ||
          verified.edition !== identity.edition) return false;
      session.verifiedScope = verified;
      session.scopeEpoch = (session.scopeEpoch ?? 0) + 1;
      const binding = { scope: verified, baseUrl: candidate.baseUrl };
      const key = scopeStateKey(binding);
      let carryPending = false;
      let carryLegacy = null;
      const existing = this.scopes.get(key);
      if (existing && existing.mode === "revoked" && existing.members.size === 0) {
        this.deleteScopeVaults(existing);
        if (existing.staleVaultPending) {
          carryPending = true;
          carryLegacy = new Set(existing.legacyVaults);
        }
        this.scopes.delete(key);
      }
      const nextState = this.scopeFor(binding);
      if (carryPending) {
        nextState.staleVaultPending = true;
        for (const name of carryLegacy) nextState.legacyVaults.add(name);
      }
      this.lastScopeByDeviceId.set(session.deviceId, key);
      const current = this.store.devices;
      const record = current.credentials[session.deviceId];
      if (record?.nativeBootstrap && record.lastScopeKey !== key) {
        this.store.saveDevices({
          ...current,
          credentials: {
            ...current.credentials,
            [session.deviceId]: { ...record, lastScopeKey: key },
          },
        });
      }
      this.attachScope(session, nextState, true);
      return true;
    } finally {
      candidate.switchingFrom?.editionProbes.delete(candidate);
      if (session.authProbe === candidate) session.authProbe = null;
    }
  }

  statusUpdate(session, message) {
    if (this.updateDevice(session, message.device)) {
      if (session.scopeState) this.elect(session.scopeState);
      this.pollSession(session);
    }
    if (message.action === "pair-code" || message.action === "batch-ticket") {
      const state = session.scopeState;
      if (!state || state.leader !== session || state.mode === "revoked") throw fail("leader_required", 403);
      const payload = this.credentialOperation(message.action, {
        extensionId: message.extensionId, maxUses: message.maxUses,
      }, { scope: state.scope, baseUrl: state.baseUrl });
      this.sendStatus(session, { action: message.action, requestId: message.requestId, ...payload });
    }
  }

  updateDevice(session, device) {
    if (!device) return false;
    const next = metadata({ ...session.device, ...object(device) });
    const changed = !session.advertised || JSON.stringify(next) !== JSON.stringify(session.device);
    session.advertised = true;
    if (changed) {
      session.device = next;
      this.queuePoll(session);
    }
    return changed;
  }

  restoreScopes() {
    const byAccount = new Map();
    for (const { name, value } of this.store.scopeVaults()) {
      const binding = enrollment(value);
      if (!binding.scope) throw fail("invalid_scoped_vault");
      const key = scopeStateKey(binding);
      const canonical = name === scopeVaultName(key);
      const legacyKey = `${scopeKey(binding.scope)}|${binding.scope.edition}`;
      if (!canonical && name !== scopeVaultName(legacyKey)) throw fail("invalid_scoped_vault");
      if (!byAccount.has(key)) byAccount.set(key, []);
      byAccount.get(key).push({ name, binding, canonical, value });
    }
    const now = this.now();
    const hasLiveToken = value => typeof value.relayToken === "string" && TOKEN.test(value.relayToken)
      && Number.isFinite(value.expiresAt) && value.expiresAt > now;
    for (const entries of byAccount.values()) {
      const canonical = entries.find(entry => entry.canonical);
      const latest = entries.reduce((best, entry) => hasLiveToken(entry.value)
        && (!hasLiveToken(best.value) || entry.value.expiresAt > best.value.expiresAt) ? entry : best);
      const preferred = canonical ?? latest;
      const state = this.scopeFor(preferred.binding);
      // A legacy revocation applies to every edition of the same account at this gateway.
      const revoked = canonical?.value.revoked === true ? canonical
        : entries.find(entry => entry.value.revoked === true);
      const selected = revoked ?? preferred;
      if (revoked) state.mode = "revoked";
      else if (hasLiveToken(selected.value)) {
        state.token = selected.value.relayToken;
        state.tokenScope = selected.binding.scope;
        state.expiresAt = selected.value.expiresAt;
        state.mode = "relay_token";
      }
      if (!selected.canonical) {
        const payload = revoked ? { revoked: true } : { relayToken: state.token, expiresAt: state.expiresAt };
        this.store.writeVault(state.vault, { scope: state.scope, baseUrl: state.baseUrl, ...payload });
      }
      for (const entry of entries) {
        if (!entry.canonical) state.legacyVaults.add(entry.name);
      }
      if (state.legacyVaults.size > 0 && !this.removeLegacyVaults(state)) {
        state.staleVaultPending = true;
      }
    }
  }

  scopeFor(binding) {
    const key = scopeStateKey(binding);
    let state = this.scopes.get(key);
    if (!state) {
      state = {
        scope: binding.scope, tokenScope: null, editionEpoch: 0, staleVaultPending: false,
        legacyVaults: new Set(), baseUrl: binding.baseUrl, vault: scopeVaultName(key), members: new Set(), editionProbes: new Set(),
        mode: "waiting", nextMint: 0, nextStream: 0, streamFailures: 0, cancelled: new Map(),
        upstreamAbort: new AbortController(),
      };
      this.scopes.set(key, state);
    }
    return state;
  }

  activeScopeOf(state, mode = state?.mode) {
    if (!state) return null;
    if (mode === "relay_token" && state.token && state.tokenScope) return state.tokenScope;
    if (state.leader?.verifiedScope) return state.leader.verifiedScope;
    return state.scope;
  }

  discoverLegacyVaults(state, extraEdition = null) {
    const key = scopeStateKey(state);
    if (extraEdition) {
      state.legacyVaults.add(scopeVaultName(`${scopeKey(state.scope)}|${extraEdition}`));
    }
    try {
      for (const { name, value } of this.store.scopeVaults()) {
        if (name === state.vault) continue;
        const binding = enrollment(value);
        if (binding.scope && scopeStateKey(binding) === key) {
          state.legacyVaults.add(name);
        }
      }
    } catch {
      return false;
    }
    return true;
  }

  removeLegacyVaults(state, extraEdition = null) {
    const scanned = this.discoverLegacyVaults(state, extraEdition);
    let allRemoved = scanned;
    for (const legacyName of [...state.legacyVaults]) {
      try {
        fs.rmSync(path.join(this.store.dir, legacyName), { force: true });
        state.legacyVaults.delete(legacyName);
      } catch {
        allRemoved = false;
      }
    }
    if (allRemoved && state.token) state.staleVaultPending = false;
    return allRemoved;
  }

  clearStaleToken(state, targetScope = state.scope) {
    const staleEdition = state.tokenScope?.edition ?? null;
    const tokenMismatch = Boolean(state.token && state.tokenScope && targetScope && state.tokenScope.edition !== targetScope.edition);
    if (!tokenMismatch && !state.staleVaultPending) return false;
    if (tokenMismatch) {
      state.stream?.abort();
      state.stream = null;
      state.nextStream = 0;
      state.token = null;
      state.tokenScope = null;
      state.expiresAt = 0;
    }
    if (!state.token) {
      let canonicalCleared = false;
      try {
        this.store.writeVault(state.vault, {
          scope: targetScope,
          baseUrl: state.baseUrl,
          relayToken: null,
          expiresAt: 0,
        });
        canonicalCleared = true;
      } catch {
        try {
          fs.rmSync(path.join(this.store.dir, state.vault), { force: true });
          canonicalCleared = true;
        } catch {
          canonicalCleared = false;
        }
      }
      const legacyCleared = this.removeLegacyVaults(state, staleEdition);
      state.staleVaultPending = !(canonicalCleared && legacyCleared);
    }
    return tokenMismatch;
  }

  deleteScopeVaults(state, extraEdition = null) {
    let canonicalCleared = false;
    try {
      fs.rmSync(path.join(this.store.dir, state.vault), { force: true });
      canonicalCleared = true;
    } catch {
      try {
        this.store.writeVault(state.vault, {
          scope: state.scope,
          baseUrl: state.baseUrl,
          relayToken: null,
          expiresAt: 0,
        });
        canonicalCleared = true;
      } catch {
        canonicalCleared = false;
      }
    }
    const legacyCleared = this.removeLegacyVaults(state, extraEdition);
    state.staleVaultPending = !(canonicalCleared && legacyCleared);
    return !state.staleVaultPending;
  }

  pauseIdleStream(state) {
    if (!state) return;
    state.stream?.abort();
    state.stream = null;
    state.nextStream = 0;
    state.streamFailures = 0;
  }

  cancelMintRequest(state, minting) {
    if (!minting) return;
    for (const req of this.requests.values()) {
      if (req.session === minting.leader && req.state === state && req.type === MSG.AUTH_RELAY_TOKEN_GRANTED) {
        req.finish(null);
      }
    }
  }

  countRemainingSiblings(stateOrKey, excludeDeviceId = null) {
    if (!stateOrKey) return 0;
    const targetKey = typeof stateOrKey === "string" ? stateOrKey : scopeStateKey(stateOrKey);
    const state = typeof stateOrKey === "string" ? (this.scopes.get(stateOrKey) ?? null) : stateOrKey;
    const siblingIds = new Set();
    if (state) {
      for (const member of state.members) {
        if (member.deviceId && member.deviceId !== excludeDeviceId) {
          siblingIds.add(member.deviceId);
        }
      }
    }
    for (const [devId, record] of Object.entries(this.store.devices.credentials)) {
      if (devId === excludeDeviceId || siblingIds.has(devId)) continue;
      const active = this.activeByDeviceId.get(devId);
      if (active) {
        if (active.scopeState) {
          if (scopeStateKey(active.scopeState) === targetKey) siblingIds.add(devId);
          continue;
        }
        // Online WS session temporarily detached (e.g. loggedIn: false without switching to another verified account):
        // fall through to verify persisted scope / lastScopeKey ownership.
      }
      if (this.credentialScopeKey(devId, record) === targetKey) siblingIds.add(devId);
    }
    return siblingIds.size;
  }

  credentialScopeKey(deviceId, record) {
    if (record?.nativeBootstrap) return this.lastScopeByDeviceId.get(deviceId) ?? record.lastScopeKey ?? null;
    return record?.scope && record.baseUrl ? scopeStateKey(record) : null;
  }

  hasHealthySiblingCredentials(stateKey, excludeDeviceId = null) {
    return this.countRemainingSiblings(stateKey, excludeDeviceId) > 0;
  }

  handleScopeBecameEmpty(state, { clearVaultIfNoSiblings = true, remainingSiblings = null, vaultAlreadyCleared = false } = {}) {
    if (!state || state.members.size > 0) return false;
    this.pauseIdleStream(state);
    if (state.minting) {
      this.cancelMintRequest(state, state.minting);
      state.minting = null;
    }
    state.leader = null;
    const siblings = remainingSiblings == null ? this.countRemainingSiblings(state) : remainingSiblings;
    if (!clearVaultIfNoSiblings || siblings > 0) return false;
    const staleEdition = state.tokenScope?.edition ?? null;
    state.token = null;
    state.tokenScope = null;
    state.expiresAt = 0;
    state.nextStream = 0;
    state.mode = "waiting";
    if (!vaultAlreadyCleared) this.deleteScopeVaults(state, staleEdition);
    if (!state.staleVaultPending) {
      this.scopes.delete(scopeStateKey(state));
    }
    return true;
  }

  applyScopeEdition(state, nextScope) {
    if (!nextScope || state.scope.edition === nextScope.edition) return false;
    this.clearStaleToken(state, nextScope);
    state.scope = nextScope;
    state.editionEpoch += 1;
    if (state.minting) {
      this.cancelMintRequest(state, state.minting);
      state.minting = null;
    }
    state.nextMint = 0;
    for (const session of state.members) {
      if (session.lease && session.lease.edition !== nextScope.edition) {
        this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId });
        session.lease = null;
      }
      this.queuePoll(session);
    }
    return true;
  }

  syncActiveScope(state) {
    const next = this.activeScopeOf(state);
    if (!this.applyScopeEdition(state, next)) return false;
    this.broadcastStatus(state);
    return true;
  }

  attachScope(session, state, loggedIn, cancelReason = null) {
    const previous = session.scopeState;
    const loginChanged = session.loggedIn !== loggedIn;
    session.loggedIn = loggedIn;
    if (!loggedIn) session.verifiedScope = null;
    if (previous !== state) {
      if (session.lease) this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId });
      session.scopeState = state;
      session.generation = (session.generation ?? 0) + 1;
      session.lease = null;
      session.nextPoll = 0;
      if (previous) {
        previous.members.delete(session);
        this.cancelPeerRequests(session, cancelReason);
        if (previous.members.size === 0) this.pauseIdleStream(previous);
        this.elect(previous);
        this.broadcastStatus(previous);
      }
      state?.members.add(session);
    } else if (loginChanged && !loggedIn) this.cancelPeerRequests(session, cancelReason);
    if (state) {
      this.elect(state);
      if (state.mode === "relay_token" && state.token && state.expiresAt > this.now() &&
          state.members.size > 0 && !state.stream && this.now() >= state.nextStream) {
        this.openStream(state);
      }
      if (previous !== state) this.broadcastStatus(state);
      if (previous !== state || loginChanged || this.now() >= session.nextPoll) this.pollSession(session);
    }
    this.sendStatus(session);
  }

  depart(session) {
    if (!this.sessions.delete(session)) return;
    if (this.activeByDeviceId.get(session.deviceId) === session) this.activeByDeviceId.delete(session.deviceId);
    const state = session.scopeState;
    session.scopeState = null;
    state?.members.delete(session);
    this.cancelPeerRequests(session);
    if (state) {
      if (state.members.size === 0) this.pauseIdleStream(state);
      this.elect(state);
      this.broadcastStatus(state);
    }
  }

  sendStatus(session, extra = {}) {
    const { relayId, machineId } = this.discovery;
    const state = session.scopeState;
    const mode = state?.mode === "leader_proxy" && !state.leader ? "waiting" : state?.mode ?? "waiting";
    this.send(session, MSG.STATUS_UPDATE, {
      relayId, machineId, mode,
      relayMode: mode === "relay_token" ? "relay_token" : "loopback",
      isAuthLeader: state?.mode !== "revoked" && state?.leader === session,
      paired: Boolean(session.pairBinding),
      browserCount: state?.members.size ?? 1,
      ...(state && { scope: state.scope, baseUrl: state.baseUrl }),
      ...extra,
    });
  }

  broadcastStatus(state) {
    for (const session of state.members) this.sendStatus(session);
  }

  setMode(state, mode) {
    const nextScope = this.activeScopeOf(state, mode);
    const scopeChanged = this.applyScopeEdition(state, nextScope);
    if (state.mode === mode && !scopeChanged) return;
    state.mode = mode;
    this.broadcastStatus(state);
    for (const session of state.members) this.queuePoll(session);
  }

  elect(state) {
    if (this.shutdown.signal.aborted || state.mode === "revoked") return;
    const candidates = [...state.members].filter(session => session.loggedIn && session.ws.readyState === 1);
    candidates.sort((a, b) => Number(DESKTOP_VENDORS.has(b.device.browserVendor))
      - Number(DESKTOP_VENDORS.has(a.device.browserVendor)) || a.connectedAt - b.connectedAt);
    const previous = state.leader;
    const previousMode = state.mode;
    state.leader = candidates[0];
    // If the active Leader has verified a different edition than the cached relay_token,
    // rotate out of the stale token (in memory and on disk) so STATUS_UPDATE, SSE, vault, and upstream follow the new edition.
    let rotatedToken = false;
    if (state.token && state.tokenScope && state.leader?.verifiedScope &&
        state.leader.verifiedScope.edition !== state.tokenScope.edition) {
      rotatedToken = this.clearStaleToken(state, state.leader.verifiedScope);
      if (state.mode === "relay_token") {
        state.nextMint = 0;
        state.mode = "waiting";
      } else {
        state.nextMint = Math.max(state.nextMint, this.now() + 60_000);
      }
    } else if (state.staleVaultPending) {
      if (!state.token) this.clearStaleToken(state, state.scope);
      else this.removeLegacyVaults(state);
    }
    const modeChanged = state.mode !== previousMode;
    const nextScope = this.activeScopeOf(state);
    const scopeChanged = this.applyScopeEdition(state, nextScope);
    if (rotatedToken && !scopeChanged) {
      state.editionEpoch += 1;
    }
    if (previous !== state.leader || scopeChanged || modeChanged) {
      if (previous !== state.leader && previous && state.minting?.leader === previous) {
        this.cancelMintRequest(state, state.minting);
        state.minting = null;
      }
      if (previous !== state.leader && state.leader && !state.token && state.mode !== "leader_proxy") {
        state.nextMint = 0;
      }
      this.broadcastStatus(state);
      if ((previous !== state.leader || modeChanged) && state.mode !== "relay_token") {
        for (const session of state.members) this.queuePoll(session);
      }
    }
    if (!state.token && state.leader && !state.minting && this.now() >= state.nextMint) {
      this.mintToken(state);
    }
  }

  requestPeer(session, binding, type, responseType, fields, { editionAware = false, proxyTarget = null } = {}) {
    const requestId = randomUUID();
    return new Promise(resolve => {
      const finish = value => {
        clearTimeout(timer);
        this.requests.delete(requestId);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), this.upstreamTimeoutMs).unref();
      this.requests.set(requestId, {
        session, state: session.scopeState, generation: session.generation,
        type: responseType, finish, editionAware, proxyTarget,
      });
      if (!this.send(session, type, { requestId, baseUrl: binding.baseUrl, scope: binding.scope, ...fields })) finish(null);
    });
  }

  cancelPeerRequests(session, reason = null) {
    for (const [requestId, request] of this.requests) {
      if (request.session !== session) continue;
      if (request.proxyTarget && request.state.mode !== "revoked") {
        if (this.cancelledProxyTargets.size >= MAX_CANCELLED_PROXY_TARGETS) {
          this.cancelledProxyTargets.delete(this.cancelledProxyTargets.keys().next().value);
        }
        this.cancelledProxyTargets.set(requestId, {
          ...request.proxyTarget, state: request.state, leaderSessionId: session.connectedAt,
          expiresAt: this.now() + CANCELLED_PROXY_TARGET_TTL_MS,
        });
      }
      request.finish(request.editionAware ? reason : null);
    }
  }

  handleCancelledProxyResponse(session, message) {
    const target = this.cancelledProxyTargets.get(message.requestId);
    if (!target) return;
    if (target.expiresAt <= this.now()) {
      this.cancelledProxyTargets.delete(message.requestId);
      return;
    }
    if (target.leaderSessionId !== session.connectedAt) return;
    this.cancelledProxyTargets.delete(message.requestId);
    const { deviceId, browserId, state } = target;
    const status = Number(message.status);
    if (state.mode === "revoked" || !Number.isInteger(status) || status < 200 || status > 599) return;
    if (isRelayRevokedResponse(status, message.body, { isRelayEndpoint: false })) {
      if (this.scopes.get(scopeStateKey(state)) === state) {
        const codes = errorCodesOf(message.body);
        const reason = codes.has("relay_unauthorized") ? "relay_unauthorized"
          : codes.has("invalid_relay_token") ? "invalid_relay_token" : "relay_revoked";
        this.revokeScope(state, { reason });
      }
    } else if (isDeviceRevokedResponse(status, message.body)) {
      this.revokeDevice({ deviceId, browserId, state, reason: "device_revoked" });
    }
  }

  async mintToken(state) {
    const leader = state.leader;
    if (!leader) return;
    const { relayId, machineId } = this.discovery;
    const mintEdition = state.scope.edition;
    const mintEpoch = state.editionEpoch;
    const mintLeaderEpoch = leader.scopeEpoch ?? 0;
    const minting = { leader, edition: mintEdition, epoch: mintEpoch };
    state.minting = minting;
    let shouldPollMembers = false;
    try {
      const response = await this.requestPeer(leader, state, MSG.AUTH_MINT_RELAY_TOKEN, MSG.AUTH_RELAY_TOKEN_GRANTED, {
        method: "POST", path: RELAY_ROUTES.issue,
        body: { relayId, machineId, deviceId: leader.deviceId, title: `${os.hostname()} · PageLens` },
        relayId, machineId,
      });
      if (this.shutdown.signal.aborted || state.mode === "revoked" ||
          state.minting !== minting ||
          state.editionEpoch !== mintEpoch ||
          state.scope.edition !== mintEdition ||
          (leader.scopeEpoch ?? 0) !== mintLeaderEpoch) {
        return;
      }
      const mintStatus = Number(response?.status);
      const innerBody = object(response?.body);
      const mintCodes = new Set([...errorCodesOf(response), ...errorCodesOf(innerBody)]);
      const hasDeviceRevoked = mintCodes.has("device_revoked");
      const relayRevokedCode = mintCodes.has("relay_unauthorized") ? "relay_unauthorized"
        : mintCodes.has("invalid_relay_token") ? "invalid_relay_token"
        : mintCodes.has("relay_revoked") ? "relay_revoked"
        : "";
      const effectiveMintStatus = Number.isFinite(mintStatus) && mintStatus > 0
        ? mintStatus
        : (hasDeviceRevoked ? 410 : (relayRevokedCode ? 403 : 0));
      const probeBody = {
        code: hasDeviceRevoked ? "device_revoked" : (relayRevokedCode || innerBody.code || response?.code),
        error: hasDeviceRevoked ? "device_revoked" : (relayRevokedCode || innerBody.error || response?.error),
        ...(innerBody.data && typeof innerBody.data === "object" ? { data: innerBody.data } : {}),
      };
      if (isRelayRevokedResponse(effectiveMintStatus, probeBody, { isRelayEndpoint: true })) {
        this.revokeScope(state, { reason: relayRevokedCode || "relay_revoked" });
        return;
      }
      if (isDeviceRevokedResponse(effectiveMintStatus, probeBody, { isDeviceEndpoint: false })) {
        this.revokeDevice({ deviceId: leader.deviceId, state, reason: "device_revoked" });
        return;
      }
      const { relayToken, credential } = response ?? {};
      const expiresAt = typeof credential?.expiresAt === "number" ? credential.expiresAt : Date.parse(credential?.expiresAt);
      const claimedScope = normalizeScope(response?.verifiedScope);
      if (leader !== state.leader || leader.scopeState !== state || !leader.loggedIn ||
          typeof relayToken !== "string" || relayToken.length > 512 || !TOKEN.test(relayToken) ||
          !claimedScope || scopeKey(claimedScope) !== scopeKey(state.scope) ||
          [...this.scopes.values()].some(other => other !== state && other.token === relayToken) ||
          credential?.relayId !== relayId || credential?.machineId !== machineId ||
          !Number.isFinite(expiresAt) || expiresAt <= this.now()) throw fail("mint_unavailable");
      leader.verifiedScope = claimedScope;
      leader.scopeEpoch = (leader.scopeEpoch ?? 0) + 1;
      this.store.writeVault(state.vault, { scope: claimedScope, baseUrl: state.baseUrl, relayToken, expiresAt });
      state.staleVaultPending = !this.removeLegacyVaults(state);
      state.relayTaskAuth = false;
      state.token = relayToken;
      state.tokenScope = claimedScope;
      state.expiresAt = expiresAt;
      state.streamFailures = 0;
      state.nextStream = 0;
      state.minting = null;
      shouldPollMembers = true;
      this.setMode(state, "relay_token");
      this.openStream(state);
    } catch {
      if (state.minting === minting && state.mode !== "revoked" &&
          state.editionEpoch === mintEpoch && state.scope.edition === mintEdition) {
        state.nextMint = this.now() + 60_000;
        state.minting = null;
        shouldPollMembers = true;
        this.setMode(state, "leader_proxy");
      }
    } finally {
      if (state.minting === minting) {
        state.minting = null;
        shouldPollMembers = true;
      }
      if (shouldPollMembers && state.mode !== "revoked") {
        for (const session of state.members) this.pollSession(session);
      }
    }
  }

  fallback(state, token) {
    if (state.token !== token || state.mode !== "relay_token") return;
    this.pauseIdleStream(state);
    const staleEdition = state.tokenScope?.edition ?? null;
    state.token = null;
    state.tokenScope = null;
    state.expiresAt = 0;
    state.nextMint = Math.max(state.nextMint ?? 0, this.now() + 60_000);
    this.deleteScopeVaults(state, staleEdition);
    this.setMode(state, "leader_proxy");
    for (const session of state.members) this.pollSession(session);
  }

  tick() {
    if (this.shutdown.signal.aborted) return;
    if (this.pendingUnregisterRetry || fs.existsSync(path.join(this.dir, PENDING_UNREGISTERS_FILE))) {
      try {
        this.drainPendingUnregisters();
      } catch {}
    }
    const now = this.now();
    if (now >= this.nextDeviceVaultRetry) this.persistPendingDevices();
    for (const [key, state] of [...this.scopes.entries()]) {
      if (state.mode === "revoked") {
        if (state.staleVaultPending && this.deleteScopeVaults(state) && state.members.size === 0) {
          this.scopes.delete(key);
        }
        continue;
      }
      if (state.staleVaultPending) {
        if (!state.token) this.clearStaleToken(state, state.scope);
        else this.removeLegacyVaults(state);
      }
      if (state.token && state.expiresAt <= now) {
        this.pauseIdleStream(state);
        state.token = null;
        state.tokenScope = null;
        state.expiresAt = 0;
        state.nextMint = 0;
        this.setMode(state, "waiting");
      }
      this.elect(state);
      if (state.mode === "relay_token" && state.members.size > 0 && !state.stream && now >= state.nextStream) {
        this.openStream(state);
      }
      for (const [taskId, deadline] of state.cancelled) {
        if (deadline <= now) state.cancelled.delete(taskId);
      }
    }
    for (const session of this.sessions) {
      if (!session.deviceId) continue;
      if (session.lease?.expiresAt <= now) {
        this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId });
        session.lease = null;
        this.queuePoll(session);
      } else if (session.lease?.nextHeartbeat <= now && session.ws.readyState === 1 && !session.awaitingPong) {
        void this.renewTaskLease(session);
      }
      if (now >= session.nextPing && session.ws.readyState === 1) {
        if (session.awaitingPong) {
          session.ws.destroy();
          continue;
        }
        session.awaitingPong = true;
        session.nextPing = now + 25_000;
        session.ws.ping();
      }
      if (now >= session.nextPoll) this.pollSession(session);
    }
  }

  async renewTaskLease(session) {
    const { lease, scopeState: state, generation, deviceId } = session;
    if (!lease || !state || lease.renewing || state.mode === "revoked" ||
        (lease.edition && state.scope?.edition && lease.edition !== state.scope.edition)) return;
    const epoch = state.editionEpoch;
    lease.renewing = true;
    try {
      const response = await this.upstream(state, "heartbeat", {
        deviceId, leaseToken: lease.leaseToken,
      }, lease.taskId, { expectedEdition: lease.edition, session });
      if (!this.sessions.has(session) || session.scopeState !== state || session.generation !== generation ||
          state.editionEpoch !== epoch || session.lease !== lease || lease.expiresAt <= this.now()) return;
      if (isDeviceRevokedResponse(response.status, response.body, { isDeviceEndpoint: true })) {
        this.revokeDevice({ deviceId, state, reason: deviceRevokedReason(response.body) });
        return;
      }
      const codes = errorCodesOf(response.body);
      if ((response.status === 409 && codes.has("lease_mismatch")) ||
          (response.status === 404 && codes.has("task_not_found"))) {
        this.send(session, MSG.TASK_CANCEL, { taskId: lease.taskId });
        session.lease = null;
        this.queuePoll(session);
        return;
      }
      const task = response.body?.task;
      const deadline = Date.parse(task?.leaseExpiresAt);
      if (response.status === 200 && response.body?.ok === true && task?.taskId === lease.taskId &&
          task.status === "claimed" && Number.isFinite(deadline) && deadline > lease.expiresAt) {
        lease.expiresAt = deadline;
        lease.nextHeartbeat = this.now() + 45_000;
      }
    } catch {
      // A transport failure never extends the local deadline or replays the task.
    } finally {
      lease.renewing = false;
      if (lease.nextHeartbeat <= this.now()) lease.nextHeartbeat = this.now() + 10_000;
    }
  }

  async openStream(state) {
    if (state.stream || this.shutdown.signal.aborted || state.mode !== "relay_token" || state.members.size === 0) return;
    const stream = new AbortController();
    state.stream = stream;
    const token = state.token;
    const resetDeadline = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => stream.abort(), SSE_IDLE_MS).unref();
    };
    let deadline = setTimeout(() => stream.abort(), this.upstreamTimeoutMs).unref();
    const current = () => state.token === token && state.mode === "relay_token" &&
      state.members.size > 0 && !stream.signal.aborted;
    let response = null;
    let retryAfterMs = 0;
    try {
      const streamSignals = [this.shutdown.signal, stream.signal];
      if (state.upstreamAbort?.signal) streamSignals.push(state.upstreamAbort.signal);
      response = await this.fetch(state.baseUrl + RELAY_ROUTES.stream, {
        method: "GET", redirect: "manual", credentials: "omit", cache: "no-store",
        headers: { accept: "text/event-stream", authorization: `Bearer ${token}` },
        signal: AbortSignal.any(streamSignals),
      });
      if (!current()) return;
      const rawRetry = response.headers.get("retry-after");
      if (rawRetry != null) {
        const parsed = Number.isFinite(Number(rawRetry))
          ? Number(rawRetry) * 1000
          : Date.parse(rawRetry) - this.now();
        if (Number.isFinite(parsed) && parsed > 0) retryAfterMs = Math.min(parsed, 600_000);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !/^text\/event-stream(?:\s*;|$)/iu.test(contentType)) {
        const body = await readSized(response.body, HTTP_BODY_LIMIT).then(parseObject).catch(() => {
          void response?.body?.cancel?.().catch(() => {});
          return null;
        });
        if (state.token !== token || state.mode === "revoked" || stream.signal.aborted || this.shutdown.signal.aborted) return;
        if (isRelayRevokedResponse(response.status, body, { isRelayEndpoint: true })) {
          const codes = errorCodesOf(body);
          const reason = codes.has("relay_unauthorized") ? "relay_unauthorized"
            : codes.has("invalid_relay_token") ? "invalid_relay_token"
            : response.status === 401 && body === null ? "relay_unauthorized"
            : "relay_revoked";
          this.revokeScope(state, { reason });
        } else if (gatewayRejected(response.status, body, { isRelayEndpoint: true })) {
          this.fallback(state, token);
        }
        return;
      }
      if (!response.body) return;
      resetDeadline();
      await readEvents(response.body, () => {
        state.streamFailures = 0;
        resetDeadline();
      }, (name, value) => {
        if (current()) this.streamEvent(state, name, value);
      });
    } catch {
      // A failed SSE transport reconnects with exponential backoff while scoped polling continues.
    } finally {
      clearTimeout(deadline);
      stream.abort();
      void response?.body?.cancel?.().catch(() => {});
      if (state.stream === stream) {
        state.stream = null;
        if (state.mode === "revoked") {
          state.nextStream = Infinity;
        } else if (state.members.size === 0) {
          state.nextStream = 0;
          state.streamFailures = 0;
        } else {
          const attempt = state.streamFailures ?? 0;
          const baseDelay = Math.min(SSE_BACKOFF_MAX_MS, SSE_BACKOFF_BASE_MS * (2 ** Math.min(attempt, 5)));
          const jitterFactor = 1 + ((Math.random() * 2) - 1) * SSE_BACKOFF_JITTER;
          const backoffMs = Math.max(250, Math.round(Math.min(SSE_BACKOFF_MAX_MS, baseDelay * jitterFactor)));
          state.streamFailures = Math.min(attempt + 1, 10);
          state.nextStream = this.now() + Math.max(backoffMs, retryAfterMs);
        }
      }
    }
  }

  streamEvent(state, name, data) {
    if (data.relayId != null && data.relayId !== this.discovery.relayId) return;
    const target = text(data.targetDeviceId);
    if (name === "relay.revoked") {
      this.revokeScope(state, { reason: text(data.reason) || "relay_revoked" });
    } else if (name === "device.revoked") {
      const deviceId = text(data.deviceId ?? data.targetDeviceId ?? data.device_id);
      const browserId = text(data.browserId ?? data.browser_id);
      const reason = text(data.reason) || "device_revoked";
      if (deviceId || browserId) {
        this.revokeDevice({ deviceId, browserId, state, reason });
      }
    } else if (name === "task.available") {
      for (const session of state.members) {
        if (!target || session.deviceId === target) {
          this.queuePoll(session);
          this.pollSession(session);
        }
      }
    } else if (name === "task.cancelled") {
      const taskId = text(data.taskId);
      if (!taskId) return;
      if (state.cancelled.size >= 1_000) state.cancelled.delete(state.cancelled.keys().next().value);
      state.cancelled.set(taskId, this.now() + 10 * 60_000);
      for (const session of state.members) {
        if ((!target || session.deviceId === target) && session.lease?.taskId === taskId) {
          this.send(session, MSG.TASK_CANCEL, { taskId });
          session.lease = null;
          this.queuePoll(session);
        }
      }
    }
  }

  persistPendingDevices() {
    this.nextDeviceVaultRetry = Infinity;
    if (!this.store.devicesNeedSave) return;
    try {
      this.store.saveDevices();
    } catch {
      this.nextDeviceVaultRetry = this.now() + DEVICE_VAULT_RETRY_MS;
    }
  }

  revokeScope(state, { reason = "relay_revoked", replyTo = null } = {}) {
    if (!state || (state.mode === "revoked" && state.upstreamAbort.signal.aborted)) return;
    const targetKey = scopeStateKey(state);
    const staleEdition = state.tokenScope?.edition ?? null;
    const minting = state.minting;
    state.mode = "revoked";
    state.token = null;
    state.tokenScope = null;
    state.expiresAt = 0;
    state.minting = null;
    state.leader = null;
    state.nextStream = Infinity;
    state.streamFailures = 0;
    state.upstreamAbort?.abort("relay_revoked");
    state.stream?.abort();
    state.stream = null;
    this.cancelMintRequest(state, minting);
    this.deleteScopeVaults(state, staleEdition);
    const vaultCleared = !state.staleVaultPending;

    const sessions = new Set(state.members);
    for (const session of this.activeByDeviceId.values()) {
      if (this.sessionBelongsToScope(session, targetKey)) sessions.add(session);
    }
    const onlineDeviceIds = new Set();
    for (const session of sessions) {
      onlineDeviceIds.add(session.deviceId);
      session.upstreamAbort?.abort(reason);
      this.cancelPeerRequests(session);
      if (session.lease) {
        this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId, reason });
        session.lease = null;
      }
      session.pollAgain = false;
      session.nextPoll = Infinity;
      session.generation = (session.generation ?? 0) + 1;
      this.send(session, MSG.RELAY_REVOKED, { relayId: this.discovery.relayId, reason, scope: state.scope });
      this.sendStatus(session, { mode: "revoked", isAuthLeader: false });
      if (replyTo && replyTo.session === session && replyTo.requestId) {
        this.send(session, MSG.UPSTREAM_RESPONSE, {
          requestId: replyTo.requestId,
          status: 200,
          ok: true,
          vaultCleared,
          body: { ok: true, vaultCleared },
        });
      }
      state.members.delete(session);
      session.scopeState = null;
      session.loggedIn = false;
      session.verifiedScope = null;
      if (this.activeByDeviceId.get(session.deviceId) === session) {
        this.activeByDeviceId.delete(session.deviceId);
      }
      this.sessions.delete(session);
      this.closeSessionNow(session, 1000, "relay_revoked");
    }

    const current = this.store.devices;
    const credentials = { ...current.credentials };
    const grants = { ...current.grants };
    let pendingDeviceRevocations = this.prunePendingRevocations(current.pendingDeviceRevocations);
    const revokedDeviceIds = { ...current.revokedDeviceIds };
    const revokedAt = this.now();
    let devicesChanged = false;
    for (const [deviceId, record] of Object.entries(current.credentials)) {
      if (onlineDeviceIds.has(deviceId)) {
        delete pendingDeviceRevocations[deviceId];
      } else {
        if (this.activeByDeviceId.has(deviceId) || this.credentialScopeKey(deviceId, record) !== targetKey) continue;
        pendingDeviceRevocations = this.addPendingRevocation(pendingDeviceRevocations, deviceId, {
          browserToken: record.browserToken, extensionId: record.extensionId, reason, revokedAt, scopeKey: targetKey,
        });
      }
      delete credentials[deviceId];
      revokedDeviceIds[deviceId] = revokedAt;
      this.lastScopeByDeviceId.delete(deviceId);
      devicesChanged = true;
    }
    for (const [digest, grant] of Object.entries(grants)) {
      if (grant?.scope && grant?.baseUrl && scopeStateKey(grant) === targetKey) {
        delete grants[digest];
        devicesChanged = true;
      }
    }

    if (devicesChanged) {
      this.store.devices = this.store.boundDeviceRevocations({
        ...current, credentials, grants, pendingDeviceRevocations, revokedDeviceIds,
      });
      this.store.devicesNeedSave = true;
    }
    if (devicesChanged) this.persistPendingDevices();
    if (!state.staleVaultPending && this.scopes.get(targetKey) === state) this.scopes.delete(targetKey);
  }

  sessionBelongsToScope(session, targetKey) {
    if (!session || !targetKey) return false;
    if (session.scopeState) return scopeStateKey(session.scopeState) === targetKey;
    const record = session.deviceId ? this.store.devices.credentials[session.deviceId] : null;
    if (!record) return false;
    if (!record.nativeBootstrap && record.scope && record.baseUrl) {
      return scopeStateKey({ scope: record.scope, baseUrl: record.baseUrl }) === targetKey;
    }
    if (record.nativeBootstrap) {
      const knownKey = this.lastScopeByDeviceId.get(session.deviceId) ?? record.lastScopeKey ?? null;
      return knownKey === targetKey;
    }
    return false;
  }

  findMemberForRevocation(state, deviceId, browserId) {
    const targetKey = state ? scopeStateKey(state) : null;
    const matchesTarget = (session) => {
      if (deviceId) {
        if (session.deviceId !== deviceId) return false;
        const sessionBrowserId = text(session.browserId);
        if (browserId && sessionBrowserId && sessionBrowserId !== browserId) return false;
        return true;
      }
      if (browserId) {
        const sessionBrowserId = text(session.browserId);
        return sessionBrowserId ? sessionBrowserId === browserId : (session.deviceId === browserId || session.instanceId === browserId);
      }
      return false;
    };
    const primary = state ? state.members : this.sessions;
    for (const session of primary) {
      if (matchesTarget(session)) return session;
    }
    if (state && targetKey) {
      for (const session of this.sessions) {
        if (session.scopeState != null) continue;
        if (matchesTarget(session) && this.sessionBelongsToScope(session, targetKey)) {
          return session;
        }
      }
    }
    return null;
  }

  revokeDevice({ deviceId = "", browserId = "", state = null, reason = "device_revoked" } = {}) {
    const cleanDeviceId = text(deviceId);
    const cleanBrowserId = text(browserId);
    const cleanReason = text(reason) || "device_revoked";
    if (!cleanDeviceId && !cleanBrowserId) return { revoked: false };

    const session = this.findMemberForRevocation(state, cleanDeviceId, cleanBrowserId);
    if (session) {
      const targetState = state ?? session.scopeState;
      const resolvedDeviceId = session.deviceId;
      const resolvedBrowserId = cleanBrowserId || resolvedDeviceId;
      session.upstreamAbort?.abort(cleanReason || "device_revoked");
      this.cancelPeerRequests(session);
      if (session.lease) {
        this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId, reason: cleanReason });
        session.lease = null;
      }
      session.pollAgain = false;
      session.nextPoll = Infinity;
      session.generation = (session.generation ?? 0) + 1;
      this.send(session, MSG.DEVICE_REVOKED, {
        deviceId: resolvedDeviceId,
        browserId: resolvedBrowserId,
        relayId: this.discovery.relayId,
        reason: cleanReason,
      });

      const current = this.store.devices;
      const nextCredentials = { ...current.credentials };
      delete nextCredentials[resolvedDeviceId];
      const nextPending = this.prunePendingRevocations(current.pendingDeviceRevocations);
      delete nextPending[resolvedDeviceId];
      this.store.saveDevices({
        ...current,
        credentials: nextCredentials,
        pendingDeviceRevocations: nextPending,
        revokedDeviceIds: { ...current.revokedDeviceIds, [resolvedDeviceId]: this.now() },
      });
      this.lastScopeByDeviceId.delete(resolvedDeviceId);

      if (this.activeByDeviceId.get(resolvedDeviceId) === session) {
        this.activeByDeviceId.delete(resolvedDeviceId);
      }
      this.sessions.delete(session);
      session.scopeState = null;
      session.loggedIn = false;
      session.verifiedScope = null;
      targetState?.members.delete(session);
      this.scheduleSessionClose(session, 1000, "device_revoked");

      let vaultCleared = false;
      if (targetState) {
        if (targetState.members.size > 0) {
          this.elect(targetState);
          this.broadcastStatus(targetState);
        } else {
          vaultCleared = this.handleScopeBecameEmpty(targetState, { clearVaultIfNoSiblings: true });
        }
      }
      return { revoked: true, online: true, deviceId: resolvedDeviceId, vaultCleared };
    }

    // Cross-scope and online-session guard: never fall back to offline deletion for an active device.
    const targetDeviceId = cleanDeviceId || cleanBrowserId;
    if (this.activeByDeviceId.has(targetDeviceId)) {
      return { revoked: false };
    }

    const current = this.store.devices;
    const record = current.credentials[targetDeviceId];
    if (!record) return { revoked: false };

    if (state) {
      const targetKey = scopeStateKey(state);
      if (!record.nativeBootstrap && record.scope && record.baseUrl) {
        if (scopeStateKey({ scope: record.scope, baseUrl: record.baseUrl }) !== targetKey) {
          return { revoked: false };
        }
      } else if (record.nativeBootstrap) {
        const knownKey = this.lastScopeByDeviceId.get(targetDeviceId) ?? record.lastScopeKey ?? null;
        if (knownKey && knownKey !== targetKey) {
          return { revoked: false };
        }
      }
    }

    const knownOfflineKey = !record.nativeBootstrap && record.scope && record.baseUrl
      ? scopeStateKey({ scope: record.scope, baseUrl: record.baseUrl })
      : (this.lastScopeByDeviceId.get(targetDeviceId) ?? record.lastScopeKey ?? null);
    const nextCredentials = { ...current.credentials };
    delete nextCredentials[targetDeviceId];
    const nextPending = this.addPendingRevocation(current.pendingDeviceRevocations, targetDeviceId, {
      browserToken: record.browserToken,
      extensionId: record.extensionId,
      reason: cleanReason,
      revokedAt: this.now(),
      ...(cleanBrowserId ? { browserId: cleanBrowserId } : {}),
      ...(knownOfflineKey ? { scopeKey: knownOfflineKey } : {}),
    });
    this.store.saveDevices({
      ...current,
      credentials: nextCredentials,
      pendingDeviceRevocations: nextPending,
      revokedDeviceIds: { ...current.revokedDeviceIds, [targetDeviceId]: this.now() },
    });
    this.lastScopeByDeviceId.delete(targetDeviceId);

    const affectedState = state ?? (knownOfflineKey ? this.scopes.get(knownOfflineKey) ?? null : null);
    let vaultCleared = false;
    if (affectedState && affectedState.members.size === 0) {
      vaultCleared = this.handleScopeBecameEmpty(affectedState, { clearVaultIfNoSiblings: true });
    }
    return { revoked: true, online: false, deviceId: targetDeviceId, vaultCleared };
  }

  unregisterDeviceSession(session, message) {
    if (message.deviceId != null) {
      const requestedId = text(message.deviceId);
      if (!requestedId || requestedId !== session.deviceId) {
        throw fail("forbidden_device_target", 403);
      }
    }
    const clearVaultIfLast = message.clearVaultIfLast !== false;
    const deviceId = session.deviceId;
    const current = this.store.devices;
    const record = current.credentials[deviceId] ?? null;
    let state = session.scopeState;
    if (!state && record) {
      if (!record.nativeBootstrap && record.scope && record.baseUrl) {
        state = this.scopes.get(scopeStateKey({ scope: record.scope, baseUrl: record.baseUrl })) ?? null;
      } else if (record.nativeBootstrap) {
        const knownKey = this.lastScopeByDeviceId.get(deviceId) ?? record.lastScopeKey ?? null;
        if (knownKey) state = this.scopes.get(knownKey) ?? null;
      }
    }
    session.upstreamAbort?.abort("device_unregistered");
    this.cancelPeerRequests(session);
    if (session.lease) {
      this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId, reason: "device_unregistered" });
      session.lease = null;
    }
    session.pollAgain = false;
    session.nextPoll = Infinity;
    session.generation = (session.generation ?? 0) + 1;

    const nextCredentials = { ...current.credentials };
    delete nextCredentials[deviceId];
    const nextPending = this.prunePendingRevocations(current.pendingDeviceRevocations);
    delete nextPending[deviceId];
    this.store.saveDevices({ ...current, credentials: nextCredentials, pendingDeviceRevocations: nextPending });
    this.lastScopeByDeviceId.delete(deviceId);

    if (this.activeByDeviceId.get(deviceId) === session) {
      this.activeByDeviceId.delete(deviceId);
    }
    this.sessions.delete(session);
    session.scopeState = null;
    session.loggedIn = false;
    session.verifiedScope = null;
    state?.members.delete(session);

    let vaultCleared = false;
    let remainingSiblings = 0;
    if (state) {
      remainingSiblings = this.countRemainingSiblings(state);
      if (state.members.size > 0) {
        this.elect(state);
        this.broadcastStatus(state);
      } else {
        vaultCleared = this.handleScopeBecameEmpty(state, {
          clearVaultIfNoSiblings: clearVaultIfLast,
          remainingSiblings,
        });
      }
    } else if (clearVaultIfLast && Object.keys(nextCredentials).length === 0) {
      for (const orphan of [...this.scopes.values()]) {
        if (orphan.members.size === 0) {
          if (this.handleScopeBecameEmpty(orphan, { clearVaultIfNoSiblings: true, remainingSiblings: 0 })) {
            vaultCleared = true;
          }
        }
      }
    }

    const requestId = text(message.requestId);
    if (requestId) {
      this.send(session, MSG.UPSTREAM_RESPONSE, {
        requestId,
        status: 200,
        ok: true,
        unregistered: true,
        vaultCleared,
        remainingSiblings,
        body: { ok: true, unregistered: true, vaultCleared, remainingSiblings },
      });
    }
    this.scheduleSessionClose(session, 1000, "device_unregistered");
  }

  revokeLocalSession(session, message) {
    const state = session.scopeState;
    if (!state || state.leader !== session || session.loggedIn !== true || state.mode === "revoked") {
      throw fail("leader_required", 403);
    }
    if (message.scope != null) {
      const requested = normalizeScope(message.scope);
      if (!requested || scopeKey(requested) !== scopeKey(state.scope)) {
        throw fail("scope_mismatch", 403);
      }
    }
    if (message.baseUrl != null) {
      const requestedUrl = baseUrlOf(message.baseUrl);
      if (!requestedUrl || requestedUrl !== state.baseUrl) {
        throw fail("scope_mismatch", 403);
      }
    }
    const requestId = text(message.requestId);
    this.revokeScope(state, {
      reason: text(message.reason) || "local_revoked",
      ...(requestId ? { replyTo: { session, requestId } } : {}),
    });
  }

  withPendingUnregisterLock(operation) {
    let release;
    try {
      release = acquireLock(path.join(this.dir, PENDING_UNREGISTERS_LOCK));
    } catch (error) {
      if (error.code === "relay_already_running" || error.code === "invalid_relay_lock") {
        return false;
      }
      throw error;
    }
    try {
      operation();
      return true;
    } finally {
      release();
    }
  }

  drainPendingUnregisters() {
    const candidates = fs.readdirSync(this.dir).sort().filter(name => PENDING_UNREGISTERS_DRAINING.test(name))
      .map(name => path.join(this.dir, name));
    let pendingRetry = false;
    const queueFile = path.join(this.dir, PENDING_UNREGISTERS_FILE);
    if (fs.existsSync(queueFile)) {
      this.withPendingUnregisterLock(() => {
        const stat = fs.lstatSync(queueFile, { throwIfNoEntry: false });
        if (!stat) return;
        verifyPrivateStat(stat, 0o600);
        if (!stat.isFile() || stat.size > PENDING_UNREGISTERS_LIMIT) throw fail("unsafe_private_storage");
        const drainingFile = path.join(this.dir, `relay-pending-unregisters.${randomUUID()}.draining`);
        fs.renameSync(queueFile, drainingFile);
        candidates.push(drainingFile);
      });
    }
    for (const file of candidates) {
      try {
        const retry = [];
        for (const entry of readPendingUnregisters(file)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          try {
            this.executeUnregisterDevice(entry, { requireRunning: false });
          } catch (error) {
            if (!INVALID_UNREGISTER_CODES.has(error.code)) retry.push(entry);
          }
        }
        if (retry.length === 0) {
          fs.rmSync(file, { force: true });
          continue;
        }
        // Keep the draining file until the retry queue commits, including if the host is enqueuing.
        writePrivate(file, JSON.stringify(retry));
        const requeued = this.withPendingUnregisterLock(() => {
          const entries = new Map();
          for (const entry of [...retry, ...readPendingUnregisters(queueFile)]) {
            const key = JSON.stringify([entry?.extensionId, entry?.deviceId, entry?.proof, entry?.browserToken]);
            entries.set(key, entry);
          }
          const merged = JSON.stringify([...entries.values()]);
          if (Buffer.byteLength(merged) > PENDING_UNREGISTERS_LIMIT) throw fail("pending_queue_full");
          writePrivate(queueFile, merged);
          fs.rmSync(file, { force: true });
        });
        if (!requeued) pendingRetry = true;
      } catch {
        pendingRetry = true;
      }
    }
    this.pendingUnregisterRetry = pendingRetry;
  }

  unregisterDeviceControl(body = {}) {
    return this.executeUnregisterDevice(body, { requireRunning: true });
  }

  executeUnregisterDevice(body = {}, { requireRunning = true } = {}) {
    if (requireRunning) this.assertRunning();
    if (!this.extensionAllowed(body.extensionId)) throw fail("invalid_extension", 403);
    const deviceId = text(body.deviceId);
    if (!DEVICE_ID.test(deviceId)) throw fail("invalid_device_id", 400);
    const clearVaultIfLast = body.clearVaultIfLast !== false;

    const current = this.store.devices;
    const session = this.activeByDeviceId.get(deviceId) ?? null;
    const record = current.credentials[deviceId] ?? null;
    const pendingMap = this.prunePendingRevocations(current.pendingDeviceRevocations);
    const pending = pendingMap[deviceId] ?? null;

    if ((session && session.extensionId !== body.extensionId) ||
        (record && record.extensionId !== body.extensionId) ||
        (pending && pending.extensionId !== body.extensionId)) {
      throw fail("forbidden_extension", 403);
    }

    const expectedSecret = record?.browserToken ?? pending?.browserToken ?? session?.browserToken;
    if (session || record || pending) {
      if (!verifyDeviceUnregisterProof(expectedSecret, deviceId, body)) throw fail("device_auth_required", 403);
    } else {
      const hasProofInput = (typeof body.proof === "string" && HEX_SHA256.test(body.proof.trim())) ||
        (typeof body.browserToken === "string" && body.browserToken.trim().length > 0);
      if (!hasProofInput) throw fail("device_auth_required", 403);
    }

    if (!session && !record && !pending) {
      return { ok: true, unregistered: false, alreadyAbsent: true, deviceId, vaultCleared: false, remainingSiblings: 0 };
    }

    const targetKey = this.credentialScopeKey(deviceId, record);
    const state = session?.scopeState ?? this.scopes.get(targetKey) ?? null;
    const nextCredentials = { ...current.credentials };
    delete nextCredentials[deviceId];
    delete pendingMap[deviceId];

    const remainingSiblings = state ? this.countRemainingSiblings(state, deviceId) : 0;
    let vaultsToClear = [];
    if (clearVaultIfLast && remainingSiblings === 0) {
      if (state) vaultsToClear = [state];
      else if (Object.keys(nextCredentials).length === 0) {
        vaultsToClear = [...this.scopes.values()].filter(scope => scope.members.size === 0);
      }
    }
    // Retain the credential and its verified scope until any last-device vault cleanup has committed.
    for (const scope of vaultsToClear) {
      if (!this.deleteScopeVaults(scope, scope.tokenScope?.edition)) throw fail("unregister_vault_unavailable", 503);
    }
    this.store.saveDevices({ ...current, credentials: nextCredentials, pendingDeviceRevocations: pendingMap });
    this.lastScopeByDeviceId.delete(deviceId);

    if (session) {
      session.upstreamAbort?.abort("device_unregistered");
      this.cancelPeerRequests(session);
      if (session.lease) {
        this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId, reason: "device_unregistered" });
        session.lease = null;
      }
      session.pollAgain = false;
      session.nextPoll = Infinity;
      session.generation = (session.generation ?? 0) + 1;
      this.send(session, MSG.DEVICE_REVOKED, {
        deviceId,
        browserId: deviceId,
        relayId: this.discovery.relayId,
        reason: "device_unregistered",
      });
      this.activeByDeviceId.delete(deviceId);
      this.sessions.delete(session);
      session.scopeState = null;
      session.loggedIn = false;
      session.verifiedScope = null;
      state?.members.delete(session);
      this.scheduleSessionClose(session, 1000, "device_unregistered");
    }

    for (const scope of vaultsToClear) {
      this.handleScopeBecameEmpty(scope, { remainingSiblings: 0, vaultAlreadyCleared: true });
    }
    if (state?.members.size > 0) {
      this.elect(state);
      this.broadcastStatus(state);
    } else if (state && !vaultsToClear.includes(state)) {
      this.handleScopeBecameEmpty(state, { clearVaultIfNoSiblings: false });
    }

    return { ok: true, unregistered: true, deviceId, vaultCleared: vaultsToClear.length > 0, remainingSiblings };
  }

  revokeLocalControl(body = {}) {
    this.assertRunning();
    const deviceId = text(body.deviceId);
    const record = DEVICE_ID.test(deviceId) ? this.store.devices.credentials[deviceId] : null;
    if (!record || !this.extensionAllowed(body.extensionId) || record.extensionId !== body.extensionId ||
        !verifyDeviceRevokeProof(record.browserToken, deviceId, body)) {
      throw fail("device_auth_required", 403);
    }

    const session = this.activeByDeviceId.get(deviceId);
    const targetKey = session?.scopeState ? scopeStateKey(session.scopeState) : this.credentialScopeKey(deviceId, record);
    let binding = null;
    if (body.scope != null || body.baseUrl != null) {
      binding = enrollment(body);
      if (scopeStateKey(binding) !== targetKey) throw fail("leader_required", 403);
    }

    const reason = text(body.reason) || "local_revoked";
    let state = targetKey ? this.scopes.get(targetKey) : null;
    const isLeader = state && session && state.leader === session && session.loggedIn === true &&
      session.verifiedScope && session.ws.readyState === 1 && !session.closing;
    if (targetKey && !isLeader && this.hasHealthySiblingCredentials(targetKey, deviceId)) {
      throw fail("leader_required", 403);
    }
    if (!state && targetKey) {
      binding ??= record.scope && record.baseUrl ? record : Object.values(this.store.devices.grants)
        .find(grant => grant?.scope && grant?.baseUrl && scopeStateKey(grant) === targetKey);
      if (binding) state = this.scopeFor(binding);
    }
    if (state) {
      this.revokeScope(state, { reason });
      return { ok: true, revoked: true, vaultCleared: !state.staleVaultPending };
    }
    const result = this.revokeDevice({ deviceId, reason });
    return { ok: true, revoked: result.revoked, vaultCleared: result.vaultCleared ?? false };
  }

  async upstream(state, operation, body, taskId, {
    expectedEdition = null, session = null, reqEpoch = null, reqEdition = null, deferSelfDemote = false,
  } = {}) {
    const revoked = () => ({ status: 403, body: { ok: false, code: "relay_revoked" } });
    const leaseMismatch = () => ({ status: 403, body: { ok: false, code: "invalid_task_lease" } });
    if (state.mode === "revoked") return revoked();
    const isFlowOp = FLOW_OPERATIONS.has(operation);
    const capturedEpoch = reqEpoch ?? state.editionEpoch;
    const capturedEdition = reqEdition ?? state.scope?.edition ?? null;
    const guardFlowResponse = (res) => {
      if (!isFlowOp || !res) return res;
      if (isDeviceRevokedResponse(res.status, res.body) ||
          isRelayRevokedResponse(res.status, res.body, { isRelayEndpoint: false })) return res;
      const editionUnavailable = state.editionEpoch !== capturedEpoch || state.editionProbes.size > 0;
      if (res.body?.code === "edition_changed" || (res.body?.code === "leader_unavailable" && editionUnavailable)) {
        return staleEditionReply();
      }
      const is2xx = Number.isInteger(res.status) && res.status >= 200 && res.status < 300;
      if (!is2xx) return res;
      const verifiedEdition = res.verifiedScope?.edition ?? null;
      if (res.staleEdition === true ||
          state.editionEpoch !== capturedEpoch ||
          (capturedEdition != null && state.scope?.edition !== capturedEdition) ||
          (verifiedEdition != null && capturedEdition != null && verifiedEdition !== capturedEdition)) {
        return staleEditionReply();
      }
      return res;
    };
    const token = state.token;
    if (state.mode === "relay_token" && token) {
      const tokenScope = state.tokenScope ?? state.scope;
      if (expectedEdition && tokenScope?.edition !== expectedEdition) return leaseMismatch();
      const route = operation === "report" || operation === "heartbeat"
        ? RELAY_ROUTES[operation](taskId)
        : (RELAY_ROUTES[operation] ?? (FLOW_OPERATIONS.has(operation) ? `/api/pagelens/relays/flows/${operation}` : ""));
      const response = await this.directRequest(state, route, token, body, { session });
      if (state.mode === "revoked") return revoked();
      if (state.token === token && isRelayRevokedResponse(response.status, response.body, { isRelayEndpoint: false })) {
        const codes = errorCodesOf(response.body);
        const reason = codes.has("relay_unauthorized") ? "relay_unauthorized"
          : codes.has("invalid_relay_token") ? "invalid_relay_token"
          : "relay_revoked";
        this.revokeScope(state, { reason });
        return revoked();
      }
      if (isDeviceRevokedResponse(response.status, response.body, { isDeviceEndpoint: true })) {
        return { ...response, verifiedScope: tokenScope };
      }
      if (state.token !== token || !response.gatewayRejected) {
        return guardFlowResponse({ ...response, verifiedScope: tokenScope });
      }
      this.fallback(state, token);
    }
    const route = operation === "poll" ? FLOW_TASK_ROUTES.poll
      : operation === "report" || operation === "heartbeat" ? FLOW_TASK_ROUTES[operation](taskId) : `/api/pagelens/flows/${operation}`;
    const request = {
      method: "POST",
      path: route,
      body: { ...body, relayMode: "loopback" },
      ...(state.relayTaskAuth ? { relayTaskAuth: true } : {}),
      ...(expectedEdition ? { exactEdition: true, scope: { ...state.scope, edition: expectedEdition } } : {}),
    };
    const first = state.leader;
    if (first) {
      if (expectedEdition && first.verifiedScope?.edition && first.verifiedScope.edition !== expectedEdition) {
        return leaseMismatch();
      }
      const response = await this.proxyRequest(state, first, request, { expectedEdition, editionAware: isFlowOp });
      if (state.mode === "revoked") return revoked();
      if (response && !isLeaderSessionAuthError(response.status, response.body)) return guardFlowResponse(response);
      if (deferSelfDemote && response && session && first === session && !first.pairBinding && first.scopeState === state) {
        return { ...guardFlowResponse(response), demoteSelfOnReply: true };
      }
      if (response && first.scopeState === state) {
        this.attachScope(first, first.pairBinding ? state : null, false);
      }
      if (state.leader && state.leader !== first) {
        if (expectedEdition && state.leader.verifiedScope?.edition && state.leader.verifiedScope.edition !== expectedEdition) {
          return leaseMismatch();
        }
        const retried = await this.proxyRequest(state, state.leader, request, { expectedEdition, editionAware: isFlowOp });
        if (state.mode === "revoked") return revoked();
        if (retried) return guardFlowResponse(retried);
      }
      if (response) return guardFlowResponse(response);
    }
    if (isFlowOp && (state.editionEpoch !== capturedEpoch || state.editionProbes.size > 0)) return staleEditionReply();
    return { status: 503, body: { ok: false, code: "leader_unavailable" } };
  }

  async directRequest(state, route, token, body, { session = null } = {}) {
    const headers = { accept: "application/json", "content-type": RELAY_CONTENT_TYPE };
    if (this.bearerOnly) {
      headers.authorization = `Bearer ${token}`;
      headers["content-type"] = "application/json";
    }
    const signals = [this.shutdown.signal, AbortSignal.timeout(this.upstreamTimeoutMs)];
    if (state?.upstreamAbort?.signal) signals.push(state.upstreamAbort.signal);
    if (session?.upstreamAbort?.signal) signals.push(session.upstreamAbort.signal);
    try {
      const response = await this.fetch(state.baseUrl + route, {
        method: "POST", redirect: "manual", credentials: "omit", cache: "no-store", headers,
        body: this.bearerOnly ? JSON.stringify(body) : encodeRelayFrame(token, body),
        signal: AbortSignal.any(signals),
      });
      let json = null;
      try {
        json = cookieFree(parseObject(await readSized(response.body, MAX_FRAME_BYTES)));
      } catch {
        void response?.body?.cancel?.().catch(() => {});
      }
      if (this.shutdown.signal.aborted || state?.upstreamAbort?.signal?.aborted || session?.upstreamAbort?.signal?.aborted) {
        return { status: 502, body: { ok: false, code: "upstream_unavailable" }, gatewayRejected: false };
      }
      return {
        status: response.status,
        body: json ?? { ok: false, code: "invalid_upstream_response" },
        retryAfter: response.headers.get("retry-after"),
        gatewayRejected: gatewayRejected(response.status, json, { isRelayEndpoint: false }),
      };
    } catch (error) {
      // Let the authenticated browser use its own trust settings. Never disable TLS
      // verification, repeat writes or fall back on a rejected relay credential.
      if (error?.cause?.code === "CERT_HAS_EXPIRED" && route === RELAY_ROUTES.poll
          && state.leader && state.token === token && !signals.some(signal => signal.aborted)) {
        state.relayTaskAuth = true;
        state.nextMint = this.now() + 30 * 60_000;
        return { status: 502, body: { ok: false, code: "upstream_unavailable" }, gatewayRejected: true };
      }
      return { status: 502, body: { ok: false, code: "upstream_unavailable" } };
    }
  }

  async proxyRequest(state, leader, request, { expectedEdition = null, editionAware = false } = {}) {
    if (!leader.loggedIn || leader.scopeState !== state) return null;
    if (expectedEdition && leader.verifiedScope?.edition && leader.verifiedScope.edition !== expectedEdition) {
      return { status: 403, body: { ok: false, code: "invalid_task_lease" } };
    }
    const requestEpoch = state.editionEpoch;
    const requestLeaderEpoch = leader.scopeEpoch ?? 0;
    const deviceId = request.body.deviceId;
    const proxyTarget = DEVICE_ID.test(deviceId)
      ? { deviceId, browserId: this.activeByDeviceId.get(deviceId)?.browserId ?? deviceId } : null;
    const reply = await this.requestPeer(leader, state, MSG.UPSTREAM_FETCH, MSG.UPSTREAM_RESPONSE, request, { editionAware, proxyTarget });
    if (reply === EDITION_CHANGED) return staleEditionReply();
    if (!reply) return null;
    const status = Number(reply.status);
    if (!Number.isInteger(status) || status < 200 || status > 599) return null;
    const body = object(reply.body);
    const retryAfter = text(reply.retryAfter) || null;
    const verified = normalizeScope(reply.verifiedScope);
    if (isDeviceRevokedResponse(status, body) || isRelayRevokedResponse(status, body, { isRelayEndpoint: false })) {
      return { status, body, retryAfter, verifiedScope: verified };
    }
    if (leader.scopeState !== state || !leader.loggedIn) return null;
    if (reply.verifiedScope == null) {
      if (status >= 300) {
        return {
          status,
          body,
          retryAfter,
          verifiedScope: null,
          staleEdition: false,
        };
      }
      return { status: 403, body: { ok: false, code: "proxy_scope_mismatch" } };
    }
    if (!verified || scopeKey(verified) !== scopeKey(state.scope)) {
      return { status: 403, body: { ok: false, code: "proxy_scope_mismatch" } };
    }
    if (expectedEdition && verified.edition !== expectedEdition) {
      return { status: 403, body: { ok: false, code: "invalid_task_lease" } };
    }
    let staleEdition = false;
    if (verified.edition !== state.scope.edition) {
      if (state.editionEpoch === requestEpoch && (leader.scopeEpoch ?? 0) === requestLeaderEpoch) {
        leader.verifiedScope = verified;
        leader.scopeEpoch = (leader.scopeEpoch ?? 0) + 1;
        this.syncActiveScope(state);
      } else {
        // Delayed response from an earlier edition after a newer transition already advanced the scope:
        // never revert state.scope or cancel tasks leased on the newer edition.
        staleEdition = true;
      }
    } else if (leader.verifiedScope?.edition !== verified.edition
        && state.editionEpoch === requestEpoch
        && (leader.scopeEpoch ?? 0) === requestLeaderEpoch) {
      leader.verifiedScope = verified;
      leader.scopeEpoch = (leader.scopeEpoch ?? 0) + 1;
    }
    return {
      status,
      body,
      retryAfter,
      verifiedScope: verified,
      staleEdition,
    };
  }

  pollBody(session, state) {
    // Only the daemon knows which instance was accepted for this exact credential.
    // Live clones and stale auth sequences have already received new credentials.
    const prior = this.store.devices.credentials[session.deviceId]?.lastPoll;
    const handoff = prior && prior.scopeKey === scopeStateKey(state) && prior.instanceId !== session.instanceId;
    return {
      ...session.device,
      ...(handoff ? { previousInstanceId: prior.instanceId } : {}),
      deviceId: session.deviceId, instanceId: session.instanceId, authSeq: session.authSeq,
      extensionId: session.extensionId, relayId: this.discovery.relayId, machineId: this.discovery.machineId,
      relayMode: state.mode === "relay_token" ? "relay_token" : "loopback", isAuthLeader: state.leader === session,
      busy: session.device.busy || session.device.status === 2 || Boolean(session.lease),
    };
  }

  queuePoll(session) {
    session.nextPoll = 0;
    // The current response can replace nextPoll with the server's backoff.
    if (session.polling) session.pollAgain = true;
  }

  pollSession(session) {
    const state = session.scopeState;
    if (this.shutdown.signal.aborted || !this.sessions.has(session) || !state || state.mode === "revoked" ||
        session.polling || !session.advertised ||
        session.ws.readyState !== 1 || (state.mode !== "relay_token" && !state.leader) ||
        (state.mode === "waiting" && state.minting)) return;
    session.polling = true;
    const generation = session.generation;
    const pollBody = this.pollBody(session, state);
    void this.doPoll(session, state, generation, pollBody)
      .catch(() => {})
      .finally(() => {
        session.polling = false;
        if (this.sessions.has(session) && session.scopeState &&
            (session.pollAgain || session.generation !== generation || session.scopeState !== state)) {
          session.pollAgain = false;
          session.nextPoll = 0;
          this.pollSession(session);
        }
      });
  }

  async doPoll(session, state, generation, pollBody) {
    const pollEpoch = state.editionEpoch;
    const pollEdition = state.scope.edition;
    const response = await this.upstream(state, "poll", pollBody, undefined, { session });
    const responseEdition = response.verifiedScope?.edition || pollEdition;
    if (session.scopeState !== state || session.generation !== generation || this.shutdown.signal.aborted) return;
    if (isDeviceRevokedResponse(response.status, response.body, { isDeviceEndpoint: true })) {
      this.revokeDevice({
        deviceId: session.deviceId,
        state,
        reason: deviceRevokedReason(response.body),
      });
      return;
    }
    const validPoll = !response.staleEdition
      && responseEdition === state.scope.edition
      && (
        state.editionEpoch === pollEpoch
        || (state.editionEpoch === pollEpoch + 1 && responseEdition !== pollEdition)
      );
    const stalePoll = !validPoll;
    if (stalePoll) {
      // If a task was claimed on the current edition right across an ABA epoch shift, release it cleanly instead of orphaning it.
      const staleResult = scopedResult(response.body);
      const staleTask = object(staleResult.task ?? staleResult.assignment ?? staleResult.tasks?.[0]);
      const staleTaskId = text(staleTask.taskId ?? staleTask.task_id ?? staleTask.id);
      const staleLease = text(staleTask.leaseToken ?? staleTask.lease_token, 512);
      if (staleTaskId && staleLease && responseEdition === state.scope.edition && state.mode !== "revoked") {
        await this.upstream(state, "report", {
          deviceId: session.deviceId, leaseToken: staleLease, status: "failed", errorCode: "device_unavailable",
        }, staleTaskId, { expectedEdition: responseEdition, session });
      }
      return;
    }
    const result = scopedResult(response.body);
    const proxy = state.mode !== "relay_token";
    const delay = Number(result.nextPollAfterMs ?? result.next_poll_after_ms);
    const delayBase = proxy ? this.fallbackPollIntervalMs : this.pollIntervalMs;
    const rawRetry = response.retryAfter;
    const retryAfter = rawRetry == null ? 0 : Number.isFinite(Number(rawRetry)) ? Number(rawRetry) * 1000 : Date.parse(rawRetry) - this.now();
    const retryAfterMs = Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0;
    // Legacy idle polling is minute-scale. The local proxy needs a short cadence without SSE,
    // but must honor gateway backoff and exponentially back off on repeated poll errors.
    const pollFailed = response.status >= 300 || response.body.ok === false || result.ok === false;
    const delayHint = (!proxy || response.status >= 300) && Number.isFinite(delay) ? Math.min(delay, 600_000) : 0;
    if (pollFailed) {
      session.pollFailures = Math.min((session.pollFailures ?? 0) + 1, 8);
      const errorBackoff = proxy
        ? Math.min(LEADER_PROXY_MAX_ERROR_BACKOFF_MS, delayBase * (2 ** session.pollFailures))
        : delayBase;
      session.nextPoll = this.now() + Math.max(delayBase, errorBackoff, delayHint, retryAfterMs);
      return;
    }
    session.pollFailures = 0;
    session.nextPoll = this.now() + Math.max(delayBase, delayHint, retryAfterMs);
    if (state.mode === "revoked") return;
    if (result.deviceIdConflict === true) {
      this.rebindCloudConflict(session);
      return;
    }
    // Commit only after a non-conflicting poll, not at handshake time. A reload
    // can be interrupted again before its first successful poll.
    const record = this.store.devices.credentials[session.deviceId];
    const key = scopeStateKey(state);
    if (record && result.ok === true &&
        (record.lastPoll?.scopeKey !== key || record.lastPoll.instanceId !== session.instanceId)) {
      record.lastPoll = { scopeKey: key, instanceId: session.instanceId };
      this.store.devicesNeedSave = true;
      this.persistPendingDevices();
    }
    const task = object(result.task ?? result.assignment ?? result.tasks?.[0]);
    const taskId = text(task.taskId ?? task.task_id ?? task.id);
    const flowId = text(task.flowId ?? task.flow_id, 160);
    const leaseToken = text(task.leaseToken ?? task.lease_token, 512);
    const targetDeviceId = task.targetDeviceId ?? task.target_device_id;
    if (!taskId || !flowId || !leaseToken || state.cancelled.has(taskId) ||
        (targetDeviceId && targetDeviceId !== session.deviceId) || (task.relayId && task.relayId !== this.discovery.relayId)) return;
    const capabilityKind = task.capabilityKind ?? task.capability_kind ?? "flow";
    const kindAllowed = ["flow", "cross_border", "bridge"].includes(capabilityKind);
    const bridgeValid = capabilityKind !== "bridge" || bridgeAllowed(flowId);
    const requiresLeader = session.device.capabilities.some(capability => capability.kind === capabilityKind &&
      capability.id === flowId && capability.requiresLeader);
    const cannotExecute = !kindAllowed || !bridgeValid || (requiresLeader && state.leader !== session);
    if (cannotExecute || pollBody.busy || session.device.status === 2 || session.device.busy || session.lease) {
      // Release an unexpected claim safely, without executing it.
      if (!session.lease || session.lease.taskId !== taskId) {
        await this.upstream(state, "report", {
          deviceId: session.deviceId, leaseToken, status: "failed",
          errorCode: cannotExecute ? "capability_forbidden" : "device_unavailable",
        }, taskId, { expectedEdition: responseEdition, session });
      }
      return;
    }
    const deadline = task.leaseExpiresAt ?? task.lease_expires_at ?? task.leaseUntil ?? task.lease_until;
    const expiresAt = typeof deadline === "number" ? deadline : Date.parse(deadline);
    if (Number.isFinite(expiresAt) && expiresAt <= this.now()) return;
    const assignment = { ...task, taskId, flowId, leaseToken, capabilityKind };
    if (this.send(session, MSG.TASK_DISPATCH, { task: assignment })) {
      session.lease = {
        taskId,
        leaseToken,
        edition: responseEdition,
        nextHeartbeat: this.now() + 45_000,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.now() + 180_000,
      };
    }
  }

  rebindCloudConflict(session) {
    if (session.lastCloudRebind != null && this.now() - session.lastCloudRebind < 5_000) return;
    const previous = session.deviceId;
    const current = this.store.devices;
    const record = current.credentials[previous];
    if (!record) return;
    const knownScopeKey = this.lastScopeByDeviceId.get(previous) ?? record.lastScopeKey
      ?? (session.scopeState ? scopeStateKey(session.scopeState) : null);
    const enrollmentInfo = session.pairBinding
      ?? { nativeBootstrap: record.nativeBootstrap === true, ...(knownScopeKey ? { lastScopeKey: knownScopeKey } : {}) };
    const next = { ...current, credentials: { ...current.credentials } };
    const credentials = this.addCredential(next, session.extensionId, enrollmentInfo);
    const proof = this.rebindProof(record.browserToken, credentials.deviceId);
    if (!this.send(session, MSG.IDENTITY_REBIND, { ...this.publicCredentials(credentials), ...proof })) return;
    delete next.credentials[previous];
    this.store.saveDevices(next);
    if (session.lease) this.send(session, MSG.TASK_CANCEL, { taskId: session.lease.taskId });
    session.lease = null;
    session.lastCloudRebind = this.now();
    session.deviceId = credentials.deviceId;
    session.browserToken = credentials.browserToken;
    session.authSeq = credentials.authSeq;
    session.pendingAuthSeq = null;
    session.generation++;
    this.activeByDeviceId.delete(previous);
    this.activeByDeviceId.set(session.deviceId, session);
    this.lastScopeByDeviceId.delete(previous);
    if (knownScopeKey) this.lastScopeByDeviceId.set(session.deviceId, knownScopeKey);
    this.cancelPeerRequests(session);
  }

  async reportTask(session, message) {
    const taskId = text(message.taskId);
    const body = object(message.body);
    const state = session.scopeState;
    const generation = session.generation;
    const lease = session.lease;
    if (!state || !lease || taskId !== lease.taskId || body.leaseToken !== lease.leaseToken ||
        (lease.edition && state.scope?.edition && lease.edition !== state.scope.edition)) {
      throw fail("invalid_task_lease", 403);
    }
    const { status, result } = body;
    if (status !== "succeeded" && status !== "failed") throw fail("invalid_task_status");
    const reportEpoch = state.editionEpoch;
    const expectedEdition = lease.edition || state.scope?.edition || null;
    const response = await this.upstream(state, "report", {
      deviceId: session.deviceId, leaseToken: lease.leaseToken, status, result: boundedResult(result),
      errorCode: text(body.errorCode, 64) || null,
      errorMessage: text(body.errorMessage, 1000) || null,
      deviceName: session.device.deviceName, accountSlot: session.device.accountSlot,
      extensionId: session.extensionId, shellVersion: session.device.shellVersion, browserVendor: session.device.browserVendor,
    }, taskId, { expectedEdition, session });
    if (session.scopeState !== state || session.generation !== generation) return;
    if (isDeviceRevokedResponse(response.status, response.body, { isDeviceEndpoint: true })) {
      if (text(message.requestId)) {
        this.send(session, MSG.UPSTREAM_RESPONSE, { requestId: message.requestId, status: response.status, body: response.body });
      }
      this.revokeDevice({
        deviceId: session.deviceId,
        state,
        reason: deviceRevokedReason(response.body),
      });
      return;
    }
    if (state.editionEpoch !== reportEpoch || (expectedEdition && state.scope?.edition && state.scope.edition !== expectedEdition)) {
      if (text(message.requestId)) {
        this.send(session, MSG.UPSTREAM_RESPONSE, {
          requestId: message.requestId,
          status: 403,
          body: { ok: false, code: "invalid_task_lease" },
        });
      }
      return;
    }
    if (session.lease === lease && (response.status === 404 || response.status === 409 ||
        (response.status < 300 && response.body.ok !== false && scopedResult(response.body).ok !== false))) {
      session.lease = null;
      this.queuePoll(session);
    }
    if (text(message.requestId)) this.send(session, MSG.UPSTREAM_RESPONSE, { requestId: message.requestId, status: response.status, body: response.body });
  }

  async browserFetch(session, message) {
    const requestId = text(message.requestId);
    const state = session.scopeState;
    const generation = session.generation;
    const deviceId = session.deviceId;
    if (!requestId || !state || !FLOW_OPERATIONS.has(message.operation)) throw fail("upstream_operation_forbidden", 403);
    const reqEpoch = state.editionEpoch;
    const reqEdition = state.scope?.edition ?? null;
    const { scope, tenantId, userId, identify, edition, headers, ...body } = object(message.body);
    const response = await this.upstream(state, message.operation, {
      ...body, deviceId, device_id: deviceId,
      accountSlot: session.device.accountSlot, account_slot: session.device.accountSlot,
    }, undefined, { session, reqEpoch, reqEdition, deferSelfDemote: true });
    const isDeviceRevoked = isDeviceRevokedResponse(response.status, response.body, { isDeviceEndpoint: true });
    const isStaleEdition = response.status === 409 && response.body?.code === "stale_edition";
    const sameSession = session.scopeState === state && session.generation === generation;
    const editionTransition = (isStaleEdition || isDeviceRevoked) && !session.closing &&
      this.activeByDeviceId.get(session.deviceId) === session &&
      (session.scopeState === state || session.authProbe?.switchingFrom === state);
    if (sameSession || editionTransition) {
      const is2xx = Number.isInteger(response.status) && response.status >= 200 && response.status < 300;
      const stale = is2xx && !isDeviceRevoked && (
        response.staleEdition === true ||
        state.editionEpoch !== reqEpoch ||
        (reqEdition != null && state.scope?.edition !== reqEdition) ||
        (response.verifiedScope?.edition != null && reqEdition != null && response.verifiedScope.edition !== reqEdition)
      );
      if (stale) {
        this.send(session, MSG.UPSTREAM_RESPONSE, {
          requestId,
          status: 409,
          body: { ok: false, code: "stale_edition", retryable: true },
        });
        return;
      }
      this.send(session, MSG.UPSTREAM_RESPONSE, {
        requestId,
        status: response.status,
        body: response.body,
        ...(response.verifiedScope ? { verifiedScope: response.verifiedScope } : {}),
      });
      if (response.demoteSelfOnReply && session.scopeState === state) {
        this.attachScope(session, null, false);
      }
      if (isDeviceRevoked) {
        this.revokeDevice({
          deviceId,
          state,
          reason: deviceRevokedReason(response.body),
        });
      }
    } else if (response.demoteSelfOnReply && session.scopeState === state) {
      this.attachScope(session, null, false);
    }
  }
}

async function readEvents(body, onChunk, onEvent) {
  const decoder = new TextDecoder();
  let input = "";
  let event = "";
  let data = [];
  let size = 0;
  const line = value => {
    if (value === "") {
      if (event && data.length) {
        let objectValue;
        try {
          objectValue = parseObject(data.join("\n"));
        } catch {}
        if (objectValue) onEvent(event, objectValue);
      }
      event = "";
      data = [];
      size = 0;
      return;
    }
    if (value.startsWith("event:")) event = value.slice(6).trim();
    if (value.startsWith("data:")) {
      size += value.length;
      if (size > HTTP_BODY_LIMIT) throw fail("event_too_large");
      data.push(value.slice(5).replace(/^ /u, ""));
    }
  };
  for await (const chunk of body) {
    onChunk();
    input += decoder.decode(chunk, { stream: true });
    let cursor = 0;
    const breaks = /\r\n|\r(?!$)|\n/gu;
    for (const match of input.matchAll(breaks)) {
      line(input.slice(cursor, match.index));
      cursor = match.index + match[0].length;
    }
    input = input.slice(cursor);
    if (input.length > HTTP_BODY_LIMIT) throw fail("event_too_large");
  }
}

export function createRelayDaemon(opts = {}) {
  return new RelayDaemon(opts);
}

function parseArgs(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[++i];
    if (flag === "--port" && /^\d+$/u.test(value)) opts.port = readPort(Number(value));
    else if (flag === "--private-dir" && value) opts.privateDir = value;
    else if (flag === "--allowed-extension-id" && EXTENSION_ID.test(value)) (opts.allowedExtensionIds ??= []).push(value);
    else throw fail("invalid_arguments");
  }
  return opts;
}

let runningAsCli = false;
try {
  runningAsCli = process.argv[1] != null && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch {}

if (runningAsCli) {
  try {
    const daemon = createRelayDaemon(parseArgs(process.argv.slice(2)));
    await daemon.start();
    const stop = () => void daemon.close().catch(() => { process.exitCode = 1; });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    const reason = /^[A-Za-z0-9_]+$/u.test(error.code ?? "") ? error.code : "startup_failed";
    process.stderr.write(`PageLens relay: ${reason}\n`);
    process.exitCode = 1;
  }
}
