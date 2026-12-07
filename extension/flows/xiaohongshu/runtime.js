export const XHS_LAST_REPORT_KEY = "pagelens.xhs.lastReport.v1";

export async function loadLastXhsReport(storage) {
  throw new Error("Wave 0 stub: implement in runtime subtask");
}

export async function saveLastXhsReport(report, storage) {
  throw new Error("Wave 0 stub: implement in runtime subtask");
}

export async function collectXhsHotTopics({ tab, signal, pacer, tabs, scripting } = {}) {
  throw new Error("Wave 0 stub: implement in runtime subtask");
}

export async function runXhsLeadDiscovery({ tab, keywords, sort, criteria, signal, onProgress, pacer, storage, tabs, scripting, random } = {}) {
  throw new Error("Wave 0 stub: implement in runtime subtask");
}

export async function runXhsOutreach({ tab, leads, config, confirmLiveSend = false, signal, onProgress, pacer, storage, tabs, scripting, random, now } = {}) {
  throw new Error("Wave 0 stub: implement in runtime subtask");
}
