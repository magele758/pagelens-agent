import { chromeLocalStorageAdapter } from "./cache.js";
import { createFlowReleaseClient } from "./client.js";
import { FLOW_RELEASE_STORAGE_KEYS, normalizeFlowReleaseConfig, parseSemver } from "./contract.js";

export const XHS_PILOT_FLOW_ID = "xhs-lead-discovery";
const CATALOG_UNAVAILABLE = "暂时无法读取远程工作流目录，请检查网关连接后重试。";
const CONFIG_CHANGED = "远程工作流配置已变更，请重新打开 PageLens 侧栏。";

function shellUpgradeMessage(update) {
  const latest = typeof update?.latest === "string" ? update.latest.trim() : "";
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
  const { runtime, storage: chromeStorage } = chrome;
  const fetchImpl = globalThis.fetch.bind(globalThis);
  const defaults = readPackagedDefaults(runtime, fetchImpl);
  const storage = chromeLocalStorageAdapter(chromeStorage.local);

  async function readConfig() {
    const [packaged, saved] = await Promise.all([defaults, storage.get(FLOW_RELEASE_STORAGE_KEYS.config)]);
    return {
      ...packaged,
      ...saved,
      trustedPublicKeys: { ...saved?.trustedPublicKeys, ...packaged.trustedPublicKeys },
      allowUnverifiedDev: false,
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
