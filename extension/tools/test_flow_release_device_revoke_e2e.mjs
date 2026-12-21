import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM, VirtualConsole } from "jsdom";
import { browserFixture } from "../../scripts/bombadil/browser-fixture.mjs";
import { XHS_LAST_REPORT_KEY } from "../flows/xiaohongshu/runtime.js";
import { FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY } from "../lib/flow-release/index.js";
import { FLOW_RELEASE_MESSAGES, FLOW_TASK_POLL_ALARM, FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
import { createFlowTaskPoller } from "../lib/flow-release/task-poller.js";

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

function managedCatalogResponse() {
  return Response.json({
    flows: MANAGED_FLOW_IDS.map(id => ({ flow_id: id, decision: "allow", version: "1.0.0" })),
  });
}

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
    broadcast: message => document.dispatchEvent(new dom.window.CustomEvent("fixture-runtime-message", {
      detail: { message, respond() {} },
    })),
    ready: () => document.documentElement.dataset.pagelensWired === "1",
  };
}

async function mountDeviceLifecycle(t, { locked, deleteResponse, deliverBroadcast = true, daemonResponse }) {
  const oldDeviceId = "pl-fixture-device";
  const gatewayConfig = { enabled: true, baseUrl: GATEWAY, deviceId: oldDeviceId };
  const defaults = locked ? { ...gatewayConfig, locked: true } : undefined;
  const deletions = [];
  const catalogs = [];
  const polls = [];
  const pollBodies = [];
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
        pollBodies.push(body);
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
    oldDeviceId, field, storage, poller, alarms, polls, pollBodies, catalogs, runtimeMessages, daemonCalls, deletions, remove, reconnect, banner, status,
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
      // The server already revoked the old row, so reconnect never asks it to supersede anything.
      const pending = await storage.local.get(FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY);
      assert.equal(Object.hasOwn(pending, FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), false);
      assert.equal(panel.pollBodies.at(-1)?.replacedDeviceId, undefined);
    });
  }
}

for (const [name, deleteResponse, expectReplacement] of [
  ["offline removal", () => { throw new TypeError("fixture gateway offline"); }, true],
  ["HTTP 200 removal", deviceId => Response.json({ ok: true, deleted: true, deviceId }), false],
]) {
  test(`reconnect after ${name} ${expectReplacement ? "hands" : "does not hand"} the old deviceId to the server for cleanup`, async t => {
    const panel = await mountDeviceLifecycle(t, { locked: false, deleteResponse });
    const { oldDeviceId, storage, remove, reconnect, status, catalogs, alarms, pollBodies } = panel;
    remove.click();
    await until(() => !remove.disabled && !reconnect.hidden, "device removed");
    const revocation = await assertDeviceCleared(panel);
    assert.equal(revocation.serverRemoval.remoteRemoved, !expectReplacement);

    reconnect.click();
    await until(() => status.textContent.includes("已生成新设备 ID 并重新连接")
      && catalogs.some(id => id && id !== oldDeviceId)
      && alarms.has(FLOW_TASK_POLL_ALARM), "new device syncs and schedules polling");
    const stored = await storage.local.get([FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY]);
    const newId = stored[FLOW_RELEASE_DEVICE_ID_KEY];
    assert.notEqual(newId, oldDeviceId);
    // Either still pending in storage or already sent with the first poll of the new device.
    const handedOver = stored[FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY] === oldDeviceId
      || pollBodies.some(body => body.deviceId === newId && body.replacedDeviceId === oldDeviceId);
    assert.equal(handedOver, expectReplacement);
    if (!expectReplacement) {
      assert.equal(Object.hasOwn(stored, FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY), false);
    }
  });
}
