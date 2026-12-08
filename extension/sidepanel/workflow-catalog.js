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

function visiblePlatforms() {
  return resolveCatalogPlatforms(workflowPlatforms, getActiveRemoteCatalogSnapshot());
}

function remoteFlowId(flow) {
  return String(flow?.flowId ?? flow?.flow_id ?? flow?.id ?? "").trim();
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
  if (snapshot.message) return snapshot.message;
  return `已同步 ai-agent-node · ${countVisibleRemoteFlows(snapshot)} 个工作流`;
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
    opened = typeof handler === "function" ? await handler(feature, platform) : undefined;
  } else if (SHOPEE_MARKETING_IDS.has(id)) {
    const handler = handlers?.openMarketing;
    opened = typeof handler === "function" ? await handler({ mode: id, force: true }) : undefined;
  } else if (TEMU_OPERATION_IDS.has(id)) {
    const handler = handlers?.openTemuOperations;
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
  const library = $("workflow-catalog-library");
  const daily = $("workflow-catalog-daily");
  const status = $("workflow-catalog-status");
  const buttons = new Map();
  let current = null;
  let chipSignature = null;
  let opening = false;
  daily?.addEventListener("click", () => {
    dialog.close();
    void handlers.openDailyOperations();
  });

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
    status.textContent = catalogStatusText();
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
      const icon = document.createElement("img");
      icon.src = `../flows/icons/${item.icon}`;
      icon.alt = "";
      icon.width = icon.height = 16;
      button.append(icon, item.name);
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
      empty.textContent = "暂无可执行的工作流。";
      status.textContent = catalogStatusText();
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
    dialog.close();
    try {
      const platformNow = visiblePlatforms().find(item => item.id === current?.id);
      const featureNow = platformNow?.features.find(item => item.id === feature.id);
      if (!featureNow) throw new Error(CATALOG_GATE_MESSAGES.unopenable);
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
  entry.addEventListener("click", open);
  close.addEventListener("click", () => dialog.close());
  library?.addEventListener("click", () => {
    dialog.close();
    void handlers.openProductLibrary?.();
  });
  return open;
}
