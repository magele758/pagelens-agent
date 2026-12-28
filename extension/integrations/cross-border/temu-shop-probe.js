import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { countryName } from '../../flows/temu/hosted/pricing/store.js';
import { createTemuListingToolCaller } from '../../flows/temu/product-listing/tool-adapter.js';
import { readCurrentSellerSite } from './temu-current-site.js';
import { confirmTemuPageShop, isVerifiedTemuShop, normalizeShopName, temuCategoryUrl, waitTemuCategory } from './temu-shop.js';

const siteCodes = new Map(Object.entries({ 全球: 'GLOBAL', 美国: 'US', 英国: 'UK', 加拿大: 'CA',
  德国: 'DE', 法国: 'FR', 意大利: 'IT', 西班牙: 'ES', 日本: 'JP', 澳大利亚: 'AU',
  菲律宾: 'PH', 马来西亚: 'MY', 新加坡: 'SG', 巴西: 'BR', 墨西哥: 'MX', 欧洲: 'EU', 欧盟: 'EU' }));

function availableSites(options) {
  if (!Array.isArray(options)) return [];
  const sites = options.flatMap(option => {
    const { id, disabled } = option || {};
    if (disabled !== false || typeof id !== 'string') return [];
    const name = normalizeShopName(id);
    if (!name || name.length > 48 || /[\u0000-\u001f\u007f]/u.test(name)) return [];
    return [{ code: siteCodes.get(countryName(name)) || name, name }];
  });
  return sites.filter(site => sites.filter(other => site.code === other.code).length === 1);
}

export async function executeTemuShopProbe(params, { signal: externalSignal, reportProgress, recoverTemuLogin, validateTemuSession } = {}, {
  api = globalThis.chrome, session = hostedSession, createCaller = createTemuListingToolCaller,
  readCurrentSite = readCurrentSellerSite,
} = {}) {
  if (params?.platform !== 'temu' || Object.keys(params).some(key => key !== 'platform')) throw Error('Temu 店铺读取参数不正确。');
  const timeout = AbortSignal.timeout(recoverTemuLogin ? 350_000 : 285_000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
  const data = { platform: 'temu', sites: [] };
  const review = message => ({ status: 'needs_review', message, data });
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return review('请允许浏览器助手读取 Temu 卖家中心。');
  // This probe only needs the seller header. Reuse an existing global seller tab
  // without navigating it. The owned category page verifies the name again twice.
  const sessionOptions = { signal, keep: true, chromeApi: api, accountOnly: true, region: 'global' };
  let seller, tab;
  try {
    await reportProgress?.({ step: '核对 Temu 店铺登录状态' });
    try {
      seller = await session('temu', sessionOptions);
    } catch (error) {
      if (!recoverTemuLogin || !['hosted-login', 'login-required'].includes(error.code)) throw error;
      const ready = await recoverTemuLogin({ signal, reportProgress, sourceTabId: error.login?.tabId });
      seller = await session('temu', { ...sessionOptions, fresh: true, windowId: ready.windowId, keepLoginTab: false });
    }
    const shopName = normalizeShopName(seller.name);
    if (!isVerifiedTemuShop(shopName)) return review('未能核实浏览器正在使用的 Temu 店铺。');
    await validateTemuSession?.({ shopName });
    const region = seller.relayRegion;
    if (region === 'eu' || region === 'us') {
      return { status: 'completed', message: '已核实区域卖家中心当前店铺，未读取全球站可选站点。',
        data: { ...data, shopName, region } };
    }
    const activeMarket = countryName(await readCurrentSite(api, seller, signal));
    tab = await api.tabs.create({ url: temuCategoryUrl, active: false, windowId: seller.tab.windowId });
    await reportProgress?.({ step: '打开 Temu 经营站点表单' });
    const page = await waitTemuCategory(tab.id, signal, api.tabs);
    if (!await confirmTemuPageShop(page, shopName, signal, api))
      return review('未能核对卖家中心与商品表单中的店铺。');
    await reportProgress?.({ step: '读取可用经营站点', tabId: page.id });
    data.shopName = shopName;
    const call = createCaller({ tabId: page.id, url: page.url, signal, api, ownedSiteProbe: true });
    const options = await call('temu_sites', { tabId: page.id });
    if (!await confirmTemuPageShop(page, shopName, signal, api)) {
      delete data.shopName;
      return review('读取经营站点时，登录店铺发生变化。');
    }
    data.sites = availableSites(options?.ok && options.sites);
    const activeMatches = activeMarket && data.sites.filter(({ name }) => countryName(name) === activeMarket);
    if (activeMatches?.length === 1) data.currentSite = activeMatches[0].code;
    return data.sites.length ? { status: 'completed', message: '已读取当前登录的 Temu 店铺和可选经营站点。', data }
      : review('已核实当前店铺，暂未读到可选经营站点。');
  } catch (error) {
    externalSignal?.throwIfAborted();
    if (error.code?.startsWith('temu-login-')) return review(error.message);
    if (['hosted-login', 'login-required'].includes(error.code)) return review('请先登录 Temu 卖家中心，再读取当前店铺。');
    return review('Temu 卖家中心暂未就绪，请重新读取店铺。');
  } finally {
    if (tab) await api.tabs.remove(tab.id).catch(() => {});
    await seller?.release().catch(() => {});
  }
}
