const TIKTOK_SELLER_HOST = "seller.tiktokshopglobalselling.com";
const SELLER_HOST = /^seller(?:-[a-z0-9]+)?\.(?:tiktok|tiktokglobalshop|tiktokshop|tiktokshopglobalselling)\.com$/u;
const LOGIN_HOST = /(?:^|\.)(?:tiktok|tiktokshop|tiktokglobalshop|tiktokshopglobalselling)\.com$/u;
const LOGIN_PATH = /^\/(?:account\/(?:login|register|sign-?in)|login|passport\/login|sso\/login)$/u;
const SHOP_REGION = /^[A-Z]{2,4}$/u;

const DATA_ALIASES = new Map([
  ["/product/opportunity", "products"],
  ["/product/optimizer", "products"],
  ["/promotion/campaign-tools/calendar", "campaigns"],
  ["/promotion/marketing-tools/tool-choose", "campaigns"],
  ["/compass/ai-reports", "marketing"],
  ["/compass/redirect", "marketing"],
  ["/ads-creation/onboarding", "marketing"],
]);

export const TIKTOK_SELLER_ORIGIN = "https://seller.tiktokshopglobalselling.com";
export const DEFAULT_TIKTOK_REGION = "MX";

const page = (path, query = `shop_region=${DEFAULT_TIKTOK_REGION}`) =>
  `${TIKTOK_SELLER_ORIGIN}${path}${query ? `?${query}` : ""}`;

export const TIKTOK_SELLER_OPERATIONS = {
  "tiktok-product-data": {
    kind: "products",
    title: "商品数据",
    href: page("/product/manage"),
    links: [
      { label: "商品管理", href: page("/product/manage") },
      { label: "管理库存", href: page("/product/stock") },
      { label: "商品评分", href: page("/product/rating") },
      { label: "商品组合", href: page("/product/bundle") },
    ],
  },
  "tiktok-campaign-data": {
    kind: "campaigns",
    title: "活动数据",
    href: page("/promotion/campaign-tools"),
    links: [
      { label: "可报名活动", href: page("/promotion/campaign-tools/all", "") },
      { label: "活动管理", href: page("/promotion/campaign-tools/management", "") },
      { label: "促销管理", href: page("/promotion/marketing-tools/management", "") },
      { label: "促销工具", href: page("/promotion/marketing-tools") },
      { label: "叠加规则", href: page("/promotion/campaign-tools/price-navigator", "") },
    ],
  },
  "tiktok-marketing-data": {
    kind: "marketing",
    title: "营销数据",
    href: page("/compass/data-overview"),
    links: [
      { label: "店铺数据分析", href: page("/compass/data-overview", "") },
      { label: "商品数据分析", href: page("/compass/product-analysis", "") },
      { label: "营销数据分析", href: page("/compass/promotion-analytics", "") },
      { label: "商品卡", href: page("/compass/marketplace", "") },
      { label: "售后数据分析", href: page("/compass/service-analytics", "") },
      { label: "联盟分析", href: page("/compass/affiliate-transaction-analysis", "") },
      { label: "店铺广告", href: page("/ads-creation", `origin=SC_ads_tab_button_PC&shop_region=${DEFAULT_TIKTOK_REGION}`) },
    ],
  },
  "tiktok-order-data": {
    kind: "orders",
    title: "订单数据",
    href: page("/order"),
    links: [
      { label: "管理订单", href: page("/order") },
      { label: "管理退货", href: page("/order/return", `from=menu&shop_region=${DEFAULT_TIKTOK_REGION}`) },
      { label: "履约表现", href: page("/health-center/fulfillment-performance") },
    ],
  },
  "tiktok-finance-data": {
    kind: "finance",
    title: "资金数据",
    href: page("/finance/bills"),
    links: [
      { label: "财务概览", href: page("/finance/bills") },
      { label: "账单", href: page("/finance/bill-payment") },
      { label: "保证金", href: page("/deposit") },
      { label: "联盟对账", href: page("/finance/cost-reconciliation", `tab=affiliates&shop_region=${DEFAULT_TIKTOK_REGION}`) },
      { label: "收益分析", href: page("/finance/analysis", "") },
      { label: "钱包", href: page("/seller-wallet", "") },
    ],
  },
};

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function routePath(pathname) {
  return String(pathname || "").replace(/\/+$/u, "");
}

export function isAllowedTiktokSellerOrigin(originOrUrl) {
  const url = parseUrl(originOrUrl);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return false;
  return url.hostname === TIKTOK_SELLER_HOST || SELLER_HOST.test(url.hostname);
}

export function isTiktokSellerLoginUrl(raw) {
  const url = parseUrl(raw);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!LOGIN_HOST.test(host)) return false;
  if (host.startsWith("accounts.")) return true;
  return LOGIN_PATH.test(routePath(url.pathname));
}

export function extractShopRegion(raw) {
  const url = parseUrl(raw);
  if (!url) return null;
  const region = (url.searchParams.get("shop_region") || "").trim().toUpperCase();
  return SHOP_REGION.test(region) ? region : null;
}

export function resolveTiktokSourceHref(href, currentUrl) {
  const target = new URL(href, TIKTOK_SELLER_ORIGIN);
  if (currentUrl && isAllowedTiktokSellerOrigin(currentUrl)) {
    const active = new URL(currentUrl);
    target.protocol = active.protocol;
    target.host = active.host;
    target.username = "";
    target.password = "";
    const region = extractShopRegion(currentUrl);
    if (region) target.searchParams.set("shop_region", region);
  }
  return target.href;
}

export function tiktokSellerDataPage(value) {
  const url = parseUrl(value);
  if (!url || !isAllowedTiktokSellerOrigin(url.href)) return null;
  const path = routePath(url.pathname);
  const operation = Object.values(TIKTOK_SELLER_OPERATIONS).find(item =>
    routePath(new URL(item.href).pathname) === path ||
    item.links?.some(link => routePath(new URL(link.href).pathname) === path)
  );
  const kind = operation?.kind || DATA_ALIASES.get(path);
  if (!kind) return null;
  return { kind, origin: url.origin, path, url: url.href, region: extractShopRegion(url.href) };
}

export function isTiktokMxDraftShortcutPage(value) {
  const url = parseUrl(value);
  if (!url || !isAllowedTiktokSellerOrigin(url.href)) return false;
  const path = routePath(url.pathname);
  return path === "" || path === "/homepage" || path.startsWith("/product/");
}
