import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { inventoryRows, loadTemuInventory, readTemuInventory } from "../inventory.js";
import { operateTemuSellerData } from "../../../seller-operations/page-state.js";

const target = "https://agentseller.temu.com/goods/list";
const cups = inventoryRows([{ fields: { 商品信息: "Coffee Cup 类目：马克杯、咖啡杯商品SPU ID：1 商品SKC ID：11 在售", "SKU ID": "111" } }]);
assert.equal(cups[0].category, "马克杯、咖啡杯");
const info = (title, spu, skc, status) => `${title} 类目：杯子 商品SPU ID：${spu} 商品SKC ID：${skc} ${status}`;
const rows = [
  { info: info("存量马克杯", "1", "11", "在售"), sku: "111", code: "UK-mug-1", price: "35.25" },
  { info: info("存量马克杯", "1", "11", "在售"), sku: "112", code: "UK-mug-2", price: "40.00" },
  { info: info("第二种釉色", "1", "12", "22天后自动废弃"), sku: "121", code: "UK-mug-3", price: "45.00" },
  { info: info("第三件商品", "2", "21", "在售"), sku: "211", code: "UK-mug-4", price: "0.12" },
  { info: info("未发布", "3", "31", "未发布"), sku: "311", code: "UK-mug-5", price: "—" },
];

function fixture({ shop = "Sample Shop A", gap = false, allow500 = false, customSize = false, numberedPager = false, count = 4, bootPlaceholder = false, lateCounts = false, price = "35.25", activateLive = false, plainStatusTabs = false, duplicateLiveTab = false, navigationDelay = 0, initialScroll = 0, scrollRace } = {}) {
  const statusTabs = plainStatusTabs ? `<div class="goods-status">
    <div id="all-products"><div class="tab--active___known"><span>全部</span> <span>${count}</span></div></div>
    <div id="live-products"><div><span>在售中</span> <span>2</span></div></div>
    ${duplicateLiveTab ? '<div>在售中 2</div>' : ''}
    <div hidden>在售中 2</div>
    <div>未发布到站点 16</div><div>已下架/已终止 0</div><div>已删除 680</div>
    </div><a id="unrelated-live" href="/goods/list">在售中 0</a>` : `
    <button id="all-products" role="tab" aria-selected="true">全部(${count})</button>
    <button id="live-products" role="tab" aria-selected="false">在售中(2)</button>`;
  const dom = new JSDOM(`<!doctype html><header><span class="account-info_mallInfo__X">${shop}</span><span class="mallNameMenu">另一店铺</span></header><main>
    ${statusTabs}
    <div id="track" style="overflow-y:auto"><table><thead>
    <tr><th>商品信息</th><th>经营站点</th><th>SKU ID</th><th>SKU货号</th><th>库存</th><th>申报价格(CNY)</th><th>创建时间</th></tr>
    </thead><tbody></tbody></table></div><ul data-testid="beast-core-pagination">
    <li>共有 ${count} 条</li><li>每页 <select aria-label="每页条数"><option>2</option>${allow500 ? "<option>500</option>" : ""}</select> 条</li>
    <li aria-current="page">1</li><li id="advance" data-testid="${numberedPager ? "beast-core-pagination-item" : "beast-core-pagination-next"}">${numberedPager ? "2" : "下一页"}</li>
    </ul></main>`, { url: target, runScripts: "outside-only", pretendToBeVisual: true });
  const { document } = dom.window;
  for (const match of document.querySelectorAll("header span")) match.getClientRects = () => [{}];
  const track = document.querySelector("#track");
  const select = document.querySelector("select");
  const sizeClicks = [];
  let top = initialScroll;
  let page = 1;
  let maximum = 60;
  let live = false;
  Object.defineProperties(track, {
    clientHeight: { get: () => 60 },
    scrollHeight: { get: () => 60 + maximum },
    scrollTop: { get: () => top },
  });
  const table = document.querySelector("tbody");
  const item = (row, index = -1) => `<tr>${index === 1 ? "" : `<td rowspan="${index === 0 ? 2 : 1}">${row.info}</td>`}
    <td>英国站</td><td>${row.sku}</td><td>${row.code}</td><td>12</td><td>${row.price}</td><td>2026-09-17 10:59:10</td></tr>`;
  function render() {
    const first = { ...rows[0], price };
    const selectedAll = select.value === "500";
    const onPage = live ? [first, rows[1], rows[3]] : selectedAll ? [first, ...rows.slice(1)] : page === 2 ? rows.slice(3)
      : top === 0 ? [first, rows[1]]
      : gap ? [rows[2]] : [rows[1], rows[2]];
    table.innerHTML = onPage.map((row, index) => item(row,
      onPage[0] === first && index < 2 ? index : -1)).join("");
    document.querySelector("[aria-current]").textContent = page;
    const next = document.querySelector("#advance");
    if (live || page === 2 || selectedAll) next.setAttribute("aria-disabled", "true");
  }
  if (activateLive) {
    const all = document.querySelector("#all-products");
    const active = document.querySelector("#live-products");
    document.querySelector("#unrelated-live")?.addEventListener("click", () => assert.fail("Clicked outside the seller status strip"));
    active.addEventListener("click", () => {
      if (plainStatusTabs) {
        all.firstElementChild.className = "";
        active.firstElementChild.className = "tab--active___known";
      } else {
        all.setAttribute("aria-selected", "false");
        active.setAttribute("aria-selected", "true");
      }
      document.querySelector('[data-testid="beast-core-pagination"] > li').textContent = "共有 2 条";
      live = true;
      maximum = 0;
      page = 1;
      render();
    });
  }
  track.scrollTo = (next) => { top = next.top; render(); };
  select.addEventListener("change", () => {
    sizeClicks.push(select.value);
    maximum = 0;
    render();
  });
  if (customSize) {
    const ownedMenu = customSize === "owned-menu";
    const header = document.createElement(ownedMenu ? "input" : "div");
    header.dataset.testid = ownedMenu ? "beast-core-select-htmlInput" : "beast-core-select-header";
    if (ownedMenu) {
      header.value = "2";
      header.setAttribute("aria-controls", "native-page-sizes");
      header.readOnly = true;
    } else header.innerHTML = '<input value="2">';
    select.replaceWith(header);
    header.addEventListener("click", () => {
      const option = document.createElement(ownedMenu ? "li" : "button");
      option.textContent = "500";
      const menu = ownedMenu ? document.createElement("ul") : option;
      if (ownedMenu) {
        menu.id = "native-page-sizes";
        menu.setAttribute("role", "listbox");
        menu.append(option);
      } else option.dataset.testid = "beast-core-select-option";
      document.body.append(menu);
      option.addEventListener("click", () => {
        select.value = "500";
        (ownedMenu ? header : header.querySelector("input")).value = "500";
        select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
        menu.remove();
      });
    });
  }
  document.querySelector("#advance").addEventListener("click", () => {
    page++;
    maximum = 0;
    top = 0;
    render();
  });
  render();
  const operate = dom.window.eval(`(${operateTemuSellerData.toString()})`);
  let calls = 0;
  let stalePage, staleReads = 0;
  let polls = 0;
  let simulatedScrollRace = false;
  const api = {
    tabs: {
      update: async (tab, patch) => assert.equal(patch.url, target),
      get: async () => ++polls <= navigationDelay ? { status: "loading", url: "about:blank" }
        : { status: "complete", url: target },
    },
    scripting: {
      executeScript: async ({ args }) => {
        assert.ok(polls > navigationDelay, 'inventory DOM must wait for its tab to navigate');
        if (scrollRace && args[0].action === "inventory-scroll" && !simulatedScrollRace) {
          simulatedScrollRace = true;
          if (scrollRace === "rerender") table.rows[0].cells[0].append(" 更新后的行内容");
          else return [{ frameId: 0, result: { ok: false, code: "pager-changed", error: "无法核对商品列表滚动位置。" } }];
        }
        if (numberedPager && args[0].action === "inventory-next") {
          table.rows[0].cells[0].append(" 库存记录已更新");
          stalePage = operate({ ...args[0], action: "read" });
          staleReads = 16;
        }
        const result = operate(args[0]);
        if (numberedPager && args[0].action === "read" && staleReads-- > 0) {
          return [{ frameId: 0, result: { ...result, records: stalePage.records,
            recordsKey: "platform says page 2 while still showing page 1" } }];
        }
        calls++;
        if (bootPlaceholder && calls < 4) {
          return [{ frameId: 0, result: { ...result, records: [], empty: true, confirmedEmpty: true,
            tableFound: true, total: 0, allCount: 0, liveCount: 0, more: false } }];
        }
        if (lateCounts && calls < 8 && result.ok && args[0].action === "read") {
          return [{ frameId: 0, result: { ...result, size: null, liveCount: null } }];
        }
        return [{ frameId: 0, result }];
      },
    },
  };
  return { api, dom, sizeClicks };
}

const state = {};
const storage = {
  async get(key) { return { [key]: structuredClone(state[key]) }; },
  async set(update) { Object.assign(state, structuredClone(update)); },
};
let time = 1760000000000;
async function run(options, shop = "Sample Shop A") {
  const { api, dom, sizeClicks } = fixture(options);
  try {
    const result = await readTemuInventory({ tabId: 1, expectedAccount: shop, activeOnly: options.activateLive },
      { api, storage, now: () => time, pause: async (_, ms) => { time += ms; } });
    return { result, sizeClicks };
  } finally {
    dom.window.close();
  }
}

const { result: first } = await run({ bootPlaceholder: true });
assert.equal(first.complete, true, first.issues.join("\n"));
assert.equal(first.pages, 2);
assert.equal(first.productCount, 3);
assert.equal(first.skcCount, 4);
assert.equal(first.unit, "skc");
assert.deepEqual(first.products.map(row => row.skuId), ["111", "112", "121", "211", "311"]);
assert.deepEqual(first.products.map(row => row.listed), [true, true, false, true, false]);
for (const scrollRace of ["rerender", "loading"]) {
  const { result: positioned } = await run({ initialScroll: 39, scrollRace });
  assert.equal(positioned.complete, true, positioned.issues.join("\n"));
  assert.deepEqual(positioned.products.map(row => row.skuId), ["111", "112", "121", "211", "311"]);
}
assert.equal(first.products[1].id, "1");
assert.equal(first.products[1].skcId, "11");
assert.equal(first.products[1].country, "英国站");
assert.equal(first.products[1].category, "杯子");
const { result: delayed } = await run({ navigationDelay: 5, activateLive: true });
assert.equal(delayed.complete, true, delayed.issues.join("\n"));
assert.equal(delayed.liveCount, 2);
assert.equal(first.products[0].currency, "CNY");
assert.equal(first.products[0].price, 35.25);
assert.equal(first.cached, true);

time += 1000;
const { result: sameShop } = await run({ price: "32.1", lateCounts: true });
assert.equal(sameShop.complete, true, sameShop.issues.join("\n"));
assert.equal((await loadTemuInventory("Sample Shop A", storage)).products[0].price, 32.1);

const { result: live } = await run({ count: 991, activateLive: true, price: "39.00" });
assert.equal(live.complete, true, live.issues.join("\n"));
assert.equal(live.total, 2);
assert.equal(live.cached, undefined);
assert.deepEqual(live.products.map(row => row.skuId), ["111", "112", "211"]);
assert.deepEqual(live.products.map(row => row.listed), [true, true, true]);
assert.equal((await loadTemuInventory("Sample Shop A", storage)).products[0].price, 32.1);
assert.equal(sameShop.cached, true);

const { result: plainTabs } = await run({ count: 831, activateLive: true, plainStatusTabs: true });
assert.equal(plainTabs.complete, true, plainTabs.issues.join("\n"));
assert.equal(plainTabs.total, 2);
assert.deepEqual(plainTabs.products.map(row => row.skuId), ["111", "112", "211"]);

const { result: duplicateTabs } = await run({ count: 831, activateLive: true, plainStatusTabs: true, duplicateLiveTab: true });
assert.equal(duplicateTabs.complete, false);
assert.match(duplicateTabs.issues.join(" "), /未能唯一核对 Temu 在售商品页签/u);

time += 1000;
const { result: broken } = await run({ gap: true, price: "99" });
assert.equal(broken.complete, false);
assert.match(broken.issues.join(" "), /重叠/u);
assert.equal(broken.diagnostic.stage, "scan");
assert.equal(broken.issues.some(issue => issue.includes("盘点读回")), false);
assert.equal((await loadTemuInventory("Sample Shop A", storage)).products[0].price, 32.1);

const { result: stale } = await run({ count: 5 });
assert.equal(stale.complete, false);
assert.match(stale.issues.join(" "), /未能唯一核对第 3 页|平台显示 5 条/u);

const { result: wrong } = await run({ shop: "Sample Shop B" });
assert.equal(wrong.complete, false);
assert.match(wrong.issues.join(" "), /店铺不同/u);
assert.equal(await loadTemuInventory("Sample Shop B", storage), null);

const { result: other, sizeClicks } = await run({ shop: "Sample Shop B", allow500: true }, "Sample Shop B");
assert.equal(other.complete, true, other.issues.join("\n"));
assert.equal(other.pageSize, 500);
assert.equal(other.pages, 1);
assert.deepEqual(sizeClicks, ["500"]);
assert.equal((await loadTemuInventory("Sample Shop B", storage)).products[0].price, 35.25);
assert.equal((await loadTemuInventory("Sample Shop A", storage)).products[0].price, 32.1);

const { result: numbered } = await run({ numberedPager: true });
assert.equal(numbered.complete, true, numbered.issues.join("\n"));
assert.equal(numbered.pages, 2);

const { result: custom, sizeClicks: customClicks } = await run({ allow500: true, customSize: true });
assert.equal(custom.complete, true, custom.issues.join("\n"));
assert.equal(custom.pageSize, 500);
assert.deepEqual(customClicks, ["500"]);
const { result: ownedMenu, sizeClicks: ownedMenuClicks } = await run({ allow500: true, customSize: "owned-menu" });
assert.equal(ownedMenu.complete, true, ownedMenu.issues.join("\n"));
assert.equal(ownedMenu.pageSize, 500);
assert.deepEqual(ownedMenuClicks, ["500"]);

async function delayedSizeFetch(onlySmall, grouped = false, repeatedSku = false, freshOnly = false, {
  preferPageSize, wrongFreshShop, alternativeSize, lateLargePage = false, itemCount = 22, rejectLarge = false,
} = {}) {
  const sizeChoices = [];
  const closed = [];
  let selected = rejectLarge ? 20 : 500;
  let loaded = 20;
  let page = 1;
  let reads = 0;
  const api = {
    tabs: {
      update: async () => {},
      get: async () => ({ status: "complete", url: target, windowId: 7 }),
      create: async patch => {
        assert.deepEqual(patch, { url: target, active: false, windowId: 7 });
        selected = loaded = 20;
        page = 1;
        return { id: 2 };
      },
      remove: async id => closed.push(id),
    },
    scripting: {
      executeScript: async ({ target: { tabId }, args: [{ action, pageSizeChoice }] }) => {
        let result = { ok: true };
        if (tabId === 2 && wrongFreshShop) return [{ frameId: 0, result: {
          ok: false, code: "shop-changed", error: "Temu 商品列表与任务店铺不同。",
        } }];
        if (action === "inventory-size") {
          if (![20, 500, alternativeSize].includes(pageSizeChoice))
            return [{ frameId: 0, result: { ok: false, code: "size-unavailable" } }];
          sizeChoices.push(pageSizeChoice);
          if (freshOnly && tabId === 1 && pageSizeChoice === 20) {
            return [{ frameId: 0, result: { ok: false, code: "size-unavailable" } }];
          }
          if (rejectLarge && pageSizeChoice === 500) return [{ frameId: 0, result: { ok: true } }];
          selected = pageSizeChoice;
          loaded = onlySmall && selected === 500 ? 20 : selected;
          page = 1;
        } else if (action === "inventory-next") {
          page++;
        } else if (action === "inventory-first") {
          page = 1;
        } else if (action === "read") {
          if (lateLargePage && ++reads === 45 && selected === 500) loaded = 500;
          const from = (page - 1) * loaded;
          result = {
            ok: true, tableFound: true, allScope: true, allCount: itemCount, total: itemCount, liveCount: itemCount,
            page, size: selected, more: loaded * page < itemCount, warnings: [],
            pageKey: String(page), recordsKey: String(from),
            records: Array.from({ length: Math.min(loaded, itemCount - from) }, (_, offset) => {
              const id = String(1 + from + offset);
              const groupId = grouped ? String(1 + Math.floor((from + offset) / 2)) : id;
              return { fields: { 商品信息: info("标题", groupId, groupId, "在售"), "SKU ID": repeatedSku ? "901" : id, SKU货号: "UK-mug" } };
            }),
          };
        }
        return [{ frameId: 0, result }];
      },
    },
  };
  const result = await readTemuInventory({ tabId: 1, expectedAccount: "Sample Shop A", preferPageSize },
    { api, now: () => time, pause: async (_, ms) => { time += ms; } });
  return { result, sizeChoices, closed };
}
const { result: refreshed, sizeChoices: refreshChoices } = await delayedSizeFetch(false);
assert.equal(refreshed.complete, true, refreshed.issues.join("\n"));
assert.equal(refreshed.pageSize, 500);
assert.equal(refreshed.products.length, 22);
assert.deepEqual(refreshChoices, [20, 500]);
const { result: loadedLarge, sizeChoices: waitedChoices } = await delayedSizeFetch(false, false, false, false, { lateLargePage: true });
assert.equal(loadedLarge.complete, true, loadedLarge.issues.join("\n"));
assert.equal(loadedLarge.pageSize, 500);
assert.deepEqual(waitedChoices, []);
const { result: many, sizeChoices: manyChoices } = await delayedSizeFetch(false, false, false, false, { itemCount: 1501 });
assert.equal(many.complete, true, many.issues.join("\n"));
assert.equal(many.pageSize, 500);
assert.equal(many.pages, 4);
assert.equal(many.products.length, 1501);
assert.deepEqual(manyChoices, [20, 500]);
const { result: small, sizeChoices: fallbackChoices } = await delayedSizeFetch(true, true);
assert.equal(small.complete, true, small.issues.join("\n"));
assert.equal(small.pageSize, 20);
assert.equal(small.pages, 2);
assert.equal(small.products.length, 22);
assert.equal(small.skcCount, 11);
assert.equal(small.unit, "sku");
assert.equal(small.requestedPageSize, 500);
assert.equal(small.pageSizeReason, "size-data-unavailable");
assert.deepEqual(fallbackChoices, [20, 500, 20]);

const { result: alternative, sizeChoices: alternatives } = await delayedSizeFetch(true, true, false, false, { alternativeSize: 100 });
assert.equal(alternative.complete, true, alternative.issues.join("\n"));
assert.equal(alternative.pageSize, 100);
assert.equal(alternative.pages, 1);
assert.deepEqual(alternatives, [20, 500, 20, 100]);
const rejected = await delayedSizeFetch(false, false, false, false, { rejectLarge: true, alternativeSize: 200 });
assert.equal(rejected.result.complete, true, rejected.result.issues.join("\n"));
assert.equal(rejected.result.pageSize, 200);
assert.equal(rejected.result.pageSizeReason, "size-not-applied");
assert.deepEqual(rejected.sizeChoices, [500, 200]);

const { result: repeated } = await delayedSizeFetch(false, false, true);
assert.equal(repeated.complete, true, repeated.issues.join("\n"));
assert.equal(repeated.products.length, 22);
assert.equal(repeated.skuCount, 1);
assert.equal(repeated.skcCount, 22);
assert.equal(repeated.products[0].skcId, "1");
assert.equal(repeated.products[21].skcId, "22");

const { result: fresh, closed } = await delayedSizeFetch(false, false, false, true);
assert.equal(fresh.complete, true, fresh.issues.join("\n"));
assert.equal(fresh.pageSize, 500);
assert.equal(fresh.pages, 1);
assert.deepEqual(closed, [2]);

const { result: canary, sizeChoices: canaryChoices } = await delayedSizeFetch(false, false, false, true, {
  preferPageSize: 20,
});
assert.equal(canary.complete, true, canary.issues.join("\n"));
assert.deepEqual(canaryChoices, [20]);
const { result: switched, closed: wrongClosed } = await delayedSizeFetch(false, false, false, true, { wrongFreshShop: true });
assert.equal(switched.complete, false);
assert.match(switched.issues.join(" "), /店铺不同/u);
assert.deepEqual(wrongClosed, [2]);

console.log("Temu inventory: virtual rows, 500-page choice, current-price refresh, count/overlap guards and exact-shop cache passed.");

{
  let tick = 0, top = 0, end = 70, bottomSince = null, growths = 0;
  const moves = [];
  const total = 16;
  const api = { tabs: { get: async () => ({ status: 'complete', url: target }), update: async () => {} },
    scripting: { executeScript: async ({ args: [{ action, scrollTop }] }) => {
      if (action === 'inventory-scroll') {
        assert.ok(Math.abs(scrollTop - top) <= 60);
        moves.push(scrollTop);
        top = Math.min(scrollTop, end);
        bottomSince = top >= end - 2 ? tick : null;
        return [{ frameId: 0, result: { ok: true, top } }];
      }
      assert.equal(action, 'read');
      if (bottomSince !== null && tick - bottomSince >= 700 && end < 285) {
        end = Math.min(285, end + 110);
        growths++;
        bottomSince = null;
      }
      const first = Math.floor(top / 20);
      const ids = Array.from({ length: Math.min(4, total - first) }, (_, idx) => String(first + idx + 1));
      return [{ frameId: 0, result: { ok: true, allScope: true, tableFound: true, allCount: total, total, liveCount: total,
        more: false, warnings: [], page: 1, size: 20, expectedSkcs: total, pageKey: '1-' + first, recordsKey: ids.join(','),
        scroll: { top, end, height: 60 }, records: ids.map(id => ({ fields: { 商品信息: info('商品', id, id, '在售'), 'SKU ID': id } })) } }];
    } } };
  const result = await readTemuInventory({ tabId: 8, expectedAccount: 'Sample Shop A', preferPageSize: 20 },
    { api, now: () => tick, pause: async (_, ms) => { tick += ms; } });
  assert.equal(result.complete, true, result.issues.join('\n'));
  assert.equal(growths, 2);
  assert.equal(result.skuCount, total);
  assert.ok(moves.length >= 6);
}
