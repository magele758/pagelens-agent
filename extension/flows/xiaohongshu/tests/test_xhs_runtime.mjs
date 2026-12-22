import assert from "node:assert/strict";
import {
  XHS_AUTO_MODEL,
  XHS_GATEWAY_DEFAULT_MODEL,
  XHS_GATEWAY_MODEL_LABEL,
  XHS_LAST_REPORT_KEY,
  XHS_MARKETING_GOAL_KEY,
  XHS_MODEL_PREF_KEY,
  XHS_PACING_PROFILES,
  listXhsModelChoices,
  loadLastXhsReport,
  loadMarketingGoal,
  loadXhsModelPref,
  resolveXhsTextModel,
  saveLastXhsReport,
  saveMarketingGoal,
  saveXhsModelPref,
  collectXhsHotTopics,
  reanalyzeXhsReport,
  runXhsLeadDiscovery,
  suggestXhsKeywords,
} from "../runtime.js";
import { XHS_ORIGIN, XHS_EXPLORE_URL, buildSearchUrl } from "../routes.js";
import { createOriginPacer } from "../../../lib/agent/origin-pacer.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const allowHost = async () => "";
const LOGIN = { kind: "login", code: "XHS_LOGIN_REQUIRED", reason: "出现登录墙或扫码登录拦截" };
const CAPTCHA = { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码、滑块或人机校验" };

/* ---------- 测试夹具 ---------- */

function chromeStorage(seed = {}) {
  const bag = { ...seed };
  return {
    bag,
    async get(key) { return key in bag ? { [key]: structuredClone(bag[key]) } : {}; },
    async set(items) { Object.assign(bag, structuredClone(items)); },
    async remove() {},
    async clear() {},
  };
}

function mockStorage(seed = {}) {
  const bag = { ...seed };
  return {
    bag,
    async get(key) { return structuredClone(bag[key]); },
    async set(key, value) { bag[key] = structuredClone(value); },
  };
}

function note(id, title, likes, extra = {}) {
  return {
    noteId: id,
    url: `${XHS_ORIGIN}/explore/${id}?xsec_token=TOK${id}&xsec_source=pc_search`,
    title,
    authorName: `作者${id}`,
    authorId: `author${id}xxxx`,
    authorProfileUrl: `${XHS_ORIGIN}/user/profile/author${id}xxxx`,
    likesText: String(likes),
    likes,
    commentsKnown: false,
    hashtags: [],
    ...extra,
  };
}

function detailFor(id, comments, extra = {}) {
  return {
    note: {
      noteId: id,
      url: `${XHS_ORIGIN}/explore/${id}`,
      title: `详情${id}`,
      content: `正文${id} #护肤#`,
      hashtags: ["护肤"],
      authorName: `作者${id}`,
      authorId: `author${id}xxxx`,
      authorProfileUrl: `${XHS_ORIGIN}/user/profile/author${id}xxxx`,
      likes: 500,
      collects: 120,
      comments: comments.length,
      commentsKnown: true,
    },
    comments,
    hotTopics: [{ topic: "护肤", count: 1, source: "hashtag" }],
    warnings: [],
    ...extra,
  };
}

function comment(userId, nickname, text) {
  return {
    userId,
    nickname,
    text,
    profileUrl: `${XHS_ORIGIN}/user/profile/${userId}`,
    ipLocation: "上海",
    time: "1天前",
  };
}

/**
 * world: {
 *   url, status,                       // 初始标签页
 *   explore: { notes, hotTopics },
 *   search: { [keyword]: { notes, scrolls: [[...每轮新增笔记]], risk, hotTopics } },
 *   details: { [noteId]: detail | { risk } },
 * }
 */
function createWorld(world = {}) {
  const state = {
    tab: { id: 7, windowId: 1, active: true, status: "complete", url: world.url || "https://example.com/" },
    created: [],
    updated: [],
    scripts: [],
    inFlight: 0,
    maxInFlight: 0,
    scrollIndex: {},
    navigations: [],
    modal: null,
    closeAttempts: 0,
  };
  const go = (url) => {
    state.tab = { ...state.tab, url, status: "complete" };
    state.navigations.push(url);
    return state.tab;
  };
  const tabs = {
    async get(id) { return id === state.tab.id ? { ...state.tab } : null; },
    async create({ url }) { state.created.push(url); return go(url); },
    async update(id, { url }) { state.updated.push(url); return go(url); },
  };
  const keywordOf = (url) => new URL(url).searchParams.get("keyword") || "";
  const searchView = (args) => {
    const url = state.tab.url;
    if (new URL(url).pathname.startsWith("/explore")) {
      const data = world.explore || { notes: [], hotTopics: [] };
      return { ok: true, url, urlMatches: true, loggedIn: true, riskSignal: data.risk || null, notes: data.notes || [], hotTopics: data.hotTopics || [], warnings: [] };
    }
    const kw = keywordOf(url);
    const data = world.search?.[kw] || { notes: [] };
    if (args.action === "scroll") state.scrollIndex[kw] = (state.scrollIndex[kw] || 0) + 1;
    const rounds = Math.min(state.scrollIndex[kw] || 0, (data.scrolls || []).length);
    const notes = [...(data.notes || []), ...(data.scrolls || []).slice(0, rounds).flat()];
    return {
      ok: !data.risk,
      url,
      urlMatches: true,
      loggedIn: true,
      riskSignal: data.risk || null,
      notes,
      hotTopics: data.hotTopics || [],
      warnings: [],
      scrolled: args.action === "scroll",
      scrollRatio: args.scrollRatio,
      searchSubmitted: false,
      clicked: false,
      modalOpen: Boolean(state.modal),
      keyword: kw,
      sort: args.sort || "general",
    };
  };
  const detailPayload = (arg) => {
    const id = state.modal?.noteId || String(arg.expectedNoteId || "");
    const delay = Number(world.modalMountReads) || 0;
    if (!state.modal) state.modal = { noteId: id, polls: delay };
    if (arg.action !== "close-note" && state.modal.polls < delay) {
      state.modal.polls += 1;
      return {
        ok: false, urlMatches: false, modalOpen: false, riskSignal: null, note: null, comments: [],
        hotTopics: [], warnings: [], action: arg.action, expandedComments: 0, swipedImage: false, closed: false,
      };
    }
    const raw = world.details?.[id];
    const data = typeof raw === "function" ? raw(arg, state) : raw;
    if (data?.risk) {
      return {
        ok: false, urlMatches: true, modalOpen: true, riskSignal: data.risk, note: null, comments: [],
        hotTopics: [], warnings: [], action: arg.action,
      };
    }
    const body = data
      ? { ok: true, urlMatches: true, riskSignal: null, url: state.tab.url, modalOpen: true, imageCount: data.imageCount || data.note?.imageCount || 0, ...data }
      : { ok: false, urlMatches: true, modalOpen: true, riskSignal: null, note: null, comments: [], hotTopics: [], warnings: [] };
    if (arg.action === "close-note") {
      state.closeAttempts += 1;
      const sticky = world.stickyClose === true && state.closeAttempts === 1;
      if (!sticky) state.modal = null;
      return { ...body, modalOpen: sticky, closed: !sticky, closeMethod: sticky ? "none" : "button", action: "close-note" };
    }
    if (arg.action === "next-image") return { ...body, swipedImage: true, modalOpen: true, action: "next-image" };
    if (arg.action === "expand-one-comment") return { ...body, expandedComments: 1, modalOpen: true, action: "expand-one-comment" };
    if (arg.action === "read-scroll") {
      return {
        ...body,
        modalOpen: true,
        scrolledBody: arg.target !== "comments",
        scrolledComments: arg.target === "comments",
        scrollRatio: arg.scrollRatio,
        action: "read-scroll",
      };
    }
    return { ...body, modalOpen: true, action: arg.action || "read" };
  };
  const scripting = {
    async executeScript({ target, func, args }) {
      assert.equal(target.tabId, state.tab.id);
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await Promise.resolve();
      try {
        const arg = args[0];
        state.scripts.push({ name: func.name, arg, url: state.tab.url });
        let result;
        if (func.name === "inspectXhsPageStatus") {
          result = { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: world.inspectRisk || null, hotTopics: world.explore?.hotTopics || [], warnings: [], pageType: "explore" };
        } else if (func.name === "readXhsSearchAndTopics") {
          if (arg.action === "submit-search") {
            const href = buildSearchUrl(arg.keyword || "", { sort: arg.sort || "general" });
            state.tab = { ...state.tab, url: href, status: "complete" };
            state.modal = null;
            result = { ...searchView({ ...arg, action: "read" }), action: "submit-search", searchSubmitted: true, searchInputFound: true, clicked: false, modalOpen: false };
          } else if (arg.action === "select-sort") {
            result = { ...searchView(arg), action: "select-sort", sortSelected: true, sortLabel: String(arg.sort || "") };
          } else if (arg.action === "select-time-range") {
            if (world.timeRangeThrows) throw new Error("time range control exploded");
            if (world.timeRangeRisk) {
              result = { ...searchView(arg), riskSignal: world.timeRangeRisk, action: "select-time-range" };
            } else {
              const ok = world.timeRangeControl !== false;
              result = {
                ...searchView(arg), action: "select-time-range", timeRange: arg.timeRange,
                timeRangeSelected: ok, timeRangeChanged: ok, timeRangeLabel: ok ? "一周内" : "",
              };
            }
          } else if (arg.action === "click-note") {
            const id = String(arg.noteId || "");
            const miss = !id || (Array.isArray(world.failClicks) && world.failClicks.includes(id));
            const view = searchView(arg);
            if (miss) result = { ...view, action: "click-note", clicked: false, clickedNoteId: "", modalOpen: Boolean(state.modal) };
            else {
              state.modal = { noteId: id, polls: 0 };
              result = { ...view, action: "click-note", clicked: true, clickedNoteId: id, modalOpen: false };
            }
          } else {
            result = searchView(arg);
          }
        } else if (func.name === "readXhsNoteDetailAndComments") {
          result = detailPayload(arg);
        } else {
          throw new Error(`unexpected func ${func.name}`);
        }
        return [{ result }];
      } finally {
        state.inFlight -= 1;
      }
    },
  };
  return { state, tabs, scripting };
}

function harness(world, extra = {}) {
  const env = createWorld(world);
  const sleeps = [];
  const opts = {
    tab: env.state.tab,
    tabs: env.tabs,
    scripting: env.scripting,
    requireHost: allowHost,
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
    ...extra,
  };
  return { env, sleeps, opts, state: env.state };
}

function spyPacer() {
  const calls = { run: 0, signals: [] };
  return {
    calls,
    async run(origin, fn) { calls.run += 1; assert.equal(origin, XHS_ORIGIN); return fn(); },
    async reportSignal(origin, signal) { calls.signals.push([origin, signal]); },
  };
}

const COMMENTS_A = [
  comment("userAAAA1", "小王", "请问这个多少钱？求链接"),
  comment("userBBBB2", "小李", "哈哈哈"),
];
const COMMENTS_B = [comment("userCCCC3", "小张", "有同款吗，哪里买")];

/* ---------- 存储 ---------- */

await test("save/load last report: chrome 风格与 mock 存储，损坏数据返回 null", async () => {
  const report = { platform: "xiaohongshu", leads: [{ userId: "u1" }], keywords: ["护肤"] };
  const chrome = chromeStorage();
  await saveLastXhsReport(report, chrome);
  assert.deepEqual(chrome.bag[XHS_LAST_REPORT_KEY], report);
  assert.deepEqual(await loadLastXhsReport(chrome), report);
  const mock = mockStorage();
  await saveLastXhsReport(report, mock);
  assert.deepEqual(await loadLastXhsReport(mock), report);
  assert.deepEqual(await loadLastXhsReport({ local: chrome }), report);
  assert.equal(await loadLastXhsReport(chromeStorage({ [XHS_LAST_REPORT_KEY]: "{bad json" })), null);
  assert.equal(await loadLastXhsReport(chromeStorage({ [XHS_LAST_REPORT_KEY]: 42 })), null);
  assert.equal(await loadLastXhsReport(chromeStorage({ [XHS_LAST_REPORT_KEY]: { leads: "x" } })), null);
  assert.equal(await loadLastXhsReport({ get() { throw new Error("boom"); } }), null);
  assert.deepEqual(await loadLastXhsReport(chromeStorage({ [XHS_LAST_REPORT_KEY]: JSON.stringify(report) })), report);
  await assert.rejects(() => saveLastXhsReport({ nope: true }, chrome), /格式无效/);
});

/* ---------- 热点话题 ---------- */

await test("collectXhsHotTopics: 非小红书页面时打开发现页并合并话题", async () => {
  const { opts, state } = harness({
    explore: {
      notes: [],
      hotTopics: [{ topic: "护肤", count: 3, source: "trending" }, { topic: "穿搭", count: 1, source: "channel" }],
    },
  });
  const pacer = spyPacer();
  const out = await collectXhsHotTopics({ ...opts, pacer });
  assert.equal(out.ok, true);
  assert.equal(out.sourceUrl, XHS_EXPLORE_URL);
  assert.equal(out.loggedIn, true);
  assert.equal(out.riskSignal, null);
  assert.equal(out.hotTopics[0].topic, "护肤");
  assert.ok(out.hotTopics[0].count >= 3);
  assert.deepEqual(state.created, [XHS_EXPLORE_URL]);
  assert.ok(pacer.calls.run >= 3);
});

await test("collectXhsHotTopics: 当前已是小红书页面时原地读取，不新开标签", async () => {
  const { opts, state } = harness({
    url: `${XHS_ORIGIN}/explore`,
    explore: { notes: [], hotTopics: [{ topic: "旅行", count: 2, source: "trending" }] },
  });
  const out = await collectXhsHotTopics({ ...opts, pacer: spyPacer() });
  assert.equal(out.ok, true);
  assert.equal(out.hotTopics[0].topic, "旅行");
  assert.deepEqual(state.created, []);
  assert.deepEqual(state.updated, []);
});

await test("collectXhsHotTopics: 无权限时不访问页面；风控时上报熔断", async () => {
  const denied = harness({}, { requireHost: async () => "未授予小红书访问权限" });
  const out = await collectXhsHotTopics(denied.opts);
  assert.equal(out.ok, false);
  assert.match(out.warnings[0], /未授予/);
  assert.equal(denied.state.scripts.length, 0);
  assert.equal(denied.state.created.length, 0);

  const risky = harness({ url: `${XHS_ORIGIN}/explore`, explore: { risk: LOGIN, hotTopics: [] } });
  const pacer = spyPacer();
  const res = await collectXhsHotTopics({ ...risky.opts, pacer });
  assert.equal(res.ok, false);
  assert.equal(res.riskSignal.kind, "login");
  assert.deepEqual(pacer.calls.signals, [[XHS_ORIGIN, res.riskSignal]]);
  assert.match(res.warnings[0], /登录/);
});

/* ---------- 线索发现 ---------- */

const GOOD_WORLD = () => ({
  url: "https://example.com/",
  search: {
    护肤: {
      notes: [note("n1", "护肤好物 #护肤#", 900), note("n2", "低赞笔记", 3)],
      scrolls: [[note("n3", "第二屏爆款", 1500)], [note("n3", "第二屏爆款", 1500)]],
      hotTopics: [{ topic: "早C晚A", count: 2, source: "suggestion" }],
    },
    穿搭: { notes: [note("n4", "穿搭合集", 700)], hotTopics: [] },
  },
  details: {
    n1: detailFor("n1", COMMENTS_A),
    n3: detailFor("n3", COMMENTS_B),
    n4: detailFor("n4", [comment("userDDDD4", "小赵", "求链接")]),
  },
});

await test("runXhsLeadDiscovery: 多关键词搜索+滚动+筛选+评论线索，串行访问并持久化", async () => {
  const { opts, state, sleeps } = harness(GOOD_WORLD());
  const storage = chromeStorage();
  const progress = [];
  const pacer = spyPacer();
  const report = await runXhsLeadDiscovery({
    ...opts,
    pacer,
    storage,
    keywords: "护肤，穿搭",
    sort: "hot",
    criteria: { minLikes: 100, minComments: 1, maxNotes: 5, maxScrollRounds: 2 },
    onProgress: (p) => progress.push(p),
  });
  assert.equal(report.ok, true);
  assert.equal(report.platform, "xiaohongshu");
  assert.deepEqual(report.keywords, ["护肤", "穿搭"]);
  assert.equal(report.sort, "hot");
  assert.equal(report.scannedNotes, 4);
  assert.equal(report.qualifiedNotes, 3);
  assert.equal(report.riskSignal, null);
  assert.ok(Date.parse(report.collectedAt) > 0);
  assert.equal(report.summary.filteredOut, 1);
  assert.equal(report.summary.detailedNotes, 3);
  assert.ok(report.hotTopics.some(t => t.topic === "早C晚A"));
  assert.ok(report.hotTopics.some(t => t.topic === "护肤"));
  const ids = report.leads.map(l => l.userId);
  assert.ok(ids.includes("userAAAA1") && ids.includes("userCCCC3") && ids.includes("userDDDD4"));
  assert.equal(report.leads[0].intentScore >= report.leads.at(-1).intentScore, true);
  assert.equal(report.leads.find(l => l.userId === "userAAAA1").sourceNoteId, "n1");
  assert.equal(report.browsingMode, "in_page_click");
  assert.equal(report.pacing, "standard");
  assert.ok(report.details.every(item => item.url.includes("xsec_token=TOK")));

  // 搜索可以导航进入，笔记只能页内点击，禁止跳进 /explore/<id>
  assert.ok(state.navigations.includes(buildSearchUrl("护肤", { sort: "hot" })));
  assert.equal(state.navigations.filter(u => /\/explore\/[A-Za-z0-9]+/u.test(u)).length, 0);
  assert.ok(state.scripts.some(s => s.arg.action === "submit-search" && s.arg.keyword === "穿搭"));
  assert.ok(state.scripts.some(s => s.arg.action === "select-sort" && s.arg.sort === "hot"));
  const clicks = state.scripts.filter(s => s.arg.action === "click-note").map(s => s.arg.noteId);
  assert.deepEqual(clicks, ["n1", "n3", "n4"]);
  assert.ok(state.scripts.some(s => s.arg.action === "read-scroll"));
  assert.ok(state.scripts.some(s => s.arg.action === "close-note"));
  assert.equal(state.created.length + state.updated.length, state.navigations.length);
  assert.equal(state.created.length, 1, "仅首次新开标签，其余复用同一标签页");
  assert.equal(state.maxInFlight, 1, "同源脚本注入严格串行");
  assert.ok(state.scripts.some(s => s.arg.action === "scroll" && s.arg.scrollRatio > 0));

  const human = sleeps.filter(ms => ms >= 1200);
  assert.ok(human.length >= 5);
  assert.ok(human.some(ms => ms >= XHS_PACING_PROFILES.standard.noteOpenSettleMs[0]));

  // 进度与持久化
  const stages = new Set(progress.map(p => p.stage));
  for (const stage of ["search", "filter", "detail", "reading", "leads", "analyze", "done"]) assert.ok(stages.has(stage), stage);
  assert.equal(progress.at(-1).leadsCount, report.leads.length);
  assert.ok(progress.every(p => ["scannedNotes", "qualifiedNotes", "leadsCount", "current", "total", "message"].every(k => k in p)));
  assert.equal((await loadLastXhsReport(storage)).leads.length, report.leads.length);
  assert.ok(pacer.calls.run > 0);
});

await test("runXhsLeadDiscovery: 严格阈值 0 篇时降级采用高赞笔记并告警", async () => {
  const world = {
    search: { 护肤: { notes: [note("n9", "小众笔记", 20)] } },
    details: { n9: detailFor("n9", [comment("userEEEE5", "小钱", "多少钱")]) },
  };
  const { opts } = harness(world);
  const report = await runXhsLeadDiscovery({ ...opts, pacer: spyPacer(), storage: mockStorage(), keywords: ["护肤"], criteria: { minLikes: 1000, maxScrollRounds: 0 } });
  assert.equal(report.ok, true);
  assert.equal(report.summary.fallback, true);
  assert.equal(report.qualifiedNotes, 1);
  assert.ok(report.warnings.some(w => w.includes("降级")));
  assert.equal(report.leads.some(l => l.userId === "userEEEE5"), true);
});

await test("runXhsLeadDiscovery: 无关键词时取发现页热点话题前几个搜索", async () => {
  const world = {
    explore: { notes: [], hotTopics: [{ topic: "护肤", count: 5, source: "trending" }, { topic: "穿搭", count: 3, source: "trending" }] },
    ...GOOD_WORLD(),
  };
  const { opts, state } = harness(world);
  const report = await runXhsLeadDiscovery({ ...opts, pacer: spyPacer(), storage: chromeStorage(), criteria: { minLikes: 100, minComments: 1, maxScrollRounds: 0 } });
  assert.deepEqual(report.keywords, ["护肤", "穿搭"]);
  assert.equal(state.navigations[0], XHS_EXPLORE_URL);
  assert.ok(report.warnings.some(w => w.includes("热点话题")));
  assert.ok(report.leads.length > 0);
});

await test("runXhsLeadDiscovery: 搜索阶段登录墙立即熔断，不再继续请求", async () => {
  const world = GOOD_WORLD();
  world.search.穿搭 = { notes: [], risk: LOGIN };
  const { opts, state } = harness(world);
  const pacer = spyPacer();
  const storage = chromeStorage();
  const report = await runXhsLeadDiscovery({ ...opts, pacer, storage, keywords: ["护肤", "穿搭", "旅行"], criteria: { minLikes: 100, minComments: 1, maxScrollRounds: 0 } });
  assert.equal(report.ok, false);
  assert.equal(report.riskSignal.kind, "login");
  assert.match(report.error, /登录/);
  assert.equal(report.scannedNotes, 2, "保留熔断前已采集的笔记");
  assert.deepEqual(pacer.calls.signals.map(s => s[0]), [XHS_ORIGIN]);
  assert.equal(pacer.calls.signals[0][1].kind, "login");
  assert.ok(!state.navigations.includes(buildSearchUrl("旅行")), "熔断后不再访问后续关键词");
  assert.equal(state.navigations.filter(u => /\/explore\/[A-Za-z0-9]+/u.test(u)).length, 0);
  assert.ok(!state.scripts.some(s => s.arg.action === "click-note" && s.arg.keyword === "旅行"));
  assert.equal((await loadLastXhsReport(storage)).riskSignal.kind, "login");
});

await test("runXhsLeadDiscovery: 详情阶段验证码熔断，保留已完成笔记的线索", async () => {
  const world = GOOD_WORLD();
  world.details.n3 = { risk: CAPTCHA };
  const { opts, state } = harness(world);
  const pacer = spyPacer();
  const report = await runXhsLeadDiscovery({ ...opts, pacer, storage: chromeStorage(), keywords: ["护肤"], criteria: { minLikes: 100, minComments: 1, maxScrollRounds: 2 } });
  assert.equal(report.ok, false);
  assert.equal(report.riskSignal.kind, "captcha");
  assert.match(report.warnings.join("\n"), /验证/);
  assert.ok(report.leads.some(l => l.userId === "userAAAA1"), "n1 已完成，线索保留");
  assert.ok(!report.leads.some(l => l.userId === "userCCCC3"));
  assert.equal(report.summary.halted, true);
  assert.equal(pacer.calls.signals.length, 1);
  assert.equal(state.navigations.filter(u => /\/explore\/[A-Za-z0-9]+/u.test(u)).length, 0);
  assert.deepEqual(state.scripts.filter(s => s.arg.action === "click-note").map(s => s.arg.noteId), ["n1", "n3"]);
  assert.equal(report.aiAnalysis, undefined, "熔断后不再调用模型");
});

await test("runXhsLeadDiscovery: 真实 pacer 熔断后再次运行不发起任何请求", async () => {
  const world = GOOD_WORLD();
  world.search.护肤.risk = CAPTCHA;
  const { opts, state } = harness(world);
  const pacer = createOriginPacer({ sleep: async () => {}, storage: undefined });
  const first = await runXhsLeadDiscovery({ ...opts, pacer, storage: chromeStorage(), keywords: ["护肤"] });
  assert.equal(first.riskSignal.kind, "captcha");
  assert.equal((await pacer.getStatus(XHS_ORIGIN)).state, "halted");
  const before = { scripts: state.scripts.length, nav: state.navigations.length };
  const second = await runXhsLeadDiscovery({ ...opts, pacer, storage: chromeStorage(), keywords: ["护肤"] });
  assert.equal(second.ok, false);
  assert.equal(second.riskSignal.kind, "halted");
  assert.equal(state.scripts.length, before.scripts);
  assert.equal(state.navigations.length, before.nav);
});

await test("runXhsLeadDiscovery: AbortSignal 中止（运行前/等待中）", async () => {
  const pre = new AbortController();
  pre.abort();
  const a = harness(GOOD_WORLD());
  await assert.rejects(() => runXhsLeadDiscovery({ ...a.opts, pacer: spyPacer(), keywords: ["护肤"], signal: pre.signal }), (e) => e.name === "AbortError");
  assert.equal(a.state.scripts.length, 0);

  const ctrl = new AbortController();
  const b = harness(GOOD_WORLD());
  let sleepCalls = 0;
  const opts = {
    ...b.opts,
    signal: ctrl.signal,
    sleep: async (ms, signal) => {
      sleepCalls += 1;
      if (sleepCalls === 2) ctrl.abort();
      signal?.throwIfAborted();
    },
  };
  await assert.rejects(() => runXhsLeadDiscovery({ ...opts, pacer: spyPacer(), storage: chromeStorage(), keywords: ["护肤", "穿搭"], criteria: { maxScrollRounds: 3 } }), (e) => e.name === "AbortError" && Array.isArray(e.partialReport?.leads));
  const scriptsAtAbort = b.state.scripts.length;
  await Promise.resolve();
  assert.equal(b.state.scripts.length, scriptsAtAbort, "中止后不再注入脚本");
});

await test("runXhsLeadDiscovery: 并发调用在小红书源上严格串行", async () => {
  const world = GOOD_WORLD();
  const { opts, state } = harness(world);
  const run = () => runXhsLeadDiscovery({ ...opts, pacer: spyPacer(), storage: chromeStorage(), keywords: ["穿搭"], criteria: { minLikes: 100, minComments: 1, maxScrollRounds: 0 } });
  const [x, y, z] = await Promise.all([run(), run(), collectXhsHotTopics({ ...opts, pacer: spyPacer() })]);
  assert.equal(x.ok && y.ok && z.ok, true);
  assert.equal(state.maxInFlight, 1);
});

await test("runXhsLeadDiscovery: 无权限时不访问页面", async () => {
  const { opts, state } = harness(GOOD_WORLD(), { requireHost: async () => "未授予" });
  const report = await runXhsLeadDiscovery({ ...opts, pacer: spyPacer(), keywords: ["护肤"] });
  assert.equal(report.ok, false);
  assert.equal(state.scripts.length, 0);
  assert.equal(state.created.length + state.updated.length, 0);
});

await test("runXhsLeadDiscovery: 详情评论晚于正文到达时持续等待不漏采", async () => {
  let detailReads = 0;
  const { opts } = harness({
    url: `${XHS_ORIGIN}/explore`,
    search: {
      "AI工具": { notes: [note("nDelay1", "关于AI工具", 200)] },
    },
    details: {
      nDelay1: () => {
        detailReads += 1;
        if (detailReads === 1) {
          return {
            commentsPending: true,
            noCommentsHint: false,
            note: {
              noteId: "nDelay1", url: `${XHS_ORIGIN}/explore/nDelay1`, title: "正文先到达", content: "内容",
              likes: 200, comments: 5, commentsKnown: false, authorName: "作者甲", authorId: "auth11111",
              authorProfileUrl: `${XHS_ORIGIN}/user/profile/auth11111`,
            },
            comments: [],
            hotTopics: [],
          };
        }
        return detailFor("nDelay1", [comment("lateuser1", "晚到用户", "求链接多少钱怎么买")], {
          commentsPending: false,
          noCommentsHint: false,
        });
      },
    },
  });
  const report = await runXhsLeadDiscovery({
    ...opts, keywords: "AI工具", criteria: { minLikes: 50, minComments: 1, maxNotes: 2, maxScrollRounds: 0, includeAuthors: false },
    storage: chromeStorage(), pacer: spyPacer(),
  });
  assert.equal(report.ok, true);
  assert.ok(detailReads >= 2, "应等待评论加载而不是首轮空评论直接结束");
  assert.ok(report.leads.some(lead => lead.userId === "lateuser1"), "应采集到晚到的评论区用户");
});

await test("runXhsLeadDiscovery: 熔断重试（0 扫描）不覆盖上次有效线索，且设置 summary.halted", async () => {
  const storage = chromeStorage();
  const previous = { platform: "xiaohongshu", leads: [{ userId: "prev1", nickname: "旧线索" }], scannedNotes: 3 };
  await saveLastXhsReport(previous, storage);
  const haltedPacer = {
    async run() { throw Object.assign(new Error("halted"), { code: "ORIGIN_HALTED" }); },
    async reportSignal() {},
  };
  const { opts } = harness({ url: `${XHS_ORIGIN}/explore` });
  const report = await runXhsLeadDiscovery({ ...opts, keywords: "AI", storage, pacer: haltedPacer });
  assert.equal(report.ok, false);
  assert.equal(report.summary.halted, true);
  const stored = await loadLastXhsReport(storage);
  assert.deepEqual(stored.leads.map(l => l.userId), ["prev1"], "0 扫描熔断不应覆盖已有线索");
});

await test("runXhsLeadDiscovery: 页内阅读计划、翻图、展开评论、微休息和可变滚动", async () => {
  const world = GOOD_WORLD();
  const rich = detailFor("n1", [comment("userAAAA1", "小王", "求链接".repeat(120)), COMMENTS_A[1]], { imageCount: 3 });
  rich.note = { ...rich.note, comments: 8, imageCount: 3, content: "文".repeat(1500) };
  world.details.n1 = rich;
  world.stickyClose = true;
  let rolls = 0;
  const { opts, state, sleeps } = harness(world);
  const progress = [];
  const report = await runXhsLeadDiscovery({
    ...opts,
    random: () => {
      rolls += 1;
      return (rolls % 5) * 0.2;
    },
    pacing: { id: "standard", microBreakEveryNotes: [1, 1] },
    useModel: false,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤", "穿搭"],
    criteria: { minLikes: 100, minComments: 1, maxNotes: 5, maxScrollRounds: 2 },
    onProgress: (event) => progress.push(event),
  });
  assert.equal(report.ok, true);
  assert.equal(state.navigations.filter(url => /\/explore\/[A-Za-z0-9]+/u.test(url)).length, 0);
  assert.ok(state.scripts.some(script => script.arg.action === "next-image"));
  assert.ok(state.scripts.some(script => script.arg.action === "expand-one-comment"));
  assert.ok(state.scripts.some(script => script.arg.action === "read-scroll" && script.arg.target === "body"));
  assert.ok(state.scripts.some(script => script.arg.action === "read-scroll" && script.arg.target === "comments"));
  const closes = state.scripts.filter(script => script.arg.action === "close-note");
  const clicks = state.scripts.filter(script => script.arg.action === "click-note");
  assert.ok(closes.length > clicks.length, "弹层未关上时会再关一次");
  const ratios = state.scripts.filter(script => script.arg.action === "scroll").map(script => script.arg.scrollRatio);
  assert.ok(ratios.length >= 2);
  assert.ok(new Set(ratios).size >= 2, `scroll ratios ${ratios.join(",")}`);
  assert.ok(progress.some(event => event.stage === "rest" && event.message.includes("模拟真人阅读间隙")));
  assert.ok(sleeps.some(ms => ms >= 1000));
  assert.equal(report.details[0].content.length, 1200);
  assert.equal(report.details[0].comments[0].text.length, 300);
});

await test("runXhsLeadDiscovery: 弹层晚挂载时继续轮询，点击失败不跳转笔记地址", async () => {
  const delayed = GOOD_WORLD();
  delayed.modalMountReads = 2;
  delayed.search = { 护肤: { notes: [note("n1", "护肤好物", 900)], hotTopics: [] } };
  delayed.details = { n1: detailFor("n1", COMMENTS_A) };
  const late = harness(delayed);
  const report = await runXhsLeadDiscovery({
    ...late.opts, useModel: false, pacer: spyPacer(), keywords: ["护肤"], storage: chromeStorage(),
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(report.ok, true);
  assert.ok(report.leads.some(lead => lead.userId === "userAAAA1"));
  const reads = late.state.scripts.filter(script => script.name === "readXhsNoteDetailAndComments" && script.arg.action === "read");
  assert.ok(reads.length >= 3, "前两次弹层未出现时不能结束轮询");

  const missed = GOOD_WORLD();
  missed.failClicks = ["n1"];
  missed.search = { 护肤: { notes: [note("n1", "护肤好物", 900)], hotTopics: [] } };
  missed.details = { n1: detailFor("n1", COMMENTS_A) };
  const fail = harness(missed);
  const skipped = await runXhsLeadDiscovery({
    ...fail.opts, useModel: false, pacer: spyPacer(), keywords: ["护肤"], storage: chromeStorage(),
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(skipped.details.length, 0);
  assert.ok(skipped.warnings.some(warning => warning.includes("未能在页面内打开")));
  assert.equal(fail.state.navigations.filter(url => /\/explore\/[A-Za-z0-9]+/u.test(url)).length, 0);
});

await test("runXhsLeadDiscovery: 模型初筛跳过无关笔记，深析写入市场摘要；失败时保留规则分", async () => {
  const complete = async ({ messages }) => {
    const text = JSON.stringify(messages);
    if (text.includes("信息流初筛")) {
      return JSON.stringify({
        decisions: [
          { noteId: "n1", shouldOpen: true, relevanceScore: 91, category: "需求", reason: "有购买问句" },
          { noteId: "n3", shouldOpen: false, relevanceScore: 3, category: "无关", reason: "和获客目标无关" },
          { noteId: "n4", shouldOpen: true, relevanceScore: 72, category: "需求", reason: "求链接" },
        ],
      });
    }
    return JSON.stringify({
      noteInsights: [{ noteId: "n1", relevanceScore: 86, category: "需求", summary: "评论在问价格和链接", worthReading: true }],
      leads: [
        { leadKey: "userAAAA1", qualified: true, fitScore: 93, tier: "high", buyerStage: "比较", painPoint: "不会选", matchReason: "直接询价", suggestedAngle: "关注成分筛选需求" },
        { leadKey: "userDDDD4", qualified: false, fitScore: 9, tier: "irrelevant", buyerStage: "", painPoint: "", matchReason: "和目标无关", suggestedAngle: "加微信私聊" },
      ],
      marketInsight: { overview: "购买问句集中在价格和链接", topPainPoints: ["不会选"], recommendedKeywords: ["温和护肤"] },
    });
  };
  const { opts, state } = harness(GOOD_WORLD());
  const storage = chromeStorage();
  const report = await runXhsLeadDiscovery({
    ...opts, pacer: spyPacer(), storage, complete, marketingGoal: "找护肤购买意向",
    keywords: ["护肤", "穿搭"], sort: "general",
    criteria: { minLikes: 100, minComments: 1, maxNotes: 5, maxScrollRounds: 2 },
  });
  assert.deepEqual(state.scripts.filter(script => script.arg.action === "click-note").map(script => script.arg.noteId), ["n1", "n4"]);
  assert.equal(state.navigations.filter(url => /\/explore\/[A-Za-z0-9]+/u.test(url)).length, 0);
  assert.equal(report.marketSummary.overview, "购买问句集中在价格和链接");
  assert.equal(report.marketingGoal, "找护肤购买意向");
  assert.equal(report.aiAnalysis.status, "complete");
  const buyer = report.leads.find(lead => lead.userId === "userAAAA1");
  assert.equal(buyer.tier, "high");
  assert.equal(buyer.intentScore, 93);
  assert.equal(buyer.scoreSource, "ai");
  assert.equal(buyer.suggestedAngle, "关注成分筛选需求");
  const noise = report.leads.find(lead => lead.userId === "userDDDD4");
  assert.equal(noise.tier, "irrelevant");
  assert.equal(noise.suggestedAngle, "");
  assert.equal(report.summary.qualifiedLeads >= 1, true);
  assert.equal(report.summary.irrelevantLeads >= 1, true);
  assert.equal(report.notes.find(item => item.noteId === "n1").aiScreening.shouldOpen, true);
  const stored = await loadLastXhsReport(storage);
  assert.ok(stored.details.some(item => item.noteId === "n1" && item.url.includes("xsec_token=")));
  assert.ok(stored.details.every(item => String(item.content || "").length <= 1200));
  assert.ok(stored.details.every(item => (item.comments || []).every(entry => String(entry.text || "").length <= 300)));

  const failing = harness({
    search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
    details: { n1: detailFor("n1", COMMENTS_A) },
  });
  let calls = 0;
  const fallback = await runXhsLeadDiscovery({
    ...failing.opts, pacer: spyPacer(), storage: chromeStorage(), keywords: ["护肤"],
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    complete: async () => { calls += 1; throw new Error("模型超时"); },
  });
  assert.ok(calls >= 1);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.aiAnalysis.status, "failed");
  assert.ok(fallback.leads.some(lead => lead.userId === "userAAAA1" && lead.scoreSource !== "ai"));
  assert.ok(fallback.warnings.some(warning => warning.includes("失败")));

  const quiet = harness(GOOD_WORLD());
  let skippedCalls = 0;
  const withoutModel = await runXhsLeadDiscovery({
    ...quiet.opts, pacer: spyPacer(), useModel: false, keywords: ["穿搭"],
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    complete: async () => { skippedCalls += 1; return "{}"; },
  });
  assert.equal(skippedCalls, 0);
  assert.equal(withoutModel.aiAnalysis, undefined);
  assert.equal(withoutModel.ok, true);
});

await test("reanalyzeXhsReport 与关键词建议不访问标签页", async () => {
  const calls = [];
  const previous = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      create() { calls.push("tabs"); },
      update() { calls.push("tabs"); },
      get() { calls.push("tabs"); },
    },
    scripting: { executeScript() { calls.push("script"); } },
    storage: { local: { get() { calls.push("storage"); }, set() { calls.push("storage"); } } },
  };
  try {
    const source = {
      platform: "xiaohongshu",
      keywords: ["护肤"],
      leads: [{ userId: "userAAAA1", nickname: "小王", role: "commenter", intentScore: 40, tier: "medium", sourceNoteId: "n1", commentExcerpt: "多少钱" }],
      details: [{ noteId: "n1", title: "防晒", content: "正文", url: `${XHS_ORIGIN}/explore/n1?xsec_token=TOK`, comments: [{ text: "多少钱", userId: "userAAAA1", nickname: "小王" }] }],
      summary: { totalLeads: 1 },
      warnings: [],
    };
    const storage = chromeStorage();
    const next = await reanalyzeXhsReport({
      report: source,
      marketingGoal: "找防晒购买意向",
      storage,
      complete: async () => JSON.stringify({
        noteInsights: [{ noteId: "n1", relevanceScore: 77, category: "需求", summary: "有询价", worthReading: true }],
        leads: [{ leadKey: "userAAAA1", qualified: true, fitScore: 88, tier: "high", buyerStage: "决策", painPoint: "价格", matchReason: "询价", suggestedAngle: "关注价格差异" }],
        marketInsight: { overview: "价格敏感", topPainPoints: ["价格"], recommendedKeywords: ["平价防晒"] },
      }),
    });
    assert.equal(source.leads[0].tier, "medium");
    assert.equal(next.leads[0].tier, "high");
    assert.equal(next.leads[0].intentScore, 88);
    assert.equal(next.marketSummary.overview, "价格敏感");
    assert.equal(next.marketingGoal, "找防晒购买意向");
    assert.ok(Date.parse(next.analyzedAt) > 0);
    assert.equal(next.summary.highIntent, 1);
    assert.equal((await loadLastXhsReport(storage)).aiAnalysis.status, "complete");
    const suggested = await suggestXhsKeywords({
      marketingGoal: "找防晒",
      hotTopics: ["防晒"],
      complete: async () => JSON.stringify({ keywords: [{ keyword: "敏感肌防晒", intent: "购买", rationale: "痛点明确" }] }),
    });
    assert.equal(suggested.ok, true);
    assert.equal(suggested.keywords[0].keyword, "敏感肌防晒");
    assert.deepEqual(calls, []);
    await assert.rejects(() => reanalyzeXhsReport({ report: { leads: [] } }), /无法重新分析/);
    const goalStore = chromeStorage();
    assert.equal(await saveMarketingGoal("  找温和防晒  ", goalStore), "找温和防晒");
    assert.equal(goalStore.bag[XHS_MARKETING_GOAL_KEY], "找温和防晒");
    assert.equal(await loadMarketingGoal(goalStore), "找温和防晒");
  } finally {
    globalThis.chrome = previous;
  }
});

await test("runXhsLeadDiscovery: 搜索阶段熔断不再请求模型", async () => {
  const world = GOOD_WORLD();
  world.search.护肤.risk = CAPTCHA;
  const { opts } = harness(world);
  let calls = 0;
  const report = await runXhsLeadDiscovery({
    ...opts, pacer: spyPacer(), keywords: ["护肤"], storage: chromeStorage(),
    complete: async () => { calls += 1; return "{}"; },
  });
  assert.equal(report.riskSignal.kind, "captcha");
  assert.equal(report.summary.halted, true);
  assert.equal(calls, 0);
});

await test("runXhsLeadDiscovery: 写入分类标签、搜索词，并给线索打标", async () => {
  const { opts } = harness(GOOD_WORLD());
  const report = await runXhsLeadDiscovery({
    ...opts,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤"],
    categoryTags: " #防晒 , 敏感肌 ",
    autoTagKeywords: true,
    useModel: false,
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.deepEqual(report.categoryTags, ["防晒", "敏感肌"]);
  assert.equal(report.autoTagKeywords, true);
  assert.deepEqual(report.appliedTags, ["防晒", "敏感肌", "护肤"]);
  const lead = report.leads.find(item => item.userId === "userAAAA1");
  assert.equal(lead.searchKeyword, "护肤");
  assert.equal(lead.matchedTopic, "护肤");
  assert.deepEqual(lead.tags, ["防晒", "敏感肌", "护肤"]);
  assert.equal(report.details[0].searchKeyword, "护肤");
  assert.equal(report.crmUpload, undefined);

  const manual = harness(GOOD_WORLD());
  const tagged = await runXhsLeadDiscovery({
    ...manual.opts,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤"],
    categoryTags: ["仅手动"],
    autoTagKeywords: false,
    useModel: false,
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(tagged.autoTagKeywords, false);
  assert.deepEqual(tagged.appliedTags, ["仅手动"]);
  assert.ok(tagged.leads.length > 0);
  assert.ok(tagged.leads.every(item => item.tags.length === 1 && item.tags[0] === "仅手动"));
  assert.equal(tagged.leads.find(item => item.userId === "userAAAA1").searchKeyword, "护肤");
});

await test("runXhsLeadDiscovery: autoUploadCrm 上传带标签线索并回写同步标记", async () => {
  const { opts } = harness(GOOD_WORLD());
  const storage = chromeStorage();
  const progress = [];
  const calls = [];
  const settings = { provider: "test-settings" };
  const report = await runXhsLeadDiscovery({
    ...opts,
    pacer: spyPacer(),
    storage,
    keywords: ["护肤"],
    categoryTags: ["企业客户"],
    autoUploadCrm: true,
    useModel: false,
    getSettings: () => settings,
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    onProgress: (event) => progress.push(event),
    crm: {
      baseUrl: "http://127.0.0.1:8811",
      deviceId: "dev-1",
      resolveIdentity: false,
      uploadFn: async (input) => {
        calls.push(input);
        const index = input.report.leads.findIndex(lead => lead.userId === "userAAAA1");
        return {
          ok: true,
          created: 1,
          updated: 0,
          syncedIndices: [index],
          items: [{ index, userId: "userAAAA1", crmLeadId: "crm-1", action: "created" }],
        };
      },
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].categoryTags, ["企业客户"]);
  assert.equal(calls[0].autoTagKeywords, true);
  assert.equal(calls[0].baseUrl, "http://127.0.0.1:8811");
  assert.equal(calls[0].deviceId, "dev-1");
  assert.equal(calls[0].resolveIdentity, false);
  assert.equal(calls[0].settings, settings);
  assert.equal(Object.hasOwn(calls[0], "ledger"), false);
  const uploaded = calls[0].report.leads.find(lead => lead.userId === "userAAAA1");
  assert.ok(uploaded.tags.includes("企业客户"));
  assert.ok(uploaded.tags.includes("护肤"));
  const lead = report.leads.find(item => item.userId === "userAAAA1");
  assert.equal(lead.crmLeadId, "crm-1");
  assert.ok(Date.parse(lead.crmSyncedAt) > 0);
  assert.ok(lead.crmTags.includes("企业客户"));
  assert.equal(report.ok, true);
  assert.equal(report.crmUpload.ok, true);
  assert.equal(report.leads.find(item => item.userId === "userBBBB2").crmSyncedAt, undefined);
  const saved = await loadLastXhsReport(storage);
  assert.equal(saved.leads.find(item => item.userId === "userAAAA1").crmLeadId, "crm-1");
  assert.equal(saved.crmUpload.ok, true);
  assert.equal(progress.some(item => item.stage === "crm_upload" && item.message.includes("正在自动上传")), true);
  assert.match(progress.at(-1).message, /已自动上传 1 位有价值用户到 CRM/);
});

await test("runXhsLeadDiscovery: autoUploadCrm 失败仍保留采集结果", async () => {
  const failed = harness(GOOD_WORLD());
  const storage = chromeStorage();
  const progress = [];
  const report = await runXhsLeadDiscovery({
    ...failed.opts,
    pacer: spyPacer(),
    storage,
    keywords: ["护肤"],
    categoryTags: ["企业客户"],
    autoUploadCrm: true,
    useModel: false,
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    onProgress: (event) => progress.push(event),
    crm: {
      uploadFn: async () => ({
        ok: false,
        code: "http_error",
        message: "后半失败",
        syncedIndices: [0],
        items: [{ index: 0, crmLeadId: "crm-partial", action: "created" }],
      }),
    },
  });
  assert.equal(report.ok, true);
  assert.ok(report.leads.length > 0);
  assert.equal(report.leads[0].crmLeadId, "crm-partial");
  assert.ok(report.leads[0].crmSyncedAt);
  assert.equal(report.crmUpload.code, "http_error");
  assert.ok(report.warnings.some(warning => warning === "自动上传 CRM 失败：后半失败"));
  assert.equal((await loadLastXhsReport(storage)).crmUpload.code, "http_error");
  assert.match(progress.at(-1).message, /自动上传 CRM 失败：后半失败/);

  const empty = harness(GOOD_WORLD());
  const none = await runXhsLeadDiscovery({
    ...empty.opts,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤"],
    autoUploadCrm: true,
    useModel: false,
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    crm: {
      uploadFn: async () => ({ ok: false, code: "no_valuable_leads", message: "没有可上传的有价值用户。" }),
    },
  });
  assert.equal(none.ok, true);
  assert.ok(none.leads.length > 0);
  assert.equal(none.leads[0].crmSyncedAt, undefined);
  assert.equal(none.crmUpload.code, "no_valuable_leads");
  assert.ok(none.warnings.some(warning => warning === "没有可自动上传到 CRM 的有价值用户。"));

  const thrown = harness(GOOD_WORLD());
  const crashed = await runXhsLeadDiscovery({
    ...thrown.opts,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤"],
    autoUploadCrm: true,
    useModel: false,
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    crm: { uploadFn: async () => { throw new Error("网关超时"); } },
  });
  assert.equal(crashed.ok, true);
  assert.ok(crashed.leads.length > 0);
  assert.equal(crashed.crmUpload.code, "upload_error");
  assert.ok(crashed.warnings.some(warning => warning.includes("网关超时")));
});

await test("runXhsLeadDiscovery: XhsHalt 不触发自动上传", async () => {
  const world = GOOD_WORLD();
  world.search.护肤.risk = CAPTCHA;
  const { opts } = harness(world);
  const progress = [];
  let uploads = 0;
  const report = await runXhsLeadDiscovery({
    ...opts,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤"],
    categoryTags: ["企业客户"],
    autoUploadCrm: true,
    useModel: false,
    onProgress: (event) => progress.push(event),
    crm: {
      uploadFn: async () => {
        uploads += 1;
        return { ok: true, created: 1, syncedIndices: [0], items: [{ index: 0, crmLeadId: "crm-halt", action: "created" }] };
      },
    },
  });
  assert.equal(report.ok, false);
  assert.equal(report.summary.halted, true);
  assert.equal(report.riskSignal.kind, "captcha");
  assert.equal(uploads, 0);
  assert.equal(report.crmUpload, undefined);
  assert.equal(progress.some(item => item.stage === "crm_upload"), false);
  assert.equal(progress.some(item => item.stage === "done"), false);
});

await test("reanalyzeXhsReport 保留分类标签并重算线索标签", async () => {
  const storage = chromeStorage();
  const next = await reanalyzeXhsReport({
    report: {
      platform: "xiaohongshu",
      keywords: ["护肤"],
      categoryTags: ["防晒"],
      autoTagKeywords: true,
      appliedTags: ["旧标签"],
      leads: [{
        userId: "userAAAA1",
        nickname: "小王",
        role: "commenter",
        intentScore: 40,
        tier: "medium",
        sourceNoteId: "n1",
        commentExcerpt: "多少钱",
        searchKeyword: "敏感肌",
        matchedTopic: "防晒",
      }],
      details: [{
        noteId: "n1",
        title: "防晒",
        content: "正文",
        searchKeyword: "敏感肌",
        url: `${XHS_ORIGIN}/explore/n1?xsec_token=TOK`,
        comments: [{ text: "多少钱", userId: "userAAAA1", nickname: "小王" }],
      }],
      summary: { totalLeads: 1 },
      warnings: [],
    },
    marketingGoal: "找防晒购买意向",
    storage,
    complete: async () => JSON.stringify({
      noteInsights: [{ noteId: "n1", relevanceScore: 77, category: "需求", summary: "有询价", worthReading: true }],
      leads: [{ leadKey: "userAAAA1", qualified: true, fitScore: 88, tier: "high", buyerStage: "决策", painPoint: "价格", matchReason: "询价", suggestedAngle: "关注价格差异" }],
      marketInsight: { overview: "价格敏感", topPainPoints: ["价格"], recommendedKeywords: ["平价防晒"] },
    }),
  });
  assert.deepEqual(next.categoryTags, ["防晒"]);
  assert.equal(next.autoTagKeywords, true);
  assert.deepEqual(next.appliedTags, ["防晒", "护肤"]);
  assert.equal(next.leads[0].searchKeyword, "敏感肌");
  assert.ok(next.leads[0].tags.includes("防晒"));
  assert.ok(next.leads[0].tags.includes("护肤"));
  assert.ok(next.leads[0].tags.includes("敏感肌"));
  assert.equal(next.leads[0].tier, "high");
  assert.deepEqual((await loadLastXhsReport(storage)).appliedTags, ["防晒", "护肤"]);
});

await test("runXhsLeadDiscovery 在 autoUploadCrm 被中断时抛出 AbortError 并保留已分析线索与部分同步状态", async () => {
  for (const mode of ["return_aborted", "throw_abort"]) {
    const controller = new AbortController();
    const { opts } = harness(GOOD_WORLD());
    const storage = chromeStorage();
    const progress = [];
    let err;
    try {
      await runXhsLeadDiscovery({
        ...opts,
        signal: controller.signal,
        pacer: spyPacer(),
        storage,
        keywords: ["护肤"],
        categoryTags: ["企业客户"],
        autoUploadCrm: true,
        useModel: true,
        criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
        complete: async () => JSON.stringify({
          noteInsights: [{ noteId: "n1", relevanceScore: 88, category: "痛点", summary: "有购买意向", worthReading: true }],
          leads: [{ leadKey: "userAAAA1", qualified: true, fitScore: 93, tier: "high", buyerStage: "决策", painPoint: "敏感肌", matchReason: "询价", suggestedAngle: "关注敏感肌适用性" }],
          marketInsight: { overview: "需求明确", topPainPoints: ["敏感肌"], recommendedKeywords: ["敏感肌"] },
        }),
        onProgress: (event) => progress.push(event),
        crm: {
          uploadFn: async (input) => {
            const index = input.report.leads.findIndex(lead => lead.userId === "userAAAA1");
            controller.abort();
            if (mode === "throw_abort") {
              const abortErr = new Error("aborted");
              abortErr.name = "AbortError";
              throw abortErr;
            }
            return {
              ok: false,
              code: "aborted",
              message: "上传已取消。",
              syncedIndices: [index],
              items: [{ index, userId: "userAAAA1", crmLeadId: "crm-partial-1", action: "created", crmTags: ["企业客户", "护肤"] }],
            };
          },
        },
      });
    } catch (caught) {
      err = caught;
    }
    assert.equal(err?.name, "AbortError", `${mode} should reject with AbortError`);
    assert.ok(err.partialReport, `${mode} should attach partialReport`);
    const targetLead = err.partialReport.leads.find(lead => lead.userId === "userAAAA1");
    assert.ok(targetLead, `${mode} should keep userAAAA1 in partialReport.leads`);
    assert.equal(targetLead.tier, "high", `${mode} should preserve AI-analyzed tier`);
    assert.equal(targetLead.painPoint, "敏感肌", `${mode} should preserve AI-analyzed painPoint`);
    assert.deepEqual(err.partialReport.appliedTags, ["企业客户", "护肤"]);
    assert.equal(progress.some(item => item.stage === "done"), false);
    if (mode === "return_aborted") {
      assert.equal(err.partialReport.crmUpload?.code, "aborted");
      assert.equal(targetLead.crmLeadId, "crm-partial-1");
      assert.equal(err.partialReport.warnings.some(w => w.includes("自动上传 CRM 失败")), false);
    }
  }
});

const GATEWAY_BASE = "https://gw.example";
const GATEWAY_ENDPOINT = `${GATEWAY_BASE}/api/model-proxy/v1/chat/completions`;
const GATEWAY_RELEASE = { enabled: true, baseUrl: GATEWAY_BASE, hasHostPermission: true, industryCode: "6" };

function chatEnvelope(content) {
  return Response.json({ choices: [{ message: { content } }] });
}

function analysisPayload() {
  return JSON.stringify({
    noteInsights: [{ noteId: "n1", relevanceScore: 77, category: "需求", summary: "有询价", worthReading: true }],
    leads: [{ leadKey: "userAAAA1", qualified: true, fitScore: 88, tier: "high", buyerStage: "决策", painPoint: "价格", matchReason: "询价", suggestedAngle: "关注价格差异" }],
    marketInsight: { overview: "价格敏感", topPainPoints: ["价格"], recommendedKeywords: ["平价防晒"] },
  });
}

await test("reanalyzeXhsReport: 空 settings 通过已连接网关使用默认模型", async () => {
  assert.equal(XHS_MODEL_PREF_KEY, "pagelens.xhs.modelPref.v1");
  assert.equal(XHS_AUTO_MODEL, "auto");
  assert.equal(XHS_GATEWAY_DEFAULT_MODEL, "__gateway_default__");
  assert.equal(typeof listXhsModelChoices, "function");
  assert.equal(typeof loadXhsModelPref, "function");
  assert.equal(typeof saveXhsModelPref, "function");
  assert.equal(typeof resolveXhsTextModel, "function");
  const report = {
    platform: "xiaohongshu",
    keywords: ["护肤"],
    leads: [{ userId: "userAAAA1", nickname: "小王", role: "commenter", intentScore: 40, tier: "medium", sourceNoteId: "n1", commentExcerpt: "多少钱" }],
    details: [{ noteId: "n1", title: "防晒", content: "正文", url: `${XHS_ORIGIN}/explore/n1?xsec_token=TOK`, comments: [{ text: "多少钱", userId: "userAAAA1", nickname: "小王" }] }],
    summary: { totalLeads: 1 },
    warnings: [],
  };
  let calls = 0;
  const next = await reanalyzeXhsReport({
    report,
    marketingGoal: "找防晒购买意向",
    settings: {},
    flowReleaseStatus: { enabled: true, baseUrl: GATEWAY_BASE },
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.equal(url, GATEWAY_ENDPOINT);
      assert.equal(JSON.parse(init.body).model, XHS_AUTO_MODEL);
      return chatEnvelope(analysisPayload());
    },
  });
  assert.equal(calls, 1);
  assert.equal(next.aiAnalysis.status, "complete");
  assert.equal(next.aiAnalysis.modelName, XHS_GATEWAY_MODEL_LABEL);

  let bypassed = 0;
  const viaBot = await reanalyzeXhsReport({
    report,
    marketingGoal: "找防晒购买意向",
    settings: {},
    flowReleaseStatus: GATEWAY_RELEASE,
    fetchImpl: async () => {
      bypassed += 1;
      throw new Error("explicit completion must bypass the gateway");
    },
    complete: async () => analysisPayload(),
  });
  assert.equal(bypassed, 0);
  assert.equal(viaBot.aiAnalysis.status, "complete");
  assert.equal(viaBot.leads[0].tier, "high");
});

await test("runXhsLeadDiscovery: 空 settings 时从 crm 继承网关并完成初筛与深析", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const text = JSON.stringify(body.messages);
    calls.push({ url, model: body.model, screening: text.includes("信息流初筛"), industry: init.headers?.["x-industry-code"] });
    const content = text.includes("信息流初筛")
      ? JSON.stringify({ decisions: [{ noteId: "n1", shouldOpen: true, relevanceScore: 90, category: "需求", reason: "询价" }] })
      : analysisPayload();
    return chatEnvelope(content);
  };
  const { opts } = harness({
    search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
    details: { n1: detailFor("n1", COMMENTS_A) },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    pacer: spyPacer(),
    storage: chromeStorage(),
    keywords: ["护肤"],
    marketingGoal: "找护肤购买意向",
    settings: {},
    criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    crm: { baseUrl: GATEWAY_BASE, flowReleaseStatus: GATEWAY_RELEASE, fetchImpl },
  });
  assert.equal(report.aiAnalysis.status, "complete");
  assert.equal(report.aiAnalysis.modelName, XHS_GATEWAY_MODEL_LABEL);
  assert.equal(report.marketSummary.overview, "价格敏感");
  assert.ok(calls.length >= 2);
  assert.ok(calls.some(call => call.screening));
  assert.ok(calls.some(call => !call.screening));
  assert.ok(calls.every(call => call.url === GATEWAY_ENDPOINT && call.model === XHS_AUTO_MODEL && call.industry === "6"));
});

await test("suggestXhsKeywords 透传 flowReleaseStatus 与 modelRef", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, model: JSON.parse(init.body).model, industry: init.headers?.["x-industry-code"] });
    return chatEnvelope(JSON.stringify({ keywords: [{ keyword: "敏感肌防晒", intent: "购买", rationale: "痛点明确" }] }));
  };
  const suggested = await suggestXhsKeywords({
    marketingGoal: "找防晒",
    settings: { text: { baseUrl: "https://api.example.com/v1", model: "pagelens-text", apiKey: "sk-test" } },
    modelRef: XHS_GATEWAY_DEFAULT_MODEL,
    flowReleaseStatus: GATEWAY_RELEASE,
    fetchImpl,
  });
  assert.equal(suggested.ok, true);
  assert.equal(suggested.status, "complete");
  assert.equal(suggested.modelName, XHS_GATEWAY_MODEL_LABEL);
  assert.equal(suggested.keywords[0].keyword, "敏感肌防晒");
  assert.deepEqual(calls, [{ url: GATEWAY_ENDPOINT, model: XHS_AUTO_MODEL, industry: "6" }]);
});

await test("runXhsLeadDiscovery: 默认自动关闭本轮新建的小红书标签页，不误关已有或跳离站点的标签页", async () => {
  // 1) 从非小红书页面启动 -> 新建标签页 -> 完成后自动关闭
  {
    const removed = [];
    const { state, opts } = harness({
      url: "https://example.com/",
      search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
      details: { n1: detailFor("n1", COMMENTS_A) },
    });
    const tabs = {
      ...opts.tabs,
      async remove(id) { removed.push(id); },
    };
    const report = await runXhsLeadDiscovery({
      ...opts,
      tabs,
      pacer: spyPacer(),
      storage: chromeStorage(),
      keywords: ["护肤"],
      useModel: false,
      criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    });
    assert.equal(state.created.length, 1);
    assert.deepEqual(removed, [state.tab.id]);
    assert.equal(report.summary.closedCreatedTabs, 1);
  }

  // 2) 原本就停留在小红书标签页 -> 复用已有标签页 -> 完成后不关闭用户原有页面
  {
    const removed = [];
    const { state, opts } = harness({
      url: `${XHS_ORIGIN}/explore`,
      search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
      details: { n1: detailFor("n1", COMMENTS_A) },
    });
    const tabs = {
      ...opts.tabs,
      async create() { throw new Error("should reuse existing XHS tab"); },
      async remove(id) { removed.push(id); },
    };
    const report = await runXhsLeadDiscovery({
      ...opts,
      tabs,
      pacer: spyPacer(),
      storage: chromeStorage(),
      keywords: ["护肤"],
      useModel: false,
      criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    });
    assert.equal(state.created.length, 0);
    assert.deepEqual(removed, []);
    assert.equal(report.summary.closedCreatedTabs, undefined);
  }

  // 3) closeCreatedTab: false -> 保留新建标签页
  {
    const removed = [];
    const { state, opts } = harness({
      url: "https://example.com/",
      search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
      details: { n1: detailFor("n1", COMMENTS_A) },
    });
    const tabs = {
      ...opts.tabs,
      async remove(id) { removed.push(id); },
    };
    await runXhsLeadDiscovery({
      ...opts,
      tabs,
      pacer: spyPacer(),
      storage: chromeStorage(),
      keywords: ["护肤"],
      useModel: false,
      closeCreatedTab: false,
      criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    });
    assert.equal(state.created.length, 1);
    assert.deepEqual(removed, []);
  }

  // 4) 新建标签页跳离小红书站点 -> 不误关外部网站
  {
    const removed = [];
    const { state, opts } = harness({
      url: "https://example.com/",
      search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
      details: { n1: detailFor("n1", COMMENTS_A) },
    });
    let navigatedAway = false;
    const tabs = {
      ...opts.tabs,
      async get(id) {
        const live = await opts.tabs.get(id);
        return navigatedAway && live ? { ...live, url: "https://other-site.example/" } : live;
      },
      async remove(id) { removed.push(id); },
    };
    await runXhsLeadDiscovery({
      ...opts,
      tabs,
      onProgress(event) {
        if (event?.stage === "done") navigatedAway = true;
      },
      pacer: spyPacer(),
      storage: chromeStorage(),
      keywords: ["护肤"],
      useModel: false,
      criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    });
    assert.equal(state.created.length, 1);
    assert.deepEqual(removed, []);
  }

  // 5) 前台采集命中登录墙/验证码时保留新建页以便人工验证；后台采集则自动关闭
  for (const background of [false, true]) {
    const removed = [];
    const { state, opts } = harness({
      url: "https://example.com/",
      search: { 护肤: { notes: [], risk: CAPTCHA } },
    });
    const tabs = {
      ...opts.tabs,
      async remove(id) { removed.push(id); },
    };
    const report = await runXhsLeadDiscovery({
      ...opts,
      tab: background ? null : opts.tab,
      tabs,
      background,
      pacer: spyPacer(),
      storage: chromeStorage(),
      keywords: ["护肤"],
      useModel: false,
      criteria: { minLikes: 100, minComments: 1, maxNotes: 1, maxScrollRounds: 0 },
    });
    assert.equal(report.ok, false);
    assert.equal(report.riskSignal.kind, "captcha");
    assert.equal(state.created.length, 1);
    assert.deepEqual(removed, background ? [state.tab.id] : []);
  }
});

/* ---------- 发布时间筛选 / 排除词 / 线索时效 ---------- */

function freshnessWorld(extra = {}) {
  return {
    search: {
      护肤: {
        notes: [
          note("n1", "代运营招商合作", 900),
          note("n2", "护肤好物", 900),
        ],
      },
    },
    details: {
      n2: detailFor("n2", [
        { ...comment("userAAAA1", "小王", "请问这个多少钱？求链接"), time: "1天前" },
        { ...comment("userBBBB2", "刷单达人", "求链接"), time: "1天前" },
        { ...comment("userCCCC3", "小李", "有同款吗，哪里买"), time: "10天前" },
      ], { note: { ...detailFor("n2", []).note, comments: 3, publishTime: "2天前", authorIpLocation: "广东" } }),
    },
    ...extra,
  };
}

const FRESHNESS_CRITERIA = Object.freeze({
  minLikes: 100, minComments: 0, maxNotes: 2, maxScrollRounds: 0,
  excludeKeywords: "代运营，刷单", maxLeadAgeDays: 3,
});

await test("runXhsLeadDiscovery: timeRange 在排序后选择发布时间筛选，并写入报告", async () => {
  const { opts, state, sleeps } = harness({
    url: buildSearchUrl("护肤"),
    search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
    details: { n1: detailFor("n1", COMMENTS_A) },
  });
  const report = await runXhsLeadDiscovery({
    ...opts, keywords: ["护肤"], sort: "hot", timeRange: "一周内", useModel: false, storage: chromeStorage(),
    criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(report.timeRange, "week");
  const actions = state.scripts.map(script => script.arg.action);
  const pickIndex = actions.indexOf("select-time-range");
  assert.ok(pickIndex > actions.indexOf("select-sort"), "time range is chosen after sort");
  assert.ok(pickIndex < actions.indexOf("click-note"), "time range is chosen before opening notes");
  const pick = state.scripts[pickIndex].arg;
  assert.equal(pick.timeRange, "week");
  assert.equal(pick.keyword, "护肤");
  assert.ok(pick.expectedUrl.includes("search_result"));
  assert.ok(sleeps.includes(800), "settles briefly after the filter changes");
  assert.equal(report.warnings.some(w => w.includes("发布时间筛选")), false);
  assert.equal(report.details.length, 1);

  const plain = harness({
    search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
    details: { n1: detailFor("n1", COMMENTS_A) },
  });
  const plainReport = await runXhsLeadDiscovery({
    ...plain.opts, keywords: ["护肤"], timeRange: "不限", useModel: false,
    criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(plainReport.timeRange, "all");
  assert.equal(plain.state.scripts.some(script => script.arg.action === "select-time-range"), false);

  const fallback = harness({
    search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
    details: { n1: detailFor("n1", COMMENTS_A) },
  });
  const fallbackReport = await runXhsLeadDiscovery({
    ...fallback.opts, keywords: ["护肤"], timeRange: "bogus", useModel: false,
    criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(fallbackReport.timeRange, "half_year");
  assert.ok(fallback.state.scripts.some(script => script.arg.action === "select-time-range" && script.arg.timeRange === "half_year"));
});

await test("runXhsLeadDiscovery: 发布时间筛选支持 SPA 延迟渲染、异步悬停弹层、点击兜底与刷新等待", async () => {
  // 1) SPA hydration (filterTriggerFound=false twice) + async hover popover mount + feed refresh wait
  let selectCalls = 0;
  let readAfterChange = 0;
  const oldNote = note("old01", "老帖护肤", 900);
  const freshNote = note("new01", "半年内护肤好物", 950);
  const { opts, state, sleeps } = harness({
    url: buildSearchUrl("护肤"),
    search: { 护肤: { notes: [freshNote] } },
    details: { new01: detailFor("new01", COMMENTS_A) },
  });
  const originalExec = opts.scripting.executeScript;
  opts.scripting.executeScript = async (req) => {
    const [arg] = req.args;
    if (req.func.name === "readXhsSearchAndTopics" && arg.action === "select-time-range") {
      selectCalls += 1;
      state.scripts.push({ name: req.func.name, arg, url: state.tab.url });
      if (selectCalls === 1) {
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "select-time-range", timeRange: arg.timeRange, timeRangeSelected: false, timeRangeChanged: false, timeRangeLabel: "", filterTriggerFound: false, filterPanelTriggered: false, notes: [], hotTopics: [], warnings: [] } }];
      }
      if (selectCalls === 2) {
        assert.equal(arg.filterTriggerMode, "hover");
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "select-time-range", timeRange: arg.timeRange, timeRangeSelected: false, timeRangeChanged: false, timeRangeLabel: "", filterTriggerFound: true, filterPanelTriggered: true, notes: [oldNote], hotTopics: [], warnings: [] } }];
      }
      assert.equal(arg.filterTriggerMode, "none");
      return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "select-time-range", timeRange: arg.timeRange, timeRangeSelected: true, timeRangeChanged: true, timeRangeLabel: "半年内", filterTriggerFound: true, filterPanelTriggered: false, notes: [oldNote], hotTopics: [], warnings: [] } }];
    }
    if (req.func.name === "readXhsSearchAndTopics" && arg.action === "read" && selectCalls >= 3) {
      readAfterChange += 1;
      state.scripts.push({ name: req.func.name, arg, url: state.tab.url });
      const notes = readAfterChange === 1 ? [oldNote] : [freshNote];
      return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "read", notes, hotTopics: [], warnings: [] } }];
    }
    return originalExec(req);
  };
  const report = await runXhsLeadDiscovery({
    ...opts, keywords: ["护肤"], useModel: false, storage: chromeStorage(),
    criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(report.timeRange, "half_year");
  assert.equal(selectCalls, 3);
  assert.ok(sleeps.includes(350), "waits for async Vue filter popover to mount");
  assert.ok(sleeps.includes(800), "settles after filter selection");
  assert.equal(report.warnings.some(w => w.includes("发布时间筛选")), false);
  assert.deepEqual(state.scripts.filter(s => s.arg.action === "click-note").map(s => s.arg.noteId), ["new01"]);

  // 2) Hover fails to open popover -> click fallback succeeds
  const clickModes = [];
  const clickRun = harness({
    url: buildSearchUrl("护肤"),
    search: { 护肤: { notes: [freshNote] } },
    details: { new01: detailFor("new01", COMMENTS_A) },
  });
  const clickOrigExec = clickRun.opts.scripting.executeScript;
  clickRun.opts.scripting.executeScript = async (req) => {
    const [arg] = req.args;
    if (req.func.name === "readXhsSearchAndTopics" && arg.action === "select-time-range") {
      clickModes.push(arg.filterTriggerMode);
      clickRun.state.scripts.push({ name: req.func.name, arg, url: clickRun.state.tab.url });
      if (arg.filterTriggerMode === "hover") {
        return [{ result: { ok: true, url: clickRun.state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "select-time-range", timeRange: arg.timeRange, timeRangeSelected: false, timeRangeChanged: false, timeRangeLabel: "", filterTriggerFound: true, filterPanelTriggered: true, notes: [], hotTopics: [], warnings: [] } }];
      }
      if (arg.filterTriggerMode === "none" && clickModes.length === 2) {
        return [{ result: { ok: true, url: clickRun.state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "select-time-range", timeRange: arg.timeRange, timeRangeSelected: false, timeRangeChanged: false, timeRangeLabel: "", filterTriggerFound: true, filterPanelTriggered: false, notes: [], hotTopics: [], warnings: [] } }];
      }
      if (arg.filterTriggerMode === "click") {
        return [{ result: { ok: true, url: clickRun.state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, action: "select-time-range", timeRange: arg.timeRange, timeRangeSelected: true, timeRangeChanged: true, timeRangeLabel: "半年内", filterTriggerFound: true, filterPanelTriggered: true, notes: [], hotTopics: [], warnings: [] } }];
      }
    }
    return clickOrigExec(req);
  };
  const clickReport = await runXhsLeadDiscovery({
    ...clickRun.opts, keywords: ["护肤"], useModel: false, storage: chromeStorage(),
    criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.deepEqual(clickModes, ["hover", "none", "click"]);
  assert.equal(clickReport.timeRange, "half_year");
  assert.equal(clickReport.warnings.some(w => w.includes("发布时间筛选")), false);
});

await test("runXhsLeadDiscovery: 发布时间筛选缺失或异常只告警，风控仍立即停机", async () => {
  for (const extra of [{ timeRangeControl: false }, { timeRangeThrows: true }]) {
    const { opts, state } = harness({
      search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
      details: { n1: detailFor("n1", COMMENTS_A) },
      ...extra,
    });
    const report = await runXhsLeadDiscovery({
      ...opts, keywords: ["护肤"], timeRange: "day", useModel: false,
      criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
    });
    assert.equal(report.ok, true, JSON.stringify(extra));
    assert.ok(report.warnings.some(w => w.includes("一天内") && w.includes("发布时间筛选")), JSON.stringify(report.warnings));
    assert.deepEqual(state.scripts.filter(script => script.arg.action === "click-note").map(script => script.arg.noteId), ["n1"]);
    assert.equal(report.details.length, 1);
  }
  const pacer = spyPacer();
  const { opts, state } = harness({
    search: { 护肤: { notes: [note("n1", "护肤好物", 900)] } },
    details: { n1: detailFor("n1", COMMENTS_A) },
    timeRangeRisk: CAPTCHA,
  });
  const halted = await runXhsLeadDiscovery({
    ...opts, pacer, keywords: ["护肤"], timeRange: "week", useModel: false,
    criteria: { minLikes: 100, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
  });
  assert.equal(halted.ok, false);
  assert.equal(halted.riskSignal.kind, "captcha");
  assert.equal(state.scripts.some(script => script.arg.action === "click-note"), false);
  assert.equal(pacer.calls.signals.length, 1);
});

await test("runXhsLeadDiscovery: 排除词与线索时效过滤计数不重复，保留发布时间与作者 IP", async () => {
  const { opts, state } = harness(freshnessWorld());
  const report = await runXhsLeadDiscovery({
    ...opts, keywords: ["护肤"], useModel: false, storage: chromeStorage(), criteria: { ...FRESHNESS_CRITERIA },
  });
  assert.deepEqual(state.scripts.filter(script => script.arg.action === "click-note").map(script => script.arg.noteId), ["n2"]);
  // n1 card (代运营) + 刷单达人 commenter = 2; 小李 (10天前) is expired.
  assert.equal(report.summary.excludedByKeywords, 2);
  assert.equal(report.summary.excludedExpired, 1);
  const ids = report.leads.map(lead => lead.userId);
  assert.ok(ids.includes("userAAAA1"));
  assert.equal(ids.includes("userBBBB2"), false);
  assert.equal(ids.includes("userCCCC3"), false);
  assert.deepEqual(report.excludeKeywords, ["代运营", "刷单"]);
  assert.equal(report.maxLeadAgeDays, 3);
  assert.equal(report.timeRange, "half_year");
  assert.equal(report.details[0].publishTime, "2天前");
  assert.equal(report.details[0].authorIpLocation, "广东");
  assert.equal(report.leads.find(lead => lead.userId === "userAAAA1").leadTime, "1天前");

  const unfiltered = harness(freshnessWorld());
  const plain = await runXhsLeadDiscovery({
    ...unfiltered.opts, keywords: ["护肤"], useModel: false,
    criteria: { minLikes: 100, minComments: 0, maxNotes: 2, maxScrollRounds: 0 },
  });
  assert.equal(plain.summary.excludedByKeywords, 0);
  assert.equal(plain.summary.excludedExpired, 0);
  assert.deepEqual(plain.excludeKeywords, []);
  assert.equal(plain.maxLeadAgeDays, 0);
  assert.ok(plain.leads.some(lead => lead.userId === "userCCCC3"));
});

await test("runXhsLeadDiscovery: 排除词与时效透传到模型初筛和深析提示词", async () => {
  const prompts = [];
  const complete = async ({ messages }) => {
    const text = JSON.stringify(messages);
    prompts.push({ screening: text.includes("信息流初筛"), messages });
    if (text.includes("信息流初筛")) {
      return JSON.stringify({ decisions: [{ noteId: "n2", shouldOpen: true, relevanceScore: 90, category: "需求", reason: "询价" }] });
    }
    return analysisPayload();
  };
  const { opts } = harness(freshnessWorld());
  const report = await runXhsLeadDiscovery({
    ...opts, keywords: ["护肤"], marketingGoal: "找护肤购买意向", complete, criteria: { ...FRESHNESS_CRITERIA },
  });
  const screening = prompts.find(item => item.screening);
  const analysis = prompts.find(item => !item.screening);
  assert.ok(screening && analysis);
  assert.match(screening.messages[1].content, /排除\/过滤词.*代运营、刷单/u);
  assert.match(screening.messages[1].content, /最近 3 天/u);
  assert.match(analysis.messages[0].content, /tier=irrelevant/u);
  assert.match(analysis.messages[1].content, /排除\/过滤词.*代运营、刷单/u);
  assert.match(analysis.messages[1].content, /最近 3 天内/u);
  const data = JSON.parse(analysis.messages[1].content.split("<untrusted_xhs_data>\n").pop().split("\n</untrusted_xhs_data>")[0]);
  assert.equal(data.notes[0].publishTime, "2天前");
  const commenter = data.leads.find(lead => lead.leadKey === "userAAAA1");
  assert.equal(commenter.commentTime, "1天前");
  assert.equal(commenter.leadTime, "1天前");
  assert.equal(data.leads.some(lead => lead.nickname === "刷单达人"), false);
  assert.equal(report.summary.excludedByKeywords, 2);
  assert.equal(report.aiAnalysis.status, "complete");
});

await test("reanalyzeXhsReport: 透传排除词与时效，缺省时沿用报告里的设置", async () => {
  const report = {
    platform: "xiaohongshu",
    keywords: ["护肤"],
    excludeKeywords: ["代购"],
    maxLeadAgeDays: 14,
    leads: [
      { userId: "userAAAA1", nickname: "小王", role: "commenter", intentScore: 40, tier: "medium", sourceNoteId: "n1", commentExcerpt: "多少钱", commentTime: "1天前" },
      { userId: "userZZZZ9", nickname: "代购小店", role: "commenter", intentScore: 60, tier: "high", sourceNoteId: "n1", commentExcerpt: "来看看" },
    ],
    details: [{ noteId: "n1", title: "防晒", content: "正文", publishTime: "3天前", comments: [] }],
    summary: { totalLeads: 2 },
    warnings: [],
  };
  const prompts = [];
  const complete = async ({ messages }) => {
    prompts.push(messages);
    return JSON.stringify({
      noteInsights: [],
      leads: [
        { leadKey: "userAAAA1", qualified: true, fitScore: 80, tier: "high", buyerStage: "", painPoint: "", matchReason: "", suggestedAngle: "" },
        { leadKey: "userZZZZ9", qualified: true, fitScore: 90, tier: "high", buyerStage: "", painPoint: "", matchReason: "", suggestedAngle: "" },
      ],
      marketInsight: {},
    });
  };
  const inherited = await reanalyzeXhsReport({ report, marketingGoal: "找防晒买家", complete });
  assert.match(prompts[0][1].content, /排除\/过滤词.*代购/u);
  assert.match(prompts[0][1].content, /最近 14 天内/u);
  const blocked = inherited.leads.find(lead => lead.userId === "userZZZZ9");
  assert.equal(blocked.tier, "irrelevant");
  assert.equal(blocked.aiQualified, false);
  assert.equal(blocked.excludedByKeyword, true);
  assert.equal(inherited.leads.find(lead => lead.userId === "userAAAA1").tier, "high");

  // Explicit [] and 0 override the report's saved filters and clear stale exclusion flags.
  prompts.length = 0;
  const cleared = await reanalyzeXhsReport({ report: inherited, marketingGoal: "找防晒买家", complete, excludeKeywords: [], maxLeadAgeDays: 0 });
  assert.equal(/排除\/过滤词/u.test(prompts[0][1].content), false);
  assert.equal(/线索时效/u.test(prompts[0][1].content), false);
  const restored = cleared.leads.find(lead => lead.userId === "userZZZZ9");
  assert.equal(restored.tier, "high");
  assert.equal(restored.excludedByKeyword, undefined);
});

console.log(`\n${passed} tests passed`);
