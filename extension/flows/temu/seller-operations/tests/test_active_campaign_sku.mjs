import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { operateTemuEffectiveCampaignSku, temuEffectiveCampaignsUrl, verifyTemuActiveCampaignSku } from "../active-campaign-sku.js";

const args = { expectedUrl: temuEffectiveCampaignsUrl, expectedAccount: "Sample Shop", expectedSite: "英国",
  skuId: "900000000012", spuId: "900000000091", today: "2026-12-03", nonce: "d8be5730-f6cc-4a67-816b-2724bbab9f39" };
const run = (action, patch = {}) => operateTemuEffectiveCampaignSku({ ...args, ...patch, action });
function rows({ product = args.spuId, site = "英国站", period = "2026-11-18 ~ 2026-12-12", sku } = {}) {
  return `<tr><td>样品 SPU ID：${product}${sku ? ` SKU ID：${sku}` : ""}</td><td>${site}</td>
    <td>¥29.00</td><td>官方大促</td><td>${period}</td><td>99</td><td>¥28.99</td></tr>`;
}
function fixture({ filtered = rows(), returnedCount = 1, baselineCount = 135, baseline = rows({ product: "900000000090" }) } = {}) {
  const window = new JSDOM(`<header><span class="account-info_mallInfo__A">Sample Shop</span></header>
    <main><div class="result_mallName">曾经报名的其他店铺</div>
      <button id="show">商品生效的活动</button><button id="other">查询</button></main>
    <section role="dialog" hidden><h2>商品生效的活动</h2>
      <div><label>ID查询</label><select><option>SPU ID</option><option>SKC ID</option><option>SKU ID</option></select>
      <input placeholder="请输入，多个请空格或逗号隔开"></div>
      <div><label>生效站点</label><select><option>请选择</option></select></div>
      <button id="search">查询</button>
      <table><thead><tr><th rowspan="2">商品信息</th><th rowspan="2">生效站点</th><th rowspan="2">日常申报价</th>
      <th colspan="4">各站点活动生效情况</th></tr>
      <tr><th>活动类型&amp;名称</th><th>场次信息</th><th>活动库存</th><th>站点生效活动申报价</th></tr></thead>
      <tbody>${baseline}</tbody></table><span id="total">共有 ${baselineCount} 条</span>
    </section>`, { url: temuEffectiveCampaignsUrl }).window;
  window.Element.prototype.getClientRects = () => [{ width: 10, height: 10 }];
  Object.assign(globalThis, { window, document: window.document, location: window.location, Event: window.Event,
    HTMLInputElement: window.HTMLInputElement, MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window) });
  const panel = document.querySelector("section");
  let searches = 0;
  document.getElementById("show").onclick = () => { panel.hidden = false; };
  document.getElementById("other").onclick = () => { assert.fail("outside drawer query pressed"); };
  document.getElementById("search").onclick = () => { searches++; };
  return {
    panel, searches: () => searches,
    receive() {
      panel.querySelector("tbody").innerHTML = filtered;
      panel.querySelector("#total").textContent = `共有 ${returnedCount} 条`;
    },
  };
}

function query() {
  for (const step of ["open", "open-type", "choose-sku", "fill", "query"])
    assert.deepEqual(run(step), { ok: true });
}

test("verifies the fresh exact SKU-filter result against its independently known SPU and current site", () => {
  const page = fixture();
  query();
  assert.equal(page.searches(), 1);
  assert.equal(run("inspect").pending, true);
  page.receive();
  const result = run("inspect");
  assert.deepEqual(result.proof, { skuId: args.skuId, spuId: args.spuId, site: "英国", activityName: "官方大促",
    from: "2026-11-18", through: "2026-12-12", source: "temu-effective-campaigns" });
  assert.equal(run("query").ok, false);
  window.close();
});

test("refuses an unchanged unfiltered table, expired activity, wrong site, and mismatched identifiers", () => {
  const unchanged = fixture({ baseline: rows(), baselineCount: 1 });
  query();
  unchanged.receive();
  assert.equal(run("inspect").pending, true);
  window.close();
  for (const options of [
    { site: "德国站" }, { product: "900000000090" }, { sku: "900000000013" },
    { period: "2026-10-18 ~ 2026-11-21" }, { period: "暂无活动" },
  ]) {
    const page = fixture({ filtered: rows(options) });
    query();
    page.receive();
    assert.equal(run("inspect").proof, null);
    window.close();
  }
});

test("readbacks are bound to the same account, same selected SKU filter, and exact returned scope", () => {
  const page = fixture();
  assert.equal(run("open", { expectedAccount: "Other Shop" }).ok, false);
  query();
  page.receive();
  assert.equal(run("inspect", { nonce: "1f7e37d1-7c0f-4aa9-8eef-d2f882947ec7" }).pending, true);
  page.panel.querySelector("input").value = "900000000013";
  assert.equal(run("inspect").pending, true);
  window.close();
});

test("opens and closes only the owned campaign results tab and emits no write action", async () => {
  const page = fixture();
  const calls = [];
  const api = {
    tabs: {
      create: async ({ url, active }) => {
        assert.equal(url, temuEffectiveCampaignsUrl);
        assert.equal(active, false);
        return { id: 42 };
      },
      get: async () => ({ url: temuEffectiveCampaignsUrl, status: "complete" }),
      remove: async id => calls.push("remove-" + id),
    },
    scripting: { executeScript: async ({ target, func, args }) => {
      assert.equal(target.tabId, 42);
      calls.push(args[0].action);
      const result = func(...args);
      if (args[0].action === "query") page.receive();
      return [{ frameId: 0, result }];
    } },
  };
  const out = await verifyTemuActiveCampaignSku({ api, account: args.expectedAccount, site: "UK",
    skuId: args.skuId, spuId: args.spuId, now: () => Date.parse("2026-12-03T03:00:00Z") });
  assert.equal(out.proof?.site, "英国");
  assert.deepEqual(calls, ["open", "open-type", "choose-sku", "fill", "query", "inspect", "remove-42"]);
  window.close();
});
