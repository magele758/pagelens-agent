import { getActiveRemoteCatalogSnapshot } from "../flows/catalog-gate.js";
import { countVisibleRemoteFlows, formatShellUpdateNotice } from "./workflow-catalog.js";

function text(node, value) {
  if (node) node.textContent = value;
}

function versionLabel(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  return /^v/i.test(value) ? value : `v${value}`;
}

export { formatShellUpdateNotice };

function renderTopbarUpdateIndicators(notice) {
  const flowBtn = document.getElementById("btn-ptc-flow");
  const settingsBtn = document.getElementById("btn-settings");
  const buttons = [
    [flowBtn, "工作流", notice ? `工作流（有新版插件 ${notice.latest || ""}）`.trim() : "工作流"],
    [settingsBtn, "设置", notice ? `设置（发现插件新版本 ${notice.latest || ""}）`.trim() : "设置"],
  ];
  for (const [button, fallback, tip] of buttons) {
    if (!button) continue;
    if (notice) {
      button.dataset.updateAvailable = "true";
      if (notice.required) button.dataset.updateRequired = "true";
      else delete button.dataset.updateRequired;
      button.setAttribute("data-tooltip", tip);
    } else {
      delete button.dataset.updateAvailable;
      delete button.dataset.updateRequired;
      button.setAttribute("data-tooltip", fallback);
    }
  }
}

function catalogMessage(result, currentVersion) {
  if (!result || result.mode === "local") return "当前为本地模式";
  if (result.message) return result.message;
  const count = countVisibleRemoteFlows(result);
  const notice = formatShellUpdateNotice(result.shellUpdate, result.shellVersion || currentVersion);
  if (notice) return `已同步 ai-agent-node · ${count} 个工作流 · ${notice.title}`;
  return `已同步 ai-agent-node · ${count} 个工作流（插件已是最新）`;
}

export function bindFlowReleasePanel(root, { flowRelease, onCatalogRefresh } = {}) {
  if (!root || !flowRelease) return;
  const version = root.querySelector("[data-flow-release=version]");
  const mode = root.querySelector("[data-flow-release=mode]");
  const base = root.querySelector("[data-flow-release=base]");
  const device = root.querySelector("[data-flow-release=device]");
  const count = root.querySelector("[data-flow-release=count]");
  const status = root.querySelector("[data-flow-release=status]");
  const localGuide = root.querySelector("[data-flow-release=local-guide]");
  const updateBox = root.querySelector("[data-flow-release=update]");
  const updateTitle = root.querySelector("[data-flow-release=update-title]");
  const updateNotes = root.querySelector("[data-flow-release=update-notes]");
  const updateLink = root.querySelector("[data-flow-release=update-link]");
  const button = root.querySelector("#btn-flow-release-sync");
  let busy = false;
  let knownVersion = "";

  function renderUpdateBox(shellUpdate, shellVersion) {
    const notice = formatShellUpdateNotice(shellUpdate, shellVersion || knownVersion);
    renderTopbarUpdateIndicators(notice);
    if (!updateBox) return;
    if (!notice) {
      updateBox.hidden = true;
      delete updateBox.dataset.required;
      if (updateLink) {
        updateLink.hidden = true;
        updateLink.removeAttribute("href");
      }
      return;
    }
    updateBox.hidden = false;
    if (notice.required) updateBox.dataset.required = "true";
    else delete updateBox.dataset.required;
    text(updateTitle, notice.title);
    if (updateNotes) {
      updateNotes.hidden = !notice.notes;
      updateNotes.textContent = notice.notes;
    }
    if (updateLink) {
      if (notice.downloadUrl) {
        updateLink.href = notice.downloadUrl;
        updateLink.hidden = false;
      } else {
        updateLink.hidden = true;
        updateLink.removeAttribute("href");
      }
    }
  }

  function showCatalog(result) {
    if (result?.shellVersion) {
      knownVersion = result.shellVersion;
      text(version, `当前插件 ${versionLabel(knownVersion)}`);
    }
    text(count, `已同步工作流：${countVisibleRemoteFlows(result)}`);
    text(status, catalogMessage(result, knownVersion));
    renderUpdateBox(result?.shellUpdate, result?.shellVersion || knownVersion);
  }

  async function showStatus() {
    const manifestVersion = typeof globalThis.chrome?.runtime?.getManifest === "function"
      ? String(globalThis.chrome.runtime.getManifest()?.version || "").trim()
      : "";
    if (typeof flowRelease.getStatus !== "function") {
      knownVersion = manifestVersion;
      text(version, knownVersion ? `当前插件 ${versionLabel(knownVersion)}` : "当前插件版本：—");
      text(mode, "本地模式");
      if (localGuide) localGuide.hidden = false;
      return;
    }
    const current = await flowRelease.getStatus();
    knownVersion = current.shellVersion || manifestVersion;
    text(version, knownVersion ? `当前插件 ${versionLabel(knownVersion)}` : "当前插件版本：—");
    text(mode, current.enabled ? "远程受控" : "本地模式");
    text(base, `网关地址：${current.baseUrl || "—"}`);
    text(device, `设备 ID：${current.deviceId || "—"}`);
    if (localGuide) localGuide.hidden = Boolean(current.enabled);
    const snapshot = getActiveRemoteCatalogSnapshot();
    if (snapshot?.mode === "remote") showCatalog(snapshot);
    else {
      text(count, "已同步工作流：0");
      renderUpdateBox(null, knownVersion);
    }
  }

  document.addEventListener("pagelens-flow-catalog", event => {
    if (event.detail) showCatalog(event.detail);
  });
  button?.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    text(status, "正在检查新版本并同步工作流…");
    try {
      const result = await onCatalogRefresh?.();
      if (result) showCatalog(result);
      await showStatus();
    } catch (error) {
      text(status, error?.message || "同步失败");
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  });
  void showStatus().catch(() => text(status, "暂时无法读取远程工作流状态。"));
}
