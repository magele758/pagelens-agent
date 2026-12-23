import assert from "node:assert/strict";
import { test } from "node:test";
import { launchDetached, openMacGuide, openWindowsGuide } from "../scripts/installer/launch.mjs";

const options = {
  systemRoot: "D:\\Windows",
  chrome: "D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  accepted: true,
  stable: "C:\\Users\\张 文\\PageLens\\extension",
  guide: "C:\\Users\\张 文\\PageLens\\app-1\\guide.html",
};

test("Explorer lives in SystemRoot and the URL handler lives in System32", async () => {
  const calls = [];
  assert.equal(await openWindowsGuide(options, (...args) => calls.push(args)), true);
  assert.deepEqual(calls, [
    [options.chrome, ["chrome://extensions/"]],
    ["D:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", "file:///C:/Users/%E5%BC%A0%20%E6%96%87/PageLens/app-1/guide.html"]],
    ["D:\\Windows\\explorer.exe", [options.stable]],
  ]);
});

test("without Chrome both choices open only the folder and guide", async () => {
  for (const accepted of [true, false]) {
    const calls = [];
    await openWindowsGuide({ ...options, chrome: undefined, accepted }, (...args) => calls.push(args));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.at(-1)[1], [options.stable]);
    assert.match(calls.at(-2)[1][1], /guide\.html$/);
  }
});

test("synchronous and asynchronous launch failures request manual setup without blocking other actions", async () => {
  for (const index of [0, 1, 2]) {
    let calls = 0;
    const opened = await openWindowsGuide(options, () => {
      if (calls++ !== index) return;
      if (index === 0) throw Error("blocked");
      return launchDetached(import.meta.filename + ".missing", []);
    });
    assert.equal(opened, false);
    assert.equal(calls, 3);
  }
});

test("required relay startup propagates spawn failures", async () => {
  await assert.rejects(launchDetached(import.meta.filename + ".missing", ["--relay"], true), { code: "ENOENT" });
  await launchDetached(process.execPath, ["--version"], true);
});

test("Finder opens the extension directory itself even after a skipped or failed launch", () => {
  const stable = "/Library/Application Support/PageLensHelper/extension";
  const guide = "/Library/Application Support/PageLensHelper/guide.html";
  const chrome = "/Applications/Google Chrome.app";
  for (const accepted of [true, false]) {
    const calls = [];
    assert.equal(openMacGuide({ accepted, stable, guide, chrome }, (file, args) => {
      assert.equal(file, "/usr/bin/open");
      calls.push(args);
    }), true);
    assert.deepEqual(calls, [...(accepted ? [["-a", chrome, "chrome://extensions/"]] : []), [guide], [stable]]);
  }
  const calls = [];
  assert.equal(openMacGuide({ accepted: true, stable, guide }, (_, args) => {
    calls.push(args);
    if (args[0] === guide) throw Error("blocked");
  }), false);
  assert.deepEqual(calls, [[guide], [stable]]);
});

test("the offline installer guide links Chrome settings and ships its local tutorial", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = name => readFile(new URL("../scripts/installer/" + name, import.meta.url), "utf8");
  const guide = await read("guide.html");
  assert.match(guide, /<a [^>]*href="chrome:\/\/extensions\/"/);
  assert.match(guide, /<img [^>]*src="chrome-setup.svg"/);
  assert.ok(guide.includes('src="../../extension/icons/icon128.png"'));
  assert.match(await read("build.mjs"), /manifest.icons\["128"\]/);
  assert.match(await read("build.mjs"), /"chrome-setup.svg"/);
  assert.doesNotMatch(guide + await read("launch.mjs") + await read("configure.mjs"), /下载 Chrome|官方下载页|google\.com\/chrome/i);
  const svg = await read("chrome-setup.svg");
  assert.match(svg, /加载已解压的扩展程序/);
  assert.doesNotMatch(guide + svg + await read("setup_windows.go"), /brave/i);
});

test("local guide accepts only its own fixed Chrome action, then expires", async t => {
  const { serveGuide } = await import("../scripts/installer/guide-session.mjs");
  const { once } = await import("node:events");
  let launches = 0;
  const { server, url } = await serveGuide(options.stable, async () => { launches++; });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = new URL(url);
  assert.equal(base.hostname, "127.0.0.1");
  const guide = await fetch(url);
  assert.equal(guide.headers.get("x-frame-options"), "DENY");
  assert.ok((await guide.text()).includes(encodeURIComponent(options.stable)));
  assert.equal((await fetch(new URL("chrome-setup.svg", base))).status, 200);
  const target = new URL("extensions", base);
  const headers = { Origin: base.origin, "X-PageLens-Guide": "open" };
  const post = { method: "POST", headers };
  assert.equal((await fetch(target)).status, 404);
  assert.equal((await fetch(target, { ...post, headers: { ...headers, Origin: "https://other.invalid" } })).status, 404);
  assert.equal((await fetch(new URL("/extensions", base), post)).status, 404);
  assert.equal((await fetch(target + "?url=test", post)).status, 404);
  assert.equal(launches, 0);
  assert.equal((await fetch(target, post)).status, 204);
  assert.equal(launches, 1);
  const expired = await serveGuide(options.stable, () => {}, 30);
  await once(expired.server, "close");
  assert.equal(expired.server.listening, false);
});
