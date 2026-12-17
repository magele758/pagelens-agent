import { industryHeaders } from "../../lib/flow-release/contract.js";
import { normalizeContent } from "../../lib/openai.js";

export const XHS_AUTO_MODEL = "auto";
export const XHS_GATEWAY_DEFAULT_MODEL = "__gateway_default__";
export const XHS_GATEWAY_MODEL_LABEL = "网关默认模型 (auto)";

const MODEL_COMPLETIONS_PATH = "/api/model-proxy/v1/chat/completions";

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

export function createXhsGatewayDefaultCompletion(options = {}, { fetchImpl = globalThis.fetch, timeoutMs = 45_000 } = {}) {
  const candidate = resolveXhsGatewayModelCandidate(options);
  if (!candidate) throw new Error("请先连接并授权工作流网关，或在「设置 → 模型连接」配置文本模型。");
  return createGatewayCompletion({
    ...candidate,
    fetchImpl,
    timeoutMs,
    authError: "请先登录工作流网关后再使用默认文本模型，或在「设置 → 模型连接」配置文本模型。",
    readErrorBody: true,
  });
}

// The caller supplies the verified gateway for this task. Neither the dispatch
// parameters nor the user's preferred chat provider can redirect analysis.
export function createXhsBotCompletion(status, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(status?.baseUrl || "").trim().replace(/\/+$/, "");
  let gateway;
  try {
    gateway = new URL(base);
  } catch {
    throw new Error("请先连接并授权工作流网关。");
  }
  if (status?.enabled === false || status?.hasHostPermission === false ||
      !isSafeGatewayUrl(gateway, base)) {
    throw new Error("请先连接并授权工作流网关。");
  }
  const endpoint = `${base}${MODEL_COMPLETIONS_PATH}`;
  const industry = industryHeaders(status.industryCode);
  const edition = status.identity?.edition ?? status.identity?.clientType;
  if (edition && (status.industryCode || String(edition).startsWith("0-")) && edition !== `0-${status.industryCode}`) {
    throw new Error("工作流网关的行业与当前账号不一致。");
  }
  return createGatewayCompletion({
    endpoint, headers: industry, fetchImpl, timeoutMs: 25_000, authError: "请重新登录工作流网关并确认模型权限。",
  });
}

function createGatewayCompletion({ endpoint, headers, fetchImpl, timeoutMs, authError, readErrorBody = false }) {
  return async function complete({ messages, temperature, maxTokens, signal }) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    let json;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          model: XHS_AUTO_MODEL, messages, temperature, max_tokens: maxTokens, stream: false,
          thinking: { type: "disabled" },
        }),
        signal: requestSignal,
      });
      if (response.ok) json = await response.json();
      else if (readErrorBody && ![401, 403].includes(response.status)) {
        try {
          json = await response.json();
        } catch {
          // Keep the HTTP status when the gateway error has no JSON envelope.
        }
      }
      requestSignal.throwIfAborted();
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error("工作流网关模型请求超时。");
      throw new Error("工作流网关模型请求失败，请检查网络和登录状态。");
    }
    const envelopes = [json, json?.data];
    if ([401, 403].includes(response.status) || envelopes.some(body => String(body?.code) === "-702")) {
      throw new Error(authError);
    }
    if (!response.ok) throw new Error(`工作流网关模型不可用（HTTP ${response.status}）。`);
    const choice = (json?.choices ?? json?.data?.choices)?.[0];
    const text = normalizeContent(choice?.message?.content).trim();
    if (!text || envelopes.some(body => body?.error || body?.ok === false || body?.success === false || Number(body?.code) < 0) ||
        ["length", "max_tokens", "content_filter"].includes(choice.finish_reason)) {
      throw new Error("工作流网关模型未返回完整的分析结果。");
    }
    return text;
  };
}
