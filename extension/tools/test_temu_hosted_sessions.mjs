import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { hostedListUrl, hostedSession, inspectHostedSellerPage, verifyHostedSessions } from "../flows/temu/hosted/sessions.js";
import { hostedSettings } from "../flows/temu/hosted/flow.js";

const shopeeList = "https://seller.shopee.cn/portal/product/mtsku/list?cnsc_shop_id=1901697826";

function browser(pages = [], inspect = () => ({ status: "ready", name: "店铺甲" })) {
  const tabs = new Map(pages.map(tab => [tab.id, { windowId: 2, status: "complete", ...tab }]));
  let next = 100;
  const visits = [];
  const closes = [];
  const api = {
    tabs: {
      query: async () => [...tabs.values()],
      get: async id => { if (!tabs.has(id)) throw Error("No tab"); return { ...tabs.get(id) }; },
      async create(args) {
        const tab = { id: next++, windowId: 2, status: "complete", ...args };
        tabs.set(tab.id, tab);
        visits.push(args);
        return tab;
      },
      async update(id, args) { const tab = Object.assign(tabs.get(id), args); return tab; },
      async remove(id) { closes.push(id); tabs.delete(id); },
    },
    scripting: { async executeScript({ target: { tabId } }) { return [{ result: await inspect(tabs.get(tabId), tabs) }]; } },
  };
  return { api, tabs, closes, visits };
}

test("opens the full shop-specific URL and releases self-created tabs before the next check", async () => {
  const { api, tabs, closes, visits } = browser([{ id: 20, url: shopeeList.replace("1901697826", "11111111") }]);
  const settings = hostedSettings({ root: "/tmp/demo" });
  assert.equal(settings.shopId, "1901697826");
  const account = await verifyHostedSessions(settings, { chromeApi: api });
  assert.equal(account.shopee.id, "1901697826");
  assert.deepEqual(visits.map(tab => tab.url), [hostedListUrl("temu"), shopeeList]);
  assert.ok(visits.every(tab => tab.active === false));
  assert.equal(tabs.size, 1);
  assert.equal(closes.length, 2);
});

test("reuses an existing authenticated source and never closes it", async () => {
  const { api, visits, closes } = browser([{ id: 6, url: shopeeList }]);
  const session = await hostedSession("shopee", { chromeApi: api, keep: true });
  assert.equal(session.tab.id, 6);
  await session.release();
  assert.deepEqual(closes, []);
  assert.deepEqual(visits, []);
});

test("distinguishes loading, login and an authenticated store with an empty inventory", () => {
  function probe(html, platform) {
    const dom = new JSDOM(html, { runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.getClientRects = () => [{}];
    Object.defineProperty(dom.window.document, "readyState", { value: "complete" });
    try { return dom.window.eval(`(${inspectHostedSellerPage})(${JSON.stringify(platform)})`); }
    finally { dom.window.close(); }
  }
  assert.equal(probe("<main>加载中…</main>", "shopee").status, "loading");
  for (const temporary of ["-", "—", "…", "加载中…", "Loading..."]) {
    const view = probe(`<span class="mallName">${temporary}</span><main>商品列表 商品名称</main>`, "temu");
    assert.equal(view.status, "ready");
    assert.equal(view.name, "");
  }
  assert.equal(probe("<input type=password><button>登录</button>", "temu").status, "login");
  assert.equal(probe("<header class=header>A:main</header><main>全球商品 商品名称 暂无商品</main>", "shopee").name, "A:main");
  assert.equal(probe('<div class="account-info_mallInfo__test">新店甲</div><main>商品列表 商品名称 暂无数据</main>', "temu").name, "新店甲");
});

test("keeps a real sign-in page for the operator and resumes it without spawning another tab", async () => {
  const { api, visits, tabs, closes } = browser();
  const create = api.tabs.create;
  api.tabs.create = async args => { const tab = await create(args); tab.url = "https://seller.shopee.cn/account/signin"; return tab; };
  let login;
  await assert.rejects(hostedSession("shopee", { chromeApi: api }), error => {
    login = error.login; return error.code === "hosted-login" && login?.platform === "shopee";
  });
  assert.equal(tabs.size, 1);
  tabs.get(login.tabId).url = "https://seller.shopee.cn/portal/";
  const account = await verifyHostedSessions({}, { chromeApi: api, previous: login }, ["shopee"]);
  assert.equal(account.shopee.id, "1901697826");
  assert.equal(visits.length, 1);
  assert.deepEqual(closes, [login.tabId]);
});

test("a temporarily empty document cannot be classified as signed out", async () => {
  const { api, closes } = browser([], () => ({ status: "loading" }));
  await assert.rejects(hostedSession("shopee", { chromeApi: api, timeout: 0, keep: true }),
    error => error.code !== "hosted-login" && error.message.includes("尚未就绪"));
  assert.equal(closes.length, 1);
});

test("restores a paused one-shot exactly once when its login tab returns, with no listing side effects", async t => {
  const { handleHostedMessage, onHostedTabUpdated, onHostedAlarm } = await import("../flows/temu/hosted/runtime.js");
  const { hostedStateKey, hostedConfigKey } = await import("../flows/temu/hosted/flow.js");
  let signedIn = false;
  const { api } = browser([{ id: 4, url: hostedListUrl("temu") }, { id: 5, url: shopeeList }], tab =>
    tab.id !== 5 || signedIn ? { status: "ready", name: "店铺甲" } : { status: "login" });
  let configReadsAfterLogin = 0;
  const states = [];
  const storage = {};
  const alarms = new Map();
  api.alarms = {
    async create(key, options) { alarms.set(key, options); }, async clear(key) { return alarms.delete(key); },
    async get(key) { return alarms.get(key); },
  };
  api.storage = { local: {
    async get(keys) {
      // End the resumed run before any model, native filesystem or listing call.
      if (signedIn && (keys?.includes?.("pagelens.settings") || typeof keys === "object" && !Array.isArray(keys))) {
        configReadsAfterLogin++; throw Error("stop after shop verification");
      }
      return { ...storage };
    },
    async set(entries) {
      Object.assign(storage, structuredClone(entries));
      if (entries[hostedStateKey]) states.push(structuredClone(entries[hostedStateKey]));
    },
  } };
  const previous = globalThis.chrome;
  globalThis.chrome = api;
  t.after(() => { if (previous) globalThis.chrome = previous; else delete globalThis.chrome; });
  const until = async test => {
    const deadline = Date.now() + 2500;
    while (!test()) {
      assert.ok(Date.now() < deadline, "timed out waiting for hosted state");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  };
  await handleHostedMessage({ type: "pl.hosted.run", config: { root: "/tmp/x", approved: true, dataSource: "demo" } });
  await until(() => storage[hostedStateKey]?.status === "waiting-login" && alarms.has("pagelens.temuHosted.login"));
  assert.equal(storage[hostedConfigKey].enabled, false);
  assert.equal(storage[hostedStateKey].login.tabId, 5);
  signedIn = true;
  onHostedTabUpdated(4, { status: "complete" }, { url: hostedListUrl("temu") });
  onHostedTabUpdated(5, { status: "complete" }, { url: shopeeList });
  onHostedAlarm({ name: "pagelens.temuHosted.login" });
  onHostedTabUpdated(5, { status: "complete" }, { url: shopeeList });
  await until(() => storage[hostedStateKey]?.status === "failed");
  assert.deepEqual(storage[hostedStateKey].shops.shopee, { name: "店铺甲", id: "1901697826" });
  assert.equal(new Set(states.map(state => state.id)).size, 2);
  assert.ok(configReadsAfterLogin <= 1);
  assert.equal(alarms.has("pagelens.temuHosted.login"), false);
});

test("waits briefly for the seller identity on a freshly loaded list, then permits a nameless ready account", async () => {
  let probes = 0;
  const fresh = browser([], () => ({ status: "ready", name: ++probes === 2 ? "ZHIYOU ONE" : "" }));
  assert.equal((await hostedSession("temu", { chromeApi: fresh.api, timeout: 1500 })).name, "ZHIYOU ONE");
  assert.equal(probes, 2);
  const missing = browser([], () => ({ status: "ready", name: "" }));
  assert.equal((await hostedSession("temu", { chromeApi: missing.api, timeout: 30 })).name, "当前登录的 Temu 店铺");
  assert.equal(missing.closes.length, 1);
});

test("Temu waits through long navigation and independently hydrated seller name", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const { api, closes } = browser([], () => {
    t.mock.timers.tick(23_000);
    return { status: "ready", name: Date.now() > 60_000 ? "Shop A" : "" };
  });
  let reads = 0;
  const get = api.tabs.get;
  api.tabs.get = async id => {
    const tab = await get(id);
    if (!reads++) {
      t.mock.timers.tick(35_000);
      return { ...tab, pendingUrl: tab.url, status: "loading" };
    }
    return tab;
  };
  const result = await hostedSession("temu", { chromeApi: api });
  assert.equal(result.name, "Shop A");
  assert.equal(closes.length, 1);
});
