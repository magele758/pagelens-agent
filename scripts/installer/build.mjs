// Build on macOS with Node 22+, pkgbuild and Go 1.23+. Never copy browser profiles,
// tokens or a developer's local extension tree into an installer.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildEnterpriseZip } from "../build-enterprise-zip.mjs";

const here = import.meta.dirname;
const repo = path.resolve(here, "../..");
const [reference, cache, output, override] = process.argv.slice(2);
const prod = reference === "--production";
if (!output || process.platform !== "darwin" || (prod ? override : !override)) {
  throw Error("Usage (macOS): npm run build:merchant -- <node archives> <empty output>");
}
const read = name => JSON.parse(fs.readFileSync(name, "utf8"));
const version = prod ? read(path.join(repo, "package.json")).version : override;
const config = prod ? read(path.join(here, "production.json")) : {
  ...read(path.join(reference, "flow-release-defaults.json")),
  key: read(path.join(reference, "manifest.json")).key,
};
const { key, baseUrl, trustedPublicKeys, channel } = config;
if (prod && (version !== read(path.join(repo, "extension/manifest.json")).version ||
    baseUrl !== "https://allinone.uban360.com/aipaas-cgw/ai-agent-node" || channel !== "prod" ||
    !trustedPublicKeys?.["plf-prod-20261211"] || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")) {
  throw Error("Check production version, gateway, TLS and signing keys");
}
if (!key || !baseUrl?.startsWith("https://") || !Object.keys(trustedPublicKeys ?? {}).length) throw Error("Missing gateway, public keys or extension key");
const out = path.resolve(output);
if (fs.existsSync(out) && fs.readdirSync(out).length) throw Error("Use an empty output directory");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-build-"));
const common = path.join(tmp, "common");
const run = (bin, args, opts) => execFileSync(bin, args, { stdio: "inherit", ...opts });
const go = (source, dest, flags = "") => run("go", ["build", "-trimpath", "-ldflags", "-s -w -H=windowsgui " + flags, "-o", dest, source],
  { cwd: tmp, env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" } });
const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
try {
  fs.mkdirSync(common);
  const shell = await buildEnterpriseZip({
    rootDir: repo, outDir: out, versionOverride: version, channel, manifestKey: key,
    uiProfile: "merchant", bundledRelay: true, flowReleaseBaseUrl: baseUrl, signingKeys: trustedPublicKeys,
    unpackedDir: path.join(common, "extension"),
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(common, "extension/manifest.json")));
  if (prod && shell.extensionId !== config.extensionId) throw Error("Unexpected production extension ID");
  const defaults = read(path.join(common, "extension/flow-release-defaults.json"));
  if (defaults.baseUrl !== baseUrl || !defaults.locked || defaults.allowUnverifiedDev ||
      defaults.accountSlot || defaults.deviceId || defaults.industryCode !== "6" ||
      !read(path.join(common, "extension/ui-profile.json")).bundledRelay) throw Error("Invalid merchant defaults");
  if (!manifest.permissions.includes("nativeMessaging")) throw Error("Shell lacks nativeMessaging");
  fs.writeFileSync(path.join(common, "extension-id"), shell.extensionId);
  fs.writeFileSync(path.join(common, "package.json"), JSON.stringify({ type: "module", version }));
  for (const name of ["configure.mjs", "launch.mjs", "guide-session.mjs", "chrome-setup.svg"]) fs.copyFileSync(path.join(here, name), path.join(common, name));
  // Embed the packaged Chrome icon so the file and the temporary page share the same branding.
  const logo = fs.readFileSync(path.join(common, "extension", manifest.icons["128"]), "base64");
  const guide = fs.readFileSync(path.join(here, "guide.html"), "utf8");
  fs.writeFileSync(path.join(common, "guide.html"), guide.replace("../../extension/icons/icon128.png", "data:image/png;base64," + logo));
  fs.cpSync(path.join(repo, "native"), path.join(common, "native"), {
    recursive: true, filter: src => fs.statSync(src).isDirectory() ||
      (/\.mjs$/.test(src) && !/^(test_|live_hub_probe)|\.test\.mjs$/.test(path.basename(src))),
  });
  fs.mkdirSync(path.join(common, "tools"));
  for (const name of fs.readdirSync(path.join(repo, "tools")).filter(n => /^tiktok-mx-.*\.mjs$/.test(n))) {
    fs.copyFileSync(path.join(repo, "tools", name), path.join(common, "tools", name));
  }
  const artifacts = [shell.zipPath, shell.metaPath];
  if (prod) {
    const full = await buildEnterpriseZip({
      rootDir: repo, outDir: path.join(out, "internal-full"), versionOverride: version,
      channel, manifestKey: key, uiProfile: "full", flowReleaseBaseUrl: baseUrl, signingKeys: trustedPublicKeys,
    });
    artifacts.push(full.zipPath, full.metaPath);
  }
  const macNodes = new Map();
  for (const line of fs.readFileSync(path.join(here, "node-sha256.txt"), "utf8").trim().split("\n")) {
    const [digest, file] = line.split(/\s+/);
    const archive = path.resolve(cache, file);
    if (sha(archive) !== digest) throw Error("Untrusted runtime: " + file);
    const prefix = file.replace(/\.(zip|tar.gz)$/, "");
    const target = prefix.split("-").slice(2).join("-");
    const payload = path.join(tmp, target);
    if (target === "win-x64") {
      fs.cpSync(common, payload, { recursive: true });
      const dest = path.join(out, "PageLens-" + version + "-" + target);
      run("unzip", ["-qj", archive, prefix + "/node.exe", prefix + "/LICENSE", "-d", payload]);
      for (const name of ["setup_windows.go", "host_windows.go"]) fs.copyFileSync(path.join(here, name), path.join(tmp, name));
      go("host_windows.go", path.join(payload, "host.exe"), "-X main.extensionID=" + shell.extensionId);
      run("zip", ["-qXr", path.join(tmp, "payload.zip"), "."], { cwd: payload });
      go("setup_windows.go", dest + ".exe");
      artifacts.push(dest + ".exe");
    } else {
      const arch = { "darwin-arm64": "arm64", "darwin-x64": "x86_64" }[target];
      if (!arch || macNodes.has(arch)) throw Error("Unexpected runtime: " + target);
      fs.mkdirSync(payload);
      run("tar", ["-xzf", archive, "-C", payload, "--strip-components=1", prefix + "/bin/node", prefix + "/LICENSE"]);
      const binary = path.join(payload, "bin/node");
      run("lipo", [binary, "-verify_arch", arch]);
      macNodes.set(arch, binary);
    }
  }

  // Ship one universal host at the existing path. macOS selects the slice
  // for each launch, including the first run in the installer and launchd.
  if (macNodes.size !== 2) throw Error("Both Mac runtimes are required");
  const mac = path.join(tmp, "darwin-universal");
  fs.cpSync(common, mac, { recursive: true });
  const node = path.join(mac, "node");
  run("lipo", ["-create", macNodes.get("arm64"), macNodes.get("x86_64"), "-output", node]);
  for (const arch of macNodes.keys()) run("lipo", [node, "-verify_arch", arch]);
  const license = arch => path.join(tmp, "darwin-" + arch, "LICENSE");
  if (sha(license("arm64")) !== sha(license("x64"))) throw Error("Mac Node licenses differ");
  fs.copyFileSync(license("arm64"), path.join(mac, "LICENSE"));
  const scripts = path.join(tmp, "scripts");
  fs.mkdirSync(scripts);
  fs.copyFileSync(path.join(here, "postinstall"), path.join(scripts, "postinstall"));
  const pkg = path.join(out, "PageLens-" + version + "-mac-universal.pkg");
  run("pkgbuild", ["--root", mac, "--ownership", "recommended", "--identifier", "com.pagelens.helper",
    "--version", version, "--install-location", "/Library/Application Support/PageLensHelper",
    "--scripts", scripts, pkg]);
  artifacts.push(pkg);
  fs.writeFileSync(path.join(out, "SHA256SUMS"), artifacts.map(f => sha(f) + "  " + path.relative(out, f) + "\n").join(""));
  console.log("Built", shell.extensionId, baseUrl, out);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
