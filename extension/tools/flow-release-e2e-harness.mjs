import assert from "node:assert/strict";
import { sign, webcrypto } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import { JSDOM, VirtualConsole } from "jsdom";
import { browserFixture } from "../../scripts/bombadil/browser-fixture.mjs";
import { XHS_LAST_REPORT_KEY } from "../flows/xiaohongshu/runtime.js";
import { buildReleaseSignatureMessage, FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { hashPayload } from "../lib/flow-release/verify.js";

export const FLOW_ID = "xhs-lead-discovery";
export const GATEWAY = "https://release.fixture.invalid";
export const MODEL_ENDPOINT = `${GATEWAY}/api/model-proxy/v1/chat/completions`;
const fixture = await browserFixture("panel");
const appBundle = fixture.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(appBundle, "panel fixture includes the app bundle");
const html = fixture.replace(appBundle[0], "");
// Compile the app once and run it inside each isolated sidepanel window.
const appScript = new Script(appBundle[1], { filename: "sidepanel-fixture.js" });

export async function until(check, label, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(label);
}

export const MANAGED_FLOW_IDS = [
  "product-listing", "campaign-data", "campaign-draft", "voucher-data", "voucher-draft",
  "temu-pod", "temu-hosted", "temu-product-listing", "temu-product-data", "temu-campaign-data",
  "temu-campaign-draft", "temu-marketing-data", "temu-order-data", "temu-finance-data",
  "product-capture", "shein-product-listing", "tiktok-mx-draft",
  "tiktok-product-data", "tiktok-campaign-data", "tiktok-marketing-data", "tiktok-order-data", "tiktok-finance-data",
  "xhs-lead-discovery", "web-page-collector", "daily-operations",
];

export function mount(t, { defaults, request, modelRequest, deleteDevice, seedDevice = true, initialStorage, permissions, identity, industries } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", error => errors.push(error));
  const dom = new JSDOM(html, {
    url: "https://fixture.invalid/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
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
          if (modelRequest && String(url) === MODEL_ENDPOINT) return modelRequest(String(url), init);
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
  appScript.runInContext(dom.getInternalVMContext());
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

export async function signedPack(key, version, serial, maxNotes, flowId = FLOW_ID, selectors = { noteCard: ".fixture-note" }) {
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

export function managedCatalogResponse() {
  return Response.json({
    flows: MANAGED_FLOW_IDS.map(id => ({ flow_id: id, decision: "allow", version: "1.0.0" })),
  });
}

export function grantHostPermissionOnRequest(original) {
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
