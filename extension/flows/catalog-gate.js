import { workflowPlatforms } from "./catalog.js";

const UNOPENABLE = "暂时无法打开此工作流。";
const UPGRADE_SHELL = "请升级 ZIP 壳后再打开此工作流。";

export const KNOWN_WORKFLOW_IDS = new Set([
  ...workflowPlatforms.flatMap(platform => platform.features.map(feature => feature.id)),
  "daily-operations",
]);

let activeRemoteCatalogSnapshot = null;

export function getActiveRemoteCatalogSnapshot() {
  return activeRemoteCatalogSnapshot;
}

export function setActiveRemoteCatalogSnapshot(snapshot) {
  activeRemoteCatalogSnapshot = snapshot && typeof snapshot === "object" ? snapshot : null;
  return activeRemoteCatalogSnapshot;
}

export function resetRemoteCatalogSnapshot() {
  activeRemoteCatalogSnapshot = null;
}

function remoteFlows(snapshot) {
  return Array.isArray(snapshot?.flows) ? snapshot.flows : [];
}

function flowIdOf(flow) {
  if (!flow || typeof flow !== "object") return "";
  return String(flow.flowId ?? flow.flow_id ?? flow.id ?? "").trim();
}

function flowVersion(flow) {
  const version = flow.version ?? flow.release?.version ?? "";
  return version == null ? "" : String(version);
}

function flowParamsCap(flow) {
  if (Object.hasOwn(flow, "paramsCap")) return flow.paramsCap ?? null;
  if (Object.hasOwn(flow, "params_cap")) return flow.params_cap ?? null;
  return null;
}

/** Last entry wins so a corrected decision later in the snapshot replaces an earlier one. */
function indexRemoteFlows(snapshot) {
  const indexed = new Map();
  for (const flow of remoteFlows(snapshot)) {
    const id = flowIdOf(flow);
    if (!KNOWN_WORKFLOW_IDS.has(id)) continue;
    indexed.set(id, flow);
  }
  return indexed;
}

function presentText(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text;
}

function decorateFeature(feature, flow) {
  const decision = String(flow.decision || "none");
  if (decision !== "allow" && decision !== "deny_shell_too_old") return null;
  const upgradeRequired = decision === "deny_shell_too_old";
  const title = decision === "allow" ? presentText(flow.title) : "";
  const description = decision === "allow" ? presentText(flow.description) : "";
  return {
    ...feature,
    ...(title ? { name: title } : {}),
    ...(description ? { description } : {}),
    upgradeRequired,
    _remoteDecision: {
      decision,
      version: flowVersion(flow),
      paramsCap: flowParamsCap(flow),
      upgradeRequired,
    },
  };
}

export function resolveCatalogPlatforms(staticPlatforms, remoteSnapshot) {
  if (!remoteSnapshot || remoteSnapshot.mode !== "remote") return staticPlatforms;
  const allowed = indexRemoteFlows(remoteSnapshot);
  const platforms = [];
  for (const platform of staticPlatforms || []) {
    const features = [];
    for (const feature of platform.features || []) {
      const flow = allowed.get(feature.id);
      if (!flow) continue;
      const next = decorateFeature(feature, flow);
      if (next) features.push(next);
    }
    if (features.length) platforms.push({ ...platform, features });
  }
  return platforms;
}

export function filterShortcutFeatures(features, remoteSnapshot) {
  if (!remoteSnapshot || remoteSnapshot.mode !== "remote") return features;
  const allowed = indexRemoteFlows(remoteSnapshot);
  const visible = [];
  for (const feature of features || []) {
    const flow = allowed.get(feature?.id);
    if (!flow) continue;
    const next = decorateFeature(feature, flow);
    if (next) visible.push(next);
  }
  return visible;
}

export function remoteLaunchDenial(flowId, remoteSnapshot = activeRemoteCatalogSnapshot) {
  if (!remoteSnapshot || remoteSnapshot.mode !== "remote") return null;
  const flow = indexRemoteFlows(remoteSnapshot).get(flowId);
  if (!flow) return UNOPENABLE;
  if (String(flow.decision || "") === "deny_shell_too_old") return UPGRADE_SHELL;
  if (String(flow.decision || "") !== "allow") return UNOPENABLE;
  return null;
}

export const CATALOG_GATE_MESSAGES = Object.freeze({
  unopenable: UNOPENABLE,
  upgradeShell: UPGRADE_SHELL,
});
