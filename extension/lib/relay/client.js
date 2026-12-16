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
import { fetchGatewayIdentity } from "../flow-release/client.js";
import { FLOW_RELEASE_STORAGE_KEYS, industryHeaders } from "../flow-release/contract.js";
import {
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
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
const MAX_CANCELLED_TASK_CACHE = 512;
const HEX_SHA256_RE = /^[a-f0-9]{64}$/iu;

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
export async function probeRelayHealth(port, { fetchImpl = globalThis.fetch, timeoutMs = HEALTH_PROBE_TIMEOUT_MS } = {}) {
  if (!isValidPort(port) || typeof fetchImpl !== "function") return null;
  try {
    const init = {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
    };
    const signal = createTimeoutSignal(timeoutMs);
    if (signal) init.signal = signal;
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
    const hit = await probeRelayHealth(port, { fetchImpl, timeoutMs });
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
    Promise.resolve().then(emitOpen);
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
  const onStatusChange = typeof deps.onStatusChange === "function" ? deps.onStatusChange : null;

  // 运行态内存状态（machineId 仅存内存，绝不落盘到浏览器 storage）
  const memoryInstanceRef = { value: "" };
  let socket = null;
  let socketGeneration = 0;
  let connecting = false;
  let connected = false;
  let authenticated = false;
  let intentionallyStopped = false;
  let reconnectAttempt = 0;
  let pingTimer = null;
  let reconnectTimer = null;
  let handshakeTimer = null;
  let lastPongAt = 0;
  let lastError = "";
  let memoryMachineId = "";
  let activeConfig = { enabled: false, port: 0, relayId: "", browserToken: "", authSeq: 0, preferredLeader: false };
  let daemonStatus = defaultDaemonStatus();
  let lastReportedAuthState = null;
  let pendingHandshake = null;
  let pendingTargetPort = 0;
  let sessionBrowserToken = "";
  let sessionRelayId = "";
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
      if (gen !== socketGeneration || !authenticated) return null;
      return reportAuthAndDevice(opts);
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

  async function persistActiveLeases() {
    const entries = [...activeTasks.values()].map(({ task }) => ({
      taskId: task.taskId,
      flowId: task.flowId,
      leaseToken: task.leaseToken,
      capabilityKind: task.capabilityKind || "flow",
    }));
    if (!entries.length) {
      await storage.remove(RELAY_LEASES_STORAGE_KEY).catch(() => {});
      return;
    }
    await storage.set(RELAY_LEASES_STORAGE_KEY, entries).catch(() => {});
  }

  async function cancelAllActiveTasks() {
    for (const [taskId, entry] of activeTasks) {
      entry.cancelled = true;
      try {
        entry.controller.abort(new Error("identity_rebind"));
      } catch {}
      activeTasks.delete(taskId);
    }
    await storage.remove(RELAY_LEASES_STORAGE_KEY).catch(() => {});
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
      if (!socket || socket.readyState !== 1 || !authenticated) {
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

  async function ensureKeepaliveAlarm() {
    if (typeof alarms?.create !== "function") return;
    try {
      await alarms.create(RELAY_KEEPALIVE_ALARM, { periodInMinutes: RELAY_KEEPALIVE_PERIOD_MINUTES });
    } catch {
      try {
        await alarms.create(RELAY_KEEPALIVE_ALARM, { periodInMinutes: 1 });
      } catch {}
    }
  }

  async function clearKeepaliveAlarm() {
    if (typeof alarms?.clear !== "function") return;
    await alarms.clear(RELAY_KEEPALIVE_ALARM).catch(() => {});
  }

  function armPingTimer() {
    clearPingTimer();
    if (!socket || socket.readyState !== 1 || !authenticated) return;
    pingTimer = setTimer(() => {
      pingTimer = null;
      if (!socket || socket.readyState !== 1 || !authenticated) return;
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

  async function readFlowConfig() {
    if (typeof flowTasks?.readConfig === "function") {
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
    return {
      enabled: Boolean(saved.enabled && saved.baseUrl),
      baseUrl: normalizeProxyBaseUrl(saved.baseUrl),
      industryCode: saved.industryCode,
      deviceId: clampString(saved.deviceId || storedDeviceId, 80),
      deviceName: normalizeDeviceName(saved.deviceName || storedDeviceName),
      accountSlot: clampString(saved.accountSlot, FLOW_TASK_DEFAULTS.maxAccountSlotLen),
      taskPollingEnabled: saved.taskPollingEnabled !== false,
    };
  }

  async function ensureLocalDeviceId() {
    const flowConfig = await readFlowConfig();
    if (isValidDeviceId(flowConfig.deviceId)) return flowConfig.deviceId;
    const stored = clampString(await storage.get(FLOW_RELEASE_DEVICE_ID_KEY), 80);
    if (isValidDeviceId(stored)) return stored;
    const created = createDeviceId();
    await storage.set(FLOW_RELEASE_DEVICE_ID_KEY, created);
    return created;
  }

  async function syncDeviceIdToStorage(deviceId) {
    if (!isValidDeviceId(deviceId)) return;
    const savedFlow = rawObject(await storage.get(FLOW_RELEASE_STORAGE_KEYS.config));
    await storage.setMany({
      [FLOW_RELEASE_DEVICE_ID_KEY]: deviceId,
      [FLOW_RELEASE_STORAGE_KEYS.config]: {
        ...savedFlow,
        deviceId,
      },
    });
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

  async function configuredLocalBaseUrl() {
    const flowConfig = await readFlowConfig();
    return normalizeProxyBaseUrl(flowConfig.baseUrl);
  }

  async function effectiveBaseUrl() {
    return (await configuredLocalBaseUrl()) || normalizeProxyBaseUrl(daemonStatus.baseUrl);
  }

  // Gateway requests keep the browser's selected Tengo industry for routing
  // and audit. This header comes only from local configuration and is never
  // forwarded to loopback or accepted from a relay task.
  async function gatewayFetch() {
    const { industryCode } = await readFlowConfig();
    if (!industryCode) return fetchImpl;
    const headers = industryHeaders(industryCode);
    return (url, init) => fetchImpl(url, { ...init, headers: { ...init?.headers, ...headers } });
  }

  async function probeGatewayAuth(baseUrl) {
    const cleanBase = normalizeProxyBaseUrl(baseUrl);
    if (!cleanBase) return { loggedIn: false, baseUrl: "", scope: null };
    try {
      const identity = typeof deps.getIdentity === "function"
        ? await deps.getIdentity(cleanBase)
        : await fetchGatewayIdentity(cleanBase, await gatewayFetch());
      const scope = normalizeScopeTuple(identity);
      if (scope) return { loggedIn: true, baseUrl: cleanBase, scope };
      return { loggedIn: false, baseUrl: cleanBase, scope: null };
    } catch {
      return { loggedIn: false, baseUrl: cleanBase, scope: null };
    }
  }

  async function reportAuthAndDevice({ awaitAck = false } = {}) {
    if (!socket || socket.readyState !== 1 || !authenticated) return null;
    const [device, baseUrl] = await Promise.all([
      buildDeviceMetadata(),
      configuredLocalBaseUrl(),
    ]);
    const probe = await probeGatewayAuth(baseUrl);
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
    return lastReportedAuthState;
  }

  async function pushDeviceStatus() {
    if (!socket || socket.readyState !== 1 || !authenticated) return false;
    const device = await buildDeviceMetadata();
    return sendJson({ type: RELAY_MESSAGE_TYPES.STATUS_UPDATE, device });
  }

  function isActiveAndConnected() {
    return Boolean(
      activeConfig.enabled
      && connected
      && authenticated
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

  function computeState() {
    if (!activeConfig.enabled) return "disabled";
    if (daemonStatus.mode === "revoked") return "revoked";
    if (isActiveAndConnected()) return "connected";
    if (connecting) return "connecting";
    if (lastError === "auth_failed" || lastError === "pair_required") return "pair_required";
    if (reconnectTimer != null) return "reconnecting";
    return lastError ? "error" : "disconnected";
  }

  async function buildStatusSnapshot() {
    const [config, flowConfig] = await Promise.all([
      loadRelayConfig(storage),
      readFlowConfig(),
    ]);
    activeConfig = config;
    const online = isActiveAndConnected();
    // 注意：绝不把 machineId 或 browserToken 写入持久化状态快照
    return {
      enabled: config.enabled,
      connected: online,
      authenticated: Boolean(authenticated && online),
      state: computeState(),
      port: config.port,
      relayId: daemonStatus.relayId || config.relayId || "",
      mode: online ? daemonStatus.mode : "direct",
      relayMode: online ? daemonStatus.relayMode : "direct",
      isAuthLeader: online && daemonStatus.isAuthLeader === true,
      paired: online && daemonStatus.paired === true,
      role: computeRole(),
      browserCount: online ? (Number(daemonStatus.browserCount) || 1) : 0,
      deviceId: flowConfig.deviceId || "",
      deviceName: flowConfig.deviceName || "",
      accountSlot: flowConfig.accountSlot || "",
      browserVendor: detectBrowserVendor(nav?.userAgent || ""),
      scope: online ? daemonStatus.scope : null,
      baseUrl: (online ? daemonStatus.baseUrl : "") || flowConfig.baseUrl || "",
      preferredLeader: config.preferredLeader === true,
      hasBrowserToken: Boolean(config.browserToken),
      lastPongAt,
      lastError,
    };
  }

  async function persistStatusSnapshot() {
    const snap = await buildStatusSnapshot();
    await storage.set(RELAY_STATUS_STORAGE_KEY, snap).catch(() => {});
    try {
      onStatusChange?.(snap);
    } catch {}
    return snap;
  }

  function notifyPollerRelayState(relayAggregating) {
    if (typeof flowTasks?.onRelayStateChanged === "function") {
      Promise.resolve(flowTasks.onRelayStateChanged({
        connected: relayAggregating,
        aggregating: relayAggregating,
        mode: daemonStatus.mode,
      })).catch(() => {});
    }
  }

  function syncPollerAggregation({ forceNotifyFalse = false } = {}) {
    const next = isUpstreamAggregating();
    if (next === pollerAggregating && !(forceNotifyFalse && !next)) return;
    pollerAggregating = next;
    notifyPollerRelayState(next);
  }

  function clearSessionAuthState() {
    pendingHandshake = null;
    pendingTargetPort = 0;
    sessionBrowserToken = "";
    sessionRelayId = "";
    seenRebindNonces.clear();
  }

  async function failServerAuth(gen, reason = "server_auth_failed") {
    if (gen !== socketGeneration) return;
    const targetSocket = socket;
    socketGeneration += 1;
    clearPingTimer();
    clearReconnectTimer();
    clearHandshakeTimer();
    clearSessionAuthState();
    connecting = false;
    connected = false;
    authenticated = false;
    socket = null;
    daemonStatus = defaultDaemonStatus();
    recentCancelledTasks.clear();
    lastError = reason;
    rejectAllPending(reason, "本机中继服务端身份校验失败");
    if (targetSocket) {
      targetSocket.close(1008, reason);
    }
    await persistStatusSnapshot();
    syncPollerAggregation();
  }

  async function handleMintRelayToken(msg, gen) {
    if (!authenticated || gen !== socketGeneration) return;
    // 严格要求本浏览器为当前 AuthLeader 且仅允许代理本浏览器自身配置的网关地址（绝不盲信 daemon 注入的 baseUrl）
    const allowedBaseUrl = await configuredLocalBaseUrl();
    if (gen !== socketGeneration || !authenticated) return;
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
      fetchImpl: await gatewayFetch(),
      allowedBaseUrl,
      getIdentity: deps.getIdentity,
    });
    if (gen !== socketGeneration || !authenticated) return;
    if (res.ok) {
      sendJson({
        type: RELAY_MESSAGE_TYPES.AUTH_RELAY_TOKEN_GRANTED,
        requestId: msg.requestId,
        relayToken: res.relayToken,
        verifiedScope: res.verifiedScope,
        credential: res.credential,
      });
      return;
    }
    sendJson({
      type: RELAY_MESSAGE_TYPES.AUTH_RELAY_TOKEN_GRANTED,
      requestId: msg.requestId,
      ok: false,
      error: res.code || "mint_failed",
    });
    if (res.code === "auth_required" || res.code === "proxy_scope_mismatch" || res.code === "identity_unavailable") {
      await enqueueAuthReport(gen).catch(() => {});
    }
  }

  async function handleLeaderUpstreamFetch(msg, gen) {
    if (!authenticated || gen !== socketGeneration) return;
    const allowedBaseUrl = await configuredLocalBaseUrl();
    if (gen !== socketGeneration || !authenticated) return;
    const method = typeof msg?.method === "string" ? msg.method.trim().toUpperCase() : "";
    const path = typeof msg?.path === "string" ? msg.path : "";
    // 连接级登录证明：在成为 AuthLeader 前允许已完成双向 HMAC 握手的连接响应 GET /api/identity，
    // 且仍严格限制为本浏览器自身配置的 baseUrl 与声明的候选 scope。
    const isIdentityProofRequest = method === "GET"
      && path === "/api/identity"
      && Boolean(normalizeScopeTuple(msg?.scope));
    if ((!daemonStatus.isAuthLeader && !isIdentityProofRequest) || !allowedBaseUrl) {
      const code = (daemonStatus.isAuthLeader || isIdentityProofRequest) ? "base_url_not_allowed" : "leader_required";
      sendJson({
        type: RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE,
        requestId: msg.requestId,
        status: 403,
        verifiedScope: null,
        body: { ok: false, code },
      });
      return;
    }
    const res = await executeLeaderProxyFetch(msg, {
      fetchImpl: await gatewayFetch(),
      allowedBaseUrl,
      getIdentity: deps.getIdentity,
    });
    if (gen !== socketGeneration || !authenticated) return;
    sendJson({
      type: RELAY_MESSAGE_TYPES.UPSTREAM_RESPONSE,
      requestId: msg.requestId,
      status: res.status,
      verifiedScope: res.verifiedScope,
      body: res.body,
      ...(res.retryAfter ? { retryAfter: res.retryAfter } : {}),
    });
    if (res.code === "auth_required" || res.code === "proxy_scope_mismatch" || res.code === "identity_unavailable") {
      await enqueueAuthReport(gen).catch(() => {});
    }
  }

  function abortActiveTasks(targetGen = null) {
    for (const entry of activeTasks.values()) {
      if (targetGen == null || entry.generation === targetGen) {
        entry.cancelled = true;
        try {
          entry.controller.abort();
        } catch {}
      }
    }
  }

  async function handleTaskDispatch(msg, dispatchGeneration = socketGeneration) {
    if (!authenticated || dispatchGeneration !== socketGeneration) return;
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
    const entry = { task, controller, cancelled: false, generation: dispatchGeneration };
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
      }
      await persistActiveLeases();
    }

    if (!executed || entry.cancelled || controller.signal.aborted) return;
    if (socketGeneration !== dispatchGeneration) return;
    if (!socket || socket.readyState !== 1 || !authenticated) return;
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
    }
    if (typeof msg?.machineId === "string" && msg.machineId.trim()) {
      memoryMachineId = msg.machineId.trim();
    }
    if (typeof flowTasks?.onIdentityRebound === "function") {
      await Promise.resolve(flowTasks.onIdentityRebound(result)).catch(() => {});
    }
    // 若为会话内云端冲突重绑（无后续 welcome），立即把更新后的 deviceName / profileMarker 同步给 Daemon
    if (authenticated && socket?.readyState === 1) {
      await pushDeviceStatus().catch(() => {});
    }
    await persistStatusSnapshot();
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

    switch (msg.type) {
      case RELAY_MESSAGE_TYPES.AUTH_CHALLENGE: {
        await enqueueLifecycle(gen, async () => {
          if (authenticated || pendingHandshake) return;
          const nonce = clampString(msg.nonce, 256);
          if (!nonce) {
            lastError = "invalid_challenge";
            socket?.close(1008, "invalid_challenge");
            return;
          }
          const [config, deviceId, instanceId] = await Promise.all([
            loadRelayConfig(storage),
            ensureLocalDeviceId(),
            ensureRelayInstanceId(sessionStorage, memoryInstanceRef),
          ]);
          if (gen !== socketGeneration || authenticated || pendingHandshake) return;
          activeConfig = config;
          if (!config.browserToken || !isValidDeviceId(deviceId)) {
            lastError = "pair_required";
            socket?.close(1000, "missing_credentials");
            return;
          }
          const clientNonce = generateClientNonce();
          const hmac = await hmacSha256Hex(config.browserToken, nonce);
          if (gen !== socketGeneration || authenticated || pendingHandshake) return;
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
          if (authenticated) return;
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
          activeConfig = await saveRelayConfig({
            ...(isValidPort(verifiedPort) ? { port: verifiedPort } : {}),
            authSeq: ackSeq,
            relayId: msgRelayId,
          }, storage);
          await syncDeviceIdToStorage(msg.deviceId);
          if (gen !== socketGeneration || !socket || socket.readyState !== 1) return;

          // 先将新 authSeq 持久化到 storage，确认仍为同一连接后再发送 auth.ack
          if (!sendJson({ type: RELAY_MESSAGE_TYPES.AUTH_ACK, authSeq: ackSeq })) return;

          pendingHandshake = null;
          sessionBrowserToken = activeConfig.browserToken || finalToken;
          sessionRelayId = msgRelayId;
          clearHandshakeTimer();
          authenticated = true;
          connected = true;
          connecting = false;
          reconnectAttempt = 0;
          lastError = "";
          if (daemonStatus.mode === "direct") {
            daemonStatus = {
              ...daemonStatus,
              relayId: msgRelayId,
              mode: "waiting",
              relayMode: "loopback",
            };
          }
          armPingTimer();
          await ensureKeepaliveAlarm();
          if (gen !== socketGeneration || !socket || socket.readyState !== 1) return;
          await persistStatusSnapshot();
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
        await enqueueLifecycle(gen, async () => {
          if (!authenticated) return;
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
          if (msg.requestId) settlePending(msg.requestId, msg);
          await persistStatusSnapshot();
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
    if (intentionallyStopped || !activeConfig.enabled) return;
    const delay = delayMsOverride != null
      ? delayMsOverride
      : computeReconnectDelay(reconnectAttempt, { random });
    reconnectAttempt += 1;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      connect().catch(() => {});
    }, delay);
  }

  async function tryNativeBootstrap(config, { preserveExistingToken = false } = {}) {
    if (typeof nativeSendImpl !== "function") return null;
    const tokenBefore = config?.browserToken || "";
    const [deviceId, flowConfig] = await Promise.all([
      ensureLocalDeviceId(),
      readFlowConfig(),
    ]);
    const probe = await probeGatewayAuth(flowConfig.baseUrl);
    const request = {
      op: "relay.bootstrap",
      ...(isValidDeviceId(deviceId) ? { deviceId } : {}),
      ...(probe.loggedIn && probe.scope && probe.baseUrl ? { scope: probe.scope, baseUrl: probe.baseUrl } : {}),
    };
    let res;
    try {
      res = await nativeSendImpl(request, { interactive: false, timeoutMs: BOOTSTRAP_TIMEOUT_MS });
    } catch {
      return null;
    }
    if (!res || res.ok !== true || !res.browserToken || !isValidPort(res.port)) return null;
    if (intentionallyStopped) return null;

    // 避免并发 disconnect/pair 在 bootstrap 耗时期间被旧状态覆盖
    const latest = await loadRelayConfig(storage);
    if (!latest.enabled) return null;
    if (latest.browserToken && latest.browserToken !== tokenBefore) {
      activeConfig = latest;
      return latest;
    }
    if (typeof res.machineId === "string" && res.machineId.trim()) {
      memoryMachineId = res.machineId.trim();
    }

    const sameRelay = Boolean(preserveExistingToken && tokenBefore && latest.relayId && latest.relayId === clampString(res.relayId, 128));
    const patch = sameRelay
      ? { port: Number(res.port) }
      : {
          port: Number(res.port),
          relayId: clampString(res.relayId, 128),
          browserToken: clampString(res.browserToken, 512),
          authSeq: Number.isSafeInteger(Number(res.authSeq)) && Number(res.authSeq) >= 1 ? Number(res.authSeq) : 1,
        };
    const nextConfig = await saveRelayConfig(patch, storage);
    activeConfig = nextConfig;
    if (!sameRelay && isValidDeviceId(res.deviceId)) {
      await syncDeviceIdToStorage(res.deviceId);
    }
    return nextConfig;
  }

  async function connect({ forceBootstrap = false, forceReconnect = false } = {}) {
    if (forceReconnect || forceBootstrap) {
      clearPingTimer();
      clearReconnectTimer();
      clearHandshakeTimer();
      clearSessionAuthState();
      recentCancelledTasks.clear();
      abortActiveTasks();
      rejectAllPending("relay_reconnecting", "正在重新连接本机中继");
      socketGeneration += 1;
      const oldSocket = socket;
      socket = null;
      connecting = false;
      connected = false;
      authenticated = false;
      daemonStatus = defaultDaemonStatus();
      syncPollerAggregation();
      if (oldSocket) oldSocket.close(1000, "force_reconnect");
    } else if (connecting) {
      return { ok: true, connecting: true };
    }

    const config = await loadRelayConfig(storage);
    activeConfig = config;
    if (!config.enabled) {
      await disconnect({ keepEnabled: false });
      return { ok: false, code: "disabled" };
    }
    if (!forceReconnect && !forceBootstrap && socket && socket.readyState === 1 && authenticated) {
      return { ok: true, alreadyConnected: true };
    }

    intentionallyStopped = false;
    clearReconnectTimer();
    const attemptGen = ++socketGeneration;
    connecting = true;
    await ensureKeepaliveAlarm();

    try {
      let current = config;

      // 1. 若缺少 browserToken 或显式要求重新 bootstrap，优先尝试常规 Chrome 免密 native bootstrap
      if (forceBootstrap || !current.browserToken) {
        const bootstrapped = await tryNativeBootstrap(current);
        if (attemptGen !== socketGeneration || intentionallyStopped) return { ok: false, code: "cancelled" };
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
      });
      if (attemptGen !== socketGeneration || intentionallyStopped) return { ok: false, code: "cancelled" };

      if (discovered) {
        // 未完成服务端 serverHmac 双向认证前，绝不将未验真的 /v1/health port/relayId 写入持久化 storage，
        // 避免伪造回环服务在握手前污染存储的 relayId/port 导致持久性 DoS 或绕过 relayId 固定校验。
        targetPort = discovered.port;
      } else {
        // Daemon 未启动或宿主机重启后旧端口已死：尝试通过 Native Host 自动拉起 daemon
        const bootstrapped = await tryNativeBootstrap(current, { preserveExistingToken: Boolean(current.browserToken) });
        if (attemptGen !== socketGeneration || intentionallyStopped) return { ok: false, code: "cancelled" };
        if (bootstrapped && isValidPort(bootstrapped.port)) {
          current = bootstrapped;
          const rechecked = await discoverRelayPort({
            preferredPort: bootstrapped.port,
            expectedRelayId: bootstrapped.relayId,
            ports: [bootstrapped.port],
            fetchImpl,
          });
          if (attemptGen !== socketGeneration || intentionallyStopped) return { ok: false, code: "cancelled" };
          if (rechecked) targetPort = rechecked.port;
        }
      }

      // 重读最新配置，防止探活期间并发 pair() 写入的新凭证被旧局部变量覆盖
      current = await loadRelayConfig(storage);
      activeConfig = current;
      if (!current.enabled || attemptGen !== socketGeneration || intentionallyStopped) {
        connecting = false;
        return { ok: false, code: current.enabled ? "cancelled" : "disabled" };
      }

      if (!isValidPort(targetPort)) {
        lastError = "daemon_unavailable";
        connecting = false;
        await persistStatusSnapshot();
        syncPollerAggregation({ forceNotifyFalse: true });
        scheduleReconnect();
        return { ok: false, code: "daemon_unavailable" };
      }

      if (!current.browserToken) {
        lastError = "pair_required";
        connecting = false;
        await persistStatusSnapshot();
        syncPollerAggregation({ forceNotifyFalse: true });
        return { ok: false, code: "pair_required" };
      }

      // 关闭旧连接
      if (socket) {
        abortActiveTasks();
        socket.close(1000, "reconnect");
        socket = null;
      }

      const gen = attemptGen;
      pendingTargetPort = targetPort;
      const wsUrl = `ws://127.0.0.1:${targetPort}/v1/ws`;
      const rawWs = await Promise.resolve(createSocketFn(wsUrl));
      if (gen !== socketGeneration || intentionallyStopped) {
        try {
          rawWs?.close?.(1000, "cancelled");
        } catch {}
        connecting = false;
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
          // 递增 generation 立即作废该连接上尚未落完盘的 WELCOME/STATUS_UPDATE 回调
          const closeGen = ++socketGeneration;
          clearPingTimer();
          clearHandshakeTimer();
          clearSessionAuthState();
          connected = false;
          authenticated = false;
          connecting = false;
          socket = null;
          daemonStatus = defaultDaemonStatus();
          recentCancelledTasks.clear();
          abortActiveTasks(gen);
          rejectAllPending("relay_disconnected", `本机中继断开 (${code}${reason ? `: ${reason}` : ""})`);

          syncPollerAggregation();

          if (intentionallyStopped || !activeConfig.enabled) {
            void persistStatusSnapshot();
            return;
          }

          if (code === 1000 && reason === "reconnected") {
            void persistStatusSnapshot();
            return;
          }

          if (code === 1008 && reason === "auth_failed") {
            lastError = "auth_failed";
            void (async () => {
              // 若本机安装了 Native Host，凭证失效时自动尝试重新 bootstrap；否则进入等待配对态
              const refreshed = await tryNativeBootstrap(activeConfig);
              if (intentionallyStopped || closeGen !== socketGeneration) return;
              if (refreshed?.browserToken) {
                lastError = "";
                scheduleReconnect(500);
              } else {
                await persistStatusSnapshot();
                scheduleReconnect(AUTH_FAILED_BACKOFF_MS);
              }
            })();
            return;
          }

          lastError = reason || `ws_closed_${code}`;
          void persistStatusSnapshot();
          scheduleReconnect();
        },
      });
      socket = wrapped;
      armHandshakeTimer(gen, wrapped);

      return { ok: true, port: targetPort };
    } catch (error) {
      if (attemptGen !== socketGeneration) return { ok: false, code: "cancelled" };
      clearHandshakeTimer();
      clearSessionAuthState();
      lastError = clampString(error?.message || "connect_failed", 200) || "connect_failed";
      connecting = false;
      connected = false;
      authenticated = false;
      await persistStatusSnapshot();
      syncPollerAggregation({ forceNotifyFalse: true });
      scheduleReconnect();
      return { ok: false, code: "connect_failed", error: lastError };
    }
  }

  async function disconnect({ keepEnabled = true, resetCredentials = false } = {}) {
    intentionallyStopped = true;
    clearPingTimer();
    clearReconnectTimer();
    clearHandshakeTimer();
    clearSessionAuthState();
    recentCancelledTasks.clear();
    abortActiveTasks();
    rejectAllPending("relay_stopped", "本机中继已关闭");
    socketGeneration += 1;
    const prev = socket;
    socket = null;
    connecting = false;
    connected = false;
    authenticated = false;
    daemonStatus = defaultDaemonStatus();
    if (prev) prev.close(1000, "client_disconnect");
    if (resetCredentials) {
      activeConfig = await clearRelayCredentials(storage, { keepEnabled });
    } else if (!keepEnabled) {
      activeConfig = await saveRelayConfig({ enabled: false }, storage);
      await clearKeepaliveAlarm();
    }
    syncPollerAggregation({ forceNotifyFalse: !keepEnabled });
    return persistStatusSnapshot();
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

    let targetPort = isValidPort(port) ? Number(port) : 0;
    if (!targetPort) {
      const discovered = await discoverRelayPort({
        preferredPort: activeConfig.port,
        ports,
        fetchImpl,
      });
      if (!discovered) {
        return {
          ok: false,
          code: "daemon_unavailable",
          error: "未检测到本机中继服务（127.0.0.1:47821-47830），请先在主浏览器开启本机中继。",
        };
      }
      targetPort = discovered.port;
    }

    const existingDeviceId = await ensureLocalDeviceId();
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
      };
      const signal = createTimeoutSignal(PAIR_REQUEST_TIMEOUT_MS);
      if (signal) init.signal = signal;
      response = await fetchImpl(`http://127.0.0.1:${targetPort}/v1/pair`, init);
    } catch (error) {
      return { ok: false, code: "network", error: error?.message || "无法连接本机中继配对接口。" };
    }

    const json = await response.json().catch(() => null);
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
    activeConfig = await saveRelayConfig({
      enabled: true,
      port: nextPort,
      relayId: clampString(json.relayId, 128),
      browserToken: clampString(json.browserToken, 512),
      authSeq: nextAuthSeq,
    }, storage);
    await syncDeviceIdToStorage(json.deviceId);
    lastError = "";

    await connect({ forceReconnect: true });
    return {
      ok: true,
      port: nextPort,
      relayId: activeConfig.relayId,
      deviceId: json.deviceId,
      authSeq: nextAuthSeq,
      status: await buildStatusSnapshot(),
    };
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
   * 供零登录从节点 / 成员浏览器通过本机 Daemon 代理拉取 resolve / payload / keys
   * （下载后仍必须在本地执行完整的 Ed25519 验签）。
   */
  async function fetchUpstreamOperation(operation, body = {}) {
    if (!["resolve", "payload", "keys"].includes(operation)) {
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

  async function setEnabled(enabled, options = {}) {
    const patch = { enabled: Boolean(enabled) };
    if (Object.hasOwn(options, "preferredLeader")) {
      patch.preferredLeader = Boolean(options.preferredLeader);
    }
    activeConfig = await saveRelayConfig(patch, storage);
    if (activeConfig.enabled) {
      await connect();
    } else {
      await disconnect({ keepEnabled: false });
    }
    return buildStatusSnapshot();
  }

  async function kick() {
    const config = await loadRelayConfig(storage);
    activeConfig = config;
    if (!config.enabled) {
      await clearKeepaliveAlarm();
      return buildStatusSnapshot();
    }
    await ensureKeepaliveAlarm();
    if (!isActiveAndConnected() && !connecting) {
      await connect();
    }
    return buildStatusSnapshot();
  }

  async function onAlarm(alarm) {
    if (alarm?.name && alarm.name !== RELAY_KEEPALIVE_ALARM) return { skipped: true };
    const config = await loadRelayConfig(storage);
    activeConfig = config;
    if (!config.enabled) {
      await clearKeepaliveAlarm();
      return { skipped: true, reason: "disabled" };
    }
    if (!isActiveAndConnected()) {
      if (!connecting) await connect();
      return { ok: true, action: "reconnect" };
    }
    sendJson({ type: RELAY_MESSAGE_TYPES.PING });
    await reportAuthAndDevice().catch(() => {});
    return { ok: true, action: "keepalive" };
  }

  async function onConfigChanged() {
    const config = await loadRelayConfig(storage);
    activeConfig = config;
    if (!config.enabled) {
      return disconnect({ keepEnabled: false });
    }
    if (isActiveAndConnected()) {
      await reportAuthAndDevice().catch(() => {});
      return persistStatusSnapshot();
    }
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
        });
      case "pl.relay.connect":
        return connect({ forceBootstrap: msg.forceBootstrap === true });
      case "pl.relay.reconnect":
        return connect({ forceBootstrap: msg.forceBootstrap === true, forceReconnect: true });
      case "pl.relay.disconnect":
        return disconnect({ keepEnabled: msg.keepEnabled !== false, resetCredentials: msg.reset === true });
      case "pl.relay.createPairCode":
        return requestPairCode({ extensionId: msg.extensionId });
      case "pl.relay.createBatchTicket":
        return requestBatchTicket({ extensionId: msg.extensionId, maxUses: msg.maxUses });
      case "pl.relay.pair":
        return pair({ code: msg.code, ticket: msg.ticket, port: msg.port });
      case "pl.relay.refreshAuth":
        await reportAuthAndDevice();
        return buildStatusSnapshot();
      case "pl.relay.configChanged":
        return onConfigChanged();
      default:
        return { ok: false, error: "unsupported" };
    }
  }

  const api = {
    kick,
    connect,
    disconnect,
    pair,
    requestPairCode,
    requestBatchTicket,
    fetchUpstreamOperation,
    reportAuthAndDevice,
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
