import { prepareHostedTemuExcel } from './excel-template-runtime.js';
import { isTemuCampaignGroup, temuCampaignMarket } from './markets.js';

const batchSize = 500;
const idPattern = /^[1-9]\d{0,23}$/u;

export function splitNativeSiteProducts(ids) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !idPattern.test(id)) ||
      new Set(ids).size !== ids.length) throw Error('本次原生商品选择器的商品编号有缺失或重复。');
  const groups = [];
  for (let start = 0; start < ids.length; start += batchSize) groups.push(ids.slice(start, start + batchSize));
  return groups;
}

// One country, one verified native list. Every batch is assigned disjoint SPUs and one preview tab.
export async function prepareHostedTemuSiteProductBatches(scope, { api = globalThis.chrome, createTab,
  prepare = args => prepareHostedTemuExcel(args, { api }), onlyBatch, concurrency = 5, discovery, nativeProductIds } = {}) {
  const { tabId, site, requestedSites, reportProgress, signal } = scope;
  if (!Number.isSafeInteger(tabId) || !Array.isArray(requestedSites) || requestedSites.length !== 1 ||
      isTemuCampaignGroup(requestedSites[0]) || scope.policy?.kind !== 'workbookReference' ||
      !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 5 ||
      onlyBatch !== undefined && (!Number.isSafeInteger(onlyBatch) || onlyBatch < 1))
    throw Error('请选择一个国家站点进行原生商品分批。');
  const country = requestedSites[0];
  const catalog = discovery ?? await prepare({ ...scope, discoverOnly: true });
  if (catalog?.status !== 'discovered' || !catalog.sites?.some(label => temuCampaignMarket(label) === temuCampaignMarket(country)))
    throw Error(catalog?.issue || '无法从当前店铺核实该站点。');
  const nativeScope = { ...scope, independentSite: true, workbookActivities: catalog.workbookActivities };
  signal?.throwIfAborted();
  const manifest = nativeProductIds ? { status:'indexed', templateProductIds:nativeProductIds, templateProductCount:nativeProductIds.length }
    : await prepare({ ...nativeScope, indexNativeProducts: true });
  if (manifest.status !== 'indexed' || manifest.templateProductIds?.length !== manifest.templateProductCount)
    throw Error(manifest.issue || '原生选择器的本次商品清单尚未核实。');
  const groups = splitNativeSiteProducts(manifest.templateProductIds);
  if (onlyBatch && onlyBatch > groups.length) throw Error('该国家站点不存在所选批次。');
  const jobs = groups.map((ids, index) => ({ ids, batch: index + 1 })).filter(job => !onlyBatch || job.batch === onlyBatch);
  const batches = Array.from({ length:jobs.length });
  const tabs = new Set();
  let next = 0;
  async function run() {
    while (next < jobs.length && !signal?.aborted) {
      const index = next++, { ids, batch } = jobs[index];
      let id;
      try {
        if (index === 0) id = tabId;
        else id = (await createTab('https://agentseller.temu.com/activity/marketing-activity'))?.id;
        if (!Number.isSafeInteger(id) || tabs.has(id)) throw Error('未取得本批独立标签页。');
        tabs.add(id);
        const progress = value => reportProgress?.({ ...value, tabId:id, detail:[country,'第 '+batch+' 批',value.detail].filter(Boolean).join(' · ') });
        const result = await prepare({ ...nativeScope, tabId:id, freshSiteTab:index > 0 || Boolean(nativeProductIds && scope.freshSiteTab),
          batchProductIds:ids, reportProgress:progress });
        const exact = Array.isArray(result.templateProductIds) && result.templateProductIds.length === ids.length &&
          new Set(result.templateProductIds).size === ids.length && ids.every(item => result.templateProductIds.includes(item));
        const validated = exact && result.submitted === false && result.status === 'staged' && result.importStatus === 'validated' &&
          Number.isSafeInteger(result.importItemCount) && result.importItemCount > 0 && result.importAccepted === result.importItemCount &&
          result.importRejected === 0 && result.filledCount === result.qualifyingSkuCount && result.filledCount >= result.importItemCount;
        const empty = exact && result.status === 'no-match' && !result.qualifyingSkuCount;
        const { templateProductIds, processedTopics, ...receipt } = result;
        batches[index] = { ...receipt, batch, site:country, tabId:id, batchProductCount:ids.length, validated,
          complete:(validated || empty) && !result.issue && !result.unverifiedProductCount && !result.skippedTopicCount,
          ...(!exact && !result.issue && { issue:'本批商品与原生清单不一致。' }) };
        await progress({ step:validated?'本批导入校验已返回':'本批核算结束',detail:result.issue || result.status });
      } catch (error) {
        batches[index] = { batch, site:country, tabId:id, batchProductCount:ids.length, validated:false, complete:false, status:'unavailable', issue:error.message };
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,jobs.length)},run));
  for (let i=0;i<jobs.length;i++) if(!batches[i]) batches[i]={ batch:jobs[i].batch, site:country, batchProductCount:jobs[i].ids.length,
    validated:false, complete:false, status:'unavailable', issue:'本轮已停止，该批尚未开始。' };
  const complete = !catalog.missingTopicCount && batches.every(row=>row.complete);
  return { importMode:'independent-site-batches', site:country, submitted:false, status:complete?'completed':'partial',
    nativeProductCount:manifest.templateProductCount, totalBatches:groups.length, requestedBatches:jobs.length,
    plannedActivityCount:catalog.workbookActivities.activityTypes.filter(type=>type!=="专题活动").length+catalog.workbookActivities.topics.length,
    batches, validatedBatches:batches.filter(r=>r.validated).length,
    ...(catalog.missingTopicCount && {missingTopicCount:catalog.missingTopicCount}) };
}
