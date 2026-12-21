import { RELAY_STATUS_STORAGE_KEY } from "../relay/identity.js";
import { chromeLocalStorageAdapter, clearDeviceScopedCache, withFlowReleaseDeviceLock } from "./cache.js";
import { createFlowReleaseClient, fetchGatewayIdentity, normalizeDeviceGeneration } from "./client.js";
import {
  DEVICE_REVOKED_CODE,
  DEVICE_REVOKED_ERROR,
  FLOW_RELEASE_STORAGE_KEYS,
  gatewayOriginPattern,
  industryHeaders,
  normalizeBaseUrl,
  normalizeFlowReleaseConfig,
  normalizeRevokedState,
  parseSemver,
} from "./contract.js";
import {
  detectBrowserProfileHint,
  detectBrowserVendor,
  FLOW_RELEASE_MESSAGES,
  FLOW_TASK_STORAGE_KEYS,
  normalizeDeviceName,
} from "./task-contract.js";

export { gatewayOriginPattern, normalizeBaseUrl, withFlowReleaseDeviceLock };
export const XHS_PILOT_FLOW_ID = "xhs-lead-discovery";
export const FLOW_RELEASE_DEVICE_ID_KEY = FLOW_RELEASE_STORAGE_KEYS.deviceId;
export const FLOW_RELEASE_DEVICE_NAME_KEY = FLOW_TASK_STORAGE_KEYS.deviceName;
export const FLOW_RELEASE_TASK_POLLING_KEY = FLOW_TASK_STORAGE_KEYS.taskPollingEnabled;
// 主动轮换（同一浏览器 profile 换新 deviceId）时记下旧 deviceId。task-poller 在下一次
// /tasks/poll 里以 replacedDeviceId 发给服务端，首个被接受的 2xx 响应后清除。
// healDeviceConflict（克隆冲突，旧 deviceId 仍归另一台活着的浏览器）绝不能写这个键。
export const FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY = "pagelens.flowRelease.pendingReplacedDeviceId.v1";
const CATALOG_UNAVAILABLE = "暂时无法读取远程工作流目录，请检查网关连接后重试。";
const CONFIG_CHANGED = "远程工作流配置已变更，请重新打开跨境助手侧栏。";
const INVALID_URL = "请输入有效的公司网关地址（https://...）。";
const PERMISSION_DENIED = "未授予访问该网关的 Chrome 权限，无法同步远程工作流。";
const PERMISSION_REQUIRED = "尚未授权访问公司网关，请点击「授权并连接」完成 Chrome 域权限授权。";
const CROSS_SITE_FORBIDDEN = "未授予访问该网关的 Chrome 域权限，请求被跨站保护拒绝，请先点击「授权并连接」。";
const AUTH_CONNECT = "未登录公司网关，请先点击「打开管理台 / 登录」登录后再点连接。";
const LOCKED = "当前企业发行包已锁定网关配置。";
const NO_SIGNING_KEYS = "未能从公司网关获取可用的签名公钥，请确认网关已配置活跃公钥后再连接。";
const DEVICE_REVOKED_MESSAGE = "当前设备已被移除或撤销，请重新连接。";
const CONFIG_FIELDS = Object.freeze([
  "enabled", "baseUrl", "deviceId", "accountSlot", "deviceName", "industryCode", "taskPollingEnabled", "trustedPublicKeys", "allowUnverifiedDev",
]);
const UNLOCKED_WHEN_PACKAGED = new Set(["deviceId", "accountSlot", "deviceName", "industryCode", "taskPollingEnabled"]);
const FORBIDDEN_KEY_IDS = new Set(["__proto__", "prototype", "constructor"]);

// 小红书试点只做只读获客与 CRM 入库。旧版触达额度、档位和开关一律丢弃，只保留 maxNotes 等只读上限。
const XHS_OUTREACH_CAP_KEYS = Object.freeze([
  "allowPrefill", "allow_prefill", "allowLiveSend", "allow_live_send",
  "maxPerRun", "max_per_run", "maxTier", "max_tier", "tier",
  "dmPerHour", "dm_per_hour", "dmPerDay", "dm_per_day",
  "commentPerHour", "comment_per_hour", "commentPerDay", "comment_per_day",
]);

function xhsPilotCap(paramsCap) {
  const cap = { ...rawObject(paramsCap) };
  for (const key of XHS_OUTREACH_CAP_KEYS) delete cap[key];
  return cap;
}

function randomDeviceId() {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `pl-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function createDeviceId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ? `pl-${uuid}` : randomDeviceId();
}

/**
 * 计算本次主动轮换要写入的 pendingReplacedDeviceId。
 * 若已有未确认的旧值，说明当前 deviceId 还没被服务端接受过（没有远端行），
 * 真正残留在服务端的是更早那条，所以保留旧值不覆盖。
 */
async function nextPendingReplacedDeviceId(store, previousDeviceId, nextDeviceId) {
  const previous = String(previousDeviceId || "").trim();
  if (!previous || previous === nextDeviceId) return "";
  const existing = await store.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY);
  const pending = typeof existing === "string" ? existing.trim() : "";
  if (pending && pending !== nextDeviceId) return pending;
  return previous;
}

/** 撤销恢复时：仅当服务端没能删除旧设备行（remoteRemoved === false）才需要让服务端顺带清理。 */
function revokedReplacementCandidate(revokedState) {
  const state = normalizeRevokedState(revokedState);
  if (!state?.revokedDeviceId) return "";
  return state.serverRemoval && state.serverRemoval.remoteRemoved === false ? state.revokedDeviceId : "";
}

/** reconnectDevice / connectGateway 换新 deviceId 时，应交给服务端替换的旧 deviceId。 */
function replacedDeviceCandidate(latest) {
  if (latest?.revokedState) return revokedReplacementCandidate(latest.revokedState);
  return String(latest?.deviceId || "").trim();
}

function shellUpgradeMessage(update) {
  const latest = typeof (update?.latestVersion || update?.latest) === "string"
    ? String(update.latestVersion || update.latest).trim()
    : "";
  return parseSemver(latest)
    ? `请升级 ZIP 壳后再打开此工作流。可用版本 ${latest}。`
    : "请升级 ZIP 壳后再打开此工作流。";
}

function rawObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * 发行包锁定后仍允许每个浏览器 / 指纹环境保存自己的 deviceId、accountSlot、deviceName
 * 和 taskPollingEnabled。allowUnverifiedDev 永远不能被本地存储打开。
 */
export function mergeFlowReleaseSettings({
  packaged,
  saved,
  storedDeviceId = "",
  storedDeviceName = "",
  storedPolling,
  storedRevokedState,
} = {}) {
  const packagedObj = rawObject(packaged);
  const savedObj = rawObject(saved);
  const revokedState = normalizeRevokedState(storedRevokedState);
  const locked = Boolean(normalizeFlowReleaseConfig(packagedObj).enabled && packagedObj.locked !== false);
  const deviceName = normalizeDeviceName(
    typeof savedObj.deviceName === "string"
      ? savedObj.deviceName
      : (typeof storedDeviceName === "string" ? storedDeviceName : ""),
  );
  const packagedBase = normalizeBaseUrl(packagedObj.baseUrl);
  const savedBase = normalizeBaseUrl(savedObj.baseUrl);
  const unlockedBaseChanged = Boolean(!locked && packagedBase && savedBase && savedBase !== packagedBase);
  const merged = locked
    ? {
        ...packagedObj,
        industryCode: savedObj.industryCode ?? packagedObj.industryCode ?? "",
        ...(typeof savedObj.deviceId === "string" && savedObj.deviceId.trim() ? { deviceId: savedObj.deviceId.trim() } : {}),
        ...(typeof savedObj.accountSlot === "string" && savedObj.accountSlot.trim() ? { accountSlot: savedObj.accountSlot.trim() } : {}),
        deviceName,
        trustedPublicKeys: { ...rawObject(packagedObj.trustedPublicKeys) },
        allowUnverifiedDev: false,
      }
    : {
        ...packagedObj,
        ...savedObj,
        deviceName,
        trustedPublicKeys: unlockedBaseChanged
          ? { ...rawObject(savedObj.trustedPublicKeys) }
          : {
              ...rawObject(packagedObj.trustedPublicKeys),
              ...rawObject(savedObj.trustedPublicKeys),
            },
        allowUnverifiedDev: false,
      };
  delete merged.revokedState;
  if (revokedState) {
    merged.deviceId = "";
  } else if (!String(merged.deviceId || "").trim()) {
    const stored = typeof storedDeviceId === "string" ? storedDeviceId.trim() : "";
    if (stored) merged.deviceId = stored;
  }
  const normalized = normalizeFlowReleaseConfig(merged);
  const pollingSource = Object.hasOwn(savedObj, "taskPollingEnabled") ? savedObj.taskPollingEnabled : storedPolling;
  return {
    ...merged,
    ...normalized,
    ...(revokedState ? { revokedState } : {}),
    deviceGeneration: normalizeDeviceGeneration(savedObj.deviceGeneration),
    deviceName,
    taskPollingEnabled: normalized.enabled ? pollingSource !== false : false,
    lockedByPackagedDefaults: locked,
  };
}

async function sendBackground(message) {
  try {
    return await globalThis.chrome?.runtime?.sendMessage?.(message);
  } catch {
    return null;
  }
}

function notifyFlowTaskConfigChanged() {
  void sendBackground({ type: "pl.flowTasks.configChanged" });
}

async function notifyDeviceChange(type, details, relayType) {
  const coordinated = await sendBackground({ ...details, type });
  const relay = relayType ? await sendBackground({
    ...details,
    type: relayType,
    flowDeviceChange: true,
    coordinatedByFlowTasks: coordinated?.ok === true,
  }) : null;
  return { coordinated, relay };
}

function daemonCleanupOf(reply) {
  const result = reply?.value ?? reply;
  if (typeof result?.daemonUnregistered !== "boolean" && typeof result?.daemonPending !== "boolean" &&
      typeof result?.daemonRunning !== "boolean") return null;
  return {
    unregistered: result.daemonUnregistered === true,
    pending: result.daemonPending === true,
    daemonRunning: result.daemonRunning ?? null,
  };
}

export async function persistDeviceRevocation({
  storage, deviceId, reason, scope, serverRemoval, gatewayBase, generation, requestGeneration, revokedAt = Date.now(), afterPersist,
} = {}) {
  return withFlowReleaseDeviceLock(async () => {
    const [saved, storedId, rawRevocation] = await Promise.all([
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
    ]);
    const savedConfig = rawObject(saved);
    if (requestGeneration !== undefined && requestGeneration !== normalizeDeviceGeneration(savedConfig.deviceGeneration)) {
      return null;
    }
    const prior = normalizeRevokedState(rawRevocation);
    const activeId = String(savedConfig.deviceId || storedId || "").trim();
    const revokedDeviceId = String(deviceId || prior?.revokedDeviceId || activeId || "").trim();
    const expectedId = prior ? prior.revokedDeviceId : activeId;
    const activeDeviceChanged = deviceId === "" && !prior && Boolean(activeId);
    if (activeDeviceChanged || (expectedId && revokedDeviceId !== expectedId)) return null;
    const result = normalizeRevokedState({
      revoked: true,
      revokedAt: prior?.revokedAt ?? revokedAt,
      revokedDeviceId,
      reason: reason === "device_removed" ? reason : prior?.reason || reason,
      scope: prior?.scope === "device" ? prior.scope : scope || prior?.scope,
      gatewayBase: prior?.gatewayBase || gatewayBase || savedConfig.baseUrl,
      generation: Math.max(prior?.generation || 0, Number(generation) || 1),
      serverRemoval: serverRemoval || rawRevocation?.serverRemoval,
    });
    // A missing HTTP response has no status. The shared normalizer coerces literal null to zero.
    const { httpStatus, ...removal } = result.serverRemoval || {};
    const hasHttpStatus = Number.isFinite(httpStatus) && httpStatus > 0;
    const persisted = result.serverRemoval
      ? { ...result, serverRemoval: hasHttpStatus ? result.serverRemoval : removal }
      : result;
    // Persist the terminal marker before releasing any stored identity.
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.revokedState, persisted);
    if (Object.hasOwn(savedConfig, "deviceId")) {
      const { deviceId: obsoleteId, ...next } = savedConfig;
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, next);
    }
    await storage.remove(FLOW_RELEASE_STORAGE_KEYS.deviceId);
    await storage.remove(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId);
    await clearDeviceScopedCache(revokedDeviceId, storage);
    const normalized = normalizeRevokedState(persisted);
    if (typeof afterPersist === "function") {
      await afterPersist(normalized);
    }
    return normalized;
  });
}

export async function rotateDeviceIdForDirect({ storage, expectedDeviceId = "" } = {}) {
  const store = storage || chromeLocalStorageAdapter();
  return withFlowReleaseDeviceLock(async () => {
    const [saved, storedId, rawRevocation] = await Promise.all([
      store.get(FLOW_RELEASE_STORAGE_KEYS.config),
      store.get(FLOW_RELEASE_STORAGE_KEYS.deviceId),
      store.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
    ]);
    if (normalizeRevokedState(rawRevocation)) {
      return { ok: false, rotated: false, code: "device_revoked", deviceId: "" };
    }
    const savedConfig = rawObject(saved);
    const previousDeviceId = String(savedConfig.deviceId || storedId || "").trim();
    const expected = String(expectedDeviceId || "").trim();
    if (expected && previousDeviceId && previousDeviceId !== expected) {
      return {
        ok: true,
        rotated: false,
        deviceId: previousDeviceId,
        previousDeviceId,
        deviceGeneration: normalizeDeviceGeneration(savedConfig.deviceGeneration),
      };
    }
    let nextId = createDeviceId();
    if (nextId === previousDeviceId) nextId = randomDeviceId();
    if (nextId === previousDeviceId) {
      return { ok: false, rotated: false, code: "device_id_conflict", deviceId: previousDeviceId };
    }
    const nextGeneration = normalizeDeviceGeneration(savedConfig.deviceGeneration) + 1;
    const pendingReplaced = await nextPendingReplacedDeviceId(store, previousDeviceId, nextId);
    // 先记下待替换的旧 deviceId，再切换身份：即使中途 SW 被回收，下一次轮询也能带上 replacedDeviceId。
    if (pendingReplaced) await store.set(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY, pendingReplaced);
    await store.set(FLOW_RELEASE_STORAGE_KEYS.config, {
      ...savedConfig,
      deviceId: nextId,
      deviceGeneration: nextGeneration,
    });
    await store.set(FLOW_RELEASE_DEVICE_ID_KEY, nextId);
    await store.set(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId, nextId);
    if (previousDeviceId) {
      await clearDeviceScopedCache(previousDeviceId, store);
    } else {
      await store.remove(FLOW_RELEASE_STORAGE_KEYS.cache);
      await store.remove(FLOW_RELEASE_STORAGE_KEYS.decisions);
    }
    return {
      ok: true,
      rotated: true,
      deviceId: nextId,
      previousDeviceId,
      deviceGeneration: nextGeneration,
    };
  });
}

function revokedFailure(revokedState) {
  return {
    ok: false,
    deviceRevoked: true,
    code: DEVICE_REVOKED_CODE,
    error: DEVICE_REVOKED_ERROR,
    status: null,
    deviceId: revokedState.revokedDeviceId,
    reason: revokedState.reason,
    message: DEVICE_REVOKED_MESSAGE,
  };
}

function canonicalBase(raw) {
  return normalizeBaseUrl(raw);
}

function isCgwAuthFailureEnvelope(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  const candidates = [json, json.data].filter(item => item && typeof item === "object" && !Array.isArray(item));
  for (const item of candidates) {
    const rawCode = String(item.code ?? "").trim();
    if (rawCode === "-702" || rawCode === "-401" || rawCode === "-403") return true;
    if (/^-\d+$/.test(rawCode)) {
      const msg = String(item.msg ?? item.message ?? item.error ?? "");
      if (/unauth|login|token|session|auth|登录|未登录|令牌|认证|失效|过期/i.test(msg)) {
        return true;
      }
    }
  }
  return false;
}

function isGatewayRejectedEnvelope(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return true;
  if (json.ok === false || json.success === false || Boolean(json.error)) return true;
  if (/^-\d+$/.test(String(json.code ?? "").trim())) return true;
  const inner = json.data;
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    if (inner.ok === false || inner.success === false || Boolean(inner.error)) return true;
    if (/^-\d+$/.test(String(inner.code ?? "").trim())) return true;
  }
  return false;
}

function sameConnection(left, right) {
  return left.deviceId === right.deviceId && left.baseUrl === right.baseUrl &&
    left.deviceGeneration === right.deviceGeneration &&
    (left.industryCode || "") === (right.industryCode || "");
}

function isRevokedKeyStatus(status) {
  if (status === 3 || status === "3") return true;
  return String(status ?? "").trim().toLowerCase() === "revoked";
}

function rememberKey(target, keyId, publicKey) {
  const id = String(keyId || "").trim();
  const value = String(publicKey || "").trim();
  if (!id || !value || FORBIDDEN_KEY_IDS.has(id)) return;
  target[id] = value;
}

function absorbKeyList(target, rejected, list) {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const keyId = String(entry.keyId || entry.key_id || entry.kid || "").trim();
    if (!keyId || FORBIDDEN_KEY_IDS.has(keyId)) continue;
    if (isRevokedKeyStatus(entry.status)) {
      rejected.add(keyId);
      delete target[keyId];
      continue;
    }
    rememberKey(target, keyId, entry.publicKey || entry.public_key || entry.spki);
  }
}

function absorbKeyMap(target, rejected, map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return;
  for (const [kid, pub] of Object.entries(map)) {
    if (typeof pub !== "string" || rejected.has(String(kid || "").trim())) continue;
    rememberKey(target, kid, pub);
  }
}

function collectSigningKeys(raw) {
  const target = {};
  const rejected = new Set();
  if (!raw || typeof raw !== "object") return target;
  if (Array.isArray(raw)) {
    absorbKeyList(target, rejected, raw);
    return target;
  }
  absorbKeyList(target, rejected, raw.keys);
  absorbKeyList(target, rejected, raw.keySet?.keys);
  absorbKeyList(target, rejected, raw.key_set?.keys);
  absorbKeyList(target, rejected, raw.data?.keys);
  absorbKeyList(target, rejected, raw.data?.keySet?.keys);
  absorbKeyList(target, rejected, raw.data?.key_set?.keys);
  if (Array.isArray(raw.data)) absorbKeyList(target, rejected, raw.data);
  absorbKeyMap(target, rejected, raw.signingKeys);
  absorbKeyMap(target, rejected, raw.trustedPublicKeys);
  absorbKeyMap(target, rejected, raw.data?.signingKeys);
  const structured = raw.keys != null || raw.keySet != null || raw.key_set != null
    || raw.signingKeys != null || raw.trustedPublicKeys != null || raw.data != null;
  if (!structured) absorbKeyMap(target, rejected, raw);
  for (const keyId of rejected) delete target[keyId];
  return target;
}

function plainKeys(map) {
  const target = {};
  absorbKeyMap(target, new Set(), map);
  return target;
}

async function readPackagedDefaults(runtime, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(runtime.getURL("flow-release-defaults.json"));
  } catch {
    // Standard builds omit the packaged defaults file.
    return {};
  }
  if (!response.ok) return {};
  const defaults = await response.json();
  if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) {
    throw new Error("工作流发布配置无效。");
  }
  return defaults;
}

async function requestGatewayHostPermission(baseUrl) {
  const pattern = gatewayOriginPattern(baseUrl);
  if (!pattern) return { ok: false, pattern: "" };
  const permissions = globalThis.chrome?.permissions;
  if (typeof permissions?.request !== "function") return { ok: true, pattern };
  if (typeof permissions.contains === "function") {
    try {
      if (await permissions.contains({ origins: [pattern] })) return { ok: true, pattern };
    } catch {
      // 查询失败时继续弹窗，避免把已授权的主机误判成拒绝。
    }
  }
  try {
    const granted = await permissions.request({ origins: [pattern] });
    return { ok: granted === true, pattern };
  } catch {
    return { ok: false, pattern };
  }
}

export async function createSidepanelFlowRelease() {
  const { runtime, storage: chromeStorage } = globalThis.chrome;
  const fetchImpl = globalThis.fetch.bind(globalThis);
  const defaults = readPackagedDefaults(runtime, fetchImpl);
  const storage = chromeLocalStorageAdapter(chromeStorage.local);
  let liveEnabled = false;
  let lastIdentity = null;
  let industryClearSeq = 0;

  async function clearStaleIndustryCode(staleCode) {
    const clean = String(staleCode || "").trim();
    if (!clean) return false;
    const cleared = await withFlowReleaseDeviceLock(async () => {
      const [packagedRaw, savedRaw] = await Promise.all([
        defaults,
        storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      ]);
      const saved = rawObject(savedRaw);
      const packaged = rawObject(packagedRaw);
      const effective = Object.hasOwn(saved, "industryCode") ? saved.industryCode : packaged.industryCode;
      if (String(effective ?? "").trim() !== clean) return false;
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode: "" });
      lastIdentity = null;
      industryClearSeq += 1;
      return true;
    });
    if (cleared) notifyFlowTaskConfigChanged();
    return cleared;
  }

  async function readConfigUnlocked({ createMissing = true } = {}) {
    const [packagedRaw, savedRaw, storedDeviceId, storedDeviceName, storedPolling, storedRevokedState] = await Promise.all([
      defaults,
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storage.get(FLOW_RELEASE_DEVICE_NAME_KEY),
      storage.get(FLOW_RELEASE_TASK_POLLING_KEY),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
    ]);
    const merged = mergeFlowReleaseSettings({
      packaged: packagedRaw,
      saved: savedRaw,
      storedDeviceId,
      storedDeviceName,
      storedPolling,
      storedRevokedState,
    });
    if (createMissing && merged.enabled && !merged.deviceId && !merged.revokedState) {
      const deviceId = createDeviceId();
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId, deviceId);
      await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
      merged.deviceId = deviceId;
    }
    return merged;
  }

  function readConfig(options) {
    return withFlowReleaseDeviceLock(() => readConfigUnlocked(options));
  }

  async function isLockedByPackagedDefaults() {
    const raw = rawObject(await defaults);
    const packaged = normalizeFlowReleaseConfig(raw);
    return Boolean(packaged.enabled && raw.locked !== false);
  }

  async function hostPermissionGranted(baseUrl) {
    const contains = globalThis.chrome?.permissions?.contains;
    if (typeof contains !== "function") return true;
    const pattern = gatewayOriginPattern(baseUrl);
    if (!pattern) return false;
    try {
      return Boolean(await contains({ origins: [pattern] }));
    } catch {
      return false;
    }
  }

  async function fetchCurrentIdentity(baseUrl, industryCode, options) {
    lastIdentity = null;
    let before = await readConfig();
    if (before.revokedState || before.baseUrl !== baseUrl || (before.industryCode || "") !== (industryCode || "")) return null;
    const clearSeqBefore = industryClearSeq;
    const identity = await fetchGatewayIdentity(baseUrl, fetchImpl, industryCode, {
      ...options,
      onClearIndustryCode: (staleCode) => clearStaleIndustryCode(staleCode),
    });
    const after = await readConfig();
    if (after.revokedState) return null;
    if (industryClearSeq !== clearSeqBefore && before.industryCode && !after.industryCode
      && after.deviceId === before.deviceId && after.baseUrl === before.baseUrl
      && after.deviceGeneration === before.deviceGeneration) {
      before = after;
    }
    if (!sameConnection(after, before)) return null;
    lastIdentity = { deviceId: after.deviceId, value: identity };
    return identity;
  }

  async function statusOf() {
    const merged = await readConfig();
    const config = normalizeFlowReleaseConfig(merged);
    liveEnabled = config.enabled;
    const manifestVersion = typeof runtime.getManifest === "function" ? String(runtime.getManifest()?.version || "").trim() : "";
    return {
      enabled: config.enabled,
      lockedByPackagedDefaults: merged.lockedByPackagedDefaults,
      shellVersion: manifestVersion,
      baseUrl: config.baseUrl,
      deviceId: config.deviceId,
      accountSlot: config.accountSlot,
      industryCode: config.industryCode || "",
      deviceName: merged.deviceName || "",
      taskPollingEnabled: merged.taskPollingEnabled === true,
      browserVendor: detectBrowserVendor(),
      browserProfileHint: detectBrowserProfileHint(),
      identity: config.enabled && !merged.revokedState && lastIdentity?.deviceId === config.deviceId
        ? lastIdentity.value
        : null,
      revokedState: merged.revokedState ?? null,
      trustedKeyIds: Object.keys(config.trustedPublicKeys).sort(),
      hasHostPermission: await hostPermissionGranted(config.baseUrl),
      opsUrl: config.baseUrl ? `${config.baseUrl}/ai-agent-web/ops` : "",
    };
  }

  async function persistConfig(patch, expectedConnection) {
    return withFlowReleaseDeviceLock(async () => {
      if (expectedConnection) {
        const current = await readConfigUnlocked({ createMissing: false });
        if (current.revokedState || current.lockedByPackagedDefaults || !sameConnection(current, expectedConnection)) {
          return normalizeFlowReleaseConfig(current);
        }
      }
      const [current, rawRevocation] = await Promise.all([
        storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
        storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
      ]);
      const base = { ...rawObject(current) };
      const next = { ...patch };
      if (normalizeRevokedState(rawRevocation)) {
        delete next.deviceId;
        delete base.deviceId;
      }
      if (Object.hasOwn(next, "industryCode")) {
        industryHeaders(next.industryCode);
        if (next.industryCode !== base.industryCode) lastIdentity = null;
      }
      if (Object.hasOwn(next, "deviceName")) {
        next.deviceName = normalizeDeviceName(next.deviceName);
        await storage.set(FLOW_RELEASE_DEVICE_NAME_KEY, next.deviceName);
      }
      if (Object.hasOwn(next, "taskPollingEnabled")) {
        next.taskPollingEnabled = next.taskPollingEnabled !== false;
        await storage.set(FLOW_RELEASE_TASK_POLLING_KEY, next.taskPollingEnabled);
      }
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...base, ...next });
      if (Object.hasOwn(next, "deviceId")) {
        const deviceId = String(next.deviceId || "").trim();
        if (deviceId) await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
      }
      const normalized = normalizeFlowReleaseConfig(await readConfigUnlocked());
      liveEnabled = normalized.enabled;
      return normalized;
    });
  }

  async function fetchActiveSigningKeys(cleanBase, { allowEmpty = false } = {}) {
    let response;
    try {
      const init = {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: "{}",
      };
      if (typeof AbortSignal?.timeout === "function") init.signal = AbortSignal.timeout(10_000);
      response = await fetchImpl(`${cleanBase}/api/pagelens/flows/keys`, init);
    } catch (error) {
      return { ok: false, code: "network", message: error?.message || "无法连接公司网关。" };
    }
    let json = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (response.status === 403 && [json, json?.data].some(item => String(item?.code ?? "").trim() === "cross_site_forbidden")) {
      return { ok: false, code: "cross_site_forbidden", message: CROSS_SITE_FORBIDDEN };
    }
    if (response.status === 401 || response.status === 403 || isCgwAuthFailureEnvelope(json)) {
      return { ok: false, code: "auth_required", message: AUTH_CONNECT };
    }
    const keys = collectSigningKeys(json);
    if (!response.ok) {
      return { ok: false, code: "no_signing_keys", message: NO_SIGNING_KEYS };
    }
    if (!Object.keys(keys).length) {
      if (allowEmpty && !isGatewayRejectedEnvelope(json)) {
        return { ok: true, keys: {} };
      }
      return { ok: false, code: "no_signing_keys", message: NO_SIGNING_KEYS };
    }
    return { ok: true, keys };
  }

  try {
    liveEnabled = normalizeFlowReleaseConfig(await readConfig()).enabled;
  } catch {
    // 读不到配置时保持远程面 fail-closed，避免把未确认的目录当成纯本地。
    liveEnabled = true;
  }

  const client = createFlowReleaseClient({
    storage,
    getConfig: readConfig,
    getIdentity: fetchCurrentIdentity,
    getShellVersion: () => runtime.getManifest().version,
    fetchImpl,
    onClearIndustryCode: ({ industryCode }) => clearStaleIndustryCode(industryCode),
    async onDeviceRevoked({ deviceId, reason, requestGeneration, reportedDeviceId }) {
      const revokedState = await markDeviceRevoked({ deviceId, reason, requestGeneration });
      if (!revokedState) return false;
      await notifyDeviceChange(FLOW_RELEASE_MESSAGES.REMOVE_DEVICE, {
        deviceId: revokedState.revokedDeviceId,
        reason: revokedState.reason,
        scope: revokedState.scope,
        gatewayBase: revokedState.gatewayBase,
        revokedState,
        requestGeneration,
        ...(reportedDeviceId ? { reportedDeviceId } : {}),
        unregister: false,
      });
      const current = await readConfig({ createMissing: false });
      return current.deviceGeneration === requestGeneration;
    },
  });

  async function markDeviceRevoked({ deviceId, reason, scope = "device", serverRemoval, gatewayBase, requestGeneration } = {}) {
    const current = await readConfig({ createMissing: false });
    const revokedState = await persistDeviceRevocation({
      storage,
      deviceId: deviceId ?? current.revokedState?.revokedDeviceId ?? current.deviceId,
      reason,
      scope,
      serverRemoval,
      gatewayBase: gatewayBase || current.baseUrl,
      requestGeneration,
    });
    if (revokedState) lastIdentity = null;
    return revokedState;
  }

  async function removeDevice({ signal } = {}) {
    const current = await readConfig({ createMissing: false });
    const { deviceId, baseUrl } = current;
    let serverRemoval = current.revokedState?.serverRemoval ?? {
      remoteRemoved: false,
      outcome: "offline",
      httpStatus: null,
      message: "未能连接网关移除设备。",
    };
    if (deviceId && baseUrl) {
      try {
        const deletionClient = createFlowReleaseClient({
          storage,
          getConfig: current,
          fetchImpl,
          onClearIndustryCode: ({ industryCode }) => clearStaleIndustryCode(industryCode),
        });
        serverRemoval = await deletionClient.deleteDevice({ deviceId, signal });
      } catch (error) {
        serverRemoval = { ...serverRemoval, message: error?.message || serverRemoval.message };
      }
    }
    const revokedState = await markDeviceRevoked({
      deviceId: deviceId || current.revokedState?.revokedDeviceId || "",
      reason: "device_removed",
      scope: "device",
      serverRemoval,
      gatewayBase: baseUrl,
      requestGeneration: current.deviceGeneration,
    });
    let daemonCleanup = null;
    if (revokedState) {
      const { coordinated, relay } = await notifyDeviceChange(FLOW_RELEASE_MESSAGES.REMOVE_DEVICE, {
        deviceId: revokedState.revokedDeviceId,
        gatewayBase: revokedState.gatewayBase,
        reason: revokedState.reason,
        scope: revokedState.scope,
        revokedState,
        serverRemoval,
        requestGeneration: current.deviceGeneration,
        clearVaultIfLast: true,
        // Return the daemon receipt through the serialized Flow Tasks RPC.
        cleanupDaemon: true,
        unregister: false,
      }, "pl.relay.unregister");
      daemonCleanup = daemonCleanupOf(coordinated) ?? daemonCleanupOf(relay);
    }
    return {
      ok: Boolean(revokedState),
      localCleared: Boolean(revokedState),
      remoteRemoved: serverRemoval.remoteRemoved === true,
      outcome: serverRemoval.outcome,
      httpStatus: serverRemoval.httpStatus ?? null,
      receipt: serverRemoval.receipt ?? null,
      message: serverRemoval.message || "",
      revokedState,
      ...(daemonCleanup ? { daemonCleanup } : {}),
    };
  }

  async function reconnectDevice({ baseUrl, userGesture = true } = {}) {
    const current = await readConfig({ createMissing: false });
    const rawRequested = baseUrl != null ? String(baseUrl).trim() : "";
    const locked = current.lockedByPackagedDefaults;
    if (!locked && rawRequested && !canonicalBase(rawRequested)) {
      return { ok: false, code: "invalid_url", message: INVALID_URL };
    }
    const requested = rawRequested ? canonicalBase(rawRequested) : "";
    const target = locked ? current.baseUrl : requested || current.baseUrl;
    if (target) {
      if (!gatewayOriginPattern(target)) return { ok: false, code: "invalid_url", message: INVALID_URL };
      if (userGesture) {
        const permission = await requestGatewayHostPermission(target);
        if (!permission.ok) return { ok: false, code: "permission_denied", message: PERMISSION_DENIED };
      } else if (!await hostPermissionGranted(target)) {
        return { ok: false, code: "permission_required", message: PERMISSION_REQUIRED };
      }
    }
    const deviceId = await withFlowReleaseDeviceLock(async () => {
      const latest = await readConfigUnlocked({ createMissing: false });
      const relayStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
      const relayRevoked = relayStatus?.state === "revoked" || relayStatus?.revoked === true;
      const previousIds = [latest.deviceId, latest.revokedState?.revokedDeviceId, relayRevoked && relayStatus.deviceId];
      let nextId = createDeviceId();
      if (previousIds.includes(nextId)) nextId = randomDeviceId();
      if (previousIds.includes(nextId)) return "";
      const saved = rawObject(await storage.get(FLOW_RELEASE_STORAGE_KEYS.config));
      const gatewayPatch = !locked && target
        ? { enabled: true, baseUrl: target, ...(target !== latest.baseUrl ? { industryCode: "" } : {}) }
        : {};
      const pendingReplaced = await nextPendingReplacedDeviceId(storage, replacedDeviceCandidate(latest), nextId);
      // Install the new identity and retire the old Relay snapshot in the same write.
      await chromeStorage.local.set({
        [FLOW_RELEASE_STORAGE_KEYS.config]: {
          ...saved,
          ...gatewayPatch,
          deviceId: nextId,
          deviceGeneration: latest.deviceGeneration + 1,
        },
        [FLOW_RELEASE_DEVICE_ID_KEY]: nextId,
        [FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId]: nextId,
        ...(pendingReplaced ? { [FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY]: pendingReplaced } : {}),
        ...(relayRevoked ? { [RELAY_STATUS_STORAGE_KEY]: null } : {}),
      });
      await storage.remove(FLOW_RELEASE_STORAGE_KEYS.revokedState);
      lastIdentity = null;
      return nextId;
    });
    if (!deviceId) return { ok: false, code: "device_id_conflict", message: "无法生成新设备标识，请重试。" };
    await notifyDeviceChange(FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE, { deviceId }, "pl.relay.reconnect");
    return { ok: true, deviceId, status: await statusOf() };
  }

  async function saveConfig(patch) {
    const locked = await isLockedByPackagedDefaults();
    const source = rawObject(patch);
    const next = {};
    for (const key of CONFIG_FIELDS) {
      if (!Object.hasOwn(source, key)) continue;
      if (locked && !UNLOCKED_WHEN_PACKAGED.has(key)) continue;
      next[key] = source[key];
    }
    if (Object.keys(next).length) {
      const saved = await persistConfig(next);
      notifyFlowTaskConfigChanged();
      return saved;
    }
    const normalized = normalizeFlowReleaseConfig(await readConfig());
    liveEnabled = normalized.enabled;
    return normalized;
  }

  return {
    get enabled() {
      return liveEnabled;
    },
    readConfig,
    getState: statusOf,
    getStatus: statusOf,
    saveConfig,
    markDeviceRevoked,
    removeDevice,
    reconnectDevice,
    async rotateDeviceIdForDirect(options = {}) {
      const result = await rotateDeviceIdForDirect({ storage, ...options });
      if (result.ok && result.rotated) {
        lastIdentity = null;
        notifyFlowTaskConfigChanged();
      }
      return { ...result, status: await statusOf() };
    },
    async listIndustries() {
      const config = normalizeFlowReleaseConfig(await readConfig());
      if (!config.enabled || !config.baseUrl || !(await hostPermissionGranted(config.baseUrl))) {
        throw new Error("请先授权并连接公司网关。");
      }
      const response = await fetchImpl(`${config.baseUrl}/api/identity/editions`, {
        method: "GET", credentials: "include", cache: "no-store", redirect: "error",
        headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`无法读取行业列表（HTTP ${response.status}）。`);
      const body = await response.json();
      const rows = body?.editions ?? body?.data?.editions;
      if (!Array.isArray(rows)) throw new Error("请检查 Tengo 登录状态后重试。");
      return rows.filter(row => row?.enabled !== false && /^0-[0-9]{1,8}$/.test(row?.value))
        .map(row => ({
          code: row.value.slice(2),
          label: String(row.label || row.value).slice(0, 80),
          ...(row.active === true ? { active: true } : {}),
          ...(row.default === true || row.isDefault === true ? { isDefault: true } : {}),
          ...(row.builtin === true ? { builtin: true } : {}),
        }));
    },
    async reportFlowEvent(event, info) {
      try {
        return await client.reportFlowEvent(event, info);
      } catch {
        return { ok: false, code: "report_failed" };
      }
    },
    async checkGatewayPermission(baseUrl) {
      const target = baseUrl == null ? normalizeFlowReleaseConfig(await readConfig()).baseUrl : baseUrl;
      const pattern = gatewayOriginPattern(target);
      if (!pattern) return { ok: false, pattern: "" };
      const contains = globalThis.chrome?.permissions?.contains;
      if (typeof contains !== "function") return { ok: true, pattern };
      try {
        return { ok: Boolean(await contains({ origins: [pattern] })), pattern };
      } catch {
        return { ok: false, pattern };
      }
    },
    async connectGateway(options = {}) {
      const source = rawObject(options);
      const merged = await readConfig({ createMissing: false });
      const current = normalizeFlowReleaseConfig(merged);
      const locked = await isLockedByPackagedDefaults();
      const rawRequested = Object.hasOwn(source, "baseUrl") ? String(source.baseUrl ?? "").trim() : "";
      const requested = rawRequested ? canonicalBase(rawRequested) : "";
      if (locked && rawRequested && requested !== current.baseUrl) {
        return { ok: false, code: "locked", message: LOCKED };
      }
      if (rawRequested && !requested) return { ok: false, code: "invalid_url", message: INVALID_URL };
      const target = requested || current.baseUrl;
      if (!gatewayOriginPattern(target)) return { ok: false, code: "invalid_url", message: INVALID_URL };
      const permission = await requestGatewayHostPermission(target);
      if (!permission.ok) return { ok: false, code: "permission_denied", message: PERMISSION_DENIED };
      const hasEmbeddedKeys = locked && Object.keys(current.trustedPublicKeys).length > 0;
      const provided = collectSigningKeys(source.signingKeys);
      let keys = Object.keys(provided).length ? provided : null;
      if (!keys) {
        if (source.fetchKeys === false) {
          if (hasEmbeddedKeys) keys = {};
          else return { ok: false, code: "no_signing_keys", message: NO_SIGNING_KEYS };
        } else {
          const fetched = await fetchActiveSigningKeys(target, { allowEmpty: hasEmbeddedKeys });
          if (!fetched.ok) return fetched;
          keys = fetched.keys;
        }
      }
      const baseChanged = !locked && target !== current.baseUrl;
      const trustedPublicKeys = baseChanged
        ? plainKeys(keys)
        : plainKeys({ ...current.trustedPublicKeys, ...keys });
      if (!Object.keys(trustedPublicKeys).length) {
        return { ok: false, code: "no_signing_keys", message: NO_SIGNING_KEYS };
      }
      if (merged.revokedState) {
        const nextDeviceId = await withFlowReleaseDeviceLock(async () => {
          const latest = await readConfigUnlocked({ createMissing: false });
          const relayStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
          const relayRevoked = relayStatus?.state === "revoked" || relayStatus?.revoked === true;
          const previousIds = [latest.deviceId, latest.revokedState?.revokedDeviceId, relayRevoked && relayStatus.deviceId];
          let nextId = createDeviceId();
          if (previousIds.includes(nextId)) nextId = randomDeviceId();
          if (previousIds.includes(nextId)) return "";
          const saved = rawObject(await storage.get(FLOW_RELEASE_STORAGE_KEYS.config));
          const nextConfig = locked
            ? { ...saved, deviceId: nextId, deviceGeneration: latest.deviceGeneration + 1 }
            : {
                ...saved,
                enabled: true,
                baseUrl: target,
                trustedPublicKeys,
                ...(target !== latest.baseUrl ? { industryCode: "" } : {}),
                deviceId: nextId,
                deviceGeneration: latest.deviceGeneration + 1,
              };
          const pendingReplaced = await nextPendingReplacedDeviceId(storage, replacedDeviceCandidate(latest), nextId);
          await chromeStorage.local.set({
            [FLOW_RELEASE_STORAGE_KEYS.config]: nextConfig,
            [FLOW_RELEASE_DEVICE_ID_KEY]: nextId,
            [FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId]: nextId,
            ...(pendingReplaced ? { [FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY]: pendingReplaced } : {}),
            ...(relayRevoked ? { [RELAY_STATUS_STORAGE_KEY]: null } : {}),
          });
          await storage.remove(FLOW_RELEASE_STORAGE_KEYS.revokedState);
          lastIdentity = null;
          return nextId;
        });
        if (!nextDeviceId) return { ok: false, code: "device_id_conflict", message: "无法生成新设备标识，请重试。" };
        liveEnabled = true;
        await notifyDeviceChange(FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE, { deviceId: nextDeviceId }, "pl.relay.reconnect");
        notifyFlowTaskConfigChanged();
        return { ok: true, deviceId: nextDeviceId, status: await statusOf() };
      }
      if (locked) {
        liveEnabled = true;
        notifyFlowTaskConfigChanged();
        return { ok: true, status: await statusOf() };
      }
      await persistConfig({ enabled: true, baseUrl: target, trustedPublicKeys, ...(target !== current.baseUrl ? { industryCode: "" } : {}) });
      liveEnabled = true;
      notifyFlowTaskConfigChanged();
      return { ok: true, status: await statusOf() };
    },
    async disconnectGateway() {
      if (await isLockedByPackagedDefaults()) return { ok: false, code: "locked", message: LOCKED };
      await persistConfig({ enabled: false });
      liveEnabled = false;
      lastIdentity = null;
      notifyFlowTaskConfigChanged();
      return { ok: true, status: await statusOf() };
    },
    async refreshSigningKeys(options) {
      const current = await readConfig();
      const result = await client.refreshSigningKeys(options);
      if (result?.ok && !current.lockedByPackagedDefaults) {
        const trustedPublicKeys = plainKeys(result.keys);
        if (Object.keys(trustedPublicKeys).length) await persistConfig({ trustedPublicKeys }, current);
      }
      return result;
    },
    async fetchCatalog(options) {
      let merged;
      let config;
      try {
        merged = await readConfig();
        config = normalizeFlowReleaseConfig(merged);
        liveEnabled = config.enabled;
      } catch {
        return liveEnabled
          ? { mode: "remote", flows: [], message: CONFIG_CHANGED }
          : { mode: "local" };
      }
      if (merged.revokedState) return { ...revokedFailure(merged.revokedState), mode: "remote", flows: [] };
      if (!config.enabled) {
        if (await isLockedByPackagedDefaults()) return { mode: "remote", flows: [], message: CONFIG_CHANGED };
        return { mode: "local" };
      }
      const contains = globalThis.chrome?.permissions?.contains;
      if (typeof contains === "function") {
        const pattern = gatewayOriginPattern(config.baseUrl);
        let granted = false;
        if (pattern) {
          try {
            granted = Boolean(await contains({ origins: [pattern] }));
          } catch {
            granted = false;
          }
        }
        if (!granted) {
          return { mode: "remote", ok: false, flows: [], code: "permission_required", message: PERMISSION_REQUIRED };
        }
      }
      const clearSeqBefore = industryClearSeq;
      const result = await client.fetchCatalog(options);
      if (result.mode === "local") {
        if (await isLockedByPackagedDefaults()) return { mode: "remote", flows: [], message: CONFIG_CHANGED };
        return result;
      }
      if (!result.ok) {
        if (result.deviceRevoked) return { ...result, mode: "remote", flows: [], message: DEVICE_REVOKED_MESSAGE };
        if (result.code === "auth_required") {
          lastIdentity = null;
          return {
            ...result,
            mode: "remote",
            ok: false,
            flows: [],
            code: "auth_required",
            message: result.message || result.reason || "",
          };
        }
        if (result.code === "cross_site_forbidden") {
          return {
            ...result,
            mode: "remote",
            ok: false,
            flows: [],
            code: "cross_site_forbidden",
            message: result.message || result.reason || CROSS_SITE_FORBIDDEN,
          };
        }
        return { ...result, flows: [], message: CATALOG_UNAVAILABLE };
      }
      if (industryClearSeq !== clearSeqBefore && merged.industryCode) {
        const refreshed = await readConfig();
        if (refreshed.revokedState) return { ...revokedFailure(refreshed.revokedState), mode: "remote", flows: [] };
        if (!refreshed.industryCode && refreshed.deviceId === merged.deviceId
          && refreshed.baseUrl === merged.baseUrl && refreshed.deviceGeneration === merged.deviceGeneration) {
          merged = refreshed;
          config = normalizeFlowReleaseConfig(refreshed);
        }
      }
      const clearSeqBeforeIdentity = industryClearSeq;
      const identity = await fetchCurrentIdentity(config.baseUrl, config.industryCode, options).catch(() => null);
      const current = await readConfig();
      if (current.revokedState) return { ...revokedFailure(current.revokedState), mode: "remote", flows: [] };
      if (industryClearSeq !== clearSeqBeforeIdentity && merged.industryCode && !current.industryCode
        && current.deviceId === merged.deviceId && current.baseUrl === merged.baseUrl
        && current.deviceGeneration === merged.deviceGeneration) {
        merged = current;
      }
      if (!sameConnection(current, merged)) {
        return { mode: "remote", ok: false, flows: [], message: CONFIG_CHANGED };
      }
      const enriched = identity ? { ...result, identity } : result;
      if (!enriched.shellUpdate?.required) return enriched;
      return {
        ...enriched,
        message: shellUpgradeMessage(enriched.shellUpdate),
        flows: enriched.flows.map(flow => flow.decision === "allow"
          ? { ...flow, decision: "deny_shell_too_old" }
          : flow),
      };
    },
    async prepareWorkflow(flowId, options) {
      let merged;
      let config;
      try {
        merged = await readConfig();
        config = normalizeFlowReleaseConfig(merged);
        liveEnabled = config.enabled;
      } catch {
        if (liveEnabled || await isLockedByPackagedDefaults()) return { allowed: false, message: CONFIG_CHANGED };
        return { mode: "local", allowed: true, payload: null, paramsCap: null };
      }
      if (merged.revokedState) return { ...revokedFailure(merged.revokedState), mode: "remote", allowed: false };
      if (!config.enabled) {
        if (await isLockedByPackagedDefaults()) return { allowed: false, message: CONFIG_CHANGED };
        return { mode: "local", allowed: true, payload: null, paramsCap: null };
      }
      const result = await client.prepareFlowExecution(flowId, options);
      if (result.mode === "local") {
        if (await isLockedByPackagedDefaults()) return { allowed: false, message: CONFIG_CHANGED };
        return result;
      }
      if (result.upgradeRequired && result.decision !== "deny_shell_too_new") {
        return { ...result, message: shellUpgradeMessage(result.shellUpdate) };
      }
      if (!result.allowed || flowId !== XHS_PILOT_FLOW_ID) return result;
      return {
        ...result,
        paramsCap: xhsPilotCap(result.paramsCap),
      };
    },
  };
}
