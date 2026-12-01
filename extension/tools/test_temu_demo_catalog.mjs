import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { hostedSettings, runHostedRound } from "../flows/temu/hosted/flow.js";
import { createKit, kitTasks, kitComplete } from "../flows/temu/pod/product-kit.js";
import { isMug } from "../flows/temu/pod/drinkware.js";
import { dayInChina } from "../flows/daily-operations/history.js";

const catalogUrl = new URL("../flows/temu/hosted/demo/catalog.json", import.meta.url);
const entries = JSON.parse(await readFile(catalogUrl, "utf8"));

test("twenty packaged local fixtures resolve to distinct JPEGs and platform inputs", async () => {
  assert.equal(entries.length, 20);
  assert.equal(new Set(entries.map(item => item.id)).size, 20);
  assert.equal(new Set(entries.map(item => item.sourceImage)).size, 20);
  assert.equal(entries.filter(item => isMug(item.product)).length, 4);
  for (const entry of entries) {
    const photo = await readFile(new URL(entry.sourceImage, catalogUrl));
    assert.deepEqual([...photo.subarray(0, 2)], [255, 216]);
    const product = entry.product;
    assert.equal(product.testFixture.draftOnly, true);
    assert.equal(product.quantity, "0");
    assert.ok(product.temu.categoryPath.length >= 3);
    if (isMug(product)) {
      assert.equal(product.sizeChart, undefined);
      assert.equal(product.sizes, undefined);
      assert.ok(product.capacityMl > 0);
    } else {
      assert.ok(product.sizeChart.rows.length > 0);
      assert.ok(product.sizeChart.body.rows.length > 0);
    }
  }
});

test("demo batches preserve live cursors, never screen through the market API and cap concurrent products", async () => {
  const memory = { keyword: "real", consumed: {live: 1}, daily: dayInChina(Date.now()) };
  const batches = [];
  let inflight = 0, peak = 0, opens = 0;
  const config = hostedSettings({root:"/tmp/demo",shopId:"1000",dataSource:"demo",count:20});
  async function run(count, resetDemo = false) {
    const state = { id: "test", pages: [], products: [] };
    return runHostedRound({ config: {...config,count}, memory, state, resetDemo, signal: new AbortController().signal,
      deps: {
        save: async () => {}, saveMemory: async () => {}, market: async () => ({candidates: entries, hasMore: false, cached:true}),
        review: async () => assert.fail("demo must not purchase/review market candidates"),
        prepare: async ({candidate}) => candidate,
        generate: async item => { inflight++; peak = Math.max(peak, inflight); await wait(2); inflight--; return item; },
        directory: async () => { opens++; return {path:"/tmp/demo",write: async item => item.id}; },
        list: async (_path, rows) => {
          batches.push(rows.map(row => row.id));
          for (const row of rows) { row.temu={status:"ready-for-review"};row.shopee={phase:"created"}; }
        },
      }});
  }
  assert.equal(await run(2), "done");
  assert.equal(await run(18), "done");
  assert.equal(await run(1), "review");
  assert.equal(new Set(batches.flat()).size, 20);
  assert.equal(await run(1,true), "done");
  assert.equal(batches.at(-1)[0],entries[0].id);
  assert.equal(peak, 2);
  assert.equal(opens, 3);
  assert.equal(memory.keyword,"real");
  assert.deepEqual(memory.consumed,{live:1});
});

test("mug kit uses mug geometry, finish and handle close-ups and skips garment sizes", async () => {
  const item={name:"松枝马克杯",photo:new Blob(["photo"]),product:{productFamily:"mug"}};
  const plan={source:"front",family:"mug",sizes:[],analysis:{garment:"陶瓷杯",layout:"环绕",motifs:"松枝",coverage:"repeating",palette:"奶白",evidence:"杯身可见印花"},
    variants:[{mode:"original",color:"奶白",label:"奶白"},{mode:"color_only",color:"灰",label:"灰",palette:"灰和绿色"}]};
  const kit = createKit(item,plan),prompts=[];
  const tasks=kitTasks(item,kit,{}, {},{resize:async photo=>photo,edit:async (_m,photo,prompt)=>{prompts.push(prompt);return photo;},
    prepareChart:()=>assert.fail("mugs have no garment size chart")});
  assert.equal(tasks.length,7);
  await Promise.all(tasks.map(task=>task.run()));
  assert.equal(kitComplete(kit),true);
  assert.ok(prompts.every(prompt=>prompt.includes("杯") && !prompt.includes("服装")));
  assert.ok(prompts.some(prompt=>prompt.includes("杯内")));
  assert.ok(prompts.some(prompt=>prompt.includes("连接点")));
});
