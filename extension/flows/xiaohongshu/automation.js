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
import { isValidXhsSort, isXiaohongshuUrl } from "./routes.js";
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

function normalizeCriteria(source) {
  const criteria = {};
  for (const [key, minimum] of Object.entries(CRITERIA_MINIMUMS)) {
    const number = numericValue(source?.[key]);
    if (Number.isFinite(number) && number >= minimum) criteria[key] = number;
  }
  const includeAuthors = optionalBoolean(source?.includeAuthors);
  if (includeAuthors !== undefined) criteria.includeAuthors = includeAuthors;
  return criteria;
}

export function normalizeXhsCollectJob(job = {}) {
  const source = job?.request && typeof job.request === "object" ? { ...job, ...job.request } : job ?? {};
  const tabId = numericValue(source.tabId);
  // Only pass fields used for discovery and CRM import. Outreach fields are ignored.
  return {
    keywords: parseKeywordList(source.keywords),
    marketingGoal: typeof source.marketingGoal === "string" ? source.marketingGoal.trim() : undefined,
    categoryTags: source.categoryTags === undefined ? undefined : parseCategoryTags(source.categoryTags),
    autoTagKeywords: optionalBoolean(source.autoTagKeywords),
    autoUploadCrm: optionalBoolean(source.autoUploadCrm),
    crmBaseUrl: normalizeCrmBaseUrl(source.crmBaseUrl),
    sort: isValidXhsSort(source.sort) ? source.sort : "general",
    dedup: optionalBoolean(source.dedup) ?? true,
    excludeNoteIds: normalizeExcludeNoteIds(source.excludeNoteIds),
    pacing: typeof source.pacing === "string" && Object.hasOwn(XHS_PACING_PROFILES, source.pacing)
      ? source.pacing : "standard",
    useModel: optionalBoolean(source.useModel) ?? true,
    criteria: normalizeCriteria(source.criteria),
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
  let autoUploadCrm = request.autoUploadCrm ?? false;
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
    const [settings, marketingGoal, savedPrefs, flowReleaseStatus, tab] = await Promise.all([
      deps.settings ?? loadSettings(),
      request.marketingGoal ?? loadGoal(storage),
      needsCrmPrefs ? loadCrmPrefs(storage) : null,
      getFlowReleaseStatus ? getFlowReleaseStatus() : Promise.resolve(providedFlowReleaseStatus ?? null),
      getTab(request.tabId),
    ]);
    const prefs = normalizeXhsCrmPrefs(savedPrefs);
    const categoryTags = request.categoryTags ?? prefs.categoryTags;
    const autoTagKeywords = request.autoTagKeywords ?? prefs.autoTagKeywords;
    autoUploadCrm = request.autoUploadCrm ?? prefs.autoUploadCrm;
    signal?.throwIfAborted();
    const result = await discoverLeads({
      tab, keywords: request.keywords, sort: request.sort, marketingGoal, pacing: request.pacing,
      dedup: request.dedup, excludeNoteIds: request.excludeNoteIds,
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
