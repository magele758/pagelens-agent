// All exported functions in this file MUST remain self-contained (zero outer closure dependencies)
// so they can be passed directly to chrome.scripting.executeScript({ func, args }).

export function inspectXhsPageStatus({ expectedUrl } = {}) {
  return { ok: false, error: "Wave 0 stub", url: String(expectedUrl || "") };
}

export function readXhsSearchAndTopics({ expectedUrl, action = "read", keyword = "", sort = "general" } = {}) {
  return { ok: false, error: "Wave 0 stub", url: String(expectedUrl || ""), action, keyword, sort };
}

export function readXhsNoteDetailAndComments({ expectedUrl, action = "read", maxComments = 40 } = {}) {
  return { ok: false, error: "Wave 0 stub", url: String(expectedUrl || ""), action, maxComments };
}

export function executeXhsOutreachAction({ expectedUrl, channel = "comment_reply", mode = "prefill_only", message = "" } = {}) {
  return { ok: false, error: "Wave 0 stub", url: String(expectedUrl || ""), channel, mode, message };
}
