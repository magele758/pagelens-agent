import { industryHeaders } from "../../lib/flow-release/contract.js";
import { MAX_CRM_TAGS, crmIndustryCode, normalizeCrmBaseUrl } from "./crm-upload.js";

const CONTACT_TAG = "已留资";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LEADS = "/api/crm/leads";
const fail = (code, error) => ({ ok: false, code, error });

function validOutcome(outcome) {
  return outcome?.type === "contact_provided"
    && !outcome.dryRun && !outcome.prefilled && !outcome.pending && outcome.ok !== false
    && (outcome.status == null || outcome.status === "contact_provided");
}

// 与导入使用相同的网关会话。错误只携带状态码和请求号，不回显联系人、文案或服务端正文。
async function request(fetchFn, url, signal, industryCode, method = "GET", body) {
  signal.throwIfAborted();
  const response = await fetchFn(url, {
    method, signal, credentials: "include", cache: "no-store", redirect: "error",
    headers: { Accept: "application/json", ...industryHeaders(industryCode), ...(body && { "Content-Type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const json = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok || json?.ok !== true || !json.data || typeof json.data !== "object" || Array.isArray(json.data)) {
    const id = response.headers?.get?.("x-request-id");
    const suffix = /^[A-Za-z0-9._-]{1,64}$/.test(id || "") ? `（请求号 ${id}）` : "";
    if (response.status === 401 || response.status === 403 || Number(json?.code) === -702) {
      throw fail("auth_required", "请先登录原 CRM 账号。" + suffix);
    }
    if (response.status === 404) throw fail("not_found", "找不到原 CRM 线索，请核对账号和网关。" + suffix);
    if (json?.code === "CLOUD_ONLY") throw fail("cloud_only", "请连接云端 CRM。" + suffix);
    throw fail("invalid_response", (response.ok ? "CRM 未返回有效回执。" : `CRM 请求失败（HTTP ${response.status}）。`) + suffix);
  }
  return json.data;
}

async function writeOutcome({ requestCrm, id, userId }) {
  const path = `${LEADS}/${id}`;
  async function detail() {
    const { lead } = await requestCrm(path);
    // CRM userId 是操作账号。平台用户必须核对 externalUserId 和导入去重键。
    if (lead?.id !== id || lead.platform !== "xiaohongshu"
      || lead.externalUserId !== userId || lead.dedupeKey !== `uid:${userId}`) {
      throw fail("identity_mismatch", "CRM 线索与小红书用户不匹配，请核对原上传记录。");
    }
    if (lead.archived !== false) throw fail("archived", "CRM 线索已归档或状态不明。");
    if (!lead.stage || !Array.isArray(lead.tags)) {
      throw fail("invalid_response", "CRM 线索详情不完整。");
    }
    return lead;
  }

  const before = await detail();
  const success = ({ stage }, alreadySynced) => ({ ok: true, type: "contact_provided", stage, alreadySynced });
  if (before.tags.includes(CONTACT_TAG)) return success(before, true);
  if (before.tags.length >= MAX_CRM_TAGS) return fail("tag_limit", "CRM 标签已满，请先整理标签。");
  // 回读确认增量标签已经保存。
  await requestCrm(`${LEADS}/batch`, "POST", { leadIds: [id], action: "add_tag", tag: CONTACT_TAG });
  const after = await detail();
  return after.tags.includes(CONTACT_TAG)
    ? success(after, false) : fail("unconfirmed", "CRM 未确认已留资标签。");
}

/** 调用方取得网关权限后，为已入库线索同步明确确认的留资标签。 */
export async function syncXhsCrmOutcome({ baseUrl, flowReleaseStatus, lead, outcome, fetchFn = globalThis.fetch, signal } = {}) {
  if (!validOutcome(outcome)) return fail("invalid_outcome", "仅支持同步已确认留资的线索。");
  const base = normalizeCrmBaseUrl(baseUrl);
  const id = String(lead?.crmLeadId || "").trim();
  const userId = String(lead?.userId || "").trim();
  if (!base || base !== normalizeCrmBaseUrl(lead?.crmBaseUrl) || !UUID.test(id) || !userId) {
    return fail("unbound", "请先向当前 CRM 上传并确认该线索。");
  }
  let industryCode;
  try {
    industryCode = crmIndustryCode(base, flowReleaseStatus);
  } catch {
    return fail("invalid_industry", "请重新选择 Bot 所属行业。");
  }
  if (lead.crmIndustryCode && lead.crmIndustryCode !== industryCode) {
    return fail("identity_mismatch", "请切换到原线索所属行业后再同步。");
  }
  const timeout = AbortSignal.timeout(20000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const requestCrm = (path, method, body) => request(fetchFn, base + path, bounded, industryCode, method, body);
  const run = () => writeOutcome({ requestCrm, id, userId });
  try {
    // 同一扩展多个窗口可能同时收到同一条回执，串行执行先读后写。
    return await (globalThis.navigator?.locks
      ? navigator.locks.request(`pagelens.xhs.crm.${id}`, { signal: bounded }, run)
      : run());
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") return fail("aborted", "CRM 同步已取消。");
    if (timeout.aborted || error?.name === "TimeoutError") return fail("timeout", "CRM 同步超时，请仅重试状态同步。");
    if (error?.ok === false) return error;
    return fail("network", "未能确认 CRM 写入，请仅重试状态同步。");
  }
}
