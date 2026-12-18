// Wave 0 contract stub for Xiaohongshu cross-run note deduplication & backend ledger sync.
// Implemented in Wave 2 slice `w2-xhs-note-ledger`.

export const XHS_NOTE_LEDGER_KEY = "pagelens.xhs.noteLedger.v1";
export const XHS_KEYWORD_STATE_KEY = "pagelens.xhs.keywordState.v1";
export const XHS_DEDUP_PREF_KEY = "pagelens.xhs.dedupPref.v1";

export const NOTE_LEDGER_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const NOTE_LEDGER_FAILED_TTL_MS = 24 * 60 * 60 * 1000;
export const NOTE_LEDGER_MAX_ENTRIES = 5000;
export const NOTE_LEDGER_HYDRATE_COOLDOWN_MS = 5 * 60 * 1000;

export const NOTE_STATUS_STRENGTH = Object.freeze({
  failed: 1,
  skipped: 2,
  collected: 3,
});

export function normalizeNoteId(_raw) {
  return "";
}

export function normalizeExcludeNoteIds(_raw, _max = NOTE_LEDGER_MAX_ENTRIES) {
  return [];
}

export function resolveXhsDedupScope(_opts = {}) {
  return {
    scopeKey: "anonymous",
    gatewayOrigin: "",
    baseUrl: "",
    tenantId: "",
    userId: "",
    identify: "",
    industryCode: "",
    canSyncBackend: false,
  };
}

export async function loadXhsDedupPref(_storage) {
  return { enabled: true };
}

export async function saveXhsDedupPref(pref, _storage) {
  return { enabled: pref?.enabled !== false };
}

export async function loadXhsNoteLedger(_opts = {}) {
  return {
    scopeKey: "anonymous",
    entries: {},
    skipIds: new Set(),
    totalActive: 0,
    collectedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    hydratedAt: 0,
    lastBackendSyncAt: 0,
    nextSince: "",
  };
}

export async function recordXhsNotesToLedger(_records, _opts = {}) {
  return { added: 0, updated: 0, totalActive: 0, entries: {} };
}

export async function clearXhsNoteLedger(_opts = {}) {
  return { cleared: 0 };
}

export async function getXhsNoteLedgerStats(_opts = {}) {
  return { total: 0, collected: 0, skipped: 0, failed: 0, hydratedAt: 0 };
}

export async function loadXhsKeywordRotationState(_opts = {}) {
  return { keywords: {}, setOffsets: {} };
}

export async function saveXhsKeywordRotationState(state, _opts = {}) {
  return state || { keywords: {}, setOffsets: {} };
}

export function pickNextKeywordSort(_keyword, _opts = {}) {
  return "general";
}

export function rotateKeywordsForRun(keywords = [], _opts = {}) {
  return { keywords: Array.isArray(keywords) ? [...keywords] : [], setKey: "", nextOffset: 0 };
}

export async function syncXhsNoteLedgerFromBackend(_opts = {}) {
  return { ok: false, source: "skipped", added: 0, totalActive: 0, code: "stub" };
}

export async function pushXhsNotesToBackend(_records, _opts = {}) {
  return { ok: false, synced: 0, code: "stub" };
}
