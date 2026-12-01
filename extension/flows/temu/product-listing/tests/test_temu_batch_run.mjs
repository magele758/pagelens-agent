import assert from "node:assert/strict";
import test from "node:test";
import { readTemuResumeCandidate } from "../tool-adapter.js";
import { runTemuBatchPrefill, TEMU_BATCH_LIMIT } from "../batch-run.js";

const sourceTab = { id: 2, windowId: 7, url: "https://agentseller.temu.com/goods/list" };
const categoryUrl = "https://agentseller.temu.com/goods/create/category";
const products = Array.from({ length: 5 }, (_, index) => ({ title: `Product ${index + 1}` }));

function browserTabs() {
  const open = new Map([[sourceTab.id, { ...sourceTab, active: true, status: "complete" }]]);
  const calls = [];
  let id = 20;
  const events = () => {
    const handlers = new Set();
    return { addListener: f => handlers.add(f), removeListener: f => handlers.delete(f),
      emit: (...args) => [...handlers].forEach(f => f(...args)) };
  };
  const onRemoved = events(), onChanged = events();
  let stored = {};
  let pending = Promise.resolve();
  const locks = { request(_key, run) { const next = pending.then(run); pending = next.catch(() => {}); return next; } };
  const tabs = { onRemoved,
    async create(options) {
      calls.push(["create", options]);
      const tab = { ...options, id: ++id, status: "complete" };
      open.set(tab.id, tab);
      return { ...tab };
    },
    async get(id) {
      calls.push(["get", id]);
      return open.has(id) ? { ...open.get(id) } : undefined;
    },
    async update(id, options) {
      calls.push(["update", id, options]);
      for (const tab of open.values()) tab.active = tab.id === id;
    },
    async remove(id) {
      calls.push(["remove", id]);
      open.delete(id);
      onRemoved.emit(id);
    },
  };
  const api = { tabs, locks, storage: { onChanged, local: {
    get: async () => structuredClone(stored),
    set: async patch => { stored = { ...stored, ...structuredClone(patch) };
      onChanged.emit(Object.fromEntries(Object.keys(patch).map(key => [key, {}])), "local"); },
  } } };
  const reviewDone = (tabId) => { if (open.delete(tabId)) { calls.push(["operatorClose",tabId]); onRemoved.emit(tabId); } };
  return { open, calls, tabs, api, reviewDone };
}

test("keeps filled forms until the operator closes a review tab and runs at most two at once", async () => {
  const { tabs, calls, open, api, reviewDone } = browserTabs();
  const states = [];
  const completed = [];
  const controller = new AbortController();
  const result = await runTemuBatchPrefill({
    products, sourceTab, tabs, api, signal: controller.signal,
    onJob: (index, job) => {
      states.push({ index, ...job });
      if (index < 3 && job.url && job.tabId) setImmediate(() => reviewDone(job.tabId));
    },
    async runProduct(product, { tab, index, signal, onStep }) {
      assert.ok(open.size <= 3);
      assert.notEqual(tab.active, true);
      assert.equal(tab.url, categoryUrl);
      assert.equal(tab.windowId, sourceTab.windowId);
      assert.equal(product, products[index]);
      assert.equal(signal, controller.signal);
      await new Promise(r => setImmediate(r));
      onStep({ label: "核对规格表" });
      // Transition into the job's own browser draft, independent of other products.
      open.get(tab.id).url = `https://agentseller.temu.com/goods/edit?productDraftId=${tab.id}`;
      completed.push(index);
      if (index === 1) return { status: "needs-review", issues: [{ label: "尺码表" }] };
      if (index === 2) throw new Error("读取图片失败");
      return { status: "ready-for-review", draftUrl: open.get(tab.id).url };
    },
  });
  assert.deepEqual(result.map(job => job.status),
    ["completed", "needs-review", "needs-review", "completed", "completed"]);
  assert.equal(new Set(result.map(job => job.tabId)).size, 5);
  assert.ok(result.every(job => job.url?.includes("productDraftId=")));
  assert.equal(result[1].receipt.issues[0].label, "尺码表");
  assert.equal(result[2].message, "读取图片失败");
  assert.equal(open.size, 3);
  assert.equal(states.filter(({ message }) => message === "核对规格表").length, 5);
  assert.equal(calls.filter(([action]) => action === "remove").length, 0);
  assert.deepEqual(calls.filter(([action]) => action === "create").map(([, options]) => options),
    products.map(() => ({ url: categoryUrl, windowId: sourceTab.windowId, active: false })));
  assert.deepEqual(calls.filter(([action]) => action === "update").map(([, id, options]) => [id, options]),
    []);
});

test("stops new work and closes unfilled owned tabs on cancellation", async () => {
  const { tabs, calls, open, api, reviewDone } = browserTabs();
  const controller = new AbortController();
  const result = await runTemuBatchPrefill({
    products, sourceTab, tabs, api, signal: controller.signal,
    async runProduct(_product, { index, signal }) {
      assert.equal(index, 0);
      controller.abort();
      signal.throwIfAborted();
    },
  });
  assert.deepEqual(result.map(({ status }) => status), products.map(() => "cancelled"));
  assert.deepEqual(result.map(({ tabId }) => tabId), products.map(() => null));
  assert.equal(open.size, 1);
  assert.ok(calls.filter(([action]) => action === "create").length <= 3);
  assert.equal(calls.filter(([action]) => action === "update").length, 0);
});

test("preserves a job whose assigned tab changed without overwriting its new page", async () => {
  const { tabs, calls, open, api, reviewDone } = browserTabs();
  const replayed = [];
  const result = await runTemuBatchPrefill({
    products, sourceTab, tabs, api, concurrency: 1,
    onJob(index, job) { if ([0,2,3].includes(index) && job.url && job.tabId) setImmediate(() => reviewDone(job.tabId)); },
    async runProduct(_product, { index, tab }) {
      replayed.push(index);
      const url = `https://agentseller.temu.com/goods/edit?productDraftId=${tab.id}`;
      open.get(tab.id).url = index === 1 ? "https://example.com/elsewhere" : url;
      return { status: "ready-for-review", draftUrl: url };
    },
  });
  assert.equal(replayed.length, 5);
  assert.equal(result[1].tabId, 22);
  assert.equal(open.get(22).url, "https://example.com/elsewhere");
  assert.equal(calls.some(([action, id]) => action === "update" && id === 22), false);
  assert.ok(open.size <= 4);
});

test("rejects a batch above the limit before opening any tabs", async () => {
  const { tabs, calls, api } = browserTabs();
  await assert.rejects(runTemuBatchPrefill({
    products: Array.from({length:TEMU_BATCH_LIMIT + 1}, () => products[0]), sourceTab, tabs, runProduct: async () => {},
  }), /1–20/);
  assert.deepEqual(calls, []);
});

test("continues retained product tabs without opening or replacing any drafts", async () => {
  const { tabs, calls, open, api, reviewDone } = browserTabs();
  const resumes = products.map((_, index) => {
    const tabId = index + 30;
    const href = `https://agentseller.temu.com/goods/edit?productDraftId=${tabId}`;
    open.set(tabId, { id: tabId, windowId: sourceTab.windowId, url: href, status: "complete" });
    return { tabId, href, documentId: `doc-${tabId}` };
  });
  const result = await runTemuBatchPrefill({
    products, sourceTab, tabs, api, resumeTabs: resumes,
    async runProduct(_product, { tab, index, resume }) {
      assert.equal(tab.id, resumes[index].tabId);
      assert.equal(tab.url, resumes[index].href);
      assert.equal(resume, resumes[index]);
      assert.notEqual(tab.active, true);
      return { status: "ready-for-review", draftUrl: resume.href };
    },
  });
  assert.deepEqual(result.map(({ receipt }) => receipt.draftUrl), resumes.map(({ href }) => href));
  assert.equal(calls.some(([method]) => method === "create" || method === "remove"), false);
});

test("twenty products can be reviewed serially with two live forms and no discarded edits", async () => {
  const { tabs, open, api, reviewDone } = browserTabs();
  let active = 0;
  let peak = 0;
  const receipts = await runTemuBatchPrefill({
    products: Array.from({length:20}, (_, i) => ({title: String(i)})), tabs, api, sourceTab,
    onJob(index, job) { if (index < 18 && job.url && job.tabId) setImmediate(() => reviewDone(job.tabId)); },
    async runProduct(_product, { tab }) {
      assert.equal(tab.active, false);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      assert.ok(open.size <= 3);
      const draftUrl = `https://agentseller.temu.com/goods/edit?productDraftId=${tab.id}`;
      open.get(tab.id).url = draftUrl;
      return {status:"ready-for-review", draftUrl};
    },
  });
  assert.equal(peak, 2);
  assert.equal(open.size, 3);
  assert.equal(new Set(receipts.map(r => r.url)).size, 20);
  assert.ok(receipts.every(r => r.status === 'completed'));
});

test("only resumes populated drafts with the exact product and complete SKU set or matching retained sizes", async () => {
  const tabId = 15;
  const href = "https://agentseller.temu.com/goods/edit?productDraftId=1001";
  const expectedProducts = [{title:"Test hoodie", skuCodes:["sku-s","sku-m"], sizes:["S","M"]}];
  let codes = ["sku-m", "sku-s"];
  let sizes = [];
  const api = { tabs: {get: async () => ({id:tabId,url:href})}, scripting: {
    executeScript: async ({func,args:[request]}) => {
      const result = func.name === "temuEditorPage" ? {
        ok:true, fields:[{key:"productName",value:"Test hoodie"},...codes.map(value=>({skuMember:"skuCode",value}))], uploads:[],
      } : request.kind === "inspect-sizes" ? {ok:true,selectedSizes:sizes} : {ok:true,rows:[{value:""}]};
      return [{frameId:0,documentId:"draft-document",result}];
    },
  }};
  const inspect = () => readTemuResumeCandidate({tabId,href,expectedProducts,api});
  assert.equal((await inspect()).ok, true);
  codes = ["sku-s", "sku-other"];
  assert.equal((await inspect()).code, "RESUME_OCCUPIED");
  codes = [];
  sizes = ["S", "M"];
  assert.deepEqual((await inspect()).sizes, sizes);
  sizes = ["S", "L"];
  assert.equal((await inspect()).code, "RESUME_OCCUPIED");
});
