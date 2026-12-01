import assert from "node:assert/strict";
import { test } from "node:test";
import { arkImageModel, editPodImage, imageChoices } from "../flows/temu/pod/image-model.js";

const ark = { baseUrl: "https://ark.cn-beijing.volces.com/api/v3/", model: arkImageModel, apiKey: "example-credential" };
const png = new Blob([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1)]);
const jpg = new Blob([Uint8Array.of(255, 216, 255, 0)]);
const jpg64 = Buffer.from(await jpg.arrayBuffer()).toString("base64");
const png64 = Buffer.from(await png.arrayBuffer()).toString("base64");

test("Seedream and explicitly selected Ark deployments send JSON to generations with correct image order and MIME", async () => {
  for (const model of [arkImageModel, "ep-20261126-demo"]) {
    for (const stylePhoto of [undefined, jpg]) {
      const output = await editPodImage({ ...ark, model }, png, "shirt", { stylePhoto, fetcher: async (url, req) => {
        assert.equal(url, "https://ark.cn-beijing.volces.com/api/v3/images/generations");
        assert.equal(req.method, "POST");
        assert.equal(req.headers["Content-Type"], "application/json");
        assert.deepEqual(JSON.parse(req.body), {
          model, prompt: "shirt", image: stylePhoto ? ["data:image/png;base64," + png64, "data:image/jpeg;base64," + jpg64] :
            "data:image/png;base64," + png64, size: "2K", response_format: "b64_json", watermark: false,
        });
        return Response.json({ data: [{ b64_json: jpg64 }] });
      } });
      assert.equal(output.type, "image/jpeg");
    }
  }
});

test("OpenAI edit providers keep multipart and receive a single slash from an origin-only base URL", async () => {
  await editPodImage({ ...ark, model: "gpt-image-1", baseUrl: "https://image.example" }, png, "shirt", {
    fetcher: async (url, req) => {
      assert.equal(url, "https://image.example/images/edits");
      assert.ok(req.body instanceof FormData);
      assert.equal(req.body.get("image").type, "image/png");
      return Response.json({ data: [{ b64_json: png64 }] });
    },
  });
});

test("an identified Ark chat model is rejected locally and scanned/disabled models stay out of image choices", async () => {
  await assert.rejects(editPodImage({ ...ark, model: "doubao-seed-1-8" }, jpg, "shirt", {
    fetcher: () => assert.fail("should not make any API request"),
  }), /Seedream/u);
  for (const models of [[{ id: arkImageModel, enabled: false }], [{ id: "ep-123" }], []]) {
    assert.deepEqual(imageChoices({ textProviders: [{ ...ark, models, scannedAt: "2026-11-26" }] }), []);
  }
});

test("Ark rejection and per-image errors retain the actual status, code and sanitized service message", async () => {
  const error = { code: "ModelAccountRpmRateLimitExceeded", message: "Too many requests for example-credential" };
  for (const [status, payload] of [[429, { error }], [200, { data: [{ error }] }]]) {
    await assert.rejects(editPodImage(ark, jpg, "shirt", {
      fetcher: async () => Response.json(payload, { status }),
    }), err => {
      assert.match(err.message, new RegExp("HTTP " + status));
      assert.match(err.message, /ModelAccountRpmRateLimitExceeded.*Too many requests/u);
      assert.doesNotMatch(err.message, /example-credential/u);
      return true;
    });
  }
});
