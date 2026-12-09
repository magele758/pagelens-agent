import { inventoryCreationTime } from '../../flows/temu/hosted/campaigns/inventory-cache.js';
import { isTemuCampaignGroup, temuCampaignMarket, temuProductMarkets } from '../../flows/temu/hosted/campaigns/markets.js';

const chunkSize = 100;
const validId = value => typeof value === 'string' && /^[1-9]\d{0,23}$/u.test(value);
const skuEncoder = new TextEncoder();
const sellerCode = value => typeof value === 'string' && value === value.trim() && value.length > 0 &&
  value.length <= 96 && !/[\p{Cc}"\\]/u.test(value) && skuEncoder.encode(value).byteLength <= 96;

export function enrichTemuInventoryThumbnails(cached, observed) {
  if (cached?.complete !== true || !observed?.products?.length || !cached.account || cached.account !== observed.account) return null;
  const identity = row => JSON.stringify([row.id, row.skcId, row.skuId, row.country]);
  const thumbnails = new Map(observed.products.filter(row => row.listed === true && row.thumbnailUrl)
    .map(row => [identity(row), row.thumbnailUrl]));
  let added = 0;
  const products = cached.products.map(row => {
    const thumbnailUrl = !row.thumbnailUrl && thumbnails.get(identity(row));
    if (!thumbnailUrl) return row;
    added++;
    return { ...row, thumbnailUrl };
  });
  return added ? { ...cached, products } : null;
}

export function temuShopInventoryProducts(inventory, candidates = []) {
  const items = new Map();
  const suggestions = new Map(candidates.map(candidate => [candidate.skcId, candidate]));
  for (const row of inventory.products) {
    if (row.listed !== true || !validId(row.id) || !validId(row.skcId) || !validId(row.skuId))
      throw Error('在售清单含有未核实的商品编号，服务端保留上一次完整快照。');
    let item = items.get(row.skcId);
    if (!item) {
      item = { skcId: row.skcId, spuId: row.id, title: row.title || `商品 ${row.skcId}`,
        skuIds: new Set(), sellerCodes: new Map(), sites: new Set(), siteAmbiguous: false };
      items.set(row.skcId, item);
    }
    if (item.spuId !== row.id) throw Error('同一个 SKC 对应了不同的 SPU。');
    item.skuIds.add(row.skuId);
    if (sellerCode(row.sourceSku)) {
      const previous = item.sellerCodes.get(row.skuId);
      item.sellerCodes.set(row.skuId, previous === undefined || previous === row.sourceSku ? row.sourceSku : null);
    }
    const sites = temuProductMarkets(row.country);
    for (const site of sites) item.sites.add(site);
    item.siteAmbiguous ||= !sites.length || /(?:…|\.\.\.)/u.test(row.country || '') ||
      isTemuCampaignGroup(temuCampaignMarket(row.country));
    item.thumbnailUrl ||= row.thumbnailUrl;
    const createdAt = inventoryCreationTime(row.createdAt);
    if (createdAt !== null && (item.createdAt === undefined || createdAt > inventoryCreationTime(item.createdAt)))
      item.createdAt = row.createdAt;
    if (row.currency === 'CNY' && Number.isFinite(row.price) && row.price > 0)
      item.priceCny = item.priceCny === undefined ? row.price : Math.min(item.priceCny, row.price);
  }
  return [...items.values()].map(({ skuIds, sellerCodes, sites, thumbnailUrl, ...item }) => {
    const suggestion = suggestions.get(item.skcId);
    const ids = [...skuIds].sort();
    const sellerSkus = ids.map(id => sellerCodes.get(id) ?? null);
    return { ...item, skuIds: ids, ...(sellerSkus.some(Boolean) && { sellerSkus }),
      sites: [...sites].sort(), ...(thumbnailUrl && { thumbnailUrl }),
      ...(suggestion && { delistCandidate: true, impressions30d: suggestion.impressions30d,
        clicks30d: suggestion.clicks30d, paidUnits30d: suggestion.paidUnits30d }) };
  });
}

export async function syncTemuShopInventory(inventory, { upload, candidates, reportProgress, signal } = {}) {
  signal?.throwIfAborted();
  if (!upload || inventory?.complete !== true || !Number.isFinite(inventory.scannedAt)) return null;
  if (inventory.hiddenVariantRows > 0) throw Error('仍有未展开的 SKU，服务端保留上一次完整快照。');
  const products = temuShopInventoryProducts(inventory, candidates);
  const count = products.length;
  const { snapshotId } = await upload({ phase: 'begin', shopName: inventory.account, site: '全球', complete: true,
    observedAt: inventory.scannedAt, productCount: count });
  if (!snapshotId) throw Error('服务端尚未准备好保存商品清单。');
  const pages = Math.ceil(count / chunkSize);
  for (let offset = 0, page = 1; offset < count; offset += chunkSize, page++) {
    signal?.throwIfAborted();
    await reportProgress?.({ step: '同步完整在售商品', detail: `第 ${page} 页`, current: page, total: pages });
    signal?.throwIfAborted();
    await upload({ phase: 'page', snapshotId, page, products: products.slice(offset, offset + chunkSize) });
  }
  signal?.throwIfAborted();
  const result = await upload({ phase: 'commit', snapshotId });
  return { snapshotId, count, ...result };
}
