export const XHS_ORIGIN = "https://www.xiaohongshu.com";
export const XHS_EXPLORE_URL = `${XHS_ORIGIN}/explore`;

const XHS_HOSTS = new Set(["www.xiaohongshu.com", "xiaohongshu.com"]);
const TAB_TIMEOUT_MS = 16000;
const TAB_POLL_MS = 200;

export const XHS_SEARCH_SORTS = Object.freeze({
  general: "general",
  hot: "popularity_descending",
  latest: "time_descending",
});

export const XHS_SEARCH_SORT_OPTIONS = Object.freeze({
  auto: "auto",
  ...XHS_SEARCH_SORTS,
});

export const XHS_SEARCH_SORT_ROTATION = Object.freeze(["general", "latest", "hot"]);

const XHS_VALID_SORTS = new Set(["auto", "general", "hot", "latest"]);

export function isValidXhsSort(value) {
  return XHS_VALID_SORTS.has(value);
}

export const XHS_SEARCH_TIME_RANGES = Object.freeze({
  all: "all",
  day: "day",
  week: "week",
  half_year: "half_year",
});

export const DEFAULT_XHS_TIME_RANGE = XHS_SEARCH_TIME_RANGES.half_year;

const XHS_TIME_RANGE_ALIASES = Object.freeze({
  all: ["all", "any", "不限", ""],
  day: ["day", "1d", "24h", "一天内", "1天内", "24小时内"],
  week: ["week", "7d", "一周内", "7天内", "近7天"],
  half_year: ["half_year", "half-year", "halfYear", "180d", "半年内", "近半年"],
});

const XHS_TIME_RANGE_LOOKUP = (() => {
  const map = new Map();
  for (const [key, aliases] of Object.entries(XHS_TIME_RANGE_ALIASES)) {
    for (const alias of aliases) map.set(String(alias).trim().toLowerCase(), key);
  }
  return map;
})();

function lookupXhsTimeRange(value) {
  if (value == null) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const key = String(value).trim().toLowerCase();
  return XHS_TIME_RANGE_LOOKUP.get(key) || null;
}

export function isValidXhsTimeRange(value) {
  return lookupXhsTimeRange(value) !== null;
}

export function normalizeXhsTimeRange(value, fallback = "all") {
  return lookupXhsTimeRange(value) || lookupXhsTimeRange(fallback) || fallback;
}

export const XHS_FEATURES = Object.freeze({
  "xhs-lead-discovery": {
    id: "xhs-lead-discovery",
    title: "小红书热点话题获客",
    href: XHS_EXPLORE_URL,
  },
});

export function isXiaohongshuUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (!XHS_HOSTS.has(url.hostname)) return false;
    if (url.port) return false;
    if (url.username || url.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function isXiaohongshuSearchUrl(raw) {
  if (!isXiaohongshuUrl(raw)) return false;
  return new URL(raw).pathname.startsWith("/search_result");
}

export function isXiaohongshuNoteUrl(raw) {
  if (!isXiaohongshuUrl(raw)) return false;
  return /^\/(?:explore|discovery\/item|search_result)\/[a-zA-Z0-9]+/u.test(new URL(raw).pathname);
}

export function isXiaohongshuProfileUrl(raw) {
  if (!isXiaohongshuUrl(raw)) return false;
  return /^\/user\/profile\/[a-zA-Z0-9]+/u.test(new URL(raw).pathname);
}

function isAbsoluteUrl(raw) {
  const text = String(raw).trim();
  return /^[a-z][a-z0-9+.-]*:/iu.test(text) || text.startsWith("//");
}

export function extractNoteId(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  if (isAbsoluteUrl(text) && !isXiaohongshuUrl(text)) return null;
  const match = text.match(/\/(?:explore|discovery\/item|search_result)\/([a-zA-Z0-9]+)/u);
  return match ? match[1] : null;
}

export function extractUserId(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  if (isAbsoluteUrl(text) && !isXiaohongshuUrl(text)) return null;
  const match = text.match(/\/user\/profile\/([a-zA-Z0-9]+)/u);
  return match ? match[1] : null;
}

export function buildSearchUrl(keyword, { sort = "general" } = {}) {
  const clean = String(keyword || "").trim().replace(/^#+/u, "");
  const params = new URLSearchParams({
    keyword: clean,
    source: "web_search_result_notes",
    type: "51",
  });
  const requested = sort === "auto" ? "general" : sort;
  const sortCode = XHS_SEARCH_SORTS[requested] || XHS_SEARCH_SORTS.general;
  if (sortCode && sortCode !== "general") params.set("sort", sortCode);
  return `${XHS_ORIGIN}/search_result?${params.toString()}`;
}

export function normalizeNoteUrl(raw, { xsecToken } = {}) {
  const id = extractNoteId(raw);
  if (!id) return null;
  const url = new URL(`${XHS_ORIGIN}/explore/${id}`);
  try {
    const parsed = new URL(raw, XHS_ORIGIN);
    if (isAbsoluteUrl(raw) && !isXiaohongshuUrl(parsed.href)) return null;
    const token = xsecToken || parsed.searchParams.get("xsec_token");
    const source = parsed.searchParams.get("xsec_source") || (token && parsed.pathname.startsWith("/search_result/") ? "pc_search" : "");
    if (token) url.searchParams.set("xsec_token", token);
    if (source) url.searchParams.set("xsec_source", source);
  } catch { /* keep canonical url */ }
  return url.href;
}

export function normalizeUserProfileUrl(rawOrId) {
  if (!rawOrId) return null;
  const str = String(rawOrId).trim();
  if (isAbsoluteUrl(str) && !isXiaohongshuUrl(str)) return null;
  const extracted = extractUserId(str);
  const id = extracted || (/^[a-zA-Z0-9]{8,}$/u.test(str) ? str : null);
  return id ? `${XHS_ORIGIN}/user/profile/${id}` : null;
}

export function waitWithAbort(signal, ms) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function tabApiOf(tabs) {
  return tabs || globalThis.chrome?.tabs || null;
}

function matchesPage(candidate, accepts) {
  if (!candidate || typeof accepts !== "function") return false;
  if (!accepts(candidate.url)) return false;
  if (candidate.pendingUrl && !accepts(candidate.pendingUrl)) return false;
  return true;
}

function onXiaohongshuTab(candidate) {
  return matchesPage(candidate, isXiaohongshuUrl);
}

function normalizeLocationPath(pathname) {
  return String(pathname || "/").replace(/\/+$/u, "") || "/";
}

function sameLocation(left, right) {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.origin === b.origin
      && normalizeLocationPath(a.pathname) === normalizeLocationPath(b.pathname)
      && a.search === b.search
      && a.hash === b.hash;
  } catch {
    return false;
  }
}

export async function openXhsWorkflowTab({
  tab,
  href = XHS_EXPLORE_URL,
  accepts = isXiaohongshuUrl,
  signal,
  tabs,
  navigateIfMatched = false,
  allowInactive = false,
  timeoutMs = TAB_TIMEOUT_MS,
} = {}) {
  signal?.throwIfAborted();
  const accept = typeof accepts === "function" ? accepts : isXiaohongshuUrl;
  if (!isXiaohongshuUrl(href) || !accept(href)) throw new Error("小红书工作流地址无效。");
  const tabApi = tabApiOf(tabs);
  if (!tabApi || typeof tabApi.get !== "function" || typeof tabApi.create !== "function") {
    throw new Error("无法打开小红书标签页。");
  }

  const usable = Number.isInteger(tab?.id) && (tab.active === true || allowInactive === true);
  const wantActive = !(allowInactive === true && (!tab || tab.active === false));
  const matched = usable && matchesPage(tab, accept);
  const reuseInPlace = matched && (!navigateIfMatched || sameLocation(tab.url, href));
  let target;
  if (reuseInPlace) {
    target = tab;
  } else if (usable && onXiaohongshuTab(tab) && typeof tabApi.update === "function") {
    target = await tabApi.update(tab.id, { url: href, active: wantActive });
    if (!Number.isInteger(target?.id)) target = { ...tab, id: tab.id, url: href, active: wantActive, status: "loading" };
  } else {
    target = await tabApi.create({
      url: href,
      active: wantActive,
      ...(Number.isInteger(tab?.windowId) ? { windowId: tab.windowId } : {}),
    });
  }
  if (!Number.isInteger(target?.id)) throw new Error("无法打开小红书标签页。");

  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : TAB_TIMEOUT_MS);
  for (;;) {
    signal?.throwIfAborted();
    const current = await tabApi.get(target.id).catch(() => null);
    signal?.throwIfAborted();
    if (!current || current.id !== target.id || (wantActive && current.active !== true)) {
      const error = new Error("小红书标签已关闭或切换，请重试。");
      error.code = "xhs_tab_changed";
      throw error;
    }
    if (current.status !== "loading") {
      if (matchesPage(current, accept)) return current;
      if (current.url && /^https?:/iu.test(current.url) && !current.pendingUrl) {
        const error = new Error("小红书页面已跳转，请检查登录状态或页面访问权限后重试。");
        error.code = "xhs_tab_changed";
        throw error;
      }
    }
    if (Date.now() >= deadline) break;
    await waitWithAbort(signal, TAB_POLL_MS);
  }
  const timeout = new Error("小红书页面加载超时，请检查登录状态或页面访问权限后重试。");
  timeout.code = "xhs_page_timeout";
  throw timeout;
}
