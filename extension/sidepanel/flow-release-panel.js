import { getActiveRemoteCatalogSnapshot } from "../flows/catalog-gate.js";
import { countVisibleRemoteFlows } from "./workflow-catalog.js";

function text(node, value) {
  if (node) node.textContent = value;
}

function catalogMessage(result) {
  if (!result || result.mode === "local") return "当前为本地模式";
  if (result.message) return result.message;
  return `已同步 ai-agent-node · ${countVisibleRemoteFlows(result)} 个工作流`;
}

export function bindFlowReleasePanel(root, { flowRelease, onCatalogRefresh } = {}) {
  if (!root || !flowRelease) return;
  const mode = root.querySelector("[data-flow-release=mode]");
  const base = root.querySelector("[data-flow-release=base]");
  const device = root.querySelector("[data-flow-release=device]");
  const count = root.querySelector("[data-flow-release=count]");
  const status = root.querySelector("[data-flow-release=status]");
  const button = root.querySelector("#btn-flow-release-sync");
  let busy = false;

  function showCatalog(result) {
    text(count, `已同步工作流：${countVisibleRemoteFlows(result)}`);
    text(status, catalogMessage(result));
  }

  async function showStatus() {
    if (typeof flowRelease.getStatus !== "function") {
      text(mode, "本地模式");
      return;
    }
    const current = await flowRelease.getStatus();
    text(mode, current.enabled ? "远程受控" : "本地模式");
    text(base, `网关地址：${current.baseUrl || "—"}`);
    text(device, `设备 ID：${current.deviceId || "—"}`);
    const snapshot = getActiveRemoteCatalogSnapshot();
    if (snapshot?.mode === "remote") showCatalog(snapshot);
    else text(count, "已同步工作流：0");
  }

  document.addEventListener("pagelens-flow-catalog", event => {
    if (event.detail) showCatalog(event.detail);
  });
  button?.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    text(status, "正在同步…");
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
