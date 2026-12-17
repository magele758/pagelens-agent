import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { captureTab, chromeCall, inject, runJsInTab } from "../lib/chrome.js";
import { bindWorkflowShortcuts, renderWorkflowShortcuts } from "../sidepanel/workflow-shortcuts.js";
import { runJs } from "../lib/agent/page-fns.js";
import { acquireCookiesApi } from "../lib/agent/cookie-tools.js";
import { TEMU_LOGIN_ACCESS } from "../integrations/cross-border/temu-login-permission.js";
import {
  ensureOptionalAccess,
  ensureToolPermissions,
  installPermissionPromptListener,
  isAllowedPermissionQuery,
  mountPermissionPrompt,
  originPatternFromUrl,
  requireHostUrl,
  resetPermissionPrompter,
  setPermissionPrompter,
} from "../lib/optional-permissions.js";
import {
  AMAZON_HOST_PERMISSIONS,
  CORE_WORKFLOW_HOST_PERMISSIONS,
  TIKTOK_REGIONAL_HOST_PERMISSIONS,
  WORKFLOW_HOST_PERMISSIONS,
  isValidMv3HostPattern,
} from "../lib/workflow-host-permissions.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifest = JSON.parse(readFileSync(resolve(root, "extension/manifest.json"), "utf8"));

const PREVIOUS_API = [
  "activeTab",
  "sidePanel",
  "storage",
  "scripting",
  "userScripts",
  "debugger",
  "downloads",
  "sessions",
  "search",
  "pageCapture",
  "tabs",
  "tabGroups",
  "contextMenus",
  "bookmarks",
  "history",
  "notifications",
  "clipboardWrite",
  "clipboardRead",
  "unlimitedStorage",
  "offscreen",
  "nativeMessaging",
  "alarms",
  "webNavigation",
  "favicon",
];
const PREVIOUS_HOSTS = ["<all_urls>", "http://*/*", "https://*/*", "file://*/*"];
const INSTALL_API = [
  "activeTab",
  "alarms",
  "contextMenus",
  "debugger",
  "declarativeNetRequestWithHostAccess",
  "offscreen",
  "scripting",
  "sidePanel",
  "storage",
  "unlimitedStorage",
  "webNavigation",
];
const INSTALL_HOSTS = WORKFLOW_HOST_PERMISSIONS;
const OPTIONAL_API = [
  "bookmarks",
  "clipboardRead",
  "clipboardWrite",
  "cookies",
  "downloads",
  "favicon",
  "history",
  "nativeMessaging",
  "notifications",
  "pageCapture",
  "search",
  "sessions",
  "tabGroups",
  "tabs",
  "userScripts",
];

const declaredApi = new Set([...(manifest.permissions || []), ...(manifest.optional_permissions || [])]);
const declaredHosts = new Set([...(manifest.host_permissions || []), ...(manifest.optional_host_permissions || [])]);

for (const name of PREVIOUS_API) {
  assert.equal(declaredApi.has(name), true, `upgrade keeps ${name}`);
}
for (const pattern of PREVIOUS_HOSTS) {
  assert.equal(declaredHosts.has(pattern), true, `upgrade keeps host ${pattern}`);
}
assert.equal(manifest.name, "跨境助手");
assert.equal(manifest.action?.default_title, "跨境助手");
assert.equal(manifest.commands?._execute_action?.description, "打开 跨境助手 侧栏");
assert.deepEqual([...manifest.permissions].sort(), [...INSTALL_API].sort());
assert.deepEqual([...(manifest.optional_permissions || [])].sort(), [...OPTIONAL_API].sort());
assert.deepEqual([...(manifest.host_permissions || [])].sort(), [...INSTALL_HOSTS].sort());
assert.equal(INSTALL_API.length, 11);
assert.equal(OPTIONAL_API.length, 15);
assert.equal(WORKFLOW_HOST_PERMISSIONS.length, 58);
assert.equal(CORE_WORKFLOW_HOST_PERMISSIONS.length, 32);
assert.equal(TIKTOK_REGIONAL_HOST_PERMISSIONS.length, 7);
assert.equal(AMAZON_HOST_PERMISSIONS.length, 19);
for (const pattern of manifest.host_permissions) {
  assert.equal(isValidMv3HostPattern(pattern), true, pattern);
}
assert.equal(manifest.host_permissions.includes("<all_urls>"), false);
assert.equal(manifest.host_permissions.includes("http://127.0.0.1/*"), false);
assert.equal(manifest.host_permissions.includes("http://localhost/*"), false);
for (const pattern of ["https://*.amazon.*/*", "https://seller-*.tiktok.com/*", "https://example.com:8443/*"]) {
  assert.equal(isValidMv3HostPattern(pattern), false, pattern);
}
assert.ok(TEMU_LOGIN_ACCESS.origins.every(origin => manifest.host_permissions.includes(origin)));
assert.ok(TEMU_LOGIN_ACCESS.permissions.every(permission => manifest.permissions.includes(permission)));
assert.deepEqual([...(manifest.optional_host_permissions || [])].sort(), [...PREVIOUS_HOSTS].sort());
assert.equal(manifest.permissions.includes("debugger"), true, "Chrome cannot make debugger optional");
assert.equal((manifest.optional_permissions || []).includes("debugger"), false);
for (const name of ["tts", "tabCapture"]) {
  assert.equal(manifest.permissions.includes(name), false, `${name} is not an install permission`);
  assert.equal((manifest.optional_permissions || []).includes(name), false, `${name} is not requested`);
}

assert.equal(originPatternFromUrl("https://example.com/a?q=1"), "https://example.com/*");
assert.equal(originPatternFromUrl("https://example.com:8443/a"), "https://example.com/*");
assert.equal(originPatternFromUrl("https://10.2.31.12:21006/aipaas-cgw"), "https://10.2.31.12/*");
assert.equal(originPatternFromUrl("http://127.0.0.1:8811/v1"), "http://127.0.0.1/*");
assert.equal(originPatternFromUrl("http://[::1]:8811/v1"), "http://[::1]/*");
assert.equal(originPatternFromUrl("http://news.example/path"), "http://news.example/*");
assert.equal(originPatternFromUrl("file:///tmp/a.pdf"), "file://*/*");
assert.equal(originPatternFromUrl("chrome://extensions"), null);
assert.equal(isAllowedPermissionQuery({ origins: ["https://example.com:8443/*"] }), false);
assert.equal(isAllowedPermissionQuery({ origins: ["http://[::1]/*"] }), true);

function fakeApi(contains) {
  const requests = [];
  return {
    requests,
    async contains(query) {
      return contains(query);
    },
    async request(query) {
      requests.push(query);
      return true;
    },
  };
}

{
  const api = fakeApi(() => false);
  const access = await ensureOptionalAccess({ permission: "webNavigation", permissionsApi: api });
  assert.equal(access.granted, true);
  assert.equal(access.required, true);
  assert.equal(isAllowedPermissionQuery({ permissions: ["webNavigation"] }), false);
  assert.deepEqual(api.requests, []);
}

{
  const api = fakeApi(() => true);
  const prompts = [];
  const result = await ensureOptionalAccess({
    permission: "history",
    permissionsApi: api,
    prompt: async (info) => {
      prompts.push(info);
      return true;
    },
  });
  assert.equal(result.granted, true);
  assert.equal(result.already, true);
  assert.equal(prompts.length, 0, "already granted installs are not prompted");
  assert.equal(api.requests.length, 0);
}

{
  const api = fakeApi(() => false);
  let requestedBeforeConfirm = null;
  const result = await ensureOptionalAccess({
    permission: "history",
    permissionsApi: api,
    prompt: async (info) => {
      requestedBeforeConfirm = api.requests.length;
      assert.match(info.reason, /浏览历史/);
      assert.equal(info.permission, "history");
      assert.deepEqual(info.query, { permissions: ["history"] });
      return true;
    },
  });
  assert.equal(requestedBeforeConfirm, 0, "request waits for the user to confirm");
  assert.equal(result.granted, true);
  assert.deepEqual(api.requests, [{ permissions: ["history"] }]);
}

{
  const api = fakeApi(() => false);
  const grant = ensureOptionalAccess({ permission: "nativeMessaging", permissionsApi: api, userGesture: true });
  assert.deepEqual(api.requests, [{ permissions: ["nativeMessaging"] }], "direct click starts the Chrome request immediately");
  assert.equal((await grant).granted, true);
}

{
  const granted = new Set();
  const requests = [];
  const listeners = [];
  const api = {
    contains: async ({ origins }) => granted.has(origins?.[0]),
    request: async ({ origins }) => {
      requests.push(origins[0]);
      granted.add(origins[0]);
      return true;
    },
    onRemoved: { addListener: (listener) => listeners.push(listener) },
  };
  globalThis.chrome = { permissions: api };
  try {
    const root = "https://seller.shopee.cn";
    const first = ensureOptionalAccess({ url: root, userGesture: true, tabId: 12 });
    const concurrent = ensureOptionalAccess({ url: root, tabId: 13 });
    assert.equal(await first, await concurrent, "both callers wait for the one active Chrome request");
    assert.deepEqual(requests, [root + "/*"]);
    resetPermissionPrompter();
    const reused = await ensureOptionalAccess({ url: root + "/goods", tabId: 13, interactive: false });
    assert.equal(reused.granted, true, "Chrome keeps the site grant after extension state is reset");
    assert.equal(reused.already, true);
    granted.clear();
    listeners.forEach((fn) => fn({ origins: [root + "/*"] }));
    assert.equal((await ensureOptionalAccess({ url: root, interactive: false })).granted, false);
    assert.deepEqual(requests, [root + "/*"], "passive checks do not request revoked permissions");
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  const checks = [];
  const api = fakeApi((query) => {
    checks.push(query);
    return Boolean(query.origins?.includes("https://seller.shopee.cn/*"));
  });
  globalThis.chrome = {
    permissions: api,
    tabs: { get: async () => ({ url: "https://seller.shopee.cn/listing" }) },
    scripting: { executeScript: async () => [{ result: "page read" }] },
  };
  try {
    assert.equal(await inject(12, () => "page read", [], { interactive: false }), "page read");
    assert.deepEqual(checks, [{ origins: ["https://seller.shopee.cn/*"] }]);
    assert.deepEqual(api.requests, [], "authorized tabs do not need a second global tabs permission");
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  const checks = [];
  const requests = [];
  let scripts = 0;
  globalThis.chrome = {
    permissions: {
      async contains(query) {
        checks.push(query);
        return false;
      },
      async request(query) {
        requests.push(query);
        return false;
      },
      async addHostAccessRequest(request) {
        requests.push(request);
      },
    },
    tabs: { get: async () => ({ id: 21, active: true, url: "https://news.example/story" }) },
    scripting: {
      async executeScript() {
        scripts += 1;
        return [{ result: "active read" }];
      },
    },
  };
  try {
    assert.equal(await inject(21, () => "active read", [], { interactive: true }), "active read");
    assert.equal(scripts, 1, "proven activeTab injects before a host prompt");
    assert.deepEqual(requests, [], "proven activeTab does not prompt");
    assert.deepEqual(checks, [
      { origins: ["https://news.example/*"] },
      { permissions: ["tabs"] },
    ]);
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  const requests = [];
  let scripts = 0;
  globalThis.chrome = {
    permissions: {
      async contains() {
        return false;
      },
      async request() {
        return false;
      },
      async addHostAccessRequest(request) {
        requests.push(request);
      },
    },
    tabs: { get: async () => ({ id: 22, active: true, url: "https://news.example/story" }) },
    scripting: {
      async executeScript() {
        scripts += 1;
        throw new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host.");
      },
    },
  };
  try {
    await assert.rejects(inject(22, () => "x"), (err) => {
      assert.equal(err.code, "PAGE_ACCESS_DENIED");
      assert.match(err.message, /Chrome 工具栏/);
      return true;
    });
    assert.equal(scripts, 1, "activeTab denial is attempted once");
    assert.deepEqual(requests, [{ tabId: 22, pattern: "https://news.example/*" }]);
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  let scripts = 0;
  globalThis.chrome = {
    permissions: {
      async contains() {
        return false;
      },
      async request() {
        return false;
      },
    },
    tabs: { get: async () => ({ id: 23, active: true, url: "https://news.example/story" }) },
    scripting: {
      async executeScript() {
        scripts += 1;
        throw new Error("unexpected boom");
      },
    },
  };
  try {
    await assert.rejects(inject(23, () => "x"), /unexpected boom/);
    assert.equal(scripts, 1);
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  const requests = [];
  let scripts = 0;
  globalThis.chrome = {
    permissions: {
      async contains(query) {
        return Boolean(query.permissions?.includes("tabs"));
      },
      async request() {
        return false;
      },
      async addHostAccessRequest(request) {
        requests.push(request);
      },
    },
    tabs: { get: async () => ({ id: 24, active: true, url: "https://x.test/a" }) },
    scripting: {
      async executeScript() {
        scripts += 1;
        return [{ result: "withheld" }];
      },
    },
  };
  try {
    await assert.rejects(inject(24, () => "x", [], { interactive: false }), (err) => {
      assert.equal(err.code, "PAGE_ACCESS_DENIED");
      return true;
    });
    assert.equal(scripts, 0, "tabs permission plus withheld site access must not inject");
    assert.deepEqual(requests, []);
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  let scripts = 0;
  globalThis.chrome = {
    permissions: {
      async contains(query) {
        if (query.permissions?.includes("tabs")) throw new Error("permissions query failed");
        return false;
      },
      async request() {
        return false;
      },
    },
    tabs: { get: async () => ({ id: 240, active: true, url: "https://x.test/a" }) },
    scripting: {
      async executeScript() {
        scripts += 1;
        return [{ result: "must-not-run" }];
      },
    },
  };
  try {
    await assert.rejects(inject(240, () => "x", [], { interactive: false }), { code: "PAGE_ACCESS_DENIED" });
    assert.equal(scripts, 0, "tabs permission query failure must fail closed and never speculate activeTab");
    assert.equal(originPatternFromUrl("https://*.example.com/api"), null);
    assert.equal(originPatternFromUrl("https://foo*.example.com/api"), null);
    assert.equal(originPatternFromUrl("http://intranet/api"), "http://intranet/*");
    assert.notEqual(await requireHostUrl("https://*.example.com/api", { interactive: false }), "");
    for (const malformed of [
      "https://bad:port/x",
      "http://",
      "https://[broken",
      "\x01https://bad:port/x",
      "ht\ttps://bad:port/x",
      " \nhttps://[broken",
    ]) {
      assert.notEqual(await requireHostUrl(malformed, { interactive: false }), "", `requireHostUrl rejects ${JSON.stringify(malformed)}`);
      const access = await ensureOptionalAccess({ url: malformed, interactive: false });
      assert.equal(access.granted, false, `ensureOptionalAccess rejects ${JSON.stringify(malformed)}`);
      assert.equal(access.skipped, undefined);
    }
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  // Partial API (missing request) must never reuse another API's in-flight promise, and truthy non-boolean contains must not grant.
  let releaseFirst;
  const firstApi = {
    async contains() {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return true;
    },
    async request() {
      return true;
    },
  };
  const secondPartialApi = {
    async contains() {
      return "yes"; // Non-boolean truthy value MUST NOT pass strict === true check!
    },
  };
  const firstPending = ensureOptionalAccess({
    url: "https://share-guard.example/page",
    interactive: false,
    permissionsApi: firstApi,
  });
  const secondResult = await ensureOptionalAccess({
    url: "https://share-guard.example/page",
    interactive: false,
    permissionsApi: secondPartialApi,
  });
  assert.equal(secondResult.granted, false, "partial API with non-boolean truthy contains must fail closed and not share inflight");
  assert.equal(secondResult.apiIncomplete, true);
  releaseFirst();
  assert.equal((await firstPending).granted, true);
  resetPermissionPrompter();
}

{
  // Partial permissions API (missing contains, or missing request when contains returns false / throws)
  // and malformed HTTP(S) URLs MUST fail closed before executeScript and NEVER fall back to activeTab.
  for (const [label, tabUrl, permissions, expectedError] of [
    ["missing contains", "https://x.test/a", { async request() { return false; } }, { code: "PAGE_ACCESS_DENIED" }],
    ["missing request with tabs withheld", "https://x.test/a", { async contains(query) { return Boolean(query.permissions?.includes("tabs")); } }, { code: "PAGE_ACCESS_DENIED" }],
    ["missing request with activeTab-like false contains", "https://x.test/a", { async contains() { return false; } }, { code: "PAGE_ACCESS_DENIED" }],
    ["missing request with contains throwing", "https://x.test/a", { async contains() { throw new Error("boom"); } }, { code: "PAGE_ACCESS_DENIED" }],
    ["malformed https URL on active tab", "https://bad:port/x", { async contains() { return false; }, async request() { return false; } }, /受限页/],
    ["wildcard host URL on active tab", "https://*.example.com/api", { async contains() { return false; }, async request() { return false; } }, { code: "PAGE_ACCESS_DENIED" }],
  ]) {
    let scripts = 0;
    globalThis.chrome = {
      permissions,
      tabs: { get: async () => ({ id: 241, active: true, url: tabUrl }) },
      scripting: {
        async executeScript() {
          scripts += 1;
          return [{ result: "must-not-run" }];
        },
      },
    };
    try {
      await assert.rejects(inject(241, () => "x", [], { interactive: false }), expectedError, label);
      assert.equal(scripts, 0, `${label} must fail closed before executeScript`);
    } finally {
      delete globalThis.chrome;
      resetPermissionPrompter();
    }
  }
}

{
  let scripts = 0;
  globalThis.chrome = {
    permissions: {
      async contains() {
        return false;
      },
      async request() {
        return false;
      },
    },
    tabs: { get: async () => ({ id: 25, active: false, url: "https://news.example/story" }) },
    scripting: {
      async executeScript() {
        scripts += 1;
        return [{ result: "background" }];
      },
    },
  };
  try {
    await assert.rejects(inject(25, () => "x", [], { interactive: false }), { code: "PAGE_ACCESS_DENIED" });
    assert.equal(scripts, 0, "a background tab is not treated as activeTab");
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  let granted = false;
  const api = fakeApi(() => granted);
  const requests = [];
  api.addHostAccessRequest = async (request) => requests.push(request);
  const options = { url: "https://seller.shopee.cn/listing", tabId: 12, permissionsApi: api };
  const passive = await ensureOptionalAccess({ ...options, interactive: false });
  assert.equal(passive.granted, false);
  assert.equal(requests.length, 0, "prefetch must not initiate authorization");
  const first = await ensureOptionalAccess(options);
  assert.equal(first.requestPending, true);
  assert.deepEqual(requests, [{ tabId: 12, pattern: "https://seller.shopee.cn/*" }]);
  granted = true;
  assert.equal((await ensureOptionalAccess({ ...options, tabId: 13 })).granted, true);
  assert.equal(requests.length, 1, "Chrome's site grant is reused by another tab");
  assert.equal(api.requests.length, 0);
}

{
  const api = fakeApi(() => false);
  const requests = [];
  api.addHostAccessRequest = async (request) => requests.push(request);
  globalThis.chrome = {
    permissions: api,
    tabs: {
      get: async (id) => ({ id }),
    },
  };
  try {
    await assert.rejects(inject(12, () => {}, [], { interactive: false }), /无法读取当前标签地址/);
    assert.deepEqual(requests, [], "passive tab preview does not show a grant request");
    await assert.rejects(inject(12, () => {}), /Chrome 工具栏/);
    assert.deepEqual(requests, [{ tabId: 12 }], "Chrome targets the selected tab without reading global tab history");
    assert.deepEqual(api.requests, []);
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  const original = { id: 12, windowId: 3, active: true, url: "https://seller.shopee.cn/listing" };
  let active = { ...original, id: 13 };
  globalThis.chrome = {
    permissions: fakeApi(() => true),
    tabs: {
      get: async () => original,
      query: async () => [active],
      captureVisibleTab: async () => assert.fail("another page is active"),
    },
  };
  try {
    await assert.rejects(captureTab(original.id, 5), /窗口/);
    await assert.rejects(captureTab(original.id, original.windowId), /当前标签页已变化/);
    active = { ...original, url: "https://seller.shopee.cn/orders" };
    await assert.rejects(captureTab(original.id, original.windowId), /当前标签页已变化/);
  } finally {
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  const api = fakeApi(() => false);
  const result = await ensureOptionalAccess({
    permission: "nativeMessaging",
    permissionsApi: api,
    prompt: async (info) => {
      assert.match(info.reason, /本机助手/);
      return false;
    },
  });
  assert.equal(result.granted, false);
  assert.equal(api.requests.length, 0, "declining does not call request");
  assert.match(result.message, /本机助手/);
}

{
  const api = fakeApi(() => false);
  const seen = [];
  await ensureOptionalAccess({
    permission: "history",
    permissionsApi: api,
    prompt: async (info) => {
      seen.push(info.permission);
      return true;
    },
  });
  await ensureOptionalAccess({
    permission: "userScripts",
    permissionsApi: api,
    prompt: async (info) => {
      seen.push(info.permission);
      assert.match(info.reason, /用户脚本/);
      return true;
    },
  });
  assert.deepEqual(seen, ["history", "userScripts"]);
  assert.deepEqual(api.requests, [{ permissions: ["history"] }, { permissions: ["userScripts"] }]);
}

{
  const api = fakeApi(() => false);
  const result = await ensureOptionalAccess({
    url: "https://news.example/story",
    permissionsApi: api,
    prompt: async (info) => {
      assert.match(info.reason, /news\.example/);
      assert.deepEqual(info.query, { origins: ["https://news.example/*"] });
      assert.equal(JSON.stringify(info.query).includes("<all_urls>"), false);
      return false;
    },
  });
  assert.equal(result.granted, false);
  assert.equal(api.requests.length, 0);
}

{
  const api = {
    async contains() {
      return false;
    },
    async request() {
      throw new Error("Cannot request file access");
    },
  };
  const result = await ensureOptionalAccess({
    url: "file:///tmp/a.pdf",
    permissionsApi: api,
    prompt: async () => true,
  });
  assert.equal(result.granted, false);
  assert.match(result.message, /允许访问文件网址/);
}

{
  const api = fakeApi(() => false);
  let containsCalls = 0;
  api.contains = async () => {
    containsCalls += 1;
    return false;
  };
  const result = await ensureOptionalAccess({
    permission: "debugger",
    permissionsApi: api,
    prompt: async () => true,
  });
  assert.equal(result.granted, true);
  assert.equal(result.required, true);
  assert.equal(containsCalls, 0);
  assert.equal(api.requests.length, 0, "debugger stays install-time");
}

{
  const api = fakeApi(() => false);
  const result = await ensureOptionalAccess({
    permission: "management",
    permissionsApi: api,
    prompt: async () => true,
  });
  assert.equal(result.granted, false);
  assert.equal(api.requests.length, 0);
  assert.match(result.message, /management/);
}

{
  const jar = { getAll: async () => [] };
  const denyApi = fakeApi(() => false);
  const denied = await acquireCookiesApi({ cookies: jar }, { permissionsApi: denyApi, prompt: async () => false });
  assert.match(denied.error, /cookie/);
  assert.equal(denyApi.requests.length, 0, "declined cookie prompt does not request");
  resetPermissionPrompter();

  const api = fakeApi(() => false);
  const prompts = [];
  const got = await acquireCookiesApi({ cookies: jar }, { permissionsApi: api, prompt: async (info) => (prompts.push(info), true) });
  assert.equal(got.cookies, jar);
  assert.deepEqual(api.requests, [{ permissions: ["cookies"] }], "cookie tools request cookies on first use");
  assert.match(prompts[0].reason, /cookie/);
}

{
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const api = fakeApi(() => false);
  const prompt = async () => {
    calls += 1;
    await gate;
    return true;
  };
  const first = ensureOptionalAccess({ permission: "downloads", permissionsApi: api, prompt });
  const second = ensureOptionalAccess({ permission: "downloads", permissionsApi: api, prompt });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "one feature shares one prompt");
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.granted, true);
  assert.equal(b.granted, true);
  assert.equal(api.requests.length, 1);
}

{
  const order = [];
  const denied = await ensureToolPermissions(["pageCapture", "downloads"], {
    permissionsApi: fakeApi(() => false),
    prompt: async (info) => {
      order.push(`prompt:${info.permission}`);
      return info.permission === "pageCapture";
    },
  });
  assert.match(denied, /下载/);
  assert.deepEqual(order, ["prompt:pageCapture", "prompt:downloads"]);
}

{
  assert.equal(isAllowedPermissionQuery({ permissions: ["history"] }), true);
  assert.equal(isAllowedPermissionQuery({ origins: ["https://example.com/*"] }), true);
  assert.equal(isAllowedPermissionQuery({ permissions: ["history", "bookmarks"] }), false);
  assert.equal(isAllowedPermissionQuery({ origins: ["<all_urls>"] }), false);
  assert.equal(isAllowedPermissionQuery({ permissions: ["cookies"] }), true);
  assert.equal(isAllowedPermissionQuery({ permissions: ["management"] }), false);
  assert.equal(isAllowedPermissionQuery({ permissions: ["debugger"] }), false);
  const api = fakeApi(() => false);
  const broad = await ensureOptionalAccess({ originPattern: "<all_urls>", permissionsApi: api, userGesture: true });
  assert.equal(broad.granted, false);
  assert.deepEqual(api.requests, []);
}

{
  const dom = new JSDOM("<!doctype html><body></body>");
  const requests = [];
  const pending = mountPermissionPrompt(dom.window.document, {
    title: "需要授权",
    reason: "需要读取浏览历史，才能按你的要求搜索曾经打开过的页面。",
    query: { permissions: ["history"] },
    request: (query) => {
      requests.push(query);
      return Promise.resolve(true);
    },
  });
  assert.equal(requests.length, 0);
  assert.match(dom.window.document.body.textContent, /浏览历史/);
  dom.window.document.querySelector("[data-pl-permission-grant]").click();
  assert.equal(await pending, true);
  assert.deepEqual(requests, [{ permissions: ["history"] }]);

  const cancelled = [];
  const deny = mountPermissionPrompt(dom.window.document, {
    title: "需要授权",
    reason: "需要管理下载，才能把文件保存到本机。",
    query: { permissions: ["downloads"] },
    request: (query) => {
      cancelled.push(query);
      return Promise.resolve(true);
    },
  });
  dom.window.document.querySelector("[data-pl-permission-deny]").click();
  assert.equal(await deny, false);
  assert.equal(cancelled.length, 0);
}

{
  const { window } = new JSDOM('<body><dialog id="xhs"></dialog></body>');
  const doc = window.document;
  const workflow = doc.getElementById("xhs");
  // Model the native top layer, which jsdom does not implement.
  const stack = [];
  window.HTMLDialogElement.prototype.showModal = function () {
    assert.ok(this.isConnected);
    this.open = true;
    stack.push(this);
  };
  window.HTMLDialogElement.prototype.close = function () {
    assert.equal(stack.pop(), this);
    this.open = false;
    this.dispatchEvent(new window.Event("close"));
  };
  workflow.showModal();
  const listeners = new Set();
  const requests = [];
  const query = { origins: ["https://www.xiaohongshu.com/*"] };
  const prompt = () => mountPermissionPrompt(doc, {
    query,
    permissionsApi: { onAdded: {
      addListener: fn => listeners.add(fn),
      removeListener: fn => listeners.delete(fn),
    } },
    request(value) { requests.push(value); return true; },
  });
  for (const action of ["cancel", "close", "deny", "grant"]) {
    const pending = prompt();
    const overlay = doc.querySelector(".pl-permission");
    assert.deepEqual(stack, [workflow, overlay], "grant prompt must be above the workflow");
    assert.equal(listeners.size, 1);
    assert.deepEqual(requests, []);
    if (action === "cancel") overlay.dispatchEvent(new window.Event("cancel", { cancelable: true }));
    else if (action === "close") overlay.close();
    else overlay.querySelector(`[data-pl-permission-${action}]`).click();
    assert.equal(await pending, action === "grant");
    assert.deepEqual(stack, [workflow]);
    assert.ok(workflow.open);
    assert.equal(listeners.size, 0);
    assert.equal(doc.querySelector(".pl-permission"), null);
  }
  assert.deepEqual(requests, [query], "only an explicit grant requests the single site");
}

{
  const { window } = new JSDOM('<body><dialog open><button>读取当前页热点</button></dialog></body>');
  const doc = window.document;
  const workflow = doc.querySelector("dialog");
  window.HTMLDialogElement.prototype.showModal = undefined;
  window.HTMLDialogElement = undefined;
  const pending = mountPermissionPrompt(doc, {
    query: { origins: ["https://www.xiaohongshu.com/*"] },
    request: () => assert.fail("Escape must not request access"),
  });
  const overlay = workflow.querySelector(".pl-permission");
  assert.ok(overlay, "fallback stays inside the active dialog");
  const escape = () => new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  assert.equal(overlay.dispatchEvent(escape()), false);
  assert.equal(await pending, false);
  assert.equal(doc.querySelector(".pl-permission"), null);
  assert.ok(workflow.open);
  assert.equal(workflow.dispatchEvent(escape()), true, "the escape handler was removed");
}

{
  const dom = new JSDOM("<!doctype html><body></body>");
  let granted = false;
  let requestCount = 0;
  const api = { contains: async () => granted };
  const query = { origins: ["https://seller.shopee.cn/*"] };
  const open = () => mountPermissionPrompt(dom.window.document, {
    query,
    permissionsApi: api,
    request: async () => {
      requestCount += 1;
      granted = true;
      return true;
    },
  });
  const first = open();
  const second = open();
  await new Promise((resolve) => setImmediate(resolve));
  dom.window.document.querySelector("[data-pl-permission-grant]").click();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(requestCount, 1, "queued duplicates recheck Chrome's grant before drawing");
  assert.equal(dom.window.document.querySelector(".pl-permission"), null);
}

{
  const dom = new JSDOM("<!doctype html><body></body>");
  const options = {
    query: { permissions: ["history"] },
    request: () => assert.fail("declining did not issue a Chrome request"),
  };
  const first = mountPermissionPrompt(dom.window.document, options);
  const duplicate = mountPermissionPrompt(dom.window.document, options);
  dom.window.document.querySelector("[data-pl-permission-deny]").click();
  assert.deepEqual(await Promise.all([first, duplicate]), [false, false]);
  assert.equal(dom.window.document.querySelector(".pl-permission"), null, "one denial closes all duplicate prompts");
}

{
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  const requests = [];
  const chromeRef = {
    runtime: {
      id: "ext",
      listeners: [],
      onMessage: {
        addListener(fn) {
          this.listeners.push(fn);
        },
      },
    },
    permissions: {
      request(query) {
        requests.push(query);
        return Promise.resolve(true);
      },
    },
  };
  chromeRef.runtime.onMessage.addListener = function add(fn) {
    chromeRef.runtime.listeners.push(fn);
  };
  installPermissionPromptListener(chromeRef, dom.window.document);
  let responded = null;
  const sendResponse = (value) => {
    responded = value;
  };
  const handled = chromeRef.runtime.listeners[0](
    {
      type: "pl.permission.prompt",
      reason: "需要读取浏览历史，才能按你的要求搜索曾经打开过的页面。",
      title: "需要授权",
      query: { permissions: ["history"] },
    },
    { id: "ext" },
    sendResponse,
  );
  assert.equal(handled, true);
  assert.equal(requests.length, 0);
  dom.window.document.querySelector("[data-pl-permission-grant]").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(requests, [{ permissions: ["history"] }]);
  assert.deepEqual(responded, { granted: true });

  const blocked = [];
  chromeRef.permissions.request = (query) => {
    blocked.push(query);
    return Promise.resolve(true);
  };
  let blockedResponse = null;
  chromeRef.runtime.listeners[0](
    { type: "pl.permission.prompt", query: { permissions: ["management"] }, reason: "no" },
    { id: "ext" },
    (value) => {
      blockedResponse = value;
    },
  );
  assert.deepEqual(blockedResponse, { granted: false });
  assert.equal(blocked.length, 0);
}

{
  resetPermissionPrompter();
  const prompts = [];
  const requests = [];
  let userScriptsGranted = false;
  globalThis.chrome = {
    permissions: {
      async contains(query) {
        if (query.permissions?.includes("tabs")) return true;
        if (query.origins?.length) return true;
        if (query.permissions?.includes("userScripts")) return userScriptsGranted;
        return false;
      },
      async request(query) {
        requests.push(query);
        if (query.permissions?.includes("userScripts")) {
          userScriptsGranted = true;
          globalThis.chrome.userScripts = {
            async execute() {
              return [{ result: { ok: true, result: 7, via: "userScripts" } }];
            },
          };
          return true;
        }
        return false;
      },
    },
    tabs: {
      async get() {
        return { id: 3, url: "https://example.com/x" };
      },
    },
    scripting: {
      async executeScript() {
        return [{ result: { ok: false, cspBlocked: true, error: "csp" } }];
      },
    },
  };
  setPermissionPrompter(async (info) => {
    prompts.push(info.permission);
    return info.permission === "userScripts";
  });
  const result = await runJsInTab(3, runJs, "return 1");
  assert.deepEqual(prompts, ["userScripts"]);
  assert.deepEqual(requests, [{ permissions: ["userScripts"] }]);
  assert.equal(result.ok, true);
  assert.equal(result.result, 7);
  resetPermissionPrompter();
}

{
  resetPermissionPrompter();
  const requests = [];
  globalThis.chrome = {
    permissions: {
      async contains() {
        return false;
      },
      async request(query) {
        requests.push(query);
        return true;
      },
    },
    history: {
      async search() {
        return [];
      },
    },
  };
  setPermissionPrompter(async (info) => {
    assert.equal(info.permission, "history");
    assert.match(info.reason, /浏览历史/);
    return false;
  });
  const denied = await chromeCall("history.search", [{ text: "pagelens" }]);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /浏览历史/);
  assert.equal(requests.length, 0);

  setPermissionPrompter(async () => true);
  globalThis.chrome.permissions.contains = async () => true;
  const allowed = await chromeCall("history.search", [{ text: "pagelens", maxResults: 99 }]);
  assert.equal(allowed.ok, true);
  assert.equal(requests.length, 0, "granted history is not requested again");
  resetPermissionPrompter();
}

const TOOLBAR_SITE_GUIDANCE = "无法读取当前标签地址。请在 Chrome 工具栏允许 PageLens 访问当前网站后重试。";
const ZHIHU_URL = "https://www.zhihu.com/question/123";
const ZHIHU_ORIGIN = "https://www.zhihu.com/*";
const PREAUTHORIZED_PAGES = [
  ["https://docs.qq.com/doc/xxx", "https://docs.qq.com/*", "腾讯文档正文 DOC_QQ_BODY"],
  ["https://www.xiaohongshu.com/explore", "https://www.xiaohongshu.com/*", "小红书发现页正文 XHS_EXPLORE_BODY"],
];

function spyConsoleError() {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.map((item) => String(item)).join(" "));
    original(...args);
  };
  return {
    errors,
    restore() {
      console.error = original;
    },
  };
}

function mountShortcutDocument() {
  const dom = new JSDOM(`<!doctype html><body>
    <section id="workflow-shortcuts" hidden>
      <span id="workflow-shortcut-site"></span>
      <div id="workflow-shortcut-items"></div>
      <p id="workflow-shortcut-status" role="status"></p>
    </section>
  </body>`);
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  return {
    document: dom.window.document,
    restore() {
      if (previous === undefined) delete globalThis.document;
      else globalThis.document = previous;
      dom.window.close();
    },
  };
}

async function clickIdentifyTab() {
  const button = document.querySelector('#workflow-shortcuts [data-workflow="identify-tab"]');
  assert.ok(button, "missing identify-tab shortcut");
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on("unhandledRejection", onUncaught);
  try {
    button.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(uncaught, [], "identify-tab must not reject out of the click handler");
  } finally {
    process.off("unhandledRejection", onUncaught);
  }
}

{
  resetPermissionPrompter();
  const requests = [];
  const checks = [];
  const consoleErrors = spyConsoleError();
  const pages = PREAUTHORIZED_PAGES.map(([url, origin, body], index) => ({
    id: index + 11,
    url,
    origin,
    body,
  }));
  const pageById = new Map(pages.map((page) => [page.id, page]));
  globalThis.chrome = {
    permissions: {
      async contains(query) {
        checks.push(query);
        if (query.permissions?.includes("tabs")) return false;
        const origin = query.origins?.[0];
        return manifest.host_permissions.includes(origin);
      },
      async request(query) {
        requests.push(query);
        return false;
      },
    },
    tabs: {
      async get(id) {
        const page = pageById.get(id);
        return { id, active: false, url: page.url };
      },
    },
    scripting: {
      async executeScript({ target }) {
        return [{ result: pageById.get(target.tabId).body }];
      },
    },
  };
  try {
    for (const page of pages) {
      assert.equal(manifest.host_permissions.includes(page.origin), true, page.origin);
      assert.equal(await inject(page.id, () => document.body.innerText, [], { interactive: false }), page.body, page.url);
    }
    assert.deepEqual(requests, [], "preauthorized hosts do not call permissions.request");
    assert.equal(checks.some((query) => query.permissions?.includes("tabs")), false, "preauthorized reads do not ask for tabs");
    assert.deepEqual(checks, pages.map((page) => ({ origins: [page.origin] })));
    assert.deepEqual(consoleErrors.errors, []);
  } finally {
    consoleErrors.restore();
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  resetPermissionPrompter();
  const requests = [];
  let scripts = 0;
  const consoleErrors = spyConsoleError();
  globalThis.chrome = {
    permissions: {
      async contains() {
        return false;
      },
      async request(query) {
        requests.push(query);
        return false;
      },
    },
    tabs: {
      async get() {
        return { id: 41, active: false, url: ZHIHU_URL };
      },
    },
    scripting: {
      async executeScript() {
        scripts += 1;
        return [{ result: "must-not-read" }];
      },
    },
  };
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on("unhandledRejection", onUncaught);
  try {
    await assert.rejects(inject(41, () => document.body.innerText), (err) => {
      assert.equal(err.code, "PAGE_ACCESS_DENIED");
      assert.match(err.message, /^未授予权限。/);
      assert.match(err.message, /www\.zhihu\.com/);
      return true;
    });
    assert.equal(scripts, 0, "denied zhihu host access does not inject");
    assert.deepEqual(requests, [], "a declined site prompt does not leave a Chrome permission request");
    assert.equal(requests.some((query) => query.permissions?.includes("tabs")), false);
    assert.deepEqual(uncaught, []);
    assert.deepEqual(consoleErrors.errors, []);
  } finally {
    process.off("unhandledRejection", onUncaught);
    consoleErrors.restore();
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  resetPermissionPrompter();
  const requests = [];
  const checks = [];
  const consoleErrors = spyConsoleError();
  const body = "知乎问题正文 ZHIHU_GRANTED_BODY";
  globalThis.chrome = {
    permissions: {
      async contains(query) {
        checks.push(query);
        if (query.permissions?.includes("tabs")) return false;
        return query.origins?.[0] === ZHIHU_ORIGIN;
      },
      async request(query) {
        requests.push(query);
        return false;
      },
    },
    tabs: {
      async get() {
        return { id: 42, active: false, url: ZHIHU_URL };
      },
    },
    scripting: {
      async executeScript() {
        return [{ result: body }];
      },
    },
  };
  try {
    assert.equal(manifest.host_permissions.includes(ZHIHU_ORIGIN), false);
    assert.equal(await inject(42, () => document.body.innerText, [], { interactive: false }), body);
    assert.deepEqual(requests, [], "a single-site zhihu grant does not call permissions.request");
    assert.equal(checks.some((query) => query.permissions?.includes("tabs")), false);
    assert.deepEqual(checks, [{ origins: [ZHIHU_ORIGIN] }]);
    assert.deepEqual(consoleErrors.errors, []);
  } finally {
    consoleErrors.restore();
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  resetPermissionPrompter();
  const hostRequests = [];
  const permissionRequests = [];
  const tabAccess = [];
  const shortcuts = mountShortcutDocument();
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ optional_permissions: ["tabs"] }),
    },
    permissions: {
      async contains() {
        return false;
      },
      async request(query) {
        permissionRequests.push(query);
        return false;
      },
      async addHostAccessRequest(request) {
        hostRequests.push(request);
      },
    },
  };
  try {
    const tab = { id: 43 };
    bindWorkflowShortcuts({
      getTargetTab: async () => tab,
      handlers: {},
      onTabAccess: async (options) => tabAccess.push(options),
    });
    renderWorkflowShortcuts(tab, { skipHubLookup: true });
    await clickIdentifyTab();
    assert.deepEqual(hostRequests, [{ tabId: 43 }], "identify-tab asks Chrome for this tab only");
    assert.equal(document.getElementById("workflow-shortcut-status").textContent, TOOLBAR_SITE_GUIDANCE);
    assert.deepEqual(permissionRequests, [], "toolbar site access must not request the tabs permission");
    assert.deepEqual(tabAccess, []);
  } finally {
    shortcuts.restore();
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

{
  resetPermissionPrompter();
  const permissionRequests = [];
  const tabAccess = [];
  const shortcuts = mountShortcutDocument();
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ optional_permissions: ["tabs"] }),
    },
    permissions: {
      async contains() {
        return false;
      },
      async request(query) {
        permissionRequests.push(query);
        return false;
      },
    },
  };
  try {
    const tab = { id: 44 };
    bindWorkflowShortcuts({
      getTargetTab: async () => tab,
      handlers: {},
      onTabAccess: async (options) => tabAccess.push(options),
    });
    renderWorkflowShortcuts(tab, { skipHubLookup: true });
    await clickIdentifyTab();
    assert.deepEqual(permissionRequests, [{ permissions: ["tabs"] }]);
    assert.equal(
      document.getElementById("workflow-shortcut-status").textContent,
      "未授予权限。需要读取标签的网址和标题，才能知道要操作哪个页面。",
    );
    assert.match(document.getElementById("workflow-shortcut-status").textContent, /未授予权限/);
    assert.deepEqual(tabAccess, []);
  } finally {
    shortcuts.restore();
    delete globalThis.chrome;
    resetPermissionPrompter();
  }
}

async function inlineSidepanelStyles(document) {
  const links = [...document.querySelectorAll('link[rel~="stylesheet"][href]')];
  for (const link of links) {
    const href = link.getAttribute("href");
    const file = resolve(root, "extension/sidepanel", href);
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      link.remove();
      continue;
    }
    const { code } = await transform(raw, { loader: "css", target: "chrome100" });
    const style = document.createElement("style");
    style.textContent = code
      .replace(/@font-face\s*\{[^}]*\}/gi, "")
      .replace(/url\(\s*(['"]?)(?!data:|https?:|#|blob:)[^)'"]*\1\s*\)/gi, "none");
    link.replaceWith(style);
  }
}

async function bundleSidepanelIife(specifier) {
  const sidepanelDir = resolve(root, "extension/sidepanel");
  const bundled = await build({
    stdin: {
      resolveDir: sidepanelDir,
      contents: `import '${specifier}';`,
    },
    define: { "import.meta.url": "location.href" },
    external: ["../vendor/pdfjs/pdf.min.mjs"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    logLevel: "silent",
  });
  return bundled.outputFiles[0].text;
}

function permissionListenerSet(uncaught) {
  const listeners = new Set();
  return {
    addListener(fn) {
      if (typeof fn === "function") listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    hasListeners() {
      return listeners.size > 0;
    },
    emit(info) {
      for (const fn of [...listeners]) {
        try {
          const result = fn(info);
          if (result && typeof result.then === "function") result.catch((err) => uncaught.push(err?.stack || String(err)));
        } catch (err) {
          uncaught.push(err?.stack || String(err));
        }
      }
    },
  };
}

async function untilDom(check, label, timeoutMs = 8000) {
  const started = Date.now();
  let last = "";
  while (Date.now() - started < timeoutMs) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`${label}${last ? `: ${last}` : ""}`);
}

{
  // Drive production sidepanel/app.js, not a hand-bound shortcut stub.
  // A stripped Zhihu tab plus toolbar grant/revoke must round-trip through the
  // listeners app.js registers on chrome.permissions.
  resetPermissionPrompter();
  const uncaught = [];
  const onRejection = (reason) => uncaught.push(reason?.stack || reason?.message || String(reason));
  process.on("unhandledRejection", onRejection);
  const ZHIHU_BODY = "知乎问题正文 ZHIHU_PAGE_BODY";
  const TAB_ID = 77;
  let hostGranted = false;
  let scriptReads = 0;
  const permissionRequests = [];
  const hostRequests = [];
  const onAdded = permissionListenerSet(uncaught);
  const onRemoved = permissionListenerSet(uncaught);
  const jsdomErrors = [];
  const consoleLines = [];
  const virtualConsole = new VirtualConsole();
  for (const level of ["log", "info", "warn", "error"]) {
    virtualConsole.on(level, (...args) => {
      consoleLines.push(`${level}: ${args.map((item) => item?.stack || String(item)).join(" ")}`);
    });
  }
  virtualConsole.on("jsdomError", (err) => {
    const message = err?.message || String(err);
    if (/not implemented|Could not load link|loading CSS/i.test(message)) return;
    jsdomErrors.push(message);
  });
  let dom;
  try {
    const [hostBundle, appBundle] = await Promise.all([
      bundleSidepanelIife("../../scripts/bombadil/host-fixture.js"),
      bundleSidepanelIife("./app.js"),
    ]);
    const html = readFileSync(resolve(root, "extension/sidepanel/index.html"), "utf8");
    const shell = new JSDOM(html);
    await inlineSidepanelStyles(shell.window.document);
    for (const node of shell.window.document.querySelectorAll("script, link")) node.remove();
    const hostScript = shell.window.document.createElement("script");
    hostScript.textContent = hostBundle;
    shell.window.document.body.append(hostScript);
    dom = new JSDOM(shell.serialize(), {
      url: "https://fixture.invalid/sidepanel/index.html",
      pretendToBeVisual: true,
      runScripts: "dangerously",
      virtualConsole,
      beforeParse(browser) {
        Object.assign(browser, {
          TextEncoder,
          TextDecoder,
          structuredClone,
          ReadableStream,
          Response,
        });
        browser.navigator.locks = {
          request: async (_name, options, fn) => (fn || options)({ name: "lock" }),
        };
        browser.HTMLElement.prototype.scrollIntoView = () => {};
        browser.HTMLDialogElement.prototype.showModal = function showModal() {
          this.open = true;
        };
        browser.HTMLDialogElement.prototype.close = function closeDialog() {
          this.open = false;
          this.dispatchEvent(new browser.Event("close"));
        };
      },
    });
    shell.window.close();
    const { window } = dom;
    const { document, chrome } = window;
    window.addEventListener("error", (event) => {
      uncaught.push(event.error?.stack || event.message || "window error");
    });
    window.addEventListener("unhandledrejection", (event) => {
      uncaught.push(event.reason?.stack || event.reason?.message || String(event.reason));
    });

    function zhihuTab() {
      const tab = { id: TAB_ID, windowId: 1, active: true, status: "complete" };
      if (hostGranted) {
        tab.url = ZHIHU_URL;
        tab.title = "知乎问题";
      }
      return tab;
    }

    const originalGet = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = async (id) => (id === TAB_ID ? zhihuTab() : originalGet(id));
    chrome.tabs.query = async () => [zhihuTab()];
    chrome.permissions = {
      async contains(query) {
        if (query?.permissions?.includes("tabs")) return false;
        if (query?.origins?.[0] === ZHIHU_ORIGIN) return hostGranted;
        return false;
      },
      async request(query) {
        permissionRequests.push({
          permissions: query?.permissions ? [...query.permissions] : undefined,
          origins: query?.origins ? [...query.origins] : undefined,
        });
        return false;
      },
      async addHostAccessRequest(request) {
        hostRequests.push({
          tabId: request?.tabId,
          ...(request?.pattern ? { pattern: String(request.pattern) } : {}),
        });
      },
      async getAll() {
        return { permissions: [], origins: hostGranted ? [ZHIHU_ORIGIN] : [] };
      },
      onAdded,
      onRemoved,
    };
    chrome.scripting.executeScript = async () => {
      scriptReads += 1;
      if (!hostGranted) {
        throw new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host.");
      }
      return [{
        frameId: 0,
        result: {
          text: ZHIHU_BODY,
          title: "知乎问题",
          url: ZHIHU_URL,
          hostname: "www.zhihu.com",
          quotes: [],
          kind: "generic",
        },
      }];
    };

    const appScript = document.createElement("script");
    appScript.textContent = appBundle;
    document.body.append(appScript);

    await untilDom(
      () => document.documentElement.dataset.pagelensWired === "1",
      `production sidebar did not wire (${document.getElementById("model-line")?.textContent || "no model line"})`,
    );
    assert.equal(
      onAdded.hasListeners(),
      true,
      `app.js must register permissions.onAdded\n${document.getElementById("model-line")?.textContent || ""}\n${consoleLines.slice(-12).join("\n")}`,
    );
    assert.equal(onRemoved.hasListeners(), true, "app.js must register permissions.onRemoved");

    const identify = await untilDom(
      () => document.querySelector("#workflow-shortcuts [data-workflow='identify-tab']"),
      "identify-tab was not rendered for a stripped zhihu tab",
    );
    assert.equal(scriptReads, 0, "stripped zhihu tab must not be read before a grant");
    identify.click();
    await untilDom(
      () => document.getElementById("workflow-shortcut-status")?.textContent === TOOLBAR_SITE_GUIDANCE,
      `toolbar guidance missing: ${document.getElementById("workflow-shortcut-status")?.textContent || ""}`,
    );
    assert.deepEqual(hostRequests, [{ tabId: TAB_ID }], "identify-tab asks Chrome for this tab only");
    assert.equal(scriptReads, 0, "toolbar request must not read the page");
    assert.equal(
      permissionRequests.some((query) => query?.permissions?.includes("tabs")),
      false,
      "identify-tab must not request the tabs permission",
    );

    hostGranted = true;
    onAdded.emit({ origins: [ZHIHU_ORIGIN] });
    const grantedNote = await untilDom(() => {
      const note = document.getElementById("compose-note")?.textContent || "";
      const hidden = !document.querySelector("#workflow-shortcuts [data-workflow='identify-tab']");
      return hidden && note.includes("zhihu.com") && note.includes(`${ZHIHU_BODY.length} 字`) ? note : "";
    }, "onAdded did not refresh the granted zhihu page into the context chip");
    assert.match(grantedNote, new RegExp(`${ZHIHU_BODY.length}\\s*字`));
    assert.ok(scriptReads >= 1, "onAdded refresh must read the zhihu page");
    assert.equal(document.body.textContent.includes(ZHIHU_BODY), false, "raw page body stays out of the sidebar");

    const readsAfterGrant = scriptReads;
    hostGranted = false;
    onRemoved.emit({ origins: [ZHIHU_ORIGIN] });
    await untilDom(() => {
      const button = document.querySelector("#workflow-shortcuts [data-workflow='identify-tab']");
      const note = document.getElementById("compose-note")?.textContent || "";
      return button && !note.includes(`${ZHIHU_BODY.length} 字`) ? note || "cleared" : "";
    }, "onRemoved did not clear the page pack and restore identify-tab");
    assert.equal(document.body.textContent.includes(ZHIHU_BODY), false);
    assert.equal(scriptReads, readsAfterGrant, "revocation must not inject into the page");
    assert.equal(
      permissionRequests.some((query) => query?.permissions?.includes("tabs")),
      false,
      "grant and revoke must not request the tabs permission",
    );
    assert.deepEqual((await chrome.permissions.getAll()).permissions, []);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(uncaught, [], "permission round-trip left an uncaught exception");
    assert.deepEqual(jsdomErrors, []);
  } finally {
    process.off("unhandledRejection", onRejection);
    dom?.window.close();
  }
}

console.log("PASS optional permissions");
