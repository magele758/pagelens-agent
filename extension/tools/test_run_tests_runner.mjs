import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import {
  discoverExtensionTests,
  formatFailureLines,
  parseRunnerArgs,
  runTests,
} from '../../scripts/run-tests.mjs';

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pagelens-test-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(relativePath, contents = '') {
      const file = join(root, relativePath);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
      return file;
    },
  };
}

test('discovers test names recursively under each extension test root', (t) => {
  const fixture = makeFixture(t);
  const expectedPaths = [
    'extension/flows/shopee/campaign-data/test_campaign_data.mjs',
    'extension/flows/xiaohongshu/test-leads.js',
    'extension/integrations/cross-border/worker.test.js',
    'extension/tools/nested/test_agent_inbox.mjs',
    'extension/tools/setup.test.mjs',
    'extension/tools/test_runner.mjs',
  ];
  for (const file of [...expectedPaths].reverse()) fixture.write(file);

  for (const file of [
    'extension/tools/node_modules/dependency/skipped.test.js',
    'extension/flows/xiaohongshu/vendor/skipped.test.mjs',
    'extension/integrations/cross-border/vendor/test_skipped.js',
    'extension/integrations/cross-border/worker.spec.js',
    'extension/sidepanel/test_ignored.mjs',
  ]) fixture.write(file);

  assert.deepEqual(discoverExtensionTests(join(fixture.root, 'extension')),
    expectedPaths.map((file) => join(fixture.root, file)));
});

test('parses job options, environment defaults, and path filters', () => {
  assert.equal(parseRunnerArgs(['--jobs', '2'], {}).jobs, 2);
  assert.equal(parseRunnerArgs(['--jobs=3'], {}).jobs, 3);
  assert.equal(parseRunnerArgs(['-j', '4'], {}).jobs, 4);
  assert.equal(parseRunnerArgs([], { PAGELENS_TEST_JOBS: '3' }).jobs, 3);
  assert.equal(parseRunnerArgs(['--jobs', '1'], { PAGELENS_TEST_JOBS: '3' }).jobs, 1);
  assert.equal(parseRunnerArgs(['--jobs=-4'], {}).jobs, 1);
  assert.equal(parseRunnerArgs(['--jobs=invalid'], { PAGELENS_TEST_JOBS: '3' }).jobs, 3);
  assert.equal(parseRunnerArgs([], { PAGELENS_TEST_TIMEOUT_MS: '2500' }).timeoutMs, 2500);
  const missingValue = parseRunnerArgs(['--jobs', String.raw`shopee\campaign-data`], { PAGELENS_TEST_JOBS: '3' });
  assert.equal(missingValue.jobs, 3);
  assert.deepEqual(missingValue.filters, ['shopee/campaign-data']);
  const filters = ['xiaohongshu', 'test_agent_inbox', 'shopee/campaign-data', 'cross-border', 'worker.test.js'];
  const parsed = parseRunnerArgs(['--quick', ...filters, '--jobs', '2'], {});
  assert.equal(parsed.jobs, 2);
  assert.deepEqual(parsed.filters, filters);
});

test('runs overlapping files with two jobs and starts the next file after a slot frees up', async (t) => {
  const fixture = makeFixture(t);
  const pair = ['first', 'second'];
  const files = pair.map((name, index) => fixture.write(`test_${name}.mjs`, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    writeFileSync(new URL('./${name}.started', import.meta.url), '');
    while (!existsSync(new URL('./${pair[1 - index]}.started', import.meta.url))) await setTimeout(10);
    writeFileSync(new URL('./${name}.finished', import.meta.url), '');
  `));
  files.push(fixture.write('test_third.mjs', `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    const finished = ['first', 'second'].some((name) =>
      existsSync(new URL('./' + name + '.finished', import.meta.url)));
    assert.ok(finished, 'a slot must be available before the third child runs');
  `));

  const lines = [];
  const result = await runTests(files, { jobs: 2, timeoutMs: 5_000, write: (line) => lines.push(line) });
  const output = stripVTControlCharacters(lines.join('\n'));
  assert.equal(result.exitCode, 0, output);
  assert.equal(result.passed, 3);
  assert.equal(result.failed, 0);
  for (const name of [...pair, 'third']) assert.match(output, new RegExp(`  RUN   test_${name} \\.\\.\\. PASS`));
});

test('waits for the current child before starting the next when jobs is one', async (t) => {
  const fixture = makeFixture(t);
  const first = fixture.write('test_first.mjs', `
    import { writeFileSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    await setTimeout(100);
    writeFileSync(new URL('./first.finished', import.meta.url), '');
  `);
  const second = fixture.write('test_second.mjs', `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    assert.ok(existsSync(new URL('./first.finished', import.meta.url)));
  `);
  const result = await runTests([first, second], { jobs: 1, write() {} });
  assert.equal(result.passed, 2, JSON.stringify(result.failures));
});

test('reports sorted failures, disambiguates labels, and preserves child diagnostics', async (t) => {
  const fixture = makeFixture(t);
  const extensionDir = join(fixture.root, 'extension');
  const first = fixture.write('extension/tools/a/sample.test.mjs', `
    console.log('stdout: named test started');
    for (let n = 1; n <= 12; n++) console.error('stderr line ' + n);
    throw new Error('named test failed');
  `);
  const second = fixture.write('extension/tools/z/sample.test.mjs', 'process.exitCode = 3;');
  const lines = [];
  const result = await runTests([second, first], { extensionDir, jobs: 2, write: (line) => lines.push(line) });
  const output = stripVTControlCharacters(lines.join('\n'));
  assert.equal(result.exitCode, 1);
  assert.equal(result.passed, 0);
  assert.equal(result.failed, 2);
  assert.equal(result.failures.length, 2);
  assert.match(output, /Failures:[\s\S]*✗ tools\/a\/sample\.test[\s\S]*✗ tools\/z\/sample\.test/);
  assert.match(output, /stdout: named test started/);
  assert.match(output, /stderr line 1\n/);
  assert.match(output, /stderr line 12\n/);
  assert.match(output, /sample\.test\.mjs:\d+:\d+/);
});

test('kills a child that exceeds the per-file timeout', async (t) => {
  const fixture = makeFixture(t);
  const file = fixture.write('test_timeout.mjs', 'setInterval(() => {}, 1_000);');
  const lines = [];
  const result = await runTests([file], { jobs: 1, timeoutMs: 250, write: (line) => lines.push(line) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.failed, 1);
  assert.match(lines.join('\n'), /Timeout after 250 ms/);
});

test('formats at most 40 non-empty lines and 8,000 characters', () => {
  const diagnostic = ['named test starts', '', '  ', ...Array.from({ length: 12 }, (_, i) => `line ${i}`),
    '    at file:///fixture/test_child.mjs:14:9', ''].join('\r\n');
  const lines = formatFailureLines(diagnostic);
  assert.ok(lines.length > 8);
  assert.equal(lines[0], 'named test starts');
  assert.ok(lines.includes('    at file:///fixture/test_child.mjs:14:9'));
  assert.ok(lines.every((line) => line.trim()));

  const manyLines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
  manyLines[30] = 'not ok 1 - middle failure';
  manyLines[31] = '    at file:///fixture/test_child.mjs:14:9';
  const clipped = formatFailureLines(manyLines.join('\n'));
  assert.ok(clipped.length <= 40);
  assert.ok(clipped.includes(manyLines[30]));
  assert.ok(clipped.includes(manyLines[31]));
  assert.ok(formatFailureLines('x'.repeat(12_000)).join('\n').length <= 8_000);
});

test('CLI filters on extension-relative paths and exits nonzero for failures', (t) => {
  const fixture = makeFixture(t);
  const cli = fixture.write('scripts/run-tests.mjs');
  copyFileSync(new URL('../../scripts/run-tests.mjs', import.meta.url), cli);
  fixture.write('extension/flows/shopee/campaign-data/test_campaign.mjs');
  fixture.write('extension/integrations/cross-border/worker.test.js', 'throw new Error("fixture failure");');
  fixture.write('extension/tools/test_unselected.mjs');

  const result = spawnSync(process.execPath, [cli, '--quick', '--jobs=2', 'shopee/campaign-data', 'worker.test.js'],
    { encoding: 'utf8', timeout: 10_000, env: { ...process.env, PAGELENS_TEST_TIMEOUT_MS: '5000' } });
  assert.ifError(result.error);
  const output = stripVTControlCharacters(result.stdout);
  assert.equal(result.status, 1, `${output}\n${result.stderr}`);
  assert.match(output, /  RUN   test_campaign \.\.\. PASS/);
  assert.match(output, /  RUN   worker.test \.\.\. FAIL/);
  assert.match(output, /1 passed, 1 failed/);
  assert.doesNotMatch(output, /test_unselected/);
});

test('runTests fails closed when no tests match', async () => {
  const lines = [];
  const result = await runTests([], { write: (line) => lines.push(line) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.passed, 0);
  assert.equal(result.failed, 0);
  assert.match(lines.join('\n'), /no matching tests/);
});
