import assert from "node:assert/strict";
import test from "node:test";
import { createTemuCampaignRuleCache, createTemuPublicCampaignCatalog, temuRegistrationWindow } from "../campaign-rule-cache.js";

const now = Date.parse("2026-12-02T07:00:00Z");
const campaign = { platform: "temu", account: "Sample Shop A", section: "直降促销活动", recordId: "special-5",
  action: "活动详情", name: "专题活动 - 圣诞", dates: "2026-12-01 ～ 2026-12-02" };
const listedFields = { 申报条件: "≤8折", 库存条件: "≥30件" };

function setup() {
  let parses = 0;
  const stored = {};
  const storage = {
    async get(query) {
      return Object.fromEntries([].concat(query).map(key => [key, structuredClone(stored[key])]));
    },
    async set(updates) { Object.assign(stored, structuredClone(updates)); },
  };
  const parseRules = () => {
    parses++;
    return { confirmed: true, minQuantity: 30, minDiscountPct: 20, requirements: ["≥30件"],
      offers: [{ skuId: "private-product-id", price: 32.99, availableStock: 48 }] };
  };
  const open = (settings = {}) => createTemuCampaignRuleCache({ shopName: campaign.account, site: "英国站", now, storage, ...settings });
  return { open, parseRules, stored, storage, parses: () => parses };
}

test("reuses advisory metadata only for the currently verified shop, site, activity and rules", async () => {
  const { open, parseRules, stored, parses } = setup();
  const first = await open();
  assert.equal(first.observe(campaign, listedFields, parseRules).confirmed, false);
  assert.deepEqual(first.stats, { hits: 0, refreshed: 1 });
  await first.save();
  assert.doesNotMatch(JSON.stringify(stored), /private-product-id|availableStock|32\.99/u);

  const again = await open({ now: now + 1000 });
  assert.equal(again.observe(campaign, listedFields, parseRules).minQuantity, 30);
  assert.equal(parses(), 1);
  assert.deepEqual(again.stats, { hits: 1, refreshed: 0 });
  again.observe(campaign, { ...listedFields, 库存条件: "≥50件" }, parseRules);
  again.observe({ ...campaign, action: undefined }, listedFields, parseRules);
  assert.equal(parses(), 3);

  const otherSite = await open({ site: "美国站" });
  const otherShop = await open({ shopName: "Another shop" });
  otherSite.observe(campaign, listedFields, parseRules);
  otherShop.observe(campaign, listedFields, parseRules);
  assert.equal(otherSite.stats.hits, 0);
  assert.equal(otherShop.stats.hits, 0);
  assert.equal(parses(), 5);
});

test("expires warm metadata and checks activity windows before reuse", async () => {
  const { open, parseRules, parses } = setup();
  const first = await open();
  first.observe(campaign, listedFields, parseRules);
  await first.save();
  const expired = await open({ now: now + 20 * 60_000 });
  expired.observe(campaign, listedFields, parseRules);
  assert.deepEqual(expired.stats, { hits: 0, refreshed: 1 });

  const beyondWindow = await open({ now: Date.parse("2026-12-02T10:10:00Z") });
  beyondWindow.observe(campaign, listedFields, parseRules);
  beyondWindow.observe({ ...campaign, dates: "2026-11-31 至 2026-12-04" }, listedFields, parseRules);
  assert.deepEqual(beyondWindow.stats, { hits: 0, refreshed: 0 });
  assert.equal(parses(), 4);
});

const url = "https://agentseller.temu.com/activity/marketing-activity";
const publicCampaign = (patch = {}) => {
  const current = { ...campaign, name: "官方大促", dates: "长期有效", ...patch };
  return { ...current, recordId: JSON.stringify([current.name, current.dates.replace(/\s/gu, "")]) };
};

test("shares same-day public catalog hints by region and keeps store controls out of cross-shop reuse", async () => {
  const { storage, stored } = setup();
  const catalog = async (params = {}) => createTemuPublicCampaignCatalog({
    shopName: campaign.account, site: "欧盟地区", now, storage, ...params,
  });
  const first = await catalog();
  assert.equal(first.read(url), null);
  first.record([publicCampaign({
    action: "报名",
    registrationOpen: true,
    readableView: false,
    eligibleIds: ["secret-id"],
    offers: [{ skuId: "secret-id" }],
    rules: { confirmed: true, minQuantity: 30, eligibleSkuIds: ["secret-id"] },
  })], 1);
  await first.save();
  const shared = Object.entries(stored).find(([key]) => key.includes("publicCampaignCatalog"))[1];
  assert.doesNotMatch(JSON.stringify(shared), /Sample Shop|secret-id|registrationOpen|readableView|eligibleIds|offers|报名/u);

  const same = await catalog({ now: now + 161_000 });
  assert.equal(same.read(url)[0].readableView, false);
  const foreign = await catalog({ shopName: "Another shop", site: "欧区" });
  const [item] = foreign.read(url);
  assert.equal(item.account, "Another shop");
  assert.equal(item.rules.confirmed, false);
  assert.equal(item.rules.minQuantity, 30);
  assert.equal(item.readableView, undefined);
  assert.equal(item.action, undefined);
  assert.equal(item.registrationOpen, undefined);
  assert.deepEqual(item.eligibleIds, []);
  assert.deepEqual(item.offers, []);
  assert.equal(foreign.stats.regionalCatalogHit, true);
  assert.equal(foreign.stats.publicCampaigns, 1);
  assert.deepEqual(foreign.stats.sections["直降促销活动"], { source: "region-cache", rows: 1 });

  assert.equal((await catalog({ site: "英国站" })).read(url), null);
  assert.equal((await catalog({ site: "欧盟地区+英国" })).read(url), null);
  assert.equal((await catalog({ now: Date.parse("2026-12-02T16:00:00Z") })).read(url), null);
});

test("rejects incomplete or duplicate catalogs and does not share targeted or invite metadata", async () => {
  const { storage } = setup();
  const fetch = (shopName = campaign.account) => createTemuPublicCampaignCatalog({ shopName, site: "英国站", now, storage });
  const cache = await fetch();
  cache.record([publicCampaign()], 2);
  cache.record([publicCampaign(), publicCampaign()], 2);
  cache.record([publicCampaign({ section: "邀约活动" })], 1);
  await cache.save();
  assert.equal((await fetch()).read(url), null);

  cache.record([publicCampaign(), publicCampaign({ name: "商家专属活动" })], 2);
  cache.record([publicCampaign({ name: "另外一个邀约活动", section: "邀约活动", offers: [{ skuId: "private-sku" }] })], 1, "邀约活动");
  await cache.save();
  const same = await fetch();
  assert.deepEqual(same.read(url).map(item => item.name), ["官方大促", "商家专属活动"]);
  assert.deepEqual(same.read(url, "邀约活动")[0].offers, []);
  assert.deepEqual(same.stats.sections["邀约活动"], { source: "shop-cache", rows: 1 });
  const foreign = await fetch("Another shop");
  assert.deepEqual(foreign.read(url).map(item => item.name), ["官方大促"]);
  assert.equal(foreign.read(url, "邀约活动"), null);
});

test("keeps non-expiring public campaigns when other captured cards close during the same day", async () => {
  const { storage } = setup();
  const fetch = (at) => createTemuPublicCampaignCatalog({ shopName: campaign.account, site: "英国站", now: at, storage });
  const cache = await fetch(now);
  cache.record([publicCampaign(), publicCampaign({ name: "专题活动", dates: "2026-12-01 ～ 2026-12-02" })], 2);
  await cache.save();
  const reopened = await fetch(Date.parse("2026-12-02T12:00:00Z"));
  assert.deepEqual(reopened.read(url).map(row => row.name), ["官方大促"]);
});

test("preserves a verified upcoming enrollment window only for the same shop and refreshes legacy or expired evidence", async () => {
  const { storage, stored } = setup();
  const catalog = (shop = campaign.account, at = now) =>
    createTemuPublicCampaignCatalog({ shopName: shop, site: "欧盟地区", now: at, storage });
  const cache = await catalog();
  const quote = publicCampaign({ name: "冬季专题", dates: "2026-12-04 ～ 2026-12-12",
    ...temuRegistrationWindow({ action: "活动详情", canRegister: true, fields: { 报名截止: "2小时后截止" } }, now) });
  const verified = { requireShopRegistration: true };
  cache.record([quote], 1);
  await cache.save();
  assert.equal((await catalog()).read(url, "直降促销活动", verified)[0].registrationOpen, true);
  const foreign = await catalog("另一家店铺");
  assert.equal(foreign.read(url)[0].registrationOpen, undefined);
  assert.equal(foreign.read(url, "直降促销活动", verified), null);
  assert.equal((await catalog(campaign.account, now + 20 * 60_000)).read(url, "直降促销活动", verified), null);
  const key = Object.keys(stored).find(key => key.includes("campaignViewHints"));
  delete stored[key].sections["直降促销活动"][0].registrationCheckedUntil;
  assert.equal((await catalog()).read(url, "直降促销活动", verified), null);
  assert.deepEqual(temuRegistrationWindow({ action: "活动详情", fields: { 报名截止: "3天后截止" } }, now), {});
  assert.deepEqual(temuRegistrationWindow({ canRegister: true, fields: { 报名截止: "已截止" } }, now), {});
  assert.equal(temuRegistrationWindow({ canRegister: true, fields: { 报名截止: "2分钟后截止" } }, now).registrationCheckedUntil, now + 60000);
});
