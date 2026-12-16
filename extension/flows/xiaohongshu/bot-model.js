import { industryHeaders } from "../../lib/flow-release/contract.js";
import { normalizeContent } from "../../lib/openai.js";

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
  const local = gateway.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(gateway.hostname);
  if (status?.enabled === false || status?.hasHostPermission === false ||
      (!local && gateway.protocol !== "https:") || gateway.username || gateway.password || /[?#]/.test(base)) {
    throw new Error("请先连接并授权工作流网关。");
  }
  const endpoint = `${base}/api/model-proxy/v1/chat/completions`;
  const industry = industryHeaders(status.industryCode);
  const edition = status.identity?.edition ?? status.identity?.clientType;
  if (edition && (status.industryCode || String(edition).startsWith("0-")) && edition !== `0-${status.industryCode}`) {
    throw new Error("工作流网关的行业与当前账号不一致。");
  }
  return async function complete({ messages, temperature, maxTokens, signal }) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(25_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    let json;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        headers: { Accept: "application/json", "Content-Type": "application/json", ...industry },
        body: JSON.stringify({
          model: "auto", messages, temperature, max_tokens: maxTokens, stream: false,
          thinking: { type: "disabled" },
        }),
        signal: requestSignal,
      });
      if (response.ok) json = await response.json();
      requestSignal.throwIfAborted();
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error("工作流网关模型请求超时。");
      throw new Error("工作流网关模型请求失败，请检查网络和登录状态。");
    }
    const envelopes = [json, json?.data];
    if ([401, 403].includes(response.status) || envelopes.some(body => String(body?.code) === "-702")) {
      throw new Error("请重新登录工作流网关并确认模型权限。");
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
