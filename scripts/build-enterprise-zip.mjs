#!/usr/bin/env node
/**
 * 企业 ZIP 壳确定性构建。
 *
 * 把 extension/ 裁成可分发目录，用 manifest.key（Base64 SPKI）锁死扩展 ID，
 * 写入 incognito 与未放宽的扩展页 CSP，并产出可 POST 到
 * /api/ops/pagelens-flows/shells 的 release-meta.json。
 *
 * 打包不用系统 zip：它会写入本地时间和宿主扩展字段，SHA-256 无法复现。
 * 这里使用固定 DOS 时间戳；能缩小的文件用确定性 DEFLATE（method 8），否则 STORE。
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { FLOW_SCHEMA_VERSION_MAX } from "../extension/lib/flow-release/contract.js";

const SAFE_EXTENSION_PAGES_CSP = "script-src 'self'; object-src 'self'";
const SCRIPT_DIRECTIVES = new Set(["script-src", "script-src-elem", "script-src-attr", "default-src"]);
const ALLOWED_SCRIPT_SOURCES = new Set(["'self'", "'none'", "'wasm-unsafe-eval'"]);
const EXCLUDED_DIRS = new Set(["tools", "tests"]);
const EXCLUDED_FILES = new Set([
  "local-development.json",
  "local-settings.json",
  "apply-local.html",
  "README.md",
  ".DS_Store",
]);
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const UI_PROFILES = new Set(["full", "merchant"]);
const MERCHANT_FOLDER_NAME = "跨境助手";
const MERCHANT_BRAND_NAME = "跨境助手";
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
const SHELL_REGISTER_PATH = "/api/ops/pagelens-flows/shells";
const FLOW_KEYS_PATH = "/api/pagelens/flows/keys";

function fail(message) {
  throw new Error(message);
}

export function chromeExtensionIdFromSha256(digest) {
  const hash = Buffer.isBuffer(digest) ? digest : Buffer.from(digest);
  if (hash.length < 16) fail("SHA-256 摘要不足 16 字节，无法计算扩展 ID");
  const hex = hash.subarray(0, 16).toString("hex");
  let id = "";
  for (const nibble of hex) {
    id += String.fromCharCode(97 + Number.parseInt(nibble, 16));
  }
  return id;
}

export function normalizeManifestKey(manifestKey) {
  const compact = String(manifestKey ?? "").replace(/\s+/g, "");
  if (!compact) fail("manifestKey 必填，且必须是 Base64 SPKI 公钥");
  let b64 = compact.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/g, "");
  if (!/^[A-Za-z0-9+/]+$/.test(b64)) fail("manifestKey 必须是 Base64 SPKI 公钥");
  while (b64.length % 4) b64 += "=";
  const der = Buffer.from(b64, "base64");
  if (!der.length || der[0] !== 0x30) fail("manifestKey 必须是 Base64 SPKI 公钥");
  return { der, base64: der.toString("base64") };
}

export function extensionIdFromManifestKey(manifestKey) {
  const { der } = normalizeManifestKey(manifestKey);
  return chromeExtensionIdFromSha256(createHash("sha256").update(der).digest());
}

export function assertPackVersion(raw) {
  const version = String(raw ?? "").trim();
  if (!version) fail("版本号必填，且必须是合法 SemVer");
  const match = SEMVER_RE.exec(version);
  if (!match) fail(`版本号不是合法 SemVer（需要 MAJOR.MINOR.PATCH）: ${version}`);
  const parts = [match[1], match[2], match[3]].map(Number);
  if (parts.some((part) => part > 65536)) fail(`版本号超出 Chrome 清单上限 65536: ${version}`);
  return version;
}

function assertChannel(raw) {
  const channel = String(raw ?? "").trim() || "prod";
  if (!CHANNEL_RE.test(channel)) fail(`channel 只能包含小写字母、数字、_ 和 -: ${channel}`);
  return channel;
}

function assertUiProfile(raw) {
  const profile = String(raw ?? "").trim().toLowerCase() || "full";
  if (!UI_PROFILES.has(profile)) fail(`uiProfile 只能是 full 或 merchant: ${raw}`);
  return profile;
}

function buildMerchantInstallReadme({ folderName = MERCHANT_FOLDER_NAME, version = "" } = {}) {
  const lines = [
    `${MERCHANT_BRAND_NAME}（v${version || "latest"}）Chrome 插件安装说明`,
    "",
    "仅需 3 步，约 30 秒即可完成安装（无需任何账号或 API 配置）：",
    "",
    `1. 先把本压缩包完整解压，得到「${folderName}」文件夹（安装后请勿删除该文件夹）。`,
    "2. 用谷歌浏览器（Chrome）在地址栏输入并打开：chrome://extensions/",
    "   打开页面右上角的「开发者模式」开关。",
    `3. 将解压后的「${folderName}」文件夹直接拖入谷歌浏览器扩展页面即可完成安装。`,
    "安装或更新后，插件会自动连接已登录的对应工作台。",
    "",
  ];
  return lines.join("\r\n");
}

export function isExcludedExtensionPath(relPosix) {
  const parts = String(relPosix || "").split("/").filter(Boolean);
  if (parts.some((part) => EXCLUDED_DIRS.has(part))) return true;
  const base = parts[parts.length - 1] || "";
  if (EXCLUDED_FILES.has(base)) return true;
  if (base.endsWith(".test.js") || base.endsWith(".test.mjs") || base.endsWith(".map")) return true;
  return false;
}

function cspTokens(policy) {
  return String(policy || "").split(/[\s;]+/).filter(Boolean);
}

function assertExtensionPagesCsp(policy) {
  if (typeof policy !== "string" || !policy.trim()) {
    fail("content_security_policy.extension_pages 必须是非空字符串");
  }
  for (const token of cspTokens(policy)) {
    if (token === "'unsafe-eval'" || token === "unsafe-eval") {
      fail("企业清单不能放宽 extension_pages 到 unsafe-eval");
    }
  }
  let sawScriptSrc = false;
  let sawObjectSrc = false;
  for (const part of policy.split(";")) {
    const bits = part.trim().split(/\s+/).filter(Boolean);
    if (!bits.length) continue;
    const [directive, ...sources] = bits;
    if (directive === "script-src") sawScriptSrc = true;
    if (directive === "object-src") sawObjectSrc = true;
    if (!SCRIPT_DIRECTIVES.has(directive)) continue;
    for (const source of sources) {
      if (!ALLOWED_SCRIPT_SOURCES.has(source)) {
        fail(`企业清单不能放宽 extension_pages 到远程脚本源: ${source}`);
      }
    }
    if (directive === "script-src" && !sources.includes("'self'")) {
      fail("企业清单的 script-src 必须包含 'self'");
    }
  }
  if (!sawScriptSrc) fail("企业清单的 extension_pages 必须声明 script-src 'self'");
  if (!sawObjectSrc) fail("企业清单的 extension_pages 必须声明 object-src 'self'");
  const objectSources = policy
    .split(";")
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .find((bits) => bits[0] === "object-src")
    ?.slice(1) || [];
  for (const source of objectSources) {
    if (source !== "'self'" && source !== "'none'") {
      fail(`企业清单的 object-src 不能放宽: ${source}`);
    }
  }
}

function ensureEnterpriseCsp(manifest) {
  if (manifest.sandbox) fail("企业清单不能声明 sandbox");
  if (manifest.content_security_policy == null) {
    manifest.content_security_policy = { extension_pages: SAFE_EXTENSION_PAGES_CSP };
  }
  const csp = manifest.content_security_policy;
  if (!csp || typeof csp !== "object" || Array.isArray(csp)) {
    fail("content_security_policy 必须是对象");
  }
  if (csp.sandbox) fail("企业清单不能声明 sandbox");
  if (!csp.extension_pages) csp.extension_pages = SAFE_EXTENSION_PAGES_CSP;
  assertExtensionPagesCsp(csp.extension_pages);
}

function gatewayHostPermission(baseUrl) {
  // Chrome 的 host_permissions 不能带端口。origin 会写成 :21006，扩展会直接拒绝加载。
  // protocol//hostname/* 匹配该主机上的所有端口。
  const raw = String(baseUrl ?? "").trim();
  if (!raw) return "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  const hostname = String(url.hostname || "");
  if (!hostname || hostname === "*") return "";
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `${url.protocol}//${host}/*`;
}

function mergeGatewayHostPermission(manifest, baseUrl) {
  const pattern = gatewayHostPermission(baseUrl);
  if (!pattern || pattern === "<all_urls>") return;
  const current = manifest.host_permissions;
  if (current == null) {
    manifest.host_permissions = [pattern];
    return;
  }
  if (!Array.isArray(current)) fail("host_permissions 必须是字符串数组");
  const merged = [];
  const seen = new Set();
  for (const item of current) {
    const value = String(item);
    if (seen.has(value)) continue;
    seen.add(value);
    merged.push(value);
  }
  if (!seen.has(pattern)) merged.push(pattern);
  manifest.host_permissions = merged;
}

function mergeGatewayWorkbenchPattern(manifest, baseUrl) {
  const hostPattern = gatewayHostPermission(baseUrl);
  if (!hostPattern || hostPattern === "<all_urls>") return;
  const workbenchPattern = hostPattern.replace(/\/\*$/, "/ai-shop-cross-country*");
  if (Array.isArray(manifest.content_scripts)) {
    for (const script of manifest.content_scripts) {
      if (Array.isArray(script?.matches) && !script.matches.includes(workbenchPattern)) {
        script.matches.push(workbenchPattern);
      }
    }
  }
  if (Array.isArray(manifest.externally_connectable?.matches) &&
      !manifest.externally_connectable.matches.includes(workbenchPattern)) {
    manifest.externally_connectable.matches.push(workbenchPattern);
  }
}

export function buildEnterpriseManifest(source, { version, manifestKey, baseUrl, uiProfile = "full" }) {
  if (!source || typeof source !== "object" || Array.isArray(source)) fail("manifest.json 必须是对象");
  if (source.manifest_version !== 3) fail("企业 ZIP 只打包 Manifest V3");
  const manifest = structuredClone(source);
  manifest.version = assertPackVersion(version);
  const key = normalizeManifestKey(manifestKey);
  manifest.key = key.base64;
  manifest.incognito = "not_allowed";
  if (uiProfile === "merchant") {
    manifest.name = MERCHANT_BRAND_NAME;
    if (manifest.action && typeof manifest.action === "object") {
      manifest.action.default_title = MERCHANT_BRAND_NAME;
    }
    // Pre-grant cookies permission in merchant builds so the default zero-API-key
    // workbench model proxy works on first chat with zero permission prompts.
    const perms = Array.isArray(manifest.permissions) ? [...manifest.permissions] : [];
    if (!perms.includes("cookies")) perms.push("cookies");
    manifest.permissions = perms;
    if (Array.isArray(manifest.optional_permissions)) {
      manifest.optional_permissions = manifest.optional_permissions.filter((p) => p !== "cookies");
    }
  }
  ensureEnterpriseCsp(manifest);
  mergeGatewayHostPermission(manifest, baseUrl);
  if (uiProfile === "merchant") {
    mergeGatewayWorkbenchPattern(manifest, baseUrl);
    // Static content scripts cover future navigations only. Reattaching to
    // an existing workbench on update also needs a matching host permission.
    const matches = manifest.externally_connectable?.matches || [];
    for (const origin of ["http://127.0.0.1", "http://localhost", "https://allinone.uban360.com"]) {
      if (matches.includes(origin + "/ai-shop-cross-country*")) mergeGatewayHostPermission(manifest, origin);
    }
  }
  return {
    manifest,
    extensionId: chromeExtensionIdFromSha256(createHash("sha256").update(key.der).digest()),
  };
}

export function normalizeSigningKeys(raw) {
  if (raw == null || raw === "") return {};
  const entries = Array.isArray(raw)
    ? raw.map((item) => {
        const kid = String(item?.keyId || item?.kid || item?.id || "").trim();
        const pub = String(item?.publicKey || item?.public_key || item?.spki || "");
        return [kid, pub];
      })
    : Object.entries(raw);
  if (!Array.isArray(raw) && (typeof raw !== "object" || raw == null)) {
    fail("signingKeys 必须是公钥表或 { keyId, publicKey } 数组");
  }
  const keys = {};
  for (const [kid, pub] of entries) {
    const id = String(kid || "").trim();
    const value = String(pub || "").replace(/\s+/g, "");
    if (!id || !value) fail("signingKeys 的 keyId 和公钥都不能为空");
    if (id === "__proto__" || id === "prototype" || id === "constructor") {
      fail(`signingKeys 不允许使用 keyId ${id}`);
    }
    keys[id] = value;
  }
  return keys;
}

function normalizeBaseUrl(raw) {
  if (raw == null) return "";
  const baseUrl = String(raw).trim().replace(/\/+$/g, "");
  if (!baseUrl) return "";
  if (/\s/.test(baseUrl)) fail("flowReleaseBaseUrl 不能包含空白");
  return baseUrl;
}

function stableStringify(value) {
  const sortValue = (input) => {
    if (Array.isArray(input)) return input.map(sortValue);
    if (input && typeof input === "object") {
      const sorted = {};
      for (const key of Object.keys(input).sort()) sorted[key] = sortValue(input[key]);
      return sorted;
    }
    return input;
  };
  return `${JSON.stringify(sortValue(value), null, 2)}\n`;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`无法解析 ${path}: ${error.message}`);
  }
}

function copyExtensionTree(src, dest) {
  mkdirSync(dest, { recursive: true });
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? join(src, rel) : src;
    const entries = readdirSync(abs, { withFileTypes: true });
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (childRel === "flow-release-defaults.json" || childRel === "ui-profile.json" || isExcludedExtensionPath(childRel)) continue;
      const from = join(abs, entry.name);
      const to = join(dest, childRel);
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        stack.push(childRel);
      } else if (entry.isFile()) {
        copyFileSync(from, to);
      } else if (entry.isSymbolicLink()) {
        fail(`企业包拒绝符号链接: ${childRel}`);
      }
    }
  }
}

function collectFiles(root) {
  const files = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? join(root, rel) : root;
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isExcludedExtensionPath(childRel)) continue;
      if (childRel.includes("\\") || childRel.split("/").includes("..")) fail(`非法打包路径: ${childRel}`);
      const from = join(abs, entry.name);
      if (entry.isDirectory()) stack.push(childRel);
      else if (entry.isFile()) files.push({ name: childRel, data: readFileSync(from) });
      else if (entry.isSymbolicLink()) fail(`企业包拒绝符号链接: ${childRel}`);
    }
  }
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return files;
}

function zipStore(files) {
  if (files.length > 0xffff) fail("企业 ZIP 文件数超过 ZIP16 上限");
  const parts = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    if (nameBuf.length > 0xffff) fail(`路径过长: ${file.name}`);
    const data = file.data;
    if (data.length > 0xffffffff) fail(`文件过大: ${file.name}`);
    const crc = crc32(data) >>> 0;
    const compressed = deflateRawSync(data, { level: 9 });
    const method = compressed.length < data.length ? 8 : 0;
    const payload = method === 8 ? compressed : data;
    if (payload.length > 0xffffffff) fail(`文件过大: ${file.name}`);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0o100644 * 0x10000, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    parts.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, cd, eocd]);
}

function defaultsDocument({ channel, baseUrl, signingKeys, deviceId = "", accountSlot = "" }) {
  return {
    accountSlot,
    allowUnverifiedDev: false,
    baseUrl,
    channel,
    deviceId,
    enabled: Boolean(baseUrl),
    locked: true,
    trustedPublicKeys: signingKeys,
  };
}

function resolveUnpackedDir(unpackedDir, { root, extensionDir, output }) {
  const raw = unpackedDir == null ? "" : String(unpackedDir).trim();
  if (!raw) return "";
  const dir = resolve(raw);
  if (dir === extensionDir || dir.startsWith(`${extensionDir}${sep}`)) {
    fail("unpackedDir 不能放在 extension/ 里面");
  }
  if (dir === root || root.startsWith(`${dir}${sep}`) || extensionDir.startsWith(`${dir}${sep}`)) {
    fail("unpackedDir 不能包含源码目录");
  }
  if (dir === output || dir.startsWith(`${output}${sep}`) || output.startsWith(`${dir}${sep}`)) {
    fail("unpackedDir 不能与 outDir 重叠");
  }
  return dir;
}

function writeUnpacked(files, destRoot) {
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });
  for (const file of files) {
    const dest = join(destRoot, ...file.name.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.data);
  }
}

function releaseMetaDocument({ channel, extensionId, fileName, version, zipSha256, sizeBytes }) {
  return {
    channel,
    extensionId,
    extension_id: extensionId,
    fileName,
    incognito: "not_allowed",
    schemaMax: FLOW_SCHEMA_VERSION_MAX,
    schema_max: FLOW_SCHEMA_VERSION_MAX,
    shellVersion: version,
    shell_version: version,
    sizeBytes,
    size_bytes: sizeBytes,
    zipSha256,
    zip_sha256: zipSha256,
  };
}

function resolveManifestKey(manifestKey) {
  const explicit = manifestKey == null ? "" : String(manifestKey);
  if (explicit.trim()) return explicit;
  const fromEnv = process.env.PAGELENS_MANIFEST_KEY;
  if (fromEnv != null && String(fromEnv).trim()) return String(fromEnv);
  return explicit;
}

function isRevokedSigningStatus(status) {
  if (status === 3 || status === "3") return true;
  return String(status ?? "").trim().toLowerCase() === "revoked";
}

function absorbSigningKey(target, rejected, id, pub) {
  const keyId = String(id || "").trim();
  const value = String(pub || "").replace(/\s+/g, "");
  if (!keyId || !value || rejected.has(keyId)) return;
  target[keyId] = value;
}

function absorbSigningKeyList(target, rejected, list) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const keyId = String(item.keyId || item.kid || item.id || item.key_id || "").trim();
    if (!keyId) continue;
    if (isRevokedSigningStatus(item.status ?? item.state)) {
      rejected.add(keyId);
      delete target[keyId];
      continue;
    }
    absorbSigningKey(target, rejected, keyId, item.publicKey || item.public_key || item.spki);
  }
}

function absorbSigningKeyMap(target, rejected, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const [kid, pub] of Object.entries(raw)) {
    if (typeof pub !== "string") continue;
    absorbSigningKey(target, rejected, kid, pub);
  }
}

function collectActiveSigningKeys(payload) {
  if (payload == null || payload === "") return {};
  if (typeof payload !== "object") fail("签名公钥接口没有返回 JSON。");
  const keys = {};
  const rejected = new Set();
  if (Array.isArray(payload)) {
    absorbSigningKeyList(keys, rejected, payload);
  } else {
    absorbSigningKeyList(keys, rejected, payload.keys);
    const data = payload.data;
    if (Array.isArray(data)) absorbSigningKeyList(keys, rejected, data);
    else if (data && typeof data === "object") {
      absorbSigningKeyList(keys, rejected, data.keys);
      absorbSigningKeyMap(keys, rejected, data.signingKeys);
      absorbSigningKeyMap(keys, rejected, data.trustedPublicKeys);
    }
    absorbSigningKeyMap(keys, rejected, payload.signingKeys);
    absorbSigningKeyMap(keys, rejected, payload.trustedPublicKeys);
    const structured = payload.keys != null
      || payload.signingKeys != null
      || payload.trustedPublicKeys != null
      || payload.data != null;
    if (!structured) absorbSigningKeyMap(keys, rejected, payload);
  }
  for (const id of rejected) delete keys[id];
  return keys;
}

async function discardResponseBody(response) {
  try {
    if (typeof response?.body?.cancel === "function") await response.body.cancel();
    else if (typeof response?.arrayBuffer === "function") await response.arrayBuffer();
  } catch {
    // 失败响应的正文不影响错误提示。
  }
}

async function readSigningKeyResponse(response) {
  if (typeof response?.json === "function") {
    try {
      return await response.json();
    } catch {
      fail("签名公钥接口没有返回 JSON。");
    }
  }
  const text = typeof response?.text === "function" ? await response.text() : "";
  try {
    return JSON.parse(String(text ?? ""));
  } catch {
    fail("签名公钥接口没有返回 JSON。");
  }
}

async function fetchActiveSigningKeys(baseUrl, { cookie, fetchImpl } = {}) {
  const headers = {
    accept: "application/json",
    "content-type": "application/json",
  };
  const cookieValue = String(cookie ?? "").trim();
  if (cookieValue) headers.cookie = cookieValue;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") fail("当前 Node 进程没有 fetch，无法 --fetch-keys");
  let response;
  try {
    response = await fetchFn(`${baseUrl}${FLOW_KEYS_PATH}`, {
      method: "POST",
      headers,
      body: "{}",
      redirect: "manual",
    });
  } catch (error) {
    fail(`无法连接网关拉取签名公钥：${error?.message || error}`);
  }
  if (!response) fail("拉取签名公钥失败：没有响应");
  const status = Number(response.status);
  if (status === 401 || status === 403) {
    await discardResponseBody(response);
    fail("未登录公司网关，请先登录后再拉取签名公钥。");
  }
  if (response.ok === false || !Number.isFinite(status) || status < 200 || status >= 300) {
    await discardResponseBody(response);
    fail(`拉取签名公钥失败：HTTP ${Number.isFinite(status) ? status : "unknown"}`);
  }
  return collectActiveSigningKeys(await readSigningKeyResponse(response));
}

export async function buildEnterpriseZip({
  rootDir,
  outDir,
  channel,
  manifestKey,
  signingKeys,
  versionOverride,
  flowReleaseBaseUrl,
  unpackedDir,
  deviceId,
  accountSlot,
  uiProfile = "full",
  workbenchUrl = "",
  merchantBundle = false,
  fetchKeys = false,
  cookie = "",
  fetchImpl,
  insecure = false,
} = {}) {
  if (insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  if (!rootDir) fail("rootDir 必填");
  if (!outDir) fail("outDir 必填");
  const root = resolve(rootDir);
  const output = resolve(outDir);
  const extensionDir = join(root, "extension");
  const manifestPath = join(extensionDir, "manifest.json");
  if (output === extensionDir || output.startsWith(`${extensionDir}${sep}`)) {
    fail("outDir 不能放在 extension/ 里面");
  }
  const sourceManifest = readJson(manifestPath);
  const version = assertPackVersion(versionOverride == null ? sourceManifest.version : versionOverride);
  const packChannel = assertChannel(channel);
  const resolvedUiProfile = assertUiProfile(uiProfile);
  const baseUrl = normalizeBaseUrl(flowReleaseBaseUrl);
  const resolvedWorkbenchUrl = String(workbenchUrl ?? "").trim()
    || (baseUrl ? `${new URL(baseUrl).origin}/ai-shop-cross-country/#/ai-tools-kj-cross?view=tools&menu=market` : "");
  const explicitKeys = normalizeSigningKeys(signingKeys);
  let keys = explicitKeys;
  if (fetchKeys) {
    if (!baseUrl) fail("--fetch-keys 需要非空的 --base-url");
    const fetched = await fetchActiveSigningKeys(baseUrl, { cookie, fetchImpl });
    keys = normalizeSigningKeys({ ...fetched, ...explicitKeys });
    if (!Object.keys(keys).length) fail("没有可用的活跃签名公钥。");
  }
  const resolvedManifestKey = resolveManifestKey(manifestKey);
  const packedDeviceId = String(deviceId ?? "").trim();
  const packedAccountSlot = String(accountSlot ?? "").trim();
  const unpackedPath = resolveUnpackedDir(unpackedDir, { root, extensionDir, output });
  const writeDefaults = Object.keys(keys).length > 0
    || (flowReleaseBaseUrl != null && String(flowReleaseBaseUrl).trim() !== "")
    || packedDeviceId !== ""
    || packedAccountSlot !== "";
  const { manifest, extensionId } = buildEnterpriseManifest(sourceManifest, {
    version,
    manifestKey: resolvedManifestKey,
    baseUrl,
    uiProfile: resolvedUiProfile,
  });
  const fileName = `pagelens-enterprise-${packChannel}-${version}.zip`;
  const staging = join(output, `.staging-${process.pid}-${Date.now()}`);
  mkdirSync(output, { recursive: true });
  try {
    copyExtensionTree(extensionDir, staging);
    writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    if (writeDefaults) {
      writeFileSync(join(staging, "flow-release-defaults.json"), stableStringify(defaultsDocument({
        channel: packChannel,
        baseUrl,
        signingKeys: keys,
        deviceId: packedDeviceId,
        accountSlot: packedAccountSlot,
      })));
    }
    if (resolvedUiProfile === "merchant") {
      writeFileSync(join(staging, "ui-profile.json"), stableStringify({
        brandName: MERCHANT_BRAND_NAME,
        gatewayBaseUrl: baseUrl,
        profile: "merchant",
        workbenchUrl: resolvedWorkbenchUrl,
      }));
    }
    const packedFiles = collectFiles(staging);
    const zipBytes = zipStore(packedFiles);
    const zipSha256 = createHash("sha256").update(zipBytes).digest("hex");
    const sizeBytes = zipBytes.length;
    const releaseMeta = releaseMetaDocument({
      channel: packChannel,
      extensionId,
      fileName,
      version,
      zipSha256,
      sizeBytes,
    });
    const zipPath = join(output, fileName);
    const metaPath = join(output, "release-meta.json");
    writeFileSync(zipPath, zipBytes);
    writeFileSync(metaPath, stableStringify(releaseMeta));
    if (unpackedPath) writeUnpacked(packedFiles, unpackedPath);
    let merchantBundleInfo = {};
    if (merchantBundle) {
      const bundleFileName = `cross-border-helper-${packChannel}-${version}.zip`;
      const readmeText = buildMerchantInstallReadme({
        folderName: MERCHANT_FOLDER_NAME,
        version,
      });
      const bundleEntries = [
        { name: "安装说明.txt", data: Buffer.from(readmeText, "utf8") },
        ...packedFiles.map((item) => ({ name: `${MERCHANT_FOLDER_NAME}/${item.name}`, data: item.data })),
      ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const bundleBytes = zipStore(bundleEntries);
      const bundlePath = join(output, bundleFileName);
      const bundleSha256 = createHash("sha256").update(bundleBytes).digest("hex");
      const bundleMetaPath = join(output, "release-meta-merchant.json");
      const bundleMeta = releaseMetaDocument({
        channel: packChannel,
        extensionId,
        fileName: bundleFileName,
        version,
        zipSha256: bundleSha256,
        sizeBytes: bundleBytes.length,
      });
      writeFileSync(bundlePath, bundleBytes);
      writeFileSync(bundleMetaPath, stableStringify(bundleMeta));
      merchantBundleInfo = {
        merchantBundlePath: bundlePath,
        merchantBundleMetaPath: bundleMetaPath,
        merchantBundleFileName: bundleFileName,
        merchantBundleSha256: bundleSha256,
        merchantBundleSizeBytes: bundleBytes.length,
      };
    }
    return {
      zipPath,
      metaPath,
      fileName,
      extensionId,
      zipSha256,
      sizeBytes,
      version,
      channel: packChannel,
      uiProfile: resolvedUiProfile,
      registerPath: SHELL_REGISTER_PATH,
      releaseMeta,
      unpackedDir: unpackedPath,
      ...merchantBundleInfo,
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function takeArg(argv, index, flag) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) fail(`${flag} 缺少参数`);
  return value;
}

function parseCli(argv) {
  const options = { signingKeys: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--root") options.rootDir = takeArg(argv, i, arg), i += 1;
    else if (arg === "--out") options.outDir = takeArg(argv, i, arg), i += 1;
    else if (arg === "--channel") options.channel = takeArg(argv, i, arg), i += 1;
    else if (arg === "--version") options.versionOverride = takeArg(argv, i, arg), i += 1;
    else if (arg === "--manifest-key") options.manifestKey = takeArg(argv, i, arg), i += 1;
    else if (arg === "--manifest-key-file") options.manifestKey = readFileSync(takeArg(argv, i, arg), "utf8"), i += 1;
    else if (arg === "--base-url") options.flowReleaseBaseUrl = takeArg(argv, i, arg), i += 1;
    else if (arg === "--device-id") options.deviceId = takeArg(argv, i, arg), i += 1;
    else if (arg === "--account-slot") options.accountSlot = takeArg(argv, i, arg), i += 1;
    else if (arg === "--unpacked-dir") options.unpackedDir = takeArg(argv, i, arg), i += 1;
    else if (arg === "--ui-profile") options.uiProfile = takeArg(argv, i, arg), i += 1;
    else if (arg === "--workbench-url") options.workbenchUrl = takeArg(argv, i, arg), i += 1;
    else if (arg === "--merchant-bundle") options.merchantBundle = true;
    else if (arg === "--fetch-keys") options.fetchKeys = true;
    else if (arg === "--cookie") options.cookie = takeArg(argv, i, arg), i += 1;
    else if (arg === "--insecure") options.insecure = true;
    else if (arg === "--signing-keys") {
      Object.assign(options.signingKeys, normalizeSigningKeys(readJson(takeArg(argv, i, arg))));
      i += 1;
    } else if (arg === "--signing-key") {
      const pair = takeArg(argv, i, arg);
      const eq = pair.indexOf("=");
      if (eq <= 0) fail("--signing-key 需要 kid=base64");
      options.signingKeys[pair.slice(0, eq)] = pair.slice(eq + 1);
      i += 1;
    } else fail(`未知参数: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`用法: node scripts/build-enterprise-zip.mjs [--manifest-key <base64-spki>] [选项]

选项:
  --root <dir>              仓库根目录，默认是脚本上级目录
  --out <dir>               输出目录，默认 dist/company
  --version <semver>        覆盖 manifest.version
  --channel <name>          渠道，默认 prod（仍可用 dev 或其它小写通道名）
  --base-url <url>          写入 flow-release-defaults.json，并注入无端口的网关 host_permissions
  --device-id <id>          写入 flow-release-defaults.json 的 deviceId
  --account-slot <slot>     写入 flow-release-defaults.json 的 accountSlot
  --unpacked-dir <dir>      输出与 ZIP 内容一致的解包目录
  --ui-profile <profile>    界面形态：full（默认完整版）或 merchant（客户精简版，仅保留新对话与历史）
  --workbench-url <url>     写入客户版 ui-profile.json 与安装说明的工作台地址
  --merchant-bundle         额外打包可直接发给客户的 ZIP（含「跨境助手/」和「安装说明.txt」）
  --signing-key <kid=b64>   内置验签公钥，可重复；可补充 --fetch-keys 的结果
  --signing-keys <file>     公钥表 JSON
  --manifest-key <base64>   公司扩展公钥；未传时读取环境变量 PAGELENS_MANIFEST_KEY
  --manifest-key-file <f>   从文件读取 manifest.key
  --fetch-keys              POST <base-url>/api/pagelens/flows/keys，拉取未吊销公钥
  --cookie <str>            拉取公钥时附带的 Cookie，不会写入包内
  --insecure                仅当前进程设置 NODE_TLS_REJECT_UNAUTHORIZED=0

登记: POST ${SHELL_REGISTER_PATH}，正文为输出目录里的 release-meta.json`);
}

async function main() {
  const options = parseCli(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const result = await buildEnterpriseZip({
    rootDir: options.rootDir || resolve(here, ".."),
    outDir: options.outDir || resolve(here, "../dist/company"),
    channel: options.channel,
    manifestKey: options.manifestKey,
    signingKeys: options.signingKeys,
    versionOverride: options.versionOverride,
    flowReleaseBaseUrl: options.flowReleaseBaseUrl,
    unpackedDir: options.unpackedDir,
    deviceId: options.deviceId,
    accountSlot: options.accountSlot,
    uiProfile: options.uiProfile,
    workbenchUrl: options.workbenchUrl,
    merchantBundle: options.merchantBundle,
    fetchKeys: options.fetchKeys,
    cookie: options.cookie,
    insecure: options.insecure,
  });
  console.log(`${result.zipPath}`);
  if (result.merchantBundlePath) {
    console.log(`merchantBundle=${result.merchantBundlePath}`);
    console.log(`merchantBundleMeta=${result.merchantBundleMetaPath}`);
    console.log(`merchantBundleSha256=${result.merchantBundleSha256}`);
    console.log(`merchantBundleSizeBytes=${result.merchantBundleSizeBytes}`);
  }
  if (result.unpackedDir) console.log(`unpackedDir=${result.unpackedDir}`);
  console.log(`extensionId=${result.extensionId}`);
  console.log(`zipSha256=${result.zipSha256}`);
  console.log(`sizeBytes=${result.sizeBytes}`);
  console.log(`POST ${result.registerPath} <= ${result.metaPath}`);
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
