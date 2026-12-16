import assert from "node:assert/strict";
import test from "node:test";
import { createGeekbiClient } from "./client.js";

function memoryStorage() {
  const store = new Map();
  return {
    store,
    async get(keys) {
      if (keys == null) return Object.fromEntries(store.entries());
      const out = {};
      for (const key of [keys].flat()) {
        if (store.has(key)) out[key] = store.get(key);
      }
      return out;
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) store.set(key, value);
    },
    async remove(keys) {
      for (const key of [keys].flat()) store.delete(key);
    },
  };
}

const settings = { enabled: true, appKey: "demo-key", appSecret: "demo-secret" };

test("rejects with GEEKBI_PERMISSION_REQUIRED before consuming quota or fetching when host permission is missing", async () => {
  const storage = memoryStorage();
  const checked = [];
  let fetched = 0;
  let granted = false;
  const client = createGeekbiClient({
    storage,
    now: () => 1_700_000_000_000,
    permissions: {
      async contains(query) {
        checked.push(query);
        return granted;
      },
    },
    fetcher: async () => {
      fetched += 1;
      return Response.json({ code: 0, data: { items: ["ok"] } });
    },
  });

  await assert.rejects(
    () => client.call(settings, "search", { keyword: "lamp" }),
    err => err?.code === "GEEKBI_PERMISSION_REQUIRED" && /open\.geekbi\.com/.test(err.message),
  );
  assert.deepEqual(checked, [{ origins: ["https://open.geekbi.com/*"] }]);
  assert.equal(fetched, 0);
  // Missing permission must not consume the 12h attempt quota.
  assert.equal(storage.store.size, 0);

  granted = true;
  const first = await client.call(settings, "search", { keyword: "lamp" });
  assert.deepEqual(first.data, { items: ["ok"] });
  assert.equal(first.cached, false);
  assert.equal(fetched, 1);

  // Subsequent identical call hits cache without needing another network request.
  const second = await client.call(settings, "search", { keyword: "lamp" });
  assert.equal(second.cached, true);
  assert.equal(fetched, 1);

  // Partial permissions object missing contains MUST fail closed instead of skipping permission check.
  const partialClient = createGeekbiClient({
    storage: memoryStorage(),
    now: () => 1_700_000_000_000,
    permissions: {},
    fetcher: async () => assert.fail("partial permissions object must fail closed before fetching"),
  });
  await assert.rejects(
    () => partialClient.call(settings, "search", { keyword: "desk" }),
    err => err?.code === "GEEKBI_PERMISSION_REQUIRED",
  );
});
