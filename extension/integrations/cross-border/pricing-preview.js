import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { prepareTemuDeclarations } from '../../flows/temu/hosted/pricing/declaration.js';
import { countryName, loadPricingState, lookupProductQuote } from '../../flows/temu/hosted/pricing/store.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { onlinePricingBook } from './pricing-sheet-read.js';
import { temuCampaignMarket } from '../../flows/temu/hosted/campaigns/markets.js';
import { positiveWorkbookCny, publishedWorkbookPricing } from './published-workbook-pricing.js';

const pricingPage = 'https://agentseller.temu.com/newon/product-select';
const scopeText = (value, limit) => typeof value === 'string' && value.length <= limit &&
  Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/u.test(value);
const positiveCny = value => Number.isFinite(value) && value > 0 && /^\d+(?:\.\d{1,2})?$/u.test(String(value));

// Only the confirmed quick-pricing endpoint issues these site-specific rules.
// Never borrow a browser's cached quote or apply one style's floor to other styles.
function workbookLookup(params) {
  const { styleFloors, site, shopId, shopName, revision, executionMode, decrement } = params;
  if (!scopeText(shopId, 120) || !scopeText(shopName, 120) || !scopeText(site, 64) ||
      !scopeText(revision, 160) || !positiveCny(decrement) || !['demo', 'configured'].includes(executionMode) ||
      !Array.isArray(styleFloors) || !styleFloors.length || styleFloors.length > 2000 ||
      ['strategyFloor', 'demoFloor', 'pricingSheet', 'minimumCny', 'spuIds'].some(k => params[k] !== undefined)) return;
  const normalize = s => String(s || '').normalize('NFKC').toUpperCase().trim();
  const rules = new Map();
  for (const rule of styleFloors) {
    const key = normalize(rule?.style);
    if (!scopeText(rule?.style, 120) || !key || rules.has(key) || !(rule.floor === null || positiveCny(rule.floor))) return;
    rules.set(key, rule);
  }
  return row => {
    if (row.currency !== 'CNY' || countryName(row.country) !== countryName(site)) return null;
    const codes = [row.skcCode, ...(row.skuCodes || [])].map(normalize).filter(Boolean);
    const matches = new Set();
    for (const code of codes) {
      // Match A2 or UK-A2-123, never A20, product titles or fuzzy substrings.
      const candidates = [code];
      const prefix = code.match(/^([A-Z]{2})[-_]/u);
      if (prefix && countryName(prefix[1]) === countryName(site)) candidates.push(code.slice(3));
      for (const [key, rule] of rules) {
        if (candidates.some(v => v === key || v.startsWith(key + '-') || v.startsWith(key + '_'))) matches.add(rule);
      }
    }
    const [match] = matches;
    return matches.size === 1 && match.floor ? { ...match, country: site, currency: 'CNY' } : null;
  };
}

export async function executePricingPreview(params, context = {}, {
  api = globalThis.chrome,
  session = hostedSession,
  loadPricing = loadPricingState,
  prepare = prepareTemuDeclarations,
} = {}) {
  const { platform, shopName, site, decrement, pricingSource, pricingSheet, executionMode, demoFloor, strategyFloor, minimumCny,
    pricingShop, spuIds } = params || {};
  const styles = pricingSource === 'workbook_styles';
  const lookup = styles && workbookLookup(params);
  const published = pricingSource === 'shop_pricing';
  const batch = published ? publishedWorkbookPricing(params) : undefined;
  if (platform !== 'temu' || (shopName !== undefined && !scopeText(shopName, 120)) ||
      (site !== undefined && !scopeText(site, 64)) ||
      (decrement !== undefined && !positiveCny(decrement)) ||
      (pricingSource !== undefined && pricingSource !== 'online' && !published && !lookup) ||
      (published && (!batch || !positiveWorkbookCny(decrement) || executionMode !== 'demo' || demoFloor !== undefined ||
        strategyFloor !== undefined || batch.quotes.some(quote => !scopeText(quote.style, 120)))) ||
      (!published && (minimumCny !== undefined || spuIds !== undefined)) ||
      (demoFloor !== undefined && (executionMode !== 'demo' || !countryName(site) || !positiveCny(demoFloor))) ||
      (strategyFloor !== undefined && (executionMode !== 'configured' || demoFloor !== undefined || !countryName(site) || !positiveCny(strategyFloor))) ||
      (executionMode !== undefined && !['demo', 'configured'].includes(executionMode))) throw Error('Temu 核价参数不正确。');

  const timeout = AbortSignal.timeout(225_000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const data = { platform, ...(site && { site }), total: 0, filled: 0, abandoned: 0, skipped: 0, submitted: false };
  if (published) Object.assign(data, { pricingSource, pricingShop, snapshotId: pricingSheet.snapshotId, minimumCny,
    requestedProductIds: spuIds, confirmedProductIds: [] });
  const review = message => ({ status: 'needs_review', message, data });
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return review('浏览器助手尚未获得 Temu 店铺访问权限。');
  const book = pricingSource === 'online' ? onlinePricingBook(pricingSheet) : undefined;
  if (pricingSource === 'online' && !book) return review('未读取到可用的腾讯核价表同步记录。');
  const state = published || styles ? undefined : await loadPricing(book ? { book } : undefined);
  if (!published && !styles && !state?.book?.quotes?.length && demoFloor === undefined && strategyFloor === undefined)
    return review('未读取到核价表。请先在 Bot 同步腾讯核价表，或在浏览器助手导入 Excel。');
  if (styles) Object.assign(data, { pricingSource, revision: params.revision });
  if (state?.book?.quotes?.length) data.pricingSource = book ? 'online' : 'local';
  data.executionMode = executionMode === 'configured' && (styles || state?.options?.executionMode === 'live' || strategyFloor !== undefined) ? 'live' : 'demo';
  data.decrement = decrement ?? state?.options?.decrement ?? 1;
  if (demoFloor !== undefined) data.demoFloor = demoFloor;
  if (strategyFloor !== undefined) data.strategyFloor = strategyFloor;

  signal.throwIfAborted();
  let seller;
  try {
    seller = await openTemuTaskSession(session, { signal, keep: true, chromeApi: api, ...(published && { fresh: true }) }, context);
    const account = normalizeShopName(seller?.name);
    if (!isVerifiedTemuShop(account) || (shopName && normalizeShopName(shopName) !== account))
      return review('未能核实任务指定的 Temu 店铺。');

    data.shopName = account;
    const byProduct = published ? new Map(batch.quotes.map(quote => [quote.identity, { ...quote, country: batch.market }])) : undefined;
    const getQuote = product => {
      if (styles) return lookup(product);
      if (published) return product.currency === 'CNY' && temuCampaignMarket(product.country) === batch.market
        ? byProduct.get(product.productId) ?? null : null;
      const fallbackFloor = demoFloor ?? strategyFloor;
      return lookupProductQuote(state, product) ??
        (fallbackFloor !== undefined && product.currency === 'CNY' && countryName(product.country) === countryName(site)
          ? { country: product.country, currency: 'CNY', floor: fallbackFloor, floorSource: demoFloor !== undefined ? 'demo' : 'strategy' } : null);
    };
    const result = await prepare({
      api,
      signal,
      expectedShop: account,
      ...(styles && /^[1-9]\d{0,31}$/u.test(params.shopId) && !/^99\d{13}$/u.test(params.shopId) && { expectedMallId: params.shopId }),
      windowId: seller.tab.windowId,
      site: published ? batch.market : site,
      decrement: data.decrement,
      executionMode: data.executionMode,
      approvedSubmission: data.executionMode === 'live',
      getQuote,
      ...(published && { productIds: spuIds }),
    });
    const { total, filled, abandoned = 0, skipped, submitted = false } = result;
    Object.assign(data, { total, filled, abandoned, skipped, submitted });
    if (published) {
      if (submitted || result.status === 'submission_unknown')
        return { status: 'submission_unknown', message: '本批核价未核实为预览，请检查 Temu 申报价。', data };
      const rows = result.rows || [];
      const priced = rows.filter(row => row.status === 'filled');
      if (abandoned || rows.some(row => !getQuote(row)) || priced.length !== filled || priced.some(row =>
        !positiveWorkbookCny(row.amount) || row.amount < byProduct.get(row.productId).floor))
        return review('核价回执与本次指定的商品、站点或人民币底价不一致。');
      const confirmed = new Set(rows.map(row => row.productId));
      data.confirmedProductIds = spuIds.filter(id => confirmed.has(id));
      if (priced.length) data.lowestCny = Math.min(...priced.map(row => row.amount));
    }
    if (result.rows) {
      data.rows = result.rows.map(({ status, productName, productId, skcId, country, currency, style, previous, adjusted, amount, proposed, floor, floorSource, reason }) =>
        ({ status, productName, ...(published && { productId, currency }), skcId, country, style, previous, adjusted, baseline: previous,
          baselineSource: 'original', amount, proposed, floor, floorSource, reason }));
    }
    if (result.acknowledgement) data.acknowledgement = result.acknowledgement;
    const verifiedForm = published ? result.status !== 'paused' && filled > 0 : result.drawerOpen || total > 0;
    if (result.url === pricingPage && !submitted && result.status !== 'submission_unknown' && verifiedForm) {
      data.form = { url: result.url, filledCount: filled + abandoned, drawerOpen: true };
    }
    if (result.status === 'submission_unknown') return { status: 'submission_unknown', message: result.reason, data };
    if (result.status === 'paused') return review(result.reason || 'Temu 核价表单还有项目待核对。');
    if (published && (result.status === 'empty' || data.confirmedProductIds.length !== spuIds.length))
      return review(`本批 ${spuIds.length} 款中已核对 ${data.confirmedProductIds.length} 款待确认报价，已试填 ${filled} 项。`);
    if (result.status === 'empty') return { status: 'completed', message: '当前店铺没有待卖家确认的申报价。', data };
    if (submitted) return { status: 'completed', message: `Temu 已确认提交。已调价 ${filled} 项，已放弃 ${abandoned} 项。`, data };
    if (!filled && !abandoned && skipped) return review('本批报价缺少可用的调价依据。请核对款式、站点、币种和申报底价。');
    const message = `已填写 ${filled} 项报价，已选放弃调整 ${abandoned} 项，待核对 ${skipped} 项。Temu 核价表单已保留，待提交。`;
    return skipped ? review(message) : { status: 'completed', message, data };
  } catch (error) {
    if (error.code === 'hosted-login') return review('请登录 Temu 卖家中心后重试。');
    throw error;
  } finally {
    await seller?.release();
  }
}
