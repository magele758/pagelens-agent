import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  DEFAULT_COLLECTION_CRITERIA,
  DEFAULT_EXCLUDE_KEYWORDS,
  DEFAULT_INTENT_KEYWORDS,
  extractAndRankLeads,
  filterAndRankNotes,
  findExcludeHits,
  mergeHotTopics,
  parseChineseCount,
  parseKeywordList,
  parseXhsTimestamp,
  resolveLeadAgeDays,
  scoreLeadIntent,
  scoreNote,
  xhsLeadsToCsv,
} from "../scoring.js";
import {
  inspectXhsPageStatus,
  readXhsNoteDetailAndComments,
  readXhsSearchAndTopics,
} from "../page-extractors.js";
import {
  XHS_SEARCH_SORT_OPTIONS,
  XHS_SEARCH_SORT_ROTATION,
  XHS_SEARCH_SORTS,
  XHS_SEARCH_TIME_RANGES,
  buildSearchUrl,
  isValidXhsSort,
  isValidXhsTimeRange,
  normalizeXhsTimeRange,
} from "../routes.js";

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

test("resource requests inherit intent from the note context and ignore negations/false positives", () => {
  const noteContext = "后续会分享真实店铺案例、具体工作流和成本测算方法";
  const resource = scoreLeadIntent("求", DEFAULT_INTENT_KEYWORDS, noteContext);
  assert.equal(resource.resourceInterest, true);
  assert.equal(resource.intentScore, 34);
  assert.equal(resource.tier, "medium");
  assert.ok(resource.reasons.some(reason => reason.includes("原帖明确提供")));
  assert.equal(scoreLeadIntent("求分享", DEFAULT_INTENT_KEYWORDS, noteContext).resourceInterest, true);
  assert.equal(scoreLeadIntent("想要一份", DEFAULT_INTENT_KEYWORDS, noteContext).resourceInterest, true);
  assert.equal(scoreLeadIntent("求", DEFAULT_INTENT_KEYWORDS, "普通生活记录").resourceInterest, false);
  for (const text of ["不需要", "我不需要，谢谢", "不想要这个", "要求太高了", "市场需求很大", "供不应求"]) {
    assert.equal(scoreLeadIntent(text, DEFAULT_INTENT_KEYWORDS, noteContext).resourceInterest, false, text);
  }
  const extracted = extractAndRankLeads([{
    noteId: "note-resource-1",
    url: "https://www.xiaohongshu.com/explore/note-resource-1",
    title: "跨境店铺实操工作流与成本测算方法",
    content: "评论区留言发模板",
    likes: 120,
    commentCount: 3,
    commentsKnown: true,
    authorId: "author-res",
    authorName: "分享作者",
    comments: [
      { userId: "buyer-res", nickname: "求模板卖家", text: "求" },
      { userId: "neg-res", nickname: "路人甲", text: "我不需要" },
    ],
  }], { minLikes: 50, minComments: 3, includeAuthors: true });
  const buyer = extracted.leads.find(lead => lead.userId === "buyer-res");
  const neg = extracted.leads.find(lead => lead.userId === "neg-res");
  const author = extracted.leads.find(lead => lead.userId === "author-res");
  assert.equal(buyer?.resourceInterest, true);
  assert.equal(buyer?.tier, "medium");
  assert.equal(neg?.resourceInterest, false);
  assert.equal(author?.resourceInterest, false);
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
  assert.equal(buyer.recommendedChannel, undefined);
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
  assert.equal(report.leads[2].recommendedChannel, undefined);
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
  assert.match(csv, /"用户ID","昵称","角色","意向等级","意向分","匹配话题","命中意向词","评论\/内容摘要","IP属地","发布\/评论时间","来源笔记标题","来源笔记链接","用户主页链接","评分来源"/);
  assert.doesNotMatch(csv, /建议触达渠道/);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(csv, /"评论用户"/);
  assert.match(csv, /"高意向"/);
  assert.match(csv, /"100"/);
  assert.match(csv, /"防晒、通勤"/);
  assert.match(csv, /"求链接、多少钱"/);
  assert.match(csv, /"他说""你好"",真的"/);
  assert.match(csv, /"'  =夏季"/);
  assert.match(csv, /"'\+vx"/);
  assert.match(csv, /"'@SUM\(A1\)"/);
  assert.match(csv, /"笔记作者"/);
  assert.match(csv, /"'-不要点"/);
  assert.doesNotMatch(csv, /"私信"|"评论回复"/);
  const headerOnly = xhsLeadsToCsv(null);
  assert.equal(headerOnly.startsWith("\ufeff"), true);
  assert.equal(headerOnly.split("\r\n").length, 1);
});

test("extractor functions serialize without outer bindings", () => {
  for (const fn of [inspectXhsPageStatus, readXhsSearchAndTopics, readXhsNoteDetailAndComments]) {
    const source = fn.toString();
    assert.equal(source.includes("parseChineseCount"), false);
    assert.equal(source.includes("scoreNote"), false);
    assert.equal(source.includes("DEFAULT_INTENT_KEYWORDS"), false);
    assert.equal(source.includes("DEFAULT_COLLECTION_CRITERIA"), false);
    const revived = revive(fn);
    assert.equal(typeof revived, "function");
    assert.equal(revived.name, fn.name);
  }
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

test("XHS search sort accepts auto without emitting sort=auto", () => {
  assert.deepEqual(Object.keys(XHS_SEARCH_SORTS), ["general", "hot", "latest"]);
  assert.deepEqual(XHS_SEARCH_SORTS, {
    general: "general",
    hot: "popularity_descending",
    latest: "time_descending",
  });
  assert.deepEqual(XHS_SEARCH_SORT_OPTIONS, {
    auto: "auto",
    general: "general",
    hot: "popularity_descending",
    latest: "time_descending",
  });
  assert.deepEqual([...XHS_SEARCH_SORT_ROTATION], ["general", "latest", "hot"]);
  assert.equal(Object.isFrozen(XHS_SEARCH_SORT_ROTATION), true);
  assert.throws(() => XHS_SEARCH_SORT_ROTATION.push("new"));
  for (const value of ["auto", "general", "hot", "latest"]) assert.equal(isValidXhsSort(value), true);
  for (const value of ["", "AUTO", "popularity_descending", "time_descending", null, undefined]) {
    assert.equal(isValidXhsSort(value), false);
  }
  const autoUrl = buildSearchUrl("防晒", { sort: "auto" });
  assert.equal(autoUrl, buildSearchUrl("防晒"));
  assert.equal(autoUrl, buildSearchUrl("防晒", { sort: "general" }));
  assert.equal(new URL(autoUrl).searchParams.has("sort"), false);
  assert.equal(new URL(buildSearchUrl("防晒", { sort: "hot" })).searchParams.get("sort"), "popularity_descending");
  assert.equal(new URL(buildSearchUrl("防晒", { sort: "latest" })).searchParams.get("sort"), "time_descending");
});

test("readXhsSearchAndTopics select-sort matches Xiaohongshu web filter labels", () => {
  const page = mount(`${ORIGIN}/search_result?keyword=防晒&type=51`, `
    <div class="filter">
      <button type="button" id="general-sort">综合推荐</button>
      <button type="button" id="hot-sort">最多点赞</button>
      <button type="button" id="latest-sort">最新发布</button>
    </div>
  `);
  try {
    const clicks = [];
    page.document.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", () => clicks.push(button.id));
    });
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" }).sortLabel, "最新发布");
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "time_descending" }).sortLabel, "最新发布");
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "hot" }).sortLabel, "最多点赞");
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "popularity_descending" }).sortLabel, "最多点赞");
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "general" }).sortLabel, "综合推荐");
    assert.equal(page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "auto" }).sortLabel, "综合推荐");
    assert.deepEqual(clicks, ["latest-sort", "latest-sort", "hot-sort", "hot-sort", "general-sort", "general-sort"]);
  } finally {
    page.close();
  }

  const hidden = mount(`${ORIGIN}/search_result?keyword=防晒&type=51`, `
    <div class="search-filter">
      <button type="button" id="filter-trigger">筛选</button>
      <div hidden style="display:none">
        <button type="button" id="hidden-latest">最新</button>
        <button type="button" id="hidden-hot">最热</button>
        <button type="button" id="hidden-general">综合</button>
      </div>
    </div>
    <div role="tablist">
      <button type="button" role="tab" id="visible-latest">最新发布</button>
    </div>
  `);
  try {
    const clicks = [];
    hidden.document.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", () => clicks.push(button.id));
    });
    const sorted = hidden.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortLabel, "最新发布");
    assert.deepEqual(clicks, ["visible-latest"]);
  } finally {
    hidden.close();
  }

  const missing = mount(`${ORIGIN}/search_result?keyword=防晒&type=51`, `<button type="button">筛选</button>`);
  try {
    const sorted = missing.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" });
    assert.equal(sorted.sortSelected, false);
    assert.equal(sorted.sortChanged, false);
    assert.equal(sorted.sortLabel, "");
    assert.ok(sorted.warnings.some(item => item.includes("未找到排序控件")));
  } finally {
    missing.close();
  }
});

test("readXhsSearchAndTopics select-sort skips disabled controls and reports sortChanged", () => {
  const disabledOnly = mount(`${ORIGIN}/search_result?keyword=防晒&type=51`, `
    <div class="filter">
      <button type="button" id="disabled-latest" disabled>最新</button>
      <button type="button" id="aria-disabled-latest" aria-disabled="true">最新发布</button>
    </div>
  `);
  try {
    const clicks = [];
    disabledOnly.document.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", () => clicks.push(button.id));
    });
    const sorted = disabledOnly.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" });
    assert.equal(sorted.sortSelected, false);
    assert.equal(sorted.sortChanged, false);
    assert.deepEqual(clicks, []);
    assert.ok(sorted.warnings.some(item => item.includes("未找到排序控件")));
  } finally {
    disabledOnly.close();
  }

  const skipDisabled = mount(`${ORIGIN}/search_result?keyword=防晒&type=51`, `
    <div class="filter">
      <button type="button" id="disabled-latest" disabled>最新</button>
      <button type="button" id="enabled-latest">最新发布</button>
    </div>
  `);
  try {
    const clicks = [];
    skipDisabled.document.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", () => clicks.push(button.id));
    });
    const sorted = skipDisabled.run(readXhsSearchAndTopics, { action: "select-sort", sort: "time_descending" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortLabel, "最新发布");
    assert.deepEqual(clicks, ["enabled-latest"]);
  } finally {
    skipDisabled.close();
  }

  const inertUrl = `${ORIGIN}/search_result?keyword=${encodeURIComponent("防晒")}&type=51`;
  const inert = mount(inertUrl, `<div class="sort-bar"><button type="button" id="inert-latest">最新</button></div>`);
  try {
    const clicks = [];
    inert.document.querySelector("#inert-latest").addEventListener("click", () => clicks.push("inert-latest"));
    const sorted = inert.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortChanged, false);
    assert.deepEqual(clicks, ["inert-latest"]);
    assert.equal(sorted.url, inertUrl);
  } finally {
    inert.close();
  }

  const activated = mount(inertUrl, `<div class="sort-bar"><button type="button" id="live-latest">最新发布</button></div>`);
  try {
    const button = activated.document.querySelector("#live-latest");
    button.addEventListener("click", () => {
      button.classList.add("active");
      button.setAttribute("aria-selected", "true");
    });
    const sorted = activated.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortChanged, true);
  } finally {
    activated.close();
  }

  const pressed = mount(inertUrl, `<div class="filter"><button type="button" id="pressed-hot">最多点赞</button></div>`);
  try {
    const button = pressed.document.querySelector("#pressed-hot");
    button.addEventListener("click", () => button.setAttribute("aria-pressed", "true"));
    const sorted = pressed.run(readXhsSearchAndTopics, { action: "select-sort", sort: "hot" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortChanged, true);
  } finally {
    pressed.close();
  }

  const moved = mount(inertUrl, `<div class="filter"><button type="button" id="url-latest">最新</button></div>`);
  try {
    const nextUrl = `${inertUrl}&sort=time_descending`;
    moved.document.querySelector("#url-latest").addEventListener("click", () => {
      moved.window.history.pushState({}, "", nextUrl);
    });
    const sorted = moved.run(readXhsSearchAndTopics, { action: "select-sort", sort: "time_descending" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortChanged, true);
    assert.equal(new URL(sorted.url).searchParams.get("sort"), "time_descending");
  } finally {
    moved.close();
  }
});

test("readXhsSearchAndTopics ignores unrelated query changes as sort confirmation", () => {
  const base = `${ORIGIN}/search_result?keyword=${encodeURIComponent("护肤")}`;
  const general = mount(base, `<div class="sort-bar"><button type="button" id="inert-general">综合</button></div>`);
  try {
    general.document.querySelector("#inert-general").addEventListener("click", () => {
      general.window.history.pushState({}, "", `${base}&x=1`);
    });
    const sorted = general.run(readXhsSearchAndTopics, { action: "select-sort", sort: "general" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortChanged, false);
    assert.equal(new URL(sorted.url).searchParams.get("x"), "1");
    assert.equal(new URL(sorted.url).searchParams.has("sort"), false);
  } finally {
    general.close();
  }

  const latest = mount(base, `<div class="sort-bar"><button type="button" id="inert-latest">最新</button></div>`);
  try {
    latest.document.querySelector("#inert-latest").addEventListener("click", () => {
      latest.window.history.pushState({}, "", `${base}&x=1`);
    });
    const sorted = latest.run(readXhsSearchAndTopics, { action: "select-sort", sort: "latest" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortChanged, false);
    assert.equal(new URL(sorted.url).searchParams.get("x"), "1");
    assert.equal(new URL(sorted.url).searchParams.has("sort"), false);
  } finally {
    latest.close();
  }
});

test("readXhsSearchAndTopics does not report a general sort change while latest stays active", () => {
  const url = buildSearchUrl("防晒", { sort: "general" });
  const page = mount(url, `
    <div class="sort-bar">
      <button type="button" aria-selected="true">最新</button>
      <button type="button" aria-selected="false">综合</button>
    </div>
  `);
  try {
    const sorted = page.run(readXhsSearchAndTopics, { action: "select-sort", sort: "general" });
    assert.equal(sorted.sortSelected, true);
    assert.equal(sorted.sortLabel, "综合");
    assert.equal(sorted.sortChanged, false);
    assert.equal(sorted.url, url);
    assert.equal(page.document.querySelector('[aria-selected="true"]').textContent, "最新");
  } finally {
    page.close();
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
    assert.equal(report.leads[0].recommendedChannel, undefined);
    assert.equal(report.leads[0].sourceNoteUrl.includes("xsec_token=DETAILTOK"), true);
    assert.equal(report.leads.some(lead => lead.userId === "author01" && lead.recommendedChannel === undefined), true);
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
  assert.match(header, /"用户ID","昵称","角色","意向等级","意向分","匹配话题","命中意向词","评论\/内容摘要","IP属地","发布\/评论时间","来源笔记标题","来源笔记链接","用户主页链接","评分来源","需求阶段","核心痛点","AI匹配理由","建议切入点","分类标签"$/);
  assert.match(csv, /"无关\/排除"/);
  assert.doesNotMatch(csv, /"暂不触达"|"私信"|"评论回复"/);
  assert.match(csv, /"AI分析"/);
  assert.match(csv, /"规则初筛"/);
  assert.match(csv, /"'-比较"/);
  assert.match(csv, /"'\+不知道怎么选"/);
  assert.match(csv, /"'@明确求购"/);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(csv, /"了解"/);
  assert.match(csv, /"预算不清"/);
  assert.match(csv, /"先问使用场景"/);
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

const FRESH_NOW = new Date(2026, 4, 20, 12, 0, 0).getTime();
const HOUR_MS = 60 * 60 * 1000;
const DAY = 24 * HOUR_MS;

test("XHS search time range aliases normalize English and Chinese labels", () => {
  assert.deepEqual({ ...XHS_SEARCH_TIME_RANGES }, { all: "all", day: "day", week: "week", half_year: "half_year" });
  assert.throws(() => { XHS_SEARCH_TIME_RANGES.month = "month"; });
  for (const value of ["all", "any", "不限", ""]) assert.equal(normalizeXhsTimeRange(value), "all");
  for (const value of ["day", "1d", "24h", "一天内", "1天内", "24小时内", " DAY "]) assert.equal(normalizeXhsTimeRange(value), "day");
  for (const value of ["week", "7d", "一周内", "7天内", "近7天"]) assert.equal(normalizeXhsTimeRange(value), "week");
  for (const value of ["half_year", "half-year", "halfYear", "180d", "半年内", "近半年"]) assert.equal(normalizeXhsTimeRange(value), "half_year");
  assert.equal(normalizeXhsTimeRange("month"), "all");
  assert.equal(normalizeXhsTimeRange(undefined), "all");
  assert.equal(normalizeXhsTimeRange(null, "week"), "week");
  assert.equal(normalizeXhsTimeRange("bogus", "一天内"), "day");
  assert.equal(normalizeXhsTimeRange({}), "all");
  assert.equal(isValidXhsTimeRange("半年内"), true);
  assert.equal(isValidXhsTimeRange("halfYear"), true);
  assert.equal(isValidXhsTimeRange(""), true);
  assert.equal(isValidXhsTimeRange("month"), false);
  assert.equal(isValidXhsTimeRange(null), false);
  assert.equal(isValidXhsTimeRange(7), false);
});

test("parseXhsTimestamp reads relative, short, full, ISO and epoch labels", () => {
  const at = (...args) => new Date(...args).getTime();
  assert.equal(parseXhsTimestamp("刚刚", FRESH_NOW), FRESH_NOW);
  assert.equal(parseXhsTimestamp("30秒前", FRESH_NOW), FRESH_NOW - 30 * 1000);
  assert.equal(parseXhsTimestamp("5分钟前", FRESH_NOW), FRESH_NOW - 5 * 60 * 1000);
  assert.equal(parseXhsTimestamp("3小时前", FRESH_NOW), FRESH_NOW - 3 * HOUR_MS);
  assert.equal(parseXhsTimestamp("3天前 广东", FRESH_NOW), FRESH_NOW - 3 * DAY);
  assert.equal(parseXhsTimestamp("3 天前", FRESH_NOW), FRESH_NOW - 3 * DAY);
  assert.equal(parseXhsTimestamp("2周前", FRESH_NOW), FRESH_NOW - 14 * DAY);
  assert.equal(parseXhsTimestamp("2个月前", FRESH_NOW), FRESH_NOW - 60 * DAY);
  assert.equal(parseXhsTimestamp("1年前", FRESH_NOW), FRESH_NOW - 365 * DAY);
  assert.equal(parseXhsTimestamp("今天 08:15", FRESH_NOW), at(2026, 4, 20, 8, 15));
  assert.equal(parseXhsTimestamp("今天", FRESH_NOW), at(2026, 4, 20));
  assert.equal(parseXhsTimestamp("昨天 12:30", FRESH_NOW), at(2026, 4, 19, 12, 30));
  assert.equal(parseXhsTimestamp("前天", FRESH_NOW), at(2026, 4, 18));
  assert.equal(parseXhsTimestamp("编辑于 昨天 21:05 上海", FRESH_NOW), at(2026, 4, 19, 21, 5));
  assert.equal(parseXhsTimestamp("昨天 IP属地：广东", FRESH_NOW), at(2026, 4, 19));
  assert.equal(parseXhsTimestamp("05-12 浙江", FRESH_NOW), at(2026, 4, 12));
  assert.equal(parseXhsTimestamp("5-21", FRESH_NOW), at(2026, 4, 21), "within 24h in the future stays this year");
  assert.equal(parseXhsTimestamp("5-22", FRESH_NOW), at(2025, 4, 22), "more than 24h ahead rolls back a year");
  assert.equal(parseXhsTimestamp("12-30", FRESH_NOW), at(2025, 11, 30));
  assert.equal(parseXhsTimestamp("3月8日", FRESH_NOW), at(2026, 2, 8));
  assert.equal(parseXhsTimestamp("2025-11-02 北京", FRESH_NOW), at(2025, 10, 2));
  assert.equal(parseXhsTimestamp("发布于 2025-11-02 14:30", FRESH_NOW), at(2025, 10, 2, 14, 30));
  assert.equal(parseXhsTimestamp("2025/01/05", FRESH_NOW), at(2025, 0, 5));
  assert.equal(parseXhsTimestamp("2024年12月31日", FRESH_NOW), at(2024, 11, 31));
  assert.equal(parseXhsTimestamp("2026-05-18T10:00:00.000Z", FRESH_NOW), Date.parse("2026-05-18T10:00:00.000Z"));
  assert.equal(parseXhsTimestamp(1700000000000, FRESH_NOW), 1700000000000);
  assert.equal(parseXhsTimestamp(1700000000, FRESH_NOW), 1700000000000);
  assert.equal(parseXhsTimestamp("1700000000000", FRESH_NOW), 1700000000000);
  for (const bad of ["", "   ", null, undefined, true, "哈哈", "13-45", "2025-02-30", "25:61", NaN, -5, {}]) {
    assert.equal(parseXhsTimestamp(bad, FRESH_NOW), null, `expected null for ${String(bad)}`);
  }
  const live = parseXhsTimestamp("1分钟前");
  assert.ok(Math.abs(Date.now() - 60 * 1000 - live) < 5000);
});

test("resolveLeadAgeDays returns non-negative fractional days or null", () => {
  assert.equal(resolveLeadAgeDays("3天前", FRESH_NOW), 3);
  assert.equal(resolveLeadAgeDays("12小时前", FRESH_NOW), 0.5);
  assert.equal(resolveLeadAgeDays("刚刚", FRESH_NOW), 0);
  assert.equal(resolveLeadAgeDays("5-21", FRESH_NOW), 0, "slightly future dates clamp to 0");
  assert.equal(resolveLeadAgeDays("哈哈", FRESH_NOW), null);
  assert.equal(resolveLeadAgeDays("", FRESH_NOW), null);
  assert.equal(resolveLeadAgeDays("2025-05-20", FRESH_NOW), 365.5);
  assert.equal(resolveLeadAgeDays("2025-05-20 12:00", FRESH_NOW), 365);
});

test("exclusion keywords: defaults stay opt-in and scoreNote rejects matched notes", () => {
  assert.equal(DEFAULT_EXCLUDE_KEYWORDS.includes("代运营"), true);
  assert.equal(DEFAULT_EXCLUDE_KEYWORDS.length, 8);
  assert.throws(() => DEFAULT_EXCLUDE_KEYWORDS.push("x"));
  assert.deepEqual([...DEFAULT_COLLECTION_CRITERIA.excludeKeywords], []);
  assert.equal(DEFAULT_COLLECTION_CRITERIA.maxLeadAgeDays, 0);
  assert.throws(() => DEFAULT_COLLECTION_CRITERIA.excludeKeywords.push("x"));

  const plain = scoreNote({ title: "代运营经验", likes: 500, commentsKnown: false });
  assert.equal(plain.qualified, true, "defaults do not exclude anything");
  assert.equal(plain.excludedByKeyword, false);
  assert.deepEqual(plain.excludeHits, []);

  const byTitle = scoreNote({ title: "招代理 防晒", likes: 500, commentsKnown: false }, { excludeKeywords: "招代理，刷单" });
  assert.equal(byTitle.qualified, false);
  assert.equal(byTitle.excludedByKeyword, true);
  assert.deepEqual(byTitle.excludeHits, ["招代理"]);
  assert.ok(byTitle.reasons.includes("命中排除词：招代理"));

  const byAuthor = scoreNote({ title: "普通分享", authorName: "XX代运营工作室", likes: 500, commentsKnown: false }, { excludeKeywords: ["代运营"] });
  assert.equal(byAuthor.excludedByKeyword, true);
  const byNickname = scoreNote({ title: "普通分享", author: { nickname: "加vx领资料" }, likes: 500 }, { excludeKeywords: ["VX"] });
  assert.equal(byNickname.excludedByKeyword, true, "case-insensitive author nickname match");
  assert.deepEqual(byNickname.excludeHits, ["VX"]);
  const byTag = scoreNote({ title: "分享", hashtags: ["互粉"], likes: 500 }, { excludeKeywords: "互粉\n刷单" });
  assert.deepEqual(byTag.excludeHits, ["互粉"]);

  assert.deepEqual(findExcludeHits(["Hello 刷单", null, ["互赞"]], ["刷单", "互赞", "代运营"]), ["刷单", "互赞"]);
  assert.deepEqual(findExcludeHits("abc", []), []);
  assert.deepEqual(findExcludeHits("", ["刷单"]), []);
});

test("filterAndRankNotes never returns excluded notes, even as liked fallback", () => {
  const ranked = filterAndRankNotes([
    { noteId: "ex1aaaa", title: "刷单赚钱", likes: 100, commentsKnown: false },
    { noteId: "ex2bbbb", title: "互赞群", likes: 20, commentsKnown: false },
    { noteId: "ok3cccc", title: "防晒", likes: 10, commentsKnown: false },
  ], { minLikes: 50, excludeKeywords: ["刷单", "互赞"] });
  assert.deepEqual(ranked.notes, []);
  assert.deepEqual(ranked.fallbackNotes.map(note => note.noteId), ["ok3cccc"]);
  assert.equal(ranked.stats.excludedByKeywords, 2);
  assert.equal(ranked.stats.qualified, 0);
  assert.equal(ranked.stats.fallback, true);

  const allExcluded = filterAndRankNotes([{ noteId: "ex1aaaa", title: "刷单", likes: 100 }], { excludeKeywords: "刷单" });
  assert.deepEqual(allExcluded.fallbackNotes, []);
  assert.equal(allExcluded.stats.fallback, false);
  assert.equal(filterAndRankNotes([{ noteId: "n1", likes: 100 }]).stats.excludedByKeywords, 0);
});

test("extractAndRankLeads applies exclusion words and lead-level freshness", () => {
  const notes = [
    {
      noteId: "oldviral1",
      title: "老爆款防晒",
      content: "长期好评",
      publishTime: "2024-01-01",
      authorIpLocation: "广东",
      likes: 5000,
      commentCount: 4,
      commentsKnown: true,
      authorId: "authorOld",
      authorName: "老作者",
      comments: [
        { userId: "fresh1", nickname: "新评论", text: "求链接", time: "2小时前", ipLocation: "上海" },
        { userId: "viralfan", nickname: "老帖新粉", text: "求链接", time: "3小时前 北京" },
        { userId: "stale1", nickname: "老评论", text: "求链接", time: "2024-02-01" },
        { userId: "notime1", nickname: "无时间", text: "求链接" },
        { userId: "spam1", nickname: "刷单小号", text: "互粉吗" },
      ],
    },
    {
      noteId: "fresh2",
      title: "防晒推荐",
      content: "新品",
      publishTime: "3天前",
      authorIpLocation: "浙江",
      likes: 300,
      commentCount: 3,
      commentsKnown: true,
      authorId: "authorNew",
      authorName: "新作者",
      comments: [{ userId: "fresh1", nickname: "新评论", text: "求链接", time: "10分钟前", ipLocation: "江苏" }],
    },
    {
      noteId: "spamnote",
      title: "代运营招商",
      likes: 900,
      commentCount: 3,
      commentsKnown: true,
      comments: [{ userId: "x1", nickname: "路人", text: "求链接" }],
    },
  ];
  const criteria = { minLikes: 50, minComments: 3, includeAuthors: true, excludeKeywords: "刷单、代运营", maxLeadAgeDays: 7, nowMs: FRESH_NOW };
  const report = extractAndRankLeads(notes, criteria);
  assert.deepEqual(report.leads.map(lead => lead.userId), ["fresh1", "viralfan", "notime1", "authorNew"]);
  const fresh = report.leads[0];
  assert.equal(fresh.appearances, 2);
  assert.equal(fresh.leadTime, "10分钟前", "fresher duplicate wins the merge at equal intent");
  assert.equal(fresh.commentTime, "10分钟前");
  assert.equal(fresh.sourceNoteId, "fresh2");
  assert.equal(fresh.ipLocation, "江苏");
  assert.equal(fresh.leadTimestamp, FRESH_NOW - 10 * 60 * 1000);
  assert.equal(fresh.leadAgeDays, 0);
  const fan = report.leads[1];
  assert.equal(fan.sourceNoteId, "oldviral1", "fresh comments on old viral notes are preserved");
  assert.equal(fan.notePublishTime, "2024-01-01");
  assert.equal(fan.leadTime, "3小时前 北京");
  assert.equal(fan.leadAgeDays, 0.1);
  const noTime = report.leads[2];
  assert.equal(noTime.leadTime, "");
  assert.equal(noTime.leadTimestamp, null);
  assert.equal(noTime.leadAgeDays, null);
  const author = report.leads[3];
  assert.equal(author.role, "author");
  assert.equal(author.commentTime, "3天前");
  assert.equal(author.notePublishTime, "3天前");
  assert.equal(author.leadTime, "3天前");
  assert.equal(author.leadAgeDays, 3);
  assert.equal(author.leadTimestamp, FRESH_NOW - 3 * DAY);
  assert.equal(author.ipLocation, "浙江");
  assert.equal(report.summary.excludedByKeywords, 2);
  assert.equal(report.summary.excludedExpired, 2);
  assert.equal(report.summary.totalLeads, 4);

  const unlimited = extractAndRankLeads(notes, { ...criteria, maxLeadAgeDays: 0, excludeKeywords: [] });
  assert.equal(unlimited.summary.excludedExpired, undefined);
  assert.equal(unlimited.summary.excludedByKeywords, undefined);
  assert.equal(unlimited.leads.some(lead => lead.userId === "stale1"), true);
  assert.equal(unlimited.leads.some(lead => lead.userId === "spam1"), true);
  const oldAuthor = unlimited.leads.find(lead => lead.userId === "authorOld");
  assert.equal(oldAuthor.commentTime, "2024-01-01");
  assert.equal(oldAuthor.ipLocation, "广东");
  assert.equal(oldAuthor.leadAgeDays, Math.round(((FRESH_NOW - new Date(2024, 0, 1).getTime()) / DAY) * 10) / 10);

  const authorWords = extractAndRankLeads([{
    noteId: "n9", title: "防晒", likes: 100, commentCount: 0, commentsKnown: true, comments: [],
    searchKeyword: "互赞", authorId: "a9", authorName: "作者九",
  }], { minComments: 0, excludeKeywords: ["互赞"] });
  assert.equal(authorWords.summary.totalLeads, 0);
  assert.equal(authorWords.summary.excludedByKeywords, 1, "author skipped when its topics hit an exclusion word");

  const noPublish = extractAndRankLeads([{ noteId: "n8", title: "防晒", likes: 100, commentsKnown: false, authorId: "a8", authorName: "作者八" }], { nowMs: FRESH_NOW, maxLeadAgeDays: 1 });
  assert.equal(noPublish.leads[0].commentTime, "");
  assert.equal(noPublish.leads[0].ipLocation, "");
  assert.equal(noPublish.leads[0].leadAgeDays, null, "unknown note age is never treated as expired");
});

test("xhsLeadsToCsv fills 发布/评论时间 from leadTime, commentTime, then notePublishTime", () => {
  const csv = xhsLeadsToCsv({
    leads: [
      { userId: "u1", nickname: "甲", role: "commenter", leadTime: "2小时前", commentTime: "旧", notePublishTime: "2024-01-01" },
      { userId: "u2", nickname: "乙", role: "commenter", commentTime: "昨天 12:30" },
      { userId: "u3", nickname: "丙", role: "author", notePublishTime: "05-12" },
      { userId: "u4", nickname: "丁", role: "author" },
    ],
  });
  const rows = csv.replace(/^\ufeff/, "").split("\r\n").map(line => line.split(","));
  const column = rows[0].indexOf('"发布/评论时间"');
  assert.equal(column, rows[0].indexOf('"IP属地"') + 1);
  assert.deepEqual(rows.slice(1).map(row => row[column]), ['"2小时前"', '"昨天 12:30"', '"05-12"', '""']);
});

const timeFilterHtml = (activeTime = "time-all") => `
  <div class="search-layout">
    <div class="filter" id="filter-trigger"><span>筛选</span></div>
    <div class="filter-panel" id="filter-panel" hidden>
      <div class="filters"><span>排序依据</span><div class="tag-container"><div class="tags active"><span>综合</span></div><div class="tags"><span>最新</span></div></div></div>
      <div class="filters"><span>笔记类型</span><div class="tag-container"><div class="tags active" id="type-all"><span>不限</span></div><div class="tags"><span>视频</span></div></div></div>
      <div class="filters"><span>发布时间</span><div class="tag-container">
        <div class="tags${activeTime === "time-all" ? " active" : ""}" id="time-all"><span>不限</span></div>
        <div class="tags${activeTime === "time-day" ? " active" : ""}" id="time-day"><span>一天内</span></div>
        <div class="tags${activeTime === "time-week" ? " active" : ""}" id="time-week"><span>一周内</span></div>
        <div class="tags${activeTime === "time-half" ? " active" : ""}" id="time-half"><span>半年内</span></div>
      </div></div>
    </div>
  </div>
  <div class="feeds-container"><section class="note-item"><a class="cover" href="/search_result/note111aaa?xsec_token=T"><span class="title">一天内必看</span></a></section></div>
`;

function recordTimeFilterClicks(page, { revealOnTrigger = true } = {}) {
  const clicks = [];
  const panel = page.document.getElementById("filter-panel");
  page.document.getElementById("filter-trigger").addEventListener("click", () => {
    clicks.push("trigger");
    if (revealOnTrigger) panel.hidden = false;
  });
  for (const id of ["type-all", "time-all", "time-day", "time-week", "time-half"]) {
    page.document.getElementById(id).addEventListener("click", () => clicks.push(id));
  }
  return clicks;
}

test("readXhsSearchAndTopics select-time-range opens 筛选 once and clicks the 发布时间 option", () => {
  const url = `${ORIGIN}/search_result?keyword=%E9%98%B2%E6%99%92`;
  const page = mount(url, timeFilterHtml());
  try {
    const clicks = recordTimeFilterClicks(page);
    const result = page.run(readXhsSearchAndTopics, { expectedUrl: url, action: "select-time-range", timeRange: "一周内" });
    assert.equal(result.ok, true);
    assert.equal(result.timeRange, "week");
    assert.equal(result.timeRangeSelected, true);
    assert.equal(result.timeRangeChanged, true);
    assert.equal(result.timeRangeLabel, "一周内");
    assert.deepEqual(clicks, ["trigger", "time-week"]);
    assert.equal(result.sortSelected, false);
    assert.equal(result.notes.length, 1, "existing fields stay intact");
    assert.deepEqual(result.warnings, []);

    const again = page.run(readXhsSearchAndTopics, { expectedUrl: url, action: "select-time-range", timeRange: "half_year" });
    assert.equal(again.timeRange, "half_year");
    assert.equal(again.timeRangeLabel, "半年内");
    assert.deepEqual(clicks, ["trigger", "time-week", "time-half"], "visible panel is reused without re-clicking 筛选");
  } finally {
    page.close();
  }
});

test("readXhsSearchAndTopics select-time-range scopes 不限 to the 发布时间 row and skips active options", () => {
  const url = `${ORIGIN}/search_result?keyword=x`;
  const page = mount(url, timeFilterHtml("time-week"));
  try {
    const clicks = recordTimeFilterClicks(page);
    const reset = page.run(readXhsSearchAndTopics, { expectedUrl: url, action: "select-time-range", timeRange: "不限" });
    assert.equal(reset.timeRange, "all");
    assert.equal(reset.timeRangeSelected, true);
    assert.equal(reset.timeRangeChanged, true);
    assert.equal(reset.timeRangeLabel, "不限");
    assert.deepEqual(clicks, ["trigger", "time-all"], "must not click the 笔记类型 不限");

    const active = page.run(readXhsSearchAndTopics, { expectedUrl: url, action: "select-time-range", timeRange: "7d" });
    assert.equal(active.timeRangeSelected, true);
    assert.equal(active.timeRangeChanged, false, "already-active option is not toggled");
    assert.deepEqual(clicks, ["trigger", "time-all"]);
  } finally {
    page.close();
  }
});

test("readXhsSearchAndTopics select-time-range falls back to hover-only panels and warns when missing", () => {
  const url = `${ORIGIN}/search_result?keyword=x`;
  const hover = mount(url, timeFilterHtml());
  try {
    const clicks = recordTimeFilterClicks(hover, { revealOnTrigger: false });
    const result = hover.run(readXhsSearchAndTopics, { expectedUrl: url, action: "select-time-range", timeRange: "day" });
    assert.equal(result.timeRangeSelected, true);
    assert.equal(result.timeRangeLabel, "一天内");
    assert.deepEqual(clicks, ["trigger", "time-day"]);
  } finally {
    hover.close();
  }

  const bare = mount(url, `<div class="feeds-container"><section class="note-item"><a class="cover" href="/search_result/note111aaa?xsec_token=T"><span class="title">一天内</span></a></section></div>`);
  try {
    const result = bare.run(readXhsSearchAndTopics, { expectedUrl: url, action: "select-time-range", timeRange: "一天内" });
    assert.equal(result.ok, true, "missing control is non-fatal");
    assert.equal(result.timeRangeSelected, false);
    assert.equal(result.timeRangeChanged, false);
    assert.equal(result.timeRangeLabel, "");
    assert.ok(result.warnings.some(item => /未找到发布时间筛选「一天内」/.test(item)));
    const read = bare.run(readXhsSearchAndTopics, { expectedUrl: url });
    assert.equal(read.timeRange, "all");
    assert.equal(read.timeRangeSelected, false);
    assert.equal(read.filterTriggerFound, false);
  } finally {
    bare.close();
  }
});

test("readXhsSearchAndTopics select-time-range handles 已筛选 trigger, parent @mouseenter hover without click-close, BEM active classes, and dismisses popover", () => {
  const url = `${ORIGIN}/search_result?keyword=%E8%B7%A8%E5%A2%83%E7%94%B5%E5%95%86`;
  const html = `
    <div class="search-layout">
      <div class="filter-box" id="filter-wrap">
        <span id="filter-label">已筛选</span>
        <svg class="reds-icon" width="16" height="16"></svg>
      </div>
      <div class="filter-popover" id="filter-pop" hidden>
        <div class="group"><div class="group-title">排序依据</div><div class="tags"><span>综合</span><span>最新</span></div></div>
        <div class="group"><div class="group-title">笔记类型</div><div class="tags"><span>不限</span><span>视频</span><span>图文</span></div></div>
        <div class="group"><div class="group-title">发布时间</div><div class="tags"><span id="t-all">不限</span><span id="t-day">一天内</span><span id="t-week">一周内</span><span id="t-half">半年内</span></div></div>
      </div>
      <div class="feeds-container"><section class="note-item"><a class="cover" href="/search_result/note999abc?xsec_token=T"><span class="title">跨境电商</span></a></section></div>
    </div>
  `;
  const page = mount(url, html);
  try {
    const events = [];
    const wrap = page.document.getElementById("filter-wrap");
    const pop = page.document.getElementById("filter-pop");
    const half = page.document.getElementById("t-half");
    // Non-bubbling mouseenter bound on the parent wrapper (standard Vue @mouseenter)
    wrap.addEventListener("mouseenter", () => {
      events.push("wrap:mouseenter");
      pop.hidden = false;
    });
    wrap.addEventListener("click", () => {
      events.push("wrap:click");
      pop.hidden = !pop.hidden;
    });
    pop.addEventListener("mouseleave", () => {
      events.push("pop:mouseleave");
      pop.hidden = true;
    });
    half.addEventListener("click", () => {
      events.push("half:click");
      half.className = "tag-active";
    });

    const first = page.run(readXhsSearchAndTopics, {
      expectedUrl: url, action: "select-time-range", timeRange: "half_year",
    });
    assert.equal(first.timeRangeSelected, true);
    assert.equal(first.timeRangeChanged, true);
    assert.equal(first.timeRangeLabel, "半年内");
    assert.equal(first.filterTriggerFound, true);
    assert.equal(first.filterPanelTriggered, true);
    assert.deepEqual(events, ["wrap:mouseenter", "half:click", "pop:mouseleave"], "hover opens without toggle-clicking, selects 半年内, and dismisses popover");
    assert.equal(pop.hidden, true);

    // Second pass: BEM tag-active class is recognized so 半年内 is not clicked again
    events.length = 0;
    const second = page.run(readXhsSearchAndTopics, {
      expectedUrl: url, action: "select-time-range", timeRange: "half_year",
    });
    assert.equal(second.timeRangeSelected, true);
    assert.equal(second.timeRangeChanged, false);
    assert.equal(second.timeRangeLabel, "半年内");
    assert.deepEqual(events, ["wrap:mouseenter", "pop:mouseleave"]);
  } finally {
    page.close();
  }
});

test("readXhsSearchAndTopics select-time-range supports two-step async hover/none modes without premature hidden click", () => {
  const url = `${ORIGIN}/search_result?keyword=x`;
  const page = mount(url, `
    <div class="filter" id="trigger"><span>筛选</span></div>
    <div class="filter-panel" id="panel" hidden>
      <div><span>不限</span><span>一天内</span><span>一周内</span><span id="half">半年内</span></div>
    </div>
  `);
  try {
    let clickedHalf = 0;
    const trigger = page.document.getElementById("trigger");
    const panel = page.document.getElementById("panel");
    const half = page.document.getElementById("half");
    let hoverFired = false;
    trigger.addEventListener("mouseenter", () => { hoverFired = true; });
    half.addEventListener("click", () => { clickedHalf += 1; });

    // Step 1: hover triggers async mount (panel still hidden synchronously)
    const step1 = page.run(readXhsSearchAndTopics, {
      expectedUrl: url, action: "select-time-range", timeRange: "half_year", filterTriggerMode: "hover", allowHiddenFallback: false,
    });
    assert.equal(hoverFired, true);
    assert.equal(step1.filterTriggerFound, true);
    assert.equal(step1.filterPanelTriggered, true);
    assert.equal(step1.timeRangeSelected, false);
    assert.equal(clickedHalf, 0);

    // Vue mounts panel asynchronously
    panel.hidden = false;

    // Step 2: mode=none picks the now-visible option without touching trigger
    const step2 = page.run(readXhsSearchAndTopics, {
      expectedUrl: url, action: "select-time-range", timeRange: "half_year", filterTriggerMode: "none", allowHiddenFallback: false,
    });
    assert.equal(step2.timeRangeSelected, true);
    assert.equal(step2.timeRangeChanged, true);
    assert.equal(step2.timeRangeLabel, "半年内");
    assert.equal(clickedHalf, 1);
  } finally {
    page.close();
  }
});

test("readXhsNoteDetailAndComments extracts the note publish date and IP without using comment dates", () => {
  const detail = (dateHtml) => `
    <div id="noteContainer" class="note-container" data-note-id="note777abc">
      <div class="author-container"><a href="/user/profile/auth777"><span class="username">作者丁</span></a></div>
      <div class="comments-container">
        <div class="comment-item" data-comment-id="c1">
          <a href="/user/profile/cmt001"><span class="name">评论者</span></a>
          <div class="content">求链接</div>
          <div class="date">昨天 12:30 上海</div>
        </div>
      </div>
      <div class="note-content">
        <div id="detail-title">防晒清单</div>
        <div id="detail-desc"><span class="note-text">正文</span></div>
        ${dateHtml}
      </div>
    </div>`;
  const url = `${ORIGIN}/explore/note777abc`;
  const cases = [
    [`<div class="bottom-container"><span class="date">编辑于 3天前 广东</span></div>`, "3天前", "广东"],
    [`<div class="bottom-container"><span class="date">发布于 2025-11-02 北京</span></div>`, "2025-11-02", "北京"],
    [`<span class="date">05-12</span>`, "05-12", ""],
    [`<span class="publish-time">昨天 21:05 IP属地：浙江</span>`, "昨天 21:05", "浙江"],
    ["", "", ""],
  ];
  for (const [dateHtml, publishTime, ipLocation] of cases) {
    const page = mount(url, detail(dateHtml));
    try {
      const result = page.run(readXhsNoteDetailAndComments, { expectedUrl: url });
      assert.equal(result.note.publishTime, publishTime, dateHtml);
      assert.equal(result.note.authorIpLocation, ipLocation, dateHtml);
      assert.equal(result.comments[0].time, "昨天 12:30");
      assert.equal(result.comments[0].ipLocation, "上海");
    } finally {
      page.close();
    }
  }
});
