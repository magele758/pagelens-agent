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

const TIERS = new Set(["conservative", "standard", "pro"]);
const CHANNELS = new Set(["comment_reply", "dm"]);
const MODES = new Set(["dry_run", "prefill_only", "live_send"]);
const FIELD_DEFAULTS = Object.freeze({
  nickname: "朋友",
  topic: "这个话题",
  noteTitle: "这篇笔记",
  intent: "相关需求",
  commentSnippet: "你的留言",
});
const DEFAULT_ACTIVE_HOURS = Object.freeze({ startHour: 8, startMinute: 30, endHour: 22, endMinute: 30 });
const DUPLICATE_THRESHOLD = 0.78;
const SESSION_REST_AFTER_SEC = 20 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const WECHAT_RE = [
  /微信|微心|威信|薇信|v信|绿泡泡|地球号/,
  /(?:^|[^a-z0-9])(?:vx|wx|weixin|wechat)(?![a-z0-9])/,
  /\+v(?![a-z0-9])|加v(?![a-z])|加微/,
];
const PHONE_RE = /(?<!\d)1[3-9](?:[\s\-–—]*\d){9}(?!\d)/u;
const CONTACT_RE = /电话|手机号|手机号码|联系方式|联络方式|联系电话|邮箱/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/u;
const QQ_RE = /(?:^|[^a-z0-9])qq(?:号|群)?(?![a-z0-9])|扣扣|企鹅号/u;
const OFFPLATFORM_RE = /二维码|淘宝|抖音|闲鱼|公众号|qr\s*code/u;
const DIVERSION_RE = /私我|看主页简介|主页简介|主页有联系|滴滴我|戳我主页|戳我一下|滴我一下/;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'，。！？、]+|(?<![@\w.-])(?:[a-z0-9-]+\.)+(?:com|cn|me|net|org|top|xyz|shop|link|cc|io|co)\b/giu;

function clampInt(value, min, max) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

function resolveTier(tier) {
  const id = String(tier || "").trim().toLowerCase();
  return TIERS.has(id) ? id : "conservative";
}

function resolveChannel(channel) {
  const id = String(channel || "").trim().toLowerCase();
  if (id === "dm" || id === "direct_message") return "dm";
  if (id === "comment" || id === "comment_reply" || id === "reply") return "comment_reply";
  return "comment_reply";
}

function tierBundle(tier, channel) {
  const tierId = resolveTier(tier);
  const channelId = resolveChannel(channel);
  const spec = XHS_OUTREACH_TIERS[tierId];
  const caps = channelId === "dm" ? spec.dm : spec.comment;
  return { tierId, channelId, spec, caps };
}

export function normalizeOutreachConfig(input = {}) {
  const realSendEnabled = input?.realSendEnabled === true;
  const tier = resolveTier(input?.tier);
  const channel = CHANNELS.has(String(input?.channel || "").trim().toLowerCase())
    ? String(input.channel).trim().toLowerCase()
    : "comment_reply";
  let executionMode = String(input?.executionMode || "").trim().toLowerCase();
  if (!MODES.has(executionMode)) executionMode = "dry_run";
  if (!realSendEnabled) executionMode = "dry_run";
  const supplied = Array.isArray(input?.templates)
    ? input.templates.filter(item => typeof item === "string").map(item => item.trim()).filter(Boolean)
    : [];
  const templates = supplied.length ? supplied : [...DEFAULT_MESSAGE_TEMPLATES];
  const respectActiveHours = input?.respectActiveHours !== false;
  const { caps } = tierBundle(tier, channel);
  const fallback = Math.min(DEFAULT_OUTREACH_CONFIG.maxPerRun, caps.dailyCap);
  const requested = input?.maxPerRun == null || input?.maxPerRun === "" ? fallback : input.maxPerRun;
  const maxPerRun = clampInt(requested, 1, caps.dailyCap);
  return {
    realSendEnabled,
    tier,
    channel,
    executionMode,
    templates,
    respectActiveHours,
    maxPerRun,
  };
}

function foldText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, "");
}

function compactText(text) {
  return foldText(text).replace(/[^\p{L}\p{N}+]+/gu, "");
}

function isInSiteHost(match) {
  const host = String(match || "")
    .replace(/^https?:\/\//u, "")
    .replace(/^www\./u, "")
    .split(/[/?#]/u)[0]
    .replace(/\.$/u, "");
  return host === "xiaohongshu.com" || host.endsWith(".xiaohongshu.com");
}

function hasExternalUrl(text) {
  const matches = foldText(text).match(new RegExp(URL_RE.source, "giu"));
  if (!matches) return false;
  return matches.some(match => !isInSiteHost(match));
}

export function checkMessageSafety(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { safe: false, reasons: ["消息为空"], matchedRules: ["empty"] };
  const normalized = foldText(trimmed);
  const compact = compactText(trimmed);
  const reasons = [];
  const matchedRules = [];
  const hit = (id, reason) => {
    matchedRules.push(id);
    reasons.push(reason);
  };
  if ([...trimmed].length > 300) hit("too_long", "消息超过300字");
  if (WECHAT_RE.some(pattern => pattern.test(compact))) hit("wechat", "疑似微信或变体导流");
  if (PHONE_RE.test(normalized)) hit("phone", "疑似手机号");
  if (CONTACT_RE.test(normalized) || EMAIL_RE.test(normalized)) hit("contact", "疑似电话或联系方式");
  if (QQ_RE.test(normalized) || QQ_RE.test(compact)) hit("qq", "疑似QQ或企鹅号");
  if (hasExternalUrl(normalized)) hit("external_url", "疑似站外链接");
  if (OFFPLATFORM_RE.test(normalized) || OFFPLATFORM_RE.test(compact)) hit("offplatform", "疑似二维码或站外平台导流");
  if (DIVERSION_RE.test(compact) || DIVERSION_RE.test(normalized)) hit("diversion", "疑似强导流话术");
  return { safe: reasons.length === 0, reasons, matchedRules };
}

function normalizeForSimilarity(text) {
  return foldText(text).replace(/[\s\p{P}\p{S}]+/gu, "");
}

function charGrams(text, size) {
  const grams = new Set();
  if (!text) return grams;
  if (text.length < size) {
    grams.add(text);
    return grams;
  }
  for (let index = 0; index <= text.length - size; index += 1) grams.add(text.slice(index, index + size));
  return grams;
}

function jaccard(left, right) {
  if (!left.size && !right.size) return 1;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  const union = left.size + right.size - shared;
  return union ? shared / union : 0;
}

export function computeTextSimilarity(a, b) {
  const left = normalizeForSimilarity(a);
  const right = normalizeForSimilarity(b);
  if (!left && !right) return 1;
  if (!left || !right) return 0;
  const bigram = jaccard(charGrams(left, 2), charGrams(right, 2));
  const trigram = jaccard(charGrams(left, 3), charGrams(right, 3));
  return (bigram + trigram) / 2;
}

function fieldValue(lead, key) {
  const aliases = {
    nickname: ["nickname", "nickName", "name"],
    topic: ["topic", "keyword"],
    noteTitle: ["noteTitle", "title"],
    intent: ["intent"],
    commentSnippet: ["commentSnippet", "comment"],
  };
  for (const alias of aliases[key] || [key]) {
    const value = lead?.[alias];
    if (value == null) continue;
    const text = String(value).replace(/[{}]/g, "").trim();
    if (text) return text;
  }
  return FIELD_DEFAULTS[key];
}

export function renderMessageTemplate(template, lead = {}) {
  return String(template ?? "").replace(/\{(nickname|topic|noteTitle|intent|commentSnippet)\}/g, (_, key) => fieldValue(lead, key));
}

function clockMinutes(date) {
  return date.getHours() * 60 + date.getMinutes();
}

export function isWithinActiveHours(dateOrMs, activeHours = DEFAULT_ACTIVE_HOURS) {
  const date = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  if (Number.isNaN(date.getTime())) return false;
  const hours = activeHours || DEFAULT_ACTIVE_HOURS;
  const start = (Number(hours.startHour) || 0) * 60 + (Number(hours.startMinute) || 0);
  const end = (Number(hours.endHour) || 0) * 60 + (Number(hours.endMinute) || 0);
  const now = clockMinutes(date);
  if (start === end) return true;
  if (start < end) return now >= start && now <= end;
  return now >= start || now <= end;
}

export function createEmptyLedger() {
  return { version: 1, entries: [], reachedUsers: {} };
}

function cleanReachMap(raw) {
  const reachedUsers = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reachedUsers;
  for (const key of Object.keys(raw)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    reachedUsers[key] = raw[key];
  }
  return reachedUsers;
}

function coerceLedger(raw) {
  let data = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return createEmptyLedger();
    try {
      data = JSON.parse(text);
    } catch {
      return createEmptyLedger();
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return createEmptyLedger();
  if (!Array.isArray(data.entries) || !data.reachedUsers || typeof data.reachedUsers !== "object" || Array.isArray(data.reachedUsers)) {
    return createEmptyLedger();
  }
  return {
    version: 1,
    entries: data.entries.filter(entry => entry && typeof entry === "object").map(entry => ({ ...entry })),
    reachedUsers: cleanReachMap(data.reachedUsers),
  };
}

function storageStore(storage) {
  if (storage?.local && typeof storage.local.get === "function") return storage.local;
  if (storage && typeof storage.get === "function") return storage;
  const chromeStore = globalThis.chrome?.storage?.local;
  if (chromeStore && typeof chromeStore.get === "function") return chromeStore;
  return null;
}

function callStorage(fn, args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    try {
      const returned = fn(...args, value => {
        const reason = globalThis.chrome?.runtime?.lastError;
        finish(reason ? new Error(reason.message || String(reason)) : null, value);
      });
      if (returned && typeof returned.then === "function") returned.then(value => finish(null, value), finish);
      else if (fn.length <= args.length) finish(null, returned);
    } catch (error) {
      finish(error);
    }
  });
}

function unwrapStored(result, key) {
  if (result == null) return null;
  if (typeof result === "object" && Object.prototype.hasOwnProperty.call(result, key)) return result[key];
  return result;
}

export async function loadOutreachLedger(storage) {
  const store = storageStore(storage);
  if (!store) return createEmptyLedger();
  try {
    const result = await callStorage(store.get.bind(store), [XHS_OUTREACH_LEDGER_KEY]);
    return coerceLedger(unwrapStored(result, XHS_OUTREACH_LEDGER_KEY));
  } catch {
    return createEmptyLedger();
  }
}

function isChromeStorageArea(store) {
  return typeof store?.remove === "function" && typeof store?.clear === "function";
}

export async function saveOutreachLedger(ledger, storage) {
  const safe = coerceLedger(ledger);
  const store = storageStore(storage);
  if (!store || typeof store.set !== "function") throw new Error("无法写入触达台账。");
  const chromeArea = isChromeStorageArea(store) || store.set.length < 2;
  if (chromeArea) await callStorage(store.set.bind(store), [{ [XHS_OUTREACH_LEDGER_KEY]: safe }]);
  else await callStorage(store.set.bind(store), [XHS_OUTREACH_LEDGER_KEY, safe]);
  return safe;
}

function entryTime(entry) {
  const value = entry?.at ?? entry?.sentAt ?? entry?.ts ?? entry?.createdAt;
  const time = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(time) ? time : NaN;
}

function entryChannel(entry) {
  const raw = String(entry?.channel || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "dm" || raw === "direct_message") return "dm";
  if (raw === "comment" || raw === "comment_reply" || raw === "reply") return "comment_reply";
  return raw;
}

function isLiveSent(entry) {
  return entry?.status === "sent" && entry?.mode === "live_send";
}

function startOfLocalDay(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function getQuotaSnapshot(ledger, { tier = "conservative", channel = "comment_reply", now = Date.now() } = {}) {
  const { tierId, channelId, caps } = tierBundle(tier, channel);
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  const dayStart = startOfLocalDay(now);
  let hourlyUsed = 0;
  let dailyUsed = 0;
  for (const entry of entries) {
    if (!isLiveSent(entry) || entryChannel(entry) !== channelId) continue;
    const at = entryTime(entry);
    if (!Number.isFinite(at) || at > now) continue;
    if (at >= dayStart) dailyUsed += 1;
    if (at >= now - HOUR_MS) hourlyUsed += 1;
  }
  const hourly = { used: hourlyUsed, cap: caps.hourlyCap, remaining: Math.max(0, caps.hourlyCap - hourlyUsed) };
  const daily = { used: dailyUsed, cap: caps.dailyCap, remaining: Math.max(0, caps.dailyCap - dailyUsed) };
  return {
    tier: tierId,
    channel: channelId,
    hourly,
    daily,
    hourlyUsed: hourly.used,
    hourlyCap: hourly.cap,
    hourlyRemaining: hourly.remaining,
    dailyUsed: daily.used,
    dailyCap: daily.cap,
    dailyRemaining: daily.remaining,
  };
}

function asReach(record) {
  if (record == null) return null;
  if (typeof record === "number" && Number.isFinite(record)) {
    return { realTouch: true, mode: "live_send", lastMode: "live_send", lastAt: record, cooldownUntil: record + 7 * DAY_MS };
  }
  if (typeof record !== "object") return null;
  return record;
}

function isRealReach(record) {
  return record?.realTouch === true || record?.mode === "live_send" || record?.lastMode === "live_send";
}

function cooldownActive(record, now, cooldownMs) {
  const reach = asReach(record);
  if (!reach || !isRealReach(reach)) return false;
  const explicit = Number(reach.cooldownUntil ?? reach.until);
  if (Number.isFinite(explicit) && explicit > 0) return explicit > now;
  const lastAt = Number(reach.lastAt ?? reach.at);
  if (!Number.isFinite(lastAt)) return false;
  return lastAt + cooldownMs > now;
}

function strangerBlocked(record, caps) {
  const reach = asReach(record);
  if (!reach || !isRealReach(reach)) return false;
  const channel = reach.lastChannel || reach.channel;
  if (channel !== "dm") return false;
  if (reach.replied === true || reach.hasReply === true) return false;
  const count = Number(reach.unrepliedCount ?? reach.unreplied ?? 1);
  return count >= (caps.maxUnrepliedPerStranger || 1);
}

function leadUserId(lead) {
  const value = lead?.userId ?? lead?.user_id ?? lead?.uid ?? lead?.authorId ?? lead?.id ?? "";
  return String(value || "").trim();
}

function randomInt(random, min, max) {
  const lo = Math.ceil(Number(min));
  const hi = Math.floor(Number(max));
  if (!Number.isFinite(lo)) return 0;
  if (!Number.isFinite(hi) || hi <= lo) return lo;
  const sample = Number(typeof random === "function" ? random() : 0);
  const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
  const span = hi - lo + 1;
  return lo + Math.min(hi - lo, Math.floor(unit * span));
}

function blockedAllReason(items) {
  if (!items.length) return "没有可触达的潜在用户";
  if (items.some(item => item.status === "scheduled")) return null;
  const statuses = new Set(items.map(item => item.status));
  if (statuses.size === 1) {
    const [status] = statuses;
    if (status === "blocked_quiet_hours") return "夜间静默，已阻断真实发送";
    if (status === "blocked_sensitive") return "消息未通过敏感词检查";
    if (status === "blocked_duplicate_text") return "消息文本过于相似";
    if (status === "skipped_cooldown") return "用户仍在 7 天冷却期内";
    if (status === "skipped_stranger_limit") return "陌生人未回复仅允许 1 条";
    if (status === "skipped_quota") return "已达到小时、每日或单次触达上限";
  }
  return "全部候选均未通过安全或频控检查";
}

export function planOutreachBatch({ leads = [], config = {}, ledger = createEmptyLedger(), now = Date.now(), random = Math.random } = {}) {
  const normalized = normalizeOutreachConfig(config);
  const { spec, caps } = tierBundle(normalized.tier, normalized.channel);
  const quotaBefore = getQuotaSnapshot(ledger, { tier: normalized.tier, channel: normalized.channel, now });
  const activeHoursOk = isWithinActiveHours(now, spec.activeHours);
  const live = normalized.executionMode === "live_send";
  const quietBlocked = normalized.respectActiveHours && !activeHoursOk && live;
  const quietWarning = normalized.respectActiveHours && !activeHoursOk && !live;
  const list = Array.isArray(leads) ? leads : [];
  const priorMessages = [];
  const plannedDm = new Set();
  let hourlyUsed = quotaBefore.hourly.used;
  let dailyUsed = quotaBefore.daily.used;
  let scheduledCount = 0;
  let cursorSec = 0;
  let burstCount = 0;
  let sinceRestSec = 0;
  let scheduledAny = false;
  const cooldownMs = (spec.userCooldownDays || 7) * DAY_MS;

  const items = list.map((lead, index) => {
    const userId = leadUserId(lead);
    const base = {
      index,
      userId,
      lead,
      channel: normalized.channel,
      mode: normalized.executionMode,
      status: "scheduled",
      decision: "scheduled",
      message: "",
      text: "",
      templateIndex: null,
      reasons: [],
      matchedRules: [],
      delaySec: null,
      scheduledAt: null,
      intervalSec: 0,
      restBreakSec: 0,
      restHint: "",
      quietHoursWarning: false,
    };
    const reach = userId ? ledger?.reachedUsers?.[userId] : null;
    if (userId && cooldownActive(reach, now, cooldownMs)) return { ...base, status: "skipped_cooldown", decision: "skipped_cooldown" };
    if (normalized.channel === "dm" && userId && (strangerBlocked(reach, caps) || plannedDm.has(userId))) {
      return { ...base, status: "skipped_stranger_limit", decision: "skipped_stranger_limit" };
    }

    const templates = normalized.templates;
    const start = index % templates.length;
    let chosen = null;
    let sawSensitive = false;
    let sawDuplicate = false;
    let lastSafety = null;
    for (let offset = 0; offset < templates.length; offset += 1) {
      const templateIndex = (start + offset) % templates.length;
      const message = renderMessageTemplate(templates[templateIndex], lead || {});
      const safety = checkMessageSafety(message);
      if (!safety.safe) {
        sawSensitive = true;
        lastSafety = { message, templateIndex, safety };
        continue;
      }
      const duplicate = priorMessages.some(previous => computeTextSimilarity(previous, message) > DUPLICATE_THRESHOLD);
      if (duplicate) {
        sawDuplicate = true;
        lastSafety = { message, templateIndex, safety };
        continue;
      }
      chosen = { message, templateIndex };
      break;
    }
    if (!chosen) {
      const blocked = sawDuplicate
        ? { status: "blocked_duplicate_text", reasons: ["与本批次已排程消息过于相似"], matchedRules: ["duplicate_text"] }
        : {
          status: "blocked_sensitive",
          reasons: lastSafety?.safety?.reasons || ["消息未通过敏感词检查"],
          matchedRules: lastSafety?.safety?.matchedRules || ["sensitive"],
        };
      if (!sawDuplicate && !sawSensitive) blocked.status = "blocked_sensitive";
      return {
        ...base,
        status: blocked.status,
        decision: blocked.status,
        message: lastSafety?.message || "",
        text: lastSafety?.message || "",
        templateIndex: lastSafety?.templateIndex ?? null,
        reasons: blocked.reasons,
        matchedRules: blocked.matchedRules,
      };
    }

    if (quietBlocked) {
      return {
        ...base,
        status: "blocked_quiet_hours",
        decision: "blocked_quiet_hours",
        message: chosen.message,
        text: chosen.message,
        templateIndex: chosen.templateIndex,
        reasons: ["当前不在允许触达时段"],
        matchedRules: ["quiet_hours"],
      };
    }
    if (scheduledCount >= normalized.maxPerRun || (live && (hourlyUsed >= caps.hourlyCap || dailyUsed >= caps.dailyCap))) {
      return {
        ...base,
        status: "skipped_quota",
        decision: "skipped_quota",
        message: chosen.message,
        text: chosen.message,
        templateIndex: chosen.templateIndex,
        reasons: ["已达到小时、每日或单次触达上限"],
        matchedRules: ["quota"],
      };
    }

    let restBreakSec = 0;
    let intervalSec = 0;
    if (scheduledAny && (burstCount >= spec.sessionBurstLimit || sinceRestSec >= SESSION_REST_AFTER_SEC)) {
      restBreakSec = randomInt(random, spec.restBreakMinSec, spec.restBreakMaxSec);
      cursorSec += restBreakSec;
      burstCount = 0;
      sinceRestSec = 0;
    }
    if (scheduledAny) {
      intervalSec = randomInt(random, caps.minIntervalSec, caps.maxIntervalSec);
      cursorSec += intervalSec;
      sinceRestSec += intervalSec;
    }
    burstCount += 1;
    scheduledAny = true;
    scheduledCount += 1;
    if (live) {
      hourlyUsed += 1;
      dailyUsed += 1;
      if (normalized.channel === "dm" && userId) plannedDm.add(userId);
    }
    priorMessages.push(chosen.message);
    return {
      ...base,
      message: chosen.message,
      text: chosen.message,
      templateIndex: chosen.templateIndex,
      delaySec: cursorSec,
      scheduledAt: now + cursorSec * 1000,
      intervalSec,
      restBreakSec,
      restHint: restBreakSec > 0 ? `阶段休息 ${restBreakSec} 秒` : "",
      quietHoursWarning: quietWarning,
    };
  });

  const summary = {
    total: items.length,
    eligible: items.filter(item => item.status === "scheduled").length,
    blockedSensitive: items.filter(item => item.status === "blocked_sensitive").length,
    blockedDuplicate: items.filter(item => item.status === "blocked_duplicate_text").length,
    blockedQuietHours: items.filter(item => item.status === "blocked_quiet_hours").length,
    skippedCooldown: items.filter(item => item.status === "skipped_cooldown").length,
    skippedQuota: items.filter(item => item.status === "skipped_quota").length,
    skippedStranger: items.filter(item => item.status === "skipped_stranger_limit").length,
    estimatedDurationSec: items.reduce((max, item) => item.status === "scheduled" ? Math.max(max, item.delaySec || 0) : max, 0),
  };
  return {
    mode: normalized.executionMode,
    realSendEnabled: normalized.realSendEnabled,
    blockedAllReason: blockedAllReason(items),
    quotaBefore,
    activeHoursOk,
    summary,
    items,
  };
}

export function recordOutreachAttempt(ledger, attempt = {}) {
  const base = coerceLedger(ledger && Array.isArray(ledger.entries) ? ledger : createEmptyLedger());
  if (ledger?.reachedUsers && typeof ledger.reachedUsers === "object") {
    base.reachedUsers = cleanReachMap({ ...base.reachedUsers, ...cleanReachMap(ledger.reachedUsers) });
  }
  const at = Number(attempt.at ?? attempt.sentAt ?? Date.now());
  const entry = {
    id: attempt.id || `xhs-${base.entries.length + 1}`,
    userId: String(attempt.userId || attempt.user_id || "").trim(),
    channel: attempt.channel || "comment_reply",
    mode: attempt.mode || "dry_run",
    status: attempt.status || "sent",
    text: attempt.text || attempt.message || "",
    at: Number.isFinite(at) ? at : Date.now(),
    templateIndex: attempt.templateIndex ?? null,
    noteId: attempt.noteId || null,
  };
  base.entries = [...base.entries, entry];
  if (entry.userId && entry.status === "sent") {
    const previous = asReach(base.reachedUsers[entry.userId]) || {};
    const real = entry.mode === "live_send";
    const next = {
      ...previous,
      userId: entry.userId,
      lastAt: entry.at,
      at: entry.at,
      lastStatus: entry.status,
      lastMode: entry.mode,
      mode: entry.mode,
      lastChannel: entry.channel,
      channel: entry.channel,
      realTouch: real || previous.realTouch === true,
    };
    if (real) {
      const days = clampInt(attempt.cooldownDays ?? 7, 1, 30);
      next.cooldownUntil = entry.at + days * DAY_MS;
      next.realTouch = true;
      if (entry.channel === "dm" || entry.channel === "direct_message") {
        const replied = attempt.replied === true;
        next.replied = replied;
        next.unrepliedCount = replied ? 0 : Number(previous.unrepliedCount || 0) + 1;
        next.lastChannel = "dm";
        next.channel = "dm";
      }
    }
    base.reachedUsers[entry.userId] = next;
  }
  return {
    version: 1,
    entries: base.entries,
    reachedUsers: { ...base.reachedUsers },
  };
}

const TIER_ORDER = Object.freeze(["conservative", "standard", "pro"]);

function remoteCapObject(paramsCap) {
  return paramsCap && typeof paramsCap === "object" && !Array.isArray(paramsCap) ? paramsCap : null;
}

function remoteCapTier(paramsCap) {
  const cap = remoteCapObject(paramsCap);
  if (!cap) return "";
  const raw = cap.maxTier ?? cap.max_tier ?? cap.tier;
  if (raw == null || raw === "") return "";
  const id = String(raw).trim().toLowerCase();
  return TIERS.has(id) ? id : "";
}

function remotePositiveInt(value) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number < 1) return null;
  return number;
}

function remoteFlagTrue(cap, camel, snake) {
  if (camel in cap) return cap[camel] === true;
  if (snake in cap) return cap[snake] === true;
  return false;
}

function remoteFlagFalse(cap, camel, snake) {
  if (camel in cap) return cap[camel] === false;
  if (snake in cap) return cap[snake] === false;
  return false;
}

/**
 * 用服务端 paramsCap 收窄触达配置。没有 cap 时与 normalizeOutreachConfig 相同。
 * allowLiveSend 不是严格 true 时禁止 live_send。
 * prefill_only 只在 allowPrefill === false 时关闭，避免归一化把仍被允许的预填收成演练。
 */
export function clampOutreachConfigWithRemoteCap(config = {}, paramsCap = null) {
  const base = normalizeOutreachConfig(config);
  const cap = remoteCapObject(paramsCap);
  if (!cap) return base;

  let next = base;
  const ceiling = remoteCapTier(cap);
  if (ceiling && TIER_ORDER.indexOf(ceiling) < TIER_ORDER.indexOf(next.tier)) {
    next = normalizeOutreachConfig({ ...next, tier: ceiling });
  }

  const serverMax = remotePositiveInt(cap.maxPerRun ?? cap.max_per_run);
  if (serverMax != null && serverMax < next.maxPerRun) next = { ...next, maxPerRun: serverMax };

  const liveAllowed = remoteFlagTrue(cap, "allowLiveSend", "allow_live_send");
  if (!liveAllowed && next.executionMode === "live_send") {
    next = { ...next, realSendEnabled: false, executionMode: "dry_run" };
  } else if (!liveAllowed && next.realSendEnabled && next.executionMode !== "prefill_only") {
    next = { ...next, realSendEnabled: false, executionMode: "dry_run" };
  }

  if (remoteFlagFalse(cap, "allowPrefill", "allow_prefill") && next.executionMode === "prefill_only") {
    next = { ...next, realSendEnabled: false, executionMode: "dry_run" };
  }
  return next;
}
