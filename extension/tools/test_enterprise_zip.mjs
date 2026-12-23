import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";
import {
  buildEnterpriseZip,
  buildEnterpriseManifest,
  chromeExtensionIdFromSha256,
  extensionIdFromManifestKey,
  isExcludedExtensionPath,
} from "../../scripts/build-enterprise-zip.mjs";
import {
  ENTERPRISE_ELEVATED_PERMISSIONS,
  WORKFLOW_HOST_PERMISSIONS,
  isValidMv3HostPattern,
} from "../lib/workflow-host-permissions.js";

const repoRoot = new URL("../../", import.meta.url);
const builderScript = fileURLToPath(new URL("../../scripts/build-enterprise-zip.mjs", import.meta.url));
const MANIFEST_KEY = "MCowBQYDK2VwAyEAX16CZwaNfCLwFLUlZsOMayYHHciY9n6SnBO3+vQLGro=";
const GATEWAY_BASE_URL = "https://10.2.31.12:21006/aipaas-cgw/ai-agent-node";
const GATEWAY_HOST_PERMISSION = "https://10.2.31.12/*";
const EXPECTED_ID = "fbmilmbfdbgbaedobppajfpcipjicobb";
const SIGNING_PUB = "AQIDBAUGBwgJCgsMDQ4PEA==";

function repoPath(...parts) {
  return new URL(parts.join("/"), repoRoot);
}

function readZip(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, "zip EOCD");
  const count = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n += 1) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOff = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50);
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    assert.ok(method === 0 || method === 8, `${name} 压缩方法应为 STORE 或 DEFLATE`);
    assert.equal(buf.readUInt16LE(localOff + 8), method, `${name} 本地压缩方法`);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    let data = buf.subarray(dataStart, dataStart + compSize);
    if (method === 8) data = inflateRawSync(data);
    assert.equal(data.length, uncompSize, `${name} 解压长度`);
    assert.equal(crc32(data) >>> 0, crc, `${name} CRC`);
    assert.equal(buf.readUInt16LE(localOff + 10), 0, "固定 DOS 时间");
    assert.equal(buf.readUInt16LE(localOff + 12), 0x21, "固定 DOS 日期");
    entries.push({ name, data, method });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function entry(entries, name) {
  const found = entries.find((item) => item.name === name);
  assert.ok(found, `zip 内缺少 ${name}`);
  return found;
}

function writeFixture() {
  const root = mkdtempSync(join(tmpdir(), "pagelens-enterprise-fixture-"));
  const ext = join(root, "extension");
  mkdirSync(join(ext, "tools"), { recursive: true });
  mkdirSync(join(ext, "flows", "xiaohongshu", "tests"), { recursive: true });
  mkdirSync(join(ext, "integrations"), { recursive: true });
  writeFileSync(join(ext, "manifest.json"), `${JSON.stringify({
    manifest_version: 3,
    name: "chrome-auto-agent",
    version: "0.12.1",
    permissions: ["storage", "sidePanel"],
    background: { service_worker: "sw.js", type: "module" },
  }, null, 2)}\n`);
  writeFileSync(join(ext, "sw.js"), "export const KEEP_ME_IN_ENTERPRISE_ZIP = true;\n");
  writeFileSync(join(ext, "keep.txt"), "KEEP_ME_IN_ENTERPRISE_ZIP\n");
  writeFileSync(join(ext, "tools", "hidden.txt"), "TOOLS_DIR_SHOULD_NOT_SHIP\n");
  writeFileSync(join(ext, "flows", "xiaohongshu", "tests", "hidden.txt"), "TESTS_DIR_SHOULD_NOT_SHIP\n");
  writeFileSync(join(ext, "flows", "xiaohongshu", "panel.js"), "export const panel = true;\n");
  writeFileSync(join(ext, "flows", "xiaohongshu", "README.md"), "README_SHOULD_NOT_SHIP\n");
  writeFileSync(join(ext, "integrations", "worker.test.js"), "TESTJS_SHOULD_NOT_SHIP\n");
  writeFileSync(join(ext, "integrations", "worker.test.mjs"), "TESTMJS_SHOULD_NOT_SHIP\n");
  writeFileSync(join(ext, "app.js.map"), "MAP_SHOULD_NOT_SHIP\n");
  writeFileSync(join(ext, "local-development.json"), "{\"marker\":\"LOCAL_DEV_SHOULD_NOT_SHIP\"}\n");
  writeFileSync(join(ext, ".DS_Store"), "DS_STORE_SHOULD_NOT_SHIP\n");
  return root;
}

function walkFiles(root) {
  const files = new Map();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? join(root, rel) : root;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile()) files.set(child, readFileSync(join(abs, entry.name)));
    }
  }
  return files;
}

function assertUnpackedMatchesZip(unpackedDir, entries) {
  const files = walkFiles(unpackedDir);
  assert.deepEqual([...files.keys()].sort(), entries.map((item) => item.name).sort());
  for (const item of entries) {
    assert.equal(files.get(item.name).equals(item.data), true, item.name);
  }
}

function assertEnterprisePermissions(manifest, source) {
  const promoted = ENTERPRISE_ELEVATED_PERMISSIONS.filter((permission) =>
    source.optional_permissions?.includes(permission),
  );
  const expectedRequired = new Set([...(source.permissions || []), ...promoted]);
  assert.deepEqual(new Set(manifest.permissions), expectedRequired);
  assert.equal(manifest.permissions.length, expectedRequired.size, "必需权限应去重");
  assert.deepEqual(
    manifest.optional_permissions,
    (source.optional_permissions || []).filter((permission) => !promoted.includes(permission)),
  );
}

function runBuilder(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [builderScript, ...args], {
      env: options.env || process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const result = {
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code === 0) {
        resolve(result);
        return;
      }
      const error = new Error(result.stderr || `builder exited ${code}`);
      error.stderr = result.stderr;
      error.stdout = result.stdout;
      error.status = code;
      reject(error);
    });
  });
}

function forbidden(name) {
  const parts = name.split("/");
  const base = parts[parts.length - 1];
  return parts.includes("tools")
    || parts.includes("tests")
    || base === "local-development.json"
    || base === "README.md"
    || base === ".DS_Store"
    || base.endsWith(".test.js")
    || base.endsWith(".test.mjs")
    || base.endsWith(".map");
}

test("Chrome 扩展 ID 由 SHA-256 前 16 字节映射到 a-p", () => {
  const digest = Buffer.alloc(32);
  digest[0] = 0x00;
  digest[1] = 0x0f;
  digest[2] = 0x10;
  digest[3] = 0xff;
  assert.equal(chromeExtensionIdFromSha256(digest), `${"aaapbapp"}${"a".repeat(24)}`);
  assert.equal(extensionIdFromManifestKey(MANIFEST_KEY), EXPECTED_ID);
  assert.match(EXPECTED_ID, /^[a-p]{32}$/);
  assert.equal(extensionIdFromManifestKey(`\n${MANIFEST_KEY}\n`), EXPECTED_ID);
  assert.throws(() => extensionIdFromManifestKey("not-a-key"), /manifestKey/);
});

test("排除测试、工具目录和开发文件", () => {
  assert.equal(isExcludedExtensionPath("tools/test_enterprise_zip.mjs"), true);
  assert.equal(isExcludedExtensionPath("flows/xiaohongshu/tests/test_xhs_panel.mjs"), true);
  assert.equal(isExcludedExtensionPath("integrations/worker.test.js"), true);
  assert.equal(isExcludedExtensionPath("integrations/worker.test.mjs"), true);
  assert.equal(isExcludedExtensionPath("vendor/app.js.map"), true);
  assert.equal(isExcludedExtensionPath("local-development.json"), true);
  assert.equal(isExcludedExtensionPath("flows/README.md"), true);
  assert.equal(isExcludedExtensionPath(".DS_Store"), true);
  assert.equal(isExcludedExtensionPath("flows/xiaohongshu/panel.js"), false);
  assert.equal(isExcludedExtensionPath("sw.js"), false);
});

test("非法版本、unsafe-eval、远程脚本和 sandbox 不能进企业包", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-out-"));
  try {
    await assert.rejects(
      () => buildEnterpriseZip({ rootDir: root, outDir: out, manifestKey: MANIFEST_KEY, versionOverride: "1.2" }),
      /SemVer/,
    );
    await assert.rejects(
      () => buildEnterpriseZip({ rootDir: root, outDir: out, manifestKey: MANIFEST_KEY, versionOverride: "" }),
      /SemVer/,
    );
    const manifestPath = join(root, "extension", "manifest.json");
    const source = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({
      ...source,
      content_security_policy: { extension_pages: "script-src 'self' 'unsafe-eval'; object-src 'self'" },
    }));
    await assert.rejects(
      () => buildEnterpriseZip({ rootDir: root, outDir: out, manifestKey: MANIFEST_KEY }),
      /unsafe-eval/,
    );
    writeFileSync(manifestPath, JSON.stringify({
      ...source,
      content_security_policy: { extension_pages: "script-src 'self' https://cdn.example.com; object-src 'self'" },
    }));
    await assert.rejects(
      () => buildEnterpriseZip({ rootDir: root, outDir: out, manifestKey: MANIFEST_KEY }),
      /远程脚本源/,
    );
    writeFileSync(manifestPath, JSON.stringify({ ...source, sandbox: { pages: ["sandbox.html"] } }));
    await assert.rejects(
      () => buildEnterpriseZip({ rootDir: root, outDir: out, manifestKey: MANIFEST_KEY }),
      /sandbox/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("夹具包可复现，并且不带测试文件", async () => {
  const root = writeFixture();
  const outA = mkdtempSync(join(tmpdir(), "pagelens-enterprise-a-"));
  const outB = mkdtempSync(join(tmpdir(), "pagelens-enterprise-b-"));
  try {
    const first = await buildEnterpriseZip({
      rootDir: root,
      outDir: outA,
      channel: "enterprise",
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.0",
      flowReleaseBaseUrl: "https://gateway.example.invalid/api/",
      signingKeys: { "flow-root": SIGNING_PUB },
    });
    const second = await buildEnterpriseZip({
      rootDir: root,
      outDir: outB,
      channel: "enterprise",
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.0",
      flowReleaseBaseUrl: "https://gateway.example.invalid/api/",
      signingKeys: [{ keyId: "flow-root", publicKey: SIGNING_PUB }],
    });
    const zipA = readFileSync(first.zipPath);
    const zipB = readFileSync(second.zipPath);
    assert.equal(zipA.equals(zipB), true);
    assert.equal(readFileSync(first.metaPath, "utf8"), readFileSync(second.metaPath, "utf8"));
    const hash = createHash("sha256").update(zipA).digest("hex");
    const meta = JSON.parse(readFileSync(first.metaPath, "utf8"));
    assert.equal(meta.zipSha256, hash);
    assert.equal(meta.zip_sha256, hash);
    assert.equal(meta.sizeBytes, zipA.length);
    assert.equal(meta.extensionId, EXPECTED_ID);
    assert.equal(meta.extension_id, EXPECTED_ID);
    assert.equal(meta.shellVersion, "0.13.0");
    assert.equal(meta.fileName, "pagelens-enterprise-enterprise-0.13.0.zip");
    assert.equal(first.extensionId, EXPECTED_ID);
    const entries = readZip(zipA);
    const names = entries.map((item) => item.name);
    assert.equal(names.some(forbidden), false);
    assert.equal(zipA.includes(Buffer.from("TOOLS_DIR_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("TESTS_DIR_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("TESTJS_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("TESTMJS_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("README_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("MAP_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("LOCAL_DEV_SHOULD_NOT_SHIP")), false);
    assert.equal(zipA.includes(Buffer.from("DS_STORE_SHOULD_NOT_SHIP")), false);
    assert.equal(entry(entries, "keep.txt").data.includes(Buffer.from("KEEP_ME_IN_ENTERPRISE_ZIP")), true);
    assert.equal(entry(entries, "sw.js").data.includes(Buffer.from("KEEP_ME_IN_ENTERPRISE_ZIP")), true);
    const manifest = JSON.parse(entry(entries, "manifest.json").data.toString("utf8"));
    assert.equal(manifest.key, MANIFEST_KEY);
    assert.equal(manifest.incognito, "not_allowed");
    assert.equal(manifest.version, "0.13.0");
    assert.deepEqual(manifest.permissions, ["storage", "sidePanel"]);
    assert.equal(manifest.content_security_policy.extension_pages, "script-src 'self'; object-src 'self'");
    assert.deepEqual(manifest.host_permissions, ["https://gateway.example.invalid/*"]);
    const defaults = JSON.parse(entry(entries, "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(defaults.channel, "enterprise");
    assert.equal(defaults.baseUrl, "https://gateway.example.invalid/api");
    assert.equal(defaults.deviceId, "");
    assert.equal(defaults.accountSlot, "");
    assert.equal(defaults.enabled, true);
    assert.equal(defaults.trustedPublicKeys["flow-root"], SIGNING_PUB);
    assert.equal(names.includes("flows/xiaohongshu/panel.js"), true);
    execFileSync("unzip", ["-tqq", first.zipPath], { stdio: "pipe" });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outA, { recursive: true, force: true });
    rmSync(outB, { recursive: true, force: true });
  }
});

test("源清单仅预授权注册表中的工作流站点，并将 DNR 声明为必需权限", () => {
  const source = JSON.parse(readFileSync(repoPath("extension/manifest.json"), "utf8"));
  assert.deepEqual(source.host_permissions, WORKFLOW_HOST_PERMISSIONS);
  assert.equal(new Set(source.host_permissions).size, 58);
  for (const pattern of source.host_permissions) {
    assert.ok(isValidMv3HostPattern(pattern), pattern);
  }
  assert.equal(source.host_permissions.includes("http://127.0.0.1/*"), false);
  assert.equal(source.host_permissions.includes("http://localhost/*"), false);
  assert.deepEqual(source.optional_host_permissions, ["<all_urls>", "http://*/*", "https://*/*", "file://*/*"]);
  assert.equal(source.permissions.length, 11);
  assert.ok(source.permissions.includes("declarativeNetRequestWithHostAccess"));
  assert.equal(source.optional_permissions.length, 15);
  assert.equal(source.optional_permissions.includes("declarativeNetRequestWithHostAccess"), false);
});

test("full 企业清单仅提升源清单声明的可选 API，并去重已必需的权限", () => {
  const source = {
    manifest_version: 3,
    permissions: ["storage", "nativeMessaging"],
    optional_permissions: ["cookies", "downloads", "nativeMessaging"],
  };
  const { manifest } = buildEnterpriseManifest(source, {
    manifestKey: MANIFEST_KEY,
    version: "0.12.1",
    uiProfile: "full",
  });
  assert.deepEqual(manifest.permissions, ["storage", "nativeMessaging", "cookies"]);
  assert.deepEqual(manifest.optional_permissions, ["downloads"]);
  assert.equal(manifest.host_permissions, undefined);
});

test("真实仓库 full 企业 ZIP 锁死扩展 ID、提升必需权限并写登记摘要", { timeout: 25_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-real-"));
  const root = fileURLToPath(repoRoot);
  try {
    const { publicKey } = generateKeyPairSync("ed25519");
    const signingPub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const result = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      channel: "enterprise",
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.12.1",
      flowReleaseBaseUrl: "https://gateway.example.invalid/api/",
      signingKeys: { "flow-root": signingPub },
    });
    const zipBytes = readFileSync(result.zipPath);
    const hash = createHash("sha256").update(zipBytes).digest("hex");
    const meta = JSON.parse(readFileSync(result.metaPath, "utf8"));
    assert.equal(result.extensionId, EXPECTED_ID);
    assert.match(result.extensionId, /^[a-p]{32}$/);
    assert.equal(meta.zipSha256, hash);
    assert.equal(meta.zip_sha256, hash);
    assert.equal(result.zipSha256, hash);
    assert.equal(meta.sizeBytes, zipBytes.length);
    assert.equal(meta.size_bytes, zipBytes.length);
    assert.equal(meta.schemaMax, 1);
    const entries = readZip(zipBytes);
    const names = entries.map((item) => item.name);
    assert.ok(names.length > 50, "真实扩展应打进多个文件");
    assert.equal(names.some(forbidden), false);
    assert.equal(names.includes("extension/manifest.json"), false);
    assert.equal(names.includes("tools/test_enterprise_zip.mjs"), false);
    assert.equal(names.includes("integrations/cross-border/worker.test.js"), false);
    assert.equal(names.includes("flows/xiaohongshu/README.md"), false);
    assert.equal(names.includes("sw.js"), true);
    assert.equal(names.includes("flows/xiaohongshu/panel.js"), true);
    const manifest = JSON.parse(entry(entries, "manifest.json").data.toString("utf8"));
    const source = JSON.parse(readFileSync(repoPath("extension/manifest.json"), "utf8"));
    assert.equal(manifest.key, MANIFEST_KEY);
    assert.equal(manifest.incognito, "not_allowed");
    assert.equal(manifest.version, "0.12.1");
    assertEnterprisePermissions(manifest, source);
    assert.equal(manifest.content_security_policy.extension_pages.includes("unsafe-eval"), false);
    assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
    const defaults = JSON.parse(entry(entries, "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(defaults.channel, "enterprise");
    assert.equal(defaults.baseUrl, "https://gateway.example.invalid/api");
    assert.equal(defaults.deviceId, "");
    assert.equal(defaults.accountSlot, "");
    assert.equal(defaults.trustedPublicKeys["flow-root"], signingPub);
    assert.deepEqual(manifest.host_permissions, [...WORKFLOW_HOST_PERMISSIONS, "https://gateway.example.invalid/*"]);
    assert.deepEqual(manifest.optional_host_permissions, source.optional_host_permissions);
    execFileSync("unzip", ["-tqq", result.zipPath], { stdio: "pipe" });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("省略 baseUrl 时不注入 host_permissions，device-id 仍可单独写入", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-omit-"));
  try {
    await assert.rejects(
      () => buildEnterpriseZip({
        rootDir: root,
        outDir: out,
        manifestKey: MANIFEST_KEY,
        unpackedDir: join(root, "extension", "loaded"),
      }),
      /unpackedDir/,
    );
    const plain = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      manifestKey: MANIFEST_KEY,
    });
    const plainEntries = readZip(readFileSync(plain.zipPath));
    const plainManifest = JSON.parse(entry(plainEntries, "manifest.json").data.toString("utf8"));
    assert.equal(plainManifest.host_permissions, undefined);
    assert.equal(plain.unpackedDir, "");
    assert.equal(plainEntries.some((item) => item.name === "flow-release-defaults.json"), false);

    const identified = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.1",
      deviceId: "device-only",
      accountSlot: "slot-only",
    });
    const identifiedManifest = JSON.parse(entry(readZip(readFileSync(identified.zipPath)), "manifest.json").data.toString("utf8"));
    const identifiedDefaults = JSON.parse(entry(readZip(readFileSync(identified.zipPath)), "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(identifiedManifest.host_permissions, undefined);
    assert.equal(identifiedDefaults.deviceId, "device-only");
    assert.equal(identifiedDefaults.accountSlot, "slot-only");
    assert.equal(identifiedDefaults.baseUrl, "");
    assert.equal(identifiedDefaults.enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("网关 host_permissions 去掉端口，解包目录与 ZIP 字节一致", async () => {
  const root = writeFixture();
  const manifestPath = join(root, "extension", "manifest.json");
  const source = JSON.parse(readFileSync(manifestPath, "utf8"));
  source.host_permissions = ["https://seller.example/*", GATEWAY_HOST_PERMISSION, GATEWAY_HOST_PERMISSION];
  source.optional_host_permissions = ["<all_urls>"];
  writeFileSync(manifestPath, `${JSON.stringify(source, null, 2)}\n`);
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-host-"));
  const unpackedParent = mkdtempSync(join(tmpdir(), "pagelens-enterprise-unpacked-"));
  const unpacked = join(unpackedParent, "ext");
  mkdirSync(unpacked, { recursive: true });
  writeFileSync(join(unpacked, "stale.txt"), "STALE_SHOULD_NOT_SURVIVE\n");
  try {
    const packed = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.2",
      flowReleaseBaseUrl: GATEWAY_BASE_URL,
      unpackedDir: unpacked,
      deviceId: "device-enterprise-1",
      accountSlot: "slot-a",
    });
    const withoutUnpacked = await buildEnterpriseZip({
      rootDir: root,
      outDir: join(out, "again"),
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.2",
      flowReleaseBaseUrl: GATEWAY_BASE_URL,
      deviceId: "device-enterprise-1",
      accountSlot: "slot-a",
    });
    assert.equal(readFileSync(packed.zipPath).equals(readFileSync(withoutUnpacked.zipPath)), true);
    assert.equal(packed.unpackedDir, unpacked);
    const entries = readZip(readFileSync(packed.zipPath));
    const manifest = JSON.parse(entry(entries, "manifest.json").data.toString("utf8"));
    assert.deepEqual(manifest.host_permissions, ["https://seller.example/*", GATEWAY_HOST_PERMISSION]);
    assert.equal(manifest.host_permissions.includes("https://10.2.31.12:21006/*"), false);
    assert.equal(manifest.host_permissions.includes("<all_urls>"), false);
    assert.deepEqual(manifest.optional_host_permissions, ["<all_urls>"]);
    const defaults = JSON.parse(entry(entries, "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(defaults.baseUrl, GATEWAY_BASE_URL);
    assert.equal(defaults.deviceId, "device-enterprise-1");
    assert.equal(defaults.accountSlot, "slot-a");
    assert.equal(defaults.enabled, true);
    assertUnpackedMatchesZip(unpacked, entries);
    assert.equal(walkFiles(unpacked).has("stale.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    rmSync(unpackedParent, { recursive: true, force: true });
  }
});

test("CLI --base-url 与 --unpacked-dir 产出相同的无端口权限", () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-cli-"));
  const unpackedParent = mkdtempSync(join(tmpdir(), "pagelens-enterprise-cli-unpacked-"));
  const unpacked = join(unpackedParent, "ext");
  try {
    execFileSync(process.execPath, [
      builderScript,
      "--root", root,
      "--out", out,
      "--manifest-key", MANIFEST_KEY,
      "--version", "0.13.3",
      "--base-url", GATEWAY_BASE_URL,
      "--unpacked-dir", unpacked,
      "--device-id", "device-cli",
      "--account-slot", "slot-cli",
    ], { stdio: "pipe" });
    const entries = readZip(readFileSync(join(out, "pagelens-enterprise-prod-0.13.3.zip")));
    const manifest = JSON.parse(entry(entries, "manifest.json").data.toString("utf8"));
    assert.deepEqual(manifest.host_permissions, [GATEWAY_HOST_PERMISSION]);
    assert.equal(manifest.host_permissions.some((item) => item.includes(":21006")), false);
    const defaults = JSON.parse(entry(entries, "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(defaults.channel, "prod");
    const meta = JSON.parse(readFileSync(join(out, "release-meta.json"), "utf8"));
    assert.equal(meta.channel, "prod");
    assert.equal(defaults.baseUrl, GATEWAY_BASE_URL);
    assert.equal(defaults.deviceId, "device-cli");
    assert.equal(defaults.accountSlot, "slot-cli");
    assert.equal(defaults.locked, true);
    assertUnpackedMatchesZip(unpacked, entries);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    rmSync(unpackedParent, { recursive: true, force: true });
  }
});

test("企业打包剔除本机开发文件（local-settings.json、apply-local.html 与未显式配置的 flow-release-defaults.json）", async () => {
  const root = writeFixture();
  const extDir = join(root, "extension");
  writeFileSync(join(extDir, "local-settings.json"), '{"apiKey":"secret"}\n');
  writeFileSync(join(extDir, "apply-local.html"), "<script type='module'>console.log(1)</script>\n");
  writeFileSync(join(extDir, "flow-release-defaults.json"), '{"enabled":true,"locked":false,"baseUrl":"https://dev.local"}\n');
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-noleak-"));
  const unpackedParent = mkdtempSync(join(tmpdir(), "pagelens-enterprise-noleak-unpacked-"));
  const unpacked = join(unpackedParent, "ext");
  try {
    const packed = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.4",
      unpackedDir: unpacked,
    });
    const entries = readZip(readFileSync(packed.zipPath));
    const names = new Set(entries.map((item) => item.name));
    assert.equal(names.has("local-settings.json"), false);
    assert.equal(names.has("apply-local.html"), false);
    assert.equal(names.has("flow-release-defaults.json"), false);
    const unpackedFiles = walkFiles(unpacked);
    assert.equal(unpackedFiles.has("local-settings.json"), false);
    assert.equal(unpackedFiles.has("apply-local.html"), false);
    assert.equal(unpackedFiles.has("flow-release-defaults.json"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    rmSync(unpackedParent, { recursive: true, force: true });
  }
});

test("默认 channel 是 prod，显式 dev 仍然可用", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-channel-"));
  try {
    const prod = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      manifestKey: MANIFEST_KEY,
      flowReleaseBaseUrl: GATEWAY_BASE_URL,
    });
    assert.equal(prod.channel, "prod");
    assert.equal(prod.fileName, "pagelens-enterprise-prod-0.12.1.zip");
    const prodDefaults = JSON.parse(entry(readZip(readFileSync(prod.zipPath)), "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(prodDefaults.channel, "prod");
    const dev = await buildEnterpriseZip({
      rootDir: root,
      outDir: join(out, "dev"),
      manifestKey: MANIFEST_KEY,
      channel: "dev",
    });
    assert.equal(dev.channel, "dev");
    assert.equal(dev.fileName, "pagelens-enterprise-dev-0.12.1.zip");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("PAGELENS_MANIFEST_KEY 在未传 --manifest-key 时兜底，显式参数优先", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-envkey-"));
  const previous = process.env.PAGELENS_MANIFEST_KEY;
  const otherKey = "MCowBQYDK2VwAyEA7f3kQ2m0m9o1p2q3r4s5t6u7v8w9x0y1z2A3B4C5D=";
  try {
    delete process.env.PAGELENS_MANIFEST_KEY;
    await assert.rejects(
      () => buildEnterpriseZip({ rootDir: root, outDir: out }),
      /manifestKey/,
    );
    const envWithoutKey = { ...process.env };
    delete envWithoutKey.PAGELENS_MANIFEST_KEY;
    assert.throws(
      () => execFileSync(process.execPath, [builderScript, "--root", root, "--out", out], { env: envWithoutKey, stdio: "pipe" }),
      (error) => {
        assert.match(String(error.stderr), /manifestKey/);
        return true;
      },
    );
    process.env.PAGELENS_MANIFEST_KEY = MANIFEST_KEY;
    const fromEnv = await buildEnterpriseZip({ rootDir: root, outDir: out, versionOverride: "0.13.5" });
    const envManifest = JSON.parse(entry(readZip(readFileSync(fromEnv.zipPath)), "manifest.json").data.toString("utf8"));
    assert.equal(envManifest.key, MANIFEST_KEY);
    execFileSync(process.execPath, [
      builderScript,
      "--root", root,
      "--out", join(out, "cli"),
      "--version", "0.13.6",
    ], {
      env: { ...process.env, PAGELENS_MANIFEST_KEY: MANIFEST_KEY },
      stdio: "pipe",
    });
    const cliManifest = JSON.parse(entry(
      readZip(readFileSync(join(out, "cli", "pagelens-enterprise-prod-0.13.6.zip"))),
      "manifest.json",
    ).data.toString("utf8"));
    assert.equal(cliManifest.key, MANIFEST_KEY);
    process.env.PAGELENS_MANIFEST_KEY = otherKey;
    const explicit = await buildEnterpriseZip({
      rootDir: root,
      outDir: join(out, "explicit"),
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.7",
    });
    const explicitManifest = JSON.parse(entry(readZip(readFileSync(explicit.zipPath)), "manifest.json").data.toString("utf8"));
    assert.equal(explicitManifest.key, MANIFEST_KEY);
  } finally {
    if (previous == null) delete process.env.PAGELENS_MANIFEST_KEY;
    else process.env.PAGELENS_MANIFEST_KEY = previous;
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("--fetch-keys 以 POST 拉取活跃公钥，过滤 revoked，并允许显式公钥补充", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-fetch-"));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/unauthorized/")) {
      return { status: 401, ok: false, async json() { return { ok: false }; } };
    }
    return {
      status: 200,
      ok: true,
      async json() {
        return {
          keys: [
            { keyId: "k-active", publicKey: "PUB_ACTIVE", status: "active" },
            { keyId: "k-revoked", publicKey: "PUB_REVOKED", status: "revoked" },
            { keyId: "k-num", publicKey: "PUB_NUM", status: 3 },
            { keyId: "k-enabled", publicKey: "PUB_ENABLED", status: "enabled" },
          ],
        };
      },
    };
  };
  try {
    await assert.rejects(
      () => buildEnterpriseZip({
        rootDir: root,
        outDir: out,
        manifestKey: MANIFEST_KEY,
        fetchKeys: true,
        fetchImpl,
      }),
      /--fetch-keys 需要非空的 --base-url/,
    );
    assert.equal(calls.length, 0);
    await assert.rejects(
      () => buildEnterpriseZip({
        rootDir: root,
        outDir: out,
        manifestKey: MANIFEST_KEY,
        fetchKeys: true,
        flowReleaseBaseUrl: "https://gateway.example.invalid/unauthorized",
        fetchImpl,
      }),
      /未登录/,
    );
    const cookie = "session=pagelens-fetch-keys-secret";
    const packed = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.8",
      flowReleaseBaseUrl: `${GATEWAY_BASE_URL}/`,
      fetchKeys: true,
      cookie,
      fetchImpl,
      signingKeys: { "k-extra": "PUB_EXTRA" },
    });
    assert.equal(calls.length, 2);
    const call = calls[1];
    assert.equal(call.url, `${GATEWAY_BASE_URL}/api/pagelens/flows/keys`);
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.headers.accept, "application/json");
    assert.equal(call.init.headers["content-type"], "application/json");
    assert.equal(call.init.headers.cookie, cookie);
    assert.equal(call.init.body, "{}");
    assert.deepEqual(JSON.parse(call.init.body), {});
    assert.equal(call.init.redirect, "manual");
    const defaults = JSON.parse(entry(readZip(readFileSync(packed.zipPath)), "flow-release-defaults.json").data.toString("utf8"));
    assert.deepEqual(defaults.trustedPublicKeys, {
      "k-active": "PUB_ACTIVE",
      "k-enabled": "PUB_ENABLED",
      "k-extra": "PUB_EXTRA",
    });
    const zipBytes = readFileSync(packed.zipPath);
    assert.equal(zipBytes.includes(Buffer.from(cookie)), false);
    assert.equal(zipBytes.includes(Buffer.from("PUB_REVOKED")), false);
    assert.equal(zipBytes.includes(Buffer.from("PUB_NUM")), false);
    await assert.rejects(
      () => buildEnterpriseZip({
        rootDir: root,
        outDir: join(out, "empty"),
        manifestKey: MANIFEST_KEY,
        fetchKeys: true,
        flowReleaseBaseUrl: GATEWAY_BASE_URL,
        fetchImpl: async () => ({
          status: 200,
          ok: true,
          async json() {
            return { keys: [{ keyId: "k-revoked", publicKey: "PUB_REVOKED", status: "revoked" }] };
          },
        }),
      }),
      /没有可用的活跃签名公钥/,
    );
    const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    try {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      await buildEnterpriseZip({
        rootDir: root,
        outDir: join(out, "insecure"),
        manifestKey: MANIFEST_KEY,
        insecure: true,
      });
      assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
    } finally {
      if (previousTls == null) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("CLI --fetch-keys 向网关 POST JSON，过滤 revoked，--insecure 只改当前进程", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-enterprise-fetch-cli-"));
  let seen = null;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen = {
        method: String(req.method || ""),
        url: String(req.url || ""),
        contentType: String(req.headers["content-type"] || ""),
        accept: String(req.headers.accept || ""),
        cookie: String(req.headers.cookie || ""),
        body: Buffer.concat(chunks).toString("utf8"),
      };
      if (req.url === "/api/pagelens/flows/keys" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          keys: [
            { keyId: "k-active", publicKey: "PUB_ACTIVE", status: "active" },
            { keyId: "k-revoked", publicKey: "PUB_REVOKED", status: "revoked" },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const denied = createServer((req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end("{}");
      req.resume();
    });
    await new Promise((resolve) => denied.listen(0, "127.0.0.1", resolve));
    const deniedPort = denied.address().port;
    try {
      await assert.rejects(() => runBuilder([
        "--root", root,
        "--out", out,
        "--manifest-key", MANIFEST_KEY,
        "--base-url", `http://127.0.0.1:${deniedPort}`,
        "--fetch-keys",
      ]), (error) => {
        assert.match(String(error.stderr), /未登录/);
        return true;
      });
    } finally {
      await new Promise((resolve) => denied.close(resolve));
    }
    await runBuilder([
      "--root", root,
      "--out", out,
      "--manifest-key", MANIFEST_KEY,
      "--version", "0.13.9",
      "--base-url", `http://127.0.0.1:${port}`,
      "--fetch-keys",
      "--cookie", "session=demo",
      "--signing-key", "k-extra=PUB_EXTRA",
      "--insecure",
    ]);
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/api/pagelens/flows/keys");
    assert.match(seen.contentType, /application\/json/i);
    assert.match(seen.accept, /application\/json/i);
    assert.equal(seen.cookie, "session=demo");
    assert.deepEqual(JSON.parse(seen.body), {});
    const defaults = JSON.parse(entry(
      readZip(readFileSync(join(out, "pagelens-enterprise-prod-0.13.9.zip"))),
      "flow-release-defaults.json",
    ).data.toString("utf8"));
    assert.deepEqual(defaults.trustedPublicKeys, {
      "k-active": "PUB_ACTIVE",
      "k-extra": "PUB_EXTRA",
    });
    assert.equal(readFileSync(join(out, "release-meta.json"), "utf8").includes("session=demo"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("确定性 DEFLATE 压缩后的 ZIP 可解压，且两次构建 SHA-256 一致", async () => {
  const root = writeFixture();
  writeFileSync(join(root, "extension", "repeat.txt"), `${"A".repeat(2000)}\n`);
  const outA = mkdtempSync(join(tmpdir(), "pagelens-enterprise-deflate-a-"));
  const outB = mkdtempSync(join(tmpdir(), "pagelens-enterprise-deflate-b-"));
  try {
    const first = await buildEnterpriseZip({
      rootDir: root,
      outDir: outA,
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.10",
    });
    const second = await buildEnterpriseZip({
      rootDir: root,
      outDir: outB,
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.13.10",
    });
    const zipA = readFileSync(first.zipPath);
    const zipB = readFileSync(second.zipPath);
    const hashA = createHash("sha256").update(zipA).digest("hex");
    const hashB = createHash("sha256").update(zipB).digest("hex");
    assert.equal(hashA, hashB);
    assert.equal(first.zipSha256, hashA);
    assert.equal(zipA.equals(zipB), true);
    const entries = readZip(zipA);
    const repeated = entry(entries, "repeat.txt");
    assert.equal(repeated.method, 8);
    assert.equal(repeated.data.toString("utf8"), `${"A".repeat(2000)}\n`);
    execFileSync("unzip", ["-tqq", first.zipPath], { stdio: "pipe" });
    const listing = execFileSync("unzip", ["-p", first.zipPath, "repeat.txt"], { stdio: "pipe" });
    assert.equal(listing.toString("utf8"), `${"A".repeat(2000)}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outA, { recursive: true, force: true });
    rmSync(outB, { recursive: true, force: true });
  }
});

test("merchant 客户版写入 ui-profile.json 并生成可直接拖入的单层 ZIP", async () => {
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-merchant-bundle-"));
  try {
    const manifestPath = join(root, "extension", "manifest.json");
    const source = JSON.parse(readFileSync(manifestPath, "utf8"));
    source.optional_permissions = ["downloads", "cookies", "nativeMessaging"];
    writeFileSync(manifestPath, JSON.stringify(source));
    const built = await buildEnterpriseZip({
      rootDir: root,
      outDir: out,
      channel: "prod",
      manifestKey: MANIFEST_KEY,
      versionOverride: "0.14.0",
      flowReleaseBaseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node",
      uiProfile: "merchant",
      merchantBundle: true,
    });
    assert.equal(built.uiProfile, "merchant");
    assert.ok(built.merchantBundlePath);
    assert.equal(built.merchantBundleFileName, "cross-border-helper-prod-0.14.0.zip");

    const flatEntries = readZip(readFileSync(built.zipPath));
    const uiProfile = JSON.parse(entry(flatEntries, "ui-profile.json").data.toString("utf8"));
    assert.equal(uiProfile.profile, "merchant");
    assert.equal(uiProfile.gatewayBaseUrl, "https://allinone.uban360.com/aipaas-cgw/ai-agent-node");
    const manifest = JSON.parse(entry(flatEntries, "manifest.json").data.toString("utf8"));
    assert.equal(manifest.name, "跨境助手");

    const bundleBytes = readFileSync(built.merchantBundlePath);
    const bundleEntries = readZip(bundleBytes);
    assert.equal(built.merchantBundleSha256, built.zipSha256);
    assert.equal(bundleEntries.some(({ name }) => name.endsWith('安装说明.txt') || name.startsWith('跨境助手/')), false);
    assert.deepEqual(JSON.parse(entry(bundleEntries, 'manifest.json').data.toString('utf8')), manifest);
    assertEnterprisePermissions(manifest, source);
    assert.equal(manifest.permissions.includes("tabs"), false, "merchant 构建不给未声明 tabs 的合成夹具新增权限");
    assert.equal(
      manifest.permissions.includes("declarativeNetRequestWithHostAccess"),
      false,
      "merchant 构建不给未声明 DNR 的合成夹具新增权限",
    );
    execFileSync("unzip", ["-tqq", built.merchantBundlePath], { stdio: "pipe" });

    assert.ok(built.merchantBundleMetaPath);
    const merchantMeta = JSON.parse(readFileSync(built.merchantBundleMetaPath, "utf8"));
    assert.equal(merchantMeta.fileName, "cross-border-helper-prod-0.14.0.zip");
    assert.equal(merchantMeta.zipSha256, built.merchantBundleSha256);
    assert.equal(merchantMeta.sizeBytes, bundleBytes.length);
    assert.equal(merchantMeta.extensionId, built.extensionId);
    assert.equal(merchantMeta.shellVersion, "0.14.0");
    assert.equal(merchantMeta.channel, "prod");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("merchant 保留本地工作台，并为网关工作台添加去重的无端口匹配", () => {
  const source = JSON.parse(readFileSync(repoPath("extension/manifest.json"), "utf8"));
  const workbenchHosts = ["http://127.0.0.1", "http://localhost", "https://allinone.uban360.com"];
  const cases = [
    [GATEWAY_BASE_URL, "https://10.2.31.12"],
    ["https://allinone.uban360.com/aipaas-cgw/ai-agent-node", "https://allinone.uban360.com"],
    ["http://[::1]:8811/aipaas-cgw/ai-agent-node", "http://[::1]"],
  ];
  for (const [baseUrl, gateway] of cases) {
    const { manifest } = buildEnterpriseManifest(source, {
      manifestKey: MANIFEST_KEY,
      version: "0.12.15",
      baseUrl,
      uiProfile: "merchant",
    });
    assertEnterprisePermissions(manifest, source);
    for (const permission of ENTERPRISE_ELEVATED_PERMISSIONS) {
      assert.equal(manifest.permissions.includes(permission), true, `真实清单 merchant 应包含 ${permission}`);
    }
    const hosts = new Set([...workbenchHosts, gateway]);
    const expectedHostPermissions = new Set([
      ...WORKFLOW_HOST_PERMISSIONS,
      ...Array.from(hosts, (host) => `${host}/*`),
    ]);
    assert.deepEqual(new Set(manifest.host_permissions), expectedHostPermissions);
    assert.equal(manifest.host_permissions.length, expectedHostPermissions.size);
    const workbenchMatches = Array.from(hosts, (host) => `${host}/ai-shop-cross-country*`).sort();
    assert.deepEqual([...manifest.externally_connectable.matches].sort(), workbenchMatches);
    const marker = manifest.content_scripts.find((script) => (
      script.js.includes("integrations/cross-border/platform-account-marker.js")
    ));
    assert.deepEqual([...marker.matches].sort(), workbenchMatches);
  }
});

test("企业打包拒绝带通配符的网关主机，绝不写入 host_permissions、content_scripts 或 externally_connectable", () => {
  const source = JSON.parse(readFileSync(repoPath("extension/manifest.json"), "utf8"));
  for (const wildcardBase of ["https://*.example.com/api", "https://foo*.example.com/api"]) {
    for (const uiProfile of ["full", "merchant"]) {
      const { manifest } = buildEnterpriseManifest(source, {
        manifestKey: MANIFEST_KEY,
        version: "0.12.16",
        baseUrl: wildcardBase,
        uiProfile,
      });
      assert.equal(manifest.host_permissions.some((item) => item.includes("example.com")), false);
      assert.equal(manifest.externally_connectable.matches.some((item) => item.includes("example.com")), false);
      assert.equal(
        manifest.content_scripts.some((script) => script.matches.some((item) => item.includes("example.com"))),
        false,
      );
    }
  }
});

test("installer profile pins the production ID, merchant UI and cross-border relay without a device identity", async () => {
  const config = JSON.parse(readFileSync(new URL("../../scripts/installer/production.json", import.meta.url)));
  const root = writeFixture();
  const out = mkdtempSync(join(tmpdir(), "pagelens-installer-"));
  try {
    const panel = join(root, "extension", "sidepanel");
    mkdirSync(panel, { recursive: true });
    writeFileSync(join(panel, "index.html"), '<html lang="zh-CN">');
    const built = await buildEnterpriseZip({
      rootDir: root, outDir: out, channel: config.channel, manifestKey: config.key,
      versionOverride: "0.14.0", flowReleaseBaseUrl: config.baseUrl, signingKeys: config.trustedPublicKeys,
      uiProfile: "merchant", bundledRelay: true,
    });
    assert.equal(built.extensionId, "ancgkjlgkdeeihbaldclghfklikkcdfd");
    assert.equal(built.extensionId, config.extensionId);
    const files = readZip(readFileSync(built.zipPath));
    const read = name => JSON.parse(entry(files, name).data.toString());
    assert.equal(read("manifest.json").incognito, "spanning");
    assert.equal(JSON.parse(readFileSync(built.metaPath)).incognito, "spanning");
    assert.equal(read("ui-profile.json").bundledRelay, true);
    assert.match(entry(files, "sidepanel/index.html").data.toString(), /data-ui-profile="merchant"/);
    const defaults = read("flow-release-defaults.json");
    assert.equal(defaults.industryCode, "6");
    assert.equal(defaults.deviceId, "");
    assert.equal(defaults.accountSlot, "");
    assert.equal(defaults.locked, true);
    assert.equal(defaults.allowUnverifiedDev, false);
    assert.equal(defaults.channel, "prod");
    assert.equal(defaults.baseUrl, "https://allinone.uban360.com/aipaas-cgw/ai-agent-node");
    assert.ok(defaults.trustedPublicKeys["plf-prod-20261211"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
