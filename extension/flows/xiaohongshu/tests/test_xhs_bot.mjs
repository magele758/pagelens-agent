import { test } from "node:test";
import assert from "node:assert/strict";
import { loadXhsBotSettings, saveXhsBotSettings } from "../bot-settings.js";
import { resolveXhsBotJob, runXhsRemoteTask } from "../remote-task.js";
import { loadLastXhsReport } from "../runtime.js";

const status = {
  baseUrl: "https://test.example/node", deviceId: "desktop", enabled: true, industryCode: "6",
  identity: { tenantId: "org", userId: "90071992547409931", identify: "1", edition: "0-6" },
};
const marketingGoal = "为仓储服务寻找需要海外仓的跨境卖家，排除广告商";
const keyword = "海外仓怎么选";
const optedIn = { marketingGoal, keywords: [keyword], useModel: true, autoUploadCrm: true, autoUploadTier: "high" };
const opts = storage => ({ flowReleaseStatus: status, storage, confirmCrmWrite: async () => true });

test("Bot consent never carries across account, site, device, industry or slot and cannot be asserted in params", async () => {
  const storage = new Map();
  await assert.rejects(saveXhsBotSettings(status, { autoUploadCrm: true }, storage), /获客目标/);
  await assert.rejects(resolveXhsBotJob({}, opts(storage)), { code: "xhs_target_required" });
  const request = { autoUploadCrm: true, marketingGoal: "服务商", targetCustomerProfile: "买家", keyword };
  const job = await resolveXhsBotJob(request, opts(storage));
  assert.equal(job.marketingGoal, "服务商\n目标客户画像：买家");
  assert.equal(job.autoUploadCrm, false);
  assert.equal(job.crmBlocked, true);
  const saved = await saveXhsBotSettings(status, optedIn, storage);
  assert.equal(saved.configured, true);
  assert.equal(saved.autoUploadCrm, true);
  for (const changes of [
    { identity: { ...status.identity, tenantId: "other" } },
    { identity: { ...status.identity, userId: "other" } },
    { industryCode: "88", identity: { ...status.identity, edition: "0-88" } },
    { deviceId: "not-desktop" }, { accountSlot: "2" }, { baseUrl: "https://other.example" },
  ]) {
    const other = await loadXhsBotSettings({ ...status, ...changes }, storage);
    assert.equal(other.marketingGoal, "");
    assert.equal(other.autoUploadCrm, false);
  }
  assert.equal((await resolveXhsBotJob(request, opts(storage))).autoUploadCrm, false);
  assert.equal((await resolveXhsBotJob({ autoUploadCrm: false }, opts(storage))).autoUploadCrm, false);
  assert.equal((await resolveXhsBotJob({ useModel: false }, opts(storage))).autoUploadCrm, false);
  assert.equal((await resolveXhsBotJob({}, opts(storage))).autoUploadCrm, true);
  assert.equal((await resolveXhsBotJob({ keyword, autoUploadCrm: true }, { storage })).autoUploadCrm, false);
  await assert.rejects(resolveXhsBotJob({ marketingGoal: "新产品" }, {
    ...opts(storage), fetchImpl: async () => Response.json({ choices: [] }),
  }), { code: "xhs_target_required" });
});

test("direct Bot uses its scoped goal and model, persists the keyword and sends only qualifying profiles to the verified CRM", async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  globalThis.chrome = { permissions: { contains: async () => true } };
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { clock += ms; queueMicrotask(fn); });
  const storage = new Map();
  await saveXhsBotSettings(status, { ...optedIn, keywords: [] }, storage);
  const note = { noteId: "note001", title: "海外仓怎么选", likes: 400, comments: 8, commentsKnown: true,
    url: "https://www.xiaohongshu.com/explore/note001", authorId: "author001", authorName: "广告" };
  const uploads = [];
  const models = [];
  const calls = [];
  let tab;
  let authorized = true;
  let approved = 0;
  const simulate = async () => runXhsRemoteTask({
    maxNotes: 1, minComments: 3, maxScrollRounds: 0, crmBaseUrl: "https://other.example", autoUploadTier: "high_medium",
  }, {
    ...opts(storage), confirmCrmWrite: async () => { ++approved; return authorized; },
    tabs: {
      async create(options) { tab = { ...options, id: 22, status: "complete" }; return tab; },
      async get() { return tab; }, async remove() {},
    },
    scripting: { async executeScript({ args: [arg] }) {
      if (arg.action === "click-note") return [{ result: { clicked: true } }];
      if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
      return [{ result: { note, modalOpen: arg.action !== "close-note", comments: [
        { userId: "buyer1", nickname: "卖家甲", text: "需要海外仓，怎么报价？" },
        { userId: "buyer2", nickname: "卖家乙", text: "可以推荐吗" },
      ] } }];
    } },
    async fetchImpl(url, init) {
      calls.push([url, init.headers["x-industry-code"]]);
      if (url.endsWith("/api/identity")) return Response.json(status.identity);
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        uploads.push(body);
        return Response.json({ ok: true, data: { created: 1, updated: 0, items: [{ index: 0, action: "created", leadId: "crm1" }] } });
      }
      const content = body.messages.at(-1).content;
      models.push(content);
      const data = JSON.parse(content.split("<untrusted_xhs_data>\n").pop().split("\n</untrusted_xhs_data>")[0]);
      const json = data.hotTopics ? { keywords: [{ keyword }] }
        : data.cards ? { decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 99 }] }
        : { leads: data.leads.map(lead => ({ leadKey: lead.leadKey, qualified: lead.role !== "author",
          tier: lead.nickname === "卖家甲" ? "high" : "medium", fitScore: 82, matchReason: "有真实需求" })) };
      return Response.json({ choices: [{ message: { content: JSON.stringify(json) } }] });
    },
  });
  const result = await simulate();
  assert.equal(result.aiStatus, "ok", JSON.stringify(result));
  assert.equal(result.keywordSource, "suggested");
  assert.equal(result.crmUpload?.created, 1, JSON.stringify(result));
  assert.equal(approved, 1);
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].leads.map(lead => lead.userId), ["buyer1"]);
  assert.equal(uploads[0].marketingGoal, marketingGoal);
  assert.equal(models.length, 3);
  assert.ok(models.every(content => content.includes(marketingGoal)));
  assert.ok(calls.every(([url, industry]) => url.startsWith(status.baseUrl + "/api/") && industry === "6"));
  assert.equal(new URL(tab.url).searchParams.get("keyword"), keyword);
  assert.deepEqual((await loadLastXhsReport(storage)).keywords, [keyword]);
  assert.equal((await loadLastXhsReport(storage)).marketingGoal, marketingGoal);
  assert.doesNotMatch(JSON.stringify(result), /海外仓|buyer1|卖家|crm1/);
  authorized = false;
  const denied = await simulate();
  assert.equal(denied.crmUpload.code, "identity_mismatch");
  assert.equal(uploads.length, 1);
});
