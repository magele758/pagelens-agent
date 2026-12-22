import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CRM_IMPORT_PATH,
  DEFAULT_XHS_CRM_PREFS,
  MAX_CRM_IMPORT_BATCH,
  MAX_CRM_TAG_LENGTH,
  MAX_CRM_TAGS,
  XHS_CRM_BASE_URL_KEY,
  XHS_CRM_PREFS_KEY,
  buildCrmImportPayload,
  buildCrmPageUrl,
  deriveBaseUrlFromSettings,
  ensureCrmHostPermission,
  loadSavedCrmBaseUrl,
  loadXhsCrmPrefs,
  normalizeCrmBaseUrl,
  normalizeXhsCrmPrefs,
  parseCategoryTags,
  resolveCrmBaseUrl,
  resolveXhsBatchTags,
  resolveXhsLeadTags,
  saveCrmBaseUrl,
  saveXhsCrmPrefs,
  selectValuableLeads,
  stampCrmLeads,
  uploadXhsLeadsToCrm,
} from "../crm-upload.js";

function lead(userId, extra = {}) {
  return {
    userId,
    nickname: extra.nickname || `用户${userId}`,
    role: extra.role || "commenter",
    intentScore: extra.intentScore ?? 10,
    tier: extra.tier || "watch",
    commentExcerpt: extra.commentExcerpt || "想了解",
    ...extra,
    userId,
  };
}

function report(leads, extra = {}) {
  return {
    marketingGoal: "找正在问购买方式的人",
    keywords: ["防晒", "敏感肌"],
    marketSummary: { overview: "夏天防晒需求集中", qualifiedLeadCount: leads.length },
    leads,
    ...extra,
  };
}

function jsonResponse(body, status = 200, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function chromeArea(initial = {}) {
  const bag = { ...initial };
  const calls = [];
  return {
    calls,
    bag,
    async get(key) {
      if (typeof key === "string") return { [key]: bag[key] };
      return { ...bag };
    },
    async set(items) {
      calls.push(items);
      Object.assign(bag, items);
    },
    async remove(key) {
      delete bag[key];
    },
    clear() {
      for (const key of Object.keys(bag)) delete bag[key];
    },
  };
}

describe("normalizeCrmBaseUrl / buildCrmPageUrl", () => {
  test("keeps https or loopback http origin and path, and drops query, hash, and trailing slashes", () => {
    assert.equal(normalizeCrmBaseUrl(" https://CRM.Example/ai-agent-node/// "), "https://crm.example/ai-agent-node");
    assert.equal(normalizeCrmBaseUrl("http://127.0.0.1:8811/root/?token=1#panel"), "http://127.0.0.1:8811/root");
    assert.equal(normalizeCrmBaseUrl("http://localhost:8811/root/"), "http://localhost:8811/root");
    assert.equal(normalizeCrmBaseUrl("HTTP://LOCALHOST:8811/api/"), "http://localhost:8811/api");
    assert.equal(normalizeCrmBaseUrl("http://[::1]:8811/api/"), "http://[::1]:8811/api");
    assert.equal(buildCrmPageUrl("https://crm.example/ai-agent-node/"), "https://crm.example/ai-agent-node/ai-agent-web/crm");
    assert.equal(buildCrmPageUrl("http://127.0.0.1:8811"), "http://127.0.0.1:8811/ai-agent-web/crm");
  });

  test("rejects empty, invalid, non-http protocols, cleartext non-loopback http, and embedded credentials", () => {
    for (const raw of [
      "", "   ", "not a url", "ftp://files.example/crm", "javascript:alert(1)", "file:///tmp/crm", "//crm.example/a",
      "http://10.0.0.8:8811", "http://crm.example/ai-agent-node", "http://localhost.example:8811",
      "http://127.0.0.1.evil.example:8811", "http://127.0.0.2:8811",
      "https://user:pass@crm.example/node", "http://user@127.0.0.1:8811",
    ]) {
      assert.equal(normalizeCrmBaseUrl(raw), "", raw);
      assert.equal(buildCrmPageUrl(raw), "", raw);
    }
  });
});

describe("deriveBaseUrlFromSettings", () => {
  test("strips the model-proxy suffix from an ai-agent-node provider", () => {
    assert.equal(deriveBaseUrlFromSettings({
      textProviders: [
        { preset: "openai", baseUrl: "https://api.openai.com/v1" },
        { preset: "ai-agent-node", authMode: "cookie-proxy", baseUrl: "http://127.0.0.1:8811/api/model-proxy/v1/?x=1" },
      ],
    }), "http://127.0.0.1:8811");
    assert.equal(deriveBaseUrlFromSettings({
      textProviders: [
        { preset: "ai-agent-node", baseUrl: "https://gw.example/aipaas-cgw/ai-agent-node/api/model-proxy/" },
      ],
    }), "https://gw.example/aipaas-cgw/ai-agent-node");
  });

  test("accepts cookie-proxy model-proxy providers and ignores unrelated or cleartext remote ones", () => {
    assert.equal(deriveBaseUrlFromSettings({
      textProviders: [
        { preset: "custom", authMode: "cookie-proxy", baseUrl: "https://10.0.0.8:9000/v1" },
        { preset: "custom", authMode: "cookie-proxy", baseUrl: "https://10.0.0.8:8811/api/model-proxy" },
      ],
    }), "https://10.0.0.8:8811");
    assert.equal(deriveBaseUrlFromSettings({
      textProviders: [
        { preset: "ai-agent-node", authMode: "cookie-proxy", baseUrl: "http://10.0.0.8:8811/api/model-proxy/v1" },
      ],
    }), "");
    assert.equal(deriveBaseUrlFromSettings({ textProviders: [] }), "");
    assert.equal(deriveBaseUrlFromSettings(null), "");
  });

  test("prefers preset ai-agent-node over an earlier cookie-proxy provider", () => {
    assert.equal(deriveBaseUrlFromSettings({
      textProviders: [
        { preset: "custom", authMode: "cookie-proxy", baseUrl: "https://10.0.0.2:8811/api/model-proxy/v1" },
        { preset: "ai-agent-node", authMode: "cookie-proxy", baseUrl: "http://127.0.0.1:8811/api/model-proxy/v1" },
      ],
    }), "http://127.0.0.1:8811");
  });
});

describe("saved CRM base URL", () => {
  test("round-trips through a Chrome storage area, a Map, and a key-value adapter", async () => {
    const area = chromeArea();
    assert.equal(await saveCrmBaseUrl("http://127.0.0.1:8811/api/?q=1", area), "http://127.0.0.1:8811/api");
    assert.deepEqual(area.calls[0], { [XHS_CRM_BASE_URL_KEY]: "http://127.0.0.1:8811/api" });
    assert.equal(await loadSavedCrmBaseUrl({ local: area }), "http://127.0.0.1:8811/api");

    const map = new Map();
    assert.equal(await saveCrmBaseUrl("https://gw.example/node/", map), "https://gw.example/node");
    assert.equal(map.get(XHS_CRM_BASE_URL_KEY), "https://gw.example/node");
    assert.equal(await loadSavedCrmBaseUrl(map), "https://gw.example/node");

    const bag = new Map();
    const adapter = {
      async get(key) { return bag.get(key); },
      async set(key, value) { bag.set(key, value); },
    };
    assert.equal(await saveCrmBaseUrl("https://adapter.example/crm/", adapter), "https://adapter.example/crm");
    assert.equal(await loadSavedCrmBaseUrl(adapter), "https://adapter.example/crm");
    assert.equal(await saveCrmBaseUrl("ftp://nope.example", adapter), "");
    assert.equal(await loadSavedCrmBaseUrl(adapter), "");
  });
});

describe("resolveCrmBaseUrl", () => {
  const settings = {
    textProviders: [
      { preset: "ai-agent-node", baseUrl: "https://10.0.0.9:8811/api/model-proxy/v1" },
    ],
  };

  test("locks an enterprise pack to the packaged gateway", async () => {
    const resolved = await resolveCrmBaseUrl({
      flowReleaseStatus: {
        lockedByPackagedDefaults: true,
        baseUrl: "https://gw.example/ai-agent-node/",
      },
      savedBaseUrl: "http://127.0.0.1:8811",
      settings,
    });
    assert.deepEqual(resolved, {
      baseUrl: "https://gw.example/ai-agent-node",
      source: "flow-release-locked",
      locked: true,
    });
    const alias = await resolveCrmBaseUrl({
      flowReleaseStatus: { locked: true, baseUrl: "https://locked.example/node" },
      savedBaseUrl: "http://127.0.0.1:8811",
    });
    assert.equal(alias.locked, true);
    assert.equal(alias.source, "flow-release-locked");
    assert.equal(alias.baseUrl, "https://locked.example/node");
  });

  test("fails closed when an enterprise pack lock has an empty or invalid gateway URL", async () => {
    const emptyLocked = await resolveCrmBaseUrl({
      flowReleaseStatus: { lockedByPackagedDefaults: true, baseUrl: "" },
      savedBaseUrl: "http://127.0.0.1:8811",
      settings,
    });
    assert.deepEqual(emptyLocked, {
      baseUrl: "",
      source: "flow-release-locked",
      locked: true,
    });

    const invalidLocked = await resolveCrmBaseUrl({
      flowReleaseStatus: { locked: true, baseUrl: "javascript:alert(1)" },
      savedBaseUrl: "http://127.0.0.1:8811",
      settings,
    });
    assert.deepEqual(invalidLocked, {
      baseUrl: "",
      source: "flow-release-locked",
      locked: true,
    });
  });

  test("prefers saved URL over unlocked flow release, ignores disabled flow release, then falls back to provider", async () => {
    const savedOverUnlocked = await resolveCrmBaseUrl({
      flowReleaseStatus: { lockedByPackagedDefaults: false, enabled: true, baseUrl: "https://flow.example/node/" },
      savedBaseUrl: "http://127.0.0.1:8811/",
      settings,
    });
    assert.deepEqual(savedOverUnlocked, { baseUrl: "http://127.0.0.1:8811", source: "saved", locked: false });

    const released = await resolveCrmBaseUrl({
      flowReleaseStatus: { lockedByPackagedDefaults: false, enabled: true, baseUrl: "https://flow.example/node/" },
      savedBaseUrl: "",
      settings,
    });
    assert.deepEqual(released, { baseUrl: "https://flow.example/node", source: "flow-release", locked: false });

    const disabledFlowRelease = await resolveCrmBaseUrl({
      flowReleaseStatus: { lockedByPackagedDefaults: false, enabled: false, baseUrl: "https://stale.example/node/" },
      savedBaseUrl: "",
      settings,
    });
    assert.deepEqual(disabledFlowRelease, { baseUrl: "https://10.0.0.9:8811", source: "provider", locked: false });

    const saved = await resolveCrmBaseUrl({ savedBaseUrl: "http://127.0.0.1:8811/", settings });
    assert.deepEqual(saved, { baseUrl: "http://127.0.0.1:8811", source: "saved", locked: false });

    const provider = await resolveCrmBaseUrl({ settings });
    assert.deepEqual(provider, { baseUrl: "https://10.0.0.9:8811", source: "provider", locked: false });

    const none = await resolveCrmBaseUrl({});
    assert.deepEqual(none, { baseUrl: "", source: "none", locked: false });
  });
});

describe("selectValuableLeads", () => {
  const leads = [
    lead("high", { tier: "high", intentScore: 90 }),
    lead("noise", { tier: "irrelevant", intentScore: 80 }),
    lead("watch", { tier: "watch", intentScore: 12 }),
    lead("medium", { tier: "medium", intentScore: 55 }),
    lead("ai", { tier: "watch", intentScore: 0, aiQualified: true }),
    lead("zero", { tier: "watch", intentScore: 0 }),
  ];

  test("selected mode keeps checked rows and drops irrelevant ones", () => {
    const selected = selectValuableLeads(report(leads), [0, 1, 2, 2, "4", 99, -1]);
    assert.equal(selected.mode, "selected");
    assert.deepEqual(selected.indices, [0, 2, 4]);
    assert.deepEqual(selected.leads.map(item => item.userId), ["high", "watch", "ai"]);
    assert.equal(selected.skippedIrrelevant, 1);
    assert.equal(selected.totalCandidates, leads.length);
  });

  test("automatic mode prefers high, medium, and AI-qualified leads", () => {
    const picked = selectValuableLeads(report(leads), []);
    assert.equal(picked.mode, "valuable");
    assert.deepEqual(picked.leads.map(item => item.userId), ["high", "medium", "ai"]);
    assert.deepEqual(picked.indices, [0, 3, 4]);
    assert.equal(picked.skippedIrrelevant, 1);
  });

  test("falls back to positive rule scores when nothing is high, medium, or AI-qualified", () => {
    const rules = [
      lead("noise", { tier: "irrelevant", intentScore: 40 }),
      lead("plain", { tier: "watch", intentScore: 8 }),
      lead("cold", { tier: "watch", intentScore: 0 }),
    ];
    const picked = selectValuableLeads({ leads: rules });
    assert.equal(picked.mode, "valuable");
    assert.deepEqual(picked.leads.map(item => item.userId), ["plain"]);
    assert.deepEqual(picked.indices, [1]);
    assert.equal(picked.skippedIrrelevant, 1);
    assert.equal(picked.totalCandidates, 3);
  });
});

describe("stampCrmLeads", () => {
  const baseUrl = "https://crm.example/team";
  const previous = {
    crmBaseUrl: baseUrl, crmLeadId: "crm-a", crmLastSentAt: 111, crmContactProvidedAt: 222,
    crmPendingOutcomes: [{ type: "sent", channel: "dm", at: 333 }],
  };

  test("binds only the confirmed items in a partial receipt and remembers the normalized gateway", () => {
    const source = report([lead("a"), lead("b"), lead("c"), lead("d")]);
    stampCrmLeads(source, {
      ok: false, baseUrl: baseUrl + "/?q=test#hash", syncedIndices: ["0", 1, 2], appliedTags: ["批次"],
      items: [
        { index: 1, skipped: true }, { index: 0, leadId: "crm-a", action: "created", tags: ["#已保存"] },
        { index: 2, crmLeadId: "crm-c", userId: "wrong" }, { index: 3, crmLeadId: "crm-d" },
      ],
    });
    assert.equal(source.leads[0].crmBaseUrl, baseUrl);
    assert.equal(source.leads[0].crmLeadId, "crm-a");
    assert.deepEqual(source.leads[0].crmTags, ["已保存"]);
    assert.ok(Date.parse(source.leads[0].crmSyncedAt));
    for (const other of source.leads.slice(1)) assert.equal(other.crmSyncedAt, undefined);
  });

  test("keeps pending outcomes on the same binding, clears them when the lead or gateway changes", () => {
    const source = report([lead("a", previous)]);
    stampCrmLeads(source, {
      baseUrl: baseUrl + "/", appliedTags: ["#批次"],
      items: [{ index: "0", userId: "a", crm_lead_id: "crm-a", action: "updated" }],
    });
    assert.deepEqual(source.leads[0].crmTags, ["批次"]);
    for (const key of Object.keys(previous)) assert.deepEqual(source.leads[0][key], previous[key]);
    for (const [gateway, id] of [[baseUrl, "crm-b"], [baseUrl + "2", "crm-a"], [baseUrl + "2", undefined]]) {
      const changed = report([lead("a", previous)]);
      stampCrmLeads(changed, { baseUrl: gateway, items: [{ index: 0, crmLeadId: id, action: "created" }] });
      assert.equal(changed.leads[0].crmBaseUrl, gateway);
      assert.equal(changed.leads[0].crmLeadId, id);
      for (const key of ["crmPendingOutcomes", "crmLastSentAt", "crmContactProvidedAt"]) {
        assert.equal(changed.leads[0][key], undefined);
      }
    }
  });

  test("reimport strips internal CRM state and any outreach fields", () => {
    const leads = ["a", "b", "c", "d"].map(userId => lead(userId, { ...previous, crmTags: ["旧标签"], outreach: { status: "sent" }, recommendedChannel: "dm" }));
    const ledger = { reachedUsers: {
      a: { status: "sent", lastStatus: "pending", lastAt: 222, lastMode: "live_send" },
      b: { lastStatus: "sent", lastMode: "dry_run" },
      c: { status: "sent", mode: "prefill_only" },
      d: { lastStatus: "sent", lastMode: "live_send", lastChannel: "comment_reply", lastAt: 333 },
    } };
    const payload = buildCrmImportPayload({ leads, ledger });
    for (const item of payload.leads) {
      assert.equal(Object.keys(item).some(key => key.startsWith("crm")), false);
      assert.equal(item.outreach, null);
      assert.equal(Object.hasOwn(item, "recommendedChannel"), false);
    }
    assert.deepEqual(leads[0].crmPendingOutcomes, previous.crmPendingOutcomes);
  });
});

describe("buildCrmImportPayload", () => {
  test("matches the import contract and drops outreach records", () => {
    const source = report([
      lead("u1", { tier: "high", intentScore: 91, painPoint: "晒黑", matchReason: "在问链接", commentTime: " 昨天 12:30 " }),
      lead("u2", { tier: "medium", intentScore: 60 }),
      lead("toString", { tier: "high", intentScore: 80 }),
    ]);
    const payload = buildCrmImportPayload({
      report: source,
      leads: source.leads,
      deviceId: " device-7 ",
      ledger: {
        reachedUsers: {
          u1: {
            userId: "u1",
            lastStatus: "sent",
            lastChannel: "comment_reply",
            lastMode: "live_send",
            realTouch: true,
            lastAt: 1712345678901,
          },
          u2: 1712345000000,
        },
      },
    });
    assert.equal(payload.source, "pagelens_xhs");
    assert.equal(payload.deviceId, "device-7");
    assert.equal(payload.marketingGoal, source.marketingGoal);
    assert.deepEqual(payload.keywords, ["防晒", "敏感肌"]);
    assert.equal(payload.marketSummary.overview, "夏天防晒需求集中");
    assert.equal(payload.leads.length, 3);
    assert.equal(payload.leads[0].userId, "u1");
    assert.equal(payload.leads[0].painPoint, "晒黑");
    assert.equal(payload.leads[0].commentTime, "昨天 12:30");
    assert.equal(payload.leads[0].outreach, null);
    assert.equal(payload.leads[1].outreach, null);
    assert.equal(payload.leads[2].outreach, null);
  });
});

describe("uploadXhsLeadsToCrm", () => {
  test("returns missing_base_url before asking for permission", async () => {
    let asked = false;
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      requestPermission: () => { asked = true; return true; },
      fetchImpl: () => { throw new Error("should not fetch"); },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "missing_base_url");
    assert.equal(asked, false);
  });

  test("returns no_valuable_leads when every candidate is irrelevant", async () => {
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "irrelevant", intentScore: 90 })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: () => { throw new Error("should not fetch"); },
    });
    assert.equal(result.code, "no_valuable_leads");
    assert.equal(result.mode, "valuable");
    assert.equal(result.skippedIrrelevant, 1);
  });

  test("returns permission_denied without calling the gateway", async () => {
    const patterns = [];
    let fetched = false;
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811/",
      requestPermission: (pattern) => {
        patterns.push(pattern);
        return false;
      },
      fetchImpl: () => { fetched = true; return jsonResponse({}); },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "permission_denied");
    assert.deepEqual(patterns, ["http://127.0.0.1/*"]);
    assert.equal(fetched, false);
  });

  test("asks chrome.permissions with the portless origin pattern", async () => {
    const previous = globalThis.chrome;
    const requests = [];
    globalThis.chrome = {
      permissions: {
        async contains() { return false; },
        async request(query) {
          requests.push(query);
          return true;
        },
      },
    };
    try {
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "medium", intentScore: 40 })]),
        baseUrl: "https://crm.example:8443/node/",
        fetchImpl: async () => jsonResponse({
          batchId: "once",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "c1", action: "created" }],
        }),
      });
      assert.equal(result.ok, true);
      assert.deepEqual(requests, [{ origins: ["https://crm.example/*"] }]);
    } finally {
      if (previous === undefined) delete globalThis.chrome;
      else globalThis.chrome = previous;
    }
  });

  test("posts the selected valuable leads and merges the receipt", async () => {
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      report: report([
        lead("u1", { tier: "high", intentScore: 90, painPoint: "晒黑" }),
        lead("u2", { tier: "irrelevant", intentScore: 70 }),
        lead("u3", { tier: "watch", intentScore: 15 }),
      ]),
      selectedIndices: [0, 1, 2],
      ledger: { reachedUsers: { u1: { lastAt: 5, channel: "dm" } } },
      baseUrl: "http://127.0.0.1:8811",
      flowReleaseStatus: { deviceId: "device-9" },
      requestPermission: () => true,
      fetchImpl: async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        return jsonResponse({
          batchId: "batch-1",
          created: 1,
          updated: 1,
          skipped: 1,
          items: [
            { userId: "u1", crmLeadId: "crm-1", action: "created" },
            { userId: "u3", action: "skipped" },
          ],
        });
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `http://127.0.0.1:8811${CRM_IMPORT_PATH}`);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.credentials, "include");
    assert.equal(calls[0].init.cache, "no-store");
    assert.equal(calls[0].init.redirect, "error");
    assert.equal(calls[0].init.headers["Content-Type"], "application/json");
    assert.equal(calls[0].body.source, "pagelens_xhs");
    assert.equal(calls[0].body.deviceId, "device-9");
    assert.deepEqual(calls[0].body.leads.map(item => item.userId), ["u1", "u3"]);
    assert.equal(calls[0].body.leads[0].outreach, null);
    assert.equal(calls[0].body.leads[1].outreach, null);

    assert.equal(result.ok, true);
    assert.equal(result.batchId, "batch-1");
    assert.equal(result.created, 1);
    assert.equal(result.updated, 1);
    assert.equal(result.skipped, 1);
    assert.equal(result.totalSubmitted, 2);
    assert.deepEqual(result.syncedIndices, [0]);
    assert.equal(result.items[0].crmLeadId, "crm-1");
    assert.equal(result.items[0].index, 0);
    assert.equal(result.items[1].skipped, true);
    assert.equal(result.items[1].index, 2);
    assert.equal(result.mode, "selected");
    assert.equal(result.skippedIrrelevant, 1);
    assert.equal(result.crmUrl, "http://127.0.0.1:8811/ai-agent-web/crm");
    assert.equal(result.baseUrl, "http://127.0.0.1:8811");
  });

  test("an enterprise lock overrides a typed URL and the saved provider", async () => {
    const area = chromeArea({ [XHS_CRM_BASE_URL_KEY]: "http://127.0.0.1:8811" });
    let requested = "";
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://10.9.9.9:8811",
      storage: area,
      settings: {
        textProviders: [{ preset: "ai-agent-node", baseUrl: "https://10.0.0.3:8811/api/model-proxy/v1" }],
      },
      flowReleaseStatus: {
        lockedByPackagedDefaults: true,
        baseUrl: "https://gw.example/ai-agent-node/",
        deviceId: "pack-1",
      },
      requestPermission: () => true,
      fetchImpl: async (url) => {
        requested = url;
        return jsonResponse({
          batchId: "locked",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "c-lock", action: "created" }],
        });
      },
    });
    assert.equal(requested, "https://gw.example/ai-agent-node/api/crm/leads/import");
    assert.equal(result.ok, true);
    assert.equal(result.baseUrl, "https://gw.example/ai-agent-node");
    assert.equal(result.crmUrl, "https://gw.example/ai-agent-node/ai-agent-web/crm");
  });

  test("reads a saved base URL when the caller does not pass one", async () => {
    const map = new Map([[XHS_CRM_BASE_URL_KEY, "http://127.0.0.1:8811/"]]);
    let requested = "";
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "medium" })]),
      storage: map,
      requestPermission: () => ({ ok: true }),
      fetchImpl: async (url) => {
        requested = url;
        return jsonResponse({
          batchId: "saved",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ index: 0, dedupeKey: "uid:u1", leadId: "crm-saved-1", action: "created" }],
        });
      },
    });
    assert.equal(requested, "http://127.0.0.1:8811/api/crm/leads/import");
    assert.equal(result.ok, true);
    assert.equal(result.batchId, "saved");
    assert.deepEqual(result.syncedIndices, [0]);
    assert.equal(result.items[0].crmLeadId, "crm-saved-1");
  });

  test("splits more than 200 leads and merges the batch receipts", async () => {
    const count = MAX_CRM_IMPORT_BATCH + 1;
    const leads = Array.from({ length: count }, (_, index) => lead(`u${index}`, {
      tier: index % 2 === 0 ? "high" : "medium",
      intentScore: 70,
    }));
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      report: report(leads),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body);
        const created = calls.length === 1 ? MAX_CRM_IMPORT_BATCH : 0;
        const updated = calls.length === 1 ? 0 : 1;
        return jsonResponse({
          batchId: calls.length === 1 ? "batch-a" : "batch-b",
          created,
          updated,
          skipped: 0,
          items: body.leads.map(item => ({
            userId: item.userId,
            crmLeadId: `crm-${item.userId}`,
            action: calls.length === 1 ? "created" : "updated",
          })),
        });
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].leads.length, MAX_CRM_IMPORT_BATCH);
    assert.equal(calls[1].leads.length, 1);
    assert.equal(calls[0].leads[0].userId, "u0");
    assert.equal(calls[1].leads[0].userId, `u${MAX_CRM_IMPORT_BATCH}`);
    assert.equal(result.ok, true);
    assert.equal(result.batchId, "batch-a,batch-b");
    assert.equal(result.created, MAX_CRM_IMPORT_BATCH);
    assert.equal(result.updated, 1);
    assert.equal(result.skipped, 0);
    assert.equal(result.totalSubmitted, count);
    assert.equal(result.items.length, count);
    assert.equal(result.items[count - 1].crmLeadId, `crm-u${MAX_CRM_IMPORT_BATCH}`);
    assert.equal(result.items[count - 1].action, "updated");
    assert.equal(result.syncedIndices.length, count);
    assert.equal(result.syncedIndices[0], 0);
    assert.equal(result.syncedIndices[count - 1], MAX_CRM_IMPORT_BATCH);
    assert.equal(result.mode, "valuable");
  });

  test("an HTTP 200 gateway login failure never counts as an upload", async () => {
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => Response.json({ code: -702, msg: "原始登录信息" }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "auth_required");
    assert.doesNotMatch(result.message, /原始登录信息/);
    assert.equal(result.syncedIndices?.length || 0, 0);
  });

  test("maps 401 and 403 to auth_required and includes the CRM page", async () => {
    for (const status of [401, 403]) {
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "https://gw.example/node",
        requestPermission: () => true,
        fetchImpl: async () => new Response("<html>请登录公司网关</html>", {
          status,
          headers: { "Content-Type": "text/html" },
        }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "auth_required");
      assert.equal(result.status, status);
      assert.equal(result.crmUrl, "https://gw.example/node/ai-agent-web/crm");
      assert.match(result.message, /登录/);
    }
  });

  test("maps 503 CLOUD_ONLY and leaves other 503 responses as http errors", async () => {
    const cloud = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ code: "CLOUD_ONLY", message: "本地版不提供 CRM" }, 503),
    });
    assert.equal(cloud.code, "cloud_only");
    assert.equal(cloud.message, "本地版不提供 CRM");
    assert.equal(cloud.crmUrl, "http://127.0.0.1:8811/ai-agent-web/crm");

    const busy = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ message: "网关繁忙" }, 503),
    });
    assert.equal(busy.code, "http_error");
    assert.equal(busy.status, 503);
    assert.equal(busy.message, "网关繁忙");
  });

  test("reports network failures and other 4xx responses", async () => {
    const network = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
    });
    assert.equal(network.code, "network");
    assert.equal(network.message, "Failed to fetch");

    const rejected = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ message: "线索字段不完整" }, 400),
    });
    assert.equal(rejected.code, "http_error");
    assert.equal(rejected.status, 400);
    assert.equal(rejected.message, "线索字段不完整");
  });

  test("aligns reordered server items by chunk index and dedupeKey without misassigning crmLeadId", async () => {
    const result = await uploadXhsLeadsToCrm({
      report: report([
        lead("u0", { tier: "high" }),
        lead("u1", { tier: "medium" }),
        lead("u2", { tier: "high" }),
      ]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "reordered",
        created: 2,
        updated: 0,
        skipped: 1,
        items: [
          { index: 2, dedupeKey: "uid:u2", leadId: "crm-2", action: "created" },
          { index: 0, dedupeKey: "uid:u0", leadId: "crm-0", action: "updated" },
          { index: 1, dedupeKey: "uid:u1", leadId: null, action: "skipped" },
          { index: 99, dedupeKey: "uid:bogus", leadId: "crm-99", action: "created" },
        ],
      }),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.syncedIndices, [0, 2]);
    assert.equal(result.items[0].crmLeadId, "crm-0");
    assert.equal(result.items[1].skipped, true);
    assert.equal(result.items[2].crmLeadId, "crm-2");
  });

  test("does not mark leads as synced when server items are empty or omit a lead", async () => {
    const result = await uploadXhsLeadsToCrm({
      report: report([
        lead("u0", { tier: "high" }),
        lead("u1", { tier: "medium" }),
      ]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ batchId: "empty-items", created: 0, updated: 0, skipped: 0, items: [] }),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.syncedIndices, []);
    assert.equal(result.items.every(item => item.skipped === true && item.action === "unconfirmed"), true);
  });

  test("preserves confirmed syncedIndices from earlier batches when a later batch fails", async () => {
    const count = MAX_CRM_IMPORT_BATCH + 1;
    const leads = Array.from({ length: count }, (_, index) => lead(`u${index}`, { tier: "high", intentScore: 80 }));
    let calls = 0;
    const result = await uploadXhsLeadsToCrm({
      report: report(leads),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(init.body);
        if (calls === 1) {
          return jsonResponse({
            batchId: "batch-ok",
            created: body.leads.length,
            updated: 0,
            skipped: 0,
            items: body.leads.map((item, idx) => ({ index: idx, dedupeKey: `uid:${item.userId}`, leadId: `crm-${idx}`, action: "created" })),
          });
        }
        return jsonResponse({ message: "网关超时" }, 502);
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "http_error");
    assert.equal(result.syncedIndices.length, MAX_CRM_IMPORT_BATCH);
    assert.equal(result.items[0].crmLeadId, "crm-0");
  });

  test("rejects HTTP 200 HTML/non-JSON responses and { ok: false } envelopes", async () => {
    const html = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => new Response("<!doctype html><html><body>SSO Login</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    });
    assert.equal(html.ok, false);
    assert.equal(html.code, "http_error");
    assert.match(html.message, /非 JSON/);

    const failedEnvelope = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ ok: false, error: "INVALID_IMPORT", message: "批次拒绝" }, 200),
    });
    assert.equal(failedEnvelope.ok, false);
    assert.equal(failedEnvelope.code, "http_error");
    assert.equal(failedEnvelope.message, "批次拒绝");

    const okEnvelope = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        ok: true,
        data: {
          batchId: "b-real",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ index: 0, dedupeKey: "uid:u1", leadId: "crm-real-1", action: "created" }],
        },
      }, 200),
    });
    assert.equal(okEnvelope.ok, true);
    assert.equal(okEnvelope.batchId, "b-real");
    assert.deepEqual(okEnvelope.syncedIndices, [0]);
    assert.equal(okEnvelope.items[0].crmLeadId, "crm-real-1");
  });

  test("returns aborted when aborted during response body read", async () => {
    const controller = new AbortController();
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      signal: controller.signal,
      requestPermission: () => true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          controller.abort();
          throw new DOMException("Aborted", "AbortError");
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "aborted");
  });

  test("stops before the request when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let fetched = false;
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      signal: controller.signal,
      requestPermission: () => true,
      fetchImpl: () => { fetched = true; return jsonResponse({}); },
    });
    assert.equal(result.code, "aborted");
    assert.equal(fetched, false);
  });
  test("resolves the CRM identity scope when resolveIdentity is requested", async () => {
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      resolveIdentity: true,
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method });
        if (url.endsWith("/api/identity")) {
          return jsonResponse({ userId: "1000000000000004321", tenantId: "demo-tenant", identify: "1", clientType: "0" });
        }
        return jsonResponse({
          batchId: "b-id",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "c-id", action: "created" }],
        });
      },
    });
    assert.deepEqual(calls, [
      { url: "https://gw.example/node/api/identity", method: "GET" },
      { url: `https://gw.example/node${CRM_IMPORT_PATH}`, method: "POST" },
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.identity, {
      tenantId: "demo-tenant",
      userId: "1000000000000004321",
      identify: "1",
      edition: "0",
    });
  });

  test("keeps the upload successful when the identity probe fails", async () => {
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      resolveIdentity: true,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/identity")) return new Response("nope", { status: 401 });
        return jsonResponse({
          batchId: "b-ok",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "c-ok", action: "created" }],
        });
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.identity, null);
  });

  test("returns X-Request-Id from a successful import", async () => {
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        ok: true,
        requestId: "from-body",
        data: {
          batchId: "b-req",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "c-req", action: "created" }],
        },
      }, 200, { "X-Request-Id": "  req-success  " }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.batchId, "b-req");
    assert.equal(result.requestId, "req-success");
    assert.equal(result.items[0].crmLeadId, "c-req");
  });

  test("falls back to json requestId or request_id, trims, and caps at 64 characters", async () => {
    const fromBody = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "b-body",
        requestId: "  body-id  ",
        created: 1,
        updated: 0,
        skipped: 0,
        items: [{ userId: "u1", crmLeadId: "c-body", action: "created" }],
      }),
    });
    assert.equal(fromBody.ok, true);
    assert.equal(fromBody.requestId, "body-id");

    const fromSnake = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "b-snake",
        request_id: "snake-id",
        created: 1,
        updated: 0,
        skipped: 0,
        items: [{ userId: "u1", crmLeadId: "c-snake", action: "created" }],
      }, 200, { "X-Request-Id": "   " }),
    });
    assert.equal(fromSnake.requestId, "snake-id");

    const longId = "r".repeat(80);
    const capped = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "b-long",
        created: 1,
        updated: 0,
        skipped: 0,
        items: [{ userId: "u1", crmLeadId: "c-long", action: "created" }],
      }, 200, { "X-Request-Id": longId }),
    });
    assert.equal(capped.requestId, "r".repeat(64));
    assert.equal(capped.requestId.length, 64);
  });

  test("appends X-Request-Id to 401, 500, 503, and non-JSON failure messages", async () => {
    const auth = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => new Response("<html>请登录公司网关</html>", {
        status: 401,
        headers: { "Content-Type": "text/html", "X-Request-Id": "req-401" },
      }),
    });
    assert.equal(auth.ok, false);
    assert.equal(auth.code, "auth_required");
    assert.equal(auth.status, 401);
    assert.equal(auth.requestId, "req-401");
    assert.equal(auth.message, "请先登录 ai-agent-node，再上传到 CRM。（请求号 req-401）");

    const server = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ message: "服务器内部错误" }, 500, { "X-Request-Id": "req-500" }),
    });
    assert.equal(server.code, "http_error");
    assert.equal(server.status, 500);
    assert.equal(server.requestId, "req-500");
    assert.equal(server.message, "服务器内部错误（请求号 req-500）");

    const cloud = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ code: "CLOUD_ONLY", message: "本地版不提供 CRM" }, 503, { "X-Request-Id": "req-cloud" }),
    });
    assert.equal(cloud.code, "cloud_only");
    assert.equal(cloud.requestId, "req-cloud");
    assert.equal(cloud.message, "本地版不提供 CRM（请求号 req-cloud）");

    const busy = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ message: "网关繁忙" }, 503, { "X-Request-Id": "req-503" }),
    });
    assert.equal(busy.code, "http_error");
    assert.equal(busy.status, 503);
    assert.equal(busy.requestId, "req-503");
    assert.equal(busy.message, "网关繁忙（请求号 req-503）");

    const html = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => new Response("<!doctype html><html><body>SSO Login</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html", "X-Request-Id": "req-html" },
      }),
    });
    assert.equal(html.code, "http_error");
    assert.equal(html.requestId, "req-html");
    assert.equal(html.message, "CRM 返回了非 JSON 响应，请检查网关地址或登录状态。（请求号 req-html）");

    const envelope = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ ok: false, message: "批次拒绝 env-dup" }, 200, { "X-Request-Id": "env-dup" }),
    });
    assert.equal(envelope.code, "http_error");
    assert.equal(envelope.requestId, "env-dup");
    assert.equal(envelope.message, "批次拒绝 env-dup");
  });

  test("omits requestId and keeps failure messages unchanged when X-Request-Id is absent", async () => {
    const auth = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => new Response("<html>请登录公司网关</html>", {
        status: 401,
        headers: { "Content-Type": "text/html" },
      }),
    });
    assert.equal(auth.code, "auth_required");
    assert.equal(auth.message, "请先登录 ai-agent-node，再上传到 CRM。");
    assert.equal(Object.hasOwn(auth, "requestId"), false);

    const rejected = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ message: "线索字段不完整" }, 400),
    });
    assert.equal(rejected.code, "http_error");
    assert.equal(rejected.status, 400);
    assert.equal(rejected.message, "线索字段不完整");
    assert.equal(Object.hasOwn(rejected, "requestId"), false);

    const cloud = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ code: "CLOUD_ONLY", message: "本地版不提供 CRM" }, 503),
    });
    assert.equal(cloud.code, "cloud_only");
    assert.equal(cloud.message, "本地版不提供 CRM");
    assert.equal(Object.hasOwn(cloud, "requestId"), false);

    const html = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => new Response("<!doctype html><html><body>SSO Login</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    });
    assert.equal(html.message, "CRM 返回了非 JSON 响应，请检查网关地址或登录状态。");
    assert.equal(Object.hasOwn(html, "requestId"), false);

    const ok = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "plain",
        created: 1,
        updated: 0,
        skipped: 0,
        items: [{ userId: "u1", crmLeadId: "c-plain", action: "created" }],
      }),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.batchId, "plain");
    assert.equal(Object.hasOwn(ok, "requestId"), false);
  });

  test("keeps the failing batch request id on a multi-batch partial failure", async () => {
    const count = MAX_CRM_IMPORT_BATCH + 1;
    const leads = Array.from({ length: count }, (_, index) => lead(`u${index}`, { tier: "high", intentScore: 80 }));

    let failingCalls = 0;
    const failing = await uploadXhsLeadsToCrm({
      report: report(leads),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        failingCalls += 1;
        const body = JSON.parse(init.body);
        if (failingCalls === 1) {
          return jsonResponse({
            batchId: "batch-ok",
            created: body.leads.length,
            updated: 0,
            skipped: 0,
            items: body.leads.map((item, idx) => ({ index: idx, dedupeKey: `uid:${item.userId}`, leadId: `crm-${idx}`, action: "created" })),
          }, 200, { "X-Request-Id": "req-earlier" });
        }
        return jsonResponse({ message: "网关超时" }, 502, { "X-Request-Id": "req-fail" });
      },
    });
    assert.equal(failing.ok, false);
    assert.equal(failing.code, "http_error");
    assert.equal(failing.requestId, "req-fail");
    assert.equal(failing.message, "网关超时（请求号 req-fail）");
    assert.equal(failing.batchId, "batch-ok");
    assert.equal(failing.syncedIndices.length, MAX_CRM_IMPORT_BATCH);
    assert.equal(failing.items[0].crmLeadId, "crm-0");

    let preservedCalls = 0;
    const preserved = await uploadXhsLeadsToCrm({
      report: report(leads),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        preservedCalls += 1;
        const body = JSON.parse(init.body);
        if (preservedCalls === 1) {
          return jsonResponse({
            batchId: "batch-ok",
            created: body.leads.length,
            updated: 0,
            skipped: 0,
            items: body.leads.map((item, idx) => ({ index: idx, userId: item.userId, crmLeadId: `crm-${idx}`, action: "created" })),
          }, 200, { "X-Request-Id": "req-earlier" });
        }
        return jsonResponse({ message: "网关超时" }, 502);
      },
    });
    assert.equal(preserved.ok, false);
    assert.equal(Object.hasOwn(preserved, "requestId"), false);
    assert.equal(preserved.batchId, "batch-ok");
    assert.equal(preserved.message, "网关超时");
    assert.equal(preserved.syncedIndices.length, MAX_CRM_IMPORT_BATCH);

    let joinedCalls = 0;
    const joined = await uploadXhsLeadsToCrm({
      report: report(leads),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        joinedCalls += 1;
        const body = JSON.parse(init.body);
        return jsonResponse({
          batchId: joinedCalls === 1 ? "batch-a" : "batch-b",
          created: body.leads.length,
          updated: 0,
          skipped: 0,
          items: body.leads.map(item => ({ userId: item.userId, crmLeadId: `crm-${item.userId}`, action: "created" })),
        }, 200, { "X-Request-Id": joinedCalls === 1 ? "req-a" : "req-b" });
      },
    });
    assert.equal(joined.ok, true);
    assert.equal(joined.batchId, "batch-a,batch-b");
    assert.equal(joined.requestId, "req-a,req-b");

    let duplicateCalls = 0;
    const duplicate = await uploadXhsLeadsToCrm({
      report: report(leads),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        duplicateCalls += 1;
        const body = JSON.parse(init.body);
        return jsonResponse({
          batchId: duplicateCalls === 1 ? "batch-a" : "batch-b",
          created: body.leads.length,
          updated: 0,
          skipped: 0,
          items: body.leads.map(item => ({ userId: item.userId, crmLeadId: `crm-${item.userId}`, action: "created" })),
        }, 200, { "X-Request-Id": "req-same" });
      },
    });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.requestId, "req-same");
  });

  test("ignores non-string or unsafe requestId values without throwing", async () => {
    const throwingObj = Object.create(null);
    const malformed = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        headers: { get() { throw new Error("header access failed"); } },
        async text() { return "{\"message\":\"服务异常\",\"requestId\":{}}"; },
      }),
    });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, "http_error");
    assert.equal(malformed.status, 500);
    assert.equal(Object.hasOwn(malformed, "requestId"), false);
    assert.equal(malformed.message, "服务异常");

    const unsafe = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        message: "拒绝",
        requestId: "bad id <script>",
        request_id: "also bad\nline",
      }, 400, { "X-Request-Id": "space not allowed" }),
    });
    assert.equal(unsafe.ok, false);
    assert.equal(Object.hasOwn(unsafe, "requestId"), false);
    assert.equal(unsafe.message, "拒绝");
    assert.equal(typeof throwingObj, "object");
  });

  test("does not fetch the identity by default", async () => {
    const urls = [];
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async (url) => {
        urls.push(url);
        return jsonResponse({
          batchId: "b-default",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "c-default", action: "created" }],
        });
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(urls, [`https://gw.example/node${CRM_IMPORT_PATH}`]);
    assert.equal(result.identity, null);
  });

  test("maps nested data.code -702 to auth_required and preserves requestId", async () => {
    const wrapped = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse(
        { code: 0, data: { code: -702, message: "登录失效" } },
        200,
        { "X-Request-Id": "req-nested-702" },
      ),
    });
    assert.equal(wrapped.ok, false);
    assert.equal(wrapped.code, "auth_required");
    assert.equal(wrapped.status, 200);
    assert.equal(wrapped.requestId, "req-nested-702");
    assert.equal(wrapped.crmUrl, "https://gw.example/node/ai-agent-web/crm");
    assert.match(wrapped.message, /登录已失效/);
    assert.match(wrapped.message, /req-nested-702/);
    assert.equal(wrapped.syncedIndices?.length || 0, 0);

    const bare = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ data: { code: -702 } }, 200),
    });
    assert.equal(bare.ok, false);
    assert.equal(bare.code, "auth_required");
    assert.equal(bare.status, 200);
    assert.match(bare.message, /登录已失效/);
    assert.equal(Object.hasOwn(bare, "requestId"), false);
    assert.equal(bare.syncedIndices?.length || 0, 0);

    const bodyId = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ data: { code: -702 }, requestId: "body-nested-702" }, 200),
    });
    assert.equal(bodyId.ok, false);
    assert.equal(bodyId.code, "auth_required");
    assert.equal(bodyId.requestId, "body-nested-702");
    assert.match(bodyId.message, /登录已失效/);
    assert.match(bodyId.message, /body-nested-702/);
    assert.equal(bodyId.syncedIndices?.length || 0, 0);
  });

  test("rejects HTTP 200 error envelopes as server_error while keeping { ok: false } as http_error", async () => {
    const serverErrorCases = [
      {
        label: "top-level negative code",
        body: { code: -500, message: "数据库异常" },
        headers: { "X-Request-Id": "req-neg-500" },
        expectedMessage: "数据库异常",
        expectedRequestId: "req-neg-500",
      },
      {
        label: "nested negative code",
        body: { data: { code: -500, message: "内部错误" } },
        expectedMessage: "内部错误",
      },
      {
        label: "top-level success: false",
        body: { success: false, message: "批次被拒绝" },
        expectedMessage: "批次被拒绝",
      },
      {
        label: "nested success: false",
        body: { data: { success: false, message: "子层拒绝" } },
        expectedMessage: "子层拒绝",
      },
      {
        label: "nested ok: false",
        body: { data: { ok: false, message: "嵌套失败" } },
        expectedMessage: "嵌套失败",
      },
      {
        label: "top-level error field",
        body: { error: "upstream_failed" },
        expectedMessage: "upstream_failed",
      },
    ];

    for (const tc of serverErrorCases) {
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "https://gw.example/node",
        requestPermission: () => true,
        fetchImpl: async () => jsonResponse(tc.body, 200, tc.headers),
      });
      assert.equal(result.ok, false, tc.label);
      assert.equal(result.code, "server_error", tc.label);
      assert.equal(result.status, 200, tc.label);
      assert.equal(result.message.includes(tc.expectedMessage), true, `${tc.label}: ${result.message}`);
      assert.equal(result.syncedIndices?.length || 0, 0, tc.label);
      if (tc.expectedRequestId) {
        assert.equal(result.requestId, tc.expectedRequestId, tc.label);
        assert.equal(result.message.includes(tc.expectedRequestId), true, tc.label);
      }
    }

    const okFalse = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ ok: false, message: "显式拒绝" }, 200),
    });
    assert.equal(okFalse.ok, false);
    assert.equal(okFalse.code, "http_error");
    assert.equal(okFalse.message, "显式拒绝");
    assert.equal(okFalse.syncedIndices?.length || 0, 0);
  });

  test("rejects HTTP 200 envelopes with nested data.error as server_error even when ok: true and items are present", async () => {
    const nestedErrorCases = [
      {
        label: "nested string data.error",
        body: { data: { error: "quota_exceeded" } },
        expectedMessage: "quota_exceeded",
      },
      {
        label: "nested object data.error.message",
        body: { data: { error: { message: "bad_crm_batch" } } },
        expectedMessage: "bad_crm_batch",
      },
      {
        label: "ok: true with nested string data.error and fake items",
        body: {
          ok: true,
          data: {
            error: "quota_exceeded",
            created: 1,
            items: [{ index: 0, userId: "u1", crmLeadId: "crm-fake", action: "created" }],
          },
        },
        headers: { "X-Request-Id": "req-nested-data-error" },
        expectedMessage: "quota_exceeded",
        expectedRequestId: "req-nested-data-error",
      },
      {
        label: "ok: true with nested object data.error.message and fake items",
        body: {
          ok: true,
          data: {
            error: { message: "bad_crm_batch" },
            created: 1,
            items: [{ index: 0, userId: "u1", crmLeadId: "crm-fake", action: "created" }],
          },
        },
        expectedMessage: "bad_crm_batch",
      },
    ];

    for (const tc of nestedErrorCases) {
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "https://gw.example/node",
        requestPermission: () => true,
        fetchImpl: async () => jsonResponse(tc.body, 200, tc.headers),
      });
      assert.equal(result.ok, false, tc.label);
      assert.equal(result.code, "server_error", tc.label);
      assert.equal(result.status, 200, tc.label);
      assert.equal(result.message.includes(tc.expectedMessage), true, `${tc.label}: ${result.message}`);
      assert.equal(result.syncedIndices?.length || 0, 0, tc.label);
      if (tc.expectedRequestId) {
        assert.equal(result.requestId, tc.expectedRequestId, tc.label);
        assert.equal(result.message.includes(tc.expectedRequestId), true, tc.label);
      } else {
        assert.equal(Object.hasOwn(result, "requestId"), false, tc.label);
      }
    }
  });

  test("classifies HTTP 200 { ok: false } business error envelopes as server_error while keeping plain rejections as http_error", async () => {
    const cases = [
      {
        label: "ok: false with nested string data.error",
        body: { ok: false, data: { error: "quota_exceeded" } },
        expectedCode: "server_error",
        expectedMessage: "quota_exceeded",
      },
      {
        label: "ok: false with nested object data.error.message",
        body: { ok: false, data: { error: { message: "crm_daily_cap" } } },
        expectedCode: "server_error",
        expectedMessage: "crm_daily_cap",
      },
      {
        label: "plain ok: false with message",
        body: { ok: false, message: "拒绝导入" },
        expectedCode: "http_error",
        expectedMessage: "拒绝导入",
      },
      {
        label: "ok: false with top-level error and no message",
        body: { ok: false, error: "quota_exceeded" },
        expectedCode: "server_error",
        expectedMessage: "quota_exceeded",
      },
      {
        label: "ok: false with top-level error and blank message",
        body: { ok: false, error: "quota_exceeded", message: "   " },
        expectedCode: "server_error",
        expectedMessage: "quota_exceeded",
      },
      {
        label: "ok: false with top-level error and explicit message",
        body: { ok: false, error: "INVALID_IMPORT", message: "拒绝导入" },
        expectedCode: "http_error",
        expectedMessage: "拒绝导入",
      },
    ];

    for (const tc of cases) {
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "https://gw.example/node",
        requestPermission: () => true,
        fetchImpl: async () => jsonResponse(tc.body, 200),
      });
      assert.equal(result.ok, false, tc.label);
      assert.equal(result.code, tc.expectedCode, tc.label);
      assert.equal(result.status, 200, tc.label);
      assert.equal(result.message, tc.expectedMessage, tc.label);
      assert.equal(result.syncedIndices?.length || 0, 0, tc.label);
    }
  });

  test("prefers nested CRM business failure message over generic top-level envelope message", async () => {
    const cases = [
      {
        label: "ok: true generic 'ok' outer message with nested string data.error",
        body: { ok: true, message: "ok", data: { error: "quota_exceeded" } },
        outerMessage: "ok",
        expectedMessage: "quota_exceeded",
        expectedExactMessage: "quota_exceeded",
      },
      {
        label: "generic outer message with nested object data.error.message",
        body: { message: "request failed", data: { error: { message: "crm_daily_cap" } } },
        outerMessage: "request failed",
        expectedMessage: "crm_daily_cap",
        expectedExactMessage: "crm_daily_cap",
      },
      {
        label: "generic outer message with nested success: false message",
        body: { ok: true, message: "ok", data: { success: false, message: "nested_batch_rejected" } },
        outerMessage: "ok",
        expectedMessage: "nested_batch_rejected",
        expectedExactMessage: "nested_batch_rejected",
      },
      {
        label: "generic outer message with nested negative code and X-Request-Id",
        body: { ok: true, message: "ok", data: { code: -500, message: "nested_db_error" } },
        headers: { "X-Request-Id": "req-nested-msg" },
        outerMessage: "ok",
        expectedMessage: "nested_db_error",
        expectedExactMessage: "nested_db_error（请求号 req-nested-msg）",
        expectedRequestId: "req-nested-msg",
      },
    ];

    for (const tc of cases) {
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "https://gw.example/node",
        requestPermission: () => true,
        fetchImpl: async () => jsonResponse(tc.body, 200, tc.headers),
      });
      assert.equal(result.ok, false, tc.label);
      assert.equal(result.code, "server_error", tc.label);
      assert.equal(result.status, 200, tc.label);
      assert.equal(result.message.includes(tc.expectedMessage), true, `${tc.label}: ${result.message}`);
      assert.equal(result.message, tc.expectedExactMessage, tc.label);
      assert.notEqual(result.message, tc.outerMessage, tc.label);
      assert.equal(result.message.includes(tc.outerMessage), false, `${tc.label}: ${result.message}`);
      assert.equal(result.syncedIndices?.length || 0, 0, tc.label);
      if (tc.expectedRequestId) {
        assert.equal(result.requestId, tc.expectedRequestId, tc.label);
        assert.equal(result.message.includes(tc.expectedRequestId), true, tc.label);
      } else {
        assert.equal(Object.hasOwn(result, "requestId"), false, tc.label);
      }
    }
  });

  test("falls back to top-level envelope message when nested CRM business failure message is blank", async () => {
    const outerFallback = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse(
        { ok: true, message: "outer_fallback_msg", data: { ok: false, message: "   " } },
        200,
      ),
    });
    assert.equal(outerFallback.ok, false);
    assert.equal(outerFallback.code, "server_error");
    assert.equal(outerFallback.status, 200);
    assert.equal(outerFallback.message, "outer_fallback_msg");
    assert.equal(outerFallback.syncedIndices?.length || 0, 0);

    const defaultFallback = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse(
        { ok: true, message: "   ", data: { ok: false, message: "   " } },
        200,
      ),
    });
    assert.equal(defaultFallback.ok, false);
    assert.equal(defaultFallback.code, "server_error");
    assert.equal(defaultFallback.status, 200);
    assert.equal(defaultFallback.message, "CRM 上传失败。");
    assert.equal(defaultFallback.syncedIndices?.length || 0, 0);

    // Non-2xx HTTP error responses also prefer nested CRM business failure messages over generic outer text.
    const conflictNested = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://gw.example/node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse(
        { ok: false, message: "request conflict", data: { error: { message: "quota_exceeded_409" } } },
        409,
      ),
    });
    assert.equal(conflictNested.ok, false);
    assert.equal(conflictNested.code, "http_error");
    assert.equal(conflictNested.status, 409);
    assert.equal(conflictNested.message, "quota_exceeded_409");
  });

  test("returns timeout when CRM import exceeds timeoutMs and aborted when caller signal fires first", async () => {
    let observedSignal = null;
    const timedOut = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 20,
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        observedSignal = init.signal;
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
          if (init.signal.aborted) onAbort();
          else init.signal.addEventListener("abort", onAbort, { once: true });
        });
      },
    });
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, true);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, "timeout");
    assert.match(timedOut.message, /超时/);
    assert.equal(timedOut.baseUrl, "http://127.0.0.1:8811");
    assert.equal(timedOut.crmUrl, "http://127.0.0.1:8811/ai-agent-web/crm");

    const controller = new AbortController();
    let started;
    const inFlight = new Promise(resolve => { started = resolve; });
    const abortPromise = uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 500,
      signal: controller.signal,
      requestPermission: () => true,
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        const onAbort = () => reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
        init.signal.addEventListener("abort", onAbort, { once: true });
        started();
      }),
    });
    await inFlight;
    controller.abort(new DOMException("Cancelled by user", "AbortError"));
    const abortedResult = await abortPromise;
    assert.equal(abortedResult.ok, false);
    assert.equal(abortedResult.code, "aborted");
  });

  test("returns timeout on TimeoutError rejection, body-read timeout, and fallback timer path", async () => {
    const directTimeoutError = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => { throw new DOMException("The operation timed out", "TimeoutError"); },
    });
    assert.equal(directTimeoutError.ok, false);
    assert.equal(directTimeoutError.code, "timeout");
    assert.match(directTimeoutError.message, /超时/);

    const bodyTimeout = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 20,
      requestPermission: () => true,
      fetchImpl: async (_url, init) => ({
        ok: true,
        status: 200,
        text() {
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
            if (init.signal.aborted) onAbort();
            else init.signal.addEventListener("abort", onAbort, { once: true });
          });
        },
      }),
    });
    assert.equal(bodyTimeout.ok, false);
    assert.equal(bodyTimeout.code, "timeout");
    assert.match(bodyTimeout.message, /超时/);

    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
    Object.defineProperty(AbortSignal, "timeout", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const fallbackTimeout = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "http://127.0.0.1:8811",
        timeoutMs: 20,
        requestPermission: () => true,
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
          const onAbort = () => reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
          if (init.signal.aborted) onAbort();
          else init.signal.addEventListener("abort", onAbort, { once: true });
        }),
      });
      assert.equal(fallbackTimeout.ok, false);
      assert.equal(fallbackTimeout.code, "timeout");
      assert.match(fallbackTimeout.message, /超时/);

      const fallbackController = new AbortController();
      let started;
      const inFlight = new Promise(resolve => { started = resolve; });
      const fallbackAbortPromise = uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "http://127.0.0.1:8811",
        timeoutMs: 500,
        signal: fallbackController.signal,
        requestPermission: () => true,
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason || new DOMException("Aborted", "AbortError")), { once: true });
          started();
        }),
      });
      await inFlight;
      fallbackController.abort();
      const fallbackAborted = await fallbackAbortPromise;
      assert.equal(fallbackAborted.ok, false);
      assert.equal(fallbackAborted.code, "aborted");
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, "timeout", descriptor);
    }
  });

  test("times out stalled response bodies even when .text() or .json() ignores init.signal and leaves zero pending timers", async (t) => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set();
    let scheduledCount = 0;
    let clearedCount = 0;
    t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
      scheduledCount += 1;
      const id = realSetTimeout(fn, delay, ...args);
      activeTimers.add(id);
      return id;
    });
    t.mock.method(globalThis, "clearTimeout", (id) => {
      if (activeTimers.delete(id)) clearedCount += 1;
      return realClearTimeout(id);
    });
    t.after(() => {
      for (const id of activeTimers) realClearTimeout(id);
      activeTimers.clear();
    });

    const stalledText = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 20,
      requestPermission: () => true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: () => new Promise(() => {}),
      }),
    });
    assert.equal(stalledText.ok, false);
    assert.equal(stalledText.code, "timeout");
    assert.match(stalledText.message, /超时/);
    assert.ok(scheduledCount >= 1);
    assert.ok(clearedCount >= scheduledCount);
    assert.equal(activeTimers.size, 0);

    const beforeJsonScheduled = scheduledCount;
    const stalledJson = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 20,
      requestPermission: () => true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }),
    });
    assert.equal(stalledJson.ok, false);
    assert.equal(stalledJson.code, "timeout");
    assert.match(stalledJson.message, /超时/);
    assert.ok(scheduledCount > beforeJsonScheduled);
    assert.ok(clearedCount >= scheduledCount);
    assert.equal(activeTimers.size, 0);
  });

  test("aborts a stalled response body immediately when external AbortController fires and leaves zero pending timers", async (t) => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set();
    let scheduledCount = 0;
    let clearedCount = 0;
    t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
      scheduledCount += 1;
      const id = realSetTimeout(fn, delay, ...args);
      activeTimers.add(id);
      return id;
    });
    t.mock.method(globalThis, "clearTimeout", (id) => {
      if (activeTimers.delete(id)) clearedCount += 1;
      return realClearTimeout(id);
    });
    t.after(() => {
      for (const id of activeTimers) realClearTimeout(id);
      activeTimers.clear();
    });

    const controller = new AbortController();
    let started;
    const bodyReading = new Promise(resolve => { started = resolve; });
    const uploadPromise = uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 5_000,
      signal: controller.signal,
      requestPermission: () => true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text() {
          started();
          return new Promise(() => {});
        },
      }),
    });
    await bodyReading;
    controller.abort(new DOMException("Cancelled by caller", "AbortError"));
    const result = await uploadPromise;
    assert.equal(result.ok, false);
    assert.equal(result.code, "aborted");
    assert.ok(scheduledCount >= 1);
    assert.ok(clearedCount >= scheduledCount);
    assert.equal(activeTimers.size, 0);
  });

  test("clears deadline timers on successful CRM import leaving zero pending timers", async (t) => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set();
    let scheduledCount = 0;
    let clearedCount = 0;
    t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
      scheduledCount += 1;
      const id = realSetTimeout(fn, delay, ...args);
      activeTimers.add(id);
      return id;
    });
    t.mock.method(globalThis, "clearTimeout", (id) => {
      if (activeTimers.delete(id)) clearedCount += 1;
      return realClearTimeout(id);
    });
    t.after(() => {
      for (const id of activeTimers) realClearTimeout(id);
      activeTimers.clear();
    });

    const controller = new AbortController();
    const result = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://127.0.0.1:8811",
      timeoutMs: 30_000,
      signal: controller.signal,
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "b-zero-timers",
        created: 1,
        updated: 0,
        skipped: 0,
        items: [{ index: 0, userId: "u1", crmLeadId: "crm-zero-timers", action: "created" }],
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.batchId, "b-zero-timers");
    assert.deepEqual(result.syncedIndices, [0]);
    assert.ok(scheduledCount >= 1);
    assert.ok(clearedCount >= scheduledCount);
    assert.equal(activeTimers.size, 0);
  });

  test("forwards caller signal to fetchGatewayIdentity and aborts in-flight identity check before CRM import", async () => {
    const scenarios = [
      {
        label: "resolveIdentity: true",
        options: {
          report: report([lead("u1", { tier: "high" })]),
          baseUrl: "https://gw.example/node",
          resolveIdentity: true,
          requestPermission: () => true,
        },
      },
      {
        label: "expectedIdentity bound mode",
        options: {
          report: report([lead("u1", { tier: "high", aiAnalyzed: true, aiQualified: true })]),
          flowReleaseStatus: { enabled: true, baseUrl: "https://gw.example/node", industryCode: "6" },
          expectedIdentity: { tenantId: "org", userId: "42", identify: "1", edition: "0-6" },
          autoUploadTier: "high",
          requireAiQualified: true,
          requestPermission: () => true,
        },
      },
    ];

    for (const scenario of scenarios) {
      const controller = new AbortController();
      const abortReason = new DOMException("Cancelled during identity lookup", "AbortError");
      const calls = [];
      let identitySignal = null;
      let identityAbortFired = false;
      let identityStarted;
      const identityInFlight = new Promise(resolve => { identityStarted = resolve; });

      const uploadPromise = uploadXhsLeadsToCrm({
        ...scenario.options,
        signal: controller.signal,
        fetchImpl: async (url, init) => {
          calls.push(url);
          if (url.endsWith("/api/identity")) {
            identitySignal = init.signal;
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                identityAbortFired = true;
                reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
              };
              init.signal.addEventListener("abort", onAbort, { once: true });
              identityStarted();
            });
          }
          throw new Error(`should not call ${url} after identity abort`);
        },
      });

      await identityInFlight;
      assert.ok(identitySignal instanceof AbortSignal, scenario.label);
      assert.equal(identitySignal.aborted, false, scenario.label);

      controller.abort(abortReason);
      assert.equal(identitySignal.aborted, true, scenario.label);
      assert.equal(identitySignal.reason, abortReason, scenario.label);
      assert.equal(identityAbortFired, true, scenario.label);

      const result = await uploadPromise;
      assert.equal(result.ok, false, scenario.label);
      assert.equal(result.code, "aborted", scenario.label);
      assert.deepEqual(calls, ["https://gw.example/node/api/identity"], scenario.label);
    }

    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
    Object.defineProperty(AbortSignal, "timeout", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const controller = new AbortController();
      let identitySignal = null;
      const calls = [];
      const result = await uploadXhsLeadsToCrm({
        report: report([lead("u1", { tier: "high" })]),
        baseUrl: "https://gw.example/node",
        resolveIdentity: true,
        signal: controller.signal,
        requestPermission: () => true,
        fetchImpl: async (url, init) => {
          calls.push(url);
          if (url.endsWith("/api/identity")) {
            identitySignal = init.signal;
            controller.abort();
            throw new DOMException("Aborted", "AbortError");
          }
          throw new Error("should not call CRM import");
        },
      });
      assert.equal(identitySignal, controller.signal);
      assert.equal(result.ok, false);
      assert.equal(result.code, "aborted");
      assert.deepEqual(calls, ["https://gw.example/node/api/identity"]);
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, "timeout", descriptor);
    }
  });
});

describe("parseCategoryTags", () => {
  test("splits nested lists and every supported separator, then strips hashes and collapses whitespace", () => {
    assert.deepEqual(
      parseCategoryTags(["  #护肤#  ", ["护肤", 12, "敏感肌、防晒"], " #A# ，B、\nC;\r\nD；E  ", { skip: true }, null, Number.NaN, Infinity, true]),
      ["护肤", "12", "敏感肌", "防晒", "A", "B", "C", "D", "E"],
    );
    assert.deepEqual(parseCategoryTags("  夏日   防晒  "), ["夏日 防晒"]);
    assert.deepEqual(parseCategoryTags("C#锐"), ["C#锐"]);
    assert.deepEqual(parseCategoryTags(["#", "###", "   ", "", ",，、"]), []);
    assert.deepEqual(parseCategoryTags(null), []);
    assert.deepEqual(parseCategoryTags(undefined), []);
  });

  test("keeps the first spelling, clips each tag, and stops at 20 unique tags", () => {
    const clipped = "晒".repeat(MAX_CRM_TAG_LENGTH + 8);
    const parsed = parseCategoryTags([`###${clipped}###`, "foo", "FOO", "Foo"]);
    assert.equal(parsed[0], "晒".repeat(MAX_CRM_TAG_LENGTH));
    assert.equal(parsed[0].length, MAX_CRM_TAG_LENGTH);
    assert.deepEqual(parsed.slice(1), ["foo"]);

    const source = ["A", "a", ...Array.from({ length: 19 }, (_, index) => `N${index}`), "overflow"];
    const capped = parseCategoryTags(source);
    assert.equal(capped.length, MAX_CRM_TAGS);
    assert.equal(capped[0], "A");
    assert.equal(capped.at(-1), "N18");
    assert.equal(capped.includes("overflow"), false);
  });
});

describe("XHS CRM prefs", () => {
  test("normalizes missing flags to the frozen defaults", () => {
    assert.equal(Object.isFrozen(DEFAULT_XHS_CRM_PREFS), true);
    assert.deepEqual(DEFAULT_XHS_CRM_PREFS, {
      categoryTags: [],
      autoTagKeywords: true,
      autoUploadCrm: true,
    });
    assert.equal(XHS_CRM_PREFS_KEY, "pagelens.xhs.crmPrefs.v1");
    assert.deepEqual(normalizeXhsCrmPrefs(undefined), {
      categoryTags: [],
      autoTagKeywords: true,
      autoUploadCrm: true,
    });
    assert.deepEqual(normalizeXhsCrmPrefs({
      categoryTags: " #防晒 , 敏感肌 ",
      autoTagKeywords: false,
      autoUploadCrm: false,
    }), {
      categoryTags: ["防晒", "敏感肌"],
      autoTagKeywords: false,
      autoUploadCrm: false,
    });
    assert.equal(normalizeXhsCrmPrefs({ autoUploadCrm: "true", autoTagKeywords: 0 }).autoUploadCrm, true);
    assert.equal(normalizeXhsCrmPrefs({ autoUploadCrm: true, autoTagKeywords: 0 }).autoUploadCrm, true);
    assert.equal(normalizeXhsCrmPrefs({ autoUploadCrm: true, autoTagKeywords: 0 }).autoTagKeywords, true);
    const copy = normalizeXhsCrmPrefs(DEFAULT_XHS_CRM_PREFS);
    copy.categoryTags.push("污染");
    assert.deepEqual([...DEFAULT_XHS_CRM_PREFS.categoryTags], []);
  });

  test("round-trips through a Chrome storage area, a Map, and a key-value adapter", async () => {
    const area = chromeArea();
    const saved = await saveXhsCrmPrefs({
      categoryTags: [" #护肤 ", "护肤", `${"甲".repeat(80)}`],
      autoTagKeywords: false,
      autoUploadCrm: true,
    }, area);
    const expected = {
      categoryTags: ["护肤", "甲".repeat(MAX_CRM_TAG_LENGTH)],
      autoTagKeywords: false,
      autoUploadCrm: true,
    };
    assert.deepEqual(saved, expected);
    assert.deepEqual(area.calls[0], { [XHS_CRM_PREFS_KEY]: expected });
    assert.deepEqual(await loadXhsCrmPrefs({ local: area }), expected);

    const map = new Map();
    assert.deepEqual(await saveXhsCrmPrefs({ categoryTags: "A，a", autoUploadCrm: false }, map), {
      categoryTags: ["A"],
      autoTagKeywords: true,
      autoUploadCrm: false,
    });
    assert.deepEqual(await loadXhsCrmPrefs(map), {
      categoryTags: ["A"],
      autoTagKeywords: true,
      autoUploadCrm: false,
    });

    const bag = new Map();
    const adapter = {
      async get(key) { return bag.get(key); },
      async set(key, value) { bag.set(key, value); },
    };
    await saveXhsCrmPrefs({ categoryTags: ["企业"], autoTagKeywords: false, autoUploadCrm: true }, adapter);
    assert.deepEqual(await loadXhsCrmPrefs(adapter), {
      categoryTags: ["企业"],
      autoTagKeywords: false,
      autoUploadCrm: true,
    });
  });

  test("falls back when prefs are missing, corrupt, or the store fails", async () => {
    const defaults = { categoryTags: [], autoTagKeywords: true, autoUploadCrm: true };
    assert.deepEqual(await loadXhsCrmPrefs(null), defaults);
    assert.deepEqual(await saveXhsCrmPrefs({ categoryTags: ["不会写入"], autoUploadCrm: false }, null), defaults);

    const area = chromeArea({
      [XHS_CRM_PREFS_KEY]: "oops",
    });
    assert.deepEqual(await loadXhsCrmPrefs(area), defaults);
    area.bag[XHS_CRM_PREFS_KEY] = ["not-an-object"];
    assert.deepEqual(await loadXhsCrmPrefs(area), defaults);
    delete area.bag[XHS_CRM_PREFS_KEY];
    assert.deepEqual(await loadXhsCrmPrefs(area), defaults);

    const broken = {
      async get() { throw new Error("boom"); },
      async set() { throw new Error("boom"); },
    };
    assert.deepEqual(await loadXhsCrmPrefs(broken), defaults);
    assert.deepEqual(await saveXhsCrmPrefs({ autoUploadCrm: false, categoryTags: ["X"] }, broken), defaults);
  });
});

describe("resolveXhsBatchTags / resolveXhsLeadTags", () => {
  const source = report([], {
    categoryTags: ["报告分类", "防晒"],
    keywords: ["防晒", "敏感肌"],
  });

  test("manual category tags come first and searched keywords are appended once", () => {
    assert.deepEqual(resolveXhsBatchTags({
      report: source,
      categoryTags: [" 手动 ", "防晒", "手动"],
    }), ["手动", "防晒", "敏感肌"]);
    assert.deepEqual(resolveXhsBatchTags({ report: source }), ["报告分类", "防晒", "敏感肌"]);
    assert.deepEqual(resolveXhsBatchTags({
      report: { ...source, autoTagKeywords: false },
    }), ["报告分类", "防晒"]);
    assert.deepEqual(resolveXhsBatchTags({
      report: { ...source, autoTagKeywords: false },
      autoTagKeywords: true,
    }), ["报告分类", "防晒", "敏感肌"]);
    assert.deepEqual(resolveXhsBatchTags({
      report: source,
      categoryTags: [],
      autoTagKeywords: false,
    }), []);
  });

  test("lead tags add explicit labels, the search keyword, and the matched topic", () => {
    const item = lead("u1", {
      tags: ["评论意向", "手动"],
      searchKeyword: "敏感肌",
      matchedTopic: " #夏日防晒# ",
    });
    assert.deepEqual(resolveXhsLeadTags({
      report: source,
      lead: item,
      categoryTags: ["手动", "防晒"],
    }), ["手动", "防晒", "敏感肌", "评论意向", "夏日防晒"]);
    assert.deepEqual(resolveXhsLeadTags({
      report: source,
      lead: item,
      categoryTags: ["手动"],
      autoTagKeywords: false,
    }), ["手动", "评论意向"]);
    assert.deepEqual(resolveXhsLeadTags({
      report: { ...source, autoTagKeywords: false },
      lead: item,
    }), ["报告分类", "防晒", "评论意向", "手动"]);
  });

  test("does not let lead-only tags push the batch past 20", () => {
    const categoryTags = Array.from({ length: MAX_CRM_TAGS }, (_, index) => `批${index}`);
    const item = lead("u1", { tags: ["线索"], searchKeyword: "词", matchedTopic: "题" });
    assert.deepEqual(resolveXhsLeadTags({
      report: source,
      lead: item,
      categoryTags,
      autoTagKeywords: true,
    }), categoryTags);
  });
});

describe("ensureCrmHostPermission", () => {
  test("rejects an empty or invalid base URL before asking for permission", async () => {
    let asked = false;
    const deny = () => { asked = true; return true; };
    for (const raw of ["", "   ", "ftp://files.example/crm", "not a url"]) {
      assert.deepEqual(await ensureCrmHostPermission(raw, deny), { ok: false, pattern: "" });
    }
    assert.equal(asked, false);
  });

  test("normalizes the origin and delegates the host permission check", async () => {
    const calls = [];
    const granted = await ensureCrmHostPermission("http://127.0.0.1:8811/", (pattern, baseUrl) => {
      calls.push({ pattern, baseUrl });
      return { granted: true };
    });
    assert.deepEqual(granted, { ok: true, pattern: "http://127.0.0.1/*" });
    assert.deepEqual(calls, [{ pattern: "http://127.0.0.1/*", baseUrl: "http://127.0.0.1:8811" }]);

    const denied = await ensureCrmHostPermission("https://crm.example/node/", () => false);
    assert.deepEqual(denied, { ok: false, pattern: "https://crm.example/*" });

    const thrown = await ensureCrmHostPermission("https://crm.example/node/", () => {
      throw new Error("prompt failed");
    });
    assert.deepEqual(thrown, { ok: false, pattern: "https://crm.example/*" });
  });
});

describe("classification tags on the CRM import", () => {
  test("puts manual and automatic keyword or topic tags on the batch and each lead", () => {
    const source = report([
      lead("u1", {
        tier: "high",
        intentScore: 91,
        painPoint: "晒黑",
        commentTime: " 昨天 12:30 ",
        tags: ["评论意向", "#手动"],
        searchKeyword: "敏感肌",
        matchedTopic: "夏日防晒",
      }),
      lead("u2", { tier: "medium", intentScore: 60, tags: "到店，防晒" }),
    ], { categoryTags: ["报告分类"] });
    const payload = buildCrmImportPayload({
      report: source,
      leads: source.leads,
      deviceId: " device-7 ",
      categoryTags: [" #手动 ", "防晒"],
      ledger: {
        reachedUsers: {
          u1: { lastStatus: "sent", lastChannel: "comment_reply", lastMode: "live_send", lastAt: 1712345678901 },
        },
      },
    });
    assert.equal(payload.source, "pagelens_xhs");
    assert.equal(payload.deviceId, "device-7");
    assert.equal(payload.marketingGoal, source.marketingGoal);
    assert.deepEqual(payload.keywords, ["防晒", "敏感肌"]);
    assert.equal(payload.marketSummary.overview, "夏天防晒需求集中");
    assert.deepEqual(payload.tags, ["手动", "防晒", "敏感肌"]);
    assert.equal(payload.leads[0].userId, "u1");
    assert.equal(payload.leads[0].painPoint, "晒黑");
    assert.equal(payload.leads[0].commentTime, "昨天 12:30");
    assert.equal(payload.leads[0].outreach, null);
    assert.deepEqual(payload.leads[0].tags, ["手动", "防晒", "敏感肌", "评论意向", "夏日防晒"]);
    assert.deepEqual(payload.leads[1].tags, ["手动", "防晒", "敏感肌", "到店"]);
    assert.equal(payload.leads[1].outreach, null);

    const manualOnly = buildCrmImportPayload({
      report: source,
      leads: source.leads,
      categoryTags: ["手动"],
      autoTagKeywords: false,
    });
    assert.deepEqual(manualOnly.tags, ["手动"]);
    assert.deepEqual(manualOnly.keywords, ["防晒", "敏感肌"]);
    assert.deepEqual(manualOnly.leads[0].tags, ["手动", "评论意向"]);
    assert.deepEqual(manualOnly.leads[1].tags, ["手动", "到店", "防晒"]);
  });

  test("sends tags in the JSON body and returns them on the full receipt", async () => {
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      report: report([
        lead("u1", {
          tier: "high",
          tags: ["评论意向"],
          searchKeyword: "防晒",
          matchedTopic: "夏日防晒",
        }),
      ], { categoryTags: ["报告分类"] }),
      categoryTags: ["#手动"],
      autoTagKeywords: true,
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body));
        return jsonResponse({
          batchId: "tagged",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "crm-tag", action: "created" }],
        });
      },
    });
    assert.deepEqual(calls[0].tags, ["手动", "防晒", "敏感肌"]);
    assert.deepEqual(calls[0].leads[0].tags, ["手动", "防晒", "敏感肌", "评论意向", "夏日防晒"]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.appliedTags, ["手动", "防晒", "敏感肌"]);
  });

  test("omits keyword and topic tags when auto tagging is off, including on a partial receipt", async () => {
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      report: report([
        lead("u1", { tier: "high", tags: ["评论意向"], searchKeyword: "防晒", matchedTopic: "夏日防晒" }),
      ]),
      categoryTags: "手动，护肤",
      autoTagKeywords: false,
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body));
        return jsonResponse({
          batchId: "manual",
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: "u1", crmLeadId: "crm-manual", action: "created" }],
        });
      },
    });
    assert.deepEqual(calls[0].tags, ["手动", "护肤"]);
    assert.deepEqual(calls[0].keywords, ["防晒", "敏感肌"]);
    assert.deepEqual(calls[0].leads[0].tags, ["手动", "护肤", "评论意向"]);
    assert.deepEqual(result.appliedTags, ["手动", "护肤"]);

    const count = MAX_CRM_IMPORT_BATCH + 1;
    const leads = Array.from({ length: count }, (_, index) => lead(`p${index}`, {
      tier: "high",
      tags: index === 0 ? ["首条"] : [],
      searchKeyword: "不应出现",
      matchedTopic: "也不应出现",
    }));
    let attempt = 0;
    const partial = await uploadXhsLeadsToCrm({
      report: report(leads, { keywords: ["热点"] }),
      categoryTags: ["批次"],
      autoTagKeywords: false,
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async (_url, init) => {
        attempt += 1;
        const body = JSON.parse(init.body);
        if (attempt === 1) {
          assert.deepEqual(body.tags, ["批次"]);
          assert.deepEqual(body.leads[0].tags, ["批次", "首条"]);
          return jsonResponse({
            batchId: "partial-tags",
            created: body.leads.length,
            updated: 0,
            skipped: 0,
            items: body.leads.map(item => ({ userId: item.userId, crmLeadId: item.userId, action: "created" })),
          });
        }
        return jsonResponse({ message: "第二批失败" }, 502);
      },
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.code, "http_error");
    assert.deepEqual(partial.appliedTags, ["批次"]);
    assert.equal(partial.syncedIndices.length, MAX_CRM_IMPORT_BATCH);
  });

  test("trims trailing whitespace and hash after truncation and honors manual tag overrides on discovery-stamped reports", async () => {
    const boundarySpace = `${"a".repeat(MAX_CRM_TAG_LENGTH - 1)} trailing`;
    const boundaryHash = `${"b".repeat(MAX_CRM_TAG_LENGTH - 2)}##trailing`;
    assert.deepEqual(parseCategoryTags([boundarySpace, boundaryHash]), [
      "a".repeat(MAX_CRM_TAG_LENGTH - 1),
      "b".repeat(MAX_CRM_TAG_LENGTH - 2),
    ]);

    const discoveryReport = report([
      lead("u1", {
        tier: "high",
        searchKeyword: "防晒",
        matchedTopic: "夏日防晒",
        tags: ["旧活动", "防晒", "夏日防晒", "自定义VIP"],
      }),
    ], {
      keywords: ["防晒"],
      categoryTags: ["旧活动"],
      autoTagKeywords: true,
      appliedTags: ["旧活动", "防晒"],
    });

    const replaced = buildCrmImportPayload({
      report: discoveryReport,
      leads: discoveryReport.leads,
      categoryTags: ["新活动"],
      autoTagKeywords: true,
    });
    assert.deepEqual(replaced.tags, ["新活动", "防晒"]);
    assert.deepEqual(replaced.leads[0].tags, ["新活动", "防晒", "夏日防晒", "自定义VIP"]);

    const manualCleared = buildCrmImportPayload({
      report: discoveryReport,
      leads: discoveryReport.leads,
      categoryTags: [],
      autoTagKeywords: false,
    });
    assert.deepEqual(manualCleared.tags, []);
    assert.deepEqual(manualCleared.leads[0].tags, ["自定义VIP"]);

    const uploaded = await uploadXhsLeadsToCrm({
      report: discoveryReport,
      categoryTags: ["新活动"],
      autoTagKeywords: false,
      baseUrl: "http://127.0.0.1:8811",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({
        batchId: "override-1",
        created: 1,
        updated: 0,
        skipped: 0,
        items: [{ userId: "u1", crmLeadId: "crm-override-1", action: "created" }],
      }),
    });
    assert.equal(uploaded.ok, true);
    assert.deepEqual(uploaded.appliedTags, ["新活动"]);
    assert.deepEqual(uploaded.items[0].crmTags, ["新活动", "自定义VIP"]);
  });
});

describe("Bot CRM imports", () => {
  const baseUrl = "https://gw.example/node";
  const flowReleaseStatus = { enabled: true, baseUrl, industryCode: "6" };
  const expectedIdentity = { tenantId: "org", userId: "90071992547409931", identify: "1", edition: "0-6" };
  const account = { ...expectedIdentity, edition: undefined, clientType: "0-6" };
  const scope = "org:90071992547409931:1:0-6";
  const candidate = (id, tier = "high", extra = {}) => lead(id, { tier, aiAnalyzed: true, aiQualified: true, ...extra });
  const options = {
    flowReleaseStatus, expectedIdentity, requestPermission: () => true,
    autoUploadTier: "high", requireAiQualified: true, report: report([candidate("customer")]),
  };

  test("strict tiers deduplicate per external user, preserve original indices and never widen a checked selection", () => {
    const source = report([
      candidate("dup", "medium"), candidate("dup"), candidate("watch", "watch"),
      candidate("unfit", "high", { aiQualified: false }), candidate("noise", "irrelevant"),
      candidate("m", "medium"), lead("rule", { tier: "high" }), candidate(""), candidate("dup"),
      candidate("prior", "high", { crmSyncedAt: "2026-01-30" }),
    ]);
    const strict = (tier, selected) => selectValuableLeads(source, selected, tier, true).indices;
    assert.deepEqual(strict("high"), [1]);
    assert.deepEqual(strict("high_medium"), [1, 5]);
    assert.deepEqual(strict("high", [0, 2, 3, 4, 5]), []);
    assert.deepEqual(selectValuableLeads(source, null, "high").indices, [1, 6]);
    assert.deepEqual(selectValuableLeads(source, [2]).indices, [2], "manual selection is unchanged");
  });

  test("empty strict selection never requests site access or falls back to a positive rule score", async () => {
    let asked = false;
    const result = await uploadXhsLeadsToCrm({
      ...options, report: report([lead("a", { tier: "high" }), candidate("b", "medium"), candidate("c", "watch")]),
      requestPermission: () => { asked = true; return false; },
    });
    assert.equal(result.code, "no_valuable_leads");
    assert.equal(asked, false);
  });

  test("uses only the verified gateway and industry for identity, import, link and outcome binding", async () => {
    const calls = [];
    const source = report([candidate("low", "watch"), candidate("customer"), candidate("customer")]);
    const result = await uploadXhsLeadsToCrm({
      ...options, report: source, storage: new Map([[XHS_CRM_BASE_URL_KEY, "https://other.example/node"]]),
      fetchImpl: async (url, init) => {
        calls.push([init.method, url, init.headers["x-industry-code"]]);
        if (init.method === "GET") return jsonResponse(account);
        const body = JSON.parse(init.body);
        assert.deepEqual(body.leads.map(item => item.userId), ["customer"]);
        assert.equal(body.marketingGoal, source.marketingGoal);
        return jsonResponse({ ok: true, data: { items: [{ index: 0, action: "created", leadId: "crm-1" }] } });
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [
      ["GET", baseUrl + "/api/identity", "6"], ["POST", baseUrl + CRM_IMPORT_PATH, "6"],
    ]);
    assert.deepEqual(result.identity, expectedIdentity);
    assert.equal(result.crmUrl, baseUrl + "/ai-agent-web/crm?industry=6");
    assert.equal(buildCrmPageUrl(baseUrl, "0"), baseUrl + "/ai-agent-web/crm?industry=0");
    assert.deepEqual(result.syncedIndices, [1]);
    stampCrmLeads(source, result);
    assert.equal(source.leads[1].crmIndustryCode, "6");
    assert.equal(source.leads[1].crmLeadId, "crm-1");
  });

  test("rejects mismatched gateway paths or malformed industries before accessing a host", async () => {
    let asked = false;
    const run = patch => uploadXhsLeadsToCrm({
      ...options, requestPermission: () => { asked = true; return false; }, ...patch,
    });
    for (const baseUrl of ["https://gw.example/other", "https://different.example/node"]) {
      assert.equal((await run({ baseUrl })).code, "gateway_mismatch");
    }
    assert.equal((await run({ flowReleaseStatus: { ...flowReleaseStatus, industryCode: "6&x=1" } })).code, "invalid_industry");
    assert.equal(asked, false);
  });

  test("a failed identity check or a change to any axis prevents submission", async () => {
    for (const change of [{ userId: "1" }, { tenantId: "other" }, { identify: "0" }, { clientType: "0" }, { code: -702 }, null]) {
      const calls = [];
      const result = await uploadXhsLeadsToCrm({
        ...options, expectedIdentity: scope,
        fetchImpl: async (url, init) => {
          calls.push(init.method);
          if (!change) throw new Error("offline");
          return jsonResponse({ ...account, ...change });
        },
      });
      assert.equal(result.code, "identity_mismatch");
      assert.deepEqual(calls, ["GET"]);
    }
  });

  test("checks the current identity before every batch and preserves earlier receipts on account switch", async () => {
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      ...options, expectedIdentity: scope,
      report: report(Array.from({ length: MAX_CRM_IMPORT_BATCH + 1 }, (_, i) => candidate("lead-" + i))),
      fetchImpl: async (url, init) => {
        calls.push(init.method);
        if (init.method === "GET") return jsonResponse(calls.length === 1 ? account : { ...account, userId: "other" });
        return jsonResponse({ items: JSON.parse(init.body).leads.map((_, index) => ({ index, action: "created" })) });
      },
    });
    assert.deepEqual(calls, ["GET", "POST", "GET"]);
    assert.equal(result.code, "identity_mismatch");
    assert.equal(result.industryCode, "6");
    assert.equal(result.syncedIndices.length, MAX_CRM_IMPORT_BATCH);
  });

  test("manual custom CRM URLs do not inherit the unrelated workflow gateway industry", async () => {
    const calls = [];
    const result = await uploadXhsLeadsToCrm({
      ...options, expectedIdentity: undefined, resolveIdentity: true, baseUrl: "https://other.example",
      fetchImpl: async (url, init) => {
        calls.push([url, init.headers["x-industry-code"]]);
        return jsonResponse(init.method === "GET" ? account : { items: [{ index: 0, action: "created" }] });
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.crmUrl, "https://other.example/ai-agent-web/crm");
    assert.deepEqual(calls, [
      ["https://other.example/api/identity", undefined], ["https://other.example" + CRM_IMPORT_PATH, undefined],
    ]);
  });

  test("classifies HTTP 404 on CRM upload as crm_disabled without leaking raw response bodies", async () => {
    const html404 = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://prod.example/aipaas-cgw/ai-agent-node",
      requestPermission: () => true,
      fetchImpl: async () => new Response("<!doctype html><pre>Cannot POST /api/crm/leads/import</pre>", {
        status: 404,
        headers: { "Content-Type": "text/html" },
      }),
    });
    assert.equal(html404.ok, false);
    assert.equal(html404.code, "crm_disabled");
    assert.equal(html404.status, 404);
    assert.equal(html404.message, "当前环境未启用 CRM 服务。");
    assert.equal(html404.crmUrl, "https://prod.example/aipaas-cgw/ai-agent-node/ai-agent-web/crm");

    const json404 = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://prod.example/aipaas-cgw/ai-agent-node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse(
        { ok: false, error: "Not Found", message: "raw internal route disabled" },
        404,
        { "X-Request-Id": "req-crm-404" },
      ),
    });
    assert.equal(json404.ok, false);
    assert.equal(json404.code, "crm_disabled");
    assert.equal(json404.status, 404);
    assert.equal(json404.requestId, "req-crm-404");
    assert.equal(json404.message, "当前环境未启用 CRM 服务。（请求号 req-crm-404）");
    assert.doesNotMatch(json404.message, /Not Found|raw internal/);

    // HTTP 404 with gateway -702 envelope still takes precedence as auth_required.
    const auth404 = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "https://prod.example/aipaas-cgw/ai-agent-node",
      requestPermission: () => true,
      fetchImpl: async () => jsonResponse({ code: -702, message: "session expired" }, 404),
    });
    assert.equal(auth404.ok, false);
    assert.equal(auth404.code, "auth_required");
    assert.equal(auth404.status, 404);

    // Cleartext non-loopback http:// baseUrl is rejected before permission or fetch.
    let permissionCalled = false;
    let fetchCalled = false;
    const cleartext = await uploadXhsLeadsToCrm({
      report: report([lead("u1", { tier: "high" })]),
      baseUrl: "http://10.0.0.8:8811",
      requestPermission: () => { permissionCalled = true; return true; },
      fetchImpl: async () => { fetchCalled = true; return jsonResponse({}); },
    });
    assert.equal(cleartext.ok, false);
    assert.equal(cleartext.code, "missing_base_url");
    assert.equal(permissionCalled, false);
    assert.equal(fetchCalled, false);
  });
});

describe("buildCrmImportPayload lead freshness", () => {
  test("keeps trimmed notePublishTime/leadTime and backfills blank commentTime from leadTime", () => {
    const source = report([
      lead("author-fresh", { role: "author", tier: "high", intentScore: 70, commentTime: "  ", notePublishTime: " 3天前 ", leadTime: " 3天前 ", leadTimestamp: 1700000000000, leadAgeDays: 3 }),
      lead("commenter-fresh", { tier: "high", intentScore: 80, commentTime: " 昨天 12:30 ", leadTime: " 昨天 12:30 ", notePublishTime: "2025-11-02" }),
      lead("no-time", { tier: "high", intentScore: 75, notePublishTime: "   ", leadTime: "" }),
    ]);
    const payload = buildCrmImportPayload({ report: source, leads: source.leads });
    const [author, commenter, plain] = payload.leads;
    assert.equal(author.notePublishTime, "3天前");
    assert.equal(author.leadTime, "3天前");
    assert.equal(author.commentTime, "3天前");
    assert.equal(author.leadTimestamp, 1700000000000);
    assert.equal(author.leadAgeDays, 3);
    assert.equal(commenter.commentTime, "昨天 12:30");
    assert.equal(commenter.leadTime, "昨天 12:30");
    assert.equal(commenter.notePublishTime, "2025-11-02");
    assert.equal(Object.hasOwn(plain, "commentTime"), false);
    assert.equal(Object.hasOwn(plain, "leadTime"), false);
    assert.equal(Object.hasOwn(plain, "notePublishTime"), false);
    assert.equal(plain.outreach, null);
  });
});
