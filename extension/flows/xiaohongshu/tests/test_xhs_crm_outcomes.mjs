import assert from "node:assert/strict";
import { test } from "node:test";
import { syncXhsCrmOutcome } from "../crm-outcomes.js";

const baseUrl = "https://example.test/aipaas-cgw/ai-agent-node";
const id = "7ad00a30-70a4-4a91-9a6f-b9db5169cfe0";
const lead = { userId: "user-a", crmLeadId: id, crmBaseUrl: baseUrl + "/", nickname: "不能上传的姓名" };
const sent = { type: "sent", at: 1797214400789, channel: "dm" };
const contact = { type: "contact_provided", at: sent.at + 100 };
const path = `/api/crm/leads/${id}`;

function fixture(fields = {}) {
  const record = {
    id, userId: "crm-account", externalUserId: lead.userId, dedupeKey: "uid:user-a",
    platform: "xiaohongshu", stage: "new", archived: false, tags: ["已有标签"], ...fields,
  };
  const calls = [];
  const activities = [];
  const response = data => Response.json({ ok: true, data });
  async function fetchFn(url, init) {
    assert.equal(init.credentials, "include");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(url.startsWith(baseUrl + "/"));
    const key = init.method + " " + url.slice(baseUrl.length);
    const body = init.body && JSON.parse(init.body);
    calls.push({ key, body });
    if (key === "GET " + path) return response({ lead: record, activities, captures: [] });
    if (key === "POST " + path + "/activities") {
      const { kind, content, channel, nextStage } = body;
      if (nextStage) record.stage = nextStage;
      record.lastContactedAt = new Date().toISOString();
      const activity = { leadId: id, kind, content, meta: { channel } };
      activities.push(activity);
      return response({ lead: record, activity });
    }
    if (key === "PATCH " + path) {
      Object.assign(record, body);
      return response(record);
    }
    if (key === "POST /api/crm/leads/batch") {
      record.tags.push(body.tag);
      return response({ updated: 1, leadIds: [id] });
    }
    assert.fail("Unexpected endpoint " + key);
  }
  const sync = (outcome, extra) => syncXhsCrmOutcome({ baseUrl, lead, outcome, fetchFn, ...extra });
  return { sync, record, calls, activities, fetchFn };
}

test("only confirmed outcomes for an imported user at the original gateway can trigger a request", async () => {
  const { sync, calls } = fixture();
  for (const change of [
    { type: "prefilled" }, { type: "dry_run_ready" }, { type: "failed" }, { status: "skipped" },
    { mode: "prefill_only" }, { mode: "dry_run" }, { dryRun: true }, { sent: false },
    { executionMode: "dry_run" }, { verified: false }, { pending: true }, { ok: false },
    { channel: "unknown" }, { at: null }, { at: 0 }, { at: Infinity }, { realSendEnabled: false },
  ]) assert.equal((await sync({ ...sent, ...change })).code, "invalid_outcome");
  for (const change of [
    { crmLeadId: "" }, { crmLeadId: "../batch" }, { userId: "" }, { crmBaseUrl: "" },
    { crmBaseUrl: "https://example.test/other" },
  ]) assert.equal((await sync(contact, { lead: { ...lead, ...change } })).code, "unbound");
  assert.equal((await sync(sent, { signal: AbortSignal.abort() })).code, "aborted");
  assert.equal(calls.length, 0);
});

test("check external identity, original lead id and archive status before writing", async () => {
  for (const changed of [
    { id: "another" }, { platform: "other" }, { userId: lead.userId, externalUserId: "other" },
    { dedupeKey: "uid:other" }, { archived: true }, { stage: undefined },
  ]) {
    const { sync, calls } = fixture(changed);
    assert.equal((await sync(sent)).ok, false);
    assert.deepEqual(calls.map(call => call.key), ["GET " + path]);
  }
});

test("confirmed DM adds one activity, advances a new lead and verifies the result without sending message or contact data", async () => {
  const { sync, calls, activities } = fixture();
  const result = await sync({ ...sent, mode: "live_send", message: "不能上传", contactPhone: "不能上传" });
  assert.deepEqual(result, { ok: true, type: "sent", stage: "contacted", alreadySynced: false });
  assert.deepEqual(calls.map(call => call.key), ["GET " + path, "POST " + path + "/activities", "GET " + path]);
  assert.deepEqual(calls[1].body, {
    kind: "outreach", channel: "dm", nextStage: "contacted",
    content: `小红书私信已发送（${new Date(sent.at).toISOString()}）`,
  });
  assert.equal((await sync(sent)).alreadySynced, true);
  assert.equal(activities.length, 1);
  assert.equal((await sync({ ...sent, at: sent.at + 1 })).alreadySynced, false);
  assert.equal(activities.length, 2);
});

test("comment replies never demote later or closed stages", async () => {
  for (const stage of ["contacted", "replied", "qualified", "won", "lost"]) {
    const { sync, calls } = fixture({ stage });
    assert.equal((await sync({ ...sent, channel: "comment_reply" })).stage, stage);
    assert.equal(calls[1].body.channel, "comment_reply");
    assert.equal("nextStage" in calls[1].body, false);
  }
});

test("sent snapshot already inserted by CRM import updates only the new stage", async () => {
  const lastAt = new Date(sent.at).toISOString();
  const { sync, calls, activities } = fixture({ lastContactedAt: lastAt });
  activities.push({ leadId: id, kind: "outreach", meta: { status: "sent", channel: "dm", lastAt } });
  assert.equal((await sync(sent)).stage, "contacted");
  assert.deepEqual(calls[1], { key: "PATCH " + path, body: { stage: "contacted" } });
  assert.equal(activities.length, 1);
});

test("contact supplied adds exactly one tag, preserves all other tags and never submits contact details", async () => {
  const { sync, record, calls } = fixture({ stage: "replied" });
  assert.equal((await sync({ ...contact, contactWechat: "不能上传" })).stage, "replied");
  assert.deepEqual(calls[1], {
    key: "POST /api/crm/leads/batch", body: { leadIds: [id], action: "add_tag", tag: "已留资" },
  });
  assert.equal((await sync(contact)).alreadySynced, true);
  assert.deepEqual(record.tags, ["已有标签", "已留资"]);
  assert.equal(calls.filter(call => call.body).length, 1);
  const full = fixture({ tags: Array.from({ length: 20 }, (_, i) => String(i)) });
  assert.equal((await full.sync(contact)).code, "tag_limit");
  assert.equal(full.calls.length, 1);
});

test("write without readback evidence is never reported as successful", async () => {
  for (const outcome of [contact, sent]) {
    const fixtureCrm = fixture();
    const fetchFn = (url, init) => init.method === "GET" ? fixtureCrm.fetchFn(url, init)
      : Promise.resolve(Response.json({ ok: true, data: { updated: 0, leadIds: [] } }));
    assert.equal((await fixtureCrm.sync(outcome, { fetchFn })).code, "unconfirmed");
  }
});

test("lost activity acknowledgement is recovered by reading the original event on retry", async () => {
  const crm = fixture();
  const fetchFn = async (url, init) => {
    const response = await crm.fetchFn(url, init);
    if (init.method === "POST") throw new Error("不能上传");
    return response;
  };
  const failed = await crm.sync(sent, { fetchFn });
  assert.equal(failed.code, "network");
  assert.doesNotMatch(failed.error, /不能上传/);
  assert.equal((await crm.sync(sent)).alreadySynced, true);
  assert.equal(crm.activities.length, 1);
});

test("older retries do not create duplicate activities when the CRM history window is full", async () => {
  const { sync, activities, calls } = fixture({ lastContactedAt: new Date(sent.at + 1000).toISOString() });
  activities.push(...Array.from({ length: 200 }, () => ({ leadId: id, kind: "note" })));
  assert.equal((await sync(sent)).code, "history_limit");
  assert.equal(calls.length, 1);
});

test("cancellation after reading a lead prevents a write", async () => {
  const crm = fixture();
  const controller = new AbortController();
  const fetchFn = async (url, init) => {
    const response = await crm.fetchFn(url, init);
    controller.abort();
    return response;
  };
  assert.equal((await crm.sync(sent, { signal: controller.signal, fetchFn })).code, "aborted");
  assert.equal(crm.calls.length, 1);
});

test("authentication failures, malformed responses and server errors fail without leaking response text", async () => {
  const { sync } = fixture();
  const expired = await sync(sent, { fetchFn: async () => Response.json({ code: -702, msg: "原始登录信息" }) });
  assert.equal(expired.code, "auth_required");
  assert.doesNotMatch(expired.error, /原始登录信息/);
  for (const [status, code] of [[401, "auth_required"], [403, "auth_required"], [404, "not_found"], [200, "invalid_response"], [500, "invalid_response"]]) {
    const fetchFn = async () => new Response("不能上传", { status, headers: { "x-request-id": "request-id" } });
    const result = await sync(sent, { fetchFn });
    assert.equal(result.code, code);
    assert.match(result.error, /request-id/);
    assert.doesNotMatch(result.error, /不能上传/);
  }
});
