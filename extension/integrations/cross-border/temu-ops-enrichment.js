import { readTemuAccountShops, restoreTemuShop } from './temu-account-shops.js';
import { shopRegion } from './temu-shop-region.js';
import { inspectHostedSellerPage, TEMU_REGION_ORIGINS, temuRegionOrigin } from '../../flows/temu/hosted/sessions.js';
import { isTemuAuthentication, loginTemuFromSource } from './temu-login-popup.js';

const WATERMARK_PREFIX = 'pagelens.temuOps.watermark.v2.';
const TEMU_ACCOUNTS_KEY = 'pl.temuLogin.accounts';
const ALLOWED_HOSTS = new Set([
  'agentseller.temu.com',
  'agentseller-eu.temu.com',
  'agentseller-us.temu.com',
  'seller.kuajingmaihuo.com',
]);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function resolveShopOrderRegion(api, shopName, explicitRegion) {
  if (explicitRegion && Object.hasOwn(TEMU_REGION_ORIGINS, explicitRegion)) return explicitRegion;
  const pickFromState = (state) => {
    const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
    if (!accounts.length) return null;
    const targetName = String(shopName || '').trim().toLowerCase();
    const verified = accounts.find(acc => acc.id && acc.id === state.verifiedId);
    if (verified && !state.pendingId && targetName && (!state.selectedId || state.selectedId === verified.id) &&
        String(state.verifiedShop || '').trim().toLowerCase() === targetName)
      return shopRegion(verified, state.verifiedShop, state.currentView?.accountId === verified.id &&
        state.currentView?.shopName === state.verifiedShop ? state.currentView.shopId : undefined).orderRegion;
    const matches = accounts.filter(acc => targetName && Array.isArray(acc?.shops)
      && acc.shops.some(s => String(s?.shopName || '').trim().toLowerCase() === targetName));
    const matched = matches.length === 1 ? matches[0] : null;
    const shops = matched?.shops.filter(s => String(s?.shopName || '').trim().toLowerCase() === targetName);
    return shops?.length === 1 ? shopRegion(matched, shops[0].shopName, shops[0].shopId).orderRegion : null;
  };
  try {
    // 1. Live session store (primary store used by temu-login-accounts.js)
    const sessionStored = await api?.storage?.session?.get?.(TEMU_ACCOUNTS_KEY);
    const state = sessionStored?.[TEMU_ACCOUNTS_KEY];
    if (state) return pickFromState(state) || 'global';
  } catch { /* continue */ }
  try {
    // Legacy key only. Never enumerate another owner's backups (or the full product cache).
    const legacy = await api?.storage?.local?.get?.(TEMU_ACCOUNTS_KEY);
    const hit = pickFromState(legacy?.[TEMU_ACCOUNTS_KEY]);
    if (hit) return hit;
  } catch { /* fallback to global */ }
  return 'global';
}

export function resolveTemuSellerOrigin(tabUrl) {
  try {
    const url = new URL(tabUrl || '');
    if (url.protocol === 'https:' && ALLOWED_HOSTS.has(url.hostname)) return url.origin;
  } catch { /* fallback */ }
  return 'https://agentseller.temu.com';
}

const compact = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
const parseIntSafe = text => {
  const m = compact(text).match(/(\d[\d,]*)/u);
  if (!m) return null;
  const n = Number(m[1].replaceAll(',', ''));
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const parseMoneySafe = text => {
  const cleaned = compact(text);
  const m = cleaned.match(/(?:¥|￥|CNY|RMB|USD|EUR|GBP|£|\$|€)?\s*(\d[\d,]*(?:\.\d{1,2})?)/iu);
  if (!m) return null;
  const n = Number(m[1].replaceAll(',', ''));
  return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : null;
};
const parseCurrency = text => {
  const s = compact(text);
  if (/CNY|RMB|¥|￥/iu.test(s)) return 'CNY';
  if (/GBP|£/iu.test(s)) return 'GBP';
  if (/EUR|€/iu.test(s)) return 'EUR';
  if (/USD|\$/iu.test(s)) return 'USD';
  return 'UNKNOWN';
};
const parseTimestampMs = text => {
  const s = compact(text);
  const m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/u);
  if (!m) return null;
  const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}T${(m[4] || '00').padStart(2, '0')}:${m[5] || '00'}:${m[6] || '00'}+08:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

export function parseActivityTableRows(rawRows) {
  const items = [];
  const seen = new Set();
  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    const joined = Object.values(row || {}).map(compact).join(' | ');
    const info = compact(row?.商品信息 || row?.商品 || joined);
    const spuId = /(?:SPU\s*ID|SPU)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1] || '';
    const skcId = /(?:SKC\s*ID|SKC)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1] || '';
    const skuId = /(?:SKU\s*ID|SKU)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1] || '';
    if (!spuId && !skcId && !skuId) continue;
    const activityName = compact(
      row?.['活动类型&名称'] || row?.活动名称 || row?.活动类型 || row?.营销活动 || '',
    ).slice(0, 120);
    if (!activityName || /^(?:-|暂无数据|暂无活动)$/u.test(activityName)) continue;
    const site = compact(row?.生效站点 || row?.站点 || row?.经营站点 || '').replace(/站点?$/u, '').slice(0, 40);
    const period = compact(row?.场次信息 || row?.活动时间 || row?.生效时间 || '');
    const range = /(\d{4}-\d{2}-\d{2})\s*[~～至—–-]\s*(\d{4}-\d{2}-\d{2})/u.exec(period);
    const status = compact(row?.状态 || row?.活动状态 || row?.报名状态 || '未核实').slice(0, 32);
    const priceField = row?.活动申报价 || row?.活动价 || row?.申报价 || row?.促销价 || '';
    const activityPriceCny = parseMoneySafe(priceField);
    const key = [spuId, skcId, skuId, site, activityName, range?.[1] || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      ...(spuId && { spuId }),
      ...(skcId && { skcId }),
      ...(skuId && { skuId }),
      site: site || '全球',
      activityName,
      status,
      ...(range?.[1] && { startDay: range[1] }),
      ...(range?.[2] && { endDay: range[2] }),
      ...(activityPriceCny != null && { activityPriceCny }),
    });
  }
  return items.slice(0, 500);
}

export function parseFluxPerformanceRows(rawRows) {
  const byKey = new Map();
  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    const joined = Object.values(row || {}).map(compact).join(' | ');
    const info = compact(row?.商品信息 || row?.商品 || joined);
    const skcId = /(?:商品)?SKC\s*ID\s*[:：]?\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1] || '';
    const spuId = /(?:商品)?SPU\s*ID\s*[:：]?\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1] || '';
    const skuId = /(?:商品)?SKU\s*ID\s*[:：]?\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1] || '';
    const key = skcId || spuId || skuId;
    if (!key) continue;
    const findVal = (re) => {
      for (const [k, v] of Object.entries(row || {})) {
        if (re.test(k)) return v;
      }
      return '';
    };
    const impressions30d = parseIntSafe(findVal(/曝光量|曝光次数|曝光/u));
    const clicks30d = parseIntSafe(findVal(/点击量|点击次数|商品点击/u));
    const paidUnits30d = parseIntSafe(findVal(/支付件数|成交件数|销量|销售件数|下单件数/u));
    const revenueCny = parseMoneySafe(findVal(/支付金额|成交金额|销售额/u));
    if (impressions30d == null && clicks30d == null && paidUnits30d == null && revenueCny == null) continue;
    const existing = byKey.get(key) || {
      ...(skcId && { skcId }),
      ...(spuId && { spuId }),
      ...(skuId && { skuId }),
      impressions30d: 0,
      clicks30d: 0,
      paidUnits30d: 0,
      revenueCny: 0,
    };
    if (impressions30d != null) existing.impressions30d = Math.max(existing.impressions30d, impressions30d);
    if (clicks30d != null) existing.clicks30d = Math.max(existing.clicks30d, clicks30d);
    if (paidUnits30d != null) existing.paidUnits30d = Math.max(existing.paidUnits30d, paidUnits30d);
    if (revenueCny != null) existing.revenueCny = Math.max(existing.revenueCny, revenueCny);
    byKey.set(key, existing);
  }
  return [...byKey.values()].slice(0, 2000);
}

export function parseOrderTableRows(rawRows, watermarkMs = 0) {
  const orders = [];
  let maxOrderMs = watermarkMs || 0;
  let reachedWatermark = false;
  const seen = new Set();
  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    const joined = Object.values(row || {}).map(compact).join(' | ');
    const orderInfo = compact(row?.订单信息 || row?.订单号 || row?.父订单号 || '');
    const subOrderInfo = compact(row?.子订单信息 || row?.商品信息 || row?.子订单号 || '');
    const orderSn = /\b(PO-\d{2,6}-\d{8,24})\b/u.exec(orderInfo)?.[1]
      || /\b(PO-\d{2,6}-\d{8,24})\b/u.exec(joined)?.[1]
      || /(?:子订单号|订单号)\s*[:：#]?\s*([A-Z0-9-]{8,36})/iu.exec(joined)?.[1]
      || compact(row?.订单号 || row?.父订单号 || row?.子订单号 || '').match(/([A-Z]{2,4}[-_][\d-]{8,}|\d{12,24})/u)?.[1]
      || '';
    const skcId = /(?:SKC\s*ID|SKC)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(subOrderInfo || joined)?.[1]
      || /(?:SKC\s*ID|SKC)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(joined)?.[1]
      || '';
    const spuId = /(?:SPU\s*ID|SPU)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(subOrderInfo || joined)?.[1]
      || /(?:SPU\s*ID|SPU)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(joined)?.[1]
      || '';
    const skuId = /(?:SKU\s*ID|SKU)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(subOrderInfo || joined)?.[1]
      || /(?:SKU\s*ID|SKU)\s*[:：#]?\s*([1-9]\d{4,23})\b/iu.exec(joined)?.[1]
      || '';
    const sellerSku = compact(row?.货号 || row?.SKU货号 || row?.['SKU 货号'] || row?.卖家SKU || row?.商家SKU || '')
      || /(?:SKU\s*货号|货号|卖家SKU|商家SKU)\s*[:：]\s*([A-Za-z0-9._-]{2,64})/iu.exec(subOrderInfo || joined)?.[1]
      || '';
    if (!orderSn && !skcId && !spuId && !skuId && !sellerSku) continue;
    const orderedAtMs = parseTimestampMs(row?.下单时间 || row?.创建时间 || row?.付款时间 || joined) || 0;
    if (watermarkMs > 0 && orderedAtMs > 0 && orderedAtMs <= watermarkMs) {
      reachedWatermark = true;
      continue;
    }
    if (orderedAtMs > maxOrderMs) maxOrderMs = orderedAtMs;
    const findVal = (re) => {
      for (const [k, v] of Object.entries(row || {})) {
        if (re.test(k)) return v;
      }
      return '';
    };
    const qtyRaw = findVal(/数量|件数|购买数量|商品数量/u);
    const subQtyMatch = /(?:^|\s)[x×]\s*(\d{1,4})(?=\s|子订单号|SKU|$)/iu.exec(subOrderInfo);
    const quantity = Math.max(1, parseIntSafe(qtyRaw) || (subQtyMatch ? Number(subQtyMatch[1]) : 1) || 1);
    const moneyRaw = findVal(/实付|订单金额|商品金额|总价/u);
    const amountCny = parseMoneySafe(moneyRaw);
    const currency = parseCurrency(moneyRaw);
    const siteFromInfo = /(?:站点名|站点)\s*[:：]\s*([^\s|]+)/u.exec(orderInfo || joined)?.[1]
      || /(?:国家\/地区|国家|地区)\s*[:：]\s*([^\s|]+)/u.exec(orderInfo || joined)?.[1]
      || '';
    const site = compact(findVal(/站点|国家|地区|市场/u) || siteFromInfo).replace(/站点?$/u, '').slice(0, 40);
    const status = compact(findVal(/订单状态|状态|履约状态/u)).replace(/^[•·●]\s*/u, '').slice(0, 40) || '已下单';
    const dedupKey = `${orderSn || 'row'}|${skcId}|${skuId}|${sellerSku}|${orderedAtMs}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    orders.push({
      orderSn: orderSn || `ord-${dedupKey.slice(0, 32)}`,
      ...(skcId && { skcId }),
      ...(spuId && { spuId }),
      ...(skuId && { skuId }),
      ...(sellerSku && { sellerSku }),
      site: site || '全球',
      quantity,
      ...(amountCny != null && { amountCny }),
      currency,
      status,
      ...(orderedAtMs > 0 && { orderedAtMs }),
    });
  }
  return { orders: orders.slice(0, 1500), maxOrderMs, reachedWatermark };
}

function extractGenericPageData() {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const rows = [];
  const tables = [...document.querySelectorAll('table,[role="table"],[role="grid"]')].filter(visible);
  for (const table of tables) {
    const trs = [...table.querySelectorAll('tr,[role="row"]')].filter(visible);
    const headerRow = trs.find(r => [...r.children].some(c => c.matches('th,[role="columnheader"]')));
    if (!headerRow) continue;
    const headers = [...headerRow.children].map(compactText);
    if (headers.length < 2) continue;
    let bodyRows = trs.filter(r => r !== headerRow && [...r.children].some(c => c.matches('td,[role="cell"],[role="gridcell"]')));
    if (!bodyRows.length) {
      const siblingTable = tables.find(t => t !== table && table.parentElement?.parentElement?.contains(t));
      if (siblingTable) {
        bodyRows = [...siblingTable.querySelectorAll('tr,[role="row"]')]
          .filter(r => visible(r) && [...r.children].some(c => c.matches('td,[role="cell"],[role="gridcell"]')));
      }
    }
    for (const tr of bodyRows.slice(0, 120)) {
      const cells = [...tr.children].map(compactText);
      const obj = {};
      headers.forEach((h, i) => {
        if (h && cells[i] !== undefined) obj[h] = cells[i];
      });
      if (Object.keys(obj).length >= 2) rows.push(obj);
    }
  }
  // Also extract headline metric cards for shop overview
  const metrics = [];
  const metricCandidates = [...document.querySelectorAll('[class*="card"],[class*="metric"],[class*="stat"],[class*="overview"],[class*="item"]')].filter(visible);
  const seenMetric = new Set();
  for (const el of metricCandidates.slice(0, 200)) {
    if (el.children.length > 6) continue;
    const txt = compactText(el);
    if (!txt || txt.length > 90) continue;
    const m = txt.match(/^([\u4e00-\u9fa5A-Za-z0-9/（）()·]{2,20})\s*[:：]?\s*((?:¥|￥|\$|€|£)?\d[\d,.]*(?:%|万|元|件|单)?)$/u);
    if (m && !seenMetric.has(m[1])) {
      seenMetric.add(m[1]);
      metrics.push({ label: m[1], value: m[2] });
    }
  }
  const hasNext = Boolean([...document.querySelectorAll('button,li,[role="button"]')].find(el =>
    visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
    /下一页|next/iu.test(compactText(el) || el.getAttribute('aria-label') || '')
  ));
  const loading = Boolean(document.querySelector("[aria-busy='true'],[data-testid='beast-core-loading'],[class*='SPN_spinning_']"));
  return { ok: true, href: location.href, rows, metrics: metrics.slice(0, 30), hasNext, loading };
}

function clickOrderTabByPattern(patternSource) {
  const re = new RegExp(patternSource, 'u');
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const candidates = [...document.querySelectorAll('[role="tab"], [class*="tab" i], button, a, div, span')]
    .filter(el => visible(el) && re.test(compactText(el)));
  const target = candidates.find(el => !candidates.some(other => other !== el && el.contains(other)));
  if (!target) return { clicked: false, matched: null };
  const isActive = target.getAttribute('aria-selected') === 'true' ||
    /active|selected|checked/iu.test(String(target.className || '')) ||
    target.parentElement?.getAttribute?.('aria-selected') === 'true';
  if (!isActive) {
    target.click();
    return { clicked: true, matched: compactText(target) };
  }
  return { clicked: false, matched: compactText(target), alreadyActive: true };
}

function clickNextOrderPage() {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const next = [...document.querySelectorAll('button,li,[role="button"],a')].find(el =>
    visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
    !/disabled/iu.test(String(el.className || '')) &&
    (/下一页|next/iu.test(compactText(el) || el.getAttribute('aria-label') || '') ||
      el.matches('[data-testid*="next" i],[class*="next" i]'))
  );
  if (!next) return false;
  next.click();
  return true;
}

async function readPageRows(api, tabId, url, signal, maxWaitMs = 12_000, { selectAllOrderTabs = false } = {}) {
  signal?.throwIfAborted();
  const target = new URL(url);
  const deadline = Date.now() + maxWaitMs;
  let last = { rows: [], metrics: [] };
  let tabsSelected = false;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await wait(900);
    const tab = await api.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status !== 'complete') continue;
    if (tab.pendingUrl) continue;
    const actual = new URL(tab.url);
    if (actual.origin !== target.origin || actual.pathname !== target.pathname) throw Error('经营数据页面已切换，请重新核对。');
    if (selectAllOrderTabs && !tabsSelected) {
      tabsSelected = true;
      // Step 1: click top fulfillment scope tab "全部订单" and wait for sub-tabs to re-render
      const [scopeClick] = await api.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: clickOrderTabByPattern,
        args: ['^全部订单$'],
      }).catch(() => []);
      if (scopeClick?.result?.clicked) await wait(1200);
      // Step 2: click order status tab "全部" / "全部(N)" and wait for table rows to load
      const [statusClick] = await api.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: clickOrderTabByPattern,
        args: ['^全部(?:\\s*\\(\\d+\\))?$'],
      }).catch(() => []);
      if (statusClick?.result?.clicked) await wait(1200);
    }
    const [reply] = await api.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: extractGenericPageData,
    }).catch(() => []);
    if (reply?.result?.ok) {
      last = reply.result;
      if (!reply.result.loading && (reply.result.rows.length > 0 || reply.result.metrics.length > 0)) {
        return reply.result;
      }
    }
  }
  return last;
}

function extractTemuHomeMetrics() {
  const body = String(document.body?.innerText || document.body?.textContent || '')
    .normalize('NFKC')
    .replace(/\r/gu, '\n');
  const flat = body.replace(/\s+/gu, ' ').trim();
  const metrics = [];
  const seen = new Set();
  const push = (label, value) => {
    if (!label || !value || seen.has(label)) return;
    seen.add(label);
    metrics.push({ label, value: String(value).trim() });
  };
  const statDate = /昨日流量\s*统计日期\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/u.exec(flat)?.[1];
  if (statDate) push('昨日流量统计日期', statDate);

  const knownLabels = [
    '待发货', '已售罄', '低库存预警', '售罄影响交易额占比', '库存可售天数', '在售商品数',
    '今日销量', '近7日销量', '近30日销量', '近90天品质售后率',
    '商品访客数', '商品浏览量', '商品加购人数', '商品收藏人数', '商详支付买家数', '全部支付买家数',
    '退货退款待处理', '取消订单待处理', '售后健康分数', '售罄健康分数', '无法报名活动商品数',
  ];
  for (const label of knownLabels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const m = new RegExp(`${escaped}\\s+((?:¥|￥|\\$|€|£)?\\d[\\d,.]*%?)`, 'u').exec(flat);
    if (m) {
      const displayLabel = ['商品访客数', '商品浏览量', '商品加购人数', '商品收藏人数', '商详支付买家数', '全部支付买家数'].includes(label)
        ? `昨日${label}`
        : label;
      push(displayLabel, m[1]);
    }
  }
  const loading = Boolean(document.querySelector("[aria-busy='true'],[data-testid='beast-core-loading'],[class*='SPN_spinning_']"));
  return { ok: true, href: location.href, metrics, loading };
}

export function extractFluxAnalysisRows() {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const parseMetricNum = (cellText) => {
    const s = compactText(cellText).split(/较前/u)[0].trim();
    if (!s || s === '-' || s === '--') return null;
    const m = s.match(/(\d[\d,]*(?:\.\d+)?)/u);
    if (!m) return null;
    const n = Number(m[1].replaceAll(',', ''));
    return Number.isFinite(n) ? n : null;
  };
  const parsePct = (cellText) => {
    const s = compactText(cellText).split(/较前/u)[0].trim();
    if (!s || s === '-' || s === '--') return null;
    const m = s.match(/(\d+(?:\.\d+)?)%/u);
    return m ? Number(m[1]) : null;
  };
  const tables = [...document.querySelectorAll('table')].filter(visible);
  // Find the main product traffic table (largest tbody with SPU ID rows)
  let bodyRows = [];
  for (const table of tables) {
    const trs = [...table.querySelectorAll('tbody tr')].filter(visible);
    if (trs.some(tr => /SPU\s*ID/iu.test(tr.innerText || ''))) {
      bodyRows = trs;
      break;
    }
  }
  const items = [];
  for (const tr of bodyRows) {
    const cells = [...tr.children];
    if (cells.length < 10) continue;
    // Cell 0 may be checkbox; locate the cell containing "SPU ID"
    const infoIdx = cells.findIndex(c => /SPU\s*ID/iu.test(c.innerText || ''));
    if (infoIdx < 0) continue;
    const info = compactText(cells[infoIdx]);
    const spuId = /SPU\s*ID\s*[:：]\s*([1-9]\d{4,23})/iu.exec(info)?.[1] || '';
    const skcId = /SKC\s*ID\s*[:：]\s*([1-9]\d{4,23})/iu.exec(info)?.[1] || '';
    const skuId = /SKU\s*ID\s*[:：]\s*([1-9]\d{4,23})/iu.exec(info)?.[1] || '';
    if (!spuId && !skcId && !skuId) continue;
    const site = /经营站点\s*[:：]\s*([^\s]+)/u.exec(info)?.[1]?.replace(/站点?$/u, '') || '';
    const title = info.split(/类目\s*[:：]|SPU\s*ID/iu)[0].trim().slice(0, 160);
    const activityTags = [];
    for (const tag of ['大促进阶', '限时秒杀', '官方大促', '流量长期加速中', '限时活动', '秒杀']) {
      if (info.includes(tag)) activityTags.push(tag);
    }
    const base = infoIdx + 1;
    const cell = (offset) => cells[base + offset];
    const impressions = parseMetricNum(cell(0));
    const clicks = parseMetricNum(cell(1));
    const visitors = parseMetricNum(cell(2));
    const pageViews = parseMetricNum(cell(3));
    const addToCart = parseMetricNum(cell(4));
    const favorites = parseMetricNum(cell(5));
    const orders = parseMetricNum(cell(6));
    const paidUnits = parseMetricNum(cell(7));
    const buyers = parseMetricNum(cell(8));
    const detailBuyers = parseMetricNum(cell(9));
    const detailConvPct = parsePct(cell(10));
    const impOrderConvPct = parsePct(cell(11));
    const ctrPct = parsePct(cell(12));
    const clickOrderConvPct = parsePct(cell(13));
    const searchImpressions = parseMetricNum(cell(14));
    const searchClicks = parseMetricNum(cell(15));
    const searchOrders = parseMetricNum(cell(16));
    const searchUnits = parseMetricNum(cell(17));
    const recImpressions = parseMetricNum(cell(18));
    const recClicks = parseMetricNum(cell(19));
    const recOrders = parseMetricNum(cell(20));
    const recUnits = parseMetricNum(cell(21));
    const optimizationHint = cell(22) ? compactText(cell(22)).slice(0, 120) : '';
    items.push({
      spuId,
      ...(skcId && { skcId }),
      ...(skuId && { skuId }),
      title,
      site,
      activityTags,
      impressions,
      clicks,
      visitors,
      pageViews,
      addToCart,
      favorites,
      orders,
      paidUnits,
      buyers,
      detailBuyers,
      ...(detailConvPct != null && { detailConvPct }),
      ...(impOrderConvPct != null && { impOrderConvPct }),
      ...(ctrPct != null && { ctrPct }),
      ...(clickOrderConvPct != null && { clickOrderConvPct }),
      searchImpressions,
      searchClicks,
      searchOrders,
      searchUnits,
      recImpressions,
      recClicks,
      recOrders,
      recUnits,
      ...(optimizationHint && { optimizationHint }),
    });
  }
  const pagerEl = [...document.querySelectorAll('[class*="PGT_"]')].filter(visible)[0];
  const pagerText = pagerEl ? compactText(pagerEl) : '';
  const totalCount = Number(/共有?\s*([\d,]+)\s*条/u.exec(pagerText)?.[1]?.replaceAll(',', '') || 0);
  const nextBtn = pagerEl ? [...pagerEl.querySelectorAll('li,button,[role="button"]')].find(el =>
    visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
    !/disabled/iu.test(String(el.className || '')) &&
    (/next/iu.test(String(el.className || '') + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('aria-label') || '')) ||
      /下一页/u.test(compactText(el)))
  ) : null;
  const activePage = Number(pagerEl?.querySelector('[class*="active" i],[aria-current="page"]')?.innerText?.trim() || 1);
  const loading = Boolean([...document.querySelectorAll("[aria-busy='true'],[data-testid='beast-core-loading'],[class*='SPN_spinning_'],[class*='SPN_mask']")].find(visible));
  const firstSpu = items[0]?.spuId || '';
  const detail = [...document.querySelectorAll('[class*="flux-analysis_dividerCnt"]')].find(visible);
  const range = compactText(detail?.querySelector('[class*="TAB_tabItem_"][class*="TAB_active_"],[role="tab"][aria-selected="true"]'));
  const networkError = /network\s*error|网络异常|网络错误|加载失败/iu.test(document.body.innerText);
  const pageSize = Number(pagerEl?.querySelector('input')?.value || 0);
  const confirmedEmpty = !items.length && !networkError && !loading &&
    (/共有?\s*0\s*条/u.test(pagerText) || tables.some(t => /暂无数据|暂无商品/u.test(compactText(t))));
  const periods = [...new Set(bodyRows.flatMap(tr =>
    [...compactText(tr).matchAll(/较前\s*([17])\s*日/gu)].map(m => '近' + m[1] + '日')))];
  const signature = JSON.stringify([periods, totalCount, items.map(i => [i.spuId, i.skcId, i.impressions, i.clicks])]);
  return { ok: true, items, totalCount, activePage, hasNext: Boolean(nextBtn), firstSpu, loading,
    periods, range, pageSize, networkError, confirmedEmpty, signature };
}

export function clickFluxTimeRange(labelText) {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  // The summary and detail use independent tabs. Never fan out one click to both.
  const tabs = [...document.querySelectorAll('[class*="flux-analysis_dividerCnt"] [class*="TAB_tabItem_"],[class*="flux-analysis_dividerCnt"] [role="tab"]')]
    .filter(el => visible(el) && compactText(el) === labelText);
  if (tabs.length !== 1) return { found: tabs.length, clicked: 0 };
  const tab = tabs[0];
  const selected = /TAB_active_/u.test(tab.className) || tab.getAttribute('aria-selected') === 'true';
  if (!selected) tab.click();
  return { found: 1, clicked: Number(!selected) };
}

function openFluxPageSizeDropdown() {
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const pagerSel = [...document.querySelectorAll('[class*="PGT_"] input[data-testid="beast-core-select-htmlInput"]')].find(visible);
  if (!pagerSel) return { found: false };
  if (String(pagerSel.value || '').trim() === '100') return { found: true, already100: true };
  pagerSel.click();
  return { found: true, already100: false, current: pagerSel.value };
}

function pickVisibleListboxOption(targetText) {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const opt = [...document.querySelectorAll('ul[role="listbox"] li[role="option"]')].find(el => visible(el) && compactText(el) === targetText);
  if (!opt) return false;
  opt.click();
  return true;
}

function openFluxIdTypeDropdown(desiredType) {
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const idSel = [...document.querySelectorAll('input[data-testid="beast-core-select-htmlInput"]')].find(el => visible(el) && /^(SPU|SKC|SKU)$/iu.test(String(el.value || '').trim()));
  if (!idSel) return { found: false };
  if (String(idSel.value || '').trim().toUpperCase() === desiredType) return { found: true, alreadyMatched: true };
  idSel.click();
  return { found: true, alreadyMatched: false };
}

function fillAndQueryFluxIds(idsCsv) {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const input = [...document.querySelectorAll('input[data-testid="beast-core-input-htmlInput"], input[placeholder*="多个查询"]')].find(el =>
    visible(el) && /多个查询|逗号|空格/u.test(el.placeholder || '')
  );
  const queryBtn = [...document.querySelectorAll('button')].find(el => visible(el) && compactText(el) === '查询');
  if (!input || !queryBtn) return { ok: false };
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  input.focus();
  setter.call(input, idsCsv);
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: idsCsv, inputType: 'insertText' }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  queryBtn.click();
  return { ok: true };
}

function clickFluxNextPageBtn(targetPageNum) {
  const compactText = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node && node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const pagerEl = [...document.querySelectorAll('[class*="PGT_"]')].filter(visible)[0];
  if (!pagerEl) return false;
  if (Number.isInteger(targetPageNum) && targetPageNum > 1) {
    const exactNum = [...pagerEl.querySelectorAll('li,button,a')].find(el =>
      visible(el) && compactText(el) === String(targetPageNum) && !/active/iu.test(String(el.className || ''))
    );
    if (exactNum) {
      exactNum.click();
      return true;
    }
  }
  const nextBtn = [...pagerEl.querySelectorAll('li,button,[role="button"]')].find(el =>
    visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
    !/disabled/iu.test(String(el.className || '')) &&
    (/next/iu.test(String(el.className || '') + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('aria-label') || '')) ||
      /下一页/u.test(compactText(el)))
  );
  if (!nextBtn) return false;
  nextBtn.click();
  return true;
}

async function fluxAction(api, tabId, signal, func, ...args) {
  signal?.throwIfAborted();
  const [frame] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args });
  return frame?.result;
}

export async function waitForFluxTableReady(api, tabId, signal, {
  maxWaitMs = 20000, label, page, prior, size, pause = wait,
} = {}) {
  const deadline = Date.now() + maxWaitMs;
  let stable, sawLoading = false;
  while (Date.now() < deadline) {
    await pause(750);
    const data = await fluxAction(api, tabId, signal, extractFluxAnalysisRows);
    if (data?.networkError) throw Error('商品明细网络错误');
    if (data?.loading) sawLoading = true;
    if (!data?.ok || data.loading || data.periods?.some(period => period !== data.range) || !data.range || (label && data.range !== label) ||
        (page && data.activePage !== page) || (size && data.pageSize !== size) ||
        (!data.items.length && !data.confirmedEmpty) ||
        (prior && prior.signature === data.signature && (!sawLoading || page > 1 || prior.range !== data.range) && !data.confirmedEmpty)) {
      stable = undefined;
      continue;
    }
    const key = JSON.stringify([data.range, data.activePage, data.pageSize, data.signature]);
    if (stable === key) return data;
    stable = key;
  }
  throw Error('未核实商品明细的日期或分页数据');
}

export async function verifyOperationsShop(api, tabId, origin, shopName, signal) {
  signal?.throwIfAborted();
  const tab = await api.tabs.get(tabId);
  if (tab.status !== 'complete' || tab.pendingUrl || new URL(tab.url).origin !== origin)
    throw Error('经营数据区域发生变化，已停止同步');
  const result = await fluxAction(api, tabId, signal, inspectHostedSellerPage, 'temu',
    { identityOnly: true, preferSellerHeader: true, expectedUrl: tab.url });
  const key = name => String(name || '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (result?.status !== 'ready' || !shopName || key(result.name) !== key(shopName))
    throw Error('经营数据店铺未核实，已停止同步');
}

async function collectFluxWindow(api, tabId, label, signal, maxPages, onPage) {
  const act = (fn, ...args) => fluxAction(api, tabId, signal, fn, ...args);
  const ready = opts => waitForFluxTableReady(api, tabId, signal, opts);
  const prior = await ready({});
  if (prior.range !== label) await wait(1200);
  const change = prior.range === label ? { found: 1, clicked: false } : await act(clickFluxTimeRange, label);
  if (change?.found !== 1) throw Error('未找到商品明细日期');
  let data = change.clicked ? await ready({ label, page: 1, prior }) : prior;
  if (data.range !== label || data.activePage !== 1) throw Error('商品明细日期或起始页不符');
  if (data.confirmedEmpty) return [];
  if (data.pageSize !== 100 && data.totalCount > data.items.length) {
    await wait(1000);
    const sizeOpen = await act(openFluxPageSizeDropdown);
    if (sizeOpen?.found && !sizeOpen.already100) {
      await wait(650);
      if (!await act(pickVisibleListboxOption, '100')) throw Error('未核实商品明细分页选项');
      data = await ready({ label, page: 1, size: 100, prior: data });
    }
  }
  const result = new Map();
  for (let index = 1; index <= maxPages; index++) {
    for (const item of data.items) {
      const key = JSON.stringify([item.site, item.spuId, item.skcId, item.skuId]);
      result.set(key, item);
    }
    await onPage?.(index, result.size);
    if (!data.hasNext && data.totalCount <= result.size) break;
    if (index === maxPages) throw Error('商品明细未读完');
    await wait(650);
    if (!await act(clickFluxNextPageBtn, index + 1)) throw Error('商品明细翻页失败');
    data = await ready({ label, page: index + 1, prior: data });
    if (!data.items.length) throw Error('商品明细翻页未返回新数据');
  }
  return [...result.values()];
}

export async function uploadTrafficWindows({ header, traffic1d, traffic7d, uploadOpsData, signal }) {
  const saved = {};
  // Keep each period well below the 2 MiB worker request limit.
  for (const [key, rows] of Object.entries({ traffic1d, traffic7d })) {
    if (!rows.length) continue;
    const field = key === 'traffic1d' ? 'savedTraffic1d' : 'savedTraffic7d';
    let written = 0;
    for (let offset = 0; offset < rows.length; offset += 400) {
      signal?.throwIfAborted();
      const part = rows.slice(offset, offset + 400);
      const reply = await uploadOpsData({ ...header, [key]: part, moreParts: true }, { signal });
      if (!reply?.saved || reply.shopName !== header.shopName || !Number.isSafeInteger(reply[field]) ||
          reply[field] < 0 || reply[field] > part.length) throw Error('流量写入回执未核实');
      written += reply[field];
    }
    saved[field] = written;
  }
  return saved;
}

// Only retry read-only navigation. Never use the redirectUrl as the next destination.
export function createOperationsNavigator({ api, tab, shopName, signal, reportProgress, recoverAuthorizedTemuLogin, catalogShopId }) {
  const restored = new Set();
  const checkHome = async (live, origin) => {
    if (live.windowId !== tab.windowId || new URL(live.url).origin !== origin)
      throw Error('经营数据区域发生变化，已停止同步');
    if (catalogShopId && origin !== TEMU_REGION_ORIGINS.global && !restored.has(origin)) {
      const view = await fluxAction(api, tab.id, signal, inspectHostedSellerPage, 'temu',
        { identityOnly: true, preferSellerHeader: true, includeTemuShopId: true, expectedUrl: live.url });
      if (view?.status !== 'ready') return false;
      if (view.name !== shopName) {
        restored.add(origin);
        await reportProgress?.({ step: '正在切换到本次同步的 Temu 店铺', tabId: tab.id });
        await restoreTemuShop(api, { tab: live, name: view.name }, { shopId: catalogShopId, shopName }, signal);
      } else if (view.shopId && view.shopId !== catalogShopId) throw Error('经营数据店铺未核实，已停止同步');
    }
    return true;
  };
  const attempted = new Set();
  return async targetUrl => {
    const target = new URL(targetUrl);
    const region = Object.keys(TEMU_REGION_ORIGINS).find(key => temuRegionOrigin(key) === target.origin);
    if (!region) throw Error('未核实经营页面区域');
    signal?.throwIfAborted();
    await api.tabs.update(tab.id, { url: targetUrl });
    let deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      // tabs.update can resolve before Chrome starts the seller redirect.
      await wait(500);
      signal?.throwIfAborted();
      const live = await api.tabs.get(tab.id);
      if (live.windowId !== tab.windowId) throw Error('经营数据标签页已切换');
      if (live.status === 'complete' && !live.pendingUrl) {
        if (isTemuAuthentication(live.url, region)) {
          if (attempted.has(region)) throw Error('Temu 区域登录未恢复，请在官方页面核对登录状态。');
          attempted.add(region);
          await reportProgress?.({ step: '正在恢复 Temu 区域登录', tabId: tab.id });
          const ready = await recoverAuthorizedTemuLogin?.({ sourceTabId: tab.id, operationRegion: region,
            shopName, signal, reportProgress }) ?? await loginTemuFromSource(live, { ssoOnly: true },
            { api, region, targetPath: '/', signal, reportProgress });
          signal?.throwIfAborted();
          if (ready?.id !== tab.id) throw Error('Temu 登录标签页已切换');
          await checkHome(await api.tabs.get(tab.id), target.origin);
          await verifyOperationsShop(api, tab.id, target.origin, shopName, signal);
          await api.tabs.update(tab.id, { url: targetUrl });
          deadline = Date.now() + 15_000;
        } else {
          const actual = new URL(live.url);
          if (actual.origin === target.origin && (actual.pathname === target.pathname ||
              target.pathname === '/' && ['/main', '/home', '/portal', '/portal/'].includes(actual.pathname))) {
            if (target.pathname === '/' && !await checkHome(live, target.origin)) continue;
            return;
          }
        }
      }
    }
    throw Error('店铺区域尚未就绪');
  };
}

// Order timestamps in the seller table are parsed in UTC+8. Exclude today's incomplete day.
export function orderPeriod(days, now = Date.now()) {
  if (days == null) return null;
  if (!Number.isInteger(days) || days < 1 || days > 90) throw Error('请指定近 1 至 90 个完整自然日。');
  const day = 86_400_000;
  const endExclusive = Math.floor((now + 8 * 3600000) / day) * day - 8 * 3600000;
  return { days, start: endExclusive - days * day, endExclusive };
}

export async function enrichTemuShopOperations({
  api = globalThis.chrome,
  windowId,
  inventoryTab,
  recoverAuthorizedTemuLogin,
  shopName,
  sellerUrl,
  orderRegion: explicitOrderRegion,
  cacheMode = 'auto',
  signal,
  reportProgress,
  uploadOpsData,
  ordersOnly = false, days,
}) {
  if (!shopName || (!ordersOnly && !uploadOpsData)) return null;
  const origin = resolveTemuSellerOrigin(sellerUrl);
  if (!await api.permissions.contains({ origins: [origin + '/*'] }).catch(() => false)) return null;
  if (explicitOrderRegion !== undefined && !Object.hasOwn(TEMU_REGION_ORIGINS, explicitOrderRegion))
    return { error: '未核实账号经营区域' };
  const orderRegion = await resolveShopOrderRegion(api, shopName, explicitOrderRegion);
  const orderOrigin = temuRegionOrigin(orderRegion);
  const hasOrderOriginPermission = orderOrigin === origin ||
    await api.permissions.contains({ origins: [orderOrigin + '/*'] }).catch(() => false);
  if (!hasOrderOriginPermission) return { error: '未获得对应区域的访问权限' };
  const effectiveOrderOrigin = orderOrigin;
  const regionLabel = { global: '全球', us: '美国', eu: '欧区' }[orderRegion] || '全球';

  const storageKey = WATERMARK_PREFIX + orderRegion + '.' + encodeURIComponent(shopName.toLowerCase());
  const storedRaw = await api.storage?.local?.get?.(storageKey).catch(() => ({})) || {};
  const storedState = storedRaw?.[storageKey] || {};
  const period = ordersOnly && orderPeriod(days);
  const watermarkMs = period ? period.start - 1 : cacheMode === 'full' ? 0 : Number(storedState.lastOrderMs || 0);
  const previousOrderedSkcs = Array.isArray(storedState.recentOrderedSkcs) ? storedState.recentOrderedSkcs : [];
  const previousOrderedSpus = Array.isArray(storedState.recentOrderedSpus) ? storedState.recentOrderedSpus : [];

  let tab;
  try {
    signal?.throwIfAborted();
    let catalogShopId;
    if (inventoryTab) {
      const live = await api.tabs.get(inventoryTab.id);
      const url = new URL(live.pendingUrl || live.url);
      if (live.windowId !== windowId || url.origin !== origin || url.pathname !== '/goods/list')
        return { error: '商品列表页已切换，未同步经营数据' };
      if (effectiveOrderOrigin !== origin && !ordersOnly) {
        const membership = await readTemuAccountShops(api, { tab: live, name: shopName }, signal);
        catalogShopId = membership?.shopId;
      }
    }
    tab = inventoryTab || await api.tabs.create({
      url: effectiveOrderOrigin + '/',
      active: true,
      ...(Number.isInteger(windowId) && { windowId }),
    });

    // 1. Regional Home overview metrics (follows configured orderRegion, e.g. EU)
    await reportProgress?.({ step: '同步经营概览、活动与销量数据', detail: `读取${regionLabel}首页经营概览`, tabId: tab.id });
    const navigate = createOperationsNavigator({ api, tab, shopName, signal, reportProgress, recoverAuthorizedTemuLogin, catalogShopId });
    const readRows = async (url, timeout, options) => {
      await navigate(url);
      return readPageRows(api, tab.id, url, signal, timeout, options);
    };
    await navigate(effectiveOrderOrigin + '/');
    const verifyRegion = () => verifyOperationsShop(api, tab.id, effectiveOrderOrigin, shopName, signal);
    let homeMetrics = [];
    const homeDeadline = Date.now() + 10_000;
    while (!ordersOnly && Date.now() < homeDeadline) {
      signal?.throwIfAborted();
      await wait(900);
      if (isTemuAuthentication((await api.tabs.get(tab.id)).url, orderRegion)) {
        await navigate(effectiveOrderOrigin + '/');
        continue;
      }
      const [homeReply] = await api.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: extractTemuHomeMetrics,
      }).catch(() => []);
      if (homeReply?.result?.ok) {
        homeMetrics = homeReply.result.metrics || [];
        const hasHydratedVal = homeMetrics.some(m => !/^0(?:\.00)?%?$/u.test(String(m.value || '')));
        if (!homeReply.result.loading && homeMetrics.length >= 10 && hasHydratedVal) break;
      }
    }

    await verifyRegion();
    // 2. Regional Orders FIRST (so we know which SKCs/SPUs have recent orders for targeted traffic lookup)
    await reportProgress?.({ step: '同步经营概览、活动与销量数据', detail: `${cacheMode === 'full' ? '全量' : '增量'}读取${regionLabel}订单（全部）`, tabId: tab.id });
    const ordersPageUrl = effectiveOrderOrigin + '/mmsos/orders.html?queryType=0&sortType=1';
    let orderRaw = await readRows(ordersPageUrl, 12_000, { selectAllOrderTabs: true });
    if (!orderRaw.rows?.length)
      orderRaw = await readRows(effectiveOrderOrigin + '/mmsos/order-list.html', 9_000, { selectAllOrderTabs: true });
    const allOrderRows = [...(orderRaw.rows || [])];
    let pageCount = 1;
    while (orderRaw?.hasNext && pageCount < 8) {
      const prelim = parseOrderTableRows(allOrderRows, watermarkMs);
      if (prelim.reachedWatermark) break;
      const [moved] = await api.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: clickNextOrderPage,
      }).catch(() => []);
      if (!moved?.result) break;
      await wait(1400);
      const [nextReply] = await api.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: extractGenericPageData,
      }).catch(() => []);
      if (!nextReply?.result?.rows?.length) break;
      allOrderRows.push(...nextReply.result.rows);
      orderRaw = nextReply.result;
      pageCount += 1;
    }
    await verifyRegion();
    const { orders, maxOrderMs, reachedWatermark } = parseOrderTableRows(allOrderRows, watermarkMs);
    // A read-only relay query must not advance the workbench sync watermark.
    if (ordersOnly) {
      signal?.throwIfAborted();
      if (period && (orders.some(order => order.orderedAtMs) || reachedWatermark)) {
        const partial = Boolean((orderRaw.hasNext && !reachedWatermark) || orders.length >= 1500 ||
          orders.some(order => !order.orderedAtMs));
        return { shopName, orderRegion, pages: pageCount, period, partial,
          orders: orders.filter(order => order.orderedAtMs >= period.start && order.orderedAtMs < period.endExclusive) };
      }
      if (!orders.length) return { error: '未读取到可核实的订单，请核对订单区域和页面状态。' };
      return { shopName, orderRegion, orders, pages: pageCount, hasMore: Boolean(orderRaw.hasNext || orders.length >= 1500) };
    }
    const orderedSkcs = [...new Set([...orders.map(o => o.skcId).filter(Boolean), ...previousOrderedSkcs])].slice(0, 20);
    const orderedSpus = [...new Set([...orders.map(o => o.spuId).filter(Boolean), ...previousOrderedSpus])].slice(0, 20);

    // 3. Marketing Activity Log (global origin where campaigns live)
    await reportProgress?.({ step: '同步经营概览、活动与销量数据', detail: '读取商品活动报名记录', tabId: tab.id });
    const actData = await readRows(origin + '/activity/marketing-activity/log', 11_000);
    if (actData.rows?.length) await verifyOperationsShop(api, tab.id, origin, shopName, signal);
    const activities = parseActivityTableRows(actData.rows);

    // 4. Regional Traffic Analysis: prefer 100/page, verify all pages, 近1日 + 近7日 + ordered product ID lookup
    await reportProgress?.({ step: '同步经营概览、活动与销量数据', detail: `读取${regionLabel}近1日商品流量（每页100条）`, tabId: tab.id });
    const trafficIssues = [];
    async function readWindow(label, reset) {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        if (attempt) await wait(4000 * attempt);
        if (reset || attempt) await navigate(effectiveOrderOrigin + '/main/flux-analysis');
        try {
          const rows = await collectFluxWindow(api, tab.id, label, signal, 200, async (page, count) => {
            await verifyRegion();
            await reportProgress?.({ step: '读取商品明细', detail: label + '第' + page + '页，已读取' + count + '条', tabId: tab.id });
          });
          if (!rows.length && !attempt) throw Error('正在复核空的商品明细');
          return rows;
        } catch {
          signal?.throwIfAborted();
          if (attempt === 2) trafficIssues.push(label);
          else await reportProgress?.({ step: '等待商品明细恢复', detail: label + '数据未就绪，稍后重新读取', tabId: tab.id });
        }
      }
      return [];
    }
    const traffic1d = await readWindow('近1日', true);
    await reportProgress?.({ step: '同步经营概览、活动与销量数据', detail: '读取近7日商品流量', tabId: tab.id });
    const traffic7d = await readWindow('近7日', trafficIssues.length > 0);

    // 5. Targeted lookup in 商品ID查询 for recently ordered SKCs (or SPUs) across 近7日 & 近1日
    const orderedTraffic = [];
    const trafficOrderedSpus = traffic7d.filter(r => (r.orders || 0) > 0 || (r.paidUnits || 0) > 0).map(r => r.spuId).filter(Boolean);
    const mergedOrderedSpus = [...new Set([...orderedSpus, ...trafficOrderedSpus])].slice(0, 20);
    const lookupIds = orderedSkcs.length ? orderedSkcs : mergedOrderedSpus;
    const lookupType = orderedSkcs.length ? 'SKC' : 'SPU';
    if (lookupIds.length && traffic7d.length) {
      try {
      await reportProgress?.({ step: '同步经营概览、活动与销量数据', detail: `定向检索 ${lookupIds.length} 个近期出单商品流量`, tabId: tab.id });
      const [idOpen] = await api.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: openFluxIdTypeDropdown,
        args: [lookupType],
      }).catch(() => []);
      if (!idOpen?.result?.found) throw Error('商品查询方式未就绪');
      if (!idOpen.result.alreadyMatched) {
        await wait(450);
        await api.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          func: pickVisibleListboxOption,
          args: [lookupType],
        }).catch(() => []);
        await wait(400);
      }
      const beforeLookup = await waitForFluxTableReady(api, tab.id, signal, { label: '近7日' });
      const [queried] = await api.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: fillAndQueryFluxIds,
        args: [lookupIds.join(',')],
      }).catch(() => []);
      if (!queried?.result?.ok) throw Error('商品查询未执行');
      const verifyIds = data => {
        if (data.items.some(item => !lookupIds.includes(lookupType === 'SKC' ? item.skcId : item.spuId)))
          throw Error('查询结果与指定商品不符');
      };
      {
        await wait(1300);
        const ord7d = await waitForFluxTableReady(api, tab.id, signal, { label: '近7日', page: 1, prior: beforeLookup });
        verifyIds(ord7d);
        for (const item of ord7d.items || []) orderedTraffic.push({ ...item, window: '7d', isOrderedLookup: true });
        await api.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          func: clickFluxTimeRange,
          args: ['近1日'],
        }).catch(() => []);
        await wait(1200);
        const ord1d = await waitForFluxTableReady(api, tab.id, signal, { label: '近1日', page: 1, prior: ord7d });
        verifyIds(ord1d);
        for (const item of ord1d.items || []) orderedTraffic.push({ ...item, window: '1d', isOrderedLookup: true });
      }
      } catch {
        signal?.throwIfAborted();
        trafficIssues.push('定向检索');
      }
    }

    await verifyRegion();
    // A seven-day sample is never evidence of thirty days of inactivity.
    const observedAt = Date.now();
    const header = { shopName, origin: effectiveOrderOrigin, orderRegion, observedAt, incremental: cacheMode !== 'full' };
    const saved = await uploadTrafficWindows({ header, traffic1d, traffic7d, uploadOpsData, signal });
    if (traffic1d.length && saved.savedTraffic1d !== traffic1d.length) trafficIssues.push('近1日写入数');
    if (traffic7d.length && saved.savedTraffic7d !== traffic7d.length) trafficIssues.push('近7日写入数');
    await uploadOpsData({ ...header, orders, activities, performance: [], orderedTraffic,
      dailyMetrics: homeMetrics, finishTraffic: Boolean(traffic1d.length || traffic7d.length) }, { signal });

    if (api.storage?.local?.set) {
      await api.storage.local.set({
        [storageKey]: {
          lastOrderMs: Math.max(maxOrderMs, watermarkMs),
          syncedAt: observedAt,
          recentOrderedSkcs: orderedSkcs,
          recentOrderedSpus: orderedSpus,
        },
      }).catch(() => {});
    }

    return {
      origin: effectiveOrderOrigin,
      orderRegion,
      orderCount: orders.length,
      activityCount: activities.length,
      ...(trafficIssues.length && { error: trafficIssues.join("、") + "流量未核实" }),
      performanceCount: traffic7d.length,
      ...saved,
      ...(!trafficIssues.includes('近1日') && { traffic1dCount: traffic1d.length }),
      ...(!trafficIssues.includes('近7日') && { traffic7dCount: traffic7d.length }),
      orderedTrafficCount: orderedTraffic.length,
      metricCount: homeMetrics.length,
      observedAt,
    };
  } catch (err) {
    return {
      origin: effectiveOrderOrigin,
      orderRegion,
      orderCount: 0,
      activityCount: 0,
      performanceCount: 0,
      metricCount: 0,
      error: String(err?.message || err || 'ops-enrichment-failed').slice(0, 160),
    };
  } finally {
    if (inventoryTab && tab) {
      // The seller lease handles /goods/list. Only close our own follow-up pages here.
      const live = await api.tabs.get(tab.id).catch(() => null);
      if (live && live.windowId === windowId) {
        const url = new URL(live.pendingUrl || live.url);
        if ([origin, effectiveOrderOrigin].includes(url.origin) &&
            ['/', '/main', '/home', '/portal', '/portal/', '/activity/marketing-activity/log',
              '/mmsos/order-list.html', '/mmsos/orders.html', '/main/flux-analysis'].includes(url.pathname))
          await api.tabs.remove(tab.id).catch(() => {});
      }
    } else if (tab?.id != null) await api.tabs.remove(tab.id).catch(() => {});
  }
}
