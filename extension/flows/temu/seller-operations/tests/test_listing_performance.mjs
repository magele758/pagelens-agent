import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { inspectTemuListingPerformance, listingPerformanceReports, readTemuPerformance, temuListingPerformanceUrl } from "../listing-performance.js";
import { operateTemuSellerData } from "../page-state.js";

const account = "Sample Shop";
const site = "英国";
const args = { expectedUrl: temuListingPerformanceUrl, expectedAccount: account, expectedSite: site };

function fixture(body) {
  const window = new JSDOM(`<header><span class="account-info_mallInfo__A">${account}</span></header>
    <main><div class="result_mallName">其他报名商品的店铺</div>
    <section><div>汇总分析</div><button id="summary">近30日</button>统计时间：2026-11-03 ~ 2026-12-02</section>
    <section><label>商品ID查询</label><label>首次加入站点日期</label>
    <div><label>站点</label><select><option value="">请选择</option><option value="UK">英国站</option><option value="US">美国站</option></select></div>
    <button id="detail">近30日</button><button id="query">查询</button>
    <div>统计时间：2026-11-03 ~ 2026-12-02</div>
    <table><thead><tr><th rowspan="2">商品信息</th><th colspan="2">商品情况</th>
    <th>支付情况</th><th>搜索数据</th><th>推荐数据</th></tr>
    <tr><th>曝光量</th><th>点击量</th><th>支付件数</th><th>曝光量</th><th>点击量</th></tr></thead>
    <tbody>${body}</tbody></table>
    <div>共有 ${body.includes("暂无数据") ? "0" : "1"} 条</div></section></main>`, { url: temuListingPerformanceUrl }).window;
  window.Element.prototype.getClientRects = () => [{ width: 10, height: 10 }];
  Object.assign(globalThis, { window, document: window.document, location: window.location,
    getComputedStyle: window.getComputedStyle.bind(window), Event: window.Event, HTMLInputElement: window.HTMLInputElement });
  return window;
}

test("uses the product view, selects only the matching site, and preserves grouped metric meanings", () => {
  const { document } = fixture("<tr><td>样品 SKC ID：12345</td><td>7</td><td>0</td><td>0</td><td>300</td><td>1</td></tr>");
  const calls = [];
  for (const id of ["summary", "detail", "query"]) document.querySelector("#" + id).onclick = () => calls.push(id);
  assert.equal(inspectTemuListingPerformance(args).code, "site-unverified");
  assert.equal(inspectTemuListingPerformance({ ...args, action: "select-30-days" }).ok, true);
  assert.equal(inspectTemuListingPerformance({ ...args, action: "choose-site" }).ok, true);
  assert.equal(inspectTemuListingPerformance({ ...args, action: "query" }).ok, true);
  assert.deepEqual(calls, ["detail", "query"]);
  const inspected = inspectTemuListingPerformance(args);
  assert.deepEqual(inspected, { ok: true, account, site, from: "2026-11-03", through: "2026-12-02", total: 1, empty: false });
  const { records } = operateTemuSellerData({ expectedUrl: temuListingPerformanceUrl, kind: "product-performance" });
  const { traffic, sales } = listingPerformanceReports(inspected, records);
  assert.deepEqual(traffic.rows, [{ id: "12345", exposures: 7, clicks: 0, unitsSold: 0 }]);
  assert.equal(sales.grain, "SKC");
});

test("empty site-filtered data, loading screens and shop mismatch yield no synthetic metric", () => {
  const { document } = fixture("<tr><td colspan='6'>暂无数据</td></tr>");
  inspectTemuListingPerformance({ ...args, action: "choose-site" });
  assert.equal(inspectTemuListingPerformance(args).empty, true);
  assert.equal(inspectTemuListingPerformance({ ...args, expectedAccount: "Another shop" }).code, "shop-unverified");
  const loading = document.createElement("span");
  loading.dataset.testid = "beast-core-loading";
  document.querySelector("#detail").after(loading);
  assert.equal(inspectTemuListingPerformance(args).code, "loading");
  assert.equal(listingPerformanceReports(args, []).sales, undefined);
});

test("read-only runtime closes its temporary tab and explains an empty native report", async () => {
  fixture("<tr><td colspan='6'>暂无数据</td></tr>");
  const operations = [];
  const api = {
    permissions: { contains: async () => true },
    tabs: { create: async ({ url, active }) => {
      assert.equal(url, temuListingPerformanceUrl);
      assert.equal(active, false);
      return { id: 42 };
    }, get: async () => ({ url: temuListingPerformanceUrl }),
    remove: async id => operations.push("close-" + id) },
    scripting: { executeScript: async ({ target, func, args }) => {
      assert.equal(target.tabId, 42);
      operations.push(args[0].action);
      return [{ frameId: 0, result: func(...args) }];
    } },
  };
  const result = await readTemuPerformance({ api, account, site });
  assert.deepEqual(operations, ["select-30-days", "open-site", "choose-site", "query", "inspect", "close-42"]);
  assert.equal(result.traffic, undefined);
  assert.deepEqual(result.issues, ["Temu 商品级流量明细在 2026-11-03 至 2026-12-02 显示 0 条数据。"]);
});

test("locates the filter area across split and pinned tables and reports an unsupported site search", () => {
  const { document } = fixture("<tr><td colspan='6'>暂无数据</td></tr>");
  const pinned = document.createElement("table");
  pinned.innerHTML = "<thead><tr><th>商品信息</th></tr></thead>";
  const table = document.querySelector("table");
  table.querySelector("th").remove();
  table.before(pinned);
  const siteGroup = document.querySelector("select").parentElement;
  siteGroup.querySelector("select").outerHTML = '<button role="combobox" aria-controls="site-menu">请选择</button>';
  document.body.insertAdjacentHTML("beforeend", '<aside role="listbox" id="site-menu" hidden><input><span role="option">德国站</span></aside>');
  const menu = document.querySelector("#site-menu");
  siteGroup.querySelector("button").onclick = () => { menu.hidden = false; };
  menu.querySelector("input").oninput = () => { menu.querySelector("span").textContent = "无结果"; };
  assert.equal(inspectTemuListingPerformance({ ...args, action: "select-30-days" }).ok, true);
  assert.equal(inspectTemuListingPerformance({ ...args, action: "open-site" }).ok, true);
  assert.equal(inspectTemuListingPerformance({ ...args, action: "choose-site" }).code, "site-unverified");
  assert.equal(menu.querySelector("input").value, "英国");
  assert.equal(inspectTemuListingPerformance({ ...args, action: "choose-site" }).code, "site-not-offered");
});
