export const XHS_ORIGIN = "https://www.xiaohongshu.com";
export const XHS_EXPLORE_URL = `${XHS_ORIGIN}/explore`;

export const XHS_SEARCH_SORTS = Object.freeze({
  general: "general",
  hot: "popularity_descending",
  latest: "time_descending",
});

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
    return url.protocol === "https:" && (url.hostname === "www.xiaohongshu.com" || url.hostname === "xiaohongshu.com");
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
  return /^\/(?:explore|discovery\/item)\/[a-zA-Z0-9]+/u.test(new URL(raw).pathname);
}

export function isXiaohongshuProfileUrl(raw) {
  if (!isXiaohongshuUrl(raw)) return false;
  return /^\/user\/profile\/[a-zA-Z0-9]+/u.test(new URL(raw).pathname);
}

export function extractNoteId(raw) {
  if (!raw) return null;
  const match = String(raw).match(/\/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/u);
  return match ? match[1] : null;
}

export function extractUserId(raw) {
  if (!raw) return null;
  const match = String(raw).match(/\/user\/profile\/([a-zA-Z0-9]+)/u);
  return match ? match[1] : null;
}

export function buildSearchUrl(keyword, { sort = "general" } = {}) {
  const clean = String(keyword || "").trim().replace(/^#+/u, "");
  const params = new URLSearchParams({
    keyword: clean,
    source: "web_search_result_notes",
    type: "51",
  });
  const sortCode = XHS_SEARCH_SORTS[sort] || XHS_SEARCH_SORTS.general;
  if (sortCode && sortCode !== "general") params.set("sort", sortCode);
  return `${XHS_ORIGIN}/search_result?${params.toString()}`;
}

export function normalizeNoteUrl(raw, { xsecToken } = {}) {
  const id = extractNoteId(raw);
  if (!id) return null;
  const url = new URL(`${XHS_ORIGIN}/explore/${id}`);
  try {
    const parsed = new URL(raw, XHS_ORIGIN);
    const token = xsecToken || parsed.searchParams.get("xsec_token");
    const source = parsed.searchParams.get("xsec_source");
    if (token) url.searchParams.set("xsec_token", token);
    if (source) url.searchParams.set("xsec_source", source);
  } catch { /* keep canonical url */ }
  return url.href;
}

export function normalizeUserProfileUrl(rawOrId) {
  if (!rawOrId) return null;
  const str = String(rawOrId).trim();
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

export async function openXhsWorkflowTab({ tab, href = XHS_EXPLORE_URL, accepts = isXiaohongshuUrl, signal, tabs = chrome.tabs } = {}) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}
