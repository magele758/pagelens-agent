import test from "node:test";
import assert from "node:assert/strict";
import { createGatewayRecovery, TEST_GATEWAY } from "../lib/relay/gateway-recovery.js";

test("repeated test gateway failures never navigate tabs or start additional probes", async () => {
  const calls = [];
  let clock = 0;
  const recovery = createGatewayRecovery({
    chromeApi: { tabs: new Proxy({}, { get: (_, key) => () => calls.push(key) }) },
    now: () => clock, sessionStorage: new Map(),
  });
  const check = probe => recovery.check({
    baseUrl: TEST_GATEWAY, eligible: () => true, probe,
    retry: () => calls.push("retry"), publish: () => calls.push("publish"),
  });
  for (let i = 0; i < 65; ++i) {
    clock += 30_000;
    await check({ failure: "network" });
    assert.equal(recovery.status, i < 2 ? "checking" : "network");
  }
  await check({ failure: "login" });
  assert.equal(recovery.status, "login");
  await check({ loggedIn: true });
  assert.equal(recovery.status, "");
  assert.deepEqual(calls, []);
});

test("gateway hints reset when a probe is no longer applicable", () => {
  const recovery = createGatewayRecovery();
  const failure = { baseUrl: TEST_GATEWAY, probe: { failure: "unavailable" }, eligible: () => true };
  for (const change of [{ baseUrl: "https://other.example" }, { eligible: () => false }, { probe: null }]) {
    recovery.check(failure);
    assert.equal(recovery.status, "checking");
    recovery.check({ ...failure, ...change });
    assert.equal(recovery.status, "");
  }
});
