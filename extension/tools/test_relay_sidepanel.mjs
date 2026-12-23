import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { FLOW_RELEASE_STORAGE_KEYS } from "../lib/flow-release/contract.js";
import { FLOW_RELEASE_MESSAGES, FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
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
  pollNowResult = { ok: true },
  clock = createFakeClock(),
  ensureOptionalAccess,
  permissions,
  runtimeId = "",
  flowRelease: flowReleaseOverrides = {},
  onCatalogRefresh,
  tabs,
} = {}) {
  const jsdomErrors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", err => jsdomErrors.push(err));
  const dom = new JSDOM(INDEX_HTML, { url: "https://fixture.invalid/sidepanel/index.html", virtualConsole });
  const { window } = dom;
  const { document } = window;

  const sentMessages = [];
  const storageSetCalls = [];
  const storageListeners = new Set();
  const runtimeListeners = new Set();
  const copiedTexts = [];

  window.chrome = {
    runtime: {
      id: runtimeId,
      getManifest: () => ({ version: "0.12.19" }),
      onMessage: {
        addListener: (fn) => runtimeListeners.add(fn),
        removeListener: (fn) => runtimeListeners.delete(fn),
      },
      sendMessage: async (message) => {
        sentMessages.push(message);
        if (message?.type === "pl.flowTasks.status") {
          return { ok: true, value: pollerStatus };
        }
        if (message?.type === "pl.flowTasks.pollNow") {
          const value = typeof pollNowResult === "function" ? await pollNowResult(message) : pollNowResult;
          return { ok: true, value };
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
  if (permissions) window.chrome.permissions = permissions;
  if (tabs) window.chrome.tabs = tabs;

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
    ...flowReleaseOverrides,
  };

  const root = document.getElementById("block-flow-release");
  const handle = bindFlowReleasePanel(root, {
    flowRelease,
    clock,
    ...(typeof onCatalogRefresh === "function" ? { onCatalogRefresh } : {}),
    ...(typeof ensureOptionalAccess === "function" ? { ensureOptionalAccess } : {}),
  });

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
    emitRuntimeMessage(message) {
      for (const listener of [...runtimeListeners]) {
        listener(message);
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
  assert.equal(sanitized.bootstrapError, "");
  assert.equal(sanitized.daemonReachable, false);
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

test("enabling relay requests nativeMessaging on the user gesture and never flashes success while disconnected", async (t) => {
  const permissionCalls = [];
  let relayState = {
    enabled: false,
    connected: false,
    state: "disabled",
    role: "direct",
    mode: "direct",
    browserCount: 0,
    lastError: "",
    bootstrapError: "",
  };
  const phases = [
    { bootstrapError: "", lastError: "daemon_unavailable", state: "error" },
    { bootstrapError: "native_host_outdated", lastError: "daemon_unavailable", state: "error" },
    { bootstrapError: "native_permission_denied", lastError: "", state: "error" },
    { bootstrapError: "", lastError: "", state: "revoked" },
  ];
  let phase = 0;
  const ctx = mountPanel(t, {
    permissions: {
      contains: async () => false,
      request: async (query) => {
        permissionCalls.push(query);
        return false;
      },
    },
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.setEnabled") {
        const next = phases[Math.min(phase, phases.length - 1)];
        relayState = msg.enabled
          ? {
            enabled: true,
            connected: false,
            role: "direct",
            isAuthLeader: false,
            mode: "direct",
            browserCount: 0,
            state: next.state,
            lastError: next.lastError,
            bootstrapError: next.bootstrapError,
            daemonReachable: false,
          }
          : {
            enabled: false,
            connected: false,
            state: "disabled",
            role: "direct",
            mode: "direct",
            browserCount: 0,
            lastError: "",
            bootstrapError: "",
          };
        return { ok: true, value: relayState };
      }
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const toggle = ctx.q("#flow-release-relay-enabled");
  const feedback = ctx.q("[data-flow-relay=feedback]");
  async function flip(checked) {
    toggle.checked = checked;
    toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
    await flushMicrotasks(16);
  }

  await flip(true);
  assert.deepEqual(permissionCalls, [{ permissions: ["nativeMessaging"] }]);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.setEnabled" && message.enabled === true), true);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.classList.contains("ok"), false);
  assert.doesNotMatch(feedback.textContent, /已启用本机多浏览器中继/);
  assert.match(feedback.textContent, /未检测到本机中继服务/);

  phase = 1;
  await flip(false);
  await flip(true);
  assert.equal(permissionCalls.length, 2);
  assert.equal(feedback.dataset.tone, "alert");
  assert.match(feedback.textContent, /pagelens-agent-host/);
  assert.equal(ctx.q("[data-flow-relay=install-guide]").open, true);
  assert.doesNotMatch(feedback.textContent, /已启用本机多浏览器中继/);

  phase = 2;
  await flip(false);
  await flip(true);
  assert.equal(permissionCalls.length, 3);
  assert.equal(feedback.dataset.tone, "alert");
  assert.match(feedback.textContent, /nativeMessaging/);
  assert.match(feedback.textContent, /授权并启动本机中继/);
  assert.equal(ctx.q("#btn-flow-relay-grant-native").hidden, false);
  assert.doesNotMatch(feedback.textContent, /已启用本机多浏览器中继/);

  phase = 3;
  await flip(false);
  await flip(true);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "device_revoked");
  assert.match(feedback.textContent, /移除或撤销/);
  assert.doesNotMatch(feedback.textContent, /已启用本机多浏览器中继/);

  const injected = [];
  let injectedState = {
    enabled: false,
    connected: false,
    state: "disabled",
    role: "direct",
    mode: "direct",
    browserCount: 0,
    lastError: "",
    bootstrapError: "",
  };
  const injectedPanel = mountPanel(t, {
    ensureOptionalAccess: async (opts) => {
      injected.push(opts);
      throw new Error("user declined");
    },
    permissions: {
      contains: async () => false,
      request: async () => {
        throw new Error("deps.ensureOptionalAccess must replace chrome.permissions");
      },
    },
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.setEnabled") {
        injectedState = {
          enabled: true,
          connected: false,
          state: "reconnecting",
          role: "direct",
          mode: "direct",
          browserCount: 0,
          lastError: "daemon_unavailable",
          bootstrapError: "",
        };
        return { ok: true, value: injectedState };
      }
      if (msg?.type === "pl.relay.status") return { ok: true, value: injectedState };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();
  const injectedToggle = injectedPanel.q("#flow-release-relay-enabled");
  injectedToggle.checked = true;
  injectedToggle.dispatchEvent(new injectedPanel.window.Event("change", { bubbles: true }));
  await flushMicrotasks(16);
  assert.deepEqual(injected, [{ permission: "nativeMessaging", userGesture: true }]);
  assert.equal(injectedPanel.sentMessages.some(message => message?.type === "pl.relay.setEnabled" && message.enabled === true), true);
  assert.equal(injectedPanel.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.match(injectedPanel.q("[data-flow-relay=feedback]").textContent, /未检测到本机中继服务/);
  assert.doesNotMatch(injectedPanel.q("[data-flow-relay=feedback]").textContent, /已启用本机多浏览器中继/);
  assert.equal(injectedPanel.q("[data-flow-relay=feedback]").textContent.includes("本机中继连接已断开，正在尝试自动重连"), false);
});

test("setup guide grants native access, retries connect, copies the install command, and auto-opens on host failure", async (t) => {
  const extensionId = "abcdefghijklmnopabcdefghijklmnop";
  let relayState = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    browserCount: 0,
    bootstrapError: "native_host_missing",
    lastError: "",
    daemonReachable: false,
    machineId: "plm-secret-machine-id-9999",
    browserToken: "plb_secret_browser_token_abc987",
  };
  const permissionCalls = [];
  const ctx = mountPanel(t, {
    runtimeId: extensionId,
    permissions: {
      contains: async () => false,
      request: async (query) => {
        permissionCalls.push(query);
        return true;
      },
    },
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      if (msg?.type === "pl.relay.connect") {
        relayState = { ...relayState, bootstrapError: "native_host_outdated" };
        return { ok: true, value: relayState };
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const guide = ctx.q("[data-flow-relay=setup-guide]");
  const install = ctx.q("[data-flow-relay=install-guide]");
  const command = `node native/install-native-host.mjs --extension-id ${extensionId}`;
  assert.match(guide.textContent, /生成 8 位浏览器配对码/);
  assert.match(guide.textContent, /从浏览器 \/ 指纹浏览器无需登录/);
  assert.equal(ctx.q("#flow-release-dev-form").contains(ctx.q("#flow-release-relay")), false);
  assert.equal(ctx.q("#btn-flow-relay-grant-native").hidden, true);
  assert.equal(ctx.q("#btn-flow-relay-retry-connect").hidden, false);
  assert.equal(install.open, true);
  assert.equal(ctx.q("[data-flow-relay=install-cmd]").textContent, command);
  assert.match(guide.textContent, /install-relay-daemon\.mjs install/);

  ctx.q("#btn-flow-relay-copy-install-cmd").click();
  await flushMicrotasks();
  assert.deepEqual(ctx.copiedTexts, [command]);

  ctx.q("#btn-flow-relay-retry-connect").click();
  await flushMicrotasks(12);
  const retryConnectMsg = ctx.sentMessages.find(message => message?.type === "pl.relay.connect");
  assert.deepEqual(retryConnectMsg, {
    type: "pl.relay.connect",
    forceReconnect: true,
  });
  assert.equal(Object.hasOwn(retryConnectMsg, "forceBootstrap"), false);
  assert.equal(install.open, true);
  assert.match(ctx.q("[data-flow-relay=detail]").textContent, /版本过旧/);
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.code, "native_host_outdated");
  assert.match(ctx.q("[data-flow-relay=feedback]").textContent, /版本过旧/);
  assert.doesNotMatch(ctx.q("[data-flow-relay=feedback]").textContent, /^正在/);

  install.querySelector("summary").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(install.open, false);
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState } } });
  await flushMicrotasks();
  assert.equal(install.open, false, "manual collapse stays closed for the same host failure");

  relayState = { ...relayState, bootstrapError: "native_permission_denied", lastError: "" };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  assert.equal(ctx.q("#btn-flow-relay-grant-native").hidden, false);
  assert.equal(ctx.q("#btn-flow-relay-retry-connect").hidden, false);

  ctx.q("#btn-flow-relay-grant-native").click();
  await flushMicrotasks(12);
  assert.deepEqual(permissionCalls, [{ permissions: ["nativeMessaging"] }]);
  const connects = ctx.sentMessages.filter(message => message?.type === "pl.relay.connect");
  assert.equal(connects.length, 2);
  assert.deepEqual(connects.at(-1), { type: "pl.relay.connect", forceBootstrap: true, forceReconnect: true });
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.equal(ctx.q("[data-flow-relay=feedback]").dataset.code, "native_host_outdated");
  assert.match(ctx.q("[data-flow-relay=feedback]").textContent, /版本过旧/);
  assert.doesNotMatch(ctx.q("[data-flow-relay=feedback]").textContent, /^正在/);
  assert.equal(ctx.root.innerHTML.includes("plm-secret-machine-id-9999"), false);
  assert.equal(ctx.root.innerHTML.includes("plb_secret_browser_token_abc987"), false);
});

test("waiting non-leader shows the unauthenticated role and refreshAuth promotes it", async (t) => {
  let relayState = {
    enabled: true,
    connected: true,
    authenticated: false,
    state: "connected",
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
    relayMode: "loopback",
    browserCount: 1,
    deviceName: "办公室 Mac",
    accountSlot: "主号",
    bootstrapError: "",
    lastError: "",
    daemonReachable: true,
    machineId: "plm-secret-machine-id-9999",
    browserToken: "plb_secret_browser_token_abc987",
  };
  const ctx = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.refreshAuth") {
        relayState = {
          ...relayState,
          role: "leader",
          isAuthLeader: true,
          mode: "relay_token",
          relayMode: "relay_token",
          authenticated: true,
        };
        return { ok: true, value: { ok: true } };
      }
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  assert.equal(formatRelayRoleLabel({ connected: true, role: "follower" }), "共享登录从节点");
  assert.equal(formatRelayRoleLabel({
    connected: true,
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
  }), "待认证浏览器（未登录网关）");
  assert.equal(ctx.q("[data-flow-relay=role]").textContent, "当前角色：待认证浏览器（未登录网关）");
  assert.equal(ctx.q("#btn-flow-relay-refresh-auth").hidden, false);
  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, true);
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, true);

  ctx.q("#btn-flow-relay-refresh-auth").click();
  await flushMicrotasks(12);
  assert.deepEqual(ctx.sentMessages.find(message => message?.type === "pl.relay.refreshAuth"), { type: "pl.relay.refreshAuth" });
  assert.equal(ctx.q("[data-flow-relay=role]").textContent, "当前角色：主认证浏览器");
  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, false);
  assert.equal(ctx.q("#btn-flow-relay-refresh-auth").hidden, true);
  assert.equal(ctx.q("#btn-flow-relay-create-pair-code").hidden, false);
  assert.equal(ctx.root.innerHTML.includes("plm-secret-machine-id-9999"), false);
  assert.equal(ctx.root.innerHTML.includes("plb_secret_browser_token_abc987"), false);
  assert.equal(ctx.storageSetCalls.length, 0);
});

test("malformed pair codes stay local and revoked state disables pair controls without hiding them", async (t) => {
  let relayState = {
    enabled: true,
    connected: false,
    state: "pair_required",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    browserCount: 0,
    lastError: "pair_required",
    bootstrapError: "",
  };
  const ctx = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const input = ctx.q("#flow-release-relay-pair-input");
  const button = ctx.q("#btn-flow-relay-pair");
  const feedback = ctx.q("[data-flow-relay=feedback]");
  assert.match(ctx.q("label[for='flow-release-relay-pair-input']").textContent, /仅从浏览器 \/ 指纹浏览器填写/);
  assert.match(input.getAttribute("placeholder"), /区分大小写/);
  assert.match(input.getAttribute("placeholder"), /43 位批量票据/);

  for (const bad of ["1234", "bad code"]) {
    input.value = bad;
    button.click();
    await flushMicrotasks(8);
    assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false, bad);
    assert.equal(feedback.dataset.tone, "alert");
    assert.equal(feedback.dataset.code, "invalid_pair_input");
    assert.match(feedback.textContent, /格式不正确/);
    assert.equal(button.disabled, false);
  }

  relayState = { ...relayState, state: "revoked", lastError: "device_revoked" };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(input.disabled, true);
  assert.equal(button.disabled, true);
  assert.equal(ctx.q("#btn-flow-relay-retry-connect").hidden, true);
  input.value = "Ab12_-Cd";
  button.click();
  await flushMicrotasks(8);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false);

  relayState = { ...relayState, state: "pair_required", lastError: "pair_required" };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  assert.equal(ctx.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(input.disabled, false);
  assert.equal(button.disabled, false);

  const sanitized = sanitizeRelaySnapshot({
    enabled: true,
    connected: false,
    state: "error",
    bootstrapError: "native_host_missing",
    daemonReachable: true,
    machineId: "plm-secret-machine-id-9999",
    browserToken: "plb_secret_browser_token_abc987",
  });
  assert.equal(sanitized.bootstrapError, "native_host_missing");
  assert.equal(sanitized.daemonReachable, true);
  assert.equal("machineId" in sanitized, false);
  assert.equal("browserToken" in sanitized, false);
  assert.equal(ctx.root.innerHTML.includes("plm-secret-machine-id-9999"), false);
  assert.equal(ctx.root.innerHTML.includes("plb_secret_browser_token_abc987"), false);
});

test("retry omits forceBootstrap and grantNative sets forceBootstrap strictly from hasBrowserToken", async (t) => {
  let relayState = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    browserCount: 0,
    hasBrowserToken: true,
    bootstrapError: "native_permission_denied",
    lastError: "",
  };
  const ctx = mountPanel(t, {
    ensureOptionalAccess: async () => true,
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      if (msg?.type === "pl.relay.connect") return { ok: true, value: relayState };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  // 1. Paired follower (hasBrowserToken: true): retry omits forceBootstrap completely.
  ctx.q("#btn-flow-relay-retry-connect").click();
  await flushMicrotasks(12);
  const connectsAfterRetry = ctx.sentMessages.filter(m => m?.type === "pl.relay.connect");
  assert.equal(connectsAfterRetry.length, 1);
  assert.deepEqual(connectsAfterRetry[0], { type: "pl.relay.connect", forceReconnect: true });
  assert.equal(Object.hasOwn(connectsAfterRetry[0], "forceBootstrap"), false);

  // 2. Paired follower (hasBrowserToken: true): grantNative sends forceBootstrap: false.
  ctx.q("#btn-flow-relay-grant-native").click();
  await flushMicrotasks(12);
  const connectsAfterGrantPaired = ctx.sentMessages.filter(m => m?.type === "pl.relay.connect");
  assert.equal(connectsAfterGrantPaired.length, 2);
  assert.deepEqual(connectsAfterGrantPaired[1], {
    type: "pl.relay.connect",
    forceBootstrap: false,
    forceReconnect: true,
  });

  // 3. Unpaired browser (hasBrowserToken: false): grantNative sends forceBootstrap: true,
  //    while retry still omits forceBootstrap.
  relayState = { ...relayState, hasBrowserToken: false };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();

  ctx.q("#btn-flow-relay-grant-native").click();
  await flushMicrotasks(12);
  ctx.q("#btn-flow-relay-retry-connect").click();
  await flushMicrotasks(12);
  const allConnects = ctx.sentMessages.filter(m => m?.type === "pl.relay.connect");
  assert.equal(allConnects.length, 4);
  assert.deepEqual(allConnects[2], {
    type: "pl.relay.connect",
    forceBootstrap: true,
    forceReconnect: true,
  });
  assert.deepEqual(allConnects[3], { type: "pl.relay.connect", forceReconnect: true });
  assert.equal(Object.hasOwn(allConnects[3], "forceBootstrap"), false);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("grantNative, retryConnect, and refreshAuth always render final action feedback across success, errors, pairing_in_progress, and waiting", async (t) => {
  let relayState = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    browserCount: 0,
    hasBrowserToken: false,
    bootstrapError: "native_permission_denied",
    lastError: "",
  };
  let nextConnectReply = null;
  let nextRefreshAuthReply = null;

  const ctx = mountPanel(t, {
    ensureOptionalAccess: async () => true,
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      if (msg?.type === "pl.relay.connect") return nextConnectReply;
      if (msg?.type === "pl.relay.refreshAuth") return nextRefreshAuthReply;
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const feedback = ctx.q("[data-flow-relay=feedback]");
  const retryBtn = ctx.q("#btn-flow-relay-retry-connect");
  const grantBtn = ctx.q("#btn-flow-relay-grant-native");
  const refreshBtn = ctx.q("#btn-flow-relay-refresh-auth");

  // 1. retryConnect -> pairing_in_progress
  nextConnectReply = { ok: true, value: { ok: false, code: "pairing_in_progress" } };
  retryBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "pairing_in_progress");
  assert.match(feedback.textContent, /正在配对本机中继，请稍候完成配对后再重试/);
  assert.doesNotMatch(feedback.textContent, /正在重新检测/);

  // 2. grantNative -> failure with daemon_unavailable / native_host_missing
  relayState = { ...relayState, bootstrapError: "native_host_missing", lastError: "daemon_unavailable" };
  nextConnectReply = { ok: true, value: { ok: false, code: "daemon_start_failed", error: "start failed" } };
  grantBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "native_host_missing");
  assert.match(feedback.textContent, /未安装 Native Host/);
  assert.doesNotMatch(feedback.textContent, /^正在/);

  // 3. retryConnect -> runtime error (when bootstrapError cleared)
  relayState = { ...relayState, bootstrapError: "", lastError: "daemon_unavailable" };
  nextConnectReply = { ok: false, error: "Background worker disconnected" };
  retryBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "runtime_error");
  assert.match(feedback.textContent, /Background worker disconnected/);

  // 4. retryConnect -> daemon_unavailable snapshot (ok reply)
  nextConnectReply = { ok: true, value: relayState };
  retryBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "daemon_unavailable");
  assert.match(feedback.textContent, /未检测到本机中继服务/);

  // 5. retryConnect -> connecting (neutral, not stuck on "正在重新检测…")
  relayState = { ...relayState, state: "connecting", bootstrapError: "", lastError: "" };
  nextConnectReply = { ok: true, value: relayState };
  retryBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, undefined);
  assert.equal(feedback.textContent, "已发起本机中继连接，正在等待握手确认…");

  // 6. grantNative -> connected waiting non-leader (ok feedback)
  relayState = { ...relayState, state: "error", bootstrapError: "native_permission_denied", lastError: "" };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  assert.equal(grantBtn.hidden, false);
  relayState = {
    enabled: true,
    connected: true,
    authenticated: false,
    state: "connected",
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
    relayMode: "loopback",
    browserCount: 1,
    hasBrowserToken: true,
    bootstrapError: "",
    lastError: "",
  };
  nextConnectReply = { ok: true, value: relayState };
  grantBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "ok");
  assert.match(feedback.textContent, /等待主认证浏览器登录公司网关/);
  assert.equal(refreshBtn.hidden, false);

  // 7. refreshAuth -> still waiting (unlogged-in) shows alert prompting login
  nextRefreshAuthReply = { ok: true, value: relayState };
  refreshBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "auth_required");
  assert.match(feedback.textContent, /仍未检测到公司网关登录.*打开管理台 \/ 登录/);
  assert.doesNotMatch(feedback.textContent, /^正在/);

  // 8. refreshAuth -> runtime failure shows alert
  nextRefreshAuthReply = { ok: false, error: "网关认证探测超时" };
  refreshBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.dataset.code, "runtime_error");
  assert.match(feedback.textContent, /网关认证探测超时/);

  // 9. refreshAuth -> promoted to leader shows ok feedback
  relayState = {
    ...relayState,
    authenticated: true,
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    relayMode: "relay_token",
  };
  nextRefreshAuthReply = { ok: true, value: relayState };
  refreshBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "ok");
  assert.match(feedback.textContent, /已识别公司网关登录.*主认证浏览器/);
  assert.equal(refreshBtn.hidden, true);

  // 10. retryConnect -> connected online shows ok feedback
  relayState = {
    ...relayState,
    connected: false,
    state: "disconnected",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    lastError: "",
    bootstrapError: "",
  };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  relayState = {
    ...relayState,
    connected: true,
    state: "connected",
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    relayMode: "relay_token",
  };
  nextConnectReply = { ok: true, value: relayState };
  retryBtn.click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.tone, "ok");
  assert.equal(feedback.textContent, "本机多浏览器中继已在线。");
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("dismissed install guide stays collapsed across transient connecting and same-failure retries, reopens on new failure or reset", async (t) => {
  let relayState = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    browserCount: 0,
    bootstrapError: "native_host_missing",
    lastError: "",
  };
  const ctx = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      if (msg?.type === "pl.relay.connect") {
        // Simulate transient connecting state before landing back on the same failure key.
        ctx.emitStorageChange({
          "pagelens.relay.status.v1": {
            newValue: { ...relayState, state: "connecting", bootstrapError: "", lastError: "" },
          },
        });
        return { ok: true, value: relayState };
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const install = ctx.q("[data-flow-relay=install-guide]");
  assert.equal(install.open, true, "auto-opens on initial native_host_missing");

  // User manually collapses the guide.
  install.querySelector("summary").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(install.open, false);

  // Transient empty-key states (connecting, pair_required, native_permission_denied) keep collapse memory.
  for (const transient of [
    { ...relayState, state: "connecting", bootstrapError: "", lastError: "" },
    { ...relayState, state: "pair_required", bootstrapError: "", lastError: "pair_required" },
    { ...relayState, state: "error", bootstrapError: "native_permission_denied", lastError: "" },
  ]) {
    ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: transient } });
    await flushMicrotasks();
    assert.equal(install.open, false);
  }

  // Returning to the SAME failure key (via storage and via retry click) must NOT reopen it.
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState } } });
  await flushMicrotasks();
  assert.equal(install.open, false, "stays collapsed when same failure returns after transient states");

  ctx.q("#btn-flow-relay-retry-connect").click();
  await flushMicrotasks(12);
  assert.equal(install.open, false, "stays collapsed across retry returning the same failure key");

  // A DIFFERENT non-empty failure key MUST reopen the guide.
  relayState = { ...relayState, bootstrapError: "", lastError: "daemon_unavailable" };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  assert.equal(install.open, true, "reopens for a different non-empty failure key");

  // Collapse again, then reset via connected: true -> same failure later MUST reopen.
  install.querySelector("summary").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(install.open, false);

  ctx.emitStorageChange({
    "pagelens.relay.status.v1": {
      newValue: {
        enabled: true,
        connected: true,
        state: "connected",
        role: "leader",
        isAuthLeader: true,
        mode: "relay_token",
        browserCount: 1,
        bootstrapError: "",
        lastError: "",
      },
    },
  });
  await flushMicrotasks();
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState } } });
  await flushMicrotasks();
  assert.equal(install.open, true, "resets collapse after connected: true");

  // Collapse again, then reset via enabled: false -> same failure later MUST reopen.
  install.querySelector("summary").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(install.open, false);

  ctx.emitStorageChange({
    "pagelens.relay.status.v1": {
      newValue: {
        enabled: false,
        connected: false,
        state: "disabled",
        role: "direct",
        mode: "direct",
        browserCount: 0,
        bootstrapError: "",
        lastError: "",
      },
    },
  });
  await flushMicrotasks();
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState } } });
  await flushMicrotasks();
  assert.equal(install.open, true, "resets collapse after enabled: false");
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("install command only appends --extension-id for strict 32-char a-p Chrome extension IDs", async (t) => {
  const validId = "abcdefghijklmnopabcdefghijklmnop";
  const validCtx = mountPanel(t, { runtimeId: validId });
  await flushMicrotasks();
  const expectedValid = `node native/install-native-host.mjs --extension-id ${validId}`;
  assert.equal(validCtx.q("[data-flow-relay=install-cmd]").textContent, expectedValid);
  validCtx.q("#btn-flow-relay-copy-install-cmd").click();
  await flushMicrotasks();
  assert.deepEqual(validCtx.copiedTexts, [expectedValid]);

  const invalidIds = [
    "",
    " abcdefghijklmnopabcdefghijklmnop ",
    "abcdefghijklmnop",
    "abcdefghijklmnopabcdefghijklmnopa",
    "ext-abc",
    "bad id; rm",
    "abcdefghijklmnopqrstuvwxyzabcdef",
    "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP",
  ];
  for (const badId of invalidIds) {
    const ctx = mountPanel(t, { runtimeId: badId });
    await flushMicrotasks();
    assert.equal(
      ctx.q("[data-flow-relay=install-cmd]").textContent,
      "node native/install-native-host.mjs",
      `rejected invalid id: ${JSON.stringify(badId)}`,
    );
    ctx.q("#btn-flow-relay-copy-install-cmd").click();
    await flushMicrotasks();
    assert.deepEqual(ctx.copiedTexts, ["node native/install-native-host.mjs"]);
    assert.deepEqual(ctx.jsdomErrors, []);
  }
});

test("failed device_revoked toggle immediately renders revoked state and monotonic status sequence rejects stale out-of-order responses", async (t) => {
  // Part A: Failed toggle with { ok: false, code: "device_revoked", state: "disabled" }
  //         while an earlier in-flight pl.relay.status resolves later with stale connected state.
  let resolveSlowStatus = null;
  let statusCallCount = 0;
  const nextToggleReply = {
    ok: true,
    value: {
      ok: false,
      code: "device_revoked",
      state: "disabled",
      machineId: "plm-secret-machine-id-9999",
      browserToken: "plb_secret_browser_token_abc987",
    },
  };

  const ctxA = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") {
        statusCallCount += 1;
        if (statusCallCount === 1) {
          return {
            ok: true,
            value: {
              enabled: false,
              connected: false,
              state: "disabled",
              role: "direct",
              mode: "direct",
              browserCount: 0,
            },
          };
        }
        return await new Promise((resolve) => {
          resolveSlowStatus = resolve;
        });
      }
      if (msg?.type === "pl.relay.setEnabled") {
        return nextToggleReply;
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  // Start an in-flight status refresh BEFORE the failed toggle.
  const slowRefresh = ctxA.handle.refreshRelayStatus();
  await flushMicrotasks();
  assert.equal(typeof resolveSlowStatus, "function");

  const toggleA = ctxA.q("#flow-release-relay-enabled");
  toggleA.checked = true;
  toggleA.dispatchEvent(new ctxA.window.Event("change", { bubbles: true }));
  await flushMicrotasks(12);

  assert.equal(toggleA.checked, false);
  assert.equal(ctxA.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.equal(ctxA.q("[data-flow-relay=state]").textContent, "已吊销");
  assert.equal(ctxA.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(ctxA.q("#flow-release-relay-pair-input").disabled, true);
  assert.equal(ctxA.q("#btn-flow-relay-pair").disabled, true);
  assert.equal(ctxA.q("#btn-flow-relay-retry-connect").hidden, true);
  assert.equal(ctxA.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.equal(ctxA.q("[data-flow-relay=feedback]").dataset.code, "device_revoked");
  assert.match(ctxA.q("[data-flow-relay=feedback]").textContent, /移除或撤销/);
  assert.equal(ctxA.root.innerHTML.includes("plm-secret-machine-id-9999"), false);
  assert.equal(ctxA.root.innerHTML.includes("plb_secret_browser_token_abc987"), false);

  // Older in-flight pl.relay.status now resolves with stale connected: true -> MUST be ignored!
  resolveSlowStatus({
    ok: true,
    value: {
      enabled: true,
      connected: true,
      state: "connected",
      role: "leader",
      isAuthLeader: true,
      mode: "relay_token",
      browserCount: 2,
    },
  });
  await slowRefresh;
  await flushMicrotasks();
  assert.equal(ctxA.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.equal(ctxA.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(ctxA.q("#flow-release-relay-pair-input").disabled, true);
  assert.equal(ctxA.q("#btn-flow-relay-pair").disabled, true);

  // Part B: Failed toggle with { ok: false, state: "revoked", error: "..." } (no code)
  //         works for both wrapped and unwrapped replies, and shows device_revoked feedback.
  for (const replyShape of [
    { ok: true, value: { ok: false, state: "revoked", error: "backend refused" } },
    { ok: false, state: "revoked", error: "backend refused" },
  ]) {
    const ctxB = mountPanel(t, {
      onMessage: async (msg) => {
        if (msg?.type === "pl.relay.status") {
          return {
            ok: true,
            value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 },
          };
        }
        if (msg?.type === "pl.relay.setEnabled") return replyShape;
        return { ok: true, value: {} };
      },
    });
    await flushMicrotasks();
    const toggleB = ctxB.q("#flow-release-relay-enabled");
    toggleB.checked = true;
    toggleB.dispatchEvent(new ctxB.window.Event("change", { bubbles: true }));
    await flushMicrotasks(12);
    assert.equal(toggleB.checked, false);
    assert.equal(ctxB.q("[data-flow-relay=state]").dataset.state, "revoked");
    assert.equal(ctxB.q("[data-flow-relay=follower-panel]").hidden, false);
    assert.equal(ctxB.q("#flow-release-relay-pair-input").disabled, true);
    assert.equal(ctxB.q("#btn-flow-relay-pair").disabled, true);
    assert.equal(ctxB.q("[data-flow-relay=feedback]").dataset.tone, "alert");
    assert.equal(ctxB.q("[data-flow-relay=feedback]").dataset.code, "device_revoked");
    assert.match(ctxB.q("[data-flow-relay=feedback]").textContent, /移除或撤销/);
  }

  // Part C: Concurrent refreshRelayStatus out-of-order responses + DEVICE_REVOKED / revokedState guard.
  const pending = [];
  const ctxC = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") {
        return await new Promise((resolve) => {
          pending.push(resolve);
        });
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  pending.shift()({
    ok: true,
    value: { enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true, mode: "relay_token", browserCount: 2 },
  });
  await flushMicrotasks();
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "connected");

  // Issue two concurrent status requests; the newer (#2) resolves first, older (#1) resolves second.
  const req1 = ctxC.handle.refreshRelayStatus();
  const req2 = ctxC.handle.refreshRelayStatus();
  await flushMicrotasks();
  assert.equal(pending.length, 2);
  const [resolve1, resolve2] = pending.splice(0, 2);

  resolve2({
    ok: true,
    value: { enabled: true, connected: false, state: "pair_required", role: "direct", mode: "direct", browserCount: 0, lastError: "pair_required" },
  });
  await req2;
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "pair_required");

  resolve1({
    ok: true,
    value: { enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true, mode: "relay_token", browserCount: 5 },
  });
  await req1;
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "pair_required", "older in-flight response must not overwrite newer snapshot");

  // Emit DEVICE_REVOKED runtime message while another refresh is in-flight; stale non-revoked responses are ignored.
  const reqBeforeRevoke = ctxC.handle.refreshRelayStatus();
  await flushMicrotasks();
  const resolveBeforeRevoke = pending.shift();

  ctxC.emitRuntimeMessage({ type: FLOW_RELEASE_MESSAGES.DEVICE_REVOKED, reason: "DEVICE_REVOKED" });
  await flushMicrotasks();
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.equal(ctxC.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(ctxC.q("#flow-release-relay-pair-input").disabled, true);
  assert.equal(ctxC.q("#btn-flow-relay-pair").disabled, true);

  resolveBeforeRevoke({
    ok: true,
    value: { enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true, mode: "relay_token", browserCount: 3 },
  });
  await reqBeforeRevoke;
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "revoked");

  // Even a stale storage snapshot while revokedState is active must not overwrite revoked state.
  ctxC.emitStorageChange({
    "pagelens.relay.status.v1": {
      newValue: { enabled: true, connected: true, state: "connected", role: "leader", isAuthLeader: true, mode: "relay_token", browserCount: 3 },
    },
  });
  await flushMicrotasks();
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.equal(ctxC.q("#flow-release-relay-pair-input").disabled, true);
  assert.equal(ctxC.q("#btn-flow-relay-pair").disabled, true);

  // Clearing revokedState allows recovery on the next status update.
  ctxC.emitStorageChange({
    [FLOW_RELEASE_STORAGE_KEYS.revokedState]: { oldValue: { revoked: true } },
  });
  ctxC.emitStorageChange({
    "pagelens.relay.status.v1": {
      newValue: { enabled: true, connected: false, state: "pair_required", role: "direct", mode: "direct", browserCount: 0, lastError: "pair_required" },
    },
  });
  await flushMicrotasks();
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "pair_required");
  assert.equal(ctxC.q("#flow-release-relay-pair-input").disabled, false);
  assert.equal(ctxC.q("#btn-flow-relay-pair").disabled, false);

  // Also verify revokedState storage change immediately transitions relay UI to revoked.
  ctxC.emitStorageChange({
    [FLOW_RELEASE_STORAGE_KEYS.revokedState]: { newValue: { revoked: true, reason: "admin_revoked" } },
  });
  await flushMicrotasks();
  assert.equal(ctxC.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.equal(ctxC.q("[data-flow-relay=follower-panel]").hidden, false);
  assert.equal(ctxC.q("#flow-release-relay-pair-input").disabled, true);
  assert.equal(ctxC.q("#btn-flow-relay-pair").disabled, true);
  assert.deepEqual(ctxA.jsdomErrors, []);
  assert.deepEqual(ctxC.jsdomErrors, []);
});

test("synchronous summary click keeps install guide collapsed before async toggle fires and still reopens on new failure key", async (t) => {
  let relayState = {
    enabled: true,
    connected: false,
    state: "error",
    role: "direct",
    isAuthLeader: false,
    mode: "direct",
    browserCount: 0,
    bootstrapError: "native_host_missing",
    lastError: "",
  };
  const ctx = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const install = ctx.q("[data-flow-relay=install-guide]");
  assert.equal(install.open, true, "auto-opens on initial native_host_missing");

  let toggleEvents = 0;
  install.addEventListener("toggle", () => {
    toggleEvents += 1;
  });

  // Collapse via <summary> click, then emit the same failure SYNCHRONOUSLY before async toggle runs.
  install.querySelector("summary").click();
  assert.equal(install.open, false, "summary click closes details immediately");
  assert.equal(toggleEvents, 0, "async toggle event has not fired yet");

  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState } } });
  assert.equal(toggleEvents, 0, "same-failure status update ran before async toggle");
  assert.equal(install.open, false, "remains collapsed synchronously before async toggle fires");

  // Wait for the queued async toggle macrotask to settle, then verify stability.
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(toggleEvents >= 1, true, "async toggle macrotask settled");
  assert.equal(install.open, false, "remains collapsed after async toggle settles");

  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState } } });
  await flushMicrotasks();
  assert.equal(install.open, false, "remains collapsed on subsequent same-failure status update");

  // A different failure key must still reopen the install guide.
  relayState = { ...relayState, bootstrapError: "native_host_outdated" };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();
  assert.equal(install.open, true, "different failure key reopens the install guide");
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("mid-toggle shared revocation reconciles relay checkbox to false even when setEnabled is stale or fails and status refresh errors", async (t) => {
  // Part A: Mid-enable-toggle revocation + stale non-error setEnabled + failed pl.relay.status refresh.
  let resolveEnable = null;
  let statusCalls = 0;
  const ctxEnable = mountPanel(t, {
    ensureOptionalAccess: async () => true,
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") {
        statusCalls += 1;
        if (statusCalls === 1) {
          return {
            ok: true,
            value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 },
          };
        }
        return { ok: false, code: "runtime_error", error: "status unavailable" };
      }
      if (msg?.type === "pl.relay.setEnabled") {
        return await new Promise((resolve) => {
          resolveEnable = resolve;
        });
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const toggleEnable = ctxEnable.q("#flow-release-relay-enabled");
  assert.equal(toggleEnable.checked, false);

  toggleEnable.checked = true;
  toggleEnable.dispatchEvent(new ctxEnable.window.Event("change", { bubbles: true }));
  await flushMicrotasks();
  assert.equal(typeof resolveEnable, "function");
  assert.equal(toggleEnable.disabled, true);

  // Shared revocation arrives while pl.relay.setEnabled is still in flight.
  ctxEnable.emitStorageChange({
    [FLOW_RELEASE_STORAGE_KEYS.revokedState]: {
      newValue: {
        revoked: true,
        reason: "DEVICE_REVOKED",
        gatewayBase: "https://gw.example.com/ai-agent-node",
      },
    },
  });
  assert.equal(ctxEnable.q("[data-flow-relay=state]").dataset.state, "revoked");

  // setEnabled resolves with a stale non-error connecting snapshot while subsequent status refresh fails.
  resolveEnable({
    ok: true,
    value: { enabled: true, connected: false, state: "connecting", role: "direct", mode: "direct", browserCount: 0 },
  });
  await flushMicrotasks(16);

  assert.equal(toggleEnable.checked, false, "finally block reconciles checkbox to false on revoked snapshot");
  assert.equal(toggleEnable.disabled, false);
  assert.equal(ctxEnable.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.equal(ctxEnable.q("[data-flow-relay=feedback]").dataset.tone, "alert");
  assert.equal(ctxEnable.q("[data-flow-relay=feedback]").dataset.code, "device_revoked");
  assert.equal(ctxEnable.q("#flow-release-relay-pair-input").disabled, true);
  assert.equal(ctxEnable.q("#btn-flow-relay-pair").disabled, true);
  assert.deepEqual(ctxEnable.jsdomErrors, []);

  // Part B: Mid-disable-toggle DEVICE_REVOKED + failed setEnabled must not revert checkbox back to true.
  let resolveDisable = null;
  const ctxDisable = mountPanel(t, {
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") {
        return {
          ok: true,
          value: {
            enabled: true,
            connected: true,
            state: "connected",
            role: "leader",
            isAuthLeader: true,
            mode: "relay_token",
            browserCount: 2,
          },
        };
      }
      if (msg?.type === "pl.relay.setEnabled") {
        return await new Promise((resolve) => {
          resolveDisable = resolve;
        });
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const toggleDisable = ctxDisable.q("#flow-release-relay-enabled");
  assert.equal(toggleDisable.checked, true);

  toggleDisable.checked = false;
  toggleDisable.dispatchEvent(new ctxDisable.window.Event("change", { bubbles: true }));
  await flushMicrotasks();
  assert.equal(typeof resolveDisable, "function");
  assert.equal(toggleDisable.disabled, true);

  ctxDisable.emitRuntimeMessage({ type: FLOW_RELEASE_MESSAGES.DEVICE_REVOKED, reason: "DEVICE_REVOKED" });
  assert.equal(ctxDisable.q("[data-flow-relay=state]").dataset.state, "revoked");

  resolveDisable({ ok: false, error: "Native host 不可用" });
  await flushMicrotasks(16);

  assert.equal(toggleDisable.checked, false, "revoked device stays unchecked even when disable toggle errors");
  assert.equal(toggleDisable.disabled, false);
  assert.equal(ctxDisable.q("[data-flow-relay=state]").dataset.state, "revoked");
  assert.deepEqual(ctxDisable.jsdomErrors, []);
});

test("background leader promotion clears stale auth_required and waiting feedback while preserving unrelated feedback", async (t) => {
  const clock = createFakeClock(1_700_000_000_000);
  let relayState = {
    enabled: true,
    connected: true,
    authenticated: false,
    state: "connected",
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
    relayMode: "loopback",
    browserCount: 1,
    deviceName: "办公室 Mac",
    accountSlot: "主号",
  };
  const ctx = mountPanel(t, {
    clock,
    onMessage: async (msg) => {
      if (msg?.type === "pl.relay.status") return { ok: true, value: relayState };
      if (msg?.type === "pl.relay.refreshAuth") return { ok: true, value: relayState };
      if (msg?.type === "pl.relay.createPairCode") {
        return {
          ok: true,
          value: { ok: true, code: "Ab12_-Cd", expiresAt: clock.now() + 120_000, ttlMs: 120_000 },
        };
      }
      return { ok: true, value: {} };
    },
  });
  await flushMicrotasks();

  const feedback = ctx.q("[data-flow-relay=feedback]");

  // 1. Trigger stale auth_required feedback via refreshAuth while still waiting.
  ctx.q("#btn-flow-relay-refresh-auth").click();
  await flushMicrotasks(12);
  assert.equal(feedback.dataset.code, "auth_required");
  assert.equal(feedback.dataset.tone, "alert");
  assert.equal(feedback.className, "status bad");
  assert.match(feedback.textContent, /仍未检测到公司网关登录/);

  // 2. Background storage update promotes this browser to Leader -> clears stale auth_required feedback cleanly.
  relayState = {
    ...relayState,
    authenticated: true,
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    relayMode: "relay_token",
    browserCount: 2,
  };
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relayState } });
  await flushMicrotasks();

  assert.equal(feedback.textContent, "");
  assert.equal(feedback.dataset.code, undefined);
  assert.equal(feedback.dataset.tone, undefined);
  assert.equal(feedback.className, "status");
  assert.equal(ctx.q("[data-flow-relay=leader-panel]").hidden, false);
  assert.equal(ctx.q("#btn-flow-relay-refresh-auth").hidden, true);

  // 3. Stale waiting code is also cleared on leader status updates.
  feedback.textContent = "正在等待主浏览器登录";
  feedback.dataset.tone = "alert";
  feedback.dataset.code = "waiting";
  feedback.className = "status bad";
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState, browserCount: 2 } } });
  await flushMicrotasks();
  assert.equal(feedback.textContent, "");
  assert.equal(feedback.dataset.code, undefined);
  assert.equal(feedback.dataset.tone, undefined);
  assert.equal(feedback.className, "status");

  // 4. Unrelated feedback (e.g. pair code generation / copy) is preserved on subsequent leader status updates.
  ctx.q("#btn-flow-relay-create-pair-code").click();
  await flushMicrotasks(10);
  assert.equal(feedback.dataset.tone, "ok");
  assert.match(feedback.textContent, /已生成 8 位配对码/);

  ctx.q("#btn-flow-relay-copy-pair-code").click();
  await flushMicrotasks();
  assert.equal(feedback.textContent, "已复制 8 位浏览器配对码。");
  assert.equal(feedback.dataset.tone, "ok");
  assert.equal(feedback.className, "status ok");

  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: { ...relayState, browserCount: 3 } } });
  await flushMicrotasks();
  assert.equal(feedback.textContent, "已复制 8 位浏览器配对码。");
  assert.equal(feedback.dataset.tone, "ok");
  assert.equal(feedback.className, "status ok");
  assert.deepEqual(ctx.jsdomErrors, []);
});

const QUICK_CONNECTED_TEXT = "已一键连接，可直接接收 Bot 任务（无需安装命令行或配对码）。";
const PASSIVE_LOGIN_TEXT = "工作台登录已失效，请点击「打开管理台 / 登录」。登录后会自动检测连接。";
const QUICK_LOGIN_TEXT = "尚未登录公司工作台，已为你打开登录页；登录完成后回来再点一次「一键连接」即可，无需命令行或配对码。";
const QUICK_NEED_URL_TEXT = "请先在下方填写公司网关地址后再点「一键连接」。";

function connectedGatewayStatus(extra = {}) {
  return {
    enabled: true,
    lockedByPackagedDefaults: false,
    baseUrl: "https://gw.example.com/ai-agent-node",
    deviceId: "pl-device-001",
    deviceName: "办公室 Mac",
    accountSlot: "主号",
    taskPollingEnabled: true,
    opsUrl: "https://gw.example.com/ai-agent-node/ai-agent-web/ops",
    revoked: false,
    revokedState: null,
    ...extra,
  };
}

test("quick connect is visible for dev and locked packages while the relay drawer hides CLI", async (t) => {
  for (const locked of [true, false]) {
    const ctx = mountPanel(t, {
      flowStatus: {
        lockedByPackagedDefaults: locked,
        enabled: false,
        taskPollingEnabled: false,
        baseUrl: locked ? "https://gw.example.com/ai-agent-node" : "",
      },
    });
    await flushMicrotasks();
    const button = ctx.q("#btn-flow-release-quick-connect");
    const drawer = ctx.q("#flow-release-relay-drawer");
    const install = ctx.q("[data-flow-relay=install-guide]");
    const command = ctx.q("[data-flow-relay=install-cmd]");
    assert.equal(button.hidden, false);
    assert.equal(button.closest("#flow-release-dev-form"), null);
    assert.equal(button.textContent, "一键连接并开启 Bot 接单");
    assert.equal(ctx.q("#flow-release-dev-form").hidden, locked);
    assert.equal(drawer.open, false);
    assert.equal(install.open, false);
    assert.equal(command.closest("#flow-release-relay-drawer").open, false);
    assert.equal(command.closest("[data-flow-relay=install-guide]").open, false);
    assert.doesNotMatch(ctx.q("[data-flow-release=quick-status]").textContent, /install-native-host/);
    assert.doesNotMatch(ctx.q("[data-flow-release=status]").textContent, /install-native-host/);
    assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  }
});

test("quick connect asks for a gateway address and focuses the unlocked field", async (t) => {
  let connects = 0;
  const ctx = mountPanel(t, {
    flowStatus: {
      lockedByPackagedDefaults: false,
      enabled: false,
      taskPollingEnabled: false,
      baseUrl: "",
    },
    flowRelease: {
      connectGateway: async () => {
        connects += 1;
        return { ok: false, message: "不应被调用" };
      },
    },
  });
  await flushMicrotasks();
  ctx.q("#flow-release-base-url").value = "   ";
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks();
  assert.equal(connects, 0);
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_NEED_URL_TEXT);
  assert.equal(ctx.q("[data-flow-release=status]").textContent, QUICK_NEED_URL_TEXT);
  assert.equal(ctx.q("#flow-release-dev-form").hidden, false);
  assert.equal(ctx.document.activeElement, ctx.q("#flow-release-base-url"));
  assert.equal(ctx.q("#btn-flow-release-quick-connect").disabled, false);
});

test("locked package without a saved gateway does not reveal the dev form", async (t) => {
  let connects = 0;
  const ctx = mountPanel(t, {
    flowStatus: {
      lockedByPackagedDefaults: true,
      enabled: false,
      taskPollingEnabled: false,
      baseUrl: "",
    },
    flowRelease: {
      connectGateway: async () => {
        connects += 1;
        return { ok: true };
      },
    },
  });
  await flushMicrotasks();
  ctx.q("#flow-release-base-url").value = "";
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks();
  assert.equal(connects, 0);
  assert.equal(ctx.q("#flow-release-dev-form").hidden, true);
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_NEED_URL_TEXT);
});

test("quick connect chains gateway, catalog, polling and pollNow without Native Host or pairing", async (t) => {
  const order = [];
  let releaseConnect;
  const gate = new Promise(resolve => { releaseConnect = resolve; });
  const ctx = mountPanel(t, {
    flowStatus: {
      lockedByPackagedDefaults: false,
      enabled: false,
      taskPollingEnabled: false,
      baseUrl: "",
    },
    flowRelease: {
      connectGateway: async ({ baseUrl }) => {
        order.push(["connect", baseUrl]);
        await gate;
        return {
          ok: true,
          status: connectedGatewayStatus({ lockedByPackagedDefaults: false, taskPollingEnabled: false }),
        };
      },
      fetchCatalog: async () => {
        order.push("catalog");
        return { ok: true, mode: "remote", flows: [], identity: { tenantId: "acme", userId: "9" } };
      },
      listIndustries: async () => {
        order.push("industries");
        throw new Error("industries unavailable");
      },
      saveConfig: async (patch) => {
        order.push(["save", patch]);
        return {
          ok: true,
          enabled: true,
          baseUrl: "https://gw.example.com/ai-agent-node",
          taskPollingEnabled: true,
        };
      },
    },
  });
  await flushMicrotasks();
  const button = ctx.q("#btn-flow-release-quick-connect");
  ctx.q("#flow-release-base-url").value = "  https://gw.example.com/ai-agent-node  ";
  button.click();
  button.click();
  await flushMicrotasks(4);
  assert.deepEqual(order, [["connect", "https://gw.example.com/ai-agent-node"]]);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "连接中…");
  releaseConnect();
  await flushMicrotasks(24);
  assert.deepEqual(order, [
    ["connect", "https://gw.example.com/ai-agent-node"],
    "catalog",
    "industries",
    ["save", { taskPollingEnabled: true }],
  ]);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.setEnabled"), false);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.connect"), false);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_CONNECTED_TEXT);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "重新检查连接");
  assert.equal(ctx.q("#flow-release-task-polling").checked, true);
  assert.equal(ctx.q("#flow-release-relay-drawer").open, false);
  assert.equal(ctx.q("[data-flow-relay=install-guide]").open, false);
  assert.equal(ctx.q("[data-flow-release=account]").textContent, "当前账号：acme:9");
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("quick connect guides an unsigned-in gateway to the login page without CLI commands", async (t) => {
  const opened = [];
  const ctx = mountPanel(t, {
    flowStatus: {
      lockedByPackagedDefaults: true,
      enabled: true,
      baseUrl: "https://gw.example.com/ai-agent-node",
      taskPollingEnabled: false,
      opsUrl: "https://gw.example.com/ai-agent-node/ai-agent-web/ops",
    },
    tabs: {
      create: async (options) => {
        opened.push(options);
        return { id: 1 };
      },
    },
    flowRelease: {
      connectGateway: async () => ({ ok: false, code: "auth_required", message: "未登录公司网关" }),
      fetchCatalog: async () => {
        throw new Error("catalog should not run before login");
      },
    },
  });
  await flushMicrotasks();
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(12);
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_LOGIN_TEXT);
  assert.equal(ctx.q("[data-flow-release=status]").textContent, QUICK_LOGIN_TEXT);
  assert.equal(ctx.q("#flow-release-ops-link").hidden, false);
  assert.equal(ctx.q("#flow-release-ops-link").getAttribute("href"), "https://gw.example.com/ai-agent-node/ai-agent-web/ops");
  assert.deepEqual(opened, [{ url: "https://gw.example.com/ai-agent-node/ai-agent-web/ops" }]);
  assert.equal(ctx.q("#flow-release-relay-drawer").open, false);
  assert.equal(ctx.q("[data-flow-relay=install-guide]").open, false);
  assert.doesNotMatch(ctx.q("[data-flow-release=quick-status]").textContent, /install-native-host/);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").disabled, false);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "一键连接并开启 Bot 接单");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("quick connect treats HTTP 401 as login guidance and uses an injected window.open", async (t) => {
  const opened = [];
  const ctx = mountPanel(t, {
    flowStatus: {
      enabled: false,
      lockedByPackagedDefaults: false,
      baseUrl: "https://gw.example.com/ai-agent-node",
      taskPollingEnabled: false,
    },
    flowRelease: {
      connectGateway: async () => ({ ok: false, status: 401, message: "HTTP 401" }),
    },
  });
  await flushMicrotasks();
  ctx.window.open = (url) => {
    opened.push(url);
    return null;
  };
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(8);
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_LOGIN_TEXT);
  assert.equal(ctx.q("#flow-release-ops-link").hidden, false);
  assert.equal(ctx.q("#flow-release-ops-link").getAttribute("href"), "https://gw.example.com/ai-agent-node/ai-agent-web/ops");
  assert.deepEqual(opened, ["https://gw.example.com/ai-agent-node/ai-agent-web/ops"]);
  assert.equal(ctx.q("#flow-release-relay-drawer").open, false);
  assert.doesNotMatch(ctx.q("[data-flow-release=status]").textContent, /install-native-host/);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("quick connect disables a broken local relay and succeeds by direct polling", async (t) => {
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
  const seenBases = [];
  const ctx = mountPanel(t, {
    flowStatus: {
      enabled: true,
      lockedByPackagedDefaults: true,
      baseUrl: "https://gw.example.com/ai-agent-node",
      taskPollingEnabled: false,
    },
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled") {
        relay = {
          enabled: false,
          connected: false,
          state: "disabled",
          role: "direct",
          mode: "direct",
          browserCount: 0,
          bootstrapError: "",
          lastError: "",
        };
        return { ok: true, value: relay };
      }
      return { ok: true, value: relay };
    },
    flowRelease: {
      connectGateway: async ({ baseUrl }) => {
        seenBases.push(baseUrl);
        return { ok: true, status: connectedGatewayStatus({ lockedByPackagedDefaults: true, taskPollingEnabled: false }) };
      },
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus({ lockedByPackagedDefaults: true }), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(16);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, true);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(20);
  const types = ctx.sentMessages.map(message => message?.type);
  const disabledAt = types.lastIndexOf("pl.relay.setEnabled");
  const pollAt = types.lastIndexOf("pl.flowTasks.pollNow");
  assert.deepEqual(seenBases, ["https://gw.example.com/ai-agent-node"]);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.connect"), false);
  assert.deepEqual(ctx.sentMessages.find(message => message?.type === "pl.relay.setEnabled"), {
    type: "pl.relay.setEnabled",
    enabled: false,
  });
  assert.ok(disabledAt >= 0 && pollAt > disabledAt);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, false);
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_CONNECTED_TEXT);
  assert.equal(ctx.q("#flow-release-relay-drawer").open, false);
  assert.equal(ctx.q("[data-flow-relay=install-guide]").open, false);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "重新检查连接");
});

test("quick connect uses direct polling if the local relay has no binding ID", async (t) => {
  let relay = {
    enabled: true,
    connected: true,
    state: "connected",
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    browserCount: 1,
  };
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled" && message.enabled === false) {
        relay = {
          enabled: false,
          connected: false,
          state: "disabled",
          role: "direct",
          mode: "direct",
          browserCount: 0,
        };
      }
      return { ok: true, value: relay };
    },
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus({ taskPollingEnabled: false }) }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(12);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, true);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(20);
  assert.deepEqual(ctx.sentMessages.find(message => message?.type === "pl.relay.setEnabled"), {
    type: "pl.relay.setEnabled",
    enabled: false,
  });
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, false);
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_CONNECTED_TEXT);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
});

test("dev form submit (授权并连接) preserves a registered relay", async (t) => {
  let relay = {
    enabled: true,
    connected: true,
    relayId: "plr_host_active",
    state: "connected",
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    browserCount: 1,
  };
  const savedPatches = [];
  let currentStatus = {
    enabled: false,
    lockedByPackagedDefaults: false,
    baseUrl: "http://localhost:8811",
    taskPollingEnabled: false,
  };
  const ctx = mountPanel(t, {
    flowStatus: currentStatus,
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled" && message.enabled === false) {
        relay = {
          enabled: false,
          connected: false,
          state: "disabled",
          role: "direct",
          mode: "direct",
          browserCount: 0,
        };
      }
      return { ok: true, value: relay };
    },
    flowRelease: {
      getStatus: async () => currentStatus,
      connectGateway: async ({ baseUrl }) => {
        currentStatus = connectedGatewayStatus({ lockedByPackagedDefaults: false, baseUrl, taskPollingEnabled: false });
        return { ok: true, status: currentStatus };
      },
      saveConfig: async (patch) => {
        savedPatches.push(patch);
        currentStatus = { ...currentStatus, ...patch };
        return currentStatus;
      },
    },
  });
  await flushMicrotasks(12);
  ctx.q("#flow-release-base-url").value = "http://localhost:8811";
  ctx.q("#flow-release-dev-form").dispatchEvent(new ctx.window.Event("submit", { bubbles: true, cancelable: true }));
  await flushMicrotasks(20);
  assert.deepEqual(savedPatches, [{ taskPollingEnabled: true }]);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.setEnabled"), false);
  assert.equal(ctx.q("#flow-release-task-polling").checked, true);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, true);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
});

test("quick connect does not paint success when pollNow returns 401 or 403", async (t) => {
  for (const pollNowResult of [
    { ok: false, code: "auth_required", status: 401, state: "auth_required", lastError: "auth_required" },
    { ok: false, status: 403, error: "HTTP 403 auth" },
  ]) {
    const opened = [];
    const ctx = mountPanel(t, {
      pollNowResult,
      flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
      tabs: {
        create: async (options) => {
          opened.push(options);
          return { id: 7 };
        },
      },
      flowRelease: {
        connectGateway: async () => ({ ok: true, status: connectedGatewayStatus({ taskPollingEnabled: false }) }),
        fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
        saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
      },
    });
    await flushMicrotasks(8);
    ctx.q("#btn-flow-release-quick-connect").click();
    await flushMicrotasks(20);
    assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_LOGIN_TEXT);
    assert.equal(ctx.q("[data-flow-release=status]").textContent, QUICK_LOGIN_TEXT);
    assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
    assert.equal(ctx.q("#flow-release-ops-link").hidden, false);
    assert.equal(ctx.q("#flow-release-ops-link").getAttribute("href"), "https://gw.example.com/ai-agent-node/ai-agent-web/ops");
    assert.deepEqual(opened, [{ url: "https://gw.example.com/ai-agent-node/ai-agent-web/ops" }]);
    assert.equal(ctx.q("#btn-flow-release-quick-connect").disabled, false);
    assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "一键连接并开启 Bot 接单");
    assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
    assert.doesNotMatch(ctx.q("[data-flow-release=quick-status]").textContent, /已一键连接/);
  }
});

test("saved config does not show quick connect as online while the poller is auth_required", async (t) => {
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus: { state: "auth_required", lastError: "HTTP 401", status: 401, code: "auth_required" },
  });
  await flushMicrotasks(12);
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.notEqual(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_CONNECTED_TEXT);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "一键连接并开启 Bot 接单");
});

test("quick connect sends unconditional relay disable and switches to direct mode", async (t) => {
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
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled") {
        assert.equal(message.enabled, false);
        assert.equal(Object.hasOwn(message, "ifDisconnected"), false);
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
      return { ok: true, value: relay };
    },
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus({ taskPollingEnabled: false }) }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(12);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, true);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(20);
  const disable = ctx.sentMessages.find(message => message?.type === "pl.relay.setEnabled");
  assert.deepEqual(disable, { type: "pl.relay.setEnabled", enabled: false });
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, false);
  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "未启用");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_CONNECTED_TEXT);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
});

test("quick connect recovers a revoked device and reconnects without a pairing code", async (t) => {
  const calls = [];
  const ctx = mountPanel(t, {
    flowStatus: {
      revoked: true,
      enabled: false,
      lockedByPackagedDefaults: true,
      baseUrl: "https://gw.example.com/ai-agent-node",
      deviceId: "",
      taskPollingEnabled: false,
      revokedState: {
        revoked: true,
        reason: "device_revoked",
        gatewayBase: "https://gw.example.com/ai-agent-node",
      },
    },
    flowRelease: {
      reconnectDevice: async (options) => {
        calls.push(["reconnect", options]);
        return {
          ok: true,
          deviceId: "pl-device-fresh",
          status: connectedGatewayStatus({
            lockedByPackagedDefaults: true,
            enabled: true,
            deviceId: "pl-device-fresh",
            revoked: false,
            revokedState: null,
            taskPollingEnabled: false,
          }),
        };
      },
      connectGateway: async ({ baseUrl }) => {
        calls.push(["connect", baseUrl]);
        return {
          ok: true,
          status: connectedGatewayStatus({
            lockedByPackagedDefaults: true,
            deviceId: "pl-device-fresh",
            revoked: false,
            revokedState: null,
            taskPollingEnabled: false,
          }),
        };
      },
      fetchCatalog: async () => {
        calls.push("catalog");
        return { ok: true, mode: "remote", flows: [] };
      },
      saveConfig: async (patch) => {
        calls.push(["save", patch]);
        return {
          ...connectedGatewayStatus({
            lockedByPackagedDefaults: true,
            deviceId: "pl-device-fresh",
            revoked: false,
            revokedState: null,
          }),
          ...patch,
          taskPollingEnabled: true,
        };
      },
    },
  });
  await flushMicrotasks();
  assert.equal(ctx.q("[data-flow-release=revoked-banner]").hidden, false);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(20);
  assert.equal(calls[0][0], "reconnect");
  assert.equal(calls[0][1].userGesture, true);
  assert.deepEqual(calls[1], ["connect", "https://gw.example.com/ai-agent-node"]);
  assert.equal(calls[2], "catalog");
  assert.deepEqual(calls[3], ["save", { taskPollingEnabled: true }]);
  assert.equal(ctx.q("[data-flow-release=revoked-banner]").hidden, true);
  assert.match(ctx.q("[data-flow-release=device]").textContent, /pl-device-fresh/);
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_CONNECTED_TEXT);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow"), true);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.pair"), false);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "重新检查连接");
});

test("turning relay on opens the drawer, and a closed drawer hides the install guide once relay is off", async (t) => {
  let relay = {
    enabled: false,
    connected: false,
    state: "disabled",
    role: "direct",
    mode: "direct",
    browserCount: 0,
    bootstrapError: "",
    lastError: "",
  };
  const ctx = mountPanel(t, {
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled") {
        relay = message.enabled
          ? {
              enabled: true,
              connected: false,
              state: "error",
              role: "direct",
              mode: "direct",
              browserCount: 0,
              bootstrapError: "native_host_missing",
              lastError: "",
            }
          : {
              enabled: false,
              connected: false,
              state: "disabled",
              role: "direct",
              mode: "direct",
              browserCount: 0,
              bootstrapError: "",
              lastError: "",
            };
        return { ok: true, value: relay };
      }
      return { ok: true, value: relay };
    },
  });
  await flushMicrotasks();
  const drawer = ctx.q("#flow-release-relay-drawer");
  const install = ctx.q("[data-flow-relay=install-guide]");
  const toggle = ctx.q("#flow-release-relay-enabled");
  assert.equal(drawer.open, false);
  assert.equal(install.open, false);
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(16);
  assert.equal(drawer.open, true);
  assert.equal(install.open, true);
  toggle.checked = false;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(16);
  drawer.open = false;
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: relay } });
  await flushMicrotasks();
  assert.equal(drawer.open, false);
  assert.equal(install.open, false);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, false);
});

test("quick connect waits for a saveConfig poll overlap that returns 401", async (t) => {
  let releasePoll;
  const pollGate = new Promise(resolve => { releasePoll = resolve; });
  const liveStatus = { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null, lastError: "", lastPollAt: 0 };
  const opened = [];
  const seenText = [];
  const ctx = mountPanel(t, {
    pollerStatus: liveStatus,
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    tabs: {
      create: async (options) => {
        opened.push(options);
        return { id: 9 };
      },
    },
    pollNowResult: async (message) => {
      if (message?.waitForInFlight !== true) return { ok: true, busy: true, skipped: true };
      await pollGate;
      Object.assign(liveStatus, {
        state: "auth_required",
        lastError: "auth_required",
        status: 401,
        code: "auth_required",
      });
      return { ok: false, code: "auth_required", status: 401, state: "auth_required", lastError: "auth_required" };
    },
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus({ taskPollingEnabled: false }) }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(8);
  const quick = ctx.q("[data-flow-release=quick-status]");
  const status = ctx.q("[data-flow-release=status]");
  const observer = new ctx.window.MutationObserver(() => {
    seenText.push(quick.textContent, status.textContent);
  });
  observer.observe(ctx.root, { subtree: true, childList: true, characterData: true });
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(24);
  const pollMessage = ctx.sentMessages.find(message => message?.type === "pl.flowTasks.pollNow");
  assert.equal(pollMessage?.waitForInFlight, true);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").disabled, true);
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  assert.notEqual(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  releasePoll();
  await flushMicrotasks(24);
  assert.equal(quick.textContent, QUICK_LOGIN_TEXT);
  assert.equal(status.textContent, QUICK_LOGIN_TEXT);
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.equal(ctx.q("#flow-release-ops-link").hidden, false);
  assert.equal(ctx.q("#flow-release-ops-link").getAttribute("href"), "https://gw.example.com/ai-agent-node/ai-agent-web/ops");
  assert.deepEqual(opened, [{ url: "https://gw.example.com/ai-agent-node/ai-agent-web/ops" }]);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").disabled, false);
  assert.equal(seenText.some(text => /已一键连接/.test(text)), false);
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  assert.doesNotMatch(status.textContent, /已一键连接/);
  observer.disconnect();
});

test("quick connect does not keep a stale success when a skipped poll later reports 401", async (t) => {
  const opened = [];
  const ctx = mountPanel(t, {
    pollNowResult: { ok: true, busy: true, skipped: true },
    pollerStatus: { state: "idle", browserVendor: "chrome", nextPollAt: 0, lastTask: null, lastError: "", lastPollAt: 0 },
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    tabs: {
      create: async (options) => {
        opened.push(options);
        return { id: 10 };
      },
    },
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus({ taskPollingEnabled: false }) }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(8);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(24);
  const quick = ctx.q("[data-flow-release=quick-status]");
  const status = ctx.q("[data-flow-release=status]");
  assert.equal(quick.textContent, "连接配置已保存，正在等待轮询确认登录状态…");
  assert.equal(status.textContent, "连接配置已保存，正在等待轮询确认登录状态…");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "false");
  assert.equal(opened.length, 0);
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.flowTasks.pollNow" && message.waitForInFlight === true), true);
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  ctx.emitStorageChange({
    [FLOW_TASK_STORAGE_KEYS.status]: {
      newValue: { state: "auth_required", lastError: "auth_required", status: 401, code: "auth_required" },
    },
  });
  await flushMicrotasks(4);
  assert.equal(quick.textContent, PASSIVE_LOGIN_TEXT);
  assert.equal(status.textContent, PASSIVE_LOGIN_TEXT);
  assert.notEqual(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("#flow-release-ops-link").hidden, false);
  assert.equal(ctx.q("#flow-release-ops-link").getAttribute("href"), "https://gw.example.com/ai-agent-node/ai-agent-web/ops");
  assert.deepEqual(opened, [], "a late poll failure must not open an admin page");
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  assert.doesNotMatch(status.textContent, /已一键连接/);
});

const QUICK_RELAY_TEXT = "已通过本机中继连接，可直接接收 Bot 任务。";
const QUICK_ACTION_TEXT = "一键连接并开启 Bot 接单";

function healthyTaskRelay(extra = {}) {
  return {
    enabled: true,
    connected: true,
    state: "connected",
    role: "leader",
    isAuthLeader: true,
    mode: "relay_token",
    browserCount: 1,
    ...extra,
  };
}

function assertQuickConnectDropped(ctx) {
  const quick = ctx.q("[data-flow-release=quick-status]");
  const status = ctx.q("[data-flow-release=status]");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.equal(quick.dataset.tone, undefined);
  assert.doesNotMatch(quick.textContent, /已通过本机中继连接/);
  assert.doesNotMatch(quick.textContent, /已一键连接/);
  assert.doesNotMatch(status.textContent, /已通过本机中继连接/);
  assert.doesNotMatch(status.textContent, /已一键连接/);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, QUICK_ACTION_TEXT);
}

async function connectThroughHealthyRelay(t, { poller, onMessage }) {
  let enabled = false;
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus: poller,
    pollNowResult: { ok: true, mode: "relay", skipped: true, reason: "relay_connected" },
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled") {
        enabled = message.enabled === true;
      }
      if (!enabled && (message?.type === "pl.relay.getStatus" || message?.type === "pl.relay.status")) {
        return {
          ok: true,
          value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 },
        };
      }
      return onMessage(message);
    },
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus() }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(12);
  const toggle = ctx.q("#flow-release-relay-enabled");
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(20);
  assert.equal(ctx.q("[data-flow-release=quick-status]").textContent, QUICK_RELAY_TEXT);
  assert.equal(ctx.q("[data-flow-release=quick-status]").dataset.tone, "ok");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, "true");
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "重新检查连接");
  return ctx;
}

test("a recovered relay clears stale login guidance without a second click", async (t) => {
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus: { state: "idle", lastError: "" },
    tabs: { create: async () => ({ id: 1 }) },
  });
  await flushMicrotasks(24);
  ctx.emitStorageChange({
    [FLOW_TASK_STORAGE_KEYS.status]: { newValue: { state: "auth_required", lastError: "auth_required" } },
  });
  await flushMicrotasks(8);
  const quick = ctx.q("[data-flow-release=quick-status]");
  assert.equal(quick.textContent, PASSIVE_LOGIN_TEXT);
  ctx.emitStorageChange({
    [FLOW_TASK_STORAGE_KEYS.status]: { newValue: { state: "relay_connected", lastError: "" } },
  });
  assert.equal(quick.textContent, PASSIVE_LOGIN_TEXT);
  ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: healthyTaskRelay({ mode: "leader_proxy" }) } });
  assert.match(quick.textContent, /已通过本机中继连接/);
  assert.equal(ctx.q("[data-flow-release=status]").textContent, quick.textContent);
});

test("quick connect drops green relay status when relay disconnects during direct poll backoff", async (t) => {
  let relay = healthyTaskRelay();
  const poller = {
    state: "relay_connected",
    mode: "relay",
    browserVendor: "chrome",
    nextPollAt: 0,
    lastTask: null,
    lastError: "",
  };
  const ctx = await connectThroughHealthyRelay(t, {
    poller,
    onMessage: async (message) => {
      if (message?.type === "pl.relay.setEnabled" && message.enabled === false) {
        relay = {
          enabled: false,
          connected: false,
          state: "disabled",
          role: "direct",
          mode: "direct",
          browserCount: 0,
        };
      }
      return { ok: true, value: relay };
    },
  });
  Object.assign(poller, { state: "backoff", mode: "direct", lastError: "network_error" });
  const toggle = ctx.q("#flow-release-relay-enabled");
  toggle.checked = false;
  toggle.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  await flushMicrotasks(24);
  assertQuickConnectDropped(ctx);
  assert.equal(ctx.q("#flow-release-relay-enabled").checked, false);
  assert.equal(ctx.q("[data-flow-relay=state]").dataset.state, "disabled");
  assert.equal(ctx.sentMessages.some(message => message?.type === "pl.relay.setEnabled" && message.enabled === false), true);
});

test("quick connect drops green relay status when relay enters waiting during direct poll backoff", async (t) => {
  const relay = healthyTaskRelay();
  const poller = {
    state: "relay_connected",
    mode: "relay",
    browserVendor: "chrome",
    nextPollAt: 0,
    lastTask: null,
    lastError: "",
  };
  const ctx = await connectThroughHealthyRelay(t, {
    poller,
    onMessage: async () => ({ ok: true, value: relay }),
  });
  const waiting = {
    enabled: true,
    connected: true,
    state: "connected",
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
    browserCount: 1,
  };
  ctx.emitStorageChange({
    [FLOW_TASK_STORAGE_KEYS.status]: {
      newValue: { state: "backoff", lastError: "network_error" },
    },
    "pagelens.relay.status.v1": { newValue: waiting },
  });
  await flushMicrotasks(4);
  assertQuickConnectDropped(ctx);
  assert.equal(ctx.q("[data-flow-relay=upstream]").textContent, "当前上行模式：等待主浏览器登录");
});

test("quick connect does not publish green relay status if relay enters waiting during confirmation poll", async (t) => {
  let relay = healthyTaskRelay();
  const poller = {
    state: "relay_connected",
    mode: "relay",
    browserVendor: "chrome",
    nextPollAt: 0,
    lastTask: null,
    lastError: "",
  };
  let releasePoll = null;
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus: poller,
    pollNowResult: async () => new Promise((resolve) => {
      releasePoll = () => resolve({ ok: true, mode: "relay", skipped: true, reason: "relay_connected" });
    }),
    onMessage: async () => ({ ok: true, value: relay }),
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus() }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(12);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(16);
  assert.equal(typeof releasePoll, "function");

  relay = {
    enabled: true,
    connected: true,
    state: "connected",
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
    browserCount: 1,
  };
  Object.assign(poller, {
    state: "backoff",
    mode: "direct",
    lastError: "network_error",
  });
  ctx.emitStorageChange({
    [FLOW_TASK_STORAGE_KEYS.status]: { newValue: { ...poller } },
    "pagelens.relay.status.v1": { newValue: relay },
  });
  releasePoll();
  await flushMicrotasks(24);

  assertQuickConnectDropped(ctx);
  assert.doesNotMatch(ctx.q("[data-flow-release=status]").textContent, /已通过本机中继连接|已一键连接/);
  assert.notEqual(ctx.q("[data-flow-release=status]").dataset.tone, "ok");
});

test("quick connect ignores delayed healthy relay status reply after newer waiting event during backoff", async (t) => {
  let releaseRelayStatus = null;
  let relayReplyCount = 0;
  let relayState = healthyTaskRelay();
  const poller = {
    state: "backoff",
    mode: "direct",
    browserVendor: "chrome",
    nextPollAt: 0,
    lastTask: null,
    lastError: "network_error",
  };
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus: poller,
    pollNowResult: { ok: false, state: "backoff", lastError: "network_error" },
    onMessage: async (message) => {
      if (message?.type === "pl.relay.getStatus" || message?.type === "pl.relay.status") {
        relayReplyCount += 1;
        if (relayReplyCount >= 2 && !releaseRelayStatus) {
          return new Promise((resolve) => {
            releaseRelayStatus = () => resolve({ ok: true, value: healthyTaskRelay() });
          });
        }
        return { ok: true, value: relayState };
      }
      if (message?.type === "pl.relay.setEnabled" && message.enabled === false) {
        relayState = { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 };
        return { ok: true, value: relayState };
      }
      return { ok: true, value: relayState };
    },
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus() }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(12);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(16);
  assert.equal(typeof releaseRelayStatus, "function");

  const waiting = {
    enabled: true,
    connected: true,
    state: "connected",
    role: "follower",
    isAuthLeader: false,
    mode: "waiting",
    browserCount: 1,
  };
  ctx.emitStorageChange({
    [FLOW_TASK_STORAGE_KEYS.status]: { newValue: { ...poller } },
    "pagelens.relay.status.v1": { newValue: waiting },
  });
  releaseRelayStatus();
  await flushMicrotasks(24);

  assert.equal(ctx.q("[data-flow-relay=state]").textContent, "未启用");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.doesNotMatch(ctx.q("[data-flow-release=status]").textContent, /已通过本机中继连接|已一键连接/);
  assert.notEqual(ctx.q("[data-flow-release=status]").dataset.tone, "ok");
});

test("quick connect alerts instead of showing green when background task poller is unreachable", async (t) => {
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus() }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  ctx.window.chrome.runtime.sendMessage = async (message) => {
    ctx.sentMessages.push(message);
    if (message?.type === "pl.flowTasks.pollNow" || message?.type === "pl.flowTasks.status") {
      throw new Error("Could not establish connection. Receiving end does not exist.");
    }
    return { ok: true, value: { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
  };
  await flushMicrotasks(12);
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(24);

  const quick = ctx.q("[data-flow-release=quick-status]");
  assert.equal(ctx.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.equal(quick.dataset.tone, "alert");
  assert.doesNotMatch(quick.textContent, /已一键连接|已通过本机中继连接/);
  assert.equal(ctx.q("#btn-flow-release-quick-connect").textContent, "一键连接并开启 Bot 接单");
  assert.equal(ctx.q("[data-flow-release=status]").dataset.tone, "alert");
});

test("quick connect never stays green on cached relay or direct polling/catalog refresh when background rejects", async (t) => {
  // Case A: cached connected relay snapshot, then all fresh relay and poller requests reject.
  let failRuntime = false;
  const ctxA = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: true }),
    onMessage: async () => ({ ok: true, value: healthyTaskRelay() }),
    flowRelease: {
      connectGateway: async () => ({ ok: true, status: connectedGatewayStatus({ taskPollingEnabled: true }) }),
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
      saveConfig: async (patch) => ({ ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true }),
    },
  });
  await flushMicrotasks(12);
  assert.equal(ctxA.q("#flow-release-relay-enabled").checked, true);
  failRuntime = true;
  ctxA.window.chrome.runtime.sendMessage = async (message) => {
    ctxA.sentMessages.push(message);
    if (failRuntime) throw new Error("Extension context invalidated.");
    return { ok: true };
  };
  ctxA.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(24);
  assert.equal(ctxA.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.equal(ctxA.q("[data-flow-release=quick-status]").dataset.tone, "alert");
  assert.doesNotMatch(ctxA.q("[data-flow-release=quick-status]").textContent, /已一键连接|已通过本机中继连接/);
  assert.equal(ctxA.q("#flow-release-relay-enabled").checked, true);

  // Case B: direct mode reopening with polling enabled + codeless SW error + catalog refresh after background loss.
  let releaseStatus = null;
  let statusReply = () => new Promise((resolve) => {
    releaseStatus = () => resolve({ ok: false, error: "service worker unavailable" });
  });
  const ctxB = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: true }),
    flowRelease: {
      fetchCatalog: async () => ({ ok: true, mode: "remote", flows: [] }),
    },
  });
  ctxB.window.chrome.runtime.sendMessage = async (message) => {
    if (message?.type === "pl.flowTasks.status") return statusReply();
    throw new Error("Receiving end does not exist.");
  };
  await flushMicrotasks(8);
  assert.equal(ctxB.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.notEqual(ctxB.q("[data-flow-release=quick-status]").dataset.tone, "ok");
  releaseStatus?.();
  await flushMicrotasks(12);
  assert.equal(ctxB.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  statusReply = async () => ({ ok: false, error: "background gone" });
  ctxB.document.dispatchEvent(new ctxB.window.CustomEvent("pagelens-flow-catalog", {
    detail: { ok: true, mode: "remote", flows: [] },
  }));
  await flushMicrotasks(12);
  assert.equal(ctxB.q("[data-flow-release=quick-connect]").dataset.connected, undefined);
  assert.notEqual(ctxB.q("[data-flow-release=quick-status]").dataset.tone, "ok");
  assert.doesNotMatch(ctxB.q("[data-flow-release=quick-status]").textContent, /已一键连接|已通过本机中继连接/);
});

test("quick connect prefers user-edited baseUrl when unlocked, updates ops link on input, and uses pl.relay.status directly", async (t) => {
  const seenBases = [];
  const opened = [];
  const ctx = mountPanel(t, {
    flowStatus: {
      lockedByPackagedDefaults: false,
      enabled: false,
      baseUrl: "http://localhost:8811",
      opsUrl: "http://localhost:8811/ai-agent-web/ops",
      taskPollingEnabled: false,
    },
    tabs: {
      create: async (options) => {
        opened.push(options.url);
        return { id: 42 };
      },
    },
    flowRelease: {
      connectGateway: async ({ baseUrl }) => {
        seenBases.push(baseUrl);
        return { ok: false, code: "auth_required", message: "未登录公司网关" };
      },
    },
  });
  await flushMicrotasks();

  const baseInput = ctx.q("#flow-release-base-url");
  const opsLink = ctx.q("#flow-release-ops-link");
  assert.equal(baseInput.getAttribute("placeholder"), "https://allinone.uban360.com/aipaas-cgw/ai-agent-node");

  // Typing a new gateway URL immediately updates #flow-release-ops-link via input listener
  const newUrl = "https://10.2.31.12:21006/aipaas-cgw/ai-agent-node";
  baseInput.value = newUrl;
  baseInput.dispatchEvent(new ctx.window.Event("input", { bubbles: true }));
  assert.equal(opsLink.hidden, false);
  assert.equal(opsLink.getAttribute("href"), `${newUrl}/ai-agent-web/ops`);

  // Quick connect uses the user-edited baseUrl rather than stale lastConfig.baseUrl, and opens its ops login tab
  ctx.q("#btn-flow-release-quick-connect").click();
  await flushMicrotasks(12);
  assert.deepEqual(seenBases, [newUrl]);
  assert.deepEqual(opened, [`${newUrl}/ai-agent-web/ops`]);
  assert.equal(opsLink.getAttribute("href"), `${newUrl}/ai-agent-web/ops`);
  assert.equal(ctx.sentMessages.some((m) => m?.type === "pl.relay.getStatus"), false);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("quick connect auto-selects active/default industry on Industry Edition, short-circuits on catalog deviceRevoked, and preserves paired relay deviceId", async (t) => {
  // Part A: Industry Edition auto-selects default/general industry before saving config
  {
    const savedPatches = [];
    const rotatedCalls = [];
    let relay = {
      enabled: true,
      connected: true,
      state: "connected",
      role: "leader",
      isAuthLeader: true,
      mode: "relay_token",
      relayId: "plr_host_qc",
      paired: true,
      browserCount: 1,
    };
    const ctx = mountPanel(t, {
      flowStatus: connectedGatewayStatus({ taskPollingEnabled: false, industryCode: "" }),
      onMessage: async (message) => {
        assert.notEqual(message?.type, "pl.relay.getStatus", "must never call unsupported pl.relay.getStatus");
        if (message?.type === "pl.relay.setEnabled" && message.enabled === false) {
          relay = { enabled: false, connected: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 };
        }
        return { ok: true, value: relay };
      },
      flowRelease: {
        connectGateway: async () => ({
          ok: true,
          status: connectedGatewayStatus({ taskPollingEnabled: false, industryCode: "" }),
        }),
        fetchCatalog: async () => ({
          ok: true,
          mode: "remote",
          flows: [],
          identity: { tenantId: "acme", userId: "9", identify: "1", edition: "0" },
        }),
        listIndustries: async () => [
          { code: "0", label: "通用", builtin: true },
          { code: "6", label: "跨境电商" },
        ],
        saveConfig: async (patch) => {
          savedPatches.push(patch);
          return { ...connectedGatewayStatus(), ...patch, taskPollingEnabled: true };
        },
        rotateDeviceIdForDirect: async (opts) => {
          rotatedCalls.push(opts);
          return {
            ok: true,
            rotated: true,
            deviceId: "pl-rotated-direct-01",
            status: connectedGatewayStatus({ deviceId: "pl-rotated-direct-01", industryCode: "0" }),
          };
        },
      },
    });
    await flushMicrotasks(12);
    ctx.q("#btn-flow-release-quick-connect").click();
    await flushMicrotasks(24);
    assert.deepEqual(savedPatches, [{ taskPollingEnabled: true, industryCode: "0" }]);
    assert.equal(ctx.q("#flow-release-industry-code").value, "0");
    assert.equal(rotatedCalls.length, 0);
    assert.equal(ctx.q("#flow-release-relay-enabled").checked, true);
    assert.equal(ctx.sentMessages.some((m) => m?.type === "pl.relay.getStatus"), false);
  }

  // Part B: fetchCatalog returning deviceRevoked: true short-circuits without listIndustries/saveConfig/pollNow
  {
    const calls = [];
    const ctx = mountPanel(t, {
      flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
      flowRelease: {
        connectGateway: async () => {
          calls.push("connect");
          return { ok: true, status: connectedGatewayStatus({ taskPollingEnabled: false }) };
        },
        fetchCatalog: async () => {
          calls.push("catalog");
          return { ok: false, mode: "remote", deviceRevoked: true, code: "DEVICE_REVOKED", error: "device_revoked", flows: [] };
        },
        listIndustries: async () => {
          calls.push("industries");
          return [];
        },
        saveConfig: async () => {
          calls.push("save");
          return {};
        },
      },
    });
    await flushMicrotasks(12);
    ctx.q("#btn-flow-release-quick-connect").click();
    await flushMicrotasks(20);
    assert.deepEqual(calls, ["connect", "catalog"]);
    assert.equal(ctx.sentMessages.some((m) => m?.type === "pl.flowTasks.pollNow"), false);
    assert.equal(ctx.q("[data-flow-release=revoked-banner]").hidden, false);
    assert.equal(ctx.q("[data-flow-release=quick-status]").dataset.tone, "alert");
    assert.match(ctx.q("[data-flow-release=quick-status]").textContent, /设备已撤销/);
  }
});

test("reconnectButton preserves error status from refreshAfterChange instead of overwriting with success", async (t) => {
  const ctx = mountPanel(t, {
    flowStatus: {
      revoked: true,
      enabled: true,
      lockedByPackagedDefaults: true,
      baseUrl: "https://gw.example.com/ai-agent-node",
      deviceId: "",
      revokedState: {
        revoked: true,
        reason: "device_revoked",
        gatewayBase: "https://gw.example.com/ai-agent-node",
      },
    },
    onCatalogRefresh: async () => ({
      mode: "remote",
      ok: false,
      code: "auth_required",
      flows: [],
      message: "未登录公司网关。请先点「打开管理台 / 登录」完成登录，再点「检查更新并同步」。",
    }),
    flowRelease: {
      reconnectDevice: async () => ({
        ok: true,
        deviceId: "pl-reconnected-01",
        status: connectedGatewayStatus({ lockedByPackagedDefaults: true, deviceId: "pl-reconnected-01" }),
      }),
    },
  });
  await flushMicrotasks(12);
  ctx.q("#btn-flow-release-reconnect").click();
  await flushMicrotasks(20);
  const statusEl = ctx.q("[data-flow-release=status]");
  assert.equal(statusEl.dataset.tone, "alert");
  assert.match(statusEl.textContent, /未登录公司网关/);
  assert.doesNotMatch(statusEl.textContent, /已生成新设备 ID 并重新连接/);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("devForm submit clears revokedState and recovers a revoked device", async (t) => {
  let connectCount = 0;
  let status = {
    enabled: false,
    lockedByPackagedDefaults: false,
    baseUrl: "https://gw.example.com/ai-agent-node",
    deviceId: "",
    revoked: true,
    revokedState: {
      revoked: true,
      reason: "device_removed",
      gatewayBase: "https://gw.example.com/ai-agent-node",
    },
  };
  const ctx = mountPanel(t, {
    flowStatus: status,
    flowRelease: {
      getStatus: async () => status,
      connectGateway: async ({ baseUrl }) => {
        connectCount += 1;
        status = connectedGatewayStatus({ lockedByPackagedDefaults: false, baseUrl, deviceId: "pl-dev-fresh-01" });
        return { ok: true, deviceId: "pl-dev-fresh-01", status };
      },
      saveConfig: async (patch) => {
        status = { ...status, ...patch };
        return status;
      },
    },
  });
  await flushMicrotasks(12);
  assert.equal(ctx.q("[data-flow-release=revoked-banner]").hidden, false);
  ctx.q("#flow-release-base-url").value = "https://gw.example.com/ai-agent-node";
  ctx.q("#flow-release-dev-form").dispatchEvent(new ctx.window.Event("submit", { bubbles: true, cancelable: true }));
  await flushMicrotasks(20);
  assert.equal(connectCount, 1);
  assert.equal(ctx.q("[data-flow-release=revoked-banner]").hidden, true);
  assert.match(ctx.q("[data-flow-release=device]").textContent, /pl-dev-fresh-01/);
  assert.deepEqual(ctx.jsdomErrors, []);
});

function pollNowMessages(ctx) {
  return ctx.sentMessages.filter((m) => m?.type === "pl.flowTasks.pollNow");
}

test("reconnect button stays hidden when direct polling is healthy, disconnected, or polling is off", async (t) => {
  const healthy = mountPanel(t, { flowStatus: connectedGatewayStatus() });
  await flushMicrotasks(12);
  assert.equal(healthy.q("#btn-flow-release-reconnect").hidden, true);

  const disconnected = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ enabled: false, taskPollingEnabled: false }),
    pollerStatus: { state: "backoff", lastError: "network", browserVendor: "chrome", nextPollAt: 0 },
  });
  await flushMicrotasks(12);
  assert.equal(disconnected.q("#btn-flow-release-reconnect").hidden, true);

  const pollingOff = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    pollerStatus: { state: "error", lastError: "network", browserVendor: "chrome", nextPollAt: 0 },
  });
  await flushMicrotasks(12);
  assert.equal(pollingOff.q("#btn-flow-release-reconnect").hidden, true);

  const runtimeDown = mountPanel(t, { flowStatus: connectedGatewayStatus() });
  runtimeDown.window.chrome.runtime.sendMessage = async () => { throw new Error("Extension context invalidated"); };
  runtimeDown.q("#btn-flow-release-poll-now").click();
  await flushMicrotasks(12);
  assert.equal(runtimeDown.q("#btn-flow-release-reconnect").hidden, true, "panel-synthesized runtime errors do not offer reconnect");
  for (const ctx of [healthy, disconnected, pollingOff, runtimeDown]) assert.deepEqual(ctx.jsdomErrors, []);
});

for (const state of ["backoff", "error", "auth_required", "permission_required"]) {
  test(`degraded direct poller (${state}) exposes 立即重连 on the existing reconnect button`, async (t) => {
    const ctx = mountPanel(t, {
      flowStatus: connectedGatewayStatus(),
      pollerStatus: { state, lastError: state === "permission_required" ? "cross_site_forbidden" : state, browserVendor: "chrome", nextPollAt: 0 },
    });
    await flushMicrotasks(12);
    const button = ctx.q("#btn-flow-release-reconnect");
    assert.equal(button.hidden, false);
    assert.equal(button.textContent, "立即重连");
    assert.equal(button.dataset.reconnectMode, state);
    if (state === "permission_required") {
      assert.match(ctx.q("[data-flow-release=poller]").textContent, /缺少网关站点权限/);
    }
    assert.deepEqual(ctx.jsdomErrors, []);
  });
}

test("revoked device keeps the 重新连接 label on the reconnect button", async (t) => {
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus({
      deviceId: "",
      revoked: true,
      revokedState: { revoked: true, reason: "device_revoked", gatewayBase: "https://gw.example.com/ai-agent-node" },
    }),
    pollerStatus: { state: "backoff", lastError: "network", browserVendor: "chrome", nextPollAt: 0 },
  });
  await flushMicrotasks(12);
  const button = ctx.q("#btn-flow-release-reconnect");
  assert.equal(button.hidden, false);
  assert.equal(button.textContent, "重新连接");
  assert.equal(button.dataset.reconnectMode, "revoked");
});

test("立即重连 resets backoff, waits for the poll, and hides once the poller recovers", async (t) => {
  const pollerStatus = { state: "backoff", lastError: "http_503", browserVendor: "chrome", nextPollAt: 0 };
  let reconnectDeviceCalls = 0;
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus,
    pollNowResult: () => {
      Object.assign(pollerStatus, { state: "idle", lastError: "", lastSuccessAt: 1_700_000_100_000 });
      return { ok: true };
    },
    flowRelease: { reconnectDevice: async () => { reconnectDeviceCalls += 1; return { ok: true }; } },
  });
  await flushMicrotasks(12);
  const button = ctx.q("#btn-flow-release-reconnect");
  assert.equal(button.hidden, false);
  button.click();
  await flushMicrotasks(20);
  assert.deepEqual(pollNowMessages(ctx).map(({ resetBackoff, waitForInFlight }) => ({ resetBackoff, waitForInFlight })), [
    { resetBackoff: true, waitForInFlight: true },
  ]);
  assert.equal(reconnectDeviceCalls, 0, "a degraded poller never mints a new deviceId");
  assert.equal(button.hidden, true);
  assert.equal(button.disabled, false);
  const statusEl = ctx.q("[data-flow-release=status]");
  assert.equal(statusEl.dataset.tone, "ok");
  assert.match(statusEl.textContent, /已重新连接任务通道/);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("立即重连 keeps login guidance when the poller is still auth_required", async (t) => {
  const pollerStatus = { state: "auth_required", lastError: "auth_required", browserVendor: "chrome", nextPollAt: 0 };
  const ctx = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus,
    pollNowResult: { ok: false, code: "auth_required", status: 401 },
  });
  await flushMicrotasks(12);
  ctx.q("#btn-flow-release-reconnect").click();
  await flushMicrotasks(20);
  assert.equal(pollNowMessages(ctx).length, 1);
  assert.equal(pollNowMessages(ctx)[0].resetBackoff, true);
  const statusEl = ctx.q("[data-flow-release=status]");
  assert.equal(statusEl.dataset.tone, "alert");
  assert.match(statusEl.textContent, /仍未登录公司网关.*打开管理台 \/ 登录/);
  const opsLink = ctx.q("#flow-release-ops-link");
  assert.equal(opsLink.hidden, false);
  assert.match(opsLink.getAttribute("href"), /\/ai-agent-web\/ops$/);
  assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, false);
  assert.equal(ctx.q("#btn-flow-release-reconnect").textContent, "立即重连");
  assert.deepEqual(ctx.jsdomErrors, []);
});

for (const granted of [true, false]) {
  test(`立即重连 on permission_required requests gateway host permission (${granted ? "granted" : "denied"})`, async (t) => {
    const pollerStatus = { state: "permission_required", lastError: "cross_site_forbidden", browserVendor: "chrome", nextPollAt: 0 };
    const requests = [];
    const ctx = mountPanel(t, {
      flowStatus: connectedGatewayStatus(),
      pollerStatus,
      permissions: {
        contains: async () => false,
        request: async (req) => {
          requests.push(req);
          return granted;
        },
      },
      pollNowResult: () => {
        Object.assign(pollerStatus, { state: "idle", lastError: "", lastSuccessAt: 1_700_000_200_000 });
        return { ok: true };
      },
    });
    await flushMicrotasks(12);
    ctx.q("#btn-flow-release-reconnect").click();
    await flushMicrotasks(20);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].origins.length, 1);
    assert.match(requests[0].origins[0], /^https:\/\/gw\.example\.com\//);
    const statusEl = ctx.q("[data-flow-release=status]");
    if (granted) {
      assert.deepEqual(pollNowMessages(ctx).map((m) => m.resetBackoff === true && m.waitForInFlight === true), [true]);
      assert.equal(statusEl.dataset.tone, "ok");
      assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, true);
    } else {
      assert.equal(pollNowMessages(ctx).length, 0, "denied permission never polls");
      assert.equal(statusEl.dataset.tone, "alert");
      assert.match(statusEl.textContent, /Chrome 域权限/);
      assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, false);
    }
    assert.deepEqual(ctx.jsdomErrors, []);
  });
}

for (const state of ["auth_required", "backoff", "error", "permission_required"]) {
  test(`检查更新并同步 wakes a ${state} poller with resetBackoff after a successful catalog`, async (t) => {
    const pollerStatus = { state, lastError: state, browserVendor: "chrome", nextPollAt: 0 };
    const ctx = mountPanel(t, {
      flowStatus: connectedGatewayStatus(),
      pollerStatus,
      onCatalogRefresh: async () => ({ ok: true, mode: "remote", flows: [] }),
      pollNowResult: () => {
        Object.assign(pollerStatus, { state: "idle", lastError: "", lastSuccessAt: 1_700_000_300_000 });
        return { ok: true };
      },
    });
    await flushMicrotasks(12);
    assert.equal(pollNowMessages(ctx).length, 0);
    ctx.q("#btn-flow-release-sync").click();
    await flushMicrotasks(30);
    const polls = pollNowMessages(ctx);
    assert.equal(polls.length, 1);
    assert.equal(polls[0].resetBackoff, true);
    assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, true, "poller recovered after the sync wake-up");
    assert.match(ctx.q("[data-flow-release=poller]").textContent, /轮询 空闲/);
    assert.deepEqual(ctx.jsdomErrors, []);
  });
}

test("检查更新并同步 does not poll when the catalog fails or the poller is already healthy", async (t) => {
  const failing = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    pollerStatus: { state: "auth_required", lastError: "auth_required", browserVendor: "chrome", nextPollAt: 0 },
    onCatalogRefresh: async () => ({ ok: false, mode: "remote", code: "auth_required", flows: [] }),
  });
  const healthy = mountPanel(t, {
    flowStatus: connectedGatewayStatus(),
    onCatalogRefresh: async () => ({ ok: true, mode: "remote", flows: [] }),
  });
  const pollingOff = mountPanel(t, {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    pollerStatus: { state: "backoff", lastError: "network", browserVendor: "chrome", nextPollAt: 0 },
    onCatalogRefresh: async () => ({ ok: true, mode: "remote", flows: [] }),
  });
  await flushMicrotasks(12);
  for (const ctx of [failing, healthy, pollingOff]) {
    ctx.q("#btn-flow-release-sync").click();
  }
  await flushMicrotasks(30);
  for (const ctx of [failing, healthy, pollingOff]) {
    assert.equal(pollNowMessages(ctx).length, 0);
    assert.deepEqual(ctx.jsdomErrors, []);
  }
});

// ── 侧栏打开 / 回到前台时被动唤醒退化的直连轮询 ──────────────────────────────

const WAKE_TYPE = FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED || "pl.flowTasks.wakeIfDegraded";
const CLOCK_START = 1_700_000_000_000;

function wakeMessages(ctx) {
  return ctx.sentMessages.filter((m) => m?.type === WAKE_TYPE);
}

function statusRequestsAfterFirstWake(ctx) {
  const at = ctx.sentMessages.findIndex((m) => m?.type === WAKE_TYPE);
  if (at < 0) return 0;
  return ctx.sentMessages.slice(at + 1).filter((m) => m?.type === "pl.flowTasks.status").length;
}

function setVisibility(ctx, state) {
  Object.defineProperty(ctx.document, "visibilityState", { configurable: true, get: () => state });
  ctx.document.dispatchEvent(new ctx.window.Event("visibilitychange"));
}

/** 模拟 SW：唤醒成功后把轮询器状态改为健康 idle。 */
function mountWakePanel(t, { flowStatus = connectedGatewayStatus(), pollerStatus, wakeResult, clock = createFakeClock(CLOCK_START), ...rest } = {}) {
  const poller = { browserVendor: "chrome", nextPollAt: 0, lastTask: null, ...pollerStatus };
  const ctx = mountPanel(t, {
    flowStatus,
    pollerStatus: poller,
    clock,
    onMessage: async (message) => {
      if (message?.type === WAKE_TYPE) {
        if (typeof wakeResult === "function") return await wakeResult(message, poller);
        if (wakeResult) return wakeResult;
        Object.assign(poller, { state: "idle", lastError: "", lastPollAt: clock.now(), lastSuccessAt: clock.now(), nextPollAt: clock.now() + 8_000 });
        return { ok: true, result: { ok: true, skipped: false, woke: true, reason: message.reason, trigger: "backoff" } };
      }
      return { ok: true, value: { enabled: false, state: "disabled", role: "direct", mode: "direct", browserCount: 0 } };
    },
    ...rest,
  });
  return { ctx, poller };
}

const DEGRADED_OPEN_CASES = [
  ["backoff", { state: "backoff", lastError: "http_503" }],
  ["auth_required", { state: "auth_required", lastError: "auth_required" }],
  ["permission_required", { state: "permission_required", lastError: "cross_site_forbidden" }],
  ["stale idle (lastPollAt ≥ 35s ago)", { state: "idle", lastError: "", lastPollAt: CLOCK_START - 60_000 }],
  ["overdue idle (nextPollAt passed)", { state: "idle", lastError: "", lastPollAt: CLOCK_START - 10_000, nextPollAt: CLOCK_START - 1_000 }],
];

for (const [label, pollerStatus] of DEGRADED_OPEN_CASES) {
  test(`opening the sidepanel auto-wakes a ${label} poller and repaints connected without a click`, async (t) => {
    const { ctx } = mountWakePanel(t, { pollerStatus });
    await flushMicrotasks(30);
    const wakes = wakeMessages(ctx);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].reason, "sidepanel_open");
    assert.equal(statusRequestsAfterFirstWake(ctx), 1, "refreshes poller status after a real wake");
    assert.equal(pollNowMessages(ctx).length, 0, "passive wake never uses the explicit pollNow path");
    assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, true, "UI recovers from degraded without user action");
    assert.match(ctx.q("[data-flow-release=poller]").textContent, /轮询 空闲/);
    assert.deepEqual(ctx.jsdomErrors, []);
  });
}

test("visibilitychange back to visible auto-wakes a degraded poller, throttled to once per 5s", async (t) => {
  const clock = createFakeClock(CLOCK_START);
  let woke = 0;
  const { ctx, poller } = mountWakePanel(t, {
    clock,
    pollerStatus: { state: "idle", lastError: "", lastPollAt: CLOCK_START - 1_000, nextPollAt: CLOCK_START + 8_000 },
    wakeResult: async () => {
      woke += 1;
      return { ok: true, result: { ok: true, skipped: false, woke: true, trigger: "backoff" } };
    },
  });
  await flushMicrotasks(30);
  assert.equal(wakeMessages(ctx).length, 0, "healthy idle on open does not wake");

  const degraded = { state: "backoff", lastError: "network", browserVendor: "chrome", nextPollAt: CLOCK_START + 60_000 };
  Object.assign(poller, degraded);
  ctx.emitStorageChange({ [FLOW_TASK_STORAGE_KEYS.status]: { newValue: { ...degraded } } });
  await flushMicrotasks(4);
  assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, false);

  setVisibility(ctx, "hidden");
  await flushMicrotasks(20);
  assert.equal(wakeMessages(ctx).length, 0, "hidden never wakes");

  setVisibility(ctx, "visible");
  await flushMicrotasks(20);
  assert.equal(wakeMessages(ctx).length, 1);
  assert.equal(wakeMessages(ctx)[0].reason, "sidepanel_visible");
  assert.equal(statusRequestsAfterFirstWake(ctx), 1);

  setVisibility(ctx, "visible");
  await flushMicrotasks(20);
  assert.equal(wakeMessages(ctx).length, 1, "local throttle suppresses rapid duplicate wakes");

  clock.advance(5_000);
  setVisibility(ctx, "visible");
  await flushMicrotasks(20);
  assert.equal(wakeMessages(ctx).length, 2, "wakes again after the throttle window");
  assert.equal(woke, 2);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("overlapping visibility events share a single in-flight wake", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const clock = createFakeClock(CLOCK_START);
  const { ctx } = mountWakePanel(t, {
    clock,
    pollerStatus: { state: "auth_required", lastError: "auth_required" },
    wakeResult: async () => {
      await gate;
      return { ok: true, result: { ok: true, skipped: false, woke: true } };
    },
  });
  await flushMicrotasks(30);
  assert.equal(wakeMessages(ctx).length, 1);
  clock.advance(6_000);
  setVisibility(ctx, "visible");
  setVisibility(ctx, "visible");
  await flushMicrotasks(10);
  assert.equal(wakeMessages(ctx).length, 1, "no second wake while the first is in flight");
  release();
  await flushMicrotasks(20);
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("skipped or failed SW wake replies do not trigger an extra status refresh", async (t) => {
  for (const wakeResult of [
    { ok: true, result: { ok: true, skipped: true, reason: "cooldown" } },
    { ok: false, error: "boom" },
    async () => { throw new Error("Could not establish connection"); },
  ]) {
    const { ctx } = mountWakePanel(t, { pollerStatus: { state: "backoff", lastError: "network" }, wakeResult });
    await flushMicrotasks(30);
    assert.equal(wakeMessages(ctx).length, 1);
    assert.equal(statusRequestsAfterFirstWake(ctx), 0);
    assert.equal(ctx.q("#btn-flow-release-reconnect").hidden, false, "manual 立即重连 stays available");
    assert.equal(ctx.q("[data-flow-release=status]").dataset.tone !== "alert", true, "passive failure stays silent");
    assert.deepEqual(ctx.jsdomErrors, []);
  }
});

const NO_WAKE_CASES = [
  ["revoked device", {
    flowStatus: connectedGatewayStatus({
      deviceId: "",
      revoked: true,
      revokedState: { revoked: true, reason: "device_revoked", gatewayBase: "https://gw.example.com/ai-agent-node" },
    }),
    pollerStatus: { state: "backoff", lastError: "network" },
  }],
  ["revoked poller state", { pollerStatus: { state: "revoked", lastError: "device_revoked" } }],
  ["disabled gateway", {
    flowStatus: connectedGatewayStatus({ enabled: false }),
    pollerStatus: { state: "backoff", lastError: "network" },
  }],
  ["taskPollingEnabled: false", {
    flowStatus: connectedGatewayStatus({ taskPollingEnabled: false }),
    pollerStatus: { state: "auth_required", lastError: "auth_required" },
  }],
  ["healthy idle", { pollerStatus: { state: "idle", lastError: "", lastPollAt: CLOCK_START - 2_000, nextPollAt: CLOCK_START + 6_000 } }],
  ["relay_connected", { pollerStatus: { state: "relay_connected", lastError: "", lastPollAt: CLOCK_START - 120_000 } }],
  ["active rate_limited backoff", { pollerStatus: { state: "backoff", lastError: "rate_limited", lastPollAt: CLOCK_START - 1_000, nextPollAt: CLOCK_START + 30_000 } }],
];

for (const [label, options] of NO_WAKE_CASES) {
  test(`sidepanel never auto-wakes on open or visible for ${label}`, async (t) => {
    const { ctx } = mountWakePanel(t, options);
    await flushMicrotasks(30);
    setVisibility(ctx, "visible");
    await flushMicrotasks(20);
    assert.equal(wakeMessages(ctx).length, 0);
    assert.equal(pollNowMessages(ctx).length, 0);
    assert.deepEqual(ctx.jsdomErrors, []);
  });
}

test("passive wake does not block an explicit 立即重连 click", async (t) => {
  let poller = null;
  const mounted = mountWakePanel(t, {
    pollerStatus: { state: "backoff", lastError: "http_503" },
    wakeResult: { ok: true, result: { ok: true, skipped: true, reason: "cooldown" } },
    pollNowResult: () => {
      Object.assign(poller, { state: "idle", lastError: "", lastSuccessAt: CLOCK_START + 1 });
      return { ok: true };
    },
  });
  const { ctx } = mounted;
  poller = mounted.poller;
  await flushMicrotasks(30);
  assert.equal(wakeMessages(ctx).length, 1);
  ctx.q("#btn-flow-release-reconnect").click();
  await flushMicrotasks(30);
  assert.deepEqual(pollNowMessages(ctx).map(({ resetBackoff, waitForInFlight }) => ({ resetBackoff, waitForInFlight })), [
    { resetBackoff: true, waitForInFlight: true },
  ]);
  assert.equal(wakeMessages(ctx).length, 1, "explicit click does not add passive wakes");
  assert.equal(ctx.q("[data-flow-release=status]").dataset.tone, "ok");
  assert.deepEqual(ctx.jsdomErrors, []);
});

test("destroy removes the visibilitychange listener", async (t) => {
  const { ctx, poller } = mountWakePanel(t, { pollerStatus: { state: "idle", lastError: "", lastPollAt: CLOCK_START - 1_000, nextPollAt: CLOCK_START + 8_000 } });
  await flushMicrotasks(30);
  ctx.handle.destroy();
  Object.assign(poller, { state: "backoff", lastError: "network" });
  setVisibility(ctx, "visible");
  await flushMicrotasks(20);
  assert.equal(wakeMessages(ctx).length, 0);
});

test("test gateway recovery guidance clears on reconnection", async t => {
  const ctx = mountPanel(t);
  await flushMicrotasks(20);
  const hint = ctx.q("[data-flow-release=gateway-recovery]");
  const status = snap => ctx.emitStorageChange({ "pagelens.relay.status.v1": { newValue: snap } });
  status(healthyTaskRelay({ mode: "waiting", gatewayRecovery: "certificate" }));
  assert.match(hint.textContent, /网关证书/);
  assert.equal(hint.hidden, false);
  status(healthyTaskRelay());
  assert.equal(hint.hidden, true);
});
