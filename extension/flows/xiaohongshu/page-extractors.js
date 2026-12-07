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

export function readXhsSearchAndTopics({ expectedUrl, action = "read", keyword = "", sort = "general" } = {}) {
  if (typeof document === "undefined" || !document.querySelector) {
    return { ok: false, error: "当前没有可读取的文档", url: "", expectedUrl: String(expectedUrl || ""), action, keyword: String(keyword || ""), sort: String(sort || "general"), pageType: "other", loggedIn: false, riskSignal: null, scrolled: false, sortSelected: false, sortLabel: "", notes: [], hotTopics: [], warnings: [] };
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
  let sortLabel = "";
  if (!riskSignal && action === "scroll") {
    const delta = view?.innerHeight || 800;
    try {
      if (typeof view?.scrollBy === "function") view.scrollBy({ top: delta, left: 0, behavior: "smooth" });
      else throw new Error("no-scrollBy");
    } catch {
      const root = document.scrollingElement || document.documentElement;
      if (root) root.scrollTop = Number(root.scrollTop || 0) + delta;
    }
    const feeds = document.querySelector(".feeds-container, .note-list, main");
    if (feeds && feeds !== document.body && feeds !== document.documentElement) {
      feeds.scrollTop = Number(feeds.scrollTop || 0) + Number(feeds.clientHeight || delta);
    }
    scrolled = true;
  }
  if (!riskSignal && action === "select-sort") {
    const groups = {
      general: ["general", "综合"],
      hot: ["hot", "popularity_descending", "最热"],
      latest: ["latest", "time_descending", "最新"],
      popularity_descending: ["popularity_descending", "hot", "最热"],
      time_descending: ["time_descending", "latest", "最新"],
    };
    const aliases = groups[sort] || [String(sort || "")];
    const wanted = new Set(aliases.filter(Boolean));
    const nodes = [...document.querySelectorAll("[data-sort], .filter button, .filter a, .filter li, .filter span, .filters button, .filters li, .sort-bar button, .sort-bar li, button, [role='tab']")];
    const inFilter = nodes.filter(el => el.closest(".filter, .filters, .sort-bar, .search-filter, [class*='filter'], [class*='sort']"));
    const pool = inFilter.length ? inFilter : nodes.filter(el => el.matches?.("[data-sort], button, [role='tab']"));
    const target = pool.find(el => {
      if (!isVisible(el)) return false;
      const data = el.getAttribute("data-sort") || "";
      const label = textOf(el).replace(/\s+/g, "");
      return (data && wanted.has(data)) || wanted.has(label);
    });
    if (target) {
      target.click();
      sortSelected = true;
      sortLabel = textOf(target) || target.getAttribute("data-sort") || "";
    } else {
      warnings.push(`未找到排序控件「${aliases[aliases.length - 1] || sort}」`);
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
    };
    const prev = byId.get(noteId);
    if (!prev || richness(note) > richness(prev)) byId.set(noteId, note);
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
    sortSelected,
    sortLabel,
    notes: [...byId.values()],
    hotTopics: collectTopics(),
    warnings,
  };
}

export function readXhsNoteDetailAndComments({ expectedUrl, action = "read", maxComments = 40 } = {}) {
  if (typeof document === "undefined" || !document.querySelector) {
    return { ok: false, error: "当前没有可读取的文档", url: "", expectedUrl: String(expectedUrl || ""), action, pageType: "other", riskSignal: null, loadedMore: false, scrolledComments: false, expandedComments: 0, note: null, comments: [], hotTopics: [], warnings: [] };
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
  let expandedComments = 0;
  if (!riskSignal && action === "load-more-comments") {
    const box = document.querySelector(".comments-container, .comments-el, .note-scroller, .list-container");
    if (box) {
      box.scrollTop = Number(box.scrollTop || 0) + Number(box.clientHeight || 480);
      try { box.dispatchEvent(new view.Event("scroll", { bubbles: true })); } catch { /* ignore */ }
      scrolledComments = true;
    }
    const pattern = /展开更多评论|查看更多回复|更多评论|查看更多评论|展开更多回复|条回复/u;
    for (const button of document.querySelectorAll("button, [role='button'], .show-more, [class*='show-more'], [class*='more']")) {
      const label = textOf(button).replace(/\s+/g, "");
      if (!pattern.test(label) || !isVisible(button)) continue;
      button.click();
      expandedComments += 1;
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
  const note = {
    noteId: noteIdFromHref(url),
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
  };
  const urlMatches = samePage(expectedUrl, url);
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
    loadedMore: expandedComments > 0,
    scrolledComments,
    expandedComments,
    commentsPending,
    noCommentsHint,
    note,
    comments: visibleComments,
    hotTopics,
    warnings,
  };
}

export function executeXhsOutreachAction({ expectedUrl, channel = "comment_reply", mode = "prefill_only", message = "", targetNickname = "", targetCommentText = "" } = {}) {
  const preview = String(message ?? "").trim();
  if (!preview) return { ok: false, sent: false, prefilled: false, error: "消息为空，已拒绝写入" };
  if (mode !== "prefill_only" && mode !== "send") {
    return { ok: false, sent: false, prefilled: false, error: "不支持的发送模式，仅允许 prefill_only 或 send" };
  }
  if (typeof document === "undefined" || !document.querySelector) {
    return { ok: false, sent: false, prefilled: false, error: "当前没有可写入的文档", mode, channel, riskSignal: null, messagePreview: preview };
  }
  const view = document.defaultView;
  const normalizedChannel = String(channel || "comment_reply").toLowerCase() === "dm" ? "dm" : "comment_reply";
  const isVisible = (el) => {
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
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
  const pageUrl = () => String(view?.location?.href || "");
  const noteIdFromHref = (href) => (String(href || "").match(/\/(?:explore|discovery\/item|search_result)\/([A-Za-z0-9]{4,})/u) || [])[1] || "";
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
  const url = pageUrl();
  if (!samePage(expectedUrl, url)) {
    return { ok: false, sent: false, prefilled: false, error: "当前页面与预期地址不一致，已拒绝操作", mode, channel: normalizedChannel, url, riskSignal: detectRisk(), messagePreview: preview };
  }
  const existingRisk = detectRisk();
  if (existingRisk) {
    return { ok: false, sent: false, prefilled: false, error: existingRisk.reason, mode, channel: normalizedChannel, url, riskSignal: existingRisk, messagePreview: preview };
  }
  const warnings = [];
  let replyClicked = false;
  if (normalizedChannel === "comment_reply" && (targetNickname || targetCommentText)) {
    const items = [...document.querySelectorAll(".comment-item, .parent-comment")];
    const hit = items.find(el => {
      const blob = el.textContent || "";
      if (targetNickname && !blob.includes(targetNickname)) return false;
      if (targetCommentText && !blob.includes(targetCommentText)) return false;
      return true;
    });
    const reply = hit && [...hit.querySelectorAll("button, [role='button'], .reply, [class*='reply']")].find(el => (el.textContent || "").includes("回复"));
    if (reply) {
      reply.click();
      replyClicked = true;
    } else warnings.push("未定位到目标评论的回复按钮，已写入默认评论框");
  }
  const findBox = (selectors) => {
    for (const selector of selectors) {
      const found = [...document.querySelectorAll(selector)].find(isVisible);
      if (found) return found;
    }
    return null;
  };
  const input = normalizedChannel === "dm"
    ? findBox([".chat-input textarea", ".chat-input [contenteditable='true']", ".message-input textarea", ".message-input [contenteditable='true']", ".dm-input textarea", ".dm-input [contenteditable='true']", "textarea[placeholder*='消息']", "textarea[placeholder*='私信']", "textarea", "[contenteditable='true']"])
    : findBox(["#content-textarea", "textarea[placeholder*='评论']", ".comment-input textarea", ".comment-input [contenteditable='true']", ".comment-input", ".input-box [contenteditable='true']", "[contenteditable='true']"]);
  if (!input) {
    return { ok: false, sent: false, prefilled: false, error: normalizedChannel === "dm" ? "未找到私信输入框" : "未找到评论输入框", mode, channel: normalizedChannel, url, riskSignal: null, messagePreview: preview, warnings, replyClicked };
  }
  const writeBox = (el, value) => {
    el.focus?.();
    const editable = Boolean(el.isContentEditable || el.getAttribute?.("contenteditable") === "true");
    if (editable) el.textContent = value;
    else if ("value" in el) {
      const proto = el.tagName === "TEXTAREA" ? view?.HTMLTextAreaElement?.prototype : view?.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      if (setter) setter.call(el, value);
      else el.value = value;
    } else el.textContent = value;
    const InputEventCtor = view?.InputEvent;
    try {
      if (InputEventCtor) el.dispatchEvent(new InputEventCtor("input", { bubbles: true, data: value, inputType: "insertText" }));
      else el.dispatchEvent(new view.Event("input", { bubbles: true }));
    } catch {
      el.dispatchEvent(new view.Event("input", { bubbles: true }));
    }
    try { el.dispatchEvent(new view.Event("change", { bubbles: true })); } catch { /* ignore */ }
  };
  writeBox(input, preview);
  if (mode === "prefill_only") {
    return { ok: true, mode: "prefill_only", sent: false, prefilled: true, messagePreview: preview, channel: normalizedChannel, url, riskSignal: null, warnings, replyClicked };
  }
  const root = input.closest?.(".chat-input, .input-box, .comment-input, .engage-bar, .interactions, form") || document;
  let sendButton = [...root.querySelectorAll("button, [role='button'], .submit, .send-btn")].find(el => isVisible(el) && /^(发送|发表|send)$/iu.test(textOf(el).replace(/\s+/g, "") || (el.getAttribute("aria-label") || "").replace(/\s+/g, "")));
  if (!sendButton) {
    sendButton = [...document.querySelectorAll("button, [role='button'], .submit, .send-btn")].find(el => isVisible(el) && /^(发送|发表|send)$/iu.test(textOf(el).replace(/\s+/g, "") || (el.getAttribute("aria-label") || "")));
  }
  if (!sendButton) {
    return { ok: false, mode: "send", sent: false, prefilled: true, error: "未找到发送按钮", messagePreview: preview, channel: normalizedChannel, url, riskSignal: null, warnings, replyClicked };
  }
  sendButton.click();
  const riskSignal = detectRisk();
  if (riskSignal) {
    return { ok: false, mode: "send", sent: false, prefilled: true, riskSignal, messagePreview: preview, channel: normalizedChannel, url, error: riskSignal.reason, warnings, replyClicked };
  }
  return { ok: true, mode: "send", sent: true, prefilled: true, riskSignal: null, messagePreview: preview, channel: normalizedChannel, url, warnings, replyClicked };
}
