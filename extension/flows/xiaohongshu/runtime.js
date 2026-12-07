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
  waitWithAbort,
} from "./routes.js";
import {
  DEFAULT_COLLECTION_CRITERIA,
  extractAndRankLeads,
  filterAndRankNotes,
  mergeHotTopics,
  parseKeywordList,
} from "./scoring.js";
import {
  executeXhsOutreachAction,
  inspectXhsPageStatus,
  readXhsNoteDetailAndComments,
  readXhsSearchAndTopics,
} from "./page-extractors.js";
import {
  loadOutreachLedger,
  normalizeOutreachConfig,
  planOutreachBatch,
  recordOutreachAttempt,
  saveOutreachLedger,
} from "./outreach-policy.js";

export const XHS_LAST_REPORT_KEY = "pagelens.xhs.lastReport.v1";

const HUMAN_DELAY_MIN_MS = 1200;
const HUMAN_DELAY_MAX_MS = 2800;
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

// 拟人随机等待：每次翻页/打开笔记之间。
function humanPause(ctx) {
  const unit = Math.min(1, Math.max(0, Number(ctx.random()) || 0));
  return ctx.sleep(Math.round(HUMAN_DELAY_MIN_MS + unit * (HUMAN_DELAY_MAX_MS - HUMAN_DELAY_MIN_MS)));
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

async function pollDetailReady(ctx, args) {
  let last = null;
  let bodyReadyAt = -1;
  for (let i = 0; i < READY_MAX_POLLS; i += 1) {
    last = await readDetail(ctx, { ...args, action: "read" });
    const note = last.note;
    if (last.urlMatches === false) return last;
    if (note && (note.title || note.content)) {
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

function detailUrlOf(note) {
  const raw = String(note?.url || "");
  const normalized = raw ? normalizeNoteUrl(raw) : null;
  if (normalized) return normalized;
  const id = String(note?.noteId || "").trim();
  return id ? `${XHS_ORIGIN}/explore/${id}` : "";
}

export async function runXhsLeadDiscovery({
  tab, keywords, sort = "general", criteria = {}, signal, onProgress, pacer, storage,
  tabs, scripting, requireHost, sleep, random = Math.random,
} = {}) {
  const ctx = makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random });
  return withXhsLock(signal, async () => {
    const rules = { ...DEFAULT_COLLECTION_CRITERIA, ...(criteria && typeof criteria === "object" ? criteria : {}) };
    const maxScrollRounds = clampInt(rules.maxScrollRounds, 0, MAX_SCROLL_ROUNDS, DEFAULT_COLLECTION_CRITERIA.maxScrollRounds);
    let keywordList = parseKeywordList(keywords);
    const report = emptyReport({ keywords: keywordList, sort });
    const warnings = report.warnings;
    const notePool = new Map(); // noteId -> 搜索结果笔记
    const noteKeyword = new Map();
    const topicLists = [];
    const details = [];
    let leadsCount = 0;
    let qualifiedCount = 0;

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

    const finalize = async (extra = {}, { persist = true } = {}) => {
      const extraSummary = extra.summary;
      const rest = { ...extra };
      delete rest.summary;
      Object.assign(report, rest);
      report.hotTopics = mergeHotTopics(...topicLists);
      report.scannedNotes = notePool.size;
      report.qualifiedNotes = qualifiedCount;
      report.keywords = keywordList;
      report.collectedAt = new Date().toISOString();
      const rankCriteria = report.summary.relaxed ? { ...rules, minLikes: 0, minComments: 0 } : rules;
      const ranked = extractAndRankLeads(details, rankCriteria);
      report.leads = ranked.leads;
      report.summary = { ...report.summary, ...ranked.summary, detailedNotes: details.length, ...(extraSummary || {}) };
      if (persist) {
        try {
          await saveLastXhsReport(report, storage);
        } catch (error) {
          warnings.push(`报告未能持久化：${errorMessage(error)}`);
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

    let first = true;
    const scanPage = async ({ keyword, href }) => {
      if (!first) await humanPause(ctx);
      first = false;
      await navigate(ctx, href);
      const args = { expectedUrl: href, keyword, sort };
      let result = await pollSearchReady(ctx, args);
      if (result.urlMatches === false) warnings.push(`页面与预期地址不一致，已跳过：${keyword || href}`);
      if (result.loggedIn === false && !warnings.some(item => item.includes("未检测到登录"))) {
        warnings.push("未检测到小红书登录状态，结果可能受限。");
      }
      const absorb = (data) => {
        topicLists.push(data.hotTopics);
        for (const note of data.notes || []) {
          const id = String(note?.noteId || "");
          if (!id) continue;
          if (!notePool.has(id)) noteKeyword.set(id, keyword);
          const prev = notePool.get(id);
          notePool.set(id, prev ? { ...prev, ...note, url: note.url || prev.url } : note);
        }
      };
      absorb(result);
      for (let round = 1; round <= maxScrollRounds && result.urlMatches !== false; round += 1) {
        await humanPause(ctx);
        const before = notePool.size;
        await readSearch(ctx, { ...args, action: "scroll" });
        await ctx.sleep(READY_POLL_MS);
        result = await readSearch(ctx, { ...args, action: "read" });
        absorb(result);
        emit("search", `「${keyword || "发现页"}」滚动加载第 ${round}/${maxScrollRounds} 轮`);
        if (notePool.size === before) break;
      }
    };

    try {
      if (!keywordList.length) {
        emit("hot-topics", "未指定关键词，读取发现页热点话题…");
        await scanPage({ keyword: "", href: XHS_EXPLORE_URL });
        const auto = mergeHotTopics(...topicLists).slice(0, MAX_AUTO_KEYWORDS).map(item => item.topic);
        if (auto.length) {
          keywordList = auto;
          notePool.clear();
          noteKeyword.clear();
          warnings.push(`未指定关键词，已采用发现页热点话题：${auto.join("、")}`);
        } else {
          warnings.push("未指定关键词且未读取到热点话题，已直接采集当前发现页笔记。");
        }
      }
      for (let i = 0; i < keywordList.length; i += 1) {
        const keyword = keywordList[i];
        emit("search", `搜索关键词「${keyword}」`, { current: i + 1, total: keywordList.length });
        await scanPage({ keyword, href: buildSearchUrl(keyword, { sort }) });
      }
      report.keywords = keywordList;

      const filtered = filterAndRankNotes([...notePool.values()], {
        ...rules,
        keywords: rules.keywords ?? (keywordList.length ? keywordList : undefined),
      });
      let selected = filtered.notes;
      report.summary = { filteredOut: filtered.stats.filteredOut, duplicates: filtered.stats.duplicates, fallback: false, relaxed: false };
      qualifiedCount = filtered.notes.length;
      if (!selected.length && filtered.fallbackNotes.length) {
        selected = filtered.fallbackNotes;
        qualifiedCount = selected.length;
        report.summary.fallback = true;
        report.summary.relaxed = true;
        warnings.push(`${filtered.stats.fallbackReason}，已降级采用 ${selected.length} 篇高赞笔记。`);
      }
      if (!selected.length) warnings.push("没有符合条件的笔记。");
      emit("filter", `共扫描 ${notePool.size} 篇笔记，筛选出 ${selected.length} 篇高质量笔记`);
      report.notes = selected.map(note => ({
        noteId: note.noteId, url: note.url, title: note.title, authorName: note.authorName,
        likes: note.likes, qualityScore: note.qualityScore, relaxed: note.relaxed === true,
      }));

      for (let i = 0; i < selected.length; i += 1) {
        const note = selected[i];
        const url = detailUrlOf(note);
        if (!url) {
          warnings.push(`笔记缺少链接，已跳过：${note.title || note.noteId || "未知"}`);
          continue;
        }
        await humanPause(ctx);
        emit("detail", `读取笔记 ${i + 1}/${selected.length}：${note.title || note.noteId}`, { current: i + 1, total: selected.length });
        await navigate(ctx, url);
        const args = { expectedUrl: url, maxComments: clampInt(rules.maxComments, 1, 200, 40) };
        let detail = await pollDetailReady(ctx, args);
        if (detail.urlMatches === false || !detail.note) {
          warnings.push(`笔记详情未能读取，已跳过：${note.title || note.noteId}`);
          continue;
        }
        const total = Number(detail.note.comments) || 0;
        if (total > (detail.comments || []).length || (detail.commentsPending && !(detail.comments || []).length)) {
          await humanPause(ctx);
          const more = await readDetail(ctx, { ...args, action: "load-more-comments" });
          if (more.note && (more.comments || []).length >= (detail.comments || []).length) detail = more;
        }
        details.push({
          ...note,
          url,
          matchedTopic: noteKeyword.get(String(note.noteId)) || "",
          note: {
            ...detail.note,
            url: /xsec_token=/u.test(String(detail.note.url || "")) ? detail.note.url : url,
          },
          comments: detail.comments || [],
        });
        topicLists.push(detail.hotTopics);
        leadsCount = extractAndRankLeads(details, report.summary.relaxed ? { ...rules, minLikes: 0, minComments: 0 } : rules).leads.length;
        emit("leads", `已识别 ${leadsCount} 位潜在用户`, { current: i + 1, total: selected.length });
      }
      await finalize();
      emit("done", `采集完成：${report.qualifiedNotes} 篇高质量笔记，${report.leads.length} 位潜在用户`);
      return report;
    } catch (error) {
      if (error instanceof XhsHalt) {
        warnings.push(error.message);
        const hasProgress = notePool.size > 0 || details.length > 0;
        await finalize(
          { ok: false, riskSignal: error.riskSignal, error: error.message, summary: { halted: true } },
          { persist: hasProgress },
        );
        emit("halted", error.message);
        return report;
      }
      if (error && typeof error === "object" && (error.name === "AbortError" || signal?.aborted)) {
        error.partialReport = { ...report, notes: report.notes, leads: extractAndRankLeads(details, rules).leads };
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

export async function runXhsOutreach({
  tab, leads = [], config = {}, confirmLiveSend = false, signal, onProgress, pacer, storage,
  tabs, scripting, requireHost, sleep, random = Math.random, now = () => Date.now(),
} = {}) {
  const normalized = normalizeOutreachConfig(config);
  const dryRun = !normalized.realSendEnabled || normalized.executionMode === "dry_run";
  if (!dryRun && confirmLiveSend !== true) {
    throw new Error("真实触达已开启但缺少二次确认（confirmLiveSend），已拒绝执行以防误发送。");
  }
  signal?.throwIfAborted();
  const emit = (payload) => {
    try { onProgress?.(payload); } catch { /* ignore */ }
  };
  const ledger = await loadOutreachLedger(storage);
  const plan = planOutreachBatch({ leads, config: normalized, ledger, now: now(), random });

  const receipt = {
    ok: true,
    platform: "xiaohongshu",
    mode: dryRun ? "dry_run" : normalized.executionMode,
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

  const ctx = makeContext({ tab, signal, pacer, tabs, scripting, requireHost, sleep, random });
  return withXhsLock(signal, async () => {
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
        if (!target) {
          failures += 1;
          receipt.results.push(baseResult(item, { status: "failed", error: "缺少可打开的目标页面链接。" }));
          continue;
        }
        emit({ stage: "outreach", message: `触达 ${done + 1}/${scheduled.length}：${item.lead?.nickname || item.userId}`, current: done + 1, total: scheduled.length });
        await navigate(ctx, target);
        const status = await guarded(ctx, () => runInTab(ctx, inspectXhsPageStatus, { expectedUrl: target }));
        if (status.riskSignal) await haltOn(ctx, status.riskSignal);
        const excerpt = item.lead?.role === "commenter"
          ? String(item.lead?.commentExcerpt || "").replace(/[….]+$/u, "").slice(0, 30)
          : "";
        const result = await guarded(ctx, () => runInTab(ctx, executeXhsOutreachAction, {
          expectedUrl: target,
          channel,
          mode: actionMode,
          message: item.message,
          targetNickname: channel === "comment_reply" && item.lead?.role === "commenter" ? String(item.lead?.nickname || "") : "",
          targetCommentText: excerpt,
        }));
        if (result.riskSignal) await haltOn(ctx, result.riskSignal);
        done += 1;
        if (result.ok && (actionMode === "prefill_only" ? result.prefilled : result.sent)) {
          failures = 0;
          const sent = actionMode === "send" && result.sent === true;
          if (sent) {
            workingLedger = recordOutreachAttempt(workingLedger, {
              userId: item.userId,
              channel,
              mode: "live_send",
              status: "sent",
              text: item.message,
              at: now(),
              templateIndex: item.templateIndex,
              noteId: item.lead?.sourceNoteId || null,
            });
            await saveOutreachLedger(workingLedger, storage);
          }
          receipt.results.push(baseResult(item, { status: sent ? "sent" : "prefilled", url: target, warnings: result.warnings || [] }));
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
    emit({ stage: receipt.riskSignal ? "halted" : "done", message: receipt.riskSignal ? receipt.warnings.at(-1) : `触达完成：成功 ${receipt.summary.sent + receipt.summary.prefilled} 条`, current: done, total: scheduled.length });
    return receipt;
  });
}
