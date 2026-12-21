import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  buildReleaseSignatureMessage,
  DeviceRevokedError,
  FLOW_RELEASE_STORAGE_KEYS,
  FLOW_SCHEMA_VERSION_MAX,
  gatewayOriginPattern,
  isDeviceRevokedResponse,
  normalizeBaseUrl,
} from "../lib/flow-release/contract.js";
import { createMemoryStorage } from "../lib/flow-release/cache.js";
import { createSidepanelFlowRelease, rotateDeviceIdForDirect } from "../lib/flow-release/index.js";
import {
  createFlowReleaseClient,
  fetchGatewayIdentity,
  getDefaultFlowReleaseClient,
  loadFlowReleaseConfig,
  saveFlowReleaseConfig,
  setDefaultFlowReleaseClientForTest,
} from "../lib/flow-release/client.js";
import { buildKeySetSignatureMessage, encodeBase64, hashPayload } from "../lib/flow-release/verify.js";

const NOW = Date.parse("2026-12-08T08:00:00.000Z");
const SERVER_TIME = "2026-12-08T08:00:05.000Z";
const FLOW_ID = "xhs-lead-discovery";
const BASE = "https://gateway.example.invalid/aipaas-cgw/ai-agent-node";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function authWall(status, kind) {
  if (kind === "html") {
    return new Response("<!doctype html><html><body>请登录公司网关</body></html>", {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  return jsonResponse({ ok: false, error: "unauthorized", loginUrl: "/login" }, status);
}

const AUTH_LOGIN_MESSAGE = "未登录公司网关，请先打开网关页面登录后重试。";

function routeOf(url) {
  return String(url).split("?")[0].split("/").pop();
}

function flowBody(extra = {}) {
  return {
    flowId: FLOW_ID,
    implVersion: "1.4.0",
    selectors: { card: ".note" },
    copy: { title: "发现" },
    limits: { daily: 20 },
    xhs: { dryRun: true },
    ...extra,
  };
}

async function makeSigner(id) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  return {
    id,
    spki,
    async sign(message) {
      const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(message)));
      return encodeBase64(signature);
    },
  };
}

async function signedRelease(signer, value, overrides = {}) {
  const hashed = await hashPayload(value);
  const envelope = {
    flowId: FLOW_ID,
    version: "1.4.2",
    channel: "prod",
    schemaVersion: 1,
    contentSha256: hashed.sha256,
    sizeBytes: hashed.sizeBytes,
    shellMinVersion: "0.12.0",
    shellMaxVersion: "0.13.0",
    notAfter: "2027-01-08T00:00:00.000Z",
    signingKeyId: signer.id,
    serial: 3,
    rollbackEpoch: 0,
    ...overrides,
  };
  envelope.signature = await signer.sign(buildReleaseSignatureMessage(envelope));
  return { envelope, payload: value, hashed };
}

function allowFlow(pack, extra = {}) {
  return {
    flow_id: FLOW_ID,
    decision: "allow",
    unchanged: false,
    release: pack.envelope,
    params_cap: { tier: "conservative", maxPerRun: 2 },
    offline_policy: "fail_closed",
    ttl_sec: 0,
    ...extra,
  };
}

function createHarness({ config, now = () => NOW, routes, getIdentity, onDeviceRevoked }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const call = { url: String(url), init, body };
    calls.push(call);
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "include");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers["Content-Type"], "application/json");
    const produced = await routes({ ...call, route: routeOf(url) });
    if (produced instanceof Response) return produced;
    return jsonResponse(produced ?? { ok: true });
  };
  const storage = createMemoryStorage();
  const client = createFlowReleaseClient({
    fetchImpl,
    storage,
    now,
    getIdentity,
    onDeviceRevoked,
    getConfig: async () => config,
    getShellVersion: async () => "0.12.1",
    headers: { "X-PageLens-Test": "1" },
  });
  return { client, calls, storage };
}

function enabledConfig(signer, extra = {}) {
  return {
    enabled: true,
    baseUrl: BASE,
    deviceId: "device-1",
    accountSlot: "slot-a",
    trustedPublicKeys: { [signer.id]: signer.spki },
    ...extra,
  };
}

test("disabled remote governance stays on the local catalog and does not fetch", async () => {
  const calls = [];
  const client = createFlowReleaseClient({
    fetchImpl: async (url) => {
      calls.push(url);
      throw new Error("network should stay idle");
    },
    getConfig: async () => ({ enabled: true, baseUrl: "  " }),
    getShellVersion: () => "0.12.1",
  });
  assert.deepEqual(await client.fetchCatalog(), { mode: "local" });
  assert.deepEqual(await client.prepareFlowExecution(FLOW_ID, { requireWrite: true }), {
    mode: "local",
    allowed: true,
    payload: null,
    paramsCap: null,
  });
  const reported = await client.reportFlowEvent("run_ok", { flowId: FLOW_ID, releaseId: "rel-1" });
  assert.equal(reported.ok, false);
  assert.equal(reported.skipped, true);
  assert.deepEqual(calls, []);
});

test("resolve then payload is cached and the next unchanged resolve does not download again", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let payloadHits = 0;
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    pack,
    routes: ({ route, body }) => {
      if (route === "resolve") {
        const have = body.flows[0].have_sha256 || "";
        assert.equal(body.shell_version, "0.12.1");
        assert.equal(body.device_id, "device-1");
        assert.equal(body.flows[0].flow_id, FLOW_ID);
        return {
          ok: true,
          server_time: SERVER_TIME,
          revoked_sha256: [],
          flows: [allowFlow(pack, { unchanged: have === pack.hashed.sha256 })],
        };
      }
      if (route === "payload") {
        payloadHits += 1;
        assert.equal(body.content_sha256, pack.hashed.sha256);
        assert.equal(body.schema_version_max, FLOW_SCHEMA_VERSION_MAX);
        return { ok: true, payload: pack.payload, release: pack.envelope, server_time: SERVER_TIME };
      }
      return { ok: true };
    },
  });

  const first = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(first.mode, "remote");
  assert.equal(first.allowed, true);
  assert.equal(first.fromCache, false);
  assert.equal(first.degradedOffline, false);
  assert.equal(first.contentSha256, pack.hashed.sha256);
  assert.deepEqual(first.payload, flowBody());
  assert.deepEqual(first.paramsCap, { tier: "conservative", maxPerRun: 2 });
  assert.equal(payloadHits, 1);
  assert.equal(calls[0].init.headers["X-PageLens-Test"], "1");
  assert.equal(calls[0].url, `${BASE}/api/pagelens/flows/resolve`);

  const second = await client.prepareFlowExecution(FLOW_ID, { requireWrite: true });
  assert.equal(second.allowed, true);
  assert.equal(second.fromCache, true);
  assert.deepEqual(second.payload, flowBody());
  assert.equal(payloadHits, 1);
  assert.equal(calls.filter((call) => routeOf(call.url) === "payload").length, 1);
  assert.equal(calls.at(-1).body.flows[0].have_sha256, pack.hashed.sha256);
});

const accountA = { tenantId: "tenant-a", userId: "user-a", identify: "1", edition: "0" };
const accountB = { ...accountA, userId: "user-b" };

async function accountHarness() {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  // ai-agent-node 选版序号按账号分配，两个账号可共用完全相同的已签名版本。
  const { serial, rollbackEpoch, ...release } = pack.envelope;
  const state = { identity: accountA, serial, online: true, switchDuring: null };
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    getIdentity: async baseUrl => {
      assert.equal(baseUrl, BASE);
      return state.identity;
    },
    routes: ({ route, body }) => {
      if (!state.online) throw new Error("network down");
      if (route === state.switchDuring) state.identity = accountB;
      if (route === "resolve") {
        const unchanged = body.flows[0].have_sha256 === pack.hashed.sha256;
        return { ok: true, serverTime: SERVER_TIME, flows: [
          allowFlow(pack, { release, serial: state.serial, rollbackEpoch, unchanged, offline_policy: "cache_ttl", ttl_sec: 600 }),
        ] };
      }
      if (route === "payload") return { ok: true, payload: pack.payload, release };
      return { ok: true };
    },
  });
  return { state, calls, prepare: () => client.prepareFlowExecution(FLOW_ID) };
}

test("workflow serials follow the gateway account without changing Bot routing", async () => {
  const { state, calls, prepare } = await accountHarness();
  state.serial = 90;
  assert.equal((await prepare()).allowed, true);
  for (const identity of [accountB, { ...accountA, tenantId: "tenant-b" },
    { ...accountA, identify: "0" }, { ...accountA, edition: "1" }]) {
    state.identity = identity;
    state.online = false;
    assert.equal((await prepare()).allowed, false, "the previous account's offline read must stay private");
    state.online = true;
    state.serial = 1;
    const switched = await prepare();
    assert.equal(switched.allowed, true, switched.reason);
    assert.equal(switched.verifiedIdentity.scope, [identity.tenantId, identity.userId, identity.identify, identity.edition].join(":"));
    assert.equal(switched.fromCache, false);
    assert.equal((await prepare()).fromCache, true);
  }
  state.identity = accountA;
  state.serial = 89;
  const older = await prepare();
  assert.equal(older.allowed, false);
  assert.equal(older.decision, "replay");
  for (const { body } of calls) {
    assert.equal(body.account_slot, "slot-a");
    assert.equal(body.device_id, "device-1");
  }
});

test("missing or incomplete identity never enables a warm offline read", async () => {
  const { state, prepare } = await accountHarness();
  assert.equal((await prepare()).allowed, true);
  state.online = false;
  for (const identity of [null, { ...accountA, userId: "" }]) {
    state.identity = identity;
    const denied = await prepare();
    assert.equal(denied.allowed, false);
    assert.equal(denied.decision, "identity_unavailable");
    assert.equal(denied.degradedOffline, false);
    assert.equal(denied.payload, null);
  }
});

test("switching accounts during download or an unchanged resolve cannot advance the original serial", async () => {
  for (const route of ["payload", "resolve"]) {
    const { state, prepare } = await accountHarness();
    if (route === "resolve") assert.equal((await prepare()).allowed, true);
    state.serial = 90;
    state.switchDuring = route;
    const denied = await prepare();
    assert.equal(denied.allowed, false);
    assert.equal(denied.decision, "identity_changed");
    assert.equal(denied.payload, null);
    state.identity = accountA;
    state.switchDuring = null;
    state.serial = 4;
    assert.equal((await prepare()).allowed, true);
  }
});

test("a one-byte payload change fails verification and reports verify_fail", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  const canonical = new TextDecoder().decode(pack.hashed.bytes);
  const tampered = canonical.replace('"daily":20', '"daily":21');
  assert.equal(tampered.length, canonical.length);
  assert.notEqual(tampered, canonical);
  const events = [];
  const { client } = createHarness({
    config: enabledConfig(root),
    routes: ({ route, body }) => {
      if (route === "resolve") {
        return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })] };
      }
      if (route === "payload") return { ok: true, payload: tampered, release: pack.envelope };
      if (route === "report") {
        events.push(body);
        return jsonResponse({ ok: false, error: "unavailable" }, 500);
      }
      return { ok: true };
    },
  });

  const result = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(result.allowed, false);
  assert.equal(result.decision, "hash_mismatch");
  assert.equal(result.payload, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "verify_fail");
  assert.equal(events[0].flow_id, FLOW_ID);
  assert.equal(events[0].detail.code, "hash_mismatch");

  const offline = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(offline.allowed, false);
});

test("revokedSha256 drops the cached payload and refuses execution", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let resolves = 0;
  let online = true;
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (!online) throw new Error("network down");
      if (route === "resolve") {
        resolves += 1;
        if (resolves > 1) {
          return {
            ok: true,
            server_time: SERVER_TIME,
            revoked_sha256: [pack.hashed.sha256],
            flows: [{ flow_id: FLOW_ID, decision: "none" }],
          };
        }
        return {
          ok: true,
          server_time: SERVER_TIME,
          flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })],
        };
      }
      if (route === "payload") return { payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  const cached = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(cached.allowed, true);
  const revoked = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.decision, "none");
  assert.match(revoked.message, /没有可用/);
  online = false;
  const offline = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(offline.allowed, false);
  assert.notEqual(offline.degradedOffline, true);
  assert.equal(calls.filter((call) => routeOf(call.url) === "payload").length, 1);
});

test("deny_entitlement refuses execution and blocks a previously cached read", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let phase = "allow";
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (phase === "offline") throw new Error("network down");
      if (route === "resolve") {
        if (phase === "deny") {
          return {
            ok: true,
            server_time: SERVER_TIME,
            shell_update: null,
            flows: [{ flow_id: FLOW_ID, decision: "deny_entitlement", reason: "未开通" }],
          };
        }
        return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })] };
      }
      if (route === "payload") return { payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  assert.equal((await client.prepareFlowExecution(FLOW_ID)).allowed, true);
  const payloadCalls = calls.filter((call) => routeOf(call.url) === "payload").length;
  phase = "deny";
  const denied = await client.prepareFlowExecution(FLOW_ID, { requireWrite: true });
  assert.equal(denied.mode, "remote");
  assert.equal(denied.allowed, false);
  assert.equal(denied.decision, "deny_entitlement");
  assert.equal(denied.upgradeRequired, false);
  assert.equal(denied.message, "未开通");
  phase = "offline";
  const offline = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(offline.allowed, false);
  assert.equal(calls.filter((call) => routeOf(call.url) === "payload").length, payloadCalls);
});

test("deny_shell_too_old asks the operator to upgrade the ZIP shell", async () => {
  const root = await makeSigner("k1");
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      assert.equal(route, "resolve");
      return {
        ok: true,
        server_time: SERVER_TIME,
        shell_update: { latest: "0.13.0", required: true },
        flows: [{ flow_id: FLOW_ID, decision: "deny_shell_too_old" }],
      };
    },
  });
  const result = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(result.allowed, false);
  assert.equal(result.decision, "deny_shell_too_old");
  assert.equal(result.upgradeRequired, true);
  assert.match(result.message, /升级/);
  assert.equal(result.shellUpdate.latest, "0.13.0");
  assert.equal(calls.some((call) => routeOf(call.url) === "payload"), false);
});

test("fetchCatalog normalizes ai-agent-node shellUpdate fields and drops non-http download URLs", async () => {
  const root = await makeSigner("k1");
  let payload = {
    latestVersion: "0.12.2",
    minRequiredVersion: "0.12.1",
    forceUpgrade: false,
    downloadUrl: "https://downloads.example.test/pagelens-0.12.2.zip",
    changelog: "新增目录同步按钮与版本检查卡片",
  };
  const { client } = createHarness({
    config: enabledConfig(root),
    shellVersion: "0.12.1",
    routes: ({ route }) => {
      assert.equal(route, "catalog");
      return {
        ok: true,
        serverTime: SERVER_TIME,
        shellUpdate: payload,
        flows: [{ flowId: FLOW_ID, decision: "allow", version: "1.0.0" }],
      };
    },
  });

  const optional = await client.fetchCatalog();
  assert.equal(optional.ok, true);
  assert.equal(optional.shellVersion, "0.12.1");
  assert.equal(optional.shellUpdate.latestVersion, "0.12.2");
  assert.equal(optional.shellUpdate.latest, "0.12.2");
  assert.equal(optional.shellUpdate.hasUpdate, true);
  assert.equal(optional.shellUpdate.required, false);
  assert.equal(optional.shellUpdate.forceUpgrade, false);
  assert.equal(optional.shellUpdate.downloadUrl, "https://downloads.example.test/pagelens-0.12.2.zip");
  assert.equal(optional.shellUpdate.changelog, "新增目录同步按钮与版本检查卡片");

  payload = {
    latestVersion: "0.13.0",
    minRequiredVersion: "0.13.0",
    forceUpgrade: true,
    downloadUrl: "javascript:alert(1)",
    changelog: "必须升级",
  };
  const forced = await client.fetchCatalog();
  assert.equal(forced.shellUpdate.hasUpdate, true);
  assert.equal(forced.shellUpdate.required, true);
  assert.equal(forced.shellUpdate.forceUpgrade, true);
  assert.equal(forced.shellUpdate.downloadUrl, "");
});

test("fetchCatalog resolves a hosted shell ZIP against baseUrl and rejects other relative URLs", async () => {
  const sha = "ab".repeat(32);
  const root = await makeSigner("k1");
  let downloadUrl = `/api/pagelens/flows/shells/${sha}.zip`;
  const { client } = createHarness({
    config: enabledConfig(root, { baseUrl: `${BASE}/` }),
    shellVersion: "0.12.1",
    routes: () => ({
      ok: true,
      serverTime: SERVER_TIME,
      shellUpdate: {
        latestVersion: "0.12.2",
        downloadUrl,
        zipSha256: sha.toUpperCase(),
        changelog: "托管 ZIP",
      },
      flows: [],
    }),
  });

  const hosted = await client.fetchCatalog();
  assert.equal(hosted.shellUpdate.downloadUrl, `${BASE}/api/pagelens/flows/shells/${sha}.zip`);
  assert.equal(hosted.shellUpdate.zipSha256, sha);

  downloadUrl = "/evil";
  assert.equal((await client.fetchCatalog()).shellUpdate.downloadUrl, "");

  downloadUrl = `//evil.example/api/pagelens/flows/shells/${sha}.zip`;
  assert.equal((await client.fetchCatalog()).shellUpdate.downloadUrl, "");

  downloadUrl = "data:text/plain,zip";
  assert.equal((await client.fetchCatalog()).shellUpdate.downloadUrl, "");

  downloadUrl = `/api/pagelens/flows/shells/${sha.toUpperCase()}.zip`;
  assert.equal((await client.fetchCatalog()).shellUpdate.downloadUrl, "");
});

test("prepareFlowExecution resolves a hosted shell ZIP against config.baseUrl", async () => {
  const sha = "cd".repeat(32);
  const root = await makeSigner("k1");
  let downloadUrl = `/api/pagelens/flows/shells/${sha}.zip`;
  const { client } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      assert.equal(route, "resolve");
      return {
        ok: true,
        server_time: SERVER_TIME,
        shell_update: {
          latest: "0.13.0",
          required: true,
          download_url: downloadUrl,
          zip_sha256: sha.toUpperCase(),
        },
        flows: [{ flow_id: FLOW_ID, decision: "deny_shell_too_old" }],
      };
    },
  });

  const hosted = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(hosted.shellUpdate.downloadUrl, `${BASE}/api/pagelens/flows/shells/${sha}.zip`);
  assert.equal(hosted.shellUpdate.zipSha256, sha);

  downloadUrl = "/evil";
  assert.equal((await client.prepareFlowExecution(FLOW_ID)).shellUpdate.downloadUrl, "");

  downloadUrl = "//evil.example/shell.zip";
  assert.equal((await client.prepareFlowExecution(FLOW_ID)).shellUpdate.downloadUrl, "");
});

test("writes fail closed while a cache_ttl read survives a short outage", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let nowMs = NOW;
  let online = true;
  const { client } = createHarness({
    config: enabledConfig(root),
    now: () => nowMs,
    routes: ({ route }) => {
      if (!online) throw new Error("network down");
      if (route === "resolve") {
        return {
          ok: true,
          server_time: SERVER_TIME,
          flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })],
        };
      }
      if (route === "payload") return { payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  const primed = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(primed.allowed, true);
  assert.equal(primed.offlinePolicy, "cache_ttl");
  online = false;
  const write = await client.prepareFlowExecution(FLOW_ID, { requireWrite: true });
  assert.equal(write.allowed, false);
  assert.equal(write.decision, "offline");
  assert.equal(write.degradedOffline, false);

  const read = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(read.allowed, true);
  assert.equal(read.degradedOffline, true);
  assert.deepEqual(read.payload, flowBody());
  assert.deepEqual(read.paramsCap, { tier: "conservative", maxPerRun: 2 });

  nowMs = NOW + 601_000;
  const expired = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(expired.allowed, false);

  const closed = createFlowReleaseClient({
    fetchImpl: async () => { throw new Error("network down"); },
    storage: createMemoryStorage(),
    now: () => NOW,
    getConfig: async () => enabledConfig(root),
    getShellVersion: async () => "0.12.1",
  });
  const cold = await closed.prepareFlowExecution(FLOW_ID);
  assert.equal(cold.allowed, false);
  assert.equal(cold.degradedOffline, false);
});

test("catalog returns remote decisions and purges revoked payloads", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let phase = "prime";
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (phase === "offline") throw new Error("network down");
      if (route === "catalog") {
        return {
          ok: true,
          server_time: SERVER_TIME,
          shell_update: { latest: "0.12.1" },
          revoked_sha256: [pack.hashed.sha256.toUpperCase()],
          flows: [{
            flow_id: FLOW_ID,
            decision: "allow",
            title: "线索只读",
            description: "仅摘录公开笔记。",
            version: "1.4.2",
            params_cap: { tier: "conservative" },
          }, {
            flow_id: "unknown-flow",
            decision: "deny_entitlement",
          }],
        };
      }
      if (route === "resolve") {
        return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })] };
      }
      if (route === "payload") return { payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  assert.equal((await client.prepareFlowExecution(FLOW_ID)).allowed, true);
  phase = "catalog";
  const catalog = await client.fetchCatalog();
  assert.equal(catalog.mode, "remote");
  assert.equal(catalog.flows[0].flowId, FLOW_ID);
  assert.equal(catalog.flows[0].id, FLOW_ID);
  assert.equal(catalog.flows[0].title, "线索只读");
  assert.deepEqual(catalog.flows[0].paramsCap, { tier: "conservative" });
  assert.equal(catalog.revokedSha256[0], pack.hashed.sha256);
  assert.equal(catalog.serverTime, SERVER_TIME);
  assert.equal(calls.some((call) => call.url === `${BASE}/api/pagelens/flows/catalog`), true);
  phase = "offline";
  const offline = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(offline.allowed, false);
});

test("refreshSigningKeys accepts a root-signed key set and then verifies that key", async () => {
  const root = await makeSigner("k1");
  const next = await makeSigner("k2");
  const pack = await signedRelease(next, flowBody(), { signingKeyId: "k2", serial: 6 });
  const keySet = {
    schemaVersion: 1,
    notAfter: "2027-01-08T00:00:00.000Z",
    signingKeyId: "k1",
    keys: [
      { keyId: "k2", publicKey: next.spki },
      { keyId: "k1", publicKey: root.spki },
    ],
  };
  keySet.signature = await root.sign(buildKeySetSignatureMessage(keySet));
  let keysReady = false;
  const { client } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (route === "keys") return { ...keySet, server_time: SERVER_TIME };
      if (!keysReady) return jsonResponse({ ok: false, error: "too soon" }, 500);
      if (route === "resolve") return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack)] };
      if (route === "payload") return { payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  const refreshed = await client.refreshSigningKeys();
  assert.equal(refreshed.ok, true, refreshed.reason);
  assert.equal(refreshed.keys.k2, next.spki);
  assert.equal(refreshed.keys.k1, root.spki);
  keysReady = true;
  const admitted = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(admitted.allowed, true, admitted.reason);
  assert.equal(admitted.release.signingKeyId, "k2");
});

test("config roundtrip keeps the normalized remote settings and the test seam", async () => {
  const storage = createMemoryStorage();
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, { deviceGeneration: 7 });
  const saved = await saveFlowReleaseConfig({
    enabled: true,
    baseUrl: `${BASE}/`,
    deviceId: "device-9",
    accountSlot: "slot-z",
    trustedPublicKeys: { k1: "abc" },
  }, storage);
  assert.equal(saved.enabled, true);
  assert.equal(saved.baseUrl, BASE);
  const loaded = await loadFlowReleaseConfig(storage);
  assert.equal(loaded.deviceId, "device-9");
  assert.equal(loaded.deviceGeneration, 7);
  assert.equal(loaded.trustedPublicKeys.k1, "abc");

  const client = createFlowReleaseClient({
    storage,
    getConfig: async () => loaded,
    getShellVersion: () => "0.12.1",
  });
  setDefaultFlowReleaseClientForTest(client);
  try {
    assert.equal(getDefaultFlowReleaseClient(), client);
  } finally {
    setDefaultFlowReleaseClientForTest(null);
  }
  const replacement = getDefaultFlowReleaseClient();
  assert.notEqual(replacement, client);
  setDefaultFlowReleaseClientForTest(null);

  const quiet = await client.reportFlowEvent("not-an-event", {});
  assert.equal(quiet.ok, false);
  assert.equal(quiet.code, "bad_event");
});

test("carries flow-level serial and rollbackEpoch from ai-agent-node resolve shape across payload fetch", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  const { serial, rollbackEpoch, ...releaseWithoutCounters } = pack.envelope;
  const { client } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (route === "resolve") {
        return {
          ok: true,
          serverTime: SERVER_TIME,
          flows: [{
            flowId: FLOW_ID,
            decision: "allow",
            unchanged: false,
            serial,
            rollbackEpoch,
            release: { ...releaseWithoutCounters, id: 7 },
            paramsCap: { maxPerRun: 2 },
          }],
        };
      }
      if (route === "payload") {
        return {
          ok: true,
          flowId: FLOW_ID,
          release: { ...releaseWithoutCounters, id: 7 },
          payloadCanonicalJson: new TextDecoder().decode(pack.hashed.bytes),
        };
      }
      return { ok: true };
    },
  });

  const admitted = await client.prepareFlowExecution(FLOW_ID, { mode: "read" });
  assert.equal(admitted.allowed, true, admitted.reason);
  assert.equal(admitted.version, pack.envelope.version);
  assert.equal(admitted.release.serial, serial);
  assert.equal(admitted.release.rollbackEpoch, rollbackEpoch);
});

test("gatewayOriginPattern strips the port and rejects non-http origins", () => {
  assert.equal(
    gatewayOriginPattern("https://192.0.2.12:21006/aipaas-cgw/ai-agent-node"),
    "https://192.0.2.12/*",
  );
  assert.equal(gatewayOriginPattern("http://localhost:3000"), "http://localhost/*");
  assert.equal(gatewayOriginPattern("file:///tmp/pagelens.zip"), "");
  assert.equal(gatewayOriginPattern("javascript:alert(1)"), "");
  assert.equal(gatewayOriginPattern(""), "");
  assert.equal(gatewayOriginPattern("   "), "");
});

test("401 and 403 login pages stay auth_required for catalog and key refresh", async () => {
  const root = await makeSigner("k1");
  for (const status of [401, 403]) {
    for (const kind of ["html", "json"]) {
      const { client, calls } = createHarness({
        config: enabledConfig(root),
        routes: () => authWall(status, kind),
      });
      const catalog = await client.fetchCatalog();
      assert.equal(catalog.mode, "remote");
      assert.equal(catalog.ok, false);
      assert.equal(catalog.code, "auth_required");
      assert.equal(catalog.message, AUTH_LOGIN_MESSAGE);
      assert.equal(catalog.reason, AUTH_LOGIN_MESSAGE);
      assert.notEqual(catalog.code, "network");
      assert.deepEqual(catalog.flows, []);

      const keys = await client.refreshSigningKeys();
      assert.equal(keys.ok, false);
      assert.equal(keys.code, "auth_required");
      assert.equal(keys.reason, AUTH_LOGIN_MESSAGE);
      assert.notEqual(keys.code, "network");
      assert.equal(calls.length, 2);
    }
  }
});

test("HTTP 200 resolve failures never reuse a warm read cache or expose gateway details", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  const allowed = allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 });
  let response = { ok: true, server_time: SERVER_TIME, flows: [allowed] };
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => route === "resolve" ? response : { payload: pack.payload, release: pack.envelope },
  });
  assert.equal((await client.prepareFlowExecution(FLOW_ID)).allowed, true);
  for (const [body, code, message] of [
    [{ code: -702, msg: "private detail" }, "auth_required", AUTH_LOGIN_MESSAGE],
    [{ data: { code: "-702" } }, "auth_required", AUTH_LOGIN_MESSAGE],
    [{ ok: false, error: "private detail" }, "gateway_error", "公司网关未能确认工作流权限"],
    [{ code: -500, data: { code: 0, ok: true, flows: [allowed] } }, "gateway_error", "公司网关未能确认工作流权限"],
    [{ flows: [] }, "missing_decision", "网关未返回当前工作流的执行决定"],
    [{ flows: [{ flowId: FLOW_ID, message: "private detail" }] }, "missing_decision", "网关未返回当前工作流的执行决定"],
    [{ flows: [{ flowId: "other", decision: "allow" }] }, "missing_decision", "网关未返回当前工作流的执行决定"],
    [{ ...allowed, flow_id: "other" }, "missing_decision", "网关未返回当前工作流的执行决定"],
    [{ data: { flowId: FLOW_ID, decision: "none" } }, "none", "没有可用的工作流版本。"],
  ]) {
    response = body;
    const result = await client.prepareFlowExecution(FLOW_ID, { requireWrite: false });
    assert.equal(result.allowed, false);
    assert.equal(result.degradedOffline, false);
    assert.equal(result.decision, code);
    assert.ok(result.message.includes(message));
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
  assert.equal(calls.filter(call => routeOf(call.url) === "payload").length, 1);
});

test("device revocation is terminal for every device-bound Flow Release endpoint", async (t) => {
  const root = await makeSigner("k1");
  const cachedPack = await signedRelease(root, flowBody());
  const newerPack = await signedRelease(root, flowBody({ implVersion: "1.5.0" }), { version: "1.5.0", serial: 4 });
  const config = enabledConfig(root);
  const prepare = (client) => client.prepareFlowExecution(FLOW_ID, { requireWrite: false });
  const endpoints = [
    ["catalog", (client) => client.fetchCatalog(), ["catalog"]],
    ["resolve", prepare, ["resolve"]],
    ["payload", prepare, ["resolve", "payload"]],
    ["report", (client) => client.reportFlowEvent("run_ok", { flowId: FLOW_ID }), ["report"]],
    ["keys", (client) => client.refreshSigningKeys(), ["keys"]],
  ];
  const revocations = [
    ["410 JSON", 410, () => jsonResponse({ reason: "removed_by_admin" }, 410), "removed_by_admin"],
    ["410 empty", 410, () => new Response(null, { status: 410 })],
    ["410 non-JSON", 410, () => new Response("<html>Gone</html>", { status: 410 })],
    ["410 with another device", 410, () => jsonResponse({ deviceId: "pl-other-stale" }, 410), undefined, "pl-other-stale"],
    ["200 error", 200, () => jsonResponse({ error: "device_revoked" })],
    ["200 code", 200, () => jsonResponse({ code: "DEVICE_REVOKED" })],
    ["200 nested code", 200, () => jsonResponse({ data: { code: "DEVICE_REVOKED" } })],
  ];

  for (const [route, execute, expectedRoutes] of endpoints) {
    const preparesFlow = route === "resolve" || route === "payload";
    for (const [name, status, makeResponse, reason = "device_revoked", reportedDeviceId] of revocations) {
      await t.test(`${route} with ${name}`, async () => {
        const notices = [];
        let respondToTarget;
        let pack = cachedPack;
        const { client, calls } = createHarness({
          config,
          onDeviceRevoked: (notice) => notices.push(notice),
          routes: ({ route: requestedRoute }) => {
            if (requestedRoute === route && respondToTarget) return respondToTarget();
            if (requestedRoute === "resolve") {
              return {
                ok: true,
                server_time: SERVER_TIME,
                flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })],
              };
            }
            if (requestedRoute === "payload") return { payload: pack.payload, release: pack.envelope };
            assert.fail(`Unexpected route: ${requestedRoute}`);
          },
        });
        const primed = await prepare(client);
        assert.equal(primed.allowed, true, primed.reason);
        assert.equal(primed.offlinePolicy, "cache_ttl");

        if (route === "payload") pack = newerPack;
        if (preparesFlow) {
          respondToTarget = () => { throw new TypeError("network down"); };
          const offline = await prepare(client);
          assert.equal(offline.allowed, true, offline.reason);
          assert.equal(offline.degradedOffline, true);
          assert.deepEqual(offline.payload, cachedPack.payload);
        }

        calls.length = 0;
        respondToTarget = makeResponse;
        const revoked = await execute(client);
        assert.equal(revoked.ok, false);
        assert.equal(revoked.deviceRevoked, true);
        assert.equal(revoked.code, "DEVICE_REVOKED");
        assert.equal(revoked.error, "device_revoked");
        assert.equal(revoked.status, status);
        assert.equal(revoked.deviceId, config.deviceId);
        assert.equal(revoked.reportedDeviceId, reportedDeviceId);
        assert.equal(revoked.requestGeneration, 0);
        assert.deepEqual(notices, [{
          deviceId: config.deviceId,
          requestGeneration: 0,
          ...(reportedDeviceId ? { reportedDeviceId } : {}),
          status,
          code: "DEVICE_REVOKED",
          error: "device_revoked",
          reason,
        }]);
        assert.deepEqual(calls.map(({ url }) => routeOf(url)), expectedRoutes);
        assert.ok(calls.every(({ body }) => body.device_id === config.deviceId));
        if (route === "catalog") assert.deepEqual(revoked.flows, []);
        if (preparesFlow) {
          assert.equal(revoked.allowed, false);
          assert.equal(revoked.decision, "device_revoked");
          assert.equal(revoked.degradedOffline, false);
          assert.equal(revoked.payload, null);
          assert.equal(revoked.paramsCap, null);
          assert.equal(calls[0].body.flows[0].have_sha256, cachedPack.hashed.sha256);
          if (route === "payload") assert.equal(calls[1].body.content_sha256, newerPack.hashed.sha256);
        }
      });
    }
  }
});

test("catalog and report persist terminal state for the requesting device even if the 410 names another device", async (t) => {
  const deviceId = "pl-current";
  const requestGeneration = 7;
  const reportedDeviceId = "pl-other-stale";
  const { config, deviceId: storedId, revokedState } = FLOW_RELEASE_STORAGE_KEYS;
  const endpoints = [
    ["catalog", (client) => client.fetchCatalog()],
    ["report", (client) => client.reportFlowEvent("run_ok", { flowId: FLOW_ID })],
  ];

  for (const [endpoint, execute] of endpoints) {
    await t.test(endpoint, async (t) => {
      const memory = {
        [config]: { enabled: true, baseUrl: BASE, deviceId, deviceGeneration: requestGeneration },
        [storedId]: deviceId,
      };
      const notices = [];
      const previousChrome = globalThis.chrome;
      t.after(() => {
        if (previousChrome === undefined) delete globalThis.chrome;
        else globalThis.chrome = previousChrome;
      });
      globalThis.chrome = {
        runtime: {
          getURL: path => "chrome-extension://fixture/" + path,
          getManifest: () => ({ version: "0.12.1" }),
          async sendMessage(message) { notices.push(message); },
        },
        storage: { local: {
          async get(key) { return key === null ? { ...memory } : { [key]: memory[key] }; },
          async set(values) { Object.assign(memory, values); },
          async remove(key) { delete memory[key]; },
        } },
      };
      const calls = [];
      t.mock.method(globalThis, "fetch", async (url, init) => {
        const route = routeOf(url);
        if (route === "flow-release-defaults.json") return jsonResponse({}, 404);
        const body = JSON.parse(init.body);
        calls.push([route, body.device_id]);
        return jsonResponse({ deviceId: reportedDeviceId }, 410);
      });

      const release = await createSidepanelFlowRelease();
      const result = await execute(release);
      assert.equal(result.deviceRevoked, true);
      assert.equal(result.deviceId, deviceId);
      assert.equal(result.reportedDeviceId, reportedDeviceId);
      assert.equal(result.requestGeneration, requestGeneration);
      assert.equal(memory[revokedState]?.revokedDeviceId, deviceId);
      assert.equal(memory[revokedState]?.revoked, true);
      assert.equal(memory[config].deviceId, undefined);
      assert.equal(memory[storedId], undefined);
      assert.ok(notices.some(notice => notice.deviceId === deviceId && notice.revokedState?.revoked === true));
      assert.equal((await execute(release)).deviceRevoked, true);
      assert.deepEqual(calls, [[endpoint, deviceId]]);
    });
  }
});

test("a revocation from an earlier device generation is rejected even when the ID matches", async (t) => {
  for (const reconnectBeforeReply of [true, false]) {
    await t.test(reconnectBeforeReply ? "reconnect before response" : "reconnect before persistence", async () => {
      const requestStarted = Promise.withResolvers();
      const reply = Promise.withResolvers();
      const config = { enabled: true, baseUrl: BASE, deviceId: "pl-current", deviceGeneration: 7 };
      const notices = [];
      let attempts = 0;
      const { client } = createHarness({
        config,
        onDeviceRevoked(notice) {
          attempts += 1;
          if (!reconnectBeforeReply && attempts === 1) config.deviceGeneration += 1;
          if (notice.requestGeneration !== config.deviceGeneration) return false;
          notices.push(notice);
        },
        routes: ({ body }) => {
          requestStarted.resolve(body.device_id);
          return reply.promise;
        },
      });
      const pending = client.fetchCatalog();
      assert.equal(await requestStarted.promise, config.deviceId);
      if (reconnectBeforeReply) config.deviceGeneration += 1;
      reply.resolve(jsonResponse({ deviceId: config.deviceId }, 410));
      assert.equal((await pending).code, "device_changed");
      assert.equal(attempts, reconnectBeforeReply ? 0 : 1);
      assert.deepEqual(notices, []);

      const current = await client.fetchCatalog();
      assert.equal(current.deviceRevoked, true);
      assert.equal(current.requestGeneration, config.deviceGeneration);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].requestGeneration, config.deviceGeneration);
    });
  }
});

test("deleteDevice sends an authenticated DELETE and distinguishes confirmed removal from failure", async (t) => {
  const deviceId = "device / beta?#";
  const receipt = {
    revokedTokenCount: 2,
    cancelledTaskCount: 3,
    cleanedBotBindingCount: 5,
    closedSseCount: 7,
  };
  const deleted = { ok: true, deleted: true, deviceId };
  const cases = [
    ["200 flat receipt", 200, "deleted", () => jsonResponse({ ...deleted, ...receipt })],
    ["202 nested receipt", 202, "deleted", () => jsonResponse({ code: 0, data: { ...deleted, receipt } }, 202)],
    ["404 already absent", 404, "already_absent", () => jsonResponse({ error: "not_found" }, 404)],
    ["410 already absent", 410, "already_absent", () => new Response(null, { status: 410 })],
    ["401 login required", 401, "auth_required", () => authWall(401, "html")],
    ["403 login required", 403, "auth_required", () => authWall(403, "json")],
    ["200 login required", 200, "auth_required", () => jsonResponse({ data: { code: -702 } })],
    ["network offline", null, "offline", () => { throw new TypeError("Failed to fetch"); }],
    ["500 unconfirmed", 500, "http_error", () => jsonResponse({ ...deleted, receipt }, 500)],
    ["204 missing receipt", 204, "http_error", () => new Response(null, { status: 204 })],
    ["200 receipt for another device", 200, "http_error", () => jsonResponse({ ...deleted, deviceId: "other", receipt })],
  ];

  for (const [name, httpStatus, outcome, respond] of cases) {
    await t.test(name, async () => {
      const calls = [];
      const revoked = [];
      const client = createFlowReleaseClient({
        getConfig: { enabled: true, baseUrl: BASE, deviceId: "configured-device", industryCode: "23" },
        onDeviceRevoked: (notice) => revoked.push(notice),
        fetchImpl: async (url, init) => {
          calls.push({ url, init });
          return respond();
        },
      });

      const result = await client.deleteDevice({ deviceId });
      const remoteRemoved = outcome === "deleted" || outcome === "already_absent";
      assert.equal(result.ok, remoteRemoved);
      assert.equal(result.remoteRemoved, remoteRemoved);
      assert.equal(result.outcome, outcome);
      assert.equal(result.httpStatus, httpStatus);
      assert.equal(result.deviceId, deviceId);
      assert.deepEqual(result.receipt, outcome === "deleted" ? receipt : undefined);
      if (outcome === "auth_required") assert.equal(result.message, AUTH_LOGIN_MESSAGE);
      assert.deepEqual(revoked, []);
      assert.equal(calls.length, 1);
      const [{ url, init }] = calls;
      assert.equal(url, `${BASE}/api/pagelens/devices/device%20%2F%20beta%3F%23`);
      assert.equal(init.method, "DELETE");
      assert.equal(init.body, undefined);
      assert.equal(init.credentials, "include");
      assert.equal(init.cache, "no-store");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Accept, "application/json");
      assert.equal(init.headers["x-industry-code"], "23");
    });
  }
});

test("a payload envelope for another flow or digest is rejected before it can replace the request", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  const wrongSha = "ab".repeat(32);
  let swap = "flow";
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (route === "resolve") return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack)] };
      if (route === "payload") {
        const release = swap === "flow"
          ? { ...pack.envelope, flowId: "product-listing" }
          : { ...pack.envelope, contentSha256: wrongSha };
        return { ok: true, payload: pack.payload, release, server_time: SERVER_TIME };
      }
      return { ok: true };
    },
  });

  const wrongFlow = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(wrongFlow.allowed, false);
  assert.equal(wrongFlow.decision, "bad_envelope");
  assert.equal(wrongFlow.payload, null);
  assert.match(wrongFlow.message, /载荷信封与请求的工作流或摘要不一致/);

  swap = "sha";
  const wrongHash = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(wrongHash.allowed, false);
  assert.equal(wrongHash.decision, "bad_envelope");
  assert.equal(wrongHash.payload, null);
  assert.match(wrongHash.message, /载荷信封与请求的工作流或摘要不一致/);
  assert.equal(calls.filter((call) => routeOf(call.url) === "report").length, 0);
  assert.equal(calls.filter((call) => routeOf(call.url) === "payload").length, 2);
});

test("allow plus a top-level forceUpgrade still refuses the shell as too old", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  const { client, calls } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      assert.equal(route, "resolve");
      return {
        ok: true,
        server_time: SERVER_TIME,
        shellUpdate: {
          latestVersion: "0.13.0",
          forceUpgrade: true,
          downloadUrl: "https://downloads.example.test/pagelens-0.13.0.zip",
        },
        flows: [allowFlow(pack)],
      };
    },
  });
  const result = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(result.allowed, false);
  assert.equal(result.decision, "deny_shell_too_old");
  assert.equal(result.upgradeRequired, true);
  assert.equal(result.payload, null);
  assert.match(result.message, /升级/);
  assert.equal(result.shellUpdate.forceUpgrade, true);
  assert.equal(result.shellUpdate.required, true);
  assert.equal(calls.some((call) => routeOf(call.url) === "payload"), false);
});

test("a slow pending reportFlowEvent does not block prepareFlowExecution", async () => {
  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let finishReport;
  let markReportStarted;
  const reportStarted = new Promise((resolve) => { markReportStarted = resolve; });
  const { client } = createHarness({
    config: enabledConfig(root),
    routes: ({ route }) => {
      if (route === "report") {
        markReportStarted();
        return new Promise((done) => { finishReport = () => done({ ok: true }); });
      }
      if (route === "resolve") return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack)] };
      if (route === "payload") return { ok: true, payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  const pendingReport = client.reportFlowEvent("run_ok", { flowId: FLOW_ID, detail: { kind: "collection" } });
  await reportStarted;

  let prepareSettled = false;
  const prepared = await client.prepareFlowExecution(FLOW_ID);
  prepareSettled = true;

  assert.equal(prepareSettled, true);
  assert.equal(prepared.allowed, true);
  assert.equal(typeof finishReport, "function");
  finishReport();
  const reportResult = await pendingReport;
  assert.equal(reportResult.ok, true);
});

test("fetchGatewayIdentity normalizes trailing slashes, returns null on empty baseUrl, and guards AbortSignal.timeout", async () => {
  const seen = [];
  const fetchStub = async (url, init) => {
    seen.push({ url: String(url), init });
    return jsonResponse({ code: 0, data: { tenantId: "tenant-a", userId: "90071992547409931", identify: 1, clientType: 0 } });
  };

  for (const blank of ["", "   ", "/", "///", null, undefined]) {
    assert.equal(await fetchGatewayIdentity(blank, fetchStub), null);
  }
  assert.equal(seen.length, 0);

  for (const input of [`${BASE}/`, `  ${BASE}///  `, BASE]) {
    const identity = await fetchGatewayIdentity(input, fetchStub);
    assert.deepEqual(identity, {
      tenantId: "tenant-a",
      userId: "90071992547409931",
      identify: "1",
      edition: "0",
      scope: "tenant-a:90071992547409931:1:0",
    });
    const call = seen.at(-1);
    assert.equal(call.url, `${BASE}/api/identity`);
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.credentials, "include");
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.init.headers.Accept, "application/json");
    assert.ok(call.init.signal instanceof AbortSignal);
  }

  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  try {
    const withoutTimeout = await fetchGatewayIdentity(`${BASE}/`, fetchStub);
    assert.equal(withoutTimeout.scope, "tenant-a:90071992547409931:1:0");
    assert.equal(Object.hasOwn(seen.at(-1).init, "signal"), false);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }

  const originalAbortSignal = globalThis.AbortSignal;
  globalThis.AbortSignal = undefined;
  try {
    const withoutAbortSignal = await fetchGatewayIdentity(`${BASE}/`, fetchStub);
    assert.equal(withoutAbortSignal.scope, "tenant-a:90071992547409931:1:0");
    assert.equal(Object.hasOwn(seen.at(-1).init, "signal"), false);
  } finally {
    globalThis.AbortSignal = originalAbortSignal;
  }
});

test("fetchGatewayIdentity returns null on HTTP 200 HTML/non-JSON responses and prepareFlowExecution fails closed", async () => {
  const htmlInterstitial = () => new Response("<!doctype html><html><body>SSO Login</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const nonIdentityResponses = [
    htmlInterstitial,
    () => new Response(JSON.stringify(accountA), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }),
    () => new Response("", { status: 200 }),
    () => new Response("{broken", { status: 200, headers: { "Content-Type": "application/json" } }),
    () => jsonResponse(["tenant-a"]),
    () => jsonResponse("ok"),
    () => jsonResponse(null),
    () => new Response("server error", { status: 500 }),
    () => jsonResponse({ ok: false, tenantId: "tenant-a", userId: "user-a", identify: "1", edition: "0" }),
  ];

  for (const makeResponse of nonIdentityResponses) {
    const result = await fetchGatewayIdentity(BASE, async () => makeResponse());
    assert.equal(result, null);
  }

  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  let identityResponse = () => jsonResponse(accountA);
  let resolveHits = 0;
  const { client } = createHarness({
    config: enabledConfig(root),
    getIdentity: baseUrl => fetchGatewayIdentity(baseUrl, async url => {
      assert.equal(url, `${BASE}/api/identity`);
      return identityResponse();
    }),
    routes: ({ route }) => {
      if (route === "resolve") {
        resolveHits += 1;
        return {
          ok: true,
          server_time: SERVER_TIME,
          flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })],
        };
      }
      if (route === "payload") return { ok: true, payload: pack.payload, release: pack.envelope };
      return { ok: true };
    },
  });

  const primed = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(primed.allowed, true);
  assert.equal(resolveHits, 1);

  identityResponse = htmlInterstitial;
  const denied = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(denied.allowed, false);
  assert.equal(denied.decision, "identity_unavailable");
  assert.equal(denied.degradedOffline, false);
  assert.equal(denied.payload, null);
  assert.equal(resolveHits, 1);
});

test("fetchGatewayIdentity throws auth_required on HTTP 401/403 and HTTP 200 code -702", async () => {
  const cases = [
    [401, () => authWall(401, "html")],
    [401, () => authWall(401, "json")],
    [403, () => authWall(403, "html")],
    [403, () => authWall(403, "json")],
    [200, () => jsonResponse({ code: -702, msg: "session expired" })],
    [200, () => jsonResponse({ code: "-702" })],
    [200, () => jsonResponse({ data: { code: -702 } })],
    [200, () => jsonResponse({ data: { code: "-702" } })],
    [400, () => jsonResponse({ code: -702, msg: "token expired" }, 400)],
    [500, () => jsonResponse({ data: { code: "-702" } }, 500)],
  ];

  for (const [expectedStatus, makeResponse] of cases) {
    await assert.rejects(
      () => fetchGatewayIdentity(BASE, async () => makeResponse()),
      error => {
        assert.equal(error?.code, "auth_required");
        assert.equal(error?.status, expectedStatus);
        assert.equal(error?.message, AUTH_LOGIN_MESSAGE);
        return true;
      },
    );
  }

  const root = await makeSigner("k1");
  for (const makeResponse of [() => authWall(401, "html"), () => jsonResponse({ code: -702 })]) {
    let resolveHits = 0;
    const { client } = createHarness({
      config: enabledConfig(root),
      getIdentity: baseUrl => fetchGatewayIdentity(baseUrl, async () => makeResponse()),
      routes: ({ route }) => {
        if (route === "resolve") resolveHits += 1;
        return { ok: true };
      },
    });
    const denied = await client.prepareFlowExecution(FLOW_ID);
    assert.equal(denied.allowed, false);
    assert.equal(denied.decision, "auth_required");
    assert.equal(denied.message, AUTH_LOGIN_MESSAGE);
    assert.equal(denied.payload, null);
    assert.equal(resolveHits, 0);
  }
});

test("XHS pilot strips legacy outreach caps, keeps read-only limits, and fails closed offline or when expired", async t => {
  const signer = await makeSigner("pilot");
  const pack = await signedRelease(signer, flowBody(), { notAfter: new Date(Date.now() + 3600_000).toISOString() });
  const memory = {};
  const previous = globalThis.chrome;
  t.after(() => {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  globalThis.chrome = {
    runtime: { getURL: path => "chrome-extension://fixture/" + path, getManifest: () => ({ version: "0.12.1" }) },
    storage: { local: {
      async get(key) { return { [key]: memory[key] }; },
      async set(values) { Object.assign(memory, values); },
      async remove(key) { delete memory[key]; },
    } },
  };
  let online = true;
  const flow = allowFlow(pack, {
    params_cap: {
      allowPrefill: true, allow_prefill: false, allowLiveSend: true, allow_live_send: true,
      maxPerRun: 5, max_per_run: 4, tier: "conservative", maxTier: "pro", max_tier: "standard",
      dmPerHour: 2, dm_per_hour: 1, dmPerDay: 8, dm_per_day: 6,
      commentPerHour: 3, comment_per_hour: 2, commentPerDay: 10, comment_per_day: 9,
      maxNotes: 8, max_notes: 7,
    },
    offline_policy: "cache_ttl", ttl_sec: 600,
  });
  t.mock.method(globalThis, "fetch", async url => {
    switch (routeOf(url)) {
      case "flow-release-defaults.json": return jsonResponse(enabledConfig(signer));
      case "identity": return jsonResponse({ tenantId: "acme", userId: "1", identify: "1", edition: "0" });
      case "resolve":
        if (!online) throw new Error("offline");
        return jsonResponse({ flows: [flow] });
      case "payload": return jsonResponse({ payload: pack.payload });
      case "report": return jsonResponse({ ok: true });
      default: throw new Error("unexpected request");
    }
  });
  const pilot = await createSidepanelFlowRelease();
  const draft = () => pilot.prepareWorkflow(FLOW_ID, { requireWrite: true });
  const expectedCap = { maxNotes: 8, max_notes: 7 };
  assert.deepEqual((await pilot.prepareWorkflow(FLOW_ID)).paramsCap, expectedCap);
  flow.unchanged = true;
  const fresh = await draft();
  assert.equal(fresh.fromCache, true); // Cached content, fresh online decision.
  assert.deepEqual(fresh.paramsCap, expectedCap);

  for (const cap of [null, {}, { allowPrefill: false }, { allowPrefill: "true" },
    { allowPrefill: true, allow_prefill: false }, { allowPrefill: false, allow_prefill: true },
    { allowLiveSend: true, allow_live_send: false, maxPerRun: 1, max_per_run: 2, tier: "pro", maxTier: "pro", dmPerHour: 1, commentPerHour: 1 }]) {
    flow.params_cap = cap;
    const result = await draft();
    assert.equal(result.allowed, true);
    assert.deepEqual(result.paramsCap, {});
  }
  flow.params_cap = { allow_prefill: true, allow_live_send: true, max_per_run: 3, maxNotes: 4 };
  assert.deepEqual((await draft()).paramsCap, { maxNotes: 4 });
  online = false;
  assert.equal((await draft()).decision, "offline");
  const cached = await pilot.prepareWorkflow(FLOW_ID);
  assert.equal(cached.degradedOffline, true);
  assert.deepEqual(cached.paramsCap, { maxNotes: 4 });
  online = true;
  flow.release = (await signedRelease(signer, pack.payload, { notAfter: new Date(Date.now() - 60_000).toISOString() })).envelope;
  assert.equal((await draft()).decision, "expired");
});

test("isDeviceRevokedResponse distinguishes withdrawn flow release HTTP 410 from device revocation", async () => {
  assert.equal(isDeviceRevokedResponse(410, { ok: false, code: "revoked", error: "该版本已撤回" }), false);
  assert.equal(isDeviceRevokedResponse(410, { ok: false, error: "该版本已撤回" }), false);
  assert.equal(isDeviceRevokedResponse(410, { ok: false, data: { code: "revoked" } }), false);
  assert.equal(isDeviceRevokedResponse(410, null, Object.assign(new Error("该版本已撤回"), { status: 410, code: "revoked" })), false);
  assert.equal(isDeviceRevokedResponse(410, null), true);
  assert.equal(isDeviceRevokedResponse(410, { reason: "removed_by_admin" }), true);
  assert.equal(isDeviceRevokedResponse(410, { code: "DEVICE_REVOKED", error: "当前设备已被撤销" }), true);
  assert.equal(isDeviceRevokedResponse(200, { error: "device_revoked" }), true);
  assert.equal(isDeviceRevokedResponse(null, null, new DeviceRevokedError()), true);

  const root = await makeSigner("k1");
  const pack = await signedRelease(root, flowBody());
  const notices = [];
  const { client } = createHarness({
    config: enabledConfig(root),
    onDeviceRevoked: (notice) => notices.push(notice),
    routes: ({ route }) => {
      if (route === "resolve") {
        return { ok: true, server_time: SERVER_TIME, flows: [allowFlow(pack, { offline_policy: "cache_ttl", ttl_sec: 600 })] };
      }
      if (route === "payload") {
        return jsonResponse({ ok: false, error: "该版本已撤回", code: "revoked" }, 410);
      }
      return { ok: true };
    },
  });

  const denied = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(denied.allowed, false);
  assert.equal(denied.decision, "revoked");
  assert.equal(denied.deviceRevoked, undefined);
  assert.equal(denied.message, "该版本已撤回");
  assert.deepEqual(notices, []);
});

test("normalizeBaseUrl and gatewayOriginPattern reject query, hash, and embedded credentials", () => {
  assert.equal(normalizeBaseUrl("https://allinone.uban360.com/aipaas-cgw/ai-agent-node/"), "https://allinone.uban360.com/aipaas-cgw/ai-agent-node");
  assert.equal(normalizeBaseUrl("http://localhost:8811///"), "http://localhost:8811");
  for (const invalid of [
    "https://allinone.uban360.com/aipaas-cgw/ai-agent-node?x=1",
    "https://allinone.uban360.com/aipaas-cgw/ai-agent-node/?x=1",
    "https://allinone.uban360.com/aipaas-cgw/ai-agent-node#ops",
    "https://user:pass@allinone.uban360.com/aipaas-cgw/ai-agent-node",
    "https://user@allinone.uban360.com/aipaas-cgw/ai-agent-node",
    "https://:pass@allinone.uban360.com/aipaas-cgw/ai-agent-node",
  ]) {
    assert.equal(normalizeBaseUrl(invalid), "", invalid);
    assert.equal(gatewayOriginPattern(invalid), "", invalid);
  }
});

test("fetchCatalog accepts path-prefixed hosted shell ZIP downloadUrl without doubling gateway prefix", async () => {
  const sha = "ef".repeat(32);
  const root = await makeSigner("k1");
  let downloadUrl = `/aipaas-cgw/ai-agent-node/api/pagelens/flows/shells/${sha}.zip`;
  const { client } = createHarness({
    config: enabledConfig(root, { baseUrl: `${BASE}/` }),
    routes: () => ({
      ok: true,
      serverTime: SERVER_TIME,
      shellUpdate: { latestVersion: "0.12.5", downloadUrl, zipSha256: sha },
      flows: [],
    }),
  });

  const prefixed = await client.fetchCatalog();
  assert.equal(prefixed.shellUpdate.downloadUrl, `https://gateway.example.invalid/aipaas-cgw/ai-agent-node/api/pagelens/flows/shells/${sha}.zip`);

  downloadUrl = `/../evil/api/pagelens/flows/shells/${sha}.zip`;
  assert.equal((await client.fetchCatalog()).shellUpdate.downloadUrl, "");

  downloadUrl = `//evil.example/aipaas-cgw/ai-agent-node/api/pagelens/flows/shells/${sha}.zip`;
  assert.equal((await client.fetchCatalog()).shellUpdate.downloadUrl, "");
});

test("refreshSigningKeys unwraps server keySet envelope alongside top-level keys array", async () => {
  const root = await makeSigner("k1");
  const next = await makeSigner("k2");
  const keySet = {
    schemaVersion: 1,
    notAfter: null,
    issuedAt: SERVER_TIME,
    signingKeyId: "k1",
    keys: [
      { keyId: "k1", publicKey: root.spki },
      { keyId: "k2", publicKey: next.spki },
    ],
  };
  keySet.signature = await root.sign(buildKeySetSignatureMessage(keySet));

  for (const responseShape of [
    { ok: true, serverTime: SERVER_TIME, keys: keySet.keys, keySet },
    { code: 0, data: { ok: true, serverTime: SERVER_TIME, keys: keySet.keys, keySet } },
  ]) {
    const { client } = createHarness({
      config: enabledConfig(root),
      routes: ({ route }) => {
        assert.equal(route, "keys");
        return responseShape;
      },
    });
    const refreshed = await client.refreshSigningKeys();
    assert.equal(refreshed.ok, true, refreshed.reason);
    assert.equal(refreshed.keys.k1, root.spki);
    assert.equal(refreshed.keys.k2, next.spki);
  }
});

test("HTTP 403 cross_site_forbidden is distinct from auth_required across client endpoints", async () => {
  const root = await makeSigner("k1");
  const forbidden = () => jsonResponse({ ok: false, code: "cross_site_forbidden", error: "禁止跨站请求" }, 403);
  const { client } = createHarness({
    config: enabledConfig(root),
    routes: () => forbidden(),
  });

  const catalog = await client.fetchCatalog();
  assert.equal(catalog.ok, false);
  assert.equal(catalog.code, "cross_site_forbidden");

  const prepared = await client.prepareFlowExecution(FLOW_ID);
  assert.equal(prepared.allowed, false);
  assert.equal(prepared.decision, "cross_site_forbidden");

  const keys = await client.refreshSigningKeys();
  assert.equal(keys.ok, false);
  assert.equal(keys.code, "cross_site_forbidden");

  const deletionClient = createFlowReleaseClient({
    getConfig: enabledConfig(root),
    fetchImpl: async () => forbidden(),
  });
  const deleted = await deletionClient.deleteDevice({ deviceId: "device-1" });
  assert.equal(deleted.ok, false);
  assert.equal(deleted.outcome, "cross_site_forbidden");

  await assert.rejects(
    () => fetchGatewayIdentity(BASE, async () => forbidden()),
    (error) => error?.code === "cross_site_forbidden" && error?.status === 403,
  );
});

test("400 IDENTITY_ILLEGAL clears stale industryCode and retries once without x-industry-code", async () => {
  const root = await makeSigner("k1");
  const identityHeadersSeen = [];
  const clearedCodes = [];
  const recoveredIdentity = await fetchGatewayIdentity(
    BASE,
    async (_url, init) => {
      identityHeadersSeen.push(init.headers["x-industry-code"]);
      if (init.headers["x-industry-code"]) {
        return jsonResponse({ code: "IDENTITY_ILLEGAL", error: "标准版不允许携带行业码" }, 400);
      }
      return jsonResponse({ tenantId: "tenant-a", userId: "user-a", identify: "1", clientType: "1" });
    },
    "6",
    { onClearIndustryCode: (code) => clearedCodes.push(code) },
  );
  assert.deepEqual(identityHeadersSeen, ["6", undefined]);
  assert.deepEqual(clearedCodes, ["6"]);
  assert.equal(recoveredIdentity?.edition, "1");

  const storage = createMemoryStorage();
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: BASE,
    deviceId: "device-1",
    accountSlot: "slot-a",
    industryCode: "6",
    trustedPublicKeys: { [root.id]: root.spki },
  });
  const catalogHeadersSeen = [];
  const client = createFlowReleaseClient({
    storage,
    getConfig: () => loadFlowReleaseConfig(storage),
    getShellVersion: () => "0.12.1",
    fetchImpl: async (_url, init) => {
      catalogHeadersSeen.push(init.headers["x-industry-code"]);
      if (init.headers["x-industry-code"]) {
        return jsonResponse({ code: "IDENTITY_ILLEGAL", error: "标准版不允许携带行业码" }, 400);
      }
      return jsonResponse({ ok: true, flows: [{ flowId: FLOW_ID, decision: "allow", version: "1.0.0" }] });
    },
  });
  const catalog = await client.fetchCatalog();
  assert.equal(catalog.ok, true);
  assert.deepEqual(catalogHeadersSeen, ["6", undefined]);
  assert.equal((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).industryCode, "");

  const deleteHeadersSeen = [];
  await storage.set(FLOW_RELEASE_STORAGE_KEYS.config, {
    enabled: true,
    baseUrl: BASE,
    deviceId: "device-1",
    industryCode: "6",
  });
  const deletionClient = createFlowReleaseClient({
    storage,
    getConfig: () => loadFlowReleaseConfig(storage),
    fetchImpl: async (_url, init) => {
      deleteHeadersSeen.push(init.headers["x-industry-code"]);
      if (init.headers["x-industry-code"]) {
        return jsonResponse({ code: "IDENTITY_ILLEGAL", error: "标准版不允许携带行业码" }, 400);
      }
      return jsonResponse({ ok: true, deleted: true, deviceId: "device-1" });
    },
  });
  const deleted = await deletionClient.deleteDevice({ deviceId: "device-1" });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.outcome, "deleted");
  assert.deepEqual(deleteHeadersSeen, ["6", undefined]);
  assert.equal((await storage.get(FLOW_RELEASE_STORAGE_KEYS.config)).industryCode, "");
});

test("connectGateway handles CGW -702, locked empty keys, baseUrl key replacement, revoked recovery, locked reconnect permission, and direct rotation", async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
  });

  function setupChrome(memory, { granted = true, requestResult = true } = {}) {
    const messages = [];
    globalThis.chrome = {
      runtime: {
        getURL: (path) => `chrome-extension://fixture/${path}`,
        getManifest: () => ({ version: "0.12.1" }),
        async sendMessage(msg) {
          messages.push(msg);
          return { ok: true };
        },
      },
      permissions: {
        async contains() { return granted; },
        async request() { return requestResult; },
      },
      storage: {
        local: {
          async get(key) { return key === null ? { ...memory } : { [key]: memory[key] }; },
          async set(values) { Object.assign(memory, values); },
          async remove(key) { delete memory[key]; },
        },
      },
    };
    return messages;
  }

  // 1. CGW HTTP 200 { code: -702 } in fetchActiveSigningKeys returns auth_required
  {
    const memory = {};
    setupChrome(memory);
    let keysBody = { success: false, code: -702, msg: "token invalid" };
    t.mock.method(globalThis, "fetch", async (url) => {
      const route = routeOf(url);
      if (route === "flow-release-defaults.json") return jsonResponse({}, 404);
      if (route === "keys") return jsonResponse(keysBody, 200);
      return jsonResponse({ ok: true });
    });
    const release = await createSidepanelFlowRelease();
    const res1 = await release.connectGateway({ baseUrl: BASE });
    assert.equal(res1.ok, false);
    assert.equal(res1.code, "auth_required");

    keysBody = { data: { code: "-702" } };
    const res2 = await release.connectGateway({ baseUrl: BASE });
    assert.equal(res2.ok, false);
    assert.equal(res2.code, "auth_required");

    // Reject ?query / #hash / user:pass@ without falling back to old baseUrl
    memory[FLOW_RELEASE_STORAGE_KEYS.config] = { enabled: true, baseUrl: BASE, trustedPublicKeys: { old: "pub" } };
    const badQuery = await release.connectGateway({ baseUrl: `${BASE}?x=1` });
    assert.equal(badQuery.ok, false);
    assert.equal(badQuery.code, "invalid_url");
    const badCreds = await release.connectGateway({ baseUrl: "https://u:p@gateway.example.invalid/aipaas-cgw/ai-agent-node" });
    assert.equal(badCreds.ok, false);
    assert.equal(badCreds.code, "invalid_url");
  }

  // 2. Locked Enterprise ZIP with embedded trustedPublicKeys accepts HTTP 200 valid empty keys,
  //    still rejects -702 / 401, and checks host permission in reconnectDevice().
  {
    const memory = {};
    setupChrome(memory, { granted: true, requestResult: true });
    let keysResponse = () => jsonResponse({ ok: true, keys: [] }, 200);
    t.mock.method(globalThis, "fetch", async (url) => {
      const route = routeOf(url);
      if (route === "flow-release-defaults.json") {
        return jsonResponse({ enabled: true, locked: true, baseUrl: BASE, trustedPublicKeys: { "root-key": "pub-root" } });
      }
      if (route === "keys") return keysResponse();
      return jsonResponse({ ok: true });
    });
    const release = await createSidepanelFlowRelease();
    const okEmpty = await release.connectGateway();
    assert.equal(okEmpty.ok, true);
    assert.deepEqual(okEmpty.status.trustedKeyIds, ["root-key"]);

    keysResponse = () => jsonResponse({ success: false, code: -702 }, 200);
    const cgwAuth = await release.connectGateway();
    assert.equal(cgwAuth.ok, false);
    assert.equal(cgwAuth.code, "auth_required");

    // Locked reconnectDevice still checks host permissions!
    setupChrome(memory, { granted: false, requestResult: false });
    const deniedGesture = await release.reconnectDevice({ userGesture: true });
    assert.equal(deniedGesture.ok, false);
    assert.equal(deniedGesture.code, "permission_denied");
    const deniedSilent = await release.reconnectDevice({ userGesture: false });
    assert.equal(deniedSilent.ok, false);
    assert.equal(deniedSilent.code, "permission_required");
  }

  // 3. Unlocked baseUrl change replaces trustedPublicKeys, clears revokedState on explicit connectGateway,
  //    and rotateDeviceIdForDirect rotates cleanly without setting revokedState.
  {
    const memory = {
      [FLOW_RELEASE_STORAGE_KEYS.config]: {
        enabled: false,
        baseUrl: "https://old.example.invalid/aipaas-cgw/ai-agent-node",
        deviceId: "pl-old-device-1111",
        deviceGeneration: 2,
        trustedPublicKeys: { "old-key": "old-pub" },
      },
      [FLOW_RELEASE_STORAGE_KEYS.deviceId]: "pl-old-device-1111",
      [FLOW_RELEASE_STORAGE_KEYS.revokedState]: {
        revoked: true,
        revokedDeviceId: "pl-old-device-1111",
        reason: "device_removed",
        gatewayBase: "https://old.example.invalid/aipaas-cgw/ai-agent-node",
      },
    };
    const messages = setupChrome(memory);
    t.mock.method(globalThis, "fetch", async (url) => {
      const route = routeOf(url);
      if (route === "flow-release-defaults.json") return jsonResponse({}, 404);
      if (route === "keys") {
        return jsonResponse({ ok: true, keys: [{ keyId: "new-key", publicKey: "new-pub", status: "active" }] });
      }
      return jsonResponse({ ok: true });
    });
    const release = await createSidepanelFlowRelease();
    const connected = await release.connectGateway({ baseUrl: BASE });
    assert.equal(connected.ok, true);
    assert.equal(connected.status.baseUrl, BASE);
    assert.deepEqual(connected.status.trustedKeyIds, ["new-key"]);
    assert.equal(connected.status.revokedState, null);
    assert.match(connected.status.deviceId, /^pl-/);
    assert.notEqual(connected.status.deviceId, "pl-old-device-1111");
    assert.equal(memory[FLOW_RELEASE_STORAGE_KEYS.revokedState], undefined);
    assert.ok(messages.some((m) => m?.type === "pl.flowTasks.reconnectDevice"));

    // Seed flow cache for current device, then rotateDeviceIdForDirect
    const beforeId = connected.status.deviceId;
    const beforeGen = memory[FLOW_RELEASE_STORAGE_KEYS.config].deviceGeneration;
    const scopeKey = `\u001f${beforeId}`;
    memory[FLOW_RELEASE_STORAGE_KEYS.cache] = {
      version: 1,
      entries: { sha1: { scopeKey, payloadText: "{}" } },
      latest: { [`${scopeKey}\u0000prod\u0000${FLOW_ID}`]: "sha1" },
      revoked: [],
      blocks: {},
    };
    memory[FLOW_RELEASE_STORAGE_KEYS.decisions] = {
      version: 1,
      byFlow: { [`${scopeKey}\u0000prod\u0000${FLOW_ID}`]: { serial: 1 } },
    };

    const rotated = await release.rotateDeviceIdForDirect();
    assert.equal(rotated.ok, true);
    assert.equal(rotated.rotated, true);
    assert.match(rotated.deviceId, /^pl-/);
    assert.notEqual(rotated.deviceId, beforeId);
    assert.equal(rotated.deviceGeneration, beforeGen + 1);
    assert.equal(memory[FLOW_RELEASE_STORAGE_KEYS.revokedState], undefined);
    assert.deepEqual(memory[FLOW_RELEASE_STORAGE_KEYS.cache].entries, {});
    assert.deepEqual(memory[FLOW_RELEASE_STORAGE_KEYS.decisions].byFlow, {});

    // Standalone rotateDeviceIdForDirect refuses when revokedState is active
    const revokedMem = createMemoryStorage();
    await revokedMem.set(FLOW_RELEASE_STORAGE_KEYS.revokedState, { revoked: true, revokedDeviceId: "pl-rev" });
    const refused = await rotateDeviceIdForDirect({ storage: revokedMem });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "device_revoked");
  }
});
