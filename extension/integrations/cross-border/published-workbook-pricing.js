import { isTemuCampaignGroup, temuCampaignMarket } from '../../flows/temu/hosted/campaigns/markets.js';

const id = value => typeof value === 'string' && /^[1-9]\d{0,23}$/u.test(value);
export const positiveWorkbookCny = amount => typeof amount === 'number' && amount > 0 && amount <= 1_000_000 &&
  Math.round(amount * 100) / 100 === amount;

export function publishedWorkbookPricing({ pricingSheet, pricingShop, shopId, shopName, spuIds, site, minimumCny }) {
  const market = temuCampaignMarket(site);
  const quotes = pricingSheet?.quotes;
  if (!market || isTemuCampaignGroup(market) || !id(shopId) || !shopName ||
      pricingShop?.mallId !== shopId || pricingSheet?.mallId !== shopId ||
      pricingShop.shopName !== shopName || pricingSheet.shopName !== shopName ||
      !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(pricingSheet.snapshotId || '') ||
      !Number.isSafeInteger(pricingSheet.readAt) || pricingSheet.readAt <= 0 ||
      !Array.isArray(spuIds) || !spuIds.length || spuIds.length > 50 || !spuIds.every(id) ||
      new Set(spuIds).size !== spuIds.length || !positiveWorkbookCny(minimumCny) ||
      !Array.isArray(quotes) || !quotes.length || quotes.length > 600) return;
  const scope = new Set(spuIds);
  const scopedQuotes = quotes.filter(quote => quote?.identityType === 'spuId' && scope.has(quote.identity) &&
    temuCampaignMarket(quote.country) === market);
  if (scopedQuotes.length !== scope.size || new Set(scopedQuotes.map(quote => quote.identity)).size !== scope.size ||
      scopedQuotes.some(quote => quote.currency !== 'CNY' || !positiveWorkbookCny(quote.floor) || quote.floor < minimumCny ||
        ['activity', 'costAfterSales'].some(key => quote[key] != null && !positiveWorkbookCny(quote[key])))) return;
  return { market, quotes: scopedQuotes };
}
