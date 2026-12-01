import assert from "node:assert/strict";
import test from "node:test";
import { acquireTemuReviewTab, adoptHostedTemuReviewTabs, inspectHostedTemuReview, listHostedTemuReplays,
  recordTemuReviewTab } from "../flows/temu/listing-workers.js";

const root = "/products/run";
const href = id => `https://agentseller.temu.com/goods/edit?productDraftId=${id}`;
const digest = "a".repeat(64);
const event = () => {
  const listeners = new Set();
  return { addListener: f => listeners.add(f), removeListener: f => listeners.delete(f),
    emit: (...args) => listeners.forEach(f => f(...args)), size: () => listeners.size };
};

function fixture() {
  const data = {}, pages = new Map(), events = [], onChanged = event(), onRemoved = event();
  let number = 0, queue = Promise.resolve();
  const api = {
    locks: { request(_key, fn) { const next = queue.then(fn); queue = next.catch(() => {}); return next; } },
    storage: { local: {
      get: async key => ({ [key]: structuredClone(data[key]) }),
      set: async patch => { Object.assign(data, structuredClone(patch)); onChanged.emit(
        Object.fromEntries(Object.keys(patch).map(k => [k, {}])), "local"); },
    }, onChanged },
    tabs: {
      get: async id => { const t=pages.get(id); if(!t) throw Error("No tab"); return t; },
      remove: async id => {
        assert.ok(Object.values(data).some(entries => entries.some?.(e => e.status === "releasing" && e.sourceTabId === id)),
          "recovery must already be durable when releasing a form");
        events.push(["release",id]);pages.delete(id);onRemoved.emit(id);
      }, onRemoved, onActivated: event(),
    },
    windows: { get: async id => ({ id, focused: pages.get(id)?.focused }), onFocusChanged: event() },
    scripting: { executeScript: async ({target, func, args}) => {
      const t = pages.get(target.tabId);
      if (!t || target.documentIds && !target.documentIds.includes(t.documentId)) throw Error("Document changed");
      let result;
      if (func.name === "temuEditorPage") result = {ok:true,fields:[
        { key:"productName",value:"卫衣" }, { key:"sku",skuMember:"skuCode",value:t.sku ? "matched-01" : "" }
      ],uploads:[{markers:t.images}], truncated:false};
      else if(func.name === "temuControls") result = {ok:!t.blocked,fields:[
        ...Array.from({length:4},(_,i)=>({key:`productProperties[${i}]`,value:i<t.attributes?"选中":""})),
        {key:"freightTemplateId",value:t.services?"模板":""},{key:"shipmentLimitSecond",value:t.services?"7日":""},
      ]};
      else { if(args[0])t.guarded=true;result=t.guarded&&!t.touched; }
      return [{frameId:0,documentId:t.documentId,result}];
    } },
    readReviewProducts: async () => ({ok:true,root,products:["A","B","C","D"].map(folder=>({
      folder,title:folder,input:{title:folder,sku:folder,imagePath:root+"/"+folder+"/main.jpg"},
    }))}),
    captureReviewFingerprint: async id => ({documentId:pages.get(id).documentId,digest:pages.get(id).digest}),
  };
  function create(folder) {
    const id=++number, tab={id,windowId:id,folder,url:href(id),status:"complete",active:true,focused:false,digest,
      documentId:"doc"+id,images:3,sku:true,services:true,attributes:4};
    pages.set(id,tab);events.push(["open",id]);return tab;
  }
  const acquire=(folder,extra={})=>acquireTemuReviewTab({root,folder,api,create:async()=>create(folder),...extra});
  const finish=(tab,status="ready-for-review")=>recordTemuReviewTab({tabId:tab.id,url:tab.url,productSku:tab.folder},status,api);
  const close=id=>{pages.delete(id);onRemoved.emit(id);};
  return {api,data,pages,events,acquire,finish,create,close};
}

test("an unchanged draft URL alone cannot prove the original fields or media survived a reload",async()=>{
  const f=fixture(), tab=f.create("A"), row={temu:{tabId:tab.id,url:tab.url}};
  assert.equal((await inspectHostedTemuReview(row,f.api)).status,"live");
  Object.assign(tab,{documentId:"reloaded",images:0,sku:false,attributes:0,services:false});
  assert.equal((await inspectHostedTemuReview(row,f.api)).status,"empty");
  tab.attributes=2;
  assert.equal((await inspectHostedTemuReview(row,f.api)).status,"unverified");
  tab.blocked=true;
  assert.equal((await inspectHostedTemuReview(row,f.api)).status,"unverified");
  tab.url=href(880);
  assert.equal((await inspectHostedTemuReview(row,f.api)).status,"changed");
  f.close(tab.id);
  assert.equal((await inspectHostedTemuReview(row,f.api)).status,"closed");
});
test("one real product owns one tab; the third rotates the oldest replayable background form",async()=>{
  const f=fixture(), {tab:a}=await f.acquire("A"), {tab:b}=await f.acquire("B");
  await f.finish(a);await f.finish(b);
  const same=await f.acquire("A");
  assert.equal(same.existing.tabId,a.id);
  assert.equal(same.existing.previousStatus,"ready-for-review");
  const {tab:c}=await f.acquire("C");assert.ok(c);
  assert.deepEqual([...f.pages.keys()],[b.id,c.id]);
  const [archived]=await listHostedTemuReplays(f.api);
  assert.equal(archived.root,root);assert.equal(archived.folder,"A");assert.equal(archived.productSku,"A");
  assert.equal(archived.status,"replayable");assert.equal(archived.tabId,null);
});
for(const [name,block] of [
  ["focused",f=>{f.pages.get(1).focused=true;}],
  ["taken over",f=>{f.pages.get(1).touched=true;}],
  ["modified",f=>{f.pages.get(1).digest="b".repeat(64);}],
  ["different document",f=>{f.pages.get(1).documentId="new";}],
  ["missing local product",f=>{f.api.readReviewProducts=async()=>({ok:false});}],
  ["missing original fingerprint",f=>{f.api.captureReviewFingerprint=async()=>null;}],
]){
  test(`keeps a ${name} or incomplete form and resumes the queue only after a slot is free`,async()=>{
    const f=fixture(), {tab:a}=await f.acquire("A"), {tab:b}=await f.acquire("B");
    await f.finish(a);await f.finish(b,"needs-review");block(f);
    const waiting=Promise.withResolvers();const pending=f.acquire("C",{onWait:waiting.resolve});
    await waiting.promise;assert.equal(f.pages.size,2);assert.equal((await listHostedTemuReplays(f.api)).length,0);
    f.close(b.id);const {tab:c}=await pending;
    assert.deepEqual([...f.pages.keys()],[a.id,c.id]);assert.equal(f.api.tabs.onRemoved.size(),0);
  });
}
test("migration preserves original verified tabs; an unverified historical state does not authorize rotation",async()=>{
  const f=fixture(), a=f.create("A"), b=f.create("B");
  const row=t=>({folder:t.folder,temu:{url:t.url,tabId:t.id,status:"ready-for-review"}});
  await adoptHostedTemuReviewTabs({output:root,products:[row(a),row(b)]},f.api);
  const observed=Promise.withResolvers(), stop=new AbortController();
  const pending=f.acquire("C",{signal:stop.signal,onWait:observed.resolve});
  await observed.promise;stop.abort();await assert.rejects(pending,{name:"AbortError"});
  assert.equal(f.pages.size,2);
  await adoptHostedTemuReviewTabs({output:root,products:[{...row(a),temu:{...row(a).temu,
    reviewFingerprint:{documentId:a.documentId,digest}}}]},f.api);
  assert.ok((await f.acquire("C")).tab);
  assert.ok(f.pages.has(b.id));assert.ok(!f.pages.has(a.id));
});

test("a change during recovery-record persistence cancels release and removes the tentative record", async () => {
  const f = fixture();
  const { tab: a } = await f.acquire("A"), { tab: b } = await f.acquire("B");
  await f.finish(a);
  await f.finish(b, "needs-review");
  const originalSet = f.api.storage.local.set;
  f.api.storage.local.set = async patch => {
    await originalSet(patch);
    if (Object.values(patch).some(records => records.some(r => r.status === "releasing"))) {
      a.digest = "b".repeat(64);
    }
  };
  const queued = Promise.withResolvers();
  const pending = f.acquire("C", { onWait: queued.resolve });
  await queued.promise;
  assert.deepEqual(await listHostedTemuReplays(f.api), []);
  assert.ok(f.pages.has(a.id));
  f.close(b.id);
  await pending;
});

test("reading the previous run does not rearm a human-interaction guard lost on extension reload", async () => {
  const f = fixture();
  const { tab: a } = await f.acquire("A"), { tab: b } = await f.acquire("B");
  const reviewFingerprint = await f.finish(a);
  await f.finish(b, "needs-review");
  a.guarded = false;
  await adoptHostedTemuReviewTabs({ output: root, products: [{folder: "A",
    temu: {tabId: a.id, url: a.url, status: "ready-for-review", reviewFingerprint}}]}, f.api);
  assert.equal(a.guarded, false);
  const queued = Promise.withResolvers(), stop = new AbortController();
  const pending = f.acquire("C", { signal: stop.signal, onWait: queued.resolve });
  await queued.promise;
  stop.abort();
  await assert.rejects(pending, {name: "AbortError"});
  assert.ok(f.pages.has(a.id));
});
