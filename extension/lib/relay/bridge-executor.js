/**
 * Relay 受控 Bridge 工具执行器。
 * 严格按白名单（BRIDGE_READ_TOOLS / BRIDGE_ACT_TOOLS）与显式黑名单校验，
 * 为读写操作分别签发仅存内存的最小权限 token（Bot 侧已完成权限闸门审批，故无头执行跳过侧栏弹窗确认），
 * 复用同一 Bridge 实例以保持 snapshot_controls ref，并对返回结果做 cookie 键清洗与严格 UTF-8 字节截断（≤256 KiB）。
 */

import { createTokenRecord } from "../bridge/auth.js";
import { createBridge, createDefaultEnv } from "../bridge/index.js";
import { BridgeError } from "../bridge/protocol.js";
import { FLOW_TASK_DEFAULTS } from "../flow-release/task-contract.js";
import {
  BRIDGE_ACT_TOOLS,
  BRIDGE_FORBIDDEN_TOOLS,
  BRIDGE_READ_TOOLS,
} from "./protocol.js";

export const MAX_BRIDGE_RESULT_BYTES = FLOW_TASK_DEFAULTS.maxResultBytes;
export const BRIDGE_READ_CAPABILITY_PREFIX = "bridge.read:";
export const BRIDGE_ACT_CAPABILITY_PREFIX = "bridge.act:";
export const BRIDGE_READ_SCOPES = Object.freeze(["tabs:read", "page:read"]);
export const BRIDGE_ACT_SCOPES = Object.freeze(["tabs:read", "tabs:manage", "page:read", "page:act"]);

const DEFAULT_TIMEOUT_MS = 30_000;
const COOKIE_KEY_RE = /^(?:(?:set|cgw)[-_ ]?)?cookies?2?$/iu;
const URL_RE = /\b(?:https?|wss?|ftp):\/\/[^\s"'`<>]+/giu;
const SENSITIVE_URL_QUERY_KEY_RE = /(?:token|secret|password|passwd|authorization|signature|sig|api[_-]?key)$/iu;
const utf8 = new TextEncoder();

const READ_TOOL_SET = new Set(BRIDGE_READ_TOOLS);
const ACT_TOOL_SET = new Set(BRIDGE_ACT_TOOLS);

const FORBIDDEN_EXACT_TOOLS = new Set([
  ...BRIDGE_FORBIDDEN_TOOLS.filter((entry) => !entry.endsWith("*")).map((entry) => entry.toLowerCase()),
  "run_js",
  "run_flow",
  "run_agent_task",
  "agent:delegate",
  "cookies",
  "get_cookies",
  "set_cookie",
  "remove_cookie",
  "clipboard",
  "clipboard_write",
  "copy_selection_trusted",
  "paste_rich_trusted",
  "downloads",
  "download_file",
  "list_downloads",
  "upload",
  "upload_file",
  "settings:write",
  "update_settings",
  "page:js",
  "host:shell",
  "host:fs",
]);

const FORBIDDEN_TOOL_PREFIXES = Object.freeze([
  ...new Set([
    ...BRIDGE_FORBIDDEN_TOOLS.filter((entry) => entry.endsWith("*")).map((entry) => entry.slice(0, -1).toLowerCase()),
    "host:",
    "agent_task_",
    "clipboard_",
  ]),
]);

const READ_CAPABILITIES = Object.freeze(
  BRIDGE_READ_TOOLS.map((tool) => Object.freeze({
    kind: "bridge",
    id: `${BRIDGE_READ_CAPABILITY_PREFIX}${tool}`,
    title: tool,
    sideEffect: "read",
  })),
);

const ALL_CAPABILITIES = Object.freeze([
  ...READ_CAPABILITIES,
  ...BRIDGE_ACT_TOOLS.map((tool) => Object.freeze({
    kind: "bridge",
    id: `${BRIDGE_ACT_CAPABILITY_PREFIX}${tool}`,
    title: tool,
    sideEffect: "write",
  })),
]);

function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function utf8ByteLength(text) {
  return utf8.encode(text).byteLength;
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

function decodeQueryKey(rawKey) {
  try {
    return decodeURIComponent(rawKey.replace(/\+/gu, " "));
  } catch {
    return rawKey;
  }
}

function isSensitiveUrlQueryKey(rawKey) {
  return SENSITIVE_URL_QUERY_KEY_RE.test(decodeQueryKey(rawKey).trim());
}

function redactUrlQueryTokens(rawUrl) {
  const queryStart = rawUrl.indexOf("?");
  if (queryStart < 0) return rawUrl;

  const hashStart = rawUrl.indexOf("#", queryStart + 1);
  const queryEnd = hashStart < 0 ? rawUrl.length : hashStart;
  const query = rawUrl.slice(queryStart + 1, queryEnd);
  if (!query) return rawUrl;

  const parts = query.split("&");
  const safeParts = parts.filter((part) => !isSensitiveUrlQueryKey(part.split("=", 1)[0]));
  if (safeParts.length === parts.length) return rawUrl;

  const suffix = hashStart < 0 ? "" : rawUrl.slice(hashStart);
  return `${rawUrl.slice(0, queryStart)}${safeParts.length ? `?${safeParts.join("&")}` : ""}${suffix}`;
}

function redactSensitiveUrlTokens(value) {
  if (typeof value !== "string" || !value.includes("?")) return value;
  return value.replace(URL_RE, (url) => redactUrlQueryTokens(url));
}

function stripCookieFields(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactSensitiveUrlTokens(value);
  if (value == null || typeof value !== "object") return value;
  if (seen.has(value)) throw new TypeError("Circular reference");
  seen.add(value);
  try {
    if (typeof value.toJSON === "function") {
      const serialized = value.toJSON();
      if (serialized !== value) return stripCookieFields(serialized, seen);
    }
    if (Array.isArray(value)) {
      if (value.length === 2 && typeof value[0] === "string" && COOKIE_KEY_RE.test(value[0].trim())) {
        return [];
      }
      return value.map((item) => stripCookieFields(item, seen));
    }
    if (typeof value.name === "string" && COOKIE_KEY_RE.test(value.name.trim()) && Object.hasOwn(value, "value")) {
      return {};
    }
    const entries = [];
    for (const [key, item] of Object.entries(value)) {
      if (COOKIE_KEY_RE.test(key.trim())) continue;
      entries.push([key, stripCookieFields(item, seen)]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

function forbiddenError(errorMessage) {
  return { ok: false, errorCode: "bridge_tool_forbidden", errorMessage };
}

function cancelledResult() {
  return { ok: false, errorCode: "task_cancelled", errorMessage: "任务已取消" };
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(Object.assign(new Error("任务已取消"), { code: "task_cancelled", aborted: true }));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener?.("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(Object.assign(new Error("任务已取消"), { code: "task_cancelled", aborted: true }));
    };
    signal.addEventListener?.("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

export function isForbiddenBridgeTool(rawTool) {
  if (typeof rawTool !== "string") return false;
  const trimmed = rawTool.trim().toLowerCase();
  if (!trimmed) return false;
  let candidate = trimmed;
  if (candidate.startsWith(BRIDGE_READ_CAPABILITY_PREFIX)) {
    candidate = candidate.slice(BRIDGE_READ_CAPABILITY_PREFIX.length).trim();
  } else if (candidate.startsWith(BRIDGE_ACT_CAPABILITY_PREFIX)) {
    candidate = candidate.slice(BRIDGE_ACT_CAPABILITY_PREFIX.length).trim();
  }
  if (!candidate) return false;
  if (FORBIDDEN_EXACT_TOOLS.has(candidate)) return true;
  return FORBIDDEN_TOOL_PREFIXES.some((prefix) => candidate.startsWith(prefix));
}

export function parseBridgeToolSpec(rawTool, opts = {}) {
  const allowAct = opts?.allowAct ?? true;
  if (typeof rawTool !== "string") {
    return forbiddenError("Bridge 工具名必须是非空字符串。");
  }
  const trimmed = rawTool.trim();
  if (!trimmed) {
    return forbiddenError("Bridge 工具名不能为空。");
  }
  if (isForbiddenBridgeTool(trimmed)) {
    return forbiddenError(`禁止通过 Relay 调用高危 Bridge 工具：${trimmed}`);
  }

  if (trimmed.startsWith(BRIDGE_READ_CAPABILITY_PREFIX)) {
    const toolName = trimmed.slice(BRIDGE_READ_CAPABILITY_PREFIX.length);
    if (!READ_TOOL_SET.has(toolName)) {
      const reason = ACT_TOOL_SET.has(toolName)
        ? `Bridge 工具类别不匹配（${toolName} 属于写操作，不能使用 ${BRIDGE_READ_CAPABILITY_PREFIX} 前缀）。`
        : `不在允许只读清单内的 Bridge 工具：${trimmed}`;
      return forbiddenError(reason);
    }
    return {
      ok: true,
      category: "read",
      toolName,
      capabilityId: `${BRIDGE_READ_CAPABILITY_PREFIX}${toolName}`,
    };
  }

  if (trimmed.startsWith(BRIDGE_ACT_CAPABILITY_PREFIX)) {
    const toolName = trimmed.slice(BRIDGE_ACT_CAPABILITY_PREFIX.length);
    if (!ACT_TOOL_SET.has(toolName)) {
      const reason = READ_TOOL_SET.has(toolName)
        ? `Bridge 工具类别不匹配（${toolName} 属于只读操作，不能使用 ${BRIDGE_ACT_CAPABILITY_PREFIX} 前缀）。`
        : `不在允许操作清单内的 Bridge 工具：${trimmed}`;
      return forbiddenError(reason);
    }
    if (!allowAct) {
      return forbiddenError(`当前未允许执行 Bridge 写操作工具：${trimmed}`);
    }
    return {
      ok: true,
      category: "act",
      toolName,
      capabilityId: `${BRIDGE_ACT_CAPABILITY_PREFIX}${toolName}`,
    };
  }

  if (READ_TOOL_SET.has(trimmed)) {
    return {
      ok: true,
      category: "read",
      toolName: trimmed,
      capabilityId: `${BRIDGE_READ_CAPABILITY_PREFIX}${trimmed}`,
    };
  }

  if (ACT_TOOL_SET.has(trimmed)) {
    if (!allowAct) {
      return forbiddenError(`当前未允许执行 Bridge 写操作工具：${trimmed}`);
    }
    return {
      ok: true,
      category: "act",
      toolName: trimmed,
      capabilityId: `${BRIDGE_ACT_CAPABILITY_PREFIX}${trimmed}`,
    };
  }

  return forbiddenError(`不在允许清单内的 Bridge 工具：${trimmed}`);
}

export function isAllowedBridgeTool(rawTool, opts) {
  return parseBridgeToolSpec(rawTool, opts).ok;
}

export function listBridgeCapabilities(opts = {}) {
  const allowAct = opts?.allowAct ?? true;
  return allowAct ? ALL_CAPABILITIES : READ_CAPABILITIES;
}

export function clampBridgeResult(value, maxBytes = MAX_BRIDGE_RESULT_BYTES) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.floor(Number(maxBytes))
    : MAX_BRIDGE_RESULT_BYTES;

  let text;
  try {
    const sanitized = stripCookieFields(value === undefined ? null : value);
    text = JSON.stringify(sanitized);
  } catch {
    text = JSON.stringify({ error: "unserializable_result" });
  }
  if (text == null) text = "null";

  const originalBytes = utf8ByteLength(text);
  if (originalBytes <= limit) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  const baseMarker = { truncated: true, originalBytes, preview: "" };
  const baseBytes = utf8ByteLength(JSON.stringify(baseMarker));
  if (baseBytes > limit) {
    const minimal = { truncated: true, originalBytes };
    if (utf8ByteLength(JSON.stringify(minimal)) <= limit) return minimal;
    return { truncated: true };
  }

  let lo = 0;
  let hi = Math.min(text.length, Math.max(0, limit - baseBytes));
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = safeUtf16Slice(text, mid);
    const bytes = utf8ByteLength(JSON.stringify({ truncated: true, originalBytes, preview: candidate }));
    if (bytes <= limit) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return { truncated: true, originalBytes, preview: best };
}

export function createBridgeExecutor(deps = {}) {
  const {
    bridge: injectedBridge,
    session: injectedSession,
    createBridgeImpl = createBridge,
    createEnv = createDefaultEnv,
    allowedOrigins = ["*"],
    allowAct = true,
    maxResultBytes = MAX_BRIDGE_RESULT_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = () => Date.now(),
  } = deps;

  let scopedBridgePromise = null;
  let requestSeq = 0;

  function nextRequestId() {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `relay-bridge:${uuid}`;
    requestSeq += 1;
    return `relay-bridge:${now()}-${requestSeq}-${Math.random().toString(16).slice(2, 10)}`;
  }

  function getScopedBridge() {
    if (!scopedBridgePromise) {
      scopedBridgePromise = (async () => {
        const createdAt = now();
        const [readToken, actToken] = await Promise.all([
          createTokenRecord(
            {
              name: "relay-bridge-read",
              scopes: [...BRIDGE_READ_SCOPES],
              origins: allowedOrigins,
              skipIrreversible: true,
            },
            { now: createdAt },
          ),
          createTokenRecord(
            {
              name: "relay-bridge-act",
              scopes: [...BRIDGE_ACT_SCOPES],
              origins: allowedOrigins,
              skipIrreversible: true,
            },
            { now: createdAt },
          ),
        ]);

        const wrapHeadlessInject = (fn) => (
          typeof fn === "function"
            ? async (tabId, func, args = [], opts = {}) => {
                const nextOpts = opts && typeof opts === "object"
                  ? { ...opts, interactive: false }
                  : { interactive: false };
                try {
                  return await fn(tabId, func, args, nextOpts);
                } catch (err) {
                  if (err?.code === "PAGE_ACCESS_DENIED" && !(err instanceof BridgeError)) {
                    throw new BridgeError("PAGE_ACCESS_DENIED", err?.message || "未授予权限。", { retryable: false });
                  }
                  throw err;
                }
              }
            : fn
        );

        const baseEnv = createEnv();
        const scopedEnv = {
          ...baseEnv,
          ...(typeof baseEnv?.inject === "function" ? { inject: wrapHeadlessInject(baseEnv.inject) } : {}),
          ...(typeof baseEnv?.injectFrames === "function" ? { injectFrames: wrapHeadlessInject(baseEnv.injectFrames) } : {}),
          ...(typeof baseEnv?.getSettings === "function" ? {} : { getSettings: async () => ({}) }),
          ...(typeof baseEnv?.now === "function" ? {} : { now }),
          getAgentTokens: async () => [readToken.record, actToken.record],
        };
        const bridge = createBridgeImpl(scopedEnv);

        return {
          bridge,
          readSession: {
            token: readToken.token,
            sessionId: `relay-bridge-read:${readToken.record.id}`,
            agentName: "relay-bridge-read",
          },
          actSession: {
            token: actToken.token,
            sessionId: `relay-bridge-act:${actToken.record.id}`,
            agentName: "relay-bridge-act",
          },
        };
      })().catch((err) => {
        scopedBridgePromise = null;
        throw err;
      });
    }
    return scopedBridgePromise;
  }

  async function execute(rawTool, args = {}, opts = {}) {
    if (opts?.signal?.aborted) {
      return cancelledResult();
    }

    const spec = parseBridgeToolSpec(rawTool, { allowAct: opts?.allowAct ?? allowAct });
    if (!spec.ok) {
      return {
        ok: false,
        errorCode: spec.errorCode,
        errorMessage: spec.errorMessage,
      };
    }

    if (args != null && !isPlainObject(args)) {
      return {
        ok: false,
        errorCode: "BAD_ARGS",
        errorMessage: "Bridge 参数必须是对象。",
      };
    }

    const cleanArgs = args ? { ...args } : {};
    const rawTimeout = opts?.timeoutMs ?? timeoutMs;
    const effectiveTimeoutMs = Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0
      ? Math.floor(Number(rawTimeout))
      : DEFAULT_TIMEOUT_MS;

    let bridge;
    let callOpts;
    try {
      if (injectedBridge) {
        bridge = injectedBridge;
        callOpts = injectedSession ? { session: injectedSession } : {};
      } else {
        const scoped = await raceWithAbort(getScopedBridge(), opts?.signal);
        bridge = scoped.bridge;
        callOpts = { session: spec.category === "act" ? scoped.actSession : scoped.readSession };
      }
    } catch (err) {
      if (opts?.signal?.aborted || err?.aborted) {
        return cancelledResult();
      }
      return {
        ok: false,
        errorCode: String(err?.code || "bridge_execution_failed"),
        errorMessage: String(err?.message || "Bridge 工具执行失败"),
      };
    }

    if (opts?.signal?.aborted) {
      return cancelledResult();
    }

    let res;
    try {
      const pending = Promise.resolve().then(() => bridge.call(
        {
          id: nextRequestId(),
          tool: spec.toolName,
          args: cleanArgs,
          timeoutMs: effectiveTimeoutMs,
        },
        callOpts,
      ));
      res = await raceWithAbort(pending, opts?.signal);
    } catch (err) {
      if (opts?.signal?.aborted || err?.aborted) {
        return cancelledResult();
      }
      return {
        ok: false,
        errorCode: String(err?.code || "bridge_execution_failed"),
        errorMessage: String(err?.message || "Bridge 工具执行失败"),
      };
    }

    if (opts?.signal?.aborted) {
      return cancelledResult();
    }

    if (!res?.ok) {
      return {
        ok: false,
        errorCode: String(res?.error?.code || "bridge_execution_failed"),
        errorMessage: String(res?.error?.message || "Bridge 工具执行失败"),
      };
    }

    const baseResult = isPlainObject(res.result) ? res.result : { data: res.result ?? null };
    const output = Array.isArray(res.artifacts) && res.artifacts.length > 0
      ? { ...baseResult, artifacts: res.artifacts }
      : baseResult;

    const clamped = clampBridgeResult(output, opts?.maxResultBytes ?? maxResultBytes);
    const safeResult = isPlainObject(clamped) ? clamped : { data: clamped ?? null };
    return {
      ok: true,
      tool: spec.toolName,
      category: spec.category,
      capabilityId: spec.capabilityId,
      result: safeResult,
    };
  }

  return {
    execute,
    listCapabilities: (opts) => listBridgeCapabilities({ allowAct: opts?.allowAct ?? allowAct }),
    isAllowed: (rawTool, opts) => isAllowedBridgeTool(rawTool, { allowAct: opts?.allowAct ?? allowAct }),
  };
}
