import { requireHostUrl } from "../../lib/optional-permissions.js";
import { createOriginPacer } from "../../lib/agent/origin-pacer.js";
import {
  XHS_ORIGIN,
  XHS_EXPLORE_URL,
  buildSearchUrl,
  isXiaohongshuUrl,
  normalizeNoteUrl,
  normalizeUserProfileUrl,
  openXhsWorkflowTab,
  openXhsDraftTab,
  xhsChatUrl,
  waitWithAbort,
} from "./routes.js";
import {
  DEFAULT_COLLECTION_CRITERIA,
  extractAndRankLeads,
  filterAndRankNotes,
  mergeHotTopics,
  parseKeywordList,
  scoreNote,
} from "./scoring.js";
import {
  parseCategoryTags,
  resolveXhsBatchTags,
  resolveXhsLeadTags,
  stampCrmLeads,
  uploadXhsLeadsToCrm,
} from "./crm-upload.js";
import {
  executeXhsOutreachAction,
  inspectXhsPageStatus,
  readXhsNoteDetailAndComments,
  readXhsSearchAndTopics,
} from "./page-extractors.js";
import {
  XHS_OUTREACH_TIERS,
  loadOutreachLedger,
  normalizeOutreachConfig,
  planOutreachBatch,
  recordOutreachAttempt,
  saveOutreachLedger,
} from "./outreach-policy.js";
import { prefillXhsChatDraft } from "./dm-draft.js";
import { createBrowsingRhythm, XHS_PACING_PROFILES } from "./human-pacing.js";
import {
  XHS_MARKETING_GOAL_KEY,
  analyzeXhsLeadsWithModel,
  loadMarketingGoal,
  saveMarketingGoal,
  screenXhsFeedNotes,
  suggestXhsSearchKeywords,
} from "./ai-analyzer.js";

export { XHS_MARKETING_GOAL_KEY, XHS_PACING_PROFILES, loadMarketingGoal, saveMarketingGoal };

export const XHS_LAST_REPORT_KEY = "pagelens.xhs.lastReport.v1";

const READY_POLL_MS = 500;
const READY_MAX_POLLS = 12;
const COMMENT_SETTLE_POLLS = 4;
const MAX_AUTO_KEYWORDS = 3;
const MAX_SCROLL_ROUNDS = 10;
const MAX_CONSECUTIVE_FAILURES = 3;

/* ---------- 存储 ---------- */

function storageStore(storage) {
  if (storage?.local && typeof storage.local.get === "function") return storage.local;
  if (storage && typeof storage.get === "function") return storage;
  const chromeStore = globalThis.chrome?.storage?.local;
  if (chromeStore && typeof chromeStore.get === "function") return chromeStore;
  return null;
}

function unwrapStored(result, key) {
  if (result == null) return null;
  if (typeof result === "object" && Object.prototype.hasOwnProperty.call(result, key)) return result[key];
  return result;
}

function isReport(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.leads);
}

export async function loadLastXhsReport(storage) {
  const store = storageStore(storage);
  if (!store) return null;
  try {
    let value = unwrapStored(await store.get(XHS_LAST_REPORT_KEY), XHS_LAST_REPORT_KEY);
    if (typeof value === "string") value = JSON.parse(value);
    return isReport(value) ? value : null;
  } catch {
    return null;
  }
}

export async function saveLastXhsReport(report, storage) {
  const store = storageStore(storage);
  if (!store || typeof store.set !== "function") throw new Error("无法保存小红书采集报告。");
  if (!isReport(report)) throw new Error("小红书采集报告格式无效。");
  const chromeArea = (typeof store.remove === "function" && typeof store.clear === "function") || store.set.length < 2;
  if (chromeArea) await store.set({ [XHS_LAST_REPORT_KEY]: report });
  else await store.set(XHS_LAST_REPORT_KEY, report);
  return report;
}

/* ---------- 运行上下文 / 串行 / 熔断 ---------- */

let lockTail = Promise.resolve();

// 同一时刻只允许一个小红书工作流在访问 www.xiaohongshu.com。
function withXhsLock(signal, fn) {
  const run = lockTail.then(() => {
    signal?.throwIfAborted();
    return fn();
  });
  lockTail = run.then(() => {}, () => {});
  return run;
}

class XhsHalt extends Error {
  constructor(riskSignal) {
    super(riskMessage(riskSignal));
    this.name = "XhsHalt";
    this.riskSignal = riskSignal;
  }
}

function riskMessage(risk) {
  const reason = risk?.reason ? `（${risk.reason}）` : "";
  switch (risk?.kind) {
    case "login": return `小红书出现登录墙${reason}，已立即停止，已保留已采集数据。请在浏览器中手动登录后再重试。`;
    case "captcha": return `小红书要求人工验证${reason}，已立即停止，已保留已采集数据。请手动完成验证后再重试。`;
    case "throttle": return `小红书提示访问过于频繁${reason}，已立即停止，已保留已采集数据。请稍后再试。`;
    case "halted": return `小红书访问已被熔断停机${reason || ""}，未发起新的请求。请人工处理后再恢复。`;
    case "cooldown": return `小红书访问仍在冷却中${reason || ""}，未发起新的请求。请稍后再试。`;
    default: return `小红书访问被中断${reason}，已保留已采集数据。`;
  }
}

function makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random } = {}) {
  const sleepFn = typeof sleep === "function" ? sleep : (ms, sig) => waitWithAbort(sig, ms);
  const randomFn = typeof random === "function" ? random : Math.random;
  const ctx = {
    tab: tab || null,
    allowInactive: Boolean(tab && Number.isInteger(tab.id) && tab.active === false),
    signal,
    tabs,
    scripting,
    requireHost: typeof requireHost === "function" ? requireHost : requireHostUrl,
    random: randomFn,
    sleep: (ms) => {
      signal?.throwIfAborted();
      return Promise.resolve(sleepFn(Math.max(0, Number(ms) || 0), signal)).then(() => signal?.throwIfAborted());
    },
    pacer: pacer || null,
  };
  if (!ctx.pacer) {
    ctx.pacer = createOriginPacer({
      sleep: (ms, sig) => sleepFn(ms, sig),
      random: randomFn,
      defaults: { maxInFlight: 1, minGapMs: 800 },
    });
  }
  return ctx;
}

async function checkPermission(ctx) {
  ctx.signal?.throwIfAborted();
  const denied = await ctx.requireHost(`${XHS_ORIGIN}/`);
  return denied ? String(denied) : "";
}

async function reportRisk(ctx, risk) {
  const pacer = ctx.pacer;
  try {
    if (typeof pacer?.reportSignal === "function") await pacer.reportSignal(XHS_ORIGIN, risk);
    else if (typeof pacer?.recordSignal === "function") await pacer.recordSignal(XHS_ORIGIN, risk);
  } catch { /* 熔断上报失败不影响停机 */ }
}

async function haltOn(ctx, risk) {
  await reportRisk(ctx, risk);
  throw new XhsHalt(risk);
}

// 所有对小红书的访问都经过按源限流器；站点已熔断/冷却时直接停机。
async function guarded(ctx, fn) {
  ctx.signal?.throwIfAborted();
  const pacer = ctx.pacer;
  if (typeof pacer?.run !== "function") return fn();
  try {
    return await pacer.run(XHS_ORIGIN, fn, { signal: ctx.signal });
  } catch (error) {
    if (error?.code === "ORIGIN_HALTED") {
      throw new XhsHalt({ kind: "halted", code: error.code, reason: error.message || "" });
    }
    if (error?.code === "ORIGIN_COOLDOWN") {
      throw new XhsHalt({ kind: "cooldown", code: error.code, reason: error.message || "" });
    }
    throw error;
  }
}

async function runInTab(ctx, func, args, { keepReceipt = false } = {}) {
  ctx.signal?.throwIfAborted();
  const api = ctx.scripting || globalThis.chrome?.scripting;
  const tabId = ctx.tab?.id;
  if (!api || typeof api.executeScript !== "function" || !Number.isInteger(tabId)) {
    throw new Error("无法读取小红书页面：缺少标签页或脚本注入能力。");
  }
  const out = await api.executeScript({ target: { tabId }, func, args: [args] });
  if (!keepReceipt) ctx.signal?.throwIfAborted();
  const result = Array.isArray(out) ? out[0]?.result : out?.result;
  if (!result || typeof result !== "object") throw new Error("小红书页面没有返回数据，请刷新页面后重试。");
  return result;
}

async function navigate(ctx, href) {
  const next = await guarded(ctx, () => openXhsWorkflowTab({
    tab: ctx.tab,
    href,
    signal: ctx.signal,
    tabs: ctx.tabs,
    navigateIfMatched: true,
    allowInactive: ctx.allowInactive,
  }));
  ctx.tab = next;
  return next;
}

async function readSearch(ctx, args) {
  const result = await guarded(ctx, () => runInTab(ctx, readXhsSearchAndTopics, args));
  if (result.riskSignal) await haltOn(ctx, result.riskSignal);
  return result;
}

async function readDetail(ctx, args) {
  const result = await guarded(ctx, () => runInTab(ctx, readXhsNoteDetailAndComments, args));
  if (result.riskSignal) await haltOn(ctx, result.riskSignal);
  return result;
}

async function pollSearchReady(ctx, args) {
  let last = null;
  for (let i = 0; i < READY_MAX_POLLS; i += 1) {
    last = await readSearch(ctx, { ...args, action: "read" });
    if (Array.isArray(last.notes) && last.notes.length) return last;
    if (last.urlMatches === false) return last;
    await ctx.sleep(READY_POLL_MS);
  }
  return last;
}

function modalPoll(args) {
  return Boolean(String(args?.expectedNoteId || "").trim()) && !String(args?.expectedUrl || "").trim();
}

async function pollDetailReady(ctx, args) {
  let last = null;
  let bodyReadyAt = -1;
  const modalMode = modalPoll(args);
  const expectedId = String(args?.expectedNoteId || "");
  for (let i = 0; i < READY_MAX_POLLS; i += 1) {
    last = await readDetail(ctx, { ...args, action: "read" });
    const note = last?.note;
    // The note modal often mounts one or two ticks after click-note. In that
    // window urlMatches is false because the dialog is not in the DOM yet.
    if (modalMode && !last?.modalOpen && last?.urlMatches === false) {
      await ctx.sleep(READY_POLL_MS);
      continue;
    }
    if (!modalMode && last?.urlMatches === false) return last;
    const idOk = !modalMode || !note?.noteId || String(note.noteId) === expectedId;
    const modalOk = !modalMode || last?.modalOpen === true;
    if (note && (note.title || note.content) && idOk && modalOk) {
      if (bodyReadyAt < 0) bodyReadyAt = i;
      const loadedComments = (last.comments || []).length;
      const expectedComments = Number(note.comments) || 0;
      const explicitlyEmpty = last.noCommentsHint === true || (note.commentsKnown === true && expectedComments === 0 && !last.commentsPending);
      const settled = loadedComments > 0 || explicitlyEmpty || (i - bodyReadyAt) >= COMMENT_SETTLE_POLLS;
      if (settled) return last;
    }
    await ctx.sleep(READY_POLL_MS);
  }
  return last;
}

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function errorMessage(error) {
  return String(error?.message || error || "未知错误");
}

/* ---------- 热点话题 ---------- */

export async function collectXhsHotTopics({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random } = {}) {
  const ctx = makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random });
  return withXhsLock(signal, async () => {
    const base = { ok: false, sourceUrl: "", hotTopics: [], riskSignal: null, loggedIn: false, warnings: [] };
    const denied = await checkPermission(ctx);
    if (denied) return { ...base, error: denied, warnings: [denied] };
    try {
      const currentPath = (() => {
        try { return new URL(ctx.tab?.url || "").pathname || ""; } catch { return ""; }
      })();
      const readableTopicPage = currentPath === "/" || currentPath === "/explore" || currentPath === "/explore/"
        || currentPath.startsWith("/search_result") || /^\/(?:explore|discovery\/item)\/[A-Za-z0-9]+/u.test(currentPath);
      const inPlace = Number.isInteger(ctx.tab?.id)
        && (ctx.tab.active === true || ctx.allowInactive)
        && isXiaohongshuUrl(ctx.tab.url)
        && readableTopicPage;
      if (!inPlace) await navigate(ctx, XHS_EXPLORE_URL);
      const expectedUrl = ctx.tab.url || XHS_EXPLORE_URL;
      const status = await guarded(ctx, () => runInTab(ctx, inspectXhsPageStatus, { expectedUrl }));
      if (status.riskSignal) await haltOn(ctx, status.riskSignal);
      const search = await readSearch(ctx, { expectedUrl, action: "read" });
      const warnings = [...new Set([...(status.warnings || []), ...(search.warnings || [])])];
      const hotTopics = mergeHotTopics(status.hotTopics, search.hotTopics);
      if (!hotTopics.length) warnings.push("当前页面没有读取到热点话题。");
      return {
        ok: true,
        sourceUrl: search.url || status.url || expectedUrl,
        hotTopics,
        riskSignal: null,
        loggedIn: Boolean(status.loggedIn ?? search.loggedIn),
        warnings,
      };
    } catch (error) {
      if (error instanceof XhsHalt) {
        return { ...base, error: error.message, riskSignal: error.riskSignal, warnings: [error.message] };
      }
      throw error;
    }
  });
}

/* ---------- 线索发现 ---------- */

function emptyReport({ keywords, sort }) {
  return {
    ok: true,
    platform: "xiaohongshu",
    collectedAt: new Date().toISOString(),
    keywords,
    sort,
    hotTopics: [],
    scannedNotes: 0,
    qualifiedNotes: 0,
    notes: [],
    leads: [],
    summary: {},
    warnings: [],
    riskSignal: null,
  };
}

function pushWarning(warnings, text) {
  const message = String(text || "").trim();
  if (message && !warnings.includes(message)) warnings.push(message);
}

function keywordInSearchUrl(url, keyword) {
  try {
    const parsed = new URL(String(url || ""));
    if (!parsed.pathname.startsWith("/search_result")) return false;
    const clean = String(keyword || "").trim().replace(/^#+/u, "");
    return (parsed.searchParams.get("keyword") || "") === clean;
  } catch {
    return false;
  }
}

function noteLimitOf(rules) {
  const value = Math.floor(Number(rules?.maxNotes));
  if (!Number.isFinite(value)) return DEFAULT_COLLECTION_CRITERIA.maxNotes;
  return Math.max(0, value);
}

function commentCapOf(rules) {
  return clampInt(rules?.maxComments, 1, 200, 40);
}

function rankCriteriaFor(report, rules) {
  return report.summary?.relaxed ? { ...rules, minLikes: 0, minComments: 0 } : rules;
}

function scoreCriteriaFor(rules, keywordList) {
  return { ...rules, keywords: rules.keywords ?? (keywordList.length ? keywordList : undefined) };
}

function summarizeLeadTiers(leads, analysisStatus) {
  const list = Array.isArray(leads) ? leads : [];
  const count = (tier) => list.filter(lead => lead?.tier === tier).length;
  return {
    totalLeads: list.length,
    highIntent: count("high"),
    mediumIntent: count("medium"),
    watchIntent: count("watch"),
    irrelevantLeads: count("irrelevant"),
    qualifiedLeads: list.filter(lead => lead?.tier !== "irrelevant").length,
    aiAnalyzedLeads: Number(analysisStatus?.analyzedLeads ?? list.filter(lead => lead?.aiAnalyzed).length) || 0,
    filteredIrrelevant: Number(analysisStatus?.filteredIrrelevant ?? list.filter(lead => lead?.aiAnalyzed && lead?.tier === "irrelevant").length) || 0,
  };
}

function compactStoredDetail(entry, maxComments) {
  const note = entry?.note && typeof entry.note === "object" ? entry.note : {};
  const sourceComments = Array.isArray(entry?.comments) ? entry.comments : [];
  const comments = sourceComments.slice(0, maxComments).map(item => {
    const text = String(item?.text || item?.content || "");
    return { ...item, text: text.length > 300 ? text.slice(0, 300) : text };
  });
  const content = String(note.content || entry?.content || "");
  const commentCount = Number(note.comments ?? entry?.commentCount);
  return {
    noteId: String(note.noteId || entry?.noteId || ""),
    url: String(entry?.url || note.url || ""),
    title: String(note.title || entry?.title || ""),
    content: content.length > 1200 ? content.slice(0, 1200) : content,
    hashtags: Array.isArray(note.hashtags) ? note.hashtags : Array.isArray(entry?.hashtags) ? entry.hashtags : [],
    authorName: String(note.authorName || entry?.authorName || ""),
    authorId: String(note.authorId || entry?.authorId || ""),
    authorProfileUrl: String(note.authorProfileUrl || entry?.authorProfileUrl || ""),
    likes: note.likes ?? entry?.likes ?? 0,
    collects: note.collects ?? entry?.collects ?? 0,
    commentCount: Number.isFinite(commentCount) ? commentCount : comments.length,
    commentsKnown: note.commentsKnown === true || entry?.commentsKnown === true || comments.length > 0,
    matchedTopic: String(entry?.matchedTopic || ""),
    searchKeyword: String(entry?.searchKeyword || note.searchKeyword || ""),
    aiScreening: entry?.aiScreening || null,
    comments,
  };
}

function preservedNoteUrl(card, detail) {
  const noteUrl = String(detail?.note?.url || "");
  const cardUrl = String(card?.url || "");
  if (/xsec_token=/u.test(noteUrl)) return noteUrl;
  if (/xsec_token=/u.test(cardUrl)) return cardUrl;
  return noteUrl || cardUrl;
}

export async function suggestXhsKeywords(options = {}) {
  return suggestXhsSearchKeywords(options);
}

function applyDiscoveryTags(report, categoryTags, autoTagKeywords) {
  const parsedCategoryTags = parseCategoryTags(categoryTags);
  const effectiveAutoTag = autoTagKeywords !== false;
  report.categoryTags = parsedCategoryTags;
  report.autoTagKeywords = effectiveAutoTag;
  report.appliedTags = resolveXhsBatchTags({
    report,
    categoryTags: parsedCategoryTags,
    autoTagKeywords: effectiveAutoTag,
  });
  report.leads = (Array.isArray(report.leads) ? report.leads : []).map(lead => ({
    ...lead,
    tags: resolveXhsLeadTags({
      report,
      lead,
      categoryTags: parsedCategoryTags,
      autoTagKeywords: effectiveAutoTag,
    }),
  }));
  return report;
}

function crmAutoUploadWarning(receipt) {
  if (receipt?.code === "no_valuable_leads") return "没有可自动上传到 CRM 的有价值用户。";
  return `自动上传 CRM 失败：${receipt?.message || receipt?.code || "未知错误"}`;
}

function crmAutoUploadSummary(receipt) {
  if (receipt?.ok) {
    const created = Math.max(0, Number(receipt.created) || 0);
    const updated = Math.max(0, Number(receipt.updated) || 0);
    const synced = Array.isArray(receipt.syncedIndices) ? receipt.syncedIndices.length : 0;
    const uploaded = created + updated || synced;
    return `已自动上传 ${uploaded} 位有价值用户到 CRM`;
  }
  return crmAutoUploadWarning(receipt);
}

export async function reanalyzeXhsReport({
  report,
  marketingGoal = "",
  keywords,
  storage,
  settings,
  getSettings,
  complete,
  signal,
  onProgress,
} = {}) {
  const notes = Array.isArray(report?.details) ? report.details : [];
  const leads = Array.isArray(report?.leads) ? report.leads : [];
  if (!report || typeof report !== "object" || Array.isArray(report) || (!notes.length && !leads.length)) {
    throw new Error("无法重新分析：请提供包含笔记或线索的小红书采集报告。");
  }
  const aiRes = await analyzeXhsLeadsWithModel({
    notesWithDetails: notes,
    leads,
    marketingGoal,
    keywords: keywords ?? report.keywords ?? [],
    settings,
    getSettings,
    complete,
    signal,
    onProgress,
  });
  const next = {
    ...report,
    leads: aiRes.leads,
    noteInsights: aiRes.noteInsights,
    marketSummary: aiRes.marketSummary,
    aiAnalysis: aiRes.analysisStatus,
    marketingGoal: String(marketingGoal || "").trim(),
    analyzedAt: new Date().toISOString(),
    summary: { ...(report.summary || {}), ...summarizeLeadTiers(aiRes.leads, aiRes.analysisStatus) },
  };
  if (aiRes.analysisStatus?.warning) pushWarning(next.warnings = Array.isArray(next.warnings) ? [...next.warnings] : [], aiRes.analysisStatus.warning);
  applyDiscoveryTags(next, next.categoryTags, next.autoTagKeywords);
  if (storage) await saveLastXhsReport(next, storage);
  return next;
}

export async function runXhsLeadDiscovery({
  tab, keywords, sort = "general", criteria = {}, signal, onProgress, pacer, storage,
  tabs, scripting, requireHost, sleep, random = Math.random,
  marketingGoal = "", pacing = "standard", useModel = true, settings, getSettings, complete,
  categoryTags, autoTagKeywords = true, autoUploadCrm = false, crm = null,
} = {}) {
  const ctx = makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random });
  return withXhsLock(signal, async () => {
    const effectiveAutoTag = autoTagKeywords !== false;
    const parsedCategoryTags = parseCategoryTags(categoryTags);
    const shouldAutoUpload = autoUploadCrm === true;
    const rules = { ...DEFAULT_COLLECTION_CRITERIA, ...(criteria && typeof criteria === "object" ? criteria : {}) };
    const maxScrollRounds = clampInt(rules.maxScrollRounds, 0, MAX_SCROLL_ROUNDS, DEFAULT_COLLECTION_CRITERIA.maxScrollRounds);
    const noteLimit = noteLimitOf(rules);
    const maxComments = commentCapOf(rules);
    let keywordList = parseKeywordList(keywords);
    const report = emptyReport({ keywords: keywordList, sort });
    const warnings = report.warnings;
    const notePool = new Map();
    const noteKeyword = new Map();
    const topicLists = [];
    const details = [];
    const visitedNoteIds = new Set();
    const qualifiedSeen = new Set();
    let leadsCount = 0;
    let qualifiedCount = 0;
    let screenedSkippedCount = 0;
    let openedPage = false;
    const rhythm = createBrowsingRhythm({ profile: pacing, random: ctx.random });
    const goal = String(marketingGoal || "").trim();
    const modelArgs = { settings, getSettings, complete, signal };

    const emit = (stage, message, extra = {}) => {
      try {
        onProgress?.({
          stage,
          message,
          scannedNotes: notePool.size,
          qualifiedNotes: qualifiedCount,
          leadsCount,
          current: 0,
          total: 0,
          ...extra,
        });
      } catch { /* 进度回调异常不影响采集 */ }
    };

    const syncQualified = () => {
      qualifiedCount = report.summary?.fallback ? details.length : qualifiedSeen.size;
    };

    const liveLeads = () => extractAndRankLeads(details, rankCriteriaFor(report, rules)).leads.length;

    const rememberPage = (url) => {
      if (!isXiaohongshuUrl(url) || !ctx.tab) return;
      ctx.tab = { ...ctx.tab, url };
    };

    const absorb = (data, keyword) => {
      let added = 0;
      topicLists.push(data?.hotTopics);
      for (const item of data?.notes || []) {
        const id = String(item?.noteId || "");
        if (!id) continue;
        if (!notePool.has(id)) {
          noteKeyword.set(id, keyword);
          added += 1;
        }
        const prev = notePool.get(id);
        notePool.set(id, prev ? { ...prev, ...item, url: item.url || prev.url } : item);
      }
      if (data?.loggedIn === false) pushWarning(warnings, "未检测到小红书登录状态，结果可能受限。");
      return added;
    };

    const openKeyword = async (keyword) => {
      const href = buildSearchUrl(keyword, { sort });
      if (!isXiaohongshuUrl(ctx.tab?.url)) {
        await navigate(ctx, href);
        return href;
      }
      const submitted = await readSearch(ctx, { action: "submit-search", keyword, sort });
      await ctx.sleep(READY_POLL_MS);
      let pageUrl = submitted.url || ctx.tab?.url || "";
      let matched = keywordInSearchUrl(pageUrl, keyword);
      if (submitted.searchSubmitted && !matched) {
        const check = await readSearch(ctx, { action: "read", keyword, sort });
        pageUrl = check.url || pageUrl;
        matched = keywordInSearchUrl(pageUrl, keyword);
      }
      if (submitted.searchSubmitted && sort !== "general") {
        const sorted = await readSearch(ctx, { action: "select-sort", keyword, sort });
        await ctx.sleep(READY_POLL_MS);
        if (sorted?.url) pageUrl = sorted.url;
        matched = matched || keywordInSearchUrl(pageUrl, keyword);
      }
      if (submitted.searchSubmitted && matched) {
        rememberPage(pageUrl);
        return pageUrl;
      }
      await navigate(ctx, href);
      return href;
    };

    const openCard = async (card, keyword) => {
      const noteId = String(card?.noteId || "");
      if (!noteId || details.length >= noteLimit) return;
      visitedNoteIds.add(noteId);
      await ctx.sleep(rhythm.nextCardSkimMs());
      emit("detail", `读取笔记 ${details.length + 1}/${noteLimit}：${card.title || noteId}`, {
        current: details.length + 1,
        total: noteLimit,
      });
      const clicked = await readSearch(ctx, { action: "click-note", noteId, keyword, sort });
      if (!clicked?.clicked) {
        pushWarning(warnings, `未能在页面内打开笔记，已跳过：${card.title || noteId}`);
        return;
      }
      let detail = await pollDetailReady(ctx, { expectedNoteId: noteId, maxComments });
      const readable = detail?.note && (detail.note.title || detail.note.content)
        && (!detail.note.noteId || String(detail.note.noteId) === noteId);
      if (!readable) {
        if (detail?.modalOpen) {
          try {
            await readDetail(ctx, { expectedNoteId: noteId, action: "close-note" });
          } catch (error) {
            if (error instanceof XhsHalt || error?.name === "AbortError") throw error;
          }
        }
        pushWarning(warnings, `笔记详情未能读取，已跳过：${card.title || noteId}`);
        return;
      }
      const plan = rhythm.planNoteReading({
        title: detail.note.title,
        content: detail.note.content,
        imageCount: detail.imageCount ?? detail.note.imageCount ?? 0,
        commentCount: Number(detail.note.comments) || 0,
        commentsLoaded: (detail.comments || []).length,
        hasMoreComments: (Number(detail.note.comments) || 0) > (detail.comments || []).length
          || Boolean(detail.commentsPending && !(detail.comments || []).length),
      });
      emit("reading", `按真人节奏阅读：${detail.note.title || noteId}`, { current: details.length + 1, total: noteLimit });
      await ctx.sleep(plan.openGlanceMs);
      for (const swipe of plan.imageSwipes) {
        await ctx.sleep(swipe.delayMs);
        await readDetail(ctx, { expectedNoteId: noteId, action: "next-image" });
      }
      for (const step of plan.bodyScrollSteps) {
        await ctx.sleep(step.dwellMs);
        await readDetail(ctx, { expectedNoteId: noteId, action: "read-scroll", scrollRatio: step.ratio, target: "body", maxComments });
      }
      for (const step of plan.commentScrollSteps) {
        await ctx.sleep(step.dwellMs);
        const scrolled = await readDetail(ctx, {
          expectedNoteId: noteId,
          action: "read-scroll",
          scrollRatio: step.ratio,
          target: "comments",
          maxComments,
        });
        if (scrolled?.note && (scrolled.comments || []).length >= (detail.comments || []).length) detail = scrolled;
      }
      if (plan.expandComments) {
        await ctx.sleep(plan.expandDelayMs);
        const expanded = await readDetail(ctx, { expectedNoteId: noteId, action: "expand-one-comment", maxComments });
        if (expanded?.expandedComments > 0) {
          await ctx.sleep(READY_POLL_MS);
          const again = await readDetail(ctx, { expectedNoteId: noteId, action: "read", maxComments });
          if (again?.note && (again.comments || []).length >= (detail.comments || []).length) detail = again;
        }
      }
      const url = preservedNoteUrl(card, detail);
      const searchKeyword = noteKeyword.get(noteId) || keyword || "";
      details.push({
        ...card,
        noteId,
        url,
        matchedTopic: searchKeyword,
        searchKeyword,
        aiScreening: card.aiScreening || null,
        note: { ...detail.note, url, searchKeyword },
        comments: detail.comments || [],
      });
      topicLists.push(detail.hotTopics);
      syncQualified();
      leadsCount = liveLeads();
      emit("leads", `已识别 ${leadsCount} 位潜在用户`, { current: details.length, total: noteLimit });
      let closed = await readDetail(ctx, { expectedNoteId: noteId, action: "close-note" });
      if (closed?.modalOpen) {
        await ctx.sleep(READY_POLL_MS);
        closed = await readDetail(ctx, { expectedNoteId: noteId, action: "close-note" });
      }
      const rest = rhythm.onNoteFinished();
      await ctx.sleep(rest.afterCloseMs);
      if (rest.tookMicroBreak) {
        emit("rest", "模拟真人阅读间隙，稍作停顿…");
        await ctx.sleep(rest.microBreakMs);
      }
    };

    const openCandidates = async (cards, keyword) => {
      for (const card of cards) {
        if (details.length >= noteLimit) break;
        await openCard(card, keyword);
      }
    };

    const browseFeed = async ({ keyword, expectedUrl }) => {
      let latestVisibleNotes = [];
      for (let round = 0; round <= maxScrollRounds && details.length < noteLimit; round += 1) {
        const pageArgs = { expectedUrl, keyword, sort };
        const result = round === 0
          ? await pollSearchReady(ctx, pageArgs)
          : await readSearch(ctx, { ...pageArgs, action: "read" });
        if (result?.urlMatches === false) pushWarning(warnings, `页面与预期地址不一致，已跳过：${keyword || expectedUrl}`);
        const added = absorb(result, keyword);
        latestVisibleNotes = Array.isArray(result?.notes) ? result.notes : [];
        const visible = latestVisibleNotes.filter(card => {
          const id = String(card?.noteId || "");
          return id && !visitedNoteIds.has(id);
        });
        const qualifying = visible
          .map(card => ({ ...card, ...scoreNote(card, scoreCriteriaFor(rules, keywordList)) }))
          .filter(card => card.qualified)
          .sort((a, b) => b.qualityScore - a.qualityScore || b.likes - a.likes || String(a.noteId).localeCompare(String(b.noteId), "zh"));
        for (const card of qualifying) qualifiedSeen.add(String(card.noteId));
        syncQualified();
        let toOpen = qualifying;
        if (useModel !== false && (goal || keywordList.length) && qualifying.length) {
          const screenRes = await screenXhsFeedNotes({
            notes: qualifying,
            marketingGoal: goal,
            keywords: keywordList,
            maxSelect: Math.max(0, noteLimit - details.length),
            ...modelArgs,
          });
          screenedSkippedCount += (screenRes.skippedNotes || []).length;
          pushWarning(warnings, screenRes.warning);
          for (const skipped of screenRes.skippedNotes || []) {
            const id = String(skipped?.noteId || "");
            if (id) visitedNoteIds.add(id);
          }
          toOpen = screenRes.selectedNotes || [];
        }
        if (toOpen.length) {
          emit("filter", `本页 ${qualifying.length} 篇通过初筛，准备打开 ${Math.min(toOpen.length, noteLimit - details.length)} 篇`, {
            current: details.length,
            total: noteLimit,
          });
        }
        await openCandidates(toOpen, keyword);
        if (details.length >= noteLimit) break;
        if (round >= maxScrollRounds) break;
        if (round > 0 && added === 0) break;
        const motion = rhythm.nextFeedScroll();
        await ctx.sleep(motion.pauseMs);
        await readSearch(ctx, { action: "scroll", scrollRatio: motion.scrollRatio, keyword, sort, expectedUrl });
        await ctx.sleep(READY_POLL_MS);
        emit("search", `「${keyword || "发现页"}」滚动加载第 ${round + 1}/${maxScrollRounds} 轮`, {
          current: keywordList.indexOf(keyword) + 1,
          total: keywordList.length,
        });
      }
      if (details.length === 0) {
        const unvisited = latestVisibleNotes.filter(card => {
          const id = String(card?.noteId || "");
          return id && !visitedNoteIds.has(id);
        });
        const ranked = filterAndRankNotes(unvisited, scoreCriteriaFor(rules, keywordList));
        if (ranked.fallbackNotes.length) {
          report.summary.fallback = true;
          report.summary.relaxed = true;
          pushWarning(warnings, `${ranked.stats.fallbackReason}，已降级采用 ${ranked.fallbackNotes.length} 篇高赞笔记。`);
          syncQualified();
          await openCandidates(ranked.fallbackNotes, keyword);
          syncQualified();
        }
      }
    };

    const finalize = async (extra = {}, { persist = true, runAi = true } = {}) => {
      const extraSummary = extra.summary;
      const rest = { ...extra };
      delete rest.summary;
      Object.assign(report, rest);
      const poolRanked = filterAndRankNotes([...notePool.values()], scoreCriteriaFor(rules, keywordList));
      report.hotTopics = mergeHotTopics(...topicLists);
      report.scannedNotes = notePool.size;
      syncQualified();
      report.qualifiedNotes = qualifiedCount;
      report.keywords = keywordList;
      report.collectedAt = new Date().toISOString();
      const ranked = extractAndRankLeads(details, rankCriteriaFor(report, rules));
      report.leads = ranked.leads;
      report.details = details.map(entry => compactStoredDetail(entry, maxComments));
      report.notes = details.map(entry => ({
        noteId: entry.noteId,
        url: entry.url,
        title: entry.note?.title || entry.title,
        authorName: entry.note?.authorName || entry.authorName,
        likes: entry.note?.likes ?? entry.likes,
        qualityScore: entry.qualityScore,
        relaxed: entry.relaxed === true,
        aiScreening: entry.aiScreening || null,
      }));
      report.summary = {
        ...report.summary,
        filteredOut: poolRanked.stats.filteredOut,
        duplicates: poolRanked.stats.duplicates,
        screenedSkipped: screenedSkippedCount,
        ...ranked.summary,
        detailedNotes: details.length,
        ...(extraSummary || {}),
      };
      if (runAi && useModel !== false && (details.length > 0 || ranked.leads.length > 0)) {
        emit("analyze", "正在用模型按市场获客目标分析笔记与潜在客户…");
        const aiRes = await analyzeXhsLeadsWithModel({
          notesWithDetails: details,
          leads: ranked.leads,
          marketingGoal: goal,
          keywords: keywordList,
          ...modelArgs,
          onProgress: (info) => emit("analyze", `正在分析第 ${info.batch}/${info.batches} 批笔记与线索…`, info),
        });
        report.leads = aiRes.leads;
        report.noteInsights = aiRes.noteInsights;
        report.marketSummary = aiRes.marketSummary;
        report.aiAnalysis = aiRes.analysisStatus;
        Object.assign(report.summary, summarizeLeadTiers(aiRes.leads, aiRes.analysisStatus));
        pushWarning(warnings, aiRes.analysisStatus?.warning);
      }
      report.browsingMode = "in_page_click";
      report.pacing = rhythm.profile.id;
      report.marketingGoal = goal;
      applyDiscoveryTags(report, parsedCategoryTags, effectiveAutoTag);
      if (!details.length && !report.summary.fallback && !report.summary.halted) pushWarning(warnings, "没有符合条件的笔记。");
      if (persist) {
        try {
          await saveLastXhsReport(report, storage);
        } catch (error) {
          pushWarning(warnings, `报告未能持久化：${errorMessage(error)}`);
        }
      }
      return report;
    };

    const denied = await checkPermission(ctx);
    if (denied) {
      warnings.push(denied);
      report.ok = false;
      report.error = denied;
      emit("error", denied);
      return report;
    }

    let finalized = false;
    try {
      if (!keywordList.length) {
        emit("hot-topics", "未指定关键词，读取发现页热点话题…");
        if (!isXiaohongshuUrl(ctx.tab?.url)) await navigate(ctx, XHS_EXPLORE_URL);
        else {
          let path = "";
          try { path = new URL(ctx.tab.url).pathname || ""; } catch { path = ""; }
          const onExplore = path === "/" || path === "/explore" || path === "/explore/";
          if (!onExplore) await navigate(ctx, XHS_EXPLORE_URL);
        }
        const exploreUrl = ctx.tab?.url || XHS_EXPLORE_URL;
        let explorePage = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          explorePage = await readSearch(ctx, { expectedUrl: exploreUrl, action: "read" });
          if ((explorePage.hotTopics || []).length || (explorePage.notes || []).length) break;
          await ctx.sleep(READY_POLL_MS);
        }
        topicLists.push(explorePage?.hotTopics);
        if (explorePage?.loggedIn === false) pushWarning(warnings, "未检测到小红书登录状态，结果可能受限。");
        const auto = mergeHotTopics(...topicLists).slice(0, MAX_AUTO_KEYWORDS).map(item => item.topic);
        openedPage = true;
        if (auto.length) {
          keywordList = auto;
          pushWarning(warnings, `未指定关键词，已采用发现页热点话题：${auto.join("、")}`);
        } else {
          pushWarning(warnings, "未指定关键词且未读取到热点话题，已直接采集当前发现页笔记。");
          await browseFeed({ keyword: "", expectedUrl: exploreUrl });
        }
      }
      for (let i = 0; i < keywordList.length; i += 1) {
        const keyword = keywordList[i];
        if (openedPage) await ctx.sleep(rhythm.nextKeywordSwitchMs());
        openedPage = true;
        emit("search", `搜索关键词「${keyword}」`, { current: i + 1, total: keywordList.length });
        const expectedUrl = await openKeyword(keyword);
        await browseFeed({ keyword, expectedUrl });
        if (details.length >= noteLimit) break;
      }
      report.keywords = keywordList;
      await finalize({}, { runAi: true });
      finalized = true;
      leadsCount = report.leads.length;
      syncQualified();
      if (shouldAutoUpload) {
        if (signal?.aborted) {
          const abortedErr = new Error("已停止。");
          abortedErr.name = "AbortError";
          abortedErr.partialReport = report;
          throw abortedErr;
        }
        emit("crm_upload", "采集完成，正在自动上传有价值用户到 CRM…");
        const ledger = await loadOutreachLedger(storage).catch(() => null);
        const uploadFn = typeof crm?.uploadFn === "function" ? crm.uploadFn : uploadXhsLeadsToCrm;
        let receipt;
        try {
          const effectiveSettings = crm?.settings ?? (typeof getSettings === "function" ? getSettings() : settings);
          receipt = await uploadFn({
            report,
            ledger,
            categoryTags: parsedCategoryTags,
            autoTagKeywords: effectiveAutoTag,
            baseUrl: crm?.baseUrl,
            flowReleaseStatus: crm?.flowReleaseStatus,
            settings: effectiveSettings,
            storage,
            fetchImpl: crm?.fetchImpl,
            requestPermission: crm?.requestPermission,
            deviceId: crm?.deviceId,
            resolveIdentity: crm?.resolveIdentity ?? true,
            signal,
          });
        } catch (error) {
          if (error?.name === "AbortError" || signal?.aborted) {
            if (error && typeof error === "object" && !error.partialReport) error.partialReport = report;
            throw error;
          }
          receipt = { ok: false, code: "upload_error", message: errorMessage(error) };
        }
        stampCrmLeads(report, receipt);
        report.crmUpload = receipt;
        const uploadAborted = receipt?.code === "aborted" || signal?.aborted;
        if (!receipt?.ok && !uploadAborted) pushWarning(warnings, crmAutoUploadWarning(receipt));
        try {
          await saveLastXhsReport(report, storage);
        } catch (error) {
          pushWarning(warnings, `报告未能持久化：${errorMessage(error)}`);
        }
        if (uploadAborted) {
          const abortedErr = new Error("已停止。");
          abortedErr.name = "AbortError";
          abortedErr.partialReport = report;
          throw abortedErr;
        }
      }
      const doneLeadCount = report.leads.length;
      const doneBase = `采集完成：${report.qualifiedNotes} 篇高质量笔记，${doneLeadCount} 位潜在用户`;
      emit("done", shouldAutoUpload ? `${doneBase}。${crmAutoUploadSummary(report.crmUpload)}` : doneBase);
      return report;
    } catch (error) {
      if (error instanceof XhsHalt) {
        pushWarning(warnings, error.message);
        const hasProgress = notePool.size > 0 || details.length > 0;
        await finalize(
          { ok: false, riskSignal: error.riskSignal, error: error.message, summary: { halted: true } },
          { persist: hasProgress, runAi: false },
        );
        emit("halted", error.message);
        return report;
      }
      if (error && typeof error === "object" && (error.name === "AbortError" || signal?.aborted)) {
        if (!error.partialReport) {
          error.partialReport = finalized
            ? report
            : { ...report, notes: report.notes, leads: extractAndRankLeads(details, rules).leads };
        }
      }
      throw error;
    }
  });
}

/* ---------- 安全触达 ---------- */

function outreachTargetOf(lead, channel) {
  if (channel === "dm") {
    return normalizeUserProfileUrl(lead?.profileUrl) || normalizeUserProfileUrl(lead?.userId) || "";
  }
  const id = String(lead?.sourceNoteId || "").trim();
  return (lead?.sourceNoteUrl && normalizeNoteUrl(lead.sourceNoteUrl)) || (id ? `${XHS_ORIGIN}/explore/${id}` : "");
}

function summarizeResults(results) {
  const count = (status) => results.filter(item => item.status === status).length;
  return {
    total: results.length,
    dryRunReady: count("dry_run_ready"),
    prefilled: count("prefilled"),
    sent: count("sent"),
    failed: count("failed"),
    skipped: results.filter(item => !["dry_run_ready", "prefilled", "sent", "failed", "halted"].includes(item.status)).length,
    halted: count("halted"),
  };
}

function baseResult(item, extra = {}) {
  return {
    index: item.index,
    userId: item.userId,
    channel: item.channel,
    message: item.message,
    delaySec: item.delaySec,
    planStatus: item.status,
    status: item.status,
    reasons: item.reasons || [],
    ...extra,
  };
}

// 草稿执行器没有发送模式。先只读等待站点渲染，再在写入前复查标签、页面和取消信号。
async function fillDmDraft(ctx, item) {
  const href = xhsChatUrl(item.lead);
  const targetNickname = String(item.lead.nickname ?? "").trim();
  if (!targetNickname) throw new Error("缺少用户昵称，无法核对私信会话。");
  const windowId = ctx.tab?.windowId;
  const tabs = ctx.tabs || globalThis.chrome?.tabs;
  ctx.tab = await guarded(ctx, () => openXhsDraftTab({ tab: ctx.tab, href, signal: ctx.signal, tabs }));
  const args = { targetUserId: item.userId, targetNickname, message: item.message };
  const probe = await guarded(ctx, () => runInTab(ctx, prefillXhsChatDraft, { ...args, probeOnly: true }));
  if (probe.riskSignal) await haltOn(ctx, probe.riskSignal);
  if (!probe.ok || !probe.ready) throw new Error(probe.error || "无法确认私信编辑框。");
  const result = await guarded(ctx, async () => {
    const current = await tabs.get(ctx.tab.id);
    if (current?.id !== ctx.tab.id || current.windowId !== windowId || !current.active
      || current.url !== href || current.pendingUrl || current.status === "loading") {
      throw new Error("私信页已切换或正在跳转，未写入草稿。");
    }
    return runInTab(ctx, prefillXhsChatDraft, { ...args, timeoutMs: 0 }, { keepReceipt: true });
  });
  if (result.riskSignal) await haltOn(ctx, result.riskSignal);
  if (!result.ok || result.prefilled !== true || result.sent !== false) {
    throw new Error(result.error || "无法核实私信草稿，请查看原页面。");
  }
  return baseResult(item, { status: "prefilled", url: href, unchanged: result.unchanged === true });
}

export async function runXhsOutreach({
  tab, leads = [], config = {}, confirmLiveSend = false, confirmedDmDraft, signal, onProgress, onVerifiedSend, pacer, storage,
  tabs, scripting, requireHost, sleep, random = Math.random, now = () => Date.now(),
} = {}) {
  const normalized = normalizeOutreachConfig(config);
  const draft = confirmedDmDraft !== undefined;
  if (draft && (!confirmedDmDraft || leads.length !== 1 || normalized.channel !== "dm"
    || normalized.realSendEnabled || (config.executionMode ?? "dry_run") !== "dry_run" || confirmLiveSend)) {
    throw new Error("仅可在关闭真实发送时确认一位用户的私信草稿。");
  }
  const dryRun = !draft && normalized.executionMode === "dry_run";
  if (!dryRun && !draft && confirmLiveSend !== true) {
    throw new Error("真实触达已开启但缺少二次确认（confirmLiveSend），已拒绝执行以防误发送。");
  }
  signal?.throwIfAborted();
  const emit = (payload) => {
    try { onProgress?.(payload); } catch { /* ignore */ }
  };
  // 先进入串行区再读取台账，避免排队的批次使用上一次发送前的配额和冷却信息。
  return dryRun ? execute() : withXhsLock(signal, execute);

  async function execute() {
    const ledger = await loadOutreachLedger(storage);
    const plan = planOutreachBatch({ leads, config: normalized, ledger, now: now(), random });

    const receipt = {
      ok: true,
      platform: "xiaohongshu",
      mode: draft ? "prefill_only" : normalized.executionMode,
      channel: normalized.channel,
      realSendEnabled: normalized.realSendEnabled,
      executed: false,
      blockedAllReason: plan.blockedAllReason || "",
      quotaBefore: plan.quotaBefore,
      plan,
      results: [],
      summary: {},
      warnings: [],
      riskSignal: null,
    };

    // 最高优先级门禁：默认/演练模式绝不触碰标签页与脚本注入，也不消耗真实配额。
    if (dryRun) {
      receipt.results = plan.items.map(item => baseResult(item, {
        status: item.status === "scheduled" ? "dry_run_ready" : item.status,
      }));
      receipt.summary = summarizeResults(receipt.results);
      emit({ stage: "done", message: `演练完成：${receipt.summary.dryRunReady} 条可发送，未执行任何真实写入`, current: receipt.results.length, total: receipt.results.length });
      return receipt;
    }

    if (plan.blockedAllReason) {
      receipt.ok = false;
      receipt.blocked = true;
      receipt.results = plan.items.map(item => baseResult(item));
      receipt.summary = summarizeResults(receipt.results);
      receipt.warnings.push(`已拦截，未执行发送：${plan.blockedAllReason}`);
      emit({ stage: "blocked", message: receipt.warnings[0], current: 0, total: plan.items.length });
      return receipt;
    }

    if (draft) {
      const [item] = plan.items;
      if (!item || item.userId !== confirmedDmDraft.userId || item.lead.nickname !== confirmedDmDraft.nickname
        || item.message !== confirmedDmDraft.message) {
        throw new Error("目标用户或话术已变化，请重新演练。");
      }
    }
    const ctx = makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random });
    const denied = await checkPermission(ctx);
    if (denied) {
      receipt.ok = false;
      receipt.error = denied;
      receipt.warnings.push(denied);
      receipt.results = plan.items.map(item => baseResult(item));
      receipt.summary = summarizeResults(receipt.results);
      return receipt;
    }
    receipt.executed = true;
    const actionMode = normalized.executionMode === "live_send" ? "send" : "prefill_only";
    let workingLedger = ledger;
    let prevDelay = 0;
    let failures = 0;
    let haltRisk = null;
    const scheduled = plan.items.filter(item => item.status === "scheduled");
    let done = 0;

    for (const item of plan.items) {
      if (item.status !== "scheduled") {
        receipt.results.push(baseResult(item));
        continue;
      }
      if (haltRisk) {
        receipt.results.push(baseResult(item, { status: "halted", error: "已熔断停机，未执行。" }));
        continue;
      }
      try {
        signal?.throwIfAborted();
        const wait = Math.max(0, (item.delaySec || 0) - prevDelay);
        prevDelay = item.delaySec || prevDelay;
        if (wait > 0) await ctx.sleep(wait * 1000);
        const channel = item.channel;
        const target = outreachTargetOf(item.lead, channel);
        if (!target || !item.userId) {
          failures += 1;
          receipt.results.push(baseResult(item, { status: "failed", error: "缺少目标用户 ID 或页面链接。" }));
          continue;
        }
        emit({ stage: "outreach", message: `触达 ${done + 1}/${scheduled.length}：${item.lead?.nickname || item.userId}`, current: done + 1, total: scheduled.length });
        if (channel === "dm" && actionMode === "prefill_only") {
          try {
            receipt.results.push(await fillDmDraft(ctx, item));
          } catch (error) {
            if (error instanceof XhsHalt || signal?.aborted || error?.name === "AbortError") throw error;
            receipt.ok = false;
            receipt.error = error.message || "私信预填失败，请查看原页面。";
            receipt.results.push(baseResult(item, { status: "failed", error: receipt.error }));
            haltRisk = { kind: "error", reason: receipt.error };
          }
          done += 1;
          continue;
        }
        await navigate(ctx, target);
        const status = await guarded(ctx, () => runInTab(ctx, inspectXhsPageStatus, { expectedUrl: target }));
        if (status.riskSignal) await haltOn(ctx, status.riskSignal);
        const excerpt = item.lead?.role === "commenter"
          ? String(item.lead?.commentExcerpt || "").replace(/[….]+$/u, "").slice(0, 30)
          : "";
        const live = actionMode === "send";
        const result = await guarded(ctx, () => runInTab(ctx, executeXhsOutreachAction, {
          expectedUrl: target,
          channel,
          mode: actionMode,
          message: item.message,
          targetUserId: item.userId,
          targetRole: item.lead?.role || "",
          targetNickname: channel === "comment_reply" && item.lead?.role === "commenter" ? String(item.lead?.nickname || "") : "",
          targetCommentText: excerpt,
        }, { keepReceipt: live }).catch(error => {
          // 实发注入后页面关闭或切换，无法据此断言没有发送。
          if (!live || error?.name === "AbortError") throw error;
          return { pending: true };
        }));
        if (result.riskSignal && !(live && result.pending)) await haltOn(ctx, result.riskSignal);
        done += 1;
        const sent = live && !result.pending && result.ok === true && result.sent === true && result.verified === true;
        const pending = live && !sent && (result.pending || result.sent);
        if (sent || pending) {
          const at = Math.trunc(now());
          workingLedger = recordOutreachAttempt(workingLedger, {
            userId: item.userId,
            channel,
            mode: "live_send",
            status: sent ? "sent" : "pending",
            text: item.message,
            at,
            templateIndex: item.templateIndex,
            noteId: item.lead?.sourceNoteId || null,
          });
          if (pending) {
            // 保留冷却时间，既不算成功，也不让下个批次立即补发。
            workingLedger.reachedUsers[item.userId] = {
              ...workingLedger.reachedUsers[item.userId],
              lastAt: at, lastMode: "live_send", lastStatus: "pending",
              cooldownUntil: at + XHS_OUTREACH_TIERS[normalized.tier].userCooldownDays * 86_400_000,
            };
            receipt.ok = false;
            receipt.error = "发送结果待核实，已暂停本批次。请查看原会话，勿重复发送。";
            receipt.warnings.push(receipt.error);
            haltRisk = result.riskSignal || { kind: "error", reason: receipt.error };
            if (result.riskSignal) {
              receipt.riskSignal = result.riskSignal;
              receipt.warnings.push(riskMessage(result.riskSignal));
              await reportRisk(ctx, result.riskSignal);
            }
          }
          try {
            await saveOutreachLedger(workingLedger, storage);
          } catch {
            receipt.ok = false;
            receipt.warnings.push("触达台账保存失败，已停止后续操作，请勿重复发送。");
            haltRisk = { kind: "error", reason: receipt.warnings.at(-1) };
          }
          if (sent && onVerifiedSend) {
            try {
              await onVerifiedSend({ lead: item.lead, channel, at });
            } catch {
              receipt.warnings.push("消息已发送，CRM 状态同步失败，请仅重试同步。");
            }
          }
          failures = 0;
          receipt.results.push(baseResult(item, {
            status: sent ? "sent" : "halted", url: target, warnings: result.warnings || [],
            ...(pending ? { pending: true, error: receipt.error } : {}),
          }));
        } else if (!live && result.ok && result.prefilled && !result.sent) {
          failures = 0;
          receipt.results.push(baseResult(item, { status: "prefilled", url: target, warnings: result.warnings || [] }));
        } else {
          failures += 1;
          receipt.results.push(baseResult(item, { status: "failed", url: target, error: result.error || "页面操作未成功" }));
          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            receipt.warnings.push(`连续 ${failures} 条失败，已停止后续触达。`);
            haltRisk = { kind: "error", reason: "连续失败" };
          }
        }
      } catch (error) {
        if (error instanceof XhsHalt) {
          haltRisk = error.riskSignal;
          receipt.ok = false;
          receipt.riskSignal = error.riskSignal;
          receipt.warnings.push(error.message);
          receipt.results.push(baseResult(item, { status: "halted", error: error.message, riskSignal: error.riskSignal }));
          continue;
        }
        if (error && typeof error === "object" && (error.name === "AbortError" || signal?.aborted)) {
          receipt.summary = summarizeResults(receipt.results);
          error.partialReceipt = receipt;
        }
        throw error;
      }
    }
    receipt.summary = summarizeResults(receipt.results);
    emit({ stage: haltRisk ? "halted" : "done", message: haltRisk ? receipt.warnings.at(-1) : `触达完成：成功 ${receipt.summary.sent + receipt.summary.prefilled} 条`, current: done, total: scheduled.length });
    return receipt;
  }
}
