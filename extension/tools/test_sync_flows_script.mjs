import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KNOWN_WORKFLOW_IDS } from "../flows/catalog-gate.js";
import { XHS_REMOTE_SELECTOR_KEYS } from "../flows/xiaohongshu/remote-config.js";
import {
  HELP,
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
    uploads: [],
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
      upload: 0,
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

  function readRaw(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks)));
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
      const raw = await readRaw(req);
      if (state.cgwEnvelope) {
        send(res, 200, state.cgwEnvelope);
        return;
      }
      const path = url.pathname;
      const method = req.method || "GET";
      const contentType = String(req.headers["content-type"] || "");
      if (method === "POST" && path === "/api/ops/pagelens-flows/shells/upload") {
        if (!contentType.includes("application/zip")) {
          send(res, 400, { ok: false, error: "content-type 必须是 application/zip" });
          return;
        }
        const fileNameHeader = String(req.headers["x-file-name"] || "");
        if (!fileNameHeader) {
          send(res, 400, { ok: false, error: "缺少 x-file-name" });
          return;
        }
        const sha256 = createHash("sha256").update(raw).digest("hex");
        state.uploads.push({
          fileNameHeader,
          contentType,
          bytes: Buffer.from(raw),
          token: token || "",
          cookie: cookie || "",
          sha256,
        });
        state.counts.upload += 1;
        const zipSha256 = state.uploadShaOverride || sha256;
        send(res, 200, {
          ok: true,
          data: {
            extensionId: state.uploadExtensionId || "uploadtestid0123456789abcdef",
            version: state.uploadVersion || "0.20.0",
            zipSha256,
            sizeBytes: raw.length,
            downloadUrl: `/api/pagelens/flows/shells/${zipSha256}.zip`,
          },
        });
        return;
      }
      let body = {};
      if (raw.length) body = JSON.parse(raw.toString("utf8"));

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
  assert.equal(ids.length, 25);
  assert.equal(KNOWN_WORKFLOW_IDS.size, 25);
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
      assert.equal(Object.hasOwn(payload, "copy"), false);
      assert.deepEqual(Object.keys(payload.selectors).sort(), [...XHS_REMOTE_SELECTOR_KEYS].sort());
      for (const removed of ["commentInput", "commentSend", "replyButton", "dmInput", "dmSend"]) {
        assert.equal(Object.hasOwn(payload.selectors, removed), false, removed);
      }
      for (const key of Object.keys(payload.selectors)) {
        assert.equal(selectorKeys.has(key), true, key);
        assert.equal(typeof payload.selectors[key], "string");
      }
    } else if (flow.flowId === "web-page-collector") {
      assert.equal(flow.platform, "general");
      assert.equal(payload.meta.platform, "general");
      assert.deepEqual(payload.limits, { maxChars: 20000, maxWaitMs: 15000 });
      assert.deepEqual(payload.featureFlags, { managedRemote: true });
      assert.equal(Object.hasOwn(payload, "selectors"), false);
      assert.equal(Object.hasOwn(payload, "copy"), false);
    } else {
      assert.equal(payload.meta.platform, flow.platform);
      assert.equal(Object.hasOwn(payload, "selectors"), false);
      assert.equal(Object.hasOwn(payload, "copy"), false);
      assert.ok(payload.limits && typeof payload.limits === "object");
    }
  }
});

test("首次同步登记 25 个工作流，重复运行不重复建版", async (t) => {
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
  assert.equal(first.totalFlows, 25);
  assert.equal(first.dryRun, false);
  assert.equal(first.synced.length, 25);
  assert.deepEqual(first.synced.map((item) => item.flowId).sort(), [...KNOWN_WORKFLOW_IDS].sort());
  assert.equal(first.synced.filter((item) => item.action === "created").length, 25);
  assert.equal(first.synced.filter((item) => item.releaseAction === "created").length, 25);
  assert.equal(first.synced.filter((item) => item.promoteAction === "promoted").length, 25);
  assert.equal(first.entitlementsGranted, 25);
  assert.deepEqual(first.signingKeys, { "plf-test": "QUJDRA==" });
  assert.equal(first.shell.registered, true);
  assert.equal(mock.state.counts.createFlow, 25);
  assert.equal(mock.state.counts.createRelease, 25);
  assert.equal(mock.state.counts.promote, 25);
  assert.equal(mock.state.counts.rollout, 25);
  assert.equal(mock.state.counts.entitlement, 25);
  assert.equal(mock.state.counts.shell, 1);
  assert.equal(mock.state.auths[0].token, "tok");
  assert.equal(mock.state.auths[0].cookie, "uid=1");
  assert.equal(mock.state.auths[0].industry, "123456");
  assert.equal(mock.state.releases.filter((row) => row.channel === "dev").length, 25);
  assert.equal(mock.state.releases.filter((row) => row.channel === "prod" && row.rolloutPercentage === 100).length, 25);
  const xhs = mock.state.releasePayloads.find((payload) => payload.flowId === "xhs-lead-discovery");
  assert.equal(xhs.limits.maxNotes, 8);
  assert.equal(Object.hasOwn(xhs, "copy"), false);
  assert.equal(xhs.entitlements, undefined);
  const xhsGrant = mock.state.entitlements.find((row) => row.flowId === "xhs-lead-discovery");
  assert.deepEqual(xhsGrant.paramsCap, { maxNotes: 8 });
  assert.equal(mock.state.shells[0].channel, "prod");
  assert.equal(mock.state.shells[0].version, "0.12.1");
  assert.equal(mock.state.shells[0].minRequiredVersion, "0.12.0");

  const second = await syncFlowsToAgentNode(options);
  assert.equal(second.totalFlows, 25);
  assert.equal(second.synced.length, 25);
  assert.equal(second.synced.every((item) => item.action === "unchanged"), true);
  assert.equal(second.synced.every((item) => item.releaseAction === "reused"), true);
  assert.equal(second.synced.every((item) => item.promoteAction === "reused"), true);
  assert.equal(second.entitlementsGranted, 25);
  assert.deepEqual(second.signingKeys, { "plf-test": "QUJDRA==" });
  assert.equal(mock.state.counts.createFlow, 25);
  assert.equal(mock.state.counts.patchFlow, 0);
  assert.equal(mock.state.counts.createRelease, 25);
  assert.equal(mock.state.counts.promote, 25);
  assert.equal(mock.state.counts.rollout, 25);
  assert.equal(mock.state.releases.length, 50);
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
  assert.equal(limited.totalFlows, 25);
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
  assert.equal(dry.totalFlows, 25);
  assert.deepEqual(dry.synced.map((item) => item.flowId), ["temu-pod", "xhs-lead-discovery"]);
  assert.equal(dry.synced.every((item) => item.action === "dry-run" && /^[0-9a-f]{64}$/.test(item.sha256)), true);
  assert.equal(dry.entitlementsGranted, 0);
  assert.deepEqual(dry.signingKeys, {});
  assert.deepEqual(mock.state.counts, before);
  assert.equal(mock.state.auths.length, requestsBefore);
});

function shellFixture(overrides = {}) {
  return {
    extensionId: "abcdefghijklmnopqrstuvwxyzabcdef",
    version: "9.9.9",
    zipSha256: "ab".repeat(32),
    sizeBytes: 128,
    ...overrides,
  };
}

test("新壳默认不按自身版本强升，显式 --min-required-version 才提高下限", async (t) => {
  assert.match(HELP, /--min-required-version/);
  assert.match(HELP, /--download-url/);
  assert.match(HELP, /--changelog/);
  assert.match(HELP, /--upload-zip/);
  assert.match(HELP, /可选升级/);

  const parsed = parseSyncCli([
    "--base-url", "https://gw.example",
    "--cookie", "a=b",
    "--min-required-version", "1.4.0",
    "--download-url", "https://cdn.example/shell.zip",
    "--changelog", "发布说明",
    "--upload-zip", "/tmp/pagelens-shell.zip",
    "--register-shell", "/tmp/release-meta.json",
    "--dry-run",
  ]);
  assert.equal(parsed.minRequiredVersion, "1.4.0");
  assert.equal(parsed.downloadUrl, "https://cdn.example/shell.zip");
  assert.equal(parsed.changelog, "发布说明");
  assert.equal(parsed.uploadZip, "/tmp/pagelens-shell.zip");
  assert.equal(parsed.registerShell, "/tmp/release-meta.json");
  assert.equal(parsed.dryRun, true);

  const base = shellFixture();
  const optional = await syncFlowsToAgentNode({ dryRun: true, registerShell: base });
  assert.equal(optional.shell.body.version, "9.9.9");
  assert.equal(optional.shell.body.minRequiredVersion, "0.12.0");
  assert.equal(optional.shell.registered, false);
  assert.equal(optional.shell.dryRun, true);

  const fromMeta = await syncFlowsToAgentNode({
    dryRun: true,
    shellMinVersion: "0.9.0",
    registerShell: shellFixture({ minRequiredVersion: "1.5.0" }),
  });
  assert.equal(fromMeta.shell.minRequiredVersion, "1.5.0");

  const fromSnake = await syncFlowsToAgentNode({
    dryRun: true,
    registerShell: shellFixture({ min_required_version: "1.0.1", version: "8.0.0" }),
  });
  assert.equal(fromSnake.shell.body.minRequiredVersion, "1.0.1");
  assert.notEqual(fromSnake.shell.body.minRequiredVersion, "8.0.0");

  const fromShellMin = await syncFlowsToAgentNode({
    dryRun: true,
    shellMinVersion: "0.9.5",
    registerShell: shellFixture({ version: "4.0.0" }),
  });
  assert.equal(fromShellMin.shell.body.minRequiredVersion, "0.9.5");

  const explicit = await syncFlowsToAgentNode({
    dryRun: true,
    shellMinVersion: "0.9.0",
    minRequiredVersion: "2.2.2",
    changelog: "命令行说明",
    downloadUrl: "http://10.0.0.8/shells/a.zip",
    registerShell: shellFixture({
      minRequiredVersion: "1.0.0",
      changelog: "meta说明",
      downloadUrl: "https://old.example/a.zip",
    }),
  });
  assert.equal(explicit.shell.body.minRequiredVersion, "2.2.2");
  assert.equal(explicit.shell.body.changelog, "命令行说明");
  assert.equal(explicit.shell.body.downloadUrl, "http://10.0.0.8/shells/a.zip");

  const relative = `/api/pagelens/flows/shells/${"cd".repeat(32)}.zip`;
  const relativePlan = await syncFlowsToAgentNode({
    dryRun: true,
    downloadUrl: relative,
    registerShell: base,
  });
  assert.equal(relativePlan.shell.body.downloadUrl, relative);

  await assert.rejects(
    () => syncFlowsToAgentNode({ dryRun: true, downloadUrl: "ftp://files.example/a.zip", registerShell: base }),
    /downloadUrl/,
  );
  await assert.rejects(
    () => syncFlowsToAgentNode({ dryRun: true, downloadUrl: "javascript:alert(1)", registerShell: base }),
    /downloadUrl/,
  );
  await assert.rejects(
    () => syncFlowsToAgentNode({
      dryRun: true,
      downloadUrl: "/api/pagelens/flows/shells/abc.zip",
      registerShell: base,
    }),
    /downloadUrl/,
  );
  await assert.rejects(
    () => syncFlowsToAgentNode({
      dryRun: true,
      registerShell: shellFixture({ downloadUrl: "not-a-valid-url" }),
    }),
    /downloadUrl/,
  );
  await assert.rejects(
    () => syncFlowsToAgentNode({ dryRun: true, minRequiredVersion: "latest", registerShell: base }),
    /minRequiredVersion/,
  );

  const mock = await startOpsMock();
  t.after(() => mock.close());
  await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    onlyFlows: ["daily-operations"],
    minRequiredVersion: "2.3.4",
    downloadUrl: "https://cdn.example/forced.zip",
    changelog: "强制说明",
    registerShell: shellFixture({
      minRequiredVersion: "1.0.0",
      downloadUrl: "https://old.example/a.zip",
      changelog: "meta说明",
    }),
  });
  assert.equal(mock.state.shells[0].version, "9.9.9");
  assert.equal(mock.state.shells[0].minRequiredVersion, "2.3.4");
  assert.equal(mock.state.shells[0].downloadUrl, "https://cdn.example/forced.zip");
  assert.equal(mock.state.shells[0].changelog, "强制说明");
  assert.equal(mock.state.counts.shell, 1);
  assert.equal(mock.state.counts.upload, 0);
});

test("--upload-zip 上传并登记，SHA 不一致则拦截", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pagelens-shell-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const zipPath = join(dir, "壳 v1.zip");
  const bytes = Buffer.from("PK\x03\x04 pagelens shell");
  await writeFile(zipPath, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const metaPath = join(dir, "release-meta.json");
  await writeFile(metaPath, `${JSON.stringify({
    extensionId: "metaextid0123456789abcdefghij",
    version: "1.2.3",
    zipSha256: sha256,
    sizeBytes: bytes.length,
    downloadUrl: "not-a-valid-url",
  })}\n`);

  const mock = await startOpsMock();
  t.after(() => mock.close());

  const dry = await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    dryRun: true,
    uploadZip: join(dir, "missing.zip"),
    minRequiredVersion: "1.1.1",
    changelog: "计划说明",
  });
  assert.equal(dry.shell.dryRun, true);
  assert.equal(dry.shell.registered, false);
  assert.equal(dry.shell.uploadSkipped, true);
  assert.equal(dry.shell.autoRegister, true);
  assert.equal(dry.shell.uploadZip, join(dir, "missing.zip"));
  assert.equal(dry.shell.minRequiredVersion, "1.1.1");
  assert.equal(dry.shell.changelog, "计划说明");
  assert.equal(mock.state.auths.length, 0);
  assert.equal(mock.state.counts.upload, 0);
  assert.equal(mock.state.counts.shell, 0);

  const registered = await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    cookie: "uid=9",
    onlyFlows: ["daily-operations"],
    registerShell: metaPath,
    uploadZip: zipPath,
  });
  assert.equal(registered.shell.registered, true);
  assert.equal(registered.shell.uploaded, true);
  assert.equal(registered.shell.version, "1.2.3");
  assert.equal(registered.shell.minRequiredVersion, "0.12.0");
  assert.equal(registered.shell.downloadUrl, `/api/pagelens/flows/shells/${sha256}.zip`);
  assert.equal(mock.state.counts.upload, 1);
  assert.equal(mock.state.counts.shell, 1);
  const upload = mock.state.uploads[0];
  assert.equal(upload.fileNameHeader, encodeURIComponent("壳 v1.zip"));
  assert.equal(upload.contentType.includes("application/zip"), true);
  assert.equal(upload.token, "tok");
  assert.equal(upload.cookie, "uid=9");
  assert.deepEqual(upload.bytes, bytes);
  const shell = mock.state.shells[0];
  assert.equal(shell.extensionId, "metaextid0123456789abcdefghij");
  assert.equal(shell.version, "1.2.3");
  assert.equal(shell.zipSha256, sha256);
  assert.equal(shell.sizeBytes, bytes.length);
  assert.equal(shell.minRequiredVersion, "0.12.0");
  assert.equal(shell.downloadUrl, `/api/pagelens/flows/shells/${sha256}.zip`);

  await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    onlyFlows: ["daily-operations"],
    registerShell: metaPath,
    uploadZip: zipPath,
    minRequiredVersion: "3.0.0",
    downloadUrl: "https://cdn.example/keep.zip",
    changelog: "覆盖说明",
  });
  assert.equal(mock.state.shells[1].minRequiredVersion, "3.0.0");
  assert.equal(mock.state.shells[1].downloadUrl, "https://cdn.example/keep.zip");
  assert.equal(mock.state.shells[1].changelog, "覆盖说明");
  assert.equal(mock.state.shells[1].version, "1.2.3");
  assert.equal(mock.state.counts.upload, 2);

  mock.state.uploadShaOverride = "cd".repeat(32);
  await assert.rejects(
    () => syncFlowsToAgentNode({
      baseUrl: mock.url,
      token: "tok",
      onlyFlows: ["daily-operations"],
      registerShell: metaPath,
      uploadZip: zipPath,
    }),
    new RegExp(`上传 ZIP 的 zipSha256 与 release-meta.json 不一致: ${"cd".repeat(32)} != ${sha256}`),
  );
  assert.equal(mock.state.counts.shell, 2);
  assert.equal(mock.state.counts.upload, 3);

  mock.state.uploadShaOverride = null;
  mock.state.uploadExtensionId = "autoextid0123456789abcdefgh";
  mock.state.uploadVersion = "0.21.4";
  const auto = await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    onlyFlows: ["daily-operations"],
    uploadZip: zipPath,
    minRequiredVersion: "1.8.0",
    changelog: "自动登记",
  });
  assert.equal(auto.shell.registered, true);
  assert.equal(auto.shell.uploaded, true);
  assert.equal(auto.shell.extensionId, "autoextid0123456789abcdefgh");
  assert.equal(auto.shell.version, "0.21.4");
  assert.equal(auto.shell.minRequiredVersion, "1.8.0");
  const autoShell = mock.state.shells[2];
  assert.equal(autoShell.extensionId, "autoextid0123456789abcdefgh");
  assert.equal(autoShell.version, "0.21.4");
  assert.equal(autoShell.zipSha256, sha256);
  assert.equal(autoShell.sizeBytes, bytes.length);
  assert.equal(autoShell.minRequiredVersion, "1.8.0");
  assert.equal(autoShell.changelog, "自动登记");
  assert.equal(autoShell.downloadUrl, `/api/pagelens/flows/shells/${sha256}.zip`);
  assert.equal(mock.state.counts.shell, 3);
  assert.equal(mock.state.counts.upload, 4);
});

test("CGW -702 登录失效时立即报错", async (t) => {
  const mock = await startOpsMock();
  t.after(() => mock.close());

  mock.state.cgwEnvelope = { success: false, msg: "会话失效", data: [] };
  await assert.rejects(
    () => syncFlowsToAgentNode({ baseUrl: mock.url, token: "tok", onlyFlows: ["daily-operations"] }),
    /CGW 登录态已失效或网关拒绝：会话失效/,
  );
  assert.equal(mock.state.counts.createFlow, 0);

  mock.state.cgwEnvelope = { code: -702, msg: "token校验失败", data: { nested: true } };
  await assert.rejects(
    () => syncFlowsToAgentNode({ baseUrl: mock.url, token: "tok", onlyFlows: ["daily-operations"] }),
    (error) => {
      assert.match(error.message, /CGW 登录态已失效或网关拒绝：token校验失败/);
      assert.equal(error instanceof TypeError, false);
      assert.equal(/is not iterable/.test(error.message), false);
      return true;
    },
  );
  assert.equal(mock.state.counts.createFlow, 0);

  mock.state.cgwEnvelope = { success: false, code: -702, msg: "登录已过期" };
  await assert.rejects(
    () => syncFlowsToAgentNode({ baseUrl: mock.url, token: "tok", onlyFlows: ["daily-operations"] }),
    /CGW 登录态已失效或网关拒绝：登录已过期/,
  );

  mock.state.cgwEnvelope = { code: "-702", msg: "字符串错误码", data: [] };
  await assert.rejects(
    () => syncFlowsToAgentNode({ baseUrl: mock.url, token: "tok", onlyFlows: ["daily-operations"] }),
    /CGW 登录态已失效或网关拒绝：字符串错误码/,
  );

  mock.state.cgwEnvelope = { msg: "网关拒绝", code: 1001 };
  await assert.rejects(
    () => syncFlowsToAgentNode({ baseUrl: mock.url, token: "tok", onlyFlows: ["daily-operations"] }),
    /CGW 登录态已失效或网关拒绝：网关拒绝/,
  );
  assert.equal(mock.state.counts.createFlow, 0);
});

test("--cross-border-only 排除小红书工作流且 --exclude-flows 支持按 ID 排除", async (t) => {
  const mock = await startOpsMock();
  t.after(() => mock.close());

  const cbSummary = await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    crossBorderOnly: true,
    dryRun: true,
  });
  const cbFlowIds = cbSummary.synced.map((item) => item.flowId);
  assert.equal(cbFlowIds.includes("xhs-lead-discovery"), false);
  assert.equal(cbFlowIds.includes("web-page-collector"), false);
  assert.equal(cbFlowIds.includes("temu-product-listing"), true);
  assert.equal(cbFlowIds.includes("tiktok-product-data"), true);
  assert.equal(cbFlowIds.includes("daily-operations"), true);
  assert.equal(cbSummary.totalFlows, 25);
  assert.equal(cbFlowIds.length, 23);
  assert.equal(cbFlowIds.length, cbSummary.totalFlows - 2);

  const exSummary = await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    crossBorderOnly: true,
    excludeFlows: ["tiktok-mx-draft", "shein-product-listing"],
    dryRun: true,
  });
  const exFlowIds = exSummary.synced.map((item) => item.flowId);
  assert.equal(exFlowIds.includes("xhs-lead-discovery"), false);
  assert.equal(exFlowIds.includes("web-page-collector"), false);
  assert.equal(exFlowIds.includes("tiktok-mx-draft"), false);
  assert.equal(exFlowIds.includes("shein-product-listing"), false);
  assert.equal(exFlowIds.length, cbFlowIds.length - 2);
});

test("--shell-only 仅上传并登记插件壳，不触发任何工作流创建或发布", async (t) => {
  const mock = await startOpsMock();
  t.after(() => mock.close());

  const tmpDir = await mkdtemp(join(tmpdir(), "pagelens-shell-only-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const bytes = Buffer.from("PK\x03\x04shell-only-merchant-zip", "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const zipPath = join(tmpDir, "pagelens-cross-border-prod-0.14.0.zip");
  const metaPath = join(tmpDir, "release-meta-merchant.json");
  await writeFile(zipPath, bytes);
  await writeFile(metaPath, JSON.stringify({
    channel: "prod",
    extensionId: "eefdmdhlmahmofbofopmkaagpjmilafj",
    shellVersion: "0.14.0",
    minRequiredVersion: "0.12.0",
    zipSha256: sha256,
    sizeBytes: bytes.length,
  }));

  const summary = await syncFlowsToAgentNode({
    baseUrl: mock.url,
    token: "tok",
    shellOnly: true,
    uploadZip: zipPath,
    registerShell: metaPath,
  });
  assert.equal(summary.synced.length, 0);
  assert.equal(mock.state.counts.createFlow, 0);
  assert.equal(mock.state.counts.createRelease, 0);
  assert.equal(mock.state.counts.upload, 1);
  assert.equal(mock.state.counts.shell, 1);
  assert.equal(summary.shell.registered, true);
  assert.equal(summary.shell.uploaded, true);
  assert.equal(summary.shell.extensionId, "eefdmdhlmahmofbofopmkaagpjmilafj");
  assert.equal(summary.shell.version, "0.14.0");
  assert.equal(summary.shell.downloadUrl, `/api/pagelens/flows/shells/${sha256}.zip`);
});
