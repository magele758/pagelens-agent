import { hostedListUrl, hostedSession, inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';

const sellerCatalog = hostedListUrl('temu');

function isReadyCatalog(tab, api) {
  if (!Number.isInteger(tab?.id) || Boolean(tab.incognito) !== Number.isInteger(api.privateWindowId) || tab.discarded || tab.pendingUrl || tab.status !== 'complete') return false;
  try {
    const page = new URL(tab.url);
    return !page.username && !page.password && page.origin + page.pathname.replace(/\/$/u, '') === sellerCatalog;
  } catch {
    return false;
  }
}

export async function readCurrentTemuPricingShop(api, { sellerTab, signal, windowId, onFailure, create = true } = {}, session = hostedSession) {
  const fail = reason => { onFailure?.(reason); return null; };
  const live = id => api.tabs.get(id).catch(() => null);
  signal?.throwIfAborted();

  let seller;
  try {
    seller = sellerTab ? { tab: sellerTab } : await session('temu', { create, keep: true, chromeApi: api, windowId, signal });
  } catch (error) {
    signal?.throwIfAborted();
    return fail(['hosted-login', 'login-required'].includes(error?.code) ? 'seller-session' : 'catalog-unavailable');
  }
  try {
    const original = seller?.tab;
    if (!original) return fail('catalog-unavailable');
    const page = await live(original.id);
    if (!isReadyCatalog(page, api) || page.url !== original.url || page.windowId !== original.windowId) return fail('page-changed');
    const read = async documentId => {
      signal?.throwIfAborted();
      const [reply] = await api.scripting.executeScript({
        target: { tabId: page.id, ...(documentId ? { documentIds: [documentId] } : { frameIds: [0] }) },
        world: 'ISOLATED', func: inspectHostedSellerPage,
        args: ['temu', { identityOnly: true, preferSellerHeader: true, includeTemuShopId: true, expectedUrl: page.url }],
      }).catch(() => []);
      signal?.throwIfAborted();
      return reply;
    };

    const first = await read();
    const view = first?.result;
    if (!first?.documentId || !view) return fail('verify-unavailable');
    if (view.status === 'changed') return fail('page-changed');
    if (view.status === 'login') return fail('seller-session');
    const shopName = normalizeShopName(view.name);
    if (view.status !== 'ready' || !isVerifiedTemuShop(shopName) || shopName.length > 120 || /\p{Cc}/u.test(shopName))
      return fail('catalog-unavailable');
    if (seller.name && normalizeShopName(seller.name) !== shopName) return fail('identity-conflict');
    if (!view.shopId) return fail(view.identityFailure === 'selector-conflict' ? 'selector-conflict' : 'id-missing');

    const last = await read(first.documentId);
    const current = await live(page.id);
    if (last?.documentId !== first.documentId || last.result?.status !== 'ready' ||
        normalizeShopName(last.result.name) !== shopName || last.result.shopId !== view.shopId ||
        !isReadyCatalog(current, api) || current.url !== page.url || current.windowId !== page.windowId) return fail('page-changed');
    return { shopId: view.shopId, shopName };
  } finally {
    await seller?.release?.().catch(() => {});
  }
}
