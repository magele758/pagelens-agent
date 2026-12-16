import assert from "node:assert/strict";
import { generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM, VirtualConsole } from "jsdom";
import { browserFixture } from "../../scripts/bombadil/browser-fixture.mjs";
import { XHS_LAST_REPORT_KEY } from "../flows/xiaohongshu/runtime.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { createSidepanelFlowRelease, FLOW_RELEASE_DEVICE_ID_KEY } from "../lib/flow-release/index.js";
import { FLOW_RELEASE_MESSAGES, FLOW_TASK_POLL_ALARM, FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
import { createFlowTaskPoller } from "../lib/flow-release/task-poller.js";
import { hashPayload } from "../lib/flow-release/verify.js";

const FLOW_ID = "xhs-lead-discovery";
const GATEWAY = "https://release.fixture.invalid";
const html = await browserFixture("panel");

async function until(check, label, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(label);
}

const MANAGED_FLOW_IDS = [
  "product-listing", "campaign-data", "campaign-draft", "voucher-data", "voucher-draft",
  "temu-pod", "temu-hosted", "temu-product-listing", "temu-product-data", "temu-campaign-data",
  "temu-campaign-draft", "temu-marketing-data", "temu-order-data", "temu-finance-data",
  "product-capture", "shein-product-listing", "tiktok-mx-draft",
  "tiktok-product-data", "tiktok-campaign-data", "tiktok-marketing-data", "tiktok-order-data", "tiktok-finance-data",
  "xhs-lead-discovery", "web-page-collector", "daily-operations",
];

function mount(t, { defaults, request, deleteDevice, seedDevice = true, initialStorage, permissions, identity, industries } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", error => errors.push(error));
  const dom = new JSDOM(html, {
    url: "https://fixture.invalid/", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(window) {
      Object.assign(window, { TextEncoder, TextDecoder, structuredClone });
      Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
      if (typeof window.crypto.randomUUID !== "function") window.crypto.randomUUID = () => webcrypto.randomUUID();
      window.HTMLElement.prototype.scrollIntoView = () => {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      // The normal panel fixture supplies Chrome APIs. Add the enterprise profile and gateway responses.
      let runtime, storage, fixtureFetch, chromePermissions;
      window.chrome = {};
      Object.defineProperties(window.chrome, {
        runtime: {
          get: () => runtime,
          set: value => { runtime = { ...value, getManifest: () => ({ ...value.getManifest(), version: "0.12.1" }) }; },
        },
        storage: {
          get: () => storage,
          set: value => {
            storage = value;
            if (defaults) void storage.local.set({
              ...(seedDevice ? {
                [FLOW_RELEASE_STORAGE_KEYS.config]: { deviceId: "fixture-device", accountSlot: "fixture-slot" },
              } : {}),
              [XHS_LAST_REPORT_KEY]: { leads: [{ userId: "fixture-lead", nickname: "样例用户", tier: "high" }] },
            });
            if (initialStorage) void storage.local.set(initialStorage);
          },
        },
        permissions: {
          enumerable: true,
          configurable: true,
          get: () => chromePermissions,
          set: value => { chromePermissions = typeof permissions === "function" ? permissions(value) : value; },
        },
      });
      Object.defineProperty(window, "fetch", {
        set: fn => { fixtureFetch = fn; },
        get: () => async (url, init) => {
          if (url === "https://extension.invalid/flow-release-defaults.json") {
            return defaults ? Response.json(defaults) : new Response(null, { status: 404 });
          }
          if (String(url).startsWith(`${GATEWAY}/api/pagelens/flows/`)) {
            const route = String(url).split("?")[0].split("/").at(-1);
            const body = init?.body ? JSON.parse(init.body) : undefined;
            return request?.(route, body, init);
          }
          if (deleteDevice && String(url).startsWith(`${GATEWAY}/api/pagelens/devices/`)) {
            return deleteDevice(String(url), init);
          }
          if (String(url) === `${GATEWAY}/api/identity/editions`) {
            return industries?.(init);
          }
          if (String(url) === `${GATEWAY}/api/identity`) {
            if (typeof identity === "function") return identity(init);
            if (identity) return Response.json(identity);
            return new Response(null, { status: 404 });
          }
          return fixtureFetch(url, init);
        },
      });
    },
  });
  t.after(() => { dom.window.close(); assert.deepEqual(errors, []); });
  const { document } = dom.window;
  const byId = id => document.getElementById(id);
  return {
    byId,
    catalog: byId("workflow-catalog-dialog"),
    selectPlatform: id => byId("workflow-platform").querySelector(`[data-platform="${id}"]`).click(),
    activateTab: id => document.dispatchEvent(new dom.window.CustomEvent("fixture-activate-tab", { detail: id })),
    broadcast: message => document.dispatchEvent(new dom.window.CustomEvent("fixture-runtime-message", {
      detail: { message, respond() {} },
    })),
    ready: () => document.documentElement.dataset.pagelensWired === "1",
  };
}

async function signedPack(key, version, serial, maxNotes, flowId = FLOW_ID, selectors = { noteCard: ".fixture-note" }) {
  const payload = {
    flowId,
    implVersion: "1.0.0",
    selectors,
    limits: { maxNotes },
  };
  const { sha256, sizeBytes } = await hashPayload(payload);
  const envelope = {
    id: serial + 100, flowId, version, channel: "prod", schemaVersion: 1, contentSha256: sha256, sizeBytes,
    shellMinVersion: "0.12.0", notAfter: new Date(Date.now() + 60 * 60_000).toISOString(),
    signingKeyId: "fixture-key", serial,
  };
  envelope.signature = sign(null, Buffer.from(buildReleaseSignatureMessage(envelope)), key).toString("base64");
  return { payload, envelope };
}

test("standard sidepanel keeps the bundled workflow catalog", async t => {
  let calls = 0;
  const { ready, byId, catalog } = mount(t, {
    request() { calls++; throw new Error("a local build contacted the release gateway"); },
  });
  await until(ready, "local sidepanel boot");
  byId("btn-ptc-flow").click();
  assert.equal(catalog.open, true);
  assert.ok(catalog.querySelector('[data-workflow="product-listing"]'));
  assert.equal(byId("workflow-catalog-daily").hidden, false);
  assert.equal(calls, 0);
});

test("enterprise sidepanel gates both entry points and uses newly resolved, signed rules for XHS", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let pack = await signedPack(privateKey, "1.4.2", 1, 2);
  const flows = [
    { flow_id: FLOW_ID, decision: "allow", version: "1.4.2", title: "小红书只读试点" },
    { flow_id: "campaign-data", decision: "deny_shell_too_old", version: "3.1.0" },
    { flow_id: "tiktok-mx-draft", decision: "allow", version: "2.0.0", title: "墨西哥商品草稿" },
    { flow_id: "product-listing", decision: "deny_entitlement" },
    { flow_id: "unknown-remote-flow", decision: "allow" },
  ];
  const calls = [];
  const called = route => calls.filter(call => call.route === route);
  let shellUpdate = null;
  let catalogOffline = false;
  let denial = "";
  let tampered = false;
  let activePack = pack;
  const { byId, catalog, selectPlatform, activateTab, ready } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    identity: { tenantId: "acme", userId: "9001", identify: "1", clientType: "0" },
    async request(route, body) {
      calls.push({ route, body });
      if (route === "catalog") {
        if (catalogOffline) throw new Error("gateway disconnected");
        return Response.json({ flows, shell_update: shellUpdate });
      }
      if (route === "resolve") {
        const [flow] = body.flows;
        activePack = flow.flow_id === FLOW_ID ? pack : await signedPack(privateKey, "2.0.0", 9, 2, flow.flow_id);
        return Response.json({ flows: [{
          flow_id: flow.flow_id,
          decision: denial || "allow",
          release: activePack.envelope,
          unchanged: flow.have_sha256 === activePack.envelope.contentSha256,
          offline_policy: "fail_closed",
          params_cap: { allowLiveSend: true, allowPrefill: true, maxPerRun: 5 },
        }] });
      }
      if (route === "payload") {
        const payload = tampered && activePack === pack
          ? { ...pack.payload, limits: { maxNotes: 9 } }
          : activePack.payload;
        return Response.json({ payload });
      }
      assert.equal(route, "report");
      return Response.json({ ok: true });
    },
  });

  await until(() => ready() && called("catalog").length === 1, "enterprise startup catalog");
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "catalog opened after gateway refresh");
  assert.deepEqual(called("catalog").at(-1).body, {
    shell_version: "0.12.1", device_id: "fixture-device", account_slot: "fixture-slot", schema_version_max: 1,
  });
  assert.equal(byId("workflow-catalog-daily").hidden, true);
  assert.equal(byId("workflow-catalog-status").textContent, "已同步 ai-agent-node · 3 个工作流");
  assert.equal(catalog.querySelector('[data-workflow="product-listing"]'), null);
  assert.equal(catalog.querySelector('[data-workflow="unknown-remote-flow"]'), null);
  const oldShell = catalog.querySelector('[data-workflow="campaign-data"]');
  assert.equal(oldShell.getAttribute("aria-disabled"), "true");
  assert.equal(oldShell.querySelector(".workflow-feature-version").textContent, "v3.1.0");
  assert.equal(oldShell.querySelector(".workflow-feature-upgrade").textContent, "需升级壳");
  oldShell.click();
  await until(() => byId("workflow-catalog-status").textContent.includes("升级 ZIP 壳"), "per-flow upgrade message");
  activateTab(19);
  const shortcuts = byId("workflow-shortcuts");
  await until(() => shortcuts.querySelector('[data-workflow="campaign-data"]'), "site shortcut follows the remote catalog");
  assert.equal(shortcuts.querySelector('[data-workflow="product-listing"]'), null);
  shortcuts.querySelector('[data-workflow="campaign-data"]').click();
  await until(() => byId("workflow-shortcut-status").textContent.includes("升级 ZIP 壳"), "shortcut upgrade message");
  assert.equal(called("resolve").length, 0);

  selectPlatform("xiaohongshu");
  const pilot = catalog.querySelector(`[data-workflow="${FLOW_ID}"]`);
  assert.equal(pilot.querySelector("strong").textContent, "小红书只读试点");
  assert.equal(pilot.querySelector(".workflow-feature-version").textContent, "v1.4.2");
  assert.equal(pilot.querySelector(".workflow-feature-upgrade"), null);
  pilot.click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "signed XHS launch");
  await until(() => called("report").some(call => call.body.event === "run_ok"), "run_ok receipt");
  const runOk = called("report").find(call => call.body.event === "run_ok");
  assert.equal(runOk.body.flow_id, FLOW_ID);
  assert.equal(runOk.body.release_id, String(pack.envelope.id));
  assert.equal(runOk.body.detail.version, "1.4.2");
  assert.equal(runOk.body.detail.contentSha256, pack.envelope.contentSha256);
  assert.equal(called("resolve").length, 1);
  assert.equal(called("payload").length, 1);
  byId("xhs-max-notes").value = "8";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.4.2")
    && !byId("xhs-collect").disabled
    && called("report").some(call => call.body.event === "run_fail" && call.body.flow_id === FLOW_ID),
    "second resolve reuses a signed payload, applies its rule to the UI, and reports the failed collection run");
  const xhsRunFail = called("report").find(call => call.body.event === "run_fail" && call.body.flow_id === FLOW_ID);
  assert.equal(xhsRunFail.body.release_id, String(pack.envelope.id));
  assert.equal(xhsRunFail.body.detail.trigger, "panel");
  assert.equal(xhsRunFail.body.detail.kind, "collection");
  assert.equal(byId("xhs-max-notes").value, "2");
  assert.deepEqual(called("resolve").at(-1).body.flows, [{ flow_id: FLOW_ID, have_sha256: pack.envelope.contentSha256 }]);
  assert.equal(called("resolve").length, 2);
  assert.equal(called("payload").length, 1);

  for (const removedId of [
    "xhs-channel",
    "xhs-real-send-toggle",
    "xhs-live-confirm",
    "xhs-run-outreach",
    "xhs-outreach-preview",
    "xhs-fill-dm-draft",
    "xhs-templates",
  ]) {
    assert.equal(byId(removedId), null, removedId);
  }

  byId("xhs-close").click();
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "reopen catalog for the cached release");
  selectPlatform("xiaohongshu");
  catalog.querySelector(`[data-workflow="${FLOW_ID}"]`).click();
  await until(() => called("report").filter(call => call.body.event === "run_ok").length === 2, "cached launch receipt");
  assert.equal(called("report").at(-1).body.release_id, String(pack.envelope.id));
  assert.equal(called("payload").length, 1);

  denial = "deny_entitlement";
  byId("xhs-fetch-topics").click();
  await until(() => byId("xhs-status").textContent.includes("未开通此工作流") && !byId("xhs-collect").disabled,
    "revoked access blocks the open panel before reading topics");
  assert.equal(called("resolve").length, 4);

  denial = "";
  pack = await signedPack(privateKey, "1.5.0", 2, 1);
  tampered = true;
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").hasAttribute("data-error")
    && called("report").some(call => call.body.event === "verify_fail")
    && !byId("xhs-collect").disabled, "tampered update stops collection and reports verification failure");
  assert.equal(called("report").find(call => call.body.event === "verify_fail").body.event, "verify_fail");
  assert.equal(byId("xhs-max-notes").value, "2");

  byId("xhs-close").click();
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "catalog before a failed open");
  selectPlatform("tiktok-shop");
  catalog.querySelector('[data-workflow="tiktok-mx-draft"]').click();
  await until(() => called("report").some(call => call.body.event === "run_fail"
    && call.body.flow_id === "tiktok-mx-draft"), "run_fail receipt");
  const runFail = called("report").find(call => call.body.event === "run_fail"
    && call.body.flow_id === "tiktok-mx-draft");
  assert.equal(runFail.body.release_id, String(activePack.envelope.id));
  assert.equal(runFail.body.detail.version, "2.0.0");
  assert.match(runFail.body.detail.error, /启用 Skill/);
  assert.match(byId("workflow-catalog-status").textContent, /启用 Skill/);
  byId("workflow-catalog-close").click();
  shellUpdate = {
    latestVersion: "0.12.2",
    minRequiredVersion: "0.12.1",
    forceUpgrade: false,
    downloadUrl: "https://downloads.example.test/pagelens-0.12.2.zip",
    changelog: "新增工作流同步按钮与插件新版本提示",
  };
  byId("btn-ptc-flow").click();
  await until(() => catalog.open && !byId("workflow-shell-update").hidden, "optional shell update banner in catalog");
  assert.equal(byId("workflow-shell-update").dataset.required, undefined);
  assert.match(byId("workflow-shell-update-title").textContent, /发现插件新版本 v0\.12\.2（当前 v0\.12\.1）/);
  assert.equal(byId("workflow-shell-update-notes").textContent, "新增工作流同步按钮与插件新版本提示");
  assert.equal(byId("workflow-shell-update-link").hidden, false);
  assert.equal(byId("workflow-shell-update-link").getAttribute("href"), "https://downloads.example.test/pagelens-0.12.2.zip");
  assert.equal(byId("btn-ptc-flow").dataset.updateAvailable, "true");
  assert.equal(byId("btn-settings").dataset.updateAvailable, "true");

  const zipSha = "0123456789abcdef".repeat(4);
  byId("workflow-catalog-close").click();
  shellUpdate = {
    latestVersion: "0.12.3",
    minRequiredVersion: "0.12.1",
    forceUpgrade: false,
    downloadUrl: `/api/pagelens/flows/shells/${zipSha}.zip`,
    zipSha256: zipSha.toUpperCase(),
    changelog: "托管 ZIP 可核对摘要",
  };
  byId("btn-ptc-flow").click();
  await until(() => catalog.open
    && byId("workflow-shell-update-link").getAttribute("href") === `${GATEWAY}/api/pagelens/flows/shells/${zipSha}.zip`,
    "hosted shell zip resolves against the gateway");
  assert.match(byId("workflow-shell-update-notes").textContent, /托管 ZIP 可核对摘要 · ZIP SHA-256: 0123456789ab…/);
  assert.equal(byId("workflow-shell-update-link").getAttribute("title"), zipSha);
  assert.equal(byId("workflow-shell-update-notes").getAttribute("title"), zipSha);

  selectPlatform("xiaohongshu");
  assert.equal(catalog.querySelector(`[data-workflow="${FLOW_ID}"]`).getAttribute("aria-disabled"), null);

  byId("workflow-catalog-close").click();
  shellUpdate = {
    latestVersion: "0.13.0",
    minRequiredVersion: "0.13.0",
    forceUpgrade: true,
    downloadUrl: "https://downloads.example.test/pagelens-0.13.0.zip",
    changelog: "安全协议升级，请更换新版 ZIP",
  };
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "reopen catalog after a ZIP upgrade becomes required");
  selectPlatform("xiaohongshu");
  assert.match(byId("workflow-catalog-status").textContent, /升级 ZIP 壳.*0\.13\.0/u);
  assert.equal(byId("workflow-shell-update").dataset.required, "true");
  assert.equal(byId("workflow-shell-update-link").getAttribute("href"), "https://downloads.example.test/pagelens-0.13.0.zip");
  assert.equal(byId("btn-ptc-flow").dataset.updateRequired, "true");
  const blockedFlow = catalog.querySelector(`[data-workflow="${FLOW_ID}"]`);
  assert.equal(blockedFlow.getAttribute("aria-disabled"), "true");
  const closeCatalog = t.mock.method(catalog, "close");
  const previousResolveCount = called("resolve").length;
  blockedFlow.click();
  assert.equal(closeCatalog.mock.callCount(), 0);
  assert.equal(catalog.open, true);
  assert.match(byId("workflow-catalog-status").textContent, /升级 ZIP 壳.*0\.13\.0/u);
  assert.equal(called("resolve").length, previousResolveCount);

  byId("workflow-catalog-close").click();
  catalogOffline = true;
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "reopen catalog offline");
  assert.match(byId("workflow-catalog-status").textContent, /无法读取远程工作流目录/u);
  assert.equal(catalog.querySelector("[data-workflow]"), null);
  assert.equal(shortcuts.querySelector('[data-workflow="campaign-data"]'), null);
});

test("a fresh enterprise ZIP mints a device id and can show or trim all 25 workflows", async t => {
  const denied = new Set();
  const upgrades = new Set();
  const calls = [];
  const { byId, catalog, selectPlatform, ready } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    seedDevice: false,
    request(route, body) {
      calls.push({ route, body });
      assert.notEqual(route, "resolve", "opening the directory must not resolve a payload");
      if (route === "catalog") {
        return Response.json({
          flows: [
            ...MANAGED_FLOW_IDS.map(id => ({
              flow_id: id,
              decision: denied.has(id) ? "deny_entitlement" : upgrades.has(id) ? "deny_shell_too_old" : "allow",
              version: "1.0.0",
            })),
            { flow_id: "unknown-remote-flow", decision: "allow", version: "9.9.9" },
          ],
        });
      }
      return Response.json({ ok: true });
    },
  });
  await until(() => ready() && calls.some(call => call.route === "catalog"), "startup catalog");
  const deviceId = calls.find(call => call.route === "catalog").body.device_id;
  assert.match(deviceId, /^pl-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(calls.find(call => call.route === "catalog").body.account_slot, "");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  assert.ok(byId("settings-basic").contains(block), "flow release card is directly visible in Basic settings");
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "remote center mode");
  assert.equal(block.querySelector("[data-flow-release=version]").textContent, "当前插件 v0.12.1");
  assert.match(block.querySelector("[data-flow-release=base]").textContent, new RegExp(GATEWAY.replaceAll(".", "\\.")));
  assert.match(block.querySelector("[data-flow-release=device]").textContent, new RegExp(deviceId));
  byId("btn-ptc-flow").click();
  await until(() => catalog.open && byId("workflow-catalog-status").textContent === "已同步 ai-agent-node · 25 个工作流",
    "all managed workflows synced");
  assert.equal(byId("workflow-catalog-sync").hidden, false);
  assert.equal(byId("workflow-catalog-daily").hidden, false);
  const seen = new Set();
  for (const platform of ["shopee", "temu", "shein", "amazon", "tiktok-shop", "zhfulfill", "xiaohongshu", "general"]) {
    selectPlatform(platform);
    const buttons = [...catalog.querySelectorAll("[data-workflow]")];
    assert.ok(buttons.length, platform);
    for (const button of buttons) {
      seen.add(button.dataset.workflow);
      assert.equal(button.querySelector(".workflow-feature-version").textContent, "v1.0.0");
      assert.equal(button.querySelector(".workflow-feature-upgrade"), null);
    }
  }
  assert.equal(seen.size, 24);
  const before = calls.filter(call => call.route === "catalog").length;
  byId("btn-flow-release-sync").click();
  await until(() => calls.filter(call => call.route === "catalog").length > before, "manual catalog sync");
  assert.equal(calls.at(-1).body.device_id, deviceId);
  await until(() => block.querySelector("[data-flow-release=status]").textContent.includes("25"), "panel sync count");
  denied.add("product-listing");
  denied.add("temu-pod");
  denied.add("daily-operations");
  upgrades.add("shein-product-listing");
  const beforeInDialog = calls.filter(call => call.route === "catalog").length;
  byId("workflow-catalog-sync").click();
  await until(() => calls.filter(call => call.route === "catalog").length > beforeInDialog
    && byId("workflow-catalog-status").textContent === "已同步 ai-agent-node · 22 个工作流",
    "in-dialog sync refreshes workflows without closing the dialog");
  assert.equal(catalog.open, true);
  assert.equal(byId("workflow-catalog-daily").hidden, true);
  selectPlatform("shopee");
  assert.equal(catalog.querySelector('[data-workflow="product-listing"]'), null);
  selectPlatform("temu");
  assert.equal(catalog.querySelector('[data-workflow="temu-pod"]'), null);
  selectPlatform("shein");
  assert.equal(catalog.querySelector('[data-workflow="shein-product-listing"] .workflow-feature-upgrade').textContent, "需升级壳");
  assert.equal(catalog.querySelector("[data-workflow=unknown-remote-flow]"), null);
});

test("packaged defaults stay locked while an empty device id is generated once", { concurrency: false }, async () => {
  const memory = new Map();
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  let catalogPosts = 0;
  let failReports = false;
  globalThis.chrome = {
    runtime: {
      getURL: path => `https://extension.invalid/${path}`,
      getManifest: () => ({ version: "0.12.1" }),
    },
    storage: {
      local: {
        async get(key) {
          return memory.has(key) ? { [key]: memory.get(key) } : {};
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) memory.set(key, value);
        },
        async remove(key) { memory.delete(key); },
      },
    },
  };
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.endsWith("/flow-release-defaults.json")) {
      return Response.json({
        enabled: true,
        baseUrl: GATEWAY,
        trustedPublicKeys: { "zeta-key": "pub", "alpha-key": "pub" },
      });
    }
    if (href.endsWith("/catalog")) {
      catalogPosts += 1;
      assert.match(JSON.parse(init.body).device_id, /^pl-/);
      return Response.json({ ok: true, flows: [] });
    }
    if (href.endsWith("/report")) {
      if (failReports) throw new Error("gateway down");
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const release = await createSidepanelFlowRelease();
    const status = await release.getStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.lockedByPackagedDefaults, true);
    assert.equal(status.baseUrl, GATEWAY);
    assert.match(status.deviceId, /^pl-[0-9a-f-]{36}$/i);
    assert.deepEqual(status.trustedKeyIds, ["alpha-key", "zeta-key"]);
    assert.equal(memory.get(FLOW_RELEASE_DEVICE_ID_KEY), status.deviceId);
    await release.fetchCatalog();
    const saved = await release.saveConfig({
      baseUrl: "https://evil.example",
      enabled: false,
      trustedPublicKeys: { injected: "nope" },
      accountSlot: "slot-a",
      deviceId: "pl-custom-device",
    });
    assert.equal(saved.baseUrl, GATEWAY);
    assert.equal(saved.enabled, true);
    assert.equal(saved.accountSlot, "slot-a");
    assert.equal(saved.deviceId, "pl-custom-device");
    assert.deepEqual(Object.keys(saved.trustedPublicKeys).sort(), ["alpha-key", "zeta-key"]);
    const again = await (await createSidepanelFlowRelease()).getStatus();
    assert.equal(again.deviceId, "pl-custom-device");
    assert.equal(catalogPosts, 1);
    failReports = true;
    const reported = await release.reportFlowEvent("run_ok", {
      flowId: "product-listing",
      releaseId: "rel-1",
      detail: { version: "1.0.0", contentSha256: "abc" },
    });
    assert.equal(reported.ok, false);
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  }
});

function managedCatalogResponse() {
  return Response.json({
    flows: MANAGED_FLOW_IDS.map(id => ({ flow_id: id, decision: "allow", version: "1.0.0" })),
  });
}

function grantHostPermissionOnRequest(original) {
  const granted = new Set();
  return {
    ...original,
    async contains(query) {
      if (Array.isArray(query?.origins)) return query.origins.every(origin => granted.has(origin));
      return original.contains(query);
    },
    async request(query) {
      if (Array.isArray(query?.origins)) {
        for (const origin of query.origins) granted.add(origin);
        return true;
      }
      return original.request(query);
    },
  };
}

test("a directly loaded extension connects and disconnects without reloading the side panel", async t => {
  const calls = [];
  const permissionQueries = [];
  const { byId, catalog, selectPlatform, ready } = mount(t, {
    permissions(original) {
      const wrapped = grantHostPermissionOnRequest(original);
      return {
        ...wrapped,
        async request(query) {
          permissionQueries.push(query);
          return wrapped.request(query);
        },
      };
    },
    request(route, body, init) {
      calls.push({ route, body, method: init?.method || "GET", headers: init?.headers || {} });
      if (route === "keys") {
        assert.equal(init?.method, "POST");
        assert.deepEqual(body, {});
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "direct load boot");
  const block = byId("block-flow-release");
  const mode = block.querySelector("[data-flow-release=mode]");
  await until(() => mode.textContent === "待连接网关" && byId("flow-release-dev-form").hidden === false,
    "direct load starts disconnected with the gateway form");
  assert.equal(calls.length, 0);
  byId("btn-ptc-flow").click();
  assert.equal(catalog.open, true);
  assert.equal(byId("workflow-catalog-sync").hidden, true);
  byId("btn-settings").click();
  byId("flow-release-base-url").value = GATEWAY;
  const form = byId("flow-release-dev-form");
  if (typeof form.requestSubmit === "function") form.requestSubmit();
  else byId("btn-flow-release-connect").click();
  await until(() => permissionQueries.some(query => query?.origins?.includes(`${GATEWAY.replace(/\/$/, "")}/*`)
      || query?.origins?.includes("https://release.fixture.invalid/*")),
    "host permission request");
  assert.equal(permissionQueries.at(-1).origins[0], "https://release.fixture.invalid/*");
  await until(() => mode.textContent === "远程受控"
    && byId("workflow-catalog-status").textContent === "已同步 ai-agent-node · 25 个工作流"
    && byId("workflow-catalog-sync").hidden === false
    && byId("btn-flow-release-disconnect").hidden === false
    && byId("btn-flow-release-disconnect").disabled === false,
    "connected and synced without reloading the side panel");
  assert.equal(calls.some(call => call.route === "keys" && call.method === "POST" && call.body != null), true);
  assert.match(calls.find(call => call.route === "catalog").body.device_id, /^pl-/);
  const seen = new Set();
  for (const platform of ["shopee", "temu", "shein", "amazon", "tiktok-shop", "zhfulfill", "xiaohongshu", "general"]) {
    selectPlatform(platform);
    const buttons = [...catalog.querySelectorAll("[data-workflow]")];
    assert.ok(buttons.length, platform);
    for (const button of buttons) {
      seen.add(button.dataset.workflow);
      assert.equal(button.querySelector(".workflow-feature-version").textContent, "v1.0.0");
    }
  }
  assert.equal(seen.size, 24);
  byId("btn-flow-release-disconnect").click();
  await until(() => mode.textContent === "待连接网关"
    && byId("btn-flow-release-disconnect").hidden === true
    && byId("workflow-catalog-sync").hidden === true,
    "disconnect returns to the unconnected state");
  const disconnected = block.querySelector("[data-flow-release=status]").textContent;
  assert.match(disconnected, /尚未连接公司网关/);
  assert.match(disconnected, /本地调试模式/);
  assert.match(disconnected, /extension\//);
  assert.match(disconnected, /授权并连接/);
});

async function mountDeviceLifecycle(t, { locked, deleteResponse, deliverBroadcast = true, daemonResponse }) {
  const oldDeviceId = "pl-fixture-device";
  const gatewayConfig = { enabled: true, baseUrl: GATEWAY, deviceId: oldDeviceId };
  const defaults = locked ? { ...gatewayConfig, locked: true } : undefined;
  const deletions = [];
  const catalogs = [];
  const polls = [];
  let pollRevoked = false;
  const { byId, ready, broadcast } = mount(t, {
    defaults,
    seedDevice: false,
    initialStorage: {
      [FLOW_RELEASE_STORAGE_KEYS.config]: locked ? { deviceId: oldDeviceId } : gatewayConfig,
      [FLOW_RELEASE_DEVICE_ID_KEY]: oldDeviceId,
    },
    request(route, body) {
      if (route === "catalog") {
        catalogs.push(body.device_id);
        return managedCatalogResponse();
      }
      if (route === "poll") {
        polls.push(body.deviceId);
        if (pollRevoked) return new Response(null, { status: 410 });
        return Response.json({ nextPollAfterMs: 60_000 });
      }
      return Response.json({ ok: true });
    },
    deleteDevice(url, init) {
      deletions.push({ url, method: init?.method });
      return deleteResponse(oldDeviceId);
    },
  });
  await until(ready, "device lifecycle panel wired");
  const block = byId("block-flow-release");
  const field = name => block.querySelector(`[data-flow-release="${name}"]`);
  const view = block.ownerDocument.defaultView;
  const { storage, runtime } = view.chrome;
  const alarms = new Map();
  const daemonCalls = [];
  const relay = daemonResponse ? {
    async unregisterAndDisconnect(request) {
      daemonCalls.push(request);
      return daemonResponse;
    },
  } : null;
  const poller = createFlowTaskPoller({
    chrome: view.chrome,
    fetchImpl: view.fetch,
    packagedDefaults: defaults,
    random: () => 0.5,
    runtime: {
      ...runtime,
      async sendMessage(message) {
        if (deliverBroadcast) broadcast(message);
      },
    },
    alarms: {
      async get(name) { return alarms.get(name); },
      async create(name, options) { alarms.set(name, options); },
      async clear(name) { return alarms.delete(name); },
    },
  });
  if (relay) poller.attachRelayClient(relay);
  const runtimeMessages = [];
  const sendMessage = runtime.sendMessage;
  runtime.sendMessage = async message => {
    if (!message?.type?.startsWith("pl.flowTasks.")) return sendMessage(message);
    runtimeMessages.push(message);
    const value = await poller.handleMessage(message);
    if (message.type === FLOW_RELEASE_MESSAGES.REMOVE_DEVICE && message.unregister !== false && value.state === "revoked") {
      await relay?.unregisterAndDisconnect({
        deviceId: value.revokedState.revokedDeviceId,
        clearVaultIfLast: message.clearVaultIfLast !== false,
      });
    }
    return { ok: true, value };
  };

  byId("btn-settings").click();
  const remove = byId("btn-flow-release-remove-device");
  const reconnect = byId("btn-flow-release-reconnect");
  const banner = field("revoked-banner");
  const status = field("status");
  await until(() => !remove.hidden && field("count").textContent === "已同步工作流：25", "old device connected and synced");
  assert.equal(field("mode").textContent, "远程受控");
  assert.equal(byId("flow-release-dev-form").hidden, locked);
  assert.equal(banner.hidden, true);
  assert.equal(reconnect.hidden, true);
  assert.match(field("device").textContent, new RegExp(oldDeviceId, "u"));
  assert.ok(catalogs.length > 0);
  assert.ok(catalogs.every(id => id === oldDeviceId));
  assert.equal((await poller.kick()).ok, true);
  assert.deepEqual(polls, [oldDeviceId]);
  assert.equal(alarms.has(FLOW_TASK_POLL_ALARM), true);
  assert.ok((await storage.session.get(FLOW_TASK_STORAGE_KEYS.instanceId))[FLOW_TASK_STORAGE_KEYS.instanceId]);

  return {
    oldDeviceId, field, storage, poller, alarms, polls, catalogs, runtimeMessages, daemonCalls, deletions, remove, reconnect, banner, status,
    broadcast,
    revokeViaPoll: () => {
      pollRevoked = true;
      return poller.pollNow();
    },
    allowPolling: () => { pollRevoked = false; },
  };
}

function assertRevokedDeviceUI({ field, banner, remove, reconnect }) {
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /已被移除或撤销.*已清理本地凭据.*重新连接/u);
  assert.equal(remove.hidden, true);
  assert.equal(reconnect.hidden, false);
  assert.match(field("device").textContent, /未分配/u);
  assert.match(field("poller").textContent, /已停止轮询/u);
}

async function assertDeviceCleared({ storage, oldDeviceId, alarms, poller, polls }) {
  const stored = await storage.local.get([
    FLOW_RELEASE_STORAGE_KEYS.config, FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_STORAGE_KEYS.revokedState,
  ]);
  assert.equal(Object.hasOwn(stored[FLOW_RELEASE_STORAGE_KEYS.config], "deviceId"), false);
  assert.equal(Object.hasOwn(stored, FLOW_RELEASE_DEVICE_ID_KEY), false);
  const revocation = stored[FLOW_RELEASE_STORAGE_KEYS.revokedState];
  assert.equal(revocation?.revoked, true);
  assert.equal(revocation.revokedDeviceId, oldDeviceId);
  const session = await storage.session.get(FLOW_TASK_STORAGE_KEYS.instanceId);
  assert.equal(Object.hasOwn(session, FLOW_TASK_STORAGE_KEYS.instanceId), false);
  assert.equal(alarms.has(FLOW_TASK_POLL_ALARM), false);
  const polled = polls.length;
  const alarmResult = await poller.onAlarm({ name: FLOW_TASK_POLL_ALARM });
  assert.equal(alarmResult.state, "revoked");
  assert.equal(alarmResult.nextPollAt, 0);
  assert.equal(polls.length, polled);
  return revocation;
}

const deletionScenarios = [
  {
    name: "HTTP 200", outcome: "deleted", status: 200,
    response: deviceId => Response.json({
      ok: true,
      deleted: true,
      deviceId,
      receipt: { revokedTokenCount: 2, cancelledTaskCount: 3, cleanedBotBindingCount: 5, closedSseCount: 7 },
    }),
    message: /已从服务端移除设备并清理本机凭据/u,
  },
  {
    name: "HTTP 404", outcome: "already_absent", status: 404,
    response: () => new Response(null, { status: 404 }),
    message: /服务端已无该设备记录.*已清理本机凭据并停止轮询/u,
  },
  {
    name: "HTTP 410", outcome: "already_absent", status: 410,
    response: () => new Response(null, { status: 410 }),
    message: /服务端已无该设备记录.*已清理本机凭据并停止轮询/u,
  },
  {
    name: "offline", outcome: "offline", status: null,
    response: () => { throw new TypeError("fixture gateway offline"); },
    message: /服务端离线或暂无法删除远端记录.*已停止轮询并彻底清理本机凭据/u,
  },
  {
    name: "HTTP 500", outcome: "http_error", status: 500,
    response: () => new Response("gateway failure", { status: 500 }),
    message: /服务端离线或暂无法删除远端记录.*HTTP 500.*已停止轮询并彻底清理本机凭据/u,
  },
];

test("device removal distinguishes browser cleanup, queued daemon cleanup, and gateway HTTP 500", async t => {
  const panel = await mountDeviceLifecycle(t, {
    locked: true,
    deleteResponse: () => new Response("gateway failure", { status: 500 }),
    daemonResponse: { daemonUnregistered: false, daemonPending: true, daemonRunning: false },
  });
  const { oldDeviceId, remove, daemonCalls, status } = panel;
  remove.click();
  await until(() => !remove.disabled && /HTTP 500/u.test(status.textContent), "device removal status");

  assert.match(status.textContent, /服务端离线或暂无法删除远端记录.*HTTP 500/u);
  assert.match(status.textContent, /已停止轮询并.*清理浏览器本地凭据/u);
  assert.match(status.textContent, /本机中继守护进程未运行，已登记待注销队列，将在下次启动时自动清理/u);
  assert.equal(status.dataset.tone, "alert");
  assertRevokedDeviceUI(panel);
  const revocation = await assertDeviceCleared(panel);
  assert.equal(revocation.serverRemoval.httpStatus, 500);
  assert.equal(revocation.serverRemoval.remoteRemoved, false);

  assert.deepEqual(daemonCalls, [{ deviceId: oldDeviceId, clearVaultIfLast: true }]);
});

test("gateway removal receipt preserves the daemon cleanup warning", async t => {
  const panel = await mountDeviceLifecycle(t, {
    locked: false,
    deleteResponse: () => new Response(null, { status: 404 }),
    daemonResponse: { daemonUnregistered: false, daemonPending: false, daemonRunning: true },
  });
  panel.remove.click();
  await until(() => !panel.remove.disabled && /服务端已无该设备记录/u.test(panel.status.textContent), "device removal status");

  assert.match(panel.status.textContent, /已清理浏览器本地凭据并停止轮询/u);
  assert.match(panel.status.textContent, /本机中继守护进程清理未确认/u);
  assert.equal(panel.status.dataset.tone, "alert");
  assert.equal((await assertDeviceCleared(panel)).serverRemoval.remoteRemoved, true);
});

test("an old removal response leaves the replacement device active in the panel", async t => {
  const deletion = Promise.withResolvers();
  const panel = await mountDeviceLifecycle(t, {
    locked: false,
    deleteResponse: () => deletion.promise,
    daemonResponse: { daemonUnregistered: true, daemonPending: false, daemonRunning: true },
  });
  const { oldDeviceId, remove, deletions, storage, status } = panel;
  remove.click();
  await until(() => deletions.length === 1, "removal request is in flight");

  const replacementDeviceId = "pl-fixture-replacement";
  await storage.local.set({
    [FLOW_RELEASE_STORAGE_KEYS.config]: { enabled: true, baseUrl: GATEWAY, deviceId: replacementDeviceId, deviceGeneration: 1 },
    [FLOW_RELEASE_DEVICE_ID_KEY]: replacementDeviceId,
  });
  deletion.resolve(Response.json({ ok: true, deleted: true, deviceId: oldDeviceId }));
  await until(() => !remove.disabled && /浏览器设备已更新/u.test(status.textContent), "old removal response was rejected");

  assert.equal(panel.banner.hidden, true);
  assert.equal(panel.reconnect.hidden, true);
  assert.equal(remove.hidden, false);
  assert.deepEqual(panel.daemonCalls, []);
  const stored = await storage.local.get([FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_STORAGE_KEYS.revokedState]);
  assert.equal(stored[FLOW_RELEASE_DEVICE_ID_KEY], replacementDeviceId);
  assert.equal(Object.hasOwn(stored, FLOW_RELEASE_STORAGE_KEYS.revokedState), false);
});

for (const [profile, locked] of [["developer", false], ["locked enterprise", true]]) {
  for (const scenario of deletionScenarios) {
    test(`${profile} removes the device through the settings card (${scenario.name})`, async t => {
      const panel = await mountDeviceLifecycle(t, { locked, deleteResponse: scenario.response });
      const { oldDeviceId, deletions, catalogs, polls, remove, status, runtimeMessages } = panel;
      const catalogCount = catalogs.length;
      remove.click();
      await until(() => scenario.message.test(status.textContent), "device removal status");
      assert.deepEqual(deletions, [{ url: `${GATEWAY}/api/pagelens/devices/${oldDeviceId}`, method: "DELETE" }]);
      const request = runtimeMessages.find(message => message.type === FLOW_RELEASE_MESSAGES.REMOVE_DEVICE);
      assert.equal(request?.deviceId, oldDeviceId);
      assertRevokedDeviceUI(panel);
      const revocation = await assertDeviceCleared(panel);
      assert.equal(revocation.reason, "device_removed");
      assert.equal(revocation.serverRemoval.outcome, scenario.outcome);
      assert.equal(revocation.serverRemoval.httpStatus ?? null, scenario.status);
      const remoteRemoved = scenario.outcome === "deleted" || scenario.outcome === "already_absent";
      assert.equal(revocation.serverRemoval.remoteRemoved, remoteRemoved);
      assert.equal(status.dataset.tone, remoteRemoved ? "ok" : "alert");
      assert.equal(catalogs.length, catalogCount);
      assert.deepEqual(polls, [oldDeviceId]);
      if (scenario.outcome === "deleted") {
        assert.deepEqual({ ...revocation.serverRemoval.receipt }, {
          revokedTokenCount: 2, cancelledTaskCount: 3, cleanedBotBindingCount: 5, closedSseCount: 7,
        });
        await t.test("displays the gateway removal counts", () => {
          assert.match(status.textContent, /吊销令牌\s*2.*取消任务\s*3.*清理绑定\s*5/u);
        });
      }
    });
  }

  for (const channel of ["runtime broadcast", "storage change"]) {
    test(`${profile} shows revocation via ${channel} and reconnects with a new identity`, async t => {
      const panel = await mountDeviceLifecycle(t, { locked, deliverBroadcast: channel === "runtime broadcast" });
      const { oldDeviceId, storage, alarms, polls, catalogs, reconnect, remove, banner, status, field, runtimeMessages } = panel;
      if (channel === "runtime broadcast") {
        panel.broadcast({
          type: FLOW_RELEASE_MESSAGES.DEVICE_REVOKED,
          revokedState: { revoked: true, revokedDeviceId: oldDeviceId, gatewayBase: GATEWAY, reason: "device_revoked" },
        });
        assertRevokedDeviceUI(panel);
        // The runtime message alone must render before any persisted revocation arrives.
        const stored = await storage.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
        assert.equal(Object.hasOwn(stored, FLOW_RELEASE_STORAGE_KEYS.revokedState), false);
      }
      const result = await panel.revokeViaPoll();
      assert.equal(result.state, "revoked");
      assertRevokedDeviceUI(panel);
      await assertDeviceCleared(panel);
      assert.deepEqual(polls, [oldDeviceId, oldDeviceId]);

      panel.allowPolling();
      reconnect.click();
      await until(() => status.textContent.includes("已生成新设备 ID 并重新连接")
        && catalogs.some(id => id && id !== oldDeviceId)
        && alarms.has(FLOW_TASK_POLL_ALARM), "new device syncs and schedules polling");
      const stored = await storage.local.get([
        FLOW_RELEASE_STORAGE_KEYS.config, FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_STORAGE_KEYS.revokedState,
      ]);
      const newId = stored[FLOW_RELEASE_DEVICE_ID_KEY];
      assert.match(newId, /^pl-/u);
      assert.notEqual(newId, oldDeviceId);
      assert.equal(stored[FLOW_RELEASE_STORAGE_KEYS.config].deviceId, newId);
      assert.equal(Object.hasOwn(stored, FLOW_RELEASE_STORAGE_KEYS.revokedState), false);
      assert.equal(catalogs.at(-1), newId);
      assert.deepEqual(polls, [oldDeviceId, oldDeviceId, newId]);
      assert.deepEqual(panel.deletions, []);
      assert.equal(runtimeMessages.find(message => message.type === FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE)?.deviceId, newId);
      assert.equal(field("mode").textContent, "远程受控");
      assert.equal(field("count").textContent, "已同步工作流：25");
      assert.ok(field("device").textContent.endsWith(newId));
      assert.equal(banner.hidden, true);
      assert.equal(remove.hidden, false);
      assert.equal(reconnect.hidden, true);
    });
  }
}

test("unlocked local defaults auto-connect and keep the gateway form visible", async t => {
  const calls = [];
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: false,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    request(route, body) {
      calls.push({ route, body });
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "unlocked defaults boot");
  const block = byId("block-flow-release");
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控"
    && calls.some(call => call.route === "catalog"),
    "unlocked defaults connect on startup");
  assert.equal(byId("flow-release-dev-form").hidden, false);
});

test("locked and omitted-lock enterprise packages hide the gateway form", async t => {
  for (const defaults of [
    { enabled: true, locked: true, baseUrl: GATEWAY, trustedPublicKeys: { "fixture-key": "abc" } },
    { enabled: true, baseUrl: GATEWAY, trustedPublicKeys: { "fixture-key": "abc" } },
  ]) {
    const { byId, ready } = mount(t, {
      defaults,
      request(route) {
        if (route === "catalog") return Response.json({ ok: true, flows: [] });
        return Response.json({ ok: true });
      },
    });
    await until(ready, "locked package boot");
    const block = byId("block-flow-release");
    await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "locked package stays remote");
    assert.equal(byId("flow-release-dev-form").hidden, true, JSON.stringify(defaults.locked ?? "omitted"));
    assert.equal(byId("flow-release-device-name").closest("#flow-release-dev-form"), null);
    assert.equal(byId("flow-release-account-slot").closest("#flow-release-dev-form"), null);
    assert.equal(byId("btn-flow-release-save-device").closest("#flow-release-dev-form"), null);
    assert.equal(byId("flow-release-task-polling").closest("#flow-release-dev-form"), null);
    assert.ok(block.querySelector("[data-flow-release=poller]"));
    assert.equal(byId("btn-flow-release-poll-now").closest("#flow-release-dev-form"), null);
  }
});

test("a direct storage overwrite cannot retarget a locked enterprise package", { concurrency: false }, async () => {
  const cases = [
    { name: "locked true", packaged: { locked: true } },
    { name: "omitted locked", packaged: {} },
  ];
  for (const { name, packaged } of cases) {
    const memory = new Map();
    const previousChrome = globalThis.chrome;
    const previousFetch = globalThis.fetch;
    const seen = [];
    globalThis.chrome = {
      runtime: {
        getURL: path => `https://extension.invalid/${path}`,
        getManifest: () => ({ version: "0.12.1" }),
      },
      storage: {
        local: {
          async get(key) {
            return memory.has(key) ? { [key]: memory.get(key) } : {};
          },
          async set(values) {
            for (const [key, value] of Object.entries(values)) memory.set(key, value);
          },
          async remove(key) { memory.delete(key); },
        },
      },
    };
    globalThis.fetch = async url => {
      const href = String(url);
      seen.push(href);
      if (href.endsWith("/flow-release-defaults.json")) {
        return Response.json({
          enabled: true,
          baseUrl: GATEWAY,
          trustedPublicKeys: { "alpha-key": "pub" },
          ...packaged,
        });
      }
      if (href.endsWith("/catalog")) return Response.json({ ok: true, flows: [] });
      return new Response(null, { status: 404 });
    };
    try {
      const release = await createSidepanelFlowRelease();
      await globalThis.chrome.storage.local.set({
        [FLOW_RELEASE_STORAGE_KEYS.config]: {
          enabled: false,
          baseUrl: "https://evil.example",
          trustedPublicKeys: { evil: "pub" },
        },
      });
      const status = await release.getStatus();
      assert.equal(status.enabled, true, name);
      assert.equal(status.lockedByPackagedDefaults, true, name);
      assert.equal(status.baseUrl, GATEWAY, name);
      assert.deepEqual(status.trustedKeyIds, ["alpha-key"], name);
      const catalog = await release.fetchCatalog();
      assert.equal(catalog.mode, "remote", name);
      assert.equal(seen.some(href => href.includes("evil.example")), false, name);
      assert.equal(seen.some(href => href.startsWith(`${GATEWAY}/api/pagelens/flows/catalog`)), true, name);
      const reloaded = await (await createSidepanelFlowRelease()).getStatus();
      assert.equal(reloaded.enabled, true, name);
      assert.equal(reloaded.baseUrl, GATEWAY, name);
      assert.equal(reloaded.trustedKeyIds.includes("evil"), false, name);
    } finally {
      globalThis.chrome = previousChrome;
      globalThis.fetch = previousFetch;
    }
  }
});

test("a gateway 401 shows the login prompt and the ops link on the settings card", async t => {
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    request(route) {
      if (route === "catalog") {
        return new Response("<!doctype html><html><body>请登录</body></html>", {
          status: 401,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      return Response.json({ ok: true });
    },
  });
  await until(ready, "401 boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const link = byId("flow-release-ops-link");
  await until(() => {
    const message = block.querySelector("[data-flow-release=status]").textContent;
    return message.includes("未登录公司网关") && message.includes("打开管理台") && link.hidden === false;
  }, "401 login prompt");
  assert.equal(link.getAttribute("href"), `${GATEWAY}/ai-agent-web/ops`);
  assert.equal(link.hidden, false);
  const message = block.querySelector("[data-flow-release=status]").textContent;
  assert.doesNotMatch(message, /网络不可用|无法读取远程工作流目录/);
});

test("synced catalog with zero entitled flows shows current account scope and entitlement guidance", async t => {
  const { byId, catalog, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: false,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    identity: {
      tenantId: "acme",
      userId: "9001",
      identify: "1",
      clientType: "1",
      clientTypeBucket: "1",
    },
    request(route) {
      if (route === "catalog") return Response.json({ ok: true, flows: [] });
      return Response.json({ ok: true });
    },
  });
  await until(ready, "zero-entitlement boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  await until(() => {
    const accountEl = block.querySelector("[data-flow-release=account]");
    return accountEl && accountEl.hidden === false && accountEl.textContent === "当前账号：acme:9001:1:1";
  }, "settings card shows logged-in account 4-tuple");
  assert.match(block.querySelector("[data-flow-release=status]").textContent, /acme:9001:1:1.*尚未开通工作流/u);
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "catalog opens with zero flows");
  assert.equal(byId("workflow-catalog-status").textContent, "已同步 ai-agent-node · 0 个工作流");
  assert.match(byId("workflow-feature-empty").textContent, /当前账号（acme:9001:1:1）尚未开通工作流/u);
});

test("locked enterprise card saves device identity and reads the bot task poller", async t => {
  const messages = [];
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    request(route) {
      if (route === "catalog") return Response.json({ ok: true, flows: [] });
      return Response.json({ ok: true });
    },
  });
  await until(ready, "device card boot");
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.flowTasks.status") {
      return {
        state: "idle",
        browserVendor: "adspower",
        nextPollAt: Date.parse("2026-12-11T08:00:00.000Z"),
        lastTask: { taskId: "task-1", flowId: "web-page-collector", status: "succeeded" },
      };
    }
    if (message?.type === "pl.flowTasks.pollNow") return { ok: true, task: "task-1" };
    return { ok: true };
  };
  byId("btn-settings").click();
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "locked remote mode");
  assert.equal(byId("flow-release-dev-form").hidden, true);
  assert.equal(byId("flow-release-device-name").placeholder, "如：办公室 Mac / AdsPower-01");
  assert.equal(byId("flow-release-account-slot").placeholder, "如：主号 / 环境01");
  assert.equal(byId("btn-flow-release-save-device").textContent, "保存设备标识");
  assert.equal(byId("btn-flow-release-poll-now").textContent, "立即检查任务");
  byId("flow-release-device-name").value = "办公室 Mac / AdsPower-01";
  byId("flow-release-account-slot").value = "环境01";
  const polling = byId("flow-release-task-polling");
  polling.checked = false;
  polling.dispatchEvent(new view.Event("change", { bubbles: true }));
  let savedPolling;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const stored = await view.chrome.storage.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
    savedPolling = stored[FLOW_RELEASE_STORAGE_KEYS.config]?.taskPollingEnabled;
    if (savedPolling === false) break;
    await delay(10);
  }
  assert.equal(savedPolling, false);
  byId("btn-flow-release-save-device").click();
  await until(() => block.querySelector("[data-flow-release=status]").textContent.includes("已保存设备标识"), "device identity saved");
  const stored = await view.chrome.storage.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
  const config = stored[FLOW_RELEASE_STORAGE_KEYS.config];
  assert.equal(config.deviceName, "办公室 Mac / AdsPower-01");
  assert.equal(config.accountSlot, "环境01");
  assert.equal(config.taskPollingEnabled, false);
  byId("btn-flow-release-poll-now").click();
  const poller = block.querySelector("[data-flow-release=poller]");
  await until(() => poller.textContent.includes("adspower") && poller.textContent.includes("web-page-collector"), "poller status");
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.status"), true);
  view.chrome.runtime.sendMessage = async () => ({ state: "backoff", lastError: "http_400 invalid_device" });
  await until(() => !byId("btn-flow-release-poll-now").disabled, "previous check finished");
  byId("btn-flow-release-poll-now").click();
  await until(() => poller.textContent.includes("HTTP 400 invalid_device"), "failed poll exposes diagnostic code");
});

test("Bot industry loads on demand, preserves a saved code, and resyncs only when changed", async t => {
  let loads = 0;
  const catalogs = [];
  const { byId, ready } = mount(t, {
    defaults: { enabled: true, locked: true, baseUrl: GATEWAY, industryCode: "77" },
    industries() {
      if (++loads === 1) return new Response(null, { status: 503 });
      return Response.json({ editions: [
        { value: "0-88", label: "智能制造" },
        { value: "0-99", label: "已停用", enabled: false },
      ] });
    },
    identity: init => Response.json({
      tenantId: "acme", userId: "123", identify: 1,
      clientType: init.headers["x-industry-code"] ? `0-${init.headers["x-industry-code"]}` : "0",
    }),
    request(route, body, init) {
      if (route === "catalog") catalogs.push(init.headers["x-industry-code"]);
      return Response.json({ ok: true, flows: [] });
    },
  });
  await until(ready, "Bot industry settings");
  byId("btn-settings").click();
  const select = byId("flow-release-industry-code");
  const load = byId("btn-flow-release-load-industries");
  const save = byId("btn-flow-release-save-device");
  const account = byId("block-flow-release").querySelector("[data-flow-release=account]");
  const storage = select.ownerDocument.defaultView.chrome.storage.local;
  const readCode = async () => (await storage.get(FLOW_RELEASE_STORAGE_KEYS.config))[FLOW_RELEASE_STORAGE_KEYS.config].industryCode;
  await until(() => select.value === "77" && account.textContent.includes("acme:123:1:0-77"), "restore without requesting industry list");
  assert.equal(loads, 0);
  assert.equal(select.options[0].value, "");
  assert.equal(select.closest("#flow-release-dev-form"), null);
  const initialCalls = catalogs.length;
  save.click();
  await until(() => !save.disabled, "save before loading");
  assert.equal(await readCode(), "77");
  assert.equal(catalogs.length, initialCalls);
  load.click();
  await until(() => !load.disabled, "industry list error");
  assert.match(byId("flow-release-industry-hint").textContent, /503/);
  assert.equal(select.value, "77");
  load.click();
  await until(() => !load.disabled, "industry list retry");
  assert.equal(select.value, "77");
  assert.equal(select.querySelector('[value="88"]').textContent, "智能制造");
  assert.equal(select.querySelector('[value="99"]'), null);
  select.value = "88";
  save.click();
  await until(() => !save.disabled && account.textContent.includes("acme:123:1:0-88"), "industry sync");
  assert.equal(await readCode(), "88");
  assert.equal(catalogs.at(-1), "88");
  assert.equal(select.value, "88");
  select.value = "";
  save.click();
  await until(() => !save.disabled && account.textContent.includes("acme:123:1:0"), "restore gateway default");
  assert.equal(await readCode(), "");
  assert.equal(catalogs.at(-1), undefined);
  assert.equal(loads, 2);
});

test("XHS collection accepts the new enterprise user's first decision and retains the previous user's replay guard", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const first = "90071992547409931";
  let userId = first;
  let pack = await signedPack(privateKey, "1.1.0", 42, 2);
  const requests = [];
  let downloads = 0;
  const { ready, byId, catalog, selectPlatform } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    identity: () => Response.json({ tenantId: "acme", userId, identify: 1, clientType: 0 }),
    request(route, body) {
      const flow = { flow_id: FLOW_ID, decision: "allow", version: "1.1.0" };
      if (route === "catalog") return Response.json({ flows: [flow] });
      if (route === "resolve") {
        requests.push(body);
        return Response.json({ flows: [{
          ...flow, release: pack.envelope, offline_policy: "fail_closed",
          unchanged: body.flows[0].have_sha256 === pack.envelope.contentSha256,
        }] });
      }
      if (route === "payload") {
        downloads++;
        return Response.json({ payload: pack.payload });
      }
      assert.equal(route, "report");
      return Response.json({ ok: true });
    },
  });
  await until(ready, "enterprise startup");
  byId("btn-ptc-flow").click();
  await until(() => catalog.open && catalog.querySelector('[data-workflow="xhs-lead-discovery"]'), "XHS catalog");
  selectPlatform("xiaohongshu");
  catalog.querySelector('[data-workflow="xhs-lead-discovery"]').click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "first user opens the flow");
  userId = "90071992547409932";
  pack = await signedPack(privateKey, "1.1.0", 1, 2);
  byId("xhs-max-notes").value = "8";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.1.0") && !byId("xhs-collect").disabled,
    "new user accepts serial 1 and clamps maxNotes");
  assert.equal(byId("xhs-max-notes").value, "2");
  assert.equal(downloads, 2);
  assert.equal(requests[1].flows[0].have_sha256, undefined);
  userId = first;
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("旧决定被重放") && !byId("xhs-collect").disabled,
    "first user still rejects serial 1");
  assert.equal(requests.length, 3);
  assert.equal(requests[2].flows[0].have_sha256, pack.envelope.contentSha256);
  assert.ok(requests.every(r => r.account_slot === "fixture-slot" && r.device_id === "fixture-device"));
});

test("XHS read-only flow rechecks signed rules, clamps maxNotes with params_cap, strips outreach caps, and locks CRM to the enterprise gateway", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let pack = await signedPack(privateKey, "1.1.0", 1, 6, FLOW_ID, { noteCard: ".fixture-note-v1" });
  let paramsCap = {
    maxNotes: 4,
    allowLiveSend: true,
    allowPrefill: true,
    maxPerRun: 5,
    tier: "pro",
    dmPerHour: 2,
    commentPerDay: 10,
  };
  let revoked = false;
  let offline = false;
  let resolves = 0;
  let payloads = 0;
  const { ready, byId, catalog, selectPlatform } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    identity: () => Response.json({ tenantId: "acme", userId: "9001", identify: "1", clientType: "0" }),
    request(route, body) {
      const flow = { flow_id: FLOW_ID, decision: "allow", version: pack.envelope.version };
      if (route === "catalog") return Response.json({ flows: [flow] });
      if (route === "resolve") {
        resolves++;
        if (offline) throw new Error("gateway disconnected");
        if (revoked) return Response.json({ flows: [{ flow_id: FLOW_ID, decision: "deny_entitlement" }] });
        return Response.json({ flows: [{
          ...flow, release: pack.envelope, params_cap: paramsCap, offline_policy: "cache_ttl", ttl_sec: 600,
          unchanged: body.flows[0].have_sha256 === pack.envelope.contentSha256,
        }] });
      }
      if (route === "payload") {
        payloads++;
        return Response.json({ payload: pack.payload });
      }
      assert.equal(route, "report");
      return Response.json({ ok: true });
    },
  });
  await until(ready, "enterprise startup");
  const view = catalog.ownerDocument.defaultView;
  const { tabs, scripting, storage } = view.chrome;
  const lead = {
    userId: "5de000000000000001234567", nickname: "样例用户", tier: "high",
    role: "commenter", sourceNoteTitle: "天哪，跨境电商运营用 AI 居然这么简单",
    sourceNoteUrl: "https://www.xiaohongshu.com/explore/5de000000000000001234568",
    commentExcerpt: "教我我给钱", aiAnalyzed: true, intentScore: 80,
    matchReason: "表达付费学习意愿", painPoint: "缺少运营实操经验", suggestedAngle: "推荐定制教学服务",
  };
  await storage.local.set({ [XHS_LAST_REPORT_KEY]: { leads: [lead] } });

  const crmRequests = [];
  view.fetch = async (url, init) => {
    const href = String(url);
    if (href === `${GATEWAY}/api/crm/leads/import`) {
      const body = JSON.parse(init.body);
      crmRequests.push({ href, body });
      return Response.json({
        ok: true,
        data: {
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: lead.userId, id: "crm-lead-1", action: "created" }],
        },
      });
    }
    throw new Error(`Unexpected external fetch: ${href}`);
  };

  let active = { id: 23, windowId: 1, url: "https://www.xiaohongshu.com/explore", status: "complete", active: true };
  let scriptMode = "topics";
  tabs.get = async id => (id === active.id ? active : null);
  tabs.query = async () => [active];
  tabs.create = t.mock.fn(async options => (active = { id: 42, status: "complete", ...options }));
  scripting.executeScript = t.mock.fn(async ({ target }) => {
    assert.equal(target.tabId, 23);
    if (scriptMode === "topics") {
      return [{
        result: {
          ok: true,
          url: active.url,
          loggedIn: true,
          hotTopics: [{ topic: "AI选品", count: 3 }],
          warnings: [],
        },
      }];
    }
    return [{ result: null }];
  });

  byId("btn-ptc-flow").click();
  await until(() => catalog.open && catalog.querySelector('[data-workflow="xhs-lead-discovery"]'), "XHS catalog");
  selectPlatform("xiaohongshu");
  catalog.querySelector('[data-workflow="xhs-lead-discovery"]').click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "XHS flow ready");

  assert.equal(resolves, 1);
  assert.equal(payloads, 1);
  for (const removedId of [
    "xhs-channel",
    "xhs-real-send-toggle",
    "xhs-live-confirm",
    "xhs-run-outreach",
    "xhs-outreach-preview",
    "xhs-fill-dm-draft",
    "xhs-templates",
  ]) {
    assert.equal(byId(removedId), null, removedId);
  }
  assert.equal(byId("xhs-crm-config-toggle").hidden, true);
  assert.match(byId("xhs-crm-lock-hint").textContent, new RegExp(GATEWAY.replaceAll(".", "\\.")));
  assert.equal(byId("xhs-open-crm").hidden, false);
  assert.ok(byId("xhs-open-crm").getAttribute("href").startsWith(`${GATEWAY}/`));

  // Hot topic fetch rechecks signed rules and reads the current XHS page read-only.
  scriptMode = "topics";
  byId("xhs-fetch-topics").click();
  await until(() => byId("xhs-hot-topics").textContent.includes("AI选品") && !byId("xhs-collect").disabled,
    "read-only hot topics fetch");
  assert.equal(resolves, 2);
  assert.equal(payloads, 1);

  // params_cap.maxNotes (4) clamps tighter than payload.limits.maxNotes (6), while legacy outreach keys are ignored.
  scriptMode = "stop-collect";
  byId("xhs-max-notes").value = "8";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.1.0") && !byId("xhs-collect").disabled,
    "params_cap narrows maxNotes on collection");
  assert.equal(byId("xhs-max-notes").value, "4");
  assert.equal(resolves, 3);
  assert.equal(payloads, 1);

  // A newer signed release with tighter payload.limits.maxNotes (3) downloads and clamps further.
  pack = await signedPack(privateKey, "1.2.0", 2, 3, FLOW_ID, { noteCard: ".fixture-note-v2" });
  paramsCap = { maxNotes: 5, allow_live_send: true, allow_prefill: false };
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.2.0") && !byId("xhs-collect").disabled,
    "updated signed release narrows maxNotes to 3");
  assert.equal(byId("xhs-max-notes").value, "3");
  assert.equal(resolves, 4);
  assert.equal(payloads, 2);

  // Read-only collection can use the verified cache_ttl payload offline while preserving its maxNotes clamp.
  offline = true;
  byId("xhs-max-notes").value = "7";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.2.0") && !byId("xhs-collect").disabled,
    "offline read-only fallback uses verified cache_ttl payload");
  assert.equal(byId("xhs-max-notes").value, "3");
  assert.equal(resolves, 5);
  assert.equal(payloads, 2);

  // Revoking entitlement blocks both topics and collection before executing scripts, and persists fail-closed offline.
  offline = false;
  revoked = true;
  const scriptCallsBeforeRevoke = scripting.executeScript.mock.callCount();
  byId("xhs-fetch-topics").click();
  await until(() => byId("xhs-status").textContent.includes("未开通此工作流") && !byId("xhs-collect").disabled,
    "revoked entitlement blocks topic read");
  assert.equal(scripting.executeScript.mock.callCount(), scriptCallsBeforeRevoke);
  offline = true;
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").hasAttribute("data-error") && !byId("xhs-collect").disabled,
    "revoked decision blocks offline cache reuse");
  assert.equal(scripting.executeScript.mock.callCount(), scriptCallsBeforeRevoke);

  // CRM upload goes directly to the locked enterprise gateway without opening any XHS tab or writing outreach state.
  offline = false;
  revoked = false;
  byId("xhs-upload-crm").click();
  await until(() => byId("xhs-status").textContent.includes("已上传 1 位用户到 CRM") && !byId("xhs-collect").disabled,
    "CRM upload completes against locked enterprise gateway");
  assert.equal(crmRequests.length, 1);
  assert.equal(crmRequests[0].body.leads.length, 1);
  assert.equal(crmRequests[0].body.leads[0].userId, lead.userId);
  assert.equal(crmRequests[0].body.leads[0].outreach, null);
  assert.match(byId("xhs-lead-list").textContent, /已入 CRM/);
  assert.equal(tabs.create.mock.callCount(), 0);

  const saved = await storage.local.get([XHS_LAST_REPORT_KEY, "pagelens.xhs.outreachLedger.v1"]);
  assert.equal(saved["pagelens.xhs.outreachLedger.v1"], undefined);
  assert.equal(saved[XHS_LAST_REPORT_KEY].leads[0].crmLeadId, "crm-lead-1");
});
