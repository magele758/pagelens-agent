import assert from "node:assert/strict";
import test from "node:test";
import { kitOptions, makeKitPlan, prepareKitChart } from "../flows/temu/pod/product-kit.js";
import { resolvePodVisionModel, reviewPod } from "../flows/temu/pod/service.js";

const image = { model: "doubao-seedream-5-0-flash-260915", baseUrl: "https://ark.example/v3", apiKey: "test" };
const opaque = { ...image, model: "ep-user-selected-for-vision" };

test("using a generation model for image understanding stops before planning a chat request", async () => {
  const settings = { text: image, multimodalSameAsText: true };
  assert.equal(resolvePodVisionModel(settings), null);
  const unexpected = () => assert.fail("generation-only models must never receive image-analysis chat");
  await assert.rejects(reviewPod(settings, { photos: [], prompt: "核对" }, unexpected), /图片理解模型/);
  await assert.rejects(makeKitPlan({}, settings, {}, { invoke: unexpected }), /图片理解模型/);
  await assert.rejects(prepareKitChart({}, settings, { sizes: [] }, { invoke: unexpected }), /图片理解模型/);
});

test("an explicit vision endpoint wins over the current image generator", async () => {
  const settings = { text: image, multimodalSameAsText: false, multimodal: opaque };
  await reviewPod(settings, { prompt: "核对", photos: [] }, async (model) => {
    assert.deepEqual(model, opaque);
    return { content: '{"result":"通过"}' };
  });
  assert.equal(resolvePodVisionModel({ text: opaque }), opaque);
  assert.equal(resolvePodVisionModel({ text: opaque, multimodal: image }), opaque);
});

const proxy = { preset: "ai-agent-node", authMode: "cookie-proxy", baseUrl: "https://test.invalid/api/model-proxy/v1",
  cookieUrl: "https://test.invalid/app", model: "kimi-k3" };

test("a stale Seedream vision selection falls back to the selected vision-capable Cookie proxy", async () => {
  let calls = 0;
  const settings = { text: proxy, multimodal: image, multimodalSameAsText: false };
  const photo = new Blob([Uint8Array.of(255, 216, 255, 0, 0, 0)]);
  await reviewPod(settings, { prompt: "核对", photos: [photo] }, async (model, request) => {
    calls++;
    assert.equal(model, proxy);
    assert.match(request.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/u);
    return { content: '{"result":"通过"}' };
  });
  assert.equal(calls, 1);
});

test("text-only gateway slots stop before sending photos even when other providers have vision models", async () => {
  const text = { ...proxy, model: "deepseek-v4-flash-0731" };
  const settings = { text, multimodal: image, textProviders: [{ ...proxy, id: "unused", models: [{ id: "kimi-k3", enabled: true }] }] };
  assert.equal(resolvePodVisionModel(settings), null);
  assert.equal(resolvePodVisionModel({ text, multimodalSameAsText: true }), null);
  assert.equal(resolvePodVisionModel({ text: image, multimodal: { ...opaque, capabilities: ["text", "thinking"] } }), null);
  assert.equal(resolvePodVisionModel({ text, multimodal: opaque }), opaque);
  await assert.rejects(reviewPod(settings, { prompt: "核对", photos: [] }, () => assert.fail("unexpected request")), /图片理解模型/u);
});

test("the kit planner sends the source image for analysis before building an original SKC", async () => {
  const photo = new Blob([Uint8Array.of(255, 216, 255, 0)]);
  const settings = { text: proxy, multimodal: image, multimodalSameAsText: false };
  const plan = await makeKitPlan({ photo }, settings, kitOptions({ recolor: false, redesign: false }), {
    resize: async source => source,
    invoke: async (model, request) => {
      assert.equal(model, proxy);
      assert.match(request.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/u);
      return { content: JSON.stringify({ garment: "连帽卫衣", coverage: "localized", evidence: "袖子可见图案",
        motifs: "袖子条纹", layout: "局部", palette: "蓝灰", baseColor: "蓝色" }) };
    },
  });
  assert.equal(plan.analysis.coverage, "localized");
  assert.equal(plan.variants[0].mode, "original");
});

test("a selected vision model keeps its proxy provider and cookie source", () => {
  const provider = { id: "test2", baseUrl: "https://test.invalid/api/model-proxy/v1",
    preset: "ai-agent-node", authMode: "cookie-proxy", cookieUrl: "https://test.invalid/app",
    models: [{ id: "kimi-k3", enabled: true }] };
  const model = resolvePodVisionModel({ text: image, multimodalSameAsText: false, textProviders: [provider],
    multimodalRef: { providerId: provider.id, modelId: "kimi-k3" } });
  assert.equal(model.model, "kimi-k3");
  assert.equal(model.baseUrl, provider.baseUrl);
  assert.equal(model.authMode, "cookie-proxy");
  assert.equal(model.cookieUrl, provider.cookieUrl);
});
