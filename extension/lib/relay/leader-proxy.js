/**
 * Auth Leader 严格白名单上游代理与 Relay Token 签发执行器。
 *
 * 安全边界：
 * - 绝不读取 `chrome.cookies` / `document.cookie`，也绝不转发调用方 `headers`。
 * - 所有上游请求固定使用 `{ credentials: "include", cache: "no-store", redirect: "error" }`。
 * - 只允许 9 条 PageLens 白名单路径与对应 HTTP 方法，拒绝 URL、查询串、片段、路径穿越与编码斜杠。
 * - 所有 POST 代理请求与 Relay Token 签发均在请求前后双次核验当前登录 scope，防止中途切换账号或登出。
 * - 请求体与响应体递归剥离 Cookie 相关字段。
 */

import { fetchGatewayIdentity } from "../flow-release/client.js";

export const LEADER_PROXY_ALLOWED_PATHS = Object.freeze([
  "/api/identity",
  "/api/pagelens/flows/catalog",
  "/api/pagelens/flows/resolve",
  "/api/pagelens/flows/payload",
  "/api/pagelens/flows/keys",
  "/api/pagelens/flows/report",
  "/api/pagelens/flows/tasks/poll",
  "/api/pagelens/flows/tasks/:taskId/report",
  "/api/pagelens/relays/issue",
]);

const IDENTITY_PATH = "/api/identity";
const RELAY_ISSUE_PATH = "/api/pagelens/relays/issue";

const STATIC_POST_PATHS = new Set([
  "/api/pagelens/flows/catalog",
  "/api/pagelens/flows/resolve",
  "/api/pagelens/flows/payload",
  "/api/pagelens/flows/keys",
  "/api/pagelens/flows/report",
  "/api/pagelens/flows/tasks/poll",
  RELAY_ISSUE_PATH,
]);

const TASK_REPORT_PATH_RE = /^\/api\/pagelens\/flows\/tasks\/([A-Za-z0-9._~%-]{1,256})\/report$/;
const ENCODED_SLASH_RE = /%(?:2f|5c)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const COOKIE_FIELD_RE = /^(?:(?:set|cgw)[-_ ]?)?cookies?2?$/iu;
const RELAY_TOKEN_RE = /^plr_[A-Za-z0-9_-]+$/;
const MAX_COOKIE_STRIP_DEPTH = 48;
const MAX_RETRY_AFTER_LEN = 128;
const DEFAULT_TIMEOUT_MS = 6_000;

function rawObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidTaskReportPath(path) {
  const match = TASK_REPORT_PATH_RE.exec(path);
  if (!match) return false;
  const rawTaskId = match[1];
  if (!rawTaskId || rawTaskId.includes("..") || ENCODED_SLASH_RE.test(rawTaskId)) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(rawTaskId);
  } catch {
    return false;
  }
  if (!decoded || !decoded.trim()) return false;
  if (decoded === "." || decoded === ".." || decoded.includes("..")) return false;
  if (decoded.includes("/") || decoded.includes("\\")) return false;
  if (CONTROL_CHAR_RE.test(decoded)) return false;
  return true;
}

export function isAllowedLeaderProxyPath(path, method = null) {
  if (typeof path !== "string" || !path || !path.startsWith("/") || path.startsWith("//")) return false;
  if (CONTROL_CHAR_RE.test(path)) return false;
  if (path.includes("?") || path.includes("#") || path.includes("\\") || path.includes("//") || path.includes("..")) {
    return false;
  }

  let requiredMethod = "";
  if (path === IDENTITY_PATH) {
    requiredMethod = "GET";
  } else if (STATIC_POST_PATHS.has(path) || isValidTaskReportPath(path)) {
    requiredMethod = "POST";
  } else {
    return false;
  }

  if (method == null) return true;
  if (typeof method !== "string") return false;
  return method.trim().toUpperCase() === requiredMethod;
}

export function normalizeProxyBaseUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) return "";
  const value = raw.trim();
  if (!value || value.includes("?") || value.includes("#")) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.username || url.password) return "";
  const hostname = String(url.hostname || "").toLowerCase();
  const isLocal = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) return "";
  return url.href.replace(/\/+$/u, "");
}

function scopeField(value) {
  const str = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof str !== "string" || str.length > 256 || CONTROL_CHAR_RE.test(str)) return "";
  const trimmed = str.trim();
  if (!trimmed || trimmed.includes("|")) return "";
  return trimmed;
}

export function normalizeScopeTuple(raw) {
  if (!isPlainObject(raw)) return null;
  const tenantId = scopeField(raw.tenantId);
  const userId = scopeField(raw.userId);
  const identify = scopeField(raw.identify);
  const edition = scopeField(raw.edition ?? raw.clientType);
  if (!tenantId || !userId || !["0", "1"].includes(identify) || !edition) return null;
  return { tenantId, userId, identify, edition };
}

export function scopesEqual(a, b) {
  const left = normalizeScopeTuple(a);
  const right = normalizeScopeTuple(b);
  if (!left || !right) return false;
  // Relay devices share a verified account across industries and product lines.
  // Edition remains part of the wire scope as gateway metadata.
  return left.tenantId === right.tenantId
    && left.userId === right.userId
    && left.identify === right.identify;
}

export function stripCookieFields(value, depth = 0) {
  if (depth > MAX_COOKIE_STRIP_DEPTH) {
    const error = new Error("Payload nesting depth exceeded");
    error.code = "payload_too_deep";
    throw error;
  }
  if (Array.isArray(value)) {
    if (typeof value[0] === "string" && COOKIE_FIELD_RE.test(value[0].trim())) return [];
    return value.map((item) => stripCookieFields(item, depth + 1));
  }
  if (!value || typeof value !== "object") return value;
  if (typeof value.name === "string" && COOKIE_FIELD_RE.test(value.name.trim()) && Object.hasOwn(value, "value")) {
    return {};
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (COOKIE_FIELD_RE.test(key.trim())) continue;
    out[key] = stripCookieFields(item, depth + 1);
  }
  return out;
}

function createTimeoutSignal(timeoutMs) {
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (typeof globalThis.AbortSignal?.timeout === "function") {
    return { signal: globalThis.AbortSignal.timeout(ms), cleanup: () => {} };
  }
  if (typeof globalThis.AbortController === "function") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), ms);
    if (typeof timer?.unref === "function") timer.unref();
    return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
  }
  return { signal: undefined, cleanup: () => {} };
}

function readRetryAfter(response) {
  if (typeof response?.headers?.get !== "function") return "";
  const raw = response.headers.get("retry-after") ?? response.headers.get("Retry-After");
  if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw)) return "";
  return raw.trim().slice(0, MAX_RETRY_AFTER_LEN);
}

async function readJsonObject(response) {
  const contentType = typeof response?.headers?.get === "function"
    ? String(response.headers.get("content-type") || "")
    : "";
  if (contentType && /text\/html/i.test(contentType)) {
    return { parsed: false, json: null };
  }
  if (typeof response?.text === "function") {
    let text;
    try {
      text = await response.text();
    } catch {
      return { parsed: false, json: null };
    }
    if (!text || !text.trim()) return { parsed: false, json: null };
    try {
      const json = JSON.parse(text);
      return isPlainObject(json) ? { parsed: true, json } : { parsed: false, json: null };
    } catch {
      return { parsed: false, json: null };
    }
  }
  if (typeof response?.json === "function") {
    try {
      const json = await response.json();
      return isPlainObject(json) ? { parsed: true, json } : { parsed: false, json: null };
    } catch {
      return { parsed: false, json: null };
    }
  }
  return { parsed: false, json: null };
}

function unwrapIdentityPayload(body) {
  if (!isPlainObject(body)) return null;
  if (isPlainObject(body.data)) return { ...body, ...body.data };
  return body;
}

function isGatewayRejected(body) {
  if (!isPlainObject(body)) return false;
  if (body.ok === false || body.success === false || Boolean(body.error)) return true;
  if (String(body.code ?? "").trim() === "-702") return true;
  if (isPlainObject(body.data)) {
    if (body.data.ok === false || body.data.success === false || Boolean(body.data.error)) return true;
    if (String(body.data.code ?? "").trim() === "-702") return true;
  }
  return false;
}

async function resolveCurrentScope(cleanBaseUrl, fetchImpl, getIdentity) {
  try {
    const rawIdentity = typeof getIdentity === "function"
      ? await getIdentity(cleanBaseUrl)
      : await fetchGatewayIdentity(cleanBaseUrl, fetchImpl);
    const verifiedScope = normalizeScopeTuple(rawIdentity);
    if (!verifiedScope) {
      return {
        ok: false,
        status: 403,
        code: "identity_unavailable",
        error: "Unable to verify current browser identity",
        verifiedScope: null,
      };
    }
    return { ok: true, verifiedScope };
  } catch (error) {
    if (error?.code === "auth_required") {
      const status = error.status === 401 || error.status === 403 ? error.status : 401;
      return {
        ok: false,
        status,
        code: "auth_required",
        error: error.message || "Gateway authentication required",
        verifiedScope: null,
      };
    }
    return {
      ok: false,
      status: 403,
      code: "identity_unavailable",
      error: error?.message || "Unable to verify current browser identity",
      verifiedScope: null,
    };
  }
}

function validateAllowedBaseUrl(rawBaseUrl, allowedBaseUrl) {
  const cleanBaseUrl = normalizeProxyBaseUrl(rawBaseUrl);
  if (!cleanBaseUrl) {
    return {
      ok: false,
      cleanBaseUrl: "",
      error: "Base URL is invalid or not allowed",
    };
  }
  const cleanAllowed = normalizeProxyBaseUrl(allowedBaseUrl);
  if (!cleanAllowed || cleanBaseUrl !== cleanAllowed) {
    return {
      ok: false,
      cleanBaseUrl: "",
      error: cleanAllowed
        ? "Base URL does not match allowed gateway base URL"
        : "Allowed gateway base URL is not configured",
    };
  }
  return { ok: true, cleanBaseUrl, error: "" };
}

async function performWhitelistedPost({
  requestId,
  cleanBaseUrl,
  path,
  body,
  verifiedScope,
  fetchImpl,
  timeoutMs,
}) {
  let cleanBody;
  try {
    cleanBody = stripCookieFields(rawObject(body));
  } catch (error) {
    const code = error?.code || "invalid_request_body";
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 400,
      code,
      error: error?.message || "Request body could not be sanitized",
      verifiedScope,
      body: { ok: false, code },
    };
  }

  const { signal, cleanup } = createTimeoutSignal(timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${cleanBaseUrl}${path}`, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cleanBody),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 502,
      code: "upstream_unavailable",
      error: error?.message || "Upstream request failed",
      verifiedScope,
      body: { ok: false, code: "upstream_unavailable" },
    };
  } finally {
    cleanup();
  }

  if (!response) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 502,
      code: "upstream_unavailable",
      error: "Upstream returned no response",
      verifiedScope,
      body: { ok: false, code: "upstream_unavailable" },
    };
  }

  const retryAfter = readRetryAfter(response);
  const status = Number.isInteger(response.status) ? response.status : (response.ok ? 200 : 502);
  const httpOk = typeof response.ok === "boolean" ? response.ok : (status >= 200 && status < 300);
  const { parsed, json } = await readJsonObject(response);
  let sanitizedBody;
  let validJson = false;
  if (parsed) {
    try {
      sanitizedBody = stripCookieFields(json);
      validJson = true;
    } catch {
      sanitizedBody = { ok: false, code: "invalid_upstream_response" };
    }
  } else {
    sanitizedBody = { ok: false, code: "invalid_upstream_response" };
  }

  return {
    ...(requestId ? { requestId } : {}),
    ok: httpOk && validJson,
    status,
    ...(validJson ? {} : { code: "invalid_upstream_response" }),
    verifiedScope,
    body: sanitizedBody,
    ...(retryAfter ? { retryAfter } : {}),
  };
}

export async function executeLeaderProxyFetch(request, deps = {}) {
  const req = rawObject(request);
  const requestId = typeof req.requestId === "string" && req.requestId.trim() ? req.requestId.trim() : "";
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const baseCheck = validateAllowedBaseUrl(req.baseUrl, deps.allowedBaseUrl ?? "");
  if (!baseCheck.ok) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 403,
      code: "base_url_not_allowed",
      error: baseCheck.error,
      verifiedScope: null,
      body: { ok: false, code: "base_url_not_allowed" },
    };
  }

  const method = typeof req.method === "string" ? req.method.trim().toUpperCase() : "";
  const path = typeof req.path === "string" ? req.path : "";
  if (!method || !isAllowedLeaderProxyPath(path, method)) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 403,
      code: "path_not_allowed",
      error: "Requested path or method is not allowed for leader proxy",
      verifiedScope: null,
      body: { ok: false, code: "path_not_allowed" },
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 502,
      code: "upstream_unavailable",
      error: "fetch is unavailable",
      verifiedScope: null,
      body: { ok: false, code: "upstream_unavailable" },
    };
  }

  if (method === "GET" && path === IDENTITY_PATH) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${baseCheck.cleanBaseUrl}${IDENTITY_PATH}`, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: { Accept: "application/json" },
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      return {
        ...(requestId ? { requestId } : {}),
        ok: false,
        status: 502,
        code: "upstream_unavailable",
        error: error?.message || "Upstream request failed",
        verifiedScope: null,
        body: { ok: false, code: "upstream_unavailable" },
      };
    } finally {
      cleanup();
    }

    if (!response) {
      return {
        ...(requestId ? { requestId } : {}),
        ok: false,
        status: 502,
        code: "upstream_unavailable",
        error: "Upstream returned no response",
        verifiedScope: null,
        body: { ok: false, code: "upstream_unavailable" },
      };
    }

    const retryAfter = readRetryAfter(response);
    const status = Number.isInteger(response.status) ? response.status : (response.ok ? 200 : 502);
    const httpOk = typeof response.ok === "boolean" ? response.ok : (status >= 200 && status < 300);
    const { parsed, json } = await readJsonObject(response);
    let sanitizedBody;
    let validJson = false;
    if (parsed) {
      try {
        sanitizedBody = stripCookieFields(json);
        validJson = true;
      } catch {
        sanitizedBody = { ok: false, code: "invalid_upstream_response" };
      }
    } else {
      sanitizedBody = { ok: false, code: "invalid_upstream_response" };
    }

    const isAuthError = status === 401 || status === 403
      || (validJson && (
        String(sanitizedBody?.code ?? "").trim() === "-702"
        || String(sanitizedBody?.data?.code ?? "").trim() === "-702"
      ));
    if (isAuthError) {
      return {
        ...(requestId ? { requestId } : {}),
        ok: false,
        status: status === 401 || status === 403 ? status : 401,
        code: "auth_required",
        error: "Gateway authentication required",
        verifiedScope: null,
        body: validJson ? sanitizedBody : { ok: false, code: "auth_required" },
        ...(retryAfter ? { retryAfter } : {}),
      };
    }

    const verifiedScope = httpOk && validJson && !isGatewayRejected(sanitizedBody)
      ? normalizeScopeTuple(unwrapIdentityPayload(sanitizedBody))
      : null;

    if (req.scope != null) {
      if (!verifiedScope) {
        const code = validJson ? "identity_unavailable" : "invalid_upstream_response";
        return {
          ...(requestId ? { requestId } : {}),
          ok: false,
          status: httpOk ? 403 : status,
          code,
          error: "Unable to verify current browser identity",
          verifiedScope: null,
          body: { ok: false, code },
          ...(retryAfter ? { retryAfter } : {}),
        };
      }
      if (!scopesEqual(verifiedScope, req.scope)) {
        return {
          ...(requestId ? { requestId } : {}),
          ok: false,
          status: 403,
          code: "proxy_scope_mismatch",
          error: "Current browser identity scope does not match requested scope",
          verifiedScope: null,
          body: { ok: false, code: "proxy_scope_mismatch" },
          ...(retryAfter ? { retryAfter } : {}),
        };
      }
    }

    return {
      ...(requestId ? { requestId } : {}),
      ok: httpOk && validJson,
      status,
      ...(validJson ? {} : { code: "invalid_upstream_response" }),
      verifiedScope,
      body: sanitizedBody,
      ...(retryAfter ? { retryAfter } : {}),
    };
  }

  const before = await resolveCurrentScope(baseCheck.cleanBaseUrl, fetchImpl, deps.getIdentity);
  if (!before.ok) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: before.status,
      code: before.code,
      error: before.error,
      verifiedScope: null,
      body: { ok: false, code: before.code },
    };
  }

  const beforeScope = before.verifiedScope;
  if (req.scope != null && (!scopesEqual(beforeScope, req.scope) || (req.exactEdition === true && beforeScope.edition !== req.scope.edition))) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 403,
      code: "proxy_scope_mismatch",
      error: "Current browser identity scope does not match requested scope",
      verifiedScope: null,
      body: { ok: false, code: "proxy_scope_mismatch" },
    };
  }

  const res = await performWhitelistedPost({
    requestId,
    cleanBaseUrl: baseCheck.cleanBaseUrl,
    path,
    body: req.body,
    verifiedScope: beforeScope,
    fetchImpl,
    timeoutMs,
  });

  // Re-verify browser identity after the target POST to prevent mid-request account switching or logout.
  const after = await resolveCurrentScope(baseCheck.cleanBaseUrl, fetchImpl, deps.getIdentity);
  if (!after.ok) {
    const isAuthRequired = after.code === "auth_required";
    const code = isAuthRequired ? "auth_required" : "proxy_scope_mismatch";
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: isAuthRequired ? after.status : 403,
      code,
      error: isAuthRequired
        ? after.error
        : "Browser identity changed or became unavailable during proxy request",
      verifiedScope: null,
      body: { ok: false, code },
    };
  }

  const afterScope = after.verifiedScope;
  if (!scopesEqual(beforeScope, afterScope) || beforeScope.edition !== afterScope.edition ||
      (req.scope != null && (!scopesEqual(afterScope, req.scope) || (req.exactEdition === true && afterScope.edition !== req.scope.edition)))) {
    return {
      ...(requestId ? { requestId } : {}),
      ok: false,
      status: 403,
      code: "proxy_scope_mismatch",
      error: "Browser identity scope changed during proxy request",
      verifiedScope: null,
      body: { ok: false, code: "proxy_scope_mismatch" },
    };
  }

  return {
    ...res,
    verifiedScope: afterScope,
  };
}

export async function executeLeaderMintRelayToken(request, deps = {}) {
  const req = rawObject(request);
  const requestId = req.requestId;
  const method = req.method === undefined ? "POST" : (typeof req.method === "string" ? req.method.trim().toUpperCase() : "");
  const path = req.path === undefined ? RELAY_ISSUE_PATH : req.path;

  if (method !== "POST" || path !== RELAY_ISSUE_PATH) {
    return {
      ok: false,
      requestId,
      status: 403,
      code: "path_not_allowed",
      error: "Relay token mint only allows POST /api/pagelens/relays/issue",
      verifiedScope: null,
    };
  }

  const baseCheck = validateAllowedBaseUrl(req.baseUrl, deps.allowedBaseUrl ?? "");
  if (!baseCheck.ok) {
    return {
      ok: false,
      requestId,
      status: 403,
      code: "base_url_not_allowed",
      error: baseCheck.error,
      verifiedScope: null,
    };
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      requestId,
      status: 502,
      code: "upstream_unavailable",
      error: "fetch is unavailable",
      verifiedScope: null,
    };
  }

  const before = await resolveCurrentScope(baseCheck.cleanBaseUrl, fetchImpl, deps.getIdentity);
  if (!before.ok) {
    return {
      ok: false,
      requestId,
      status: before.status,
      code: before.code,
      error: before.error,
      verifiedScope: null,
    };
  }

  const beforeScope = before.verifiedScope;
  if (req.scope != null && !scopesEqual(beforeScope, req.scope)) {
    return {
      ok: false,
      requestId,
      status: 403,
      code: "proxy_scope_mismatch",
      error: "Current browser identity scope does not match requested scope",
      verifiedScope: null,
    };
  }

  const postBody = req.body !== undefined
    ? rawObject(req.body)
    : {
        ...(req.relayId ? { relayId: req.relayId } : {}),
        ...(req.machineId ? { machineId: req.machineId } : {}),
      };

  const res = await performWhitelistedPost({
    requestId: typeof requestId === "string" ? requestId : "",
    cleanBaseUrl: baseCheck.cleanBaseUrl,
    path: RELAY_ISSUE_PATH,
    body: postBody,
    verifiedScope: beforeScope,
    fetchImpl,
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });

  // Re-verify browser identity after the issue call to prevent mid-request account switching or logout.
  const after = await resolveCurrentScope(baseCheck.cleanBaseUrl, fetchImpl, deps.getIdentity);
  if (!after.ok) {
    const code = after.code === "auth_required" ? "auth_required" : "proxy_scope_mismatch";
    return {
      ok: false,
      requestId,
      status: after.code === "auth_required" ? after.status : 403,
      code,
      error: after.code === "auth_required" ? after.error : "Browser identity changed or became unavailable during relay token mint",
      verifiedScope: null,
    };
  }

  const afterScope = after.verifiedScope;
  if (!scopesEqual(beforeScope, afterScope) || beforeScope.edition !== afterScope.edition ||
      (req.scope != null && (!scopesEqual(afterScope, req.scope) || (req.exactEdition === true && afterScope.edition !== req.scope.edition)))) {
    return {
      ok: false,
      requestId,
      status: 403,
      code: "proxy_scope_mismatch",
      error: "Browser identity scope changed during relay token mint",
      verifiedScope: null,
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      requestId,
      status: res.status,
      code: res.code || (typeof res.body?.code === "string" && res.body.code) || "mint_failed",
      error: res.error || (typeof res.body?.error === "string" && res.body.error) || (typeof res.body?.message === "string" && res.body.message) || "Failed to mint relay token",
      verifiedScope: null,
    };
  }

  if (isGatewayRejected(res.body)) {
    return {
      ok: false,
      requestId,
      status: res.status >= 400 ? res.status : 403,
      code: (typeof res.body?.code === "string" && res.body.code) || (typeof res.body?.data?.code === "string" && res.body.data.code) || "mint_rejected",
      error: (typeof res.body?.error === "string" && res.body.error) || (typeof res.body?.message === "string" && res.body.message) || "Gateway rejected relay token mint",
      verifiedScope: null,
    };
  }

  const payload = isPlainObject(res.body?.data) && !res.body?.relayToken ? res.body.data : rawObject(res.body);
  const relayToken = payload.relayToken;
  const credential = payload.credential;

  if (typeof relayToken !== "string" || relayToken.length > 512 || !RELAY_TOKEN_RE.test(relayToken) || !isPlainObject(credential)) {
    return {
      ok: false,
      requestId,
      status: 502,
      code: "invalid_relay_token_response",
      error: "Gateway returned an invalid relay token payload",
      verifiedScope: null,
    };
  }

  if (typeof req.relayId === "string" && req.relayId && credential.relayId !== req.relayId) {
    return {
      ok: false,
      requestId,
      status: 403,
      code: "credential_mismatch",
      error: "Issued relay credential relayId does not match request",
      verifiedScope: null,
    };
  }

  if (typeof req.machineId === "string" && req.machineId && credential.machineId !== req.machineId) {
    return {
      ok: false,
      requestId,
      status: 403,
      code: "credential_mismatch",
      error: "Issued relay credential machineId does not match request",
      verifiedScope: null,
    };
  }

  return {
    ok: true,
    requestId,
    relayToken,
    credential,
    verifiedScope: afterScope,
  };
}
