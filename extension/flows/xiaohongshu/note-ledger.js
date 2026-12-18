// Cross-run Xiaohongshu note dedup ledger, CRM hydration, and keyword rotation.
// Scope keys isolate enterprise / personal / local buckets. Payloads never include
// note URLs, xsec_token, or titles.

import { gatewayOriginPattern } from "../../lib/flow-release/contract.js";
import { normalizeCrmBaseUrl } from "./crm-upload.js";
import { extractNoteId, XHS_SEARCH_SORT_ROTATION } from "./routes.js";

export const XHS_NOTE_LEDGER_KEY = "pagelens.xhs.noteLedger.v1";
export const XHS_KEYWORD_STATE_KEY = "pagelens.xhs.keywordState.v1";
export const XHS_DEDUP_PREF_KEY = "pagelens.xhs.dedupPref.v1";

export const NOTE_LEDGER_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const NOTE_LEDGER_FAILED_TTL_MS = 24 * 60 * 60 * 1000;
export const NOTE_LEDGER_MAX_ENTRIES = 5000;
export const NOTE_LEDGER_HYDRATE_COOLDOWN_MS = 5 * 60 * 1000;

export const NOTE_STATUS_STRENGTH = Object.freeze({
  failed: 1,
  skipped: 2,
  collected: 3,
});

const MAX_SCOPE_BUCKETS = 16;
const KEYWORD_LIMIT = 200;
const KEYWORD_SET_LIMIT = 50;
const TIER2_UNSUPPORTED_MS = 60 * 60 * 1000;
const SYNC_TIMEOUT_MS = 5000;
const PUSH_LIMIT = 200;
const CAPTURE_PAGE_SIZE = 200;
const TIER2_QUERY_LIMIT = 1000;
const DEFAULT_CAPTURE_PAGES = 3;
const NOTE_ID_RE = /^[A-Za-z0-9]{4,64}$/;
const IN_RUN_SORT_FALLBACK = Object.freeze(["latest", "general", "hot"]);
const TIER2_QUERY_PATH = "/api/crm/xhs/collected-notes/query";
const TIER2_RECORD_PATH = "/api/crm/xhs/collected-notes/record";
const CAPTURES_PATH = "/api/crm/captures";

const lockTails = new Map();
const storageIds = new WeakMap();
let storageSeq = 0;

/* ---------- storage (chrome area + map mocks, runtime.js:71-108) ---------- */

function storageStore(storage) {
  if (storage instanceof Map) return storage;
  if (storage?.local && typeof storage.local.get === "function") return storage.local;
  if (storage && typeof storage.get === "function") return storage;
  const chromeStore = globalThis.chrome?.storage?.local;
  if (chromeStore && typeof chromeStore.get === "function") return chromeStore;
  return null;
}

function isChromeStorageArea(store) {
  if (!store || store instanceof Map) return false;
  if (typeof store.remove === "function" && typeof store.clear === "function") return true;
  return typeof store.set === "function" && store.set.length < 2;
}

function unwrapStored(result, key) {
  if (result == null) return null;
  if (typeof result === "object" && Object.prototype.hasOwnProperty.call(result, key)) return result[key];
  return result;
}

function callStorage(fn, args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    try {
      const returned = fn(...args, value => {
        const reason = globalThis.chrome?.runtime?.lastError;
        finish(reason ? new Error(reason.message || String(reason)) : null, value);
      });
      if (returned && typeof returned.then === "function") returned.then(value => finish(null, value), finish);
      else if (fn.length <= args.length) finish(null, returned);
    } catch (error) {
      finish(error);
    }
  });
}

async function readStored(store, key) {
  if (!store || typeof store.get !== "function") return null;
  try {
    return unwrapStored(await callStorage(store.get.bind(store), [key]), key);
  } catch {
    return null;
  }
}

async function writeStored(store, key, value) {
  if (!store || typeof store.set !== "function") return;
  if (store instanceof Map || !isChromeStorageArea(store)) {
    await callStorage(store.set.bind(store), [key, value]);
    return;
  }
  await callStorage(store.set.bind(store), [{ [key]: value }]);
}

function storageToken(store) {
  if (!store || (typeof store !== "object" && typeof store !== "function")) return "none";
  let id = storageIds.get(store);
  if (!id) {
    storageSeq += 1;
    id = String(storageSeq);
    storageIds.set(store, id);
  }
  return id;
}

function withLock(store, storageKey, fn) {
  const token = `${storageToken(store)}:${storageKey}`;
  const prev = lockTails.get(token) || Promise.resolve();
  const run = prev.then(fn, fn);
  lockTails.set(token, run.then(() => {}, () => {}));
  return run;
}

function cloneData(raw) {
  if (raw == null) return null;
  try {
    return JSON.parse(JSON.stringify(raw));
  } catch {
    return null;
  }
}

/* ---------- ids ---------- */

export function normalizeNoteId(raw) {
  let text = "";
  if (typeof raw === "string") text = raw.trim();
  else if (typeof raw === "number" && Number.isSafeInteger(raw)) text = String(raw);
  else return "";
  if (!text || text.length > 2048 || /[\u0000-\u001f\u007f]/u.test(text)) return "";
  if (NOTE_ID_RE.test(text)) return text;
  let extracted = null;
  try {
    extracted = extractNoteId(text);
  } catch {
    extracted = null;
  }
  if (typeof extracted !== "string" || !NOTE_ID_RE.test(extracted)) return "";
  return extracted;
}

function capLimit(max) {
  if (max == null || max === "") return NOTE_LEDGER_MAX_ENTRIES;
  const number = Number(max);
  if (!Number.isFinite(number)) return NOTE_LEDGER_MAX_ENTRIES;
  return Math.max(0, Math.floor(number));
}

function collectIdPieces(raw, out) {
  if (raw == null) return;
  if (Array.isArray(raw)) {
    for (const item of raw) collectIdPieces(item, out);
    return;
  }
  if (typeof raw === "string") {
    for (const part of raw.split(/[,，\n\r]+/u)) out.push(part);
    return;
  }
  if (typeof raw === "object") out.push(raw.noteId ?? raw.sourceNoteId ?? raw.url ?? raw.sourceNoteUrl ?? "");
}

export function normalizeExcludeNoteIds(raw, max = NOTE_LEDGER_MAX_ENTRIES) {
  const cap = capLimit(max);
  if (cap <= 0) return [];
  const pieces = [];
  collectIdPieces(raw, pieces);
  const seen = new Set();
  const out = [];
  for (const piece of pieces) {
    const id = normalizeNoteId(piece);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

/* ---------- scope ---------- */

function fieldText(value) {
  let text = "";
  if (typeof value === "string") text = value.trim();
  else if (typeof value === "number" && Number.isSafeInteger(value)) text = String(value);
  else return "";
  if (!text || text.length > 128 || /[\u0000-\u001f\u007f]/u.test(text)) return "";
  return text;
}

function readIndustryCode(status) {
  const identity = status?.identity && typeof status.identity === "object" ? status.identity : null;
  const candidates = [identity?.industryCode, status?.industryCode];
  for (const candidate of candidates) {
    const text = fieldText(candidate);
    if (/^[0-9]{1,8}$/u.test(text)) return text;
  }
  return "";
}

function resolveBaseUrl(opts = {}) {
  const settings = opts.settings && typeof opts.settings === "object" ? opts.settings : null;
  const candidates = [opts.flowReleaseStatus?.baseUrl, settings?.crmBaseUrl, opts.baseUrl];
  for (const candidate of candidates) {
    const clean = normalizeCrmBaseUrl(candidate);
    if (clean) return clean;
  }
  return "";
}

export function resolveXhsDedupScope(opts = {}) {
  const baseUrl = resolveBaseUrl(opts);
  let gatewayOrigin = "";
  if (baseUrl) {
    try {
      gatewayOrigin = new URL(baseUrl).origin;
    } catch {
      gatewayOrigin = "";
    }
  }
  const identity = opts.flowReleaseStatus?.identity;
  const source = identity && typeof identity === "object" ? identity : {};
  const tenantId = fieldText(source.tenantId);
  const userId = fieldText(source.userId);
  const identify = fieldText(source.identify);
  const industryCode = readIndustryCode(opts.flowReleaseStatus);
  const usableBase = gatewayOrigin ? baseUrl : "";
  let scopeKey;
  if (identify === "1" && tenantId && tenantId !== "0") scopeKey = `ent:${gatewayOrigin}:${tenantId}`;
  else if (tenantId || userId) scopeKey = `usr:${gatewayOrigin}:${tenantId || "0"}:${userId || "0"}:${identify || "0"}`;
  else scopeKey = `local:${gatewayOrigin || "default"}`;
  const hasAccount = Boolean(tenantId || userId);
  const canSyncBackend = Boolean(usableBase) && (hasAccount || opts.allowCookieSync === true);
  return {
    scopeKey,
    gatewayOrigin,
    baseUrl: usableBase,
    tenantId,
    userId,
    identify,
    industryCode,
    canSyncBackend,
  };
}

function resolveScope(opts = {}) {
  if (opts.scope && typeof opts.scope === "object" && opts.scope.scopeKey) {
    return { ...resolveXhsDedupScope(opts), ...opts.scope };
  }
  const resolved = resolveXhsDedupScope(opts);
  if (typeof opts.scopeKey === "string" && opts.scopeKey) return { ...resolved, scopeKey: opts.scopeKey };
  return resolved;
}

function timeOf(opts) {
  const now = Number(opts?.now);
  return Number.isFinite(now) ? now : Date.now();
}

/* ---------- ledger document ---------- */

function emptyBucket(now = 0) {
  return {
    entries: {},
    hydratedAt: 0,
    lastBackendSyncAt: 0,
    nextSince: "",
    tier2UnsupportedAt: 0,
    touchedAt: now,
  };
}

function nonNeg(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function entryTtl(status) {
  if (status === "failed") return NOTE_LEDGER_FAILED_TTL_MS;
  if (status === "collected" || status === "skipped") return NOTE_LEDGER_DEFAULT_TTL_MS;
  return 0;
}

function isExpired(entry, now) {
  const at = Number(entry?.at);
  const ttl = entryTtl(entry?.status);
  if (!ttl || !Number.isFinite(at)) return true;
  return now - at >= ttl;
}

function evictOldest(entries, max) {
  const ids = Object.keys(entries);
  if (ids.length <= max) return;
  ids.sort((left, right) => (entries[left].at - entries[right].at) || (left < right ? -1 : left > right ? 1 : 0));
  const drop = ids.length - max;
  for (let index = 0; index < drop; index += 1) delete entries[ids[index]];
}

function sanitizeBucket(raw, now) {
  const bucket = emptyBucket(nonNeg(raw?.touchedAt) || now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bucket;
  bucket.hydratedAt = nonNeg(raw.hydratedAt);
  bucket.lastBackendSyncAt = nonNeg(raw.lastBackendSyncAt);
  bucket.tier2UnsupportedAt = nonNeg(raw.tier2UnsupportedAt);
  bucket.nextSince = raw.nextSince == null ? "" : String(raw.nextSince).slice(0, 200);
  const source = raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries) ? raw.entries : {};
  for (const [id, entry] of Object.entries(source)) {
    if (!NOTE_ID_RE.test(id) || isDangerousKey(id)) continue;
    const status = entry?.status;
    const at = Number(entry?.at);
    if (!NOTE_STATUS_STRENGTH[status] || !Number.isFinite(at)) continue;
    if (isExpired({ status, at }, now)) continue;
    bucket.entries[id] = { status, at };
  }
  evictOldest(bucket.entries, NOTE_LEDGER_MAX_ENTRIES);
  return bucket;
}

function bucketWasPruned(existing, bucket) {
  const source = existing?.entries;
  if (!source || typeof source !== "object") return false;
  for (const [id, entry] of Object.entries(source)) {
    const kept = bucket.entries[id];
    if (!kept || kept.status !== entry?.status || kept.at !== entry?.at) return true;
  }
  return false;
}

function capBuckets(doc, keepKey) {
  const keys = Object.keys(doc.buckets || {});
  if (keys.length <= MAX_SCOPE_BUCKETS) return;
  const ranked = keys
    .filter(key => key !== keepKey)
    .sort((left, right) => (nonNeg(doc.buckets[left]?.touchedAt) - nonNeg(doc.buckets[right]?.touchedAt))
      || (left < right ? -1 : 1));
  while (Object.keys(doc.buckets).length > MAX_SCOPE_BUCKETS && ranked.length) {
    delete doc.buckets[ranked.shift()];
  }
}

async function readDoc(store, key) {
  const empty = key === XHS_KEYWORD_STATE_KEY ? { v: 1, scopes: {} } : { v: 1, buckets: {} };
  if (!store) return empty;
  const raw = await readStored(store, key);
  const parsed = typeof raw === "string" ? cloneData(safeJson(raw)) : cloneData(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  if (key === XHS_KEYWORD_STATE_KEY) {
    const scopes = parsed.scopes && typeof parsed.scopes === "object" && !Array.isArray(parsed.scopes) ? parsed.scopes : {};
    return { v: 1, scopes };
  }
  const buckets = parsed.buckets && typeof parsed.buckets === "object" && !Array.isArray(parsed.buckets) ? parsed.buckets : {};
  return { v: 1, buckets };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function writeLedger(store, doc) {
  if (!store) return;
  await writeStored(store, XHS_NOTE_LEDGER_KEY, { v: 1, buckets: doc.buckets });
}

function viewOf(bucket, scope) {
  const entries = {};
  const skipIds = new Set();
  let collectedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  for (const [id, entry] of Object.entries(bucket.entries)) {
    entries[id] = { status: entry.status, at: entry.at };
    if (entry.status === "collected") {
      collectedCount += 1;
      skipIds.add(id);
    } else if (entry.status === "skipped") {
      skippedCount += 1;
      skipIds.add(id);
    } else if (entry.status === "failed") failedCount += 1;
  }
  return {
    scopeKey: scope.scopeKey,
    entries,
    skipIds,
    totalActive: collectedCount + skippedCount + failedCount,
    collectedCount,
    skippedCount,
    failedCount,
    hydratedAt: bucket.hydratedAt || 0,
    lastBackendSyncAt: bucket.lastBackendSyncAt || 0,
    nextSince: bucket.nextSince || "",
    tier2UnsupportedAt: bucket.tier2UnsupportedAt || 0,
  };
}

function emptyView(scopeKey) {
  return {
    scopeKey,
    entries: {},
    skipIds: new Set(),
    totalActive: 0,
    collectedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    hydratedAt: 0,
    lastBackendSyncAt: 0,
    nextSince: "",
    tier2UnsupportedAt: 0,
  };
}

function statsOf(view) {
  return {
    total: view.totalActive,
    collected: view.collectedCount,
    skipped: view.skippedCount,
    failed: view.failedCount,
    hydratedAt: view.hydratedAt,
  };
}

async function mutateBucket(opts, store, mutator) {
  const now = timeOf(opts);
  const scope = resolveScope(opts);
  const doc = await readDoc(store, XHS_NOTE_LEDGER_KEY);
  const existing = doc.buckets[scope.scopeKey];
  const bucket = sanitizeBucket(existing, now);
  const pruned = bucketWasPruned(existing, bucket);
  const outcome = await mutator({ now, scope, bucket, existed: Boolean(existing), pruned });
  if (outcome?.remove) {
    if (existing) delete doc.buckets[scope.scopeKey];
    if (store && existing) await writeLedger(store, doc);
    return outcome.result;
  }
  const shouldWrite = outcome?.write !== false || pruned;
  if (shouldWrite) {
    bucket.touchedAt = now;
    doc.buckets[scope.scopeKey] = bucket;
    capBuckets(doc, scope.scopeKey);
    if (store) await writeLedger(store, doc);
  }
  return outcome?.result;
}

function eachRawRecord(raw, out) {
  if (raw == null) return;
  if (Array.isArray(raw)) {
    for (const item of raw) eachRawRecord(item, out);
    return;
  }
  if (typeof raw === "string") {
    for (const part of raw.split(/[,，\n\r]+/u)) {
      const piece = part.trim();
      if (piece) out.push(piece);
    }
    return;
  }
  if (typeof raw === "object") {
    if (Array.isArray(raw.notes)) eachRawRecord(raw.notes, out);
    else if (Array.isArray(raw.records)) eachRawRecord(raw.records, out);
    else out.push(raw);
  }
}

function coerceTime(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return numeric;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function coerceRecord(raw, now, defaultStatus) {
  if (typeof raw === "string") {
    const noteId = normalizeNoteId(raw);
    if (!noteId) return null;
    return { noteId, status: defaultStatus, at: now };
  }
  if (!raw || typeof raw !== "object") return null;
  const noteId = normalizeNoteId(raw.noteId)
    || normalizeNoteId(raw.sourceNoteId)
    || normalizeNoteId(raw.id)
    || normalizeNoteId(raw.sourceNoteUrl)
    || normalizeNoteId(raw.noteUrl)
    || normalizeNoteId(raw.url);
  if (!noteId) return null;
  let status = defaultStatus;
  if (raw.status != null && raw.status !== "") {
    if (!NOTE_STATUS_STRENGTH[raw.status]) return null;
    status = raw.status;
  }
  return { noteId, status, at: coerceTime(raw.at ?? raw.capturedAt ?? raw.collectedAt, now) };
}

function listRecords(raw, now, defaultStatus) {
  const pieces = [];
  eachRawRecord(raw, pieces);
  const records = [];
  for (const piece of pieces) {
    const record = coerceRecord(piece, now, defaultStatus);
    if (record) records.push(record);
  }
  return records;
}

function mergeOne(entries, record, now) {
  const { noteId, status, at } = record;
  if (!NOTE_ID_RE.test(noteId) || !NOTE_STATUS_STRENGTH[status]) return;
  if (isExpired({ status, at }, now)) return;
  const existing = entries[noteId];
  if (!existing) {
    entries[noteId] = { status, at };
    return;
  }
  if (NOTE_STATUS_STRENGTH[status] < NOTE_STATUS_STRENGTH[existing.status]) return;
  entries[noteId] = { status, at: Math.max(existing.at, at) };
}

function applyRecords(entries, raw, now, defaultStatus) {
  const before = {};
  for (const [id, entry] of Object.entries(entries)) before[id] = { status: entry.status, at: entry.at };
  for (const record of listRecords(raw, now, defaultStatus)) mergeOne(entries, record, now);
  evictOldest(entries, NOTE_LEDGER_MAX_ENTRIES);
  let added = 0;
  let updated = 0;
  for (const [id, entry] of Object.entries(entries)) {
    const prev = before[id];
    if (!prev) added += 1;
    else if (prev.status !== entry.status || prev.at !== entry.at) updated += 1;
  }
  return { added, updated };
}

export async function loadXhsNoteLedger(opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(store, XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ scope, bucket, existed }) => {
    if (!existed) return { write: false, result: emptyView(scope.scopeKey) };
    return { result: viewOf(bucket, scope) };
  }));
}

export async function recordXhsNotesToLedger(records, opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(store, XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ now, scope, bucket, existed }) => {
    const applied = applyRecords(bucket.entries, records, now, "collected");
    if (!existed && applied.added === 0 && applied.updated === 0) {
      return {
        write: false,
        result: { added: 0, updated: 0, totalActive: 0, entries: {} },
      };
    }
    const view = viewOf(bucket, scope);
    return {
      result: {
        added: applied.added,
        updated: applied.updated,
        totalActive: view.totalActive,
        entries: view.entries,
      },
    };
  }));
}

export async function clearXhsNoteLedger(opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(store, XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ bucket, existed }) => {
    if (!existed) return { write: false, result: { cleared: 0 } };
    return { remove: true, result: { cleared: Object.keys(bucket.entries).length } };
  }));
}

export async function getXhsNoteLedgerStats(opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(store, XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ scope, bucket, existed }) => {
    if (!existed) return { write: false, result: statsOf(emptyView(scope.scopeKey)) };
    return { write: false, result: statsOf(viewOf(bucket, scope)) };
  }));
}

/* ---------- dedup preference ---------- */

export async function loadXhsDedupPref(storage) {
  const store = storageStore(storage);
  if (!store) return { enabled: true };
  try {
    const raw = await readStored(store, XHS_DEDUP_PREF_KEY);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { enabled: true };
    return { enabled: raw.enabled !== false };
  } catch {
    return { enabled: true };
  }
}

export async function saveXhsDedupPref(pref, storage) {
  const next = { enabled: pref?.enabled !== false };
  const store = storageStore(storage);
  if (!store || typeof store.set !== "function") return next;
  try {
    await writeStored(store, XHS_DEDUP_PREF_KEY, next);
  } catch { /* preference still returned to the caller */ }
  return next;
}

/* ---------- keyword rotation ---------- */

function isDangerousKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function cleanKeyword(raw) {
  if (typeof raw !== "string") return "";
  const text = raw.trim().replace(/^#+/u, "").replace(/#+$/u, "").trim().replace(/\s+/gu, " ");
  if (!text || isDangerousKey(text)) return "";
  return text.slice(0, 100);
}

function keywordKeys(keyword) {
  const cleaned = cleanKeyword(keyword);
  const trimmed = typeof keyword === "string" ? keyword.trim() : "";
  const keys = [];
  if (cleaned) keys.push(cleaned);
  if (trimmed && trimmed !== cleaned && !isDangerousKey(trimmed)) keys.push(trimmed);
  return keys;
}

function emptyRotation() {
  return { keywords: {}, setOffsets: {} };
}

function normalizeKeywordEntry(raw, now) {
  const last = typeof raw === "string" ? raw : raw?.lastSort;
  if (typeof last !== "string" || !XHS_SEARCH_SORT_ROTATION.includes(last)) return null;
  const at = Number(raw?.at);
  return { lastSort: last, at: Number.isFinite(at) ? at : now };
}

function normalizeRotationState(state, now) {
  const keywords = {};
  const ranked = [];
  const source = state?.keywords && typeof state.keywords === "object" ? state.keywords : {};
  for (const [key, value] of Object.entries(source)) {
    const norm = cleanKeyword(key);
    const entry = normalizeKeywordEntry(value, now);
    if (!norm || !entry) continue;
    ranked.push([norm, entry]);
  }
  ranked.sort((left, right) => (right[1].at - left[1].at) || (left[0] < right[0] ? -1 : 1));
  for (const [key, entry] of ranked.slice(0, KEYWORD_LIMIT)) keywords[key] = entry;

  const setOffsets = {};
  const sets = [];
  const offsets = state?.setOffsets && typeof state.setOffsets === "object" ? state.setOffsets : {};
  for (const [key, value] of Object.entries(offsets)) {
    const setKey = String(key || "").slice(0, 4000);
    if (!setKey || isDangerousKey(setKey)) continue;
    const offset = Number(value?.offset ?? value);
    if (!Number.isFinite(offset) || offset < 0) continue;
    sets.push([setKey, Math.floor(offset)]);
  }
  for (const [key, offset] of sets.slice(-KEYWORD_SET_LIMIT)) setOffsets[key] = offset;
  return { keywords, setOffsets };
}

function capScopes(scopes, keepKey) {
  const keys = Object.keys(scopes);
  if (keys.length <= MAX_SCOPE_BUCKETS) return;
  const ranked = keys
    .filter(key => key !== keepKey)
    .sort((left, right) => (nonNeg(scopes[left]?.touchedAt) - nonNeg(scopes[right]?.touchedAt))
      || (left < right ? -1 : 1));
  while (Object.keys(scopes).length > MAX_SCOPE_BUCKETS && ranked.length) delete scopes[ranked.shift()];
}

export async function loadXhsKeywordRotationState(opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(store, XHS_KEYWORD_STATE_KEY, async () => {
    const scope = resolveScope(opts);
    const doc = await readDoc(store, XHS_KEYWORD_STATE_KEY);
    const raw = doc.scopes[scope.scopeKey];
    if (!raw || typeof raw !== "object") return emptyRotation();
    return normalizeRotationState(raw, timeOf(opts));
  });
}

export async function saveXhsKeywordRotationState(state, opts = {}) {
  const now = timeOf(opts);
  const normalized = normalizeRotationState(state, now);
  if (!state || typeof state !== "object") return normalized;
  const store = storageStore(opts.storage);
  if (!store) return normalized;
  return withLock(store, XHS_KEYWORD_STATE_KEY, async () => {
    const scope = resolveScope(opts);
    const doc = await readDoc(store, XHS_KEYWORD_STATE_KEY);
    doc.scopes[scope.scopeKey] = { ...normalized, touchedAt: now };
    capScopes(doc.scopes, scope.scopeKey);
    try {
      await writeStored(store, XHS_KEYWORD_STATE_KEY, { v: 1, scopes: doc.scopes });
    } catch { /* return the normalized state even if persistence fails */ }
    return normalized;
  });
}

function triedSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  return new Set();
}

function readLastSort(rotationState, keyword) {
  const table = rotationState?.keywords;
  if (!table || typeof table !== "object") return "";
  for (const key of keywordKeys(keyword)) {
    const entry = table[key];
    const last = typeof entry === "string" ? entry : entry?.lastSort;
    if (typeof last === "string" && XHS_SEARCH_SORT_ROTATION.includes(last)) return last;
  }
  return "";
}

export function pickNextKeywordSort(keyword, opts = {}) {
  const requestedRaw = String(opts.requestedSort ?? "auto").trim().toLowerCase();
  const requested = XHS_SEARCH_SORT_ROTATION.includes(requestedRaw) ? requestedRaw : "auto";
  const tried = triedSet(opts.triedSorts);
  if (requested !== "auto" && !tried.has(requested)) return requested;
  if (tried.size > 0) {
    for (const sort of IN_RUN_SORT_FALLBACK) {
      if (!tried.has(sort)) return sort;
    }
    return "";
  }
  const last = readLastSort(opts.rotationState, keyword);
  const index = XHS_SEARCH_SORT_ROTATION.indexOf(last);
  if (index < 0) return XHS_SEARCH_SORT_ROTATION[0];
  return XHS_SEARCH_SORT_ROTATION[(index + 1) % XHS_SEARCH_SORT_ROTATION.length];
}

export function rotateKeywordsForRun(keywords = [], opts = {}) {
  if (!Array.isArray(keywords)) return { keywords: [], setKey: "", nextOffset: 0 };
  if (keywords.length < 2) return { keywords: [...keywords], setKey: "", nextOffset: 0 };
  const list = [];
  const seen = new Set();
  for (const item of keywords) {
    const cleaned = cleanKeyword(item);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    list.push(cleaned);
  }
  if (list.length < 2) return { keywords: list, setKey: "", nextOffset: 0 };
  const setKey = JSON.stringify([...list].sort((left, right) => left.localeCompare(right, "zh-Hans")));
  const raw = Number(opts.rotationState?.setOffsets?.[setKey]);
  const offset = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) % list.length : 0;
  const rotated = list.slice(offset).concat(list.slice(0, offset));
  return { keywords: rotated, setKey, nextOffset: (offset + 1) % list.length };
}

/* ---------- backend sync ---------- */

function syncResult(partial) {
  return { ok: false, source: "error", added: 0, totalActive: 0, code: "error", ...partial };
}

function pushResult(partial) {
  return { ok: false, synced: 0, code: "error", ...partial };
}

function httpCode(status) {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 408 || status === 429 || status >= 500) return "unavailable";
  return `http_${status || 0}`;
}

function permissionGranted(result) {
  if (result === true) return true;
  if (!result || typeof result !== "object") return false;
  return result.ok === true || result.granted === true;
}

async function hasHostPermission(baseUrl, requestPermission) {
  const pattern = gatewayOriginPattern(baseUrl);
  if (!pattern) return false;
  if (typeof requestPermission === "function") {
    try {
      return permissionGranted(await requestPermission(pattern, baseUrl));
    } catch {
      return false;
    }
  }
  const contains = globalThis.chrome?.permissions?.contains;
  if (typeof contains !== "function") return true;
  try {
    return await contains({ origins: [pattern] }) === true;
  } catch {
    return false;
  }
}

function timeoutOf(opts) {
  const value = Number(opts?.timeoutMs);
  if (!Number.isFinite(value) || value <= 0) return SYNC_TIMEOUT_MS;
  return Math.min(value, 30_000);
}

function pageLimit(opts) {
  if (opts?.maxPages == null || opts.maxPages === "") return DEFAULT_CAPTURE_PAGES;
  const number = Number(opts.maxPages);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_CAPTURE_PAGES;
  return Math.min(10, Math.floor(number));
}

function openDeadline(external, ms) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  const onAbort = () => controller.abort();
  if (external?.aborted) controller.abort();
  else external?.addEventListener?.("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    close() {
      clearTimeout(timer);
      external?.removeEventListener?.("abort", onAbort);
    },
  };
}

function resolveFetch(opts) {
  if (typeof opts.fetchImpl === "function") return opts.fetchImpl;
  if (typeof globalThis.fetch === "function") return globalThis.fetch;
  return null;
}

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/u, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

function industryHeader(code) {
  return typeof code === "string" && /^[0-9]{1,8}$/u.test(code) ? code : "";
}

function buildHeaders(industryCode, post) {
  const headers = { Accept: "application/json" };
  if (post) headers["Content-Type"] = "application/json";
  const code = industryHeader(industryCode);
  if (code) headers["x-industry-code"] = code;
  return headers;
}

async function fetchTimed(fetchFn, url, init, opts) {
  if (opts.signal?.aborted) return { error: "aborted" };
  const deadline = openDeadline(opts.signal, timeoutOf(opts));
  try {
    if (deadline.signal.aborted) return { error: deadline.timedOut() ? "timeout" : "aborted" };
    const response = await fetchFn(url, { ...init, signal: deadline.signal });
    return { response };
  } catch (error) {
    if (opts.signal?.aborted) return { error: "aborted" };
    if (deadline.timedOut() || error?.name === "TimeoutError") return { error: "timeout" };
    if (error?.name === "AbortError") return { error: "aborted" };
    return { error: "network" };
  } finally {
    deadline.close();
  }
}

async function readJson(response) {
  try {
    if (response && typeof response.json === "function") return await response.json();
    if (response && typeof response.text === "function") {
      const text = await response.text();
      if (!text) return null;
      return JSON.parse(text);
    }
  } catch { /* invalid payloads become a structured error */ }
  return null;
}

function tier2Body(json) {
  if (!json || json.ok !== true) return null;
  const data = json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : json;
  if (!Array.isArray(data.notes)) return null;
  let nextSince;
  if (Object.prototype.hasOwnProperty.call(data, "nextSince")) {
    nextSince = data.nextSince == null || data.nextSince === "" ? "" : String(data.nextSince).slice(0, 200);
  }
  return { notes: data.notes, nextSince };
}

function captureItems(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  if (json.ok === false || json.success === false) return null;
  if (Array.isArray(json.items)) return json.items;
  if (Array.isArray(json.data)) return json.data;
  if (json.data && typeof json.data === "object" && Array.isArray(json.data.items)) return json.data.items;
  return null;
}

function captureRecords(items, now) {
  const records = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const noteId = normalizeNoteId(item.sourceNoteId) || normalizeNoteId(item.sourceNoteUrl);
    if (!noteId) continue;
    records.push({
      noteId,
      status: "collected",
      at: coerceTime(item.capturedAt ?? item.at, now),
    });
  }
  return records;
}

function tier2UnsupportedFresh(bucket, now) {
  return bucket.tier2UnsupportedAt > 0 && now - bucket.tier2UnsupportedAt < TIER2_UNSUPPORTED_MS;
}

function activeCount(bucket) {
  return Object.keys(bucket.entries).length;
}

async function syncUnlocked(opts, store) {
  return mutateBucket(opts, store, async ({ now, scope, bucket, existed }) => {
    if (opts.signal?.aborted) {
      return {
        write: false,
        result: syncResult({ ok: false, source: "skipped", totalActive: activeCount(bucket), code: "aborted" }),
      };
    }
    const fresh = existed && bucket.hydratedAt > 0 && now - bucket.hydratedAt < NOTE_LEDGER_HYDRATE_COOLDOWN_MS;
    if (!opts.force && fresh) {
      return {
        write: false,
        result: syncResult({
          ok: true,
          source: "cached",
          added: 0,
          totalActive: activeCount(bucket),
          code: "cached",
        }),
      };
    }
    if (!scope.canSyncBackend || !scope.baseUrl) {
      return {
        write: false,
        result: syncResult({ ok: false, source: "skipped", totalActive: activeCount(bucket), code: "sync_disabled" }),
      };
    }
    let allowed = false;
    try {
      allowed = await hasHostPermission(scope.baseUrl, opts.requestPermission);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return {
        write: false,
        result: syncResult({
          ok: false,
          source: "permission",
          totalActive: activeCount(bucket),
          code: "permission_denied",
        }),
      };
    }
    const fetchFn = resolveFetch(opts);
    if (!fetchFn) {
      return {
        write: false,
        result: syncResult({ ok: false, source: "error", totalActive: activeCount(bucket), code: "network" }),
      };
    }

    let useCaptures = tier2UnsupportedFresh(bucket, now);
    if (!useCaptures) {
      const payload = { limit: TIER2_QUERY_LIMIT };
      if (bucket.nextSince) payload.since = bucket.nextSince;
      const queried = await fetchTimed(fetchFn, joinUrl(scope.baseUrl, TIER2_QUERY_PATH), {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: buildHeaders(scope.industryCode, true),
        body: JSON.stringify(payload),
      }, opts);
      if (queried.error) {
        return {
          write: false,
          result: syncResult({
            ok: false,
            source: "collected_notes",
            totalActive: activeCount(bucket),
            code: queried.error,
          }),
        };
      }
      const status = Number(queried.response?.status);
      if (status === 404) {
        bucket.tier2UnsupportedAt = now;
        useCaptures = true;
      } else if (status !== 200) {
        return {
          write: false,
          result: syncResult({
            ok: false,
            source: "collected_notes",
            totalActive: activeCount(bucket),
            code: httpCode(status),
          }),
        };
      } else {
        const parsed = tier2Body(await readJson(queried.response));
        if (!parsed) {
          return {
            write: false,
            result: syncResult({
              ok: false,
              source: "collected_notes",
              totalActive: activeCount(bucket),
              code: "invalid_payload",
            }),
          };
        }
        const applied = applyRecords(bucket.entries, parsed.notes, now, "collected");
        if (parsed.nextSince !== undefined) bucket.nextSince = parsed.nextSince;
        bucket.hydratedAt = now;
        bucket.lastBackendSyncAt = now;
        bucket.tier2UnsupportedAt = 0;
        return {
          result: syncResult({
            ok: true,
            source: "collected_notes",
            added: applied.added,
            totalActive: activeCount(bucket),
            code: "ok",
          }),
        };
      }
    }

    const collected = [];
    const pages = pageLimit(opts);
    for (let page = 0; page < pages; page += 1) {
      if (opts.signal?.aborted) {
        const applied = applyRecords(bucket.entries, collected, now, "collected");
        return {
          result: syncResult({
            ok: false,
            source: "crm_captures",
            added: applied.added,
            totalActive: activeCount(bucket),
            code: "aborted",
          }),
        };
      }
      const params = new URLSearchParams({
        platform: "xiaohongshu",
        limit: String(CAPTURE_PAGE_SIZE),
        offset: String(page * CAPTURE_PAGE_SIZE),
        sort: "capturedAt",
      });
      const fetched = await fetchTimed(fetchFn, joinUrl(scope.baseUrl, `${CAPTURES_PATH}?${params}`), {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: buildHeaders(scope.industryCode, false),
      }, opts);
      if (fetched.error) {
        const applied = applyRecords(bucket.entries, collected, now, "collected");
        return {
          result: syncResult({
            ok: false,
            source: "crm_captures",
            added: applied.added,
            totalActive: activeCount(bucket),
            code: fetched.error,
          }),
        };
      }
      const status = Number(fetched.response?.status);
      if (status !== 200) {
        const applied = applyRecords(bucket.entries, collected, now, "collected");
        return {
          result: syncResult({
            ok: false,
            source: "crm_captures",
            added: applied.added,
            totalActive: activeCount(bucket),
            code: httpCode(status),
          }),
        };
      }
      const items = captureItems(await readJson(fetched.response));
      if (!items) {
        const applied = applyRecords(bucket.entries, collected, now, "collected");
        return {
          result: syncResult({
            ok: false,
            source: "crm_captures",
            added: applied.added,
            totalActive: activeCount(bucket),
            code: "invalid_payload",
          }),
        };
      }
      collected.push(...captureRecords(items, now));
      if (items.length < CAPTURE_PAGE_SIZE) break;
    }
    const applied = applyRecords(bucket.entries, collected, now, "collected");
    bucket.hydratedAt = now;
    bucket.lastBackendSyncAt = now;
    return {
      result: syncResult({
        ok: true,
        source: "crm_captures",
        added: applied.added,
        totalActive: activeCount(bucket),
        code: "ok",
      }),
    };
  });
}

export async function syncXhsNoteLedgerFromBackend(opts = {}) {
  try {
    const store = storageStore(opts.storage);
    return await withLock(store, XHS_NOTE_LEDGER_KEY, () => syncUnlocked(opts, store));
  } catch {
    return syncResult({ ok: false, source: "error", added: 0, totalActive: 0, code: "network" });
  }
}

function pushNotes(raw, now) {
  const notes = [];
  const seen = new Set();
  for (const record of listRecords(raw, now, "collected")) {
    if (seen.has(record.noteId) || notes.length >= PUSH_LIMIT) continue;
    seen.add(record.noteId);
    notes.push({ noteId: record.noteId, status: record.status, at: record.at });
  }
  return notes;
}

async function pushUnlocked(records, opts, store) {
  const now = timeOf(opts);
  const scope = resolveScope(opts);
  const notes = pushNotes(records, now);
  if (!notes.length) return pushResult({ ok: true, synced: 0, code: "empty" });
  const doc = await readDoc(store, XHS_NOTE_LEDGER_KEY);
  const existing = doc.buckets[scope.scopeKey];
  const bucket = sanitizeBucket(existing, now);
  if (!scope.canSyncBackend || !scope.baseUrl) return pushResult({ code: "sync_disabled" });
  if (tier2UnsupportedFresh(bucket, now)) return pushResult({ code: "endpoint_not_available" });
  let allowed = false;
  try {
    allowed = await hasHostPermission(scope.baseUrl, opts.requestPermission);
  } catch {
    allowed = false;
  }
  if (!allowed) return pushResult({ code: "permission_denied" });
  const fetchFn = resolveFetch(opts);
  if (!fetchFn) return pushResult({ code: "network" });
  if (opts.signal?.aborted) return pushResult({ code: "aborted" });
  const fetched = await fetchTimed(fetchFn, joinUrl(scope.baseUrl, TIER2_RECORD_PATH), {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    redirect: "error",
    headers: buildHeaders(scope.industryCode, true),
    body: JSON.stringify({ notes }),
  }, opts);
  if (fetched.error) return pushResult({ code: fetched.error });
  const status = Number(fetched.response?.status);
  if (status === 404) {
    bucket.tier2UnsupportedAt = now;
    bucket.touchedAt = now;
    doc.buckets[scope.scopeKey] = bucket;
    capBuckets(doc, scope.scopeKey);
    try {
      if (store) await writeLedger(store, doc);
    } catch { /* still report the endpoint gap */ }
    return pushResult({ code: "endpoint_not_available" });
  }
  if (status !== 200 && status !== 201) return pushResult({ code: httpCode(status) });
  const json = await readJson(fetched.response);
  if (json && json.ok === false) return pushResult({ code: "rejected" });
  const reported = Number(json?.data?.synced ?? json?.synced);
  const synced = Number.isFinite(reported) && reported >= 0 ? Math.min(Math.floor(reported), notes.length) : notes.length;
  return pushResult({ ok: true, synced, code: "ok" });
}

export async function pushXhsNotesToBackend(records, opts = {}) {
  try {
    const store = storageStore(opts.storage);
    return await withLock(store, XHS_NOTE_LEDGER_KEY, () => pushUnlocked(records, opts, store));
  } catch {
    return pushResult({ code: "network" });
  }
}
