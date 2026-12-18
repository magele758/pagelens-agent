import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { requiredVisits } from '../../scripts/bombadil/coverage.js';
import {
  DEFAULT_FEATURE_MAP_PATH,
  DEFAULT_MV3_SCENARIOS_PATH,
  DEFAULT_NATIVE_ACCEPTANCE_PATH,
  FEATURE_MAP_COVERAGE_INDEX,
  allRequiredVisitKeys,
  buildFeatureMapCoverageReport,
  generateFeatureMapReport,
  parseFeatureMapMarkdown,
  parseMv3ScenarioIdsFromSource,
  parseNativeAcceptanceSections,
  renderFeatureMapCoverageMarkdown,
  validateCoverageIndex,
} from '../../scripts/bombadil/feature-map-report.mjs';
import {
  NIGHTLY_BUDGET_MAX_SECONDS,
  NIGHTLY_BUDGET_MIN_SECONDS,
  buildReplayComparison,
  buildRunSummary,
  classifyRunStatus,
  createLoopbackFixtureServer,
  listenLoopbackServer,
  loadReplaySource,
  parseDurationToSeconds,
  resolveExtensionAsset,
  resolveRunConfig,
} from '../../scripts/bombadil/run.mjs';
import {
  analyzeFailedCaseDir,
  extractAndDenoiseActions,
  generateRegressionCode,
  locateFirstFailure,
  renderAnalysisSummary,
} from '../../scripts/bombadil/trace-to-regression.mjs';
import { bindShopeeMarketingPanel } from '../flows/shopee/marketing-panel.js';
import { identifyWorkflowPage } from '../flows/workflow-context.js';
import { readXhs } from '../../scripts/bombadil/xhs-state.js';
import { sellerNumbers } from '../skills/tiktok-mx-draft/tiktok-mx-commerce.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

// ---------------------------------------------------------------------------
// 1. run.mjs: --profile pr|nightly, 15m-30m nightly budget, summary.json, replay
// ---------------------------------------------------------------------------
test('run.mjs resolveRunConfig supports --profile pr|nightly, 15m-30m nightly bounds, and rejects invalid combinations', () => {
  const prDefault = resolveRunConfig([], {});
  assert.equal(prDefault.mode, 'explore');
  assert.equal(prDefault.profile, 'pr');
  assert.equal(prDefault.time, '45s');
  assert.equal(prDefault.timeSeconds, 45);
  assert.deepEqual(
    prDefault.cases.map(c => `${c.name}-${c.width}`),
    ['settings-400', 'panel-400', 'panel-900', 'graph-900', 'xhs-400', 'marketplace-400'],
  );

  const prDispatch5m = resolveRunConfig(['--profile', 'pr', '--time', '5m', '--case', 'xhs'], {});
  assert.equal(prDispatch5m.profile, 'pr');
  assert.equal(prDispatch5m.time, '5m');
  assert.equal(prDispatch5m.timeSeconds, 300);
  assert.deepEqual(prDispatch5m.cases, [{ name: 'xhs', width: 400 }]);

  const nightlyDefault = resolveRunConfig(['--profile', 'nightly'], {});
  assert.equal(nightlyDefault.profile, 'nightly');
  assert.equal(nightlyDefault.time, '20m');
  assert.equal(nightlyDefault.timeSeconds, 1200);

  const nightlyEnv = resolveRunConfig(['--profile', 'nightly'], { BOMBADIL_NIGHTLY_BUDGET: '25m' });
  assert.equal(nightlyEnv.time, '25m');
  assert.equal(nightlyEnv.timeSeconds, 1500);

  for (const valid of ['15m', '20m', '30m', '900s', '1800s']) {
    const cfg = resolveRunConfig(['--profile', 'nightly', '--time', valid], {});
    assert.ok(cfg.timeSeconds >= NIGHTLY_BUDGET_MIN_SECONDS && cfg.timeSeconds <= NIGHTLY_BUDGET_MAX_SECONDS);
  }

  for (const outOfRange of ['45s', '5m', '14m', '899s', '31m', '1801s', '1h']) {
    assert.throws(
      () => resolveRunConfig(['--profile', 'nightly', '--time', outOfRange], {}),
      /Nightly profile budget must be between 15m and 30m/,
      `nightly must reject ${outOfRange}`,
    );
  }

  assert.throws(() => parseDurationToSeconds('0m'), /Expected a time limit/);
  assert.throws(() => parseDurationToSeconds('20x'), /Expected a time limit/);
  assert.throws(() => resolveRunConfig(['--profile', 'weekly'], {}), /Expected --profile pr\|nightly/);
  assert.throws(() => resolveRunConfig(['--replay', '/tmp/a', '--case', 'panel'], {}), /Replay uses the recorded/);
  assert.throws(() => resolveRunConfig(['--replay', '/tmp/a', '--time', '45s'], {}), /Replay does not accept --time/);
});

test('run.mjs loopback server serves all 5 scenarios, static assets, coverage beacons, and falls back when replay port is busy', async t => {
  assert.equal(resolveExtensionAsset('/ext/../../package.json'), null, 'must block path traversal');
  assert.ok(resolveExtensionAsset('/ext/flows/xiaohongshu/panel.css?v=1')?.mime.includes('text/css'));
  assert.ok(resolveExtensionAsset('/flows/icons/shopee.svg')?.mime === 'image/svg+xml');

  const blocker = createServer((_, res) => res.end('busy'));
  await new Promise(ok => blocker.listen(0, '127.0.0.1', ok));
  const busyPort = blocker.address().port;
  t.after(() => new Promise(ok => blocker.close(ok)));

  for (const name of ['settings', 'panel', 'graph', 'xhs', 'marketplace']) {
    const visits = new Set();
    const server = createLoopbackFixtureServer({
      name,
      fixture: `<!doctype html><title>${name}</title>`,
      visits,
    });
    const bound = await listenLoopbackServer(server, name === 'settings' ? busyPort : 0);
    try {
      if (name === 'settings') {
        assert.equal(bound.portFallback, true);
        assert.equal(bound.requestedPort, busyPort);
        assert.notEqual(bound.port, busyPort);
      } else {
        assert.equal(bound.portFallback, false);
      }
      const htmlRes = await fetch(`http://127.0.0.1:${bound.port}/${name}?replay=1`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), new RegExp(`<title>${name}</title>`));

      const beaconRes = await fetch(`http://127.0.0.1:${bound.port}/observed/test-state-1`, { method: 'POST' });
      assert.equal(beaconRes.status, 204);
      assert.equal(visits.has('test-state-1'), true);

      const cssRes = await fetch(`http://127.0.0.1:${bound.port}/ext/flows/xiaohongshu/panel.css`);
      assert.equal(cssRes.status, 200);
    } finally {
      await new Promise(ok => server.close(ok));
    }
  }
});

test('run.mjs replay loader, status classifier, original-vs-replay comparison, and summary.json builder', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'pagelens-p2-replay-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const caseDir = join(tmp, 'xhs-400');
  await mkdir(join(caseDir, 'trace'), { recursive: true });
  await writeFile(join(caseDir, 'run.json'), JSON.stringify({ name: 'xhs', width: 400, port: 41234 }));
  await writeFile(join(caseDir, 'fixture.html'), '<html></html>');
  await writeFile(join(caseDir, 'spec.js'), 'export const ok = true;');
  await writeFile(join(caseDir, 'trace', 'trace.jsonl'), '{"timestamp":1,"action":null,"violations":[]}\n');
  await writeFile(join(caseDir, 'report.json'), JSON.stringify({
    status: 'violation',
    code: 2,
    visited: ['xhs-opened', 'intent-filtered'],
    missing: ['reanalyzed'],
    traceExists: true,
  }));

  const loaded = await loadReplaySource(join(caseDir, 'trace'));
  assert.equal(loaded.sourceDir, caseDir);
  assert.equal(loaded.runMeta.name, 'xhs');
  assert.equal(loaded.originalReport.status, 'violation');

  assert.equal(classifyRunStatus({ code: 2, traceExists: true, missing: [], replay: true }), 'violation');
  assert.equal(
    classifyRunStatus({
      code: 1,
      traceExists: true,
      missing: ['reanalyzed'],
      replay: true,
      outputText: 'no match for original:\nscrollControlIntoView\nin the set of available actions:\nWaiting\nError: reproduction and original test diverged!',
    }),
    'diverged',
  );
  assert.equal(classifyRunStatus({ code: 0, traceExists: true, missing: ['a'], replay: false }), 'insufficient-coverage');
  assert.equal(classifyRunStatus({ code: 0, traceExists: true, missing: ['a'], replay: true }), 'passed');

  const cmp = buildReplayComparison({
    source: loaded,
    requestedPort: 41234,
    actualPort: 50001,
    portFallback: true,
    replayStatus: 'violation',
    replayVisited: ['xhs-opened', 'intent-filtered', 'lead-selected'],
    replayMissing: ['reanalyzed'],
  });
  assert.equal(cmp.originalStatus, 'violation');
  assert.equal(cmp.replayStatus, 'violation');
  assert.equal(cmp.statusMatched, true);
  assert.equal(cmp.reproducedViolation, true);
  assert.equal(cmp.portFallback, true);
  assert.deepEqual(cmp.addedVisited, ['lead-selected']);
  assert.deepEqual(cmp.lostVisited, []);

  const summary = buildRunSummary({
    mode: 'explore',
    profile: 'nightly',
    timeLimit: '20m',
    startedAt: '2026-12-15T00:00:00.000Z',
    finishedAt: '2026-12-15T00:20:00.000Z',
    elapsedMs: 1_200_000,
    commit: 'abc1234',
    bombadilVersion: 'bombadil 0.7.10',
    chromeVersion: 'Google Chrome 135',
    runDir: tmp,
    cases: [
      { caseId: 'settings-400', name: 'settings', width: 400, status: 'passed', visited: requiredVisits.settings, missing: [], traceExists: true },
      { caseId: 'graph-900', name: 'graph', width: 900, status: 'insufficient-coverage', visited: ['two-sources'], missing: ['one-source', 'domain-filter', 'empty'], traceExists: true },
    ],
  });
  assert.equal(summary.status, 'failed');
  assert.equal(summary.totals.cases, 2);
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.totals.failed, 1);
  assert.equal(summary.totals.byStatus.passed, 1);
  assert.equal(summary.totals.byStatus['insufficient-coverage'], 1);
  assert.equal(summary.totals.missingStates, 3);
});

// ---------------------------------------------------------------------------
// 2. feature-map-report.mjs: real docs/feature-map.md parsing, drift checks, coverage stats
// ---------------------------------------------------------------------------
test('feature-map-report.mjs parses real docs/feature-map.md and passes zero-drift index validation', async () => {
  const [featureMd, nativeMd, mv3Source] = await Promise.all([
    readFile(DEFAULT_FEATURE_MAP_PATH, 'utf8'),
    readFile(DEFAULT_NATIVE_ACCEPTANCE_PATH, 'utf8'),
    readFile(DEFAULT_MV3_SCENARIOS_PATH, 'utf8'),
  ]);
  const rows = parseFeatureMapMarkdown(featureMd);
  const nativeSections = parseNativeAcceptanceSections(nativeMd);
  const mv3Ids = parseMv3ScenarioIdsFromSource(mv3Source);

  assert.ok(rows.length >= 60, `expected full feature map table, got ${rows.length} rows`);
  assert.equal(nativeSections.size, 5, 'expected 5 manual acceptance sections');
  assert.equal(mv3Ids.length, 5, 'expected 5 MV3 E2E scenarios');

  const validation = validateCoverageIndex({
    featureRows: rows,
    coverageIndex: FEATURE_MAP_COVERAGE_INDEX,
    visitsByScenario: requiredVisits,
    mv3ScenarioIds: mv3Ids,
    nativeAcceptanceSections: nativeSections,
  });
  assert.equal(validation.ok, true, `Index drift errors:\n${validation.errors.join('\n')}`);
  assert.equal(validation.stats.mappedBombadilStates, allRequiredVisitKeys(requiredVisits).length);
  assert.equal(validation.stats.totalRequiredBombadilStates, 44);

  // Negative drift checks: unmapped state, unknown state, missing doc row, unknown E2E id
  const unmappedCheck = validateCoverageIndex({
    featureRows: rows,
    visitsByScenario: { ...requiredVisits, settings: [...requiredVisits.settings, 'brand-new-state'] },
    mv3ScenarioIds: mv3Ids,
    nativeAcceptanceSections: nativeSections,
  });
  assert.equal(unmappedCheck.ok, false);
  assert.ok(unmappedCheck.errors.some(e => e.includes('settings:brand-new-state')));

  const staleStateCheck = validateCoverageIndex({
    featureRows: rows,
    coverageIndex: [...FEATURE_MAP_COVERAGE_INDEX, { entry: rows[0].entry, bombadilStates: ['panel:does-not-exist'], mv3E2eScenarios: [], manualSections: [] }],
    mv3ScenarioIds: mv3Ids,
    nativeAcceptanceSections: nativeSections,
  });
  assert.equal(staleStateCheck.ok, false);
  assert.ok(staleStateCheck.errors.some(e => e.includes('panel:does-not-exist')));

  const removedRowCheck = validateCoverageIndex({
    featureRows: rows.filter(r => r.entry !== '剪藏知识图谱'),
    mv3ScenarioIds: mv3Ids,
    nativeAcceptanceSections: nativeSections,
  });
  assert.equal(removedRowCheck.ok, false);
  assert.ok(removedRowCheck.errors.some(e => e.includes('剪藏知识图谱')));
});

test('feature-map-report.mjs computes actual visited/missing states, multi-viewport gaps, E2E verification, and writes outputs', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'pagelens-p2-fmap-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const cases = [
    ['settings', 400, requiredVisits.settings],
    ['panel', 400, requiredVisits.panel],
    ['panel', 900, requiredVisits.panel],
    ['graph', 900, requiredVisits.graph],
    ['xhs', 400, requiredVisits.xhs],
    ['marketplace', 400, requiredVisits.marketplace],
  ];
  for (const [scenario, width, visited] of cases) {
    const dir = join(tmp, `bombadil-${scenario}-${width}`, `${scenario}-${width}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'run.json'), JSON.stringify({ name: scenario, width, profile: 'pr', timeLimit: '45s' }));
    await writeFile(join(dir, 'report.json'), JSON.stringify({
      status: 'passed', code: 0, elapsedMs: 45_000, visited, missing: [], traceExists: true,
    }));
  }

  const e2ePath = join(tmp, 'mv3-e2e-report.json');
  await writeFile(e2ePath, JSON.stringify({
    status: 'passed',
    summary: { total: 5, passed: 5, failed: 0 },
    scenarios: [
      { id: 'sw-lifecycle-routing-and-storage', status: 'passed' },
      { id: 'unpreauthorized-origin-fail-closed', status: 'passed' },
      { id: 'single-window-sidepanel-tab-context', status: 'passed' },
      { id: 'focus-tab-binding-and-surface-coordination', status: 'passed' },
      { id: 'cross-window-context-and-session-isolation', status: 'passed' },
    ],
  }));

  const outDir = join(tmp, 'out');
  const stepSummary = join(tmp, 'step-summary.md');
  const { report, markdown, jsonPath, markdownPath } = await generateFeatureMapReport({
    inputDirs: [tmp],
    outputDir: outDir,
    e2eReportPath: e2ePath,
    stepSummaryPath: stepSummary,
    strict: true,
  });

  assert.equal(report.indexValidation.ok, true);
  assert.equal(report.e2eReportLoaded, true);
  assert.equal(report.summary.bombadilCases.total, 6);
  assert.equal(report.summary.bombadilCases.passed, 6);
  assert.equal(report.summary.bombadilRequiredStates.visited, 44);
  assert.equal(report.summary.bombadilRequiredStates.missing, 0);
  assert.equal(report.summary.byCoverageLevel.covered, 18);
  assert.equal(report.summary.byCoverageLevel.partial, 0);
  assert.equal(report.summary.byCoverageLevel.missing, 0);
  assert.equal(report.summary.byCoverageLevel['e2e-covered'], 5);
  assert.equal(report.summary.byCoverageLevel['manual-only'], 8);
  assert.ok(report.summary.byCoverageLevel.unmapped > 0);
  assert.match(markdown, /44\/44/);
  assert.match(await readFile(jsonPath, 'utf8'), /"covered": 18/);
  assert.match(await readFile(markdownPath, 'utf8'), /PageLens 功能地图 UI 自动化覆盖报告/);
  assert.match(await readFile(stepSummary, 'utf8'), /e2e-covered` \(verified\)/);

  // Multi-viewport gap: panel-900 misses `settings-consent` -> must NOT be masked by panel-400!
  const featureRows = parseFeatureMapMarkdown(await readFile(DEFAULT_FEATURE_MAP_PATH, 'utf8'));
  const gapReport = buildFeatureMapCoverageReport({
    featureRows,
    bombadilCases: [
      { caseId: 'settings-400', scenario: 'settings', width: 400, status: 'passed', visited: requiredVisits.settings, missing: [], traceExists: true },
      { caseId: 'panel-400', scenario: 'panel', width: 400, status: 'passed', visited: requiredVisits.panel, missing: [], traceExists: true },
      {
        caseId: 'panel-900',
        scenario: 'panel',
        width: 900,
        status: 'insufficient-coverage',
        visited: requiredVisits.panel.filter(s => s !== 'settings-consent'),
        missing: ['settings-consent'],
        traceExists: true,
      },
    ],
    e2eReport: {
      status: 'failed',
      byId: new Map([
        ['sw-lifecycle-routing-and-storage', { id: 'sw-lifecycle-routing-and-storage', status: 'passed' }],
        ['focus-tab-binding-and-surface-coordination', { id: 'focus-tab-binding-and-surface-coordination', status: 'failed' }],
      ]),
    },
  });

  const settingsEntry = gapReport.entries.find(e => e.entry.includes('#btn-settings'));
  assert.equal(settingsEntry.coverageLevel, 'partial');
  assert.deepEqual(settingsEntry.missingStates, ['panel:settings-consent']);
  assert.deepEqual(settingsEntry.viewportGapDetails[0].missCases, ['panel-900']);

  const focusTabEntry = gapReport.entries.find(e => e.entry.includes('#btn-open-tab'));
  assert.equal(focusTabEntry.coverageLevel, 'partial');
  assert.deepEqual(focusTabEntry.e2eFailedScenarios, ['focus-tab-binding-and-surface-coordination']);
  assert.match(renderFeatureMapCoverageMarkdown(gapReport), /panel:settings-consent/);
});

// ---------------------------------------------------------------------------
// 3. trace-to-regression.mjs: violation localization, denoising, regression codegen
// ---------------------------------------------------------------------------
test('trace-to-regression.mjs locates first violation, denoises trace soundly, and generates syntax-valid regression code', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'pagelens-p2-trace-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const caseDir = join(tmp, 'xhs-400');
  await mkdir(join(caseDir, 'trace'), { recursive: true });
  await writeFile(join(caseDir, 'run.json'), JSON.stringify({
    name: 'xhs',
    width: 400,
    port: 61234,
    commit: 'deadbeef',
    version: 'bombadil 0.7.10',
  }));
  await writeFile(join(caseDir, 'report.json'), JSON.stringify({
    status: 'violation',
    code: 2,
    visited: ['xhs-opened', 'intent-filtered'],
    missing: ['lead-selected'],
    traceExists: true,
  }));

  const entries = [
    { timestamp: 1000, action: null, state: { url: 'http://127.0.0.1:61234/xhs', hash_previous: 0, hash_current: 10 }, snapshots: [{ name: 'xhs', value: { ready: true } }], violations: [] },
    { timestamp: 1010, action: 'Wait', state: { hash_previous: 10, hash_current: 10 }, snapshots: [], violations: [] },
    { timestamp: 1020, action: { Custom: { name: 'scrollControlIntoView', arguments: ['#xhs-lead-select-0', 0] } }, state: { hash_previous: 10, hash_current: 10 }, snapshots: [], violations: [] },
    { timestamp: 1030, action: { Click: { fingerprint: { id: 'xhs-lead-select-0', tag: 'input' }, point: { x: 80, y: 380 } } }, state: { hash_previous: 10, hash_current: 20 }, snapshots: [{ name: 'xhs', value: { onlyA: true } }], violations: [] },
    // Consecutive field writes -> earlier write should coalesce into final value
    { timestamp: 1040, action: { Custom: { name: 'changeField', arguments: ['xhs-intent-filter', 'all'] } }, state: { hash_previous: 20, hash_current: 21 }, snapshots: [], violations: [] },
    { timestamp: 1050, action: { Custom: { name: 'changeField', arguments: ['xhs-intent-filter', 'high'] } }, state: { hash_previous: 21, hash_current: 22 }, snapshots: [], violations: [] },
    // Async click whose own tick hash doesn't change, but subsequent Wait changes hash 22 -> 30 -> MUST BE KEPT!
    { timestamp: 1060, action: { Click: { fingerprint: { id: 'xhs-reanalyze', tag: 'button', text_content: '用模型重新分析' }, point: { x: 100, y: 700 } } }, state: { hash_previous: 22, hash_current: 22 }, snapshots: [], violations: [] },
    { timestamp: 1070, action: 'Wait', state: { hash_previous: 22, hash_current: 22 }, snapshots: [], violations: [] },
    { timestamp: 1080, action: 'Wait', state: { hash_previous: 22, hash_current: 30 }, snapshots: [{ name: 'xhs', value: { filter: 'high' } }], violations: [] },
    // Redundant consecutive duplicate no-op click on same element with zero state change -> dropped
    { timestamp: 1090, action: { Click: { fingerprint: { id: 'xhs-reanalyze', tag: 'button', text_content: '用模型重新分析' }, point: { x: 100, y: 700 } } }, state: { hash_previous: 30, hash_current: 30 }, snapshots: [{ name: 'xhs', value: { filter: 'high' } }], violations: [] },
    // Triggering click causing violation at trace index 10
    {
      timestamp: 1100,
      action: { Click: { fingerprint: { id: 'xhs-lead-select-1', tag: 'input' }, point: { x: 80, y: 520 } } },
      state: { url: 'http://127.0.0.1:61234/xhs', hash_previous: 30, hash_current: 40, screenshot: '/tmp/shot-1100.jpeg' },
      snapshots: [{ name: 'xhs', value: { onlyA: false, noOutreachControls: false } }],
      violations: [
        {
          name: 'noOutreachControls',
          violation: {
            Always: {
              violation: {
                False: {
                  time: 1100,
                  condition: '() => xhs.current.noOutreachControls',
                  snapshots: [{ index: 11, name: 'xhs', value: { noOutreachControls: false } }],
                },
              },
            },
          },
        },
      ],
    },
    // Post-violation trailing noise -> must be excluded from prefix
    { timestamp: 1110, action: { Click: { fingerprint: { id: 'xhs-close', tag: 'button' }, point: { x: 20, y: 20 } } }, state: { hash_previous: 40, hash_current: 50 }, snapshots: [], violations: [] },
  ];

  await writeFile(join(caseDir, 'trace', 'trace.jsonl'), `${entries.map(e => JSON.stringify(e)).join('\n')}\n`);

  const flowAnalysis = await analyzeFailedCaseDir(caseDir, { format: 'flow' });
  assert.equal(flowAnalysis.failed, true);
  assert.equal(flowAnalysis.failure.kind, 'violation');
  assert.equal(flowAnalysis.failure.traceIndex, 10);
  assert.equal(flowAnalysis.failure.primaryViolation.property, 'noOutreachControls');
  assert.equal(flowAnalysis.failure.primaryViolation.kind, 'Always > False');
  assert.equal(flowAnalysis.failure.primaryViolation.condition, '() => xhs.current.noOutreachControls');

  // 10 raw actions up to index 10 -> 4 denoised minimal steps:
  // click #xhs-lead-select-0, field #xhs-intent-filter="high", click #xhs-reanalyze, click #xhs-lead-select-1
  assert.equal(flowAnalysis.actions.rawCount, 10);
  assert.equal(flowAnalysis.actions.denoisedCount, 4);
  assert.equal(flowAnalysis.actions.removedByRule.dropWait, 3);
  assert.equal(flowAnalysis.actions.removedByRule.dropScroll, 1);
  assert.equal(flowAnalysis.actions.removedByRule.coalesceFieldOverwrite, 1);
  assert.equal(flowAnalysis.actions.removedByRule.dropRedundantDuplicate, 1);
  assert.deepEqual(
    flowAnalysis.actions.steps.map(s => s.id),
    ['xhs-lead-select-0', 'xhs-intent-filter', 'xhs-reanalyze', 'xhs-lead-select-1'],
  );
  assert.equal(flowAnalysis.actions.steps[1].value, 'high');
  assert.equal(flowAnalysis.actions.steps[3].waitedBefore, 2);

  assert.match(flowAnalysis.regressionCode, /instrumentedFixture\("xhs"\)/);
  assert.match(flowAnalysis.regressionCode, /document\.getElementById\("xhs-lead-select-1"\)\.click\(\)/);
  assert.match(flowAnalysis.regressionCode, /noOutreachControls/);

  const summaryMd = renderAnalysisSummary(flowAnalysis);
  assert.match(summaryMd, /noOutreachControls/);
  assert.match(summaryMd, /`10` → `4`/);

  // Verify standalone generated regression file passes `node --check` syntax validation
  const standaloneCode = generateRegressionCode(flowAnalysis, { format: 'standalone' });
  const regPath = join(tmp, 'test_regression_xhs.mjs');
  await writeFile(regPath, standaloneCode, 'utf8');
  execFileSync(process.execPath, ['--check', regPath]);

  // Verify uncaught-exception and insufficient-coverage fallback localization
  const uncaughtFailure = locateFirstFailure([
    { timestamp: 1, action: null, snapshots: [{ name: 'uncaughtExceptions', value: [] }], violations: [] },
    { timestamp: 2, action: 'Wait', snapshots: [{ name: 'uncaughtExceptions', value: [{ message: 'Boom' }] }], violations: [] },
  ]);
  assert.equal(uncaughtFailure.kind, 'uncaught-exception');
  assert.equal(uncaughtFailure.traceIndex, 1);

  const covFailure = locateFirstFailure(
    [{ timestamp: 1, action: null, snapshots: [], violations: [] }],
    { status: 'insufficient-coverage', missing: ['hitl-rejected'] },
  );
  assert.equal(covFailure.kind, 'insufficient-coverage');
  assert.deepEqual(covFailure.missing, ['hitl-rejected']);

  // Verify extractAndDenoiseActions never drops the final step even if identical to previous
  const finalKept = extractAndDenoiseActions([
    { timestamp: 1, action: { Click: { fingerprint: { id: 'btn-a' } } }, state: { hash_previous: 1, hash_current: 1 }, snapshots: [] },
    { timestamp: 2, action: { Click: { fingerprint: { id: 'btn-a' } } }, state: { hash_previous: 1, hash_current: 1 }, snapshots: [] },
  ], 1);
  assert.equal(finalKept.denoisedCount, 2);
});

// ---------------------------------------------------------------------------
// 4. .github/workflows/bombadil.yml P2 nightly + PR fast-test + summary contract
// ---------------------------------------------------------------------------
test('.github/workflows/bombadil.yml preserves PR 45s 6-matrix fast check and adds 15m-30m nightly schedule & coverage summary', async () => {
  const workflow = await readFile(resolve(REPO_ROOT, '.github/workflows/bombadil.yml'), 'utf8');

  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  schedule:\s*\n(?:\s*#.*\n)*\s*- cron:\s*['"][^'"]+['"]/m);
  assert.match(workflow, /options:\s*\[45s,\s*5m,\s*15m,\s*20m,\s*30m\]/);
  assert.match(workflow, /vars\.BOMBADIL_NIGHTLY_BUDGET\s*\|\|\s*'20m'/);
  assert.match(workflow, /--profile "\$PROFILE"/);
  assert.match(workflow, /--time "\$BUDGET"/);

  const timeoutMatch = workflow.match(/^\s*explore:\s*\n[\s\S]*?^\s*timeout-minutes:\s*(\d+)/m);
  assert.ok(timeoutMatch && Number(timeoutMatch[1]) >= 40, 'explore timeout-minutes must accommodate 30m nightly run');

  for (const [scenario, width] of [
    ['settings', 400],
    ['panel', 400],
    ['panel', 900],
    ['graph', 900],
    ['xhs', 400],
    ['marketplace', 400],
  ]) {
    assert.match(
      workflow,
      new RegExp(`scenario:\\s*${scenario},\\s*width:\\s*${width}`),
      `matrix must keep ${scenario}-${width}`,
    );
  }

  assert.match(workflow, /^  summary:/m);
  assert.match(workflow, /needs:\s*\[explore\]/);
  assert.match(workflow, /feature-map-report\.mjs/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/);
  assert.match(workflow, /actions\/download-artifact@v7/);
  assert.match(workflow, /actions\/upload-artifact@v7/);
  assert.doesNotMatch(
    workflow,
    /actions\/(?:checkout|setup-node|upload-artifact|download-artifact)@(?!v7\b)/,
    'all core GitHub actions in bombadil.yml must pin @v7',
  );
});

// ---------------------------------------------------------------------------
// 5. P1 real defect deterministic regression lock-in audit
// ---------------------------------------------------------------------------
test('P1 real defect regressions: XHS read-only panel state, TikTok global selling host, missing SKU option guard, and Shopee marketing export/close lock', async t => {
  // 5a. XHS state reader: restored leads can be filtered without any outreach controls
  const xhsDom = new JSDOM(`<!doctype html><html><body>
    <div id="msgs"><div class="msg bot" data-msg-id="a-Alpha"></div></div>
    <dialog id="xhs-lead-dialog"></dialog>
    <p id="xhs-summary">扫描 3 篇 · 入选 3 篇 · 潜在用户 3 位\n高意向 2 · 中意向 1 · 已选 0 位</p>
    <select id="xhs-intent-filter"><option value="high">高意向</option></select>
    <ul id="xhs-lead-list">
      <li class="xhs-lead"><span data-intent="high">高意向 · 91 分</span>安娜运营</li>
    </ul>
    <div id="xhs-ai-summary">离线洞察：广告投放与多SKU上架是当前高频需求</div>
  </body></html>`);
  xhsDom.window.document.getElementById('xhs-lead-dialog').open = true;
  xhsDom.window.document.getElementById('xhs-intent-filter').value = 'high';
  const readOnly = readXhs({ document: xhsDom.window.document });
  assert.equal(readOnly.noOutreachControls, true);
  assert.equal(readOnly.filterAgrees, true);
  assert.equal(readOnly.zeroExternal, true);
  assert.equal(readOnly.leadsReady, true);
  xhsDom.window.document.body.insertAdjacentHTML('beforeend', '<button id="xhs-run-outreach"></button>');
  assert.equal(readXhs({ document: xhsDom.window.document }).noOutreachControls, false);
  xhsDom.window.close();

  // 5b. workflow-context.js: seller.tiktokshopglobalselling.com recognized as tiktok-shop seller
  assert.deepEqual(
    identifyWorkflowPage('https://seller.tiktokshopglobalselling.com/product/manage'),
    { platform: 'tiktok-shop', surface: 'seller', productId: undefined, sourceUrl: undefined },
  );

  // 5c. tiktok-mx-commerce.mjs: missing SKU option throws structured Ambiguous SKU row error instead of TypeError
  const fakeUi = {
    verifyEditor: () => {},
    weightFactor: () => 1,
    lengthUnit: () => 'cm',
    wait: async fn => fn(),
    rows: () => [{ label: 'Color: Black', stock: '10', price: '100' }],
    options: () => ['Color: Black'],
    optionLabels: x => [x],
    norm: s => String(s || '').trim().toLowerCase(),
  };
  await assert.rejects(
    () => sellerNumbers(fakeUi, async () => ({ rows: fakeUi.rows() }), 'save', {
      total: 1,
      skus: [{ option: 'Color: MissingOption', stock: '5', priceMXN: '99' }],
    }),
    /Ambiguous SKU row Color: MissingOption/,
  );

  // 5d. shopee/marketing-panel.js: close blocked while working & export button double-click locked
  const url = 'https://seller.shopee.cn/portal/marketing/cmt-cb/list/campaign?source=3&cnsc_shop_id=42';
  const panelHtml = await readFile(resolve(REPO_ROOT, 'extension/sidepanel/index.html'), 'utf8');
  const panel = new JSDOM(panelHtml);
  const page = new JSDOM(`
    <article class="CampaignGridItemWrapper---itemWrapper--1">
      <img src="/banner.png" alt="11.25 Weekly Mega Sale">
      <div class="CampaignGridItemWrapper---exhibition--1">
        <p>平台大促</p><p>11.25 Weekly Mega Sale</p>
        <span>活动时间</span><span>2026年11月23日 01:00</span>
      </div>
    </article>`, { url, runScripts: 'outside-only' });
  const { document } = panel.window;
  const byId = id => document.getElementById('shopee-marketing-' + id);
  byId('dialog').showModal = function () { this.open = true; };
  byId('dialog').close = function () { this.open = false; };
  page.window.HTMLElement.prototype.getClientRects = () => [{}];
  const tab = { id: 19, windowId: 7, url, title: 'Shopee 官方活动' };
  const oldDoc = globalThis.document;
  const oldChrome = globalThis.chrome;
  let resolveCollect = null;
  let resolveExportTab = null;
  let gateExportTab = false;
  let collectCount = 0;
  globalThis.document = document;
  globalThis.chrome = {
    permissions: { contains: async () => true },
    tabs: { get: async () => tab },
    scripting: {
      executeScript: async ({ func, args }) => {
        collectCount += 1;
        if (collectCount === 1) {
          await new Promise(ok => { resolveCollect = ok; });
        }
        return [{
          frameId: 0,
          documentId: 'shop',
          result: page.window.eval(`(${func.toString()})`)(...args),
        }];
      },
    },
  };
  t.after(() => {
    globalThis.chrome = oldChrome;
    globalThis.document = oldDoc;
    panel.window.close();
    page.window.close();
  });

  const downloads = [];
  const open = bindShopeeMarketingPanel({
    getTargetTab: async () => {
      if (gateExportTab) {
        await new Promise(ok => { resolveExportTab = ok; });
      }
      return tab;
    },
    getSettings: async () => ({}),
    isAgentBusy: () => false,
    downloadText: (...args) => downloads.push(args),
  });

  assert.equal(await open({ mode: 'campaign-data' }), true);
  const dialog = byId('dialog');
  assert.equal(dialog.open, true);
  byId('translate').checked = false;
  byId('all-pages').checked = false;
  byId('read').click();
  await new Promise(ok => setTimeout(ok, 20));
  byId('close').click();
  assert.equal(dialog.open, true, 'close button must not close dialog while collection is running');
  resolveCollect?.();
  await new Promise(ok => setTimeout(ok, 30));

  const jsonBtn = byId('json');
  assert.equal(jsonBtn.disabled, false);
  gateExportTab = true;
  jsonBtn.click();
  jsonBtn.click();
  assert.equal(jsonBtn.disabled, true, 'export button must disable while exporting');
  resolveExportTab?.();
  await new Promise(ok => setTimeout(ok, 20));
  assert.equal(downloads.length, 1, 'rapid double-click on export must download strictly once');
});
