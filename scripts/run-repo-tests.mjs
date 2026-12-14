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
import { spawn } from 'node:child_process';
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

function readDir(dir, required = false) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (!required && err.code === 'ENOENT') return [];
    throw err;
  }
}

function collectSuite(root, suiteDir) {
  const found = [];
  const suiteRoot = join(root, suiteDir);
  const stack = [{ dir: suiteRoot, required: true }];
  while (stack.length) {
    const { dir, required } = stack.pop();
    for (const entry of readDir(dir, required)) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: full, required: false });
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

function killProcessTree(child, signal) {
  if (!child || child.pid == null) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* ignore */
  }
}

function appendBounded(current, chunk, maxBytes) {
  const next = current + chunk;
  if (next.length <= maxBytes) return next;
  return next.slice(-maxBytes);
}

function runFile(file, cwd, timeoutMs) {
  return new Promise(resolveResult => {
    const child = spawn(process.execPath, [file], {
      cwd,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let exited = false;
    let exitCode = null;
    let exitSignal = '';
    let spawnMessage = '';
    let killTimer = null;
    let forceCloseTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (killTimer) clearTimeout(killTimer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const ok = !timedOut && !spawnMessage && exitCode === 0 && !exitSignal;
      resolveResult({
        ok,
        code: ok ? 0 : (typeof exitCode === 'number' && exitCode !== 0 ? exitCode : 1),
        stdout,
        stderr,
        signal: exitSignal,
        message: spawnMessage,
        timedOut,
      });
    };

    child.stdout?.on('data', chunk => {
      stdout = appendBounded(stdout, chunk.toString('utf8'), REPO_TEST_MAX_BUFFER);
    });
    child.stderr?.on('data', chunk => {
      stderr = appendBounded(stderr, chunk.toString('utf8'), REPO_TEST_MAX_BUFFER);
    });
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        finish();
      }, 500);
      killTimer.unref?.();
    }, timeoutMs);
    deadlineTimer.unref?.();

    child.once('error', err => {
      spawnMessage = err instanceof Error ? err.message : String(err);
      finish();
    });

    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal || '';
      if (timedOut) {
        killProcessTree(child, 'SIGKILL');
        finish();
        return;
      }
      // If a grandchild kept inherited pipes open past child exit, reap the group promptly.
      forceCloseTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        finish();
      }, 250);
      forceCloseTimer.unref?.();
    });

    child.once('close', (code, signal) => {
      if (!exited) {
        exitCode = code;
        exitSignal = signal || '';
      }
      finish();
    });
  });
}

function diagnosticLines(result, timeoutMs) {
  const stderrLines = String(result.stderr || '').split(/\r?\n/).filter(line => line.trim() !== '');
  const stdoutLines = String(result.stdout || '').split(/\r?\n/).filter(line => line.trim() !== '');
  const statusLines = [];
  if (result.timedOut) statusLines.push(`TIMEOUT after ${timeoutMs}ms`);
  else if (result.signal) statusLines.push(`Terminated: ${result.signal}`);
  else if (!stderrLines.length && !stdoutLines.length && result.message) statusLines.push(result.message.split('\n')[0]);

  const combined = [...stdoutLines, ...stderrLines, ...statusLines];
  if (combined.length <= REPO_TEST_FAILURE_LINES) return combined;

  // Always preserve status lines and root-cause stderr before tailing verbose stdout.
  const reserved = [...stderrLines.slice(-Math.max(1, REPO_TEST_FAILURE_LINES - statusLines.length)), ...statusLines];
  const remaining = Math.max(0, REPO_TEST_FAILURE_LINES - reserved.length);
  return [...stdoutLines.slice(-remaining), ...reserved];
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
