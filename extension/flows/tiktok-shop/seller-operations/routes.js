// Contract stub for TikTok Shop seller operations routes (implemented in Wave 2 shard: routes-and-tab)
export const TIKTOK_SELLER_ORIGIN = "https://seller.tiktokshopglobalselling.com";
export const DEFAULT_TIKTOK_REGION = "MX";

export const TIKTOK_SELLER_OPERATIONS = {
  "tiktok-product-data": {
    kind: "products",
    title: "商品数据",
    href: `${TIKTOK_SELLER_ORIGIN}/product/manage?shop_region=${DEFAULT_TIKTOK_REGION}`,
    links: [
      { label: "商品管理", href: `${TIKTOK_SELLER_ORIGIN}/product/manage?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "管理库存", href: `${TIKTOK_SELLER_ORIGIN}/product/stock?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "商品评分", href: `${TIKTOK_SELLER_ORIGIN}/product/rating?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "商品组合", href: `${TIKTOK_SELLER_ORIGIN}/product/bundle?shop_region=${DEFAULT_TIKTOK_REGION}` },
    ],
  },
  "tiktok-campaign-data": {
    kind: "campaigns",
    title: "活动数据",
    href: `${TIKTOK_SELLER_ORIGIN}/promotion/campaign-tools?shop_region=${DEFAULT_TIKTOK_REGION}`,
    links: [
      { label: "可报名活动", href: `${TIKTOK_SELLER_ORIGIN}/promotion/campaign-tools/all` },
      { label: "活动管理", href: `${TIKTOK_SELLER_ORIGIN}/promotion/campaign-tools/management` },
      { label: "促销管理", href: `${TIKTOK_SELLER_ORIGIN}/promotion/marketing-tools/management` },
      { label: "促销工具", href: `${TIKTOK_SELLER_ORIGIN}/promotion/marketing-tools?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "叠加规则", href: `${TIKTOK_SELLER_ORIGIN}/promotion/campaign-tools/price-navigator` },
    ],
  },
  "tiktok-marketing-data": {
    kind: "marketing",
    title: "营销数据",
    href: `${TIKTOK_SELLER_ORIGIN}/compass/data-overview?shop_region=${DEFAULT_TIKTOK_REGION}`,
    links: [
      { label: "店铺数据分析", href: `${TIKTOK_SELLER_ORIGIN}/compass/data-overview` },
      { label: "商品数据分析", href: `${TIKTOK_SELLER_ORIGIN}/compass/product-analysis` },
      { label: "营销数据分析", href: `${TIKTOK_SELLER_ORIGIN}/compass/promotion-analytics` },
      { label: "商品卡", href: `${TIKTOK_SELLER_ORIGIN}/compass/marketplace` },
      { label: "售后数据分析", href: `${TIKTOK_SELLER_ORIGIN}/compass/service-analytics` },
      { label: "联盟分析", href: `${TIKTOK_SELLER_ORIGIN}/compass/affiliate-transaction-analysis` },
      { label: "店铺广告", href: `${TIKTOK_SELLER_ORIGIN}/ads-creation?origin=SC_ads_tab_button_PC&shop_region=${DEFAULT_TIKTOK_REGION}` },
    ],
  },
  "tiktok-order-data": {
    kind: "orders",
    title: "订单数据",
    href: `${TIKTOK_SELLER_ORIGIN}/order?shop_region=${DEFAULT_TIKTOK_REGION}`,
    links: [
      { label: "管理订单", href: `${TIKTOK_SELLER_ORIGIN}/order?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "管理退货", href: `${TIKTOK_SELLER_ORIGIN}/order/return?from=menu&shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "履约表现", href: `${TIKTOK_SELLER_ORIGIN}/health-center/fulfillment-performance?shop_region=${DEFAULT_TIKTOK_REGION}` },
    ],
  },
  "tiktok-finance-data": {
    kind: "finance",
    title: "资金数据",
    href: `${TIKTOK_SELLER_ORIGIN}/finance/bills?shop_region=${DEFAULT_TIKTOK_REGION}`,
    links: [
      { label: "财务概览", href: `${TIKTOK_SELLER_ORIGIN}/finance/bills?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "账单", href: `${TIKTOK_SELLER_ORIGIN}/finance/bill-payment?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "保证金", href: `${TIKTOK_SELLER_ORIGIN}/deposit?shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "联盟对账", href: `${TIKTOK_SELLER_ORIGIN}/finance/cost-reconciliation?tab=affiliates&shop_region=${DEFAULT_TIKTOK_REGION}` },
      { label: "收益分析", href: `${TIKTOK_SELLER_ORIGIN}/finance/analysis` },
      { label: "钱包", href: `${TIKTOK_SELLER_ORIGIN}/seller-wallet` },
    ],
  },
};

export function isAllowedTiktokSellerOrigin(originOrUrl) {
  let url;
  try { url = new URL(originOrUrl); } catch { return false; }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return false;
  return url.hostname === "seller.tiktokshopglobalselling.com"
    || /^seller(?:-[a-z0-9]+)?\.(?:tiktok|tiktokglobalshop|tiktokshop|tiktokshopglobalselling)\.com$/u.test(url.hostname);
}

export function isTiktokSellerLoginUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (!/(?:^|\.)(?:tiktok|tiktokshop|tiktokglobalshop|tiktokshopglobalselling)\.com$/u.test(host)) return false;
  if (host.startsWith("accounts.")) return true;
  const path = url.pathname.replace(/\/+$/u, "");
  return /^\/(?:account\/(?:login|register|sign-in)|login|passport\/login|sso\/login)$/u.test(path);
}

export function extractShopRegion(raw) {
  try {
    const url = new URL(raw);
    const region = (url.searchParams.get("shop_region") || "").trim().toUpperCase();
    return /^[A-Z]{2,4}$/u.test(region) ? region : null;
  } catch {
    return null;
  }
}

export function resolveTiktokSourceHref(href, currentUrl) {
  const target = new URL(href);
  if (currentUrl && isAllowedTiktokSellerOrigin(currentUrl)) {
    const active = new URL(currentUrl);
    target.protocol = active.protocol;
    target.host = active.host;
    const region = extractShopRegion(currentUrl);
    if (region && target.searchParams.has("shop_region")) {
      target.searchParams.set("shop_region", region);
    }
  }
  return target.href;
}

export function tiktokSellerDataPage(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!isAllowedTiktokSellerOrigin(url.href)) return null;
  const path = url.pathname.replace(/\/+$/u, "");
  const routePath = href => new URL(href).pathname.replace(/\/+$/u, "");
  const operation = Object.values(TIKTOK_SELLER_OPERATIONS).find(item =>
    routePath(item.href) === path || item.links?.some(link => routePath(link.href) === path)
  );
  if (operation) return { kind: operation.kind, origin: url.origin, path, url: url.href, region: extractShopRegion(url.href) };
  return null;
}

export function isTiktokMxDraftShortcutPage(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (!isAllowedTiktokSellerOrigin(url.href)) return false;
  const path = url.pathname.replace(/\/+$/u, "");
  return path === "" || path === "/homepage" || path.startsWith("/product/");
}
