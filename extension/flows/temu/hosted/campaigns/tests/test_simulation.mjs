import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bindCampaignCostPreview } from "../simulation.js";

const book = { quotes: [
  { style: "针织连帽衫", country: "美国", currency: "CNY", listing: 210, floor: 170, activity: 159, costAfterSales:110 },
  { style: "针织连帽衫", country: "德国", currency: "CNY", listing: 194, floor: 160, activity: 143, costAfterSales:102.81 },
] };
function render(rules, data, inspect) {
  const old = globalThis.document;
  const win = new JSDOM("").window;
  globalThis.document = win.document;
  try { inspect(bindCampaignCostPreview({ rules }, data), win); } finally { globalThis.document = old; }
}
test("workbook preview uses the exact style and country prices and never claims margin or eligibility", () => {
  render({ maxPrice: 150, currency: "CNY" }, book, (box, win) => {
    const select = box.querySelector("select");
    assert.equal(select.options.length, 2);
    assert.match(box.textContent, /最低活动价 ¥159.00/);
    assert.match(box.textContent, /低于表内最低活动价/);
    select.value = "1"; select.dispatchEvent(new win.Event("change"));
    assert.match(box.textContent, /¥143.00 至 ¥150.00/);
    assert.match(box.textContent, /毛利 28.10%/);
    assert.doesNotMatch(box.textContent, /已符合|已报名/);
  });
});
test("missing or incompatible workbook and missing official reference preserve uncertainty", () => {
  render({}, null, box => assert.match(box.textContent, /导入真实核价表/));
  render({ maxPrice: 150, currency: "USD" }, book, box => assert.match(box.textContent, /币种不同/));
  render({ minDiscountPct: 30 }, book, box => assert.match(box.textContent, /需取得该 SKU 的平台折扣参考价/));
});
