/**
 * 远程工作流 Ed25519 验签与防重放 / 防回滚。
 *
 * 签名正文只使用 contract.buildReleaseSignatureMessage（camelCase 规范 JSON）。
 * serial / rollbackEpoch 不在签名里。更低的 SemVer 只有在 rollbackEpoch 与 serial
 * 都严格大于已接受记录时才允许安全回退；更旧的 rollbackEpoch 视为重放。
 * 同一版本只接受同一 contentSha256 与同一签名。
 */

import {
  ALLOWED_DECLARATIVE_TOP_KEYS,
  FLOW_SCHEMA_VERSION_MAX,
  MAX_FLOW_PAYLOAD_BYTES,
  buildReleaseSignatureMessage,
  canonicalizeJson,
  compareSemver,
  isShellVersionCompatible,
  parseSemver,
} from "./contract.js";

export const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
export const MAX_PAYLOAD_DEPTH = 32;

const ED25519_SPKI_BYTES = 44;
const ED25519_SIG_BYTES = 64;
const FLOW_ID_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/;
const CHANNEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const FORBIDDEN_KEYS = new Set(["code", "script", "wasm", "eval", "program", "handler", "source", "__proto__", "prototype", "constructor"]);
const ALLOWED_TOP = new Set(ALLOWED_DECLARATIVE_TOP_KEYS);
const keyCache = new Map();

export const CACHE_BLOCK_CODES = Object.freeze([
  "bad_signature",
  "unknown_key",
  "bad_public_key",
  "hash_mismatch",
  "size_mismatch",
  "forbidden_key",
  "unknown_field",
  "payload_malformed",
  "payload_too_large",
  "revoked",
  "deny",
  "deny_entitlement",
  "deny_shell_too_old",
  "deny_shell_too_new",
]);

const BLOCK_SET = new Set(CACHE_BLOCK_CODES);

export function blocksCacheFallback(code) {
  return BLOCK_SET.has(code);
}

function fail(code, reason, extra = {}) {
  return { ok: false, code, reason, ...extra };
}

export function bytesToHex(bytes) {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function encodeBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodeBase64(value) {
  const raw = String(value || "").trim().replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  if (!raw || raw.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(raw)) return null;
  const padded = raw.length % 4 === 0 ? raw : raw + "=".repeat(4 - (raw.length % 4));
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function normalizeSha256(value) {
  const hex = String(value || "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
}

function utf8Bytes(text) {
  return new TextEncoder().encode(text);
}

function readCounter(value) {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(number) || number < 0) return undefined;
  return number;
}

function parseTime(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 1e12) return undefined;
    return value;
  }
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isPlainContainer(value) {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function payloadBytes(payload) {
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (typeof payload === "string") return utf8Bytes(payload);
  if (payload && typeof payload === "object") {
    try {
      return utf8Bytes(canonicalizeJson(payload));
    } catch {
      return null;
    }
  }
  return null;
}

export async function hashPayload(payload) {
  const bytes = payloadBytes(payload);
  if (!bytes) return null;
  if (bytes.byteLength === 0) return { empty: true, tooLarge: false, sizeBytes: 0, sha256: "", bytes };
  if (bytes.byteLength > MAX_FLOW_PAYLOAD_BYTES) {
    return { empty: false, tooLarge: true, sizeBytes: bytes.byteLength, sha256: "", bytes };
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return {
    empty: false,
    tooLarge: false,
    sizeBytes: bytes.byteLength,
    sha256: bytesToHex(new Uint8Array(digest)),
    bytes,
  };
}

function pick(raw, camel, snake) {
  const hasCamel = raw[camel] !== undefined;
  const hasSnake = raw[snake] !== undefined;
  if (hasCamel && hasSnake && String(raw[camel]) !== String(raw[snake])) return { conflict: true };
  return { value: hasCamel ? raw[camel] : raw[snake] };
}

export function normalizeReleaseEnvelope(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const fields = [
    ["flowId", "flow_id"],
    ["schemaVersion", "schema_version"],
    ["contentSha256", "content_sha256"],
    ["sizeBytes", "size_bytes"],
    ["signingKeyId", "signing_key_id"],
    ["notAfter", "not_after"],
    ["shellMinVersion", "shell_min_version"],
    ["shellMaxVersion", "shell_max_version"],
    ["rollbackEpoch", "rollback_epoch"],
  ];
  const mapped = {};
  for (const [camel, snake] of fields) {
    const picked = pick(source, camel, snake);
    if (picked.conflict) return { ok: false, code: "bad_envelope", reason: `字段冲突: ${camel}` };
    mapped[camel] = picked.value;
  }
  for (const key of ["version", "channel", "signature", "serial", "alg"]) {
    mapped[key] = source[key];
  }
  const notAfter = mapped.notAfter == null || mapped.notAfter === "" ? null : mapped.notAfter;
  return {
    ok: true,
    envelope: {
      flowId: String(mapped.flowId || "").trim(),
      version: String(mapped.version || "").trim(),
      channel: String(mapped.channel || "").trim(),
      schemaVersion: mapped.schemaVersion,
      contentSha256: String(mapped.contentSha256 || "").trim(),
      sizeBytes: mapped.sizeBytes,
      signature: mapped.signature == null ? "" : String(mapped.signature).trim(),
      signingKeyId: String(mapped.signingKeyId || "").trim(),
      notAfter: typeof notAfter === "string" ? notAfter.trim() : notAfter,
      shellMinVersion: String(mapped.shellMinVersion || "").trim(),
      shellMaxVersion: mapped.shellMaxVersion == null || mapped.shellMaxVersion === ""
        ? null
        : String(mapped.shellMaxVersion).trim(),
      serial: mapped.serial,
      rollbackEpoch: mapped.rollbackEpoch,
      alg: mapped.alg == null || mapped.alg === "" ? "Ed25519" : String(mapped.alg),
    },
  };
}

export function resolveVerificationTime({ now = Date.now(), serverTime, observedAt = now } = {}) {
  if (serverTime == null || serverTime === "") return { ok: true, nowMs: now, skewMs: 0 };
  const serverMs = parseTime(serverTime);
  const observedMs = parseTime(observedAt);
  if (serverMs == null || serverMs === undefined || observedMs == null || observedMs === undefined) {
    return fail("clock_skew", "服务器时间无效");
  }
  const skewMs = serverMs - observedMs;
  if (Math.abs(skewMs) > MAX_CLOCK_SKEW_MS) {
    return fail("clock_skew", "本机与服务器时钟偏差过大", { skewMs });
  }
  return { ok: true, nowMs: serverMs + (now - observedMs), skewMs };
}

export function inspectPayloadDocument(doc, depth = 0) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !isPlainContainer(doc)) {
    return fail("payload_malformed", "载荷必须是 JSON 对象");
  }
  if (depth > MAX_PAYLOAD_DEPTH) return fail("payload_malformed", "载荷嵌套过深");
  for (const key of Object.keys(doc)) {
    if (!ALLOWED_TOP.has(key)) {
      return fail(FORBIDDEN_KEYS.has(String(key).toLowerCase()) ? "forbidden_key" : "unknown_field", `载荷字段被拒绝: ${key}`, { field: key });
    }
  }
  const nested = findForbiddenKey(doc, 0);
  return nested || { ok: true };
}

function findForbiddenKey(value, depth) {
  if (depth > MAX_PAYLOAD_DEPTH) return fail("payload_malformed", "载荷嵌套过深");
  if (!value || typeof value !== "object") return null;
  if (!isPlainContainer(value)) return fail("payload_malformed", "载荷含不可序列化的对象");
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(String(key).toLowerCase())) {
      return fail("forbidden_key", `载荷字段被拒绝: ${key}`, { field: key });
    }
    const hit = findForbiddenKey(value[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function judgeReplayAndRollback(prior, next) {
  const version = String(next?.version || "");
  if (!parseSemver(version)) return fail("bad_version", "版本号不是 SemVer");
  const contentSha256 = normalizeSha256(next?.contentSha256);
  if (!contentSha256) return fail("hash_mismatch", "内容摘要无效");
  const signature = String(next?.signature || "");
  if (!signature) return fail("bad_signature", "缺少签名");
  const serial = readCounter(next?.serial);
  if (serial == null) return fail("missing_serial", "决定缺少单调序号");
  const rollbackEpoch = readCounter(next?.rollbackEpoch) ?? 0;
  const accepted = { ok: true, idempotent: false, serial, version, contentSha256, signature, rollbackEpoch };
  if (!prior) return accepted;

  const priorHash = normalizeSha256(prior.contentSha256);
  const priorSignature = String(prior.signature || "");
  const priorSerial = readCounter(prior.serial);
  const priorEpoch = readCounter(prior?.rollbackEpoch) ?? 0;
  if (!parseSemver(prior.version) || priorSerial == null || !priorHash || !priorSignature) {
    return fail("replay", "本地决定记录损坏");
  }
  if (rollbackEpoch < priorEpoch) return fail("replay", "旧回滚代际被重放");
  if (compareSemver(version, prior.version) < 0) {
    if (rollbackEpoch > priorEpoch && serial > priorSerial) return accepted;
    return fail("rollback", "版本低于已接受版本");
  }
  if (serial < priorSerial) return fail("replay", "旧决定被重放");
  const sameBody = version === prior.version && contentSha256 === priorHash && signature === priorSignature;
  if (serial === priorSerial) {
    return sameBody
      ? { ...accepted, idempotent: true }
      : fail("replay", "同一序号对应了不同签名内容");
  }
  if (version === prior.version && contentSha256 !== priorHash) return fail("replay", "同一版本的内容不可变");
  return accepted;
}

async function importEd25519Spki(spkiBytes) {
  const id = encodeBase64(spkiBytes);
  const cached = keyCache.get(id);
  if (cached) return cached;
  try {
    const key = await crypto.subtle.importKey("spki", spkiBytes, { name: "Ed25519" }, false, ["verify"]);
    keyCache.set(id, key);
    return key;
  } catch {
    return null;
  }
}

export async function verifyEd25519Signature({ publicKeySpki, message, signature }) {
  if (!crypto?.subtle) return false;
  const spki = typeof publicKeySpki === "string" ? decodeBase64(publicKeySpki) : publicKeySpki;
  const sig = typeof signature === "string" ? decodeBase64(signature) : signature;
  if (!spki || spki.byteLength !== ED25519_SPKI_BYTES || !sig || sig.byteLength !== ED25519_SIG_BYTES) return false;
  const key = await importEd25519Spki(spki);
  if (!key) return false;
  const data = typeof message === "string" ? utf8Bytes(message) : message;
  try {
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, data);
  } catch {
    return false;
  }
}

function payloadDocument(payload, bytes) {
  if (typeof payload === "string" || payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  return payload;
}

export async function verifyRelease(input = {}) {
  if (!crypto?.subtle) return fail("crypto_unavailable", "WebCrypto 不可用");
  const normalized = normalizeReleaseEnvelope(input.envelope || input.release || {});
  if (!normalized.ok) return normalized;
  const envelope = normalized.envelope;
  if (!FLOW_ID_RE.test(envelope.flowId)) return fail("bad_envelope", "flowId 无效");
  if (!CHANNEL_RE.test(envelope.channel)) return fail("bad_envelope", "channel 无效");
  if (!parseSemver(envelope.version)) return fail("bad_version", "版本号不是 SemVer");
  if (envelope.alg !== "Ed25519") return fail("bad_signature", "只接受 Ed25519");

  const schemaVersion = Number(envelope.schemaVersion);
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) return fail("schema_unsupported", "schemaVersion 无效");
  const schemaMax = Number.isInteger(input.schemaVersionMax) ? input.schemaVersionMax : FLOW_SCHEMA_VERSION_MAX;
  if (schemaVersion > schemaMax) return fail("schema_unsupported", "schemaVersion 超过壳的上限");

  const claimedHash = normalizeSha256(envelope.contentSha256);
  if (!claimedHash) return fail("hash_mismatch", "内容摘要无效");
  const sizeBytes = Number(envelope.sizeBytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return fail("size_mismatch", "sizeBytes 无效");
  if (sizeBytes > MAX_FLOW_PAYLOAD_BYTES) return fail("payload_too_large", "载荷超过 256 KiB");

  const hashed = await hashPayload(input.payload);
  if (!hashed || hashed.empty) return fail("missing_payload", "缺少载荷");
  if (hashed.tooLarge || hashed.sizeBytes > MAX_FLOW_PAYLOAD_BYTES) return fail("payload_too_large", "载荷超过 256 KiB");
  if (hashed.sizeBytes !== sizeBytes) return fail("size_mismatch", "sizeBytes 与载荷字节数不一致");
  if (hashed.sha256 !== claimedHash) return fail("hash_mismatch", "载荷摘要与 contentSha256 不一致");

  const document = payloadDocument(input.payload, hashed.bytes);
  if (document === undefined) return fail("payload_malformed", "载荷不是 UTF-8 JSON");
  const inspected = inspectPayloadDocument(document);
  if (!inspected.ok) return inspected;

  const clock = resolveVerificationTime({
    now: input.now ?? Date.now(),
    serverTime: input.serverTime,
    observedAt: input.observedAt ?? input.now ?? Date.now(),
  });
  if (!clock.ok) return clock;
  const notAfterMs = parseTime(envelope.notAfter);
  if (notAfterMs === undefined) return fail("bad_envelope", "notAfter 无效");
  if (notAfterMs != null && clock.nowMs >= notAfterMs) return fail("expired", "签名已过期");

  if (!envelope.shellMinVersion || !isShellVersionCompatible(input.shellVersion, envelope.shellMinVersion, envelope.shellMaxVersion)) {
    return fail("shell_incompatible", "壳版本不在签名兼容区间");
  }

  const revoked = new Set((input.revokedSha256 || []).map((item) => normalizeSha256(item)).filter(Boolean));
  if (revoked.has(claimedHash)) return fail("revoked", "载荷摘要已被撤回", { contentSha256: claimedHash });

  const unsignedDev = input.allowUnverifiedDev === true && envelope.channel === "dev" && !envelope.signature;
  const decisionSignature = unsignedDev ? `dev-unsigned:${claimedHash}` : envelope.signature;
  let unverifiedDev = false;
  if (unsignedDev) {
    unverifiedDev = true;
  } else {
    if (!envelope.signingKeyId) return fail("unknown_key", "缺少 signingKeyId");
    const publicKey = input.trustedPublicKeys?.[envelope.signingKeyId];
    if (!publicKey) return fail("unknown_key", "signingKeyId 不在受信公钥集");
    if (!decodeBase64(publicKey) || decodeBase64(publicKey).byteLength !== ED25519_SPKI_BYTES) {
      return fail("bad_public_key", "受信公钥不是 Ed25519 SPKI");
    }
    const signed = {
      ...envelope,
      schemaVersion,
      contentSha256: envelope.contentSha256,
    };
    const message = buildReleaseSignatureMessage(signed);
    const valid = await verifyEd25519Signature({
      publicKeySpki: publicKey,
      message,
      signature: envelope.signature,
    });
    if (!valid) return fail("bad_signature", "Ed25519 验签失败");
  }

  if (envelope.rollbackEpoch != null && envelope.rollbackEpoch !== "" && readCounter(envelope.rollbackEpoch) == null) {
    return fail("rollback", "回滚代际无效");
  }
  const judged = judgeReplayAndRollback(input.prior || null, {
    version: envelope.version,
    contentSha256: claimedHash,
    signature: decisionSignature,
    serial: envelope.serial,
    rollbackEpoch: envelope.rollbackEpoch,
  });
  if (!judged.ok) return judged;

  return {
    ok: true,
    code: "ok",
    reason: "",
    idempotent: judged.idempotent,
    unverifiedDev,
    contentSha256: claimedHash,
    sizeBytes,
    schemaVersion,
    notAfterMs,
    decisionSignature,
    envelope: { ...envelope, schemaVersion, contentSha256: claimedHash },
    payloadText: new TextDecoder().decode(hashed.bytes),
  };
}

export function buildKeySetSignatureMessage(keySet) {
  const keys = [...(keySet.keys || [])]
    .map((item) => ({ keyId: String(item.keyId || "").trim(), publicKey: String(item.publicKey || "").trim() }))
    .sort((left, right) => (left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : 0));
  return canonicalizeJson({
    keys,
    notAfter: keySet.notAfter ?? null,
    schemaVersion: keySet.schemaVersion,
  });
}

export function normalizeKeySet(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const schemaPick = pick(source, "schemaVersion", "schema_version");
  const afterPick = pick(source, "notAfter", "not_after");
  const signerPick = pick(source, "signingKeyId", "signing_key_id");
  if (schemaPick.conflict || afterPick.conflict || signerPick.conflict) {
    return fail("bad_envelope", "公钥集字段冲突");
  }
  const keys = Array.isArray(source.keys) ? source.keys : [];
  return {
    ok: true,
    keySet: {
      schemaVersion: schemaPick.value,
      notAfter: afterPick.value == null || afterPick.value === "" ? null : afterPick.value,
      signingKeyId: String(signerPick.value || "").trim(),
      signature: source.signature == null ? "" : String(source.signature).trim(),
      alg: source.alg == null || source.alg === "" ? "Ed25519" : String(source.alg),
      keys: keys.map((item) => ({
        keyId: String(item?.keyId || item?.key_id || "").trim(),
        publicKey: String(item?.publicKey || item?.public_key || "").trim(),
        alg: item?.alg == null || item?.alg === "" ? "Ed25519" : String(item.alg),
      })),
    },
  };
}

export async function verifyKeySet(input = {}) {
  if (!crypto?.subtle) return fail("crypto_unavailable", "WebCrypto 不可用");
  const normalized = normalizeKeySet(input.bundle || input.keySet || {});
  if (!normalized.ok) return normalized;
  const keySet = normalized.keySet;
  const schemaVersion = Number(keySet.schemaVersion);
  if (schemaVersion !== 1) return fail("schema_unsupported", "公钥集 schema 不受支持");
  if (keySet.alg !== "Ed25519") return fail("bad_signature", "只接受 Ed25519");
  if (!keySet.keys.length) return fail("bad_envelope", "公钥集为空");
  const seen = new Set();
  const keys = {};
  for (const item of keySet.keys) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(item.keyId)) return fail("bad_envelope", "keyId 无效");
    if (item.alg !== "Ed25519") return fail("bad_public_key", "公钥算法不是 Ed25519");
    if (seen.has(item.keyId)) return fail("bad_envelope", "公钥集有重复 keyId");
    seen.add(item.keyId);
    const spki = decodeBase64(item.publicKey);
    if (!spki || spki.byteLength !== ED25519_SPKI_BYTES) return fail("bad_public_key", "公钥不是 Ed25519 SPKI");
    if (!await importEd25519Spki(spki)) return fail("bad_public_key", "公钥无法导入");
    const root = input.trustedPublicKeys?.[item.keyId];
    if (root && root !== item.publicKey) return fail("key_rotation_blocked", "已发布公钥不能被公钥集替换");
    keys[item.keyId] = item.publicKey;
  }
  const clock = resolveVerificationTime({
    now: input.now ?? Date.now(),
    serverTime: input.serverTime,
    observedAt: input.observedAt ?? input.now ?? Date.now(),
  });
  if (!clock.ok) return clock;
  const notAfterMs = parseTime(keySet.notAfter);
  if (notAfterMs === undefined) return fail("bad_envelope", "notAfter 无效");
  if (notAfterMs != null && clock.nowMs >= notAfterMs) return fail("expired", "公钥集已过期");
  const rootKey = input.trustedPublicKeys?.[keySet.signingKeyId];
  if (!rootKey) return fail("unknown_key", "公钥集签名钥不在壳内根公钥中");
  const message = buildKeySetSignatureMessage({ ...keySet, schemaVersion });
  const valid = await verifyEd25519Signature({ publicKeySpki: rootKey, message, signature: keySet.signature });
  if (!valid) return fail("bad_signature", "公钥集验签失败");
  return { ok: true, code: "ok", reason: "", keys, signingKeyId: keySet.signingKeyId };
}

export function mergeTrustedKeys(roots = {}, verified = {}) {
  const keys = {};
  for (const [keyId, publicKey] of Object.entries(roots)) {
    if (keyId && publicKey) keys[keyId] = publicKey;
  }
  for (const [keyId, publicKey] of Object.entries(verified)) {
    if (keys[keyId] && keys[keyId] !== publicKey) return fail("key_rotation_blocked", "已发布公钥不能被替换");
    keys[keyId] = publicKey;
  }
  return { ok: true, code: "ok", reason: "", keys };
}
