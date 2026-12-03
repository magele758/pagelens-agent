import { countryName, lookupProductQuote } from '../pricing/store.js';

const validId = value => typeof value === 'string' && /^[1-9]\d{0,23}$/u.test(value);
const quoteFields = new Set(['traffic', 'startupTraffic']);
const moneyInCents = value => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1_000_000) return null;
  const cents = Math.round(value * 100);
  return Math.abs(value * 100 - cents) < 1e-6 ? cents : null;
};
const skuKey = (id, skuId) => `${id}:${skuId}`;

export function matchTrafficOffers({ inventory, offers, shopName, site, pricing, fallbackPricing, policy, minMargin }) {
  const market = countryName(site);
  const floor = policy ? moneyInCents(policy.minimumSuggestedCny) : 1;
  const category = policy?.requiredCategory?.normalize('NFKC').trim();
  if (!market || !shopName || inventory?.account !== shopName || !inventory.complete || !floor ||
      !Array.isArray(offers) || !Array.isArray(inventory.products) ||
      !Number.isFinite(minMargin) || minMargin < 0 || minMargin >= 100)
    return { rows: [], eligibleProductCount: 0, missingQuoteCount: 0, blockedSkuCount: 0 };

  const variants = new Map();
  for (const row of inventory.products) {
    if (!validId(row.id) || !validId(row.skuId) || countryName(row.country) !== market || row.listed !== true) continue;
    const id = skuKey(row.id, row.skuId);
    variants.set(id, variants.has(id) ? null : row);
  }
  const duplicates = new Set();
  const unique = new Map();
  for (const offer of offers) {
    if (!validId(offer.productId) || !validId(offer.skuId) || countryName(offer.site) !== market) continue;
    const key = skuKey(offer.productId, offer.skuId);
    if (unique.has(key)) duplicates.add(key);
    else unique.set(key, offer);
  }

  let missingQuoteCount = 0;
  let blockedSkuCount = 0;
  const rows = [];
  for (const [key, offer] of unique) {
    const product = variants.get(key);
    const min = moneyInCents(offer.minPrice);
    const max = moneyInCents(offer.maxPrice);
    if (!product || !product.sourceSku || duplicates.has(key) || offer.eligible !== true ||
        offer.currency !== 'CNY' || !quoteFields.has(offer.quoteType) || !min || !max ||
        (policy && !product.sourceSku.startsWith(policy.skuPrefix)) ||
        (category && product.category?.normalize('NFKC').trim() !== category)) {
      blockedSkuCount++;
      continue;
    }
    const quote = lookupProductQuote(pricing, product) || lookupProductQuote(fallbackPricing, product);
    const price = quote?.currency === 'CNY' && countryName(quote.country) === market
      ? moneyInCents(quote[offer.quoteType]) : null;
    const cost = moneyInCents(quote?.costAfterSales);
    if (!price || !cost) {
      missingQuoteCount++;
      continue;
    }
    const margin = (price - cost) * 100 / price;
    if (price < Math.max(floor, min) || price > max || margin + 1e-9 < minMargin) {
      blockedSkuCount++;
      continue;
    }
    rows.push({ productId: product.id, skuId: product.skuId, sourceSku: product.sourceSku,
      title: product.title || product.sourceSku, country: market, currency: 'CNY', price: price / 100,
      quoteType: offer.quoteType, margin: Math.floor(margin * 100 + 1e-9) / 100 });
  }
  return { rows, eligibleProductCount: new Set(rows.map(row => row.productId)).size, missingQuoteCount, blockedSkuCount };
}
