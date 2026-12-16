import { runXhsCollectAutomation } from "./automation.js";
import { applyXhsRemotePayload } from "./remote-config.js";
import { isXiaohongshuUrl, XHS_ORIGIN } from "./routes.js";
import { runXhsLeadDiscovery, suggestXhsKeywords } from "./runtime.js";
import { cleanBotKeywords, loadXhsBotSettings } from "./bot-settings.js";
import { createXhsBotCompletion } from "./bot-model.js";
import { uploadXhsLeadsToCrm } from "./crm-upload.js";
import { DEFAULT_COLLECTION_CRITERIA } from "./scoring.js";
import { buildXhsRunReportEvent } from "./telemetry.js";

function field(value) {
  return typeof value === "string" ? value.trim().slice(0, 2400) : "";
}

function requireInput(message) {
  throw Object.assign(new Error(message), { code: "xhs_target_required" });
}

// Use only scoped browser preferences. Requests can narrow the work or opt out,
// but can't enable CRM, supply account credentials or choose any endpoints.
export async function resolveXhsBotJob(params, opts) {
  const { flowReleaseStatus: status, storage, signal } = opts;
  const prefs = await loadXhsBotSettings(status, storage);
  const goalText = field(params.marketingGoal);
  const portrait = field(params.targetCustomerProfile ?? params.customerProfile);
  const explicitGoal = [goalText, portrait && "目标客户画像：" + portrait].filter(Boolean).join("\n").slice(0, 2400);
  const marketingGoal = explicitGoal || prefs.marketingGoal;
  const differentGoal = Boolean(explicitGoal && explicitGoal !== prefs.marketingGoal);
  const explicitKeywords = cleanBotKeywords(params.keywords ?? params.keyword ?? params.topics);
  let keywords = explicitKeywords.length ? explicitKeywords : differentGoal ? [] : prefs.keywords;
  let keywordSource = explicitKeywords.length ? "request" : "saved";
  const useModel = Boolean(status?.identity && prefs.useModel && params.useModel !== false && marketingGoal);
  const complete = useModel ? createXhsBotCompletion(status, { fetchImpl: opts.fetchImpl }) : undefined;
  if (!keywords.length) {
    if (!marketingGoal) requireInput("请提供获客目标、客户画像和搜索关键词，或先在插件保存 Bot 采集配置。");
    if (!complete) requireInput("没有可用的搜索词，请提供关键词或启用模型建议。");
    const suggestion = await suggestXhsKeywords({ marketingGoal, complete, signal, maxKeywords: 3 });
    keywords = cleanBotKeywords(suggestion.keywords?.map(item => item.keyword));
    if (!keywords.length) requireInput("未能按获客目标生成搜索词，请补充关键词并检查工作台模型权限。");
    keywordSource = "suggested";
  }
  const crmRequested = params.autoUploadCrm !== false && (prefs.autoUploadCrm || params.autoUploadCrm === true);
  const autoUploadCrm = Boolean(crmRequested && prefs.autoUploadCrm && !differentGoal && useModel && opts.confirmCrmWrite);
  return { marketingGoal, keywords, keywordSource, useModel, complete, autoUploadCrm,
    autoUploadTier: prefs.autoUploadTier, crmBlocked: crmRequested && !autoUploadCrm };
}

async function uploadXhsBotLeads(input, plan, opts) {
  const { flowReleaseStatus: status, storage, confirmCrmWrite } = opts;
  if (!plan.autoUploadCrm || !await confirmCrmWrite()) {
    return { ok: false, code: "identity_mismatch", message: "原工作流授权已变化，已停止 CRM 上传。" };
  }
  // The local user can revoke consent or change the target while a task runs.
  const current = await loadXhsBotSettings(status, storage);
  if (!current.autoUploadCrm || current.marketingGoal !== plan.marketingGoal ||
      current.autoUploadTier !== plan.autoUploadTier) {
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
  signal?.throwIfAborted();
  const granted = await permissions?.contains?.({ origins: [`${XHS_ORIGIN}/*`] });
  if (!granted) {
    throw Object.assign(new Error("请先在 Chrome 中允许 PageLens 访问 www.xiaohongshu.com。"), { code: "missing_permission" });
  }
  const plan = await resolveXhsBotJob(params, opts);
  const source = { ...params.criteria, ...params };
  const { config } = applyXhsRemotePayload(source, remotePayload, paramsCap);
  const job = {
    keywords: plan.keywords,
    sort: params.sort,
    criteria: {
      minLikes: source.minLikes,
      minComments: source.minComments,
      maxNotes: Math.min(config.maxNotes, DEFAULT_COLLECTION_CRITERIA.maxNotes),
      maxComments: source.maxComments,
      maxScrollRounds: source.maxScrollRounds,
      includeAuthors: source.includeAuthors,
    },
    marketingGoal: plan.marketingGoal,
    categoryTags: [],
    autoTagKeywords: true,
    useModel: plan.useModel,
    autoUploadCrm: plan.autoUploadCrm,
  };
  let createdId;
  async function assertTaskTab(id) {
    const tab = await tabs.get(id);
    signal?.throwIfAborted();
    if (id !== createdId || !isXiaohongshuUrl(tab?.url) || (tab.pendingUrl && !isXiaohongshuUrl(tab.pendingUrl))) {
      throw Object.assign(new Error("小红书任务标签页已跳转，已停止采集。"), { code: "xhs_tab_changed" });
    }
  }

  try {
    const result = await runXhsCollectAutomation(job, {
      signal,
      settings: {},
      storage: opts.storage,
      fetchImpl: opts.fetchImpl,
      uploadToCrm: input => uploadXhsBotLeads(input, plan, opts),
      getTab: async () => undefined,
      tabs: {
        async create(options) {
          const tab = await tabs.create(options);
          createdId = tab.id;
          return tab;
        },
        get: id => tabs.get(id),
        async update(id, options) {
          await assertTaskTab(id);
          return tabs.update(id, options);
        },
      },
      scripting: {
        async executeScript(options) {
          await assertTaskTab(options.target.tabId);
          return (opts.scripting ?? globalThis.chrome.scripting).executeScript(options);
        },
      },
      discoverLeads: request => runXhsLeadDiscovery({ ...request, complete: plan.complete, background: true }),
    });
    const { detail } = buildXhsRunReportEvent({ result, durationMs: result.durationMs, useModel: plan.useModel, autoUploadCrm: plan.autoUploadCrm });
    if (!result.ok || detail.riskSignal) {
      throw Object.assign(new Error(detail.error || "小红书采集已中止。"), { code: detail.errorCode || "xhs_collection_failed" });
    }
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
      autoUploadCrm: plan.autoUploadCrm,
      crmUpload: detail.crmUpload || (plan.crmBlocked ? { ok: false, code: "local_approval_required" } : null),
    };
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
    const { detail } = buildXhsRunReportEvent({ error });
    throw Object.assign(new Error(detail.error || "小红书采集失败。"), { code: detail.errorCode || "xhs_collection_failed" });
  } finally {
    if (createdId != null) {
      try {
        const tab = await tabs.get(createdId);
        if (!tab.active && isXiaohongshuUrl(tab.url) && !tab.pendingUrl) await tabs.remove(createdId);
      } catch { /* The user may already have closed the task tab. */ }
    }
  }
}
