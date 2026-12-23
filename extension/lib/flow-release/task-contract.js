/**
 * PageLens 扩展端远程 Bot 定时任务轮询、多浏览器/指纹浏览器识别与采集上报契约。
 * 与 ai-agent-node/src/node/src/pagelens-flow/browser-task-types.ts 逐字段对齐。
 */

export const WEB_COLLECTOR_FLOW_ID = "web-page-collector";

export const FLOW_TASK_POLL_ALARM = "pagelens.flowTaskPoller.v1";

export const FLOW_TASK_STORAGE_KEYS = Object.freeze({
  status: "pagelens.flowTaskPoller.status.v1",
  instanceId: "pagelens.flowTaskPoller.instanceId.v1",
  lastInstanceId: "pagelens.flowTaskPoller.lastInstanceId.v1",
  deviceName: "pagelens.flowRelease.deviceName.v1",
  taskPollingEnabled: "pagelens.flowRelease.taskPollingEnabled.v1",
  pendingReplacedDeviceId: "pagelens.flowRelease.pendingReplacedDeviceId.v1",
});

/**
 * 直连模式因 401 relay_unauthorized 自愈换新 deviceId 时，记录被替换的旧 id；
 * 下一次 poll 以 `replacedDeviceId` 显式告知服务端合并旧设备行，首个 2xx 非冲突响应后清除。
 * 克隆体自愈（deviceIdConflict）绝不写入此键，避免把两台真实浏览器错误合并。
 */
export const PENDING_REPLACED_DEVICE_ID_KEY = FLOW_TASK_STORAGE_KEYS.pendingReplacedDeviceId;

export const FLOW_TASK_ROUTES = Object.freeze({
  poll: "/api/pagelens/flows/tasks/poll",
  heartbeat: (taskId) => `/api/pagelens/flows/tasks/${encodeURIComponent(String(taskId || ""))}/heartbeat`,
  report: (taskId) => `/api/pagelens/flows/tasks/${encodeURIComponent(String(taskId || ""))}/report`,
  devices: "/api/pagelens/flows/devices",
  deleteDevice: (deviceId) => `/api/pagelens/devices/${encodeURIComponent(String(deviceId || ""))}`,
});

export const FLOW_RELEASE_MESSAGES = Object.freeze({
  REMOVE_DEVICE: "pl.flowTasks.removeDevice",
  RECONNECT_DEVICE: "pl.flowTasks.reconnectDevice",
  DEVICE_REVOKED: "pl.flowTasks.deviceRevoked",
  // 侧边栏打开/可见时请求 SW 在直连轮询退化（退避/待授权/过期）时自动重连；SW 侧强制 429/撤销/停用/冷却守卫。
  WAKE_IF_DEGRADED: "pl.flowTasks.wakeIfDegraded",
});

export const RELAY_ROUTES = Object.freeze({
  list: "/api/pagelens/relays",
  issue: "/api/pagelens/relays/issue",
  poll: "/api/pagelens/relays/poll",
  stream: "/api/pagelens/relays/stream",
  revoke: (relayId) => `/api/pagelens/relays/${encodeURIComponent(String(relayId || ""))}/revoke`,
  status: (deviceId) => `/api/pagelens/relays/devices/${encodeURIComponent(String(deviceId || ""))}/status`,
  cancel: (taskId) => `/api/pagelens/flows/tasks/${encodeURIComponent(String(taskId || ""))}/cancel`,
  heartbeat: (taskId) => `/api/pagelens/relays/tasks/${encodeURIComponent(String(taskId || ""))}/heartbeat`,
  report: (taskId) => `/api/pagelens/relays/tasks/${encodeURIComponent(String(taskId || ""))}/report`,
  resolve: "/api/pagelens/relays/flows/resolve",
  payload: "/api/pagelens/relays/flows/payload",
  keys: "/api/pagelens/relays/flows/keys",
});

export const FLOW_TASK_DEFAULTS = Object.freeze({
  activePollMs: 3_000,
  idlePollMs: 8_000,
  minPollMs: 2_000,
  maxPollMs: 600_000,
  taskHeartbeatMs: 25_000,
  // 登录/授权失效后的被动重试间隔：30s 内自愈，不再静默卡 5 分钟（429 仍严格遵守 Retry-After）。
  authBackoffMs: 30_000,
  jitterRatio: 0.15,
  maxResultBytes: 256 * 1024,
  maxErrorCodeLen: 64,
  maxDeviceNameLen: 80,
  maxAccountSlotLen: 80,
});

export const WEB_COLLECTOR_MODES = Object.freeze(["text", "links", "table", "selectors"]);

export const WEB_COLLECTOR_LIMITS = Object.freeze({
  defaultWaitMs: 1500,
  maxWaitMs: 15_000,
  defaultMaxChars: 20_000,
  maxCharsCap: 100_000,
  maxLinks: 200,
  maxTableRows: 200,
  maxSelectors: 32,
});

const FINGERPRINT_VENDORS = Object.freeze([
  [/adspower|sunbrowser/i, "adspower"],
  [/bitbrowser/i, "bitbrowser"],
  [/hubstudio/i, "hubstudio"],
  [/morelogin/i, "morelogin"],
  [/roxybrowser/i, "roxybrowser"],
  [/dolphin[_\s-]?anty/i, "dolphin-anty"],
  [/gologin|orbita/i, "gologin"],
  [/ixbrowser/i, "ixbrowser"],
  [/\bzi[\s_-]?niao\b/i, "ziniao"],
  [/\bsuper[\s_-]?browser\b/i, "superbrowser"],
  [/\bbrave\b/i, "brave"],
  [/\barc\b/i, "arc"],
  [/\bvivaldi\b/i, "vivaldi"],
  [/\bopera\b|\bopr\//i, "opera"],
  [/edg\//i, "edge"],
  [/chrome\//i, "chrome"],
  [/chromium\//i, "chromium"],
]);

/**
 * 识别当前浏览器类型（含常见指纹浏览器内核标识），用于多浏览器设备管理展示。
 */
export function detectBrowserVendor(userAgent = globalThis.navigator?.userAgent || "") {
  const ua = String(userAgent || "");
  for (const [pattern, vendor] of FINGERPRINT_VENDORS) {
    if (pattern.test(ua)) return vendor;
  }
  return "chromium";
}

export function detectBrowserProfileHint(nav = globalThis.navigator, { deviceName, profileMarker } = {}) {
  const ua = String(nav?.userAgent || "");
  const platform = String(nav?.userAgentData?.platform || nav?.platform || "").trim();
  const os = platform
    || (/Mac OS X/i.test(ua) ? "macOS" : /Windows/i.test(ua) ? "Windows" : /Linux/i.test(ua) ? "Linux" : "Unknown");
  const chromeMatch = /Chrom(?:e|ium)\/(\d+)/i.exec(ua);
  const vendor = detectBrowserVendor(ua);
  const ver = chromeMatch ? `/${chromeMatch[1]}` : "";
  return [os, `${vendor}${ver}`, normalizeDeviceName(deviceName), normalizeDeviceName(profileMarker)]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 120);
}

export function normalizeDeviceName(raw, fallback = "") {
  const text = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!text) return String(fallback || "").trim().slice(0, FLOW_TASK_DEFAULTS.maxDeviceNameLen);
  return text.slice(0, FLOW_TASK_DEFAULTS.maxDeviceNameLen);
}

/**
 * 计算带随机抖动的下次轮询延迟，防止成百上千指纹浏览器同秒齐发惊群。
 */
export function computeJitteredDelay(baseMs, { random = Math.random, minMs = FLOW_TASK_DEFAULTS.minPollMs, maxMs = FLOW_TASK_DEFAULTS.maxPollMs } = {}) {
  const safeBase = Number.isFinite(Number(baseMs)) ? Number(baseMs) : FLOW_TASK_DEFAULTS.idlePollMs;
  const clamped = Math.min(maxMs, Math.max(minMs, safeBase));
  const factor = 1 + ((random() * 2) - 1) * FLOW_TASK_DEFAULTS.jitterRatio;
  return Math.round(Math.min(maxMs, Math.max(minMs, clamped * factor)));
}
