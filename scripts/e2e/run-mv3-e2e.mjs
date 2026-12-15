#!/usr/bin/env node
/**
 * Real MV3 Chromium Extension E2E runner for PageLens.
 *
 * Usage:
 *   npm run test:e2e:mv3
 *   npm run test:e2e:mv3 -- --output /tmp/pagelens-mv3-e2e
 *   npm run test:e2e:mv3 -- --headed --output /tmp/pagelens-mv3-e2e
 *
 * Environment overrides:
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH / CHROME  Custom Chromium / Chrome for Testing binary
 *   MV3_E2E_HEADED=1                              Run without --headless=new (e.g. under xvfb-run)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AGENT_LOOP_BUNDLE, PROFILE_DIR_PREFIX, REPO_ROOT } from './mv3-harness.mjs';
import { runAllMv3Scenarios } from './mv3-scenarios.mjs';

export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      output: { type: 'string' },
      headed: { type: 'boolean', default: false },
      headless: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const envHeaded = env.MV3_E2E_HEADED === '1' || env.MV3_E2E_HEADED === 'true';
  const headless = values.headless ? true : !(values.headed || envHeaded);
  return {
    outputDir: values.output ? resolve(values.output) : '',
    headless,
  };
}

function ensureAgentLoopBundle() {
  if (existsSync(AGENT_LOOP_BUNDLE)) return;
  const bundleScript = resolve(REPO_ROOT, 'scripts/bundle-agent-loop.mjs');
  const res = spawnSync(process.execPath, [bundleScript], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`Failed to build agent-loop bundle (exit ${res.status ?? 1}).`);
  }
}

async function main() {
  const startedAt = new Date();
  const startedMs = Date.now();
  const { outputDir: requestedOutput, headless } = parseCliArgs();
  const outputDir = requestedOutput || mkdtempSync(join(tmpdir(), `${PROFILE_DIR_PREFIX}report-`));
  mkdirSync(outputDir, { recursive: true });
  const reportPath = join(outputDir, 'report.json');

  let report;
  try {
    ensureAgentLoopBundle();
    const result = await runAllMv3Scenarios({ headless, outputDir });
    const hasFatalErrors =
      result.summary.failed > 0
      || result.errors.pageErrors.length > 0
      || result.errors.swErrors.length > 0
      || result.errors.unexpectedConsoleErrors.length > 0
      || result.errors.blockedExternalRequests.length > 0;

    report = {
      schemaVersion: 1,
      status: hasFatalErrors ? 'failed' : 'passed',
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedMs,
      platform: process.platform,
      nodeVersion: process.version,
      headless,
      ...result,
    };
  } catch (err) {
    report = {
      schemaVersion: 1,
      status: 'failed',
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedMs,
      platform: process.platform,
      nodeVersion: process.version,
      headless,
      extensionId: '',
      loopbackExtensionId: '',
      chromiumExecutable: '',
      chromiumSource: '',
      summary: { total: 0, passed: 0, failed: 1 },
      scenarios: [],
      errors: {
        consoleErrors: [],
        unexpectedConsoleErrors: [],
        expectedOptionalProbeErrors: [],
        pageErrors: [],
        swErrors: [],
        blockedExternalRequests: [],
      },
      failureScreenshots: [],
      runnerError: {
        message: err?.message || String(err),
        stack: err?.stack || '',
      },
    };
  }

  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`MV3 E2E report: ${reportPath}`);
  if (report.extensionId) {
    console.log(`Extension ID: ${report.extensionId} (browser: ${report.chromiumSource || 'unknown'})`);
  }
  for (const scenario of report.scenarios) {
    const badge = scenario.status === 'passed' ? 'PASS' : 'FAIL';
    console.log(`  [${badge}] ${scenario.id} (${scenario.elapsedMs}ms, ${scenario.assertions.length} checks)`);
    if (scenario.error) {
      console.error(`         ${scenario.error.message}`);
    }
    for (const shot of scenario.screenshots || []) {
      console.error(`         screenshot: ${shot}`);
    }
  }
  if (report.runnerError) {
    console.error(`Runner error: ${report.runnerError.message}`);
  }
  console.log(
    `Summary: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed (${report.elapsedMs}ms)`,
  );

  if (report.status !== 'passed') {
    process.exitCode = 1;
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await main();
}
