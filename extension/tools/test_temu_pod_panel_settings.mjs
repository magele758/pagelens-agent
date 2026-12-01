import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { bindTemuPod } from "../flows/temu/pod/panel.js";

const dom = new JSDOM("<!doctype html><body></body>", { url: "https://panel.test/" });
const { window } = dom;
Object.assign(globalThis, { window, document: window.document, Option: window.Option });
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
const photo = new File([Uint8Array.of(255, 216, 255, 217)], "hoodie.jpg", { type: "image/jpeg" });
const handle = { kind: "file", getFile: async () => photo };
window.showDirectoryPicker = async () => ({
  name: "男装", entries: () => [[photo.name, handle]], getFileHandle: async () => handle,
});
globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
globalThis.OffscreenCanvas = class {
  getContext() { return { fillRect() {}, drawImage() {} }; }
  async convertToBlob() { return photo; }
};
globalThis.chrome = {
  storage: { local: { get: async () => ({}) } },
  permissions: { contains: async () => true, request: async () => true },
};
const requests = [];
const pendingRetry = Promise.withResolvers();
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), body: JSON.parse(init.body) });
  if (new URL(url).hostname === "updated.test") await pendingRetry.promise;
  return Response.json({ error: { message: "test: model temporarily unavailable" } }, { status: 503 });
};
const imageModelId = "doubao-seedream-5-0-flash-260915";
const provider = { id: "images", name: "Ark", baseUrl: "https://ark.example/v3", apiKey: "test",
  models: [{ id: imageModelId, enabled: true }] };
const settingsFor = (name, model = "gpt-4o") => ({
  text: { model, apiKey: "test", baseUrl: `https://${name}.test/v1` },
  multimodalSameAsText: true, textProviders: [provider],
});
let persisted = settingsFor("old", imageModelId);
const open = bindTemuPod({ getSettings: async () => persisted });
const part = name => document.querySelector(`[data-part="${name}"]`);
async function waitUntil(condition) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(`面板未到达目标状态 · ${part("status").textContent}`);
}
await open();
part("local").click();
part("choose").click();
await waitUntil(() => !part("choose").disabled && part("directoryName").textContent.includes("1 件"));
part("mode").value = "kit";
part("mode").dispatchEvent(new window.Event("change"));
assert.equal(part("visionModel").hidden, false);
assert.match(part("visionModel").textContent, /未配置.*设置/u);
part("skcCount").value = "2";
part("models").value = JSON.stringify({ providerId: provider.id, modelId: imageModelId });
const chosenImageModel = part("models").value;
assert.equal(JSON.parse(chosenImageModel).modelId, imageModelId);

persisted = settingsFor("first");
part("generate").click();
const retry = () => [...document.querySelectorAll("button")].find(button =>
  ["重试图案分析", "重试缺项"].includes(button.textContent.trim()));
await waitUntil(() => retry() && !retry().disabled);
const usedVision = (host, model = "gpt-4o") => requests.some(({ url, body }) =>
  url === `https://${host}.test/v1/chat/completions` && body.model === model
  && body.messages.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type === "image_url")));
assert.ok(usedVision("first"), "first generation uses settings saved after the dialog opened");
assert.ok(!usedVision("old"));
assert.match(part("visionModel").textContent, /gpt-4o/u);
assert.match(document.body.textContent, /test: model temporarily unavailable/u);
persisted = settingsFor("updated", "gpt-4.1");
retry().click();
try {
  await waitUntil(() => usedVision("updated", "gpt-4.1"));
  assert.match(part("visionModel").textContent, /gpt-4\.1/u);
  assert.doesNotMatch(document.body.textContent, /test: model temporarily unavailable/u);
  assert.equal(retry(), undefined);
} finally { pendingRetry.resolve(); }
await waitUntil(() => retry() && !retry().disabled);
assert.ok(usedVision("updated", "gpt-4.1"), "retry picks up the new vision route without reopening the dialog");
assert.equal(part("models").value, chosenImageModel);
assert.equal(part("skcCount").value, "2");
assert.match(part("directoryName").textContent, /男装 · 1 件/u);
console.log("Temu POD directory generation and retry use freshly saved settings");
