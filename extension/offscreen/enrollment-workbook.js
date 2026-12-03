import { decodeTemuEnrollmentWorkbookSource, readTemuEnrollmentWorkbook } from '../flows/temu/hosted/campaigns/enrollment-workbook.js';
import { buildTemuEnrollmentBatch } from '../flows/temu/hosted/campaigns/enrollment-workbook-batch.js';
import { createTemuEnrollmentConsolidation } from '../flows/temu/hosted/campaigns/enrollment-workbook-consolidation.js';
import { temuCampaignMarket, temuCountryInMarket } from '../flows/temu/hosted/campaigns/markets.js';

const consolidationMessage = 'pl.temu.enrollmentWorkbook.consolidate.v1';
const collections = new Map();

async function operateCollection({ action, collectionId, site, shopName, minimumCny, index }) {
  if (!/^[a-f0-9-]{36}$/u.test(collectionId || '')) throw Error('Temu 汇总工作簿缺少本轮编号。');
  if (action === 'discard') return collections.delete(collectionId);
  if (action === 'start') {
    if (!temuCampaignMarket(site) || typeof shopName !== 'string' || !shopName.trim()) throw Error('缺少汇总工作簿的店铺和站点。');
    if (!collections.has(collectionId)) collections.set(collectionId, {
      site, shopName, pieces: new Map(), builder: createTemuEnrollmentConsolidation({ site, minimumCny }),
    });
    return true;
  }
  const collection = collections.get(collectionId);
  if (!collection) throw Error('Temu 汇总工作簿已失效。');
  if (action === 'finish') {
    const result = await (collection.finished ??= collection.builder.finish());
    return { ...result, files: result.files.map(({ encoded, ...file }) => file) };
  }
  if (action === 'file' && collection.finished && Number.isSafeInteger(index) && index >= 0) {
    const file = (await collection.finished).files[index];
    if (file) return file.encoded;
  }
  throw Error('未找到本轮已核对的 Temu 汇总工作簿。');
}

// Chrome includes tab for a top-level extension page, as well as for content
// scripts. Only this extension's own document or background context may parse.
function isWorkbookCaller(sender) {
  if (sender?.id !== chrome.runtime.id) return false;
  if (!sender.tab) return true;
  if (sender.frameId !== 0 || typeof sender.url !== 'string') return false;
  try {
    const page = new URL(sender.url);
    return page.protocol === 'chrome-extension:' && page.hostname === chrome.runtime.id;
  } catch { return false; }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const batch = message?.type === 'pl.temu.enrollmentWorkbook.batch.v1';
  const aggregate = message?.type === consolidationMessage;
  if ((!batch && !aggregate && message?.type !== 'pl.temu.enrollmentWorkbook.parse.v1') || !isWorkbookCaller(sender)) return false;
  const result = Promise.resolve().then(() => {
    if (aggregate) return operateCollection(message);
    const bytes = decodeTemuEnrollmentWorkbookSource(message.bytes, batch && message.scope?.wholeSite === true);
    const collection = batch && message.collectionId && collections.get(message.collectionId);
    if (batch && message.collectionId && (!collection || collection.finished || collection.shopName !== message.scope?.shopName ||
        !(temuCampaignMarket(collection.site) === temuCampaignMarket(message.scope?.site) ||
          temuCountryInMarket(message.scope?.site, collection.site)))) throw Error('本次导出的 Temu 商品不属于当前汇总范围。');
    if (batch && collection) {
      const key = message.collectionPieceId;
      if (!/^[a-f0-9-]{36}$/u.test(key || '')) throw Error('缺少本次导出的 Temu 文件编号。');
      if (!collection.pieces.has(key)) collection.pieces.set(key, buildTemuEnrollmentBatch(bytes, message.scope,
        { collect: input => collection.builder.add(input) }));
      return collection.pieces.get(key);
    }
    if (batch) return buildTemuEnrollmentBatch(bytes, message.scope);
    return readTemuEnrollmentWorkbook(bytes, message.scope)
  .then(({ source, activityTheme, site, skuCount, productCount,
    inspectedProductCount: candidateCount, products, rejected }) => ({
    source, activityTheme, site, skuCount, productCount, candidateCount, rejected,
    eligibleSpuIds: products.map(({ productId }) => productId),
    eligibleRows: products.flatMap(({ productId, activityStock, items }) => items.map(({ skuId, suggestedPrice }) =>
      ({ productId, skuId, price: suggestedPrice, quantity: activityStock }))),
    }));
  });
  result.then(value => reply({ ok: true, result: value }),
    error => reply({ ok: false, error: error.message || 'Temu 报名工作簿解析失败。',
      ...(error.code === 'TEMU_WORKBOOK_UPLOAD_LIMIT' && { code: error.code }),
      ...(batch && error.message === '工作表过大。' && { code: 'TEMU_WORKBOOK_SOURCE_LIMIT' }) }));
  return true;
});
