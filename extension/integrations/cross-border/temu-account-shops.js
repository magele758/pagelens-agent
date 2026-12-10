import { inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { normalizeShopName } from './temu-shop.js';

function catalogTab(tab) {
  if (!Number.isInteger(tab?.id) || tab.incognito || tab.discarded || tab.pendingUrl || tab.status !== 'complete') return false;
  try {
    const url = new URL(tab.url);
    return !url.username && !url.password && /^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(url.origin) &&
      url.pathname.replace(/\/$/u, '') === '/goods/list';
  } catch { return false; }
}

// Runs only in the verified seller document. Return public shop identities, never seller user data.
export async function fetchSellerAccountShops(expectedUrl, shopName) {
  if (location.href !== expectedUrl || !/^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(location.origin) ||
      !/^\/goods\/list\/?$/u.test(location.pathname)) return null;
  const numId = value => (typeof value === 'string' || Number.isSafeInteger(value)) &&
    /^[1-9]\d{0,31}$/u.test(String(value)) ? String(value) : '';
  const name = value => typeof value === 'string' && value.length <= 120 && !/\p{Cc}/u.test(value)
    ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
  const selectedIds = () => [...new Set(document.cookie.split(';').flatMap(part => {
    const match = /^mallid=(.*)$/u.exec(part.trim());
    if (!match) return [];
    try { return [numId(decodeURIComponent(match[1]))]; } catch { return ['']; }
  }))];
  const before = selectedIds();
  if (before.length > 1 || before.includes('')) return null;
  try {
    const response = await fetch('/api/seller/auth/userInfo', {
      method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(7000),
    });
    if (!response.ok || response.redirected) return null;
    const body = await response.json();
    if (body?.success !== true || location.href !== expectedUrl || selectedIds().join(',') !== before.join(',')) return null;
    const info = body.result ?? body.data?.result ?? body.data ?? body;
    const direct = info.mallList ?? body.mallList;
    const companies = info.companyList ?? body.companyList;
    const rows = Array.isArray(direct) && direct.length ? direct : Array.isArray(companies)
      ? companies.flatMap(company => company?.malInfoList ?? company?.mallInfoList ?? []) : [];
    const shops = new Map();
    for (const row of rows) {
      const shopId = numId(row?.mallId);
      const shopName = name(row?.mallName);
      if (!shopId || !shopName) continue;
      if (shops.has(shopId) && shops.get(shopId) !== shopName) return null;
      shops.set(shopId, shopName);
    }
    const matches = [...shops].filter(([id, label]) => label === shopName && (!before.length || id === before[0]));
    return matches.length === 1 ? {
      shopId: matches[0][0],
      shops: [...shops].map(([shopId, shopName]) => ({ shopId, shopName })),
    } : null;
  } catch { return null; }
}

export async function readTemuAccountShops(api, seller, signal) {
  if (!catalogTab(seller?.tab)) return null;
  const { id, url, windowId } = seller.tab;
  const name = normalizeShopName(seller.name);
  const execute = async (func, args, documentId) => {
    signal?.throwIfAborted();
    const [reply] = await api.scripting.executeScript({ target: { tabId: id,
      ...(documentId ? { documentIds: [documentId] } : { frameIds: [0] }) },
    world: 'ISOLATED', func, args }).catch(() => []);
    signal?.throwIfAborted();
    return reply?.frameId === 0 ? reply : null;
  };
  const identity = ['temu', { identityOnly: true }];
  const matches = reply => reply?.result?.status === 'ready' && normalizeShopName(reply.result.name) === name;
  const before = await execute(inspectHostedSellerPage, identity);
  if (!before?.documentId || !matches(before)) return null;
  const data = await execute(fetchSellerAccountShops, [url, name], before.documentId);
  if (data?.documentId !== before.documentId || !data.result) return null;
  const after = await execute(inspectHostedSellerPage, identity, before.documentId);
  const live = await api.tabs.get(id).catch(() => null);
  signal?.throwIfAborted();
  return after?.documentId === before.documentId && matches(after) &&
    catalogTab(live) && live.url === url && live.windowId === windowId ? data.result : null;
}
