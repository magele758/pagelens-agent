#!/usr/bin/env node
/**
 * 生成本地公司开发用的 flow-release-defaults.json。
 *
 * 写入 locked:false，刷新已加载的 pagelens-agent/extension 后即可在侧栏连接网关。
 * 不写入 Cookie、私钥或内网地址；这些只来自本次命令参数。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_OUT = "extension/flow-release-defaults.json";
const KEYS_PATH = "/api/pagelens/flows/keys";
const FORBIDDEN_KEY_IDS = new Set(["__proto__", "prototype", "constructor"]);

function fail(message) {
  throw new Error(message);
}

function takeArg(argv, index, flag) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) fail(`${flag} 缺少参数`);
  return value;
}

export function parseSetupArgs(argv) {
  const options = {
    baseUrl: "",
    signingKeysPath: "",
    fetchKeys: false,
    cookie: "",
    insecure: false,
    channel: "prod",
    accountSlot: "",
    out: DEFAULT_OUT,
    reset: false,
    help: false,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--base-url") options.baseUrl = takeArg(args, i, arg), i += 1;
    else if (arg === "--signing-keys") options.signingKeysPath = takeArg(args, i, arg), i += 1;
    else if (arg === "--fetch-keys") options.fetchKeys = true;
    else if (arg === "--cookie") options.cookie = takeArg(args, i, arg), i += 1;
    else if (arg === "--insecure") options.insecure = true;
    else if (arg === "--channel") {
      options.channel = takeArg(args, i, arg);
      if (options.channel !== "prod" && options.channel !== "dev") fail(`channel 只能是 prod 或 dev: ${options.channel}`);
      i += 1;
    }
    else if (arg === "--account-slot") options.accountSlot = takeArg(args, i, arg), i += 1;
    else if (arg === "--out") options.out = takeArg(args, i, arg), i += 1;
    else if (arg === "--reset") options.reset = true;
    else fail(`未知参数: ${arg}`);
  }
  return options;
}

function isActiveStatus(status) {
  if (status == null || status === "") return true;
  const value = String(status).trim().toLowerCase();
  return value === "active" || value === "enabled";
}

function rememberKey(target, id, pub) {
  if (!id || !pub) fail("signingKeys 的 keyId 和公钥都不能为空");
  if (FORBIDDEN_KEY_IDS.has(id)) fail(`signingKeys 不允许使用 keyId ${id}`);
  target[id] = pub;
}

function keysFromEntries(entries) {
  if (!Array.isArray(entries)) fail("signingKeys 的 keys 必须是数组");
  const keys = {};
  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail("signingKeys 的 keys 项必须是对象");
    if (!isActiveStatus(item.status ?? item.state)) continue;
    const id = String(item.keyId || item.kid || item.id || item.key_id || "").trim();
    const pub = String(item.publicKey || item.public_key || item.spki || "").replace(/\s+/g, "");
    if (!id && !pub) continue;
    rememberKey(keys, id, pub);
  }
  return keys;
}

function keysFromMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("signingKeys 必须是公钥表或 keys 数组");
  const keys = {};
  for (const [kid, pub] of Object.entries(raw)) {
    if (typeof pub !== "string") continue;
    const id = String(kid || "").trim();
    const value = pub.replace(/\s+/g, "");
    if (!id && !value) continue;
    rememberKey(keys, id, value);
  }
  return keys;
}

function isSingleKeyRecord(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const hasId = ["keyId", "kid", "id", "key_id"].some((key) => typeof payload[key] === "string" && payload[key].trim());
  const hasPub = ["publicKey", "public_key", "spki"].some((key) => typeof payload[key] === "string" && payload[key].trim());
  return hasId && hasPub;
}

export function extractSigningKeys(payload) {
  if (payload == null || payload === "") return {};
  if (Array.isArray(payload)) return keysFromEntries(payload);
  if (typeof payload !== "object") fail("signingKeys 必须是公钥表或 keys 数组");
  if (Array.isArray(payload.keys)) return keysFromEntries(payload.keys);
  const data = payload.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    if (Array.isArray(data.keys)) return keysFromEntries(data.keys);
    if (data.signingKeys && typeof data.signingKeys === "object") return extractSigningKeys(data.signingKeys);
    if (data.trustedPublicKeys && typeof data.trustedPublicKeys === "object") return extractSigningKeys(data.trustedPublicKeys);
  }
  if (payload.signingKeys && typeof payload.signingKeys === "object") return extractSigningKeys(payload.signingKeys);
  if (payload.trustedPublicKeys && typeof payload.trustedPublicKeys === "object") return extractSigningKeys(payload.trustedPublicKeys);
  if (isSingleKeyRecord(payload)) return keysFromEntries([payload]);
  return keysFromMap(payload);
}

function normalizeChannel(raw) {
  const channel = String(raw ?? "").trim() || "prod";
  if (channel !== "prod" && channel !== "dev") fail(`channel 只能是 prod 或 dev: ${channel}`);
  return channel;
}

function normalizeBaseUrl(raw) {
  const baseUrl = String(raw ?? "").trim().replace(/\/+$/g, "");
  if (!baseUrl || /\s/.test(baseUrl)) fail("请输入有效的公司网关地址（https://...）。");
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    fail("请输入有效的公司网关地址（https://...）。");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    fail("请输入有效的公司网关地址（https://...）。");
  }
  return baseUrl;
}

function resolveFromRoot(rootDir, file) {
  const raw = String(file || "").trim();
  if (!raw) return "";
  return isAbsolute(raw) ? raw : resolve(rootDir, raw);
}

function sortedKeys(keys) {
  const sorted = {};
  for (const id of Object.keys(keys).sort()) sorted[id] = keys[id];
  return sorted;
}

function readSigningKeysFile(path) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`无法解析签名公钥文件 ${path}: ${error.message}`);
  }
  const keys = extractSigningKeys(payload);
  if (!Object.keys(keys).length) fail(`签名公钥文件没有可用公钥: ${path}`);
  return keys;
}

async function fetchActiveSigningKeys(baseUrl, { cookie, fetchImpl }) {
  const endpoint = `${baseUrl}${KEYS_PATH}`;
  const headers = { accept: "application/json", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") fail("当前 Node 进程没有 fetch，无法 --fetch-keys");
  let response;
  try {
    response = await fetchFn(endpoint, { method: "POST", headers, body: "{}", redirect: "manual" });
  } catch (error) {
    fail(`无法连接公司网关拉取签名公钥：${error.message}`);
  }
  if (response.status === 401 || response.status === 403) {
    fail("未登录公司网关，请先打开网关页面登录后重试。");
  }
  if (response.ok === false || (response.status && (response.status < 200 || response.status >= 300))) {
    fail(`拉取签名公钥失败：HTTP ${response.status}`);
  }
  const payload = await readJsonBody(response);
  const keys = extractSigningKeys(payload);
  if (!Object.keys(keys).length) fail("网关没有返回可用的活跃签名公钥。");
  return keys;
}

function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

async function readJsonBody(response) {
  if (typeof response?.json === "function") {
    try {
      return await response.json();
    } catch {
      fail("签名公钥接口没有返回 JSON。");
    }
  }
  const text = typeof response?.text === "function" ? await response.text() : "";
  try {
    return JSON.parse(text);
  } catch {
    fail("签名公钥接口没有返回 JSON。");
  }
}

export async function setupCompanyDev(options = {}) {
  if (options.insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const rootDir = options.rootDir ? resolve(options.rootDir) : repoRoot();
  const outPath = resolveFromRoot(rootDir, options.out || options.outPath || DEFAULT_OUT);
  if (options.reset) {
    rmSync(outPath, { force: true });
    return { ok: true, reset: true, path: outPath };
  }
  const channel = normalizeChannel(options.channel);
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const accountSlot = String(options.accountSlot ?? "").trim();
  let trustedPublicKeys = {};
  if (options.signingKeys && typeof options.signingKeys === "object") {
    trustedPublicKeys = { ...trustedPublicKeys, ...extractSigningKeys(options.signingKeys) };
  }
  const signingKeysPath = typeof options.signingKeys === "string"
    ? options.signingKeys
    : options.signingKeysPath;
  if (signingKeysPath) {
    trustedPublicKeys = {
      ...trustedPublicKeys,
      ...readSigningKeysFile(resolveFromRoot(rootDir, signingKeysPath)),
    };
  }
  if (options.fetchKeys) {
    trustedPublicKeys = {
      ...trustedPublicKeys,
      ...await fetchActiveSigningKeys(baseUrl, {
        cookie: String(options.cookie ?? ""),
        fetchImpl: options.fetchImpl,
      }),
    };
  }
  const config = {
    enabled: true,
    locked: false,
    baseUrl,
    channel,
    deviceId: "",
    accountSlot,
    allowUnverifiedDev: false,
    trustedPublicKeys: sortedKeys(trustedPublicKeys),
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`);
  return { ok: true, reset: false, path: outPath, config };
}

function printHelp() {
  console.log(`用法: npm run dev:company -- --base-url <url> [选项]

把未锁定的公司网关配置写到 extension/flow-release-defaults.json。
写完后打开 chrome://extensions，对已加载的 pagelens-agent/extension 点击刷新。

选项:
  --base-url <url>         公司网关地址，写入前去掉末尾斜杠
  --signing-keys <file>    公钥 JSON：{"keyId":"pub"} 或 {"keys":[...]}
  --fetch-keys             请求 <baseUrl>/api/pagelens/flows/keys 拉取活跃公钥
  --cookie <str>           拉取公钥时附带的 Cookie，不会写入配置文件
  --insecure               仅当前进程设置 NODE_TLS_REJECT_UNAUTHORIZED=0
  --channel prod|dev       默认 prod
  --account-slot <str>     账号槽位，默认空
  --out <file>             默认 ${DEFAULT_OUT}
  --reset                  删除目标文件；文件不存在也视为成功`);
}

function refreshHint(result) {
  const keyIds = Object.keys(result.config?.trustedPublicKeys || {});
  const keyLine = keyIds.length ? `已写入签名公钥：${keyIds.join(", ")}` : "未写入签名公钥；连接网关时可由侧栏再拉取。";
  return [
    `已写入本地开发配置（locked: false）：${result.path}`,
    keyLine,
    "请打开 chrome://extensions，对已加载的 pagelens-agent/extension 点击刷新。",
  ].join("\n");
}

async function main() {
  const options = parseSetupArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  if (options.insecure) {
    console.error("已关闭当前进程的 TLS 证书校验（NODE_TLS_REJECT_UNAUTHORIZED=0），仅用于本次开发配置。");
  }
  const result = await setupCompanyDev({ ...options, rootDir: repoRoot() });
  if (result.reset) {
    console.log(`已重置本地开发配置：${result.path}`);
    return;
  }
  console.log(refreshHint(result));
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
