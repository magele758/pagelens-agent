import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverRepoSuiteTests, isTestFileName } from '../../scripts/run-repo-tests.mjs';
import { discoverExtensionTests } from '../../scripts/run-tests.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const extensionDir = resolve(repoRoot, 'extension');
const extensionVendorDir = resolve(extensionDir, 'vendor');

function repoPath(file) {
  return relative(repoRoot, file).split(sep).join('/');
}

function findRepositoryTests(directory) {
  const files = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = resolve(directory, entry.name);
    if (path === extensionVendorDir) continue;

    if (entry.isDirectory()) {
      files.push(...findRepositoryTests(path));
    } else if (entry.isFile() && isTestFileName(entry.name)) {
      files.push(repoPath(path));
    }
  }

  return files;
}

function readWorkflow(name) {
  return readFileSync(resolve(repoRoot, '.github/workflows', name), 'utf8');
}

function splitNpmScriptCommands(script) {
  return String(script ?? '')
    .split(/\s*(?:&&|;)\s*/)
    .map(command => command.trim())
    .filter(Boolean);
}

function isFullExtensionSuiteCommand(command) {
  const tokens = command.split(/\s+/);
  if (tokens[0] !== 'node' || tokens[1] !== 'scripts/run-tests.mjs') return false;

  for (let index = 2; index < tokens.length; index++) {
    const arg = tokens[index];
    if (arg === '--jobs' || arg === '-j') {
      index += 1;
      continue;
    }
    if (arg.startsWith('--jobs=')) continue;
    return false;
  }
  return true;
}

function scriptRunsFullExtensionSuite(script) {
  return splitNpmScriptCommands(script).some(isFullExtensionSuiteCommand);
}

test('every repository test file is discovered by a CI test runner', () => {
  const covered = new Set([
    ...discoverExtensionTests(extensionDir).map(repoPath),
    ...discoverRepoSuiteTests(repoRoot, 'all'),
  ]);
  const uncovered = findRepositoryTests(repoRoot).filter(file => !covered.has(file)).sort();

  assert.equal(uncovered.length, 0, `Test files missing from CI:\n${uncovered.join('\n')}`);
});

test('the test workflow runs all suites, checks the bundle and audit, and can run on demand', () => {
  const workflow = readWorkflow('test.yml');
  const commands = new Set(Array.from(
    workflow.matchAll(/^[ \t]+(?:-[ \t]+)?run:[ \t]+([^\r\n]+)$/gm),
    ([, command]) => command.replace(/[ \t]+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2'),
  ));
  for (const command of [
    'npm test',
    'git diff --exit-code extension/vendor/agent-loop-mini.mjs',
    'npm audit --audit-level=high',
  ]) {
    assert.ok(commands.has(command), `test.yml must run ${command}`);
  }

  const { scripts } = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  const extensionNodeCommand = 'node scripts/run-tests.mjs';
  if (!commands.has(extensionNodeCommand)) {
    assert.ok(commands.has('npm test'), 'test.yml must run npm test or node scripts/run-tests.mjs');
    assert.ok(
      scriptRunsFullExtensionSuite(scripts?.test),
      'package.json must run the full extension suite via node scripts/run-tests.mjs',
    );
  }
  for (const suite of ['tools', 'native']) {
    const script = `test:${suite}`;
    const nodeCommand = `node scripts/run-repo-tests.mjs --suite ${suite}`;
    if (commands.has(nodeCommand)) continue;

    const npmCommand = `npm run ${script}`;
    assert.ok(commands.has(npmCommand), `test.yml must run ${npmCommand} or ${nodeCommand}`);
    assert.equal(scripts?.[script], nodeCommand, `package.json must run the full ${suite} suite`);
  }
  assert.match(workflow, /^  workflow_dispatch:/m, 'test.yml must support workflow_dispatch');
});

for (const name of ['test.yml', 'bombadil.yml']) {
  test(`${name} declares workflow concurrency and avoids deprecated actions`, () => {
    const workflow = readWorkflow(name);
    assert.match(workflow, /^concurrency:/m, `${name} must declare workflow concurrency`);
    assert.doesNotMatch(workflow,
      /^[ \t]+(?:-[ \t]+)?uses:[ \t]+['"]?actions\/(?:checkout|setup-node|upload-artifact)@v4\b/m,
      `${name} must avoid deprecated checkout, setup-node, and upload-artifact v4 actions`);
  });
}
