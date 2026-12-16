import { parseKeywordList } from "./scoring.js";

// A direct browser can serve multiple workspaces. A local opt-in must never
// follow a different gateway, login, edition, browser profile or account slot.
function settingsKey(status) {
  const id = status?.identity;
  const base = String(status?.baseUrl ?? "").trim().replace(/\/+$/, "");
  const fields = [id?.tenantId, id?.userId, id?.identify, id?.edition ?? id?.clientType, status?.deviceId]
    .map(value => String(value ?? "").trim());
  if (!status?.enabled || !base || fields.some(value => !value) || !["0", "1"].includes(fields[2])) return "";
  if (status.industryCode && fields[3] !== "0-" + status.industryCode) return "";
  return "pagelens.xhs.bot.v1:" + JSON.stringify([base, ...fields, status.accountSlot || ""]);
}

export function cleanBotKeywords(value) {
  if (!Array.isArray(value) && typeof value !== "string") return [];
  return parseKeywordList(Array.isArray(value) ? value.filter(word => typeof word === "string") : value)
    .slice(0, 5).map(word => word.slice(0, 100));
}

function normalize(raw) {
  const marketingGoal = typeof raw?.marketingGoal === "string" ? raw.marketingGoal.trim().slice(0, 2400) : "";
  const useModel = raw?.useModel !== false;
  return {
    marketingGoal, useModel, keywords: cleanBotKeywords(raw?.keywords),
    autoUploadCrm: Boolean(marketingGoal && useModel && raw?.autoUploadCrm === true),
    autoUploadTier: raw?.autoUploadTier === "high_medium" ? "high_medium" : "high",
  };
}

function localStore(storage) {
  const store = storage ?? globalThis.chrome?.storage;
  return store?.local ?? store;
}

export async function loadXhsBotSettings(status, storage) {
  const key = settingsKey(status);
  const store = localStore(storage);
  if (!key || !store?.get) return { available: false, configured: false, ...normalize(null) };
  const value = await store.get(key);
  const saved = value?.[key] ?? (store instanceof Map || store.set?.length >= 2 ? value : null);
  return { available: true, configured: saved?.version === 1, ...normalize(saved?.version === 1 ? saved : null) };
}

export async function saveXhsBotSettings(status, values, storage) {
  const key = settingsKey(status);
  const store = localStore(storage);
  if (!key || !store?.set) throw new Error("请先连接网关并同步当前行业账号。");
  const saved = { version: 1, ...normalize(values) };
  if (values?.autoUploadCrm && !saved.autoUploadCrm) throw new Error("请填写获客目标与客户画像，并开启模型分析。");
  if (store instanceof Map || (store.set.length >= 2 && typeof store.remove !== "function")) await store.set(key, saved);
  else await store.set({ [key]: saved });
  return loadXhsBotSettings(status, storage);
}

export { settingsKey as xhsBotSettingsKey };
