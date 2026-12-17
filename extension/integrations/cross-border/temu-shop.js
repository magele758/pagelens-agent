import { sellerPageWait, tabLoading } from '../../lib/seller-page-wait.js';
import { inspectHostedSellerPage, isHostedLoginUrl } from '../../flows/temu/hosted/sessions.js';
import { isTemuCategoryPage } from '../../flows/temu/product-listing/stage1.js';
import { waitForTemu } from '../../flows/temu/workflow-tab.js';

export const temuCategoryUrl = 'https://agentseller.temu.com/goods/create/category';

export const normalizeShopName = value =>
  typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';

export const isVerifiedTemuShop = name =>
  Boolean(name && name !== '当前登录的 Temu 店铺');

export async function confirmTemuPageShop(live, shopName, signal, api, { mallId } = {}) {
  const waiting = sellerPageWait();
  do {
    signal?.throwIfAborted();
    const page = await api.tabs.get(live.id);
    if (page.url !== live.url || (page.pendingUrl && page.pendingUrl !== live.url)) return false;
    if (tabLoading(page)) {
      if (!waiting(true)) return false;
      await waitForTemu(signal, 250);
      continue;
    }
    const [reply] = await api.scripting.executeScript({ target: { tabId: live.id, frameIds: [0] },
      func: inspectHostedSellerPage, args: ['temu', { identityOnly: true,
        ...(mallId && { expectedUrl: page.url, preferSellerHeader: true, includeTemuShopId: true }) }] });
    if (reply?.result?.status === 'ready') return normalizeShopName(reply.result.name) === normalizeShopName(shopName) &&
      (!mallId || reply.result.shopId === mallId);
    if (reply?.result?.status !== 'loading' || !waiting(false)) break;
    await waitForTemu(signal, 250);
  } while (true);
  return false;
}

export async function waitTemuCategory(tabId, signal, tabs) {
  const waiting = sellerPageWait();
  while (true) {
    signal?.throwIfAborted();
    const tab = await tabs.get(tabId);
    if (isHostedLoginUrl(tab.url, 'temu')) throw Object.assign(Error('请先登录 Temu 卖家中心。'), { code: 'login-required' });
    if (!tab.pendingUrl && isTemuCategoryPage(tab.url) && tab.status === 'complete') return tab;
    if (!tab.pendingUrl && tab.url && tab.url !== 'about:blank' && !isTemuCategoryPage(tab.url))
      throw Error('Temu 页面离开了商品类目选择。');
    if (!waiting(tabLoading(tab))) break;
    await waitForTemu(signal, 300);
  }
  throw Error('Temu 类目选择页未就绪。');
}
