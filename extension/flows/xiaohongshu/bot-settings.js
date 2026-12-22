import { DEFAULT_XHS_TIME_RANGE, normalizeXhsTimeRange } from "./routes.js";
import { parseKeywordList } from "./scoring.js";

export const XHS_FILTER_KEYWORD_LIMIT = 50;
export const XHS_FILTER_KEYWORD_CHARS = 40;
export const XHS_MAX_LEAD_AGE_DAYS = 3650;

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

// Intent / exclusion word lists: strings or arrays, split on commas/newlines,
// de-duplicated, capped so a stored or remote value cannot bloat prompts.
export function cleanFilterKeywords(value) {
  if (!Array.isArray(value) && typeof value !== "string") return [];
  return parseKeywordList(Array.isArray(value) ? value.filter(word => typeof word === "string") : value)
    .map(word => word.slice(0, XHS_FILTER_KEYWORD_CHARS).trim())
    .filter(Boolean)
    .filter((word, index, list) => list.indexOf(word) === index)
    .slice(0, XHS_FILTER_KEYWORD_LIMIT);
}

// 0 = unlimited. Accepts numbers or numeric strings; anything else falls back.
export function clampLeadAgeDays(value, fallback = 0) {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) return fallback;
  return Math.min(XHS_MAX_LEAD_AGE_DAYS, Math.max(0, Math.floor(number)));
}

export function deriveDefaultMarketingGoal(keywords) {
  const list = cleanBotKeywords(keywords);
  if (!list.length) return "";
  return `围绕「${list.join("、")}」寻找有真实需求、咨询或采购意向的潜在客户，排除同行推广、代运营与广告号`;
}

function normalize(raw) {
  const marketingGoal = typeof raw?.marketingGoal === "string" ? raw.marketingGoal.trim().slice(0, 2400) : "";
  const useModel = raw?.useModel !== false;
  return {
    marketingGoal, useModel, keywords: cleanBotKeywords(raw?.keywords),
    autoUploadCrm: Boolean(useModel && raw?.autoUploadCrm !== false),
    autoUploadTier: raw?.autoUploadTier === "high" ? "high" : "high_medium",
    intentKeywords: cleanFilterKeywords(raw?.intentKeywords),
    excludeKeywords: cleanFilterKeywords(raw?.excludeKeywords),
    timeRange: normalizeXhsTimeRange(raw?.timeRange, DEFAULT_XHS_TIME_RANGE),
    maxLeadAgeDays: clampLeadAgeDays(raw?.maxLeadAgeDays, 0),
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
  if (values?.autoUploadCrm === true && !saved.useModel) {
    throw new Error("请先开启模型分析（AI 意图分级），再启用自动上传 CRM。");
  }
  if (store instanceof Map || (store.set.length >= 2 && typeof store.remove !== "function")) await store.set(key, saved);
  else await store.set({ [key]: saved });
  return loadXhsBotSettings(status, storage);
}

export { settingsKey as xhsBotSettingsKey };
