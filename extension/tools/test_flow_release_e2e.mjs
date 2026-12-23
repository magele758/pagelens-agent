import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { createSidepanelFlowRelease, FLOW_RELEASE_DEVICE_ID_KEY } from "../lib/flow-release/index.js";
import {
  FLOW_ID,
  GATEWAY,
  MANAGED_FLOW_IDS,
  grantHostPermissionOnRequest,
  managedCatalogResponse,
  mount,
  signedPack,
  until,
} from "./flow-release-e2e-harness.mjs";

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
  assert.match(byId("merchant-update").textContent, /0\.12\.2.*新版安装包.*重新加载/);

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

test("quick connect stays available while the relay drawer stays closed", async t => {
  const direct = mount(t, {
    request() { return Response.json({ ok: true, flows: [] }); },
  });
  await until(direct.ready, "direct quick connect shell");
  direct.byId("btn-settings").click();
  const directBlock = direct.byId("block-flow-release");
  await until(() => directBlock.querySelector("[data-flow-release=mode]").textContent === "待连接网关", "direct disconnected");
  assert.equal(direct.byId("btn-flow-release-quick-connect").hidden, false);
  assert.equal(direct.byId("flow-release-dev-form").hidden, false);
  assert.equal(direct.byId("btn-flow-release-quick-connect").textContent, "一键连接并开启 Bot 接单");
  assert.equal(direct.byId("flow-release-relay-drawer").open, false);
  assert.equal(directBlock.querySelector("[data-flow-relay=install-guide]").open, false);
  assert.doesNotMatch(directBlock.querySelector("[data-flow-release=quick-status]").textContent, /install-native-host/);

  const locked = mount(t, {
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
  await until(locked.ready, "locked quick connect shell");
  locked.byId("btn-settings").click();
  const lockedBlock = locked.byId("block-flow-release");
  await until(() => lockedBlock.querySelector("[data-flow-release=mode]").textContent === "远程受控", "locked remote shell");
  assert.equal(locked.byId("flow-release-dev-form").hidden, true);
  assert.equal(locked.byId("btn-flow-release-quick-connect").hidden, false);
  assert.equal(locked.byId("btn-flow-release-quick-connect").closest("#flow-release-dev-form"), null);
  assert.equal(locked.byId("flow-release-relay-drawer").open, false);
  assert.equal(lockedBlock.querySelector("[data-flow-relay=install-guide]").open, false);
  assert.doesNotMatch(lockedBlock.querySelector("[data-flow-release=quick-status]").textContent, /install-native-host/);
});

test("quick connect on a locked package polls directly without relay pairing", async t => {
  const calls = [];
  const messages = [];
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route, _body, init) {
      calls.push({ route, method: init?.method || "GET" });
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "locked quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "locked remote");
  const catalogsBefore = calls.filter(call => call.route === "catalog").length;
  const polling = byId("flow-release-task-polling");
  polling.checked = false;
  polling.dispatchEvent(new view.Event("change", { bubbles: true }));
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const stored = await view.chrome.storage.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
    if (stored[FLOW_RELEASE_STORAGE_KEYS.config]?.taskPollingEnabled === false) break;
    await delay(10);
  }
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.flowTasks.status") {
      return { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null };
    }
    if (message?.type === "pl.flowTasks.pollNow") return { ok: true };
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.setEnabled") {
      return {
        ok: true,
        value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 },
      };
    }
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-connect]")?.dataset.connected === "true"
    && messages.some(message => message?.type === "pl.flowTasks.pollNow"), "locked quick connect online");
  assert.equal(calls.some(call => call.route === "keys" && call.method === "POST"), true);
  assert.ok(calls.filter(call => call.route === "catalog").length > catalogsBefore);
  const stored = await view.chrome.storage.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
  assert.equal(stored[FLOW_RELEASE_STORAGE_KEYS.config].taskPollingEnabled, true);
  assert.equal(byId("flow-release-task-polling").checked, true);
  assert.equal(messages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(messages.some(message => message?.type === "pl.relay.setEnabled"), false);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.match(block.querySelector("[data-flow-release=quick-status]").textContent, /已一键连接/);
  assert.match(block.querySelector("[data-flow-release=quick-status]").textContent, /无需安装命令行或配对码/);
  assert.equal(byId("btn-flow-release-quick-connect").textContent, "重新检查连接");
  assert.equal(byId("btn-flow-release-quick-connect").disabled, false);
  assert.equal(byId("flow-release-relay-drawer").open, false);
  assert.equal(block.querySelector("[data-flow-relay=install-guide]").open, false);
});

test("quick connect opens the ops login page when the gateway returns 401", async t => {
  const opened = [];
  const { byId, ready } = mount(t, {
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return new Response("请登录", { status: 401, headers: { "content-type": "text/html" } });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "quick connect auth boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "待连接网关", "auth case starts disconnected");
  view.chrome.tabs.create = async (options) => {
    opened.push(String(options?.url || ""));
    return { id: 3 };
  };
  byId("flow-release-base-url").value = GATEWAY;
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-status]").textContent.includes("尚未登录公司工作台"), "login guidance");
  assert.equal(byId("flow-release-ops-link").hidden, false);
  assert.equal(byId("flow-release-ops-link").getAttribute("href"), `${GATEWAY}/ai-agent-web/ops`);
  assert.deepEqual(opened, [`${GATEWAY}/ai-agent-web/ops`]);
  assert.equal(byId("flow-release-relay-drawer").open, false);
  assert.equal(block.querySelector("[data-flow-relay=install-guide]").open, false);
  assert.doesNotMatch(block.querySelector("[data-flow-release=quick-status]").textContent, /install-native-host/);
  assert.doesNotMatch(block.querySelector("[data-flow-release=status]").textContent, /install-native-host/);
  assert.equal(byId("btn-flow-release-quick-connect").disabled, false);
  assert.equal(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, undefined);
});

test("quick connect turns off a broken local relay and polls the gateway directly", async t => {
  const calls = [];
  const messages = [];
  let relay = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    mode: "direct",
    browserCount: 0,
    bootstrapError: "native_host_missing",
    lastError: "",
  };
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route) {
      calls.push(route);
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "broken relay quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "broken relay remote");
  await view.chrome.storage.local.set({ "pagelens.relay.status.v1": relay });
  await until(() => byId("flow-release-relay-enabled").checked === true, "broken relay switch is on");
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.relay.setEnabled") {
      relay = {
        enabled: Boolean(message.enabled),
        connected: false,
        state: message.enabled ? "error" : "disabled",
        role: "direct",
        mode: "direct",
        browserCount: 0,
        bootstrapError: message.enabled ? "native_host_missing" : "",
        lastError: "",
      };
      return { ok: true, value: relay };
    }
    if (message?.type === "pl.relay.status") return { ok: true, value: relay };
    if (message?.type === "pl.flowTasks.status") return { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null };
    if (message?.type === "pl.flowTasks.pollNow") return { ok: true };
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => messages.some(message => message?.type === "pl.flowTasks.pollNow")
    && block.querySelector("[data-flow-release=quick-connect]")?.dataset.connected === "true", "direct poll after relay disable");
  const types = messages.map(message => message?.type);
  assert.ok(types.indexOf("pl.relay.setEnabled") >= 0);
  assert.ok(types.indexOf("pl.flowTasks.pollNow") > types.indexOf("pl.relay.setEnabled"));
  assert.equal(messages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(byId("flow-release-relay-enabled").checked, false);
  assert.match(block.querySelector("[data-flow-release=quick-status]").textContent, /已一键连接/);
  assert.equal(byId("flow-release-relay-drawer").open, false);
  assert.equal(block.querySelector("[data-flow-relay=install-guide]").open, false);
  assert.equal(calls.includes("keys"), true);
});

test("quick connect recovers a revoked device and reconnects", async t => {
  const messages = [];
  const { byId, ready } = mount(t, {
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "revoked quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "待连接网关", "revoked case starts disconnected");
  await view.chrome.storage.local.set({
    [FLOW_RELEASE_STORAGE_KEYS.revokedState]: {
      revoked: true,
      reason: "device_revoked",
      gatewayBase: GATEWAY,
      revokedDeviceId: "pl-revoked-device",
    },
  });
  await until(() => block.querySelector("[data-flow-release=revoked-banner]").hidden === false, "revoked banner");
  const deviceBefore = block.querySelector("[data-flow-release=device]").textContent;
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.flowTasks.status") return { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null };
    if (message?.type === "pl.flowTasks.pollNow") return { ok: true };
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.setEnabled") {
      return { ok: true, value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
    }
    return { ok: true };
  };
  byId("flow-release-base-url").value = GATEWAY;
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-connect]")?.dataset.connected === "true"
    && block.querySelector("[data-flow-release=revoked-banner]").hidden === true, "revoked device reconnected");
  assert.notEqual(block.querySelector("[data-flow-release=device]").textContent, deviceBefore);
  assert.match(block.querySelector("[data-flow-release=device]").textContent, /pl-/);
  assert.match(block.querySelector("[data-flow-release=quick-status]").textContent, /已一键连接/);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.equal(messages.some(message => message?.type === "pl.relay.pair"), false);
  const revoked = await view.chrome.storage.local.get(FLOW_RELEASE_STORAGE_KEYS.revokedState);
  assert.equal(revoked[FLOW_RELEASE_STORAGE_KEYS.revokedState], undefined);
  const stored = await view.chrome.storage.local.get(FLOW_RELEASE_STORAGE_KEYS.config);
  assert.equal(stored[FLOW_RELEASE_STORAGE_KEYS.config].taskPollingEnabled, true);
});

test("quick connect guides login when pollNow returns 401 instead of a green success", async t => {
  const opened = [];
  const messages = [];
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "poll 401 quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "poll 401 remote");
  view.chrome.tabs.create = async (options) => {
    opened.push(String(options?.url || ""));
    return { id: 11 };
  };
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.flowTasks.pollNow") {
      return { ok: false, code: "auth_required", status: 401, state: "auth_required", lastError: "auth_required" };
    }
    if (message?.type === "pl.flowTasks.status") {
      return { state: "auth_required", lastError: "auth_required", status: 401, code: "auth_required" };
    }
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.getStatus" || message?.type === "pl.relay.setEnabled") {
      return { ok: true, value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
    }
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-status]").textContent.includes("尚未登录公司工作台"), "poll 401 login guidance");
  assert.equal(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.equal(byId("flow-release-ops-link").hidden, false);
  assert.equal(byId("flow-release-ops-link").getAttribute("href"), `${GATEWAY}/ai-agent-web/ops`);
  assert.deepEqual(opened, [`${GATEWAY}/ai-agent-web/ops`]);
  assert.equal(byId("btn-flow-release-quick-connect").textContent, "一键连接并开启 Bot 接单");
  assert.equal(byId("btn-flow-release-quick-connect").disabled, false);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.doesNotMatch(block.querySelector("[data-flow-release=quick-status]").textContent, /已一键连接/);
  assert.equal(byId("flow-release-relay-drawer").open, false);
});

test("quick connect sends unconditional relay disable and switches cleanly to direct polling", async t => {
  const messages = [];
  let relay = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    mode: "direct",
    browserCount: 0,
    bootstrapError: "native_host_missing",
    lastError: "",
  };
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "relay race quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "relay race remote");
  await view.chrome.storage.local.set({ "pagelens.relay.status.v1": relay });
  await until(() => byId("flow-release-relay-enabled").checked === true, "stale broken relay switch");
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.relay.setEnabled") {
      relay = {
        enabled: false,
        connected: false,
        state: "disabled",
        role: "direct",
        mode: "direct",
        browserCount: 0,
      };
      return { ok: true, value: relay };
    }
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.getStatus") {
      return { ok: true, value: relay };
    }
    if (message?.type === "pl.flowTasks.status") return { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null };
    if (message?.type === "pl.flowTasks.pollNow") return { ok: true };
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => messages.some(message => message?.type === "pl.relay.setEnabled")
    && byId("flow-release-relay-enabled").checked === false
    && block.querySelector("[data-flow-relay=state]")?.textContent === "未启用", "direct mode restored");
  const disable = messages.find(message => message?.type === "pl.relay.setEnabled");
  assert.equal(disable?.type, "pl.relay.setEnabled");
  assert.equal(disable?.enabled, false);
  assert.equal(Object.hasOwn(disable, "ifDisconnected"), false);
  assert.equal(byId("flow-release-relay-enabled").checked, false);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.equal(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, "true");
});

test("quick connect waits for the saveConfig poll overlap and never paints green on 401", async t => {
  const opened = [];
  const messages = [];
  const quickTexts = [];
  let releasePoll;
  const pollGate = new Promise(resolve => { releasePoll = resolve; });
  let settled = false;
  const authPoll = {
    ok: false,
    code: "auth_required",
    status: 401,
    state: "auth_required",
    lastError: "auth_required",
  };
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "overlap quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "overlap remote");
  const quick = block.querySelector("[data-flow-release=quick-status]");
  const status = block.querySelector("[data-flow-release=status]");
  const observer = new view.MutationObserver(() => {
    quickTexts.push(quick.textContent, status.textContent);
  });
  observer.observe(block, { subtree: true, characterData: true, childList: true });
  view.chrome.tabs.create = async (options) => {
    opened.push(String(options?.url || ""));
    return { id: 21 };
  };
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.flowTasks.configChanged") return { ok: true };
    if (message?.type === "pl.flowTasks.pollNow") {
      if (message.waitForInFlight === true) {
        await pollGate;
        settled = true;
        return authPoll;
      }
      return { ok: true, busy: true, skipped: true };
    }
    if (message?.type === "pl.flowTasks.status") {
      if (!settled) return { state: "polling", lastError: "", lastPollAt: 0, lastTask: null };
      return { state: "auth_required", lastError: "auth_required", status: 401, code: "auth_required" };
    }
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.getStatus" || message?.type === "pl.relay.setEnabled") {
      return { ok: true, value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
    }
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => messages.some(message => message?.type === "pl.flowTasks.pollNow"), "overlap poll requested");
  const pollMessage = messages.find(message => message?.type === "pl.flowTasks.pollNow");
  assert.equal(pollMessage.waitForInFlight, true);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.configChanged"), true);
  assert.ok(messages.findIndex(message => message?.type === "pl.flowTasks.configChanged")
    < messages.findIndex(message => message?.type === "pl.flowTasks.pollNow"));
  assert.equal(byId("btn-flow-release-quick-connect").disabled, true);
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  assert.notEqual(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, "true");
  releasePoll();
  await until(() => quick.textContent.includes("尚未登录公司工作台"), "overlap 401 login");
  assert.equal(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.equal(byId("flow-release-ops-link").hidden, false);
  assert.equal(byId("flow-release-ops-link").getAttribute("href"), `${GATEWAY}/ai-agent-web/ops`);
  assert.deepEqual(opened, [`${GATEWAY}/ai-agent-web/ops`]);
  assert.equal(byId("btn-flow-release-quick-connect").disabled, false);
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  assert.doesNotMatch(status.textContent, /已一键连接/);
  assert.equal(quickTexts.some(text => /已一键连接/.test(text)), false);
  observer.disconnect();
});

test("quick connect stays neutral when an older pollNow is still skipped and has no settled success", async t => {
  const opened = [];
  const messages = [];
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "skipped quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "skipped remote");
  view.chrome.tabs.create = async (options) => {
    opened.push(String(options?.url || ""));
    return { id: 22 };
  };
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.flowTasks.pollNow") return { ok: true, busy: true, skipped: true };
    if (message?.type === "pl.flowTasks.status") {
      return { state: "idle", lastError: "", lastPollAt: 0, lastTask: null };
    }
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.getStatus" || message?.type === "pl.relay.setEnabled") {
      return { ok: true, value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
    }
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-status]").textContent
    === "连接配置已保存，正在等待轮询确认登录状态…", "skipped poll stays neutral");
  assert.equal(block.querySelector("[data-flow-release=status]").textContent, "连接配置已保存，正在等待轮询确认登录状态…");
  assert.equal(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, "false");
  assert.equal(opened.length, 0);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow" && message.waitForInFlight === true), true);
  assert.doesNotMatch(block.querySelector("[data-flow-release=quick-status]").textContent, /已一键连接/);
  assert.doesNotMatch(block.querySelector("[data-flow-release=status]").textContent, /已一键连接/);
});

test("quick connect disables an online local relay and switches to direct polling", async t => {
  const messages = [];
  let relay = {
    enabled: true,
    connected: true,
    state: "connected",
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    browserCount: 1,
  };
  const { byId, ready } = mount(t, {
    defaults: {
      enabled: true,
      locked: true,
      baseUrl: GATEWAY,
      trustedPublicKeys: { "fixture-key": "abc" },
    },
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({
          keys: [{ keyId: "fixture-key", publicKey: "fixture-public-key", status: "active" }],
        });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "healthy relay quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "远程受控", "healthy relay remote");
  await view.chrome.storage.local.set({ "pagelens.relay.status.v1": relay });
  await until(() => byId("flow-release-relay-enabled").checked === true, "healthy relay switch is on");
  view.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message?.type === "pl.relay.setEnabled" && message.enabled === false) {
      relay = {
        enabled: false,
        connected: false,
        state: "disabled",
        role: "direct",
        mode: "direct",
        browserCount: 0,
      };
      return { ok: true, value: relay };
    }
    if (message?.type === "pl.flowTasks.pollNow") {
      return { ok: true };
    }
    if (message?.type === "pl.flowTasks.status") {
      return { state: "idle", mode: "direct", lastError: "", lastPollAt: Date.now(), lastTask: null };
    }
    if (message?.type === "pl.relay.status" || message?.type === "pl.relay.getStatus") {
      return { ok: true, value: relay };
    }
    return { ok: true };
  };
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-status]").textContent
    === "已一键连接，可直接接收 Bot 任务（无需安装命令行或配对码）。", "direct quick connect");
  assert.equal(block.querySelector("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(byId("btn-flow-release-quick-connect").textContent, "重新检查连接");
  assert.equal(byId("flow-release-relay-enabled").checked, false);
  const disable = messages.find(message => message?.type === "pl.relay.setEnabled");
  assert.equal(disable?.type, "pl.relay.setEnabled");
  assert.equal(disable?.enabled, false);
  assert.equal(Object.hasOwn(disable, "ifDisconnected"), false);
  assert.equal(messages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.doesNotMatch(block.querySelector("[data-flow-release=quick-status]").textContent, /正在等待轮询确认登录状态/);
});

test("quick connect opens the ops login page when CGW returns HTTP 200 code -702 on /flows/keys", async t => {
  const opened = [];
  const { byId, ready } = mount(t, {
    permissions: grantHostPermissionOnRequest,
    request(route) {
      if (route === "keys") {
        return Response.json({ success: false, code: -702, msg: "token expired" }, { status: 200 });
      }
      if (route === "catalog") return managedCatalogResponse();
      return Response.json({ ok: true });
    },
  });
  await until(ready, "cgw -702 quick connect boot");
  byId("btn-settings").click();
  const block = byId("block-flow-release");
  const view = block.ownerDocument.defaultView;
  await until(() => block.querySelector("[data-flow-release=mode]").textContent === "待连接网关", "disconnected start");
  view.chrome.tabs.create = async (options) => {
    opened.push(String(options?.url || ""));
    return { id: 33 };
  };
  byId("flow-release-base-url").value = GATEWAY;
  byId("btn-flow-release-quick-connect").click();
  await until(() => block.querySelector("[data-flow-release=quick-status]").textContent.includes("尚未登录公司工作台"), "cgw -702 login guidance");
  assert.equal(byId("flow-release-ops-link").hidden, false);
  assert.equal(byId("flow-release-ops-link").getAttribute("href"), `${GATEWAY}/ai-agent-web/ops`);
  assert.deepEqual(opened, [`${GATEWAY}/ai-agent-web/ops`]);
  assert.doesNotMatch(block.querySelector("[data-flow-release=quick-status]").textContent, /签名公钥/);
});
