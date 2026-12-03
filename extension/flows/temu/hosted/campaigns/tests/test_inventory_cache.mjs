import assert from "node:assert/strict";
import test from "node:test";
import { installMemoryIndexedDB } from "../../../../../tools/idb_mem.mjs";
import { findTemuInventory, loadTemuCampaignInventory, loadSameDayTemuActiveInventory, loadTemuInventory, makeTemuInventoryPageAnchor,
  reuseTemuInventoryTail, saveTemuInventory } from "../inventory-cache.js";
import { collectHostedCampaigns } from "../platform.js";

const storageValues = {};
const storage = {
  async get(key) { return { [key]: structuredClone(storageValues[key]) }; },
  async set(update) { Object.assign(storageValues, structuredClone(update)); },
};
const account = "Sample Shop A";
const startedAt = 1796200000000;
const scannedAt = startedAt + 10_000;
const createdAt = offset => new Date(startedAt - offset * 1000).toISOString().slice(0, 19).replace("T", " ");
const product = (index, overrides = {}) => ({ id: String(index + 100_000), skcId: String(index + 200_000),
  skuId: String(index + 300_000), country: "英国站", sourceSku: `UK-${index}`, title: `商品 ${index}`, category: "马克杯、咖啡杯",
  createdAt: createdAt(index), listed: true, price: 34, stock: 50, currency: "CNY", ...overrides });
const snapshot = (products, extra = {}) => ({ account, startedAt, scannedAt, total: products.length, pages: Math.ceil(products.length / 20),
  unit: "spu", pageSize: 20, order: "created-desc", complete: true, products, ...extra });

test("stores over 10,000 rows in indexed chunks and retrieves exact SKU/SPU and shop scope", async () => {
  const db = installMemoryIndexedDB();
  const rows = Array.from({ length: 10_023 }, (_, index) => product(index));
  rows[250].id = rows[249].id;
  const anchor = makeTemuInventoryPageAnchor(1, rows.slice(0, 20), "spu");
  const first = snapshot(rows, { total: rows.length - 1, pageAnchors: [anchor] });
  const options = { scope: "active", shopId: "987654321" };
  assert.equal(await saveTemuInventory(first, options), true);
  const chunkKeys = db.keys("pagelens.temuHosted.inventory.v2.").filter(key => key.includes(":rows:"));
  assert.equal(chunkKeys.length, 41);
  const raw = db.get(chunkKeys[0]);
  assert.equal(raw.rows.length, 250);
  assert.equal(raw.rows[0].observedAt, undefined);
  const cached = await loadTemuInventory(account, storage, options);
  assert.equal(cached.products.length, 10_023);
  assert.equal(cached.products.at(-1).observedAt, scannedAt);
  assert.deepEqual(cached.pageAnchors, [anchor]);
  assert.equal(cached.fullScanAt, scannedAt);
  const acrossChunks = await findTemuInventory(account, { ...options, spuId: rows[249].id });
  assert.deepEqual(acrossChunks.products.map(row => row.skuId), [rows[249].skuId, rows[250].skuId]);
  const exact = await findTemuInventory(account, { ...options, skuId: rows.at(-1).skuId });
  assert.equal(exact.products[0].sourceSku, rows.at(-1).sourceSku);
  assert.deepEqual((await findTemuInventory(account, { ...options, skuId: "99999999" })).products, []);
  assert.equal(await findTemuInventory(account, { ...options, scope: "all", skuId: rows.at(-1).skuId }), null);
  assert.equal(await loadTemuInventory(account, storage, { ...options, shopId: "123" }), null);
  assert.equal(await loadTemuInventory("Another shop", storage, options), null);
  assert.equal(await saveTemuInventory(snapshot([product(1)], { complete: false }), options), false);
  assert.equal(await saveTemuInventory(snapshot([product(2)], { startedAt: startedAt - 1 }), options), false);
  assert.equal(await saveTemuInventory(snapshot([product(3)], { startedAt: startedAt + 1 }), options), true);
  const changed = await loadTemuInventory(account, storage, options);
  assert.equal(changed.products.length, 1);
  assert.deepEqual((await findTemuInventory(account, { ...options, skuId: rows.at(-1).skuId })).products, []);
});

test("reads a legacy whole-shop snapshot without bleeding across shop IDs or active scope", async () => {
  const key = `pagelens.temuHosted.inventory.v1.${encodeURIComponent(account)}`;
  storageValues[key] = { ...snapshot([product(1)]), version: 1 };
  const legacy = await loadTemuInventory(account, storage, { idb: false });
  assert.equal(legacy.products[0].observedAt, scannedAt);
  assert.equal(legacy.fullScanAt, scannedAt);
  assert.equal(await loadTemuInventory(account, storage, { scope: "active", idb: false }), null);
  assert.equal(await loadTemuInventory(account, storage, { shopId: "123", idb: false }), null);
  assert.equal(await saveTemuInventory(snapshot([product(2)], { startedAt: startedAt + 1 }), { storage, idb: false }), true);
  assert.equal((await loadTemuInventory(account, storage, { idb: false })).products[0].skuId, product(2).skuId);
});

test("requires verified creation order, an exact old page overlap, and count reconciliation", async () => {
  const rows = Array.from({ length: 60 }, (_, index) => product(index + 2));
  const cache = snapshot(rows, { scope: "active", shopId: "678", fresh: true, fullScanAt: scannedAt });
  const headProducts = [product(0), product(1), ...rows.slice(0, 20).map(row => ({ ...row, price: 37 }))];
  const options = { headProducts, total: 62, pageSize: 20, order: "created-desc", scope: "active", shopId: "678", account,
    scannedAt: scannedAt + 24 * 60 * 60 * 1000 };
  const reuse = reuseTemuInventoryTail(cache, options);
  assert.deepEqual(reuse.incremental, { added: 2, overlap: 20 });
  assert.equal(reuse.reusedRows, 40);
  assert.equal(reuse.complete, true);
  assert.equal(reuse.fresh, false);
  assert.equal(reuse.products[21].observedAt, options.scannedAt);
  assert.equal(reuse.products[21].price, 37);
  assert.equal(reuse.products[22].observedAt, scannedAt);
  assert.equal(reuse.products[22].price, 34);

  const rejected = [{ order: undefined }, { scope: "all" }, { shopId: "789" }, { total: 61 },
    { headProducts: headProducts.slice(0, 21) }, { headProducts: [product(0, { createdAt: createdAt(2) }), ...headProducts.slice(1)] },
    { headProducts: [...headProducts.slice(0, 21), { ...headProducts[21], skuId: "8888888" }] }];
  for (const unexpected of rejected) assert.equal(reuseTemuInventoryTail(cache, { ...options, ...unexpected }), null);
  const refreshed = { ...cache, ...reuse, startedAt: options.scannedAt - 500, scannedAt: options.scannedAt };
  assert.equal(await saveTemuInventory(refreshed, { scope: "active", shopId: "678" }), true);
  const reload = await loadTemuInventory(account, storage, { scope: "active", shopId: "678" });
  assert.equal(reload.fresh, false);
  assert.deepEqual(reload.observationRanges, [[22, options.scannedAt], [62, scannedAt]]);
  assert.equal((await findTemuInventory(account, { scope: "active", shopId: "678", skuId: rows.at(-1).skuId })).products[0].observedAt, scannedAt);
});

test("page anchors change when product order changes", () => {
  const rows = [product(1), product(2), product(3)];
  assert.deepEqual(makeTemuInventoryPageAnchor(2, rows, "spu"), makeTemuInventoryPageAnchor(2, structuredClone(rows), "spu"));
  assert.notEqual(makeTemuInventoryPageAnchor(2, rows, "spu").digest,
    makeTemuInventoryPageAnchor(2, [rows[0], rows[2], rows[1]], "spu").digest);
});

test("activity reuse accepts only the same shop's completed fresh active scan from today in China", async () => {
  installMemoryIndexedDB();
  const midnight = Date.parse("2026-12-01T16:00:00Z");
  const previous = snapshot([product(1)], { startedAt: midnight - 5000, scannedAt: midnight - 1000 });
  const options = { now: midnight + 5000, storage };
  assert.equal(await saveTemuInventory(previous, { scope: "active" }), true);
  assert.equal(await loadSameDayTemuActiveInventory(account, options), null);

  const today = snapshot([product(2)], { startedAt: midnight + 1000, scannedAt: midnight + 2000 });
  assert.equal(await saveTemuInventory(today, { scope: "all" }), true);
  assert.equal(await loadSameDayTemuActiveInventory(account, options), null);
  assert.equal(await saveTemuInventory(today, { scope: "active" }), true);
  const cached = await loadSameDayTemuActiveInventory(account, options);
  assert.equal(cached.products[0].skuId, product(2).skuId);
  assert.equal(cached.products[0].observedAt, today.scannedAt);
  assert.equal(await loadSameDayTemuActiveInventory("Another shop", options), null);
  assert.equal(await loadSameDayTemuActiveInventory(account, { ...options, now: today.scannedAt - 1 }), null);

  const incomplete = { ...today, startedAt: midnight + 3000, scannedAt: midnight + 4000, complete: false };
  assert.equal(await saveTemuInventory(incomplete, { scope: "active" }), false);
  const carriedTail = { ...incomplete, complete: true, fresh: false, fullScanAt: today.scannedAt, products: cached.products };
  assert.equal(await saveTemuInventory(carriedTail, { scope: "active" }), true);
  assert.equal(await loadSameDayTemuActiveInventory(account, options), null);
});

test("only the official workbook can reuse a verified previous-day active scan for at most 24 hours", async () => {
  installMemoryIndexedDB();
  const at = Date.parse("2026-12-02T13:29:41Z");
  const yesterday = snapshot([product(1)], { startedAt: at - 5000, scannedAt: at });
  const afterMidnight = { now: Date.parse("2026-12-02T16:20:00Z"), forNativeWorkbook: true };
  assert.equal(await saveTemuInventory(yesterday, { scope: "active" }), true);
  assert.equal((await loadTemuCampaignInventory(account, afterMidnight)).products[0].stock, 50);
  assert.equal(await loadSameDayTemuActiveInventory(account, afterMidnight), null);
  assert.equal(await loadTemuCampaignInventory("Different shop", afterMidnight), null);
  assert.equal(await loadTemuCampaignInventory(account, { ...afterMidnight, shopId: "987" }), null);
  assert.equal((await loadTemuCampaignInventory(account, { ...afterMidnight, now: at + 86_400_000 })).scannedAt, at);
  for (const now of [at + 86_400_001, at - 1, NaN]) {
    assert.equal(await loadTemuCampaignInventory(account, { ...afterMidnight, now }), null);
  }
  assert.equal(await saveTemuInventory({ ...yesterday, startedAt: at + 100, scannedAt: at + 200,
    fresh: false, fullScanAt: at }, { scope: "active" }), true);
  assert.equal(await loadTemuCampaignInventory(account, afterMidnight), null);
});

test("activity cache hit skips opening and navigating a product-list worker", async () => {
  installMemoryIndexedDB();
  const current = snapshot([product(3)], { productCount: 1, skcCount: 1, skuCount: 1 });
  assert.equal(await saveTemuInventory(current, { scope: "active" }), true);
  const previous = globalThis.chrome;
  const opened = [];
  let url;
  let workerAttempts = 0;
  globalThis.chrome = {
    tabs: {
      async update(_id, target) { opened.push(target.url); url = target.url; },
      async get() { return { url }; },
      async create() { workerAttempts++; throw Error("unexpected worker"); },
    },
    scripting: {
      async executeScript() { return [{ frameId: 0, result: { ok: true, account, records: [], total: 0 } }]; },
    },
  };
  try {
    const result = await collectHostedCampaigns({
      platform: "temu", tabId: 23, expectedAccount: account, fullInventory: true,
      activeInventory: true, parallelRead: true, windowId: 1, site: "美国", now: scannedAt + 1000,
    });
    assert.equal(result.inventory?.source, "cache");
    assert.equal(result.inventory?.scannedAt, scannedAt);
    assert.equal(result.inventory?.productCount, 1);
    assert.equal(result.inventory?.skcCount, 1);
    assert.equal(result.coverage.products, true);
    assert.equal(result.products[0].skuId, product(3).skuId);
    assert.equal(workerAttempts, 0);
    assert.equal(opened.some(value => new URL(value).pathname === "/goods/list"), false);
    const previousDay = await collectHostedCampaigns({ platform: "temu", tabId: 23, expectedAccount: account, fullInventory: true,
      activeInventory: true, parallelRead: true, windowId: 1, site: "英国", now: scannedAt + 86_400_000, workbookReference: true });
    assert.equal(previousDay.inventory?.source, "cache");
    assert.equal(previousDay.inventory?.workbookIdentityCache, true);
    assert.equal(previousDay.workbookOnly, true);
    assert.equal(workerAttempts, 0);
    assert.equal(opened.some(value => new URL(value).pathname === "/goods/list"), false);
  } finally {
    globalThis.chrome = previous;
  }
});
