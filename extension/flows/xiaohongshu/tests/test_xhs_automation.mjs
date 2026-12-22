import assert from "node:assert/strict";
import { XHS_COLLECT_INBOX_ACTION, normalizeXhsCollectJob, runXhsCollectAutomation } from "../automation.js";
import { saveXhsBotSettings } from "../bot-settings.js";
import { runXhsRemoteTask, deriveDefaultMarketingGoal, resolveXhsBotJob } from "../remote-task.js";
import { XHS_CRM_PREFS_KEY, ensureCrmHostPermission } from "../crm-upload.js";
import { XHS_EXPLORE_URL, XHS_ORIGIN } from "../routes.js";
import { saveXhsKeywords, XHS_KEYWORDS_KEY, XHS_MARKETING_GOAL_KEY } from "../runtime.js";
import { buildXhsRunReportEvent } from "../telemetry.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

function assertDuration(durationMs) {
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
}

await test("builds an allowlisted telemetry payload with bounded tags and CRM diagnostics", () => {
  const tagNames = Array.from({ length: 12 }, (_, index) => `分类${index}`);
  const report = buildXhsRunReportEvent({
    durationMs: 42.9,
    release: {
      release: { id: " release-1 ", version: "1.2.3", contentSha256: " digest-1 " },
      payload: { secret: "private release payload" },
    },
    autoUploadCrm: true,
    result: {
      keywords: ["private keyword"],
      appliedTags: [" ", ...tagNames.map(tag => ` ${tag} `)],
      scannedNotes: 5,
      qualifiedNotes: 2,
      leads: [{ nickname: "private nickname", profileUrl: "https://www.xiaohongshu.com/user/profile/123" }],
      notes: [{ comments: [{ text: "private comment" }] }],
      warnings: ["private warning"],
      aiAnalysis: { status: "partial", warning: "private model diagnostic" },
      crmUpload: {
        ok: true,
        code: "ok",
        status: "201",
        requestId: " request-1 ",
        batchId: " batch-1 ",
        created: "2",
        updated: 1,
        skipped: 3,
        syncedIndices: [1, 4, 5],
        cookie: "private cookie",
        response: { token: "private token" },
      },
    },
  });
  assert.deepEqual(report, {
    event: "run_ok",
    releaseId: "release-1",
    contentSha256: "digest-1",
    detail: {
      trigger: "panel",
      kind: "collection",
      durationMs: 42,
      version: "1.2.3",
      contentSha256: "digest-1",
      aborted: false,
      keywordCount: 1,
      appliedTags: tagNames.slice(0, 10),
      autoUploadCrm: true,
      useModel: true,
      scannedNotes: 5,
      qualifiedNotes: 2,
      skippedPreviouslyCollected: 0,
      backendDedupSynced: false,
      leadsCount: 1,
      warningCount: 1,
      riskSignal: null,
      aiStatus: "degraded",
      crmUpload: {
        ok: true, code: "ok", status: 201, requestId: "request-1",
        created: 2, updated: 1, skipped: 3, syncedCount: 3, batchId: "batch-1",
      },
      errorCode: null,
      error: null,
    },
  });
});

await test("classifies collection, halt, and CRM upload outcomes", () => {
  const failedUpload = { ok: false, code: "network" };
  const abortedUpload = { ok: false, code: "aborted" };
  const noLeads = { ok: false, code: "no_valuable_leads" };
  const scenarios = [
    { params: {}, event: "run_ok" },
    { params: { result: { ok: false } }, event: "run_fail" },
    { params: { result: { ok: true, riskSignal: { kind: "captcha" } } }, event: "run_fail", riskSignal: "captcha" },
    { params: { result: { crmUpload: failedUpload } }, event: "run_ok" },
    { params: { result: { crmUpload: failedUpload }, autoUploadCrm: true }, event: "run_fail" },
    { params: { kind: "crm_upload", crmUpload: failedUpload }, event: "run_fail" },
    { params: { kind: "crm_upload", crmUpload: noLeads }, event: "run_ok" },
    { params: { result: { crmUpload: noLeads }, autoUploadCrm: true }, event: "run_ok" },
    { params: { kind: "crm_upload", crmUpload: abortedUpload }, event: "run_ok", aborted: true },
    {
      params: { kind: "crm_upload", crmUpload: noLeads, result: { crmUpload: failedUpload } },
      event: "run_ok",
    },
    { params: { error: new Error("unexpected discovery failure") }, event: "run_fail" },
    { params: { error: new DOMException("Stopped", "AbortError") }, event: "run_ok", aborted: true },
  ];
  for (const { params, event, aborted = false, riskSignal = null } of scenarios) {
    const report = buildXhsRunReportEvent(params);
    assert.equal(report.event, event);
    assert.equal(report.detail.aborted, aborted);
    assert.equal(report.detail.riskSignal, riskSignal);
    assert.equal(report.detail.crmUpload?.code ?? null, (params.crmUpload ?? params.result?.crmUpload)?.code ?? null);
  }
});

await test("redacts credentials, URL queries, and profile URLs from thrown errors", () => {
  const error = Object.assign(new Error(
    "Failed https://crm.example.test/import?foo=private-query&next=hidden-query "
    + "https://www.xiaohongshu.com/user/profile/private-profile "
    + "Bearer private-bearer baas-authLink-Token=private-auth-link sk-private-api-key\n"
    + "Cookie: sid=private-cookie\n"
    + "x".repeat(300),
  ), { code: "upload_error" });
  const { event, detail } = buildXhsRunReportEvent({ error, durationMs: -20 });
  assert.equal(event, "run_fail");
  assert.equal(detail.durationMs, 0);
  assert.equal(detail.errorCode, "upload_error");
  assert.match(detail.error, /^Failed /);
  for (const privateValue of [
    "?foo=", "private-query", "hidden-query", "private-profile",
    "private-bearer", "private-auth-link", "private-api-key", "private-cookie",
  ]) {
    assert.ok(!detail.error.includes(privateValue), `Telemetry must omit ${privateValue}`);
  }
  assert.ok(detail.error.length <= 200);
});

await test("normalizes request overrides and excludes outreach parameters", () => {
  assert.equal(XHS_COLLECT_INBOX_ACTION, "xhs_collect_leads");
  const result = normalizeXhsCollectJob({
    keywords: ["旧词"],
    marketingGoal: "旧目标",
    pacing: "relaxed",
    useModel: true,
    tabId: 27,
    liveSend: true,
    request: {
      keywords: " #防晒#，通勤\n防晒, 通勤 ",
      marketingGoal: "  寻找通勤防晒用户  ",
      categoryTags: ["#夏季#", "防晒, 夏季"],
      autoTagKeywords: false,
      autoUploadCrm: true,
      crmBaseUrl: " https://crm.example.test/team/?unused=1#section ",
      sort: "hot",
      useModel: false,
      criteria: {
        minLikes: 0,
        minComments: 2,
        maxNotes: "12",
        maxScrollRounds: 0,
        includeAuthors: false,
        maxComments: Number.NaN,
        send: true,
      },
      executionMode: "live_send",
      outreach: { send: true },
    },
  });
  assert.deepEqual(result, {
    keywords: ["防晒", "通勤"],
    marketingGoal: "寻找通勤防晒用户",
    categoryTags: ["夏季", "防晒"],
    autoTagKeywords: false,
    autoUploadCrm: true,
    crmBaseUrl: "https://crm.example.test/team",
    sort: "hot",
    timeRange: "half_year",
    dedup: true,
    excludeNoteIds: [],
    pacing: "relaxed",
    useModel: false,
    closeCreatedTab: true,
    criteria: {
      minLikes: 0,
      minComments: 2,
      maxNotes: 12,
      maxScrollRounds: 0,
      includeAuthors: false,
    },
    tabId: 27,
  });
});

await test("uses defaults for invalid choices and preserves omitted preferences", () => {
  const result = normalizeXhsCollectJob({
    sort: "unsupported",
    pacing: "unsupported",
    crmBaseUrl: "file:///tmp/crm",
    tabId: 1.5,
    request: "ignored",
  });
  assert.deepEqual(result.keywords, []);
  assert.equal(result.marketingGoal, undefined);
  assert.equal(result.categoryTags, undefined);
  assert.equal(result.autoTagKeywords, undefined);
  assert.equal(result.autoUploadCrm, undefined);
  assert.equal(result.crmBaseUrl, "");
  assert.equal(result.sort, "general");
  assert.equal(result.pacing, "standard");
  assert.equal(result.useModel, true);
  assert.equal(result.tabId, undefined);
  assert.deepEqual(normalizeXhsCollectJob({ categoryTags: [] }).categoryTags, []);
  assert.equal(result.timeRange, "half_year");
  assert.equal(result.criteria.maxLeadAgeDays, undefined);
  assert.equal(result.criteria.excludeKeywords, undefined);
});

await test("normalizes freshness and exclusion-word aliases for inbox jobs", () => {
  const camel = normalizeXhsCollectJob({
    timeRange: "一周内",
    criteria: { maxLeadAgeDays: "30", excludeKeywords: "代运营，刷单\n代运营" },
  });
  assert.equal(camel.timeRange, "week");
  assert.equal(camel.criteria.maxLeadAgeDays, 30);
  assert.deepEqual(camel.criteria.excludeKeywords, ["代运营", "刷单"]);

  const snake = normalizeXhsCollectJob({
    request: { time_range: "half_year", max_lead_age_days: 99999, exclude_keywords: ["招商加盟", 7, ""] },
  });
  assert.equal(snake.timeRange, "half_year");
  assert.equal(snake.criteria.maxLeadAgeDays, 3650);
  assert.deepEqual(snake.criteria.excludeKeywords, ["招商加盟"]);

  for (const [key, ageKey] of [
    ["filterKeywords", "leadAgeDays"],
    ["filter_keywords", "lead_age_days"],
    ["negativeKeywords", "leadAgeDays"],
    ["negative_keywords", "lead_age_days"],
  ]) {
    const job = normalizeXhsCollectJob({ [key]: ["互粉"], [ageKey]: -5, time_range: "1d" });
    assert.deepEqual(job.criteria.excludeKeywords, ["互粉"], key);
    assert.equal(job.criteria.maxLeadAgeDays, 0, ageKey);
    assert.equal(job.timeRange, "day");
  }

  const explicitEmpty = normalizeXhsCollectJob({ excludeKeywords: [], maxLeadAgeDays: 0, timeRange: "bogus" });
  assert.deepEqual(explicitEmpty.criteria.excludeKeywords, []);
  assert.equal(explicitEmpty.criteria.maxLeadAgeDays, 0);
  assert.equal(explicitEmpty.timeRange, "half_year");
  assert.equal(normalizeXhsCollectJob({ timeRange: "不限" }).timeRange, "all");
  const capped = normalizeXhsCollectJob({ excludeKeywords: Array.from({ length: 80 }, (_, i) => `词${i}${"x".repeat(60)}`) });
  assert.equal(capped.criteria.excludeKeywords.length, 50);
  assert.ok(capped.criteria.excludeKeywords.every(word => word.length <= 40));
});

await test("passes timeRange, maxLeadAgeDays and excludeKeywords through to discovery", async () => {
  const seen = [];
  const receipt = await runXhsCollectAutomation({
    keywords: ["防晒"],
    marketingGoal: "通勤用户",
    useModel: false,
    time_range: "一天内",
    criteria: { max_lead_age_days: 7, negative_keywords: "刷单, 互赞" },
  }, {
    storage: new Map(),
    loadSettings: async () => ({}),
    loadCrmPrefs: async () => null,
    getTab: async () => undefined,
    async discoverLeads(options) {
      seen.push(options);
      return {
        ok: true, keywords: options.keywords, scannedNotes: 3, qualifiedNotes: 1, leads: [], warnings: [],
        summary: { excludedByKeywords: 2, excludedExpired: 1 },
      };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].timeRange, "day");
  assert.equal(seen[0].criteria.maxLeadAgeDays, 7);
  assert.deepEqual(seen[0].criteria.excludeKeywords, ["刷单", "互赞"]);
  assert.equal(receipt.summary.excludedByKeywords, 2);
  assert.equal(receipt.summary.excludedExpired, 1);
});

await test("forwards collection and CRM options and returns a compact receipt", async () => {
  const tab = { id: 27, url: "https://www.xiaohongshu.com/explore" };
  const storage = new Map();
  const settings = { textProviders: [] };
  const flowReleaseStatus = { baseUrl: "https://release.example.test", locked: true };
  const signal = new AbortController().signal;
  const tabs = {};
  const scripting = {};
  const pacer = {};
  const requireHost = async () => "";
  const fetchImpl = async () => assert.fail("The wrapper must delegate network access to discovery");
  const uploadToCrm = async () => ({ ok: true, imported: 1 });
  const requestCrmPermission = async () => true;
  const collectedAt = "2026-12-11T08:00:00.000Z";
  const reports = [];

  const receipt = await runXhsCollectAutomation({
    keywords: ["防晒"],
    marketingGoal: "通勤用户",
    categoryTags: ["夏季"],
    sort: "latest",
    pacing: "fast",
    useModel: false,
    autoTagKeywords: true,
    autoUploadCrm: true,
    crmBaseUrl: "https://crm.example.test/",
    tabId: tab.id,
    outreach: { send: true },
  }, {
    storage, signal, tabs, scripting, requireHost, pacer, fetchImpl, uploadToCrm, requestCrmPermission,
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    loadSettings: async () => settings,
    async getTab(tabId) {
      assert.equal(tabId, tab.id);
      return tab;
    },
    getFlowReleaseStatus: async () => flowReleaseStatus,
    async discoverLeads(options) {
      assert.equal(options.tab, tab);
      assert.deepEqual(options.keywords, ["防晒"]);
      assert.equal(options.marketingGoal, "通勤用户");
      assert.deepEqual(options.categoryTags, ["夏季"]);
      assert.equal(options.sort, "latest");
      assert.equal(options.pacing, "fast");
      assert.equal(options.useModel, false);
      assert.equal(options.autoTagKeywords, true);
      assert.equal(options.autoUploadCrm, true);
      assert.equal(options.outreach, undefined);
      assert.equal(options.storage, storage);
      assert.equal(options.settings, settings);
      assert.equal(options.signal, signal);
      assert.equal(options.tabs, tabs);
      assert.equal(options.scripting, scripting);
      assert.equal(options.requireHost, requireHost);
      assert.equal(options.pacer, pacer);
      assert.deepEqual(options.crm, {
        baseUrl: "https://crm.example.test",
        flowReleaseStatus,
        settings,
        fetchImpl,
        requestPermission: requestCrmPermission,
        resolveIdentity: true,
        uploadFn: uploadToCrm,
      });
      return {
        collectedAt,
        keywords: options.keywords,
        categoryTags: options.categoryTags,
        appliedTags: ["夏季", "防晒"],
        autoTagKeywords: options.autoTagKeywords,
        scannedNotes: 4,
        qualifiedNotes: 2,
        summary: { leads: 1 },
        crmUpload: await options.crm.uploadFn(),
        notes: [{ noteId: "note-1" }],
        leads: [{ userId: "user-1" }],
      };
    },
  });
  const { durationMs, ...result } = receipt;
  assertDuration(durationMs);
  assert.deepEqual(result, {
    ok: true,
    platform: "xiaohongshu",
    collectedAt,
    keywords: ["防晒"],
    categoryTags: ["夏季"],
    appliedTags: ["夏季", "防晒"],
    autoTagKeywords: true,
    autoUploadCrm: true,
    scannedNotes: 4,
    qualifiedNotes: 2,
    summary: { leads: 1, skippedPreviouslyCollected: 0 },
    crmUpload: { ok: true, imported: 1 },
    riskSignal: null,
    warnings: [],
  });
  assert.deepEqual(reports.map(report => report.event), ["run_ok"]);
  assert.equal(reports[0].detail.trigger, "inbox");
  assert.equal(reports[0].detail.kind, "collection");
  assert.equal(reports[0].detail.durationMs, durationMs);
  assert.equal(reports[0].detail.autoUploadCrm, true);
  assert.equal(reports[0].detail.useModel, false);
  assert.equal(reports[0].detail.aiStatus, "disabled");
});

await test("loads omitted fields from storage and honors explicit empty and false values", async () => {
  const storage = new Map([
    [XHS_MARKETING_GOAL_KEY, "  已保存目标  "],
    [XHS_CRM_PREFS_KEY, { categoryTags: [" #保存分类# "], autoTagKeywords: true, autoUploadCrm: true }],
  ]);
  const discoveries = [];
  const deps = {
    storage,
    settings: {},
    async discoverLeads({ marketingGoal, categoryTags, autoTagKeywords, autoUploadCrm }) {
      discoveries.push({ marketingGoal, categoryTags, autoTagKeywords, autoUploadCrm });
      return { categoryTags, autoTagKeywords };
    },
  };
  await runXhsCollectAutomation({}, deps);
  const receipt = await runXhsCollectAutomation({
    request: { marketingGoal: " ", categoryTags: [], autoTagKeywords: false, autoUploadCrm: false },
  }, deps);
  assert.deepEqual(discoveries, [
    { marketingGoal: "已保存目标", categoryTags: ["保存分类"], autoTagKeywords: true, autoUploadCrm: true },
    { marketingGoal: "", categoryTags: [], autoTagKeywords: false, autoUploadCrm: false },
  ]);
  assert.equal(receipt.autoTagKeywords, false);
  assert.equal(receipt.autoUploadCrm, false);
});

await test("consults the read-only release gate and forwards clamped criteria and selectors", async () => {
  const calls = [];
  const reports = [];
  const receipt = await runXhsCollectAutomation({ criteria: { maxNotes: 11, minLikes: 9 } }, {
    settings: {},
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    async prepareRemoteFlow(options) {
      calls.push("gate");
      assert.deepEqual(options, { requireWrite: false });
      return {
        allowed: true,
        payload: { limits: { maxNotes: 3 }, selectors: { noteCard: ".custom-note", arbitrary: ".ignored" } },
        releaseId: "release-2",
        contentSha256: "digest-2",
        version: "1.2.4",
      };
    },
    async discoverLeads({ criteria, selectors }) {
      calls.push("discovery");
      assert.deepEqual(criteria, { maxNotes: 3, minLikes: 9 });
      assert.deepEqual(selectors, { noteCard: ".custom-note" });
      return { ok: true };
    },
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(calls, ["gate", "discovery"]);
  assert.deepEqual(reports.map(report => report.event), ["run_ok"]);
  assert.equal(reports[0].releaseId, "release-2");
  assert.equal(reports[0].contentSha256, "digest-2");
  assert.equal(reports[0].detail.version, "1.2.4");
});

await test("returns remote_denied without invoking discovery when the gate denies collection", async () => {
  const reports = [];
  const receipt = await runXhsCollectAutomation({}, {
    settings: {},
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    async prepareRemoteFlow(options) {
      assert.deepEqual(options, { requireWrite: false });
      return { allowed: false, message: "暂未启用采集" };
    },
    async discoverLeads() { assert.fail("Discovery must not run for a denied release"); },
  });
  const { durationMs, ...result } = receipt;
  assertDuration(durationMs);
  assert.deepEqual(result, { ok: false, code: "remote_denied", error: "暂未启用采集" });
  assert.deepEqual(reports.map(report => report.event), ["run_fail"]);
  assert.equal(reports[0].detail.errorCode, "remote_denied");
  assert.equal(reports[0].detail.durationMs, durationMs);
});

await test("selects an explicit tab, active XHS tab, existing background XHS tab, or no tab", async () => {
  const activeXhs = { id: 27, active: true, url: XHS_EXPLORE_URL };
  const backgroundXhs = { id: 28, active: false, url: XHS_EXPLORE_URL };
  const other = { id: 29, active: true, url: "https://example.test/" };
  for (const [job, active, background, expected, expectedQueries] of [
    [{ tabId: other.id }, [], [], other, 0],
    [{}, [activeXhs], [backgroundXhs], activeXhs, 1],
    [{}, [other], [backgroundXhs], backgroundXhs, 2],
    [{}, [other], [], undefined, 2],
  ]) {
    let queries = 0;
    await runXhsCollectAutomation(job, {
      settings: {},
      tabs: {
        async get(id) { assert.equal(id, other.id); return other; },
        async query({ active: activeOnly }) { queries += 1; return activeOnly ? active : background; },
      },
      async discoverLeads({ tab }) {
        assert.equal(tab, expected);
        assert.equal(queries, expectedQueries);
        return { ok: true };
      },
    });
  }
});

await test("checks CRM permission without an interactive permission request", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const baseUrl = "https://crm.example.test";
  const pattern = `${baseUrl}/*`;
  const permissionChecks = [];
  let requests = 0;
  try {
    for (const granted of [true, false, null]) {
      Object.defineProperty(globalThis, "chrome", {
        configurable: true,
        value: {
          permissions: {
            ...(granted == null ? {} : {
              async contains(options) { permissionChecks.push(options); return granted; },
            }),
            async request() { requests += 1; return true; },
          },
        },
      });
      await runXhsCollectAutomation({ autoUploadCrm: true, crmBaseUrl: baseUrl }, {
        settings: {},
        async discoverLeads({ crm }) {
          const permission = await ensureCrmHostPermission(crm.baseUrl, crm.requestPermission);
          assert.deepEqual(permission, { ok: granted === true, pattern });
          return { ok: true };
        },
      });
    }
    assert.deepEqual(permissionChecks, [{ origins: [pattern] }, { origins: [pattern] }]);
    assert.equal(requests, 0);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "chrome", descriptor);
    else delete globalThis.chrome;
  }
});

await test("keeps the XHS host check noninteractive when access is missing", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const actions = [];
  try {
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        permissions: {
          async contains(query) { actions.push(query); return false; },
          async request() { actions.push("request"); return true; },
          async addHostAccessRequest() { actions.push("addHostAccessRequest"); },
        },
        runtime: { async sendMessage() { actions.push("sendMessage"); } },
      },
    });
    const receipt = await runXhsCollectAutomation({}, { settings: {} });
    assert.equal(receipt.ok, false);
    assert.match(receipt.error, /未授予权限/);
    assert.deepEqual(actions, [{ origins: [`${XHS_ORIGIN}/*`] }]);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "chrome", descriptor);
    else delete globalThis.chrome;
  }
});

await test("preserves the discovery halt, risk signal, and warnings in the receipt", async () => {
  const riskSignal = { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现人机校验" };
  const warnings = ["采集已暂停，请完成验证"];
  const reports = [];
  const receipt = await runXhsCollectAutomation({}, {
    settings: {},
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    async discoverLeads() {
      return { ok: false, riskSignal, warnings, error: warnings[0], summary: { halted: true } };
    },
  });
  assert.equal(receipt.ok, false);
  assert.deepEqual(receipt.riskSignal, riskSignal);
  assert.deepEqual(receipt.warnings, warnings);
  assert.deepEqual(receipt.summary, { halted: true, skippedPreviouslyCollected: 0 });
  assert.equal(receipt.error, warnings[0]);
  assert.equal(receipt.scannedNotes, 0);
  assert.equal(receipt.qualifiedNotes, 0);
  assert.equal(receipt.crmUpload, null);
  assert.deepEqual(reports.map(report => report.event), ["run_fail"]);
  assert.equal(reports[0].detail.riskSignal, "captcha");
  assert.equal(reports[0].detail.warningCount, 1);
});

await test("reports automatic CRM upload failures with the request ID", async () => {
  const reports = [];
  const crmUpload = { ok: false, code: "http_error", status: 502, requestId: "request-2" };
  const receipt = await runXhsCollectAutomation({ autoUploadCrm: true }, {
    settings: {},
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    async discoverLeads() { return { ok: true, crmUpload }; },
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.crmUpload, crmUpload);
  assert.deepEqual(reports.map(report => report.event), ["run_fail"]);
  assert.equal(reports[0].detail.crmUpload.code, "http_error");
  assert.equal(reports[0].detail.crmUpload.requestId, "request-2");
  assert.equal(reports[0].detail.crmUpload.status, 502);
});

await test("reports thrown discovery errors and cancellations before propagating them", async () => {
  const cancellation = Object.assign(new DOMException("Stopped", "AbortError"), {
    partialReport: { scannedNotes: 2, crmUpload: { ok: false, code: "aborted", requestId: "request-3" } },
  });
  for (const error of [new Error("discovery crashed"), cancellation]) {
    const reports = [];
    await assert.rejects(runXhsCollectAutomation({}, {
      settings: {},
      reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
      async discoverLeads() { throw error; },
    }), thrown => thrown === error);
    const aborted = error.name === "AbortError";
    assert.deepEqual(reports.map(report => report.event), [aborted ? "run_ok" : "run_fail"]);
    assert.equal(reports[0].detail.aborted, aborted);
    if (aborted) {
      assert.equal(reports[0].detail.scannedNotes, 2);
      assert.equal(reports[0].detail.crmUpload.requestId, "request-3");
    }
  }
});

await test("completes collection while telemetry is pending and survives delivery rejection", async () => {
  let rejectReport;
  let receipt;
  const collect = runXhsCollectAutomation({}, {
    settings: {},
    async discoverLeads() { return { ok: true }; },
    reportRemoteEvent() {
      return new Promise((resolve, reject) => {
        rejectReport = reject;
      });
    },
  }).then(result => { receipt = result; });
  await new Promise(setImmediate);
  const completedWhilePending = receipt?.ok;
  assert.equal(typeof rejectReport, "function");
  rejectReport(new Error("telemetry delivery failed"));
  await collect;
  await new Promise(setImmediate);
  assert.equal(completedWhilePending, true);
});

await test("skips duplicate run_fail report when remote gate already emitted verify_fail", async () => {
  const reports = [];
  const receipt = await runXhsCollectAutomation({}, {
    settings: {},
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    async prepareRemoteFlow() {
      return { allowed: false, code: "verify_fail", message: "远程规则校验失败" };
    },
    async discoverLeads() { assert.fail("Discovery must not run on verify_fail"); },
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "remote_denied");
  assert.equal(reports.length, 0);
});

await test("rejects token prefixes in correlation ids and error codes and redacts JWT/PageLens tokens", async () => {
  const reports = [];
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.secretSig";
  await runXhsCollectAutomation({ autoUploadCrm: true }, {
    settings: {},
    reportRemoteEvent: (event, info) => reports.push({ event, ...info }),
    async discoverLeads() {
      return {
        ok: false,
        errorCode: "pl_live_secret123456",
        error: `上传失败 pl_live_secret123456 ${jwt}`,
        crmUpload: {
          ok: false,
          code: "sk_live_secret999",
          status: 500,
          requestId: "pl_token_abcdef123",
          batchId: jwt,
        },
      };
    },
  });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].event, "run_fail");
  assert.equal(reports[0].detail.errorCode, null);
  assert.equal(reports[0].detail.crmUpload.code, null);
  assert.equal(reports[0].detail.crmUpload.requestId, null);
  assert.equal(reports[0].detail.crmUpload.batchId, null);
  assert.equal(reports[0].detail.error.includes("pl_live_secret123456"), false);
  assert.equal(reports[0].detail.error.includes("secretSig"), false);
  assert.match(reports[0].detail.error, /\[REDACTED_TOKEN\]/);
});

await test("uses the connected gateway default model when settings have no text model", async () => {
  const gatewayBase = "https://gw.example";
  const endpoint = `${gatewayBase}/api/model-proxy/v1/chat/completions`;
  const flowReleaseStatus = { enabled: true, baseUrl: gatewayBase, hasHostPermission: true, industryCode: "6" };
  const state = {
    tab: { id: 7, windowId: 1, active: true, status: "complete", url: "https://example.com/" },
  };
  const go = (url) => {
    state.tab = { ...state.tab, url, status: "complete", active: true };
    return { ...state.tab };
  };
  const noteCard = {
    noteId: "n1",
    url: `${XHS_ORIGIN}/explore/n1?xsec_token=TOKn1&xsec_source=pc_search`,
    title: "护肤好物",
    authorName: "作者n1",
    likes: 900,
  };
  const detail = {
    note: {
      noteId: "n1",
      title: "护肤好物",
      content: "正文询问怎么选",
      likes: 900,
      comments: 1,
      commentsKnown: true,
      authorName: "作者n1",
      authorId: "authorn1xxxx",
    },
    comments: [{
      userId: "userAAAA1",
      nickname: "小王",
      text: "请问这个多少钱？求链接",
      profileUrl: `${XHS_ORIGIN}/user/profile/userAAAA1`,
    }],
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const text = JSON.stringify(body.messages);
    calls.push({
      url,
      model: body.model,
      screening: text.includes("信息流初筛"),
      industry: init.headers?.["x-industry-code"],
    });
    const content = text.includes("信息流初筛")
      ? JSON.stringify({ decisions: [{ noteId: "n1", shouldOpen: true, relevanceScore: 90, category: "需求", reason: "询价" }] })
      : JSON.stringify({
        noteInsights: [{ noteId: "n1", relevanceScore: 80, category: "需求", summary: "询价", worthReading: true }],
        leads: [{ leadKey: "userAAAA1", qualified: true, fitScore: 91, tier: "high", buyerStage: "比较", painPoint: "不会选", matchReason: "询价", suggestedAngle: "关注成分" }],
        marketInsight: { overview: "网关深析", topPainPoints: ["不会选"], recommendedKeywords: ["温和护肤"] },
      });
    return Response.json({ choices: [{ message: { content } }] });
  };
  const tabs = {
    async get(id) { return id === state.tab.id ? { ...state.tab } : null; },
    async create({ url }) { return go(url); },
    async update(_id, change) { return go(change.url); },
  };
  const scripting = {
    async executeScript({ func, args }) {
      const arg = args[0] || {};
      if (func.name === "inspectXhsPageStatus") {
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, hotTopics: [], warnings: [] } }];
      }
      if (func.name === "readXhsSearchAndTopics") {
        if (arg.action === "submit-search") go(`${XHS_ORIGIN}/search_result?keyword=${encodeURIComponent(arg.keyword || "")}&source=web_search_result_notes&type=51`);
        if (arg.action === "click-note") {
          return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, notes: [noteCard], hotTopics: [], warnings: [], clicked: true, clickedNoteId: arg.noteId, modalOpen: false, action: "click-note" } }];
        }
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, loggedIn: true, riskSignal: null, notes: [noteCard], hotTopics: [], warnings: [], action: arg.action || "read" } }];
      }
      if (func.name === "readXhsNoteDetailAndComments") {
        const closed = arg.action === "close-note";
        return [{ result: { ok: true, url: state.tab.url, urlMatches: true, modalOpen: !closed, closed, riskSignal: null, ...detail, warnings: [], action: arg.action || "read" } }];
      }
      throw new Error(`unexpected func ${func.name}`);
    },
  };
  const storage = {
    async get() { return {}; },
    async set() {},
    async remove() {},
    async clear() {},
  };
  const receipt = await runXhsCollectAutomation({
    keywords: ["护肤"],
    marketingGoal: "找护肤购买意向",
    pacing: "fast",
    criteria: { minLikes: 0, minComments: 0, maxNotes: 1, maxScrollRounds: 0 },
    tabId: state.tab.id,
    autoUploadCrm: false,
  }, {
    settings: {},
    storage,
    tabs,
    scripting,
    fetchImpl,
    sleep: async () => {},
    requireHost: async () => "",
    getFlowReleaseStatus: async () => flowReleaseStatus,
    async getTab(tabId) {
      assert.equal(tabId, state.tab.id);
      return { ...state.tab };
    },
    pacer: { async run(_origin, fn) { return fn(); } },
  });
  assert.equal(receipt.ok, true, receipt.error || receipt.warnings?.join("；"));
  assert.equal(receipt.aiStatus, "complete");
  assert.ok(calls.length >= 2);
  assert.ok(calls.some(call => call.screening));
  assert.ok(calls.some(call => !call.screening));
  assert.ok(calls.every(call => call.url === endpoint && call.model === "auto" && call.industry === "6"));
  assert.equal(Object.hasOwn(receipt, "settings"), false);
});

await test("accepts auto sort, dedup toggle, and sanitized excludeNoteIds", () => {
  const job = normalizeXhsCollectJob({
    sort: "auto",
    dedup: "false",
    excludeNoteIds: [
      "abcd1234",
      "https://www.xiaohongshu.com/explore/efgh5678?xsec_token=SECRET",
      "no",
      "abcd1234",
      { noteId: "ijkl9012", title: "私密标题" },
    ],
  });
  assert.equal(job.sort, "auto");
  assert.equal(job.dedup, false);
  assert.deepEqual(job.excludeNoteIds, ["abcd1234", "efgh5678", "ijkl9012"]);
  assert.equal(normalizeXhsCollectJob({}).sort, "general");
  assert.equal(normalizeXhsCollectJob({}).dedup, true);
  assert.deepEqual(normalizeXhsCollectJob({}).excludeNoteIds, []);
  assert.equal(normalizeXhsCollectJob({ sort: "latest", dedup: true }).dedup, true);
  assert.equal(normalizeXhsCollectJob({ sort: "unsupported" }).sort, "general");
});

await test("Bot task forwards dedup inputs and returns zero-PII dedup metrics", async () => {
  const flowReleaseStatus = { baseUrl: "https://gw.example/node", identity: { tenantId: "42" } };
  const seen = [];
  const secretNote = "abcd1234";
  const secretTitle = "私密标题SECRET";
  const secretUrl = "https://www.xiaohongshu.com/explore/abcd1234?xsec_token=SECRETTOKEN";
  const receipt = await runXhsRemoteTask({
    keywords: ["防晒"],
    useModel: false,
    excludeNoteIds: [
      secretNote,
      "bad",
      secretUrl,
      secretNote,
      { noteId: "efgh5678", url: secretUrl, title: secretTitle },
    ],
  }, {
    flowReleaseStatus,
    permissions: { async contains() { return true; } },
    tabs: { async get() { throw new Error("no tab"); }, async remove() {} },
    async discoverLeads(request) {
      seen.push(request);
      return {
        ok: true,
        collectedAt: "2026-12-18T00:00:00.000Z",
        keywords: ["防晒"],
        scannedNotes: 4,
        qualifiedNotes: 1,
        summary: {
          skippedPreviouslyCollected: 3,
          backendDedupSynced: true,
          sortsTried: ["general", "latest", "hot"],
          totalLeads: 1,
          detailedNotes: 0,
          highIntent: 0,
          mediumIntent: 0,
          noteIds: [secretNote],
          title: secretTitle,
          url: secretUrl,
        },
        leads: [{ nickname: "不应泄露昵称", profileUrl: secretUrl, noteId: secretNote }],
        notes: [{ noteId: secretNote, title: secretTitle, url: secretUrl }],
      };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sort, "auto");
  assert.equal(seen[0].dedup, true);
  assert.equal(seen[0].background, true);
  assert.equal(seen[0].flowReleaseStatus, flowReleaseStatus);
  assert.deepEqual(seen[0].excludeNoteIds, ["abcd1234", "efgh5678"]);
  assert.equal(receipt.skippedPreviouslyCollected, 3);
  assert.equal(receipt.backendDedupSynced, true);
  assert.equal(receipt.sortsTriedCount, 3);
  assert.equal(Object.hasOwn(receipt, "sortsTried"), false);
  assert.equal(Object.hasOwn(receipt, "excludeNoteIds"), false);
  assert.equal(Object.hasOwn(receipt, "noteIds"), false);
  const serialized = JSON.stringify(receipt);
  for (const privateValue of [secretNote, "efgh5678", secretTitle, "SECRETTOKEN", "不应泄露昵称", secretUrl, "general", "latest"]) {
    assert.equal(serialized.includes(privateValue), false, `Bot receipt must omit ${privateValue}`);
  }
  const optedOut = [];
  await runXhsRemoteTask({
    keywords: ["防晒"],
    useModel: false,
    sort: "hot",
    dedup: false,
  }, {
    flowReleaseStatus,
    permissions: { async contains() { return true; } },
    tabs: { async get() { throw new Error("no tab"); }, async remove() {} },
    async discoverLeads(request) {
      optedOut.push(request);
      return { ok: true, collectedAt: "2026-12-18T00:00:00.000Z", summary: { sortsTried: "general" } };
    },
  });
  assert.equal(optedOut[0].sort, "hot");
  assert.equal(optedOut[0].dedup, false);
  assert.deepEqual(optedOut[0].excludeNoteIds, []);

  const telemetry = buildXhsRunReportEvent({
    result: {
      summary: {
        skippedPreviouslyCollected: 4,
        backendDedupSynced: true,
        noteId: secretNote,
        title: secretTitle,
        url: secretUrl,
      },
    },
  });
  assert.equal(telemetry.detail.skippedPreviouslyCollected, 4);
  assert.equal(telemetry.detail.backendDedupSynced, true);
  const telemetryText = JSON.stringify(telemetry.detail);
  assert.equal(telemetryText.includes(secretNote), false);
  assert.equal(telemetryText.includes(secretTitle), false);
  assert.equal(telemetryText.includes("SECRETTOKEN"), false);
});

const botStatus = {
  baseUrl: "https://test.example/node",
  deviceId: "desktop",
  enabled: true,
  industryCode: "6",
  identity: { tenantId: "org", userId: "9001", identify: "1", edition: "0-6" },
};
const botGoal = "找防晒购买意向";

function botTabs() {
  return { async get() { throw new Error("no tab"); }, async remove() {} };
}

await test("collect automation forwards the dedup write gate and keeps inbox runs read-only", async () => {
  const dedupScopeStatus = { enabled: true, readOnlyRelay: false, identity: { userId: "9001" } };
  const confirmBackendDedupWrite = async () => true;
  let forwarded;
  await runXhsCollectAutomation({
    keywords: ["防晒"],
    marketingGoal: botGoal,
    categoryTags: [],
    autoTagKeywords: false,
    autoUploadCrm: false,
    useModel: false,
  }, {
    settings: {},
    storage: { async get() { return {}; } },
    dedupScopeStatus,
    syncBackendDedup: false,
    allowBackendDedupWrite: true,
    confirmBackendDedupWrite,
    async getTab() { return undefined; },
    async discoverLeads(options) {
      forwarded = options;
      return { ok: true };
    },
  });
  assert.equal(forwarded.dedupScopeStatus, dedupScopeStatus);
  assert.equal(forwarded.syncBackendDedup, false);
  assert.equal(forwarded.allowBackendDedupWrite, true);
  assert.equal(forwarded.confirmBackendDedupWrite, confirmBackendDedupWrite);

  let inbox;
  await runXhsCollectAutomation({
    keywords: ["防晒"],
    marketingGoal: botGoal,
    categoryTags: [],
    autoTagKeywords: false,
    autoUploadCrm: false,
    useModel: false,
  }, {
    settings: {},
    storage: { async get() { return {}; } },
    async getTab() { return undefined; },
    async discoverLeads(options) {
      inbox = options;
      return { ok: true };
    },
  });
  assert.equal(inbox.allowBackendDedupWrite, false);
  assert.equal(inbox.confirmBackendDedupWrite, null);
  assert.equal(inbox.dedupScopeStatus, null);
});

await test("read-only Bot task never confirms or writes Tier 2 CRM note ids", async () => {
  const storage = new Map();
  await saveXhsBotSettings(botStatus, {
    marketingGoal: botGoal,
    keywords: ["防晒"],
    useModel: true,
    autoUploadCrm: false,
    autoUploadTier: "high",
  }, storage);
  let confirmCalls = 0;
  const crmPosts = [];
  const seen = [];
  const receipt = await runXhsRemoteTask({
    keywords: ["防晒"],
    useModel: true,
    autoUploadCrm: false,
  }, {
    flowReleaseStatus: botStatus,
    storage,
    confirmCrmWrite: async () => {
      confirmCalls += 1;
      return true;
    },
    permissions: { async contains() { return true; } },
    tabs: botTabs(),
    async fetchImpl(url) {
      const text = String(url);
      if (text.includes("/api/crm/xhs/collected-notes/record")) crmPosts.push(text);
      throw new Error(`unexpected fetch ${text}`);
    },
    async discoverLeads(request) {
      seen.push(request);
      if (typeof request.confirmBackendDedupWrite === "function") await request.confirmBackendDedupWrite();
      if (typeof request.crm?.uploadFn === "function" && request.allowBackendDedupWrite === true) {
        await request.crm.uploadFn({});
      }
      return { ok: true, collectedAt: "2026-12-18T00:00:00.000Z", summary: {} };
    },
  });
  assert.equal(receipt.ok, undefined);
  assert.equal(receipt.autoUploadCrm, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].allowBackendDedupWrite, false);
  assert.equal(seen[0].confirmBackendDedupWrite, null);
  assert.equal(seen[0].dedupScopeStatus, null);
  assert.equal(confirmCalls, 0);
  assert.equal(crmPosts.length, 0);
});

await test("authorized Bot re-checks saved CRM settings before a Tier 2 dedup write", async () => {
  const storage = new Map();
  const saved = {
    marketingGoal: botGoal,
    keywords: ["防晒"],
    useModel: true,
    autoUploadCrm: true,
    autoUploadTier: "high_medium",
  };
  await saveXhsBotSettings(botStatus, saved, storage);
  let confirmCalls = 0;
  let confirmResult = true;
  const crmPosts = [];
  const seen = [];
  await runXhsRemoteTask({ keywords: ["防晒"], useModel: true }, {
    flowReleaseStatus: botStatus,
    storage,
    confirmCrmWrite: async () => {
      confirmCalls += 1;
      return confirmResult;
    },
    permissions: { async contains() { return true; } },
    tabs: botTabs(),
    async fetchImpl(url) {
      const text = String(url);
      if (text.includes("/api/crm/xhs/collected-notes/record")) {
        crmPosts.push(text);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`unexpected fetch ${text}`);
    },
    async discoverLeads(request) {
      seen.push(request);
      return { ok: true, collectedAt: "2026-12-18T00:00:00.000Z", summary: {} };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].allowBackendDedupWrite, true);
  assert.equal(typeof seen[0].confirmBackendDedupWrite, "function");
  assert.equal(confirmCalls, 0);
  assert.equal(await seen[0].confirmBackendDedupWrite(), true);
  assert.equal(confirmCalls, 1);

  confirmResult = false;
  assert.equal(await seen[0].confirmBackendDedupWrite(), false);
  assert.equal(confirmCalls, 2);

  confirmResult = true;
  await saveXhsBotSettings(botStatus, { ...saved, autoUploadCrm: false }, storage);
  assert.equal(await seen[0].confirmBackendDedupWrite(), false);
  await saveXhsBotSettings(botStatus, { ...saved, marketingGoal: "另一个目标" }, storage);
  assert.equal(await seen[0].confirmBackendDedupWrite(), false);
  await saveXhsBotSettings(botStatus, { ...saved, autoUploadTier: "high" }, storage);
  assert.equal(await seen[0].confirmBackendDedupWrite(), false);
  await saveXhsBotSettings(botStatus, saved, storage);
  assert.equal(await seen[0].confirmBackendDedupWrite(), true);
  assert.equal(crmPosts.length, 0);
});

await test("read-only relay Bot isolates dedup scope without backend CRM sync", async () => {
  const identity = { tenantId: "tenant-a", userId: "user-a", identify: "0", edition: "0" };
  const dedupScopeStatus = {
    enabled: true,
    baseUrl: "https://gateway.example",
    deviceId: "pl-device",
    accountSlot: "slot-a",
    industryCode: "88",
    identity,
    readOnlyRelay: true,
  };
  let confirmCalls = 0;
  const seen = [];
  await runXhsRemoteTask({ keywords: ["防晒"], useModel: false }, {
    dedupScopeStatus,
    confirmCrmWrite: async () => {
      confirmCalls += 1;
      return true;
    },
    permissions: { async contains() { return true; } },
    tabs: botTabs(),
    async discoverLeads(request) {
      seen.push(request);
      return { ok: true, collectedAt: "2026-12-18T00:00:00.000Z", summary: {} };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].dedupScopeStatus, dedupScopeStatus);
  assert.equal(seen[0].syncBackendDedup, false);
  assert.equal(seen[0].allowBackendDedupWrite, false);
  assert.equal(seen[0].confirmBackendDedupWrite, null);
  assert.equal(seen[0].flowReleaseStatus, null);
  assert.equal(confirmCalls, 0);
});

await test("accepts snake_case, Chinese sort aliases, intentKeywords, and closeCreatedTab in normalizeXhsCollectJob", async () => {
  const normalized = normalizeXhsCollectJob({
    topics: "跨境电商, POD",
    marketing_goal: "寻找跨境 POD 卖家",
    category_tags: "跨境, POD",
    auto_tag_keywords: "false",
    auto_upload_crm: "true",
    sort: "最新",
    skip_collected: "false",
    exclude_note_ids: ["noteA", "noteB"],
    use_model: "false",
    close_tab: "false",
    min_likes: "20",
    min_comments: "1",
    max_notes: "15",
    max_scroll_rounds: "5",
    max_comments: "80",
    include_authors: "false",
    intent_keywords: "怎么买, 价格",
    tab_id: "33",
  });
  assert.deepEqual(normalized, {
    keywords: ["跨境电商", "POD"],
    marketingGoal: "寻找跨境 POD 卖家",
    categoryTags: ["跨境", "POD"],
    autoTagKeywords: false,
    autoUploadCrm: true,
    crmBaseUrl: "",
    sort: "latest",
    timeRange: "half_year",
    dedup: false,
    excludeNoteIds: ["noteA", "noteB"],
    pacing: "standard",
    useModel: false,
    closeCreatedTab: false,
    criteria: {
      minLikes: 20,
      minComments: 1,
      maxNotes: 15,
      maxScrollRounds: 5,
      maxComments: 80,
      includeAuthors: false,
      intentKeywords: ["怎么买", "价格"],
    },
    tabId: 33,
  });
  assert.equal(normalizeXhsCollectJob({ sort: "最热" }).sort, "hot");
  assert.equal(normalizeXhsCollectJob({ sort: "智能防重" }).sort, "auto");

  const forwarded = [];
  await runXhsCollectAutomation({
    keywords: ["POD"],
    sort: "最热",
    close_created_tab: false,
    intent_keywords: ["求推荐"],
    max_comments: 60,
    max_scroll_rounds: 4,
    useModel: false,
  }, {
    storage: new Map(),
    settings: { textProviders: [] },
    getTab: async () => ({ id: 8, url: "https://www.xiaohongshu.com/explore" }),
    discoverLeads: async options => {
      forwarded.push(options);
      return { ok: true, collectedAt: "2026-12-20T00:00:00.000Z", summary: {} };
    },
  });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].sort, "hot");
  assert.equal(forwarded[0].closeCreatedTab, false);
  assert.deepEqual(forwarded[0].criteria, {
    maxScrollRounds: 4,
    maxComments: 60,
    intentKeywords: ["求推荐"],
  });
});

await test("defaults autoUploadCrm to true and derives default marketingGoal from keywords when useModel is enabled", async () => {
  const seen = [];
  const emptyStorage = new Map();
  const receipt = await runXhsCollectAutomation({
    keywords: ["跨境电商", "POD"],
  }, {
    storage: emptyStorage,
    settings: {},
    getTab: async () => undefined,
    async discoverLeads(options) {
      seen.push(options);
      return { ok: true };
    },
  });
  assert.equal(receipt.autoUploadCrm, true);
  assert.equal(seen[0].autoUploadCrm, true);
  assert.equal(seen[0].useModel, true);
  assert.equal(seen[0].marketingGoal, deriveDefaultMarketingGoal(["跨境电商", "POD"]));

  // Explicit saved autoUploadCrm: false or request useModel: false is honored.
  const optedOutStorage = new Map([
    [XHS_CRM_PREFS_KEY, { categoryTags: [], autoTagKeywords: true, autoUploadCrm: false }],
  ]);
  const receipt2 = await runXhsCollectAutomation({
    keywords: ["跨境电商"],
    useModel: false,
  }, {
    storage: optedOutStorage,
    settings: {},
    getTab: async () => undefined,
    async discoverLeads(options) {
      seen.push(options);
      return { ok: true };
    },
  });
  assert.equal(receipt2.autoUploadCrm, false);
  assert.equal(seen[1].autoUploadCrm, false);
  assert.equal(seen[1].marketingGoal, "");
});

await test("Bot remote tasks inherit panel-saved keywords and honor minLikes/minComments aliases", async () => {
  const storage = new Map([[XHS_MARKETING_GOAL_KEY, "寻找跨境收款买家"]]);
  await saveXhsKeywords(["跨境电商", "POD"], storage);
  const plan = await resolveXhsBotJob({}, {
    flowReleaseStatus: {
      baseUrl: "https://gateway.example", enabled: true, industryCode: "88", deviceId: "pl-device",
      identity: { tenantId: "tenant-a", userId: "user-a", identify: "1", edition: "0-88" },
    },
    storage,
  });
  assert.deepEqual(plan.keywords, ["跨境电商", "POD"]);
  assert.equal(plan.keywordSource, "saved");
  assert.deepEqual(storage.get(XHS_KEYWORDS_KEY), ["跨境电商", "POD"]);

  const seen = [];
  const receipt = await runXhsRemoteTask({
    keywords: ["POD"], useModel: false, minLike: "5", min_comment: 0, maxNotes: 1, maxScrollRounds: 0,
  }, {
    permissions: { async contains() { return true; } },
    tabs: {
      async create(options) { return { ...options, id: 51, status: "complete", url: options.url }; },
      async get(id) { return { id, status: "complete", url: "https://www.xiaohongshu.com/explore" }; },
      async update(id, options) { return { id, ...options }; },
      async remove() {},
    },
    async discoverLeads(request) {
      seen.push(request);
      return { ok: true, collectedAt: "2026-12-22T00:00:00.000Z", summary: {} };
    },
  });
  assert.equal(seen[0].criteria.minLikes, 5);
  assert.equal(seen[0].criteria.minComments, 0);
  assert.equal(receipt.appliedParams.minLikes, 5);
  assert.equal(receipt.appliedParams.minComments, 0);
});

console.log(`${passed} XHS automation tests passed`);
