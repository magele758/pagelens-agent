import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { applyVerifiedFormRules, campaignRules, collectHostedCampaigns } from "../platform.js";
import { campaignPage } from "../pages.js";
import { campaignMatches } from "../costs.js";

function fixture(html, url) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getClientRects = function () {
    return this.hidden ? [] : [{}];
  };
  return {
    doc: dom.window.document,
    read: (request) =>
      dom.window.eval("(" + campaignPage.toString() + ")")({ expectedUrl: url, ...request }),
  };
}
const catalog = "https://agentseller.temu.com/activity/marketing-activity";
const goods = "https://seller.shopee.cn/portal/product/list/all?cnsc_shop_id=42";
test("observed Temu thresholds distinguish minimum discount from the price ratio", () => {
  const rules = campaignRules({ 申报条件: "≤ 8.5折", 库存条件: "≥ 30个" });
  assert.equal(rules.minDiscountPct, 15);
  assert.equal(rules.minQuantity, 30);
  assert.equal(rules.confirmed, false);
  assert.equal(campaignRules({ 申报条件: "详见商品提报列表" }).minDiscountPct, null);
  assert.equal(campaignRules({ 申报条件: "≤ CNY 28.9" }).maxPrice, 28.9);
});
test("created goods and other shops cannot become recent live matches", () => {
  const rows =
    "<tbody><tr><td>已上架</td><td>123</td><td>345</td><td>local-1</td><td>2026-11-25 09:00:00</td><td>20</td><td>49</td></tr></tbody>";
  const table = (label) =>
    "<table><thead><tr>" +
    ["商品状态", "商品ID", "SKU ID", "卖家SKU", label, "库存", "价格(THB)"]
      .map((v) => "<th>" + v + "</th>")
      .join("") +
    "</tr></thead>" +
    rows +
    "</table>";
  const req = { platform: "shopee", action: "list", now: Date.parse("2026-11-27T05:00:00Z") };
  const created = fixture(table("创建时间"), goods);
  assert.equal(created.read(req).products.length, 0);
  assert.equal(created.read({ ...req, expectedUrl: goods.replace("42", "24") }).ok, false);
  const listed = fixture(table("上架时间(UTC+7)"), goods);
  const out = listed.read(req);
  assert.equal(out.products.length, 1);
  assert.equal(out.products[0].listedAt, "2026-11-25T02:00:00.000Z");
  assert.equal(out.products[0].currency, "THB");
  assert.equal(out.products[0].sourceSku, "local-1");
  assert.equal(listed.read({ ...req, now: Date.parse("2026-12-10T05:00:00Z") }).products.length, 0);
  assert.equal(fixture("<span>架上商品(0)</span>" + table("创建时间"), goods).read(req).empty, true);
});
test("the observed Temu consent gate never proceeds; editable rows are matched and read back per SKU", () => {
  const blocked = fixture("<button>同意活动规则，立即报名</button>", catalog);
  let consent = 0;
  blocked.doc.querySelector("button").onclick = () => consent++;
  assert.equal(blocked.read({ action: "form", platform: "temu", name: "清仓甩卖" }).gate, true);
  assert.equal(consent, 0);
  const { doc, read } = fixture(
    '<div role="dialog"><h2>清仓甩卖</h2><table><thead><tr>' +
      ["商品ID", "SKU ID", "活动申报价(CNY)", "活动库存", "申报价上限(CNY)"]
        .map((x) => "<th>" + x + "</th>")
        .join("") +
      '</tr></thead><tbody><tr><td>103</td><td>303</td><td><input type="text"></td><td><input type="number"><input type="checkbox"></td><td>68</td></tr></tbody></table><button>确认报名</button></div>',
    catalog,
  );
  let submits = 0;
  doc.querySelector("button").onclick = () => submits++;
  const request = { action: "form", platform: "temu", name: "清仓甩卖" };
  const item = { productId: "103", skuId: "303", price: 58, currency: "CNY", quantity: 10 };
  assert.equal(read(request).offers[0].maxPrice, 68);
  for (const patch of [{ price: 69 }, { skuId: "666" }, { currency: "USD" }])
    assert.equal(read({ ...request, wanted: [{ ...item, ...patch }] }).ok, false);
  assert.equal(read({ ...request, wanted: [item] }).filled.length, 1);
  assert.equal(read({ ...request, action: "verify", wanted: [item] }).filled.length, 1);
  doc.querySelector("input").value = "0";
  assert.equal(read({ ...request, action: "verify", wanted: [item] }).ok, false);
  assert.equal(submits, 0);
});

test("grouped Temu nomination rows support a 260-SKU fill on the exact seller form without submitting", () => {
  const headers = ["商品ID", "SKU ID", "活动申报价(CNY)", "活动库存", "申报价上限(CNY)", "建议申报价(CNY)", "可用库存"];
  const items = Array.from({ length: 260 }, (_, index) => ({
    productId: "101", skuId: String(5000 + index), price: 28, quantity: 30, currency: "CNY", quoteSource: "seller-suggestion",
  }));
  const rows = items.map(({ skuId }, index) => `<tr>${index === 0 ? '<td rowspan="260">101</td>' : ''}
    <td>${skuId}</td><td><input type="text"></td><td><input type="number"><input type="checkbox"></td><td>35</td><td>28</td><td>50</td></tr>`);
  const { doc, read } = fixture(`<span class="_Wrz4-O9w">Sample Shop A</span><div role="dialog"><h2>UK 新品</h2>
    <form><table><thead><tr>${headers.map(label => `<th>${label}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>
    <button type="submit">提交报名</button></form></div>`, catalog);
  let submits = 0;
  doc.querySelector("form").onsubmit = () => { submits++; return false; };
  const request = { action: "form", platform: "temu", name: "UK 新品", expectedAccount: "Sample Shop A" };
  assert.equal(read(request).offers.length, 260);
  assert.equal(read({ ...request, expectedAccount: "另一家", wanted: items }).ok, false);
  assert.equal(read({ ...request, wanted: items.map(item => ({ ...item, price: 29 })) }).ok, false);
  assert.equal(read({ ...request, wanted: items }).filled.length, 260);
  assert.equal(read({ ...request, action: "verify", wanted: items }).filled.length, 260);
  assert.equal(submits, 0);
});

test("a rendered table cannot finish collection before the asynchronously loaded live count", async () => {
  const previous = globalThis.chrome;
  let url,
    reads = 0;
  globalThis.chrome = {
    tabs: {
      update: async (_, target) => {
        url = target.url;
      },
      get: async () => ({ url }),
    },
    scripting: {
      executeScript: async ({ func }) => {
        const result =
          func.name === "readShopeeCampaigns"
            ? {
                kind: "campaign-catalog",
                meta: { shopId: "42", tabs: [{ label: "可报名" }] },
                rows: [],
                warnings: [],
              }
            : ++reads === 1
              ? { ok: true, hasLiveTab: false, products: [], reason: "表格已出现，计数尚未载入" }
              : { ok: true, empty: true, products: [], reason: "架上商品为 0" };
        return [{ frameId: 0, result }];
      },
    },
  };
  try {
    const result = await collectHostedCampaigns({ platform: "shopee", tabId: 12, shopId: "42" });
    assert.equal(result.coverage.products, true);
    assert.ok(result.issues.includes("架上商品为 0"));
    assert.equal(reads, 2);
  } finally {
    globalThis.chrome = previous;
  }
});

test("plain discount language does not claim the current selling price is its basis", () => {
  for (const [fields, expected] of [
    [{ 申报条件: "≤ 7折" }, undefined],
    [{ 申报条件: "≤ 7折", 折扣基准: "近30日历史价格" }, undefined],
    [{ 申报条件: "≤ 7折", 折扣基准: "非当前售价" }, undefined],
    [{ 申报条件: "≤ 当前售价的7折" }, "current-price"],
    [{ 申报条件: "≤7折（相对当前售价）" }, "current-price"],
    [{ 申报条件: "≤ 7折", 折扣基准: "当前售价" }, "current-price"],
  ]) {
    const rules = campaignRules(fields);
    assert.equal(rules.minDiscountPct, 30);
    assert.equal(rules.discountBasis, expected);
  }
});
test("priced campaign rows require same-currency reference evidence or a published price ceiling", () => {
  const table = (refCode, reference, ceiling = "—") =>
    '<div role="dialog"><h2>清仓甩卖</h2><table><thead><tr>' +
    [
      "商品ID",
      "SKU ID",
      "活动申报价(CNY)",
      "活动库存",
      "Reference Price (" + refCode + ")",
      "最高申报价(CNY)",
    ]
      .map((t) => "<th>" + t + "</th>")
      .join("") +
    '</tr></thead><tbody><tr><td>103</td><td>303</td><td><input></td><td><input type="number"></td>' +
    "<td>" +
    reference +
    "</td><td>" +
    ceiling +
    "</td></tr></tbody></table></div>";
  const req = { action: "form", platform: "temu", name: "清仓甩卖" };
  const parse = (html) => fixture(html, catalog).read(req);
  const base = { 申报条件: "≤ 7折", 库存条件: "≥ 10个" };
  const verified = (html, fields = base) => {
    const c = { platform: "temu", rules: campaignRules(fields) };
    applyVerifiedFormRules(c, parse(html));
    return c;
  };
  assert.equal(verified(table("CNY", "—")).rules.confirmed, false);
  const ref = verified(table("CNY", "CNY 120.50"));
  assert.equal(ref.offers[0].referencePrice, 120.5);
  assert.equal(ref.offers[0].currency, "CNY");
  assert.equal(ref.rules.confirmed, true);
  assert.equal(ref.rules.discountBasis, undefined);
  assert.equal(verified(table("USD", "USD 120.50")).offers.length, 0);
  assert.equal(verified(table("CNY", "USD 120.50")).offers.length, 0);
  const capped = verified(table("CNY", "—", "CNY 63.25"));
  assert.equal(capped.offers[0].maxPrice, 63.25);
  assert.equal(capped.rules.confirmed, true);
  const explicit = verified(table("CNY", "—").replace("<table>", "<p>折扣基准：当前售价</p><table>"));
  assert.equal(explicit.rules.discountBasis, "current-price");
  assert.equal(explicit.rules.confirmed, true);
  const contradictory = verified(
    table("CNY", "—").replace("<table>", "<p>折扣基准：历史最低价</p><table>"),
    { ...base, 折扣基准: "当前售价" },
  );
  assert.equal(contradictory.rules.discountBasis, undefined);
  assert.equal(contradictory.rules.confirmed, false);
});

test("ten-tenths discount accepts a verified price ceiling but cannot establish a price by itself", () => {
  const now = Date.parse("2026-11-27T00:00:00Z");
  const product = {
    id: "123",
    skuId: "345",
    sourceSku: "PL-POD-601099767587145",
    listed: true,
    listedAt: new Date(now - 86400000).toISOString(),
    currency: "CNY",
    price: 219,
    stock: 12,
  };
  function check(cap, referencePrice = null) {
    const campaign = {
      id: "campaign",
      platform: "temu",
      rules: campaignRules({ 申报条件: "≤ 10折", 库存条件: "≥ 5件" }),
    };
    const offer = {
      productId: product.id,
      skuId: product.skuId,
      currency: "CNY",
      referencePrice,
      maxPrice: cap,
    };
    applyVerifiedFormRules(campaign, { offers: [offer] });
    return {
      confirmed: campaign.rules.confirmed,
      matches: campaignMatches({ campaigns: [campaign], products: [product] }, () => ({style:"测试款",country:"美国",currency:"CNY",activity:170,listing:219,costAfterSales:125}), now),
    };
  }
  assert.equal(check(199).matches[0].price, 199);
  assert.equal(check(199, 189).matches[0].price, 189);
  assert.equal(check(null, 219).confirmed, false);
  assert.deepEqual(check(null, 219).matches, []);
  assert.deepEqual(check(null).matches, []);
});

test("Germany jacket worksheet prices are exclusive to matching campaign types and guard actual margin", () => {
  const now = Date.UTC(2026,10,27);
  const product = { id:"p",skuId:"v",sourceSku:"德夹克",listed:true,listedAt:new Date(now-1000).toISOString(),currency:"CNY",price:185,stock:20 };
  const quote = { style:"夹克", country:"德国", currency:"CNY", listing:180, floor:162.5, selling:130,
    traffic:143, startupTraffic:115, costAfterSales:102.81, activity:null };
  const compute = (name, margin, cap=180, changes={}, metadata={}) => {
    const campaign = { id:"c",name,eligibleIds:["p"],rules:{confirmed:true,currency:"CNY",maxPrice:cap,minQuantity:5,...metadata},
      offers:[{productId:"p",skuId:"v",currency:"CNY",maxPrice:cap}] };
    return campaignMatches({campaigns:[campaign],products:[product]},()=>({...quote,...changes}),now,margin);
  };
  const [traffic] = compute("德国流量加速活动",20);
  assert.equal(traffic.price,143);
  assert.equal(traffic.margin,28.10);
  assert.equal(compute("起量流量加速活动",20).length,0);
  assert.equal(compute("起量流量加速活动",10)[0].price,115);
  assert.equal(compute("德国流量加速活动",20,140).length,0);
  assert.equal(compute("圣诞促销，享受大流量曝光",20).length,0);
  assert.equal(compute("德国流量加速活动",20,180,{costAfterSales:null}).length,0);
  assert.equal(compute("圣诞促销",20,180,{}, {evidence:["活动类型：流量加速"]})[0].price,143);
  assert.equal(compute("流量加速或起量流量加速",20).length,0);
});
