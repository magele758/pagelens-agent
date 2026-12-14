/**
 * 远程任务短轮询。
 * 只用一次性 chrome.alarms / 短 setTimeout，不保持长连接。
 * 指纹浏览器克隆导致 deviceId 冲突时立刻换新 id；任何远程任务执行前必须完成 Ed25519 验签。
 */

import { createFlowReleaseClient, fetchGatewayIdentity } from "./client.js";
import { FLOW_RELEASE_STORAGE_KEYS } from "./contract.js";
import { runWebPageCollector } from "../../flows/web-collector/runtime.js";
import {
  FLOW_RELEASE_DEVICE_ID_KEY,
  FLOW_RELEASE_DEVICE_NAME_KEY,
  FLOW_RELEASE_TASK_POLLING_KEY,
  mergeFlowReleaseSettings,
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

const ALARM_ONLY_AFTER_MS = 55_000;
const CONFLICT_REPOLL_MS = 5_000;
const RATE_LIMIT_FLOOR_MS = 60_000;
const BACKOFF_STEPS_MS = Object.freeze([60_000, 120_000, 240_000, 480_000, 600_000]);
const SUPPORTED_FLOWS = Object.freeze([WEB_COLLECTOR_FLOW_ID]);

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

function readTask(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const task = json.task || json.assignment || (Array.isArray(json.tasks) ? json.tasks[0] : null);
  if (!task || typeof task !== "object" || Array.isArray(task)) return null;
  const taskId = String(task.taskId || task.task_id || task.id || "").trim();
  const flowId = String(task.flowId || task.flow_id || "").trim();
  if (!taskId || !flowId) return null;
  const params = task.params && typeof task.params === "object" && !Array.isArray(task.params) ? task.params : {};
  return {
    taskId,
    flowId,
    params,
    leaseToken: String(task.leaseToken || task.lease_token || "").trim(),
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
  let timer = null;
  let busy = false;
  let inPoll = false;
  let failureStreak = 0;
  let memoryInstanceId = "";
  let packagedCache = null;

  const executors = {
    [WEB_COLLECTOR_FLOW_ID]: (params, opts) => runWebPageCollector(params, opts),
    ...(deps.executors || {}),
  };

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

  function browserProfileHint() {
    return detectBrowserProfileHint(nav);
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
    getIdentity: baseUrl => fetchGatewayIdentity(baseUrl, fetchImpl),
    getShellVersion: () => shellVersion(),
    fetchImpl: (url, init = {}) => {
      const next = { ...init };
      if (!next.signal && typeof AbortSignal?.timeout === "function") next.signal = AbortSignal.timeout(10_000);
      return fetchImpl(url, next);
    },
  });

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

  async function postJson(url, body) {
    if (typeof fetchImpl !== "function") throw new Error("fetch 不可用");
    const init = {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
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
      await postJson(url, body);
    } catch (error) {
      await writeStatus({ lastError: error?.message || "report_failed" });
    }
    return body;
  }

  async function executeTask(config, task) {
    let prepared;
    try {
      prepared = await flowReleaseClient.prepareFlowExecution(task.flowId, { requireWrite: false });
    } catch (error) {
      const reported = await reportTask(config, task, {
        status: "failed",
        errorCode: error?.code || error?.decision || "verify_failed",
        errorMessage: error?.message || "Ed25519 验签失败",
      });
      await writeStatus({
        state: "idle",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "failed", at: now() },
        lastError: reported.errorMessage,
      });
      return;
    }
    if (!prepared || prepared.allowed !== true || prepared.mode !== "remote") {
      const reported = await reportTask(config, task, {
        status: "failed",
        errorCode: prepared?.decision || "verify_failed",
        errorMessage: prepared?.message || prepared?.reason || "Ed25519 验签未通过",
      });
      await writeStatus({
        state: "idle",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "failed", at: now() },
        lastError: reported.errorMessage,
      });
      return;
    }
    const executor = executors[task.flowId];
    if (typeof executor !== "function") {
      const reported = await reportTask(config, task, {
        status: "failed",
        errorCode: "unsupported_flow",
        errorMessage: `不支持的远程流程 ${task.flowId}`,
      });
      await writeStatus({
        state: "idle",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "failed", at: now() },
        lastError: reported.errorMessage,
      });
      return;
    }
    try {
      const result = await executor(task.params, {
        headless: true,
        paramsCap: prepared.paramsCap,
        remotePayload: prepared.payload,
      });
      await reportTask(config, task, { status: "succeeded", result });
      await writeStatus({
        state: "idle",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "succeeded", at: now() },
        lastError: "",
      });
    } catch (error) {
      const reported = await reportTask(config, task, {
        status: "failed",
        errorCode: error?.code || "execution_failed",
        errorMessage: error?.message || "任务执行失败",
      });
      await writeStatus({
        state: "idle",
        lastTask: { taskId: task.taskId, flowId: task.flowId, status: "failed", at: now() },
        lastError: reported.errorMessage,
      });
    }
  }

  async function doPoll() {
    const config = await loadConfig();
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config);
    const instanceId = await ensureInstanceId();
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
        browserProfileHint: browserProfileHint(),
        supportedFlows: [...SUPPORTED_FLOWS],
        busy,
      });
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
    if (response?.status === 401 || response?.status === 403) {
      failureStreak = 0;
      await writeStatus({ state: "auth_required", lastPollAt: now(), lastError: "auth_required" });
      await schedule(FLOW_TASK_DEFAULTS.authBackoffMs);
      return { ok: false, code: "auth_required" };
    }
    if (!response || response.status >= 500 || response.ok !== true) {
      await backoff(`http_${response?.status || "network"}`);
      return { ok: false, code: "http" };
    }
    failureStreak = 0;
    const json = await response.json?.().catch(() => null);
    if (json?.deviceIdConflict === true) {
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
    busy = true;
    try {
      await executeTask(config, task);
    } finally {
      busy = false;
    }
    await schedule(nextDelay);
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
    }
  }

  async function pollNow() {
    if (inPoll || busy) return { ok: true, busy: true, skipped: true };
    clearArmedTimer();
    return poll();
  }

  async function onAlarm(alarm) {
    if (alarm?.name && alarm.name !== FLOW_TASK_POLL_ALARM) return { skipped: true };
    if (timer != null || inPoll || busy) return { skipped: true, reason: timer != null ? "active_timer" : "busy" };
    return poll();
  }

  async function onConfigChanged() {
    const config = await loadConfig();
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config);
    return pollNow();
  }

  async function kick() {
    const config = await loadConfig();
    if (!config.enabled || config.taskPollingEnabled !== true) return stop(config);
    return poll();
  }

  async function handleMessage(msg) {
    if (msg?.type === "pl.flowTasks.status") return getStatus();
    if (msg?.type === "pl.flowTasks.pollNow") return pollNow();
    if (msg?.type === "pl.flowTasks.configChanged") return onConfigChanged();
    return { ok: false, error: "unsupported" };
  }

  return {
    kick,
    poll,
    pollNow,
    onAlarm,
    onConfigChanged,
    getStatus,
    handleMessage,
    readConfig: loadConfig,
    stop,
  };
}

export function installFlowTaskPoller(deps = {}) {
  return createFlowTaskPoller(deps);
}

export { FLOW_TASK_POLL_ALARM };
