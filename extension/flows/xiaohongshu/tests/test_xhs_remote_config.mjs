import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { clampOutreachConfigWithRemoteCap, normalizeOutreachConfig } from "../outreach-policy.js";
import { applyXhsRemotePayload, formatXhsRemoteRuleLabel } from "../remote-config.js";
import { bindXiaohongshuLeadPanel } from "../panel.js";

const liveConfig = {
  realSendEnabled: true,
  executionMode: "live_send",
  tier: "pro",
  channel: "dm",
  maxPerRun: 4,
};

test("remote paramsCap narrows pro to a stricter tier and never upgrades", () => {
  const narrowed = clampOutreachConfigWithRemoteCap(
    { tier: "pro", channel: "dm", maxPerRun: 20, realSendEnabled: false },
    { maxTier: "conservative", allowLiveSend: true },
  );
  assert.equal(narrowed.tier, "conservative");
  assert.equal(narrowed.maxPerRun, 5);

  const byAlias = clampOutreachConfigWithRemoteCap(
    { tier: "pro", channel: "comment_reply", maxPerRun: 8 },
    { tier: "standard", allowLiveSend: true },
  );
  assert.equal(byAlias.tier, "standard");
  assert.equal(byAlias.maxPerRun, 8);

  const kept = clampOutreachConfigWithRemoteCap(
    { tier: "conservative", maxPerRun: 5 },
    { maxTier: "pro", allowLiveSend: true },
  );
  assert.equal(kept.tier, "conservative");
  assert.equal(kept.maxPerRun, 5);
});

test("remote maxPerRun can lower the local cap but cannot raise the client ceiling", () => {
  const local = { tier: "pro", channel: "comment_reply", maxPerRun: 5, realSendEnabled: false };
  assert.equal(clampOutreachConfigWithRemoteCap(local, { maxPerRun: 2, allowLiveSend: true }).maxPerRun, 2);
  assert.equal(clampOutreachConfigWithRemoteCap(local, { maxPerRun: 999, allowLiveSend: true }).maxPerRun, 5);

  const ceiling = clampOutreachConfigWithRemoteCap(
    { tier: "pro", channel: "dm", maxPerRun: 100, realSendEnabled: true, executionMode: "live_send" },
    { maxPerRun: 999, allowLiveSend: true },
  );
  assert.equal(ceiling.maxPerRun, 20);
  assert.equal(ceiling.executionMode, "live_send");

  const afterTier = clampOutreachConfigWithRemoteCap(
    { tier: "pro", channel: "dm", maxPerRun: 20 },
    { maxTier: "conservative", maxPerRun: 999, allowLiveSend: true },
  );
  assert.equal(afterTier.tier, "conservative");
  assert.equal(afterTier.maxPerRun, 5);
});

test("allowLiveSend false blocks live send and allowPrefill false blocks prefill", () => {
  const blocked = clampOutreachConfigWithRemoteCap(liveConfig, { allowLiveSend: false });
  assert.equal(blocked.realSendEnabled, false);
  assert.equal(blocked.executionMode, "dry_run");
  const stable = normalizeOutreachConfig(blocked);
  assert.equal(stable.realSendEnabled, false);
  assert.equal(stable.executionMode, "dry_run");

  const implicit = clampOutreachConfigWithRemoteCap(liveConfig, { maxTier: "pro" });
  assert.equal(implicit.realSendEnabled, false);
  assert.notEqual(implicit.executionMode, "live_send");

  const untouched = clampOutreachConfigWithRemoteCap(liveConfig, null);
  assert.equal(untouched.realSendEnabled, true);
  assert.equal(untouched.executionMode, "live_send");
  assert.equal(untouched.maxPerRun, 4);

  const prefill = { realSendEnabled: true, executionMode: "prefill_only", tier: "standard", maxPerRun: 5 };
  const deniedPrefill = clampOutreachConfigWithRemoteCap(prefill, { allowPrefill: false, allowLiveSend: true });
  assert.equal(deniedPrefill.executionMode, "dry_run");
  assert.equal(deniedPrefill.realSendEnabled, false);
  const keptPrefill = clampOutreachConfigWithRemoteCap(prefill, { allowLiveSend: false });
  assert.equal(keptPrefill.executionMode, "prefill_only");
  assert.equal(keptPrefill.realSendEnabled, true);
});

test("declarative selectors, templates, and maxNotes apply without widening local limits", () => {
  const applied = applyXhsRemotePayload(
    { tier: "pro", channel: "comment_reply", maxPerRun: 5, maxNotes: 8, realSendEnabled: true, executionMode: "live_send" },
    {
      version: "1.4.2",
      selectors: {
        searchInput: "  #search-input  ",
        noteCard: "section.note-item",
        commentInput: 12,
        unknownKey: ".nope",
        loginWall: "javascript:alert(1)",
      },
      copy: { templates: ["  你好 {nickname}，我们在小红书聊。  ", "", "   ", 3, "x".repeat(301)] },
      limits: { maxNotes: 3 },
    },
    { maxTier: "conservative", maxPerRun: 2 },
  );
  assert.equal(applied.config.tier, "conservative");
  assert.equal(applied.config.maxPerRun, 2);
  assert.equal(applied.config.maxNotes, 3);
  assert.equal(applied.config.realSendEnabled, false);
  assert.equal(applied.config.executionMode, "dry_run");
  assert.deepEqual(applied.config.templates, ["你好 {nickname}，我们在小红书聊。"]);
  assert.deepEqual(applied.selectorsOverride, {
    searchInput: "#search-input",
    noteCard: "section.note-item",
  });
  assert.equal(applied.appliedVersion, "1.4.2");
  assert.equal(formatXhsRemoteRuleLabel(applied.appliedVersion), "远程规则 v1.4.2");
  for (const code of ["tier_narrowed", "max_per_run_narrowed", "live_send_blocked", "templates_applied", "selectors_applied", "selectors_rejected", "max_notes_narrowed"]) {
    assert.equal(applied.restrictions.includes(code), true, code);
  }

  const raised = applyXhsRemotePayload(
    { tier: "conservative", maxNotes: 4, realSendEnabled: false },
    { limits: { maxNotes: 20 }, copy: { templates: [] } },
    { allowLiveSend: true },
  );
  assert.equal(raised.config.maxNotes, 4);
  assert.equal(raised.restrictions.includes("max_notes_narrowed"), false);
  assert.equal(raised.restrictions.includes("templates_rejected"), true);
  assert.deepEqual(raised.config.templates, normalizeOutreachConfig({}).templates);

  const localOnly = applyXhsRemotePayload(liveConfig, null, null);
  assert.equal(localOnly.config.executionMode, "live_send");
  assert.equal(localOnly.config.realSendEnabled, true);
  assert.equal(localOnly.selectorsOverride, null);
  assert.deepEqual(localOnly.restrictions, []);
});

const tab = { id: 9, active: true, url: "https://www.xiaohongshu.com/explore" };
const report = {
  ok: true,
  scannedNotes: 2,
  qualifiedNotes: 1,
  warnings: [],
  leads: [{
    userId: "high1234", nickname: "小乐", role: "commenter", tier: "high", intentScore: 82,
    sourceNoteUrl: "https://www.xiaohongshu.com/explore/note1234", sourceNoteTitle: "AI 工具清单",
    commentExcerpt: "请问哪里买", intentKeywords: ["请问"], matchedTopic: "AI工具",
  }],
};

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
  const byId = id => window.document.getElementById(`xhs-${id}`);
  const change = (id, value, event = "change") => {
    const field = byId(id);
    if (field.type === "checkbox") field.checked = value;
    else field.value = value;
    field.dispatchEvent(new window.Event(event, { bubbles: true }));
  };
  return { byId, change };
}

test("panel blocks collection and outreach when the remote gate denies", async t => {
  const { byId } = mount(t);
  const calls = [];
  const discoveries = [];
  const outreach = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => report,
    loadLedger: async () => ({ version: 1, entries: [], reachedUsers: {} }),
    discoverLeads: async request => { discoveries.push(request); return report; },
    runOutreach: async request => { outreach.push(request); return { ok: true, mode: "dry_run", summary: {}, results: [] }; },
    prepareRemoteFlow: async request => {
      calls.push(request);
      if (request.requireWrite) return { allowed: false, message: "未开通小红书真实触达" };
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

  await t.waitFor(() => assert.ok(byId("lead-select-0")));
  byId("lead-select-0").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.equal(calls.length, 2));
  assert.equal(outreach.length, 0);
  assert.deepEqual(calls[1], { requireWrite: false });

  byId("real-send-toggle").click();
  byId("live-confirm").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.equal(byId("status").textContent, "未开通小红书真实触达"));
  assert.equal(outreach.length, 0);
  assert.deepEqual(calls[2], { requireWrite: true });
});

test("panel applies a remote payload and shows the signed rule version", async t => {
  const { byId, change } = mount(t);
  const calls = [];
  const discoveries = [];
  const outreach = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => ({ version: 1, entries: [], reachedUsers: {} }),
    discoverLeads: async request => { discoveries.push(request); return report; },
    runOutreach: async request => {
      outreach.push(request);
      return { ok: true, mode: request.config.executionMode, summary: { dryRunReady: 1, skipped: 0 }, results: [] };
    },
    prepareRemoteFlow: async request => {
      calls.push(request);
      return {
        allowed: true,
        release: { version: "1.4.2" },
        paramsCap: { maxTier: "conservative", maxPerRun: 2, allowLiveSend: false },
        payload: {
          version: "9.9.9",
          selectors: { searchInput: "#search-input", noteCard: "section.note-item" },
          copy: { templates: ["你好 {nickname}，我们在小红书聊。"] },
          limits: { maxNotes: 3 },
        },
      };
    },
  });
  await open();
  change("policy-tier", "pro");
  byId("collect").click();
  await t.waitFor(() => assert.equal(discoveries.length, 1));
  assert.equal(discoveries[0].criteria.maxNotes, 3);
  assert.deepEqual(discoveries[0].selectors, { searchInput: "#search-input", noteCard: "section.note-item" });
  assert.equal(byId("max-notes").valueAsNumber, 3);
  assert.equal(byId("policy-tier").value, "conservative");
  await t.waitFor(() => assert.match(byId("status").textContent, /远程规则 v1\.4\.2 · 采集完成/u));
  assert.deepEqual(calls[0], { requireWrite: false });

  byId("lead-select-0").click();
  byId("real-send-toggle").click();
  change("exec-mode", "live_send");
  byId("live-confirm").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.equal(outreach.length, 1));
  assert.equal(outreach[0].config.tier, "conservative");
  assert.equal(outreach[0].config.maxPerRun, 2);
  assert.equal(outreach[0].config.realSendEnabled, false);
  assert.equal(outreach[0].config.executionMode, "dry_run");
  assert.deepEqual(outreach[0].config.templates, ["你好 {nickname}，我们在小红书聊。"]);
  assert.equal(outreach[0].confirmLiveSend, false);
  assert.deepEqual(outreach[0].selectors, { searchInput: "#search-input", noteCard: "section.note-item" });
  assert.deepEqual(calls[1], { requireWrite: true });
  await t.waitFor(() => assert.match(byId("status").textContent, /远程规则 v1\.4\.2 · 演练完成/u));
});

test("panel stops outreach when remote copy fails the local safety check", async t => {
  const { byId } = mount(t);
  const outreach = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => report,
    loadLedger: async () => ({ version: 1, entries: [], reachedUsers: {} }),
    runOutreach: async request => { outreach.push(request); return { ok: true, mode: "dry_run", summary: {}, results: [] }; },
    prepareRemoteFlow: async () => ({
      allowed: true,
      release: { version: "1.4.2" },
      paramsCap: { allowLiveSend: false },
      payload: { copy: { templates: ["可以加微信"] } },
    }),
  });
  await open();
  await t.waitFor(() => assert.ok(byId("lead-select-0")));
  byId("lead-select-0").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /远程话术未通过敏感词检查/u));
  assert.equal(outreach.length, 0);
  assert.equal(byId("safety-check").hasAttribute("data-error"), true);
});

test("panel treats a remote gate failure as a closed deny", async t => {
  const { byId } = mount(t);
  const discoveries = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => ({ version: 1, entries: [], reachedUsers: {} }),
    discoverLeads: async request => { discoveries.push(request); return report; },
    prepareRemoteFlow: async () => { throw new Error("验签失败"); },
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.equal(byId("status").textContent, "验签失败"));
  assert.equal(byId("status").hasAttribute("data-error"), true);
  assert.equal(discoveries.length, 0);
});
