#!/usr/bin/env node
/**
 * 把 PageLens 目录里的全部工作流幂等登记到 ai-agent-node
 * `/api/ops/pagelens-flows/*`，并发布声明式载荷。
 *
 * 工作流清单只从 extension/flows/catalog.js 的 workflowPlatforms 收集，
 * 再补上未写入该目录的 daily-operations。product-capture 跨平台只登记一次。
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalizeJson } from "../extension/lib/flow-release/contract.js";
import { workflowPlatforms } from "../extension/flows/catalog.js";
import { XHS_REMOTE_SELECTOR_KEYS } from "../extension/flows/xiaohongshu/remote-config.js";

const FLOW_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const INDUSTRY_CODE_RE = /^[0-9]{1,8}$/;
const MAX_INLINE_FLOW_PAYLOAD_BYTES = 256 * 1024;
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "flowId",
  "implVersion",
  "ui",
  "selectors",
  "copy",
  "limits",
  "featureFlags",
  "params",
  "meta",
  "xhs",
]);
const BANNED_KEYS = new Set(["script", "code", "eval", "function", "js", "wasm"]);
const BANNED_SNIPPETS = ["javascript:", "<script", "new function(", "eval("];
const DAILY_FLOW_ID = "daily-operations";
const WEB_PAGE_COLLECTOR_FLOW_ID = "web-page-collector";
const DAILY_TITLE = "每日运营数据";
const DAILY_DESCRIPTION = "汇总多平台店铺每日核心运营指标并生成日报。";
const DEFAULT_VERSION = "1.0.0";
const DEFAULT_SHELL_MIN_VERSION = "0.12.0";
const DEFAULT_XHS_PARAMS_CAP = Object.freeze({
  maxPerRun: 5,
  allowPrefill: false,
  allowLiveSend: false,
});

const XHS_SELECTOR_VALUES = Object.freeze({
  searchInput: "input.search-input",
  searchButton: "button.search-icon",
  sortControl: "div.filter > button.sort",
  feeds: "section.feeds",
  noteCard: "section.note-item",
  noteLink: "a.cover",
  noteTitle: "a.title span",
  authorName: "span.author .name",
  commentItem: "div.comment-item",
  commentInput: "div.comment-input p",
  commentSend: "button.comment-send",
  replyButton: "button.reply",
  dmInput: "div.dm-input p",
  dmSend: "button.dm-send",
  loginWall: "div.login-container",
  captcha: "div.captcha-modal",
});

const XHS_TEMPLATES = Object.freeze([
  "你好，看到你在关注这个话题，方便交流一下你最卡的一步吗？",
  "哈喽，刚刷到你的留言，如果你需要对比思路可以直接在小红书聊。",
  "你好，看到你对这篇笔记里的做法感兴趣，有想了解的细节随时问我。",
]);

function fail(message) {
  throw new Error(message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateFlowId(id) {
  return typeof id === "string" && FLOW_ID_RE.test(id);
}

function assertSemver(value, name) {
  if (typeof value !== "string" || !SEMVER_RE.test(value.trim())) fail(`${name} 必须是语义化版本`);
  return value.trim();
}

function containsExecutable(text) {
  const folded = text.toLowerCase();
  return BANNED_SNIPPETS.some((snippet) => folded.includes(snippet));
}

function coerceSchemaVersion(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

function walkValue(value, schemaVersion, path) {
  if (value === null || typeof value === "boolean") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return `载荷含不支持的值 (${path})`;
    return null;
  }
  if (typeof value === "string") return containsExecutable(value) ? "载荷含可执行脚本特征" : null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = walkValue(value[i], schemaVersion, `${path}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (!isPlainObject(value)) return `载荷含不支持的值 (${path})`;
  for (const key of Object.keys(value)) {
    if (BANNED_KEYS.has(key.toLowerCase())) return `不允许的可执行字段: ${key}`;
    if (schemaVersion !== undefined && key === "schemaVersion") {
      const declared = coerceSchemaVersion(value[key]);
      if (declared !== schemaVersion) return "schemaVersion 不匹配";
    }
    const err = walkValue(value[key], schemaVersion, `${path}.${key}`);
    if (err) return err;
  }
  return null;
}

function checkLimitNumbers(value, path) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = checkLimitNumbers(value[i], `${path}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      const err = checkLimitNumbers(value[key], `${path}.${key}`);
      if (err) return err;
    }
    return null;
  }
  if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) {
    return `limits 中的数字必须是有限非负数 (${path})`;
  }
  return null;
}

/** 与 ai-agent-node validateDeclarativePayload 同一套白名单与拒绝规则。 */
export function validateDeclarativePayload(raw, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_INLINE_FLOW_PAYLOAD_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) return { ok: false, error: "maxBytes 不合法" };
  if (opts.schemaVersion !== undefined && (!Number.isInteger(opts.schemaVersion) || opts.schemaVersion < 1)) {
    return { ok: false, error: "schemaVersion 不合法" };
  }
  let parsed;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > maxBytes) return { ok: false, error: "载荷超过 256 KiB 上限" };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "载荷不是合法 JSON" };
    }
  } else {
    parsed = raw;
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "载荷必须是 JSON 对象" };
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) return { ok: false, error: `不允许的顶层字段: ${key}` };
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "flowId") && !validateFlowId(String(parsed.flowId ?? ""))) {
    return { ok: false, error: "flowId 不合法" };
  }
  if (parsed.flowId !== undefined && typeof parsed.flowId !== "string") return { ok: false, error: "flowId 不合法" };
  const walked = walkValue(parsed, opts.schemaVersion, "payload");
  if (walked) return { ok: false, error: walked };
  if (parsed.limits !== undefined) {
    if (!isPlainObject(parsed.limits)) return { ok: false, error: "limits 必须是对象" };
    const limitsError = checkLimitNumbers(parsed.limits, "limits");
    if (limitsError) return { ok: false, error: limitsError };
  }
  let canonical;
  try {
    canonical = canonicalizeJson(parsed);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "载荷无法规范化" };
  }
  const buffer = Buffer.from(canonical, "utf8");
  if (buffer.length > maxBytes) return { ok: false, error: "载荷超过 256 KiB 上限" };
  return {
    ok: true,
    canonicalJson: canonical,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    sizeBytes: buffer.length,
    parsed,
  };
}

function xhsSelectors() {
  const selectors = {};
  for (const key of XHS_REMOTE_SELECTOR_KEYS) {
    const value = XHS_SELECTOR_VALUES[key];
    if (!value) fail(`缺少小红书声明式选择器: ${key}`);
    selectors[key] = value;
  }
  return selectors;
}

export function collectAllPagelensFlows() {
  const byId = new Map();
  for (const platform of workflowPlatforms) {
    const platformId = String(platform?.id || "").trim();
    if (!platformId) fail("workflowPlatforms 含空平台 id");
    for (const feature of platform.features || []) {
      const flowId = String(feature?.id || "").trim();
      if (!validateFlowId(flowId)) fail(`工作流 id 不合法: ${flowId || "(空)"}`);
      const title = String(feature?.name || "").trim();
      const description = String(feature?.description || "").trim();
      if (!title) fail(`${flowId} 缺少标题`);
      const existing = byId.get(flowId);
      if (existing) {
        if (!existing.platforms.includes(platformId)) existing.platforms.push(platformId);
        continue;
      }
      byId.set(flowId, {
        flowId,
        title,
        description,
        platform: platformId,
        platforms: [platformId],
      });
    }
  }
  for (const flow of byId.values()) {
    if (flow.platforms.length > 1) flow.platform = "multi";
  }
  const catalogPlatformIds = [];
  for (const platform of workflowPlatforms) {
    const platformId = String(platform.id || "").trim();
    if (platformId && !catalogPlatformIds.includes(platformId)) catalogPlatformIds.push(platformId);
  }
  const daily = byId.get(DAILY_FLOW_ID) || {
    flowId: DAILY_FLOW_ID,
    platforms: catalogPlatformIds.slice(),
  };
  daily.title = DAILY_TITLE;
  daily.description = DAILY_DESCRIPTION;
  daily.platform = "multi";
  if (!Array.isArray(daily.platforms) || daily.platforms.length === 0) {
    daily.platforms = catalogPlatformIds.slice();
  }
  byId.set(DAILY_FLOW_ID, daily);
  return [...byId.values()];
}

export function buildDeclarativePayload(flow, options = {}) {
  if (!flow || !validateFlowId(flow.flowId)) fail("buildDeclarativePayload 需要合法 flowId");
  const version = assertSemver(String(options.version || DEFAULT_VERSION), "version");
  const platforms = Array.isArray(flow.platforms) ? flow.platforms.map((item) => String(item)) : [];
  const platform = String(flow.platform || (platforms.length > 1 ? "multi" : platforms[0] || ""));
  const payload = {
    flowId: flow.flowId,
    implVersion: version,
    ui: {
      title: String(flow.title || ""),
      description: String(flow.description || ""),
      platform,
      platforms,
    },
    featureFlags: { managedRemote: true },
    limits: flow.flowId === "xhs-lead-discovery"
      ? { maxNotes: 8 }
      : flow.flowId === WEB_PAGE_COLLECTOR_FLOW_ID
        ? { maxChars: 20000, maxWaitMs: 15000 }
        : { maxItems: 100 },
    meta: {
      version,
      managedBy: "ai-agent-node",
      platform: flow.flowId === "xhs-lead-discovery" ? "xiaohongshu" : platform,
    },
  };
  if (flow.flowId === "xhs-lead-discovery") {
    payload.selectors = xhsSelectors();
    payload.copy = { templates: [...XHS_TEMPLATES] };
  }
  const checked = validateDeclarativePayload(payload, { schemaVersion: 1 });
  if (!checked.ok) fail(`${flow.flowId} 声明式载荷未通过校验: ${checked.error}`);
  return payload;
}

export function parseGrantScope(raw) {
  const text = String(raw ?? "").trim();
  const parts = text.split(":");
  if (parts.length < 4) fail(`--grant-scope 需要 tenantId:userId:identify:edition，收到 ${text || "(空)"}`);
  const tenantId = parts[0].trim();
  const userId = parts[1].trim();
  const identify = parts[2].trim();
  const edition = parts.slice(3).join(":").trim();
  if (!tenantId || !userId || !edition) fail("--grant-scope 的 tenantId、userId、edition 不能为空");
  if (identify !== "0" && identify !== "1") fail("--grant-scope 的 identify 只能是 0 或 1");
  return { tenantId, userId, identify, edition };
}

function takeArg(argv, index, flag) {
  const value = argv[index];
  if (value == null || value.startsWith("--")) fail(`${flag} 缺少参数`);
  return value;
}

export function parseSyncCli(argv) {
  const options = {
    grantScopes: [],
    insecure: false,
    dryRun: false,
    channel: "prod",
    rollout: 100,
    version: DEFAULT_VERSION,
    shellMinVersion: DEFAULT_SHELL_MIN_VERSION,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--base-url":
        options.baseUrl = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--token":
        options.token = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--cookie":
        options.cookie = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--industry-code":
        options.industryCode = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--insecure":
        options.insecure = true;
        break;
      case "--only-flows":
        options.onlyFlows = takeArg(argv, i + 1, arg).split(",").map((item) => item.trim()).filter(Boolean);
        i += 1;
        break;
      case "--exclude-flows":
        options.excludeFlows = takeArg(argv, i + 1, arg).split(",").map((item) => item.trim()).filter(Boolean);
        i += 1;
        break;
      case "--cross-border-only":
        options.crossBorderOnly = true;
        break;
      case "--shell-only":
        options.shellOnly = true;
        break;
      case "--version":
        options.version = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--shell-min-version":
        options.shellMinVersion = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--min-required-version":
        options.minRequiredVersion = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--download-url":
        options.downloadUrl = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--changelog":
        options.changelog = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--upload-zip":
        options.uploadZip = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--channel":
        options.channel = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--rollout":
        options.rollout = Number(takeArg(argv, i + 1, arg));
        i += 1;
        break;
      case "--grant-scope":
        options.grantScopes.push(parseGrantScope(takeArg(argv, i + 1, arg)));
        i += 1;
        break;
      case "--max-channel":
        options.maxChannel = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--xhs-params-cap":
        options.xhsParamsCap = JSON.parse(takeArg(argv, i + 1, arg));
        i += 1;
        break;
      case "--register-shell":
        options.registerShell = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        fail(`未知参数: ${arg}`);
    }
  }
  return options;
}

function normalizeOptions(options = {}) {
  const version = assertSemver(String(options.version || DEFAULT_VERSION), "version");
  const shellMinVersion = assertSemver(String(options.shellMinVersion || DEFAULT_SHELL_MIN_VERSION), "shellMinVersion");
  const channel = String(options.channel || "prod").trim();
  if (channel !== "dev" && channel !== "prod") fail("channel 只能是 dev 或 prod");
  const rollout = options.rollout == null ? 100 : options.rollout;
  if (typeof rollout !== "number" || !Number.isInteger(rollout) || rollout < 0 || rollout > 100) {
    fail("rollout 必须是 0..100 的整数");
  }
  const maxChannel = String(options.maxChannel || "prod").trim();
  if (maxChannel !== "dev" && maxChannel !== "prod") fail("maxChannel 只能是 dev 或 prod");
  let industryCode;
  if (options.industryCode != null && String(options.industryCode).trim() !== "") {
    industryCode = String(options.industryCode).trim();
    if (!INDUSTRY_CODE_RE.test(industryCode)) fail("--industry-code <code:6> 必须是 1-8 位数字");
  }
  const xhsParamsCap = options.xhsParamsCap == null ? { ...DEFAULT_XHS_PARAMS_CAP } : options.xhsParamsCap;
  if (!isPlainObject(xhsParamsCap)) fail("--xhs-params-cap 必须是 JSON 对象");
  const onlyFlows = options.onlyFlows == null
    ? null
    : (Array.isArray(options.onlyFlows) ? options.onlyFlows : String(options.onlyFlows).split(","))
      .map((item) => String(item).trim())
      .filter(Boolean);
  const excludeFlows = options.excludeFlows == null
    ? []
    : (Array.isArray(options.excludeFlows) ? options.excludeFlows : String(options.excludeFlows).split(","))
      .map((item) => String(item).trim())
      .filter(Boolean);
  const crossBorderOnly = Boolean(options.crossBorderOnly);
  const shellOnly = Boolean(options.shellOnly);
  const grantScopes = (options.grantScopes || []).map((scope) => (
    typeof scope === "string" ? parseGrantScope(scope) : scope
  ));
  for (const scope of grantScopes) {
    if (!scope || typeof scope.tenantId !== "string" || !scope.tenantId.trim()) fail("grant-scope 缺少 tenantId");
    if (typeof scope.userId !== "string" || !scope.userId.trim()) fail("grant-scope 缺少 userId");
    if (scope.identify !== "0" && scope.identify !== "1") fail("grant-scope 的 identify 只能是 0 或 1");
    if (typeof scope.edition !== "string" || !scope.edition.trim()) fail("grant-scope 缺少 edition");
  }
  let minRequiredVersion;
  if (options.minRequiredVersion != null && String(options.minRequiredVersion).trim() !== "") {
    minRequiredVersion = assertSemver(String(options.minRequiredVersion), "minRequiredVersion");
  }
  let downloadUrl;
  if (options.downloadUrl != null && String(options.downloadUrl).trim() !== "") {
    downloadUrl = assertShellDownloadUrl(String(options.downloadUrl));
  }
  const changelog = options.changelog == null ? undefined : String(options.changelog);
  const uploadZip = options.uploadZip == null || String(options.uploadZip).trim() === ""
    ? undefined
    : String(options.uploadZip).trim();
  return {
    ...options,
    version,
    shellMinVersion,
    channel,
    rollout,
    maxChannel,
    industryCode,
    xhsParamsCap,
    onlyFlows,
    excludeFlows,
    crossBorderOnly,
    shellOnly,
    grantScopes,
    dryRun: Boolean(options.dryRun),
    insecure: Boolean(options.insecure),
    schemaVersion: 1,
    minRequiredVersion,
    downloadUrl,
    changelog,
    uploadZip,
  };
}

function selectFlows(all, { onlyFlows, excludeFlows = [], crossBorderOnly = false, shellOnly = false } = {}) {
  if (shellOnly) return [];
  const byId = new Map(all.map((flow) => [flow.flowId, flow]));
  let selected;
  if (!onlyFlows || onlyFlows.length === 0) {
    selected = all.slice();
  } else {
    selected = [];
    const seen = new Set();
    for (const flowId of onlyFlows) {
      if (seen.has(flowId)) continue;
      seen.add(flowId);
      const flow = byId.get(flowId);
      if (!flow) fail(`未知工作流: ${flowId}`);
      selected.push(flow);
    }
  }
  const excluded = new Set(excludeFlows);
  for (const flowId of excluded) {
    if (!byId.has(flowId)) fail(`未知排除工作流: ${flowId}`);
  }
  if (crossBorderOnly) {
    for (const flow of all) {
      if (flow.platform === "xiaohongshu" || flow.platform === "general") excluded.add(flow.flowId);
    }
  }
  return selected.filter((flow) => !excluded.has(flow.flowId));
}

function isCgwEnvelopeFailure(json) {
  if (!isPlainObject(json)) return false;
  if (json.success === false) return true;
  if (json.code === -702 || json.code === "-702") return true;
  const msg = json.msg == null ? "" : String(json.msg).trim();
  if (!msg) return false;
  const data = json.data;
  return !(Array.isArray(data) || isPlainObject(data));
}

function withQuery(path, query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

async function createClient(options) {
  const baseUrl = String(options.baseUrl || "").trim().replace(/\/+$/, "");
  if (!baseUrl) fail("缺少 --base-url");
  if (!options.token && !options.cookie) fail("需要 --token 或 --cookie");
  let dispatcher;
  if (options.insecure) {
    try {
      const undici = await import("undici");
      dispatcher = new undici.Agent({ connect: { rejectUnauthorized: false } });
    } catch {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    }
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  return {
    async close() {
      if (dispatcher && typeof dispatcher.close === "function") await dispatcher.close();
    },
    async request(method, path, body, requestOptions = {}) {
      const headers = { accept: "application/json" };
      const rawBody = requestOptions.rawBody === true;
      if (body !== undefined) {
        headers["content-type"] = rawBody
          ? (requestOptions.contentType || "application/octet-stream")
          : "application/json";
      }
      if (options.token) headers["x-internal-token"] = String(options.token);
      if (options.cookie) headers.cookie = String(options.cookie);
      if (options.industryCode) headers["x-industry-code"] = options.industryCode;
      if (requestOptions.headers) Object.assign(headers, requestOptions.headers);
      const init = { method, headers };
      if (body !== undefined) init.body = rawBody ? body : JSON.stringify(body);
      if (dispatcher) init.dispatcher = dispatcher;
      const response = await fetchImpl(`${baseUrl}${path}`, init);
      const text = await response.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (response.ok && isCgwEnvelopeFailure(json)) {
        fail(`CGW 登录态已失效或网关拒绝：${json.msg || json.code}`);
      }
      if (!response.ok || json?.ok === false) {
        const message = json?.error || text || response.statusText || "请求失败";
        fail(`${method} ${path} -> ${response.status} ${message}`);
      }
      if (!json || !Object.prototype.hasOwnProperty.call(json, "data")) {
        fail(`${method} ${path} 响应缺少 data`);
      }
      return json.data;
    },
  };
}

function sameText(left, right) {
  return String(left ?? "") === String(right ?? "");
}

function enabledRelease(rows, version, channel) {
  const same = (rows || []).filter((row) => row && row.version === version && row.channel === channel);
  return same.find((row) => Number(row.status ?? 1) === 1) || null;
}

function releaseId(row) {
  const id = Number(row?.id);
  if (!Number.isInteger(id) || id <= 0) fail("版本响应缺少 id");
  return id;
}

function activeSigningKeys(rows) {
  const now = Date.now();
  const map = {};
  for (const row of rows || []) {
    const keyId = String(row?.keyId || row?.kid || "").trim();
    const publicKey = String(row?.publicKey || row?.public_key || "").trim();
    const status = row?.status == null ? 1 : Number(row.status);
    if (!keyId || !publicKey || status !== 1) continue;
    if (row.notAfter) {
      const expires = Date.parse(row.notAfter);
      if (Number.isFinite(expires) && expires <= now) continue;
    }
    map[keyId] = publicKey;
  }
  return map;
}

async function loadShellMeta(registerShell) {
  if (registerShell == null || registerShell === "") return null;
  if (typeof registerShell === "string") {
    let text;
    try {
      text = await readFile(registerShell, "utf8");
    } catch (error) {
      fail(`无法读取壳登记文件 ${registerShell}: ${error.message}`);
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      fail(`壳登记文件不是合法 JSON: ${error.message}`);
    }
  }
  if (!isPlainObject(registerShell)) fail("--register-shell 必须是 release-meta.json 路径");
  return registerShell;
}

function firstFilled(...values) {
  for (const value of values) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

function assertShellDownloadUrl(value) {
  const url = String(value || "").trim();
  if (!url) fail("downloadUrl 不能为空");
  if (/^\/api\/pagelens\/flows\/shells\/[0-9a-fA-F]{64}\.zip$/.test(url)) return url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    fail("downloadUrl 必须是 http(s) URL 或 /api/pagelens/flows/shells/<64位hex>.zip");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("downloadUrl 必须是 http(s) URL 或 /api/pagelens/flows/shells/<64位hex>.zip");
  }
  return url;
}

function resolveShellDownloadUrl(meta, options, uploaded) {
  if (options.downloadUrl) return assertShellDownloadUrl(options.downloadUrl);
  const uploadedUrl = uploaded?.downloadUrl || uploaded?.download_url;
  if (uploadedUrl) return assertShellDownloadUrl(uploadedUrl);
  const fromMeta = firstFilled(meta?.downloadUrl, meta?.download_url);
  if (fromMeta) return assertShellDownloadUrl(fromMeta);
  return "";
}

function shellBodyFromMeta(meta, options, uploaded = null, sourceLabel = "release-meta.json") {
  if (!isPlainObject(meta)) fail(`${sourceLabel} 必须是对象`);
  const rawChannel = String(meta.channel || "").trim();
  const channel = rawChannel === "dev" || rawChannel === "prod" ? rawChannel : options.channel;
  const extensionId = String(meta.extensionId || meta.extension_id || "").trim();
  const version = String(meta.version || meta.shellVersion || meta.shell_version || "").trim();
  const minRequiredVersion = assertSemver(
    firstFilled(
      options.minRequiredVersion,
      meta.minRequiredVersion,
      meta.min_required_version,
      options.shellMinVersion,
      DEFAULT_SHELL_MIN_VERSION,
    ),
    "minRequiredVersion",
  );
  const zipSha256 = String(meta.zipSha256 || meta.zip_sha256 || "").trim();
  const sizeBytes = meta.sizeBytes ?? meta.size_bytes;
  if (!extensionId) fail(`${sourceLabel} 缺少 extensionId`);
  assertSemver(version, "shell version");
  if (!/^[0-9a-fA-F]{64}$/.test(zipSha256)) fail(`${sourceLabel} 的 zipSha256 必须是 64 位十六进制`);
  if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
    fail(`${sourceLabel} 的 sizeBytes 必须是非负整数`);
  }
  const body = {
    channel,
    extensionId,
    version,
    minRequiredVersion,
    zipSha256: zipSha256.toLowerCase(),
    sizeBytes,
  };
  const downloadUrl = resolveShellDownloadUrl(meta, options, uploaded);
  if (downloadUrl) body.downloadUrl = downloadUrl;
  const schemaMax = meta.maxSchemaVersion ?? meta.schemaMax ?? meta.schema_max;
  if (schemaMax != null) body.maxSchemaVersion = schemaMax;
  const changelog = options.changelog != null ? options.changelog : meta.changelog;
  if (changelog != null && String(changelog).trim()) body.changelog = String(changelog).trim();
  if (Array.isArray(meta.allowedActions)) body.allowedActions = meta.allowedActions;
  return body;
}

function assertUploadedShaMatchesMeta(uploaded, meta) {
  const uploadedSha = String(uploaded?.zipSha256 || uploaded?.zip_sha256 || "").trim().toLowerCase();
  const metaSha = String(meta?.zipSha256 || meta?.zip_sha256 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(uploadedSha) || uploadedSha !== metaSha) {
    fail(`上传 ZIP 的 zipSha256 与 release-meta.json 不一致: ${uploadedSha || "(空)"} != ${metaSha || "(空)"}`);
  }
}

async function uploadShellZip(client, options) {
  const zipPath = String(options.uploadZip);
  let bytes;
  try {
    bytes = await readFile(zipPath);
  } catch (error) {
    fail(`无法读取壳 ZIP ${zipPath}: ${error.message}`);
  }
  const fileName = basename(zipPath);
  return client.request("POST", "/api/ops/pagelens-flows/shells/upload", bytes, {
    rawBody: true,
    contentType: "application/zip",
    headers: { "x-file-name": encodeURIComponent(fileName) },
  });
}

function shellResult(saved, body, uploaded) {
  return {
    registered: true,
    id: saved?.id ?? null,
    extensionId: body.extensionId,
    version: body.version,
    minRequiredVersion: body.minRequiredVersion,
    downloadUrl: body.downloadUrl || null,
    uploaded: Boolean(uploaded),
  };
}

async function uploadAndRegisterShell(client, options, shellMeta) {
  const uploaded = options.uploadZip ? await uploadShellZip(client, options) : null;
  if (options.uploadZip && !isPlainObject(uploaded)) fail("壳上传响应无效");
  if (shellMeta && uploaded) assertUploadedShaMatchesMeta(uploaded, shellMeta);
  let body;
  if (shellMeta) {
    body = shellBodyFromMeta(shellMeta, options, uploaded);
  } else if (uploaded) {
    body = shellBodyFromMeta({
      channel: options.channel,
      extensionId: uploaded.extensionId || uploaded.extension_id,
      version: uploaded.version,
      zipSha256: uploaded.zipSha256 || uploaded.zip_sha256,
      sizeBytes: uploaded.sizeBytes ?? uploaded.size_bytes,
      downloadUrl: uploaded.downloadUrl || uploaded.download_url,
    }, options, uploaded, "壳上传响应");
  } else {
    return null;
  }
  const saved = await client.request("POST", "/api/ops/pagelens-flows/shells", body);
  return shellResult(saved, body, uploaded);
}

function planShell(options, shellMeta) {
  if (!shellMeta && !options.uploadZip) return null;
  const plan = { registered: false, dryRun: true };
  if (options.uploadZip) {
    plan.uploadZip = options.uploadZip;
    plan.uploadSkipped = true;
  }
  if (shellMeta) {
    const body = shellBodyFromMeta(shellMeta, options);
    plan.body = body;
    plan.extensionId = body.extensionId;
    plan.version = body.version;
    plan.minRequiredVersion = body.minRequiredVersion;
    if (body.downloadUrl) plan.downloadUrl = body.downloadUrl;
    if (body.changelog) plan.changelog = body.changelog;
  } else {
    plan.autoRegister = true;
    plan.minRequiredVersion = options.minRequiredVersion || options.shellMinVersion || DEFAULT_SHELL_MIN_VERSION;
    if (options.downloadUrl) plan.downloadUrl = options.downloadUrl;
    if (options.changelog && String(options.changelog).trim()) plan.changelog = String(options.changelog).trim();
  }
  return plan;
}

function plannedEntry(flow, version) {
  const payload = buildDeclarativePayload(flow, { version });
  const checked = validateDeclarativePayload(payload, { schemaVersion: 1 });
  if (!checked.ok) fail(`${flow.flowId} 声明式载荷未通过校验: ${checked.error}`);
  return {
    flowId: flow.flowId,
    platform: flow.platform,
    platforms: flow.platforms.slice(),
    title: flow.title,
    description: flow.description,
    action: "dry-run",
    sha256: checked.sha256,
  };
}

export async function syncFlowsToAgentNode(rawOptions = {}) {
  const options = normalizeOptions(rawOptions);
  const all = collectAllPagelensFlows();
  const selected = selectFlows(all, {
    onlyFlows: options.onlyFlows,
    excludeFlows: options.excludeFlows,
    crossBorderOnly: options.crossBorderOnly,
    shellOnly: options.shellOnly,
  });
  if (options.dryRun) {
    const shellMeta = await loadShellMeta(options.registerShell);
    return {
      totalFlows: all.length,
      synced: selected.map((flow) => plannedEntry(flow, options.version)),
      entitlementsGranted: 0,
      signingKeys: {},
      dryRun: true,
      channel: options.channel,
      version: options.version,
      rollout: options.rollout,
      shell: planShell(options, shellMeta),
    };
  }

  const client = await createClient(options);
  try {
    const shellMeta = await loadShellMeta(options.registerShell);
    const existingRows = selected.length ? await client.request("GET", "/api/ops/pagelens-flows") : [];
    const existing = new Map();
    for (const row of existingRows || []) {
      const flowId = String(row?.flowId || row?.flow_id || "").trim();
      if (flowId) existing.set(flowId, row);
    }
    const synced = [];
    for (const flow of selected) {
      const payload = buildDeclarativePayload(flow, { version: options.version });
      const checked = validateDeclarativePayload(payload, { schemaVersion: options.schemaVersion });
      if (!checked.ok) fail(`${flow.flowId} 声明式载荷未通过校验: ${checked.error}`);
      const current = existing.get(flow.flowId);
      let flowAction = "unchanged";
      if (!current) {
        await client.request("POST", "/api/ops/pagelens-flows", {
          flowId: flow.flowId,
          platform: flow.platform,
          title: flow.title,
          description: flow.description,
          payloadKind: "declarative",
        });
        flowAction = "created";
      } else if (!sameText(current.title, flow.title) || !sameText(current.description, flow.description)) {
        await client.request("PATCH", `/api/ops/pagelens-flows/${encodeURIComponent(flow.flowId)}`, {
          title: flow.title,
          description: flow.description,
        });
        flowAction = "updated";
      }

      const releases = await client.request("GET", withQuery("/api/ops/pagelens-flows/releases", {
        flowId: flow.flowId,
        limit: 500,
      }));
      let dev = enabledRelease(releases, options.version, "dev");
      let releaseAction = "reused";
      if (!dev) {
        const blocked = (releases || []).some((row) => row.version === options.version && row.channel === "dev");
        if (blocked) fail(`${flow.flowId} dev ${options.version} 已存在但未启用，不能重复建版`);
        dev = await client.request("POST", "/api/ops/pagelens-flows/releases", {
          flowId: flow.flowId,
          version: options.version,
          channel: "dev",
          schemaVersion: options.schemaVersion,
          shellMinVersion: options.shellMinVersion,
          payload,
          expectedSha256: checked.sha256,
          updateLog: options.updateLog || `同步 PageLens 声明式工作流 ${options.version}`,
        });
        releaseAction = "created";
      } else if (dev.contentSha256 && dev.contentSha256 !== checked.sha256) {
        fail(`${flow.flowId} dev ${options.version} 已发布但内容哈希不同`);
      }
      const devReleaseId = releaseId(dev);

      let prodReleaseId = null;
      let promoteAction = "skipped";
      if (options.channel === "prod") {
        let prod = enabledRelease(releases, options.version, "prod");
        if (prod && prod.contentSha256 && prod.contentSha256 !== checked.sha256) {
          fail(`${flow.flowId} prod ${options.version} 已发布但内容哈希不同`);
        }
        if (!prod) {
          prod = await client.request("POST", `/api/ops/pagelens-flows/releases/${devReleaseId}/promote`);
          promoteAction = "promoted";
          if (prod.contentSha256 && prod.contentSha256 !== checked.sha256) {
            fail(`${flow.flowId} prod 提升后的内容哈希与声明式载荷不一致`);
          }
        } else {
          promoteAction = "reused";
        }
        prodReleaseId = releaseId(prod);
        const currentRollout = prod.rolloutPercentage ?? prod.rollout_percentage;
        if (Number(currentRollout) !== options.rollout) {
          const rolled = await client.request("PUT", `/api/ops/pagelens-flows/releases/${prodReleaseId}/rollout`, {
            percentage: options.rollout,
          });
          if (Number(rolled?.rolloutPercentage ?? rolled?.rollout_percentage) !== options.rollout) {
            prod.rolloutPercentage = options.rollout;
          }
        }
      }

      synced.push({
        flowId: flow.flowId,
        platform: flow.platform,
        platforms: flow.platforms.slice(),
        title: flow.title,
        description: flow.description,
        action: flowAction,
        releaseAction,
        promoteAction,
        devReleaseId,
        prodReleaseId,
        rollout: options.channel === "prod" ? options.rollout : null,
        sha256: checked.sha256,
      });
    }

    let entitlementsGranted = 0;
    for (const scope of options.grantScopes) {
      for (const flow of selected) {
        const body = {
          tenantId: scope.tenantId,
          userId: scope.userId,
          identify: scope.identify,
          edition: scope.edition,
          flowId: flow.flowId,
          maxChannel: options.maxChannel,
        };
        if (flow.flowId === "xhs-lead-discovery") body.paramsCap = options.xhsParamsCap;
        await client.request("POST", "/api/ops/pagelens-flows/entitlements", body);
        entitlementsGranted += 1;
      }
    }

    let shell = null;
    if (shellMeta || options.uploadZip) {
      shell = await uploadAndRegisterShell(client, options, shellMeta);
    }

    const keyRows = await client.request("GET", "/api/ops/pagelens-flows/signing-keys");
    return {
      totalFlows: all.length,
      synced,
      entitlementsGranted,
      signingKeys: activeSigningKeys(keyRows),
      dryRun: false,
      channel: options.channel,
      version: options.version,
      rollout: options.rollout,
      shell,
    };
  } finally {
    await client.close();
  }
}

export const HELP = `用法: node scripts/sync-flows-to-agent-node.mjs --base-url <url> (--token <x-internal-token> | --cookie <cookie>) [选项]

把 catalog.js 中的全部工作流（含 daily-operations 与 web-page-collector，共 20 个）幂等同步到 ai-agent-node。

选项:
  --industry-code <code:6>     行业码，写入 x-industry-code（1-8 位数字）
  --insecure                   跳过自签 TLS 证书校验
  --only-flows a,b             只同步列出的 flowId
  --exclude-flows a,b          排除指定 flowId（例如 --exclude-flows xhs-lead-discovery）
  --cross-border-only          仅同步 18 个跨境相关工作流，自动排除小红书（platform=xiaohongshu）和通用网页（platform=general）
  --shell-only                 仅上传并登记 ZIP 壳，不同步任何工作流
  --version 1.0.0              声明式版本，默认 1.0.0
  --shell-min-version 0.12.0   声明式发布要求的最低壳版本，默认 0.12.0
  --min-required-version <semver>
                               壳强升下限。优先级：该参数 > release-meta.minRequiredVersion > --shell-min-version。
                               缺省不用壳自身版本，新壳登记默认为可选升级
  --download-url <url>         壳下载地址：http(s) 或 /api/pagelens/flows/shells/<64位hex>.zip
  --changelog <text>           壳更新说明，覆盖 release-meta.changelog
  --channel prod               dev 或 prod，默认 prod
  --rollout 100                prod 放量百分比，默认 100
  --grant-scope tenant:user:identify:edition
                               可重复。identify 为 0 或 1
  --max-channel prod           授权最高通道，默认 prod
  --xhs-params-cap <json>      xhs-lead-discovery 的 paramsCap
  --upload-zip <zipPath>       上传本地 ZIP 到 /api/ops/pagelens-flows/shells/upload 并登记壳。
                               可单独使用；与 --register-shell 同用时核对 zipSha256，并用返回的 downloadUrl
  --register-shell <release-meta.json>
                               按 release-meta.json 登记壳
  --dry-run                    只生成计划，不访问写接口，也不上传 ZIP
`;

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectRun()) {
  const options = parseSyncCli(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
  } else {
    syncFlowsToAgentNode(options).then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  }
}
