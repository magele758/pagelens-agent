import { requireHostUrl } from "../../lib/optional-permissions.js";
import { createOriginPacer } from "../../lib/agent/origin-pacer.js";
import {
  DEFAULT_XHS_TIME_RANGE,
  XHS_ORIGIN,
  XHS_EXPLORE_URL,
  buildSearchUrl,
  isXiaohongshuUrl,
  normalizeXhsTimeRange,
  openXhsWorkflowTab,
  waitWithAbort,
} from "./routes.js";
import { clampLeadAgeDays, cleanFilterKeywords } from "./bot-settings.js";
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
  inspectXhsPageStatus,
  readXhsNoteDetailAndComments,
  readXhsSearchAndTopics,
} from "./page-extractors.js";
import { createBrowsingRhythm, XHS_PACING_PROFILES } from "./human-pacing.js";
import {
  loadXhsKeywordRotationState,
  loadXhsNoteLedger,
  normalizeExcludeNoteIds,
  pickNextKeywordSort,
  pushXhsNotesToBackend,
  recordXhsNotesToLedger,
  resolveXhsDedupScope,
  rotateKeywordsForRun,
  saveXhsKeywordRotationState,
  syncXhsNoteLedgerFromBackend,
} from "./note-ledger.js";
import {
  XHS_AUTO_MODEL,
  XHS_GATEWAY_DEFAULT_MODEL,
  XHS_GATEWAY_MODEL_LABEL,
  XHS_MARKETING_GOAL_KEY,
  XHS_MODEL_PREF_KEY,
  analyzeXhsLeadsWithModel,
  listXhsModelChoices,
  loadMarketingGoal,
  loadXhsModelPref,
  resolveXhsTextModel,
  saveMarketingGoal,
  saveXhsModelPref,
  screenXhsFeedNotes,
  suggestXhsSearchKeywords,
} from "./ai-analyzer.js";

export { XHS_MARKETING_GOAL_KEY, XHS_PACING_PROFILES, loadMarketingGoal, saveMarketingGoal };
export {
  XHS_AUTO_MODEL,
  XHS_GATEWAY_DEFAULT_MODEL,
  XHS_GATEWAY_MODEL_LABEL,
  XHS_MODEL_PREF_KEY,
  listXhsModelChoices,
  loadXhsModelPref,
  resolveXhsTextModel,
  saveXhsModelPref,
};

export const XHS_LAST_REPORT_KEY = "pagelens.xhs.lastReport.v1";
export const XHS_KEYWORDS_KEY = "pagelens.xhs.keywords.v1";

const READY_POLL_MS = 500;
const READY_MAX_POLLS = 12;
const COMMENT_SETTLE_POLLS = 4;
const MAX_AUTO_KEYWORDS = 3;
const MAX_SCROLL_ROUNDS = 16;
const SORT_LABELS = Object.freeze({ general: "综合", latest: "最新", hot: "最热" });
const TIME_RANGE_LABELS = Object.freeze({ all: "不限", day: "一天内", week: "一周内", half_year: "半年内" });
const TIME_RANGE_SETTLE_MS = 800;
const TIME_RANGE_PANEL_OPEN_MS = 350;
const TIME_RANGE_HYDRATE_POLLS = 4;
const TIME_RANGE_REFRESH_POLLS = 3;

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

function storedKeywords(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed) || typeof parsed === "string") return parseKeywordList(parsed);
      } catch { /* keep the raw keyword string */ }
    }
    return parseKeywordList(value);
  }
  if (Array.isArray(value)) {
    return parseKeywordList(value.filter(word => typeof word === "string" || typeof word === "number").map(String));
  }
  return [];
}

export async function loadXhsKeywords(storage) {
  const store = storageStore(storage);
  if (!store) return [];
  try {
    let value = unwrapStored(await store.get(XHS_KEYWORDS_KEY), XHS_KEYWORDS_KEY);
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed) || typeof parsed === "string") value = parsed;
      } catch { /* keep the raw keyword string */ }
    }
    return storedKeywords(value);
  } catch {
    return [];
  }
}

export async function saveXhsKeywords(value, storage) {
  const keywords = storedKeywords(value);
  const store = storageStore(storage);
  if (!store || typeof store.set !== "function") return [];
  try {
    const chromeArea = (typeof store.remove === "function" && typeof store.clear === "function") || store.set.length < 2;
    if (chromeArea) await store.set({ [XHS_KEYWORDS_KEY]: keywords });
    else await store.set(XHS_KEYWORDS_KEY, keywords);
    return keywords;
  } catch {
    return [];
  }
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

function visibleNoteIds(notes) {
  const ids = [];
  const seen = new Set();
  for (const item of notes || []) {
    const id = String(item?.noteId || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function sameVisibleNoteIds(left, right) {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every(id => rightSet.has(id));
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

function wrapTabsForTracking(rawTabs, createdTabIds) {
  const api = rawTabs || globalThis.chrome?.tabs;
  if (!api || typeof api.create !== "function") return rawTabs;
  return {
    get: typeof api.get === "function" ? (...args) => api.get(...args) : undefined,
    query: typeof api.query === "function" ? (...args) => api.query(...args) : undefined,
    update: typeof api.update === "function" ? (...args) => api.update(...args) : undefined,
    async create(...args) {
      const tab = await api.create(...args);
      if (Number.isInteger(tab?.id)) createdTabIds.add(tab.id);
      return tab;
    },
    async remove(id, ...rest) {
      createdTabIds.delete(id);
      if (typeof api.remove === "function") return api.remove(id, ...rest);
    },
  };
}

async function closeCreatedTabs(ctx, { keepOnRisk = false, riskKind = "" } = {}) {
  if (!ctx?.createdTabIds?.size) return 0;
  if (keepOnRisk && (riskKind === "login" || riskKind === "captcha")) return 0;
  const api = ctx.rawTabs || globalThis.chrome?.tabs;
  if (!api || typeof api.remove !== "function") return 0;
  let closed = 0;
  for (const id of [...ctx.createdTabIds]) {
    try {
      if (typeof api.get === "function") {
        let live = null;
        try {
          live = await api.get(id);
        } catch {
          live = null;
        }
        if (!live) {
          ctx.createdTabIds.delete(id);
          continue;
        }
        const onXhs = isXiaohongshuUrl(live.url)
          || ((live.url === "" || live.url === "about:blank") && isXiaohongshuUrl(live.pendingUrl));
        const pendingOk = !live.pendingUrl || isXiaohongshuUrl(live.pendingUrl);
        if (!onXhs || !pendingOk) continue;
      }
      await api.remove(id);
      ctx.createdTabIds.delete(id);
      closed += 1;
    } catch { /* 标签可能已被用户手动关闭 */ }
  }
  return closed;
}

function makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random } = {}) {
  const sleepFn = typeof sleep === "function" ? sleep : (ms, sig) => waitWithAbort(sig, ms);
  const randomFn = typeof random === "function" ? random : Math.random;
  const createdTabIds = new Set();
  const ctx = {
    tab: tab || null,
    allowInactive: Boolean(tab && Number.isInteger(tab.id) && tab.active === false),
    signal,
    rawTabs: tabs,
    tabs: wrapTabsForTracking(tabs, createdTabIds),
    createdTabIds,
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

async function runInTab(ctx, func, args) {
  ctx.signal?.throwIfAborted();
  const api = ctx.scripting || globalThis.chrome?.scripting;
  const tabId = ctx.tab?.id;
  if (!api || typeof api.executeScript !== "function" || !Number.isInteger(tabId)) {
    throw new Error("无法读取小红书页面：缺少标签页或脚本注入能力。");
  }
  const out = await api.executeScript({ target: { tabId }, func, args: [args] });
  ctx.signal?.throwIfAborted();
  const result = Array.isArray(out) ? out[0]?.result : out?.result;
  if (!result || typeof result !== "object") throw new Error("小红书页面没有返回数据，请刷新页面后重试。");
  return result;
}

async function navigate(ctx, href, { forceSameUrl = false, currentUrl = "" } = {}) {
  const next = await guarded(ctx, async () => {
    const tab = ctx.tab;
    const api = ctx.tabs || globalThis.chrome?.tabs;
    let live = null;
    let liveUrl = currentUrl || tab?.url || "";
    if (forceSameUrl && Number.isInteger(tab?.id) && typeof api?.get === "function") {
      try {
        live = await api.get(tab.id);
      } catch {
        return null;
      }
      if (!live || live.id !== tab.id) return null;
      if (live.url) liveUrl = live.url;
    }
    if (forceSameUrl && (sameSearchLocation(tab?.url, href) || sameSearchLocation(liveUrl, href) || sameSearchLocation(live?.pendingUrl, href)) && (tab?.active === true || ctx.allowInactive)) {
      // Page controls can change the sort without changing the URL.
      if (!Number.isInteger(tab.id) || typeof api?.update !== "function") return null;
      const alreadyPendingHref = sameSearchLocation(live?.pendingUrl, href);
      const updated = await api.update(tab.id, { url: href, active: tab.active === true });
      const acceptedReload = (live?.status === "loading" || alreadyPendingHref)
        ? (!alreadyPendingHref && sameSearchLocation(updated?.pendingUrl, href))
        : (sameSearchLocation(updated?.pendingUrl, href) || updated?.status === "loading");
      if (!acceptedReload) return null;
    }
    const result = await openXhsWorkflowTab({
      tab,
      href,
      signal: ctx.signal,
      tabs: ctx.tabs,
      navigateIfMatched: true,
      allowInactive: ctx.allowInactive,
    });
    if (forceSameUrl && result) {
      if (liveUrl && !sameSearchLocation(liveUrl, href) && sameSearchLocation(result.url, liveUrl)) return null;
      if (live?.pendingUrl && !sameSearchLocation(live.pendingUrl, href) && sameSearchLocation(result.url, live.pendingUrl)) return null;
    }
    return result;
  });
  if (next) ctx.tab = next;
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

function isSortControlHalt(error, signal) {
  return error instanceof XhsHalt
    || error?.name === "AbortError"
    || signal?.aborted
    || error?.code === "xhs_tab_changed";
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

function emptyReport({ keywords, sort, timeRange = DEFAULT_XHS_TIME_RANGE }) {
  return {
    ok: true,
    platform: "xiaohongshu",
    collectedAt: new Date().toISOString(),
    keywords,
    sort,
    timeRange,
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

function normalizePathname(pathname) {
  return String(pathname || "/").replace(/\/+$/u, "") || "/";
}

function sameSearchLocation(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  try {
    const a = new URL(String(left));
    const b = new URL(String(right));
    return a.origin === b.origin
      && normalizePathname(a.pathname) === normalizePathname(b.pathname)
      && a.search === b.search
      && a.hash === b.hash;
  } catch {
    return false;
  }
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

function sortLabel(sortMode) {
  return SORT_LABELS[sortMode] || String(sortMode || "综合");
}

function isAdaptiveSort(raw) {
  return raw === "auto" || raw === "general" || raw === "hot" || raw === "latest";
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
    publishTime: String(note.publishTime || entry?.publishTime || ""),
    authorIpLocation: String(note.authorIpLocation || entry?.authorIpLocation || ""),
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
  excludeKeywords,
  maxLeadAgeDays,
  storage,
  settings,
  getSettings,
  complete,
  modelRef,
  flowReleaseStatus,
  gatewayBaseUrl,
  crmBaseUrl,
  fetchImpl,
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
    excludeKeywords: cleanFilterKeywords(excludeKeywords ?? report.excludeKeywords ?? []),
    maxLeadAgeDays: clampLeadAgeDays(maxLeadAgeDays ?? report.maxLeadAgeDays, 0),
    settings,
    getSettings,
    complete,
    modelRef,
    flowReleaseStatus,
    gatewayBaseUrl,
    crmBaseUrl,
    fetchImpl,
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
  tab, keywords, sort = "general", timeRange = DEFAULT_XHS_TIME_RANGE, criteria = {}, signal, onProgress, pacer, storage,
  tabs, scripting, requireHost, sleep, random = Math.random,
  marketingGoal = "", pacing = "standard", useModel = true, settings, getSettings, complete,
  modelRef, flowReleaseStatus, gatewayBaseUrl, crmBaseUrl, fetchImpl,
  categoryTags, autoTagKeywords = true, autoUploadCrm = false, crm = null, background = false,
  closeCreatedTab = true,
  dedup = true, excludeNoteIds = [], syncBackendDedup = true,
  dedupScopeStatus = null, allowBackendDedupWrite = false, confirmBackendDedupWrite = null,
} = {}) {
  const ctx = makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random });
  if (background && !tab) ctx.allowInactive = true;
  return withXhsLock(signal, async () => {
    let haltedRiskKind = "";
    const shouldCloseCreatedTab = closeCreatedTab !== false;
    const effectiveStorage = storage ?? globalThis.chrome?.storage ?? null;
    const hasStorage = Boolean(storageStore(effectiveStorage));
    const effectiveAutoTag = autoTagKeywords !== false;
    const parsedCategoryTags = parseCategoryTags(categoryTags);
    const shouldAutoUpload = autoUploadCrm === true;
    const criteriaObject = criteria && typeof criteria === "object" ? criteria : {};
    const rules = { ...DEFAULT_COLLECTION_CRITERIA, ...criteriaObject };
    rules.excludeKeywords = cleanFilterKeywords(rules.excludeKeywords ?? []);
    rules.maxLeadAgeDays = clampLeadAgeDays(rules.maxLeadAgeDays, 0);
    const effectiveTimeRange = normalizeXhsTimeRange(timeRange, DEFAULT_XHS_TIME_RANGE);
    const scrollExplicit = Object.prototype.hasOwnProperty.call(criteriaObject, "maxScrollRounds");
    const explicitScrollZero = scrollExplicit && Number(criteriaObject.maxScrollRounds) === 0;
    const baseScrollRounds = explicitScrollZero
      ? 0
      : clampInt(rules.maxScrollRounds, 0, MAX_SCROLL_ROUNDS, DEFAULT_COLLECTION_CRITERIA.maxScrollRounds);
    const usingDefaultScroll = !scrollExplicit
      || Number(criteriaObject.maxScrollRounds) === DEFAULT_COLLECTION_CRITERIA.maxScrollRounds;
    const noteLimit = noteLimitOf(rules);
    const maxComments = commentCapOf(rules);
    let keywordList = parseKeywordList(keywords);
    const report = emptyReport({ keywords: keywordList, sort, timeRange: effectiveTimeRange });
    report.maxLeadAgeDays = rules.maxLeadAgeDays;
    report.excludeKeywords = [...rules.excludeKeywords];
    const warnings = report.warnings;
    const notePool = new Map();
    const noteKeyword = new Map();
    const topicLists = [];
    const details = [];
    const visitedNoteIds = new Set();
    // Note ids rejected by exclusion words before opening (card scoring or AI screening).
    const keywordExcludedNoteIds = new Set();
    const previouslyCollectedIds = new Set();
    const skippedPreviouslyCollectedSet = new Set();
    const ledgerWrites = [];
    const sortsTriedSet = new Set();
    const qualifiedSeen = new Set();
    let leadsCount = 0;
    let qualifiedCount = 0;
    let screenedSkippedCount = 0;
    let openedPage = false;
    let passOpens = 0;
    let lastUsedSort = "";
    let lastVisibleNoteIds = null;
    let backendDedupResult = null;
    const rhythm = createBrowsingRhythm({ profile: pacing, random: ctx.random });
    const goal = String(marketingGoal || "").trim();
    const effectiveFlowReleaseStatus = flowReleaseStatus ?? crm?.flowReleaseStatus ?? null;
    const effectiveGatewayBaseUrl = gatewayBaseUrl ?? crm?.baseUrl ?? "";
    const effectiveFetchImpl = fetchImpl ?? crm?.fetchImpl;
    const modelArgs = {
      settings, getSettings, complete, modelRef,
      flowReleaseStatus: effectiveFlowReleaseStatus,
      gatewayBaseUrl: effectiveGatewayBaseUrl,
      crmBaseUrl,
      fetchImpl: effectiveFetchImpl,
      signal,
    };
    const readOnlyRelay = dedupScopeStatus?.readOnlyRelay === true;
    const effectiveSyncBackendDedup = !readOnlyRelay && syncBackendDedup !== false;
    const effectiveAllowBackendWrite = !readOnlyRelay && allowBackendDedupWrite === true;
    const dedupScopeOptions = {
      flowReleaseStatus: dedupScopeStatus || effectiveFlowReleaseStatus,
      baseUrl: readOnlyRelay ? dedupScopeStatus.baseUrl : (effectiveGatewayBaseUrl || crmBaseUrl),
      settings: readOnlyRelay ? null : settings,
    };
    const dedupScope = resolveXhsDedupScope(dedupScopeOptions);
    const ledgerOptions = { scope: dedupScope, storage: effectiveStorage };
    const backendDedupOptions = {
      ...dedupScopeOptions,
      ...ledgerOptions,
      fetchImpl: effectiveFetchImpl,
      signal,
      requestPermission: crm?.requestPermission,
    };
    let rotationState = { keywords: {}, setOffsets: {} };
    if (hasStorage) {
      try {
        const loadedRotation = await loadXhsKeywordRotationState(ledgerOptions);
        if (loadedRotation && typeof loadedRotation === "object") {
          rotationState = {
            keywords: { ...(loadedRotation.keywords || {}) },
            setOffsets: { ...(loadedRotation.setOffsets || {}) },
          };
        }
      } catch { /* 轮换状态读取失败时从综合排序开始 */ }
    }
    if (dedup !== false) {
      const shouldSyncBackend = effectiveSyncBackendDedup
        && noteLimit > 0
        && (hasStorage || (typeof effectiveFetchImpl === "function" && Boolean(dedupScope.baseUrl)));
      if (shouldSyncBackend) {
        try {
          backendDedupResult = await syncXhsNoteLedgerFromBackend(backendDedupOptions);
        } catch {
          backendDedupResult = { ok: false, source: "error", added: 0 };
        }
      }
      let ledger = { skipIds: new Set() };
      if (hasStorage) {
        try {
          ledger = await loadXhsNoteLedger(ledgerOptions);
        } catch {
          ledger = { skipIds: new Set() };
        }
      }
      for (const id of ledger?.skipIds || []) {
        if (id) previouslyCollectedIds.add(String(id));
      }
      for (const id of normalizeExcludeNoteIds(excludeNoteIds)) previouslyCollectedIds.add(id);
    }
    const scrollBudget = () => {
      if (explicitScrollZero) return 0;
      if (usingDefaultScroll && skippedPreviouslyCollectedSet.size > 0) {
        return Math.min(MAX_SCROLL_ROUNDS, baseScrollRounds + 6);
      }
      return baseScrollRounds;
    };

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

    const selectKeywordSort = async (keyword, sortMode, beforeUrl, beforeNoteIds) => {
      const urlSortParam = (href) => {
        try { return new URL(String(href || ""), "https://www.xiaohongshu.com").searchParams.get("sort") || "general"; }
        catch { return ""; }
      };
      const expectedSortParam = (mode) => (
        mode === "latest" ? "time_descending"
          : mode === "hot" ? "popularity_descending"
            : "general"
      );
      let latestObservedUrl = beforeUrl;
      try {
        const sorted = await readSearch(ctx, { action: "select-sort", keyword, sort: sortMode });
        if (sorted?.url) latestObservedUrl = sorted.url;
        if (sorted?.sortSelected !== true) return { shouldNavigate: true, observedUrl: latestObservedUrl };
        await ctx.sleep(READY_POLL_MS);
        let pageUrl = sorted.url || beforeUrl;
        if (sorted.sortChanged !== true) {
          const check = await readSearch(ctx, { action: "read", keyword, sort: sortMode });
          pageUrl = check.url || pageUrl;
          latestObservedUrl = pageUrl || latestObservedUrl;
          const targetSort = expectedSortParam(sortMode);
          const beforeSort = urlSortParam(beforeUrl);
          const afterSort = urlSortParam(pageUrl);
          const sortChangedInUrl = afterSort === targetSort && afterSort !== beforeSort;
          const alreadyAtTargetSortUrl = sorted.sortChanged === undefined
            && pageUrl === beforeUrl
            && targetSort !== "general"
            && afterSort === targetSort;
          const sortConfirmedByUrl = sortChangedInUrl || alreadyAtTargetSortUrl;
          const feedChanged = Array.isArray(check.notes) && !sameVisibleNoteIds(beforeNoteIds, visibleNoteIds(check.notes));
          if (!sortConfirmedByUrl && !feedChanged) {
            return { shouldNavigate: sorted.sortChanged === false || pageUrl !== beforeUrl, observedUrl: latestObservedUrl };
          }
        }
        if (!isXiaohongshuUrl(pageUrl) || !keywordInSearchUrl(pageUrl, keyword)) return { shouldNavigate: true, observedUrl: latestObservedUrl };
        rememberPage(pageUrl);
        return { pageUrl };
      } catch (error) {
        if (isSortControlHalt(error, signal)) throw error;
        return { shouldNavigate: true, observedUrl: latestObservedUrl };
      }
    };

    const probeNavigationRisk = async (previousUrl) => {
      const currentUrl = ctx.tab?.url || "";
      if (!isXiaohongshuUrl(currentUrl) || !Number.isInteger(ctx.tab?.id)) return;
      if (previousUrl && sameSearchLocation(currentUrl, previousUrl)) return;
      try {
        const status = await guarded(ctx, () => runInTab(ctx, inspectXhsPageStatus, { expectedUrl: currentUrl }));
        if (status?.riskSignal) await haltOn(ctx, status.riskSignal);
      } catch (error) {
        if (isSortControlHalt(error, signal)) throw error;
      }
    };

    const navigateKeywordSort = async (keyword, sortMode, forceSameUrl, prevUrl = "") => {
      const href = buildSearchUrl(keyword, { sort: sortMode });
      const currentUrl = prevUrl || ctx.tab?.url || "";
      const tab = await navigate(ctx, href, { forceSameUrl, currentUrl });
      if (!keywordInSearchUrl(tab?.url, keyword)) return null;
      if (forceSameUrl && currentUrl && !sameSearchLocation(currentUrl, href) && sameSearchLocation(tab.url, currentUrl)) return null;
      const expected = new URL(href);
      const landing = new URL(tab.url);
      const landingSort = landing.searchParams.get("sort") || "general";
      const expectedSort = expected.searchParams.get("sort") || "general";
      if (normalizePathname(landing.pathname) !== normalizePathname(expected.pathname) || landingSort !== expectedSort) return null;
      return tab.url;
    };

    const openKeyword = async (keyword, sortMode) => {
      let observedUrl = ctx.tab?.url || "";
      if (isXiaohongshuUrl(ctx.tab?.url)) {
        const submitted = await readSearch(ctx, { action: "submit-search", keyword, sort: sortMode });
        await ctx.sleep(READY_POLL_MS);
        if (submitted.searchSubmitted) {
          let page = submitted;
          if (sortMode !== "general" || !keywordInSearchUrl(page.url, keyword)) {
            try {
              page = await readSearch(ctx, { action: "read", keyword, sort: sortMode });
            } catch (error) {
              if (isSortControlHalt(error, signal)) throw error;
              page = null;
            }
          }
          const pageUrl = page?.url || submitted.url || ctx.tab?.url || "";
          observedUrl = pageUrl || observedUrl;
          if (page && isXiaohongshuUrl(pageUrl) && keywordInSearchUrl(pageUrl, keyword)) {
            rememberPage(pageUrl);
            if (sortMode === "general") {
              return pageUrl;
            }
            const { pageUrl: sortedUrl, observedUrl: afterSortUrl } = await selectKeywordSort(keyword, sortMode, pageUrl, visibleNoteIds(page.notes));
            if (sortedUrl) return sortedUrl;
            if (afterSortUrl) {
              observedUrl = afterSortUrl;
              if (keywordInSearchUrl(afterSortUrl, keyword)) rememberPage(afterSortUrl);
            }
          }
        }
      }
      const pageUrl = await navigateKeywordSort(keyword, sortMode, sortMode !== "general", observedUrl);
      if (!pageUrl) {
        await probeNavigationRisk(observedUrl);
        if (!keywordInSearchUrl(ctx.tab?.url, keyword)) {
          const error = new Error("小红书页面已跳转，请检查登录状态或页面访问权限后重试。");
          error.code = "xhs_tab_changed";
          throw error;
        }
        pushWarning(warnings, `未能打开「${keyword}」的「${sortLabel(sortMode)}」排序。`);
      }
      return pageUrl;
    };

    const switchKeywordSort = async (keyword, sortMode) => {
      emit("search", `当前排序多为已采集帖子，自动切换「${sortLabel(sortMode)}」继续发现新帖…`, {
        current: Math.max(1, keywordList.indexOf(keyword) + 1),
        total: keywordList.length,
      });
      let observedUrl = ctx.tab?.url || "";
      if (lastVisibleNoteIds && keywordInSearchUrl(ctx.tab?.url, keyword)) {
        const { pageUrl, shouldNavigate, observedUrl: afterSortUrl } = await selectKeywordSort(keyword, sortMode, ctx.tab.url, lastVisibleNoteIds);
        if (!shouldNavigate) return pageUrl || null;
        if (afterSortUrl) observedUrl = afterSortUrl;
      }
      try {
        const pageUrl = await navigateKeywordSort(keyword, sortMode, true, observedUrl);
        if (pageUrl) return pageUrl;
      } catch (error) {
        if (isSortControlHalt(error, signal)) throw error;
      }
      await probeNavigationRisk(observedUrl);
      pushWarning(warnings, `未能切换「${keyword}」的「${sortLabel(sortMode)}」排序。`);
      return null;
    };

    // Publish-time filter lives in the search page's 筛选/已筛选 popover and is not
    // part of the search URL, so it is re-applied after every sort pass. Handles SPA
    // hydration and async Vue popover mounting via hover-first then click fallback.
    const applyTimeRange = async (keyword, sortMode, expectedUrl) => {
      if (effectiveTimeRange === "all") return expectedUrl;
      const label = TIME_RANGE_LABELS[effectiveTimeRange] || effectiveTimeRange;
      const missWarning = `未能在「${keyword}」搜索页选择「${label}」发布时间筛选，已按不限时间继续采集。`;
      const selectArgs = (extra = {}) => ({
        expectedUrl, keyword, sort: sortMode, action: "select-time-range", timeRange: effectiveTimeRange, ...extra,
      });
      try {
        emit("search", `为「${keyword}」应用发布时间筛选「${label}」…`, {
          current: Math.max(1, keywordList.indexOf(keyword) + 1),
          total: keywordList.length,
        });
        await ctx.sleep(rhythm.nextCardSkimMs());
        let picked = null;
        let beforeIds = [];
        const rememberBefore = (res) => {
          if (!beforeIds.length && Array.isArray(res?.notes) && res.notes.length) {
            beforeIds = visibleNoteIds(res.notes);
          }
        };
        for (let attempt = 0; attempt < TIME_RANGE_HYDRATE_POLLS; attempt += 1) {
          picked = await readSearch(ctx, selectArgs({ filterTriggerMode: "hover", allowHiddenFallback: false }));
          rememberBefore(picked);
          if (picked?.timeRangeSelected === true) break;
          if (picked?.filterPanelTriggered === true) {
            await ctx.sleep(TIME_RANGE_PANEL_OPEN_MS);
            picked = await readSearch(ctx, selectArgs({ filterTriggerMode: "none", allowHiddenFallback: false }));
            rememberBefore(picked);
            if (picked?.timeRangeSelected === true) break;
            picked = await readSearch(ctx, selectArgs({ filterTriggerMode: "click", allowHiddenFallback: false }));
            rememberBefore(picked);
            if (picked?.timeRangeSelected === true) break;
            if (picked?.filterPanelTriggered === true) {
              await ctx.sleep(TIME_RANGE_PANEL_OPEN_MS);
              picked = await readSearch(ctx, selectArgs({ filterTriggerMode: "none", allowHiddenFallback: true }));
              rememberBefore(picked);
            }
            break;
          }
          if (picked?.filterTriggerFound === false && attempt + 1 < TIME_RANGE_HYDRATE_POLLS) {
            await ctx.sleep(READY_POLL_MS);
            continue;
          }
          break;
        }
        if (picked?.timeRangeSelected !== true) {
          pushWarning(warnings, missWarning);
          return expectedUrl;
        }
        if (picked.timeRangeChanged !== false) {
          await ctx.sleep(TIME_RANGE_SETTLE_MS);
          if (beforeIds.length > 0 && picked.timeRangeChanged === true) {
            for (let poll = 0; poll < TIME_RANGE_REFRESH_POLLS; poll += 1) {
              const refreshed = await readSearch(ctx, { expectedUrl, keyword, sort: sortMode, action: "read" });
              if (Array.isArray(refreshed?.notes) && refreshed.notes.length && !sameVisibleNoteIds(beforeIds, visibleNoteIds(refreshed.notes))) {
                if (refreshed.url) picked = { ...picked, url: refreshed.url };
                break;
              }
              if (poll + 1 < TIME_RANGE_REFRESH_POLLS) await ctx.sleep(READY_POLL_MS);
            }
          }
        }
        const nextUrl = String(picked.url || "");
        if (nextUrl && isXiaohongshuUrl(nextUrl) && keywordInSearchUrl(nextUrl, keyword)) {
          rememberPage(nextUrl);
          return nextUrl;
        }
        return expectedUrl;
      } catch (error) {
        if (isSortControlHalt(error, signal)) throw error;
        pushWarning(warnings, missWarning);
        return expectedUrl;
      }
    };

    const openCard = async (card, keyword, target, sortMode) => {
      const noteId = String(card?.noteId || "");
      if (!noteId || details.length >= target) return;
      if (previouslyCollectedIds.has(noteId)) {
        skippedPreviouslyCollectedSet.add(noteId);
        return;
      }
      if (visitedNoteIds.has(noteId)) return;
      visitedNoteIds.add(noteId);
      passOpens += 1;
      await ctx.sleep(rhythm.nextCardSkimMs());
      emit("detail", `读取笔记 ${details.length + 1}/${noteLimit}：${card.title || noteId}`, {
        current: details.length + 1,
        total: noteLimit,
      });
      const clicked = await readSearch(ctx, { action: "click-note", noteId, keyword, sort: sortMode });
      if (!clicked?.clicked) {
        ledgerWrites.push({ noteId, status: "failed", at: Date.now() });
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
        ledgerWrites.push({ noteId, status: "failed", at: Date.now() });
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
        // The visible sample can be shorter than the site's reported count.
        // Re-ranking must not discard a qualified note just because we capped comments.
        commentCount: detail.note.commentCount ?? (typeof detail.note.comments === "number"
          ? detail.note.comments : card.commentCount ?? card.comments),
        comments: detail.comments || [],
      });
      ledgerWrites.push({ noteId, status: "collected", at: Date.now() });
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

    const openCandidates = async (cards, keyword, target, sortMode) => {
      for (const card of cards) {
        if (details.length >= target) break;
        await openCard(card, keyword, target, sortMode);
      }
    };

    const freshCards = (notes) => {
      const fresh = [];
      for (const card of notes || []) {
        const id = String(card?.noteId || "");
        if (!id) continue;
        if (previouslyCollectedIds.has(id)) {
          skippedPreviouslyCollectedSet.add(id);
          continue;
        }
        if (visitedNoteIds.has(id)) continue;
        fresh.push(card);
      }
      return fresh;
    };

    const browseFeed = async ({ keyword, expectedUrl, sortMode, target }) => {
      let latestVisibleNotes = [];
      let consecutiveNoNew = 0;
      for (let round = 0; details.length < target; round += 1) {
        const budget = scrollBudget();
        if (round > budget) break;
        const pageArgs = { expectedUrl, keyword, sort: sortMode };
        const result = round === 0
          ? await pollSearchReady(ctx, pageArgs)
          : await readSearch(ctx, { ...pageArgs, action: "read" });
        if (result?.urlMatches === false) pushWarning(warnings, `页面与预期地址不一致，已跳过：${keyword || expectedUrl}`);
        const added = absorb(result, keyword);
        latestVisibleNotes = Array.isArray(result?.notes) ? result.notes : [];
        if (keyword && keywordInSearchUrl(result?.url, keyword) && isXiaohongshuUrl(result.url)) {
          rememberPage(result.url);
          lastVisibleNoteIds = visibleNoteIds(latestVisibleNotes);
        }
        const visible = freshCards(latestVisibleNotes);
        const scoredCards = visible.map(card => ({ ...card, ...scoreNote(card, scoreCriteriaFor(rules, keywordList)) }));
        for (const card of scoredCards) {
          if (card.excludedByKeyword === true) keywordExcludedNoteIds.add(String(card.noteId));
        }
        const qualifying = scoredCards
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
            maxSelect: Math.max(0, target - details.length),
            excludeKeywords: rules.excludeKeywords,
            maxLeadAgeDays: rules.maxLeadAgeDays,
            ...modelArgs,
          });
          screenedSkippedCount += (screenRes.skippedNotes || []).length;
          pushWarning(warnings, screenRes.warning);
          for (const skipped of screenRes.skippedNotes || []) {
            const id = String(skipped?.noteId || "");
            if (!id) continue;
            if (skipped?.aiScreening?.category === "排除词") keywordExcludedNoteIds.add(id);
            visitedNoteIds.add(id);
            ledgerWrites.push({ noteId: id, status: "skipped", at: Date.now() });
          }
          toOpen = screenRes.selectedNotes || [];
        }
        if (toOpen.length) {
          emit("filter", `本页 ${qualifying.length} 篇通过初筛，准备打开 ${Math.min(toOpen.length, target - details.length)} 篇`, {
            current: details.length,
            total: noteLimit,
          });
        }
        await openCandidates(toOpen, keyword, target, sortMode);
        if (details.length >= target) break;
        if (round >= budget) break;
        if (added > 0) consecutiveNoNew = 0;
        else consecutiveNoNew += 1;
        if (round > 0 && consecutiveNoNew >= 2) break;
        const motion = rhythm.nextFeedScroll();
        await ctx.sleep(motion.pauseMs);
        await readSearch(ctx, { action: "scroll", scrollRatio: motion.scrollRatio, keyword, sort: sortMode, expectedUrl });
        await ctx.sleep(READY_POLL_MS);
        emit("search", `「${keyword || "发现页"}」滚动加载第 ${round + 1}/${budget} 轮`, {
          current: keywordList.indexOf(keyword) + 1,
          total: keywordList.length,
        });
      }
      if (details.length === 0) {
        const unvisited = freshCards(latestVisibleNotes);
        const ranked = filterAndRankNotes(unvisited, scoreCriteriaFor(rules, keywordList));
        if (ranked.fallbackNotes.length) {
          report.summary.fallback = true;
          report.summary.relaxed = true;
          pushWarning(warnings, `${ranked.stats.fallbackReason}，已降级采用 ${ranked.fallbackNotes.length} 篇高赞笔记。`);
          syncQualified();
          await openCandidates(ranked.fallbackNotes, keyword, target, sortMode);
          syncQualified();
        }
      }
    };

    const persistLedger = async () => {
      if (!hasStorage || !ledgerWrites.length) return;
      try {
        await recordXhsNotesToLedger(ledgerWrites, ledgerOptions);
        if (dedup === false || !effectiveSyncBackendDedup || !effectiveAllowBackendWrite) return;
        if (typeof confirmBackendDedupWrite === "function" && await confirmBackendDedupWrite() !== true) return;
        await pushXhsNotesToBackend(ledgerWrites, backendDedupOptions);
      } catch { /* 去重记录失败不中断采集 */ }
    };

    const persistRotation = async () => {
      if (!hasStorage) return;
      try {
        await saveXhsKeywordRotationState(rotationState, ledgerOptions);
      } catch { /* 轮换状态写入失败不中断采集 */ }
    };

    const finalize = async (extra = {}, { persist = true, runAi = true } = {}) => {
      await persistLedger();
      await persistRotation();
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
      // Lead-level counts include detail notes rejected by exclusion words; a
      // note already counted before opening must not be counted twice.
      const openedExcludedOverlap = details
        .filter(entry => keywordExcludedNoteIds.has(String(entry?.noteId || ""))).length;
      const excludedByKeywords = keywordExcludedNoteIds.size
        + Math.max(0, (Number(ranked.summary?.excludedByKeywords) || 0) - openedExcludedOverlap);
      const excludedExpired = Math.max(0, Number(ranked.summary?.excludedExpired) || 0);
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
        skippedPreviouslyCollected: skippedPreviouslyCollectedSet.size,
        backendDedupSynced: Boolean(backendDedupResult?.ok),
        backendDedupSource: backendDedupResult?.source || "none",
        sortsTried: [...sortsTriedSet],
        effectiveSort: lastUsedSort || null,
        excludedByKeywords,
        excludedExpired,
      };
      report.timeRange = effectiveTimeRange;
      report.maxLeadAgeDays = rules.maxLeadAgeDays;
      report.excludeKeywords = [...rules.excludeKeywords];
      if (runAi && useModel !== false && (details.length > 0 || ranked.leads.length > 0)) {
        emit("analyze", "正在用模型按市场获客目标分析笔记与潜在客户…");
        const aiRes = await analyzeXhsLeadsWithModel({
          notesWithDetails: details,
          leads: ranked.leads,
          marketingGoal: goal,
          keywords: keywordList,
          excludeKeywords: rules.excludeKeywords,
          maxLeadAgeDays: rules.maxLeadAgeDays,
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
      if (!details.length && !report.summary.fallback && !report.summary.halted) {
        if (skippedPreviouslyCollectedSet.size > 0) {
          pushWarning(warnings, `本轮跳过了 ${skippedPreviouslyCollectedSet.size} 篇已采集帖子，未发现更多新帖；可换关键词或清空本地去重记录后重试。`);
        } else {
          pushWarning(warnings, "没有符合条件的笔记。");
        }
      }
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
          const exploreSort = isAdaptiveSort(String(sort || "general").trim().toLowerCase()) && String(sort || "").trim().toLowerCase() !== "auto"
            ? String(sort).trim().toLowerCase()
            : "general";
          sortsTriedSet.add(exploreSort);
          lastUsedSort = exploreSort;
          await browseFeed({ keyword: "", expectedUrl: exploreUrl, sortMode: exploreSort, target: noteLimit });
        }
      }
      const requestedRaw = String(sort || "general").trim().toLowerCase();
      const adaptiveSort = isAdaptiveSort(requestedRaw);
      if (keywordList.length > 1 && dedup !== false && hasStorage) {
        const rotated = rotateKeywordsForRun(keywordList, { rotationState });
        if (Array.isArray(rotated?.keywords) && rotated.keywords.length) keywordList = rotated.keywords;
        if (rotated?.setKey) {
          rotationState.setOffsets = { ...(rotationState.setOffsets || {}), [rotated.setKey]: rotated.nextOffset };
        }
      }
      for (let i = 0; i < keywordList.length; i += 1) {
        const keyword = keywordList[i];
        if (details.length >= noteLimit) break;
        if (openedPage) await ctx.sleep(rhythm.nextKeywordSwitchMs());
        openedPage = true;
        const remainingNotes = Math.max(0, noteLimit - details.length);
        const remainingKeywords = Math.max(1, keywordList.length - i);
        const keywordQuota = keywordList.length > 1 ? Math.ceil(remainingNotes / remainingKeywords) : remainingNotes;
        const keywordTarget = Math.min(noteLimit, details.length + keywordQuota);
        emit("search", `搜索关键词「${keyword}」`, { current: i + 1, total: keywordList.length });
        const primarySort = adaptiveSort
          ? (pickNextKeywordSort(keyword, { requestedSort: requestedRaw, rotationState, triedSorts: [] }) || "general")
          : (requestedRaw || "general");
        const triedSorts = [];
        lastVisibleNoteIds = null;
        const runSortedPass = async (sortMode, initial) => {
          if (!sortMode || triedSorts.includes(sortMode)) return 0;
          const expectedUrl = initial
            ? await openKeyword(keyword, sortMode)
            : await switchKeywordSort(keyword, sortMode);
          if (!expectedUrl) return 0;
          triedSorts.push(sortMode);
          sortsTriedSet.add(sortMode);
          lastUsedSort = sortMode;
          passOpens = 0;
          const browseUrl = await applyTimeRange(keyword, sortMode, expectedUrl);
          await browseFeed({ keyword, expectedUrl: browseUrl, sortMode, target: keywordTarget });
          return passOpens;
        };
        const openedCount = await runSortedPass(primarySort, true);
        if (
          adaptiveSort
          && details.length < keywordTarget
          && triedSorts.length < 2
          && (skippedPreviouslyCollectedSet.size > 0 || openedCount === 0)
        ) {
          const fallbackSort = pickNextKeywordSort(keyword, {
            requestedSort: requestedRaw,
            rotationState,
            triedSorts: [primarySort],
          });
          if (fallbackSort) await runSortedPass(fallbackSort, false);
        }
        if (triedSorts.length) {
          const previousRuns = Number(rotationState.keywords?.[keyword]?.runs) || 0;
          rotationState.keywords[keyword] = {
            lastSort: triedSorts[0],
            at: Date.now(),
            runs: previousRuns + 1,
          };
        }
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
        const uploadFn = typeof crm?.uploadFn === "function" ? crm.uploadFn : uploadXhsLeadsToCrm;
        let receipt;
        try {
          const effectiveSettings = crm?.settings ?? (typeof getSettings === "function" ? getSettings() : settings);
          receipt = await uploadFn({
            report,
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
        haltedRiskKind = error.riskSignal?.kind || "";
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
        if (!finalized && ledgerWrites.length) await persistLedger();
        if (!error.partialReport) {
          error.partialReport = finalized
            ? report
            : { ...report, notes: report.notes, leads: extractAndRankLeads(details, rules).leads };
        }
      }
      throw error;
    } finally {
      if (shouldCloseCreatedTab) {
        const closedCount = await closeCreatedTabs(ctx, {
          keepOnRisk: !background,
          riskKind: haltedRiskKind,
        });
        if (closedCount > 0 && report?.summary && typeof report.summary === "object") {
          report.summary.closedCreatedTabs = closedCount;
        }
      }
    }
  });
}
