import assert from "node:assert/strict";
import { test } from "node:test";
import { syncXhsCrmOutcome } from "../crm-outcomes.js";

const baseUrl = "https://example.test/aipaas-cgw/ai-agent-node";
const id = "7ad00a30-70a4-4a91-9a6f-b9db5169cfe0";
const lead = { userId: "user-a", crmLeadId: id, crmBaseUrl: baseUrl + "/", nickname: "不能上传的姓名" };
const contact = { type: "contact_provided" };
const path = `/api/crm/leads/${id}`;

function fixture(fields = {}) {
  const record = {
    id, userId: "crm-account", externalUserId: lead.userId, dedupeKey: "uid:user-a",
    platform: "xiaohongshu", stage: "new", archived: false, tags: ["已有标签"], ...fields,
  };
  const calls = [];
  const response = data => Response.json({ ok: true, data });
  async function fetchFn(url, init) {
    assert.equal(init.credentials, "include");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(url.startsWith(baseUrl + "/"));
    const key = init.method + " " + url.slice(baseUrl.length);
    const body = init.body && JSON.parse(init.body);
    calls.push({ key, body });
    if (key === "GET " + path) return response({ lead: record });
    if (key === "POST /api/crm/leads/batch") {
      record.tags.push(body.tag);
      return response({ updated: 1, leadIds: [id] });
    }
    assert.fail("Unexpected endpoint " + key);
  }
  const sync = (outcome, extra) => syncXhsCrmOutcome({ baseUrl, lead, outcome, fetchFn, ...extra });
  return { sync, record, calls, fetchFn };
}

test("only a confirmed contact outcome for an imported user at the original gateway can trigger a request", async () => {
  const { sync, calls } = fixture();
  for (const outcome of [
    { type: "sent", channel: "dm" },
    { type: "prefilled" },
    { type: "dry_run_ready" },
    { type: "failed" },
    { type: "contact_provided", dryRun: true },
    { type: "contact_provided", prefilled: true },
    { type: "contact_provided", pending: true },
    { type: "contact_provided", ok: false },
    { type: "contact_provided", status: "sent" },
    { type: "contact_provided", status: "skipped" },
  ]) assert.equal((await sync(outcome)).code, "invalid_outcome");
  for (const change of [
    { crmLeadId: "" }, { crmLeadId: "../batch" }, { userId: "" }, { crmBaseUrl: "" },
    { crmBaseUrl: "https://example.test/other" },
  ]) assert.equal((await sync(contact, { lead: { ...lead, ...change } })).code, "unbound");
  assert.equal((await sync(contact, { signal: AbortSignal.abort() })).code, "aborted");
  assert.equal(calls.length, 0);
});

test("check external identity, original lead id and archive status before writing", async () => {
  for (const [changed, code] of [
    [{ id: "another" }, "identity_mismatch"],
    [{ platform: "other" }, "identity_mismatch"],
    [{ userId: lead.userId, externalUserId: "other" }, "identity_mismatch"],
    [{ dedupeKey: "uid:other" }, "identity_mismatch"],
    [{ archived: true }, "archived"],
    [{ stage: undefined }, "invalid_response"],
    [{ tags: null }, "invalid_response"],
  ]) {
    const { sync, calls } = fixture(changed);
    const result = await sync(contact);
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.deepEqual(calls.map(call => call.key), ["GET " + path]);
  }
});

test("confirmed contact adds exactly one tag, preserves other tags, and never submits contact details", async () => {
  const { sync, record, calls } = fixture({ stage: "replied" });
  const result = await sync({ ...contact, contactWechat: "不能上传", message: "不能上传" });
  assert.deepEqual(result, { ok: true, type: "contact_provided", stage: "replied", alreadySynced: false });
  assert.deepEqual(calls.map(call => call.key), ["GET " + path, "POST /api/crm/leads/batch", "GET " + path]);
  assert.deepEqual(calls[1].body, { leadIds: [id], action: "add_tag", tag: "已留资" });
  assert.equal(JSON.stringify(calls).includes("不能上传"), false);
  assert.equal((await sync(contact)).alreadySynced, true);
  assert.deepEqual(record.tags, ["已有标签", "已留资"]);
  assert.equal(calls.filter(call => call.body).length, 1);

  const present = fixture({ tags: ["已有标签", "已留资"] });
  assert.deepEqual(await present.sync(contact), {
    ok: true, type: "contact_provided", stage: "new", alreadySynced: true,
  });
  assert.deepEqual(present.calls.map(call => call.key), ["GET " + path]);

  const full = fixture({ tags: Array.from({ length: 20 }, (_, index) => String(index)) });
  assert.equal((await full.sync(contact)).code, "tag_limit");
  assert.equal(full.calls.length, 1);
});

test("write without readback evidence is never reported as successful", async () => {
  const fixtureCrm = fixture();
  const fetchFn = (url, init) => init.method === "GET"
    ? fixtureCrm.fetchFn(url, init)
    : Promise.resolve(Response.json({ ok: true, data: { updated: 0, leadIds: [] } }));
  assert.equal((await fixtureCrm.sync(contact, { fetchFn })).code, "unconfirmed");
  assert.equal(fixtureCrm.record.tags.includes("已留资"), false);
});

test("a dropped tag acknowledgement is recovered when the tag is already present on retry", async () => {
  const crm = fixture();
  const fetchFn = async (url, init) => {
    const response = await crm.fetchFn(url, init);
    if (init.method === "POST") throw new Error("不能上传");
    return response;
  };
  const failed = await crm.sync(contact, { fetchFn });
  assert.equal(failed.code, "network");
  assert.doesNotMatch(failed.error, /不能上传/);
  assert.equal((await crm.sync(contact)).alreadySynced, true);
  assert.deepEqual(crm.record.tags, ["已有标签", "已留资"]);
  assert.equal(crm.calls.filter(call => call.key.startsWith("POST")).length, 1);
});

test("cancellation after reading a lead prevents a write", async () => {
  const crm = fixture();
  const controller = new AbortController();
  const fetchFn = async (url, init) => {
    const response = await crm.fetchFn(url, init);
    controller.abort();
    return response;
  };
  assert.equal((await crm.sync(contact, { signal: controller.signal, fetchFn })).code, "aborted");
  assert.equal(crm.calls.length, 1);
  assert.equal(crm.record.tags.includes("已留资"), false);
});

test("authentication failures, malformed responses and server errors fail without leaking response text", async () => {
  const { sync } = fixture();
  const expired = await sync(contact, { fetchFn: async () => Response.json({ code: -702, msg: "原始登录信息" }) });
  assert.equal(expired.code, "auth_required");
  assert.doesNotMatch(expired.error, /原始登录信息/);
  const cloud = await sync(contact, {
    fetchFn: async () => Response.json({ ok: false, code: "CLOUD_ONLY", msg: "内部云端地址" }),
  });
  assert.equal(cloud.code, "cloud_only");
  assert.doesNotMatch(cloud.error, /内部云端地址/);
  for (const [status, code] of [[401, "auth_required"], [403, "auth_required"], [404, "not_found"], [200, "invalid_response"], [500, "invalid_response"]]) {
    const fetchFn = async () => new Response("不能上传", { status, headers: { "x-request-id": "request-id" } });
    const result = await sync(contact, { fetchFn });
    assert.equal(result.code, code);
    assert.match(result.error, /request-id/);
    assert.doesNotMatch(result.error, /不能上传/);
  }
});

test("industry-scoped outcome reads, writes and readback stay in the original bucket", async () => {
  const crm = fixture();
  const headers = [];
  const sync = industryCode => crm.sync(contact, {
    lead: { ...lead, crmIndustryCode: "6" },
    flowReleaseStatus: { baseUrl, industryCode },
    fetchFn: (url, init) => {
      headers.push(init.headers["x-industry-code"]);
      return crm.fetchFn(url, init);
    },
  });
  assert.equal((await sync("7")).code, "identity_mismatch");
  assert.equal((await sync("invalid")).code, "invalid_industry");
  assert.equal((await sync("")).code, "identity_mismatch");
  assert.deepEqual(headers, []);
  assert.equal((await sync("6")).ok, true);
  assert.deepEqual(headers, ["6", "6", "6"]);
});
