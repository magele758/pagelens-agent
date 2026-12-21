import test from "node:test";
import assert from "node:assert/strict";
import { createGatewayRecovery, TEST_GATEWAY } from "../lib/relay/gateway-recovery.js";

const url = TEST_GATEWAY + "/ai-agent-web/ops";

function fixture({ existing, active, redirect, blocked, result = { loggedIn: true } } = {}) {
  const events = [];
  const sessionStorage = new Map();
  let listener;
  let tick = 100;
  const recovery = createGatewayRecovery({
    now: () => tick, sessionStorage,
    chromeApi: {
      webNavigation: { onErrorOccurred: {
        addListener(fn) { listener = fn; },
        removeListener(fn) { if (fn === listener) listener = null; },
      } },
      tabs: {
        query: async () => existing ? [existing] : [],
        create: async init => { events.push(init); return { id: 5 }; },
        get: async id => ({ id, url: redirect || url, active }),
        reload: async id => events.push("reload:" + id),
        remove: async id => events.push("remove:" + id),
      },
    },
    sleep: async ms => {
      tick += ms;
      if (blocked) listener({ tabId: 5, frameId: 0, url, error: "net::ERR_CERT_COMMON_NAME_INVALID" });
    },
  });
  const check = overrides => recovery.check({
    baseUrl: TEST_GATEWAY, eligible: () => true, probe: { failure: "network" },
    retry: async () => { events.push("retry"); return result; },
    publish: async () => events.push(recovery.status),
    ...overrides,
  });
  return { check, events, recovery, async failThree(opts) { for (let i = 0; i < 3; i++) await check(opts); } };
}

test("only consecutive test gateway failures open a single inactive tab and verify identity before cleanup", async () => {
  const f = fixture({ existing: { id: 2, url: url + "/settings" } });
  await f.check(); await f.check();
  await f.check({ probe: { loggedIn: true } });
  await f.check(); await f.check();
  assert.deepEqual(f.events, []);
  await Promise.all([f.check(), f.check()]);
  assert.deepEqual(f.events, ["recovering", { url, active: false }, "retry", "remove:5"]);
  assert.equal(f.recovery.status, "");
  await f.failThree();
  assert.equal(f.events.length, 4);
});

test("reuses only exact management tab, never closes a user's tab", async () => {
  const f = fixture({ existing: { id: 11, url } });
  await f.failThree();
  assert.deepEqual(f.events, ["recovering", "reload:11", "retry"]);
  for (const opts of [{ active: true }, { redirect: url + "/account" }, { result: { failure: "login" } }]) {
    const g = fixture(opts);
    await g.failThree();
    assert.equal(g.events.includes("remove:5"), false);
  }
});

test("production, followers and actual logout do not cause navigation", async () => {
  const f = fixture();
  await f.failThree({ baseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node" });
  await f.failThree({ eligible: () => false });
  await f.failThree({ probe: { failure: "login" } });
  assert.equal(f.recovery.status, "login");
  assert.deepEqual(f.events, []);
});

test("certificate warning is reported without interacting with it or opening more tabs", async () => {
  const f = fixture({ blocked: true, result: { failure: "network" } });
  await f.failThree();
  await f.failThree();
  assert.equal(f.recovery.status, "certificate");
  assert.deepEqual(f.events, ["recovering", { url, active: false }, "retry"]);
});

test("network retry is bounded, disconnect cancels retries", async () => {
  const f = fixture({ result: { failure: "network" } });
  await f.failThree();
  assert.equal(f.recovery.status, "network");
  assert.equal(f.events.filter(e => e === "retry").length, 3);
  const g = fixture();
  await g.failThree({ eligible: () => !g.events.length });
  assert.deepEqual(g.events, ["recovering"]);
});
