import assert from "node:assert/strict";
import { runXhsLeadDiscovery } from "../runtime.js";
import { loadXhsKeywordRotationState, loadXhsNoteLedger } from "../note-ledger.js";
import { XHS_ORIGIN, buildSearchUrl } from "../routes.js";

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
    navigations: [],
    scrolls: [],
    progress: [],
  };
  const scrollIndex = {};
  const go = (url) => {
    state.tab = { ...state.tab, url, status: "complete", active: true };
    state.navigations.push(url);
    return { ...state.tab };
  };
  const feedOf = (keyword, sort) => {
    const bucket = world.search?.[keyword] || {};
    const chosen = bucket[sort] || bucket.general || bucket;
    if (chosen && (chosen.notes || chosen.scrolls)) return chosen;
    return { notes: [] };
  };
  const searchView = (arg) => {
    const sort = arg.sort || "general";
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
    async update(_id, { url }) { return go(url); },
  };
  const scripting = {
    async executeScript({ func, args }) {
      const arg = args[0] || {};
      state.scripts.push({ name: func.name, arg });
      if (func.name === "readXhsSearchAndTopics") {
        if (arg.action === "submit-search") {
          go(buildSearchUrl(arg.keyword || "", { sort: arg.sort || "general" }));
          return [{ result: { ...searchView({ ...arg, action: "read" }), action: "submit-search", searchSubmitted: true, modalOpen: false } }];
        }
        if (arg.action === "select-sort") {
          return [{ result: { ...searchView(arg), action: "select-sort", sortSelected: true, sortLabel: String(arg.sort || "") } }];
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

await test("后端 CRM captures 注水后，已采集笔记在点击前被跳过", async () => {
  const seen = "noteCap01";
  const fresh = "noteFr001";
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, method: init.method || "GET" });
    if (href.includes("/collected-notes/query")) return new Response("{}", { status: 404 });
    if (href.includes("/api/crm/captures")) {
      return Response.json({ items: [{ sourceNoteId: seen, capturedAt: new Date().toISOString() }] });
    }
    if (href.includes("/collected-notes/record")) return Response.json({ ok: true, data: { synced: 1 } });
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

console.log(`${passed} XHS runtime dedup tests passed`);
