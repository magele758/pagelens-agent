import assert from "node:assert/strict";
import {
  XHS_ORIGIN,
  XHS_EXPLORE_URL,
  XHS_SEARCH_SORTS,
  XHS_FEATURES,
  isXiaohongshuUrl,
  isXiaohongshuSearchUrl,
  isXiaohongshuNoteUrl,
  isXiaohongshuProfileUrl,
  extractNoteId,
  extractUserId,
  buildSearchUrl,
  normalizeNoteUrl,
  normalizeUserProfileUrl,
  waitWithAbort,
  openXhsWorkflowTab,
} from "../routes.js";
import {
  XHS_OUTREACH_LEDGER_KEY,
  XHS_OUTREACH_TIERS,
  DEFAULT_MESSAGE_TEMPLATES,
  DEFAULT_OUTREACH_CONFIG,
  normalizeOutreachConfig,
  checkMessageSafety,
  computeTextSimilarity,
  renderMessageTemplate,
  isWithinActiveHours,
  createEmptyLedger,
  loadOutreachLedger,
  saveOutreachLedger,
  getQuotaSnapshot,
  planOutreachBatch,
  recordOutreachAttempt,
} from "../outreach-policy.js";

const NOON = new Date(2026, 5, 15, 12, 0, 0).getTime();
const NIGHT = new Date(2026, 5, 15, 23, 10, 0).getTime();
let passed = 0;

function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} ${name}`);
}

async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} ${name}`);
}

function lead(userId, extra = {}) {
  return {
    userId,
    nickname: extra.nickname || `用户${userId}`,
    topic: extra.topic || "护肤避坑",
    noteTitle: extra.noteTitle || "夏日流程",
    intent: extra.intent || "想了解步骤",
    commentSnippet: extra.commentSnippet || "求一个清单",
    ...extra,
    userId,
  };
}

function tabDouble(initial = [], { transform } = {}) {
  const tabs = initial.map(item => ({ status: "complete", pendingUrl: "", ...item }));
  const calls = { create: [], update: [], get: 0 };
  let seq = 80;
  return {
    calls,
    tabs,
    async get(id) {
      calls.get += 1;
      const found = tabs.find(item => item.id === id);
      if (!found) return null;
      const copy = { ...found };
      return transform ? transform(copy) : copy;
    },
    async create(props) {
      calls.create.push(props);
      for (const item of tabs) item.active = false;
      const created = { id: seq++, status: "complete", pendingUrl: "", active: true, ...props, url: props.url };
      tabs.push(created);
      return { ...created };
    },
    async update(id, props) {
      calls.update.push({ id, props });
      const tab = tabs.find(item => item.id === id);
      if (!tab) return undefined;
      if (props.url) {
        tab.url = props.url;
        tab.status = "complete";
        tab.pendingUrl = "";
      }
      if (props.active) {
        for (const item of tabs) item.active = item.id === id;
      }
      return { ...tab };
    },
  };
}

check("routes keep wave 0 exports and search builders", () => {
  assert.equal(XHS_ORIGIN, "https://www.xiaohongshu.com");
  assert.equal(XHS_EXPLORE_URL, "https://www.xiaohongshu.com/explore");
  assert.equal(XHS_SEARCH_SORTS.hot, "popularity_descending");
  assert.equal(XHS_SEARCH_SORTS.latest, "time_descending");
  assert.equal(XHS_FEATURES["xhs-lead-discovery"].href, XHS_EXPLORE_URL);
  const hot = new URL(buildSearchUrl("  #护肤 ", { sort: "hot" }));
  assert.equal(hot.origin, XHS_ORIGIN);
  assert.equal(hot.pathname, "/search_result");
  assert.equal(hot.searchParams.get("keyword"), "护肤");
  assert.equal(hot.searchParams.get("sort"), "popularity_descending");
  assert.equal(hot.searchParams.get("source"), "web_search_result_notes");
  assert.equal(hot.searchParams.get("type"), "51");
  const general = new URL(buildSearchUrl("通勤", { sort: "general" }));
  assert.equal(general.searchParams.get("sort"), null);
  const latest = new URL(buildSearchUrl("通勤", { sort: "latest" }));
  assert.equal(latest.searchParams.get("sort"), "time_descending");
  assert.equal(isXiaohongshuSearchUrl(hot.href), true);
});

check("https origin allows only apex and www", () => {
  const accepted = [
    "https://www.xiaohongshu.com/explore",
    "https://xiaohongshu.com/search_result?keyword=a",
    "https://WWW.XIAOHONGSHU.COM/explore/abc",
    "https://www.xiaohongshu.com:443/explore",
  ];
  for (const raw of accepted) assert.equal(isXiaohongshuUrl(raw), true, raw);
  const rejected = [
    "http://www.xiaohongshu.com/explore",
    "http://xiaohongshu.com/explore",
    "https://www.xiaohongshu.com:8443/explore",
    "https://xiaohongshu.com:80/explore",
    "https://user:pass@www.xiaohongshu.com/explore",
    "https://user@www.xiaohongshu.com/explore",
    "https://www.xiaohongshu.com.evil.com/explore",
    "https://xiaohongshu.com.evil.com/explore",
    "https://notxiaohongshu.com/explore",
    "https://m.xiaohongshu.com/explore",
    "https://xiaohongshu.com@evil.com/explore",
    "javascript:alert(1)",
    "https://evil.example/explore/abc",
    "",
  ];
  for (const raw of rejected) assert.equal(isXiaohongshuUrl(raw), false, raw);
});

check("note and profile helpers reject spoofed origins", () => {
  const note = "https://www.xiaohongshu.com/explore/abc123?xsec_token=tok&xsec_source=pc";
  assert.equal(isXiaohongshuNoteUrl(note), true);
  assert.equal(isXiaohongshuNoteUrl("https://www.xiaohongshu.com/discovery/item/abc123"), true);
  assert.equal(isXiaohongshuNoteUrl("https://www.xiaohongshu.com/search_result/6aeb03d10000000003003530?xsec_token=ABdsA26&xsec_source="), true);
  assert.equal(extractNoteId("https://www.xiaohongshu.com/search_result/6aeb03d10000000003003530?xsec_token=ABdsA26"), "6aeb03d10000000003003530");
  const normalizedSearchNote = normalizeNoteUrl("https://www.xiaohongshu.com/search_result/6aeb03d10000000003003530?xsec_token=ABdsA26&xsec_source=");
  assert.equal(normalizedSearchNote, "https://www.xiaohongshu.com/explore/6aeb03d10000000003003530?xsec_token=ABdsA26&xsec_source=pc_search");
  assert.equal(isXiaohongshuNoteUrl("http://www.xiaohongshu.com/explore/abc123"), false);
  assert.equal(extractNoteId(note), "abc123");
  assert.equal(extractNoteId("/explore/abc123"), "abc123");
  assert.equal(extractNoteId("http://www.xiaohongshu.com/explore/abc123"), null);
  assert.equal(extractNoteId("https://evil.example/explore/abc123"), null);
  assert.equal(extractNoteId("https://user:pass@www.xiaohongshu.com/explore/abc123"), null);
  const canonical = new URL(normalizeNoteUrl(note));
  assert.equal(canonical.origin, XHS_ORIGIN);
  assert.equal(canonical.pathname, "/explore/abc123");
  assert.equal(canonical.searchParams.get("xsec_token"), "tok");
  assert.equal(canonical.searchParams.get("xsec_source"), "pc");
  assert.equal(normalizeNoteUrl("https://www.xiaohongshu.com:8443/explore/abc123"), null);
  const profile = "https://xiaohongshu.com/user/profile/user1234?xsec_token=1";
  assert.equal(isXiaohongshuProfileUrl(profile), true);
  assert.equal(extractUserId(profile), "user1234");
  assert.equal(extractUserId("https://www.xiaohongshu.com.evil.com/user/profile/user1234"), null);
  assert.equal(normalizeUserProfileUrl(profile), "https://www.xiaohongshu.com/user/profile/user1234");
  assert.equal(normalizeUserProfileUrl("abcd1234"), "https://www.xiaohongshu.com/user/profile/abcd1234");
  assert.equal(normalizeUserProfileUrl("short"), null);
  assert.equal(normalizeUserProfileUrl("https://evil.example/user/profile/user1234"), null);
});

await checkAsync("waitWithAbort settles or rejects", async () => {
  const started = Date.now();
  await waitWithAbort(undefined, 10);
  assert.ok(Date.now() - started >= 5);
  const controller = new AbortController();
  const pending = waitWithAbort(controller.signal, 5000);
  controller.abort();
  await assert.rejects(pending, error => error?.name === "AbortError" || /abort/iu.test(String(error?.message || error)));
});

await checkAsync("openXhsWorkflowTab reuses, updates, or creates", async () => {
  const search = buildSearchUrl("护肤", { sort: "hot" });
  const reuseTabs = tabDouble([{ id: 3, active: true, windowId: 9, url: XHS_EXPLORE_URL }]);
  const reused = await openXhsWorkflowTab({
    tab: reuseTabs.tabs[0],
    href: XHS_EXPLORE_URL,
    tabs: reuseTabs,
  });
  assert.equal(reused.id, 3);
  assert.equal(reuseTabs.calls.create.length, 0);
  assert.equal(reuseTabs.calls.update.length, 0);

  const updateTabs = tabDouble([{ id: 4, active: true, windowId: 9, url: XHS_EXPLORE_URL }]);
  const updated = await openXhsWorkflowTab({
    tab: updateTabs.tabs[0],
    href: search,
    accepts: isXiaohongshuSearchUrl,
    navigateIfMatched: false,
    tabs: updateTabs,
  });
  assert.equal(updated.id, 4);
  assert.equal(updated.url, search);
  assert.equal(updateTabs.calls.create.length, 0);
  assert.equal(updateTabs.calls.update.length, 1);
  assert.deepEqual(updateTabs.calls.update[0].props, { url: search, active: true });

  const keywordTabs = tabDouble([{ id: 5, active: true, windowId: 9, url: buildSearchUrl("旧词") }]);
  const nextSearch = buildSearchUrl("新词");
  const moved = await openXhsWorkflowTab({
    tab: keywordTabs.tabs[0],
    href: nextSearch,
    accepts: isXiaohongshuSearchUrl,
    navigateIfMatched: true,
    tabs: keywordTabs,
  });
  assert.equal(moved.url, nextSearch);
  assert.equal(keywordTabs.calls.create.length, 0);

  const createTabs = tabDouble([{ id: 6, active: true, windowId: 11, url: "https://example.com/" }]);
  const created = await openXhsWorkflowTab({
    tab: createTabs.tabs[0],
    href: search,
    tabs: createTabs,
  });
  assert.equal(created.url, search);
  assert.equal(createTabs.calls.create.length, 1);
  assert.equal(createTabs.calls.create[0].windowId, 11);
  assert.equal(createTabs.calls.create[0].active, true);

  const inactive = tabDouble([{ id: 7, active: false, windowId: 2, url: XHS_EXPLORE_URL }]);
  await openXhsWorkflowTab({ tab: inactive.tabs[0], href: XHS_EXPLORE_URL, tabs: inactive });
  assert.equal(inactive.calls.create.length, 1);
  assert.equal(inactive.calls.update.length, 0);

  const boundBg = tabDouble([{ id: 8, active: false, windowId: 2, url: XHS_EXPLORE_URL }]);
  const movedBg = await openXhsWorkflowTab({
    tab: boundBg.tabs[0],
    href: search,
    navigateIfMatched: true,
    allowInactive: true,
    tabs: boundBg,
  });
  assert.equal(movedBg.id, 8);
  assert.equal(movedBg.url, search);
  assert.equal(boundBg.calls.create.length, 0);
  assert.equal(boundBg.calls.update.length, 1);
  assert.deepEqual(boundBg.calls.update[0].props, { url: search, active: false });
});

await checkAsync("openXhsWorkflowTab rejects bad urls, redirects, close, abort, and timeout", async () => {
  const tabs = tabDouble([]);
  await assert.rejects(
    openXhsWorkflowTab({ href: "http://www.xiaohongshu.com/explore", tabs }),
    /地址无效/,
  );
  await assert.rejects(
    openXhsWorkflowTab({ href: "https://user:pass@www.xiaohongshu.com/explore", tabs }),
    /地址无效/,
  );
  assert.equal(tabs.calls.create.length, 0);

  const closed = tabDouble([]);
  closed.get = async () => null;
  await assert.rejects(openXhsWorkflowTab({ href: XHS_EXPLORE_URL, tabs: closed }), /关闭或切换/);

  const redirected = tabDouble([], {
    transform(tab) {
      return { ...tab, status: "complete", url: "https://evil.example/login", pendingUrl: "" };
    },
  });
  await assert.rejects(openXhsWorkflowTab({ href: XHS_EXPLORE_URL, tabs: redirected }), /页面已跳转/);

  const stalled = tabDouble([], {
    transform(tab) {
      return { ...tab, status: "loading", active: true };
    },
  });
  await assert.rejects(
    openXhsWorkflowTab({ href: XHS_EXPLORE_URL, tabs: stalled, timeoutMs: 250 }),
    /加载超时/,
  );

  const hanging = tabDouble([], {
    transform(tab) {
      return { ...tab, status: "loading", active: true };
    },
  });
  const controller = new AbortController();
  const pending = openXhsWorkflowTab({
    href: XHS_EXPLORE_URL,
    tabs: hanging,
    signal: controller.signal,
    timeoutMs: 5000,
  });
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(pending);

  const aborted = new AbortController();
  aborted.abort();
  const untouched = tabDouble([]);
  await assert.rejects(openXhsWorkflowTab({ href: XHS_EXPLORE_URL, tabs: untouched, signal: aborted.signal }));
  assert.equal(untouched.calls.create.length, 0);
});

check("real send stays off unless the boolean switch is true", () => {
  const defaults = normalizeOutreachConfig();
  assert.equal(defaults.realSendEnabled, false);
  assert.equal(defaults.executionMode, "dry_run");
  assert.equal(defaults.tier, "conservative");
  assert.equal(defaults.channel, "comment_reply");
  assert.equal(defaults.respectActiveHours, true);
  assert.equal(defaults.maxPerRun, 5);
  assert.deepEqual(defaults.templates, [...DEFAULT_MESSAGE_TEMPLATES]);
  assert.equal(DEFAULT_OUTREACH_CONFIG.realSendEnabled, false);

  const forced = normalizeOutreachConfig({ realSendEnabled: false, executionMode: "live_send", tier: "pro", channel: "dm" });
  assert.equal(forced.realSendEnabled, false);
  assert.equal(forced.executionMode, "dry_run");
  assert.equal(forced.tier, "pro");
  assert.equal(forced.channel, "dm");

  for (const value of [undefined, null, 0, 1, "true", "yes", false]) {
    const config = normalizeOutreachConfig({ realSendEnabled: value, executionMode: "prefill_only" });
    assert.equal(config.realSendEnabled, false);
    assert.equal(config.executionMode, "dry_run");
  }

  const live = normalizeOutreachConfig({ realSendEnabled: true, executionMode: "LIVE_SEND", channel: "DM", tier: "Standard" });
  assert.equal(live.realSendEnabled, true);
  assert.equal(live.executionMode, "live_send");
  assert.equal(live.channel, "dm");
  assert.equal(live.tier, "standard");
  const prefill = normalizeOutreachConfig({ realSendEnabled: true, executionMode: "prefill_only" });
  assert.equal(prefill.executionMode, "prefill_only");
  const invalidMode = normalizeOutreachConfig({ realSendEnabled: true, executionMode: "send-now" });
  assert.equal(invalidMode.executionMode, "dry_run");
  assert.deepEqual(normalizeOutreachConfig({ templates: ["", "  "] }).templates, [...DEFAULT_MESSAGE_TEMPLATES]);
  assert.deepEqual(normalizeOutreachConfig({ templates: ["  hello  ", ""] }).templates, ["hello"]);
  assert.equal(normalizeOutreachConfig({ respectActiveHours: false }).respectActiveHours, false);
  assert.equal(normalizeOutreachConfig({ respectActiveHours: undefined }).respectActiveHours, true);
});

check("tier caps clamp maxPerRun", () => {
  assert.deepEqual(
    ["conservative", "standard", "pro"].map(tier => [XHS_OUTREACH_TIERS[tier].dm.hourlyCap, XHS_OUTREACH_TIERS[tier].dm.dailyCap]),
    [[2, 5], [4, 12], [6, 20]],
  );
  assert.deepEqual(
    ["conservative", "standard", "pro"].map(tier => [XHS_OUTREACH_TIERS[tier].comment.hourlyCap, XHS_OUTREACH_TIERS[tier].comment.dailyCap]),
    [[5, 15], [10, 30], [12, 40]],
  );
  assert.equal(XHS_OUTREACH_TIERS.conservative.userCooldownDays, 7);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 0 }).maxPerRun, 1);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 100, tier: "conservative", channel: "comment_reply" }).maxPerRun, 15);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 100, tier: "conservative", channel: "dm" }).maxPerRun, 5);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 100, tier: "standard", channel: "comment_reply" }).maxPerRun, 30);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 100, tier: "standard", channel: "dm" }).maxPerRun, 12);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 100, tier: "pro", channel: "comment_reply" }).maxPerRun, 40);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 100, tier: "pro", channel: "dm" }).maxPerRun, 20);
  assert.equal(normalizeOutreachConfig({ maxPerRun: 3.9, tier: "pro", channel: "dm" }).maxPerRun, 3);
});

check("active hours follow the local window", () => {
  const hours = XHS_OUTREACH_TIERS.conservative.activeHours;
  assert.equal(isWithinActiveHours(new Date(2026, 5, 15, 8, 30, 59), hours), true);
  assert.equal(isWithinActiveHours(new Date(2026, 5, 15, 8, 29, 59), hours), false);
  assert.equal(isWithinActiveHours(new Date(2026, 5, 15, 22, 30, 0), hours), true);
  assert.equal(isWithinActiveHours(new Date(2026, 5, 15, 22, 31, 0), hours), false);
  assert.equal(isWithinActiveHours(new Date(2026, 5, 15, 12, 0, 0)), true);
  assert.equal(isWithinActiveHours(new Date(2026, 5, 15, 23, 0, 0)), false);
  assert.equal(isWithinActiveHours(Number.NaN), false);
});

check("sensitive variants and length are blocked", () => {
  const cases = [
    ["加我微信", "wechat"],
    ["微心聊", "wechat"],
    ["威信我", "wechat"],
    ["v信在这", "wechat"],
    ["加 V", "wechat"],
    ["vx 发你", "wechat"],
    ["WX一下", "wechat"],
    ["+v", "wechat"],
    ["绿泡泡见", "wechat"],
    ["地球号找我", "wechat"],
    ["电话 13800138000", "phone"],
    ["138-0013-8000", "phone"],
    ["138 0013 8000", "phone"],
    ["留个联系方式", "contact"],
    ["这是 qq 号", "qq"],
    ["扣扣聊", "qq"],
    ["企鹅号 123", "qq"],
    ["打开 https://example.com/a", "external_url"],
    ["去 www.taobao.com", "external_url"],
    ["看二维码", "offplatform"],
    ["淘宝同款", "offplatform"],
    ["抖音私域", "offplatform"],
    ["闲鱼出", "offplatform"],
    ["公众号回复", "offplatform"],
    ["私我一下", "diversion"],
    ["看主页简介", "diversion"],
    ["主页有联系", "diversion"],
    ["滴滴我", "diversion"],
    ["戳我主页", "diversion"],
  ];
  for (const [text, rule] of cases) {
    const result = checkMessageSafety(text);
    assert.equal(result.safe, false, text);
    assert.ok(result.matchedRules.includes(rule), `${text} -> ${result.matchedRules.join(",")}`);
    assert.ok(result.reasons.length >= 1);
  }
  const empty = checkMessageSafety("   ");
  assert.equal(empty.safe, false);
  assert.deepEqual(empty.matchedRules, ["empty"]);
  assert.equal(checkMessageSafety("啊".repeat(300)).safe, true);
  const long = checkMessageSafety("啊".repeat(301));
  assert.equal(long.safe, false);
  assert.ok(long.matchedRules.includes("too_long"));
  const site = checkMessageSafety("欢迎看 https://www.xiaohongshu.com/explore/abc123");
  assert.equal(site.safe, true, site.reasons.join(","));
  const both = checkMessageSafety("加微信 13800138000");
  assert.ok(both.matchedRules.includes("wechat") && both.matchedRules.includes("phone"));
  for (const template of DEFAULT_MESSAGE_TEMPLATES) {
    const rendered = renderMessageTemplate(template, lead("u1"));
    const safety = checkMessageSafety(rendered);
    assert.equal(safety.safe, true, safety.reasons.join(","));
  }
});

check("similarity ignores space and punctuation", () => {
  assert.equal(computeTextSimilarity("你好，世界", "你好 世界"), 1);
  assert.equal(computeTextSimilarity("", ""), 1);
  assert.equal(computeTextSimilarity("你好", ""), 0);
  const long = "我们把护肤步骤拆成清洁、保湿、防晒三段，方便你对照自己的卡点";
  assert.ok(computeTextSimilarity(long, `${long}啊`) > 0.78);
  assert.ok(computeTextSimilarity(long, "周末去看摄影书展，城市忽然安静下来") < 0.3);
});

check("templates fill missing fields with gentle defaults", () => {
  const text = renderMessageTemplate("嗨{nickname}，关于{topic}的《{noteTitle}》，你的{intent}：{commentSnippet}", {});
  assert.equal(text, "嗨朋友，关于这个话题的《这篇笔记》，你的相关需求：你的留言");
  const named = renderMessageTemplate("{nickname}-{topic}", { nickName: " 小南 ", keyword: "防晒" });
  assert.equal(named, "小南-防晒");
  assert.equal(renderMessageTemplate("{nickname}", { nickname: "加{v}" }), "加v");
});

check("night blocks live sends and only warns during dry runs", () => {
  const leads = [lead("a1"), lead("a2")];
  const live = planOutreachBatch({
    leads,
    now: NIGHT,
    random: () => 0,
    config: { realSendEnabled: true, executionMode: "live_send", tier: "conservative", channel: "comment_reply", maxPerRun: 5 },
  });
  assert.equal(live.realSendEnabled, true);
  assert.equal(live.mode, "live_send");
  assert.equal(live.activeHoursOk, false);
  assert.equal(live.summary.eligible, 0);
  assert.equal(live.summary.blockedQuietHours, 2);
  assert.equal(live.blockedAllReason, "夜间静默，已阻断真实发送");
  assert.ok(live.items.every(item => item.status === "blocked_quiet_hours"));

  const drill = planOutreachBatch({
    leads,
    now: NIGHT,
    random: () => 0,
    config: { realSendEnabled: false, executionMode: "live_send", maxPerRun: 5 },
  });
  assert.equal(drill.mode, "dry_run");
  assert.equal(drill.realSendEnabled, false);
  assert.equal(drill.summary.eligible, 2);
  assert.equal(drill.summary.blockedQuietHours, 0);
  assert.equal(drill.blockedAllReason, null);
  assert.ok(drill.items.every(item => item.quietHoursWarning === true && item.status === "scheduled"));

  const prefill = planOutreachBatch({
    leads: [lead("p1")],
    now: NIGHT,
    random: () => 0,
    config: { realSendEnabled: true, executionMode: "prefill_only", maxPerRun: 5 },
  });
  assert.equal(prefill.mode, "prefill_only");
  assert.equal(prefill.items[0].status, "scheduled");
  assert.equal(prefill.items[0].quietHoursWarning, true);

  const override = planOutreachBatch({
    leads: [lead("n1")],
    now: NIGHT,
    random: () => 0,
    config: { realSendEnabled: true, executionMode: "live_send", respectActiveHours: false, maxPerRun: 5 },
  });
  assert.equal(override.items[0].status, "scheduled");
  assert.equal(override.items[0].quietHoursWarning, false);
});

check("cooldown, stranger limit, sensitive text, and duplicates", () => {
  const cooled = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("cool"), lead("fresh")],
    config: { realSendEnabled: true, executionMode: "live_send", maxPerRun: 5 },
    ledger: {
      version: 1,
      entries: [],
      reachedUsers: {
        cool: { realTouch: true, mode: "live_send", cooldownUntil: NOON + 2 * 24 * 60 * 60 * 1000, lastChannel: "comment_reply" },
      },
    },
  });
  assert.equal(cooled.items[0].status, "skipped_cooldown");
  assert.equal(cooled.items[1].status, "scheduled");
  assert.equal(cooled.summary.skippedCooldown, 1);

  const dryTouch = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("dry-user")],
    config: { realSendEnabled: true, executionMode: "live_send", maxPerRun: 5 },
    ledger: {
      version: 1,
      entries: [],
      reachedUsers: {
        "dry-user": { realTouch: false, mode: "dry_run", cooldownUntil: NOON + 60_000 },
      },
    },
  });
  assert.equal(dryTouch.items[0].status, "scheduled");

  const stranger = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("s1"), lead("s2")],
    config: { realSendEnabled: true, executionMode: "live_send", channel: "dm", tier: "standard", maxPerRun: 4 },
    ledger: {
      version: 1,
      entries: [],
      reachedUsers: {
        s1: {
          realTouch: true,
          lastMode: "live_send",
          lastChannel: "dm",
          unrepliedCount: 1,
          replied: false,
          cooldownUntil: NOON - 1000,
        },
      },
    },
  });
  assert.equal(stranger.items[0].status, "skipped_stranger_limit");
  assert.equal(stranger.items[1].status, "scheduled");
  assert.equal(stranger.summary.skippedStranger, 1);

  const replied = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("s3")],
    config: { realSendEnabled: true, executionMode: "live_send", channel: "dm", tier: "pro", maxPerRun: 4 },
    ledger: {
      version: 1,
      entries: [],
      reachedUsers: {
        s3: { realTouch: true, lastMode: "live_send", lastChannel: "dm", unrepliedCount: 1, replied: true, cooldownUntil: NOON - 1000 },
      },
    },
  });
  assert.equal(replied.items[0].status, "scheduled");

  const sameBatch = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("dup-user"), lead("dup-user", { nickname: "另一条" })],
    config: { realSendEnabled: true, executionMode: "live_send", channel: "dm", tier: "pro", maxPerRun: 4 },
  });
  assert.equal(sameBatch.items[0].status, "scheduled");
  assert.equal(sameBatch.items[1].status, "skipped_stranger_limit");

  const sensitive = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("bad", { nickname: "加微信" })],
    config: { realSendEnabled: false, maxPerRun: 5 },
  });
  assert.equal(sensitive.items[0].status, "blocked_sensitive");
  assert.ok(sensitive.items[0].matchedRules.includes("wechat"));
  assert.equal(sensitive.summary.blockedSensitive, 1);
  assert.equal(sensitive.blockedAllReason, "消息未通过敏感词检查");

  const identical = "这段文案用来验证相似去重，请保持原句不要改写。";
  const different = "周末只想问问你有没有去看摄影书展。";
  const duplicated = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("d1"), lead("d2"), lead("d3")],
    config: {
      realSendEnabled: false,
      maxPerRun: 5,
      templates: [identical, identical],
    },
  });
  assert.equal(duplicated.items[0].status, "scheduled");
  assert.equal(duplicated.items[1].status, "blocked_duplicate_text");
  assert.equal(duplicated.items[2].status, "blocked_duplicate_text");
  assert.equal(duplicated.summary.blockedDuplicate, 2);

  const rotated = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("r1"), lead("r2")],
    config: {
      realSendEnabled: false,
      maxPerRun: 5,
      templates: [identical, identical, different],
    },
  });
  assert.equal(rotated.items[0].templateIndex, 0);
  assert.equal(rotated.items[1].status, "scheduled");
  assert.equal(rotated.items[1].templateIndex, 2);
  assert.notEqual(rotated.items[0].message, rotated.items[1].message);
});

check("quota, intervals, burst rest, and the twenty minute rest", () => {
  const hourly = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("h1"), lead("h2"), lead("h3")],
    config: { realSendEnabled: true, executionMode: "live_send", channel: "dm", tier: "conservative", maxPerRun: 5 },
  });
  assert.equal(hourly.summary.eligible, 2);
  assert.equal(hourly.items[2].status, "skipped_quota");
  assert.equal(hourly.quotaBefore.hourly.cap, 2);
  assert.equal(hourly.quotaBefore.hourly.remaining, 2);
  assert.equal(hourly.items[0].delaySec, 0);
  assert.equal(hourly.items[0].scheduledAt, NOON);
  assert.equal(hourly.items[1].intervalSec, 180);
  assert.equal(hourly.items[1].delaySec, 180);

  const comments = [0, 1, 2, 3, 4, 5].map(index => lead(`c${index}`));
  const distinct = index => `第${index}条完全独立的邀约，主题是${"甲乙丙丁戊己庚辛壬癸"[index]}，不要和别的句子重复。`;
  const burst = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: comments,
    config: {
      realSendEnabled: false,
      tier: "conservative",
      channel: "comment_reply",
      maxPerRun: 6,
      templates: comments.map((_, index) => distinct(index)),
    },
  });
  assert.equal(burst.summary.eligible, 6);
  assert.equal(burst.items[1].delaySec, 60);
  assert.equal(burst.items[4].delaySec, 240);
  assert.equal(burst.items[5].restBreakSec, 600);
  assert.equal(burst.items[5].intervalSec, 60);
  assert.equal(burst.items[5].delaySec, 900);
  assert.match(burst.items[5].restHint, /休息 600 秒/);
  assert.equal(burst.summary.estimatedDurationSec, 900);

  const sequence = [0, 0.999999];
  let cursor = 0;
  const paced = planOutreachBatch({
    now: NOON,
    random: () => sequence[cursor++] ?? 0,
    leads: [lead("p1"), lead("p2"), lead("p3")],
    config: { realSendEnabled: false, tier: "conservative", channel: "comment_reply", maxPerRun: 3 },
  });
  assert.equal(paced.items[1].intervalSec, 60);
  assert.equal(paced.items[2].intervalSec, 150);
  assert.equal(paced.items[2].delaySec, 210);

  const longRunLeads = Array.from({ length: 9 }, (_, index) => lead(`long${index}`));
  const rested = planOutreachBatch({
    now: NOON,
    random: () => 0.999999,
    leads: longRunLeads,
    config: {
      realSendEnabled: false,
      tier: "pro",
      channel: "dm",
      maxPerRun: 9,
      templates: longRunLeads.map((_, index) => `独立长句${index}：${"子丑寅卯辰巳午未申".charAt(index)}时再聊一件不相干的小事。`),
    },
  });
  assert.equal(rested.items[8].status, "scheduled");
  assert.equal(rested.items[8].restBreakSec, 780);
  assert.ok(rested.items[8].delaySec > 20 * 60);
});

check("dry runs do not consume live quota", () => {
  const at = NOON - 10 * 60 * 1000;
  let ledger = createEmptyLedger();
  ledger = recordOutreachAttempt(ledger, { userId: "live1", channel: "dm", mode: "live_send", status: "sent", at, text: "a" });
  ledger = recordOutreachAttempt(ledger, { userId: "live2", channel: "comment_reply", mode: "live_send", status: "sent", at, text: "b" });
  ledger = recordOutreachAttempt(ledger, { userId: "dry1", channel: "dm", mode: "dry_run", status: "sent", at, text: "c" });
  ledger = recordOutreachAttempt(ledger, { userId: "prefill1", channel: "dm", mode: "prefill_only", status: "sent", at, text: "d" });
  const dm = getQuotaSnapshot(ledger, { tier: "conservative", channel: "dm", now: NOON });
  assert.equal(dm.hourly.used, 1);
  assert.equal(dm.hourly.cap, 2);
  assert.equal(dm.hourly.remaining, 1);
  assert.equal(dm.daily.used, 1);
  assert.equal(dm.daily.remaining, 4);
  assert.equal(dm.hourlyUsed, 1);
  const comments = getQuotaSnapshot(ledger, { tier: "conservative", channel: "comment_reply", now: NOON });
  assert.equal(comments.daily.used, 1);
  assert.equal(comments.hourly.used, 1);

  const yesterday = new Date(2026, 5, 14, 23, 40, 0).getTime();
  const early = new Date(2026, 5, 15, 0, 5, 0).getTime();
  const mixed = {
    version: 1,
    entries: [
      { status: "sent", mode: "live_send", channel: "dm", at: yesterday, userId: "old" },
      { status: "sent", mode: "live_send", channel: "dm", at: early, userId: "dawn" },
      { status: "failed", mode: "live_send", channel: "dm", at: NOON - 1000, userId: "fail" },
    ],
    reachedUsers: {},
  };
  const bounds = getQuotaSnapshot(mixed, { tier: "pro", channel: "dm", now: NOON });
  assert.equal(bounds.daily.used, 1);
  assert.equal(bounds.hourly.used, 0);

  const full = getQuotaSnapshot(ledger, { tier: "conservative", channel: "dm", now: NOON });
  const drill = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("n1"), lead("n2"), lead("n3")],
    ledger,
    config: { realSendEnabled: false, executionMode: "live_send", channel: "dm", tier: "conservative", maxPerRun: 3 },
  });
  assert.equal(full.hourly.remaining, 1);
  assert.equal(drill.summary.eligible, 3);
  assert.equal(drill.summary.skippedQuota, 0);
  const still = getQuotaSnapshot(ledger, { tier: "conservative", channel: "dm", now: NOON });
  assert.equal(still.hourly.used, 1);

  const blocked = planOutreachBatch({
    now: NOON,
    random: () => 0,
    leads: [lead("q1"), lead("q2")],
    ledger,
    config: { realSendEnabled: true, executionMode: "live_send", channel: "dm", tier: "conservative", maxPerRun: 5 },
  });
  assert.equal(blocked.summary.eligible, 1);
  assert.equal(blocked.items[1].status, "skipped_quota");
});

check("ledger records cooldown without mutating the previous object", () => {
  const original = createEmptyLedger();
  const at = NOON;
  const next = recordOutreachAttempt(original, {
    userId: "u-live",
    channel: "dm",
    mode: "live_send",
    status: "sent",
    at,
    text: "你好",
  });
  assert.equal(original.entries.length, 0);
  assert.equal(next.entries.length, 1);
  assert.equal(next.reachedUsers["u-live"].realTouch, true);
  assert.equal(next.reachedUsers["u-live"].unrepliedCount, 1);
  assert.equal(next.reachedUsers["u-live"].cooldownUntil, at + 7 * 24 * 60 * 60 * 1000);
  const replied = recordOutreachAttempt(next, {
    userId: "u-live",
    channel: "dm",
    mode: "live_send",
    status: "sent",
    at: at + 1000,
    replied: true,
  });
  assert.equal(replied.reachedUsers["u-live"].replied, true);
  assert.equal(replied.reachedUsers["u-live"].unrepliedCount, 0);
  const drill = recordOutreachAttempt(createEmptyLedger(), {
    userId: "u-dry",
    channel: "dm",
    mode: "dry_run",
    status: "sent",
    at,
  });
  assert.equal(drill.reachedUsers["u-dry"].realTouch, false);
  assert.equal(drill.reachedUsers["u-dry"].cooldownUntil, undefined);
  const planned = planOutreachBatch({
    now: at + 60_000,
    random: () => 0,
    leads: [lead("u-live"), lead("u-dry")],
    ledger: next,
    config: { realSendEnabled: true, executionMode: "live_send", channel: "comment_reply", maxPerRun: 5 },
  });
  assert.equal(planned.items[0].status, "skipped_cooldown");
  assert.equal(planned.items[1].status, "scheduled");
});

await checkAsync("ledger load and save tolerate chrome, mock, and corrupt data", async () => {
  assert.equal(XHS_OUTREACH_LEDGER_KEY, "pagelens.xhs.outreachLedger.v1");
  const memory = new Map();
  const simple = {
    async get(key) {
      return memory.get(key);
    },
    async set(key, value) {
      memory.set(key, value);
    },
  };
  const saved = await saveOutreachLedger({
    version: 1,
    entries: [{ status: "sent", mode: "live_send", channel: "dm", at: NOON, userId: "m1" }],
    reachedUsers: { m1: { realTouch: true, cooldownUntil: NOON + 1000 } },
  }, simple);
  assert.equal(memory.has(XHS_OUTREACH_LEDGER_KEY), true);
  const loaded = await loadOutreachLedger(simple);
  assert.equal(loaded.entries[0].userId, "m1");
  assert.equal(loaded.reachedUsers.m1.realTouch, true);
  assert.notEqual(loaded, saved);

  memory.set(XHS_OUTREACH_LEDGER_KEY, "{not-json");
  const broken = await loadOutreachLedger(simple);
  assert.deepEqual(broken.entries, []);
  assert.deepEqual(Object.keys(broken.reachedUsers), []);

  const area = {};
  const chrome = {
    async get(key) {
      return { [key]: area[key] };
    },
    async set(items) {
      Object.assign(area, items);
    },
    remove() {},
    clear() {},
  };
  await saveOutreachLedger({
    version: 1,
    entries: [{ status: "sent", mode: "dry_run", channel: "comment_reply", at: NOON, userId: "c1", text: "hi" }],
    reachedUsers: { c1: { realTouch: false } },
  }, chrome);
  assert.ok(area[XHS_OUTREACH_LEDGER_KEY]);
  assert.equal(typeof chrome.set, "function");
  const fromChrome = await loadOutreachLedger({ local: chrome });
  assert.equal(fromChrome.entries[0].userId, "c1");
  area[XHS_OUTREACH_LEDGER_KEY] = { entries: "bad", reachedUsers: [] };
  const fallback = await loadOutreachLedger({ local: chrome });
  assert.equal(fallback.version, 1);
  assert.deepEqual(fallback.entries, []);
  const missing = await loadOutreachLedger({
    async get() {
      return {};
    },
    async set() {},
    remove() {},
    clear() {},
  });
  assert.deepEqual(missing.entries, []);
  const absent = await loadOutreachLedger(null);
  assert.equal(absent.version, 1);
});

console.log(`\n${passed} tests passed`);
