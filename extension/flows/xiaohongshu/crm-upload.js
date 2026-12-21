/**
 * 把小红书有价值用户上传到 ai-agent-node `POST /api/crm/leads/import`。
 * 企业锁定包沿用 flow-release 网关；其余按已保存地址、再按文本服务商里的 ai-agent-node 代理推导。
 */

import { gatewayOriginPattern, industryHeaders } from "../../lib/flow-release/contract.js";
import { fetchGatewayIdentity } from "../../lib/flow-release/client.js";

export const XHS_CRM_BASE_URL_KEY = "pagelens.xhs.crmBaseUrl.v1";
export const XHS_CRM_PREFS_KEY = "pagelens.xhs.crmPrefs.v1";
export const CRM_IMPORT_PATH = "/api/crm/leads/import";
export const CRM_WEB_PATH = "/ai-agent-web/crm";
export const MAX_CRM_IMPORT_BATCH = 200;
export const MAX_CRM_TAGS = 20;
export const MAX_CRM_TAG_LENGTH = 64;
export const DEFAULT_XHS_CRM_PREFS = Object.freeze({
  categoryTags: [],
  autoTagKeywords: true,
  autoUploadCrm: false,
});

const TAG_SEPARATORS = /[,，、\n\r;；]+/;

const MODEL_PROXY_SUFFIX = /\/api\/model-proxy(?:\/v1)?$/i;

function isLoopbackHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export function normalizeCrmBaseUrl(raw) {
  const value = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (!parsed.hostname || parsed.username || parsed.password) return "";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
      return "";
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function buildCrmPageUrl(baseUrl, industryCode) {
  const clean = normalizeCrmBaseUrl(baseUrl);
  if (!clean) return "";
  const code = industryHeaders(industryCode)["x-industry-code"];
  return `${clean}${CRM_WEB_PATH}${code ? `?industry=${code}` : ""}`;
}

// An independently configured CRM endpoint must not receive the workflow gateway's industry.
export function crmIndustryCode(baseUrl, flowReleaseStatus) {
  if (!baseUrl || flowReleaseStatus?.enabled === false || baseUrl !== normalizeCrmBaseUrl(flowReleaseStatus?.baseUrl)) return "";
  return industryHeaders(flowReleaseStatus.industryCode)["x-industry-code"] || "";
}

function stripModelProxySuffix(raw) {
  const clean = normalizeCrmBaseUrl(raw);
  if (!clean) return "";
  return normalizeCrmBaseUrl(clean.replace(MODEL_PROXY_SUFFIX, ""));
}

function isAgentNodePreset(provider) {
  return String(provider?.preset || "").trim() === "ai-agent-node";
}

function isCookieProxyModel(provider) {
  return String(provider?.authMode || "").trim() === "cookie-proxy"
    && String(provider?.baseUrl || "").includes("/api/model-proxy");
}

export function deriveBaseUrlFromSettings(settings) {
  const providers = Array.isArray(settings?.textProviders) ? settings.textProviders : [];
  const ranked = [
    ...providers.filter(isAgentNodePreset),
    ...providers.filter(provider => !isAgentNodePreset(provider) && isCookieProxyModel(provider)),
  ];
  for (const provider of ranked) {
    const root = stripModelProxySuffix(provider?.baseUrl);
    if (root) return root;
  }
  return "";
}

function storageStore(storage) {
  if (storage instanceof Map) return storage;
  if (storage?.local && typeof storage.local.get === "function") return storage.local;
  if (storage && typeof storage.get === "function") return storage;
  const chromeStore = globalThis.chrome?.storage?.local;
  if (chromeStore && typeof chromeStore.get === "function") return chromeStore;
  return null;
}

function isChromeStorageArea(store) {
  return typeof store?.remove === "function" && typeof store?.clear === "function";
}

function callStorage(fn, args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    try {
      const returned = fn(...args, value => {
        const reason = globalThis.chrome?.runtime?.lastError;
        finish(reason ? new Error(reason.message || String(reason)) : null, value);
      });
      if (returned && typeof returned.then === "function") returned.then(value => finish(null, value), finish);
      else if (fn.length <= args.length) finish(null, returned);
    } catch (error) {
      finish(error);
    }
  });
}

function unwrapStored(result, key) {
  if (result == null) return undefined;
  if (typeof result === "object" && Object.prototype.hasOwnProperty.call(result, key)) return result[key];
  return result;
}

async function writeStored(store, key, value) {
  if (store instanceof Map) return callStorage(store.set.bind(store), [key, value]);
  const chromeArea = isChromeStorageArea(store) || store.set.length < 2;
  if (chromeArea) return callStorage(store.set.bind(store), [{ [key]: value }]);
  return callStorage(store.set.bind(store), [key, value]);
}

export async function loadSavedCrmBaseUrl(storage) {
  const store = storageStore(storage);
  if (!store) return "";
  try {
    const result = await callStorage(store.get.bind(store), [XHS_CRM_BASE_URL_KEY]);
    return normalizeCrmBaseUrl(unwrapStored(result, XHS_CRM_BASE_URL_KEY));
  } catch {
    return "";
  }
}

export async function saveCrmBaseUrl(baseUrl, storage) {
  const clean = normalizeCrmBaseUrl(baseUrl);
  const store = storageStore(storage);
  if (!store || typeof store.set !== "function") return "";
  try {
    await writeStored(store, XHS_CRM_BASE_URL_KEY, clean);
    return clean;
  } catch {
    return "";
  }
}

function collectTagPieces(raw, out) {
  if (typeof raw === "string") {
    for (const part of raw.split(TAG_SEPARATORS)) out.push(part);
    return;
  }
  if (typeof raw === "number") {
    if (Number.isFinite(raw)) out.push(String(raw));
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) collectTagPieces(item, out);
  }
}

function cleanTagPiece(raw) {
  let value = String(raw).replace(/^#+|#+$/g, "");
  value = value.replace(/\s+/g, " ").trim().replace(/^#+|#+$/g, "").trim();
  if (value.length > MAX_CRM_TAG_LENGTH) {
    value = value.slice(0, MAX_CRM_TAG_LENGTH).trim().replace(/#+$/g, "").trim();
  }
  return value;
}

export function parseCategoryTags(raw) {
  const pieces = [];
  collectTagPieces(raw, pieces);
  const seen = new Set();
  const tags = [];
  for (const piece of pieces) {
    const tag = cleanTagPiece(piece);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= MAX_CRM_TAGS) break;
  }
  return tags;
}

export function normalizeXhsCrmPrefs(raw) {
  return {
    categoryTags: parseCategoryTags(raw?.categoryTags),
    autoTagKeywords: raw?.autoTagKeywords !== false,
    autoUploadCrm: raw?.autoUploadCrm === true,
  };
}

function defaultXhsCrmPrefs() {
  return normalizeXhsCrmPrefs(DEFAULT_XHS_CRM_PREFS);
}

export async function loadXhsCrmPrefs(storage) {
  const store = storageStore(storage);
  if (!store) return defaultXhsCrmPrefs();
  try {
    const result = await callStorage(store.get.bind(store), [XHS_CRM_PREFS_KEY]);
    const raw = unwrapStored(result, XHS_CRM_PREFS_KEY);
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return defaultXhsCrmPrefs();
    return normalizeXhsCrmPrefs(raw);
  } catch {
    return defaultXhsCrmPrefs();
  }
}

export async function saveXhsCrmPrefs(prefs, storage) {
  const clean = normalizeXhsCrmPrefs(prefs);
  const store = storageStore(storage);
  if (!store || typeof store.set !== "function") return defaultXhsCrmPrefs();
  try {
    await writeStored(store, XHS_CRM_PREFS_KEY, clean);
    return clean;
  } catch {
    return defaultXhsCrmPrefs();
  }
}

export function resolveXhsBatchTags({ report, categoryTags, autoTagKeywords } = {}) {
  const effectiveAutoTag = autoTagKeywords ?? (report?.autoTagKeywords !== false);
  const combined = [categoryTags !== undefined ? categoryTags : report?.categoryTags];
  if (effectiveAutoTag) combined.push(report?.keywords);
  return parseCategoryTags(combined);
}

export function resolveXhsLeadTags({ report, lead, categoryTags, autoTagKeywords } = {}) {
  const effectiveAutoTag = autoTagKeywords ?? (report?.autoTagKeywords !== false);
  const superseded = new Set();
  if (categoryTags !== undefined) {
    for (const tag of parseCategoryTags([report?.categoryTags, report?.appliedTags])) {
      superseded.add(tag.toLowerCase());
    }
  }
  if (autoTagKeywords !== undefined && !effectiveAutoTag && Array.isArray(report?.appliedTags)) {
    for (const tag of parseCategoryTags([report?.keywords, lead?.searchKeyword, lead?.matchedTopic])) {
      superseded.add(tag.toLowerCase());
    }
  }
  const retainedLeadTags = superseded.size
    ? parseCategoryTags(lead?.tags).filter(tag => !superseded.has(tag.toLowerCase()))
    : parseCategoryTags(lead?.tags);
  const combined = [
    resolveXhsBatchTags({ report, categoryTags, autoTagKeywords: effectiveAutoTag }),
    retainedLeadTags,
  ];
  if (effectiveAutoTag) combined.push(lead?.searchKeyword, lead?.matchedTopic);
  return parseCategoryTags(combined);
}

function packagedLock(flowReleaseStatus) {
  return flowReleaseStatus?.lockedByPackagedDefaults === true || flowReleaseStatus?.locked === true;
}

export async function resolveCrmBaseUrl({ flowReleaseStatus, savedBaseUrl, settings } = {}) {
  const lockedBase = normalizeCrmBaseUrl(flowReleaseStatus?.baseUrl);
  if (packagedLock(flowReleaseStatus)) {
    return { baseUrl: lockedBase, source: "flow-release-locked", locked: true };
  }
  const saved = normalizeCrmBaseUrl(savedBaseUrl);
  if (saved) return { baseUrl: saved, source: "saved", locked: false };
  if (flowReleaseStatus?.enabled !== false && lockedBase) {
    return { baseUrl: lockedBase, source: "flow-release", locked: false };
  }
  const derived = normalizeCrmBaseUrl(deriveBaseUrlFromSettings(settings));
  if (derived) return { baseUrl: derived, source: "provider", locked: false };
  return { baseUrl: "", source: "none", locked: false };
}

function leadListOf(report) {
  if (Array.isArray(report?.leads)) return report.leads;
  if (Array.isArray(report)) return report;
  return [];
}

function tierOf(lead) {
  return String(lead?.tier || "").trim().toLowerCase();
}

function isIrrelevant(lead) {
  return tierOf(lead) === "irrelevant";
}

function isPriorityLead(lead) {
  const tier = tierOf(lead);
  return tier === "high" || tier === "medium" || lead?.aiQualified === true;
}

function coerceIndex(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) return Number(value);
  return null;
}

/** 手动和自动导入共用。只绑定有回执的线索，重试记录不能跨线索或网关复用。 */
export function stampCrmLeads(target, receipt) {
  const leads = target?.leads;
  if (!Array.isArray(leads) || !receipt) return;
  const byIndex = new Map();
  for (const item of Array.isArray(receipt.items) ? receipt.items : []) {
    const index = coerceIndex(item?.index);
    if (index != null) byIndex.set(index, item);
  }
  const indices = Array.isArray(receipt.syncedIndices) ? receipt.syncedIndices : byIndex.keys();
  const crmBaseUrl = normalizeCrmBaseUrl(receipt.baseUrl);
  const stampedAt = new Date().toISOString();
  for (const raw of indices) {
    const index = coerceIndex(raw);
    const lead = index == null ? null : leads[index];
    const item = byIndex.get(index);
    if (!lead || item?.skipped || item?.unconfirmed) continue;
    if (item?.action && !["created", "updated", "upserted"].includes(item.action)) continue;
    const userId = String(lead.userId ?? "").trim();
    const receiptUser = itemUserId(item);
    if (userId && receiptUser && userId !== receiptUser) continue;
    const crmLeadId = String(item?.crmLeadId || item?.crm_lead_id || item?.leadId || item?.id || "").trim();
    const crmTags = [item?.crmTags, item?.tags, receipt.appliedTags, lead.tags].find(Array.isArray);
    const next = {
      ...lead, crmBaseUrl, crmSyncedAt: item?.crmSyncedAt || stampedAt,
      crmTags: parseCategoryTags(crmTags),
    };
    if (receipt.industryCode) next.crmIndustryCode = receipt.industryCode;
    else delete next.crmIndustryCode;
    if (crmBaseUrl !== normalizeCrmBaseUrl(lead.crmBaseUrl) || lead.crmIndustryCode !== next.crmIndustryCode
        || (crmLeadId && crmLeadId !== lead.crmLeadId)) {
      delete next.crmLeadId;
      delete next.crmPendingOutcomes;
      delete next.crmLastSentAt;
      delete next.crmContactProvidedAt;
    }
    if (crmLeadId) next.crmLeadId = crmLeadId;
    leads[index] = next;
  }
}

function requestedIndices(selectedIndices) {
  const values = selectedIndices instanceof Set
    ? [...selectedIndices]
    : Array.isArray(selectedIndices) ? selectedIndices : null;
  if (!values) return { requested: false, indices: [] };
  const indices = [];
  const seen = new Set();
  for (const value of values) {
    const index = coerceIndex(value);
    if (index == null || seen.has(index)) continue;
    seen.add(index);
    indices.push(index);
  }
  return { requested: values.length > 0, indices };
}

export function selectValuableLeads(report, selectedIndices, autoUploadTier, requireAiQualified = false) {
  const leads = leadListOf(report);
  const totalCandidates = leads.length;
  const selection = requestedIndices(selectedIndices);
  // Bot thresholds are strict. Never fall back to watch-only leads or a positive rule score.
  if (autoUploadTier !== undefined || requireAiQualified) {
    const byUser = new Map();
    let skippedIrrelevant = 0;
    for (const index of selection.requested ? selection.indices : leads.keys()) {
      const lead = leads[index];
      const tier = tierOf(lead);
      if (tier === "irrelevant") skippedIrrelevant += 1;
      if (tier !== "high" && !(autoUploadTier === "high_medium" && tier === "medium")) continue;
      if (lead.aiQualified === false || ((requireAiQualified || lead.aiAnalyzed) && lead.aiQualified !== true)) continue;
      const userId = String(lead.userId ?? "").trim();
      if (!userId || lead.crmSyncedAt) continue;
      const existing = leads[byUser.get(userId)];
      if (!existing || (tier === "high" && tierOf(existing) !== "high")) byUser.set(userId, index);
    }
    const indices = [...byUser.values()].sort((a, b) => a - b);
    return { leads: indices.map(index => leads[index]), indices, mode: "valuable", skippedIrrelevant, totalCandidates };
  }
  if (selection.requested) {
    const picked = [];
    const indices = [];
    let skippedIrrelevant = 0;
    for (const index of selection.indices) {
      const lead = leads[index];
      if (!lead || typeof lead !== "object") continue;
      if (isIrrelevant(lead)) {
        skippedIrrelevant += 1;
        continue;
      }
      picked.push(lead);
      indices.push(index);
    }
    return { leads: picked, indices, mode: "selected", skippedIrrelevant, totalCandidates };
  }

  const priority = [];
  const priorityIndices = [];
  const fallback = [];
  const fallbackIndices = [];
  let skippedIrrelevant = 0;
  for (let index = 0; index < leads.length; index += 1) {
    const lead = leads[index];
    if (!lead || typeof lead !== "object") continue;
    if (isIrrelevant(lead)) {
      skippedIrrelevant += 1;
      continue;
    }
    if (isPriorityLead(lead)) {
      priority.push(lead);
      priorityIndices.push(index);
    } else if (Number(lead.intentScore) > 0) {
      fallback.push(lead);
      fallbackIndices.push(index);
    }
  }
  if (priority.length) {
    return {
      leads: priority,
      indices: priorityIndices,
      mode: "valuable",
      skippedIrrelevant,
      totalCandidates,
    };
  }
  return {
    leads: fallback,
    indices: fallbackIndices,
    mode: "valuable",
    skippedIrrelevant,
    totalCandidates,
  };
}

function cloneData(value, fallback) {
  if (value == null) return fallback;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return fallback;
  }
}

function keywordList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const text = item.trim();
      if (text) out.push(text);
    } else if (typeof item === "number" && Number.isFinite(item)) {
      out.push(String(item));
    }
  }
  return out;
}

function leadRecord(lead) {
  const base = cloneData(lead, {});
  const record = base && typeof base === "object" && !Array.isArray(base) ? base : {};
  delete record.outreach;
  delete record.recommendedChannel;
  // 避免重复导入把旧网关地址、线索 ID、待同步事件等本地信息带入请求。
  for (const key of Object.keys(record)) {
    if (key.startsWith("crm")) delete record[key];
  }
  const userId = String(lead?.userId ?? record.userId ?? "").trim();
  for (const key of ["notePublishTime", "leadTime"]) {
    if (typeof record[key] !== "string") continue;
    const trimmed = record[key].trim();
    if (trimmed) record[key] = trimmed;
    else delete record[key];
  }
  if (typeof record.commentTime === "string") {
    const trimmed = record.commentTime.trim();
    if (trimmed) record.commentTime = trimmed;
    else delete record.commentTime;
  }
  if (!record.commentTime && typeof record.leadTime === "string" && record.leadTime) {
    record.commentTime = record.leadTime;
  }
  return {
    ...record,
    userId,
    outreach: null,
  };
}

export function buildCrmImportPayload({
  report,
  leads = [],
  deviceId = "",
  categoryTags,
  autoTagKeywords,
} = {}) {
  const id = String(deviceId || "").trim();
  const marketSummary = report?.marketSummary && typeof report.marketSummary === "object" && !Array.isArray(report.marketSummary)
    ? cloneData(report.marketSummary, {})
    : {};
  const tags = resolveXhsBatchTags({ report, categoryTags, autoTagKeywords });
  return {
    source: "pagelens_xhs",
    ...(id ? { deviceId: id } : {}),
    marketingGoal: typeof report?.marketingGoal === "string" ? report.marketingGoal.trim() : "",
    keywords: keywordList(report?.keywords),
    tags,
    marketSummary,
    leads: (Array.isArray(leads) ? leads : [])
      .filter(lead => lead && typeof lead === "object")
      .map(lead => ({
        ...leadRecord(lead),
        tags: resolveXhsLeadTags({ report, lead, categoryTags, autoTagKeywords }),
      })),
  };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function aborted(extra = {}) {
  return fail("aborted", "上传已取消。", extra);
}

function permissionGranted(result) {
  if (result === true) return true;
  if (!result || typeof result !== "object") return false;
  if (result.ok === true || result.granted === true) return true;
  return false;
}

async function defaultChromePermission(pattern) {
  const permissions = globalThis.chrome?.permissions;
  if (!pattern) return false;
  if (typeof permissions?.request !== "function") return true;
  if (typeof permissions.contains === "function") {
    try {
      if (await permissions.contains({ origins: [pattern] })) return true;
    } catch {
      // 查询失败时继续申请，避免把已授权主机当成拒绝。
    }
  }
  try {
    return await permissions.request({ origins: [pattern] }) === true;
  } catch {
    return false;
  }
}

async function ensureHostPermission(baseUrl, requestPermission) {
  const pattern = gatewayOriginPattern(baseUrl);
  if (!pattern) return { ok: false, pattern };
  try {
    if (typeof requestPermission === "function") {
      return { ok: permissionGranted(await requestPermission(pattern, baseUrl)), pattern };
    }
    return { ok: await defaultChromePermission(pattern), pattern };
  } catch {
    return { ok: false, pattern };
  }
}

export async function ensureCrmHostPermission(baseUrl, requestPermission) {
  const clean = normalizeCrmBaseUrl(baseUrl);
  if (!clean) return { ok: false, pattern: "" };
  return ensureHostPermission(clean, requestPermission);
}

function rejectionFromSignal(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const name = typeof reason?.name === "string" && reason.name ? reason.name : "AbortError";
  const message = typeof reason === "string" && reason ? reason : "The operation was aborted";
  return new DOMException(message, name);
}

// Race the body read against caller cancel and the import deadline. The abort
// listener is removed in finally so a settled body does not retain the signal.
async function awaitWithSignal(work, signal) {
  const pending = Promise.resolve(work);
  if (!signal) return pending;
  if (signal.aborted) {
    pending.catch(() => {});
    throw rejectionFromSignal(signal);
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(rejectionFromSignal(signal));
    signal.addEventListener("abort", onAbort);
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function readBody(response, signal) {
  try {
    if (typeof response?.text === "function") {
      const text = await awaitWithSignal(response.text(), signal);
      if (!text) return { text: "", json: null };
      try {
        return { text, json: JSON.parse(text) };
      } catch {
        return { text, json: null };
      }
    }
    if (typeof response?.json === "function") {
      return { text: "", json: await awaitWithSignal(response.json(), signal) };
    }
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
    return { text: "", json: null };
  }
  return { text: "", json: null };
}

function responsePayload(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  const data = json.data;
  if (data && typeof data === "object" && !Array.isArray(data)) return { ...json, ...data };
  return json;
}

function expectedCrmScope(expected) {
  if (typeof expected === "string") return expected.trim();
  const fields = [expected?.tenantId, expected?.userId, expected?.identify, expected?.edition ?? expected?.clientType];
  if (!fields.every(field => typeof field === "string" || Number.isSafeInteger(field))) return "";
  const scope = fields.map(field => String(field).trim()).join(":");
  return expected.scope && scope !== expected.scope ? "" : scope;
}

function textMessage(json, text, fallback) {
  const error = json?.error;
  const candidates = [
    json?.message,
    typeof error === "string" ? error : error?.message,
    json?.reason,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const message = candidate.trim();
    if (!message || /^CLOUD_ONLY$/i.test(message)) continue;
    return message;
  }
  if (json) return fallback;
  const body = String(text || "").replace(/\s+/g, " ").trim();
  if (body && body.length <= 300 && !body.startsWith("<")) return body;
  return fallback;
}

function isCloudOnly(status, json, text) {
  if (status !== 503) return false;
  const fields = [json?.code, json?.error, json?.reason, json?.message, text];
  return fields.some(value => String(value || "").toUpperCase().includes("CLOUD_ONLY"));
}

function countOf(body, key, fallback) {
  const alias = body?.[key] ?? body?.[`${key}Count`];
  if (alias == null) return fallback;
  const number = Number(alias);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.floor(number);
}

function validChunkIndex(raw, length) {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < length) return raw;
  if (typeof raw === "string" && /^(0|[1-9]\d*)$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (parsed >= 0 && parsed < length) return parsed;
  }
  return -1;
}

function itemUserId(item) {
  const direct = String(item?.userId ?? item?.user_id ?? "").trim();
  if (direct) return direct;
  const dedupe = String(item?.dedupeKey ?? item?.dedupe_key ?? "").trim();
  if (dedupe.startsWith("uid:")) return dedupe.slice(4).trim();
  return "";
}

function hasExplicitIndex(item) {
  return item?.index !== undefined && item?.index !== null && item?.index !== "";
}

function alignItems(serverItems, leads, indices, payloadLeads = []) {
  const items = Array.isArray(serverItems) ? serverItems : [];
  const sentLeads = Array.isArray(payloadLeads) ? payloadLeads : [];
  const used = new Set();
  const byChunkIndex = new Map();
  for (let slot = 0; slot < items.length; slot += 1) {
    const item = items[slot];
    if (!item || typeof item !== "object" || !hasExplicitIndex(item)) continue;
    const chunkIdx = validChunkIndex(item.index, leads.length);
    if (chunkIdx >= 0 && !byChunkIndex.has(chunkIdx)) {
      byChunkIndex.set(chunkIdx, slot);
    }
  }
  return leads.map((lead, offset) => {
    const userId = String(lead?.userId ?? "").trim();
    let slot = -1;
    if (byChunkIndex.has(offset)) {
      const candidate = byChunkIndex.get(offset);
      if (!used.has(candidate)) slot = candidate;
    }
    if (slot < 0 && userId) {
      slot = items.findIndex((item, index) => {
        if (used.has(index) || !item || typeof item !== "object") return false;
        if (hasExplicitIndex(item)) return false;
        return itemUserId(item) === userId;
      });
    }
    if (slot < 0) {
      return {
        index: indices[offset],
        userId,
        crmLeadId: "",
        action: "unconfirmed",
        skipped: true,
        unconfirmed: true,
      };
    }
    used.add(slot);
    const server = items[slot];
    const actionRaw = String(server.action || server.status || "").trim().toLowerCase();
    const confirmed = actionRaw === "created" || actionRaw === "updated" || actionRaw === "upserted";
    const skipped = server.skipped === true || actionRaw === "skipped" || actionRaw === "skip" || !confirmed;
    const action = confirmed ? actionRaw : (actionRaw || "unconfirmed");
    const crmLeadId = String(server.crmLeadId || server.crm_lead_id || server.leadId || server.id || "").trim();
    const serverTags = Array.isArray(server.crmTags) ? server.crmTags : Array.isArray(server.tags) ? server.tags : null;
    const sentTags = Array.isArray(sentLeads[offset]?.tags) ? sentLeads[offset].tags : null;
    const resolvedTags = serverTags !== null
      ? parseCategoryTags(serverTags)
      : (confirmed && sentTags !== null ? parseCategoryTags(sentTags) : null);
    return {
      ...server,
      index: indices[offset],
      userId,
      crmLeadId,
      action,
      skipped,
      ...(resolvedTags !== null ? { crmTags: resolvedTags } : {}),
      ...(confirmed ? {} : { unconfirmed: action === "unconfirmed" }),
    };
  });
}

function slicePairs(pairs, size) {
  const batches = [];
  const step = Math.max(1, size);
  for (let offset = 0; offset < pairs.length; offset += step) batches.push(pairs.slice(offset, offset + step));
  return batches;
}

const SAFE_REQUEST_ID_CHARS_RE = /^[A-Za-z0-9._-]+$/;

function safeRequestId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || !SAFE_REQUEST_ID_CHARS_RE.test(trimmed)) return "";
  return trimmed.slice(0, 64);
}

function extractRequestId(response, json) {
  let headerId = "";
  try {
    const headers = response?.headers;
    if (headers && typeof headers.get === "function") {
      headerId = safeRequestId(headers.get("x-request-id"));
    }
  } catch {
    headerId = "";
  }
  return headerId || safeRequestId(json?.requestId) || safeRequestId(json?.request_id) || "";
}

const CRM_IMPORT_TIMEOUT_MS = 30_000;

function crmImportTimeoutMs(timeoutMs) {
  if (timeoutMs == null || timeoutMs === "") return CRM_IMPORT_TIMEOUT_MS;
  const value = Number(timeoutMs);
  if (!Number.isFinite(value) || value < 0) return CRM_IMPORT_TIMEOUT_MS;
  return value;
}

function openCrmImportSignal(external, timeoutMs) {
  const ms = crmImportTimeoutMs(timeoutMs);
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, ms);
  const abortFromCaller = () => controller.abort(external?.reason);
  if (external?.aborted) abortFromCaller();
  else external?.addEventListener("abort", abortFromCaller);
  return {
    signal: controller.signal,
    cancel() {
      clearTimeout(timer);
      external?.removeEventListener("abort", abortFromCaller);
    },
    didTimeout(error) {
      return timedOut || error?.name === "TimeoutError";
    },
  };
}

function gatewayLoginExpired(json) {
  return [json?.code, json?.data?.code].some(code => Number(code) === -702);
}

function negativeGatewayCode(code) {
  if (code == null || code === "") return false;
  const number = Number(code);
  return Number.isFinite(number) && number < 0 && number !== -702;
}

function crmHttpEnvelopeFailed(json) {
  const data = json?.data;
  const nested = data && typeof data === "object" && !Array.isArray(data) ? data : null;
  if (json?.success === false || nested?.success === false) return true;
  if (nested?.ok === false) return true;
  if (nested?.error) return true;
  if (negativeGatewayCode(json?.code) || negativeGatewayCode(nested?.code)) return true;
  // { ok:false, error, message } keeps the historical http_error path. An error
  // with no top-level message, including { ok:false, error }, is a business failure.
  if (!json?.error) return false;
  const explicitRejection = json.ok === false && typeof json.message === "string" && json.message.trim();
  return !explicitRejection;
}

function envelopeFailMessage(json, text, fallback = "CRM 上传失败。") {
  const data = json?.data;
  const nested = data && typeof data === "object" && !Array.isArray(data) ? data : null;
  // Nested business failures own the message. A generic envelope message must not hide them.
  const nestedFailed = Boolean(nested && (
    nested.error || nested.ok === false || nested.success === false || negativeGatewayCode(nested.code)
  ));
  if (nestedFailed) {
    const nestedMessage = textMessage(nested, "", "");
    if (nestedMessage) return nestedMessage;
  }
  return textMessage(json, text, fallback);
}

function withRequestId(message, requestId) {
  if (!requestId || String(message).includes(requestId)) return message;
  return `${message}（请求号 ${requestId}）`;
}

export async function uploadXhsLeadsToCrm({
  report,
  selectedIndices,
  baseUrl,
  flowReleaseStatus,
  settings,
  storage,
  fetchImpl,
  requestPermission,
  signal,
  deviceId,
  resolveIdentity = false,
  expectedIdentity,
  autoUploadTier,
  requireAiQualified = false,
  categoryTags,
  autoTagKeywords,
  timeoutMs,
} = {}) {
  if (signal?.aborted) return aborted();
  const explicit = normalizeCrmBaseUrl(baseUrl);
  const bound = expectedIdentity !== undefined;
  const gateway = normalizeCrmBaseUrl(flowReleaseStatus?.baseUrl);
  if (bound && (!gateway || flowReleaseStatus?.enabled === false || (baseUrl && explicit !== gateway))) {
    return fail("gateway_mismatch", "请使用派单时连接的 CRM 网关。");
  }
  // Bot tasks can only import to the gateway that verified the workflow, never a saved custom endpoint.
  const savedBaseUrl = bound ? gateway : explicit || await loadSavedCrmBaseUrl(storage);
  const resolved = await resolveCrmBaseUrl({ flowReleaseStatus, savedBaseUrl, settings });
  const cleanBase = resolved.baseUrl;
  if (!cleanBase) {
    return fail("missing_base_url", "请先填写 ai-agent-node 地址，例如 http://127.0.0.1:8811。");
  }
  let industryCode;
  try {
    industryCode = crmIndustryCode(cleanBase, flowReleaseStatus);
  } catch {
    return fail("invalid_industry", "请重新选择 Bot 所属行业。");
  }
  const crmUrl = buildCrmPageUrl(cleanBase, industryCode);
  const selection = selectValuableLeads(report, selectedIndices, autoUploadTier, requireAiQualified);
  if (!selection.leads.length) {
    return fail("no_valuable_leads", "没有可上传的有价值用户。", {
      baseUrl: cleanBase,
      crmUrl,
      mode: selection.mode,
      skippedIrrelevant: selection.skippedIrrelevant,
      totalCandidates: selection.totalCandidates,
    });
  }

  const permission = await ensureHostPermission(cleanBase, requestPermission);
  if (!permission.ok) {
    return fail("permission_denied", "未授予该 CRM 网关的站点访问权限。", {
      baseUrl: cleanBase,
      crmUrl,
      pattern: permission.pattern,
    });
  }
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return fail("network", "网络异常，无法连接 CRM。", { baseUrl: cleanBase, crmUrl });
  }
  const expected = expectedCrmScope(expectedIdentity);
  const appliedTags = resolveXhsBatchTags({ report, categoryTags, autoTagKeywords });
  const meta = { crmUrl, baseUrl: cleanBase, industryCode, ...selection, identity: null, appliedTags };
  const resolvedDeviceId = String(deviceId || flowReleaseStatus?.deviceId || "").trim();
  const pairs = selection.leads.map((lead, index) => ({ lead, index: selection.indices[index] }));
  const batches = slicePairs(pairs, MAX_CRM_IMPORT_BATCH);
  const parts = [];

  for (const batch of batches) {
    if (signal?.aborted) return aborted(partialReceipt(parts, meta));
    // Check every batch. A user can switch accounts during a long import.
    if (bound || (resolveIdentity && !parts.length)) {
      const current = await fetchGatewayIdentity(cleanBase, fetchFn, industryCode, { signal }).catch(() => null);
      if (signal?.aborted) return aborted(partialReceipt(parts, meta));
      if (bound && (!current || !expected || current.scope !== expected ||
          (industryCode && current.edition !== `0-${industryCode}`))) {
        return fail("identity_mismatch", "无法确认原派单账号或行业，已停止上传 CRM。", {
          baseUrl: cleanBase, crmUrl, ...partialReceipt(parts, meta),
        });
      }
      if (current) {
        const { tenantId, userId, identify, edition } = current;
        meta.identity = { tenantId, userId, identify, edition };
      }
    }
    const payload = buildCrmImportPayload({
      report,
      leads: batch.map(item => item.lead),
      deviceId: resolvedDeviceId,
      categoryTags,
      autoTagKeywords,
    });
    let response;
    let parsed = { text: "", json: null };
    const deadline = openCrmImportSignal(signal, timeoutMs);
    try {
      const init = {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...industryHeaders(industryCode),
        },
        body: JSON.stringify(payload),
        signal: deadline.signal,
      };
      response = await fetchFn(`${cleanBase}${CRM_IMPORT_PATH}`, init);
      parsed = await readBody(response, deadline.signal);
    } catch (error) {
      if (signal?.aborted) return aborted(partialReceipt(parts, meta));
      if (deadline.didTimeout(error)) {
        return fail("timeout", "CRM 上传请求超时。", {
          baseUrl: cleanBase,
          crmUrl,
          ...partialReceipt(parts, meta),
        });
      }
      if (error?.name === "AbortError") return aborted(partialReceipt(parts, meta));
      return fail("network", error?.message || "网络异常，无法连接 CRM。", {
        baseUrl: cleanBase,
        crmUrl,
        ...partialReceipt(parts, meta),
      });
    } finally {
      deadline.cancel();
    }
    const status = Number(response?.status);
    const { text, json } = parsed;
    if (signal?.aborted) return aborted(partialReceipt(parts, meta));
    if (!json && deadline.didTimeout()) {
      return fail("timeout", "CRM 上传请求超时。", {
        baseUrl: cleanBase,
        crmUrl,
        ...partialReceipt(parts, meta),
      });
    }
    const requestId = extractRequestId(response, json);
    const requestIdField = requestId ? { requestId } : {};
    if (status === 401 || status === 403 || gatewayLoginExpired(json)) {
      const message = gatewayLoginExpired(json) ? "网关登录已失效，请重新登录 ai-agent-node。"
        : textMessage(json, text, "请先登录 ai-agent-node，再上传到 CRM。");
      return fail("auth_required", withRequestId(message, requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    if (isCloudOnly(status, json, text)) {
      return fail("cloud_only", withRequestId(textMessage(json, text, "CRM 仅在云端节点可用（CLOUD_ONLY）。"), requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    if (status === 404) {
      return fail("crm_disabled", withRequestId("当前环境未启用 CRM 服务。", requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    if (!response?.ok) {
      return fail("http_error", withRequestId(envelopeFailMessage(json, text, `CRM 上传失败（HTTP ${status || "未知"}）。`), requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return fail("http_error", withRequestId(textMessage(null, text, "CRM 返回了非 JSON 响应，请检查网关地址或登录状态。"), requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    // Nested business errors ({ ok:false, data:{ error } } / { ok:false, error }) are
    // server_error. A bare { ok:false } or { ok:false, message } stays http_error.
    if (crmHttpEnvelopeFailed(json)) {
      return fail("server_error", withRequestId(envelopeFailMessage(json, text), requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    if (json.ok === false) {
      return fail("http_error", withRequestId(textMessage(json, text, "CRM 上传失败。"), requestId), {
        status,
        crmUrl,
        baseUrl: cleanBase,
        ...partialReceipt(parts, meta),
        ...requestIdField,
      });
    }
    const body = responsePayload(json);
    const serverItems = Array.isArray(body.items) ? body.items : Array.isArray(body.leads) ? body.leads : [];
    const items = alignItems(serverItems, batch.map(item => item.lead), batch.map(item => item.index), payload.leads);
    parts.push({
      batchId: String(body.batchId || body.batch_id || "").trim(),
      ...(requestId ? { requestId } : {}),
      created: countOf(body, "created", items.filter(item => item.action === "created").length),
      updated: countOf(body, "updated", items.filter(item => item.action === "updated").length),
      skipped: countOf(body, "skipped", items.filter(item => item.skipped).length),
      submitted: batch.length,
      items,
    });
  }

  return mergeReceipt(parts, meta);
}

function partialReceipt(parts, meta) {
  if (!parts.length) return {};
  const merged = mergeReceipt(parts, meta);
  delete merged.ok;
  delete merged.requestId;
  return merged;
}

function mergeReceipt(parts, meta) {
  const items = parts.flatMap(part => part.items);
  const batchIds = [];
  const requestIds = [];
  for (const part of parts) {
    if (part.batchId && !batchIds.includes(part.batchId)) batchIds.push(part.batchId);
    if (part.requestId && !requestIds.includes(part.requestId)) requestIds.push(part.requestId);
  }
  const synced = [];
  const seen = new Set();
  for (const item of items) {
    if (item.skipped || !Number.isInteger(item.index) || seen.has(item.index)) continue;
    seen.add(item.index);
    synced.push(item.index);
  }
  return {
    ok: true,
    batchId: batchIds.join(","),
    ...(requestIds.length ? { requestId: requestIds.join(",") } : {}),
    created: parts.reduce((sum, part) => sum + part.created, 0),
    updated: parts.reduce((sum, part) => sum + part.updated, 0),
    skipped: parts.reduce((sum, part) => sum + part.skipped, 0),
    totalSubmitted: parts.reduce((sum, part) => sum + part.submitted, 0),
    items,
    syncedIndices: synced,
    crmUrl: meta.crmUrl,
    baseUrl: meta.baseUrl,
    mode: meta.mode,
    skippedIrrelevant: meta.skippedIrrelevant,
    identity: meta.identity,
    ...(meta.industryCode ? { industryCode: meta.industryCode } : {}),
    appliedTags: Array.isArray(meta.appliedTags) ? meta.appliedTags.slice() : [],
  };
}
