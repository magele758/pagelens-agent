import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { prepareTemuDeclarations } from '../../flows/temu/hosted/pricing/declaration.js';
import { countryName, loadPricingState, lookupProductQuote } from '../../flows/temu/hosted/pricing/store.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { onlinePricingBook } from './pricing-sheet-read.js';

const pricingPage = 'https://agentseller.temu.com/newon/product-select';
const scopeText = (value, limit) => typeof value === 'string' && value.length <= limit &&
  Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/u.test(value);
const positiveCny = value => Number.isFinite(value) && value > 0 && /^\d+(?:\.\d{1,2})?$/u.test(String(value));

export async function executePricingPreview(params, context = {}, {
  api = globalThis.chrome,
  session = hostedSession,
  loadPricing = loadPricingState,
  prepare = prepareTemuDeclarations,
} = {}) {
  const { platform, shopName, site, decrement, pricingSource, pricingSheet, executionMode, demoFloor } = params || {};
  if (platform !== 'temu' || (shopName !== undefined && !scopeText(shopName, 120)) ||
      (site !== undefined && !scopeText(site, 64)) ||
      (decrement !== undefined && !positiveCny(decrement)) ||
      (pricingSource !== undefined && pricingSource !== 'online') ||
      (demoFloor !== undefined && (executionMode !== 'demo' || !countryName(site) || !positiveCny(demoFloor))) ||
      (executionMode !== undefined && !['demo', 'configured'].includes(executionMode))) throw Error('Temu 核价参数不正确。');

  const timeout = AbortSignal.timeout(225_000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const data = { platform, ...(site && { site }), total: 0, filled: 0, abandoned: 0, skipped: 0, submitted: false };
  const review = message => ({ status: 'needs_review', message, data });
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return review('浏览器助手尚未获得 Temu 店铺访问权限。');
  const book = pricingSource === 'online' ? onlinePricingBook(pricingSheet) : undefined;
  if (pricingSource === 'online' && !book) return review('未读取到可用的腾讯核价表同步记录。');
  const state = await loadPricing(book ? { book } : undefined);
  if (!state?.book?.quotes?.length && demoFloor === undefined)
    return review('未读取到核价表。请先在 Bot 同步腾讯核价表，或在浏览器助手导入 Excel。');
  if (state?.book?.quotes?.length) data.pricingSource = book ? 'online' : 'local';
  data.executionMode = executionMode === 'configured' && state?.options?.executionMode === 'live' ? 'live' : 'demo';
  data.decrement = decrement ?? state?.options?.decrement ?? 1;
  if (demoFloor !== undefined) data.demoFloor = demoFloor;

  signal.throwIfAborted();
  let seller;
  try {
    seller = await openTemuTaskSession(session, { signal, keep: true, chromeApi: api }, context);
    const account = normalizeShopName(seller?.name);
    if (!isVerifiedTemuShop(account) || (shopName && normalizeShopName(shopName) !== account))
      return review('未能核实任务指定的 Temu 店铺。');

    data.shopName = account;
    const result = await prepare({
      api,
      signal,
      expectedShop: account,
      windowId: seller.tab.windowId,
      site,
      decrement: data.decrement,
      executionMode: data.executionMode,
      approvedSubmission: data.executionMode === 'live',
      getQuote: product => lookupProductQuote(state, product) ??
        (demoFloor !== undefined && product.currency === 'CNY' && countryName(product.country) === countryName(site)
          ? { country: product.country, currency: 'CNY', floor: demoFloor, floorSource: 'demo' } : null),
    });
    const { total, filled, abandoned = 0, skipped, submitted = false } = result;
    Object.assign(data, { total, filled, abandoned, skipped, submitted });
    if (result.rows) {
      data.rows = result.rows.map(({ status, productName, skcId, country, style, previous, adjusted, amount, proposed, floor, floorSource, reason }) =>
        ({ status, productName, skcId, country, style, previous, adjusted, baseline: previous, baselineSource: 'original', amount, proposed, floor, floorSource, reason }));
    }
    if (result.acknowledgement) data.acknowledgement = result.acknowledgement;
    if (result.url === pricingPage && !submitted && result.status !== 'submission_unknown' && (result.drawerOpen || total > 0)) {
      data.form = { url: result.url, filledCount: filled + abandoned, drawerOpen: true };
    }
    if (result.status === 'submission_unknown') return { status: 'submission_unknown', message: result.reason, data };
    if (result.status === 'paused') return review(result.reason || 'Temu 核价表单还有项目待核对。');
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
