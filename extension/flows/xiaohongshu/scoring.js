export const DEFAULT_INTENT_KEYWORDS = Object.freeze([
  "求链接", "怎么买", "推荐", "好用吗", "多少钱", "求教程", "蹲", "请问",
  "有同款", "哪里买", "需要", "想了解", "求分享", "避坑", "体验", "有没有",
  "怎么选", "求带", "求指路", "价格",
]);

export const DEFAULT_COLLECTION_CRITERIA = Object.freeze({
  minLikes: 50,
  minComments: 3,
  maxNotes: 8,
  maxScrollRounds: 3,
  includeAuthors: true,
  intentKeywords: DEFAULT_INTENT_KEYWORDS,
});

export function parseChineseCount(raw) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function parseKeywordList(raw) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function scoreNote(note, criteria = DEFAULT_COLLECTION_CRITERIA) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function filterAndRankNotes(notes = [], criteria = DEFAULT_COLLECTION_CRITERIA) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function scoreLeadIntent(text, intentKeywords = DEFAULT_INTENT_KEYWORDS) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function extractAndRankLeads(notesWithDetails = [], criteria = DEFAULT_COLLECTION_CRITERIA) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function mergeHotTopics(...lists) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}

export function xhsLeadsToCsv(report) {
  throw new Error("Wave 0 stub: implement in scoring subtask");
}
