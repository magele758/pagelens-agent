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
    limits: flow.flowId === "xhs-lead-discovery" ? { maxNotes: 8 } : { maxItems: 100 },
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
      case "--version":
        options.version = takeArg(argv, i + 1, arg);
        i += 1;
        break;
      case "--shell-min-version":
        options.shellMinVersion = takeArg(argv, i + 1, arg);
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
  const grantScopes = (options.grantScopes || []).map((scope) => (
    typeof scope === "string" ? parseGrantScope(scope) : scope
  ));
  for (const scope of grantScopes) {
    if (!scope || typeof scope.tenantId !== "string" || !scope.tenantId.trim()) fail("grant-scope 缺少 tenantId");
    if (typeof scope.userId !== "string" || !scope.userId.trim()) fail("grant-scope 缺少 userId");
    if (scope.identify !== "0" && scope.identify !== "1") fail("grant-scope 的 identify 只能是 0 或 1");
    if (typeof scope.edition !== "string" || !scope.edition.trim()) fail("grant-scope 缺少 edition");
  }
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
    grantScopes,
    dryRun: Boolean(options.dryRun),
    insecure: Boolean(options.insecure),
    schemaVersion: 1,
  };
}

function selectFlows(all, onlyFlows) {
  if (!onlyFlows || onlyFlows.length === 0) return all;
  const byId = new Map(all.map((flow) => [flow.flowId, flow]));
  const selected = [];
  const seen = new Set();
  for (const flowId of onlyFlows) {
    if (seen.has(flowId)) continue;
    seen.add(flowId);
    const flow = byId.get(flowId);
    if (!flow) fail(`未知工作流: ${flowId}`);
    selected.push(flow);
  }
  return selected;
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
    const undici = await import("undici");
    dispatcher = new undici.Agent({ connect: { rejectUnauthorized: false } });
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  return {
    async close() {
      if (dispatcher && typeof dispatcher.close === "function") await dispatcher.close();
    },
    async request(method, path, body) {
      const headers = { accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (options.token) headers["x-internal-token"] = String(options.token);
      if (options.cookie) headers.cookie = String(options.cookie);
      if (options.industryCode) headers["x-industry-code"] = options.industryCode;
      const init = { method, headers };
      if (body !== undefined) init.body = JSON.stringify(body);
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

function shellBodyFromMeta(meta, options) {
  if (!isPlainObject(meta)) fail("release-meta.json 必须是对象");
  const rawChannel = String(meta.channel || "").trim();
  const channel = rawChannel === "dev" || rawChannel === "prod" ? rawChannel : options.channel;
  const extensionId = String(meta.extensionId || meta.extension_id || "").trim();
  const version = String(meta.version || meta.shellVersion || meta.shell_version || "").trim();
  const minRequiredVersion = String(meta.minRequiredVersion || meta.min_required_version || version).trim();
  const zipSha256 = String(meta.zipSha256 || meta.zip_sha256 || "").trim();
  const sizeBytes = meta.sizeBytes ?? meta.size_bytes;
  if (!extensionId) fail("release-meta.json 缺少 extensionId");
  assertSemver(version, "shell version");
  assertSemver(minRequiredVersion, "minRequiredVersion");
  if (!/^[0-9a-fA-F]{64}$/.test(zipSha256)) fail("release-meta.json 的 zipSha256 必须是 64 位十六进制");
  if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
    fail("release-meta.json 的 sizeBytes 必须是非负整数");
  }
  const body = {
    channel,
    extensionId,
    version,
    minRequiredVersion,
    zipSha256: zipSha256.toLowerCase(),
    sizeBytes,
  };
  const downloadUrl = meta.downloadUrl || meta.download_url;
  if (downloadUrl) body.downloadUrl = String(downloadUrl);
  const schemaMax = meta.maxSchemaVersion ?? meta.schemaMax ?? meta.schema_max;
  if (schemaMax != null) body.maxSchemaVersion = schemaMax;
  if (meta.changelog) body.changelog = String(meta.changelog);
  if (Array.isArray(meta.allowedActions)) body.allowedActions = meta.allowedActions;
  return body;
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
  const selected = selectFlows(all, options.onlyFlows);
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
      shell: shellMeta ? { registered: false, dryRun: true } : null,
    };
  }

  const client = await createClient(options);
  try {
    const shellMeta = await loadShellMeta(options.registerShell);
    const existingRows = await client.request("GET", "/api/ops/pagelens-flows");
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
    if (shellMeta) {
      const body = shellBodyFromMeta(shellMeta, options);
      const saved = await client.request("POST", "/api/ops/pagelens-flows/shells", body);
      shell = { registered: true, id: saved?.id ?? null, extensionId: body.extensionId, version: body.version };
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

const HELP = `用法: node scripts/sync-flows-to-agent-node.mjs --base-url <url> (--token <x-internal-token> | --cookie <cookie>) [选项]

把 catalog.js 中的全部工作流（含 daily-operations，共 19 个）幂等同步到 ai-agent-node。

选项:
  --industry-code <code:6>     行业码，写入 x-industry-code（1-8 位数字）
  --insecure                   跳过自签 TLS 证书校验
  --only-flows a,b             只同步列出的 flowId
  --version 1.0.0              声明式版本，默认 1.0.0
  --shell-min-version 0.12.0   最低壳版本，默认 0.12.0
  --channel prod               dev 或 prod，默认 prod
  --rollout 100                prod 放量百分比，默认 100
  --grant-scope tenant:user:identify:edition
                               可重复。identify 为 0 或 1
  --max-channel prod           授权最高通道，默认 prod
  --xhs-params-cap <json>      xhs-lead-discovery 的 paramsCap
  --register-shell <release-meta.json>
  --dry-run                    只生成计划，不访问写接口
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
