import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { pathToFileURL } from "node:url";

// A missing executable usually emits "error" asynchronously. Wait for the OS
// to accept the launch, not for the browser or the relay to exit.
export function launchDetached(file, args, windowsHide = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

// Optional desktop actions run independently after the relay health check.
export async function openWindowsGuide({ systemRoot, chrome, accepted, stable, guide, url }, launch = launchDetached) {
  const explorer = win32.join(systemRoot, "explorer.exe");
  const handler = win32.join(systemRoot, "System32", "rundll32.exe");
  const openUrl = url => launch(handler, ["url.dll,FileProtocolHandler", url]);
  const actions = [];
  if (accepted) actions.push(() => chrome ? launch(chrome, ["chrome://extensions/"]) : openUrl("https://www.google.com/chrome/"));
  actions.push(() => openUrl(url || pathToFileURL(guide, { windows: true }).href));
  actions.push(() => launch(explorer, [stable]));
  const results = await Promise.allSettled(actions.map(async action => action()));
  return results.every(result => result.status === "fulfilled");
}

// open -R only reveals the folder in its parent. Enter the stable directory
// after showing the guide, even when the Chrome prompt was skipped.
export function openMacGuide({ chrome, accepted, stable, guide, url }, run) {
  const actions = [[url || guide], [stable]];
  if (accepted) actions.unshift(chrome ? ["-a", chrome, "chrome://extensions/"] : ["https://www.google.com/chrome/"]);
  let opened = true;
  for (const args of actions) {
    try { run("/usr/bin/open", args); }
    catch { opened = false; }
  }
  return opened;
}
