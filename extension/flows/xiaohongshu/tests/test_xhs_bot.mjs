import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createXhsBotCompletion, createXhsGatewayDefaultCompletion, resolveXhsGatewayModelCandidate,
  XHS_GATEWAY_MODEL_LABEL,
} from "../bot-model.js";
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
const modelProxyPath = "/api/model-proxy/v1/chat/completions";

test("default gateway accepts HTTPS or loopback HTTP without credentials, query or fragment", () => {
  for (const baseUrl of [
    "https://gateway.example/api", "http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000",
  ]) {
    const result = resolveXhsGatewayModelCandidate({ gatewayBaseUrl: ` ${baseUrl}/ ` });
    assert.equal(result.baseUrl, baseUrl);
    assert.equal(result.endpoint, baseUrl + modelProxyPath);
    assert.equal(result.source, "gateway-url");
  }
  for (const baseUrl of [
    "http://gateway.example", "http://localhost.example", "ftp://localhost", "//gateway.example",
    "https://user@gateway.example", "https://:password@gateway.example", "https://gateway.example/?",
    "https://gateway.example/#",
  ]) {
    assert.equal(resolveXhsGatewayModelCandidate({ gatewayBaseUrl: baseUrl }), null, baseUrl);
    assert.equal(resolveXhsGatewayModelCandidate({ flowReleaseStatus: { ...status, baseUrl } }), null, baseUrl);
  }
  assert.throws(() => createXhsGatewayDefaultCompletion({ gatewayBaseUrl: "http://gateway.example" }), Error);
});

test("default gateway prioritizes an allowed flow release and scopes the industry header to that base URL", () => {
  const gatewayBaseUrl = "https://other.example";
  const crmBaseUrl = "https://test.example/separate-crm";
  const preferred = resolveXhsGatewayModelCandidate({ flowReleaseStatus: status, gatewayBaseUrl, crmBaseUrl });
  assert.equal(preferred.source, "flow-release");
  assert.equal(preferred.baseUrl, status.baseUrl);
  assert.equal(preferred.headers["x-industry-code"], "6");
  assert.equal(preferred.label, XHS_GATEWAY_MODEL_LABEL);

  for (const flowReleaseStatus of [
    { ...status, enabled: false }, { ...status, hasHostPermission: false },
    { ...status, baseUrl: "http://unavailable.example" },
  ]) {
    const fallback = resolveXhsGatewayModelCandidate({ flowReleaseStatus, gatewayBaseUrl, crmBaseUrl });
    assert.equal(fallback.source, "gateway-url");
    assert.equal(fallback.baseUrl, gatewayBaseUrl);
    assert.equal(fallback.headers["x-industry-code"], undefined);
  }
  const sameBase = resolveXhsGatewayModelCandidate({
    flowReleaseStatus: { ...status, enabled: false }, gatewayBaseUrl: ` ${status.baseUrl}/ `, crmBaseUrl,
  });
  assert.equal(sameBase.baseUrl, status.baseUrl);
  assert.equal(sameBase.headers["x-industry-code"], undefined);

  const crmFallback = resolveXhsGatewayModelCandidate({
    flowReleaseStatus: { ...status, hasHostPermission: false }, gatewayBaseUrl: "http://unavailable.example", crmBaseUrl,
  });
  assert.equal(crmFallback.source, "gateway-url");
  assert.equal(crmFallback.baseUrl, crmBaseUrl);
  assert.equal(crmFallback.headers["x-industry-code"], undefined);

  assert.equal(resolveXhsGatewayModelCandidate({
    flowReleaseStatus: { ...status, hasHostPermission: false },
    gatewayBaseUrl: ` ${status.baseUrl}/ `,
    crmBaseUrl: status.baseUrl,
  }), null);
});

test("Bot and default gateway use the same request contract with their own timeouts", async t => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const messages = [{ role: "user", content: "请分析" }];
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return Response.json({ data: { choices: [{ message: { content: " 完成 " } }] } });
  };
  for (const complete of [
    createXhsBotCompletion(status, { fetchImpl }),
    createXhsGatewayDefaultCompletion({ flowReleaseStatus: status }, { fetchImpl }),
    createXhsGatewayDefaultCompletion({ flowReleaseStatus: status }, { fetchImpl, timeoutMs: 2_000 }),
  ]) {
    assert.equal(await complete({ messages, temperature: 0.2, maxTokens: 123 }), "完成");
  }
  assert.equal(requests.length, 3);
  for (const { url, init } of requests) {
    assert.equal(url, status.baseUrl + modelProxyPath);
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "include");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.deepEqual(init.headers, {
      Accept: "application/json", "Content-Type": "application/json", "x-industry-code": "6",
    });
    assert.deepEqual(JSON.parse(init.body), {
      model: "auto", messages, temperature: 0.2, max_tokens: 123, stream: false, thinking: { type: "disabled" },
    });
  }
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [25_000, 45_000, 2_000]);
});

test("gateway authentication failures retain Bot wording and give the default model login guidance", async () => {
  const defaultMessage = "请先登录工作流网关后再使用默认文本模型，或在「设置 → 模型连接」配置文本模型。";
  for (const response of [
    new Response(null, { status: 401 }), new Response(null, { status: 403 }),
    Response.json({ code: -702 }), Response.json({ data: { code: "-702" } }),
  ]) {
    const fetchImpl = async () => response.clone();
    const botComplete = createXhsBotCompletion(status, { fetchImpl });
    const defaultComplete = createXhsGatewayDefaultCompletion({ flowReleaseStatus: status }, { fetchImpl });
    await assert.rejects(botComplete({ messages: [] }), { message: "请重新登录工作流网关并确认模型权限。" });
    await assert.rejects(defaultComplete({ messages: [] }), { message: defaultMessage });
  }
  const fetchImpl = async () => Response.json({ code: -702 }, { status: 400 });
  const botComplete = createXhsBotCompletion(status, { fetchImpl });
  const defaultComplete = createXhsGatewayDefaultCompletion({ flowReleaseStatus: status }, { fetchImpl });
  await assert.rejects(botComplete({ messages: [] }), { message: "工作流网关模型不可用（HTTP 400）。" });
  await assert.rejects(defaultComplete({ messages: [] }), { message: defaultMessage });
});

test("Bot model still rejects unsupported gateways and mismatched account editions before fetching", () => {
  for (const changes of [
    { baseUrl: "http://gateway.example" }, { enabled: false }, { hasHostPermission: false },
  ]) {
    assert.throws(() => createXhsBotCompletion({ ...status, ...changes }), {
      message: "请先连接并授权工作流网关。",
    });
  }
  for (const changes of [
    { identity: { edition: "0-8" } }, { identity: { clientType: "0-8" } }, { industryCode: "" },
  ]) {
    assert.throws(() => createXhsBotCompletion({ ...status, ...changes }), {
      message: "工作流网关的行业与当前账号不一致。",
    });
  }
});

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
    maxNotes: 1, minComments: 3, maxScrollRounds: 0, autoUploadTier: "high_medium",
    gatewayBaseUrl: "https://other.example", crmBaseUrl: "https://other.example", modelRef: "other::other-model",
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
