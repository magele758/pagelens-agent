import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { extractSigningKeys, parseSetupArgs, setupCompanyDev } from "../../scripts/setup-company-dev.mjs";

const setupScript = fileURLToPath(new URL("../../scripts/setup-company-dev.mjs", import.meta.url));

test("setupCompanyDev writes unlocked local defaults from --base-url and --signing-keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pagelens-dev-company-"));
  const keysFile = join(dir, "keys.json");
  const outFile = join(dir, "extension", "flow-release-defaults.json");
  writeFileSync(keysFile, JSON.stringify({
    "plf-test2": "MCowBQYDK2VwAyEAqnJMlPArQ7TTeVq9RFUQkjaoN6L1A3Bh5k6ZL77xQ8E=",
  }));
  try {
    const parsed = parseSetupArgs([
      "--base-url", "https://gateway.company.invalid/ai-agent-node///",
      "--signing-keys", keysFile,
      "--channel", "dev",
      "--account-slot", "slot-dev",
      "--out", outFile,
    ]);
    const result = await setupCompanyDev({ ...parsed, rootDir: dir });
    assert.equal(result.ok, true);
    assert.equal(result.reset, false);
    assert.equal(existsSync(outFile), true);
    const written = JSON.parse(readFileSync(outFile, "utf8"));
    assert.deepEqual(written, {
      accountSlot: "slot-dev",
      allowUnverifiedDev: false,
      baseUrl: "https://gateway.company.invalid/ai-agent-node",
      channel: "dev",
      deviceId: "",
      enabled: true,
      locked: false,
      trustedPublicKeys: {
        "plf-test2": "MCowBQYDK2VwAyEAqnJMlPArQ7TTeVq9RFUQkjaoN6L1A3Bh5k6ZL77xQ8E=",
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setupCompanyDev --fetch-keys posts to /keys, fetches active signing keys, and skips revoked keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pagelens-dev-fetch-"));
  const outFile = join(dir, "flow-release-defaults.json");
  let seenCookie = "";
  let seenMethod = "";
  let seenContentType = "";
  let seenBody = "";
  const server = createServer((req, res) => {
    if (req.url === "/api/pagelens/flows/keys") {
      seenMethod = String(req.method || "");
      seenCookie = String(req.headers.cookie || "");
      seenContentType = String(req.headers["content-type"] || "");
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf8");
        if (req.method !== "POST") {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          keys: [
            { keyId: "k-active", publicKey: "PUB_ACTIVE_1", status: "active" },
            { keyId: "k-revoked", publicKey: "PUB_REVOKED_2", status: "revoked" },
            { keyId: "k-enabled", publicKey: "PUB_ENABLED_3", status: "enabled" },
          ],
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const result = await setupCompanyDev({
      rootDir: dir,
      baseUrl: `http://127.0.0.1:${port}/`,
      fetchKeys: true,
      cookie: "session=demo",
      out: outFile,
    });
    assert.equal(seenMethod, "POST");
    assert.match(seenContentType, /application\/json/i);
    assert.deepEqual(JSON.parse(seenBody), {});
    assert.equal(seenCookie, "session=demo");
    assert.deepEqual(result.config.trustedPublicKeys, {
      "k-active": "PUB_ACTIVE_1",
      "k-enabled": "PUB_ENABLED_3",
    });
    assert.equal(result.config.locked, false);
    assert.equal(result.config.enabled, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setupCompanyDev --reset deletes the target file idempotently and CLI works end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pagelens-dev-reset-"));
  const outFile = join(dir, "flow-release-defaults.json");
  try {
    const firstReset = await setupCompanyDev({ rootDir: dir, out: outFile, reset: true });
    assert.equal(firstReset.ok, true);
    assert.equal(firstReset.reset, true);
    execFileSync(process.execPath, [
      setupScript,
      "--base-url", "https://gateway.company.invalid/ai-agent-node",
      "--out", outFile,
    ], { stdio: "pipe" });
    assert.equal(existsSync(outFile), true);
    execFileSync(process.execPath, [setupScript, "--reset", "--out", outFile], { stdio: "pipe" });
    assert.equal(existsSync(outFile), false);
    assert.deepEqual(extractSigningKeys({ data: { keys: [{ kid: "k1", spki: "PUB1" }] } }), { k1: "PUB1" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
