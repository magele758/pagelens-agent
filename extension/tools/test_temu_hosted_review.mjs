import assert from "node:assert/strict";
import test from "node:test";
import { loadHostedCandidate, reviewHostedKit } from "../flows/temu/hosted/products.js";
import { reviewPod } from "../flows/temu/pod/service.js";
import { runHostedRound } from "../flows/temu/hosted/flow.js";

const photos = color => Object.fromEntries(["front", "back", "seam", "fabric"].map(key => [key, color + key]));
const reviewKit = () => ({ plan: { source: "front", baseColor: "原款" }, photos: photos("原款"),
  variants: [{ mode: "original", photos: {} }, { mode: "color_only", label: "变体", photos: photos("变体") }] });

test("an explicit trim and surface mismatch repairs only that SKC's flagged photos once", async () => {
  const kit = reviewKit();
  const checked = [], repaired = [];
  const result = await reviewHostedKit(kit, kit.photos.front, {
    signal: new AbortController().signal,
    inspect: async ([original, front, back, seam, fabric]) => {
      assert.equal(original, kit.photos.front);
      checked.push(front);
      if (front === kit.photos.front) return { result: "通过" };
      assert.equal(back, "变体back");
      if (seam === "修seam" && fabric === "修fabric") return { result: "通过" };
      return { result: "需修改", detailOnly: true, evidence: "饰条颜色、印花高度不合", repairs: {
        seam: "袋口饰条按本款正面", fabric: "保持平面印花", front: "不得生成",
      } };
    },
    repair: async (key, guide, original, reason) => {
      assert.equal(guide, "变体front"); assert.equal(original, "原款front"); assert.ok(reason);
      repaired.push(key); return "修" + key;
    },
  });
  assert.equal(result.result, "通过");
  assert.deepEqual(checked.sort(), ["原款front", "变体front", "变体front"].sort());
  assert.deepEqual(repaired, ["seam", "fabric"]);
  assert.deepEqual(kit.photos, photos("原款"));
  assert.deepEqual(kit.variants[1].photos, { ...photos("变体"), seam: "修seam", fabric: "修fabric" });
});

test("unconfirmed construction and a rejected repair remain for human review", async () => {
  const kit = reviewKit();
  const before = structuredClone(kit);
  let repaired = 0;
  const result = await reviewHostedKit(kit, kit.photos.front, {
    signal: new AbortController().signal,
    inspect: async ([, front]) => front === kit.photos.front ? { result: "待核对", evidence: "缺少实物证据" }
      : { result: "需修改", detailOnly: true, evidence: "饰条不一致", repairs: { seam: "饰条不一致" } },
    repair: async () => { repaired++; return "再次不一致"; },
  });
  assert.equal(repaired, 1); assert.deepEqual(kit, before);
  assert.equal(result.result, "待核对"); assert.match(result.evidence, /缺少实物证据/u);
  assert.match(result.evidence, /保留初次生成图/u);
});

test("detail issues combined with a different garment require manual review without editing", async () => {
  const kit = reviewKit();
  const result = await reviewHostedKit(kit, kit.photos.front, {
    signal: new AbortController().signal,
    inspect: async () => ({ result: "需修改", detailOnly: false, evidence: "主图版型不符", repairs: { fabric: "局部印花有误" } }),
    repair: async () => assert.fail("mixed issues cannot be cleared by editing a detail"),
  });
  assert.equal(result.result, "待核对");
  assert.match(result.evidence, /原款：主图版型不符/u);
});

test("kit QA accepts bounded string reasons only for generated detail views", async () => {
  const reply = await reviewPod({ multimodal: { baseUrl: "https://example.invalid", model: "vision", apiKey: "test" } },
    { photos: [], prompt: "QA", kitCheck: true }, async () => ({ content: JSON.stringify({
      result: "需修改", repairs: { front: "change", seam: ["bad"], fabric: "  印花需保持平面  " },
    }) }));
  assert.deepEqual(reply.repairs, { fabric: "印花需保持平面" });
});

test("missing or unreadable market thumbnails return their own error before generation", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(loadHostedCandidate({id:"1"}, {}, signal), /缺少.*主图/u);
  await assert.rejects(loadHostedCandidate({id:"2",image:"invalid-url"}, {}, signal));
});

test("a failed generation counts toward the requested two products without screening or backfilling", async () => {
  const state = { id: "mixed", pages: [], products: [] };
  const now = () => Date.parse("2026-11-26T01:00:00Z");
  const candidates = Array.from({length: 7}, (_, i) => ({ id: String(i), title: "test" }));
  let searches = 0;
  const generated = [];
  const result = await runHostedRound({
    config: { keywords: ["men's printed joggers"], count: 2, skcs: 2 }, memory: { screened: { 0: now() } },
    state, dailyState: { finishedAt: now() }, signal: new AbortController().signal,
    deps: {
      now, save: async () => {}, saveMemory: async () => {},
      market: async () => { searches++; return { hasMore: true, cached: true, candidates: [candidates[0], ...candidates] }; },
      review: async () => assert.fail("the hosted flow should not submit candidates for AI approval"),
      prepare: async ({candidate}) => candidate,
      generate: async (item, count) => {
        assert.equal(count, 2);
        generated.push(item.id);
        if (item.id === "0") throw new Error("图片服务 HTTP 503");
        return {};
      },
      directory: async () => ({ path: "/demo", write: async item => item.id }),
      list: async (_path, rows) => { assert.deepEqual(rows.map(row => row.id), ["1"]); },
    },
  });
  assert.equal(result, "review");
  assert.equal(searches, 1);
  assert.deepEqual(generated, ["0", "1"]);
  assert.equal(state.products[0].state, "生成失败");
  assert.equal(state.products[0].error, "图片服务 HTTP 503");
  assert.deepEqual([state.pages[0].eligible, state.pages[0].selected], [7, 2]);
});

test("the full hosted mug kit shares one recognition request and retries only its missing angle", async t => {
  const { generateHostedKit } = await import("../flows/temu/hosted/products.js");
  const bytes = Uint8Array.of(255, 216, 255, 224, 0);
  const photo = new Blob([bytes], {type: "image/jpeg"});
  const item = {name: "松枝陶瓷马克杯", photo, product: {productFamily: "mug"}};
  const settings = { multimodal: {baseUrl: "https://vision.invalid", model: "vision", apiKey: "test"} };
  const imageModel = {baseUrl:"https://ark.cn-beijing.volces.com/api/v3",model:"doubao-seedream-test",apiKey:"test"};
  const previousBitmap = globalThis.createImageBitmap;
  const previousCanvas = globalThis.OffscreenCanvas;
  t.after(() => {
    if (previousBitmap) globalThis.createImageBitmap = previousBitmap; else delete globalThis.createImageBitmap;
    if (previousCanvas) globalThis.OffscreenCanvas = previousCanvas; else delete globalThis.OffscreenCanvas;
  });
  globalThis.createImageBitmap = async () => ({width: 8, height: 8, close() {}});
  globalThis.OffscreenCanvas = class {
    getContext() { return {fillRect() {}, drawImage() {}}; }
    async convertToBlob() { return photo; }
  };
  const plan = {garment:"陶瓷杯柄", motifs:"松针", layout:"环绕", coverage:"repeating", baseColor:"米色",
    palette:"米色和深绿", evidence:"图上可见", variants:[{mode:"color_and_print",color:"墨绿",print:"无关的新花纹"}]};
  let visionCalls = 0, status;
  const requests = new Map();
  t.mock.method(globalThis, "fetch", async (url, req) => {
    if (String(url).endsWith("chat/completions")) {
      visionCalls++;
      const event = {choices:[{delta:{content: JSON.stringify(plan)},finish_reason:"stop"}]};
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n");
    }
    assert.ok(String(url).endsWith("/images/generations"));
    const {prompt} = JSON.parse(req.body);
    assert.doesNotMatch(prompt, /无关的新花纹/u);
    const ordinal = (requests.get(prompt) || 0) + 1;
    requests.set(prompt, ordinal);
    if (prompt.includes("生成同一只马克杯的背面图") && ordinal === 1) {
      return Response.json({error: {code:"ImageServiceError",message:"failure"}}, {status});
    }
    return Response.json({data: [{b64_json:Buffer.from(bytes).toString("base64")}]});
  });
  for (status of [429, 400]) {
    requests.clear();
    visionCalls = 0;
    const result = generateHostedKit(item, 2, settings, imageModel, new AbortController().signal);
    if (status === 400) {
      await assert.rejects(result, /HTTP 400/u);
      assert.ok([...requests.values()].every(n => n === 1));
    } else {
      const kit = await result;
      assert.equal(kit.variants.length, 2);
      assert.equal(kit.hostedReview.result, "已跳过");
      assert.equal(requests.size, 7);
      assert.deepEqual([...requests.values()].sort(), [1,1,1,1,1,1,2]);
    }
    assert.equal(visionCalls, 1);
  }
});

test("both hosted platforms share three workers, including a concurrent retry", async () => {
  const { runHostedPlatforms } = await import("../flows/temu/hosted/listing.js");
  const { runListingWorkers } = await import("../flows/temu/listing-workers.js");
  const jobs = ["temu", "shopee"].map(platform => ({ platform }));
  for (const retry of [false, true]) {
    let active = 0, peak = 0, done = 0;
    const batch = quota => runListingWorkers(5, quota, async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      done++;
      active--;
    });
    const outcomes = await runHostedPlatforms(jobs, async (job, quota) => {
      if (retry) {
        const [inner] = await runHostedPlatforms([job], (_, limit) => batch(limit), quota);
        assert.equal(inner.status, "fulfilled");
      } else await batch(quota);
    });
    assert.ok(outcomes.every(item => item.status === "fulfilled"));
    assert.equal(peak, 3);
    assert.equal(done, 10);
  }
});
