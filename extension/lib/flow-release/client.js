/**
 * 两段式远程工作流客户端：catalog / resolve / payload / report / keys。
 *
 * 未启用时保持本地模式，不发请求。启用后每次执行先 resolve，摘要未变且缓存
 * 仍验得过就不再下载载荷。验签失败、明确拒绝和撤回都拒绝运行；只有
 * offlinePolicy=cache_ttl 的只读流程能在断网时短时复用已验签缓存。
 */

import {
  compareSemver,
  DeviceRevokedError,
  DEVICE_REVOKED_CODE,
  DEVICE_REVOKED_ERROR,
  extractRevokedDeviceId,
  FLOW_DEVICE_ROUTES,
  industryHeaders,
  isDeviceRevokedResponse,
  FLOW_RELEASE_STORAGE_KEYS,
  FLOW_SCHEMA_VERSION_MAX,
  normalizeFlowReleaseConfig,
  normalizeRevokedState,
} from "./contract.js";
import {
  chromeLocalStorageAdapter,
  createFlowReleaseCache,
  createMemoryStorage,
  scopeKeyOf,
  withFlowReleaseDeviceLock,
} from "./cache.js";
import { blocksCacheFallback, mergeTrustedKeys, verifyKeySet } from "./verify.js";

const ROUTES = Object.freeze({
  catalog: "catalog",
  resolve: "resolve",
  payload: "payload",
  report: "report",
  keys: "keys",
});

const REPORT_EVENTS = new Set(["run_ok", "run_fail", "verify_fail"]);
const CHANNELS = Object.freeze(["prod", "dev"]);
const AUTH_GATE_ROUTES = new Set(["catalog", "resolve", "payload", "keys"]);
const AUTH_REQUIRED_MESSAGE = "未登录公司网关，请先打开网关页面登录后重试。";
const CROSS_SITE_FORBIDDEN_MESSAGE = "未授予访问该网关的 Chrome 域权限，请求被跨站保护拒绝，请先点击「授权并连接」。";
const REQUEST_TIMEOUT_MS = 10_000;
const REQUEST_ABORTED_MESSAGE = "请求已取消";

const DECISION_MESSAGES = Object.freeze({
  deny_entitlement: "未开通此工作流。",
  deny_shell_too_old: "请升级 ZIP 壳后再打开此工作流。",
  deny_shell_too_new: "当前 ZIP 壳版本过新，没有匹配的工作流。",
  deny_flow_disabled: "此工作流已停用。",
  none: "没有可用的工作流版本。",
  gateway_error: "公司网关未能确认工作流权限，请稍后重试。",
  missing_decision: "网关未返回当前工作流的执行决定，请同步最新工作流后重试。",
  revoked: "该版本已被撤回。",
  offline: "网络不可用，本次操作已停止。",
  missing_scope: "缺少设备或账号槽位。",
  identity_unavailable: "无法确认当前企业账号，请检查网关登录状态并同步最新工作流。",
  identity_changed: "执行期间企业账号已切换，请同步最新工作流后重试。",
});

let fallbackStorage = null;
let defaultClient = null;

function sharedStorage(storage) {
  if (storage) return storage;
  if (!fallbackStorage) {
    try {
      fallbackStorage = chromeLocalStorageAdapter();
    } catch {
      fallbackStorage = createMemoryStorage();
    }
  }
  return fallbackStorage;
}

function field(source, ...names) {
  if (!source || typeof source !== "object") return undefined;
  for (const name of names) {
    if (source[name] !== undefined) return source[name];
  }
  return undefined;
}

function flowIdOf(flow) {
  return String(field(flow, "flowId", "flow_id", "id") || "").trim();
}

function textOf(value) {
  return value == null ? "" : String(value).trim();
}

function endpoint(baseUrl, route) {
  return `${String(baseUrl || "").replace(/\/+$/, "")}/api/pagelens/flows/${route}`;
}

function unwrapBody(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  const data = json.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return json;
  const carried = ["flows", "payload", "release", "decision", "keys", "signature", "keySet", "key_set"];
  if (carried.some((key) => json[key] !== undefined)) return json;
  return { ...json, ...data };
}

function revokedList(json, flow) {
  const lists = [field(json, "revokedSha256", "revoked_sha256"), field(flow, "revokedSha256", "revoked_sha256")];
  const present = lists.filter(Array.isArray);
  if (!present.length) return { present: false, revokedSha256: [] };
  const seen = new Set();
  const revokedSha256 = [];
  for (const item of present.flat()) {
    const sha = textOf(item).toLowerCase();
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    revokedSha256.push(sha);
  }
  return { present: true, revokedSha256 };
}

function releaseOf(flow) {
  const nested = field(flow, "release");
  const source = nested && typeof nested === "object" ? { ...nested } : {};
  if (!source.flowId && !source.flow_id) {
    const flowId = flowIdOf(flow);
    if (flowId) source.flowId = flowId;
  }
  if (!source.channel && flow?.channel) source.channel = flow.channel;
  const serial = field(flow, "serial", "decisionSerial", "decision_serial");
  if (source.serial === undefined && serial !== undefined) source.serial = serial;
  const rollbackEpoch = field(flow, "rollbackEpoch", "rollback_epoch");
  if (source.rollbackEpoch === undefined && source.rollback_epoch === undefined && rollbackEpoch !== undefined) {
    source.rollbackEpoch = rollbackEpoch;
  }
  return source;
}

function contentShaOf(release) {
  return textOf(field(release, "contentSha256", "content_sha256")).toLowerCase();
}

function readTtl(flow) {
  const ttl = Number(field(flow, "ttlSec", "ttl_sec", "cacheTtlSec", "cache_ttl_sec"));
  return Number.isFinite(ttl) ? ttl : 0;
}

function readOfflinePolicy(flow) {
  const policy = textOf(field(flow, "offlinePolicy", "offline_policy"));
  if (policy === "cache_ttl" || policy === "fail_closed") return policy;
  return readTtl(flow) > 0 ? "cache_ttl" : "fail_closed";
}

function readParamsCap(flow) {
  if (!flow || typeof flow !== "object") return null;
  if (Object.hasOwn(flow, "paramsCap")) return flow.paramsCap ?? null;
  if (Object.hasOwn(flow, "params_cap")) return flow.params_cap ?? null;
  return null;
}

function decisionMessage(decision, reason) {
  const explicit = textOf(reason);
  if (explicit) return explicit;
  return DECISION_MESSAGES[decision] || "远程规则未允许本次操作。";
}

const HOSTED_SHELL_ZIP = /^\/api\/pagelens\/flows\/shells\/[a-f0-9]{64}\.zip$/;
const PREFIXED_HOSTED_SHELL_ZIP = /^\/(?:[A-Za-z0-9._-]+\/)+api\/pagelens\/flows\/shells\/[a-f0-9]{64}\.zip$/;

function sanitizeHttpUrl(raw, baseUrl) {
  const value = textOf(raw);
  if (!value) return "";
  if (value.startsWith("/")) {
    if (value.startsWith("//")) return "";
    const isBareHosted = HOSTED_SHELL_ZIP.test(value);
    const isPrefixedHosted = !isBareHosted
      && PREFIXED_HOSTED_SHELL_ZIP.test(value)
      && !value.split("/").some((segment) => segment === "." || segment === "..");
    if (!isBareHosted && !isPrefixedHosted) return "";
    const base = textOf(baseUrl).replace(/\/+$/, "");
    if (!base) return "";
    let parsed;
    try {
      parsed = new URL(base);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    } catch {
      return "";
    }
    return isBareHosted ? `${base}${value}` : `${parsed.origin}${value}`;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

export function normalizeShellUpdate(raw, currentVersion = "", baseUrl = "") {
  if (!raw || typeof raw !== "object") return null;
  const latest = textOf(field(raw, "latestVersion", "latest_version", "latest"));
  const minRequired = textOf(field(raw, "minRequiredVersion", "min_required_version", "minRequired"));
  const current = textOf(currentVersion);
  const required = raw.forceUpgrade === true
    || raw.force_upgrade === true
    || raw.required === true
    || Boolean(current && minRequired && compareSemver(current, minRequired) < 0);
  const hasNewer = Boolean(current && latest && compareSemver(current, latest) < 0);
  const downloadUrl = sanitizeHttpUrl(field(raw, "downloadUrl", "download_url"), baseUrl);
  const zipSha256 = textOf(field(raw, "zipSha256", "zip_sha256")).toLowerCase();
  const changelog = textOf(field(raw, "changelog", "notes"));
  if (!latest && !minRequired && !required && !downloadUrl && !changelog) return null;
  return {
    latest,
    latestVersion: latest,
    minRequiredVersion: minRequired,
    required,
    forceUpgrade: required,
    hasUpdate: required || hasNewer,
    downloadUrl,
    zipSha256,
    changelog,
  };
}

function upgradeRequiredFor(decision, shellUpdate) {
  if (decision === "deny_shell_too_old" || decision === "deny_shell_too_new") return true;
  return Boolean(
    shellUpdate
    && typeof shellUpdate === "object"
    && (shellUpdate.required === true || shellUpdate.forceUpgrade === true || shellUpdate.force_upgrade === true),
  );
}

function denial(decision, reason, extra = {}) {
  const message = decisionMessage(decision, extra.message || reason);
  return {
    mode: "remote",
    allowed: false,
    decision,
    reason: message,
    message,
    upgradeRequired: extra.upgradeRequired === true,
    shellUpdate: extra.shellUpdate ?? null,
    degradedOffline: false,
    payload: null,
    paramsCap: null,
    contentSha256: extra.contentSha256 || "",
  };
}

function transportError(message, extra = {}) {
  const error = new Error(message || "网络不可用");
  error.code = extra.code || "network";
  if (extra.status != null) error.status = extra.status;
  return error;
}

function authRequiredError(status) {
  const error = new Error(AUTH_REQUIRED_MESSAGE);
  error.code = "auth_required";
  error.status = status;
  return error;
}

function isCrossSiteForbidden(...bodies) {
  return bodies.some((body) => textOf(body?.code) === "cross_site_forbidden");
}

function crossSiteForbiddenError(status) {
  const error = new Error(CROSS_SITE_FORBIDDEN_MESSAGE);
  error.code = "cross_site_forbidden";
  error.status = status;
  return error;
}

function isIdentityIllegal(...bodies) {
  return bodies.some((body) => textOf(body?.code) === "IDENTITY_ILLEGAL");
}

function revokedErrorFromState(state) {
  return new DeviceRevokedError(undefined, {
    deviceId: state.revokedDeviceId,
    reason: state.reason,
  });
}

function revokedDetails(error) {
  return {
    code: DEVICE_REVOKED_CODE,
    error: DEVICE_REVOKED_ERROR,
    status: error.status ?? null,
    deviceId: error.deviceId || "",
    ...(error.reportedDeviceId ? { reportedDeviceId: error.reportedDeviceId } : {}),
    ...(error.requestGeneration === undefined ? {} : { requestGeneration: error.requestGeneration }),
  };
}

function revokedFailure(error) {
  return { ok: false, deviceRevoked: true, ...revokedDetails(error) };
}

function catalogFailure(code, reason, extra = {}) {
  return {
    mode: "remote",
    ok: false,
    flows: [],
    shellUpdate: null,
    revokedSha256: [],
    serverTime: null,
    code,
    reason,
    message: reason,
    ...extra,
  };
}

function revokedDenial(error) {
  return { ...denial(DEVICE_REVOKED_ERROR, error.message), ...revokedFailure(error) };
}

function isDenialDecision(value) {
  const decision = textOf(value);
  return decision !== "" && decision !== "allow";
}

function isBusinessDecisionDenial(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (isDenialDecision(payload.decision)) return true;
  if (!Array.isArray(payload.flows)) return false;
  return payload.flows.some((flow) => flow && typeof flow === "object" && isDenialDecision(flow.decision));
}

function isTransportFailure(error) {
  if (!error) return false;
  if (error.code === "network" || error.code === "bad_response") return true;
  return Number(error.status) >= 500;
}

function gatewayRejected(body) {
  return body?.ok === false || body?.success === false || Boolean(body?.error) || /^-\d+$/.test(textOf(body?.code));
}

function payloadMaterial(json) {
  if (typeof json.payload_canonical_json === "string") return json.payload_canonical_json;
  if (typeof json.payloadCanonicalJson === "string") return json.payloadCanonicalJson;
  if (typeof json.payload === "string" || (json.payload && typeof json.payload === "object")) return json.payload;
  if (json.content && typeof json.content === "object") return json.content;
  return null;
}

function selectFlow(json, flowId) {
  if (Array.isArray(json.flows)) {
    return json.flows.find((item) => flowIdOf(item) === flowId) || null;
  }
  const returnedId = flowIdOf(json);
  if (returnedId && returnedId !== flowId) return null;
  if (json.decision || json.release || returnedId) return json;
  return null;
}

function normalizeCatalogFlow(flow) {
  const flowId = flowIdOf(flow);
  const decision = textOf(field(flow, "decision")) || "none";
  const release = releaseOf(flow);
  return {
    id: flowId,
    flowId,
    decision,
    title: typeof flow.title === "string" ? flow.title.trim() : "",
    description: typeof flow.description === "string" ? flow.description.trim() : "",
    version: textOf(field(flow, "version") ?? field(release, "version")),
    channel: textOf(field(flow, "channel") ?? field(release, "channel")),
    paramsCap: readParamsCap(flow),
    reason: textOf(field(flow, "reason", "message")),
    upgradeRequired: upgradeRequiredFor(decision, field(flow, "shellUpdate", "shell_update")),
  };
}

// 服务端按租户、用户、身份类型、原始版本分配序号。长用户 ID 不经 Number 转换。
function normalizeIdentity(raw) {
  const fieldText = value => typeof value === "string" || Number.isSafeInteger(value) ? String(value).trim() : "";
  const tenantId = fieldText(raw?.tenantId);
  const userId = fieldText(raw?.userId);
  const identify = fieldText(raw?.identify);
  const edition = fieldText(raw?.edition ?? raw?.clientType);
  if (!tenantId || !userId || !["0", "1"].includes(identify) || !edition) return null;
  return { tenantId, userId, identify, edition, scope: [tenantId, userId, identify, edition].join(":") };
}

export async function fetchGatewayIdentity(
  baseUrl,
  fetchImpl = globalThis.fetch,
  industryCode,
  { signal, onClearIndustryCode } = {},
) {
  const cleanBase = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!cleanBase || typeof fetchImpl !== "function") return null;
  const runOnce = async (activeIndustryCode) => {
    const init = {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json", ...industryHeaders(activeIndustryCode) },
    };
    if (typeof globalThis.AbortSignal?.timeout === "function") {
      const timeoutSignal = globalThis.AbortSignal.timeout(5_000);
      init.signal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    } else if (signal) {
      init.signal = signal;
    }
    init.signal?.throwIfAborted();
    const response = await fetchImpl(`${cleanBase}/api/identity`, init);
    if (!response) return { identity: null, retry: false };
    const contentType = typeof response.headers?.get === "function" ? String(response.headers.get("content-type") || "") : "";
    if (response.status === 401) throw authRequiredError(response.status);
    if (response.status === 403) {
      const errJson = contentType && /text\/html/i.test(contentType)
        ? null
        : (typeof response.json === "function" ? await response.json().catch(() => null) : null);
      if (isCrossSiteForbidden(errJson, errJson?.data)) throw crossSiteForbiddenError(response.status);
      throw authRequiredError(response.status);
    }
    if (contentType && /text\/html/i.test(contentType)) return { identity: null, retry: false };
    const json = typeof response.json === "function" ? await response.json().catch(() => null) : null;
    if (!json || typeof json !== "object" || Array.isArray(json)) return { identity: null, retry: false };
    const data = unwrapBody(json);
    if ([json, data].some(item => textOf(item?.code) === "-702")) throw authRequiredError(response.status);
    if (response.status === 400 && activeIndustryCode && isIdentityIllegal(json, data)) {
      return { identity: null, retry: true };
    }
    if (!response.ok) return { identity: null, retry: false };
    if (gatewayRejected(json) || gatewayRejected(data)) return { identity: null, retry: false };
    return { identity: normalizeIdentity(data), retry: false };
  };
  const first = await runOnce(industryCode);
  if (!first.retry) return first.identity;
  if (typeof onClearIndustryCode === "function") {
    await Promise.resolve(onClearIndustryCode(industryCode)).catch(() => {});
  }
  const retried = await runOnce("");
  return retried.identity;
}

export function normalizeDeviceGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export async function loadFlowReleaseConfig(storage = sharedStorage()) {
  const [raw, rawRevoked] = await Promise.all([
    storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
    storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
  ]);
  const config = {
    ...normalizeFlowReleaseConfig(raw || {}),
    deviceGeneration: normalizeDeviceGeneration(raw?.deviceGeneration),
  };
  const revokedState = normalizeRevokedState(rawRevoked);
  return revokedState ? { ...config, deviceId: "", revokedState } : config;
}

export async function saveFlowReleaseConfig(config, storage = sharedStorage()) {
  return withFlowReleaseDeviceLock(async () => {
    const saved = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
    const normalized = {
      ...normalizeFlowReleaseConfig(config || {}),
      deviceGeneration: normalizeDeviceGeneration(saved?.deviceGeneration),
    };
    await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, normalized);
    return normalized;
  });
}

export function createFlowReleaseClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const storage = options.storage || createMemoryStorage();
  const clock = () => {
    if (typeof options.now === "function") return options.now();
    if (typeof options.now === "number") return options.now;
    return Date.now();
  };
  const cache = createFlowReleaseCache({ storage, now: clock });
  const extraHeaders = options.headers && typeof options.headers === "object" ? options.headers : {};
  let keyOverlay = null;
  let chain = Promise.resolve();
  const exclusive = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };

  async function readConfig() {
    const raw = typeof options.getConfig === "function" ? await options.getConfig() : options.getConfig;
    const normalized = normalizeFlowReleaseConfig(raw || {});
    normalized.deviceGeneration = normalizeDeviceGeneration(raw?.deviceGeneration);
    if (raw?.headers && typeof raw.headers === "object") normalized.headers = { ...raw.headers };
    if (raw?.channel) normalized.channel = textOf(raw.channel);
    if (raw?.lockedByPackagedDefaults === true) normalized.locked = true;
    const revokedState = normalizeRevokedState(raw?.revokedState)
      ?? normalizeRevokedState(await storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState));
    if (revokedState) {
      normalized.deviceId = "";
      normalized.revokedState = revokedState;
    }
    return normalized;
  }

  async function assertActiveDevice(config, signal) {
    const current = await readConfig();
    if (config.deviceGeneration !== current.deviceGeneration) {
      throw transportError("设备配置已更新，请重试。", { code: "device_changed" });
    }
    if (current.revokedState) throw revokedErrorFromState(current.revokedState);
    if (signal?.aborted) throw transportError(REQUEST_ABORTED_MESSAGE, { code: "aborted" });
    if (current.deviceId !== config.deviceId || current.baseUrl !== config.baseUrl || current.enabled !== config.enabled) {
      throw transportError("设备配置已更新，请重试。", { code: "device_changed" });
    }
  }

  function withActiveDeviceStorage(deviceId, signal, update) {
    return withFlowReleaseDeviceLock(async () => {
      const [saved, storedDeviceId, rawRevoked] = await Promise.all([
        storage.get(FLOW_RELEASE_STORAGE_KEYS.config),
        storage.get(FLOW_RELEASE_STORAGE_KEYS.deviceId),
        storage.get(FLOW_RELEASE_STORAGE_KEYS.revokedState),
      ]);
      const state = normalizeRevokedState(rawRevoked);
      if (state) throw revokedErrorFromState(state);
      if (signal?.aborted) throw transportError(REQUEST_ABORTED_MESSAGE, { code: "aborted" });
      const currentDeviceId = textOf(saved?.deviceId || storedDeviceId);
      if (currentDeviceId && currentDeviceId !== deviceId) {
        throw transportError("设备配置已更新，请重试。", { code: "device_changed" });
      }
      return update(saved);
    });
  }

  async function shellVersion() {
    const value = typeof options.getShellVersion === "function" ? await options.getShellVersion() : options.getShellVersion;
    return textOf(value);
  }

  function trustedKeys(config) {
    if (!keyOverlay) return config.trustedPublicKeys;
    const merged = mergeTrustedKeys(config.trustedPublicKeys, keyOverlay);
    return merged.ok ? merged.keys : config.trustedPublicKeys;
  }

  function scopeOf(config, accountSlot) {
    return {
      accountSlot: textOf(accountSlot === undefined ? config.accountSlot : accountSlot),
      deviceId: textOf(config.deviceId),
    };
  }

  // 只扩展本地存储键，保留 Bot 派单与网关使用的原始设备 ID 和槽位。
  async function checkIdentity(config, scope, signal) {
    if (!options.getIdentity) return null;
    let identity;
    try {
      identity = normalizeIdentity(await options.getIdentity(config.baseUrl, config.industryCode, { signal }));
    } catch (error) {
      if (error?.code === "auth_required") return denial(error.code, AUTH_REQUIRED_MESSAGE);
      if (error?.code === "cross_site_forbidden") return denial(error.code, CROSS_SITE_FORBIDDEN_MESSAGE);
      if (error?.code === "identity_changed") return denial("identity_changed");
    }
    if (!identity) return denial("identity_unavailable");
    if (config.industryCode) {
      const latest = await readConfig().catch(() => null);
      if (latest && !latest.industryCode && latest.deviceId === config.deviceId && latest.baseUrl === config.baseUrl
        && latest.deviceGeneration === config.deviceGeneration) {
        config.industryCode = "";
      }
    }
    const { tenantId, userId, identify, edition } = identity;
    const key = JSON.stringify([config.baseUrl, tenantId, userId, identify, edition]);
    if (scope.identityKey && scope.identityKey !== key) return denial("identity_changed");
    scope.identityKey = key;
    scope.identity = identity;
    return null;
  }

  async function requestJson(url, init, { signal, timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS } = {}) {
    if (typeof fetchImpl !== "function") throw transportError("fetch 不可用");
    const timeoutController = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
    requestSignal.throwIfAborted();
    let abort;
    const aborted = new Promise((_, reject) => {
      abort = () => reject(requestSignal.reason);
      requestSignal.addEventListener("abort", abort, { once: true });
    });
    const timer = setTimeout(() => timeoutController.abort(new DOMException("请求超时", "TimeoutError")), timeoutMs);
    try {
      const response = await Promise.race([
        Promise.resolve().then(() => fetchImpl(url, { ...init, signal: requestSignal })),
        aborted,
      ]);
      try {
        const readBody = async () => {
          if (typeof response?.text !== "function") return response.json();
          const text = await response.text();
          return text ? JSON.parse(text) : null;
        };
        const rawBody = await Promise.race([readBody(), aborted]);
        return { response, rawBody, parsed: true, requestSignal };
      } catch {
        return { response, rawBody: null, parsed: false, requestSignal };
      }
    } finally {
      clearTimeout(timer);
      requestSignal.removeEventListener("abort", abort);
    }
  }

  async function gatewayRevocation(config, { requestedDeviceId, requestGeneration }, status, rawBody, error) {
    await assertActiveDevice(config);
    const reportedDeviceId = extractRevokedDeviceId(rawBody, error);
    const revoked = new DeviceRevokedError(undefined, {
      deviceId: requestedDeviceId,
      status,
      reason: textOf(rawBody?.reason || rawBody?.data?.reason || error?.reason) || DEVICE_REVOKED_ERROR,
    });
    if (reportedDeviceId && reportedDeviceId !== requestedDeviceId) revoked.reportedDeviceId = reportedDeviceId;
    revoked.requestGeneration = requestGeneration;
    try {
      const accepted = await options.onDeviceRevoked?.({
        ...revokedDetails(revoked),
        reason: revoked.reason,
      });
      if (accepted === false) return transportError("设备配置已更新，请重试。", { code: "device_changed" });
    } catch {
      // The server's terminal response still takes precedence if local notification fails.
    }
    return revoked;
  }

  async function clearStaleIndustryCode(config) {
    const staleCode = textOf(config?.industryCode);
    if (!staleCode) return;
    config.industryCode = "";
    if (typeof options.onClearIndustryCode === "function") {
      await Promise.resolve(options.onClearIndustryCode({
        baseUrl: config.baseUrl,
        deviceId: config.deviceId,
        industryCode: staleCode,
      })).catch(() => {});
      return;
    }
    await withFlowReleaseDeviceLock(async () => {
      const saved = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
      if (saved && typeof saved === "object" && !Array.isArray(saved) && saved.industryCode === staleCode) {
        await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode: "" });
      }
    }).catch(() => {});
  }

  async function post(config, route, body, callOptions, { allowIdentityRetry = true } = {}) {
    const request = { requestedDeviceId: textOf(body.device_id), requestGeneration: config.deviceGeneration };
    await assertActiveDevice(config, callOptions?.signal);
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(config.headers || {}),
      ...extraHeaders,
      ...industryHeaders(config.industryCode),
    };
    let reply;
    try {
      reply = await requestJson(endpoint(config.baseUrl, route), {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers,
        body: JSON.stringify(body),
      }, callOptions);
    } catch (error) {
      if (isDeviceRevokedResponse(error?.status, null, error)) {
        throw await gatewayRevocation(config, request, error?.status, null, error);
      }
      if (callOptions?.signal?.aborted) throw transportError(REQUEST_ABORTED_MESSAGE, { code: "aborted" });
      throw transportError(error?.message || "网络不可用", { code: "network" });
    }
    const { response, rawBody, parsed, requestSignal } = reply;
    const status = response?.status;
    if (isDeviceRevokedResponse(status, rawBody, null)) {
      throw await gatewayRevocation(config, request, status, rawBody, null);
    }
    await assertActiveDevice(config, callOptions?.signal);
    if (requestSignal.aborted) throw transportError("请求超时", { status });
    const payload = parsed ? unwrapBody(rawBody) : null;
    if (status === 400 && allowIdentityRetry && config.industryCode && parsed && isIdentityIllegal(rawBody, payload)) {
      await clearStaleIndustryCode(config);
      return post(config, route, body, callOptions, { allowIdentityRetry: false });
    }
    if (status === 403 && parsed && isCrossSiteForbidden(rawBody, payload)) {
      throw crossSiteForbiddenError(status);
    }
    // 公司网关也可能用 HTTP 200 表示登录失效，不可按断网复用缓存。
    if (AUTH_GATE_ROUTES.has(route) && response?.ok && [rawBody, payload].some(body => textOf(body?.code) === "-702")) {
      throw authRequiredError(status);
    }
    if (AUTH_GATE_ROUTES.has(route) && (status === 401 || status === 403)) {
      if (!parsed || !isBusinessDecisionDenial(payload)) throw authRequiredError(status);
    }
    if (!parsed) {
      throw transportError("响应不是 JSON", { code: "bad_response", status });
    }
    const shaped = Boolean(payload.decision || Array.isArray(payload.flows));
    if (!response?.ok && !shaped) {
      const explicitCode = textOf(payload.code) === "revoked" ? "revoked" : (status >= 500 ? "network" : "http");
      throw transportError(payload.error || payload.reason || `HTTP ${status}`, {
        code: explicitCode,
        status,
      });
    }
    // 外层错误不能被 data 中的成功标记覆盖。保留服务端明确拒绝、撤回和升级信息。
    if (route === ROUTES.resolve && gatewayRejected(rawBody)) return { ...payload, ok: false };
    return payload;
  }

  async function rememberRevocations(json, flow) {
    const revoked = revokedList(json, flow);
    if (!revoked.present) return revoked.revokedSha256;
    await cache.applyRevocations({ revokedSha256: revoked.revokedSha256, replace: true });
    return revoked.revokedSha256;
  }

  function channelsFor(config) {
    const ordered = [];
    for (const channel of [config.channel, ...CHANNELS]) {
      const name = textOf(channel);
      if (name && !ordered.includes(name)) ordered.push(name);
    }
    return ordered;
  }

  async function currentHave(config, scope, flowId) {
    let haveSha256 = "";
    let channel = channelsFor(config)[0] || "prod";
    for (const candidate of channelsFor(config)) {
      const decision = await cache.getDecision({ scope, flowId, channel: candidate });
      if (!decision?.contentSha256) continue;
      haveSha256 = decision.contentSha256;
      channel = candidate;
      if (candidate === (config.channel || "prod")) break;
    }
    return { haveSha256, channel };
  }

  async function rememberCap(scope, channel, flowId, sha, paramsCap, signal) {
    if (!sha) return;
    try {
      await withActiveDeviceStorage(scope.deviceId, signal, () =>
        storage.set(capStorageKey(scope, channel, flowId), { contentSha256: sha, paramsCap: paramsCap ?? null }));
    } catch {
      // 参数上限只是执行时的附加约束，写失败不能把已经验过的载荷变成拒绝。
    }
  }

  async function recallCap(scope, channel, flowId, sha) {
    try {
      const saved = await storage.get(capStorageKey(scope, channel, flowId));
      if (!saved || saved.contentSha256 !== sha) return null;
      return saved.paramsCap ?? null;
    } catch {
      return null;
    }
  }

  async function blockDecision(scope, flowId, channel, code) {
    if (!blocksCacheFallback(code)) return;
    await cache.noteNegativeDecision({ scope, flowId, channel: channel || "prod", code });
  }

  async function reportFlowEvent(event, info = {}, originalConfig) {
    if (!REPORT_EVENTS.has(event)) return { ok: false, code: "bad_event", reason: "未知回执" };
    let config;
    try {
      config = originalConfig ?? await readConfig();
    } catch (error) {
      return { ok: false, code: "config", reason: error?.message || "无法读取远程配置" };
    }
    if (config.revokedState) {
      const error = revokedErrorFromState(config.revokedState);
      return { ...revokedFailure(error), reason: error.message };
    }
    if (!config.enabled) return { ok: false, skipped: true, reason: "远程治理未启用" };
    try {
      const shell = await shellVersion();
      const json = await post(config, ROUTES.report, {
        event,
        flow_id: textOf(info.flowId),
        release_id: textOf(info.releaseId || info.release_id),
        detail: info.detail ?? null,
        device_id: config.deviceId,
        account_slot: textOf(info.accountSlot || config.accountSlot),
        shell_version: shell,
        content_sha256: textOf(info.contentSha256 || info.detail?.contentSha256),
      }, info);
      if (json && json.ok === false) {
        return { ok: false, code: textOf(json.code || json.error) || "rejected", reason: textOf(json.reason || json.error) || "上报被拒绝" };
      }
      return { ok: true };
    } catch (error) {
      if (isDeviceRevokedResponse(error?.status, null, error)) {
        return { ...revokedFailure(error), reason: error.message };
      }
      return { ok: false, code: error.code || "network", reason: error.message || "上报失败" };
    }
  }

  async function verifyDownloaded(config, scope, { envelope, payload, flow, serverTime, observedAt, revokedSha256 }, signal) {
    const offlinePolicy = readOfflinePolicy(flow);
    const shell = await shellVersion();
    return withActiveDeviceStorage(config.deviceId, signal, () => cache.commitVerified({
      envelope,
      payload,
      trustedPublicKeys: trustedKeys(config),
      shellVersion: shell,
      scope,
      now: clock(),
      serverTime,
      observedAt,
      revokedSha256,
      offlinePolicy,
      ttlSec: readTtl(flow),
      allowUnverifiedDev: config.allowUnverifiedDev === true,
    }));
  }

  // 跨两次执行核对同一账号和槽位。只向面板传内存序号，不把身份写进回执。
  let previousScope;
  let scopeRevision = 0;
  function admission(scope, { payload, paramsCap, release, releaseId, contentSha256, offlinePolicy, degradedOffline, fromCache, expiresAt }) {
    const key = scopeKeyOf(scope);
    if (key !== previousScope) {
      previousScope = key;
      scopeRevision++;
    }
    return {
      scopeRevision,
      ...(scope.identity ? { verifiedIdentity: scope.identity } : {}),
      mode: "remote",
      allowed: true,
      payload,
      paramsCap: paramsCap ?? null,
      release,
      releaseId: releaseId ?? null,
      contentSha256,
      version: release?.version || "",
      offlinePolicy: offlinePolicy || "fail_closed",
      degradedOffline: degradedOffline === true,
      fromCache: fromCache === true,
      expiresAt: expiresAt ?? null,
      message: degradedOffline ? "网络不可用，正在使用仍在有效期内的只读缓存。" : "",
    };
  }

  async function refuseVerified(config, flowId, verdict, releaseId, callOptions) {
    const contentSha256 = verdict.contentSha256 || "";
    const numericId = Number.isInteger(Number(releaseId)) && Number(releaseId) > 0 ? Number(releaseId) : undefined;
    const reported = await reportFlowEvent("verify_fail", {
      flowId,
      ...(numericId !== undefined ? { releaseId: numericId } : {}),
      contentSha256,
      detail: { code: verdict.code, reason: verdict.reason, contentSha256 },
      signal: callOptions.signal,
      timeoutMs: callOptions.timeoutMs,
    }, config);
    if (reported.deviceRevoked) {
      return { ...denial(DEVICE_REVOKED_ERROR, reported.reason), ...reported };
    }
    return denial(verdict.code || "bad_signature", verdict.reason, { contentSha256 });
  }

  async function degradeOffline(config, scope, flowId, requireWrite, signal) {
    if (requireWrite) return denial("offline", DECISION_MESSAGES.offline);
    let last = null;
    for (const channel of channelsFor(config)) {
      const cached = await cache.readOffline({
        scope,
        channel,
        flowId,
        allowUnverifiedDev: config.allowUnverifiedDev === true,
        now: clock(),
      });
      if (cached.ok) {
        const paramsCap = await recallCap(scope, channel, flowId, cached.contentSha256);
        const changed = await checkIdentity(config, scope, signal);
        await assertActiveDevice(config, signal);
        if (changed) return changed;
        return admission(scope, {
          payload: cached.payload,
          paramsCap,
          release: {
            flowId: cached.flowId,
            version: cached.version,
            channel: cached.channel,
            contentSha256: cached.contentSha256,
          },
          contentSha256: cached.contentSha256,
          offlinePolicy: "cache_ttl",
          degradedOffline: true,
          fromCache: true,
          expiresAt: cached.expiresAt,
        });
      }
      last = cached;
      if (cached.code === "blocked" || cached.code === "revoked") break;
    }
    return denial(last?.code || "offline", last?.reason || DECISION_MESSAGES.offline);
  }

  async function fetchCatalog(callOptions) {
    let config;
    try {
      config = await readConfig();
    } catch (error) {
      return catalogFailure("config", error?.message || "无法读取远程配置");
    }
    if (config.revokedState) {
      const error = revokedErrorFromState(config.revokedState);
      return catalogFailure(DEVICE_REVOKED_CODE, error.message, revokedFailure(error));
    }
    if (!config.enabled) return { mode: "local" };
    try {
      const shell = await shellVersion();
      const json = await post(config, ROUTES.catalog, {
        shell_version: shell,
        device_id: config.deviceId,
        account_slot: config.accountSlot,
        schema_version_max: FLOW_SCHEMA_VERSION_MAX,
      }, callOptions);
      const revokedSha256 = await rememberRevocations(json);
      await assertActiveDevice(config, callOptions?.signal);
      const serverTime = field(json, "serverTime", "server_time") ?? null;
      const shellUpdate = normalizeShellUpdate(field(json, "shellUpdate", "shell_update"), shell, config.baseUrl);
      const flows = (Array.isArray(json.flows) ? json.flows : []).map(normalizeCatalogFlow);
      return { mode: "remote", ok: json.ok !== false, flows, shellVersion: shell, shellUpdate, revokedSha256, serverTime };
    } catch (error) {
      if (isDeviceRevokedResponse(error?.status, null, error)) {
        return catalogFailure(DEVICE_REVOKED_CODE, error.message, revokedFailure(error));
      }
      return catalogFailure(error.code || "network", error.message);
    }
  }

  async function prepareFlowExecution(flowId, optionsIn = {}) {
    const requireWrite = optionsIn.requireWrite === true;
    const requestedFlow = textOf(flowId);
    let config;
    try {
      config = await readConfig();
    } catch (error) {
      return denial("config", error?.message || "无法读取远程配置");
    }
    if (config.revokedState) return revokedDenial(revokedErrorFromState(config.revokedState));
    if (!config.enabled) return { mode: "local", allowed: true, payload: null, paramsCap: null };
    if (!requestedFlow) return denial("bad_envelope", "flowId 无效");
    const scope = scopeOf(config, optionsIn.accountSlot);
    if (!scope.accountSlot && !scope.deviceId) return denial("missing_scope", DECISION_MESSAGES.missing_scope);

    try {
      const { signal } = optionsIn;
      await assertActiveDevice(config, signal);
      const unavailable = await checkIdentity(config, scope, signal);
      if (unavailable) return unavailable;
      const observedAt = clock();
      const known = await currentHave(config, scope, requestedFlow);
      const shell = await shellVersion();
      const json = await post(config, ROUTES.resolve, {
        shell_version: shell,
        device_id: scope.deviceId,
        account_slot: scope.accountSlot,
        schema_version_max: FLOW_SCHEMA_VERSION_MAX,
        flows: [{
          flow_id: requestedFlow,
          ...(known.haveSha256 ? { have_sha256: known.haveSha256 } : {}),
        }],
      }, optionsIn);
      const serverTime = field(json, "serverTime", "server_time") ?? null;
      const shellUpdate = normalizeShellUpdate(field(json, "shellUpdate", "shell_update"), shell, config.baseUrl);
      const changed = await checkIdentity(config, scope, signal);
      await assertActiveDevice(config, signal);
      if (changed) return changed;
      const flow = selectFlow(json, requestedFlow);
      const revokedSha256 = await rememberRevocations(json, flow);
      const decision = textOf(field(flow, "decision"));
      const gatewayError = gatewayRejected(json);
      if (!decision || (gatewayError && decision === "allow")) {
        const code = gatewayError ? "gateway_error" : "missing_decision";
        return denial(code, DECISION_MESSAGES[code], { shellUpdate, upgradeRequired: upgradeRequiredFor(code, shellUpdate) });
      }
      const release = releaseOf(flow);
      const channel = textOf(field(release, "channel") || known.channel || config.channel) || "prod";
      if (shellUpdate?.required === true && decision === "allow") {
        await blockDecision(scope, requestedFlow, channel, "deny_shell_too_old");
        return denial("deny_shell_too_old", DECISION_MESSAGES.deny_shell_too_old, {
          shellUpdate,
          upgradeRequired: true,
          contentSha256: contentShaOf(release),
        });
      }
      if (decision !== "allow") {
        await blockDecision(scope, requestedFlow, channel, decision);
        return denial(decision, field(flow, "reason", "message"), {
          shellUpdate,
          upgradeRequired: upgradeRequiredFor(decision, shellUpdate),
          contentSha256: contentShaOf(release),
        });
      }

      const sha = contentShaOf(release);
      if (!/^[0-9a-f]{64}$/.test(sha)) return denial("bad_envelope", "允许决定缺少内容摘要", { shellUpdate });
      const paramsCap = readParamsCap(flow);
      const unchanged = field(flow, "unchanged") === true;
      if (unchanged) {
        const cached = await cache.lookup({
          scope,
          flowId: requestedFlow,
          channel,
          contentSha256: sha,
          purpose: "read",
          allowUnverifiedDev: config.allowUnverifiedDev === true,
          now: clock(),
        });
        if (cached.ok) {
          const verdict = await verifyDownloaded(config, scope, {
            envelope: release,
            payload: cached.payloadText,
            flow,
            serverTime,
            observedAt,
            revokedSha256,
          }, signal);
          await assertActiveDevice(config, signal);
          if (!verdict.ok) return refuseVerified(config, requestedFlow, verdict, release.id, optionsIn);
          const parsed = JSON.parse(verdict.payloadText);
          await rememberCap(scope, channel, requestedFlow, verdict.contentSha256, paramsCap, signal);
          await assertActiveDevice(config, signal);
          return admission(scope, {
            payload: parsed,
            paramsCap,
            release: verdict.envelope,
            releaseId: release.id,
            contentSha256: verdict.contentSha256,
            offlinePolicy: readOfflinePolicy(flow),
            degradedOffline: false,
            fromCache: true,
            expiresAt: verdict.expiresAt,
          });
        }
      }

      const downloaded = await post(config, ROUTES.payload, {
        flow_id: requestedFlow,
        content_sha256: sha,
        device_id: scope.deviceId,
        account_slot: scope.accountSlot,
        shell_version: shell,
        schema_version_max: FLOW_SCHEMA_VERSION_MAX,
      }, optionsIn);
      const switched = await checkIdentity(config, scope, signal);
      await assertActiveDevice(config, signal);
      if (switched) return switched;
      const material = payloadMaterial(downloaded);
      if (material == null) return denial("missing_payload", "服务端没有返回载荷", { contentSha256: sha, shellUpdate });
      const downloadedRelease = releaseOf(downloaded);
      const envelope = contentShaOf(downloadedRelease)
        ? {
            ...release,
            ...downloadedRelease,
            ...(downloadedRelease.serial === undefined && release.serial !== undefined ? { serial: release.serial } : {}),
            ...(downloadedRelease.rollbackEpoch === undefined && release.rollbackEpoch !== undefined
              ? { rollbackEpoch: release.rollbackEpoch }
              : {}),
          }
        : release;
      if (flowIdOf(envelope) !== requestedFlow || contentShaOf(envelope) !== sha) {
        return denial("bad_envelope", "载荷信封与请求的工作流或摘要不一致", { contentSha256: sha, shellUpdate });
      }
      const verdict = await verifyDownloaded(config, scope, {
        envelope,
        payload: material,
        flow,
        serverTime: field(downloaded, "serverTime", "server_time") ?? serverTime,
        observedAt,
        revokedSha256,
      }, signal);
      await assertActiveDevice(config, signal);
      if (!verdict.ok) return refuseVerified(config, requestedFlow, verdict, envelope.id, optionsIn);
      const parsed = JSON.parse(verdict.payloadText);
      await rememberCap(scope, verdict.envelope.channel || channel, requestedFlow, verdict.contentSha256, paramsCap, signal);
      await assertActiveDevice(config, signal);
      return admission(scope, {
        payload: parsed,
        paramsCap,
        release: verdict.envelope,
        releaseId: envelope.id,
        contentSha256: verdict.contentSha256,
        offlinePolicy: readOfflinePolicy(flow),
        degradedOffline: false,
        fromCache: false,
        expiresAt: verdict.expiresAt,
      });
    } catch (initialError) {
      let error = initialError;
      if (isDeviceRevokedResponse(error?.status, null, error)) return revokedDenial(error);
      if (isTransportFailure(error)) {
        try {
          const { signal } = optionsIn;
          await assertActiveDevice(config, signal);
          const changed = await checkIdentity(config, scope, signal);
          return changed || await degradeOffline(config, scope, requestedFlow, requireWrite, signal);
        } catch (fallbackError) {
          if (isDeviceRevokedResponse(fallbackError?.status, null, fallbackError)) return revokedDenial(fallbackError);
          error = fallbackError;
        }
      }
      return denial(error.code || "transport", error.message || "远程规则暂时无法确认");
    }
  }

  async function refreshSigningKeys(callOptions) {
    let config;
    try {
      config = await readConfig();
    } catch (error) {
      return { ok: false, code: "config", reason: error?.message || "无法读取远程配置" };
    }
    if (config.revokedState) {
      const error = revokedErrorFromState(config.revokedState);
      return { ...revokedFailure(error), reason: error.message };
    }
    if (!config.enabled) return { ok: false, code: "disabled", reason: "远程治理未启用" };
    const observedAt = clock();
    try {
      const json = await post(config, ROUTES.keys, {
        device_id: config.deviceId,
        account_slot: config.accountSlot,
        shell_version: await shellVersion(),
      }, callOptions);
      const wrappedKeySet = field(json, "keySet", "key_set");
      const bundle = wrappedKeySet && typeof wrappedKeySet === "object" && !Array.isArray(wrappedKeySet)
        ? wrappedKeySet
        : json;
      const verified = await verifyKeySet({
        bundle,
        trustedPublicKeys: config.trustedPublicKeys,
        now: clock(),
        serverTime: field(json, "serverTime", "server_time") ?? field(bundle, "serverTime", "server_time"),
        observedAt,
      });
      if (!verified.ok) return verified;
      const merged = mergeTrustedKeys(config.trustedPublicKeys, verified.keys);
      if (!merged.ok) return merged;
      const signal = callOptions?.signal;
      await assertActiveDevice(config, signal);
      if (!config.locked) {
        await withActiveDeviceStorage(config.deviceId, signal, async (existing) => {
          if (existing && typeof existing === "object") {
            await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...existing, trustedPublicKeys: merged.keys });
          }
        });
      }
      keyOverlay = merged.keys;
      return { ok: true, code: "ok", reason: "", keys: merged.keys, signingKeyId: verified.signingKeyId };
    } catch (error) {
      if (isDeviceRevokedResponse(error?.status, null, error)) {
        return { ...revokedFailure(error), reason: error.message };
      }
      if (error?.code === "auth_required") {
        return { ok: false, code: "auth_required", reason: error.message };
      }
      return { ok: false, code: error.code || "network", reason: error.message || "公钥刷新失败" };
    }
  }

  async function deleteDevice({ deviceId, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const id = textOf(deviceId);
    const fail = (outcome, httpStatus, message) => ({
      ok: false,
      remoteRemoved: false,
      outcome,
      httpStatus,
      deviceId: id,
      message,
    });
    let config;
    try {
      config = await readConfig();
    } catch (error) {
      return fail("http_error", null, error?.message || "无法读取远程配置");
    }
    if (!id || !config.baseUrl) {
      return fail("http_error", null, "缺少设备 ID 或网关地址。");
    }
    const sendDelete = (activeIndustryCode) => requestJson(`${config.baseUrl}${FLOW_DEVICE_ROUTES.delete(id)}`, {
      method: "DELETE",
      headers: { Accept: "application/json", ...industryHeaders(activeIndustryCode) },
      credentials: "include",
      cache: "no-store",
      redirect: "error",
    }, { signal, timeoutMs });
    try {
      let { response, rawBody, requestSignal } = await sendDelete(config.industryCode);
      let httpStatus = response?.status ?? null;
      if (httpStatus === 400 && config.industryCode && isIdentityIllegal(rawBody, rawBody?.data)) {
        await clearStaleIndustryCode(config);
        ({ response, rawBody, requestSignal } = await sendDelete(""));
        httpStatus = response?.status ?? null;
      }
      if (httpStatus === 404 || httpStatus === 410) {
        return { ok: true, remoteRemoved: true, outcome: "already_absent", httpStatus, deviceId: id };
      }
      if (httpStatus === 403 && isCrossSiteForbidden(rawBody, rawBody?.data)) {
        return fail("cross_site_forbidden", httpStatus, CROSS_SITE_FORBIDDEN_MESSAGE);
      }
      if (httpStatus === 401 || httpStatus === 403 || [rawBody, rawBody?.data].some(body => textOf(body?.code ?? body) === "-702")) {
        return fail("auth_required", httpStatus, AUTH_REQUIRED_MESSAGE);
      }
      if (requestSignal.aborted) {
        const message = signal?.aborted ? REQUEST_ABORTED_MESSAGE : "请求超时";
        return fail("offline", httpStatus, message);
      }
      const payload = unwrapBody(rawBody);
      const accepted = httpStatus >= 200 && httpStatus < 300;
      if (accepted && !gatewayRejected(rawBody) && payload.ok === true && payload.deleted === true && payload.deviceId === id) {
        const receipt = payload.receipt ?? payload;
        return {
          ok: true,
          remoteRemoved: true,
          outcome: "deleted",
          httpStatus,
          deviceId: id,
          receipt: {
            revokedTokenCount: receipt.revokedTokenCount ?? 0,
            cancelledTaskCount: receipt.cancelledTaskCount ?? 0,
            cleanedBotBindingCount: receipt.cleanedBotBindingCount ?? 0,
            closedSseCount: receipt.closedSseCount ?? 0,
          },
        };
      }
      const message = accepted ? "网关未返回有效的设备移除回执。" : `设备移除请求失败（HTTP ${httpStatus}）。`;
      return fail("http_error", httpStatus, message);
    } catch (error) {
      return fail("offline", null, signal?.aborted ? REQUEST_ABORTED_MESSAGE : (error?.message || "网络不可用"));
    }
  }

  async function clearCache() {
    keyOverlay = null;
    await storage.remove(FLOW_RELEASE_STORAGE_KEYS.cache);
    await storage.remove(FLOW_RELEASE_STORAGE_KEYS.decisions);
    await storage.remove(FLOW_RELEASE_STORAGE_KEYS.keys);
    return { ok: true };
  }

  return {
    fetchCatalog: (callOptions) => exclusive(() => fetchCatalog(callOptions)),
    prepareFlowExecution: (flowId, callOptions) => exclusive(() => prepareFlowExecution(flowId, callOptions)),
    reportFlowEvent: (event, info) => reportFlowEvent(event, info),
    refreshSigningKeys: (callOptions) => exclusive(() => refreshSigningKeys(callOptions)),
    deleteDevice,
    clearCache: () => exclusive(clearCache),
    getConfig: () => exclusive(readConfig),
  };
}

function capStorageKey(scope, channel, flowId) {
  return `${FLOW_RELEASE_STORAGE_KEYS.cache}:cap:${scopeKeyOf(scope)}\u0000${channel}\u0000${flowId}`;
}

export function getDefaultFlowReleaseClient() {
  if (!defaultClient) {
    const storage = sharedStorage();
    defaultClient = createFlowReleaseClient({
      storage,
      getConfig: () => loadFlowReleaseConfig(storage),
      getIdentity: (baseUrl, code, callOptions) => fetchGatewayIdentity(baseUrl, globalThis.fetch, code, {
        ...callOptions,
        onClearIndustryCode: async (staleCode) => {
          await withFlowReleaseDeviceLock(async () => {
            const saved = await storage.get(FLOW_RELEASE_STORAGE_KEYS.config);
            if (saved && typeof saved === "object" && !Array.isArray(saved) && saved.industryCode === staleCode) {
              await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { ...saved, industryCode: "" });
            }
          }).catch(() => {});
        },
      }),
      getShellVersion: () => textOf(globalThis.chrome?.runtime?.getManifest?.()?.version),
    });
  }
  return defaultClient;
}

export function setDefaultFlowReleaseClientForTest(client) {
  defaultClient = client || null;
  return defaultClient;
}
