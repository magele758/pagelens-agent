import { inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { waitForTemu } from '../../flows/temu/workflow-tab.js';
import { normalizeShopName } from './temu-shop.js';

function accountTab(tab, privateWindowId) {
  if (Boolean(tab?.incognito) !== (privateWindowId !== undefined) ||
      privateWindowId !== undefined && tab?.windowId !== privateWindowId) return false;
  if (!Number.isInteger(tab?.id) || tab.discarded || tab.pendingUrl || !['complete', 'loading'].includes(tab.status)) return false;
  try {
    const url = new URL(tab.url);
    return !url.username && !url.password && /^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(url.origin) &&
      ['/', '/main', '/home', '/portal', '/portal/', '/goods/list', '/goods/list/'].includes(url.pathname);
  } catch { return false; }
}

// Runs only in the verified seller document. Return public shop identities, never seller user data.
export async function fetchSellerAccountShops(expectedUrl, shopName, match) {
  if (location.href !== expectedUrl || !/^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(location.origin) ||
      !['/', '/main', '/home', '/portal', '/portal/', '/goods/list', '/goods/list/'].includes(location.pathname)) return null;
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
      method: 'POST', body: '{}', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(7000),
    });
    if (response.status === 401) return { signedOut: true };
    if (!response.ok || response.redirected) return null;
    const body = await response.json();
    if (body?.success !== true || location.href !== expectedUrl || selectedIds().join(',') !== before.join(',')) return null;
    const info = body.result ?? body.data?.result ?? body.data ?? body;
    const direct = info.mallList ?? body.mallList;
    const companies = info.companyList ?? body.companyList;
    const rows = [
      ...(Array.isArray(direct) ? direct : []),
      ...(Array.isArray(companies) ? companies.flatMap(company => company?.malInfoList ?? company?.mallInfoList ?? []) : []),
    ];
    const shops = new Map();
    for (const row of rows) {
      const shopId = numId(row?.mallId);
      const shopName = name(row?.mallName);
      if (!shopId || !shopName) continue;
      if (shops.has(shopId) && shops.get(shopId) !== shopName) return null;
      shops.set(shopId, shopName);
    }
    const matches = [...shops].filter(([id, label]) => label === shopName && (!before.length || id === before[0]));
    // maskMobile may be redacted. A prefix, suffix or masked value is never proof.
    // Compare only in this isolated document and return no phone number.
    let sameLogin = false;
    if (match && matches.length === 1 && typeof info.maskMobile === 'string') {
      const value = info.maskMobile.trim();
      const candidate = /^\+?(?:86[0-9]{11}|852[0-9]{8})$/u.test(value) ? '+' + value.replace(/^\+/u, '') :
        /^\d{11}$/u.test(value) ? '+86' + value : /^\d{8}$/u.test(value) ? '+852' + value : '';
      if (candidate) {
        const input = new TextEncoder().encode(match.salt + candidate);
        sameLogin = new Uint8Array(await crypto.subtle.digest('SHA-256', input)).join(',') === match.digest;
      }
    }
    return matches.length === 1 ? {
      ...(sameLogin && { sameLogin }),
      shopId: matches[0][0],
      shops: [...shops].map(([shopId, shopName]) => ({ shopId, shopName })),
    } : null;
  } catch { return null; }
}

export async function readTemuAccountShops(api, seller, signal, { reportSignOut = false, matchPhone, privateWindowId = api.privateWindowId } = {}) {
  if (!accountTab(seller?.tab, privateWindowId)) return null;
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
  const identity = ['temu', { identityOnly: true, preferSellerHeader: true }];
  const matches = reply => reply?.result?.status === 'ready' && normalizeShopName(reply.result.name) === name;
  const before = await execute(inspectHostedSellerPage, identity);
  if (!before?.documentId || !matches(before)) return null;
  let match = null;
  if (matchPhone) {
    const salt = crypto.randomUUID();
    const input = new TextEncoder().encode(salt + matchPhone);
    match = { salt, digest: new Uint8Array(await crypto.subtle.digest('SHA-256', input)).join(',') };
  }
  const data = await execute(fetchSellerAccountShops, [url, name, match], before.documentId);
  if (data?.documentId !== before.documentId || !data.result || (data.result.signedOut && !reportSignOut)) return null;
  const after = await execute(inspectHostedSellerPage, identity, before.documentId);
  const live = await api.tabs.get(id).catch(() => null);
  signal?.throwIfAborted();
  return after?.documentId === before.documentId && matches(after) &&
    accountTab(live, privateWindowId) && live.url === url && live.windowId === windowId ? data.result : null;
}

// Serialized into the top frame. The menu establishes names and management modes only. Never use a
// row index or a display name as a mall ID, or interact with confirmation dialogs.
export async function inspectShopMenu(expectedUrl, current, target, expectedNames) {
  if (location.href !== expectedUrl || !/^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(location.origin) ||
      !['/', '/main', '/home', '/portal', '/portal/', '/goods/list', '/goods/list/'].includes(location.pathname)) return null;
  const global = location.origin === 'https://agentseller.temu.com';
  // Account-only sessions can lease the global home when no goods list is open.
  // Regional switches still require the regional home header.
  if (target && !global && location.pathname.startsWith('/goods/')) return null;
  const visible = el => el?.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const unique = (root, part) => {
    const items = [...root.querySelectorAll('[class*="account-info_' + part + '__"]')].filter(visible);
    return items.length === 1 ? items[0] : null;
  };
  const label = el => (el?.textContent || '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const button = unique(document, 'accountInfo');
  if (!button || label(unique(button, 'mallInfo')) !== current) return null;
  const menu = () => unique(document, 'accountUserInfo');
  const opened = !menu();
  let switching = false;
  if (opened) button.click();
  try {
    for (let i = 0; i < 20; i++) {
      const root = menu();
      const list = root && unique(root, 'changeMallList');
      const rows = [...(list?.querySelectorAll('[class*="account-info_renderMallList__"] [class*="account-info_mallSection__"]') || [])].filter(visible);
      if (!rows.length) {
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      const nodes = rows.map(row => unique(row, 'mallName'));
      // In this switcher full management is the unbadged default. Read the
      // badge separately: a real shop name can itself contain “半托管”.
      const shops = nodes.map((node, index) => {
        const copy = node?.cloneNode(true);
        const badge = '[class*="account-info_semiTag__"],[class*="account-info_fullTag__"]';
        copy?.querySelectorAll(badge).forEach(tag => tag.remove());
        const row = rows[index];
        const tags = [...row.querySelectorAll(badge)].filter(visible);
        // Some layouts put the badge beside mallName instead of inside it.
        const siblings = [...row.children].filter(el => !el.contains(node) && /^(半|全)托管$/u.test(label(el)) && visible(el));
        const modes = new Set([...tags, ...siblings].map(label));
        const mode = modes.size ? [...modes][0] : '全托管';
        const managementType = modes.size > 1 ? '' : mode === '半托管' ? 'semi' : mode === '全托管' ? 'full' : '';
        return { shopName: label(copy), ...(managementType && { managementType }) };
      });
      const names = shops.map(shop => shop.shopName);
      const active = rows.filter(row => row.innerText.split(/\n/u).some(line => line.trim() === '当前登录'));
      if (location.href !== expectedUrl || label(unique(button, 'mallInfo')) !== current ||
          active.length !== 1 || names[rows.indexOf(active[0])] !== current ||
          names.length > 100 || names.some(x => !x || x.length > 120 || /\p{Cc}/u.test(x)) ||
          new Set(names).size !== names.length) return null;
      if (target) {
        if (target === current || !names.includes(target) || expectedNames?.length !== names.length ||
            !names.every(name => expectedNames.includes(name))) return null;
        switching = true;
        nodes[names.indexOf(target)].click();
      }
      return shops;
    }
    return null;
  } finally {
    if (opened && !switching && visible(button) && menu()) button.click();
  }
}

export async function readTemuShopMenu(api, seller, signal, target = '', expectedNames = []) {
  const tab = seller?.tab;
  if (!accountTab(tab)) return null;
  signal?.throwIfAborted();
  const [reply] = await api.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', func: inspectShopMenu,
    args: [tab.url, normalizeShopName(seller.name), target, expectedNames],
  });
  signal?.throwIfAborted();
  return reply?.frameId === 0 && Array.isArray(reply.result) ? reply.result : null;
}

// A newly authenticated region can default to another mall. Only switch once,
// using the target ID from the verified account or the live catalog tab.
export async function restoreTemuShop(api, seller, target, signal) {
  const fail = () => Error('经营数据店铺未核实，已停止同步');
  const name = normalizeShopName(target?.shopName);
  const tab = seller.tab;
  if (!name || !target?.shopId || !accountTab(tab)) throw fail();
  const before = await readTemuAccountShops(api, seller, signal);
  const matches = before?.shops.filter(row => row.shopName === name);
  if (matches?.length !== 1 || matches[0].shopId !== target.shopId) throw fail();
  const names = before.shops.map(row => row.shopName);
  // Navigation may destroy the reply. Never repeat the click.
  const clicked = await readTemuShopMenu(api, seller, signal, name, names).catch(() => undefined);
  if (clicked === null) throw fail();
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await waitForTemu(signal, 400);
    const live = await api.tabs.get(tab.id);
    if (live.windowId !== tab.windowId) throw fail();
    if (live.pendingUrl || live.status === 'loading') continue;
    if (!accountTab(live) || new URL(live.url).origin !== new URL(tab.url).origin) throw fail();
    const next = { name, tab: live };
    const after = await readTemuAccountShops(api, next, signal);
    if (after?.shopId === target.shopId) return next;
    if (after) throw fail();
  }
  throw fail();
}
