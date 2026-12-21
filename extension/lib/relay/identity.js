/**
 * Local Relay 浏览器侧身份与凭证存储、StorageArea 适配、互斥持久化与克隆体自愈重绑。
 *
 * 强不变量：
 * - `machineId` 永远不得写入浏览器存储（`pagelens.relay.config.v1` / `pagelens.relay.status.v1`）。
 * - `instanceId` 只读写 `sessionStorage`（绝不写入会被克隆的 `local`），不可用时退回内存 UUID。
 * - `applyIdentityRebind` 绝不删改 `pagelens.flowRelease.keys.v1` 或 `trustedPublicKeys`。
 */

import { DEVICE_REVOKED_ERROR, FLOW_RELEASE_STORAGE_KEYS } from "../flow-release/contract.js";
import {
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
} from "../flow-release/index.js";
import {
  FLOW_TASK_DEFAULTS,
  FLOW_TASK_STORAGE_KEYS,
  normalizeDeviceName,
} from "../flow-release/task-contract.js";

export const RELAY_CONFIG_STORAGE_KEY = "pagelens.relay.config.v1";
export const RELAY_STATUS_STORAGE_KEY = "pagelens.relay.status.v1";
export const RELAY_LEASES_STORAGE_KEY = "pagelens.relay.leases.v1";
export const RELAY_DEFAULT_DIRECT_MIGRATION_KEY = "pagelens.relay.defaultDirectMigrated.v1";
export const PROFILE_MARKER_STORAGE_KEY = "savedTabGroupsProfileMarker";

export const DEFAULT_RELAY_CONFIG = Object.freeze({
  enabled: false,
  port: 0,
  relayId: "",
  browserToken: "",
  authSeq: 0,
  preferredLeader: false,
});

const DEVICE_ID_RE = /^pl-[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ADAPTED_STORAGE = Symbol("pagelens.relay.adaptedStorage");
const RAW_STORAGE = Symbol("pagelens.relay.rawStorage");

const storageLocks = new WeakMap();
let moduleMemoryInstanceId = "";

function rawObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function codedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function createUuid() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  const hex = (len) => {
    let out = "";
    while (out.length < len) {
      out += Math.floor(Math.random() * 16).toString(16);
    }
    return out.slice(0, len);
  };
  const variant = (8 + Math.floor(Math.random() * 4)).toString(16);
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${variant}${hex(3)}-${hex(12)}`;
}

function shortSuffix(deviceId) {
  const compact = String(deviceId || "").replace(/[^A-Za-z0-9]/g, "");
  return (compact.slice(-4) || "clone").toLowerCase();
}

function cleanString(raw, maxLen) {
  if (typeof raw !== "string") return "";
  if (CONTROL_CHAR_RE.test(raw)) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return "";
  return trimmed;
}

function normalizePort(raw) {
  return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : 0;
}

function toEntries(entries) {
  if (!entries) return [];
  if (entries instanceof Map) {
    return [...entries.entries()].filter(([key, value]) => typeof key === "string" && Boolean(key) && value !== undefined);
  }
  if (Array.isArray(entries)) {
    return entries.filter((item) => Array.isArray(item) && typeof item[0] === "string" && Boolean(item[0]) && item[1] !== undefined);
  }
  if (typeof entries === "object") {
    return Object.entries(entries).filter(([key, value]) => Boolean(key) && value !== undefined);
  }
  return [];
}

function toKeyList(keys) {
  if (Array.isArray(keys)) return keys.filter((key) => typeof key === "string" && Boolean(key));
  if (typeof keys === "string" && keys) return [keys];
  return [];
}

export function isValidDeviceId(value) {
  return typeof value === "string" && DEVICE_ID_RE.test(value);
}

export function createDeviceId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `pl-${uuid}`;
  const ts = Date.now().toString(16);
  const rand = Math.random().toString(16).slice(2).padEnd(8, "0").slice(0, 8);
  return `pl-${ts}-${rand}`;
}

export function adaptStorageArea(area) {
  if (area && area[ADAPTED_STORAGE] === true) return area;
  const target = area ?? globalThis.chrome?.storage?.local;
  if (!target || typeof target.get !== "function" || typeof target.set !== "function") {
    throw codedError("storage_unavailable", "Storage area is unavailable");
  }
  const isChromeArea = typeof target.clear === "function" || Boolean(target.onChanged);
  const isKvAdapter = !isChromeArea && target.set.length >= 2;
  const adapted = isKvAdapter
    ? {
        async get(key) {
          return target.get(key);
        },
        async set(key, value) {
          await target.set(key, value);
        },
        async remove(key) {
          if (typeof target.remove === "function") await target.remove(key);
        },
        async setMany(entries) {
          const pairs = toEntries(entries);
          if (!pairs.length) return;
          if (typeof target.setMany === "function") {
            await target.setMany(Object.fromEntries(pairs));
            return;
          }
          for (const [key, value] of pairs) {
            await target.set(key, value);
          }
        },
        async removeMany(keys) {
          const list = toKeyList(keys);
          if (!list.length) return;
          if (typeof target.removeMany === "function") {
            await target.removeMany(list);
            return;
          }
          if (typeof target.remove !== "function") return;
          for (const key of list) {
            await target.remove(key);
          }
        },
      }
    : {
        async get(key) {
          const data = await target.get(key);
          return data && typeof data === "object" ? data[key] : undefined;
        },
        async set(key, value) {
          await target.set({ [key]: value });
        },
        async remove(key) {
          if (typeof target.remove === "function") await target.remove(key);
        },
        async setMany(entries) {
          const pairs = toEntries(entries);
          if (!pairs.length) return;
          await target.set(Object.fromEntries(pairs));
        },
        async removeMany(keys) {
          const list = toKeyList(keys);
          if (!list.length || typeof target.remove !== "function") return;
          await target.remove(list);
        },
      };

  Object.defineProperties(adapted, {
    [ADAPTED_STORAGE]: { value: true, enumerable: false },
    [RAW_STORAGE]: { value: target, enumerable: false },
  });
  return adapted;
}

function withStorageLock(storage, fn) {
  const store = adaptStorageArea(storage);
  const lockKey = store[RAW_STORAGE] || store;
  const previous = storageLocks.get(lockKey) ?? Promise.resolve();
  const run = previous.then(() => fn(store), () => fn(store));
  const settled = run.then(() => undefined, () => undefined);
  storageLocks.set(lockKey, settled);
  return run;
}

export function normalizeRelayConfig(raw) {
  const obj = rawObject(raw);
  // HARD INVARIANT: never carry or persist machineId in browser relay config.
  return {
    enabled: Boolean(obj.enabled),
    port: normalizePort(obj.port),
    relayId: cleanString(obj.relayId, 128),
    browserToken: cleanString(obj.browserToken, 512),
    authSeq: Number.isSafeInteger(obj.authSeq) && obj.authSeq >= 0 ? obj.authSeq : 0,
    preferredLeader: Boolean(obj.preferredLeader),
  };
}

export async function loadRelayConfig(storage) {
  const store = adaptStorageArea(storage);
  const raw = await store.get(RELAY_CONFIG_STORAGE_KEY);
  return normalizeRelayConfig(raw);
}

export async function saveRelayConfig(patch, storage, { isCurrent } = {}) {
  return withStorageLock(storage, async (store) => {
    const current = normalizeRelayConfig(await store.get(RELAY_CONFIG_STORAGE_KEY));
    if (isCurrent?.() === false) return null;
    const safePatch = { ...rawObject(patch) };
    delete safePatch.machineId;
    const next = normalizeRelayConfig({ ...current, ...safePatch });
    await store.set(RELAY_CONFIG_STORAGE_KEY, next);
    return next;
  });
}

export async function clearRelayCredentials(storage, { keepEnabled = false, isCurrent } = {}) {
  return withStorageLock(storage, async (store) => {
    const current = normalizeRelayConfig(await store.get(RELAY_CONFIG_STORAGE_KEY));
    if (isCurrent && (await isCurrent({ store, current })) === false) return null;
    const next = normalizeRelayConfig({
      ...current,
      enabled: keepEnabled ? current.enabled : false,
      port: 0,
      relayId: "",
      browserToken: "",
      authSeq: 0,
    });
    await store.set(RELAY_CONFIG_STORAGE_KEY, next);
    return next;
  });
}

function readMemoryInstanceId(memoryRef) {
  if (memoryRef && typeof memoryRef === "object") {
    const value = memoryRef.current ?? memoryRef.value ?? memoryRef.instanceId ?? "";
    return typeof value === "string" ? value.trim() : "";
  }
  return moduleMemoryInstanceId;
}

function writeMemoryInstanceId(memoryRef, value) {
  if (memoryRef && typeof memoryRef === "object") {
    if (Object.hasOwn(memoryRef, "value")) memoryRef.value = value;
    else if (Object.hasOwn(memoryRef, "instanceId")) memoryRef.instanceId = value;
    else memoryRef.current = value;
    return;
  }
  moduleMemoryInstanceId = value;
}

function tryAdaptSessionStorage(sessionStorage) {
  const target = sessionStorage === undefined ? globalThis.chrome?.storage?.session : sessionStorage;
  if (!target || typeof target.get !== "function" || typeof target.set !== "function") return null;
  try {
    return adaptStorageArea(target);
  } catch {
    return null;
  }
}

export async function ensureRelayInstanceId(sessionStorage, memoryRef) {
  const store = tryAdaptSessionStorage(sessionStorage);
  if (store) {
    try {
      const existing = await store.get(FLOW_TASK_STORAGE_KEYS.instanceId);
      const saved = typeof existing === "string" ? existing.trim() : "";
      if (saved) {
        writeMemoryInstanceId(memoryRef, saved);
        return saved;
      }
    } catch {
      // Fall back to in-memory UUID; never persist instanceId into local storage.
    }
  }

  let instanceId = readMemoryInstanceId(memoryRef);
  if (!instanceId) {
    instanceId = createUuid();
    writeMemoryInstanceId(memoryRef, instanceId);
  }

  if (store) {
    try {
      await store.set(FLOW_TASK_STORAGE_KEYS.instanceId, instanceId);
    } catch {
      // Keep the process-local UUID even when session storage cannot be written.
    }
  }
  return instanceId;
}

export async function readProfileMarker(storage) {
  const store = adaptStorageArea(storage);
  const raw = await store.get(PROFILE_MARKER_STORAGE_KEY);
  return typeof raw === "string" ? raw.trim() : "";
}

function withProfileMarkerLock(fn) {
  const locks = globalThis.navigator?.locks;
  if (locks && typeof locks.request === "function") {
    // 与 Hub 的 getOrCreateProfileMarker 共用锁名，避免两处同时生成不同 marker。
    return locks.request(PROFILE_MARKER_STORAGE_KEY, fn);
  }
  return fn();
}

/**
 * 读取或生成稳定的每 Profile UUID marker（`savedTabGroupsProfileMarker`）。
 * 直连模式未运行 Hub 时也能拿到带唯一后缀的 browserProfileHint。
 * 存储不可写（只读 mock / 受限环境）时返回已有值或空串，绝不每次换新导致 hint 抖动。
 */
export async function getOrCreateProfileMarker(storage, { generateMarker } = {}) {
  let store;
  try {
    store = adaptStorageArea(storage);
  } catch {
    return "";
  }
  const readOrCreate = async () => {
    let existing = "";
    try {
      const raw = await store.get(PROFILE_MARKER_STORAGE_KEY);
      existing = typeof raw === "string" ? raw.trim() : "";
    } catch {
      return "";
    }
    if (existing) return existing;
    const created = generateFreshProfileMarker("", generateMarker);
    try {
      await store.set(PROFILE_MARKER_STORAGE_KEY, created);
      const persisted = await store.get(PROFILE_MARKER_STORAGE_KEY);
      return typeof persisted === "string" && persisted.trim() === created ? created : "";
    } catch {
      return "";
    }
  };
  try {
    return await withProfileMarkerLock(readOrCreate);
  } catch {
    return "";
  }
}

/**
 * 克隆体自愈时轮换 Profile marker（与 applyIdentityRebind 同语义），让克隆出来的两个浏览器
 * 在 browserProfileHint 上分叉，服务端不会把它们误判为同一台设备去重合并。
 */
export async function rotateProfileMarker(storage, { generateMarker } = {}) {
  const store = adaptStorageArea(storage);
  return withProfileMarkerLock(async () => {
    const raw = await store.get(PROFILE_MARKER_STORAGE_KEY);
    const oldMarker = typeof raw === "string" ? raw.trim() : "";
    const next = generateFreshProfileMarker(oldMarker, generateMarker);
    await store.set(PROFILE_MARKER_STORAGE_KEY, next);
    return next;
  });
}

function generateFreshProfileMarker(oldMarker, generateMarker) {
  const maker = typeof generateMarker === "function" ? generateMarker : createUuid;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = String(maker() || "").trim();
    if (candidate && candidate !== oldMarker) return candidate;
  }
  let fallback = createUuid();
  while (fallback === oldMarker) {
    fallback = createUuid();
  }
  return fallback;
}

export async function applyIdentityRebind(rebindPayload, deps = {}) {
  const payload = rawObject(rebindPayload);
  const deviceId = typeof payload.deviceId === "string" ? payload.deviceId : "";
  if (!isValidDeviceId(deviceId)) {
    throw codedError("invalid_rebind_device_id", "Rebind payload has an invalid deviceId");
  }
  const browserToken = cleanString(payload.browserToken, 512);
  if (!browserToken) {
    throw codedError("invalid_rebind_token", "Rebind payload has an invalid browserToken");
  }
  const authSeq = Number.isSafeInteger(payload.authSeq) && payload.authSeq >= 1 ? payload.authSeq : 1;
  const incomingPort = normalizePort(payload.port);
  const incomingRelayId = cleanString(payload.relayId, 128);
  const nowFn = typeof deps.now === "function" ? deps.now : () => Date.now();

  return withStorageLock(deps.storage, async (store) => {
    const [rawRelay, rawFlow, rawDeviceName, rawStatus, rawMarker, revokedState] = await Promise.all([
      store.get(RELAY_CONFIG_STORAGE_KEY),
      store.get(FLOW_RELEASE_STORAGE_KEYS.config),
      store.get(FLOW_RELEASE_DEVICE_NAME_KEY),
      store.get(FLOW_TASK_STORAGE_KEYS.status),
      store.get(PROFILE_MARKER_STORAGE_KEY),
      store.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
    ]);
    if (revokedState?.revoked === true) {
      throw codedError(DEVICE_REVOKED_ERROR, "Cannot rebind a revoked device");
    }
    if (deps.isCurrent?.() === false) {
      throw codedError("relay_disconnected", "Cannot rebind a closed relay session");
    }

    const currentRelay = normalizeRelayConfig(rawRelay);
    const port = incomingPort || currentRelay.port;
    const relayId = incomingRelayId || currentRelay.relayId;
    const relayConfig = normalizeRelayConfig({
      ...currentRelay,
      port,
      relayId,
      browserToken,
      authSeq,
    });

    const savedFlow = rawObject(rawFlow);
    const existingDeviceName = normalizeDeviceName(
      typeof savedFlow.deviceName === "string" && savedFlow.deviceName.trim()
        ? savedFlow.deviceName
        : (typeof rawDeviceName === "string" ? rawDeviceName : ""),
    );
    let deviceName = existingDeviceName;
    let deviceNameHealed = savedFlow.deviceNameHealed === true;
    if (deviceName && !deviceNameHealed) {
      const suffix = `-${shortSuffix(deviceId)}`;
      const maxBaseLen = Math.max(0, FLOW_TASK_DEFAULTS.maxDeviceNameLen - suffix.length);
      deviceName = normalizeDeviceName(`${deviceName.slice(0, maxBaseLen)}${suffix}`);
      deviceNameHealed = true;
    }

    const flowConfig = {
      ...savedFlow,
      ...(savedFlow.trustedPublicKeys && typeof savedFlow.trustedPublicKeys === "object" && !Array.isArray(savedFlow.trustedPublicKeys)
        ? { trustedPublicKeys: { ...savedFlow.trustedPublicKeys } }
        : {}),
      deviceId,
      deviceName,
      deviceNameHealed,
      allowUnverifiedDev: false,
    };
    delete flowConfig.machineId;

    const oldMarker = typeof rawMarker === "string" ? rawMarker.trim() : "";
    const profileMarker = generateFreshProfileMarker(oldMarker, deps.generateMarker);

    const savedStatus = rawObject(rawStatus);
    const nextStatus = {
      ...savedStatus,
      deviceId,
      deviceName,
      lastTask: null,
      lastError: "",
      updatedAt: nowFn(),
    };
    delete nextStatus.machineId;

    // Never touch or delete FLOW_RELEASE_STORAGE_KEYS.keys or trustedPublicKeys.
    await store.setMany({
      [RELAY_CONFIG_STORAGE_KEY]: relayConfig,
      [FLOW_RELEASE_STORAGE_KEYS.config]: flowConfig,
      [FLOW_RELEASE_DEVICE_ID_KEY]: deviceId,
      [FLOW_RELEASE_DEVICE_NAME_KEY]: deviceName,
      [PROFILE_MARKER_STORAGE_KEY]: profileMarker,
      [FLOW_TASK_STORAGE_KEYS.status]: nextStatus,
    });

    await store.removeMany([
      RELAY_LEASES_STORAGE_KEY,
      FLOW_RELEASE_STORAGE_KEYS.decisions,
    ]);

    if (deps.sessionStorage) {
      try {
        const sessionStore = adaptStorageArea(deps.sessionStorage);
        await sessionStore.remove(RELAY_LEASES_STORAGE_KEY);
      } catch {
        // Best-effort cleanup when session storage is restricted or unavailable.
      }
    }

    await deps.onClearLeases?.();

    return {
      ok: true,
      deviceId,
      deviceName,
      browserToken,
      authSeq,
      port,
      relayId,
      profileMarker,
      relayConfig,
      flowConfig,
    };
  });
}
