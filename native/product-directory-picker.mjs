import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const settings = { timeout: 120_000, maxBuffer: 16 * 1024, encoding: "utf8" };
const macPicker = (title, create) => `
ObjC.import('AppKit');
var app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
var panel = $.NSOpenPanel.openPanel;
panel.title = '${title}';
panel.canChooseFiles = false;
panel.canChooseDirectories = true;
panel.allowsMultipleSelection = false;
panel.canCreateDirectories = ${create};
panel.level = $.NSModalPanelWindowLevel;
panel.orderFrontRegardless;
app.activateIgnoringOtherApps(true);
JSON.stringify(String(panel.runModal) === String($.NSModalResponseOK) ? ObjC.unwrap(panel.URL.path) : null);
`;

function windowsPicker(title, create) {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = [Windows.Forms.FolderBrowserDialog]::new()
$owner = [Windows.Forms.Form]::new()
try {
  $dialog.Description = '${title}'
  $dialog.ShowNewFolderButton = $${create}
  $owner.TopMost = $true
  if ($dialog.ShowDialog($owner) -eq 'OK') {
    ConvertTo-Json -InputObject $dialog.SelectedPath -Compress
  } else {
    [Console]::WriteLine('null')
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`;
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

export async function pickProductDirectory({ platform = process.platform, execute = run, catalog = false, signal } = {}) {
  const title = catalog ? "选择选品保存文件夹" : "选择商品目录";
  const dialogs = platform === "darwin" ? [
    ["/usr/bin/osascript", ["-l", "JavaScript", "-e", macPicker(title, catalog)]],
  ] : platform === "win32" ? [
    ["powershell.exe", windowsPicker(title, catalog)],
  ] : platform === "linux" ? [
    ["zenity", ["--file-selection", "--directory", `--title=${title}`]],
    ["kdialog", ["--getexistingdirectory", ".", "--title", title]],
  ] : [];
  for (const [command, args] of dialogs) {
    try {
      const { stdout } = await execute(command, args, { ...settings, signal, windowsHide: platform === "win32" });
      return platform === "linux" ? stdout.replace(/\r?\n$/u, "") || null : JSON.parse(stdout);
    } catch (error) {
      if (signal?.aborted) return null;
      if (error.code === "ENOENT") continue;
      if (platform === "linux" && error.code === 1 && !error.stderr?.trim()) return null;
      if (error.killed) throw new Error("目录选择已超时，请重新选择。");
      throw new Error("无法打开系统目录选择器，请检查本机桌面环境后重试。");
    }
  }
  throw new Error(platform === "linux"
    ? "请在本机安装 Zenity 或 KDialog 以打开目录选择器。"
    : "当前系统没有可用的本机目录选择器。");
}
