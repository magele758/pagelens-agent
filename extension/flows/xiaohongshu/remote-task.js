import { normalizeXhsSort, pickXhsFreshnessFilters, runXhsCollectAutomation } from "./automation.js";
import { normalizeExcludeNoteIds } from "./note-ledger.js";
import { applyXhsRemotePayload } from "./remote-config.js";
import { DEFAULT_XHS_TIME_RANGE, isXiaohongshuUrl, XHS_ORIGIN } from "./routes.js";
import { loadMarketingGoal, loadXhsKeywords, runXhsLeadDiscovery, suggestXhsKeywords, XHS_PACING_PROFILES } from "./runtime.js";
import { cleanBotKeywords, deriveDefaultMarketingGoal, loadXhsBotSettings } from "./bot-settings.js";
export { deriveDefaultMarketingGoal };
import { BOT_MODEL_ERROR_CODES, createXhsBotCompletion } from "./bot-model.js";
import { parseCategoryTags, uploadXhsLeadsToCrm } from "./crm-upload.js";
import { DEFAULT_COLLECTION_CRITERIA, parseKeywordList } from "./scoring.js";
import { buildXhsRunReportEvent } from "./telemetry.js";

const REMOTE_MAX_NOTES_CAP = 30;
const DEFAULT_MAX_COMMENTS = 40;

function field(value) {
  return typeof value === "string" ? value.trim().slice(0, 2400) : "";
}

function pickParam(source, keys) {
  for (const key of keys) {
    if (source && source[key] !== undefined) return source[key];
  }
  return undefined;
}

function optionalBool(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (normalized === true || normalized === "true") return true;
  if (normalized === false || normalized === "false") return false;
  return undefined;
}

function optionalFiniteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

const MIN_LIKES_KEYS = ["minLikes", "min_likes", "minLike", "min_like"];
const MIN_COMMENTS_KEYS = ["minComments", "min_comments", "minComment", "min_comment"];

function optionalNonNegativeInt(value) {
  const number = optionalFiniteNumber(value);
  if (number === undefined || number < 0) return undefined;
  return Math.floor(number);
}

function resolveAutoUploadTier(savedTier, requestedTier) {
  const base = savedTier === "high" ? "high" : "high_medium";
  const req = typeof requestedTier === "string" ? requestedTier.trim().toLowerCase() : "";
  // Remote callers may narrow high_medium -> high, but never widen high -> high_medium.
  if (req === "high") return "high";
  return base;
}

const REMOTE_TASK_ERROR = Symbol("xhsRemoteTaskError");

function remoteTaskError(message, code) {
  const error = new Error(message);
  error.code = code;
  error[REMOTE_TASK_ERROR] = true;
  return error;
}

function requireInput(message) {
  throw remoteTaskError(message, "xhs_target_required");
}

const KNOWN_AI_ERROR_CODES = new Set([
  ...Object.values(BOT_MODEL_ERROR_CODES),
  "model_invalid_json",
  "model_unavailable",
  "model_failed",
]);
const AI_DEGRADED_WARNING = "工作流网关模型分析降级，已保留规则评分，未触发严格 CRM 上传。";
const AI_PARTIAL_WARNING = "部分批次模型分析降级，未分析线索保留规则评分，已仅上传通过 AI 审核的线索。";
const AI_WARNING_BY_CODE = {
  model_timeout: "工作流网关模型请求超时，已保留规则评分，未触发严格 CRM 上传。",
  model_truncated: "工作流网关模型输出被截断，已保留规则评分。",
  model_incomplete: "工作流网关模型未返回完整的分析结果，已保留规则评分。",
  model_invalid_json: "工作流网关模型未返回可解析的 JSON，已保留规则评分。",
  model_auth_required: "工作流网关登录或模型权限失效，请重新登录后重试。",
  model_content_filtered: "工作流网关模型触发内容过滤，已保留规则评分。",
  model_http_4xx: "工作流网关模型接口返回异常状态，已保留规则评分。",
  model_http_5xx: "工作流网关模型接口返回异常状态，已保留规则评分。",
  model_network: "工作流网关模型请求失败，请检查网络和登录状态。",
  model_unavailable: "未检测到可用的工作流网关模型，已保留规则评分。",
};
const AI_PARTIAL_WARNING_BY_CODE = {
  model_timeout: "部分批次模型请求超时，未分析线索保留规则评分，已仅上传通过 AI 审核的线索。",
};
const RISK_SAFE_MESSAGES = {
  captcha: "小红书要求人工验证，已立即停止，已保留已采集数据。请手动完成验证后再重试。",
  login: "小红书出现登录墙，已立即停止，已保留已采集数据。请在浏览器中手动登录后再重试。",
  rate_limit: "小红书访问被中断，已保留已采集数据。",
  throttle: "小红书提示访问过于频繁，已立即停止，已保留已采集数据。请稍后再试。",
  halted: "小红书访问已被熔断停机，未发起新的请求。请人工处理后再恢复。",
  cooldown: "小红书访问仍在冷却中，未发起新的请求。请稍后再试。",
};
const REMOTE_TASK_SAFE_MESSAGES = {
  missing_permission: "请先在 Chrome 中允许跨境助手访问 www.xiaohongshu.com。",
  xhs_target_required: "请提供获客目标、客户画像和搜索关键词，或先在插件保存 Bot 采集配置。",
  xhs_tab_changed: "小红书任务标签页已跳转，已停止采集。",
  xhs_page_timeout: "小红书页面加载超时，请稍后重试。",
  gateway_not_ready: "工作流网关未连接或未授权，请先在插件设置中连接网关。",
  industry_mismatch: "工作流网关的行业与当前账号不一致，请先在插件设置中核对行业。",
  xhs_collection_failed: "小红书采集失败。",
  remote_denied: "远程规则未允许本次采集。",
  verify_fail: "远程规则校验失败，已停止采集。",
  risk_captcha: RISK_SAFE_MESSAGES.captcha,
  risk_login: RISK_SAFE_MESSAGES.login,
  risk_rate_limit: RISK_SAFE_MESSAGES.rate_limit,
  risk_throttle: RISK_SAFE_MESSAGES.throttle,
  risk_halted: RISK_SAFE_MESSAGES.halted,
  risk_cooldown: RISK_SAFE_MESSAGES.cooldown,
  captcha: RISK_SAFE_MESSAGES.captcha,
  login: RISK_SAFE_MESSAGES.login,
  rate_limit: RISK_SAFE_MESSAGES.rate_limit,
  throttle: RISK_SAFE_MESSAGES.throttle,
  halted: RISK_SAFE_MESSAGES.halted,
  cooldown: RISK_SAFE_MESSAGES.cooldown,
};
const KNOWN_REMOTE_TASK_ERROR_CODES = new Set([
  ...Object.keys(REMOTE_TASK_SAFE_MESSAGES),
  ...KNOWN_AI_ERROR_CODES,
]);
// Closed product codes emitted by page extractors and the origin pacer. They are
// not accepted from a foreign throw; only a collection result with a risk signal may keep them.
const PRODUCT_RISK_CODES = new Set([
  "XHS_CAPTCHA",
  "XHS_LOGIN_REQUIRED",
  "XHS_THROTTLE",
  "ORIGIN_HALTED",
  "ORIGIN_COOLDOWN",
]);

function boundedCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(Math.trunc(number), Number.MAX_SAFE_INTEGER);
}

function closedAiErrorCode(aiStatus, raw) {
  if (aiStatus === "ok" || aiStatus === "disabled") return null;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (KNOWN_AI_ERROR_CODES.has(text)) return text;
  if (aiStatus === "degraded") return "model_failed";
  return null;
}

function aiWarningFor(code, { crmUploaded = false } = {}) {
  if (!code) return null;
  if (crmUploaded) return AI_PARTIAL_WARNING_BY_CODE[code] || AI_PARTIAL_WARNING;
  return AI_WARNING_BY_CODE[code] || AI_DEGRADED_WARNING;
}

function fixedMessageForKnownCode(code, riskSignal) {
  if (riskSignal && RISK_SAFE_MESSAGES[riskSignal]) return RISK_SAFE_MESSAGES[riskSignal];
  if (KNOWN_AI_ERROR_CODES.has(code)) return aiWarningFor(code) || AI_DEGRADED_WARNING;
  return REMOTE_TASK_SAFE_MESSAGES[code] || "小红书采集失败。";
}

function collectionFailureCode(detail) {
  if (detail.riskSignal) {
    if (KNOWN_REMOTE_TASK_ERROR_CODES.has(detail.errorCode) || PRODUCT_RISK_CODES.has(detail.errorCode)) {
      return detail.errorCode;
    }
    return KNOWN_REMOTE_TASK_ERROR_CODES.has(detail.riskSignal) ? detail.riskSignal : "xhs_collection_failed";
  }
  return KNOWN_REMOTE_TASK_ERROR_CODES.has(detail.errorCode) ? detail.errorCode : "xhs_collection_failed";
}

function collectionFailureFromResult(detail) {
  const code = collectionFailureCode(detail);
  const message = detail.riskSignal
    ? fixedMessageForKnownCode(code, detail.riskSignal)
    : (code === "xhs_collection_failed" ? "小红书采集已中止。" : fixedMessageForKnownCode(code, null));
  return remoteTaskError(message, code);
}

function sanitizeForeignRemoteError(error) {
  const { detail } = buildXhsRunReportEvent({ error });
  if (!KNOWN_REMOTE_TASK_ERROR_CODES.has(detail.errorCode)) {
    return remoteTaskError("小红书采集失败。", "xhs_collection_failed");
  }
  return remoteTaskError(fixedMessageForKnownCode(detail.errorCode, detail.riskSignal), detail.errorCode);
}

// Use only scoped browser preferences. Requests can narrow the work or opt out,
// but can't bypass local opt-out, supply account credentials or choose any endpoints.
export async function resolveXhsBotJob(params, opts) {
  const { flowReleaseStatus: status, storage, signal } = opts;
  const prefs = await loadXhsBotSettings(status, storage);
  const panelGoal = String(await loadMarketingGoal(storage).catch(() => "") || "").trim().slice(0, 2400);
  const savedGoal = prefs.marketingGoal || panelGoal;
  const goalText = field(pickParam(params, ["marketingGoal", "marketing_goal"]));
  const portrait = field(pickParam(params, ["targetCustomerProfile", "customerProfile", "target_customer_profile", "customer_profile"]));
  const explicitGoal = [goalText, portrait && "目标客户画像：" + portrait].filter(Boolean).join("\n").slice(0, 2400);
  const differentGoal = Boolean(explicitGoal && savedGoal && explicitGoal !== savedGoal);
  const explicitKeywords = cleanBotKeywords(pickParam(params, ["keywords", "keyword", "topics"]));
  const panelKeywords = cleanBotKeywords(await loadXhsKeywords(storage).catch(() => []));
  const savedKeywords = prefs.keywords.length ? prefs.keywords : panelKeywords;
  let keywords = explicitKeywords.length ? explicitKeywords : (differentGoal ? [] : savedKeywords);
  const marketingGoal = explicitGoal || savedGoal || deriveDefaultMarketingGoal(keywords);
  let keywordSource = explicitKeywords.length ? "request" : "saved";
  const requestedUseModel = optionalBool(pickParam(params, ["useModel", "use_model"]));
  const useModel = Boolean(status?.identity && prefs.useModel !== false && requestedUseModel !== false && marketingGoal);
  const complete = useModel ? createXhsBotCompletion(status, { fetchImpl: opts.fetchImpl }) : undefined;
  if (!keywords.length) {
    if (!marketingGoal) requireInput("请提供获客目标、客户画像和搜索关键词，或先在插件保存 Bot 采集配置。");
    if (!complete) requireInput("没有可用的搜索词，请提供关键词或启用模型建议。");
    const suggestion = await suggestXhsKeywords({ marketingGoal, complete, signal, maxKeywords: 3 });
    keywords = cleanBotKeywords(suggestion.keywords?.map(item => item.keyword));
    if (!keywords.length) requireInput("未能按获客目标生成搜索词，请补充关键词并检查工作台模型权限。");
    keywordSource = "suggested";
  }
  const requestedAutoUpload = optionalBool(pickParam(params, ["autoUploadCrm", "auto_upload_crm"]));
  const localAutoUploadAllowed = prefs.autoUploadCrm !== false;
  const crmRequested = requestedAutoUpload !== false && (localAutoUploadAllowed || requestedAutoUpload === true);
  const autoUploadCrm = Boolean(crmRequested && localAutoUploadAllowed && useModel && opts.confirmCrmWrite);
  const autoUploadTier = resolveAutoUploadTier(prefs.autoUploadTier, pickParam(params, ["autoUploadTier", "auto_upload_tier"]));
  // Freshness / exclusion filters: an explicit request value (including [] or 0)
  // overrides for this run only; omitted values inherit the saved local settings.
  const criteriaSource = { ...(params?.criteria && typeof params.criteria === "object" ? params.criteria : {}), ...params };
  const requested = pickXhsFreshnessFilters(criteriaSource);
  const filters = {
    timeRange: requested.timeRange ?? prefs.timeRange ?? DEFAULT_XHS_TIME_RANGE,
    maxLeadAgeDays: requested.maxLeadAgeDays ?? prefs.maxLeadAgeDays ?? 0,
    excludeKeywords: requested.excludeKeywords ?? (Array.isArray(prefs.excludeKeywords) ? prefs.excludeKeywords : []),
    savedIntentKeywords: Array.isArray(prefs.intentKeywords) && prefs.intentKeywords.length ? prefs.intentKeywords : undefined,
  };
  return { marketingGoal, explicitGoal: Boolean(explicitGoal), keywords, keywordSource, useModel, complete, autoUploadCrm,
    autoUploadTier, savedAutoUploadTier: prefs.autoUploadTier, crmBlocked: crmRequested && !autoUploadCrm, filters };
}

function botSettingsChanged(current, plan) {
  if (current.autoUploadCrm === false) return true;
  if (current.configured && current.autoUploadTier === "high" && plan.autoUploadTier === "high_medium") return true;
  if (current.configured && current.marketingGoal && !plan.explicitGoal && current.marketingGoal !== plan.marketingGoal) return true;
  return false;
}

async function uploadXhsBotLeads(input, plan, opts) {
  const { flowReleaseStatus: status, storage, confirmCrmWrite } = opts;
  if (!plan.autoUploadCrm || !await confirmCrmWrite()) {
    return { ok: false, code: "identity_mismatch", message: "原工作流授权已变化，已停止 CRM 上传。" };
  }
  // The local user can revoke consent, narrow the tier, or change the saved target while a task runs.
  const current = await loadXhsBotSettings(status, storage);
  if (botSettingsChanged(current, plan)) {
    return { ok: false, code: "settings_changed", message: "本机采集配置已更改，已停止 CRM 上传。" };
  }
  return uploadXhsLeadsToCrm({
    ...input, baseUrl: status.baseUrl, deviceId: status.deviceId, flowReleaseStatus: status,
    expectedIdentity: status.identity, autoUploadTier: plan.autoUploadTier, requireAiQualified: true,
  });
}

export async function runXhsRemoteTask(params = {}, opts = {}) {
  const { signal, remotePayload, paramsCap } = opts;
  const tabs = opts.tabs ?? globalThis.chrome?.tabs;
  const permissions = opts.permissions ?? globalThis.chrome?.permissions;
  const createdIds = new Set();
  const closeTab = optionalBool(pickParam(params, ["closeTab", "close_tab", "closeCreatedTab", "close_created_tab"])) ?? true;
  async function assertTaskTab(id, { allowTransitionalBlank = false } = {}) {
    const tab = await tabs.get(id);
    signal?.throwIfAborted();
    const pendingOk = !tab?.pendingUrl || isXiaohongshuUrl(tab.pendingUrl);
    const onHost = isXiaohongshuUrl(tab?.url);
    const transitionalBlank = allowTransitionalBlank === true
      && (tab?.url === "" || tab?.url === "about:blank")
      && isXiaohongshuUrl(tab?.pendingUrl);
    if (!createdIds.has(id) || !pendingOk || (!onHost && !transitionalBlank)) {
      throw remoteTaskError("小红书任务标签页已跳转，已停止采集。", "xhs_tab_changed");
    }
  }

  try {
    signal?.throwIfAborted();
    const granted = await permissions?.contains?.({ origins: [`${XHS_ORIGIN}/*`] });
    if (!granted) {
      throw remoteTaskError("请先在 Chrome 中允许跨境助手访问 www.xiaohongshu.com。", "missing_permission");
    }
    const plan = await resolveXhsBotJob(params, opts);
    const source = { ...(params.criteria && typeof params.criteria === "object" ? params.criteria : {}), ...params };
    const rawMaxNotes = optionalFiniteNumber(pickParam(source, ["maxNotes", "max_notes"]));
    const { config } = applyXhsRemotePayload(
      rawMaxNotes !== undefined ? { ...source, maxNotes: rawMaxNotes } : source,
      remotePayload,
      paramsCap,
    );
    const effectiveMaxNotes = rawMaxNotes === 0 ? 0 : Math.min(config.maxNotes, REMOTE_MAX_NOTES_CAP);
    const rawIntent = pickParam(source, ["intentKeywords", "intent_keywords"]);
    const requestedIntent = rawIntent === undefined
      ? undefined
      : Array.isArray(rawIntent)
        ? parseKeywordList(rawIntent.filter(item => typeof item === "string"))
        : (typeof rawIntent === "string" ? parseKeywordList(rawIntent) : undefined);
    const intentKeywords = requestedIntent ?? plan.filters.savedIntentKeywords;
    const { timeRange, maxLeadAgeDays, excludeKeywords } = plan.filters;
    const rawCategoryTags = pickParam(params, ["categoryTags", "category_tags", "tags"]);
    const categoryTags = rawCategoryTags === undefined ? [] : parseCategoryTags(rawCategoryTags);
    const autoTagKeywords = optionalBool(pickParam(params, ["autoTagKeywords", "auto_tag_keywords"])) ?? true;
    const dedup = optionalBool(pickParam(params, ["dedup", "skipCollected", "skip_collected"])) ?? true;
    const excludeNoteIds = normalizeExcludeNoteIds(pickParam(params, ["excludeNoteIds", "exclude_note_ids"]));
    const minLikes = optionalNonNegativeInt(pickParam(source, MIN_LIKES_KEYS));
    const minComments = optionalNonNegativeInt(pickParam(source, MIN_COMMENTS_KEYS));
    const maxComments = optionalFiniteNumber(pickParam(source, ["maxComments", "max_comments"]));
    const maxScrollRounds = optionalFiniteNumber(pickParam(source, ["maxScrollRounds", "max_scroll_rounds"]));
    const includeAuthors = optionalBool(pickParam(source, ["includeAuthors", "include_authors"]));
    const job = {
      keywords: plan.keywords,
      sort: normalizeXhsSort(params.sort, "auto"),
      timeRange,
      dedup,
      excludeNoteIds,
      closeCreatedTab: closeTab,
      criteria: {
        ...(minLikes !== undefined ? { minLikes } : {}),
        ...(minComments !== undefined ? { minComments } : {}),
        maxNotes: effectiveMaxNotes,
        ...(maxComments !== undefined ? { maxComments } : {}),
        ...(maxScrollRounds !== undefined ? { maxScrollRounds } : {}),
        ...(includeAuthors !== undefined ? { includeAuthors } : {}),
        ...(intentKeywords !== undefined ? { intentKeywords } : {}),
        maxLeadAgeDays,
        excludeKeywords,
      },
      marketingGoal: plan.marketingGoal,
      categoryTags,
      autoTagKeywords,
      useModel: plan.useModel,
      autoUploadCrm: plan.autoUploadCrm,
      pacing: typeof params.pacing === "string" && Object.hasOwn(XHS_PACING_PROFILES, params.pacing)
        ? params.pacing
        : "fast",
    };
    const discover = typeof opts.discoverLeads === "function" ? opts.discoverLeads : runXhsLeadDiscovery;
    const readOnlyRelay = opts.dedupScopeStatus?.readOnlyRelay === true && !opts.flowReleaseStatus;
    const allowBackendDedupWrite = readOnlyRelay
      ? false
      : plan.autoUploadCrm === true && typeof opts.confirmCrmWrite === "function";
    const confirmBackendDedupWrite = allowBackendDedupWrite
      ? async () => {
          if (plan.autoUploadCrm !== true || typeof opts.confirmCrmWrite !== "function") return false;
          if (!await opts.confirmCrmWrite()) return false;
          const current = await loadXhsBotSettings(opts.flowReleaseStatus, opts.storage);
          return !botSettingsChanged(current, plan);
        }
      : null;
    const result = await runXhsCollectAutomation(job, {
      signal,
      settings: {},
      storage: opts.storage,
      fetchImpl: opts.fetchImpl,
      flowReleaseStatus: opts.flowReleaseStatus,
      dedupScopeStatus: opts.dedupScopeStatus ?? null,
      syncBackendDedup: readOnlyRelay ? false : undefined,
      allowBackendDedupWrite,
      confirmBackendDedupWrite,
      requestCrmPermission: async pattern => (await permissions?.contains?.({ origins: [pattern] })) === true,
      uploadToCrm: input => uploadXhsBotLeads(input, plan, opts),
      getTab: async () => undefined,
      tabs: {
        async create(options) {
          const tab = await tabs.create(options);
          if (Number.isInteger(tab?.id)) createdIds.add(tab.id);
          return tab;
        },
        get: id => tabs.get(id),
        async update(id, options) {
          await assertTaskTab(id, { allowTransitionalBlank: true });
          return tabs.update(id, options);
        },
        async remove(id) {
          createdIds.delete(id);
          if (typeof tabs?.remove === "function") return tabs.remove(id);
        },
      },
      scripting: {
        async executeScript(options) {
          await assertTaskTab(options.target.tabId);
          return (opts.scripting ?? globalThis.chrome.scripting).executeScript(options);
        },
      },
      discoverLeads: request => discover({ ...request, complete: plan.complete, background: true }),
    });
    const { detail } = buildXhsRunReportEvent({ result, durationMs: result.durationMs, useModel: plan.useModel, autoUploadCrm: plan.autoUploadCrm });
    if (!result.ok || detail.riskSignal) {
      throw collectionFailureFromResult(detail);
    }
    const aiErrorCode = closedAiErrorCode(detail.aiStatus, result.aiErrorCode);
    const crmUpload = detail.crmUpload || (plan.crmBlocked ? { ok: false, code: "local_approval_required" } : null);
    // A later CRM batch can fail after earlier batches already synced AI-qualified leads.
    const crmSynced = crmUpload?.ok === true
      || (crmUpload?.syncedCount ?? 0) > 0
      || (crmUpload?.created ?? 0) > 0
      || (crmUpload?.updated ?? 0) > 0;
    // The complete report stays in the extension for review/export.
    return {
      platform: result.platform,
      collectedAt: result.collectedAt,
      scannedNotes: detail.scannedNotes,
      qualifiedNotes: detail.qualifiedNotes,
      detailedNotes: result.summary.detailedNotes ?? 0,
      leadsCount: detail.leadsCount,
      highIntent: result.summary.highIntent ?? 0,
      mediumIntent: result.summary.mediumIntent ?? 0,
      warningCount: detail.warningCount,
      durationMs: detail.durationMs,
      hasMarketingGoal: Boolean(plan.marketingGoal),
      keywordCount: plan.keywords.length,
      keywordSource: plan.keywordSource,
      aiStatus: detail.aiStatus,
      aiAnalyzedLeads: boundedCount(result.summary?.aiAnalyzedLeads),
      aiErrorCode,
      aiWarning: aiWarningFor(aiErrorCode, { crmUploaded: crmSynced }),
      autoUploadCrm: plan.autoUploadCrm,
      crmUpload,
      skippedPreviouslyCollected: boundedCount(result.summary?.skippedPreviouslyCollected),
      excludedByKeywords: boundedCount(result.summary?.excludedByKeywords),
      excludedExpired: boundedCount(result.summary?.excludedExpired),
      backendDedupSynced: result.summary?.backendDedupSynced === true,
      sortsTriedCount: boundedCount(Array.isArray(result.summary?.sortsTried) ? result.summary.sortsTried.length : 0),
      appliedParams: {
        sort: job.sort,
        pacing: job.pacing,
        dedup: job.dedup,
        maxNotes: job.criteria.maxNotes,
        minLikes: minLikes !== undefined ? minLikes : DEFAULT_COLLECTION_CRITERIA.minLikes,
        minComments: minComments !== undefined ? minComments : DEFAULT_COLLECTION_CRITERIA.minComments,
        maxComments: maxComments !== undefined && maxComments >= 1 ? Math.min(200, Math.floor(maxComments)) : DEFAULT_MAX_COMMENTS,
        maxScrollRounds: maxScrollRounds !== undefined && maxScrollRounds >= 0
          ? Math.min(16, Math.floor(maxScrollRounds))
          : DEFAULT_COLLECTION_CRITERIA.maxScrollRounds,
        includeAuthors: includeAuthors ?? DEFAULT_COLLECTION_CRITERIA.includeAuthors,
        useModel: plan.useModel,
        autoUploadTier: plan.autoUploadTier,
        categoryTagsCount: job.categoryTags.length,
        autoTagKeywords: job.autoTagKeywords,
        closeTab,
        timeRange: job.timeRange,
        maxLeadAgeDays: job.criteria.maxLeadAgeDays,
        excludeKeywordsCount: job.criteria.excludeKeywords.length,
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.[REMOTE_TASK_ERROR] === true) throw error;
    throw sanitizeForeignRemoteError(error);
  } finally {
    if (closeTab && createdIds.size > 0 && typeof tabs?.remove === "function") {
      for (const id of [...createdIds]) {
        try {
          if (typeof tabs?.get === "function") {
            let tab = null;
            try {
              tab = await tabs.get(id);
            } catch {
              tab = null;
            }
            if (!tab) {
              createdIds.delete(id);
              continue;
            }
            const onXhs = isXiaohongshuUrl(tab.url)
              || ((tab.url === "" || tab.url === "about:blank") && isXiaohongshuUrl(tab.pendingUrl));
            const pendingOk = !tab.pendingUrl || isXiaohongshuUrl(tab.pendingUrl);
            if (!onXhs || !pendingOk) continue;
          }
          await tabs.remove(id);
          createdIds.delete(id);
        } catch { /* The user may already have closed the task tab. */ }
      }
    }
  }
}
