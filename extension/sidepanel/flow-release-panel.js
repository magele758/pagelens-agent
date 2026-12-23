import { FLOW_RELEASE_STORAGE_KEYS, gatewayOriginPattern, normalizeBaseUrl } from "../lib/flow-release/contract.js";
import { FLOW_RELEASE_MESSAGES, FLOW_TASK_STORAGE_KEYS } from "../lib/flow-release/task-contract.js";
import { ensureOptionalAccess } from "../lib/optional-permissions.js";
import { getActiveRemoteCatalogSnapshot } from "../flows/catalog-gate.js";
import { countVisibleRemoteFlows, formatShellUpdateNotice } from "./workflow-catalog.js";

function text(node, value) {
  if (node) node.textContent = value;
}

function versionLabel(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  return /^v/i.test(value) ? value : `v${value}`;
}

export { formatShellUpdateNotice };

function renderTopbarUpdateIndicators(notice, doc = globalThis.document) {
  if (!doc) return;
  const merchantUpdate = doc.getElementById("merchant-update");
  if (merchantUpdate) {
    merchantUpdate.hidden = !notice;
    merchantUpdate.dataset.required = String(Boolean(notice?.required));
    merchantUpdate.textContent = notice
      ? (notice.required ? "请先升级跨境助手" : "跨境助手有新版本") +
        (notice.latest ? " " + notice.latest : "") +
        "。请向管理员领取新版安装包，安装后到扩展管理页重新加载。"
      : "";
  }
  const flowBtn = doc.getElementById("btn-ptc-flow");
  const settingsBtn = doc.getElementById("btn-settings");
  const buttons = [
    [flowBtn, "工作流", notice ? `工作流（有新版插件 ${notice.latest || ""}）`.trim() : "工作流"],
    [settingsBtn, "设置", notice ? `设置（发现插件新版本 ${notice.latest || ""}）`.trim() : "设置"],
  ];
  for (const [button, fallback, tip] of buttons) {
    if (!button) continue;
    if (notice) {
      button.dataset.updateAvailable = "true";
      if (notice.required) button.dataset.updateRequired = "true";
      else delete button.dataset.updateRequired;
      button.setAttribute("data-tooltip", tip);
    } else {
      delete button.dataset.updateAvailable;
      delete button.dataset.updateRequired;
      button.setAttribute("data-tooltip", fallback);
    }
  }
}

function formatAccountScope(identity) {
  if (!identity || typeof identity !== "object") return "";
  const scope = String(identity.scope || "").trim();
  if (scope) return scope;
  const tenantId = String(identity.tenantId || "").trim();
  const userId = String(identity.userId || "").trim();
  if (tenantId && userId) return `${tenantId}:${userId}`;
  return userId || tenantId;
}

function catalogMessage(result, currentVersion, { unlocked = false } = {}) {
  if (result?.code === "auth_required") {
    const message = String(result.message || "").trim();
    if (message.includes("打开管理台")) return message;
    return "未登录公司网关。请先点「打开管理台 / 登录」完成登录，再点「检查更新并同步」。";
  }
  if (result?.code === "permission_required" || result?.code === "cross_site_forbidden") {
    return result.message || "尚未授权访问公司网关，请点击「授权并连接」完成 Chrome 域权限授权。";
  }
  if (!result || result.mode === "local") {
    return unlocked
      ? "尚未连接公司网关（本地调试模式，可直接运行 extension/ 本地工作流）。调通后填写地址点「授权并连接」切回远程验证。"
      : "当前为本地模式";
  }
  if (result.ok === false && result.message) return result.message;
  if (result.message && result.ok !== true) return result.message;
  const count = countVisibleRemoteFlows(result);
  const notice = formatShellUpdateNotice(result.shellUpdate, result.shellVersion || currentVersion);
  if (notice) return `已同步 ai-agent-node · ${count} 个工作流 · ${notice.title}`;
  if (count === 0 && result.ok === true) {
    const scope = formatAccountScope(result.identity);
    return scope
      ? `已同步 ai-agent-node · 0 个工作流（当前账号 ${scope} 尚未开通工作流，请到管理台「账号授权与白名单」授权）`
      : "已同步 ai-agent-node · 0 个工作流（当前账号尚未开通工作流，请到管理台「账号授权与白名单」授权）";
  }
  return `已同步 ai-agent-node · ${count} 个工作流（插件已是最新）`;
}

function draftOpsUrl(raw) {
  const value = normalizeBaseUrl(raw);
  return value ? `${value}/ai-agent-web/ops` : "";
}

function keyLabel(current) {
  const ids = Array.isArray(current?.trustedKeyIds)
    ? current.trustedKeyIds.map(id => String(id || "").trim()).filter(Boolean)
    : [];
  return ids.length ? `已信任公钥：${ids.join("、")}` : "连接后自动拉取签名公钥";
}

const POLLER_STATE_LABELS = {
  idle: "空闲",
  polling: "正在连接",
  disabled: "未开启",
  backoff: "退避等待",
  auth_required: "需要登录",
  permission_required: "缺少网关站点权限",
  running: "执行中",
  relay_connected: "中继在线",
};

const RELAY_STATUS_STORAGE_KEY = "pagelens.relay.status.v1";
const RECOVERY_HINTS = new Map([
  ["checking", "测二网关暂时无法访问，正在自动检测连接。"],
  ["recovering", "正在后台恢复测二网关连接，请勿重复派发任务。"],
  ["login", "测二登录已失效，请点击「打开管理台 / 登录」重新登录。登录后会自动检测连接。"],
  ["network", "测二网关连接未恢复。请检查内网连接，点击「打开管理台 / 登录」查看是否有证书或登录提示。"],
  ["certificate", "Chrome 拦截了测二网关证书。请点击「打开管理台 / 登录」检查证书，并联系网关管理员。"],
]);

const RELAY_STATE_LABELS = {
  connected: "本机中继在线",
  connecting: "连接中",
  reconnecting: "重连中",
  pair_required: "需配对",
  revoked: "已吊销",
  error: "连接异常",
  disconnected: "未连接",
  disabled: "未启用",
};

const RELAY_ROLE_LABELS = {
  leader: "主认证浏览器",
  follower: "共享登录从节点",
  direct: "直连模式",
};

const RELAY_UPSTREAM_LABELS = {
  relay_token: "Relay Token 直连",
  leader_proxy: "主浏览器代发",
  waiting: "等待主浏览器登录",
  direct: "直连",
};

const RELAY_ERROR_MESSAGES = {
  daemon_unavailable: "未检测到本机中继服务（127.0.0.1:47821-47830），请先在主认证浏览器开启本机中继。",
  pair_required: "尚未与本机中继配对，请输入主认证浏览器生成的 8 位配对码完成零登录接入。",
  auth_failed: "本机中继凭证校验未通过，请重新输入主认证浏览器生成的配对码。",
  handshake_timeout: "本机中继握手超时，正在尝试自动重连。",
  pair_locked: "配对码连续输错次数过多，已锁定 60 秒，请稍后重试。",
  invalid_pair_credential: "配对码无效、已过期或已被使用，请在主认证浏览器重新生成。",
  pairing_in_progress: "正在配对本机中继，请稍候完成配对后再重试。",
  leader_required: "仅主认证浏览器可以生成配对码或批量票据。",
  relay_not_connected: "本机中继尚未在线，请先启用并等待连接成功。",
  device_revoked: "当前设备已被移除或撤销，请先点击「重新连接」后再启用本机中继。",
  native_permission_denied: "尚未授予 nativeMessaging 权限，本机中继无法启动。请点击「授权并启动本机中继」。",
  native_host_missing: "未安装 Native Host（com.pagelens.agent.host）。请先运行下方安装命令，再点击「重新检测本机中继」。",
  native_host_outdated: "已安装的 Native Host（~/.pagelens/pagelens-agent-host）版本过旧，不支持多浏览器中继。请重新运行下方安装命令，并在 chrome://extensions 重新加载扩展。",
  daemon_start_failed: "Relay Daemon 启动失败。请查看下方安装 / 诊断命令后重试。",
};

const RELAY_PAIR_CODE_RE = /^[A-Za-z0-9_-]{8}$/;
const RELAY_PAIR_TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/;
const QUICK_CONNECT_IDLE = "点击即可直接连接网关并接收 Bot 任务，无需执行命令行或填写配对码。";
const QUICK_CONNECT_OK = "已一键连接，可直接接收 Bot 任务（无需安装命令行或配对码）。";
const QUICK_CONNECT_RELAY = "已通过本机中继连接，可直接接收 Bot 任务。";
const QUICK_CONNECT_NEED_URL = "请先在下方填写公司网关地址后再点「一键连接」。";
const PASSIVE_LOGIN = "工作台登录已失效，请点击「打开管理台 / 登录」。登录后会自动检测连接。";
const QUICK_CONNECT_LOGIN = "尚未登录公司工作台，已为你打开登录页；登录完成后回来再点一次「一键连接」即可，无需命令行或配对码。";
const QUICK_CONNECT_BUSY = "连接中…";
const QUICK_CONNECT_PENDING = "连接配置已保存，正在等待轮询确认登录状态…";
const QUICK_CONNECT_ACTION = "一键连接并开启 Bot 接单";
const QUICK_CONNECT_RECHECK = "重新检查连接";

function clampText(raw, maxLen = 160) {
  const value = String(raw || "").trim();
  if (!value) return "";
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function unwrapRuntimeMessage(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.ok === true && Object.hasOwn(raw, "value")) return raw.value;
  if (
    raw.ok === false
    && typeof raw.error === "string"
    && !Object.hasOwn(raw, "code")
    && !Object.hasOwn(raw, "value")
    && !Object.hasOwn(raw, "state")
  ) {
    return { ok: false, code: "runtime_error", error: raw.error };
  }
  return raw;
}

export function sanitizeRelaySnapshot(raw) {
  const src = unwrapRuntimeMessage(raw);
  if (!src || typeof src !== "object") return null;
  const hasRelayField = Object.hasOwn(src, "state")
    || Object.hasOwn(src, "enabled")
    || Object.hasOwn(src, "connected")
    || Object.hasOwn(src, "role")
    || Object.hasOwn(src, "mode");
  if (!hasRelayField) return null;

  const rawState = clampText(src.state, 32);
  const enabled = Object.hasOwn(src, "enabled")
    ? src.enabled === true
    : rawState !== "disabled";
  const connected = Object.hasOwn(src, "connected")
    ? src.connected === true
    : rawState === "connected";
  const state = rawState || (!enabled ? "disabled" : connected ? "connected" : "disconnected");
  const isOnline = state !== "revoked" && connected;

  let role = "direct";
  if (isOnline) {
    if (src.role === "leader" || src.role === "follower" || src.role === "direct") {
      role = src.role;
    } else if (src.isAuthLeader === true) {
      role = "leader";
    } else {
      role = "follower";
    }
  }

  let mode = "direct";
  if (isOnline) {
    if (src.mode === "relay_token" || src.mode === "leader_proxy" || src.mode === "waiting" || src.mode === "direct") {
      mode = src.mode;
    } else if (src.relayMode === "relay_token") {
      mode = "relay_token";
    } else if (src.relayMode === "loopback") {
      mode = "leader_proxy";
    }
  }

  const rawCount = Number(src.browserCount);
  const browserCount = isOnline
    ? (Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : 1)
    : (Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : 0);

  // Strictly exclude machineId and browserToken: never read, store, or render them.
  return {
    enabled,
    connected: isOnline,
    authenticated: isOnline && (Object.hasOwn(src, "authenticated") ? src.authenticated === true : true),
    state,
    role,
    isAuthLeader: isOnline && (role === "leader" || src.isAuthLeader === true),
    mode,
    relayMode: isOnline ? (mode === "relay_token" ? "relay_token" : "loopback") : "direct",
    browserCount,
    deviceName: clampText(src.deviceName, 80),
    accountSlot: clampText(src.accountSlot, 80),
    browserVendor: clampText(src.browserVendor, 40),
    relayId: clampText(src.relayId, 128),
    paired: src.paired === true,
    hasBrowserToken: src.hasBrowserToken === true,
    lastError: clampText(src.lastError, 160),
    ...(isOnline && RECOVERY_HINTS.has(src.gatewayRecovery) ? { gatewayRecovery: src.gatewayRecovery } : {}),
    bootstrapError: clampText(src.bootstrapError, 64),
    daemonReachable: src.daemonReachable === true,
  };
}

export function formatRelayStateLabel(state) {
  const key = clampText(state, 32);
  if (!key) return "状态暂不可用";
  return RELAY_STATE_LABELS[key] || key;
}

export function formatRelayRoleLabel(snapshot) {
  if (snapshot?.gatewayRecovery && snapshot.gatewayRecovery !== "login") return "等待网关连接";
  if (snapshot?.connected && !snapshot?.isAuthLeader && snapshot?.mode === "waiting") {
    return "待认证浏览器（未登录网关）";
  }
  const role = snapshot?.role || (snapshot?.connected ? (snapshot?.isAuthLeader ? "leader" : "follower") : "direct");
  return RELAY_ROLE_LABELS[role] || RELAY_ROLE_LABELS.direct;
}

export function formatRelayUpstreamModeLabel(snapshot) {
  if (!snapshot?.connected || snapshot?.state === "revoked") return RELAY_UPSTREAM_LABELS.direct;
  const mode = snapshot?.mode;
  if (mode && RELAY_UPSTREAM_LABELS[mode]) return RELAY_UPSTREAM_LABELS[mode];
  if (snapshot?.relayMode === "relay_token") return RELAY_UPSTREAM_LABELS.relay_token;
  if (snapshot?.relayMode === "loopback") return RELAY_UPSTREAM_LABELS.leader_proxy;
  return RELAY_UPSTREAM_LABELS.direct;
}

function formatRelayDetail(snapshot) {
  if (!snapshot) return "本机中继状态暂不可用，请确认扩展后台服务已启动。";
  if (snapshot.state === "revoked") {
    return "当前本机中继凭证已在服务端吊销，请重新登录主认证浏览器后重新接入。";
  }
  if (snapshot.state === "pair_required") {
    return RELAY_ERROR_MESSAGES.pair_required;
  }
  if (snapshot.state === "connecting") {
    return "正在连接本机多浏览器中继服务…";
  }
  if (snapshot.state === "connected") {
    if (snapshot.mode === "relay_token") {
      return "已通过 Relay Token 独立直连网关，主认证浏览器关闭后仍可继续接收 Bot 任务。";
    }
    if (snapshot.mode === "leader_proxy") {
      return "已通过主认证浏览器代发上行，无需在从节点浏览器重复登录公司网关。";
    }
    if (snapshot.mode === "waiting") {
      return "已连接本机中继，正在等待主认证浏览器完成公司网关登录…";
    }
    return "本机多浏览器中继在线。";
  }
  if (snapshot.state === "reconnecting" || snapshot.state === "error" || snapshot.state === "disconnected") {
    if (snapshot.bootstrapError && RELAY_ERROR_MESSAGES[snapshot.bootstrapError]) {
      return RELAY_ERROR_MESSAGES[snapshot.bootstrapError];
    }
    if (snapshot.lastError && RELAY_ERROR_MESSAGES[snapshot.lastError]) {
      return RELAY_ERROR_MESSAGES[snapshot.lastError];
    }
    if (snapshot.state === "reconnecting") {
      return "本机中继连接已断开，正在尝试自动重连…";
    }
    if (snapshot.state === "error") {
      return snapshot.lastError
        ? `本机中继连接异常：${snapshot.lastError}`
        : "本机中继连接异常，请检查主浏览器是否已启动本机中继。";
    }
    return "本机中继已开启但尚未建立连接，可尝试在下方输入配对码或等待重连。";
  }
  return "开启后，本机多个浏览器可共享主认证浏览器的登录态接收 Bot 任务，不复制任何登录 Cookie。";
}

function formatWhen(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "—";
  try {
    return new Date(value).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return new Date(value).toISOString();
  }
}

function formatPollerStatus(raw) {
  const status = unwrapRuntimeMessage(raw);
  if (!status || typeof status !== "object" || !status.state) return "轮询状态暂不可用";
  const state = POLLER_STATE_LABELS[status.state] || String(status.state);
  const vendor = String(status.browserVendor || "").trim() || "—";
  const next = formatWhen(status.nextPollAt);
  const task = status.lastTask && typeof status.lastTask === "object" ? status.lastTask : null;
  const last = task?.flowId
    ? `${task.flowId}${task.status ? `/${task.status}` : ""}`
    : "—";
  let reason = "";
  if (status.state === "backoff") {
    const code = String(status.lastError || "");
    // Never render arbitrary gateway responses or failed request URLs.
    if (/^http_\d{3}(?: [a-zA-Z0-9_-]{1,48})?$/.test(code)) reason = code.replace("http_", "HTTP ");
    else if (code === "rate_limited") reason = "请求过于频繁，请等待自动重试";
    else if (code === "invalid_report_response") reason = "任务回执未确认，请先查询原任务状态";
    else if (code === "invalid_poll_response") reason = "任务接口未返回有效心跳，请检查网关和登录状态";
    else reason = "无法连接任务接口，请检查网络和网关授权";
  }
  return `轮询 ${state}${reason ? "（" + reason + "）" : ""} · 浏览器 ${vendor} · 下次 ${next} · 最近任务 ${last}`;
}

const REVOKED_BANNER_TEXT = "当前设备已被移除或撤销，已清理本地凭据；如需继续使用请点击重新连接。";
const REVOKED_DEVICE_TEXT = "设备 ID：未分配（已撤销/已清理）";
const REVOKED_POLLER_TEXT = "设备已撤销，已停止轮询";

function asRevokedState(value) {
  if (!value || typeof value !== "object" || value.revoked !== true) return null;
  return value;
}

function removalSources(result) {
  const receipt = result?.receipt
    || result?.serverRemoval?.receipt
    || result?.revokedState?.serverRemoval?.receipt
    || null;
  return [receipt, result, result?.serverRemoval, result?.revokedState?.serverRemoval]
    .filter(item => item && typeof item === "object");
}

function removalCount(result, names) {
  for (const source of removalSources(result)) {
    for (const name of names) {
      const value = source[name];
      if (Array.isArray(value)) return value.length;
      if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
      if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
        return Math.max(0, Math.trunc(Number(value)));
      }
    }
  }
  return 0;
}

function removalOutcome(result) {
  return String(
    result?.outcome
    || result?.serverRemoval?.outcome
    || result?.revokedState?.serverRemoval?.outcome
    || "",
  ).trim();
}

function remoteRemovedFlag(result) {
  if (result?.remoteRemoved === false || result?.serverRemoval?.remoteRemoved === false) return false;
  if (result?.revokedState?.serverRemoval?.remoteRemoved === false) return false;
  if (result?.remoteRemoved === true || result?.serverRemoval?.remoteRemoved === true) return true;
  return null;
}

function formatDaemonCleanupMessage(cleanup) {
  if (cleanup?.unregistered === true) return "本机中继守护进程已注销该设备。";
  if (cleanup?.unregistered !== false) return "";
  if (cleanup.pending !== true) return "本机中继守护进程清理未确认。";
  if (cleanup.daemonRunning === false) return "本机中继守护进程未运行，已登记待注销队列，将在下次启动时自动清理。";
  return "本机中继设备已登记待注销队列，将在守护进程下次启动时自动清理。";
}

function pollErrorText(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "object") {
    return [value.message, value.error, value.code, value.status, value.httpStatus]
      .filter(part => part != null && part !== "")
      .join(" ");
  }
  return "";
}

function isPollAuthFailure(result, allowNested = true) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const code = String(result.code || result.errorCode || "");
  if (code === "cross_site_forbidden" || code === "permission_required" || String(result.state || "") === "permission_required") {
    return false;
  }
  const status = Number(result.status ?? result.httpStatus);
  if (status === 401 || status === 403) return true;
  if (code === "auth_required") return true;
  if (String(result.state || "") === "auth_required") return true;
  if (result.lastError && typeof result.lastError === "object") {
    const nestedCode = String(result.lastError.code || "");
    if (nestedCode === "cross_site_forbidden" || nestedCode === "permission_required") return false;
    const nestedStatus = Number(result.lastError.status ?? result.lastError.httpStatus);
    if (nestedStatus === 401 || nestedStatus === 403) return true;
    if (nestedCode === "auth_required") return true;
  }
  const blob = [result.lastError, result.error, result.message].map(pollErrorText).join(" ");
  if (/cross_site_forbidden/i.test(blob)) return false;
  if (/登录|401|auth/i.test(blob)) return true;
  if (!allowNested) return false;
  return isPollAuthFailure(result.pollerSnapshot, false) || isPollAuthFailure(result.lastPollerStatus, false);
}

function isPollRevoked(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  if (result.revoked === true || result.revokedState?.revoked === true || result.state === "revoked") return true;
  const status = Number(result.status ?? result.httpStatus);
  const code = String(result.code || result.errorCode || "");
  const blob = [code, result.error, result.lastError, result.message].map(pollErrorText).join(" ");
  if (code === "device_revoked" || /device_revoked/i.test(blob)) return true;
  return status === 410 && /device_revoked/i.test(blob);
}

function isGeneralPollFailure(result, previous) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  if (result.ok === false) return true;
  const state = String(result.state || "");
  if (state === "error") return true;
  if ((state === "error" || state === "backoff") && isPollAuthFailure(result)) return true;
  const errorText = pollErrorText(result.lastError);
  if (!errorText) return false;
  const previousSuccess = Number(previous?.lastSuccessAt) || 0;
  const nextSuccess = Number(result.lastSuccessAt) || 0;
  return nextSuccess <= previousSuccess;
}

function isRelayReadyForTasks(snapshot) {
  return snapshot?.connected === true
    && snapshot?.enabled !== false
    && snapshot?.state === "connected"
    && snapshot?.mode !== "waiting";
}

function pollerBlocksQuickConnect(poller) {
  if (!poller || typeof poller !== "object") return false;
  if (isPollAuthFailure(poller) || isPollRevoked(poller)) return true;
  const state = String(poller.state || "");
  return state === "error" || state === "backoff" || state === "permission_required";
}

// 直连轮询处于这些状态时，允许用户手动“立即重连”，或在同步成功后立刻唤醒轮询（重置退避）。
const DEGRADED_POLLER_STATES = new Set(["auth_required", "backoff", "error", "permission_required"]);
const RECONNECT_LABEL_REVOKED = "重新连接";
const RECONNECT_LABEL_POLLER = "立即重连";
const POLLER_RECONNECT_LOGIN = "仍未登录公司网关。请先点「打开管理台 / 登录」完成登录，再点「立即重连」。";
const POLLER_RECONNECT_PERMISSION = "未授予访问公司网关的 Chrome 域权限，请在弹窗中允许后再点「立即重连」。";
const POLLER_RECONNECT_STILL_DOWN = "已重置退避并重试，任务接口暂时仍无法连接；将继续自动重试，也可检查网络与网关状态后再点「立即重连」。";
const POLLER_RECONNECT_OK = "已重新连接任务通道，可继续接收 Bot 任务。";
// 侧栏打开/回到前台时被动唤醒：后台 SW 同样会再做 revoked / disabled / 冷却 / 429 校验。
const WAKE_IF_DEGRADED_MESSAGE = FLOW_RELEASE_MESSAGES.WAKE_IF_DEGRADED || "pl.flowTasks.wakeIfDegraded";
const AUTO_WAKE_STATES = new Set(["auth_required", "backoff", "permission_required"]);
const AUTO_WAKE_STALE_POLL_MS = 35_000;
const AUTO_WAKE_THROTTLE_MS = 5_000;

function degradedPollerState(current, poller) {
  if (!current?.enabled || current?.taskPollingEnabled !== true) return "";
  // 侧栏联系不上后台时合成的 error 不是轮询器真实状态，不提供“立即重连”。
  if (poller?.panelSynthesized === true) return "";
  const state = String(poller?.state || "");
  return DEGRADED_POLLER_STATES.has(state) ? state : "";
}

function pollHasSettledSuccess(result, poller) {
  if (isPollAuthFailure(result) || isPollAuthFailure(poller)) return false;
  if (isPollRevoked(result) || isPollRevoked(poller)) return false;
  if (pollErrorText(poller?.lastError).trim() || pollErrorText(result?.lastError).trim()) return false;
  if (Number(poller?.lastSuccessAt) > 0 || Number(result?.lastSuccessAt) > 0) return true;
  if (!result || result.ok !== true || result.skipped === true) return false;
  if (String(result.code || "")) return false;
  if (isGeneralPollFailure(result)) return false;
  return true;
}

function pollOverlapPlaceholder(result) {
  return result?.skipped === true || result?.busy === true;
}

function normalizePollResult(raw) {
  const unwrapped = unwrapRuntimeMessage(raw);
  return unwrapped && typeof unwrapped === "object" ? unwrapped : null;
}

function formatRemoveDeviceMessage(result) {
  const outcome = removalOutcome(result);
  const daemonNotice = formatDaemonCleanupMessage(result?.daemonCleanup);
  const credentials = daemonNotice ? "浏览器本地凭据" : "本机凭据";
  if (outcome === "deleted") {
    const tokens = removalCount(result, ["revokedTokenCount", "revokedTokens", "tokensRevoked", "revokedTokenIds"]);
    const tasks = removalCount(result, ["cancelledTaskCount", "canceledTaskCount", "cancelledTasks", "canceledTasks", "tasksCancelled", "tasksCanceled", "cancelledTaskIds"]);
    const bindings = removalCount(result, ["cleanedBotBindingCount", "clearedBindingCount", "clearedBindings", "bindingsCleared", "bindingIds"]);
    return `已从服务端移除设备并清理${credentials}（吊销令牌 ${tokens} / 取消任务 ${tasks} / 清理绑定 ${bindings}）。${daemonNotice}`;
  }
  if (outcome === "already_absent") {
    return `服务端已无该设备记录，已清理${credentials}并停止轮询。${daemonNotice}`;
  }
  if (remoteRemovedFlag(result) === false) {
    const reason = clampText(
      result?.reason || result?.message || result?.error || result?.serverRemoval?.message || "未知原因",
      80,
    ) || "未知原因";
    return `服务端离线或暂无法删除远端记录（${reason}），已停止轮询并彻底清理${credentials}。${daemonNotice}`;
  }
  if (daemonNotice && result?.ok !== false) return `已停止轮询并清理${credentials}。${daemonNotice}`;
  return "";
}

export function bindFlowReleasePanel(root, {
  flowRelease,
  onCatalogRefresh,
  flowTasks,
  relay,
  clock,
  ensureOptionalAccess: ensureOptionalAccessDep,
} = {}) {
  if (!root || !flowRelease) return;
  const doc = root.ownerDocument || globalThis.document;
  const getView = () => root.ownerDocument?.defaultView || globalThis.window || globalThis;
  const getChrome = () => getView()?.chrome || globalThis.chrome;
  const getNow = () => (typeof clock?.now === "function" ? Number(clock.now()) : Date.now());
  const setIntervalFn = (fn, ms) => (typeof clock?.setInterval === "function" ? clock.setInterval(fn, ms) : globalThis.setInterval(fn, ms));
  const clearIntervalFn = (id) => (typeof clock?.clearInterval === "function" ? clock.clearInterval(id) : globalThis.clearInterval(id));

  const version = root.querySelector("[data-flow-release=version]");
  const mode = root.querySelector("[data-flow-release=mode]");
  const base = root.querySelector("[data-flow-release=base]");
  const device = root.querySelector("[data-flow-release=device]");
  const account = root.querySelector("[data-flow-release=account]");
  const count = root.querySelector("[data-flow-release=count]");
  const status = root.querySelector("[data-flow-release=status]");
  const localGuide = root.querySelector("[data-flow-release=local-guide]");
  const updateBox = root.querySelector("[data-flow-release=update]");
  const updateTitle = root.querySelector("[data-flow-release=update-title]");
  const updateNotes = root.querySelector("[data-flow-release=update-notes]");
  const updateLink = root.querySelector("[data-flow-release=update-link]");
  const button = root.querySelector("#btn-flow-release-sync");
  const opsLink = root.querySelector("#flow-release-ops-link");
  const devForm = root.querySelector("#flow-release-dev-form");
  const baseInput = root.querySelector("#flow-release-base-url");
  const connectButton = root.querySelector("#btn-flow-release-connect");
  const disconnectButton = root.querySelector("#btn-flow-release-disconnect");
  const revokedBanner = root.querySelector("[data-flow-release=revoked-banner]");
  const removeDeviceButton = root.querySelector("#btn-flow-release-remove-device");
  const reconnectButton = root.querySelector("#btn-flow-release-reconnect");
  const keys = root.querySelector("[data-flow-release=keys]");
  const deviceNameInput = root.querySelector("#flow-release-device-name");
  const industrySelect = root.querySelector("#flow-release-industry-code");
  const loadIndustriesButton = root.querySelector("#btn-flow-release-load-industries");
  const industryHint = root.querySelector("#flow-release-industry-hint");
  const accountSlotInput = root.querySelector("#flow-release-account-slot");
  const saveDeviceButton = root.querySelector("#btn-flow-release-save-device");
  const pollingInput = root.querySelector("#flow-release-task-polling");
  const pollerLine = root.querySelector("[data-flow-release=poller]");
  const recoveryLine = root.querySelector("[data-flow-release=gateway-recovery]");
  const pollNowButton = root.querySelector("#btn-flow-release-poll-now");

  const relayStateBadge = root.querySelector("[data-flow-relay=state]");
  const relayMetaLine = root.querySelector("[data-flow-relay=meta]");
  const relayEnabledInput = root.querySelector("#flow-release-relay-enabled");
  const relayRoleLine = root.querySelector("[data-flow-relay=role]");
  const relayUpstreamLine = root.querySelector("[data-flow-relay=upstream]");
  const relayBrowsersLine = root.querySelector("[data-flow-relay=browsers]");
  const relayIdentityLine = root.querySelector("[data-flow-relay=identity]");
  const relayDetailLine = root.querySelector("[data-flow-relay=detail]");
  const relayFeedback = root.querySelector("[data-flow-relay=feedback]");
  const relayLeaderPanel = root.querySelector("[data-flow-relay=leader-panel]");
  const createPairCodeButton = root.querySelector("#btn-flow-relay-create-pair-code");
  const createBatchTicketButton = root.querySelector("#btn-flow-relay-create-batch-ticket");
  const pairCodeBox = root.querySelector("[data-flow-relay=pair-code-box]");
  const pairCodeValue = root.querySelector("[data-flow-relay=pair-code-value]");
  const pairCodeCountdown = root.querySelector("[data-flow-relay=pair-code-countdown]");
  const copyPairCodeButton = root.querySelector("#btn-flow-relay-copy-pair-code");
  const batchTicketBox = root.querySelector("[data-flow-relay=batch-ticket-box]");
  const batchTicketValue = root.querySelector("[data-flow-relay=batch-ticket-value]");
  const batchTicketCountdown = root.querySelector("[data-flow-relay=batch-ticket-countdown]");
  const copyBatchTicketButton = root.querySelector("#btn-flow-relay-copy-batch-ticket");
  const relayFollowerPanel = root.querySelector("[data-flow-relay=follower-panel]");
  const relayPairInput = root.querySelector("#flow-release-relay-pair-input");
  const relayPairButton = root.querySelector("#btn-flow-relay-pair");
  const grantNativeButton = root.querySelector("#btn-flow-relay-grant-native");
  const retryConnectButton = root.querySelector("#btn-flow-relay-retry-connect");
  const refreshAuthButton = root.querySelector("#btn-flow-relay-refresh-auth");
  const installGuide = root.querySelector("[data-flow-relay=install-guide]");
  const installGuideSummary = installGuide?.querySelector("summary");
  const installCmdNode = root.querySelector("[data-flow-relay=install-cmd]");
  const copyInstallCmdButton = root.querySelector("#btn-flow-relay-copy-install-cmd");
  const relayDrawer = root.querySelector("#flow-release-relay-drawer");
  const quickConnect = root.querySelector("[data-flow-release=quick-connect]");
  const quickConnectButton = root.querySelector("#btn-flow-release-quick-connect");
  const quickStatus = root.querySelector("[data-flow-release=quick-status]");

  let busy = false;
  let knownVersion = "";
  let unlocked = false;
  let savedBase = "";
  let savedIndustry = null;
  let industryGateway = "";
  let industryLabels = new Map();
  let fallbackDeviceName = "";
  let fallbackAccountSlot = "";
  let lastRelaySnapshot = null;
  let relayStatusSeq = 0;
  let relaySnapshotSeq = 0;
  let activePairCode = "";
  let pairCodeExpiresAt = 0;
  let pairCodeTimer = null;
  let activeBatchTicket = "";
  let activeBatchTicketMaxUses = 0;
  let batchTicketExpiresAt = 0;
  let batchTicketTimer = null;
  let relayToggleInFlight = false;
  let relayPairInFlight = false;
  let installGuideAutoKey = "";
  let installGuideUserCollapsed = false;
  let installGuideSyncing = false;
  let destroyed = false;
  let lastConfig = null;
  let lastPollerStatus = null;
  let pollerChecked = false;
  let storedRevokedState = null;
  let quickConnectInFlight = false;
  let quickStatusLocked = false;
  let quickConnectAwaitingConfirmation = false;
  let quickConnectViaRelay = false;
  let quickConnectPendingBaseline = 0;
  let pollerWakeInFlight = null;
  let autoWakeInFlight = null;
  let lastAutoWakeAt = 0;

  function activeRevokedState(current) {
    return asRevokedState(current?.revokedState) || asRevokedState(storedRevokedState);
  }

  function isDeviceRevoked(current, poller = lastPollerStatus) {
    if (activeRevokedState(current)) return true;
    return Boolean(poller && typeof poller === "object" && poller.state === "revoked");
  }

  function hasGatewayConfig(current) {
    return Boolean(String(
      current?.baseUrl
      || current?.revokedState?.gatewayBase
      || storedRevokedState?.gatewayBase
      || "",
    ).trim());
  }

  function isLockedPack(current) {
    return current?.lockedByPackagedDefaults === true || current?.locked === true;
  }

  function revokedBannerText(current) {
    const reason = clampText(activeRevokedState(current)?.reason, 120);
    if (!reason || reason === "device_revoked" || reason === "DEVICE_REVOKED") return REVOKED_BANNER_TEXT;
    return `当前设备已被移除或撤销（${reason}），已清理本地凭据；如需继续使用请点击重新连接。`;
  }

  function applyDeviceLifecycle(current = lastConfig) {
    const revoked = isDeviceRevoked(current);
    const enabled = Boolean(current?.enabled);
    if (revokedBanner) {
      revokedBanner.hidden = !revoked;
      if (revoked) text(revokedBanner, revokedBannerText(current));
    }
    if (removeDeviceButton) removeDeviceButton.hidden = !(enabled && !revoked);
    if (reconnectButton) {
      const revokedReconnect = revoked && (hasGatewayConfig(current) || isLockedPack(current));
      const pollerReconnect = revoked ? "" : degradedPollerState(current, lastPollerStatus);
      reconnectButton.hidden = !(revokedReconnect || pollerReconnect);
      reconnectButton.dataset.reconnectMode = revokedReconnect ? "revoked" : (pollerReconnect || "");
      text(reconnectButton, pollerReconnect && !revokedReconnect ? RECONNECT_LABEL_POLLER : RECONNECT_LABEL_REVOKED);
    }
    if (revoked) {
      text(device, REVOKED_DEVICE_TEXT);
      text(pollerLine, REVOKED_POLLER_TEXT);
    } else if (current) {
      text(device, `设备 ID：${current.deviceId || "—"}`);
      if (pollerLine?.textContent === REVOKED_POLLER_TEXT && lastPollerStatus?.state !== "revoked") {
        text(pollerLine, formatPollerStatus(lastPollerStatus));
      }
    }
  }

  async function loadStoredRevokedState() {
    try {
      const storage = getChrome()?.storage?.local;
      if (typeof storage?.get !== "function") return;
      const key = FLOW_RELEASE_STORAGE_KEYS.revokedState;
      const bag = await storage.get(key);
      if (!bag || typeof bag !== "object") return;
      if (Object.hasOwn(bag, key)) {
        storedRevokedState = asRevokedState(bag[key]);
        return;
      }
      if (bag.revoked === true) storedRevokedState = bag;
    } catch {
      /* storage is optional in fixtures */
    }
  }

  function renderUpdateBox(shellUpdate, shellVersion) {
    const notice = formatShellUpdateNotice(shellUpdate, shellVersion || knownVersion);
    renderTopbarUpdateIndicators(notice, doc);
    if (!updateBox) return;
    if (!notice) {
      updateBox.hidden = true;
      delete updateBox.dataset.required;
      if (updateLink) {
        updateLink.hidden = true;
        updateLink.removeAttribute("href");
        updateLink.removeAttribute("title");
      }
      return;
    }
    updateBox.hidden = false;
    if (notice.required) updateBox.dataset.required = "true";
    else delete updateBox.dataset.required;
    text(updateTitle, notice.title);
    if (updateNotes) {
      updateNotes.hidden = !notice.notes;
      updateNotes.textContent = notice.notes;
      if (notice.zipSha256) updateNotes.title = notice.zipSha256;
      else updateNotes.removeAttribute("title");
    }
    if (updateLink) {
      if (notice.downloadUrl) {
        updateLink.href = notice.downloadUrl;
        updateLink.hidden = false;
        if (notice.zipSha256) updateLink.title = notice.zipSha256;
        else updateLink.removeAttribute("title");
      } else {
        updateLink.hidden = true;
        updateLink.removeAttribute("href");
        updateLink.removeAttribute("title");
      }
    }
  }

  function setStatus(message, tone = "") {
    text(status, message);
    if (!status) return;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  }

  function setRelayFeedback(message, tone = "", code = "") {
    text(relayFeedback, message);
    if (!relayFeedback) return;
    relayFeedback.className = tone === "alert" ? "status bad" : tone === "ok" ? "status ok" : "status";
    if (tone) relayFeedback.dataset.tone = tone;
    else delete relayFeedback.dataset.tone;
    if (code) relayFeedback.dataset.code = code;
    else delete relayFeedback.dataset.code;
  }

  function clearPairCodeTimer() {
    if (pairCodeTimer !== null) {
      clearIntervalFn(pairCodeTimer);
      pairCodeTimer = null;
    }
  }

  function clearPairCodeDisplay() {
    clearPairCodeTimer();
    activePairCode = "";
    pairCodeExpiresAt = 0;
    text(pairCodeValue, "");
    text(pairCodeCountdown, "");
    if (pairCodeBox) {
      pairCodeBox.hidden = true;
      delete pairCodeBox.dataset.expired;
    }
    if (copyPairCodeButton) copyPairCodeButton.disabled = false;
  }

  function updatePairCodeCountdown() {
    if (!activePairCode || !pairCodeExpiresAt) {
      clearPairCodeTimer();
      return;
    }
    const remainingMs = pairCodeExpiresAt - getNow();
    if (remainingMs <= 0) {
      clearPairCodeTimer();
      text(pairCodeCountdown, "配对码已过期，请重新生成");
      if (pairCodeBox) pairCodeBox.dataset.expired = "true";
      if (copyPairCodeButton) copyPairCodeButton.disabled = true;
      return;
    }
    const remainingSec = Math.ceil(remainingMs / 1000);
    text(pairCodeCountdown, `有效期剩余 ${remainingSec}s`);
    if (pairCodeBox) delete pairCodeBox.dataset.expired;
    if (copyPairCodeButton) copyPairCodeButton.disabled = false;
  }

  function clearBatchTicketTimer() {
    if (batchTicketTimer !== null) {
      clearIntervalFn(batchTicketTimer);
      batchTicketTimer = null;
    }
  }

  function clearBatchTicketDisplay() {
    clearBatchTicketTimer();
    activeBatchTicket = "";
    activeBatchTicketMaxUses = 0;
    batchTicketExpiresAt = 0;
    text(batchTicketValue, "");
    text(batchTicketCountdown, "");
    if (batchTicketBox) {
      batchTicketBox.hidden = true;
      delete batchTicketBox.dataset.expired;
    }
    if (copyBatchTicketButton) copyBatchTicketButton.disabled = false;
  }

  function updateBatchTicketCountdown() {
    if (!activeBatchTicket || !batchTicketExpiresAt) {
      clearBatchTicketTimer();
      return;
    }
    const remainingMs = batchTicketExpiresAt - getNow();
    if (remainingMs <= 0) {
      clearBatchTicketTimer();
      text(batchTicketCountdown, "批量票据已过期，请重新生成");
      if (batchTicketBox) batchTicketBox.dataset.expired = "true";
      if (copyBatchTicketButton) copyBatchTicketButton.disabled = true;
      return;
    }
    const remainingSec = Math.ceil(remainingMs / 1000);
    const usesLabel = activeBatchTicketMaxUses > 0 ? `可用 ${activeBatchTicketMaxUses} 次 · ` : "";
    text(batchTicketCountdown, `${usesLabel}有效期剩余 ${remainingSec}s`);
    if (batchTicketBox) delete batchTicketBox.dataset.expired;
    if (copyBatchTicketButton) copyBatchTicketButton.disabled = false;
  }

  async function copyToClipboard(value) {
    const clean = String(value || "");
    if (!clean) return false;
    try {
      const clipboard = getView()?.navigator?.clipboard || globalThis.navigator?.clipboard;
      if (typeof clipboard?.writeText === "function") {
        await clipboard.writeText(clean);
        return true;
      }
    } catch {
      // fall through to execCommand fallback
    }
    try {
      if (doc && typeof doc.execCommand === "function") {
        const textarea = doc.createElement("textarea");
        textarea.value = clean;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        doc.body?.appendChild(textarea);
        textarea.select();
        const copied = doc.execCommand("copy");
        textarea.remove();
        return Boolean(copied);
      }
    } catch {
      // ignore fallback error
    }
    return false;
  }

  function currentInstallCommand() {
    const rawId = typeof getChrome()?.runtime?.id === "string" ? getChrome().runtime.id : "";
    return CHROME_EXTENSION_ID_RE.test(rawId)
      ? `node native/install-native-host.mjs --extension-id ${rawId}`
      : "node native/install-native-host.mjs";
  }

  function installGuideFailureKey(snapshot) {
    if (!snapshot?.enabled || snapshot.connected === true) return "";
    if (snapshot.bootstrapError === "native_host_missing" || snapshot.bootstrapError === "native_host_outdated") {
      return snapshot.bootstrapError;
    }
    if (snapshot.lastError === "daemon_unavailable") return "daemon_unavailable";
    return "";
  }

  function syncInstallGuide(snapshot) {
    if (!installGuide) return;
    const relayEnabled = snapshot?.enabled === true;
    const drawerClosed = Boolean(relayDrawer) && relayDrawer.open !== true;
    // A closed drawer with relay off must not surface the CLI install guide.
    if (!relayEnabled && drawerClosed) {
      installGuideAutoKey = "";
      installGuideUserCollapsed = false;
      if (installGuide.open) {
        installGuideSyncing = true;
        installGuide.open = false;
        installGuideSyncing = false;
      }
      return;
    }
    if (!snapshot || snapshot.connected === true || snapshot.enabled === false) {
      installGuideAutoKey = "";
      installGuideUserCollapsed = false;
      return;
    }
    const key = installGuideFailureKey(snapshot);
    if (!key) return;
    if (key !== installGuideAutoKey) {
      installGuideAutoKey = key;
      installGuideUserCollapsed = false;
    }
    if (installGuideUserCollapsed || installGuide.open) return;
    installGuideSyncing = true;
    installGuide.open = true;
    installGuideSyncing = false;
  }

  function syncRelayChrome(snapshot) {
    text(installCmdNode, currentInstallCommand());
    const enabled = snapshot?.enabled === true;
    const connected = snapshot?.connected === true;
    const revoked = snapshot?.state === "revoked";
    if (grantNativeButton) {
      grantNativeButton.hidden = !(enabled && !connected && snapshot?.bootstrapError === "native_permission_denied");
    }
    if (retryConnectButton) {
      retryConnectButton.hidden = !(enabled && !connected && !revoked);
    }
    if (refreshAuthButton) {
      refreshAuthButton.hidden = !(connected && snapshot?.isAuthLeader !== true && snapshot?.mode === "waiting");
    }
    if (!relayPairInFlight) {
      if (relayPairInput) relayPairInput.disabled = revoked;
      if (relayPairButton) relayPairButton.disabled = revoked;
    }
    syncInstallGuide(snapshot);
  }

  async function requestNativeMessagingAccess() {
    const injected = typeof ensureOptionalAccessDep === "function" ? ensureOptionalAccessDep : null;
    const permissionsApi = getChrome()?.permissions;
    const accessFn = injected || (permissionsApi ? ensureOptionalAccess : null);
    if (!accessFn) return;
    try {
      const request = { permission: "nativeMessaging", userGesture: true };
      if (!injected && permissionsApi) request.permissionsApi = permissionsApi;
      await accessFn(request);
    } catch {
      // A declined or missing permission must not block Follower browsers from enabling relay and pairing.
    }
  }

  function paintRelayToggleResult(nextEnabled) {
    const snap = lastRelaySnapshot;
    if (!nextEnabled) {
      setRelayFeedback("已关闭本机多浏览器中继，恢复直连模式。");
      return;
    }
    if (snap?.connected === true) {
      setRelayFeedback("已启用本机多浏览器中继。", "ok");
      return;
    }
    if (snap?.state === "revoked") {
      setRelayFeedback(RELAY_ERROR_MESSAGES.device_revoked, "alert", "device_revoked");
      return;
    }
    if (snap?.state === "pair_required") {
      setRelayFeedback("本机中继已开启。请在下方输入主浏览器生成的 8 位配对码（区分大小写）完成接入。");
      return;
    }
    if (snap?.state === "error" || snap?.bootstrapError || snap?.lastError === "daemon_unavailable") {
      setRelayFeedback(formatRelayDetail(snap), "alert", snap?.bootstrapError || snap?.lastError || "");
      return;
    }
    setRelayFeedback(formatRelayDetail(snap) || "本机中继已开启，正在连接…");
  }

  function paintRelayConnectResult(rawReply, snap, { isGrant = false } = {}) {
    const reply = unwrapRuntimeMessage(rawReply);
    if (reply?.ok === false) {
      const replyCode = clampText(reply?.code, 64);
      if (replyCode === "pairing_in_progress") {
        setRelayFeedback(RELAY_ERROR_MESSAGES.pairing_in_progress, "alert", "pairing_in_progress");
        return;
      }
      if (replyCode === "device_revoked" || reply?.state === "revoked" || snap?.state === "revoked") {
        setRelayFeedback(RELAY_ERROR_MESSAGES.device_revoked, "alert", "device_revoked");
        return;
      }
      const bootstrapMsg = snap?.bootstrapError ? RELAY_ERROR_MESSAGES[snap.bootstrapError] : "";
      const replyError = clampText(reply?.error, 200);
      const resolvedReplyError = (replyError && replyError === replyCode && RELAY_ERROR_MESSAGES[replyCode])
        ? RELAY_ERROR_MESSAGES[replyCode]
        : replyError;
      const detailFallback = snap && snap.state !== "connecting" ? formatRelayDetail(snap) : "";
      const fallback = isGrant
        ? "授权并启动本机中继失败，请查看下方安装指引后重试。"
        : "重新检测本机中继失败，请稍后重试。";
      setRelayFeedback(
        bootstrapMsg || resolvedReplyError || RELAY_ERROR_MESSAGES[replyCode] || detailFallback || fallback,
        "alert",
        snap?.bootstrapError || replyCode || snap?.lastError || "",
      );
      return;
    }
    const effectiveSnap = snap || sanitizeRelaySnapshot(rawReply);
    if (!reply && !effectiveSnap) {
      setRelayFeedback(
        isGrant ? "无法联系扩展后台，请重新打开侧边栏后再尝试授权启动。" : "无法联系扩展后台，请重新打开侧边栏后再试。",
        "alert",
        "runtime_error",
      );
      return;
    }
    if (effectiveSnap?.state === "revoked") {
      setRelayFeedback(RELAY_ERROR_MESSAGES.device_revoked, "alert", "device_revoked");
      return;
    }
    if (effectiveSnap?.connected === true) {
      if (effectiveSnap.mode === "waiting" && !effectiveSnap.isAuthLeader) {
        setRelayFeedback("已连接本机中继，当前正在等待主认证浏览器登录公司网关。", "ok");
      } else {
        setRelayFeedback("本机多浏览器中继已在线。", "ok");
      }
      return;
    }
    if (effectiveSnap?.state === "pair_required") {
      if (effectiveSnap.bootstrapError && RELAY_ERROR_MESSAGES[effectiveSnap.bootstrapError]) {
        setRelayFeedback(RELAY_ERROR_MESSAGES[effectiveSnap.bootstrapError], "alert", effectiveSnap.bootstrapError);
      } else {
        setRelayFeedback(RELAY_ERROR_MESSAGES.pair_required, "", "pair_required");
      }
      return;
    }
    if (effectiveSnap?.bootstrapError || effectiveSnap?.state === "error" || effectiveSnap?.lastError) {
      const code = effectiveSnap.bootstrapError || effectiveSnap.lastError || "";
      const message = (effectiveSnap.bootstrapError && RELAY_ERROR_MESSAGES[effectiveSnap.bootstrapError])
        || (effectiveSnap.lastError && RELAY_ERROR_MESSAGES[effectiveSnap.lastError])
        || (effectiveSnap.state === "connecting" ? `本机中继连接异常：${code}` : formatRelayDetail(effectiveSnap));
      setRelayFeedback(message, "alert", code);
      return;
    }
    if (effectiveSnap?.state === "connecting" || effectiveSnap?.state === "reconnecting") {
      setRelayFeedback("已发起本机中继连接，正在等待握手确认…");
      return;
    }
    if (effectiveSnap?.enabled === false || effectiveSnap?.state === "disabled") {
      setRelayFeedback("本机中继当前未启用，请先打开上方开关。", "alert", "disabled");
      return;
    }
    setRelayFeedback((effectiveSnap ? formatRelayDetail(effectiveSnap) : "") || "已完成本机中继检测。");
  }

  function paintRelayRefreshAuthResult(rawReply, snap) {
    const reply = unwrapRuntimeMessage(rawReply);
    if (reply?.ok === false) {
      const errCode = clampText(reply?.code, 64) || (reply?.state === "revoked" ? "device_revoked" : "");
      if (errCode === "device_revoked" || reply?.state === "revoked" || snap?.state === "revoked") {
        setRelayFeedback(RELAY_ERROR_MESSAGES.device_revoked, "alert", "device_revoked");
        return;
      }
      const replyError = clampText(reply?.error, 200);
      const resolvedError = (replyError && replyError === errCode && RELAY_ERROR_MESSAGES[errCode])
        ? RELAY_ERROR_MESSAGES[errCode]
        : replyError;
      setRelayFeedback(
        resolvedError || RELAY_ERROR_MESSAGES[errCode] || "刷新登录身份失败，请稍后重试。",
        "alert",
        errCode,
      );
      return;
    }
    const effectiveSnap = snap || sanitizeRelaySnapshot(rawReply);
    if (!reply && !effectiveSnap) {
      setRelayFeedback("无法联系扩展后台，刷新登录身份失败，请稍后重试。", "alert", "runtime_error");
      return;
    }
    if (effectiveSnap?.state === "revoked") {
      setRelayFeedback(RELAY_ERROR_MESSAGES.device_revoked, "alert", "device_revoked");
      return;
    }
    if (effectiveSnap?.connected === true && effectiveSnap.isAuthLeader === true) {
      setRelayFeedback("已识别公司网关登录，当前浏览器已升级为主认证浏览器。", "ok");
      return;
    }
    if (effectiveSnap?.connected === true && effectiveSnap.mode === "waiting") {
      setRelayFeedback("仍未检测到公司网关登录，请先点击「打开管理台 / 登录」完成登录后再重试。", "alert", "auth_required");
      return;
    }
    if (effectiveSnap?.connected === true) {
      setRelayFeedback("已刷新身份状态，本机中继在线。", "ok");
      return;
    }
    setRelayFeedback(
      effectiveSnap && effectiveSnap.state !== "connecting"
        ? formatRelayDetail(effectiveSnap)
        : "本机中继尚未在线，请先重新连接后再刷新身份。",
      "alert",
      effectiveSnap?.bootstrapError || effectiveSnap?.lastError || "relay_not_connected",
    );
  }

  async function runRelayButton(button, work) {
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      await work();
    } finally {
      button.disabled = false;
      if (!destroyed) syncRelayChrome(lastRelaySnapshot);
    }
  }

  function applyRelayBadgeTone(state) {
    if (!relayStateBadge) return;
    relayStateBadge.dataset.state = state || "unknown";
    if (state === "connected") {
      relayStateBadge.style.color = "var(--ok)";
      relayStateBadge.style.background = "var(--bg)";
    } else if (state === "revoked" || state === "error") {
      relayStateBadge.style.color = "var(--danger)";
      relayStateBadge.style.background = "var(--bg)";
    } else if (state === "disabled" || state === "disconnected") {
      relayStateBadge.style.color = "var(--muted)";
      relayStateBadge.style.background = "var(--bg)";
    } else {
      relayStateBadge.style.color = "";
      relayStateBadge.style.background = "";
    }
  }

  function clearStaleQuickConnectRelayStatus() {
    if (quickConnectInFlight || quickStatusLocked || quickConnectViaRelay) return;
    if (status?.textContent !== QUICK_CONNECT_RELAY) return;
    const quickText = String(quickStatus?.textContent || "");
    const replacement = quickText && quickText !== QUICK_CONNECT_RELAY ? quickText : QUICK_CONNECT_IDLE;
    setStatus(replacement, quickStatus?.dataset.tone || "");
  }

  function dropQuickConnectRelayIfUnready(snapshot) {
    const relayReady = Boolean(snapshot && isRelayReadyForTasks(snapshot));
    if (!relayReady) quickConnectViaRelay = false;
    if (quickConnectInFlight) return;
    applyQuickConnectChrome(lastConfig);
    if (!relayReady) clearStaleQuickConnectRelayStatus();
  }

  function renderRelayStatus(rawSnapshot, { seq = null } = {}) {
    if (seq !== null && seq !== relayStatusSeq) return;
    const snapshot = sanitizeRelaySnapshot(rawSnapshot);
    if (recoveryLine) {
      const hint = RECOVERY_HINTS.get(snapshot?.gatewayRecovery);
      text(recoveryLine, hint || "");
      recoveryLine.hidden = !hint;
    }
    if (!snapshot) {
      if (lastRelaySnapshot) {
        dropQuickConnectRelayIfUnready(null);
        return;
      }
      applyRelayBadgeTone("disabled");
      text(relayStateBadge, "未启用");
      text(relayMetaLine, "当前角色：直连模式 · 上行模式：直连 · 已聚合浏览器：0");
      text(relayRoleLine, "当前角色：直连模式");
      text(relayUpstreamLine, "当前上行模式：直连");
      text(relayBrowsersLine, "已聚合浏览器：0");
      text(relayIdentityLine, `本机设备：${fallbackDeviceName || "—"} · 账号槽位：${fallbackAccountSlot || "—"}`);
      text(relayDetailLine, formatRelayDetail({ state: "disabled" }));
      if (relayEnabledInput && !relayToggleInFlight) relayEnabledInput.checked = false;
      if (relayLeaderPanel) relayLeaderPanel.hidden = true;
      if (relayFollowerPanel) relayFollowerPanel.hidden = false;
      syncRelayChrome(null);
      dropQuickConnectRelayIfUnready(null);
      return;
    }
    if (lastRelaySnapshot?.state === "revoked" && snapshot.state !== "revoked" && activeRevokedState(lastConfig)) {
      return;
    }
    if (seq === null) {
      relayStatusSeq += 1;
    }

    lastRelaySnapshot = snapshot;
    relaySnapshotSeq += 1;
    const stateLabel = formatRelayStateLabel(snapshot.state);
    const roleLabel = formatRelayRoleLabel(snapshot);
    const upstreamLabel = formatRelayUpstreamModeLabel(snapshot);
    const displayDeviceName = snapshot.deviceName || fallbackDeviceName || "—";
    const displayAccountSlot = snapshot.accountSlot || fallbackAccountSlot || "—";

    applyRelayBadgeTone(snapshot.state);
    text(relayStateBadge, stateLabel);
    text(relayMetaLine, `当前角色：${roleLabel} · 上行模式：${upstreamLabel} · 已聚合浏览器：${snapshot.browserCount}`);
    text(relayRoleLine, `当前角色：${roleLabel}`);
    text(relayUpstreamLine, `当前上行模式：${upstreamLabel}`);
    text(relayBrowsersLine, `已聚合浏览器：${snapshot.browserCount}`);
    text(relayIdentityLine, `本机设备：${displayDeviceName} · 账号槽位：${displayAccountSlot}`);
    text(relayDetailLine, formatRelayDetail(snapshot));

    if (relayEnabledInput && !relayToggleInFlight) {
      relayEnabledInput.checked = snapshot.enabled === true;
    }

    const isLeader = snapshot.connected && snapshot.isAuthLeader;
    if (relayLeaderPanel) relayLeaderPanel.hidden = !isLeader;
    if (isLeader) {
      if (relayFeedback?.dataset.code === "auth_required" || relayFeedback?.dataset.code === "waiting") {
        setRelayFeedback("");
      }
    } else {
      clearPairCodeDisplay();
      clearBatchTicketDisplay();
    }
    if (relayFollowerPanel) relayFollowerPanel.hidden = snapshot.connected === true;
    syncRelayChrome(snapshot);
    dropQuickConnectRelayIfUnready(snapshot);
  }

  async function sendRelayMessage(message) {
    try {
      if (typeof relay?.sendMessage === "function") return await relay.sendMessage(message);
      const send = getChrome()?.runtime?.sendMessage;
      if (typeof send !== "function") return null;
      return await send(message);
    } catch (error) {
      return { ok: false, code: "runtime_error", error: error?.message || String(error) };
    }
  }

  async function refreshRelayStatus() {
    const seq = ++relayStatusSeq;
    const response = await sendRelayMessage({ type: "pl.relay.status" });
    if (destroyed || seq !== relayStatusSeq) return lastRelaySnapshot;
    renderRelayStatus(response, { seq });
    return lastRelaySnapshot;
  }

  function renderAccount(identity) {
    if (!account) return;
    const scope = formatAccountScope(identity);
    if (scope) {
      account.hidden = false;
      text(account, `当前账号：${scope}`);
    } else {
      account.hidden = true;
      text(account, "当前账号：—");
    }
  }

  function showCatalog(result) {
    if (result?.shellVersion) {
      knownVersion = result.shellVersion;
      text(version, `当前插件 ${versionLabel(knownVersion)}`);
    }
    if (result?.mode === "local" || result?.code === "auth_required") renderAccount(null);
    else if (result?.identity) renderAccount(result.identity);
    text(count, `已同步工作流：${countVisibleRemoteFlows(result)}`);
    const alert = result?.code === "auth_required"
      || result?.code === "permission_required"
      || result?.code === "cross_site_forbidden"
      || result?.ok === false;
    setStatus(catalogMessage(result, knownVersion, { unlocked }), alert ? "alert" : "");
    if (opsLink && result?.code === "auth_required") opsLink.hidden = !opsLink.getAttribute("href");
    renderUpdateBox(result?.shellUpdate, result?.shellVersion || knownVersion);
    syncQuickConnectFromCatalog(result);
  }

  function showIndustryOptions(selected) {
    if (!industrySelect) return;
    // The saved code can be valid even before the list is loaded or when the gateway is offline.
    const choices = new Map(industryLabels);
    for (const code of [savedIndustry, selected]) {
      if (code && !choices.has(code)) choices.set(code, `行业代码 ${code}`);
    }
    industrySelect.options.length = 1;
    for (const [code, label] of choices) {
      const option = doc.createElement("option");
      option.value = code;
      option.textContent = label;
      industrySelect.append(option);
    }
    industrySelect.value = selected;
  }

  function renderIndustry(current) {
    if (!industrySelect || !loadIndustriesButton) return;
    const gateway = current?.enabled ? current.baseUrl || "" : "";
    const code = String(current?.industryCode ?? "").trim();
    if (industryGateway !== gateway || savedIndustry !== code) {
      if (industryGateway !== gateway) industryLabels.clear();
      industryGateway = gateway;
      savedIndustry = code;
      showIndustryOptions(code);
    }
    loadIndustriesButton.disabled = !gateway || typeof flowRelease.listIndustries !== "function";
  }

  loadIndustriesButton?.addEventListener("click", async () => {
    if (loadIndustriesButton.disabled || !industrySelect) return;
    const gateway = industryGateway;
    loadIndustriesButton.disabled = true;
    text(industryHint, "正在加载可用行业…");
    try {
      const rows = await flowRelease.listIndustries();
      if (destroyed || gateway !== industryGateway) return;
      const choices = new Map();
      for (const item of rows) {
        const code = String(item?.code ?? "").trim();
        if (code) choices.set(code, String(item.label || code));
      }
      industryLabels = choices;
      showIndustryOptions(industrySelect.value);
      text(industryHint, choices.size
        ? "选择与 Bot 工作台相同的行业，再点「保存设备标识」。"
        : "当前账号没有可选行业，已保留原设置。");
    } catch (error) {
      if (!destroyed && gateway === industryGateway) text(industryHint, error?.message || "行业加载失败，请确认网关已登录后重试。");
    } finally {
      if (!destroyed && gateway === industryGateway) loadIndustriesButton.disabled = false;
    }
  });

  function renderDeviceIdentity(current) {
    renderIndustry(current);
    fallbackDeviceName = clampText(current?.deviceName, 80);
    fallbackAccountSlot = clampText(current?.accountSlot, 80);
    if (deviceNameInput && doc?.activeElement !== deviceNameInput) {
      deviceNameInput.value = current?.deviceName || "";
    }
    if (accountSlotInput && doc?.activeElement !== accountSlotInput) {
      accountSlotInput.value = current?.accountSlot || "";
    }
    if (pollingInput && doc?.activeElement !== pollingInput) {
      pollingInput.checked = current?.taskPollingEnabled === true;
    }
    if (relayIdentityLine) {
      const displayDeviceName = lastRelaySnapshot?.deviceName || fallbackDeviceName || "—";
      const displayAccountSlot = lastRelaySnapshot?.accountSlot || fallbackAccountSlot || "—";
      text(relayIdentityLine, `本机设备：${displayDeviceName} · 账号槽位：${displayAccountSlot}`);
    }
  }

  async function sendFlowTask(type, extra) {
    const message = extra && typeof extra === "object" ? { type, ...extra } : { type };
    try {
      // app.js 的 flowTasks.pollNow 不转发参数；带 waitForInFlight 时必须把完整消息交给 runtime。
      const passThroughPoll = type === "pl.flowTasks.pollNow"
        && typeof flowTasks?.pollNow === "function"
        && !(extra && typeof extra === "object");
      if (passThroughPoll) return await flowTasks.pollNow();
      if (type === "pl.flowTasks.status" && typeof flowTasks?.status === "function") return await flowTasks.status();
      const send = getChrome()?.runtime?.sendMessage;
      if (typeof send !== "function") {
        return { ok: false, code: "runtime_unavailable", error: "无法联系扩展后台任务通道，请重新加载扩展后再试。" };
      }
      return await send(message);
    } catch (error) {
      return {
        ok: false,
        code: "runtime_error",
        error: clampText(error?.message || String(error || ""), 160) || "无法联系扩展后台任务通道，请重新加载扩展后再试。",
      };
    }
  }

  async function refreshPoller() {
    const raw = await sendFlowTask("pl.flowTasks.status");
    pollerChecked = true;
    const parsed = unwrapRuntimeMessage(raw);
    if (parsed && typeof parsed === "object" && parsed.ok !== false && parsed.state) {
      lastPollerStatus = parsed;
    } else if (raw?.ok === false || raw == null) {
      const errCode = clampText(raw?.code || raw?.error || "", 120) || "runtime_error";
      lastPollerStatus = { state: "error", code: errCode, lastError: errCode, panelSynthesized: true };
    }
    if (isDeviceRevoked(lastConfig, lastPollerStatus)) {
      text(pollerLine, REVOKED_POLLER_TEXT);
      applyDeviceLifecycle(lastConfig);
      if (!quickConnectInFlight) applyQuickConnectChrome(lastConfig);
      return;
    }
    text(pollerLine, formatPollerStatus(raw));
    applyDeviceLifecycle(lastConfig);
    if (!quickConnectInFlight) applyQuickConnectChrome(lastConfig);
  }

  function renderConnection(current) {
    lastConfig = current || null;
    const enabled = Boolean(current?.enabled);
    unlocked = current?.lockedByPackagedDefaults !== true;
    knownVersion = current?.shellVersion || knownVersion;
    renderDeviceIdentity(current);
    text(version, knownVersion ? `当前插件 ${versionLabel(knownVersion)}` : "当前插件版本：—");
    text(mode, enabled ? "远程受控" : (unlocked ? "待连接网关" : "本地模式"));
    text(base, `网关地址：${current?.baseUrl || "—"}`);
    text(device, `设备 ID：${current?.deviceId || "—"}`);
    renderAccount(enabled ? current?.identity : null);
    text(keys, keyLabel(current));
    if (localGuide) localGuide.hidden = enabled || unlocked;
    if (devForm) devForm.hidden = !unlocked;
    if (disconnectButton) disconnectButton.hidden = !unlocked || !enabled;
    if (baseInput && doc?.activeElement !== baseInput) {
      const next = current?.baseUrl || "";
      if (baseInput.value === savedBase || baseInput.value === "") baseInput.value = next;
      savedBase = next;
    } else {
      savedBase = current?.baseUrl || "";
    }
    const opsUrl = String(current?.opsUrl || "").trim() || draftOpsUrl(baseInput?.value);
    if (opsLink) {
      if (opsUrl) {
        opsLink.href = opsUrl;
        opsLink.hidden = false;
      } else {
        opsLink.hidden = true;
        opsLink.removeAttribute("href");
      }
    }
    applyDeviceLifecycle(current);
    applyQuickConnectChrome(current);
  }

  async function showStatus({ keepStatus = false } = {}) {
    await loadStoredRevokedState();
    const manifestVersion = typeof getChrome()?.runtime?.getManifest === "function"
      ? String(getChrome().runtime.getManifest()?.version || "").trim()
      : "";
    if (typeof flowRelease.getStatus !== "function") {
      knownVersion = manifestVersion;
      text(version, knownVersion ? `当前插件 ${versionLabel(knownVersion)}` : "当前插件版本：—");
      text(mode, "待连接网关");
      if (localGuide) localGuide.hidden = typeof flowRelease.connectGateway === "function";
      if (devForm) devForm.hidden = typeof flowRelease.connectGateway !== "function";
      await Promise.all([refreshPoller(), refreshRelayStatus()]);
      return;
    }
    const current = await flowRelease.getStatus();
    renderConnection({ ...current, shellVersion: current?.shellVersion || manifestVersion });
    await Promise.all([refreshPoller(), refreshRelayStatus()]);
    const snapshot = getActiveRemoteCatalogSnapshot();
    if (snapshot?.mode === "remote") {
      if (keepStatus) {
        text(count, `已同步工作流：${countVisibleRemoteFlows(snapshot)}`);
        renderUpdateBox(snapshot.shellUpdate, snapshot.shellVersion || knownVersion);
      } else showCatalog(snapshot);
    } else {
      text(count, "已同步工作流：0");
      renderUpdateBox(null, knownVersion);
      if (!keepStatus && !current?.enabled && status && !status.textContent) {
        setStatus(catalogMessage({ mode: "local" }, knownVersion, { unlocked }));
      }
    }
  }

  async function refreshAfterChange(fallback) {
    await showStatus({ keepStatus: true });
    const catalog = await onCatalogRefresh?.();
    if (catalog) showCatalog(catalog);
    else if (fallback) setStatus(fallback);
    return catalog;
  }

  const handleBaseInput = () => {
    if (!opsLink) return;
    const opsUrl = draftOpsUrl(baseInput?.value) || String(lastConfig?.opsUrl || "").trim();
    if (opsUrl) {
      opsLink.href = opsUrl;
      opsLink.hidden = false;
    } else {
      opsLink.hidden = true;
      opsLink.removeAttribute("href");
    }
  };
  baseInput?.addEventListener("input", handleBaseInput);

  const handleCatalogEvent = event => {
    if (event.detail) showCatalog(event.detail);
  };
  doc?.addEventListener("pagelens-flow-catalog", handleCatalogEvent);

  const storageEvents = getChrome()?.storage?.onChanged;
  const handleStorageChanged = (changes, areaName) => {
    if (destroyed || areaName !== "local") return;
    if (changes?.[FLOW_TASK_STORAGE_KEYS.status]?.newValue) {
      const next = changes[FLOW_TASK_STORAGE_KEYS.status].newValue;
      const parsed = unwrapRuntimeMessage(next);
      if (parsed && typeof parsed === "object") lastPollerStatus = parsed;
      text(pollerLine, isDeviceRevoked(lastConfig, lastPollerStatus) ? REVOKED_POLLER_TEXT : formatPollerStatus(next));
      applyDeviceLifecycle(lastConfig);
      if (!quickConnectInFlight) applyQuickConnectChrome(lastConfig);
    }
    if (changes && Object.hasOwn(changes, FLOW_RELEASE_STORAGE_KEYS.revokedState)) {
      storedRevokedState = asRevokedState(changes[FLOW_RELEASE_STORAGE_KEYS.revokedState]?.newValue);
      applyDeviceLifecycle(lastConfig);
      if (storedRevokedState) {
        renderRelayStatus({
          ...(lastRelaySnapshot || {}),
          state: "revoked",
          enabled: false,
          connected: false,
          lastError: clampText(storedRevokedState.reason, 160) || "device_revoked",
        });
      }
    }
    if (!changes || !Object.hasOwn(changes, RELAY_STATUS_STORAGE_KEY)) return;
    const prevConnected = lastRelaySnapshot?.connected === true;
    renderRelayStatus(changes[RELAY_STATUS_STORAGE_KEY]?.newValue);
    if ((lastRelaySnapshot?.connected === true) !== prevConnected) {
      void refreshPoller();
    }
  };
  if (typeof storageEvents?.addListener === "function") {
    storageEvents.addListener(handleStorageChanged);
  }

  const runtimeEvents = getChrome()?.runtime?.onMessage;
  const handleRuntimeMessage = (message) => {
    if (destroyed || message?.type !== FLOW_RELEASE_MESSAGES.DEVICE_REVOKED) return;
    const incoming = asRevokedState(message.revokedState) || asRevokedState(message);
    storedRevokedState = incoming || {
      revoked: true,
      reason: clampText(message?.reason || message?.error || "", 120) || "device_revoked",
      gatewayBase: String(message?.gatewayBase || lastConfig?.baseUrl || "").trim(),
    };
    applyDeviceLifecycle(lastConfig);
    renderRelayStatus({
      ...(lastRelaySnapshot || {}),
      state: "revoked",
      enabled: false,
      connected: false,
      lastError: clampText(storedRevokedState.reason, 160) || "device_revoked",
    });
  };
  if (typeof runtimeEvents?.addListener === "function") {
    runtimeEvents.addListener(handleRuntimeMessage);
  }

  relayEnabledInput?.addEventListener("change", async () => {
    if (relayEnabledInput.disabled) return;
    const nextEnabled = relayEnabledInput.checked === true;
    if (nextEnabled && relayDrawer) relayDrawer.open = true;
    relayToggleInFlight = true;
    relayEnabledInput.disabled = true;
    setRelayFeedback(nextEnabled ? "正在启用本机多浏览器中继…" : "正在关闭本机多浏览器中继…");
    try {
      if (nextEnabled) await requestNativeMessagingAccess();
      const raw = await sendRelayMessage({ type: "pl.relay.setEnabled", enabled: nextEnabled });
      const unwrapped = unwrapRuntimeMessage(raw);
      if (!unwrapped || unwrapped.ok === false) {
        relayToggleInFlight = false;
        relayEnabledInput.checked = !nextEnabled;
        const isRevoked = unwrapped?.state === "revoked" || unwrapped?.code === "device_revoked";
        if (isRevoked) {
          const { ok: _ok, error: _error, value: _value, ...rest } = unwrapped || {};
          renderRelayStatus({
            ...rest,
            state: "revoked",
            enabled: false,
            connected: false,
            lastError: "device_revoked",
          });
        }
        const rawCode = clampText(unwrapped?.code, 64);
        const errCode = rawCode || (isRevoked ? "device_revoked" : "");
        const errorText = clampText(unwrapped?.error, 200);
        const message = isRevoked
          ? (!rawCode ? RELAY_ERROR_MESSAGES.device_revoked : (errorText && errorText !== "device_revoked" ? errorText : RELAY_ERROR_MESSAGES.device_revoked))
          : (errorText || RELAY_ERROR_MESSAGES[errCode] || "切换本机中继开关失败。");
        setRelayFeedback(message, "alert", errCode);
        return;
      }
      if (!nextEnabled) {
        clearPairCodeDisplay();
        clearBatchTicketDisplay();
      }
      relayToggleInFlight = false;
      renderRelayStatus(unwrapped);
      await Promise.all([refreshRelayStatus(), refreshPoller()]);
      if (nextEnabled && isRelayReadyForTasks(lastRelaySnapshot) && !pollerBlocksQuickConnect(lastPollerStatus)) {
        presentQuickConnectRelay();
      }
      paintRelayToggleResult(nextEnabled);
    } catch (error) {
      relayToggleInFlight = false;
      relayEnabledInput.checked = !nextEnabled;
      setRelayFeedback(error?.message || "切换本机中继开关失败。", "alert");
    } finally {
      relayToggleInFlight = false;
      if (lastRelaySnapshot) {
        relayEnabledInput.checked = lastRelaySnapshot.state === "revoked"
          ? false
          : lastRelaySnapshot.enabled === true;
      }
      relayEnabledInput.disabled = false;
    }
  });

  createPairCodeButton?.addEventListener("click", async () => {
    if (createPairCodeButton.disabled) return;
    createPairCodeButton.disabled = true;
    setRelayFeedback("正在生成 8 位浏览器配对码…");
    try {
      const raw = await sendRelayMessage({ type: "pl.relay.createPairCode" });
      const result = unwrapRuntimeMessage(raw);
      if (!result || result.ok !== true || !clampText(result.code, 32)) {
        const errCode = clampText(result?.code, 64);
        setRelayFeedback(
          clampText(result?.error, 200) || RELAY_ERROR_MESSAGES[errCode] || "生成 8 位配对码失败。",
          "alert",
          errCode,
        );
        return;
      }
      activePairCode = clampText(result.code, 32);
      const rawExpiresAt = Number(result.expiresAt);
      const rawTtlMs = Number(result.ttlMs);
      pairCodeExpiresAt = Number.isFinite(rawExpiresAt) && rawExpiresAt > 0
        ? rawExpiresAt
        : getNow() + (Number.isFinite(rawTtlMs) && rawTtlMs > 0 ? rawTtlMs : 120_000);
      text(pairCodeValue, activePairCode);
      if (pairCodeBox) pairCodeBox.hidden = false;
      clearPairCodeTimer();
      updatePairCodeCountdown();
      if (pairCodeExpiresAt > getNow()) {
        pairCodeTimer = setIntervalFn(updatePairCodeCountdown, 1000);
        if (typeof pairCodeTimer?.unref === "function") pairCodeTimer.unref();
      }
      setRelayFeedback("已生成 8 位配对码，请在 120 秒内于从节点浏览器输入。", "ok");
    } catch (error) {
      setRelayFeedback(error?.message || "生成 8 位配对码失败。", "alert");
    } finally {
      createPairCodeButton.disabled = false;
    }
  });

  copyPairCodeButton?.addEventListener("click", async () => {
    if (!activePairCode || pairCodeBox?.dataset.expired === "true") return;
    const copied = await copyToClipboard(activePairCode);
    setRelayFeedback(
      copied ? "已复制 8 位浏览器配对码。" : "复制失败，请手动选中配对码复制。",
      copied ? "ok" : "alert",
    );
  });

  createBatchTicketButton?.addEventListener("click", async () => {
    if (createBatchTicketButton.disabled) return;
    createBatchTicketButton.disabled = true;
    setRelayFeedback("正在生成批量接入票据…");
    try {
      const raw = await sendRelayMessage({ type: "pl.relay.createBatchTicket" });
      const result = unwrapRuntimeMessage(raw);
      if (!result || result.ok !== true || !clampText(result.ticket, 128)) {
        const errCode = clampText(result?.code, 64);
        setRelayFeedback(
          clampText(result?.error, 200) || RELAY_ERROR_MESSAGES[errCode] || "生成批量接入票据失败。",
          "alert",
          errCode,
        );
        return;
      }
      activeBatchTicket = clampText(result.ticket, 128);
      const rawMaxUses = Number(result.maxUses);
      activeBatchTicketMaxUses = Number.isFinite(rawMaxUses) && rawMaxUses > 0 ? Math.floor(rawMaxUses) : 10;
      const rawExpiresAt = Number(result.expiresAt);
      batchTicketExpiresAt = Number.isFinite(rawExpiresAt) && rawExpiresAt > 0 ? rawExpiresAt : getNow() + 600_000;
      text(batchTicketValue, activeBatchTicket);
      if (batchTicketBox) batchTicketBox.hidden = false;
      clearBatchTicketTimer();
      updateBatchTicketCountdown();
      if (batchTicketExpiresAt > getNow()) {
        batchTicketTimer = setIntervalFn(updateBatchTicketCountdown, 1000);
        if (typeof batchTicketTimer?.unref === "function") batchTicketTimer.unref();
      }
      setRelayFeedback("已生成批量接入票据，可供多个指纹浏览器零登录接入。", "ok");
    } catch (error) {
      setRelayFeedback(error?.message || "生成批量接入票据失败。", "alert");
    } finally {
      createBatchTicketButton.disabled = false;
    }
  });

  copyBatchTicketButton?.addEventListener("click", async () => {
    if (!activeBatchTicket || batchTicketBox?.dataset.expired === "true") return;
    const copied = await copyToClipboard(activeBatchTicket);
    setRelayFeedback(
      copied ? "已复制批量接入票据。" : "复制失败，请手动选中票据复制。",
      copied ? "ok" : "alert",
    );
  });

  async function submitRelayPair() {
    if (!relayPairButton || relayPairButton.disabled || relayPairInFlight) return;
    const input = clampText(relayPairInput?.value, 128);
    if (!input) {
      setRelayFeedback("请先输入主认证浏览器生成的 8 位配对码。", "alert", "invalid_pair_input");
      relayPairInput?.focus?.();
      return;
    }
    if (!RELAY_PAIR_CODE_RE.test(input) && !RELAY_PAIR_TICKET_RE.test(input)) {
      setRelayFeedback("配对码格式不正确。请粘贴主浏览器生成的 8 位配对码（区分大小写）或 43 位批量票据。", "alert", "invalid_pair_input");
      relayPairInput?.focus?.();
      return;
    }
    relayPairInFlight = true;
    relayPairButton.disabled = true;
    if (relayPairInput) relayPairInput.disabled = true;
    setRelayFeedback("正在零登录接入本机中继…");
    try {
      const payload = input.length >= 24
        ? { type: "pl.relay.pair", ticket: input }
        : { type: "pl.relay.pair", code: input };
      const raw = await sendRelayMessage(payload);
      const result = unwrapRuntimeMessage(raw);
      if (!result || result.ok !== true) {
        const errCode = clampText(result?.code, 64);
        const locked = errCode === "pair_locked" || Number(result?.status) === 429;
        const message = clampText(result?.error, 200)
          || RELAY_ERROR_MESSAGES[errCode]
          || (locked ? RELAY_ERROR_MESSAGES.pair_locked : "接入本机中继失败，请检查配对码后重试。");
        setRelayFeedback(message, "alert", locked ? "pair_locked" : errCode);
        return;
      }
      if (relayPairInput) relayPairInput.value = "";
      if (result.status && typeof result.status === "object") {
        renderRelayStatus(result.status);
      }
      await Promise.all([refreshRelayStatus(), refreshPoller()]);
      setRelayFeedback(
        lastRelaySnapshot?.connected
          ? "已零登录接入本机中继并上线，可直接接收 Bot 任务。"
          : "配对成功，正在连接本机中继并同步状态…",
        "ok",
      );
    } catch (error) {
      setRelayFeedback(error?.message || "接入本机中继失败。", "alert");
    } finally {
      relayPairInFlight = false;
      const revoked = lastRelaySnapshot?.state === "revoked";
      if (relayPairButton) relayPairButton.disabled = revoked;
      if (relayPairInput) relayPairInput.disabled = revoked;
    }
  }

  relayPairButton?.addEventListener("click", () => {
    void submitRelayPair();
  });
  relayPairInput?.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submitRelayPair();
    }
  });

  installGuideSummary?.addEventListener("click", (event) => {
    if (event?.defaultPrevented) return;
    if (installGuide.open) {
      const currentKey = installGuideFailureKey(lastRelaySnapshot) || installGuideAutoKey;
      if (currentKey) installGuideAutoKey = currentKey;
      installGuideUserCollapsed = true;
      return;
    }
    installGuideUserCollapsed = false;
  });

  installGuide?.addEventListener("toggle", () => {
    if (installGuideSyncing) return;
    if (!installGuide.open) {
      const currentKey = installGuideFailureKey(lastRelaySnapshot) || installGuideAutoKey;
      if (currentKey) {
        installGuideAutoKey = currentKey;
        installGuideUserCollapsed = true;
      }
      return;
    }
    installGuideUserCollapsed = false;
  });

  grantNativeButton?.addEventListener("click", () => {
    void runRelayButton(grantNativeButton, async () => {
      setRelayFeedback("正在请求 nativeMessaging 权限并启动本机中继…");
      try {
        await requestNativeMessagingAccess();
        const raw = await sendRelayMessage({
          type: "pl.relay.connect",
          forceBootstrap: !lastRelaySnapshot?.hasBrowserToken,
          forceReconnect: true,
        });
        const snap = await refreshRelayStatus();
        if (!destroyed) paintRelayConnectResult(raw, snap, { isGrant: true });
      } catch (error) {
        if (!destroyed) {
          setRelayFeedback(clampText(error?.message, 200) || "授权并启动本机中继失败，请稍后重试。", "alert", "runtime_error");
        }
      }
    });
  });

  retryConnectButton?.addEventListener("click", () => {
    void runRelayButton(retryConnectButton, async () => {
      setRelayFeedback("正在重新检测本机中继…");
      try {
        const raw = await sendRelayMessage({ type: "pl.relay.connect", forceReconnect: true });
        const snap = await refreshRelayStatus();
        if (!destroyed) paintRelayConnectResult(raw, snap, { isGrant: false });
      } catch (error) {
        if (!destroyed) {
          setRelayFeedback(clampText(error?.message, 200) || "重新检测本机中继失败，请稍后重试。", "alert", "runtime_error");
        }
      }
    });
  });

  refreshAuthButton?.addEventListener("click", () => {
    void runRelayButton(refreshAuthButton, async () => {
      setRelayFeedback("正在刷新登录身份…");
      try {
        const raw = await sendRelayMessage({ type: "pl.relay.refreshAuth" });
        const snap = await refreshRelayStatus();
        if (!destroyed) paintRelayRefreshAuthResult(raw, snap);
      } catch (error) {
        if (!destroyed) {
          setRelayFeedback(clampText(error?.message, 200) || "刷新登录身份失败，请稍后重试。", "alert", "runtime_error");
        }
      }
    });
  });

  copyInstallCmdButton?.addEventListener("click", async () => {
    const command = currentInstallCommand();
    text(installCmdNode, command);
    const copied = await copyToClipboard(command);
    setRelayFeedback(
      copied ? "已复制本机中继安装命令。" : "复制失败，请手动选中安装命令复制。",
      copied ? "ok" : "alert",
    );
  });

  function isDirectPollingReady(current = lastConfig) {
    if (!current?.enabled) return false;
    if (current.revoked === true || current.revokedState?.revoked === true) return false;
    if (isDeviceRevoked(current)) return false;
    if (!pollerChecked && !lastPollerStatus) return false;
    if (pollerBlocksQuickConnect(lastPollerStatus)) return false;
    if (current.taskPollingEnabled === true) return true;
    return isRelayReadyForTasks(lastRelaySnapshot);
  }

  function deviceNeedsRecovery(current = lastConfig) {
    if (current?.revoked === true) return true;
    if (current?.revokedState?.revoked === true) return true;
    return isDeviceRevoked(current);
  }

  function isLoginFailure(result) {
    if (!result || typeof result !== "object" || result.ok === true) return false;
    const code = String(result.code || "");
    const status = Number(result.status ?? result.httpStatus);
    const message = String(result.message || result.error || "");
    if (code === "auth_required" || status === 401) return true;
    return /未登录|尚未登录|请先登录|请登录|需要登录|login/i.test(message);
  }

  function quickConnectBaseUrl() {
    if (unlocked) {
      const typed = String(baseInput?.value || "").trim();
      if (typed) return typed;
    }
    const saved = String(lastConfig?.baseUrl || "").trim();
    if (saved) return saved;
    return unlocked ? "" : String(baseInput?.value || "").trim();
  }

  function revealOpsLink(baseUrl) {
    const opsUrl = draftOpsUrl(baseUrl)
      || String(lastConfig?.opsUrl || "").trim()
      || draftOpsUrl(lastConfig?.baseUrl)
      || draftOpsUrl(baseInput?.value);
    if (opsLink && opsUrl) {
      opsLink.href = opsUrl;
      opsLink.hidden = false;
    }
    return opsUrl;
  }

  function quickConnectSuccessText(node) {
    return /已一键连接|已通过本机中继连接/.test(String(node?.textContent || ""));
  }

  function pollerAdvancedClean(poller, baseline) {
    if (!poller || typeof poller !== "object") return false;
    if (isPollAuthFailure(poller) || isPollRevoked(poller) || pollerBlocksQuickConnect(poller)) return false;
    if (pollErrorText(poller.lastError).trim()) return false;
    if (Number(poller.lastSuccessAt) > 0 && Number(poller.lastSuccessAt) !== baseline) return true;
    const state = String(poller.state || "");
    if (state !== "idle" && state !== "running" && state !== "relay_connected") return false;
    return (Number(poller.lastPollAt) || 0) > baseline;
  }

  function reconcilePollerQuickConnect(poller = lastPollerStatus) {
    if (isPollAuthFailure(poller)) {
      const statusStale = quickConnectSuccessText(status);
      const quickStale = quickConnectSuccessText(quickStatus) || quickStatus?.dataset.tone === "ok";
      const connected = quickConnect?.dataset.connected === "true";
      const waiting = quickConnectAwaitingConfirmation
        || /正在等待轮询确认登录状态/.test(String(quickStatus?.textContent || ""))
        || /正在等待轮询确认登录状态/.test(String(status?.textContent || ""));
      if (statusStale || quickStale || connected || waiting) {
        quickConnectAwaitingConfirmation = false;
        presentQuickConnectAlert(PASSIVE_LOGIN);
        revealOpsLink();
        return;
      }
      revealOpsLink();
      return;
    }
    if (quickConnectAwaitingConfirmation && pollerAdvancedClean(poller, quickConnectPendingBaseline)) {
      quickConnectAwaitingConfirmation = false;
      quickStatusLocked = false;
    }
  }

  function applyQuickConnectChrome(current = lastConfig) {
    if (!quickConnectInFlight) reconcilePollerQuickConnect(lastPollerStatus);
    const relayHealthy = isRelayReadyForTasks(lastRelaySnapshot);
    if (!relayHealthy) quickConnectViaRelay = false;
    // Poller and daemon notifications arrive independently, including when the
    // panel was closed during recovery. Clear only obsolete login guidance.
    if (relayHealthy && !quickConnectInFlight && lastPollerStatus?.state === "relay_connected"
        && !pollerBlocksQuickConnect(lastPollerStatus) && !isDeviceRevoked(current, lastPollerStatus)) {
      quickConnectViaRelay = true;
      if ([QUICK_CONNECT_LOGIN, PASSIVE_LOGIN].includes(quickStatus?.textContent)) quickStatusLocked = false;
      if ([QUICK_CONNECT_LOGIN, PASSIVE_LOGIN].includes(status?.textContent)) setStatus(QUICK_CONNECT_RELAY, "ok");
    }
    if (quickStatusLocked || quickConnectInFlight) {
      if (quickConnect) {
        if (quickConnectAwaitingConfirmation) quickConnect.dataset.connected = "false";
        else delete quickConnect.dataset.connected;
      }
      if (quickConnectButton && !quickConnectInFlight && quickStatusLocked) text(quickConnectButton, QUICK_CONNECT_ACTION);
      return;
    }
    const relayReady = quickConnectViaRelay
      && relayHealthy
      && !isPollAuthFailure(lastPollerStatus)
      && !isPollRevoked(lastPollerStatus)
      && String(lastPollerStatus?.state || "") !== "error";
    const connected = relayReady || isDirectPollingReady(current);
    if (quickConnect) {
      if (connected) quickConnect.dataset.connected = "true";
      else delete quickConnect.dataset.connected;
    }
    if (quickConnectButton && !quickConnectInFlight) {
      text(quickConnectButton, connected ? QUICK_CONNECT_RECHECK : QUICK_CONNECT_ACTION);
    }
    if (!quickStatus) return;
    if (!connected && quickStatus.dataset.tone === "alert") return;
    text(quickStatus, connected ? (relayReady ? QUICK_CONNECT_RELAY : QUICK_CONNECT_OK) : QUICK_CONNECT_IDLE);
    if (connected) quickStatus.dataset.tone = "ok";
    else delete quickStatus.dataset.tone;
    if (!relayReady) clearStaleQuickConnectRelayStatus();
  }

  function syncQuickConnectFromCatalog(result) {
    if (quickConnectInFlight) return;
    if (result?.code === "auth_required" || result?.code === "permission_required" || result?.code === "cross_site_forbidden") {
      if (quickStatus?.dataset.tone === "alert") return;
      quickStatusLocked = true;
      if (quickConnect) delete quickConnect.dataset.connected;
      if (quickConnectButton) text(quickConnectButton, QUICK_CONNECT_ACTION);
      if (quickStatus) {
        text(quickStatus, QUICK_CONNECT_IDLE);
        delete quickStatus.dataset.tone;
      }
      return;
    }
    if (result && result.ok !== false && result.mode === "remote") {
      quickStatusLocked = false;
      if (!wakeDegradedPollerAfterCatalog(result)) void refreshPoller();
    }
    if (!quickStatusLocked) applyQuickConnectChrome(lastConfig);
  }

  /**
   * 目录同步成功说明网关可达且已登录。若轮询仍停在 auth_required / backoff / error /
   * permission_required，立刻重置退避并轮询一次，不让用户再等数分钟。
   */
  function wakeDegradedPollerAfterCatalog(result) {
    if (result?.ok !== true) return null;
    if (isDeviceRevoked(lastConfig, lastPollerStatus)) return null;
    if (!degradedPollerState(lastConfig, lastPollerStatus)) return null;
    if (pollerWakeInFlight) return pollerWakeInFlight;
    const run = (async () => {
      try {
        await sendFlowTask("pl.flowTasks.pollNow", { resetBackoff: true });
        await refreshPoller();
      } catch {
        /* 唤醒失败不影响目录同步结果；轮询会按原计划重试 */
      } finally {
        if (pollerWakeInFlight === run) pollerWakeInFlight = null;
      }
    })();
    pollerWakeInFlight = run;
    return run;
  }

  /** 是否应在侧栏打开/回到前台时被动唤醒轮询；绝不触碰 revoked / 断开 / 关闭轮询的设备。 */
  function shouldAutoWakePoller(now) {
    if (destroyed || !pollerChecked) return false;
    if (lastConfig?.enabled !== true || lastConfig?.taskPollingEnabled === false) return false;
    if (isDeviceRevoked(lastConfig, lastPollerStatus)) return false;
    const poller = lastPollerStatus;
    if (!poller || typeof poller !== "object" || poller.panelSynthesized === true) return false;
    const state = String(poller.state || "");
    if (state === "relay_connected" || state === "revoked" || state === "disabled") return false;
    const nextPollAt = Number(poller.nextPollAt) || 0;
    if (state === "backoff" && pollErrorText(poller.lastError).trim() === "rate_limited" && nextPollAt > now) {
      return false; // 尊重 429 Retry-After
    }
    if (AUTO_WAKE_STATES.has(state)) return true;
    if (state !== "idle") return false;
    const lastPollAt = Number(poller.lastPollAt) || 0;
    return (lastPollAt > 0 && now - lastPollAt >= AUTO_WAKE_STALE_POLL_MS) || (nextPollAt > 0 && now >= nextPollAt);
  }

  /**
   * 侧栏打开或重新可见时，若直连轮询退化（退避/未登录/缺权限）或已过期未轮询，
   * 请求后台按需唤醒一次并刷新状态，无需用户点击「立即重连」。从不抛错。
   */
  function maybeWakeDegradedPoller(reason) {
    if (autoWakeInFlight) return autoWakeInFlight;
    if (busy || quickConnectInFlight || pollerWakeInFlight) return null;
    const now = getNow();
    if (lastAutoWakeAt && now - lastAutoWakeAt < AUTO_WAKE_THROTTLE_MS) return null;
    if (!shouldAutoWakePoller(now)) return null;
    lastAutoWakeAt = now;
    const run = (async () => {
      try {
        const reply = await sendFlowTask(WAKE_IF_DEGRADED_MESSAGE, { reason: String(reason || "sidepanel") });
        if (destroyed || !reply || typeof reply !== "object" || reply.ok !== true) return;
        const result = Object.hasOwn(reply, "result") ? reply.result : reply.value;
        if (result && typeof result === "object" && (result.skipped === true || result.ok === false)) return;
        // 显式操作进行中时由该操作负责刷新，避免覆盖其进度文案。
        if (!busy && !quickConnectInFlight) await refreshPoller();
      } catch {
        /* 被动唤醒失败不打扰用户；轮询按原计划重试，用户仍可手动「立即重连」 */
      } finally {
        if (autoWakeInFlight === run) autoWakeInFlight = null;
      }
    })();
    autoWakeInFlight = run;
    return run;
  }

  function presentQuickConnectAlert(message) {
    quickConnectAwaitingConfirmation = false;
    quickConnectViaRelay = false;
    quickStatusLocked = true;
    setStatus(message, "alert");
    if (quickStatus) {
      text(quickStatus, message);
      quickStatus.dataset.tone = "alert";
    }
    if (quickConnect) delete quickConnect.dataset.connected;
    if (quickConnectButton && !quickConnectInFlight) text(quickConnectButton, QUICK_CONNECT_ACTION);
  }

  function presentMissingGateway() {
    presentQuickConnectAlert(QUICK_CONNECT_NEED_URL);
    if (!unlocked) return;
    if (devForm) devForm.hidden = false;
    if (!baseInput) return;
    baseInput.hidden = false;
    try { baseInput.focus(); } catch { /* focus is optional in fixtures */ }
  }

  async function openLoginTab(url) {
    const target = String(url || "").trim();
    if (!target) return;
    const chromeApi = getChrome();
    const createTab = chromeApi?.tabs?.create;
    if (typeof createTab === "function") {
      try {
        await createTab.call(chromeApi.tabs, { url: target });
      } catch { /* a missing or rejecting tab API must not break the click */ }
      return;
    }
    const view = getView();
    const opener = view?.open;
    if (typeof opener !== "function") return;
    const proto = Object.getPrototypeOf(view);
    if (proto && opener === proto.open) return;
    try {
      opener.call(view, target, "_blank", "noopener,noreferrer");
    } catch { /* tests without chrome.tabs must not throw */ }
  }

  function relayConfirmsQuickConnect(pollResult) {
    if (isPollAuthFailure(pollResult) || isPollAuthFailure(lastPollerStatus)) return false;
    if (isPollRevoked(pollResult) || isPollRevoked(lastPollerStatus)) return false;
    if (lastRelaySnapshot && !isRelayReadyForTasks(lastRelaySnapshot)) return false;
    return pollResult?.mode === "relay"
      || pollResult?.reason === "relay_connected"
      || lastPollerStatus?.mode === "relay"
      || isRelayReadyForTasks(lastRelaySnapshot);
  }

  function presentQuickConnectRelay() {
    quickConnectAwaitingConfirmation = false;
    quickConnectViaRelay = true;
    quickStatusLocked = false;
    setStatus(QUICK_CONNECT_RELAY, "ok");
    if (quickStatus) {
      text(quickStatus, QUICK_CONNECT_RELAY);
      quickStatus.dataset.tone = "ok";
    }
    if (quickConnect) quickConnect.dataset.connected = "true";
    if (quickConnectButton && !quickConnectInFlight) text(quickConnectButton, QUICK_CONNECT_RECHECK);
  }

  function presentQuickConnectPending() {
    quickConnectPendingBaseline = Number(lastPollerStatus?.lastSuccessAt) || Number(lastPollerStatus?.lastPollAt) || 0;
    quickConnectAwaitingConfirmation = true;
    quickConnectViaRelay = false;
    quickStatusLocked = true;
    setStatus(QUICK_CONNECT_PENDING);
    if (quickStatus) {
      text(quickStatus, QUICK_CONNECT_PENDING);
      delete quickStatus.dataset.tone;
    }
    if (quickConnect) quickConnect.dataset.connected = "false";
    if (quickConnectButton && !quickConnectInFlight) text(quickConnectButton, QUICK_CONNECT_ACTION);
  }

  async function presentLoginRequired(baseUrl) {
    presentQuickConnectAlert(QUICK_CONNECT_LOGIN);
    const opsUrl = revealOpsLink(baseUrl);
    await openLoginTab(opsUrl);
  }

  function isIndustryEditionIdentity(identity) {
    if (!identity || typeof identity !== "object") return false;
    const clientType = String(identity.client_type ?? identity.clientType ?? "").trim();
    if (clientType === "0" || clientType.startsWith("0-")) return true;
    const edition = String(identity.edition ?? identity.clientTypeBucket ?? "").trim();
    return edition === "0" || edition.startsWith("0-");
  }

  function pickDefaultIndustryCode(rows, identity) {
    const list = Array.isArray(rows)
      ? rows.filter((item) => /^[0-9]{1,8}$/.test(String(item?.code ?? "").trim()))
      : [];
    const editionCandidates = [identity?.edition, identity?.clientTypeBucket, identity?.clientType, identity?.client_type];
    for (const candidate of editionCandidates) {
      const match = /^0-([0-9]{1,8})$/.exec(String(candidate ?? "").trim());
      if (match && (!list.length || list.some((item) => String(item.code).trim() === match[1]))) {
        return match[1];
      }
    }
    const active = list.find((item) => item?.active === true || item?.isActive === true);
    if (active) return String(active.code).trim();
    const preferred = list.find((item) => item?.isDefault === true || item?.default === true);
    if (preferred) return String(preferred.code).trim();
    const general = list.find((item) => String(item.code).trim() === "0");
    if (general) return "0";
    return list.length ? String(list[0].code).trim() : "";
  }

  async function loadIndustriesBestEffort() {
    if (typeof flowRelease.listIndustries !== "function") return [];
    try {
      const rows = await flowRelease.listIndustries();
      if (destroyed) return [];
      const list = Array.isArray(rows) ? rows : [];
      const choices = new Map();
      for (const item of list) {
        const code = String(item?.code ?? "").trim();
        if (code) choices.set(code, String(item.label || code));
      }
      industryLabels = choices;
      if (industrySelect) showIndustryOptions(industrySelect.value);
      return list;
    } catch { /* an unavailable industries endpoint must not fail quick connect */ }
    return [];
  }

  async function readFreshRelaySnapshot() {
    if (typeof relay?.getStatus === "function") {
      try {
        const direct = sanitizeRelaySnapshot(await relay.getStatus());
        if (direct) return direct;
      } catch { /* the runtime message channel is the fallback */ }
    }
    return sanitizeRelaySnapshot(await sendRelayMessage({ type: "pl.relay.status" }));
  }

  function rememberPollResult(result, { relayHealthy = false, prior = null } = {}) {
    if (!result || typeof result !== "object") return;
    const auth = isPollAuthFailure(result);
    const revoked = isPollRevoked(result);
    if (relayHealthy && isGeneralPollFailure(result, prior) && !auth && !revoked) return;
    if (result.ok === true && !auth && !revoked) {
      if (result.skipped === true) return;
      const nested = result.pollerSnapshot || result.lastPollerStatus;
      if (nested && typeof nested === "object" && !pollerBlocksQuickConnect(nested)) {
        lastPollerStatus = { ...nested };
        return;
      }
      if (pollerBlocksQuickConnect(lastPollerStatus) && !pollerBlocksQuickConnect(result)) {
        lastPollerStatus = {
          ...(lastPollerStatus || {}),
          state: "idle",
          lastError: "",
          code: "",
          status: 0,
          ok: true,
        };
      }
      return;
    }
    const nested = result.pollerSnapshot || result.lastPollerStatus;
    lastPollerStatus = {
      ...(lastPollerStatus || {}),
      ...(nested && typeof nested === "object" ? nested : {}),
      ...(result.state ? { state: result.state } : {}),
      ...(result.code ? { code: result.code } : {}),
      ...(result.status != null ? { status: result.status } : {}),
      ...(result.httpStatus != null ? { httpStatus: result.httpStatus } : {}),
      ...(result.lastError != null ? { lastError: result.lastError } : {}),
      ...(result.error != null ? { error: result.error } : {}),
      ...(result.revoked != null ? { revoked: result.revoked } : {}),
      ok: result.ok,
    };
  }

  async function prepareTaskConnection() {
    const seq = ++relayStatusSeq;
    const snapBefore = relaySnapshotSeq;
    const fresh = await readFreshRelaySnapshot();
    if (destroyed) return lastRelaySnapshot;
    const stale = seq !== relayStatusSeq;
    if (fresh && !stale) renderRelayStatus(fresh, { seq });
    if (!fresh) {
      if (relaySnapshotSeq !== snapBefore) return lastRelaySnapshot;
      const enabled = lastRelaySnapshot?.enabled === true
        || lastRelaySnapshot?.connected === true
        || relayEnabledInput?.checked === true;
      if (!enabled) return null;
    }
    const snapshot = fresh && !stale ? fresh : lastRelaySnapshot;
    const enabled = snapshot?.enabled === true
      || snapshot?.connected === true
      || (!fresh && relayEnabledInput?.checked === true);
    if (!enabled) return snapshot || null;
    // Reconnecting the gateway must not silently retire a bound browser.
    if (snapshot?.enabled && snapshot.relayId) return snapshot;
    const hadRelayPairing = Boolean(
      snapshot?.relayId || snapshot?.paired || snapshot?.hasBrowserToken || snapshot?.connected,
    );
    const previousDeviceId = String(lastConfig?.deviceId || "").trim();
    const disableSeq = ++relayStatusSeq;
    const raw = await sendRelayMessage({
      type: "pl.relay.setEnabled",
      enabled: false,
    });
    if (destroyed || disableSeq !== relayStatusSeq) return lastRelaySnapshot;
    if (raw == null) return null;
    const unwrapped = unwrapRuntimeMessage(raw);
    const hasSnapshot = unwrapped && (
      Object.hasOwn(unwrapped, "enabled")
      || Object.hasOwn(unwrapped, "state")
      || Object.hasOwn(unwrapped, "connected")
    );
    if (!unwrapped || (unwrapped.ok === false && !hasSnapshot)) return null;
    const next = hasSnapshot
      ? { ...unwrapped, enabled: false, connected: false }
      : {
          ...(snapshot || {}),
          enabled: false,
          connected: false,
          state: "disabled",
          role: "direct",
          mode: "direct",
          browserCount: snapshot?.browserCount || 0,
          bootstrapError: "",
          lastError: "",
        };
    if (relayEnabledInput) relayEnabledInput.checked = false;
    renderRelayStatus(next, { seq: disableSeq });
    if (hadRelayPairing) {
      const backendDeviceId = clampText(unwrapped?.deviceId, 80);
      if (backendDeviceId && previousDeviceId && backendDeviceId !== previousDeviceId) {
        if (lastConfig) lastConfig = { ...lastConfig, deviceId: backendDeviceId };
        if (!isDeviceRevoked(lastConfig)) text(device, `设备 ID：${backendDeviceId}`);
      } else if (typeof flowRelease.rotateDeviceIdForDirect === "function") {
        try {
          const rotated = await flowRelease.rotateDeviceIdForDirect({ expectedDeviceId: previousDeviceId });
          if (!destroyed && rotated?.ok && rotated.deviceId) {
            if (rotated.status && typeof rotated.status === "object") {
              lastConfig = { ...(lastConfig || {}), ...rotated.status };
            } else if (lastConfig) {
              lastConfig = { ...lastConfig, deviceId: rotated.deviceId };
            }
            if (!isDeviceRevoked(lastConfig)) text(device, `设备 ID：${rotated.deviceId}`);
          }
        } catch { /* direct polling auto-heals if rotation cannot run here */ }
      }
    }
    return lastRelaySnapshot;
  }

  async function runQuickConnect() {
    if (busy || quickConnectInFlight) return;
    const baseUrl = quickConnectBaseUrl();
    if (!baseUrl) {
      presentMissingGateway();
      return;
    }
    if (typeof flowRelease.connectGateway !== "function") {
      presentQuickConnectAlert("公司网关连接尚未就绪，请稍后重试。");
      return;
    }
    busy = true;
    quickConnectInFlight = true;
    quickStatusLocked = true;
    quickConnectAwaitingConfirmation = false;
    quickConnectViaRelay = false;
    if (quickConnect) delete quickConnect.dataset.connected;
    if (quickConnectButton) {
      quickConnectButton.disabled = true;
      text(quickConnectButton, QUICK_CONNECT_BUSY);
    }
    if (quickStatus && (quickConnectSuccessText(quickStatus) || quickStatus.dataset.tone === "ok")) {
      text(quickStatus, QUICK_CONNECT_BUSY);
      delete quickStatus.dataset.tone;
    }
    if (status && quickConnectSuccessText(status)) setStatus(QUICK_CONNECT_BUSY);
    try {
      if (deviceNeedsRecovery()) {
        if (typeof flowRelease.reconnectDevice !== "function") {
          presentQuickConnectAlert("设备已撤销，重新连接尚未就绪。");
          return;
        }
        const reconnectOpts = unlocked && baseUrl && baseUrl !== lastConfig?.baseUrl
          ? { baseUrl, userGesture: true }
          : { userGesture: true };
        const recovered = await flowRelease.reconnectDevice(reconnectOpts);
        if (!recovered || recovered.ok === false) {
          presentQuickConnectAlert(recovered?.message || recovered?.error || "重新连接失败");
          return;
        }
        storedRevokedState = recovered.revokedState?.revoked === true ? recovered.revokedState : null;
        if (recovered.status) {
          renderConnection({
            ...recovered.status,
            revoked: false,
            revokedState: recovered.status.revokedState?.revoked === true ? recovered.status.revokedState : null,
          });
        } else if (lastConfig) {
          renderConnection({
            ...lastConfig,
            revoked: false,
            revokedState: null,
            deviceId: recovered.deviceId || lastConfig.deviceId,
          });
        }
      }
      const result = await flowRelease.connectGateway({ baseUrl });
      if (!result?.ok) {
        if (isLoginFailure(result)) {
          await presentLoginRequired(baseUrl);
          return;
        }
        presentQuickConnectAlert(result?.message || result?.error || "连接失败");
        return;
      }
      if (result.status) renderConnection(result.status);
      let catalog = null;
      try {
        if (typeof onCatalogRefresh === "function") catalog = await onCatalogRefresh();
        else if (typeof flowRelease.fetchCatalog === "function") catalog = await flowRelease.fetchCatalog();
      } catch (error) {
        if (isLoginFailure(error)) {
          await presentLoginRequired(baseUrl);
          return;
        }
        setStatus(error?.message || "同步工作流失败", "alert");
      }
      if (catalog && (catalog.code === "auth_required" || (catalog.ok === false && isLoginFailure(catalog)))) {
        await presentLoginRequired(baseUrl);
        return;
      }
      if (catalog && (catalog.deviceRevoked === true || isPollRevoked(catalog))) {
        showCatalog(catalog);
        storedRevokedState = asRevokedState(catalog.revokedState) || {
          revoked: true,
          reason: clampText(catalog.reason || catalog.error || "", 120) || "device_revoked",
          gatewayBase: String(lastConfig?.baseUrl || baseUrl || "").trim(),
        };
        applyDeviceLifecycle(lastConfig);
        presentQuickConnectAlert("设备已撤销，请重新连接后再试。");
        return;
      }
      if (catalog && (catalog.code === "cross_site_forbidden" || catalog.code === "permission_required")) {
        showCatalog(catalog);
        presentQuickConnectAlert(catalog.message || "尚未授权访问公司网关，请点击「授权并连接」完成 Chrome 域权限授权。");
        return;
      }
      if (catalog) showCatalog(catalog);
      const industryRows = await loadIndustriesBestEffort();
      const identity = catalog?.identity || lastConfig?.identity || null;
      const currentIndustryCode = String(lastConfig?.industryCode ?? industrySelect?.value ?? "").trim();
      const autoIndustryCode = !currentIndustryCode && isIndustryEditionIdentity(identity)
        ? pickDefaultIndustryCode(industryRows, identity)
        : "";
      if (autoIndustryCode) {
        savedIndustry = autoIndustryCode;
        showIndustryOptions(autoIndustryCode);
      }
      const configPatch = {
        taskPollingEnabled: true,
        ...(autoIndustryCode ? { industryCode: autoIndustryCode } : {}),
      };
      if (typeof flowRelease.saveConfig === "function") {
        const saved = await flowRelease.saveConfig(configPatch);
        const savedConfig = saved && typeof saved === "object" ? saved : {};
        lastConfig = {
          ...(lastConfig || {}),
          ...savedConfig,
          enabled: savedConfig.enabled !== false,
          baseUrl: savedConfig.baseUrl || lastConfig?.baseUrl || baseUrl,
          ...(autoIndustryCode && !savedConfig.industryCode ? { industryCode: autoIndustryCode } : {}),
          taskPollingEnabled: true,
        };
        if (pollingInput) pollingInput.checked = true;
      } else if (lastConfig) {
        lastConfig = {
          ...lastConfig,
          enabled: true,
          baseUrl: lastConfig.baseUrl || baseUrl,
          ...(autoIndustryCode ? { industryCode: autoIndustryCode } : {}),
          taskPollingEnabled: true,
        };
        if (pollingInput) pollingInput.checked = true;
      }
      const relaySnapshot = await prepareTaskConnection();
      const relaySnapAfterRetire = relaySnapshotSeq;
      const liveRelayHealthy = () => {
        if (String(lastPollerStatus?.state || "") === "error") return false;
        if (!relaySnapshot && relaySnapshotSeq === relaySnapAfterRetire) return false;
        return lastRelaySnapshot
          ? isRelayReadyForTasks(lastRelaySnapshot)
          : isRelayReadyForTasks(relaySnapshot);
      };
      const priorPoller = lastPollerStatus;
      const pollResult = normalizePollResult(await sendFlowTask("pl.flowTasks.pollNow", { waitForInFlight: true }));
      rememberPollResult(pollResult, { relayHealthy: liveRelayHealthy(), prior: priorPoller });
      try { await refreshPoller(); } catch { /* status refresh is best-effort */ }
      const authFailed = isPollAuthFailure(pollResult) || isPollAuthFailure(lastPollerStatus);
      if (authFailed) {
        await presentLoginRequired(baseUrl);
        return;
      }
      const revoked = isPollRevoked(pollResult) || isPollRevoked(lastPollerStatus);
      if (revoked) {
        presentQuickConnectAlert("设备已撤销，请重新连接后再试。");
        return;
      }
      if ((!pollResult || isGeneralPollFailure(pollResult, priorPoller)) && !liveRelayHealthy()) {
        const detail = clampText(
          pollResult?.message || pollErrorText(pollResult?.error) || pollErrorText(pollResult?.lastError),
          160,
        );
        presentQuickConnectAlert(detail || "无法联系扩展后台任务通道，请确认已登录公司网关并重新加载扩展后再试。");
        return;
      }
      if (liveRelayHealthy() || relayConfirmsQuickConnect(pollResult)) {
        try { await refreshPoller(); } catch { /* poller readout is best-effort after the relay is online */ }
        if (isPollAuthFailure(pollResult) || isPollAuthFailure(lastPollerStatus)) {
          await presentLoginRequired(baseUrl);
          return;
        }
        if (isPollRevoked(pollResult) || isPollRevoked(lastPollerStatus)) {
          presentQuickConnectAlert("设备已撤销，请重新连接后再试。");
          return;
        }
        if (liveRelayHealthy()) {
          presentQuickConnectRelay();
          return;
        }
      }
      if (pollOverlapPlaceholder(pollResult) && !pollHasSettledSuccess(pollResult, lastPollerStatus)) {
        if (pollerBlocksQuickConnect(lastPollerStatus)) {
          quickConnectAwaitingConfirmation = false;
          quickConnectViaRelay = false;
          quickStatusLocked = false;
          if (quickStatus?.dataset.tone === "alert") delete quickStatus.dataset.tone;
          applyQuickConnectChrome(lastConfig);
          clearStaleQuickConnectRelayStatus();
          return;
        }
        presentQuickConnectPending();
        return;
      }
      quickConnectAwaitingConfirmation = false;
      quickStatusLocked = false;
      if (quickStatus?.dataset.tone === "alert") delete quickStatus.dataset.tone;
      applyQuickConnectChrome(lastConfig);
      if (!catalog && isDirectPollingReady(lastConfig)) setStatus("已一键连接，可直接接收 Bot 任务。", "ok");
      try { await refreshPoller(); } catch { /* poller readout is best-effort after the device is online */ }
    } catch (error) {
      if (isLoginFailure(error)) await presentLoginRequired(baseUrl);
      else presentQuickConnectAlert(error?.message || "连接失败");
    } finally {
      busy = false;
      quickConnectInFlight = false;
      if (quickConnectButton) quickConnectButton.disabled = false;
      applyQuickConnectChrome(lastConfig);
    }
  }

  quickConnectButton?.addEventListener("click", () => {
    void runQuickConnect();
  });

  button?.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    setStatus("正在检查新版本并同步工作流…");
    try {
      const result = await onCatalogRefresh?.();
      if (result) showCatalog(result);
      const wake = pollerWakeInFlight;
      if (wake) await wake;
      await showStatus();
    } catch (error) {
      const auth = error?.code === "auth_required";
      setStatus(auth
        ? "未登录公司网关。请先点「打开管理台 / 登录」完成登录，再点「检查更新并同步」。"
        : (error?.message || "同步失败"), "alert");
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  });
  devForm?.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    if (typeof flowRelease.connectGateway !== "function") {
      setStatus("公司网关连接尚未就绪，请稍后重试。", "alert");
      return;
    }
    busy = true;
    if (connectButton) connectButton.disabled = true;
    setStatus("正在授权并连接公司网关…");
    try {
      const targetBaseUrl = String(baseInput?.value || "").trim();
      const wasRevoked = deviceNeedsRecovery();
      const result = await flowRelease.connectGateway({ baseUrl: targetBaseUrl });
      if (!result?.ok) {
        const auth = result?.code === "auth_required";
        if (auth) revealOpsLink(targetBaseUrl);
        setStatus(auth && result.message && !String(result.message).includes("打开管理台")
          ? `${result.message}请先点「打开管理台 / 登录」完成登录，再点「授权并连接」。`
          : (result?.message || "连接失败"), "alert");
        await showStatus({ keepStatus: true });
        return;
      }
      if (wasRevoked && (!result.status || result.status?.revokedState?.revoked === true)
        && typeof flowRelease.reconnectDevice === "function") {
        const recovered = await flowRelease.reconnectDevice({ baseUrl: targetBaseUrl, userGesture: true });
        if (!recovered || recovered.ok === false) {
          setStatus(recovered?.message || recovered?.error || "重新连接失败", "alert");
          await showStatus({ keepStatus: true });
          return;
        }
        storedRevokedState = asRevokedState(recovered.revokedState);
        if (recovered.status) renderConnection(recovered.status);
        else if (result.status) renderConnection({ ...result.status, revoked: false, revokedState: null, deviceId: recovered.deviceId || result.status.deviceId });
      } else {
        storedRevokedState = asRevokedState(result.status?.revokedState);
        if (result.status) renderConnection(result.status);
        else if (wasRevoked && lastConfig) renderConnection({ ...lastConfig, revoked: false, revokedState: null });
      }
      if (typeof flowRelease.saveConfig === "function") {
        const saved = await flowRelease.saveConfig({ taskPollingEnabled: true });
        const savedConfig = saved && typeof saved === "object" ? saved : {};
        lastConfig = {
          ...(lastConfig || {}),
          ...savedConfig,
          enabled: savedConfig.enabled !== false,
          baseUrl: savedConfig.baseUrl || lastConfig?.baseUrl || (baseInput?.value || "").trim(),
          taskPollingEnabled: true,
        };
        if (pollingInput) pollingInput.checked = true;
      } else if (lastConfig) {
        lastConfig = { ...lastConfig, enabled: true, taskPollingEnabled: true };
        if (pollingInput) pollingInput.checked = true;
      }
      await prepareTaskConnection();
      await sendFlowTask("pl.flowTasks.pollNow", { waitForInFlight: true });
      await refreshAfterChange("已连接公司网关，正在同步工作流…");
    } catch (error) {
      setStatus(error?.message || "连接失败", "alert");
    } finally {
      busy = false;
      if (connectButton) connectButton.disabled = false;
    }
  });
  saveDeviceButton?.addEventListener("click", async () => {
    if (saveDeviceButton.disabled) return;
    if (typeof flowRelease.saveConfig !== "function") {
      setStatus("设备标识保存尚未就绪，请稍后重试。", "alert");
      return;
    }
    saveDeviceButton.disabled = true;
    const industryCode = industrySelect?.value ?? "";
    const industryChanged = savedIndustry !== null && savedIndustry !== industryCode;
    setStatus("正在保存设备标识…");
    try {
      await flowRelease.saveConfig({
        deviceName: deviceNameInput?.value || "",
        accountSlot: String(accountSlotInput?.value || "").trim(),
        ...(industryChanged || savedIndustry ? { industryCode } : {}),
        taskPollingEnabled: pollingInput?.checked === true,
      });
      setStatus("已保存设备标识。");
      if (industryChanged) {
        text(industryHint, "已保存行业。");
        await refreshAfterChange("已保存设备标识。");
      } else {
        await showStatus({ keepStatus: true });
      }
    } catch (error) {
      setStatus(error?.message || "保存设备标识失败", "alert");
    } finally {
      saveDeviceButton.disabled = false;
    }
  });
  pollingInput?.addEventListener("change", async () => {
    if (typeof flowRelease.saveConfig !== "function") return;
    try {
      await flowRelease.saveConfig({ taskPollingEnabled: pollingInput.checked === true });
      await refreshPoller();
    } catch (error) {
      setStatus(error?.message || "无法更新任务轮询开关", "alert");
    }
  });
  pollNowButton?.addEventListener("click", async () => {
    if (pollNowButton.disabled) return;
    pollNowButton.disabled = true;
    text(pollerLine, "正在检查远程任务…");
    try {
      await sendFlowTask("pl.flowTasks.pollNow");
      await refreshPoller();
    } finally {
      pollNowButton.disabled = false;
    }
  });
  removeDeviceButton?.addEventListener("click", async () => {
    if (busy) return;
    if (typeof flowRelease.removeDevice !== "function") return;
    busy = true;
    removeDeviceButton.disabled = true;
    setStatus("正在断开并移除设备…");
    try {
      const result = await flowRelease.removeDevice();
      if (result?.localCleared === false) {
        setStatus("浏览器设备已更新，未清理当前设备的本地凭据。", "alert");
        return;
      }
      const message = formatRemoveDeviceMessage(result);
      if (!message) {
        if (result?.ok === false) {
          setStatus(result.message || result.error || "移除设备失败", "alert");
          return;
        }
      }
      const notice = message || "已停止轮询并清理本机凭据。";
      const tone = remoteRemovedFlag(result) === false || result?.daemonCleanup?.unregistered === false ? "alert" : "ok";
      const snapshot = asRevokedState(result?.revokedState) || {
        revoked: true,
        reason: clampText(result?.reason || result?.error || "", 120) || "device_revoked",
        gatewayBase: String(result?.gatewayBase || lastConfig?.baseUrl || storedRevokedState?.gatewayBase || "").trim(),
        ...(result?.serverRemoval ? { serverRemoval: result.serverRemoval } : {}),
      };
      storedRevokedState = snapshot;
      try {
        if (result?.status) renderConnection(result.status);
        await refreshAfterChange();
      } catch {
        /* view refresh is best-effort after the removal call returns */
      }
      if (!isDeviceRevoked(lastConfig, lastPollerStatus)) {
        storedRevokedState = snapshot;
        applyDeviceLifecycle(lastConfig);
      }
      setStatus(notice, tone);
    } catch (error) {
      setStatus(error?.message || "移除设备失败", "alert");
    } finally {
      busy = false;
      removeDeviceButton.disabled = false;
    }
  });
  async function requestGatewayPermissionForReconnect() {
    const pattern = gatewayOriginPattern(String(lastConfig?.baseUrl || "").trim());
    if (!pattern) return false;
    const permissions = getChrome()?.permissions;
    if (typeof permissions?.request !== "function") return true;
    try {
      // 直接在点击手势内申请；已授权时 Chrome 不会弹窗，直接返回 true。
      return (await permissions.request({ origins: [pattern] })) === true;
    } catch {
      return false;
    }
  }

  async function reconnectDegradedPoller(state) {
    busy = true;
    reconnectButton.disabled = true;
    setStatus("正在重新连接任务通道…");
    try {
      if (state === "permission_required" && !await requestGatewayPermissionForReconnect()) {
        setStatus(POLLER_RECONNECT_PERMISSION, "alert");
        return;
      }
      text(pollerLine, "正在重新连接远程任务…");
      const pollResult = normalizePollResult(
        await sendFlowTask("pl.flowTasks.pollNow", { resetBackoff: true, waitForInFlight: true }),
      );
      await refreshPoller();
      if (isPollRevoked(pollResult) || isDeviceRevoked(lastConfig, lastPollerStatus)) {
        setStatus(REVOKED_BANNER_TEXT, "alert");
        return;
      }
      if (isPollAuthFailure(pollResult) || isPollAuthFailure(lastPollerStatus)) {
        revealOpsLink();
        setStatus(POLLER_RECONNECT_LOGIN, "alert");
        return;
      }
      const remaining = degradedPollerState(lastConfig, lastPollerStatus);
      if (remaining === "permission_required") {
        setStatus(POLLER_RECONNECT_PERMISSION, "alert");
        return;
      }
      if (remaining) {
        setStatus(POLLER_RECONNECT_STILL_DOWN, "alert");
        return;
      }
      setStatus(POLLER_RECONNECT_OK, "ok");
    } catch (error) {
      setStatus(error?.message || "重新连接失败", "alert");
    } finally {
      busy = false;
      reconnectButton.disabled = false;
      applyDeviceLifecycle(lastConfig);
    }
  }

  reconnectButton?.addEventListener("click", async () => {
    if (busy) return;
    const pollerReconnect = isDeviceRevoked(lastConfig, lastPollerStatus)
      ? ""
      : degradedPollerState(lastConfig, lastPollerStatus);
    if (pollerReconnect) {
      await reconnectDegradedPoller(pollerReconnect);
      return;
    }
    if (typeof flowRelease.reconnectDevice !== "function") return;
    busy = true;
    reconnectButton.disabled = true;
    setStatus("正在重新连接…");
    try {
      const result = await flowRelease.reconnectDevice({ userGesture: true });
      if (result?.ok === false) {
        setStatus(result.message || result.error || "重新连接失败", "alert");
        return;
      }
      storedRevokedState = asRevokedState(result?.revokedState);
      let refreshedCatalog = null;
      let refreshError = null;
      try {
        if (result?.status) renderConnection(result.status);
        refreshedCatalog = await refreshAfterChange();
      } catch (error) {
        refreshError = error;
      }
      if (result?.revokedState?.revoked === true) storedRevokedState = result.revokedState;
      else if (refreshedCatalog?.deviceRevoked === true) {
        storedRevokedState = asRevokedState(refreshedCatalog.revokedState) || {
          revoked: true,
          reason: clampText(refreshedCatalog.reason || refreshedCatalog.error || "", 120) || "device_revoked",
          gatewayBase: String(lastConfig?.baseUrl || "").trim(),
        };
      } else {
        storedRevokedState = null;
      }
      applyDeviceLifecycle(lastConfig);
      const catalogFailed = Boolean(
        refreshedCatalog && (
          refreshedCatalog.ok === false
          || refreshedCatalog.code === "auth_required"
          || refreshedCatalog.code === "permission_required"
          || refreshedCatalog.code === "cross_site_forbidden"
          || refreshedCatalog.deviceRevoked === true
        ),
      );
      if (refreshError) {
        setStatus(refreshError?.message || "已生成新设备 ID，但同步工作流失败", "alert");
      } else if (!catalogFailed && status?.dataset.tone !== "alert") {
        setStatus("已生成新设备 ID 并重新连接", "ok");
      }
    } catch (error) {
      setStatus(error?.message || "重新连接失败", "alert");
    } finally {
      busy = false;
      reconnectButton.disabled = false;
    }
  });
  disconnectButton?.addEventListener("click", async () => {
    if (busy) return;
    if (typeof flowRelease.disconnectGateway !== "function") {
      setStatus("公司网关连接尚未就绪，请稍后重试。", "alert");
      return;
    }
    busy = true;
    disconnectButton.disabled = true;
    setStatus("正在断开公司网关…");
    try {
      const result = await flowRelease.disconnectGateway();
      if (!result?.ok) {
        setStatus(result?.message || "断开失败", "alert");
        await showStatus({ keepStatus: true });
        return;
      }
      quickConnectViaRelay = false;
      quickConnectAwaitingConfirmation = false;
      quickStatusLocked = false;
      if (result.status) renderConnection(result.status);
      await refreshAfterChange();
    } catch (error) {
      setStatus(error?.message || "断开失败", "alert");
    } finally {
      busy = false;
      disconnectButton.disabled = false;
    }
  });
  const handleVisibilityChange = () => {
    if (destroyed || doc?.visibilityState !== "visible") return;
    void maybeWakeDegradedPoller("sidepanel_visible");
  };
  doc?.addEventListener("visibilitychange", handleVisibilityChange);

  void showStatus()
    .then(() => { void maybeWakeDegradedPoller("sidepanel_open"); })
    .catch(() => setStatus("暂时无法读取远程工作流状态。", "alert"));

  return {
    refreshRelayStatus,
    destroy() {
      destroyed = true;
      doc?.removeEventListener("visibilitychange", handleVisibilityChange);
      clearPairCodeTimer();
      clearBatchTicketTimer();
      baseInput?.removeEventListener("input", handleBaseInput);
      doc?.removeEventListener("pagelens-flow-catalog", handleCatalogEvent);
      if (typeof storageEvents?.removeListener === "function") {
        storageEvents.removeListener(handleStorageChanged);
      }
      if (typeof runtimeEvents?.removeListener === "function") {
        runtimeEvents.removeListener(handleRuntimeMessage);
      }
    },
  };
}
