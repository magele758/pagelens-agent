import assert from "node:assert/strict";
import { generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM, VirtualConsole } from "jsdom";
import { browserFixture } from "../../scripts/bombadil/browser-fixture.mjs";
import { XHS_LAST_REPORT_KEY } from "../flows/xiaohongshu/runtime.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { hashPayload } from "../lib/flow-release/verify.js";

const FLOW_ID = "xhs-lead-discovery";
const GATEWAY = "https://release.fixture.invalid";
const html = await browserFixture("panel");

async function until(check, label) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(label);
}

function mount(t, { defaults, request }) {
  const errors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", error => errors.push(error));
  const dom = new JSDOM(html, {
    url: "https://fixture.invalid/", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(window) {
      Object.assign(window, { TextEncoder, TextDecoder, structuredClone });
      Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
      window.HTMLElement.prototype.scrollIntoView = () => {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      // The normal panel fixture supplies Chrome APIs. Add the enterprise profile and gateway responses.
      let runtime, storage, fixtureFetch;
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
              [FLOW_RELEASE_STORAGE_KEYS.config]: { deviceId: "fixture-device", accountSlot: "fixture-slot" },
              [XHS_LAST_REPORT_KEY]: { leads: [{ userId: "fixture-lead", nickname: "样例用户", tier: "high" }] },
            });
          },
        },
      });
      Object.defineProperty(window, "fetch", {
        set: fn => { fixtureFetch = fn; },
        get: () => async (url, init) => {
          if (url === "https://extension.invalid/flow-release-defaults.json") {
            return defaults ? Response.json(defaults) : new Response(null, { status: 404 });
          }
          if (String(url).startsWith(`${GATEWAY}/api/pagelens/flows/`)) {
            return request?.(String(url).split("/").at(-1), JSON.parse(init.body));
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
    ready: () => document.documentElement.dataset.pagelensWired === "1",
  };
}

async function signedPack(key, version, serial, maxNotes) {
  const payload = {
    flowId: FLOW_ID,
    implVersion: "1.0.0",
    selectors: { noteCard: ".fixture-note" },
    copy: { templates: ["你好，想进一步交流你的经验。"] },
    limits: { maxNotes },
  };
  const { sha256, sizeBytes } = await hashPayload(payload);
  const envelope = {
    flowId: FLOW_ID, version, channel: "prod", schemaVersion: 1, contentSha256: sha256, sizeBytes,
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
    { flow_id: FLOW_ID, decision: "allow", title: "小红书只读试点" },
    { flow_id: "campaign-data", decision: "deny_shell_too_old" },
    { flow_id: "product-listing", decision: "deny_entitlement" },
    { flow_id: "unknown-remote-flow", decision: "allow" },
  ];
  const calls = [];
  const called = route => calls.filter(call => call.route === route);
  let shellUpdate = null;
  let catalogOffline = false;
  let denial = "";
  let tampered = false;
  const { byId, catalog, selectPlatform, activateTab, ready } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    request(route, body) {
      calls.push({ route, body });
      if (route === "catalog") {
        if (catalogOffline) throw new Error("gateway disconnected");
        return Response.json({ flows, shell_update: shellUpdate });
      }
      if (route === "resolve") {
        const [flow] = body.flows;
        return Response.json({ flows: [{
          flow_id: flow.flow_id,
          decision: denial || "allow",
          release: pack.envelope,
          unchanged: flow.have_sha256 === pack.envelope.contentSha256,
          offline_policy: "fail_closed",
          params_cap: { allowPrefill: true, allowLiveSend: true },
        }] });
      }
      if (route === "payload") {
        return Response.json({ payload: tampered ? { ...pack.payload, limits: { maxNotes: 9 } } : pack.payload });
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
  assert.equal(catalog.querySelector('[data-workflow="product-listing"]'), null);
  assert.equal(catalog.querySelector('[data-workflow="unknown-remote-flow"]'), null);
  const oldShell = catalog.querySelector('[data-workflow="campaign-data"]');
  assert.equal(oldShell.getAttribute("aria-disabled"), "true");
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
  pilot.click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "signed XHS launch");
  assert.equal(called("resolve").length, 1);
  assert.equal(called("payload").length, 1);
  byId("xhs-max-notes").value = "8";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.4.2") && !byId("xhs-collect").disabled,
    "second resolve reuses a signed payload and applies its rule to the UI");
  assert.equal(byId("xhs-max-notes").value, "2");
  assert.deepEqual(called("resolve").at(-1).body.flows, [{ flow_id: FLOW_ID, have_sha256: pack.envelope.contentSha256 }]);
  assert.equal(called("resolve").length, 2);
  assert.equal(called("payload").length, 1);

  byId("xhs-lead-select-0").click();
  byId("xhs-real-send-toggle").click();
  byId("xhs-live-confirm").click();
  byId("xhs-run-outreach").click();
  await until(() => byId("xhs-outreach-preview").textContent.includes("演练"),
    "the ZIP pilot limits outreach to dry run even when the remote cap permits writes");
  assert.equal(byId("xhs-real-send-toggle").checked, false);
  assert.equal(called("resolve").length, 3);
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
  await until(() => byId("xhs-status").hasAttribute("data-error") && called("report").length === 1
    && !byId("xhs-collect").disabled, "tampered update stops collection and reports verification failure");
  assert.equal(called("report")[0].body.event, "verify_fail");
  assert.equal(byId("xhs-max-notes").value, "2");

  byId("xhs-close").click();
  shellUpdate = { required: true, latest: "0.13.0" };
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "reopen catalog after a ZIP upgrade becomes required");
  assert.match(byId("workflow-catalog-status").textContent, /升级 ZIP 壳.*0\.13\.0/u);
  assert.equal(catalog.querySelector(`[data-workflow="${FLOW_ID}"]`).getAttribute("aria-disabled"), "true");

  byId("workflow-catalog-close").click();
  catalogOffline = true;
  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "reopen catalog offline");
  assert.match(byId("workflow-catalog-status").textContent, /无法读取远程工作流目录/u);
  assert.equal(catalog.querySelector("[data-workflow]"), null);
  assert.equal(shortcuts.querySelector('[data-workflow="campaign-data"]'), null);
});
