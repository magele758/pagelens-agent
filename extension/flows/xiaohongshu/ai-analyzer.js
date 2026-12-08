/**
 * LLM-powered marketing qualification, feed pre-screening, and search keyword suggestion
 * for Xiaohongshu lead discovery.
 * Wave 0 contract stub — full implementation owned by subtask `xhs-ai-analyzer`.
 */

export const XHS_MARKETING_GOAL_KEY = "pagelens.xhs.marketingGoal.v1";

export async function loadMarketingGoal(_storage) {
  return "";
}

export async function saveMarketingGoal(goal, _storage) {
  return String(goal ?? "").trim();
}

export async function resolveXhsTextModel(_options = {}) {
  return { ready: false, model: null, reason: "未配置可用文本模型。" };
}

export async function suggestXhsSearchKeywords(_options = {}) {
  return { ok: false, status: "model-unavailable", keywords: [], error: "未配置可用文本模型。" };
}

export async function screenXhsFeedNotes({ notes = [] } = {}) {
  return {
    status: "skipped",
    decisions: new Map(),
    selectedNotes: Array.isArray(notes) ? [...notes] : [],
    skippedNotes: [],
    warning: "",
  };
}

export async function analyzeXhsLeadsWithModel({ leads = [] } = {}) {
  return {
    leads: Array.isArray(leads) ? [...leads] : [],
    noteInsights: [],
    marketSummary: null,
    analysisStatus: {
      status: "skipped",
      analyzedNotes: 0,
      analyzedLeads: 0,
      filteredIrrelevant: 0,
      modelName: "",
      warning: "",
    },
  };
}
