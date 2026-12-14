#!/usr/bin/env node
/**
 * Discover and run PageLens repo suites under tools/ and native/.
 *
 *   node scripts/run-repo-tests.mjs
 *   node scripts/run-repo-tests.mjs --suite tools
 *   node scripts/run-repo-tests.mjs --suite native --jobs 1
 *   node scripts/run-repo-tests.mjs --list
 *   node scripts/run-repo-tests.mjs window-close
 *
 * Native tests default to one job because they bind sockets and spawn hosts.
 * Tools tests default to min(4, available parallelism). Per-file timeout is
 * 90s unless PAGELENS_REPO_TEST_TIMEOUT_MS is set.
 */
import { execFile } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_TEST_TIMEOUT_MS = 90_000;
export const REPO_TEST_MAX_BUFFER = 10 * 1024 * 1024;
export const REPO_TEST_FAILURE_LINES = 40;

const SUITES = new Set(['tools', 'native', 'all']);

export function isTestFileName(name) {
  return /^test[_-].*\.(?:mjs|js)$/.test(name) || /\.test\.(?:mjs|js)$/.test(name);
}

export function defaultRepoTestJobs(suite) {
  if (suite === 'native') return 1;
  return Math.min(4, Math.max(1, availableParallelism()));
}

function defaultRepoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function readDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EACCES') return [];
    throw err;
  }
}

function collectSuite(root, suiteDir) {
  const found = [];
  const stack = [join(root, suiteDir)];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readDir(dir)) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entry.isFile() && isTestFileName(entry.name)) {
        found.push(relative(root, full).split(sep).join('/'));
      }
    }
  }
  return found;
}

export function discoverRepoSuiteTests(repoRoot, suite = 'all') {
  if (!SUITES.has(suite)) {
    throw new Error(`Unknown suite "${suite}". Expected tools, native, or all.`);
  }
  const root = resolve(repoRoot);
  const dirs = suite === 'all' ? ['native', 'tools'] : [suite];
  const found = dirs.flatMap(dir => collectSuite(root, dir));
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return found;
}

function resolveTimeout(override) {
  if (override != null) {
    const value = Number(override);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error('timeoutMs must be a positive integer');
    }
    return value;
  }
  const raw = process.env.PAGELENS_REPO_TEST_TIMEOUT_MS;
  if (raw == null || raw === '') return REPO_TEST_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('PAGELENS_REPO_TEST_TIMEOUT_MS must be a positive integer');
  }
  return value;
}

function positiveJobs(value, label) {
  const jobs = Number(value);
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return jobs;
}

export function parseRepoTestArgs(argv) {
  const filters = [];
  let suite = 'all';
  let list = false;
  let jobs = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') {
      list = true;
      continue;
    }
    if (arg === '--suite' || arg.startsWith('--suite=')) {
      const value = arg === '--suite' ? argv[++i] : arg.slice('--suite='.length);
      if (!value || value.startsWith('--')) throw new Error('--suite requires tools, native, or all');
      if (!SUITES.has(value)) throw new Error(`Unknown suite "${value}". Expected tools, native, or all.`);
      suite = value;
      continue;
    }
    if (arg === '--jobs' || arg.startsWith('--jobs=')) {
      const value = arg === '--jobs' ? argv[++i] : arg.slice('--jobs='.length);
      if (value == null || value === '' || String(value).startsWith('--')) {
        throw new Error('--jobs requires a positive integer');
      }
      jobs = positiveJobs(value, '--jobs');
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    filters.push(arg);
  }
  return { suite, list, jobs, filters };
}

function runFile(file, cwd, timeoutMs) {
  return new Promise(resolveResult => {
    execFile(process.execPath, [file], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: REPO_TEST_MAX_BUFFER,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      const out = typeof stdout === 'string' ? stdout : '';
      const errorOutput = typeof stderr === 'string' ? stderr : '';
      if (!err) {
        resolveResult({
          ok: true,
          code: 0,
          stdout: out,
          stderr: errorOutput,
          signal: '',
          message: '',
          timedOut: false,
        });
        return;
      }
      resolveResult({
        ok: false,
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: out || (typeof err.stdout === 'string' ? err.stdout : ''),
        stderr: errorOutput || (typeof err.stderr === 'string' ? err.stderr : ''),
        signal: err.signal || '',
        message: err.message || '',
        timedOut: Boolean(err.killed && err.signal === 'SIGTERM'),
      });
    });
  });
}

function diagnosticLines(result, timeoutMs) {
  const lines = `${result.stdout}\n${result.stderr}`
    .split(/\r?\n/)
    .filter(line => line.trim() !== '');
  if (result.timedOut) lines.push(`TIMEOUT after ${timeoutMs}ms`);
  else if (result.signal) lines.push(`Terminated: ${result.signal}`);
  else if (!lines.length && result.message) lines.push(result.message.split('\n')[0]);
  if (lines.length > REPO_TEST_FAILURE_LINES) return lines.slice(-REPO_TEST_FAILURE_LINES);
  return lines;
}

function createWriter(stream) {
  let chain = Promise.resolve();
  return {
    write(text) {
      if (!text) return chain;
      chain = chain.then(() => new Promise(done => {
        stream.write(text, () => done());
      }));
      return chain;
    },
    flush() {
      return chain;
    },
  };
}

function groupsFor(files, suite, jobs) {
  if (jobs != null) return [{ files, jobs: positiveJobs(jobs, '--jobs') }];
  if (suite === 'tools') return [{ files, jobs: defaultRepoTestJobs('tools') }];
  if (suite === 'native') return [{ files, jobs: 1 }];
  const tools = files.filter(file => file.startsWith('tools/'));
  const native = files.filter(file => file.startsWith('native/'));
  const other = files.filter(file => !file.startsWith('tools/') && !file.startsWith('native/'));
  return [
    tools.length ? { files: tools, jobs: defaultRepoTestJobs('tools') } : null,
    native.length ? { files: native, jobs: 1 } : null,
    other.length ? { files: other, jobs: 1 } : null,
  ].filter(Boolean);
}

async function runPool(files, jobs, runOne) {
  const results = new Array(files.length);
  let cursor = 0;
  const workers = Math.min(jobs, files.length);
  async function worker() {
    while (cursor < files.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await runOne(files[index]);
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

export async function runSuiteTests(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot());
  const suite = options.suite ?? 'all';
  const filters = options.filters ?? [];
  const list = Boolean(options.list);
  const stdout = options.stdout ?? process.stdout;
  const timeoutMs = resolveTimeout(options.timeoutMs);
  const files = discoverRepoSuiteTests(repoRoot, suite)
    .filter(file => filters.length === 0 || filters.some(filter => file.includes(filter)));
  const writer = createWriter(stdout);

  if (list) {
    await writer.write(files.length ? `${files.join('\n')}\n` : '');
    await writer.flush();
    return { ok: true, code: 0, files, passed: 0, failed: 0, failures: [], timeoutMs };
  }

  if (!files.length) {
    await writer.write(`no matching tests for suite "${suite}"\n`);
    await writer.flush();
    return { ok: false, code: 1, files, passed: 0, failed: 0, failures: [], timeoutMs };
  }

  const started = Date.now();
  const failures = [];
  let passed = 0;
  let failed = 0;

  async function runOne(file) {
    const t0 = Date.now();
    const result = await runFile(resolve(repoRoot, file), repoRoot, timeoutMs);
    const ms = Date.now() - t0;
    if (result.ok) {
      passed += 1;
      await writer.write(`  RUN   ${file} ... PASS ${ms}ms\n`);
      return { file, ok: true, code: 0, lines: [] };
    }
    failed += 1;
    const lines = diagnosticLines(result, timeoutMs);
    failures.push({ file, lines });
    const body = lines.length ? lines.map(line => `    ${line}`).join('\n') : '    (no output)';
    await writer.write(`  RUN   ${file} ... FAIL ${ms}ms\n${body}\n`);
    return { file, ok: false, code: result.code || 1, lines };
  }

  const results = [];
  for (const group of groupsFor(files, suite, options.jobs)) {
    results.push(...await runPool(group.files, group.jobs, runOne));
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  await writer.write(`\n${passed} passed, ${failed} failed (${elapsed}s)\n`);
  await writer.flush();
  return {
    ok: failed === 0,
    code: failed === 0 ? 0 : 1,
    files,
    passed,
    failed,
    failures,
    results,
    timeoutMs,
  };
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

const isMain = isMainModule();

if (isMain) {
  main().then(code => {
    process.exit(code);
  }).catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

async function main() {
  const parsed = parseRepoTestArgs(process.argv.slice(2));
  const result = await runSuiteTests({
    repoRoot: defaultRepoRoot(),
    suite: parsed.suite,
    filters: parsed.filters,
    jobs: parsed.jobs ?? undefined,
    list: parsed.list,
  });
  return result.code;
}
