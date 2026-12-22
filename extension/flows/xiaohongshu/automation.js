import { requireHostUrl } from "../../lib/optional-permissions.js";
import { loadSettings as loadExtensionSettings } from "../../lib/storage.js";
import {
  loadXhsCrmPrefs,
  normalizeCrmBaseUrl,
  normalizeXhsCrmPrefs,
  parseCategoryTags,
  uploadXhsLeadsToCrm,
} from "./crm-upload.js";
import { normalizeExcludeNoteIds } from "./note-ledger.js";
import { applyXhsRemotePayload } from "./remote-config.js";
import { DEFAULT_XHS_TIME_RANGE, isValidXhsSort, isXiaohongshuUrl, normalizeXhsTimeRange } from "./routes.js";
import { clampLeadAgeDays, cleanFilterKeywords, deriveDefaultMarketingGoal } from "./bot-settings.js";
import { loadMarketingGoal, runXhsLeadDiscovery, XHS_PACING_PROFILES } from "./runtime.js";
import { parseKeywordList } from "./scoring.js";
import { emitXhsRunReport } from "./telemetry.js";

export const XHS_COLLECT_INBOX_ACTION = "xhs_collect_leads";

const CRITERIA_MINIMUMS = {
  minLikes: 0,
  minComments: 0,
  maxNotes: 1,
  maxScrollRounds: 0,
  maxComments: 1,
};

const CRITERIA_ALIASES = {
  minLikes: ["minLikes", "min_likes"],
  minComments: ["minComments", "min_comments"],
  maxNotes: ["maxNotes", "max_notes"],
  maxScrollRounds: ["maxScrollRounds", "max_scroll_rounds"],
  maxComments: ["maxComments", "max_comments"],
};

const SORT_ALIASES = Object.freeze({
  auto: "auto",
  自动: "auto",
  智能: "auto",
  智能防重: "auto",
  general: "general",
  综合: "general",
  综合推荐: "general",
  hot: "hot",
  最热: "hot",
  热门: "hot",
  latest: "latest",
  最新: "latest",
});

export function normalizeXhsSort(value, fallback = "general") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  const mapped = SORT_ALIASES[trimmed] ?? SORT_ALIASES[trimmed.toLowerCase()];
  if (mapped && isValidXhsSort(mapped)) return mapped;
  return fallback;
}

function pickField(source, keys) {
  for (const key of keys) {
    if (source && source[key] !== undefined) return source[key];
  }
  return undefined;
}

function optionalBoolean(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (normalized === true || normalized === "true") return true;
  if (normalized === false || normalized === "false") return false;
  return undefined;
}

function numericValue(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) return Number(value);
  return NaN;
}

export const XHS_TIME_RANGE_KEYS = Object.freeze(["timeRange", "time_range"]);
export const XHS_MAX_LEAD_AGE_KEYS = Object.freeze(["maxLeadAgeDays", "max_lead_age_days", "leadAgeDays", "lead_age_days"]);
export const XHS_EXCLUDE_KEYWORD_KEYS = Object.freeze([
  "excludeKeywords", "exclude_keywords", "filterKeywords", "filter_keywords", "negativeKeywords", "negative_keywords",
]);

// undefined = not provided (callers may inherit saved settings); [] / 0 are explicit.
export function pickXhsFreshnessFilters(source) {
  const out = {};
  const rawTimeRange = pickField(source, XHS_TIME_RANGE_KEYS);
  if (typeof rawTimeRange === "string") out.timeRange = normalizeXhsTimeRange(rawTimeRange, DEFAULT_XHS_TIME_RANGE);
  const rawAge = pickField(source, XHS_MAX_LEAD_AGE_KEYS);
  const age = numericValue(rawAge);
  if (Number.isFinite(age)) out.maxLeadAgeDays = clampLeadAgeDays(age, 0);
  const rawExclude = pickField(source, XHS_EXCLUDE_KEYWORD_KEYS);
  if (Array.isArray(rawExclude) || typeof rawExclude === "string") out.excludeKeywords = cleanFilterKeywords(rawExclude);
  return out;
}

function normalizeCriteria(source) {
  const criteria = {};
  for (const [key, minimum] of Object.entries(CRITERIA_MINIMUMS)) {
    const raw = pickField(source, CRITERIA_ALIASES[key] || [key]);
    const number = numericValue(raw);
    if (Number.isFinite(number) && number >= minimum) criteria[key] = number;
  }
  const includeAuthors = optionalBoolean(pickField(source, ["includeAuthors", "include_authors"]));
  if (includeAuthors !== undefined) criteria.includeAuthors = includeAuthors;
  const rawIntent = pickField(source, ["intentKeywords", "intent_keywords"]);
  if (rawIntent !== undefined) {
    if (Array.isArray(rawIntent)) {
      criteria.intentKeywords = parseKeywordList(rawIntent.filter(item => typeof item === "string"));
    } else if (typeof rawIntent === "string") {
      criteria.intentKeywords = parseKeywordList(rawIntent);
    }
  }
  const filters = pickXhsFreshnessFilters(source);
  if (filters.maxLeadAgeDays !== undefined) criteria.maxLeadAgeDays = filters.maxLeadAgeDays;
  if (filters.excludeKeywords !== undefined) criteria.excludeKeywords = filters.excludeKeywords;
  return criteria;
}

export function normalizeXhsCollectJob(job = {}) {
  const source = job?.request && typeof job.request === "object" ? { ...job, ...job.request } : job ?? {};
  const tabId = numericValue(pickField(source, ["tabId", "tab_id"]));
  const rawMarketingGoal = pickField(source, ["marketingGoal", "marketing_goal"]);
  const rawCategoryTags = pickField(source, ["categoryTags", "category_tags", "tags"]);
  const rawAutoTagKeywords = pickField(source, ["autoTagKeywords", "auto_tag_keywords"]);
  const rawAutoUploadCrm = pickField(source, ["autoUploadCrm", "auto_upload_crm"]);
  const rawCrmBaseUrl = pickField(source, ["crmBaseUrl", "crm_base_url"]);
  const rawDedup = pickField(source, ["dedup", "skipCollected", "skip_collected"]);
  const rawExcludeNoteIds = pickField(source, ["excludeNoteIds", "exclude_note_ids"]);
  const rawUseModel = pickField(source, ["useModel", "use_model"]);
  const rawCloseCreatedTab = pickField(source, ["closeCreatedTab", "close_created_tab", "closeTab", "close_tab"]);
  const mergedCriteriaSource = source.criteria && typeof source.criteria === "object"
    ? { ...source, ...source.criteria }
    : source;
  // Only pass fields used for discovery and CRM import. Outreach fields are ignored.
  return {
    keywords: parseKeywordList(pickField(source, ["keywords", "keyword", "topics"])),
    marketingGoal: typeof rawMarketingGoal === "string" ? rawMarketingGoal.trim() : undefined,
    categoryTags: rawCategoryTags === undefined ? undefined : parseCategoryTags(rawCategoryTags),
    autoTagKeywords: optionalBoolean(rawAutoTagKeywords),
    autoUploadCrm: optionalBoolean(rawAutoUploadCrm),
    crmBaseUrl: normalizeCrmBaseUrl(rawCrmBaseUrl),
    sort: normalizeXhsSort(source.sort, "general"),
    timeRange: pickXhsFreshnessFilters(mergedCriteriaSource).timeRange ?? DEFAULT_XHS_TIME_RANGE,
    dedup: optionalBoolean(rawDedup) ?? true,
    excludeNoteIds: normalizeExcludeNoteIds(rawExcludeNoteIds),
    pacing: typeof source.pacing === "string" && Object.hasOwn(XHS_PACING_PROFILES, source.pacing)
      ? source.pacing : "standard",
    useModel: optionalBoolean(rawUseModel) ?? true,
    closeCreatedTab: optionalBoolean(rawCloseCreatedTab) ?? true,
    criteria: normalizeCriteria(mergedCriteriaSource),
    tabId: Number.isSafeInteger(tabId) && tabId > 0 ? tabId : undefined,
  };
}

async function getXhsTab(tabId, tabs) {
  try {
    if (tabId !== undefined) return await tabs?.get?.(tabId);
    const active = await tabs?.query?.({ active: true, currentWindow: true });
    const activeXhs = active?.find(tab => isXiaohongshuUrl(tab.url));
    if (activeXhs) return activeXhs;
    const xhsTabs = await tabs?.query?.({ url: "https://*.xiaohongshu.com/*" });
    return xhsTabs?.find(tab => isXiaohongshuUrl(tab.url));
  } catch {
    return undefined;
  }
}

async function hasCrmHostPermission(pattern) {
  try {
    return await globalThis.chrome?.permissions?.contains?.({ origins: [pattern] }) === true;
  } catch {
    return false;
  }
}

export async function runXhsCollectAutomation(job, deps = {}) {
  const startedAt = Date.now();
  const {
    loadSettings = loadExtensionSettings,
    loadGoal = loadMarketingGoal,
    loadCrmPrefs = loadXhsCrmPrefs,
    discoverLeads = runXhsLeadDiscovery,
    uploadToCrm = uploadXhsLeadsToCrm,
    getFlowReleaseStatus = null,
    flowReleaseStatus: providedFlowReleaseStatus = null,
    prepareRemoteFlow = null,
    reportRemoteEvent = null,
    requestCrmPermission = hasCrmHostPermission,
    storage = globalThis.chrome?.storage,
    signal,
    tabs = globalThis.chrome?.tabs,
    scripting,
    requireHost = url => requireHostUrl(url, { interactive: false }),
    pacer,
    fetchImpl,
    sleep,
    getTab = tabId => getXhsTab(tabId, tabs),
    // Read-only inbox and Bot runs must not POST note ids unless a caller opts in.
    allowBackendDedupWrite = false,
    confirmBackendDedupWrite = null,
    dedupScopeStatus = null,
    syncBackendDedup,
  } = deps;
  const request = normalizeXhsCollectJob(job);
  const { criteria } = request;
  let releaseMeta = null;
  let autoUploadCrm = request.autoUploadCrm ?? true;
  let selectors;

  const reportRun = ({ result, error }) => {
    const durationMs = Math.max(0, Date.now() - startedAt);
    void emitXhsRunReport(reportRemoteEvent, {
      trigger: "inbox", result, error, durationMs, release: releaseMeta, autoUploadCrm, useModel: request.useModel,
    });
    return durationMs;
  };

  try {
    signal?.throwIfAborted();
    if (prepareRemoteFlow) {
      let decision;
      try {
        decision = await prepareRemoteFlow({ requireWrite: false });
      } catch (error) {
        decision = { message: error?.message };
      }
      if (decision?.allowed !== true) {
        const denied = { ok: false, code: "remote_denied", error: decision?.message || "远程规则未允许本次采集。" };
        const durationMs = decision?.code === "verify_fail"
          ? Math.max(0, Date.now() - startedAt)
          : reportRun({ result: denied });
        return { ...denied, durationMs };
      }
      releaseMeta = decision;
      const applied = applyXhsRemotePayload({ criteria }, decision.payload, decision.paramsCap);
      criteria.maxNotes = applied.config.maxNotes;
      selectors = applied.selectorsOverride ?? undefined;
    }

    const needsCrmPrefs = request.categoryTags === undefined
      || request.autoTagKeywords === undefined || request.autoUploadCrm === undefined;
    const [settings, loadedGoal, savedPrefs, flowReleaseStatus, tab] = await Promise.all([
      deps.settings ?? loadSettings(),
      request.marketingGoal ?? loadGoal(storage),
      needsCrmPrefs ? loadCrmPrefs(storage) : null,
      getFlowReleaseStatus ? getFlowReleaseStatus() : Promise.resolve(providedFlowReleaseStatus ?? null),
      getTab(request.tabId),
    ]);
    let marketingGoal = typeof loadedGoal === "string" ? loadedGoal.trim() : "";
    if (request.useModel !== false && !marketingGoal && request.keywords.length > 0) {
      marketingGoal = deriveDefaultMarketingGoal(request.keywords);
    }
    const prefs = normalizeXhsCrmPrefs(savedPrefs);
    const categoryTags = request.categoryTags ?? prefs.categoryTags;
    const autoTagKeywords = request.autoTagKeywords ?? prefs.autoTagKeywords;
    autoUploadCrm = request.autoUploadCrm ?? prefs.autoUploadCrm;
    signal?.throwIfAborted();
    const result = await discoverLeads({
      tab, keywords: request.keywords, sort: request.sort, timeRange: request.timeRange, marketingGoal, pacing: request.pacing,
      dedup: request.dedup, excludeNoteIds: request.excludeNoteIds,
      closeCreatedTab: request.closeCreatedTab,
      useModel: request.useModel, criteria, categoryTags, autoTagKeywords, autoUploadCrm,
      crm: {
        baseUrl: request.crmBaseUrl, flowReleaseStatus, settings, fetchImpl,
        requestPermission: requestCrmPermission, resolveIdentity: true, uploadFn: uploadToCrm,
      },
      flowReleaseStatus,
      gatewayBaseUrl: request.crmBaseUrl,
      fetchImpl,
      storage, settings, signal, tabs, scripting, requireHost, pacer, selectors, sleep,
      dedupScopeStatus,
      syncBackendDedup,
      allowBackendDedupWrite,
      confirmBackendDedupWrite,
    });
    return {
      ok: result.ok !== false,
      platform: "xiaohongshu",
      collectedAt: result.collectedAt,
      keywords: result.keywords || [],
      categoryTags: result.categoryTags || [],
      appliedTags: result.appliedTags || [],
      autoTagKeywords: result.autoTagKeywords !== false,
      autoUploadCrm,
      scannedNotes: result.scannedNotes ?? 0,
      qualifiedNotes: result.qualifiedNotes ?? 0,
      summary: {
        ...(result.summary || {}),
        skippedPreviouslyCollected: result.summary?.skippedPreviouslyCollected ?? 0,
      },
      ...(result.aiAnalysis?.status ? { aiStatus: result.aiAnalysis.status } : {}),
      ...(result.aiAnalysis && typeof result.aiAnalysis === "object" && !Array.isArray(result.aiAnalysis) ? {
        aiErrorCode: result.aiAnalysis.errorCode || null,
        aiFailedBatches: result.aiAnalysis.failedBatches ?? 0,
        aiTotalBatches: result.aiAnalysis.totalBatches ?? 0,
      } : {}),
      crmUpload: result.crmUpload || null,
      riskSignal: result.riskSignal || null,
      warnings: result.warnings || [],
      ...(result.error ? { error: result.error } : {}),
      durationMs: reportRun({ result }),
    };
  } catch (error) {
    reportRun({ result: error?.partialReport, error });
    throw error;
  }
}
