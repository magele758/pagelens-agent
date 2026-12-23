export const DEFAULT_INTENT_KEYWORDS = Object.freeze([
  "求链接", "怎么买", "推荐", "好用吗", "多少钱", "求教程", "蹲", "请问",
  "有同款", "哪里买", "需要", "想了解", "求分享", "避坑", "体验", "有没有",
  "怎么选", "求带", "求指路", "价格",
]);

export const DEFAULT_EXCLUDE_KEYWORDS = Object.freeze([
  "代运营", "招商加盟", "招代理", "刷单", "互赞", "互粉", "引流软件", "兼职日结",
]);

export const DEFAULT_COLLECTION_CRITERIA = Object.freeze({
  minLikes: 50,
  minComments: 3,
  maxNotes: 8,
  maxScrollRounds: 3,
  includeAuthors: true,
  intentKeywords: DEFAULT_INTENT_KEYWORDS,
  excludeKeywords: Object.freeze([]),
  maxLeadAgeDays: 0,
});

const DAY_MS = 24 * 60 * 60 * 1000;

const QUESTION_MARKERS = Object.freeze(["?", "？", "吗", "呢", "请问", "求"]);
const PAIN_PATTERNS = Object.freeze(["怎么办", "太难", "踩坑", "避坑", "纠结", "求助", "不会", "搞不定", "踩雷", "难用", "崩溃", "焦虑", "迷茫"]);
const DEMAND_PATTERNS = Object.freeze(["想要", "需要", "求推荐", "有没有", "哪里", "怎么", "多少钱", "链接", "购买", "想买", "想入", "种草", "适合", "想了解", "蹲一个", "怎么买", "求链接"]);
const COMMERCIAL_BONUS = /多少钱|怎么买|求链接|哪里买|有同款|求推荐/u;
const RESOURCE_REQUEST_RE = /(?:求分享|求教程|求资料|求案例|求模板|求清单|求工作流|求一份|求发|求带|求指路|求链接|蹲资料|蹲一份|蹲一个|想了解|想要|需要|求)/u;
const RESOURCE_CONTEXT_RE = /资料|教程|案例|工作流|流程|指南|手册|模板|清单|实操|成本测算|方法/u;

function hasResourceRequest(text) {
  const stripped = String(text ?? "")
    .replace(/(?:不|没|无)(?:需要|想要)/gu, "")
    .replace(/(?:要求|需求|追求|请求|哀求|乞求|苛求|强求|供不应求|实事求是|求同存异|求之不得|求学|求职|求医|求证|求稳|求快|求生)/gu, "");
  return RESOURCE_REQUEST_RE.test(stripped);
}

const CSV_COLUMNS = Object.freeze([
  "用户ID", "昵称", "角色", "意向等级", "意向分", "匹配话题", "命中意向词",
  "评论/内容摘要", "IP属地", "发布/评论时间", "来源笔记标题", "来源笔记链接", "用户主页链接",
  "评分来源", "需求阶段", "核心痛点", "AI匹配理由", "建议切入点", "分类标签",
]);

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

const PLATFORM_BOT_IDS = new Set([
  "6183ecf0000000001000a284", // 点点 AI 助手
]);
const PLATFORM_BOT_NAME_RE = /^(?:点点|点点ai|小红书助手|薯队长|社区小助手|小红书官方|小红书客服)$/iu;

function isPlatformBot({ userId, nickname }) {
  if (userId && PLATFORM_BOT_IDS.has(String(userId))) return true;
  if (nickname && PLATFORM_BOT_NAME_RE.test(cleanText(nickname))) return true;
  return false;
}

function decodeTopicSafe(raw) {
  let text = String(raw ?? "");
  for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/u.test(text); i += 1) {
    try {
      const next = decodeURIComponent(text);
      if (next === text) break;
      text = next;
    } catch {
      break;
    }
  }
  return text;
}

function uniqueTexts(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = cleanText(decodeTopicSafe(value)).replace(/^#+/u, "").replace(/#+$/u, "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function criteriaOf(criteria) {
  const source = criteria && typeof criteria === "object" ? criteria : {};
  return {
    minLikes: Math.max(0, finiteNumber(source.minLikes, DEFAULT_COLLECTION_CRITERIA.minLikes)),
    minComments: Math.max(0, finiteNumber(source.minComments, DEFAULT_COLLECTION_CRITERIA.minComments)),
    maxNotes: Math.max(0, Math.floor(finiteNumber(source.maxNotes, DEFAULT_COLLECTION_CRITERIA.maxNotes))),
    includeAuthors: source.includeAuthors !== false,
    intentKeywords: source.intentKeywords === undefined ? DEFAULT_INTENT_KEYWORDS : source.intentKeywords,
    excludeKeywords: source.excludeKeywords == null ? [] : parseKeywordList(source.excludeKeywords),
    maxLeadAgeDays: Math.max(0, finiteNumber(source.maxLeadAgeDays, 0)),
    keywords: source.keywords,
    topicKeywords: source.topicKeywords,
    noteKeywords: source.noteKeywords,
    keyword: source.keyword,
  };
}

function logScale(value, cap, fullAt) {
  if (!(value > 0) || !(fullAt > 0) || !(cap > 0)) return 0;
  const ratio = Math.log10(1 + value) / Math.log10(1 + fullAt);
  return clamp(cap * ratio, 0, cap);
}

function noteIdentity(note, index) {
  const noteId = cleanText(note?.noteId || note?.id);
  if (noteId) return `id:${noteId}`;
  const url = cleanText(note?.url || note?.noteUrl);
  const fromUrl = url.match(/\/(?:explore|discovery\/item|search_result)\/([A-Za-z0-9]+)/u);
  if (fromUrl) return `id:${fromUrl[1]}`;
  if (url) return `url:${url.split("#")[0]}`;
  return `anon:${index}`;
}

function topicKeywordsOf(criteria, note) {
  return parseKeywordList([
    criteria.keywords,
    criteria.topicKeywords,
    criteria.noteKeywords,
    criteria.keyword,
    note?.keywords,
    note?.keyword,
  ].flatMap(value => {
    if (Array.isArray(value)) return value;
    if (value == null || value === "") return [];
    return [value];
  }));
}

function haystackOf(note) {
  const tags = Array.isArray(note?.hashtags) ? note.hashtags : Array.isArray(note?.topics) ? note.topics : [];
  return [
    note?.title,
    note?.content,
    note?.desc,
    note?.text,
    note?.matchedTopic,
    note?.topic,
    ...tags,
  ].map(cleanText).filter(Boolean).join("\n");
}

function includesTerm(haystack, term) {
  if (!term) return false;
  if (haystack.includes(term)) return true;
  const folded = haystack.toLowerCase();
  const needle = term.toLowerCase();
  return folded.includes(needle);
}

function resolveComments(note) {
  if (note?.commentsKnown === false && !Array.isArray(note?.comments)) {
    return { commentsKnown: false, comments: null };
  }
  if (Array.isArray(note?.comments)) {
    const listed = note.comments.length;
    const explicit = note.commentCount ?? note.commentsText;
    const comments = explicit == null || explicit === "" ? listed : parseChineseCount(explicit);
    return { commentsKnown: true, comments };
  }
  if (note?.commentsKnown === true || note?.commentCount != null || note?.comments != null || note?.commentsText) {
    return { commentsKnown: true, comments: parseChineseCount(note.comments ?? note.commentCount ?? note.commentsText) };
  }
  return { commentsKnown: false, comments: null };
}

function normalizeTopicLabel(raw) {
  const text = cleanText(decodeTopicSafe(raw)).replace(/^#+/u, "").replace(/#+$/u, "").trim();
  if (!text || text.length > 40) return "";
  return text;
}

function hashtagsInText(text) {
  return [...String(text || "").matchAll(/#([^\s#]{1,40})#?/gu)].map(match => match[1]);
}

function csvCell(input) {
  const value = String(input ?? "");
  const formula = typeof input === "string" && /^[\s\u0000-\u001f]*[=+@-]/u.test(value);
  return '"' + ((formula ? "'" : "") + value).replaceAll('"', '""') + '"';
}

function roleLabel(role) {
  if (role === "commenter") return "评论用户";
  if (role === "author") return "笔记作者";
  return role || "";
}

function tierLabel(tier) {
  if (tier === "high") return "高意向";
  if (tier === "medium") return "中意向";
  if (tier === "watch") return "观察";
  if (tier === "irrelevant") return "无关/排除";
  return tier || "";
}

function scoreSourceLabel(source) {
  return cleanText(source).toLowerCase() === "ai" ? "AI分析" : "规则初筛";
}

function tierOf(score) {
  if (score >= 60) return "high";
  if (score >= 30) return "medium";
  return "watch";
}

function userIdFromProfile(profileUrl) {
  const match = String(profileUrl || "").match(/\/user\/profile\/([A-Za-z0-9]+)/u);
  return match ? match[1] : "";
}

function canonicalUserId(userId, profileUrl) {
  return cleanText(userId) || userIdFromProfile(profileUrl);
}

function leadKey(lead) {
  return canonicalUserId(lead.userId, lead.profileUrl) || cleanText(lead.profileUrl) || cleanText(lead.nickname);
}

function unionTexts(left, right) {
  return uniqueTexts([...(left || []), ...(right || [])]);
}

function excerpt(text, limit = 180) {
  const value = cleanText(text);
  if (value.length <= limit) return value;
  return value.slice(0, limit);
}

function asDetailNote(entry) {
  if (!entry || typeof entry !== "object") return null;
  const nested = entry.note && typeof entry.note === "object" ? entry.note : {};
  const detail = entry.detail && typeof entry.detail === "object" ? entry.detail : {};
  const comments = Array.isArray(entry.comments) ? entry.comments
    : Array.isArray(nested.comments) ? nested.comments
    : Array.isArray(detail.comments) ? detail.comments
    : null;
  const merged = { ...entry, ...nested, ...detail };
  if (comments) merged.comments = comments;
  else delete merged.comments;
  if (merged.commentsKnown === false && (nested.commentsKnown === true || detail.commentsKnown === true || comments)) {
    merged.commentsKnown = true;
  }
  merged.noteId = cleanText(merged.noteId || merged.id);
  const urlCandidates = [entry.url, entry.sourceNoteUrl, nested.url, detail.url, merged.url, merged.noteUrl]
    .map(cleanText).filter(Boolean);
  merged.url = urlCandidates.find(item => /xsec_token=/u.test(item)) || cleanText(merged.url || merged.noteUrl || entry.url || entry.sourceNoteUrl);
  merged.title = cleanText(merged.title || entry.title);
  merged.content = cleanText(merged.content || merged.desc || merged.text || "");
  return merged;
}

export function parseChineseCount(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  if (raw == null || typeof raw === "boolean") return 0;
  const compact = String(raw).trim().replace(/,/g, "").replace(/\s+/g, "").replace(/[＋+]+$/u, "");
  if (!compact) return 0;
  const match = compact.match(/(\d+(?:\.\d+)?)(亿|万|千|[wWkK])?/u);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const unit = match[2] || "";
  const scale = unit === "亿" ? 1e8
    : unit === "万" || unit.toLowerCase() === "w" ? 1e4
    : unit === "千" || unit.toLowerCase() === "k" ? 1e3
    : 1;
  return Math.round(value * scale);
}

export function parseKeywordList(raw) {
  const items = Array.isArray(raw) ? raw.flat(Infinity) : String(raw ?? "").split(/[,，、\n\r]+/u);
  return uniqueTexts(items);
}

const RELATIVE_UNIT_MS = Object.freeze({
  秒: 1000,
  秒钟: 1000,
  分: 60 * 1000,
  分钟: 60 * 1000,
  小时: 60 * 60 * 1000,
  个小时: 60 * 60 * 1000,
  天: DAY_MS,
  日: DAY_MS,
  周: 7 * DAY_MS,
  星期: 7 * DAY_MS,
  个星期: 7 * DAY_MS,
  月: 30 * DAY_MS,
  个月: 30 * DAY_MS,
  年: 365 * DAY_MS,
});

function stripTimeDecorations(raw) {
  let text = cleanText(raw)
    .replace(/^(?:编辑于|发布于|更新于)\s*/u, "")
    .replace(/(\d+)\s+(秒钟|秒|分钟|分|个小时|小时|天|日|个星期|星期|周|个月|月|年)\s*前/gu, "$1$2前")
    .trim();
  const labeled = text.match(/^(.*?)\s*(?:IP属地|属地)[:：\s]*[\u4e00-\u9fa5A-Za-z]{2,12}$/u);
  if (labeled && labeled[1]) return labeled[1].trim();
  const tail = text.match(/^(.+?)\s+([\u4e00-\u9fa5]{2,8})$/u);
  if (tail && !/^(?:刚刚|今天|昨天|前天)$/u.test(tail[2]) && !/前$/u.test(tail[2])) text = tail[1].trim();
  return text;
}

function localTimestamp(year, month, day, hour = 0, minute = 0, second = 0) {
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59)) {
    return null;
  }
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  const value = date.getTime();
  return Number.isFinite(value) ? value : null;
}

function resolveNowMs(nowMs) {
  if (nowMs == null || nowMs === "" || typeof nowMs === "boolean") return Date.now();
  const value = Number(nowMs);
  return Number.isFinite(value) ? value : Date.now();
}

/**
 * Parse a Xiaohongshu time label (relative / short date / full date / ISO / epoch) into epoch ms.
 * Leading 编辑于/发布于 and a trailing IP location ("3天前 广东") are ignored. Returns null when unknown.
 */
export function parseXhsTimestamp(raw, nowMs = Date.now()) {
  const now = resolveNowMs(nowMs);
  if (raw == null || typeof raw === "boolean") return null;
  if (raw instanceof Date) {
    const value = raw.getTime();
    return Number.isFinite(value) ? value : null;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const text = stripTimeDecorations(raw);
  if (!text) return null;
  if (/^\d{10}$/u.test(text)) return Number(text) * 1000;
  if (/^\d{13}$/u.test(text)) return Number(text);
  if (text === "刚刚" || text === "刚才") return now;
  const relative = text.match(/^(\d+(?:\.\d+)?)(秒钟|秒|分钟|分|个小时|小时|天|日|个星期|星期|周|个月|月|年)前$/u);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = RELATIVE_UNIT_MS[relative[2]];
    return Number.isFinite(amount) && unit ? Math.round(now - amount * unit) : null;
  }
  const dayWord = text.match(/^(今天|昨天|前天)(?:\s*(\d{1,2})[:：](\d{2}))?$/u);
  if (dayWord) {
    const offset = dayWord[1] === "今天" ? 0 : dayWord[1] === "昨天" ? 1 : 2;
    const hour = dayWord[2] ? Number(dayWord[2]) : 0;
    const minute = dayWord[3] ? Number(dayWord[3]) : 0;
    if (hour > 23 || minute > 59) return null;
    const base = new Date(now);
    const value = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset, hour, minute, 0, 0).getTime();
    return Number.isFinite(value) ? value : null;
  }
  const full = text.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:[\sT]+(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?$/u);
  if (full) {
    return localTimestamp(Number(full[1]), Number(full[2]), Number(full[3]),
      full[4] ? Number(full[4]) : 0, full[5] ? Number(full[5]) : 0, full[6] ? Number(full[6]) : 0);
  }
  const short = text.match(/^(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:\s+(\d{1,2})[:：](\d{2}))?$/u);
  if (short) {
    const year = new Date(now).getFullYear();
    const args = [Number(short[1]), Number(short[2]), short[3] ? Number(short[3]) : 0, short[4] ? Number(short[4]) : 0];
    let value = localTimestamp(year, ...args);
    if (value != null && value > now + DAY_MS) value = localTimestamp(year - 1, ...args);
    return value;
  }
  if (/^\d{4}-\d{2}-\d{2}T/u.test(text) || /^[A-Za-z]{3},?\s/u.test(text)) {
    const value = Date.parse(text);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

/** Age in (non-negative, fractional) days of a Xiaohongshu time label relative to nowMs, or null. */
export function resolveLeadAgeDays(raw, nowMs = Date.now()) {
  const now = resolveNowMs(nowMs);
  const timestamp = parseXhsTimestamp(raw, now);
  if (timestamp == null) return null;
  return Math.max(0, (now - timestamp) / DAY_MS);
}

/** Exclusion words (normalized via parseKeywordList) hit by any of the given texts, case-insensitive. */
export function findExcludeHits(values, excludeKeywords) {
  const keywords = parseKeywordList(excludeKeywords ?? []);
  if (!keywords.length) return [];
  const haystack = (Array.isArray(values) ? values.flat(Infinity) : [values]).map(cleanText).filter(Boolean).join("\n");
  if (!haystack) return [];
  return keywords.filter(keyword => includesTerm(haystack, keyword));
}

export function scoreNote(note, criteria = DEFAULT_COLLECTION_CRITERIA) {
  const source = note && typeof note === "object" ? note : {};
  const rules = criteriaOf(criteria);
  const likes = parseChineseCount(source.likes ?? source.likeCount ?? source.likesText);
  const collects = parseChineseCount(source.collects ?? source.collectCount ?? source.favorites ?? source.collectsText);
  const commentState = resolveComments(source);
  const keywords = topicKeywordsOf(rules, source);
  const haystack = haystackOf(source);
  const keywordHits = keywords.filter(keyword => includesTerm(haystack, keyword));
  const interaction = collects + (commentState.commentsKnown ? commentState.comments : 0);
  const engagementRate = likes > 0 ? interaction / likes : 0;
  const likesScore = logScale(likes, 35, 10000);
  const collectScore = logScale(collects, 15, 2000);
  const commentScore = commentState.commentsKnown ? logScale(commentState.comments, 20, 200) : 10;
  const engagementScore = clamp((engagementRate / 0.2) * 15, 0, 15);
  const keywordScore = keywords.length === 0 ? 8 : Math.min(15, keywordHits.length * 8);
  const qualityScore = Math.round(clamp(
    likesScore + collectScore + commentScore + engagementScore + keywordScore,
    0,
    100,
  ));
  const likesPass = likes >= rules.minLikes;
  const commentsPass = commentState.commentsKnown ? commentState.comments >= rules.minComments : true;
  const reasons = [];
  reasons.push(likesPass
    ? `点赞 ${likes}，达到最低 ${rules.minLikes}`
    : `点赞 ${likes}，低于最低 ${rules.minLikes}`);
  reasons.push(`收藏 ${collects}`);
  if (!commentState.commentsKnown) reasons.push("评论数未在列表展示，按点赞初筛放行");
  else if (commentsPass) reasons.push(`评论 ${commentState.comments}，达到最低 ${rules.minComments}`);
  else reasons.push(`评论 ${commentState.comments}，低于最低 ${rules.minComments}，详情复核未通过`);
  reasons.push(`互动率 ${(engagementRate * 100).toFixed(1)}%`);
  if (!keywords.length) reasons.push("未配置话题关键词");
  else if (keywordHits.length) reasons.push(`命中话题关键词：${keywordHits.join("、")}`);
  else reasons.push("未命中话题关键词");
  const excludeHits = findExcludeHits([haystack, source.authorName, source.author?.nickname], rules.excludeKeywords);
  const excludedByKeyword = excludeHits.length > 0;
  if (excludedByKeyword) reasons.push(`命中排除词：${excludeHits.join("、")}`);
  return {
    qualityScore,
    qualified: likesPass && commentsPass && !excludedByKeyword,
    excludedByKeyword,
    excludeHits,
    reasons,
    likes,
    collects,
    comments: commentState.comments,
    commentsKnown: commentState.commentsKnown,
    engagementRate: Math.round(engagementRate * 10000) / 10000,
    keywordHits,
    breakdown: {
      likes: Math.round(likesScore * 10) / 10,
      collects: Math.round(collectScore * 10) / 10,
      comments: Math.round(commentScore * 10) / 10,
      engagement: Math.round(engagementScore * 10) / 10,
      keywords: keywordScore,
    },
  };
}

export function filterAndRankNotes(notes = [], criteria = DEFAULT_COLLECTION_CRITERIA) {
  const rules = criteriaOf(criteria);
  const input = Array.isArray(notes) ? notes.filter(note => note && typeof note === "object") : [];
  const grouped = new Map();
  input.forEach((note, index) => {
    const key = noteIdentity(note, index);
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, note);
      return;
    }
    const currentKnown = resolveComments(current).commentsKnown;
    const nextKnown = resolveComments(note).commentsKnown;
    const currentLikes = parseChineseCount(current.likes ?? current.likesText);
    const nextLikes = parseChineseCount(note.likes ?? note.likesText);
    if ((nextKnown && !currentKnown) || (nextKnown === currentKnown && nextLikes >= currentLikes)) {
      grouped.set(key, { ...current, ...note, noteId: note.noteId || current.noteId, url: note.url || current.url });
    }
  });
  const scored = [...grouped.values()].map(note => {
    const score = scoreNote(note, criteria);
    return {
      ...note,
      noteId: cleanText(note.noteId || note.id) || (noteIdentity(note, 0).startsWith("id:") ? noteIdentity(note, 0).slice(3) : ""),
      url: cleanText(note.url || note.noteUrl),
      ...score,
    };
  });
  const qualified = scored
    .filter(note => note.qualified)
    .sort((a, b) => b.qualityScore - a.qualityScore || b.likes - a.likes || String(a.noteId).localeCompare(String(b.noteId), "zh"));
  const selected = qualified.slice(0, rules.maxNotes);
  const liked = scored
    .filter(note => note.likes > 0 && note.excludedByKeyword !== true)
    .sort((a, b) => b.likes - a.likes || b.qualityScore - a.qualityScore || String(a.noteId).localeCompare(String(b.noteId), "zh"));
  const useFallback = qualified.length === 0 && liked.length > 0;
  const fallbackNotes = useFallback ? liked.slice(0, rules.maxNotes).map(note => ({ ...note, relaxed: true })) : [];
  return {
    notes: selected,
    fallbackNotes,
    stats: {
      input: input.length,
      unique: scored.length,
      duplicates: Math.max(0, input.length - scored.length),
      qualified: qualified.length,
      returned: selected.length,
      filteredOut: Math.max(0, scored.length - selected.length),
      truncated: Math.max(0, qualified.length - selected.length),
      fallback: useFallback,
      fallbackCount: fallbackNotes.length,
      fallbackReason: useFallback ? "严格阈值下没有合格笔记，已返回有赞降级候选" : "",
      excludedByKeywords: scored.filter(note => note.excludedByKeyword === true).length,
    },
  };
}

export function scoreLeadIntent(text, intentKeywords = DEFAULT_INTENT_KEYWORDS, context = "") {
  const raw = String(text ?? "");
  const contextText = String(context ?? "");
  const keywords = parseKeywordList(intentKeywords);
  const hits = keywords.filter(keyword => keyword && raw.includes(keyword));
  const questionHits = QUESTION_MARKERS.filter(marker => raw.includes(marker));
  const painHits = PAIN_PATTERNS.filter(pattern => raw.includes(pattern));
  const demandHits = DEMAND_PATTERNS.filter(pattern => raw.includes(pattern));
  const resourceInterest = hasResourceRequest(raw) && RESOURCE_CONTEXT_RE.test(contextText);
  let intentScore = Math.min(54, hits.length * 18);
  if (questionHits.length) intentScore += 16;
  if (questionHits.length >= 2) intentScore += 8;
  intentScore += Math.min(24, (painHits.length + demandHits.length) * 8);
  if (COMMERCIAL_BONUS.test(raw)) intentScore += 10;
  if (resourceInterest) intentScore += 18;
  intentScore = Math.round(clamp(intentScore, 0, 100));
  const tier = tierOf(intentScore);
  const reasons = [
    hits.length ? `命中意向词：${hits.join("、")}` : "未命中意向词",
  ];
  if (questionHits.length) reasons.push(`包含问句特征：${questionHits.join("、")}`);
  if (painHits.length || demandHits.length) {
    reasons.push(`包含需求/痛点表达：${uniqueTexts([...painHits, ...demandHits]).join("、")}`);
  }
  if (resourceInterest) reasons.push("原帖明确提供资料、教程、案例或工作流，评论表达了资源获取意愿");
  reasons.push(`意向分 ${intentScore}，等级${tierLabel(tier)}`);
  return {
    intentScore,
    tier,
    hits,
    intentKeywords: hits,
    questionHits,
    painHits,
    demandHits,
    resourceInterest,
    reasons,
  };
}

export function extractAndRankLeads(notesWithDetails = [], criteria = DEFAULT_COLLECTION_CRITERIA) {
  const rules = criteriaOf(criteria);
  const nowMs = Number.isFinite(Number(criteria?.nowMs)) && criteria?.nowMs != null && criteria?.nowMs !== "" ? Number(criteria.nowMs) : Date.now();
  const entries = Array.isArray(notesWithDetails) ? notesWithDetails : [];
  const merged = new Map();
  const freshness = (lead) => Number(lead?.leadTimestamp) || 0;
  const remember = (partial) => {
    const key = leadKey(partial);
    if (!key) return;
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, {
        ...partial,
        userId: canonicalUserId(partial.userId, partial.profileUrl),
        appearances: 1,
        intentKeywords: uniqueTexts(partial.intentKeywords),
        matchedTopics: uniqueTexts(partial.matchedTopics),
        searchKeyword: cleanText(partial.searchKeyword),
      });
      return;
    }
    const appearances = previous.appearances + 1;
    const intentKeywords = unionTexts(previous.intentKeywords, partial.intentKeywords);
    const matchedTopics = unionTexts(previous.matchedTopics, partial.matchedTopics);
    const preferIncoming = partial.intentScore > previous.intentScore
      || (partial.intentScore === previous.intentScore && (
        freshness(partial) > freshness(previous)
        || (freshness(partial) === freshness(previous) && partial.role === "commenter" && previous.role !== "commenter")
      ));
    const base = preferIncoming ? { ...previous, ...partial } : { ...partial, ...previous };
    const timeSource = cleanText(base.leadTime) ? base
      : cleanText(partial.leadTime) ? partial
      : cleanText(previous.leadTime) ? previous
      : base;
    merged.set(key, {
      ...base,
      userId: canonicalUserId(base.userId || partial.userId || previous.userId, base.profileUrl || partial.profileUrl || previous.profileUrl),
      nickname: cleanText(base.nickname || partial.nickname || previous.nickname),
      profileUrl: cleanText(base.profileUrl || partial.profileUrl || previous.profileUrl),
      appearances,
      intentKeywords,
      matchedTopics,
      matchedTopic: cleanText((preferIncoming ? partial.matchedTopic : previous.matchedTopic) || base.matchedTopic),
      searchKeyword: cleanText((preferIncoming ? partial.searchKeyword : previous.searchKeyword) || partial.searchKeyword || previous.searchKeyword),
      ipLocation: cleanText(base.ipLocation || partial.ipLocation || previous.ipLocation),
      commentTime: cleanText(base.commentTime || partial.commentTime || previous.commentTime),
      commentExcerpt: cleanText(base.commentExcerpt || partial.commentExcerpt || previous.commentExcerpt),
      notePublishTime: cleanText(base.notePublishTime),
      leadTime: cleanText(timeSource.leadTime),
      leadTimestamp: timeSource.leadTimestamp ?? null,
      leadAgeDays: timeSource.leadAgeDays ?? null,
    });
  };
  const timing = (raw) => {
    const leadTime = cleanText(raw);
    const leadTimestamp = leadTime ? parseXhsTimestamp(leadTime, nowMs) : null;
    const ageDays = leadTimestamp == null ? null : Math.max(0, (nowMs - leadTimestamp) / DAY_MS);
    return {
      leadTime,
      leadTimestamp,
      ageDays,
      leadAgeDays: ageDays == null ? null : Math.round(ageDays * 10) / 10,
      expired: rules.maxLeadAgeDays > 0 && ageDays != null && ageDays > rules.maxLeadAgeDays,
    };
  };

  let excludedBots = 0;
  let excludedByKeywords = 0;
  let excludedExpired = 0;
  for (const entry of entries) {
    const note = asDetailNote(entry);
    if (!note) continue;
    const score = scoreNote(note, criteria);
    if (score.excludedByKeyword) {
      excludedByKeywords += 1;
      continue;
    }
    if (!score.qualified) continue;
    const notePublishTime = cleanText(note.publishTime || note.notePublishTime || "");
    const searchKeyword = cleanText(note.searchKeyword || "");
    const topics = uniqueTexts([
      searchKeyword,
      ...(Array.isArray(note.hashtags) ? note.hashtags : []),
      ...(Array.isArray(note.topics) ? note.topics : []),
      note.matchedTopic,
      note.topic,
      ...hashtagsInText(note.title),
      ...hashtagsInText(note.content),
    ]);
    const matchedTopic = topics[0] || "";
    const author = note.author && typeof note.author === "object" ? note.author : {};
    const authorId = canonicalUserId(note.authorId || author.userId || author.id, note.authorProfileUrl || author.profileUrl || author.url);
    const authorName = cleanText(note.authorName || author.nickname || author.name);
    const authorProfile = cleanText(note.authorProfileUrl || author.profileUrl || author.url);
    if (rules.includeAuthors && (authorId || authorProfile || authorName) && !isPlatformBot({ userId: authorId, nickname: authorName })) {
      const authorExcluded = findExcludeHits([authorName, note.title, note.content, ...topics], rules.excludeKeywords).length > 0;
      const authorTiming = timing(notePublishTime);
      if (authorExcluded) excludedByKeywords += 1;
      else if (authorTiming.expired) excludedExpired += 1;
      else {
        const authorText = [note.title, note.content, topics.map(topic => `#${topic}`).join(" ")].filter(Boolean).join("\n");
        const intent = scoreLeadIntent(authorText, rules.intentKeywords);
        remember({
          userId: authorId,
          nickname: authorName,
          profileUrl: authorProfile,
          role: "author",
          intentScore: intent.intentScore,
          tier: intent.tier,
          intentKeywords: intent.hits,
          matchedTopics: topics,
          matchedTopic,
          searchKeyword,
          sourceNoteTitle: note.title,
          sourceNoteUrl: note.url,
          sourceNoteId: note.noteId,
          commentExcerpt: excerpt(note.content || note.title),
          ipLocation: cleanText(note.authorIpLocation || ""),
          commentTime: notePublishTime,
          notePublishTime,
          leadTime: authorTiming.leadTime,
          leadTimestamp: authorTiming.leadTimestamp,
          leadAgeDays: authorTiming.leadAgeDays,
          reasons: intent.reasons,
          resourceInterest: false,
        });
      }
    }
    const comments = Array.isArray(note.comments) ? note.comments : [];
    for (const comment of comments) {
      if (!comment || typeof comment !== "object") continue;
      const text = cleanText(comment.text || comment.content);
      const profileUrl = cleanText(comment.profileUrl || comment.userUrl);
      const nickname = cleanText(comment.nickname || comment.name);
      const userId = canonicalUserId(comment.userId, profileUrl);
      if (!userId && !profileUrl && !nickname) continue;
      if (!text && !nickname) continue;
      if (isPlatformBot({ userId, nickname })) {
        excludedBots += 1;
        continue;
      }
      if (findExcludeHits([nickname, text], rules.excludeKeywords).length) {
        excludedByKeywords += 1;
        continue;
      }
      const commentTime = cleanText(comment.time || comment.commentTime);
      const commentTiming = timing(commentTime);
      if (commentTiming.expired) {
        excludedExpired += 1;
        continue;
      }
      const noteContext = [note.title, note.content].filter(Boolean).join("\n");
      const intent = scoreLeadIntent(text, rules.intentKeywords, noteContext);
      remember({
        userId,
        nickname,
        profileUrl,
        role: "commenter",
        intentScore: intent.intentScore,
        tier: intent.tier,
        intentKeywords: intent.hits,
        matchedTopics: topics,
        matchedTopic,
        searchKeyword,
        sourceNoteTitle: note.title,
        sourceNoteUrl: note.url,
        sourceNoteId: note.noteId,
        commentExcerpt: excerpt(text),
        ipLocation: cleanText(comment.ipLocation || comment.location),
        commentTime,
        notePublishTime,
        leadTime: commentTiming.leadTime,
        leadTimestamp: commentTiming.leadTimestamp,
        leadAgeDays: commentTiming.leadAgeDays,
        reasons: intent.reasons,
        resourceInterest: intent.resourceInterest,
      });
    }
  }

  const roleRank = { commenter: 0, author: 1 };
  const leads = [...merged.values()].sort((a, b) =>
    b.intentScore - a.intentScore
    || freshness(b) - freshness(a)
    || (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9)
    || b.appearances - a.appearances
    || String(a.nickname).localeCompare(String(b.nickname), "zh"));
  return {
    leads,
    summary: {
      totalLeads: leads.length,
      highIntent: leads.filter(lead => lead.tier === "high").length,
      mediumIntent: leads.filter(lead => lead.tier === "medium").length,
      watchIntent: leads.filter(lead => lead.tier === "watch").length,
      commenterLeads: leads.filter(lead => lead.role === "commenter").length,
      authorLeads: leads.filter(lead => lead.role === "author").length,
      ...(excludedBots > 0 ? { excludedBots } : {}),
      ...(excludedByKeywords > 0 ? { excludedByKeywords } : {}),
      ...(excludedExpired > 0 ? { excludedExpired } : {}),
    },
  };
}

export function mergeHotTopics(...lists) {
  const bag = new Map();
  const add = (raw, count, source) => {
    const topic = normalizeTopicLabel(raw);
    if (!topic) return;
    const key = topic.toLowerCase();
    const safeCount = Number.isFinite(count) && count > 0 ? Math.round(count) : 1;
    const origin = cleanText(source) || "keyword";
    const previous = bag.get(key);
    if (!previous) {
      bag.set(key, { topic, count: safeCount, source: origin });
      return;
    }
    previous.count += safeCount;
    const parts = previous.source ? previous.source.split(" · ") : [];
    if (!parts.includes(origin)) previous.source = [...parts, origin].filter(Boolean).join(" · ");
  };
  const visit = (node, inheritedSource) => {
    if (node == null) return;
    if (Array.isArray(node)) {
      node.forEach(item => visit(item, inheritedSource));
      return;
    }
    if (typeof node === "string" || typeof node === "number") {
      add(node, 1, inheritedSource || "keyword");
      return;
    }
    if (typeof node !== "object") return;
    const source = cleanText(node.source) || inheritedSource || "keyword";
    const count = finiteNumber(node.count, 1);
    const label = node.topic ?? node.name ?? node.tag ?? node.keyword ?? node.text;
    if (label != null && cleanText(label)) add(label, count, source);
    if ((label == null || !cleanText(label)) && node.title) {
      hashtagsInText(node.title).forEach(tag => add(tag, 1, source));
    }
    if (Array.isArray(node.hashtags)) node.hashtags.forEach(tag => add(tag, 1, source));
    if (Array.isArray(node.hotTopics)) visit(node.hotTopics, source);
  };
  lists.forEach(list => visit(list, ""));
  return [...bag.values()].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic, "zh"));
}

export function xhsLeadsToCsv(report) {
  const leads = Array.isArray(report) ? report : Array.isArray(report?.leads) ? report.leads : [];
  const lines = [CSV_COLUMNS.map(column => csvCell(column)).join(",")];
  for (const lead of leads) {
    const topics = uniqueTexts([...(lead?.matchedTopics || []), lead?.matchedTopic]);
    const keywords = uniqueTexts(lead?.intentKeywords || lead?.hits || []);
    const row = {
      用户ID: lead?.userId || "",
      昵称: lead?.nickname || "",
      角色: roleLabel(lead?.role),
      意向等级: tierLabel(lead?.tier),
      意向分: lead?.intentScore ?? "",
      匹配话题: topics.join("、"),
      命中意向词: keywords.join("、"),
      "评论/内容摘要": lead?.commentExcerpt || "",
      IP属地: lead?.ipLocation || "",
      "发布/评论时间": lead?.leadTime || lead?.commentTime || lead?.notePublishTime || "",
      来源笔记标题: lead?.sourceNoteTitle || "",
      来源笔记链接: lead?.sourceNoteUrl || "",
      用户主页链接: lead?.profileUrl || "",
      评分来源: scoreSourceLabel(lead?.scoreSource),
      需求阶段: lead?.buyerStage || "",
      核心痛点: lead?.painPoint || "",
      AI匹配理由: lead?.matchReason || "",
      建议切入点: lead?.suggestedAngle || "",
      分类标签: uniqueTexts([...(lead?.tags || []), ...(lead?.crmTags || [])]).join("、"),
    };
    lines.push(CSV_COLUMNS.map(column => csvCell(row[column])).join(","));
  }
  return `\ufeff${lines.join("\r\n")}`;
}
