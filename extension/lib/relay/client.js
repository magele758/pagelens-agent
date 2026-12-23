/**
 * PageLens Phase 2 扩展侧本机中继（Loopback Relay）客户端。
 *
 * 保活机制（Chrome 116+ MV3 Service Worker）：
 * - 建立 ws://127.0.0.1:<port>/v1/ws 长连接后，每 20_000ms 发送应用层 JSON ping，重置 MV3 30s 空闲计时器；
 * - 配合 chrome.alarms（pagelens.relay.keepalive.v1，30s 周期、旧版自动回退 1min）做幂等断线重连守门员；
 * - 严禁创建任何 Offscreen Document。
 *
 * 完整支持：
 * - 47821..47830 端口探活（GET /v1/health）；
 * - 常规 Chrome 通过 Native Host `relay.bootstrap` 免密取 `browserToken`；
 * - 指纹浏览器通过配对码 / 批量票据调 `POST /v1/pair` 零登录接入；
 * - Challenge-Response HMAC-SHA256 认证与 monotonic `authSeq` 持久化；
 * - `identity.rebind` 原子自愈（保留 Ed25519 公钥）；
 * - `GET /api/identity` 探测自动上报 AuthProvider、Phase 2 Relay Token 换签与 Leader Proxy 回退；
 * - 接收 `task.dispatch` / `task.cancel` 执行远程 Flow（强制 Ed25519 验签）或受控 Bridge 工具并回报 `task.report`。
 */

import {
  buildDeviceRevokedHmacPayload,
  hmacSha256Hex,
  RELAY_MESSAGE_TYPES,
  RELAY_PORTS,
} from "./protocol.js";
import {
  adaptStorageArea,
  applyIdentityRebind,
  clearRelayCredentials,
  createDeviceId,
  ensureRelayInstanceId,
  isValidDeviceId,
  loadRelayConfig,
  readProfileMarker,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_DEFAULT_DIRECT_MIGRATION_KEY,
  RELAY_LEASES_STORAGE_KEY,
  RELAY_STATUS_STORAGE_KEY,
  saveRelayConfig,
} from "./identity.js";
import {
  executeLeaderMintRelayToken,
  executeLeaderProxyFetch,
  normalizeProxyBaseUrl,
  normalizeScopeTuple,
  scopesEqual,
} from "./leader-proxy.js";
import {
  createBridgeExecutor,
  listBridgeCapabilities,
} from "./bridge-executor.js";
import { FLOW_TASK_ROUTES } from "../flow-release/task-contract.js";
import { createGatewayRecovery, TEST_GATEWAY } from "./gateway-recovery.js";
import { fetchGatewayIdentity } from "../flow-release/client.js";
import { FLOW_RELEASE_STORAGE_KEYS, industryHeaders, normalizeRevokedState } from "../flow-release/contract.js";
import {
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
  persistDeviceRevocation,
  rotateDeviceIdForDirect,
  withFlowReleaseDeviceLock,
} from "../flow-release/index.js";
import {
  detectBrowserProfileHint,
  detectBrowserVendor,
  FLOW_TASK_DEFAULTS,
  normalizeDeviceName,
} from "../flow-release/task-contract.js";
import { nativeSend } from "../native-host.js";

export const RELAY_KEEPALIVE_ALARM = "pagelens.relay.keepalive.v1";
export const RELAY_WS_PING_INTERVAL_MS = 20_000;
export const RELAY_KEEPALIVE_PERIOD_MINUTES = 0.5;
export const RELAY_RECONNECT_BASE_MS = 1_500;
export const RELAY_RECONNECT_MAX_MS = 60_000;
export const RELAY_RECONNECT_JITTER = 0.2;
export const RELAY_REQUEST_TIMEOUT_MS = 8_000;

const HEALTH_PROBE_TIMEOUT_MS = 800;
const PAIR_REQUEST_TIMEOUT_MS = 5_000;
const BOOTSTRAP_TIMEOUT_MS = 12_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const AUTH_FAILED_BACKOFF_MS = 60_000;
const UNREGISTER_TIMEOUT_MS = 2_000;
const MAX_LEADER_PROXY_CONCURRENCY = 6;
const LEADER_PROXY_TIMEOUT_MS = 6_500;
const ALARM_RECONNECT_BLOCKERS = new Set(["pair_required", "auth_failed", "server_auth_failed"]);
const TERMINAL_BOOTSTRAP_ERRORS = new Set([
  "native_permission_denied",
  "native_host_missing",
  "native_host_outdated",
]);
const REVOKED_ENABLE_ERROR = "当前设备已被移除或撤销，请先点击「重新连接」后再启用本机中继。";
const MAX_CANCELLED_TASK_CACHE = 512;
const HEX_SHA256_RE = /^[a-f0-9]{64}$/iu;

function classifyBootstrapError(res) {
  const code = clampString(res?.code, 64);
  if (
    code === "native_permission_denied"
    || code === "native_host_missing"
    || code === "native_host_outdated"
    || code === "daemon_start_failed"
  ) {
    return code;
  }
  const errText = String(res?.error || "");
  if (/unknown op|未知.*op|不支持.*op|unsupported.*op|relay\.bootstrap/i.test(errText)) {
    return "native_host_outdated";
  }
  if (/未安装 Native Host|host not found|native messaging host|forbidden|没有 Native Messaging/i.test(errText)) {
    return "native_host_missing";
  }
  if (/未授予.*权限|nativeMessaging|optional permission/i.test(errText)) {
    return "native_permission_denied";
  }
  return "daemon_start_failed";
}

function defaultDaemonStatus() {
  return {
    relayId: "",
    mode: "direct", // "direct" | "waiting" | "relay_token" | "leader_proxy" | "revoked"
    relayMode: "direct", // "direct" | "loopback" | "relay_token"
    isAuthLeader: false,
    paired: false,
    browserCount: 0,
    scope: null,
    baseUrl: "",
  };
}

function generateClientNonce() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeHexEqual(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string") return false;
  if (!HEX_SHA256_RE.test(received) || !HEX_SHA256_RE.test(expected)) return false;
  const left = received.toLowerCase();
  const right = expected.toLowerCase();
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function rawObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function makeRequestId(prefix = "req") {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}_${uuid}`;
  return `${prefix}_${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 10)}`;
}

function isValidPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function clampString(value, maxLen) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, maxLen) : "";
}

function computeReconnectDelay(attempt, {
  baseMs = RELAY_RECONNECT_BASE_MS,
  maxMs = RELAY_RECONNECT_MAX_MS,
  jitter = RELAY_RECONNECT_JITTER,
  random = Math.random,
} = {}) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.max(0, attempt)));
  const factor = 1 + ((random() * 2) - 1) * jitter;
  return Math.max(250, Math.round(Math.min(maxMs, exp * factor)));
}

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal?.timeout === "function" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

/**
 * 探测单个回环端口是否运行着健康的 PageLens Relay Daemon（零敏感 GET /v1/health）。
 */
export async function probeRelayHealth(port, {
  fetchImpl = globalThis.fetch, timeoutMs = HEALTH_PROBE_TIMEOUT_MS, signal,
} = {}) {
  if (!isValidPort(port) || typeof fetchImpl !== "function") return null;
  try {
    const init = {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
    };
    const signals = [signal, createTimeoutSignal(timeoutMs)].filter(Boolean);
    if (signals.length) init.signal = AbortSignal.any(signals);
    const response = await fetchImpl(`http://127.0.0.1:${port}/v1/health`, init);
    if (!response?.ok) return null;
    const json = await response.json().catch(() => null);
    if (!json || typeof json !== "object" || json.ok !== true) return null;
    const relayId = clampString(json.relayId, 128);
    if (!relayId) return null;
    return {
      ok: true,
      port: Number(port),
      relayId,
      protocolVersion: Number(json.protocolVersion) || 1,
    };
  } catch {
    return null;
  }
}

/**
 * 在 47821..47830（及优先端口）上探活发现本机 Relay Daemon。
 */
export async function discoverRelayPort({
  preferredPort = 0,
  expectedRelayId = "",
  ports = RELAY_PORTS,
  fetchImpl = globalThis.fetch,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
  signal,
} = {}) {
  const candidates = [];
  if (isValidPort(preferredPort)) candidates.push(Number(preferredPort));
  for (const port of ports) {
    if (isValidPort(port) && !candidates.includes(Number(port))) {
      candidates.push(Number(port));
    }
  }
  let firstHealthy = null;
  for (const port of candidates) {
    if (signal?.aborted) return null;
    const hit = await probeRelayHealth(port, { fetchImpl, timeoutMs, signal });
    if (!hit) continue;
    if (!expectedRelayId || hit.relayId === expectedRelayId) return hit;
    if (!firstHealthy) firstHealthy = hit;
  }
  return firstHealthy;
}

/**
 * 适配标准浏览器/Node WebSocket 与 EventEmitter 风格 Socket（如 native/relay-ws.mjs connectWebSocket）。
 */
function wrapWebSocket(raw, handlers) {
  let closed = false;
  let opened = false;
  const emitOpen = () => {
    if (opened || closed) return;
    opened = true;
    handlers.onOpen();
  };
  const emitClose = (code, reason) => {
    if (closed) return;
    closed = true;
    handlers.onClose(Number.isInteger(code) ? code : 1006, String(reason || ""));
  };
  const emitMessage = (payload) => {
    if (closed) return;
    if (typeof payload === "string") {
      handlers.onMessage(payload);
    } else if (payload && typeof payload.data === "string") {
      handlers.onMessage(payload.data);
    }
  };
  const emitError = (err) => {
    if (closed) return;
    handlers.onError(err);
  };

  if (typeof raw.addEventListener === "function") {
    raw.addEventListener("open", emitOpen);
    raw.addEventListener("message", emitMessage);
    raw.addEventListener("close", (ev) => emitClose(ev?.code, ev?.reason));
    raw.addEventListener("error", emitError);
  } else if (typeof raw.on === "function") {
    raw.on("open", emitOpen);
    raw.on("message", emitMessage);
    raw.on("close", (code, reason) => emitClose(code, reason));
    raw.on("error", emitError);
  } else {
    raw.onopen = emitOpen;
    raw.onmessage = emitMessage;
    raw.onclose = (ev) => emitClose(ev?.code, ev?.reason);
    raw.onerror = emitError;
  }

  if (raw.readyState === 1) {
    queueMicrotask(emitOpen);
  } else if (raw.readyState === 3) {
    queueMicrotask(() => emitClose(1006, ""));
  }

  return {
    get readyState() {
      return closed ? 3 : raw.readyState;
    },
    send(text) {
      if (closed || raw.readyState !== 1) return false;
      raw.send(text);
      return true;
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      try {
        raw.close(code, reason);
      } catch {
        try {
          raw.destroy?.();
        } catch {}
      }
    },
  };
}

export function createRelayClient(deps = {}) {
  const chromeApi = deps.chrome ?? globalThis.chrome;
  const storage = adaptStorageArea(deps.storage ?? chromeApi?.storage?.local);
  const rawSessionStorage = deps.sessionStorage ?? chromeApi?.storage?.session ?? null;
  const sessionStorage = rawSessionStorage ? adaptStorageArea(rawSessionStorage) : null;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const nativeSendImpl = deps.nativeSend ?? nativeSend;
  const alarms = deps.alarms ?? chromeApi?.alarms ?? { async create() {}, async clear() {} };
  const runtime = deps.runtime ?? chromeApi?.runtime ?? { id: "", getManifest: () => ({}) };
  const nav = deps.navigator ?? globalThis.navigator;
  const now = deps.now ?? (() => Date.now());
  const recovery = createGatewayRecovery({ chromeApi, sessionStorage, now });
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
  const pingIntervalMs = Number.isFinite(Number(deps.pingIntervalMs)) && Number(deps.pingIntervalMs) > 0
    ? Number(deps.pingIntervalMs)
    : RELAY_WS_PING_INTERVAL_MS;
  const requestTimeoutMs = Number.isFinite(Number(deps.requestTimeoutMs)) && Number(deps.requestTimeoutMs) > 0
    ? Number(deps.requestTimeoutMs)
    : RELAY_REQUEST_TIMEOUT_MS;
  const ports = Array.isArray(deps.ports) && deps.ports.length ? deps.ports : RELAY_PORTS;
  const createSocketFn = deps.createWebSocket
    ?? ((url) => {
      const WsCtor = deps.WebSocket ?? globalThis.WebSocket;
      if (typeof WsCtor !== "function") throw new Error("WebSocket 不可用");
      return new WsCtor(url);
    });

  const bridgeExecutor = deps.bridgeExecutor ?? createBridgeExecutor({
    bridge: deps.bridge,
    allowAct: deps.allowBridgeAct !== false,
    allowedOrigins: deps.allowedBridgeOrigins,
    now,
  });

  let flowTasks = deps.flowTasks ?? null;
  const onStatusChange = deps.onStatusChange;

  // 运行态内存状态（machineId 仅存内存，绝不落盘到浏览器 storage）
  const memoryInstanceRef = { value: "" };
  let socket = null;
  let socketGeneration = 0;
  let connecting = false;
  let connected = false;
  let authenticated = false;
  let intentionallyStopped = false;
  let revocation = null;
  let pendingRevocation = null;
  let stopPromise = null;
  let unregisterPromise = null;
  let reconnectPromise = null;
  let reconnectAttempt = 0;
  let pingTimer = null;
  let reconnectTimer = null;
  let handshakeTimer = null;
  let lastPongAt = 0;
  let lastError = "";
  let lastBootstrapError = "";
  let lastDaemonReachable = false;
  let pairingInFlight = false;
  let activeBootstrapPromise = null;
  let explicitRelayOptIn = false;
  let defaultDirectMigrated = false;
  let defaultDirectMigrationPromise = null;
  let memoryMachineId = "";
  let activeConfig = { enabled: false, port: 0, relayId: "", browserToken: "", authSeq: 0, preferredLeader: false };
  let daemonStatus = defaultDaemonStatus();
  let lastReportedAuthState = null;
  let pendingHandshake = null;
  let pendingTargetPort = 0;
  let sessionBrowserToken = "";
  let sessionRelayId = "";
  let sessionDeviceId = "";
  let sessionAbort = new AbortController();
  let pollerAggregating = false;
  const seenRebindNonces = new Set();

  // requestId -> { resolve, reject, timer }
  const pendingRequests = new Map();
  // taskId -> { task, controller, cancelled }
  const activeTasks = new Map();
  // 在 TASK_DISPATCH 进入 lifecycleChain 之前提前收到的 TASK_CANCEL 记录
  const recentCancelledTasks = new Set();
  // 严格串行化同一条 WS 连接上的握手与身份变更消息（auth.challenge / identity.rebind / welcome / status.update）
  let lifecycleChain = Promise.resolve();
  let authReportChain = Promise.resolve();
  let leaseWriteChain = Promise.resolve();
  let alarmChain = Promise.resolve();
  let statusWriteChain = Promise.resolve();
  // Session-only. Never include the leader credential in status, storage or peer responses.
  let proxyGrant = null;
  let proxyMint = null;
  let needsRelayAuth = false;
  let leaderProxyActive = 0;
  const leaderProxyQueue = [];

  function clearHandshakeTimer() {
    if (handshakeTimer == null) return;
    clearTimer(handshakeTimer);
    handshakeTimer = null;
  }

  function armHandshakeTimer(gen, wsRef) {
    clearHandshakeTimer();
    handshakeTimer = setTimer(() => {
      handshakeTimer = null;
      if (gen !== socketGeneration || authenticated) return;
      lastError = "handshake_timeout";
      wsRef.close(1008, "handshake_timeout");
    }, deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
  }

  function enqueueLifecycle(gen, fn) {
    const run = lifecycleChain.then(async () => {
      if (gen !== socketGeneration) return;
      await fn();
    });
    lifecycleChain = run.catch(() => {});
    return run;
  }

  function enqueueAuthReport(gen, opts = {}) {
    const run = authReportChain.then(async () => {
      return reportAuthAndDevice(gen, opts);
    });
    authReportChain = run.catch(() => {});
    return run;
  }

  function clearPingTimer() {
    if (pingTimer == null) return;
    clearTimer(pingTimer);
    pingTimer = null;
  }

  function clearReconnectTimer() {
    if (reconnectTimer == null) return;
    clearTimer(reconnectTimer);
    reconnectTimer = null;
  }

  function rejectAllPending(code = "relay_disconnected", message = "本机中继连接已断开") {
    for (const [id, entry] of pendingRequests) {
      pendingRequests.delete(id);
      clearTimer(entry.timer);
      const err = new Error(message);
      err.code = code;
      entry.reject(err);
    }
  }

  function persistActiveLeases() {
    leaseWriteChain = leaseWriteChain.then(async () => {
      const entries = [...activeTasks.values()].map(({ task }) => ({
        taskId: task.taskId,
        flowId: task.flowId,
        leaseToken: task.leaseToken,
        capabilityKind: task.capabilityKind || "flow",
      }));
      if (entries.length) {
        await storage.set(RELAY_LEASES_STORAGE_KEY, entries);
      } else {
        await storage.remove(RELAY_LEASES_STORAGE_KEY);
      }
    }).catch(() => {});
    return leaseWriteChain;
  }

  async function cancelAllActiveTasks() {
    abortActiveTasks("identity_rebind");
    await persistActiveLeases();
  }

  function sendJson(payload) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      return socket.send(JSON.stringify(payload));
    } catch {
      return false;
    }
  }

  function sendRequest(payload, timeout = requestTimeoutMs) {
    const requestId = payload.requestId || makeRequestId("relay");
    return new Promise((resolve, reject) => {
      if (!isCurrentSession(socketGeneration)) {
        const err = new Error("本机中继未连接");
        err.code = "relay_not_connected";
        reject(err);
        return;
      }
      const timer = setTimer(() => {
        pendingRequests.delete(requestId);
        const err = new Error("本机中继请求超时");
        err.code = "relay_timeout";
        reject(err);
      }, timeout);
      pendingRequests.set(requestId, { resolve, reject, timer });
      if (!sendJson({ ...payload, requestId })) {
        pendingRequests.delete(requestId);
        clearTimer(timer);
        const err = new Error("发送本机中继消息失败");
        err.code = "relay_send_failed";
        reject(err);
      }
    });
  }

  function settlePending(requestId, response) {
    const id = clampString(requestId, 128);
    if (!id) return false;
    const entry = pendingRequests.get(id);
    if (!entry) return false;
    pendingRequests.delete(id);
    clearTimer(entry.timer);
    entry.resolve(response);
    return true;
  }

  function ensureKeepaliveAlarm(gen) {
    alarmChain = alarmChain.then(async () => {
      if (gen !== socketGeneration || intentionallyStopped || typeof alarms?.create !== "function") return;
      try {
        await alarms.create(RELAY_KEEPALIVE_ALARM, { periodInMinutes: RELAY_KEEPALIVE_PERIOD_MINUTES });
      } catch {
        if (gen !== socketGeneration || intentionallyStopped) return;
        await alarms.create(RELAY_KEEPALIVE_ALARM, { periodInMinutes: 1 });
      }
    }).catch(() => {});
    return alarmChain;
  }

  function clearKeepaliveAlarm() {
    alarmChain = alarmChain.then(() => alarms?.clear?.(RELAY_KEEPALIVE_ALARM)).catch(() => {});
    return alarmChain;
  }

  function armPingTimer() {
    clearPingTimer();
    if (!isCurrentSession(socketGeneration)) return;
    const gen = socketGeneration;
    pingTimer = setTimer(() => {
      pingTimer = null;
      if (!isCurrentSession(gen)) return;
      sendJson({ type: RELAY_MESSAGE_TYPES.PING });
      armPingTimer();
    }, pingIntervalMs);
  }

  function shellVersion() {
    try {
      return clampString(runtime.getManifest?.()?.version, 64);
    } catch {
      return "";
    }
  }

  async function readFlowConfig({ persistedOnly = false } = {}) {
    if (!persistedOnly && typeof flowTasks?.readConfig === "function") {
      try {
        return await flowTasks.readConfig();
      } catch {}
    }
    const [savedRaw, storedDeviceId, storedDeviceName] = await Promise.all([
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
      storage.get(FLOW_RELEASE_DEVICE_ID_KEY),
      storage.get(FLOW_RELEASE_DEVICE_NAME_KEY),
    ]);
    const saved = rawObject(savedRaw);
    const deviceId = persistedOnly
      ? String(saved.deviceId ?? "").trim() || String(storedDeviceId ?? "").trim()
      : clampString(saved.deviceId || storedDeviceId, 80);
    return {
      enabled: Boolean(saved.enabled && saved.baseUrl),
      baseUrl: normalizeProxyBaseUrl(saved.baseUrl),
      industryCode: saved.industryCode,
      deviceId,
      deviceName: normalizeDeviceName(saved.deviceName || storedDeviceName),
      accountSlot: clampString(saved.accountSlot, FLOW_TASK_DEFAULTS.maxAccountSlotLen),
      taskPollingEnabled: saved.taskPollingEnabled !== false,
    };
  }

  async function ensureLocalDeviceId(gen, { allowStopped = false } = {}) {
    const [flowConfig, sharedRevocation] = await Promise.all([readFlowConfig(), readSharedRevocation()]);
    if (gen !== socketGeneration || revocation || (!allowStopped && intentionallyStopped)
      || sharedRevocation || flowConfig.revokedState?.revoked) return "";
    if (isValidDeviceId(flowConfig.deviceId)) return flowConfig.deviceId;
    const stored = clampString(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), 80);
    if (gen !== socketGeneration || (!allowStopped && intentionallyStopped)) return "";
    if (isValidDeviceId(stored)) return stored;
    const created = createDeviceId();
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, created);
    return created;
  }

  async function syncDeviceIdToStorage(deviceId, gen, { allowStopped = false, localUnenrolled = false } = {}) {
    if (!isValidDeviceId(deviceId)) return;
    const [savedFlow, sharedRevocation] = await Promise.all([
      storage.get(FLOW_RELEASE_STORAGE_KEYS.config), readSharedRevocation(),
    ]);
    if (gen !== socketGeneration || sharedRevocation || unregisterPromise || (!allowStopped && intentionallyStopped)) return;
    await storage.setMany({
      ...(localUnenrolled ? { [FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId]: deviceId } : {}),
      [FLOW_RELEASE_DEVICE_ID_KEY]: deviceId,
      [FLOW_RELEASE_STORAGE_KEYS.config]: {
        ...rawObject(savedFlow),
        deviceId,
      },
    });
    if (!localUnenrolled) {
      await storage.remove(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId).catch(() => {});
    }
  }

  async function buildDeviceMetadata() {
    if (typeof flowTasks?.getDeviceMetadata === "function") {
      try {
        const meta = await flowTasks.getDeviceMetadata();
        if (meta && typeof meta === "object") {
          return {
            ...meta,
            busy: Boolean(meta.busy) || activeTasks.size > 0,
          };
        }
      } catch {}
    }
    const [flowConfig, profileMarker] = await Promise.all([
      readFlowConfig(),
      readProfileMarker(storage),
    ]);
    return {
      deviceName: normalizeDeviceName(flowConfig.deviceName),
      accountSlot: clampString(flowConfig.accountSlot, FLOW_TASK_DEFAULTS.maxAccountSlotLen),
      shellVersion: shellVersion(),
      browserVendor: detectBrowserVendor(nav?.userAgent || ""),
      browserProfileHint: detectBrowserProfileHint(nav, {
        deviceName: flowConfig.deviceName,
        profileMarker,
      }),
      supportedFlows: typeof flowTasks?.listSupportedFlows === "function"
        ? flowTasks.listSupportedFlows()
        : ["web-page-collector"],
      capabilities: typeof flowTasks?.listCapabilities === "function"
        ? flowTasks.listCapabilities()
        : listBridgeCapabilities({ allowAct: deps.allowBridgeAct !== false }),
      siteSessions: [],
      status: 1,
      busy: activeTasks.size > 0,
    };
  }

  function configuredLocalBaseUrl(flowConfig) {
    return flowConfig.enabled ? normalizeProxyBaseUrl(flowConfig.baseUrl) : "";
  }

  // Gateway requests keep the browser's selected Tengo industry for routing
  // and audit. This header comes only from local configuration and is never
  // forwarded to loopback or accepted from a relay task.
  function gatewayFetch({ industryCode }) {
    if (!industryCode) return fetchImpl;
    const headers = industryHeaders(industryCode);
    return (url, init) => fetchImpl(url, { ...init, headers: { ...init?.headers, ...headers } });
  }

  async function probeGatewayAuth(baseUrl, flowConfig, signal) {
    const cleanBase = normalizeProxyBaseUrl(baseUrl);
    if (!cleanBase) return { loggedIn: false, baseUrl: "", scope: null };
    try {
      const identity = typeof deps.getIdentity === "function"
        ? await deps.getIdentity(cleanBase)
        : await fetchGatewayIdentity(cleanBase, (url, init) => {
          const signals = [signal, init?.signal].filter(Boolean);
          return gatewayFetch(flowConfig)(url, {
            ...init,
            ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
          });
        });
      const scope = normalizeScopeTuple(identity);
      if (scope) return { loggedIn: true, baseUrl: cleanBase, scope };
      return { loggedIn: false, baseUrl: cleanBase, scope: null, failure: "unavailable" };
    } catch (error) {
      return { loggedIn: false, baseUrl: cleanBase, scope: null,
        failure: error?.code === "auth_required" ? "login" : "network" };
    }
  }

  function isCurrentSession(gen) {
    return gen === socketGeneration && authenticated && !intentionallyStopped && socket?.readyState === 1;
  }

  function isConnectAttempt(gen) {
    return gen === socketGeneration && !intentionallyStopped && !revocation;
  }

  async function reportAuthAndDevice(gen, { awaitAck = false } = {}) {
    if (!isCurrentSession(gen)) return null;
    const [device, config] = await Promise.all([
      buildDeviceMetadata(),
      readFlowConfig(),
    ]);
    let flowConfig = config;
    let probe;
    while (isCurrentSession(gen)) {
      const baseUrl = configuredLocalBaseUrl(flowConfig);
      probe = await probeGatewayAuth(baseUrl, flowConfig, sessionAbort.signal);
      if (!isCurrentSession(gen)) return null;
      const current = await readFlowConfig();
      if (current.industryCode === flowConfig.industryCode
        && current.enabled === flowConfig.enabled
        && current.baseUrl === flowConfig.baseUrl) break;
      flowConfig = current;
    }
    if (!isCurrentSession(gen)) return null;
    const boundScope = daemonStatus.scope;
    const boundBaseUrl = normalizeProxyBaseUrl(daemonStatus.baseUrl);
    let message;
    if (probe.loggedIn && probe.scope && probe.baseUrl) {
      // 已配对的浏览器按账号三元组和网关共享。行业或产品线变更后继续上报登录。
      // 配对归属待确认或与当前登录冲突时，上报 loggedIn=false 保留原归属。
      if (
        daemonStatus.paired === true
        && (
          !boundScope
          || !scopesEqual(boundScope, probe.scope)
          || (boundBaseUrl && boundBaseUrl !== probe.baseUrl)
        )
      ) {
        message = {
          type: RELAY_MESSAGE_TYPES.AUTH_REPORT,
          loggedIn: false,
          device,
        };
      } else {
        message = {
          type: RELAY_MESSAGE_TYPES.AUTH_REPORT,
          loggedIn: true,
          baseUrl: probe.baseUrl,
          scope: probe.scope,
          device,
        };
      }
    } else {
      message = {
        type: RELAY_MESSAGE_TYPES.AUTH_REPORT,
        loggedIn: false,
        device,
      };
    }
    lastReportedAuthState = {
      loggedIn: message.loggedIn,
      baseUrl: message.baseUrl || "",
      scope: message.scope || null,
    };
    if (awaitAck) {
      return sendRequest(message).catch(() => null);
    }
    sendJson(message);
    if (probe.failure && flowConfig.taskPollingEnabled !== false) {
      return { ...lastReportedAuthState, failure: probe.failure, checkedBase: probe.baseUrl };
    }
    return lastReportedAuthState;
  }

  async function pushDeviceStatus() {
    const gen = socketGeneration;
    if (!isCurrentSession(gen)) return false;
    const device = await buildDeviceMetadata();
    if (!isCurrentSession(gen)) return false;
    return sendJson({ type: RELAY_MESSAGE_TYPES.STATUS_UPDATE, device });
  }

  function isActiveAndConnected() {
    return Boolean(
      activeConfig.enabled
      && connected
      && authenticated
      && !intentionallyStopped
      && socket?.readyState === 1
      && daemonStatus.mode !== "revoked",
    );
  }

  function isUpstreamAggregating() {
    return Boolean(
      isActiveAndConnected()
      && (daemonStatus.mode === "relay_token" || daemonStatus.mode === "leader_proxy"),
    );
  }

  function computeRole() {
    if (!isActiveAndConnected()) return "direct";
    return daemonStatus.isAuthLeader ? "leader" : "follower";
  }

  function computeState(config, revoked) {
    if (revoked) return "revoked";
    if (!config.enabled) return "disabled";
    if (isActiveAndConnected()) return "connected";
    if (connecting) return "connecting";
    if (lastError === "auth_failed" || lastError === "pair_required") return "pair_required";
    if (reconnectTimer != null) return "reconnecting";
    return lastError ? "error" : "disconnected";
  }

  async function readRelayRevocation() {
    if (revocation) return revocation;
    const saved = await storage.get(RELAY_STATUS_STORAGE_KEY);
    if (saved?.revoked !== true) return null;
    return {
      scope: saved.revokedScope === "relay" ? "relay" : "device",
      deviceId: saved.deviceId || "",
      reason: saved.revokedReason || saved.lastError || "device_revoked",
    };
  }

  async function readSharedRevocation() {
    return normalizeRevokedState(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState));
  }

  async function buildStatusSnapshot({ restoreRevocation = true, flowConfig: storedFlowConfig, persistedOnly = false } = {}) {
    const [config, flowConfig, storedRevocation, sharedRevocation] = await Promise.all([
      loadRelayConfig(storage),
      storedFlowConfig ?? readFlowConfig({ persistedOnly }),
      restoreRevocation ? readRelayRevocation() : null,
      restoreRevocation ? readSharedRevocation() : null,
    ]);
    const revoked = revocation
      || storedRevocation
      || (sharedRevocation
        ? {
            scope: sharedRevocation.scope === "relay" ? "relay" : "device",
            deviceId: sharedRevocation.revokedDeviceId || "",
            reason: sharedRevocation.reason || "device_revoked",
          }
        : null);
    const online = !revoked && config.enabled && isActiveAndConnected();
    // 注意：绝不把 machineId 或 browserToken 写入持久化状态快照
    return {
      enabled: !revoked && config.enabled,
      connected: online,
      authenticated: Boolean(authenticated && online),
      state: computeState(config, revoked),
      port: config.port,
      relayId: daemonStatus.relayId || config.relayId || "",
      mode: revoked ? "revoked" : online ? daemonStatus.mode : "direct",
      relayMode: online ? daemonStatus.relayMode : "direct",
      isAuthLeader: online && daemonStatus.isAuthLeader === true,
      paired: online && daemonStatus.paired === true,
      role: online ? computeRole() : "direct",
      browserCount: online ? (Number(daemonStatus.browserCount) || 1) : 0,
      deviceId: revoked ? revoked.deviceId : flowConfig.deviceId || "",
      deviceName: flowConfig.deviceName || "",
      accountSlot: flowConfig.accountSlot || "",
      browserVendor: detectBrowserVendor(nav?.userAgent || ""),
      scope: online ? daemonStatus.scope : null,
      baseUrl: (online ? daemonStatus.baseUrl : "") || flowConfig.baseUrl || "",
      preferredLeader: config.preferredLeader === true,
      hasBrowserToken: !revoked && Boolean(config.browserToken),
      bootstrapError: revoked ? "" : lastBootstrapError,
      daemonReachable: Boolean(!revoked && (online || lastDaemonReachable)),
      lastPongAt,
      ...(online && recovery.status && !isUpstreamAggregating() && configuredLocalBaseUrl(flowConfig) === TEST_GATEWAY
        ? { gatewayRecovery: recovery.status } : {}),
      lastError: revoked?.reason || lastError,
      ...(revoked ? { revoked: true, revokedScope: revoked.scope, revokedReason: revoked.reason } : {}),
    };
  }

  function persistStatusSnapshot(gen, { notify = true, flowConfig } = {}) {
    const run = statusWriteChain.then(async () => {
      const snap = await buildStatusSnapshot({ restoreRevocation: false, flowConfig, persistedOnly: true });
      if (gen !== socketGeneration) return snap;
      await storage.set(RELAY_STATUS_STORAGE_KEY, snap).catch(() => {});
      if (notify && gen === socketGeneration) {
        try {
          onStatusChange?.(snap);
        } catch {}
      }
      return snap;
    });
    statusWriteChain = run.catch(() => {});
    return run;
  }

  async function notifyPollerRelayState(state) {
    try {
      await flowTasks?.onRelayStateChanged?.(state);
    } catch {}
  }

  function syncPollerAggregation({ forceNotifyFalse = false } = {}) {
    const next = isUpstreamAggregating();
    if (next === pollerAggregating && !(forceNotifyFalse && !next)) return;
    pollerAggregating = next;
    void notifyPollerRelayState({ connected: next, aggregating: next, mode: daemonStatus.mode });
  }

  function clearSessionAuthState() {
    pendingHandshake = null;
    pendingTargetPort = 0;
    sessionBrowserToken = "";
    sessionRelayId = "";
    sessionDeviceId = "";
    sessionAbort.abort();
    sessionAbort = new AbortController();
    lifecycleChain = Promise.resolve();
    authReportChain = Promise.resolve();
    pendingRevocation = null;
    seenRebindNonces.clear();
  }

  function closeConnection(code, reason, requestCode, requestMessage) {
    const previous = socket;
    const hadActiveTasks = activeTasks.size > 0;
    socketGeneration += 1;
    socket = null;
    connecting = false;
    connected = false;
    authenticated = false;
    lastDaemonReachable = false;
    clearPingTimer();
    clearReconnectTimer();
    clearHandshakeTimer();
    clearSessionAuthState();
    recentCancelledTasks.clear();
    lastReportedAuthState = null;
    resetTaskProxy();
    memoryMachineId = "";
    daemonStatus = defaultDaemonStatus();
    if (hadActiveTasks) {
      abortActiveTasks(reason);
      void persistActiveLeases();
    } else if (previous) {
      void persistActiveLeases();
    }
    rejectAllPending(requestCode, requestMessage);
    const closeReason = new TextEncoder().encode(reason).length <= 123 ? reason : requestCode;
    previous?.close(code, closeReason);
  }

  async function stopRevoked(
    { deviceId = "", scope = "device", reason, gatewayBase } = {},
    { notifyPoller = true, generation = socketGeneration } = {},
  ) {
    if (revocation) return stopPromise ?? buildStatusSnapshot();
    // The poller's regular config read can create a device ID or restore a revocation.
    const [flowConfig, initialRelayConfig] = await Promise.all([
      readFlowConfig({ persistedOnly: true }),
      loadRelayConfig(storage),
    ]);
    if (revocation) return stopPromise ?? buildStatusSnapshot();
    const currentDeviceId = flowConfig.deviceId;
    if (generation !== socketGeneration || (deviceId && currentDeviceId && currentDeviceId !== deviceId)) {
      return buildStatusSnapshot({ flowConfig });
    }
    const expectedDeviceId = deviceId || currentDeviceId || sessionDeviceId || "";
    const expectedBrowserToken = activeConfig.browserToken || initialRelayConfig.browserToken || "";
    const revokedScope = scope === "relay" ? "relay" : "device";
    const revokedReason = clampString(reason, 240) || (revokedScope === "relay" ? "relay_revoked" : "device_revoked");
    const revokedGateway = gatewayBase || daemonStatus.baseUrl;
    // Tentative stop blocks reconnects while the shared device lock is held.
    // It is rolled back when this revocation loses the race to a newer install.
    const priorIntentionallyStopped = intentionallyStopped;
    const priorRevocation = revocation;
    const priorLastError = lastError;
    const priorLastBootstrapError = lastBootstrapError;
    const priorLastDaemonReachable = lastDaemonReachable;
    const priorPollerAggregating = pollerAggregating;
    revocation = { deviceId: deviceId || sessionDeviceId, scope: revokedScope, reason: revokedReason };
    intentionallyStopped = true;
    lastError = revokedReason;
    lastBootstrapError = "";
    lastDaemonReachable = false;
    closeConnection(1000, revokedReason, revokedScope === "relay" ? "relay_revoked" : "device_revoked", revokedReason);
    void persistActiveLeases();
    const gen = socketGeneration;
    pollerAggregating = false;

    const event = {
      connected: false,
      aggregating: false,
      mode: "revoked",
      deviceRevoked: true,
      gatewayBase: revokedGateway,
      ...revocation,
    };
    let staleRevocation = false;
    const rollbackStale = async () => {
      staleRevocation = true;
      if (gen === socketGeneration) {
        revocation = priorRevocation;
        intentionallyStopped = priorIntentionallyStopped;
        lastError = priorLastError;
        lastBootstrapError = priorLastBootstrapError;
        lastDaemonReachable = priorLastDaemonReachable;
        pollerAggregating = priorPollerAggregating;
      }
      activeConfig = await loadRelayConfig(storage);
      if (gen === socketGeneration && !activeConfig.enabled) {
        return persistStatusSnapshot(gen);
      }
      return buildStatusSnapshot();
    };
    const isRevocationStillCurrent = async (store = storage) => {
      if (gen !== socketGeneration) return false;
      const [storedId, rawConfig, rawRevocation] = await Promise.all([
        store.get(FLOW_RELEASE_STORAGE_KEYS.deviceId),
        store.get(FLOW_RELEASE_STORAGE_KEYS.config),
        store.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
      ]);
      const latestDeviceId = String(rawObject(rawConfig).deviceId || storedId || "").trim();
      if (latestDeviceId && latestDeviceId !== expectedDeviceId) return false;
      const latestRevoked = normalizeRevokedState(rawRevocation);
      if (expectedDeviceId && (!latestRevoked || (latestRevoked.revokedDeviceId && latestRevoked.revokedDeviceId !== expectedDeviceId))) {
        return false;
      }
      return true;
    };
    const isSameRevocationTarget = async ({ store, current }) => {
      if (current.browserToken && current.browserToken !== expectedBrowserToken) return false;
      return isRevocationStillCurrent(store);
    };
    const run = (async () => {
      let clearedConfig = null;
      let persistedSnapshot = null;
      // Hold the shared device lock across revocation persistence, relay credential clearing,
      // status snapshot persistence, and synchronous revocation notifications so every observer
      // receives the revocation strictly before any queued reconnect can install a new deviceId.
      const shared = await persistDeviceRevocation({
        storage,
        deviceId: event.deviceId || undefined,
        scope: event.scope,
        reason: event.reason,
        gatewayBase: revokedGateway,
        generation: gen,
        revokedAt: now(),
        afterPersist: async (persisted) => {
          clearedConfig = await clearRelayCredentials(storage, {
            keepEnabled: false,
            isCurrent: isSameRevocationTarget,
          });
          if (!clearedConfig) return;
          if (persisted) {
            revocation.deviceId = persisted.revokedDeviceId;
            event.deviceId = persisted.revokedDeviceId;
            event.gatewayBase = persisted.gatewayBase;
          }
          activeConfig = clearedConfig;
          await Promise.all([clearKeepaliveAlarm(), leaseWriteChain]);
          persistedSnapshot = await persistStatusSnapshot(gen, { notify: false, flowConfig });
          if (gen === socketGeneration) {
            try {
              onStatusChange?.(persistedSnapshot);
            } catch {}
            try {
              deps.onStateChange?.(event);
            } catch {}
            if (notifyPoller) void notifyPollerRelayState(event);
          }
        },
      });
      if ((expectedDeviceId && shared == null) || clearedConfig == null || !persistedSnapshot) {
        return rollbackStale();
      }
      return persistedSnapshot;
    })();
    stopPromise = run;
    void run.finally(() => {
      if (stopPromise === run) stopPromise = null;
    }).catch(() => {});
    return run;
  }

  async function handleRevocation(msg, gen) {
    const isDevice = msg.type === RELAY_MESSAGE_TYPES.DEVICE_REVOKED;
    const handshake = pendingHandshake;
    const deviceId = authenticated ? sessionDeviceId : handshake?.reboundDeviceId || handshake?.deviceId;
    const wrongDevice = isDevice && Object.hasOwn(msg, "deviceId") && msg.deviceId !== deviceId;
    if (authenticated && wrongDevice) return;
    if (!authenticated) {
      const relayId = clampString(msg.relayId, 128) || handshake?.expectedRelayId;
      if (!isDevice || wrongDevice || !handshake || handshake.gen !== gen || !relayId
        || (handshake.expectedRelayId && relayId !== handshake.expectedRelayId)) {
        await failServerAuth(gen);
        return;
      }
      const expectedHmac = await hmacSha256Hex(
        handshake.browserToken,
        buildDeviceRevokedHmacPayload(handshake.serverNonce, handshake.clientNonce, relayId, deviceId),
      );
      if (!constantTimeHexEqual(msg.serverHmac, expectedHmac)) {
        await failServerAuth(gen);
        return;
      }
    }
    if (gen !== socketGeneration) return;
    await stopRevoked({ deviceId, scope: isDevice ? "device" : "relay", reason: msg.reason });
  }

  async function failServerAuth(gen, reason = "server_auth_failed") {
    if (gen !== socketGeneration) return;
    lastError = reason;
    closeConnection(1008, reason, reason, "本机中继服务端身份校验失败");
    const failedGen = socketGeneration;
    await clearKeepaliveAlarm();
    if (failedGen !== socketGeneration) return;
    syncPollerAggregation();
    await persistStatusSnapshot(failedGen);
  }

  function resetTaskProxy() {
    proxyGrant = null;
    proxyMint = null;
    needsRelayAuth = false;
  }

  function rememberGrant(result, baseUrl) {
    const { credential, verifiedScope, relayToken } = result;
    const expires = credential?.expiresAt;
    const expiresAt = typeof expires === "number" ? expires : Date.parse(expires);
    if (!result.ok || !daemonStatus.isAuthLeader || !sessionRelayId || !memoryMachineId
        || credential?.relayId !== sessionRelayId || credential.machineId !== memoryMachineId
        || !(expiresAt > Date.now())) return;
    proxyGrant = { baseUrl, verifiedScope, relayToken, expiresAt, relayId: sessionRelayId, machineId: memoryMachineId };
  }

  async function taskProxyToken(scope, options, gen) {
    const { allowedBaseUrl } = options;
    const active = () => isCurrentSession(gen) && daemonStatus.isAuthLeader && sessionRelayId && memoryMachineId
      && sessionDeviceId && !options.signal.aborted && scopesEqual(scope, daemonStatus.scope)
      && scope.edition === daemonStatus.scope.edition;
    const usable = () => active() && proxyGrant?.baseUrl === allowedBaseUrl && proxyGrant.expiresAt > Date.now()
      && proxyGrant.relayId === sessionRelayId && proxyGrant.machineId === memoryMachineId
      && scopesEqual(scope, proxyGrant.verifiedScope) && scope.edition === proxyGrant.verifiedScope.edition;
    if (!active()) return null;
    if (!usable()) {
      // A worker can reconnect while the daemon is already using the browser transport.
      if (!proxyMint) {
        const pending = executeLeaderMintRelayToken({
          baseUrl: allowedBaseUrl, scope, relayId: sessionRelayId, machineId: memoryMachineId,
          body: { relayId: sessionRelayId, machineId: memoryMachineId, deviceId: sessionDeviceId },
        }, options).then(result => {
          if (proxyMint === pending && active()) rememberGrant(result, allowedBaseUrl);
        }).finally(() => { if (proxyMint === pending) proxyMint = null; });
        proxyMint = pending;
      }
      await proxyMint;
    }
    return usable() ? proxyGrant.relayToken : null;
  }

  async function handleMintRelayToken(msg, gen) {
    if (!isCurrentSession(gen)) return;
    // 严格要求本浏览器为当前 AuthLeader 且仅允许代理本浏览器自身配置的网关地址（绝不盲信 daemon 注入的 baseUrl）
    const flowConfig = await readFlowConfig();
    if (!isCurrentSession(gen)) return;
    const allowedBaseUrl = configuredLocalBaseUrl(flowConfig);
    if (!daemonStatus.isAuthLeader || !allowedBaseUrl) {
      sendJson({
        type: RELAY_MESSAGE_TYPES.AUTH_RELAY_TOKEN_GRANTED,
        requestId: msg.requestId,
        ok: false,
        error: daemonStatus.isAuthLeader ? "base_url_not_allowed" : "leader_required",
      });
      return;
    }
    const res = await executeLeaderMintRelayToken(msg, {
      fetchImpl: (url, init) => gatewayFetch(flowConfig)(url, init),
      allowedBaseUrl,
      getIdentity: deps.getIdentity,
      signal: sessionAbort.signal,
    }).catch(() => ({ ok: false, status: 502, code: "upstream_unavailable" }));
    if (!isCurrentSession(gen)) return;
    rememberGrant(res, allowedBaseUrl);
    sendJson({
      type: RELAY_MESSAGE_TYPES.AUTH_RELAY_TOKEN_GRANTED,
      requestId: msg.requestId,
      status: res.status,
      code: res.code,
      body: res.body ?? (res.ok ? undefined : { ok: false, code: res.code || "mint_failed" }),
      ...(res.ok ? {
        relayToken: res.relayToken,
        verifiedScope: res.verifiedScope,
        credential: res.credential,
      } : { ok: false, error: res.code || "mint_failed" }),
    });
    if (res.refreshAuthReport || res.code === "auth_required" || res.code === "proxy_scope_mismatch" || res.code === "identity_unavailable") {
      await enqueueAuthReport(gen).catch(() => {});
    }
  }

  async function acquireLeaderProxySlot(signal) {
    if (signal.aborted) return false;
    if (leaderProxyActive < MAX_LEADER_PROXY_CONCURRENCY) {
      leaderProxyActive += 1;
      return true;
    }
    return new Promise((resolve) => {
      const takeSlot = () => {
        signal.removeEventListener("abort", cancel);
        resolve(true);
      };
      const cancel = () => {
        const index = leaderProxyQueue.indexOf(takeSlot);
        if (index >= 0) leaderProxyQueue.splice(index, 1);
        resolve(false);
      };
      leaderProxyQueue.push(takeSlot);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  function releaseLeaderProxySlot() {
    const next = leaderProxyQueue.shift();
    if (next) next();
    else leaderProxyActive -= 1;
  }

  async function handleLeaderUpstreamFetch(msg, gen) {
    if (!isCurrentSession(gen)) return;
    const signal = AbortSignal.any([sessionAbort.signal, AbortSignal.timeout(LEADER_PROXY_TIMEOUT_MS)]);
    const acquired = await acquireLeaderProxySlot(signal);
    const unavailable = { status: 502, code: "upstream_unavailable", body: { ok: false, code: "upstream_unavailable" } };
    let res = unavailable;
    if (acquired) {
      try {
        const flowConfig = await readFlowConfig();
        if (!isCurrentSession(gen)) return;
        const allowedBaseUrl = configuredLocalBaseUrl(flowConfig);
        // 完成双向 HMAC 的连接可在成为 AuthLeader 前验证登录，仍须符合本地网关与声明账号。
        const isIdentityProofRequest = String(msg.method || "").trim().toUpperCase() === "GET"
          && msg.path === "/api/identity"
          && Boolean(normalizeScopeTuple(msg.scope));
        const allowedToProxy = daemonStatus.isAuthLeader || isIdentityProofRequest;
        if (!allowedToProxy || !allowedBaseUrl) {
          const code = allowedToProxy ? "base_url_not_allowed" : "leader_required";
          res = { status: 403, body: { ok: false, code } };
        } else {
          const options = { fetchImpl: gatewayFetch(flowConfig), allowedBaseUrl, getIdentity: deps.getIdentity, signal };
          const authenticated = () => executeLeaderProxyFetch(msg, {
            ...options, getTaskToken: scope => taskProxyToken(scope, options, gen),
          });
          if (msg.relayTaskAuth === true) needsRelayAuth = true;
          if (needsRelayAuth) {
            res = await authenticated();
          } else {
            res = await executeLeaderProxyFetch(msg, options);
            // Older daemons do not announce their TLS fallback. Negotiate once, only on
            // an unclaimed cookie poll. Never retry a report or a rejected relay credential.
            if (msg.path === FLOW_TASK_ROUTES.poll && msg.body?.relayMode === "loopback"
                && res.status === 401 && res.body?.code === "relay_unauthorized"
                && res.verifiedScope && isCurrentSession(gen) && daemonStatus.isAuthLeader) {
              needsRelayAuth = true;
              res = await authenticated();
            }
          }
        }
      } catch {
        res = unavailable;
      } finally {
        releaseLeaderProxySlot();
      }
    }
    if (!isCurrentSession(gen)) return;
    sendJson({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE,
      requestId: msg.requestId,
      status: res.status,
      verifiedScope: res.verifiedScope ?? null,
      body: res.body,
      ...(res.retryAfter ? { retryAfter: res.retryAfter } : {}),
    });
    if (res.refreshAuthReport || res.code === "auth_required" || res.code === "proxy_scope_mismatch" || res.code === "identity_unavailable") {
      await enqueueAuthReport(gen).catch(() => {});
    }
  }

  function abortActiveTasks(reason = "relay_disconnected") {
    for (const [taskId, entry] of activeTasks) {
      activeTasks.delete(taskId);
      entry.cancelled = true;
      entry.controller.abort(new Error(reason));
    }
  }

  async function handleTaskDispatch(msg, dispatchGeneration = socketGeneration) {
    if (!isCurrentSession(dispatchGeneration)) return;
    const raw = rawObject(msg?.task);
    const taskId = clampString(raw.taskId || raw.task_id || raw.id, 160);
    const flowId = clampString(raw.flowId || raw.flow_id, 160);
    const leaseToken = clampString(raw.leaseToken || raw.lease_token, 512);
    const capabilityKind = clampString(raw.capabilityKind || raw.capability_kind || "flow", 32) || "flow";
    const params = rawObject(raw.params);
    if (!taskId || !flowId || !leaseToken) return;
    if (recentCancelledTasks.delete(taskId)) return;
    if (activeTasks.has(taskId)) return;

    const task = {
      ...raw,
      taskId,
      flowId,
      leaseToken,
      capabilityKind,
      params,
    };
    const controller = new AbortController();
    const entry = { task, controller, cancelled: false };
    activeTasks.set(taskId, entry);

    let reportFields = null;
    let executed = false;
    try {
      await persistActiveLeases();
      if (entry.cancelled || controller.signal.aborted || socketGeneration !== dispatchGeneration) {
        return;
      }
      if (capabilityKind === "bridge") {
        const res = await bridgeExecutor.execute(flowId, params, {
          taskId,
          signal: controller.signal,
        });
        if (res.ok) {
          reportFields = { status: "succeeded", result: res.result, errorCode: null, errorMessage: null };
        } else {
          reportFields = {
            status: "failed",
            result: null,
            errorCode: res.errorCode || "bridge_execution_failed",
            errorMessage: res.errorMessage || "Bridge 执行失败",
          };
        }
      } else if (typeof flowTasks?.executeDispatchedTask === "function") {
        reportFields = await flowTasks.executeDispatchedTask(task, {
          relayClient: api,
          relayScope: daemonStatus.scope,
          getRelayScope: () => (socketGeneration === dispatchGeneration ? daemonStatus.scope : null),
          relayBaseUrl: daemonStatus.baseUrl,
          signal: controller.signal,
          reportViaRelay: true,
        });
      } else if (typeof deps.onTaskDispatch === "function") {
        reportFields = await deps.onTaskDispatch(task, { signal: controller.signal, relayClient: api });
      } else {
        reportFields = {
          status: "failed",
          result: null,
          errorCode: "unsupported_flow",
          errorMessage: `未注册远程任务执行器：${flowId}`,
        };
      }
      executed = true;
    } catch (error) {
      reportFields = {
        status: "failed",
        result: null,
        errorCode: clampString(error?.code || "execution_failed", 64) || "execution_failed",
        errorMessage: clampString(error?.message || "任务执行失败", 1000) || "任务执行失败",
      };
      executed = true;
    } finally {
      if (activeTasks.get(taskId) === entry) {
        activeTasks.delete(taskId);
        await persistActiveLeases();
      }
    }

    if (!executed || entry.cancelled || controller.signal.aborted) return;
    if (!isCurrentSession(dispatchGeneration)) return;
    const status = reportFields?.status === "succeeded" ? "succeeded" : "failed";
    sendJson({
      type: RELAY_MESSAGE_TYPES.TASK_REPORT,
      requestId: makeRequestId("report"),
      taskId,
      body: {
        leaseToken,
        status,
        result: reportFields?.result === undefined ? null : reportFields.result,
        errorCode: status === "failed" ? clampString(reportFields?.errorCode || "execution_failed", 64) : null,
        errorMessage: status === "failed" ? clampString(reportFields?.errorMessage || "任务执行失败", 1000) : null,
      },
    });
  }

  async function handleTaskCancel(msg) {
    if (!authenticated) return;
    const taskId = clampString(msg?.taskId || msg?.task_id, 160);
    if (!taskId) return;
    const entry = activeTasks.get(taskId);
    if (!entry) {
      if (recentCancelledTasks.size >= MAX_CANCELLED_TASK_CACHE) {
        recentCancelledTasks.delete(recentCancelledTasks.values().next().value);
      }
      recentCancelledTasks.add(taskId);
      return;
    }
    entry.cancelled = true;
    try {
      entry.controller.abort(new Error("task_cancelled"));
    } catch {}
    activeTasks.delete(taskId);
    await persistActiveLeases();
  }

  async function verifyIdentityRebind(msg, gen) {
    const msgRelayId = clampString(msg?.relayId, 128);
    const newDeviceId = typeof msg?.deviceId === "string" ? msg.deviceId : "";
    const rebindNonce = typeof msg?.rebindNonce === "string" ? msg.rebindNonce : "";
    if (!msgRelayId || !isValidDeviceId(newDeviceId) || !HEX_SHA256_RE.test(rebindNonce)) {
      return { ok: false };
    }
    const normalizedNonce = rebindNonce.toLowerCase();
    if (seenRebindNonces.has(normalizedNonce)) {
      return { ok: false };
    }

    if (!authenticated) {
      if (!pendingHandshake || pendingHandshake.gen !== gen || pendingHandshake.reboundDeviceId) {
        return { ok: false };
      }
      if (pendingHandshake.expectedRelayId && msgRelayId !== pendingHandshake.expectedRelayId) {
        return { ok: false };
      }
      const [expectedHandshakeHmac, expectedRebindHmac] = await Promise.all([
        hmacSha256Hex(
          pendingHandshake.browserToken,
          `${pendingHandshake.serverNonce}:${pendingHandshake.clientNonce}:${msgRelayId}:${pendingHandshake.deviceId}`,
        ),
        hmacSha256Hex(
          pendingHandshake.browserToken,
          `rebind:${rebindNonce}:${msgRelayId}:${newDeviceId}`,
        ),
      ]);
      if (gen !== socketGeneration) return { ok: false };
      if (
        !constantTimeHexEqual(msg.serverHmac, expectedHandshakeHmac)
        || !constantTimeHexEqual(msg.rebindHmac, expectedRebindHmac)
      ) {
        return { ok: false };
      }
      return { ok: true, phase: "handshake", relayId: msgRelayId, rebindNonce: normalizedNonce };
    }

    const currentToken = sessionBrowserToken || activeConfig.browserToken;
    const expectedRelayId = sessionRelayId || daemonStatus.relayId || activeConfig.relayId;
    if (!currentToken || (expectedRelayId && msgRelayId !== expectedRelayId)) {
      return { ok: false };
    }
    const expectedRebindHmac = await hmacSha256Hex(
      currentToken,
      `rebind:${rebindNonce}:${msgRelayId}:${newDeviceId}`,
    );
    if (gen !== socketGeneration) return { ok: false };
    if (!constantTimeHexEqual(msg.serverHmac, expectedRebindHmac)) {
      return { ok: false };
    }
    return { ok: true, phase: "authenticated", relayId: msgRelayId, rebindNonce: normalizedNonce };
  }

  async function handleIdentityRebind(msg, gen) {
    if (intentionallyStopped) return;
    const verification = await verifyIdentityRebind(msg, gen);
    if (gen !== socketGeneration) return;
    if (!verification.ok) {
      await failServerAuth(gen, "server_auth_failed");
      return;
    }

    let result;
    try {
      result = await applyIdentityRebind(msg, {
        storage,
        sessionStorage,
        now,
        isCurrent: () => isConnectAttempt(gen),
        onClearLeases: cancelAllActiveTasks,
      });
    } catch {
      await failServerAuth(gen, "server_auth_failed");
      return;
    }
    if (gen !== socketGeneration) return;

    seenRebindNonces.add(verification.rebindNonce);
    activeConfig = result.relayConfig;
    if (verification.phase === "handshake" && pendingHandshake && pendingHandshake.gen === gen) {
      // 保留 pendingHandshake.browserToken 与 pendingHandshake.deviceId 供随后的 welcome.serverHmac 校验
      pendingHandshake.reboundDeviceId = result.deviceId;
      pendingHandshake.reboundToken = result.browserToken;
      pendingHandshake.expectedRelayId = verification.relayId;
    } else if (verification.phase === "authenticated") {
      sessionBrowserToken = result.browserToken;
      sessionRelayId = verification.relayId;
      sessionDeviceId = result.deviceId;
    }
    if (typeof msg?.machineId === "string" && msg.machineId.trim()) {
      memoryMachineId = msg.machineId.trim();
    }
    if (typeof flowTasks?.onIdentityRebound === "function") {
      await Promise.resolve(flowTasks.onIdentityRebound(result)).catch(() => {});
    }
    // 若为会话内云端冲突重绑（无后续 welcome），立即把更新后的 deviceName / profileMarker 同步给 Daemon
    if (isCurrentSession(gen)) {
      await pushDeviceStatus().catch(() => {});
    }
    await persistStatusSnapshot(gen);
  }

  async function handleIncomingMessage(rawText, gen) {
    if (gen !== socketGeneration) return;
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    if (msg.type === RELAY_MESSAGE_TYPES.RELAY_REVOKED || msg.type === RELAY_MESSAGE_TYPES.DEVICE_REVOKED
      || (msg.type === RELAY_MESSAGE_TYPES.STATUS_UPDATE && msg.mode === "revoked")) {
      const verification = enqueueLifecycle(gen, () => handleRevocation(msg, gen));
      pendingRevocation = verification;
      try {
        await verification;
      } finally {
        if (pendingRevocation === verification) pendingRevocation = null;
      }
      return;
    }

    switch (msg.type) {
      case RELAY_MESSAGE_TYPES.AUTH_CHALLENGE: {
        await enqueueLifecycle(gen, async () => {
          if (authenticated || pendingHandshake || intentionallyStopped) return;
          const nonce = clampString(msg.nonce, 256);
          if (!nonce) {
            lastError = "invalid_challenge";
            socket?.close(1008, "invalid_challenge");
            return;
          }
          const [config, deviceId, instanceId] = await Promise.all([
            loadRelayConfig(storage),
            ensureLocalDeviceId(gen),
            ensureRelayInstanceId(sessionStorage, memoryInstanceRef),
          ]);
          if (!isConnectAttempt(gen) || authenticated || pendingHandshake) return;
          activeConfig = config;
          if (!config.browserToken || !isValidDeviceId(deviceId)) {
            lastError = "pair_required";
            socket?.close(1000, "missing_credentials");
            return;
          }
          const clientNonce = generateClientNonce();
          const hmac = await hmacSha256Hex(config.browserToken, nonce);
          if (!isConnectAttempt(gen) || authenticated || pendingHandshake) return;
          pendingHandshake = {
            gen,
            serverNonce: nonce,
            clientNonce,
            browserToken: config.browserToken,
            deviceId,
            expectedRelayId: clampString(config.relayId, 128),
            targetPort: isValidPort(pendingTargetPort) ? pendingTargetPort : config.port,
            reboundDeviceId: "",
            reboundToken: "",
          };
          sendJson({
            type: RELAY_MESSAGE_TYPES.AUTH_RESPONSE,
            deviceId,
            instanceId,
            authSeq: config.authSeq,
            clientNonce,
            hmac,
          });
        });
        break;
      }

      case RELAY_MESSAGE_TYPES.IDENTITY_REBIND: {
        await enqueueLifecycle(gen, async () => {
          await handleIdentityRebind(msg, gen);
        });
        break;
      }

      case RELAY_MESSAGE_TYPES.WELCOME: {
        await enqueueLifecycle(gen, async () => {
          if (authenticated || intentionallyStopped) return;
          if (!pendingHandshake || pendingHandshake.gen !== gen) {
            await failServerAuth(gen, "server_auth_failed");
            return;
          }
          const msgRelayId = clampString(msg.relayId, 128);
          const expectedDeviceId = pendingHandshake.reboundDeviceId || pendingHandshake.deviceId;
          const ackSeq = Number(msg.authSeq);
          const hasValidSeq = Number.isSafeInteger(ackSeq) && ackSeq >= 1;
          if (
            !msgRelayId
            || (pendingHandshake.expectedRelayId && msgRelayId !== pendingHandshake.expectedRelayId)
            || !isValidDeviceId(msg.deviceId)
            || msg.deviceId !== expectedDeviceId
            || !hasValidSeq
          ) {
            await failServerAuth(gen, "server_auth_failed");
            return;
          }
          const expectedServerHmac = await hmacSha256Hex(
            pendingHandshake.browserToken,
            `${pendingHandshake.serverNonce}:${pendingHandshake.clientNonce}:${msgRelayId}:${pendingHandshake.deviceId}`,
          );
          if (gen !== socketGeneration) return;
          if (!constantTimeHexEqual(msg.serverHmac, expectedServerHmac)) {
            await failServerAuth(gen, "server_auth_failed");
            return;
          }

          const finalToken = pendingHandshake.reboundToken || pendingHandshake.browserToken;
          const verifiedPort = isValidPort(pendingHandshake.targetPort) ? pendingHandshake.targetPort : activeConfig.port;
          if (typeof msg.machineId === "string" && msg.machineId.trim()) {
            memoryMachineId = msg.machineId.trim();
          }
          const savedConfig = await saveRelayConfig({
            ...(isValidPort(verifiedPort) ? { port: verifiedPort } : {}),
            authSeq: ackSeq,
            relayId: msgRelayId,
          }, storage, { isCurrent: () => isConnectAttempt(gen) });
          if (!savedConfig || !isConnectAttempt(gen)) return;
          await syncDeviceIdToStorage(msg.deviceId, gen);
          if (!isConnectAttempt(gen) || socket?.readyState !== 1) return;
          activeConfig = savedConfig;

          // 先将新 authSeq 持久化到 storage，确认仍为同一连接后再发送 auth.ack
          if (!sendJson({ type: RELAY_MESSAGE_TYPES.AUTH_ACK, authSeq: ackSeq })) return;

          pendingHandshake = null;
          sessionBrowserToken = activeConfig.browserToken || finalToken;
          sessionRelayId = msgRelayId;
          sessionDeviceId = msg.deviceId;
          clearHandshakeTimer();
          authenticated = true;
          connected = true;
          connecting = false;
          reconnectAttempt = 0;
          lastError = "";
          lastBootstrapError = "";
          lastDaemonReachable = true;
          if (daemonStatus.mode === "direct") {
            daemonStatus = {
              ...daemonStatus,
              relayId: msgRelayId,
              mode: "waiting",
              relayMode: "loopback",
            };
          }
          armPingTimer();
          await ensureKeepaliveAlarm(gen);
          if (!isCurrentSession(gen)) return;
          await persistStatusSnapshot(gen);
          // 注意：WELCOME 时模式尚未进入有效上游（relay_token / leader_proxy），不误杀原有直连短轮询
          // 紧接 auth.ack 之后上报 auth.report + device 元数据（不阻塞同帧后续 status.update）
          void Promise.resolve().then(() => lifecycleChain).then(() => enqueueAuthReport(gen));
        });
        break;
      }

      case RELAY_MESSAGE_TYPES.PONG: {
        if (!authenticated) return;
        lastPongAt = now();
        break;
      }

      case RELAY_MESSAGE_TYPES.STATUS_UPDATE: {
        if (authenticated && msg.requestId && intentionallyStopped) {
          settlePending(msg.requestId, msg);
          return;
        }
        await enqueueLifecycle(gen, async () => {
          if (!isCurrentSession(gen)) return;
          if (typeof msg.machineId === "string" && msg.machineId.trim()) {
            memoryMachineId = msg.machineId.trim();
          }
          daemonStatus = {
            relayId: clampString(msg.relayId, 128) || daemonStatus.relayId || activeConfig.relayId,
            mode: clampString(msg.mode, 32) || daemonStatus.mode || "waiting",
            relayMode: clampString(msg.relayMode, 32) || (msg.mode === "relay_token" ? "relay_token" : "loopback"),
            isAuthLeader: msg.isAuthLeader === true,
            paired: msg.paired === true,
            browserCount: Number.isFinite(Number(msg.browserCount)) ? Number(msg.browserCount) : 1,
            scope: normalizeScopeTuple(msg.scope),
            baseUrl: normalizeProxyBaseUrl(msg.baseUrl),
          };
          if (!daemonStatus.isAuthLeader) resetTaskProxy();
          if (msg.requestId) settlePending(msg.requestId, msg);
          await persistStatusSnapshot(gen);
          if (!isCurrentSession(gen)) return;
          syncPollerAggregation();
          // 若配对从节点的首次 auth.report 抢先于初始 status.update 发出并报了本地其他账号，
          // 收到 paired=true 且 scope 脱绑/冲突时立即补发 loggedIn=false 自愈重绑原配对 scope。
          const needsPairedSelfHeal = daemonStatus.paired === true
            && lastReportedAuthState?.loggedIn === true
            && (
              !daemonStatus.scope
              || !scopesEqual(daemonStatus.scope, lastReportedAuthState.scope)
              || (daemonStatus.baseUrl && lastReportedAuthState.baseUrl && daemonStatus.baseUrl !== lastReportedAuthState.baseUrl)
            );
          if (needsPairedSelfHeal) {
            void enqueueAuthReport(gen);
          }
        });
        break;
      }

      case RELAY_MESSAGE_TYPES.AUTH_MINT_RELAY_TOKEN: {
        if (!authenticated) return;
        void lifecycleChain.then(() => {
          if (gen !== socketGeneration || !authenticated) return;
          return handleMintRelayToken(msg, gen);
        }).catch(() => {});
        break;
      }

      case RELAY_MESSAGE_TYPES.UPSTREAM_FETCH: {
        if (!authenticated) return;
        void lifecycleChain.then(() => {
          if (gen !== socketGeneration || !authenticated) return;
          return handleLeaderUpstreamFetch(msg, gen);
        }).catch(() => {});
        break;
      }

      case RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE: {
        if (!authenticated) return;
        settlePending(msg.requestId, msg);
        break;
      }

      case RELAY_MESSAGE_TYPES.UNREGISTER_DEVICE: {
        if (authenticated && unregisterPromise) settlePending(msg.requestId, msg);
        break;
      }

      case RELAY_MESSAGE_TYPES.TASK_DISPATCH: {
        if (!authenticated) return;
        void lifecycleChain.then(() => {
          if (gen !== socketGeneration || !authenticated) return;
          return handleTaskDispatch(msg, gen);
        }).catch(() => {});
        break;
      }

      case RELAY_MESSAGE_TYPES.TASK_CANCEL: {
        if (!authenticated) return;
        await handleTaskCancel(msg);
        break;
      }
    }
  }

  function scheduleReconnect(delayMsOverride = null) {
    clearReconnectTimer();
    if (intentionallyStopped || revocation || !activeConfig.enabled || pairingInFlight) return;
    const delay = delayMsOverride != null
      ? delayMsOverride
      : computeReconnectDelay(reconnectAttempt, { random });
    reconnectAttempt += 1;
    const gen = socketGeneration;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (isConnectAttempt(gen)) void connect().catch(() => {});
    }, delay);
  }

  function tryNativeBootstrap(config, attemptGen, { preserveExistingToken = false } = {}) {
    if (pairingInFlight || typeof nativeSendImpl !== "function" || !isConnectAttempt(attemptGen)) {
      return Promise.resolve(null);
    }
    const run = (async () => {
      const sharedRevocation = await readSharedRevocation();
      if (pairingInFlight || sharedRevocation || !isConnectAttempt(attemptGen)) return null;
      lastBootstrapError = "";
      const tokenBefore = config?.browserToken || "";
      const flowConfig = await readFlowConfig({ persistedOnly: true });
      const bootstrapDeviceId = isValidDeviceId(flowConfig.deviceId) ? flowConfig.deviceId : "";
      if (pairingInFlight || !isConnectAttempt(attemptGen)) return null;
      const probe = await probeGatewayAuth(configuredLocalBaseUrl(flowConfig), flowConfig, sessionAbort.signal);
      if (pairingInFlight || !isConnectAttempt(attemptGen) || await readSharedRevocation() || pairingInFlight || !isConnectAttempt(attemptGen)) {
        return null;
      }
      const request = {
        op: "relay.bootstrap",
        ...(isValidDeviceId(bootstrapDeviceId) ? { deviceId: bootstrapDeviceId } : {}),
        ...(probe.loggedIn && probe.scope && probe.baseUrl ? { scope: probe.scope, baseUrl: probe.baseUrl } : {}),
      };
      if (pairingInFlight || !isConnectAttempt(attemptGen)) return null;
      let res;
      try {
        res = await nativeSendImpl(request, { interactive: false, timeoutMs: BOOTSTRAP_TIMEOUT_MS });
      } catch (error) {
        res = { code: error?.code, status: error?.status, error: error?.message };
      }
      if (!isConnectAttempt(attemptGen)) return null;
      if ((res?.code === "device_revoked" || Number(res?.status) === 410) && res?.overflow === true
          && bootstrapDeviceId && !config?.relayId && !config?.browserToken && !(Number(config?.authSeq) > 0)) {
        const localUnenrolled = await withFlowReleaseDeviceLock(async () =>
          String((await storage.get(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId)) || "").trim());
        if (!isConnectAttempt(attemptGen)) return null;
        if (localUnenrolled === bootstrapDeviceId) {
          if (pairingInFlight) return null;
          const freshRequest = {
            op: "relay.bootstrap",
            ...(probe.loggedIn && probe.scope && probe.baseUrl ? { scope: probe.scope, baseUrl: probe.baseUrl } : {}),
          };
          try {
            res = await nativeSendImpl(freshRequest, { interactive: false, timeoutMs: BOOTSTRAP_TIMEOUT_MS });
          } catch (error) {
            res = { code: error?.code, status: error?.status, error: error?.message };
          }
          if (!isConnectAttempt(attemptGen)) return null;
        }
      }
      if (res?.code === "device_revoked" || Number(res?.status) === 410) {
        lastBootstrapError = "";
        await stopRevoked({
          deviceId: bootstrapDeviceId,
          reason: "device_revoked",
          scope: "device",
          gatewayBase: flowConfig.baseUrl,
        }, { generation: attemptGen });
        return null;
      }
      if (pairingInFlight || !isConnectAttempt(attemptGen)) return null;
      if (!res || res.ok !== true || !res.browserToken || !isValidPort(res.port)) {
        lastBootstrapError = classifyBootstrapError(res);
        return null;
      }
      lastBootstrapError = "";

      // 避免并发 disconnect/pair 在 bootstrap 耗时期间被旧状态覆盖
      const latest = await loadRelayConfig(storage);
      if (pairingInFlight || !latest.enabled || !isConnectAttempt(attemptGen)) return null;
      if (latest.browserToken && latest.browserToken !== tokenBefore) {
        activeConfig = latest;
        return latest;
      }

      const sameRelay = Boolean(preserveExistingToken && tokenBefore && latest.relayId && latest.relayId === clampString(res.relayId, 128));
      if (preserveExistingToken && tokenBefore && !sameRelay) {
        return null;
      }

      await storage.remove(FLOW_RELEASE_STORAGE_KEYS.localUnenrolledDeviceId).catch(() => {});
      if (pairingInFlight || !isConnectAttempt(attemptGen)) return null;

      const patch = sameRelay
        ? { port: Number(res.port) }
        : {
            port: Number(res.port),
            relayId: clampString(res.relayId, 128),
            browserToken: clampString(res.browserToken, 512),
            authSeq: Number.isSafeInteger(Number(res.authSeq)) && Number(res.authSeq) >= 1 ? Number(res.authSeq) : 1,
          };
      const nextConfig = await saveRelayConfig(patch, storage, { isCurrent: () => !pairingInFlight && isConnectAttempt(attemptGen) });
      if (!nextConfig || pairingInFlight || !isConnectAttempt(attemptGen)) return null;
      if (typeof res.machineId === "string" && res.machineId.trim()) {
        memoryMachineId = res.machineId.trim();
      }
      activeConfig = nextConfig;
      if (!sameRelay && isValidDeviceId(res.deviceId)) {
        await syncDeviceIdToStorage(res.deviceId, attemptGen);
      }
      return nextConfig;
    })();
    const prev = activeBootstrapPromise;
    const settled = run.then(() => {}, () => {});
    const combined = prev ? Promise.all([prev, settled]).then(() => {}) : settled;
    activeBootstrapPromise = combined;
    void combined.finally(() => {
      if (activeBootstrapPromise === combined) {
        activeBootstrapPromise = null;
      }
    });
    return run;
  }

  function handleSocketClose(gen, code, reason) {
    if (gen !== socketGeneration) return;
    closeConnection(code, reason, "relay_disconnected", `本机中继断开 (${code}${reason ? `: ${reason}` : ""})`);
    const closeGen = socketGeneration;
    if (intentionallyStopped || revocation || !activeConfig.enabled) return;
    syncPollerAggregation();
    if (code === 1000 && reason === "reconnected") {
      void persistStatusSnapshot(closeGen);
      return;
    }
    if (lastError === "pair_required" && reason === "missing_credentials") {
      void clearKeepaliveAlarm();
      void persistStatusSnapshot(closeGen);
      return;
    }
    if (code === 1008 && reason === "auth_failed") {
      lastError = "auth_failed";
      void (async () => {
        const refreshed = await tryNativeBootstrap(activeConfig, closeGen);
        if (!isConnectAttempt(closeGen)) return;
        if (refreshed?.browserToken) {
          lastError = "";
          scheduleReconnect(500);
        } else {
          scheduleReconnect(AUTH_FAILED_BACKOFF_MS);
          await persistStatusSnapshot(closeGen);
        }
      })().catch(() => {});
      return;
    }
    lastError = reason || `ws_closed_${code}`;
    scheduleReconnect();
    void persistStatusSnapshot(closeGen);
  }

  function connect({ forceBootstrap = false, forceReconnect = false } = {}) {
    return connectInternal({
      forceBootstrap: Boolean(forceBootstrap),
      forceReconnect: Boolean(forceReconnect),
      fromPair: false,
    });
  }

  async function connectInternal({ forceBootstrap = false, forceReconnect = false, fromPair = false } = {}) {
    if (pendingRevocation) {
      await pendingRevocation.catch(() => {});
      return connectInternal({ forceBootstrap, forceReconnect, fromPair });
    }
    if (revocation || unregisterPromise || stopPromise) {
      return { ok: false, code: revocation ? "device_revoked" : "relay_stopped" };
    }
    if (pairingInFlight && !fromPair) {
      return { ok: false, code: "pairing_in_progress" };
    }
    if (forceReconnect || forceBootstrap) {
      closeConnection(1000, "force_reconnect", "relay_reconnecting", "正在重新连接本机中继");
      syncPollerAggregation();
    } else if (connecting) {
      return { ok: true, connecting: true };
    } else if (isCurrentSession(socketGeneration)) {
      return { ok: true, alreadyConnected: true };
    }

    intentionallyStopped = false;
    clearReconnectTimer();
    const attemptGen = ++socketGeneration;
    const signal = sessionAbort.signal;
    connecting = true;

    try {
      const [config, relayRevocation, sharedRevocation] = await Promise.all([
        loadRelayConfig(storage), readRelayRevocation(), readSharedRevocation(),
      ]);
      if (!isConnectAttempt(attemptGen)) return { ok: false, code: "cancelled" };
      activeConfig = config;
      if (!config.enabled || relayRevocation || sharedRevocation) {
        connecting = false;
        intentionallyStopped = true;
        revocation = relayRevocation;
        await clearKeepaliveAlarm();
        return { ok: false, code: relayRevocation || sharedRevocation ? "device_revoked" : "disabled" };
      }
      await ensureKeepaliveAlarm(attemptGen);
      if (!isConnectAttempt(attemptGen)) return { ok: false, code: "cancelled" };
      let current = config;

      // 1. 若缺少 browserToken 或显式要求重新 bootstrap，优先尝试常规 Chrome 免密 native bootstrap
      let step1Bootstrapped = false;
      if (forceBootstrap || !current.browserToken) {
        step1Bootstrapped = true;
        const bootstrapped = await tryNativeBootstrap(current, attemptGen);
        if (!isConnectAttempt(attemptGen) || (pairingInFlight && !fromPair)) {
          if (attemptGen === socketGeneration) connecting = false;
          return { ok: false, code: revocation ? "device_revoked" : "cancelled" };
        }
        if (bootstrapped?.browserToken) {
          current = bootstrapped;
        }
      }

      // 2. 端口探活（47821..47830）确认本机 Daemon 端口
      let targetPort = 0;
      const discovered = await discoverRelayPort({
        preferredPort: isValidPort(current.port) ? current.port : 0,
        expectedRelayId: current.relayId,
        ports,
        fetchImpl,
        signal,
      });
      if (!isConnectAttempt(attemptGen)) return { ok: false, code: "cancelled" };

      if (discovered) {
        // 未完成服务端 serverHmac 双向认证前，绝不将未验真的 /v1/health port/relayId 写入持久化 storage，
        // 避免伪造回环服务在握手前污染存储的 relayId/port 导致持久性 DoS 或绕过 relayId 固定校验。
        lastDaemonReachable = true;
        targetPort = discovered.port;
      } else if (!(step1Bootstrapped && TERMINAL_BOOTSTRAP_ERRORS.has(lastBootstrapError))) {
        // Daemon 未启动或宿主机重启后旧端口已死：尝试通过 Native Host 自动拉起 daemon
        // 若步骤 1 已尝试 bootstrap 并命中终态权限/Host 错误，避免重复调用造成双倍卡顿。
        const bootstrapped = await tryNativeBootstrap(current, attemptGen, {
          preserveExistingToken: Boolean(current.browserToken),
        });
        if (!isConnectAttempt(attemptGen) || (pairingInFlight && !fromPair)) {
          if (attemptGen === socketGeneration) connecting = false;
          return { ok: false, code: revocation ? "device_revoked" : "cancelled" };
        }
        if (bootstrapped && isValidPort(bootstrapped.port)) {
          current = bootstrapped;
          const rechecked = await discoverRelayPort({
            preferredPort: bootstrapped.port,
            expectedRelayId: bootstrapped.relayId,
            ports: [bootstrapped.port],
            fetchImpl,
            signal,
          });
          if (!isConnectAttempt(attemptGen)) return { ok: false, code: "cancelled" };
          if (rechecked) {
            lastDaemonReachable = true;
            targetPort = rechecked.port;
          }
        }
      }

      // 重读最新配置，防止探活期间并发 pair() 写入的新凭证被旧局部变量覆盖
      current = await loadRelayConfig(storage);
      if (!isConnectAttempt(attemptGen)) return { ok: false, code: "cancelled" };
      activeConfig = current;
      if (!current.enabled) {
        connecting = false;
        await clearKeepaliveAlarm();
        return { ok: false, code: "disabled" };
      }

      if (!isValidPort(targetPort)) {
        lastDaemonReachable = false;
        lastError = "daemon_unavailable";
        connecting = false;
        syncPollerAggregation({ forceNotifyFalse: true });
        scheduleReconnect();
        await persistStatusSnapshot(attemptGen);
        return { ok: false, code: "daemon_unavailable" };
      }

      if (!current.browserToken) {
        lastError = "pair_required";
        connecting = false;
        syncPollerAggregation({ forceNotifyFalse: true });
        await clearKeepaliveAlarm();
        await persistStatusSnapshot(attemptGen);
        return { ok: false, code: "pair_required" };
      }

      // 关闭旧连接
      if (socket) {
        abortActiveTasks();
        void persistActiveLeases();
        socket.close(1000, "reconnect");
        socket = null;
      }

      const gen = attemptGen;
      pendingTargetPort = targetPort;
      const wsUrl = `ws://127.0.0.1:${targetPort}/v1/ws`;
      const rawWs = await Promise.resolve(createSocketFn(wsUrl));
      if (!isConnectAttempt(gen)) {
        try {
          rawWs?.close?.(1000, "cancelled");
        } catch {}
        return { ok: false, code: "cancelled" };
      }

      const wrapped = wrapWebSocket(rawWs, {
        onOpen() {
          if (gen !== socketGeneration) return;
          connected = true;
        },
        onMessage(text) {
          void handleIncomingMessage(text, gen).catch(() => {});
        },
        onError() {
          if (gen !== socketGeneration) return;
          lastError = lastError || "ws_error";
        },
        onClose(code, reason) {
          if (gen !== socketGeneration) return;
          // Daemon 可能紧接撤销帧发送 close，保留握手上下文直到该消息验证完毕。
          if (pendingRevocation) {
            void pendingRevocation.catch(() => {}).then(() => handleSocketClose(gen, code, reason));
          } else {
            handleSocketClose(gen, code, reason);
          }
        },
      });
      socket = wrapped;
      armHandshakeTimer(gen, wrapped);

      return { ok: true, port: targetPort };
    } catch (error) {
      if (!isConnectAttempt(attemptGen)) return { ok: false, code: "cancelled" };
      clearHandshakeTimer();
      clearSessionAuthState();
      lastError = clampString(error?.message || "connect_failed", 200) || "connect_failed";
      connecting = false;
      connected = false;
      authenticated = false;
      syncPollerAggregation({ forceNotifyFalse: true });
      scheduleReconnect();
      await persistStatusSnapshot(attemptGen);
      return { ok: false, code: "connect_failed", error: lastError };
    }
  }

  function disconnect({
    keepEnabled = true,
    resetCredentials = false,
    reason = "client_disconnect",
    configPatch = null,
    rotateOnDirectSwitch = false,
  } = {}) {
    if (revocation) return stopPromise ?? buildStatusSnapshot();
    if (stopPromise) {
      return keepEnabled && !resetCredentials && !configPatch && !rotateOnDirectSwitch
        ? stopPromise
        : stopPromise.then(() => disconnect({ keepEnabled, resetCredentials, reason, configPatch, rotateOnDirectSwitch }));
    }
    const wasActive = Boolean(
      socket || connecting || connected || authenticated || reconnectTimer != null || pollerAggregating,
    );
    const wasPaired = Boolean(
      daemonStatus.paired
      || daemonStatus.relayId
      || sessionRelayId
      || sessionBrowserToken
      || activeConfig.relayId
      || activeConfig.browserToken,
    );
    const wasMemoryEnabled = activeConfig.enabled === true;
    intentionallyStopped = true;
    lastError = "";
    lastBootstrapError = "";
    lastDaemonReachable = false;
    closeConnection(1000, reason, "relay_stopped", "本机中继已关闭");
    const gen = socketGeneration;
    const run = (async () => {
      const prevConfig = (!keepEnabled || rotateOnDirectSwitch || resetCredentials || configPatch)
        ? await loadRelayConfig(storage)
        : activeConfig;
      const effectivePatch = configPatch || { enabled: false };
      const patchChangesConfig = !resetCredentials && (!keepEnabled || Boolean(configPatch))
        && Object.entries(effectivePatch).some(([key, value]) => prevConfig[key] !== value);
      const hadRelayPairing = Boolean(wasPaired || prevConfig.relayId || prevConfig.browserToken);
      const wasRelayEnabledOrActive = Boolean(wasActive || wasMemoryEnabled || prevConfig.enabled);
      const shouldRotate = Boolean(rotateOnDirectSwitch && !keepEnabled && hadRelayPairing && wasRelayEnabledOrActive);
      const alreadyIdleAndDisabled = !keepEnabled
        && !wasActive
        && !wasMemoryEnabled
        && !prevConfig.enabled
        && !resetCredentials
        && !patchChangesConfig
        && !shouldRotate;
      if (alreadyIdleAndDisabled) {
        if (gen === socketGeneration) activeConfig = prevConfig;
        await Promise.all([clearKeepaliveAlarm(), leaseWriteChain]);
        const savedStatus = await storage.get(RELAY_STATUS_STORAGE_KEY);
        if (savedStatus && savedStatus.enabled === false && savedStatus.state === "disabled") {
          return buildStatusSnapshot();
        }
        return persistStatusSnapshot(gen);
      }
      const credentials = resetCredentials
        ? clearRelayCredentials(storage, { keepEnabled })
        : (keepEnabled && !configPatch) || !patchChangesConfig
          ? Promise.resolve(prevConfig)
          : saveRelayConfig(effectivePatch, storage);
      const [config] = await Promise.all([credentials, clearKeepaliveAlarm(), leaseWriteChain]);
      if (shouldRotate && gen === socketGeneration && !revocation) {
        await rotateDeviceIdForDirect({ storage }).catch(() => {});
      }
      if (gen === socketGeneration) {
        activeConfig = config;
        syncPollerAggregation({ forceNotifyFalse: !keepEnabled && (wasRelayEnabledOrActive || patchChangesConfig) });
      }
      return persistStatusSnapshot(gen);
    })();
    stopPromise = run;
    void run.finally(() => {
      if (stopPromise === run) stopPromise = null;
    }).catch(() => {});
    return run;
  }

  function unregisterAndDisconnect({ clearVaultIfLast = true, deviceId: explicitDeviceId = "" } = {}) {
    if (unregisterPromise) return unregisterPromise;
    const request = isCurrentSession(socketGeneration)
      ? sendRequest({ type: RELAY_MESSAGE_TYPES.UNREGISTER_DEVICE, clearVaultIfLast }, UNREGISTER_TIMEOUT_MS)
      : null;
    const rememberedBrowserToken = sessionBrowserToken || activeConfig.browserToken;
    intentionallyStopped = true;
    clearPingTimer();
    clearReconnectTimer();
    clearHandshakeTimer();
    abortActiveTasks("device_unregistered");
    void persistActiveLeases();
    const keepaliveCleared = clearKeepaliveAlarm();
    const run = (async () => {
      let reply;
      try {
        if (request) {
          reply = await request;
        } else {
          const [flowConfig, sharedRevocation, relayConfig] = await Promise.all([
            readFlowConfig(), readSharedRevocation(), loadRelayConfig(storage),
          ]);
          const deviceId = clampString(explicitDeviceId, 128) || sharedRevocation?.revokedDeviceId || flowConfig.deviceId;
          if (isValidDeviceId(deviceId)) {
            const browserToken = relayConfig.browserToken || rememberedBrowserToken;
            const proof = browserToken ? await hmacSha256Hex(browserToken, `unregister:${deviceId}`) : "";
            reply = await nativeSendImpl({ op: "relay.unregister", deviceId, proof, clearVaultIfLast }, {
              interactive: false,
              timeoutMs: UNREGISTER_TIMEOUT_MS,
            });
          }
        }
      } catch {
        // Daemon cleanup is best effort. Local shutdown still runs after an error or timeout.
      }
      await keepaliveCleared;
      const status = await disconnect({ keepEnabled: false, resetCredentials: true, reason: "device_unregistered" });
      const body = rawObject(reply?.body);
      const httpStatus = Number(reply?.status) || 0;
      return {
        ...status,
        ok: true,
        daemonUnregistered: reply?.ok !== false && body.ok !== false && (!httpStatus || (httpStatus >= 200 && httpStatus < 300))
          && (body.unregistered ?? reply?.unregistered) === true,
        daemonPending: (body.pendingQueued ?? reply?.pendingQueued) === true,
        daemonRunning: request && reply ? true : typeof reply?.daemonRunning === "boolean" ? reply.daemonRunning : null,
      };
    })();
    unregisterPromise = run;
    void run.finally(() => { unregisterPromise = null; }).catch(() => {});
    return run;
  }

  function clearRevokedAndReconnect({ forceBootstrap = false } = {}) {
    if (reconnectPromise) return reconnectPromise;
    const run = (async () => {
      for (;;) {
        await unregisterPromise?.catch(() => {});
        await stopPromise;
        const gen = socketGeneration;
        const [sharedRevocation, localRevocation, config, flowConfig] = await Promise.all([
          readSharedRevocation(), readRelayRevocation(), loadRelayConfig(storage), readFlowConfig(),
        ]);
        if (gen !== socketGeneration || unregisterPromise || stopPromise) continue;
        // Flow Release clears its marker and installs the replacement device ID before calling Relay.
        if (sharedRevocation) return { ok: false, code: "device_revoked" };
        if (localRevocation) {
          if (localRevocation.deviceId && localRevocation.deviceId === flowConfig.deviceId) {
            await syncDeviceIdToStorage(createDeviceId(), gen, { allowStopped: true, localUnenrolled: true });
            if (gen !== socketGeneration || unregisterPromise || stopPromise) continue;
          }
          revocation = null;
          lastError = "";
          lastBootstrapError = "";
          lastDaemonReachable = false;
          await persistStatusSnapshot(gen);
          if (gen !== socketGeneration || unregisterPromise || stopPromise) continue;
        }
        intentionallyStopped = false;
        if (config.enabled) return connect({ forceBootstrap, forceReconnect: true });
        return { ...await buildStatusSnapshot(), ok: true };
      }
    })();
    reconnectPromise = run;
    void run.finally(() => { reconnectPromise = null; }).catch(() => {});
    return run;
  }

  async function pair({ code = "", ticket = "", port = 0 } = {}) {
    const cleanCode = clampString(code, 32);
    const cleanTicket = clampString(ticket, 128);
    if ((!cleanCode && !cleanTicket) || (cleanCode && cleanTicket)) {
      return { ok: false, code: "invalid_pair_input", error: "请提供 8 位配对码或批量票据（二选一）。" };
    }
    if (typeof fetchImpl !== "function") {
      return { ok: false, code: "fetch_unavailable", error: "当前环境不支持 fetch。" };
    }
    if (pairingInFlight) {
      return { ok: false, code: "pairing_in_progress", error: "正在配对本机中继，请稍候。" };
    }
    if (revocation || unregisterPromise || stopPromise) {
      return { ok: false, code: "device_revoked" };
    }
    pairingInFlight = true;
    clearReconnectTimer();
    const entryGen = socketGeneration;
    let revokedDuringCheck = false;
    try {
      // Wait for any already-started native bootstrap or queued socket revocation BEFORE
      // closing sockets / bumping socketGeneration so an in-flight 410 device_revoked
      // can still pass its generation guard and persist terminal revocation.
      while (activeBootstrapPromise || pendingRevocation) {
        if (activeBootstrapPromise) await activeBootstrapPromise.catch(() => {});
        if (pendingRevocation) await pendingRevocation.catch(() => {});
      }
      if (revocation) {
        revokedDuringCheck = true;
        return { ok: false, code: "device_revoked" };
      }
      if (socketGeneration !== entryGen || unregisterPromise || stopPromise) return { ok: false, code: "cancelled" };
      if (socket || connecting) {
        closeConnection(1000, "pairing", "relay_pairing", "正在配对本机中继");
        syncPollerAggregation();
      } else {
        socketGeneration += 1;
        sessionAbort.abort();
        sessionAbort = new AbortController();
      }
      const gen = socketGeneration;
      if (await readRelayRevocation() || await readSharedRevocation()) {
        revokedDuringCheck = true;
        return { ok: false, code: "device_revoked" };
      }
      if (gen !== socketGeneration || unregisterPromise || stopPromise) return { ok: false, code: "cancelled" };
      const signal = AbortSignal.any([sessionAbort.signal, AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS)]);

      let targetPort = isValidPort(port) ? Number(port) : 0;
      if (!targetPort) {
        const discovered = await discoverRelayPort({
          preferredPort: activeConfig.port,
          ports,
          fetchImpl,
          signal,
        });
        if (gen !== socketGeneration || unregisterPromise) return { ok: false, code: "cancelled" };
        if (!discovered) {
          lastDaemonReachable = false;
          return {
            ok: false,
            code: "daemon_unavailable",
            error: "未检测到本机中继服务（127.0.0.1:47821-47830），请先在主浏览器开启本机中继。",
          };
        }
        lastDaemonReachable = true;
        targetPort = discovered.port;
      }

      const existingDeviceId = await ensureLocalDeviceId(gen, { allowStopped: true });
      if (gen !== socketGeneration || unregisterPromise) return { ok: false, code: "cancelled" };
      const body = {
        ...(cleanCode ? { code: cleanCode } : { ticket: cleanTicket }),
        ...(isValidDeviceId(existingDeviceId) ? { deviceId: existingDeviceId } : {}),
      };

      let response;
      try {
        const init = {
          method: "POST",
          cache: "no-store",
          redirect: "error",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal,
        };
        response = await fetchImpl(`http://127.0.0.1:${targetPort}/v1/pair`, init);
      } catch (error) {
        return { ok: false, code: "network", error: error?.message || "无法连接本机中继配对接口。" };
      }

      const json = response.status === 410 ? null : await response.json().catch(() => null);
      if (gen !== socketGeneration || unregisterPromise) return { ok: false, code: "cancelled" };
      if (response.status === 410 || json?.code === "device_revoked") {
        revokedDuringCheck = true;
        await stopRevoked({ deviceId: existingDeviceId, reason: "device_revoked", scope: "device" });
        return { ok: false, status: response.status, code: "device_revoked", error: "device_revoked" };
      }
      if (!response.ok || !json || json.ok !== true || !json.browserToken || !isValidDeviceId(json.deviceId)) {
        const errCode = clampString(json?.code, 64) || `http_${response.status}`;
        const errMsg = errCode === "pair_locked"
          ? "配对码连续输错次数过多，已锁定 60 秒，请稍后重试。"
          : errCode === "invalid_pair_credential"
            ? "配对码无效、已过期或已被使用，请在主浏览器重新生成。"
            : clampString(json?.error, 200) || `配对失败（${errCode}）`;
        return { ok: false, status: response.status, code: errCode, error: errMsg };
      }

      if (typeof json.machineId === "string" && json.machineId.trim()) {
        memoryMachineId = json.machineId.trim();
      }
      const nextPort = isValidPort(json.port) ? Number(json.port) : targetPort;
      const nextAuthSeq = Number.isSafeInteger(Number(json.authSeq)) && Number(json.authSeq) >= 1
        ? Number(json.authSeq)
        : 1;
      const isCurrentPair = () => gen === socketGeneration && !unregisterPromise;
      explicitRelayOptIn = true;
      const savedConfig = await saveRelayConfig({
        enabled: true,
        port: nextPort,
        relayId: clampString(json.relayId, 128),
        browserToken: clampString(json.browserToken, 512),
        authSeq: nextAuthSeq,
      }, storage, { isCurrent: isCurrentPair });
      if (!savedConfig || !isCurrentPair()) return { ok: false, code: "cancelled" };
      await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
      activeConfig = savedConfig;
      await syncDeviceIdToStorage(json.deviceId, gen, { allowStopped: true });
      if (gen !== socketGeneration || unregisterPromise) return { ok: false, code: "cancelled" };
      lastError = "";
      lastBootstrapError = "";
      lastDaemonReachable = true;

      await connectInternal({ forceReconnect: true, fromPair: true });
      return {
        ok: true,
        port: nextPort,
        relayId: activeConfig.relayId,
        deviceId: json.deviceId,
        authSeq: nextAuthSeq,
        status: await buildStatusSnapshot(),
      };
    } finally {
      pairingInFlight = false;
      if (
        !revokedDuringCheck
        && activeConfig.enabled
        && !intentionallyStopped
        && !revocation
        && !connecting
        && !isActiveAndConnected()
        && reconnectTimer == null
        && !ALARM_RECONNECT_BLOCKERS.has(lastError)
      ) {
        scheduleReconnect();
      }
    }
  }

  async function requestPairCode({ extensionId = "" } = {}) {
    if (!isActiveAndConnected()) {
      return { ok: false, code: "relay_not_connected", error: "本机中继尚未连接。" };
    }
    try {
      const reply = await sendRequest({
        type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
        action: "pair-code",
        ...(extensionId ? { extensionId: clampString(extensionId, 64) } : {}),
      });
      if (reply?.type === RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE || reply?.ok === false) {
        const code = clampString(reply?.body?.code || reply?.code, 64) || "pair_code_failed";
        return {
          ok: false,
          code,
          error: code === "leader_required" ? "仅主认证浏览器可以生成配对码。" : `生成配对码失败（${code}）`,
        };
      }
      return {
        ok: true,
        code: clampString(reply?.code, 32),
        expiresAt: Number(reply?.expiresAt) || 0,
        ttlMs: Math.max(0, (Number(reply?.expiresAt) || 0) - now()),
      };
    } catch (error) {
      return { ok: false, code: error?.code || "pair_code_failed", error: error?.message || "生成配对码失败。" };
    }
  }

  async function requestBatchTicket({ extensionId = "", maxUses = 10 } = {}) {
    if (!isActiveAndConnected()) {
      return { ok: false, code: "relay_not_connected", error: "本机中继尚未连接。" };
    }
    try {
      const reply = await sendRequest({
        type: RELAY_MESSAGE_TYPES.STATUS_UPDATE,
        action: "batch-ticket",
        maxUses: Math.max(1, Math.min(10_000, Math.floor(Number(maxUses) || 10))),
        ...(extensionId ? { extensionId: clampString(extensionId, 64) } : {}),
      });
      if (reply?.type === RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE || reply?.ok === false) {
        const code = clampString(reply?.body?.code || reply?.code, 64) || "batch_ticket_failed";
        return {
          ok: false,
          code,
          error: code === "leader_required" ? "仅主认证浏览器可以生成批量接入票据。" : `生成票据失败（${code}）`,
        };
      }
      return {
        ok: true,
        ticket: clampString(reply?.ticket, 128),
        expiresAt: Number(reply?.expiresAt) || 0,
        maxUses: Number(reply?.maxUses) || 1,
      };
    } catch (error) {
      return { ok: false, code: error?.code || "batch_ticket_failed", error: error?.message || "生成批量票据失败。" };
    }
  }

  /**
   * 供零登录从节点 / 成员浏览器通过本机 Daemon 代理拉取 catalog / resolve / payload / keys
   * （下载后仍必须在本地执行完整的 Ed25519 验签）。
   */
  async function fetchUpstreamOperation(operation, body = {}) {
    if (!["catalog", "resolve", "payload", "keys"].includes(operation)) {
      return { status: 403, body: { ok: false, code: "upstream_operation_forbidden" } };
    }
    const reply = await sendRequest({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_FETCH,
      operation,
      body: rawObject(body),
    });
    const verifiedScope = normalizeScopeTuple(reply?.verifiedScope);
    return {
      status: Number(reply?.status) || 502,
      body: rawObject(reply?.body),
      ...(verifiedScope ? { verifiedScope } : {}),
    };
  }

  async function buildRevokedEnableResponse() {
    return {
      ...(await buildStatusSnapshot()),
      ok: false,
      code: "device_revoked",
      error: REVOKED_ENABLE_ERROR,
    };
  }

  async function setEnabled(enabled, options = {}) {
    if (!enabled) {
      const patch = { enabled: false };
      if (Object.hasOwn(options, "preferredLeader")) {
        patch.preferredLeader = Boolean(options.preferredLeader);
      }
      for (;;) {
        if (unregisterPromise) {
          await unregisterPromise.catch(() => {});
          continue;
        }
        if (revocation) {
          if (stopPromise) {
            await stopPromise.catch(() => {});
            if (!revocation) continue;
          }
          return buildStatusSnapshot();
        }
        if (stopPromise) {
          await stopPromise.catch(() => {});
          continue;
        }
        // Quick Connect may disable a relay that looked down on a stale snapshot.
        // If it connected before this call, keep the live session.
        if (options.ifDisconnected === true && isActiveAndConnected()) {
          return buildStatusSnapshot();
        }
        // Synchronously advance socketGeneration / mark intentionallyStopped before any
        // storage await so a pending pair() waiting on bootstrap cancels immediately, and
        // persist configPatch atomically before publishing the status snapshot.
        return disconnect({ keepEnabled: false, configPatch: patch, rotateOnDirectSwitch: true });
      }
    }
    explicitRelayOptIn = true;
    const gen = socketGeneration;
    const isCurrent = () => gen === socketGeneration && !unregisterPromise && !stopPromise;
    if (await readRelayRevocation() || await readSharedRevocation()) {
      return buildRevokedEnableResponse();
    }
    if (!isCurrent()) {
      return buildStatusSnapshot();
    }
    const patch = { enabled: true };
    if (Object.hasOwn(options, "preferredLeader")) {
      patch.preferredLeader = Boolean(options.preferredLeader);
    }
    const config = await saveRelayConfig(patch, storage, { isCurrent });
    if (!config || !isCurrent()) {
      if (await readRelayRevocation() || await readSharedRevocation()) {
        return buildRevokedEnableResponse();
      }
      return buildStatusSnapshot();
    }
    await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
    activeConfig = config;
    const conn = await connect();
    if (conn?.code === "device_revoked") {
      return buildRevokedEnableResponse();
    }
    return buildStatusSnapshot();
  }

  function migrateDefaultDirect({ bundledRelay = false } = {}) {
    if (defaultDirectMigrated) return Promise.resolve({ migrated: false, disabledRelay: false });
    if (defaultDirectMigrationPromise) return defaultDirectMigrationPromise;
    const run = (async () => {
      if (explicitRelayOptIn) {
        await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
        defaultDirectMigrated = true;
        return { migrated: false, disabledRelay: false };
      }
      const already = await storage.get(RELAY_DEFAULT_DIRECT_MIGRATION_KEY);
      if (already === true) {
        defaultDirectMigrated = true;
        return { migrated: false, disabledRelay: false };
      }
      if (explicitRelayOptIn) {
        await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
        defaultDirectMigrated = true;
        return { migrated: false, disabledRelay: false };
      }
      if (bundledRelay) {
        // Only initialize a clean profile. Never re-enable an opted-out or revoked device.
        if (await storage.get(RELAY_CONFIG_STORAGE_KEY) == null &&
            !await readRelayRevocation() && !await readSharedRevocation() && !explicitRelayOptIn) {
          await saveRelayConfig({ enabled: true }, storage);
        }
        await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
        defaultDirectMigrated = true;
        return { migrated: true, disabledRelay: false };
      }
      const config = await loadRelayConfig(storage);
      if (explicitRelayOptIn) {
        await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
        defaultDirectMigrated = true;
        return { migrated: false, disabledRelay: false };
      }
      if (config.enabled) {
        await setEnabled(false, { preferredLeader: false });
        await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
        defaultDirectMigrated = true;
        return { migrated: true, disabledRelay: true };
      }
      if (config.relayId || config.browserToken) {
        // 已经是直连模式：只清掉残留的中继凭据，不再主动换 deviceId。
        // 若服务端确实把该 deviceId 认作中继设备，task-poller 会在 401 relay_unauthorized 时自愈轮换一次。
        const [relayRev, sharedRev] = await Promise.all([readRelayRevocation(), readSharedRevocation()]);
        if (!relayRev && !sharedRev) {
          await clearRelayCredentials(storage, { keepEnabled: false }).catch(() => {});
        }
      }
      await storage.set(RELAY_DEFAULT_DIRECT_MIGRATION_KEY, true);
      defaultDirectMigrated = true;
      return { migrated: true, disabledRelay: false };
    })();
    defaultDirectMigrationPromise = run;
    void run.finally(() => {
      if (defaultDirectMigrationPromise === run) defaultDirectMigrationPromise = null;
    }).catch(() => {});
    return run;
  }

  async function kick() {
    if (!intentionallyStopped && !revocation && !pairingInFlight && !connecting && reconnectTimer == null
      && !ALARM_RECONNECT_BLOCKERS.has(lastError) && !isActiveAndConnected()) {
      await connect();
    }
    return buildStatusSnapshot();
  }

  async function onAlarm(alarm) {
    if (alarm?.name && alarm.name !== RELAY_KEEPALIVE_ALARM) return { skipped: true };
    if (pairingInFlight) return { skipped: true, reason: "pairing_in_progress" };
    const gen = socketGeneration;
    const [config, relayRevocation, sharedRevocation] = await Promise.all([
      loadRelayConfig(storage), readRelayRevocation(), readSharedRevocation(),
    ]);
    if (gen !== socketGeneration || pairingInFlight) {
      return { skipped: true, ...(pairingInFlight ? { reason: "pairing_in_progress" } : {}) };
    }
    if (relayRevocation || sharedRevocation || intentionallyStopped) {
      await clearKeepaliveAlarm();
      return { skipped: true, reason: relayRevocation || sharedRevocation ? "revoked" : "stopped" };
    }
    if (!config.enabled) {
      await clearKeepaliveAlarm();
      return { skipped: true, reason: "disabled" };
    }
    if (!isActiveAndConnected()) {
      if (pairingInFlight || connecting || reconnectTimer != null || ALARM_RECONNECT_BLOCKERS.has(lastError)) {
        return { skipped: true, reason: pairingInFlight ? "pairing_in_progress" : (lastError || "backoff") };
      }
      await connect();
      return { ok: true, action: "reconnect" };
    }
    sendJson({ type: RELAY_MESSAGE_TYPES.PING });
    const probe = await enqueueAuthReport(gen).catch(() => null);
    const previous = recovery.status;
    await recovery.check({
      baseUrl: probe?.checkedBase || probe?.baseUrl,
      probe,
      eligible: () => isCurrentSession(gen) && isActiveAndConnected() && !daemonStatus.paired
        && !pairingInFlight && !revocation && activeTasks.size === 0
        // The first failed report can precede the daemon's transition to waiting.
        && (daemonStatus.isAuthLeader || !isUpstreamAggregating()),
      retry: () => enqueueAuthReport(gen),
      publish: () => persistStatusSnapshot(gen),
    });
    if (previous !== recovery.status && isCurrentSession(gen)) await persistStatusSnapshot(gen);
    return { ok: true, action: "keepalive" };
  }

  async function onConfigChanged() {
    const gen = socketGeneration;
    const [config, relayRevocation, sharedRevocation] = await Promise.all([
      loadRelayConfig(storage), readRelayRevocation(), readSharedRevocation(),
    ]);
    if (gen !== socketGeneration || intentionallyStopped || relayRevocation || sharedRevocation) {
      return buildStatusSnapshot();
    }
    if (!config.enabled) {
      const wasRunning = Boolean(
        socket || connecting || connected || authenticated || reconnectTimer != null || pollerAggregating || activeConfig.enabled,
      );
      activeConfig = config;
      if (!wasRunning) {
        await clearKeepaliveAlarm();
        return buildStatusSnapshot();
      }
      return disconnect({ keepEnabled: false });
    }
    if (isActiveAndConnected()) {
      await enqueueAuthReport(gen).catch(() => {});
      return persistStatusSnapshot(gen);
    }
    if (pairingInFlight) return buildStatusSnapshot();
    await connect();
    return buildStatusSnapshot();
  }

  async function handleMessage(msg) {
    switch (msg?.type) {
      case "pl.relay.status":
        return buildStatusSnapshot();
      case "pl.relay.setEnabled":
        return setEnabled(msg.enabled === true, {
          ...(Object.hasOwn(msg, "preferredLeader") ? { preferredLeader: msg.preferredLeader === true } : {}),
          ifDisconnected: msg.ifDisconnected === true,
        });
      case "pl.relay.connect":
        return connect({
          forceBootstrap: msg.forceBootstrap === true,
          forceReconnect: msg.forceReconnect === true,
        });
      case "pl.relay.reconnect":
        return clearRevokedAndReconnect({ forceBootstrap: msg.forceBootstrap === true });
      case "pl.relay.unregister":
        return unregisterAndDisconnect({ clearVaultIfLast: msg.clearVaultIfLast !== false, deviceId: msg.deviceId || "" });
      case "pl.relay.disconnect":
        return disconnect({ keepEnabled: msg.keepEnabled !== false, resetCredentials: msg.reset === true });
      case "pl.relay.createPairCode":
        return requestPairCode({ extensionId: msg.extensionId });
      case "pl.relay.createBatchTicket":
        return requestBatchTicket({ extensionId: msg.extensionId, maxUses: msg.maxUses });
      case "pl.relay.pair":
        return pair({ code: msg.code, ticket: msg.ticket, port: msg.port });
      case "pl.relay.refreshAuth":
        await enqueueAuthReport(socketGeneration, { awaitAck: true }).catch(() => {});
        return buildStatusSnapshot();
      case "pl.relay.configChanged":
        return onConfigChanged();
      default:
        return { ok: false, error: "unsupported" };
    }
  }

  const api = {
    kick,
    migrateDefaultDirect,
    connect,
    disconnect,
    unregisterAndDisconnect,
    clearRevokedAndReconnect,
    onDeviceRevoked(info = {}) {
      if (sessionDeviceId && info.deviceId && info.deviceId !== sessionDeviceId) return buildStatusSnapshot();
      return stopRevoked(info, { notifyPoller: false });
    },
    pair,
    requestPairCode,
    requestBatchTicket,
    fetchUpstreamOperation,
    reportAuthAndDevice: (options) => enqueueAuthReport(socketGeneration, options),
    pushDeviceStatus,
    setEnabled,
    onAlarm,
    onConfigChanged,
    handleMessage,
    getStatus: buildStatusSnapshot,
    isActiveAndConnected,
    isAggregating: isUpstreamAggregating,
    getMachineId: () => memoryMachineId,
    attachFlowTasks(poller) {
      flowTasks = poller;
    },
    getBridgeExecutor: () => bridgeExecutor,
  };

  return api;
}

export function installRelayClient(deps = {}) {
  return createRelayClient(deps);
}
