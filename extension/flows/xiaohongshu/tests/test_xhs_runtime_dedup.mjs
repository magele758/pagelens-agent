import assert from "node:assert/strict";
import { runXhsLeadDiscovery } from "../runtime.js";
import { loadXhsKeywordRotationState, loadXhsNoteLedger } from "../note-ledger.js";
import { XHS_EXPLORE_URL, XHS_ORIGIN, XHS_SEARCH_SORTS, buildSearchUrl } from "../routes.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const allowHost = async () => "";
const pacer = { async run(_origin, fn) { return fn(); } };

function memoryStorage() {
  const bag = {};
  return {
    bag,
    async get(key) { return key in bag ? { [key]: structuredClone(bag[key]) } : {}; },
    async set(items) { Object.assign(bag, structuredClone(items)); },
    async remove() {},
    async clear() {},
  };
}

function note(id, title, likes = 500) {
  return {
    noteId: id,
    url: `${XHS_ORIGIN}/explore/${id}?xsec_token=TOK${id}&xsec_source=pc_search`,
    title,
    authorName: `作者${id}`,
    authorId: `author${id}`,
    likes,
    commentsKnown: false,
  };
}

function detailFor(id, { title = `详情${id}`, content = `正文${id}`, comments = [], commentsKnown = true } = {}) {
  return {
    note: {
      noteId: id,
      url: `${XHS_ORIGIN}/explore/${id}`,
      title,
      content,
      authorName: `作者${id}`,
      authorId: `author${id}`,
      likes: 500,
      comments: comments.length,
      commentsKnown,
    },
    comments,
    hotTopics: [],
    warnings: [],
  };
}

function comment(userId, text) {
  return { userId, nickname: userId, text, profileUrl: `${XHS_ORIGIN}/user/profile/${userId}` };
}

function createHarness(world = {}) {
  const state = {
    tab: { id: 7, windowId: 1, active: true, status: "complete", url: world.url || "https://example.com/" },
    scripts: [],
    clicks: [],
    tabUpdates: [],
    navigations: [],
    scrolls: [],
    progress: [],
  };
  const scrollIndex = {};
  let activeSort = "general";
  const go = (url) => {
    state.tab = { ...state.tab, url, status: "complete", active: true };
    state.navigations.push(url);
    const sortCode = new URL(url).searchParams.get("sort");
    activeSort = Object.keys(XHS_SEARCH_SORTS).find(sort => XHS_SEARCH_SORTS[sort] === sortCode) || "general";
    return { ...state.tab };
  };
  const feedOf = (keyword, sort) => {
    const bucket = world.search?.[keyword] || {};
    const chosen = bucket[sort] || bucket.general || bucket;
    if (chosen && (chosen.notes || chosen.scrolls)) return chosen;
    return { notes: [] };
  };
  const searchView = (arg) => {
    const sort = activeSort;
    const keyword = arg.keyword || "";
    const data = feedOf(keyword, sort);
    const key = `${keyword}:${sort}`;
    if (arg.action === "scroll") {
      scrollIndex[key] = (scrollIndex[key] || 0) + 1;
      state.scrolls.push({ keyword, sort });
    }
    const rounds = Math.min(scrollIndex[key] || 0, (data.scrolls || []).length);
    const notes = [...(data.notes || []), ...(data.scrolls || []).slice(0, rounds).flat()];
    return {
      ok: true,
      url: state.tab.url,
      urlMatches: true,
      loggedIn: true,
      riskSignal: null,
      notes,
      hotTopics: [],
      warnings: [],
      action: arg.action || "read",
      keyword,
      sort,
    };
  };
  const tabs = {
    async get(id) { return id === state.tab.id ? { ...state.tab } : null; },
    async create({ url }) { return go(url); },
    async update(_id, { url }) {
      state.tabUpdates.push(url);
      if (world.ignoreUpdatesTo?.includes(url)) return { ...state.tab };
      const tab = go(url);
      return world.loadingUpdatesTo?.includes(url) ? { ...tab, status: "loading" } : tab;
    },
  };
  const scripting = {
    async executeScript({ func, args }) {
      const arg = args[0] || {};
      state.scripts.push({ name: func.name, arg });
      if (func.name === "readXhsSearchAndTopics") {
        if (arg.action === "submit-search") {
          go(buildSearchUrl(arg.keyword || "", { sort: world.submitSearchSort || arg.sort || "general" }));
          return [{ result: { ...searchView({ ...arg, action: "read" }), action: "submit-search", searchSubmitted: true, modalOpen: false } }];
        }
        if (arg.action === "select-sort") {
          if (world.throwSortSelections?.includes(arg.sort)) {
            throw new Error("The frame was removed.");
          }
          if (world.abortSortSelections?.includes(arg.sort)) {
            const aborted = new Error("已停止。");
            aborted.name = "AbortError";
            throw aborted;
          }
          if (world.haltSortSelections?.includes(arg.sort)) {
            return [{ result: { ...searchView(arg), action: "select-sort", sortSelected: false, sortChanged: false, riskSignal: { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码" } } }];
          }
          const inert = world.inertSortSelections?.includes(arg.sort);
          const sortSelected = !world.failSortSelections?.includes(arg.sort);
          const beforeSort = activeSort;
          if (sortSelected && !inert) activeSort = arg.sort || "general";
          if (sortSelected && inert && world.inertSortQueryNoise) {
            const noisy = new URL(state.tab.url);
            noisy.searchParams.set("x", "1");
            state.tab.url = noisy.href;
          }
          const result = { ...searchView(arg), action: "select-sort", sortSelected, sortChanged: activeSort !== beforeSort, sortLabel: activeSort };
          return [{ result }];
        }
        if (arg.action === "click-note") {
          const id = String(arg.noteId || "");
          const miss = Array.isArray(world.failClicks) && world.failClicks.includes(id);
          if (miss) return [{ result: { ...searchView(arg), action: "click-note", clicked: false, clickedNoteId: "", modalOpen: false } }];
          state.clicks.push(id);
          return [{ result: { ...searchView(arg), action: "click-note", clicked: true, clickedNoteId: id, modalOpen: false } }];
        }
        return [{ result: searchView(arg) }];
      }
      if (func.name === "readXhsNoteDetailAndComments") {
        const id = String(arg.expectedNoteId || "");
        const data = world.details?.[id] || detailFor(id);
        const closed = arg.action === "close-note";
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, modalOpen: !closed, closed, riskSignal: null, ...data, action: arg.action || "read" } }];
      }
      if (func.name === "inspectXhsPageStatus") {
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, hotTopics: [], warnings: [] } }];
      }
      throw new Error(`unexpected func ${func.name}`);
    },
  };
  const opts = {
    tab: state.tab,
    tabs,
    scripting,
    requireHost: allowHost,
    sleep: async () => {},
    random: () => 0.5,
    pacer,
    useModel: false,
    pacing: "fast",
  };
  return { state, opts };
}

function baseCriteria(extra = {}) {
  return { minLikes: 10, minComments: 0, includeAuthors: false, maxScrollRounds: 0, ...extra };
}

const CRM = {
  baseUrl: "https://crm.example.test",
  identity: { tenantId: "42", userId: "7", identify: "0" },
  industryCode: "6",
};

function crmIdentityResponse() {
  return Response.json({ ok: true, data: CRM.identity });
}

await test("跨轮去重：0 线索笔记也会记入账本，下一轮跳过并继续下翻", async () => {
  const noteA = "noteA001";
  const noteB = "noteB002";
  const noteC = "noteC003";
  const noteD = "noteD004";
  const storage = memoryStorage();
  const first = createHarness({
    search: {
      护肤: { notes: [note(noteA, "护肤询价", 900), note(noteB, "风景随拍", 800)] },
    },
    details: {
      [noteA]: detailFor(noteA, { content: "分享一下", comments: [comment("userAAAA1", "请问这个多少钱？求链接")] }),
      [noteB]: detailFor(noteB, { title: "天气不错", content: "今天阳光明媚出去走走", comments: [], commentsKnown: true }),
    },
  });
  const run1 = await runXhsLeadDiscovery({
    ...first.opts,
    storage,
    keywords: ["护肤"],
    sort: "general",
    criteria: baseCriteria({ maxNotes: 2 }),
  });
  assert.deepEqual(first.state.clicks, [noteA, noteB]);
  assert.equal(run1.details.some(item => item.noteId === noteB), true);
  assert.equal(run1.leads.some(lead => lead.sourceNoteId === noteB), false);
  assert.equal(run1.leads.some(lead => lead.sourceNoteId === noteA), true);
  const ledger1 = await loadXhsNoteLedger({ storage });
  assert.equal(ledger1.entries[noteA].status, "collected");
  assert.equal(ledger1.entries[noteB].status, "collected");

  const second = createHarness({
    search: {
      护肤: {
        notes: [note(noteA, "护肤询价", 900), note(noteB, "风景随拍", 800)],
        scrolls: [[note(noteC, "新帖面霜", 700), note(noteD, "新帖防晒", 600)]],
      },
    },
    details: {
      [noteC]: detailFor(noteC, { comments: [comment("userCCCC3", "哪里买")] }),
      [noteD]: detailFor(noteD, { comments: [comment("userDDDD4", "怎么买")] }),
    },
  });
  const progress = [];
  const run2 = await runXhsLeadDiscovery({
    ...second.opts,
    storage,
    keywords: ["护肤"],
    sort: "general",
    criteria: { minLikes: 10, minComments: 0, includeAuthors: false, maxNotes: 2 },
    onProgress: (info) => progress.push(info),
  });
  assert.deepEqual(second.state.clicks, [noteC, noteD]);
  assert.equal(second.state.clicks.includes(noteA), false);
  assert.equal(second.state.clicks.includes(noteB), false);
  assert.ok(second.state.scrolls.length >= 1);
  assert.equal(second.state.scripts.some(script => script.arg.action === "select-sort"), false);
  assert.equal(run2.summary.skippedPreviouslyCollected, 2);
  assert.deepEqual(run2.details.map(item => item.noteId), [noteC, noteD]);
  assert.ok(progress.every(item => item.stage !== "search" || !String(item.message).includes("自动切换")));
});

await test("省略 storage 时用 Chrome 本地存储记住 0 线索笔记并轮换排序", async () => {
  const oldNote = "chromeOld01";
  const fresh = "chromeNew01";
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local: memoryStorage() } } });
  try {
    const first = createHarness({ search: { 护肤: { notes: [note(oldNote, "没有线索")] } } });
    const run1 = await runXhsLeadDiscovery({
      ...first.opts,
      keywords: ["护肤"],
      sort: "auto",
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(first.state.clicks, [oldNote]);
    assert.deepEqual(run1.leads, []);
    assert.deepEqual(run1.summary.sortsTried, ["general"]);
    const ledger = await loadXhsNoteLedger();
    assert.equal(ledger.entries[oldNote].status, "collected");

    const second = createHarness({
      search: {
        护肤: {
          general: { notes: [note(oldNote, "旧笔记", 900)] },
          latest: { notes: [note(oldNote, "旧笔记", 900), note(fresh, "新笔记", 800)] },
        },
      },
    });
    const run2 = await runXhsLeadDiscovery({
      ...second.opts,
      keywords: ["护肤"],
      sort: "auto",
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(second.state.navigations, [buildSearchUrl("护肤", { sort: "latest" })]);
    assert.deepEqual(second.state.clicks, [fresh]);
    assert.deepEqual(run2.summary.sortsTried, ["latest"]);
    assert.equal(run2.summary.skippedPreviouslyCollected, 1);
  } finally {
    if (previousChrome) Object.defineProperty(globalThis, "chrome", previousChrome);
    else delete globalThis.chrome;
  }
});

await test("后端 CRM captures 注水后，已采集笔记在点击前被跳过", async () => {
  const seen = "noteCap01";
  const fresh = "noteFr001";
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, method: init.method || "GET" });
    if (href.endsWith("/api/identity")) return crmIdentityResponse();
    if (href.includes("/collected-notes/query")) return new Response("{}", { status: 404 });
    if (href.includes("/api/crm/captures")) {
      return Response.json({ items: [{ sourceNoteId: seen, capturedAt: new Date().toISOString() }] });
    }
    return new Response("{}", { status: 404 });
  };
  const { opts, state } = createHarness({
    search: { 护肤: { notes: [note(seen, "旧采集", 900), note(fresh, "新笔记", 800)] } },
    details: { [fresh]: detailFor(fresh, { comments: [comment("userFFFF6", "求链接")] }) },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: ["护肤"],
    fetchImpl,
    flowReleaseStatus: CRM,
    crm: { requestPermission: async () => true, baseUrl: CRM.baseUrl, flowReleaseStatus: CRM },
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.clicks, [fresh]);
  assert.equal(report.summary.backendDedupSynced, true);
  assert.equal(report.summary.backendDedupSource, "crm_captures");
  assert.equal(report.summary.skippedPreviouslyCollected, 1);
  assert.ok(calls.some(call => call.href.includes("/api/crm/captures") && call.method === "GET"));
});

for (const { name, allowWrite, confirmWrite, confirms, records } of [
  { name: "只读采集可水合 Tier 2，且不写入后端", allowWrite: false, confirmWrite: true, confirms: 0, records: 0 },
  { name: "未授权时默认不写入后端", confirms: 0, records: 0 },
  { name: "已授权但实时确认拒绝时不写入后端", allowWrite: true, confirmWrite: false, confirms: 1, records: 0 },
  { name: "已授权且实时确认通过后写入后端", allowWrite: true, confirmWrite: true, confirms: 1, records: 1 },
  { name: "手动采集授权后，无实时确认回调也可写入后端", allowWrite: true, confirms: 0, records: 1 },
]) {
  await test(name, async () => {
    const seen = "noteTier2Old";
    const fresh = "noteTier2New";
    const calls = [];
    let confirmCalls = 0;
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      calls.push({ path, method: init.method, body: init.body });
      if (path === "/api/identity") return crmIdentityResponse();
      if (path.endsWith("/collected-notes/query")) {
        return Response.json({ ok: true, data: { notes: [{ noteId: seen, status: "collected", at: Date.now() }] } });
      }
      if (path.endsWith("/collected-notes/record")) return Response.json({ ok: true, data: { synced: 1 } });
      throw new Error(`unexpected ${path}`);
    };
    const { opts, state } = createHarness({
      search: { 护肤: { notes: [note(seen, "旧采集", 900), note(fresh, "新笔记", 800)] } },
    });
    const storage = memoryStorage();
    const report = await runXhsLeadDiscovery({
      ...opts,
      storage,
      keywords: ["护肤"],
      fetchImpl,
      flowReleaseStatus: CRM,
      crm: { requestPermission: async () => true },
      criteria: baseCriteria({ maxNotes: 1 }),
      allowBackendDedupWrite: allowWrite,
      confirmBackendDedupWrite: confirmWrite === undefined ? undefined : async () => {
        confirmCalls += 1;
        return confirmWrite;
      },
    });
    assert.deepEqual(state.clicks, [fresh]);
    assert.equal(report.summary.backendDedupSynced, true);
    assert.equal(report.summary.backendDedupSource, "collected_notes");
    const ledger = await loadXhsNoteLedger({ storage, flowReleaseStatus: CRM });
    assert.equal(ledger.entries[fresh].status, "collected");
    assert.equal(confirmCalls, confirms);
    const writes = calls.filter(call => call.path === "/api/crm/xhs/collected-notes/record");
    assert.equal(writes.length, records);
    for (const write of writes) {
      assert.equal(write.method, "POST");
      assert.deepEqual(JSON.parse(write.body).notes.map(item => item.noteId), [fresh]);
    }
  });
}

await test("只读 Relay 按已验证账号隔离本地账本，且不调用后端", async () => {
  const storage = memoryStorage();
  const firstId = "noteRelayA";
  const secondId = "noteRelayB";
  const calls = [];
  const collect = async (userId, ids) => {
    const { opts, state } = createHarness({
      search: { 护肤: { notes: ids.map((id, i) => note(id, id, 900 - i * 100)) } },
    });
    const report = await runXhsLeadDiscovery({
      ...opts,
      storage,
      keywords: ["护肤"],
      criteria: baseCriteria({ maxNotes: 1 }),
      flowReleaseStatus: CRM,
      dedupScopeStatus: {
        baseUrl: "https://relay.example.test",
        identity: { ...CRM.identity, userId },
        readOnlyRelay: true,
      },
      crm: { requestPermission: async pattern => { calls.push(pattern); return true; } },
      fetchImpl: async url => { calls.push(String(url)); return crmIdentityResponse(); },
      syncBackendDedup: true,
      allowBackendDedupWrite: true,
      confirmBackendDedupWrite: async () => { calls.push("confirm"); return true; },
    });
    assert.equal(report.summary.backendDedupSynced, false);
    return { clicks: state.clicks, skipped: report.summary.skippedPreviouslyCollected };
  };
  assert.deepEqual(await collect("71", [firstId]), { clicks: [firstId], skipped: 0 });
  assert.deepEqual(await collect("72", [secondId]), { clicks: [secondId], skipped: 0 });
  assert.deepEqual(await collect("71", [firstId, secondId]), { clicks: [secondId], skipped: 1 });
  assert.deepEqual(calls, []);
});

await test("后端同步失败不会让本轮采集失败", async () => {
  const fresh = "noteOk009";
  const { opts, state } = createHarness({
    search: { 护肤: { notes: [note(fresh, "仍可采集", 500)] } },
    details: { [fresh]: detailFor(fresh) },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: ["护肤"],
    flowReleaseStatus: CRM,
    fetchImpl: async () => { throw new Error("backend down"); },
    crm: { requestPermission: async () => true },
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(report.ok, true);
  assert.deepEqual(state.clicks, [fresh]);
  assert.equal(report.summary.backendDedupSynced, false);
});

await test("excludeNoteIds 会跳过指定笔记", async () => {
  const skipped = "noteEx001";
  const kept = "noteOk001";
  const { opts, state } = createHarness({
    search: { 护肤: { notes: [note(skipped, "排除", 900), note(kept, "保留", 800)] } },
    details: { [kept]: detailFor(kept) },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: ["护肤"],
    excludeNoteIds: [skipped],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.clicks, [kept]);
  assert.equal(report.summary.skippedPreviouslyCollected, 1);
});

await test("综合排序被已采集帖子占满时自动回退到最新", async () => {
  const oldNote = "noteOld01";
  const fresh = "noteNew01";
  const storage = memoryStorage();
  const seeded = createHarness({
    search: { 护肤: { general: { notes: [note(oldNote, "旧综合", 900)] } } },
    details: { [oldNote]: detailFor(oldNote) },
  });
  await runXhsLeadDiscovery({
    ...seeded.opts,
    storage,
    keywords: ["护肤"],
    sort: "general",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  const { opts, state } = createHarness({
    search: {
      护肤: {
        general: { notes: [note(oldNote, "旧综合", 900)] },
        latest: { notes: [note(fresh, "最新新帖", 700)] },
      },
    },
    details: { [fresh]: detailFor(fresh, { comments: [comment("userNEW001", "多少钱")] }) },
  });
  const progress = [];
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage,
    keywords: ["护肤"],
    sort: "general",
    criteria: baseCriteria({ maxNotes: 1 }),
    onProgress: (info) => progress.push(info.message),
  });
  assert.deepEqual(state.clicks, [fresh]);
  assert.ok(state.scripts.some(script => script.arg.action === "select-sort" && script.arg.sort === "latest"));
  assert.ok(progress.some(message => message.includes("当前排序多为已采集帖子，自动切换「最新」继续发现新帖")));
  assert.deepEqual(report.summary.sortsTried, ["general", "latest"]);
  assert.equal(report.summary.effectiveSort, "latest");
});

await test("页面排序未切换时，导航到回退排序并从该页面采集", async () => {
  const oldNote = "sortOld01";
  const fresh = "sortNew01";
  const keyword = "护肤";
  const { opts, state } = createHarness({
    failSortSelections: ["latest"],
    search: {
      [keyword]: {
        general: { notes: [note(oldNote, "已采集笔记")] },
        latest: { notes: [note(fresh, "最新笔记")] },
      },
    },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.ok(state.scripts.some(script => script.arg.action === "select-sort" && script.arg.sort === "latest"));
  assert.deepEqual(state.navigations, [buildSearchUrl(keyword), buildSearchUrl(keyword, { sort: "latest" })]);
  assert.deepEqual(state.clicks, [fresh]);
  assert.deepEqual(report.summary.sortsTried, ["general", "latest"]);
  assert.equal(report.summary.effectiveSort, "latest");
});

await test("回退导航仍停在原页面时，不重读信息流或记录回退排序", async () => {
  const oldNote = "sortStale01";
  const keyword = "护肤";
  const fallbackUrl = buildSearchUrl(keyword, { sort: "latest" });
  const { opts, state } = createHarness({
    failSortSelections: ["latest"],
    ignoreUpdatesTo: [fallbackUrl],
    search: { [keyword]: { notes: [note(oldNote, "已采集笔记")] } },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.tabUpdates, [fallbackUrl]);
  assert.deepEqual(state.navigations, [buildSearchUrl(keyword)]);
  assert.deepEqual(state.scripts.filter(script => script.arg.action === "read").map(script => script.arg.sort), ["general"]);
  assert.deepEqual(report.summary.sortsTried, ["general"]);
  assert.equal(report.summary.effectiveSort, "general");
});

for (const { name, reloaded } of [
  { name: "无 sort 参数的最新信息流点击综合无效，同址导航失败时不记录切换", reloaded: false },
  { name: "无 sort 参数的最新信息流点击综合无效，同址导航后采集综合新帖", reloaded: true },
]) {
  await test(name, async () => {
    const oldNote = "sortSpaOld01";
    const fresh = "sortSpaNew01";
    const keyword = "护肤";
    const generalUrl = buildSearchUrl(keyword);
    const { opts, state } = createHarness({
      url: XHS_EXPLORE_URL,
      submitSearchSort: "general",
      inertSortSelections: ["general"],
      ignoreUpdatesTo: reloaded ? [] : [generalUrl],
      loadingUpdatesTo: reloaded ? [generalUrl] : [],
      search: {
        [keyword]: {
          general: { notes: [note(fresh, "综合新笔记")] },
          latest: { notes: [note(oldNote, "最新已采集笔记")] },
        },
      },
    });
    const report = await runXhsLeadDiscovery({
      ...opts,
      storage: memoryStorage(),
      keywords: [keyword],
      sort: "latest",
      excludeNoteIds: [oldNote],
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    const expectedSorts = reloaded ? ["latest", "general"] : ["latest"];
    assert.deepEqual(state.navigations, reloaded ? [generalUrl, generalUrl] : [generalUrl]);
    assert.deepEqual(state.tabUpdates, [generalUrl]);
    assert.deepEqual(state.scripts.filter(script => script.arg.action === "select-sort").map(script => script.arg.sort), ["latest", "general"]);
    const feedReads = state.scripts.filter(script => script.arg.action === "read" && script.arg.expectedUrl);
    assert.deepEqual(feedReads.map(script => script.arg.sort), expectedSorts);
    assert.deepEqual(state.clicks, reloaded ? [fresh] : []);
    assert.deepEqual(report.summary.sortsTried, expectedSorts);
    assert.equal(report.summary.effectiveSort, expectedSorts.at(-1));
  });
}

await test("首次搜索的非综合排序点击无效时，导航到排序 URL 再采集", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const oldNote = "initialOld01";
  const fresh = "initialNew01";
  const { opts, state } = createHarness({
    url: XHS_EXPLORE_URL,
    submitSearchSort: "general",
    inertSortSelections: ["latest"],
    search: {
      [keyword]: {
        general: { notes: [note(oldNote, "综合旧笔记")] },
        latest: { notes: [note(fresh, "最新新笔记")] },
      },
    },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "latest",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.navigations, [generalUrl, latestUrl]);
  assert.deepEqual(state.tabUpdates, [latestUrl]);
  assert.deepEqual(state.clicks, [fresh]);
  assert.deepEqual(report.details.map(item => item.noteId), [fresh]);
  assert.deepEqual(report.summary.sortsTried, ["latest"]);
  assert.equal(report.summary.effectiveSort, "latest");
});

await test("首次排序与回退导航都未生效时，不记录排序或读取旧信息流", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const storage = memoryStorage();
  const { opts, state } = createHarness({
    url: XHS_EXPLORE_URL,
    submitSearchSort: "general",
    inertSortSelections: ["latest"],
    ignoreUpdatesTo: [latestUrl, generalUrl],
    search: { [keyword]: { notes: [note("initialStale01", "综合旧笔记")] } },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage,
    keywords: [keyword],
    sort: "latest",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.tabUpdates, [latestUrl, generalUrl]);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(report.summary.sortsTried, []);
  assert.equal(report.summary.effectiveSort, null);
  assert.equal((await loadXhsKeywordRotationState({ storage })).keywords[keyword], undefined);
});

await test("已采集帖子占满且换排序仍无新帖时给出去重提示", async () => {
  const oldNote = "noteOld99";
  const storage = memoryStorage();
  const seeded = createHarness({
    search: { 护肤: { notes: [note(oldNote, "旧帖", 900)] } },
    details: { [oldNote]: detailFor(oldNote) },
  });
  await runXhsLeadDiscovery({
    ...seeded.opts, storage, keywords: ["护肤"], criteria: baseCriteria({ maxNotes: 1 }),
  });
  const { opts } = createHarness({
    search: { 护肤: { notes: [note(oldNote, "旧帖", 900)] } },
  });
  const report = await runXhsLeadDiscovery({
    ...opts, storage, keywords: ["护肤"], sort: "general", criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(report.details.length, 0);
  assert.ok(report.warnings.some(warning => warning.includes(`本轮跳过了 ${report.summary.skippedPreviouslyCollected} 篇已采集帖子`)));
  assert.equal(report.warnings.includes("没有符合条件的笔记。"), false);
});

await test("sort=auto 跨轮轮换 general → latest → hot", async () => {
  const storage = memoryStorage();
  const sorts = [];
  const feeds = [
    ["general", "autoG001"],
    ["latest", "autoL001"],
    ["hot", "autoH001"],
  ];
  for (const [expected, id] of feeds) {
    const { opts, state } = createHarness({
      search: {
        轮换: {
          general: { notes: [note("autoG001", "综合", 500)] },
          latest: { notes: [note("autoL001", "最新", 500)] },
          hot: { notes: [note("autoH001", "最热", 500)] },
        },
      },
      details: {
        autoG001: detailFor("autoG001"),
        autoL001: detailFor("autoL001"),
        autoH001: detailFor("autoH001"),
      },
    });
    const report = await runXhsLeadDiscovery({
      ...opts,
      storage,
      keywords: ["轮换"],
      sort: "auto",
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    sorts.push(report.summary.effectiveSort);
    assert.deepEqual(report.summary.sortsTried, [expected]);
    assert.deepEqual(state.clicks, [id]);
  }
  assert.deepEqual(sorts, ["general", "latest", "hot"]);
  const rotation = await loadXhsKeywordRotationState({ storage });
  assert.equal(rotation.keywords["轮换"].lastSort, "hot");
});

await test("连续耗尽并回退时，自动排序按主排序完成一轮并回到综合", async () => {
  const storage = memoryStorage();
  const keyword = "耗尽轮换";
  const oldNote = "sortSeen01";
  const expectedSorts = [
    ["general", "latest"],
    ["latest", "general"],
    ["hot", "latest"],
    ["general", "latest"],
  ];
  for (const [primary, fallback] of expectedSorts) {
    const { opts, state } = createHarness({
      failSortSelections: [fallback],
      search: { [keyword]: { notes: [note(oldNote, "所有排序均已采集")] } },
    });
    const report = await runXhsLeadDiscovery({
      ...opts,
      storage,
      keywords: [keyword],
      sort: "auto",
      excludeNoteIds: [oldNote],
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(state.navigations, [primary, fallback].map(sort => buildSearchUrl(keyword, { sort })));
    assert.deepEqual(report.summary.sortsTried, [primary, fallback]);
    assert.equal(report.details.length, 0);
    const rotation = await loadXhsKeywordRotationState({ storage });
    assert.equal(rotation.keywords[keyword].lastSort, primary);
  }
});

await test("多关键词按剩余名额平分，并在下一轮轮换起始词", async () => {
  const storage = memoryStorage();
  const keywords = ["口红", "面霜", "防晒"];
  const pack = (prefix) => [1, 2, 3, 4].map(index => note(`${prefix}${index}`, `${prefix}${index}`, 1000 - index * 100));
  const details = {};
  for (const id of [...pack("kouh"), ...pack("mian"), ...pack("fang")]) details[id.noteId] = detailFor(id.noteId);
  const first = createHarness({
    search: { 口红: { notes: pack("kouh") }, 面霜: { notes: pack("mian") }, 防晒: { notes: pack("fang") } },
    details,
  });
  const run1 = await runXhsLeadDiscovery({
    ...first.opts,
    storage,
    keywords,
    sort: "general",
    criteria: baseCriteria({ maxNotes: 9 }),
  });
  const idsFor = (keyword) => run1.details.filter(item => item.searchKeyword === keyword).map(item => item.noteId);
  assert.deepEqual(idsFor("口红"), ["kouh1", "kouh2", "kouh3"]);
  assert.deepEqual(idsFor("面霜"), ["mian1", "mian2", "mian3"]);
  assert.deepEqual(idsFor("防晒"), ["fang1", "fang2", "fang3"]);
  assert.equal(run1.details.some(item => item.noteId === "kouh4"), false);
  assert.ok(first.state.navigations[0].includes(encodeURIComponent("口红")));

  const second = createHarness({
    search: { 口红: { notes: pack("kouB") }, 面霜: { notes: pack("miaB") }, 防晒: { notes: pack("fanB") } },
    details: Object.fromEntries([...pack("kouB"), ...pack("miaB"), ...pack("fanB")].map(item => [item.noteId, detailFor(item.noteId)])),
  });
  await runXhsLeadDiscovery({
    ...second.opts,
    storage,
    keywords,
    sort: "general",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.ok(second.state.navigations[0].includes(encodeURIComponent("面霜")));
});

await test("dedup=false 时重新采集已经见过的笔记", async () => {
  const id = "redo0001";
  const storage = memoryStorage();
  const world = () => createHarness({
    search: { 护肤: { notes: [note(id, "重复帖", 500)] } },
    details: { [id]: detailFor(id) },
  });
  const first = world();
  await runXhsLeadDiscovery({
    ...first.opts, storage, keywords: ["护肤"], criteria: baseCriteria({ maxNotes: 1 }),
  });
  const second = world();
  const report = await runXhsLeadDiscovery({
    ...second.opts, storage, keywords: ["护肤"], dedup: false, criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(second.state.clicks, [id]);
  assert.equal(report.details[0].noteId, id);
  assert.equal(report.summary.skippedPreviouslyCollected, 0);
});

await test("failed 笔记下一轮可以重试，不会被永久跳过", async () => {
  const id = "noteFail1";
  const storage = memoryStorage();
  const failed = createHarness({
    failClicks: [id],
    search: { 护肤: { notes: [note(id, "打不开", 500)] } },
    details: { [id]: detailFor(id) },
  });
  const run1 = await runXhsLeadDiscovery({
    ...failed.opts, storage, keywords: ["护肤"], criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(run1.details.length, 0);
  assert.deepEqual(failed.state.clicks, []);
  const ledger = await loadXhsNoteLedger({ storage });
  assert.equal(ledger.entries[id].status, "failed");
  assert.equal(ledger.skipIds.has(id), false);

  const retry = createHarness({
    search: { 护肤: { notes: [note(id, "打不开", 500)] } },
    details: { [id]: detailFor(id, { comments: [comment("userRetry", "求链接")] }) },
  });
  const run2 = await runXhsLeadDiscovery({
    ...retry.opts, storage, keywords: ["护肤"], criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(retry.state.clicks, [id]);
  assert.equal(run2.details[0].noteId, id);
  const ledger2 = await loadXhsNoteLedger({ storage });
  assert.equal(ledger2.entries[id].status, "collected");
});

function fallbackSortWorld(keyword, oldNote, fresh) {
  return {
    search: {
      [keyword]: {
        general: { notes: [note(oldNote, "已采集笔记")] },
        latest: { notes: [note(fresh, "最新笔记")] },
      },
    },
    details: {
      [fresh]: detailFor(fresh, { comments: [comment("userFresh1", "多少钱")] }),
    },
  };
}

await test("select-sort 脚本注入被拒绝时回退到排序 URL 并继续采集", async () => {
  const oldNote = "injectOld1";
  const fresh = "injectNew1";
  const keyword = "护肤";
  const { opts, state } = createHarness({
    ...fallbackSortWorld(keyword, oldNote, fresh),
    throwSortSelections: ["latest"],
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.ok(state.scripts.some(script => script.arg.action === "select-sort" && script.arg.sort === "latest"));
  assert.deepEqual(state.navigations, [buildSearchUrl(keyword), buildSearchUrl(keyword, { sort: "latest" })]);
  assert.deepEqual(state.clicks, [fresh]);
  assert.deepEqual(report.details.map(item => item.noteId), [fresh]);
  assert.deepEqual(report.summary.sortsTried, ["general", "latest"]);
  assert.equal(report.summary.halted, undefined);
});

await test("首次最新排序点击只改无关参数时，仍导航到最新 URL 再采集", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const oldNote = "noiseOld01";
  const fresh = "noiseNew01";
  const { opts, state } = createHarness({
    url: XHS_EXPLORE_URL,
    submitSearchSort: "general",
    inertSortSelections: ["latest"],
    inertSortQueryNoise: true,
    search: {
      [keyword]: {
        general: { notes: [note(oldNote, "综合旧笔记")] },
        latest: { notes: [note(fresh, "最新新笔记")] },
      },
    },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "latest",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.navigations, [generalUrl, latestUrl]);
  assert.deepEqual(state.tabUpdates, [latestUrl]);
  assert.deepEqual(state.clicks, [fresh]);
  assert.deepEqual(report.details.map(item => item.noteId), [fresh]);
  assert.deepEqual(report.summary.sortsTried, ["latest"]);
  assert.equal(report.summary.effectiveSort, "latest");
});

await test("首次最新排序点击只改无关参数且导航被拒绝时，不把综合结果记成最新", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const generalNote = "noiseStale1";
  const { opts, state } = createHarness({
    url: XHS_EXPLORE_URL,
    submitSearchSort: "general",
    inertSortSelections: ["latest"],
    inertSortQueryNoise: true,
    ignoreUpdatesTo: [latestUrl, generalUrl],
    search: {
      [keyword]: {
        general: { notes: [note(generalNote, "综合旧笔记")] },
        latest: { notes: [note("noiseFresh1", "最新新笔记")] },
      },
    },
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "latest",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.tabUpdates, [latestUrl, generalUrl]);
  assert.deepEqual(state.clicks, []);
  assert.deepEqual(report.details, []);
  assert.deepEqual(report.summary.sortsTried, []);
  assert.equal(report.summary.effectiveSort, null);
});

await test("回退最新排序点击只改无关参数时，仍导航到最新 URL 再采集", async () => {
  const keyword = "护肤";
  const oldNote = "noiseFbOld1";
  const fresh = "noiseFbNew1";
  const { opts, state } = createHarness({
    ...fallbackSortWorld(keyword, oldNote, fresh),
    inertSortSelections: ["latest"],
    inertSortQueryNoise: true,
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.navigations, [buildSearchUrl(keyword), buildSearchUrl(keyword, { sort: "latest" })]);
  assert.deepEqual(state.clicks, [fresh]);
  assert.deepEqual(report.details.map(item => item.noteId), [fresh]);
  assert.deepEqual(report.summary.sortsTried, ["general", "latest"]);
  assert.equal(report.summary.effectiveSort, "latest");
});

await test("回退最新排序点击只改无关参数且导航被拒绝时，不把综合结果记成最新", async () => {
  const keyword = "护肤";
  const oldNote = "noiseFbStale";
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const { opts, state } = createHarness({
    search: { [keyword]: { notes: [note(oldNote, "综合旧笔记")] } },
    inertSortSelections: ["latest"],
    inertSortQueryNoise: true,
    ignoreUpdatesTo: [latestUrl],
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(state.tabUpdates, [latestUrl]);
  assert.deepEqual(state.navigations, [buildSearchUrl(keyword)]);
  assert.deepEqual(state.clicks, []);
  assert.equal(report.details.some(item => item.noteId === oldNote), false);
  assert.deepEqual(report.summary.sortsTried, ["general"]);
  assert.equal(report.summary.effectiveSort, "general");
});

await test("select-sort 未改变排序且信息流未变时回退到排序 URL", async () => {
  const oldNote = "inertOld01";
  const fresh = "inertNew01";
  const keyword = "护肤";
  const { opts, state } = createHarness({
    ...fallbackSortWorld(keyword, oldNote, fresh),
    inertSortSelections: ["latest"],
  });
  const report = await runXhsLeadDiscovery({
    ...opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  const sortScripts = state.scripts.filter(script => script.arg.action === "select-sort" && script.arg.sort === "latest");
  assert.equal(sortScripts.length, 1);
  const verifyRead = state.scripts.find(script => script.arg.action === "read" && script.arg.sort === "latest");
  assert.ok(verifyRead);
  assert.deepEqual(state.navigations, [buildSearchUrl(keyword), buildSearchUrl(keyword, { sort: "latest" })]);
  assert.deepEqual(state.clicks, [fresh]);
  assert.equal(report.summary.effectiveSort, "latest");
});

await test("select-sort 遇到熔断或中止时立即停止", async () => {
  const keyword = "护肤";
  const halted = createHarness({
    ...fallbackSortWorld(keyword, "haltOld01", "haltNew01"),
    haltSortSelections: ["latest"],
  });
  const haltedReport = await runXhsLeadDiscovery({
    ...halted.opts,
    storage: memoryStorage(),
    keywords: [keyword],
    excludeNoteIds: ["haltOld01"],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(haltedReport.ok, false);
  assert.equal(haltedReport.summary.halted, true);
  assert.equal(haltedReport.riskSignal.kind, "captcha");
  assert.deepEqual(halted.state.navigations, [buildSearchUrl(keyword)]);
  assert.deepEqual(halted.state.clicks, []);

  const aborted = createHarness({
    ...fallbackSortWorld(keyword, "abortOld1", "abortNew1"),
    abortSortSelections: ["latest"],
  });
  await assert.rejects(
    () => runXhsLeadDiscovery({
      ...aborted.opts,
      storage: memoryStorage(),
      keywords: [keyword],
      excludeNoteIds: ["abortOld1"],
      criteria: baseCriteria({ maxNotes: 1 }),
    }),
    (error) => error?.name === "AbortError",
  );
  assert.deepEqual(aborted.state.navigations, [buildSearchUrl(keyword)]);
  assert.equal(aborted.state.navigations.some(url => url === buildSearchUrl(keyword, { sort: "latest" })), false);
  assert.deepEqual(aborted.state.clicks, []);
});

await test("URL 已带目标 sort 参数但点击仅改无关参数且信息流未变时，初始与回退路径均触发导航而非误判成功", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const staleNote = "staleLatest01";
  const initial = createHarness({
    url: XHS_EXPLORE_URL,
    submitSearchSort: "latest",
    inertSortSelections: ["latest"],
    inertSortQueryNoise: true,
    ignoreUpdatesTo: [latestUrl, generalUrl],
    search: {
      [keyword]: {
        latest: { notes: [note(staleNote, "旧最新笔记")] },
      },
    },
  });
  const initialReport = await runXhsLeadDiscovery({
    ...initial.opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "latest",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(initial.state.tabUpdates, [latestUrl, generalUrl]);
  assert.deepEqual(initial.state.clicks, []);
  assert.deepEqual(initialReport.details, []);
  assert.deepEqual(initialReport.summary.sortsTried, []);
  assert.equal(initialReport.summary.effectiveSort, null);

  // Fallback path: page already carries ?sort=time_descending while showing exhausted general notes,
  // and inert latest click only mutates an unrelated query param without changing feed.
  const oldNote = "fbSameSortOld1";
  const fallback = createHarness({
    url: XHS_EXPLORE_URL,
    submitSearchSort: "latest",
    inertSortSelections: ["latest"],
    inertSortQueryNoise: true,
    ignoreUpdatesTo: [latestUrl],
    search: {
      [keyword]: {
        general: { notes: [note(oldNote, "旧笔记")] },
        latest: { notes: [note(oldNote, "旧笔记")] },
      },
    },
  });
  const fallbackReport = await runXhsLeadDiscovery({
    ...fallback.opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "general",
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(fallback.state.tabUpdates, [latestUrl]);
  assert.deepEqual(fallback.state.clicks, []);
  assert.deepEqual(fallbackReport.summary.sortsTried, ["general"]);
  assert.equal(fallbackReport.summary.effectiveSort, "general");
});

await test("select-sort 未找到控件但返回已含目标 sort 的 URL 时，空导航不得误判成功", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  const makeWorld = (initialSort) => {
    const base = createHarness({
      url: XHS_EXPLORE_URL,
      submitSearchSort: "general",
      ignoreUpdatesTo: [latestUrl, generalUrl],
      search: {
        [keyword]: {
          general: { notes: [note("noCtrlOld1", "综合笔记")] },
          latest: { notes: [note("noCtrlOld1", "综合笔记")] },
        },
      },
    });
    const origExec = base.opts.scripting.executeScript;
    base.opts.scripting = {
      async executeScript(req) {
        const arg = req.args[0] || {};
        if (arg.action === "select-sort" && arg.sort === "latest") {
          base.state.tab = { ...base.state.tab, url: latestUrl };
          base.state.scripts.push({ name: req.func.name, arg });
          return [{ result: { ok: true, url: latestUrl, urlMatches: true, loggedIn: true, riskSignal: null, notes: [note("noCtrlOld1", "综合笔记")], hotTopics: [], warnings: [], action: "select-sort", sortSelected: false, sortChanged: false } }];
        }
        return origExec(req);
      },
    };
    return base;
  };
  const initH = makeWorld("latest");
  const initReport = await runXhsLeadDiscovery({
    ...initH.opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "latest",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(initH.state.clicks, []);
  assert.deepEqual(initReport.summary.sortsTried, []);
  assert.equal(initReport.summary.effectiveSort, null);

  const fbH = makeWorld("general");
  const fbReport = await runXhsLeadDiscovery({
    ...fbH.opts,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "general",
    excludeNoteIds: ["noCtrlOld1"],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(fbH.state.clicks, []);
  assert.deepEqual(fbReport.summary.sortsTried, ["general"]);
  assert.equal(fbReport.summary.effectiveSort, "general");
});

await test("select-sort 或校验 read 在页面已跳到目标 URL 后抛错时，空导航不得误判成功", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  for (const mode of ["throw-after-move", "throw-on-verify-read"]) {
    const makeHarness = () => {
      const base = createHarness({
        url: XHS_EXPLORE_URL,
        submitSearchSort: "general",
        ignoreUpdatesTo: [latestUrl, generalUrl],
        search: {
          [keyword]: {
            general: { notes: [note("errSortOld1", "综合笔记")] },
            latest: { notes: [note("errSortOld1", "综合笔记")] },
          },
        },
      });
      const origExec = base.opts.scripting.executeScript;
      let sawLatestSelect = false;
      base.opts.scripting = {
        async executeScript(req) {
          const arg = req.args[0] || {};
          if (arg.action === "select-sort" && arg.sort === "latest") {
            base.state.tab = { ...base.state.tab, url: latestUrl };
            base.state.scripts.push({ name: req.func.name, arg });
            sawLatestSelect = true;
            if (mode === "throw-after-move") throw new Error("The frame was removed.");
            return [{ result: { ok: true, url: latestUrl, urlMatches: true, loggedIn: true, riskSignal: null, notes: [note("errSortOld1", "综合笔记")], hotTopics: [], warnings: [], action: "select-sort", sortSelected: true, sortChanged: false } }];
          }
          if (mode === "throw-on-verify-read" && sawLatestSelect && arg.action === "read" && arg.sort === "latest") {
            sawLatestSelect = false;
            throw new Error("The frame was removed.");
          }
          return origExec(req);
        },
      };
      return base;
    };

    const initH = makeHarness();
    const initReport = await runXhsLeadDiscovery({
      ...initH.opts,
      storage: memoryStorage(),
      keywords: [keyword],
      sort: "latest",
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(initH.state.clicks, []);
    assert.deepEqual(initReport.summary.sortsTried, []);
    assert.equal(initReport.summary.effectiveSort, null);

    const fbH = makeHarness();
    const fbReport = await runXhsLeadDiscovery({
      ...fbH.opts,
      storage: memoryStorage(),
      keywords: [keyword],
      sort: "general",
      excludeNoteIds: ["errSortOld1"],
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(fbH.state.clicks, []);
    assert.deepEqual(fbReport.summary.sortsTried, ["general"]);
    assert.equal(fbReport.summary.effectiveSort, "general");
  }
});

await test("目标标签页已处于 loading 或首次 tabs.get 失败时，空导航不得误判为排序成功", async () => {
  const keyword = "护肤";
  const generalUrl = buildSearchUrl(keyword);
  const latestUrl = buildSearchUrl(keyword, { sort: "latest" });
  for (const mode of ["already-loading", "first-get-rejects", "pending-target-url", "pending-noisy-target-url"]) {
    const noisyLatestUrl = `${latestUrl}&x=1`;
    const pendingHref = mode === "pending-noisy-target-url" ? noisyLatestUrl : latestUrl;
    const isPendingMode = mode === "pending-target-url" || mode === "pending-noisy-target-url";
    const makeHarness = () => {
      const base = createHarness({
        url: XHS_EXPLORE_URL,
        submitSearchSort: "general",
        ignoreUpdatesTo: [latestUrl, generalUrl],
        search: {
          [keyword]: {
            general: { notes: [note("edgeNavOld1", "综合旧笔记")] },
            latest: { notes: [note("edgeNavOld1", "综合旧笔记")] },
          },
        },
      });
      const origExec = base.opts.scripting.executeScript;
      const origGet = base.opts.tabs.get;
      let movedToLatest = false;
      let rejectNextGet = false;
      let pendingCompleted = false;
      base.opts.scripting = {
        async executeScript(req) {
          const arg = req.args[0] || {};
          if (arg.action === "select-sort" && arg.sort === "latest") {
            movedToLatest = true;
            rejectNextGet = mode === "first-get-rejects";
            base.state.tab = {
              ...base.state.tab,
              url: isPendingMode ? generalUrl : latestUrl,
              ...(isPendingMode ? { pendingUrl: pendingHref } : {}),
              status: mode === "already-loading" || isPendingMode ? "loading" : "complete",
            };
            base.state.scripts.push({ name: req.func.name, arg });
            throw new Error("The frame was removed.");
          }
          return origExec(req);
        },
      };
      base.opts.tabs = {
        ...base.opts.tabs,
        async get(id) {
          if (rejectNextGet) {
            rejectNextGet = false;
            throw new Error("tab get failed");
          }
          const current = await origGet(id);
          if (movedToLatest && mode === "already-loading" && current) {
            return { ...current, status: "loading" };
          }
          if (movedToLatest && isPendingMode && current) {
            if (!pendingCompleted) {
              pendingCompleted = true;
              return { ...current, url: generalUrl, pendingUrl: pendingHref, status: "loading" };
            }
            return { ...current, url: pendingHref, pendingUrl: undefined, status: "complete" };
          }
          return current;
        },
      };
      return base;
    };

    const initH = makeHarness();
    const initReport = await runXhsLeadDiscovery({
      ...initH.opts,
      storage: memoryStorage(),
      keywords: [keyword],
      sort: "latest",
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(initH.state.clicks, []);
    assert.deepEqual(initReport.summary.sortsTried, []);
    assert.equal(initReport.summary.effectiveSort, null);

    const fbH = makeHarness();
    const fbReport = await runXhsLeadDiscovery({
      ...fbH.opts,
      storage: memoryStorage(),
      keywords: [keyword],
      sort: "general",
      excludeNoteIds: ["edgeNavOld1"],
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.deepEqual(fbH.state.clicks, []);
    assert.deepEqual(fbReport.summary.sortsTried, ["general"]);
    assert.equal(fbReport.summary.effectiveSort, "general");
  }
});

await test("落地页 /search_result/ 带尾斜杠时，后台初始综合与回退最新排序均可正常采集且拒绝非搜索子路径", async () => {
  const keyword = "跨境独立站收款";
  const oldNote = "slashOld01";
  const freshNote = "slashNew01";
  const withTrailingSlash = (href) => {
    const parsed = new URL(href);
    if (parsed.pathname === "/search_result") parsed.pathname = "/search_result/";
    return parsed.href;
  };
  const makeSlashHarness = ({ redirectToNoteSubpath = false } = {}) => {
    const base = createHarness({
      ...fallbackSortWorld(keyword, oldNote, freshNote),
      failSortSelections: ["latest"],
    });
    const origCreate = base.opts.tabs.create;
    const origUpdate = base.opts.tabs.update;
    base.opts.tab = undefined;
    base.opts.tabs = {
      ...base.opts.tabs,
      async create(options) {
        const landed = redirectToNoteSubpath
          ? `https://www.xiaohongshu.com/search_result/noteSub123?keyword=${encodeURIComponent(keyword)}`
          : withTrailingSlash(options.url);
        const created = await origCreate({ ...options, url: landed });
        base.state.tab = { ...created, active: options.active === true };
        return { ...base.state.tab };
      },
      async update(id, options) {
        const landed = redirectToNoteSubpath
          ? `https://www.xiaohongshu.com/search_result/noteSub123?keyword=${encodeURIComponent(keyword)}`
          : withTrailingSlash(options.url);
        const updated = await origUpdate(id, { ...options, url: landed });
        base.state.tab = { ...updated, active: options.active === true };
        return { ...base.state.tab };
      },
    };
    return base;
  };

  // 1) 后台首轮 general + 回退 latest（均被小红书重定向为 /search_result/?...）
  const h = makeSlashHarness();
  const report = await runXhsLeadDiscovery({
    ...h.opts,
    background: true,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "auto",
    excludeNoteIds: [oldNote],
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.summary.sortsTried, ["general", "latest"]);
  assert.equal(report.summary.effectiveSort, "latest");
  assert.deepEqual(h.state.clicks, [freshNote]);
  assert.equal(report.details.length, 1);
  assert.equal(report.details[0].noteId, freshNote);
  assert.equal(report.warnings.some(w => w.includes("未能打开") || w.includes("未能切换")), false);
  assert.ok(h.state.navigations.every(url => new URL(url).pathname === "/search_result/"));

  // 2) 非搜索子路径（/search_result/noteSub123）仍被严格拒绝，不放宽路径校验
  const badSubpath = makeSlashHarness({ redirectToNoteSubpath: true });
  const badReport = await runXhsLeadDiscovery({
    ...badSubpath.opts,
    background: true,
    storage: memoryStorage(),
    keywords: [keyword],
    sort: "general",
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.deepEqual(badSubpath.state.clicks, []);
  assert.deepEqual(badReport.summary.sortsTried, []);
  assert.ok(badReport.warnings.some(w => w.includes(`未能打开「${keyword}」的「综合」排序`)));
});

await test("导航落地未通过排序校验但页内存在登录墙或验证码时，立即风控停机而非静默成功", async () => {
  const keyword = "跨境独立站收款";
  for (const risk of [
    { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码、滑块或安全限制拦截" },
    { kind: "login", code: "XHS_LOGIN_REQUIRED", reason: "出现登录墙或扫码登录拦截" },
  ]) {
    const base = createHarness({ search: { [keyword]: { notes: [] } } });
    const origCreate = base.opts.tabs.create;
    const origExec = base.opts.scripting.executeScript;
    base.opts.tab = undefined;
    base.opts.tabs = {
      ...base.opts.tabs,
      async create(options) {
        // 模拟落地 URL 携带异常 sort 参数导致 navigateKeywordSort 返回 null，但页面实为登录墙/验证码弹层
        const mismatched = `https://www.xiaohongshu.com/search_result/?keyword=${encodeURIComponent(keyword)}&sort=unexpected`;
        const created = await origCreate({ ...options, url: mismatched });
        base.state.tab = { ...created, active: options.active === true };
        return { ...base.state.tab };
      },
    };
    base.opts.scripting = {
      async executeScript(req) {
        if (req.func.name === "inspectXhsPageStatus") {
          base.state.scripts.push({ name: req.func.name, arg: req.args[0] });
          return [{ result: { ok: false, url: base.state.tab.url, urlMatches: true, loggedIn: false, riskSignal: risk, hotTopics: [], warnings: [risk.reason] } }];
        }
        return origExec(req);
      },
    };
    const report = await runXhsLeadDiscovery({
      ...base.opts,
      background: true,
      storage: memoryStorage(),
      keywords: [keyword],
      sort: "auto",
      criteria: baseCriteria({ maxNotes: 1 }),
    });
    assert.equal(report.ok, false);
    assert.equal(report.summary.halted, true);
    assert.equal(report.riskSignal?.kind, risk.kind);
    assert.equal(report.riskSignal?.code, risk.code);
    assert.deepEqual(base.state.clicks, []);
    assert.ok(base.state.scripts.some(script => script.name === "inspectXhsPageStatus"));
  }
});

await test("prod CRM captures 返回 404 时记录冷却，后续采集不再重复请求后端", async () => {
  const storage = memoryStorage();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, method: init.method || "GET" });
    if (href.endsWith("/api/identity")) return crmIdentityResponse();
    return new Response(JSON.stringify({ ok: false, error: "Not Found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  };
  const firstNote = "prodNote01";
  const secondNote = "prodNote02";
  const run1Harness = createHarness({
    search: { 护肤: { notes: [note(firstNote, "笔记1", 900)] } },
    details: { [firstNote]: detailFor(firstNote, { comments: [comment("userProd1", "求链接")] }) },
  });
  const report1 = await runXhsLeadDiscovery({
    ...run1Harness.opts,
    storage,
    keywords: ["护肤"],
    fetchImpl,
    flowReleaseStatus: CRM,
    crm: { requestPermission: async () => true, baseUrl: CRM.baseUrl, flowReleaseStatus: CRM },
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(report1.summary.backendDedupSynced, false);
  assert.equal(report1.summary.backendDedupSource, "crm_captures");
  const callsAfterRun1 = calls.length;
  assert.ok(callsAfterRun1 > 0);

  // Second run within cooldown should make zero remote HTTP calls while local dedup still skips firstNote.
  const run2Harness = createHarness({
    search: { 护肤: { notes: [note(firstNote, "笔记1", 900), note(secondNote, "笔记2", 800)] } },
    details: { [secondNote]: detailFor(secondNote, { comments: [comment("userProd2", "求报价")] }) },
  });
  const report2 = await runXhsLeadDiscovery({
    ...run2Harness.opts,
    storage,
    keywords: ["护肤"],
    fetchImpl,
    flowReleaseStatus: CRM,
    crm: { requestPermission: async () => true, baseUrl: CRM.baseUrl, flowReleaseStatus: CRM },
    criteria: baseCriteria({ maxNotes: 1 }),
  });
  assert.equal(calls.length, callsAfterRun1);
  assert.equal(report2.summary.backendDedupSynced, false);
  assert.deepEqual(run2Harness.state.clicks, [secondNote]);
  assert.equal(report2.summary.skippedPreviouslyCollected, 1);
});

console.log(`${passed} XHS runtime dedup tests passed`);
