import assert from "node:assert/strict";
import { test } from "node:test";
import { FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { FLOW_RELEASE_DEVICE_ID_KEY } from "../lib/flow-release/index.js";
import {
  assertDeviceCleared,
  assertRevokedDeviceUI,
  GATEWAY,
  mountDeviceLifecycle,
  registerProfileRevokeTests,
  until,
} from "./flow_release_revoke_fixture.mjs";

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

registerProfileRevokeTests("developer", false);
