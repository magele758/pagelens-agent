// Cross-run Xiaohongshu note dedup ledger, CRM hydration, and keyword rotation.
// Scope keys isolate enterprise / personal / local buckets. Payloads never include
// note URLs, xsec_token, or titles.

import { gatewayOriginPattern } from "../../lib/flow-release/contract.js";
import { normalizeCrmBaseUrl } from "./crm-upload.js";
import { extractNoteId, XHS_SEARCH_SORT_ROTATION } from "./routes.js";

export const XHS_NOTE_LEDGER_KEY = "pagelens.xhs.noteLedger.v1";
export const XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY = "pagelens.xhs.noteLedger.clearEpochs.v1";
export const XHS_KEYWORD_STATE_KEY = "pagelens.xhs.keywordState.v1";
export const XHS_DEDUP_PREF_KEY = "pagelens.xhs.dedupPref.v1";

export const NOTE_LEDGER_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const NOTE_LEDGER_FAILED_TTL_MS = 24 * 60 * 60 * 1000;
export const NOTE_LEDGER_MAX_ENTRIES = 5000;
export const NOTE_LEDGER_HYDRATE_COOLDOWN_MS = 5 * 60 * 1000;
export const NOTE_LEDGER_CRM_DISABLED_COOLDOWN_MS = NOTE_LEDGER_HYDRATE_COOLDOWN_MS;

export const NOTE_STATUS_STRENGTH = Object.freeze({
  failed: 1,
  skipped: 2,
  collected: 3,
});

const MAX_SCOPE_BUCKETS = 16;
const MAX_CLEAR_EPOCH_ENTRIES = 64;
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

const LOCKS_SYMBOL = Symbol.for("pagelens.xhs.noteLedger.locks.v1");
const CLEAR_EPOCHS_SYMBOL = Symbol.for("pagelens.xhs.noteLedger.clearEpochs.v1");
const IDENTITY_PATH = "/api/identity";

function lockState() {
  const existing = globalThis[LOCKS_SYMBOL];
  if (existing?.tails instanceof Map) return existing;
  const created = { tails: new Map() };
  globalThis[LOCKS_SYMBOL] = created;
  return created;
}

function clearEpochMemory() {
  const existing = globalThis[CLEAR_EPOCHS_SYMBOL];
  if (existing && typeof existing === "object" && existing.map instanceof Map) return existing;
  const created = { map: new Map(), seq: 0, floor: 0 };
  if (existing instanceof Map) {
    for (const [k, v] of existing.entries()) {
      const epoch = validEpochNumber(v);
      if (epoch > 0) {
        created.map.set(k, epoch);
        if (epoch > created.seq) created.seq = epoch;
      }
    }
  }
  globalThis[CLEAR_EPOCHS_SYMBOL] = created;
  return created;
}

/* ---------- storage (chrome area + map mocks, runtime.js:71-108) ---------- */

function storageStore(storage) {
  if (storage instanceof Map) return storage;
  if (storage?.local && typeof storage.local.get === "function") return storage.local;
  if (storage && typeof storage.get === "function") return storage;
  const chromeStore = globalThis.chrome?.storage?.local;
  if (chromeStore && typeof chromeStore.get === "function") return chromeStore;
  return null;
}

function isMapLikeStore(store) {
  return store instanceof Map || (typeof store.delete === "function"
    && typeof store.remove !== "function" && store.set?.length >= 2);
}

function isKeyValueStore(store) {
  // Some callers supply only get(key) and set(key, value).
  return isMapLikeStore(store) || (typeof store.remove !== "function" && typeof store.clear !== "function"
    && store.get.length < 2 && store.set?.length >= 2);
}

function callStorageCallback(store, fn, arg) {
  return new Promise((resolve, reject) => {
    fn.call(store, arg, value => {
      const reason = globalThis.chrome?.runtime?.lastError;
      if (reason) reject(new Error(reason.message || String(reason)));
      else resolve(value);
    });
  });
}

async function callStorageArea(store, method, arg) {
  const fn = store[method];
  if (fn.length >= 2) return callStorageCallback(store, fn, arg);
  // Chromium's zero-arity bindings return a Promise when the callback is omitted.
  const result = fn.call(store, arg);
  if (method === "get" && result === undefined) return callStorageCallback(store, fn, arg);
  return result;
}

async function getStored(store, key) {
  if (!store || typeof store.get !== "function") return null;
  const keyed = isKeyValueStore(store);
  const items = keyed ? await store.get(key) : await callStorageArea(store, "get", key);
  if (items && Object.prototype.hasOwnProperty.call(items, key)) return items[key];
  return keyed ? items : null;
}

async function readStored(store, key) {
  try {
    return await getStored(store, key);
  } catch {
    return null;
  }
}

async function writeStored(store, key, value) {
  if (!store || typeof store.set !== "function") return;
  if (isKeyValueStore(store)) {
    await store.set(key, value);
    return;
  }
  await callStorageArea(store, "set", { [key]: value });
}

function ledgerStorageKey(scopeKey) {
  return `${XHS_NOTE_LEDGER_KEY}:${scopeKey}`;
}

function keywordStorageKey(scopeKey) {
  return `${XHS_KEYWORD_STATE_KEY}:${scopeKey}`;
}

async function withWebLock(storageKey, fn) {
  let locks = null;
  try {
    locks = globalThis.navigator?.locks;
  } catch {
    locks = null;
  }
  if (!locks || typeof locks.request !== "function") return fn();
  let started = false;
  try {
    return await locks.request(storageKey, () => {
      started = true;
      return fn();
    });
  } catch (error) {
    if (started) throw error;
    return fn();
  }
}

function withLock(namespace, fn) {
  const { tails } = lockState();
  const prev = tails.get(namespace) || Promise.resolve();
  const run = prev.then(() => withWebLock(namespace, fn));
  tails.set(namespace, run.then(() => {}, () => {}));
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

function activeFlowReleaseStatus(status) {
  if (!status || typeof status !== "object" || status.enabled === false) return null;
  return status;
}

function resolveBaseUrl(opts = {}) {
  const settings = opts.settings && typeof opts.settings === "object" ? opts.settings : null;
  const flowStatus = activeFlowReleaseStatus(opts.flowReleaseStatus);
  const candidates = [flowStatus?.baseUrl, settings?.crmBaseUrl, opts.baseUrl];
  for (const candidate of candidates) {
    const clean = normalizeCrmBaseUrl(candidate);
    if (clean) return clean;
  }
  return "";
}

export function resolveXhsDedupScope(opts = {}) {
  const flowStatus = activeFlowReleaseStatus(opts.flowReleaseStatus);
  const baseUrl = resolveBaseUrl(opts);
  let gatewayOrigin = "";
  if (baseUrl) {
    try {
      gatewayOrigin = new URL(baseUrl).origin;
    } catch {
      gatewayOrigin = "";
    }
  }
  const flowBaseUrl = normalizeCrmBaseUrl(flowStatus?.baseUrl);
  const identity = flowStatus?.identity;
  const source = identity && typeof identity === "object" ? identity : {};
  const tenantId = fieldText(source.tenantId);
  const userId = fieldText(source.userId);
  const identify = fieldText(source.identify);
  const edition = fieldText(source.edition);
  const industryCode = flowStatus && flowBaseUrl && baseUrl === flowBaseUrl
    ? readIndustryCode(flowStatus)
    : "";
  const usableBase = gatewayOrigin ? baseUrl : "";
  let scopeKey;
  if (identify === "1" && tenantId && tenantId !== "0") scopeKey = `ent:${gatewayOrigin}:${tenantId}:${userId || "0"}:${edition || "0"}`;
  else if (tenantId || userId) scopeKey = `usr:${gatewayOrigin}:${tenantId || "0"}:${userId || "0"}:${identify || "0"}:${edition || "0"}`;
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
    edition,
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
    crmDisabledAt: 0,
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
  bucket.crmDisabledAt = nonNeg(raw.crmDisabledAt);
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

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function removeStored(store, key) {
  if (!store) return;
  if (isMapLikeStore(store)) {
    await store.delete(key);
    return;
  }
  if (typeof store.remove === "function") {
    await callStorageArea(store, "remove", key);
    return;
  }
  await writeStored(store, key, undefined);
}

async function listStoredKeys(store) {
  if (!store) return [];
  if (isMapLikeStore(store) && typeof store.keys === "function") {
    const keys = await store.keys();
    return [...keys].filter(key => typeof key === "string");
  }
  if (typeof store.get !== "function") return [];
  try {
    const all = isKeyValueStore(store) ? await store.get(null) : await callStorageArea(store, "get", null);
    if (!all || typeof all !== "object" || Array.isArray(all)) return [];
    return Object.keys(all);
  } catch {
    return [];
  }
}

function parseStored(raw) {
  if (typeof raw === "string") return safeJson(raw);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

function ownBucket(doc, scopeKey) {
  const buckets = doc?.buckets;
  if (!buckets || typeof buckets !== "object" || Array.isArray(buckets)) return null;
  if (!Object.prototype.hasOwnProperty.call(buckets, scopeKey)) return null;
  return buckets[scopeKey];
}

async function readScopeBucket(store, scopeKey, now) {
  const empty = { bucket: emptyBucket(now), existed: false, pruned: false };
  if (!store) return empty;
  const directRaw = await readStored(store, ledgerStorageKey(scopeKey));
  if (directRaw != null) {
    const parsed = parseStored(directRaw);
    const bucket = sanitizeBucket(parsed, now);
    return { bucket, existed: true, pruned: bucketWasPruned(parsed, bucket) };
  }
  const legacyBucket = ownBucket(parseStored(await readStored(store, XHS_NOTE_LEDGER_KEY)), scopeKey);
  if (legacyBucket == null) return empty;
  const bucket = sanitizeBucket(legacyBucket, now);
  return { bucket, existed: true, pruned: bucketWasPruned(legacyBucket, bucket) };
}

async function stripLegacyField(store, docKey, field, scopeKey) {
  const parsed = parseStored(await getStored(store, docKey));
  const table = parsed?.[field];
  if (!table || typeof table !== "object" || Array.isArray(table)) return;
  if (!Object.prototype.hasOwnProperty.call(table, scopeKey)) return;
  const next = { ...table };
  delete next[scopeKey];
  if (Object.keys(next).length === 0) await removeStored(store, docKey);
  else await writeStored(store, docKey, { v: 1, [field]: next });
}

async function writeScopeBucket(store, scopeKey, bucket) {
  if (!store) return;
  await writeStored(store, ledgerStorageKey(scopeKey), cloneData({
    v: 1,
    entries: bucket.entries,
    hydratedAt: bucket.hydratedAt || 0,
    lastBackendSyncAt: bucket.lastBackendSyncAt || 0,
    nextSince: bucket.nextSince || "",
    tier2UnsupportedAt: bucket.tier2UnsupportedAt || 0,
    crmDisabledAt: bucket.crmDisabledAt || 0,
    touchedAt: bucket.touchedAt || 0,
  }));
  await stripLegacyField(store, XHS_NOTE_LEDGER_KEY, "buckets", scopeKey);
}

async function removeScopeBucket(store, scopeKey) {
  if (!store) return;
  // Remove the fallback before deleting the current bucket.
  await stripLegacyField(store, XHS_NOTE_LEDGER_KEY, "buckets", scopeKey);
  await removeStored(store, ledgerStorageKey(scopeKey));
}

function validEpochScopeKey(scopeKey) {
  if (typeof scopeKey !== "string" || !scopeKey || isDangerousKey(scopeKey)) return "";
  return scopeKey;
}

function validEpochNumber(value) {
  if (typeof value !== "number") return 0;
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function parseClearEpochs(raw) {
  const parsed = parseStored(raw);
  const epochs = Object.create(null);
  const order = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { seq: 0, floor: 0, epochs, order };
  }
  const floor = validEpochNumber(parsed.floor);
  let seq = Math.max(validEpochNumber(parsed.seq), floor);
  const source = parsed.epochs && typeof parsed.epochs === "object" && !Array.isArray(parsed.epochs)
    ? parsed.epochs
    : parsed;
  const seen = new Set();
  if (Array.isArray(parsed.order)) {
    for (const rawKey of parsed.order) {
      if (typeof rawKey !== "string" || !rawKey || isDangerousKey(rawKey) || seen.has(rawKey)) continue;
      if (!Object.hasOwn(source, rawKey)) continue;
      const epoch = validEpochNumber(source[rawKey]);
      if (epoch <= 0) continue;
      epochs[rawKey] = epoch;
      if (epoch > seq) seq = epoch;
      order.push(rawKey);
      seen.add(rawKey);
    }
  }
  for (const key of Object.keys(source)) {
    if (!key || isDangerousKey(key) || seen.has(key)) continue;
    if (!Object.hasOwn(source, key)) continue;
    if (source === parsed && (key === "v" || key === "order" || key === "seq" || key === "floor")) continue;
    const epoch = validEpochNumber(source[key]);
    if (epoch <= 0) continue;
    epochs[key] = epoch;
    if (epoch > seq) seq = epoch;
    order.push(key);
    seen.add(key);
  }
  return { seq, floor, epochs, order };
}

function serializeClearEpochs(epochs, order, seq = 0, floor = 0) {
  const valid = [];
  const seen = new Set();
  for (const key of order) {
    if (typeof key !== "string" || !key || isDangerousKey(key) || seen.has(key)) continue;
    if (!Object.hasOwn(epochs, key)) continue;
    if (validEpochNumber(epochs[key]) <= 0) continue;
    seen.add(key);
    valid.push(key);
  }
  let nextFloor = validEpochNumber(floor);
  let trimmedOrder = valid;
  if (valid.length > MAX_CLEAR_EPOCH_ENTRIES) {
    const cut = valid.length - MAX_CLEAR_EPOCH_ENTRIES;
    for (let i = 0; i < cut; i += 1) {
      nextFloor = Math.max(nextFloor, validEpochNumber(epochs[valid[i]]));
    }
    trimmedOrder = valid.slice(cut);
  }
  let nextSeq = Math.max(validEpochNumber(seq), nextFloor);
  const outEpochs = Object.create(null);
  for (const key of trimmedOrder) {
    const epoch = validEpochNumber(epochs[key]);
    outEpochs[key] = epoch;
    if (epoch > nextSeq) nextSeq = epoch;
  }
  return cloneData({ v: 1, seq: nextSeq, floor: nextFloor, epochs: outEpochs, order: trimmedOrder });
}

function setClearEpochMemory(key, epoch) {
  const mem = clearEpochMemory();
  mem.map.delete(key);
  mem.map.set(key, epoch);
  if (epoch > mem.seq) mem.seq = epoch;
  while (mem.map.size > MAX_CLEAR_EPOCH_ENTRIES * 4) {
    const oldest = mem.map.keys().next().value;
    if (oldest === undefined) break;
    const oldestEpoch = validEpochNumber(mem.map.get(oldest));
    if (oldestEpoch > mem.floor) mem.floor = oldestEpoch;
    mem.map.delete(oldest);
  }
}

async function readClearEpochsDoc(store) {
  if (!store || typeof store.get !== "function") {
    return { ok: false, seq: 0, floor: 0, epochs: Object.create(null), order: [] };
  }
  try {
    const raw = await getStored(store, XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY);
    return { ok: true, ...parseClearEpochs(raw) };
  } catch {
    return { ok: false, seq: 0, floor: 0, epochs: Object.create(null), order: [] };
  }
}

async function readClearEpochState(store, scopeKey) {
  const key = validEpochScopeKey(scopeKey);
  if (!key) return { ok: true, epoch: 0 };
  const mem = clearEpochMemory();
  const memEpoch = mem.map.has(key)
    ? validEpochNumber(mem.map.get(key))
    : validEpochNumber(mem.floor);
  if (!store || typeof store.get !== "function") return { ok: true, epoch: memEpoch };
  const { ok, floor, epochs } = await readClearEpochsDoc(store);
  if (!ok) return { ok: false, epoch: memEpoch };
  const storedEpoch = Object.hasOwn(epochs, key)
    ? validEpochNumber(epochs[key])
    : validEpochNumber(floor);
  return { ok: true, epoch: Math.max(storedEpoch, memEpoch) };
}

async function readClearEpoch(store, scopeKey) {
  return (await readClearEpochState(store, scopeKey)).epoch;
}

async function bumpClearEpoch(store, scopeKey) {
  const key = validEpochScopeKey(scopeKey);
  if (!key) return 0;
  const mem = clearEpochMemory();
  const writable = Boolean(store && typeof store.set === "function");
  const readable = Boolean(store && typeof store.get === "function");
  const { ok, seq, floor, epochs, order } = await readClearEpochsDoc(store);
  if (writable && readable && !ok) {
    throw new Error("无法读取去重清理标记，已取消清空以防止跨上下文恢复旧记录。");
  }
  const storedEpoch = ok
    ? (Object.hasOwn(epochs, key) ? validEpochNumber(epochs[key]) : validEpochNumber(floor))
    : 0;
  const memEpoch = mem.map.has(key) ? validEpochNumber(mem.map.get(key)) : validEpochNumber(mem.floor);
  const next = Math.max(seq, floor, storedEpoch, mem.seq, mem.floor, memEpoch) + 1;
  if (writable) {
    epochs[key] = next;
    const nextOrder = order.filter(item => item !== key);
    nextOrder.push(key);
    const payload = serializeClearEpochs(epochs, nextOrder, next, Math.max(floor, mem.floor));
    if (payload) await writeStored(store, XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY, payload);
  }
  setClearEpochMemory(key, next);
  return next;
}

async function capPrefixedScopes(store, prefix, keepScopeKey) {
  const keys = (await listStoredKeys(store)).filter(key => key.startsWith(prefix));
  if (keys.length <= MAX_SCOPE_BUCKETS) return;
  const keep = `${prefix}${keepScopeKey}`;
  const ranked = [];
  for (const key of keys) {
    if (key === keep) continue;
    const raw = parseStored(await readStored(store, key));
    ranked.push([key, nonNeg(raw?.touchedAt)]);
  }
  ranked.sort((left, right) => (left[1] - right[1]) || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  let size = keys.length;
  for (const [key] of ranked) {
    if (size <= MAX_SCOPE_BUCKETS) break;
    const scopeKey = key.slice(prefix.length);
    if (prefix === `${XHS_NOTE_LEDGER_KEY}:`) await stripLegacyField(store, XHS_NOTE_LEDGER_KEY, "buckets", scopeKey);
    if (prefix === `${XHS_KEYWORD_STATE_KEY}:`) await stripLegacyField(store, XHS_KEYWORD_STATE_KEY, "scopes", scopeKey);
    await removeStored(store, key);
    size -= 1;
  }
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
    crmDisabledAt: bucket.crmDisabledAt || 0,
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
    crmDisabledAt: 0,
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

function mergeEntryMaps(base, incoming, now) {
  const entries = {};
  const absorb = (id, entry) => {
    if (!entry || !NOTE_ID_RE.test(id) || isDangerousKey(id)) return;
    mergeOne(entries, { noteId: id, status: entry.status, at: entry.at }, now);
  };
  for (const [id, entry] of Object.entries(base || {})) absorb(id, entry);
  for (const [id, entry] of Object.entries(incoming || {})) absorb(id, entry);
  evictOldest(entries, NOTE_LEDGER_MAX_ENTRIES);
  return entries;
}

function mergeBucketState(base, incoming, now, flags = {}) {
  const bucket = emptyBucket(now);
  bucket.entries = mergeEntryMaps(base?.entries, incoming?.entries, now);
  bucket.hydratedAt = Math.max(nonNeg(base?.hydratedAt), nonNeg(incoming?.hydratedAt));
  bucket.lastBackendSyncAt = Math.max(nonNeg(base?.lastBackendSyncAt), nonNeg(incoming?.lastBackendSyncAt));
  if (flags.clearTier2) bucket.tier2UnsupportedAt = 0;
  else if (flags.tier2UnsupportedAt != null) bucket.tier2UnsupportedAt = nonNeg(flags.tier2UnsupportedAt);
  else bucket.tier2UnsupportedAt = Math.max(nonNeg(base?.tier2UnsupportedAt), nonNeg(incoming?.tier2UnsupportedAt));
  if (flags.clearCrmDisabled) bucket.crmDisabledAt = 0;
  else if (flags.crmDisabledAt != null) bucket.crmDisabledAt = nonNeg(flags.crmDisabledAt);
  else bucket.crmDisabledAt = Math.max(nonNeg(base?.crmDisabledAt), nonNeg(incoming?.crmDisabledAt));
  if (flags.nextSince !== undefined) bucket.nextSince = flags.nextSince || "";
  else bucket.nextSince = base?.nextSince || incoming?.nextSince || "";
  bucket.touchedAt = now;
  return bucket;
}

async function mutateBucket(opts, store, mutator) {
  const now = timeOf(opts);
  const scope = resolveScope(opts);
  const loaded = await readScopeBucket(store, scope.scopeKey, now);
  const bucket = loaded.bucket;
  const outcome = await mutator({ now, scope, bucket, existed: loaded.existed, pruned: loaded.pruned });
  if (outcome?.remove) {
    if (loaded.existed) await removeScopeBucket(store, scope.scopeKey);
    return outcome.result;
  }
  const shouldWrite = outcome?.write !== false || loaded.pruned;
  if (shouldWrite) {
    const fresh = await readScopeBucket(store, scope.scopeKey, now);
    const merged = mergeBucketState(fresh.bucket, bucket, now);
    merged.touchedAt = now;
    await writeScopeBucket(store, scope.scopeKey, merged);
    await capPrefixedScopes(store, `${XHS_NOTE_LEDGER_KEY}:`, scope.scopeKey);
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
  return withLock(XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ scope: active, bucket, existed }) => {
    if (!existed) return { write: false, result: emptyView(active.scopeKey) };
    return { result: viewOf(bucket, active) };
  }));
}

export async function recordXhsNotesToLedger(records, opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ now, scope: active, bucket, existed }) => {
    const applied = applyRecords(bucket.entries, records, now, "collected");
    if (!existed && applied.added === 0 && applied.updated === 0) {
      return {
        write: false,
        result: { added: 0, updated: 0, totalActive: 0, entries: {} },
      };
    }
    const view = viewOf(bucket, active);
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
  return withLock(XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, async ({ scope, bucket, existed }) => {
    await bumpClearEpoch(store, scope.scopeKey);
    if (!existed) return { write: false, result: { cleared: 0 } };
    return { remove: true, result: { cleared: Object.keys(bucket.entries).length } };
  }));
}

export async function getXhsNoteLedgerStats(opts = {}) {
  const store = storageStore(opts.storage);
  return withLock(XHS_NOTE_LEDGER_KEY, () => mutateBucket(opts, store, ({ scope: active, bucket, existed }) => {
    if (!existed) return { write: false, result: statsOf(emptyView(active.scopeKey)) };
    return { write: false, result: statsOf(viewOf(bucket, active)) };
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

async function readKeywordRaw(store, scopeKey) {
  const direct = await readStored(store, keywordStorageKey(scopeKey));
  if (direct != null) return direct;
  const legacy = parseStored(await readStored(store, XHS_KEYWORD_STATE_KEY));
  const scopes = legacy?.scopes;
  if (!scopes || typeof scopes !== "object" || Array.isArray(scopes)) return null;
  if (!Object.prototype.hasOwnProperty.call(scopes, scopeKey)) return null;
  return scopes[scopeKey];
}

export async function loadXhsKeywordRotationState(opts = {}) {
  const store = storageStore(opts.storage);
  const scope = resolveScope(opts);
  return withLock(XHS_KEYWORD_STATE_KEY, async () => {
    if (!store) return emptyRotation();
    const raw = await readKeywordRaw(store, scope.scopeKey);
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
  const scope = resolveScope(opts);
  return withLock(XHS_KEYWORD_STATE_KEY, async () => {
    try {
      await writeStored(store, keywordStorageKey(scope.scopeKey), {
        v: 1,
        keywords: normalized.keywords,
        setOffsets: normalized.setOffsets,
        touchedAt: now,
      });
      await stripLegacyField(store, XHS_KEYWORD_STATE_KEY, "scopes", scope.scopeKey);
      await capPrefixedScopes(store, `${XHS_KEYWORD_STATE_KEY}:`, scope.scopeKey);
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

function swallow(promise) {
  if (promise && typeof promise.then === "function") promise.then(() => {}, () => {});
}

function cancelBody(response, reader) {
  try {
    if (reader) swallow(reader.cancel());
  } catch { /* the reader may already be closed */ }
  try {
    swallow(response?.body?.cancel?.());
  } catch { /* the body may already be locked or closed */ }
}

async function readResponseText(response, onReader) {
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    onReader(reader);
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (value) text += decoder.decode(value, { stream: !done });
      if (done) break;
    }
    text += decoder.decode();
    return text;
  }
  if (response && typeof response.text === "function") return response.text();
  return "";
}

function readJsonBody(response, deadline) {
  let reader = null;
  const stop = () => cancelBody(response, reader);
  const aborted = new Promise(resolve => {
    const fail = () => {
      stop();
      resolve({ error: deadline.timedOut() ? "timeout" : "aborted" });
    };
    if (deadline.signal.aborted) fail();
    else deadline.signal.addEventListener("abort", fail, { once: true });
  });
  const read = (async () => {
    try {
      const text = await readResponseText(response, active => {
        reader = active;
      });
      if (!text) return { value: null };
      try {
        return { value: JSON.parse(text) };
      } catch {
        return { value: null };
      }
    } catch (error) {
      stop();
      if (deadline.timedOut() || error?.name === "TimeoutError") return { error: "timeout" };
      if (deadline.signal.aborted || error?.name === "AbortError") {
        return { error: deadline.timedOut() ? "timeout" : "aborted" };
      }
      return { value: null };
    }
  })();
  return Promise.race([read, aborted]);
}

async function fetchJsonTimed(fetchFn, url, init, opts, responseError) {
  if (opts.signal?.aborted) return { error: "aborted" };
  const deadline = openDeadline(opts.signal, timeoutOf(opts));
  let response = null;
  try {
    if (deadline.signal.aborted) return { error: deadline.timedOut() ? "timeout" : "aborted" };
    try {
      response = await fetchFn(url, { ...init, signal: deadline.signal });
    } catch (error) {
      cancelBody(response);
      if (opts.signal?.aborted && !deadline.timedOut()) return { error: "aborted" };
      if (deadline.timedOut() || error?.name === "TimeoutError") return { error: "timeout" };
      if (error?.name === "AbortError" || deadline.signal.aborted) {
        return { error: deadline.timedOut() ? "timeout" : "aborted" };
      }
      return { error: "network" };
    }
    if (deadline.signal.aborted) {
      cancelBody(response);
      return { error: deadline.timedOut() ? "timeout" : "aborted" };
    }
    const rejected = responseError?.(response);
    if (rejected) {
      cancelBody(response);
      return { error: rejected };
    }
    const body = await readJsonBody(response, deadline);
    if (body.error) return { error: body.error, response };
    return { response, json: body.value };
  } finally {
    deadline.close();
  }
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

function crmDisabledFresh(bucket, now) {
  return bucket.crmDisabledAt > 0 && now - bucket.crmDisabledAt < NOTE_LEDGER_CRM_DISABLED_COOLDOWN_MS;
}

function activeCount(bucket) {
  return Object.keys(bucket.entries).length;
}

function isUnauthorizedCode(value) {
  return fieldText(value) === "-702";
}

function isNegativeCode(value) {
  if (typeof value === "number") return Number.isFinite(value) && value < 0;
  return /^-\d+$/u.test(fieldText(value));
}

function gatewayRejected(body) {
  return body?.ok === false || body?.success === false || Boolean(body?.error) || isNegativeCode(body?.code);
}

function parseLiveIdentity(source) {
  return {
    tenantId: fieldText(source.tenantId),
    userId: fieldText(source.userId),
    identify: fieldText(source.identify),
    edition: fieldText(source.edition ?? source.clientType),
  };
}

function identityMatches(scope, live) {
  if (!live.tenantId && !live.userId) return false;
  if ((scope.edition || live.edition) && live.edition !== scope.edition) return false;
  if (scope.identify === "1" && scope.tenantId && scope.tenantId !== "0") {
    if (live.identify !== "1" || live.tenantId !== scope.tenantId) return false;
    if (scope.userId && live.userId !== scope.userId) return false;
    return true;
  }
  return live.tenantId === scope.tenantId && live.userId === scope.userId && live.identify === scope.identify;
}

function identityResponseError(response) {
  const status = Number(response?.status) || 0;
  if (status === 403) return "unauthorized";
  if (status < 200 || status >= 300) return httpCode(status);
  const contentType = response?.headers?.get?.("content-type");
  return /text\/html/iu.test(contentType || "") ? "rejected" : "";
}

async function verifyLiveGatewayIdentity(fetchFn, scope, opts = {}) {
  if (typeof fetchFn !== "function" || !scope?.baseUrl) return { ok: false, code: "network" };
  if (opts.signal?.aborted) return { ok: false, code: "aborted" };
  const fetched = await fetchJsonTimed(fetchFn, joinUrl(scope.baseUrl, IDENTITY_PATH), {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    redirect: "error",
    headers: buildHeaders(scope.industryCode, false),
  }, opts, identityResponseError);
  if (fetched.error) return { ok: false, code: fetched.error };
  const json = fetched.json;
  if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, code: "identity_mismatch" };
  const nested = json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : null;
  if (isUnauthorizedCode(json.code) || isUnauthorizedCode(nested?.code)) return { ok: false, code: "unauthorized" };
  if (gatewayRejected(json) || gatewayRejected(nested)) return { ok: false, code: "rejected" };
  const live = parseLiveIdentity({ ...json, ...nested });
  if (!identityMatches(scope, live)) return { ok: false, code: "identity_mismatch" };
  return { ok: true, live };
}

async function safePermission(baseUrl, requestPermission) {
  try {
    return await hasHostPermission(baseUrl, requestPermission);
  } catch {
    return false;
  }
}

async function commitHydration(store, scope, now, patch, clearEpoch) {
  return withLock(XHS_NOTE_LEDGER_KEY, async () => {
    if (clearEpoch != null) {
      const current = await readClearEpochState(store, scope.scopeKey);
      if (!current.ok || current.epoch !== clearEpoch) {
        return {
          abortedByClear: true,
          added: 0,
          totalActive: activeCount((await readScopeBucket(store, scope.scopeKey, now)).bucket),
        };
      }
    }
    const loaded = await readScopeBucket(store, scope.scopeKey, now);
    const bucket = loaded.bucket;
    const applied = applyRecords(bucket.entries, patch.records || [], now, "collected");
    if (patch.hydratedAt != null) bucket.hydratedAt = patch.hydratedAt;
    if (patch.lastBackendSyncAt != null) bucket.lastBackendSyncAt = patch.lastBackendSyncAt;
    if (patch.clearTier2) bucket.tier2UnsupportedAt = 0;
    else if (patch.tier2UnsupportedAt != null) bucket.tier2UnsupportedAt = patch.tier2UnsupportedAt;
    if (patch.clearCrmDisabled) bucket.crmDisabledAt = 0;
    else if (patch.crmDisabledAt != null) bucket.crmDisabledAt = patch.crmDisabledAt;
    if (patch.nextSince !== undefined) bucket.nextSince = patch.nextSince;
    const fresh = await readScopeBucket(store, scope.scopeKey, now);
    const merged = mergeBucketState(fresh.bucket, bucket, now, {
      clearTier2: patch.clearTier2 === true,
      tier2UnsupportedAt: patch.clearTier2 ? null : patch.tier2UnsupportedAt,
      clearCrmDisabled: patch.clearCrmDisabled === true,
      crmDisabledAt: patch.clearCrmDisabled ? null : patch.crmDisabledAt,
      nextSince: patch.nextSince,
    });
    merged.touchedAt = now;
    await writeScopeBucket(store, scope.scopeKey, merged);
    await capPrefixedScopes(store, `${XHS_NOTE_LEDGER_KEY}:`, scope.scopeKey);
    return { abortedByClear: false, added: applied.added, totalActive: activeCount(merged) };
  });
}

async function hydrateFromBackend(fetchFn, scope, bucket, opts, now) {
  let discoveredTier2Gap = false;
  let useCaptures = tier2UnsupportedFresh(bucket, now);
  if (!useCaptures) {
    const payload = { limit: TIER2_QUERY_LIMIT };
    if (bucket.nextSince) payload.since = bucket.nextSince;
    const queried = await fetchJsonTimed(fetchFn, joinUrl(scope.baseUrl, TIER2_QUERY_PATH), {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: buildHeaders(scope.industryCode, true),
      body: JSON.stringify(payload),
    }, opts);
    if (queried.error) return { write: false, source: "collected_notes", code: queried.error };
    const status = Number(queried.response?.status) || 0;
    if (status === 404) {
      discoveredTier2Gap = true;
      useCaptures = true;
    } else if (status !== 200) {
      return { write: false, source: "collected_notes", code: httpCode(status) };
    } else {
      if (isUnauthorizedCode(queried.json?.code) || isUnauthorizedCode(queried.json?.data?.code)) {
        return { write: false, source: "collected_notes", code: "unauthorized" };
      }
      const parsed = tier2Body(queried.json);
      if (!parsed) return { write: false, source: "collected_notes", code: "invalid_payload" };
      return {
        write: true,
        ok: true,
        source: "collected_notes",
        code: "ok",
        records: parsed.notes,
        nextSince: parsed.nextSince,
        hydratedAt: now,
        lastBackendSyncAt: now,
        clearTier2: true,
        clearCrmDisabled: true,
      };
    }
  }

  const collected = [];
  const pages = pageLimit(opts);
  const gapPatch = discoveredTier2Gap ? { tier2UnsupportedAt: now } : {};
  for (let page = 0; page < pages; page += 1) {
    if (opts.signal?.aborted) {
      return {
        write: collected.length > 0 || discoveredTier2Gap,
        ok: false,
        source: "crm_captures",
        code: "aborted",
        records: collected,
        ...gapPatch,
      };
    }
    const params = new URLSearchParams({
      platform: "xiaohongshu",
      limit: String(CAPTURE_PAGE_SIZE),
      offset: String(page * CAPTURE_PAGE_SIZE),
      sort: "capturedAt",
    });
    const fetched = await fetchJsonTimed(fetchFn, joinUrl(scope.baseUrl, `${CAPTURES_PATH}?${params}`), {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: buildHeaders(scope.industryCode, false),
    }, opts);
    const failed = (code, extra = {}) => ({
      write: collected.length > 0 || discoveredTier2Gap || Boolean(extra.crmDisabledAt),
      ok: false,
      source: "crm_captures",
      code,
      records: collected,
      ...gapPatch,
      ...extra,
    });
    if (fetched.error) return failed(fetched.error);
    const status = Number(fetched.response?.status) || 0;
    if (status === 404 && page === 0) return failed(httpCode(status), { crmDisabledAt: now });
    if (status !== 200) return failed(httpCode(status));
    if (isUnauthorizedCode(fetched.json?.code) || isUnauthorizedCode(fetched.json?.data?.code)) {
      return failed("unauthorized");
    }
    const items = captureItems(fetched.json);
    if (!items) return failed("invalid_payload");
    collected.push(...captureRecords(items, now));
    if (items.length < CAPTURE_PAGE_SIZE) break;
  }
  return {
    write: true,
    ok: true,
    source: "crm_captures",
    code: "ok",
    records: collected,
    hydratedAt: now,
    lastBackendSyncAt: now,
    clearCrmDisabled: true,
    ...gapPatch,
  };
}

export async function syncXhsNoteLedgerFromBackend(opts = {}) {
  try {
    const store = storageStore(opts.storage);
    const scope = resolveScope(opts);
    const now = timeOf(opts);
    const { snap, clearEpoch } = await withLock(XHS_NOTE_LEDGER_KEY, async () => {
      const bucketSnap = await readScopeBucket(store, scope.scopeKey, now);
      const epoch = await readClearEpoch(store, scope.scopeKey);
      return { snap: bucketSnap, clearEpoch: epoch };
    });
    const totalActive = activeCount(snap.bucket);
    if (opts.signal?.aborted) {
      return syncResult({ ok: false, source: "skipped", totalActive, code: "aborted" });
    }
    const fresh = snap.existed && snap.bucket.hydratedAt > 0 && now - snap.bucket.hydratedAt < NOTE_LEDGER_HYDRATE_COOLDOWN_MS;
    if (!opts.force && fresh) {
      return syncResult({ ok: true, source: "cached", added: 0, totalActive, code: "cached" });
    }
    if (!scope.canSyncBackend || !scope.baseUrl) {
      return syncResult({ ok: false, source: "skipped", totalActive, code: "sync_disabled" });
    }
    if (!opts.force && snap.existed && crmDisabledFresh(snap.bucket, now)) {
      return syncResult({ ok: false, source: "crm_captures", added: 0, totalActive, code: "crm_disabled" });
    }
    if (!(await safePermission(scope.baseUrl, opts.requestPermission))) {
      return syncResult({ ok: false, source: "permission", totalActive, code: "permission_denied" });
    }
    const fetchFn = resolveFetch(opts);
    if (!fetchFn) return syncResult({ ok: false, source: "error", totalActive, code: "network" });
    const identity = await verifyLiveGatewayIdentity(fetchFn, scope, opts);
    if (!identity.ok) {
      return syncResult({
        ok: false,
        source: "identity",
        added: 0,
        totalActive,
        code: identity.code,
      });
    }
    const outcome = await hydrateFromBackend(fetchFn, scope, snap.bucket, opts, now);
    if (!outcome.write) {
      return syncResult({ ok: false, source: outcome.source, added: 0, totalActive, code: outcome.code });
    }
    const again = await verifyLiveGatewayIdentity(fetchFn, scope, opts);
    if (!again.ok) {
      return syncResult({
        ok: false,
        source: "identity",
        added: 0,
        totalActive,
        code: again.code,
      });
    }
    const saved = await commitHydration(store, scope, now, outcome, clearEpoch);
    if (saved.abortedByClear) {
      return syncResult({
        ok: false,
        source: "skipped",
        added: 0,
        totalActive: saved.totalActive,
        code: "cleared_during_sync",
      });
    }
    return syncResult({
      ok: outcome.ok === true,
      source: outcome.source,
      added: saved.added,
      totalActive: saved.totalActive,
      code: outcome.code,
    });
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

async function rememberTier2Gap(store, scope, now, clearEpoch) {
  await withLock(XHS_NOTE_LEDGER_KEY, async () => {
    if (clearEpoch != null) {
      const current = await readClearEpochState(store, scope.scopeKey);
      if (!current.ok || current.epoch !== clearEpoch) return;
    }
    const loaded = await readScopeBucket(store, scope.scopeKey, now);
    const bucket = loaded.bucket;
    bucket.tier2UnsupportedAt = now;
    const fresh = await readScopeBucket(store, scope.scopeKey, now);
    const merged = mergeBucketState(fresh.bucket, bucket, now, { tier2UnsupportedAt: now });
    merged.touchedAt = now;
    await writeScopeBucket(store, scope.scopeKey, merged);
    await capPrefixedScopes(store, `${XHS_NOTE_LEDGER_KEY}:`, scope.scopeKey);
  });
}

export async function pushXhsNotesToBackend(records, opts = {}) {
  try {
    const now = timeOf(opts);
    const scope = resolveScope(opts);
    const notes = pushNotes(records, now);
    if (!notes.length) return pushResult({ ok: true, synced: 0, code: "empty" });
    const store = storageStore(opts.storage);
    const { snap, clearEpoch } = await withLock(XHS_NOTE_LEDGER_KEY, async () => {
      const bucketSnap = await readScopeBucket(store, scope.scopeKey, now);
      const epoch = await readClearEpoch(store, scope.scopeKey);
      return { snap: bucketSnap, clearEpoch: epoch };
    });
    if (!scope.canSyncBackend || !scope.baseUrl) return pushResult({ code: "sync_disabled" });
    if (tier2UnsupportedFresh(snap.bucket, now) || crmDisabledFresh(snap.bucket, now)) {
      return pushResult({ code: "endpoint_not_available" });
    }
    if (!(await safePermission(scope.baseUrl, opts.requestPermission))) return pushResult({ code: "permission_denied" });
    const fetchFn = resolveFetch(opts);
    if (!fetchFn) return pushResult({ code: "network" });
    if (opts.signal?.aborted) return pushResult({ code: "aborted" });
    const identity = await verifyLiveGatewayIdentity(fetchFn, scope, opts);
    if (!identity.ok) return pushResult({ code: identity.code });
    const fetched = await fetchJsonTimed(fetchFn, joinUrl(scope.baseUrl, TIER2_RECORD_PATH), {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: buildHeaders(scope.industryCode, true),
      body: JSON.stringify({ notes }),
    }, opts);
    if (fetched.error) return pushResult({ code: fetched.error });
    const status = Number(fetched.response?.status) || 0;
    if (status === 404) {
      try {
        await rememberTier2Gap(store, scope, now, clearEpoch);
      } catch { /* still report the endpoint gap */ }
      return pushResult({ code: "endpoint_not_available" });
    }
    if (status !== 200 && status !== 201) return pushResult({ code: httpCode(status) });
    const json = fetched.json;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return pushResult({ code: "invalid_payload" });
    }
    const nested = json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : null;
    if (isUnauthorizedCode(json.code) || isUnauthorizedCode(nested?.code)) {
      return pushResult({ code: "unauthorized" });
    }
    if (gatewayRejected(json) || gatewayRejected(nested) || json.ok !== true) {
      return pushResult({ code: "rejected" });
    }
    const reported = Number(nested?.synced ?? json.synced);
    const synced = Number.isFinite(reported) && reported >= 0 ? Math.min(Math.floor(reported), notes.length) : notes.length;
    return pushResult({ ok: true, synced, code: "ok" });
  } catch {
    return pushResult({ code: "network" });
  }
}
