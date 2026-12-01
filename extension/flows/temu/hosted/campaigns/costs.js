import { podCostRows } from "./cost-rows.js";

export { podCostRows };
const byKey = new Map(
  podCostRows.flatMap((row) => [row.sku, row.sourceId, ...(row.variantSkus || [])].map((key) => [key, row])),
);
export function lookupPodCost(product) {
  if (typeof product === "string") return byKey.get(product);
  return (
    byKey.get(product?.sku) || byKey.get(product?.sellerSku) || byKey.get(product?.marketResearch?.goodsId)
  );
}
export function sellerTermsForPod(product) {
  const row = lookupPodCost(product);
  return (
    row &&
    Object.fromEntries(
      ["price", "quantity", "weight", "length", "width", "height"].map((key) => [key, String(row[key])]),
    )
  );
}

export function minimumCny(row, marginPct) {
  const retain = 1 - row.feeRate - row.afterSaleRate - marginPct / 100;
  if (retain <= 0) return Infinity;
  return (
    Math.ceil(((row.purchase + row.freight + row.handling + row.ads - row.subsidy) * 100) / retain - 1e-9) /
    100
  );
}
export function campaignQuoteType(campaign) {
  const text = String(campaign?.name || "");
  const evidence = [...(campaign?.rules?.evidence || []), ...(campaign?.rules?.requirements || [])]
    .filter(line => /^(?:(?:核价类型|活动类型|对应核价项)[：:]\s*)?(?:起量)?流量加速(?:价|活动)?$/u.test(line));
  const official = [text, ...evidence].join(" ");
  if (/不(?:适用|支持|包含)(?:起量)?流量加速/u.test(official)) return null;
  const startup = /起量流量加速/u.test(official);
  const traffic = /流量加速/u.test(official.replaceAll("起量流量加速", ""));
  if (startup && traffic) return null;
  if (startup) return { field: "startupTraffic", label: "起量流量加速价", exact: true };
  if (traffic) return { field: "traffic", label: "流量加速价", exact: true };
  return { field: "activity", label: "最低活动价", exact: false };
}

export function campaignMatches(snapshot, lookupQuote, now = Date.now(), marginPct = 20) {
  const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
  const discount = (n) => positive(n) && n <= 100;
  if (typeof lookupQuote !== "function" || !Number.isFinite(marginPct) || marginPct < 0 || marginPct >= 100) return [];
  const result = [];
  for (const campaign of snapshot?.campaigns || []) {
    if (campaign.rules?.confirmed !== true) continue;
    const type = campaignQuoteType(campaign);
    if (!type) continue;
    const eligible = new Set(campaign.eligibleIds);
    for (const product of snapshot.products || []) {
      const at = Date.parse(product.listedAt);
      if (
        product.listed !== true ||
        !Number.isFinite(at) ||
        at > now ||
        now - at > 7 * 86400000 ||
        !eligible.has(product.id)
      )
        continue;
      if (!product.skuId || !product.sourceSku || !positive(product.price)) continue;
      const quote = lookupQuote(product);
      if (!quote?.style || !quote.country || quote.currency !== "CNY" || quote.currency !== product.currency ||
          !positive(quote[type.field]) || !positive(quote.costAfterSales)) continue;
      const offers = (campaign.offers || []).filter((o) => o.productId === product.id);
      const matchedOffers = offers.filter(o => o.skuId === product.skuId);
      if (matchedOffers.length !== 1 || matchedOffers[0].currency !== quote.currency) continue;
      const offer = matchedOffers[0];
      const rules = [campaign.rules, offer].filter(Boolean);
      if (
        rules.some(
          (r) =>
            (r.currency && r.currency !== product.currency) ||
            (r.maxPrice != null && !positive(r.maxPrice)) ||
            (r.minDiscountPct != null && r.minDiscountPct !== 0 && !discount(r.minDiscountPct)),
        )
      )
        continue;
      if (!rules.some((r) => positive(r.maxPrice) || discount(r.minDiscountPct))) continue;
      if (rules.some((r) => positive(r.maxPrice) && r.currency !== product.currency)) continue;
      const minQuantity = Math.max(1, ...rules.map((r) => r.minQuantity ?? 0));
      if (
        !Number.isSafeInteger(minQuantity) ||
        !Number.isSafeInteger(product.stock) ||
        product.stock < minQuantity
      )
        continue;
      if (offer?.referencePrice != null && (!positive(offer.referencePrice) || offer.currency !== product.currency)) continue;
      const basis = offer?.referencePrice ?? (campaign.rules.discountBasis === "current-price" ? product.price : null);
      if (rules.some(r => discount(r.minDiscountPct)) && !basis && !rules.some(r => positive(r.maxPrice))) continue;
      const caps = [product.price];
      for (const r of rules) {
        if (positive(r.maxPrice)) caps.push(r.maxPrice);
        if (basis && (discount(r.minDiscountPct) || r.minDiscountPct === 0)) caps.push(basis * (1 - r.minDiscountPct / 100));
      }
      const cap = Math.floor(Math.min(...caps) * 100 + 1e-8) / 100;
      const quotePrice = quote[type.field];
      const price = type.exact ? quotePrice : cap;
      if (cap + 1e-9 < quotePrice || price <= 0) continue;
      const margin = (price - quote.costAfterSales) / price * 100;
      if (margin + 1e-9 < marginPct) continue;
      result.push({
        campaignId: campaign.id,
        productId: product.id,
        skuId: product.skuId,
        sourceSku: product.sourceSku,
        style: quote.style,
        country: quote.country,
        quoteLabel: type.label,
        quotePrice,
        costAfterSales: quote.costAfterSales,
        margin: Math.floor(margin * 100 + 1e-8) / 100,
        quantity: minQuantity,
        title: product.title || quote.style,
        listedAt: product.listedAt,
        currency: product.currency,
        price,
      });
    }
  }
  return result;
}
