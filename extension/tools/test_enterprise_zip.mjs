import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import {
  buildEnterpriseZip,
  chromeExtensionIdFromSha256,
  extensionIdFromManifestKey,
  isExcludedExtensionPath,
} from "../../scripts/build-enterprise-zip.mjs";

const repoRoot = new URL("../../", import.meta.url);
const MANIFEST_KEY = "MCowBQYDK2VwAyEAX16CZwaNfCLwFLUlZsOMayYHHciY9n6SnBO3+vQLGro=";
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
    const data = buf.subarray(dataStart, dataStart + compSize);
    assert.equal(method, 0, `${name} 应为 STORE`);
    assert.equal(crc32(data) >>> 0, crc, `${name} CRC`);
    assert.equal(buf.readUInt16LE(localOff + 10), 0, "固定 DOS 时间");
    assert.equal(buf.readUInt16LE(localOff + 12), 0x21, "固定 DOS 日期");
    entries.push({ name, data });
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
    assert.equal(zipA.includes(Buffer.from("KEEP_ME_IN_ENTERPRISE_ZIP")), true);
    const manifest = JSON.parse(entry(entries, "manifest.json").data.toString("utf8"));
    assert.equal(manifest.key, MANIFEST_KEY);
    assert.equal(manifest.incognito, "not_allowed");
    assert.equal(manifest.version, "0.13.0");
    assert.deepEqual(manifest.permissions, ["storage", "sidePanel"]);
    assert.equal(manifest.content_security_policy.extension_pages, "script-src 'self'; object-src 'self'");
    const defaults = JSON.parse(entry(entries, "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(defaults.channel, "enterprise");
    assert.equal(defaults.baseUrl, "https://gateway.example.invalid/api");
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

test("真实仓库企业 ZIP 锁死扩展 ID、裁剪清单并写登记摘要", { timeout: 25_000 }, async () => {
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
    assert.deepEqual(manifest.permissions, source.permissions);
    assert.equal(manifest.content_security_policy.extension_pages.includes("unsafe-eval"), false);
    assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
    const defaults = JSON.parse(entry(entries, "flow-release-defaults.json").data.toString("utf8"));
    assert.equal(defaults.channel, "enterprise");
    assert.equal(defaults.baseUrl, "https://gateway.example.invalid/api");
    assert.equal(defaults.trustedPublicKeys["flow-root"], signingPub);
    execFileSync("unzip", ["-tqq", result.zipPath], { stdio: "pipe" });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
