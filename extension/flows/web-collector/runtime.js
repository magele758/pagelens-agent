import {
  FLOW_TASK_DEFAULTS,
  WEB_COLLECTOR_FLOW_ID,
  WEB_COLLECTOR_LIMITS,
  WEB_COLLECTOR_MODES,
} from "../../lib/flow-release/task-contract.js";
import { hostPatternFromUrl } from "../../lib/workflow-host-permissions.js";

const FORBIDDEN_SELECTOR_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SELECTOR_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export class WebCollectorError extends Error {
  constructor(message, { code = "web_collector_error" } = {}) {
    super(message);
    this.name = "WebCollectorError";
    this.code = code;
  }
}

function finiteNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function bareHostname(hostname) {
  let host = String(hostname || "").trim().toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

function ipv4Parts(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const parts = match.slice(1).map(part => Number(part));
  if (parts.some(part => part > 255)) return null;
  return parts;
}

function isPrivateIpv4(parts) {
  if (!parts) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseIpv6Groups(hostname) {
  let host = bareHostname(hostname);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host || host.includes(".")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parseSide = side => (side ? side.split(":") : []);
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = halves.length === 1 ? left : [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const parsed = groups.map(group => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return Number.NaN;
    return Number.parseInt(group, 16);
  });
  if (parsed.some(group => !Number.isInteger(group))) return null;
  return parsed;
}

function ipv4FromGroups(hi, lo) {
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255];
}

function isPrivateIpv6(groups) {
  if (!groups) return false;
  if (groups.every(group => group === 0)) return true;
  if (groups.slice(0, 7).every(group => group === 0) && groups[7] === 1) return true;
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return isPrivateIpv4(ipv4FromGroups(groups[6], groups[7]));
  }
  if (groups.slice(0, 6).every(group => group === 0)) {
    return isPrivateIpv4(ipv4FromGroups(groups[6], groups[7]));
  }
  const first = groups[0];
  if (first >= 0xfc00 && first <= 0xfdff) return true;
  if (first >= 0xfe80 && first <= 0xfebf) return true;
  if (first >= 0xfec0 && first <= 0xfeff) return true;
  return false;
}

function isBlockedHostname(hostname) {
  const host = bareHostname(hostname);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host === "localhost.localdomain") return true;
  if (host === "local" || host.endsWith(".local") || host === "internal" || host.endsWith(".internal")) return true;
  if (host.startsWith("[")) return isPrivateIpv6(parseIpv6Groups(host)) || parseIpv6Groups(host) == null;
  const ipv4 = ipv4Parts(host);
  if (ipv4) return isPrivateIpv4(ipv4);
  return false;
}

function safeGlobMatch(pattern, text) {
  if (pattern.length > 512 || text.length > 8192 || pattern.split("*").length > 32) return false;
  const parts = pattern.split("*");
  if (!text.startsWith(parts[0])) return false;
  let from = parts[0].length;
  for (let index = 1; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!part) continue;
    const found = text.indexOf(part, from);
    if (found < 0) return false;
    from = found + part.length;
  }
  const last = parts[parts.length - 1];
  if (!last) return true;
  return text.endsWith(last) && from <= text.length - last.length;
}

function matchesAllowPattern(url, pattern) {
  const raw = String(pattern ?? "").trim();
  if (!raw || raw.length > 512) return false;
  if (raw.includes("*")) return safeGlobMatch(raw, url.href);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const originOnly = (parsed.pathname === "/" || parsed.pathname === "") && !parsed.search && !parsed.hash;
  if (originOnly) return url.origin === parsed.origin;
  const prefix = parsed.href;
  if (url.href === prefix) return true;
  const boundary = url.href.charAt(prefix.length);
  return url.href.startsWith(prefix) && (boundary === "" || boundary === "/" || boundary === "?" || boundary === "#");
}

function matchesAllowlist(url, paramsCap) {
  const patterns = paramsCap?.allowedUrlPatterns;
  if (!Array.isArray(patterns) || patterns.length === 0) return true;
  return patterns.some(pattern => matchesAllowPattern(url, pattern));
}

export function validateCollectorUrl(rawUrl, paramsCap = {}) {
  const text = String(rawUrl ?? "").trim();
  if (!text) return { ok: false, error: "链接格式无效。", code: "invalid_url" };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "链接格式无效。", code: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "仅允许 http 或 https 链接。", code: "blocked_protocol" };
  }
  const allowPrivate = paramsCap?.allowPrivateHosts === true;
  if (!allowPrivate && (url.username || url.password)) {
    return { ok: false, error: "链接包含账号或密码，已拒绝。", code: "blocked_credentials" };
  }
  if (!allowPrivate && isBlockedHostname(url.hostname)) {
    return { ok: false, error: "目标地址属于本机或内网，已拒绝。", code: "blocked_host" };
  }
  if (!matchesAllowlist(url, paramsCap)) {
    return { ok: false, error: "目标地址不在允许的网址范围内。", code: "not_allowlisted" };
  }
  return { ok: true, url: url.href };
}

function clampCeiling(hardMax, ...caps) {
  let ceiling = hardMax;
  for (const cap of caps) {
    if (cap == null) continue;
    ceiling = Math.min(ceiling, cap);
  }
  return Math.max(0, Math.floor(ceiling));
}

function readSelectorMap(raw, maxKeys) {
  if (raw == null) return {};
  if (!isPlainObject(raw)) throw new WebCollectorError("selectors 必须是普通对象。", { code: "invalid_selectors" });
  const keys = Object.keys(raw);
  if (keys.length > maxKeys) {
    throw new WebCollectorError(`selectors 最多 ${maxKeys} 个字段。`, { code: "invalid_selectors" });
  }
  const out = Object.create(null);
  for (const key of keys) {
    if (FORBIDDEN_SELECTOR_KEYS.has(key) || !SELECTOR_KEY.test(key)) {
      throw new WebCollectorError("selectors 含非法字段名。", { code: "invalid_selectors" });
    }
    const value = raw[key];
    if (typeof value !== "string" || !value.trim() || value.length > 300 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new WebCollectorError("selectors 的值必须是 CSS 选择器字符串。", { code: "invalid_selectors" });
    }
    out[key] = value.trim();
  }
  return out;
}

function mergeSelectorMaps(remote, local, maxKeys) {
  const merged = Object.create(null);
  for (const source of [remote, local]) {
    const map = readSelectorMap(source, maxKeys);
    for (const key of Object.keys(map)) merged[key] = map[key];
  }
  const keys = Object.keys(merged);
  if (keys.length > maxKeys) {
    throw new WebCollectorError(`selectors 最多 ${maxKeys} 个字段。`, { code: "invalid_selectors" });
  }
  const plain = {};
  for (const key of keys) plain[key] = merged[key];
  return plain;
}

export function normalizeCollectorParams(params = {}, paramsCap = {}, remotePayload = null) {
  const source = isPlainObject(params) ? params : {};
  const cap = isPlainObject(paramsCap) ? paramsCap : {};
  const remote = isPlainObject(remotePayload) ? remotePayload : {};
  const remoteLimits = isPlainObject(remote.limits) ? remote.limits : {};
  const checked = validateCollectorUrl(source.url ?? remote.url, cap);
  if (!checked.ok) throw new WebCollectorError(checked.error, { code: checked.code });

  const requestedMode = source.extractMode ?? remote.extractMode;
  const extractMode = WEB_COLLECTOR_MODES.includes(requestedMode) ? requestedMode : "text";
  const maxWaitMs = clampCeiling(
    WEB_COLLECTOR_LIMITS.maxWaitMs,
    finiteNumber(cap.maxWaitMs),
    finiteNumber(remoteLimits.maxWaitMs),
  );
  const requestedWait = finiteNumber(source.waitMs)
    ?? finiteNumber(remoteLimits.defaultWaitMs ?? remoteLimits.waitMs)
    ?? WEB_COLLECTOR_LIMITS.defaultWaitMs;
  const waitMs = Math.min(maxWaitMs, Math.max(0, Math.floor(requestedWait)));

  const maxCharsCeiling = clampCeiling(
    WEB_COLLECTOR_LIMITS.maxCharsCap,
    finiteNumber(cap.maxChars),
    finiteNumber(remoteLimits.maxCharsCap ?? remoteLimits.maxChars),
  );
  const charsFloor = Math.min(100, maxCharsCeiling);
  const requestedChars = finiteNumber(source.maxChars)
    ?? finiteNumber(remoteLimits.defaultMaxChars)
    ?? WEB_COLLECTOR_LIMITS.defaultMaxChars;
  const maxChars = Math.min(Math.max(charsFloor, maxCharsCeiling), Math.max(charsFloor, Math.floor(requestedChars)));

  const maxSelectors = clampCeiling(
    WEB_COLLECTOR_LIMITS.maxSelectors,
    finiteNumber(cap.maxSelectors),
    finiteNumber(remoteLimits.maxSelectors),
  ) || WEB_COLLECTOR_LIMITS.maxSelectors;
  const selectorCap = Math.min(WEB_COLLECTOR_LIMITS.maxSelectors, Math.max(1, maxSelectors));
  const selectors = mergeSelectorMaps(remote.selectors, source.selectors, selectorCap);
  if (extractMode === "selectors" && Object.keys(selectors).length === 0) {
    throw new WebCollectorError("selectors 模式需要至少一个选择器。", { code: "invalid_selectors" });
  }

  const reuseOpenTab = source.reuseOpenTab === true;
  if (source.closeTab != null && typeof source.closeTab !== "boolean") {
    throw new WebCollectorError("closeTab 必须是布尔值。", { code: "invalid_params" });
  }
  const closeTab = typeof source.closeTab === "boolean" ? source.closeTab : !reuseOpenTab;

  return {
    url: checked.url,
    extractMode,
    waitMs,
    maxChars,
    selectors,
    closeTab,
    reuseOpenTab,
    maxLinks: clampCeiling(WEB_COLLECTOR_LIMITS.maxLinks, finiteNumber(remoteLimits.maxLinks)),
    maxTableRows: clampCeiling(WEB_COLLECTOR_LIMITS.maxTableRows, finiteNumber(remoteLimits.maxTableRows)),
  };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw new WebCollectorError("采集已取消。", { code: "aborted" });
}

function defaultWait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WebCollectorError("采集已取消。", { code: "aborted" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new WebCollectorError("采集已取消。", { code: "aborted" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function originPattern(url) {
  return hostPatternFromUrl(url);
}

async function ensureHostPermission(url, { permissions, headless }) {
  const pattern = originPattern(url);
  if (!pattern) {
    throw new WebCollectorError("目标地址无法构造站点权限模式。", { code: "invalid_url" });
  }
  if (typeof permissions?.contains !== "function") {
    throw new WebCollectorError(
      headless ? "无头模式缺少目标网站访问权限，已跳过授权弹窗。" : "缺少目标网站访问权限。",
      { code: "missing_permission" },
    );
  }
  let granted = false;
  try {
    granted = await permissions.contains({ origins: [pattern] }) === true;
  } catch {
    granted = false;
  }
  if (granted) return;
  if (headless || typeof permissions?.request !== "function") {
    throw new WebCollectorError(
      headless ? "无头模式缺少目标网站访问权限，已跳过授权弹窗。" : "缺少目标网站访问权限。",
      { code: "missing_permission" },
    );
  }
  let accepted = false;
  try {
    accepted = await permissions.request({ origins: [pattern] }) === true;
  } catch {
    accepted = false;
  }
  if (!accepted) throw new WebCollectorError("未授予目标网站访问权限。", { code: "permission_denied" });
}

async function readTab(tabs, tabId) {
  if (typeof tabs.get === "function") return tabs.get(tabId);
  if (typeof tabs.query !== "function") return null;
  const open = await tabs.query({});
  return (Array.isArray(open) ? open : []).find(tab => tab?.id === tabId) || null;
}

async function findReusableTab(tabs, href) {
  if (typeof tabs.query !== "function") return null;
  const open = await tabs.query({});
  const list = Array.isArray(open) ? open : [];
  return list.find(tab => tab?.url === href) || null;
}

async function waitForComplete(tabs, tabId, { wait, signal }) {
  const deadline = Date.now() + 20_000;
  let latest = null;
  while (true) {
    throwIfAborted(signal);
    latest = await readTab(tabs, tabId);
    if (!latest) throw new WebCollectorError("标签页已关闭。", { code: "tab_closed" });
    if (latest.status == null || latest.status === "complete") return latest;
    if (Date.now() >= deadline) throw new WebCollectorError("页面加载超时。", { code: "load_timeout" });
    await wait(50, signal);
  }
}

function readInjection(injected) {
  if (Array.isArray(injected)) return injected[0]?.result ?? injected[0] ?? null;
  if (injected && typeof injected === "object" && Object.hasOwn(injected, "result")) return injected.result;
  return injected ?? null;
}

function trimLoneSurrogate(text) {
  if (!text) return "";
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) return text.slice(0, -1);
  return text;
}

function jsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function limitDataChars(data, maxChars) {
  if (typeof data === "string") {
    if (data.length <= maxChars) return { data, truncated: false };
    return { data: trimLoneSurrogate(data.slice(0, maxChars)), truncated: true };
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(data) ?? "";
  } catch {
    return { data: null, truncated: true };
  }
  if (serialized.length <= maxChars) return { data, truncated: false };
  if (Array.isArray(data)) {
    const kept = [];
    for (const item of data) {
      const next = kept.concat([item]);
      if (JSON.stringify(next).length > maxChars) break;
      kept.push(item);
    }
    return { data: kept, truncated: true };
  }
  if (data && typeof data === "object") {
    const out = {};
    let truncated = false;
    for (const key of Object.keys(data)) {
      const value = data[key];
      out[key] = value;
      if (JSON.stringify(out).length <= maxChars) continue;
      truncated = true;
      if (typeof value === "string") {
        const overhead = JSON.stringify({ ...out, [key]: "" }).length;
        const room = Math.max(0, maxChars - (overhead - 2));
        out[key] = trimLoneSurrogate(value.slice(0, room));
        if (JSON.stringify(out).length > maxChars) delete out[key];
      } else {
        delete out[key];
      }
      break;
    }
    return { data: out, truncated };
  }
  return { data: null, truncated: true };
}

function emptyLike(value) {
  if (typeof value === "string") return "";
  if (Array.isArray(value)) return [];
  if (value && typeof value === "object") return {};
  return null;
}

function fitResultBytes(result, maxBytes) {
  if (jsonBytes(result) <= maxBytes) return result;
  const next = { ...result, truncated: true };
  const value = result.data;
  if (typeof value === "string") {
    let lo = 0;
    let hi = value.length;
    let best = "";
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      next.data = trimLoneSurrogate(value.slice(0, mid));
      if (jsonBytes(next) <= maxBytes) {
        best = next.data;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    next.data = best;
    return next;
  }
  if (Array.isArray(value)) {
    let lo = 0;
    let hi = value.length;
    let best = [];
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      next.data = value.slice(0, mid);
      if (jsonBytes(next) <= maxBytes) {
        best = next.data;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    next.data = best;
    return next;
  }
  next.data = emptyLike(value);
  next.title = "";
  if (jsonBytes(next) > maxBytes) next.finalUrl = String(next.url || "").slice(0, 200);
  return next;
}

function packResult({ url, finalUrl, title, extractMode, data, truncated, maxChars }) {
  const limited = limitDataChars(data, maxChars);
  const result = {
    ok: true,
    flowId: WEB_COLLECTOR_FLOW_ID,
    url,
    finalUrl,
    title: String(title || "").slice(0, 500),
    collectedAt: new Date().toISOString(),
    extractMode,
    data: limited.data,
    truncated: Boolean(truncated || limited.truncated),
  };
  return fitResultBytes(result, FLOW_TASK_DEFAULTS.maxResultBytes);
}

/**
 * 固定在扩展包内的只读提取函数。只能通过 executeScript 的 func 传入，
 * 不能改成远程字符串或脚本。
 */
export function extractPageSnapshot(spec) {
  const expectedOrigin = typeof spec?.expectedOrigin === "string" ? spec.expectedOrigin : "";
  const expectedUrl = typeof spec?.expectedUrl === "string" ? spec.expectedUrl : "";
  const finalUrl = String(location.href || "");
  if (expectedOrigin || expectedUrl) {
    let parsedActual = null;
    try { parsedActual = new URL(finalUrl); } catch { parsedActual = null; }
    const actualOrigin = parsedActual ? parsedActual.origin : String(location.origin || "");
    if (expectedOrigin && actualOrigin !== expectedOrigin) {
      return { originMismatch: true, finalUrl, title: "", data: "", truncated: false };
    }
    if (expectedUrl) {
      let actualComparable = finalUrl.split("#")[0];
      if (parsedActual) actualComparable = `${parsedActual.origin}${parsedActual.pathname}${parsedActual.search}`;
      let expectedComparable = expectedUrl.split("#")[0];
      try {
        const parsedExpected = new URL(expectedUrl);
        expectedComparable = `${parsedExpected.origin}${parsedExpected.pathname}${parsedExpected.search}`;
      } catch {
        // Keep raw fallback string.
      }
      if (actualComparable !== expectedComparable) {
        return { urlMismatch: true, finalUrl, title: "", data: "", truncated: false };
      }
    }
  }
  const maxTimeOrigin = Number(spec?.maxDocumentTimeOrigin);
  if (Number.isFinite(maxTimeOrigin)) {
    const pagePerfNow = typeof performance?.now === "function" ? performance.now() : Number.NaN;
    const docWallCreated = Number.isFinite(pagePerfNow)
      ? Date.now() - pagePerfNow
      : (typeof performance?.timeOrigin === "number" ? performance.timeOrigin : Number.NaN);
    if (Number.isFinite(docWallCreated) && docWallCreated > maxTimeOrigin) {
      return { documentReloaded: true, finalUrl, title: "", data: "", truncated: false };
    }
  }
  const mode = spec && spec.extractMode;
  const maxChars = Math.max(0, Number(spec && spec.maxChars) || 0);
  const maxLinks = Math.max(0, Number(spec && spec.maxLinks) || 0);
  const maxTableRows = Math.max(0, Number(spec && spec.maxTableRows) || 0);
  const selectors = spec && spec.selectors && typeof spec.selectors === "object" ? spec.selectors : {};
  const title = document.title || "";
  let data = null;
  let truncated = false;
  if (mode === "links") {
    const links = [];
    const nodes = document.querySelectorAll("a[href]");
    for (const node of nodes) {
      if (links.length >= maxLinks) {
        truncated = true;
        break;
      }
      let href = "";
      try { href = node.href || ""; } catch { href = ""; }
      if (!href || /^\s*javascript:/i.test(href) || /^\s*data:/i.test(href)) continue;
      const text = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300);
      links.push({ href, text });
    }
    data = links;
  } else if (mode === "table") {
    const rows = [];
    const rowNodes = document.querySelectorAll("table tr");
    for (const row of rowNodes) {
      if (rows.length >= maxTableRows) {
        truncated = true;
        break;
      }
      const cells = [];
      const cellNodes = row.querySelectorAll("th,td");
      for (const cell of cellNodes) {
        cells.push((cell.innerText || cell.textContent || "").replace(/\s+/g, " ").trim().slice(0, 500));
      }
      rows.push(cells);
    }
    data = rows;
  } else if (mode === "selectors") {
    const out = {};
    const keys = Object.keys(selectors);
    for (const key of keys) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const selector = selectors[key];
      if (typeof selector !== "string" || !selector.trim()) {
        out[key] = null;
        continue;
      }
      try {
        const node = document.querySelector(selector);
        const text = node ? (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim() : "";
        if (text.length > maxChars) truncated = true;
        out[key] = node ? text.slice(0, maxChars) : null;
      } catch {
        out[key] = null;
      }
    }
    data = out;
  } else {
    const root = document.querySelector("article") || document.querySelector("main") || document.body;
    const text = ((root && (root.innerText || root.textContent)) || "").replace(/\s+/g, " ").trim();
    truncated = text.length > maxChars;
    data = text.slice(0, maxChars);
  }
  return { title, finalUrl, data, truncated };
}

export async function runWebPageCollector(params, opts = {}) {
  const paramsCap = opts.paramsCap ?? {};
  const normalized = normalizeCollectorParams(params, paramsCap, opts.remotePayload ?? null);
  const tabs = opts.tabs ?? globalThis.chrome?.tabs;
  const scripting = opts.scripting ?? globalThis.chrome?.scripting;
  const permissions = opts.permissions ?? globalThis.chrome?.permissions;
  const webNavigation = opts.webNavigation ?? globalThis.chrome?.webNavigation;
  const wait = opts.wait ?? defaultWait;
  const signal = opts.signal ?? null;
  const headless = opts.headless === true;
  throwIfAborted(signal);
  await ensureHostPermission(new URL(normalized.url), { permissions, headless });
  throwIfAborted(signal);
  if (typeof tabs?.create !== "function" || typeof scripting?.executeScript !== "function") {
    throw new WebCollectorError("当前环境无法打开页面或执行只读提取。", { code: "missing_api" });
  }

  let createdId = null;
  try {
    let tabId = null;
    if (normalized.reuseOpenTab) {
      const existing = await findReusableTab(tabs, normalized.url);
      if (existing?.id != null) tabId = existing.id;
    }
    if (tabId == null) {
      const created = await tabs.create({ url: normalized.url, active: false });
      createdId = created?.id ?? null;
      tabId = createdId;
      if (tabId == null) throw new WebCollectorError("无法打开后台标签页。", { code: "tab_create_failed" });
    }
    const tab = await waitForComplete(tabs, tabId, { wait, signal });
    throwIfAborted(signal);
    if (tab?.url) {
      const preCheck = validateCollectorUrl(tab.url, paramsCap);
      if (!preCheck.ok) {
        throw new WebCollectorError(`页面跳转目标被拒绝：${preCheck.error}`, { code: preCheck.code });
      }
    }
    if (normalized.waitMs > 0) await wait(normalized.waitMs, signal);
    throwIfAborted(signal);
    const initialUrl = new URL(normalized.url);
    const hasTabReadApi = typeof tabs?.get === "function" || typeof tabs?.query === "function";
    const readSettledTab = async (missingMsg) => {
      const checkedBeforeRead = (opts.now ?? Date.now)();
      const snapshotTab = await readTab(tabs, tabId);
      const urlText = snapshotTab?.url || "";
      if (!urlText) {
        if (hasTabReadApi) throw new WebCollectorError(missingMsg, { code: "missing_permission" });
        return { tab: snapshotTab, urlText: "", checkedBeforeRead };
      }
      if (snapshotTab?.status === "loading" || snapshotTab?.pendingUrl) {
        throw new WebCollectorError("页面正在重新加载或跳转，已中止采集。", { code: "redirect_changed" });
      }
      return { tab: snapshotTab, urlText, checkedBeforeRead };
    };
    const firstRead = await readSettledTab("无法确认当前标签页地址，已中止采集。");
    const verifyDestination = rawUrl => {
      const check = validateCollectorUrl(rawUrl, paramsCap);
      if (!check.ok) {
        throw new WebCollectorError(`页面跳转目标被拒绝：${check.error}`, { code: check.code });
      }
      return new URL(check.url);
    };
    let verifiedUrl = firstRead.urlText ? verifyDestination(firstRead.urlText) : initialUrl;
    let maxDocumentTimeOrigin = firstRead.checkedBeforeRead;
    if (verifiedUrl.origin !== initialUrl.origin) {
      await ensureHostPermission(verifiedUrl, { permissions, headless });
      throwIfAborted(signal);
      if (hasTabReadApi) {
        const postAuthRead = await readSettledTab("授权后无法确认当前标签页地址，已中止采集。");
        const postAuthUrl = verifyDestination(postAuthRead.urlText);
        if (postAuthUrl.origin !== verifiedUrl.origin) {
          throw new WebCollectorError("授权期间页面再次跨源跳转，已中止采集。", { code: "redirect_changed" });
        }
        verifiedUrl = postAuthUrl;
        maxDocumentTimeOrigin = postAuthRead.checkedBeforeRead;
      }
    }
    const comparableUrl = (urlObj) => `${urlObj.origin}${urlObj.pathname}${urlObj.search}`;
    let documentId = "";
    if (typeof webNavigation?.getFrame === "function") {
      try {
        const frame = await webNavigation.getFrame({ tabId, frameId: 0 });
        throwIfAborted(signal);
        if (frame?.url) {
          const frameUrl = verifyDestination(frame.url);
          if (comparableUrl(frameUrl) !== comparableUrl(verifiedUrl)) {
            throw new WebCollectorError("页面在采集前发生跳转，已中止采集。", { code: "redirect_changed" });
          }
        }
        if (typeof frame?.documentId === "string" && frame.documentId) {
          documentId = frame.documentId;
        }
      } catch (err) {
        if (err instanceof WebCollectorError || err?.name === "AbortError") throw err;
        documentId = "";
      }
    }
    throwIfAborted(signal);
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId };
    const injected = await scripting.executeScript({
      target,
      func: extractPageSnapshot,
      args: [{
        extractMode: normalized.extractMode,
        selectors: normalized.selectors,
        maxChars: normalized.maxChars,
        maxLinks: normalized.maxLinks,
        maxTableRows: normalized.maxTableRows,
        expectedOrigin: verifiedUrl.origin,
        expectedUrl: comparableUrl(verifiedUrl),
        ...(documentId ? {} : { maxDocumentTimeOrigin }),
      }],
    });
    const snapshot = readInjection(injected) || {};
    if (snapshot.originMismatch === true || snapshot.urlMismatch === true || snapshot.documentReloaded === true) {
      throw new WebCollectorError("页面在采集前发生跳转或重新加载，已中止提取。", { code: "redirect_changed" });
    }
    const finalUrl = String(snapshot.finalUrl || verifiedUrl.href || normalized.url);
    const finalCheck = validateCollectorUrl(finalUrl, paramsCap);
    if (!finalCheck.ok) {
      throw new WebCollectorError(`页面最终地址被拒绝：${finalCheck.error}`, { code: finalCheck.code });
    }
    return packResult({
      url: normalized.url,
      finalUrl: finalCheck.url,
      title: snapshot.title || tab?.title || "",
      extractMode: normalized.extractMode,
      data: snapshot.data ?? null,
      truncated: snapshot.truncated === true,
      maxChars: normalized.maxChars,
    });
  } finally {
    if (createdId != null && normalized.closeTab) {
      try {
        await tabs.remove?.(createdId);
      } catch {
        // 清理失败时仍把原始错误抛回调用方。
      }
    }
  }
}
