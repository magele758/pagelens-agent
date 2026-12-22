import { test } from "node:test";
import assert from "node:assert/strict";
import { KNOWN_XHS_AI_ERROR_CODES } from "../ai-analyzer.js";
import {
  BOT_MODEL_ERROR_CODES,
  BOT_MODEL_HEADER_TIMEOUT_MS,
  createXhsBotCompletion,
  createXhsGatewayDefaultCompletion,
  resolveXhsGatewayModelCandidate,
  XHS_GATEWAY_MODEL_LABEL,
} from "../bot-model.js";
import { loadXhsBotSettings, saveXhsBotSettings } from "../bot-settings.js";
import { MAX_CRM_IMPORT_BATCH } from "../crm-upload.js";
import { deriveDefaultMarketingGoal, resolveXhsBotJob, runXhsRemoteTask } from "../remote-task.js";
import { loadLastXhsReport, loadXhsKeywords, saveXhsKeywords, XHS_KEYWORDS_KEY, XHS_MARKETING_GOAL_KEY } from "../runtime.js";
import { buildSearchUrl, openXhsWorkflowTab } from "../routes.js";

const status = {
  baseUrl: "https://test.example/node", deviceId: "desktop", enabled: true, industryCode: "6",
  identity: { tenantId: "org", userId: "90071992547409931", identify: "1", edition: "0-6" },
};
const marketingGoal = "为仓储服务寻找需要海外仓的跨境卖家，排除广告商";
const keyword = "海外仓怎么选";
const optedIn = { marketingGoal, keywords: [keyword], useModel: true, autoUploadCrm: true, autoUploadTier: "high" };
const opts = storage => ({ flowReleaseStatus: status, storage, confirmCrmWrite: async () => true });
const modelProxyPath = "/api/model-proxy/v1/chat/completions";
const collectedNotesRecordPath = "/api/crm/xhs/collected-notes/record";

function mockLedgerResponse(url) {
  if (url.endsWith("/api/identity")) return Response.json(status.identity);
  if (url.endsWith("/api/crm/xhs/collected-notes/query")) {
    return Response.json({ ok: true, data: { notes: [] } });
  }
  if (url.endsWith(collectedNotesRecordPath)) return Response.json({ ok: true });
  return null;
}

const REQUEST_TIMEOUT_THRESHOLD_MS = 20_000;

function installFakeTimers(t) {
  let clock = Date.now();
  let nextId = 1;
  const timers = new Map();
  const pendingTimeouts = [];
  const recordedTimeouts = [];

  t.mock.method(Date, "now", () => clock);
  t.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
    const delay = Math.max(0, Number(ms) || 0);
    const id = nextId++;
    const entry = { id, fn, args, ms: delay, canceled: false, fired: false };
    timers.set(id, entry);
    if (delay < REQUEST_TIMEOUT_THRESHOLD_MS) {
      setImmediate(() => {
        if (entry.canceled || entry.fired) return;
        entry.fired = true;
        timers.delete(id);
        clock += delay;
        entry.fn(...entry.args);
      });
    } else {
      recordedTimeouts.push(delay);
      pendingTimeouts.push(entry);
    }
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    const entry = timers.get(id);
    if (!entry) return;
    entry.canceled = true;
    timers.delete(id);
  });
  t.after(() => {
    for (const entry of timers.values()) entry.canceled = true;
    timers.clear();
    pendingTimeouts.length = 0;
  });

  function fireNextRequestTimeout() {
    while (pendingTimeouts.length) {
      const entry = pendingTimeouts.shift();
      if (entry.canceled || entry.fired) continue;
      entry.fired = true;
      timers.delete(entry.id);
      clock += entry.ms;
      entry.fn(...entry.args);
      return entry.ms;
    }
    return null;
  }

  return {
    now: () => clock,
    recordedTimeouts,
    fireNextRequestTimeout,
    activeRequestTimeouts: () => [...timers.values()].filter(entry => entry.ms >= REQUEST_TIMEOUT_THRESHOLD_MS),
  };
}

function installBotHarness(t) {
  const previous = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.chrome = previous;
    globalThis.fetch = previousFetch;
  });
  globalThis.chrome = { permissions: { contains: async () => true } };
  globalThis.fetch = async () => Response.json({ ok: false }, { status: 404 });
  return installFakeTimers(t);
}

function parseUntrustedData(body) {
  const content = body.messages.at(-1).content;
  return {
    content,
    data: JSON.parse(content.split("<untrusted_xhs_data>\n").pop().split("\n</untrusted_xhs_data>")[0]),
  };
}

function assertNoSentinelsInReceipt(receipt, sentinels) {
  const serialized = JSON.stringify(receipt);
  for (const token of sentinels) {
    assert.ok(token && !serialized.includes(token), `receipt must not leak "${token}": ${serialized}`);
  }
}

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
  let nextTimerId = 1;
  const activeTimers = new Map();
  let currentTimeouts = [];
  t.mock.method(globalThis, "setTimeout", (_fn, ms) => {
    const id = nextTimerId++;
    activeTimers.set(id, ms);
    currentTimeouts.push(ms);
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    activeTimers.delete(id);
  });
  const messages = [{ role: "user", content: "请分析" }];
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return Response.json({ data: { choices: [{ message: { content: " 完成 " } }] } });
  };
  const cases = [
    {
      complete: createXhsBotCompletion(status, { fetchImpl }),
      expectedTimeouts: [BOT_MODEL_HEADER_TIMEOUT_MS, 45_000],
    },
    {
      complete: createXhsGatewayDefaultCompletion({ flowReleaseStatus: status }, { fetchImpl }),
      expectedTimeouts: [BOT_MODEL_HEADER_TIMEOUT_MS, 45_000],
    },
    {
      complete: createXhsGatewayDefaultCompletion({ flowReleaseStatus: status }, { fetchImpl, timeoutMs: 2_000 }),
      expectedTimeouts: [2_000, 2_000],
    },
  ];
  for (const { complete, expectedTimeouts } of cases) {
    currentTimeouts = [];
    assert.equal(await complete({ messages, temperature: 0.2, maxTokens: 123 }), "完成");
    assert.deepEqual(currentTimeouts, expectedTimeouts);
    assert.equal(activeTimers.size, 0);
  }
  assert.equal(requests.length, 3);
  for (const { url, init } of requests) {
    assert.equal(url, status.baseUrl + modelProxyPath);
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "include");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.deepEqual(init.headers, {
      Accept: "text/event-stream, application/json", "Content-Type": "application/json", "x-industry-code": "6",
    });
    assert.deepEqual(JSON.parse(init.body), {
      model: "auto", messages, temperature: 0.2, max_tokens: 123, stream: true, thinking: { type: "disabled" },
    });
  }
  assert.equal(activeTimers.size, 0);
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
  await assert.rejects(botComplete({ messages: [] }), {
    code: BOT_MODEL_ERROR_CODES.AUTH_REQUIRED,
    message: "请重新登录工作流网关并确认模型权限。",
  });
  await assert.rejects(defaultComplete({ messages: [] }), {
    code: BOT_MODEL_ERROR_CODES.AUTH_REQUIRED,
    message: defaultMessage,
  });
});

test("Bot completion classifies bounded 4xx JSON envelopes without leaking raw upstream text", async t => {
  const secret = "UPSTREAM_SECRET_NICKNAME_98765";
  const cases = [
    {
      label: "HTTP 400 -702 auth envelope",
      response: () => Response.json({ code: -702, message: secret }, { status: 400 }),
      expectedCode: BOT_MODEL_ERROR_CODES.AUTH_REQUIRED,
      expectedMessage: "请重新登录工作流网关并确认模型权限。",
    },
    {
      label: "HTTP 422 nested -702 auth envelope",
      response: () => Response.json({ data: { code: "-702", error: secret } }, { status: 422 }),
      expectedCode: BOT_MODEL_ERROR_CODES.AUTH_REQUIRED,
      expectedMessage: "请重新登录工作流网关并确认模型权限。",
    },
    {
      label: "HTTP 400 content_filter error envelope",
      response: () => Response.json({ error: { code: "content_filter", message: secret } }, { status: 400 }),
      expectedCode: BOT_MODEL_ERROR_CODES.CONTENT_FILTERED,
      expectedMessage: "工作流网关模型触发内容过滤，未返回分析结果。",
    },
    {
      label: "HTTP 422 Chinese content filter message",
      response: () => Response.json({ code: 422, message: `触发内容过滤：${secret}` }, { status: 422 }),
      expectedCode: BOT_MODEL_ERROR_CODES.CONTENT_FILTERED,
      expectedMessage: "工作流网关模型触发内容过滤，未返回分析结果。",
    },
    {
      label: "HTTP 400 arbitrary upstream error JSON stays model_http_4xx with zero text leak",
      response: () => Response.json({ error: { code: "bad_request", message: secret } }, { status: 400 }),
      expectedCode: BOT_MODEL_ERROR_CODES.HTTP_4XX,
      expectedMessage: "工作流网关模型不可用（HTTP 400）。",
    },
  ];
  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const botComplete = createXhsBotCompletion(status, { fetchImpl: async () => tc.response() });
      await assert.rejects(
        botComplete({ messages: [{ role: "user", content: "请分析" }] }),
        (error) => {
          assert.equal(error?.code, tc.expectedCode);
          assert.equal(error?.message, tc.expectedMessage);
          assert.equal(String(error?.message || "").includes(secret), false);
          return true;
        },
      );
    });
  }

  // Oversized (> 64 KiB) HTTP 400 stream stops early, unlocks the stream, and falls back to model_http_4xx.
  await t.test("HTTP 400 oversized stream caps memory and classifies as model_http_4xx", async () => {
    const encoder = new TextEncoder();
    const chunk = encoder.encode("x".repeat(32 * 1024));
    let reads = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        reads += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { status: 400, headers: { "content-type": "application/json" } });
    const botComplete = createXhsBotCompletion(status, { fetchImpl: async () => response });
    await assert.rejects(
      botComplete({ messages: [{ role: "user", content: "请分析" }] }),
      { code: BOT_MODEL_ERROR_CODES.HTTP_4XX, message: "工作流网关模型不可用（HTTP 400）。" },
    );
    assert.equal(cancelled, true);
    assert.ok(reads <= 4, `expected bounded reads, got ${reads}`);
    assert.equal(response.body.locked, false);
  });

  // HTTP 429 and 500 still bypass error body reading even on Bot completion.
  for (const [httpStatus, expectedCode] of [[429, BOT_MODEL_ERROR_CODES.HTTP_4XX], [500, BOT_MODEL_ERROR_CODES.HTTP_5XX]]) {
    await t.test(`Bot completion bypasses -702 body read on HTTP ${httpStatus}`, async st => {
      let getReaderSpy = null;
      const fetchImpl = async () => {
        const response = Response.json({ code: -702, message: secret }, { status: httpStatus });
        getReaderSpy = st.mock.method(response.body, "getReader");
        return response;
      };
      const botComplete = createXhsBotCompletion(status, { fetchImpl });
      await assert.rejects(
        botComplete({ messages: [{ role: "user", content: "请分析" }] }),
        (error) => {
          assert.equal(error?.code, expectedCode);
          assert.match(error?.message || "", new RegExp(`HTTP ${httpStatus}`));
          assert.equal(String(error?.message || "").includes(secret), false);
          return true;
        },
      );
      assert.equal(getReaderSpy.mock.callCount(), 0);
    });
  }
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

test("default gateway classifies a stalled HTTP 429 error body as model_http_4xx instead of model_timeout", async t => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set();
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    let handle;
    handle = realSetTimeout(() => {
      activeTimers.delete(handle);
      fn(...args);
    }, ms);
    activeTimers.add(handle);
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle) => {
    activeTimers.delete(handle);
    return realClearTimeout(handle);
  });
  t.after(() => {
    for (const handle of activeTimers) realClearTimeout(handle);
    activeTimers.clear();
  });

  let calls = 0;
  let cancelled = false;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
      json: () => new Promise(() => {}),
      text: () => new Promise(() => {}),
    };
  };

  const complete = createXhsGatewayDefaultCompletion(
    { flowReleaseStatus: status },
    { fetchImpl, timeoutMs: 20 },
  );
  await assert.rejects(
    complete({ messages: [{ role: "user", content: "请分析" }], maxTokens: 123 }),
    (error) => {
      assert.equal(error?.code, BOT_MODEL_ERROR_CODES.HTTP_4XX);
      assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.TIMEOUT);
      assert.match(error?.message || "", /HTTP 429/);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
  assert.equal(activeTimers.size, 0);
});

test("default gateway classifies a stalled HTTP 429 immediately before body read under default timeouts without firing any timer", async t => {
  let nextTimerId = 1;
  let firedTimers = 0;
  const activeTimers = new Map();
  const scheduledDelays = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
    const id = nextTimerId++;
    const delay = Number(ms);
    scheduledDelays.push(delay);
    activeTimers.set(id, {
      delay,
      fire() {
        firedTimers += 1;
        activeTimers.delete(id);
        return fn(...args);
      },
    });
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    activeTimers.delete(id);
  });

  let calls = 0;
  let cancelled = false;
  let jsonCalled = false;
  let textCalled = false;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
      json: () => {
        jsonCalled = true;
        return new Promise(() => {});
      },
      text: () => {
        textCalled = true;
        return new Promise(() => {});
      },
    };
  };

  const complete = createXhsGatewayDefaultCompletion(
    { flowReleaseStatus: status },
    { fetchImpl },
  );
  await assert.rejects(
    complete({ messages: [{ role: "user", content: "请分析" }], maxTokens: 1200 }),
    (error) => {
      assert.equal(error?.code, BOT_MODEL_ERROR_CODES.HTTP_4XX);
      assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.TIMEOUT);
      assert.match(error?.message || "", /HTTP 429/);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
  assert.equal(jsonCalled, false);
  assert.equal(textCalled, false);
  assert.deepEqual(scheduledDelays, [BOT_MODEL_HEADER_TIMEOUT_MS, 45_000]);
  assert.equal(firedTimers, 0);
  assert.equal(activeTimers.size, 0);
});

test("default gateway aborts the fetch signal and unlocks a stalled HTTP 400 ReadableStream body at the 2s error-body cap", async t => {
  let now = 0;
  let nextTimerId = 1;
  const activeTimers = new Map();
  const scheduledDelays = [];
  const firedDelays = [];
  let resolveCapTimerScheduled;
  const capTimerScheduled = new Promise(resolve => {
    resolveCapTimerScheduled = resolve;
  });

  t.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
    const id = nextTimerId++;
    const delay = Math.max(0, Number(ms) || 0);
    scheduledDelays.push(delay);
    activeTimers.set(id, { id, delay, deadline: now + delay, fn, args });
    if (delay === 2_000) resolveCapTimerScheduled();
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    activeTimers.delete(id);
  });
  t.after(() => {
    activeTimers.clear();
  });

  function advanceBy(ms) {
    const target = now + ms;
    while (true) {
      let nextEntry = null;
      for (const entry of activeTimers.values()) {
        if (entry.deadline <= target && (!nextEntry || entry.deadline < nextEntry.deadline)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      activeTimers.delete(nextEntry.id);
      now = nextEntry.deadline;
      firedDelays.push(nextEntry.delay);
      nextEntry.fn(...nextEntry.args);
    }
    now = target;
  }

  let fetchSignal = null;
  let capturedBody = null;
  let streamCancelled = false;
  let resolvePullStarted;
  const pullStarted = new Promise(resolve => {
    resolvePullStarted = resolve;
  });

  const fetchImpl = async (_url, init) => {
    fetchSignal = init.signal;
    const stream = new ReadableStream(
      {
        pull() {
          resolvePullStarted();
          return new Promise(() => {});
        },
        cancel() {
          streamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(stream, {
      status: 400,
      headers: { "content-type": "application/json" },
    });
    capturedBody = response.body;
    return response;
  };

  const complete = createXhsGatewayDefaultCompletion(
    { flowReleaseStatus: status },
    { fetchImpl },
  );
  const pending = complete({ messages: [{ role: "user", content: "请分析" }], maxTokens: 1200 });

  await Promise.all([capTimerScheduled, pullStarted]);
  assert.ok(fetchSignal instanceof AbortSignal);
  assert.equal(fetchSignal.aborted, false);
  assert.equal(capturedBody.locked, true);
  assert.equal(streamCancelled, false);
  assert.deepEqual(scheduledDelays, [BOT_MODEL_HEADER_TIMEOUT_MS, 45_000, 2_000]);
  assert.deepEqual(
    [...activeTimers.values()].map(entry => entry.delay).sort((a, b) => a - b),
    [2_000, 45_000],
  );

  advanceBy(2_000);

  await assert.rejects(
    pending,
    (error) => {
      assert.equal(error?.code, BOT_MODEL_ERROR_CODES.HTTP_4XX);
      assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.TIMEOUT);
      assert.match(error?.message || "", /HTTP 400/);
      return true;
    },
  );
  assert.equal(fetchSignal.aborted, true);
  assert.equal(capturedBody.locked, false);
  assert.equal(streamCancelled, true);
  assert.deepEqual(firedDelays, [2_000]);
  assert.equal(activeTimers.size, 0);
});

test("default gateway recognizes -702 auth errors in streamed and JSON bodies on HTTP 409 and 422", async t => {
  const expectedLoginGuidance = "请先登录工作流网关后再使用默认文本模型";
  const expectedDefaultMessage = "请先登录工作流网关后再使用默认文本模型，或在「设置 → 模型连接」配置文本模型。";
  const encoder = new TextEncoder();

  for (const httpStatus of [409, 422]) {
    const variants = [
      {
        label: "Response.json",
        createResponse() {
          const response = Response.json({ code: -702 }, { status: httpStatus });
          return { response, body: response.body };
        },
      },
      {
        label: "chunked ReadableStream",
        createResponse() {
          const chunks = [encoder.encode("{\"code\":"), encoder.encode("-702}")];
          const stream = new ReadableStream({
            pull(controller) {
              if (chunks.length) controller.enqueue(chunks.shift());
              else controller.close();
            },
          });
          const response = new Response(stream, {
            status: httpStatus,
            headers: { "content-type": "application/json" },
          });
          return { response, body: response.body };
        },
      },
      {
        label: "JSON-only response",
        createResponse() {
          return {
            response: {
              ok: false,
              status: httpStatus,
              headers: new Headers({ "content-type": "application/json" }),
              json: async () => ({ code: -702 }),
            },
            body: null,
          };
        },
      },
    ];

    for (const variant of variants) {
      await t.test(`HTTP ${httpStatus} (${variant.label})`, async st => {
        let nextTimerId = 1;
        let firedTimers = 0;
        const activeTimers = new Map();
        st.mock.method(globalThis, "setTimeout", (fn, _ms = 0, ...args) => {
          const id = nextTimerId++;
          activeTimers.set(id, () => {
            firedTimers += 1;
            activeTimers.delete(id);
            return fn(...args);
          });
          return id;
        });
        st.mock.method(globalThis, "clearTimeout", (id) => {
          activeTimers.delete(id);
        });

        let capturedBody = null;
        const fetchImpl = async () => {
          const built = variant.createResponse();
          capturedBody = built.body;
          return built.response;
        };

        const complete = createXhsGatewayDefaultCompletion(
          { flowReleaseStatus: status },
          { fetchImpl },
        );
        await assert.rejects(
          complete({ messages: [{ role: "user", content: "请分析" }], maxTokens: 1200 }),
          (error) => {
            assert.equal(error?.code, BOT_MODEL_ERROR_CODES.AUTH_REQUIRED);
            assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.HTTP_4XX);
            assert.ok(error?.message?.includes(expectedLoginGuidance), error?.message);
            assert.equal(error?.message, expectedDefaultMessage);
            return true;
          },
        );
        if (capturedBody) assert.equal(capturedBody.locked, false);
        assert.equal(firedTimers, 0);
        assert.equal(activeTimers.size, 0);
      });
    }
  }
});

test("default gateway rejects HTTP 429 and 500 immediately without reading -702 error bodies or waiting for timers", async t => {
  const cases = [
    { httpStatus: 429, expectedCode: BOT_MODEL_ERROR_CODES.HTTP_4XX },
    { httpStatus: 500, expectedCode: BOT_MODEL_ERROR_CODES.HTTP_5XX },
  ];

  for (const { httpStatus, expectedCode } of cases) {
    await t.test(`HTTP ${httpStatus} with stalled spy body`, async st => {
      let nextTimerId = 1;
      let firedTimers = 0;
      const activeTimers = new Map();
      const scheduledDelays = [];
      st.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
        const id = nextTimerId++;
        scheduledDelays.push(Number(ms));
        activeTimers.set(id, () => {
          firedTimers += 1;
          activeTimers.delete(id);
          return fn(...args);
        });
        return id;
      });
      st.mock.method(globalThis, "clearTimeout", (id) => {
        activeTimers.delete(id);
      });

      let getReaderCalled = false;
      let jsonCalled = false;
      let textCalled = false;
      let cancelled = false;
      const fetchImpl = async () => ({
        ok: false,
        status: httpStatus,
        headers: new Headers({ "content-type": "application/json" }),
        body: {
          getReader() {
            getReaderCalled = true;
            return {
              read: () => new Promise(() => {}),
              cancel: async () => {},
              releaseLock() {},
            };
          },
          cancel: async () => {
            cancelled = true;
          },
        },
        json: () => {
          jsonCalled = true;
          return Promise.resolve({ code: -702 });
        },
        text: () => {
          textCalled = true;
          return Promise.resolve(JSON.stringify({ code: -702 }));
        },
      });

      const complete = createXhsGatewayDefaultCompletion(
        { flowReleaseStatus: status },
        { fetchImpl },
      );
      await assert.rejects(
        complete({ messages: [{ role: "user", content: "请分析" }], maxTokens: 1200 }),
        (error) => {
          assert.equal(error?.code, expectedCode);
          assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.AUTH_REQUIRED);
          assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.TIMEOUT);
          assert.match(error?.message || "", new RegExp(`HTTP ${httpStatus}`));
          return true;
        },
      );
      assert.equal(getReaderCalled, false);
      assert.equal(jsonCalled, false);
      assert.equal(textCalled, false);
      assert.equal(cancelled, true);
      assert.deepEqual(scheduledDelays, [BOT_MODEL_HEADER_TIMEOUT_MS, 45_000]);
      assert.equal(firedTimers, 0);
      assert.equal(activeTimers.size, 0);
    });

    await t.test(`HTTP ${httpStatus} with Response.json({ code: -702 })`, async st => {
      let nextTimerId = 1;
      let firedTimers = 0;
      const activeTimers = new Map();
      const scheduledDelays = [];
      st.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
        const id = nextTimerId++;
        scheduledDelays.push(Number(ms));
        activeTimers.set(id, () => {
          firedTimers += 1;
          activeTimers.delete(id);
          return fn(...args);
        });
        return id;
      });
      st.mock.method(globalThis, "clearTimeout", (id) => {
        activeTimers.delete(id);
      });

      let capturedBody = null;
      let getReaderSpy = null;
      let jsonSpy = null;
      const fetchImpl = async () => {
        const response = Response.json({ code: -702 }, { status: httpStatus });
        capturedBody = response.body;
        getReaderSpy = st.mock.method(capturedBody, "getReader");
        jsonSpy = st.mock.method(response, "json");
        return response;
      };

      const complete = createXhsGatewayDefaultCompletion(
        { flowReleaseStatus: status },
        { fetchImpl },
      );
      await assert.rejects(
        complete({ messages: [{ role: "user", content: "请分析" }], maxTokens: 1200 }),
        (error) => {
          assert.equal(error?.code, expectedCode);
          assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.AUTH_REQUIRED);
          assert.notEqual(error?.code, BOT_MODEL_ERROR_CODES.TIMEOUT);
          assert.match(error?.message || "", new RegExp(`HTTP ${httpStatus}`));
          return true;
        },
      );
      assert.equal(getReaderSpy.mock.callCount(), 0);
      assert.equal(jsonSpy.mock.callCount(), 0);
      assert.equal(capturedBody.locked, false);
      assert.deepEqual(scheduledDelays, [BOT_MODEL_HEADER_TIMEOUT_MS, 45_000]);
      assert.equal(firedTimers, 0);
      assert.equal(activeTimers.size, 0);
    });
  }
});

test("Bot consent defaults on with AI grading, isolates per account/site/device/industry/slot, and enforces explicit opt-out", async () => {
  const storage = new Map();
  // Enabling autoUploadCrm requires useModel: true, but does not require a pre-saved marketingGoal.
  await assert.rejects(saveXhsBotSettings(status, { autoUploadCrm: true, useModel: false }, storage), /模型分析/);
  const goalLess = await saveXhsBotSettings(status, { autoUploadCrm: true }, storage);
  assert.equal(goalLess.configured, true);
  assert.equal(goalLess.useModel, true);
  assert.equal(goalLess.autoUploadCrm, true);
  assert.equal(goalLess.autoUploadTier, "high_medium");

  // Empty storage with neither goal nor keywords still requires target input.
  const freshStorage = new Map();
  await assert.rejects(resolveXhsBotJob({}, opts(freshStorage)), { code: "xhs_target_required" });

  // Unconfigured device with custom goal + keyword defaults to AI grading + same-account CRM upload (high_medium).
  const request = { autoUploadCrm: true, marketingGoal: "服务商", targetCustomerProfile: "买家", keyword };
  const job = await resolveXhsBotJob(request, opts(freshStorage));
  assert.equal(job.marketingGoal, "服务商\n目标客户画像：买家");
  assert.equal(job.useModel, true);
  assert.equal(job.autoUploadCrm, true);
  assert.equal(job.autoUploadTier, "high_medium");
  assert.equal(job.crmBlocked, false);

  // Explicit local opt-out blocks Bot CRM upload even if request asks for autoUploadCrm: true.
  await saveXhsBotSettings(status, { ...optedIn, autoUploadCrm: false }, storage);
  const blockedByLocal = await resolveXhsBotJob(request, opts(storage));
  assert.equal(blockedByLocal.autoUploadCrm, false);
  assert.equal(blockedByLocal.crmBlocked, true);

  // Saved settings stay strictly scoped per account/site/device/industry/slot.
  const saved = await saveXhsBotSettings(status, optedIn, storage);
  assert.equal(saved.configured, true);
  assert.equal(saved.autoUploadCrm, true);
  assert.equal(saved.autoUploadTier, "high");
  for (const changes of [
    { identity: { ...status.identity, tenantId: "other" } },
    { identity: { ...status.identity, userId: "other" } },
    { industryCode: "88", identity: { ...status.identity, edition: "0-88" } },
    { deviceId: "not-desktop" }, { accountSlot: "2" }, { baseUrl: "https://other.example" },
  ]) {
    const other = await loadXhsBotSettings({ ...status, ...changes }, storage);
    assert.equal(other.configured, false);
    assert.equal(other.marketingGoal, "");
    assert.deepEqual(other.keywords, []);
    assert.equal(other.autoUploadCrm, true);
    assert.equal(other.autoUploadTier, "high_medium");
  }
  // Custom goal from Bot still allows same-account CRM upload, while preserving saved high-tier lock.
  const customGoalJob = await resolveXhsBotJob(request, opts(storage));
  assert.equal(customGoalJob.autoUploadCrm, true);
  assert.equal(customGoalJob.autoUploadTier, "high");
  assert.equal((await resolveXhsBotJob({ autoUploadCrm: false }, opts(storage))).autoUploadCrm, false);
  assert.equal((await resolveXhsBotJob({ autoUploadCrm: false }, opts(storage))).crmBlocked, false);
  assert.equal((await resolveXhsBotJob({ useModel: false }, opts(storage))).autoUploadCrm, false);
  assert.equal((await resolveXhsBotJob({}, opts(storage))).autoUploadCrm, true);
  assert.equal((await resolveXhsBotJob({ keyword, autoUploadCrm: true }, { storage })).autoUploadCrm, false);
  await assert.rejects(resolveXhsBotJob({ marketingGoal: "新产品" }, {
    ...opts(storage), fetchImpl: async () => Response.json({ choices: [] }),
  }), { code: "xhs_target_required" });
});

test("direct Bot uses its scoped goal and model and rechecks permission for CRM note and lead writes", async t => {
  const timers = installBotHarness(t);
  const storage = new Map();
  await saveXhsBotSettings(status, { ...optedIn, keywords: [] }, storage);
  let note = { noteId: "note001", title: "海外仓怎么选", likes: 400, comments: 8, commentsKnown: true,
    url: "https://www.xiaohongshu.com/explore/note001", authorId: "author001", authorName: "广告" };
  const uploads = [];
  const noteWrites = [];
  const models = [];
  const calls = [];
  let tab;
  let authorized = true;
  let authorizationChecks = 0;
  const simulate = async () => runXhsRemoteTask({
    maxNotes: 1, minComments: 3, maxScrollRounds: 0, autoUploadTier: "high_medium",
    gatewayBaseUrl: "https://other.example", crmBaseUrl: "https://other.example", modelRef: "other::other-model",
  }, {
    ...opts(storage), confirmCrmWrite: async () => { authorizationChecks += 1; return authorized; },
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
      if (url.endsWith(collectedNotesRecordPath)) {
        noteWrites.push({ method: init.method, noteIds: JSON.parse(init.body).notes.map(record => record.noteId) });
      }
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        uploads.push(body);
        return Response.json({ ok: true, data: { created: 1, updated: 0, items: [{ index: 0, action: "created", leadId: "crm1" }] } });
      }
      const { content, data } = parseUntrustedData(body);
      models.push(content);
      const json = data.hotTopics ? { keywords: [{ keyword }] }
        : data.cards ? { decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 99 }] }
        : { leads: data.leads.map(lead => ({ leadKey: lead.leadKey, qualified: lead.role !== "author",
          tier: lead.nickname === "卖家甲" ? "high" : "medium", fitScore: 82, matchReason: "有真实需求" })) };
      return Response.json({ choices: [{ message: { content: JSON.stringify(json) } }] });
    },
  });
  const result = await simulate();
  assert.equal(result.aiStatus, "ok", JSON.stringify(result));
  assert.equal(result.aiAnalyzedLeads, 3);
  assert.equal(result.aiErrorCode, null);
  assert.equal(result.aiWarning, null);
  assert.equal(result.keywordSource, "suggested");
  assert.equal(result.crmUpload?.created, 1, JSON.stringify(result));
  assert.equal(authorizationChecks, 2);
  assert.deepEqual(noteWrites, [{ method: "POST", noteIds: [note.noteId] }]);
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].leads.map(lead => lead.userId), ["buyer1"]);
  assert.equal(uploads[0].marketingGoal, marketingGoal);
  assert.equal(models.length, 3);
  assert.ok(models.every(content => content.includes(marketingGoal)));
  assert.ok(calls.every(([url, industry]) => url.startsWith(status.baseUrl + "/api/") && industry === "6"));
  assert.equal(new URL(tab.url).searchParams.get("keyword"), keyword);
  const savedReport = await loadLastXhsReport(storage);
  assert.deepEqual(savedReport.keywords, [keyword]);
  assert.equal(savedReport.marketingGoal, marketingGoal);
  assert.equal(savedReport.summary.backendDedupSource, "collected_notes");
  assert.doesNotMatch(JSON.stringify(result), /海外仓|buyer1|卖家|crm1/);
  assert.equal(timers.activeRequestTimeouts().length, 0);
  authorized = false;
  note = { ...note, noteId: "note002", url: "https://www.xiaohongshu.com/explore/note002" };
  const denied = await simulate();
  assert.equal(denied.detailedNotes, 1);
  assert.equal(denied.crmUpload.code, "identity_mismatch");
  assert.equal(authorizationChecks, 4);
  assert.equal(noteWrites.length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(timers.activeRequestTimeouts().length, 0);
});

test("Bot E2E regression batches 3 notes / 23 leads across multiple model calls and uploads only tier-matching leads without PII", async t => {
  const timers = installBotHarness(t);
  const storage = new Map();
  const batchKeyword = "北美海外仓报价K3";
  await saveXhsBotSettings(status, {
    ...optedIn,
    keywords: [batchKeyword],
    autoUploadTier: "high_medium",
  }, storage);

  const noteSpecs = [
    { noteId: "note101", title: "海外仓选型笔记T1：北美海外仓报价K3对比", authorId: "u_author_1", authorName: "跨境作者昵称1", likes: 520, commentCount: 9 },
    { noteId: "note102", title: "海外仓选型笔记T2：北美海外仓报价K3避坑", authorId: "u_author_2", authorName: "跨境作者昵称2", likes: 480, commentCount: 6 },
    { noteId: "note103", title: "海外仓选型笔记T3：北美海外仓报价K3实测", authorId: "u_author_3", authorName: "跨境作者昵称3", likes: 430, commentCount: 5 },
  ];
  const notes = noteSpecs.map(spec => ({
    noteId: spec.noteId,
    title: spec.title,
    content: `${spec.title} 详细费用拆解`,
    likes: spec.likes,
    comments: spec.commentCount,
    commentsKnown: true,
    url: `https://www.xiaohongshu.com/explore/${spec.noteId}`,
    authorId: spec.authorId,
    authorName: spec.authorName,
  }));
  const commentsByNote = new Map(noteSpecs.map((spec, noteIdx) => [
    spec.noteId,
    Array.from({ length: spec.commentCount }, (_, idx) => ({
      userId: `u_n${noteIdx + 1}_c${idx + 1}`,
      nickname: `跨境卖家昵称${noteIdx + 1}_${idx + 1}`,
      text: `询盘评论内容${noteIdx + 1}_${idx + 1} 需要海外仓报价吗？`,
    })),
  ]));
  const noteById = new Map(notes.map(note => [note.noteId, note]));

  // 3 authors + (9 + 6 + 5) commenters = 23 unique leads.
  const highQualified = new Set(["u_n1_c1", "u_n2_c1", "u_n3_c1"]);
  const mediumQualified = new Set(["u_n1_c2", "u_n2_c2", "u_n3_c2"]);
  const disqualifiedHigh = new Set(["u_author_1", "u_n1_c3"]);
  const watchQualified = new Set(["u_n1_c4", "u_n1_c5", "u_n2_c3", "u_n2_c4", "u_n3_c3"]);
  const expectedUploadedIds = [...highQualified, ...mediumQualified].sort();

  const analysisCalls = [];
  const uploads = [];
  const crmLeadIds = [];
  let tab;

  const result = await runXhsRemoteTask({
    maxNotes: 3,
    minComments: 3,
    maxComments: 20,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 33, status: "complete" }; return tab; },
      async get() { return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes, loggedIn: true } }];
        const detailNote = noteById.get(arg.expectedNoteId);
        return [{
          result: {
            note: detailNote,
            modalOpen: arg.action !== "close-note",
            comments: commentsByNote.get(arg.expectedNoteId) || [],
          },
        }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        uploads.push(body);
        const items = body.leads.map((lead, index) => {
          const leadId = `crm_batch_secret_${index + 1}`;
          crmLeadIds.push(leadId);
          return { index, action: "created", userId: lead.userId, leadId };
        });
        return Response.json({ ok: true, data: { created: items.length, updated: 0, items } });
      }
      const { data } = parseUntrustedData(body);
      if (data.cards) {
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                decisions: data.cards.map((card, index) => ({
                  noteId: card.noteId,
                  shouldOpen: true,
                  relevanceScore: 98 - index,
                })),
              }),
            },
          }],
        });
      }
      analysisCalls.push({ leadCount: data.leads.length, maxTokens: body.max_tokens, leadKeys: data.leads.map(l => l.leadKey) });
      const leads = data.leads.map(lead => {
        if (highQualified.has(lead.leadKey)) {
          return { leadKey: lead.leadKey, qualified: true, tier: "high", fitScore: 92, matchReason: "明确海外仓选型需求" };
        }
        if (mediumQualified.has(lead.leadKey)) {
          return { leadKey: lead.leadKey, qualified: true, tier: "medium", fitScore: 76, matchReason: "有跨境仓储痛点" };
        }
        if (disqualifiedHigh.has(lead.leadKey)) {
          return { leadKey: lead.leadKey, qualified: false, tier: "high", fitScore: 80, matchReason: "非目标买家" };
        }
        if (watchQualified.has(lead.leadKey)) {
          return { leadKey: lead.leadKey, qualified: true, tier: "watch", fitScore: 50, matchReason: "信息不足暂观察" };
        }
        return { leadKey: lead.leadKey, qualified: false, tier: "irrelevant", fitScore: 15, matchReason: "无关讨论" };
      });
      return Response.json({ choices: [{ message: { content: JSON.stringify({ leads }) } }] });
    },
  });

  assert.ok(analysisCalls.length >= 3, `expected >= 3 analysis calls, got ${analysisCalls.length}`);
  assert.ok(analysisCalls.every(call => call.leadCount > 0 && call.leadCount <= 8), JSON.stringify(analysisCalls));
  assert.ok(analysisCalls.every(call => call.maxTokens >= 2048), JSON.stringify(analysisCalls));
  assert.equal(new Set(analysisCalls.flatMap(call => call.leadKeys)).size, 23);

  assert.equal(result.detailedNotes, 3);
  assert.equal(result.leadsCount, 23);
  assert.equal(result.highIntent, 3);
  assert.equal(result.mediumIntent, 3);
  assert.equal(result.aiStatus, "ok", JSON.stringify(result));
  assert.equal(result.aiAnalyzedLeads, 23);
  assert.equal(result.aiErrorCode, null);
  assert.equal(result.aiWarning, null);

  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].leads.map(lead => lead.userId).sort(), expectedUploadedIds);
  assert.equal(result.crmUpload?.ok, true, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.created, expectedUploadedIds.length);
  assert.equal(timers.activeRequestTimeouts().length, 0);

  const piiSentinels = [
    batchKeyword,
    ...notes.map(n => n.title),
    ...notes.map(n => n.authorId),
    ...notes.map(n => n.authorName),
    ...[...commentsByNote.values()].flat().flatMap(c => [c.userId, c.nickname, c.text]),
    ...crmLeadIds,
  ];
  assertNoSentinelsInReceipt(result, piiSentinels);
});

function createDegradedFixture() {
  const sentinels = {
    keyword: "私密关键词K9",
    noteTitle: "绝密笔记标题T9",
    authorId: "secret_author_999",
    authorName: "机密作者昵称A9",
    userId: "secret_uid_999",
    nickname: "机密用户昵称N9",
    comment: "机密评论详情C9 需要海外仓，求推荐报价？ sk_live_secret_token_999 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.secretSig",
    apiToken: "sk_live_secret_token_999",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.secretSig",
  };
  const note = {
    noteId: "note999",
    title: sentinels.noteTitle,
    content: `${sentinels.keyword} 选型需求分享`,
    likes: 450,
    comments: 8,
    commentsKnown: true,
    url: "https://www.xiaohongshu.com/explore/note999",
    authorId: sentinels.authorId,
    authorName: sentinels.authorName,
  };
  const comments = [
    { userId: sentinels.userId, nickname: sentinels.nickname, text: sentinels.comment },
    { userId: "secret_uid_998", nickname: "机密用户昵称N8", text: "需要海外仓，请问怎么收费？" },
  ];
  const leakChecks = [
    sentinels.keyword,
    sentinels.noteTitle,
    sentinels.authorId,
    sentinels.authorName,
    sentinels.userId,
    sentinels.nickname,
    "机密评论详情C9",
    sentinels.apiToken,
    sentinels.jwt,
    "secret_uid_998",
    "机密用户昵称N8",
  ];
  return { sentinels, note, comments, leakChecks };
}

test("degraded diagnostics on model_timeout report closed code/warning, skip CRM upload, and leak zero PII", async t => {
  const timers = installBotHarness(t);
  const { sentinels, note, comments, leakChecks } = createDegradedFixture();
  const storage = new Map();
  await saveXhsBotSettings(status, {
    ...optedIn,
    keywords: [sentinels.keyword],
    autoUploadTier: "high_medium",
  }, storage);

  const crmImports = [];
  const firedAnalysisTimeouts = [];
  let tab;

  const result = await runXhsRemoteTask({
    maxNotes: 1,
    minComments: 3,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 44, status: "complete" }; return tab; },
      async get() { return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
        return [{ result: { note, modalOpen: arg.action !== "close-note", comments } }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      if (url.endsWith("/api/crm/leads/import")) {
        crmImports.push(JSON.parse(init.body));
        throw new Error("CRM import must not be called when AI analysis degrades");
      }
      const body = JSON.parse(init.body);
      const { data } = parseUntrustedData(body);
      if (data.cards) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }) } }],
        });
      }
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(Object.assign(
          new Error(`Upstream timeout ${sentinels.keyword} ${sentinels.nickname} ${sentinels.apiToken} ${sentinels.jwt}`),
          { name: "AbortError" },
        ));
        if (init.signal?.aborted) {
          onAbort();
          return;
        }
        init.signal?.addEventListener("abort", onAbort, { once: true });
        queueMicrotask(() => {
          const ms = timers.fireNextRequestTimeout();
          firedAnalysisTimeouts.push(ms);
          if (ms == null) reject(new Error("expected pending bot-model timeout timer"));
        });
      });
    },
  });

  assert.ok(firedAnalysisTimeouts.length >= 1);
  assert.ok(
    firedAnalysisTimeouts.every(ms => typeof ms === "number" && ms === BOT_MODEL_HEADER_TIMEOUT_MS && ms <= 25_000 && ms < 30_000),
    JSON.stringify(firedAnalysisTimeouts),
  );
  assert.ok(
    timers.recordedTimeouts.some(ms => ms === BOT_MODEL_HEADER_TIMEOUT_MS && ms <= 25_000 && ms < 30_000),
    JSON.stringify(timers.recordedTimeouts),
  );
  assert.ok(
    timers.recordedTimeouts.some(ms => ms >= 45_000),
    JSON.stringify(timers.recordedTimeouts),
  );
  assert.equal(result.detailedNotes, 1);
  assert.equal(result.leadsCount, 3);
  assert.ok(result.highIntent >= 1, "rule-scored high-intent leads exist yet strict CRM upload must stay blocked");
  assert.equal(result.aiStatus, "degraded", JSON.stringify(result));
  assert.equal(result.aiAnalyzedLeads, 0);
  assert.equal(result.aiErrorCode, "model_timeout");
  assert.equal(result.aiWarning, "工作流网关模型请求超时，已保留规则评分，未触发严格 CRM 上传。");
  assert.equal(result.crmUpload?.ok, false, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.code, "no_valuable_leads");
  assert.equal(crmImports.length, 0);
  assert.equal(timers.activeRequestTimeouts().length, 0);
  assertNoSentinelsInReceipt(result, leakChecks);
});

test("degraded diagnostics on model_truncated report closed code/warning, skip CRM upload, and leak zero PII", async t => {
  const timers = installBotHarness(t);
  const { sentinels, note, comments, leakChecks } = createDegradedFixture();
  const storage = new Map();
  await saveXhsBotSettings(status, {
    ...optedIn,
    keywords: [sentinels.keyword],
    autoUploadTier: "high_medium",
  }, storage);

  const crmImports = [];
  const truncatedCalls = [];
  let tab;

  const result = await runXhsRemoteTask({
    maxNotes: 1,
    minComments: 3,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 55, status: "complete" }; return tab; },
      async get() { return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
        return [{ result: { note, modalOpen: arg.action !== "close-note", comments } }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      if (url.endsWith("/api/crm/leads/import")) {
        crmImports.push(JSON.parse(init.body));
        throw new Error("CRM import must not be called when AI analysis degrades");
      }
      const body = JSON.parse(init.body);
      const { data } = parseUntrustedData(body);
      if (data.cards) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }) } }],
        });
      }
      truncatedCalls.push({ leadCount: data.leads.length, maxTokens: body.max_tokens });
      return Response.json({
        choices: [{ finish_reason: "length", message: { content: "{\"leads\":[" } }],
      });
    },
  });

  // Initial batch retries once with expanded tokens, then splits into 2 sub-batches that each retry once.
  assert.equal(truncatedCalls.length, 6, JSON.stringify(truncatedCalls));
  assert.ok(truncatedCalls[1].maxTokens > truncatedCalls[0].maxTokens, JSON.stringify(truncatedCalls));
  assert.equal(result.detailedNotes, 1);
  assert.equal(result.leadsCount, 3);
  assert.ok(result.highIntent >= 1, "rule-scored high-intent leads exist yet strict CRM upload must stay blocked");
  assert.equal(result.aiStatus, "degraded", JSON.stringify(result));
  assert.equal(result.aiAnalyzedLeads, 0);
  assert.equal(result.aiErrorCode, "model_truncated");
  assert.equal(result.aiWarning, "工作流网关模型输出被截断，已保留规则评分。");
  assert.equal(result.crmUpload?.ok, false, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.code, "no_valuable_leads");
  assert.equal(crmImports.length, 0);
  assert.equal(timers.activeRequestTimeouts().length, 0);
  assertNoSentinelsInReceipt(result, leakChecks);
});

test("degraded diagnostics on HTTP 400 content_filter and -702 classify accurately, skip CRM upload, and leak zero PII", async t => {
  const cases = [
    {
      label: "HTTP 400 content_filter",
      response: (sentinels) => Response.json(
        { error: { code: "content_filter", message: `blocked ${sentinels.nickname} ${sentinels.apiToken}` } },
        { status: 400 },
      ),
      expectedCode: "model_content_filtered",
      expectedWarning: "工作流网关模型触发内容过滤，已保留规则评分。",
    },
    {
      label: "HTTP 400 -702 auth_required",
      response: (sentinels) => Response.json(
        { code: -702, message: `session expired for ${sentinels.userId} ${sentinels.jwt}` },
        { status: 400 },
      ),
      expectedCode: "model_auth_required",
      expectedWarning: "工作流网关登录或模型权限失效，请重新登录后重试。",
    },
  ];
  for (const tc of cases) {
    await t.test(tc.label, async st => {
      const timers = installBotHarness(st);
      const { sentinels, note, comments, leakChecks } = createDegradedFixture();
      const storage = new Map();
      await saveXhsBotSettings(status, {
        ...optedIn,
        keywords: [sentinels.keyword],
        autoUploadTier: "high_medium",
      }, storage);
      const crmImports = [];
      let analyzeCalls = 0;
      let tab;

      const result = await runXhsRemoteTask({
        maxNotes: 1,
        minComments: 3,
        maxScrollRounds: 0,
      }, {
        ...opts(storage),
        tabs: {
          async create(options) { tab = { ...options, id: 56, status: "complete" }; return tab; },
          async get() { return tab; },
          async remove() {},
        },
        scripting: {
          async executeScript({ args: [arg] }) {
            if (arg.action === "click-note") return [{ result: { clicked: true } }];
            if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
            return [{ result: { note, modalOpen: arg.action !== "close-note", comments } }];
          },
        },
        async fetchImpl(url, init) {
          const ledgerResponse = mockLedgerResponse(url);
          if (ledgerResponse) return ledgerResponse;
          if (url.endsWith("/api/crm/leads/import")) {
            crmImports.push(JSON.parse(init.body));
            throw new Error("CRM import must not be called when AI analysis degrades");
          }
          const body = JSON.parse(init.body);
          const { data } = parseUntrustedData(body);
          if (data.cards) {
            return Response.json({
              choices: [{ message: { content: JSON.stringify({ decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }) } }],
            });
          }
          analyzeCalls += 1;
          return tc.response(sentinels);
        },
      });

      assert.equal(analyzeCalls, 1);
      assert.equal(result.aiStatus, "degraded", JSON.stringify(result));
      assert.equal(result.aiAnalyzedLeads, 0);
      assert.equal(result.aiErrorCode, tc.expectedCode);
      assert.equal(result.aiWarning, tc.expectedWarning);
      assert.equal(result.crmUpload?.ok, false);
      assert.equal(result.crmUpload?.code, "no_valuable_leads");
      assert.equal(crmImports.length, 0);
      assert.equal(timers.activeRequestTimeouts().length, 0);
      assertNoSentinelsInReceipt(result, leakChecks);
    });
  }
});

test("degraded diagnostics sanitize injected non-enum model_* error codes carrying PII and skip CRM upload", async t => {
  const cases = [
    {
      name: "transport rejection with injected non-enum model_* error code",
      expectedCode: "model_network",
      expectedWarning: "工作流网关模型请求失败，请检查网络和登录状态。",
      onAnalyze(sentinels) {
        throw Object.assign(
          new Error(`upstream failed ${sentinels.nickname} ${sentinels.apiToken}`),
          { code: `model_secret_nickname_leak_${sentinels.userId}` },
        );
      },
    },
    {
      name: "HTTP 200 JSON error envelope with injected non-enum model_* error code",
      expectedCode: "model_incomplete",
      expectedWarning: "工作流网关模型未返回完整的分析结果，已保留规则评分。",
      onAnalyze(sentinels) {
        return Response.json({
          error: {
            code: `model_secret_nickname_leak_${sentinels.nickname}`,
            message: sentinels.comment,
          },
        });
      },
    },
  ];

  for (const [idx, scenario] of cases.entries()) {
    await t.test(scenario.name, async st => {
      const timers = installBotHarness(st);
      const { sentinels, note, comments, leakChecks } = createDegradedFixture();
      const storage = new Map();
      await saveXhsBotSettings(status, {
        ...optedIn,
        keywords: [sentinels.keyword],
        autoUploadTier: "high_medium",
      }, storage);

      const crmImports = [];
      let analysisCalls = 0;
      let tab;

      const result = await runXhsRemoteTask({
        maxNotes: 1,
        minComments: 3,
        maxScrollRounds: 0,
      }, {
        ...opts(storage),
        tabs: {
          async create(options) { tab = { ...options, id: 66 + idx, status: "complete" }; return tab; },
          async get() { return tab; },
          async remove() {},
        },
        scripting: {
          async executeScript({ args: [arg] }) {
            if (arg.action === "click-note") return [{ result: { clicked: true } }];
            if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
            return [{ result: { note, modalOpen: arg.action !== "close-note", comments } }];
          },
        },
        async fetchImpl(url, init) {
          const ledgerResponse = mockLedgerResponse(url);
          if (ledgerResponse) return ledgerResponse;
          if (url.endsWith("/api/crm/leads/import")) {
            crmImports.push(JSON.parse(init.body));
            throw new Error("CRM import must not be called when AI analysis degrades");
          }
          const body = JSON.parse(init.body);
          const { data } = parseUntrustedData(body);
          if (data.cards) {
            return Response.json({
              choices: [{ message: { content: JSON.stringify({ decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }) } }],
            });
          }
          analysisCalls += 1;
          return scenario.onAnalyze(sentinels);
        },
      });

      assert.ok(analysisCalls >= 1);
      assert.equal(result.detailedNotes, 1);
      assert.equal(result.leadsCount, 3);
      assert.ok(result.highIntent >= 1, "rule-scored high-intent leads exist yet strict CRM upload must stay blocked");
      assert.equal(result.aiStatus, "degraded", JSON.stringify(result));
      assert.equal(result.aiAnalyzedLeads, 0);
      assert.ok(KNOWN_XHS_AI_ERROR_CODES.has(result.aiErrorCode), JSON.stringify(result));
      assert.equal(result.aiErrorCode, scenario.expectedCode);
      assert.equal(result.aiErrorCode.includes("model_secret_nickname_leak"), false);
      assert.equal(typeof result.aiWarning, "string");
      assert.ok(result.aiWarning.length > 0);
      assert.equal(result.aiWarning, scenario.expectedWarning);
      assert.equal(result.crmUpload?.ok, false, JSON.stringify(result.crmUpload));
      assert.equal(result.crmUpload?.code, "no_valuable_leads");
      assert.equal(crmImports.length, 0);
      assert.equal(timers.activeRequestTimeouts().length, 0);
      assertNoSentinelsInReceipt(result, [...leakChecks, "model_secret_nickname_leak"]);
    });
  }
});

test("partial model_timeout runs strict AI-only CRM upload for analyzed half and reports partial timeout warning without PII", async t => {
  const timers = installBotHarness(t);
  const { sentinels, note: baseNote, comments, leakChecks } = createDegradedFixture();
  // Ensure the author ranks above the second high-intent commenter so splitBatchInHalf
  // puts [author, first commenter] in half 1 and the high-intent second commenter in half 2.
  const note = {
    ...baseNote,
    content: `${sentinels.keyword} 需要海外仓，求推荐报价，怎么选多少钱？`,
  };
  const storage = new Map();
  await saveXhsBotSettings(status, {
    ...optedIn,
    keywords: [sentinels.keyword],
    autoUploadTier: "high_medium",
  }, storage);

  const crmImports = [];
  const firedAnalysisTimeouts = [];
  const analysisCalls = [];
  let qualifiedLeadKey = null;
  let half1LeadKeys = [];
  let half2LeadKeys = [];
  let tab;

  const stallWithTimeout = (signal) => new Promise((_resolve, reject) => {
    const onAbort = () => reject(Object.assign(
      new Error(`Upstream timeout ${sentinels.keyword} ${sentinels.nickname} ${sentinels.apiToken} ${sentinels.jwt}`),
      { name: "AbortError" },
    ));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    queueMicrotask(() => {
      const ms = timers.fireNextRequestTimeout();
      firedAnalysisTimeouts.push(ms);
      if (ms == null) reject(new Error("expected pending bot-model timeout timer"));
    });
  });

  const result = await runXhsRemoteTask({
    maxNotes: 1,
    minComments: 3,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 77, status: "complete" }; return tab; },
      async get() { return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
        return [{ result: { note, modalOpen: arg.action !== "close-note", comments } }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        crmImports.push(body);
        const items = body.leads.map((lead, index) => ({
          index,
          action: "created",
          userId: lead.userId,
          leadId: `crm_partial_secret_${index + 1}`,
        }));
        return Response.json({ ok: true, data: { created: items.length, updated: 0, items } });
      }
      const { data } = parseUntrustedData(body);
      if (data.cards) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }) } }],
        });
      }
      const callIndex = analysisCalls.length + 1;
      analysisCalls.push(data.leads.map(lead => ({ leadKey: lead.leadKey, role: lead.role })));
      if (callIndex === 1) {
        return stallWithTimeout(init.signal);
      }
      if (callIndex === 2) {
        const commenter = data.leads.find(lead => lead.role === "commenter");
        assert.ok(commenter, `expected a commenter in half 1: ${JSON.stringify(data.leads)}`);
        qualifiedLeadKey = commenter.leadKey;
        half1LeadKeys = data.leads.map(lead => lead.leadKey);
        const leads = data.leads.map(lead => (
          lead.leadKey === qualifiedLeadKey
            ? { leadKey: lead.leadKey, qualified: true, tier: "high", fitScore: 92, matchReason: "明确海外仓选型需求" }
            : { leadKey: lead.leadKey, qualified: false, tier: "irrelevant", fitScore: 10, matchReason: "非目标买家" }
        ));
        return Response.json({ choices: [{ message: { content: JSON.stringify({ leads }) } }] });
      }
      half2LeadKeys = data.leads.map(lead => lead.leadKey);
      return stallWithTimeout(init.signal);
    },
  });

  assert.equal(analysisCalls.length, 3, JSON.stringify(analysisCalls));
  assert.equal(analysisCalls[0].length, 3);
  assert.equal(half1LeadKeys.length, 2);
  assert.equal(half2LeadKeys.length, 1);
  assert.ok(qualifiedLeadKey && half1LeadKeys.includes(qualifiedLeadKey));
  assert.ok(!half2LeadKeys.includes(qualifiedLeadKey));

  const savedReport = await loadLastXhsReport(storage);
  const timedOutLead = savedReport?.leads?.find(lead => lead.userId === half2LeadKeys[0]);
  assert.ok(timedOutLead, "expected timed-out half 2 lead in saved report");
  assert.equal(timedOutLead.tier, "high", "timed-out half 2 lead must retain high rule-scored tier");
  assert.notEqual(timedOutLead.aiAnalyzed, true, "timed-out half 2 lead must remain unanalyzed");

  assert.equal(crmImports.length, 1);
  assert.deepEqual(crmImports[0].leads.map(lead => lead.userId), [qualifiedLeadKey]);
  assert.equal(result.crmUpload?.ok, true, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.created, 1);

  assert.equal(result.detailedNotes, 1);
  assert.equal(result.leadsCount, 3);
  assert.equal(result.highIntent, 2, "expected 1 AI-qualified high lead plus 1 unanalyzed rule-scored high lead");
  assert.equal(result.aiStatus, "degraded", JSON.stringify(result));
  assert.ok(result.aiAnalyzedLeads > 0 && result.aiAnalyzedLeads < result.leadsCount, JSON.stringify(result));
  assert.equal(result.aiAnalyzedLeads, 2);
  assert.equal(result.aiErrorCode, "model_timeout");
  assert.equal(result.aiWarning, "部分批次模型请求超时，未分析线索保留规则评分，已仅上传通过 AI 审核的线索。");
  assert.equal(result.aiWarning.includes("未触发严格 CRM 上传"), false);

  assert.equal(firedAnalysisTimeouts.length, 2, JSON.stringify(firedAnalysisTimeouts));
  assert.ok(
    firedAnalysisTimeouts.every(ms => typeof ms === "number" && ms === BOT_MODEL_HEADER_TIMEOUT_MS && ms <= 25_000 && ms < 30_000),
    JSON.stringify(firedAnalysisTimeouts),
  );
  assert.ok(
    timers.recordedTimeouts.some(ms => ms === BOT_MODEL_HEADER_TIMEOUT_MS && ms <= 25_000 && ms < 30_000),
    JSON.stringify(timers.recordedTimeouts),
  );
  assert.ok(
    timers.recordedTimeouts.some(ms => ms >= 45_000),
    JSON.stringify(timers.recordedTimeouts),
  );
  assert.equal(timers.activeRequestTimeouts().length, 0);
  assertNoSentinelsInReceipt(result, [...leakChecks, "crm_partial_secret_1"]);
});

test("partial model_timeout with >200 AI-qualified leads preserves partial timeout warning when CRM batch 2 fails after batch 1 syncs", async t => {
  assert.equal(MAX_CRM_IMPORT_BATCH, 200);
  const timers = installBotHarness(t);
  const sentinels = {
    keyword: "私密批量词K6",
    apiToken: "sk_live_p26_secret_token",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwMjYifQ.secretSigP26",
  };
  const storage = new Map();
  await saveXhsBotSettings(status, {
    ...optedIn,
    keywords: [sentinels.keyword],
    autoUploadTier: "high_medium",
  }, storage);

  const noteSpecs = [
    {
      noteId: "note201",
      title: "绝密批量笔记1：海外仓批量选型",
      authorId: "secret_p26_author_1",
      authorName: "机密批量作者1",
      likes: 900,
      collects: 300,
      commentCount: 103,
    },
    {
      noteId: "note202",
      title: "绝密批量笔记2：海外仓批量比价",
      authorId: "secret_p26_author_2",
      authorName: "机密批量作者2",
      likes: 400,
      collects: 80,
      commentCount: 105,
    },
  ];
  const notes = noteSpecs.map(spec => ({
    noteId: spec.noteId,
    title: spec.title,
    content: `${sentinels.keyword} ${spec.title} 需要海外仓，请问怎么报价？`,
    likes: spec.likes,
    collects: spec.collects,
    comments: spec.commentCount,
    commentsKnown: true,
    url: `https://www.xiaohongshu.com/explore/${spec.noteId}`,
    authorId: spec.authorId,
    authorName: spec.authorName,
  }));
  const commentsByNote = new Map(noteSpecs.map((spec, noteIdx) => [
    spec.noteId,
    Array.from({ length: spec.commentCount }, (_, idx) => ({
      userId: `secret_p26_n${noteIdx + 1}_c${idx + 1}`,
      nickname: `机密批量卖家${noteIdx + 1}_${idx + 1}`,
      text: idx === 0 && noteIdx === 0
        ? `机密批量评论${noteIdx + 1}_${idx + 1} 需要海外仓，请问怎么报价？ ${sentinels.apiToken} ${sentinels.jwt}`
        : `机密批量评论${noteIdx + 1}_${idx + 1} 需要海外仓，请问怎么报价？`,
    })),
  ]));
  const noteById = new Map(notes.map(note => [note.noteId, note]));

  const analysisCalls = [];
  const firedAnalysisTimeouts = [];
  const crmImports = [];
  const crmLeadIds = [];
  let tab;

  const stallWithTimeout = (signal) => new Promise((_resolve, reject) => {
    const onAbort = () => reject(Object.assign(
      new Error(`Upstream timeout ${sentinels.keyword} ${sentinels.apiToken} ${sentinels.jwt}`),
      { name: "AbortError" },
    ));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    queueMicrotask(() => {
      const ms = timers.fireNextRequestTimeout();
      firedAnalysisTimeouts.push(ms);
      if (ms == null) reject(new Error("expected pending bot-model timeout timer"));
    });
  });

  const result = await runXhsRemoteTask({
    maxNotes: 2,
    maxComments: 200,
    minComments: 3,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 88, status: "complete" }; return tab; },
      async get() { return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes, loggedIn: true } }];
        const detailNote = noteById.get(arg.expectedNoteId);
        return [{
          result: {
            note: detailNote,
            modalOpen: arg.action !== "close-note",
            comments: commentsByNote.get(arg.expectedNoteId) || [],
          },
        }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        crmImports.push(body);
        if (crmImports.length === 1) {
          const items = body.leads.map((lead, index) => {
            const leadId = `crm_p26_secret_${index + 1}`;
            crmLeadIds.push(leadId);
            return { index, action: "created", userId: lead.userId, leadId };
          });
          return Response.json({ ok: true, data: { created: items.length, updated: 0, items } });
        }
        return Response.json({ message: "crm_batch_2_unavailable" }, { status: 500 });
      }
      const { data } = parseUntrustedData(body);
      if (data.cards) {
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                decisions: data.cards.map((card, index) => ({
                  noteId: card.noteId,
                  shouldOpen: true,
                  relevanceScore: 99 - index,
                })),
              }),
            },
          }],
        });
      }
      const callIndex = analysisCalls.length + 1;
      analysisCalls.push({ leadCount: data.leads.length, leadKeys: data.leads.map(lead => lead.leadKey) });
      if (callIndex <= 26) {
        const leads = data.leads.map(lead => ({
          leadKey: lead.leadKey,
          qualified: true,
          tier: "high",
          fitScore: 90,
          matchReason: "明确海外仓选型需求",
        }));
        return Response.json({ choices: [{ message: { content: JSON.stringify({ leads }) } }] });
      }
      return stallWithTimeout(init.signal);
    },
  });

  // 26 full batches of 8 succeed (208 leads); batch 27 (2 leads) times out and splits into 2 halves of 1 that also time out.
  assert.equal(analysisCalls.length, 29, JSON.stringify(analysisCalls.map(c => c.leadCount)));
  assert.deepEqual(analysisCalls.slice(0, 26).map(c => c.leadCount), Array(26).fill(8));
  assert.deepEqual(analysisCalls.slice(26).map(c => c.leadCount), [2, 1, 1]);
  assert.equal(firedAnalysisTimeouts.length, 3, JSON.stringify(firedAnalysisTimeouts));
  assert.ok(
    firedAnalysisTimeouts.every(ms => typeof ms === "number" && ms === BOT_MODEL_HEADER_TIMEOUT_MS && ms <= 25_000 && ms < 30_000),
    JSON.stringify(firedAnalysisTimeouts),
  );

  assert.equal(crmImports.length, 2);
  assert.equal(crmImports[0].leads.length, 200);
  assert.equal(crmImports[1].leads.length, 8);
  const timedOutLeadKeys = new Set(analysisCalls[26].leadKeys);
  const uploadedUserIds = crmImports.flatMap(batch => batch.leads.map(lead => lead.userId));
  assert.equal(new Set(uploadedUserIds).size, 208);
  for (const key of timedOutLeadKeys) {
    assert.equal(uploadedUserIds.includes(key), false, `timed-out lead ${key} must not be uploaded to CRM`);
  }

  assert.equal(result.detailedNotes, 2);
  assert.equal(result.leadsCount, 210);
  assert.equal(result.crmUpload?.ok, false, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.code, "http_error");
  assert.equal(result.crmUpload?.status, 500);
  assert.ok((result.crmUpload?.syncedCount ?? 0) > 0, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.syncedCount, 200);
  assert.equal(result.crmUpload?.created, 200);

  assert.equal(result.aiStatus, "degraded", JSON.stringify(result));
  assert.equal(result.aiAnalyzedLeads, 208);
  assert.equal(result.aiErrorCode, "model_timeout");
  assert.equal(result.aiWarning.includes("未触发严格 CRM 上传"), false);
  assert.equal(result.aiWarning, "部分批次模型请求超时，未分析线索保留规则评分，已仅上传通过 AI 审核的线索。");
  assert.equal(timers.activeRequestTimeouts().length, 0);

  const leakChecks = [
    sentinels.keyword,
    sentinels.apiToken,
    sentinels.jwt,
    "crm_batch_2_unavailable",
    "机密批量评论",
    ...notes.flatMap(n => [n.title, n.authorId, n.authorName]),
    ...[...commentsByNote.values()].flat().flatMap(c => [c.userId, c.nickname, c.text]),
    ...crmLeadIds,
  ];
  assertNoSentinelsInReceipt(result, leakChecks);
});

test("openXhsWorkflowTab attaches closed tab codes without changing the existing messages", async () => {
  const explore = "https://www.xiaohongshu.com/explore";
  const tabsFor = (current) => ({
    async create() { return { id: 3, active: true, url: explore, status: "loading" }; },
    async get() { return current; },
  });
  await assert.rejects(
    openXhsWorkflowTab({ href: explore, timeoutMs: 0, tabs: tabsFor({ id: 3, active: true, status: "loading", url: explore }) }),
    error => error.code === "xhs_page_timeout" && error.message === "小红书页面加载超时，请检查登录状态或页面访问权限后重试。",
  );
  await assert.rejects(
    openXhsWorkflowTab({ href: explore, timeoutMs: 0, tabs: tabsFor(null) }),
    error => error.code === "xhs_tab_changed" && error.message === "小红书标签已关闭或切换，请重试。",
  );
  await assert.rejects(
    openXhsWorkflowTab({
      href: explore,
      timeoutMs: 0,
      tabs: tabsFor({ id: 3, active: false, status: "complete", url: explore }),
    }),
    error => error.code === "xhs_tab_changed" && error.message === "小红书标签已关闭或切换，请重试。",
  );
  await assert.rejects(
    openXhsWorkflowTab({
      href: explore,
      timeoutMs: 0,
      tabs: tabsFor({ id: 3, active: true, status: "complete", url: "https://example.com/away" }),
    }),
    error => error.code === "xhs_tab_changed" && error.message === "小红书页面已跳转，请检查登录状态或页面访问权限后重试。",
  );
});

test("Bot completion attaches gateway precondition codes outside BOT_MODEL_ERROR_CODES", () => {
  assert.equal(Object.values(BOT_MODEL_ERROR_CODES).includes("gateway_not_ready"), false);
  assert.equal(Object.values(BOT_MODEL_ERROR_CODES).includes("industry_mismatch"), false);
  for (const changes of [{ baseUrl: "not a url" }, { enabled: false }, { hasHostPermission: false }]) {
    assert.throws(() => createXhsBotCompletion({ ...status, ...changes }), error => {
      assert.equal(error.code, "gateway_not_ready");
      assert.equal(error.message, "请先连接并授权工作流网关。");
      return true;
    });
  }
  assert.throws(() => createXhsBotCompletion({ ...status, identity: { edition: "0-8" } }), error => {
    assert.equal(error.code, "industry_mismatch");
    assert.equal(error.message, "工作流网关的行业与当前账号不一致。");
    return true;
  });
});

test("foreign closed codes keep fixed zero-PII messages", async t => {
  installBotHarness(t);
  const cases = [
    ["xhs_page_timeout", "小红书页面加载超时，请稍后重试。"],
    ["gateway_not_ready", "工作流网关未连接或未授权，请先在插件设置中连接网关。"],
    ["industry_mismatch", "工作流网关的行业与当前账号不一致，请先在插件设置中核对行业。"],
  ];
  for (const [code, message] of cases) {
    const secret = `LEAK ${code} https://evil.example/user/profile/abc sk-secret-token`;
    await assert.rejects(
      runXhsRemoteTask({ keywords: ["词"], useModel: false, maxNotes: 0, maxScrollRounds: 0 }, {
        flowReleaseStatus: status,
        storage: new Map(),
        permissions: { contains: async () => true },
        tabs: {
          async create() { throw Object.assign(new Error(secret), { code }); },
          async get() { return null; },
          async remove() {},
        },
        scripting: { async executeScript() { return []; } },
      }),
      error => {
        const serialized = JSON.stringify(error);
        assert.equal(error.code, code);
        assert.equal(error.message, message);
        assert.equal(serialized.includes("LEAK"), false);
        assert.equal(serialized.includes("evil.example"), false);
        assert.equal(serialized.includes("sk-secret"), false);
        return true;
      },
    );
  }
});

test("Bot tasks default to fast pacing and honor an explicit profile", async t => {
  installBotHarness(t);
  async function collect(pacing) {
    const storage = new Map();
    const keyword = "节奏词";
    let tab;
    await runXhsRemoteTask({
      keywords: [keyword],
      marketingGoal: "找买家",
      useModel: false,
      maxNotes: 0,
      maxScrollRounds: 0,
      ...(pacing === undefined ? {} : { pacing }),
    }, {
      flowReleaseStatus: status,
      storage,
      permissions: { contains: async () => true },
      tabs: {
        async create(options) {
          tab = { ...options, id: 81, active: true, status: "complete" };
          return tab;
        },
        async get() { return tab; },
        async update(id, options) {
          tab = { ...tab, ...options, id, status: "complete" };
          return tab;
        },
        async remove() {},
      },
      scripting: {
        async executeScript() {
          return [{ result: { notes: [], loggedIn: true, url: tab?.url, urlMatches: true, searchSubmitted: true } }];
        },
      },
    });
    return loadLastXhsReport(storage);
  }
  assert.equal((await collect()).pacing, "fast");
  assert.equal((await collect("relaxed")).pacing, "relaxed");
  assert.equal((await collect("nope")).pacing, "fast");
});

test("transitional blank tabs are allowed on update and rejected by executeScript or an off-host pendingUrl", async t => {
  installBotHarness(t);
  const explore = "https://www.xiaohongshu.com/explore";
  for (const blankUrl of ["about:blank", ""]) {
    let gets = 0;
    await assert.rejects(
      runXhsRemoteTask({ keywords: ["词"], useModel: false, maxNotes: 0, maxScrollRounds: 0 }, {
        flowReleaseStatus: status,
        storage: new Map(),
        permissions: { contains: async () => true },
        tabs: {
          async create() { return { id: 91, active: true, status: "complete", url: explore }; },
          async get() {
            gets += 1;
            if (gets === 1) return { id: 91, active: true, status: "complete", url: explore };
            return { id: 91, active: true, status: "complete", url: blankUrl, pendingUrl: explore };
          },
          async update() { throw new Error("update should not run"); },
          async remove() {},
        },
        scripting: { async executeScript() { throw new Error("script should not run on a blank tab"); } },
      }),
      error => error.code === "xhs_tab_changed" && error.message === "小红书任务标签页已跳转，已停止采集。",
    );
  }

  const first = buildSearchUrl("词一");
  const second = buildSearchUrl("词二");
  let phase = "ready";
  const updates = [];
  let tab = null;
  await runXhsRemoteTask({
    keywords: ["词一", "词二"],
    marketingGoal: "找买家",
    useModel: false,
    maxNotes: 0,
    maxScrollRounds: 0,
  }, {
    flowReleaseStatus: status,
    storage: new Map(),
    permissions: { contains: async () => true },
    tabs: {
      async create(options) {
        tab = { ...options, id: 92, active: true, status: "complete" };
        return tab;
      },
      async get() {
        if (phase === "transitional") {
          return { id: 92, active: true, status: "loading", url: "about:blank", pendingUrl: second };
        }
        return tab;
      },
      async update(id, options) {
        updates.push({ phase, url: options.url });
        phase = "ready";
        tab = { ...tab, ...options, id, status: "complete" };
        return tab;
      },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "submit-search" && arg.keyword === "词二") {
          phase = "transitional";
          return [{ result: { searchSubmitted: false, url: first, urlMatches: false } }];
        }
        return [{ result: {
          notes: [], loggedIn: true, url: tab?.url || first, urlMatches: true,
          searchSubmitted: true, sortSelected: arg.action === "select-sort",
          sortChanged: arg.action === "select-sort",
        } }];
      },
    },
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].phase, "transitional");
  assert.equal(updates[0].url, second);

  phase = "ready";
  tab = null;
  await assert.rejects(
    runXhsRemoteTask({
      keywords: ["词一", "词二"],
      marketingGoal: "找买家",
      useModel: false,
      maxNotes: 0,
      maxScrollRounds: 0,
    }, {
      flowReleaseStatus: status,
      storage: new Map(),
      permissions: { contains: async () => true },
      tabs: {
        async create(options) {
          tab = { ...options, id: 93, active: true, status: "complete" };
          return tab;
        },
        async get() {
          if (phase === "offhost") {
            return { id: 93, active: true, status: "complete", url: "about:blank", pendingUrl: "https://evil.example/phish" };
          }
          return tab;
        },
        async update() { throw new Error("off-host pendingUrl must be rejected before update"); },
        async remove() {},
      },
      scripting: {
        async executeScript({ args: [arg] }) {
          if (arg.action === "submit-search" && arg.keyword === "词二") {
            phase = "offhost";
            return [{ result: { searchSubmitted: false, url: first } }];
          }
          return [{ result: {
            notes: [], loggedIn: true, url: tab?.url || first, urlMatches: true,
            searchSubmitted: true, sortSelected: arg.action === "select-sort",
          } }];
        },
      },
    }),
    error => error.code === "xhs_tab_changed"
      && error.message === "小红书任务标签页已跳转，已停止采集。"
      && !String(error.message).includes("evil.example"),
  );
});

test("runXhsRemoteTask accepts trailing-slash /search_result/ landing URLs and still halts on in-page risk", async t => {
  installBotHarness(t);
  const keyword = "跨境独立站收款";
  const withSlash = (href) => {
    const parsed = new URL(href);
    if (parsed.pathname === "/search_result") parsed.pathname = "/search_result/";
    return parsed.href;
  };
  let tab = null;
  let removed = 0;
  const receipt = await runXhsRemoteTask({
    keywords: [keyword],
    marketingGoal: "寻找跨境收款买家",
    useModel: false,
    maxNotes: 1,
    minLikes: 0,
    minComments: 0,
    maxScrollRounds: 0,
  }, {
    flowReleaseStatus: status,
    storage: new Map(),
    permissions: { contains: async () => true },
    tabs: {
      async create(options) {
        tab = { ...options, id: 101, active: false, status: "complete", url: withSlash(options.url) };
        return tab;
      },
      async get(id) { return tab?.id === id ? tab : null; },
      async update(id, options) {
        tab = { ...tab, ...options, id, status: "complete", url: withSlash(options.url || tab.url) };
        return tab;
      },
      async remove() { removed += 1; },
    },
    scripting: {
      async executeScript({ func, args: [arg] }) {
        if (func.name === "readXhsSearchAndTopics") {
          const notes = [{ noteId: "slashNote01", title: "跨境独立站收款求推荐", likes: 50, comments: 5, url: "https://www.xiaohongshu.com/explore/slashNote01" }];
          if (arg.action === "select-time-range") {
            return [{ result: { ok: true, url: tab.url, urlMatches: true, loggedIn: true, riskSignal: null, notes, timeRange: arg.timeRange, timeRangeSelected: true, timeRangeChanged: false, timeRangeLabel: "半年内", hotTopics: [], warnings: [] } }];
          }
          if (arg.action === "click-note") {
            return [{ result: { ok: true, url: tab.url, urlMatches: true, loggedIn: true, riskSignal: null, notes, clicked: true, clickedNoteId: "slashNote01", modalOpen: true } }];
          }
          return [{ result: { ok: true, url: tab.url, urlMatches: true, loggedIn: true, riskSignal: null, notes, hotTopics: [], warnings: [] } }];
        }
        if (func.name === "readXhsNoteDetailAndComments") {
          return [{ result: {
            ok: true, url: tab.url, urlMatches: true, modalOpen: arg.action !== "close-note", closed: arg.action === "close-note", riskSignal: null,
            note: { noteId: "slashNote01", title: "跨境独立站收款求推荐", content: "急需收款方案", likes: 50, comments: 1, authorId: "auth01", authorName: "卖家A" },
            comments: [{ commentId: "c1", userId: "buyer01", nickname: "买家B", text: "求推荐独立站收款通道" }],
          } }];
        }
        return [{ result: { ok: true, url: tab.url, urlMatches: true, loggedIn: true, riskSignal: null } }];
      },
    },
  });
  assert.equal(receipt.sortsTriedCount, 1);
  assert.equal(receipt.scannedNotes, 1);
  assert.equal(receipt.detailedNotes, 1);
  assert.equal(receipt.warningCount, 0);
  assert.equal(removed, 1);

  // Verify full parameter forwarding, snake_case + Chinese sort aliases, maxNotes > 8 (clamped by paramsCap),
  // safe autoUploadTier narrowing (never widening), active created tab closing, closeTab=false, and zero-PII appliedParams
  {
    const storage = new Map();
    await saveXhsBotSettings(status, {
      marketingGoal: "寻找跨境收款买家",
      keywords: ["默认词"],
      useModel: true,
      autoUploadCrm: true,
      autoUploadTier: "high_medium",
    }, storage);

    const seen = [];
    let createdTab = null;
    const removedIds = [];
    const customReceipt = await runXhsRemoteTask({
      keywords: ["跨境电商", "POD"],
      sort: "最新",
      pacing: "fast",
      min_likes: 15,
      min_comments: 2,
      max_notes: 20,
      max_comments: 60,
      max_scroll_rounds: 5,
      include_authors: false,
      intent_keywords: ["求推荐", "怎么买"],
      category_tags: ["跨境", "POD"],
      auto_tag_keywords: false,
      dedup: false,
      exclude_note_ids: ["noteOld1"],
      auto_upload_tier: "high",
      use_model: false,
    }, {
      flowReleaseStatus: status,
      storage,
      paramsCap: { maxNotes: 14 },
      permissions: { contains: async () => true },
      tabs: {
        async create(options) {
          // Simulate user clicking the tab (active: true) — must still be closed on finish
          createdTab = { ...options, id: 201, active: true, status: "complete", url: options.url };
          return createdTab;
        },
        async get(id) { return createdTab?.id === id ? createdTab : null; },
        async update(id, options) {
          createdTab = { ...createdTab, ...options, id };
          return createdTab;
        },
        async remove(id) {
          removedIds.push(id);
          if (createdTab?.id === id) createdTab = null;
        },
      },
      async discoverLeads(req) {
        seen.push(req);
        await req.tabs.create({ url: "https://www.xiaohongshu.com/search_result?keyword=POD", active: false });
        return {
          ok: true,
          collectedAt: "2026-12-20T00:00:00.000Z",
          keywords: req.keywords,
          scannedNotes: 1,
          qualifiedNotes: 1,
          notes: [],
          leads: [],
          summary: { totalLeads: 0 },
          warnings: [],
        };
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sort, "latest");
    assert.equal(seen[0].pacing, "fast");
    assert.equal(seen[0].dedup, false);
    assert.deepEqual(seen[0].excludeNoteIds, ["noteOld1"]);
    assert.deepEqual(seen[0].categoryTags, ["跨境", "POD"]);
    assert.equal(seen[0].autoTagKeywords, false);
    assert.equal(seen[0].closeCreatedTab, true);
    assert.deepEqual(seen[0].criteria, {
      minLikes: 15,
      minComments: 2,
      maxNotes: 14,
      maxComments: 60,
      maxScrollRounds: 5,
      includeAuthors: false,
      intentKeywords: ["求推荐", "怎么买"],
      maxLeadAgeDays: 0,
      excludeKeywords: [],
    });
    assert.equal(seen[0].timeRange, "half_year");
    assert.deepEqual(removedIds, [201]);
    assert.deepEqual(customReceipt.appliedParams, {
      sort: "latest",
      pacing: "fast",
      dedup: false,
      maxNotes: 14,
      minLikes: 15,
      minComments: 2,
      maxComments: 60,
      maxScrollRounds: 5,
      includeAuthors: false,
      useModel: false,
      autoUploadTier: "high",
      categoryTagsCount: 2,
      autoTagKeywords: false,
      closeTab: true,
      timeRange: "half_year",
      maxLeadAgeDays: 0,
      excludeKeywordsCount: 0,
    });
    // Receipt must not leak raw tag or keyword strings in appliedParams
    assert.equal(JSON.stringify(customReceipt.appliedParams).includes("求推荐"), false);
    assert.equal(JSON.stringify(customReceipt.appliedParams).includes("跨境"), false);

    // Narrowing high_medium -> high works, while widening high -> high_medium is still blocked
    await saveXhsBotSettings(status, {
      marketingGoal: "寻找跨境收款买家",
      keywords: ["默认词"],
      useModel: true,
      autoUploadCrm: true,
      autoUploadTier: "high",
    }, storage);
    const widenedAttempt = await resolveXhsBotJob(
      { keywords: ["POD"], autoUploadTier: "high_medium" },
      { flowReleaseStatus: status, storage, confirmCrmWrite: async () => true },
    );
    assert.equal(widenedAttempt.autoUploadTier, "high");

    // closeTab: false keeps the created tab open
    const keptRemoved = [];
    let keptTab = null;
    await runXhsRemoteTask({ keywords: ["POD"], useModel: false, closeTab: false }, {
      flowReleaseStatus: status,
      storage,
      permissions: { contains: async () => true },
      tabs: {
        async create(options) {
          keptTab = { ...options, id: 202, active: false, status: "complete", url: options.url };
          return keptTab;
        },
        async get(id) { return keptTab?.id === id ? keptTab : null; },
        async update(id, options) { return { ...keptTab, ...options, id }; },
        async remove(id) { keptRemoved.push(id); },
      },
      async discoverLeads(req) {
        assert.equal(req.closeCreatedTab, false);
        await req.tabs.create({ url: "https://www.xiaohongshu.com/search_result?keyword=POD", active: false });
        return { ok: true, collectedAt: "2026-12-20T00:00:00.000Z", summary: {} };
      },
    });
    assert.deepEqual(keptRemoved, []);
  }

  // Verify in-page CAPTCHA/login on rejected navigation landing page halts with product risk code
  tab = null;
  await assert.rejects(
    runXhsRemoteTask({
      keywords: [keyword],
      marketingGoal: "寻找跨境收款买家",
      useModel: false,
      maxNotes: 1,
      maxScrollRounds: 0,
    }, {
      flowReleaseStatus: status,
      storage: new Map(),
      permissions: { contains: async () => true },
      tabs: {
        async create(options) {
          tab = {
            ...options,
            id: 102,
            active: false,
            status: "complete",
            url: `https://www.xiaohongshu.com/search_result/?keyword=${encodeURIComponent(keyword)}&sort=unexpected`,
          };
          return tab;
        },
        async get(id) { return tab?.id === id ? tab : null; },
        async update(id, options) { return { ...tab, ...options, id }; },
        async remove() {},
      },
      scripting: {
        async executeScript({ func }) {
          if (func.name === "inspectXhsPageStatus") {
            return [{ result: {
              ok: false,
              url: tab.url,
              urlMatches: true,
              loggedIn: false,
              riskSignal: { kind: "captcha", code: "XHS_CAPTCHA", reason: "出现验证码、滑块或安全限制拦截" },
              hotTopics: [],
              warnings: ["出现验证码、滑块或安全限制拦截"],
            } }];
          }
          return [{ result: { ok: true, url: tab.url, urlMatches: true, loggedIn: false, riskSignal: null, notes: [] } }];
        },
      },
    }),
    error => error.code === "XHS_CAPTCHA" && error.message.includes("人工验证"),
  );
});

test("Bot settings persist intent/exclusion words, timeRange and maxLeadAgeDays while staying v1-compatible", async () => {
  const storage = new Map();
  // A stored object written before these fields existed still loads with safe defaults.
  await saveXhsBotSettings(status, optedIn, storage);
  const legacy = await loadXhsBotSettings(status, storage);
  assert.equal(legacy.configured, true);
  assert.deepEqual(legacy.intentKeywords, []);
  assert.deepEqual(legacy.excludeKeywords, []);
  assert.equal(legacy.timeRange, "half_year");
  assert.equal(legacy.maxLeadAgeDays, 0);
  assert.equal(legacy.autoUploadCrm, true);
  assert.equal(legacy.marketingGoal, marketingGoal);

  const saved = await saveXhsBotSettings(status, {
    ...optedIn,
    intentKeywords: "求推荐，怎么买\n求推荐",
    excludeKeywords: ["代运营", "  刷单 ", 42, "代运营", "x".repeat(80)],
    timeRange: "一周内",
    maxLeadAgeDays: "45.9",
  }, storage);
  assert.deepEqual(saved.intentKeywords, ["求推荐", "怎么买"]);
  assert.deepEqual(saved.excludeKeywords, ["代运营", "刷单", "x".repeat(40)]);
  assert.equal(saved.timeRange, "week");
  assert.equal(saved.maxLeadAgeDays, 45);
  assert.equal(saved.autoUploadTier, "high");
  assert.deepEqual(saved.keywords, [keyword]);

  const clamped = await saveXhsBotSettings(status, {
    ...optedIn,
    excludeKeywords: Array.from({ length: 70 }, (_, index) => `排除${index}`),
    timeRange: "not-a-range",
    maxLeadAgeDays: 99999,
  }, storage);
  assert.equal(clamped.excludeKeywords.length, 50);
  assert.equal(clamped.timeRange, "half_year");
  assert.equal(clamped.maxLeadAgeDays, 3650);
  const explicitAll = await saveXhsBotSettings(status, { ...optedIn, timeRange: "不限" }, storage);
  assert.equal(explicitAll.timeRange, "all");
  const negative = await saveXhsBotSettings(status, { ...optedIn, maxLeadAgeDays: -3, timeRange: "half_year" }, storage);
  assert.equal(negative.maxLeadAgeDays, 0);
  assert.equal(negative.timeRange, "half_year");
  // Other accounts never see these filters.
  const other = await loadXhsBotSettings({ ...status, deviceId: "other" }, storage);
  assert.deepEqual(other.excludeKeywords, []);
  assert.equal(other.timeRange, "half_year");
});

test("Bot remote tasks inherit saved freshness/exclusion filters, honor explicit overrides and leak no raw words", async t => {
  installBotHarness(t);
  const storage = new Map();
  await saveXhsBotSettings(status, {
    marketingGoal: "寻找跨境收款买家",
    keywords: ["默认词"],
    useModel: true,
    autoUploadCrm: false,
    intentKeywords: ["保存意向词"],
    excludeKeywords: ["保存排除词", "代运营"],
    timeRange: "week",
    maxLeadAgeDays: 30,
  }, storage);

  const inherited = await resolveXhsBotJob({ keywords: ["POD"] }, { flowReleaseStatus: status, storage });
  assert.deepEqual(inherited.filters, {
    timeRange: "week",
    maxLeadAgeDays: 30,
    excludeKeywords: ["保存排除词", "代运营"],
    savedIntentKeywords: ["保存意向词"],
  });

  async function run(params) {
    const seen = [];
    const receipt = await runXhsRemoteTask(params, {
      flowReleaseStatus: status,
      storage,
      permissions: { contains: async () => true },
      tabs: { async create() { return null; }, async get() { return null; }, async update() {}, async remove() {} },
      async discoverLeads(req) {
        seen.push(req);
        return {
          ok: true, collectedAt: "2026-12-21T00:00:00.000Z", keywords: req.keywords,
          scannedNotes: 4, qualifiedNotes: 2, notes: [], leads: [], warnings: [],
          summary: { totalLeads: 0, excludedByKeywords: 3, excludedExpired: "2" },
        };
      },
    });
    return { receipt, req: seen[0] };
  }

  const omitted = await run({ keywords: ["POD"], useModel: false });
  assert.equal(omitted.req.timeRange, "week");
  assert.equal(omitted.req.criteria.maxLeadAgeDays, 30);
  assert.deepEqual(omitted.req.criteria.excludeKeywords, ["保存排除词", "代运营"]);
  assert.deepEqual(omitted.req.criteria.intentKeywords, ["保存意向词"]);
  assert.equal(omitted.receipt.excludedByKeywords, 3);
  assert.equal(omitted.receipt.excludedExpired, 2);
  assert.equal(omitted.receipt.appliedParams.timeRange, "week");
  assert.equal(omitted.receipt.appliedParams.maxLeadAgeDays, 30);
  assert.equal(omitted.receipt.appliedParams.excludeKeywordsCount, 2);
  assertNoSentinelsInReceipt(omitted.receipt, ["保存排除词", "代运营", "保存意向词", "POD"]);

  // Explicit values override for this run only, including [] and 0; aliases also work via params.criteria.
  const explicit = await run({
    keywords: ["POD"], useModel: false,
    time_range: "一天内",
    criteria: { max_lead_age_days: 0, negative_keywords: [], intent_keywords: "本次意向" },
  });
  assert.equal(explicit.req.timeRange, "day");
  assert.equal(explicit.req.criteria.maxLeadAgeDays, 0);
  assert.deepEqual(explicit.req.criteria.excludeKeywords, []);
  assert.deepEqual(explicit.req.criteria.intentKeywords, ["本次意向"]);
  assert.equal(explicit.receipt.appliedParams.timeRange, "day");
  assert.equal(explicit.receipt.appliedParams.maxLeadAgeDays, 0);
  assert.equal(explicit.receipt.appliedParams.excludeKeywordsCount, 0);

  for (const [key, ageKey] of [
    ["excludeKeywords", "maxLeadAgeDays"], ["exclude_keywords", "leadAgeDays"],
    ["filterKeywords", "lead_age_days"], ["filter_keywords", "max_lead_age_days"],
    ["negativeKeywords", "maxLeadAgeDays"], ["negative_keywords", "leadAgeDays"],
  ]) {
    const aliased = await run({ keywords: ["POD"], useModel: false, [key]: "本次排除A，本次排除B", [ageKey]: 9999, timeRange: "半年内" });
    assert.deepEqual(aliased.req.criteria.excludeKeywords, ["本次排除A", "本次排除B"], key);
    assert.equal(aliased.req.criteria.maxLeadAgeDays, 3650, ageKey);
    assert.equal(aliased.req.timeRange, "half_year");
    assert.equal(aliased.receipt.appliedParams.excludeKeywordsCount, 2);
    assertNoSentinelsInReceipt(aliased.receipt.appliedParams, ["本次排除A", "本次排除B"]);
  }

  // With no saved intent words the runtime defaults stay in charge (criteria.intentKeywords omitted).
  await saveXhsBotSettings(status, { marketingGoal: "寻找跨境收款买家", keywords: ["默认词"], useModel: true }, storage);
  const defaults = await run({ keywords: ["POD"], useModel: false });
  assert.equal(Object.hasOwn(defaults.req.criteria, "intentKeywords"), false);
  assert.equal(defaults.req.timeRange, "half_year");
  assert.equal(defaults.req.criteria.maxLeadAgeDays, 0);
  const allRange = await run({ keywords: ["POD"], useModel: false, timeRange: "all" });
  assert.equal(allRange.req.timeRange, "all");
  assert.equal(allRange.receipt.appliedParams.timeRange, "all");
  assert.deepEqual(defaults.req.criteria.excludeKeywords, []);
  assert.equal(defaults.receipt.excludedByKeywords, 3);
});

test("changing saved filters does not loosen the CRM upload safety check", async t => {
  installBotHarness(t);
  const storage = new Map();
  await saveXhsBotSettings(status, { ...optedIn, excludeKeywords: ["代运营"], timeRange: "week" }, storage);
  const plan = await resolveXhsBotJob({}, opts(storage));
  assert.equal(plan.autoUploadCrm, true);
  assert.deepEqual(plan.filters.excludeKeywords, ["代运营"]);
  // Revoking consent still blocks the run's CRM write even though filters are unchanged.
  await saveXhsBotSettings(status, { ...optedIn, autoUploadCrm: false, excludeKeywords: ["代运营"] }, storage);
  const blocked = await resolveXhsBotJob({ autoUploadCrm: true }, opts(storage));
  assert.equal(blocked.autoUploadCrm, false);
  assert.equal(blocked.crmBlocked, true);
});

test("unconfigured device runs out of the box with keywords only: derives goal, AI-grades, and auto-uploads high/medium leads to same-account CRM", async t => {
  installBotHarness(t);
  const storage = new Map();
  const keywords = ["跨境电商", "POD", "AI自动化"];
  const expectedGoal = deriveDefaultMarketingGoal(keywords);
  assert.equal(
    expectedGoal,
    "围绕「跨境电商、POD、AI自动化」寻找有真实需求、咨询或采购意向的潜在客户，排除同行推广、代运营与广告号",
  );
  assert.equal(deriveDefaultMarketingGoal([]), "");

  const plan = await resolveXhsBotJob({ keywords }, opts(storage));
  assert.equal(plan.useModel, true);
  assert.equal(plan.marketingGoal, expectedGoal);
  assert.equal(plan.autoUploadCrm, true);
  assert.equal(plan.autoUploadTier, "high_medium");
  assert.equal(plan.crmBlocked, false);
  assert.equal(plan.keywordSource, "request");

  const note = {
    noteId: "note_oob_1",
    title: "跨境电商 POD 用 AI自动化怎么选品",
    likes: 300,
    comments: 3,
    commentsKnown: true,
    url: "https://www.xiaohongshu.com/explore/note_oob_1",
    authorId: "author_oob_1",
    authorName: "广告号",
  };
  const uploads = [];
  const modelPrompts = [];
  let tab;
  const result = await runXhsRemoteTask({
    keywords,
    maxNotes: 1,
    minComments: 0,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 301, status: "complete" }; return tab; },
      async get() { return tab; },
      async update(id, options) { tab = { ...tab, ...options, id, status: "complete" }; return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true, url: tab.url, urlMatches: true, searchSubmitted: true } }];
        return [{
          result: {
            note,
            modalOpen: arg.action !== "close-note",
            comments: [
              { userId: "buyer_high", nickname: "高意向买家", text: "请问POD怎么接AI自动化，求报价" },
              { userId: "buyer_med", nickname: "中意向买家", text: "最近也在研究跨境POD工具" },
              { userId: "spam_ad", nickname: "代运营广告", text: "专业代运营私聊" },
            ],
          },
        }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        uploads.push(body);
        return Response.json({
          ok: true,
          data: {
            created: body.leads.length,
            updated: 0,
            items: body.leads.map((l, idx) => ({ index: idx, action: "created", userId: l.userId, leadId: `crm_${idx}` })),
          },
        });
      }
      const { content, data } = parseUntrustedData(body);
      modelPrompts.push(content);
      const json = data.cards
        ? { decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }
        : {
          leads: data.leads.map(l => {
            if (l.leadKey === "buyer_high") return { leadKey: l.leadKey, qualified: true, tier: "high", fitScore: 92, matchReason: "明确询价" };
            if (l.leadKey === "buyer_med") return { leadKey: l.leadKey, qualified: true, tier: "medium", fitScore: 75, matchReason: "潜在需求" };
            return { leadKey: l.leadKey, qualified: false, tier: "irrelevant", fitScore: 10, matchReason: "广告推广" };
          }),
        };
      return Response.json({ choices: [{ message: { content: JSON.stringify(json) } }] });
    },
  });

  assert.equal(result.aiStatus, "ok", JSON.stringify(result));
  assert.equal(result.hasMarketingGoal, true);
  assert.equal(result.autoUploadCrm, true);
  assert.equal(result.appliedParams.useModel, true);
  assert.equal(result.appliedParams.autoUploadTier, "high_medium");
  assert.equal(result.crmUpload?.ok, true, JSON.stringify(result.crmUpload));
  assert.equal(result.crmUpload?.created, 2);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].marketingGoal, expectedGoal);
  assert.deepEqual(uploads[0].leads.map(l => l.userId), ["buyer_high", "buyer_med"]);
  assert.ok(modelPrompts.length >= 2 && modelPrompts.every(p => p.includes(expectedGoal)));
});

test("Bot custom marketingGoal auto-uploads AI-qualified leads to same-account CRM without settings_changed abort", async t => {
  installBotHarness(t);
  const storage = new Map();
  // Even when a different local marketingGoal is saved, a custom Bot marketingGoal still auto-uploads.
  await saveXhsBotSettings(status, {
    marketingGoal: "旧的本地保存目标",
    keywords: ["旧词"],
    useModel: true,
    autoUploadCrm: true,
    autoUploadTier: "high_medium",
  }, storage);

  const customGoal = "寻找需要独立站建站与投放服务的DTC品牌主";
  const note = {
    noteId: "note_custom_1",
    title: "独立站DTC建站避坑",
    likes: 200,
    comments: 2,
    commentsKnown: true,
    url: "https://www.xiaohongshu.com/explore/note_custom_1",
    authorId: "author_c1",
    authorName: "作者",
  };
  const uploads = [];
  let tab;
  const result = await runXhsRemoteTask({
    keywords: ["独立站建站"],
    marketingGoal: customGoal,
    maxNotes: 1,
    minComments: 0,
    maxScrollRounds: 0,
  }, {
    ...opts(storage),
    tabs: {
      async create(options) { tab = { ...options, id: 302, status: "complete" }; return tab; },
      async get() { return tab; },
      async remove() {},
    },
    scripting: {
      async executeScript({ args: [arg] }) {
        if (arg.action === "click-note") return [{ result: { clicked: true } }];
        if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
        return [{
          result: {
            note,
            modalOpen: arg.action !== "close-note",
            comments: [{ userId: "dtc_buyer", nickname: "品牌主A", text: "需要建站团队报价" }],
          },
        }];
      },
    },
    async fetchImpl(url, init) {
      const ledgerResponse = mockLedgerResponse(url);
      if (ledgerResponse) return ledgerResponse;
      const body = JSON.parse(init.body);
      if (url.endsWith("/api/crm/leads/import")) {
        uploads.push(body);
        return Response.json({ ok: true, data: { created: 1, updated: 0, items: [{ index: 0, action: "created", leadId: "crm_c1" }] } });
      }
      const { data } = parseUntrustedData(body);
      const json = data.cards
        ? { decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }
        : {
          leads: data.leads.map(l => ({
            leadKey: l.leadKey,
            qualified: l.leadKey === "dtc_buyer",
            tier: l.leadKey === "dtc_buyer" ? "high" : "irrelevant",
            fitScore: 90,
            matchReason: "建站询价",
          })),
        };
      return Response.json({ choices: [{ message: { content: JSON.stringify(json) } }] });
    },
  });
  assert.equal(result.autoUploadCrm, true);
  assert.equal(result.crmUpload?.ok, true, JSON.stringify(result.crmUpload));
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].marketingGoal, customGoal);
  assert.deepEqual(uploads[0].leads.map(l => l.userId), ["dtc_buyer"]);
});

test("Bot automatically inherits panel-saved marketingGoal when per-device bot-settings has none", async () => {
  const storage = new Map([[XHS_MARKETING_GOAL_KEY, "  寻找需要海外社媒投放的跨境卖家  "]]);
  const plan = await resolveXhsBotJob({ keywords: ["TikTok投流"] }, opts(storage));
  assert.equal(plan.marketingGoal, "寻找需要海外社媒投放的跨境卖家");
  assert.equal(plan.useModel, true);
  assert.equal(plan.autoUploadCrm, true);
  assert.equal(plan.autoUploadTier, "high_medium");

  // Once per-device bot-settings saves a non-empty marketingGoal, it takes precedence over panelGoal.
  await saveXhsBotSettings(status, { marketingGoal: "Bot专属获客目标", keywords: ["海外仓"] }, storage);
  const overridden = await resolveXhsBotJob({}, opts(storage));
  assert.equal(overridden.marketingGoal, "Bot专属获客目标");
  assert.deepEqual(overridden.keywords, ["海外仓"]);
});

test("Bot falls back to panel-saved keywords when Bot omits keywords and settings were never saved", async () => {
  const storage = new Map();
  assert.deepEqual(await saveXhsKeywords("  跨境电商，POD  ", storage), ["跨境电商", "POD"]);
  assert.deepEqual(await loadXhsKeywords(storage), ["跨境电商", "POD"]);
  assert.deepEqual(storage.get(XHS_KEYWORDS_KEY), ["跨境电商", "POD"]);

  const plan = await resolveXhsBotJob({ marketingGoal: "寻找跨境收款买家" }, opts(storage));
  assert.deepEqual(plan.keywords, ["跨境电商", "POD"]);
  assert.equal(plan.keywordSource, "saved");

  const withGoalOnly = await resolveXhsBotJob({}, {
    ...opts(new Map([[XHS_MARKETING_GOAL_KEY, "寻找需要海外仓的卖家"], [XHS_KEYWORDS_KEY, ["海外仓怎么选"]]])),
  });
  assert.deepEqual(withGoalOnly.keywords, ["海外仓怎么选"]);
  assert.equal(withGoalOnly.keywordSource, "saved");
});

test("differentGoal does not reuse saved Bot keywords or panel-saved keywords", async () => {
  const storage = new Map([[XHS_KEYWORDS_KEY, ["面板词"]]]);
  await saveXhsBotSettings(status, { marketingGoal: "寻找海外仓买家", keywords: ["海外仓"] }, storage);
  await assert.rejects(resolveXhsBotJob({ marketingGoal: "新产品" }, {
    ...opts(storage), fetchImpl: async () => Response.json({ choices: [] }),
  }), { code: "xhs_target_required" });

  const suggested = [];
  const plan = await resolveXhsBotJob({ marketingGoal: "新产品" }, {
    ...opts(storage),
    fetchImpl: async (_url, init) => {
      suggested.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ keywords: [{ keyword: "新搜索词" }] }) } }] });
    },
  });
  assert.deepEqual(plan.keywords, ["新搜索词"]);
  assert.equal(plan.keywordSource, "suggested");
  assert.equal(suggested.length, 1);
});

test("minLikes/minComments aliases, numeric strings, and zero are applied to criteria and appliedParams", async () => {
  const cases = [
    { params: { minLikes: 5, minComments: 1 }, minLikes: 5, minComments: 1 },
    { params: { minLikes: 0, minComments: 0 }, minLikes: 0, minComments: 0 },
    { params: { minLikes: "5", minComments: "1" }, minLikes: 5, minComments: 1 },
    { params: { min_likes: 5, min_comments: 1 }, minLikes: 5, minComments: 1 },
    { params: { minLike: 5, minComment: 1 }, minLikes: 5, minComments: 1 },
    { params: { min_like: "5", min_comment: "1" }, minLikes: 5, minComments: 1 },
    { params: { criteria: { minLike: 5, min_comment: 0 } }, minLikes: 5, minComments: 0 },
  ];
  for (const item of cases) {
    const seen = [];
    const receipt = await runXhsRemoteTask({
      keywords: ["POD"], useModel: false, maxNotes: 1, maxScrollRounds: 0, ...item.params,
    }, {
      flowReleaseStatus: status,
      storage: new Map(),
      permissions: { contains: async () => true },
      tabs: {
        async create(options) { return { ...options, id: 41, status: "complete", url: options.url }; },
        async get(id) { return { id, status: "complete", url: "https://www.xiaohongshu.com/explore" }; },
        async update(id, options) { return { id, ...options }; },
        async remove() {},
      },
      async discoverLeads(req) {
        seen.push(req);
        return { ok: true, collectedAt: "2026-12-22T00:00:00.000Z", summary: {} };
      },
    });
    assert.equal(seen.length, 1, JSON.stringify(item.params));
    assert.equal(seen[0].criteria.minLikes, item.minLikes, JSON.stringify(item.params));
    assert.equal(seen[0].criteria.minComments, item.minComments, JSON.stringify(item.params));
    assert.equal(receipt.appliedParams.minLikes, item.minLikes, JSON.stringify(item.params));
    assert.equal(receipt.appliedParams.minComments, item.minComments, JSON.stringify(item.params));
  }
});

test("explicit local opt-out, request opt-out, mid-run opt-out, mid-run tier narrowing, and identity mismatch block CRM upload", async t => {
  installBotHarness(t);
  const note = {
    noteId: "note_guard_1",
    title: "海外仓选型",
    likes: 300,
    comments: 1,
    commentsKnown: true,
    url: "https://www.xiaohongshu.com/explore/note_guard_1",
    authorId: "author_g1",
    authorName: "作者",
  };
  async function runGuardCase({ storage, params, confirmCrmWrite, onBeforeUpload }) {
    const uploads = [];
    let tab;
    const result = await runXhsRemoteTask({
      keywords: ["海外仓"],
      maxNotes: 1,
      minComments: 0,
      maxScrollRounds: 0,
      ...params,
    }, {
      flowReleaseStatus: status,
      storage,
      confirmCrmWrite: confirmCrmWrite ?? (async () => true),
      tabs: {
        async create(options) { tab = { ...options, id: 310, status: "complete" }; return tab; },
        async get() { return tab; },
        async remove() {},
      },
      scripting: {
        async executeScript({ args: [arg] }) {
          if (arg.action === "click-note") return [{ result: { clicked: true } }];
          if (!arg.expectedNoteId) return [{ result: { notes: [note], loggedIn: true } }];
          return [{
            result: {
              note,
              modalOpen: arg.action !== "close-note",
              comments: [{ userId: "buyer_m", nickname: "中意向卖家", text: "想了解海外仓" }],
            },
          }];
        },
      },
      async fetchImpl(url, init) {
        const ledgerResponse = mockLedgerResponse(url);
        if (ledgerResponse) return ledgerResponse;
        if (url.endsWith("/api/crm/leads/import")) {
          uploads.push(JSON.parse(init.body));
          return Response.json({ ok: true, data: { created: 1, updated: 0, items: [{ index: 0, action: "created", leadId: "crm_g" }] } });
        }
        const body = JSON.parse(init.body);
        const { data } = parseUntrustedData(body);
        if (data.cards) {
          return Response.json({ choices: [{ message: { content: JSON.stringify({ decisions: [{ noteId: note.noteId, shouldOpen: true, relevanceScore: 95 }] }) } }] });
        }
        if (onBeforeUpload) await onBeforeUpload();
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                leads: data.leads.map(l => ({
                  leadKey: l.leadKey,
                  qualified: l.leadKey === "buyer_m",
                  tier: l.leadKey === "buyer_m" ? "medium" : "irrelevant",
                  fitScore: 78,
                  matchReason: "有潜在需求",
                })),
              }),
            },
          }],
        });
      },
    });
    return { result, uploads };
  }

  // 1. Explicit local opt-out blocks Bot CRM upload with local_approval_required when Bot requests autoUploadCrm: true.
  const optOutStorage = new Map();
  await saveXhsBotSettings(status, { autoUploadCrm: false }, optOutStorage);
  const localBlocked = await runGuardCase({ storage: optOutStorage, params: { autoUploadCrm: true } });
  assert.equal(localBlocked.result.autoUploadCrm, false);
  assert.deepEqual(localBlocked.result.crmUpload, { ok: false, code: "local_approval_required" });
  assert.equal(localBlocked.uploads.length, 0);

  // 2. Explicit request autoUploadCrm: false disables upload cleanly with crmUpload: null.
  const reqOptOut = await runGuardCase({ storage: new Map(), params: { autoUploadCrm: false } });
  assert.equal(reqOptOut.result.autoUploadCrm, false);
  assert.equal(reqOptOut.result.crmUpload, null);
  assert.equal(reqOptOut.uploads.length, 0);

  // 3. Explicit request useModel: false disables AI grading & CRM upload.
  const noModel = await runGuardCase({ storage: new Map(), params: { useModel: false } });
  assert.equal(noModel.result.appliedParams.useModel, false);
  assert.equal(noModel.result.autoUploadCrm, false);
  assert.equal(noModel.uploads.length, 0);

  // 4. Mid-run local opt-out aborts upload with settings_changed.
  const midOptOutStorage = new Map();
  const midOptOut = await runGuardCase({
    storage: midOptOutStorage,
    params: {},
    onBeforeUpload: () => saveXhsBotSettings(status, { autoUploadCrm: false }, midOptOutStorage),
  });
  assert.equal(midOptOut.result.crmUpload?.ok, false);
  assert.equal(midOptOut.result.crmUpload?.code, "settings_changed");
  assert.equal(midOptOut.uploads.length, 0);

  // 5. Mid-run narrowing from default high_medium to high aborts upload with settings_changed.
  const midNarrowStorage = new Map();
  const midNarrow = await runGuardCase({
    storage: midNarrowStorage,
    params: {},
    onBeforeUpload: () => saveXhsBotSettings(status, { autoUploadCrm: true, autoUploadTier: "high" }, midNarrowStorage),
  });
  assert.equal(midNarrow.result.crmUpload?.ok, false);
  assert.equal(midNarrow.result.crmUpload?.code, "settings_changed");
  assert.equal(midNarrow.uploads.length, 0);

  // 6. Identity mismatch at upload time aborts with identity_mismatch.
  const idMismatch = await runGuardCase({
    storage: new Map(),
    params: {},
    confirmCrmWrite: async () => false,
  });
  assert.equal(idMismatch.result.crmUpload?.ok, false);
  assert.equal(idMismatch.result.crmUpload?.code, "identity_mismatch");
  assert.equal(idMismatch.uploads.length, 0);
});
