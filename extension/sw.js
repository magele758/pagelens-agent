import { loadUiProfile } from "./lib/ui-profile.js";
import { applyOptionalLocalSettings } from "./lib/storage.js";
import { installBridge } from "./lib/bridge/index.js";
import {
  syncAgentInboxAlarm,
  wireAgentInboxAlarm,
  pollAgentInboxOnce,
  manageMxApproval,
  completeAgentPrompt,
  completeHeadlessAgentPrompt,
} from "./lib/agent/inbox.js";
import { installInboxConfirm } from "./lib/agent/inbox-confirm.js";
import { confirmDevelopmentUpdate } from "./lib/agent/inbox-development.js";
import { AGENT_TASK_EVENTS, onAgentTaskEvent } from "./lib/agent/delegate.js";
import { installWindowMail } from "./lib/window-mail.js";
import { installDelegate } from "./lib/agent/delegate-sw.js";
import { installResearchWindowService } from "./lib/agent/research-window-sw.js";
import { getCdp } from "./lib/cdp.js";
import { installAgentGateway } from "./lib/bridge/gateway.js";
import { installHubService } from "./lib/hub/client.js";
import { recoverWorkbenches } from "./integrations/cross-border/workbench-recovery.js";
import { installCrossBorderWorker } from "./integrations/cross-border/worker.js";
import { executeCrossBorderTask } from "./integrations/cross-border/task.js";
import { chooseNativeProductDirectory, nativeSend } from "./lib/native-host.js";
import { OPEN_FULL_TAB_MENU_ID, OPEN_FULL_TAB_MSG, isExtensionPanelSender, openOrFocusFullTab } from "./lib/panel-sender.js";
import { handleGeekbiMessage } from "./integrations/geekbi/runtime.js";
import { handleDailyMessage, onDailyAlarm, restoreDailyOperations } from "./flows/daily-operations/runtime.js";
import { handleHostedMessage, onHostedAlarm, onHostedTabUpdated, restoreHosted } from "./flows/temu/hosted/runtime.js";
import { authorizeTemuWindows } from "./integrations/cross-border/temu-connector.js";
import { createPrivateRunner } from "./integrations/cross-border/private-temu.js";
import { sessionApi } from "./integrations/cross-border/browser-session.js";
import { createCrossBorderRelay } from "./integrations/cross-border/relay.js";
import { installFlowTaskPoller } from "./lib/flow-release/task-poller.js";
import { FLOW_RELEASE_MESSAGES, FLOW_TASK_POLL_ALARM } from "./lib/flow-release/task-contract.js";
import { installRelayClient, RELAY_KEEPALIVE_ALARM } from "./lib/relay/client.js";

applyOptionalLocalSettings().catch(() => {});
const delegateManager = installDelegate();
const researchWindows = installResearchWindowService({
  delegateManager,
  cdp: getCdp(),
  singleton: true,
});
installDelegate({ researchWindows });
installWindowMail(delegateManager, researchWindows);
onAgentTaskEvent((ev) => {
  if (ev.type === AGENT_TASK_EVENTS.FINISHED) {
    completeHeadlessAgentPrompt().catch(() => {});
    researchWindows.cleanupTaskWindow(ev.taskId, { reason: ev.status || "finished" }).catch(() => {});
  }
});
const bridge = installBridge();
installAgentGateway(bridge);
const hubService = installHubService({ bridge, singleton: true });
const regularSellerApi = sessionApi(chrome);
const sellerWorker = installCrossBorderWorker({ api: regularSellerApi,
  fulfillmentRelay: () => ({ primary: relayClient, privateRunner: privateTemu }),
  execute: (task, context) => executeCrossBorderTask(task, context, { api: regularSellerApi }),
});
const inboxConfirm = installInboxConfirm();
wireAgentInboxAlarm();
chrome.alarms.onAlarm.addListener(onDailyAlarm);
chrome.alarms.onAlarm.addListener(onHostedAlarm);
const crossBorder = createCrossBorderRelay({ api: regularSellerApi, worker: sellerWorker, confirm: summary => inboxConfirm.request(summary) });
const flowTasks = installFlowTaskPoller({
  crossBorder,
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name !== FLOW_TASK_POLL_ALARM) return;
  flowTasks.onAlarm(alarm).catch(() => {});
});
const relayClient = installRelayClient({ flowTasks, onStatusChange(status) {
  if (status.authenticated && status.scope) void privateTemu.wake().catch(() => {});
} });
flowTasks.attachRelayClient(relayClient);
const privateTemu = createPrivateRunner({ api: chrome, primary: relayClient, worker: sellerWorker,
  confirm: summary => inboxConfirm.request(summary) });
chrome.windows.onRemoved.addListener(id => { void Promise.resolve(privateTemu.removed(id)).catch(() => {}); });
// 网络恢复 / 外部授予 host 权限时立即重连直连轮询，而不是等退避或闹钟到期。
// 经 wakeIfDegraded(force) 走：跳过被动冷却，但绝不绕过 429 Retry-After、撤销、停用与 Relay 聚合。
let lastRelayWake = 0;
async function recoverSellerRelay(origin) {
  const relay = await relayClient.getStatus();
  if (!relay.enabled || relay.revoked || !relay.baseUrl ||
      origin && httpOriginOf(relay.baseUrl) !== origin ||
      Date.now() - lastRelayWake < 5000) return;
  lastRelayWake = Date.now();
  await relayClient.kick();
  if (!relay.scope || !relay.authenticated) await relayClient.handleMessage({ type: "pl.relay.refreshAuth" });
  await privateTemu.wake();
}
function wakeFlowTasks(reason) {
  void recoverSellerRelay().catch(() => {});
  Promise.resolve(flowTasks.wakeIfDegraded?.({ reason, force: true })).catch(() => {});
}
self.addEventListener("online", () => wakeFlowTasks("online"));
chrome.permissions?.onAdded?.addListener((added) => {
  if (added?.origins?.length) wakeFlowTasks("permissions_added");
});
// 零新增权限的被动唤醒：用户回到网关页面或浏览器窗口时，若直连轮询处于退化状态则自动重连。
// 只传 origin，由 poller 过滤非网关来源并施加 5s 冷却，防止标签页事件风暴。
function httpOriginOf(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}
function passiveWakeFlowTasks(reason, origin) {
  void recoverSellerRelay(origin).catch(() => {});
  Promise.resolve(flowTasks.wakeIfDegraded?.(origin ? { reason, origin } : { reason })).catch(() => {});
}
chrome.webNavigation?.onCompleted?.addListener((details) => {
  if (details?.frameId !== 0) return;
  const origin = httpOriginOf(details?.url);
  if (origin) passiveWakeFlowTasks("gateway_nav", origin);
});
chrome.tabs?.onUpdated?.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo?.status !== "complete") return;
  const origin = httpOriginOf(tab?.url);
  if (origin) passiveWakeFlowTasks("gateway_tab", origin);
});
chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId === (chrome.windows.WINDOW_ID_NONE ?? -1)) return;
  passiveWakeFlowTasks("window_focus");
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name !== RELAY_KEEPALIVE_ALARM) return;
  relayClient.onAlarm(alarm).then(() => privateTemu.wake()).catch(() => {});
});
chrome.tabs.onUpdated.addListener(onHostedTabUpdated);
restoreDailyOperations().catch(() => {});
restoreHosted().catch(() => {});
syncAgentInboxAlarm().catch(() => {});
const defaultDirectReady = loadUiProfile()
  .then(profile => relayClient.migrateDefaultDirect({ bundledRelay: profile.bundledRelay === true }))
  .catch(() => ({ migrated: false, disabledRelay: false }));
defaultDirectReady.then(async () => {
  await relayClient.kick().catch(() => {});
  await flowTasks.restoreAlarmOnWake().catch(() => {});
  await privateTemu.wake();
}).catch(() => {});
// Kick once shortly after SW starts so agents do not wait a full alarm period (no-op when disabled).
setTimeout(() => {
  pollAgentInboxOnce().catch(() => {});
}, 1500);

chrome.runtime.onInstalled.addListener((details) => {
  recoverWorkbenches(chrome, details.reason).catch(() => {});
  confirmDevelopmentUpdate(details).catch(() => {});
  applyOptionalLocalSettings().catch(() => {});
  syncAgentInboxAlarm().catch(() => {});
  hubService.ensureAlarm().catch(() => {});
  hubService.kick();
  defaultDirectReady.then(async () => {
    await relayClient.kick().catch(() => {});
    await flowTasks.kick();
  }).catch(() => {});
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "pagelens-ask-selection",
      title: "用跨境助手问选区",
      contexts: ["selection"],
    });
    chrome.contextMenus.create({
      id: "pagelens-clip",
      title: "剪藏到跨境助手智库",
      contexts: ["page", "selection"],
    });
    chrome.contextMenus.create({
      id: OPEN_FULL_TAB_MENU_ID,
      title: "在独立标签页打开跨境助手",
      contexts: ["action"],
    });
  });
});

chrome.runtime.onStartup.addListener(() => {
  applyOptionalLocalSettings().catch(() => {});
  syncAgentInboxAlarm().catch(() => {});
  hubService.ensureAlarm().catch(() => {});
  hubService.kick();
  defaultDirectReady.then(async () => {
    await relayClient.kick().catch(() => {});
    await flowTasks.kick();
  }).catch(() => {});
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

let flowDeviceChanges = Promise.resolve();

function coordinateFlowDeviceChange(msg) {
  const change = flowDeviceChanges.then(async () => {
    if (msg.coordinatedByFlowTasks === true) return { skipped: true };
    if (msg.type === FLOW_RELEASE_MESSAGES.REMOVE_DEVICE || msg.type === "pl.relay.unregister") {
      const state = await flowTasks.removeDevice(msg);
      const revokedDeviceId = state?.revokedState?.revokedDeviceId || "";
      if (state?.state === "revoked" && msg.unregister !== false && (!msg.deviceId || msg.deviceId === revokedDeviceId)) {
        await relayClient.unregisterAndDisconnect?.({
          deviceId: revokedDeviceId,
          clearVaultIfLast: msg.clearVaultIfLast !== false,
        });
      }
      return state;
    }

    return flowTasks.reconnectDevice(msg, {
      beforePolling: () => relayClient.clearRevokedAndReconnect?.(),
    });
  });
  flowDeviceChanges = change.catch(() => {});
  return change;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "pl.privateTemu") {
    if (!isExtensionPanelSender(_sender) || _sender.tab?.incognito) return false;
    const perform = async () => {
      if (msg.action === "authorize") return authorizeTemuWindows(relayClient, privateTemu, crossBorder.capabilities);
      if (msg.action === "use-current") return privateTemu.connect(null);
      if (msg.action === "connect" && typeof msg.id === "string" && msg.id) return privateTemu.connect(msg.id);
      if (msg.action === "stop") await privateTemu.stop();
      return privateTemu.status();
    };
    perform().then(value => sendResponse({ ok: true, value }),
      error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg?.type === OPEN_FULL_TAB_MSG) {
    if (!isExtensionPanelSender(_sender)) return false;
    openOrFocusFullTab({
      sessionId: msg.sessionId,
      sourceWindowId: msg.sourceWindowId,
      sourceTabId: msg.sourceTabId,
      newTab: Boolean(msg.newTab),
    })
      .then(({ tab, reused }) => sendResponse({
        ok: true,
        tabId: tab?.id ?? null,
        windowId: tab?.windowId ?? null,
        reused,
      }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (typeof msg?.type === "string" && msg.type.startsWith("pl.hosted.")) {
    if (!isExtensionPanelSender(_sender)) return false;
    handleHostedMessage(msg).then(value => sendResponse({ ok: true, value }),
      error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg?.type === "pl.geekbi") {
    handleGeekbiMessage(msg, _sender).then(value => sendResponse({ ok: true, value }),
      error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (typeof msg?.type === "string" && msg.type.startsWith("pl.daily.")) {
    if (!isExtensionPanelSender(_sender)) return false;
    handleDailyMessage(msg).then(value => sendResponse({ ok: true, value }),
      error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (typeof msg?.type === "string" && msg.type.startsWith("pl.mxApproval.")) {
    if (!isExtensionPanelSender(_sender)) return false;
    manageMxApproval(msg)
      .then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === "pl.ptc.chooseDirectory") {
    if (!isExtensionPanelSender(_sender)) return false;
    chooseNativeProductDirectory().then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg?.type === "pl.ptc.readDirectory" || msg?.type === "pl.ptc.readSizeChartChunk") {
    if (!isExtensionPanelSender(_sender)) return false;
    const { path, root, folder, expectedPath, offset, revision, asset } = msg;
    const request = msg.type === "pl.ptc.readDirectory"
      ? { op: "fs", action: "loadProductDirectory", path }
      : { op: "fs", action: "readProductSizeChartChunk", root, folder, expectedPath, offset, revision, asset };
    nativeSend(request, { interactive: false })
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === "pl.flowTasks.status" || msg?.type === "pl.flowTasks.pollNow" || msg?.type === "pl.flowTasks.configChanged") {
    if (!isExtensionPanelSender(_sender)) return false;
    flowTasks.handleMessage(msg)
      .then((value) => {
        if (msg?.type === "pl.flowTasks.configChanged" && value?.state !== "revoked") {
          relayClient.onConfigChanged().catch(() => {});
        }
        sendResponse({ ok: true, value });
      })
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED) {
    if (!isExtensionPanelSender(_sender)) return false;
    Promise.resolve(flowTasks.wakeIfDegraded({ reason: msg.reason || "sidepanel_open", force: msg.force === true }))
      .then(result => sendResponse({ ok: true, result }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === FLOW_RELEASE_MESSAGES.REMOVE_DEVICE || msg?.type === FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE ||
      (msg?.flowDeviceChange === true && (msg.type === "pl.relay.unregister" || msg.type === "pl.relay.reconnect"))) {
    if (!isExtensionPanelSender(_sender)) return false;
    coordinateFlowDeviceChange(msg)
      .then(value => sendResponse({ ok: true, value }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (typeof msg?.type === "string" && msg.type.startsWith("pl.relay.")) {
    if (!isExtensionPanelSender(_sender)) return false;
    relayClient.handleMessage(msg)
      .then(value => sendResponse({ ok: true, value }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === "pl.agentInbox.poll") {
    pollAgentInboxOnce({ interactive: msg.interactive === true })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg?.type === "pl.agentPrompt.done") {
    if (_sender?.id !== chrome.runtime.id) return false;
    completeAgentPrompt(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  return false;
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === OPEN_FULL_TAB_MENU_ID) {
    await openOrFocusFullTab({
      sourceWindowId: tab?.windowId ?? null,
      sourceTabId: tab?.id ?? null,
    });
    return;
  }
  if (!tab?.id) return;
  const text = (info.selectionText || "").trim();
  let pending;
  if (info.menuItemId === "pagelens-clip") {
    pending = { clip: { text, title: tab.title || "", url: tab.url || "" } };
  } else if (info.menuItemId === "pagelens-ask-selection" && text) {
    pending = { selection: text };
  } else {
    return;
  }
  // Open during the menu click's user gesture. An already-open panel watches its own storage key.
  const opened = chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  await chrome.storage.session.set({ [`pl.contextMenu.${tab.windowId}`]: pending });
  await opened;
});
