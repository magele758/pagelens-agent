import { resolveWindowId } from "./session.js";
import { checkSmartRecall } from "./clippings-ui.js";
import { $ } from "./dom.js";
import { renderContext } from "./media-chrome.js";
import { renderSkills } from "./messages.js";
import { state } from "./state.js";
import { restrictedUrl } from "../lib/chrome.js";
import { requestTabHostAccess } from "../lib/optional-permissions.js";
import { loadTabPack } from "../lib/page-pack.js";
import { renderWorkflowShortcuts } from "./workflow-shortcuts.js";

async function pickTargetTab() {
  if (state.surfaceMode === "tab") {
    const pinnedTabId = state.pinnedTabId;
    const revision = state.pageRevision;
    if (Number.isInteger(pinnedTabId)) {
      const pinned = await chrome.tabs.get(pinnedTabId).catch(() => null);
      if (state.pinnedTabId !== pinnedTabId) return null;
      if (pinned && !restrictedUrl(pinned.url)) return pinned;
      if (revision === state.pageRevision) {
        state.pinnedTabId = null;
        state.share = false;
      }
      return null;
    }
    if (!state.share) return null;
    const windowId = await resolveWindowId();
    const tabs = await chrome.tabs.query({ windowId });
    if (!state.share || state.pinnedTabId !== pinnedTabId) return null;
    return tabs.find((tab) => tab.id !== state.surfaceTabId && !restrictedUrl(tab.url)) || null;
  }
  const windowId = await resolveWindowId();
  const [active] = await chrome.tabs.query({ active: true, windowId });
  return active?.windowId === windowId ? active : null;
}

async function refreshTab({ interactive = false } = {}) {
  const focusRevision = state.surfaceMode === "tab" ? ++state.pageRevision : null;
  const tab = await pickTargetTab();
  if (focusRevision !== null && focusRevision !== state.pageRevision) return;
  if (state.surfaceMode !== "tab" && !state.share && state.dismissedPage && tab && (tab.id !== state.dismissedPage.id || tab.url !== state.dismissedPage.url)) {
    state.share = true;
    state.dismissedPage = null;
  }
  const prevId = state.tab?.id;
  const prevUrl = state.tab?.url;
  const changed = tab?.id !== prevId || tab?.url !== prevUrl;

  const revision = focusRevision ?? ++state.pageRevision;
  state.tab = tab || null;
  renderWorkflowShortcuts(state.tab);

  if (!state.share || !tab || restrictedUrl(tab.url)) {
    state.pack = null;
    $("recall-banner")?.classList.add("hidden");
    renderContext();
    renderSkills();
    if (interactive && state.share && tab?.id && !tab.url) {
      const guidance = await requestTabHostAccess(tab.id);
      const shortcutStatus = $("workflow-shortcut-status");
      if (shortcutStatus && !shortcutStatus.textContent && guidance) shortcutStatus.textContent = guidance;
    }
    return;
  }

  if (changed) {
    state.pack = {
      title: tab.title || "",
      url: tab.url || "",
      text: "",
      quotes: [],
      video: null,
      loading: true,
      tab,
    };
    renderContext();
  }

  try {
    const result = await loadTabPack(tab.id, { interactive });
    if (revision !== state.pageRevision) return;
    if (tab?.id !== state.tab?.id || tab?.url !== state.tab?.url) return;
    state.pack = result || {
      title: tab.title,
      url: tab.url,
      text: "",
      quotes: [],
      video: null,
    };
  } catch {
    if (revision !== state.pageRevision) return;
    if (tab?.id !== state.tab?.id || tab?.url !== state.tab?.url) return;
    state.pack = {
      title: tab.title,
      url: tab.url,
      text: "",
      quotes: [],
      video: null,
    };
  }
  renderContext();
  renderSkills();
  if (tab?.url) {
    await refreshPageRecall(tab.url);
  } else {
    $("recall-banner")?.classList.add("hidden");
  }
}

async function refreshPageRecall(url) {
  await checkSmartRecall(url).catch(() => {});
  if (state.surfaceMode === "tab" && !state.share) $("recall-banner")?.classList.add("hidden");
}

async function bindPinnedTab(tabId) {
  state.pinnedTabId = Number(tabId);
  state.share = true;
  state.dismissedPage = null;
  await refreshTab();
}

async function clearPinnedTab() {
  state.pageRevision++;
  state.pinnedTabId = null;
  state.share = false;
  state.dismissedPage = null;
  state.tab = null;
  state.pack = null;
  renderWorkflowShortcuts(null);
  $("recall-banner")?.classList.add("hidden");
  renderContext();
  renderSkills();
}

function snapshotTab(tab) {
  if (!tab) return null;
  return { id: tab.id, url: tab.url, title: tab.title, favIconUrl: tab.favIconUrl, windowId: tab.windowId };
}

export {
  pickTargetTab,
  refreshTab,
  bindPinnedTab,
  clearPinnedTab,
  snapshotTab,
};
