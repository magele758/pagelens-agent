import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { campaignKey, fillCampaignFromSnapshot } from "../runtime.js";
import { executeCampaignPreview } from "../../../../../integrations/cross-border/campaign-preview.js";
import { executeCrossBorderTask } from "../../../../../integrations/cross-border/task.js";

const shopId = "42";
const productId = "1003";
const skuId = "3003";
const period = "2026-11-20～2026-12-01";

// The catalogs follow the two platforms' captured structures. No live eligible nomination
// form was available in either shop, so the editable product/SKU tables below are fixtures.
function replay(
  platform,
  {
    finalGate = false, changeReference = false, wrongSku = false, missingBasis = false,
    foreignCurrency = false, unbound = false, mismatchedCountry = false, noBook = false,
    name = "回放活动", quote, marginPct = 20,
  } = {},
) {
  const isTemu = platform === "temu";
  const currency = foreignCurrency ? "THB" : "CNY";
  const price = isTemu ? 219 : 1100;
  const ceiling = isTemu ? 199 : 1000;
  const id = isTemu ? JSON.stringify(["直降促销活动", JSON.stringify([name, period])]) : "777";
  const events = { formVisits: 0, checkboxClicks: 0, submits: 0, consents: 0, writes: [], verified: 0 };
  let url = "about:blank",
    dom;
  let doc;
  const catalog = isTemu
    ? `<div class="_Wrz4-O9w">回放店铺</div>
    <div><div class="card_active_x"><span>直降促销活动</span> 长期流量注入</div><div><span>专属补贴活动</span></div></div>
    <small id="count">符合条件的活动数量：1</small>
    <table id="catalog"><tbody><tr><td>${name}</td><td>${period}</td><td>≤ 8.5折</td><td>≥ 5件</td>
    <td>0</td><td><a id="open-form">报名</a></td></tr></tbody></table>`
    : `<article data-campaign-id="777" class="CampaignGridItemWrapper---itemWrapper--abc">
    <img alt="${name}"><div class="CampaignGridItemWrapper---exhibition--abc">
    <p>商品活动</p><p>${name}</p><div>活动时间：2026/11/20 – 2026/12/01</div></div>
    <div class="CampaignGridItemWrapper---actions--abc"><a href="/portal/marketing/cmt-cb/campaign/777?cnsc_shop_id=42">查看详情</a>
    <button id="final">立即报名</button></div></article>`;
  function products() {
    const stamp = new Date(Date.now() - 86400000).toISOString().replace(/\.\d{3}Z$/u, "Z");
    const fields = [
      "商品状态",
      "商品ID",
      "SKU ID",
      "卖家SKU",
      "销售国家",
      "上架时间",
      "库存",
      "价格(" + currency + ")",
    ];
    return (
      (isTemu ? '<div class="_Wrz4-O9w">回放店铺</div>' : '') +
      '<div role="tab" aria-selected="true">' +
      (isTemu ? "在售中 1" : "架上商品(1)") +
      "</div>" +
      "<table><thead><tr>" +
      fields.map((s) => "<th>" + s + "</th>").join("") +
      "</tr></thead><tbody><tr>" +
      ["已上架", productId, skuId, "REAL-SUPPLIER-SKU", mismatchedCountry ? "法国" : "德国", stamp, "12", price]
        .map((v) => "<td>" + v + "</td>")
        .join("") +
      "</tr></tbody></table>"
    );
  }
  function form() {
    events.formVisits++;
    if (finalGate && events.formVisits > 1)
      return (
        '<div role="dialog"><h2>' + name + '</h2><button id="consent">同意活动规则，立即报名</button></div>'
      );
    const headers = [
      "商品ID",
      "SKU ID",
      "Campaign Price (" + currency + ")",
      "Campaign Stock",
      "Reference Price (" + currency + ")",
      "最高申报价(" + currency + ")",
    ];
    const reference = changeReference && events.formVisits > 1 ? price - 10 : price;
    const row = (product, sku) =>
      '<tr data-sku="' +
      sku +
      '"><td>' +
      product +
      "</td><td>" +
      sku +
      '</td><td><input type="text"></td><td><input type="number"><input type="checkbox"></td><td>' +
      (missingBasis ? "—" : reference) +
      "</td><td>" +
      (missingBasis ? "—" : ceiling) +
      "</td></tr>";
    return (
      '<div role="dialog"><h2>' +
      name +
      "</h2><form><table><thead><tr>" +
      headers.map((s) => "<th>" + s + "</th>").join("") +
      "</tr></thead><tbody>" +
      row(productId, wrongSku ? "3999" : skuId) +
      row("9999", "8888") +
      '</tbody></table><button id="final" type="submit">提交报名</button></form></div>'
    );
  }
  function wire() {
    doc.querySelector("#final")?.addEventListener("click", () => events.submits++);
    doc.querySelector("#consent")?.addEventListener("click", () => events.consents++);
    doc.querySelector("form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      events.submits++;
    });
    doc.querySelector("#open-form")?.addEventListener("click", () => {
      doc.body.innerHTML = form();
      wire();
    });
    for (const label of doc.querySelectorAll(".card_active_x span,.card_active_x + div span")) {
      label.addEventListener("click", () => {
        const isDirect = label.textContent === "直降促销活动";
        for (const sibling of label.parentElement.parentElement.children) sibling.className = "";
        label.parentElement.className = "card_active_x";
        doc.querySelector("#catalog").hidden = !isDirect;
        doc.querySelector("#count").textContent = "符合条件的活动数量：" + (isDirect ? "1" : "0");
      });
    }
    for (const n of doc.querySelectorAll("input")) {
      const row = n.closest("tr").dataset.sku;
      if (n.type === "checkbox") n.addEventListener("click", () => events.checkboxClicks++);
      else n.addEventListener("change", () => events.writes.push([row, n.type, n.value]));
    }
  }
  function navigate(to) {
    url = to;
    const p = new URL(to).pathname;
    const html =
      p === "/goods/list" || p === "/portal/product/list/all"
        ? products()
        : p.startsWith("/portal/marketing/cmt-cb/campaign/")
          ? form()
          : catalog;
    dom = new JSDOM(html, { url, runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.getClientRects = function () {
      return this.closest("[hidden]") ? [] : [{}];
    };
    doc = dom.window.document;
    wire();
  }
  const cache = {
    [campaignKey]: { shopId, platforms: [{ platform, campaigns: [{ id }] }] },
    "pagelens.temuHosted.pricing.bindings": unbound ? [] : [{alias:"real-supplier-sku",style:"连帽衫",country:"德国"}],
    ...(!noBook && {"pagelens.temuHosted.pricing.book":{ quotes:[{
      style:"连帽衫",country:"德国",currency:"CNY",listing:210,floor:175,activity:155,costAfterSales:105,...quote,
    }]}}),
  };
  const browser = {
    permissions: { contains: async () => true },
    storage: { local: { get: async () => cache } },
    tabs: {
      create: async () => ({ id: 9, windowId: 1 }),
      get: async () => ({ id: 9, url, windowId: 1 }),
      update: async (_, props) => {
        if (props.url) navigate(props.url);
        return { id: 9, url, windowId: 1 };
      },
      remove: async () => {},
    },
    windows: { update: async () => {} },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        assert.equal(target.tabId, 9);
        const value = dom.window.eval("(" + func.toString() + ")")(...args);
        if (func.name === "campaignPage" && args[0].action === "verify") events.verified++;
        return [{ frameId: 0, result: JSON.parse(JSON.stringify(value)) }];
      },
    },
  };
  async function run() {
    const old = globalThis.chrome;
    globalThis.chrome = browser;
    try {
      return await fillCampaignFromSnapshot({ platform, id, windowId: 1, marginPct }, { shopId });
    } finally {
      globalThis.chrome = old;
    }
  }
  async function runBot(phase, approved, campaignRef) {
    const old = globalThis.chrome;
    globalThis.chrome = browser;
    try {
      const signal = new AbortController().signal;
      return await executeCrossBorderTask({
        action: "campaign_preview",
        approved,
        params: { platform, phase, shopName: "回放店铺", minMargin: marginPct, ...(campaignRef && { campaignRef }) },
      }, { signal }, {
        campaign: (params, context) => executeCampaignPreview(params, context, {
          session: async () => ({
            name: "回放店铺", tab: { windowId: 1 }, release: async () => {},
          }),
        }),
      });
    } finally {
      globalThis.chrome = old;
    }
  }
  return {
    run,
    runBot,
    events,
    get doc() {
      return doc;
    },
  };
}
test("Bot activity dispatch reads the actual form controls, pre-fills verified SKU and never submits", async () => {
  const s = replay("temu");
  const scan = await s.runBot("scan");
  assert.equal(scan.status, "completed");
  assert.equal(scan.data.eligibleCampaigns.length, 1);
  assert.deepEqual(s.events.writes, []);
  const ref = scan.data.eligibleCampaigns[0].ref;
  const result = await s.runBot("prefill", true, ref);
  assert.equal(result.status, "completed");
  assert.equal(result.data.form.filledCount, 1);
  assert.deepEqual(s.events.writes, [[skuId, "text", "186.15"], [skuId, "number", "5"]]);
  assert.equal(s.events.checkboxClicks, 1);
  assert.equal(s.events.verified, 1);
  assert.equal(s.events.consents + s.events.submits, 0);
  assert.equal(s.doc.querySelector('[data-sku="8888"] input').value, "");
});
for (const platform of ["temu", "shopee"]) {
  test(
    platform +
      " public prefill rematches the SKU, reads back price and stock, and leaves submission untouched",
    async () => {
      const s = replay(platform);
      const result = await s.run();
      assert.equal(result.status, "prefilled");
      const qty = platform === "temu" ? 5 : 1;
      const expectedPrice = platform === "temu" ? 186.15 : 1000;
      assert.deepEqual(result.filled, [{ productId, skuId, price: expectedPrice, quantity: qty }]);
      assert.deepEqual(s.events.writes, [
        [skuId, "text", String(expectedPrice)],
        [skuId, "number", String(qty)],
      ]);
      assert.equal(s.events.verified, 1);
      assert.equal(s.events.checkboxClicks, 1);
      assert.equal(s.events.submits + s.events.consents, 0);
      assert.equal(s.doc.querySelector('[data-sku="8888"] input').value, "");
      assert.equal(s.doc.querySelector('[data-sku="8888"] input[type=checkbox]').checked, false);
    },
  );
}
test("the real Temu consent wording blocks the final revisit", async () => {
  const s = replay("temu", { finalGate: true });
  const receipt = await s.run();
  assert.equal(receipt.status, "blocked");
  assert.match(receipt.issues.join(" "), /同意规则/u);
  assert.deepEqual(s.events.writes, []);
  assert.equal(s.events.submits + s.events.consents, 0);
});
test("Shopee stops before writing when the official reference changes on navigation", async () => {
  const s = replay("shopee", { changeReference: true });
  const receipt = await s.run();
  assert.equal(receipt.status, "blocked");
  assert.match(receipt.issues.join(" "), /重新核价/u);
  assert.deepEqual(s.events.writes, []);
  assert.equal(s.events.submits + s.events.consents, 0);
});
test("Shopee does not touch a different SKU of the same product or infer a missing price basis", async () => {
  for (const options of [{ wrongSku: true }, { missingBasis: true }]) {
    const s = replay("shopee", options);
    await assert.rejects(s.run(), /没有同时满足/u);
    assert.deepEqual(s.events.writes, []);
    assert.equal(s.events.submits + s.events.consents, 0);
  }
});

test("no matched country, foreign price currency or missing workbook blocks all form writes", async () => {
  for (const cases of [{foreignCurrency:true},{unbound:true},{mismatchedCountry:true},{noBook:true}]) {
    const s = replay("shopee", cases);
    await assert.rejects(s.run(), /没有同时满足|导入核价表/u);
    assert.deepEqual(s.events.writes, []);
    assert.equal(s.events.submits + s.events.consents, 0);
  }
});

test("the formal Temu fill reads the exact German jacket traffic quote and never uses the normal bid price", async () => {
  const quote = {traffic:143,startupTraffic:115,floor:162.5,selling:130,costAfterSales:102.81,activity:null};
  const regular = replay("temu", {name:"德国流量加速",quote});
  assert.deepEqual((await regular.run()).filled, [{productId,skuId,price:143,quantity:5}]);
  assert.equal(regular.events.verified, 1);
  assert.equal(regular.events.consents + regular.events.submits, 0);
  const launch = replay("temu", {name:"德国起量流量加速",quote});
  await assert.rejects(launch.run(), /目标毛利/u);
  assert.deepEqual(launch.events.writes, []);
  const lowerTarget = replay("temu", {name:"德国起量流量加速",quote,marginPct:10});
  assert.deepEqual((await lowerTarget.run()).filled, [{productId,skuId,price:115,quantity:5}]);
  assert.equal(lowerTarget.events.consents + lowerTarget.events.submits, 0);
  const unpriced = replay("temu", {name:"黑五促销",quote});
  await assert.rejects(unpriced.run(), /没有同时满足/u);
  assert.deepEqual(unpriced.events.writes, []);
});
