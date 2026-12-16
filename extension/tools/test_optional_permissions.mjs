import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { captureTab, chromeCall, inject, runJsInTab } from "../lib/chrome.js";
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
assert.equal(manifest.name, "chrome-auto-agent");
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

console.log("PASS optional permissions");
