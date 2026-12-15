import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  defaultRepoTestJobs,
  discoverRepoSuiteTests,
  isTestFileName,
  REPO_TEST_FAILURE_LINES,
  runSuiteTests,
} from "../../scripts/run-repo-tests.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const runner = fileURLToPath(new URL("../../scripts/run-repo-tests.mjs", import.meta.url));

const TOOLS_TESTS = [
  "tools/test-agent-inbox-prompt-route.mjs",
  "tools/test-pagelens-directed-ptc.mjs",
  "tools/test-pagelens-draft-repair-routing.mjs",
  "tools/test-pagelens-mx-listing-skill.mjs",
  "tools/test-pagelens-mx-seller-routing.mjs",
  "tools/test-tiktok-mx-commerce.mjs",
  "tools/test-tiktok-mx-orders.mjs",
  "tools/test-tiktok-mx-ptc.mjs",
  "tools/test-tiktok-mx-reprice.mjs",
  "tools/test-tiktok-mx-seller-delist.mjs",
  "tools/test-tiktok-mx-seller.mjs",
  "tools/test-tiktok-mx-window-close.mjs",
];

const NATIVE_TESTS = [
  "native/temu-account-store.test.mjs",
  "native/test_gateway.mjs",
  "native/test_host.mjs",
  "native/test_hub_adapters.mjs",
  "native/test_hub_core.mjs",
  "native/test_hub_e2e.mjs",
  "native/test_relay_daemon.mjs",
  "native/test_relay_e2e.mjs",
  "native/test_relay_ws.mjs",
];

function capture() {
  return {
    text: "",
    write(chunk, encoding, cb) {
      const done = typeof encoding === "function" ? encoding : cb;
      this.text += String(chunk);
      if (typeof done === "function") done();
      return true;
    },
  };
}

function write(dir, rel, source) {
  const file = join(dir, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, source);
}

test("isTestFileName matches test-/_ prefixes and .test.js/mjs suffixes", () => {
  assert.equal(isTestFileName("test-agent-inbox-prompt-route.mjs"), true);
  assert.equal(isTestFileName("test_hub_e2e.mjs"), true);
  assert.equal(isTestFileName("test_host.js"), true);
  assert.equal(isTestFileName("temu-account-store.test.mjs"), true);
  assert.equal(isTestFileName("store.test.js"), true);
  assert.equal(isTestFileName("test.mjs"), false);
  assert.equal(isTestFileName("server.mjs"), false);
  assert.equal(isTestFileName("test-foo.ts"), false);
  assert.equal(isTestFileName("my-test.mjs"), false);
  assert.equal(isTestFileName("foo.test.cjs"), false);
});

test("discoverRepoSuiteTests lists every current tools and native test in order", () => {
  const tools = discoverRepoSuiteTests(repoRoot, "tools");
  const native = discoverRepoSuiteTests(repoRoot, "native");
  const all = discoverRepoSuiteTests(repoRoot, "all");
  assert.deepEqual(tools, TOOLS_TESTS);
  assert.deepEqual(native, NATIVE_TESTS);
  assert.deepEqual(all, [...NATIVE_TESTS, ...TOOLS_TESTS]);
  assert.ok(tools.includes("tools/test-agent-inbox-prompt-route.mjs"));
  assert.ok(tools.includes("tools/test-tiktok-mx-window-close.mjs"));
  assert.ok(native.includes("native/temu-account-store.test.mjs"));
  assert.equal(tools.some(file => file.includes("node_modules")), false);
  assert.equal(native.some(file => file.includes("node_modules")), false);
});

test("default jobs stay serial for native and capped for tools", () => {
  assert.equal(defaultRepoTestJobs("native"), 1);
  const toolsJobs = defaultRepoTestJobs("tools");
  assert.equal(Number.isInteger(toolsJobs), true);
  assert.ok(toolsJobs >= 1 && toolsJobs <= 4);
});

test("--list prints discovered relative paths and honors suite filters", () => {
  const listed = execFileSync(process.execPath, [runner, "--list"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.deepEqual(listed.trim().split("\n"), discoverRepoSuiteTests(repoRoot, "all"));

  const windowClose = execFileSync(process.execPath, [runner, "--list", "--suite", "tools", "window-close"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(windowClose.trim(), "tools/test-tiktok-mx-window-close.mjs");

  const account = execFileSync(process.execPath, [runner, "--list", "--suite=native", "temu-account-store"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(account.trim(), "native/temu-account-store.test.mjs");
});

test("temp-dir discovery skips node_modules and runs pass and fail files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pagelens-repo-tests-"));
  try {
    write(dir, "tools/test-pass.mjs", "console.log('pass-ok');\n");
    write(dir, "tools/test-fail.mjs", [
      "console.log('KEEP_STDOUT');",
      "console.error('KEEP_STDERR');",
      "for (let i = 1; i <= 10; i++) console.log('DIAG_' + String(i).padStart(2, '0'));",
      "process.exit(1);",
      "",
    ].join("\n"));
    write(dir, "tools/not-a-test.mjs", "process.exit(1);\n");
    write(dir, "tools/node_modules/pkg/test-skip.mjs", "process.exit(1);\n");
    write(dir, "tools/risk-control-playground/node_modules/pkg/test-hidden.mjs", "process.exit(1);\n");
    write(dir, "tools/risk-control-playground/test-local.mjs", "console.log('local-ok');\n");
    write(dir, "native/temu-account-store.test.mjs", "console.log('native-ok');\n");
    write(dir, "native/node_modules/left-pad/index.test.js", "process.exit(1);\n");
    write(dir, "native/hubs/test_nested.mjs", "console.log('nested-ok');\n");

    const longLines = Array.from({ length: 45 }, (_, i) => `console.log('LONG_${String(i + 1).padStart(2, "0")}');`);
    write(dir, "tools/test-long.mjs", `${longLines.join("\n")}\nprocess.exit(1);\n`);

    assert.deepEqual(discoverRepoSuiteTests(dir, "all"), [
      "native/hubs/test_nested.mjs",
      "native/temu-account-store.test.mjs",
      "tools/risk-control-playground/test-local.mjs",
      "tools/test-fail.mjs",
      "tools/test-long.mjs",
      "tools/test-pass.mjs",
    ]);

    const passOut = capture();
    const passed = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-pass"],
      jobs: 1,
      stdout: passOut,
    });
    assert.equal(passed.code, 0);
    assert.equal(passed.passed, 1);
    assert.equal(passed.failed, 0);
    assert.match(passOut.text, /tools\/test-pass\.mjs \.\.\. PASS/);
    assert.match(passOut.text, /1 passed, 0 failed/);

    const failOut = capture();
    const failed = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-fail"],
      jobs: 1,
      stdout: failOut,
    });
    assert.equal(failed.code, 1);
    assert.equal(failed.failed, 1);
    assert.equal(failed.failures[0].file, "tools/test-fail.mjs");
    assert.ok(failed.failures[0].lines.length > 8);
    for (const line of ["KEEP_STDOUT", "KEEP_STDERR", "DIAG_01", "DIAG_10"]) {
      assert.ok(failed.failures[0].lines.includes(line), line);
      assert.ok(failOut.text.includes(line), `printed ${line}`);
    }

    const longOut = capture();
    const longFail = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-long"],
      jobs: 1,
      stdout: longOut,
    });
    assert.equal(longFail.failures[0].lines.length, REPO_TEST_FAILURE_LINES);
    assert.equal(longFail.failures[0].lines.at(0), "LONG_06");
    assert.equal(longFail.failures[0].lines.at(-1), "LONG_45");
    assert.equal(longOut.text.includes("LONG_05"), false);
    assert.equal(longOut.text.includes("LONG_06"), true);
    assert.equal(longOut.text.includes("LONG_45"), true);

    const parallelOut = capture();
    const parallel = await runSuiteTests({
      repoRoot: dir,
      suite: "native",
      jobs: 2,
      stdout: parallelOut,
    });
    assert.equal(parallel.code, 0);
    assert.equal(parallel.passed, 2);
    assert.match(parallelOut.text, /native\/hubs\/test_nested\.mjs \.\.\. PASS/);
    assert.match(parallelOut.text, /native\/temu-account-store\.test\.mjs \.\.\. PASS/);

    write(dir, "tools/test-slow.mjs", "setTimeout(() => {}, 5000);\n");
    const slowOut = capture();
    const slow = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-slow"],
      jobs: 1,
      timeoutMs: 200,
      stdout: slowOut,
    });
    assert.equal(slow.code, 1);
    assert.ok(slow.failures[0].lines.some(line => line === "TIMEOUT after 200ms"));
    assert.ok(slowOut.text.includes("TIMEOUT after 200ms"));

    const listOut = capture();
    const listed = await runSuiteTests({
      repoRoot: dir,
      suite: "all",
      list: true,
      stdout: listOut,
    });
    assert.equal(listed.code, 0);
    assert.deepEqual(listOut.text.trim().split("\n"), listed.files);
    assert.equal(listOut.text.includes("FAIL"), false);

    const emptyOut = capture();
    const empty = await runSuiteTests({
      repoRoot: dir,
      suite: "native",
      filters: ["does-not-exist"],
      stdout: emptyOut,
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 1);
    assert.match(emptyOut.text, /no matching tests/);

    write(dir, "tools/test-sigterm-zero.mjs", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 5000);\n");
    const trappedOut = capture();
    const trapped = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-sigterm-zero"],
      jobs: 1,
      timeoutMs: 200,
      stdout: trappedOut,
    });
    assert.equal(trapped.ok, false);
    assert.equal(trapped.code, 1);
    assert.ok(trapped.failures[0].lines.some(line => line === "TIMEOUT after 200ms"));

    const noisyLines = Array.from({ length: 50 }, (_, i) => `console.log('NOISE_${i + 1}');`);
    write(dir, "tools/test-stderr-kept.mjs", `console.error('ROOT_CAUSE_STDERR_MARKER');\n${noisyLines.join("\n")}\nprocess.exit(1);\n`);
    const stderrOut = capture();
    const stderrRes = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-stderr-kept"],
      jobs: 1,
      stdout: stderrOut,
    });
    assert.equal(stderrRes.code, 1);
    assert.ok(stderrRes.failures[0].lines.includes("ROOT_CAUSE_STDERR_MARKER"));

    const missingDir = mkdtempSync(join(tmpdir(), "pagelens-missing-suite-"));
    try {
      assert.throws(() => discoverRepoSuiteTests(missingDir, "native"), /ENOENT/);
    } finally {
      rmSync(missingDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
