import assert from "node:assert/strict";
import test from "node:test";
import { readTemuInventory } from "../inventory.js";

const targetUrl = "https://agentseller.temu.com/goods/list";
const account = "Parallel inventory shop";
const pageSize = 20;
const idFor = index => String(index + 100_000);

function sellerFixture({ itemCount, failTab, delayedSeekReads = 0, truncated = false, creationRank = "created-desc", separateWindows = false }) {
  const tabs = new Map([[1, { id: 1, status: "complete", url: targetUrl, windowId: 3, page: 1, active: true }]]);
  const windows = new Map([[3, { id: 3, left: 40, top: 100, width: 1800, height: 1000 }]]);
  const created = [], closed = [], seeks = [], completedPages = [], failures = [];
  const createdWindows = [], closedWindows = [];
  let nextTab = 1, nextWindow = 3, peak = 1, peakWindows = 1, staleRenders = 0, clock = 1796200000000;
  let savedSnapshots = 0;
  const lastPage = Math.max(1, Math.ceil(itemCount / pageSize));
  const entries = { get: async () => undefined, values: async () => [], async putAll() { savedSnapshots++; return true; } };
  function createTab(patch) {
    const id = ++nextTab;
    const tab = { id, status: "complete", ...patch, page: 1 };
    tabs.set(id, tab);
    peak = Math.max(peak, tabs.size);
    created.push(id);
    return tab;
  }
  function card(page) {
    const first = (page - 1) * pageSize;
    return Array.from({ length: Math.max(0, Math.min(pageSize, itemCount - first)) }, (_, relative) => {
      const index = first + relative;
      const date = new Date(1796199000000 - 1000 * index).toISOString().slice(0, 19).replace("T", " ");
      return { fields: { "SPU ID": idFor(index), "SKC ID": String(index + 200_000), "SKU ID": String(index + 300_000),
        商品名称: `商品 ${index}`, 商品状态: "在售", SKU货号: `UK-item-${index}`, 经营站点: "英国站", 创建时间: date, 库存: "25" } };
    });
  }
  const api = {
    tabs: {
      async get(id) {
        assert(tabs.has(id), `looked up unknown tab ${id}`);
        return { ...tabs.get(id) };
      },
      async create(patch) {
        assert.equal(patch.windowId, 3);
        assert.equal(patch.active, false);
        return createTab(patch);
      },
      async update(id, patch) {
        assert.equal(patch.url, targetUrl);
        const tab = tabs.get(id);
        tab.url = patch.url;
        tab.page = 1;
        tab.delayed = undefined;
      },
      async remove(id) {
        assert.notEqual(id, 1, "the original tab stays open");
        const { windowId } = tabs.get(id);
        assert.equal(tabs.delete(id), true);
        if (windowId !== 3 && ![...tabs.values()].some(tab => tab.windowId === windowId)) windows.delete(windowId);
        closed.push(id);
      },
    },
    ...(separateWindows && { windows: {
      async get(id) {
        assert.equal(id, 3, "use the primary window as the geometry anchor");
        return windows.get(id);
      },
      async create(patch) {
        const id = ++nextWindow;
        const tab = createTab({ windowId: id, url: patch.url, active: true });
        const window = { id, ...patch, tabs: [tab] };
        windows.set(id, window);
        createdWindows.push(window);
        peakWindows = Math.max(peakWindows, windows.size);
        return window;
      },
      async remove(id) {
        assert.notEqual(id, 3, "the original window stays open");
        assert.equal(windows.delete(id), true);
        for (const tab of tabs.values()) if (tab.windowId === id) tabs.delete(tab.id);
        closedWindows.push(id);
      },
    } }),
    scripting: { async executeScript({ target: { tabId }, args: [input] }) {
      const tab = tabs.get(tabId);
      assert.equal(input.kind, "products");
      assert.equal(input.inventoryAccount, account);
      assert.equal(input.expectedUrl, targetUrl);
      const respond = result => [{ frameId: 0, result }];
      const { action, targetPage } = input;
      const pageKey = `${tab.page}:${itemCount}:${pageSize}`;
      if (action === "read") {
        const previous = tab.delayed && tab.delayed.reads-- > 0 ? tab.delayed.page : null;
        if (previous) staleRenders++;
        const shownPage = previous || tab.page;
        return respond({ ok: true, tableFound: true, fullyRendered: true, visibility: tab.active ? "visible" : "hidden",
          allScope: true, selectedAll: true, liveScope: true, allCount: itemCount, liveCount: itemCount,
          total: itemCount, page: tab.page, size: pageSize, more: tab.page < lastPage, confirmedEmpty: itemCount === 0,
          warnings: [], pageKey, recordsKey: `rows:${shownPage}`, records: truncated ? card(shownPage).slice(0, 7) : card(shownPage),
          ...(truncated && { expectedSkcs: card(tab.page).length }), order: creationRank });
      }
      assert.equal(input.expectedPageKey, pageKey);
      assert(["inventory-next", "inventory-seek", "inventory-first"].includes(action), `unexpected page action ${action}`);
      if (tabId === failTab && action === "inventory-next" && tab.page > 1 && !failures.length) {
        failures.push({ tabId, page: tab.page + 1 });
        return respond({ ok: false, code: "pagination-control", error: "fixture: worker could not verify target page" });
      }
      const from = tab.page;
      if (action === "inventory-next") tab.page++;
      else if (action === "inventory-first") tab.page = 1;
      else if (targetPage === 1 || targetPage === lastPage || targetPage <= tab.page + 4 && targetPage >= tab.page - 4)
        tab.page = targetPage;
      else tab.page = Math.min(lastPage, Math.max(1, tab.page + Math.sign(targetPage - tab.page) * 5));
      assert(tab.page >= 1 && tab.page <= lastPage);
      if (action === "inventory-seek") {
        seeks.push({ tabId, from, landed: tab.page, target: targetPage });
        tab.delayed = { page: from, reads: delayedSeekReads };
      }
      return respond({ ok: true, page: tab.page });
    } },
  };
  const run = options => readTemuInventory({ tabId: 1, expectedAccount: account, preferPageSize: pageSize,
    concurrency: 5, activeOnly: true, onProgress: result => completedPages.push(result), ...options },
  { api, idb: entries, now: () => clock, pause: async (_, ms) => { clock += ms; await new Promise(setImmediate); } });
  return { run, created, closed, seeks, completedPages, failures, peak: () => peak, staleRenders: () => staleRenders,
    createdWindows, closedWindows, peakWindows: () => peakWindows, remainingTabs: () => [...tabs.keys()],
    remainingWindows: () => [...windows.keys()], savedSnapshots: () => savedSnapshots };
}

test("reads a 36-page store in five-page spans with five reusable tabs and verified far jumps", async () => {
  const fixture = sellerFixture({ itemCount: 701, delayedSeekReads: 3 });
  const result = await fixture.run();
  assert.equal(result.complete, true, result.issues.join("\n"));
  assert.equal(result.pages, 36);
  assert.equal(result.concurrency, 5);
  assert.equal(fixture.peak(), 5);
  assert.equal(fixture.created.length, 4);
  assert.deepEqual(fixture.closed, fixture.created);
  assert.deepEqual(result.products.map(product => product.id), Array.from({ length: 701 }, (_, index) => idFor(index)));
  assert.equal(new Set(fixture.completedPages.map(item => item.page)).size, 36);
  assert.equal(fixture.completedPages.length, 36);
  assert(fixture.staleRenders() > 0);
  assert.equal(result.pageAnchors.length, 36);
  assert.equal(result.pageAnchors[35].count, 1);
  const byPage = new Map(fixture.completedPages.map(({ page, tabId }) => [page, tabId]));
  for (let page = 1; page <= 36; page += 5) {
    const workers = new Set(Array.from({ length: Math.min(5, 37 - page) }, (_, i) => byPage.get(page + i)));
    assert.equal(workers.size, 1, `span ${page}-${Math.min(page + 4, 36)} was fragmented`);
  }
  assert(byPage.get(31) && fixture.seeks.some(move => move.target >= 31 && move.landed - move.from === 5));
});

test("a short store and a bounded sample keep only their necessary tabs", async () => {
  const tiny = sellerFixture({ itemCount: 61 });
  const result = await tiny.run({ concurrency: 10 });
  assert.equal(result.complete, true, result.issues.join("\n"));
  assert.equal(result.pages, 4);
  assert.equal(result.concurrency, 1);
  assert.deepEqual(tiny.created, []);
  const windowed = sellerFixture({ itemCount: 61, separateWindows: true });
  const windowedResult = await windowed.run({ concurrency: 10, workerMode: "windows" });
  assert.equal(windowedResult.complete, true, windowedResult.issues.join("\n"));
  assert.equal(windowedResult.visibleWorkers, 1);
  assert.equal(windowed.peakWindows(), 1);
  assert.deepEqual(windowed.createdWindows, []);
  const bounded = sellerFixture({ itemCount: 701 });
  const sample = await bounded.run({ concurrency: 10, maxPages: 6 });
  assert.equal(sample.sampled, true);
  assert.equal(sample.complete, false);
  assert.equal(sample.cached, undefined);
  assert.equal(sample.pages, 6);
  assert.equal(sample.products.length, 120);
  assert.equal(bounded.peak(), 2);
});

test("keeps five work windows visible, reuses them across page ranges and closes only helper tabs", async () => {
  const fixture = sellerFixture({ itemCount: 701, separateWindows: true });
  const result = await fixture.run({ workerMode: "windows" });
  assert.equal(result.complete, true, result.issues.join("\n"));
  assert.equal(result.workerMode, "windows");
  assert.equal(result.concurrency, 5);
  assert.equal(result.visibleWorkers, 5);
  assert.equal(fixture.peakWindows(), 5);
  assert.deepEqual(fixture.createdWindows.map(({ left, top, width, height }) => [left, top, width, height]),
    [[130, 135, 1440, 860], [220, 170, 1440, 860], [310, 205, 1440, 860], [400, 240, 1440, 860]]);
  for (const window of fixture.createdWindows) {
    assert.equal(window.url, targetUrl);
    assert.equal(window.type, "normal");
    assert.equal(window.focused, true);
    assert.equal(window.tabs.length, 1);
    assert.equal(window.tabs[0].active, true);
  }
  const helperTabs = fixture.createdWindows.map(window => window.tabs[0].id);
  assert.deepEqual(fixture.created, helperTabs);
  assert.deepEqual(fixture.closed, helperTabs);
  assert.deepEqual(fixture.closedWindows, []);
  assert.deepEqual(fixture.remainingTabs(), [1]);
  assert.deepEqual(fixture.remainingWindows(), [3]);
  const byPage = new Map(fixture.completedPages.map(({ page, tabId }) => [page, tabId]));
  assert.equal(fixture.completedPages.length, 36);
  assert.equal(byPage.size, 36);
  assert.equal(byPage.get(1), 1);
  const groups = Array.from({ length: 7 }, (_, index) => {
    const start = 6 + index * 5;
    const group = new Set(Array.from({ length: Math.min(5, 37 - start) }, (_, offset) => byPage.get(start + offset)));
    assert.equal(group.size, 1);
    return [...group][0];
  });
  assert(groups.length > new Set(groups).size, "work windows are reused for later page ranges");
  assert.deepEqual(new Set(byPage.values()), new Set([1, ...helperTabs]));
});

test("refuses a sample when the page number is correct but its virtual table is truncated", async () => {
  const fixture = sellerFixture({ itemCount: 701, truncated: true });
  const result = await fixture.run({ maxPages: 1 });
  assert.equal(result.complete, false);
  assert.equal(result.pages, 0);
  assert.equal(fixture.completedPages.length, 0);
  assert.match(result.issues.join("\n"), /应有 20 个 SKC，仅核实 7 个/u);
});

test("stopping a 3101-item inventory closes all owned windows and leaves the existing snapshot untouched", async () => {
  const fixture = sellerFixture({ itemCount: 3101, separateWindows: true });
  const controller = new AbortController();
  const stopped = new Error("operator stopped inventory");
  await assert.rejects(fixture.run({
    signal: controller.signal,
    workerMode: "windows",
    onProgress({ tabId, total }) {
      assert.equal(total, 3101);
      if (tabId !== 1) controller.abort(stopped);
    },
  }), stopped);
  assert.equal(fixture.peakWindows(), 5);
  assert.equal(fixture.created.length, 4);
  assert.deepEqual(fixture.closed, fixture.created);
  assert.deepEqual(fixture.remainingTabs(), [1]);
  assert.deepEqual(fixture.remainingWindows(), [3]);
  assert.equal(fixture.savedSnapshots(), 0);
});

test("supports an explicitly configured ten-tab maximum on larger inventories", async () => {
  const fixture = sellerFixture({ itemCount: 1201 });
  const result = await fixture.run({ concurrency: 10 });
  assert.equal(result.complete, true, result.issues.join("\n"));
  assert.equal(result.pages, 61);
  assert.equal(result.concurrency, 10);
  assert.equal(fixture.peak(), 10);
  assert.equal(fixture.created.length, 9);
  assert.equal(fixture.closed.length, 9);
  await assert.rejects(() => fixture.run({ concurrency: 11 }), /读取配置无效/u);
});

test("allocates long inventories in contiguous ranges and starts the tail from the last page", async () => {
  const fixture = sellerFixture({ itemCount: 2401 });
  const result = await fixture.run();
  assert.equal(result.complete, true, result.issues.join("\n"));
  assert.equal(result.pages, 121);
  const scanned = new Map();
  for (const { page, tabId } of fixture.completedPages) {
    const range = scanned.get(tabId) || [];
    range.push(page);
    scanned.set(tabId, range);
  }
  assert.equal(scanned.size, 5);
  for (const range of scanned.values())
    assert(range.slice(1).every((page, index) => Math.abs(page - range[index]) === 1));
  assert(fixture.seeks.some(({ from, landed }) => from === 1 && landed === 121));
  assert(fixture.seeks.filter(({ from, landed }) => Math.abs(from - landed) > 1).length < 30,
    "long scans must avoid revisiting intervening five-page spans");
});

test("reassigns a failed worker's missing pages without discarding verified progress", async () => {
  const fixture = sellerFixture({ itemCount: 701, failTab: 3 });
  const result = await fixture.run();
  assert.equal(result.complete, true, result.issues.join("\n"));
  assert.deepEqual(result.products.map(product => product.id), Array.from({ length: 701 }, (_, index) => idFor(index)));
  assert.equal(fixture.failures.length, 1);
  assert(fixture.completedPages.some(({ page, tabId }) => page === fixture.failures[0].page && tabId !== 3));
  assert.equal(fixture.completedPages.length, 36);
  assert.equal(new Set(fixture.completedPages.map(item => item.page)).size, 36);
});
