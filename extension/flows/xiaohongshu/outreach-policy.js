export const XHS_OUTREACH_LEDGER_KEY = "pagelens.xhs.outreachLedger.v1";

export const XHS_OUTREACH_TIERS = Object.freeze({
  conservative: Object.freeze({
    id: "conservative",
    label: "保守/新号（推荐）",
    description: "适合新号或测试账号：私信 2人/时 · 5人/天，间隔 3-7 分钟；评论 5条/时 · 15条/天，间隔 60-150 秒；每 20 分钟强制休息 10-15 分钟。",
    dm: Object.freeze({ hourlyCap: 2, dailyCap: 5, minIntervalSec: 180, maxIntervalSec: 420, maxUnrepliedPerStranger: 1 }),
    comment: Object.freeze({ hourlyCap: 5, dailyCap: 15, minIntervalSec: 60, maxIntervalSec: 150 }),
    sessionBurstLimit: 5,
    restBreakMinSec: 600,
    restBreakMaxSec: 900,
    activeHours: Object.freeze({ startHour: 8, startMinute: 30, endHour: 22, endMinute: 30 }),
    userCooldownDays: 7,
  }),
  standard: Object.freeze({
    id: "standard",
    label: "标准/养熟老号",
    description: "适合活跃 30 天以上老号：私信 4人/时 · 12人/天，间隔 1.5-4 分钟；评论 10条/时 · 30条/天，间隔 45-120 秒。",
    dm: Object.freeze({ hourlyCap: 4, dailyCap: 12, minIntervalSec: 90, maxIntervalSec: 240, maxUnrepliedPerStranger: 1 }),
    comment: Object.freeze({ hourlyCap: 10, dailyCap: 30, minIntervalSec: 45, maxIntervalSec: 120 }),
    sessionBurstLimit: 8,
    restBreakMinSec: 600,
    restBreakMaxSec: 900,
    activeHours: Object.freeze({ startHour: 8, startMinute: 30, endHour: 22, endMinute: 30 }),
    userCooldownDays: 7,
  }),
  pro: Object.freeze({
    id: "pro",
    label: "专业/蓝V企业号",
    description: "适合已认证专业号：私信 6人/时 · 20人/天，间隔 1-3 分钟；评论 12条/时 · 40条/天，间隔 35-90 秒。",
    dm: Object.freeze({ hourlyCap: 6, dailyCap: 20, minIntervalSec: 60, maxIntervalSec: 180, maxUnrepliedPerStranger: 1 }),
    comment: Object.freeze({ hourlyCap: 12, dailyCap: 40, minIntervalSec: 35, maxIntervalSec: 90 }),
    sessionBurstLimit: 10,
    restBreakMinSec: 600,
    restBreakMaxSec: 780,
    activeHours: Object.freeze({ startHour: 8, startMinute: 30, endHour: 22, endMinute: 30 }),
    userCooldownDays: 7,
  }),
});

export const DEFAULT_MESSAGE_TEMPLATES = Object.freeze([
  "你好 {nickname}，看到你在《{noteTitle}》下也在关注 {topic}，我刚好整理了一套实操避坑清单，方便交流一下你最卡在哪一步吗？",
  "哈喽 {nickname}～刚在 {topic} 相关笔记里刷到你的留言，我也踩过类似的坑，如果你需要对比思路可以直接在小红书聊。",
  "{nickname} 你好，看到你对《{noteTitle}》里的 {topic} 很感兴趣，我们最近刚好做过一轮实测，有想了解的细节随时问我。",
]);

export const DEFAULT_OUTREACH_CONFIG = Object.freeze({
  realSendEnabled: false,
  tier: "conservative",
  channel: "comment_reply",
  executionMode: "dry_run",
  templates: DEFAULT_MESSAGE_TEMPLATES,
  respectActiveHours: true,
  maxPerRun: 5,
});

export function normalizeOutreachConfig(input = {}) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function checkMessageSafety(text) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function computeTextSimilarity(a, b) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function renderMessageTemplate(template, lead) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function isWithinActiveHours(dateOrMs, activeHours) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function createEmptyLedger() {
  return { version: 1, entries: [], reachedUsers: {} };
}

export async function loadOutreachLedger(storage) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export async function saveOutreachLedger(ledger, storage) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function getQuotaSnapshot(ledger, { tier = "conservative", channel = "comment_reply", now = Date.now() } = {}) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function planOutreachBatch({ leads = [], config = {}, ledger = createEmptyLedger(), now = Date.now(), random = Math.random } = {}) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}

export function recordOutreachAttempt(ledger, attempt) {
  throw new Error("Wave 0 stub: implement in policy subtask");
}
