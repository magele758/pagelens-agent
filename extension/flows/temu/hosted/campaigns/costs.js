import { podCostRows } from "./cost-rows.js";
import { countryName } from "../pricing/store.js";
import { isTemuCampaignGroup, temuCampaignMarket, temuOfferCountry } from "./markets.js";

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

function variantKey(productId, skuId) {
  return JSON.stringify([productId, skuId]);
}

export function campaignMatches(snapshot, lookupQuote, now = Date.now(), marginPct = 20, {
  fullInventory = false, enrollmentPolicy, selectedMarket, requireLiveOffer = false,
  respectQuoteFloor = Boolean(selectedMarket),
} = {}) {
  const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
  const discount = (n) => positive(n) && n <= 100;
  if (typeof lookupQuote !== "function" || !Number.isFinite(marginPct) || marginPct < 0 || marginPct >= 100) return [];
  const result = [];
  for (const campaign of snapshot?.campaigns || []) {
    if (campaign.rules?.confirmed !== true) continue;
    const type = campaignQuoteType(campaign);
    if (!type) continue;
    const exactMarket = campaign.platform === "temu" && Boolean(selectedMarket);
    const grouped = exactMarket && isTemuCampaignGroup(selectedMarket);
    const eligible = new Set(campaign.eligibleIds);
    const offers = new Map();
    for (const offer of campaign.offers || []) {
      const id = variantKey(offer.productId, offer.skuId);
      const bucket = offers.get(id) || new Map();
      const market = exactMarket ? temuCampaignMarket(offer.market) : "";
      bucket.set(market, bucket.has(market) ? null : offer);
      offers.set(id, bucket);
    }
    const matched = new Map();
    for (const product of snapshot.products || []) {
      const at = Date.parse(product.listedAt);
      const recent = Number.isFinite(at) && at <= now && now - at <= 7 * 86400000;
      if (
        product.listed !== true ||
        (!fullInventory && !recent) ||
        !eligible.has(product.id)
      )
        continue;
      if (!product.skuId || !product.sourceSku ||
          (enrollmentPolicy && !product.sourceSku.startsWith(enrollmentPolicy.skuPrefix))) continue;
      const variant = variantKey(product.id, product.skuId);
      const bucket = offers.get(variant);
      for (const [market, offer] of bucket || []) {
        if (!offer) continue;
        const country = exactMarket ? temuOfferCountry(product, offer, selectedMarket) : countryName(product.country);
        if (exactMarket && (!country || !market && bucket.has(country))) continue;
        const quote = lookupQuote(product, offer, country);
        const provisional = exactMarket && !type.exact && quote?.provisional === true && quote.currency === "CNY" &&
          temuCampaignMarket(quote.country) === country && positive(quote.floor);
        const live = exactMarket && (requireLiveOffer || grouped || product.multiSiteSku || provisional);
        const currency = live ? offer.currency : product.currency;
        if (!currency || offer.currency !== currency || !live && !positive(product.price)) continue;
        if (campaign.platform === "temu" && campaign.rules.minQuantity == null && !positive(offer.minQuantity)) continue;
        const matchingBook = quote?.currency === "CNY" && quote.currency === currency &&
          (!exactMarket || temuCampaignMarket(quote.country) === country);
        const bookPrice = matchingBook && quote.style && quote.country && positive(quote[type.field]) &&
          positive(quote.costAfterSales) && !provisional ? quote[type.field] : null;
        const verifiedSuggestion = enrollmentPolicy && type.field === "activity" && currency === "CNY" &&
          offer.suggestedCurrency === "CNY" && positive(offer.suggestedPrice) ? offer.suggestedPrice : null;
        if (!bookPrice && !verifiedSuggestion && !provisional) continue;
        const rules = [campaign.rules, offer];
        if (rules.some(r => r.currency && r.currency !== currency ||
          r.maxPrice != null && (!positive(r.maxPrice) || r.currency !== currency) ||
          r.minDiscountPct != null && r.minDiscountPct !== 0 && !discount(r.minDiscountPct))) continue;
        if (!rules.some(r => positive(r.maxPrice) || discount(r.minDiscountPct))) continue;
        const minQuantity = Math.max(1, ...rules.map(r => r.minQuantity ?? 0));
        const available = live ? offer.availableStock : product.stock;
        if (!Number.isSafeInteger(minQuantity) || !Number.isSafeInteger(available) || available < minQuantity ||
          Number.isSafeInteger(offer.availableStock) && offer.availableStock < minQuantity) continue;
        if (offer.referencePrice != null && !positive(offer.referencePrice)) continue;
        const basis = offer.referencePrice ?? (!live && campaign.rules.discountBasis === "current-price" ? product.price : null);
        if (rules.some(r => discount(r.minDiscountPct)) && !basis && !rules.some(r => positive(r.maxPrice))) continue;
        const caps = live ? [] : [product.price];
        for (const rule of rules) {
          if (positive(rule.maxPrice)) caps.push(rule.maxPrice);
          if (basis && (discount(rule.minDiscountPct) || rule.minDiscountPct === 0))
            caps.push(basis * (1 - rule.minDiscountPct / 100));
        }
        if (!caps.length) continue;
        const cap = Math.floor(Math.min(...caps) * 100 + 1e-8) / 100;
        const quotePrice = bookPrice ?? (provisional ? quote.floor : verifiedSuggestion);
        const price = type.exact || !bookPrice && !provisional ? quotePrice : cap;
        const floor = Math.max(quotePrice, matchingBook && respectQuoteFloor && positive(quote.floor) ? quote.floor : 0,
          enrollmentPolicy?.minimumSuggestedCny ?? 0);
        if (cap + 1e-9 < floor || price + 1e-9 < floor || price <= 0) continue;
        const margin = bookPrice && (price - quote.costAfterSales) / price * 100;
        if (bookPrice && margin + 1e-9 < marginPct) continue;
        const item = {
          campaignId: campaign.id,
          productId: product.id,
          skuId: product.skuId,
          ...(selectedMarket && { formMarket: offer.market || "" }),
          ...(live && { liveOfferRequired: true }),
          sourceSku: product.sourceSku,
          style: bookPrice ? quote.style : undefined,
          country: exactMarket ? country : bookPrice ? quote.country : product.country,
          quoteLabel: bookPrice ? type.label : provisional ? quote.label || "保守预览价" : "Temu 建议申报价",
          quotePrice,
          ...(bookPrice ? { costAfterSales: quote.costAfterSales, margin: Math.floor(margin * 100 + 1e-8) / 100 }
            : { quoteSource: provisional ? "preview-policy" : "seller-suggestion" }),
          quantity: minQuantity,
          title: product.title || quote?.style || product.sourceSku,
          listedAt: product.listedAt,
          currency,
          price,
        };
        const key = JSON.stringify([variant, market]);
        const previous = matched.get(key);
        if (!matched.has(key)) matched.set(key, item);
        else if (previous && (previous.price !== item.price || previous.quantity !== item.quantity ||
          previous.sourceSku !== item.sourceSku || previous.quoteSource !== item.quoteSource ||
          previous.costAfterSales !== item.costAfterSales)) matched.set(key, null);
      }
    }
    for (const item of matched.values()) if (item) result.push(item);
  }
  return result;
}
