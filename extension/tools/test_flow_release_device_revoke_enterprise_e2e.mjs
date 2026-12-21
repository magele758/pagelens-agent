import assert from "node:assert/strict";
import { test } from "node:test";
import { FLOW_RELEASE_DEVICE_ID_KEY, FLOW_RELEASE_PENDING_REPLACED_DEVICE_ID_KEY } from "../lib/flow-release/index.js";
import { FLOW_TASK_POLL_ALARM } from "../lib/flow-release/task-contract.js";
import {
  assertDeviceCleared,
  mountDeviceLifecycle,
  registerProfileRevokeTests,
  until,
} from "./flow_release_revoke_fixture.mjs";

registerProfileRevokeTests("locked enterprise", true);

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
