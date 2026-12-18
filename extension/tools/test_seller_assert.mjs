import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertSellerSnapshot, computeBusinessHash } from "../flows/shared/seller-assert.js";

const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
const sample = "订单号 1 金额 10";
const sampleHash = await computeBusinessHash(sample);

assert.match(sampleHash, /^[0-9a-f]{64}$/);
assert.equal(sampleHash, await computeBusinessHash(sample));
assert.equal(sampleHash, sha(sample));
assert.notEqual(sampleHash, await computeBusinessHash(`${sample} 运费 2`));
assert.equal(await computeBusinessHash(""), sha(""));
assert.equal(await computeBusinessHash(null), sha(""));
assert.equal(await computeBusinessHash(12), sha("12"));

const quintuple = {
  windowId: 3,
  businessObject: "seller-orders",
  beforeState: "rows-visible",
  action: "submit-batch",
  expectedPostcondition: "rows-cleared",
};
const allowed = url => url.startsWith("https://seller.example/");
const fresh = "a".repeat(64);
const prior = "b".repeat(64);

function gate(extra = {}) {
  return assertSellerSnapshot({
    url: "https://seller.example/orders",
    code: "",
    businessHash: fresh,
    rowCount: 4,
    previousHash: prior,
    allowedUrl: allowed,
    anchorPresent: true,
    quintuple,
    ...extra,
  });
}

let submits = 0;
const count = result => {
  if (result.status === "ok") submits += 1;
  return result;
};

for (const code of ["login-required", "verification-required", "dialog-open", "page-changed"]) {
  const result = count(gate({ code }));
  assert.equal(result.status, "undetermined", code);
  assert.equal(result.ok, false, code);
  assert.equal(result.submitCount, 0, code);
  assert.equal(result.retry, false, code);
  assert.notEqual(result.status, "ok", code);
  assert.equal(result.code, code);
}

for (const result of [
  count(gate({ code: "missing-anchor" })),
  count(gate({ code: "anchor-missing" })),
  count(gate({ code: "", anchorPresent: false })),
  count(gate({ code: "missing-anchor", anchorPresent: false })),
]) {
  assert.equal(result.status, "undetermined");
  assert.equal(result.ok, false);
  assert.equal(result.submitCount, 0);
  assert.equal(result.retry, false);
}

const stale = count(gate({ businessHash: fresh, previousHash: fresh }));
assert.equal(stale.status, "stale-snapshot");
assert.equal(stale.ok, false);
assert.equal(stale.submitCount, 0);
assert.equal(stale.retry, false);
assert.equal(stale.businessHash, fresh);

const blockedStale = count(gate({ code: "login-required", businessHash: fresh, previousHash: fresh }));
assert.equal(blockedStale.status, "undetermined");
assert.equal(blockedStale.submitCount, 0);

const overlay = count(gate({ code: "overlay" }));
assert.equal(overlay.status, "undetermined");
assert.equal(overlay.ok, false);
assert.equal(overlay.submitCount, 0);
assert.equal(overlay.retry, false);

const bounded = count(gate({ url: "https://other.example/orders", code: "" }));
assert.equal(bounded.status, "undetermined");
assert.equal(bounded.ok, false);
assert.equal(bounded.submitCount, 0);
assert.equal(bounded.retry, false);

assert.equal(submits, 0, "failure fixtures do not count a submit");

const clean = count(gate({
  code: "",
  anchorPresent: true,
  businessHash: fresh,
  previousHash: prior,
  url: "https://seller.example/orders",
  allowedUrl: allowed,
}));
assert.equal(clean.status, "ok");
assert.equal(clean.ok, true);
assert.equal(clean.submitCount, 1);
assert.equal(clean.retry, false);
assert.equal(clean.code, "");
assert.equal(clean.businessHash, fresh);
assert.equal(clean.rowCount, 4);
assert.deepEqual(clean.quintuple, quintuple);
assert.equal(submits, 1);

const omitted = assertSellerSnapshot({
  url: "https://seller.example/orders",
  code: "",
  businessHash: fresh,
  rowCount: 1,
  previousHash: "",
});
assert.equal(omitted.status, "ok");
assert.equal(omitted.ok, true);
assert.equal(omitted.submitCount, 1);
assert.equal(omitted.retry, false);
assert.equal(omitted.quintuple, null);

const blankHashes = assertSellerSnapshot({ code: "", businessHash: "", previousHash: "", rowCount: 0 });
assert.equal(blankHashes.status, "ok");
assert.equal(blankHashes.submitCount, 1);

console.log("seller-assert: 9 cases passed");
