import { chromeLocalStorageAdapter } from "./cache.js";
import { createFlowReleaseClient, fetchGatewayIdentity } from "./client.js";
import { FLOW_RELEASE_STORAGE_KEYS, industryHeaders, gatewayOriginPattern, normalizeFlowReleaseConfig, parseSemver } from "./contract.js";
import { detectBrowserProfileHint, detectBrowserVendor, FLOW_TASK_STORAGE_KEYS, normalizeDeviceName } from "./task-contract.js";

export { gatewayOriginPattern };
export const XHS_PILOT_FLOW_ID = "xhs-lead-discovery";
export const FLOW_RELEASE_DEVICE_ID_KEY = "pagelens.flowRelease.deviceId.v1";
export const FLOW_RELEASE_DEVICE_NAME_KEY = FLOW_TASK_STORAGE_KEYS.deviceName;
export const FLOW_RELEASE_TASK_POLLING_KEY = FLOW_TASK_STORAGE_KEYS.taskPollingEnabled;
const CATALOG_UNAVAILABLE = "暂时无法读取远程工作流目录，请检查网关连接后重试。";
const CONFIG_CHANGED = "远程工作流配置已变更，请重新打开 PageLens 侧栏。";
const INVALID_URL = "请输入有效的公司网关地址（https://...）。";
const PERMISSION_DENIED = "未授予访问该网关的 Chrome 权限，无法同步远程工作流。";
const PERMISSION_REQUIRED = "尚未授权访问公司网关，请点击「授权并连接」完成 Chrome 域权限授权。";
const AUTH_CONNECT = "未登录公司网关，请先点击「打开管理台 / 登录」登录后再点连接。";
const LOCKED = "当前企业发行包已锁定网关配置。";
const NO_SIGNING_KEYS = "未能从公司网关获取可用的签名公钥，请确认网关已配置活跃公钥后再连接。";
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

function createDeviceId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ? `pl-${uuid}` : `pl-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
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
} = {}) {
  const packagedObj = rawObject(packaged);
  const savedObj = rawObject(saved);
  const locked = Boolean(normalizeFlowReleaseConfig(packagedObj).enabled && packagedObj.locked !== false);
  const deviceName = normalizeDeviceName(
    typeof savedObj.deviceName === "string"
      ? savedObj.deviceName
      : (typeof storedDeviceName === "string" ? storedDeviceName : ""),
  );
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
        trustedPublicKeys: {
          ...rawObject(packagedObj.trustedPublicKeys),
          ...rawObject(savedObj.trustedPublicKeys),
        },
        allowUnverifiedDev: false,
      };
  if (!String(merged.deviceId || "").trim()) {
    const stored = typeof storedDeviceId === "string" ? storedDeviceId.trim() : "";
    if (stored) merged.deviceId = stored;
  }
  const normalized = normalizeFlowReleaseConfig(merged);
  const pollingSource = Object.hasOwn(savedObj, "taskPollingEnabled") ? savedObj.taskPollingEnabled : storedPolling;
  return {
    ...merged,
    ...normalized,
    deviceName,
    taskPollingEnabled: normalized.enabled ? pollingSource !== false : false,
    lockedByPackagedDefaults: locked,
  };
}

function notifyFlowTaskConfigChanged() {
  try {
    const send = globalThis.chrome?.runtime?.sendMessage;
    if (typeof send !== "function") return;
    const result = send({ type: "pl.flowTasks.configChanged" });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // 侧栏通知 SW 失败时，下一轮 alarm 仍会读到已保存的配置。
  }
}

function canonicalBase(raw) {
  return String(raw ?? "").trim().replace(/\/+$/, "");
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
  absorbKeyList(target, rejected, raw.data?.keys);
  if (Array.isArray(raw.data)) absorbKeyList(target, rejected, raw.data);
  absorbKeyMap(target, rejected, raw.signingKeys);
  absorbKeyMap(target, rejected, raw.trustedPublicKeys);
  absorbKeyMap(target, rejected, raw.data?.signingKeys);
  const structured = raw.keys != null || raw.signingKeys != null || raw.trustedPublicKeys != null || raw.data != null;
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

  async function readConfig() {
    const [packagedRaw, savedRaw, storedDeviceId, storedDeviceName, storedPolling] = await Promise.all([
      defaults,
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storage.get(FLOW_RELEASE_DEVICE_NAME_KEY),
      storage.get(FLOW_RELEASE_TASK_POLLING_KEY),
    ]);
    const merged = mergeFlowReleaseSettings({
      packaged: packagedRaw,
      saved: savedRaw,
      storedDeviceId,
      storedDeviceName,
      storedPolling,
    });
    if (merged.enabled && !merged.deviceId) {
      let deviceId = typeof storedDeviceId === "string" ? storedDeviceId.trim() : "";
      if (!deviceId) {
        deviceId = createDeviceId();
        await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
      }
      merged.deviceId = deviceId;
    }
    return merged;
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

  async function fetchCurrentIdentity(baseUrl, industryCode) {
    lastIdentity = null;
    lastIdentity = await fetchGatewayIdentity(baseUrl, fetchImpl, industryCode);
    return lastIdentity;
  }

  async function statusOf() {
    const raw = rawObject(await defaults);
    const packaged = normalizeFlowReleaseConfig(raw);
    const merged = await readConfig();
    const config = normalizeFlowReleaseConfig(merged);
    liveEnabled = config.enabled;
    const manifestVersion = typeof runtime.getManifest === "function" ? String(runtime.getManifest()?.version || "").trim() : "";
    return {
      enabled: config.enabled,
      lockedByPackagedDefaults: Boolean(packaged.enabled && raw.locked !== false),
      shellVersion: manifestVersion,
      baseUrl: config.baseUrl,
      deviceId: config.deviceId,
      accountSlot: config.accountSlot,
      industryCode: config.industryCode || "",
      deviceName: merged.deviceName || "",
      taskPollingEnabled: merged.taskPollingEnabled === true,
      browserVendor: detectBrowserVendor(),
      browserProfileHint: detectBrowserProfileHint(),
      identity: config.enabled ? lastIdentity : null,
      trustedKeyIds: Object.keys(config.trustedPublicKeys).sort(),
      hasHostPermission: await hostPermissionGranted(config.baseUrl),
      opsUrl: config.baseUrl ? `${config.baseUrl}/ai-agent-web/ops` : "",
    };
  }

  async function persistConfig(patch) {
    const current = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
    const base = rawObject(current);
    const next = { ...patch };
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
    const merged = await readConfig();
    const normalized = normalizeFlowReleaseConfig(merged);
    liveEnabled = normalized.enabled;
    return normalized;
  }

  async function fetchActiveSigningKeys(cleanBase) {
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
    if (response.status === 401 || response.status === 403) {
      return { ok: false, code: "auth_required", message: AUTH_CONNECT };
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
    const keys = collectSigningKeys(json);
    if (!response.ok || !Object.keys(keys).length) {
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
    fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) }),
  });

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
    getStatus: statusOf,
    saveConfig,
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
        .map(row => ({ code: row.value.slice(2), label: String(row.label || row.value).slice(0, 80) }));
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
      const current = normalizeFlowReleaseConfig(await readConfig());
      const requested = Object.hasOwn(source, "baseUrl") ? canonicalBase(source.baseUrl) : "";
      const target = requested || current.baseUrl;
      if (await isLockedByPackagedDefaults() && requested && requested !== current.baseUrl) {
        return { ok: false, code: "locked", message: LOCKED };
      }
      if (!gatewayOriginPattern(target)) return { ok: false, code: "invalid_url", message: INVALID_URL };
      const permission = await requestGatewayHostPermission(target);
      if (!permission.ok) return { ok: false, code: "permission_denied", message: PERMISSION_DENIED };
      const provided = collectSigningKeys(source.signingKeys);
      let keys = Object.keys(provided).length ? provided : null;
      if (!keys) {
        if (source.fetchKeys === false) return { ok: false, code: "no_signing_keys", message: NO_SIGNING_KEYS };
        const fetched = await fetchActiveSigningKeys(target);
        if (!fetched.ok) return fetched;
        keys = fetched.keys;
      }
      const trustedPublicKeys = plainKeys({ ...current.trustedPublicKeys, ...keys });
      if (!Object.keys(trustedPublicKeys).length) {
        return { ok: false, code: "no_signing_keys", message: NO_SIGNING_KEYS };
      }
      if (await isLockedByPackagedDefaults()) {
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
    async refreshSigningKeys() {
      const result = await client.refreshSigningKeys();
      if (result?.ok && result.keys && typeof result.keys === "object") {
        const trustedPublicKeys = plainKeys(result.keys);
        if (Object.keys(trustedPublicKeys).length) await persistConfig({ trustedPublicKeys });
      }
      return result;
    },
    async fetchCatalog() {
      let config;
      try {
        config = normalizeFlowReleaseConfig(await readConfig());
        liveEnabled = config.enabled;
      } catch {
        return liveEnabled
          ? { mode: "remote", flows: [], message: CONFIG_CHANGED }
          : { mode: "local" };
      }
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
      const result = await client.fetchCatalog();
      if (result.mode === "local") {
        if (await isLockedByPackagedDefaults()) return { mode: "remote", flows: [], message: CONFIG_CHANGED };
        return result;
      }
      if (!result.ok) {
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
        return { ...result, flows: [], message: CATALOG_UNAVAILABLE };
      }
      const identity = await fetchCurrentIdentity(config.baseUrl, config.industryCode).catch(() => null);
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
      let config;
      try {
        config = normalizeFlowReleaseConfig(await readConfig());
        liveEnabled = config.enabled;
      } catch {
        if (liveEnabled || await isLockedByPackagedDefaults()) return { allowed: false, message: CONFIG_CHANGED };
        return { mode: "local", allowed: true, payload: null, paramsCap: null };
      }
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
