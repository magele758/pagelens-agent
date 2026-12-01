import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { temuEditorPage } from "../editor-page.js";

const editor = "https://agentseller.temu.com/goods/edit?productDraftId=42";
const categoryPath = ["服装", "女士上衣"];
const fit = new JSDOM(`
  <main id="page_container_id">
    <div>服装 &gt; 女士上衣</div>
    <div id="productProperties[9]"></div>
    <div id="productName" hidden>
      <div data-testid="beast-core-form-item">
        <div class="Form_itemLabelContent_test"><span>*</span><span>商品名称</span></div>
        <div><textarea id="generated-1" maxlength="150"></textarea></div>
      </div>
      <div data-testid="beast-core-form-item">
        <span id="english-label">英文名称</span>
        <div><textarea aria-labelledby="english-label" maxlength="150"></textarea></div>
      </div>
    </div>
    <table><tbody><tr><td>黑白条纹</td><td>S</td>
      <td><div id="productSkuVolumeWeightMap.s1.inputWeight"><input id="generated-2" type="number" min="1"></div></td>
      <td><div id="productSkuMap.s1.siteSupplierPriceMap.100"><input id="generated-3" type="number" min="0.01"></div></td>
    </tr></tbody></table>
    <div id="productSkcList[0].mainSpec[0]">
      <div class="colour-spec-select_colorSpecSelect__test">
        <input data-testid="beast-core-input-htmlInput" placeholder="花色">
      </div>
    </div>
    <div id="productSkcList[0].carouselImgsI18n.common">
      <div class="upload-trigger_wrap__test">素材中心</div>
      <img src="https://images.example/hero.jpg?thumbnail=300">
    </div>
    <button>创建</button>
  </main>`, { url: editor, runScripts: "outside-only" });
const { document } = fit.window;
fit.window.HTMLElement.prototype.getClientRects = function () {
  return this.closest("[hidden]") ? [] : [{}];
};
const call = request => fit.window.eval(`(${temuEditorPage.toString()})(${JSON.stringify({ href: editor, categoryPath, ...request })})`);
assert.equal((await call({ kind: "inspect" })).code, "EDITOR_LOADING");
document.querySelector("#productName").hidden = false;
const found = await call({ kind: "inspect" });
assert.equal(found.ok, true);
assert.deepEqual(Array.from(found.fields, field => [field.key, field.label, field.required]), [
  ["productName", "中文商品名称", true],
  ["productEnName", "英文商品名称", true],
  ["productSkuVolumeWeightMap.s1.inputWeight", "重量", true],
  ["productSkuMap.s1.siteSupplierPriceMap.100", "申报价格(CNY)", true],
]);
assert.deepEqual(Array.from(found.fields.find(field => field.skuMember === "inputWeight").rowLabels), ["黑白条纹", "S"]);
assert.equal(found.uploads[0].variant, "花色");
assert.deepEqual(Array.from(found.uploads[0].images), ["https://images.example/hero.jpg"]);
assert.equal((await call({ kind: "write", key: "productName", value: "女士条纹 T 恤" })).status, "filled");
assert.equal((await call({ kind: "write", key: "productEnName", value: "Women's Stripe Tee" })).status, "filled");
assert.equal((await call({ kind: "write", key: "productSkuVolumeWeightMap.s1.inputWeight", value: "230" })).status, "filled");
assert.deepEqual([...document.querySelectorAll("textarea")].map(field => field.value), ["女士条纹 T 恤", "Women's Stripe Tee"]);
assert.equal(document.getElementById("generated-2").value, "230");

const english = document.querySelector('textarea[aria-labelledby="english-label"]');
english.after(english.cloneNode());
assert.equal((await call({ kind: "write", key: "productEnName", value: "Ambiguous title" })).code, "FIELD_MISSING");
assert.equal(english.value, "Women's Stripe Tee");
fit.window.close();
console.log("Temu requires real title controls before editor replay and preserves SKU field identity.");

// The live Temu Fabric Weight 1 input sits deep inside Beast Input. Its red star is a sibling of the label.
const weightDom = new JSDOM('<main id="page_container_id"><div id="productName"><textarea></textarea></div></main>', { url: editor, runScripts: "outside-only" });
weightDom.window.HTMLElement.prototype.getClientRects = function () { return [{}]; };
const propertyDocument = weightDom.window.document;
const readProperty = request => weightDom.window.eval(`(${temuEditorPage.toString()})(${JSON.stringify({ href: editor, ...request })})`);
const propertyRow = propertyDocument.createElement("div");
propertyRow.id = "productProperties[6930]";
propertyRow.dataset.testid = "beast-core-form-item";
propertyRow.innerHTML = '<div><span class="Form_itemRequired_5-125-0">*</span><label class="Form_itemLabelContent_5-125-0">面料克重1（g/m²）<span>Fabric Weight 1 (g/m²)</span></label></div>' +
  '<div data-testid="beast-core-grid-row"><div class="Form_itemContentBody_test"><div data-testid="beast-core-input"><div class="IPT_reunitBlock_test"><div class="IPT_inputWrapper_test"><div class="IPT_inputBlock_test"><div class="IPT_inputBlockCell_test"><input type="text" data-testid="beast-core-input-htmlInput" placeholder="请输入(格式要求: 数字/字母/特殊符号)"></div></div></div></div><span>g/㎡</span></div></div></div>';
propertyDocument.querySelector("#page_container_id").append(propertyRow);
const fabricField = () => readProperty({ kind: "inspect" }).then(state => state.fields.find(field => field.key === propertyRow.id));
assert.match((await fabricField()).label, /面料克重1/u);
assert.equal((await fabricField()).required, true);
assert.equal((await fabricField()).value, "");
assert.equal((await readProperty({ kind: "write", key: propertyRow.id, value: 245 })).status, "filled");
assert.equal((await fabricField()).value, "245");
// A changed component with two identical, required numeric attributes cannot be silently accepted.
const duplicate = propertyRow.cloneNode(true);
duplicate.querySelector("input").value = "";
propertyRow.after(duplicate);
assert.ok((await readProperty({ kind: "inspect" })).unsupported.some(field => field.required && field.valuePresent === false));

weightDom.window.close();
