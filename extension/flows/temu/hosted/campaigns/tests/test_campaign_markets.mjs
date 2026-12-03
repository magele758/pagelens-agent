import assert from "node:assert/strict";
import test from "node:test";
import { campaignMatches } from "../costs.js";
import { scopeTemuCampaignProducts, temuOfferCountry, temuProductMarkets } from "../markets.js";

const product = { id: "1", skuId: "2", sourceSku: "COAT-1", listed: true,
  country: "奥地利站、比利时站，保加利亚站、捷克站、法国站、德国站、英国站、…", price: 500, currency: "CNY", stock: 999 };
const deal = (market, changes = {}) => ({
  productId: "1", skuId: "2", market, currency: "CNY", maxPrice: 150, availableStock: 31, ...changes,
});

function matches(offers, lookupQuote, selectedMarket = "欧盟地区", products = [product], options = {}) {
  const campaign = { id: "3", platform: "temu", eligibleIds: ["1"], offers,
    rules: { confirmed: true, currency: "CNY", minQuantity: 30 } };
  return campaignMatches({ campaigns: [campaign], products: scopeTemuCampaignProducts(products, selectedMarket) },
    lookupQuote, Date.now(), 20, { fullInventory: true, selectedMarket, ...options });
}

const quote = country => ({ style: "男士外套", country, currency: "CNY", activity: 110, floor: 130, costAfterSales: 90 });

test("the EU scope keeps explicitly listed country groups without inferring more sites", () => {
  assert.deepEqual(temuProductMarkets(product.country),
    ["奥地利", "比利时", "保加利亚", "捷克", "法国", "德国", "英国"]);
  const [candidate] = scopeTemuCampaignProducts([product, { ...product, id: "4", country: "英国站" }], "欧盟地区");
  assert.equal(candidate.multiSiteSku, true);
  assert.equal(temuOfferCountry(candidate, deal("法国站"), "欧盟地区"), "法国");
  assert.equal(temuOfferCountry(candidate, deal("英国站"), "欧盟地区"), null);
  assert.equal(temuOfferCountry(candidate, deal("英国站"), "欧盟地区+英国"), "英国");
  for (const label of ["", "欧盟地区", "瑞典", "法国站、德国站"])
    assert.equal(temuOfferCountry(candidate, deal(label), "欧盟地区"), null);
  assert.equal(temuOfferCountry(candidate, deal("德国站", { skuId: "99" }), "欧盟地区"), null);
});

test("forms for individual markets receive the matching country and independently enforce the declaration floor", () => {
  const data = matches([deal("法国站"), deal("德国站", { maxPrice: 129.99 }), deal("英国站")],
    (entry, offer, country) => {
      assert.equal(entry.id, offer.productId);
      return quote(country);
    });
  assert.deepEqual(data.map(({ country, formMarket, price }) => [country, formMarket, price]), [["法国", "法国站", 150]]);
  assert.deepEqual(matches([deal("法国站"), deal("FR")], (_product, _offer, country) => quote(country)), []);
  assert.deepEqual(matches([deal("法国站", { availableStock: null })], () => quote("法国")), []);
});

test("a provisional preview price needs both a live cap and live stock and reports no invented margin", () => {
  const provisional = (_product, _offer, country) => ({ country, currency: "CNY", floor: 140, provisional: true });
  const [item] = matches([deal("法国站")], provisional);
  assert.equal(item.price, 150);
  assert.equal(item.quoteSource, "preview-policy");
  assert.equal(item.margin, undefined);
  assert.equal(item.liveOfferRequired, true);
  assert.deepEqual(matches([deal("法国站", { maxPrice: 139.99 })], provisional), []);
  assert.deepEqual(matches([deal("法国站", { availableStock: 29 })], provisional), []);
  assert.deepEqual(matches([deal("")], provisional), []);
});

test("a replayed single-country inventory also checks current stock and ignores the cached cap", () => {
  const single = { ...product, country: "德国站", price: 1, stock: 0 };
  const [item] = matches([deal("DE")], (_product, _offer, country) => quote(country), "德国", [single], { requireLiveOffer: true });
  assert.equal(item.price, 150);
  assert.deepEqual(matches([deal("DE", { availableStock: null })], () => quote("德国"), "德国", [single],
    { requireLiveOffer: true }), []);
});
