import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { KNOWN_WORKFLOW_IDS } from "../flows/catalog-gate.js";
import { XHS_REMOTE_SELECTOR_KEYS } from "../flows/xiaohongshu/remote-config.js";
import {
  buildDeclarativePayload,
  collectAllPagelensFlows,
  parseSyncCli,
  syncFlowsToAgentNode,
  validateDeclarativePayload,
} from "../../scripts/sync-flows-to-agent-node.mjs";

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "flowId",
  "implVersion",
  "ui",
  "selectors",
  "copy",
  "limits",
  "featureFlags",
  "params",
  "meta",
  "xhs",
]);

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address()));
  });
}

function startOpsMock() {
  const state = {
    flows: new Map(),
    releases: [],
    entitlements: [],
    shells: [],
    nextReleaseId: 1,
    nextEntitlementId: 1,
    nextShellId: 1,
    counts: {
      createFlow: 0,
      patchFlow: 0,
      createRelease: 0,
      promote: 0,
      rollout: 0,
      entitlement: 0,
      shell: 0,
      signingKeys: 0,
    },
    auths: [],
    releasePayloads: [],
  };
  const signingKeys = [
    { keyId: "plf-test", publicKey: "QUJDRA==", status: 1, notAfter: null, createdAt: "2026-12-08T00:00:00.000Z" },
    { keyId: "plf-expired", publicKey: "RVhQ", status: 1, notAfter: "2020-01-01T00:00:00.000Z", createdAt: "2020-01-01T00:00:00.000Z" },
    { keyId: "plf-disabled", publicKey: "RElT", status: 2, notAfter: null, createdAt: "2026-12-08T00:00:00.000Z" },
  ];

  function send(res, status, body) {
    const raw = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(raw);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (error) {
          reject(error);
        }
      });
      req.on("error", reject);
    });
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const token = req.headers["x-internal-token"];
      const cookie = req.headers.cookie;
      if (token !== "tok" && !cookie) {
        send(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      state.auths.push({
        token: token || "",
        cookie: cookie || "",
        industry: req.headers["x-industry-code"] || "",
      });
      const body = await readBody(req);
      const path = url.pathname;
      const method = req.method || "GET";

      if (method === "GET" && path === "/api/ops/pagelens-flows/signing-keys") {
        state.counts.signingKeys += 1;
        send(res, 200, { ok: true, data: signingKeys, total: signingKeys.length });
        return;
      }
      if (method === "GET" && path === "/api/ops/pagelens-flows/releases") {
        const flowId = url.searchParams.get("flowId");
        const items = state.releases.filter((row) => !flowId || row.flowId === flowId);
        send(res, 200, { ok: true, data: items, total: items.length });
        return;
      }
      if (method === "POST" && path === "/api/ops/pagelens-flows/releases") {
        const checked = validateDeclarativePayload(body.payload, { schemaVersion: body.schemaVersion });
        if (!checked.ok) {
          send(res, 400, { ok: false, error: checked.error });
          return;
        }
        if (checked.parsed.flowId !== body.flowId) {
          send(res, 400, { ok: false, error: "载荷 flowId 与发布目标不一致" });
          return;
        }
        if (body.expectedSha256 !== checked.sha256) {
          send(res, 400, { ok: false, error: "内容哈希与服务端重算不一致" });
          return;
        }
        if (body.channel !== "dev") {
          send(res, 400, { ok: false, error: "新建版本只允许 dev 通道，prod 必须经 promote" });
          return;
        }
        if (!state.flows.has(body.flowId)) {
          send(res, 404, { ok: false, error: "工作流未登记" });
          return;
        }
        const dup = state.releases.find((row) => row.flowId === body.flowId && row.channel === "dev" && row.version === body.version);
        if (dup) {
          send(res, 409, { ok: false, error: `版本已存在: ${body.flowId} dev ${body.version}` });
          return;
        }
        const row = {
          id: state.nextReleaseId,
          flowId: body.flowId,
          version: body.version,
          channel: "dev",
          schemaVersion: body.schemaVersion,
          shellMinVersion: body.shellMinVersion,
          contentSha256: checked.sha256,
          status: 1,
          updateLog: body.updateLog,
          rolloutPercentage: null,
          payload: body.payload,
        };
        state.nextReleaseId += 1;
        state.releases.push(row);
        state.releasePayloads.push(body.payload);
        state.counts.createRelease += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      const promote = path.match(/^\/api\/ops\/pagelens-flows\/releases\/(\d+)\/promote$/);
      if (method === "POST" && promote) {
        const source = state.releases.find((row) => row.id === Number(promote[1]));
        if (!source || source.channel !== "dev") {
          send(res, 400, { ok: false, error: "只能提升 dev 版本" });
          return;
        }
        const existing = state.releases.find((row) => row.flowId === source.flowId && row.channel === "prod" && row.version === source.version && row.status === 1);
        if (existing) {
          send(res, 200, { ok: true, data: existing });
          return;
        }
        const row = {
          ...source,
          id: state.nextReleaseId,
          channel: "prod",
          rolloutPercentage: 0,
          payload: source.payload,
        };
        state.nextReleaseId += 1;
        state.releases.push(row);
        state.counts.promote += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      const rollout = path.match(/^\/api\/ops\/pagelens-flows\/releases\/(\d+)\/rollout$/);
      if (method === "PUT" && rollout) {
        const row = state.releases.find((item) => item.id === Number(rollout[1]));
        if (!row || row.channel !== "prod") {
          send(res, 404, { ok: false, error: "版本不存在" });
          return;
        }
        if (!Number.isInteger(body.percentage) || body.percentage < 0 || body.percentage > 100) {
          send(res, 400, { ok: false, error: "放量百分比必须是 0..100 的整数" });
          return;
        }
        row.rolloutPercentage = body.percentage;
        state.counts.rollout += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      if (method === "POST" && path === "/api/ops/pagelens-flows/entitlements") {
        if (!state.flows.has(body.flowId)) {
          send(res, 404, { ok: false, error: "工作流未登记" });
          return;
        }
        if (body.identify !== "0" && body.identify !== "1") {
          send(res, 400, { ok: false, error: "identify 只能是 0 或 1" });
          return;
        }
        const row = { id: state.nextEntitlementId, ...body, status: 1 };
        state.nextEntitlementId += 1;
        state.entitlements.push(row);
        state.counts.entitlement += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      if (method === "POST" && path === "/api/ops/pagelens-flows/shells") {
        if (body.channel !== "dev" && body.channel !== "prod") {
          send(res, 400, { ok: false, error: "channel 只能是 dev 或 prod" });
          return;
        }
        const row = { id: state.nextShellId, ...body, status: 1 };
        state.nextShellId += 1;
        state.shells.push(row);
        state.counts.shell += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      if (method === "GET" && path === "/api/ops/pagelens-flows") {
        send(res, 200, { ok: true, data: [...state.flows.values()], total: state.flows.size });
        return;
      }
      if (method === "POST" && path === "/api/ops/pagelens-flows") {
        if (state.flows.has(body.flowId)) {
          send(res, 409, { ok: false, error: `工作流已登记: ${body.flowId}` });
          return;
        }
        const row = {
          flowId: body.flowId,
          platform: body.platform,
          title: body.title,
          description: body.description,
          payloadKind: body.payloadKind,
          status: 1,
        };
        state.flows.set(body.flowId, row);
        state.counts.createFlow += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      const patch = path.match(/^\/api\/ops\/pagelens-flows\/([^/]+)$/);
      if (method === "PATCH" && patch) {
        const flowId = decodeURIComponent(patch[1]);
        const row = state.flows.get(flowId);
        if (!row) {
          send(res, 404, { ok: false, error: "工作流未登记" });
          return;
        }
        if (body.title !== undefined) row.title = body.title;
        if (body.description !== undefined) row.description = body.description;
        state.counts.patchFlow += 1;
        send(res, 200, { ok: true, data: row });
        return;
      }
      send(res, 404, { ok: false, error: `未知路径 ${method} ${path}` });
    } catch (error) {
      send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  return listen(server).then((address) => ({
    state,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }));
}

test("collectAllPagelensFlows 与 KNOWN_WORKFLOW_IDS 一致，且声明式载荷可过校验", () => {
  const flows = collectAllPagelensFlows();
  const ids = flows.map((flow) => flow.flowId);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 19);
  assert.equal(KNOWN_WORKFLOW_IDS.size, 19);
  assert.deepEqual(ids.slice().sort(), [...KNOWN_WORKFLOW_IDS].sort());

  const capture = flows.find((flow) => flow.flowId === "product-capture");
  assert.equal(capture.platform, "multi");
  assert.deepEqual(capture.platforms, ["temu", "amazon", "zhfulfill"]);
  assert.equal(ids.filter((id) => id === "product-capture").length, 1);

  const daily = flows.find((flow) => flow.flowId === "daily-operations");
  assert.equal(daily.platform, "multi");
  assert.equal(daily.title, "每日运营数据");
  assert.equal(daily.description, "汇总多平台店铺每日核心运营指标并生成日报。");
  assert.ok(daily.platforms.length > 1);

  const selectorKeys = new Set(XHS_REMOTE_SELECTOR_KEYS);
  for (const flow of flows) {
    const payload = buildDeclarativePayload(flow, { version: "1.0.0" });
    const checked = validateDeclarativePayload(payload, { schemaVersion: 1 });
    assert.equal(checked.ok, true, checked.ok ? "" : checked.error);
    for (const key of Object.keys(payload)) assert.equal(ALLOWED_TOP_LEVEL_KEYS.has(key), true);
    assert.equal(payload.flowId, flow.flowId);
    assert.equal(payload.implVersion, "1.0.0");
    assert.equal(payload.ui.title, flow.title);
    assert.equal(payload.ui.description, flow.description);
    assert.equal(payload.ui.platform, flow.platform);
    assert.deepEqual(payload.ui.platforms, flow.platforms);
    assert.deepEqual(payload.featureFlags, { managedRemote: true });
    assert.equal(payload.meta.version, "1.0.0");
    assert.equal(payload.meta.managedBy, "ai-agent-node");
    if (flow.flowId === "xhs-lead-discovery") {
      assert.equal(payload.meta.platform, "xiaohongshu");
      assert.deepEqual(payload.limits, { maxNotes: 8 });
      assert.ok(Array.isArray(payload.copy.templates) && payload.copy.templates.length > 0);
      assert.ok(Object.keys(payload.selectors).length >= 8);
      for (const key of Object.keys(payload.selectors)) {
        assert.equal(selectorKeys.has(key), true, key);
        assert.equal(typeof payload.selectors[key], "string");
      }
    } else {
      assert.equal(payload.meta.platform, flow.platform);
      assert.equal(Object.hasOwn(payload, "selectors"), false);
      assert.equal(Object.hasOwn(payload, "copy"), false);
      assert.ok(payload.limits && typeof payload.limits === "object");
    }
  }
});

test("首次同步登记 19 个工作流，重复运行不重复建版", async (t) => {
  const mock = await startOpsMock();
  t.after(() => mock.close());
  const options = {
    baseUrl: mock.url,
    token: "tok",
    cookie: "uid=1",
    industryCode: "123456",
    grantScopes: ["tenant-a:user-a:1:0-6"],
    registerShell: {
      channel: "enterprise",
      extensionId: "abcdefghijklmnopqrstuvwxyzabcdef",
      shellVersion: "0.12.1",
      zipSha256: "ab".repeat(32),
      sizeBytes: 128,
      schemaMax: 1,
    },
  };
  const first = await syncFlowsToAgentNode(options);
  assert.equal(first.totalFlows, 19);
  assert.equal(first.dryRun, false);
  assert.equal(first.synced.length, 19);
  assert.deepEqual(first.synced.map((item) => item.flowId).sort(), [...KNOWN_WORKFLOW_IDS].sort());
  assert.equal(first.synced.filter((item) => item.action === "created").length, 19);
  assert.equal(first.synced.filter((item) => item.releaseAction === "created").length, 19);
  assert.equal(first.synced.filter((item) => item.promoteAction === "promoted").length, 19);
  assert.equal(first.entitlementsGranted, 19);
  assert.deepEqual(first.signingKeys, { "plf-test": "QUJDRA==" });
  assert.equal(first.shell.registered, true);
  assert.equal(mock.state.counts.createFlow, 19);
  assert.equal(mock.state.counts.createRelease, 19);
  assert.equal(mock.state.counts.promote, 19);
  assert.equal(mock.state.counts.rollout, 19);
  assert.equal(mock.state.counts.entitlement, 19);
  assert.equal(mock.state.counts.shell, 1);
  assert.equal(mock.state.auths[0].token, "tok");
  assert.equal(mock.state.auths[0].cookie, "uid=1");
  assert.equal(mock.state.auths[0].industry, "123456");
  assert.equal(mock.state.releases.filter((row) => row.channel === "dev").length, 19);
  assert.equal(mock.state.releases.filter((row) => row.channel === "prod" && row.rolloutPercentage === 100).length, 19);
  const xhs = mock.state.releasePayloads.find((payload) => payload.flowId === "xhs-lead-discovery");
  assert.equal(xhs.limits.maxNotes, 8);
  assert.equal(xhs.entitlements, undefined);
  const xhsGrant = mock.state.entitlements.find((row) => row.flowId === "xhs-lead-discovery");
  assert.deepEqual(xhsGrant.paramsCap, { maxPerRun: 5, allowPrefill: false, allowLiveSend: false });
  assert.equal(mock.state.shells[0].channel, "prod");
  assert.equal(mock.state.shells[0].version, "0.12.1");

  const second = await syncFlowsToAgentNode(options);
  assert.equal(second.totalFlows, 19);
  assert.equal(second.synced.length, 19);
  assert.equal(second.synced.every((item) => item.action === "unchanged"), true);
  assert.equal(second.synced.every((item) => item.releaseAction === "reused"), true);
  assert.equal(second.synced.every((item) => item.promoteAction === "reused"), true);
  assert.equal(second.entitlementsGranted, 19);
  assert.deepEqual(second.signingKeys, { "plf-test": "QUJDRA==" });
  assert.equal(mock.state.counts.createFlow, 19);
  assert.equal(mock.state.counts.patchFlow, 0);
  assert.equal(mock.state.counts.createRelease, 19);
  assert.equal(mock.state.counts.promote, 19);
  assert.equal(mock.state.counts.rollout, 19);
  assert.equal(mock.state.releases.length, 38);
});

test("--only-flows 只同步指定工作流，--dry-run 不访问接口", async (t) => {
  const mock = await startOpsMock();
  t.after(() => mock.close());
  const parsed = parseSyncCli([
    "--base-url", mock.url,
    "--token", "tok",
    "--only-flows", "product-listing,daily-operations",
    "--grant-scope", "tenant-a:user-a:0:1",
    "--industry-code", "123456",
    "--insecure",
  ]);
  assert.deepEqual(parsed.onlyFlows, ["product-listing", "daily-operations"]);
  assert.equal(parsed.grantScopes.length, 1);
  assert.equal(parsed.insecure, true);
  const limited = await syncFlowsToAgentNode({ ...parsed, insecure: false });
  assert.equal(limited.totalFlows, 19);
  assert.deepEqual(limited.synced.map((item) => item.flowId), ["product-listing", "daily-operations"]);
  assert.equal(limited.entitlementsGranted, 2);
  assert.equal(mock.state.counts.createFlow, 2);
  assert.equal(mock.state.counts.createRelease, 2);
  assert.equal(mock.state.counts.promote, 2);
  assert.equal(mock.state.flows.has("xhs-lead-discovery"), false);

  const before = { ...mock.state.counts };
  const requestsBefore = mock.state.auths.length;
  const dry = await syncFlowsToAgentNode(parseSyncCli([
    "--base-url", mock.url,
    "--token", "tok",
    "--dry-run",
    "--only-flows", "temu-pod,xhs-lead-discovery",
    "--grant-scope", "tenant-a:user-a:1:0-6",
  ]));
  assert.equal(dry.dryRun, true);
  assert.equal(dry.totalFlows, 19);
  assert.deepEqual(dry.synced.map((item) => item.flowId), ["temu-pod", "xhs-lead-discovery"]);
  assert.equal(dry.synced.every((item) => item.action === "dry-run" && /^[0-9a-f]{64}$/.test(item.sha256)), true);
  assert.equal(dry.entitlementsGranted, 0);
  assert.deepEqual(dry.signingKeys, {});
  assert.deepEqual(mock.state.counts, before);
  assert.equal(mock.state.auths.length, requestsBefore);
});
