import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverRepoSuiteTests, isTestFileName } from '../../scripts/run-repo-tests.mjs';
import { discoverExtensionTests, parseRunnerArgs } from '../../scripts/run-tests.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const extensionDir = resolve(repoRoot, 'extension');
const extensionVendorDir = resolve(extensionDir, 'vendor');
const prCancelInProgress = "cancel-in-progress: ${{ github.event_name == 'pull_request' }}";
const prConcurrencyGroup = 'group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}';
const requiredNode24Actions = {
  'test.yml': ['actions/checkout@v7', 'actions/setup-node@v7'],
  'bombadil.yml': ['actions/checkout@v7', 'actions/setup-node@v7', 'actions/upload-artifact@v7'],
};
const workflowJobs = {
  'test.yml': 'unit-tests',
  'bombadil.yml': 'explore',
};

function repoPath(file) {
  return relative(repoRoot, file).split(sep).join('/');
}

function isCoverageTestFileName(name) {
  return /^test[_-].*\.(?:mjs|js)$/.test(name) || /\.test\.(?:mjs|js)$/.test(name);
}

function findRepositoryTests(directory) {
  const files = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = resolve(directory, entry.name);
    if (path === extensionVendorDir) continue;

    if (entry.isDirectory()) {
      files.push(...findRepositoryTests(path));
    } else if (entry.isFile() && isCoverageTestFileName(entry.name)) {
      files.push(repoPath(path));
    }
  }

  return files;
}

function readWorkflow(name) {
  return readFileSync(resolve(repoRoot, '.github/workflows', name), 'utf8');
}

function unquote(value) {
  return value.replace(/[ \t]+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
}

function parseWorkflowSteps(workflow) {
  const lines = workflow.split(/\r?\n/);
  const steps = [];

  for (let index = 0; index < lines.length; index++) {
    const start = lines[index].match(/^(\s+)-\s+/);
    if (!start) continue;

    const indent = start[1].length;
    const block = [lines[index]];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const next = lines[cursor];
      if (next.trim() === '') {
        block.push(next);
        cursor++;
        continue;
      }
      const nextIndent = next.match(/^(\s*)/)[1].length;
      if (nextIndent <= indent) break;
      block.push(next);
      cursor++;
    }

    const text = block.join('\n');
    if (!/(?:^|\n)[ \t]*(?:-[ \t]+)?(?:run|uses|if|name):/m.test(text)) continue;

    const run = text.match(/^[ \t]+(?:-[ \t]+)?run:[ \t]+([^\r\n]+)$/m);
    const condition = text.match(/^[ \t]+(?:-[ \t]+)?if:[ \t]+([^\r\n]+)$/m);
    steps.push({
      run: run ? unquote(run[1]) : null,
      if: condition ? unquote(condition[1]) : null,
    });
    index = cursor - 1;
  }

  return steps;
}

function parseNeeds(lines) {
  const needs = [];
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^    needs:\s*(.*)$/);
    if (!match) continue;

    const rest = match[1].trim();
    if (!rest) {
      for (let cursor = index + 1; cursor < lines.length; cursor++) {
        if (lines[cursor].trim() === '') continue;
        const item = lines[cursor].match(/^(\s+)-\s+(.+)$/);
        if (!item || item[1].length < 4) break;
        needs.push(unquote(item[2]));
      }
    } else if (rest.startsWith('[')) {
      needs.push(...rest.replace(/^\[|\]$/g, '').split(',').map(value => unquote(value.trim())).filter(Boolean));
    } else {
      needs.push(unquote(rest));
    }
  }
  return needs;
}

function parseWorkflowJobs(workflow) {
  const lines = workflow.split(/\r?\n/);
  const jobsIndex = lines.findIndex(line => line === 'jobs:');
  if (jobsIndex < 0) return [];

  const jobs = [];
  let current = null;
  for (let index = jobsIndex + 1; index < lines.length; index++) {
    const line = lines[index];
    const jobStart = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (jobStart) {
      if (current) jobs.push(current);
      current = { name: jobStart[1], if: null, needs: [], lines: [line] };
      continue;
    }
    if (!current) continue;
    if (/^[^ \t]/.test(line) && line.trim() !== '') break;
    current.lines.push(line);
    if (current.if == null && /^    if:/.test(line)) {
      current.if = unquote(line.replace(/^    if:\s*/, ''));
    }
  }
  if (current) jobs.push(current);

  for (const job of jobs) {
    job.needs = parseNeeds(job.lines);
    job.steps = parseWorkflowSteps(job.lines.join('\n'));
  }
  return jobs;
}

function jobRunsOnPullRequests(job, jobsByName, visiting = new Set(), memo = new Map()) {
  if (!job) return false;
  if (memo.has(job.name)) return memo.get(job.name);
  if (job.if != null || visiting.has(job.name)) {
    memo.set(job.name, false);
    return false;
  }

  visiting.add(job.name);
  const runs = job.needs.every(name => jobRunsOnPullRequests(jobsByName.get(name), jobsByName, visiting, memo));
  visiting.delete(job.name);
  memo.set(job.name, runs);
  return runs;
}

function pullRequestJobs(workflow) {
  const jobs = parseWorkflowJobs(workflow);
  const jobsByName = new Map(jobs.map(job => [job.name, job]));
  const memo = new Map();
  return jobs.filter(job => jobRunsOnPullRequests(job, jobsByName, new Set(), memo));
}

function parsePullRequestBlock(workflow) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex(line => line === '  pull_request:');
  if (start < 0) return null;

  const block = [];
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim() === '') continue;
    if (/^  \S/.test(line) || /^[^ \t]/.test(line)) break;
    block.push(line);
  }
  return block;
}

function parseYamlStringList(block, key) {
  const values = [];
  let inList = false;
  for (const line of block) {
    const inline = line.match(new RegExp(`^    ${key}:\\s*(.*)$`));
    if (inline) {
      const rest = inline[1].trim();
      if (!rest) {
        inList = true;
        continue;
      }
      if (rest.startsWith('[')) {
        return rest.replace(/^\[|\]$/g, '').split(',').map(value => unquote(value.trim())).filter(Boolean);
      }
      return [unquote(rest)];
    }
    if (inList) {
      const item = line.match(/^(\s+)-\s+(.+)$/);
      if (!item || item[1].length < 4) break;
      values.push(unquote(item[2]));
    }
  }
  return inList ? values : undefined;
}

function parsePullRequestTypes(workflow) {
  const block = parsePullRequestBlock(workflow);
  if (block == null) return null;
  return parseYamlStringList(block, 'types');
}

function assertPullRequestTargetsRequiredBranches(workflow, name) {
  const block = parsePullRequestBlock(workflow);
  assert.notEqual(block, null, `${name} must run on pull_request`);
  const ignored = parseYamlStringList(block, 'branches-ignore');
  assert.equal(ignored, undefined, `${name} must not ignore pull request target branches`);
  const branches = parseYamlStringList(block, 'branches');
  if (branches !== undefined) {
    assert.equal(
      branches.some(branch => branch.startsWith('!')),
      false,
      `${name} pull_request branches must not exclude required targets`,
    );
    for (const branch of ['main', 'codex/pagelens-*']) {
      assert.ok(branches.includes(branch), `${name} pull_request branches must include ${branch}`);
    }
  }
  assert.equal(parseYamlStringList(block, 'paths'), undefined, `${name} must run for tools and native pull requests`);
  assert.equal(parseYamlStringList(block, 'paths-ignore'), undefined, `${name} must not ignore pull request paths`);
}

function assertPullRequestRunsOnUpdates(workflow, name) {
  const types = parsePullRequestTypes(workflow);
  assert.notEqual(types, null, `${name} must run on pull_request`);
  if (types === undefined) return;
  for (const type of ['opened', 'synchronize', 'reopened']) {
    assert.ok(types.includes(type), `${name} pull_request types must include ${type}`);
  }
}

function isShellExit(command) {
  return /^(?:exit|return)(?:\s|$)/.test(command);
}

function isFullExtensionSuiteCommand(command) {
  const tokens = command.split(/\s+/);
  if (tokens[0] !== 'node' || tokens[1] !== 'scripts/run-tests.mjs') return false;
  return parseRunnerArgs(tokens.slice(2), {}).filters.length === 0;
}

function isAlwaysSuccessfulPrefix(command) {
  return command === 'node scripts/bundle-agent-loop.mjs';
}

function statementRunsFullExtensionSuite(statement) {
  for (const command of statement.split('&&').map(part => part.trim()).filter(Boolean)) {
    if (isShellExit(command)) return false;
    if (isFullExtensionSuiteCommand(command)) return true;
    if (!isAlwaysSuccessfulPrefix(command)) return false;
  }
  return false;
}

function scriptRunsFullExtensionSuite(script) {
  const text = String(script ?? '');
  if (text.includes('||') || text.includes('$')) return false;
  if (/(?:^|[\s;|&])(?:if|then|elif|else|fi|case|esac|exec|set)\b/.test(text)) return false;
  if (/(?:^|[\s;|&])(?:\[|test)\b/.test(text)) return false;
  if (/\bGITHUB_ACTIONS\b|\bCI\b/.test(text)) return false;

  const statements = text
    .split(/\r?\n|;/)
    .map(statement => statement.trim())
    .filter(Boolean);
  for (const statement of statements) {
    const commands = statement.split('&&').map(part => part.trim()).filter(Boolean);
    if (commands.some(isShellExit)) return false;
    if (statementRunsFullExtensionSuite(statement)) return true;
  }
  return false;
}

function assertBundleCheckAfterExtensionTests(jobs) {
  const bundleCommand = 'git diff --exit-code extension/vendor/agent-loop-mini.mjs';
  for (const job of jobs) {
    const bundleAt = job.steps.findIndex(step => step.run === bundleCommand && step.if == null);
    if (bundleAt < 0) continue;
    const testAt = job.steps.findIndex(step => step.run === 'npm test' && step.if == null);
    assert.ok(
      testAt >= 0 && testAt < bundleAt,
      'bundle check must run after npm test regenerates the bundle',
    );
  }
}

function jobHasCondition(workflow, jobName) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex(line => line === `  ${jobName}:`);
  if (start < 0) return true;

  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim() === '') continue;
    if (/^  \S/.test(line)) break;
    if (/^    if:/.test(line)) return true;
  }
  return false;
}

function assertUnconditionalCommand(jobs, command) {
  const matches = jobs.flatMap(job => job.steps.filter(step => step.run === command));
  assert.ok(matches.length > 0, `test.yml must run ${command} in a pull request job`);
  assert.ok(
    matches.some(step => step.if == null),
    `test.yml must run ${command} on every event, including pull requests`,
  );
}

test('every repository test file is discovered by a CI test runner', () => {
  const inventory = findRepositoryTests(repoRoot);
  for (const file of inventory) {
    const name = file.split('/').pop();
    assert.equal(isTestFileName(name), true, `runner matcher must include ${file}`);
  }
  assert.equal(isTestFileName('temu-account-store.test.mjs'), true, 'runner matcher must keep .test.mjs files');
  assert.equal(isCoverageTestFileName('temu-account-store.test.mjs'), true);
  assert.equal(scriptRunsFullExtensionSuite('exit 0; node scripts/run-tests.mjs'), false);
  assert.equal(scriptRunsFullExtensionSuite('node scripts/bundle-agent-loop.mjs && node scripts/run-tests.mjs'), true);

  const extensionCovered = discoverExtensionTests(extensionDir).map(repoPath);
  const toolsCovered = discoverRepoSuiteTests(repoRoot, 'tools');
  const nativeCovered = discoverRepoSuiteTests(repoRoot, 'native');
  const allRepoCovered = discoverRepoSuiteTests(repoRoot, 'all');

  assert.ok(extensionCovered.length > 0, 'extension test discovery must not be empty');
  assert.ok(toolsCovered.length > 0, 'tools suite discovery must not be empty');
  assert.ok(nativeCovered.length > 0, 'native suite discovery must not be empty');
  assert.deepEqual(
    allRepoCovered,
    [...toolsCovered, ...nativeCovered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    'all suite discovery must equal sorted tools + native suites',
  );

  const toolsSet = new Set(toolsCovered);
  const nativeSet = new Set(nativeCovered);
  const uncoveredTools = inventory.filter(file => file.startsWith('tools/') && !toolsSet.has(file));
  const uncoveredNative = inventory.filter(file => file.startsWith('native/') && !nativeSet.has(file));
  assert.equal(uncoveredTools.length, 0, `Tools test files missing from --suite tools:\n${uncoveredTools.join('\n')}`);
  assert.equal(uncoveredNative.length, 0, `Native test files missing from --suite native:\n${uncoveredNative.join('\n')}`);

  const covered = new Set([...extensionCovered, ...toolsCovered, ...nativeCovered]);
  const uncovered = inventory.filter(file => !covered.has(file)).sort();

  assert.equal(uncovered.length, 0, `Test files missing from CI:\n${uncovered.join('\n')}`);
});

test('the test workflow runs all suites, checks the bundle and audit, and can run on demand', () => {
  const workflow = readWorkflow('test.yml');
  const jobs = pullRequestJobs(workflow);
  for (const command of [
    'node extension/tools/test_ci_coverage.mjs',
    'npm test',
    'git diff --exit-code extension/vendor/agent-loop-mini.mjs',
    'npm audit --audit-level=high',
  ]) {
    assertUnconditionalCommand(jobs, command);
  }

  const { scripts } = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  const extensionNodeCommand = 'node scripts/run-tests.mjs';
  const runsExtensionNode = jobs.some(job => job.steps.some(step => step.run === extensionNodeCommand && step.if == null));
  if (!runsExtensionNode) {
    assertUnconditionalCommand(jobs, 'npm test');
    assert.ok(
      scriptRunsFullExtensionSuite(scripts?.test),
      'package.json must run the full extension suite via node scripts/run-tests.mjs',
    );
  }
  for (const suite of ['tools', 'native']) {
    const script = `test:${suite}`;
    const nodeCommand = `node scripts/run-repo-tests.mjs --suite ${suite}`;
    if (jobs.some(job => job.steps.some(step => step.run === nodeCommand && step.if == null))) continue;

    const npmCommand = `npm run ${script}`;
    assertUnconditionalCommand(jobs, npmCommand);
    assert.equal(scripts?.[script], nodeCommand, `package.json must run the full ${suite} suite`);
  }
  assertBundleCheckAfterExtensionTests(jobs);
  assert.match(workflow, /^  pull_request:/m, 'test.yml must run on pull_request');
  assertPullRequestRunsOnUpdates(workflow, 'test.yml');
  assertPullRequestTargetsRequiredBranches(workflow, 'test.yml');
  assert.match(workflow, /^  workflow_dispatch:/m, 'test.yml must support workflow_dispatch');
  assert.equal(jobHasCondition(workflow, 'unit-tests'), false, 'unit-tests must run on pull requests');
});

for (const name of ['test.yml', 'bombadil.yml']) {
  test(`${name} declares workflow concurrency and avoids deprecated actions`, () => {
    const workflow = readWorkflow(name);
    assert.match(workflow, /^  pull_request:/m, `${name} must run on pull_request`);
    assertPullRequestRunsOnUpdates(workflow, name);
    assert.match(workflow, /^concurrency:/m, `${name} must declare workflow concurrency`);
    assert.match(
      workflow,
      new RegExp(`^[ \\t]+${prConcurrencyGroup.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'),
      `${name} must group superseded pull request runs together`,
    );
    assert.doesNotMatch(workflow, /github\.run_id|github\.run_number/, `${name} must not isolate concurrency by run id`);
    assert.match(
      workflow,
      new RegExp(`^[ \\t]+${prCancelInProgress.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'),
      `${name} must cancel superseded pull request runs`,
    );
    assert.equal(jobHasCondition(workflow, workflowJobs[name]), false, `${name} jobs must run on pull requests`);
    for (const action of requiredNode24Actions[name]) {
      assert.match(
        workflow,
        new RegExp(`^[ \\t]+(?:-[ \\t]+)?uses:[ \\t]+['"]?${action.replace('/', '\\/')}\\b`, 'm'),
        `${name} must use ${action}`,
      );
    }
    assert.doesNotMatch(workflow,
      /^[ \t]+(?:-[ \t]+)?uses:[ \t]+['"]?actions\/(?:checkout|setup-node|upload-artifact)@(?!v7\b)\S+/m,
      `${name} must use Node 24 checkout, setup-node, and upload-artifact actions`);
  });
}
