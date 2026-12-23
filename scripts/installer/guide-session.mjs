// Chrome blocks navigation to chrome:// from HTML. For the installation window
// only, let a click in our local page request one fixed native action.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { launchDetached } from "./launch.mjs";

export async function serveGuide(folder, openChrome, lifetime = 600_000) {
  const prefix = "/" + randomUUID() + "/";
  const html = readFileSync(new URL("./guide.html", import.meta.url), "utf8")
    .replace('data-path=""', () => 'data-path="' + encodeURIComponent(folder) + '"');
  const svg = readFileSync(new URL("./chrome-setup.svg", import.meta.url));
  let origin, opening = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if ("http://" + req.headers.host !== origin) return res.writeHead(403).end();
    if (req.method === "GET" && req.url === prefix + "guide.html")
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    if (req.method === "GET" && req.url === prefix + "chrome-setup.svg")
      return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(svg);
    if (req.method !== "POST" || req.url !== prefix + "extensions" ||
        req.headers.origin !== origin || req.headers["x-pagelens-guide"] !== "open")
      return res.writeHead(404).end();
    if (opening) return res.writeHead(429).end();
    opening = true;
    try {
      await openChrome();
      res.writeHead(204).end();
    } catch { res.writeHead(503).end(); }
    finally { setTimeout(() => { opening = false; }, 1200).unref(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + server.address().port;
  const timer = setTimeout(() => {
    server.close();
    server.closeAllConnections();
  }, lifetime);
  server.once("close", () => clearTimeout(timer));
  return { server, url: origin + prefix + "guide.html" };
}

// Don't hold the installer open while the user reads the guide. The static
// guide remains available if the OS blocks a child process or local listening.
export function startGuideSession(chrome, stable) {
  return new Promise(resolve => {
    const child = fork(new URL(import.meta.url), [chrome, stable], {
      detached: true, silent: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: [],
    });
    const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
    function finish(url) {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      resolve(url);
    }
    child.once("message", finish);
    child.once("error", () => finish());
    child.once("exit", () => finish());
  });
}

if (import.meta.main && process.send) {
  const [, , chrome, stable] = process.argv;
  const url = "chrome://extensions/";
  const session = await serveGuide(stable, () => process.platform === "win32"
    ? launchDetached(chrome, [url])
    : launchDetached("/usr/bin/open", ["-a", chrome, url]));
  process.send(session.url);
}
