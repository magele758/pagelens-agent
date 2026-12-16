import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { workflowPlatforms } from "../../catalog.js";
import { FLOW_TASK_DEFAULTS } from "../../../lib/flow-release/task-contract.js";
import { bindWorkflowCatalog, launchWorkflowFeature } from "../../../sidepanel/workflow-catalog.js";
import { bindWebPageCollector } from "../panel.js";
import {
  extractPageSnapshot,
  normalizeCollectorParams,
  runWebPageCollector,
  validateCollectorUrl,
} from "../runtime.js";

const PUBLIC = "https://example.com/article";

function denied(url, cap) {
  const result = validateCollectorUrl(url, cap);
  assert.equal(result.ok, false, url);
  return result;
}

test("blocks private hosts, loopback, credentials, and non-http protocols", () => {
  for (const url of [
    "http://localhost/",
    "http://LOCALHOST/admin",
    "http://app.localhost/",
    "http://localhost.localdomain/",
    "http://127.0.0.1/",
    "http://127.1/",
    "http://127.255.255.255/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://10.1.2.3/",
    "http://10.255.0.1/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://192.168.1.20/",
    "http://169.254.169.254/latest/meta-data",
    "http://0.0.0.0/",
    "http://0.1.2.3/",
    "http://[::1]/",
    "http://[::]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://[fe80::1]/",
    "http://[febf::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:10.1.2.3]/",
    "http://printer.local/",
    "http://db.internal/status",
    "http://foo.local./",
  ]) {
    assert.equal(denied(url).code, "blocked_host", url);
  }
  assert.equal(denied("http://user:pass@example.com/a").code, "blocked_credentials");
  assert.equal(denied("https://:secret@example.com/").code, "blocked_credentials");
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "chrome://settings", "ftp://example.com/"]) {
    assert.equal(denied(url).code, "blocked_protocol", url);
  }
  assert.equal(denied("not a url").code, "invalid_url");
  assert.equal(validateCollectorUrl(PUBLIC).ok, true);
  assert.equal(validateCollectorUrl("https://172.15.0.1/").ok, true);
  assert.equal(validateCollectorUrl("https://172.32.0.1/").ok, true);
  assert.equal(validateCollectorUrl("https://192.169.1.1/").ok, true);
  assert.equal(validateCollectorUrl("https://example.com./path").ok, true);
  assert.equal(validateCollectorUrl("https://[2606:4700:4700::1111]/").ok, true);
});

test("allowPrivateHosts is an explicit opt-in and still rejects other protocols", () => {
  const cap = { allowPrivateHosts: true };
  assert.equal(validateCollectorUrl("http://127.0.0.1/admin", cap).ok, true);
  assert.equal(validateCollectorUrl("http://10.0.0.5/", cap).ok, true);
  assert.equal(validateCollectorUrl("http://user:pass@192.168.0.8/x", cap).ok, true);
  assert.equal(validateCollectorUrl("file:///etc/passwd", cap).code, "blocked_protocol");
  assert.equal(validateCollectorUrl("javascript:alert(1)", cap).code, "blocked_protocol");
});

test("allowedUrlPatterns accepts origin prefixes and star globs without regex", () => {
  const cap = { allowedUrlPatterns: ["https://example.com", "https://*.cdn.example/*"] };
  assert.equal(validateCollectorUrl("https://example.com/a/b?q=1", cap).ok, true);
  assert.equal(validateCollectorUrl("https://example.com", cap).ok, true);
  assert.equal(validateCollectorUrl("https://a.cdn.example/file", cap).ok, true);
  assert.equal(denied("https://evil.example/a", cap).code, "not_allowlisted");
  assert.equal(denied("https://example.com.evil.com/", cap).code, "not_allowlisted");
  assert.equal(denied("https://example.com/docs-evil", { allowedUrlPatterns: ["https://example.com/docs"] }).code, "not_allowlisted");
  assert.equal(validateCollectorUrl("https://example.com/docs/a", { allowedUrlPatterns: ["https://example.com/docs"] }).ok, true);
  assert.equal(validateCollectorUrl("https://example.com/anywhere", { allowedUrlPatterns: [] }).ok, true);
  const hostile = `(a+)+$${`${"a".repeat(20)}`}`;
  const started = Date.now();
  assert.equal(validateCollectorUrl(`${PUBLIC}${"a".repeat(40)}`, { allowedUrlPatterns: [hostile, `${"*".repeat(40)}a`] }).ok, false);
  assert.ok(Date.now() - started < 200);
});

test("normalizeCollectorParams clamps caps and merges remote defaults", () => {
  const normalized = normalizeCollectorParams(
    {
      url: "https://example.com/item",
      extractMode: "selectors",
      selectors: { price: " .price " },
      waitMs: 999999,
      maxChars: 999999,
      reuseOpenTab: true,
    },
    { maxWaitMs: 1000, maxChars: 5000 },
    {
      selectors: { title: "h1", price: ".old" },
      limits: { defaultWaitMs: 10, maxWaitMs: 800, defaultMaxChars: 3000, maxCharsCap: 8000, maxLinks: 20 },
    },
  );
  assert.equal(normalized.extractMode, "selectors");
  assert.equal(normalized.waitMs, 800);
  assert.equal(normalized.maxChars, 5000);
  assert.deepEqual(normalized.selectors, { title: "h1", price: ".price" });
  assert.equal(normalized.closeTab, false);
  assert.equal(normalized.maxLinks, 20);
  assert.equal(normalizeCollectorParams({ url: PUBLIC, extractMode: "nope", waitMs: -5, maxChars: 1 }).extractMode, "text");
  assert.equal(normalizeCollectorParams({ url: PUBLIC, waitMs: 0, maxChars: 1 }).waitMs, 0);
  assert.equal(normalizeCollectorParams({ url: PUBLIC, maxChars: 1 }).maxChars, 100);
  assert.equal(normalizeCollectorParams({ url: PUBLIC }).closeTab, true);
  assert.throws(() => normalizeCollectorParams({ url: PUBLIC, closeTab: "yes" }), /closeTab/);
  const evil = JSON.parse('{"__proto__":{"polluted":true},"title":"h1"}');
  assert.throws(() => normalizeCollectorParams({ url: PUBLIC, extractMode: "selectors", selectors: evil }), /非法字段名/);
  assert.equal({}.polluted, undefined);
  const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`field${index}`, "h1"]));
  assert.throws(() => normalizeCollectorParams({ url: PUBLIC, extractMode: "selectors", selectors: tooMany }), /最多/);
  assert.throws(() => normalizeCollectorParams({ url: PUBLIC, extractMode: "selectors" }), /至少一个选择器/);
});

const PAGE_HTML = `<!doctype html><html><head><title>示例标题</title></head><body>
  <main><p>正文内容 需要保留</p></main>
  <a href="https://example.com/a">链接甲</a>
  <a href="javascript:alert(1)">坏链接</a>
  <table><tr><th>列</th><td>值</td></tr><tr><td>1</td><td>2</td></tr></table>
  <h1 id="headline">标题甲</h1>
</body></html>`;

function installPage(t, html = PAGE_HTML, url = "https://example.com/article") {
  const dom = new JSDOM(html, { url });
  const previous = { document: globalThis.document, location: globalThis.location, window: globalThis.window };
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.window = dom.window;
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.location = previous.location;
    globalThis.window = previous.window;
    dom.window.close();
  });
  return dom;
}

test("extractPageSnapshot covers text, links, table, and selectors", t => {
  installPage(t);
  const text = extractPageSnapshot({ extractMode: "text", maxChars: 100, selectors: {}, maxLinks: 10, maxTableRows: 10 });
  assert.match(text.data, /正文内容/);
  assert.equal(text.title, "示例标题");
  assert.equal(text.finalUrl, "https://example.com/article");
  const links = extractPageSnapshot({ extractMode: "links", maxChars: 100, maxLinks: 10, maxTableRows: 10, selectors: {} });
  assert.deepEqual(links.data.map(item => item.href), ["https://example.com/a"]);
  const table = extractPageSnapshot({ extractMode: "table", maxChars: 100, maxLinks: 10, maxTableRows: 10, selectors: {} });
  assert.deepEqual(table.data, [["列", "值"], ["1", "2"]]);
  const picked = extractPageSnapshot({
    extractMode: "selectors",
    maxChars: 100,
    maxLinks: 10,
    maxTableRows: 10,
    selectors: { headline: "#headline", missing: "#nope" },
  });
  assert.equal(picked.data.headline, "标题甲");
  assert.equal(picked.data.missing, null);
  assert.equal(extractPageSnapshot.toString().includes("eval("), false);
  assert.equal(extractPageSnapshot.toString().includes("new Function"), false);
});

function collectorDeps(t, { pageUrl = "https://example.com/article", script } = {}) {
  installPage(t, PAGE_HTML, pageUrl);
  const removed = [];
  const created = [];
  const requests = [];
  const scripts = [];
  const tabs = {
    async create(input) {
      const tab = { id: 41, status: "complete", url: input.url, active: input.active };
      created.push(input);
      return tab;
    },
    async get(id) {
      return { id, status: "complete", url: pageUrl, title: "示例标题" };
    },
    async remove(id) { removed.push(id); },
    async query() { return []; },
  };
  const scripting = {
    async executeScript(spec) {
      scripts.push(spec);
      if (script) return script(spec);
      return [{ result: spec.func(spec.args[0]) }];
    },
  };
  const permissions = {
    async contains() { return true; },
    async request(query) { requests.push(query); return true; },
  };
  return {
    removed, created, requests, scripts, tabs, scripting, permissions,
    opts: { tabs, scripting, permissions, headless: true, wait: async () => {} },
  };
}

test("runWebPageCollector returns all four modes from the packaged function and closes the new tab", async t => {
  const harness = collectorDeps(t);
  for (const mode of ["text", "links", "table", "selectors"]) {
    const result = await runWebPageCollector({
      url: PUBLIC,
      extractMode: mode,
      waitMs: 0,
      ...(mode === "selectors" ? { selectors: { headline: "#headline" } } : {}),
    }, harness.opts);
    assert.equal(result.ok, true);
    assert.equal(result.flowId, "web-page-collector");
    assert.equal(result.extractMode, mode);
    assert.equal(result.url, "https://example.com/article");
    assert.equal(result.finalUrl, "https://example.com/article");
    assert.equal(typeof result.collectedAt, "string");
    if (mode === "text") assert.match(result.data, /正文内容/);
    if (mode === "links") assert.equal(result.data[0].href, "https://example.com/a");
    if (mode === "table") assert.equal(result.data[0][0], "列");
    if (mode === "selectors") assert.equal(result.data.headline, "标题甲");
  }
  assert.equal(harness.scripts.every(spec => spec.func === extractPageSnapshot), true);
  assert.equal(harness.scripts.every(spec => typeof spec.func === "function"), true);
  assert.deepEqual(harness.created.map(input => input.active), [false, false, false, false]);
  assert.deepEqual(harness.removed, [41, 41, 41, 41]);
  assert.equal(harness.requests.length, 0);
});

test("paramsCap clamps wait and chars before the packaged extraction runs", async t => {
  const harness = collectorDeps(t);
  const waits = [];
  const result = await runWebPageCollector({
    url: PUBLIC,
    waitMs: 99999,
    maxChars: 999999,
  }, {
    ...harness.opts,
    paramsCap: { maxWaitMs: 25, maxChars: 120 },
    wait: async ms => { waits.push(ms); },
  });
  assert.deepEqual(waits, [25]);
  assert.equal(harness.scripts[0].args[0].maxChars, 120);
  assert.equal(result.truncated, false);
});

test("headless mode fails closed when host permission is missing and never prompts", async () => {
  let created = 0;
  let requested = 0;
  await assert.rejects(() => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, {
    headless: true,
    wait: async () => {},
    permissions: {
      async contains() { return false; },
      async request() { requested += 1; return true; },
    },
    tabs: { async create() { created += 1; return { id: 1, status: "complete" }; } },
    scripting: { async executeScript() { throw new Error("不应执行脚本"); } },
  }), /无头模式缺少目标网站访问权限/);
  assert.equal(requested, 0);
  assert.equal(created, 0);
});

test("interactive mode can request permission, and errors still close the new tab", async t => {
  const harness = collectorDeps(t);
  let contains = false;
  harness.permissions.contains = async () => contains;
  harness.permissions.request = async query => {
    harness.requests.push(query);
    contains = true;
    return true;
  };
  const ok = await runWebPageCollector({ url: PUBLIC, waitMs: 0 }, { ...harness.opts, headless: false });
  assert.equal(ok.ok, true);
  assert.equal(harness.requests.length, 1);
  assert.deepEqual(harness.removed, [41]);

  harness.scripting.executeScript = async () => { throw new Error("注入失败"); };
  await assert.rejects(() => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, harness.opts), /注入失败/);
  assert.deepEqual(harness.removed, [41, 41]);

  harness.scripting.executeScript = async () => [{ result: { title: "x", finalUrl: "http://127.0.0.1/secret", data: "secret" } }];
  await assert.rejects(() => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, harness.opts), /最终地址被拒绝/);
  assert.deepEqual(harness.removed, [41, 41, 41]);
});

test("truncates oversized text to maxChars and the result byte budget", async t => {
  const harness = collectorDeps(t, {
    script: async () => [{
      result: {
        title: "大页面",
        finalUrl: "https://example.com/article",
        data: "测".repeat(200_000),
        truncated: false,
      },
    }],
  });
  const result = await runWebPageCollector({ url: PUBLIC, waitMs: 0, maxChars: 100 }, harness.opts);
  assert.equal(result.truncated, true);
  assert.equal(result.data.length, 100);
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength <= FLOW_TASK_DEFAULTS.maxResultBytes);
  assert.deepEqual(harness.removed, [41]);
});

test("reuses an open tab and does not close it unless closeTab is set", async t => {
  const harness = collectorDeps(t);
  harness.tabs.query = async () => [{ id: 9, url: "https://example.com/article", status: "complete" }];
  const result = await runWebPageCollector({ url: PUBLIC, waitMs: 0, reuseOpenTab: true }, harness.opts);
  assert.equal(result.ok, true);
  assert.equal(harness.created.length, 0);
  assert.deepEqual(harness.removed, []);
});

test("panel previews a manual run and returns to the catalog", async t => {
  const dom = new JSDOM("<!doctype html><head></head><body></body>", { url: "https://fixture.invalid/" });
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function close() { this.open = false; };
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.window = previous.window;
    dom.window.close();
  });
  let back = 0;
  const seen = [];
  const open = bindWebPageCollector({
    onBack: () => { back += 1; },
    run: async params => {
      seen.push(params);
      return { ok: true, flowId: "web-page-collector", url: params.url, extractMode: params.extractMode, data: "hi", truncated: false };
    },
  });
  assert.equal(await open(), true);
  const dialog = document.getElementById("web-collector-dialog");
  assert.equal(dialog.open, true);
  document.getElementById("web-collector-url").value = PUBLIC;
  document.getElementById("web-collector-mode").value = "links";
  document.getElementById("web-collector-run").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen[0].extractMode, "links");
  assert.match(document.getElementById("web-collector-result").textContent, /example.com/);
  document.getElementById("web-collector-selectors").value = "{";
  document.getElementById("web-collector-run").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen.length, 1);
  assert.match(document.getElementById("web-collector-status").textContent, /JSON/);
  document.getElementById("web-collector-back").click();
  assert.equal(dialog.open, false);
  assert.equal(back, 1);
});

test("catalog registers the collector and renders a missing icon without an image", async t => {
  const platform = workflowPlatforms.find(item => item.id === "general");
  assert.equal(platform.icon, "");
  assert.equal(platform.features[0].id, "web-page-collector");
  const html = await readFile(new URL("../../../sidepanel/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "https://fixture.invalid/" });
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function close() { this.open = false; };
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.window = previous.window;
    dom.window.close();
  });
  let opened = null;
  const openCatalog = bindWorkflowCatalog({
    openWebPageCollector: (feature, id) => {
      opened = { feature, id };
      return true;
    },
  });
  openCatalog();
  const chip = document.querySelector('#workflow-platform [data-platform="general"]');
  assert.ok(chip);
  assert.equal(chip.querySelector("img"), null);
  assert.match(chip.textContent, /通用网页/);
  chip.click();
  const feature = document.querySelector('#workflow-feature-list [data-workflow="web-page-collector"]');
  assert.match(feature.textContent, /网页自动化采集/);
  feature.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.feature.id, "web-page-collector");
  assert.equal(opened.id, "general");
  assert.equal(await launchWorkflowFeature({ id: "web-page-collector" }, "general", {
    openWebPageCollector: () => true,
  }), undefined);
});

test("blocks redirect to private host before executeScript runs and still closes the tab", async t => {
  const harness = collectorDeps(t);
  harness.tabs.get = async id => ({ id, status: "complete", url: "http://127.0.0.1:8080/internal" });
  let injected = 0;
  harness.scripting.executeScript = async () => {
    injected += 1;
    return [{ result: { title: "should-not-run", finalUrl: "http://127.0.0.1:8080/internal", data: "leak" } }];
  };
  await assert.rejects(() => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, harness.opts), /页面跳转目标被拒绝/);
  assert.equal(injected, 0);
  assert.deepEqual(harness.removed, [41]);
});

test("strips explicit ports when requesting host permissions", async t => {
  const harness = collectorDeps(t);
  const checked = [];
  const requested = [];
  const granted = new Set();
  harness.permissions.contains = async query => {
    checked.push(query);
    return query.origins.every(origin => granted.has(origin));
  };
  harness.permissions.request = async query => {
    requested.push(query);
    for (const origin of query.origins) granted.add(origin);
    return true;
  };
  harness.tabs.get = async id => ({ id, status: "complete", url: "https://example.com:8443/article" });
  harness.scripting.executeScript = async () => [{
    result: { title: "Port Page", finalUrl: "https://example.com:8443/article", data: "正文", truncated: false },
  }];
  const result = await runWebPageCollector({ url: "https://example.com:8443/article", waitMs: 0 }, {
    ...harness.opts,
    headless: false,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(checked, [{ origins: ["https://example.com/*"] }]);
  assert.deepEqual(requested, [{ origins: ["https://example.com/*"] }]);
});

test("re-checks host permission after cross-origin redirect before executeScript", async t => {
  const redirected = "https://target.example/final";
  const harness = collectorDeps(t);
  const granted = new Set(["https://example.com/*"]);
  const requested = [];
  let injected = 0;
  harness.permissions.contains = async query => query.origins.every(origin => granted.has(origin));
  harness.permissions.request = async query => {
    requested.push(query);
    return false;
  };
  harness.tabs.get = async id => ({ id, status: "complete", url: redirected });
  harness.scripting.executeScript = async () => {
    injected += 1;
    return [{ result: { title: "Target", finalUrl: redirected, data: "正文", truncated: false } }];
  };

  // Headless mode fails closed with missing_permission and never injects or prompts.
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, { ...harness.opts, headless: true }),
    err => err?.code === "missing_permission",
  );
  assert.equal(injected, 0);
  assert.deepEqual(requested, []);

  // Interactive mode prompts for the redirected origin; denial blocks injection with permission_denied.
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, { ...harness.opts, headless: false }),
    err => err?.code === "permission_denied",
  );
  assert.equal(injected, 0);
  assert.deepEqual(requested, [{ origins: ["https://target.example/*"] }]);

  // Interactive grant permits extraction on the redirected origin.
  harness.permissions.request = async query => {
    requested.push(query);
    for (const origin of query.origins) granted.add(origin);
    return true;
  };
  const ok = await runWebPageCollector({ url: PUBLIC, waitMs: 0 }, { ...harness.opts, headless: false });
  assert.equal(ok.ok, true);
  assert.equal(injected, 1);
  assert.equal(ok.finalUrl, redirected);
});

test("fails closed when live tab URL disappears, navigates during async grant, or mismatches in extractPageSnapshot", async t => {
  // 1) Missing live URL fails closed without falling back to stale URL or injecting.
  const missingUrl = collectorDeps(t);
  let reads = 0;
  let injected = 0;
  missingUrl.tabs.get = async id => {
    reads += 1;
    return reads === 1 ? { id, status: "complete", url: PUBLIC } : { id, status: "complete" };
  };
  missingUrl.scripting.executeScript = async () => {
    injected += 1;
    return [{ result: { title: "stale", finalUrl: PUBLIC, data: "leak" } }];
  };
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, missingUrl.opts),
    err => err?.code === "missing_permission",
  );
  assert.equal(injected, 0);

  // 2) Tab navigating to a third origin during async permissions.request is blocked before executeScript.
  const midAuth = collectorDeps(t);
  let currentUrl = "https://target.example/page";
  let midInjected = 0;
  const granted = new Set(["https://example.com/*"]);
  midAuth.permissions.contains = async query => query.origins.every(origin => granted.has(origin));
  midAuth.permissions.request = async query => {
    for (const origin of query.origins) granted.add(origin);
    currentUrl = "https://evil-third.example/hijack";
    return true;
  };
  midAuth.tabs.get = async id => ({ id, status: "complete", url: currentUrl, documentId: "doc-live-1" });
  midAuth.scripting.executeScript = async () => {
    midInjected += 1;
    return [{ result: { title: "hijack", finalUrl: currentUrl, data: "leak" } }];
  };
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, { ...midAuth.opts, headless: false }),
    err => err?.code === "redirect_changed",
  );
  assert.equal(midInjected, 0);

  // 3) Real Chrome MV3 webNavigation.getFrame supplies documentId; expectedOrigin + expectedUrl are passed to executeScript.
  const docBound = collectorDeps(t);
  docBound.tabs.get = async id => ({ id, status: "complete", url: PUBLIC });
  let capturedCall = null;
  docBound.scripting.executeScript = async call => {
    capturedCall = call;
    return [{ result: { originMismatch: true, finalUrl: "https://other.example/x", title: "", data: "", truncated: false } }];
  };
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, {
      ...docBound.opts,
      webNavigation: {
        async getFrame({ tabId, frameId }) {
          assert.equal(tabId, 41);
          assert.equal(frameId, 0);
          return { url: PUBLIC, documentId: "doc-exact-42" };
        },
      },
    }),
    err => err?.code === "redirect_changed",
  );
  assert.deepEqual(capturedCall.target, { tabId: 41, documentIds: ["doc-exact-42"] });
  assert.equal(capturedCall.args[0].expectedOrigin, "https://example.com");
  assert.equal(capturedCall.args[0].expectedUrl, PUBLIC);

  // 4) Production { tabId } target without webNavigation still aborts same-origin path swap BEFORE touching DOM.
  const sameOriginSwap = collectorDeps(t);
  sameOriginSwap.tabs.get = async id => ({ id, status: "complete", url: PUBLIC });
  let swapCall = null;
  sameOriginSwap.scripting.executeScript = async call => {
    swapCall = call;
    return [{ result: { urlMismatch: true, finalUrl: "https://example.com/private/secret", title: "", data: "", truncated: false } }];
  };
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, sameOriginSwap.opts),
    err => err?.code === "redirect_changed",
  );
  assert.deepEqual(swapCall.target, { tabId: 41 });
  assert.equal(swapCall.args[0].expectedUrl, PUBLIC);

  // 5) extractPageSnapshot checks expectedOrigin and expectedUrl BEFORE reading any DOM properties.
  for (const [label, actualUrl, spec, expectedFlag] of [
    ["cross-origin swap", "https://other.example/secret", { expectedOrigin: "https://example.com", expectedUrl: PUBLIC }, "originMismatch"],
    ["same-origin path swap", "https://example.com/private/secret", { expectedOrigin: "https://example.com", expectedUrl: PUBLIC }, "urlMismatch"],
  ]) {
    const dom = new JSDOM("<!doctype html><title>Secret</title><body><p>sensitive</p></body>", { url: actualUrl });
    const prev = { document: globalThis.document, location: globalThis.location };
    let domRead = false;
    globalThis.document = new Proxy(dom.window.document, {
      get() {
        domRead = true;
        throw new Error(`DOM must not be read on ${label}`);
      },
    });
    globalThis.location = dom.window.location;
    try {
      const res = extractPageSnapshot({ extractMode: "text", maxChars: 100, ...spec });
      assert.equal(res[expectedFlag], true, label);
      assert.equal(domRead, false, `${label} must abort before DOM access`);
      assert.equal(res.data, "");
      assert.equal(res.title, "");
    } finally {
      globalThis.document = prev.document;
      globalThis.location = prev.location;
      dom.window.close();
    }
  }

  // Forward system clock step without navigation must NEVER falsely reject a settled page.
  {
    const dom = new JSDOM("<!doctype html><title>Settled</title><body><p>valid text</p></body>", { url: PUBLIC });
    const prev = {
      document: globalThis.document,
      location: globalThis.location,
      dateNow: Date.now,
    };
    globalThis.document = dom.window.document;
    globalThis.location = dom.window.location;
    Date.now = () => prev.dateNow() + 3_600_000;
    try {
      const okRes = extractPageSnapshot({
        extractMode: "text",
        maxChars: 100,
        expectedOrigin: "https://example.com",
        expectedUrl: PUBLIC,
      });
      assert.equal(okRes.originMismatch, undefined);
      assert.equal(okRes.urlMismatch, undefined);
      assert.equal(okRes.data, "valid text");
    } finally {
      Date.now = prev.dateNow;
      globalThis.document = prev.document;
      globalThis.location = prev.location;
      dom.window.close();
    }
  }

  // 6) Interactive mode without permissions.contains fails closed even when request() would return true.
  const noContains = collectorDeps(t);
  let opened = 0;
  let requestedWithoutContains = 0;
  noContains.tabs.create = async () => {
    opened += 1;
    return { id: 99, status: "complete", url: PUBLIC };
  };
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, {
      ...noContains.opts,
      headless: false,
      permissions: { async request() { requestedWithoutContains += 1; return true; } },
    }),
    err => err?.code === "missing_permission",
  );
  assert.equal(opened, 0);
  assert.equal(requestedWithoutContains, 0);

  // 7) When tab is reloading (status:"loading" or pendingUrl) right before injection, abort BEFORE executeScript.
  for (const [label, tabPatch] of [
    ["reloading status", { status: "loading", url: PUBLIC }],
    ["pendingUrl navigation", { status: "complete", url: PUBLIC, pendingUrl: PUBLIC }],
  ]) {
    const reloading = collectorDeps(t);
    let readsCount = 0;
    let reloadInjected = 0;
    reloading.tabs.get = async id => {
      readsCount += 1;
      return readsCount === 1 ? { id, status: "complete", url: PUBLIC } : { id, ...tabPatch };
    };
    reloading.scripting.executeScript = async () => {
      reloadInjected += 1;
      return [{ result: { title: "leak", finalUrl: PUBLIC, data: "leak" } }];
    };
    await assert.rejects(
      () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, reloading.opts),
      err => err?.code === "redirect_changed",
      label,
    );
    assert.equal(reloadInjected, 0, `${label} must abort before executeScript`);
  }

  // 8) Cancellation during webNavigation.getFrame aborts BEFORE scripting.executeScript runs.
  const abortedDuringFrame = collectorDeps(t);
  const ctrl = new AbortController();
  let abortedInjected = 0;
  abortedDuringFrame.scripting.executeScript = async () => {
    abortedInjected += 1;
    return [{ result: { title: "should-not-run", finalUrl: PUBLIC, data: "leak" } }];
  };
  await assert.rejects(
    () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, {
      ...abortedDuringFrame.opts,
      signal: ctrl.signal,
      webNavigation: {
        async getFrame() {
          ctrl.abort();
          return { url: PUBLIC, documentId: "doc-aborted" };
        },
      },
    }),
    err => err?.code === "aborted",
  );
  assert.equal(abortedInjected, 0);

  // 9) When webNavigation.getFrame IS available, missing/empty/error/throwing documentId fails closed BEFORE executeScript (never falls back to tabId).
  for (const [label, getFrameImpl] of [
    ["null frame", async () => null],
    ["missing documentId", async () => ({ url: PUBLIC })],
    ["errorOccurred frame", async () => ({ url: PUBLIC, documentId: "doc-err", errorOccurred: true })],
    ["getFrame throws", async () => { throw new Error("frame lookup failed"); }],
    ["frame URL mismatch", async () => ({ url: "https://example.com/private/replaced", documentId: "doc-other" })],
  ]) {
    const strictNav = collectorDeps(t);
    let strictInjected = 0;
    strictNav.scripting.executeScript = async () => {
      strictInjected += 1;
      return [{ result: { title: "leak", finalUrl: PUBLIC, data: "leak" } }];
    };
    await assert.rejects(
      () => runWebPageCollector({ url: PUBLIC, waitMs: 0 }, {
        ...strictNav.opts,
        webNavigation: { getFrame: getFrameImpl },
      }),
      err => err?.code === "redirect_changed",
      label,
    );
    assert.equal(strictInjected, 0, `${label} must fail closed without touching DOM`);
  }
});
