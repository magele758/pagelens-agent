import { prepareHostedTemuSiteProductBatches } from "./excel-site-product-batches.js";
import { prepareHostedTemuExcel } from "./excel-template-runtime.js";
import { isTemuCampaignGroup, temuCampaignMarket } from "./markets.js";

const maxConcurrentSites = 5;
const nativeUrl = "https://agentseller.temu.com/activity/marketing-activity";
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const completePreview = result => result.status === "staged" && result.submitted === false &&
  result.importStatus === "validated" && count(result.importItemCount) > 0 &&
  result.importAccepted === result.importItemCount && result.importRejected === 0 &&
  count(result.filledCount) === count(result.qualifyingSkuCount) && result.filledCount >= result.importItemCount;

function scopedSites(available, requested) {
  const labels = new Map();
  for (const label of available) {
    if (typeof label !== "string" || !label.trim() || isTemuCampaignGroup(label)) continue;
    labels.set(temuCampaignMarket(label), label);
  }
  if (!requested) return [...labels.values()];
  if (!Array.isArray(requested) || !requested.length) return [];
  const markets = requested.map(value => typeof value === "string" && temuCampaignMarket(value));
  if (new Set(markets).size !== requested.length || markets.some(market => !labels.has(market))) return [];
  return markets.map(market => labels.get(market));
}

// Give each country one export, one priced workbook and its own native validation tab.
// A completed tab remains available even while another country begins on a fresh tab.
export async function prepareHostedTemuExcelBySite({ tabId, shopName, site, inventory, policy, campaigns, signal,
  requestedSites, reportProgress, allowProductBatchFallback = true }, { api = globalThis.chrome, createTab,
  freshCountryTabs = false, prepare = scope => prepareHostedTemuExcel(scope, { api }),
  discover = scope => prepare({ ...scope, discoverOnly: true }) } = {}) {
  if (!Number.isSafeInteger(tabId) || !shopName || !site)
    throw new TypeError("单站活动导入缺少店铺或标签页。");
  const scope = { tabId, shopName, site, inventory, policy, campaigns, signal, reportProgress };
  const native = await discover({ ...scope, requestedSites });
  if (native?.status !== "discovered") return native || { status: "unavailable", issue: "无法读取可用活动站点。" };
  const sites = scopedSites(native.sites, requestedSites);
  if (!sites.length) return { status: "unavailable", issue: "当前店铺没有可核实的目标活动站点。", site };
  const activeTabs = new Set([tabId]);
  const preservedTabIds = new Set(freshCountryTabs ? [tabId] : []);
  const products = new Set(), themes = new Map();
  const receipts = new Array(sites.length);
  const sizeFailures = new Map();
  async function openTab() {
    const tab = await createTab?.(nativeUrl);
    if (!Number.isSafeInteger(tab?.id) || activeTabs.has(tab.id)) throw Error("未取得独立的报名标签页。");
    activeTabs.add(tab.id);
    return tab;
  }
  let nextIndex = 0;
  async function runSites() {
    while (nextIndex < sites.length && !signal?.aborted) {
      const index = nextIndex++;
      const label = sites[index];
      let id;
      try {
        const reuseDiscovery = index === 0 && !freshCountryTabs;
        id = reuseDiscovery ? tabId : (await openTab()).id;
        const progress = value => reportProgress?.({ ...value, detail: [label, value.detail].filter(Boolean).join(" · "),
          current: index + 1, total: sites.length, tabId: id });
        const prepareCountry = freshSiteTab => prepare({ ...scope, tabId: id, requestedSites: [label], independentSite: true,
          freshSiteTab, workbookActivities: native.workbookActivities, reportProgress: progress });
        let result = await prepareCountry(!reuseDiscovery);
        if (result?.failureCode === "site-tab-initialization" && result.exportRequested === false &&
            result.submitted === false && !result.importStatus && !result.filledCount && !signal?.aborted) {
          // This typed result can only originate before the first export request.
          // Leave the old tab alone and retry exactly this site, once, on a new tab.
          await progress({ step: "重新打开此站点的活动页", detail: "尚未生成模板" });
          preservedTabIds.add(id);
          id = (await openTab()).id;
          result = await prepareCountry(true);
        }
        if (!result) throw Error("未收到站点导入结果。");
        for (const product of result.templateProductIds || []) products.add(product);
        for (const theme of result.themes || []) themes.set(theme.activityTheme, theme);
        const validated = completePreview(result);
        const empty = ["no-match", "no-candidates"].includes(result.status);
        const complete = (validated || empty) && !result.issue && !result.unverifiedProductCount && !result.skippedTopicCount;
        const receipt = { site: label, tabId: id, status: result.status, complete, validated,
          templateProductCount: count(result.templateProductCount), productCount: count(result.productCount),
          qualifyingSkuCount: count(result.qualifyingSkuCount), filledCount: count(result.filledCount),
          sessionCount: count(result.sessionCount), importItemCount: count(result.importItemCount),
          ...(Number.isSafeInteger(result.importAccepted) && { importAccepted: result.importAccepted }),
          ...(Number.isSafeInteger(result.importRejected) && { importRejected: result.importRejected }),
          ...(result.importStatus && { importStatus: result.importStatus }),
          ...(result.failureCode === "template-export-rejected" && result.exportFailure?.stage === "template-export" &&
            { failureCode: result.failureCode, exportFailure: result.exportFailure }),
          ...(Number.isFinite(result.minimumPriceCny) && { minimumPriceCny: result.minimumPriceCny }),
          ...(result.submitted === false && { submitted: false }),
          ...(result.url?.split("?")[0] === nativeUrl && { url: result.url }),
          ...(!complete && { issue: result.issue || "站点范围或导入校验尚未完整核实。" }) };
        receipts[index] = receipt;
        if (allowProductBatchFallback && result.submitted === false && !result.importStatus && !result.filledCount &&
            (["TEMU_WORKBOOK_SOURCE_LIMIT", "TEMU_WORKBOOK_UPLOAD_LIMIT"].includes(result.batchFallbackReason) ||
              result.batchFallbackReason === "TEMU_NATIVE_FILE_SIZE" && result.fileDeclined === true) &&
            result.templateProductCount > 500 && result.templateProductIds?.length === result.templateProductCount)
          sizeFailures.set(index, result.templateProductIds);
      } catch (error) {
        receipts[index] = { site: label, ...(Number.isSafeInteger(id) && activeTabs.has(id) && { tabId: id }),
          status: "unavailable", complete: false, validated: false, issue: error.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(maxConcurrentSites, sites.length) }, runSites));
  // Finish whole-country attempts first. Recovery never exceeds five simultaneous exports
  // across countries, and it never reimports a file with a pending or partial receipt.
  for (const [index, ids] of sizeFailures) {
    if (signal?.aborted) break;
    const row = receipts[index];
    try {
      const batchTab = await openTab();
      const result = await prepareHostedTemuSiteProductBatches({ ...scope, tabId:batchTab.id, freshSiteTab:true, requestedSites:[row.site] },
        { createTab:openTab, prepare, discovery:native, nativeProductIds:ids });
      const batches = result.batches;
      for (const batch of batches) for (const theme of batch.themes || []) themes.set(theme.activityTheme, theme);
      const sum = key => batches.reduce((n, batch) => n + count(batch[key]), 0);
      const complete = batches.length === result.totalBatches && batches.every(batch => batch.complete);
      const prices = batches.map(batch => batch.minimumPriceCny).filter(Number.isFinite);
      receipts[index] = { site:row.site, tabId:row.tabId, submitted:false, fullAttemptIssue:row.issue, batches,
        templateProductCount:ids.length, complete, validated:complete && result.validatedBatches > 0,
        status:complete ? result.validatedBatches ? "staged" : "no-match" : "partial",
        importStatus:complete && result.validatedBatches ? "validated" : "partial", filledCount:sum("filledCount"),
        qualifyingSkuCount:sum("qualifyingSkuCount"), importItemCount:sum("importItemCount"),
        ...(batches.some(b => Number.isSafeInteger(b.importAccepted)) && {importAccepted:sum("importAccepted"),importRejected:sum("importRejected")}),
        ...(prices.length && { minimumPriceCny:Math.min(...prices) }), ...(!complete && {issue:"部分商品批次尚未完成原生校验。"}) };
    } catch (error) { row.issue += " 分批校验：" + error.message; }
  }
  // Retain completed previews if the task deadline expires while later sites are waiting.
  for (let index = 0; index < sites.length; index++) {
    if (!receipts[index]) receipts[index] = { site: sites[index], status: "unavailable", complete: false,
      validated: false, issue: "本轮已停止，此站尚未开始导入。" };
  }
  const sum = key => receipts.reduce((total, row) => total + count(row[key]), 0);
  const previews = receipts.flatMap(row => row.batches || [row]).filter(row => row.url && row.filledCount);
  const validatedCount = receipts.filter(row => row.validated).length;
  const unfinished = receipts.filter(row => !row.complete);
  const first = previews.find(row => row.validated) || previews[0];
  const prices = receipts.map(row => row.minimumPriceCny).filter(Number.isFinite);
  const complete = !unfinished.length && !native.missingTopicCount;
  const plannedActivityCount = new Set(native.workbookActivities.activityTypes.filter(type => type !== "专题活动")).size +
    native.workbookActivities.topics.length;
  const issues = [native.topicIssue, native.missingTopicCount && `${native.missingTopicCount} 个专题尚未核实。`,
    ...unfinished.map(row => row.site + "：" + row.issue)].filter(Boolean);
  return { importMode: "independent-sites", site, sites, siteResults: receipts, previewTabs: previews,
    ...(preservedTabIds.size && { preservedTabIds: [...preservedTabIds] }),
    status: complete ? validatedCount ? "staged" : "no-match" : "partial",
    importStatus: complete && validatedCount ? "validated" : validatedCount || unfinished.length ? "partial" : "empty",
    submitted: false, plannedActivityCount, templateProductCount: products.size,
    ...(native.topicCoverage && { topicCoverage: native.topicCoverage, unavailableTopicCount: native.unavailableTopicCount,
      missingTopicCount: native.missingTopicCount }),
    exportBatchCount: receipts.flatMap(row => row.batches || [row]).filter(row => row.templateProductCount).length,
    fileCount: previews.length, importBatchCount: previews.filter(row => row.validated).length, validatedSiteCount: validatedCount, pendingBatchCount: unfinished.length,
    qualifyingSkuCount: sum("qualifyingSkuCount"), filledCount: sum("filledCount"), importItemCount: sum("importItemCount"),
    ...(receipts.some(row => Number.isSafeInteger(row.importAccepted)) && { importAccepted: sum("importAccepted"),
      importRejected: sum("importRejected") }), themes: [...themes.values()], ...(prices.length && { minimumPriceCny: Math.min(...prices) }),
    ...(first && { tabId: first.tabId, url: first.url }), ...(issues.length && { issue: issues.join(" ") }) };
}
