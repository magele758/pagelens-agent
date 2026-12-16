import { runXhsCollectAutomation } from "./automation.js";
import { applyXhsRemotePayload } from "./remote-config.js";
import { isXiaohongshuUrl, XHS_ORIGIN } from "./routes.js";
import { runXhsLeadDiscovery } from "./runtime.js";
import { DEFAULT_COLLECTION_CRITERIA, parseKeywordList } from "./scoring.js";
import { buildXhsRunReportEvent } from "./telemetry.js";

// Only called after the poller has verified the release. Neither dispatch params nor
// saved inbox/CRM settings may select a tab, a URL, a model or a write operation.
export async function runXhsRemoteTask(params = {}, opts = {}) {
  const { signal, remotePayload, paramsCap } = opts;
  const tabs = opts.tabs ?? globalThis.chrome?.tabs;
  const permissions = opts.permissions ?? globalThis.chrome?.permissions;
  signal?.throwIfAborted();
  const granted = await permissions?.contains?.({ origins: [`${XHS_ORIGIN}/*`] });
  if (!granted) {
    throw Object.assign(new Error("请先在 Chrome 中允许 PageLens 访问 www.xiaohongshu.com。"), { code: "missing_permission" });
  }
  const source = { ...params.criteria, ...params };
  const { config } = applyXhsRemotePayload(source, remotePayload, paramsCap);
  const job = {
    keywords: parseKeywordList(params.keywords ?? params.keyword).slice(0, 5).map(word => word.slice(0, 100)),
    sort: params.sort,
    criteria: {
      minLikes: source.minLikes,
      minComments: source.minComments,
      maxNotes: Math.min(config.maxNotes, DEFAULT_COLLECTION_CRITERIA.maxNotes),
      maxComments: source.maxComments,
      maxScrollRounds: source.maxScrollRounds,
      includeAuthors: source.includeAuthors,
    },
    marketingGoal: "",
    categoryTags: [],
    autoTagKeywords: true,
    useModel: false,
    autoUploadCrm: false,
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
      discoverLeads: request => runXhsLeadDiscovery({ ...request, background: true }),
    });
    const { detail } = buildXhsRunReportEvent({ result, durationMs: result.durationMs, useModel: false });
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
      autoUploadCrm: false,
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
