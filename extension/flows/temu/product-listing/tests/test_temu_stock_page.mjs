import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { temuStockPage } from "../stock-page.js";

const href = "https://agentseller.temu.com/goods/edit?productDraftId=42";
const dom = new JSDOM(`
  <main id="page_container_id">
    <div id="sku_stock_10004_16066">
      <span class="sku-stock-input_stockView__mock">-</span>
      <svg data-testid="beast-core-icon-edit"></svg>
    </div>
    <div id="sku_stock_other">
      <span class="sku-stock-input_stockView__mock">4</span>
      <svg data-testid="beast-core-icon-edit"></svg>
    </div>
    <button id="publish">创建</button>
  </main>`, { url: href, runScripts: "outside-only" });
const { document } = dom.window;
dom.window.Element.prototype.getClientRects = function () {
  return this.closest("[hidden]") ? [] : [{}];
};
const call = args => dom.window.eval(
  `(${temuStockPage.toString()})(${JSON.stringify({ href, key: "10004_16066", ...args })})`,
);
const display = document.querySelector("#sku_stock_10004_16066 span");
const otherDisplay = document.querySelector("#sku_stock_other span");
let confirmed = 0;
let cancelled = 0;
let otherClicked = 0;
let publishClicked = 0;
let rejectedConfirmation = false;
let missingCurrentSku = false;
let warehouseConflict = false;
let multipleSkus = false;
let hideStockSummary = false;
let warehouseDefaults = {};

const title = '<div class="MDL_header_mock"><span>填写库存</span></div>';
const input = (id, value = "") =>
  `<input id="${id}" type="text" data-testid="beast-core-inputNumber-htmlInput" placeholder="请输入" value="${value}">`;
document.querySelector("#sku_stock_other svg").addEventListener("click", () => otherClicked++);
document.querySelector("#publish").addEventListener("click", () => publishClicked++);
document.querySelector("#sku_stock_10004_16066 svg").addEventListener("click", () => {
  const dialog = document.createElement("div");
  dialog.className = "MDL_inner_mock";
  dialog.dataset.testid = "beast-core-modal-inner";
  const currentSku = missingCurrentSku ? "" : "<em>当前SKU</em>";
  const otherRow = warehouseConflict
    ? `<tr><td>456</td><td>${input("other", warehouseDefaults.other)}</td><td>美国站</td></tr>`
    : multipleSkus ? `<tr><td>橙色</td><td>123</td><td>${input("other", warehouseDefaults.other)}</td><td>美国站</td></tr>` : "";
  dialog.innerHTML = `
    ${title}
    <section>${input("bulk")}<button>批量填写</button></section>
    <table class="another-class performance-table_performanceTable__mock"><thead><tr><th>颜色</th><th>尺码</th><th>发货仓</th>
      <th>当前库存 （选填，若填写请确保库存数准确）</th><th>覆盖站点</th></tr></thead><tbody>
      <tr><td rowspan="${warehouseConflict ? 2 : 1}">花色</td><td rowspan="${otherRow ? 2 : 1}">S ${currentSku}</td>
        <td>123</td><td>${input("current", warehouseDefaults.current)}</td><td>美国站</td></tr>
      ${otherRow}</tbody></table>
    <button id="confirm">确认</button><button id="cancel">取消</button>`;
  // Match the live React tree, where the header cells are direct children.
  const head = dialog.querySelector("thead");
  head.replaceChildren(...head.rows[0].cells);
  assert.equal(head.rows.length, 0);
  dialog.querySelector("#confirm").addEventListener("click", () => {
    confirmed++;
    assert.equal(dialog.querySelector("#bulk").value, "");
    if (!rejectedConfirmation) {
      if (hideStockSummary) warehouseDefaults = { current: dialog.querySelector("#current").value, other: dialog.querySelector("#other")?.value };
      display.textContent = hideStockSummary ? "-" : dialog.querySelector("#current").value || "-";
      // The live dialog saves the complete grid, clearing unfilled rows.
      if (multipleSkus) otherDisplay.textContent = hideStockSummary ? "-" : dialog.querySelector("#other").value || "-";
    }
    dialog.remove();
  });
  dialog.querySelector("#cancel").addEventListener("click", () => {
    cancelled++;
    assert.equal(dialog.querySelector("#current").value, dialog.querySelector("#current").defaultValue);
    dialog.remove();
  });
  document.body.append(dialog);
});

assert.equal((await call({ kind: "inspect" })).value, undefined);
assert.equal((await call({ kind: "write", value: "1.5" })).code, "VALUE_INVALID");
assert.equal((await call({ kind: "write", value: "1", href: href.replace("42", "43") })).code, "PAGE_CHANGED");
assert.equal((await call({ kind: "write", value: "1" })).status, "verified");
assert.equal((await call({ kind: "inspect" })).value, "1");
assert.equal((await call({ kind: "write", value: "1" })).status, "unchanged");
assert.equal(confirmed, 1);
assert.equal((await call({ kind: "write", value: "0" })).value, "0");

const foreign = document.createElement("div");
foreign.className = "MDL_inner_foreign";
foreign.textContent = "活动确认";
document.body.append(foreign);
assert.equal((await call({ kind: "write", value: "1" })).code, "MODAL_BLOCKED");
assert.ok(foreign.isConnected);
foreign.remove();

missingCurrentSku = true;
assert.equal((await call({ kind: "write", value: "1" })).code, "SKU_STOCK_WAREHOUSE_REQUIRED");
missingCurrentSku = false;
assert.equal(cancelled, 1);
assert.equal(confirmed, 2);
assert.equal(display.textContent, "0");

warehouseConflict = true;
assert.equal((await call({ kind: "write", value: "1", warehouse: "123" })).code, "SKU_STOCK_WAREHOUSE_REQUIRED");
warehouseConflict = false;
assert.equal(cancelled, 2);

multipleSkus = true;
assert.equal((await call({ kind: "write", value: "1" })).code, "SKU_STOCK_WAREHOUSE_REQUIRED");
const rows = [
  { key: "10004_16066", labels: ["花色", "S", "美国站"], value: 1 },
  { key: "other", labels: ["橙色", "S"], value: 2 },
];
const batch = await call({ kind: "write-batch", rows });
assert.equal(batch.status, "verified");
assert.deepEqual({ ...batch.values }, { "10004_16066": "1", other: "2" });
assert.equal(confirmed, 3);
assert.equal((await call({ kind: "write-batch", rows })).status, "unchanged");

const invalidRows = [{ ...rows[0], value: 5 }, { ...rows[1], labels: ["黑色", "S"] }];
assert.equal((await call({ kind: "write-batch", rows: invalidRows })).code, "SKU_STOCK_WAREHOUSE_REQUIRED");
assert.equal(display.textContent, "1");
assert.equal(otherDisplay.textContent, "2");
assert.equal(cancelled, 4);

rejectedConfirmation = true;
assert.equal((await call({ kind: "write-batch", rows: [{ ...rows[0], value: 5 }, rows[1]] })).code, "SKU_QUANTITY_UNVERIFIED");
assert.equal(confirmed, 4);
assert.equal(otherClicked, 0);
assert.equal(publishClicked, 0);
assert.equal(display.textContent, "1");
assert.equal(otherDisplay.textContent, "2");
rejectedConfirmation = false;
hideStockSummary = true;
const zeros = rows.map(row => ({ ...row, value: 0 }));
const emptyStock = await call({ kind: "inspect-rows", rows: zeros });
assert.deepEqual({ ...emptyStock.values }, { "10004_16066": null, other: null });
const persistedZeros = await call({ kind: "write-batch", rows: zeros });
assert.deepEqual({ ...persistedZeros.values }, { "10004_16066": "0", other: "0" });
const afterConfirmation = confirmed;
assert.equal((await call({ kind: "inspect-rows", rows: zeros })).status, "unchanged");
assert.equal(confirmed, afterConfirmation);
assert.equal(display.textContent, "-");
warehouseDefaults.other = "";
const changed = await call({ kind: "inspect-rows", rows: zeros });
assert.deepEqual({ ...changed.values }, { "10004_16066": "0", other: null });
assert.equal(confirmed, afterConfirmation);

const table = document.createElement("table");
table.innerHTML = `<thead><tr><th>规格</th><th>库存（选填，若未填写则默认为0，请在发布前修改）</th></tr></thead>
  <tbody><tr><td>S</td><td></td></tr><tr><td>M</td><td></td></tr></tbody>`;
document.getElementById("page_container_id").append(table);
table.rows[1].cells[1].append(display.parentNode);
table.rows[2].cells[1].append(otherDisplay.parentNode);
const defaultStock = await call({ kind: "write-batch", rows: zeros });
assert.equal(defaultStock.status, "unchanged");
assert.deepEqual([...defaultStock.defaultedKeys], zeros.map(row => row.key));
assert.equal((await call({ kind: "inspect" })).source, "platform-default");
table.rows[0].cells[1].textContent = "库存（选填）";
assert.equal((await call({ kind: "inspect" })).value, undefined);
// Captured draft 40561273204: an unclassed span and the edit icon share one wrapper.
const plainStock = document.createElement("div");
plainStock.id = "sku_stock_10004_69544084";
plainStock.innerHTML = '<div><span class="">0</span><svg data-testid="beast-core-icon-edit"></svg></div>';
document.getElementById("page_container_id").append(plainStock);
const plain = args => call({ kind: "inspect", key: "10004_69544084", ...args });
assert.equal((await plain()).value, "0");
assert.equal((await plain()).source, "listing");
assert.equal((await plain({ kind: "write", value: "0" })).status, "unchanged");
const number = plainStock.querySelector("span");
number.textContent = "3";
assert.equal((await plain()).value, "3");
const badge = document.createElement("span");
badge.textContent = "6";
number.after(badge);
assert.equal((await plain()).value, undefined);
badge.remove();
number.textContent = "-";
plainStock.prepend(badge);
assert.equal((await plain()).value, undefined);
number.innerHTML = "<em>3</em>";
assert.equal((await plain()).value, undefined);
dom.window.close();
console.log("Temu confirms and verifies the whole SKU warehouse stock grid without touching bulk fields.");
