import { campaignMatches } from '../../flows/temu/hosted/campaigns/costs.js';
import {
  collectHostedCampaigns, prefillHostedCampaign,
} from '../../flows/temu/hosted/campaigns/platform.js';
import { linkCostRows } from '../../flows/temu/hosted/campaigns/runtime.js';
import { countryName, loadPricingState, lookupProductQuote } from '../../flows/temu/hosted/pricing/store.js';
import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { onlinePricingBook } from './pricing-sheet-read.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';

const temuOrigin = 'https://agentseller.temu.com';
const campaignRefPattern = /^[a-f0-9]{64}$/u;
const shortText = (value, length = 200) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, length) : '';
const bookSource = (book) => {
  const name = String(book.source || '').split(/[\\/]/u).at(-1);
  return /\.xlsx$/iu.test(name) ? shortText(name, 100) : '';
};
const normalizeShop = value => normalizeShopName(shortText(value, 120));
const idList = (values, pattern) => values === undefined || Array.isArray(values) && values.length > 0 && values.length <= 50 &&
  values.every(value => typeof value === 'string' && pattern.test(value));

async function campaignRef(shop, id, snapshotId, scope) {
  const key = snapshotId ? [shop, id, snapshotId] : [shop, id];
  if (scope) key.push(scope);
  const bytes = new TextEncoder().encode(JSON.stringify(key));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function campaignFormUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === temuOrigin && !url.username && !url.password &&
      /^\/activity\/marketing-activity(?:\/detail)?\/?$/u.test(url.pathname)) return url.href;
  } catch { /* Responses without a verified Temu form URL remain reviewable. */ }
}

function previewLine({ title, sourceSku, style, country, price, currency, quantity, margin }) {
  return {
    title: shortText(title),
    sourceSku: shortText(sourceSku, 100),
    style: shortText(style, 120),
    country: shortText(country, 60),
    price, currency, quantity, margin,
  };
}

export async function executeCampaignPreview(params, { signal, approved }, {
  api = globalThis.chrome,
  session = hostedSession,
  loadPricing = loadPricingState,
  link = linkCostRows,
  scan = collectHostedCampaigns,
  prefill = prefillHostedCampaign,
  now = Date.now,
} = {}) {
  const { platform, phase, shopName, campaignRef: requestedRef, minMargin = 20, pricingSource, pricingSheet,
    site, keyword, activityIds, spuIds } = params || {};
  if (platform !== 'temu' || !['scan', 'prefill'].includes(phase) ||
    !Number.isFinite(minMargin) || minMargin < 0 || minMargin >= 100 ||
    (shopName != null && (!normalizeShop(shopName) || shopName.length > 120)) ||
    (site !== undefined && (typeof site !== 'string' || site !== shortText(site, 64))) ||
    (keyword !== undefined && (typeof keyword !== 'string' || keyword !== shortText(keyword, 120))) ||
    (site !== undefined && !site) || (keyword !== undefined && !keyword) ||
    !idList(activityIds, /^[\w.-]{1,128}$/u) || !idList(spuIds, /^[1-9]\d{0,23}$/u) ||
    (requestedRef != null && (phase !== 'prefill' || !campaignRefPattern.test(requestedRef))) ||
    (pricingSource != null && pricingSource !== 'online')) {
    throw Error('活动核算参数不正确。');
  }
  if (phase === 'prefill' && approved !== true) throw Error('请先确认预填活动报名表。');
  const timeout = AbortSignal.timeout(225_000);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const data = { platform, phase, minMargin, issues: [], eligibleCampaigns: [] };
  const country = countryName(site);
  const search = normalizeShopName(keyword).toLowerCase();
  const requiredActivities = [...new Set(activityIds)].sort();
  const requiredProducts = [...new Set(spuIds)].sort();
  const scoped = country || search || requiredActivities.length || requiredProducts.length
    ? [country, search, requiredActivities, requiredProducts] : undefined;
  const matchesActivity = (campaign, id) => campaign.id === id || campaign.recordId === id;
  const meetsScope = (campaign) => (!search || normalizeShopName(campaign.name).toLowerCase().includes(search)) &&
    (!requiredActivities.length || requiredActivities.some(id => matchesActivity(campaign, id)));
  const review = (message) => ({ status: 'needs_review', message, data });
  signal.throwIfAborted();
  const onlineBook = pricingSource === 'online' ? onlinePricingBook(pricingSheet) : undefined;
  if (pricingSource === 'online' && !onlineBook) return review('没有可用于本次活动核算的腾讯核价表，请先同步。');
  const local = await loadPricing(onlineBook ? { book: onlineBook } : undefined);
  const book = onlineBook || local?.book;
  if (!book?.quotes?.length) {
    data.issues.push('请在浏览器助手的「款式核价与活动价」导入本地 Excel 并关联商品货号，然后重新核算。');
    return review('未读取到活动核价表。');
  }
  const pricing = { book, bindings: local?.bindings };
  const source = onlineBook ? '腾讯文档' : bookSource(book);
  data.book = {
    styleCount: new Set(book.quotes.map((quote) => quote.style)).size,
    quoteCount: book.quotes.length,
    ...(source && { source }),
    ...(onlineBook && { readAt: onlineBook.at }),
  };
  if (!await api.permissions.contains({ origins: [temuOrigin + '/*'] }))
    return review('浏览器助手尚未获得 Temu 店铺访问权限。');
  const seller = await session('temu', { signal, keep: true });
  let tab, keep = false;
  try {
    const account = normalizeShop(seller.name);
    data.shopName = account;
    if (!isVerifiedTemuShop(account) ||
      (shopName && normalizeShop(shopName) !== account))
      return review('未能核实任务指定的 Temu 店铺。');
    signal.throwIfAborted();
    tab = await api.tabs.create({ url: 'about:blank', active: false, windowId: seller.tab.windowId });
    const refFor = id => campaignRef(account, id, onlineBook?.snapshotId, scoped);
    const matchCampaign = async campaign => meetsScope(campaign) && (!requestedRef || await refFor(campaign.id) === requestedRef);
    const read = await scan({ platform, tabId: tab.id, signal, now: now(), expectedAccount: seller.name, matchCampaign });
    if (read.campaigns.some((item) => item.account !== seller.name))
      return review('活动目录的店铺与本轮核对的店铺不同。');
    const snapshot = await link({ ...read,
      campaigns: read.campaigns.filter(meetsScope),
      products: requiredProducts.length ? read.products.filter(row => requiredProducts.includes(String(row.id))) : read.products,
    });
    data.campaignCount = snapshot.campaigns.length;
    data.productCount = new Set(snapshot.products.map((product) => product.id)).size;
    data.issues = (snapshot.issues || []).map((issue) => shortText(issue)).filter(Boolean).slice(0, 12);
    const missingActivities = requiredActivities.some(id => !snapshot.campaigns.some(campaign => matchesActivity(campaign, id)));
    const missingProducts = requiredProducts.some(id => !snapshot.products.some(row => String(row.id) === id));
    if (missingActivities) data.issues.push('未从当前店铺核实部分指定活动，请核对 Temu 活动编号。');
    if (missingProducts) data.issues.push('未从当前店铺近七天在售商品核实部分指定商品编号。');
    const quotes = new Map(snapshot.products.map(product => [product, lookupProductQuote(pricing, product)]));
    data.unmatchedProducts = new Set(snapshot.products.filter((product) => !quotes.get(product)).map((product) => product.id)).size;
    if (data.unmatchedProducts)
      data.issues.push(`${data.unmatchedProducts} 件商品缺少作业簿款式和站点关联。`);
    const matches = campaignMatches(snapshot, (product) => {
      const quote = quotes.get(product);
      return quote && (!country || countryName(quote.country) === country) ? quote : undefined;
    }, now(), minMargin);
    const byCampaign = new Map();
    for (const item of matches) {
      const items = byCampaign.get(item.campaignId) || [];
      items.push(item);
      byCampaign.set(item.campaignId, items);
    }
    const choices = await Promise.all(snapshot.campaigns.filter((campaign) => byCampaign.has(campaign.id))
      .map(async (campaign) => ({
        campaign,
        ref: await refFor(campaign.id),
        items: byCampaign.get(campaign.id),
      })));
    data.eligibleCampaigns = choices.slice(0, 25).map(({ campaign, ref, items }) => ({
      ref,
      name: shortText(campaign.name),
      qualifyingSkuCount: items.length,
      items: items.slice(0, 8).map(previewLine),
    }));
    if (choices.length > 25) data.issues.push('本次回执展示前 25 个符合条件的活动。');
    if (!snapshot.coverage?.catalog || !snapshot.coverage?.products)
      return review('部分活动或在售商品未读全，请核对回执后重试。');
    if (missingActivities || missingProducts) return review('未核实本次指定的活动或商品范围。');
    if (!choices.length) {
      const message = '活动核算完成，当前没有可确认符合条件的规格。';
      return phase === 'scan' ? { status: 'completed', message, data } : review(message);
    }
    if (phase === 'scan') return {
      status: 'completed', message: `已核算出 ${choices.length} 个可报名活动。`, data,
    };
    const selected = requestedRef ? choices.find(({ ref }) => ref === requestedRef)
      : choices.length === 1 ? choices[0] : undefined;
    if (!selected) return review(requestedRef
      ? '复核后该活动暂不可预填，请重新核算。' : '多项活动符合条件，请选择要预填的报名表。');
    signal.throwIfAborted();
    const result = await prefill({ platform, tabId: tab.id, signal, ...selected });
    const formUrl = campaignFormUrl(result.url);
    const filledCount = result.filled?.length || 0;
    if (formUrl) {
      keep = true;
      data.form = { url: formUrl, filledCount };
      try {
        await api.tabs.update(tab.id, { active: true });
        await api.windows.update(tab.windowId, { focused: true });
      } catch { /* A valid form stays available even if the window cannot be focused. */ }
    }
    data.issues.push(...(result.issues || []).map((issue) => shortText(issue)).filter(Boolean).slice(0, 6));
    if (result.status !== 'prefilled' || !formUrl || filledCount !== selected.items.length)
      return review('活动表单还有项目待核对。');
    return { status: 'completed', message: `已预填并核对 ${filledCount} 个规格，活动尚未提交。`, data };
  } finally {
    if (tab && !keep) await api.tabs.remove(tab.id).catch(() => {});
    await seller.release();
  }
}
