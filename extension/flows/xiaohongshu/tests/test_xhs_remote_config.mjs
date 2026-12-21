import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { applyXhsRemotePayload, formatXhsRemoteRuleLabel } from "../remote-config.js";
import { bindXiaohongshuLeadPanel } from "../panel.js";

test("remote payload and paramsCap can each lower the local collection limit", () => {
  const local = { criteria: { maxNotes: 8 } };
  const byPayload = applyXhsRemotePayload(local, { limits: { maxNotes: 3 } }, { maxNotes: 5 });
  assert.deepEqual(byPayload.config, { maxNotes: 3 });
  assert.deepEqual(byPayload.restrictions, ["max_notes_narrowed"]);

  const byParamsCap = applyXhsRemotePayload(local, { limits: { maxNotes: 5 } }, { max_notes: "2" });
  assert.deepEqual(byParamsCap.config, { maxNotes: 2 });
  assert.deepEqual(byParamsCap.restrictions, ["max_notes_narrowed"]);
});

test("higher or invalid remote limits leave the local collection limit in place", () => {
  const local = { maxNotes: 4 };
  const higher = applyXhsRemotePayload(local, { limits: { maxNotes: 20 } }, { maxNotes: 99 });
  assert.deepEqual(higher.config, { maxNotes: 4 });
  assert.deepEqual(higher.restrictions, []);

  const invalid = applyXhsRemotePayload(local, { limits: { maxNotes: 0 } }, { maxNotes: "invalid" });
  assert.deepEqual(invalid.config, { maxNotes: 4 });
  assert.deepEqual(invalid.restrictions, []);

  assert.deepEqual(applyXhsRemotePayload(), {
    config: { maxNotes: 8 },
    selectorsOverride: null,
    appliedVersion: "",
    restrictions: [],
  });
});

test("remote selectors accept declared read controls and reject unsafe or invalid overrides", () => {
  const applied = applyXhsRemotePayload({}, {
    version: "1.4.2",
    selectors: {
      searchInput: "  #search-input  ",
      noteCard: "section.note-item",
      commentItem: 12,
      commentInput: "textarea",
      unknownKey: ".nope",
      loginWall: "javascript:alert(1)",
    },
  });
  assert.deepEqual(applied.selectorsOverride, {
    searchInput: "#search-input",
    noteCard: "section.note-item",
  });
  assert.equal(applied.appliedVersion, "1.4.2");
  assert.deepEqual(applied.restrictions, ["selectors_applied", "selectors_rejected"]);
  assert.equal(formatXhsRemoteRuleLabel(applied.appliedVersion), "远程规则 v1.4.2");
});

test("legacy outreach settings are ignored in local configuration and remote rules", () => {
  const applied = applyXhsRemotePayload(
    { maxNotes: 6, tier: "pro", realSendEnabled: true, executionMode: "live_send" },
    {
      copy: { templates: ["你好 {nickname}"] },
      selectors: { commentInput: "textarea" },
    },
    { maxTier: "pro", maxPerRun: 2, allowLiveSend: true, allowPrefill: true },
  );
  assert.deepEqual(applied, {
    config: { maxNotes: 6 },
    selectorsOverride: null,
    appliedVersion: "",
    restrictions: ["selectors_rejected"],
  });
});

const tab = { id: 9, active: true, url: "https://www.xiaohongshu.com/explore" };
const report = { ok: true, scannedNotes: 2, qualifiedNotes: 1, warnings: [], leads: [] };

function mount(t) {
  const { window } = new JSDOM("<!doctype html><main></main>", { url: "https://fixture.invalid/" });
  const previous = globalThis.document;
  globalThis.document = window.document;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function close() { this.open = false; };
  t.after(() => {
    globalThis.document = previous;
    window.close();
  });
  return id => window.document.getElementById(`xhs-${id}`);
}

test("panel blocks collection when the read-only remote gate denies", async t => {
  const byId = mount(t);
  const calls = [];
  const discoveries = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    discoverLeads: async request => { discoveries.push(request); return report; },
    prepareRemoteFlow: async request => {
      calls.push(request);
      return { allowed: false, message: "未开通小红书采集" };
    },
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.equal(byId("status").textContent, "未开通小红书采集"));
  assert.equal(byId("status").hasAttribute("data-error"), true);
  assert.equal(discoveries.length, 0);
  assert.deepEqual(calls, [{ requireWrite: false }]);
  assert.equal(byId("collect").disabled, false);
});

test("panel applies the collection limit and selectors and shows the signed rule version", async t => {
  const byId = mount(t);
  const calls = [];
  const discoveries = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    discoverLeads: async request => { discoveries.push(request); return report; },
    prepareRemoteFlow: async request => {
      calls.push(request);
      return {
        allowed: true,
        release: { version: "1.4.2" },
        paramsCap: { maxNotes: 3 },
        payload: {
          version: "9.9.9",
          selectors: { searchInput: "#search-input", noteCard: "section.note-item", commentSubmit: ".send-comment" },
          limits: { maxNotes: 4 },
        },
      };
    },
  });
  await open();
  byId("max-notes").value = "8";
  byId("min-likes").value = "60";
  byId("min-comments").value = "4";
  byId("intent-keywords").value = "想了解";
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /远程规则 v1\.4\.2 · 采集完成/u));
  assert.equal(discoveries.length, 1);
  assert.deepEqual(discoveries[0].criteria, {
    minLikes: 60,
    minComments: 4,
    maxNotes: 3,
    maxScrollRounds: 3,
    maxComments: 40,
    includeAuthors: true,
    intentKeywords: ["想了解"],
    excludeKeywords: [],
    maxLeadAgeDays: 0,
  });
  assert.deepEqual(discoveries[0].selectors, { searchInput: "#search-input", noteCard: "section.note-item" });
  assert.equal(byId("max-notes").valueAsNumber, 3);
  assert.deepEqual(calls, [{ requireWrite: false }]);
});

test("panel blocks collection when the remote gate throws", async t => {
  const byId = mount(t);
  const discoveries = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    discoverLeads: async request => { discoveries.push(request); return report; },
    prepareRemoteFlow: async () => { throw new Error("验签失败"); },
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.equal(byId("status").textContent, "验签失败"));
  assert.equal(byId("status").hasAttribute("data-error"), true);
  assert.equal(discoveries.length, 0);
});
