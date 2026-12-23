import { startGuideSession } from "./guide-session.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchDetached, openMacGuide, openWindowsGuide } from "./launch.mjs";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { verifyWindowsStorage } from "./native/private-storage.mjs";

const root = import.meta.dirname;
const win = process.platform === "win32";
const home = os.homedir();
const id = fs.readFileSync(path.join(root, "extension-id"), "utf8").trim();
if (!/^[a-p]{32}$/.test(id)) throw Error("Invalid extension ID");
const host = "com.pagelens.agent.host";
const ext = path.join(root, "extension");
const run = (file, args) => execFileSync(file, args, { windowsHide: true, timeout: 30000 });
const system = name => path.join(process.env.SystemRoot, "System32", name);
const app = win ? path.dirname(root) : root;
const stable = path.join(app, "extension");

async function installWindows() {
  const launcher = path.join(root, "host.exe");
  const privateDir = path.join(home, ".pagelens-private");
  fs.mkdirSync(privateDir, { recursive: true });
  verifyWindowsStorage(privateDir);
  const manifest = path.join(root, host + ".json");
  fs.writeFileSync(manifest, JSON.stringify({
    name: host, description: "PageLens Agent", type: "stdio", path: launcher,
    allowed_origins: ["chrome-extension://" + id + "/"],
  }));
  const staged = path.join(root, "new-extension");
  fs.cpSync(ext, staged, { recursive: true });
  const previous = path.join(root, "previous-extension");
  if (fs.existsSync(stable)) fs.renameSync(stable, previous);
  try {
    fs.renameSync(staged, stable);
  } catch (err) {
    if (fs.existsSync(previous)) fs.renameSync(previous, stable);
    throw err;
  }
  for (const vendor of ["Google\\Chrome", "BraveSoftware\\Brave-Browser"]) {
    run(system("reg.exe"), ["add", "HKCU\\Software\\" + vendor + "\\NativeMessagingHosts\\" + host,
      "/ve", "/t", "REG_SZ", "/d", manifest, "/f"]);
  }
  run(system("reg.exe"), ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
    "/v", "PageLensRelay", "/t", "REG_SZ", "/d", '"' + launcher + '" --relay', "/f"]);
  // A previous session can keep the old relay alive until sign-out. Do not kill
  // a process based only on a PID supplied by a discovery file.
  const healthy = async () => {
    try {
      const { port } = JSON.parse(fs.readFileSync(path.join(privateDir, "relay.json"), "utf8"));
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
      const res = await fetch("http://127.0.0.1:" + port + "/v1/health",
        { redirect: "error", signal: AbortSignal.timeout(650) });
      return res.ok && (await res.json()).ok === true;
    } catch { return false; }
  };
  if (await healthy()) return true;
  await launchDetached(launcher, ["--relay"], true);
  for (let i = 0; i < 40; i++) {
    await delay(300);
    if (await healthy()) return false;
  }
  throw Error("PageLens relay did not start. Check the Windows user folder permissions.");
}

function installMac() {
  if (process.platform !== "darwin" || !process.getuid()) throw Error("Run as the signed-in Mac user");
  for (const vendor of ["Google/Chrome", "BraveSoftware/Brave-Browser"]) {
    fs.mkdirSync(path.join(home, "Library/Application Support", vendor, "NativeMessagingHosts"), { recursive: true });
  }
  const native = (file, ...args) => run(process.execPath, [path.join(root, "native", file), ...args]);
  native("install-native-host.mjs", "--extension-id", id);
  // Restart even if the LaunchAgent command path hasn't changed on upgrade.
  native("install-relay-daemon.mjs", "stop");
  native("install-relay-daemon.mjs", "install", "--allowed-extension-id", id);
  return false;
}

const pending = win ? await installWindows() : installMac();
const chrome = win
  ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
    .filter(Boolean).map(dir => path.join(dir, "Google/Chrome/Application/chrome.exe")).find(file => fs.existsSync(file))
  : ["/Applications/Google Chrome.app", path.join(home, "Applications/Google Chrome.app")].find(file => fs.existsSync(file));
const guide = path.join(root, "guide.html");
const guideUrl = async () => chrome ? startGuideSession(chrome, stable).catch(() => undefined) : undefined;
if (win) {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$answer=[System.Windows.Forms.MessageBox]::Show($env:PL_INFO,'PageLens','YesNo','Information')",
    "if ($answer -eq 'Yes') { exit 0 } else { exit 1 }",
  ].join("\n");
  process.env.PL_INFO = (pending ? "已更新本机助手。已有中继正在运行，注销并重新登录 Windows 后切换到新版。\n" : "本机助手已就绪。\n") +
    "打开 Chrome 扩展管理页？\n选择“否”可跳过并查看手动安装说明。";
  let accepted = false;
  try {
    if (chrome) {
      run(system("WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script]);
      accepted = true;
    } else if (pending) {
      run(system("WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
        "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('注销并重新登录 Windows 后切换到新版中继。','PageLens')"]);
    }
  } catch { /* Skipping Chrome is supported. */ }
  const opened = await openWindowsGuide({ systemRoot: process.env.SystemRoot, chrome, accepted, stable, guide, url: await guideUrl() });
  if (!opened) console.log("PAGELENS_MANUAL_SETUP");
} else {
  let accepted = false;
  if (chrome) try {
    run("/usr/bin/osascript", ["-e", 'display dialog "本机助手已就绪。打开 Chrome 扩展管理页？" buttons {"跳过", "打开"} default button "打开" cancel button "跳过" with title "跨境助手" giving up after 20',
      "-e", "if gave up of result then error number -128"]);
    accepted = true;
  } catch { /* Skipping Chrome is supported. */ }
  if (!openMacGuide({ chrome, accepted, stable, guide, url: await guideUrl() }, run)) {
    console.warn("本机助手已安装，请手动加载插件目录", stable);
  }
}
