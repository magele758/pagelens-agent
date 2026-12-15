import { workflowPlatforms } from "../flows/catalog.js";
import {
  CATALOG_GATE_MESSAGES,
  getActiveRemoteCatalogSnapshot,
  remoteLaunchDenial,
  resolveCatalogPlatforms,
} from "../flows/catalog-gate.js";
import { dailySourceForUrl } from "../flows/daily-operations/catalog.js";
import { $ } from "./dom.js";

const PLATFORM_PREFERENCE = "pagelens.workflowPlatformId";

const DIRECT_HANDLERS = Object.freeze({
  "product-listing": "openProductListing",
  "shein-product-listing": "openSheinListing",
  "temu-product-listing": "openTemuListing",
  "temu-pod": "openTemuPod",
  "temu-hosted": "openTemuHosted",
  "product-capture": "openProductCapture",
  "tiktok-mx-draft": "openTiktokDraft",
  "xhs-lead-discovery": "openXiaohongshuLeadDiscovery",
  "web-page-collector": "openWebPageCollector",
});

const SHOPEE_MARKETING_IDS = new Set([
  "campaign-data",
  "campaign-draft",
  "voucher-data",
  "voucher-draft",
]);

const TEMU_OPERATION_IDS = new Set([
  "temu-product-data",
  "temu-campaign-data",
  "temu-campaign-draft",
  "temu-marketing-data",
  "temu-order-data",
  "temu-finance-data",
]);

const TIKTOK_OPERATION_IDS = new Set([
  "tiktok-product-data",
  "tiktok-campaign-data",
  "tiktok-marketing-data",
  "tiktok-order-data",
  "tiktok-finance-data",
]);

function visiblePlatforms() {
  return resolveCatalogPlatforms(workflowPlatforms, getActiveRemoteCatalogSnapshot());
}

function remoteFlowId(flow) {
  return String(flow?.flowId ?? flow?.flow_id ?? flow?.id ?? "").trim();
}

function versionLabel(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  return /^v/i.test(value) ? value : `v${value}`;
}

function safeDownloadHref(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function shellZipSha256(raw) {
  const hex = String(raw || "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
}

export function formatShellUpdateNotice(shellUpdate, currentVersion = "") {
  if (!shellUpdate || typeof shellUpdate !== "object") return null;
  const required = shellUpdate.required === true || shellUpdate.forceUpgrade === true;
  const hasUpdate = shellUpdate.hasUpdate === true || required;
  if (!hasUpdate) return null;
  const latest = versionLabel(shellUpdate.latestVersion || shellUpdate.latest);
  const current = versionLabel(currentVersion);
  const title = required
    ? (latest
        ? `需升级插件壳到 ${latest}${current ? `（当前 ${current}）` : ""}`
        : `插件壳版本过旧${current ? `（当前 ${current}）` : ""}，请升级新版 ZIP`)
    : (latest
        ? `发现插件新版本 ${latest}${current ? `（当前 ${current}）` : ""}`
        : "发现插件新版本");
  const changelog = String(shellUpdate.changelog || "").trim();
  const zipSha256 = shellZipSha256(shellUpdate.zipSha256 || shellUpdate.zip_sha256);
  const notes = `${changelog || (required
    ? "当前插件版本低于服务端最低要求，升级新版 ZIP 包后即可恢复使用工作流。"
    : "建议下载最新企业版 ZIP 包升级插件壳，工作流目录与规则已支持在线同步。")}${
    zipSha256 ? ` · ZIP SHA-256: ${zipSha256.slice(0, 12)}…` : ""
  }`;
  return {
    required,
    latest,
    title,
    notes,
    zipSha256,
    downloadUrl: safeDownloadHref(shellUpdate.downloadUrl || shellUpdate.download_url),
  };
}

export function countVisibleRemoteFlows(snapshot = getActiveRemoteCatalogSnapshot()) {
  if (!snapshot || snapshot.mode !== "remote") return 0;
  const ids = new Set();
  for (const platform of resolveCatalogPlatforms(workflowPlatforms, snapshot)) {
    for (const feature of platform.features || []) ids.add(feature.id);
  }
  for (const flow of Array.isArray(snapshot.flows) ? snapshot.flows : []) {
    if (remoteFlowId(flow) !== "daily-operations") continue;
    const decision = String(flow.decision || "");
    if (decision === "allow" || decision === "deny_shell_too_old") ids.add("daily-operations");
  }
  return ids.size;
}

function catalogStatusText() {
  const snapshot = getActiveRemoteCatalogSnapshot();
  if (!snapshot || snapshot.mode !== "remote") return "";
  if (snapshot.code === "auth_required") {
    const message = String(snapshot.message || "").trim();
    if (message.includes("打开管理台")) return message;
    return "未登录公司网关。请先在设置中点「打开管理台 / 登录」，登录后再点「同步最新」。";
  }
  if (snapshot.code === "permission_required") {
    return snapshot.message || "尚未授权访问公司网关，请在设置里点击「授权并连接」。";
  }
  if (snapshot.message) return snapshot.message;
  return `已同步 ai-agent-node · ${countVisibleRemoteFlows(snapshot)} 个工作流`;
}

function paintCatalogStatus(status = $("workflow-catalog-status")) {
  if (!status) return;
  const snapshot = getActiveRemoteCatalogSnapshot();
  const alert = snapshot?.code === "auth_required" || snapshot?.code === "permission_required";
  status.textContent = catalogStatusText();
  if (alert) status.dataset.tone = "alert";
  else delete status.dataset.tone;
}

function appendRemoteBadges(button, feature) {
  const version = String(feature?._remoteDecision?.version || "").trim();
  const upgrade = Boolean(feature?.upgradeRequired || feature?._remoteDecision?.upgradeRequired);
  if (!version && !upgrade) return;
  const badges = document.createElement("span");
  badges.className = "workflow-feature-badges";
  if (version) {
    const badge = document.createElement("span");
    badge.className = "workflow-feature-version";
    badge.textContent = /^v/i.test(version) ? version : `v${version}`;
    badges.append(badge);
  }
  if (upgrade) {
    const tag = document.createElement("span");
    tag.className = "workflow-feature-upgrade";
    tag.textContent = "需升级壳";
    badges.append(tag);
  }
  button.append(badges);
}

const bundledWebCollectorOpeners = new WeakMap();

async function openBundledWebPageCollector() {
  const root = globalThis.document;
  if (!root?.body) throw new Error(CATALOG_GATE_MESSAGES.unopenable);
  let opener = bundledWebCollectorOpeners.get(root);
  if (!opener) {
    const { bindWebPageCollector } = await import("../flows/web-collector/panel.js");
    opener = bindWebPageCollector({
      onBack: () => root.getElementById("btn-ptc-flow")?.click(),
    });
    bundledWebCollectorOpeners.set(root, opener);
  }
  return opener();
}

export async function launchWorkflowFeature(feature, platform, handlers) {
  if (feature?.upgradeRequired || feature?._remoteDecision?.upgradeRequired) {
    throw new Error(CATALOG_GATE_MESSAGES.upgradeShell);
  }
  const id = feature?.id;
  const denial = remoteLaunchDenial(id);
  if (denial) throw new Error(denial);
  if (id === "daily-operations") return handlers.openDailyOperations(dailySourceForUrl(feature.pageUrl));
  let opened;
  if (Object.hasOwn(DIRECT_HANDLERS, id)) {
    const handler = handlers?.[DIRECT_HANDLERS[id]];
    if (typeof handler === "function") opened = await handler(feature, platform);
    else if (id === "web-page-collector") opened = await openBundledWebPageCollector();
  } else if (SHOPEE_MARKETING_IDS.has(id)) {
    const handler = handlers?.openMarketing;
    opened = typeof handler === "function" ? await handler({ mode: id, force: true }) : undefined;
  } else if (TEMU_OPERATION_IDS.has(id)) {
    const handler = handlers?.openTemuOperations;
    opened = typeof handler === "function" ? await handler({ mode: id }) : undefined;
  } else if (TIKTOK_OPERATION_IDS.has(id)) {
    const handler = handlers?.openTiktokOperations;
    opened = typeof handler === "function" ? await handler({ mode: id }) : undefined;
  } else {
    throw new Error(CATALOG_GATE_MESSAGES.unopenable);
  }
  if (!opened) throw new Error(CATALOG_GATE_MESSAGES.unopenable);
}

export function bindWorkflowCatalog(handlers) {
  const entry = $("btn-ptc-flow");
  const dialog = $("workflow-catalog-dialog");
  const platform = $("workflow-platform");
  const list = $("workflow-feature-list");
  const empty = $("workflow-feature-empty");
  const close = $("workflow-catalog-close");
  const syncButton = $("workflow-catalog-sync");
  const library = $("workflow-catalog-library");
  const daily = $("workflow-catalog-daily");
  const status = $("workflow-catalog-status");
  const updateBanner = $("workflow-shell-update");
  const updateTitle = $("workflow-shell-update-title");
  const updateNotes = $("workflow-shell-update-notes");
  const updateLink = $("workflow-shell-update-link");
  const buttons = new Map();
  let current = null;
  let chipSignature = null;
  let opening = false;
  let syncing = false;
  daily?.addEventListener("click", () => {
    dialog.close();
    void handlers.openDailyOperations();
  });

  function renderRemoteHeader() {
    const snapshot = getActiveRemoteCatalogSnapshot();
    const isRemote = snapshot?.mode === "remote";
    if (syncButton) syncButton.hidden = !isRemote || typeof handlers?.onSyncCatalog !== "function";
    if (!updateBanner) return;
    const notice = isRemote ? formatShellUpdateNotice(snapshot?.shellUpdate, snapshot?.shellVersion) : null;
    if (!notice) {
      updateBanner.hidden = true;
      delete updateBanner.dataset.required;
      if (updateLink) {
        updateLink.hidden = true;
        updateLink.removeAttribute("href");
        updateLink.removeAttribute("title");
      }
      if (updateNotes) updateNotes.removeAttribute("title");
      return;
    }
    updateBanner.hidden = false;
    if (notice.required) updateBanner.dataset.required = "true";
    else delete updateBanner.dataset.required;
    if (updateTitle) updateTitle.textContent = notice.title;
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

  function renderFeatures() {
    const features = current?.features || [];
    list.replaceChildren(...features.map(feature => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "workflow-feature";
      button.dataset.workflow = feature.id;
      if (feature.upgradeRequired) {
        button.setAttribute("aria-disabled", "true");
        button.dataset.upgradeRequired = "true";
        button.title = CATALOG_GATE_MESSAGES.upgradeShell;
      }
      const name = document.createElement("strong");
      name.id = `workflow-name-${current.id}-${feature.id}`;
      name.textContent = feature.name;
      const description = document.createElement("span");
      description.id = `${name.id}-description`;
      description.textContent = feature.description;
      button.setAttribute("aria-labelledby", name.id);
      button.setAttribute("aria-describedby", description.id);
      button.append(name, description);
      appendRemoteBadges(button, feature);
      button.addEventListener("click", () => void choose(feature));
      row.append(button);
      return row;
    }));
    empty.hidden = Boolean(features.length);
    empty.textContent = features.length ? "" : `${current?.name || "当前平台"} 暂无可执行的工作流。`;
    paintCatalogStatus();
  }

  function selectPlatform(item) {
    current = item;
    for (const [id, button] of buttons) {
      button.setAttribute("aria-pressed", String(id === current?.id));
    }
    renderFeatures();
  }

  function syncPlatformChips() {
    const platforms = visiblePlatforms();
    const signature = platforms.map(item => item.id).join("\0");
    if (signature === chipSignature) return platforms;
    chipSignature = signature;
    buttons.clear();
    platform.replaceChildren();
    for (const item of platforms) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "workflow-platform-chip";
      button.dataset.platform = item.id;
      const iconName = String(item.icon || "").trim();
      if (iconName && !iconName.includes("..") && !/[\\/]/.test(iconName)) {
        const icon = document.createElement("img");
        icon.src = `../flows/icons/${iconName}`;
        icon.alt = "";
        icon.width = icon.height = 16;
        button.append(icon);
      }
      button.append(item.name);
      button.addEventListener("click", () => {
        const next = visiblePlatforms().find(candidate => candidate.id === item.id);
        if (!next) return;
        selectPlatform(next);
        try {
          document.defaultView.localStorage.setItem(PLATFORM_PREFERENCE, item.id);
        } catch { /* 页面存储不可用时仍可切换平台。 */ }
      });
      buttons.set(item.id, button);
      platform.append(button);
    }
    return platforms;
  }

  function restorePlatform() {
    renderRemoteHeader();
    const platforms = syncPlatformChips();
    let saved = null;
    try {
      saved = document.defaultView.localStorage.getItem(PLATFORM_PREFERENCE);
    } catch { /* 页面存储不可用时沿用当前侧栏的选择。 */ }
    const next = platforms.find(item => item.id === saved) ?? platforms[0] ?? null;
    if (!next) {
      current = null;
      list.replaceChildren();
      empty.hidden = false;
      const snapshot = getActiveRemoteCatalogSnapshot();
      if (snapshot?.mode === "remote" && snapshot.ok === true && !snapshot.code) {
        const scope = String(snapshot.identity?.scope || "").trim();
        empty.textContent = scope
          ? `当前账号（${scope}）尚未开通工作流，请到管理台「账号授权与白名单」授权后再点「同步最新」。`
          : "当前账号尚未开通工作流，请到管理台「账号授权与白名单」授权后再点「同步最新」。";
      } else {
        empty.textContent = "暂无可执行的工作流。";
      }
      paintCatalogStatus();
      return;
    }
    selectPlatform(next);
  }

  function open() {
    if (dialog.open) return;
    restorePlatform();
    dialog.showModal();
    buttons.get(current?.id)?.focus({ preventScroll: true });
  }

  async function choose(feature) {
    if (opening) return;
    opening = true;
    try {
      const platformNow = visiblePlatforms().find(item => item.id === current?.id);
      const featureNow = platformNow?.features.find(item => item.id === feature.id);
      if (!featureNow) throw new Error(CATALOG_GATE_MESSAGES.unopenable);
      if (featureNow.upgradeRequired || featureNow._remoteDecision?.upgradeRequired) {
        status.textContent = getActiveRemoteCatalogSnapshot()?.message || CATALOG_GATE_MESSAGES.upgradeShell;
        return;
      }
      dialog.close();
      if (typeof handlers.beforeLaunchWorkflow === "function") {
        const verdict = await handlers.beforeLaunchWorkflow(featureNow, platformNow.id);
        if (verdict?.allowed === false) throw new Error(verdict.message || CATALOG_GATE_MESSAGES.unopenable);
      }
      await launchWorkflowFeature(featureNow, platformNow.id, handlers);
    } catch (error) {
      open();
      status.textContent = error?.message || CATALOG_GATE_MESSAGES.unopenable;
    } finally {
      opening = false;
    }
  }

  restorePlatform();
  document.addEventListener("pagelens-flow-catalog", () => {
    if (dialog?.open) restorePlatform();
    else renderRemoteHeader();
  });
  syncButton?.addEventListener("click", async () => {
    if (syncing || typeof handlers?.onSyncCatalog !== "function") return;
    syncing = true;
    syncButton.disabled = true;
    syncButton.textContent = "同步中…";
    status.textContent = "正在同步最新工作流与版本…";
    try {
      await handlers.onSyncCatalog();
      restorePlatform();
    } catch (error) {
      status.textContent = error?.message || "同步失败，请稍后重试。";
    } finally {
      syncing = false;
      syncButton.disabled = false;
      syncButton.textContent = "同步最新";
    }
  });
  entry.addEventListener("click", open);
  close.addEventListener("click", () => dialog.close());
  library?.addEventListener("click", () => {
    dialog.close();
    void handlers.openProductLibrary?.();
  });
  return open;
}
