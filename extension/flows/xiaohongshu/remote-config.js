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
  "loginWall",
  "captcha",
]);

const SELECTOR_KEYS = new Set(XHS_REMOTE_SELECTOR_KEYS);
const MAX_SELECTOR_LENGTH = 240;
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

function localMaxNotes(localConfig) {
  const source = payloadObject(localConfig) || {};
  const criteria = payloadObject(source.criteria);
  const raw = source.maxNotes ?? criteria?.maxNotes;
  const number = Math.floor(Number(raw));
  if (!Number.isFinite(number) || number < 1) return DEFAULT_MAX_NOTES;
  return number;
}

function remoteMaxNotes(value) {
  const limits = payloadObject(value);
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
 * 单次采集条数只可收紧，选择器按白名单覆盖。
 */
export function applyXhsRemotePayload(localConfig = {}, remotePayload = null, paramsCap = null) {
  const payload = payloadObject(remotePayload) || {};
  const selectors = readSelectors(payload);
  const notes = localMaxNotes(localConfig);
  const maxNotes = Math.min(notes, remoteMaxNotes(payload.limits) ?? notes, remoteMaxNotes(paramsCap) ?? notes);
  const restrictions = [];
  if (selectors.accepted) restrictions.push("selectors_applied");
  if (selectors.rejected) restrictions.push("selectors_rejected");
  if (maxNotes < notes) restrictions.push("max_notes_narrowed");
  return {
    config: { maxNotes },
    selectorsOverride: selectors.map,
    appliedVersion: readAppliedVersion(payload),
    restrictions,
  };
}
