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
const [reference, cache, output, version] = process.argv.slice(2);
if (!version || process.platform !== "darwin") throw Error("Usage: node scripts/installer/build.mjs <trusted merchant extension> <node archives> <output> <version> (macOS)");
const read = name => JSON.parse(fs.readFileSync(path.join(reference, name), "utf8"));
const { key } = read("manifest.json");
const { baseUrl, trustedPublicKeys, channel } = read("flow-release-defaults.json");
if (!key || !baseUrl?.startsWith("https://") || !Object.keys(trustedPublicKeys ?? {}).length) throw Error("Missing gateway, public keys or extension key");
const out = path.resolve(output);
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
    uiProfile: "merchant", flowReleaseBaseUrl: baseUrl, signingKeys: trustedPublicKeys,
    unpackedDir: path.join(common, "extension"),
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(common, "extension/manifest.json")));
  if (!manifest.permissions.includes("nativeMessaging")) throw Error("Shell lacks nativeMessaging");
  fs.writeFileSync(path.join(common, "extension-id"), shell.extensionId);
  fs.writeFileSync(path.join(common, "package.json"), JSON.stringify({ type: "module", version }));
  for (const name of ["configure.mjs", "launch.mjs", "guide.html"]) fs.copyFileSync(path.join(here, name), path.join(common, name));
  fs.cpSync(path.join(repo, "native"), path.join(common, "native"), {
    recursive: true, filter: src => fs.statSync(src).isDirectory() ||
      (/\.mjs$/.test(src) && !/^(test_|live_hub_probe)|\.test\.mjs$/.test(path.basename(src))),
  });
  fs.mkdirSync(path.join(common, "tools"));
  for (const name of fs.readdirSync(path.join(repo, "tools")).filter(n => /^tiktok-mx-.*\.mjs$/.test(n))) {
    fs.copyFileSync(path.join(repo, "tools", name), path.join(common, "tools", name));
  }
  const artifacts = [shell.zipPath, shell.metaPath];
  for (const line of fs.readFileSync(path.join(here, "node-sha256.txt"), "utf8").trim().split("\n")) {
    const [digest, file] = line.split(/\s+/);
    const archive = path.resolve(cache, file);
    if (sha(archive) !== digest) throw Error("Untrusted runtime: " + file);
    const prefix = file.replace(/\.(zip|tar.gz)$/, "");
    const target = prefix.split("-").slice(2).join("-");
    const payload = path.join(tmp, target);
    fs.cpSync(common, payload, { recursive: true });
    const dest = path.join(out, "PageLens-" + version + "-" + target);
    if (target === "win-x64") {
      run("unzip", ["-qj", archive, prefix + "/node.exe", prefix + "/LICENSE", "-d", payload]);
      for (const name of ["setup_windows.go", "host_windows.go"]) fs.copyFileSync(path.join(here, name), path.join(tmp, name));
      go("host_windows.go", path.join(payload, "host.exe"), "-X main.extensionID=" + shell.extensionId);
      run("zip", ["-qXr", path.join(tmp, "payload.zip"), "."], { cwd: payload });
      go("setup_windows.go", dest + ".exe");
      artifacts.push(dest + ".exe");
    } else {
      run("tar", ["-xzf", archive, "-C", payload, "--strip-components=1", prefix + "/bin/node", prefix + "/LICENSE"]);
      fs.renameSync(path.join(payload, "bin/node"), path.join(payload, "node"));
      const scripts = path.join(tmp, "scripts");
      fs.mkdirSync(scripts, { recursive: true });
      fs.copyFileSync(path.join(here, "postinstall"), path.join(scripts, "postinstall"));
      run("pkgbuild", ["--root", payload, "--ownership", "recommended", "--identifier", "com.pagelens.helper",
        "--version", version, "--install-location", "/Library/Application Support/PageLensHelper",
        "--scripts", scripts, dest + ".pkg"]);
      artifacts.push(dest + ".pkg");
    }
  }
  fs.writeFileSync(path.join(out, "SHA256SUMS"), artifacts.map(f => sha(f) + "  " + path.basename(f) + "\n").join(""));
  console.log("Built", shell.extensionId, baseUrl, out);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
