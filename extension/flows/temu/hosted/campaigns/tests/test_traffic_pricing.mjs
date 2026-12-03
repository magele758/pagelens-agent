import test from 'node:test';
import assert from 'node:assert/strict';
import { matchTrafficOffers } from '../traffic-pricing.js';

const item = (id, skuId, sourceSku = 'UK-' + skuId) => ({ id, skuId, sourceSku, country: '英国站', listed: true });
const offer = (productId, skuId, quoteType = 'traffic', extra) => ({ productId, skuId, quoteType, site: 'UK',
  eligible: true, currency: 'CNY', minPrice: 26, maxPrice: 41, ...extra });
const quote = (style, traffic, startupTraffic, country = '英国') => ({ style, country, currency: 'CNY',
  costAfterSales: 20, traffic, startupTraffic });
const state = (quotes, bindings) => ({ book: { quotes }, bindings: bindings.map(([alias, style]) => ({
  alias: alias.toLowerCase(), style, country: '英国' })) });
const inventory = { account: 'Shop', complete: true, products: [item('11', '22'), item('11', '33'), item('44', '55')] };
const base = { inventory, shopName: 'Shop', site: 'UK', minMargin: 20,
  policy: { kind: 'suggestedPrice', skuPrefix: 'UK', minimumSuggestedCny: 28 } };

test('traffic acceleration uses the bound traffic column and cannot use a lower startup price', () => {
  const pricing = state([quote('A', 28, 27.99), quote('B', 38, 31.5)], [['UK-22', 'A'], ['UK-33', 'A'], ['UK-55', 'B']]);
  const result = matchTrafficOffers({ ...base, pricing,
    offers: [offer('11', '22'), offer('11', '33', 'startupTraffic'), offer('44', '55', 'startupTraffic')] });
  assert.deepEqual(result.rows.map(row => [row.skuId, row.quoteType, row.price]),
    [['22', 'traffic', 28], ['55', 'startupTraffic', 31.5]]);
  assert.equal(result.eligibleProductCount, 2);
  assert.equal(result.blockedSkuCount, 1);
});

test('traffic rejects a mismatched site, currency, duplicate native offer, and a stale shop', () => {
  const pricing = state([quote('A', 28, 36)], [['UK-22', 'A'], ['UK-33', 'A'], ['UK-55', 'A']]);
  const offers = [offer('11', '22', 'traffic', { site: 'US' }), offer('11', '33', 'traffic', { currency: 'USD' }),
    offer('44', '55'), offer('44', '55', 'startupTraffic')];
  assert.deepEqual(matchTrafficOffers({ ...base, pricing, offers }).rows, []);
  assert.deepEqual(matchTrafficOffers({ ...base, shopName: 'Other', pricing, offers: [offer('11', '22')] }).rows, []);
});

test('a bound local quote fills unmatched selection without overriding the existing online quote', () => {
  const pricing = state([quote('A', 27, null)], [['UK-22', 'A']]);
  const fallbackPricing = state([quote('A', 30, 35)], [['UK-22', 'A'], ['UK-33', 'A']]);
  const result = matchTrafficOffers({ ...base, pricing, fallbackPricing,
    offers: [offer('11', '22'), offer('11', '33', 'startupTraffic'), offer('44', '55')] });
  assert.deepEqual(result.rows.map(row => [row.skuId, row.price]), [['33', 35]]);
  assert.equal(result.missingQuoteCount, 1);
  assert.equal(result.blockedSkuCount, 1);
});

test('an exact category scope excludes known apparel and missing categories despite the same SKU prefix', () => {
  const products = [{ ...inventory.products[0], category: '马克杯、咖啡杯' },
    { ...inventory.products[1], category: '男士卫衣' }, inventory.products[2]];
  const pricing = state([quote('A', 34, 33)], [['UK-22', 'A'], ['UK-33', 'A'], ['UK-55', 'A']]);
  const result = matchTrafficOffers({ ...base, inventory: { ...inventory, products }, pricing,
    policy: { ...base.policy, requiredCategory: '马克杯、咖啡杯' },
    offers: [offer('11', '22'), offer('11', '33'), offer('44', '55')] });
  assert.deepEqual(result.rows.map(row => row.skuId), ['22']);
  assert.equal(result.blockedSkuCount, 2);
});
