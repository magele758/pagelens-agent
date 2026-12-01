import assert from "node:assert/strict";
import test from "node:test";
import {prepareHostedShopeeInput} from "../flows/temu/hosted/shopee-input.js";

test("restores missing SKC prices and conserves available stock across a hosted Shopee product", () => {
  const source = {title:"男士连帽卫衣", marketResearch: {referenceTitle:"Men's plaid hoodie, long sleeve"},
    variant:{name:"颜色",options:[{option:"蓝",sku:"one",quantity:"5"}, {option:"绿",sku:"two"}, {option:"红",sku:"three"}]}};
  const input = prepareHostedShopeeInput(source,{price:"219",quantity:"12",weight:"0.62"});
  assert.equal(input.category,"男装 > 连帽衣&卫衣 > 连帽衣");
  assert.equal(input.attributes.袖长,"长袖");
  assert.deepEqual(input.variant.options.map(row=>[row.price,row.quantity]),[["219","5"],["219","4"],["219","3"]]);
  assert.equal(source.variant.options[1].quantity,undefined);
  const missing = prepareHostedShopeeInput({sku:"unknown", variant:{name:"款式",option:"素色",sku:"x"}});
  assert.equal(missing.price,undefined);
  assert.equal(missing.variant.quantity,undefined);
  const explicit = prepareHostedShopeeInput({ ...source,category:"已选类目",price:"233",attributes:{袖长:"短袖"} },
    { price:"219",quantity:"1" });
  assert.equal(explicit.category,"已选类目");
  assert.equal(explicit.attributes.袖长,"短袖");
  assert.equal(explicit.variant.options[0].price,"233");
  assert.equal(explicit.variant.options[1].quantity,undefined);
});
