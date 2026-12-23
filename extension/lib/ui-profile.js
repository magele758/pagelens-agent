import { hydrateTextCatalog } from "./text-providers.js";

export const UI_PROFILE_FILE = "ui-profile.json";
export const MERCHANT_PROFILE = "merchant";
export const FULL_PROFILE = "full";
export const MERCHANT_DEFAULT_PROVIDER_ID = "merchant-gateway-default";
export const MERCHANT_UNLOCK_STORAGE_KEY = "pl.merchant.supportUnlocked";

const DEFAULT_GATEWAY_BASE = "https://allinone.uban360.com/aipaas-cgw/ai-agent-node";

export function normalizeUiProfile(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const profile = String(input.profile || "").trim().toLowerCase() === MERCHANT_PROFILE
    ? MERCHANT_PROFILE
    : FULL_PROFILE;
  const gatewayBaseUrl = String(input.gatewayBaseUrl || "").trim().replace(/\/+$/g, "");
  const workbenchUrl = String(input.workbenchUrl || "").trim();
  const brandName = String(input.brandName || "").trim() || "跨境助手";
  return {
    profile,
    isMerchant: profile === MERCHANT_PROFILE,
    ...(profile === MERCHANT_PROFILE && input.bundledRelay === true ? { bundledRelay: true } : {}),
    gatewayBaseUrl,
    workbenchUrl,
    brandName,
  };
}

let cachedProfilePromise = null;

export function resetUiProfileCache() {
  cachedProfilePromise = null;
}

export async function loadUiProfile({ fetchImpl = globalThis.fetch, runtime = globalThis.chrome?.runtime } = {}) {
  if (cachedProfilePromise && fetchImpl === globalThis.fetch && runtime === globalThis.chrome?.runtime) {
    return cachedProfilePromise;
  }
  const promise = (async () => {
    try {
      if (typeof runtime?.getURL !== "function" || typeof fetchImpl !== "function") {
        return normalizeUiProfile(null);
      }
      const res = await fetchImpl(runtime.getURL(UI_PROFILE_FILE));
      if (!res || !res.ok) return normalizeUiProfile(null);
      const data = await res.json();
      return normalizeUiProfile(data);
    } catch {
      return normalizeUiProfile(null);
    }
  })();
  if (fetchImpl === globalThis.fetch && runtime === globalThis.chrome?.runtime) {
    cachedProfilePromise = promise;
  }
  return promise;
}

export function resolveMerchantGatewayBase({ profileGatewayBaseUrl, workerBase, flowReleaseBaseUrl } = {}) {
  const candidates = [
    profileGatewayBaseUrl,
    typeof workerBase === "string" ? workerBase.replace(/\/api\/worker\/?$/i, "") : "",
    flowReleaseBaseUrl,
    DEFAULT_GATEWAY_BASE,
  ];
  for (const raw of candidates) {
    const trimmed = String(raw || "").trim().replace(/\/+$/g, "");
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
        return trimmed;
      }
    } catch {
      // Try next candidate
    }
  }
  return DEFAULT_GATEWAY_BASE;
}

export function resolveMerchantWorkbenchUrl({ profileWorkbenchUrl, workerWorkbenchUrl, gatewayBaseUrl } = {}) {
  const candidates = [profileWorkbenchUrl, workerWorkbenchUrl];
  for (const raw of candidates) {
    const trimmed = String(raw || "").trim();
    if (trimmed && /^https?:\/\//i.test(trimmed)) return trimmed;
  }
  try {
    const origin = new URL(gatewayBaseUrl || DEFAULT_GATEWAY_BASE).origin;
    return `${origin}/ai-shop-cross-country/#/ai-tools-kj-cross?view=tools&menu=market`;
  } catch {
    return "https://allinone.uban360.com/ai-shop-cross-country/#/ai-tools-kj-cross?view=tools&menu=market";
  }
}

export function buildMerchantDefaultProvider(gatewayBaseUrl) {
  const base = resolveMerchantGatewayBase({ profileGatewayBaseUrl: gatewayBaseUrl });
  const origin = new URL(base).origin;
  const modelBase = base.endsWith("/api/model-proxy/v1") ? base : `${base}/api/model-proxy/v1`;
  return {
    id: MERCHANT_DEFAULT_PROVIDER_ID,
    name: "工作台智能模型",
    preset: "ai-agent-node",
    authMode: "cookie-proxy",
    baseUrl: modelBase,
    cookieUrl: origin,
    apiKey: "",
    models: [{ id: "auto", enabled: true }],
  };
}

/**
 * In merchant profile, if the user has not manually configured a working text model,
 * attach a zero-API-key cookie-proxy provider targeting the workbench's ai-agent-node gateway.
 */
export function applyMerchantDefaultModel(settings, { isModelReadyFn, resolveModelFn, gatewayBaseUrl, workerBase, flowReleaseBaseUrl } = {}) {
  if (!settings || typeof settings !== "object") return settings;
  if (typeof isModelReadyFn === "function" && typeof resolveModelFn === "function") {
    if (isModelReadyFn(resolveModelFn(settings, "text"))) return settings;
  }
  const effectiveBase = resolveMerchantGatewayBase({
    profileGatewayBaseUrl: gatewayBaseUrl,
    workerBase,
    flowReleaseBaseUrl,
  });
  const provider = buildMerchantDefaultProvider(effectiveBase);
  const existingProviders = Array.isArray(settings.textProviders) ? settings.textProviders : [];
  const nextProviders = [
    provider,
    ...existingProviders.filter((p) => p && p.id !== MERCHANT_DEFAULT_PROVIDER_ID),
  ];
  const hydrated = hydrateTextCatalog({
    ...settings,
    textProviders: nextProviders,
    textRef: { providerId: MERCHANT_DEFAULT_PROVIDER_ID, modelId: "auto" },
  }, settings.text);
  return {
    ...settings,
    ...hydrated,
    multimodalSameAsText: true,
    multimodalRef: { providerId: MERCHANT_DEFAULT_PROVIDER_ID, modelId: "auto" },
  };
}

export function readMerchantSupportUnlocked(storage = globalThis.sessionStorage) {
  try {
    return storage?.getItem?.(MERCHANT_UNLOCK_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeMerchantSupportUnlocked(unlocked, storage = globalThis.sessionStorage) {
  try {
    if (unlocked) storage?.setItem?.(MERCHANT_UNLOCK_STORAGE_KEY, "1");
    else storage?.removeItem?.(MERCHANT_UNLOCK_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function isMerchantProfileLocked(rootElement = globalThis.document?.documentElement) {
  return rootElement?.dataset?.uiProfile === MERCHANT_PROFILE
    && rootElement?.dataset?.merchantUnlocked !== "1";
}
