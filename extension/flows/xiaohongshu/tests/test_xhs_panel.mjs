import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { bindXiaohongshuLeadPanel } from "../panel.js";
import { DEFAULT_MESSAGE_TEMPLATES, recordOutreachAttempt, createEmptyLedger, XHS_OUTREACH_LEDGER_KEY } from "../outreach-policy.js";
import { XHS_LAST_REPORT_KEY, XHS_MARKETING_GOAL_KEY } from "../runtime.js";

const tab = { id: 9, active: true, url: "https://www.xiaohongshu.com/explore" };
const aiNote = "https://www.xiaohongshu.com/explore/note1234?xsec_token=fixture";
const leads = [
  {
    userId: "high1234", nickname: "小乐", role: "commenter", tier: "high", intentScore: 82,
    sourceNoteUrl: aiNote, sourceNoteTitle: "AI 工具清单", sourceNoteId: "note1234",
    commentExcerpt: "请问哪里买？想了解价格", intentKeywords: ["请问", "想了解", "价格"], matchedTopic: "AI工具",
  },
  {
    userId: "author12", nickname: "阿晨", role: "author", tier: "medium", intentScore: 48,
    sourceNoteTitle: "笔记作者内容", sourceNoteUrl: "javascript:alert(1)", commentExcerpt: "分享独立开发经历",
    intentKeywords: [],
  },
  {
    userId: "watch123", nickname: "读者三", role: "commenter", tier: "watch", intentScore: 12, intentKeywords: [],
  },
];
const report = { ok: true, scannedNotes: 11, qualifiedNotes: 2, leads, hotTopics: [{ topic: "AI工具", count: 2 }], warnings: [] };

function mount(t) {
  const { window } = new JSDOM("<!doctype html><main></main>", { url: "https://fixture.invalid/" });
  const { document } = window;
  const oldDocument = globalThis.document;
  const oldChrome = globalThis.chrome;
  globalThis.document = document;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  t.after(() => {
    globalThis.document = oldDocument;
    globalThis.chrome = oldChrome;
    window.close();
  });
  const byId = id => document.getElementById(`xhs-${id}`);
  const change = (id, value, event = "change") => {
    const field = byId(id);
    if (field.type === "checkbox") field.checked = value;
    else field.value = value;
    field.dispatchEvent(new window.Event(event, { bubbles: true }));
  };
  return { document, byId, change };
}

test("loads the panel lazily, collects with the chosen criteria, filters, and exports all leads", async t => {
  const { document, byId, change } = mount(t);
  const downloads = [];
  const discovery = [];
  let back = 0;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    downloadText: (...args) => downloads.push(args),
    onBack: () => { back += 1; },
    loadReport: async () => null,
    loadLedger: async () => recordOutreachAttempt(createEmptyLedger(), {
      userId: "author12", channel: "comment_reply", mode: "live_send", status: "sent",
    }),
    collectTopics: async request => {
      assert.deepEqual(request.tab, tab);
      return { ok: true, hotTopics: [{ topic: "独立开发", count: 5 }] };
    },
    discoverLeads: async request => {
      discovery.push(request);
      request.onProgress({ message: "正在读取来源笔记" });
      return report;
    },
  });
  assert.equal(byId("lead-dialog"), null);
  assert.equal(document.querySelector('link[href$="/xiaohongshu/panel.css"]'), null);
  assert.equal(await open(), true);
  assert.equal(byId("title").textContent, "小红书热点话题获客");
  assert.equal(byId("lead-dialog").open, true);
  assert.equal(document.querySelectorAll('link[href$="/xiaohongshu/panel.css"]').length, 1);
  assert.equal(byId("min-likes").valueAsNumber, 50);
  assert.equal(byId("min-comments").valueAsNumber, 3);
  assert.equal(byId("max-notes").valueAsNumber, 8);
  assert.equal(byId("include-authors").checked, true);
  assert.match(byId("quota-status").textContent, /小时 4\/5 · 今日 14\/15/u);

  change("keywords", "AI工具，效率神器", "input");
  byId("fetch-topics").click();
  await t.waitFor(() => assert.equal(byId("topic-0")?.textContent, "独立开发"));
  byId("topic-0").click();
  byId("topic-0").click();
  assert.equal(byId("keywords").value, "AI工具\n效率神器\n独立开发");
  change("sort", "hot");
  change("intent-keywords", "请问, 价格");
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("lead-list").textContent, /小乐.*评论用户.*高意向 · 82 分/u));
  const [{ keywords, criteria, sort }] = discovery;
  assert.deepEqual(keywords, ["AI工具", "效率神器", "独立开发"]);
  assert.equal(sort, "hot");
  assert.deepEqual(criteria, { minLikes: 50, minComments: 3, maxNotes: 8, includeAuthors: true, intentKeywords: ["请问", "价格"] });
  assert.match(byId("summary").textContent, /扫描 11 篇 · 入选 2 篇/u);
  assert.match(byId("lead-list").textContent, /阿晨.*作者.*中意向 · 48 分.*冷却中/u);
  assert.match(byId("lead-list").textContent, /请问哪里买.*命中意向词/u);
  const note = byId("lead-note-0");
  assert.equal(note.href, aiNote);
  assert.equal(note.target, "_blank");
  assert.equal(note.rel, "noopener");
  assert.equal(byId("lead-note-1"), null, "untrusted link schemes must not be clickable");

  change("intent-filter", "high");
  assert.equal(byId("lead-list").children.length, 1);
  byId("select-all").click();
  assert.equal(byId("lead-select-0").checked, true);
  change("intent-filter", "medium");
  byId("invert-selection").click();
  assert.equal(byId("lead-select-1").checked, true);
  assert.match(byId("summary").textContent, /已选 2 位/u);
  byId("invert-selection").click();
  assert.equal(byId("lead-select-1").checked, false);
  assert.match(byId("summary").textContent, /已选 1 位/u);

  byId("export-json").click();
  byId("export-csv").click();
  assert.deepEqual(downloads.map(([name, , mime]) => [name, mime]), [
    ["xiaohongshu-leads.json", "application/json"], ["xiaohongshu-leads.csv", "text/csv"],
  ]);
  assert.deepEqual(JSON.parse(downloads[0][1]), report);
  assert.match(downloads[1][1], /小乐/u);
  assert.match(downloads[1][1], /阿晨/u);
  assert.match(downloads[1][1], /读者三/u);
  byId("back").click();
  assert.equal(byId("lead-dialog").open, false);
  assert.equal(back, 1);
  assert.equal(await open(), true);
  assert.equal(document.querySelectorAll('link[href$="/xiaohongshu/panel.css"]').length, 1);
  byId("close").click();
  assert.equal(byId("lead-dialog").open, false);
  assert.equal(back, 1);
});

test("restores the last report and the default dry run calls the real planner without browser access or ledger writes", async t => {
  const { byId, change } = mount(t);
  const fail = () => assert.fail("dry run must never use the browser or write the ledger");
  globalThis.chrome = {
    get tabs() { return fail(); },
    get scripting() { return fail(); },
  };
  let requestedReport = false;
  const storage = {
    async get(key) {
      if (key === XHS_LAST_REPORT_KEY) {
        requestedReport = true;
        return { [key]: report };
      }
      if (key === XHS_MARKETING_GOAL_KEY) return {};
      assert.equal(key, XHS_OUTREACH_LEDGER_KEY);
      return { [key]: createEmptyLedger() };
    },
    set: fail,
  };
  const open = bindXiaohongshuLeadPanel({ getTargetTab: fail, storage, isAgentBusy: () => true });
  await open();
  assert.ok(requestedReport);
  assert.match(byId("lead-list").textContent, /高意向 · 82 分/u);
  assert.equal(byId("real-send-toggle").checked, false);
  assert.equal(byId("live-confirm").checked, false);
  assert.equal(byId("live-warning").hidden, true);
  assert.match(byId("dry-run-hint").textContent, /不会向小红书发送任何真实消息/u);
  assert.equal(byId("run-outreach").textContent, "演练生成安全发送计划");
  assert.equal(byId("templates").value, DEFAULT_MESSAGE_TEMPLATES.join("\n"));
  byId("lead-select-0").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /演练计划 · 可触达 1 条/u));
  assert.match(byId("outreach-preview").textContent, /小乐.*AI 工具清单.*AI工具/u);
  assert.match(byId("quota-status").textContent, /小时 5\/5/u);

  change("policy-tier", "pro");
  change("channel", "dm");
  assert.match(byId("policy-summary").textContent, /私信 6 人\/小时 · 20 人\/日/u);
  assert.match(byId("quota-status").textContent, /小时 6\/6 · 今日 20\/20/u);
});

test("blocks sensitive templates, requires per-run confirmation, and resets real send on reopen", async t => {
  const { byId, change } = mount(t);
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => report,
    loadLedger: async () => createEmptyLedger(),
    runOutreach: async request => {
      requests.push(request);
      const { executionMode } = request.config;
      return {
        ok: true,
        mode: executionMode,
        summary: executionMode === "live_send" ? { sent: 1 } : { prefilled: 1 },
        results: [],
      };
    },
  });
  await open();
  byId("lead-select-0").click();
  for (const text of ["可以加微信", "加 VX 聊", "号码 13812345678", "访问 https://example.com/"]) {
    change("templates", text, "input");
    assert.equal(byId("safety-check").hasAttribute("data-error"), true);
    assert.equal(byId("templates").getAttribute("aria-invalid"), "true");
    assert.equal(byId("run-outreach").disabled, true);
    byId("run-outreach").click();
  }
  assert.deepEqual(requests, []);
  change("templates", "你好 {nickname}，可以在这里聊聊。", "input");
  assert.equal(byId("safety-check").hasAttribute("data-error"), false);

  byId("real-send-toggle").click();
  assert.equal(byId("live-warning").hidden, false);
  assert.equal(byId("dry-run-hint").hidden, true);
  assert.equal(byId("run-outreach").textContent, "按频控执行触达");
  assert.equal(byId("run-outreach").disabled, true);
  byId("run-outreach").click();
  assert.deepEqual(requests, []);
  byId("live-confirm").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /预填回执/u));
  assert.equal(requests[0].config.executionMode, "prefill_only");
  assert.equal(requests[0].confirmLiveSend, true);
  assert.equal(byId("live-confirm").checked, false);

  change("exec-mode", "live_send");
  byId("live-confirm").click();
  change("channel", "dm");
  assert.equal(byId("live-confirm").checked, false);
  byId("run-outreach").click();
  assert.equal(requests.length, 1);
  byId("live-confirm").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /发送回执 · 已发送 1 条/u));
  assert.deepEqual(requests[1].tab, tab);
  assert.equal(requests[1].config.realSendEnabled, true);
  assert.equal(requests[1].config.executionMode, "live_send");
  assert.equal(requests[1].confirmLiveSend, true);
  assert.deepEqual(requests[1].leads.map(lead => lead.userId), ["high1234"]);
  byId("close").click();
  await open();
  assert.equal(byId("real-send-toggle").checked, false);
  assert.equal(byId("live-confirm").checked, false);
  assert.equal(byId("exec-mode").value, "prefill_only");
  assert.equal(byId("outreach-preview").hidden, true);
});

test("stopping a collection aborts it and presents its partial report", async t => {
  const { byId } = mount(t);
  let signal;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    discoverLeads: request => {
      signal = request.signal;
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("stopped"), { partialReport: report }));
        }, { once: true });
      });
    },
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.ok(signal));
  assert.equal(byId("collect").disabled, true);
  assert.equal(byId("stop").hidden, false);
  byId("stop").click();
  assert.equal(signal.aborted, true);
  await t.waitFor(() => assert.equal(byId("status").textContent, "已停止。"));
  assert.match(byId("lead-list").textContent, /小乐/u);
  assert.equal(byId("stop").hidden, true);
  assert.equal(byId("collect").disabled, false);
});

test("single-lead dry run displays initial zero-second wait hint", async t => {
  const { byId } = mount(t);
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => report,
    loadLedger: async () => createEmptyLedger(),
    runOutreach: async () => ({
      ok: true,
      mode: "dry_run",
      summary: { dryRunReady: 1, skipped: 0 },
      plan: { items: [{ lead: report.leads[0] }] },
      results: [{ index: 0, userId: "high1234", status: "dry_run_ready", delaySec: 0, message: "你好 小乐" }],
    }),
  });
  await open();
  await t.waitFor(() => assert.ok(byId("lead-select-0")));
  byId("lead-select-0").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /预计等待 0 秒（首条）/u));
});

const aiLeads = [
  {
    userId: "ai-high1", nickname: "小米", role: "commenter", tier: "high", intentScore: 90, aiAnalyzed: true,
    buyerStage: "比价阶段", painPoint: "投放成本高", matchReason: "正在比较获客工具", suggestedAngle: "可以分享我们的试用经验",
    commentExcerpt: "有没有靠谱的获客工具", intentKeywords: ["获客"],
  },
  { userId: "ai-watch", nickname: "路人乙", role: "commenter", tier: "watch", intentScore: 5, aiAnalyzed: true, intentKeywords: [] },
  {
    userId: "peer0001", nickname: "同行号", role: "author", tier: "irrelevant", intentScore: 0, aiAnalyzed: true,
    matchReason: "同行推广", intentKeywords: [],
  },
];
const aiReport = {
  ok: true, scannedNotes: 6, qualifiedNotes: 3, leads: aiLeads, hotTopics: [], warnings: [], marketingGoal: "卖获客 SaaS",
  marketSummary: { overview: "用户关注获客成本", topPainPoints: ["投放成本高"], recommendedKeywords: ["获客工具", "私域运营"] },
};

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(key) { return key in data ? { [key]: data[key] } : {}; },
    async set(key, value) { data[key] = value; },
  };
}

test("restores and persists the marketing goal, wires pacing / model toggle / settings into discovery", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage({ [XHS_MARKETING_GOAL_KEY]: "卖获客 SaaS，目标是小微商家" });
  const settings = { id: "settings" };
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab, storage, getSettings: () => settings,
    loadReport: async () => null, loadLedger: async () => createEmptyLedger(),
    discoverLeads: async request => { requests.push(request); return report; },
  });
  await open();
  assert.equal(byId("marketing-goal").value, "卖获客 SaaS，目标是小微商家");
  assert.equal(byId("use-model").checked, true);
  assert.equal(byId("pacing").value, "standard");
  assert.deepEqual([...byId("pacing").options].map(option => option.value), ["relaxed", "standard", "fast"]);
  assert.match(byId("pacing-hint").textContent, /模拟点击/u);

  change("marketing-goal", "卖 AI 工具；排除同行");
  byId("marketing-goal").dispatchEvent(new (byId("marketing-goal").ownerDocument.defaultView.Event)("blur"));
  await t.waitFor(() => assert.equal(storage.data[XHS_MARKETING_GOAL_KEY], "卖 AI 工具；排除同行"));

  change("pacing", "relaxed");
  change("use-model", false);
  change("marketing-goal", "最终目标");
  byId("collect").click();
  await t.waitFor(() => assert.equal(requests.length, 1));
  const [request] = requests;
  assert.equal(request.marketingGoal, "最终目标");
  assert.equal(request.pacing, "relaxed");
  assert.equal(request.useModel, false);
  assert.equal(request.getSettings(), settings);
  assert.equal(request.storage, storage);
  assert.deepEqual(Object.keys(request.criteria).sort(), ["includeAuthors", "intentKeywords", "maxNotes", "minComments", "minLikes"]);
  await t.waitFor(() => assert.equal(storage.data[XHS_MARKETING_GOAL_KEY], "最终目标"));
});

test("falls back to the saved report goal and tolerates goal storage write failures", async t => {
  const { byId } = mount(t);
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab, loadReport: async () => aiReport, loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "", saveGoal: async () => { throw new Error("quota"); },
    discoverLeads: async request => { requests.push(request); return report; },
  });
  await open();
  assert.equal(byId("marketing-goal").value, "卖获客 SaaS");
  byId("collect").click();
  await t.waitFor(() => assert.equal(requests.length, 1));
  assert.equal(requests[0].marketingGoal, "卖获客 SaaS");
  await t.waitFor(() => assert.match(byId("status").textContent, /采集完成/u));
  assert.equal(byId("status").hasAttribute("data-error"), false);
});

test("AI keyword suggestions work offline while the agent is busy and become hinted topic chips", async t => {
  const { byId, change } = mount(t);
  const calls = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: () => assert.fail("suggestions must not touch the page"),
    isAgentBusy: () => true, getSettings: () => ({ s: 1 }),
    loadReport: async () => null, loadLedger: async () => createEmptyLedger(), loadGoal: async () => "", saveGoal: async () => "",
    suggestKeywords: async request => {
      calls.push(request);
      return { ok: true, keywords: [{ keyword: "获客工具", intent: "比价", rationale: "买家会搜索工具名" }, { keyword: "私域运营" }] };
    },
  });
  await open();
  change("marketing-goal", "卖获客 SaaS");
  change("keywords", "已有词", "input");
  byId("suggest-keywords").click();
  await t.waitFor(() => assert.ok(byId("topic-0")));
  const [call] = calls;
  assert.equal(call.marketingGoal, "卖获客 SaaS");
  assert.deepEqual(call.existingKeywords, ["已有词"]);
  assert.deepEqual(call.hotTopics, []);
  assert.equal(typeof call.getSettings, "function");
  assert.ok(call.signal instanceof AbortSignal);
  const chips = byId("hot-topics").children;
  assert.equal(chips.length, 2);
  const hinted = [...chips].find(chip => chip.textContent === "获客工具");
  assert.match(hinted.title, /比价.*买家会搜索工具名/u);
  hinted.click();
  assert.equal(byId("keywords").value, "已有词\n获客工具");
  assert.match(byId("status").textContent, /2 个建议搜索词/u);
});

test("AI keyword suggestion failures are shown as errors", async t => {
  const { byId } = mount(t);
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => null, loadLedger: async () => createEmptyLedger(), loadGoal: async () => "", saveGoal: async () => "",
    suggestKeywords: async () => ({ ok: false, keywords: [], error: "未配置文本模型" }),
  });
  await open();
  byId("suggest-keywords").click();
  await t.waitFor(() => assert.equal(byId("status").textContent, "未配置文本模型"));
  assert.equal(byId("status").hasAttribute("data-error"), true);
});

test("shows the AI market summary, AI lead insight, and switches qualified / irrelevant filters", async t => {
  const { byId, change } = mount(t);
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => aiReport, loadLedger: async () => createEmptyLedger(), loadGoal: async () => "", saveGoal: async () => "",
  });
  await open();
  assert.equal(byId("ai-summary").hidden, false);
  assert.match(byId("ai-summary").textContent, /用户关注获客成本.*投放成本高.*获客工具.*私域运营/u);
  byId("ai-keyword-0").click();
  byId("ai-keyword-0").click();
  byId("ai-keyword-1").click();
  assert.equal(byId("keywords").value, "获客工具\n私域运营");

  assert.equal(byId("intent-filter").value, "qualified");
  assert.equal(byId("lead-list").children.length, 2);
  assert.doesNotMatch(byId("lead-list").textContent, /同行号/u);
  const first = byId("lead-list").children[0];
  assert.match(first.textContent, /小米.*高意向 · 90 分.*AI 精准.*比价阶段/u);
  assert.match(first.textContent, /痛点　投放成本高/u);
  assert.match(first.textContent, /匹配理由　正在比较获客工具/u);
  assert.match(first.textContent, /建议切入　可以分享我们的试用经验/u);
  assert.equal(first.querySelector(".xhs-ai-badge")?.textContent, "AI 精准");
  assert.match(byId("summary").textContent, /潜在用户 2 位.*已排除无关 1 位/su);

  change("intent-filter", "irrelevant");
  assert.equal(byId("lead-list").children.length, 1);
  assert.match(byId("lead-list").textContent, /同行号.*无关\/排除/u);
  assert.equal(byId("lead-list").querySelector('[data-intent="irrelevant"]')?.textContent, "无关/排除 · 0 分");
  change("intent-filter", "all");
  assert.equal(byId("lead-list").children.length, 3);
});

test("heuristic reports without irrelevant leads default to the all filter and hide the AI summary", async t => {
  const { byId } = mount(t);
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => report, loadLedger: async () => createEmptyLedger(), loadGoal: async () => "", saveGoal: async () => "",
  });
  await open();
  assert.equal(byId("intent-filter").value, "all");
  assert.equal(byId("ai-summary").hidden, true);
  assert.doesNotMatch(byId("summary").textContent, /已排除/u);
  assert.equal(byId("lead-list").querySelector(".xhs-ai-badge"), null);
  assert.equal(byId("reanalyze").disabled, false);
});

test("reanalyze runs offline even when the agent is busy and refreshes the report", async t => {
  const { byId } = mount(t);
  const calls = [];
  const settings = { id: "s" };
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: () => assert.fail("reanalyze must never touch Chrome tabs"),
    isAgentBusy: () => assert.fail("reanalyze must not check agent busy"),
    getSettings: () => settings,
    loadReport: async () => report, loadLedger: async () => createEmptyLedger(), loadGoal: async () => "旧目标", saveGoal: async () => "",
    reanalyzeReport: async request => {
      calls.push(request);
      request.onProgress({ batch: 1, batches: 2 });
      assert.match(byId("status").textContent, /第 1\/2 批/u);
      return aiReport;
    },
  });
  await open();
  assert.equal(byId("marketing-goal").value, "旧目标");
  byId("reanalyze").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /重新分析完成，识别 2 位匹配用户/u));
  const [call] = calls;
  assert.equal(call.report, report);
  assert.equal(call.marketingGoal, "旧目标");
  assert.equal(call.getSettings(), settings);
  assert.ok(call.signal instanceof AbortSignal);
  assert.equal(byId("intent-filter").value, "qualified");
  assert.match(byId("lead-list").textContent, /AI 精准/u);
  assert.equal(byId("ai-summary").hidden, false);
});

test("reanalyze is disabled without a report and stays stoppable", async t => {
  const { byId } = mount(t);
  let signal;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => { await gate; return report; },
    loadLedger: async () => createEmptyLedger(), loadGoal: async () => "", saveGoal: async () => "",
    reanalyzeReport: request => new Promise((_, reject) => {
      ({ signal } = request);
      signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    }),
  });
  const restoring = open();
  await t.waitFor(() => assert.ok(byId("reanalyze")));
  assert.equal(byId("reanalyze").disabled, true);
  release();
  await restoring;
  byId("reanalyze").click();
  await t.waitFor(() => assert.ok(signal));
  assert.equal(byId("reanalyze").disabled, true);
  assert.equal(byId("suggest-keywords").disabled, true);
  assert.equal(byId("marketing-goal").disabled, true);
  byId("stop").click();
  await t.waitFor(() => assert.equal(byId("status").textContent, "已停止。"));
  assert.equal(byId("reanalyze").disabled, false);
});
