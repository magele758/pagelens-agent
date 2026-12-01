import { dailySources } from "./catalog.js";
import { attentionItems } from "./attention.js";
import { splitThinking } from "../../lib/markdown.js";
import { streamTurn } from "../../lib/openai.js";
import { isModelReady, loadSettings, resolveModel } from "../../lib/storage.js";

export function dailyReportData(state) {
  return Object.entries(state.plan || {}).flatMap(([id, sections]) => {
    const result = state.results[id];
    const { platform, module } = dailySources[id];
    return sections.map(name => {
      const section = result?.sections.find(item => item.section === name);
      return {
        platform, module, section: name,
        status: !section ? "未完成" : section.meta?.type === "metrics" ? "已读取指标" :
          section.complete ? "已核对" : "部分读取",
        count: section?.records.length ?? null,
        added: section?.previousDelta != null ? section.added?.length ?? 0 : null,
        updated: section?.previousDelta != null ? section.changed?.length ?? 0 : null,
        previousDelta: section?.previousDelta ?? null,
        yesterdayDelta: section?.yesterdayDelta ?? null,
      };
    });
  });
}

export function parseDailyHighlights(content) {
  const { answer } = splitThinking(content);
  const json = answer.match(/^```(?:json)?\s*([\s\S]+?)\s*```$/iu)?.[1] ?? answer;
  try {
    const { 要点 } = JSON.parse(json);
    return Array.isArray(要点) ? 要点.filter(value => typeof value === "string" && value.trim())
      .slice(0, 3).map(value => value.trim().slice(0, 280)) : [];
  } catch {
    return [];
  }
}

export async function summarizeDailyRun(state, signal) {
  signal?.throwIfAborted();
  const facts = attentionItems(state).map(({ platform, label, value, partial }) => ({
    平台: platform, 事项: label, 数量: value, 部分读取: Boolean(partial),
  }));
  if (!facts.length) return { highlights: [] };
  try {
    const model = resolveModel(await loadSettings(), "text");
    if (!isModelReady(model)) return { note: "配置文本模型后，可生成 AI 摘要。" };
    const { content, reasoning } = await streamTurn(model, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000), onReasoningDelta: () => {},
      messages: [
        { role: "system", content: '用简体中文汇总待办，给出至多两条简短的优先处理建议，每条最多40字。只输出 JSON 对象 {"要点":["建议"]}。只使用给定数量与事项，保留部分读取说明，不把可能重叠的状态相加。' },
        { role: "user", content: JSON.stringify(facts) },
      ],
    });
    const highlights = content === reasoning ? [] : parseDailyHighlights(content);
    return highlights.length ? { highlights } : { note: "模型未返回可用摘要。" };
  } catch (error) {
    signal?.throwIfAborted();
    const status = error.message?.match(/^[45]\d\d\b/u)?.[0];
    const note = error.name === "TimeoutError" ? "模型响应超时。" : status ? `模型请求失败（${status}）。` : "无法连接当前模型。";
    return { note };
  }
}
