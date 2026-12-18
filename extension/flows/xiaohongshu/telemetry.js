import { redactForEgress } from "../../lib/hub/egress-redact.js";

const RISK_KINDS = new Set(["captcha", "login", "rate_limit", "throttle", "halted", "cooldown"]);
const BENIGN_UPLOAD_CODES = new Set(["aborted", "no_valuable_leads"]);

const TOKEN_PREFIX_RE = /^(?:sk|pk|rk|pl[a-z]?)[_-]|^eyJ[A-Za-z0-9_-]{6,}/i;
const SAFE_CORRELATION_ID_RE = /^[A-Za-z0-9._,-]{1,128}$/;

function redactDiagnostic(value) {
  return value
    .replace(/\b(?:https?|wss?|ftp|file):\/\/[^\s"'`<>()\[\]{}]+/giu, "[REDACTED_URL]")
    .replace(/(?:\b(?:[\w-]+\.)*xiaohongshu\.com)?\/user\/profile\/[^\s"'`<>()\[\]{}]+/giu, "[REDACTED_URL]")
    .replace(/\?[\w.%~-]+=[^\s"'`<>()\[\]{}]*/gu, "")
    .replace(/\bBearer\s+["']?[^\s"'`,;<>()[\]{}]+["']?/giu, "[REDACTED_TOKEN]")
    .replace(/\bbaas-authLink-Token["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>()[\]{}]+)/giu, "[REDACTED_TOKEN]")
    .replace(/\b(?:sk|pk|rk|pl[a-z]?)[_-][A-Za-z0-9_-]{6,}/giu, "[REDACTED_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)?/gu, "[REDACTED_TOKEN]")
    .replace(/\b(?:set-cookie|cookie|(?:proxy-)?authorization|x-api-key|x-auth-token)["']?\s*[:=]\s*[^\r\n]*/giu, "[REDACTED_HEADER]")
    .replace(/(?:\b(?:nick[_ -]?name|user[_ -]?name|comment(?:[_ -]?(?:excerpt|text)|s)?|profile[_ -]?url)|昵称|评论(?:摘录)?)["']?\s*[:=：]\s*[^\r\n]*/giu, "[REDACTED_CONTENT]");
}

function diagnosticText(value, maxLength) {
  if (typeof value !== "string") return null;
  return redactForEgress(redactDiagnostic(value), { redactContact: true }).text.trim().slice(0, maxLength) || null;
}

function correlationId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_CORRELATION_ID_RE.test(trimmed)) return null;
  const parts = trimmed.split(",").map(p => p.trim()).filter(Boolean);
  if (!parts.length || parts.some(p => TOKEN_PREFIX_RE.test(p))) return null;
  return parts.join(",").slice(0, 128);
}

function errorCode(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^[a-z0-9_.-]{1,64}$/i.test(text) && !TOKEN_PREFIX_RE.test(text) ? text : null;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(number))) : 0;
}

function arrayCount(value) {
  return Array.isArray(value) ? value.length : 0;
}

function analysisStatus(result, useModel) {
  if (!useModel) return "disabled";
  switch (result?.aiAnalysis?.status ?? result?.aiStatus) {
    case "ok":
    case "complete": return "ok";
    case "degraded":
    case "partial":
    case "failed":
    case "model-unavailable": return "degraded";
    case "disabled": return "disabled";
    default: return null;
  }
}

function uploadDetail(upload) {
  if (!upload) return null;
  const status = Number(upload.status);
  const created = Number(upload.created);
  const updated = Number(upload.updated);
  const skipped = Number(upload.skipped);
  return {
    ok: upload.ok === true,
    code: errorCode(upload.code),
    status: Number.isFinite(status) ? status : null,
    requestId: correlationId(upload.requestId),
    created: Number.isFinite(created) ? created : 0,
    updated: Number.isFinite(updated) ? updated : 0,
    skipped: Number.isFinite(skipped) ? skipped : 0,
    syncedCount: arrayCount(upload.syncedIndices),
    batchId: correlationId(upload.batchId),
  };
}

export function buildXhsRunReportEvent({
  trigger = "panel", kind = "collection", result = null, crmUpload = null, error = null,
  durationMs = 0, release = null, autoUploadCrm = false, useModel = true,
} = {}) {
  const effectiveUpload = crmUpload ?? result?.crmUpload ?? null;
  const uploadFailed = (kind === "crm_upload" || (kind === "collection" && autoUploadCrm))
    && effectiveUpload?.ok === false && !BENIGN_UPLOAD_CODES.has(effectiveUpload.code);
  const runFailed = (error && error?.name !== "AbortError")
    || result?.ok === false || Boolean(result?.riskSignal) || uploadFailed;
  const releaseId = String(release?.releaseId || release?.release?.id || "").trim();
  const contentSha256 = String(release?.contentSha256 || release?.release?.contentSha256 || "").trim();
  const version = redactDiagnostic(String(release?.version || release?.release?.version || "").trim()).slice(0, 128);
  const risk = result?.riskSignal ?? error?.riskSignal;
  const riskKind = typeof risk === "string" ? risk : risk?.kind;
  const tags = kind === "crm_upload"
    ? effectiveUpload?.appliedTags ?? result?.appliedTags
    : result?.appliedTags ?? effectiveUpload?.appliedTags;
  const appliedTags = [];
  if (Array.isArray(tags)) {
    for (const value of tags) {
      const tag = diagnosticText(value, 64);
      if (tag) appliedTags.push(tag);
      if (appliedTags.length === 10) break;
    }
  }
  const diagnosticError = error || result?.error;

  return {
    event: runFailed ? "run_fail" : "run_ok",
    releaseId,
    contentSha256,
    detail: {
      trigger: trigger === "inbox" ? "inbox" : "panel",
      kind: kind === "crm_upload" ? "crm_upload" : "collection",
      durationMs: count(durationMs),
      ...(version ? { version } : {}),
      ...(contentSha256 ? { contentSha256 } : {}),
      aborted: error?.name === "AbortError" || effectiveUpload?.code === "aborted",
      keywordCount: arrayCount(result?.keywords),
      appliedTags,
      autoUploadCrm: Boolean(autoUploadCrm),
      useModel: Boolean(useModel),
      scannedNotes: count(result?.scannedNotes),
      qualifiedNotes: count(result?.qualifiedNotes),
      skippedPreviouslyCollected: count(result?.summary?.skippedPreviouslyCollected),
      backendDedupSynced: result?.summary?.backendDedupSynced === true,
      leadsCount: Array.isArray(result?.leads) ? result.leads.length : count(result?.summary?.totalLeads),
      warningCount: arrayCount(result?.warnings),
      riskSignal: RISK_KINDS.has(riskKind) ? riskKind : null,
      aiStatus: analysisStatus(result, useModel),
      crmUpload: uploadDetail(effectiveUpload),
      errorCode: errorCode(error?.code ?? result?.errorCode ?? result?.code ?? risk?.code
        ?? (uploadFailed ? effectiveUpload.code : null)),
      error: diagnosticText(diagnosticError?.message ?? diagnosticError, 200),
    },
  };
}

export function emitXhsRunReport(reportRemoteEvent, params) {
  if (typeof reportRemoteEvent !== "function") return null;
  return Promise.resolve().then(() => {
    const { event, releaseId, contentSha256, detail } = buildXhsRunReportEvent(params);
    return reportRemoteEvent(event, { releaseId, contentSha256, detail });
  }).catch(() => null);
}
