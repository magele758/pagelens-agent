/**
 * 远程任务执行与短轮询协调器。
 * - 本机 Relay 开启且连通时走 Relay 汇聚（不再重复直连短轮询）；
 * - Relay 关闭或未连接时平滑回退原有直连短轮询（只用一次性 chrome.alarms / 短 setTimeout，100% 向后兼容）；
 * - 解除 SUPPORTED_FLOWS 硬编码，提供可注册的远程 Flow 执行器表与受控 Bridge 能力声明；
 * - 指纹浏览器克隆导致 deviceId 冲突时立刻换新 id；任何远程 Flow 任务执行前仍强制完成 Ed25519 验签（绝不降级）。
 */

import { clearDeviceScopedCache } from "./cache.js";
import { createFlowReleaseClient, fetchGatewayIdentity, normalizeDeviceGeneration } from "./client.js";
import {
  DEVICE_REVOKED_ERROR,
  FLOW_RELEASE_STORAGE_KEYS,
  extractRevokedDeviceId,
  gatewayOriginPattern,
  industryHeaders,
  isDeviceRevokedResponse,
  normalizeRevokedState,
} from "./contract.js";
import { runXhsRemoteTask } from "../../flows/xiaohongshu/remote-task.js";
import { runWebPageCollector } from "../../flows/web-collector/runtime.js";
import {
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
  FLOW_RELEASE_TASK_POLLING_KEY,
  mergeFlowReleaseSettings,
  persistDeviceRevocation,
  withFlowReleaseDeviceLock,
  XHS_PILOT_FLOW_ID,
} from "./index.js";
import {
  computeJitteredDelay,
  detectBrowserProfileHint,
  detectBrowserVendor,
  FLOW_RELEASE_MESSAGES,
  FLOW_TASK_DEFAULTS,
  FLOW_TASK_POLL_ALARM,
  FLOW_TASK_ROUTES,
  FLOW_TASK_STORAGE_KEYS,
  normalizeDeviceName,
  PENDING_REPLACED_DEVICE_ID_KEY,
  WEB_COLLECTOR_FLOW_ID,
} from "./task-contract.js";
import {
  createBridgeExecutor,
  listBridgeCapabilities,
} from "../relay/bridge-executor.js";
import {
  getOrCreateProfileMarker,
  readProfileMarker,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_STATUS_STORAGE_KEY,
  rotateProfileMarker,
} from "../relay/identity.js";

const ALARM_ONLY_AFTER_MS = 55_000;
const ALARM_FLOOR_MINUTES = 0.5;
const TASK_WATCHDOG_ALARM_MINUTES = 1;
const CONFLICT_REPOLL_MS = 5_000;
const RATE_LIMIT_FLOOR_MS = 60_000;
// 瞬断/服务端重启应在 3–8s 内恢复；持续失败最多放缓到 30s，远小于服务端 210s 在线窗口，避免被判离线。
const BACKOFF_STEPS_MS = Object.freeze([3_000, 8_000, 15_000, 30_000]);
// 事件驱动唤醒（导航/聚焦/侧边栏）的被动冷却，防止标签页事件风暴放大成轮询风暴。
const WAKE_PASSIVE_COOLDOWN_MS = 5_000;
// 空闲状态下超过该时长未成功轮询视为过期（如笔记本睡眠/锁屏后计时器与闹钟被挂起）。
const WAKE_STALE_POLL_MS = 35_000;
const WAKE_KICK_STATES = new Set(["backoff", "auth_required", "permission_required"]);
const REPORT_RETRY_DELAYS_MS = Object.freeze([0, 2_000, 5_000]);
const utf8 = new TextEncoder();
const DEVICE_STATE_KEYS = [
  FLOW_RELEASE_STORAGE_KEYS.revokedState,
  RELAY_STATUS_STORAGE_KEY,
  FLOW_RELEASE_STORAGE_KEYS.config,
  FLOW_RELEASE_DEVICE_ID_KEY,
];

const DEFAULT_WEB_COLLECTOR_ENTRY = Object.freeze({
  executor: (params, opts) => runWebPageCollector(params, opts),
  title: "网页采集",
  sideEffect: "read",
  requiresLeader: false,
});

const remoteFlowRegistry = new Map([
  [WEB_COLLECTOR_FLOW_ID, { ...DEFAULT_WEB_COLLECTOR_ENTRY }],
  [XHS_PILOT_FLOW_ID, {
    executor: runXhsRemoteTask,
    title: "小红书热点话题获客",
    sideEffect: "read",
    requiresLeader: false,
  }],
]);

function normalizeFlowMeta(flowId, meta = {}) {
  const title = typeof meta?.title === "string" && meta.title.trim()
    ? meta.title.trim().slice(0, 128)
    : flowId;
  const sideEffect = meta?.sideEffect === "write" ? "write" : "read";
  const requiresLeader = meta?.requiresLeader === true;
  return { title, sideEffect, requiresLeader };
}

/**
 * 动态注册远程 Flow 执行器（默认已注册网页采集和小红书获客）。
 * 返回撤销函数，便于按需卸载或测试隔离。
 */
export function registerRemoteFlowExecutor(flowId, fn, meta = {}) {
  const cleanId = String(flowId || "").trim().slice(0, 160);
  if (!cleanId) throw new TypeError("flowId 必须是非空字符串");
  if (typeof fn !== "function") throw new TypeError("executor 必须是函数");
  const previous = remoteFlowRegistry.get(cleanId) ?? null;
  const entry = {
    executor: fn,
    ...normalizeFlowMeta(cleanId, meta),
  };
  remoteFlowRegistry.set(cleanId, entry);
  return () => {
    if (remoteFlowRegistry.get(cleanId) !== entry) return;
    if (previous) remoteFlowRegistry.set(cleanId, previous);
    else remoteFlowRegistry.delete(cleanId);
  };
}

export function unregisterRemoteFlowExecutor(flowId) {
  const cleanId = String(flowId || "").trim();
  if (!cleanId) return false;
  return remoteFlowRegistry.delete(cleanId);
}

export function listRegisteredRemoteFlows(extraExecutors = null) {
  const ids = new Set();
  for (const [id, entry] of remoteFlowRegistry.entries()) {
    if (typeof entry?.executor === "function") ids.add(id);
  }
  if (extraExecutors instanceof Map) {
    for (const [id, entry] of extraExecutors.entries()) {
      const fn = typeof entry === "function" ? entry : entry?.executor;
      if (typeof fn === "function") ids.add(id);
    }
  } else if (extraExecutors && typeof extraExecutors === "object") {
    for (const [id, entry] of Object.entries(extraExecutors)) {
      const fn = typeof entry === "function" ? entry : entry?.executor;
      if (typeof fn === "function") ids.add(id);
    }
  }
  return [...ids];
}

/**
 * 声明当前浏览器支持的全部动态能力：已注册的远程 Flow + 受控 bridge.read / bridge.act。
 */
export function listCapabilities({ executors = null, includeBridge = true, allowBridgeAct = true } = {}) {
  const byFlowId = new Map();
  for (const [id, entry] of remoteFlowRegistry.entries()) {
    if (typeof entry?.executor !== "function") continue;
    byFlowId.set(id, {
      kind: "flow",
      id,
      title: entry.title || id,
      sideEffect: entry.sideEffect === "write" ? "write" : "read",
      ...(entry.requiresLeader ? { requiresLeader: true } : {}),
    });
  }
  const addExtra = (id, entry) => {
    const cleanId = String(id || "").trim();
    if (!cleanId) return;
    const fn = typeof entry === "function" ? entry : entry?.executor;
    if (typeof fn !== "function") return;
    const base = byFlowId.get(cleanId);
    const meta = typeof entry === "object" && entry ? normalizeFlowMeta(cleanId, entry) : null;
    byFlowId.set(cleanId, {
      kind: "flow",
      id: cleanId,
      title: meta?.title || base?.title || cleanId,
      sideEffect: meta?.sideEffect || base?.sideEffect || "read",
      ...((meta?.requiresLeader || base?.requiresLeader) ? { requiresLeader: true } : {}),
    });
  };
  if (executors instanceof Map) {
    for (const [id, entry] of executors.entries()) addExtra(id, entry);
  } else if (executors && typeof executors === "object") {
    for (const [id, entry] of Object.entries(executors)) addExtra(id, entry);
  }
  const flows = [...byFlowId.values()];
  if (includeBridge === false) return flows;
  return [...flows, ...listBridgeCapabilities({ allowAct: allowBridgeAct })];
}

function rawObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function chromeAreaAdapter(area) {
  return {
    async get(key) {
      if (!area?.get) return undefined;
      const data = await area.get(key);
      return data?.[key];
    },
    async getMany(keys) {
      return area?.get ? await area.get(keys) : {};
    },
    async set(key, value) {
      if (!area?.set) return;
      await area.set({ [key]: value });
    },
    async remove(key) {
      if (!area?.remove) return;
      await area.remove(key);
    },
    async keys() {
      if (typeof area?.getKeys === "function") return area.getKeys();
      return area?.get ? Object.keys(await area.get(null)) : [];
    },
  };
}

function createDeviceId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ? `pl-${uuid}` : `pl-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

function isValidDeviceId(value) {
  return /^pl-[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/.test(String(value || "").trim());
}

function shortSuffix(deviceId) {
  const compact = String(deviceId || "").replace(/[^A-Za-z0-9]/g, "");
  return (compact.slice(-4) || "clone").toLowerCase();
}

function blankStatus() {
  return {
    state: "idle",
    deviceId: "",
    deviceName: "",
    browserVendor: "",
    nextPollAt: 0,
    lastPollAt: 0,
    lastTask: null,
    lastError: "",
  };
}

function safeUtf16Slice(text, maxLength) {
  if (maxLength <= 0) return "";
  if (maxLength >= text.length) return text;
  let end = maxLength;
  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function defaultAbortableSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(id);
      resolve();
    };
    const id = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function responseErrorCode(json) {
  const raw = json?.code ?? json?.data?.code ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

function isIdentityIllegalResponse(response, json) {
  return response?.status === 400 && responseErrorCode(json) === "IDENTITY_ILLEGAL";
}

function clampResult(value, maxBytes) {
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    text = JSON.stringify({ error: "unserializable_result" });
  }
  if (text == null) text = "null";
  const originalBytes = utf8.encode(text).byteLength;
  if (originalBytes <= maxBytes) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  const baseMarker = { truncated: true, originalBytes, preview: "" };
  const baseBytes = utf8.encode(JSON.stringify(baseMarker)).byteLength;
  if (baseBytes > maxBytes) {
    const minimal = { truncated: true, originalBytes };
    if (utf8.encode(JSON.stringify(minimal)).byteLength <= maxBytes) return minimal;
    return { truncated: true };
  }
  let lo = 0;
  let hi = Math.min(text.length, Math.max(0, maxBytes - baseBytes));
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = safeUtf16Slice(text, mid);
    const bytes = utf8.encode(JSON.stringify({ truncated: true, originalBytes, preview: candidate })).byteLength;
    if (bytes <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { truncated: true, originalBytes, preview: best };
}

function parseRetryAfterMs(header, nowMs) {
  if (header == null || header === "") return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(String(header));
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

function readNextPollMs(json, fallback) {
  const raw = json?.nextPollAfterMs ?? json?.next_poll_after_ms ?? fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

// The gateway can send an error envelope with HTTP 200 and even a null task.
function gatewayError(response, json, invalidResponse) {
  const envelopes = [json, json?.data];
  if (response?.status === 403 && responseErrorCode(json) === "cross_site_forbidden") {
    return "cross_site_forbidden";
  }
  if (response?.status === 401 || response?.status === 403 ||
      envelopes.some(body => String(body?.code ?? "").trim() === "-702")) return "auth_required";
  if (!response?.ok || response.status >= 500) {
    const code = typeof json?.code === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(json.code) ? " " + json.code : "";
    return `http_${response?.status || "network"}${code}`;
  }
  if (!json || typeof json !== "object" || Array.isArray(json) ||
      envelopes.some(body => body?.ok === false || body?.success === false || body?.error ||
        /^-\d+$/.test(String(body?.code ?? "").trim()))) return invalidResponse;
  return "";
}

async function readResponseBody(response) {
  try {
    return await response?.json?.();
  } catch {
    return null;
  }
}

function revokedPollStatus(revokedState) {
  return {
    state: "revoked",
    deviceId: "",
    nextPollAt: 0,
    lastError: revokedState.reason,
    revokedState,
  };
}

function interruptedTask(status) {
  if (status?.state === "revoked") {
    return {
      status: "failed",
      result: null,
      errorCode: DEVICE_REVOKED_ERROR,
      errorMessage: status.lastError,
      deviceRevoked: true,
      skipReport: true,
      revokedState: status.revokedState,
    };
  }
  return {
    status: "failed",
    result: null,
    errorCode: "task_cancelled",
    errorMessage: "任务已取消",
    ...(status?.reason === "stale_device" ? { skipReport: true } : {}),
  };
}

function staleDevice() {
  return { skipped: true, reason: "stale_device" };
}

function readTask(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const task = json.task || json.assignment || (Array.isArray(json.tasks) ? json.tasks[0] : null);
  if (!task || typeof task !== "object" || Array.isArray(task)) return null;
  const taskId = String(task.taskId || task.task_id || task.id || "").trim();
  const flowId = String(task.flowId || task.flow_id || "").trim();
  if (!taskId || !flowId) return null;
  const params = task.params && typeof task.params === "object" && !Array.isArray(task.params) ? task.params : {};
  const capabilityKind = String(task.capabilityKind || task.capability_kind || "flow").trim() || "flow";
  return {
    taskId,
    flowId,
    capabilityKind,
    params,
    leaseToken: String(task.leaseToken || task.lease_token || "").trim(),
  };
}

function formatRelayScopeIdentity(scope) {
  if (!scope || typeof scope !== "object") return null;
  const tenantId = String(scope.tenantId || "").trim();
  const userId = String(scope.userId || "").trim();
  const identify = String(scope.identify || "").trim();
  const edition = String(scope.edition ?? scope.clientType ?? "").trim();
  if (!tenantId || !userId || !["0", "1"].includes(identify) || !edition) return null;
  return {
    tenantId,
    userId,
    identify,
    edition,
    scope: [tenantId, userId, identify, edition].join(":"),
  };
}

export function createFlowTaskPoller(deps = {}) {
  const chromeApi = deps.chrome ?? globalThis.chrome;
  const hasExplicitPermissions = Object.hasOwn(deps, "permissions");
  const hasExplicitChrome = Object.hasOwn(deps, "chrome");
  const storage = deps.storage ?? chromeAreaAdapter(chromeApi?.storage?.local);
  const sessionStorage = deps.sessionStorage ?? chromeAreaAdapter(chromeApi?.storage?.session);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimerFn = deps.clearTimer ?? ((id) => clearTimeout(id));
  const sleepMs = deps.sleep ?? defaultAbortableSleep;
  const alarms = deps.alarms ?? chromeApi?.alarms ?? { async create() {}, async clear() {} };
  const runtime = deps.runtime ?? chromeApi?.runtime ?? { id: "", getManifest: () => ({}), getURL: () => "" };
  const nav = deps.navigator ?? globalThis.navigator;
  const maxResultBytes = deps.maxResultBytes ?? FLOW_TASK_DEFAULTS.maxResultBytes;
  const taskHeartbeatMs = deps.taskHeartbeatMs === 0
    ? 0
    : (Number.isFinite(Number(deps.taskHeartbeatMs)) && Number(deps.taskHeartbeatMs) > 0
      ? Number(deps.taskHeartbeatMs)
      : FLOW_TASK_DEFAULTS.taskHeartbeatMs);
  const allowBridgeAct = deps.allowBridgeAct !== false;

  const bridgeExecutor = deps.bridgeExecutor ?? createBridgeExecutor({
    bridge: deps.bridge,
    allowAct: allowBridgeAct,
    allowedOrigins: deps.allowedBridgeOrigins,
    maxResultBytes,
    now,
  });

  let relayClient = deps.relayClient ?? null;
  let timer = null;
  let busy = false;
  let inPoll = false;
  let activePollPromise = null;
  let resumeDirectAfterBusy = false;
  let failureStreak = 0;
  let memoryInstanceId = "";
  let pendingPreviousInstanceId = "";
  // 最近一次被服务端 2xx 非冲突确认并已写入 lastInstanceId 的实例 id。
  let acknowledgedInstanceId = "";
  let packagedCache = null;
  let generation = 0;
  let revokedState = null;
  let revocationUpdate = null;
  let lastWakeAt = null;
  let wakeInFlight = null;
  const activeControllers = new Set();

  const localExecutors = new Map();
  if (deps.executors && typeof deps.executors === "object") {
    for (const [id, fn] of Object.entries(deps.executors)) {
      if (typeof fn === "function") {
        localExecutors.set(id, { executor: fn, ...normalizeFlowMeta(id, {}) });
      }
    }
  }

  function resolveFlowEntry(flowId) {
    const local = localExecutors.get(flowId);
    if (typeof local?.executor === "function") return local;
    const globalEntry = remoteFlowRegistry.get(flowId);
    if (typeof globalEntry?.executor === "function") return globalEntry;
    return null;
  }

  function resolveFlowExecutor(flowId) {
    return resolveFlowEntry(flowId)?.executor ?? null;
  }

  function registerLocalFlowExecutor(flowId, fn, meta = {}) {
    const cleanId = String(flowId || "").trim().slice(0, 160);
    if (!cleanId) throw new TypeError("flowId 必须是非空字符串");
    if (typeof fn !== "function") throw new TypeError("executor 必须是函数");
    const entry = { executor: fn, ...normalizeFlowMeta(cleanId, meta) };
    localExecutors.set(cleanId, entry);
    return () => {
      if (localExecutors.get(cleanId) === entry) localExecutors.delete(cleanId);
    };
  }

  function listSupportedFlows() {
    return listRegisteredRemoteFlows(localExecutors);
  }

  function listPollerCapabilities() {
    const capabilities = listCapabilities({ executors: localExecutors, includeBridge: true, allowBridgeAct });
    return deps.crossBorder ? capabilities.concat(deps.crossBorder.capabilities) : capabilities;
  }

  function isRelayAggregating() {
    if (!relayClient) return false;
    if (typeof relayClient.isAggregating === "function") return Boolean(relayClient.isAggregating());
    return Boolean(typeof relayClient.isActiveAndConnected === "function" && relayClient.isActiveAndConnected());
  }

  async function isDirectRelayMode() {
    if (isRelayAggregating()) return false;
    if (!relayClient) return true;
    if (typeof relayClient.getStatus === "function") {
      try {
        const snap = await relayClient.getStatus();
        // A reconnecting socket temporarily reports "direct". Its bound device ID
        // must survive a cookie poll rejected before the relay handshake finishes.
        if (snap?.enabled && snap.relayId) return false;
        if (snap && typeof snap.relayMode === "string" && snap.relayMode) {
          return snap.relayMode === "direct";
        }
      } catch {
        // Fall through to connection state check.
      }
    }
    if (typeof relayClient.isActiveAndConnected === "function") {
      return !relayClient.isActiveAndConnected();
    }
    return true;
  }

  async function isRelayEnabledForWake() {
    if (isRelayAggregating()) return true;
    if (relayClient) {
      if (typeof relayClient.isActiveAndConnected === "function" && relayClient.isActiveAndConnected()) {
        return true;
      }
      if (typeof relayClient.getStatus === "function") {
        try {
          const snap = await relayClient.getStatus();
          if (snap && typeof snap.enabled === "boolean") return snap.enabled;
        } catch {
          // Fall back to persisted relay config.
        }
      }
    }
    const relayConfig = await storage.get(RELAY_CONFIG_STORAGE_KEY).catch(() => null);
    return relayConfig?.enabled === true;
  }

  async function hasGatewayHostPermission(baseUrl) {
    const api = hasExplicitPermissions
      ? deps.permissions
      : (hasExplicitChrome ? deps.chrome?.permissions : globalThis.chrome?.permissions);
    if (typeof api?.contains !== "function") return true;
    const pattern = gatewayOriginPattern(baseUrl);
    if (!pattern) return false;
    try {
      return (await api.contains({ origins: [pattern] })) === true;
    } catch {
      return false;
    }
  }

  function shellVersion() {
    try {
      return String(runtime.getManifest?.()?.version || "").trim();
    } catch {
      return "";
    }
  }

  function extensionId() {
    return String(runtime.id || "").trim();
  }

  function browserVendor() {
    return detectBrowserVendor(nav?.userAgent || "");
  }

  function browserProfileHint(opts = {}) {
    return detectBrowserProfileHint(nav, opts);
  }

  function provenance(config) {
    return {
      deviceName: normalizeDeviceName(config?.deviceName),
      accountSlot: String(config?.accountSlot || "").trim().slice(0, FLOW_TASK_DEFAULTS.maxAccountSlotLen),
      extensionId: extensionId(),
      shellVersion: shellVersion(),
      browserVendor: browserVendor(),
    };
  }

  async function readPackagedDefaults() {
    if (packagedCache) return packagedCache.value;
    if (Object.hasOwn(deps, "packagedDefaults")) {
      packagedCache = { value: rawObject(deps.packagedDefaults) };
      return packagedCache.value;
    }
    if (typeof fetchImpl !== "function" || typeof runtime.getURL !== "function") return {};
    let response;
    try {
      response = await fetchImpl(runtime.getURL("flow-release-defaults.json"));
    } catch {
      return {};
    }
    if (!response?.ok) {
      packagedCache = { value: {} };
      return packagedCache.value;
    }
    const defaults = await response.json();
    if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) {
      throw new Error("工作流发布配置无效。");
    }
    packagedCache = { value: defaults };
    return defaults;
  }

  async function readStoredRevocation() {
    return normalizeRevokedState(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState));
  }

  async function readDeviceRevocations() {
    const records = storage.getMany
      ? await storage.getMany(DEVICE_STATE_KEYS)
      : Object.fromEntries(await Promise.all(DEVICE_STATE_KEYS.map(async key => [key, await storage.get(key)])));
    const stored = normalizeRevokedState(records[FLOW_RELEASE_STORAGE_KEYS.revokedState]);
    const relay = records[RELAY_STATUS_STORAGE_KEY];
    if (relay?.state !== "revoked" && relay?.revoked !== true) return { stored };

    const saved = records[FLOW_RELEASE_STORAGE_KEYS.config];
    const activeId = String(saved?.deviceId || records[FLOW_RELEASE_DEVICE_ID_KEY] || "").trim();
    const relayDeviceId = String(relay.deviceId || "").trim();
    const requestGeneration = normalizeDeviceGeneration(saved?.deviceGeneration);
    const differentDevice = activeId && relayDeviceId && activeId !== relayDeviceId;
    // A replacement device can briefly see the terminal snapshot from a previous Relay session.
    if (requestGeneration > 0 && differentDevice) return { stored };
    return {
      stored,
      relayRevocation: {
        deviceId: activeId || relayDeviceId,
        ...(differentDevice ? { reportedDeviceId: relayDeviceId } : {}),
        reason: relay.revokedReason || "relay_revoked",
        scope: relay.revokedScope || "relay",
        gatewayBase: relay.baseUrl,
      },
      requestGeneration,
    };
  }

  async function readMergedConfig(packaged) {
    const [savedRaw, storedDeviceId, storedDeviceName, storedPolling] = await Promise.all([
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storage.get(FLOW_RELEASE_DEVICE_NAME_KEY),
      storage.get(FLOW_RELEASE_TASK_POLLING_KEY),
    ]);
    return mergeFlowReleaseSettings({
      packaged,
      saved: savedRaw,
      storedDeviceId,
      storedDeviceName,
      storedPolling,
    });
  }

  async function getRevokedStatus() {
    if (revocationUpdate) return revocationUpdate;
    if (revokedState) return revokedPollStatus(revokedState);
    const epoch = generation;
    const { stored, relayRevocation, requestGeneration } = await readDeviceRevocations();
    if (revocationUpdate) return revocationUpdate;
    if (revokedState) return revokedPollStatus(revokedState);
    if ((!stored && !relayRevocation) || epoch !== generation) return null;
    const status = stored
      ? await handleDeviceRevoked({ ...stored, deviceId: stored.revokedDeviceId }, {
          epoch,
          notifyRelay: stored.reason !== "device_removed",
        })
      : await handleDeviceRevoked(relayRevocation, {
          epoch,
          requestGeneration,
          fromStoredRelay: true,
        });
    return status?.state === "revoked" ? status : null;
  }

  async function loadConfig() {
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    const packaged = await readPackagedDefaults();
    const epoch = generation;
    const config = await withActiveDevice(epoch, async () => {
      const merged = await readMergedConfig(packaged);
      if (epoch !== generation) return undefined;
      if (merged.enabled && !merged.deviceId) {
        merged.deviceId = createDeviceId();
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId, merged.deviceId);
        await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, merged.deviceId);
      }
      merged.allowUnverifiedDev = false;
      return merged;
    });
    return await getRevokedStatus() ?? config ?? { enabled: false, deviceId: "" };
  }

  function beginOperation(signal) {
    const controller = new AbortController();
    activeControllers.add(controller);
    return {
      controller,
      epoch: generation,
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    };
  }

  async function operationStatus(operation) {
    return await getRevokedStatus() ?? (operation.epoch === generation ? null : staleDevice());
  }

  function invalidateDevice() {
    generation += 1;
    inPoll = false;
    busy = false;
    activePollPromise = null;
    resumeDirectAfterBusy = false;
    failureStreak = 0;
    memoryInstanceId = "";
    pendingPreviousInstanceId = "";
    acknowledgedInstanceId = "";
    clearArmedTimer();
    for (const controller of activeControllers) controller.abort();
  }

  function withActiveDevice(epoch, run) {
    return withFlowReleaseDeviceLock(async () => {
      const { stored, relayRevocation } = await readDeviceRevocations();
      if (stored || relayRevocation || revokedState || epoch !== generation) return undefined;
      return run();
    });
  }

  async function handleDeviceRevoked(event = {}, {
    epoch = generation, requestGeneration, notifyRelay = true, fromStoredRelay = false,
  } = {}) {
    if (revocationUpdate) return revocationUpdate;
    if (revokedState) return revokedPollStatus(revokedState);
    const stored = await readStoredRevocation();
    const config = stored ? null : await readMergedConfig(await readPackagedDefaults().catch(() => ({})));
    if (revocationUpdate) return revocationUpdate;
    if (revokedState) return revokedPollStatus(revokedState);
    if (epoch !== generation) return staleDevice();
    if (!stored && requestGeneration != null &&
        normalizeDeviceGeneration(config?.deviceGeneration) !== requestGeneration) return staleDevice();
    const activeDeviceId = stored?.revokedDeviceId || config?.deviceId || "";
    const deviceId = String(event.deviceId || activeDeviceId).trim();
    if (!fromStoredRelay && activeDeviceId && deviceId !== activeDeviceId) return staleDevice();

    generation = Math.max(generation, stored?.generation || 0);
    invalidateDevice();
    const candidate = stored || normalizeRevokedState({
      revoked: true,
      revokedAt: now(),
      revokedDeviceId: deviceId,
      reason: event.reason || DEVICE_REVOKED_ERROR,
      scope: event.scope,
      gatewayBase: event.gatewayBase || config?.baseUrl,
      serverRemoval: event.serverRemoval,
      generation,
    });
    revokedState = candidate;
    const finish = async () => {
      const persisted = await persistDeviceRevocation({
        ...candidate,
        storage,
        deviceId,
        requestGeneration,
        serverRemoval: event.serverRemoval ?? candidate.serverRemoval,
        generation,
      });
      if (!persisted) {
        revokedState = null;
        return staleDevice();
      }
      revokedState = persisted;
      const status = await withFlowReleaseDeviceLock(async () => {
        const current = await readStoredRevocation();
        if (!current || current.revokedDeviceId !== persisted.revokedDeviceId) return staleDevice();
        revokedState = current;
        await Promise.all([
          clearAlarm(),
          sessionStorage.remove?.(FLOW_TASK_STORAGE_KEYS.instanceId),
          storage.remove?.(FLOW_TASK_STORAGE_KEYS.lastInstanceId),
          storage.remove?.(PENDING_REPLACED_DEVICE_ID_KEY),
        ]);
        const terminal = revokedPollStatus(current);
        await storeStatus(terminal);
        return terminal;
      });
      if (status.state !== "revoked") return status;
      const revoked = status.revokedState;
      const detail = {
        deviceRevoked: revoked.scope === "device",
        deviceId: revoked.revokedDeviceId,
        reason: revoked.reason,
        scope: revoked.scope,
        gatewayBase: revoked.gatewayBase,
        ...(event.reportedDeviceId ? { reportedDeviceId: event.reportedDeviceId } : {}),
        revokedState: revoked,
      };
      if (notifyRelay) Promise.resolve().then(() => relayClient?.onDeviceRevoked?.(detail)).catch(() => {});
      Promise.resolve().then(() => runtime.sendMessage?.({ type: FLOW_RELEASE_MESSAGES.DEVICE_REVOKED, ...detail })).catch(() => {});
      return status;
    };
    revocationUpdate = finish().finally(() => { revocationUpdate = null; });
    return revocationUpdate;
  }

  async function checkOperationResponse(requestConfig, operation, status, body, error) {
    const revoked = isDeviceRevokedResponse(status, body, error) ||
      body?.deviceRevoked === true || error?.deviceRevoked === true;
    const requestedDeviceId = requestConfig.deviceId;
    if (revoked && requestedDeviceId && operation.epoch === generation) {
      const receivedId = body?.reportedDeviceId || error?.reportedDeviceId || extractRevokedDeviceId(body, error);
      return handleDeviceRevoked({
        deviceId: requestedDeviceId,
        ...(receivedId && receivedId !== requestedDeviceId ? { reportedDeviceId: receivedId } : {}),
        reason: body?.reason || body?.data?.reason || error?.reason || DEVICE_REVOKED_ERROR,
        scope: "device",
        gatewayBase: requestConfig.baseUrl,
      }, { epoch: operation.epoch, requestGeneration: normalizeDeviceGeneration(requestConfig.deviceGeneration) });
    }
    return operationStatus(operation);
  }

  function checkPreparationResponse(config, operation, result, error) {
    const prepared = error ?? result;
    const requestConfig = prepared?.requestGeneration !== undefined && prepared.deviceId
      ? { ...config, deviceId: prepared.deviceId, deviceGeneration: prepared.requestGeneration }
      : config;
    return checkOperationResponse(requestConfig, operation, result?.status, result, error);
  }

  const flowReleaseClient = deps.flowReleaseClient ?? createFlowReleaseClient({
    storage,
    getConfig: () => loadConfig(),
    getIdentity: (baseUrl, code, options) => fetchGatewayIdentity(baseUrl, fetchImpl, code, options),
    getShellVersion: () => shellVersion(),
    fetchImpl: (url, init = {}) => {
      const next = { ...init };
      if (!next.signal && typeof AbortSignal?.timeout === "function") next.signal = AbortSignal.timeout(10_000);
      return fetchImpl(url, next);
    },
  });

  /**
   * 通过本机 Relay（upstream.fetch）拉取签名工作流并在本地完成完整 Ed25519 验签，
   * 确保零登录从节点浏览器绝不降级 Ed25519 验签，且严格绑定 Daemon 已验真的 scope 与 baseUrl，
   * 避免误用从节点本地其他账号 Cookie 导致跨账号缓存污染或直连超时。
   */
  function createRelayFlowReleaseClient(relay, relayScope, relayBaseUrl, getRelayScope = null) {
    if (deps.flowReleaseClient) return deps.flowReleaseClient;
    if (!relay || typeof relay.fetchUpstreamOperation !== "function") return flowReleaseClient;
    const identityKeyOf = (id) => (id ? JSON.stringify([id.tenantId, id.userId, id.identify, id.edition]) : "");
    const readLiveIdentity = () => {
      if (typeof getRelayScope === "function") {
        return formatRelayScopeIdentity(getRelayScope());
      }
      return formatRelayScopeIdentity(relayScope);
    };
    let pinnedIdentity = null;
    let identityChanged = false;
    let identityMissing = false;
    const readCurrentIdentity = () => {
      if (identityMissing) return null;
      if (identityChanged) {
        throw Object.assign(new Error("Relay identity changed"), { code: "identity_changed" });
      }
      const live = readLiveIdentity();
      if (!live) return null;
      if (!pinnedIdentity) pinnedIdentity = live;
      return live;
    };
    const fallbackBase = String(relayBaseUrl || "").trim().replace(/\/+$/, "");

    const client = createFlowReleaseClient({
      storage,
      getConfig: async () => {
        const cfg = await loadConfig();
        if (cfg.state === "revoked") return cfg;
        const effectiveBase = fallbackBase || cfg.baseUrl;
        return {
          ...cfg,
          baseUrl: effectiveBase,
          enabled: Boolean(effectiveBase),
          allowUnverifiedDev: false,
        };
      },
      getIdentity: async () => readCurrentIdentity(),
      getShellVersion: () => shellVersion(),
      fetchImpl: async (url, init = {}) => {
        const target = String(url || "");
        const match = /\/api\/pagelens\/flows\/(resolve|payload|keys)$/u.exec(target);
        if (match) {
          let body = {};
          if (typeof init?.body === "string" && init.body) {
            try {
              body = JSON.parse(init.body);
            } catch {
              body = {};
            }
          }
          const operation = match[1];
          if (init.signal?.aborted) throw init.signal.reason;
          const res = await relay.fetchUpstreamOperation(operation, body);
          const status = Number(res?.status) || 502;
          const responseIdentity = formatRelayScopeIdentity(res?.verifiedScope);
          const liveNow = readLiveIdentity();
          if (isDeviceRevokedResponse(status, res?.body, null)) {
            return new Response(JSON.stringify(res?.body ?? {}), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (init.signal?.aborted) throw init.signal.reason;
          if (status >= 200 && status < 300) {
            if (!responseIdentity) {
              identityMissing = true;
              return new Response(JSON.stringify({ ok: false, code: "identity_unavailable" }), {
                status: operation === "keys" ? 403 : 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (
              !pinnedIdentity ||
              !liveNow ||
              identityKeyOf(responseIdentity) !== identityKeyOf(pinnedIdentity) ||
              identityKeyOf(responseIdentity) !== identityKeyOf(liveNow)
            ) {
              identityChanged = true;
              return new Response(JSON.stringify({ ok: false, code: "identity_changed" }), {
                status: operation === "keys" ? 403 : 200,
                headers: { "Content-Type": "application/json" },
              });
            }
          } else if (
            responseIdentity &&
            (!pinnedIdentity || identityKeyOf(responseIdentity) !== identityKeyOf(pinnedIdentity))
          ) {
            identityChanged = true;
          }
          return new Response(JSON.stringify(res?.body ?? {}), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        }
        // Relay 模式下严禁用本浏览器自身 Cookie 直接 POST /api/pagelens/flows/report，
        // 防止 Follower 登录另一公司账号时把原任务的 verify_fail / flowId 串报到别家账号；
        // 失败错误码与详情仅通过 task.report 回报给所属 scope。
        if (/\/api\/pagelens\/flows\/report$/u.test(target)) {
          return new Response(JSON.stringify({
            ok: false,
            skipped: true,
            code: "relay_telemetry_skipped",
          }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          ok: false,
          code: "relay_route_forbidden",
        }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    return {
      ...client,
      async reportFlowEvent() {
        return {
          ok: false,
          skipped: true,
          code: "relay_telemetry_skipped",
          reason: "Relay 模式跳过直接 Cookie 遥测，错误详情由 task.report 回报给任务所属账号。",
        };
      },
    };
  }

  function clearArmedTimer() {
    if (timer == null) return;
    clearTimerFn(timer);
    timer = null;
  }

  async function clearAlarm() {
    if (typeof alarms.clear !== "function") return;
    await alarms.clear(FLOW_TASK_POLL_ALARM);
  }

  async function createPollAlarm(delayInMinutes) {
    if (typeof alarms.create !== "function") return;
    const clamped = Math.max(ALARM_FLOOR_MINUTES, Number(delayInMinutes) || 0);
    try {
      await alarms.create(FLOW_TASK_POLL_ALARM, { delayInMinutes: clamped });
    } catch {
      await alarms.create(FLOW_TASK_POLL_ALARM, { delayInMinutes: Math.max(1, clamped) });
    }
  }

  async function armTaskWatchdogAlarm(epoch) {
    if (typeof alarms.create !== "function" || isRelayAggregating()) return;
    await withActiveDevice(epoch, async () => {
      if (epoch !== generation || isRelayAggregating()) return;
      await alarms.create(FLOW_TASK_POLL_ALARM, { delayInMinutes: TASK_WATCHDOG_ALARM_MINUTES });
    });
  }

  async function storeStatus(patch) {
    const current = rawObject(await storage.get(FLOW_TASK_STORAGE_KEYS.status));
    const next = { ...blankStatus(), ...current, ...patch };
    const compact = {
      state: String(next.state || "idle"),
      deviceId: String(next.deviceId || ""),
      deviceName: normalizeDeviceName(next.deviceName),
      browserVendor: String(next.browserVendor || ""),
      nextPollAt: Number(next.nextPollAt) || 0,
      lastPollAt: Number(next.lastPollAt) || 0,
      lastTask: next.lastTask && typeof next.lastTask === "object" ? next.lastTask : null,
      lastError: String(next.lastError || ""),
      ...(next.state === "revoked" && next.revokedState ? { revokedState: next.revokedState } : {}),
    };
    await storage.set(FLOW_TASK_STORAGE_KEYS.status, compact);
    return compact;
  }

  function writeStatus(patch, epoch = generation) {
    return withActiveDevice(epoch, () => storeStatus(patch));
  }

  async function getStatus() {
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    const saved = await storage.get(FLOW_TASK_STORAGE_KEYS.status);
    return saved && typeof saved === "object" ? { ...blankStatus(), ...saved } : blankStatus();
  }

  // A one-shot alarm can be consumed just before Chrome retires the worker.
  // A normal wake doesn't fire onStartup. Repair only a missing schedule,
  // without dispatching work here or shortening a server-requested backoff.
  async function restoreAlarmOnWake() {
    const epoch = generation;
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    const occupied = () => inPoll || busy || timer != null || isRelayAggregating();
    if (occupied() || typeof alarms.get !== "function" || typeof alarms.create !== "function") return;
    const previous = await getStatus();
    if (previous.state === "revoked") return previous;
    if (!previous.deviceId || previous.state === "disabled") return;
    if (previous.state === "relay_connected" && await isRelayEnabledForWake()) return;
    const config = await loadConfig();
    if (config.state === "revoked") return config;
    if (!config.enabled || config.taskPollingEnabled !== true || config.deviceId !== previous.deviceId) return;
    await withActiveDevice(epoch, async () => {
      if (await alarms.get(FLOW_TASK_POLL_ALARM) || occupied() || epoch !== generation) return;
      const remaining = (Number(previous.nextPollAt) || 0) - now();
      await createPollAlarm(remaining / 60_000);
    });
    return await getRevokedStatus() ?? undefined;
  }

  async function schedule(baseMs, epoch, jitterOptions = {}) {
    const delay = computeJitteredDelay(baseMs, { random, ...jitterOptions });
    const at = now() + delay;
    const config = await loadConfig().catch(() => ({}));
    return withActiveDevice(epoch, async () => {
      clearArmedTimer();
      await storeStatus({
        nextPollAt: at,
        deviceId: config.deviceId || "",
        deviceName: config.deviceName || "",
        browserVendor: browserVendor(),
      });
      if (epoch !== generation) return undefined;
      if (delay < ALARM_ONLY_AFTER_MS) {
        timer = setTimer(() => {
          if (epoch !== generation) return;
          timer = null;
          poll().catch(() => {});
        }, delay);
      }
      await createPollAlarm(delay / 60_000);
      return delay;
    });
  }

  async function stop(config = null, epoch = generation) {
    const current = config || await loadConfig().catch(() => ({}));
    if (current.state === "revoked") return current;
    if (epoch !== generation) return await getRevokedStatus() ?? staleDevice();
    resumeDirectAfterBusy = false;
    clearArmedTimer();
    const status = await withActiveDevice(epoch, async () => {
      await clearAlarm();
      return storeStatus({
        state: "disabled",
        nextPollAt: 0,
        deviceId: current.deviceId || "",
        deviceName: current.deviceName || "",
        browserVendor: browserVendor(),
        lastError: "",
      });
    });
    return status ?? await getRevokedStatus() ?? staleDevice();
  }

  /**
   * lastInstanceId 只记录“服务端已确认”的实例 id：这里只读不写，把尚未交接的旧 id
   * 放进 pendingPreviousInstanceId；真正写入延后到 2xx 非冲突 poll 响应之后（acknowledgeInstance）。
   * 否则连续两次快速重载会在服务端确认前覆盖 lastInstanceId，导致误报 deviceIdConflict。
   */
  async function adoptPendingPreviousInstanceId(currentId) {
    if (pendingPreviousInstanceId) return;
    try {
      const prior = String(await storage.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId) || "").trim();
      if (prior && prior !== currentId) pendingPreviousInstanceId = prior;
    } catch {
      // Best-effort local handoff tracking.
    }
  }

  async function ensureInstanceId() {
    try {
      const existing = await sessionStorage.get(FLOW_TASK_STORAGE_KEYS.instanceId);
      const saved = String(existing || "").trim();
      if (saved) {
        if (memoryInstanceId !== saved) {
          memoryInstanceId = saved;
          if (acknowledgedInstanceId !== saved) await adoptPendingPreviousInstanceId(saved);
        }
        return saved;
      }
    } catch {
      // session 不可用时退回进程内 id，避免把实例 id 写进会被克隆的 local storage。
    }
    if (!memoryInstanceId) {
      memoryInstanceId = globalThis.crypto?.randomUUID?.()
        || `mem-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
      await adoptPendingPreviousInstanceId(memoryInstanceId);
    }
    try {
      await sessionStorage.set(FLOW_TASK_STORAGE_KEYS.instanceId, memoryInstanceId);
    } catch {
      // 克隆体即使拷走了 local storage，也拿不到这份进程内 id。
    }
    return memoryInstanceId;
  }

  async function acknowledgeInstance(instanceId, replacedDeviceId, epoch) {
    const cleanId = String(instanceId || "").trim();
    if (!replacedDeviceId && (!cleanId || acknowledgedInstanceId === cleanId)) return;
    await withActiveDevice(epoch, async () => {
      if (cleanId && acknowledgedInstanceId !== cleanId) {
        try {
          const persisted = String(await storage.get(FLOW_TASK_STORAGE_KEYS.lastInstanceId) || "").trim();
          if (persisted !== cleanId) await storage.set(FLOW_TASK_STORAGE_KEYS.lastInstanceId, cleanId);
          acknowledgedInstanceId = cleanId;
        } catch {
          // Best-effort local handoff tracking.
        }
      }
      if (replacedDeviceId) {
        try {
          const pending = String(await storage.get(PENDING_REPLACED_DEVICE_ID_KEY) || "").trim();
          if (pending === replacedDeviceId) await storage.remove?.(PENDING_REPLACED_DEVICE_ID_KEY);
        } catch {
          // Next accepted poll retries the cleanup.
        }
      }
    });
  }

  function cleanReplacedDeviceId(raw) {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text || text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) return "";
    return text;
  }

  async function readPendingReplacedDeviceId(config) {
    try {
      const pending = cleanReplacedDeviceId(await storage.get(PENDING_REPLACED_DEVICE_ID_KEY));
      return pending && pending !== config?.deviceId ? pending : "";
    } catch {
      return "";
    }
  }

  async function rememberReplacedDeviceId(previousId, nextId) {
    const prev = cleanReplacedDeviceId(previousId);
    if (!prev || prev === nextId) return;
    try {
      const pending = cleanReplacedDeviceId(await storage.get(PENDING_REPLACED_DEVICE_ID_KEY));
      // 连续轮换时保留服务端真正认识的最早那个旧 id。
      if (pending && pending !== nextId) return;
      await storage.set(PENDING_REPLACED_DEVICE_ID_KEY, prev);
    } catch {
      // Best-effort: server falls back to profile-hint dedup.
    }
  }

  function buildPollBody({ config, instanceId, previousInstanceId, replacedDeviceId, who, profileMarker }) {
    return {
      deviceId: config.deviceId,
      instanceId,
      ...(previousInstanceId ? { previousInstanceId } : {}),
      ...(replacedDeviceId && replacedDeviceId !== config.deviceId ? { replacedDeviceId } : {}),
      deviceName: who.deviceName,
      accountSlot: who.accountSlot,
      extensionId: who.extensionId,
      shellVersion: who.shellVersion,
      browserVendor: who.browserVendor,
      browserProfileHint: browserProfileHint(profileMarker ? { profileMarker } : {}),
      supportedFlows: listSupportedFlows(),
      capabilities: listPollerCapabilities(),
      busy,
    };
  }

  async function clearStaleIndustryCode(config, epoch) {
    if (!String(config?.industryCode || "").trim()) return false;
    const cleared = await withActiveDevice(epoch, async () => {
      const saved = rawObject(await storage.get(FLOW_RELEASE_STORAGE_KEYS.config));
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode: "" });
      return true;
    });
    return cleared === true;
  }

  async function rotateDeviceIdForDirect(config, epoch) {
    if (typeof deps.flowRelease?.rotateDeviceIdForDirect === "function") {
      const rotated = await deps.flowRelease.rotateDeviceIdForDirect();
      const nextId = String(rotated?.deviceId || rotated || "").trim();
      if (nextId && nextId !== config.deviceId) {
        pendingPreviousInstanceId = "";
        await withActiveDevice(epoch, () => rememberReplacedDeviceId(config.deviceId, nextId));
        return nextId;
      }
    }
    return withActiveDevice(epoch, async () => {
      const [savedRaw, storedDeviceId] = await Promise.all([
        storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
        storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      ]);
      const saved = rawObject(savedRaw);
      const activeId = String(saved.deviceId || storedDeviceId || config.deviceId || "").trim();
      if (activeId && config.deviceId && activeId !== config.deviceId) {
        pendingPreviousInstanceId = "";
        await rememberReplacedDeviceId(config.deviceId, activeId);
        return activeId;
      }
      let nextId = createDeviceId();
      if (nextId === activeId || nextId === config.deviceId) nextId = createDeviceId();
      const nextGeneration = normalizeDeviceGeneration(saved.deviceGeneration) + 1;
      const nextConfig = {
        ...saved,
        deviceId: nextId,
        deviceGeneration: nextGeneration,
      };
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId, nextId);
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, nextConfig);
      await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, nextId);
      if (activeId) {
        await clearDeviceScopedCache(activeId, storage).catch(() => {});
      }
      await rememberReplacedDeviceId(activeId || config.deviceId, nextId);
      pendingPreviousInstanceId = "";
      await storeStatus({
        deviceId: nextId,
        deviceName: normalizeDeviceName(config.deviceName),
        browserVendor: browserVendor(),
        lastError: "",
      });
      return nextId;
    });
  }

  async function postJson(url, body, industryCode, signal) {
    if (typeof fetchImpl !== "function") throw new Error("fetch 不可用");
    const init = {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...industryHeaders(industryCode) },
      body: JSON.stringify(body),
    };
    const timeout = AbortSignal.timeout(10_000);
    init.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return fetchImpl(url, init);
  }

  async function backoff(message, epoch) {
    if (epoch !== generation) return;
    const step = BACKOFF_STEPS_MS[Math.min(failureStreak, BACKOFF_STEPS_MS.length - 1)];
    failureStreak += 1;
    await writeStatus({ state: "backoff", lastError: String(message || "network") }, epoch);
    await schedule(step, epoch);
    return step;
  }

  function healDeviceConflict(config, json, epoch) {
    return withActiveDevice(epoch, async () => {
      const suggested = String(json?.suggestedDeviceId || json?.suggested_device_id || "").trim();
      const newDeviceId = isValidDeviceId(suggested) ? suggested : createDeviceId();
      const saved = rawObject(await storage.get(FLOW_RELEASE_STORAGE_KEYS.config));
      let deviceName = normalizeDeviceName(config.deviceName);
      let healed = saved.deviceNameHealed === true;
      if (deviceName && !healed) {
        const suffix = `-${shortSuffix(newDeviceId)}`;
        const maxBaseLen = Math.max(0, FLOW_TASK_DEFAULTS.maxDeviceNameLen - suffix.length);
        deviceName = normalizeDeviceName(`${safeUtf16Slice(deviceName, maxBaseLen)}${suffix}`);
        healed = true;
      }
      const next = { ...saved, deviceId: newDeviceId, deviceName, deviceNameHealed: healed };
      pendingPreviousInstanceId = "";
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId, newDeviceId);
      await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, next);
      await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, newDeviceId);
      await storage.set(FLOW_RELEASE_DEVICE_NAME_KEY, deviceName);
      // 克隆体同时轮换 Profile marker（与 Relay applyIdentityRebind 一致），让 browserProfileHint 分叉，
      // 服务端不会把两台真实的克隆浏览器错误去重。此处绝不写 replacedDeviceId。
      await rotateProfileMarker(storage).catch(() => {});
      return storeStatus({
        state: "idle",
        deviceId: newDeviceId,
        deviceName,
        browserVendor: browserVendor(),
        lastPollAt: now(),
        lastError: "",
      });
    });
  }

  async function abortInterruptedTask(terminal, task, operation) {
    if (terminal) return interruptedTask(terminal);
    if (operation.signal.aborted && operation.epoch === generation) {
      const latestTerminal = await operationStatus(operation);
      if (latestTerminal) return interruptedTask(latestTerminal);
      const abortReason = String(operation.heartbeatAbortReason || "").trim();
      const abortStatus = abortReason === "expired" ? "expired" : "cancelled";
      await writeStatus({
        state: isRelayAggregating() ? "relay_connected" : "idle",
        lastTask: task ? { taskId: task.taskId, flowId: task.flowId, status: abortStatus, at: now() } : null,
        lastError: "",
      }, operation.epoch);
    }
    return interruptedTask(null);
  }

  async function sendTaskHeartbeat(config, task, operation, heartbeatSignal) {
    const stopped = await operationStatus(operation);
    if (stopped || operation.signal.aborted) return interruptedTask(stopped);
    if (heartbeatSignal?.aborted) return { ok: false, code: "aborted" };
    const url = `${String(config.baseUrl || "").replace(/\/+$/, "")}${FLOW_TASK_ROUTES.heartbeat(task.taskId)}`;
    const signal = heartbeatSignal ? AbortSignal.any([operation.signal, heartbeatSignal]) : operation.signal;
    let clearedIndustry = false;
    for (;;) {
      try {
        const response = await postJson(url, {
          deviceId: config.deviceId,
          leaseToken: task.leaseToken || "",
        }, config.industryCode, signal);
        const json = await readResponseBody(response);
        const terminal = await checkOperationResponse(config, operation, response?.status, json, null);
        if (terminal || operation.signal.aborted) return interruptedTask(terminal);
        if (isIdentityIllegalResponse(response, json) && !clearedIndustry && String(config.industryCode || "").trim()) {
          clearedIndustry = true;
          await clearStaleIndustryCode(config, operation.epoch);
          config.industryCode = "";
          const afterClear = await operationStatus(operation);
          if (afterClear || operation.signal.aborted) return interruptedTask(afterClear);
          if (heartbeatSignal?.aborted) return { ok: false, code: "aborted" };
          continue;
        }
        const errCode = responseErrorCode(json);
        if (response?.status === 409 && errCode === "lease_mismatch") {
          const remoteStatus = String(json?.status || json?.data?.status || "").trim();
          const reason = remoteStatus || "lease_mismatch";
          operation.heartbeatAbortReason = reason;
          operation.controller.abort(new Error(reason));
        } else if (response?.status === 404 && errCode === "task_not_found") {
          operation.heartbeatAbortReason = "task_not_found";
          operation.controller.abort(new Error("task_not_found"));
        }
        return { ok: Boolean(response?.ok && (json?.ok === true || json?.data?.ok === true)) };
      } catch (error) {
        if (heartbeatSignal?.aborted && !operation.signal.aborted) return { ok: false, code: "aborted" };
        const terminal = await checkOperationResponse(config, operation, null, null, error);
        if (terminal || operation.signal.aborted) return interruptedTask(terminal);
        return { ok: false, code: "network" };
      }
    }
  }

  function startDirectTaskHeartbeat(config, task, operation, reportViaRelay) {
    if (reportViaRelay || !task?.taskId || !task?.leaseToken || !taskHeartbeatMs) return () => {};
    let stopped = false;
    let hbTimer = null;
    const hbController = new AbortController();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (hbTimer != null) {
        clearTimerFn(hbTimer);
        hbTimer = null;
      }
      hbController.abort();
      operation.signal.removeEventListener("abort", stop);
    };
    const arm = () => {
      if (stopped || operation.signal.aborted || operation.epoch !== generation) return;
      const id = setTimer(() => {
        if (hbTimer === id) hbTimer = null;
        clearTimerFn(id);
        if (stopped || operation.signal.aborted || operation.epoch !== generation) return;
        sendTaskHeartbeat(config, task, operation, hbController.signal)
          .catch(() => {})
          .finally(() => {
            if (!stopped && !operation.signal.aborted && operation.epoch === generation) arm();
          });
      }, taskHeartbeatMs);
      hbTimer = id;
    };
    operation.signal.addEventListener("abort", stop, { once: true });
    arm();
    return stop;
  }

  async function reportTask(config, task, fields, operation) {
    const stopped = await operationStatus(operation);
    if (stopped || operation.signal.aborted) return abortInterruptedTask(stopped, task, operation);
    const who = provenance(config);
    const rawCode = fields.errorCode != null ? String(fields.errorCode).trim() : "";
    const rawMsg = fields.errorMessage != null ? String(fields.errorMessage).trim() : "";
    const body = {
      deviceId: config.deviceId,
      leaseToken: task.leaseToken || "",
      status: fields.status,
      result: fields.result === undefined ? null : fields.result,
      errorCode: rawCode ? rawCode.slice(0, FLOW_TASK_DEFAULTS.maxErrorCodeLen) : null,
      errorMessage: rawMsg ? rawMsg.slice(0, 1000) : null,
      deviceName: who.deviceName,
      accountSlot: who.accountSlot,
      extensionId: who.extensionId,
      shellVersion: who.shellVersion,
      browserVendor: who.browserVendor,
    };
    if (body.result != null) body.result = clampResult(body.result, maxResultBytes);
    const url = `${String(config.baseUrl || "").replace(/\/+$/, "")}${FLOW_TASK_ROUTES.report(task.taskId)}`;
    let clearedIndustry = false;
    for (let attempt = 0; attempt < REPORT_RETRY_DELAYS_MS.length; attempt += 1) {
      const delay = REPORT_RETRY_DELAYS_MS[attempt];
      if (delay > 0) {
        await sleepMs(delay, operation.signal);
        const interrupted = await operationStatus(operation);
        if (interrupted || operation.signal.aborted) return abortInterruptedTask(interrupted, task, operation);
      }
      for (;;) {
        try {
          const response = await postJson(url, body, config.industryCode, operation.signal);
          const json = await readResponseBody(response);
          const terminal = await checkOperationResponse(config, operation, response?.status, json, null);
          if (terminal || operation.signal.aborted) return abortInterruptedTask(terminal, task, operation);
          if (isIdentityIllegalResponse(response, json) && !clearedIndustry && String(config.industryCode || "").trim()) {
            clearedIndustry = true;
            await clearStaleIndustryCode(config, operation.epoch);
            config.industryCode = "";
            const afterClear = await operationStatus(operation);
            if (afterClear || operation.signal.aborted) return abortInterruptedTask(afterClear, task, operation);
            continue;
          }
          const errCode = responseErrorCode(json);
          const remoteStatus = String(json?.status || json?.data?.status || "").trim();
          if (response?.status === 409 && errCode === "lease_mismatch" && remoteStatus === "cancelled") {
            return { cancelled: true };
          }
          if (response?.status >= 500 && attempt < REPORT_RETRY_DELAYS_MS.length - 1) {
            break;
          }
          return gatewayError(response, json, "invalid_report_response") ||
            (json?.ok === true || json?.data?.ok === true ? "" : "invalid_report_response");
        } catch (error) {
          const terminal = await checkOperationResponse(config, operation, null, null, error);
          if (terminal || operation.signal.aborted) return abortInterruptedTask(terminal, task, operation);
          if (attempt < REPORT_RETRY_DELAYS_MS.length - 1) {
            break;
          }
          return "network";
        }
      }
    }
    return "network";
  }

  async function finishTaskReport(config, task, fields, { reportViaRelay, operation }) {
    const stopped = await operationStatus(operation);
    if (stopped || operation.signal.aborted) return abortInterruptedTask(stopped, task, operation);
    const clampedResult = fields.result != null ? clampResult(fields.result, maxResultBytes) : null;
    const rawCode = fields.errorCode != null ? String(fields.errorCode).trim() : "";
    const rawMsg = fields.errorMessage != null ? String(fields.errorMessage).trim() : "";
    const normalized = {
      status: fields.status === "succeeded" ? "succeeded" : "failed",
      result: clampedResult,
      errorCode: fields.status === "succeeded" ? null : (rawCode ? rawCode.slice(0, FLOW_TASK_DEFAULTS.maxErrorCodeLen) : "execution_failed"),
      errorMessage: fields.status === "succeeded" ? null : (rawMsg ? rawMsg.slice(0, 1000) : "任务执行失败"),
    };
    const reportError = reportViaRelay ? "" : await reportTask(config, task, normalized, operation);
    if (reportError && typeof reportError === "object") {
      if (reportError.cancelled === true) {
        await writeStatus({
          state: isRelayAggregating() ? "relay_connected" : "idle",
          lastTask: { taskId: task.taskId, flowId: task.flowId, status: "cancelled", at: now() },
          lastError: "",
        }, operation.epoch);
        return { status: "cancelled", result: null, errorCode: "task_cancelled", errorMessage: "任务已取消" };
      }
      return reportError;
    }
    if (reportError) {
      // The executor already ran. Do not re-run it or send a second failure report.
      await writeStatus({
        state: reportError === "auth_required"
          ? "auth_required"
          : reportError === "cross_site_forbidden"
            ? "permission_required"
            : "backoff",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "report_failed", at: now() },
        lastError: reportError,
      }, operation.epoch);
      return { status: "report_failed", errorCode: reportError };
    }
    await writeStatus({
      state: isRelayAggregating() ? "relay_connected" : "idle",
      lastTask: { taskId: task.taskId, flowId: task.flowId, status: normalized.status, at: now() },
      lastError: normalized.status === "failed" ? (normalized.errorMessage || "") : "",
    }, operation.epoch);
    const terminal = await operationStatus(operation);
    return terminal ? interruptedTask(terminal) : normalized;
  }

  async function executeTask(config, task, opts = {}) {
    const { operation, reportViaRelay } = opts;
    const runtimeConfig = { ...config };
    const stopped = await operationStatus(operation);
    if (stopped || operation.signal.aborted) return abortInterruptedTask(stopped, task, operation);
    const stopHeartbeat = startDirectTaskHeartbeat(runtimeConfig, task, operation, reportViaRelay);
    const finish = (fields) => {
      stopHeartbeat();
      return finishTaskReport(runtimeConfig, task, fields, opts);
    };
    try {

    if (task.capabilityKind === "cross_border") {
      // The direct poll response pins the authenticated owner. Never derive it
      // from user-supplied task params or an earlier cached login.
      const identity = formatRelayScopeIdentity(reportViaRelay ? opts.relayScope : opts.gatewayScope);
      const baseUrl = reportViaRelay ? opts.relayBaseUrl : runtimeConfig.baseUrl;
      if (!deps.crossBorder || !identity || !baseUrl) {
        return finish({ status: "failed", errorCode: reportViaRelay ? "relay_required" : "identity_unavailable",
          errorMessage: "无法核验跨境任务身份，请检查工作台登录状态和服务版本。" });
      }
      const check = async () => {
        operation.signal.throwIfAborted();
        let current;
        if (reportViaRelay) {
          current = formatRelayScopeIdentity(opts.getRelayScope?.());
        } else {
          const config = await loadConfig();
          if (!config.enabled || !config.taskPollingEnabled || isRelayAggregating() ||
              config.baseUrl !== baseUrl || config.deviceId !== runtimeConfig.deviceId ||
              config.industryCode !== runtimeConfig.industryCode || config.accountSlot !== runtimeConfig.accountSlot)
            throw Error("浏览器连接已变化，请重新发起任务。");
          current = await fetchGatewayIdentity(baseUrl, fetchImpl, config.industryCode, { signal: operation.signal });
        }
        if (await operationStatus(operation) || !current ||
            ["tenantId", "userId", "identify", "edition"].some(key => current[key] !== identity[key]))
          throw Error("浏览器登录身份已变化，请重新发起任务。");
        operation.signal.throwIfAborted();
      };
      try {
        const receipt = await deps.crossBorder.execute(task, { signal: operation.signal, scope: identity,
          baseUrl, check });
        return finish(receipt);
      } catch (error) {
        return finish({ status: "failed", errorCode: "cross_border_failed",
          errorMessage: error?.message || "跨境任务未完成，请核对店铺登录状态。" });
      }
    }

    // 受控 Bridge 任务：严格走 bridge-executor 白名单，绝不允许绕过
    if (task.capabilityKind === "bridge") {
      try {
        const res = await bridgeExecutor.execute(task.flowId, task.params, {
          taskId: task.taskId,
          signal: operation.signal,
        });
        const terminal = await checkOperationResponse(runtimeConfig, operation, res?.status, res, null);
        if (terminal || operation.signal.aborted) return abortInterruptedTask(terminal, task, operation);
        if (res.ok) return finish({ status: "succeeded", result: res.result });
        return finish({
          status: "failed",
          errorCode: res.errorCode || "bridge_execution_failed",
          errorMessage: res.errorMessage || "Bridge 执行失败",
        });
      } catch (error) {
        const terminal = await checkOperationResponse(runtimeConfig, operation, null, null, error);
        if (terminal || operation.signal.aborted) return abortInterruptedTask(terminal, task, operation);
        throw error;
      }
    }

    // 所有远程 Flow 任务：强制走 flowReleaseClient.prepareFlowExecution() 完成 Ed25519 验签（绝不降级）
    const flowEntry = resolveFlowEntry(task.flowId);
    const requireWrite = flowEntry?.sideEffect === "write";
    const activeRelay = opts.relayClient ?? (reportViaRelay ? relayClient : null);
    let activeReleaseClient = flowReleaseClient;
    if (reportViaRelay || activeRelay) {
      if (!deps.flowReleaseClient && (!activeRelay || typeof activeRelay.fetchUpstreamOperation !== "function")) {
        return finish({
          status: "failed",
          errorCode: "relay_not_connected",
          errorMessage: "本机中继未就绪，拒绝通过浏览器 Cookie 回退拉取流程。",
        });
      }
      activeReleaseClient = createRelayFlowReleaseClient(
        activeRelay,
        opts.relayScope,
        opts.relayBaseUrl,
        opts.getRelayScope,
      );
    }

    async function prepareWorkflow(prepareOpts) {
      let result = await activeReleaseClient.prepareFlowExecution(task.flowId, prepareOpts);
      const initialTerminal = await checkPreparationResponse(runtimeConfig, operation, result, null);
      if (initialTerminal || operation.signal.aborted) return { prepared: result, terminal: initialTerminal };
      if (result && result.allowed !== true && (result.decision === "unknown_key" || result.code === "unknown_key")) {
        const refreshFn = typeof activeReleaseClient.refreshSigningKeys === "function"
          ? (o) => activeReleaseClient.refreshSigningKeys(o)
          : (!reportViaRelay && !activeRelay && typeof deps.flowRelease?.refreshSigningKeys === "function"
            ? (o) => deps.flowRelease.refreshSigningKeys(o)
            : null);
        if (refreshFn) {
          let refreshed = null;
          try {
            refreshed = await refreshFn({ signal: operation.signal });
          } catch (refreshError) {
            const refreshTerminal = await checkPreparationResponse(runtimeConfig, operation, null, refreshError);
            if (refreshTerminal || operation.signal.aborted) return { prepared: result, terminal: refreshTerminal };
          }
          if (refreshed) {
            const refreshTerminal = await checkPreparationResponse(runtimeConfig, operation, refreshed, null);
            if (refreshTerminal || operation.signal.aborted) return { prepared: result, terminal: refreshTerminal };
            if (refreshed.ok === true) {
              result = await activeReleaseClient.prepareFlowExecution(task.flowId, prepareOpts);
              const retryTerminal = await checkPreparationResponse(runtimeConfig, operation, result, null);
              return { prepared: result, terminal: retryTerminal };
            }
          }
        }
      }
      return { prepared: result, terminal: null };
    }

    let prepared;
    let prepTerminal = null;
    try {
      ({ prepared, terminal: prepTerminal } = await prepareWorkflow({ requireWrite, signal: operation.signal }));
    } catch (error) {
      const terminal = await checkPreparationResponse(runtimeConfig, operation, null, error);
      if (terminal || operation.signal.aborted) return abortInterruptedTask(terminal, task, operation);
      return finish({
        status: "failed",
        errorCode: error?.code || error?.decision || "verify_failed",
        errorMessage: error?.message || "Ed25519 验签失败",
      });
    }
    if (prepTerminal || operation.signal.aborted) return abortInterruptedTask(prepTerminal, task, operation);
    if (!prepared || prepared.allowed !== true || prepared.mode !== "remote") {
      return finish({
        status: "failed",
        errorCode: prepared?.decision || "verify_failed",
        errorMessage: prepared?.message || prepared?.reason || "Ed25519 验签未通过",
      });
    }
    if ((reportViaRelay || activeRelay) && typeof opts.getRelayScope === "function") {
      const liveNow = formatRelayScopeIdentity(opts.getRelayScope());
      if (!liveNow) {
        return finish({
          status: "failed",
          errorCode: "identity_unavailable",
          errorMessage: "本机中继身份已断开，已中止任务执行。",
        });
      }
      const verified = prepared.verifiedIdentity;
      if (
        !verified ||
        verified.tenantId !== liveNow.tenantId ||
        verified.userId !== liveNow.userId ||
        verified.identify !== liveNow.identify ||
        verified.edition !== liveNow.edition
      ) {
        return finish({
          status: "failed",
          errorCode: "identity_changed",
          errorMessage: "本机中继身份或行业版本已变更，已中止任务执行。",
        });
      }
    }
    const executor = resolveFlowExecutor(task.flowId);
    if (typeof executor !== "function") {
      return finish({
        status: "failed",
        errorCode: "unsupported_flow",
        errorMessage: `不支持的远程流程 ${task.flowId}`,
      });
    }
    try {
      const execOpts = {
        headless: true,
        paramsCap: prepared.paramsCap,
        remotePayload: prepared.payload,
        signal: operation.signal,
      };
      // The relay path is read-only. Only the authenticated local browser can
      // use its own gateway model or a locally saved CRM opt-in.
      if (task.flowId === XHS_PILOT_FLOW_ID && !reportViaRelay && !activeRelay &&
          prepared.verifiedIdentity && !prepared.degradedOffline) {
        const { baseUrl, deviceId, accountSlot, industryCode } = runtimeConfig;
        const identity = prepared.verifiedIdentity;
        execOpts.flowReleaseStatus = {
          enabled: true,
          baseUrl,
          deviceId,
          accountSlot,
          industryCode,
          identity,
          hasHostPermission: true,
        };
        execOpts.confirmCrmWrite = async () => {
          if (await operationStatus(operation) || operation.signal.aborted) return false;
          const current = await loadConfig();
          if (!current.enabled || current.baseUrl !== baseUrl || current.deviceId !== deviceId ||
              current.accountSlot !== accountSlot || current.industryCode !== industryCode) return false;
          const { prepared: fresh, terminal: freshTerminal } = await prepareWorkflow({ requireWrite: true, signal: operation.signal });
          if (freshTerminal || operation.signal.aborted) return false;
          return Boolean(fresh?.allowed && fresh.mode === "remote" && !fresh.degradedOffline &&
            fresh.verifiedIdentity?.scope && fresh.verifiedIdentity.scope === identity.scope);
        };
      } else if (task.flowId === XHS_PILOT_FLOW_ID && (reportViaRelay || activeRelay) && prepared.verifiedIdentity) {
        // Relay stays read-only: no gateway model client and no CRM write confirmation.
        // The verified identity still isolates the local dedup ledger per account.
        const { baseUrl, deviceId, accountSlot, industryCode } = runtimeConfig;
        execOpts.dedupScopeStatus = {
          enabled: true,
          baseUrl,
          deviceId,
          accountSlot,
          industryCode,
          identity: prepared.verifiedIdentity,
          readOnlyRelay: true,
        };
      }
      const result = await executor(task.params, execOpts);
      return finish({ status: "succeeded", result });
    } catch (error) {
      const terminal = await checkOperationResponse(runtimeConfig, operation, null, null, error);
      if (terminal || operation.signal.aborted) return abortInterruptedTask(terminal, task, operation);
      return finish({
        status: "failed",
        errorCode: error?.code || "execution_failed",
        errorMessage: error?.message || "任务执行失败",
      });
    }
    } finally {
      stopHeartbeat();
    }
  }

  async function executeDispatchedTask(task, opts = {}) {
    const terminal = await getRevokedStatus();
    if (terminal) return interruptedTask(terminal);
    if (busy) {
      return {
        status: "failed",
        result: null,
        errorCode: "device_busy",
        errorMessage: "设备正在执行其他远程任务",
      };
    }
    busy = true;
    const operation = beginOperation(opts.signal);
    try {
      const config = await loadConfig();
      const stopped = await operationStatus(operation);
      if (stopped || operation.signal.aborted) return interruptedTask(stopped);
      await writeStatus({
        state: "running",
        deviceId: config.deviceId,
        deviceName: normalizeDeviceName(config.deviceName),
        browserVendor: browserVendor(),
        lastError: "",
      }, operation.epoch);
      return await executeTask(config, task, {
        ...opts,
        operation,
        reportViaRelay: opts.reportViaRelay !== false,
      });
    } finally {
      activeControllers.delete(operation.controller);
      if (operation.epoch === generation) {
        busy = false;
        if (resumeDirectAfterBusy && !isRelayAggregating() && timer == null && !inPoll) {
          resumeDirectAfterBusy = false;
          void kick().catch(() => {});
        }
      }
    }
  }

  async function getDeviceMetadata() {
    const [config, savedRaw, storedPolling, profileMarker] = await Promise.all([
      loadConfig(),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_TASK_POLLING_KEY),
      readProfileMarker(storage).catch(() => ""),
    ]);
    const saved = rawObject(savedRaw);
    const explicitPaused = Object.hasOwn(saved, "taskPollingEnabled")
      ? saved.taskPollingEnabled === false
      : storedPolling === false;
    const who = provenance(config);
    return {
      deviceName: who.deviceName,
      accountSlot: who.accountSlot,
      shellVersion: who.shellVersion,
      browserVendor: who.browserVendor,
      browserProfileHint: browserProfileHint({
        deviceName: who.deviceName,
        profileMarker,
      }),
      supportedFlows: listSupportedFlows(),
      capabilities: listPollerCapabilities(),
      siteSessions: [],
      status: explicitPaused || config.state === "revoked" ? 2 : 1,
      busy,
    };
  }

  async function doPoll(operation) {
    const { epoch, signal } = operation;
    let config = await loadConfig();
    const stopped = await operationStatus(operation);
    if (stopped) return stopped;
    if (isRelayAggregating()) {
      await setRelayConnected(config, epoch, true);
      return { ok: true, mode: "relay", skipped: true };
    }
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config, epoch);
    const hasHostPermission = await hasGatewayHostPermission(config.baseUrl);
    const afterPermCheck = await operationStatus(operation);
    if (afterPermCheck) return afterPermCheck;
    if (!hasHostPermission) {
      failureStreak = 0;
      const who = provenance(config);
      await writeStatus({
        state: "permission_required",
        deviceId: config.deviceId,
        deviceName: who.deviceName,
        browserVendor: who.browserVendor,
        lastPollAt: now(),
        lastError: "permission_required",
      }, epoch);
      await schedule(FLOW_TASK_DEFAULTS.authBackoffMs, epoch);
      return { ok: false, code: "permission_required" };
    }
    const instanceId = await withActiveDevice(epoch, ensureInstanceId);
    if (!instanceId) return await operationStatus(operation) ?? staleDevice();
    const profileMarker = await getOrCreateProfileMarker(storage).catch(() => "");
    let replacedDeviceId = "";
    let rotatedForRelayUnauthorized = false;
    let clearedIndustryCode = false;
    let response;
    let json;
    for (;;) {
      const who = provenance(config);
      await writeStatus({
        state: busy ? "running" : "polling",
        deviceId: config.deviceId,
        deviceName: who.deviceName,
        browserVendor: who.browserVendor,
        lastError: "",
      }, epoch);
      const beforeRequest = await operationStatus(operation);
      if (beforeRequest) return beforeRequest;
      const url = `${String(config.baseUrl || "").replace(/\/+$/, "")}${FLOW_TASK_ROUTES.poll}`;
      replacedDeviceId = await readPendingReplacedDeviceId(config);
      try {
        response = await postJson(
          url,
          buildPollBody({
            config,
            instanceId,
            previousInstanceId: pendingPreviousInstanceId,
            replacedDeviceId,
            who,
            profileMarker,
          }),
          config.industryCode,
          signal,
        );
      } catch (error) {
        const terminal = await checkOperationResponse(config, operation, null, null, error);
        if (terminal) return terminal;
        await backoff(error?.message || "network", epoch);
        return { ok: false, code: "network" };
      }
      json = await readResponseBody(response);
      const terminal = await checkOperationResponse(config, operation, response?.status, json, null);
      if (terminal) return terminal;
      if (
        response?.status === 401 &&
        responseErrorCode(json) === "relay_unauthorized" &&
        !rotatedForRelayUnauthorized
      ) {
        if (!await isDirectRelayMode()) {
          // A relay-bound ID cannot poll over cookies. This says nothing about
          // the user's gateway login. Leave ownership with the reconnecting relay.
          if (isRelayAggregating()) {
            await setRelayConnected(config, epoch, true);
            return { ok: true, mode: "relay", skipped: true };
          }
          await backoff("等待本机中继恢复连接", epoch);
          return { ok: false, code: "relay_pending" };
        }
        rotatedForRelayUnauthorized = true;
        const rotatedId = await rotateDeviceIdForDirect(config, epoch);
        const afterRotate = await operationStatus(operation);
        if (afterRotate) return afterRotate;
        if (rotatedId) {
          config = await loadConfig();
          const afterReload = await operationStatus(operation);
          if (afterReload) return afterReload;
          if (isRelayAggregating()) {
            await setRelayConnected(config, epoch, true);
            return { ok: true, mode: "relay", skipped: true };
          }
          if (!config.enabled || config.taskPollingEnabled !== true) return stop(config, epoch);
          continue;
        }
      }
      if (
        isIdentityIllegalResponse(response, json) &&
        !clearedIndustryCode &&
        String(config.industryCode || "").trim()
      ) {
        clearedIndustryCode = true;
        const cleared = await clearStaleIndustryCode(config, epoch);
        const afterClear = await operationStatus(operation);
        if (afterClear) return afterClear;
        if (cleared) {
          config = await loadConfig();
          const afterReload = await operationStatus(operation);
          if (afterReload) return afterReload;
          if (!config.enabled || config.taskPollingEnabled !== true) return stop(config, epoch);
          config = { ...config, industryCode: "" };
          continue;
        }
      }
      break;
    }
    if (response?.status === 429) {
      failureStreak = 0;
      const retryAfter = parseRetryAfterMs(response.headers?.get?.("Retry-After"), now());
      const wait = Math.max(RATE_LIMIT_FLOOR_MS, retryAfter ?? readNextPollMs(json, RATE_LIMIT_FLOOR_MS));
      await writeStatus({ state: "backoff", lastPollAt: now(), lastError: "rate_limited" }, epoch);
      await schedule(wait, epoch, { minMs: wait, maxMs: Math.max(FLOW_TASK_DEFAULTS.maxPollMs, wait) });
      return { ok: false, code: "rate_limited" };
    }
    const error = gatewayError(response, json, "invalid_poll_response");
    if (error === "cross_site_forbidden") {
      failureStreak = 0;
      await writeStatus({ state: "permission_required", lastPollAt: now(), lastError: "cross_site_forbidden" }, epoch);
      await schedule(FLOW_TASK_DEFAULTS.authBackoffMs, epoch);
      return { ok: false, code: "cross_site_forbidden" };
    }
    if (error === "auth_required") {
      failureStreak = 0;
      await writeStatus({ state: "auth_required", lastPollAt: now(), lastError: "auth_required" }, epoch);
      await schedule(FLOW_TASK_DEFAULTS.authBackoffMs, epoch);
      return { ok: false, code: "auth_required" };
    }
    if (error ||
        !["nextPollAfterMs", "next_poll_after_ms", "task", "tasks", "assignment", "deviceIdConflict"].some(key => Object.hasOwn(json, key))) {
      await backoff(error || "invalid_poll_response", epoch);
      return { ok: false, code: error.startsWith("http_") ? "http" : "invalid_poll_response" };
    }
    failureStreak = 0;
    pendingPreviousInstanceId = "";
    if (json.deviceIdConflict === true) {
      await healDeviceConflict(config, json, epoch);
      await schedule(CONFLICT_REPOLL_MS, epoch);
      return { ok: true, healed: true };
    }
    await acknowledgeInstance(instanceId, replacedDeviceId, epoch);
    const task = readTask(json);
    const nextDelay = readNextPollMs(json, task ? FLOW_TASK_DEFAULTS.activePollMs : FLOW_TASK_DEFAULTS.idlePollMs);
    await writeStatus({ state: task ? "running" : "idle", lastPollAt: now(), lastError: "" }, epoch);
    if (!task || busy) {
      await schedule(nextDelay, epoch);
      return task ? { ok: true, busy: true } : { ok: true, task: null };
    }
    if (epoch !== generation) return await operationStatus(operation) ?? staleDevice();
    let outcome;
    clearArmedTimer();
    busy = true;
    await armTaskWatchdogAlarm(epoch);
    try {
      outcome = await executeTask(config, task, { operation, reportViaRelay: false, gatewayScope: json.gatewayScope });
    } finally {
      if (epoch === generation) busy = false;
    }
    const afterTask = await operationStatus(operation);
    if (afterTask) return afterTask;
    if (outcome.status === "report_failed") {
      if (!isRelayAggregating()) {
        if (outcome.errorCode === "auth_required" || outcome.errorCode === "cross_site_forbidden") {
          await schedule(FLOW_TASK_DEFAULTS.authBackoffMs, epoch);
        } else {
          await backoff(outcome.errorCode, epoch);
        }
      }
      return { ok: false, code: "report_failed", task: task.taskId };
    }
    if (!isRelayAggregating()) {
      await schedule(nextDelay, epoch);
    }
    return { ok: true, task: task.taskId };
  }

  async function runPollOperation(operation) {
    try {
      const result = await doPoll(operation);
      return await operationStatus(operation) ?? result;
    } catch (error) {
      const stopped = await checkOperationResponse({}, operation, null, null, error);
      if (stopped) return stopped;
      await backoff(error?.message || "poll_failed", operation.epoch);
      return await operationStatus(operation) ?? { ok: false, code: "poll_failed" };
    } finally {
      activeControllers.delete(operation.controller);
      if (operation.epoch === generation) {
        inPoll = false;
        if (resumeDirectAfterBusy && !isRelayAggregating() && timer == null && !busy) {
          resumeDirectAfterBusy = false;
          void kick().catch(() => {});
        }
      }
    }
  }

  function claimPollCycle() {
    if (inPoll || busy || activePollPromise) return null;
    const operation = beginOperation();
    let settle;
    const lifecycle = new Promise(resolve => { settle = resolve; });
    inPoll = true;
    activePollPromise = lifecycle;
    return { operation, lifecycle, settle };
  }

  function releasePollCycle(operation, lifecycle) {
    const ownsCycle = activePollPromise === lifecycle;
    if (ownsCycle && operation.epoch === generation && inPoll) inPoll = false;
    if (ownsCycle) activePollPromise = null;
    activeControllers.delete(operation.controller);
  }

  async function poll() {
    const claimed = claimPollCycle();
    if (!claimed) return { ok: true, busy: true, skipped: true };
    const { operation, lifecycle, settle } = claimed;
    try {
      const terminal = await getRevokedStatus();
      if (terminal) {
        settle(terminal);
        return terminal;
      }
      const result = await runPollOperation(operation);
      settle(result);
      return result;
    } catch (error) {
      const failed = { ok: false, code: "poll_failed", error: error?.message || "poll_failed" };
      settle(failed);
      return failed;
    } finally {
      releasePollCycle(operation, lifecycle);
    }
  }

  async function joinPollNow({ resetBackoff = true } = {}) {
    for (;;) {
      const inflight = activePollPromise;
      if (inflight) {
        const settled = await inflight.catch(() => {});
        if (activePollPromise && activePollPromise !== inflight) continue;
        if (settled && typeof settled === "object") return settled;
        return getStatus();
      }
      if (inPoll) {
        await Promise.resolve();
        if (activePollPromise) continue;
        if (inPoll) return { ok: true, busy: true, skipped: true };
      }
      const terminal = await getRevokedStatus();
      if (terminal) return terminal;
      if (activePollPromise || inPoll) continue;
      if (busy) return { ok: true, busy: true, skipped: true };
      clearArmedTimer();
      if (resetBackoff) failureStreak = 0;
      const result = await poll();
      if (result?.busy === true && result?.skipped === true && (activePollPromise || inPoll)) continue;
      return result;
    }
  }

  /**
   * 手动立即轮询。默认 resetBackoff：手动重试不会把退避阶梯继续往上推。
   */
  async function pollNow(options = {}) {
    const resetBackoff = options?.resetBackoff !== false;
    if (options?.waitForInFlight === true) return joinPollNow({ resetBackoff });
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    if (inPoll || busy || activePollPromise) return { ok: true, busy: true, skipped: true };
    clearArmedTimer();
    if (resetBackoff) failureStreak = 0;
    return poll();
  }

  async function onAlarm(alarm) {
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    if (alarm?.name && alarm.name !== FLOW_TASK_POLL_ALARM) return { skipped: true };
    if (isRelayAggregating()) {
      clearArmedTimer();
      return { skipped: true, reason: "relay_connected" };
    }
    if (busy) {
      await armTaskWatchdogAlarm(generation);
      return { skipped: true, reason: "busy" };
    }
    if (timer != null || inPoll) return { skipped: true, reason: timer != null ? "active_timer" : "busy" };
    return poll();
  }

  async function onConfigChanged() {
    const epoch = generation;
    const config = await loadConfig();
    if (config.state === "revoked") return config;
    if (epoch !== generation) return await getRevokedStatus() ?? staleDevice();
    if (relayClient?.isActiveAndConnected?.()) {
      await relayClient.pushDeviceStatus?.().catch(() => {});
    }
    if (isRelayAggregating()) {
      return setRelayConnected(config, epoch);
    }
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config, epoch);
    return pollNow();
  }

  async function setRelayConnected(config, epoch, clearSchedule = false) {
    const status = await withActiveDevice(epoch, async () => {
      if (clearSchedule) {
        clearArmedTimer();
        await clearAlarm();
      }
      return storeStatus({
        state: "relay_connected",
        nextPollAt: 0,
        deviceId: config.deviceId || "",
        deviceName: config.deviceName || "",
        browserVendor: browserVendor(),
        ...(clearSchedule ? { lastError: "" } : {}),
      });
    });
    return status ?? await getRevokedStatus() ?? staleDevice();
  }

  /**
   * 事件驱动唤醒（启动、网络恢复、授权变化等）。`resetBackoff: true` 时清零失败阶梯并取消
   * 已排队的退避定时器，立即重连，而不是等待退避/闹钟到期。
   */
  async function kick(options = {}) {
    const epoch = generation;
    const config = await loadConfig();
    if (config.state === "revoked") return config;
    if (epoch !== generation) return await getRevokedStatus() ?? staleDevice();
    if (isRelayAggregating()) return setRelayConnected(config, epoch, true);
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config, epoch);
    if (options?.resetBackoff === true && !inPoll && !busy && !activePollPromise) {
      failureStreak = 0;
      clearArmedTimer();
    }
    return poll();
  }

  function originOf(url) {
    try {
      const parsed = new URL(String(url || ""));
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : "";
    } catch {
      return "";
    }
  }

  function directPollInFlight() {
    return Boolean(inPoll || busy || activePollPromise);
  }

  /**
   * 事件驱动的“退化才唤醒”：仅在直连轮询处于退避/待授权/过期空闲时 kick({resetBackoff})。
   * 绝不绕过 429 Retry-After、撤销、停用、Relay 聚合与进行中的轮询；被动来源受 5s 冷却约束。
   * 返回后 kick 异步进行（不等待轮询或任务执行完成）；`wait: true` 仅供测试等待 kick 结果。
   */
  async function wakeIfDegraded({ reason, origin, force, wait } = {}) {
    const wakeReason = String(reason || "wake").slice(0, 64);
    const skip = (code, extra = {}) => ({ ok: true, skipped: true, reason: code, wakeReason, ...extra });
    if (directPollInFlight()) return skip("in_flight");
    if (wakeInFlight) return skip("wake_in_flight");
    if (isRelayAggregating()) return skip("relay_connected");
    if (force !== true && lastWakeAt != null && now() - lastWakeAt < WAKE_PASSIVE_COOLDOWN_MS) {
      return skip("cooldown", { retryInMs: WAKE_PASSIVE_COOLDOWN_MS - (now() - lastWakeAt) });
    }
    let release;
    const claim = new Promise(resolve => { release = resolve; });
    wakeInFlight = claim;
    const done = (result) => {
      if (wakeInFlight === claim) wakeInFlight = null;
      release();
      return result;
    };
    try {
      const epoch = generation;
      if (await getRevokedStatus()) return done(skip("revoked"));
      const status = await getStatus();
      const state = String(status?.state || "idle");
      if (state === "revoked") return done(skip("revoked"));
      if (state === "disabled") return done(skip("disabled"));
      const config = await loadConfig();
      if (config.state === "revoked") return done(skip("revoked"));
      if (!config.enabled) return done(skip("disabled"));
      if (config.taskPollingEnabled !== true) return done(skip("polling_disabled"));
      if (origin != null && origin !== "") {
        const gatewayOrigin = originOf(config.baseUrl);
        const eventOrigin = originOf(origin);
        if (!gatewayOrigin || !eventOrigin || gatewayOrigin !== eventOrigin) return done(skip("origin_mismatch"));
      }
      if (state === "relay_connected" && await isRelayEnabledForWake()) return done(skip("relay_connected"));
      if (directPollInFlight()) return done(skip("in_flight"));
      if (isRelayAggregating()) return done(skip("relay_connected"));
      if (epoch !== generation) return done(skip("stale_device"));
      const at = now();
      const nextPollAt = Number(status?.nextPollAt) || 0;
      const lastPollAt = Number(status?.lastPollAt) || 0;
      if (state === "backoff" && status?.lastError === "rate_limited" && nextPollAt > at) {
        return done(skip("rate_limited", { nextPollAt }));
      }
      const overdue = nextPollAt > 0 && at >= nextPollAt;
      const stale = lastPollAt > 0 && at - lastPollAt >= WAKE_STALE_POLL_MS;
      let trigger = "";
      if (WAKE_KICK_STATES.has(state)) trigger = state;
      else if (overdue) trigger = `${state}_overdue`;
      else if (stale) trigger = `${state}_stale`;
      if (!trigger) return done(skip("healthy"));
      lastWakeAt = at;
      const kicked = Promise.resolve()
        .then(() => kick({ resetBackoff: true }))
        .catch(error => ({ ok: false, code: "wake_failed", error: error?.message || String(error) }));
      // 在 kick 认领轮询周期前保持唤醒锁，避免同一事件批次重复 kick。
      kicked.finally(() => { if (wakeInFlight === claim) wakeInFlight = null; release(); });
      const result = { ok: true, skipped: false, woke: true, reason: wakeReason, trigger, previousState: state };
      if (wait === true) result.kick = await kicked;
      return result;
    } catch (error) {
      return done({ ok: false, skipped: true, reason: "wake_failed", wakeReason, error: error?.message || String(error) });
    }
  }

  async function onRelayStateChanged(state = {}) {
    if (state?.mode === "revoked" || state?.deviceRevoked === true) {
      resumeDirectAfterBusy = false;
      return handleDeviceRevoked({
        deviceId: state.deviceId,
        reason: state.reason || (state.scope === "relay" ? "relay_revoked" : DEVICE_REVOKED_ERROR),
        scope: state.scope || (state.deviceRevoked === true ? "device" : "relay"),
        gatewayBase: state.gatewayBase || state.baseUrl,
      });
    }
    const epoch = generation;
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    const takingOver = state && Object.hasOwn(state, "aggregating")
      ? state.aggregating === true
      : (state?.connected === true && (relayClient ? isRelayAggregating() : true));
    if (takingOver) {
      resumeDirectAfterBusy = false;
      const config = await loadConfig().catch(() => ({}));
      if (config.state === "revoked") return config;
      return setRelayConnected(config, epoch, true);
    }
    // Relay 关闭、断开或处于 waiting 时，等待当前任务执行完成再恢复直连短轮询。
    if (inPoll || busy) {
      resumeDirectAfterBusy = true;
      return getStatus();
    }
    if (timer != null) return getStatus();
    resumeDirectAfterBusy = false;
    return kick();
  }

  async function onIdentityRebound(rebindResult) {
    if (!rebindResult) return;
    const epoch = generation;
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    await writeStatus({
      state: isRelayAggregating() ? "relay_connected" : "idle",
      deviceId: rebindResult.deviceId || "",
      deviceName: rebindResult.deviceName || "",
      browserVendor: browserVendor(),
      lastTask: null,
      lastError: "",
    }, epoch);
  }

  async function removeDevice(event = {}) {
    if (revocationUpdate) await revocationUpdate;
    const [stored, saved, storedDeviceId] = await Promise.all([
      readStoredRevocation(),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
    ]);
    const currentId = stored?.revokedDeviceId || String(saved?.deviceId || storedDeviceId || "").trim();
    const requestGeneration = normalizeDeviceGeneration(saved?.deviceGeneration);
    if (event.requestGeneration !== undefined && event.requestGeneration !== requestGeneration) return staleDevice();
    if (event.deviceId && currentId && event.deviceId !== currentId) return staleDevice();
    if (!stored && revokedState && currentId && currentId !== revokedState.revokedDeviceId) return staleDevice();
    let state;
    if (stored && revokedState) {
      state = await withFlowReleaseDeviceLock(async () => {
        const current = await readStoredRevocation();
        if (!current || current.revokedDeviceId !== stored.revokedDeviceId) return staleDevice();
        revokedState = current;
        const terminal = revokedPollStatus(current);
        await storeStatus(terminal);
        return terminal;
      });
    } else {
      state = await handleDeviceRevoked({
        ...event,
        reason: event.reason || stored?.reason || "device_removed",
        scope: event.scope || stored?.scope || "device",
      }, { requestGeneration, notifyRelay: event.unregister === false && event.cleanupDaemon !== true });
    }
    if (event.cleanupDaemon !== true || state?.state !== "revoked" ||
        typeof relayClient?.unregisterAndDisconnect !== "function") return state;

    const revokedDeviceId = state.revokedState.revokedDeviceId;
    const [current, latest] = await Promise.all([
      readStoredRevocation(),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
    ]);
    if (!current || current.revokedDeviceId !== revokedDeviceId ||
        (event.deviceId && event.deviceId !== revokedDeviceId) ||
        normalizeDeviceGeneration(latest?.deviceGeneration) !== requestGeneration) return staleDevice();
    let cleanup;
    try {
      cleanup = await relayClient.unregisterAndDisconnect({
        deviceId: revokedDeviceId,
        clearVaultIfLast: event.clearVaultIfLast !== false,
      });
    } catch {
      return { ...state, daemonUnregistered: false };
    }
    const { daemonUnregistered, daemonPending, daemonRunning } = cleanup ?? {};
    return {
      ...state,
      ...(typeof daemonUnregistered === "boolean" ? { daemonUnregistered } : {}),
      ...(typeof daemonPending === "boolean" ? { daemonPending } : {}),
      ...(typeof daemonRunning === "boolean" ? { daemonRunning } : {}),
    };
  }

  async function reconnectDevice(event = {}, { beforePolling } = {}) {
    if (revocationUpdate) await revocationUpdate;
    const reconnected = await withFlowReleaseDeviceLock(async () => {
      if (await readStoredRevocation()) return false;
      const [saved, storedDeviceId] = await Promise.all([
        storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
        storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      ]);
      const deviceId = String(saved?.deviceId || storedDeviceId || "").trim();
      if (!deviceId || deviceId === revokedState?.revokedDeviceId || (event.deviceId && deviceId !== event.deviceId)) return false;
      if (saved && typeof saved === "object" && normalizeDeviceGeneration(saved.deviceGeneration) === 0) {
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, deviceId, deviceGeneration: 1 });
      }
      invalidateDevice();
      revokedState = null;
      await clearAlarm();
      await sessionStorage.remove?.(FLOW_TASK_STORAGE_KEYS.instanceId);
      await storage.remove?.(FLOW_TASK_STORAGE_KEYS.lastInstanceId);
      // 不清 PENDING_REPLACED_DEVICE_ID_KEY：index.js 撤销恢复会在装入新 deviceId 的同一次写入里
      // 记录被替换的旧 id，需要由首个被接受的 poll 带给服务端后再清除。
      await storeStatus({ state: "idle", deviceId, nextPollAt: 0, lastTask: null, lastError: "" });
      return true;
    });
    if (!reconnected) return await getRevokedStatus() ?? staleDevice();
    await beforePolling?.();
    const terminal = await getRevokedStatus();
    if (terminal) return terminal;
    void kick().catch(() => {});
    return getStatus();
  }

  async function handleMessage(msg) {
    if (msg?.type === "pl.flowTasks.status") return getStatus();
    if (msg?.type === "pl.flowTasks.pollNow") {
      return pollNow({ waitForInFlight: msg?.waitForInFlight === true });
    }
    if (msg?.type === "pl.flowTasks.configChanged") return onConfigChanged();
    if (msg?.type === FLOW_RELEASE_MESSAGES.REMOVE_DEVICE) return removeDevice(msg);
    if (msg?.type === FLOW_RELEASE_MESSAGES.RECONNECT_DEVICE) return reconnectDevice(msg);
    if (msg?.type === FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED) {
      return wakeIfDegraded({ reason: msg?.reason || "sidepanel_open", force: msg?.force === true });
    }
    return { ok: false, error: "unsupported" };
  }

  const poller = {
    kick,
    wakeIfDegraded,
    restoreAlarmOnWake,
    poll,
    pollNow,
    onAlarm,
    onConfigChanged,
    getStatus,
    handleMessage,
    readConfig: loadConfig,
    stop,
    registerRemoteFlowExecutor: registerLocalFlowExecutor,
    listSupportedFlows,
    listCapabilities: listPollerCapabilities,
    getDeviceMetadata,
    executeDispatchedTask,
    onRelayStateChanged,
    onIdentityRebound,
    onDeviceRevoked: handleDeviceRevoked,
    removeDevice,
    reconnectDevice,
    attachRelayClient(client) {
      relayClient = client || null;
      if (relayClient && typeof relayClient.attachFlowTasks === "function") {
        relayClient.attachFlowTasks(poller);
      }
      return poller;
    },
  };

  if (relayClient && typeof relayClient.attachFlowTasks === "function") {
    relayClient.attachFlowTasks(poller);
  }

  return poller;
}

export function installFlowTaskPoller(deps = {}) {
  return createFlowTaskPoller(deps);
}

export { FLOW_TASK_POLL_ALARM };
