import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { workflowPlatforms } from "../flows/catalog.js";
import {
  CATALOG_GATE_MESSAGES,
  KNOWN_WORKFLOW_IDS,
  filterShortcutFeatures,
  getActiveRemoteCatalogSnapshot,
  resetRemoteCatalogSnapshot,
  resolveCatalogPlatforms,
  setActiveRemoteCatalogSnapshot,
} from "../flows/catalog-gate.js";
import { bindWorkflowCatalog, launchWorkflowFeature } from "../sidepanel/workflow-catalog.js";
import { bindWorkflowShortcuts, renderWorkflowShortcuts } from "../sidepanel/workflow-shortcuts.js";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const html = await readFile(new URL("../sidepanel/index.html", import.meta.url), "utf8");

function mount(t) {
  resetRemoteCatalogSnapshot();
  const { window } = new JSDOM(html, { url: "https://fixture.invalid/" });
  const { document } = window;
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  const oldChrome = globalThis.chrome;
  t.after(() => {
    resetRemoteCatalogSnapshot();
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
    globalThis.chrome = oldChrome;
    window.close();
  });
  globalThis.document = document;
  globalThis.window = window;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  return { document, byId: id => document.getElementById(id) };
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

test("known workflow ids include packaged features and daily operations", () => {
  assert.equal(KNOWN_WORKFLOW_IDS.has("daily-operations"), true);
  assert.equal(KNOWN_WORKFLOW_IDS.has("xhs-lead-discovery"), true);
  assert.equal(KNOWN_WORKFLOW_IDS.has("campaign-data"), true);
  assert.equal(KNOWN_WORKFLOW_IDS.has("temu-finance-data"), true);
  for (const id of [
    "tiktok-product-data",
    "tiktok-campaign-data",
    "tiktok-marketing-data",
    "tiktok-order-data",
    "tiktok-finance-data",
  ]) {
    assert.equal(KNOWN_WORKFLOW_IDS.has(id), true, id);
  }
  assert.equal(KNOWN_WORKFLOW_IDS.has("not-a-workflow"), false);
});

test("no remote snapshot leaves the static catalog and shortcuts unchanged", () => {
  resetRemoteCatalogSnapshot();
  assert.equal(getActiveRemoteCatalogSnapshot(), null);
  assert.equal(resolveCatalogPlatforms(workflowPlatforms, null), workflowPlatforms);
  assert.equal(resolveCatalogPlatforms(workflowPlatforms, { mode: "local", flows: [] }), workflowPlatforms);
  const features = [{ id: "campaign-data", name: "活动数据" }];
  assert.equal(filterShortcutFeatures(features, null), features);
  assert.equal(filterShortcutFeatures(features, { mode: "local" }), features);
});

test("remote snapshot keeps only allow and shell-upgrade workflows", () => {
  const before = JSON.stringify(workflowPlatforms);
  const snapshot = {
    mode: "remote",
    flows: [
      { flowId: "not-a-workflow", decision: "allow", title: "不应出现" },
      { flowId: "xhs-lead-discovery", decision: "allow", title: "线索只读", description: "仅摘录公开笔记。", version: "1.4.2", paramsCap: { tier: "conservative" } },
      { flowId: "campaign-data", decision: "deny_entitlement" },
      { flowId: "voucher-data", decision: "deny_flow_disabled" },
      { flowId: "temu-pod", decision: "none" },
      { flowId: "temu-hosted", decision: "deny_shell_too_new" },
      { flow_id: "shein-product-listing", decision: "deny_shell_too_old", version: "2.0.0" },
      { flowId: "product-capture", decision: "allow", release: { version: "0.9.1" }, params_cap: { images: 3 } },
    ],
  };
  const platforms = resolveCatalogPlatforms(workflowPlatforms, snapshot);
  assert.deepEqual(platforms.map(item => item.id), ["temu", "shein", "amazon", "zhfulfill", "xiaohongshu"]);
  assert.equal(platforms.some(item => item.id === "shopee"), false);
  assert.equal(platforms.some(item => item.id === "tiktok-shop"), false);
  const xhs = platforms.find(item => item.id === "xiaohongshu").features[0];
  assert.equal(xhs.name, "线索只读");
  assert.equal(xhs.description, "仅摘录公开笔记。");
  assert.equal(xhs.upgradeRequired, false);
  assert.deepEqual(xhs._remoteDecision, {
    decision: "allow",
    version: "1.4.2",
    paramsCap: { tier: "conservative" },
    upgradeRequired: false,
  });
  const shein = platforms.find(item => item.id === "shein").features[0];
  assert.equal(shein.id, "shein-product-listing");
  assert.equal(shein.name, "商品上架");
  assert.equal(shein.upgradeRequired, true);
  assert.equal(shein._remoteDecision.decision, "deny_shell_too_old");
  assert.equal(shein._remoteDecision.version, "2.0.0");
  const captureIds = platforms.filter(item => item.features.some(feature => feature.id === "product-capture")).map(item => item.id);
  assert.deepEqual(captureIds, ["temu", "amazon", "zhfulfill"]);
  assert.equal(platforms.find(item => item.id === "amazon").features[0]._remoteDecision.version, "0.9.1");
  assert.deepEqual(platforms.find(item => item.id === "amazon").features[0]._remoteDecision.paramsCap, { images: 3 });
  assert.equal(JSON.stringify(workflowPlatforms), before);

  const shortcuts = filterShortcutFeatures([
    { id: "xhs-lead-discovery", name: "热点话题获客" },
    { id: "campaign-data", name: "活动数据" },
    { id: "not-a-workflow", name: "伪造" },
    { id: "daily-operations", name: "每日运营数据" },
  ], snapshot);
  assert.deepEqual(shortcuts.map(item => item.id), ["xhs-lead-discovery"]);
  assert.equal(shortcuts[0].name, "线索只读");
  const corrected = resolveCatalogPlatforms(workflowPlatforms, {
    mode: "remote",
    flows: [
      { flowId: "shein-product-listing", decision: "deny_shell_too_old" },
      { flowId: "shein-product-listing", decision: "deny_entitlement" },
    ],
  });
  assert.deepEqual(corrected, []);
});

test("launch rejects unknown ids and remote denials without calling a generic handler", async () => {
  resetRemoteCatalogSnapshot();
  let marketing = 0;
  let temu = 0;
  let tiktok = 0;
  const handlers = {
    openMarketing: () => { marketing += 1; return true; },
    openTemuOperations: () => { temu += 1; return true; },
    openTiktokOperations: () => { tiktok += 1; return true; },
    openProductListing: () => true,
    openDailyOperations: () => true,
  };
  await assert.rejects(
    () => launchWorkflowFeature({ id: "not-a-workflow" }, "temu", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.unopenable,
  );
  await assert.rejects(
    () => launchWorkflowFeature({ id: "not-a-workflow" }, "shopee", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.unopenable,
  );
  await assert.rejects(
    () => launchWorkflowFeature({ id: "not-a-workflow" }, "tiktok-shop", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.unopenable,
  );
  assert.equal(marketing, 0);
  assert.equal(temu, 0);
  assert.equal(tiktok, 0);

  let marketingMode;
  await launchWorkflowFeature({ id: "campaign-data" }, "shopee", {
    ...handlers,
    openMarketing: (request) => { marketingMode = request; return true; },
  });
  assert.deepEqual(marketingMode, { mode: "campaign-data", force: true });
  let temuMode;
  await launchWorkflowFeature({ id: "temu-finance-data" }, "temu", {
    ...handlers,
    openTemuOperations: (request) => { temuMode = request; return true; },
  });
  assert.deepEqual(temuMode, { mode: "temu-finance-data" });
  for (const id of [
    "tiktok-product-data",
    "tiktok-campaign-data",
    "tiktok-marketing-data",
    "tiktok-order-data",
    "tiktok-finance-data",
  ]) {
    let tiktokMode;
    await launchWorkflowFeature({ id }, "tiktok-shop", {
      ...handlers,
      openTiktokOperations: (request) => { tiktokMode = request; return true; },
    });
    assert.deepEqual(tiktokMode, { mode: id });
  }
  assert.equal(await launchWorkflowFeature({ id: "daily-operations", pageUrl: "https://example.invalid/" }, "shopee", handlers), true);

  setActiveRemoteCatalogSnapshot({
    mode: "remote",
    flows: [
      { flowId: "campaign-data", decision: "allow", title: "已授权活动" },
      { flowId: "tiktok-product-data", decision: "allow", title: "TikTok 商品数据" },
      { flowId: "tiktok-order-data", decision: "deny_shell_too_old", version: "9.0.0" },
      { flowId: "tiktok-finance-data", decision: "deny_entitlement" },
    ],
  });
  let allowedMode;
  await launchWorkflowFeature({ id: "campaign-data" }, "shopee", {
    openMarketing: (request) => { allowedMode = request; return true; },
  });
  assert.deepEqual(allowedMode, { mode: "campaign-data", force: true });
  let allowedTiktokMode;
  await launchWorkflowFeature({ id: "tiktok-product-data" }, "tiktok-shop", {
    openTiktokOperations: (request) => { allowedTiktokMode = request; return true; },
  });
  assert.deepEqual(allowedTiktokMode, { mode: "tiktok-product-data" });
  await assert.rejects(
    () => launchWorkflowFeature({ id: "tiktok-order-data" }, "tiktok-shop", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.upgradeShell,
  );
  await assert.rejects(
    () => launchWorkflowFeature({ id: "tiktok-finance-data" }, "tiktok-shop", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.unopenable,
  );
  await assert.rejects(
    () => launchWorkflowFeature({ id: "tiktok-campaign-data" }, "tiktok-shop", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.unopenable,
  );
  assert.equal(tiktok, 0);

  setActiveRemoteCatalogSnapshot({
    mode: "remote",
    flows: [{ flowId: "xhs-lead-discovery", decision: "deny_shell_too_old", version: "9.0.0" }],
  });
  let opened = false;
  await assert.rejects(
    () => launchWorkflowFeature({ id: "xhs-lead-discovery" }, "xiaohongshu", {
      openXiaohongshuLeadDiscovery: () => { opened = true; return true; },
    }),
    error => error.message === CATALOG_GATE_MESSAGES.upgradeShell,
  );
  await assert.rejects(
    () => launchWorkflowFeature({ id: "campaign-data" }, "shopee", handlers),
    error => error.message === CATALOG_GATE_MESSAGES.unopenable,
  );
  assert.equal(opened, false);
  assert.equal(marketing, 0);
  resetRemoteCatalogSnapshot();
});

test("catalog and shortcuts follow the active remote snapshot", async t => {
  const { document, byId } = mount(t);
  let xhsOpened = false;
  let blocked = false;
  const handlers = {
    openXiaohongshuLeadDiscovery: () => { xhsOpened = true; return true; },
    openMarketing: () => { blocked = true; return true; },
    openProductListing: () => { blocked = true; return true; },
    beforeLaunchWorkflow: async (feature) => {
      if (feature.id === "product-capture") return { allowed: false, message: "账号未开通此工作流。" };
      return { allowed: true };
    },
  };
  const openCatalog = bindWorkflowCatalog(handlers);
  setActiveRemoteCatalogSnapshot({
    mode: "remote",
    flows: [
      { flowId: "xhs-lead-discovery", decision: "deny_shell_too_old", title: "不应覆盖升级项" },
      { flowId: "product-capture", decision: "allow", title: "提取已授权商品" },
      { flowId: "not-a-workflow", decision: "allow" },
    ],
  });
  openCatalog();
  assert.deepEqual([...document.querySelectorAll("#workflow-platform button")].map(button => button.dataset.platform), [
    "temu", "amazon", "zhfulfill", "xiaohongshu",
  ]);
  assert.deepEqual(
    [...document.querySelectorAll("#workflow-feature-list button")].map(button => button.dataset.workflow),
    ["product-capture"],
  );
  document.querySelector("#workflow-platform [data-platform='amazon']").click();
  const capture = document.querySelector("#workflow-feature-list [data-workflow='product-capture']");
  assert.equal(capture.querySelector("strong").textContent, "提取已授权商品");
  capture.click();
  await tick();
  assert.equal(byId("workflow-catalog-dialog").open, true);
  assert.equal(byId("workflow-catalog-status").textContent, "账号未开通此工作流。");
  assert.equal(blocked, false);

  setActiveRemoteCatalogSnapshot({
    mode: "remote",
    flows: [
      { flowId: "xhs-lead-discovery", decision: "deny_shell_too_old" },
      { flowId: "shein-product-listing", decision: "allow" },
    ],
  });
  byId("workflow-catalog-close").click();
  openCatalog();
  assert.deepEqual([...document.querySelectorAll("#workflow-platform button")].map(button => button.dataset.platform), [
    "shein", "xiaohongshu",
  ]);
  document.querySelector("#workflow-platform [data-platform='xiaohongshu']").click();
  const upgrade = document.querySelector("#workflow-feature-list [data-workflow='xhs-lead-discovery']");
  assert.equal(upgrade.dataset.upgradeRequired, "true");
  assert.equal(upgrade.querySelector("strong").textContent, "热点话题获客");
  upgrade.click();
  await tick();
  assert.equal(xhsOpened, false);
  assert.equal(byId("workflow-catalog-status").textContent, CATALOG_GATE_MESSAGES.upgradeShell);

  const shopeeTab = { id: 7, url: "https://seller.shopee.cn/portal/marketing" };
  const xhsTab = { id: 8, url: "https://www.xiaohongshu.com/explore" };
  let shortcutTab = shopeeTab;
  bindWorkflowShortcuts({
    getTargetTab: async () => shortcutTab,
    handlers: { openXiaohongshuLeadDiscovery: handlers.openXiaohongshuLeadDiscovery },
    findReference: async () => null,
  });
  renderWorkflowShortcuts(shopeeTab, { skipHubLookup: true });
  assert.equal(byId("workflow-shortcuts").hidden, true);
  assert.equal(document.querySelector("#workflow-shortcuts [data-workflow='campaign-data']"), null);

  shortcutTab = xhsTab;
  renderWorkflowShortcuts(xhsTab, { skipHubLookup: true });
  const shortcut = document.querySelector("#workflow-shortcuts [data-workflow='xhs-lead-discovery']");
  assert.equal(byId("workflow-shortcuts").hidden, false);
  assert.equal(shortcut.textContent, "热点话题获客");
  shortcut.click();
  await tick();
  assert.equal(xhsOpened, false);
  assert.equal(byId("workflow-shortcut-status").textContent, CATALOG_GATE_MESSAGES.upgradeShell);
});
