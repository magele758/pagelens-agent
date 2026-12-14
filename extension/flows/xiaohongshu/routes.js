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

function sameLocation(left, right) {
  try {
    return new URL(left).href === new URL(right).href;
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
  const wantActive = !(allowInactive === true && tab?.active === false);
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
      throw new Error("小红书标签已关闭或切换，请重试。");
    }
    if (current.status !== "loading") {
      if (matchesPage(current, accept)) return current;
      if (current.url && /^https?:/iu.test(current.url) && !current.pendingUrl) {
        throw new Error("小红书页面已跳转，请检查登录状态或页面访问权限后重试。");
      }
    }
    if (Date.now() >= deadline) break;
    await waitWithAbort(signal, TAB_POLL_MS);
  }
  throw new Error("小红书页面加载超时，请检查登录状态或页面访问权限后重试。");
}

// 主页聊天气泡打开独立的 /chat 页面。只从线索 ID 构造，绝不沿用来源页的查询参数。
export function xhsChatUrl({ userId, profileUrl } = {}) {
  const id = String(userId ?? "").trim();
  if (!/^[a-zA-Z0-9]{8,}$/u.test(id)) throw new Error("私信用户 ID 缺失或无效。");
  if (profileUrl) {
    const profile = new URL(profileUrl, XHS_ORIGIN);
    if (!isXiaohongshuUrl(profile.href) || profile.pathname.replace(/\/$/u, "") !== `/user/profile/${id}`) {
      throw new Error("用户主页与私信用户 ID 不一致。");
    }
  }
  return `${XHS_ORIGIN}/chat?openUid=${id}`;
}

// 不导航来源页或其他人的私信页，避免丢失未发送的内容。同一窗口已有目标页时不刷新。
export async function openXhsDraftTab({ tab, href, signal, tabs }) {
  const api = tabApiOf(tabs);
  const windowId = tab?.windowId;
  if (!Number.isInteger(windowId) || !Number.isInteger(tab?.id) || !api?.query) {
    throw new Error("请在目标 Chrome 窗口打开小红书后再预填。");
  }
  signal?.throwIfAborted();
  const candidates = await api.query({ windowId });
  signal?.throwIfAborted();
  if (!candidates.some(t => t.id === tab.id && t.windowId === windowId && t.active && !t.pendingUrl)) {
    throw new Error("来源标签已切换或正在跳转，请重新核对。");
  }
  const matches = candidates.filter(t => t.windowId === windowId && t.url === href && !t.pendingUrl);
  let target = matches.find(t => t.active);
  if (!target && matches.length > 1) throw new Error("有多个目标私信页，请切到需要填写的会话后重试。");
  if (!target && matches.length === 1) {
    target = await api.update(matches[0].id, { active: true });
    if (target?.windowId !== windowId || target?.url !== href || target.pendingUrl || !target.active) {
      throw new Error("目标私信标签已发生变化，请重新核对。");
    }
  }
  return openXhsWorkflowTab({
    tab: target ?? { windowId }, href, accepts: url => url === href, signal, tabs: api,
  });
}
