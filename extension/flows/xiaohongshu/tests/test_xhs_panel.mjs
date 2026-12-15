import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { bindXiaohongshuLeadPanel } from "../panel.js";
import { DEFAULT_MESSAGE_TEMPLATES, recordOutreachAttempt, createEmptyLedger, XHS_OUTREACH_LEDGER_KEY } from "../outreach-policy.js";
import { XHS_LAST_REPORT_KEY, XHS_MARKETING_GOAL_KEY, runXhsOutreach } from "../runtime.js";
import { XHS_CRM_BASE_URL_KEY, XHS_CRM_PREFS_KEY } from "../crm-upload.js";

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
      if (key === XHS_MARKETING_GOAL_KEY || key === XHS_CRM_BASE_URL_KEY || key === XHS_CRM_PREFS_KEY) return {};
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

function cloneReport(value) {
  return JSON.parse(JSON.stringify(value));
}

const crmLeads = [
  { userId: "high1234", nickname: "小乐", role: "commenter", tier: "high", intentScore: 82 },
  { userId: "mid12345", nickname: "阿晨", role: "author", tier: "medium", intentScore: 48 },
  { userId: "watch123", nickname: "读者三", role: "commenter", tier: "watch", intentScore: 12 },
  { userId: "noise123", nickname: "同行号", role: "author", tier: "irrelevant", intentScore: 3 },
];

function bindCrmPanel(extra = {}) {
  const source = cloneReport({ ok: true, scannedNotes: 4, qualifiedNotes: 2, leads: crmLeads, warnings: [] });
  return {
    source,
    open: bindXiaohongshuLeadPanel({
      loadReport: async () => source,
      loadLedger: async () => createEmptyLedger(),
      loadGoal: async () => "",
      saveGoal: async () => "",
      getCrmGatewayStatus: async () => null,
      ...extra,
    }),
  };
}

test("CRM upload counts valuable leads, switches with the selection, and opens the CRM page", async t => {
  const { byId, change } = mount(t);
  const uploads = [];
  const storage = memoryStorage();
  const { open } = bindCrmPanel({
    storage,
    getCrmGatewayStatus: async () => ({ baseUrl: "http://127.0.0.1:8811", locked: false }),
    uploadToCrm: async request => {
      uploads.push(request);
      assert.equal(byId("upload-crm").disabled, true);
      return {
        ok: true,
        created: 1,
        updated: 0,
        skippedIrrelevant: 0,
        syncedIndices: [2],
        items: [{ index: 2, userId: "watch123", crmLeadId: "crm-watch", action: "created" }],
        crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
        baseUrl: "http://127.0.0.1:8811",
      };
    },
  });
  await open();
  const button = byId("upload-crm");
  const link = byId("open-crm");
  assert.equal(button.classList.contains("xhs-primary"), true);
  assert.equal(button.textContent, "上传有价值用户到 CRM (2)");
  assert.equal(button.disabled, false);
  assert.equal(link.hidden, false);
  assert.equal(link.textContent, "打开 CRM");
  assert.equal(link.getAttribute("target"), "_blank");
  assert.match(link.getAttribute("rel"), /noopener/);
  assert.equal(link.href, "http://127.0.0.1:8811/ai-agent-web/crm");
  assert.equal(byId("crm-config").hidden, true);
  assert.equal(byId("crm-base-url").value, "http://127.0.0.1:8811");
  byId("crm-config-toggle").click();
  assert.equal(byId("crm-config").hidden, false);
  assert.equal(byId("crm-config-toggle").getAttribute("aria-expanded"), "true");

  byId("lead-select-2").click();
  assert.equal(button.textContent, "上传已选到 CRM (1)");
  button.click();
  await t.waitFor(() => assert.equal(uploads.length, 1));
  assert.deepEqual(uploads[0].selectedIndices, [2]);
  assert.equal(uploads[0].baseUrl, "http://127.0.0.1:8811");
  assert.equal(uploads[0].flowReleaseStatus.baseUrl, "http://127.0.0.1:8811");
  await t.waitFor(() => assert.equal(byId("lead-list").querySelector(".xhs-crm-badge")?.textContent, "已入 CRM"));
  await t.waitFor(() => assert.equal(button.disabled, false));
  assert.equal(byId("status").hasAttribute("data-error"), false);
  byId("lead-select-2").click();
  assert.equal(button.textContent, "上传有价值用户到 CRM (2)");
  assert.equal(byId("lead-list").querySelectorAll(".xhs-crm-badge").length, 1);

  change("intent-filter", "all");
  byId("lead-select-3").click();
  assert.equal(button.textContent, "上传已选到 CRM (0)");
  assert.equal(button.disabled, true);
});

test("successful CRM upload writes the synced badge and persists the report", async t => {
  const { byId } = mount(t);
  const storage = memoryStorage();
  const { source, open } = bindCrmPanel({
    storage,
    getTargetTab: () => assert.fail("CRM upload must not use the page"),
    isAgentBusy: () => true,
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    uploadToCrm: async request => {
      assert.equal(byId("upload-crm").disabled, true);
      assert.equal(request.selectedIndices, undefined);
      assert.equal(request.baseUrl, "http://127.0.0.1:8811");
      assert.equal(request.storage, storage);
      assert.ok(request.signal instanceof AbortSignal);
      return {
        ok: true,
        created: 1,
        updated: 1,
        skipped: 0,
        skippedIrrelevant: 1,
        syncedIndices: [0, 1],
        items: [
          { index: 0, userId: "high1234", crmLeadId: "crm-high", action: "created" },
          { index: 1, userId: "mid12345", crmLeadId: "crm-mid", action: "updated" },
        ],
        crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
        baseUrl: "http://127.0.0.1:8811",
      };
    },
  });
  await open();
  assert.equal(byId("upload-crm").textContent, "上传有价值用户到 CRM (2)");
  byId("upload-crm").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /已上传 2 位用户到 CRM（新增 1 · 更新 1）/u));
  assert.match(byId("status").textContent, /已排除无关 1 位/u);
  assert.equal(byId("status").hasAttribute("data-error"), false);
  assert.equal(byId("lead-list").querySelectorAll(".xhs-crm-badge").length, 2);
  assert.equal(source.leads[0].crmLeadId, "crm-high");
  assert.ok(source.leads[0].crmSyncedAt);
  assert.equal(source.leads[1].crmLeadId, "crm-mid");
  assert.equal(source.leads[2].crmSyncedAt, undefined);
  assert.equal(source.leads[3].crmSyncedAt, undefined);
  const saved = storage.data[XHS_LAST_REPORT_KEY];
  assert.equal(saved.leads[0].crmLeadId, "crm-high");
  assert.equal(saved.leads[1].crmLeadId, "crm-mid");
  assert.ok(saved.leads[0].crmSyncedAt);
  assert.equal(byId("open-crm").href, "http://127.0.0.1:8811/ai-agent-web/crm");
  assert.equal(byId("upload-crm").disabled, false);
});

test("CRM upload summary shows which account received the data", async t => {
  const { byId } = mount(t);
  const { open } = bindCrmPanel({
    storage: memoryStorage(),
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    uploadToCrm: async () => ({
      ok: true,
      created: 2,
      updated: 0,
      syncedIndices: [0, 1],
      items: [],
      identity: { tenantId: "zhizaoye", userId: "2816446863325978743", identify: "1", edition: "0" },
      crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
      baseUrl: "http://127.0.0.1:8811",
    }),
  });
  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /已上传 2 位用户到 CRM/u));
  assert.match(byId("status").textContent, /CRM 账号：zhizaoye · …8743（企业）/u);
});

test("expands the CRM address form when unset, then uploads after the address is saved", async t => {
  const { byId } = mount(t);
  const storage = memoryStorage();
  const uploads = [];
  const { source, open } = bindCrmPanel({
    storage,
    uploadToCrm: async request => {
      uploads.push(request);
      return {
        ok: true,
        created: 1,
        updated: 0,
        syncedIndices: [0],
        items: [{ index: 0, crmLeadId: "crm-new", action: "created" }],
        crmUrl: "http://10.0.0.8:8811/ai-agent-web/crm",
        baseUrl: request.baseUrl,
      };
    },
  });
  await open();
  assert.equal(byId("open-crm").hidden, true);
  assert.equal(byId("crm-config").hidden, true);
  byId("upload-crm").click();
  assert.equal(uploads.length, 0);
  assert.equal(byId("crm-config").hidden, false);
  assert.equal(byId("crm-config-toggle").getAttribute("aria-expanded"), "true");
  assert.match(byId("status").textContent, /http:\/\/127\.0\.0\.1:8811/u);
  assert.match(byId("status").textContent, /公司网关地址/u);
  assert.equal(byId("status").hasAttribute("data-error"), true);

  byId("crm-base-url").value = "http://10.0.0.8:8811";
  byId("crm-save-url").click();
  await t.waitFor(() => assert.equal(byId("open-crm").hidden, false));
  assert.equal(byId("open-crm").href, "http://10.0.0.8:8811/ai-agent-web/crm");
  assert.equal(storage.data[XHS_CRM_BASE_URL_KEY], "http://10.0.0.8:8811");
  assert.match(byId("status").textContent, /已保存 CRM 地址 http:\/\/10\.0\.0\.8:8811/u);
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(byId("lead-list").querySelector(".xhs-crm-badge")?.textContent, "已入 CRM"));
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].baseUrl, "http://10.0.0.8:8811");
  assert.equal(uploads[0].selectedIndices, undefined);
  assert.equal(source.leads[0].crmLeadId, "crm-new");
  assert.equal(source.leads[1].crmSyncedAt, undefined);
});

test("marks the status when CRM upload requires a login and keeps the CRM link", async t => {
  const { byId } = mount(t);
  const { source, open } = bindCrmPanel({
    loadCrmBaseUrl: async () => "https://gw.example/node",
    uploadToCrm: async () => ({
      ok: false,
      code: "auth_required",
      status: 401,
      message: "请先登录 ai-agent-node，再上传到 CRM。",
      crmUrl: "https://gw.example/node/ai-agent-web/crm",
      baseUrl: "https://gw.example/node",
    }),
  });
  await open();
  const link = byId("open-crm");
  assert.equal(link.hidden, false);
  assert.equal(link.href, "https://gw.example/node/ai-agent-web/crm");
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(byId("status").hasAttribute("data-error"), true));
  assert.match(byId("status").textContent, /请先登录 ai-agent-node/u);
  assert.equal(link.hidden, false);
  assert.equal(link.getAttribute("target"), "_blank");
  assert.equal(source.leads[0].crmSyncedAt, undefined);
  assert.equal(source.leads[0].crmLeadId, undefined);
});

test("disables CRM upload when no lead is valuable", async t => {
  const { byId } = mount(t);
  const uploads = [];
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => ({
      leads: [
        { userId: "noise", nickname: "无关", tier: "irrelevant", intentScore: 9 },
        { userId: "cold", nickname: "冷线索", tier: "watch", intentScore: 0 },
      ],
    }),
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    uploadToCrm: async request => { uploads.push(request); return { ok: false, code: "no_valuable_leads" }; },
  });
  await open();
  const button = byId("upload-crm");
  assert.equal(button.textContent, "上传有价值用户到 CRM (0)");
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(uploads.length, 0);
});

test("enterprise lock hides CRM address editing and shows the bound gateway", async t => {
  const { byId } = mount(t);
  const { open } = bindCrmPanel({
    getCrmGatewayStatus: async () => ({ lockedByPackagedDefaults: true, baseUrl: "https://gw.example/node/" }),
  });
  await open();
  assert.equal(byId("crm-config-toggle").hidden, true);
  assert.equal(byId("crm-config").hidden, true);
  assert.equal(byId("crm-lock-hint").hidden, false);
  assert.equal(byId("crm-lock-hint").textContent, "已绑定企业网关 https://gw.example/node");
  assert.equal(byId("open-crm").hidden, false);
  assert.equal(byId("open-crm").href, "https://gw.example/node/ai-agent-web/crm");
  assert.equal(byId("crm-base-url").value, "");
});

test("fails closed when gateway status cannot be read and hides CRM URL editor", async t => {
  const { byId } = mount(t);
  let uploads = 0;
  const { open } = bindCrmPanel({
    getCrmGatewayStatus: async () => { throw new Error("storage unavailable"); },
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    uploadToCrm: async () => { uploads += 1; return { ok: true }; },
  });
  await open();
  assert.equal(byId("crm-config-toggle").hidden, true);
  assert.equal(byId("crm-config").hidden, true);
  assert.equal(byId("crm-lock-hint").hidden, false);
  assert.match(byId("crm-lock-hint").textContent, /暂时无法读取网关配置/u);
  byId("upload-crm").click();
  assert.equal(uploads, 0);
  assert.equal(byId("status").hasAttribute("data-error"), true);
});

test("stamps and saves already-synced leads when a multi-batch CRM upload partially fails", async t => {
  const { byId } = mount(t);
  const saved = [];
  const { source, open } = bindCrmPanel({
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    saveReport: async value => { saved.push(structuredClone(value)); return value; },
    uploadToCrm: async () => ({
      ok: false,
      code: "http_error",
      message: "第二批超时",
      baseUrl: "http://127.0.0.1:8811",
      crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
      syncedIndices: [0],
      items: [{ index: 0, crmLeadId: "crm-partial-0", action: "created", skipped: false }],
    }),
  });
  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(byId("status").hasAttribute("data-error"), true));
  assert.match(byId("status").textContent, /已同步前 1 位/u);
  assert.match(byId("status").textContent, /第二批超时/u);
  assert.equal(source.leads[0].crmLeadId, "crm-partial-0");
  assert.ok(source.leads[0].crmSyncedAt);
  assert.equal(source.leads[1].crmSyncedAt, undefined);
  assert.equal(saved.length, 1);
  assert.equal(byId("lead-list").querySelectorAll(".xhs-crm-badge").length, 1);
});

test("disables CRM URL inputs during restore, guards javascript: links, and keeps upload disabled until saveReport finishes", async t => {
  const { byId } = mount(t);
  let releaseRestore;
  let releaseSave;
  const restoreGate = new Promise(resolve => { releaseRestore = resolve; });
  const saveGate = new Promise(resolve => { releaseSave = resolve; });
  const { open } = bindCrmPanel({
    loadReport: async () => {
      await restoreGate;
      return cloneReport({ ok: true, scannedNotes: 1, qualifiedNotes: 1, leads: [crmLeads[0]], warnings: [] });
    },
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    saveReport: async value => { await saveGate; return value; },
    uploadToCrm: async () => ({
      ok: true,
      created: 1,
      updated: 0,
      syncedIndices: [0],
      items: [{ index: 0, crmLeadId: "crm-safe", action: "created" }],
      crmUrl: "javascript:alert(1)",
      baseUrl: "http://127.0.0.1:8811",
    }),
  });
  const opening = open();
  await t.waitFor(() => assert.ok(byId("crm-config-toggle")));
  assert.equal(byId("crm-config-toggle").disabled, true);
  assert.equal(byId("crm-base-url").disabled, true);
  assert.equal(byId("crm-save-url").disabled, true);
  releaseRestore();
  await opening;
  assert.equal(byId("crm-config-toggle").disabled, false);

  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(byId("lead-list").querySelectorAll(".xhs-crm-badge").length, 1));
  assert.equal(byId("upload-crm").disabled, true);
  assert.equal(byId("open-crm").href, "http://127.0.0.1:8811/ai-agent-web/crm");
  releaseSave();
  await t.waitFor(() => assert.equal(byId("upload-crm").disabled, false));
  assert.equal(byId("status").hasAttribute("data-error"), false);
});

test("user-aborted CRM upload with partial sync does not set data-error", async t => {
  const { byId } = mount(t);
  let signal;
  const { source, open } = bindCrmPanel({
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    uploadToCrm: async request => {
      ({ signal } = request);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return {
        ok: false,
        code: "aborted",
        syncedIndices: [0],
        items: [{ index: 0, crmLeadId: "crm-aborted-0", action: "created" }],
        baseUrl: "http://127.0.0.1:8811",
        crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
      };
    },
  });
  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.ok(signal));
  byId("stop").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /已停止，已同步前 1 位/u));
  assert.equal(byId("status").hasAttribute("data-error"), false);
  assert.equal(source.leads[0].crmLeadId, "crm-aborted-0");
});

test("persists and restores CRM classification tags, checkbox prefs, and falls back to saved report tags", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage({
    [XHS_CRM_PREFS_KEY]: {
      categoryTags: ["AI工具", "独立开发"],
      autoTagKeywords: false,
      autoUploadCrm: true,
    },
  });
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => cloneReport({ ...report, categoryTags: ["旧标签"] }),
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
  });
  await open();
  assert.equal(byId("category-tags").value, "AI工具, 独立开发");
  assert.equal(byId("auto-tag-keywords").checked, false);
  assert.equal(byId("auto-upload-crm").checked, true);

  change("category-tags", "#热点选题，增长黑客, AI工具", "input");
  byId("category-tags").dispatchEvent(new (byId("category-tags").ownerDocument.defaultView.Event)("blur"));
  await t.waitFor(() => assert.deepEqual(storage.data[XHS_CRM_PREFS_KEY], {
    categoryTags: ["热点选题", "增长黑客", "AI工具"],
    autoTagKeywords: false,
    autoUploadCrm: true,
  }));

  change("auto-tag-keywords", true);
  await t.waitFor(() => assert.equal(storage.data[XHS_CRM_PREFS_KEY].autoTagKeywords, true));
  change("auto-upload-crm", false);
  await t.waitFor(() => assert.equal(storage.data[XHS_CRM_PREFS_KEY].autoUploadCrm, false));

  byId("close").click();
  await open();
  assert.equal(byId("category-tags").value, "热点选题, 增长黑客, AI工具");
  assert.equal(byId("auto-tag-keywords").checked, true);
  assert.equal(byId("auto-upload-crm").checked, false);

  // Empty stored categoryTags falls back to savedReport.categoryTags and keeps defaults.
  byId("close").click();
  storage.data[XHS_CRM_PREFS_KEY] = { categoryTags: [], autoTagKeywords: true, autoUploadCrm: false };
  await open();
  assert.equal(byId("category-tags").value, "旧标签");
  assert.equal(byId("auto-tag-keywords").checked, true);
  assert.equal(byId("auto-upload-crm").checked, false);
});

test("fills classification tags from keywords, deduplicates, persists prefs, and focuses the input", async t => {
  const { document, byId, change } = mount(t);
  const storage = memoryStorage();
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
  });
  await open();
  assert.equal(byId("auto-tag-keywords").checked, true);
  assert.equal(byId("auto-upload-crm").checked, false);

  change("category-tags", "已有标签, AI工具", "input");
  change("keywords", "#AI工具\n独立开发，效率神器", "input");
  byId("tags-from-keywords").click();

  assert.equal(byId("category-tags").value, "已有标签, AI工具, 独立开发, 效率神器");
  assert.equal(document.activeElement, byId("category-tags"));
  await t.waitFor(() => assert.deepEqual(storage.data[XHS_CRM_PREFS_KEY], {
    categoryTags: ["已有标签", "AI工具", "独立开发", "效率神器"],
    autoTagKeywords: true,
    autoUploadCrm: false,
  }));
});

test("manual CRM upload passes categoryTags and autoTagKeywords, persists prefs, and formats applied tags", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const uploads = [];
  const { open } = bindCrmPanel({
    storage,
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    uploadToCrm: async request => {
      uploads.push(request);
      return {
        ok: true,
        created: 2,
        updated: 0,
        syncedIndices: [0, 1],
        items: [
          { index: 0, crmLeadId: "crm-0", action: "created" },
          { index: 1, crmLeadId: "crm-1", action: "created" },
        ],
        appliedTags: uploads.length === 1
          ? ["AI工具", "独立开发"]
          : ["标签1", "标签2", "标签3", "标签4", "标签5", "标签6"],
        crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
        baseUrl: "http://127.0.0.1:8811",
      };
    },
  });
  await open();
  change("category-tags", "AI工具，独立开发", "input");
  change("auto-tag-keywords", false);
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(uploads.length, 1));
  assert.deepEqual(uploads[0].categoryTags, ["AI工具", "独立开发"]);
  assert.equal(uploads[0].autoTagKeywords, false);
  await t.waitFor(() => assert.match(byId("status").textContent, /已上传 2 位用户到 CRM（新增 2 · 更新 0），标签：AI工具、独立开发/u));
  assert.deepEqual(storage.data[XHS_CRM_PREFS_KEY], {
    categoryTags: ["AI工具", "独立开发"],
    autoTagKeywords: false,
    autoUploadCrm: false,
  });

  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(uploads.length, 2));
  await t.waitFor(() => assert.match(byId("status").textContent, /标签：标签1、标签2、标签3、标签4 \+2/u));
});

test("auto-upload toggle prechecks permission, persists state, runs end-to-end collection + CRM upload, and stamps badges", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const events = [];
  const discoveryRequests = [];
  const uploadRequests = [];
  const settings = { textProviders: [] };
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    getSettings: () => settings,
    storage,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    getCrmGatewayStatus: async () => ({ baseUrl: "http://127.0.0.1:8811", locked: false }),
    ensureCrmPermission: async baseUrl => {
      events.push(`perm:${baseUrl}`);
      return { ok: true };
    },
    discoverLeads: async request => {
      events.push("discover");
      discoveryRequests.push(request);
      assert.equal(byId("category-tags").disabled, true);
      assert.equal(byId("tags-from-keywords").disabled, true);
      assert.equal(byId("auto-tag-keywords").disabled, true);
      assert.equal(byId("auto-upload-crm").disabled, true);
      return cloneReport({ ok: true, scannedNotes: 5, qualifiedNotes: 2, leads: crmLeads, warnings: [] });
    },
    uploadToCrm: async request => {
      events.push("upload");
      uploadRequests.push(request);
      return {
        ok: true,
        created: 2,
        updated: 0,
        skippedIrrelevant: 1,
        syncedIndices: [0, 1],
        items: [
          { index: 0, userId: "high1234", crmLeadId: "crm-auto-0", action: "created" },
          { index: 1, userId: "mid12345", crmLeadId: "crm-auto-1", action: "created" },
        ],
        appliedTags: ["AI工具", "热点选题"],
        crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
        baseUrl: "http://127.0.0.1:8811",
      };
    },
  });
  await open();
  change("category-tags", "AI工具, 热点选题", "input");
  change("auto-upload-crm", true);
  await t.waitFor(() => assert.equal(storage.data[XHS_CRM_PREFS_KEY]?.autoUploadCrm, true));
  assert.deepEqual(events, ["perm:http://127.0.0.1:8811"]);

  byId("collect").click();
  await t.waitFor(() => assert.equal(byId("lead-list").querySelectorAll(".xhs-crm-badge").length, 2));
  assert.deepEqual(events, ["perm:http://127.0.0.1:8811", "perm:http://127.0.0.1:8811", "discover", "upload"]);
  assert.equal(discoveryRequests.length, 1);
  assert.deepEqual(discoveryRequests[0].categoryTags, ["AI工具", "热点选题"]);
  assert.equal(discoveryRequests[0].autoTagKeywords, true);
  assert.equal(discoveryRequests[0].autoUploadCrm, true);
  assert.equal(discoveryRequests[0].crm.baseUrl, "http://127.0.0.1:8811");
  assert.equal(discoveryRequests[0].crm.resolveIdentity, true);
  assert.equal(typeof discoveryRequests[0].crm.uploadFn, "function");

  assert.equal(uploadRequests.length, 1);
  assert.deepEqual(uploadRequests[0].categoryTags, ["AI工具", "热点选题"]);
  assert.equal(uploadRequests[0].autoTagKeywords, true);
  assert.equal(uploadRequests[0].baseUrl, "http://127.0.0.1:8811");
  assert.equal(uploadRequests[0].resolveIdentity, true);
  assert.match(byId("status").textContent, /采集完成，识别 3 位潜在用户。.*已上传 2 位用户到 CRM（新增 2 · 更新 0）.*标签：AI工具、热点选题/u);
  assert.equal(byId("status").hasAttribute("data-error"), false);
  assert.equal(storage.data[XHS_LAST_REPORT_KEY].leads[0].crmLeadId, "crm-auto-0");
  assert.equal(storage.data[XHS_LAST_REPORT_KEY].crmUpload.ok, true);
  assert.equal(byId("category-tags").disabled, false);
  assert.equal(byId("auto-upload-crm").disabled, false);
});

test("auto-upload does not duplicate CRM upload when runtime already attached crmUpload", async t => {
  const { byId, change } = mount(t);
  let fallbackUploads = 0;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    ensureCrmPermission: async () => ({ ok: true }),
    discoverLeads: async () => ({
      ok: true,
      scannedNotes: 3,
      qualifiedNotes: 1,
      warnings: [],
      leads: [
        {
          userId: "high1234", nickname: "小乐", role: "commenter", tier: "high", intentScore: 88,
          tags: ["AI工具", "SaaS"], crmSyncedAt: "2026-12-11T00:00:00.000Z", crmLeadId: "crm-runtime-0",
        },
      ],
      crmUpload: {
        ok: true,
        created: 1,
        updated: 0,
        syncedIndices: [0],
        appliedTags: ["AI工具", "SaaS"],
        baseUrl: "http://127.0.0.1:8811",
        crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
      },
    }),
    uploadToCrm: async () => {
      fallbackUploads += 1;
      return { ok: true };
    },
  });
  await open();
  change("auto-upload-crm", true);
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /采集完成，识别 1 位潜在用户。.*已上传 1 位用户到 CRM/u));
  assert.equal(fallbackUploads, 0);
  assert.equal(byId("lead-list").querySelectorAll(".xhs-crm-badge").length, 1);
  assert.equal(byId("status").hasAttribute("data-error"), false);
  assert.equal(byId("open-crm").href, "http://127.0.0.1:8811/ai-agent-web/crm");
});

test("auto-upload failure preserves collected leads and marks error status while no_valuable_leads stays non-error", async t => {
  const { byId, change } = mount(t);
  let mode = "error";
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    ensureCrmPermission: async () => ({ ok: true }),
    discoverLeads: async () => cloneReport({ ok: true, scannedNotes: 4, qualifiedNotes: 2, leads: crmLeads, warnings: [] }),
    uploadToCrm: async () => (mode === "error"
      ? { ok: false, code: "auth_required", message: "请先登录 ai-agent-node，再上传到 CRM。", baseUrl: "http://127.0.0.1:8811", crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm" }
      : { ok: false, code: "no_valuable_leads", message: "没有可上传的有价值用户。", baseUrl: "http://127.0.0.1:8811", crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm" }),
  });
  await open();
  change("auto-upload-crm", true);
  byId("collect").click();
  await t.waitFor(() => assert.equal(byId("status").hasAttribute("data-error"), true));
  assert.match(byId("status").textContent, /采集完成，识别 3 位潜在用户。.*请先登录 ai-agent-node/u);
  assert.equal(byId("lead-list").children.length, 3);
  assert.match(byId("lead-list").textContent, /小乐/u);
  assert.equal(byId("lead-list").querySelector(".xhs-crm-badge"), null);

  mode = "empty";
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /没有可上传的有价值用户/u));
  assert.equal(byId("status").hasAttribute("data-error"), false);
  assert.equal(byId("lead-list").children.length, 3);
});

test("missing CRM URL reveals CRM config both on auto-upload toggle and on collection completion", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    storage,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    discoverLeads: async () => cloneReport({ ok: true, scannedNotes: 2, qualifiedNotes: 1, leads: [crmLeads[0]], warnings: [] }),
  });
  await open();
  assert.equal(byId("crm-config").hidden, true);
  change("auto-upload-crm", true);
  assert.equal(byId("crm-config").hidden, false);
  assert.equal(byId("crm-config-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(byId("status").textContent, "已开启采集后自动上传 CRM，请先填写并保存 ai-agent-node 地址。");
  assert.equal(byId("status").hasAttribute("data-error"), false);

  // Collapse config again, then collect without saving URL: auto-upload returns missing_base_url and reveals config.
  byId("crm-config-toggle").click();
  assert.equal(byId("crm-config").hidden, true);
  byId("collect").click();
  await t.waitFor(() => assert.equal(byId("crm-config").hidden, false));
  assert.equal(byId("crm-config-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(byId("status").hasAttribute("data-error"), true);
  assert.match(byId("status").textContent, /采集完成，识别 1 位潜在用户。.*未自动上传 CRM/u);
  assert.match(byId("lead-list").textContent, /小乐/u);
});

test("renders up to 3 classification .xhs-tag-badge pills per lead row with tags -> crmTags -> matchedTopic fallback", async t => {
  const { byId } = mount(t);
  const taggedLeads = [
    {
      userId: "u1", nickname: "标签满载", role: "commenter", tier: "high", intentScore: 92,
      tags: ["#AI工具", "独立开发", "ai工具", "热点选题", "第四个标签"],
      crmTags: ["不该覆盖"],
      matchedTopic: "不该回退",
    },
    {
      userId: "u2", nickname: "CRM标签", role: "author", tier: "medium", intentScore: 60,
      tags: [],
      crmTags: ["B2B", "获客"],
      matchedTopic: "话题兜底",
    },
    {
      userId: "u3", nickname: "话题回退", role: "commenter", tier: "watch", intentScore: 20,
      matchedTopic: "效率神器",
    },
    {
      userId: "u4", nickname: "无标签", role: "commenter", tier: "watch", intentScore: 10,
    },
  ];
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => ({ ok: true, scannedNotes: 4, qualifiedNotes: 2, leads: taggedLeads, warnings: [] }),
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
  });
  await open();
  const rows = [...byId("lead-list").children];
  assert.equal(rows.length, 4);
  const pillTexts = row => [...row.querySelectorAll(".xhs-badge.xhs-tag-badge")].map(node => node.textContent);
  assert.deepEqual(pillTexts(rows[0]), ["#AI工具", "#独立开发", "#热点选题"]);
  assert.deepEqual(pillTexts(rows[1]), ["#B2B", "#获客"]);
  assert.deepEqual(pillTexts(rows[2]), ["#效率神器"]);
  assert.deepEqual(pillTexts(rows[3]), []);
});

const panelRelease = {
  allowed: true,
  releaseId: "rel-panel-1",
  contentSha256: "a".repeat(64),
  version: "2026.12.11",
  release: { id: "rel-panel-1", contentSha256: "a".repeat(64), version: "2026.12.11" },
  payload: null,
  paramsCap: null,
};

function assertNoLeadPii(payload) {
  const blob = JSON.stringify(payload);
  for (const secret of ["小乐", "阿晨", "读者三", "同行号", "请问哪里买？想了解价格", "commentExcerpt", "nickname"]) {
    assert.equal(blob.includes(secret), false, secret);
  }
}

test("collection with auto CRM upload reports one sanitized run_ok", async t => {
  const { byId, change } = mount(t);
  const reports = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    ensureCrmPermission: async () => ({ ok: true }),
    prepareRemoteFlow: async () => panelRelease,
    reportRemoteEvent(event, info) { reports.push({ event, info }); },
    discoverLeads: async () => cloneReport({
      ok: true,
      scannedNotes: 4,
      qualifiedNotes: 2,
      keywords: ["AI工具"],
      warnings: [],
      leads: crmLeads.map((lead, index) => index === 0
        ? { ...lead, commentExcerpt: "请问哪里买？想了解价格" }
        : lead),
    }),
    uploadToCrm: async () => ({
      ok: true,
      created: 2,
      updated: 0,
      skipped: 0,
      syncedIndices: [0, 1],
      items: [
        { index: 0, crmLeadId: "crm-auto-0", action: "created" },
        { index: 1, crmLeadId: "crm-auto-1", action: "created" },
      ],
      baseUrl: "http://127.0.0.1:8811",
      crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
    }),
  });
  await open();
  change("auto-upload-crm", true);
  byId("collect").click();
  await t.waitFor(() => assert.equal(reports.length, 1));
  const [call] = reports;
  assert.equal(call.event, "run_ok");
  assert.deepEqual(Object.keys(call.info).sort(), ["contentSha256", "detail", "releaseId"]);
  assert.equal(call.info.releaseId, "rel-panel-1");
  assert.equal(call.info.contentSha256, "a".repeat(64));
  assert.equal(call.info.detail.trigger, "panel");
  assert.equal(call.info.detail.kind, "collection");
  assert.equal(call.info.detail.autoUploadCrm, true);
  assert.equal(call.info.detail.useModel, true);
  assert.equal(call.info.detail.crmUpload.ok, true);
  assert.equal(call.info.detail.crmUpload.created, 2);
  assertNoLeadPii(call.info);
  assert.match(byId("status").textContent, /已上传 2 位用户到 CRM/u);
  assert.equal(byId("status").hasAttribute("data-error"), false);
});

test("auto-upload CRM failure reports run_fail with requestId and shows it once in the status bar", async t => {
  const { byId, change } = mount(t);
  const reports = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    ensureCrmPermission: async () => ({ ok: true }),
    prepareRemoteFlow: async () => ({ ...panelRelease, releaseId: "rel-fail-1", contentSha256: "b".repeat(64) }),
    reportRemoteEvent(event, info) { reports.push({ event, ...info }); },
    discoverLeads: async () => cloneReport({
      ok: true,
      scannedNotes: 4,
      qualifiedNotes: 2,
      leads: crmLeads,
      warnings: [],
    }),
    uploadToCrm: async () => ({
      ok: false,
      code: "http_error",
      status: 500,
      requestId: "req-auto-42",
      message: "CRM 上传失败。",
      baseUrl: "http://127.0.0.1:8811",
      crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
    }),
  });
  await open();
  change("auto-upload-crm", true);
  byId("collect").click();
  await t.waitFor(() => assert.equal(reports.length, 1));
  assert.equal(reports[0].event, "run_fail");
  assert.equal(reports[0].releaseId, "rel-fail-1");
  assert.equal(reports[0].contentSha256, "b".repeat(64));
  assert.equal(reports[0].detail.trigger, "panel");
  assert.equal(reports[0].detail.kind, "collection");
  assert.equal(reports[0].detail.autoUploadCrm, true);
  assert.equal(reports[0].detail.crmUpload.ok, false);
  assert.equal(reports[0].detail.crmUpload.requestId, "req-auto-42");
  assert.equal(reports[0].detail.crmUpload.code, "http_error");
  assertNoLeadPii(reports[0]);
  await t.waitFor(() => assert.match(byId("status").textContent, /请求号 req-auto-42/u));
  assert.equal(byId("status").textContent.split("req-auto-42").length, 2);
  assert.equal(byId("status").hasAttribute("data-error"), true);
  assert.match(byId("lead-list").textContent, /小乐/u);
});

test("manual CRM upload failure reports run_fail with requestId, shows it, and ignores telemetry rejection", async t => {
  const { byId } = mount(t);
  const reports = [];
  const { open } = bindCrmPanel({
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    reportRemoteEvent(event, info) {
      reports.push({ event, ...info });
      return Promise.reject(new Error("telemetry down"));
    },
    uploadToCrm: async () => ({
      ok: false,
      code: "http_error",
      status: 502,
      requestId: "req-manual-9",
      message: "CRM 上传失败（HTTP 502）。",
      baseUrl: "http://127.0.0.1:8811",
      crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
    }),
  });
  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(reports.length, 1));
  assert.equal(reports[0].event, "run_fail");
  assert.equal(reports[0].detail.trigger, "panel");
  assert.equal(reports[0].detail.kind, "crm_upload");
  assert.equal(reports[0].detail.autoUploadCrm, false);
  assert.equal(reports[0].detail.useModel, false);
  assert.equal(reports[0].detail.crmUpload.ok, false);
  assert.equal(reports[0].detail.crmUpload.requestId, "req-manual-9");
  assert.equal(reports[0].detail.crmUpload.status, 502);
  assertNoLeadPii(reports[0]);
  await t.waitFor(() => assert.match(byId("status").textContent, /请求号 req-manual-9/u));
  assert.equal(byId("status").textContent.split("req-manual-9").length, 2);
  assert.equal(byId("status").hasAttribute("data-error"), true);
  await t.waitFor(() => assert.equal(byId("upload-crm").disabled, false));
  assert.match(byId("status").textContent, /CRM 上传失败（HTTP 502）/u);
});

test("does not duplicate a requestId the uploader already wrote into the CRM error", async t => {
  const { byId } = mount(t);
  const { open } = bindCrmPanel({
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    uploadToCrm: async () => ({
      ok: false,
      code: "http_error",
      requestId: "req-already",
      message: "网关拒绝（请求号 req-already）",
    }),
  });
  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /请求号 req-already/u));
  assert.equal(byId("status").textContent.split("req-already").length, 2);
  assert.equal(byId("status").textContent.includes("（请求号 req-already）（请求号 req-already）"), false);
});

test("pre-flight remote denial does not emit duplicate run_fail reports", async t => {
  const { byId } = mount(t);
  const reports = [];
  let discovered = 0;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => report,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    prepareRemoteFlow: async () => ({ allowed: false, code: "verify_fail", message: "远程规则校验失败，已停止本次操作。" }),
    reportRemoteEvent(event, info) { reports.push({ event, ...info }); },
    discoverLeads: async () => { discovered += 1; return report; },
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /远程规则校验失败/u));
  assert.equal(discovered, 0);

  byId("lead-select-0").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /远程规则校验失败/u));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 0);
});

test("a thrown collection emits one run_fail and an abort emits one run_ok", async t => {
  const { byId } = mount(t);
  const reports = [];
  let mode = "throw";
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    reportRemoteEvent(event, info) { reports.push({ event, ...info }); },
    discoverLeads: async () => {
      if (mode === "throw") throw Object.assign(new Error("discovery crashed"), { code: "discovery_crashed" });
      const error = new DOMException("Stopped", "AbortError");
      error.partialReport = { scannedNotes: 2, leads: [], crmUpload: { ok: false, code: "aborted", requestId: "req-abort" } };
      throw error;
    },
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.equal(reports.length, 1));
  assert.equal(reports[0].event, "run_fail");
  assert.equal(reports[0].detail.kind, "collection");
  assert.equal(reports[0].detail.trigger, "panel");
  assert.equal(reports[0].detail.errorCode, "discovery_crashed");
  assert.match(byId("status").textContent, /discovery crashed/u);
  assert.equal(byId("collect").disabled, false);

  mode = "abort";
  byId("collect").click();
  await t.waitFor(() => assert.equal(reports.length, 2));
  assert.equal(reports[1].event, "run_ok");
  assert.equal(reports[1].detail.aborted, true);
  assert.equal(reports[1].detail.scannedNotes, 2);
  assert.equal(reports[1].detail.crmUpload.requestId, "req-abort");
  assert.equal(reports.length, 2);
});

test("closing the panel dialog while collection or CRM upload finishes still emits telemetry once", async t => {
  const { byId } = mount(t);
  const reports = [];
  let finishCollect;
  let finishUpload;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => cloneReport(report),
    loadLedger: async () => createEmptyLedger(),
    loadGoal: async () => "",
    saveGoal: async () => "",
    loadCrmBaseUrl: async () => "http://127.0.0.1:8811",
    reportRemoteEvent(event, info) { reports.push({ event, ...info }); },
    discoverLeads: () => new Promise(resolve => { finishCollect = resolve; }),
    uploadToCrm: () => new Promise(resolve => { finishUpload = resolve; }),
  });

  await open();
  byId("collect").click();
  await t.waitFor(() => assert.equal(typeof finishCollect, "function"));
  byId("close").click();
  finishCollect(cloneReport({ ok: true, scannedNotes: 3, qualifiedNotes: 1, leads: [crmLeads[0]], warnings: [] }));
  await t.waitFor(() => assert.equal(reports.length, 1));
  assert.equal(reports[0].event, "run_ok");
  assert.equal(reports[0].detail.kind, "collection");
  assert.equal(reports[0].detail.scannedNotes, 3);

  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(typeof finishUpload, "function"));
  byId("close").click();
  finishUpload({
    ok: false,
    code: "http_error",
    status: 502,
    requestId: "req-closed-dialog",
    message: "网关超时",
  });
  await t.waitFor(() => assert.equal(reports.length, 2));
  assert.equal(reports[1].event, "run_fail");
  assert.equal(reports[1].detail.kind, "crm_upload");
  assert.equal(reports[1].detail.crmUpload.requestId, "req-closed-dialog");
});

const outcomeBase = "https://crm.example.test/node";
function outcomeReport() {
  const value = structuredClone(report);
  Object.assign(value.leads[0], {
    crmSyncedAt: "2026-06-01T12:00:00Z", crmBaseUrl: outcomeBase,
    crmLeadId: "02c27530-6255-4d73-8751-24da488ab080",
  });
  return value;
}

test("only verified live events on the selected imported lead sync, with a durable CRM-only retry", async t => {
  const { byId, change } = mount(t);
  let saved = outcomeReport();
  const requests = [];
  const attempts = [];
  const at = 1797214400789;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => structuredClone(saved), saveReport: async r => { saved = structuredClone(r); },
    loadLedger: async () => createEmptyLedger(), loadCrmBaseUrl: async () => outcomeBase,
    ensureCrmPermission: async () => ({ ok: true }),
    syncCrmOutcome: async request => {
      attempts.push(request);
      return { ok: attempts.length > 1 };
    },
    runOutreach: async request => {
      requests.push(request);
      const mode = request.config.executionMode;
      if (mode === "live_send") {
        const lead = request.leads[0];
        await request.onVerifiedSend({ lead: { ...lead, userId: "another" }, channel: "dm", at });
        await request.onVerifiedSend({ lead, channel: "comment_reply", at });
        try { await request.onVerifiedSend({ lead, channel: "dm", at }); } catch { /* 模拟运行层捕获回写失败 */ }
      }
      return { ok: true, mode, summary: { sent: Number(mode === "live_send") }, results: [] };
    },
  });
  await open();
  byId("lead-select-0").click();
  change("channel", "dm");
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /演练计划/u));
  byId("real-send-toggle").click();
  byId("live-confirm").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /预填回执/u));
  assert.deepEqual(requests.map(r => r.onVerifiedSend), [undefined, undefined]);
  assert.equal(attempts.length, 0);
  change("exec-mode", "live_send");
  byId("live-confirm").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /已发送 1 条/u));
  const event = { type: "sent", channel: "dm", at };
  assert.deepEqual(saved.leads[0].crmPendingOutcomes, [event]);
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].lead, { crmBaseUrl: outcomeBase, userId: leads[0].userId, crmLeadId: saved.leads[0].crmLeadId });
  assert.equal(saved.leads[1].crmLastSentAt, undefined);
  byId("close").click();
  await open();
  assert.match(byId("lead-list").textContent, /已发送 · CRM 待同步/u);
  byId("crm-retry-0").click();
  await t.waitFor(() => assert.match(byId("lead-list").textContent, /已发送 · CRM 已同步/u));
  assert.equal(requests.length, 3);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].outcome, event);
  assert.equal(saved.leads[0].crmLastSentAt, at);
  assert.equal(byId("crm-retry-0"), null);
});

test("marking a contact requires confirmation, works on previous imports and has no browser or outreach side effects", async t => {
  const { byId } = mount(t);
  let saved = outcomeReport();
  delete saved.leads[0].crmBaseUrl; // 旧版手动上传回执
  let accept = false;
  const attempts = [];
  const fail = () => assert.fail("no website calls");
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: fail, runOutreach: fail, loadReport: async () => structuredClone(saved),
    saveReport: async r => { saved = structuredClone(r); }, loadCrmBaseUrl: async () => outcomeBase,
    ensureCrmPermission: async () => ({ ok: true }), confirmContact: name => name === leads[0].nickname && accept,
    syncCrmOutcome: async request => { attempts.push(request); return { ok: true }; },
  });
  await open();
  assert.equal(byId("crm-contact-1"), null);
  byId("crm-contact-0").click();
  assert.equal(attempts.length, 0);
  accept = true;
  byId("crm-contact-0").click();
  await t.waitFor(() => assert.match(byId("lead-list").textContent, /已留资 · CRM 已同步/u));
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].outcome, { type: "contact_provided", at: saved.leads[0].crmContactProvidedAt });
  assert.equal(saved.leads[0].crmBaseUrl, outcomeBase);
  assert.equal(saved.leads[0].crmLastSentAt, undefined);
  assert.equal(byId("crm-contact-0"), null);
  assert.equal(byId("lead-select-0").checked, false);
});

test("a changed gateway or rejected host permission retains the original event without writing", async t => {
  const { byId } = mount(t);
  let saved = outcomeReport();
  let baseUrl = outcomeBase;
  const syncCrmOutcome = t.mock.fn();
  const ensureCrmPermission = t.mock.fn(async () => ({ ok: false }));
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => structuredClone(saved), saveReport: async r => { saved = structuredClone(r); },
    loadCrmBaseUrl: async () => baseUrl, confirmContact: () => true, syncCrmOutcome, ensureCrmPermission,
  });
  await open();
  baseUrl = "https://elsewhere.test";
  byId("crm-contact-0").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /切回原网关/u));
  assert.equal(ensureCrmPermission.mock.callCount(), 0);
  const original = saved.leads[0].crmPendingOutcomes;
  baseUrl = outcomeBase;
  byId("crm-retry-0").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /访问权限/u));
  assert.equal(ensureCrmPermission.mock.callCount(), 1);
  assert.deepEqual(saved.leads[0].crmPendingOutcomes, original);
  assert.equal(syncCrmOutcome.mock.callCount(), 0);
});

test("a denied remote decision replaces a stale draft next to the outreach control", async t => {
  const { byId } = mount(t);
  const runOutreach = t.mock.fn();
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => outcomeReport(), runOutreach,
    prepareRemoteFlow: async () => ({ allowed: false, message: "请重新登录网关。" }),
  });
  await open();
  byId("lead-select-0").click();
  byId("outreach-preview").textContent = "过期草稿";
  byId("run-outreach").click();
  await t.waitFor(() => assert.equal(byId("outreach-preview").textContent, "请重新登录网关。"));
  assert.equal(byId("outreach-preview").hidden, false);
  assert.equal(runOutreach.mock.callCount(), 0);
});

async function draftPanel(t, prepareRemoteFlow) {
  const { byId, change } = mount(t);
  const getTargetTab = t.mock.fn(async () => tab);
  const drafts = [];
  const open = bindXiaohongshuLeadPanel({
    prepareRemoteFlow, getTargetTab, loadReport: async () => outcomeReport(),
    loadLedger: async () => createEmptyLedger(),
    runOutreach: async request => {
      if (!request.confirmedDmDraft) return runXhsOutreach(request);
      drafts.push(request);
      return {
        ok: true, mode: "prefill_only", summary: { prefilled: 1, sent: 0 },
        results: [{ ...request.confirmedDmDraft, status: "prefilled", unchanged: true }],
      };
    },
  });
  await open();
  change("channel", "dm");
  byId("lead-select-0").click();
  change("templates", "你好 {nickname}，方便交流一下{topic}吗？", "input");
  const plan = async () => {
    byId("run-outreach").click();
    await Promise.resolve(); // 让本地模式的 consultRemote 进入本次演练，避免命中上次回执。
    await t.waitFor(() => {
      assert.match(byId("outreach-preview").textContent, /演练计划/u);
      assert.equal(byId("run-outreach").disabled, false);
    });
    return byId("fill-dm-draft");
  };
  return { byId, change, open, plan, drafts, getTargetTab };
}

test("single DM preview confirms one exact draft, never enables send or a CRM callback", async t => {
  const gate = t.mock.fn(async () => ({ allowed: true, mode: "local" }));
  const { plan, byId, drafts, getTargetTab } = await draftPanel(t, gate);
  const button = await plan();
  assert.equal(button.textContent, "打开私信并填入草稿");
  assert.equal(getTargetTab.mock.callCount(), 0);
  button.click();
  button.click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /保留原文.*未发送/u));
  assert.deepEqual(gate.mock.calls.map(c => c.arguments[0]), [{ requireWrite: false }, { requireWrite: true }]);
  assert.equal(byId("real-send-toggle").checked, false);
  assert.equal(byId("fill-dm-draft"), null);
  assert.equal(drafts.length, 1);
  const [req] = drafts;
  assert.deepEqual(req.confirmedDmDraft, { nickname: "小乐", userId: "high1234", message: "你好 小乐，方便交流一下AI工具吗？" });
  assert.equal(req.config.executionMode, "dry_run");
  assert.equal(req.config.realSendEnabled, false);
  assert.equal(req.confirmLiveSend, undefined);
  assert.equal(req.onVerifiedSend, undefined);
});

test("draft action is invalidated on changes, never offered for comments or multiple leads", async t => {
  const { plan, byId, change, open, getTargetTab } = await draftPanel(t);
  const old = await plan();
  byId("lead-select-1").click();
  assert.equal(byId("fill-dm-draft"), null);
  assert.equal(await plan(), null);
  byId("lead-select-0").click();
  assert.ok(await plan());
  change("templates", "请问目前遇到了什么问题？", "input");
  assert.equal(byId("fill-dm-draft"), null);
  assert.ok(await plan());
  change("policy-tier", "pro");
  assert.equal(byId("fill-dm-draft"), null);
  change("channel", "comment_reply");
  assert.equal(await plan(), null);
  change("channel", "dm");
  const next = await plan();
  byId("close").click();
  await open();
  old.click();
  next.click();
  assert.equal(byId("fill-dm-draft"), null);
  assert.equal(getTargetTab.mock.callCount(), 0);
});

const dmRelease = {
  mode: "remote", allowed: true, releaseId: 4, scopeRevision: 2, contentSha256: "a".repeat(64),
  degradedOffline: false, paramsCap: { allowLiveSend: false, maxPerRun: 5 },
};

test("draft rechecks a fresh online write grant and unchanged rules before accessing a tab", async t => {
  let grant;
  const { plan, byId, getTargetTab, drafts } = await draftPanel(t, async options =>
    options.requireWrite ? grant : dmRelease);
  for (const changed of [
    { allowed: false }, { mode: "local" }, { degradedOffline: true }, { scopeRevision: 3 },
    { paramsCap: { maxPerRun: 0 } }, { paramsCap: { maxPerRun: 3, max_per_run: -1 } },
    { paramsCap: { maxPerRun: "1" } }, { contentSha256: "b".repeat(64) }, { releaseId: 5 },
    { payload: { copy: { templates: ["新话术，需要重新核对。"] } } },
  ]) {
    grant = { ...dmRelease, ...changed };
    (await plan()).click();
    await t.waitFor(() => assert.equal(byId("status").hasAttribute("data-error"), true));
    assert.match(byId("outreach-preview").textContent, /未获准|单次额度无效|重新演练/u);
    assert.equal(getTargetTab.mock.callCount(), 0);
  }
  grant = dmRelease;
  (await plan()).click();
  await t.waitFor(() => assert.equal(drafts.length, 1));
  assert.equal(drafts[0].config.maxPerRun, 1);
  assert.equal(drafts[0].config.realSendEnabled, false);
});

test("stopping during grant verification cannot open a DM or write a stale draft", async t => {
  const pending = Promise.withResolvers();
  const { byId, plan, getTargetTab } = await draftPanel(t, async options => options.requireWrite ? pending.promise : dmRelease);
  (await plan()).click();
  assert.equal(byId("stop-outreach").hidden, false);
  byId("stop-outreach").click();
  pending.resolve(dmRelease);
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /已停止/u));
  assert.equal(getTargetTab.mock.callCount(), 0);
});

test("single DM uses the matching note and current goal once, with separate internal reasoning and public advice", async t => {
  const { byId, change } = mount(t);
  const saved = outcomeReport();
  saved.marketingGoal = "旧的目标";
  saved.details = [
    { noteId: "unrelated", content: "其他用户的笔记" },
    { noteId: "note1234", content: "用三种工具处理同一组商品图" },
  ];
  Object.assign(saved.leads[0], {
    aiAnalyzed: true, matchReason: "旧目标的内部评分", suggestedAngle: "从前的推荐",
  });
  const goal = "向电商运营推荐星图的批量裁图功能，排除同行";
  const suggestDmAdvice = t.mock.fn(async () => ({
    advice: "可以先用星图的批量裁图功能处理同一批图，算算每张图的成本。",
    question: "你一个月大概要处理多少张图？",
  }));
  const writes = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab, loadLedger: async () => createEmptyLedger(),
    loadReport: async () => saved, suggestDmAdvice,
    runOutreach: async request => {
      if (!request.confirmedDmDraft) return runXhsOutreach(request);
      writes.push(request);
      return { ok: true, mode: "prefill_only", results: [{ status: "prefilled", message: request.confirmedDmDraft.message }] };
    },
  });
  await open();
  byId("lead-select-0").click();
  change("channel", "dm");
  change("marketing-goal", goal, "input");
  byId("run-outreach").click();
  await t.waitFor(() => assert.ok(byId("fill-dm-draft")));
  const input = suggestDmAdvice.mock.calls[0].arguments[0];
  assert.equal(input.marketingGoal, goal);
  assert.equal(input.content, saved.details[1].content);
  assert.equal(input.excerpt, saved.leads[0].commentExcerpt);
  for (const key of ["userId", "nickname", "crmLeadId", "sourceNoteUrl", "lead"]) assert.equal(key in input, false);
  const preview = byId("outreach-preview");
  assert.match(preview.textContent, /原帖.*AI 工具清单.*留言.*价格.*联系理由.*询价/u);
  const message = preview.querySelector(".xhs-dm-text").textContent;
  assert.match(message, /《AI 工具清单》.*价格.*星图.*成本.*多少张图？$/u);
  assert.doesNotMatch(preview.textContent, /旧目标|从前的推荐|其他用户的笔记|排除同行/u);
  byId("fill-dm-draft").click();
  await t.waitFor(() => assert.equal(writes.length, 1));
  assert.equal(suggestDmAdvice.mock.callCount(), 1);
  assert.equal(writes[0].confirmedDmDraft.message, message);
  assert.deepEqual(writes[0].config.templates, [message]);
  assert.equal(writes[0].config.realSendEnabled, false);
});

test("author drafts avoid attributing a comment, ignore unsafe text, and invalidate on goal or model changes", async t => {
  const { byId, change } = mount(t);
  const saved = outcomeReport();
  Object.assign(saved.leads[1], { sourceNoteTitle: "电商新手怎么上架", commentExcerpt: "微信联系" });
  const suggestDmAdvice = t.mock.fn(async () => null);
  await bindXiaohongshuLeadPanel({
    loadReport: async () => saved, loadLedger: async () => createEmptyLedger(), suggestDmAdvice,
  })();
  change("channel", "dm");
  byId("lead-select-1").click();
  const plan = async () => {
    byId("run-outreach").click();
    await t.waitFor(() => assert.ok(byId("fill-dm-draft")));
    return byId("outreach-preview");
  };
  const preview = await plan();
  assert.match(preview.textContent, /读了你写的《电商新手怎么上架》/u);
  assert.doesNotMatch(preview.textContent, /微信|留言|javascript:/u);
  assert.equal(preview.querySelector("a"), null);
  change("marketing-goal", "新目标", "input");
  assert.equal(byId("fill-dm-draft"), null);
  await plan();
  change("use-model", false);
  assert.equal(byId("fill-dm-draft"), null);
  await plan();
  assert.equal(suggestDmAdvice.mock.callCount(), 2);
  byId("lead-select-1").click();
  byId("lead-select-2").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.match(preview.textContent, /缺少可引用的原帖/u));
  assert.equal(byId("fill-dm-draft"), null);
});

test("switching from Lead A to Lead B after prefill receipt immediately clears Lead A preview and refreshes for Lead B with zero real sends", async t => {
  const { byId, change } = mount(t);
  const saved = outcomeReport();
  Object.assign(saved.leads[0], {
    sourceNoteTitle: "跨境广告CPC避坑",
    commentExcerpt: "请问投放广告CPC太高了，这套排查方法多少钱？",
    aiAnalyzed: true,
    matchReason: "LeadA专属理由：询价与广告投放",
  });
  Object.assign(saved.leads[1], {
    sourceNoteTitle: "新手多SKU上架流程整理",
    commentExcerpt: "每次手动整理SKU和主图太慢了，求教上架步骤",
    aiAnalyzed: true,
    matchReason: "LeadB专属理由：作者需要多SKU上架提效",
  });
  let realSends = 0;
  let prefillCalls = 0;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => saved,
    loadLedger: async () => createEmptyLedger(),
    suggestDmAdvice: async ({ title }) => title.includes("广告")
      ? { advice: "可以先把高点击无转化的词单独拆出来复盘。", question: "目前主要是单次点击偏贵吗？" }
      : { advice: "可以先拿一个多规格商品把标题和SKU分列整理。", question: "你更耗时的是整理素材还是填表？" },
    runOutreach: async request => {
      if (request.config?.realSendEnabled || request.config?.executionMode === "live_send") realSends += 1;
      if (!request.confirmedDmDraft) return runXhsOutreach(request);
      prefillCalls += 1;
      return {
        ok: true, mode: "prefill_only", summary: { prefilled: 1, sent: 0 },
        results: [{ ...request.confirmedDmDraft, status: "prefilled", unchanged: false }],
      };
    },
  });
  await open();
  change("channel", "dm");
  byId("lead-select-0").click();
  byId("run-outreach").click();
  await t.waitFor(() => assert.ok(byId("fill-dm-draft")));
  assert.match(byId("outreach-preview").textContent, /跨境广告CPC避坑.*单次点击偏贵吗/u);
  byId("fill-dm-draft").click();
  await t.waitFor(() => assert.match(byId("outreach-preview").textContent, /预填回执.*草稿已预填至小红书私信，未发送/u));
  assert.equal(byId("fill-dm-draft"), null);

  // Switching away from Lead A to Lead B must immediately invalidate Lead A's prefill receipt, copy, and reason.
  byId("lead-select-0").click();
  assert.equal(byId("outreach-preview").hidden, true);
  assert.equal(byId("outreach-preview").textContent, "");
  byId("lead-select-1").click();
  assert.equal(byId("outreach-preview").hidden, true);
  assert.doesNotMatch(byId("outreach-preview").textContent, /跨境广告CPC避坑|LeadA专属理由|单次点击偏贵/u);

  byId("run-outreach").click();
  await t.waitFor(() => assert.ok(byId("fill-dm-draft")));
  const leadBText = byId("outreach-preview").textContent;
  assert.match(leadBText, /新手多SKU上架流程整理.*整理素材还是填表/u);
  assert.doesNotMatch(leadBText, /跨境广告CPC避坑|LeadA专属理由|单次点击偏贵/u);
  assert.equal(prefillCalls, 1);
  assert.equal(realSends, 0);
});
