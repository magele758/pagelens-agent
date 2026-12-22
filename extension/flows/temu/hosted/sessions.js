import { sellerPageWait, tabLoading, SELLER_READY_MS } from "../../../lib/seller-page-wait.js";
import { shopeeShopId } from "../../shopee/product-listing/definition.js";
import { waitForTemu } from "../workflow-tab.js";

export const defaultHostedShopId = "1901697826";
export const TEMU_REGION_ORIGINS = Object.freeze({
  global: "https://agentseller.temu.com",
  us: "https://agentseller-us.temu.com",
  eu: "https://agentseller-eu.temu.com",
});
export const TEMU_REGION_LABELS = Object.freeze({
  global: "全球",
  us: "美国",
  eu: "欧区",
});
export function temuRegionOrigin(region = "global") {
  return TEMU_REGION_ORIGINS[region] || TEMU_REGION_ORIGINS.global;
}
const temuList = "https://agentseller.temu.com/goods/list";
const shopName = platform => platform === "temu" ? "Temu" : "Shopee";
export const hostedListUrl = (platform, shopId = defaultHostedShopId, region = "global") => platform === "temu"
  ? `${temuRegionOrigin(region)}/goods/list`
  : `https://seller.shopee.cn/portal/product/mtsku/list?cnsc_shop_id=${encodeURIComponent(shopId)}`;

function urlOf(value) {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? url : null; }
  catch { return null; }
}

function sameList(value, target, anyTemuRegion = false) {
  const url = urlOf(value);
  if (!url || url.pathname.replace(/\/$/u, "") !== target.pathname) return false;
  if (anyTemuRegion && Object.values(TEMU_REGION_ORIGINS).includes(url.origin)) return true;
  return url.origin === target.origin &&
    (target.pathname === "/goods/list" || shopeeShopId(url.href) === shopeeShopId(target.href));
}

export function isHostedLoginUrl(value, platform) {
  const url = urlOf(value);
  if (!url) return false;
  const allowed = platform === "temu"
    ? ["agentseller.temu.com", "agentseller-eu.temu.com", "agentseller-us.temu.com", "seller.kuajingmaihuo.com", "passport.temu.com"]
    : ["seller.shopee.cn", "account.seller.shopee.cn", "accounts.shopee.cn", "passport.shopee.cn"];
  return allowed.includes(url.hostname) && /(?:^|\/)(?:login|seller-login|sign[-_]?in|auth\/(?:login|authentication)|account\/signin)(?:[/.]|$)/iu.test(url.pathname);
}

// Serialized by chrome.scripting. Route, seller UI and sign-in evidence are checked separately.
export function inspectHostedSellerPage(platform, { identityOnly = false, preferSellerHeader = false,
  includeTemuShopId = false, expectedUrl } = {}) {
  if (expectedUrl && location.href !== expectedUrl) return { status: 'changed' };
  const visible = node => node.isConnected && node.getClientRects().length && !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(node).visibility !== "hidden";
  const text = node => String(node?.innerText || node?.textContent || "").trim().replace(/\s+/gu, " ");
  const shown = selector => [...document.querySelectorAll(selector)].filter(visible);
  const body = document.body?.innerText || document.body?.textContent || "";
  const loginForm = shown('input[type="password"],input[autocomplete="one-time-code"],input[placeholder*="验证码"]').length &&
    /登录|登入|Sign\s*in|Log\s*in/iu.test(body);
  if (loginForm) return { status: "login" };
  if (!document.body || document.readyState === "loading") return { status: "loading" };
  const isTemu = platform === "temu";
  // The open switcher repeats the header classes for every other shop.
  const identities = shown(isTemu ? '[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]' :
    'header [class*="shopName" i],header [class*="shop-name" i],[class*="header" i] [class*="shop-name" i],[class*="header" i] [class*="sellerName" i]')
    .filter(node => !isTemu || !node.closest('[class*="account-info_accountUserInfo__"]'));
  const realName = label => label.length <= 80 && /[\p{L}\p{N}]/u.test(label) &&
    !/^(?:n\/a|undefined|null|正在加载|加载中|loading)(?:[.…\s]*)$/iu.test(label);
  const names = identities.map(text).filter(realName);
  let name = names[0] || "";
  if (identityOnly) {
    const header = preferSellerHeader && isTemu
      ? identities.filter(node => node.matches('[class*="account-info_mallInfo__"]')).map(text).filter(realName) : [];
    const current = header.length ? header : names;
    const distinct = new Set(current.map(label => label.normalize('NFKC')));
    if (distinct.size !== 1) return { status: 'loading' };
    const view = { status: 'ready', name: current[0] };
    if (!isTemu || !includeTemuShopId) return view;

    // Project only Temu's non-secret mall selector, never the session cookies or an Ads ID.
    const ids = [...new Set(document.cookie.split(';').flatMap(part => {
      const match = /^mallid=(.*)$/u.exec(part.trim());
      if (!match) return [];
      try { return [decodeURIComponent(match[1]).trim()]; } catch { return ['invalid']; }
    }))];
    if (!ids.length || ids.length === 1 && ['', 'undefined', 'null'].includes(ids[0]))
      return { ...view, identityFailure: 'id-missing' };
    if (ids.length !== 1 || !/^[1-9]\d{0,31}$/u.test(ids[0])) return { ...view, identityFailure: 'selector-conflict' };
    return { ...view, shopId: ids[0] };
  }
  if (!isTemu && !name) {
    const labels = shown('header,[role="banner"],[class*="header" i]').flatMap(el => text(el).split(/\s+/u));
    name = labels.find(label => /^[\w.-]+:main$/iu.test(label)) || labels.find(label => /^[\p{Script=Han}A-Za-z0-9（）()·]{3,60}公司$/u.test(label)) || "";
  }
  const isOrderPage = isTemu && /\/mmsos\/(?:orders|order-list)\.html/iu.test(location.pathname);
  const catalog = isOrderPage
    ? /订单列表|全部订单|卖家履约订单|合作对接仓履约订单|Orders/iu
    : (isTemu ? /商品列表|商品管理|Product List|Manage Products/iu : /全球商品|全球SKU|Global (?:Products?|SKU)|我的商品/iu);
  const tools = isOrderPage
    ? /订单信息|订单状态|子订单信息|订单号|导出订单|查询/iu
    : (isTemu ? /商品名称|商品ID|商品名称\/ID|商品状态|新增商品|发布商品|Product Name|Product ID/iu :
      /全球商品编号|全球商品名称|全球商品货号|商品货号|创建全球商品|新增全球商品|添加全球商品|Global SKU|商品名称/iu);
  if (catalog.test(body) && (name || tools.test(body))) return { status: "ready", name,
    ...(isTemu && /(?:^|\n)\s*该区暂无权限\s*(?:\n|$)/u.test(body) && { catalogUnavailable: true }) };
  return { status: "loading" };
}

export async function hostedSession(platform, { shopId = defaultHostedShopId, region, windowId, signal,
  create = true, timeout, chromeApi = chrome, previousTabId, previousOwned = false, keep = false,
  preferredTabId, accountOnly = false, fresh = false, keepLoginTab = true, closeAfterSignOut = false, waitForSellerRedirect = false } = {}) {
  const target = new URL(hostedListUrl(platform, shopId, region || "global"));
  const anyTemuRegion = platform === "temu" && !region;
  const identity = platform === "temu" && accountOnly;
  const matches = (value, anyRegion = false) => {
    if (sameList(value, target, anyRegion)) return true;
    if (!identity) return false;
    const url = urlOf(value);
    return url?.origin === target.origin && ["/", "/main", "/home", "/portal", "/portal/"].includes(url.pathname);
  };
  const tabs = chromeApi.tabs;
  const previous = !fresh && Number.isInteger(previousTabId) && await tabs.get(previousTabId).catch(() => null);
  const queryUrls = anyTemuRegion
    ? Object.values(TEMU_REGION_ORIGINS).map(o => o + "/*")
    : [target.origin + "/*"];
  const all = fresh ? [] : await tabs.query({ url: queryUrls });
  const matching = all.filter(tab => matches(tab.pendingUrl || tab.url, anyTemuRegion));
  matching.sort((a, b) => Number(b.id === preferredTabId) - Number(a.id === preferredTabId) ||
    Number(b.windowId === windowId) - Number(a.windowId === windowId) ||
    Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  let tab = matching[0] || (previous && isHostedLoginUrl(previous.pendingUrl || previous.url, platform) ? previous : null);
  let owned = Boolean(tab && tab.id === previousTabId && previousOwned);
  const prevOrigin = urlOf(previous?.url)?.origin;
  const prevOriginMatches = prevOrigin && (prevOrigin === target.origin || (anyTemuRegion && Object.values(TEMU_REGION_ORIGINS).includes(prevOrigin)));
  if (!identity && !tab && previous && previousOwned && prevOriginMatches &&
      ["/", "/portal", "/portal/", "/home", "/main"].includes(urlOf(previous.url).pathname)) {
    tab = await tabs.update(previous.id, { url: (anyTemuRegion ? prevOrigin + "/goods/list" : target.href) });
    owned = true;
  }
  if (!tab && create) {
    signal?.throwIfAborted();
    tab = await tabs.create({ url: identity ? target.origin + "/" : target.href, active: false, ...(Number.isInteger(windowId) && { windowId }) });
    owned = true;
  }
  if (!tab) return null;
  const readyMs = timeout ?? (platform === "temu" ? SELLER_READY_MS : 25000);
  const waiting = sellerPageWait({ readyMs });
  const limit = timeout ?? (platform === "temu" ? Infinity : readyMs);
  const startedAt = Date.now();
  let nameDeadline;
  let leaveForLogin = false;
  let leased = false;
  const release = async () => {
    if (!owned) return;
    const live = await tabs.get(tab.id).catch(() => null);
    const url = live?.pendingUrl || live?.url;
    if (live && live.windowId === tab.windowId &&
        (matches(url) || (!keepLoginTab || closeAfterSignOut && leased) && isHostedLoginUrl(url, platform))) await tabs.remove(tab.id).catch(() => {});
  };
  try {
    do {
      signal?.throwIfAborted();
      const live = await tabs.get(tab.id).catch(() => null);
      if (!live) throw new Error(`${shopName(platform)} ${identity ? "卖家中心" : "商品列表"}标签已关闭。`);
      const url = live.url;
      let view;
      const busy = tabLoading(live);
      // A hydrated global header can precede slow home-page assets. Only
      // identity reads may proceed before window.load; never race a pending URL.
      const headerReady = identity && !live.pendingUrl && matches(url) && live.status === 'loading';
      if (!busy || headerReady) {
        if (isHostedLoginUrl(url, platform)) {
          // Signed-in sellers can briefly visit /auth/authentication before SSO returns to the catalog.
          const redirect = waitForSellerRedirect && owned && platform === "temu" &&
            urlOf(url)?.origin === target.origin && urlOf(url)?.pathname === "/auth/authentication";
          if (!redirect || Date.now() - startedAt >= 15_000) view = { status: "login" };
        }
        else if (matches(url)) {
          const results = await chromeApi.scripting.executeScript({ target: { tabId: live.id }, func: inspectHostedSellerPage,
            args: identity ? [platform, { identityOnly: true, preferSellerHeader: true, expectedUrl: url }] : [platform] })
            .catch(() => []);
          const after = await tabs.get(live.id).catch(() => null);
          if (after?.url === url && !after.pendingUrl) view = results[0]?.result;
        }
      }
      const canWait = waiting(busy) && Date.now() - startedAt < limit;
      if (view?.status === "ready") {
        // Seller accounts hydrate independently from the product list on a new tab.
        if (!view.name && canWait && create) {
          nameDeadline ??= Math.min(startedAt + limit, Date.now() + (platform === "temu" ? readyMs : 3000));
          const remaining = nameDeadline - Date.now();
          if (remaining > 0) {
            await waitForTemu(signal, Math.min(250, remaining));
            continue;
          }
        }
        leased = keep;
        return { tab: live, id: platform === "shopee" ? shopeeShopId(url) : undefined,
          ...(view.catalogUnavailable && { catalogUnavailable: true }),
          name: view.name || `当前登录的 ${shopName(platform)} 店铺`, release };
      }
      if (view?.status === "login") {
        leaveForLogin = keepLoginTab;
        throw Object.assign(new Error(`请登录 ${shopName(platform)}，然后继续全托管。`), { code: "hosted-login",
          login: { platform, tabId: live.id, windowId: live.windowId, owned: owned || undefined } });
      }
      if (!create) return null;
      if (!canWait) break;
      await waitForTemu(signal, 250);
    } while (true);
    throw new Error(`${shopName(platform)} ${identity ? "卖家中心" : "商品列表"}尚未就绪，请稍后重试。`);
  } finally {
    if (!leaveForLogin && (!leased || signal?.aborted)) await release();
  }
}

export async function verifyHostedSessions(config, options = {}, platforms = ["temu", "shopee"]) {
  const shops = {};
  for (const platform of platforms) {
    const result = await hostedSession(platform, { ...options, shopId: config.shopId,
      previousTabId: options.previous?.platform === platform ? options.previous.tabId : undefined,
      previousOwned: options.previous?.platform === platform && options.previous.owned });
    shops[platform] = { name: result.name, ...(result.id && { id: result.id }) };
  }
  return shops;
}

export async function openHostedLogin(login, shopId = defaultHostedShopId) {
  if (!login || !["temu", "shopee"].includes(login.platform)) throw new Error("当前没有待登录的平台。");
  const target = new URL(hostedListUrl(login.platform, shopId));
  const tab = await chrome.tabs.get(login.tabId).catch(() => null);
  if (tab && (isHostedLoginUrl(tab.pendingUrl || tab.url, login.platform) || sameList(tab.pendingUrl || tab.url, target))) {
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    return login;
  }
  const opened = await chrome.tabs.create({ url: target.href, active: true });
  return { platform: login.platform, tabId: opened.id, windowId: opened.windowId, owned: true };
}

export function isHostedSellerUrl(value) {
  const host = urlOf(value)?.hostname;
  return host === "seller.shopee.cn" || host === "agentseller.temu.com";
}

export async function hostedLoginReturned(login, shopId = defaultHostedShopId, chromeApi = chrome) {
  if (!login) return false;
  const live = await chromeApi.tabs.get(login.tabId).catch(() => null);
  if (!live || live.status === "loading" || live.pendingUrl || isHostedLoginUrl(live.url, login.platform)) return false;
  const target = new URL(hostedListUrl(login.platform, shopId));
  const url = urlOf(live.url);
  if (!url || url.origin !== target.origin) return false;
  if (sameList(live.url, target)) {
    const replies = await chromeApi.scripting.executeScript({ target: { tabId: live.id }, func: inspectHostedSellerPage, args: [login.platform] })
      .catch(() => []);
    return replies[0]?.result?.status === "ready";
  }
  // A successful sign-in can land at the seller dashboard; the resumed preflight
  // still verifies the exact product list and shop before any listings are run.
  return ["/", "/main", "/home", "/portal", "/portal/"].includes(url.pathname);
}
