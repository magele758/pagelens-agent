import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bindTemuHosted } from "../flows/temu/hosted/panel.js";

test("temu hosted panel restores unsaved form draft across close/reopen, toggles seller-terms only, and locks duplicate submits", async t => {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "https://pagelens.test/sidepanel/",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  const oldDoc = globalThis.document;
  const oldChrome = globalThis.chrome;
  const oldFormData = globalThis.FormData;
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal() { this.open = true; },
    close() {
      this.open = false;
      this.dispatchEvent(new window.Event("close"));
    },
  });

  const store = {
    "pagelens.temuHosted.config": {
      dataSource: "geekbi",
      keywords: ["initial-keyword"],
      count: 2,
      skcs: 2,
      minutes: 20,
      marginPct: 20,
      root: "/tmp/initial",
      approved: false,
      sellerDefaults: { price: "50" },
    },
    "pagelens.temuHosted.state": {
      id: "run-1",
      status: "review",
      output: "/tmp/out",
      products: [{
        title: "Test Hoodie",
        folder: "hoodie-1",
        state: "已保存",
        temu: { status: "needs-review" },
        shopee: { phase: "needs-review" },
      }],
    },
  };
  const listeners = new Set();
  const sentMessages = [];
  let pendingRun = null;
  let pendingRetry = null;

  globalThis.document = document;
  globalThis.FormData = window.FormData;
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = keys == null ? Object.keys(store) : [].concat(keys);
          return Object.fromEntries(list.filter(k => k in store).map(k => [k, structuredClone(store[k])]));
        },
        async set(values) {
          const changes = {};
          for (const [k, v] of Object.entries(values)) {
            changes[k] = { oldValue: store[k], newValue: v };
            store[k] = structuredClone(v);
          }
          for (const fn of listeners) fn(changes, "local");
        },
        async remove(keys) {
          for (const k of [].concat(keys)) delete store[k];
        },
      },
      onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) },
    },
    permissions: { contains: async () => true, request: async () => true },
    runtime: {
      sendMessage: async payload => {
        sentMessages.push(payload);
        if (payload.type === "pl.hosted.shop") return { ok: true, value: { name: "Mock Shopee" } };
        if (payload.type === "pl.hosted.replayHistory") return { ok: true, value: [] };
        if (payload.type === "pl.hosted.run") {
          pendingRun = Promise.withResolvers();
          await pendingRun.promise;
          store["pagelens.temuHosted.config"] = payload.config;
          return { ok: true, value: { ok: true } };
        }
        if (payload.type === "pl.hosted.retry") {
          pendingRetry = Promise.withResolvers();
          await pendingRetry.promise;
          return { ok: true, value: { ok: true } };
        }
        return { ok: true, value: {} };
      },
    },
  };

  t.after(() => {
    document.getElementById("temu-hosted-dialog")?.close();
    globalThis.document = oldDoc;
    globalThis.chrome = oldChrome;
    globalThis.FormData = oldFormData;
    window.close();
  });

  const open = bindTemuHosted({ getTargetTab: async () => ({ id: 1, windowId: 1 }), onBack() {} });
  await open();

  const dialog = document.getElementById("temu-hosted-dialog");
  assert.ok(dialog, "hosted dialog should expose stable id #temu-hosted-dialog");
  const form = dialog.querySelector("form");
  const field = name => form.elements.namedItem(name);

  // Demo mode should hide seller-terms without hiding pricing panel.
  field("dataSource").value = "demo";
  field("dataSource").dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.equal(dialog.querySelector('[data-ui="pricing"]').hidden, false);
  assert.equal(dialog.querySelector('[data-ui="seller-terms"]').hidden, true);
  field("dataSource").value = "geekbi";
  field("dataSource").dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.equal(dialog.querySelector('[data-ui="seller-terms"]').hidden, false);

  // Edit form fields, close, and reopen -> unsaved draft must be restored.
  field("keywords").value = "insulated bottle\nsilicone mat";
  field("keywords").dispatchEvent(new window.Event("input", { bubbles: true }));
  field("root").value = "/tmp/edited-hosted";
  field("root").dispatchEvent(new window.Event("input", { bubbles: true }));
  field("marginPct").value = "35";
  field("marginPct").dispatchEvent(new window.Event("input", { bubbles: true }));
  field("term-price").value = "99.5";
  field("term-price").dispatchEvent(new window.Event("input", { bubbles: true }));
  field("approved").checked = true;
  field("approved").dispatchEvent(new window.Event("change", { bubbles: true }));

  dialog.querySelector('[data-action="close"]').click();
  assert.equal(dialog.open, false);
  await open();
  assert.equal(field("keywords").value, "insulated bottle\nsilicone mat");
  assert.equal(field("root").value, "/tmp/edited-hosted");
  assert.equal(field("marginPct").value, "35");
  assert.equal(field("term-price").value, "99.5");
  assert.equal(field("approved").checked, true);

  // Rapid duplicate submits on run must execute pl.hosted.run strictly once.
  const runBtn = dialog.querySelector('button[type="submit"][value="run"]');
  const submitEvt = () => {
    const evt = new window.Event("submit", { cancelable: true });
    Object.defineProperty(evt, "submitter", { value: runBtn });
    form.dispatchEvent(evt);
  };
  submitEvt();
  submitEvt();
  submitEvt();
  assert.equal(runBtn.disabled, true);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sentMessages.filter(m => m.type === "pl.hosted.run").length, 1);
  pendingRun.resolve();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal("pagelens.temuHosted.draft.v1" in store, false, "draft cleared after submit");

  // Rapid duplicate clicks on retry button must execute pl.hosted.retry strictly once.
  const retryTemu = dialog.querySelector('[data-action="temu"]');
  assert.equal(retryTemu.hidden, false);
  retryTemu.onclick();
  retryTemu.onclick();
  retryTemu.onclick();
  assert.equal(retryTemu.disabled, true);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sentMessages.filter(m => m.type === "pl.hosted.retry").length, 1);
  pendingRetry.resolve();
  await new Promise(resolve => setTimeout(resolve, 10));
});
