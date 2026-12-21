import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  defaultRepoTestJobs,
  diagnosticLines,
  discoverRepoSuiteTests,
  isTestFileName,
  parseRepoTestArgs,
  REPO_TEST_DIAGNOSTIC_MAX_LINES,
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
  "native/test_installer_launch.mjs",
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

test("failure diagnostics preserve TAP not ok 1 + YAML stack when followed by 60+ ok lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pagelens-repo-diag-"));
  try {
    const tapLines = [
      "TAP version 13",
      "# Subtest: relay e2e",
      "    # Subtest: subtest 1 - leader follower relay handshake",
      "    not ok 1 - subtest 1 - leader follower relay handshake",
      "      ---",
      "      duration_ms: 1482.3",
      "      type: 'test'",
      "      location: '/repo/native/test_relay_e2e.mjs:142:5'",
      "      failureType: 'testCodeFailure'",
      "      error: |-",
      "        Expected values to be strictly equal:",
      "        + actual - expected",
      "        + 'disconnected'",
      "        - 'connected'",
      "      code: 'ERR_ASSERTION'",
      "      name: 'AssertionError'",
      "      expected: 'connected'",
      "      actual: 'disconnected'",
      "      operator: 'strictEqual'",
      "      stack: |-",
      "        TestContext.<anonymous> (file:///repo/native/test_relay_e2e.mjs:158:12)",
      "        Test.runInAsyncScope (node:async_hooks:226:14)",
      "      ...",
    ];
    for (let i = 2; i <= 6; i += 1) {
      tapLines.push(`    # Subtest: subtest ${i} - later passing scenario`);
      for (let pad = 1; pad <= 8; pad += 1) {
        tapLines.push(`    # verbose debug trace ok-${i}-line-${pad}`);
      }
      tapLines.push(`    ok ${i} - subtest ${i} - later passing scenario`);
      tapLines.push("      ---");
      tapLines.push(`      duration_ms: ${i * 10}.5`);
      tapLines.push("      type: 'test'");
      tapLines.push("      ...");
    }
    tapLines.push(
      "    1..6",
      "not ok 1 - relay e2e",
      "  ---",
      "  duration_ms: 2100.4",
      "  type: 'test'",
      "  location: '/repo/native/test_relay_e2e.mjs:140:1'",
      "  failureType: 'subtestsFailed'",
      "  error: '1 subtest failed'",
      "  code: 'ERR_TEST_FAILURE'",
      "  ...",
      "1..1",
      "# tests 6",
      "# suites 0",
      "# pass 5",
      "# fail 1",
      "# duration_ms 2105.0",
    );
    assert.ok(tapLines.length > 80, `fixture must exceed tail cap (got ${tapLines.length})`);

    write(
      dir,
      "native/test_tap_early_fail.mjs",
      `console.log(${JSON.stringify(tapLines.join("\n"))});\nprocess.exit(1);\n`,
    );

    const out = capture();
    const res = await runSuiteTests({
      repoRoot: dir,
      suite: "native",
      filters: ["test_tap_early_fail"],
      jobs: 1,
      stdout: out,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 1);
    assert.equal(res.failed, 1);
    const diag = res.failures[0].lines;
    const joined = diag.join("\n");
    assert.ok(diag.length <= REPO_TEST_DIAGNOSTIC_MAX_LINES, `bounded <= ${REPO_TEST_DIAGNOSTIC_MAX_LINES}`);
    assert.match(joined, /not ok 1 - subtest 1 - leader follower relay handshake/);
    assert.match(joined, /AssertionError/);
    assert.match(joined, /test_relay_e2e\.mjs:142:5/);
    assert.match(joined, /test_relay_e2e\.mjs:158:12/);
    assert.match(joined, /# tests 6/);
    assert.match(joined, /# pass 5/);
    assert.match(joined, /# fail 1/);
    assert.equal(joined.includes("ok 6 - subtest 6"), false);
    assert.match(out.text, /not ok 1 - subtest 1 - leader follower relay handshake/);
    assert.match(out.text, /AssertionError/);
    assert.match(out.text, /test_relay_e2e\.mjs:158:12/);

    // Also run a genuine node:test file where subtest 1 fails and subtests 2..30 pass.
    write(
      dir,
      "native/test_real_node_test_early_fail.mjs",
      [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "test('subtest 1 fails early', () => {",
        "  assert.equal('actual-state', 'expected-state');",
        "});",
        "for (let i = 2; i <= 30; i += 1) {",
        "  test(`subtest ${i} passes`, () => {",
        "    assert.equal(i, i);",
        "  });",
        "}",
        "",
      ].join("\n"),
    );
    const realOut = capture();
    const realRes = await runSuiteTests({
      repoRoot: dir,
      suite: "native",
      filters: ["test_real_node_test_early_fail"],
      jobs: 1,
      stdout: realOut,
    });
    assert.equal(realRes.code, 1);
    const realJoined = realRes.failures[0].lines.join("\n");
    assert.match(realJoined, /subtest 1 fails early/);
    assert.match(realJoined, /AssertionError/);
    assert.match(realJoined, /test_real_node_test_early_fail\.mjs:4:/);
    assert.match(realOut.text, /AssertionError/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnosticLines handles Node spec, generic FAIL/Error, priority over noise, and bounded overflow", () => {
  // 1. Node spec output with ANSI colors + 60 passing lines before failing tests section.
  const specLines = [
    "\x1b[31m✖ early failure (1.2ms)\x1b[39m",
    ...Array.from({ length: 60 }, (_, i) => `✔ passing test ${i + 2} (0.1ms)`),
    "ℹ tests 61",
    "ℹ suites 0",
    "ℹ pass 60",
    "ℹ fail 1",
    "\x1b[31m✖ failing tests:\x1b[39m",
    "test at native/test_relay_ws.mjs:88:1",
    "✖ early failure (1.2ms)",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "  'closed' !== 'open'",
    "      at TestContext.<anonymous> (file:///repo/native/test_relay_ws.mjs:92:10)",
    "      at Test.runInAsyncScope (node:async_hooks:226:14) {",
    "    code: 'ERR_ASSERTION',",
    "    actual: 'closed',",
    "    expected: 'open'",
    "  }",
  ];
  const specDiag = diagnosticLines({ stdout: specLines.join("\n"), stderr: "" }, 90_000);
  const specText = specDiag.join("\n");
  assert.ok(specDiag.length <= REPO_TEST_DIAGNOSTIC_MAX_LINES);
  assert.match(specText, /failing tests:/);
  assert.match(specText, /AssertionError \[ERR_ASSERTION\]/);
  assert.match(specText, /test_relay_ws\.mjs:92:10/);
  assert.match(specText, /ℹ tests 61/);
  assert.match(specText, /ℹ pass 60/);
  assert.match(specText, /ℹ fail 1/);
  assert.equal(specText.includes("✔ passing test 50"), false);

  // 2. Generic FAIL / Error block followed by 60 lines of unrelated cleanup logs.
  const genericLines = [
    "starting fixture",
    "FAIL: relay token mismatch",
    "  Error [ERR_RELAY_TOKEN]: invalid session token",
    "      at verifyToken (file:///repo/native/relay-daemon.mjs:210:9)",
    ...Array.from({ length: 60 }, (_, i) => `cleanup step ${i + 1}`),
  ];
  const genericDiag = diagnosticLines({ stdout: genericLines.join("\n"), stderr: "" }, 90_000);
  const genericText = genericDiag.join("\n");
  assert.match(genericText, /FAIL: relay token mismatch/);
  assert.match(genericText, /ERR_RELAY_TOKEN/);
  assert.match(genericText, /relay-daemon\.mjs:210:9/);
  assert.equal(genericText.includes("cleanup step 60"), false);

  // 3. Tier-1 TAP `not ok` is preserved even after 90 lines of noisy `Error:` logs from passing tests.
  const noisyBeforeTap = [
    ...Array.from({ length: 90 }, (_, i) => `Error: simulated transient disconnect #${i + 1}`),
    "not ok 5 - final relay reconnect",
    "  ---",
    "  location: '/repo/native/test_relay_daemon.mjs:310:1'",
    "  name: 'AssertionError'",
    "  error: 'daemon never reconnected'",
    "  ...",
    "# tests 5",
    "# pass 4",
    "# fail 1",
  ];
  const noisyDiag = diagnosticLines({ stdout: noisyBeforeTap.join("\n"), stderr: "" }, 90_000);
  const noisyText = noisyDiag.join("\n");
  assert.ok(noisyDiag.length <= REPO_TEST_DIAGNOSTIC_MAX_LINES);
  assert.match(noisyText, /not ok 5 - final relay reconnect/);
  assert.match(noisyText, /daemon never reconnected/);
  assert.match(noisyText, /  \.\.\./);
  assert.match(noisyText, /# fail 1/);

  // 4. Oversized multi-failure TAP output stays bounded and preserves first failure, summary, stderr, and status.
  const giantTap = [];
  for (let i = 1; i <= 6; i += 1) {
    giantTap.push(`not ok ${i} - failure ${i}`);
    giantTap.push("  ---");
    giantTap.push(`  name: 'AssertionError'`);
    giantTap.push(`  error: 'failure_marker_${i}'`);
    giantTap.push("  stack: |-");
    for (let frame = 1; frame <= 20; frame += 1) {
      giantTap.push(`    at fn${i}_${frame} (file:///repo/native/test_big.mjs:${i * 100 + frame}:5)`);
    }
    giantTap.push("  ...");
  }
  giantTap.push("# tests 6", "# pass 0", "# fail 6");
  const giantDiag = diagnosticLines(
    { stdout: giantTap.join("\n"), stderr: "STDERR_TAIL_MARKER", timedOut: true },
    1500,
  );
  const giantText = giantDiag.join("\n");
  assert.ok(giantDiag.length <= REPO_TEST_DIAGNOSTIC_MAX_LINES);
  assert.match(giantText, /not ok 1 - failure 1/);
  assert.match(giantText, /failure_marker_1/);
  assert.match(giantText, /more diagnostic lines omitted/);
  assert.match(giantText, /# fail 6/);
  assert.match(giantText, /STDERR_TAIL_MARKER/);
  assert.equal(giantDiag.at(-1), "TIMEOUT after 1500ms");
});

test("parseRepoTestArgs parses --repeat and rejects invalid values", () => {
  assert.deepEqual(parseRepoTestArgs([]), {
    suite: "all",
    list: false,
    jobs: null,
    repeat: 1,
    filters: [],
  });
  assert.deepEqual(parseRepoTestArgs(["--suite", "native", "--repeat", "10", "test_relay_e2e"]), {
    suite: "native",
    list: false,
    jobs: null,
    repeat: 10,
    filters: ["test_relay_e2e"],
  });
  assert.deepEqual(parseRepoTestArgs(["--repeat=4", "--jobs=2", "--list", "foo"]), {
    suite: "all",
    list: true,
    jobs: 2,
    repeat: 4,
    filters: ["foo"],
  });

  const invalidCases = [
    ["--repeat"],
    ["--repeat", "--suite", "native"],
    ["--repeat="],
    ["--repeat", "0"],
    ["--repeat=0"],
    ["--repeat", "-3"],
    ["--repeat=-3"],
    ["--repeat", "1.5"],
    ["--repeat=abc"],
    ["--repeat", "   "],
  ];
  for (const argv of invalidCases) {
    assert.throws(
      () => parseRepoTestArgs(argv),
      /--repeat (?:requires|must be) a positive integer/,
      `expected error for ${JSON.stringify(argv)}`,
    );
  }

  assert.throws(
    () => execFileSync(process.execPath, [runner, "--repeat", "0"], { cwd: repoRoot, encoding: "utf8", stdio: "pipe" }),
    err => err.status !== 0 && /--repeat must be a positive integer/.test(String(err.stderr || "")),
  );
});

test("--repeat runs multiple rounds, stops on first failing round, and keeps repeat=1 format unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pagelens-repo-repeat-"));
  try {
    const passCountFile = join(dir, "pass-count.txt");
    write(
      dir,
      "tools/test-counter-pass.mjs",
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        `const countFile = ${JSON.stringify(passCountFile)};`,
        "let n = 0;",
        "try { n = Number(readFileSync(countFile, 'utf8')); } catch {}",
        "writeFileSync(countFile, String(n + 1));",
        "console.log('run', n + 1);",
        "",
      ].join("\n"),
    );

    const flakyCountFile = join(dir, "flaky-count.txt");
    write(
      dir,
      "tools/test-flaky-round3.mjs",
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        `const countFile = ${JSON.stringify(flakyCountFile)};`,
        "let n = 0;",
        "try { n = Number(readFileSync(countFile, 'utf8')); } catch {}",
        "n += 1;",
        "writeFileSync(countFile, String(n));",
        "if (n === 3) {",
        "  console.log('TAP version 13');",
        "  console.log('not ok 1 - flaky race triggered on round 3');",
        "  console.log('  ---');",
        "  console.log(\"  name: 'AssertionError'\");",
        "  console.log(\"  location: '/repo/tools/test-flaky-round3.mjs:11:3'\");",
        "  console.log(\"  error: 'race detected on round 3'\");",
        "  console.log('  ...');",
        "  for (let i = 2; i <= 15; i += 1) {",
        "    console.log(`ok ${i} - passing subtest ${i}`);",
        "    console.log('  ---');",
        "    console.log('  duration_ms: 1.0');",
        "    console.log('  ...');",
        "  }",
        "  console.log('# tests 15');",
        "  console.log('# pass 14');",
        "  console.log('# fail 1');",
        "  process.exit(1);",
        "}",
        "",
      ].join("\n"),
    );

    // Invalid programmatic repeat values reject cleanly.
    for (const badRepeat of [0, -1, 1.5, "abc", true]) {
      await assert.rejects(
        () => runSuiteTests({ repoRoot: dir, suite: "tools", filters: ["test-counter-pass"], repeat: badRepeat }),
        /repeat must be a positive integer/,
      );
    }

    // repeat === 1 keeps exact existing output format (no round banner, standard summary).
    const singleOut = capture();
    const single = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-counter-pass"],
      jobs: 1,
      repeat: 1,
      stdout: singleOut,
    });
    assert.equal(single.ok, true);
    assert.equal(single.code, 0);
    assert.equal(single.passed, 1);
    assert.equal(single.failed, 0);
    assert.equal(single.repeat, 1);
    assert.equal(single.roundsCompleted, 1);
    assert.equal(single.failedRound, null);
    assert.equal(readFileSync(passCountFile, "utf8"), "1");
    assert.equal(singleOut.text.includes("round "), false);
    assert.match(singleOut.text, /\n1 passed, 0 failed \(\d+\.\ds\)\n$/);

    // repeat > 1 all passing runs every round and prints round summary.
    writeFileSync(passCountFile, "0");
    const multiPassOut = capture();
    const multiPass = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-counter-pass"],
      jobs: 1,
      repeat: 3,
      stdout: multiPassOut,
    });
    assert.equal(multiPass.ok, true);
    assert.equal(multiPass.code, 0);
    assert.equal(multiPass.passed, 3);
    assert.equal(multiPass.failed, 0);
    assert.equal(multiPass.repeat, 3);
    assert.equal(multiPass.roundsCompleted, 3);
    assert.equal(multiPass.failedRound, null);
    assert.equal(readFileSync(passCountFile, "utf8"), "3");
    assert.match(multiPassOut.text, /=== round 1\/3 ===/);
    assert.match(multiPassOut.text, /=== round 2\/3 ===/);
    assert.match(multiPassOut.text, /=== round 3\/3 ===/);
    assert.match(multiPassOut.text, /3 passed, 0 failed across 3\/3 rounds/);

    // repeat > 1 failing on round 3 stops immediately, annotates round 3/5, and preserves TAP failure details.
    const flakyOut = capture();
    const flaky = await runSuiteTests({
      repoRoot: dir,
      suite: "tools",
      filters: ["test-flaky-round3"],
      jobs: 1,
      repeat: 5,
      stdout: flakyOut,
    });
    assert.equal(flaky.ok, false);
    assert.equal(flaky.code, 1);
    assert.equal(flaky.passed, 2);
    assert.equal(flaky.failed, 1);
    assert.equal(flaky.repeat, 5);
    assert.equal(flaky.roundsCompleted, 3);
    assert.equal(flaky.failedRound, 3);
    assert.equal(flaky.failures.length, 1);
    assert.equal(flaky.failures[0].round, 3);
    assert.equal(readFileSync(flakyCountFile, "utf8"), "3");
    assert.match(flakyOut.text, /=== round 3\/5 ===/);
    assert.equal(flakyOut.text.includes("=== round 4/5 ==="), false);
    assert.match(flakyOut.text, /failed at round 3\/5/);
    assert.match(flakyOut.text, /not ok 1 - flaky race triggered on round 3/);
    assert.match(flakyOut.text, /AssertionError/);
    assert.match(flakyOut.text, /race detected on round 3/);

    // CLI end-to-end --repeat smoke check on a real fast repo test.
    const cliRepeat = execFileSync(
      process.execPath,
      [runner, "--suite", "tools", "--repeat", "2", "window-close"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.match(cliRepeat, /=== round 1\/2 ===/);
    assert.match(cliRepeat, /=== round 2\/2 ===/);
    assert.match(cliRepeat, /2 passed, 0 failed across 2\/2 rounds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
