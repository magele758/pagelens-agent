import assert from "node:assert/strict";
import { test } from "node:test";
import { recommendTemuDelists } from "../delist-candidates.js";

const account = "Sample Shop";
const now = Date.parse("2026-12-03T03:00:00Z");
const period = { from: "2026-11-03", through: "2026-12-02" };
const row = (id, fields = {}) => ({ id: String(id), skcId: String(id + 100), skuId: String(id + 200),
  title: "样品 " + id, country: "英国站", listed: true, createdAt: "2026-09-02 12:00:00", ...fields });
const report = (rows, fields = {}) => ({ account, site: "UK", ...period, grain: "SKC", rows, ...fields });
const trafficRow = (id, exposures = 0, clicks = 0) => ({ id: String(id), exposures, clicks });
const salesRow = (id, unitsSold = 0) => ({ id: String(id), unitsSold });
const run = (products, traffic, sales, options = {}) => recommendTemuDelists({
  inventory: { account, complete: true, products, ...options.inventory },
  traffic, sales, site: "英国", now,
});

test("only a fresh, complete empty inventory needs no traffic report", () => {
  const inventory = { fresh: true, total: 0, liveCount: 0 };
  const result = run([], undefined, undefined, { inventory });
  assert.equal(result.status, "completed");
  assert.equal(result.data.inventoryEmpty, true);
  assert.equal(result.data.reportAvailable, false);
  for (const invalid of [{ total: 1 }, { liveCount: null }, { fresh: false }, { complete: false }, { sampled: true }])
    assert.equal(run([], undefined, undefined, { inventory: { ...inventory, ...invalid } }).status, "needs_review");
});

test("returns only verified low-traffic, zero-sales SKCs with the complete period", () => {
  const out = run([row(1), row(2), row(3), row(4), row(5, { createdAt: "2026-11-25" }),
    row(6, { country: "美国站" }), row(7, { listedAt: "2026-08-01" })],
  report([trafficRow(101, 10), trafficRow(102, 11), trafficRow(103, 2, 1), trafficRow(104), trafficRow(107)]),
  report([salesRow(101), salesRow(102), salesRow(103), salesRow(104, 1), salesRow(107)]));
  assert.equal(out.status, "completed");
  assert.deepEqual(out.data.period, period);
  assert.equal(out.data.scannedCount, 6);
  assert.equal(out.data.coverageComplete, true);
  assert.deepEqual(out.data.candidates.map(item => [item.skcId, item.impressions30d, item.ageBasis]),
    [["107", 0, "listing"], ["101", 10, "creation"]]);
  assert.equal(out.data.candidates[0].listedDays, 124);
  assert.equal(out.data.candidates[1].listedDays, undefined);
});

test("missing, conflicting, or multi-market product rows do not imply zero", () => {
  const out = run([row(1), row(2), row(3), row(4, { country: "英国站、德国站" }),
    row(5, { country: "英国站…" })],
  report([trafficRow(101), trafficRow(102), trafficRow(102, 1), { id: "103", exposures: 0 },
    trafficRow(104), trafficRow(105)]),
  report([salesRow(102), salesRow(103), salesRow(104), salesRow(105)]));
  assert.equal(out.status, "needs_review");
  assert.equal(out.data.unverifiedCount, 5);
  assert.equal(out.data.candidates.length, 0);
});

test("SKU reports require values for every SKU of a style", () => {
  const products = [row(1), row(1, { skuId: "299" })];
  const traffic = report([trafficRow(201, 4), trafficRow(299, 5)], { grain: "SKU" });
  const sales = report([salesRow(201), salesRow(299)], { grain: "SKU" });
  assert.equal(run(products, traffic, sales).data.candidates[0].impressions30d, 9);
  assert.equal(run(products, traffic, { ...sales, rows: [salesRow(201)] }).data.unverifiedCount, 1);
  assert.equal(run(products, traffic, sales, { inventory: { hiddenVariantRows: 1 } }).data.reportAvailable, false);
});

test("incomplete scan, future dates, weekly totals, and another shop cannot support a recommendation", () => {
  const products = [row(1)];
  const traffic = report([trafficRow(101)]);
  const sales = report([salesRow(101)]);
  assert.equal(run(products, traffic, sales, { inventory: { complete: false } }).status, "needs_review");
  const invalid = [{ account: "Other Shop" }, { site: "US" }, { from: "2026-11-26" },
    { from: "2026-11-04", through: "2026-12-03" }, { from: "2026-11-02", through: "2026-12-01" },
    { grain: "merchant" }, { from: "2026-11-99" }];
  for (const patch of invalid) {
    const out = run(products, traffic, { ...sales, ...patch });
    assert.equal(out.data.reportAvailable, false, JSON.stringify(patch));
    assert.equal(out.data.candidateCount, 0);
  }
});

test("uses the displayed rolling 30 days when the report includes today without treating a new product as 30 days old", () => {
  const range = { from: "2026-11-04", through: "2026-12-03" };
  const result = run([row(1), row(2, { createdAt: "2026-11-04" })],
    report([trafficRow(101), trafficRow(102)], range), report([salesRow(101), salesRow(102)], range));
  assert.deepEqual(result.data.period, range);
  assert.deepEqual(result.data.candidates.map(item => item.skcId), ["101"]);
});
