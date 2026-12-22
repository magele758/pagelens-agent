import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { bindXiaohongshuLeadPanel, XHS_FILTER_PREFS_KEY } from "../panel.js";
import { XHS_KEYWORDS_KEY, XHS_LAST_REPORT_KEY, XHS_MARKETING_GOAL_KEY } from "../runtime.js";
import { XHS_CRM_BASE_URL_KEY, XHS_CRM_PREFS_KEY } from "../crm-upload.js";
import { XHS_MODEL_PREF_KEY } from "../ai-analyzer.js";
import { recordXhsNotesToLedger, XHS_DEDUP_PREF_KEY } from "../note-ledger.js";
import { DEFAULT_EXCLUDE_KEYWORDS, DEFAULT_INTENT_KEYWORDS } from "../scoring.js";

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
    loadCrmPrefs: async () => ({ autoUploadCrm: false }),
    collectTopics: async request => {
      assert.deepEqual(request.tab, tab);
      return { ok: true, hotTopics: [{ topic: "独立开发", count: 5 }] };
    },
    discoverLeads: async request => {
      discovery.push(request);
      request.onProgress({ message: "正在读取来源笔记" });
      return cloneReport(report);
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
  assert.equal(byId("max-scroll-rounds").valueAsNumber, 3);
  assert.equal(byId("max-comments").valueAsNumber, 40);
  assert.equal(byId("include-authors").checked, true);
  assert.equal(byId("close-created-tab").checked, true);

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
  const [{ keywords, criteria, sort, closeCreatedTab }] = discovery;
  assert.deepEqual(keywords, ["AI工具", "效率神器", "独立开发"]);
  assert.equal(sort, "hot");
  assert.equal(closeCreatedTab, true);
  assert.deepEqual(criteria, {
    minLikes: 50, minComments: 3, maxNotes: 8, maxScrollRounds: 3, maxComments: 40,
    includeAuthors: true, intentKeywords: ["请问", "价格"], maxLeadAgeDays: 0, excludeKeywords: [],
  });
  assert.match(byId("summary").textContent, /扫描 11 篇 · 入选 2 篇/u);
  assert.match(byId("lead-list").textContent, /阿晨.*作者.*中意向 · 48 分/u);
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

test("restores the last report offline with discovery and CRM controls", async t => {
  const { byId } = mount(t);
  const getTargetTab = t.mock.fn();
  const downloadText = t.mock.fn();
  const storage = {
    get: t.mock.fn(async key => key === XHS_LAST_REPORT_KEY ? { [key]: report } : {}),
    set: t.mock.fn(),
  };
  const open = bindXiaohongshuLeadPanel({ getTargetTab, downloadText, storage, isAgentBusy: () => true });

  await open();

  assert.match(byId("lead-list").textContent, /高意向 · 82 分/u);
  byId("export-json").click();
  assert.equal(downloadText.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(downloadText.mock.calls[0].arguments[1]), report);
  assert.equal(byId("upload-crm").disabled, false);
  for (const id of ["run-outreach", "fill-dm-draft", "real-send-toggle", "outreach-preview", "quota-status"]) {
    assert.equal(byId(id), null, id);
  }
  const storageKeys = storage.get.mock.calls.map(call => call.arguments[0]);
  assert.ok(storageKeys.includes(XHS_LAST_REPORT_KEY));
  assert.ok(!storageKeys.includes("pagelens.xhs.outreachLedger.v1"));
  assert.equal(storage.set.mock.callCount(), 0);
  assert.equal(getTargetTab.mock.callCount(), 0);
});

test("stopping a collection aborts it and presents its partial report", async t => {
  const { byId } = mount(t);
  let signal;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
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

const aiLeads = [
  {
    userId: "ai-high1", nickname: "小米", role: "commenter", tier: "high", intentScore: 90, aiAnalyzed: true,
    buyerStage: "比价阶段", painPoint: "投放成本高", matchReason: "正在比较获客工具", suggestedAngle: "了解不同方案的试用成本",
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
    loadReport: async () => null,
    discoverLeads: async request => { requests.push(request); return cloneReport(report); },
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
  assert.deepEqual(
    Object.keys(request.criteria).sort(),
    ["excludeKeywords", "includeAuthors", "intentKeywords", "maxComments", "maxLeadAgeDays", "maxNotes", "maxScrollRounds",
      "minComments", "minLikes"],
  );
  await t.waitFor(() => assert.equal(storage.data[XHS_MARKETING_GOAL_KEY], "最终目标"));
});

test("falls back to the saved report goal and tolerates goal storage write failures", async t => {
  const { byId } = mount(t);
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab, loadReport: async () => aiReport,
    loadGoal: async () => "", saveGoal: async () => { throw new Error("quota"); },
    loadCrmPrefs: async () => ({ autoUploadCrm: false }),
    discoverLeads: async request => { requests.push(request); return cloneReport(report); },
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
    loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "",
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
    loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "",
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
    loadReport: async () => aiReport, loadGoal: async () => "", saveGoal: async () => "",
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
  assert.match(first.textContent, /建议切入　了解不同方案的试用成本/u);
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
    loadReport: async () => report, loadGoal: async () => "", saveGoal: async () => "",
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
    loadReport: async () => report, loadGoal: async () => "旧目标", saveGoal: async () => "",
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
    loadGoal: async () => "", saveGoal: async () => "",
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
      identity: { tenantId: "demo-tenant", userId: "1000000000000004321", identify: "1", edition: "0" },
      crmUrl: "http://127.0.0.1:8811/ai-agent-web/crm",
      baseUrl: "http://127.0.0.1:8811",
    }),
  });
  await open();
  byId("upload-crm").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /已上传 2 位用户到 CRM/u));
  assert.match(byId("status").textContent, /CRM 账号：demo-tenant · …4321（企业）/u);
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
        crmUrl: "https://10.0.0.8:8811/ai-agent-web/crm",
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

  byId("crm-base-url").value = "https://10.0.0.8:8811";
  byId("crm-save-url").click();
  await t.waitFor(() => assert.equal(byId("open-crm").hidden, false));
  assert.equal(byId("open-crm").href, "https://10.0.0.8:8811/ai-agent-web/crm");
  assert.equal(storage.data[XHS_CRM_BASE_URL_KEY], "https://10.0.0.8:8811");
  assert.match(byId("status").textContent, /已保存 CRM 地址 https:\/\/10\.0\.0\.8:8811/u);
  byId("upload-crm").click();
  await t.waitFor(() => assert.equal(byId("lead-list").querySelector(".xhs-crm-badge")?.textContent, "已入 CRM"));
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].baseUrl, "https://10.0.0.8:8811");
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
    loadGoal: async () => "",
    saveGoal: async () => "",
  });
  await open();
  assert.equal(byId("auto-tag-keywords").checked, true);
  assert.equal(byId("auto-upload-crm").checked, true);

  change("category-tags", "已有标签, AI工具", "input");
  change("keywords", "#AI工具\n独立开发，效率神器", "input");
  byId("tags-from-keywords").click();

  assert.equal(byId("category-tags").value, "已有标签, AI工具, 独立开发, 效率神器");
  assert.equal(document.activeElement, byId("category-tags"));
  await t.waitFor(() => assert.deepEqual(storage.data[XHS_CRM_PREFS_KEY], {
    categoryTags: ["已有标签", "AI工具", "独立开发", "效率神器"],
    autoTagKeywords: true,
    autoUploadCrm: true,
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
  assert.equal(Object.hasOwn(uploads[0], "ledger"), false);
  await t.waitFor(() => assert.match(byId("status").textContent, /已上传 2 位用户到 CRM（新增 2 · 更新 0），标签：AI工具、独立开发/u));
  assert.deepEqual(storage.data[XHS_CRM_PREFS_KEY], {
    categoryTags: ["AI工具", "独立开发"],
    autoTagKeywords: false,
    autoUploadCrm: true,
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
  assert.equal(byId("auto-upload-crm").checked, true);
  assert.deepEqual(events, [], "opening with default auto-upload must not trigger permission prompt");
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
  assert.equal(discoveryRequests[0].allowBackendDedupWrite, true);
  assert.equal(discoveryRequests[0].crm.baseUrl, "http://127.0.0.1:8811");
  assert.equal(discoveryRequests[0].crm.resolveIdentity, true);
  assert.equal(typeof discoveryRequests[0].crm.uploadFn, "function");

  assert.equal(uploadRequests.length, 1);
  assert.deepEqual(uploadRequests[0].categoryTags, ["AI工具", "热点选题"]);
  assert.equal(uploadRequests[0].autoTagKeywords, true);
  assert.equal(uploadRequests[0].baseUrl, "http://127.0.0.1:8811");
  assert.equal(uploadRequests[0].resolveIdentity, true);
  assert.equal(Object.hasOwn(uploadRequests[0], "ledger"), false);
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

test("remote denial prevents collection and leaves telemetry to the preflight check", async t => {
  const { byId } = mount(t);
  const reports = [];
  const getTargetTab = t.mock.fn(async () => tab);
  const discoverLeads = t.mock.fn(async () => report);
  const prepareRemoteFlow = t.mock.fn(async () => ({
    allowed: false, code: "verify_fail", message: "远程规则校验失败，已停止本次操作。",
  }));
  const open = bindXiaohongshuLeadPanel({
    getTargetTab,
    loadReport: async () => report,
    prepareRemoteFlow,
    reportRemoteEvent(event, info) { reports.push({ event, ...info }); },
    discoverLeads,
  });
  await open();
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /远程规则校验失败/u));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prepareRemoteFlow.mock.calls.map(call => call.arguments), [[{ requireWrite: false }]]);
  assert.equal(getTargetTab.mock.callCount(), 0);
  assert.equal(discoverLeads.mock.callCount(), 0);
  assert.equal(reports.length, 0);
  assert.equal(byId("status").hasAttribute("data-error"), true);
  assert.match(byId("lead-list").textContent, /小乐/u);
});

test("a thrown collection emits one run_fail and an abort emits one run_ok", async t => {
  const { byId } = mount(t);
  const reports = [];
  let mode = "throw";
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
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

test("retains a failed contact sync across reopen and retries the original CRM event", async t => {
  const { byId } = mount(t);
  let saved = outcomeReport();
  const getTargetTab = t.mock.fn();
  const confirmContact = t.mock.fn(() => true);
  const attempts = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab, confirmContact,
    loadReport: async () => structuredClone(saved),
    saveReport: async value => { saved = structuredClone(value); },
    loadCrmBaseUrl: async () => outcomeBase,
    ensureCrmPermission: async () => ({ ok: true }),
    syncCrmOutcome: async ({ outcome, lead }) => {
      attempts.push({ outcome, lead, pending: saved.leads[0].crmPendingOutcomes });
      return attempts.length === 1 ? { ok: false, error: "CRM 不可用" } : { ok: true };
    },
  });
  await open();
  byId("crm-contact-0").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /CRM 不可用/u));

  const [event] = saved.leads[0].crmPendingOutcomes;
  assert.equal(event.type, "contact_provided");
  assert.ok(Number.isFinite(event.at));
  assert.equal(saved.leads[0].crmContactProvidedAt, undefined);
  byId("close").click();
  await open();
  assert.match(byId("lead-list").textContent, /已留资 · CRM 待同步/u);

  byId("crm-retry-0").click();
  await t.waitFor(() => assert.match(byId("lead-list").textContent, /已留资 · CRM 已同步/u));

  const expectedAttempt = {
    outcome: event,
    lead: { userId: saved.leads[0].userId, crmLeadId: saved.leads[0].crmLeadId, crmBaseUrl: outcomeBase },
    pending: [event],
  };
  assert.deepEqual(attempts, [expectedAttempt, expectedAttempt]);
  assert.equal(saved.leads[0].crmContactProvidedAt, event.at);
  assert.deepEqual(saved.leads[0].crmPendingOutcomes, []);
  assert.equal(byId("crm-retry-0"), null);
  assert.equal(confirmContact.mock.callCount(), 1);
  assert.equal(getTargetTab.mock.callCount(), 0);
});

test("marks contacts on previous imports after confirmation without accessing the browser", async t => {
  const { byId } = mount(t);
  let saved = outcomeReport();
  delete saved.leads[0].crmBaseUrl; // 旧版手动上传回执
  let accept = false;
  const attempts = [];
  const fail = () => assert.fail("no website calls");
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: fail, loadReport: async () => structuredClone(saved),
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

test("legacy sent CRM outcomes never render or block retrying a queued contact_provided confirmation", async t => {
  const { byId } = mount(t);
  let saved = outcomeReport();
  saved.leads[0].crmLastSentAt = 1700000000000;
  saved.leads[0].crmPendingOutcomes = [
    { type: "sent", channel: "dm", at: 1700000000001 },
    { type: "contact_provided", at: 1700000000002 },
  ];
  const attempts = [];
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => structuredClone(saved),
    saveReport: async r => { saved = structuredClone(r); },
    loadCrmBaseUrl: async () => outcomeBase,
    ensureCrmPermission: async () => ({ ok: true }),
    syncCrmOutcome: async request => {
      attempts.push(request.outcome);
      if (request.outcome.type !== "contact_provided") {
        return { ok: false, code: "invalid_outcome", error: "仅支持同步已确认留资的线索。" };
      }
      return { ok: true, type: "contact_provided", stage: "new", alreadySynced: false };
    },
  });
  await open();
  assert.doesNotMatch(byId("lead-list").textContent, /已发送/u);
  assert.match(byId("lead-list").textContent, /已留资 · CRM 待同步/u);
  assert.ok(byId("crm-retry-0"));

  byId("crm-retry-0").click();
  await t.waitFor(() => assert.match(byId("lead-list").textContent, /已留资 · CRM 已同步/u));
  assert.deepEqual(attempts, [{ type: "contact_provided", at: 1700000000002 }]);
  assert.equal(saved.leads[0].crmContactProvidedAt, 1700000000002);
  assert.deepEqual(saved.leads[0].crmPendingOutcomes, []);
  assert.equal(byId("crm-retry-0"), null);
});

const botGateway = {
  baseUrl: "https://gw.example/node", enabled: true, industryCode: "6", deviceId: "device-1",
  identity: { tenantId: "shop", userId: "9990001", identify: "1", edition: "0-6" },
};

test("restores actual report search terms, keeps draft changes, and separates CRM controls offline", async t => {
  const { byId, change } = mount(t);
  let resolveSecond;
  let first = true;
  const saved = { ...aiReport, keywords: ["AI工具", "独立开发", "AI工具"] };
  const open = bindXiaohongshuLeadPanel({
    loadReport: () => first ? saved : new Promise(resolve => { resolveSecond = resolve; }),
  });
  await open();
  assert.equal(byId("keywords").value, "AI工具\n独立开发");
  assert.equal(byId("marketing-goal").value, saved.marketingGoal);
  assert.match(byId("report-criteria").textContent, /卖获客 SaaS.*AI工具、独立开发/su);
  assert.equal(byId("auto-upload-crm").disabled, false);
  assert.equal(byId("auto-upload-crm").checked, true);
  assert.equal(byId("bot-auto-upload-crm").disabled, true);
  assert.equal(byId("bot-auto-upload-crm").checked, true);
  assert.equal(byId("bot-upload-tier").disabled, true);
  assert.equal(byId("bot-upload-tier").value, "high_medium");
  assert.equal(byId("save-bot-settings").disabled, true);
  change("marketing-goal", "询价的中小商家", "input");
  byId("close").click();
  first = false;
  const opening = open();
  await t.waitFor(() => assert.ok(resolveSecond));
  change("keywords", "正在编辑", "input");
  resolveSecond({ ...saved, keywords: ["新报告"] });
  await opening;
  assert.equal(byId("keywords").value, "正在编辑");
  assert.equal(byId("marketing-goal").value, "询价的中小商家");
  assert.match(byId("report-criteria").textContent, /实际搜索词　新报告/u);
});

test("Bot uploads default on per account, require a model, allow saving without goal, and can be revoked without saving other edits", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage({ [XHS_CRM_PREFS_KEY]: { autoUploadCrm: true } });
  const { open } = bindCrmPanel({
    storage, getCrmGatewayStatus: async () => botGateway,
    loadReport: async () => ({ ...report, keywords: ["旧词"] }),
  });
  await open();
  const save = byId("save-bot-settings");
  const auto = byId("bot-auto-upload-crm");
  const status = byId("bot-settings-status");
  const key = () => Object.keys(storage.data).find(k => k.startsWith("pagelens.xhs.bot."));
  assert.equal(byId("auto-upload-crm").checked, true);
  assert.equal(auto.checked, true);
  assert.equal(auto.disabled, false);
  assert.equal(byId("bot-upload-tier").value, "high_medium");
  assert.equal(byId("bot-upload-tier").disabled, false);
  assert.match(status.textContent, /默认已开启 AI 意图分级与同账号 CRM 自动上传（高\/中意向）/u);
  assert.match(byId("target-hint").textContent, /客户画像/u);
  change("use-model", false);
  save.click();
  assert.match(status.textContent, /启用模型分析/u);
  assert.equal(key(), undefined);
  change("use-model", true);
  // Saving without a marketingGoal is allowed when useModel is enabled.
  save.click();
  await t.waitFor(() => assert.match(status.textContent, /已保存.*0-6.*高、中意向/u));
  assert.equal(storage.data[key()].marketingGoal, "");
  assert.equal(storage.data[key()].autoUploadCrm, true);
  assert.equal(storage.data[key()].autoUploadTier, "high_medium");
  change("marketing-goal", "跨境商家，有选品软件采购意向");
  change("keywords", "", "input");
  assert.match(byId("target-hint").textContent, /按目标/u);
  change("bot-upload-tier", "high_medium");
  save.click();
  await t.waitFor(() => assert.match(status.textContent, /已保存.*0-6.*高、中意向/u));
  assert.deepEqual(storage.data[key()], {
    version: 1, marketingGoal: "跨境商家，有选品软件采购意向",
    keywords: [], useModel: true, autoUploadCrm: true, autoUploadTier: "high_medium",
    intentKeywords: [...DEFAULT_INTENT_KEYWORDS], excludeKeywords: [], timeRange: "half_year", maxLeadAgeDays: 0,
  });
  byId("close").click();
  await open();
  assert.equal(auto.checked, true);
  assert.equal(byId("bot-upload-tier").value, "high_medium");
  assert.equal(byId("keywords").value, "", "an intentionally blank Bot query must not borrow the last report");
  assert.match(byId("report-criteria").textContent, /旧词/u);
  change("keywords", "编辑中", "input");
  auto.click();
  await t.waitFor(() => assert.equal(storage.data[key()].autoUploadCrm, false));
  assert.deepEqual(storage.data[key()].keywords, []);
  assert.equal(storage.data[XHS_CRM_PREFS_KEY].autoUploadCrm, true);
});

test("rejects changed workspace and failed storage writes without claiming Bot upload state changed", async t => {
  const { byId, change } = mount(t);
  let active = botGateway;
  const storage = memoryStorage();
  const { open } = bindCrmPanel({ storage, getCrmGatewayStatus: async () => active });
  await open();
  const save = byId("save-bot-settings");
  const status = byId("bot-settings-status");
  // First opt out so we can verify failed re-enable never claims Bot upload is on.
  byId("bot-auto-upload-crm").click();
  await t.waitFor(() => assert.match(status.textContent, /已关闭 Bot 自动上传/u));
  const botKey = Object.keys(storage.data).find(k => k.startsWith("pagelens.xhs.bot."));
  assert.equal(storage.data[botKey].autoUploadCrm, false);

  active = { ...botGateway, accountSlot: "other" };
  change("marketing-goal", "企业买家");
  change("keywords", "客户询价");
  change("bot-auto-upload-crm", true);
  save.click();
  await t.waitFor(() => assert.match(status.textContent, /切换/u));
  assert.equal(byId("bot-auto-upload-crm").checked, false);
  assert.equal(storage.data[botKey].autoUploadCrm, false);
  active = botGateway;
  storage.set = async () => { throw new Error("存储不可用"); };
  change("bot-auto-upload-crm", true);
  save.click();
  await t.waitFor(() => assert.match(status.textContent, /存储不可用/u));
  assert.equal(byId("bot-auto-upload-crm").checked, false);
  assert.equal(status.hasAttribute("data-error"), true);
});

test("CRM links and manual imports keep the current gateway industry after a successful upload", async t => {
  const { byId } = mount(t);
  const { open } = bindCrmPanel({
    getCrmGatewayStatus: async () => botGateway,
    uploadToCrm: async request => {
      assert.equal(request.flowReleaseStatus, botGateway);
      return { ok: true, baseUrl: botGateway.baseUrl, created: 1, updated: 0, syncedIndices: [0] };
    },
  });
  await open();
  const link = byId("open-crm");
  assert.equal(link.href, "https://gw.example/node/ai-agent-web/crm?industry=6");
  byId("upload-crm").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /已上传 1 位/u));
  assert.equal(link.href, "https://gw.example/node/ai-agent-web/crm?industry=6");
});

const textModelSettings = {
  text: { baseUrl: "https://api.example.com/v1", model: "pagelens-text", apiKey: "sk-test" },
  textRef: { providerId: "custom", modelId: "pagelens-text" },
  textProviders: [
    {
      id: "custom",
      name: "自定义服务",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      models: [
        { id: "pagelens-text", enabled: true },
        { id: "other-text", enabled: true },
        { id: "disabled-text", enabled: false },
      ],
    },
    {
      id: "incomplete",
      name: "待配置服务",
      baseUrl: "https://incomplete.example.net/v1",
      models: [{ id: "unconfigured-text", enabled: true }],
    },
  ],
};

function modelParts(request) {
  return {
    modelRef: request.modelRef,
    flowReleaseStatus: request.flowReleaseStatus,
    gatewayBaseUrl: request.gatewayBaseUrl,
  };
}

test("shows the gateway default model and forwards auto modelRef when no custom text model is configured", async t => {
  const { byId } = mount(t);
  const seen = [];
  const source = cloneReport({ ok: true, scannedNotes: 4, qualifiedNotes: 2, leads: crmLeads, warnings: [] });
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    getSettings: () => ({}),
    loadReport: async () => source,
    loadGoal: async () => "",
    saveGoal: async () => "",
    getCrmGatewayStatus: async () => botGateway,
    suggestKeywords: async request => {
      assert.equal(byId("open-model-settings").disabled, true);
      assert.equal(byId("status-config-model").disabled, true);
      assert.equal(byId("model-select").disabled, true);
      seen.push(request);
      return { ok: true, keywords: ["防晒"] };
    },
    reanalyzeReport: async request => {
      seen.push(request);
      return { ...source, aiAnalysis: { modelName: "网关默认模型 (auto)" } };
    },
    discoverLeads: async request => {
      seen.push(request);
      return source;
    },
    uploadToCrm: async () => ({ ok: true, created: 2, updated: 0, syncedIndices: [0, 1], baseUrl: botGateway.baseUrl }),
  });
  await open();
  assert.equal(byId("model-badge").dataset.state, "default");
  assert.equal(byId("model-badge").textContent, "网关默认 · auto");
  assert.equal(byId("model-action").hidden, true);
  assert.equal(byId("model-select").value, "auto");
  assert.equal(byId("model-select").selectedOptions[0].textContent, "自动（网关默认模型 · auto）");
  for (const id of ["run-outreach", "fill-dm-draft", "real-send-toggle", "outreach-preview", "quota-status"]) {
    assert.equal(byId(id), null, id);
  }
  byId("suggest-keywords").click();
  await t.waitFor(() => assert.equal(seen.length, 1));
  byId("reanalyze").click();
  await t.waitFor(() => assert.match(
    byId("status").textContent,
    /重新分析完成，识别 3 位匹配用户。（模型：网关默认模型 \(auto\)）/u,
  ));
  byId("collect").click();
  await t.waitFor(() => assert.equal(seen.length, 3));
  for (const request of seen) {
    assert.deepEqual(modelParts(request), {
      modelRef: "auto",
      flowReleaseStatus: botGateway,
      gatewayBaseUrl: "https://gw.example/node",
    });
  }
  assert.equal(seen[2].crm.baseUrl, "https://gw.example/node");
  assert.equal(seen[2].crm.flowReleaseStatus, botGateway);
  assert.equal(typeof seen[2].crm.uploadFn, "function");
});

test("lists custom models beside the gateway default, persists the selection, and restores it", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const seen = [];
  const open = bindXiaohongshuLeadPanel({
    storage,
    getSettings: () => textModelSettings,
    getCrmGatewayStatus: async () => botGateway,
    loadReport: async () => null,
    loadGoal: async () => "",
    saveGoal: async () => "",
    suggestKeywords: async request => {
      seen.push(request);
      return { ok: true, keywords: ["防晒需求"] };
    },
  });
  await open();
  const select = byId("model-select");
  assert.deepEqual([...select.options].map(option => option.value), [
    "auto",
    "__gateway_default__",
    "custom::pagelens-text",
    "custom::other-text",
  ]);
  assert.deepEqual([...select.options].map(option => option.textContent), [
    "自动（默认：自定义服务 · pagelens-text）",
    "工作流网关 · auto（默认免配）",
    "自定义服务 · pagelens-text",
    "自定义服务 · other-text",
  ]);
  change("model-select", "custom::other-text");
  await t.waitFor(() => assert.equal(storage.data[XHS_MODEL_PREF_KEY], "custom::other-text"));
  assert.equal(byId("model-badge").dataset.state, "ready");
  assert.equal(byId("model-badge").textContent, "已配置 · other-text");
  byId("suggest-keywords").click();
  await t.waitFor(() => assert.equal(seen.length, 1));
  assert.equal(seen[0].modelRef, "custom::other-text");
  assert.equal(seen[0].flowReleaseStatus, botGateway);
  assert.equal(seen[0].gatewayBaseUrl, "https://gw.example/node");
  byId("close").click();
  await open();
  assert.equal(byId("model-select").value, "custom::other-text");
  assert.equal(byId("model-badge").textContent, "已配置 · other-text");
});

test("asks for a text model and opens settings when nothing is configured", async t => {
  const { document, byId } = mount(t);
  let opened = 0;
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => null,
    loadGoal: async () => "",
    saveGoal: async () => "",
    getSettings: () => ({}),
    getCrmGatewayStatus: async () => null,
    onOpenModelSettings: () => { opened += 1; },
  });
  await open();
  const dialog = document.getElementById("xhs-lead-dialog");
  assert.equal(byId("model-badge").dataset.state, "missing");
  assert.equal(byId("model-badge").textContent, "未配置");
  assert.equal(byId("model-action").hidden, false);
  assert.match(byId("model-action").textContent, /尚未配置文本模型，当前仅使用规则评分/u);
  assert.equal(byId("status-config-model").textContent, "去配置文本模型");
  byId("open-model-settings").click();
  assert.equal(opened, 1);
  assert.equal(dialog.open, false);
  await open();
  byId("status-config-model").click();
  assert.equal(opened, 2);
  assert.equal(dialog.open, false);
});

test("switches to the gateway default as soon as a local CRM address is saved", async t => {
  const { byId } = mount(t);
  const storage = memoryStorage();
  const { open } = bindCrmPanel({ storage, getSettings: () => ({}) });
  await open();
  assert.equal(byId("model-badge").textContent, "未配置");
  assert.equal(byId("model-action").hidden, false);
  byId("crm-base-url").value = "http://127.0.0.1:8811";
  byId("crm-save-url").click();
  await t.waitFor(() => assert.equal(byId("model-badge").textContent, "网关默认 · auto"));
  assert.equal(byId("model-badge").dataset.state, "default");
  assert.equal(byId("model-action").hidden, true);
  assert.equal(byId("model-select").selectedOptions[0].textContent, "自动（网关默认模型 · auto）");
});

test("hides the missing-model prompt when model analysis is turned off", async t => {
  const { byId, change } = mount(t);
  const { open } = bindCrmPanel({ getSettings: () => ({}) });
  await open();
  assert.equal(byId("model-badge").dataset.state, "missing");
  assert.equal(byId("model-action").hidden, false);
  change("use-model", false);
  assert.equal(byId("model-badge").dataset.state, "off");
  assert.equal(byId("model-badge").textContent, "已关闭");
  assert.equal(byId("model-action").hidden, true);
  assert.equal(byId("model-select-wrap").hidden, true);
});

test("points to sidebar model settings when no settings opener is provided", async t => {
  const { document, byId } = mount(t);
  const { open } = bindCrmPanel({ getSettings: () => ({}) });
  await open();
  byId("open-model-settings").click();
  assert.equal(document.getElementById("xhs-lead-dialog").open, true);
  assert.equal(byId("status").textContent, "请前往侧栏「设置 → 基础配置 → 模型连接」配置文本模型。");
});

test("restores and persists the cross-run dedup preference, forwarding it into collection", async t => {
  const { byId, change } = mount(t);
  const preferenceWrites = [];
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    loadDedupPref: async () => ({ enabled: false }),
    saveDedupPref: async pref => { preferenceWrites.push(pref); return pref; },
    getLedgerStats: async () => ({ total: 0, collected: 0, skipped: 0, failed: 0 }),
    discoverLeads: async request => {
      requests.push(request);
      return { ...report, summary: { skippedPreviouslyCollected: 2 } };
    },
  });

  await open();
  assert.equal(byId("dedup-enabled").checked, false);
  assert.equal(byId("dedup-stats").textContent, "暂无历史去重记录");

  change("dedup-enabled", true);
  await t.waitFor(() => assert.equal(byId("ledger-status").textContent, "已开启跨轮去重与 CRM 同步。"));
  assert.deepEqual(preferenceWrites, [{ enabled: true }]);
  change("dedup-enabled", false);
  await t.waitFor(() => assert.equal(byId("ledger-status").textContent, "已关闭跨轮去重与 CRM 同步。"));
  assert.deepEqual(preferenceWrites, [{ enabled: true }, { enabled: false }]);

  byId("collect").click();
  await t.waitFor(() => assert.equal(requests.length, 1));
  assert.equal(requests[0].dedup, false);
  assert.equal(requests[0].sort, "auto");
  await t.waitFor(() => assert.match(byId("status").textContent, /已跳过 2 篇历史重复帖子/u));
});

test("refreshes ledger stats on open and clear, passing the active storage and CRM scope", async t => {
  const { byId } = mount(t);
  const storage = memoryStorage();
  const scope = { accountId: "account-1", baseUrl: "https://crm.example.test/node", enabled: true };
  const statsCalls = [];
  const clearCalls = [];
  let stats = { total: 4, collected: 2, skipped: 1, failed: 1 };
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => scope,
    loadDedupPref: async () => ({ enabled: true }),
    getLedgerStats: async options => { statsCalls.push(options); return stats; },
    clearLedger: async options => {
      clearCalls.push(options);
      stats = { total: 0, collected: 0, skipped: 0, failed: 0 };
      return { cleared: 4 };
    },
  });

  await open();
  assert.match(byId("dedup-stats").textContent, /历史记录 4 篇 · 已采集 2 · 跳过 1 · 失败 1/u);
  assert.equal(statsCalls.length, 1);
  assert.equal(statsCalls[0].storage, storage);
  assert.equal(statsCalls[0].flowReleaseStatus, scope);
  assert.equal(statsCalls[0].baseUrl, "https://crm.example.test/node");

  byId("clear-dedup").click();
  await t.waitFor(() => assert.equal(byId("ledger-status").textContent, "已清空本机已采集帖子记录。"));
  assert.equal(clearCalls.length, 1);
  assert.deepEqual(clearCalls[0], statsCalls[0]);
  assert.equal(statsCalls.length, 2, "successful clearing reloads the displayed ledger totals");
  assert.equal(byId("dedup-stats").textContent, "暂无历史去重记录");
});

test("uses a freshly verified same-tenant user and edition for collection, stats, and clearing", async t => {
  const { byId } = mount(t);
  const openedGateway = { ...botGateway, hasHostPermission: true };
  const switchedIdentity = { ...botGateway.identity, userId: "9990002", edition: "0-7" };
  let liveIdentity = botGateway.identity;
  const fetchIdentity = t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, `${openedGateway.baseUrl}/api/identity`);
    assert.equal(request.credentials, "include");
    if (!liveIdentity) return new Response(null, { status: 401 });
    return new Response(JSON.stringify(liveIdentity), { status: 200 });
  });
  const gatewayStatus = t.mock.fn(async () => openedGateway);
  let finishDiscovery;
  const discoverLeads = t.mock.fn(() => new Promise(resolve => { finishDiscovery = resolve; }));
  const getLedgerStats = t.mock.fn(async ({ flowReleaseStatus }) => ({
    total: flowReleaseStatus.identity.userId === switchedIdentity.userId ? 2 : 5,
  }));
  const clearLedger = t.mock.fn(async () => ({ cleared: 2 }));
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    getCrmGatewayStatus: gatewayStatus,
    prepareRemoteFlow: async () => ({ ...panelRelease, verifiedIdentity: switchedIdentity }),
    getLedgerStats,
    clearLedger,
    discoverLeads,
    uploadToCrm: async () => ({ ok: true, created: 0, updated: 0, syncedIndices: [] }),
  });

  const verifiedIdentity = { ...switchedIdentity, scope: "shop:9990002:1:0-7" };
  await open();
  assert.match(byId("dedup-stats").textContent, /历史记录 5 篇/u);
  liveIdentity = switchedIdentity;
  byId("collect").click();
  await t.waitFor(() => assert.equal(discoverLeads.mock.callCount(), 1));
  const [request] = discoverLeads.mock.calls[0].arguments;
  assert.deepEqual(request.flowReleaseStatus, { ...openedGateway, identity: verifiedIdentity });
  assert.equal(request.crm.flowReleaseStatus, request.flowReleaseStatus);
  assert.equal(gatewayStatus.mock.callCount(), 2, "open and collect each read the fresh gateway status");
  assert.equal(fetchIdentity.mock.callCount(), 2, "open and collect each verify the live gateway account");
  await t.waitFor(() => assert.match(byId("dedup-stats").textContent, /历史记录 2 篇/u));
  assert.deepEqual(getLedgerStats.mock.calls.at(-1).arguments[0].flowReleaseStatus.identity, verifiedIdentity);

  finishDiscovery(report);
  await t.waitFor(() => assert.equal(byId("clear-dedup").disabled, false));
  byId("clear-dedup").click();
  await t.waitFor(() => assert.equal(byId("ledger-status").textContent, "已清空本机已采集帖子记录。"));
  assert.equal(gatewayStatus.mock.callCount(), 3);
  assert.equal(fetchIdentity.mock.callCount(), 3);
  assert.equal(clearLedger.mock.callCount(), 1);
  const [cleared] = clearLedger.mock.calls[0].arguments;
  assert.deepEqual(cleared.flowReleaseStatus.identity, verifiedIdentity);
  assert.equal(getLedgerStats.mock.calls.at(-1).arguments[0].flowReleaseStatus, cleared.flowReleaseStatus);

  liveIdentity = null;
  byId("clear-dedup").click();
  await t.waitFor(() => assert.match(byId("ledger-status").textContent, /无法确认当前网关账号/u));
  assert.equal(fetchIdentity.mock.callCount(), 4);
  assert.equal(clearLedger.mock.callCount(), 1, "an unverified account must not clear the ledger");
});

test("refreshes the current gateway scope before discovery without a verified decision and before clear", async t => {
  const { byId } = mount(t);
  let gateway = botGateway;
  const discoverLeads = t.mock.fn(async () => report);
  const getLedgerStats = t.mock.fn(async () => ({ total: 0 }));
  const clearLedger = t.mock.fn(async () => ({ cleared: 0 }));
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => gateway,
    getLedgerStats,
    clearLedger,
    discoverLeads,
    uploadToCrm: async () => ({ ok: true, created: 0, updated: 0, syncedIndices: [] }),
  });

  await open();
  gateway = { ...botGateway, identity: { ...botGateway.identity, userId: "9990002", edition: "0-7" } };
  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /采集完成/u));
  assert.equal(discoverLeads.mock.callCount(), 1);
  const [request] = discoverLeads.mock.calls[0].arguments;
  assert.equal(request.flowReleaseStatus, gateway);
  assert.equal(request.crm.flowReleaseStatus, gateway);

  gateway = { ...botGateway, identity: { ...botGateway.identity, userId: "9990003", edition: "0-8" } };
  byId("clear-dedup").click();
  await t.waitFor(() => assert.equal(byId("ledger-status").textContent, "已清空本机已采集帖子记录。"));
  assert.equal(clearLedger.mock.callCount(), 1);
  assert.equal(clearLedger.mock.calls[0].arguments[0].flowReleaseStatus, gateway);
  assert.equal(getLedgerStats.mock.calls.at(-1).arguments[0].flowReleaseStatus, gateway);
});

test("shows the live account totals on open and hides the cached account after an identity 401", async t => {
  const { byId } = mount(t);
  const userA = { tenantId: "shop", userId: "1110001", identify: "1", edition: "0-6" };
  const userB = { tenantId: "shop", userId: "2220002", identify: "1", edition: "0-6" };
  const cached = {
    baseUrl: "https://gw.example/node", enabled: true, industryCode: "6", deviceId: "device-1",
    hasHostPermission: true, identity: userA,
  };
  let live = userB;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, `${cached.baseUrl}/api/identity`);
    assert.equal(request.credentials, "include");
    if (!live) return new Response(null, { status: 401 });
    return new Response(JSON.stringify(live), { status: 200 });
  });
  const getLedgerStats = t.mock.fn(async ({ flowReleaseStatus }) => {
    const userId = flowReleaseStatus?.identity?.userId;
    if (userId === userA.userId) return { total: 9, collected: 9, skipped: 0, failed: 0 };
    if (userId === userB.userId) return { total: 3, collected: 1, skipped: 1, failed: 1 };
    return { total: 0, collected: 0, skipped: 0, failed: 0 };
  });
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => cached,
    getLedgerStats,
  });

  await open();
  assert.match(byId("dedup-stats").textContent, /历史记录 3 篇 · 已采集 1 · 跳过 1 · 失败 1/u);
  assert.doesNotMatch(byId("dedup-stats").textContent, /历史记录 9/u);
  assert.equal(getLedgerStats.mock.calls.some(call => call.arguments[0].flowReleaseStatus?.identity?.userId === userA.userId), false);
  assert.equal(getLedgerStats.mock.calls.at(-1).arguments[0].flowReleaseStatus.identity.userId, userB.userId);
  assert.equal(getLedgerStats.mock.calls.at(-1).arguments[0].baseUrl, cached.baseUrl);
  assert.equal(byId("open-crm").href, "https://gw.example/node/ai-agent-web/crm?industry=6");

  byId("close").click();
  live = null;
  await open();
  assert.equal(byId("dedup-stats").textContent, "暂无历史去重记录");
  assert.doesNotMatch(byId("dedup-stats").textContent, /历史记录 9/u);
  const hidden = getLedgerStats.mock.calls.at(-1).arguments[0];
  assert.equal(hidden.flowReleaseStatus.identity, null);
  assert.equal(hidden.flowReleaseStatus.baseUrl, cached.baseUrl);
  assert.equal(hidden.baseUrl, cached.baseUrl);
  assert.equal(byId("open-crm").href, "https://gw.example/node/ai-agent-web/crm?industry=6");
});

async function collectAfterGatewaySwitch(t, prepareRemoteFlow) {
  const identityA = { tenantId: "shop", userId: "1110001", identify: "1", edition: "0-6" };
  const identityB = { tenantId: "shop", userId: "2220002", identify: "1", edition: "0-6" };
  const gatewayA = {
    baseUrl: "https://gw-a.example/node", enabled: true, industryCode: "6", deviceId: "device-a",
    hasHostPermission: true, identity: identityA,
  };
  const gatewayB = {
    baseUrl: "https://gw-b.example/node", enabled: true, industryCode: "6", deviceId: "device-b",
    hasHostPermission: true, identity: identityA,
  };
  const { byId, change } = mount(t);
  let current = gatewayA;
  const permissions = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(request.credentials, "include");
    const href = String(url);
    assert.match(href, /\/api\/identity$/u);
    const live = href.startsWith(gatewayB.baseUrl) ? identityB : identityA;
    return new Response(JSON.stringify(live), { status: 200 });
  });
  const discoverLeads = t.mock.fn(async () => report);
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => current,
    ensureCrmPermission: async baseUrl => { permissions.push(baseUrl); return { ok: true }; },
    getLedgerStats: async () => ({ total: 0 }),
    ...(prepareRemoteFlow ? { prepareRemoteFlow } : {}),
    discoverLeads,
    uploadToCrm: async () => ({ ok: true, created: 0, updated: 0, syncedIndices: [] }),
  });
  await open();
  change("auto-upload-crm", true);
  await t.waitFor(() => assert.deepEqual(permissions, [gatewayA.baseUrl]));
  current = gatewayB;
  byId("collect").click();
  await t.waitFor(() => assert.equal(discoverLeads.mock.callCount(), 1));
  const [request] = discoverLeads.mock.calls[0].arguments;
  assert.equal(request.crm.baseUrl, gatewayB.baseUrl);
  assert.equal(request.flowReleaseStatus.baseUrl, gatewayB.baseUrl);
  assert.equal(request.crm.flowReleaseStatus, request.flowReleaseStatus);
  assert.equal(request.flowReleaseStatus.identity.userId, identityB.userId);
  assert.equal(request.flowReleaseStatus.identity.scope, "shop:2220002:1:0-6");
  assert.notEqual(request.flowReleaseStatus.baseUrl, gatewayA.baseUrl);
  assert.deepEqual(permissions, [gatewayA.baseUrl, gatewayA.baseUrl, gatewayB.baseUrl]);
}

test("pairs a verified admission with the gateway configured while the panel is open", async t => {
  await collectAfterGatewaySwitch(t, async () => ({
    ...panelRelease,
    verifiedIdentity: { tenantId: "shop", userId: "2220002", identify: "1", edition: "0-6", source: "admission" },
  }));
});

test("pairs collection without a remote admission to the gateway configured while the panel is open", async t => {
  await collectAfterGatewaySwitch(t);
});

test("uses Chrome storage and keeps dedup writes read-only without auto-upload", async t => {
  const { byId, change } = mount(t);
  const local = memoryStorage({ [XHS_DEDUP_PREF_KEY]: { enabled: false } });
  globalThis.chrome = { storage: { local } };
  await recordXhsNotesToLedger([{ noteId: "note1234", status: "collected" }]);
  const discoverLeads = t.mock.fn(async () => report);
  const open = bindXiaohongshuLeadPanel({ getTargetTab: async () => tab, discoverLeads });

  await open();
  assert.equal(byId("dedup-enabled").checked, false);
  assert.match(byId("dedup-stats").textContent, /历史记录 1 篇 · 已采集 1/u);
  assert.equal(byId("auto-upload-crm").checked, true);

  change("auto-upload-crm", false);
  await t.waitFor(() => assert.equal(local.data[XHS_CRM_PREFS_KEY]?.autoUploadCrm, false));
  change("dedup-enabled", true);
  await t.waitFor(() => assert.deepEqual(local.data[XHS_DEDUP_PREF_KEY], { enabled: true }));

  byId("collect").click();
  await t.waitFor(() => assert.match(byId("status").textContent, /采集完成/u));
  assert.equal(discoverLeads.mock.callCount(), 1);
  const [request] = discoverLeads.mock.calls[0].arguments;
  assert.equal(request.storage, globalThis.chrome.storage);
  assert.equal(request.dedup, true);
  assert.equal(request.allowBackendDedupWrite, false);
});

test("clears previous ledger totals immediately on reopen while live identity check is pending", async t => {
  const { byId } = mount(t);
  const openedGateway = { ...botGateway, hasHostPermission: true };
  let releaseReopenIdentity = null;
  let callCount = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, `${openedGateway.baseUrl}/api/identity`);
    callCount += 1;
    if (callCount === 1) return new Response(JSON.stringify(botGateway.identity), { status: 200 });
    return new Promise(resolve => {
      releaseReopenIdentity = () => resolve(new Response(null, { status: 401 }));
    });
  });
  const getLedgerStats = t.mock.fn(async ({ flowReleaseStatus }) => ({
    total: flowReleaseStatus?.identity?.userId === botGateway.identity.userId ? 7 : 0,
    collected: flowReleaseStatus?.identity?.userId === botGateway.identity.userId ? 7 : 0,
    skipped: 0,
    failed: 0,
  }));
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => openedGateway,
    getLedgerStats,
  });

  await open();
  assert.match(byId("dedup-stats").textContent, /历史记录 7 篇/u);

  byId("close").click();
  const reopening = open();
  await t.waitFor(() => assert.equal(typeof releaseReopenIdentity, "function"));
  assert.doesNotMatch(byId("dedup-stats").textContent, /历史记录 7 篇/u);
  assert.equal(byId("dedup-stats").textContent, "正在读取去重记录…");

  releaseReopenIdentity();
  await reopening;
  assert.equal(byId("dedup-stats").textContent, "暂无历史去重记录");
});

test("closing and reopening during refreshLedgerStats prevents stale open from overwriting newer report", async t => {
  const { byId } = mount(t);
  let loadCount = 0;
  let releaseFirstStats = null;
  let statsCalls = 0;
  const oldReport = { ...report, marketingGoal: "旧报告目标", leads: [] };
  const newReport = { ...report, marketingGoal: "新报告目标" };
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => (++loadCount === 1 ? oldReport : newReport),
    getLedgerStats: async () => {
      statsCalls += 1;
      if (statsCalls === 1) {
        return new Promise(resolve => {
          releaseFirstStats = () => resolve({ total: 1, collected: 1, skipped: 0, failed: 0 });
        });
      }
      return { total: 2, collected: 2, skipped: 0, failed: 0 };
    },
  });

  const firstOpen = open();
  await t.waitFor(() => assert.equal(typeof releaseFirstStats, "function"));
  byId("close").click();
  await open();
  assert.match(byId("report-criteria").textContent, /新报告目标/u);

  releaseFirstStats();
  await firstOpen;
  assert.match(byId("report-criteria").textContent, /新报告目标/u);
});

test("refreshes an already-open panel and JSON export when a background run updates lastReport in storage", async t => {
  const { byId, change } = mount(t);
  const listeners = new Set();
  const downloads = [];
  const oldReport = {
    ...report,
    collectedAt: "2026-12-18T09:30:38.451Z",
    keywords: ["跨境电商", "AI自动化", "POD"],
    marketingGoal: "旧目标",
    warnings: ["旧警告"],
  };
  const freshReport = {
    ...report,
    collectedAt: "2026-12-20T04:53:35.443Z",
    keywords: ["跨境独立站收款"],
    marketingGoal: "本轮目标",
    leads: [],
    warnings: ["本轮测试警告"],
  };
  const local = memoryStorage({ [XHS_LAST_REPORT_KEY]: oldReport });
  const storage = {
    local,
    onChanged: {
      addListener: fn => listeners.add(fn),
      removeListener: fn => listeners.delete(fn),
    },
  };
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    downloadText: (...args) => downloads.push(args),
    storage,
  });

  await open();
  assert.equal(listeners.size, 1);
  assert.match(byId("report-criteria").textContent, /跨境电商/u);
  change("marketing-goal", "未保存的草稿目标");

  // Ignore sync area updates
  for (const fn of listeners) fn({ [XHS_LAST_REPORT_KEY]: { newValue: freshReport } }, "sync");
  assert.match(byId("report-criteria").textContent, /跨境电商/u);

  // Local area update refreshes report view and JSON export without clobbering unsaved form draft
  for (const fn of listeners) fn({ [XHS_LAST_REPORT_KEY]: { newValue: freshReport } }, "local");
  assert.match(byId("report-criteria").textContent, /跨境独立站收款/u);
  assert.equal(byId("marketing-goal").value, "未保存的草稿目标");

  byId("export-json").click();
  assert.equal(downloads.length, 1);
  const exported = JSON.parse(downloads[0][1]);
  assert.equal(exported.collectedAt, "2026-12-20T04:53:35.443Z");
  assert.deepEqual(exported.warnings, ["本轮测试警告"]);

  byId("close").click();
  assert.equal(listeners.size, 0);
});

test("panel lets users customize maxScrollRounds, maxComments, and closeCreatedTab toggle", async t => {
  const { byId, change } = mount(t);
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab,
    loadReport: async () => null,
    discoverLeads: async request => {
      requests.push(request);
      return report;
    },
  });
  await open();
  change("keywords", "跨境电商");
  change("max-scroll-rounds", "6");
  change("max-comments", "75");
  change("close-created-tab", false);
  byId("collect").click();
  await t.waitFor(() => assert.equal(requests.length, 1));
  assert.equal(requests[0].closeCreatedTab, false);
  assert.equal(requests[0].criteria.maxScrollRounds, 6);
  assert.equal(requests[0].criteria.maxComments, 75);
});

const parseWords = value => String(value).split(/[,，、\n]+/u).map(word => word.trim()).filter(Boolean);

test("freshness and exclusion controls render with safe defaults, persist edits, and restore into collection", async t => {
  const storage = memoryStorage();
  {
    const { byId, change } = mount(t);
    const open = bindXiaohongshuLeadPanel({ storage, loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "" });
    await open();
    const range = byId("time-range");
    assert.equal(range.tagName, "SELECT");
    assert.deepEqual([...range.options].map(option => [option.value, option.textContent]), [
      ["all", "不限"], ["day", "一天内"], ["week", "一周内"], ["half_year", "半年内"],
    ]);
    assert.equal(range.value, "half_year");
    assert.ok(range.closest(".xhs-grid"), "time range sits inside the criteria grid");
    const age = byId("max-lead-age-days");
    assert.equal(age.type, "number");
    assert.deepEqual([age.min, age.max, age.step, age.value], ["0", "3650", "1", "0"]);
    assert.ok(age.closest(".xhs-grid"));
    assert.match(byId("freshness-hint").textContent, /时效填 0 表示不限.*老爆文下的新评论会保留/u);
    const exclude = byId("exclude-keywords");
    assert.equal(exclude.tagName, "TEXTAREA");
    assert.equal(exclude.rows, 2);
    assert.equal(exclude.value, "");
    assert.match(exclude.placeholder, /代运营.*命中词的帖子与评论会直接过滤/u);
    assert.equal(byId("intent-keywords").compareDocumentPosition(exclude) & 4, 4, "exclusion box follows intent keywords");
    assert.equal(byId("fill-default-excludes").textContent, "填入常用排除词");
    assert.equal(byId("clear-excludes").textContent, "清空排除词");
    assert.equal(byId("exclude-count").textContent, "未启用排除词");
    assert.match(byId("bot-upload-hint").textContent, /排除\/过滤词.*一并保存给 Bot/u);
    assert.equal(byId("intent-keywords").value, DEFAULT_INTENT_KEYWORDS.join("，"));
    assert.equal(storage.data[XHS_FILTER_PREFS_KEY], undefined, "opening alone must not write preferences");

    change("time-range", "week");
    change("max-lead-age-days", "99999");
    assert.equal(age.value, "3650", "lead age is clamped to 3650 days");
    change("max-lead-age-days", "-4");
    assert.equal(age.value, "0");
    change("max-lead-age-days", "30");
    change("exclude-keywords", "代运营，刷单\n代运营", "input");
    assert.equal(byId("exclude-count").textContent, "已启用 2 个排除词");
    change("intent-keywords", "多少钱, 求链接", "input");
    await t.waitFor(() => assert.deepEqual(storage.data[XHS_FILTER_PREFS_KEY], {
      version: 1, timeRange: "week", maxLeadAgeDays: 30, intentKeywords: ["多少钱", "求链接"], excludeKeywords: ["代运营", "刷单"],
    }));
  }

  const { byId } = mount(t);
  const requests = [];
  const open = bindXiaohongshuLeadPanel({
    storage, getTargetTab: async () => tab, loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "",
    discoverLeads: async request => { requests.push(request); return report; },
  });
  await open();
  assert.equal(byId("time-range").value, "week");
  assert.equal(byId("max-lead-age-days").value, "30");
  assert.deepEqual(parseWords(byId("exclude-keywords").value), ["代运营", "刷单"]);
  assert.deepEqual(parseWords(byId("intent-keywords").value), ["多少钱", "求链接"]);
  assert.equal(byId("exclude-count").textContent, "已启用 2 个排除词");
  byId("collect").click();
  await t.waitFor(() => assert.equal(requests.length, 1));
  const [request] = requests;
  assert.equal(request.timeRange, "week");
  assert.equal(request.criteria.maxLeadAgeDays, 30);
  assert.deepEqual(request.criteria.excludeKeywords, ["代运营", "刷单"]);
  assert.deepEqual(request.criteria.intentKeywords, ["多少钱", "求链接"]);
});

test("corrupt filter preferences fall back to defaults and storage write failures never block the panel", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage({ [XHS_FILTER_PREFS_KEY]: { timeRange: "bogus", maxLeadAgeDays: "abc", excludeKeywords: 42 } });
  const open = bindXiaohongshuLeadPanel({ storage, loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "" });
  await open();
  assert.equal(byId("time-range").value, "half_year");
  assert.equal(byId("max-lead-age-days").value, "0");
  assert.equal(byId("exclude-keywords").value, "");
  assert.equal(byId("intent-keywords").value, DEFAULT_INTENT_KEYWORDS.join("，"), "unset intent words keep the default list");
  storage.set = async () => { throw new Error("quota"); };
  change("time-range", "day");
  change("exclude-keywords", "广告号", "input");
  assert.equal(byId("exclude-count").textContent, "已启用 1 个排除词");
  assert.equal(byId("status").hasAttribute("data-error"), false);
});

test("quick-fill merges the default exclude words without duplicates and clear empties the list", async t => {
  const { byId } = mount(t);
  const storage = memoryStorage({ [XHS_FILTER_PREFS_KEY]: { version: 1, excludeKeywords: ["刷单", "自定义词"] } });
  const open = bindXiaohongshuLeadPanel({ storage, loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "" });
  await open();
  assert.deepEqual(parseWords(byId("exclude-keywords").value), ["刷单", "自定义词"]);
  assert.ok(DEFAULT_EXCLUDE_KEYWORDS.includes("刷单"), "fixture overlaps one default word");
  byId("fill-default-excludes").click();
  const merged = ["刷单", "自定义词", ...DEFAULT_EXCLUDE_KEYWORDS.filter(word => word !== "刷单")];
  assert.deepEqual(parseWords(byId("exclude-keywords").value), merged);
  assert.match(byId("exclude-count").textContent, new RegExp(`已填入 ${DEFAULT_EXCLUDE_KEYWORDS.length - 1} 个常用排除词，共 ${merged.length} 个`, "u"));
  byId("fill-default-excludes").click();
  assert.deepEqual(parseWords(byId("exclude-keywords").value), merged, "second fill adds nothing");
  assert.match(byId("exclude-count").textContent, /已全部在列表中/u);
  await t.waitFor(() => assert.deepEqual(storage.data[XHS_FILTER_PREFS_KEY].excludeKeywords, merged));
  byId("clear-excludes").click();
  assert.equal(byId("exclude-keywords").value, "");
  assert.equal(byId("exclude-count").textContent, "已清空排除词。");
  await t.waitFor(() => assert.deepEqual(storage.data[XHS_FILTER_PREFS_KEY].excludeKeywords, []));
  assert.equal(storage.data[XHS_FILTER_PREFS_KEY].timeRange, "half_year");
});

test("reanalyze forwards the current exclude words and lead age to the model", async t => {
  const { byId, change } = mount(t);
  const calls = [];
  const open = bindXiaohongshuLeadPanel({
    loadReport: async () => report, loadGoal: async () => "目标", saveGoal: async () => "",
    reanalyzeReport: async request => { calls.push(request); return aiReport; },
  });
  await open();
  change("exclude-keywords", "同行，代运营", "input");
  change("max-lead-age-days", "14");
  byId("reanalyze").click();
  await t.waitFor(() => assert.equal(calls.length, 1));
  assert.deepEqual(calls[0].excludeKeywords, ["同行", "代运营"]);
  assert.equal(calls[0].maxLeadAgeDays, 14);
});

test("saving Bot settings stores filter words and freshness, and a fresh browser inherits them", async t => {
  const storage = memoryStorage();
  const botKey = () => Object.keys(storage.data).find(k => k.startsWith("pagelens.xhs.bot."));
  {
    const { byId, change } = mount(t);
    const { open } = bindCrmPanel({ storage, getCrmGatewayStatus: async () => botGateway });
    await open();
    change("marketing-goal", "跨境卖家");
    change("time-range", "half_year");
    change("max-lead-age-days", "7");
    change("intent-keywords", "求推荐，多少钱", "input");
    change("exclude-keywords", "代运营\n招商加盟", "input");
    assert.match(byId("bot-settings-status").textContent, /请保存后供 Bot 使用/u);
    byId("save-bot-settings").click();
    await t.waitFor(() => assert.match(byId("bot-settings-status").textContent, /已保存/u));
    const saved = storage.data[botKey()];
    assert.equal(saved.timeRange, "half_year");
    assert.equal(saved.maxLeadAgeDays, 7);
    assert.deepEqual(saved.intentKeywords, ["求推荐", "多少钱"]);
    assert.deepEqual(saved.excludeKeywords, ["代运营", "招商加盟"]);
  }
  delete storage.data[XHS_FILTER_PREFS_KEY];
  const { byId } = mount(t);
  const { open } = bindCrmPanel({ storage, getCrmGatewayStatus: async () => botGateway });
  await open();
  assert.equal(byId("time-range").value, "half_year");
  assert.equal(byId("max-lead-age-days").value, "7");
  assert.deepEqual(parseWords(byId("intent-keywords").value), ["求推荐", "多少钱"]);
  assert.deepEqual(parseWords(byId("exclude-keywords").value), ["代运营", "招商加盟"]);
  assert.doesNotMatch(byId("bot-settings-status").textContent, /有改动/u, "inherited values are not a draft");
});

test("local filter preferences win over Bot settings, and an unset Bot intent list keeps the defaults", async t => {
  const storage = memoryStorage();
  {
    const { byId, change } = mount(t);
    const { open } = bindCrmPanel({ storage, getCrmGatewayStatus: async () => botGateway });
    await open();
    change("intent-keywords", "", "input");
    change("exclude-keywords", "广告号", "input");
    byId("save-bot-settings").click();
    await t.waitFor(() => assert.match(byId("bot-settings-status").textContent, /已保存/u));
  }
  storage.data[XHS_FILTER_PREFS_KEY] = { version: 1, timeRange: "day", maxLeadAgeDays: 3, excludeKeywords: ["本地词"] };
  {
    const { byId } = mount(t);
    const { open } = bindCrmPanel({ storage, getCrmGatewayStatus: async () => botGateway });
    await open();
    assert.equal(byId("time-range").value, "day");
    assert.equal(byId("max-lead-age-days").value, "3");
    assert.equal(byId("exclude-keywords").value, "本地词");
  }
  delete storage.data[XHS_FILTER_PREFS_KEY];
  const { byId } = mount(t);
  const { open } = bindCrmPanel({ storage, getCrmGatewayStatus: async () => botGateway });
  await open();
  assert.equal(byId("intent-keywords").value, DEFAULT_INTENT_KEYWORDS.join("，"));
  assert.equal(byId("exclude-keywords").value, "广告号");
});

test("lead cards show lead time and IP, and the summary / criteria show exclusion and expiry counts", async t => {
  const { byId } = mount(t);
  const freshReport = {
    ok: true, scannedNotes: 9, qualifiedNotes: 4, warnings: [], marketingGoal: "卖获客 SaaS", keywords: ["获客"],
    timeRange: "week", maxLeadAgeDays: 30, excludeKeywords: ["代运营", "刷单"],
    summary: { excludedByKeywords: 3, excludedExpired: 2 },
    leads: [
      { userId: "c1", nickname: "新评论", role: "commenter", tier: "high", intentScore: 70, leadTime: "3天前", ipLocation: "广东", intentKeywords: [] },
      { userId: "a1", nickname: "作者甲", role: "author", tier: "medium", intentScore: 40, notePublishTime: "2025-11-02", intentKeywords: [] },
      { userId: "c2", nickname: "旧格式", role: "commenter", tier: "watch", intentScore: 5, commentTime: "05-12 浙江", ipLocation: "浙江", intentKeywords: [] },
      { userId: "c3", nickname: "无时间", role: "commenter", tier: "watch", intentScore: 1, intentKeywords: [] },
    ],
  };
  const open = bindXiaohongshuLeadPanel({ loadReport: async () => freshReport, loadGoal: async () => "", saveGoal: async () => "" });
  await open();
  const rows = [...byId("lead-list").children];
  assert.equal(rows[0].querySelector(".xhs-time-badge")?.textContent, "评论 3天前");
  assert.equal(rows[0].querySelector(".xhs-time-badge")?.title, "评论时间");
  assert.equal(rows[0].querySelector(".xhs-ip-badge")?.textContent, "IP 广东");
  assert.match(rows[0].textContent, /新评论.*评论用户.*高意向 · 70 分.*评论 3天前.*IP 广东/u);
  assert.equal(rows[1].querySelector(".xhs-time-badge")?.textContent, "发布 2025-11-02");
  assert.equal(rows[1].querySelector(".xhs-time-badge")?.title, "笔记发布时间");
  assert.equal(rows[2].querySelector(".xhs-time-badge")?.textContent, "评论 05-12 浙江");
  assert.equal(rows[2].querySelector(".xhs-ip-badge"), null, "IP already shown inside the time text");
  assert.equal(rows[3].querySelector(".xhs-time-badge"), null);
  assert.match(byId("summary").textContent, /排除词过滤 3 · 超期过滤 2/u);
  const criteria = byId("report-criteria").textContent;
  assert.match(criteria, /发布时间筛选　一周内/u);
  assert.match(criteria, /线索时效　最近 30 天 · 超期过滤 2/u);
  assert.match(criteria, /排除词　代运营、刷单 · 排除词过滤 3/u);
});

test("reports without filters keep the summary and criteria free of filter lines", async t => {
  const { byId } = mount(t);
  const open = bindXiaohongshuLeadPanel({ loadReport: async () => ({ ...report, marketingGoal: "目标" }), loadGoal: async () => "", saveGoal: async () => "" });
  await open();
  assert.doesNotMatch(byId("summary").textContent, /排除词过滤|超期过滤/u);
  assert.doesNotMatch(byId("report-criteria").textContent, /发布时间筛选|线索时效|排除词　/u);
  assert.equal(byId("lead-list").querySelector(".xhs-time-badge"), null);
});

test("filter controls are disabled while a collection runs", async t => {
  const { byId } = mount(t);
  let release;
  const open = bindXiaohongshuLeadPanel({
    getTargetTab: async () => tab, loadReport: async () => null, loadGoal: async () => "", saveGoal: async () => "",
    discoverLeads: () => new Promise(resolve => { release = resolve; }),
  });
  await open();
  const ids = ["time-range", "max-lead-age-days", "exclude-keywords", "intent-keywords", "fill-default-excludes", "clear-excludes"];
  for (const id of ids) assert.equal(byId(id).disabled, false, id);
  byId("collect").click();
  await t.waitFor(() => assert.ok(release));
  for (const id of ids) assert.equal(byId(id).disabled, true, id);
  release(report);
  await t.waitFor(() => assert.equal(byId("time-range").disabled, false));
});

test("defaults enable AI grading, manual auto-upload, and Bot high_medium auto-upload without prompting on open", async t => {
  const { byId } = mount(t);
  const permCalls = [];
  const storage = memoryStorage();
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => botGateway,
    ensureCrmPermission: async baseUrl => { permCalls.push(baseUrl); return { ok: true }; },
  });
  await open();
  assert.equal(byId("use-model").checked, true);
  assert.equal(byId("model-select").value, "auto");
  assert.equal(byId("auto-upload-crm").checked, true);
  assert.equal(byId("bot-auto-upload-crm").checked, true);
  assert.equal(byId("bot-auto-upload-crm").disabled, false);
  assert.equal(byId("bot-upload-tier").value, "high_medium");
  assert.equal(byId("bot-upload-tier").disabled, false);
  assert.match(byId("bot-settings-status").textContent, /默认已开启 AI 意图分级与同账号 CRM 自动上传（高\/中意向）/u);
  assert.match(byId("bot-upload-hint").textContent, /AI 意图分级和同账号 CRM 自动上传默认开启（高\/中意向）/u);
  assert.match(byId("bot-upload-hint").textContent, /失焦时自动保存/u);
  assert.deepEqual(permCalls, [], "opening with default auto-upload must not trigger host permission prompt");
});

test("explicit opt-out persists across reopen for both manual and Bot CRM auto-upload", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => botGateway,
  });
  await open();
  assert.equal(byId("auto-upload-crm").checked, true);
  assert.equal(byId("bot-auto-upload-crm").checked, true);

  change("auto-upload-crm", false);
  await t.waitFor(() => assert.equal(storage.data[XHS_CRM_PREFS_KEY]?.autoUploadCrm, false));
  byId("bot-auto-upload-crm").click();
  const botKey = () => Object.keys(storage.data).find(k => k.startsWith("pagelens.xhs.bot."));
  await t.waitFor(() => assert.equal(storage.data[botKey()]?.autoUploadCrm, false));

  byId("close").click();
  await open();
  assert.equal(byId("auto-upload-crm").checked, false);
  assert.equal(byId("bot-auto-upload-crm").checked, false);
  assert.equal(byId("bot-upload-tier").disabled, true);
  assert.match(byId("bot-settings-status").textContent, /自动上传已关闭/u);
});

test("marketing goal auto-persists on blur, syncs on Bot save, and survives empty Bot saves", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const savedGoals = [];
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => null,
    loadGoal: async s => s.data[XHS_MARKETING_GOAL_KEY] ?? "",
    saveGoal: async (goal, s) => {
      savedGoals.push(goal);
      s.data[XHS_MARKETING_GOAL_KEY] = goal;
      return goal;
    },
    getCrmGatewayStatus: async () => botGateway,
  });
  await open();
  // Auto-persist on blur even if only value + blur fires.
  const goalField = byId("marketing-goal");
  goalField.value = "  寻找跨境独立站卖家  ";
  goalField.dispatchEvent(new goalField.ownerDocument.defaultView.Event("blur"));
  await t.waitFor(() => assert.equal(storage.data[XHS_MARKETING_GOAL_KEY], "寻找跨境独立站卖家"));

  // Reopen restores the auto-persisted goal.
  byId("close").click();
  await open();
  assert.equal(byId("marketing-goal").value, "寻找跨境独立站卖家");

  // Updating goal with input and clicking Save Bot syncs marketingGoal to saveGoal too.
  change("marketing-goal", "出海 SaaS 采购决策人", "input");
  byId("save-bot-settings").click();
  await t.waitFor(() => assert.match(byId("bot-settings-status").textContent, /已保存/u));
  assert.equal(storage.data[XHS_MARKETING_GOAL_KEY], "出海 SaaS 采购决策人");
  assert.equal(savedGoals.at(-1), "出海 SaaS 采购决策人");

  // If Bot settings has an empty marketingGoal, reopening preserves the saved panel goal instead of wiping it.
  const botKey = Object.keys(storage.data).find(k => k.startsWith("pagelens.xhs.bot."));
  storage.data[botKey] = { ...storage.data[botKey], marketingGoal: "" };
  byId("close").click();
  await open();
  assert.equal(byId("marketing-goal").value, "出海 SaaS 采购决策人");
});

test("sidepanel keywords auto-persist on blur, restore on reopen, and sync when Bot settings are saved", async t => {
  const { byId, change } = mount(t);
  const storage = memoryStorage();
  const open = bindXiaohongshuLeadPanel({
    storage,
    loadReport: async () => null,
    getCrmGatewayStatus: async () => botGateway,
  });
  await open();
  const keywordsField = byId("keywords");
  keywordsField.value = "  跨境电商，POD  ";
  keywordsField.dispatchEvent(new keywordsField.ownerDocument.defaultView.Event("blur"));
  await t.waitFor(() => assert.deepEqual(storage.data[XHS_KEYWORDS_KEY], ["跨境电商", "POD"]));

  byId("close").click();
  await open();
  assert.equal(byId("keywords").value, "跨境电商\nPOD");

  change("keywords", "独立站收款", "input");
  byId("save-bot-settings").click();
  await t.waitFor(() => assert.match(byId("bot-settings-status").textContent, /已保存/u));
  assert.deepEqual(storage.data[XHS_KEYWORDS_KEY], ["独立站收款"]);
  const botKey = Object.keys(storage.data).find(k => k.startsWith("pagelens.xhs.bot."));
  assert.deepEqual(storage.data[botKey].keywords, ["独立站收款"]);
});
