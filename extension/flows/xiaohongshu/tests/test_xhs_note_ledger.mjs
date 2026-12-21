import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { gatewayOriginPattern } from "../../../lib/flow-release/contract.js";
import {
  NOTE_LEDGER_CRM_DISABLED_COOLDOWN_MS,
  NOTE_LEDGER_DEFAULT_TTL_MS,
  NOTE_LEDGER_FAILED_TTL_MS,
  NOTE_LEDGER_HYDRATE_COOLDOWN_MS,
  NOTE_LEDGER_MAX_ENTRIES,
  NOTE_STATUS_STRENGTH,
  XHS_DEDUP_PREF_KEY,
  XHS_KEYWORD_STATE_KEY,
  XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY,
  XHS_NOTE_LEDGER_KEY,
  clearXhsNoteLedger,
  getXhsNoteLedgerStats,
  loadXhsDedupPref,
  loadXhsKeywordRotationState,
  loadXhsNoteLedger,
  normalizeExcludeNoteIds,
  normalizeNoteId,
  pickNextKeywordSort,
  pushXhsNotesToBackend,
  recordXhsNotesToLedger,
  resolveXhsDedupScope,
  rotateKeywordsForRun,
  saveXhsDedupPref,
  saveXhsKeywordRotationState,
  syncXhsNoteLedgerFromBackend,
} from "../note-ledger.js";

const NOW = Date.UTC(2026, 0, 15);
const BASE = "https://crm.example/ai-agent-node";
const XHS = "https://www.xiaohongshu.com";

function noteUrl(id, token = "SECRET") {
  return `${XHS}/explore/${id}?xsec_token=${token}&xsec_source=pc_search`;
}

function nid(index) {
  return `n${String(index).padStart(4, "0")}`;
}

function flow(identity, extra = {}) {
  return {
    baseUrl: extra.baseUrl ?? BASE,
    industryCode: extra.industryCode ?? "6",
    ...(identity ? { identity } : {}),
  };
}

function enterprise(tenantId = "42", userId = "7") {
  return flow({ tenantId, userId, identify: "1" });
}

function personal(tenantId = "42", userId = "7") {
  return flow({ tenantId, userId, identify: "0" });
}

function chromeArea(initial = {}) {
  const bag = { ...initial };
  return {
    bag,
    async get(key) {
      if (typeof key === "string") return { [key]: bag[key] };
      return { ...bag };
    },
    async set(items) {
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

function callbackArea() {
  const bag = {};
  return {
    bag,
    get(key, callback) {
      callback({ [key]: bag[key] });
    },
    set(items, callback) {
      Object.assign(bag, items);
      callback?.();
    },
    remove(key) {
      delete bag[key];
    },
    clear() {
      for (const key of Object.keys(bag)) delete bag[key];
    },
  };
}

function memoryArea() {
  const bag = {};
  return {
    bag,
    async get(key) {
      return bag[key] ?? null;
    },
    async set(key, value) {
      bag[key] = value;
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function pauseStorageOperation() {
  const started = deferred();
  const released = deferred();
  return {
    started: started.promise,
    release: released.resolve,
    async wait() {
      started.resolve();
      await released.promise;
    },
  };
}

function mockWebLocks(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const tails = new Map();
  const held = new Set();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request(name, callback) {
          const run = (tails.get(name) ?? Promise.resolve()).then(async () => {
            held.add(name);
            try {
              return await callback();
            } finally {
              held.delete(name);
            }
          });
          tails.set(name, run.catch(() => {}));
          return run;
        },
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else delete globalThis.navigator;
  });
  return held;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function recorder(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    let body = null;
    if (typeof init.body === "string" && init.body) body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    return handler(String(url), init, calls);
  };
  return { calls, fetchImpl };
}

function identityFor(flowStatus) {
  const identity = flowStatus?.identity || {};
  return {
    ok: true,
    data: {
      tenantId: identity.tenantId,
      userId: identity.userId,
      identify: identity.identify,
      edition: identity.edition,
    },
  };
}

function isIdentityUrl(url) {
  return String(url).endsWith("/api/identity");
}

function captureItem(id, { urlOnly = false } = {}) {
  return {
    ...(urlOnly ? {} : { sourceNoteId: id }),
    sourceNoteUrl: `${XHS}/explore/${id}?xsec_token=LEAK${id}`,
    title: `title-${id}`,
    capturedAt: new Date(NOW).toISOString(),
  };
}

describe("xhs note ledger", { concurrency: 1 }, () => {
  test("normalizes plain ids, note URLs, and rejects unsafe strings", () => {
    assert.equal(normalizeNoteId("  abcd1234  "), "abcd1234");
    assert.equal(normalizeNoteId("a".repeat(64)), "a".repeat(64));
    assert.equal(normalizeNoteId(noteUrl("AbC123xy", "TOP")), "AbC123xy");
    assert.equal(normalizeNoteId(`${XHS}/search_result/efgh5678?xsec_token=T&xsec_source=pc_search`), "efgh5678");
    assert.equal(normalizeNoteId(`${XHS}/discovery/item/ijkl9012?xsec_token=T`), "ijkl9012");
    assert.equal(normalizeNoteId("/explore/mnop3456?xsec_token=T"), "mnop3456");

    assert.equal(normalizeNoteId(""), "");
    assert.equal(normalizeNoteId("abc"), "");
    assert.equal(normalizeNoteId("a".repeat(65)), "");
    assert.equal(normalizeNoteId("ab cd1234"), "");
    assert.equal(normalizeNoteId("abcd.1234"), "");
    assert.equal(normalizeNoteId("abcd1234?xsec_token=SECRET"), "");
    assert.equal(normalizeNoteId("https://evil.example/explore/abcd1234"), "");
    assert.equal(normalizeNoteId("javascript:alert(1)"), "");
    assert.equal(normalizeNoteId("../abcd1234"), "");
    assert.equal(normalizeNoteId(null), "");
    assert.equal(normalizeNoteId({ noteId: "abcd1234" }), "");
  });

  test("normalizes exclude lists, dedupes, and caps", () => {
    const listed = normalizeExcludeNoteIds([
      "abcd1234",
      noteUrl("abcd1234", "SECRET"),
      "zzzz9999",
      "no",
      `${XHS}/explore/efgh5678?xsec_token=KEEP`,
      "abcd1234",
    ]);
    assert.deepEqual(listed, ["abcd1234", "zzzz9999", "efgh5678"]);

    const text = normalizeExcludeNoteIds("abcd1234,\n  efgh5678，ijkl9012\nbad id, zz");
    assert.deepEqual(text, ["abcd1234", "efgh5678", "ijkl9012"]);
    assert.deepEqual(normalizeExcludeNoteIds("abcd1234,efgh5678,ijkl9012", 2), ["abcd1234", "efgh5678"]);
    assert.deepEqual(normalizeExcludeNoteIds(null), []);
    assert.deepEqual(normalizeExcludeNoteIds("abcd1234", 0), []);
  });

  test("isolates enterprise, personal, and local scopes", () => {
    const ent = resolveXhsDedupScope({
      flowReleaseStatus: {
        baseUrl: "https://CRM.Example/ai-agent-node/",
        industryCode: "6",
        identity: { tenantId: "42", userId: "7", identify: "1", industryCode: "8" },
      },
      settings: { crmBaseUrl: "https://settings.example/node/" },
      baseUrl: "https://explicit.example",
    });
    assert.equal(ent.scopeKey, "ent:https://crm.example:42:7:0");
    assert.equal(ent.gatewayOrigin, "https://crm.example");
    assert.equal(ent.baseUrl, "https://crm.example/ai-agent-node");
    assert.equal(ent.industryCode, "8");
    assert.equal(ent.canSyncBackend, true);
    assert.equal(resolveXhsDedupScope({
      flowReleaseStatus: enterprise("99", "1"),
    }).scopeKey, "ent:https://crm.example:99:1:0");

    const user = resolveXhsDedupScope({ flowReleaseStatus: personal("42", "7") });
    assert.equal(user.scopeKey, "usr:https://crm.example:42:7:0:0");
    assert.equal(user.canSyncBackend, true);
    const otherUser = resolveXhsDedupScope({ flowReleaseStatus: personal("42", "8") });
    assert.notEqual(user.scopeKey, otherUser.scopeKey);

    const userOnly = resolveXhsDedupScope({
      flowReleaseStatus: flow({ userId: "7", identify: "0" }),
    });
    assert.equal(userOnly.scopeKey, "usr:https://crm.example:0:7:0:0");

    const local = resolveXhsDedupScope({
      flowReleaseStatus: { baseUrl: "https://crm.example/ai-agent-node/", industryCode: "6" },
    });
    assert.equal(local.scopeKey, "local:https://crm.example");
    assert.equal(local.canSyncBackend, false);
    assert.equal(resolveXhsDedupScope({}).scopeKey, "local:default");
    assert.equal(resolveXhsDedupScope({}).canSyncBackend, false);

    const cookie = resolveXhsDedupScope({ baseUrl: "https://crm.example", allowCookieSync: true });
    assert.equal(cookie.scopeKey, "local:https://crm.example");
    assert.equal(cookie.canSyncBackend, true);

    const fromSettings = resolveXhsDedupScope({
      settings: { crmBaseUrl: "https://settings.example/node/" },
      baseUrl: "https://explicit.example/root/",
    });
    assert.equal(fromSettings.baseUrl, "https://settings.example/node");
    assert.equal(fromSettings.canSyncBackend, false);

    const localhost = resolveXhsDedupScope({
      flowReleaseStatus: flow({ tenantId: "1", userId: "2", identify: "0" }, {
        baseUrl: "http://127.0.0.1:8811/root/?token=1#panel",
      }),
    });
    assert.equal(localhost.baseUrl, "http://127.0.0.1:8811/root");
    assert.equal(localhost.gatewayOrigin, "http://127.0.0.1:8811");
    assert.equal(localhost.canSyncBackend, true);
    assert.equal(localhost.scopeKey, "usr:http://127.0.0.1:8811:1:2:0:0");

    const otherOrigin = resolveXhsDedupScope({
      flowReleaseStatus: flow({ tenantId: "42", userId: "7", identify: "1" }, { baseUrl: "https://other.example" }),
    });
    assert.notEqual(otherOrigin.scopeKey, ent.scopeKey);
    assert.equal(NOTE_STATUS_STRENGTH.collected > NOTE_STATUS_STRENGTH.skipped, true);
    assert.equal(NOTE_STATUS_STRENGTH.skipped > NOTE_STATUS_STRENGTH.failed, true);
  });

  test("keeps enterprise users and editions in separate dedup buckets", async () => {
    const area = chromeArea({
      [XHS_NOTE_LEDGER_KEY]: {
        v: 1,
        buckets: {
          "ent:https://crm.example:9": { entries: { oldEnt01: { status: "collected", at: NOW } } },
          "usr:https://crm.example:9:1:0": { entries: { oldUsr01: { status: "collected", at: NOW } } },
        },
      },
    });
    const entA = flow({ ...enterprise("9", "1").identity, edition: "0-6" });
    const entB = flow({ ...entA.identity, userId: "2" });
    const entOtherEdition = flow({ ...entA.identity, edition: "0-7" });
    const entC = enterprise("8", "1");
    const person = flow({ ...personal("9", "1").identity, edition: "0-6" });
    const personOtherEdition = flow({ ...person.identity, edition: "0-7" });
    const scopes = [entA, entB, entOtherEdition, entC, person, personOtherEdition]
      .map(flowReleaseStatus => resolveXhsDedupScope({ flowReleaseStatus }));
    assert.equal(new Set(scopes.map(scope => scope.scopeKey)).size, scopes.length);
    assert.equal(scopes[0].scopeKey, "ent:https://crm.example:9:1:0-6");
    assert.equal(scopes[0].edition, "0-6");
    assert.equal(scopes[5].scopeKey, "usr:https://crm.example:9:1:0:0-7");
    assert.equal(scopes[5].edition, "0-7");
    await recordXhsNotesToLedger([{ noteId: "entNote1", status: "collected", at: NOW }], {
      storage: area, flowReleaseStatus: entA, now: NOW,
    });
    await recordXhsNotesToLedger([{ noteId: "usrNote1", status: "skipped", at: NOW }], {
      storage: area, flowReleaseStatus: person, now: NOW,
    });

    const enterpriseLoad = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: entA, now: NOW });
    assert.deepEqual([...enterpriseLoad.skipIds], ["entNote1"]);
    for (const flowReleaseStatus of [entB, entOtherEdition, entC, personOtherEdition]) {
      const isolated = await loadXhsNoteLedger({ storage: area, flowReleaseStatus, now: NOW });
      assert.equal(isolated.skipIds.size, 0);
    }
    const personalLoad = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: person, now: NOW });
    assert.deepEqual([...personalLoad.skipIds], ["usrNote1"]);
    assert.equal(personalLoad.entries.usrNote1.status, "skipped");

    const localA = await recordXhsNotesToLedger(["localNote"], {
      storage: area,
      flowReleaseStatus: { baseUrl: "https://a.example" },
      now: NOW,
    });
    assert.equal(localA.added, 1);
    const localB = await loadXhsNoteLedger({
      storage: area,
      flowReleaseStatus: { baseUrl: "https://b.example" },
      now: NOW,
    });
    assert.equal(localB.totalActive, 0);
    assert.equal(JSON.stringify(area.bag).includes("xsec_token"), false);
  });

  test("round-trips chrome, map, callback, and map-style storage", async () => {
    const mapLike = memoryArea();
    mapLike.delete = key => { delete mapLike.bag[key]; };
    const samples = [chromeArea(), new Map(), callbackArea(), mapLike, memoryArea()];
    for (const storage of samples) {
      const saved = await recordXhsNotesToLedger([noteUrl("stor1234", "SECRET")], {
        storage,
        flowReleaseStatus: personal(),
        now: NOW,
      });
      assert.equal(saved.added, 1);
      assert.equal(saved.entries.stor1234.status, "collected");
      const loaded = await loadXhsNoteLedger({ storage, flowReleaseStatus: personal(), now: NOW });
      assert.equal(loaded.skipIds.has("stor1234"), true);
      assert.equal(loaded.collectedCount, 1);
      const raw = JSON.stringify(storage instanceof Map ? Object.fromEntries(storage) : storage.bag);
      assert.equal(raw.includes("SECRET"), false);
      assert.equal(raw.includes("xsec_token"), false);
    }
  });

  test("awaits zero-arity Chromium storage for ledger notes and rotation cursors", { timeout: 2000 }, async t => {
    const held = mockWebLocks(t);
    const backing = chromeArea();
    let callbackCalls = 0;
    function binding(operation) {
      return Object.defineProperty(function (argument, callback) {
        const result = new Promise(resolve => setTimeout(resolve, 0)).then(() => operation(argument));
        if (typeof callback === "function") {
          callbackCalls += 1;
          void result.then(callback);
          return undefined;
        }
        return result;
      }, "length", { value: 0 });
    }
    const ledgerWrite = pauseStorageOperation();
    const rotationWrite = pauseStorageOperation();
    const ledgerKey = `${XHS_NOTE_LEDGER_KEY}:local:default`;
    const rotationKey = `${XHS_KEYWORD_STATE_KEY}:local:default`;
    backing.bag[XHS_NOTE_LEDGER_KEY] = {
      v: 1,
      buckets: { "local:default": { entries: { legacy01: { status: "collected", at: NOW } }, touchedAt: NOW } },
    };
    const storage = {
      local: {
        get: binding(key => typeof key === "string" && !Object.hasOwn(backing.bag, key) ? {} : backing.get(key)),
        set: binding(async items => {
          if (Object.hasOwn(items, ledgerKey) && !Object.hasOwn(backing.bag, ledgerKey)) await ledgerWrite.wait();
          if (Object.hasOwn(items, rotationKey) && !Object.hasOwn(backing.bag, rotationKey)) await rotationWrite.wait();
          await backing.set(items);
        }),
        remove: binding(backing.remove),
      },
    };
    const opts = { storage, now: NOW };
    const writing = recordXhsNotesToLedger(["chrome01"], opts);
    try {
      await ledgerWrite.started;
      assert.equal(held.has(XHS_NOTE_LEDGER_KEY), true);
      assert.equal(backing.bag[ledgerKey], undefined);
    } finally {
      ledgerWrite.release();
      await writing;
    }
    const view = await loadXhsNoteLedger(opts);
    assert.deepEqual([...view.skipIds].sort(), ["chrome01", "legacy01"]);
    assert.equal(backing.bag[XHS_NOTE_LEDGER_KEY], undefined);

    const first = rotateKeywordsForRun(["防晒", "面膜"]);
    const saving = saveXhsKeywordRotationState({
      keywords: { 防晒: { lastSort: "general", at: NOW } },
      setOffsets: { [first.setKey]: first.nextOffset },
    }, opts);
    try {
      await rotationWrite.started;
      assert.equal(held.has(XHS_KEYWORD_STATE_KEY), true);
      assert.equal(backing.bag[rotationKey], undefined);
    } finally {
      rotationWrite.release();
      await saving;
    }
    const cursor = await loadXhsKeywordRotationState(opts);
    assert.equal(cursor.setOffsets[first.setKey], 1);
    assert.equal(pickNextKeywordSort("防晒", { rotationState: cursor }), "latest");
    assert.deepEqual(rotateKeywordsForRun(["防晒", "面膜"], { rotationState: cursor }).keywords, ["面膜", "防晒"]);

    assert.deepEqual(await clearXhsNoteLedger(opts), { cleared: 2 });
    assert.equal(backing.bag[ledgerKey], undefined);
    assert.equal((await loadXhsNoteLedger(opts)).totalActive, 0);
    assert.equal(callbackCalls, 0);
  });

  test("expires collected and skipped after 30 days and failed after 1 day", async () => {
    const area = chromeArea();
    const opts = { storage: area, flowReleaseStatus: personal(), now: NOW };
    await recordXhsNotesToLedger([
      { noteId: "col1", status: "collected", at: NOW },
      { noteId: "skip", status: "skipped", at: NOW },
      { noteId: "fail", status: "failed", at: NOW },
    ], opts);

    const early = await loadXhsNoteLedger({ ...opts, now: NOW + NOTE_LEDGER_FAILED_TTL_MS - 1 });
    assert.equal(early.totalActive, 3);
    assert.equal(early.skipIds.has("col1"), true);
    assert.equal(early.skipIds.has("skip"), true);
    assert.equal(early.skipIds.has("fail"), false);
    assert.equal(early.failedCount, 1);

    const afterFail = await loadXhsNoteLedger({ ...opts, now: NOW + NOTE_LEDGER_FAILED_TTL_MS });
    assert.equal(afterFail.entries.fail, undefined);
    assert.equal(afterFail.entries.col1.status, "collected");
    assert.equal(afterFail.entries.skip.status, "skipped");
    assert.equal(JSON.stringify(area.bag).includes("\"fail\""), false);

    const afterDefault = await loadXhsNoteLedger({ ...opts, now: NOW + NOTE_LEDGER_DEFAULT_TTL_MS });
    assert.equal(afterDefault.totalActive, 0);
    assert.equal(afterDefault.skipIds.size, 0);
    const stats = await getXhsNoteLedgerStats({ ...opts, now: NOW + NOTE_LEDGER_DEFAULT_TTL_MS });
    assert.deepEqual(stats, { total: 0, collected: 0, skipped: 0, failed: 0, hydratedAt: 0 });
  });

  test("never lets a weaker status downgrade a stronger one", async () => {
    const area = chromeArea();
    const opts = { storage: area, flowReleaseStatus: personal() };
    await recordXhsNotesToLedger([{ noteId: "keep1234", status: "collected", at: 100 }], { ...opts, now: 100 });
    const weaker = await recordXhsNotesToLedger([{ noteId: "keep1234", status: "failed", at: 999 }], { ...opts, now: 999 });
    assert.equal(weaker.added, 0);
    assert.equal(weaker.updated, 0);
    assert.deepEqual(weaker.entries.keep1234, { status: "collected", at: 100 });

    const skipped = await recordXhsNotesToLedger([{ noteId: "keep1234", status: "skipped", at: 500 }], { ...opts, now: 500 });
    assert.equal(skipped.updated, 0);
    assert.equal(skipped.entries.keep1234.status, "collected");

    await recordXhsNotesToLedger([{ noteId: "grow1234", status: "failed", at: 100 }], { ...opts, now: 100 });
    const upgraded = await recordXhsNotesToLedger([{ noteId: "grow1234", status: "collected", at: 50 }], { ...opts, now: 200 });
    assert.equal(upgraded.updated, 1);
    assert.deepEqual(upgraded.entries.grow1234, { status: "collected", at: 100 });

    const newer = await recordXhsNotesToLedger([{ noteId: "grow1234", status: "collected", at: 150 }], { ...opts, now: 150 });
    assert.equal(newer.updated, 1);
    assert.equal(newer.entries.grow1234.at, 150);
    const older = await recordXhsNotesToLedger([{ noteId: "grow1234", status: "collected", at: 120 }], { ...opts, now: 160 });
    assert.equal(older.updated, 0);
    assert.equal(older.entries.grow1234.at, 150);

    const failedOnly = await loadXhsNoteLedger({ ...opts, now: 160 });
    await recordXhsNotesToLedger([{ noteId: "temp1234", status: "failed", at: 160 }], { ...opts, now: 160 });
    const view = await loadXhsNoteLedger({ ...opts, now: 160 });
    assert.equal(view.skipIds.has("temp1234"), false);
    assert.equal(view.skipIds.has("keep1234"), true);
    assert.equal(failedOnly.scopeKey, view.scopeKey);
  });

  test("evicts the oldest entries past 5000", async () => {
    const area = chromeArea();
    const records = [];
    for (let index = 0; index < NOTE_LEDGER_MAX_ENTRIES + 1; index += 1) {
      records.push({ noteId: nid(index), status: "collected", at: NOW + index });
    }
    const saved = await recordXhsNotesToLedger(records, {
      storage: area,
      flowReleaseStatus: personal(),
      now: NOW + NOTE_LEDGER_MAX_ENTRIES,
    });
    assert.equal(saved.totalActive, NOTE_LEDGER_MAX_ENTRIES);
    assert.equal(saved.entries[nid(0)], undefined);
    assert.equal(saved.entries[nid(1)].status, "collected");
    assert.equal(saved.entries[nid(NOTE_LEDGER_MAX_ENTRIES)].status, "collected");
    const stats = await getXhsNoteLedgerStats({
      storage: area,
      flowReleaseStatus: personal(),
      now: NOW + NOTE_LEDGER_MAX_ENTRIES,
    });
    assert.equal(stats.total, NOTE_LEDGER_MAX_ENTRIES);
    assert.equal(stats.collected, NOTE_LEDGER_MAX_ENTRIES);
  });

  test("bounds scope buckets and clears only the active scope", async () => {
    const area = chromeArea();
    for (let index = 1; index <= 17; index += 1) {
      await recordXhsNotesToLedger([{ noteId: nid(index), status: "collected", at: NOW }], {
        storage: area,
        flowReleaseStatus: personal("1", String(1000 + index)),
        now: NOW + index,
      });
    }
    const prefix = `${XHS_NOTE_LEDGER_KEY}:`;
    const keys = Object.keys(area.bag).filter(key => key.startsWith(prefix));
    assert.equal(keys.length, 16);
    const oldest = resolveXhsDedupScope({ flowReleaseStatus: personal("1", "1001") }).scopeKey;
    const newest = resolveXhsDedupScope({ flowReleaseStatus: personal("1", "1017") }).scopeKey;
    assert.equal(keys.includes(`${prefix}${oldest}`), false);
    assert.equal(keys.includes(`${prefix}${newest}`), true);

    const cleared = await clearXhsNoteLedger({
      storage: area,
      flowReleaseStatus: personal("1", "1017"),
      now: NOW + 20,
    });
    assert.equal(cleared.cleared, 1);
    const gone = await getXhsNoteLedgerStats({
      storage: area,
      flowReleaseStatus: personal("1", "1017"),
      now: NOW + 20,
    });
    assert.equal(gone.total, 0);
    const kept = await loadXhsNoteLedger({
      storage: area,
      flowReleaseStatus: personal("1", "1016"),
      now: NOW + 20,
    });
    assert.equal(kept.skipIds.has(nid(16)), true);
  });

  test("serializes eviction against a cross-context refresh of the oldest scope", { timeout: 2000 }, async t => {
    mockWebLocks(t);
    const backing = chromeArea();
    const prefix = `${XHS_NOTE_LEDGER_KEY}:`;
    for (let index = 1; index <= 16; index += 1) {
      backing.bag[`${prefix}scope-${index}`] = {
        v: 1, entries: { [nid(index)]: { status: "collected", at: NOW } }, touchedAt: NOW + index,
      };
    }

    const eviction = pauseStorageOperation();
    const firstContext = {
      ...backing,
      async remove(key) {
        if (key === `${prefix}scope-1`) await eviction.wait();
        return backing.remove(key);
      },
    };
    const secondContext = { ...backing };
    const inserting = recordXhsNotesToLedger(["newscope"], { storage: firstContext, scopeKey: "scope-17", now: NOW + 17 });
    let refreshing;
    try {
      await eviction.started;
      refreshing = recordXhsNotesToLedger(["fresh001"], { storage: secondContext, scopeKey: "scope-1", now: NOW + 18 });
      // Let the competing context reach the lock or complete its write before eviction resumes.
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      eviction.release();
      await Promise.all([inserting, refreshing]);
    }
    assert.equal(Object.keys(backing.bag).filter(key => key.startsWith(prefix)).length, 16);
    const refreshed = await loadXhsNoteLedger({ storage: secondContext, scopeKey: "scope-1", now: NOW + 19 });
    assert.equal(refreshed.skipIds.has("fresh001"), true);
    const inserted = await loadXhsNoteLedger({ storage: firstContext, scopeKey: "scope-17", now: NOW + 19 });
    assert.equal(inserted.skipIds.has("newscope"), true);
  });

  test("stores dedup preference, defaulting to enabled", async () => {
    const area = chromeArea();
    assert.deepEqual(await loadXhsDedupPref(area), { enabled: true });
    assert.deepEqual(await saveXhsDedupPref({ enabled: false }, area), { enabled: false });
    assert.deepEqual(await loadXhsDedupPref(area), { enabled: false });
    assert.equal(area.bag[XHS_DEDUP_PREF_KEY].enabled, false);
    assert.deepEqual(await saveXhsDedupPref({}, area), { enabled: true });
    assert.deepEqual(await loadXhsDedupPref(new Map()), { enabled: true });
  });

  test("rotates keyword sort and multi-keyword order", async () => {
    assert.equal(pickNextKeywordSort("防晒"), "general");
    const stateFor = lastSort => ({ keywords: { "防晒": { lastSort, at: 1 } } });
    assert.equal(pickNextKeywordSort("防晒", { rotationState: stateFor("general") }), "latest");
    assert.equal(pickNextKeywordSort("防晒", { rotationState: { keywords: { "防晒": "latest" } } }), "hot");
    assert.equal(pickNextKeywordSort("防晒", { rotationState: stateFor("hot") }), "general");
    assert.equal(pickNextKeywordSort("防晒", { requestedSort: "hot" }), "hot");
    assert.equal(pickNextKeywordSort("防晒", { requestedSort: "general", triedSorts: ["general"] }), "latest");
    assert.equal(pickNextKeywordSort("防晒", { requestedSort: "auto", triedSorts: ["general"] }), "latest");
    assert.equal(pickNextKeywordSort("防晒", { triedSorts: ["latest", "general"] }), "hot");
    assert.equal(pickNextKeywordSort("防晒", { requestedSort: "hot", triedSorts: ["general"] }), "hot");
    assert.equal(pickNextKeywordSort("防晒", { triedSorts: ["latest", "general", "hot"] }), "");
    assert.equal(pickNextKeywordSort("#防晒", { rotationState: stateFor("general") }), "latest");

    const first = rotateKeywordsForRun(["防晒", "面膜", "精华"]);
    assert.deepEqual(first.keywords, ["防晒", "面膜", "精华"]);
    assert.equal(first.nextOffset, 1);
    const permuted = rotateKeywordsForRun(["精华", "防晒", "面膜"]);
    assert.equal(permuted.setKey, first.setKey);
    const second = rotateKeywordsForRun(["防晒", "面膜", "精华"], {
      rotationState: { setOffsets: { [first.setKey]: first.nextOffset } },
    });
    assert.deepEqual(second.keywords, ["面膜", "精华", "防晒"]);
    assert.equal(second.nextOffset, 2);
    assert.deepEqual(rotateKeywordsForRun(["仅有"]), { keywords: ["仅有"], setKey: "", nextOffset: 0 });
    assert.deepEqual(rotateKeywordsForRun(), { keywords: [], setKey: "", nextOffset: 0 });

    const area = chromeArea();
    const opts = { storage: area, flowReleaseStatus: personal(), now: NOW };
    const keywords = {};
    for (let index = 0; index < 201; index += 1) {
      keywords[`kw${String(index).padStart(3, "0")}`] = { lastSort: "general", at: index };
    }
    const setOffsets = {};
    for (let index = 0; index < 51; index += 1) setOffsets[`set-${index}`] = index;
    setOffsets[first.setKey] = first.nextOffset;
    const saved = await saveXhsKeywordRotationState({ keywords, setOffsets }, opts);
    assert.equal(Object.keys(saved.keywords).length, 200);
    assert.equal(saved.keywords.kw000, undefined);
    assert.equal(saved.keywords.kw200.lastSort, "general");
    assert.equal(saved.setOffsets["set-0"], undefined);
    assert.equal(saved.setOffsets[first.setKey], 1);
    const loaded = await loadXhsKeywordRotationState(opts);
    assert.equal(loaded.setOffsets[first.setKey], 1);
    const rotated = rotateKeywordsForRun(["防晒", "面膜", "精华"], { rotationState: loaded });
    assert.deepEqual(rotated.keywords, ["面膜", "精华", "防晒"]);

    await saveXhsKeywordRotationState({ keywords: { 面膜: { lastSort: "hot", at: 9 } }, setOffsets: {} }, {
      storage: area,
      flowReleaseStatus: personal("42", "8"),
      now: NOW,
    });
    const mine = await loadXhsKeywordRotationState(opts);
    const theirs = await loadXhsKeywordRotationState({
      storage: area,
      flowReleaseStatus: personal("42", "8"),
      now: NOW,
    });
    assert.equal(mine.keywords["面膜"], undefined);
    assert.equal(theirs.keywords["面膜"].lastSort, "hot");
    const keywordScope = resolveXhsDedupScope({ flowReleaseStatus: personal() }).scopeKey;
    assert.equal(area.bag[`${XHS_KEYWORD_STATE_KEY}:${keywordScope}`].v, 1);
    assert.deepEqual(await loadXhsKeywordRotationState({ storage: area, now: NOW }), { keywords: {}, setOffsets: {} });
    assert.deepEqual(await saveXhsKeywordRotationState(null, opts), { keywords: {}, setOffsets: {} });
  });

  test("hydrates from tier 2 and pushes note ids without PII", async () => {
    const area = chromeArea();
    const patterns = [];
    const account = flow({ ...enterprise().identity, edition: "0-7" });
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
      if (url.endsWith("/api/crm/xhs/collected-notes/query")) {
        return jsonResponse({
          ok: true,
          data: {
            notes: [
              { noteId: "col1note", status: "collected", at: NOW },
              { noteId: "skipnote", status: "skipped", at: NOW },
              { noteId: "failnote", status: "failed", at: NOW },
              { url: noteUrl("url1note", "TOKENLEAK"), title: "secret title", xsec_token: "TOKENLEAK" },
            ],
            nextSince: "cursor-1",
          },
        });
      }
      if (url.endsWith("/api/crm/xhs/collected-notes/record")) {
        return jsonResponse({ ok: true, data: { synced: 1 } });
      }
      throw new Error(`unexpected ${url}`);
    });
    const common = {
      storage: area,
      fetchImpl,
      now: NOW,
      flowReleaseStatus: account,
      requestPermission: async (pattern) => {
        patterns.push(pattern);
        return true;
      },
    };
    const synced = await syncXhsNoteLedgerFromBackend(common);
    assert.equal(synced.ok, true);
    assert.equal(synced.source, "collected_notes");
    assert.equal(synced.added, 4);
    assert.equal(synced.code, "ok");
    const queries = () => calls.filter(call => call.url.includes("/collected-notes/query"));
    const identityCalls = () => calls.filter(call => isIdentityUrl(call.url));
    assert.equal(patterns[0], gatewayOriginPattern(BASE));
    assert.equal(identityCalls()[0].init.method, "GET");
    assert.equal(identityCalls()[0].init.credentials, "include");
    assert.equal(identityCalls()[0].init.cache, "no-store");
    assert.equal(identityCalls()[0].init.redirect, "error");
    assert.equal(identityCalls()[0].init.headers.Accept, "application/json");
    assert.equal(identityCalls()[0].init.headers["x-industry-code"], "6");
    assert.equal(queries()[0].init.method, "POST");
    assert.equal(queries()[0].init.credentials, "include");
    assert.equal(queries()[0].init.headers.Accept, "application/json");
    assert.equal(queries()[0].init.headers["Content-Type"], "application/json");
    assert.equal(queries()[0].init.headers["x-industry-code"], "6");
    assert.deepEqual(queries()[0].body, { limit: 1000 });
    const loaded = await loadXhsNoteLedger(common);
    assert.equal(loaded.skipIds.has("col1note"), true);
    assert.equal(loaded.skipIds.has("skipnote"), true);
    assert.equal(loaded.skipIds.has("failnote"), false);
    assert.equal(loaded.skipIds.has("url1note"), true);
    assert.equal(loaded.nextSince, "cursor-1");
    assert.equal(loaded.hydratedAt, NOW);
    assert.equal(JSON.stringify(area.bag).includes("TOKENLEAK"), false);
    assert.equal(JSON.stringify(area.bag).includes("secret title"), false);
    assert.equal(JSON.stringify(area.bag).includes("xsec_token"), false);

    const afterHydrate = calls.length;
    const cached = await syncXhsNoteLedgerFromBackend({ ...common, now: NOW + 1000 });
    assert.deepEqual(cached, { ok: true, source: "cached", added: 0, totalActive: 4, code: "cached" });
    assert.equal(calls.length, afterHydrate);

    const forced = await syncXhsNoteLedgerFromBackend({ ...common, now: NOW + 1000, force: true });
    assert.equal(forced.source, "collected_notes");
    assert.equal(forced.added, 0);
    assert.deepEqual(queries()[1].body, { limit: 1000, since: "cursor-1" });

    const pushed = await pushXhsNotesToBackend([
      { noteId: "col1note", status: "collected", at: NOW, url: noteUrl("col1note", "PUSHLEAK"), title: "hidden", xsec_token: "PUSHLEAK" },
      { noteId: "failnote", status: "failed", at: NOW - 10 },
    ], { ...common, now: NOW + 1000 });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.synced, 1);
    const payload = calls.at(-1).body;
    assert.deepEqual(payload.notes.map(item => Object.keys(item).sort()), [
      ["at", "noteId", "status"],
      ["at", "noteId", "status"],
    ]);
    assert.equal(JSON.stringify(payload).includes("PUSHLEAK"), false);
    assert.equal(JSON.stringify(payload).includes("hidden"), false);
    assert.equal(JSON.stringify(payload).includes("xsec_token"), false);
    const stats = await getXhsNoteLedgerStats(common);
    assert.equal(stats.collected, 2);
    assert.equal(stats.skipped, 1);
    assert.equal(stats.failed, 1);
    assert.equal(stats.hydratedAt, NOW + 1000);
  });

  test("falls back to live captures on tier 2 404 and remembers the gap", async () => {
    const area = chromeArea();
    const page = (count, offset, shape) => {
      const items = Array.from({ length: count }, (_, index) => captureItem(nid(offset + index), { urlOnly: index === 0 && shape === "top" }));
      items.push({ sourceNoteId: "x", title: "too-short" });
      items.push({ sourceNoteUrl: "https://evil.example/explore/abcd9999", title: "evil" });
      if (shape === "top") return { items };
      return { ok: true, data: { items } };
    };
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
      if (url.includes("/collected-notes/query")) return jsonResponse({ ok: false }, 404);
      if (url.includes("offset=0")) return jsonResponse(page(200, 0, "data"));
      if (url.includes("offset=200")) return jsonResponse(page(2, 200, "top"));
      throw new Error(`unexpected ${url}`);
    });
    const common = {
      storage: area,
      fetchImpl,
      now: NOW,
      flowReleaseStatus: enterprise(),
      maxPages: 3,
    };
    const synced = await syncXhsNoteLedgerFromBackend(common);
    assert.equal(synced.ok, true);
    assert.equal(synced.source, "crm_captures");
    const captureCalls = () => calls.filter(call => call.url.includes("/api/crm/captures"));
    assert.equal(synced.added, 202);
    assert.equal(calls.filter(call => call.url.includes("/collected-notes/query")).length, 1);
    assert.equal(captureCalls().length, 2);
    assert.equal(calls.find(call => call.url.includes("/collected-notes/query")).url, `${BASE}/api/crm/xhs/collected-notes/query`);
    assert.equal(captureCalls()[0].url, `${BASE}/api/crm/captures?platform=xiaohongshu&limit=200&offset=0&sort=capturedAt`);
    assert.equal(captureCalls()[0].init.method, "GET");
    assert.equal(captureCalls()[0].init.headers["Content-Type"], undefined);
    assert.equal(captureCalls()[0].init.headers["x-industry-code"], "6");
    assert.equal(captureCalls()[0].init.credentials, "include");
    assert.equal(captureCalls()[1].url.includes("offset=200"), true);
    assert.equal(calls.some(call => call.url.includes("offset=400")), false);
    const loaded = await loadXhsNoteLedger(common);
    assert.equal(loaded.skipIds.has(nid(0)), true);
    assert.equal(loaded.skipIds.has(nid(201)), true);
    assert.equal(loaded.tier2UnsupportedAt, NOW);
    assert.equal(JSON.stringify(area.bag).includes("LEAK"), false);
    assert.equal(JSON.stringify(area.bag).includes("evil"), false);

    const again = await syncXhsNoteLedgerFromBackend({
      ...common,
      now: NOW + NOTE_LEDGER_HYDRATE_COOLDOWN_MS,
      force: true,
    });
    assert.equal(again.source, "crm_captures");
    assert.equal(calls.filter(call => call.url.includes("collected-notes/query")).length, 1);
    assert.equal(again.added, 0);

    const pushed = await pushXhsNotesToBackend([{ noteId: nid(0), status: "collected", at: NOW }], {
      ...common,
      now: NOW + NOTE_LEDGER_HYDRATE_COOLDOWN_MS,
    });
    assert.deepEqual(pushed, { ok: false, synced: 0, code: "endpoint_not_available" });
    assert.equal(calls.filter(call => call.url.includes("collected-notes/record")).length, 0);
  });

  test("stops capture pagination at maxPages when every page is full", async () => {
    const area = chromeArea();
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(personal()));
      if (url.includes("/collected-notes/query")) return jsonResponse({ message: "missing" }, 404);
      const offset = Number(new URL(url).searchParams.get("offset"));
      const items = Array.from({ length: 200 }, (_, index) => ({ sourceNoteId: nid(offset + index) }));
      return jsonResponse({ items });
    });
    const synced = await syncXhsNoteLedgerFromBackend({
      storage: area,
      fetchImpl,
      now: NOW,
      flowReleaseStatus: personal(),
      maxPages: 2,
    });
    assert.equal(synced.ok, true);
    assert.equal(synced.added, 400);
    assert.equal(calls.filter(call => call.url.includes("/captures")).length, 2);
  });

  test("caches a tier 2 miss even when captures fail", async () => {
    const area = chromeArea();
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(personal()));
      return jsonResponse({ ok: false }, 404);
    });
    const common = { storage: area, fetchImpl, now: NOW, flowReleaseStatus: personal(), force: true };
    const first = await syncXhsNoteLedgerFromBackend(common);
    assert.equal(first.ok, false);
    assert.equal(first.code, "not_found");
    assert.equal(first.source, "crm_captures");
    const second = await syncXhsNoteLedgerFromBackend({ ...common, now: NOW + 60_000 });
    assert.equal(second.code, "not_found");
    assert.equal(calls.filter(call => call.url.includes("collected-notes/query")).length, 1);
    assert.equal(calls.filter(call => call.url.includes("/captures")).length, 2);
  });

  test("does not throw on 401, 503, timeout, abort, or network errors", async () => {
    const area = chromeArea();
    const base = { storage: area, now: NOW, flowReleaseStatus: enterprise() };

    const denied = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
      return jsonResponse({ ok: false }, 401);
    });
    const unauthorized = await syncXhsNoteLedgerFromBackend({ ...base, fetchImpl: denied.fetchImpl });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.code, "unauthorized");
    assert.equal(unauthorized.source, "collected_notes");
    assert.equal(denied.calls.filter(call => call.url.includes("/collected-notes/query")).length, 1);

    const unavailableFetch = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
      return jsonResponse({ ok: false }, 503);
    });
    const unavailable = await syncXhsNoteLedgerFromBackend({ ...base, fetchImpl: unavailableFetch.fetchImpl });
    assert.equal(unavailable.code, "unavailable");
    assert.equal(unavailableFetch.calls.filter(call => call.url.includes("/collected-notes/query")).length, 1);

    const hanging = recorder((_url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse({ ok: true, data: { notes: [] } })), 10_000);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      };
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener("abort", onAbort, { once: true });
    }));
    const timed = await syncXhsNoteLedgerFromBackend({ ...base, fetchImpl: hanging.fetchImpl, timeoutMs: 40 });
    assert.equal(timed.ok, false);
    assert.equal(timed.code, "timeout");

    const controller = new AbortController();
    controller.abort();
    const aborted = await syncXhsNoteLedgerFromBackend({
      ...base,
      signal: controller.signal,
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(aborted.code, "aborted");

    const inflight = new AbortController();
    const inflightFetch = async (_url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse({ ok: true, data: { notes: [] } })), 5_000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
      setTimeout(() => inflight.abort(), 15);
    });
    const stopped = await syncXhsNoteLedgerFromBackend({
      ...base,
      signal: inflight.signal,
      fetchImpl: inflightFetch,
      timeoutMs: 4_000,
    });
    assert.equal(stopped.code, "aborted");

    const broken = await syncXhsNoteLedgerFromBackend({
      ...base,
      fetchImpl: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(broken.code, "network");
    const badPush = await pushXhsNotesToBackend([{ noteId: "abcd9999", status: "collected", at: NOW }], {
      ...base,
      fetchImpl: async (url) => {
        if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
        return jsonResponse({ ok: false }, 401);
      },
    });
    assert.equal(badPush.ok, false);
    assert.equal(badPush.code, "unauthorized");
    assert.equal(badPush.synced, 0);

    const blocked = await syncXhsNoteLedgerFromBackend({
      ...base,
      requestPermission: async () => false,
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(blocked.code, "permission_denied");
    const threw = await syncXhsNoteLedgerFromBackend({
      ...base,
      requestPermission: async () => {
        throw new Error("denied");
      },
      fetchImpl: async () => jsonResponse({ ok: true, data: { notes: [] } }),
    });
    assert.equal(threw.code, "permission_denied");

    const previous = globalThis.chrome;
    globalThis.chrome = {
      permissions: {
        async contains() {
          return false;
        },
      },
    };
    try {
      const contained = await syncXhsNoteLedgerFromBackend({
        ...base,
        fetchImpl: async () => jsonResponse({ ok: true, data: { notes: [] } }),
      });
      assert.equal(contained.code, "permission_denied");
    } finally {
      if (previous === undefined) delete globalThis.chrome;
      else globalThis.chrome = previous;
    }

    const disabled = await syncXhsNoteLedgerFromBackend({
      storage: area,
      now: NOW,
      baseUrl: BASE,
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(disabled.code, "sync_disabled");
    const emptyPush = await pushXhsNotesToBackend([], base);
    assert.deepEqual(emptyPush, { ok: true, synced: 0, code: "empty" });

    const many = Array.from({ length: 201 }, (_, index) => ({
      noteId: nid(index), status: "collected", at: NOW, url: noteUrl(nid(index), "NO"),
    }));
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
      return jsonResponse({ ok: true });
    });
    const pushed = await pushXhsNotesToBackend(many, { ...base, fetchImpl });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.synced, 200);
    const recordCall = calls.find(call => call.url.includes("/collected-notes/record"));
    assert.equal(recordCall.body.notes.length, 200);
    assert.equal(recordCall.url, `${BASE}/api/crm/xhs/collected-notes/record`);
    assert.equal(JSON.stringify(recordCall.body).includes("xsec_token"), false);
  });

  test("refuses to hydrate or push when the live cookie account differs", async () => {
    const area = chromeArea();
    const accountA = enterprise("42", "7");
    await recordXhsNotesToLedger([{ noteId: "aaaa1111", status: "collected", at: NOW }], {
      storage: area,
      flowReleaseStatus: accountA,
      now: NOW,
    });
    const accountB = { ok: true, data: { tenantId: "99", userId: "8", identify: "1" } };
    const sameTenantUser = { ok: true, data: { tenantId: "42", userId: "8", identify: "1" } };
    let identityMode = "other-tenant";
    let identityHits = 0;
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) {
        identityHits += 1;
        if (identityMode === "switch") {
          return jsonResponse(identityHits === 1 ? identityFor(accountA) : sameTenantUser);
        }
        if (identityMode === "unauthorized") return jsonResponse({ code: "-702" }, 401);
        return jsonResponse(accountB);
      }
      if (url.includes("/collected-notes/query")) {
        return jsonResponse({
          ok: true,
          data: { notes: [{ noteId: "bbbb9999", status: "collected", at: NOW }] },
        });
      }
      if (url.includes("/collected-notes/record")) return jsonResponse({ ok: true, data: { synced: 1 } });
      throw new Error(`unexpected ${url}`);
    });
    const common = { storage: area, fetchImpl, now: NOW + NOTE_LEDGER_HYDRATE_COOLDOWN_MS, flowReleaseStatus: accountA, force: true };
    const synced = await syncXhsNoteLedgerFromBackend(common);
    assert.equal(synced.ok, false);
    assert.equal(synced.source, "identity");
    assert.equal(synced.code, "identity_mismatch");
    assert.equal(synced.added, 0);
    assert.equal(calls.some(call => call.url.includes("/collected-notes/query")), false);
    const identityCall = calls.find(call => isIdentityUrl(call.url));
    assert.equal(identityCall.init.method, "GET");
    assert.equal(identityCall.init.credentials, "include");
    assert.equal(identityCall.init.cache, "no-store");
    assert.equal(identityCall.init.redirect, "error");
    assert.equal(identityCall.init.headers.Accept, "application/json");

    const pushed = await pushXhsNotesToBackend([{ noteId: "aaaa1111", status: "collected", at: NOW }], common);
    assert.deepEqual(pushed, { ok: false, synced: 0, code: "identity_mismatch" });
    assert.equal(calls.some(call => call.url.includes("/collected-notes/record")), false);
    const stillA = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: accountA, now: NOW });
    assert.equal(stillA.skipIds.has("aaaa1111"), true);
    assert.equal(stillA.skipIds.has("bbbb9999"), false);

    identityMode = "switch";
    identityHits = 0;
    const switched = await syncXhsNoteLedgerFromBackend(common);
    assert.equal(switched.code, "identity_mismatch");
    assert.equal(switched.added, 0);
    assert.equal(calls.some(call => call.url.includes("/collected-notes/query")), true);
    const afterSwitch = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: accountA, now: NOW });
    assert.equal(afterSwitch.skipIds.has("bbbb9999"), false);
    assert.equal(afterSwitch.skipIds.has("aaaa1111"), true);

    identityMode = "unauthorized";
    const blocked = await pushXhsNotesToBackend([{ noteId: "aaaa1111", status: "collected", at: NOW }], common);
    assert.deepEqual(blocked, { ok: false, synced: 0, code: "unauthorized" });
    assert.equal(calls.filter(call => call.url.includes("/collected-notes/record")).length, 0);
  });

  test("refuses hydration and Tier 2 writes when only the live cookie has an edition", async () => {
    const account = enterprise();
    const cookieIdentity = identityFor(flow({ ...account.identity, edition: "0-7" }));
    const { calls, fetchImpl } = recorder(url => {
      if (isIdentityUrl(url)) return jsonResponse(cookieIdentity);
      if (url.endsWith("/collected-notes/query")) {
        return jsonResponse({ ok: true, data: { notes: ["remote01"] } });
      }
      return jsonResponse({ ok: true, data: { synced: 1 } });
    });
    const opts = { storage: chromeArea(), flowReleaseStatus: account, now: NOW, fetchImpl };

    const hydration = await syncXhsNoteLedgerFromBackend(opts);
    const push = await pushXhsNotesToBackend([{ noteId: "local001", status: "collected", at: NOW }], opts);
    assert.deepEqual(hydration, { ok: false, source: "identity", added: 0, totalActive: 0, code: "identity_mismatch" });
    assert.deepEqual(push, { ok: false, synced: 0, code: "identity_mismatch" });
    assert.deepEqual(calls.map(call => [call.init.method, call.url]), [
      ["GET", `${BASE}/api/identity`],
      ["GET", `${BASE}/api/identity`],
    ]);
    assert.equal((await loadXhsNoteLedger(opts)).totalActive, 0);
  });

  test("rejects unsafe identity responses before hydration, before commit, and before Tier 2 push", async t => {
    const account = flow({ ...enterprise().identity, edition: "0-6" });
    const matching = identityFor(account);
    const otherEdition = identityFor(flow({ ...account.identity, edition: "0-7" }));
    const cases = [
      ["HTTP 500 with matching identity", () => jsonResponse(matching, 500), "unavailable"],
      ["HTTP 422 with matching identity", () => jsonResponse(matching, 422), "http_422"],
      ["HTTP 401", () => jsonResponse(matching, 401), "unauthorized"],
      ["HTTP 403", () => jsonResponse(matching, 403), "unauthorized"],
      ["edition mismatch", () => jsonResponse(otherEdition), "identity_mismatch"],
      ["HTML response", () => new Response(JSON.stringify(matching), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }), "rejected"],
      ["false ok flag", () => jsonResponse({ ...matching, ok: false }), "rejected"],
      ["false success flag", () => jsonResponse({ ...matching, success: false }), "rejected"],
      ["gateway error envelope", () => jsonResponse({ ...matching, data: { ...matching.data, error: "denied" } }), "rejected"],
      ["gateway authorization code", () => jsonResponse({ ...matching, data: { ...matching.data, code: "-702" } }), "unauthorized"],
    ];
    for (const [description, invalidIdentity, expected] of cases) {
      await t.test(description, async () => {
        const storage = chromeArea();
        const opts = { storage, now: NOW, flowReleaseStatus: account, force: true };
        const initialNote = { noteId: "local001", status: "collected", at: NOW };
        await recordXhsNotesToLedger([initialNote], opts);
        const blocked = recorder(() => invalidIdentity());
        const hydration = await syncXhsNoteLedgerFromBackend({ ...opts, fetchImpl: blocked.fetchImpl });
        assert.equal(hydration.ok, false);
        assert.equal(hydration.source, "identity");
        assert.equal(hydration.code, expected);
        assert.equal(hydration.added, 0);
        assert.deepEqual(await pushXhsNotesToBackend([initialNote], { ...opts, fetchImpl: blocked.fetchImpl }), {
          ok: false, synced: 0, code: expected,
        });
        assert.deepEqual(blocked.calls.map(call => call.url), [`${BASE}/api/identity`, `${BASE}/api/identity`]);

        const { edition, ...accountFields } = matching.data;
        const switched = recorder((url, init, calls) => {
          if (isIdentityUrl(url)) {
            if (calls.length === 1) return jsonResponse({ ok: true, data: { ...accountFields, clientType: edition } });
            return invalidIdentity();
          }
          return jsonResponse({ ok: true, data: { notes: ["remote01"], nextSince: "remote-cursor" } });
        });
        const afterQuery = await syncXhsNoteLedgerFromBackend({ ...opts, fetchImpl: switched.fetchImpl });
        assert.equal(afterQuery.ok, false);
        assert.equal(afterQuery.source, "identity");
        assert.equal(afterQuery.code, expected);
        assert.equal(afterQuery.added, 0);
        assert.deepEqual(switched.calls.map(call => call.url), [
          `${BASE}/api/identity`, `${BASE}/api/crm/xhs/collected-notes/query`, `${BASE}/api/identity`,
        ]);
        const ledger = await loadXhsNoteLedger(opts);
        assert.deepEqual([...ledger.skipIds], [initialNote.noteId]);
        assert.equal(ledger.hydratedAt, 0);
        assert.equal(ledger.nextSince, "");
      });
    }
  });

  test("keeps both notes when separate contexts write concurrently", async () => {
    const href = new URL("../note-ledger.js", import.meta.url).href;
    const [modA, modB] = await Promise.all([
      import(`${href}?ledger-context=a`),
      import(`${href}?ledger-context=b`),
    ]);
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: {} });
    const bag = {};
    const area = {
      bag,
      async get(key) {
        await Promise.resolve();
        if (typeof key !== "string") return { ...bag };
        return bag[key] ?? null;
      },
      async set(key, value) {
        await Promise.resolve();
        bag[key] = value;
      },
    };
    try {
      const opts = { storage: area, flowReleaseStatus: personal(), now: NOW };
      await Promise.all([
        modA.recordXhsNotesToLedger([{ noteId: "aaaa1111", status: "collected", at: NOW }], opts),
        modB.recordXhsNotesToLedger([{ noteId: "bbbb2222", status: "skipped", at: NOW }], opts),
      ]);
      const loaded = await modA.loadXhsNoteLedger(opts);
      assert.equal(loaded.skipIds.has("aaaa1111"), true);
      assert.equal(loaded.skipIds.has("bbbb2222"), true);
      assert.equal(loaded.entries.bbbb2222.status, "skipped");
      assert.equal(loaded.totalActive, 2);
    } finally {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    }

    const locked = memoryArea();
    const opts = { storage: locked, flowReleaseStatus: personal("42", "9"), now: NOW };
    await Promise.all([
      modA.recordXhsNotesToLedger([{ noteId: "cccc3333", status: "failed", at: NOW }], opts),
      modB.recordXhsNotesToLedger([{ noteId: "cccc3333", status: "collected", at: NOW + 5 }], opts),
    ]);
    const merged = await loadXhsNoteLedger(opts);
    assert.deepEqual(merged.entries.cccc3333, { status: "collected", at: NOW + 5 });
  });

  test("aborts a stalled response body without blocking ledger writes", async () => {
    const area = chromeArea();
    let queryStarted;
    const started = new Promise(resolve => {
      queryStarted = resolve;
    });
    let cancelled = false;
    const fetchImpl = async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
      const stream = new ReadableStream({
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
      queryStarted();
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const syncing = syncXhsNoteLedgerFromBackend({
      storage: area,
      fetchImpl,
      now: NOW,
      flowReleaseStatus: enterprise(),
      timeoutMs: 250,
    });
    await started;
    const began = Date.now();
    const recorded = await recordXhsNotesToLedger([{ noteId: "live0001", status: "collected", at: NOW }], {
      storage: area,
      flowReleaseStatus: enterprise(),
      now: NOW,
    });
    const loaded = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: enterprise(), now: NOW });
    assert.equal(Date.now() - began < 150, true);
    assert.equal(recorded.added, 1);
    assert.equal(loaded.skipIds.has("live0001"), true);
    const timed = await syncing;
    assert.equal(timed.ok, false);
    assert.equal(timed.code, "timeout");
    assert.equal(cancelled, true);
    const after = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: enterprise(), now: NOW });
    assert.equal(after.skipIds.has("live0001"), true);
    assert.equal(after.totalActive, 1);
  });

  test("reads a legacy shared bucket and drops it when the scope is cleared", async () => {
    const area = chromeArea();
    const scope = resolveXhsDedupScope({ flowReleaseStatus: personal() });
    area.bag[XHS_NOTE_LEDGER_KEY] = {
      v: 1,
      buckets: {
        [scope.scopeKey]: {
          entries: { abcd1234: { status: "collected", at: NOW } },
          touchedAt: NOW,
        },
      },
    };
    area.bag[XHS_KEYWORD_STATE_KEY] = {
      v: 1,
      scopes: {
        [scope.scopeKey]: { keywords: { 防晒: { lastSort: "hot", at: NOW } }, setOffsets: {}, touchedAt: NOW },
      },
    };
    const loaded = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: personal(), now: NOW });
    assert.equal(loaded.skipIds.has("abcd1234"), true);
    const rotation = await loadXhsKeywordRotationState({ storage: area, flowReleaseStatus: personal(), now: NOW });
    assert.equal(rotation.keywords["防晒"].lastSort, "hot");
    const saved = await recordXhsNotesToLedger([{ noteId: "efgh5678", status: "collected", at: NOW }], {
      storage: area,
      flowReleaseStatus: personal(),
      now: NOW,
    });
    assert.equal(saved.entries.abcd1234.status, "collected");
    assert.equal(saved.entries.efgh5678.status, "collected");
    assert.equal(area.bag[XHS_NOTE_LEDGER_KEY], undefined);
    const cleared = await clearXhsNoteLedger({ storage: area, flowReleaseStatus: personal(), now: NOW });
    assert.equal(cleared.cleared, 2);
    assert.equal(area.bag[`${XHS_NOTE_LEDGER_KEY}:${scope.scopeKey}`], undefined);
    const gone = await loadXhsNoteLedger({ storage: area, flowReleaseStatus: personal(), now: NOW });
    assert.equal(gone.totalActive, 0);
  });

  test("does not resurrect a cleared legacy scope during a concurrent clear or migration", { timeout: 2000 }, async t => {
    for (const action of ["clear", "migrate"]) {
      await t.test(action, async () => {
        const backing = chromeArea({
          [XHS_NOTE_LEDGER_KEY]: {
            v: 1,
            buckets: {
              "scope-a": { entries: { legacy01: { status: "collected", at: NOW } }, touchedAt: NOW },
              "scope-b": { entries: { legacy02: { status: "collected", at: NOW } }, touchedAt: NOW },
            },
          },
        });
        const legacyRewrite = pauseStorageOperation();
        const storage = {
          ...backing,
          async set(items) {
            if (items[XHS_NOTE_LEDGER_KEY]?.buckets["scope-b"]) await legacyRewrite.wait();
            await backing.set(items);
          },
        };
        const scopeA = { storage, scopeKey: "scope-a", now: NOW };
        const scopeB = { storage, scopeKey: "scope-b", now: NOW };
        const updating = action === "clear" ? clearXhsNoteLedger(scopeA) : recordXhsNotesToLedger(["added001"], scopeA);
        let clearing;
        try {
          await legacyRewrite.started;
          clearing = clearXhsNoteLedger(scopeB);
          await new Promise(resolve => setImmediate(resolve));
        } finally {
          legacyRewrite.release();
          await Promise.all([updating, clearing]);
        }
        assert.deepEqual(await clearing, { cleared: 1 });
        assert.equal(backing.bag[XHS_NOTE_LEDGER_KEY], undefined);
        assert.equal((await loadXhsNoteLedger(scopeB)).totalActive, 0);
        const scopeAView = await loadXhsNoteLedger(scopeA);
        const expected = action === "clear" ? [] : ["added001", "legacy01"];
        assert.deepEqual([...scopeAView.skipIds].sort(), expected);
      });
    }
  });

  test("does not restore cleared records when an in-flight backend hydration completes", async t => {
    for (const mode of ["tier2", "captures"]) {
      await t.test(mode, async () => {
        const area = chromeArea();
        const account = enterprise("42", mode === "tier2" ? "701" : "702");
        const scope = resolveXhsDedupScope({ flowReleaseStatus: account });
        const bucketKey = `${XHS_NOTE_LEDGER_KEY}:${scope.scopeKey}`;
        const opts = { storage: area, flowReleaseStatus: account, now: NOW };

        await recordXhsNotesToLedger([
          { noteId: "seed0001", status: "collected", at: NOW },
          { noteId: "seed0002", status: "skipped", at: NOW },
        ], opts);
        assert.equal((await loadXhsNoteLedger(opts)).totalActive, 2);

        const fetchStarted = deferred();
        const releaseFetch = deferred();
        const { fetchImpl } = recorder(async (url) => {
          if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
          if (url.includes("/collected-notes/query")) {
            if (mode === "tier2") {
              fetchStarted.resolve();
              await releaseFetch.promise;
              return jsonResponse({
                ok: true,
                data: {
                  notes: [
                    { noteId: "seed0001", status: "collected", at: NOW },
                    { noteId: "stale001", status: "collected", at: NOW },
                  ],
                  nextSince: "stale-cursor",
                },
              });
            }
            return jsonResponse({ ok: false }, 404);
          }
          if (url.includes("/api/crm/captures")) {
            fetchStarted.resolve();
            await releaseFetch.promise;
            return jsonResponse({
              ok: true,
              data: { items: [captureItem("seed0001"), captureItem("stale002")] },
            });
          }
          throw new Error(`unexpected ${url}`);
        });

        const syncing = syncXhsNoteLedgerFromBackend({ ...opts, fetchImpl, force: true });
        let cleared;
        let duringClear;
        try {
          await fetchStarted.promise;
          cleared = await clearXhsNoteLedger(opts);
          duringClear = await loadXhsNoteLedger(opts);
        } finally {
          releaseFetch.resolve();
        }
        const synced = await syncing;

        assert.deepEqual(cleared, { cleared: 2 });
        assert.equal(duringClear.totalActive, 0);
        assert.equal(duringClear.skipIds.size, 0);
        assert.deepEqual(synced, {
          ok: false,
          source: "skipped",
          added: 0,
          totalActive: 0,
          code: "cleared_during_sync",
        });

        const after = await loadXhsNoteLedger(opts);
        assert.equal(after.totalActive, 0);
        assert.equal(after.skipIds.size, 0);
        assert.equal(after.hydratedAt, 0);
        assert.equal(after.tier2UnsupportedAt, 0);
        assert.equal(area.bag[bucketKey], undefined);
        assert.equal(XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY.startsWith(`${XHS_NOTE_LEDGER_KEY}:`), false);
        assert.equal(area.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY].epochs[scope.scopeKey] > 0, true);
      });
    }
  });

  test("blocks first-ever in-flight hydration when cleared before bucket exists and allows fresh sync after", async () => {
    const area = chromeArea();
    const account = enterprise("42", "703");
    const scope = resolveXhsDedupScope({ flowReleaseStatus: account });
    const bucketKey = `${XHS_NOTE_LEDGER_KEY}:${scope.scopeKey}`;
    const opts = { storage: area, flowReleaseStatus: account, now: NOW };

    assert.equal(area.bag[bucketKey], undefined);

    const fetchStarted = deferred();
    const releaseFetch = deferred();
    let queryCount = 0;
    const { fetchImpl } = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
      if (url.includes("/collected-notes/query")) {
        queryCount += 1;
        if (queryCount === 1) {
          fetchStarted.resolve();
          await releaseFetch.promise;
          return jsonResponse({
            ok: true,
            data: { notes: [{ noteId: "first001", status: "collected", at: NOW }], nextSince: "stale-first" },
          });
        }
        return jsonResponse({
          ok: true,
          data: { notes: [{ noteId: "fresh001", status: "collected", at: NOW + 1000 }], nextSince: "fresh-cursor" },
        });
      }
      throw new Error(`unexpected ${url}`);
    });

    const firstSync = syncXhsNoteLedgerFromBackend({ ...opts, fetchImpl });
    let cleared;
    try {
      await fetchStarted.promise;
      cleared = await clearXhsNoteLedger(opts);
    } finally {
      releaseFetch.resolve();
    }
    const staleResult = await firstSync;

    assert.deepEqual(cleared, { cleared: 0 });
    assert.deepEqual(staleResult, {
      ok: false,
      source: "skipped",
      added: 0,
      totalActive: 0,
      code: "cleared_during_sync",
    });
    assert.equal((await loadXhsNoteLedger(opts)).totalActive, 0);
    assert.equal(area.bag[bucketKey], undefined);

    const freshSync = await syncXhsNoteLedgerFromBackend({ ...opts, fetchImpl, now: NOW + 1000 });
    assert.deepEqual(freshSync, {
      ok: true,
      source: "collected_notes",
      added: 1,
      totalActive: 1,
      code: "ok",
    });
    const afterFresh = await loadXhsNoteLedger({ ...opts, now: NOW + 1000 });
    assert.equal(afterFresh.totalActive, 1);
    assert.equal(afterFresh.skipIds.has("fresh001"), true);
    assert.equal(afterFresh.skipIds.has("first001"), false);
    assert.equal(afterFresh.nextSince, "fresh-cursor");
  });

  test("preserves post-clear writes and prevents stale 404 push from recreating an empty bucket", async () => {
    const area = chromeArea();
    const account = enterprise("42", "704");
    const scope = resolveXhsDedupScope({ flowReleaseStatus: account });
    const bucketKey = `${XHS_NOTE_LEDGER_KEY}:${scope.scopeKey}`;
    const opts = { storage: area, flowReleaseStatus: account, now: NOW };

    await recordXhsNotesToLedger([{ noteId: "orig0001", status: "collected", at: NOW }], opts);

    const syncStarted = deferred();
    const releaseSync = deferred();
    const syncFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
      syncStarted.resolve();
      await releaseSync.promise;
      return jsonResponse({ ok: true, data: { notes: [{ noteId: "stale999", status: "collected", at: NOW }] } });
    });

    const staleSync = syncXhsNoteLedgerFromBackend({ ...opts, fetchImpl: syncFetch.fetchImpl, force: true });
    try {
      await syncStarted.promise;
      assert.deepEqual(await clearXhsNoteLedger(opts), { cleared: 1 });
      await recordXhsNotesToLedger([{ noteId: "kept0001", status: "collected", at: NOW + 50 }], { ...opts, now: NOW + 50 });
    } finally {
      releaseSync.resolve();
    }
    const staleResult = await staleSync;
    assert.deepEqual(staleResult, {
      ok: false,
      source: "skipped",
      added: 0,
      totalActive: 1,
      code: "cleared_during_sync",
    });
    const afterSync = await loadXhsNoteLedger({ ...opts, now: NOW + 50 });
    assert.deepEqual([...afterSync.skipIds], ["kept0001"]);

    const pushStarted = deferred();
    const releasePush = deferred();
    const pushFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
      pushStarted.resolve();
      await releasePush.promise;
      return jsonResponse({ ok: false }, 404);
    });

    const stalePush = pushXhsNotesToBackend([{ noteId: "kept0001", status: "collected", at: NOW + 50 }], {
      ...opts,
      now: NOW + 50,
      fetchImpl: pushFetch.fetchImpl,
    });
    try {
      await pushStarted.promise;
      assert.deepEqual(await clearXhsNoteLedger({ ...opts, now: NOW + 60 }), { cleared: 1 });
    } finally {
      releasePush.resolve();
    }
    const pushOutcome = await stalePush;
    assert.deepEqual(pushOutcome, { ok: false, synced: 0, code: "endpoint_not_available" });
    assert.equal(area.bag[bucketKey], undefined);
    const afterPush = await loadXhsNoteLedger({ ...opts, now: NOW + 60 });
    assert.equal(afterPush.totalActive, 0);
    assert.equal(afterPush.tier2UnsupportedAt, 0);
  });

  test("caps persisted clear epochs to 64, guards dangerous keys, and works on cross-context or read-only stores", async () => {
    const area = chromeArea();
    for (let index = 1; index <= 70; index += 1) {
      await clearXhsNoteLedger({ storage: area, scopeKey: `epoch-cap-${index}`, now: NOW + index });
    }
    const stored = area.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY];
    assert.equal(Object.keys(stored.epochs).length, 64);
    assert.equal(stored.order.length, 64);
    assert.equal(stored.epochs["epoch-cap-1"], undefined);
    assert.equal(stored.epochs["epoch-cap-6"], undefined);
    assert.equal(stored.epochs["epoch-cap-7"] > 0, true);
    assert.equal(stored.epochs["epoch-cap-70"] > 0, true);

    area.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY] = JSON.parse(
      '{"v":1,"epochs":{"__proto__":99,"constructor":88,"prototype":77,"safe-scope":2},"order":["__proto__","safe-scope"]}',
    );
    await clearXhsNoteLedger({ storage: area, scopeKey: "__proto__", now: NOW });
    await clearXhsNoteLedger({ storage: area, scopeKey: "constructor", now: NOW });
    await clearXhsNoteLedger({ storage: area, scopeKey: "prototype", now: NOW });
    await clearXhsNoteLedger({ storage: area, scopeKey: "safe-scope", now: NOW });
    assert.equal(({}).polluted, undefined);
    const sanitized = area.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY];
    assert.equal(Object.hasOwn(sanitized.epochs, "__proto__"), false);
    assert.equal(Object.hasOwn(sanitized.epochs, "constructor"), false);
    assert.equal(Object.hasOwn(sanitized.epochs, "prototype"), false);
    assert.equal(sanitized.epochs["safe-scope"] >= 3, true);

    const readOnlyStore = {
      async get() {
        return {};
      },
    };
    const account = enterprise("42", "705");
    const fetchStarted = deferred();
    const releaseFetch = deferred();
    const { fetchImpl } = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
      fetchStarted.resolve();
      await releaseFetch.promise;
      return jsonResponse({ ok: true, data: { notes: [{ noteId: "ro000001", status: "collected", at: NOW }] } });
    });
    const roOpts = { storage: readOnlyStore, flowReleaseStatus: account, now: NOW };
    const roSync = syncXhsNoteLedgerFromBackend({ ...roOpts, fetchImpl });
    try {
      await fetchStarted.promise;
      assert.deepEqual(await clearXhsNoteLedger(roOpts), { cleared: 0 });
    } finally {
      releaseFetch.resolve();
    }
    assert.deepEqual(await roSync, {
      ok: false,
      source: "skipped",
      added: 0,
      totalActive: 0,
      code: "cleared_during_sync",
    });

    const sharedBag = chromeArea();
    const crossAccount = enterprise("42", "706");
    const crossScope = resolveXhsDedupScope({ flowReleaseStatus: crossAccount });
    const crossStarted = deferred();
    const releaseCross = deferred();
    const crossFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(crossAccount));
      crossStarted.resolve();
      await releaseCross.promise;
      return jsonResponse({ ok: true, data: { notes: [{ noteId: "cross001", status: "collected", at: NOW }] } });
    });
    const crossOpts = { storage: sharedBag, flowReleaseStatus: crossAccount, now: NOW };
    const crossSync = syncXhsNoteLedgerFromBackend({ ...crossOpts, fetchImpl: crossFetch.fetchImpl });
    try {
      await crossStarted.promise;
      // Simulate a separate extension context persisting a bumped epoch without sharing globalThis memory.
      sharedBag.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY] = {
        v: 1,
        epochs: { [crossScope.scopeKey]: 1 },
        order: [crossScope.scopeKey],
      };
    } finally {
      releaseCross.resolve();
    }
    assert.deepEqual(await crossSync, {
      ok: false,
      source: "skipped",
      added: 0,
      totalActive: 0,
      code: "cleared_during_sync",
    });
    assert.equal(sharedBag.bag[`${XHS_NOTE_LEDGER_KEY}:${crossScope.scopeKey}`], undefined);

    // Two-context eviction regression: clearing 64 other scopes evicts scope-0's explicit entry,
    // but the persisted floor watermark still aborts in-flight hydration and Tier 2 gap writes.
    const evictBag = chromeArea();
    const targetAccount = enterprise("42", "707");
    const targetScope = resolveXhsDedupScope({ flowReleaseStatus: targetAccount });
    const targetOpts = { storage: evictBag, flowReleaseStatus: targetAccount, now: NOW };
    await recordXhsNotesToLedger([{ noteId: "evict001", status: "collected", at: NOW }], targetOpts);
    const evictHydrateStarted = deferred();
    const releaseEvictHydrate = deferred();
    const evictPushStarted = deferred();
    const releaseEvictPush = deferred();
    const evictHydrateFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(targetAccount));
      evictHydrateStarted.resolve();
      await releaseEvictHydrate.promise;
      return jsonResponse({ ok: true, data: { notes: [{ noteId: "evict001", status: "collected", at: NOW }] } });
    });
    const evictPushFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(targetAccount));
      evictPushStarted.resolve();
      await releaseEvictPush.promise;
      return new Response(null, { status: 404 });
    });
    const pendingHydrate = syncXhsNoteLedgerFromBackend({ ...targetOpts, fetchImpl: evictHydrateFetch.fetchImpl, force: true });
    const pendingPush = pushXhsNotesToBackend([{ noteId: "evict002", status: "collected", at: NOW }], { ...targetOpts, fetchImpl: evictPushFetch.fetchImpl });
    try {
      await Promise.all([evictHydrateStarted.promise, evictPushStarted.promise]);
      assert.deepEqual(await clearXhsNoteLedger(targetOpts), { cleared: 1 });
      for (let i = 1; i <= 65; i += 1) {
        await clearXhsNoteLedger({ storage: evictBag, scopeKey: `other-evict-scope-${i}`, now: NOW });
      }
      // Simulate another JS context that does not share globalThis in-memory clear epochs.
      delete globalThis[Symbol.for("pagelens.xhs.noteLedger.clearEpochs.v1")];
    } finally {
      releaseEvictHydrate.resolve();
      releaseEvictPush.resolve();
    }
    assert.deepEqual(await pendingHydrate, {
      ok: false,
      source: "skipped",
      added: 0,
      totalActive: 0,
      code: "cleared_during_sync",
    });
    await pendingPush;
    assert.equal(evictBag.bag[`${XHS_NOTE_LEDGER_KEY}:${targetScope.scopeKey}`], undefined);
    assert.equal((await loadXhsNoteLedger(targetOpts)).totalActive, 0);
    assert.equal(evictBag.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY].order.length, 64);
    assert.equal(evictBag.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY].floor > 0, true);

    // A fresh sync started AFTER the eviction watermark succeeds normally.
    const freshFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(targetAccount));
      return jsonResponse({ ok: true, data: { notes: [{ noteId: "after001", status: "collected", at: NOW }] } });
    });
    const afterSync = await syncXhsNoteLedgerFromBackend({ ...targetOpts, fetchImpl: freshFetch.fetchImpl, force: true });
    assert.equal(afterSync.ok, true);
    assert.equal(afterSync.added, 1);
    assert.equal((await loadXhsNoteLedger(targetOpts)).skipIds.has("after001"), true);

    // Failed epoch-doc read during clear must fail closed: never lower persisted floor,
    // never delete the bucket without persisting an epoch, and never leave a second context
    // able to commit stale hydration or Tier 2 gap metadata after a reported clear.
    const floorBefore = evictBag.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY].floor;
    await recordXhsNotesToLedger([{ noteId: "flaky001", status: "collected", at: NOW }], targetOpts);
    let failEpochGet = true;
    const flakyStore = {
      ...evictBag,
      async get(key) {
        if (key === XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY && failEpochGet) {
          throw new Error("transient storage read error");
        }
        return evictBag.get(key);
      },
    };
    await assert.rejects(
      () => clearXhsNoteLedger({ storage: flakyStore, flowReleaseStatus: targetAccount, now: NOW }),
      /无法读取去重清理标记/u,
    );
    assert.equal(evictBag.bag[XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY].floor, floorBefore);
    assert.equal((await loadXhsNoteLedger(targetOpts)).skipIds.has("flaky001"), true);

    // Rejected epoch write must also fail closed, preserve the bucket, and allow retry.
    failEpochGet = false;
    let failEpochSet = true;
    const flakyWriteStore = {
      ...evictBag,
      async set(items) {
        if (items && Object.hasOwn(items, XHS_NOTE_LEDGER_CLEAR_EPOCHS_KEY) && failEpochSet) {
          throw new Error("transient storage write error");
        }
        return evictBag.set(items);
      },
    };
    await assert.rejects(
      () => clearXhsNoteLedger({ storage: flakyWriteStore, flowReleaseStatus: targetAccount, now: NOW }),
      /transient storage write error/u,
    );
    assert.equal((await loadXhsNoteLedger(targetOpts)).skipIds.has("flaky001"), true);
    failEpochSet = false;
    const secondCtxHydrateStart = deferred();
    const releaseSecondCtxHydrate = deferred();
    const secondCtxPushStart = deferred();
    const releaseSecondCtxPush = deferred();
    const secondHydrateFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(targetAccount));
      secondCtxHydrateStart.resolve();
      await releaseSecondCtxHydrate.promise;
      return jsonResponse({ ok: true, data: { notes: [{ noteId: "flaky001", status: "collected", at: NOW }] } });
    });
    const secondPushFetch = recorder(async (url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(targetAccount));
      secondCtxPushStart.resolve();
      await releaseSecondCtxPush.promise;
      return new Response(null, { status: 404 });
    });
    const secondHydrate = syncXhsNoteLedgerFromBackend({ ...targetOpts, fetchImpl: secondHydrateFetch.fetchImpl, force: true });
    const secondPush = pushXhsNotesToBackend([{ noteId: "flaky002", status: "collected", at: NOW }], { ...targetOpts, fetchImpl: secondPushFetch.fetchImpl });
    try {
      await Promise.all([secondCtxHydrateStart.promise, secondCtxPushStart.promise]);
      assert.deepEqual(await clearXhsNoteLedger({ storage: flakyStore, flowReleaseStatus: targetAccount, now: NOW }), { cleared: 2 });
      delete globalThis[Symbol.for("pagelens.xhs.noteLedger.clearEpochs.v1")];
    } finally {
      releaseSecondCtxHydrate.resolve();
      releaseSecondCtxPush.resolve();
    }
    assert.deepEqual(await secondHydrate, {
      ok: false,
      source: "skipped",
      added: 0,
      totalActive: 0,
      code: "cleared_during_sync",
    });
    await secondPush;
    assert.equal(evictBag.bag[`${XHS_NOTE_LEDGER_KEY}:${targetScope.scopeKey}`], undefined);
    assert.equal((await loadXhsNoteLedger(targetOpts)).totalActive, 0);
  });

  test("records crmDisabledAt cooldown on GET /api/crm/captures 404 to prevent repeated remote churn", async () => {
    const area = chromeArea();
    let crmEnabled = false;
    const { calls, fetchImpl } = recorder((url) => {
      if (isIdentityUrl(url)) return jsonResponse(identityFor(enterprise()));
      if (url.includes("/collected-notes/query")) return jsonResponse({ ok: false }, 404);
      if (url.includes("/api/crm/captures")) {
        if (!crmEnabled) return jsonResponse({ ok: false, error: "Not Found" }, 404);
        return jsonResponse({ items: [captureItem("prod0001")] });
      }
      throw new Error(`unexpected ${url}`);
    });
    const common = { storage: area, fetchImpl, now: NOW, flowReleaseStatus: enterprise() };

    const first = await syncXhsNoteLedgerFromBackend(common);
    assert.equal(first.ok, false);
    assert.equal(first.source, "crm_captures");
    assert.equal(first.code, "not_found");
    const afterFirstCalls = calls.length;
    const loaded = await loadXhsNoteLedger(common);
    assert.equal(loaded.crmDisabledAt, NOW);
    assert.equal(loaded.tier2UnsupportedAt, NOW);
    assert.equal(loaded.hydratedAt, 0);

    // Within 5-minute cooldown, repeated runs do zero remote HTTP requests.
    const cooled = await syncXhsNoteLedgerFromBackend({ ...common, now: NOW + 60_000 });
    assert.deepEqual(cooled, {
      ok: false,
      source: "crm_captures",
      added: 0,
      totalActive: 0,
      code: "crm_disabled",
    });
    assert.equal(calls.length, afterFirstCalls);

    // Push also short-circuits with zero remote HTTP requests while CRM is in cooldown.
    const skippedPush = await pushXhsNotesToBackend([{ noteId: "prod0002", status: "collected", at: NOW }], {
      ...common,
      now: NOW + 60_000,
    });
    assert.deepEqual(skippedPush, { ok: false, synced: 0, code: "endpoint_not_available" });
    assert.equal(calls.length, afterFirstCalls);

    // Once cooldown expires and CRM is re-enabled, sync recovers and clears crmDisabledAt.
    crmEnabled = true;
    const recovered = await syncXhsNoteLedgerFromBackend({
      ...common,
      now: NOW + NOTE_LEDGER_CRM_DISABLED_COOLDOWN_MS,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.source, "crm_captures");
    assert.equal(recovered.added, 1);
    const afterRecovery = await loadXhsNoteLedger({
      ...common,
      now: NOW + NOTE_LEDGER_CRM_DISABLED_COOLDOWN_MS,
    });
    assert.equal(afterRecovery.crmDisabledAt, 0);
    assert.equal(afterRecovery.hydratedAt, NOW + NOTE_LEDGER_CRM_DISABLED_COOLDOWN_MS);
    assert.equal(afterRecovery.skipIds.has("prod0001"), true);
  });

  test("rejects CGW -702, negative codes, and non-ok:true envelopes in pushXhsNotesToBackend and hydration", async () => {
    const account = enterprise();
    const cases = [
      [{ code: -702 }, "unauthorized"],
      [{ code: "-702" }, "unauthorized"],
      [{ ok: true, data: { code: -702 } }, "unauthorized"],
      [{ ok: true, data: { code: "-702" } }, "unauthorized"],
      [{ code: -500, message: "gateway failed" }, "rejected"],
      [{ ok: true, data: { code: -1 } }, "rejected"],
      [{ ok: false }, "rejected"],
      [{ synced: 1 }, "rejected"],
      [{ data: { synced: 1 } }, "rejected"],
    ];
    for (const [body, expectedCode] of cases) {
      const area = chromeArea();
      const { fetchImpl } = recorder((url) => {
        if (isIdentityUrl(url)) return jsonResponse(identityFor(account));
        return jsonResponse(body, 200);
      });
      const result = await pushXhsNotesToBackend(
        [{ noteId: "push0001", status: "collected", at: NOW }],
        { storage: area, fetchImpl, now: NOW, flowReleaseStatus: account },
      );
      assert.deepEqual(result, { ok: false, synced: 0, code: expectedCode }, JSON.stringify(body));
    }

    // Non-JSON HTML HTTP 200 on push is rejected as invalid_payload, never ok: true.
    const htmlPush = await pushXhsNotesToBackend(
      [{ noteId: "push0001", status: "collected", at: NOW }],
      {
        storage: chromeArea(),
        now: NOW,
        flowReleaseStatus: account,
        fetchImpl: async (url) => (
          isIdentityUrl(url)
            ? jsonResponse(identityFor(account))
            : new Response("<html>SSO</html>", { status: 200, headers: { "Content-Type": "text/html" } })
        ),
      },
    );
    assert.deepEqual(htmlPush, { ok: false, synced: 0, code: "invalid_payload" });

    // HTTP 200 -702 on collected-notes/query and captures classifies as unauthorized.
    const queryAuth = await syncXhsNoteLedgerFromBackend({
      storage: chromeArea(),
      now: NOW,
      flowReleaseStatus: account,
      fetchImpl: async (url) => (
        isIdentityUrl(url)
          ? jsonResponse(identityFor(account))
          : jsonResponse({ code: -702 }, 200)
      ),
    });
    assert.equal(queryAuth.ok, false);
    assert.equal(queryAuth.code, "unauthorized");
    assert.equal(queryAuth.source, "collected_notes");
  });

  test("ignores disabled flowReleaseStatus baseUrl, identity, and industryCode in resolveXhsDedupScope", async () => {
    const disabledStatus = {
      enabled: false,
      baseUrl: "https://stale-gateway.example/ai-agent-node/",
      industryCode: "6",
      identity: { tenantId: "42", userId: "7", identify: "1", edition: "0-6", industryCode: "8" },
    };

    const standalone = resolveXhsDedupScope({ flowReleaseStatus: disabledStatus });
    assert.equal(standalone.baseUrl, "");
    assert.equal(standalone.gatewayOrigin, "");
    assert.equal(standalone.industryCode, "");
    assert.equal(standalone.tenantId, "");
    assert.equal(standalone.userId, "");
    assert.equal(standalone.scopeKey, "local:default");
    assert.equal(standalone.canSyncBackend, false);

    const withFallback = resolveXhsDedupScope({
      flowReleaseStatus: disabledStatus,
      settings: { crmBaseUrl: "https://custom.example/node/" },
    });
    assert.equal(withFallback.baseUrl, "https://custom.example/node");
    assert.equal(withFallback.gatewayOrigin, "https://custom.example");
    assert.equal(withFallback.industryCode, "");
    assert.equal(withFallback.tenantId, "");
    assert.equal(withFallback.userId, "");
    assert.equal(withFallback.scopeKey, "local:https://custom.example");
    assert.equal(withFallback.canSyncBackend, false);

    // Sync and push refuse to touch a disconnected gateway.
    let fetchCalled = false;
    const fetchImpl = async () => {
      fetchCalled = true;
      return jsonResponse({ ok: true });
    };
    const synced = await syncXhsNoteLedgerFromBackend({
      storage: chromeArea(),
      now: NOW,
      flowReleaseStatus: disabledStatus,
      fetchImpl,
    });
    assert.equal(synced.ok, false);
    assert.equal(synced.code, "sync_disabled");
    const pushed = await pushXhsNotesToBackend(
      [{ noteId: "disc0001", status: "collected", at: NOW }],
      { storage: chromeArea(), now: NOW, flowReleaseStatus: disabledStatus, fetchImpl },
    );
    assert.deepEqual(pushed, { ok: false, synced: 0, code: "sync_disabled" });
    assert.equal(fetchCalled, false);
  });
});
