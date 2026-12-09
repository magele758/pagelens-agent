import { chromeLocalStorageAdapter } from "./cache.js";
import { createFlowReleaseClient } from "./client.js";
import { FLOW_RELEASE_STORAGE_KEYS, normalizeFlowReleaseConfig, parseSemver } from "./contract.js";

export const XHS_PILOT_FLOW_ID = "xhs-lead-discovery";
export const FLOW_RELEASE_DEVICE_ID_KEY = "pagelens.flowRelease.deviceId.v1";
const CATALOG_UNAVAILABLE = "暂时无法读取远程工作流目录，请检查网关连接后重试。";
const CONFIG_CHANGED = "远程工作流配置已变更，请重新打开 PageLens 侧栏。";
const CONFIG_FIELDS = Object.freeze(["enabled", "baseUrl", "deviceId", "accountSlot", "trustedPublicKeys", "allowUnverifiedDev"]);
const UNLOCKED_WHEN_PACKAGED = new Set(["deviceId", "accountSlot"]);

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

export async function createSidepanelFlowRelease() {
  const { runtime, storage: chromeStorage } = globalThis.chrome;
  const fetchImpl = globalThis.fetch.bind(globalThis);
  const defaults = readPackagedDefaults(runtime, fetchImpl);
  const storage = chromeLocalStorageAdapter(chromeStorage.local);

  async function readConfig() {
    const [packaged, saved, storedDeviceId] = await Promise.all([
      defaults,
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
    ]);
    const merged = {
      ...packaged,
      ...saved,
      trustedPublicKeys: { ...saved?.trustedPublicKeys, ...packaged.trustedPublicKeys },
      allowUnverifiedDev: false,
    };
    const normalized = normalizeFlowReleaseConfig(merged);
    if (normalized.enabled && !normalized.deviceId) {
      let deviceId = typeof storedDeviceId === "string" ? storedDeviceId.trim() : "";
      if (!deviceId) {
        deviceId = createDeviceId();
        await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
      }
      merged.deviceId = deviceId;
    }
    return merged;
  }

  async function statusOf() {
    const packaged = normalizeFlowReleaseConfig(await defaults);
    const config = normalizeFlowReleaseConfig(await readConfig());
    const manifestVersion = typeof runtime.getManifest === "function" ? String(runtime.getManifest()?.version || "").trim() : "";
    return {
      enabled: config.enabled,
      lockedByPackagedDefaults: packaged.enabled,
      shellVersion: manifestVersion,
      baseUrl: config.baseUrl,
      deviceId: config.deviceId,
      accountSlot: config.accountSlot,
      trustedKeyIds: Object.keys(config.trustedPublicKeys).sort(),
    };
  }

  // Keep a remote surface fail-closed if its config is unreadable or disabled while open.
  const enabled = await readConfig().then(config => normalizeFlowReleaseConfig(config).enabled, () => true);
  const client = createFlowReleaseClient({
    storage,
    getConfig: readConfig,
    getShellVersion: () => runtime.getManifest().version,
    fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) }),
  });

  return {
    enabled,
    getStatus: statusOf,
    async saveConfig(patch) {
      const packaged = normalizeFlowReleaseConfig(await defaults);
      const source = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
      const next = {};
      for (const key of CONFIG_FIELDS) {
        if (!Object.hasOwn(source, key)) continue;
        if (packaged.enabled && !UNLOCKED_WHEN_PACKAGED.has(key)) continue;
        next[key] = source[key];
      }
      if (Object.keys(next).length) {
        const current = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
        const base = current && typeof current === "object" && !Array.isArray(current) ? current : {};
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...base, ...next });
        if (Object.hasOwn(next, "deviceId")) {
          const deviceId = String(next.deviceId || "").trim();
          if (deviceId) await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
        }
      }
      return normalizeFlowReleaseConfig(await readConfig());
    },
    async reportFlowEvent(event, info) {
      try {
        return await client.reportFlowEvent(event, info);
      } catch {
        return { ok: false, code: "report_failed" };
      }
    },
    async fetchCatalog() {
      const result = await client.fetchCatalog();
      if (result.mode === "local") {
        return enabled ? { mode: "remote", flows: [], message: CONFIG_CHANGED } : result;
      }
      if (!result.ok) return { ...result, flows: [], message: CATALOG_UNAVAILABLE };
      if (!result.shellUpdate?.required) return result;
      return {
        ...result,
        message: shellUpgradeMessage(result.shellUpdate),
        flows: result.flows.map(flow => flow.decision === "allow"
          ? { ...flow, decision: "deny_shell_too_old" }
          : flow),
      };
    },
    async prepareWorkflow(flowId, options) {
      const result = await client.prepareFlowExecution(flowId, options);
      if (result.mode === "local") return enabled ? { allowed: false, message: CONFIG_CHANGED } : result;
      if (result.upgradeRequired && result.decision !== "deny_shell_too_new") {
        return { ...result, message: shellUpgradeMessage(result.shellUpdate) };
      }
      if (!result.allowed || flowId !== XHS_PILOT_FLOW_ID) return result;
      return {
        ...result,
        paramsCap: { ...result.paramsCap, allowPrefill: false, allowLiveSend: false },
      };
    },
  };
}
