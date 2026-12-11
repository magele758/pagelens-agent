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

function formatAccountScope(identity) {
  if (!identity || typeof identity !== "object") return "";
  const scope = String(identity.scope || "").trim();
  if (scope) return scope;
  const tenantId = String(identity.tenantId || "").trim();
  const userId = String(identity.userId || "").trim();
  if (tenantId && userId) return `${tenantId}:${userId}`;
  return userId || tenantId;
}

function catalogMessage(result, currentVersion, { unlocked = false } = {}) {
  if (result?.code === "auth_required") {
    const message = String(result.message || "").trim();
    if (message.includes("打开管理台")) return message;
    return "未登录公司网关。请先点「打开管理台 / 登录」完成登录，再点「检查更新并同步」。";
  }
  if (result?.code === "permission_required") {
    return result.message || "尚未授权访问公司网关，请点击「授权并连接」完成 Chrome 域权限授权。";
  }
  if (!result || result.mode === "local") {
    return unlocked
      ? "尚未连接公司网关（本地调试模式，可直接运行 extension/ 本地工作流）。调通后填写地址点「授权并连接」切回远程验证。"
      : "当前为本地模式";
  }
  if (result.ok === false && result.message) return result.message;
  if (result.message && result.ok !== true) return result.message;
  const count = countVisibleRemoteFlows(result);
  const notice = formatShellUpdateNotice(result.shellUpdate, result.shellVersion || currentVersion);
  if (notice) return `已同步 ai-agent-node · ${count} 个工作流 · ${notice.title}`;
  if (count === 0 && result.ok === true) {
    const scope = formatAccountScope(result.identity);
    return scope
      ? `已同步 ai-agent-node · 0 个工作流（当前账号 ${scope} 尚未开通工作流，请到管理台「账号授权与白名单」授权）`
      : "已同步 ai-agent-node · 0 个工作流（当前账号尚未开通工作流，请到管理台「账号授权与白名单」授权）";
  }
  return `已同步 ai-agent-node · ${count} 个工作流（插件已是最新）`;
}

function draftOpsUrl(raw) {
  const value = String(raw || "").trim().replace(/\/+$/, "");
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${value}/ai-agent-web/ops`;
  } catch {
    return "";
  }
}

function keyLabel(current) {
  const ids = Array.isArray(current?.trustedKeyIds)
    ? current.trustedKeyIds.map(id => String(id || "").trim()).filter(Boolean)
    : [];
  return ids.length ? `已信任公钥：${ids.join("、")}` : "连接后自动拉取签名公钥";
}

const POLLER_STATE_LABELS = {
  idle: "空闲",
  disabled: "未开启",
  backoff: "退避等待",
  auth_required: "需要登录",
  running: "执行中",
};

function formatWhen(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "—";
  try {
    return new Date(value).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return new Date(value).toISOString();
  }
}

function formatPollerStatus(status) {
  if (!status || typeof status !== "object" || !status.state) return "轮询状态暂不可用";
  const state = POLLER_STATE_LABELS[status.state] || String(status.state);
  const vendor = String(status.browserVendor || "").trim() || "—";
  const next = formatWhen(status.nextPollAt);
  const task = status.lastTask && typeof status.lastTask === "object" ? status.lastTask : null;
  const last = task?.flowId
    ? `${task.flowId}${task.status ? `/${task.status}` : ""}`
    : "—";
  return `轮询 ${state} · 浏览器 ${vendor} · 下次 ${next} · 最近任务 ${last}`;
}

export function bindFlowReleasePanel(root, { flowRelease, onCatalogRefresh, flowTasks } = {}) {
  if (!root || !flowRelease) return;
  const version = root.querySelector("[data-flow-release=version]");
  const mode = root.querySelector("[data-flow-release=mode]");
  const base = root.querySelector("[data-flow-release=base]");
  const device = root.querySelector("[data-flow-release=device]");
  const account = root.querySelector("[data-flow-release=account]");
  const count = root.querySelector("[data-flow-release=count]");
  const status = root.querySelector("[data-flow-release=status]");
  const localGuide = root.querySelector("[data-flow-release=local-guide]");
  const updateBox = root.querySelector("[data-flow-release=update]");
  const updateTitle = root.querySelector("[data-flow-release=update-title]");
  const updateNotes = root.querySelector("[data-flow-release=update-notes]");
  const updateLink = root.querySelector("[data-flow-release=update-link]");
  const button = root.querySelector("#btn-flow-release-sync");
  const opsLink = root.querySelector("#flow-release-ops-link");
  const devForm = root.querySelector("#flow-release-dev-form");
  const baseInput = root.querySelector("#flow-release-base-url");
  const connectButton = root.querySelector("#btn-flow-release-connect");
  const disconnectButton = root.querySelector("#btn-flow-release-disconnect");
  const keys = root.querySelector("[data-flow-release=keys]");
  const deviceNameInput = root.querySelector("#flow-release-device-name");
  const accountSlotInput = root.querySelector("#flow-release-account-slot");
  const saveDeviceButton = root.querySelector("#btn-flow-release-save-device");
  const pollingInput = root.querySelector("#flow-release-task-polling");
  const pollerLine = root.querySelector("[data-flow-release=poller]");
  const pollNowButton = root.querySelector("#btn-flow-release-poll-now");
  let busy = false;
  let knownVersion = "";
  let unlocked = false;
  let savedBase = "";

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
        updateLink.removeAttribute("title");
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
      if (notice.zipSha256) updateNotes.title = notice.zipSha256;
      else updateNotes.removeAttribute("title");
    }
    if (updateLink) {
      if (notice.downloadUrl) {
        updateLink.href = notice.downloadUrl;
        updateLink.hidden = false;
        if (notice.zipSha256) updateLink.title = notice.zipSha256;
        else updateLink.removeAttribute("title");
      } else {
        updateLink.hidden = true;
        updateLink.removeAttribute("href");
        updateLink.removeAttribute("title");
      }
    }
  }

  function setStatus(message, tone = "") {
    text(status, message);
    if (!status) return;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  }

  function renderAccount(identity) {
    if (!account) return;
    const scope = formatAccountScope(identity);
    if (scope) {
      account.hidden = false;
      text(account, `当前账号：${scope}`);
    } else {
      account.hidden = true;
      text(account, "当前账号：—");
    }
  }

  function showCatalog(result) {
    if (result?.shellVersion) {
      knownVersion = result.shellVersion;
      text(version, `当前插件 ${versionLabel(knownVersion)}`);
    }
    if (result?.mode === "local" || result?.code === "auth_required") renderAccount(null);
    else if (result?.identity) renderAccount(result.identity);
    text(count, `已同步工作流：${countVisibleRemoteFlows(result)}`);
    const alert = result?.code === "auth_required" || result?.code === "permission_required" || result?.ok === false;
    setStatus(catalogMessage(result, knownVersion, { unlocked }), alert ? "alert" : "");
    if (opsLink && result?.code === "auth_required") opsLink.hidden = !opsLink.getAttribute("href");
    renderUpdateBox(result?.shellUpdate, result?.shellVersion || knownVersion);
  }

  function renderDeviceIdentity(current) {
    if (deviceNameInput && document.activeElement !== deviceNameInput) {
      deviceNameInput.value = current?.deviceName || "";
    }
    if (accountSlotInput && document.activeElement !== accountSlotInput) {
      accountSlotInput.value = current?.accountSlot || "";
    }
    if (pollingInput && document.activeElement !== pollingInput) {
      pollingInput.checked = current?.taskPollingEnabled === true;
    }
  }

  async function sendFlowTask(type) {
    try {
      if (type === "pl.flowTasks.pollNow" && typeof flowTasks?.pollNow === "function") return await flowTasks.pollNow();
      if (type === "pl.flowTasks.status" && typeof flowTasks?.status === "function") return await flowTasks.status();
      const send = globalThis.chrome?.runtime?.sendMessage;
      if (typeof send !== "function") return null;
      return await send({ type });
    } catch {
      return null;
    }
  }

  async function refreshPoller() {
    text(pollerLine, formatPollerStatus(await sendFlowTask("pl.flowTasks.status")));
  }

  function renderConnection(current) {
    const enabled = Boolean(current?.enabled);
    unlocked = current?.lockedByPackagedDefaults !== true;
    knownVersion = current?.shellVersion || knownVersion;
    renderDeviceIdentity(current);
    text(version, knownVersion ? `当前插件 ${versionLabel(knownVersion)}` : "当前插件版本：—");
    text(mode, enabled ? "远程受控" : (unlocked ? "待连接网关" : "本地模式"));
    text(base, `网关地址：${current?.baseUrl || "—"}`);
    text(device, `设备 ID：${current?.deviceId || "—"}`);
    renderAccount(enabled ? current?.identity : null);
    text(keys, keyLabel(current));
    if (localGuide) localGuide.hidden = enabled || unlocked;
    if (devForm) devForm.hidden = !unlocked;
    if (disconnectButton) disconnectButton.hidden = !unlocked || !enabled;
    if (baseInput && document.activeElement !== baseInput) {
      const next = current?.baseUrl || "";
      if (baseInput.value === savedBase || baseInput.value === "") baseInput.value = next;
      savedBase = next;
    } else {
      savedBase = current?.baseUrl || "";
    }
    const opsUrl = String(current?.opsUrl || "").trim() || draftOpsUrl(baseInput?.value);
    if (opsLink) {
      if (opsUrl) {
        opsLink.href = opsUrl;
        opsLink.hidden = false;
      } else {
        opsLink.hidden = true;
        opsLink.removeAttribute("href");
      }
    }
  }

  async function showStatus({ keepStatus = false } = {}) {
    const manifestVersion = typeof globalThis.chrome?.runtime?.getManifest === "function"
      ? String(globalThis.chrome.runtime.getManifest()?.version || "").trim()
      : "";
    if (typeof flowRelease.getStatus !== "function") {
      knownVersion = manifestVersion;
      text(version, knownVersion ? `当前插件 ${versionLabel(knownVersion)}` : "当前插件版本：—");
      text(mode, "待连接网关");
      if (localGuide) localGuide.hidden = typeof flowRelease.connectGateway === "function";
      if (devForm) devForm.hidden = typeof flowRelease.connectGateway !== "function";
      await refreshPoller();
      return;
    }
    const current = await flowRelease.getStatus();
    renderConnection({ ...current, shellVersion: current?.shellVersion || manifestVersion });
    await refreshPoller();
    const snapshot = getActiveRemoteCatalogSnapshot();
    if (snapshot?.mode === "remote") {
      if (keepStatus) {
        text(count, `已同步工作流：${countVisibleRemoteFlows(snapshot)}`);
        renderUpdateBox(snapshot.shellUpdate, snapshot.shellVersion || knownVersion);
      } else showCatalog(snapshot);
    } else {
      text(count, "已同步工作流：0");
      renderUpdateBox(null, knownVersion);
      if (!keepStatus && !current?.enabled && status && !status.textContent) {
        setStatus(catalogMessage({ mode: "local" }, knownVersion, { unlocked }));
      }
    }
  }

  async function refreshAfterChange(fallback) {
    await showStatus({ keepStatus: true });
    const catalog = await onCatalogRefresh?.();
    if (catalog) showCatalog(catalog);
    else if (fallback) setStatus(fallback);
  }

  document.addEventListener("pagelens-flow-catalog", event => {
    if (event.detail) showCatalog(event.detail);
  });
  button?.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    setStatus("正在检查新版本并同步工作流…");
    try {
      const result = await onCatalogRefresh?.();
      if (result) showCatalog(result);
      await showStatus();
    } catch (error) {
      const auth = error?.code === "auth_required";
      setStatus(auth
        ? "未登录公司网关。请先点「打开管理台 / 登录」完成登录，再点「检查更新并同步」。"
        : (error?.message || "同步失败"), "alert");
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  });
  devForm?.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    if (typeof flowRelease.connectGateway !== "function") {
      setStatus("公司网关连接尚未就绪，请稍后重试。", "alert");
      return;
    }
    busy = true;
    if (connectButton) connectButton.disabled = true;
    setStatus("正在授权并连接公司网关…");
    try {
      const result = await flowRelease.connectGateway({ baseUrl: baseInput?.value || "" });
      if (!result?.ok) {
        const auth = result?.code === "auth_required";
        setStatus(auth && result.message && !String(result.message).includes("打开管理台")
          ? `${result.message}请先点「打开管理台 / 登录」完成登录，再点「授权并连接」。`
          : (result?.message || "连接失败"), "alert");
        await showStatus({ keepStatus: true });
        return;
      }
      if (result.status) renderConnection(result.status);
      await refreshAfterChange("已连接公司网关，正在同步工作流…");
    } catch (error) {
      setStatus(error?.message || "连接失败", "alert");
    } finally {
      busy = false;
      if (connectButton) connectButton.disabled = false;
    }
  });
  saveDeviceButton?.addEventListener("click", async () => {
    if (saveDeviceButton.disabled) return;
    if (typeof flowRelease.saveConfig !== "function") {
      setStatus("设备标识保存尚未就绪，请稍后重试。", "alert");
      return;
    }
    saveDeviceButton.disabled = true;
    setStatus("正在保存设备标识…");
    try {
      await flowRelease.saveConfig({
        deviceName: deviceNameInput?.value || "",
        accountSlot: String(accountSlotInput?.value || "").trim(),
        taskPollingEnabled: pollingInput?.checked === true,
      });
      setStatus("已保存设备标识。");
      await showStatus({ keepStatus: true });
    } catch (error) {
      setStatus(error?.message || "保存设备标识失败", "alert");
    } finally {
      saveDeviceButton.disabled = false;
    }
  });
  pollingInput?.addEventListener("change", async () => {
    if (typeof flowRelease.saveConfig !== "function") return;
    try {
      await flowRelease.saveConfig({ taskPollingEnabled: pollingInput.checked === true });
      await refreshPoller();
    } catch (error) {
      setStatus(error?.message || "无法更新任务轮询开关", "alert");
    }
  });
  pollNowButton?.addEventListener("click", async () => {
    if (pollNowButton.disabled) return;
    pollNowButton.disabled = true;
    text(pollerLine, "正在检查远程任务…");
    try {
      await sendFlowTask("pl.flowTasks.pollNow");
      await refreshPoller();
    } finally {
      pollNowButton.disabled = false;
    }
  });
  disconnectButton?.addEventListener("click", async () => {
    if (busy) return;
    if (typeof flowRelease.disconnectGateway !== "function") {
      setStatus("公司网关连接尚未就绪，请稍后重试。", "alert");
      return;
    }
    busy = true;
    disconnectButton.disabled = true;
    setStatus("正在断开公司网关…");
    try {
      const result = await flowRelease.disconnectGateway();
      if (!result?.ok) {
        setStatus(result?.message || "断开失败", "alert");
        await showStatus({ keepStatus: true });
        return;
      }
      if (result.status) renderConnection(result.status);
      await refreshAfterChange();
    } catch (error) {
      setStatus(error?.message || "断开失败", "alert");
    } finally {
      busy = false;
      disconnectButton.disabled = false;
    }
  });
  void showStatus().catch(() => setStatus("暂时无法读取远程工作流状态。", "alert"));
}
