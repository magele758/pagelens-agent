import assert from "node:assert/strict";
import { XHS_COLLECT_INBOX_ACTION, normalizeXhsCollectJob, runXhsCollectAutomation } from "../automation.js";
import { XHS_CRM_PREFS_KEY, ensureCrmHostPermission } from "../crm-upload.js";
import { XHS_EXPLORE_URL, XHS_ORIGIN } from "../routes.js";
import { XHS_MARKETING_GOAL_KEY } from "../runtime.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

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
    pacing: "relaxed",
    useModel: false,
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
  assert.deepEqual(receipt, {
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
    summary: { leads: 1 },
    crmUpload: { ok: true, imported: 1 },
    riskSignal: null,
    warnings: [],
  });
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
  const receipt = await runXhsCollectAutomation({ criteria: { maxNotes: 11, minLikes: 9 } }, {
    settings: {},
    async prepareRemoteFlow(options) {
      calls.push("gate");
      assert.deepEqual(options, { requireWrite: false });
      return {
        allowed: true,
        payload: { limits: { maxNotes: 3 }, selectors: { noteCard: ".custom-note", arbitrary: ".ignored" } },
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
});

await test("returns remote_denied without invoking discovery when the gate denies collection", async () => {
  const receipt = await runXhsCollectAutomation({}, {
    settings: {},
    async prepareRemoteFlow(options) {
      assert.deepEqual(options, { requireWrite: false });
      return { allowed: false, message: "暂未启用采集" };
    },
    async discoverLeads() { assert.fail("Discovery must not run for a denied release"); },
  });
  assert.deepEqual(receipt, { ok: false, code: "remote_denied", error: "暂未启用采集" });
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
  const receipt = await runXhsCollectAutomation({}, {
    settings: {},
    async discoverLeads() {
      return { ok: false, riskSignal, warnings, error: warnings[0], summary: { halted: true } };
    },
  });
  assert.equal(receipt.ok, false);
  assert.deepEqual(receipt.riskSignal, riskSignal);
  assert.deepEqual(receipt.warnings, warnings);
  assert.deepEqual(receipt.summary, { halted: true });
  assert.equal(receipt.error, warnings[0]);
  assert.equal(receipt.scannedNotes, 0);
  assert.equal(receipt.qualifiedNotes, 0);
  assert.equal(receipt.crmUpload, null);
});

console.log(`${passed} XHS automation tests passed`);
