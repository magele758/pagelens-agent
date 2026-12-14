import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  DEFAULT_COLLECTION_CRITERIA,
  DEFAULT_INTENT_KEYWORDS,
  extractAndRankLeads,
  filterAndRankNotes,
  mergeHotTopics,
  parseChineseCount,
  parseKeywordList,
  scoreLeadIntent,
  scoreNote,
  xhsLeadsToCsv,
} from "../scoring.js";
import {
  executeXhsOutreachAction,
  inspectXhsPageStatus,
  readXhsNoteDetailAndComments,
  readXhsSearchAndTopics,
} from "../page-extractors.js";

const ORIGIN = "https://www.xiaohongshu.com";

function revive(fn) {
  return new Function(`return (${fn.toString()});`)();
}

function mount(url, html) {
  const dom = new JSDOM(`<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`, {
    url,
    pretendToBeVisual: true,
  });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  return {
    window: dom.window,
    document: dom.window.document,
    run(fn, args) {
      return revive(fn)(args);
    },
    close() {
      if (previous === undefined) delete globalThis.document;
      else globalThis.document = previous;
      dom.window.close();
    },
  };
}

test("parseChineseCount reads Xiaohongshu count text", () => {
  assert.equal(parseChineseCount("1.2万"), 12000);
  assert.equal(parseChineseCount("3.5w"), 35000);
  assert.equal(parseChineseCount("3.5W"), 35000);
  assert.equal(parseChineseCount("10万+"), 100000);
  assert.equal(parseChineseCount("1.2万+"), 12000);
  assert.equal(parseChineseCount("1,234"), 1234);
  assert.equal(parseChineseCount("1.2 万"), 12000);
  assert.equal(parseChineseCount("2.5亿"), 250000000);
  assert.equal(parseChineseCount("8千"), 8000);
  assert.equal(parseChineseCount("1.5k"), 1500);
  assert.equal(parseChineseCount("  88 "), 88);
  assert.equal(parseChineseCount(12000), 12000);
  assert.equal(parseChineseCount("赞"), 0);
  assert.equal(parseChineseCount("抢首评"), 0);
  assert.equal(parseChineseCount(""), 0);
  assert.equal(parseChineseCount(null), 0);
  assert.equal(parseChineseCount(undefined), 0);
  assert.equal(parseChineseCount("赞1.2万"), 12000);
});

test("parseKeywordList splits, trims, and keeps the first occurrence", () => {
  assert.deepEqual(parseKeywordList(" 求链接，怎么买、求链接\n多少钱 "), ["求链接", "怎么买", "多少钱"]);
  assert.deepEqual(parseKeywordList([" 蹲 ", "蹲", "求带"]), ["蹲", "求带"]);
  assert.deepEqual(parseKeywordList(""), []);
  assert.deepEqual(parseKeywordList(null), []);
  assert.equal(DEFAULT_INTENT_KEYWORDS.includes("求链接"), true);
  assert.equal(DEFAULT_COLLECTION_CRITERIA.minLikes, 50);
  assert.equal(DEFAULT_COLLECTION_CRITERIA.includeAuthors, true);
  assert.throws(() => DEFAULT_INTENT_KEYWORDS.push("加微信"));
});

test("scoreNote qualifies list cards by likes and rechecks comments on detail", () => {
  const high = scoreNote({
    title: "夏季防晒 #防晒",
    content: "很好",
    likes: "1.2万",
    collects: 800,
    comments: 20,
    commentsKnown: true,
    hashtags: ["防晒"],
  }, { keywords: ["防晒"], minLikes: 50, minComments: 3 });
  assert.equal(high.qualified, true);
  assert.equal(high.qualityScore, 73);
  assert.equal(high.likes, 12000);
  assert.equal(high.comments, 20);
  assert.equal(high.keywordHits[0], "防晒");
  assert.ok(high.reasons.some(reason => reason.includes("点赞 12000，达到最低 50")));
  assert.ok(high.reasons.some(reason => reason.includes("命中话题关键词：防晒")));

  const unknown = scoreNote({ title: "清单", likes: 80, commentsKnown: false }, { minLikes: 50, minComments: 3, keywords: "不存在" });
  assert.equal(unknown.qualified, true);
  assert.equal(unknown.commentsKnown, false);
  assert.ok(unknown.reasons.some(reason => reason.includes("评论数未在列表展示，按点赞初筛放行")));

  const lowComments = scoreNote({ title: "清单", likes: 80, comments: 1, commentsKnown: true }, { minLikes: 50, minComments: 3 });
  assert.equal(lowComments.qualified, false);
  assert.ok(lowComments.reasons.some(reason => reason.includes("详情复核未通过")));

  const lowLikes = scoreNote({ title: "随便", likes: 10, commentsKnown: true, comments: 0 });
  assert.equal(lowLikes.qualified, false);
  assert.equal(lowLikes.qualityScore, 17);
  const base = { title: "笔记", collects: 0, commentsKnown: false };
  assert.ok(scoreNote({ ...base, likes: 1000 }).qualityScore > scoreNote({ ...base, likes: 100 }).qualityScore);
  assert.equal(scoreNote({ likes: "10万+", commentsKnown: false }).qualified, true);
  assert.equal(scoreNote().qualified, false);
});

test("filterAndRankNotes dedups, ranks, truncates, and falls back to liked notes", () => {
  const ranked = filterAndRankNotes([
    { noteId: "a1aaaa", title: "甲", likes: 100, commentsKnown: false },
    { noteId: "a1aaaa", title: "甲更全", likes: 500, url: "https://www.xiaohongshu.com/explore/a1aaaa?xsec_token=KEEP" },
    { noteId: "b2bbbb", title: "乙", likes: 10000, collects: 100, comments: 30, commentsKnown: true },
    { noteId: "c3cccc", title: "丙", likes: 10, commentsKnown: false },
    { url: "https://www.xiaohongshu.com/explore/same1111?xsec_token=A", likes: 20 },
    { url: "https://www.xiaohongshu.com/explore/same1111?xsec_token=B", likes: 90 },
  ], { minLikes: 50, minComments: 3, maxNotes: 2 });
  assert.deepEqual(ranked.notes.map(note => note.noteId), ["b2bbbb", "a1aaaa"]);
  assert.equal(ranked.notes[1].url.includes("xsec_token=KEEP"), true);
  assert.equal(ranked.notes[1].qualified, true);
  assert.equal(ranked.notes.every(note => note.qualityScore >= ranked.notes.at(-1).qualityScore), true);
  assert.equal(ranked.fallbackNotes.length, 0);
  assert.equal(ranked.stats.fallback, false);
  assert.equal(ranked.stats.duplicates >= 2, true);
  assert.equal(ranked.stats.qualified, 3);
  assert.equal(ranked.stats.returned, 2);
  assert.equal(ranked.stats.truncated, 1);

  const fallback = filterAndRankNotes([
    { noteId: "d4dddd", likes: 12, comments: 0, commentsKnown: true },
    { noteId: "e5eeee", likes: 0, commentsKnown: false },
    { noteId: "f6ffff", likes: "3", commentsKnown: true, comments: 1 },
  ], { minLikes: 50, minComments: 3, maxNotes: 8 });
  assert.deepEqual(fallback.notes, []);
  assert.deepEqual(fallback.fallbackNotes.map(note => note.noteId), ["d4dddd", "f6ffff"]);
  assert.equal(fallback.stats.fallback, true);
  assert.match(fallback.stats.fallbackReason, /降级/);

  const empty = filterAndRankNotes([{ noteId: "z9zzzz", likes: 0 }], { minLikes: 50 });
  assert.equal(empty.stats.fallback, false);
  assert.deepEqual(empty.fallbackNotes, []);
  assert.equal(filterAndRankNotes(null).stats.input, 0);
});

test("scoreLeadIntent separates high, medium, and watch", () => {
  const high = scoreLeadIntent("请问这个怎么买？求链接，多少钱");
  assert.equal(high.intentScore, 100);
  assert.equal(high.tier, "high");
  assert.deepEqual(high.hits, ["求链接", "怎么买", "多少钱", "请问"]);
  assert.equal(scoreLeadIntent("求链接").intentScore, 60);
  assert.equal(scoreLeadIntent("求链接").tier, "high");
  assert.equal(scoreLeadIntent("请问推荐呢").tier, "high");
  const medium = scoreLeadIntent("好用吗");
  assert.equal(medium.intentScore, 34);
  assert.equal(medium.tier, "medium");
  assert.equal(scoreLeadIntent("需要").tier, "watch");
  assert.equal(scoreLeadIntent("需要").intentScore, 26);
  assert.equal(scoreLeadIntent("哈哈笑死").intentScore, 0);
  assert.equal(scoreLeadIntent("").tier, "watch");
  assert.equal(scoreLeadIntent("？").intentScore, 16);
  assert.ok(scoreLeadIntent("求链接").reasons.some(reason => reason.includes("高意向")));
});

test("extractAndRankLeads merges people across notes and keeps the strongest intent", () => {
  const notes = [
    {
      noteId: "noteaaa1",
      url: "https://www.xiaohongshu.com/explore/noteaaa1",
      title: "夏季防晒清单",
      content: "随手记",
      hashtags: ["防晒"],
      likes: 500,
      collects: 20,
      commentCount: 4,
      commentsKnown: true,
      authorId: "author01",
      authorName: "作者甲",
      authorProfileUrl: "https://www.xiaohongshu.com/user/profile/author01",
      comments: [
        { userId: "user1001", nickname: "路人乙", profileUrl: "https://www.xiaohongshu.com/user/profile/user1001", text: "请问这个怎么买？求链接，多少钱", ipLocation: "上海", time: "昨天 12:30" },
        { userId: "user1001", nickname: "路人乙", text: "还有吗", ipLocation: "上海", time: "昨天 12:31" },
        { nickname: "路人丙", profileUrl: "https://www.xiaohongshu.com/user/profile/user1002", text: "哈哈笑死" },
      ],
    },
    {
      noteId: "notebbb2",
      url: "https://www.xiaohongshu.com/explore/notebbb2",
      title: "通勤包",
      content: "分享",
      hashtags: ["通勤"],
      likes: 80,
      commentCount: 3,
      commentsKnown: true,
      authorId: "author01",
      authorName: "作者甲",
      authorProfileUrl: "https://www.xiaohongshu.com/user/profile/author01",
      comments: [
        { profileUrl: "https://www.xiaohongshu.com/user/profile/user1001", nickname: "路人乙", text: "好用吗", ipLocation: "浙江", time: "今天" },
      ],
    },
    {
      noteId: "noteccc3",
      title: "低赞笔记",
      likes: 10,
      commentsKnown: true,
      comments: 1,
      authorName: "不该出现",
      commentsListIgnored: true,
      commentItems: [{ userId: "user9999", nickname: "不该出现", text: "求链接" }],
    },
  ];
  notes[2].comments = [{ userId: "user9999", nickname: "不该出现", text: "求链接" }];
  const report = extractAndRankLeads(notes, { minLikes: 50, minComments: 3, includeAuthors: true });
  assert.deepEqual(report.leads.map(lead => lead.userId), ["user1001", "user1002", "author01"]);
  const buyer = report.leads[0];
  assert.equal(buyer.role, "commenter");
  assert.equal(buyer.tier, "high");
  assert.equal(buyer.intentScore, 100);
  assert.equal(buyer.appearances, 3);
  assert.equal(buyer.recommendedChannel, "comment_reply");
  assert.equal(buyer.sourceNoteTitle, "夏季防晒清单");
  assert.equal(buyer.sourceNoteId, "noteaaa1");
  assert.equal(buyer.matchedTopic, "防晒");
  assert.deepEqual(buyer.matchedTopics, ["防晒", "通勤"]);
  assert.equal(buyer.commentExcerpt.includes("求链接"), true);
  assert.equal(buyer.ipLocation, "上海");
  assert.equal(buyer.commentTime, "昨天 12:30");
  assert.equal(report.leads[1].role, "commenter");
  assert.equal(report.leads[1].tier, "watch");
  assert.equal(report.leads[2].role, "author");
  assert.equal(report.leads[2].recommendedChannel, "dm");
  assert.equal(report.leads[2].appearances, 2);
  assert.deepEqual(report.summary, {
    totalLeads: 3,
    highIntent: 1,
    mediumIntent: 0,
    watchIntent: 2,
    commenterLeads: 2,
    authorLeads: 1,
  });

  const authorsOff = extractAndRankLeads(notes, { minLikes: 50, minComments: 3, includeAuthors: false });
  assert.equal(authorsOff.summary.authorLeads, 0);
  assert.equal(authorsOff.leads.some(lead => lead.userId === "author01"), false);

  const preview = extractAndRankLeads([{
    noteId: "listed01",
    title: "只看到赞",
    likes: 100,
    commentsKnown: false,
    authorName: "作者乙",
    authorId: "author02",
  }, {
    noteId: "listed02",
    title: "评论已读到",
    likes: 100,
    commentsKnown: true,
    commentCount: 2,
    authorName: "作者丙",
    authorId: "author03",
    comments: [{ nickname: "小明", text: "求链接" }, { nickname: "小明", text: "好用吗" }],
  }], { minComments: 2 });
  assert.equal(preview.leads.find(lead => lead.nickname === "小明").appearances, 2);
  assert.equal(preview.leads.some(lead => lead.userId === "author02"), true);
  assert.equal(preview.summary.authorLeads, 2);

  const blocked = extractAndRankLeads([{
    noteId: "detail01",
    title: "详情复核",
    likes: 100,
    comments: [{ nickname: "小明", text: "求链接" }],
    commentCount: 1,
    commentsKnown: true,
  }]);
  assert.equal(blocked.summary.totalLeads, 0);
  assert.deepEqual(extractAndRankLeads(null).summary, {
    totalLeads: 0, highIntent: 0, mediumIntent: 0, watchIntent: 0, commenterLeads: 0, authorLeads: 0,
  });
});

test("mergeHotTopics normalizes hashes and ranks by frequency", () => {
  const merged = mergeHotTopics(
    ["#穿搭#", "美食", "#穿搭"],
    [{ topic: "穿搭", count: 2, source: "search" }, { topic: "#美食#", source: "explore" }],
    [{ title: "忽略 #通勤# 文本", source: "title" }],
  );
  assert.equal(merged[0].topic, "穿搭");
  assert.equal(merged[0].count, 4);
  assert.match(merged[0].source, /keyword/);
  assert.match(merged[0].source, /search/);
  assert.equal(merged[1].topic, "美食");
  assert.equal(merged[1].count, 2);
  assert.equal(merged[2].topic, "通勤");
  assert.equal(merged[2].count, 1);
  const expected = ["北京", "上海"].sort((a, b) => a.localeCompare(b, "zh"));
  assert.deepEqual(mergeHotTopics(["上海", "北京"]).map(item => item.topic), expected);
  assert.deepEqual(mergeHotTopics(null, undefined), []);
});

test("xhsLeadsToCsv emits BOM, CRLF, and neutralizes spreadsheet formulas", () => {
  const csv = xhsLeadsToCsv({
    leads: [
      {
        userId: "user1001",
        nickname: '=HYPERLINK("http://evil")',
        role: "commenter",
        tier: "high",
        intentScore: 100,
        matchedTopics: ["防晒", "通勤"],
        matchedTopic: "防晒",
        intentKeywords: ["求链接", "多少钱"],
        commentExcerpt: '他说"你好",真的',
        ipLocation: "上海",
        sourceNoteTitle: "  =夏季",
        sourceNoteUrl: "https://www.xiaohongshu.com/explore/noteaaa1?xsec_token=KEEP",
        profileUrl: "+vx",
        recommendedChannel: "comment_reply",
      },
      {
        userId: "author01",
        nickname: "@SUM(A1)",
        role: "author",
        tier: "watch",
        intentScore: 0,
        matchedTopic: "防晒",
        intentKeywords: [],
        commentExcerpt: "-不要点",
        recommendedChannel: "dm",
      },
    ],
  });
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.equal(csv.replace(/\r\n/g, "").includes("\n"), false);
  assert.match(csv, /"用户ID","昵称","角色","意向等级","意向分","匹配话题","命中意向词","评论\/内容摘要","IP属地","来源笔记标题","来源笔记链接","用户主页链接","建议触达渠道"/);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(csv, /"评论用户"/);
  assert.match(csv, /"高意向"/);
  assert.match(csv, /"100"/);
  assert.match(csv, /"防晒、通勤"/);
  assert.match(csv, /"求链接、多少钱"/);
  assert.match(csv, /"他说""你好"",真的"/);
  assert.match(csv, /"'  =夏季"/);
  assert.match(csv, /"'\+vx"/);
  assert.match(csv, /"评论回复"/);
  assert.match(csv, /"'@SUM\(A1\)"/);
  assert.match(csv, /"笔记作者"/);
  assert.match(csv, /"'-不要点"/);
  assert.match(csv, /"私信"/);
  const headerOnly = xhsLeadsToCsv(null);
  assert.equal(headerOnly.startsWith("\ufeff"), true);
  assert.equal(headerOnly.split("\r\n").length, 1);
});

test("extractor functions serialize without outer bindings", async () => {
  for (const fn of [inspectXhsPageStatus, readXhsSearchAndTopics, readXhsNoteDetailAndComments, executeXhsOutreachAction]) {
    const source = fn.toString();
    assert.equal(source.includes("parseChineseCount"), false);
    assert.equal(source.includes("scoreNote"), false);
    assert.equal(source.includes("DEFAULT_INTENT_KEYWORDS"), false);
    assert.equal(source.includes("DEFAULT_COLLECTION_CRITERIA"), false);
    const revived = revive(fn);
    assert.equal(typeof revived, "function");
    assert.equal(revived.name, fn.name);
  }
  assert.deepEqual(await executeXhsOutreachAction({ message: "  " }), {
    ok: false, sent: false, prefilled: false, error: "消息为空，已拒绝写入",
  });
  assert.equal((await executeXhsOutreachAction({ message: "你好", mode: "dry_run" })).ok, false);
  assert.equal((await executeXhsOutreachAction({ message: "你好", mode: "live_send" })).prefilled, false);
});

const searchHtml = `
  <div class="header-container"><div class="side-bar"><a href="/user/profile/me123456">我的</a></div></div>
  <div class="channel-list">
    <a class="channel" href="/explore?channel=homefeed">推荐</a>
    <a class="channel" href="/explore?channel=fashion">穿搭</a>
  </div>
  <div class="trending"><a class="hot-tag">#夏日防晒</a></div>
  <div class="related-search"><a>物理防晒</a><span class="sug-item">敏感肌</span></div>
  <div class="filter">
    <button type="button">综合</button>
    <button type="button" hidden style="display:none">最热</button>
    <button type="button" id="hot-sort">最热</button>
    <button type="button" id="latest-sort">最新</button>
  </div>
  <div class="feeds-container">
    <section class="note-item">
      <div data-note-id="note111aaa">
        <a class="cover" href="/search_result/note111aaa?xsec_token=TOK123&amp;xsec_source=pc_search"><img alt="封面A" src="a.jpg"></a>
        <div class="footer">
          <a class="title" href="/search_result/note111aaa?xsec_token=TOK123&amp;xsec_source=pc_search"><span>夏季防晒 #穿搭</span></a>
          <div class="author-wrapper">
            <a class="author" href="/user/profile/user42?xsec_token=AU42"><span class="name">小美</span></a>
            <span class="like-wrapper"><span class="count">1.2万</span></span>
          </div>
        </div>
      </div>
    </section>
    <section class="note-item">
      <a class="cover" href="/explore/note222bbb?xsec_token=TOK456&amp;xsec_source=pc_feed"><img alt="封面B"></a>
      <a class="title" href="/explore/note222bbb?xsec_token=TOK456&amp;xsec_source=pc_feed"><span>平价好用</span></a>
      <a class="author" href="/user/profile/user43"><span class="name">阿强</span></a>
      <span class="like-wrapper"><span class="count">88</span></span>
    </section>
  </div>
`;

test("inspectXhsPageStatus classifies pages, login, and hot topics", () => {
  const searchUrl = `${ORIGIN}/search_result?keyword=${encodeURIComponent("防晒")}&type=51`;
  const search = mount(searchUrl, searchHtml);
  try {
    const status = search.run(inspectXhsPageStatus, { expectedUrl: searchUrl });
    assert.equal(status.ok, true);
    assert.equal(status.pageType, "search");
    assert.equal(status.loggedIn, true);
    assert.equal(status.loginButtonVisible, false);
    assert.equal(status.riskSignal, null);
    assert.ok(status.hotTopics.some(topic => topic.topic === "推荐" && topic.source === "channel"));
    assert.ok(status.hotTopics.some(topic => topic.topic === "夏日防晒"));
    assert.ok(status.hotTopics.some(topic => topic.topic === "穿搭" && topic.count >= 2));
    assert.equal(search.run(inspectXhsPageStatus, { expectedUrl: `${ORIGIN}/search_result?keyword=${encodeURIComponent("通勤")}` }).urlMatches, false);
  } finally {
    search.close();
  }

  const explore = mount(`${ORIGIN}/explore`, `<header><button class="login-btn">登录</button></header><div class="channel-list"><a class="channel">穿搭</a></div>`);
  try {
    const status = explore.run(inspectXhsPageStatus, { expectedUrl: `${ORIGIN}/explore` });
    assert.equal(status.pageType, "explore");
    assert.equal(status.loggedIn, false);
    assert.equal(status.loginButtonVisible, true);
    assert.equal(status.riskSignal, null);
  } finally {
    explore.close();
  }

  const both = mount(`${ORIGIN}/explore`, `<header><a href="/user/profile/me123456">我的</a><button>登录</button></header>`);
  try {
    assert.equal(both.run(inspectXhsPageStatus, {}).loggedIn, false);
  } finally {
    both.close();
  }

  const profile = mount(`${ORIGIN}/user/profile/abc12345`, `<header><a href="/user/profile/abc12345">我的</a></header>`);
  try {
    assert.equal(profile.run(inspectXhsPageStatus, {}).pageType, "profile");
  } finally {
    profile.close();
  }

  const other = mount(`${ORIGIN}/notification`, `<main><p>通知</p></main>`);
  try {
    assert.equal(other.run(inspectXhsPageStatus, {}).pageType, "other");
  } finally {
    other.close();
  }

  const note = mount(`${ORIGIN}/explore/noteabc123?xsec_token=DETAILTOK`, `<div id="detail-title">标题</div>`);
  try {
    const status = note.run(inspectXhsPageStatus, { expectedUrl: `${ORIGIN}/explore/noteabc123` });
    assert.equal(status.pageType, "note");
    assert.equal(status.urlMatches, true);
  } finally {
    note.close();
  }
});

test("readXhsSearchAndTopics keeps xsec tokens and can scroll or switch sort", () => {
  const url = `${ORIGIN}/search_result?keyword=${encodeURIComponent("防晒")}&type=51`;
  const page = mount(url, searchHtml);
  try {
    let scrolls = 0;
    page.window.scrollBy = () => { scrolls += 1; };
    const read = page.run(readXhsSearchAndTopics, { expectedUrl: url, keyword: "防晒", sort: "general" });
    assert.equal(scrolls, 0);
    assert.equal(read.ok, true);
    assert.equal(read.pageType, "search");
    assert.equal(read.loggedIn, true);
    assert.equal(read.notes.length, 2);
    const first = read.notes.find(note => note.noteId === "note111aaa");
    assert.equal(first.url, `${ORIGIN}/search_result/note111aaa?xsec_token=TOK123&xsec_source=pc_search`);
    assert.equal(first.title, "夏季防晒 #穿搭");
    assert.deepEqual(first.hashtags, ["穿搭"]);
    assert.equal(first.authorName, "小美");
    assert.equal(first.authorId, "user42");
    assert.equal(first.authorProfileUrl.includes("xsec_token=AU42"), true);
    assert.equal(first.likesText, "1.2万");
    assert.equal(first.likes, 12000);
    assert.equal(first.commentsKnown, false);
    assert.equal(first.coverAlt, "封面A");
    assert.equal(read.notes.find(note => note.noteId === "note222bbb").likes, 88);
    assert.equal(page.run(readXhsSearchAndTopics, { action: "scroll" }).scrolled, true);
    assert.equal(scrolls, 1);
    const hiddenClicks = [];
    page.document.querySelectorAll(".filter button").forEach(button => {
      button.addEventListener("click", () => hiddenClicks.push(button.id || button.textContent));
    });
    const sorted = page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "hot" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortLabel, "最热");
    assert.deepEqual(hiddenClicks, ["hot-sort"]);
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "time_descending" }).sortLabel, "最新");
  } finally {
    page.close();
  }

  const anchorOnly = mount(`${ORIGIN}/explore`, `
    <a href="/explore/note999ccc?xsec_token=ZZ&amp;xsec_source=pc_feed">
      <img alt="封面C">
      <span class="title">标题 #美食</span>
      <span class="author-name">阿强</span>
      <span class="like-wrapper"><span class="count">3.5w</span></span>
    </a>
    <div data-note-id="note888ddd" class="note-item">
      <a href="/explore/note888ddd?xsec_token=T1"> </a>
      <span class="title">只显示点赞</span>
      <span class="like-wrapper"><span class="count">10万+</span></span>
    </div>
  `);
  try {
    const read = anchorOnly.run(readXhsSearchAndTopics, {});
    const byId = Object.fromEntries(read.notes.map(note => [note.noteId, note]));
    assert.equal(byId.note999ccc.likes, 35000);
    assert.equal(byId.note999ccc.url.includes("xsec_token=ZZ"), true);
    assert.deepEqual(byId.note999ccc.hashtags, ["美食"]);
    assert.equal(byId.note999ccc.authorName, "阿强");
    assert.equal(byId.note999ccc.commentsKnown, false);
    assert.equal(byId.note888ddd.likes, 100000);
    assert.equal(byId.note888ddd.title, "只显示点赞");
  } finally {
    anchorOnly.close();
  }

  const dataSort = mount(`${ORIGIN}/search_result?keyword=AI&type=51`, `<div class="filter"><button data-sort="popularity_descending">热度</button></div>`);
  try {
    const sorted = dataSort.run(readXhsSearchAndTopics, { action: "select-sort", sort: "hot" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortLabel, "热度");
  } finally {
    dataSort.close();
  }
});

const detailHtml = `
  <div class="header-container"><a class="user" href="/user/profile/me123456">我的</a></div>
  <div id="noteContainer" class="note-container">
    <div class="author-container"><div class="author-wrapper">
      <a href="/user/profile/author01?xsec_token=AU"><span class="username">作者甲</span></a>
    </div></div>
    <div class="note-content">
      <div id="detail-title" class="title">通勤包分享 #通勤</div>
      <div id="detail-desc" class="desc">
        <span class="note-text">这个包好用吗，求链接</span>
        <a id="hash-tag" class="tag" href="/search_result?keyword=%E9%80%9A%E5%8B%A4&amp;type=51">#通勤</a>
        <a class="tag" href="/search_result?keyword=%E9%81%BF%E5%9D%91&amp;type=51">#避坑</a>
      </div>
    </div>
    <div class="engage-bar">
      <span class="like-wrapper"><span class="count">3.5w</span></span>
      <span class="collect-wrapper"><span class="count">1,234</span></span>
      <span class="chat-wrapper"><span class="count">89</span></span>
    </div>
    <div class="comments-container">
      <div class="list-container">
        <div class="parent-comment">
          <div class="comment-item" data-comment-id="c1">
            <a class="name" href="/user/profile/user1001">路人乙</a>
            <div class="content">请问多少钱？求链接</div>
            <div class="info">
              <span class="date">昨天 12:30 上海</span>
              <span class="like-wrapper"><span class="count">10</span></span>
              <button class="reply">回复</button>
            </div>
          </div>
        </div>
        <div class="comment-item" data-comment-id="c2">
          <a class="name" href="/user/profile/author01">作者甲</a>
          <span class="author-tag">作者</span>
          <div class="content">谢谢喜欢</div>
          <span class="date">01-02 广东</span>
          <span class="like-wrapper"><span class="count">赞</span></span>
        </div>
      </div>
      <button class="show-more">展开更多评论</button>
      <button class="show-more">查看更多回复</button>
    </div>
    <div class="input-box">
      <div id="content-textarea" contenteditable="true"></div>
      <button class="submit">发送</button>
    </div>
  </div>
`;

test("readXhsNoteDetailAndComments reads the note, counts, and comments", () => {
  const url = `${ORIGIN}/explore/noteabc123?xsec_token=DETAILTOK&xsec_source=pc_feed`;
  const page = mount(url, detailHtml);
  try {
    let expands = 0;
    page.document.querySelectorAll(".show-more").forEach(button => button.addEventListener("click", () => { expands += 1; }));
    const read = page.run(readXhsNoteDetailAndComments, { expectedUrl: url, maxComments: 40 });
    assert.equal(expands, 0);
    assert.equal(read.ok, true);
    assert.equal(read.note.noteId, "noteabc123");
    assert.equal(read.note.url.includes("xsec_token=DETAILTOK"), true);
    assert.equal(read.note.title, "通勤包分享 #通勤");
    assert.equal(read.note.content, "这个包好用吗，求链接");
    assert.deepEqual(read.note.hashtags, ["通勤", "避坑"]);
    assert.equal(read.note.authorName, "作者甲");
    assert.equal(read.note.authorId, "author01");
    assert.equal(read.note.authorProfileUrl.includes("xsec_token=AU"), true);
    assert.equal(read.note.likes, 35000);
    assert.equal(read.note.collects, 1234);
    assert.equal(read.note.comments, 89);
    assert.equal(read.note.commentsKnown, true);
    assert.equal(read.comments.length, 2);
    assert.equal(read.comments[0].commentId, "c1");
    assert.equal(read.comments[0].nickname, "路人乙");
    assert.equal(read.comments[0].userId, "user1001");
    assert.equal(read.comments[0].text, "请问多少钱？求链接");
    assert.equal(read.comments[0].likes, 10);
    assert.equal(read.comments[0].time, "昨天 12:30");
    assert.equal(read.comments[0].ipLocation, "上海");
    assert.equal(read.comments[0].isAuthorReply, false);
    assert.equal(read.comments[1].isAuthorReply, true);
    assert.equal(read.comments[1].ipLocation, "广东");
    assert.equal(read.comments[1].likes, 0);
    assert.equal(page.run(readXhsNoteDetailAndComments, { maxComments: 1 }).comments.length, 1);
    const box = page.document.querySelector(".comments-container");
    const more = page.run(readXhsNoteDetailAndComments, { action: "load-more-comments" });
    assert.equal(more.loadedMore, true);
    assert.equal(more.expandedComments, 2);
    assert.equal(more.scrolledComments, true);
    assert.equal(expands, 2);
    assert.equal(box.scrollTop > 0, true);

    const report = extractAndRankLeads([{ ...read.note, comments: read.comments }]);
    assert.equal(report.leads[0].nickname, "路人乙");
    assert.equal(report.leads[0].role, "commenter");
    assert.equal(report.leads[0].tier, "high");
    assert.equal(report.leads[0].recommendedChannel, "comment_reply");
    assert.equal(report.leads[0].sourceNoteUrl.includes("xsec_token=DETAILTOK"), true);
    assert.equal(report.leads.some(lead => lead.userId === "author01" && lead.recommendedChannel === "dm"), true);
    const csv = xhsLeadsToCsv(report);
    assert.match(csv, /路人乙/);
    assert.match(csv, /xsec_token=DETAILTOK/);
    assert.match(csv, /上海/);
  } finally {
    page.close();
  }
});

test("risk signals distinguish captcha, login walls, and throttling", () => {
  const captcha = mount(`${ORIGIN}/explore`, `
    <div class="feeds-container"><section class="note-item"><a href="/explore/noteabc123">正常标题</a><span class="title">验证码收不到怎么办 #教程</span></section></div>
    <iframe src="https://captcha.xiaohongshu.com/captcha"></iframe>
  `);
  try {
    const status = captcha.run(inspectXhsPageStatus, {});
    assert.equal(status.riskSignal.kind, "captcha");
    assert.equal(status.riskSignal.code, "XHS_CAPTCHA");
    assert.equal(status.ok, false);
  } finally {
    captcha.close();
  }

  const hiddenLogin = mount(`${ORIGIN}/explore`, `<div class="login-modal" style="display:none"><p>扫码登录</p><p>登录后查看搜索结果</p></div><div class="channel-list"><a class="channel">穿搭</a></div>`);
  try {
    assert.equal(hiddenLogin.run(inspectXhsPageStatus, {}).riskSignal, null);
  } finally {
    hiddenLogin.close();
  }

  const login = mount(`${ORIGIN}/search_result?keyword=防晒&type=51`, `
    <div class="login-container"><div class="login-modal"><p>扫码登录</p><p>登录后查看搜索结果</p></div></div>
    <section class="note-item"><a href="/explore/noteabc123?xsec_token=T"><span class="title">仍在页面上的笔记</span></a><span class="like-wrapper"><span class="count">20</span></span></section>
  `);
  try {
    const read = login.run(readXhsSearchAndTopics, { action: "scroll" });
    assert.equal(read.riskSignal.kind, "login");
    assert.equal(read.ok, false);
    assert.equal(read.scrolled, false);
    assert.equal(read.notes.length, 1);
    assert.equal(read.notes[0].commentsKnown, false);
  } finally {
    login.close();
  }

  const throttle = mount(`${ORIGIN}/explore/noteabc123`, `${detailHtml}<div class="toast">操作频繁，请稍后再试</div>`);
  try {
    const read = throttle.run(readXhsNoteDetailAndComments, { action: "load-more-comments" });
    assert.equal(read.riskSignal.kind, "throttle");
    assert.equal(read.riskSignal.code, "XHS_THROTTLE");
    assert.equal(read.loadedMore, false);
    assert.equal(read.note.title, "通勤包分享 #通勤");
  } finally {
    throttle.close();
  }

  const priority = mount(`${ORIGIN}/explore`, `<div class="login-modal"><p>扫码登录</p></div><iframe src="/captcha/frame"></iframe>`);
  try {
    assert.equal(priority.run(inspectXhsPageStatus, {}).riskSignal.kind, "captcha");
  } finally {
    priority.close();
  }

  const limited = mount(`${ORIGIN}/explore`, `<div class="toast">429 Too Many Requests</div>`);
  try {
    assert.equal(limited.run(inspectXhsPageStatus, {}).riskSignal.kind, "throttle");
  } finally {
    limited.close();
  }

  const securityLimit = mount(
    `${ORIGIN}/website-login/error?redirectPath=${encodeURIComponent(`${ORIGIN}/explore`)}&error_code=300012`,
    `<title>安全限制</title><div>安全限制 当前网络存在风险，请切换可靠网络后重试 300012</div>`,
  );
  try {
    const res = securityLimit.run(inspectXhsPageStatus, {});
    assert.equal(res.ok, false);
    assert.equal(res.riskSignal.kind, "captcha");
    assert.equal(res.riskSignal.code, "XHS_CAPTCHA");
  } finally {
    securityLimit.close();
  }

  const like429 = mount(`${ORIGIN}/search_result?keyword=AI`, `
    <div class="feeds-container">
      <section class="note-item">
        <a href="/explore/note429a?xsec_token=T429" class="cover"></a>
        <div class="footer">
          <a class="title" href="/explore/note429a?xsec_token=T429">防操作频繁与验证码避坑指南</a>
          <a class="author" href="/user/profile/u429">作者429</a>
          <span class="like-wrapper"><span class="count">429</span></span>
        </div>
      </section>
    </div>
  `);
  try {
    const searchRes = like429.run(readXhsSearchAndTopics, { expectedUrl: `${ORIGIN}/search_result?keyword=AI`, keyword: "AI" });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.riskSignal, null);
    assert.equal(searchRes.notes.length, 1);
    assert.equal(searchRes.notes[0].likes, 429);
  } finally {
    like429.close();
  }

  const pendingDetail = mount(`${ORIGIN}/explore/noteWait1`, `
    <div id="noteContainer" class="note-container">
      <div id="detail-title">正文先到达</div>
      <div id="detail-desc">评论异步加载中</div>
      <div class="engage-bar"><span class="like-wrapper"><span class="count">88</span></span><span class="chat-wrapper"><span class="count">12</span></span></div>
      <div class="comments-container"><div class="loading">加载中</div></div>
    </div>
  `);
  try {
    const det = pendingDetail.run(readXhsNoteDetailAndComments, { expectedUrl: `${ORIGIN}/explore/noteWait1` });
    assert.equal(det.commentsPending, true);
    assert.equal(det.noCommentsHint, false);
    assert.equal(det.note.commentsKnown, false);
  } finally {
    pendingDetail.close();
  }

  const emptyDetail = mount(`${ORIGIN}/explore/noteEmpty1`, `
    <div id="noteContainer" class="note-container">
      <div id="detail-title">零评论笔记</div>
      <div id="detail-desc">正文</div>
      <div class="comments-container"><div class="no-comments">还没有评论，快来抢首评</div></div>
    </div>
  `);
  try {
    const det = emptyDetail.run(readXhsNoteDetailAndComments, { expectedUrl: `${ORIGIN}/explore/noteEmpty1` });
    assert.equal(det.noCommentsHint, true);
    assert.equal(det.commentsPending, false);
    assert.equal(det.note.commentsKnown, true);
  } finally {
    emptyDetail.close();
  }

  const realExploreNoise = mount(`${ORIGIN}/explore`, `
    <div class="main-container with-side-bar">
      <div class="side-bar">
        <div class="channel-list">
          <a class="link-wrapper" href="/explore?channel_id=homefeed_recommend"><span class="channel">首页</span></a>
          <a class="link-wrapper" href="/notification"><span class="channel">消息</span></a>
          <a class="icp-text" href="//beian.miit.gov.cn/">沪ICP备13030189号</a>
          <a class="channel" href="/license">网络文化经营许可证：沪网文[2021]1545-113号</a>
          <a class="channel" href="/about">点点ai</a>
        </div>
      </div>
      <div class="feeds-page">
        <div class="channel-container">
          <div class="scroll-container channel-scroll-container-ai" id="channel-container">
            <div class="content-container">
              <div id="homefeed_recommend" class="channel"><div class="channel-content"> 推荐 </div><span class="tip">为你推荐更多精彩</span></div>
              <div id="homefeed.fashion_v3" class="channel"><div class="channel-content active"> 穿搭 </div></div>
              <div id="homefeed.food_v3" class="channel"><div class="channel-content"> 美食 </div></div>
              <div id="homefeed.career_v3" class="channel"><div class="channel-content"> 职场 </div></div>
              <div class="channel" aria-hidden="true"><div class="channel-content"> 隐藏占位 </div></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `);
  try {
    const res = realExploreNoise.run(inspectXhsPageStatus, { expectedUrl: `${ORIGIN}/explore` });
    const names = res.hotTopics.map(t => t.topic);
    assert.deepEqual(names, ["穿搭", "美食", "推荐", "职场"]);
  } finally {
    realExploreNoise.close();
  }

  const encodedTags = mount(`${ORIGIN}/explore/noteEnc1`, `
    <div id="noteContainer">
      <h1 id="detail-title">实测 #AI工具</h1>
      <div id="detail-desc">
        <a id="hash-tag" href="/search_result?keyword=AI%25E5%25B7%25A5%25E5%2585%25B7&type=54">#AI工具</a>
        <a id="hash-tag" href="/search_result?keyword=ai%25E5%2585%25A5%25E9%2597%25A8&type=54">#ai入门</a>
      </div>
    </div>
  `);
  try {
    const det = encodedTags.run(readXhsNoteDetailAndComments, { expectedUrl: `${ORIGIN}/explore/noteEnc1` });
    assert.deepEqual(det.note.hashtags, ["AI工具", "ai入门"]);
  } finally {
    encodedTags.close();
  }

  const botFiltered = extractAndRankLeads([{
    noteId: "nBot1",
    url: `${ORIGIN}/explore/nBot1?xsec_token=KEEPTOK&xsec_source=pc_search`,
    note: { noteId: "nBot1", url: `${ORIGIN}/explore/nBot1?xsec_source=pc_feed`, title: "AI工具合集", likes: 500, comments: 2 },
    comments: [
      { userId: "6183ecf0000000001000a284", nickname: "点点", text: "你希望每天几点收到呀？" },
      { userId: "realUser99", nickname: "真实用户", text: "请问多少钱求链接" },
    ],
  }], { minLikes: 10, minComments: 1, includeAuthors: false });
  assert.equal(botFiltered.summary.excludedBots, 1);
  assert.deepEqual(botFiltered.leads.map(l => l.userId), ["realUser99"]);
  assert.match(botFiltered.leads[0].sourceNoteUrl, /xsec_token=KEEPTOK/);
});

test("executeXhsOutreachAction prefills without sending and only sends in send mode", async () => {
  const url = `${ORIGIN}/explore/noteabc123?xsec_token=DETAILTOK&xsec_source=pc_feed`;
  const page = mount(url, detailHtml);
  try {
    let sends = 0;
    let replies = 0;
    let inputs = 0;
    page.document.querySelector(".submit").addEventListener("click", () => {
      sends += 1;
      const input = page.document.querySelector("#content-textarea");
      const row = page.document.querySelector(".comment-item").cloneNode(true);
      row.dataset.commentId = "new" + sends;
      row.querySelector(".name").href = "/user/profile/me123456";
      row.querySelector(".content").textContent = input.textContent;
      input.textContent = "";
      page.document.querySelector(".list-container").appendChild(row);
    });
    page.document.querySelector(".reply").addEventListener("click", () => {
      replies += 1;
      page.document.querySelector("#content-textarea").dataset.placeholder = "回复 路人乙：";
    });
    page.document.querySelector("#content-textarea").addEventListener("input", () => { inputs += 1; });
    const prefilled = await page.run(executeXhsOutreachAction, {
      expectedUrl: url,
      channel: "comment_reply",
      mode: "prefill_only",
      message: "你好，想交流一下防晒思路",
      targetNickname: "路人乙",
      targetCommentText: "求链接",
    });
    assert.equal(prefilled.ok, true);
    assert.equal(prefilled.sent, false);
    assert.equal(prefilled.prefilled, true);
    assert.equal(prefilled.mode, "prefill_only");
    assert.equal(prefilled.replyClicked, true);
    assert.equal(replies, 1);
    assert.equal(sends, 0);
    assert.equal(inputs >= 1, true);
    assert.equal(page.document.querySelector("#content-textarea").textContent, "你好，想交流一下防晒思路");

    page.document.querySelector("#content-textarea").textContent = "";
    const sent = await page.run(executeXhsOutreachAction, { expectedUrl: url, mode: "send", message: "第二条只在发送模式点击" });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.verified, true);
    assert.equal(sent.prefilled, true);
    assert.equal(sent.mode, "send");
    assert.equal(sent.riskSignal, null);
    assert.equal(sends, 1);

    page.document.querySelector(".submit").addEventListener("click", () => {
      const toast = page.document.createElement("div");
      toast.className = "toast";
      toast.textContent = "操作频繁";
      page.document.body.appendChild(toast);
    });
    const blocked = await page.run(executeXhsOutreachAction, { mode: "send", message: "会被限流" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.sent, false);
    assert.equal(blocked.prefilled, true);
    assert.equal(blocked.riskSignal.kind, "throttle");
    assert.equal(blocked.pending, true);
    assert.equal(sends, 2);
  } finally {
    page.close();
  }

  const dmUrl = `${ORIGIN}/user/profile/author01`;
  const dm = mount(dmUrl, `
    <textarea id="content-textarea" placeholder="说点什么，写评论"></textarea>
    <div data-peer-id="author01"><div class="chat-input"><textarea id="dm" placeholder="发消息"></textarea><button>发送</button></div></div>
  `);
  try {
    const result = await dm.run(executeXhsOutreachAction, { expectedUrl: dmUrl, channel: "dm", mode: "prefill_only", message: "私信预填" });
    assert.equal(result.ok, true);
    assert.equal(result.sent, false);
    assert.equal(dm.document.querySelector("#dm").value, "私信预填");
    assert.equal(dm.document.querySelector("#content-textarea").value, "");
  } finally {
    dm.close();
  }

  const mismatch = mount(url, detailHtml);
  try {
    const refused = await mismatch.run(executeXhsOutreachAction, { expectedUrl: "https://evil.example/explore/noteabc123", mode: "send", message: "不该写入" });
    assert.equal(refused.ok, false);
    assert.equal(refused.prefilled, false);
    assert.equal(refused.sent, false);
    assert.match(refused.error, /预期地址/);
    assert.equal(mismatch.document.querySelector("#content-textarea").textContent, "");
  } finally {
    mismatch.close();
  }

  const wall = mount(url, `<div class="login-container"><div class="login-modal"><p>扫码登录</p></div></div><div id="content-textarea" contenteditable="true"></div><button class="submit">发送</button>`);
  try {
    const refused = await wall.run(executeXhsOutreachAction, { mode: "prefill_only", message: "登录墙后面不能写" });
    assert.equal(refused.ok, false);
    assert.equal(refused.prefilled, false);
    assert.equal(refused.riskSignal.kind, "login");
    assert.equal(wall.document.querySelector("#content-textarea").textContent, "");
  } finally {
    wall.close();
  }

  const noSend = mount(url, `<div id="content-textarea" contenteditable="true"></div>`);
  try {
    const missing = await noSend.run(executeXhsOutreachAction, { mode: "send", message: "没有发送按钮" });
    assert.equal(missing.ok, false);
    assert.equal(missing.prefilled, true);
    assert.equal(missing.sent, false);
    assert.match(missing.error, /发送按钮/);
  } finally {
    noSend.close();
  }
});

test("仅预填可打开一次目标主页的私信按钮，等待会话加载，保留原草稿", async () => {
  const url = ORIGIN + "/user/profile/author01";
  const request = { expectedUrl: url, targetUserId: "author01", channel: "dm", mode: "prefill_only", message: "测试草稿" };
  for (const [peer, draft] of [["author01", ""], ["other", ""], ["author01", "已有草稿"], ["", ""]]) {
    const page = mount(url, `
      <div class="profile-header" data-user-id="author01">
        <button type="button"><span>私信</span></button><button>私信设置</button>
      </div>
      <textarea id="content-textarea" placeholder="评论"></textarea><button>发送</button>
    `);
    try {
      const clicked = [];
      page.window.setTimeout = fn => setTimeout(fn, 0);
      page.document.addEventListener("click", event => clicked.push(event.target.textContent));
      page.document.querySelector("button").addEventListener("click", () => {
        page.window.setTimeout(() => {
          page.document.body.insertAdjacentHTML("beforeend", `
            <aside class="chat-panel" data-peer-id="${peer}">
              <div class="chat-input"><textarea id="dm">${draft}</textarea><button>发送</button></div>
            </aside>
          `);
        });
      });
      const result = await page.run(executeXhsOutreachAction, request);
      const expected = peer === request.targetUserId && !draft;
      assert.equal(result.prefilled, expected, result.error);
      assert.equal(result.sent, false);
      assert.equal(page.document.querySelector("#dm").value, expected ? request.message : draft);
      assert.equal(page.document.querySelector("#content-textarea").value, "");
      assert.deepEqual(clicked, ["私信"]);
    } finally {
      page.close();
    }
  }
});

test("私信入口不明确、已有会话、实发模式或主页 ID 不符均不点击，超时不重试", async () => {
  const url = ORIGIN + "/user/profile/author01";
  const request = { expectedUrl: url, targetUserId: "author01", channel: "dm", mode: "prefill_only", message: "测试草稿" };
  const button = "<button>私信</button>";
  const header = '<div class="user-header">' + button + '</div>';
  for (const [html, override, clicks = 0] of [
    [button], [header + header], [header, { targetUserId: "wrong" }], [header, { mode: "send" }],
    ['<div class="profile-header"><button>发私信</button><button disabled>私信</button></div>'],
    ['<div class="profile-header"><form>' + button + '</form><button type="submit">私信</button></div>'],
    ['<div class="profile-header" data-user-id="other">' + button + '</div>'],
    [header + '<div class="chat-panel" data-peer-id="other"></div>'],
    [header + '<div class="chat-input"><textarea disabled></textarea></div>'],
    [header, {}, 1],
  ]) {
    const page = mount(url, html);
    try {
      let count = 0;
      page.window.setTimeout = fn => setTimeout(fn, 0);
      page.document.addEventListener("click", event => { count += 1; event.preventDefault(); });
      const result = await page.run(executeXhsOutreachAction, { ...request, ...override });
      assert.equal(result.prefilled, false);
      assert.equal(result.sent, false);
      assert.equal(count, clicks, html);
    } finally {
      page.close();
    }
  }
});

test("私信预填只使用目标会话，保护已有草稿，拒绝被框架清除的写入", async () => {
  const url = ORIGIN + "/user/profile/author01";
  const page = mount(url, `
    <textarea id="content-textarea" placeholder="评论"></textarea>
    <section data-peer-id="other"><div class="chat-input"><textarea id="dm"></textarea><button>发送</button></div></section>
  `);
  try {
    const input = page.document.querySelector("#dm");
    const run = () => page.run(executeXhsOutreachAction, {
      expectedUrl: url, targetUserId: "author01", channel: "dm", message: "私信预填",
    });
    assert.equal((await run()).prefilled, false);
    assert.equal(input.value, "");
    page.document.querySelector("section").dataset.peerId = "author01";
    input.value = "已有草稿";
    assert.equal((await run()).prefilled, false);
    assert.equal(input.value, "已有草稿");
    input.value = "";
    input.addEventListener("input", () => queueMicrotask(() => { input.value = ""; }));
    assert.equal((await run()).prefilled, false);
    input.remove();
    assert.equal((await run()).prefilled, false);
    assert.equal(page.document.querySelector("#content-textarea").value, "");
  } finally {
    page.close();
  }
});

test("无法匹配评论用户时不回退为公开评论", async () => {
  const url = ORIGIN + "/explore/noteabc123";
  const page = mount(url, detailHtml);
  try {
    const result = await page.run(executeXhsOutreachAction, {
      expectedUrl: url, targetUserId: "wrong", targetRole: "commenter", targetNickname: "路人乙",
      targetCommentText: "求链接", mode: "send", message: "目标错误",
    });
    assert.equal(result.ok, false);
    const ignoredClick = await page.run(executeXhsOutreachAction, {
      expectedUrl: url, targetUserId: "user1001", targetRole: "commenter", targetNickname: "路人乙",
      targetCommentText: "求链接", mode: "send", message: "未进入回复模式",
    });
    assert.equal(ignoredClick.replyClicked, true);
    assert.equal(ignoredClick.prefilled, false);
    assert.equal(page.document.querySelector("#content-textarea").textContent, "");
  } finally {
    page.close();
  }
});

test("评论回执必须归属目标评论，其他回复不算触达", async () => {
  const url = ORIGIN + "/explore/noteabc123";
  const page = mount(url, detailHtml);
  try {
    page.window.setTimeout = fn => setTimeout(fn, 0);
    const input = page.document.querySelector("#content-textarea");
    page.document.querySelector(".reply").addEventListener("click", () => { input.dataset.replyToId = "c1"; });
    const run = (replyId) => {
      page.document.querySelector(".submit").addEventListener("click", () => {
        input.textContent = "";
        page.document.querySelector(".list-container").insertAdjacentHTML("beforeend",
          '<div class="comment-item self" data-comment-id="reply-' + replyId + '" data-reply-to-id="' + replyId + '"><span class="content">测试回复</span></div>');
      }, { once: true });
      return page.run(executeXhsOutreachAction, {
        expectedUrl: url, mode: "send", message: "测试回复",
        targetUserId: "user1001", targetRole: "commenter", targetNickname: "路人乙",
      });
    };
    assert.equal((await run("c2")).pending, true);
    assert.equal((await run("c1")).verified, true);
  } finally {
    page.close();
  }
});

test("私信发送需新增本方对应正文并清空输入框，同文、失败或仅点击均待核实", async () => {
  const url = ORIGIN + "/user/profile/author01";
  const page = mount(url, `
    <section data-peer-id="author01">
      <div data-message-id="old" class="self"><span class="content">测试消息</span></div>
      <div class="chat-input"><textarea></textarea><button>发送</button></div>
    </section>
  `);
  try {
    page.window.setTimeout = fn => setTimeout(fn, 0);
    const input = page.document.querySelector("textarea");
    let clicks = 0;
    const run = (append = "", clear = true) => {
      page.document.querySelector("button").addEventListener("click", () => {
        clicks += 1;
        if (clear) input.value = "";
        if (append) page.document.querySelector("section").insertAdjacentHTML("beforeend", append);
      }, { once: true });
      return page.run(executeXhsOutreachAction, {
        expectedUrl: url, channel: "dm", targetUserId: "author01", mode: "send", message: "测试消息",
      });
    };
    const row = (id, css, message = "测试消息") =>
      '<div class="' + css + '" data-message-id="' + id + '"><span class="content">' + message + '</span></div>';
    assert.equal((await run()).pending, true);
    assert.equal((await run(row("2", "received") + row("3", "self failed") + row("4", "self", "别的内容"))).pending, true);
    assert.equal((await run(row("5", "self"), false)).pending, true);
    assert.equal((await run(row("6", "self"))).verified, true);
    assert.equal(clicks, 4);
  } finally {
    page.close();
  }
});

test("readXhsSearchAndTopics scrolls by a clamped ratio and marks visible cards", () => {
  const url = `${ORIGIN}/search_result?keyword=${encodeURIComponent("防晒")}&type=51`;
  const page = mount(url, `
    ${searchHtml}
    <section class="note-item" hidden>
      <a class="cover" href="/explore/hiddennote1"><span class="title">隐藏笔记</span></a>
    </section>
  `);
  try {
    const calls = [];
    page.window.scrollBy = (opts) => { calls.push(opts); };
    const height = page.window.innerHeight || 800;
    const read = page.run(readXhsSearchAndTopics, { expectedUrl: url, keyword: "防晒" });
    const visibleA = read.notes.find(note => note.noteId === "note111aaa");
    const visibleB = read.notes.find(note => note.noteId === "note222bbb");
    const hidden = read.notes.find(note => note.noteId === "hiddennote1");
    assert.equal(visibleA.cardIndex, 0);
    assert.equal(visibleB.cardIndex, 1);
    assert.equal(visibleA.inDom, true);
    assert.equal(visibleB.inDom, true);
    assert.equal(hidden.inDom, true);
    assert.equal(hidden.cardIndex, -1);
    assert.equal(read.clicked, false);
    assert.equal(read.searchSubmitted, false);
    assert.equal(read.modalOpen, false);

    const initial = page.run(readXhsSearchAndTopics, { action: "scroll" });
    assert.equal(initial.scrolled, true);
    assert.equal(initial.scrollRatio, 0.8);
    assert.equal(calls[0].top, Math.round(0.8 * height));
    assert.equal(Number.isFinite(initial.scrollY), true);
    const low = page.run(readXhsSearchAndTopics, { action: "scroll", scrollRatio: 0.05 });
    assert.equal(low.scrollRatio, 0.25);
    assert.equal(calls[1].top, Math.round(0.25 * height));
    const high = page.run(readXhsSearchAndTopics, { action: "scroll", scrollRatio: 4 });
    assert.equal(high.scrollRatio, 1.2);
    assert.equal(calls[2].top, Math.round(1.2 * height));
    const mid = page.run(readXhsSearchAndTopics, { action: "scroll", scrollRatio: 0.4 });
    assert.equal(mid.scrollRatio, 0.4);
    assert.equal(calls[3].top, Math.round(0.4 * height));
    assert.equal(calls[3].behavior, "smooth");
  } finally {
    page.close();
  }
});

test("readXhsSearchAndTopics submits the visible search box or presses Enter", () => {
  const url = `${ORIGIN}/explore`;
  const page = mount(url, `
    <header>
      <input id="search-input" type="text" placeholder="搜索你感兴趣的内容">
      <div class="search-icon" role="button"></div>
    </header>
  `);
  const proto = page.window.HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  let usedSetter = false;
  Object.defineProperty(proto, "value", {
    configurable: true,
    enumerable: desc?.enumerable,
    get() { return desc.get.call(this); },
    set(value) { usedSetter = true; desc.set.call(this, value); },
  });
  try {
    const input = page.document.querySelector("#search-input");
    const icon = page.document.querySelector(".search-icon");
    let inputs = 0;
    let changes = 0;
    let keys = 0;
    let clicks = 0;
    input.addEventListener("input", () => { inputs += 1; });
    input.addEventListener("change", () => { changes += 1; });
    input.addEventListener("keydown", () => { keys += 1; });
    icon.addEventListener("click", () => { clicks += 1; });
    const submitted = page.run(readXhsSearchAndTopics, { action: "submit-search", keyword: "防晒" });
    assert.equal(submitted.searchInputFound, true);
    assert.equal(submitted.searchSubmitted, true);
    assert.equal(usedSetter, true);
    assert.equal(input.value, "防晒");
    assert.equal(inputs >= 1, true);
    assert.equal(changes >= 1, true);
    assert.equal(clicks, 1);
    assert.equal(keys, 0);
  } finally {
    if (desc) Object.defineProperty(proto, "value", desc);
    page.close();
  }

  const enterPage = mount(url, `<input class="search-input" placeholder="搜索" />`);
  try {
    const input = enterPage.document.querySelector("input");
    const keys = [];
    input.addEventListener("keydown", (event) => keys.push(event.key));
    input.addEventListener("keyup", (event) => keys.push(event.key));
    const submitted = enterPage.run(readXhsSearchAndTopics, { action: "submit-search", keyword: "通勤包" });
    assert.equal(submitted.searchInputFound, true);
    assert.equal(submitted.searchSubmitted, true);
    assert.equal(input.value, "通勤包");
    assert.deepEqual(keys, ["Enter", "Enter"]);
  } finally {
    enterPage.close();
  }

  const missing = mount(url, `<main><p>没有搜索框</p></main>`);
  try {
    const submitted = missing.run(readXhsSearchAndTopics, { action: "submit-search", keyword: "防晒" });
    assert.equal(submitted.searchInputFound, false);
    assert.equal(submitted.searchSubmitted, false);
  } finally {
    missing.close();
  }
});

test("readXhsSearchAndTopics clicks a note card in page and clears _blank", () => {
  const url = `${ORIGIN}/search_result?keyword=防晒&type=51`;
  const page = mount(url, `
    <section class="note-item" data-note-id="noteOther1">
      <a class="cover" target="_blank" href="/explore/noteOther1?xsec_token=KEEP">其他</a>
    </section>
    <section class="note-item">
      <a class="cover" target="_blank" href="/explore/noteBlank1?xsec_token=TOK"><img alt="封面"></a>
      <a class="title" href="/explore/noteBlank1?xsec_token=TOK"><span>页内打开</span></a>
    </section>
    <section class="note-item" data-note-id="noteImg22">
      <a target="_blank" href="/explore/noteImg22"><img alt="图片卡"></a>
    </section>
  `);
  try {
    const cover = [...page.document.querySelectorAll("a.cover")].find(el => (el.getAttribute("href") || "").includes("noteBlank1"));
    const other = page.document.querySelector("a.cover[href*='noteOther1']");
    const seen = [];
    let viewed = null;
    let targetDuringClick = "missing";
    cover.scrollIntoView = (opts) => { viewed = opts; };
    cover.addEventListener("pointerover", () => seen.push("pointerover"));
    cover.addEventListener("pointerenter", () => seen.push("pointerenter"));
    cover.addEventListener("mousemove", () => seen.push("mousemove"));
    cover.addEventListener("mousedown", () => seen.push("mousedown"));
    cover.addEventListener("mouseup", () => seen.push("mouseup"));
    cover.addEventListener("click", (event) => {
      event.preventDefault();
      seen.push("click");
      targetDuringClick = cover.getAttribute("target");
      const mask = page.document.createElement("div");
      mask.className = "note-detail-mask";
      mask.innerHTML = `<div id="noteContainer" data-note-id="noteBlank1"></div>`;
      page.document.body.appendChild(mask);
    });
    const clicked = page.run(readXhsSearchAndTopics, { action: "click-note", noteId: "noteBlank1" });
    assert.equal(clicked.clicked, true);
    assert.equal(clicked.clickedNoteId, "noteBlank1");
    assert.equal(clicked.modalOpen, true);
    assert.equal(targetDuringClick, null);
    assert.equal(cover.getAttribute("target"), null);
    assert.equal(other.getAttribute("target"), "_blank");
    assert.deepEqual(seen, ["pointerover", "pointerenter", "mousemove", "mousedown", "mouseup", "click"]);
    assert.deepEqual(viewed, { behavior: "smooth", block: "center" });

    const image = page.document.querySelector("a[href*='noteImg22'] img");
    const host = image.closest("a");
    let hostTarget = "missing";
    image.addEventListener("click", (event) => {
      event.preventDefault();
      hostTarget = host.getAttribute("target");
    });
    const second = page.run(readXhsSearchAndTopics, { action: "click-note", noteId: "noteImg22" });
    assert.equal(second.clicked, true);
    assert.equal(second.clickedNoteId, "noteImg22");
    assert.equal(hostTarget, null);
    assert.equal(host.getAttribute("target"), null);
  } finally {
    page.close();
  }
});

test("readXhsNoteDetailAndComments reads a modal note, images, and in-note gestures", () => {
  const searchUrl = `${ORIGIN}/search_result?keyword=${encodeURIComponent("防晒")}&type=51`;
  const modal = mount(searchUrl, `
    <div class="note-detail-mask">
      <div id="noteContainer" class="note-container" data-note-id="modalNote99">
        <div id="detail-title">弹层标题 #通勤</div>
        <div id="detail-desc"><span class="note-text">正文求链接</span></div>
        <div class="swiper">
          <div class="swiper-slide swiper-slide-duplicate"><img class="note-slider-img" src="dup.jpg"></div>
          <div class="swiper-slide"><img class="note-slider-img" src="1.jpg"></div>
          <div class="swiper-slide"><img src="2.jpg"></div>
          <div class="swiper-slide swiper-slide-duplicate"><img src="dup2.jpg"></div>
        </div>
        <div class="media-container"><img src="extra.jpg"></div>
      </div>
    </div>
  `);
  try {
    const read = modal.run(readXhsNoteDetailAndComments, { expectedNoteId: "fromArg99" });
    assert.equal(read.ok, true);
    assert.equal(read.urlMatches, true);
    assert.equal(read.modalOpen, true);
    assert.equal(read.note.noteId, "modalNote99");
    assert.equal(read.imageCount, 3);
    assert.equal(read.note.imageCount, 3);
    assert.equal(read.swipedImage, false);
    assert.equal(read.closed, false);
  } finally {
    modal.close();
  }

  const fromExpected = mount(searchUrl, `
    <div id="noteContainer">
      <div id="detail-title">只有预期 ID</div>
      <div class="slider-container"><img src="a.jpg"><img src="b.jpg"></div>
    </div>
  `);
  try {
    const read = fromExpected.run(readXhsNoteDetailAndComments, { expectedNoteId: "fromArg99" });
    assert.equal(read.urlMatches, true);
    assert.equal(read.note.noteId, "fromArg99");
    assert.equal(read.imageCount, 2);
    assert.equal(read.note.imageCount, 2);
  } finally {
    fromExpected.close();
  }

  const fromUrl = mount(`${ORIGIN}/explore/fromUrl123`, `
    <div id="noteContainer" data-note-id="otherNote1"><div id="detail-title">地址优先</div></div>
  `);
  try {
    const read = fromUrl.run(readXhsNoteDetailAndComments, { expectedNoteId: "fromArg99" });
    assert.equal(read.urlMatches, true);
    assert.equal(read.modalOpen, true);
    assert.equal(read.note.noteId, "fromUrl123");
  } finally {
    fromUrl.close();
  }

  const urlOnly = mount(`${ORIGIN}/explore/noteUrlOnly1`, `<main><p>直达笔记</p></main>`);
  try {
    const read = urlOnly.run(readXhsNoteDetailAndComments, { expectedNoteId: "noteUrlOnly1" });
    assert.equal(read.urlMatches, true);
    assert.equal(read.modalOpen, false);
    assert.equal(read.note.noteId, "noteUrlOnly1");
    assert.equal(read.imageCount, 0);
  } finally {
    urlOnly.close();
  }

  const mismatch = mount(`${ORIGIN}/explore`, `<div class="channel">推荐</div>`);
  try {
    const read = mismatch.run(readXhsNoteDetailAndComments, { expectedNoteId: "missing999" });
    assert.equal(read.urlMatches, false);
    assert.equal(read.ok, false);
    assert.equal(read.modalOpen, false);
  } finally {
    mismatch.close();
  }

  const kept = mount(`${ORIGIN}/search_result?keyword=防晒`, `
    <div id="noteContainer" data-note-id="modalNote99"><div id="detail-title">仍校验预期地址</div></div>
  `);
  try {
    const read = kept.run(readXhsNoteDetailAndComments, {
      expectedUrl: `${ORIGIN}/search_result?keyword=${encodeURIComponent("别的词")}`,
      expectedNoteId: "modalNote99",
    });
    assert.equal(read.urlMatches, false);
  } finally {
    kept.close();
  }

  const scroller = mount(`${ORIGIN}/explore/scrollNote1`, `
    <div id="noteContainer">
      <div class="note-scroller" id="body-box"></div>
      <div class="interaction-container" id="interaction"></div>
      <div class="comments-container" id="comment-box"></div>
    </div>
  `);
  try {
    const body = scroller.document.querySelector("#body-box");
    const comments = scroller.document.querySelector("#comment-box");
    Object.defineProperty(body, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(body, "scrollHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(comments, "clientHeight", { configurable: true, get: () => 180 });
    Object.defineProperty(comments, "scrollHeight", { configurable: true, get: () => 900 });
    let bodyScrolls = 0;
    let commentScrolls = 0;
    body.addEventListener("scroll", () => { bodyScrolls += 1; });
    comments.addEventListener("scroll", () => { commentScrolls += 1; });
    const bodyRead = scroller.run(readXhsNoteDetailAndComments, { action: "read-scroll", target: "body", scrollRatio: 0.65 });
    assert.equal(bodyRead.scrolledBody, true);
    assert.equal(bodyRead.scrolledComments, false);
    assert.equal(body.scrollTop, Math.round((body.clientHeight || 420) * 0.65));
    assert.equal(comments.scrollTop, 0);
    assert.equal(bodyScrolls >= 1, true);
    assert.equal(bodyRead.scrollTop, body.scrollTop);
    assert.equal(bodyRead.scrollHeight, body.scrollHeight);
    assert.equal(bodyRead.atBottom, body.scrollHeight > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 2);
    const commentRead = scroller.run(readXhsNoteDetailAndComments, { action: "read-scroll", target: "comments", scrollRatio: 0.5 });
    assert.equal(commentRead.scrolledComments, true);
    assert.equal(commentRead.scrolledBody, false);
    assert.equal(comments.scrollTop, Math.round((comments.clientHeight || 420) * 0.5));
    assert.equal(commentScrolls >= 1, true);
    assert.equal(body.scrollTop, Math.round((body.clientHeight || 420) * 0.65));
    const low = scroller.run(readXhsNoteDetailAndComments, { action: "read-scroll", target: "auto", scrollRatio: 0.01 });
    assert.equal(low.scrollRatio, 0.25);
    assert.equal(low.scrolledBody, true);
  } finally {
    scroller.close();
  }

  const images = mount(`${ORIGIN}/explore/swipeNote1`, `
    <div id="noteContainer">
      <button class="arrow-controller right" id="next">下一张</button>
      <button class="swiper-button-next" id="other">next</button>
    </div>
  `);
  try {
    let nextClicks = 0;
    let otherClicks = 0;
    images.document.querySelector("#next").addEventListener("click", () => { nextClicks += 1; });
    images.document.querySelector("#other").addEventListener("click", () => { otherClicks += 1; });
    const swiped = images.run(readXhsNoteDetailAndComments, { action: "next-image" });
    assert.equal(swiped.swipedImage, true);
    assert.equal(nextClicks, 1);
    assert.equal(otherClicks, 0);
  } finally {
    images.close();
  }

  const ariaNext = mount(`${ORIGIN}/explore/swipeNote2`, `
    <div id="noteContainer"><button aria-label="下一张图片" id="aria">></button></div>
  `);
  try {
    let clicks = 0;
    ariaNext.document.querySelector("#aria").addEventListener("click", () => { clicks += 1; });
    const swiped = ariaNext.run(readXhsNoteDetailAndComments, { action: "next-image" });
    assert.equal(swiped.swipedImage, true);
    assert.equal(clicks, 1);
    const none = ariaNext.run(readXhsNoteDetailAndComments, { action: "read" });
    assert.equal(none.swipedImage, false);
  } finally {
    ariaNext.close();
  }

  const more = mount(`${ORIGIN}/explore/moreNote1`, `
    <div id="noteContainer">
      <button class="show-more">展开更多评论</button>
      <button class="show-more">查看更多回复</button>
      <button class="show-more">更多评论</button>
      <button class="show-more">8条回复</button>
      <button class="show-more" hidden>展开更多回复</button>
    </div>
  `);
  try {
    let clicks = 0;
    more.document.querySelectorAll(".show-more").forEach(button => button.addEventListener("click", () => { clicks += 1; }));
    const bounded = more.run(readXhsNoteDetailAndComments, { action: "expand-one-comment" });
    assert.equal(bounded.expandedComments, 2);
    assert.equal(bounded.loadedMore, true);
    assert.equal(clicks, 2);
  } finally {
    more.close();
  }

  const all = mount(`${ORIGIN}/explore/moreNote2`, `
    <div id="noteContainer">
      <button class="show-more">展开更多评论</button>
      <button class="show-more">查看更多回复</button>
      <button class="show-more">更多评论</button>
      <button class="show-more">8条回复</button>
      <button class="show-more" hidden>展开更多回复</button>
    </div>
  `);
  try {
    let clicks = 0;
    all.document.querySelectorAll(".show-more").forEach(button => button.addEventListener("click", () => { clicks += 1; }));
    const loaded = all.run(readXhsNoteDetailAndComments, { action: "load-more-comments" });
    assert.equal(loaded.expandedComments, 4);
    assert.equal(clicks, 4);
    assert.equal(loaded.loadedMore, true);
  } finally {
    all.close();
  }
});

test("readXhsNoteDetailAndComments closes a note by button, Escape, or history", () => {
  const buttonPage = mount(`${ORIGIN}/search_result?keyword=防晒`, `
    <div class="note-detail-mask" id="mask">
      <div id="noteContainer"><div id="detail-title">弹层</div></div>
      <div class="close-circle" id="close"></div>
    </div>
  `);
  try {
    let clicks = 0;
    let keys = 0;
    let backs = 0;
    buttonPage.window.history.back = () => { backs += 1; };
    buttonPage.document.addEventListener("keydown", () => { keys += 1; });
    buttonPage.document.querySelector("#close").addEventListener("click", () => {
      clicks += 1;
      buttonPage.document.querySelector("#mask").remove();
    });
    const closed = buttonPage.run(readXhsNoteDetailAndComments, { action: "close-note", expectedNoteId: "noteClose1" });
    assert.equal(closed.closed, true);
    assert.equal(closed.closeMethod, "button");
    assert.equal(closed.modalOpen, false);
    assert.equal(clicks, 1);
    assert.equal(keys, 0);
    assert.equal(backs, 0);
  } finally {
    buttonPage.close();
  }

  const escapePage = mount(`${ORIGIN}/search_result?keyword=防晒`, `
    <div id="noteContainer"><div id="detail-title">无关闭按钮</div></div>
  `);
  try {
    let keys = [];
    let backs = 0;
    escapePage.window.history.back = () => { backs += 1; };
    escapePage.document.addEventListener("keydown", (event) => keys.push(event.key));
    const closed = escapePage.run(readXhsNoteDetailAndComments, { action: "close-note" });
    assert.equal(closed.closed, true);
    assert.equal(closed.closeMethod, "escape");
    assert.equal(closed.modalOpen, true);
    assert.deepEqual(keys, ["Escape"]);
    assert.equal(backs, 0);
  } finally {
    escapePage.close();
  }

  const historyPage = mount(`${ORIGIN}/explore/noteHist01`, `<main><p>笔记路由但没有弹层</p></main>`);
  try {
    let backs = 0;
    let keys = 0;
    historyPage.window.history.back = () => { backs += 1; };
    historyPage.document.addEventListener("keydown", () => { keys += 1; });
    const closed = historyPage.run(readXhsNoteDetailAndComments, { action: "close-note" });
    assert.equal(closed.closed, true);
    assert.equal(closed.closeMethod, "history-back");
    assert.equal(closed.modalOpen, false);
    assert.equal(backs, 1);
    assert.equal(keys, 0);
  } finally {
    historyPage.close();
  }

  const ariaPage = mount(`${ORIGIN}/explore`, `
    <div class="note-detail-mask" id="mask">
      <div id="detail-title">标题</div>
      <button type="button" aria-label="关闭笔记">×</button>
    </div>
  `);
  try {
    let clicks = 0;
    ariaPage.document.querySelector("button").addEventListener("click", () => { clicks += 1; });
    const closed = ariaPage.run(readXhsNoteDetailAndComments, { action: "close-note" });
    assert.equal(closed.closeMethod, "button");
    assert.equal(clicks, 1);
  } finally {
    ariaPage.close();
  }
});

test("xhsLeadsToCsv appends AI columns and keeps formula neutralization", () => {
  const csv = xhsLeadsToCsv({
    leads: [
      {
        userId: "user1001",
        nickname: "路人乙",
        role: "commenter",
        tier: "irrelevant",
        intentScore: 12,
        matchedTopic: "防晒",
        intentKeywords: ["求链接"],
        commentExcerpt: "算了",
        recommendedChannel: "skip",
        scoreSource: "ai",
        buyerStage: "-比较",
        painPoint: "+不知道怎么选",
        matchReason: "@明确求购",
        suggestedAngle: '=HYPERLINK("http://evil")',
      },
      {
        userId: "author01",
        nickname: "作者甲",
        role: "author",
        tier: "watch",
        intentScore: 0,
        recommendedChannel: "dm",
        buyerStage: "了解",
        painPoint: "预算不清",
        matchReason: "作者分享经验",
        suggestedAngle: "先问使用场景",
      },
    ],
  });
  const header = csv.replace(/^\ufeff/, "").split("\r\n")[0];
  assert.match(header, /"用户ID","昵称","角色","意向等级","意向分","匹配话题","命中意向词","评论\/内容摘要","IP属地","来源笔记标题","来源笔记链接","用户主页链接","建议触达渠道","评分来源","需求阶段","核心痛点","AI匹配理由","建议切入点","分类标签"$/);
  assert.match(csv, /"无关\/排除"/);
  assert.match(csv, /"暂不触达"/);
  assert.match(csv, /"AI分析"/);
  assert.match(csv, /"规则初筛"/);
  assert.match(csv, /"'-比较"/);
  assert.match(csv, /"'\+不知道怎么选"/);
  assert.match(csv, /"'@明确求购"/);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(csv, /"了解"/);
  assert.match(csv, /"预算不清"/);
  assert.match(csv, /"先问使用场景"/);
  assert.match(csv, /"私信"/);
  assert.equal(csv.split("\r\n").length, 3);
});

test("extractAndRankLeads keeps searchKeyword and uses it as the primary matchedTopic", () => {
  const ranked = extractAndRankLeads([
    {
      noteId: "note-kw-low",
      title: "日常分享",
      content: "随手记",
      searchKeyword: " 敏感肌 ",
      hashtags: ["防晒"],
      likes: 80,
      commentCount: 3,
      commentsKnown: true,
      authorId: "author-kw",
      authorName: "作者甲",
      authorProfileUrl: "https://www.xiaohongshu.com/user/profile/author-kw",
      comments: [
        { userId: "buyer-kw", nickname: "路人乙", profileUrl: "https://www.xiaohongshu.com/user/profile/buyer-kw", text: "好用吗", ipLocation: "上海", time: "昨天" },
      ],
    },
    {
      noteId: "note-kw-high",
      title: "通勤包",
      content: "分享",
      searchKeyword: "",
      hashtags: ["通勤"],
      likes: 500,
      commentCount: 3,
      commentsKnown: true,
      comments: [
        { userId: "buyer-kw", nickname: "路人乙", text: "请问这个怎么买？求链接", ipLocation: "浙江", time: "今天" },
      ],
    },
  ], { minLikes: 50, minComments: 3, includeAuthors: true });
  const buyer = ranked.leads.find(lead => lead.userId === "buyer-kw");
  assert.equal(buyer.searchKeyword, "敏感肌");
  assert.equal(buyer.matchedTopic, "通勤");
  assert.deepEqual(buyer.matchedTopics, ["敏感肌", "防晒", "通勤"]);
  assert.equal(buyer.intentScore, 100);
  const author = ranked.leads.find(lead => lead.userId === "author-kw");
  assert.equal(author.searchKeyword, "敏感肌");
  assert.equal(author.matchedTopic, "敏感肌");

  const plain = extractAndRankLeads([{
    noteId: "note-plain",
    title: "无搜索词",
    hashtags: ["防晒"],
    likes: 200,
    commentCount: 3,
    commentsKnown: true,
    comments: [{ userId: "plain-user", nickname: "小明", text: "求链接" }],
  }], { minLikes: 50, minComments: 3, includeAuthors: false });
  const plainLead = plain.leads.find(lead => lead.userId === "plain-user");
  assert.equal(plainLead.searchKeyword, "");
  assert.equal(plainLead.matchedTopic, "防晒");
  assert.deepEqual(plainLead.matchedTopics, ["防晒"]);
});

test("xhsLeadsToCsv appends 分类标签 from tags and crmTags", () => {
  const csv = xhsLeadsToCsv({
    leads: [{
      userId: "user1001",
      nickname: "路人乙",
      role: "commenter",
      tier: "high",
      intentScore: 90,
      tags: ["防晒", "敏感肌"],
      crmTags: ["敏感肌", "高意向"],
      recommendedChannel: "comment_reply",
    }],
  });
  const header = csv.replace(/^\ufeff/, "").split("\r\n")[0];
  assert.match(header, /"建议切入点","分类标签"$/);
  assert.match(csv, /"防晒、敏感肌、高意向"/);
  const cells = csv.replace(/^\ufeff/, "").split("\r\n")[1].split(",");
  assert.equal(cells.at(-1), '"防晒、敏感肌、高意向"');
});
