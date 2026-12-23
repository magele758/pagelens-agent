import assert from "node:assert/strict";
import { test } from "node:test";
import { launchDetached, openWindowsGuide } from "../scripts/installer/launch.mjs";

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
    ["D:\\Windows\\explorer.exe", ["/select,", options.stable]],
    ["D:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", "file:///C:/Users/%E5%BC%A0%20%E6%96%87/PageLens/app-1/guide.html"]],
  ]);
});

test("skipping Chrome still offers the folder and guide, download requires acceptance", async () => {
  for (const accepted of [true, false]) {
    const calls = [];
    await openWindowsGuide({ ...options, chrome: undefined, accepted }, (...args) => calls.push(args));
    assert.equal(calls.length, accepted ? 3 : 2);
    if (accepted) assert.equal(calls[0][1][1], "https://www.google.com/chrome/");
    assert.deepEqual(calls.at(-2)[1], ["/select,", options.stable]);
    assert.match(calls.at(-1)[1][1], /guide\.html$/);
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
