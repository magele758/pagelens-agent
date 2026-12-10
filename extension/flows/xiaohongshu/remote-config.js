import { clampOutreachConfigWithRemoteCap, normalizeOutreachConfig } from "./outreach-policy.js";

/** 声明式选择器只接受这些键。值必须是纯字符串，不能携带脚本。 */
export const XHS_REMOTE_SELECTOR_KEYS = Object.freeze([
  "searchInput",
  "searchButton",
  "sortControl",
  "feeds",
  "noteCard",
  "noteLink",
  "noteTitle",
  "authorName",
  "commentItem",
  "commentInput",
  "commentSend",
  "replyButton",
  "dmInput",
  "dmSend",
  "loginWall",
  "captcha",
]);

const SELECTOR_KEYS = new Set(XHS_REMOTE_SELECTOR_KEYS);
const MAX_SELECTOR_LENGTH = 240;
const MAX_TEMPLATE_CHARS = 300;
const MAX_REMOTE_TEMPLATES = 8;
const DEFAULT_MAX_NOTES = 8;

function payloadObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function acceptSelector(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > MAX_SELECTOR_LENGTH) return "";
  if (/[\u0000-\u001F\u007F]/u.test(text)) return "";
  if (/javascript\s*:|<\s*\/?\s*script\b|eval\s*\(|new\s+function\s*\(/iu.test(text)) return "";
  return text;
}

function readSelectors(payload) {
  const source = payloadObject(payload.selectors);
  if (!source) return { map: null, accepted: false, rejected: false };
  const map = {};
  let accepted = false;
  let rejected = false;
  for (const [key, value] of Object.entries(source)) {
    if (!SELECTOR_KEYS.has(key)) {
      rejected = true;
      continue;
    }
    const selector = acceptSelector(value);
    if (!selector) {
      rejected = true;
      continue;
    }
    map[key] = selector;
    accepted = true;
  }
  return { map: accepted ? map : null, accepted, rejected };
}

function readTemplates(payload) {
  const copy = payloadObject(payload.copy);
  const raw = copy?.templates;
  if (!Array.isArray(raw)) return { applied: false, rejected: false, values: null };
  const values = [];
  let rejected = false;
  for (const item of raw) {
    if (values.length >= MAX_REMOTE_TEMPLATES) {
      rejected = true;
      break;
    }
    if (typeof item !== "string") {
      rejected = true;
      continue;
    }
    const text = item.trim();
    if (!text) continue;
    if ([...text].length > MAX_TEMPLATE_CHARS) {
      rejected = true;
      continue;
    }
    values.push(text);
  }
  if (!values.length) return { applied: false, rejected: true, values: null };
  return { applied: true, rejected, values };
}

function localMaxNotes(localConfig) {
  const source = payloadObject(localConfig) || {};
  const criteria = payloadObject(source.criteria);
  const raw = source.maxNotes ?? criteria?.maxNotes;
  const number = Math.floor(Number(raw));
  if (!Number.isFinite(number) || number < 1) return DEFAULT_MAX_NOTES;
  return number;
}

function remoteMaxNotes(payload) {
  const limits = payloadObject(payload.limits);
  const raw = limits?.maxNotes ?? limits?.max_notes;
  const number = Math.floor(Number(raw));
  if (!Number.isFinite(number) || number < 1) return null;
  return number;
}

function readAppliedVersion(payload) {
  const meta = payloadObject(payload.meta);
  return String(payload.version ?? meta?.version ?? "").trim();
}

export function formatXhsRemoteRuleLabel(version) {
  const raw = String(version ?? "").trim();
  if (!raw) return "远程规则";
  const body = /^v/iu.test(raw) ? raw : `v${raw}`;
  return `远程规则 ${body}`;
}

/**
 * 把已验签的声明式载荷贴到本地配置上。
 * 档位、单次条数、预填和真实发送只许变严；选择器与话术按白名单覆盖。
 */
export function applyXhsRemotePayload(localConfig = {}, remotePayload = null, paramsCap = null) {
  const payload = payloadObject(remotePayload) || {};
  const before = normalizeOutreachConfig(localConfig);
  const clamped = clampOutreachConfigWithRemoteCap(localConfig, paramsCap);
  const templates = readTemplates(payload);
  const selectors = readSelectors(payload);
  const notes = localMaxNotes(localConfig);
  const remoteNotes = remoteMaxNotes(payload);
  const maxNotes = remoteNotes != null && remoteNotes < notes ? remoteNotes : notes;
  const restrictions = [];
  if (clamped.tier !== before.tier) restrictions.push("tier_narrowed");
  if (clamped.maxPerRun < before.maxPerRun) restrictions.push("max_per_run_narrowed");
  if (before.executionMode === "live_send" && clamped.executionMode !== "live_send") restrictions.push("live_send_blocked");
  if (before.executionMode === "prefill_only" && clamped.executionMode !== "prefill_only") restrictions.push("prefill_blocked");
  if (templates.applied) restrictions.push("templates_applied");
  else if (templates.rejected) restrictions.push("templates_rejected");
  if (selectors.accepted) restrictions.push("selectors_applied");
  if (selectors.rejected) restrictions.push("selectors_rejected");
  if (maxNotes < notes) restrictions.push("max_notes_narrowed");
  return {
    config: {
      ...clamped,
      templates: templates.applied ? templates.values : [...clamped.templates],
      maxNotes,
    },
    selectorsOverride: selectors.map,
    appliedVersion: readAppliedVersion(payload),
    restrictions,
  };
}
