import { MAX_CRM_TAGS, normalizeCrmBaseUrl } from "./crm-upload.js";

const CONTACT_TAG = "已留资";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LEADS = "/api/crm/leads";
const fail = (code, error) => ({ ok: false, code, error });

function validOutcome(outcome) {
  if (!outcome || outcome.dryRun || outcome.prefilled || outcome.pending || outcome.ok === false) return false;
  if ([outcome.mode, outcome.executionMode].some(mode => mode != null && mode !== "live_send")) return false;
  if (outcome.status != null && outcome.status !== outcome.type) return false;
  if (outcome.type === "contact_provided") return true;
  return outcome.type === "sent" && outcome.sent !== false && outcome.verified !== false && outcome.realSendEnabled !== false
    && ["dm", "comment_reply"].includes(outcome.channel)
    && Number.isSafeInteger(outcome.at) && outcome.at > 0 && Number.isFinite(new Date(outcome.at).getTime());
}

// 与导入使用相同的网关会话。错误只携带状态码和请求号，不回显联系人、文案或服务端正文。
async function request(fetchFn, url, signal, method = "GET", body) {
  signal.throwIfAborted();
  const response = await fetchFn(url, {
    method, signal, credentials: "include", cache: "no-store", redirect: "error",
    headers: { Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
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

async function writeOutcome({ requestCrm, id, userId, outcome }) {
  const path = `${LEADS}/${id}`;
  async function detail() {
    const { lead, activities } = await requestCrm(path);
    // CRM userId 是操作账号。平台用户必须核对 externalUserId 和导入去重键。
    if (lead?.id !== id || lead.platform !== "xiaohongshu"
      || lead.externalUserId !== userId || lead.dedupeKey !== `uid:${userId}`) {
      throw fail("identity_mismatch", "CRM 线索与小红书用户不匹配，请核对原上传记录。");
    }
    if (lead.archived !== false) throw fail("archived", "CRM 线索已归档或状态不明。");
    if (!lead.stage || !Array.isArray(lead.tags) || !Array.isArray(activities)) {
      throw fail("invalid_response", "CRM 线索详情不完整。");
    }
    return { lead, activities };
  }

  const before = await detail();
  const success = ({ stage }, alreadySynced) => ({ ok: true, type: outcome.type, stage, alreadySynced });
  if (outcome.type === "contact_provided") {
    if (before.lead.tags.includes(CONTACT_TAG)) return success(before.lead, true);
    if (before.lead.tags.length >= MAX_CRM_TAGS) return fail("tag_limit", "CRM 标签已满，请先整理标签。");
    // add_tag 是增量操作。updated=0 既可能是重复标签，也可能是拒绝写入，必须回读。
    await requestCrm(`${LEADS}/batch`, "POST", { leadIds: [id], action: "add_tag", tag: CONTACT_TAG });
    const after = await detail();
    return after.lead.tags.includes(CONTACT_TAG)
      ? success(after.lead, false) : fail("unconfirmed", "CRM 未确认已留资标签。");
  }

  // 活动接口没有幂等键，用同一线索、渠道和实发时间识别重试。首次导入也可能已写过该活动。
  const { channel, at } = outcome;
  const content = `小红书${channel === "dm" ? "私信" : "评论回复"}已发送（${new Date(at).toISOString()}）`;
  const recorded = ({ activities }) => activities.some(item => item?.leadId === id && item.kind === "outreach"
    && item.meta?.channel === channel && (item.content === content
      || (item.meta.status === "sent" && Date.parse(item.meta.lastAt) === at)));
  const existing = recorded(before);
  const isNew = before.lead.stage === "new";
  if (existing) {
    if (!isNew) return success(before.lead, true);
    await requestCrm(path, "PATCH", { stage: "contacted" });
  } else {
    // 详情只保留最近 200 条活动，旧事件超出查询范围时无法保证重试不重复。
    if (before.activities.length >= 200 && Date.parse(before.lead.lastContactedAt) >= at) {
      return fail("history_limit", "CRM 触达历史已超出查询范围，请人工核实。");
    }
    await requestCrm(`${path}/activities`, "POST", {
      kind: "outreach", channel, content, ...(isNew && { nextStage: "contacted" }),
    });
  }
  const after = await detail();
  if (!recorded(after) || !after.lead.lastContactedAt || after.lead.stage === "new") {
    return fail("unconfirmed", "CRM 未确认触达记录，请仅重试状态同步。");
  }
  return success(after.lead, existing);
}

/** 调用方取得网关权限后，用原实发回执或明确的留资操作更新已入库线索，绝不重放触达。 */
export async function syncXhsCrmOutcome({ baseUrl, lead, outcome, fetchFn = globalThis.fetch, signal } = {}) {
  if (!validOutcome(outcome)) return fail("invalid_outcome", "仅同步已发送或已确认留资的线索。");
  const base = normalizeCrmBaseUrl(baseUrl);
  const id = String(lead?.crmLeadId || "").trim();
  const userId = String(lead?.userId || "").trim();
  if (!base || base !== normalizeCrmBaseUrl(lead?.crmBaseUrl) || !UUID.test(id) || !userId) {
    return fail("unbound", "请先向当前 CRM 上传并确认该线索。");
  }
  const timeout = AbortSignal.timeout(20000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const requestCrm = (path, method, body) => request(fetchFn, base + path, bounded, method, body);
  const run = () => writeOutcome({ requestCrm, id, userId, outcome });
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
