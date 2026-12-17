import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { XHS_LAST_REPORT_KEY } from "../flows/xiaohongshu/runtime.js";
import {
  FLOW_ID,
  GATEWAY,
  MODEL_ENDPOINT,
  mount,
  signedPack,
  until,
} from "./flow-release-e2e-harness.mjs";

test("enterprise XHS reanalyzes a saved report with the gateway default and no configured text model", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pack = await signedPack(privateKey, "1.1.0", 1, 2);
  const flow = { flow_id: FLOW_ID, decision: "allow", version: pack.envelope.version };
  const lead = { userId: "fixture-buyer", nickname: "样例买家", tier: "watch", role: "commenter", commentExcerpt: "订阅多少钱？" };
  const matchReason = "主动询问订阅价格";
  const modelRequests = [];
  const { ready, byId, catalog, selectPlatform } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    initialStorage: { settings: {}, [XHS_LAST_REPORT_KEY]: { leads: [lead] } },
    identity: { tenantId: "acme", userId: "9001", identify: "1", clientType: "0" },
    request(route) {
      if (route === "catalog") return Response.json({ flows: [flow] });
      if (route === "resolve") return Response.json({ flows: [{ ...flow, release: pack.envelope, offline_policy: "fail_closed" }] });
      if (route === "payload") return Response.json({ payload: pack.payload });
      assert.equal(route, "report");
      return Response.json({ ok: true });
    },
    modelRequest(url, init) {
      modelRequests.push({ url, method: init.method, model: JSON.parse(init.body).model });
      const content = JSON.stringify({
        noteInsights: [],
        leads: [{ leadKey: lead.userId, qualified: true, fitScore: 91, tier: "high", matchReason }],
        marketInsight: { overview: "有买家询价", topPainPoints: [], recommendedKeywords: [] },
      });
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    },
  });

  await until(() => ready() && byId("settings-text-model").disabled, "enterprise startup without a configured text model");
  byId("btn-ptc-flow").click();
  const entry = () => catalog.querySelector(`[data-workflow="${FLOW_ID}"]`);
  await until(() => catalog.open && entry(), "enterprise XHS catalog");
  selectPlatform("xiaohongshu");
  entry().click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-reanalyze").disabled, "XHS saved report ready");
  const badge = byId("xhs-model-badge");
  assert.equal(badge.dataset.state, "default");
  assert.match(badge.textContent, /网关默认.*auto/);
  assert.equal(byId("xhs-model-action").hidden, true);
  const list = byId("xhs-lead-list");
  assert.equal(list.querySelector(".xhs-ai-badge"), null);
  assert.equal(modelRequests.length, 0);

  const status = byId("xhs-status");
  byId("xhs-reanalyze").click();
  await until(() => !byId("xhs-reanalyze").disabled && status.textContent.includes("重新分析完成"), "gateway reanalysis finishes");
  assert.deepEqual(modelRequests, [{ url: MODEL_ENDPOINT, method: "POST", model: "auto" }]);
  assert.match(status.textContent, /识别 1 位匹配用户/);
  assert.match(status.textContent, /模型：网关默认模型 \(auto\)/);
  assert.doesNotMatch(status.textContent, /未配置文本模型/);
  assert.equal(list.querySelector(".xhs-ai-badge")?.textContent, "AI 精准");
  assert.ok(list.textContent.includes(matchReason));
});

test("the XHS configure-model button opens Basic model settings and expands provider management", async t => {
  const { ready, byId, catalog, selectPlatform } = mount(t, { initialStorage: { settings: {} } });
  const settings = byId("view-settings");
  const providerManager = byId("settings-provider-manager");
  const advancedTab = byId("settings-tab-advanced");
  await until(() => ready() && !settings.classList.contains("hidden") && providerManager.open, "unconfigured sidepanel opens Settings");
  byId("btn-toggle-provider-manager").click();
  assert.equal(providerManager.open, false);
  advancedTab.click();
  assert.equal(advancedTab.getAttribute("aria-selected"), "true");
  byId("btn-settings").click();
  assert.equal(settings.classList.contains("hidden"), true);

  byId("btn-ptc-flow").click();
  await until(() => catalog.open, "local workflow catalog");
  selectPlatform("xiaohongshu");
  catalog.querySelector(`[data-workflow="${FLOW_ID}"]`).click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "XHS panel ready");
  assert.equal(providerManager.open, false);
  byId("xhs-open-model-settings").click();

  assert.equal(byId("xhs-lead-dialog").open, false);
  assert.equal(settings.classList.contains("hidden"), false);
  assert.equal(byId("settings-tab-basic").getAttribute("aria-selected"), "true");
  const modelSection = byId("block-text");
  assert.equal(modelSection.closest("[hidden], .hidden"), null);
  assert.notEqual(modelSection.ownerDocument.defaultView.getComputedStyle(modelSection).display, "none");
  assert.equal(providerManager.open, true);
});

test("XHS collection accepts the new enterprise user's first decision and retains the previous user's replay guard", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const first = "90071992547409931";
  let userId = first;
  let pack = await signedPack(privateKey, "1.1.0", 42, 2);
  const requests = [];
  let downloads = 0;
  const { ready, byId, catalog, selectPlatform } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    identity: () => Response.json({ tenantId: "acme", userId, identify: 1, clientType: 0 }),
    request(route, body) {
      const flow = { flow_id: FLOW_ID, decision: "allow", version: "1.1.0" };
      if (route === "catalog") return Response.json({ flows: [flow] });
      if (route === "resolve") {
        requests.push(body);
        return Response.json({ flows: [{
          ...flow, release: pack.envelope, offline_policy: "fail_closed",
          unchanged: body.flows[0].have_sha256 === pack.envelope.contentSha256,
        }] });
      }
      if (route === "payload") {
        downloads++;
        return Response.json({ payload: pack.payload });
      }
      assert.equal(route, "report");
      return Response.json({ ok: true });
    },
  });
  await until(ready, "enterprise startup");
  byId("btn-ptc-flow").click();
  await until(() => catalog.open && catalog.querySelector('[data-workflow="xhs-lead-discovery"]'), "XHS catalog");
  selectPlatform("xiaohongshu");
  catalog.querySelector('[data-workflow="xhs-lead-discovery"]').click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "first user opens the flow");
  userId = "90071992547409932";
  pack = await signedPack(privateKey, "1.1.0", 1, 2);
  byId("xhs-max-notes").value = "8";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.1.0") && !byId("xhs-collect").disabled,
    "new user accepts serial 1 and clamps maxNotes");
  assert.equal(byId("xhs-max-notes").value, "2");
  assert.equal(downloads, 2);
  assert.equal(requests[1].flows[0].have_sha256, undefined);
  userId = first;
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("旧决定被重放") && !byId("xhs-collect").disabled,
    "first user still rejects serial 1");
  assert.equal(requests.length, 3);
  assert.equal(requests[2].flows[0].have_sha256, pack.envelope.contentSha256);
  assert.ok(requests.every(r => r.account_slot === "fixture-slot" && r.device_id === "fixture-device"));
});

test("XHS read-only flow rechecks signed rules, clamps maxNotes with params_cap, strips outreach caps, and locks CRM to the enterprise gateway", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let pack = await signedPack(privateKey, "1.1.0", 1, 6, FLOW_ID, { noteCard: ".fixture-note-v1" });
  let paramsCap = {
    maxNotes: 4,
    allowLiveSend: true,
    allowPrefill: true,
    maxPerRun: 5,
    tier: "pro",
    dmPerHour: 2,
    commentPerDay: 10,
  };
  let revoked = false;
  let offline = false;
  let resolves = 0;
  let payloads = 0;
  const { ready, byId, catalog, selectPlatform } = mount(t, {
    defaults: {
      baseUrl: GATEWAY, enabled: true, channel: "prod",
      trustedPublicKeys: { "fixture-key": publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    },
    identity: () => Response.json({ tenantId: "acme", userId: "9001", identify: "1", clientType: "0" }),
    request(route, body) {
      const flow = { flow_id: FLOW_ID, decision: "allow", version: pack.envelope.version };
      if (route === "catalog") return Response.json({ flows: [flow] });
      if (route === "resolve") {
        resolves++;
        if (offline) throw new Error("gateway disconnected");
        if (revoked) return Response.json({ flows: [{ flow_id: FLOW_ID, decision: "deny_entitlement" }] });
        return Response.json({ flows: [{
          ...flow, release: pack.envelope, params_cap: paramsCap, offline_policy: "cache_ttl", ttl_sec: 600,
          unchanged: body.flows[0].have_sha256 === pack.envelope.contentSha256,
        }] });
      }
      if (route === "payload") {
        payloads++;
        return Response.json({ payload: pack.payload });
      }
      assert.equal(route, "report");
      return Response.json({ ok: true });
    },
  });
  await until(ready, "enterprise startup");
  const view = catalog.ownerDocument.defaultView;
  const { tabs, scripting, storage } = view.chrome;
  const lead = {
    userId: "5de000000000000001234567", nickname: "样例用户", tier: "high",
    role: "commenter", sourceNoteTitle: "天哪，跨境电商运营用 AI 居然这么简单",
    sourceNoteUrl: "https://www.xiaohongshu.com/explore/5de000000000000001234568",
    commentExcerpt: "教我我给钱", aiAnalyzed: true, intentScore: 80,
    matchReason: "表达付费学习意愿", painPoint: "缺少运营实操经验", suggestedAngle: "推荐定制教学服务",
  };
  await storage.local.set({ [XHS_LAST_REPORT_KEY]: { leads: [lead] } });

  const crmRequests = [];
  view.fetch = async (url, init) => {
    const href = String(url);
    if (href === `${GATEWAY}/api/crm/leads/import`) {
      const body = JSON.parse(init.body);
      crmRequests.push({ href, body });
      return Response.json({
        ok: true,
        data: {
          created: 1,
          updated: 0,
          skipped: 0,
          items: [{ userId: lead.userId, id: "crm-lead-1", action: "created" }],
        },
      });
    }
    throw new Error(`Unexpected external fetch: ${href}`);
  };

  let active = { id: 23, windowId: 1, url: "https://www.xiaohongshu.com/explore", status: "complete", active: true };
  let scriptMode = "topics";
  tabs.get = async id => (id === active.id ? active : null);
  tabs.query = async () => [active];
  tabs.create = t.mock.fn(async options => (active = { id: 42, status: "complete", ...options }));
  scripting.executeScript = t.mock.fn(async ({ target }) => {
    assert.equal(target.tabId, 23);
    if (scriptMode === "topics") {
      return [{
        result: {
          ok: true,
          url: active.url,
          loggedIn: true,
          hotTopics: [{ topic: "AI选品", count: 3 }],
          warnings: [],
        },
      }];
    }
    return [{ result: null }];
  });

  byId("btn-ptc-flow").click();
  await until(() => catalog.open && catalog.querySelector('[data-workflow="xhs-lead-discovery"]'), "XHS catalog");
  selectPlatform("xiaohongshu");
  catalog.querySelector('[data-workflow="xhs-lead-discovery"]').click();
  await until(() => byId("xhs-lead-dialog")?.open && !byId("xhs-collect").disabled, "XHS flow ready");

  assert.equal(resolves, 1);
  assert.equal(payloads, 1);
  for (const removedId of [
    "xhs-channel",
    "xhs-real-send-toggle",
    "xhs-live-confirm",
    "xhs-run-outreach",
    "xhs-outreach-preview",
    "xhs-fill-dm-draft",
    "xhs-templates",
  ]) {
    assert.equal(byId(removedId), null, removedId);
  }
  assert.equal(byId("xhs-crm-config-toggle").hidden, true);
  assert.match(byId("xhs-crm-lock-hint").textContent, new RegExp(GATEWAY.replaceAll(".", "\\.")));
  assert.equal(byId("xhs-open-crm").hidden, false);
  assert.ok(byId("xhs-open-crm").getAttribute("href").startsWith(`${GATEWAY}/`));

  // Hot topic fetch rechecks signed rules and reads the current XHS page read-only.
  scriptMode = "topics";
  byId("xhs-fetch-topics").click();
  await until(() => byId("xhs-hot-topics").textContent.includes("AI选品") && !byId("xhs-collect").disabled,
    "read-only hot topics fetch");
  assert.equal(resolves, 2);
  assert.equal(payloads, 1);

  // params_cap.maxNotes (4) clamps tighter than payload.limits.maxNotes (6), while legacy outreach keys are ignored.
  scriptMode = "stop-collect";
  byId("xhs-max-notes").value = "8";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.1.0") && !byId("xhs-collect").disabled,
    "params_cap narrows maxNotes on collection");
  assert.equal(byId("xhs-max-notes").value, "4");
  assert.equal(resolves, 3);
  assert.equal(payloads, 1);

  // A newer signed release with tighter payload.limits.maxNotes (3) downloads and clamps further.
  pack = await signedPack(privateKey, "1.2.0", 2, 3, FLOW_ID, { noteCard: ".fixture-note-v2" });
  paramsCap = { maxNotes: 5, allow_live_send: true, allow_prefill: false };
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.2.0") && !byId("xhs-collect").disabled,
    "updated signed release narrows maxNotes to 3");
  assert.equal(byId("xhs-max-notes").value, "3");
  assert.equal(resolves, 4);
  assert.equal(payloads, 2);

  // Read-only collection can use the verified cache_ttl payload offline while preserving its maxNotes clamp.
  offline = true;
  byId("xhs-max-notes").value = "7";
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").textContent.includes("远程规则 v1.2.0") && !byId("xhs-collect").disabled,
    "offline read-only fallback uses verified cache_ttl payload");
  assert.equal(byId("xhs-max-notes").value, "3");
  assert.equal(resolves, 5);
  assert.equal(payloads, 2);

  // Revoking entitlement blocks both topics and collection before executing scripts, and persists fail-closed offline.
  offline = false;
  revoked = true;
  const scriptCallsBeforeRevoke = scripting.executeScript.mock.callCount();
  byId("xhs-fetch-topics").click();
  await until(() => byId("xhs-status").textContent.includes("未开通此工作流") && !byId("xhs-collect").disabled,
    "revoked entitlement blocks topic read");
  assert.equal(scripting.executeScript.mock.callCount(), scriptCallsBeforeRevoke);
  offline = true;
  byId("xhs-collect").click();
  await until(() => byId("xhs-status").hasAttribute("data-error") && !byId("xhs-collect").disabled,
    "revoked decision blocks offline cache reuse");
  assert.equal(scripting.executeScript.mock.callCount(), scriptCallsBeforeRevoke);

  // CRM upload goes directly to the locked enterprise gateway without opening any XHS tab or writing outreach state.
  offline = false;
  revoked = false;
  byId("xhs-upload-crm").click();
  await until(() => byId("xhs-status").textContent.includes("已上传 1 位用户到 CRM") && !byId("xhs-collect").disabled,
    "CRM upload completes against locked enterprise gateway");
  assert.equal(crmRequests.length, 1);
  assert.equal(crmRequests[0].body.leads.length, 1);
  assert.equal(crmRequests[0].body.leads[0].userId, lead.userId);
  assert.equal(crmRequests[0].body.leads[0].outreach, null);
  assert.match(byId("xhs-lead-list").textContent, /已入 CRM/);
  assert.equal(tabs.create.mock.callCount(), 0);

  const saved = await storage.local.get([XHS_LAST_REPORT_KEY, "pagelens.xhs.outreachLedger.v1"]);
  assert.equal(saved["pagelens.xhs.outreachLedger.v1"], undefined);
  assert.equal(saved[XHS_LAST_REPORT_KEY].leads[0].crmLeadId, "crm-lead-1");
});
