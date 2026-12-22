// Exported functions are passed to chrome.scripting.executeScript({ func, args }).
// Each function is fully self-contained: no module helpers, no imports, no outer bindings.

export function inspectXhsPageStatus({ expectedUrl } = {}) {
  if (typeof document === "undefined" || !document.querySelector) {
    return { ok: false, error: "当前没有可读取的文档", url: "", expectedUrl: String(expectedUrl || ""), urlMatches: false, pageType: "other", loggedIn: false, loginButtonVisible: false, hotTopics: [], riskSignal: null, warnings: [] };
  }
  const view = document.defaultView;
  const isVisible = (el) => {
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
      if (node.closest && node.closest("script, style, noscript")) return false;
      const style = view?.getComputedStyle?.(node);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      node = node.parentElement;
    }
    return Boolean(el && el.nodeType === 1);
  };
  const ownText = (el) => {
    let out = "";
    for (const node of el?.childNodes || []) if (node.nodeType === 3) out += node.nodeValue || "";
    return out.replace(/\s+/g, " ").trim();
  };
  const detectRisk = () => {
    const gateNodes = [...document.querySelectorAll(".toast, .red-toast, [role='alert'], [role='dialog'], .login-container, .login-modal, .login-modal-container, .captcha-container, .captcha-modal, .verify, .mask, .risk-tip")].filter(isVisible);
    const shortTexts = [...document.querySelectorAll("body *")]
      .filter(el => isVisible(el) && !el.closest(".note-item, .comment-item, .parent-comment, #detail-title, #detail-desc, .note-content, .like-wrapper, .collect-wrapper, .chat-wrapper"))
      .map(ownText)
      .filter(text => text && text.length <= 48);
    const gateBlob = gateNodes.map(el => (el.textContent || "").replace(/\s+/g, " ").trim()).join("\n");
    const blob = `${shortTexts.join("\n")}\n${gateBlob}`;
    const captchaNode = [...document.querySelectorAll("iframe, .captcha-container, .captcha-modal, #captcha, [class*='captcha']")].find(el => {
      if (el.tagName === "IFRAME") return /captcha/i.test(el.getAttribute("src") || "");
      return isVisible(el);
    });
    const loginNode = [...document.querySelectorAll(".login-container, .login-modal, .login-modal-container")].find(isVisible);
    const currentHref = String(view?.location?.href || "");
    const titleText = String(document.title || "");
    if (captchaNode || /\/website-login\/(?:captcha|error)\b|[?&]error_code=(?:30001[1235]|-104)\b/iu.test(currentHref) || /滑动验证|安全验证|安全限制|当前网络存在风险|请切换可靠网络|访问异常|人机验证|人机校验|请完成验证|拖动滑块|请输入验证码/u.test(`${titleText}\n${blob}`)) {
      return { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码、滑块或安全限制拦截" };
    }
    if (loginNode || /扫码登录|登录后查看搜索结果|登录后推荐更多|登录后查看更多/u.test(blob)) {
      return { kind: "login", code: "XHS_LOGIN_REQUIRED", reason: "出现登录墙或扫码登录拦截" };
    }
    if (/操作频繁|暂不接收消息|发送失败|访问过于频繁|请求过于频繁|访问频次异常|Too Many Requests|HTTP[\s:/-]*429|429\s+Too\s+Many|status[\s:=]*429|错误码[\s:：]*429|状态码[\s:：]*429/iu.test(blob)) {
      return { kind: "throttle", code: "XHS_THROTTLE", reason: "出现访问频繁、限流或发送失败提示" };
    }
    return null;
  };
  const pageUrl = () => String(view?.location?.href || "");
  const samePage = (expected, current) => {
    if (!expected) return true;
    try {
      const target = new URL(String(expected), current);
      const actual = new URL(current);
      if (target.origin !== actual.origin) return false;
      const pathOf = (url) => url.pathname.replace(/\/+$/u, "") || "/";
      if (pathOf(target) === pathOf(actual)) {
        const left = target.searchParams.get("keyword");
        const right = actual.searchParams.get("keyword");
        if (left && right && left !== right) return false;
        return true;
      }
      const noteId = (url) => (url.pathname.match(/\/(?:explore|discovery\/item|search_result)\/([A-Za-z0-9]{4,})/u) || [])[1] || "";
      const id = noteId(target);
      return Boolean(id && id === noteId(actual));
    } catch {
      return false;
    }
  };
  const pageTypeOf = (href) => {
    let path = "/";
    try { path = new URL(href, "https://www.xiaohongshu.com").pathname || "/"; } catch { path = "/"; }
    const detailOpen = Boolean(document.querySelector("#detail-title, #detail-desc, #noteContainer, .note-container"));
    if (/^\/user\/profile\/[A-Za-z0-9]+/u.test(path)) return "profile";
    if (/^\/(?:explore|discovery\/item|search_result)\/[A-Za-z0-9]{4,}/u.test(path) || detailOpen) return "note";
    if (path.startsWith("/search_result")) return "search";
    if (path === "/" || path === "/explore" || path === "/explore/") return "explore";
    return "other";
  };
  const decodeTopic = (raw) => {
    let text = String(raw || "");
    for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/u.test(text); i += 1) {
      try {
        const next = decodeURIComponent(text);
        if (next === text) break;
        text = next;
      } catch {
        break;
      }
    }
    return text;
  };
  const normalizeTopic = (raw) => {
    const text = decodeTopic(raw).replace(/\s+/g, " ").trim().replace(/^#+/u, "").replace(/#+$/u, "").trim();
    if (!text || text.length > 24) return "";
    if (/^(登录|发送|综合|最热|最新|发现|全部|默认|发布|通知|我|首页|消息|直播|RED|点点|点点ai|营业执照|自营经营者信息|创作中心|业务合作|关于我们|下载App|隐私政策|用户协议|更多|设置)$/iu.test(text)) return "";
    if (/ICP备|公网安备|网信算备|许可证|资格证书|平台备字|举报|违法不良|营业执照|经营者信息|400\d{7}|[：:]/u.test(text)) return "";
    if (/^[\d.+＋+万千亿wWkK]+$/u.test(text)) return "";
    return text;
  };
  const collectTopics = () => {
    const found = [];
    const push = (raw, source) => {
      const topic = normalizeTopic(raw);
      if (topic) found.push({ topic, source });
    };
    const noiseContainer = ".comment-item, .comments-container, .side-bar, .sidebar, aside, footer, .bottom-footer, .icp, .icp-text, .beian, .information-wrapper, .more-popover, .dropdown, .popover, .side-bar-wrapper";
    const groups = [
      ["#channel-container .channel, .channel-container .channel, .content-container .channel, .feeds-page .channel, [class*='channel-scroll'] .channel, [class*='channel-container'] .channel, [id^='homefeed.'], .channel-list .channel, .channel-list a, a.channel", "channel"],
      [".hot-tag, .trending a, .trending-item, .trending li", "trending"],
      [".search-suggest a, .search-suggest span, .sug-item, .related-search a, .related-search span, .topic-chip, .tag-chip", "suggestion"],
    ];
    for (const [selector, source] of groups) {
      for (const el of document.querySelectorAll(selector)) {
        if (!isVisible(el) || el.closest(noiseContainer) || el.children.length > 2) continue;
        const href = String(el.getAttribute("href") || el.closest("a")?.getAttribute("href") || "");
        if (/beian\.miit|12377\.cn|shjbzx|\/notification|\/creator/iu.test(href)) continue;
        if (/homefeed_recommend/iu.test(href) && el.closest(".link-wrapper")) continue;
        const labelNode = el.querySelector?.(".channel-content, .channel-name");
        const rawLabel = (labelNode ? labelNode.textContent : el.textContent) || "";
        const cleanedLabel = rawLabel.replace(/为你推荐更多精彩/gu, "").trim();
        push(cleanedLabel, source);
      }
    }
    for (const el of document.querySelectorAll(".title, a.title, #detail-title, .footer .title")) {
      if (el.closest(".comment-item, .comments-container")) continue;
      for (const match of String(el.textContent || "").matchAll(/#([^\s#]{1,40})#?/gu)) push(match[1], "hashtag");
    }
    const map = new Map();
    for (const item of found) {
      const key = item.topic.toLowerCase();
      const prev = map.get(key);
      if (!prev) map.set(key, { topic: item.topic, count: 1, source: item.source });
      else {
        prev.count += 1;
        if (!prev.source.split(" · ").includes(item.source)) prev.source = `${prev.source} · ${item.source}`;
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic, "zh"));
  };
  const profile = [
    "header a[href*='/user/profile/']",
    ".header a[href*='/user/profile/']",
    ".header-container a[href*='/user/profile/']",
    ".side-bar a[href*='/user/profile/']",
    ".nav a[href*='/user/profile/']",
    ".top-bar a[href*='/user/profile/']",
    "a.user[href*='/user/profile/']",
  ].flatMap(selector => [...document.querySelectorAll(selector)]).find(isVisible) || null;
  const loginButton = [...document.querySelectorAll("header button, header a, .header button, .header a, .header-container button, .header-container a, .side-bar button, .side-bar a, .login-btn, .login-container button, .login-modal button")].find(el => isVisible(el) && /^(登录|登录\/注册|登录注册)$/u.test((el.textContent || "").replace(/\s+/g, "")));
  const url = pageUrl();
  const urlMatches = samePage(expectedUrl, url);
  const riskSignal = detectRisk();
  const warnings = [];
  if (!urlMatches) warnings.push("当前页面与预期地址不一致");
  if (riskSignal) warnings.push(riskSignal.reason);
  return {
    ok: Boolean(urlMatches && !riskSignal),
    error: !urlMatches ? "当前页面与预期地址不一致" : riskSignal ? riskSignal.reason : "",
    url,
    expectedUrl: String(expectedUrl || ""),
    urlMatches,
    pageType: pageTypeOf(url),
    loggedIn: Boolean(profile) && !loginButton,
    loginButtonVisible: Boolean(loginButton),
    hotTopics: collectTopics(),
    riskSignal,
    warnings,
  };
}

export function readXhsSearchAndTopics({
  expectedUrl,
  action = "read",
  keyword = "",
  sort = "general",
  noteId = "",
  scrollRatio = 0.8,
  timeRange = "all",
  filterTriggerMode = "auto",
  allowHiddenFallback = true,
} = {}) {
  const appliedScrollRatio = (() => {
    const value = Number(scrollRatio);
    const ratio = Number.isFinite(value) ? value : 0.8;
    return Math.min(1.2, Math.max(0.25, ratio));
  })();
  const requestedTimeRange = (() => {
    const aliases = {
      all: ["all", "any", "不限", ""],
      day: ["day", "1d", "24h", "一天内", "1天内", "24小时内"],
      week: ["week", "7d", "一周内", "7天内", "近7天"],
      half_year: ["half_year", "half-year", "halfyear", "180d", "半年内", "近半年"],
    };
    const key = String(timeRange ?? "").trim().toLowerCase();
    for (const [range, list] of Object.entries(aliases)) if (list.includes(key)) return range;
    return "all";
  })();
  if (typeof document === "undefined" || !document.querySelector) {
    return { ok: false, error: "当前没有可读取的文档", url: "", expectedUrl: String(expectedUrl || ""), action, keyword: String(keyword || ""), sort: String(sort || "general"), noteId: String(noteId || ""), scrollRatio: appliedScrollRatio, scrollY: 0, pageType: "other", loggedIn: false, riskSignal: null, scrolled: false, sortSelected: false, sortChanged: false, sortLabel: "", timeRange: requestedTimeRange, timeRangeSelected: false, timeRangeChanged: false, timeRangeLabel: "", filterTriggerFound: false, filterPanelTriggered: false, searchSubmitted: false, searchInputFound: false, clicked: false, clickedNoteId: "", modalOpen: false, notes: [], hotTopics: [], warnings: [] };
  }
  const view = document.defaultView;
  const isVisible = (el) => {
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
      if (node.closest && node.closest("script, style, noscript")) return false;
      const style = view?.getComputedStyle?.(node);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      node = node.parentElement;
    }
    return Boolean(el && el.nodeType === 1);
  };
  const ownText = (el) => {
    let out = "";
    for (const node of el?.childNodes || []) if (node.nodeType === 3) out += node.nodeValue || "";
    return out.replace(/\s+/g, " ").trim();
  };
  const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
  const detectRisk = () => {
    const gateNodes = [...document.querySelectorAll(".toast, .red-toast, [role='alert'], [role='dialog'], .login-container, .login-modal, .login-modal-container, .captcha-container, .captcha-modal, .verify, .mask, .risk-tip")].filter(isVisible);
    const shortTexts = [...document.querySelectorAll("body *")]
      .filter(el => isVisible(el) && !el.closest(".note-item, .comment-item, .parent-comment, #detail-title, #detail-desc, .note-content, .like-wrapper, .collect-wrapper, .chat-wrapper"))
      .map(ownText)
      .filter(text => text && text.length <= 48);
    const gateBlob = gateNodes.map(el => (el.textContent || "").replace(/\s+/g, " ").trim()).join("\n");
    const blob = `${shortTexts.join("\n")}\n${gateBlob}`;
    const captchaNode = [...document.querySelectorAll("iframe, .captcha-container, .captcha-modal, #captcha, [class*='captcha']")].find(el => {
      if (el.tagName === "IFRAME") return /captcha/i.test(el.getAttribute("src") || "");
      return isVisible(el);
    });
    const loginNode = [...document.querySelectorAll(".login-container, .login-modal, .login-modal-container")].find(isVisible);
    const currentHref = String(view?.location?.href || "");
    const titleText = String(document.title || "");
    if (captchaNode || /\/website-login\/(?:captcha|error)\b|[?&]error_code=(?:30001[1235]|-104)\b/iu.test(currentHref) || /滑动验证|安全验证|安全限制|当前网络存在风险|请切换可靠网络|访问异常|人机验证|人机校验|请完成验证|拖动滑块|请输入验证码/u.test(`${titleText}\n${blob}`)) {
      return { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码、滑块或安全限制拦截" };
    }
    if (loginNode || /扫码登录|登录后查看搜索结果|登录后推荐更多|登录后查看更多/u.test(blob)) {
      return { kind: "login", code: "XHS_LOGIN_REQUIRED", reason: "出现登录墙或扫码登录拦截" };
    }
    if (/操作频繁|暂不接收消息|发送失败|访问过于频繁|请求过于频繁|访问频次异常|Too Many Requests|HTTP[\s:/-]*429|429\s+Too\s+Many|status[\s:=]*429|错误码[\s:：]*429|状态码[\s:：]*429/iu.test(blob)) {
      return { kind: "throttle", code: "XHS_THROTTLE", reason: "出现访问频繁、限流或发送失败提示" };
    }
    return null;
  };
  const parseCount = (raw) => {
    if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
    const compact = String(raw ?? "").trim().replace(/,/g, "").replace(/\s+/g, "").replace(/[＋+]+$/u, "");
    const match = compact.match(/(\d+(?:\.\d+)?)(亿|万|千|[wWkK])?/u);
    if (!match) return 0;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return 0;
    const unit = (match[2] || "").toLowerCase();
    const scale = match[2] === "亿" ? 1e8 : match[2] === "万" || unit === "w" ? 1e4 : match[2] === "千" || unit === "k" ? 1e3 : 1;
    return Math.round(value * scale);
  };
  const pageUrl = () => String(view?.location?.href || "");
  const absoluteUrl = (href) => {
    try { return new URL(href, pageUrl()).href; } catch { return String(href || ""); }
  };
  const noteIdFromHref = (href) => (String(href || "").match(/\/(?:explore|discovery\/item|search_result)\/([A-Za-z0-9]{4,})/u) || [])[1] || "";
  const userIdFromHref = (href) => (String(href || "").match(/\/user\/profile\/([A-Za-z0-9]+)/u) || [])[1] || "";
  const samePage = (expected, current) => {
    if (!expected) return true;
    try {
      const target = new URL(String(expected), current);
      const actual = new URL(current);
      if (target.origin !== actual.origin) return false;
      const pathOf = (url) => url.pathname.replace(/\/+$/u, "") || "/";
      if (pathOf(target) === pathOf(actual)) {
        const left = target.searchParams.get("keyword");
        const right = actual.searchParams.get("keyword");
        if (left && right && left !== right) return false;
        return true;
      }
      const id = noteIdFromHref(target.href);
      return Boolean(id && id === noteIdFromHref(actual.href));
    } catch {
      return false;
    }
  };
  const pageTypeOf = (href) => {
    let path = "/";
    try { path = new URL(href, "https://www.xiaohongshu.com").pathname || "/"; } catch { path = "/"; }
    const detailOpen = Boolean(document.querySelector("#detail-title, #detail-desc, #noteContainer, .note-container"));
    if (/^\/user\/profile\/[A-Za-z0-9]+/u.test(path)) return "profile";
    if (/^\/(?:explore|discovery\/item|search_result)\/[A-Za-z0-9]{4,}/u.test(path) || detailOpen) return "note";
    if (path.startsWith("/search_result")) return "search";
    if (path === "/" || path === "/explore" || path === "/explore/") return "explore";
    return "other";
  };
  const decodeTopic = (raw) => {
    let text = String(raw || "");
    for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/u.test(text); i += 1) {
      try {
        const next = decodeURIComponent(text);
        if (next === text) break;
        text = next;
      } catch {
        break;
      }
    }
    return text;
  };
  const normalizeTopic = (raw) => {
    const text = decodeTopic(raw).replace(/\s+/g, " ").trim().replace(/^#+/u, "").replace(/#+$/u, "").trim();
    if (!text || text.length > 24) return "";
    if (/^(登录|发送|综合|最热|最新|发现|全部|默认|发布|通知|我|首页|消息|直播|RED|点点|点点ai|营业执照|自营经营者信息|创作中心|业务合作|关于我们|下载App|隐私政策|用户协议|更多|设置)$/iu.test(text)) return "";
    if (/ICP备|公网安备|网信算备|许可证|资格证书|平台备字|举报|违法不良|营业执照|经营者信息|400\d{7}|[：:]/u.test(text)) return "";
    if (/^[\d.+＋+万千亿wWkK]+$/u.test(text)) return "";
    return text;
  };
  const collectTopics = () => {
    const found = [];
    const push = (raw, source) => {
      const topic = normalizeTopic(raw);
      if (topic) found.push({ topic, source });
    };
    const noiseContainer = ".comment-item, .comments-container, .side-bar, .sidebar, aside, footer, .bottom-footer, .icp, .icp-text, .beian, .information-wrapper, .more-popover, .dropdown, .popover, .side-bar-wrapper";
    const groups = [
      ["#channel-container .channel, .channel-container .channel, .content-container .channel, .feeds-page .channel, [class*='channel-scroll'] .channel, [class*='channel-container'] .channel, [id^='homefeed.'], .channel-list .channel, .channel-list a, a.channel", "channel"],
      [".hot-tag, .trending a, .trending-item, .trending li", "trending"],
      [".search-suggest a, .search-suggest span, .sug-item, .related-search a, .related-search span, .topic-chip, .tag-chip", "suggestion"],
    ];
    for (const [selector, source] of groups) {
      for (const el of document.querySelectorAll(selector)) {
        if (!isVisible(el) || el.closest(noiseContainer) || el.children.length > 2) continue;
        const href = String(el.getAttribute("href") || el.closest("a")?.getAttribute("href") || "");
        if (/beian\.miit|12377\.cn|shjbzx|\/notification|\/creator/iu.test(href)) continue;
        if (/homefeed_recommend/iu.test(href) && el.closest(".link-wrapper")) continue;
        const labelNode = el.querySelector?.(".channel-content, .channel-name");
        const rawLabel = (labelNode ? labelNode.textContent : el.textContent) || "";
        const cleanedLabel = rawLabel.replace(/为你推荐更多精彩/gu, "").trim();
        push(cleanedLabel, source);
      }
    }
    for (const el of document.querySelectorAll(".title, a.title, #detail-title, .footer .title")) {
      if (el.closest(".comment-item, .comments-container")) continue;
      for (const match of String(el.textContent || "").matchAll(/#([^\s#]{1,40})#?/gu)) push(match[1], "hashtag");
    }
    const map = new Map();
    for (const item of found) {
      const key = item.topic.toLowerCase();
      const prev = map.get(key);
      if (!prev) map.set(key, { topic: item.topic, count: 1, source: item.source });
      else {
        prev.count += 1;
        if (!prev.source.split(" · ").includes(item.source)) prev.source = `${prev.source} · ${item.source}`;
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic, "zh"));
  };
  const profile = [
    "header a[href*='/user/profile/']", ".header a[href*='/user/profile/']", ".header-container a[href*='/user/profile/']",
    ".side-bar a[href*='/user/profile/']", ".nav a[href*='/user/profile/']", "a.user[href*='/user/profile/']",
  ].flatMap(selector => [...document.querySelectorAll(selector)]).find(isVisible) || null;
  const loginButton = [...document.querySelectorAll("header button, .header button, .side-bar button, .login-btn")].find(el => isVisible(el) && /^(登录|登录\/注册|登录注册)$/u.test((el.textContent || "").replace(/\s+/g, "")));
  const warnings = [];
  const riskSignal = detectRisk();
  let scrolled = false;
  let sortSelected = false;
  let sortChanged = false;
  let sortLabel = "";
  let timeRangeSelected = false;
  let timeRangeChanged = false;
  let timeRangeLabel = "";
  let filterTriggerFound = false;
  let filterPanelTriggered = false;
  let searchSubmitted = false;
  let searchInputFound = false;
  let clicked = false;
  let clickedNoteId = "";
  if (!riskSignal && action === "scroll") {
    const delta = Math.round(appliedScrollRatio * (view?.innerHeight || 800));
    try {
      if (typeof view?.scrollBy === "function") view.scrollBy({ top: delta, left: 0, behavior: "smooth" });
      else throw new Error("no-scrollBy");
    } catch {
      const root = document.scrollingElement || document.documentElement;
      if (root) root.scrollTop = Number(root.scrollTop || 0) + delta;
    }
    const feeds = document.querySelector(".feeds-container, .note-list, main");
    if (feeds && feeds !== document.body && feeds !== document.documentElement) {
      const base = Number(feeds.clientHeight) || (view?.innerHeight || 800);
      feeds.scrollTop = Number(feeds.scrollTop || 0) + Math.round(base * appliedScrollRatio);
    }
    scrolled = true;
  }
  if (!riskSignal && action === "select-sort") {
    const generalAliases = ["general", "综合", "综合排序", "综合推荐"];
    const hotAliases = ["hot", "popularity_descending", "最热", "最多点赞", "最热门"];
    const latestAliases = ["latest", "time_descending", "最新", "最新发布"];
    const groups = {
      auto: generalAliases,
      general: generalAliases,
      hot: hotAliases,
      latest: latestAliases,
      popularity_descending: hotAliases,
      time_descending: latestAliases,
    };
    const aliases = groups[sort] || [String(sort || "")];
    const wanted = new Set(aliases.filter(Boolean));
    const compact = (value) => String(value || "").replace(/\s+/g, "");
    const isFilterTrigger = (el) => /^(?:已)?筛选$/u.test(compact(textOf(el))) || /^(?:已)?筛选$/u.test(compact(el.getAttribute?.("aria-label")));
    const matchesWanted = (el) => {
      const data = el.getAttribute("data-sort") || "";
      const label = compact(textOf(el));
      return (data && wanted.has(data)) || wanted.has(label);
    };
    const isDisabledSort = (el) => el?.disabled === true || el?.getAttribute?.("aria-disabled") === "true";
    const isActiveSortEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true") return true;
      const current = el.getAttribute("aria-current");
      if (current && current !== "false") return true;
      if (el.getAttribute("data-active") === "true") return true;
      const classes = typeof el.className === "string" ? el.className.split(/\s+/u) : [...(el.classList || [])];
      return classes.includes("active") || classes.includes("selected") || classes.includes("current");
    };
    const urlSortOf = (href) => {
      try { return new URL(String(href || ""), "https://www.xiaohongshu.com").searchParams.get("sort") || "general"; }
      catch { return "general"; }
    };
    const urlMatchesSort = (href) => {
      const sortParam = urlSortOf(href);
      if (wanted.has("time_descending")) return sortParam === "time_descending";
      if (wanted.has("popularity_descending")) return sortParam === "popularity_descending";
      if (wanted.has("general")) return sortParam === "general";
      return sortParam !== "general" && wanted.has(sortParam);
    };
    const nodes = [...document.querySelectorAll("[data-sort], .filter button, .filter a, .filter li, .filter span, .filters button, .filters li, .sort-bar button, .sort-bar li, button, [role='tab']")];
    const inFilter = nodes.filter(el => el.closest(".filter, .filters, .sort-bar, .search-filter, [class*='filter'], [class*='sort']"));
    const visibleWanted = (el) => isVisible(el) && !isDisabledSort(el) && !isFilterTrigger(el) && matchesWanted(el);
    const visiblePills = nodes.filter(el => el.matches?.("[data-sort], button, [role='tab']"));
    const target = inFilter.find(visibleWanted) || visiblePills.find(visibleWanted);
    if (target) {
      const beforeUrl = pageUrl();
      const wasActive = isActiveSortEl(target);
      target.click();
      const afterUrl = pageUrl();
      const nowActive = isActiveSortEl(target);
      sortSelected = true;
      sortChanged = Boolean((urlMatchesSort(afterUrl) && urlSortOf(afterUrl) !== urlSortOf(beforeUrl)) || (!wasActive && nowActive));
      sortLabel = textOf(target) || target.getAttribute("data-sort") || "";
    } else {
      const hint = aliases.find(item => /[\u4e00-\u9fff]/u.test(item)) || aliases[aliases.length - 1] || sort;
      warnings.push(`未找到排序控件「${hint}」`);
    }
  }
  if (!riskSignal && action === "select-time-range") {
    const labelsByRange = {
      all: ["不限"],
      day: ["一天内", "1天内", "24小时内"],
      week: ["一周内", "7天内", "近7天"],
      half_year: ["半年内", "近半年"],
    };
    const wanted = new Set(labelsByRange[requestedTimeRange] || labelsByRange.all);
    const rangeAnchors = new Set([...labelsByRange.day, ...labelsByRange.week, ...labelsByRange.half_year]);
    const compact = (value) => String(value || "").replace(/\s+/g, "");
    const noise = ".note-item, .comment-item, .parent-comment, .comments-container, #detail-desc, .note-content, header, .header, .side-bar";
    const isFilterTriggerText = (value) => /^(?:已)?筛选$/u.test(compact(value));
    const isDisabledOption = (el) => el?.disabled === true || el?.getAttribute?.("aria-disabled") === "true";
    const isActiveClass = (cls) => {
      const token = String(cls || "").trim();
      if (!token || /^(?:in|un|non|not)[-_]?(?:active|selected|checked)$/iu.test(token)) return false;
      return /^(?:active|selected|checked|is-active|is-selected|is-checked)$/iu.test(token)
        || /[-_](?:active|selected|checked)$/iu.test(token);
    };
    const isActiveOption = (el) => {
      const label = compact(textOf(el));
      for (let node = el; node && node.nodeType === 1 && node !== document.body; node = node.parentElement) {
        if (node !== el && compact(textOf(node)) !== label) break;
        if (node.getAttribute("aria-selected") === "true" || node.getAttribute("aria-checked") === "true" || node.getAttribute("aria-pressed") === "true") return true;
        if (node.getAttribute("data-active") === "true") return true;
        const classes = typeof node.className === "string" ? node.className.split(/\s+/u) : [...(node.classList || [])];
        if (classes.some(isActiveClass)) return true;
      }
      return false;
    };
    const optionNodes = (root, labels, requireVisible) => {
      const found = [...root.querySelectorAll("button, a, li, span, div, label, [role='option'], [role='radio'], [role='tab']")]
        .filter(el => labels.has(compact(textOf(el))) && !el.closest(noise) && !el.querySelector(noise) && (!requireVisible || isVisible(el)));
      return found.filter(el => !found.some(other => other !== el && el.contains(other)));
    };
    const timeRow = (requireVisible) => {
      for (const anchor of optionNodes(document, rangeAnchors, requireVisible)) {
        let node = anchor.parentElement;
        for (let depth = 0; node && node !== document.body && depth < 5; node = node.parentElement, depth += 1) {
          if (optionNodes(node, new Set(labelsByRange.all), requireVisible).length) return node;
        }
      }
      for (const heading of optionNodes(document, new Set(["发布时间"]), requireVisible)) {
        const container = heading.parentElement;
        if (container && container !== document.body && optionNodes(container, rangeAnchors, requireVisible).length) {
          return container;
        }
      }
      return null;
    };
    const findOption = (requireVisible) => {
      const row = timeRow(requireVisible);
      if (row) {
        const inRow = optionNodes(row, wanted, requireVisible).find(el => !isDisabledOption(el));
        if (inRow) return inRow;
      }
      if (requestedTimeRange === "all") return null;
      return optionNodes(document, wanted, requireVisible).find(el => !isDisabledOption(el)) || null;
    };
    const findFilterTrigger = () => {
      const candidates = [...document.querySelectorAll(".filter, .filter-box, .filter-btn, [class*='filter'] button, [class*='filter'] span, [class*='filter'] div, [class*='filter'], button, [role='button'], span, div")]
        .filter(el => isVisible(el) && !el.closest(noise) && !el.querySelector(noise)
          && (isFilterTriggerText(textOf(el)) || isFilterTriggerText(el.getAttribute?.("aria-label"))));
      return candidates.find(el => !candidates.some(other => other !== el && el.contains(other))) || null;
    };
    const triggerChainOf = (trigger) => {
      if (!trigger) return [];
      const chain = [trigger];
      let node = trigger.parentElement;
      for (let depth = 0; node && node !== document.body && depth < 3; node = node.parentElement, depth += 1) {
        if (node.closest(noise) || node.querySelector(noise)) break;
        const textMatches = isFilterTriggerText(textOf(node)) || isFilterTriggerText(node.getAttribute?.("aria-label"));
        if (!textMatches) break;
        chain.push(node);
      }
      return chain;
    };
    const dispatchPointer = (targets, types) => {
      for (const target of targets) {
        for (const type of types) {
          try {
            const Ctor = (type.startsWith("pointer") && view?.PointerEvent) || view?.MouseEvent || view?.Event;
            const bubbles = type !== "mouseenter" && type !== "mouseleave" && type !== "pointerenter" && type !== "pointerleave";
            target.dispatchEvent(new Ctor(type, { bubbles, cancelable: true, view }));
          } catch { /* ignore */ }
        }
      }
    };
    const mode = ["auto", "hover", "click", "none"].includes(filterTriggerMode) ? filterTriggerMode : "auto";
    const trigger = findFilterTrigger();
    const triggerChain = triggerChainOf(trigger);
    filterTriggerFound = Boolean(trigger);
    let option = findOption(true);
    if (!option && trigger && mode !== "none") {
      if (mode === "auto" || mode === "hover") {
        dispatchPointer(triggerChain, ["pointerover", "pointerenter", "mouseover", "mouseenter"]);
        filterPanelTriggered = true;
        option = findOption(true);
      }
      if (!option && (mode === "auto" || mode === "click")) {
        try { trigger.click(); } catch { /* ignore */ }
        filterPanelTriggered = true;
        option = findOption(true);
        if (!option && mode === "auto" && allowHiddenFallback !== false) {
          option = findOption(false);
        }
      }
    } else if (!option && mode === "none" && allowHiddenFallback === true) {
      option = findOption(false);
    }
    if (option) {
      const wasActive = isActiveOption(option);
      if (!wasActive) {
        try { option.click(); } catch { /* ignore */ }
      }
      const popover = option.closest("[class*='filter'], [class*='popover'], [class*='dropdown'], [role='menu'], [role='listbox']");
      const dismissTargets = [...new Set([...(popover ? [popover] : []), ...triggerChain])];
      if (dismissTargets.length) {
        dispatchPointer(dismissTargets, ["pointerleave", "mouseleave", "mouseout"]);
      }
      timeRangeSelected = true;
      timeRangeChanged = !wasActive;
      timeRangeLabel = compact(textOf(option));
    } else {
      warnings.push(`未找到发布时间筛选「${[...wanted][0]}」，已按当前时间范围继续`);
    }
  }
  if (!riskSignal && action === "submit-search") {
    const inputSelectors = ["#search-input", "input.search-input", ".search-input input", "header input[type='search']", "header input[type='text']", "input[placeholder*='搜索']"];
    let input = null;
    for (const selector of inputSelectors) {
      input = [...document.querySelectorAll(selector)].find(el => isVisible(el)) || null;
      if (input) break;
    }
    if (input) {
      searchInputFound = true;
      try { input.focus?.(); } catch { /* ignore */ }
      const value = String(keyword || "");
      const proto = view?.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      if (setter) setter.call(input, value);
      else input.value = value;
      try {
        const InputEventCtor = view?.InputEvent;
        if (InputEventCtor) input.dispatchEvent(new InputEventCtor("input", { bubbles: true, data: value, inputType: "insertText" }));
        else input.dispatchEvent(new view.Event("input", { bubbles: true }));
      } catch {
        try { input.dispatchEvent(new view.Event("input", { bubbles: true })); } catch { /* ignore */ }
      }
      try { input.dispatchEvent(new view.Event("change", { bubbles: true })); } catch { /* ignore */ }
      const buttonSelectors = [".search-icon", ".input-button", "button[type='submit']", "[aria-label*='搜索']"];
      let button = null;
      for (const selector of buttonSelectors) {
        button = [...document.querySelectorAll(selector)].find(el => isVisible(el)) || null;
        if (button) break;
      }
      if (button) {
        try { button.click(); } catch { /* ignore */ }
        searchSubmitted = true;
      } else {
        try {
          const init = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
          input.dispatchEvent(new view.KeyboardEvent("keydown", init));
          input.dispatchEvent(new view.KeyboardEvent("keyup", init));
          searchSubmitted = true;
        } catch {
          searchSubmitted = false;
        }
      }
    }
  }
  if (!riskSignal && action === "click-note") {
    const wantedNoteId = String(noteId || "").trim();
    const cardMatches = (el) => {
      if (!wantedNoteId || !el) return false;
      const dataId = el.getAttribute?.("data-note-id") || el.dataset?.noteId || "";
      if (dataId === wantedNoteId) return true;
      if (noteIdFromHref(el.getAttribute?.("href") || "") === wantedNoteId) return true;
      const nestedId = el.querySelector?.("[data-note-id]")?.getAttribute?.("data-note-id") || "";
      if (nestedId === wantedNoteId) return true;
      for (const anchor of el.querySelectorAll?.("a[href]") || []) {
        if (noteIdFromHref(anchor.getAttribute("href") || "") === wantedNoteId) return true;
      }
      return false;
    };
    const pool = [...document.querySelectorAll("section.note-item, .note-item, [data-note-id]")];
    let card = pool.find(el => isVisible(el) && cardMatches(el) && !el.parentElement?.closest?.("section.note-item, .note-item, [data-note-id]"));
    if (!card) card = pool.find(el => isVisible(el) && cardMatches(el));
    if (!card) {
      card = [...document.querySelectorAll("a[href]")].find(el => {
        if (!isVisible(el)) return false;
        if (el.closest("header, .header, .side-bar, .comment-item, .comments-container")) return false;
        return noteIdFromHref(el.getAttribute("href") || "") === wantedNoteId;
      }) || null;
    }
    if (card) {
      const pickers = ["a.cover", ".cover", "a.title", ".title", "img"];
      let target = null;
      for (const selector of pickers) {
        if (typeof card.matches === "function" && card.matches(selector) && isVisible(card)) {
          target = card;
          break;
        }
        const found = [...(card.querySelectorAll?.(selector) || [])].find(node => isVisible(node));
        if (found) {
          target = found;
          break;
        }
      }
      if (!target) target = card;
      try { target.scrollIntoView?.({ behavior: "smooth", block: "center" }); } catch { /* ignore */ }
      const hostLink = target.closest?.("a") || (typeof target.matches === "function" && target.matches("a") ? target : null);
      if (target.getAttribute?.("target") === "_blank") target.removeAttribute("target");
      if (hostLink && hostLink.getAttribute?.("target") === "_blank") hostLink.removeAttribute("target");
      const fire = (type, pointer) => {
        try {
          const Ctor = pointer ? (view?.PointerEvent || view?.MouseEvent || view?.Event) : (view?.MouseEvent || view?.Event);
          target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view }));
        } catch { /* ignore */ }
      };
      fire("pointerover", true);
      fire("pointerenter", true);
      fire("mousemove", false);
      fire("mousedown", false);
      fire("mouseup", false);
      try { target.click(); } catch { /* ignore */ }
      const hostHref = hostLink?.getAttribute?.("href") || target.getAttribute?.("href") || card.getAttribute?.("href") || "";
      const hostData = card.getAttribute?.("data-note-id") || card.dataset?.noteId || target.getAttribute?.("data-note-id") || "";
      clickedNoteId = noteIdFromHref(hostHref) || hostData || wantedNoteId;
      clicked = true;
    }
  }
  const elements = new Set();
  for (const selector of ["section.note-item", ".feeds-container .note-item", ".note-item", "[data-note-id]"]) {
    document.querySelectorAll(selector).forEach(el => elements.add(el));
  }
  let cards = [...elements].filter(el => !el.closest(".comment-item, .comments-container, header, .header, .side-bar"));
  for (const anchor of document.querySelectorAll("a[href*='/explore/'], a[href*='/search_result/'], a[href*='/discovery/item/']")) {
    if (!noteIdFromHref(anchor.getAttribute("href"))) continue;
    if (anchor.closest("section.note-item, .note-item, [data-note-id], header, .header, .side-bar, .comment-item")) continue;
    cards.push(anchor);
  }
  const richness = (note) => (note.title ? 2 : 0) + (String(note.url).includes("xsec_token=") ? 2 : 0) + (note.authorName ? 1 : 0) + (note.likesText ? 1 : 0);
  const topLevelCards = cards.filter(card => !cards.some(other => other !== card && typeof other.contains === "function" && other.contains(card)));
  const indexByElement = new Map();
  let nextCardIndex = 0;
  for (const card of topLevelCards) {
    if (!isVisible(card)) continue;
    indexByElement.set(card, nextCardIndex);
    nextCardIndex += 1;
  }
  const cardIndexOf = (card) => {
    if (indexByElement.has(card)) return indexByElement.get(card);
    const ancestor = topLevelCards.find(other => other !== card && typeof other.contains === "function" && other.contains(card));
    if (ancestor && indexByElement.has(ancestor)) return indexByElement.get(ancestor);
    return -1;
  };
  const byId = new Map();
  for (const card of cards) {
    const anchors = card.matches?.("a[href]") ? [card, ...card.querySelectorAll("a[href]")] : [...card.querySelectorAll("a[href]")];
    const noteAnchors = anchors.filter(anchor => noteIdFromHref(anchor.getAttribute("href")));
    const anchor = noteAnchors.find(item => /xsec_token=/u.test(item.getAttribute("href") || "")) || noteAnchors[0] || null;
    const href = anchor?.getAttribute("href") || "";
    const noteId = noteIdFromHref(href) || card.getAttribute?.("data-note-id") || card.dataset?.noteId || "";
    if (!noteId) continue;
    const titleEl = card.querySelector(".footer .title span, .footer .title, a.title span, a.title, .title span, .title");
    let title = textOf(titleEl);
    if (titleEl && titleEl.querySelector(".author, .like-wrapper, .name")) title = textOf(titleEl.querySelector("span"));
    const coverAlt = card.querySelector("img[alt]")?.getAttribute("alt")?.trim() || "";
    if (!title) title = coverAlt;
    const authorLink = [...card.querySelectorAll("a[href*='/user/profile/']")].find(item => !noteIdFromHref(item.getAttribute("href")));
    const authorName = textOf(card.querySelector(".author .name, .author-name, .name, .username")) || textOf(authorLink);
    const likesText = textOf(card.querySelector(".like-wrapper .count, .like-wrapper .like-count, [class*='like'] .count")) || textOf(card.querySelector(".like-wrapper"));
    const hashtags = [...String(title || "").matchAll(/#([^\s#]{1,40})#?/gu)].map(match => match[1]);
    const note = {
      noteId,
      url: href ? absoluteUrl(href) : "",
      title,
      authorName,
      authorId: userIdFromHref(authorLink?.getAttribute("href")),
      authorProfileUrl: authorLink ? absoluteUrl(authorLink.getAttribute("href")) : "",
      likesText,
      likes: parseCount(likesText),
      commentsKnown: false,
      coverAlt,
      hashtags,
      cardIndex: cardIndexOf(card),
      inDom: true,
    };
    const prev = byId.get(noteId);
    if (!prev || richness(note) > richness(prev)) {
      if (prev && prev.cardIndex >= 0 && (note.cardIndex < 0 || prev.cardIndex < note.cardIndex)) note.cardIndex = prev.cardIndex;
      byId.set(noteId, note);
    }
  }
  const url = pageUrl();
  const urlMatches = samePage(expectedUrl, url);
  if (!urlMatches) warnings.push("当前页面与预期地址不一致");
  if (riskSignal) warnings.push(riskSignal.reason);
  return {
    ok: Boolean(urlMatches && !riskSignal),
    error: !urlMatches ? "当前页面与预期地址不一致" : riskSignal ? riskSignal.reason : "",
    url,
    expectedUrl: String(expectedUrl || ""),
    urlMatches,
    action,
    keyword: String(keyword || ""),
    sort: String(sort || "general"),
    pageType: pageTypeOf(url),
    loggedIn: Boolean(profile) && !loginButton,
    riskSignal,
    scrolled,
    scrollRatio: appliedScrollRatio,
    scrollY: Number(view?.scrollY || document.scrollingElement?.scrollTop || document.documentElement?.scrollTop || 0),
    sortSelected,
    sortChanged,
    sortLabel,
    timeRange: requestedTimeRange,
    timeRangeSelected,
    timeRangeChanged,
    timeRangeLabel,
    filterTriggerFound,
    filterPanelTriggered,
    searchSubmitted,
    searchInputFound,
    clicked,
    clickedNoteId,
    noteId: String(noteId || ""),
    modalOpen: Boolean(document.querySelector("#noteContainer, .note-detail-mask, .note-container, #detail-title")),
    notes: [...byId.values()],
    hotTopics: collectTopics(),
    warnings,
  };
}

export function readXhsNoteDetailAndComments({ expectedUrl, expectedNoteId = "", action = "read", maxComments = 40, scrollRatio = 0.65, target = "auto" } = {}) {
  const appliedScrollRatio = (() => {
    const value = Number(scrollRatio);
    const ratio = Number.isFinite(value) ? value : 0.65;
    return Math.min(1.2, Math.max(0.25, ratio));
  })();
  if (typeof document === "undefined" || !document.querySelector) {
    return { ok: false, error: "当前没有可读取的文档", url: "", expectedUrl: String(expectedUrl || ""), expectedNoteId: String(expectedNoteId || ""), action, pageType: "other", riskSignal: null, modalOpen: false, imageCount: 0, loadedMore: false, scrolledComments: false, scrolledBody: false, scrollTop: 0, scrollHeight: 0, atBottom: false, swipedImage: false, expandedComments: 0, closed: false, closeMethod: "none", scrollRatio: appliedScrollRatio, note: null, comments: [], hotTopics: [], warnings: [] };
  }
  const view = document.defaultView;
  const isVisible = (el) => {
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
      if (node.closest && node.closest("script, style, noscript")) return false;
      const style = view?.getComputedStyle?.(node);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      node = node.parentElement;
    }
    return Boolean(el && el.nodeType === 1);
  };
  const ownText = (el) => {
    let out = "";
    for (const node of el?.childNodes || []) if (node.nodeType === 3) out += node.nodeValue || "";
    return out.replace(/\s+/g, " ").trim();
  };
  const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
  const detectRisk = () => {
    const gateNodes = [...document.querySelectorAll(".toast, .red-toast, [role='alert'], [role='dialog'], .login-container, .login-modal, .login-modal-container, .captcha-container, .captcha-modal, .verify, .mask, .risk-tip")].filter(isVisible);
    const shortTexts = [...document.querySelectorAll("body *")]
      .filter(el => isVisible(el) && !el.closest(".note-item, .comment-item, .parent-comment, #detail-title, #detail-desc, .note-content, .like-wrapper, .collect-wrapper, .chat-wrapper"))
      .map(ownText)
      .filter(text => text && text.length <= 48);
    const gateBlob = gateNodes.map(el => (el.textContent || "").replace(/\s+/g, " ").trim()).join("\n");
    const blob = `${shortTexts.join("\n")}\n${gateBlob}`;
    const captchaNode = [...document.querySelectorAll("iframe, .captcha-container, .captcha-modal, #captcha, [class*='captcha']")].find(el => {
      if (el.tagName === "IFRAME") return /captcha/i.test(el.getAttribute("src") || "");
      return isVisible(el);
    });
    const loginNode = [...document.querySelectorAll(".login-container, .login-modal, .login-modal-container")].find(isVisible);
    const currentHref = String(view?.location?.href || "");
    const titleText = String(document.title || "");
    if (captchaNode || /\/website-login\/(?:captcha|error)\b|[?&]error_code=(?:30001[1235]|-104)\b/iu.test(currentHref) || /滑动验证|安全验证|安全限制|当前网络存在风险|请切换可靠网络|访问异常|人机验证|人机校验|请完成验证|拖动滑块|请输入验证码/u.test(`${titleText}\n${blob}`)) {
      return { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码、滑块或安全限制拦截" };
    }
    if (loginNode || /扫码登录|登录后查看搜索结果|登录后推荐更多|登录后查看更多/u.test(blob)) {
      return { kind: "login", code: "XHS_LOGIN_REQUIRED", reason: "出现登录墙或扫码登录拦截" };
    }
    if (/操作频繁|暂不接收消息|发送失败|访问过于频繁|请求过于频繁|访问频次异常|Too Many Requests|HTTP[\s:/-]*429|429\s+Too\s+Many|status[\s:=]*429|错误码[\s:：]*429|状态码[\s:：]*429/iu.test(blob)) {
      return { kind: "throttle", code: "XHS_THROTTLE", reason: "出现访问频繁、限流或发送失败提示" };
    }
    return null;
  };
  const parseCount = (raw) => {
    if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
    const compact = String(raw ?? "").trim().replace(/,/g, "").replace(/\s+/g, "").replace(/[＋+]+$/u, "");
    const match = compact.match(/(\d+(?:\.\d+)?)(亿|万|千|[wWkK])?/u);
    if (!match) return 0;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return 0;
    const unit = (match[2] || "").toLowerCase();
    const scale = match[2] === "亿" ? 1e8 : match[2] === "万" || unit === "w" ? 1e4 : match[2] === "千" || unit === "k" ? 1e3 : 1;
    return Math.round(value * scale);
  };
  const pageUrl = () => String(view?.location?.href || "");
  const absoluteUrl = (href) => {
    try { return new URL(href, pageUrl()).href; } catch { return String(href || ""); }
  };
  const noteIdFromHref = (href) => (String(href || "").match(/\/(?:explore|discovery\/item|search_result)\/([A-Za-z0-9]{4,})/u) || [])[1] || "";
  const userIdFromHref = (href) => (String(href || "").match(/\/user\/profile\/([A-Za-z0-9]+)/u) || [])[1] || "";
  const samePage = (expected, current) => {
    if (!expected) return true;
    try {
      const target = new URL(String(expected), current);
      const actual = new URL(current);
      if (target.origin !== actual.origin) return false;
      const pathOf = (url) => url.pathname.replace(/\/+$/u, "") || "/";
      if (pathOf(target) === pathOf(actual)) {
        const left = target.searchParams.get("keyword");
        const right = actual.searchParams.get("keyword");
        if (left && right && left !== right) return false;
        return true;
      }
      const id = noteIdFromHref(target.href);
      return Boolean(id && id === noteIdFromHref(actual.href));
    } catch {
      return false;
    }
  };
  const warnings = [];
  const riskSignal = detectRisk();
  let scrolledComments = false;
  let scrolledBody = false;
  let expandedComments = 0;
  let swipedImage = false;
  let closed = false;
  let closeMethod = "none";
  let scrollTop = 0;
  let scrollHeight = 0;
  let atBottom = false;
  const noteShells = [...document.querySelectorAll("#noteContainer, .note-container, .note-detail-mask")];
  const noteShell = noteShells.find(el => !noteShells.some(other => other !== el && other.contains(el))) || noteShells[0] || null;
  const containerNoteId = String(noteShell?.getAttribute?.("data-note-id") || noteShell?.querySelector?.("[data-note-id]")?.getAttribute?.("data-note-id") || "");
  const modalBefore = Boolean(document.querySelector("#noteContainer, .note-detail-mask, .note-container, #detail-title"));
  const imageCount = (() => {
    const root = noteShell;
    if (!root) return 0;
    const slides = [...root.querySelectorAll(".swiper-slide:not(.swiper-slide-duplicate)")];
    const extras = [...root.querySelectorAll(".note-slider-img, .media-container img, .slider-container img")];
    const seen = new Set();
    let count = 0;
    for (const slide of slides) {
      if (seen.has(slide)) continue;
      seen.add(slide);
      count += 1;
    }
    for (const el of extras) {
      if (!el || seen.has(el) || el.closest?.(".swiper-slide-duplicate")) continue;
      let covered = false;
      for (const node of seen) {
        if (node === el || node.contains?.(el) || el.contains?.(node)) {
          covered = true;
          break;
        }
      }
      if (covered) continue;
      seen.add(el);
      count += 1;
    }
    return count;
  })();
  const expandPattern = /展开更多评论|查看更多回复|更多评论|查看更多评论|展开更多回复|条回复/u;
  if (!riskSignal && action === "load-more-comments") {
    const box = document.querySelector(".comments-container, .comments-el, .note-scroller, .list-container");
    if (box) {
      box.scrollTop = Number(box.scrollTop || 0) + Number(box.clientHeight || 480);
      try { box.dispatchEvent(new view.Event("scroll", { bubbles: true })); } catch { /* ignore */ }
      scrolledComments = true;
    }
    for (const button of document.querySelectorAll("button, [role='button'], .show-more, [class*='show-more'], [class*='more']")) {
      const label = textOf(button).replace(/\s+/g, "");
      if (!expandPattern.test(label) || !isVisible(button)) continue;
      button.click();
      expandedComments += 1;
    }
  }
  if (!riskSignal && action === "read-scroll") {
    const commentMode = String(target || "auto") === "comments";
    const selectors = commentMode
      ? [".comments-container", ".comments-el", ".list-container", ".note-scroller"]
      : [".note-scroller", ".interaction-container", ".note-content", ".comments-container"];
    let box = null;
    for (const selector of selectors) {
      box = [...document.querySelectorAll(selector)].find(el => isVisible(el)) || null;
      if (box) break;
    }
    if (!box) {
      for (const selector of selectors) {
        box = document.querySelector(selector);
        if (box) break;
      }
    }
    if (box) {
      const delta = Math.round((Number(box.clientHeight) || 420) * appliedScrollRatio);
      box.scrollTop = Number(box.scrollTop || 0) + delta;
      try { box.dispatchEvent(new view.Event("scroll", { bubbles: true })); } catch { /* ignore */ }
      scrollTop = Number(box.scrollTop || 0);
      scrollHeight = Number(box.scrollHeight || 0);
      const client = Number(box.clientHeight || 0);
      atBottom = scrollHeight > 0 && scrollTop + client >= scrollHeight - 2;
      if (commentMode) scrolledComments = true;
      else scrolledBody = true;
    }
  }
  if (!riskSignal && action === "next-image") {
    const root = noteShell || document.querySelector("#noteContainer, .note-container, .note-detail-mask");
    const selectors = [".arrow-controller.right", ".swiper-button-next", "[class*='arrow'][class*='right']", "button[aria-label*='下一']"];
    let arrow = null;
    if (root) {
      for (const selector of selectors) {
        arrow = [...root.querySelectorAll(selector)].find(el => isVisible(el)) || null;
        if (arrow) break;
      }
    }
    if (arrow) {
      try { arrow.click(); } catch { /* ignore */ }
      swipedImage = true;
    }
  }
  if (!riskSignal && action === "expand-one-comment") {
    for (const button of document.querySelectorAll("button, [role='button'], .show-more, [class*='show-more'], [class*='more']")) {
      if (expandedComments >= 2) break;
      const label = textOf(button).replace(/\s+/g, "");
      if (!expandPattern.test(label) || !isVisible(button)) continue;
      button.click();
      expandedComments += 1;
    }
  }
  if (!riskSignal && action === "close-note") {
    const closeSelectors = [".close-circle", ".close-box", ".note-detail-mask .close", "[class*='close-circle']", "button[aria-label*='关闭']"];
    let closeButton = null;
    for (const selector of closeSelectors) {
      closeButton = [...document.querySelectorAll(selector)].find(el => isVisible(el)) || null;
      if (closeButton) break;
    }
    if (closeButton) {
      try { closeButton.click(); } catch { /* ignore */ }
      closed = true;
      closeMethod = "button";
    } else {
      const modalNow = Boolean(document.querySelector("#noteContainer, .note-detail-mask, .note-container, #detail-title"));
      let escaped = false;
      if (modalNow && typeof view?.KeyboardEvent === "function") {
        try {
          document.dispatchEvent(new view.KeyboardEvent("keydown", {
            key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true,
          }));
          escaped = true;
        } catch {
          escaped = false;
        }
      }
      if (escaped) {
        closed = true;
        closeMethod = "escape";
      } else {
        let path = "/";
        try { path = new URL(pageUrl(), "https://www.xiaohongshu.com").pathname || "/"; } catch { path = "/"; }
        const onNotePath = /^\/(?:explore|discovery\/item|search_result)\/[A-Za-z0-9]{4,}/u.test(path);
        if (onNotePath && typeof view?.history?.back === "function") {
          try {
            view.history.back();
            closed = true;
            closeMethod = "history-back";
          } catch {
            closed = false;
            closeMethod = "none";
          }
        }
      }
    }
  }
  const url = pageUrl();
  const authorLink = [...document.querySelectorAll(".author-container a[href*='/user/profile/'], .author-wrapper a[href*='/user/profile/'], .interaction-container a[href*='/user/profile/']")].find(el => !el.closest(".comment-item, .parent-comment, .comments-container, .comments-el, .list-container"));
  const title = textOf(document.querySelector("#detail-title")) || textOf(document.querySelector(".note-content .title, .note-container .title, h1.title"));
  const desc = document.querySelector("#detail-desc, .note-content .desc, .note-content, .desc");
  const noteText = desc?.querySelector(".note-text");
  const content = textOf(noteText) || textOf(desc);
  const tagSet = [];
  const seenTags = new Set();
  const pushTag = (raw) => {
    let decoded = String(raw || "");
    for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/u.test(decoded); i += 1) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        break;
      }
    }
    const text = decoded.replace(/\s+/g, " ").trim().replace(/^#+/u, "").replace(/#+$/u, "").trim();
    const key = text.toLowerCase();
    if (text && text.length <= 40 && !seenTags.has(key)) {
      seenTags.add(key);
      tagSet.push(text);
    }
  };
  for (const match of `${title}\n${content}`.matchAll(/#([^\s#]{1,40})#?/gu)) pushTag(match[1]);
  const tagRoot = document.querySelector("#detail-desc, .note-content") || document;
  for (const tag of tagRoot.querySelectorAll("a#hash-tag, a.tag, .tag")) {
    if (tag.closest(".comment-item, .comments-container, .header, header")) continue;
    pushTag(tag.textContent);
    try {
      const keyword = new URL(tag.getAttribute("href") || "", url).searchParams.get("keyword");
      if (keyword) pushTag(keyword);
    } catch { /* ignore bad href */ }
  }
  const engage = document.querySelector(".engage-bar, .interact-container, .engage-bar-container");
  const countOutside = (selectors) => {
    const roots = engage ? [engage] : [document];
    for (const root of roots) {
      for (const selector of selectors) {
        for (const el of root.querySelectorAll(selector)) {
          if (el.closest(".comment-item, .parent-comment, .comments-container, .comments-el")) continue;
          const text = textOf(el);
          if (text) return text;
        }
      }
    }
    return "";
  };
  const likesText = countOutside([".like-wrapper .count", ".like-wrapper"]);
  const collectsText = countOutside([".collect-wrapper .count", ".collect-wrapper", "[class*='collect'] .count"]);
  const commentsText = countOutside([".chat-wrapper .count", ".chat-wrapper", "[class*='chat'] .count"]);
  const noteDateNode = [...document.querySelectorAll(".bottom-container .date, .note-content .date, .note-container .date, [class*='publish-time'], [class*='note-date']")]
    .find(el => !el.closest(".comment-item, .parent-comment, .comments-container, .comments-el, .list-container") && textOf(el));
  let publishTime = textOf(noteDateNode).replace(/^(?:编辑于|发布于)\s*/u, "").trim();
  let authorIpLocation = "";
  if (publishTime) {
    const labeled = publishTime.match(/(?:IP属地|属地)[:：\s]*([\u4e00-\u9fa5A-Za-z]{2,12})/u);
    if (labeled) {
      authorIpLocation = labeled[1];
      publishTime = publishTime.replace(labeled[0], "").trim();
    } else {
      const tail = publishTime.match(/^(.*?)(?:\s+)([\u4e00-\u9fa5]{2,8})$/u);
      if (tail && /\d|昨天|今天|前天|刚刚|分钟|小时|天前|周前/u.test(tail[1]) && !/前$/u.test(tail[2])) {
        publishTime = tail[1].trim();
        authorIpLocation = tail[2];
      }
    }
  }
  let commentNodes = [...document.querySelectorAll(".comment-item")];
  if (!commentNodes.length) commentNodes = [...document.querySelectorAll(".parent-comment")];
  const seenComments = new Set();
  const comments = [];
  const authorId = userIdFromHref(authorLink?.getAttribute("href"));
  for (const item of commentNodes) {
    const link = item.querySelector("a[href*='/user/profile/']");
    const userId = userIdFromHref(link?.getAttribute("href"));
    const nickname = textOf(item.querySelector(".author .name, a.name, .name, .username")) || textOf(link);
    const text = textOf(item.querySelector(".content, .comment-text, .note-text"));
    const likesLabel = textOf(item.querySelector(".like-wrapper .count, .like .count, .like-wrapper"));
    const dateText = textOf(item.querySelector(".date, .time, [class*='date']"));
    const ipNode = item.querySelector(".ip-location, .ip, .location");
    let ipLocation = textOf(ipNode);
    let time = dateText;
    if (ipLocation && time.includes(ipLocation)) time = time.replace(ipLocation, "").trim();
    if (!ipLocation && time) {
      const labeled = time.match(/(?:IP属地|属地)[:：\s]*([\u4e00-\u9fa5A-Za-z]{2,12})/u);
      if (labeled) {
        ipLocation = labeled[1];
        time = time.replace(labeled[0], "").trim();
      } else {
        const tail = time.match(/^(.*?)(?:\s+)([\u4e00-\u9fa5]{2,8})$/u);
        if (tail && /\d|昨天|今天|前天|刚刚|分钟|小时|天前|周前/u.test(tail[1])) {
          time = tail[1].trim();
          ipLocation = tail[2];
        }
      }
    }
    const badge = [...item.querySelectorAll("span, em, i, label")].some(el => textOf(el) === "作者");
    const isAuthorReply = Boolean(badge || item.classList?.contains("author-reply") || item.querySelector(".author-tag, .author-reply"));
    const commentId = item.getAttribute("data-comment-id") || item.id || `comment-${comments.length + 1}`;
    const key = `${commentId}|${userId}|${text}`;
    if (seenComments.has(key)) continue;
    seenComments.add(key);
    if (!text && !nickname) continue;
    comments.push({
      commentId,
      nickname,
      userId,
      profileUrl: link ? absoluteUrl(link.getAttribute("href")) : "",
      text,
      likesText: likesLabel,
      likes: parseCount(likesLabel),
      time,
      ipLocation,
      isAuthorReply: Boolean(isAuthorReply || (authorId && userId && authorId === userId && badge)),
    });
  }
  const limit = Number.isFinite(Number(maxComments)) ? Math.max(0, Math.floor(Number(maxComments))) : 40;
  const visibleComments = comments.slice(0, limit);
  const commentArea = document.querySelector(".comments-container, .comments-el, .list-container");
  const commentAreaText = textOf(commentArea);
  const noCommentsHint = /还没有评论|暂无评论|抢首评|成为第一个评论|快来发表你的评论/u.test(commentAreaText)
    || Boolean(document.querySelector(".no-comments, .empty-comment, [class*='no-comment']"));
  const commentsLoading = Boolean(commentArea?.querySelector(".loading, .skeleton, [class*='loading'], [class*='skeleton']"));
  const parsedCommentCount = commentsText ? parseCount(commentsText) : visibleComments.length;
  const commentsPending = Boolean(
    !visibleComments.length && !noCommentsHint && (
      commentsLoading
      || parsedCommentCount > 0
      || !commentArea
      || (commentArea && !commentsText)
    )
  );
  const commentsKnown = Boolean(
    visibleComments.length > 0
    || noCommentsHint
    || (commentsText && parsedCommentCount === 0 && !commentsLoading)
  );
  const modalOpen = Boolean(document.querySelector("#noteContainer, .note-detail-mask, .note-container, #detail-title"));
  const expectedId = String(expectedNoteId || "");
  const urlNoteId = noteIdFromHref(url);
  const resolvedNoteId = urlNoteId || containerNoteId || (expectedId && (modalBefore || modalOpen || url.includes(expectedId)) ? expectedId : "");
  let urlMatches = samePage(expectedUrl, url);
  if (!String(expectedUrl || "") && expectedId) {
    urlMatches = Boolean(modalBefore || modalOpen || url.includes(expectedId));
  }
  const note = {
    noteId: resolvedNoteId,
    url,
    title,
    content,
    hashtags: tagSet,
    authorName: textOf(authorLink?.querySelector(".username, .name")) || textOf(authorLink),
    authorId,
    authorProfileUrl: authorLink ? absoluteUrl(authorLink.getAttribute("href")) : "",
    likesText,
    likes: parseCount(likesText),
    collectsText,
    collects: parseCount(collectsText),
    commentsText,
    comments: commentsText ? parsedCommentCount : visibleComments.length,
    commentsKnown,
    imageCount,
    publishTime,
    authorIpLocation,
  };
  if (!urlMatches) warnings.push("当前页面与预期地址不一致");
  if (riskSignal) warnings.push(riskSignal.reason);
  const hotTopics = tagSet.map(topic => ({ topic, count: 1, source: "hashtag" }));
  return {
    ok: Boolean(urlMatches && !riskSignal),
    error: !urlMatches ? "当前页面与预期地址不一致" : riskSignal ? riskSignal.reason : "",
    url,
    expectedUrl: String(expectedUrl || ""),
    urlMatches,
    action,
    pageType: "note",
    riskSignal,
    modalOpen,
    imageCount,
    loadedMore: expandedComments > 0,
    scrolledComments,
    scrolledBody,
    scrollTop,
    scrollHeight,
    atBottom,
    scrollRatio: appliedScrollRatio,
    swipedImage,
    expandedComments,
    closed,
    closeMethod,
    commentsPending,
    noCommentsHint,
    note,
    comments: visibleComments,
    hotTopics,
    warnings,
  };
}
