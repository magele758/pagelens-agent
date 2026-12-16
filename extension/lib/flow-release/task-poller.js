/**
 * 远程任务执行与短轮询协调器。
 * - 本机 Relay 开启且连通时走 Relay 汇聚（不再重复直连短轮询）；
 * - Relay 关闭或未连接时平滑回退原有直连短轮询（只用一次性 chrome.alarms / 短 setTimeout，100% 向后兼容）；
 * - 解除 SUPPORTED_FLOWS 硬编码，提供可注册的远程 Flow 执行器表与受控 Bridge 能力声明；
 * - 指纹浏览器克隆导致 deviceId 冲突时立刻换新 id；任何远程 Flow 任务执行前仍强制完成 Ed25519 验签（绝不降级）。
 */

import { createFlowReleaseClient, fetchGatewayIdentity } from "./client.js";
import { FLOW_RELEASE_STORAGE_KEYS, industryHeaders } from "./contract.js";
import { runXhsRemoteTask } from "../../flows/xiaohongshu/remote-task.js";
import { runWebPageCollector } from "../../flows/web-collector/runtime.js";
import {
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
  FLOW_RELEASE_TASK_POLLING_KEY,
  mergeFlowReleaseSettings,
  XHS_PILOT_FLOW_ID,
} from "./index.js";
import {
  computeJitteredDelay,
  detectBrowserProfileHint,
  detectBrowserVendor,
  FLOW_TASK_DEFAULTS,
  FLOW_TASK_POLL_ALARM,
  FLOW_TASK_ROUTES,
  FLOW_TASK_STORAGE_KEYS,
  normalizeDeviceName,
  WEB_COLLECTOR_FLOW_ID,
} from "./task-contract.js";
import {
  createBridgeExecutor,
  listBridgeCapabilities,
} from "../relay/bridge-executor.js";
import { readProfileMarker } from "../relay/identity.js";

const ALARM_ONLY_AFTER_MS = 55_000;
const CONFLICT_REPOLL_MS = 5_000;
const RATE_LIMIT_FLOOR_MS = 60_000;
const BACKOFF_STEPS_MS = Object.freeze([60_000, 120_000, 240_000, 480_000, 600_000]);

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
    async set(key, value) {
      if (!area?.set) return;
      await area.set({ [key]: value });
    },
    async remove(key) {
      if (!area?.remove) return;
      await area.remove(key);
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

function clampResult(value, maxBytes) {
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    text = JSON.stringify({ error: "unserializable_result" });
  }
  if (text == null) text = "null";
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  const marker = { truncated: true, originalBytes: encoded.byteLength, preview: "" };
  let preview = text;
  while (preview.length > 0) {
    marker.preview = preview;
    if (new TextEncoder().encode(JSON.stringify(marker)).byteLength <= maxBytes) break;
    const next = Math.floor(preview.length * 0.75);
    preview = preview.slice(0, Math.max(0, next === preview.length ? preview.length - 1 : next));
  }
  if (new TextEncoder().encode(JSON.stringify(marker)).byteLength > maxBytes) {
    return { truncated: true, originalBytes: encoded.byteLength };
  }
  return marker;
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
  const storage = deps.storage ?? chromeAreaAdapter(chromeApi?.storage?.local);
  const sessionStorage = deps.sessionStorage ?? chromeAreaAdapter(chromeApi?.storage?.session);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimerFn = deps.clearTimer ?? ((id) => clearTimeout(id));
  const alarms = deps.alarms ?? chromeApi?.alarms ?? { async create() {}, async clear() {} };
  const runtime = deps.runtime ?? chromeApi?.runtime ?? { id: "", getManifest: () => ({}), getURL: () => "" };
  const nav = deps.navigator ?? globalThis.navigator;
  const maxResultBytes = deps.maxResultBytes ?? FLOW_TASK_DEFAULTS.maxResultBytes;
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
  let resumeDirectAfterBusy = false;
  let failureStreak = 0;
  let memoryInstanceId = "";
  let packagedCache = null;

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
    return listCapabilities({ executors: localExecutors, includeBridge: true, allowBridgeAct });
  }

  function isRelayAggregating() {
    if (!relayClient) return false;
    if (typeof relayClient.isAggregating === "function") return Boolean(relayClient.isAggregating());
    return Boolean(typeof relayClient.isActiveAndConnected === "function" && relayClient.isActiveAndConnected());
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

  async function loadConfig() {
    const [packagedRaw, savedRaw, storedDeviceId, storedDeviceName, storedPolling] = await Promise.all([
      readPackagedDefaults(),
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storage.get(FLOW_RELEASE_DEVICE_NAME_KEY),
      storage.get(FLOW_RELEASE_TASK_POLLING_KEY),
    ]);
    const merged = mergeFlowReleaseSettings({
      packaged: packagedRaw,
      saved: savedRaw,
      storedDeviceId,
      storedDeviceName,
      storedPolling,
    });
    if (merged.enabled && !merged.deviceId) {
      let deviceId = typeof storedDeviceId === "string" ? storedDeviceId.trim() : "";
      if (!deviceId) {
        deviceId = createDeviceId();
        await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, deviceId);
      }
      merged.deviceId = deviceId;
    }
    merged.allowUnverifiedDev = false;
    return merged;
  }

  const flowReleaseClient = deps.flowReleaseClient ?? createFlowReleaseClient({
    storage,
    getConfig: () => loadConfig(),
    getIdentity: (baseUrl, code) => fetchGatewayIdentity(baseUrl, fetchImpl, code),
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
          const res = await relay.fetchUpstreamOperation(operation, body);
          const status = Number(res?.status) || 502;
          const responseIdentity = formatRelayScopeIdentity(res?.verifiedScope);
          const liveNow = readLiveIdentity();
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

  async function writeStatus(patch) {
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
    };
    await storage.set(FLOW_TASK_STORAGE_KEYS.status, compact);
    return compact;
  }

  async function getStatus() {
    const saved = await storage.get(FLOW_TASK_STORAGE_KEYS.status);
    return saved && typeof saved === "object" ? { ...blankStatus(), ...saved } : blankStatus();
  }

  // A one-shot alarm can be consumed just before Chrome retires the worker.
  // A normal wake doesn't fire onStartup. Repair only a missing schedule,
  // without dispatching work here or shortening a server-requested backoff.
  async function restoreAlarmOnWake() {
    const occupied = () => inPoll || busy || timer != null || isRelayAggregating();
    if (occupied() || typeof alarms.get !== "function" || typeof alarms.create !== "function") return;
    const previous = await getStatus();
    if (!previous.deviceId || ["disabled", "relay_connected"].includes(previous.state)) return;
    const config = await loadConfig();
    if (!config.enabled || config.taskPollingEnabled !== true || config.deviceId !== previous.deviceId) return;
    if (await alarms.get(FLOW_TASK_POLL_ALARM) || occupied()) return;
    const remaining = (Number(previous.nextPollAt) || 0) - now();
    await alarms.create(FLOW_TASK_POLL_ALARM, { delayInMinutes: Math.max(1, remaining / 60_000) });
  }

  async function schedule(baseMs, jitterOptions = {}) {
    clearArmedTimer();
    const delay = computeJitteredDelay(baseMs, { random, ...jitterOptions });
    const at = now() + delay;
    const config = await loadConfig().catch(() => ({}));
    await writeStatus({
      nextPollAt: at,
      deviceId: config.deviceId || "",
      deviceName: config.deviceName || "",
      browserVendor: browserVendor(),
    });
    if (delay >= ALARM_ONLY_AFTER_MS) {
      if (typeof alarms.create === "function") {
        await alarms.create(FLOW_TASK_POLL_ALARM, { delayInMinutes: Math.max(1, delay / 60_000) });
      }
      return delay;
    }
    timer = setTimer(() => {
      timer = null;
      poll().catch(() => {});
    }, delay);
    if (typeof alarms.create === "function") {
      await alarms.create(FLOW_TASK_POLL_ALARM, { delayInMinutes: 1 });
    }
    return delay;
  }

  async function stop(config = null) {
    resumeDirectAfterBusy = false;
    clearArmedTimer();
    await clearAlarm();
    const current = config || await loadConfig().catch(() => ({}));
    return writeStatus({
      state: "disabled",
      nextPollAt: 0,
      deviceId: current.deviceId || "",
      deviceName: current.deviceName || "",
      browserVendor: browserVendor(),
      lastError: "",
    });
  }

  async function ensureInstanceId() {
    try {
      const existing = await sessionStorage.get(FLOW_TASK_STORAGE_KEYS.instanceId);
      const saved = String(existing || "").trim();
      if (saved) {
        memoryInstanceId = saved;
        return saved;
      }
    } catch {
      // session 不可用时退回进程内 id，避免把实例 id 写进会被克隆的 local storage。
    }
    if (!memoryInstanceId) {
      memoryInstanceId = globalThis.crypto?.randomUUID?.()
        || `mem-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
    }
    try {
      await sessionStorage.set(FLOW_TASK_STORAGE_KEYS.instanceId, memoryInstanceId);
    } catch {
      // 克隆体即使拷走了 local storage，也拿不到这份进程内 id。
    }
    return memoryInstanceId;
  }

  async function postJson(url, body, industryCode) {
    if (typeof fetchImpl !== "function") throw new Error("fetch 不可用");
    const init = {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...industryHeaders(industryCode) },
      body: JSON.stringify(body),
    };
    if (typeof AbortSignal?.timeout === "function") init.signal = AbortSignal.timeout(10_000);
    return fetchImpl(url, init);
  }

  async function backoff(message) {
    const step = BACKOFF_STEPS_MS[Math.min(failureStreak, BACKOFF_STEPS_MS.length - 1)];
    failureStreak += 1;
    await writeStatus({ state: "backoff", lastError: String(message || "network") });
    await schedule(step);
    return step;
  }

  async function healDeviceConflict(config, json) {
    const suggested = String(json?.suggestedDeviceId || json?.suggested_device_id || "").trim();
    const newDeviceId = isValidDeviceId(suggested) ? suggested : createDeviceId();
    const saved = rawObject(await storage.get(FLOW_RELEASE_STORAGE_KEYS.config));
    let deviceName = normalizeDeviceName(config.deviceName);
    let healed = saved.deviceNameHealed === true;
    if (deviceName && !healed) {
      deviceName = normalizeDeviceName(`${deviceName}-${shortSuffix(newDeviceId)}`);
      healed = true;
    }
    const next = { ...saved, deviceId: newDeviceId, deviceName, deviceNameHealed: healed };
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, next);
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, newDeviceId);
    await storage.set(FLOW_RELEASE_DEVICE_NAME_KEY, deviceName);
    await writeStatus({
      state: "idle",
      deviceId: newDeviceId,
      deviceName,
      browserVendor: browserVendor(),
      lastPollAt: now(),
      lastError: "",
    });
    return { deviceId: newDeviceId, deviceName };
  }

  async function reportTask(config, task, fields) {
    const who = provenance(config);
    const rawCode = fields.errorCode != null ? String(fields.errorCode).trim() : "";
    const rawMsg = fields.errorMessage != null ? String(fields.errorMessage).trim() : "";
    const body = {
      deviceId: config.deviceId,
      leaseToken: task.leaseToken || "",
      status: fields.status,
      result: fields.result === undefined ? null : fields.result,
      errorCode: rawCode ? rawCode.slice(0, 120) : null,
      errorMessage: rawMsg ? rawMsg.slice(0, 1000) : null,
      deviceName: who.deviceName,
      accountSlot: who.accountSlot,
      extensionId: who.extensionId,
      shellVersion: who.shellVersion,
      browserVendor: who.browserVendor,
    };
    if (body.result != null) body.result = clampResult(body.result, maxResultBytes);
    const url = `${String(config.baseUrl || "").replace(/\/+$/, "")}${FLOW_TASK_ROUTES.report(task.taskId)}`;
    try {
      const response = await postJson(url, body, config.industryCode);
      const json = await response?.json?.().catch(() => null);
      return gatewayError(response, json, "invalid_report_response") ||
        (json?.ok === true || json?.data?.ok === true ? "" : "invalid_report_response");
    } catch {
      return "network";
    }
  }

  async function finishTaskReport(config, task, fields, reportViaRelay) {
    const clampedResult = fields.result != null ? clampResult(fields.result, maxResultBytes) : null;
    const rawCode = fields.errorCode != null ? String(fields.errorCode).trim() : "";
    const rawMsg = fields.errorMessage != null ? String(fields.errorMessage).trim() : "";
    const normalized = {
      status: fields.status === "succeeded" ? "succeeded" : "failed",
      result: clampedResult,
      errorCode: fields.status === "succeeded" ? null : (rawCode ? rawCode.slice(0, 120) : "execution_failed"),
      errorMessage: fields.status === "succeeded" ? null : (rawMsg ? rawMsg.slice(0, 1000) : "任务执行失败"),
    };
    const reportError = reportViaRelay ? "" : await reportTask(config, task, normalized);
    if (reportError) {
      // The executor already ran. Do not re-run it or send a second failure report.
      await writeStatus({
        state: reportError === "auth_required" ? "auth_required" : "backoff",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "report_failed", at: now() },
        lastError: reportError,
      });
      return { status: "report_failed", errorCode: reportError };
    }
    await writeStatus({
      state: isRelayAggregating() ? "relay_connected" : "idle",
      lastTask: { taskId: task.taskId, flowId: task.flowId, status: normalized.status, at: now() },
      lastError: normalized.status === "failed" ? (normalized.errorMessage || "") : "",
    });
    return normalized;
  }

  async function executeTask(config, task, opts = {}) {
    const reportViaRelay = opts.reportViaRelay === true;

    // 受控 Bridge 任务：严格走 bridge-executor 白名单，绝不允许绕过
    if (task.capabilityKind === "bridge") {
      const res = await bridgeExecutor.execute(task.flowId, task.params, {
        taskId: task.taskId,
        signal: opts.signal,
      });
      if (res.ok) {
        return finishTaskReport(config, task, { status: "succeeded", result: res.result }, reportViaRelay);
      }
      return finishTaskReport(config, task, {
        status: "failed",
        errorCode: res.errorCode || "bridge_execution_failed",
        errorMessage: res.errorMessage || "Bridge 执行失败",
      }, reportViaRelay);
    }

    // 所有远程 Flow 任务：强制走 flowReleaseClient.prepareFlowExecution() 完成 Ed25519 验签（绝不降级）
    if (opts.signal?.aborted) {
      return { status: "failed", result: null, errorCode: "task_cancelled", errorMessage: "任务已取消" };
    }
    const flowEntry = resolveFlowEntry(task.flowId);
    const requireWrite = flowEntry?.sideEffect === "write";
    const activeRelay = opts.relayClient ?? (reportViaRelay ? relayClient : null);
    let activeReleaseClient = flowReleaseClient;
    if (reportViaRelay || activeRelay) {
      if (!deps.flowReleaseClient && (!activeRelay || typeof activeRelay.fetchUpstreamOperation !== "function")) {
        return finishTaskReport(config, task, {
          status: "failed",
          errorCode: "relay_not_connected",
          errorMessage: "本机中继未就绪，拒绝通过浏览器 Cookie 回退拉取流程。",
        }, reportViaRelay);
      }
      activeReleaseClient = createRelayFlowReleaseClient(
        activeRelay,
        opts.relayScope,
        opts.relayBaseUrl,
        opts.getRelayScope,
      );
    }

    let prepared;
    try {
      prepared = await activeReleaseClient.prepareFlowExecution(task.flowId, { requireWrite });
    } catch (error) {
      return finishTaskReport(config, task, {
        status: "failed",
        errorCode: error?.code || error?.decision || "verify_failed",
        errorMessage: error?.message || "Ed25519 验签失败",
      }, reportViaRelay);
    }
    if (opts.signal?.aborted) {
      return { status: "failed", result: null, errorCode: "task_cancelled", errorMessage: "任务已取消" };
    }
    if (!prepared || prepared.allowed !== true || prepared.mode !== "remote") {
      return finishTaskReport(config, task, {
        status: "failed",
        errorCode: prepared?.decision || "verify_failed",
        errorMessage: prepared?.message || prepared?.reason || "Ed25519 验签未通过",
      }, reportViaRelay);
    }
    if ((reportViaRelay || activeRelay) && typeof opts.getRelayScope === "function") {
      const liveNow = formatRelayScopeIdentity(opts.getRelayScope());
      if (!liveNow) {
        return finishTaskReport(config, task, {
          status: "failed",
          errorCode: "identity_unavailable",
          errorMessage: "本机中继身份已断开，已中止任务执行。",
        }, reportViaRelay);
      }
      const verified = prepared.verifiedIdentity;
      if (
        !verified ||
        verified.tenantId !== liveNow.tenantId ||
        verified.userId !== liveNow.userId ||
        verified.identify !== liveNow.identify ||
        verified.edition !== liveNow.edition
      ) {
        return finishTaskReport(config, task, {
          status: "failed",
          errorCode: "identity_changed",
          errorMessage: "本机中继身份或行业版本已变更，已中止任务执行。",
        }, reportViaRelay);
      }
    }
    const executor = resolveFlowExecutor(task.flowId);
    if (typeof executor !== "function") {
      return finishTaskReport(config, task, {
        status: "failed",
        errorCode: "unsupported_flow",
        errorMessage: `不支持的远程流程 ${task.flowId}`,
      }, reportViaRelay);
    }
    try {
      const execOpts = {
        headless: true,
        paramsCap: prepared.paramsCap,
        remotePayload: prepared.payload,
        ...(opts.signal ? { signal: opts.signal } : {}),
      };
      // The relay path is read-only. Only the authenticated local browser can
      // use its own gateway model or a locally saved CRM opt-in.
      if (task.flowId === XHS_PILOT_FLOW_ID && !reportViaRelay && !activeRelay &&
          prepared.verifiedIdentity && !prepared.degradedOffline) {
        const { baseUrl, deviceId, accountSlot, industryCode } = config;
        const identity = prepared.verifiedIdentity;
        execOpts.flowReleaseStatus = { enabled: true, baseUrl, deviceId, accountSlot, industryCode, identity };
        execOpts.confirmCrmWrite = async () => {
          const current = await loadConfig();
          if (!current.enabled || current.baseUrl !== baseUrl || current.deviceId !== deviceId ||
              current.accountSlot !== accountSlot || current.industryCode !== industryCode) return false;
          const fresh = await activeReleaseClient.prepareFlowExecution(task.flowId, { requireWrite: true });
          return Boolean(fresh?.allowed && fresh.mode === "remote" && !fresh.degradedOffline &&
            fresh.verifiedIdentity?.scope && fresh.verifiedIdentity.scope === identity.scope);
        };
      }
      const result = await executor(task.params, execOpts);
      return finishTaskReport(config, task, { status: "succeeded", result }, reportViaRelay);
    } catch (error) {
      return finishTaskReport(config, task, {
        status: "failed",
        errorCode: error?.code || "execution_failed",
        errorMessage: error?.message || "任务执行失败",
      }, reportViaRelay);
    }
  }

  async function executeDispatchedTask(task, opts = {}) {
    if (busy) {
      return {
        status: "failed",
        result: null,
        errorCode: "device_busy",
        errorMessage: "设备正在执行其他远程任务",
      };
    }
    busy = true;
    try {
      const config = await loadConfig();
      await writeStatus({
        state: "running",
        deviceId: config.deviceId,
        deviceName: normalizeDeviceName(config.deviceName),
        browserVendor: browserVendor(),
        lastError: "",
      });
      return await executeTask(config, task, {
        ...opts,
        reportViaRelay: opts.reportViaRelay !== false,
      });
    } finally {
      busy = false;
      if (resumeDirectAfterBusy && !isRelayAggregating() && timer == null && !inPoll) {
        resumeDirectAfterBusy = false;
        void kick().catch(() => {});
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
      status: explicitPaused ? 2 : 1,
      busy,
    };
  }

  async function doPoll() {
    const config = await loadConfig();
    if (isRelayAggregating()) {
      clearArmedTimer();
      await clearAlarm();
      const who = provenance(config);
      await writeStatus({
        state: "relay_connected",
        nextPollAt: 0,
        deviceId: config.deviceId,
        deviceName: who.deviceName,
        browserVendor: who.browserVendor,
        lastError: "",
      });
      return { ok: true, mode: "relay", skipped: true };
    }
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config);
    const instanceId = await ensureInstanceId();
    const profileMarker = await readProfileMarker(storage).catch(() => "");
    const who = provenance(config);
    await writeStatus({
      state: busy ? "running" : "polling",
      deviceId: config.deviceId,
      deviceName: who.deviceName,
      browserVendor: who.browserVendor,
      lastError: "",
    });
    const url = `${String(config.baseUrl || "").replace(/\/+$/, "")}${FLOW_TASK_ROUTES.poll}`;
    let response;
    try {
      response = await postJson(url, {
        deviceId: config.deviceId,
        instanceId,
        deviceName: who.deviceName,
        accountSlot: who.accountSlot,
        extensionId: who.extensionId,
        shellVersion: who.shellVersion,
        browserVendor: who.browserVendor,
        browserProfileHint: browserProfileHint(profileMarker ? { profileMarker } : {}),
        supportedFlows: listSupportedFlows(),
        capabilities: listPollerCapabilities(),
        busy,
      }, config.industryCode);
    } catch (error) {
      await backoff(error?.message || "network");
      return { ok: false, code: "network" };
    }
    if (response?.status === 429) {
      failureStreak = 0;
      const json = await response.json?.().catch(() => null);
      const retryAfter = parseRetryAfterMs(response.headers?.get?.("Retry-After"), now());
      const wait = Math.max(RATE_LIMIT_FLOOR_MS, retryAfter ?? readNextPollMs(json, RATE_LIMIT_FLOOR_MS));
      await writeStatus({ state: "backoff", lastPollAt: now(), lastError: "rate_limited" });
      await schedule(wait, { minMs: wait, maxMs: Math.max(FLOW_TASK_DEFAULTS.maxPollMs, wait) });
      return { ok: false, code: "rate_limited" };
    }
    const json = await response?.json?.().catch(() => null);
    const error = gatewayError(response, json, "invalid_poll_response");
    if (error === "auth_required") {
      failureStreak = 0;
      await writeStatus({ state: "auth_required", lastPollAt: now(), lastError: "auth_required" });
      await schedule(FLOW_TASK_DEFAULTS.authBackoffMs);
      return { ok: false, code: "auth_required" };
    }
    if (error ||
        !["nextPollAfterMs", "next_poll_after_ms", "task", "tasks", "assignment", "deviceIdConflict"].some(key => Object.hasOwn(json, key))) {
      await backoff(error || "invalid_poll_response");
      return { ok: false, code: error.startsWith("http_") ? "http" : "invalid_poll_response" };
    }
    failureStreak = 0;
    if (json.deviceIdConflict === true) {
      await healDeviceConflict(config, json);
      await schedule(CONFLICT_REPOLL_MS);
      return { ok: true, healed: true };
    }
    const task = readTask(json);
    const nextDelay = readNextPollMs(json, task ? FLOW_TASK_DEFAULTS.activePollMs : FLOW_TASK_DEFAULTS.idlePollMs);
    await writeStatus({ state: task ? "running" : "idle", lastPollAt: now(), lastError: "" });
    if (!task) {
      await schedule(nextDelay);
      return { ok: true, task: null };
    }
    if (busy) {
      await schedule(nextDelay);
      return { ok: true, busy: true };
    }
    let outcome;
    busy = true;
    try {
      outcome = await executeTask(config, task);
    } finally {
      busy = false;
    }
    if (outcome.status === "report_failed") {
      if (!isRelayAggregating()) {
        if (outcome.errorCode === "auth_required") await schedule(FLOW_TASK_DEFAULTS.authBackoffMs);
        else await backoff(outcome.errorCode);
      }
      return { ok: false, code: "report_failed", task: task.taskId };
    }
    if (!isRelayAggregating()) {
      await schedule(nextDelay);
    }
    return { ok: true, task: task.taskId };
  }

  async function poll() {
    if (inPoll || busy) return { ok: true, busy: true, skipped: true };
    inPoll = true;
    try {
      return await doPoll();
    } catch (error) {
      await backoff(error?.message || "poll_failed");
      return { ok: false, code: "poll_failed" };
    } finally {
      inPoll = false;
      if (resumeDirectAfterBusy && !isRelayAggregating() && timer == null && !busy) {
        resumeDirectAfterBusy = false;
        void kick().catch(() => {});
      }
    }
  }

  async function pollNow() {
    if (inPoll || busy) return { ok: true, busy: true, skipped: true };
    clearArmedTimer();
    return poll();
  }

  async function onAlarm(alarm) {
    if (alarm?.name && alarm.name !== FLOW_TASK_POLL_ALARM) return { skipped: true };
    if (isRelayAggregating()) {
      clearArmedTimer();
      return { skipped: true, reason: "relay_connected" };
    }
    if (timer != null || inPoll || busy) return { skipped: true, reason: timer != null ? "active_timer" : "busy" };
    return poll();
  }

  async function onConfigChanged() {
    const config = await loadConfig();
    if (relayClient?.isActiveAndConnected?.()) {
      await relayClient.pushDeviceStatus?.().catch(() => {});
    }
    if (isRelayAggregating()) {
      return writeStatus({
        state: "relay_connected",
        nextPollAt: 0,
        deviceId: config.deviceId || "",
        deviceName: config.deviceName || "",
        browserVendor: browserVendor(),
      });
    }
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config);
    return pollNow();
  }

  async function kick() {
    const config = await loadConfig();
    if (isRelayAggregating()) {
      clearArmedTimer();
      await clearAlarm();
      return writeStatus({
        state: "relay_connected",
        nextPollAt: 0,
        deviceId: config.deviceId || "",
        deviceName: config.deviceName || "",
        browserVendor: browserVendor(),
        lastError: "",
      });
    }
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config);
    return poll();
  }

  async function onRelayStateChanged(state = {}) {
    const takingOver = Object.hasOwn(state, "aggregating")
      ? state.aggregating === true
      : (state.connected === true && (relayClient ? isRelayAggregating() : true));
    if (takingOver) {
      resumeDirectAfterBusy = false;
      clearArmedTimer();
      await clearAlarm();
      const config = await loadConfig().catch(() => ({}));
      return writeStatus({
        state: "relay_connected",
        nextPollAt: 0,
        deviceId: config.deviceId || "",
        deviceName: config.deviceName || "",
        browserVendor: browserVendor(),
        lastError: "",
      });
    }
    // Relay 关闭、断开或处于 waiting/revoked 无可用上游时：若正在执行任务则标记完工后恢复直连短轮询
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
    await writeStatus({
      state: isRelayAggregating() ? "relay_connected" : "idle",
      deviceId: rebindResult.deviceId || "",
      deviceName: rebindResult.deviceName || "",
      browserVendor: browserVendor(),
      lastTask: null,
      lastError: "",
    });
  }

  async function handleMessage(msg) {
    if (msg?.type === "pl.flowTasks.status") return getStatus();
    if (msg?.type === "pl.flowTasks.pollNow") return pollNow();
    if (msg?.type === "pl.flowTasks.configChanged") return onConfigChanged();
    return { ok: false, error: "unsupported" };
  }

  const poller = {
    kick,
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
