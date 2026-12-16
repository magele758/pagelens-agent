/**
 * 已验签工作流的内容寻址缓存。
 *
 * 只保存 verifyRelease 通过的载荷。在线复用按 contentSha256 命中；
 * 离线复用仅限 offlinePolicy=cache_ttl，截止时间取 TTL（最长 15 分钟）、notAfter 的较早值。
 * 有副作用的读取、明确拒绝、撤回、签名错误和账号切换都不能回退到这份缓存。
 */

import {
  DEVICE_REVOKED_CODE,
  DEVICE_REVOKED_ERROR,
  FLOW_RELEASE_STORAGE_KEYS,
  MAX_CACHE_TTL_SEC,
  normalizeRevokedState,
} from "./contract.js";
import { blocksCacheFallback, hashPayload, normalizeSha256, verifyRelease } from "./verify.js";

const MAX_ENTRIES = 32;
const MAX_REVOKED = 256;
const CAP_KEY_PREFIX = `${FLOW_RELEASE_STORAGE_KEYS.cache}:cap:`;
const localLocks = new Map();

function withStorageLock(key, task) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request === "function") return locks.request(key, task);
  const previous = localLocks.get(key) ?? Promise.resolve();
  const pending = previous.then(task);
  localLocks.set(key, pending.catch(() => {}));
  return pending;
}

export function withFlowReleaseDeviceLock(task) {
  return withStorageLock(FLOW_RELEASE_STORAGE_KEYS.deviceId, task);
}

function fail(code, reason, extra = {}) {
  return { ok: false, code, reason, ...extra };
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function scopeKeyOf(scope) {
  if (typeof scope === "string") return scope.trim();
  const accountSlot = String(scope?.accountSlot || "").trim();
  const deviceId = String(scope?.deviceId || "").trim();
  if (!accountSlot && !deviceId) return "";
  // 历史键只有槽位和设备，无法判定所属账号。首次按实际身份执行必须在线重新取版。
  if (scope?.identityKey) return JSON.stringify([accountSlot, deviceId, scope.identityKey]);
  return `${accountSlot}\u001f${deviceId}`;
}

function deviceIdOfScope(scopeKey) {
  if (typeof scopeKey !== "string") return "";
  if (scopeKey.startsWith("[")) {
    try {
      const scope = JSON.parse(scopeKey);
      if (Array.isArray(scope) && scope.length === 3 && typeof scope[1] === "string") return scope[1];
    } catch {
      // A legacy account-slot string can begin with "[".
    }
  }
  const separator = scopeKey.indexOf("\u001f");
  return separator < 0 ? "" : scopeKey.slice(separator + 1);
}

function deviceIdOfFlowKey(key) {
  return deviceIdOfScope(key.split("\u0000", 1)[0]);
}

export async function clearDeviceScopedCache(deviceId, storage = chromeLocalStorageAdapter()) {
  const target = String(deviceId || "").trim();
  if (!target) return;
  return withStorageLock(FLOW_RELEASE_STORAGE_KEYS.cache, async () => {
    const [cache, decisions, keys] = await Promise.all([
      storage.get(FLOW_RELEASE_STORAGE_KEYS.cache),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.decisions),
      storage.keys?.() ?? [],
    ]);
    const removeMatching = (records, matches) => Object.fromEntries(
      Object.entries(records || {}).filter(([key, value]) => !matches(key, value)),
    );
    const belongsToDevice = (key) => deviceIdOfFlowKey(key) === target;
    if (cache?.version === 1) {
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, {
        ...cache,
        entries: removeMatching(cache.entries, (_, entry) => deviceIdOfScope(entry?.scopeKey) === target),
        latest: removeMatching(cache.latest, belongsToDevice),
        blocks: removeMatching(cache.blocks, belongsToDevice),
      });
    }
    if (decisions?.version === 1) {
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.decisions, {
        ...decisions,
        byFlow: removeMatching(decisions.byFlow, belongsToDevice),
      });
    }
    for (const key of keys) {
      if (key.startsWith(CAP_KEY_PREFIX) && belongsToDevice(key.slice(CAP_KEY_PREFIX.length))) {
        await storage.remove(key);
      }
    }
  });
}

export function createMemoryStorage() {
  const bag = new Map();
  return {
    async get(key) {
      return bag.has(key) ? clone(bag.get(key)) : undefined;
    },
    async set(key, value) {
      bag.set(key, clone(value));
    },
    async remove(key) {
      bag.delete(key);
    },
    async keys() {
      return Array.from(bag.keys());
    },
  };
}

export function chromeLocalStorageAdapter(area = globalThis.chrome?.storage?.local) {
  if (!area?.get || !area?.set) throw new Error("chrome.storage.local 不可用");
  return {
    async get(key) {
      const data = await area.get(key);
      return data?.[key];
    },
    async set(key, value) {
      await area.set({ [key]: value });
    },
    async remove(key) {
      await area.remove(key);
    },
    async keys() {
      if (typeof area.getKeys === "function") return area.getKeys();
      return Object.keys(await area.get(null) ?? {});
    },
  };
}

export function cacheDeadline({ cachedAt, ttlSec, offlinePolicy, notAfterMs }) {
  if (offlinePolicy !== "cache_ttl") return null;
  const ttl = Number(ttlSec);
  if (!Number.isFinite(ttl) || ttl <= 0) return null;
  let deadline = cachedAt + Math.min(ttl, MAX_CACHE_TTL_SEC) * 1000;
  if (notAfterMs != null) deadline = Math.min(deadline, notAfterMs);
  return deadline;
}

function blankCache() {
  return { version: 1, entries: {}, latest: {}, revoked: [], blocks: {} };
}

function blankDecisions() {
  return { version: 1, byFlow: {} };
}

function flowKey(scopeKey, channel, flowId) {
  return `${scopeKey}\u0000${channel}\u0000${flowId}`;
}

function uniqueShas(list) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const sha = normalizeSha256(item);
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    out.push(sha);
    if (out.length >= MAX_REVOKED) break;
  }
  return out;
}

export function createFlowReleaseCache(options = {}) {
  const storage = options.storage || createMemoryStorage();
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const exclusive = (fn) => withStorageLock(FLOW_RELEASE_STORAGE_KEYS.cache, fn);

  async function terminalScope(scopeKey) {
    const deviceId = deviceIdOfScope(scopeKey);
    const revokedState = normalizeRevokedState(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState));
    if (!revokedState || (revokedState.revokedDeviceId && revokedState.revokedDeviceId !== deviceId)) return null;
    return fail(DEVICE_REVOKED_CODE, revokedState.reason, { deviceRevoked: true, error: DEVICE_REVOKED_ERROR, deviceId });
  }

  async function load(key, blank) {
    const value = await storage.get(key);
    if (!value || value.version !== 1 || typeof value !== "object") return blank();
    return value;
  }

  function cacheDocFrom(value) {
    const doc = value?.entries && typeof value.entries === "object" ? value : blankCache();
    return {
      version: 1,
      entries: doc.entries && typeof doc.entries === "object" ? doc.entries : {},
      latest: doc.latest && typeof doc.latest === "object" ? doc.latest : {},
      revoked: uniqueShas(doc.revoked),
      blocks: doc.blocks && typeof doc.blocks === "object" ? doc.blocks : {},
    };
  }

  function decisionDocFrom(value) {
    const byFlow = value?.byFlow && typeof value.byFlow === "object" ? value.byFlow : {};
    return { version: 1, byFlow };
  }

  function evict(doc) {
    const size = () => Object.keys(doc.entries).length;
    if (size() <= MAX_ENTRIES) return;
    const pinned = new Set(Object.values(doc.latest));
    const ranked = Object.keys(doc.entries).sort((left, right) => doc.entries[left].cachedAt - doc.entries[right].cachedAt);
    for (const sha of ranked) {
      if (size() <= MAX_ENTRIES) return;
      if (!pinned.has(sha)) delete doc.entries[sha];
    }
    while (size() > MAX_ENTRIES) {
      const oldest = Object.keys(doc.entries).sort((left, right) => doc.entries[left].cachedAt - doc.entries[right].cachedAt)[0];
      delete doc.entries[oldest];
    }
  }

  async function lookupUnlocked(query, doc) {
    if (query.purpose === "side_effect" || query.purpose === "write") {
      return fail("fail_closed", "有副作用的步骤不读缓存");
    }
    const scopeKey = scopeKeyOf(query.scope);
    if (!scopeKey) return fail("missing_scope", "缺少设备或账号槽位");
    const terminal = await terminalScope(scopeKey);
    if (terminal) return terminal;
    const sha = normalizeSha256(query.contentSha256);
    if (!sha) return fail("miss", "没有匹配的缓存");
    if (doc.revoked.includes(sha)) return { drop: sha, result: fail("revoked", "载荷摘要已被撤回") };
    const entry = doc.entries[sha];
    if (!entry) return fail("miss", "没有匹配的缓存");
    if (entry.scopeKey !== scopeKey) return fail("scope_mismatch", "缓存属于其它账号或设备");
    if (query.flowId && entry.flowId !== query.flowId) return fail("miss", "没有匹配的缓存");
    if (query.channel && entry.channel !== query.channel) return fail("miss", "没有匹配的缓存");
    const block = doc.blocks[flowKey(scopeKey, entry.channel, entry.flowId)];
    if (block) return fail("blocked", "缓存回退已被阻断", { blockCode: block.code });
    if (entry.unverifiedDev && query.allowUnverifiedDev !== true) return fail("unverified", "未验签的开发载荷不能复用");
    const nowMs = query.now ?? nowFn();
    if (entry.notAfterMs != null && nowMs >= entry.notAfterMs) return fail("expired", "缓存已过期");
    if (query.purpose === "offline") {
      if (entry.offlinePolicy !== "cache_ttl" || entry.expiresAt == null) return fail("fail_closed", "该流程不允许离线复用");
      if (nowMs >= entry.expiresAt) return fail("expired", "离线缓存已超过 TTL");
    }
    const hashed = await hashPayload(entry.payloadText);
    if (!hashed || hashed.sha256 !== sha) return { tampered: sha, result: fail("tamper", "缓存字节与摘要不一致") };
    let payload;
    try {
      payload = JSON.parse(entry.payloadText);
    } catch {
      return { tampered: sha, result: fail("tamper", "缓存字节与摘要不一致") };
    }
    return {
      ok: true,
      code: "ok",
      reason: "",
      payload,
      payloadText: entry.payloadText,
      contentSha256: sha,
      flowId: entry.flowId,
      channel: entry.channel,
      version: entry.version,
      expiresAt: entry.expiresAt,
      unverifiedDev: Boolean(entry.unverifiedDev),
    };
  }

  async function finishLookup(doc, result) {
    const sha = result?.tampered || result?.drop;
    if (!sha) return result;
    delete doc.entries[sha];
    for (const [id, latest] of Object.entries(doc.latest)) {
      if (latest === sha) delete doc.latest[id];
    }
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, doc);
    return result.result;
  }

  return {
    async getDecision({ scope, flowId, channel }) {
      return exclusive(async () => {
        const scopeKey = scopeKeyOf(scope);
        if (!scopeKey || !flowId || !channel) return null;
        if (await terminalScope(scopeKey)) return null;
        const doc = decisionDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.decisions, blankDecisions));
        return clone(doc.byFlow[flowKey(scopeKey, channel, flowId)] || null);
      });
    },

    async commitVerified(input = {}) {
      return exclusive(async () => {
        const scopeKey = scopeKeyOf(input.scope);
        if (!scopeKey) return fail("missing_scope", "缺少设备或账号槽位");
        const terminal = await terminalScope(scopeKey);
        if (terminal) return terminal;
        const cacheDoc = cacheDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.cache, blankCache));
        const decisionDoc = decisionDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.decisions, blankDecisions));
        const hintedFlow = String(input.envelope?.flowId || input.envelope?.flow_id || "").trim();
        const hintedChannel = String(input.envelope?.channel || "").trim();
        const prior = decisionDoc.byFlow[flowKey(scopeKey, hintedChannel, hintedFlow)] || null;
        const now = input.now ?? nowFn();
        const revoked = uniqueShas([...(cacheDoc.revoked || []), ...(input.revokedSha256 || [])]);
        cacheDoc.revoked = revoked;
        const verdict = await verifyRelease({
          ...input,
          now,
          observedAt: input.observedAt ?? now,
          prior,
          revokedSha256: revoked,
        });
        const flow = verdict.envelope?.flowId || hintedFlow;
        const channel = verdict.envelope?.channel || hintedChannel;
        const id = flow && channel ? flowKey(scopeKey, channel, flow) : "";
        if (!verdict.ok) {
          let dirty = Boolean(input.revokedSha256);
          if (id && blocksCacheFallback(verdict.code)) {
            cacheDoc.blocks[id] = { code: verdict.code, at: now };
            if (verdict.contentSha256) {
              delete cacheDoc.entries[verdict.contentSha256];
              if (cacheDoc.latest[id] === verdict.contentSha256) delete cacheDoc.latest[id];
            }
            dirty = true;
          }
          if (dirty) await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, cacheDoc);
          return verdict;
        }
        const offlinePolicy = input.offlinePolicy === "cache_ttl" ? "cache_ttl" : "fail_closed";
        const expiresAt = cacheDeadline({
          cachedAt: now,
          ttlSec: input.ttlSec,
          offlinePolicy,
          notAfterMs: verdict.notAfterMs,
        });
        cacheDoc.entries[verdict.contentSha256] = {
          contentSha256: verdict.contentSha256,
          flowId: verdict.envelope.flowId,
          channel: verdict.envelope.channel,
          version: verdict.envelope.version,
          schemaVersion: verdict.schemaVersion,
          notAfter: verdict.envelope.notAfter,
          notAfterMs: verdict.notAfterMs,
          sizeBytes: verdict.sizeBytes,
          payloadText: verdict.payloadText,
          signingKeyId: verdict.envelope.signingKeyId || "",
          scopeKey,
          offlinePolicy,
          ttlSec: offlinePolicy === "cache_ttl" ? Math.min(Number(input.ttlSec) || 0, MAX_CACHE_TTL_SEC) : 0,
          cachedAt: now,
          expiresAt,
          unverifiedDev: verdict.unverifiedDev,
        };
        cacheDoc.latest[id] = verdict.contentSha256;
        delete cacheDoc.blocks[id];
        evict(cacheDoc);
        decisionDoc.byFlow[id] = {
          flowId: verdict.envelope.flowId,
          channel: verdict.envelope.channel,
          scopeKey,
          version: verdict.envelope.version,
          contentSha256: verdict.contentSha256,
          serial: Number(verdict.envelope.serial),
          signature: verdict.decisionSignature,
          rollbackEpoch: verdict.envelope.rollbackEpoch ?? null,
          notAfter: verdict.envelope.notAfter,
          signingKeyId: verdict.envelope.signingKeyId || "",
          updatedAt: now,
        };
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.decisions, decisionDoc);
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, cacheDoc);
        return { ...verdict, expiresAt, cachedAt: now, scopeKey };
      });
    },

    async lookup(query = {}) {
      return exclusive(async () => {
        const doc = cacheDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.cache, blankCache));
        const result = await lookupUnlocked(query, doc);
        return finishLookup(doc, result);
      });
    },

    async readOffline(query = {}) {
      return exclusive(async () => {
        const scopeKey = scopeKeyOf(query.scope);
        if (!scopeKey) return fail("missing_scope", "缺少设备或账号槽位");
        const doc = cacheDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.cache, blankCache));
        const id = flowKey(scopeKey, query.channel, query.flowId);
        const sha = doc.latest[id];
        if (!sha) {
          const terminal = await terminalScope(scopeKey);
          if (terminal) return terminal;
          const block = doc.blocks[id];
          return block ? fail("blocked", "缓存回退已被阻断", { blockCode: block.code }) : fail("miss", "没有可离线复用的载荷");
        }
        const result = await lookupUnlocked({ ...query, purpose: "offline", contentSha256: sha }, doc);
        return finishLookup(doc, result);
      });
    },

    async applyRevocations({ revokedSha256, replace = true } = {}) {
      return exclusive(async () => {
        const doc = cacheDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.cache, blankCache));
        const incoming = uniqueShas(revokedSha256);
        doc.revoked = replace ? incoming : uniqueShas([...doc.revoked, ...incoming]);
        let dropped = 0;
        for (const sha of doc.revoked) {
          if (!doc.entries[sha]) continue;
          delete doc.entries[sha];
          dropped += 1;
        }
        const now = nowFn();
        for (const [id, sha] of Object.entries(doc.latest)) {
          if (!doc.revoked.includes(sha)) continue;
          delete doc.latest[id];
          doc.blocks[id] = { code: "revoked", at: now };
        }
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, doc);
        return { ok: true, code: "ok", reason: "", dropped, revoked: doc.revoked.length };
      });
    },

    async noteNegativeDecision({ scope, flowId, channel, code }) {
      return exclusive(async () => {
        const scopeKey = scopeKeyOf(scope);
        if (!scopeKey || !flowId || !channel) return fail("missing_scope", "缺少缓存阻断所需的作用域");
        const terminal = await terminalScope(scopeKey);
        if (terminal) return terminal;
        if (!blocksCacheFallback(code)) return fail("bad_envelope", "该结果不阻断缓存");
        const doc = cacheDocFrom(await load(FLOW_RELEASE_STORAGE_KEYS.cache, blankCache));
        doc.blocks[flowKey(scopeKey, channel, flowId)] = { code, at: nowFn() };
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, doc);
        return { ok: true, code: "ok", reason: "", blocked: true };
      });
    },
  };
}
