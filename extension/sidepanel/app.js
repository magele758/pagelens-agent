import "./panel-log.js";
import { bindWindowMail } from "./window-mail.js";
import { allowCurrentSite, renderAllowCurrentSite } from "./allow-current-site.js";
import { bindMxApprovalPanel } from "./mx-approval-panel.js";
import { createAgentGatewayPanel } from "./agent-gateway-panel.js";
import { bindCrossBorderWorkerPanel } from "../integrations/cross-border/panel.js";
import { captureTab, lastUserAskedForSkill, resumeInterruptedRun, sendPrompt } from "./agent-loop.js";
import {
  closeClipModal,
  closeClipViewModal,
  dismissRecallBanner,
  openClipViewModal,
  submitClipModal,
} from "./clippings-ui.js";
import { bindComposer, consumePending, renderAttach } from "./composer.js";
import { $, on } from "./dom.js";
import {
  exportAll,
  flashStatus,
  importAllToLibrary,
  importCurrentToLibrary,
  openHistoryView,
  readHistorySortMode,
  renderHistory,
  setHistorySortMode,
  syncHistSortControls,
} from "./history.js";
import { updateHitlBadge } from "./hitl-ui.js";
import { hubPanel } from "./hub-panel.js";
import { paintLibraryStatus, refreshLibraryStatus } from "./library-ui.js";
import { onComposerChipAction, renderComposerChip } from "./media-chrome.js";
import { createMessageScroll } from "./message-scroll.js";
import { renderMessages, renderSkills } from "./messages.js";
import {
  applyUiFont,
  renderModelLine,
  setModelLineMeta,
  skillsOn,
  syncComposerHints,
  syncSkillFolderControls,
} from "./model-line.js";
import { copyText, nativeInstallCommand, paintNativeHostStatus, refreshNativeHost } from "./native-host-ui.js";
import { bindMessageScroll, bindSettingsPage, messageScroll, settingsPage } from "./panel-refs.js";
import { initReviewView } from "./review-view.js";
import { classifyAgentPrompt, continueAgentPrompt } from "./panel-bridge.js";
import {
  abortAllSessionsSideChats,
  applySession,
  downloadText,
  openSessionRecord,
  persistAllSessions,
  persistSession,
  resolveWindowId,
  setView,
  startNewSession,
  switchToSlot,
} from "./session.js";
import { hasAnyBusySession, subscribeSessionStore } from "./session-store.js";
import { initSessionTabs } from "./session-tabs.js";
import { initOriginPacerBar } from "./origin-pacer-bar.js";
import {
  applyMerchantDefaultModel,
  isMerchantProfileLocked,
  loadUiProfile,
  readMerchantSupportUnlocked,
  resolveMerchantWorkbenchUrl,
  writeMerchantSupportUnlocked,
} from "../lib/ui-profile.js";
import { renderMultimodalFields, renderSettingsForm, stageCustomMultimodal } from "./settings-form.js";
import { createSettingsPage, settingsFormPatch } from "./settings-page.js";
import { initSideChat } from "./sidechat-ui.js";
import { applyFolderPathsFromInputs, paintSkillFolderStatus } from "./skill-folder-ui.js";
import {
  clearSkillsCache,
  ensureSkillsMeta,
  hideSlashMenu,
  hydrateSkillFolderStatus,
  renderShortcutList,
  slash,
} from "./slash-menu.js";
import { state } from "./state.js";
import { bindPinnedTab, clearPinnedTab, pickTargetTab, refreshTab } from "./tab-context.js";
import { applyUiTheme, bindThemeEditor } from "./theme.js";
import { delegatePanel, trustPanel } from "./trust-runtime.js";
import { bindWorkflowCatalog } from "./workflow-catalog.js";
import { bindFlowReleasePanel } from "./flow-release-panel.js";
import { CATALOG_GATE_MESSAGES, remoteLaunchDenial, resetRemoteCatalogSnapshot, setActiveRemoteCatalogSnapshot } from "../flows/catalog-gate.js";
import { bindGeekbiSettings } from "../integrations/geekbi/settings.js";
import { bindTemuPod } from "../flows/temu/pod/panel.js";
import { bindTemuHosted } from "../flows/temu/hosted/panel.js";
import { bindDailyOperations } from "../skill-components/daily-operations/panel.js";
import { bindWorkflowShortcuts, renderWorkflowShortcuts } from "./workflow-shortcuts.js";
import { bindTemuListingPanel } from "./temu-listing-panel.js";
import { bindTemuSellerOperationsPanel } from "../flows/temu/seller-operations/panel.js";
import { bindTiktokSellerOperationsPanel } from "../flows/tiktok-shop/seller-operations/panel.js";
import { bindXiaohongshuLeadPanel } from "../flows/xiaohongshu/panel.js";
import { bindProductCapturePanel } from "./product-capture-panel.js";
import { bindSheinListingPanel } from "../flows/shein/product-listing/sidepanel/listing-panel.js";
import { replaySheinListing } from "../flows/shein/product-listing/runtime.js";
import { bindShopeeMarketingPanel } from "../flows/shopee/marketing-panel.js";
import { bindPtcFlow } from "../flows/shopee/product-listing/sidepanel/flow-ui.js";
import { skillCommandText } from "../lib/slash.js";
import { ACTIVITY_KEY, clearActivity, readActivity } from "../lib/agent/inbox-activity.js";
import { isResumableRun } from "../lib/agent/context.js";
import { DELEGATE_STORAGE_KEY } from "../lib/agent/delegate.js";
import { APPROVAL_STORAGE_KEY } from "../lib/agent/trust/approval-queue.js";
import { debugLog, exportDebugLogFresh } from "../lib/debug-log.js";
import { createSidepanelFlowRelease, XHS_PILOT_FLOW_ID } from "../lib/flow-release/index.js";
import { testLangfuseConnection } from "../lib/langfuse.js";
import { clearSavedHandle, pickLibraryFolder, setLibraryPath, syncPackToLibrary } from "../lib/library.js";
import { initMarkdown } from "../lib/markdown.js";
import { FOCUS_SESSION_MSG } from "../lib/panel-sender.js";
import { loadActiveSession, loadSession, openSessionInWindow, stashWindowHint, takeWindowHint } from "../lib/sessions.js";
import {
  FULLTAB_HANDOFF_KEY,
  applySurfaceAttributes,
  createSurfaceCoordinator,
  detectSurfaceMode,
  readFocusRailPref,
  writeFocusRailPref,
} from "./surface-mode.js";
import {
  createFocusSidebar,
  createPagePicker,
  openInFullTab,
  renderSurfaceConflictBar,
} from "./focus-sidebar.js";
import { clearSkillFolderHandle, pickSkillFolder, setSkillFolderPath, skillFolderStatus } from "../lib/skill-folder.js";
import {
  applyOptionalLocalSettings,
  defaultSettings,
  isModelReady,
  loadSettings,
  modifySettings,
  normalizeSettings,
  resolveModel,
} from "../lib/storage.js";
import {
  hasCustomMultimodal,
  multimodalSlotFromRef,
  pickSuggestedMultimodalRef,
} from "../lib/text-providers.js";

const NEW_WINDOW_HINT = "这是新任务窗口，这里的对话与原窗口分开保存。";

let focusSidebar = null;
let pagePicker = null;
let unsubscribeSurface = null;
let focusHandoffChain = Promise.resolve();

function paintSurfaceConflict(conflict) {
  renderSurfaceConflictBar($("surface-conflict-bar"), conflict, {
    onStartNewSession: () => {
      startNewSession({ forceNew: true }).catch((err) => flashStatus(err?.message || String(err), false));
    },
  });
}

async function openHistoryFromRail(summary) {
  if (!summary?.id) return;
  const opened = await openSessionInWindow(summary.id, state.windowId ?? await resolveWindowId());
  if (!opened) {
    flashStatus("找不到这条对话", false);
    return;
  }
  await openSessionRecord(opened);
  setView("chat");
}

function queueFocusHandoff(message) {
  if (state.surfaceMode !== "tab" || !Number.isInteger(state.surfaceTabId)) return Promise.resolve();
  const target = message?.targetTabId ?? message?.tabId;
  if (message && target !== state.surfaceTabId) return Promise.resolve();
  focusHandoffChain = focusHandoffChain.then(async () => {
    const handoff = await state.surfaceCoordinator?.consumeFullTabHandoff().catch(() => null) ?? message;
    if (!handoff?.sessionId || handoff.sessionId === state.sessionId) return;
    const session = await loadSession(handoff.sessionId);
    if (!session) return;
    await openSessionRecord(session);
    setView("chat");
  }).catch((err) => console.warn("[pagelens] focus handoff", err));
  return focusHandoffChain;
}

function bindFocusHandoff() {
  if (state.surfaceMode !== "tab") return;
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "session" && changes[FULLTAB_HANDOFF_KEY]?.newValue?.targetTabId === state.surfaceTabId) {
      queueFocusHandoff();
    }
  });
  chrome.runtime?.onMessage?.addListener((msg, sender) => {
    if (msg?.type === FOCUS_SESSION_MSG && sender?.id === chrome.runtime.id) queueFocusHandoff(msg);
    return false;
  });
}

async function openFullTabFromSidepanel() {
  if (state.surfaceMode === "tab") return;
  let result;
  try {
    result = await openInFullTab({
      persistCurrent: () => persistAllSessions(),
      getActiveSessionId: () => state.sessionId || "",
      getWindowId: () => state.windowId,
      getSourceTabId: () => (state.share && Number.isInteger(state.tab?.id) ? state.tab.id : null),
      hasBusySessions: () => hasAnyBusySession(),
    });
  } catch (err) {
    flashStatus(err?.message || "打开独立标签页失败", false);
    return;
  }
  if (!result?.ok) {
    flashStatus("暂时无法打开独立标签页", false);
    return;
  }
  if (result.closedSidepanel === false) {
    flashStatus("已在独立标签页打开；当前侧栏仍有后台任务运行", true);
  }
}

function initFocusUi() {
  const pickerWrap = document.querySelector(".page-picker-wrap");
  if (state.surfaceMode !== "tab") {
    if (pickerWrap) pickerWrap.hidden = true;
    return;
  }
  if (pickerWrap) pickerWrap.hidden = false;
  focusSidebar = createFocusSidebar({
    sidebar: $("focus-sidebar"),
    backdrop: $("focus-rail-backdrop"),
    toggleBtn: $("btn-focus-rail-toggle"),
    newBtn: $("btn-focus-new"),
    searchInput: $("focus-rail-search"),
    openSection: $("focus-rail-open-section"),
    openList: $("focus-rail-open-list"),
    historyList: $("focus-rail-history-list"),
    countEl: $("focus-rail-count"),
    historyBtn: $("btn-focus-history"),
    onOpenSlot: (slotId) => {
      switchToSlot(slotId).then(() => setView("chat")).catch((err) => flashStatus(err?.message || String(err), false));
    },
    onOpenHistorySession: (summary) => {
      openHistoryFromRail(summary).catch((err) => flashStatus(err?.message || String(err), false));
    },
    onNewSession: () => {
      startNewSession().catch((err) => flashStatus(err?.message || String(err), false));
    },
    onOpenAllHistory: () => {
      openHistoryView().catch((err) => flashStatus(err?.message || String(err), false));
    },
    onToggle: (open) => {
      state.focusRailOpen = open;
      try { writeFocusRailPref(open); } catch { /* preference is best-effort */ }
    },
  });
  focusSidebar.setOpen(state.focusRailOpen !== false);
  focusSidebar.refresh().catch(() => {});
  pagePicker = createPagePicker({
    button: $("btn-pick-page"),
    menu: $("page-picker-menu"),
    getSelectedTabId: () => state.pinnedTabId,
    getSelfTabId: () => state.surfaceTabId,
    getCurrentWindowId: () => state.windowId,
    onSelectTab: (tabId) => {
      bindPinnedTab(tabId).catch((err) => flashStatus(err?.message || String(err), false));
    },
    onClearTab: () => {
      clearPinnedTab().catch((err) => flashStatus(err?.message || String(err), false));
    },
  });
}

async function initSurfaceMode() {
  const surface = await detectSurfaceMode().catch(() => ({ mode: "sidepanel" }));
  state.surfaceMode = surface.mode;
  state.surfaceTabId = surface.tabId ?? null;
  state.surfaceParams = surface.params;
  state.share = surface.mode !== "tab";
  state.focusRailOpen = surface.mode === "tab" && readFocusRailPref();
  applySurfaceAttributes({ mode: surface.mode, railOpen: state.focusRailOpen });
  const coord = createSurfaceCoordinator({
    mode: state.surfaceMode,
    windowId: state.windowId,
    tabId: state.surfaceTabId,
    onConflictChange: paintSurfaceConflict,
  });
  state.surfaceCoordinator = coord;
  await coord.register(state.sessionId || "").catch((err) => console.warn("[pagelens] surface coordinator", err));
  let activeSessionId = state.sessionId || "";
  return subscribeSessionStore(() => {
    const nextId = state.sessionId || "";
    if (nextId === activeSessionId) return;
    activeSessionId = nextId;
    coord.updateActiveSession(nextId).catch(() => {});
  });
}

async function runExternalPrompt(id, prompt, signal) {
  const t0 = Date.now();
  let payload;
  try {
    const before = state.messages.length;
    signal.throwIfAborted();
    await sendPrompt(prompt, { signal, fromInbox: true });
    const bot = state.messages.slice(before).reverse().find((m) => m.role === "bot");
    const aborted = bot?.metrics?.finishReason === "abort";
    const steps = (bot?.trace || [])
      .filter((t) => t.kind === "tool")
      .map((t) => ({ name: t.name, ok: t.ok !== false, preview: String(t.preview || "").slice(0, 200) }));
    payload = {
      ok: Boolean(bot) && !bot.error && !aborted,
      summary: bot?.text || "",
      steps,
      error: !bot ? "Agent 没有产生回复" : aborted ? "任务被中止" : bot.error ? bot.text : "",
      code: aborted ? "ABORTED" : bot?.error ? "AGENT_FAILED" : "",
    };
  } catch (err) {
    payload = { ok: false, summary: "", steps: [], error: err?.message || String(err), code: "AGENT_FAILED" };
  }
  await chrome.runtime
    .sendMessage({ type: "pl.agentPrompt.done", id, ms: Date.now() - t0, ...payload })
    .catch(() => {});
}

function bindExternalPromptBridge() {
  let externalRun = null;
  const reply = (msg, windowId, sendResponse) => {
    if ((msg?.type === "pl.agentPrompt.ping" || msg?.type === "pl.agentPrompt.run") &&
        state.surfaceMode === "tab" && state.surfaceCoordinator?.hasPeerSidepanelSync(state.windowId)) return false;
    if (msg?.type === "pl.agentPrompt.ping") {
      sendResponse({ ok: true, busy: hasAnyBusySession() || externalRun != null, windowId });
      return true;
    }
    if (msg?.type === "pl.agentPrompt.run") {
      if (hasAnyBusySession() || externalRun != null) {
        sendResponse({ ok: false, code: "AGENT_BUSY", error: "侧栏 Agent 正在执行其他任务" });
        return true;
      }
      sendResponse({ ok: true });
      externalRun = { id: String(msg.id), controller: new AbortController() };
      runExternalPrompt(externalRun.id, String(msg.prompt || ""), externalRun.controller.signal).finally(() => { externalRun = null; });
      return true;
    }
    if (msg?.type === "pl.agentPrompt.cancel" && externalRun && externalRun.id === msg.id) {
      externalRun.controller.abort();
      sendResponse({ ok: true });
      return true;
    }
    return false;
  };
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const route = classifyAgentPrompt(sender?.id, chrome.runtime.id, state.windowId, msg);
    if (route === "ignore") return false;
    if (route === "handle") {
      reply(msg, state.windowId, sendResponse);
      return false;
    }
    continueAgentPrompt(msg, {
      resolveWindowId,
      sendResponse,
      onMatch(windowId) {
        if (!reply(msg, windowId, sendResponse)) sendResponse(undefined);
      },
    });
    return true;
  });
}

async function paintInboxActivity() {
  const box = $("inbox-activity-list");
  if (!box) return;
  const list = await readActivity().catch(() => []);
  box.replaceChildren();
  if (!list.length) {
    box.textContent = "暂无记录";
    return;
  }
  for (const item of list) {
    const row = document.createElement("div");
    const time = new Date(item.startedAt).toLocaleTimeString();
    const name = item.tool ? `${item.action}/${item.tool}` : item.action;
    row.textContent = `${item.ok ? "✓" : "✗"} ${time} ${name} ${item.ms}ms${item.error ? ` — ${item.error}` : ""}`;
    box.append(row);
  }
}

function bindSidepanelWorkflows(handlers, flowRelease) {
  const shortcutOptions = { getTargetTab: pickTargetTab, handlers, onTabAccess: (opts) => refreshTab(opts) };
  chrome.permissions?.onAdded?.addListener?.(() => { refreshTab(); });
  chrome.permissions?.onRemoved?.addListener?.(() => { refreshTab(); });
  const daily = $("workflow-catalog-daily");
  const dialog = $("workflow-catalog-dialog");
  const status = $("workflow-catalog-status");
  let snapshot = null;
  let pendingCatalog = null;
  let catalogEpoch = 0;

  function publishLocal() {
    snapshot = null;
    resetRemoteCatalogSnapshot();
    if (daily) {
      daily.hidden = false;
      daily.removeAttribute("aria-disabled");
    }
    const shortcuts = $("workflow-shortcuts");
    if (shortcuts) delete shortcuts.dataset.target;
    renderWorkflowShortcuts(state.tab, { skipHubLookup: true });
    const result = { mode: "local" };
    document.dispatchEvent(new CustomEvent("pagelens-flow-catalog", { detail: result }));
    return result;
  }

  function refreshCatalog() {
    if (!flowRelease?.enabled) {
      catalogEpoch += 1;
      pendingCatalog = null;
      return Promise.resolve(publishLocal());
    }
    if (pendingCatalog) return pendingCatalog;
    const epoch = catalogEpoch;
    if (!snapshot || snapshot.mode !== "remote") {
      snapshot = setActiveRemoteCatalogSnapshot({ mode: "remote", flows: [] });
      if (daily) daily.hidden = true;
    }
    pendingCatalog = flowRelease.fetchCatalog().then(result => {
      if (epoch !== catalogEpoch || !flowRelease.enabled) return { mode: "local" };
      snapshot = setActiveRemoteCatalogSnapshot(result?.mode === "local" ? null : result);
      if (result?.mode === "local") {
        resetRemoteCatalogSnapshot();
        snapshot = null;
        if (daily) {
          daily.hidden = false;
          daily.removeAttribute("aria-disabled");
        }
      } else if (daily) {
        const dailyDenial = remoteLaunchDenial("daily-operations", snapshot);
        daily.hidden = Boolean(dailyDenial && dailyDenial !== CATALOG_GATE_MESSAGES.upgradeShell);
        daily.setAttribute("aria-disabled", String(Boolean(dailyDenial)));
      }
      // A newly released title can change without changing the shortcut IDs.
      const shortcuts = $("workflow-shortcuts");
      if (shortcuts) delete shortcuts.dataset.target;
      renderWorkflowShortcuts(state.tab, { skipHubLookup: true });
      document.dispatchEvent(new CustomEvent("pagelens-flow-catalog", { detail: result }));
      return result;
    }).finally(() => { pendingCatalog = null; });
    return pendingCatalog;
  }

  let prepared = null;

  function rememberPrepared(feature, verdict) {
    if (verdict?.allowed !== true) {
      prepared = null;
      return verdict;
    }
    const release = verdict.release && typeof verdict.release === "object" ? verdict.release : {};
    prepared = {
      flowId: feature.id,
      releaseId: release.id ?? verdict.releaseId ?? "",
      contentSha256: verdict.contentSha256 || release.contentSha256 || "",
      version: verdict.version || release.version || "",
    };
    return verdict;
  }

  function reportPrepared(event, error) {
    const ticket = prepared;
    prepared = null;
    if (!ticket || typeof flowRelease.reportFlowEvent !== "function") return;
    const detail = { version: ticket.version, contentSha256: ticket.contentSha256 };
    if (error) detail.error = error?.message || String(error);
    void flowRelease.reportFlowEvent(event, {
      flowId: ticket.flowId,
      releaseId: ticket.releaseId,
      contentSha256: ticket.contentSha256,
      detail,
    });
  }

  function instrument(handler) {
    return async (...args) => {
      try {
        const opened = await handler(...args);
        if (prepared) reportPrepared(opened ? "run_ok" : "run_fail", opened ? null : new Error(CATALOG_GATE_MESSAGES.unopenable));
        return opened;
      } catch (error) {
        if (prepared) reportPrepared("run_fail", error);
        throw error;
      }
    };
  }

  const instrumented = Object.fromEntries(Object.entries(handlers).map(([key, value]) => (
    [key, typeof value === "function" ? instrument(value) : value]
  )));

  async function beforeLaunchWorkflow(feature) {
    if (!flowRelease?.enabled || typeof flowRelease.prepareWorkflow !== "function") {
      prepared = null;
      return { mode: "local", allowed: true, payload: null, paramsCap: null };
    }
    if (pendingCatalog) await pendingCatalog;
    if (!flowRelease.enabled) {
      prepared = null;
      return { mode: "local", allowed: true, payload: null, paramsCap: null };
    }
    const denial = remoteLaunchDenial(feature.id, snapshot);
    if (denial) {
      prepared = null;
      return { allowed: false, message: snapshot?.message || denial };
    }
    try {
      return rememberPrepared(feature, await flowRelease.prepareWorkflow(feature.id, {
        requireWrite: feature.id !== XHS_PILOT_FLOW_ID,
      }));
    } catch (error) {
      prepared = null;
      throw error;
    }
  }

  const gatedHandlers = {
    ...instrumented,
    beforeLaunchWorkflow,
    onSyncCatalog: refreshCatalog,
    // The catalog header invokes this action directly, outside the platform list.
    async openDailyOperations(...args) {
      const verdict = await beforeLaunchWorkflow({ id: "daily-operations" });
      if (verdict?.allowed === false) {
        openCatalog(verdict.message);
        return false;
      }
      return instrumented.openDailyOperations(...args);
    },
  };
  const open = bindWorkflowCatalog(gatedHandlers);
  bindWorkflowShortcuts({ ...shortcutOptions, handlers: gatedHandlers });

  function openCatalog(message = snapshot?.message) {
    open();
    if (message && status) status.textContent = message;
  }

  const entry = $("btn-ptc-flow");
  entry?.addEventListener("click", event => {
    if (!flowRelease?.enabled) {
      if (snapshot?.mode === "remote") publishLocal();
      return;
    }
    event.stopImmediatePropagation();
    if (!dialog || dialog.open || entry.hasAttribute("aria-busy")) return;
    entry.setAttribute("aria-busy", "true");
    void refreshCatalog().then(() => openCatalog()).finally(() => entry.removeAttribute("aria-busy"));
  }, { capture: true });
  if (flowRelease?.enabled) void refreshCatalog();
  openCatalog.refresh = refreshCatalog;
  return openCatalog;
}

function wire(flowRelease) {
  if (!settingsPage) bindSettingsPage(createSettingsPage({
    root: $("view-settings"),
    getSettings: () => state.settings,
    onModelChange: (value) => {
      const select = $("text-model-pick");
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    },
    onMultimodalChange: async (value) => {
      const raw = String(value || "");
      if (raw === "__custom__") {
        stageCustomMultimodal();
        renderMultimodalFields();
        if ($("mm-fields")) $("mm-fields").hidden = Boolean(state.settings.multimodalSameAsText);
        renderModelLine();
        return;
      }
      const sep = raw.indexOf("::");
      if (sep < 0) return;
      const picked = { providerId: raw.slice(0, sep), modelId: raw.slice(sep + 2) };
      state.settings.multimodalSameAsText = false;
      state.customMultimodalDraft = null;
      state.settings.multimodalRef = picked;
      const slot = multimodalSlotFromRef(state.settings.textProviders, picked, state.settings.multimodal);
      if (slot) state.settings.multimodal = slot;
      if ($("mm-same")) $("mm-same").checked = false;
      if ($("mm-fields")) $("mm-fields").hidden = true;
      try {
        const saved = await modifySettings((latest) => ({
          ...latest,
          multimodalSameAsText: false,
          multimodalRef: picked,
        }));
        state.settings.multimodalSameAsText = saved.multimodalSameAsText;
        state.settings.multimodalRef = saved.multimodalRef;
        state.settings.multimodal = saved.multimodal;
      } catch {
        /* keep local selection */
      }
      renderModelLine();
    },
  }));
  if (!messageScroll) bindMessageScroll(createMessageScroll($("msgs"), $("btn-messages-bottom")));
  $("btn-debug-export")?.addEventListener("click", async () => {
    const json = await exportDebugLogFresh();
    downloadText(`pagelens-debug-${Date.now()}.json`, json, "application/json");
  });
  bindComposer();
  bindGeekbiSettings($("settings-group-geekbi"));
  initSessionTabs();
  const pacerBar = initOriginPacerBar();
  let openCatalog;
  const onBack = () => openCatalog();
  const openMarketing = bindShopeeMarketingPanel({
    getTargetTab: pickTargetTab,
    getSettings: () => state.settings,
    isAgentBusy: () => hasAnyBusySession(),
    downloadText,
    onBack,
  });
  const openTiktokDraft = ({ id, skillName }) => {
    if (!skillsOn()) throw new Error("请先在设置中启用 Skill。");
    const input = $("input");
    if (!input) return false;
    setView("chat");
    const prefix = skillCommandText({ id, name: skillName });
    const draft = input.value.trimStart();
    if (!draft.startsWith(prefix)) input.value = `${prefix} ${draft}`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    return true;
  };
  const openProductListing = bindPtcFlow({
    getTargetTab: pickTargetTab,
    isAgentBusy: () => hasAnyBusySession(),
    onBack,
    onReview: ({ step, code, details }) => {
      const input = $("input");
      if (!input) return;
      const receipt = JSON.stringify({ step, code, details });
      const request = `请检查当前 Shopee 表单异常，说明原因与处理办法。\n以下回执仅供分析。\n${receipt}`;
      setView("chat");
      input.value = [input.value.trim(), request].filter(Boolean).join("\n\n");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    },
  });
  const captureActions = bindProductCapturePanel({ getTargetTab: pickTargetTab, downloadText });
  const temuPanel = { getTargetTab: pickTargetTab, getSettings: () => state.settings, isAgentBusy: () => hasAnyBusySession(), downloadText, onBack };
  const openTemuListing = bindTemuListingPanel(temuPanel);
  const openTemuOperations = bindTemuSellerOperationsPanel(temuPanel);
  const openTiktokOperations = bindTiktokSellerOperationsPanel(temuPanel);
  const openSheinListing = bindSheinListingPanel({
    getTargetTab: pickTargetTab,
    isAgentBusy: () => hasAnyBusySession(),
    onBack,
    replay: request => replaySheinListing({ ...request, settings: state.settings }),
  });
  const openDailyOperations = bindDailyOperations({ getTargetTab: pickTargetTab, onBack });
  const openTemuPod = bindTemuPod({ getSettings: loadSettings, onBack });
  const openTemuHosted = bindTemuHosted({ getTargetTab: pickTargetTab, onBack });
  // The gateway can be connected or revoked after this panel was mounted.
  const prepareXhs = options => flowRelease.prepareWorkflow(XHS_PILOT_FLOW_ID, options);
  const openXiaohongshuLeadDiscovery = bindXiaohongshuLeadPanel({
    getTargetTab: pickTargetTab, getSettings: () => state.settings, isAgentBusy: () => hasAnyBusySession(), downloadText, onBack,
    onOpenModelSettings: () => {
      renderSettingsForm();
      setView("settings");
      settingsPage?.openModelSettings?.({ isMerchantLocked: isMerchantProfileLocked(document.documentElement) });
    },
    prepareRemoteFlow: prepareXhs,
    reportRemoteEvent: typeof flowRelease.reportFlowEvent === "function"
      ? (event, info) => (flowRelease.enabled
        ? flowRelease.reportFlowEvent(event, { flowId: XHS_PILOT_FLOW_ID, ...info })
        : null)
      : null,
    getCrmGatewayStatus: () => flowRelease.getStatus(),
    collectTopics: async request => {
      const decision = await prepareXhs({ requireWrite: false });
      if (!decision.allowed) throw new Error(decision.message);
      request.signal.throwIfAborted();
      const { collectXhsHotTopics } = await import("../flows/xiaohongshu/runtime.js");
      return collectXhsHotTopics(request);
    },
  });
  const workflowHandlers = {
    openProductListing, openSheinListing, openMarketing, openTiktokDraft, openTiktokOperations, openTemuListing, openTemuOperations,
    openDailyOperations, openTemuPod, openTemuHosted, openXiaohongshuLeadDiscovery, ...captureActions,
  };
  openCatalog = bindSidepanelWorkflows(workflowHandlers, flowRelease);
  try {
  on("btn-settings", "click", () => {
    if (state.view === "settings") {
      setView("chat");
      return;
    }
    settingsPage?.clearSearch?.();
    renderSettingsForm();
    setView("settings");
  });
  on("btn-clear-ref", "click", () => {
    if (state.surfaceMode === "tab" && !state.chatRef) {
      clearPinnedTab().catch((err) => flashStatus(err?.message || String(err), false));
      return;
    }
    onComposerChipAction();
  });
  on("btn-back", "click", async () => {
    try {
      const pathErrors = await applyFolderPathsFromInputs();
      if (pathErrors.length) flashStatus(pathErrors.join(" "), false);
    } catch (err) {
      console.warn("[pagelens] apply paths", err);
    }
    renderSkills();
    renderMessages();
    setView("chat");
  });
  $("btn-add-shortcut")?.addEventListener("click", () => {
    if (!Array.isArray(state.settings.shortcuts)) state.settings.shortcuts = [];
    state.settings.shortcuts.push({ id: crypto.randomUUID(), label: "", prompt: "" });
    renderShortcutList();
  });
  on("btn-open-tab", "click", () => {
    openFullTabFromSidepanel().catch((err) => flashStatus(err?.message || String(err), false));
  });
  on("btn-new", "click", () => {
    startNewSession().catch((err) => flashStatus(err.message || String(err), false));
  });
  on("btn-history", "click", () => {
    if (state.view === "history") {
      setView("chat");
      return;
    }
    openHistoryView();
  });
  on("btn-new-window", "click", async () => {
    const status = $("hist-status");
    try {
      const win = await chrome.windows.create({ type: "normal", focused: true });
      const hint = stashWindowHint(win.id, NEW_WINDOW_HINT).catch((err) => console.warn("[pagelens] window hint", err));
      try {
        await chrome.sidePanel.open({ windowId: win.id });
        status.textContent = "已打开新任务窗口。";
      } catch {
        status.textContent = "新窗口已打开。点击新窗口的跨境助手图标即可开始任务。";
      }
      await hint;
    } catch (err) {
      status.textContent = `新建窗口失败：${err.message || err}`;
    }
  });
  on("btn-hist-back", "click", () => {
    setView("chat");
  });
  on("btn-export-all-md", "click", () => exportAll("md"));
  on("btn-export-all-json", "click", () => exportAll("json"));
  on("btn-import-all-obsidian", "click", () => importAllToLibrary());
  on("btn-obsidian", "click", () => importCurrentToLibrary());
  on("btn-clip-cancel", "click", () => closeClipModal());
  on("btn-clip-cancel-x", "click", () => closeClipModal());
  on("btn-clip-confirm", "click", () => submitClipModal());
  on("btn-recall-open", "click", () => openClipViewModal());
  on("btn-recall-dismiss", "click", () => dismissRecallBanner());
  on("btn-clip-view-close", "click", () => closeClipViewModal());
  on("btn-clip-view-done", "click", () => closeClipViewModal());
  initReviewView();
  on("hist-q", "input", () => {
    state.histQuery = $("hist-q").value;
    renderHistory();
  });
  document.querySelectorAll("button[data-hist-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setHistorySortMode(btn.dataset.histSort);
    });
  });
  on("btn-library-pick", "click", async () => {
    const el = $("library-status");
    try {
      const picked = await pickLibraryFolder();
      if ($("library-path")) $("library-path").value = "";
      state.library = { configured: true, granted: true, mode: "picker", name: picked.name, path: "" };
      paintLibraryStatus(state.library, `已选择 ${picked.name}`);
      renderModelLine();
      if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  on("btn-library-path", "click", async () => {
    const el = $("library-status");
    const raw = $("library-path")?.value.trim() || "";
    if (!raw) {
      if (el) {
        el.textContent = "先填绝对路径或 ~ 路径。";
        el.className = "status bad";
      }
      return;
    }
    try {
      paintLibraryStatus(state.library, "正在验证路径…");
      const next = await setLibraryPath(raw);
      state.library = next;
      paintLibraryStatus(state.library);
      renderModelLine();
      if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
    } catch (err) {
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("library-path")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("btn-library-path")?.click();
    }
  });
  on("btn-library-reauth", "click", async () => {
    const el = $("library-status");
    try {
      await refreshLibraryStatus({ request: true });
      if (state.library?.granted) {
        if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
        return;
      }
      const picked = await pickLibraryFolder();
      if ($("library-path")) $("library-path").value = "";
      state.library = { configured: true, granted: true, mode: "picker", name: picked.name, path: "" };
      paintLibraryStatus(state.library, `已重新授权 · ${picked.name}`);
      renderModelLine();
      if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  on("btn-library-clear", "click", async () => {
    await clearSavedHandle();
    if ($("library-path")) $("library-path").value = "";
    state.library = { configured: false, granted: false, name: "", path: "", mode: "" };
    paintLibraryStatus(state.library, "已清除（磁盘上的文件还在）");
    renderModelLine();
  });
  $("btn-skills-pick")?.addEventListener("click", async () => {
    const el = $("skill-folder-status");
    try {
      const picked = await pickSkillFolder();
      if ($("skill-path")) $("skill-path").value = "";
      state.skillFolder = { configured: true, granted: true, mode: "picker", name: picked.name, path: "", count: 0 };
      clearSkillsCache();
      paintSkillFolderStatus(state.skillFolder, `已选择 ${picked.name}，输入 / 时再扫描`);
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("btn-skills-path")?.addEventListener("click", async () => {
    const el = $("skill-folder-status");
    const raw = $("skill-path")?.value.trim() || "";
    if (!raw) {
      if (el) {
        el.textContent = "先填绝对路径或 ~ 路径。";
        el.className = "status bad";
      }
      return;
    }
    try {
      paintSkillFolderStatus(state.skillFolder, "正在验证路径…");
      const next = await setSkillFolderPath(raw);
      state.skillFolder = { ...next, count: 0 };
      clearSkillsCache();
      paintSkillFolderStatus(state.skillFolder, `已设置 ${next.path}，输入 / 时再扫描`);
    } catch (err) {
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("skill-path")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("btn-skills-path")?.click();
    }
  });
  $("btn-skills-reauth")?.addEventListener("click", async () => {
    if (!skillsOn()) return;
    const el = $("skill-folder-status");
    try {
      const res = await skillFolderStatus({ request: true });
      if (!res?.granted) {
        const picked = await pickSkillFolder();
        state.skillFolder = { configured: true, granted: true, mode: "picker", name: picked.name, path: "", count: 0 };
      }
      clearSkillsCache();
      await hydrateSkillFolderStatus();
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("btn-skills-refresh")?.addEventListener("click", async () => {
    if (!skillsOn()) return;
    await ensureSkillsMeta({ force: true, timeoutMs: 15000, request: true });
  });
  $("btn-skills-clear")?.addEventListener("click", async () => {
    await clearSkillFolderHandle();
    if ($("skill-path")) $("skill-path").value = "";
    state.skillFolder = { configured: false, granted: false, name: "", path: "", mode: "", count: 0 };
    clearSkillsCache();
    paintSkillFolderStatus(state.skillFolder, "已清除（磁盘上的 skill 还在）");
    renderModelLine();
  });
  $("skills-enabled")?.addEventListener("change", (e) => {
    state.settings.skillsEnabled = e.target.checked;
    clearSkillsCache();
    if (!e.target.checked) hideSlashMenu();
    syncSkillFolderControls();
    paintSkillFolderStatus(state.skillFolder);
    renderModelLine();
  });
  $("daily-notes-folder")?.addEventListener("input", (event) => {
    state.settings.dailyNotesFolder = event.target.value;
  });
  on("btn-save", "click", async () => {
    const button = $("btn-save");
    button.disabled = true;
    try {
      if ($("daily-notes-folder")) {
        state.settings.dailyNotesFolder = $("daily-notes-folder").value.trim();
      }
      if ($("langfuse-enabled")) {
        if (!state.settings.langfuse) state.settings.langfuse = {};
        state.settings.langfuse.enabled = $("langfuse-enabled").checked;
        if ($("langfuse-url")) state.settings.langfuse.baseUrl = $("langfuse-url").value.trim();
        if ($("langfuse-pk")) state.settings.langfuse.publicKey = $("langfuse-pk").value.trim();
        if ($("langfuse-sk")) state.settings.langfuse.secretKey = $("langfuse-sk").value.trim();
        if ($("langfuse-env")) state.settings.langfuse.environment = $("langfuse-env").value.trim();
      }
      const pathErrors = await applyFolderPathsFromInputs();
      const customMultimodalDraft = state.customMultimodalDraft;
      const form = settingsFormPatch(state.settings, customMultimodalDraft);
      state.settings = await modifySettings((latest) => ({
        ...latest,
        ...form,
        langfuse: { ...latest.langfuse, ...form.langfuse },
        researchWindowEnabled: state.settings.researchWindowEnabled,
        researchWindowCleanup: state.settings.researchWindowCleanup,
      }));
      if (state.customMultimodalDraft === customMultimodalDraft) state.customMultimodalDraft = null;
      Object.assign(state.settings, state.customMultimodalDraft);
      applyUiFont(state.settings.uiFont);
      renderModelLine();
      renderShortcutList();
      if (pathErrors.length) {
        $("save-status").textContent = `设置已保存，路径未生效：${pathErrors.join(" ")}`;
        $("save-status").className = "status bad";
        return;
      }
      $("save-status").textContent = "已保存到本机";
      $("save-status").className = "status ok";
      settingsPage?.refreshSummary();
    } catch (error) {
      $("save-status").textContent = "保存失败，请重试：" + (error.message || String(error));
      $("save-status").className = "status bad";
    } finally { button.disabled = false; }
  });
  $("langfuse-enabled")?.addEventListener("change", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.enabled = e.target.checked;
  });
  $("langfuse-url")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.baseUrl = e.target.value.trim();
  });
  $("langfuse-pk")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.publicKey = e.target.value.trim();
  });
  $("langfuse-sk")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.secretKey = e.target.value.trim();
  });
  $("langfuse-env")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.environment = e.target.value.trim();
  });
  $("btn-langfuse-test")?.addEventListener("click", async () => {
    const status = $("langfuse-status");
    if (!status) return;
    status.textContent = "正在检查连接…";
    status.className = "status";
    const cfg = {
      baseUrl: $("langfuse-url")?.value?.trim() || state.settings?.langfuse?.baseUrl,
      publicKey: $("langfuse-pk")?.value?.trim() || state.settings?.langfuse?.publicKey,
      secretKey: $("langfuse-sk")?.value?.trim() || state.settings?.langfuse?.secretKey,
    };
    const res = await testLangfuseConnection(cfg);
    status.textContent = res.message;
    status.className = res.ok ? "status ok" : "status bad";
  });
  on("mm-same", "change", async (e) => {
    const same = e.target.checked;
    if (same) state.customMultimodalDraft = null;
    state.settings.multimodalSameAsText = same;
    if (!same && !state.settings.multimodalRef && !hasCustomMultimodal(state.settings.multimodal)) {
      const suggested = pickSuggestedMultimodalRef(state.settings.textProviders, state.settings.textRef);
      if (suggested) {
        state.settings.multimodalRef = suggested;
        const slot = multimodalSlotFromRef(state.settings.textProviders, suggested, state.settings.multimodal);
        if (slot) state.settings.multimodal = slot;
      }
    }
    renderModelLine();
    try {
      const saved = await modifySettings((latest) => ({
        ...latest,
        multimodalSameAsText: same,
        multimodalRef: !same && !latest.multimodalRef && !hasCustomMultimodal(latest.multimodal)
          ? pickSuggestedMultimodalRef(latest.textProviders, latest.textRef)
          : latest.multimodalRef,
      }));
      state.settings.multimodalSameAsText = saved.multimodalSameAsText;
      state.settings.multimodalRef = saved.multimodalRef;
      state.settings.multimodal = saved.multimodal;
      renderModelLine();
    } catch {
      /* keep local selection */
    }
  });
  on("answer-lang", "change", (e) => {
    state.settings.answerLanguage = e.target.value;
  });
  bindThemeEditor(state);
  on("ui-font", "change", (e) => {
    state.settings.uiFont = e.target.value;
    applyUiFont(state.settings.uiFont);
  });
  $("native-shell")?.addEventListener("change", (e) => {
    state.settings.nativeShell = e.target.checked;
    paintNativeHostStatus(state.nativeHost);
    renderModelLine();
  });
  $("cdp-input")?.addEventListener("change", (e) => {
    state.settings.cdpInput = e.target.checked;
  });
  on("btn-allow-current-site", "click", async (event) => {
    const button = event.currentTarget;
    const origin = button.dataset.origin;
    button.disabled = true;
    try {
      await allowCurrentSite(origin, state.windowId);
      flashStatus(`${origin} 已加入白名单`, true);
    } catch (error) {
      flashStatus(error.message, false);
    } finally {
      button.disabled = false;
    }
  });
  $("agent-bridge")?.addEventListener("change", (e) => {
    state.settings.agentBridgeEnabled = e.target.checked;
  });
  $("agent-inbox")?.addEventListener("change", (e) => {
    state.settings.agentInboxEnabled = e.target.checked;
  });
  $("hitl-mode")?.addEventListener("change", (e) => {
    state.settings.hitlMode = e.target.value;
    updateHitlBadge();
  });
  trustPanel.bind();
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes[APPROVAL_STORAGE_KEY]) trustPanel.render();
    if (area === "session" && changes[`pl.contextMenu.${state.windowId}`]?.newValue) consumePending().catch(() => {});
    if (area === "session" && changes[DELEGATE_STORAGE_KEY]) delegatePanel.render();
    if (area === "local" && changes[ACTIVITY_KEY]) paintInboxActivity();
    if (area === "local" && changes.settings?.newValue) {
      state.settings = { ...normalizeSettings(changes.settings.newValue), ...state.customMultimodalDraft };
      renderAllowCurrentSite($("btn-allow-current-site"), state.tab, state.settings);
      applyUiFont(state.settings.uiFont);
      applyUiTheme(state.settings.uiTheme, state.settings.uiThemeColors);
      renderModelLine();
      if (state.view === "settings") renderSettingsForm();
    }
  });
  trustPanel.render();
  delegatePanel.render();
  hubPanel.bind();
  $("hitl-badge")?.addEventListener("click", () => {
    state.sessionHitlOverride = false;
    state.settings.hitlMode = "balanced";
    modifySettings((latest) => ({ ...latest, hitlMode: "balanced" }))
      .then((saved) => {
        state.settings.hitlMode = saved.hitlMode;
      })
      .catch(() => {});
    updateHitlBadge();
    if ($("hitl-mode")) $("hitl-mode").value = "balanced";
  });
  $("btn-native-copy-id")?.addEventListener("click", async () => {
    try {
      await copyText(chrome.runtime.id);
      paintNativeHostStatus(state.nativeHost, "已复制扩展 ID");
    } catch (err) {
      paintNativeHostStatus(state.nativeHost, err.message || String(err));
    }
  });
  $("btn-native-copy-install")?.addEventListener("click", async () => {
    try {
      await copyText(nativeInstallCommand());
      paintNativeHostStatus(state.nativeHost, "已复制安装命令");
    } catch (err) {
      paintNativeHostStatus(state.nativeHost, err.message || String(err));
    }
  });
  $("btn-native-test")?.addEventListener("click", async () => {
    await refreshNativeHost();
  });
  $("btn-inbox-poll")?.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "pl.agentInbox.poll", interactive: true }).catch(() => {});
    await paintInboxActivity();
  });
  $("btn-inbox-clear")?.addEventListener("click", async () => {
    await clearActivity();
    await paintInboxActivity();
  });
  paintInboxActivity();
  bindExternalPromptBridge();
  bindMxApprovalPanel($("settings-group-mx-approval"));
  bindCrossBorderWorkerPanel($("block-cross-border-worker"));
  bindFlowReleasePanel($("block-flow-release"), {
    flowRelease,
    onCatalogRefresh: () => (typeof openCatalog?.refresh === "function" ? openCatalog.refresh() : flowRelease.fetchCatalog()),
    flowTasks: {
      status: () => chrome.runtime.sendMessage({ type: "pl.flowTasks.status" }),
      pollNow: () => chrome.runtime.sendMessage({ type: "pl.flowTasks.pollNow" }),
    },
  });
  createAgentGatewayPanel({
    root: $("view-settings"),
    copyText,
    hub: hubPanel,
    onGatewayChanged: (enabled) => {
      state.settings.agentGatewayEnabled = enabled;
    },
  });
  document.addEventListener("pointerdown", (e) => {
    if (!slash.open) return;
    const menu = $("slash-menu");
    const input = $("input");
    if (menu?.contains(e.target) || input?.contains(e.target)) return;
    hideSlashMenu();
  });
  on("btn-shot", "click", async () => {
    const shot = await captureTab();
    if (!shot) return;
    state.image = shot;
    renderAttach();
  });
  on("btn-clear-attach", "click", () => {
    state.image = null;
    renderAttach();
  });
  initFocusUi();
  chrome.tabs?.onActivated?.addListener(({ windowId }) => {
    if (state.surfaceMode === "tab") return;
    if (windowId === state.windowId) refreshTab();
  });
  chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {
    if (state.surfaceMode === "tab") {
      if (tabId === state.pinnedTabId && (info?.status === "complete" || info?.title || info?.url)) refreshTab();
      return;
    }
    if (tab?.windowId === state.windowId && tab.active && (info?.status === "complete" || info?.title || info?.url)) {
      refreshTab();
    }
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    if (tabId === state.pinnedTabId) clearPinnedTab().catch(() => {});
  });
  window.addEventListener("pagehide", () => {
    focusSidebar?.dispose?.();
    pagePicker?.dispose?.();
    state.surfaceCoordinator?.dispose?.();
    unsubscribeSurface?.();
    pacerBar?.dispose?.();
    persistAllSessions({ ifDirty: true });
    abortAllSessionsSideChats();
    state.recordAbort?.abort();
    state.workAbort?.abort();
  });
  initSideChat();
  } catch (err) {
    console.error("[pagelens] wire rest", err);
  }
}

function markWired() {
  document.documentElement.dataset.pagelensWired = "1";
  const line = $("model-line");
  if (line) line.dataset.pagelensBoot = "1";
}

setTimeout(() => {
  if (document.documentElement.dataset.pagelensWired) return;
  const line = $("model-line");
  if (!line || line.dataset.pagelensBoot) return;
  line.textContent = "侧栏脚本未启动。请在侧栏空白处右键→检查，看 [pagelens] 日志（不要看 chrome://extensions 的 Service Worker）。";
}, 3000);

async function readFlowReleaseStatus(flowRelease) {
  if (typeof flowRelease?.getStatus !== "function") return null;
  try {
    return await Promise.resolve(flowRelease.getStatus());
  } catch {
    return null;
  }
}

async function initMerchantProfile(uiProfile, flowRelease, { flowReleaseBaseUrl = "" } = {}) {
  if (!uiProfile?.isMerchant) return;
  const docEl = document.documentElement;
  docEl.dataset.uiProfile = "merchant";
  if (readMerchantSupportUnlocked()) docEl.dataset.merchantUnlocked = "1";
  const brandEl = document.querySelector(".brand-name");
  if (brandEl && uiProfile.brandName) brandEl.textContent = uiProfile.brandName;

  // 5-click on brand toggles engineer diagnostics view for remote support.
  const brandBox = document.querySelector(".brand");
  if (brandBox) {
    let clicks = 0;
    let timer = null;
    brandBox.addEventListener("click", (event) => {
      if (event.target?.closest?.("a")) return;
      clicks += 1;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { clicks = 0; }, 2500);
      if (clicks >= 5) {
        clicks = 0;
        const nextUnlocked = docEl.dataset.merchantUnlocked !== "1";
        if (nextUnlocked) docEl.dataset.merchantUnlocked = "1";
        else delete docEl.dataset.merchantUnlocked;
        writeMerchantSupportUnlocked(nextUnlocked);
        flashStatus(nextUnlocked ? "已开启工程师诊断视图（再点 5 次恢复精简版）" : "已恢复客户精简版界面", true);
      }
    });
  }

  const updateConnectionUi = async () => {
    try {
      const data = await chrome.storage.local.get(["pl.crossBorderWorker.connection", "pl.crossBorderWorker.status"]);
      const conn = data?.["pl.crossBorderWorker.connection"];
      const st = data?.["pl.crossBorderWorker.status"];
      const connected = Boolean(conn?.token && (st?.connected !== false));
      const flowReleaseStatus = await readFlowReleaseStatus(flowRelease);
      const workbenchHref = resolveMerchantWorkbenchUrl({
        profileWorkbenchUrl: uiProfile.workbenchUrl,
        workerWorkbenchUrl: conn?.workbenchUrl,
        gatewayBaseUrl: uiProfile.gatewayBaseUrl || (flowReleaseStatus?.baseUrl ?? flowReleaseBaseUrl) || flowRelease?.baseUrl || "",
      });
      const badge = $("merchant-conn-badge");
      if (badge) {
        badge.dataset.state = connected ? "online" : "offline";
        badge.textContent = connected ? "已连接工作台" : "待连接工作台";
        badge.href = workbenchHref;
      }
      const statusTitle = $("merchant-status-title");
      const statusDesc = $("merchant-status-desc");
      const openLink = $("merchant-open-workbench");
      if (statusTitle) statusTitle.textContent = connected ? "已连接跨境工作台" : "尚未连接跨境工作台";
      if (statusDesc) {
        statusDesc.textContent = connected
          ? "已自动完成账号配对，可直接新建对话或在跨境工作台发起任务。"
          : "打开并登录跨境工作台页面后会自动配对连接，无需任何手动配置。";
      }
      if (openLink) openLink.href = workbenchHref;
    } catch {
      // Ignore storage read errors in non-extension contexts
    }
  };

  await updateConnectionUi();
  if (chrome?.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes["pl.crossBorderWorker.connection"] || changes["pl.crossBorderWorker.status"]) {
        void updateConnectionUi();
      }
    });
  }
}

async function boot() {
  console.info("[pagelens] boot");
  try {
    let windowId = null;
    try {
      windowId = await resolveWindowId();
    } catch (err) {
      console.warn("[pagelens] resolveWindowId", err);
      windowId = await resolveWindowId().catch((retryErr) => {
        console.warn("[pagelens] resolveWindowId retry", retryErr);
        return null;
      });
    }
    try {
      initMarkdown(windowId);
    } catch (err) {
      console.warn("[pagelens] initMarkdown", err);
    }
    unsubscribeSurface = await initSurfaceMode();
    if (windowId != null) {
      try {
        bindWindowMail(windowId);
      } catch (err) {
        console.warn("[pagelens] bindWindowMail", err);
      }
    }
    let uiProfile = null;
    try {
      uiProfile = await loadUiProfile();
    } catch {
      uiProfile = null;
    }
    try {
      state.settings = (await applyOptionalLocalSettings()) || (await loadSettings());
      applyUiFont(state.settings.uiFont);
    } catch (err) {
      console.error("[pagelens] boot settings", err);
      state.settings = defaultSettings();
    }
    applyUiTheme(state.settings.uiTheme, state.settings.uiThemeColors);
    state.histSort = readHistorySortMode();
    const flowRelease = await createSidepanelFlowRelease();
    if (uiProfile?.isMerchant) {
      let workerBase = "";
      try {
        const stored = await chrome.storage.local.get("pl.crossBorderWorker.connection");
        workerBase = stored?.["pl.crossBorderWorker.connection"]?.base || "";
      } catch {
        // ignore
      }
      const initialFlowReleaseStatus = await readFlowReleaseStatus(flowRelease);
      const flowReleaseBaseUrl = initialFlowReleaseStatus?.baseUrl || flowRelease?.baseUrl || "";
      state.settings = applyMerchantDefaultModel(state.settings, {
        isModelReadyFn: isModelReady,
        resolveModelFn: resolveModel,
        gatewayBaseUrl: uiProfile.gatewayBaseUrl,
        workerBase,
        flowReleaseBaseUrl,
      });
      await initMerchantProfile(uiProfile, flowRelease, { flowReleaseBaseUrl });
    }
    wire(flowRelease);
    syncHistSortControls(state.histSort);
    markWired();
    renderComposerChip();
    syncComposerHints();
    renderModelLine();
    if (uiProfile?.isMerchant && document.documentElement.dataset.merchantUnlocked !== "1") {
      setModelLineMeta("工作台智能模型 · 已就绪");
    }
    updateHitlBadge();
    renderSkills();
    renderMessages();
    console.info("[pagelens] wired");
  } catch (err) {
    console.error("[pagelens] boot ui", err);
    try {
      bindComposer();
      markWired();
    } catch (bindErr) {
      console.error("[pagelens] bindComposer", bindErr);
    }
    setModelLineMeta("启动失败：" + (err?.message || err));
  }
  refreshLibraryStatus().catch((err) => console.warn("[pagelens] library", err));
  refreshNativeHost({ silent: true }).catch(() => {});
  hubPanel.refreshStatus().catch(() => {});
  try {
    let active = null;
    const handedId = state.surfaceMode === "tab" ? String(state.surfaceParams?.sessionId || "") : "";
    if (handedId) active = await loadSession(handedId);
    if (!active) active = await loadActiveSession(await resolveWindowId());
    debugLog("session.boot", {
      windowId: state.windowId,
      sessionId: active?.id || null,
      restored: Boolean(active?.messages?.length),
    });
    if (active && (active.messages?.length || (state.surfaceMode === "tab" && active.id))) {
      applySession(active);
      renderMessages();
    }
  } catch (err) {
    console.warn("[pagelens] session", err);
  }
  bindFocusHandoff();
  await queueFocusHandoff();
  if (state.windowId != null) {
    takeWindowHint(state.windowId)
      .then((hint) => { if (hint) flashStatus(hint, true); })
      .catch((err) => console.warn("[pagelens] window hint", err));
  }
  refreshTab().catch((err) => console.warn("[pagelens] tab", err));
  consumePending().catch(() => {});
  if (!isModelReady(resolveModel(state.settings, "text"))) {
    console.warn("[pagelens] boot no-model");
    try {
      renderSettingsForm();
    } catch (err) {
      console.warn("[pagelens] settings form", err);
    }
    setView("settings");
    return;
  }
  if (isResumableRun(state.run) && skillsOn() && lastUserAskedForSkill()) {
    resumeInterruptedRun().catch((err) => console.warn("[pagelens] resume", err));
  } else if (state.run) {
    state.run = null;
    persistSession();
  }
}

boot().catch((err) => {
  console.error("[pagelens] boot", err);
  try {
    bindComposer();
    markWired();
  } catch {
    /* ignore */
  }
  setModelLineMeta("启动失败：" + (err?.message || err));
});
