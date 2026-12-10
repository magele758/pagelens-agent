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
  const uploadConcurrency = Math.min(3, Math.max(1, pages));
  let nextPage = 1;
  let completed = 0;
  async function worker() {
    while (nextPage <= pages) {
      const page = nextPage++;
      const offset = (page - 1) * chunkSize;
      signal?.throwIfAborted();
      await upload({ phase: 'page', snapshotId, page, products: products.slice(offset, offset + chunkSize) });
      completed++;
      await reportProgress?.({ step: '同步完整在售商品', detail: `第 ${completed} / ${pages} 页`, current: completed, total: pages });
    }
  }
  if (pages > 0) await Promise.all(Array.from({ length: uploadConcurrency }, worker));
  signal?.throwIfAborted();
  const result = await upload({ phase: 'commit', snapshotId });
  return { snapshotId, count, ...result };
}

export function createTemuInventoryStream(shopName, { upload, signal, deferPersist = false, onPersistProgress } = {}) {
  let scope, opening;
  const confirmed = new Map();
  const bufferedChunks = new Map();
  const nativePages = new Set();
  const skcPages = new Map();

  async function send(fields) {
    signal?.throwIfAborted();
    try {
      return await upload(fields);
    } catch (error) {
      signal?.throwIfAborted();
      // The endpoint deduplicates a repeated begin, page and commit under the same lease.
      if (error?.name !== 'TimeoutError' && !(error instanceof TypeError) && !(error?.status >= 500)) throw error;
      return await upload(fields);
    }
  }

  function incompatible() {
    if (!scope) return false;
    throw Error('商品页的范围或规格数量发生变化，已保留数据库中的上一次完整清单。');
  }

  async function writePage({ account, observedAt, page, rows, total, pageSize, liveCount, hiddenVariantRows }) {
    signal?.throwIfAborted();
    const pageCount = Math.ceil(total / pageSize);
    const chunkCount = Math.ceil(total / chunkSize);
    if (account !== shopName || ![chunkSize, 200, 500].includes(pageSize) || !Number.isSafeInteger(total) || total < 0 ||
        !Number.isSafeInteger(observedAt) || observedAt <= 0 || hiddenVariantRows !== 0 ||
        liveCount != null && liveCount !== total || !Number.isSafeInteger(page) || page < 1 || page > Math.max(1, pageCount) ||
        !Array.isArray(rows) || rows.some(row => !row?.country)) return incompatible();
    if (scope && (scope.total !== total || scope.observedAt !== observedAt || scope.pageSize !== pageSize)) return incompatible();

    const products = temuShopInventoryProducts({ products: rows });
    if (products.length !== Math.min(pageSize, total - (page - 1) * pageSize) ||
        products.some(row => skcPages.has(row.skcId) && skcPages.get(row.skcId) !== page)) return incompatible();

    scope ||= { total, observedAt, pageSize };
    for (const product of products) skcPages.set(product.skcId, page);
    const firstChunk = (page - 1) * (pageSize / chunkSize) + 1;
    const pageChunks = Math.ceil(products.length / chunkSize);
    if (deferPersist) {
      for (let offset = 0; offset < products.length; offset += chunkSize) {
        const chunk = products.slice(offset, offset + chunkSize);
        const chunkPage = firstChunk + offset / chunkSize;
        const batch = `第 ${page} 页第 ${offset / chunkSize + 1}/${pageChunks} 批商品`;
        bufferedChunks.set(chunkPage, { chunkPage, chunk, batch });
      }
      nativePages.add(page);
      return true;
    }
    const begin = () => send({ phase: 'begin', shopName, site: '全球', complete: true, observedAt, productCount: total })
      .then(receipt => {
        if (typeof receipt?.snapshotId !== 'string' || !receipt.snapshotId || receipt.pageSize !== chunkSize)
          throw Error('服务端未确认本批商品的分页规格。');
        return receipt.snapshotId;
      });
    opening ||= begin().catch(error => {
      opening = undefined;
      throw error;
    });
    const snapshotId = await opening;
    signal?.throwIfAborted();
    for (let offset = 0; offset < products.length; offset += chunkSize) {
      const chunk = products.slice(offset, offset + chunkSize);
      const chunkPage = firstChunk + offset / chunkSize;
      const batch = `第 ${page} 页第 ${offset / chunkSize + 1}/${pageChunks} 批商品`;
      let receipt;
      try {
        receipt = await send({ phase: 'page', snapshotId, page: chunkPage, products: chunk });
      } catch (error) {
        signal?.throwIfAborted();
        const status = error?.status;
        const detail = error?.inventorySnapshotMessage || (Number.isInteger(status)
          ? `任务服务请求失败（HTTP ${status}）。` : '同步请求未完成，请稍后重试。');
        throw Object.assign(new Error(`${batch}未暂存。${detail}`), { status });
      }
      signal?.throwIfAborted();
      if (receipt?.snapshotId !== snapshotId || receipt.page !== chunkPage ||
          !Number.isSafeInteger(receipt.receivedPages) || receipt.receivedPages < 1 || receipt.receivedPages > chunkCount)
        throw Error(`${batch}未暂存。服务端未确认本页商品已接收。`);
      confirmed.set(chunkPage, chunk.reduce((count, row) => count + row.skuIds.length, 0));
    }
    nativePages.add(page);
    return true;
  }

  async function flushDeferred() {
    if (!deferPersist || !scope) return;
    signal?.throwIfAborted();
    const { total, observedAt } = scope;
    const chunkCount = Math.ceil(total / chunkSize);
    const begin = () => send({ phase: 'begin', shopName, site: '全球', complete: true, observedAt, productCount: total })
      .then(receipt => {
        if (typeof receipt?.snapshotId !== 'string' || !receipt.snapshotId || receipt.pageSize !== chunkSize)
          throw Error('服务端未确认本批商品的分页规格。');
        return receipt.snapshotId;
      });
    opening ||= begin().catch(error => {
      opening = undefined;
      throw error;
    });
    const snapshotId = await opening;
    signal?.throwIfAborted();
    if (!bufferedChunks.size) return;
    const pendingList = [...bufferedChunks.values()].sort((a, b) => a.chunkPage - b.chunkPage);
    let cursor = 0, uploaded = 0;
    const workers = Math.min(3, pendingList.length);
    async function worker() {
      while (cursor < pendingList.length) {
        const entry = pendingList[cursor++];
        if (confirmed.has(entry.chunkPage)) continue;
        signal?.throwIfAborted();
        let receipt;
        try {
          receipt = await send({ phase: 'page', snapshotId, page: entry.chunkPage, products: entry.chunk });
        } catch (error) {
          signal?.throwIfAborted();
          const status = error?.status;
          const detail = error?.inventorySnapshotMessage || (Number.isInteger(status)
            ? `任务服务请求失败（HTTP ${status}）。` : '同步请求未完成，请稍后重试。');
          throw Object.assign(new Error(`${entry.batch}未暂存。${detail}`), { status });
        }
        signal?.throwIfAborted();
        if (receipt?.snapshotId !== snapshotId || receipt.page !== entry.chunkPage ||
            !Number.isSafeInteger(receipt.receivedPages) || receipt.receivedPages < 1 || receipt.receivedPages > chunkCount)
          throw Error(`${entry.batch}未暂存。服务端未确认本页商品已接收。`);
        confirmed.set(entry.chunkPage, entry.chunk.reduce((count, row) => count + row.skuIds.length, 0));
        uploaded++;
        await onPersistProgress?.({ current: uploaded, total: pendingList.length });
      }
    }
    await Promise.all(Array.from({ length: workers }, worker));
  }

  async function commit(result) {
    signal?.throwIfAborted();
    if (deferPersist && scope) await flushDeferred();
    const { total, pageSize } = scope || {};
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const chunkCount = Math.ceil(total / chunkSize);
    const uploadedSkuCount = [...confirmed.values()].reduce((total, count) => total + count, 0);
    if (total === undefined || result?.complete !== true || result.streamed !== true ||
        result.account !== shopName || result.total !== total || result.skcCount !== total || result.skuCount !== uploadedSkuCount ||
        result.pageSize !== pageSize || result.hiddenVariantRows !== 0 || result.pages !== pageCount ||
        nativePages.size !== pageCount || confirmed.size !== chunkCount || skcPages.size !== total)
      throw Error('尚未核实商品清单的全量覆盖，已保留数据库中的上一次完整清单。');
    const snapshotId = await opening;
    const receipt = await send({ phase: 'commit', snapshotId });
    signal?.throwIfAborted();
    if (receipt?.snapshotId !== snapshotId || receipt.productCount !== total || receipt.saved !== true)
      throw Error('服务端未确认本批完整商品清单已保存。');
    return { ...receipt, count: total };
  }

  return { writePage, commit, get started() { return scope !== undefined; } };
}
