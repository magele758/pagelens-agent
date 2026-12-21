/**
 * PageLens 扩展端远程工作流拉取、验签与缓存契约（与 ai-agent-node /api/pagelens/flows/* 对齐）。
 */

export const FLOW_RELEASE_STORAGE_KEYS = Object.freeze({
  config: "pagelens.flowRelease.config.v1",
  cache: "pagelens.flowRelease.cache.v1",
  decisions: "pagelens.flowRelease.decisions.v1",
  keys: "pagelens.flowRelease.keys.v1",
  deviceId: "pagelens.flowRelease.deviceId.v1",
  localUnenrolledDeviceId: "pagelens.flowRelease.localUnenrolledDeviceId.v1",
  revokedState: "pagelens.flowRelease.revokedState.v1",
});

export const DEVICE_REVOKED_CODE = "DEVICE_REVOKED";
export const DEVICE_REVOKED_ERROR = "device_revoked";

export const FLOW_DEVICE_ROUTES = Object.freeze({
  delete: (deviceId) => `/api/pagelens/devices/${encodeURIComponent(String(deviceId || ""))}`,
});

export const FLOW_SCHEMA_VERSION_MAX = 1;
export const MAX_FLOW_PAYLOAD_BYTES = 256 * 1024;
export const MAX_CACHE_TTL_SEC = 15 * 60;

export const DEFAULT_FLOW_RELEASE_CONFIG = Object.freeze({
  enabled: false,
  locked: false,
  baseUrl: "",
  deviceId: "",
  accountSlot: "",
  trustedPublicKeys: Object.freeze({}), // { [keyId]: base64DerSpki }
  allowUnverifiedDev: false,
});

export const ALLOWED_DECLARATIVE_TOP_KEYS = Object.freeze([
  "flowId",
  "implVersion",
  "ui",
  "selectors",
  "copy",
  "limits",
  "featureFlags",
  "params",
  "meta",
  "xhs",
]);

/**
 * 递归按 key 升序序列化 JSON，保证与 ai-agent-node crypto.ts 的 canonicalizeJson 逐字节一致。
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(",")}}`;
}

export function buildReleaseSignatureMessage(envelope) {
  return canonicalizeJson({
    channel: envelope.channel,
    contentSha256: envelope.contentSha256,
    flowId: envelope.flowId,
    notAfter: envelope.notAfter ?? null,
    schemaVersion: envelope.schemaVersion,
    shellMaxVersion: envelope.shellMaxVersion ?? null,
    shellMinVersion: envelope.shellMinVersion,
    version: envelope.version,
  });
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw || "").trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return String(a).localeCompare(String(b));
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (!pa.prerelease.length && !pb.prerelease.length) return 0;
  if (!pa.prerelease.length) return 1;
  if (!pb.prerelease.length) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isShellVersionCompatible(shellVersion, minVersion, maxVersion = null) {
  if (!parseSemver(shellVersion) || !parseSemver(minVersion)) return false;
  if (compareSemver(shellVersion, minVersion) < 0) return false;
  if (maxVersion && String(maxVersion).trim()) {
    if (!parseSemver(maxVersion)) return false;
    if (compareSemver(shellVersion, maxVersion) > 0) return false;
  }
  return true;
}

/**
 * 规范化公司网关基础地址：只接受 http/https，拒绝 ?query、#hash 和 user:pass@ 凭据，并去掉末尾斜杠。
 */
export function normalizeBaseUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value || value.includes("?") || value.includes("#")) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  if (url.username || url.password) return "";
  if (url.search || url.hash) return "";
  let hostname = String(url.hostname || "");
  if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
  if (!hostname || hostname === "*") return "";
  return url.href.replace(/\/+$/, "");
}

/**
 * Chrome 的 host permission 不能带端口。`protocol//hostname/*` 匹配该主机上的全部端口。
 * 无效 URL，或协议不是 http/https，或含 query/hash/凭据，返回空字符串。
 */
export function gatewayOriginPattern(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return "";
  let url;
  try {
    url = new URL(normalized);
  } catch {
    return "";
  }
  let hostname = String(url.hostname || "");
  if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
  if (!hostname || hostname === "*") return "";
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `${url.protocol}//${host}/*`;
}

export function industryHeaders(code) {
  if (code == null || code === "") return {};
  if (typeof code !== "string" || !/^[0-9]{1,8}$/.test(code)) throw new Error("行业码必须是 1 到 8 位数字");
  return { "x-industry-code": code };
}

export function normalizeFlowReleaseConfig(raw = {}) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const baseUrl = normalizeBaseUrl(obj.baseUrl);
  const trustedPublicKeys = {};
  if (obj.trustedPublicKeys && typeof obj.trustedPublicKeys === "object") {
    for (const [kid, pub] of Object.entries(obj.trustedPublicKeys)) {
      const k = String(kid || "").trim();
      const v = String(pub || "").trim();
      if (k && v) trustedPublicKeys[k] = v;
    }
  }
  return {
    enabled: Boolean(obj.enabled && baseUrl),
    ...(obj.industryCode ? { industryCode: obj.industryCode } : {}),
    // 显式 false 才是可编辑。缺省字段在这里仍是 false；发行包是否锁定要看原始 JSON 的 locked !== false。
    locked: obj.locked === false ? false : Boolean(obj.locked),
    baseUrl,
    deviceId: String(obj.deviceId || "").trim(),
    accountSlot: String(obj.accountSlot || "").trim(),
    trustedPublicKeys,
    allowUnverifiedDev: Boolean(obj.allowUnverifiedDev),
  };
}

function normalizeRevokedToken(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isRevokedMarker(value) {
  return normalizeRevokedToken(value) === DEVICE_REVOKED_ERROR;
}

function hasExplicitNonDeviceError(body, err) {
  const tokens = [];
  if (body && typeof body === "object") {
    tokens.push(body.code, body.error);
    const inner = body.data && typeof body.data === "object" ? body.data : null;
    if (inner) tokens.push(inner.code, inner.error);
  }
  if (err && typeof err === "object") {
    tokens.push(err.code, err.error);
  }
  return tokens.some((value) => {
    const token = normalizeRevokedToken(value);
    return token !== "" && token !== DEVICE_REVOKED_ERROR;
  });
}

export function isDeviceRevokedResponse(status, body, err) {
  if (err && typeof err === "object") {
    if (err.name === "DeviceRevokedError") return true;
    if (isRevokedMarker(err.code) || isRevokedMarker(err.error)) return true;
  }
  if (body && typeof body === "object") {
    if (isRevokedMarker(body.error) || isRevokedMarker(body.code)) return true;
    const inner = body.data && typeof body.data === "object" ? body.data : null;
    if (inner && (isRevokedMarker(inner.error) || isRevokedMarker(inner.code))) return true;
  }
  const numericStatus = Number(status);
  const errStatus = err && typeof err === "object" ? Number(err.status) : NaN;
  const isGone = (Number.isFinite(numericStatus) && numericStatus === 410)
    || (Number.isFinite(errStatus) && errStatus === 410);
  if (isGone) {
    return !hasExplicitNonDeviceError(body, err);
  }
  return false;
}

export function extractRevokedDeviceId(body, err, fallback = "") {
  const candidates = [
    body?.deviceId,
    body?.device_id,
    body?.data?.deviceId,
    body?.data?.device_id,
    err?.deviceId,
    fallback,
  ];
  for (const item of candidates) {
    const clean = String(item || "").trim();
    if (clean) return clean;
  }
  return "";
}

export class DeviceRevokedError extends Error {
  constructor(
    message = "当前设备已被移除或撤销，已清理本地凭据；如需继续使用请点击重新连接。",
    { deviceId = "", status = null, code = DEVICE_REVOKED_CODE, error = DEVICE_REVOKED_ERROR, reason = "" } = {},
  ) {
    super(String(message || "当前设备已被移除或撤销，已清理本地凭据；如需继续使用请点击重新连接。"));
    this.name = "DeviceRevokedError";
    this.deviceId = String(deviceId || "").trim();
    this.status = Number.isFinite(Number(status)) && Number(status) > 0 ? Number(status) : null;
    this.code = String(code || DEVICE_REVOKED_CODE).trim() || DEVICE_REVOKED_CODE;
    this.error = String(error || DEVICE_REVOKED_ERROR).trim() || DEVICE_REVOKED_ERROR;
    this.reason = String(reason || this.error).trim();
  }
}

export function normalizeRevokedState(raw) {
  if (!raw || typeof raw !== "object" || raw.revoked !== true) return null;
  const serverRemoval = raw.serverRemoval && typeof raw.serverRemoval === "object"
    ? {
        outcome: String(raw.serverRemoval.outcome || "").trim(),
        remoteRemoved: Boolean(raw.serverRemoval.remoteRemoved),
        httpStatus: Number.isFinite(Number(raw.serverRemoval.httpStatus)) ? Number(raw.serverRemoval.httpStatus) : null,
        message: String(raw.serverRemoval.message || "").trim(),
        ...(raw.serverRemoval.receipt && typeof raw.serverRemoval.receipt === "object"
          ? { receipt: { ...raw.serverRemoval.receipt } }
          : {}),
      }
    : null;
  return {
    revoked: true,
    revokedAt: Number.isFinite(Number(raw.revokedAt)) ? Number(raw.revokedAt) : 0,
    revokedDeviceId: String(raw.revokedDeviceId || "").trim(),
    reason: String(raw.reason || DEVICE_REVOKED_ERROR).trim() || DEVICE_REVOKED_ERROR,
    scope: raw.scope === "relay" ? "relay" : "device",
    gatewayBase: String(raw.gatewayBase || "").trim().replace(/\/+$/, ""),
    generation: Number.isFinite(Number(raw.generation)) ? Number(raw.generation) : 0,
    ...(serverRemoval ? { serverRemoval } : {}),
  };
}
