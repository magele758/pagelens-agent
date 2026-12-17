import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { operateTemuSellerData } from "../page-state.js";
import { operateTemuEnrollment } from "../enrollment.js";
import { bindTemuSellerOperationsPanel } from "../panel.js";
import { canReadTemuSellerData, readTemuSellerData, temuSellerCsv } from "../runtime.js";
import { isTemuEnrollmentPage, temuSellerDataPage } from "../routes.js";
import { openTemuWorkflowTab } from "../../workflow-tab.js";

const seller = "https://agentseller.temu.com";
const goods = seller + "/goods/list";
const orders = seller + "/mmsos/orders.html";
const campaigns = seller + "/activity/marketing-activity";
const signup = campaigns + "/detail";
const finance = "https://seller.kuajingmaihuo.com/labor/account";

function fixture(url, markup) {
  const dom = new JSDOM("<title>Temu 商家后台</title><main>" + markup + "</main>", {
    url,
    pretendToBeVisual: true,
  });
  for (const name of ["document", "location", "getComputedStyle", "HTMLTableElement", "HTMLSelectElement", "HTMLInputElement", "Event"]) {
    const value = dom.window[name];
    globalThis[name] = name === "getComputedStyle" ? value.bind(dom.window) : value;
  }
  return dom;
}

const read = (url, kind, args) => operateTemuSellerData({ expectedUrl: url, kind, ...args });
assert.equal(temuSellerDataPage(goods)?.kind, "products");
assert.equal(temuSellerDataPage(orders)?.kind, "orders");
assert.equal(temuSellerDataPage(campaigns + "/result")?.kind, "campaigns");
assert.equal(temuSellerDataPage("https://ads.temu.com/index.html?source=2")?.kind, "marketing");
assert.equal(temuSellerDataPage("https://seller.kuajingmaihuo.com/labor/bill")?.kind, "finance");
assert.equal(temuSellerDataPage("https://agentseller.temu.com.evil.invalid/goods/list"), null);
assert.equal(temuSellerDataPage("https://untrusted@agentseller.temu.com/goods/list"), null);
assert.equal(canReadTemuSellerData(goods, "orders"), false);
assert.equal(isTemuEnrollmentPage(signup), true);
assert.equal(isTemuEnrollmentPage(campaigns + "/auto-sign"), false);

{
  const dom = fixture(goods, [
    "<h1>商品列表</h1>",
    "<section><div><table><thead>",
    "<tr><th rowspan='2'>商品信息</th><th rowspan='2'>SKU ID</th><th colspan='2'>包装</th><th rowspan='2'>操作</th></tr>",
    "<tr><th>体积</th><th>重量</th></tr>",
    "</thead></table></div>",
    "<div><table><tbody>",
    "<tr><td rowspan='2'>夹克</td><td>1001</td><td>30×20×5</td><td>200g</td><td>编辑</td></tr>",
    "<tr><td>1002</td><td>35×24×5</td><td>250g</td><td>删除</td></tr>",
    "</tbody></table></div></section>",
    "<ul data-testid='beast-core-pagination'><li class='PGT_pagerItemActive_5-125-0'>1</li><li data-testid='beast-core-pagination-next'>→</li></ul>",
  ].join("\n"));
  const first = read(goods, "products");
  assert.equal(first.ok, true);
  assert.equal(first.records.length, 2);
  assert.deepEqual(first.records[1].fields, { 商品信息: "夹克", "SKU ID": "1002", "包装 / 体积": "35×24×5", "包装 / 重量": "250g" });
  assert.equal(first.page, 1);
  let clicks = 0;
  document.querySelector("[data-testid='beast-core-pagination-next']").addEventListener("click", () => clicks++);
  assert.equal(read(goods, "products", { action: "next-page", expectedPageKey: "stale" }).ok, false);
  assert.equal(clicks, 0);
  assert.equal(read(goods, "products", { action: "next-page", expectedPageKey: first.pageKey }).ok, true);
  assert.equal(clicks, 1);
  dom.window.close();
}

{
  const dom = fixture(goods, `<span class="account-info_mallInfo__test">测试店铺</span>
    <div role="tablist"><button role="tab" aria-selected="true">全部 (4,420)</button><button role="tab">在售 (4,420)</button></div>
    <table><thead><tr><th>商品信息</th><th>SKU ID</th><th>操作</th></tr></thead>
    <tbody><tr><td>测试商品 SPU ID: 101 SKC ID: 102</td><td>103</td><td><button id="delete">删除</button></td></tr></tbody></table>
    <ul data-testid="beast-core-pagination"></ul>`);
  const previousWindow = globalThis.window;
  globalThis.window = dom.window;
  document.querySelector('[class*="account-info_mallInfo__"]').getClientRects = () => [{}];
  const list = document.querySelector('[data-testid="beast-core-pagination"]');
  const clicks = [];
  list.addEventListener("click", event => clicks.push(event.target.dataset.control || event.target.textContent));
  document.getElementById("delete").addEventListener("click", () => assert.fail("Product mutations are outside paging"));
  const pager = (page, markup) => {
    list.innerHTML = `<li>共有 4,420 条</li>${markup}<li>每页 20 条</li>`;
    [...list.children].find(node => node.textContent === String(page))?.setAttribute("aria-current", "page");
  };
  const scope = { inventoryAccount: "测试店铺" };
  const seek = (targetPage, extras) => read(goods, "products", { ...scope, action: "inventory-seek",
    targetPage, expectedPageKey: read(goods, "products", scope).pageKey, ...extras });
  pager(1, '<li>1</li><li>2</li><li>3</li><li>4</li><li>5</li><li data-control="forward">•••</li><li>221</li>');
  const ready = read(goods, "products", scope);
  const spinner = document.createElement("div");
  document.querySelector("main").append(spinner);
  for (const name of ["beast-core-loading", "beast-core-spin"]) {
    spinner.dataset.testid = name;
    for (const action of ["read", "inventory-scroll", "inventory-viewport", "inventory-seek"]) {
      const result = read(goods, "products", {
        ...scope, action, expectedPageKey: ready.pageKey, scrollTop: 100, targetPage: 2,
      });
      assert.equal(result.code, "loading");
      assert.equal(result.records, undefined, "Rows below the loading overlay are stale");
    }
  }
  assert.deepEqual(clicks, []);
  spinner.innerHTML = '<div class="opportunity-product_opportunitySection__a"></div><div class="Spn_spinningMask_x"></div>';
  assert.equal(read(goods, "products", scope).ok, true, "the recommendation strip loads separately");
  spinner.append(document.createElement("table"));
  assert.equal(read(goods, "products", scope).code, "loading", "never ignore a spinner wrapping a table");
  spinner.hidden = true;
  assert.equal(read(goods, "products", scope).ok, true);
  for (const host of ["agentseller-eu", "agentseller-us", "agentseller-fake"]) {
    const regional = goods.replace("agentseller.", host + ".");
    dom.reconfigure({ url: regional });
    assert.equal(read(regional, "products", scope).ok, host !== "agentseller-fake");
    assert.equal(read(goods, "products", scope).code, "page-changed");
    assert.equal(read(regional, "products", {}).code, "page-changed");
  }
  dom.reconfigure({ url: goods });
  document.querySelector("main").setAttribute("aria-busy", "true");
  assert.equal(read(goods, "products", scope).code, "loading");
  document.querySelector("main").removeAttribute("aria-busy");
  assert.deepEqual(seek(11), { ok: true, page: 6, targetPage: 11, strategy: "jump" });
  assert.deepEqual(seek(4), { ok: true, page: 4, targetPage: 4, strategy: "number" });
  assert.equal(seek(4, { expectedPageKey: "stale" }).code, "pager-changed");
  assert.equal(seek(222).code, "pagination-target");
  assert.equal(seek(2, { inventoryAccount: "另一家店" }).code, "shop-changed");
  pager(6, '<li>1</li><li data-control="back">⋯</li><li>4</li><li>5</li><li>6</li><li>7</li><li>8</li><li data-control="forward">...</li><li>221</li>');
  assert.deepEqual(seek(11), { ok: true, page: 11, targetPage: 11, strategy: "jump" });
  assert.deepEqual(seek(1), { ok: true, page: 1, targetPage: 1, strategy: "number" });
  pager(11, '<li>1</li><li data-control="back">⋯</li><li>9</li><li>10</li><li>11</li><li>12</li><li>13</li><li>⋯</li><li>221</li>');
  assert.deepEqual(seek(6), { ok: true, page: 6, targetPage: 6, strategy: "jump" });
  assert.deepEqual(seek(11), { ok: true, page: 11, targetPage: 11, strategy: "already" });
  pager(218, '<li>1</li><li>⋯</li><li>216</li><li>217</li><li>218</li><li>219</li><li data-control="forward" data-testid="beast-core-pagination-jump-next">...</li><li aria-disabled="true">221</li>');
  assert.deepEqual(seek(221), { ok: true, page: 221, targetPage: 221, strategy: "jump" });
  pager(7, '<li>1</li><li>⋯</li><li>5</li><li>6</li><li>7</li><li>8</li><li><a data-control="unsafe" href="/goods/list?delete=1">...</a></li><li>221</li>');
  assert.deepEqual(seek(12), { ok: true, page: 8, targetPage: 12, strategy: "number" });
  assert.deepEqual(clicks, ['forward', '4', 'forward', '1', 'back', 'forward', '8']);
  globalThis.window = previousWindow;
  dom.window.close();
}

{
  const dom = fixture(goods, `<span class="account-info_mallInfo__test">测试店铺</span>
    <div role="tablist"><button role="tab" aria-selected="true">全部 (1)</button><button role="tab">在售 (1)</button></div>
    <table><thead><tr><th>商品信息</th><th>SKU ID</th><th>经营站点</th><th>创建时间</th></tr></thead><tbody>
      <tr><td>测试商品类目：马克杯、咖啡杯商品SPU ID：101 商品SKC ID：102</td><td>103</td><td>美国站、英国站</td><td>2026-12-02 08:00:00</td></tr>
      <tr id="hidden"><td colspan="4"><a id="expand">展开剩余 2 个</a></td></tr>
    </tbody></table>
    <a id="other">展开剩余 3 个</a>
    <ul data-testid="beast-core-pagination"><li>共有 1 条</li><li aria-current="page">1</li><li>每页 20 条</li></ul>`);
  const previousWindow = globalThis.window;
  globalThis.window = dom.window;
  document.querySelector('[class*="account-info_mallInfo__"]').getClientRects = () => [{}];
  document.getElementById("other").addEventListener("click", () => assert.fail("Expansion must stay in the verified product table"));
  const scope = { inventoryAccount: "测试店铺" };
  const before = read(goods, "products", scope);
  assert.equal(before.records.length, 1, "A collapsed variant placeholder is not an inventory record");
  assert.equal(before.hiddenVariantRows, 2);
  assert.equal(before.records[0].fields.类目, "马克杯、咖啡杯");
  assert.equal(before.records[0].fields.经营站点, "美国站、英国站");
  assert.equal(before.records[0].fields.创建时间, "2026-12-02 08:00:00");
  const expand = expectedPageKey => read(goods, "products", { ...scope, action: "inventory-expand", expectedPageKey });
  assert.equal(expand("stale").code, "pager-changed");
  const control = document.getElementById("expand");
  let expanded = 0;
  control.addEventListener("click", () => {
    expanded++;
    document.getElementById("hidden").remove();
  });
  control.href = "/goods/list?delete=1";
  assert.equal(expand(before.pageKey).code, "expansion-control");
  assert.equal(expanded, 0);
  control.removeAttribute("href");
  assert.deepEqual(expand(before.pageKey), { ok: true, expandedGroups: 1, hiddenVariantRows: 2 });
  assert.equal(read(goods, "products", scope).hiddenVariantRows, 0);
  assert.equal(expanded, 1);
  globalThis.window = previousWindow;
  dom.window.close();
}

{
  const dom = fixture(goods, `<span class="account-info_mallInfo__test">测试店铺</span>
    <div role="tablist"><button role="tab" aria-selected="true">全部 (3)</button><button role="tab">在售 (3)</button></div>
    <section id="outer" style="overflow-y:auto">
      <div id="width" style="overflow-y:auto;overflow-x:auto"><table>
      <thead><tr><th>商品信息</th><th>SKU ID</th></tr></thead>
      <tbody id="viewport" class="TB_virtualBody_test" style="overflow-y:hidden;min-height:72px">
        <tr><td>测试商品 SPU ID: 101 SKC ID: 102</td><td>103</td></tr>
        <tr><td>测试商品 SPU ID: 101 SKC ID: 102</td><td>104</td></tr>
        <tr><td>测试商品 SPU ID: 201 SKC ID: 202</td><td>203</td></tr>
      </tbody></table></div>
      <ul data-testid="beast-core-pagination"><li>共有 3 条</li><li aria-current="page">1</li><li>每页 20 条</li></ul>
    </section>`);
  const previousWindow = globalThis.window;
  globalThis.window = dom.window;
  document.querySelector('[class*="account-info_mallInfo__"]').getClientRects = () => [{}];
  const viewport = document.getElementById("viewport");
  const outer = document.getElementById("outer");
  const width = document.getElementById("width");
  for (const [node, clientHeight, scrollHeight] of [[viewport, 100, 250], [outer, 500, 1500], [width, 105, 110]]) {
    Object.defineProperties(node, { clientHeight: { value: clientHeight }, scrollHeight: { value: scrollHeight, configurable: true } });
  }
  viewport.getBoundingClientRect = () => ({ top: 0 });
  viewport.rows[0].getBoundingClientRect = () => ({ top: 0, height: 40 });
  viewport.rows[2].getBoundingClientRect = () => ({ bottom: 250, height: 40 });
  const scope = { inventoryAccount: "测试店铺" };
  const first = read(goods, "products", { ...scope, inventoryDiagnostics: true });
  assert.deepEqual(first.scroll, { top: 0, end: 150, height: 100 });
  assert.equal(first.fullyRendered, false, "Three mounted SKU rows for two SKCs cannot prove full page coverage");
  assert.equal(first.viewportDiagnostic.mountedSkcs, 2);
  assert.equal(first.viewportDiagnostic.expectedSkcs, 3);
  assert.equal(first.viewportDiagnostic.ancestors.find(row => row.selected).tag, "TBODY");
  assert.equal(first.viewportDiagnostic.ancestors.find(row => row.scrollHeight === 1500).outside, true);
  assert.equal(read(goods, "products", scope).viewportDiagnostic, undefined);
  assert.deepEqual(read(goods, "products", { ...scope, action: "inventory-scroll", expectedPageKey: first.pageKey, scrollTop: 400 }),
    { ok: true, top: 150 });
  assert.equal(viewport.scrollTop, 150);
  assert.equal(outer.scrollTop, 0);
  assert.equal(width.scrollTop, 0);
  const resize = args => read(goods, "products", { ...scope, expectedPageKey: first.pageKey, action: "inventory-viewport", ...args });
  const restore = args => read(goods, "products", { ...scope, action: "inventory-viewport-reset", ...args });
  assert.equal(resize({ expectedPageKey: "stale" }).code, "pager-changed");
  assert.equal(resize({ inventoryScope: "active" }).code, "pager-changed");
  assert.deepEqual(resize(), { ok: true, applied: true, reason: "expanded", height: 290, previousHeight: 100,
    scrollHeight: 250, style: "min-height" });
  assert.equal(viewport.style.getPropertyValue("min-height"), "290px");
  assert.equal(viewport.style.getPropertyPriority("min-height"), "important");
  assert.equal(outer.style.minHeight, "");
  assert.equal(width.style.minHeight, "");
  assert.deepEqual(resize(), { ok: true, applied: false, reason: "unchanged" });
  Object.defineProperty(viewport, "scrollHeight", { value: 20_000, configurable: true });
  assert.equal(resize({ groupedSweep: true }).height, 300);
  assert.equal(resize().height, 14_000);
  assert.equal(restore({ inventoryAccount: "另一家店" }).code, "shop-changed");
  document.querySelector("main").insertAdjacentHTML("beforeend", '<aside role="dialog">页面当前弹窗</aside>');
  assert.deepEqual(restore(), { ok: true, restored: true });
  assert.equal(viewport.style.minHeight, "72px");
  assert.equal(viewport.style.getPropertyPriority("min-height"), "");
  assert.deepEqual(restore(), { ok: true, restored: false });
  globalThis.window = previousWindow;
  dom.window.close();
}

{
  const dom = fixture(orders, [
    "<h1>卖家履约订单</h1>",
    "<table><thead><tr><th>订单信息</th><th>订单状态</th><th>收货信息</th><th>备注</th></tr></thead>",
    "<tbody><tr><td>1024</td><td>待发货</td><td>收件人、电话、地址</td><td> =1+1</td></tr></tbody></table>",
  ].join("\n"));
  const data = read(orders, "orders");
  assert.deepEqual(data.records[0].fields, { 订单信息: "1024", 订单状态: "待发货", 备注: "=1+1" });
  const exported = temuSellerCsv({
    title: "订单", sourceUrl: orders, pages: 1, records: data.records.map(row => ({ ...row, page: 1 })),
  });
  assert.ok(exported.startsWith("\ufeff"));
  assert.ok(exported.includes("'=1+1"));
  assert.ok(!exported.includes("收件人、电话、地址"));
  document.querySelector("tbody").replaceChildren();
  document.querySelector("main").append(document.createTextNode("\n共有 0 条\n"));
  const empty = read(orders, "orders");
  assert.equal(empty.ok, true);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.records, []);
  dom.window.close();
}

{
  const dom = fixture(finance, [
    "<h1>资金中心</h1><h2>货款账户</h2>",
    "<section><div><span>总金额</span><span>（CNY）</span><a>收支明细</a></div><div><strong>- ¥ 12,345.67</strong></div></section>",
    "<div><span>可用余额 (CNY)</span><span> 1,200.50</span></div>",
    "<dl><dt>账户预留金额 (CNY)</dt><dd>--</dd></dl>",
    "<p>预留额度：0.00 元</p>",
    "<h2>提现记录</h2><table><thead><tr><th>提现时间</th><th>提现金额</th></tr></thead><tbody></tbody></table>",
    "<p>暂无数据</p><nav class='merchant-pagination'><a title='下一页' href='/labor/withdraw'>提现</a></nav>",
  ].join("\n"));
  const tab = { id: 11, active: true, url: finance };
  globalThis.chrome = {
    tabs: { get: async () => tab },
    scripting: { executeScript: async ({ func, args }) => [{ frameId: 0, documentId: "finance", result: func(...args) }] },
  };
  const report = await readTemuSellerData({ tab, kind: "finance", allPages: true });
  assert.deepEqual(report.records, []);
  assert.equal(report.emptyMessage, "暂无数据");
  assert.equal(report.hasMore, false, "提现 link cannot be mistaken for pagination");
  assert.equal(report.sections.includes("提现记录"), true);
  assert.equal(report.stats.账户类型, "货款账户");
  assert.equal(report.stats["总金额 (CNY)"], "- ¥ 12,345.67");
  assert.equal(report.stats["可用余额 (CNY)"], "1,200.50");
  assert.equal(report.stats["账户预留金额 (CNY)"], "--");
  assert.equal(report.stats.预留额度, "0.00 元");
  assert.ok(temuSellerCsv(report).includes('"指标"'));
  dom.window.close();
}

{
  const dom = fixture(campaigns, [
    "<h1>营销活动</h1>",
    "<table><thead><tr><th>活动主题</th><th>活动时间 UTC+8（北京）</th><th>申报价格条件</th><th>库存条件</th><th>已报名</th><th>操作</th></tr></thead></table>",
    "<table><tbody><tr><td>测试促销</td><td>11-20 18:00</td><td>满足价格要求</td><td>9</td><td>0</td><td><a>报名</a></td></tr></tbody></table>",
  ].join("\n"));
  assert.equal(read(campaigns, "campaigns").records[0].fields.活动主题, "测试促销");
  document.querySelector("main").append(document.createElement("dialog"));
  document.querySelector("dialog").setAttribute("open", "");
  assert.equal(read(campaigns, "campaigns").code, "dialog-open");
  dom.window.close();
}

{
  const dom = fixture(campaigns, [
    "<aside role='dialog'><h2>清仓甩卖</h2><p>申报折扣 ≤ 7折</p>",
    "<table><thead><tr><th>商品信息</th><th>报名站点</th><th>SKC信息</th><th>SKU属性集</th>",
    "<th>活动申报价格</th><th>场次共用活动库存</th></tr></thead>",
    "<tbody><tr><td>马克杯 SPU ID: 1004</td><td>英国站</td><td>SKC ID: 1040</td>",
    "<td>容量: 12oz 货号: UK-mug</td><td>日常价：¥29.00 参考价：¥20.30 <input disabled></td>",
    "<td>参考库存 10 销售库存 99</td></tr></tbody></table><button>接受邀约</button></aside>",
  ].join("\n"));
  document.querySelector("button").onclick = () => assert.fail("Invite acknowledgement must stay untouched");
  const inspect = name => operateTemuEnrollment({ expectedUrl: campaigns, explicitSuggestions: true, invitationName: name });
  const observed = inspect("清仓甩卖");
  assert.deepEqual(observed.priceObservations, [{
    productId: "1004", skcId: "1040", country: "英国站", sourceSku: "UK-mug",
    dailyPrice: 29, referencePrice: 20.30, maxRate: 7, currency: undefined,
  }]);
  assert.deepEqual(observed.items, []);
  assert.equal(observed.suggestionCoverage, "partial");
  assert.equal(inspect("其他活动").priceObservations, undefined);
  document.querySelector("aside p").textContent = "清仓甩卖七折";
  assert.equal(inspect("清仓甩卖").priceObservations, undefined);
  dom.window.close();
}

{
  const dom = fixture(signup, [
    "<h1>活动报名</h1>",
    "<button type='button'>同意活动规则，立即报名</button>",
    "<table><thead><tr><th>选择</th><th>商品信息</th><th>SKU ID</th><th>建议申报价格</th><th>活动申报价格</th><th>建议活动库存</th><th>活动库存</th></tr></thead>",
    "<tbody><tr><td><input type='checkbox'></td><td>夹克</td><td>1001</td><td>¥14.50</td><td><input type='number' min='0.01' step='0.01'></td><td>15 件</td><td><input type='number' min='1'></td></tr></tbody></table>",
    "<button type='button'>下一步</button><button type='submit'>提交</button>",
  ].join("\n"));
  let finalClicks = 0;
  let nextClicks = 0;
  for (const node of document.querySelectorAll("button")) {
    node.addEventListener("click", () => node.textContent === "下一步" ? nextClicks++ : finalClicks++);
  }
  const inspect = (args = {}) => operateTemuEnrollment({ expectedUrl: signup, ...args });
  const snapshot = inspect();
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.canNext, false);
  assert.equal(snapshot.items[0].priceSuggestion, "14.50");
  assert.equal(snapshot.items[0].inventorySuggestion, "15");
  const proposal = { id: snapshot.items[0].id, price: "14.50", inventory: "15" };
  assert.equal(inspect({ action: "fill", expectedKey: snapshot.key, items: [proposal, { id: "wrong" }] }).ok, false);
  assert.equal(document.querySelector("input[type='checkbox']").checked, false);
  const receipt = inspect({ action: "fill", expectedKey: snapshot.key, items: [proposal] });
  assert.equal(receipt.verified.length, 1);
  assert.equal(receipt.items[0].price, "14.50");
  assert.equal(receipt.items[0].inventory, "15");
  assert.equal(finalClicks, 0);
  assert.equal(inspect({ action: "next", expectedKey: snapshot.key, items: [proposal] }).code, "final-step");
  const step = document.createElement("li");
  step.setAttribute("aria-current", "step");
  const steps = document.createElement("ol");
  steps.append(step, document.createElement("li"));
  document.querySelector("main").append(steps);
  assert.equal(inspect({ action: "next", expectedKey: snapshot.key, items: [proposal] }).advanced, true);
  assert.equal(nextClicks, 1);
  assert.equal(finalClicks, 0);
  document.querySelector("tbody").replaceChildren();
  const empty = inspect();
  assert.equal(empty.ready, true);
  assert.equal(empty.items.length, 0);
  dom.window.close();
}

{
  const dom = fixture(campaigns, "<aside role='dialog'><h2>活动详情</h2><button>同意活动规则，立即报名</button></aside>");
  let clicks = 0;
  document.querySelector("button").addEventListener("click", () => clicks++);
  assert.equal(operateTemuEnrollment({ expectedUrl: campaigns }).ready, false);
  assert.equal(operateTemuEnrollment({ expectedUrl: campaigns, action: "fill", items: [] }).ok, false);
  assert.equal(clicks, 0);
  dom.window.close();
}

{
  const dom = fixture(signup, [
    "<aside role='dialog'><button role='tab' aria-selected='true'>可报名商品</button>",
    "<table><thead><tr><th>SKU ID</th><th>商品ID</th><th>报名站点</th><th>建议申报价格（CNY）</th><th>日常申报价（人民币）</th><th>建议活动折扣</th><th>参考价</th></tr></thead>",
    "<tbody><tr><td>1001</td><td>87</td><td>英国站</td><td>¥28.00</td><td>100</td><td>8.5折</td><td>40</td></tr>",
    "<tr><td>1002</td><td>87</td><td>英国站</td><td>--</td><td>33.92</td><td>85%</td><td>40</td></tr>",
    "<tr><td>1003</td><td>87</td><td>英国站</td><td>£28</td><td>--</td><td>--</td><td>40</td></tr>",
    "<tr><td>1004</td><td>87</td><td>英国站</td><td>28–35</td><td>--</td><td>--</td><td>60</td></tr>",
    "<tr><td>1005</td><td>87</td><td>英国站</td><td>--</td><td>--</td><td>--</td><td>100</td></tr></tbody></table>",
    "<button>同意活动规则，立即报名</button><button disabled aria-label='下一页'></button></aside>",
  ].join("\n"));
  let clicks = 0;
  document.querySelectorAll("button").forEach(button => button.addEventListener("click", () => clicks++));
  const strategyRead = (action = "inspect") => operateTemuEnrollment({
    expectedUrl: signup, explicitSuggestions: true, action,
  });
  const initial = strategyRead();
  assert.equal(initial.suggestionCoverage, "complete");
  assert.deepEqual(initial.items.map(row => row.suggestedPrice), [28, 28.83, undefined, undefined, undefined]);
  assert.equal(initial.items[0].suggestedPriceSource, undefined);
  assert.equal(initial.items[1].suggestedPriceSource, "official-daily-discount");
  assert.equal(initial.items[1].skuId, "1002");
  assert.equal(initial.items[1].productId, "87");
  assert.equal(initial.items[1].country, "英国站");
  assert.equal(initial.items[1].eligible, true);
  assert.equal(strategyRead("fill").ok, false);
  assert.equal(strategyRead("next").ok, false);
  assert.equal(clicks, 0);
  document.querySelector("[aria-label='下一页']").disabled = false;
  assert.equal(strategyRead().suggestionCoverage, "partial");
  dom.window.close();
}

{
  const dom = fixture(campaigns, [
    "<aside role='dialog'><h2>邀约详情</h2><div>报名站点 英国站</div><div>申报折扣 8.5折</div>",
    "<div role='tablist'><button role='tab' aria-selected='true'>可报名商品</button>",
    "<button role='tab' aria-selected='false'>不可报名商品</button></div><p>暂无可报名商品</p>",
    "<button type='button'>接受邀约</button></aside>",
  ].join("\n"));
  const inspect = () => operateTemuEnrollment({ expectedUrl: campaigns, explicitSuggestions: true });
  assert.equal(inspect().suggestionCoverage, "complete");
  assert.equal(inspect().noOffers, true);
  assert.deepEqual(inspect().items, []);
  const tab = document.querySelector("[role='tab']");
  tab.setAttribute("aria-selected", "false");
  assert.equal(inspect().suggestionCoverage, "partial");
  assert.equal(inspect().noOffers, false);
  dom.window.close();
}

{
  const tab = { id: 10, active: true, url: goods };
  const synthetic = ({ kind, action, expectedPageKey }) => {
    assert.equal(kind, "products");
    if (action === "next-page") {
      assert.equal(expectedPageKey, "first");
      page++;
      return { ok: true };
    }
    return {
      ok: true, records: [{ table: "商品列表", fields: { SKU: "s" + page } }], warnings: [],
      next: page === 1, pageKey: page === 1 ? "first" : "second", page, total: 2,
      filters: ["全部"], stats: {}, overview: [],
    };
  };
  let page = 1;
  let reads = 0;
  let newDocument = false;
  globalThis.chrome = {
    tabs: { get: async () => tab },
    scripting: {
      executeScript: async ({ target, world, args }) => {
        assert.equal(world, "ISOLATED");
        assert.equal(target.tabId, 10);
        assert.equal(args[0].expectedUrl, goods);
        if (++reads > 1) assert.deepEqual(target.documentIds, ["current"]);
        return [{ frameId: 0, documentId: newDocument && page > 1 ? "other" : "current", result: synthetic(args[0]) }];
      },
    },
  };
  const report = await readTemuSellerData({ tab, kind: "products", allPages: true });
  assert.deepEqual(report.records.map(item => item.fields.SKU), ["s1", "s2"]);
  assert.equal(report.pages, 2);
  page = 1;
  reads = 0;
  newDocument = true;
  const partial = await readTemuSellerData({ tab, kind: "products", allPages: true });
  assert.equal(partial.pages, 1);
  assert.match(partial.warnings[0], /未能验证/);
  tab.active = false;
  await assert.rejects(readTemuSellerData({ tab, kind: "products" }), /标签已切换/u);
}

{
  const dom = fixture("https://fixture.invalid/sidepanel/index.html", "");
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const navigations = [];
  const reads = [];
  const downloads = [];
  let active = { id: 20, active: true, windowId: 7, url: "https://example.invalid/" };
  let backClicks = 0;
  let redirect = false;
  let loadingUrl;
  let waited = false;
  let firstEmpty = true;
  globalThis.chrome = {
    tabs: {
      create: async ({ url, active: select, windowId }) => {
        assert.equal(select, true);
        assert.equal(windowId, 7);
        navigations.push(url);
        active = { id: active.id + 1, active: true, windowId, url: "about:blank", pendingUrl: url, status: "loading" };
        loadingUrl = redirect ? seller + "/login" : url;
        waited = false;
        return active;
      },
      get: async id => {
        assert.equal(id, active.id);
        if (loadingUrl && waited) {
          active = { id, active: true, windowId: 7, url: loadingUrl, status: "complete" };
          loadingUrl = undefined;
        }
        waited = true;
        return active;
      },
    },
    scripting: { executeScript: async ({ target, args }) => {
      assert.equal(target.tabId, active.id);
      assert.equal(active.status, "complete");
      assert.equal(active.url, args[0].expectedUrl);
      reads.push(args[0].expectedUrl);
      const empty = firstEmpty && active.url === goods;
      firstEmpty = false;
      return [{ frameId: 0, documentId: "doc-" + active.id, result: {
        ok: true, title: "报表测试", records: empty ? [] : [{ table: "报表", fields: { 商品: "夹克" } }],
        warnings: [], next: false, pageKey: empty ? "loading-empty" : "first", page: 1,
        total: empty ? 0 : 1, filters: [], stats: {}, overview: [],
      } }];
    } },
  };

  async function eventually(condition) {
    for (let count = 0; count < 100; count++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail("Temu 数据面板操作未完成");
  }
  const open = bindTemuSellerOperationsPanel({
    getTargetTab: async () => active,
    downloadText: (...payload) => downloads.push(payload),
    onBack: () => backClicks++,
  });
  assert.equal(await open({ mode: "temu-product-data" }), true);
  const panel = document.getElementById("temu-operations-dialog");
  assert.equal(panel.open, true);
  assert.equal(panel.querySelector("header").firstElementChild.getAttribute("aria-label"), "返回工作流");
  assert.equal(panel.querySelector("header").lastElementChild.getAttribute("aria-label"), "关闭");
  assert.equal(panel.querySelector("a"), null);
  await eventually(() => !panel.querySelector(".temu-operations-preview").hidden);
  assert.deepEqual(navigations, [goods]);
  assert.deepEqual(reads, [goods, goods]);
  assert.match(panel.querySelector(".temu-operations-preview").textContent, /1 条记录/u);
  [...panel.querySelectorAll("footer button")].find(button => button.textContent === "下载 JSON").click();
  assert.equal(downloads[0][0], "temu-products.json");
  assert.equal(JSON.parse(downloads[0][1]).sourceUrl, goods);

  panel.querySelector("header button").click();
  assert.equal(backClicks, 1);
  assert.equal(panel.open, false);
  active = { ...active, url: campaigns + "/log?status=1" };
  assert.equal(await open({ mode: "temu-campaign-data" }), true);
  await eventually(() => reads.length === 3 && !panel.querySelector(".temu-operations-preview").hidden);
  assert.deepEqual(navigations, [goods]);
  assert.equal(reads.at(-1), campaigns + "/log?status=1");
  const sources = panel.querySelector("nav");
  assert.equal(sources.querySelector("[aria-pressed='true']").textContent, "报名记录");
  sources.querySelectorAll("button")[1].click();
  await eventually(() => reads.length === 4 && !panel.querySelector(".temu-operations-preview").hidden);
  assert.equal(navigations.at(-1), campaigns + "/result");
  assert.equal(reads.at(-1), campaigns + "/result");
  assert.equal(sources.querySelector("[aria-pressed='true']").textContent, "报名结果");

  panel.querySelector("header button[aria-label='关闭']").click();
  assert.equal(backClicks, 1);
  redirect = true;
  assert.equal(await open({ mode: "temu-order-data" }), true);
  await eventually(() => panel.querySelector("[data-error]"));
  assert.equal(navigations.at(-1), orders);
  assert.equal(reads.length, 4, "The workflow must not read the unrelated login page");
  assert.match(panel.querySelector("[data-error]").textContent, /登录状态/u);
  await assert.rejects(openTemuWorkflowTab({ tab: active, href: "https://example.invalid", accepts: url => canReadTemuSellerData(url, "orders") }), /地址无效/u);
  dom.window.close();
}
