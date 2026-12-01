import assert from "node:assert/strict";
import { test } from "node:test";
import { webcrypto } from "node:crypto";
import { JSDOM } from "jsdom";
import { captureTemuReviewFingerprint } from "../flows/temu/review-fingerprint.js";

const url = "https://agentseller.temu.com/goods/edit?productDraftId=123";
async function fixture(t) {
  const dom = new JSDOM(`<main id="page_container_id">
    <section id="productName"><input value="原商品"></section>
    <select id="care"><option>水洗</option><option>干洗</option></select>
    <div id="colors" role="combobox" aria-selected="true">蓝色</div>
    <table><tbody><tr><td><input value="货号-S"></td><td><input type="number" value="18"></td></tr></tbody></table>
    <div id="album"><img src="/item-front.png"><img src="/item-back.png"></div>
    <p id="productSizeTemplateIds">已添加</p><div id="freightTemplateId">模板A</div>
    <div id="shipmentLimitSecond">7日</div><div contenteditable="true">详情</div>
  </main>`, { url, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const w = dom.window;
  Object.defineProperty(w, "crypto", { value: webcrypto });
  w.TextEncoder = TextEncoder;
  w.HTMLElement.prototype.getClientRects = function() { return this.hidden ? [] : [{}]; };
  if (w.document.readyState === "loading") await new Promise(r => w.addEventListener("load", r, { once:true }));
  const observed = new Map();
  const listen = w.addEventListener.bind(w);
  w.addEventListener = (type, fn, ...args) => {
    observed.set(type, fn);
    return listen(type, fn, ...args);
  };
  const refs = { optionalRequired:false, truncated:false, doc:"document-one", finalDoc:"document-one" };
  const record = { id:4, url, status:"complete" };
  const api = {
    tabs: { get: async () => record },
    webNavigation: { getFrame: async () => ({documentId:refs.finalDoc,url}) },
    scripting: { executeScript: async ({func,args,target,world}) => {
      assert.equal(world, "ISOLATED");
      if (target.documentIds) assert.equal(target.documentIds[0], refs.doc);
      let result;
      if (func.name === "temuEditorPage") result = { ok:true, fields:[{key:"productName",value:"原商品"},
        {key:"sku",skuMember:"skuCode",value:"货号-S"}, {key:"care",required:refs.optionalRequired,value:""}],uploads:[{markers:2,minimum:1}],validation:[],truncated:refs.truncated };
      else if (func.name === "temuControls") result = {ok:true,fields:[
        {key:"freightTemplateId", value:"模板A"},{key:"shipmentLimitSecond",value:"7日"}]};
      else result = await w.eval(`(${func.toString()})(${JSON.stringify(args[0])})`);
      return [{frameId:0,documentId:refs.doc,result}];
    } },
  };
  return { refs, doc:w.document, api, tab:record, observed };
}

test("stable across read-only scans; captures values, selected options, media order and chart and delivery changes", async t => {
  const {doc,api} = await fixture(t);
  const capture = () => captureTemuReviewFingerprint(4, api);
  const first = await capture();
  assert.match(first.digest, /^[a-f0-9]{64}$/u);
  assert.equal(first.documentId,"document-one");
  assert.deepEqual(await capture(),first);
  const changes = [
    () => {doc.querySelector("tbody input[type=number]").value="19";},
    () => {doc.querySelector("select").selectedIndex=1;},
    () => {doc.querySelector("#colors").setAttribute("aria-selected","false");},
    () => {const album=doc.querySelector("#album");album.append(album.firstElementChild);},
    () => {doc.querySelector("#freightTemplateId").textContent="模板B";},
    () => {doc.querySelector("#productSizeTemplateIds").textContent="模板B";},
    () => {doc.querySelector("[contenteditable]").textContent="人工说明";},
  ];
  let previous=first.digest;
  for(const change of changes) {change();const next=await capture();assert.notEqual(next.digest,previous);previous=next.digest;}
});

test("unreliable or stale editor evidence returns null",async t=>{
  const {refs,doc,api,tab} = await fixture(t);
  refs.truncated=true;
  assert.equal(await captureTemuReviewFingerprint(4,api),null);
  refs.truncated=false; refs.optionalRequired=true;
  assert.equal(await captureTemuReviewFingerprint(4,api),null);
  refs.optionalRequired=false; refs.finalDoc="document-two";
  assert.equal(await captureTemuReviewFingerprint(4,api),null);
  refs.finalDoc=refs.doc;
  const modal=doc.createElement("div");modal.setAttribute("role","dialog");doc.body.append(modal);
  assert.equal(await captureTemuReviewFingerprint(4,api),null);modal.remove();
  tab.pendingUrl=url;assert.equal(await captureTemuReviewFingerprint(4,api),null);
});

test("manual interaction with an opaque chart invalidates the original baseline even after its dialog closes", async t => {
  const { doc, api, observed } = await fixture(t);
  const before = await captureTemuReviewFingerprint(4, api);
  const target = doc.querySelector("#productSizeTemplateIds");
  observed.get("pointerdown")({ isTrusted: false, target });
  assert.deepEqual(await captureTemuReviewFingerprint(4, api), before);
  observed.get("pointerdown")({ isTrusted: true, target });
  const after = await captureTemuReviewFingerprint(4, api);
  assert.equal(after.documentId, before.documentId);
  assert.notEqual(after.digest, before.digest);
});
