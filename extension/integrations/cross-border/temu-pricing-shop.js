import { hostedListUrl, hostedSession, inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';

function readyTemuCatalog(tab) {
  if (!Number.isInteger(tab?.id) || tab.incognito || tab.discarded || tab.pendingUrl || tab.status !== 'complete') return false;
  try {
    const page = new URL(tab.url);
    return !page.username && !page.password && page.origin + page.pathname.replace(/\/$/u, '') === hostedListUrl('temu');
  } catch { return false; }
}

export async function readCurrentTemuPricingShop(api, { windowId }, session = hostedSession) {
  const seller = await session('temu', { create: false, keep: true, chromeApi: api, windowId }).catch(() => null);
  const page = seller?.tab;
  if (!readyTemuCatalog(page)) return null;
  const read = async documentId => {
    const [reply] = await api.scripting.executeScript({
      target: { tabId: page.id, ...(documentId ? { documentIds: [documentId] } : { frameIds: [0] }) },
      world: 'ISOLATED', func: inspectHostedSellerPage,
      args: ['temu', { identityOnly: true, includeTemuShopId: true, expectedUrl: page.url }],
    }).catch(() => []);
    return reply?.frameId === 0 ? reply : undefined;
  };
  const first = await read();
  const view = first?.result;
  const shopName = normalizeShopName(view?.name);
  if (!first?.documentId || view?.status !== 'ready' || !isVerifiedTemuShop(shopName) ||
      shopName !== normalizeShopName(seller.name) || !/^[1-9]\d{0,23}$/u.test(view.shopId || '')) return null;
  const last = await read(first.documentId);
  const live = await api.tabs.get(page.id).catch(() => null);
  return last?.documentId === first.documentId && last.result?.status === 'ready' &&
    normalizeShopName(last.result.name) === shopName && last.result.shopId === view.shopId &&
    readyTemuCatalog(live) && live.url === page.url && live.windowId === page.windowId ?
    { shopId: view.shopId, shopName } : null;
}
