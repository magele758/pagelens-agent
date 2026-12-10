import { lookupProductQuote } from "../pricing/store.js";
import { isTemuCampaignGroup, temuCampaignMarket, temuCountryInMarket } from "./markets.js";

const validAmount = value => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1_000_000;
const roundup = value => Math.ceil(value * 100 - 1e-8) / 100;

export function campaignPriceResolver(pricing, { reference = false } = {}) {
  const book = pricing?.book;
  if (pricing?.exactSpuQuotes === true) {
    const quotes = new Map(book.quotes.map(quote => [JSON.stringify([quote.identity, temuCampaignMarket(quote.country)]), quote]));
    return (product, market) => quotes.get(JSON.stringify([product.id, temuCampaignMarket(market)])) || null;
  }
  const rows = (book?.quotes || []).filter(row => row.currency === "CNY" &&
    validAmount(row.listing) && validAmount(row.floor) && row.floor <= row.listing);
  const exactMarketRows = new Map();
  const memo = new Map();
  for (const row of rows) {
    const market = temuCampaignMarket(row.country);
    const current = exactMarketRows.get(market) || [];
    current.push(row);
    exactMarketRows.set(market, current);
  }
  function referenceFloor(market, amount) {
    const key = JSON.stringify([market, amount]);
    if (memo.has(key)) return memo.get(key);
    const group = isTemuCampaignGroup(market);
    const candidates = (group ? rows.filter(row => temuCountryInMarket(row.country, market)) : exactMarketRows.get(market) || [])
      .map(row => ({ row, distance: Math.abs(Math.log(row.listing / amount)) }))
      .filter(({ distance }) => distance <= Math.log(1.35))
      .sort((a, b) => a.distance - b.distance);
    const distance = candidates[Math.min(2, candidates.length - 1)]?.distance;
    // Include ties so workbook order cannot select a cheaper comparator.
    const peers = candidates.filter(item => item.distance <= distance + 1e-9).map(item => item.row);
    const floor = peers.length ? roundup(Math.max(...peers.flatMap(row => [row.floor, amount * row.floor / row.listing]))) : amount;
    memo.set(key, { floor, peers: peers.length });
    return memo.get(key);
  }
  return (product, market, { priceBasis, currency } = {}) => {
    const country = temuCampaignMarket(market);
    if (!country) return null;
    const exact = lookupProductQuote(pricing, { ...product, pricingCountry: country });
    if (exact) return exact;
    if (!reference || currency !== "CNY" || !validAmount(priceBasis)) return null;
    const { floor, peers } = referenceFloor(country, priceBasis);
    return { country, currency, floor, provisional: true, label: peers ? "腾讯价格表参考底线" : "当前报价保守底线" };
  };
}

export function workbookCampaignPriceFloor(quote, marginPct, exactSpuQuote = false) {
  if (quote?.currency !== "CNY" || !validAmount(quote.floor) ||
      !Number.isFinite(marginPct) || marginPct < 0 || marginPct >= 100) return null;
  if (quote.provisional === true) return roundup(quote.floor);
  if (exactSpuQuote) {
    if (quote.activity != null && !validAmount(quote.activity) || quote.costAfterSales != null && !validAmount(quote.costAfterSales)) return null;
    return roundup(Math.max(quote.floor, quote.activity ?? 0, (quote.costAfterSales ?? 0) / (1 - marginPct / 100)));
  }
  if (!validAmount(quote.activity) || !validAmount(quote.costAfterSales)) return null;
  return roundup(Math.max(quote.floor, quote.activity, quote.costAfterSales / (1 - marginPct / 100)));
}
