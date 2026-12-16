import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
import {
  bindFlowReleasePanel,
  formatRelayRoleLabel,
  formatRelayStateLabel,
  formatRelayUpstreamModeLabel,
  sanitizeRelaySnapshot,
} from "../sidepanel/flow-release-panel.js";

const INDEX_HTML_URL = new URL("../sidepanel/index.html", import.meta.url);
const INDEX_HTML = await readFile(INDEX_HTML_URL, "utf8");

function createFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const intervals = new Map();
  return {
    now: () => nowMs,
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms: Math.max(1, Number(ms) || 1000), nextAt: nowMs + Math.max(1, Number(ms) || 1000) });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    advance(ms) {
      const target = nowMs + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of intervals.entries()) {
          if (entry.nextAt <= target && (!earliest || entry.nextAt < earliest.nextAt)) {
            earliestId = id;
            earliest = entry;
          }
        }
        if (!earliest) break;
        nowMs = earliest.nextAt;
        earliest.nextAt += earliest.ms;
        if (intervals.has(earliestId)) {
          earliest.fn();
        }
      }
      nowMs = target;
    },
    activeCount: () => intervals.size,
  };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function mountPanel(t, {
  flowStatus = {},
  onMessage,
  pollerStatus = { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null },
  storedValues = {},
  clock = createFakeClock(),
} = {}) {
  const jsdomErrors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", err => jsdomErrors.push(err));
  const dom = new JSDOM(INDEX_HTML, { url: "https://fixture.invalid/sidepanel/index.html", virtualConsole });
  const { window } = dom;
  const { document } = window;

  const sentMessages = [];
  const storageSetCalls = [];
  const storageListeners = new Set();
  const copiedTexts = [];

  window.chrome = {
    runtime: {
      getManifest: () => ({ version: "0.12.19" }),
      sendMessage: async (message) => {
        sentMessages.push(message);
        if (message?.type === "pl.flowTasks.status") {
          return { ok: true, value: pollerStatus };
        }
        if (message?.type === "pl.flowTasks.pollNow") {
          return { ok: true, value: { ok: true } };
        }
        if (typeof onMessage === "function") {
          return await onMessage(message);
        }
        return { ok: true, value: { enabled: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
      },
    },
    storage: {
      local: {
        set: async (payload) => {
          storageSetCalls.push(payload);
        },
        get: async (key) => Object.hasOwn(storedValues, key) ? { [key]: storedValues[key] } : {},
      },
      onChanged: {
        addListener: (fn) => storageListeners.add(fn),
        removeListener: (fn) => storageListeners.delete(fn),
      },
    },
  };

  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text) => {
        copiedTexts.push(text);
      },
    },
  });

  const flowRelease = {
    getStatus: async () => ({
      enabled: true,
      lockedByPackagedDefaults: true,
      shellVersion: "0.12.19",
      baseUrl: "https://gw.example.com/ai-agent-node",
      deviceId: "pl-device-001",
      deviceName: "办公室 Mac",
      accountSlot: "主号",
      taskPollingEnabled: true,
      trustedKeyIds: ["key-1"],
      ...flowStatus,
    }),
    saveConfig: async () => ({ ok: true }),
  };

  const root = document.getElementById("block-flow-release");
  const handle = bindFlowReleasePanel(root, { flowRelease, clock });

  t.after(() => {
    handle?.destroy?.();
    dom.window.close();
  });

  return {
    window,
    document,
    root,
    clock,
    handle,
    sentMessages,
    storageSetCalls,
    copiedTexts,
    jsdomErrors,
    emitStorageChange(changes, areaName = "local") {
      for (const listener of [...storageListeners]) {
        listener(changes, areaName);
      }
    },
    q: (selector) => root.querySelector(selector),
  };
}

test("renders all relay states, roles, upstream modes, browser counts, and device identity without leaking secrets", async (t) => {
  let currentRelayStatus = {
    enabled: false,
    connected: false,
    authenticated: false,
    state: "disabled",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    relayMode: "direct",
    browserCount: 0,
    deviceName: "办公室 Mac",
    accountSlot: "主号",
    machineId: "plm-secret-machine-id-9999",
    browserToken: "plb_secret_browser_token_abc987",
    lastError: "",
  };

  const ctx = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: currentRelayStatus };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  // Locked enterprise mode hides dev form but keeps relay control section visible.
  assert.equal(ctx.q("#flow-release-dev-form").hidden, true);
  assert.equal(ctx.q("#flow-release-dev-form").contains(ctx.q("#flow-release-relay")), false);
  assert.equal(ctx.q("#flow-release-relay").hidden, false);

  // Initial disabled state
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "未启用");
  assert.equal(ctx.q("[data-flow-relay=state]").dataset.state, "disabled");
  assert.equal(ctx.q("[data-flow-relay=role]").textContent, "当前角色：直连模式");
  assert.equal(ctx.q("[data-flow-relay=upstream]").textContent, "当前上行模式：直连");
  assert.equal(ctx.q("[data-flow-relay=browsers]").textContent, "已聚合浏览器：0");
  assert.equal(ctx.q("[data-flow-relay=identity]").textContent, "本机设备：办公室 Mac · 账号槽位：主号");
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, false);
  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, true);
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, false);

  const matrix = [
    {
      name: "leader + relay_token",
      snap: {
        enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true,
        mode: "relay_token", relayMode: "relay_token", browserCount: 3,
        deviceName: "办公室 Mac", accountSlot: "主号",
        machineId: "plm-secret-machine-id-9999", browserToken: "plb_secret_browser_token_abc987",
      },
      stateText: "本机中继在线",
      roleText: "当前角色：主认证浏览器",
      upstreamText: "当前上行模式：Relay Token 直连",
      browsersText: "已聚合浏览器：3",
      identityText: "本机设备：办公室 Mac · 账号槽位：主号",
      leaderHidden: false,
      followerHidden: true,
    },
    {
      name: "leader + leader_proxy",
      snap: {
        enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true,
        mode: "leader_proxy", relayMode: "loopback", browserCount: 2,
        deviceName: "办公室 Mac", accountSlot: "主号",
      },
      stateText: "本机中继在线",
      roleText: "当前角色：主认证浏览器",
      upstreamText: "当前上行模式：主浏览器代发",
      browsersText: "已聚合浏览器：2",
      identityText: "本机设备：办公室 Mac · 账号槽位：主号",
      leaderHidden: false,
      followerHidden: true,
    },
    {
      name: "leader + waiting",
      snap: {
        enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true,
        mode: "waiting", relayMode: "loopback", browserCount: 1,
        deviceName: "办公室 Mac", accountSlot: "主号",
      },
      stateText: "本机中继在线",
      roleText: "当前角色：主认证浏览器",
      upstreamText: "当前上行模式：等待主浏览器登录",
      browsersText: "已聚合浏览器：1",
      identityText: "本机设备：办公室 Mac · 账号槽位：主号",
      leaderHidden: false,
      followerHidden: true,
    },
    {
      name: "follower + relay_token",
      snap: {
        enabled: true, connected: true, state: "connected", role: "follower", isAuthLeader: false,
        mode: "relay_token", relayMode: "relay_token", browserCount: 4,
        deviceName: "AdsPower-01", accountSlot: "环境01",
      },
      stateText: "本机中继在线",
      roleText: "当前角色：共享登录从节点",
      upstreamText: "当前上行模式：Relay Token 直连",
      browsersText: "已聚合浏览器：4",
      identityText: "本机设备：AdsPower-01 · 账号槽位：环境01",
      leaderHidden: true,
      followerHidden: true,
    },
    {
      name: "follower + leader_proxy",
      snap: {
        enabled: true, connected: true, state: "connected", role: "follower", isAuthLeader: false,
        mode: "leader_proxy", relayMode: "loopback", browserCount: 2,
        deviceName: "AdsPower-02", accountSlot: "环境02",
      },
      stateText: "本机中继在线",
      roleText: "当前角色：共享登录从节点",
      upstreamText: "当前上行模式：主浏览器代发",
      browsersText: "已聚合浏览器：2",
      identityText: "本机设备：AdsPower-02 · 账号槽位：环境02",
      leaderHidden: true,
      followerHidden: true,
    },
    {
      name: "reconnecting",
      snap: {
        enabled: true, connected: false, state: "reconnecting", role: "direct", isAuthLeader: false,
        mode: "direct", relayMode: "direct", browserCount: 0,
        deviceName: "AdsPower-02", accountSlot: "环境02",
      },
      stateText: "重连中",
      roleText: "当前角色：直连模式",
      upstreamText: "当前上行模式：直连",
      browsersText: "已聚合浏览器：0",
      identityText: "本机设备：AdsPower-02 · 账号槽位：环境02",
      leaderHidden: true,
      followerHidden: false,
    },
    {
      name: "pair_required",
      snap: {
        enabled: true, connected: false, state: "pair_required", role: "direct", isAuthLeader: false,
        mode: "direct", relayMode: "direct", browserCount: 0,
        deviceName: "AdsPower-03", accountSlot: "环境03", lastError: "pair_required",
      },
      stateText: "需配对",
      roleText: "当前角色：直连模式",
      upstreamText: "当前上行模式：直连",
      browsersText: "已聚合浏览器：0",
      identityText: "本机设备：AdsPower-03 · 账号槽位：环境03",
      leaderHidden: true,
      followerHidden: false,
    },
    {
      name: "revoked (forces direct even if stale leader/mode fields appear)",
      snap: {
        enabled: true, connected: false, state: "revoked", role: "leader", isAuthLeader: true,
        mode: "relay_token", relayMode: "relay_token", browserCount: 0,
        deviceName: "AdsPower-03", accountSlot: "环境03",
      },
      stateText: "已吊销",
      roleText: "当前角色：直连模式",
      upstreamText: "当前上行模式：直连",
      browsersText: "已聚合浏览器：0",
      identityText: "本机设备：AdsPower-03 · 账号槽位：环境03",
      leaderHidden: true,
      followerHidden: false,
    },
  ];

  for (const row of matrix) {
    currentRelayStatus = row.snap;
    ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: row.snap } }, "local");
    await flushMicrotasks();

    assert.equal(ctx.q("[data-flow-relay=state]").textContent, row.stateText, `${row.name}: state label`);
    assert.equal(ctx.q("[data-flow-relay=role]").textContent, row.roleText, `${row.name}: role label`);
    assert.equal(ctx.q("[data-flow-relay=upstream]").textContent, row.upstreamText, `${row.name}: upstream label`);
    assert.equal(ctx.q("[data-flow-relay=browsers]").textContent, row.browsersText, `${row.name}: browserCount`);
    assert.equal(ctx.q("[data-flow-relay=identity]").textContent, row.identityText, `${row.name}: identity`);
    assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, row.leaderHidden, `${row.name}: leader panel`);
    assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, row.followerHidden, `${row.name}: follower panel`);
  }

  // Hard security invariant: machineId & browserToken never appear anywhere in DOM or storage.
  const sanitized = sanitizeRelaySnapshot({
    enabled: true,
    connected: true,
    state: "connected",
    role: "leader",
    mode: "relay_token",
    browserCount: 2,
    machineId: "plm-secret-machine-id-9999",
    browserToken: "plb_secret_browser_token_abc987",
  });
  assert.equal("machineId" in sanitized, false);
  assert.equal("browserToken" in sanitized, false);
  assert.equal(ctx.root.innerHTML.includes("plm-secret-machine-id-9999"), false);
  assert.equal(ctx.root.innerHTML.includes("plb_secret_browser_token_abc987"), false);
  assert.equal(ctx.root.textContent.includes("plm-secret-machine-id-9999"), false);
  assert.equal(ctx.root.textContent.includes("plb_secret_browser_token_abc987"), false);
  assert.equal(ctx.storageSetCalls.length, 0);
  assert.equal(ctx.window.localStorage.length, 0);
  assert.deepEqual(ctx.jsdomErrors, []);

  // Pure helper exports sanity check
  assert.equal(formatRelayStateLabel("connected"), "本机中继在线");
  assert.equal(formatRelayRoleLabel({ connected: true, role: "follower" }), "共享登录从节点");
  assert.equal(formatRelayUpstreamModeLabel({ connected: true, mode: "waiting" }), "等待主浏览器登录");
});

for (const lockedByPackagedDefaults of [false, true]) {
  const pack = lockedByPackagedDefaults ? "enterprise locked pack" : "developer mode";
  test(`${pack} syncs device lifecycle controls with local revocation and poller storage`, async (t) => {
    const oldDeviceId = "pl-device-001";
    const revokedState = {
      revoked: true,
      reason: "DEVICE_REVOKED",
      revokedDeviceId: oldDeviceId,
      gatewayBase: "https://gw.example.com/ai-agent-node",
    };
    const revokedKey = FLOW_RELEASE_STORAGE_KEYS.revokedState;
    const ctx = mountPanel(t, { flowStatus: { lockedByPackagedDefaults, deviceId: oldDeviceId } });
    await flushMicrotasks();

    const devForm = ctx.q("#flow-release-dev-form");
    const banner = ctx.q("[data-flow-release=revoked-banner]");
    const removeButton = ctx.q("#btn-flow-release-remove-device");
    const reconnectButton = ctx.q("#btn-flow-release-reconnect");
    const pollerLine = ctx.q("[data-flow-release=poller]");
    const deviceLine = ctx.q("[data-flow-release=device]");
    for (const control of [banner, removeButton, reconnectButton]) {
      assert.equal(devForm.contains(control), false);
    }
    assert.equal(devForm.hidden, lockedByPackagedDefaults);
    assert.equal(banner.hidden, true);
    assert.equal(removeButton.hidden, false);
    assert.equal(reconnectButton.hidden, true);
    assert.match(deviceLine.textContent, new RegExp(oldDeviceId));

    const revokedChange = { [revokedKey]: { newValue: revokedState } };
    ctx.emitStorageChange(revokedChange, "session");
    assert.equal(banner.hidden, true);
    ctx.emitStorageChange(revokedChange);
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /移除或撤销.*重新连接/);
    assert.equal(removeButton.hidden, true);
    assert.equal(reconnectButton.hidden, false);
    assert.match(deviceLine.textContent, /未分配/);
    assert.doesNotMatch(deviceLine.textContent, new RegExp(oldDeviceId));

    ctx.emitStorageChange({
      [FLOW_TASK_STORAGE_KEYS.status]: { newValue: { state: "relay_connected", browserVendor: "chrome" } },
    });
    assert.equal(pollerLine.textContent, "设备已撤销，已停止轮询");
    assert.equal(banner.hidden, false);
    assert.equal(removeButton.hidden, true);
    assert.equal(reconnectButton.hidden, false);

    const reopened = mountPanel(t, {
      flowStatus: { lockedByPackagedDefaults, enabled: false, baseUrl: "", deviceId: "" },
      storedValues: { [revokedKey]: revokedState },
    });
    await flushMicrotasks();
    assert.equal(reopened.q("#flow-release-dev-form").hidden, lockedByPackagedDefaults);
    assert.equal(reopened.q("[data-flow-release=revoked-banner]").hidden, false);
    assert.equal(reopened.q("#btn-flow-release-remove-device").hidden, true);
    assert.equal(reopened.q("#btn-flow-release-reconnect").hidden, false);
    assert.match(reopened.q("[data-flow-release=poller]").textContent, /已停止轮询/);

    reopened.emitStorageChange({ [revokedKey]: { oldValue: revokedState } });
    assert.equal(reopened.q("[data-flow-release=revoked-banner]").hidden, true);
    assert.equal(reopened.q("#btn-flow-release-remove-device").hidden, true);
    assert.equal(reopened.q("#btn-flow-release-reconnect").hidden, true);
    assert.deepEqual(ctx.storageSetCalls, []);
    assert.deepEqual(reopened.storageSetCalls, []);
    assert.deepEqual(ctx.jsdomErrors, []);
    assert.deepEqual(reopened.jsdomErrors, []);
  });
}

test("relay switch sends pl.relay.setEnabled, refreshes status, and reverts on error", async (t) => {
  let relayState = {
    enabled: false,
    connected: false,
    state: "disabled",
    role: "direct",
    mode: "direct",
    browserCount: 0,
    deviceName: "办公室 Mac",
    accountSlot: "主号",
  };
  let failNextSetEnabled = false;

  const ctx = mountPanel(t, {
    pollerStatus: { state: "relay_connected", browserVendor: "chrome", nextPollAt: 0, lastTask: null },
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") {
        return { ok: true, value: relayState };
      }
      if (msg?.type === "pl.relay.setEnabled") {
        if (failNextSetEnabled) {
          return { ok: false, error: "Native host 不可用" };
        }
        relayState = msg.enabled
          ? {
            enabled: true,
            connected: true,
            state: "connected",
            role: "leader",
            isAuthLeader: true,
            mode: "relay_token",
            relayMode: "relay_token",
            browserCount: 2,
            deviceName: "办公室 Mac",
            accountSlot: "主号",
          }
          : {
            enabled: false,
            connected: false,
            state: "disabled",
            role: "direct",
            isAuthLeader: false,
            mode: "direct",
            relayMode: "direct",
            browserCount: 0,
            deviceName: "办公室 Mac",
            accountSlot: "主号",
          };
        return { ok: true, value: relayState };
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const toggle = ctx.q("#flow-release-relay-enabled");
  assert.equal(toggle.checked, false);

  // Turn on
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(12);

  assert.equal(ctx.sentMessages.some(m => m?.type === "pl.relay.setEnabled" && m.enabled === true), true);
  assert.equal(ctx.sentMessages.filter(m => m?.type === "pl.relay.status").length >= 2, true);
  assert.equal(toggle.checked, true);
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "本机中继在线");
  assert.equal(ctx.q("[data-flow-relay=role]").textContent, "当前角色：主认证浏览器");
  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, false);
  assert.equal(ctx.q("[data-flow-release=poller]").textContent.includes("中继在线"), true);

  // Failure reverts toggle back to previous value
  failNextSetEnabled = true;
  toggle.checked = false;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(12);

  assert.equal(toggle.checked, true);
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.match(ctx.q("[data-flow-relay=feedback]").textContent, /Native host 不可用/);

  // Turn off cleanly
  failNextSetEnabled = false;
  toggle.checked = false;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(12);

  assert.equal(ctx.sentMessages.some(m => m?.type === "pl.relay.setEnabled" && m.enabled === false), true);
  assert.equal(toggle.checked, false);
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "未启用");
  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, true);
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("leader generates 8-char pair code with 120s countdown, one-click copy, expiration, and optional batch ticket", async (t) => {
  const clock = createFakeClock(1_700_000_000_000);
  const leaderSnapshot = {
    enabled: true,
    connected: true,
    state: "connected",
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    relayMode: "relay_token",
    browserCount: 1,
    deviceName: "办公室 Mac",
    accountSlot: "主号",
  };

  let failPairCode = false;
  const ctx = mountPanel(t, {
    clock,
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: leaderSnapshot };
      if (msg?.type === "pl.relay.createPairCode") {
        if (failPairCode) {
          return { ok: true, value: { ok: false, code: "leader_required", error: "仅主认证浏览器可以生成配对码。" } };
        }
        return {
          ok: true,
          value: { ok: true, code: "Ab12_-Cd", expiresAt: clock.now() + 120_000, ttlMs: 120_000 },
        };
      }
      if (msg?.type === "pl.relay.createBatchTicket") {
        return {
          ok: true,
          value: {
            ok: true,
            ticket: "BatchTicket_0123456789abcdefghijklmnopqrstu",
            expiresAt: clock.now() + 600_000,
            maxUses: 10,
          },
        };
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, false);
  assert.equal(ctx.q("[data-flow-relay=pair-code-box]").hidden, true);

  // Generate 8-char pair code
  ctx.q("#btn-flow-relay-create-pair-code").click();
  await flushMicrotasks(10);

  assert.equal(ctx.sentMessages.some(m => m?.type === "pl.relay.createPairCode"), true);
  assert.equal(ctx.q("[data-flow-relay=pair-code-box]").hidden, false);
  assert.equal(ctx.q("[data-flow-relay=pair-code-value]").textContent, "Ab12_-Cd");
  assert.equal(ctx.q("[data-flow-relay=pair-code-countdown]").textContent, "有效期剩余 120s");
  assert.equal(clock.activeCount(), 1);

  // Copy pair code
  ctx.q("#btn-flow-relay-copy-pair-code").click();
  await flushMicrotasks();
  assert.deepEqual(ctx.copiedTexts, ["Ab12_-Cd"]);
  assert.match(ctx.q("[data-flow-relay=feedback]").textContent, /已复制/);

  // Countdown ticks
  clock.advance(1_000);
  assert.equal(ctx.q("[data-flow-relay=pair-code-countdown]").textContent, "有效期剩余 119s");
  clock.advance(59_000);
  assert.equal(ctx.q("[data-flow-relay=pair-code-countdown]").textContent, "有效期剩余 60s");

  // Expire after 120s total
  clock.advance(60_000);
  assert.equal(ctx.q("[data-flow-relay=pair-code-countdown]").textContent, "配对码已过期，请重新生成");
  assert.equal(ctx.q("[data-flow-relay=pair-code-box]").dataset.expired, "true");
  assert.equal(ctx.q("#btn-flow-relay-copy-pair-code").disabled, true);
  assert.equal(clock.activeCount(), 0);

  // Batch ticket generation & copy & expiry
  ctx.q("#btn-flow-relay-create-batch-ticket").click();
  await flushMicrotasks(10);

  assert.equal(ctx.sentMessages.some(m => m?.type === "pl.relay.createBatchTicket"), true);
  assert.equal(ctx.q("[data-flow-relay=batch-ticket-box]").hidden, false);
  assert.equal(ctx.q("[data-flow-relay=batch-ticket-value]").textContent, "BatchTicket_0123456789abcdefghijklmnopqrstu");
  assert.equal(ctx.q("[data-flow-relay=batch-ticket-countdown]").textContent, "可用 10 次 · 有效期剩余 600s");

  ctx.q("#btn-flow-relay-copy-batch-ticket").click();
  await flushMicrotasks();
  assert.equal(ctx.copiedTexts.at(-1), "BatchTicket_0123456789abcdefghijklmnopqrstu");

  clock.advance(600_000);
  assert.equal(ctx.q("[data-flow-relay=batch-ticket-countdown]").textContent, "批量票据已过期，请重新生成");
  assert.equal(ctx.q("#btn-flow-relay-copy-batch-ticket").disabled, true);
  assert.equal(clock.activeCount(), 0);

  // Business error on pair code creation
  failPairCode = true;
  ctx.q("#btn-flow-relay-create-pair-code").click();
  await flushMicrotasks(10);
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.code, "leader_required");
  assert.match(ctx.q("[data-flow-relay=feedback]").textContent, /仅主认证浏览器可以生成配对码/);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("follower submits pair code for zero-login join, handles validation, invalid code, lockout, and batch ticket", async (t) => {
  let relayStatus = {
    enabled: false,
    connected: false,
    state: "pair_required",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    relayMode: "direct",
    browserCount: 0,
    deviceName: "AdsPower-01",
    accountSlot: "环境01",
    lastError: "pair_required",
  };

  let pairMode = "invalid";
  const ctx = mountPanel(t, {
    flowStatus: { enabled: false, lockedByPackagedDefaults: false, deviceName: "AdsPower-01", accountSlot: "环境01" },
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayStatus };
      if (msg?.type === "pl.relay.pair") {
        if (pairMode === "invalid") {
          return {
            ok: true,
            value: {
              ok: false,
              status: 403,
              code: "invalid_pair_credential",
              error: "配对码无效、已过期或已被使用，请在主浏览器重新生成。",
            },
          };
        }
        if (pairMode === "locked") {
          return {
            ok: true,
            value: {
              ok: false,
              status: 429,
              code: "pair_locked",
              error: "配对码连续输错次数过多，已锁定 60 秒，请稍后重试。",
            },
          };
        }
        relayStatus = {
          enabled: true,
          connected: true,
          authenticated: true,
          state: "connected",
          role: "follower",
          isAuthLeader: false,
          mode: "relay_token",
          relayMode: "relay_token",
          browserCount: 3,
          deviceName: "AdsPower-01",
          accountSlot: "环境01",
          lastError: "",
        };
        return {
          ok: true,
          value: {
            ok: true,
            port: 47821,
            relayId: "plr_host_1",
            deviceId: "pl-adspower-01",
            authSeq: 1,
            machineId: "plm-must-never-render",
            browserToken: "plb-must-never-render",
            status: relayStatus,
          },
        };
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const pairInput = ctx.q("#flow-release-relay-pair-input");
  const pairBtn = ctx.q("#btn-flow-relay-pair");
  const feedback = ctx.q("[data-flow-relay=feedback]");

  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "需配对");

  // 1. Empty input validation (must not call pl.relay.pair)
  pairInput.value = "   ";
  pairBtn.click();
  await flushMicrotasks();
  assert.equal(ctx.sentMessages.some(m => m?.type === "pl.relay.pair"), false);
  assert.equal(feedback.dataset.tone, "alert");
  assert.match(feedback.textContent, /请先输入/);

  // 2. Invalid pair code error
  pairMode = "invalid";
  pairInput.value = "BAD12345";
  pairBtn.click();
  await flushMicrotasks(10);
  const firstPairMsg = ctx.sentMessages.find(m => m?.type === "pl.relay.pair");
  assert.deepEqual(firstPairMsg, { type: "pl.relay.pair", code: "BAD12345" });
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "invalid_pair_credential");
  assert.match(feedback.textContent, /配对码无效/);
  assert.equal(pairInput.value, "BAD12345");

  // 3. Rate-limit / lockout error (HTTP 429 pair_locked)
  pairMode = "locked";
  pairInput.value = "WRONG999";
  pairBtn.click();
  await flushMicrotasks(10);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "pair_locked");
  assert.match(feedback.textContent, /锁定 60 秒/);

  // 4. Successful zero-login pairing with 8-char code
  pairMode = "success";
  pairInput.value = "  Ab12_-Cd  ";
  pairBtn.click();
  await flushMicrotasks(12);
  const pairCalls = ctx.sentMessages.filter(m => m?.type === "pl.relay.pair");
  assert.deepEqual(pairCalls.at(-1), { type: "pl.relay.pair", code: "Ab12_-Cd" });
  assert.equal(pairInput.value, "");
  assert.equal(feedback.dataset.tone, "ok");
  assert.match(feedback.textContent, /已零登录接入本机中继/);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, true);
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "本机中继在线");
  assert.equal(ctx.q("[data-flow-relay=role]").textContent, "当前角色：共享登录从节点");
  assert.equal(ctx.q("[data-flow-relay=upstream]").textContent, "当前上行模式：Relay Token 直连");
  assert.equal(ctx.q("[data-flow-relay=browsers]").textContent, "已聚合浏览器：3");
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, true);
  assert.equal(ctx.root.innerHTML.includes("plm-must-never-render"), false);
  assert.equal(ctx.root.innerHTML.includes("plb-must-never-render"), false);

  // 5. Re-open follower panel on disconnect & test Enter-key submission with a 43-char batch ticket
  relayStatus = { ...relayStatus, connected: false, state: "pair_required", role: "direct", mode: "direct", browserCount: 0 };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayStatus } }, "local");
  await flushMicrotasks();
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, false);

  const ticket = "BatchTicket_0123456789abcdefghijklmnopqrstu";
  pairInput.value = ticket;
  pairInput.dispatchEvent(new ctx.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flushMicrotasks(12);
  assert.deepEqual(ctx.sentMessages.filter(m => m?.type === "pl.relay.pair").at(-1), {
    type: "pl.relay.pair",
    ticket,
  });
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "本机中继在线");
  assert.deepEqual(ctx.jsdomErrors, []);
});
