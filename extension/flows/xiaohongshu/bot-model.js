import { industryHeaders } from "../../lib/flow-release/contract.js";
import { expandChatTokens, normalizeContent } from "../../lib/openai.js";

export const XHS_AUTO_MODEL = "auto";
export const XHS_GATEWAY_DEFAULT_MODEL = "__gateway_default__";
export const XHS_GATEWAY_MODEL_LABEL = "网关默认模型 (auto)";

const MODEL_COMPLETIONS_PATH = "/api/model-proxy/v1/chat/completions";

// Closed transport codes for ai-analyzer.js / remote-task.js. Gateway
// precondition failures keep their existing messages and are not in this set.
export const BOT_MODEL_ERROR_CODES = Object.freeze({
  TIMEOUT: "model_timeout",
  AUTH_REQUIRED: "model_auth_required",
  HTTP_4XX: "model_http_4xx",
  HTTP_5XX: "model_http_5xx",
  NETWORK: "model_network",
  CONTENT_FILTERED: "model_content_filtered",
  TRUNCATED: "model_truncated",
  INCOMPLETE: "model_incomplete",
});

const BOT_MODEL_ERROR_CODE_SET = new Set(Object.values(BOT_MODEL_ERROR_CODES));

// Marks errors this module raised. A foreign throw can copy an allowlisted
// code and a private message; rethrowTransport must not treat that as ours.
const BOT_MODEL_INTERNAL = Symbol("botModelError");

// Chrome MV3 terminates a service worker when one fetch() has not received
// response headers within 30s. Stay under that limit, then keep the longer
// completion timer only for body / SSE reading.
export const BOT_MODEL_HEADER_TIMEOUT_MS = 25_000;
export const BOT_MODEL_SW_KEEPALIVE_MS = 20_000;

const TIMEOUT_FLOOR_MS = 45_000;
const TIMEOUT_CAP_MS = 120_000;
const ERROR_BODY_TIMEOUT_MS = 2_000;
const ERROR_BODY_MAX_BYTES = 64 * 1024;
const TIMEOUT_MS_PER_TOKEN = 35;
const RETRY_TOKEN_CAP = 8192;

function isSafeGatewayUrl(gateway, baseUrl) {
  const local = gateway.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(gateway.hostname);
  return (local || gateway.protocol === "https:") && !gateway.username && !gateway.password && !/[?#]/.test(baseUrl);
}

function normalizeGatewayBaseUrl(raw) {
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  try {
    const gateway = new URL(value);
    return isSafeGatewayUrl(gateway, value) ? gateway.href.replace(/\/+$/, "") : "";
  } catch {
    return "";
  }
}

function gatewayModelCandidate(baseUrl, headers, source) {
  return { baseUrl, endpoint: `${baseUrl}${MODEL_COMPLETIONS_PATH}`, headers, source, label: XHS_GATEWAY_MODEL_LABEL };
}

export function resolveXhsGatewayModelCandidate({ flowReleaseStatus, gatewayBaseUrl, crmBaseUrl } = {}) {
  const flowEnabled = Boolean(flowReleaseStatus && typeof flowReleaseStatus === "object" && flowReleaseStatus.enabled !== false);
  const flowBaseUrl = flowEnabled ? normalizeGatewayBaseUrl(flowReleaseStatus.baseUrl) : "";
  if (flowBaseUrl && flowReleaseStatus.hasHostPermission !== false) {
    try {
      return gatewayModelCandidate(flowBaseUrl, industryHeaders(flowReleaseStatus.industryCode), "flow-release");
    } catch {
      // An invalid industry must not silently route through the same gateway without its header.
    }
  }
  const baseUrl = [gatewayBaseUrl, crmBaseUrl].map(normalizeGatewayBaseUrl).find(base => base && base !== flowBaseUrl);
  return baseUrl ? gatewayModelCandidate(baseUrl, {}, "gateway-url") : null;
}

function botModelError(message, code) {
  const error = new Error(message);
  error.code = code;
  error[BOT_MODEL_INTERNAL] = true;
  return error;
}

function isAbortError(error) {
  return error?.name === "AbortError";
}

/**
 * Positive finite `overrideMs` wins so tests can pin the clock.
 * Otherwise scale with the output budget and clamp to 45s–120s.
 * 1200 -> 45_000, 2400 -> 84_000, 3000 -> 105_000, 3429+ -> 120_000.
 */
export function resolveBotModelTimeoutMs(maxTokens, overrideMs) {
  if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) return overrideMs;
  const tokens = Number(maxTokens) || 1200;
  return Math.min(TIMEOUT_CAP_MS, Math.max(TIMEOUT_FLOOR_MS, Math.round(tokens * TIMEOUT_MS_PER_TOKEN)));
}

function bindRequestSignal(external, totalMs) {
  const controller = new AbortController();
  let timedOut = false;
  let capTimer;
  const abortTimeout = () => {
    if (timedOut || controller.signal.aborted) return;
    timedOut = true;
    controller.abort(botModelError("工作流网关模型请求超时。", BOT_MODEL_ERROR_CODES.TIMEOUT));
  };
  const headerMs = Math.min(BOT_MODEL_HEADER_TIMEOUT_MS, totalMs);
  const headerTimer = globalThis.setTimeout(abortTimeout, headerMs);
  const totalTimer = globalThis.setTimeout(abortTimeout, totalMs);
  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort(external.reason);
  };
  if (external) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    clearHeader() {
      globalThis.clearTimeout(headerTimer);
    },
    // Aborts the same signal passed to fetch. Does not set timedOut, so a
    // stalled 4xx body still classifies as model_http_4xx.
    armErrorBodyCap(capMs) {
      globalThis.clearTimeout(capTimer);
      capTimer = globalThis.setTimeout(() => {
        capTimer = undefined;
        if (!controller.signal.aborted) controller.abort();
      }, capMs);
      return () => {
        globalThis.clearTimeout(capTimer);
        capTimer = undefined;
      };
    },
    clear() {
      globalThis.clearTimeout(headerTimer);
      globalThis.clearTimeout(totalTimer);
      globalThis.clearTimeout(capTimer);
      capTimer = undefined;
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function rethrowTransport(error, external, timedOut) {
  if (external?.aborted) {
    if (isAbortError(external.reason)) throw external.reason;
    external.throwIfAborted();
  }
  // A status we already classified (401, stalled 429, content filter) must win
  // over the body timer. Only errors this module raised carry that code.
  if (error?.[BOT_MODEL_INTERNAL] === true && BOT_MODEL_ERROR_CODE_SET.has(error?.code)) throw error;
  if (timedOut) {
    throw botModelError("工作流网关模型请求超时。", BOT_MODEL_ERROR_CODES.TIMEOUT);
  }
  // An AbortError that the caller did not raise and that is not our deadline
  // is untrusted transport. Drop its code and message.
  throw botModelError("工作流网关模型请求失败，请检查网络和登录状态。", BOT_MODEL_ERROR_CODES.NETWORK);
}

function cancelResponseBody(response) {
  try {
    response?.body?.cancel?.().catch?.(() => {});
  } catch {
    // A synchronous cancel failure must not hide the status we already classified.
  }
}

function startSwKeepalive() {
  if (typeof globalThis.chrome?.runtime?.getPlatformInfo !== "function") return undefined;
  return globalThis.setInterval(() => {
    Promise.resolve().then(() => globalThis.chrome?.runtime?.getPlatformInfo?.()).catch(() => {});
  }, BOT_MODEL_SW_KEEPALIVE_MS);
}

async function readBody(response) {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error) || BOT_MODEL_ERROR_CODE_SET.has(error?.code)) throw error;
    if (response.ok) {
      throw botModelError("工作流网关模型请求失败，请检查网络和登录状态。", BOT_MODEL_ERROR_CODES.NETWORK);
    }
    return undefined;
  }
}

const RECOGNIZED_FINISH_REASONS = new Set(["stop", "end_turn", "length", "max_tokens", "tool_calls", "function_call"]);

function isLengthFinish(reason) {
  return reason === "length" || reason === "max_tokens";
}

function envelopesOf(json) {
  return [json, json?.data];
}

function isAuthEnvelope(body) {
  return String(body?.code) === "-702" || String(body?.error?.code) === "-702";
}

function hasContentFilterMarker(value) {
  const text = String(value ?? "");
  return text.toLowerCase().includes("content_filter") || text.includes("内容过滤");
}

function isContentFilterEnvelope(body) {
  if (!body || typeof body !== "object") return false;
  return hasContentFilterMarker(body.error?.code)
    || hasContentFilterMarker(body.error?.type)
    || hasContentFilterMarker(body.error?.message)
    || hasContentFilterMarker(body.code)
    || hasContentFilterMarker(body.reason)
    || hasContentFilterMarker(body.message);
}

function isGenericFailure(body) {
  if (!body || typeof body !== "object") return false;
  return Boolean(body.error) || body.ok === false || body.success === false || Number(body.code) < 0;
}

function firstChoice(json) {
  return (json?.choices ?? json?.data?.choices)?.[0];
}

function throwIfHardFailure(json, authError) {
  const envelopes = envelopesOf(json);
  if (envelopes.some(isAuthEnvelope)) {
    throw botModelError(authError, BOT_MODEL_ERROR_CODES.AUTH_REQUIRED);
  }
  const choice = firstChoice(json);
  if (choice?.finish_reason === "content_filter" || envelopes.some(isContentFilterEnvelope)) {
    throw botModelError("工作流网关模型触发内容过滤，未返回分析结果。", BOT_MODEL_ERROR_CODES.CONTENT_FILTERED);
  }
  return { envelopes, choice };
}

function httpStatusError(status) {
  const code = status >= 400 && status < 500 ? BOT_MODEL_ERROR_CODES.HTTP_4XX : BOT_MODEL_ERROR_CODES.HTTP_5XX;
  return botModelError(`工作流网关模型不可用（HTTP ${status}）。`, code);
}

function throwClassifiedHttpFailure(json, status, authError) {
  const envelopes = envelopesOf(json);
  if (envelopes.some(isAuthEnvelope)) {
    throw botModelError(authError, BOT_MODEL_ERROR_CODES.AUTH_REQUIRED);
  }
  if (firstChoice(json)?.finish_reason === "content_filter" || envelopes.some(isContentFilterEnvelope)) {
    throw botModelError("工作流网关模型触发内容过滤，未返回分析结果。", BOT_MODEL_ERROR_CODES.CONTENT_FILTERED);
  }
  throw httpStatusError(status);
}

function interpretCompletion(json, expanded, authError) {
  const { envelopes, choice } = throwIfHardFailure(json, authError);
  const finish = choice?.finish_reason;
  if (isLengthFinish(finish)) {
    if (!expanded) return { retry: true };
    throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.TRUNCATED);
  }
  const text = normalizeContent(choice?.message?.content).trim();
  if (!text || envelopes.some(isGenericFailure)) {
    throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
  }
  return { text };
}

function interpretStreamed(text, finish, expanded) {
  if (finish === "content_filter") {
    throw botModelError("工作流网关模型触发内容过滤，未返回分析结果。", BOT_MODEL_ERROR_CODES.CONTENT_FILTERED);
  }
  if (isLengthFinish(finish)) {
    if (!expanded) return { retry: true };
    throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.TRUNCATED);
  }
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
  }
  return { text: trimmed };
}

function absorbSsePayload(json, state, authError) {
  const { envelopes, choice } = throwIfHardFailure(json, authError);
  const finish = choice?.finish_reason;
  if (!isLengthFinish(finish) && envelopes.some(isGenericFailure)) {
    throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
  }
  // length/max_tokens stay sticky so a later "stop" chunk cannot hide truncation.
  // Unknown strings and non-strings are not a completion signal at EOF.
  const normalizedFinish = typeof finish === "string" ? finish.trim().toLowerCase() : "";
  if (RECOGNIZED_FINISH_REASONS.has(normalizedFinish) && !isLengthFinish(state.finish)) {
    state.finish = normalizedFinish;
  }
  // Never fall back to reasoning_content / thinking. Empty delta content stays empty.
  state.text += normalizeContent(choice?.delta?.content ?? choice?.message?.content);
}

// WHATWG event-stream: CR, LF, and CRLF all terminate a line immediately.
// A trailing CR sets skipLeadingLf so a CRLF split across chunks consumes the next LF.
function takeCompleteSseLines(lineBuffer) {
  const lines = [];
  let rest = lineBuffer;
  let trailingCr = false;
  while (rest.length > 0) {
    const cr = rest.indexOf("\r");
    const lf = rest.indexOf("\n");
    if (cr === -1 && lf === -1) break;
    if (cr !== -1 && (lf === -1 || cr < lf)) {
      lines.push(rest.slice(0, cr));
      if (cr === rest.length - 1) {
        rest = "";
        trailingCr = true;
        break;
      }
      rest = rest.slice(cr + (rest.charCodeAt(cr + 1) === 10 ? 2 : 1));
    } else {
      lines.push(rest.slice(0, lf));
      rest = rest.slice(lf + 1);
    }
  }
  return { lines, rest, trailingCr };
}

function isIgnorableSseTrailing(text) {
  return !text || !text.trim() || text.trimStart().startsWith(":");
}

function dispatchSseEvent(eventDataLines, state, authError) {
  const payload = eventDataLines.join("\n");
  if (payload === "[DONE]") return "done";
  let json;
  try {
    json = JSON.parse(payload);
  } catch {
    // Malformed JSON never matches on substrings. A valid multi-line `data:`
    // payload parses here and reaches absorbSsePayload for a real filter.
    throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
  }
  absorbSsePayload(json, state, authError);
  return "event";
}

async function readEventStream(response, signal, authError) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let skipLeadingLf = false;
  let eventDataLines = [];
  let eventOtherLines = 0;
  let sawDone = false;
  const state = { text: "", finish: undefined };
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const outcome = () => ({ text: state.text, finish: state.finish });
  const handleLine = (line) => {
    if (line === "") {
      eventOtherLines = 0;
      if (eventDataLines.length === 0) return false;
      const kind = dispatchSseEvent(eventDataLines, state, authError);
      eventDataLines = [];
      return kind === "done";
    }
    if (line.startsWith(":")) return false;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = "";
    if (colon !== -1) {
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }
    if (field === "data") eventDataLines.push(value);
    else eventOtherLines += 1;
    return false;
  };
  const appendChunk = (chunkText) => {
    let text = chunkText;
    if (!text) return;
    if (skipLeadingLf) {
      skipLeadingLf = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    if (text) lineBuffer += text;
  };
  const consumeAvailable = () => {
    const taken = takeCompleteSseLines(lineBuffer);
    lineBuffer = taken.rest;
    if (taken.trailingCr) skipLeadingLf = true;
    for (let index = 0; index < taken.lines.length; index += 1) {
      if (!handleLine(taken.lines[index])) continue;
      sawDone = true;
      // [DONE] ends the stream only when nothing meaningful is already buffered after it.
      // Ignorable padding (`data: [DONE]\n\n`, `data: [DONE]\r\r`, comments) still returns now.
      const pending = taken.lines.slice(index + 1);
      if (pending.some(line => !isIgnorableSseTrailing(line)) || !isIgnorableSseTrailing(lineBuffer)) {
        throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
      }
      return true;
    }
    return false;
  };
  // A framed [DONE] may still have an incomplete UTF-8 sequence buffered in the decoder.
  // Flush it before accepting the end. A clean stream flushes to "" and still returns immediately.
  const acceptFramedDone = () => {
    if (!consumeAvailable()) return false;
    const danglingUtf8 = decoder.decode();
    if (danglingUtf8) {
      throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
    }
    return true;
  };
  const rejectUnterminated = () => {
    // Called only on clean EOF. Abort and timeout leave this function via signal.throwIfAborted().
    // ai-agent-node forwards upstream bytes verbatim and may omit the blank line after `data: [DONE]`.
    // Accept that sentinel only when earlier blank-line-terminated events already delivered content
    // and the same unframed event has no non-data junk lines.
    const delivered = state.text.trim().length > 0;
    const trailingDone = delivered && eventOtherLines === 0 && (
      (eventDataLines.length === 1
        && eventDataLines[0] === "[DONE]"
        && isIgnorableSseTrailing(lineBuffer))
      || (eventDataLines.length === 0 && /^data: ?\[DONE\]$/.test(lineBuffer))
    );
    if (trailingDone) return;
    if (isIgnorableSseTrailing(lineBuffer)) lineBuffer = "";
    // Truncated JSON, a partial `[DONE]`, or `[DONE]` before any content stays incomplete.
    if (eventDataLines.length > 0 || lineBuffer.trim().length > 0) {
      throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
    }
    // Content with neither [DONE] nor finish_reason is not a completed stream.
    if (!sawDone && !trailingDone && !state.finish) {
      throw botModelError("工作流网关模型未返回完整的分析结果。", BOT_MODEL_ERROR_CODES.INCOMPLETE);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) signal.throwIfAborted();
      const { value, done } = await reader.read();
      // Abort-triggered reader.cancel() resolves { done: true }; surface the abort/timeout first.
      if (signal?.aborted) signal.throwIfAborted();
      if (value) appendChunk(decoder.decode(value, { stream: true }));
      if (done) {
        appendChunk(decoder.decode());
        if (acceptFramedDone()) return outcome();
        rejectUnterminated();
        return outcome();
      }
      if (acceptFramedDone()) return outcome();
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { await reader.cancel(); } catch { /* already closed or aborted */ }
    try { reader.releaseLock(); } catch { /* cancel already released the lock */ }
  }
}

function isEventStream(response) {
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  return contentType.includes("text/event-stream")
    && Boolean(response.body)
    && typeof response.body.getReader === "function";
}

// Race the JSON read against abort. body.cancel() alone does not unblock a
// mock .json() that ignores cancellation, so the abort listener must reject too.
async function readJsonBody(response, signal) {
  if (!signal) return readBody(response);
  let onAbort = () => {};
  const aborted = new Promise((_, reject) => {
    onAbort = () => {
      cancelResponseBody(response);
      const reason = signal.reason;
      reject(reason instanceof Error
        ? reason
        : botModelError("工作流网关模型请求超时。", BOT_MODEL_ERROR_CODES.TIMEOUT));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([readBody(response), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Non-429 4xx may carry `{ code: -702 }`. Bound that read on the fetch signal
// so a stalled body cannot spend the completion budget or stay locked.
async function readStreamedErrorBody(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rejectAbort = () => {};
  const aborted = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  const failFromSignal = () => {
    reader.cancel().catch(() => {});
    const reason = signal?.reason;
    rejectAbort(reason instanceof Error
      ? reason
      : botModelError("工作流网关模型请求失败，请检查网络和登录状态。", BOT_MODEL_ERROR_CODES.NETWORK));
  };
  if (signal?.aborted) failFromSignal();
  else signal?.addEventListener("abort", failFromSignal, { once: true });
  const readAll = async () => {
    let text = "";
    let totalBytes = 0;
    while (true) {
      if (signal?.aborted) signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (value) {
        totalBytes += value.byteLength ?? value.length ?? 0;
        if (totalBytes > ERROR_BODY_MAX_BYTES) return undefined;
        text += decoder.decode(value, { stream: true });
      }
      if (done) {
        text += decoder.decode();
        break;
      }
    }
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text);
    } catch (error) {
      if (isAbortError(error) || (error?.[BOT_MODEL_INTERNAL] === true && BOT_MODEL_ERROR_CODE_SET.has(error?.code))) throw error;
      return undefined;
    }
  };
  // Convert both sides so a loser cannot surface as an unhandled rejection.
  const wrapped = promise => promise.then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error }),
  );
  try {
    const outcome = await Promise.race([wrapped(readAll()), wrapped(aborted)]);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    signal?.removeEventListener("abort", failFromSignal);
    await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* cancel already released the lock */ }
  }
}

async function readBoundedErrorBody(response, limit, totalMs) {
  const clearCap = limit.armErrorBodyCap(Math.min(ERROR_BODY_TIMEOUT_MS, totalMs));
  try {
    if (response?.body && typeof response.body.getReader === "function") {
      return await readStreamedErrorBody(response.body, limit.signal);
    }
    return await readJsonBody(response, limit.signal);
  } finally {
    clearCap();
  }
}

function createGatewayCompletion({ endpoint, headers, fetchImpl, timeoutMs, authError, readErrorBody = false }) {
  async function post(tokens, messages, temperature, signal, expanded) {
    signal?.throwIfAborted();
    const totalMs = resolveBotModelTimeoutMs(tokens, timeoutMs);
    const limit = bindRequestSignal(signal, totalMs);
    const keepalive = startSwKeepalive();
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        headers: {
          Accept: "text/event-stream, application/json",
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          model: XHS_AUTO_MODEL,
          messages,
          temperature,
          max_tokens: tokens,
          stream: true,
          thinking: { type: "disabled" },
        }),
        signal: limit.signal,
      });
      // Phase 1 ends the moment headers arrive. Leave the total timer armed
      // so a stalled SSE/JSON body still dies inside the completion budget.
      limit.clearHeader();
      signal?.throwIfAborted();
      if (response == null) {
        throw botModelError("工作流网关模型请求失败，请检查网络和登录状态。", BOT_MODEL_ERROR_CODES.NETWORK);
      }
      // Classify status before touching the body. A stalled 429 or 5xx must
      // not wait out the completion budget and come back as model_timeout.
      if ([401, 403].includes(response.status)) {
        cancelResponseBody(response);
        throw botModelError(authError, BOT_MODEL_ERROR_CODES.AUTH_REQUIRED);
      }
      if (!response.ok) {
        const status = response.status;
        const classifyBody = readErrorBody && status >= 400 && status < 500 && status !== 429;
        if (!classifyBody) {
          cancelResponseBody(response);
          throw httpStatusError(status);
        }
        let json;
        try {
          json = await readBoundedErrorBody(response, limit, totalMs);
        } catch (error) {
          if (signal?.aborted) throw error;
          cancelResponseBody(response);
        }
        throwClassifiedHttpFailure(json, status, authError);
      }
      if (limit.timedOut()) {
        cancelResponseBody(response);
        throw botModelError("工作流网关模型请求超时。", BOT_MODEL_ERROR_CODES.TIMEOUT);
      }
      if (isEventStream(response)) {
        const streamed = await readEventStream(response, limit.signal, authError);
        if (limit.timedOut()) throw botModelError("工作流网关模型请求超时。", BOT_MODEL_ERROR_CODES.TIMEOUT);
        signal?.throwIfAborted();
        return interpretStreamed(streamed.text, streamed.finish, expanded);
      }
      const json = await readJsonBody(response, limit.signal);
      if (limit.timedOut()) throw botModelError("工作流网关模型请求超时。", BOT_MODEL_ERROR_CODES.TIMEOUT);
      signal?.throwIfAborted();
      return interpretCompletion(json, expanded, authError);
    } catch (error) {
      rethrowTransport(error, signal, limit.timedOut());
    } finally {
      if (keepalive !== undefined) globalThis.clearInterval(keepalive);
      limit.clear();
    }
  }

  return async function complete({ messages, temperature, maxTokens, signal }) {
    let expanded = false;
    let tokens = maxTokens;
    for (;;) {
      const outcome = await post(tokens, messages, temperature, signal, expanded);
      if (!outcome.retry) return outcome.text;
      expanded = true;
      tokens = Math.min(RETRY_TOKEN_CAP, expandChatTokens(maxTokens));
    }
  };
}

export function createXhsGatewayDefaultCompletion(options = {}, { fetchImpl = globalThis.fetch, timeoutMs } = {}) {
  const candidate = resolveXhsGatewayModelCandidate(options);
  if (!candidate) throw new Error("请先连接并授权工作流网关，或在「设置 → 模型连接」配置文本模型。");
  return createGatewayCompletion({
    endpoint: candidate.endpoint,
    headers: candidate.headers,
    fetchImpl,
    timeoutMs,
    authError: "请先登录工作流网关后再使用默认文本模型，或在「设置 → 模型连接」配置文本模型。",
    readErrorBody: true,
  });
}

function preconditionError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// The caller supplies the verified gateway for this task. Neither the dispatch
// parameters nor the user's preferred chat provider can redirect analysis.
export function createXhsBotCompletion(status, { fetchImpl = globalThis.fetch, timeoutMs } = {}) {
  const base = String(status?.baseUrl || "").trim().replace(/\/+$/, "");
  let gateway;
  try {
    gateway = new URL(base);
  } catch {
    throw preconditionError("请先连接并授权工作流网关。", "gateway_not_ready");
  }
  if (status?.enabled === false || status?.hasHostPermission === false ||
      !isSafeGatewayUrl(gateway, base)) {
    throw preconditionError("请先连接并授权工作流网关。", "gateway_not_ready");
  }
  const endpoint = `${base}${MODEL_COMPLETIONS_PATH}`;
  const industry = industryHeaders(status.industryCode);
  const edition = status.identity?.edition ?? status.identity?.clientType;
  if (edition && (status.industryCode || String(edition).startsWith("0-")) && edition !== `0-${status.industryCode}`) {
    throw preconditionError("工作流网关的行业与当前账号不一致。", "industry_mismatch");
  }
  return createGatewayCompletion({
    endpoint,
    headers: industry,
    fetchImpl,
    timeoutMs,
    authError: "请重新登录工作流网关并确认模型权限。",
    readErrorBody: true,
  });
}
