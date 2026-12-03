import { buildTemuExcelBatchPlan, splitTemuExcelBatch } from "./excel-batch-plan.js";
import { prepareHostedTemuExcel, previewConsolidatedTemuWorkbook } from "./excel-template-runtime.js";
import { withTemuEnrollmentWorkbookCollection } from "./enrollment-workbook-offscreen.js";

const topicKey = topic => JSON.stringify([topic.topicName, topic.dates]);
const activityKeys = batch => [...batch.activityTypes.filter(type => type !== "专题活动").map(type => JSON.stringify([type])),
  ...batch.topics.map(topicKey)];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const nativeComplete = outcome => ["collected", "no-match", "no-candidates"].includes(outcome?.status) &&
  !outcome.skippedTopicCount && !outcome.unverifiedProductCount;

export async function prepareHostedTemuExcelAll({ tabId, shopName, site, inventory, policy, campaigns, signal,
  reportProgress, productIds, requestedSites, workbookActivities, maxBatchProducts, deadlineMs = 55 * 60_000 }, {
  api = globalThis.chrome,
  prepare = scope => prepareHostedTemuExcel(scope, { api }),
  discover = scope => prepare({ ...scope, discoverOnly: true }),
  withCollection = (scope, run) => withTemuEnrollmentWorkbookCollection(scope, run, api),
  preview = scope => previewConsolidatedTemuWorkbook(scope, { api }),
  createTab,
} = {}) {
  if (!Number.isSafeInteger(tabId) || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1)
    throw new TypeError("Temu whole-shop enrollment needs an allocated tab and deadline.");
  const deadline = AbortSignal.timeout(deadlineMs);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const sourceScope = { tabId, shopName, site, inventory, policy, campaigns, signal: bounded, requestedSites, reportProgress };
  const nativeScope = await discover(sourceScope);
  if (nativeScope?.status !== "discovered") return nativeScope || { status: "unavailable", site, issue: "未核实整店活动的原生范围。" };
  const approvedIds = new Set(nativeScope.productIds);
  const approvedTypes = new Set(nativeScope.workbookActivities.activityTypes);
  const restrictedTopics = workbookActivities && new Set(workbookActivities.topics.map(topicKey));
  const requestedProducts = productIds === undefined ? approvedIds : new Set(productIds);
  const eligibleProducts = [...requestedProducts].filter(id => approvedIds.has(id));
  const plan = buildTemuExcelBatchPlan({ productIds: eligibleProducts, sites: nativeScope.sites,
    activityTypes: workbookActivities ? workbookActivities.activityTypes.filter(type => approvedTypes.has(type)) : [...approvedTypes],
    topics: nativeScope.workbookActivities.topics.filter(topic => !restrictedTopics || restrictedTopics.has(topicKey(topic))),
    wholeSite: productIds === undefined, maxBatchProducts });
  const queue = [...plan.batches];
  const coverage = new Map();
  const picked = new Set();
  const candidates = new Set();
  const issues = new Set();
  const missingTopics = new Set();
  let exportBatchCount = 0;
  let completedSources = 0;

  const baseReceipt = () => {
    const coveredProductCount = [...coverage.values()].filter(activities => activities.size === plan.activityCount).length;
    return { importMode: "consolidated-workbook", activityType: "多活动报名", site: nativeScope.site, sites: nativeScope.sites,
      plannedProductCount: plan.productCount, plannedActivityCount: plan.activityCount, coveredProductCount,
      uninspectedProductCount: plan.productCount - coveredProductCount, templateProductCount: picked.size,
      unverifiedProductCount: requestedProducts.size - eligibleProducts.length,
      missingTopicCount: count(nativeScope.missingTopicCount) + plan.unverifiedTopicCount + missingTopics.size,
      candidateCount: candidates.size, exportBatchCount, pendingBatchCount: queue.length - completedSources, submitted: false };
  };
  const needReview = receipt => Boolean(receipt.uninspectedProductCount || receipt.unverifiedProductCount ||
    receipt.missingTopicCount || receipt.pendingBatchCount);
  if (!queue.length) return { ...baseReceipt(), fileCount: 0, importBatchCount: 0, status: "no-match" };

  try {
    return await withCollection({ site: nativeScope.site, shopName, minimumCny: Math.max(28, policy?.minimumSuggestedCny || 0), signal: bounded },
      async collection => {
        for (let index = 0; index < queue.length; index++) {
          bounded.throwIfAborted();
          const batch = queue[index];
          const progress = value => reportProgress?.({ ...value, current: index + 1, total: queue.length });
          let outcome;
          try {
            outcome = await prepare({ ...sourceScope, collectionId: collection.collectionId,
              requestedSites: batch.sites, productIds: batch.productIds, wholeSite: batch.wholeSite,
              workbookActivities: { activityTypes: batch.activityTypes, topics: batch.topics }, reportProgress: progress });
          } catch (error) {
            bounded.throwIfAborted();
            outcome = { status: "unavailable", issue: error.message };
          }
          if (outcome?.status === "unavailable" && ["template-export", "upload-size"].includes(outcome.failureCode)) {
            const retries = splitTemuExcelBatch(batch, { preferActivities: outcome.failureCode === "upload-size" });
            if (retries.length) { queue.splice(index, 1, ...retries); index--; continue; }
          }
          if (outcome?.templateProductCount > 0) exportBatchCount++;
          for (const id of outcome?.candidateProductIds || []) candidates.add(id);
          for (const id of outcome?.templateProductIds || []) picked.add(id);
          if (outcome?.skippedTopicCount) {
            const processed = new Set((outcome.processedTopics || []).map(topicKey));
            for (const topic of batch.topics) if (!processed.has(topicKey(topic))) missingTopics.add(topicKey(topic));
          }
          if (!nativeComplete(outcome)) {
            if (outcome?.issue) issues.add(outcome.issue);
            continue;
          }
          completedSources++;
          const activities = activityKeys(batch);
          for (const id of batch.productIds) {
            const done = coverage.get(id) || new Set();
            for (const activity of activities) done.add(activity);
            coverage.set(id, done);
          }
        }
        await reportProgress?.({ step: "合并报名 Excel", detail: `已读取 ${exportBatchCount} 份官方报价`, tabId });
        const combined = await collection.finish();
        const { files } = combined;
        const receipt = { ...baseReceipt(), fileCount: files.length, importBatchCount: 0, filledCount: 0,
          qualifiedProductCount: combined.productCount, productCount: combined.productCount,
          qualifyingSkuCount: combined.priceRowCount, importItemCount: combined.stockRowCount,
          minimumPriceCny: combined.minimumPriceCny, themes: combined.themes || [] };
        if (needReview(receipt)) issues.add("还有商品或活动未完成核算。");
        if (combined.conflictingGroupCount > 0) issues.add(`${combined.conflictingGroupCount} 个活动商品的报价或库存存在冲突。`);
        if (!files.length) return { ...receipt, status: issues.size ? "partial" : "no-match",
          ...(issues.size > 0 && { issue: [...issues].join(" ") }) };

        const previews = [];
        let importAccepted = 0, importRejected = 0, hasCounts = false;
        for (const [index, file] of files.entries()) {
          if (bounded.aborted) {
            if (signal?.aborted && signal.reason?.name !== "TimeoutError") signal.throwIfAborted();
            issues.add("已达到本轮校验时限，已返回的回执仍可查看。");
            break;
          }
          let formTab;
          let outcome;
          try {
            formTab = index === 0 ? tabId : (await createTab?.())?.id;
            if (!Number.isSafeInteger(formTab)) { issues.add("其余报名文件尚未打开导入页。"); break; }
            const encoded = await collection.file(index);
            outcome = await preview({ tabId: formTab, shopName, site: nativeScope.site, sites: nativeScope.sites,
              file: { ...file, encoded }, signal: bounded,
              reportProgress: progress => reportProgress?.({ ...progress, current: index + 1, total: files.length }) });
          } catch (error) {
            if (signal?.aborted && signal.reason?.name !== "TimeoutError") signal.throwIfAborted();
            outcome = { status: "qualified", issue: error.message };
          }
          receipt.filledCount += count(outcome?.filledCount);
          if (outcome?.url && count(outcome?.filledCount)) previews.push({ ...outcome, tabId: formTab });
          if (Number.isSafeInteger(outcome?.importAccepted) && Number.isSafeInteger(outcome?.importRejected)) {
            hasCounts = true;
            importAccepted += outcome.importAccepted;
            importRejected += outcome.importRejected;
          }
          if (outcome?.submitted === false && outcome.importStatus === "validated" &&
              outcome.importAccepted === file.stockRowCount && outcome.importRejected === 0) receipt.importBatchCount++;
          else issues.add(outcome?.issue || "Temu 未完整校验汇总报名文件。");
        }
        const first = previews.find(item => item.importStatus === "validated") || previews[0];
        const complete = !issues.size && receipt.importBatchCount === files.length;
        return { ...receipt, ...(hasCounts && { importAccepted, importRejected }),
          status: complete ? "staged" : "partial", importStatus: complete ? "validated" : "partial",
          ...(first && { url: first.url, tabId: first.tabId, sessionCount: first.sessionCount, previewTabs: previews }),
          ...(issues.size > 0 && { issue: [...issues].join(" ") }) };
      });
  } catch (error) {
    if (signal?.aborted && signal.reason?.name !== "TimeoutError") throw error;
    return { ...baseReceipt(), status: "partial", fileCount: 0, importBatchCount: 0,
      issue: bounded.aborted ? "已达到本轮处理时限。" : error.message };
  }
}
