import { readTemuAccountShops } from './temu-account-shops.js';
import { temuCampaignMarket } from '../../flows/temu/hosted/campaigns/markets.js';

const valid = value => typeof value === 'string' && /^[1-9]\d{0,18}$/u.test(value);
const priced = row => row.price > 0 && Number.isFinite(row.price) && /^[A-Z]{3}$/u.test(row.currency);
const needs = row => !priced(row) || !row.sourceSku || !row.title || !row.thumbnailUrl || !row.country;
const key = row => JSON.stringify([row.id, row.skcId, row.skuId, temuCampaignMarket(row.country || '')]);

// Executed only in the already verified global seller tab. Return only fields used for enrichment.
export async function sellerPageFields(shopId, skcs) {
  const current = () => location.origin === 'https://agentseller.temu.com' &&
    document.cookie.split(';').filter(s => s.trim().startsWith('mallid=')).map(s => s.trim()).join() === 'mallid=' + shopId;
  if (!current() || !skcs.length || skcs.some(id => !Number.isSafeInteger(Number(id)))) return null;
  const res = await fetch('/visage-agent-seller/product/skc/pageQuery', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', mallid: shopId }, signal: AbortSignal.timeout(18000),
    body: JSON.stringify({ page: 1, pageSize: 50, skcTopStatus: 100, productSkcIds: skcs.map(Number) }),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const items = (body?.result ?? body?.data)?.pageItems;
  if (!current() || body.success !== true || !Array.isArray(items) || items.length > skcs.length) return null;
  const id = v => typeof v === 'string' || Number.isSafeInteger(v) ? String(v) : '';
  return items.flatMap(item => {
    const skcId = id(item.productSkcId);
    if (!skcs.includes(skcId) || item.skcTopStatus !== 100) return [];
    return item.productSkuSummaries.map(sku => ({
      skcId, id: id(item.productId), skuId: id(sku.productSkuId), sourceSku: sku.extCode,
      prices: (sku.siteSupplierPrices || []).map(p => ({ siteId: id(p.siteId), fen: p.supplierPrice,
        currency: p.currencyType || sku.currencyType })),
    }));
  });
}

function supplement(rows, extra) {
  const map = new Map();
  for (const sku of extra || []) {
    const k = JSON.stringify([sku.id, sku.skcId, sku.skuId]);
    map.set(k, map.has(k) ? null : sku);
  }
  for (const row of rows) {
    const sku = map.get(JSON.stringify([row.id, row.skcId, row.skuId]));
    if (!sku) continue;
    if (!row.sourceSku) row.sellerCodeChecked = true;
    if (!row.sourceSku && typeof sku.sourceSku === 'string') row.sourceSku = sku.sourceSku.trim();
    const prices = sku.prices.filter(p => p.siteId && p.siteId === row.siteId);
    if (!priced(row) && prices.length === 1 && Number.isSafeInteger(prices[0].fen) && prices[0].fen > 0 &&
        /^[A-Z]{3}$/u.test(prices[0].currency)) {
      row.price = prices[0].fen / 100;
      row.currency = prices[0].currency;
    }
  }
}

export function mergeBrowserCatalog(catalog, browser) {
  if (!catalog || !browser.complete || browser.account !== catalog.account || browser.cacheHit ||
      !Array.isArray(browser.products)) return browser;
  const prior = new Map(catalog.products.map(row => [key(row), row]));
  // A newly verified browser list owns membership; never revive delisted SKCs from the API scan.
  const products = browser.products.map(row => {
    const api = prior.get(key(row));
    if (!api) return row;
    return { ...row, title: api.title || row.title, sourceSku: api.sourceSku || row.sourceSku,
      thumbnailUrl: api.thumbnailUrl || row.thumbnailUrl, createdAt: api.createdAt || row.createdAt,
      ...(priced(api) && { currency: api.currency, price: api.price }) };
  });
  return { ...browser, products };
}

function backoff(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

// Fetch in bounded waves. Verify source and membership in page order, even for out-of-order replies.
export async function readCatalog({ seller, account, api, signal, read, progress, now,
  wait = backoff, membership = readTemuAccountShops }) {
  const startedAt = now();
  const shopId = (await membership(api, seller, signal))?.shopId;
  if (!valid(shopId)) return null;
  const products = [], skcs = new Set(), skus = new Map(), spus = new Set(), seen = new Set();
  let total, source, pages = 0, browserReads = 0;
  const pageSize = 50;
  let width = 4, retries = 0;
  const ready = [];
  do {
    signal.throwIfAborted();
    const page = pages + 1;
    if (!ready.length) {
      const count = pages ? Math.min(width, Math.ceil(total / pageSize) - pages) : 1;
      const wave = await Promise.allSettled(Array.from({ length: count }, (_, i) =>
        read({ shopName: account, shopId, page: page + i }, { signal })));
      signal.throwIfAborted();
      for (const r of wave) {
        if (r.status === 'rejected' && [401, 403, 409].includes(r.reason?.status)) throw r.reason;
      }
      const busy = wave.some(r => r.status === 'fulfilled' && r.value?.source === 'busy');
      if (busy || wave.some(r => r.status === 'rejected')) {
        if (++retries > 6 || (!busy && width === 1)) return null;
        width = Math.max(1, width / 2);
        await progress({ step: '平台响应超时，正在降低并发重试', tabId: seller.tab.id,
          current: pages, detail: '已核对 ' + skcs.size + ' 款，本轮并发 ' + width });
        await wait(busy ? Math.min(60000, retries * 20000) : retries * 800, signal);
        if ((await membership(api, seller, signal))?.shopId !== shopId)
          throw Object.assign(Error('店铺已变化，无法核对商品。'), { code: 'shop-changed' });
        continue;
      }
      ready.push(...wave.map(r => r.value));
    }
    const batch = ready.shift();
    if (!['token', 'java'].includes(batch?.source) || batch.shopId !== shopId || batch.page !== page ||
        !Number.isSafeInteger(batch.total) || batch.total < 0 || batch.total > 50000 ||
        !Array.isArray(batch.rows) || (pages && (batch.total !== total || batch.source !== source))) return null;
    total = batch.total;
    source = batch.source;
    const ids = new Map();
    for (const row of batch.rows) {
      const k = key(row);
      if (![row.id, row.skcId, row.skuId].every(valid) || row.listed !== true || skcs.has(row.skcId) || seen.has(k) ||
          (skus.has(row.skuId) && skus.get(row.skuId) !== row.skcId)) return null;
      seen.add(k);
      if (ids.has(row.skcId) && ids.get(row.skcId) !== row.id) return null;
      ids.set(row.skcId, row.id);
      skus.set(row.skuId, row.skcId);
      spus.add(row.id);
    }
    if (ids.size !== Math.min(pageSize, total - skcs.size) || skus.size > 250000) return null;
    for (const id of ids.keys()) skcs.add(id);
    const missing = [...new Set(batch.rows.filter(needs).map(row => row.skcId))];
    if (missing.length && api.scripting) {
      signal.throwIfAborted();
      const [reply] = await api.scripting.executeScript({ target: { tabId: seller.tab.id, frameIds: [0] },
        world: 'ISOLATED', func: sellerPageFields, args: [shopId, missing] }).catch(() => []);
      signal.throwIfAborted();
      if (reply?.frameId === 0 && Array.isArray(reply.result)) {
        supplement(batch.rows, reply.result);
        browserReads++;
      }
    }
    for (const row of batch.rows) products.push(row);
    pages++;
    await progress({ step: '读取 Temu 商品分页', tabId: seller.tab.id, current: page,
      total: Math.max(1, Math.ceil(total / pageSize)), verifiedSkcCount: skcs.size,
      detail: (source === 'token' ? '商品授权' : '运营账号') + ' · 已核对 ' + skcs.size + '/' + total + ' 款' });
  } while (!pages || skcs.size < total);
  if ((await membership(api, seller, signal))?.shopId !== shopId) throw Object.assign(Error('店铺已变化，无法核对商品。'), { code: 'shop-changed' });
  const scannedAt = now();
  return { account, startedAt, scannedAt, scope: 'active', complete: true, fresh: true, products,
    total, pageSize, pages, skcCount: skcs.size, productCount: spus.size, skuCount: skus.size,
    elapsedMs: scannedAt - startedAt, source, browserReads,
    // Explicitly empty seller codes are legal. Do not rescan the entire shop for them after a successful lookup.
    needScan: products.some(row => !priced(row) || !row.title || !row.country || !row.thumbnailUrl ||
      (!row.sourceSku && !row.sellerCodeChecked)) };
}
