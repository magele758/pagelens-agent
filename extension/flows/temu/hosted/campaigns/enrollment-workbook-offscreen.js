import { stageTemuEnrollmentWorkbookInSeller } from './enrollment-workbook-stage.js';
import { decodeTemuEnrollmentWorkbook, encodeTemuEnrollmentWorkbook, encodeTemuEnrollmentWorkbookSource,
  maximumTemuEnrollmentUploadBytes } from './enrollment-workbook.js';
import { matchesTemuEnrollmentRule, verifiedTemuEnrollmentActivityRules } from './enrollment-workbook-batch.js';
import { countryName } from '../pricing/store.js';
import { temuCampaignMarket } from './markets.js';

export const enrollmentWorkbookMessage = 'pl.temu.enrollmentWorkbook.parse.v1';
export const enrollmentWorkbookBatchMessage = 'pl.temu.enrollmentWorkbook.batch.v1';
const consolidationMessage = 'pl.temu.enrollmentWorkbook.consolidate.v1';
const page = 'offscreen/enrollment-workbook.html';
const queues = new WeakMap();
const workbookProofs = new WeakMap();
const collections = new WeakSet();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const marketSet = sites => new Set((Array.isArray(sites) ? sites : []).map(temuCampaignMarket).filter(Boolean));
const sameMarkets = (left, right) => {
  const a = marketSet(left), b = marketSet(right);
  return a.size === b.size && [...a].every(value => b.has(value));
};

async function openWorkbookDocument(api) {
  const { runtime, offscreen } = api;
  const url = runtime.getURL(page);
  const contexts = () => runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  let created = false;
  let current = await contexts();
  if (!current.length) {
    try {
      await offscreen.createDocument({ url: page, reasons: ['DOM_PARSER'],
        justification: '核对 Temu 已授权商家刚生成的报名工作簿' });
      created = true;
    } catch (cause) {
      current = await contexts();
      if (current.length !== 1 || current[0].documentUrl !== url) throw cause;
    }
  } else if (current.length !== 1 || current[0].documentUrl !== url) {
    throw new Error('其他浏览器任务正在使用工作簿解析窗口，请稍后重试。');
  }
  return async () => {
    if (created && (await contexts().catch(() => [])).some(context => context.documentUrl === url))
      await offscreen.closeDocument().catch(() => {});
  };
}

async function requestWorkbook(api, payload) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await api.runtime.sendMessage(payload).catch(() => null);
    if (response?.ok === false) {
      const error = new Error(response.error);
      if (['TEMU_WORKBOOK_UPLOAD_LIMIT', 'TEMU_WORKBOOK_SOURCE_LIMIT'].includes(response.code)) error.code = response.code;
      throw error;
    }
    if (response?.ok === true) return response.result;
    await pause(50 * (attempt + 1));
  }
  throw new Error('Temu 报名工作簿解析未响应。');
}

const workbookInventory = (inventory, reference) => ({ account: inventory?.account, complete: inventory?.complete,
  products: inventory?.products?.map(({ id, skcId, skuId, sourceSku, country, listed, stock, category, title, price, currency, pricingStyle, input }) =>
    ({ id, skcId, skuId, sourceSku, country, listed, stock, category,
      ...(reference && { title, price, currency, pricingStyle,
        ...(input && { input: { sku: input.sku, pricingStyle: input.pricingStyle } }) }) })) });

function queuedWorkbookOperation(api, run) {
  const prior = queues.get(api) || Promise.resolve();
  const task = prior.then(run);
  const settled = task.catch(() => {});
  queues.set(api, settled);
  return task.finally(() => { if (queues.get(api) === settled) queues.delete(api); });
}

function queuedWorkbookMessage(api, payload) {
  return queuedWorkbookOperation(api, async () => {
    const close = await openWorkbookDocument(api);
    try { return await requestWorkbook(api, payload); }
    finally { await close(); }
  });
}

export async function withTemuEnrollmentWorkbookCollection({ site, shopName, minimumCny, signal }, run, api = globalThis.chrome) {
  if (collections.has(api)) throw Error('此浏览器正在整理另一份 Temu 报名文件。');
  collections.add(api);
  const collectionId = crypto.randomUUID();
  const message = (action, input) => requestWorkbook(api, { type: consolidationMessage, collectionId, action, ...input });
  let close;
  try {
    await queuedWorkbookOperation(api, async () => {
      close = await openWorkbookDocument(api);
      signal?.throwIfAborted();
      await message('start', { site, shopName, minimumCny });
    });
    const command = (action, input) => queuedWorkbookOperation(api, () => {
      signal?.throwIfAborted();
      return message(action, input);
    });
    return await run({ collectionId, finish: () => command('finish'), file: index => command('file', { index }) });
  } finally {
    if (close) await queuedWorkbookOperation(api, async () => {
      try { await message('discard'); } catch { /* A closed page already released the data. */ }
      finally { await close(); }
    });
    collections.delete(api);
  }
}

export async function analyzeTemuEnrollmentWorkbook(bytes, scope, api = globalThis.chrome) {
  const encoded = encodeTemuEnrollmentWorkbookSource(bytes);
  const { activityTheme, activityType, site, shopName, inventory, policy, minimumActivityStock,
    sourceTabId, sourceUrl } = scope || {};
  const result = await queuedWorkbookMessage(api, { type: enrollmentWorkbookMessage, bytes: encoded,
    scope: { activityTheme, activityType, site, shopName, policy, minimumActivityStock, inventory: workbookInventory(inventory) } });
  if (result?.source === 'temu-native-workbook' && Number.isInteger(sourceTabId) && typeof sourceUrl === 'string' &&
      result.candidateCount > 0 && result.candidateCount === result.productCount && result.activityTheme &&
      countryName(result.site) === countryName(site) && bytes.length <= maximumTemuEnrollmentUploadBytes)
    workbookProofs.set(result, { api, encoded, activityType, site, shopName, sourceTabId, sourceUrl,
      count: result.productCount, verifiedAt: Date.now() });
  return result;
}

export async function stageTemuEnrollmentWorkbook({ analysis, bytes, ...input }, api = globalThis.chrome) {
  const proof = workbookProofs.get(analysis);
  if (!proof || proof.batch || proof.api !== api || Date.now() - proof.verifiedAt > 30_000 ||
      proof.sourceTabId !== input.tabId || proof.sourceUrl !== input.expectedUrl || proof.shopName !== input.expectedAccount ||
      proof.activityType !== input.expectedActivityType || countryName(proof.site) !== countryName(input.expectedSite) ||
      proof.count !== input.expectedProductCount || proof.encoded !== encodeTemuEnrollmentWorkbook(bytes))
    return { ok: false, reason: '尚未核对本轮同一 Temu 页生成的报名文件。' };
  workbookProofs.delete(analysis);
  return stageTemuEnrollmentWorkbookInSeller({ ...input, encoded: proof.encoded }, api);
}

export async function analyzeTemuEnrollmentBatch(bytes, scope, api = globalThis.chrome) {
  const wholeSite = scope?.wholeSite === true;
  const encodedSource = encodeTemuEnrollmentWorkbookSource(bytes, wholeSite);
  const { site, sites, shopName, inventory, policy, sourceTabId, sourceUrl, sourceProductCount, capturedActivityTypes,
    nativeProductMarkets, collectionId, collectionPieceId } = scope || {};
  const activityRules = verifiedTemuEnrollmentActivityRules(scope?.activityRules);
  const activityTypes = [...new Set(capturedActivityTypes || activityRules.map(({ activityType }) => activityType))];
  if (!activityRules.every(rule => activityTypes.includes(rule.activityType)))
    throw Error('活动规则超出了本轮已导出的活动类型。');
  const result = await queuedWorkbookMessage(api, { type: enrollmentWorkbookBatchMessage, bytes: encodedSource,
    ...(collectionId && { collectionId, collectionPieceId }),
    scope: { site, sites, shopName, policy, activityRules, nativeProductMarkets, ...(wholeSite && { wholeSite }),
      inventory: workbookInventory(inventory, policy?.kind === 'workbookReference') } });
  const requestedMarkets = marketSet(sites);
  if (result?.source !== 'temu-native-batch-workbook' || countryName(result.site) !== countryName(site) || !Array.isArray(result.themes) ||
      (sites && !sameMarkets(result.sites, sites)) ||
      !result.themes.every(({ activityTheme, activityType, sites: usedMarkets }) =>
        activityRules.some(rule => matchesTemuEnrollmentRule(rule, activityType, activityTheme)) &&
        (!sites || (Array.isArray(usedMarkets) && usedMarkets.length > 0 &&
          usedMarkets.every(value => requestedMarkets.has(temuCampaignMarket(value)))))))
    throw Error('Temu 批量报名文件未核实或回执超出本轮活动范围。');
  const { encoded, ...receipt } = result;
  const sourceCount = sourceProductCount ?? receipt.candidateCount;
  if (encoded && receipt.themes.length && Number.isSafeInteger(sourceTabId) &&
      /^https:\/\/agentseller\.temu\.com\/activity\/marketing-activity\/?(?:\?[^#]*)?$/u.test(sourceUrl) &&
      Number.isSafeInteger(sourceCount) && sourceCount > 0 &&
      Number.isSafeInteger(receipt.productCount) && receipt.productCount > 0 && receipt.productCount <= sourceCount &&
      Number.isFinite(receipt.minimumPriceCny) && receipt.minimumPriceCny >= Math.max(28, policy?.minimumSuggestedCny || 0)) {
    decodeTemuEnrollmentWorkbook(encoded);
    workbookProofs.set(receipt, { batch: true, wholeSite, api, encoded, activityTypes, site, sites, shopName, sourceTabId, sourceUrl,
      count: sourceCount, verifiedAt: Date.now() });
  }
  return receipt;
}

export async function stageTemuEnrollmentBatch({ analysis, tabId, expectedUrl, expectedAccount, expectedSite, expectedSites,
  name = '报名商品信息.xlsx' }, api = globalThis.chrome) {
  const proof = workbookProofs.get(analysis);
  if (!proof?.batch || proof.api !== api || Date.now() - proof.verifiedAt > 30_000 || proof.sourceTabId !== tabId ||
      proof.sourceUrl !== expectedUrl || proof.shopName !== expectedAccount || countryName(proof.site) !== countryName(expectedSite) ||
      !sameMarkets(proof.sites, expectedSites))
    return { ok: false, reason: '尚未核对本轮同一 Temu 页生成的多活动报名文件。' };
  workbookProofs.delete(analysis);
  return stageTemuEnrollmentWorkbookInSeller({ tabId, expectedUrl, expectedAccount, expectedSite, expectedSites, name,
    expectedActivityTypes: proof.activityTypes, expectedProductCount: proof.count, singleCountryExport: proof.wholeSite, encoded: proof.encoded }, api);
}
