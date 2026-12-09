import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleRichImageCatalog } from "./rich-image-catalog.mjs";

const fingerprint = "a".repeat(64);
const transfer = "e".repeat(32);
const photo = Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(37, 4)]);
const digest = createHash("sha256").update(photo).digest("hex");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pl-catalog-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "PageLens", "跨境商品");
  const file = (name, bytes) => {
    const filename = path.join(root, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, bytes);
  };
  const catalog = (folder, capturedAt, ids) => file(folder + "/catalog.json", JSON.stringify({
    schemaVersion: 1, source: "temu-storefront", sort: "top-sales", capturedAt,
    products: ids.map(id => ({ id, title: "Ceramic mug", images: [{ path: `images/${id}/1.jpg` }] })),
  }));
  const call = payload => handleRichImageCatalog(payload, home);
  return { root, file, catalog, call };
}

test("reads latest manifests in capture order, skipping old valid images but keeping partial and corrupted entries", t => {
  const { file, catalog, call } = fixture(t);
  catalog("old", "2026-12-07T00:02:00.000Z", ["ready", "partial"]);
  catalog("new", "2026-12-08T00:00:00.000Z", ["ready", "partial", "fresh"]);
  const run = `old/rich-image-batches/${fingerprint}`;
  const receipt = id => JSON.stringify({
    version: 1, fingerprint, jobId: id + "/skc-1", type: "image/jpeg", size: photo.length, digest,
  });
  file(run + "/ready/skc-1/main.jpg", photo);
  file(run + "/ready/skc-1/main.json", receipt("ready"));
  file(run + "/partial/skc-1/main.jpg", photo.subarray(0, -1));
  file(run + "/partial/skc-1/main.json", receipt("partial"));
  const actual = call({ action: "recent" });
  assert.deepEqual(actual, { ok: true, folders: ["new", "old"], completedIds: ["ready"] });
});

test("allows only named captured photos and blocks traversal and symbolic links", t => {
  const { root, file, catalog, call } = fixture(t);
  catalog("new", "2026-12-08T00:00:00.000Z", ["item", "blocked"]);
  file("new/images/item/1.jpg", photo);
  file("new/images/item/2.jpg", photo);
  fs.mkdirSync(path.join(root, "new/images/blocked"), { recursive: true });
  fs.symlinkSync(path.join(root, "new/images/item/1.jpg"), path.join(root, "new/images/blocked/1.jpg"));
  const read = parts => call({ action: "read", folder: "new", parts, offset: 0 });
  assert.equal(read(["images", "item", "1.jpg"]).data, photo.toString("base64"));
  assert.equal(read(["images", "item", "2.jpg"]).ok, false);
  assert.equal(read(["images", "blocked", "1.jpg"]).code, "not-found");
  assert.equal(read(["..", "outside"]).ok, false);
  assert.equal(call({ action: "recent", scope: "agent" }).ok, false);
});

test("rich-image writes commit only the final fragment and remove only task receipts", t => {
  const { file, root, catalog, call } = fixture(t);
  catalog("new", "2026-12-08T00:00:00.000Z", ["item"]);
  const folder = "new";
  const parts = ["rich-image-batches", fingerprint, "item", "skc-1"];
  assert.equal(call({ action: "mkdir", folder, parts }).ok, true);
  const name = [...parts, "main.jpg"];
  file("new/images/item/1.jpg", photo);
  const firstHalf = photo.subarray(0, 13);
  const write = (pathParts, offset, data, final) => call({
    action: "write", folder, parts: pathParts, offset, data: data.toString("base64"), transfer, final,
  });
  assert.equal(write(name, 0, firstHalf, false).offset, 13);
  assert.equal(call({ action: "read", folder, parts: name, offset: 0 }).code, "not-found");
  assert.equal(write(name, 13, photo.subarray(13), true).offset, photo.length);
  assert.deepEqual(fs.readFileSync(path.join(root, folder, ...name)), photo);
  assert.equal(write(["images", "item", "1.jpg"], 0, firstHalf, true).ok, false);
  assert.equal(call({ action: "remove-task", folder, parts: name }).ok, false);
});
