import { isImageGenerationOnlyModel } from "./model-capabilities.js";
import { isCookieProxyModel, normalizeAuthMode } from "./cookie-proxy.js";

export function newProviderId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function suggestProviderName(baseUrl, preset) {
  if (String(preset || "").trim() === "ai-agent-node") return "ai-agent-node";
  const raw = String(baseUrl || "").trim();
  if (raw) {
    try {
      const href = raw.includes("://") ? raw : `https://${raw}`;
      const host = new URL(href).hostname.replace(/^api\./i, "").replace(/^www\./i, "");
      if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
      ) {
        return "本地服务";
      }
      const label = host.split(".")[0]?.trim() || "";
      if (label) return label.charAt(0).toUpperCase() + label.slice(1);
    } catch {
      /* fallthrough */
    }
  }
  const p = String(preset || "").trim();
  if (p && p !== "custom") return p;
  return "OpenAI 兼容";
}

export function parseModelRef(raw) {
  if (!raw || typeof raw !== "object") return null;
  const providerId = String(raw.providerId || "").trim();
  const modelId = String(raw.modelId || "").trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function modelsUrl(baseUrl) {
  const raw = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error("缺少 base_url");
  if (/\/models$/i.test(raw)) return raw;
  return `${raw.replace(/\/chat\/completions$/i, "")}/models`;
}

// OpenAI-compatible gateways use several names for their model limits.
// Keep input-only limits separate from windows shared by input and output.
export function modelLimits(raw) {
  const positive = (...values) => values.map(Number).find(n => Number.isSafeInteger(n) && n > 0);
  const contextWindowTokens = positive(raw?.contextWindowTokens, raw?.top_provider?.context_length,
    raw?.context_length, raw?.context_window, raw?.max_model_len, raw?.max_context_length);
  const maxInputTokens = positive(raw?.maxInputTokens, raw?.max_input_tokens, raw?.inputTokenLimit);
  const maxOutputTokens = positive(raw?.maxOutputTokens, raw?.max_output_tokens,
    raw?.top_provider?.max_completion_tokens, raw?.outputTokenLimit);
  return {
    ...(contextWindowTokens ? { contextWindowTokens } : {}),
    ...(maxInputTokens ? { maxInputTokens } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}

export function parseRemoteModelList(payload) {
  if (!payload || typeof payload !== "object") return [];
  const rec = payload;
  const buckets = [];
  if (Array.isArray(rec.data)) buckets.push(...rec.data);
  else if (Array.isArray(rec.models)) buckets.push(...rec.models);
  else if (Array.isArray(payload)) buckets.push(...payload);
  const seen = new Set();
  const out = [];
  for (const item of buckets) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ownedBy = String(item.owned_by || item.display_name || item.ownedBy || "").trim();
    out.push({ id, ...(ownedBy ? { ownedBy } : {}), ...modelLimits(item) });
  }
  return out;
}

export function normalizeCatalogModel(raw) {
  if (typeof raw === "string") {
    const id = raw.trim();
    return id ? { id, enabled: true } : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const ownedBy = String(raw.ownedBy || "").trim();
  return {
    id,
    enabled: raw.enabled !== false,
    ...(ownedBy ? { ownedBy } : {}),
    ...modelLimits(raw),
  };
}

export function normalizeProvider(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim() || newProviderId();
  const baseUrl = String(raw.baseUrl || "").trim();
  const preset = String(raw.preset || "custom").trim() || "custom";
  const models = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.models) ? raw.models : []) {
    const model = normalizeCatalogModel(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return {
    id,
    name: String(raw.name || "").trim() || suggestProviderName(baseUrl, preset),
    preset,
    baseUrl,
    apiKey: String(raw.apiKey || ""),
    authMode: normalizeAuthMode(raw.authMode),
    cookieUrl: String(raw.cookieUrl || "").trim(),
    models,
    scannedAt: String(raw.scannedAt || ""),
    scanError: String(raw.scanError || ""),
  };
}

export function mergeScannedModels(existing, scanned) {
  const byId = new Map((existing || []).map((m) => [m.id, m]));
  const out = [];
  const seen = new Set();
  for (const item of scanned || []) {
    const id = String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const prev = byId.get(id);
    const ownedBy = String(item.ownedBy || prev?.ownedBy || "").trim();
    out.push({
      id,
      enabled: prev ? prev.enabled : true,
      ...(ownedBy ? { ownedBy } : {}),
      ...modelLimits(prev),
      ...modelLimits(item),
    });
  }
  for (const prev of existing || []) {
    if (seen.has(prev.id)) continue;
    seen.add(prev.id);
    out.push(prev);
  }
  return out;
}

export function providerFromLegacyText(text) {
  const model = String(text?.model || "").trim();
  return normalizeProvider({
    id: newProviderId(),
    name: suggestProviderName(text?.baseUrl, text?.preset),
    preset: text?.preset || "custom",
    baseUrl: text?.baseUrl || "",
    apiKey: text?.apiKey || "",
    authMode: text?.authMode,
    cookieUrl: text?.cookieUrl,
    models: model ? [{ id: model, enabled: true, ...modelLimits(text) }] : [],
  });
}

export function enabledModelOptions(providers) {
  const out = [];
  for (const provider of providers || []) {
    for (const model of provider.models || []) {
      if (!model.enabled) continue;
      out.push({
        providerId: provider.id,
        providerName: provider.name,
        modelId: model.id,
      });
    }
  }
  return out;
}

export function pickDefaultRef(providers, preferred) {
  const parsed = parseModelRef(preferred);
  if (parsed && providers.some((p) => p.id === parsed.providerId && p.models.some((m) => m.id === parsed.modelId && m.enabled))) {
    return parsed;
  }
  const first = enabledModelOptions(providers)[0];
  return first ? { providerId: first.providerId, modelId: first.modelId } : null;
}

const VISION_MODEL_HINT = /(?:^|[/:._-])(vl|vision|omni|kimi-k3|gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|gemini|qwen[\d.]*-?max|multimodal)/i;

export function pickMultimodalRef(providers, preferred) {
  const parsed = parseModelRef(preferred);
  if (!parsed) return null;
  const matched = (providers || []).some(
    (p) => p.id === parsed.providerId && (p.models || []).some((m) => m.id === parsed.modelId && m.enabled),
  );
  return matched ? parsed : null;
}

export function enabledMultimodalOptions(providers) {
  return enabledModelOptions(providers).filter((option) => !isImageGenerationOnlyModel(option.modelId));
}

export function pickSuggestedMultimodalRef(providers, textRef = null) {
  const options = enabledMultimodalOptions(providers);
  if (!options.length) return null;
  const vision = options.find((opt) => VISION_MODEL_HINT.test(opt.modelId));
  if (vision) return { providerId: vision.providerId, modelId: vision.modelId };
  const parsedText = parseModelRef(textRef);
  if (parsedText && options.some((opt) => opt.providerId === parsedText.providerId && opt.modelId === parsedText.modelId)) {
    return parsedText;
  }
  return { providerId: options[0].providerId, modelId: options[0].modelId };
}

export function hasCustomMultimodal(multimodal) {
  if (!multimodal || typeof multimodal !== "object") return false;
  return Boolean(
    String(multimodal.baseUrl || "").trim()
    || String(multimodal.model || "").trim()
    || String(multimodal.apiKey || "").trim()
    || String(multimodal.cookieUrl || "").trim(),
  );
}

export function multimodalSlotFromRef(providers, ref, prevMultimodal = {}) {
  const parsed = parseModelRef(ref);
  const provider = parsed ? (providers || []).find((p) => p.id === parsed.providerId) : null;
  if (!provider) return null;
  const out = {
    preset: provider.preset || prevMultimodal.preset || "custom",
    baseUrl: provider.baseUrl || "",
    model: parsed.modelId,
    apiKey: provider.apiKey || "",
  };
  if (isCookieProxyModel(provider)) {
    out.authMode = "cookie-proxy";
    out.cookieUrl = String(provider.cookieUrl || "").trim();
  }
  return out;
}

export function textSlotFromRef(providers, ref, prevText = {}) {
  const provider = (providers || []).find((p) => p.id === ref?.providerId);
  const selected = provider?.models?.find(m => m.id === ref?.modelId);
  const out = {
    ...prevText,
    preset: provider?.preset || prevText.preset || "custom",
    baseUrl: provider?.baseUrl || "",
    apiKey: provider ? provider.apiKey : "",
    model: ref?.modelId || "",
    contextWindowTokens: selected?.contextWindowTokens ?? null,
    maxInputTokens: selected?.maxInputTokens ?? null,
    maxOutputTokens: selected?.maxOutputTokens ?? null,
  };
  // Drop leftover cookie fields when the selected provider is a normal API-key slot.
  if (provider && isCookieProxyModel(provider)) {
    out.authMode = "cookie-proxy";
    out.cookieUrl = String(provider.cookieUrl || "").trim();
  } else {
    delete out.authMode;
    delete out.cookieUrl;
  }
  return out;
}

export function hydrateTextCatalog(raw, text = {}) {
  let providers = (Array.isArray(raw?.textProviders) ? raw.textProviders : [])
    .map(normalizeProvider)
    .filter(Boolean);
  if (!providers.length && (text.baseUrl || text.model || text.apiKey)) {
    providers = [providerFromLegacyText(text)];
  }
  const textRef = pickDefaultRef(providers, raw?.textRef);
  return {
    textProviders: providers,
    textRef,
    text: textSlotFromRef(providers, textRef, text),
  };
}

export function setProviderModelEnabled(provider, modelId, enabled) {
  const id = String(modelId || "").trim();
  if (!id) return provider;
  const models = (provider.models || []).map((m) => (m.id === id ? { ...m, enabled: Boolean(enabled) } : m));
  return { ...provider, models };
}

export function setAllProviderModelsEnabled(provider, enabled, onlyIds) {
  const allow = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds) : null;
  const models = (provider.models || []).map((m) => (
    !allow || allow.has(m.id) ? { ...m, enabled: Boolean(enabled) } : m
  ));
  return { ...provider, models };
}

export function invertProviderModelsEnabled(provider, onlyIds) {
  const allow = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds) : null;
  const models = (provider.models || []).map((m) => (
    !allow || allow.has(m.id) ? { ...m, enabled: !m.enabled } : m
  ));
  return { ...provider, models };
}

export function addProviderModel(provider, modelId) {
  const id = String(modelId || "").trim();
  if (!id) return provider;
  const models = [...(provider.models || [])];
  const idx = models.findIndex((m) => m.id === id);
  if (idx >= 0) models[idx] = { ...models[idx], enabled: true };
  else models.push({ id, enabled: true });
  return { ...provider, models };
}
