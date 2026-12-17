import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { bindShopeeMarketingPanel } from "../flows/shopee/marketing-panel.js";
import { bindXiaohongshuLeadPanel } from "../flows/xiaohongshu/panel.js";
import { shortcutsForPage } from "../flows/workflow-context.js";
import { workflowPlatforms } from "../flows/catalog.js";
import { resetRemoteCatalogSnapshot, setActiveRemoteCatalogSnapshot } from "../flows/catalog-gate.js";
import { bindWorkflowCatalog } from "../sidepanel/workflow-catalog.js";
import { bindWorkflowShortcuts, renderWorkflowShortcuts } from "../sidepanel/workflow-shortcuts.js";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

const html = await readFile(new URL("../sidepanel/index.html", import.meta.url), "utf8");
const storageKey = "pagelens.workflowPlatformId";

function mountCatalog(t) {
  const { window } = new JSDOM(html, { url: "https://fixture.invalid/" });
  const { document } = window;
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  const oldChrome = globalThis.chrome;
  t.after(() => {
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
    globalThis.chrome = oldChrome;
    window.close();
  });
  globalThis.document = document;
  globalThis.window = window;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  return { window, document, byId: id => document.getElementById(id) };
}

const selected = document => [...document.querySelectorAll("#workflow-platform button[aria-pressed=true]")].map(button => button.dataset.platform);

test("selects a platform and opens the requested workflow without running it", async t => {
  const { window, document, byId } = mountCatalog(t);
  const shopId = 42;
  const origin = "https://seller.shopee.cn";
  const tab = { id: 7, url: origin + "/portal/marketing?cnsc_shop_id=" + shopId };
  const listener = { addListener() {} };
  globalThis.chrome = {
    tabs: { query: async () => [tab], onActivated: listener, onUpdated: listener },
    runtime: { onMessage: listener },
  };
  let openCatalog;
  const onBack = () => openCatalog();
  const openMarketing = bindShopeeMarketingPanel({ getTargetTab: async () => tab, onBack });
  let selectedSkill;
  let listingOpened = false;
  let sheinListingOpened = false;
  let capturePlatform;
  let openLibrary = false;
  let temuFlow;
  let tiktokFlow;
  let dailyOpened = false;
  const openProductListing = () => { listingOpened = true; return true; };
  const openSheinListing = (feature, platform) => {
    assert.equal(feature.id, "shein-product-listing");
    assert.equal(platform, "shein");
    sheinListingOpened = true;
    return true;
  };
  const openTiktokDraft = feature => { selectedSkill = feature; return true; };
  const openProductCapture = (feature, platform) => {
    assert.equal(feature.id, "product-capture");
    capturePlatform = platform;
    return true;
  };
  const openProductLibrary = () => { openLibrary = true; };
  openCatalog = bindWorkflowCatalog({
    openProductListing, openSheinListing, openMarketing, openTiktokDraft, openProductCapture, openProductLibrary,
    openTemuListing: feature => (temuFlow = feature.id, true),
    openTemuPod: (feature, platform) => {
      assert.equal(platform, "temu");
      temuFlow = feature.id;
      return true;
    },
    openTemuHosted: (feature, platform) => {
      assert.equal(platform, "temu");
      temuFlow = feature.id;
      return true;
    },
    openDailyOperations: () => { dailyOpened = true; },
    openTemuOperations: ({ mode }) => (temuFlow = mode, true),
    openTiktokOperations: ({ mode }) => (tiktokFlow = mode, true),
  });

  const picker = byId("workflow-platform");
  const choosePlatform = id => picker.querySelector(`button[data-platform="${id}"]`).click();
  const choices = () => [...document.querySelectorAll("#workflow-feature-list button")];
  const launch = async id => {
    document.querySelector(`#workflow-feature-list button[data-workflow="${id}"]`).click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(byId("workflow-catalog-dialog").open, false);
  };
  byId("btn-ptc-flow").click();
  assert.equal(byId("workflow-catalog-dialog").open, true);
  assert.equal(document.querySelector(".workflow-feature-version"), null);
  assert.equal(document.querySelector(".workflow-feature-upgrade"), null);
  assert.equal(byId("workflow-catalog-status").textContent, "");
  assert.deepEqual([...picker.querySelectorAll("button")].map(button => button.dataset.platform), [
    "shopee", "temu", "shein", "amazon", "tiktok-shop", "zhfulfill", "xiaohongshu", "general",
  ]);
  assert.deepEqual(selected(document), ["shopee"]);
  choosePlatform("temu");
  assert.deepEqual(selected(document), ["temu"]);
  assert.deepEqual(choices().map(item => item.dataset.workflow), [
    "temu-pod", "temu-hosted", "temu-product-listing", "temu-product-data", "temu-campaign-data", "temu-campaign-draft",
    "temu-marketing-data", "temu-order-data", "temu-finance-data", "product-capture",
  ]);
  assert.equal(byId("workflow-feature-empty").hidden, true);
  assert.equal(window.localStorage.getItem(storageKey), "temu");
  byId("workflow-catalog-close").click();
  byId("btn-ptc-flow").click();
  assert.deepEqual(selected(document), ["temu"]);
  for (const id of ["temu-pod", "temu-hosted", "temu-product-listing", "temu-campaign-draft", "temu-finance-data"]) {
    await launch(id);
    assert.equal(temuFlow, id);
    openCatalog();
  }
  for (const platform of ["temu", "amazon", "zhfulfill"]) {
    choosePlatform(platform);
    assert.ok(choices().some(item => item.dataset.workflow === "product-capture"));
    await launch("product-capture");
    assert.equal(capturePlatform, platform);
    openCatalog();
  }
  byId("workflow-catalog-library").click();
  assert.equal(byId("workflow-catalog-dialog").open, false);
  assert.equal(openLibrary, true);
  openCatalog();
  byId("workflow-catalog-daily").click();
  assert.equal(byId("workflow-catalog-dialog").open, false);
  assert.equal(dailyOpened, true);
  openCatalog();
  choosePlatform("shein");
  assert.equal(picker.querySelector('[data-platform="shein"] img').getAttribute("src"), "../flows/icons/shein.png");
  assert.deepEqual(choices().map(item => item.dataset.workflow), ["shein-product-listing"]);
  await launch("shein-product-listing");
  assert.equal(sheinListingOpened, true);
  openCatalog();
  choosePlatform("shopee");
  assert.deepEqual(choices().map(item => item.dataset.workflow), [
    "product-listing", "campaign-data", "campaign-draft", "voucher-data", "voucher-draft",
  ]);

  await launch("product-listing");
  assert.ok(listingOpened);
  openCatalog();

  for (const [id, title, readVisible] of [
    ["campaign-data", "活动数据", true],
    ["campaign-draft", "填写活动表单", false],
    ["voucher-data", "优惠券数据", true],
    ["voucher-draft", "填写优惠券表单", false],
  ]) {
    await launch(id);
    assert.equal(byId("shopee-marketing-dialog").open, true);
    assert.equal(byId("shopee-marketing-title").textContent, title);
    assert.equal(byId("shopee-marketing-read").hidden, !readVisible);
    assert.equal(byId("shopee-marketing-inspect").hidden, readVisible);
    assert.equal(byId("shopee-marketing-report").hidden, true);
    assert.equal(byId("shopee-marketing-preview").hidden, true);
    byId("shopee-marketing-back").click();
    assert.equal(byId("workflow-catalog-dialog").open, true);
  }
  choosePlatform("tiktok-shop");
  assert.deepEqual(choices().map(item => item.dataset.workflow), [
    "tiktok-mx-draft", "tiktok-product-data", "tiktok-campaign-data",
    "tiktok-marketing-data", "tiktok-order-data", "tiktok-finance-data",
  ]);
  await launch("tiktok-mx-draft");
  assert.equal(selectedSkill.skillName, "TikTok 墨西哥商品草稿");
  assert.equal(byId("shopee-marketing-dialog").open, false);
  for (const id of [
    "tiktok-product-data", "tiktok-campaign-data", "tiktok-marketing-data",
    "tiktok-order-data", "tiktok-finance-data",
  ]) {
    openCatalog();
    await launch(id);
    assert.equal(tiktokFlow, id);
  }
});

test("shows the SHEIN listing shortcut only on the HTTPS seller site", () => {
  const context = shortcutsForPage("https://sellerhub.shein.com/#/spmp/commdities/list");
  assert.equal(context.page?.surface, "seller");
  assert.deepEqual(context.features.map(feature => feature.id), ["shein-product-listing"]);
  for (const url of ["http://sellerhub.shein.com/", "https://sellerhub.shein.com:444/", "https://sellerhub.shein.com.example.org/", "https://www.shein.com/"]) {
    assert.equal(shortcutsForPage(url).features.length, 0, url);
  }
});

function assertReadOnlyXhsDescription(description) {
  assert.match(description, /CRM/);
  assert.match(description, /AI/);
  assert.match(description, /采集/);
  for (const banned of ["防封频控", "发送开关", "私信", "触达"]) {
    assert.equal(description.includes(banned), false, banned);
  }
}

test("identifies the HTTPS Xiaohongshu community and rejects other origins and credentials", () => {
  const catalogFeature = workflowPlatforms.find(platform => platform.id === "xiaohongshu")
    ?.features.find(feature => feature.id === "xhs-lead-discovery");
  assertReadOnlyXhsDescription(catalogFeature.description);
  for (const url of ["https://www.xiaohongshu.com/", "https://xiaohongshu.com/explore", "https://www.xiaohongshu.com:443/"]) {
    const { page, platform, features } = shortcutsForPage(url);
    assert.deepEqual(page, { platform: "xiaohongshu", surface: "community" }, url);
    assert.equal(platform.name, "小红书");
    assert.deepEqual(features.map(feature => feature.id), ["xhs-lead-discovery"], url);
    assertReadOnlyXhsDescription(features[0].description);
  }
  for (const url of [
    "http://www.xiaohongshu.com/", "http://xiaohongshu.com/", "https://www.xiaohongshu.com:444/",
    "https://user:pass@www.xiaohongshu.com/", "https://www.xiaohongshu.com.example.org/",
    "https://m.xiaohongshu.com/", "https://creator.xiaohongshu.com/",
  ]) {
    assert.equal(shortcutsForPage(url).page, null, url);
    assert.equal(shortcutsForPage(url).features.length, 0, url);
  }
});

test("opens the Xiaohongshu panel from the catalog and the community shortcut", async t => {
  const { document, byId } = mountCatalog(t);
  const tab = { id: 7, url: "https://www.xiaohongshu.com/" };
  const getTargetTab = async () => tab;
  const openXiaohongshuLeadDiscovery = bindXiaohongshuLeadPanel({
    getTargetTab, loadReport: async () => null,
    onBack: () => openCatalog(),
  });
  const handlers = { openXiaohongshuLeadDiscovery };
  const openCatalog = bindWorkflowCatalog(handlers);
  bindWorkflowShortcuts({ getTargetTab, handlers, findReference: async () => null });
  openCatalog();
  const platform = document.querySelector('#workflow-platform [data-platform="xiaohongshu"]');
  assert.equal(platform.querySelector("img").getAttribute("src"), "../flows/icons/xiaohongshu.png");
  platform.click();
  const featureButton = document.querySelector('#workflow-feature-list [data-workflow="xhs-lead-discovery"]');
  assertReadOnlyXhsDescription(featureButton.querySelector("span").textContent);
  featureButton.click();
  await t.waitFor(() => assert.equal(byId("xhs-lead-dialog")?.open, true));
  assert.equal(byId("workflow-catalog-dialog").open, false);
  assert.equal(byId("xhs-open-model-settings").textContent.trim(), "配置模型");
  byId("xhs-back").click();
  assert.equal(byId("xhs-lead-dialog").open, false);
  assert.equal(byId("workflow-catalog-dialog").open, true);
  assert.deepEqual(selected(document), ["xiaohongshu"]);
  byId("workflow-catalog-close").click();

  renderWorkflowShortcuts(tab, { skipHubLookup: true });
  assert.equal(byId("workflow-shortcut-site").title, "小红书 社区内容");
  document.querySelector('#workflow-shortcuts [data-workflow="xhs-lead-discovery"]').click();
  await t.waitFor(() => assert.equal(byId("xhs-lead-dialog").open, true));
  assert.equal(byId("workflow-catalog-dialog").open, false);
});

test("remote decisions show version badges and a sync line without changing local titles", { concurrency: false }, t => {
  const { document, byId } = mountCatalog(t);
  setActiveRemoteCatalogSnapshot({
    mode: "remote",
    flows: [
      { flowId: "product-listing", decision: "allow", version: "1.2.3" },
      { flowId: "campaign-data", decision: "deny_shell_too_old", version: "1.0.0" },
      { flowId: "campaign-draft", decision: "deny_entitlement", version: "9.9.9" },
    ],
  });
  t.after(() => resetRemoteCatalogSnapshot());
  bindWorkflowCatalog({
    openProductListing: () => true,
    openMarketing: () => true,
  });
  byId("btn-ptc-flow").click();
  const listing = document.querySelector('[data-workflow="product-listing"]');
  assert.equal(listing.querySelector("strong").textContent, "商品上架");
  assert.equal(listing.querySelector(".workflow-feature-version").textContent, "v1.2.3");
  assert.equal(listing.querySelector(".workflow-feature-upgrade"), null);
  const campaign = document.querySelector('[data-workflow="campaign-data"]');
  assert.equal(campaign.querySelector(".workflow-feature-version").textContent, "v1.0.0");
  assert.equal(campaign.querySelector(".workflow-feature-upgrade").textContent, "需升级壳");
  assert.equal(document.querySelector('[data-workflow="campaign-draft"]'), null);
  assert.equal(byId("workflow-catalog-status").textContent, "已同步 ai-agent-node · 2 个工作流");
  assert.equal(document.querySelectorAll(".workflow-feature-version").length, 2);
});

test("restores a saved platform when the sidebar starts", t => {
  const { document, window, byId } = mountCatalog(t);
  window.localStorage.setItem(storageKey, "tiktok-shop");
  bindWorkflowCatalog({});
  byId("btn-ptc-flow").click();
  assert.deepEqual(selected(document), ["tiktok-shop"]);
  assert.ok(document.querySelector('[data-workflow="tiktok-mx-draft"]'));
});

test("defaults to the first platform when the saved platform was removed", t => {
  const { document, window, byId } = mountCatalog(t);
  window.localStorage.setItem(storageKey, "taobao");
  bindWorkflowCatalog({});
  byId("btn-ptc-flow").click();
  assert.deepEqual(selected(document), ["shopee"]);
  assert.ok(document.querySelector('[data-workflow="product-listing"]'));
});
