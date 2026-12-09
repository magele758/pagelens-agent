/**
 * 小红书有价值用户上传至 ai-agent-node CRM 的客户端契约（Wave 0 契约桩，由 Wave 1 完整实现）。
 *
 * 与 ai-agent-node `POST /api/crm/leads/import` 契约对齐。
 */

export const XHS_CRM_BASE_URL_KEY = "pagelens.xhs.crmBaseUrl.v1";
export const CRM_IMPORT_PATH = "/api/crm/leads/import";
export const CRM_WEB_PATH = "/ai-agent-web/crm";
export const MAX_CRM_IMPORT_BATCH = 200;

export function normalizeCrmBaseUrl(raw) {
  const value = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function buildCrmPageUrl(baseUrl) {
  const clean = normalizeCrmBaseUrl(baseUrl);
  return clean ? `${clean}${CRM_WEB_PATH}` : "";
}

export function deriveBaseUrlFromSettings(_settings) {
  return "";
}

export async function loadSavedCrmBaseUrl(_storage) {
  return "";
}

export async function saveCrmBaseUrl(_baseUrl, _storage) {
  return "";
}

export async function resolveCrmBaseUrl({ flowReleaseStatus, savedBaseUrl, settings } = {}) {
  const lockedBase = normalizeCrmBaseUrl(flowReleaseStatus?.baseUrl);
  if (flowReleaseStatus?.lockedByPackagedDefaults && lockedBase) {
    return { baseUrl: lockedBase, source: "flow-release-locked", locked: true };
  }
  if (lockedBase) {
    return { baseUrl: lockedBase, source: "flow-release", locked: false };
  }
  const saved = normalizeCrmBaseUrl(savedBaseUrl);
  if (saved) {
    return { baseUrl: saved, source: "saved", locked: false };
  }
  const derived = normalizeCrmBaseUrl(deriveBaseUrlFromSettings(settings));
  if (derived) {
    return { baseUrl: derived, source: "provider", locked: false };
  }
  return { baseUrl: "", source: "none", locked: false };
}

export function selectValuableLeads(_report, _selectedIndices) {
  return { leads: [], mode: "valuable", skippedIrrelevant: 0, totalCandidates: 0 };
}

export function buildCrmImportPayload({ report, leads = [], ledger = null, deviceId = "" } = {}) {
  return {
    source: "pagelens_xhs",
    deviceId: String(deviceId || "").trim() || undefined,
    marketingGoal: typeof report?.marketingGoal === "string" ? report.marketingGoal.trim() : "",
    keywords: Array.isArray(report?.keywords) ? report.keywords : [],
    marketSummary: report?.marketSummary && typeof report.marketSummary === "object" ? report.marketSummary : {},
    leads: Array.isArray(leads) ? leads : [],
    ...(ledger ? {} : {}),
  };
}

export async function uploadXhsLeadsToCrm(_options = {}) {
  return { ok: false, code: "not_implemented", message: "尚未实现 CRM 上传" };
}
