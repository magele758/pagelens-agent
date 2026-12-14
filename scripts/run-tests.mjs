#!/usr/bin/env node
/**
 * Unified test runner for PageLens extension.
 * Usage:
 *   node scripts/run-tests.mjs
 *   node scripts/run-tests.mjs --quick
 *   node scripts/run-tests.mjs --jobs 1
 *   node scripts/run-tests.mjs test_agent_inbox
 *   node scripts/run-tests.mjs shopee/campaign-data
 */
import { execFile } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { basename, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const defaultJobs = Math.min(4, Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length));
const defaultTimeoutMs = 45_000;
const maxFailureChars = 8_000;
const maxFailureLines = 40;

function extensionPath(extensionDir, file) {
  return relative(extensionDir, file).split(sep).join('/');
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function discoverExtensionTests(extensionDir = extension) {
  const files = [];

  function scan(directory) {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }

    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== 'vendor') {
        scan(resolve(directory, entry.name));
      } else if (entry.isFile() && (/^test[_-].*\.(?:mjs|js)$/.test(entry.name) || /\.test\.(?:mjs|js)$/.test(entry.name))) {
        files.push(resolve(directory, entry.name));
      }
    }
  }

  for (const directory of ['tools', 'flows', 'integrations']) scan(resolve(extensionDir, directory));
  return files.sort((a, b) => comparePaths(extensionPath(extensionDir, a), extensionPath(extensionDir, b)));
}

function integer(value) {
  if (!/^[+-]?\d+$/.test(String(value).trim())) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function testTimeout(value) {
  const timeout = integer(value);
  return timeout > 0 ? Math.min(timeout, 2_147_483_647) : defaultTimeoutMs;
}

export function parseRunnerArgs(args = process.argv.slice(2), env = process.env) {
  let jobs = integer(env.PAGELENS_TEST_JOBS) ?? defaultJobs;
  const filters = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--jobs' || arg === '-j') {
      const value = integer(args[index + 1]);
      if (value !== undefined) {
        jobs = value;
        index++;
      }
    } else if (arg.startsWith('--jobs=')) {
      jobs = integer(arg.slice('--jobs='.length)) ?? jobs;
    } else if (!arg.startsWith('--')) {
      filters.push(arg.replaceAll('\\', '/'));
    }
  }

  return { jobs: Math.max(1, jobs), filters, timeoutMs: testTimeout(env.PAGELENS_TEST_TIMEOUT_MS) };
}

function limitFailureOutput(output) {
  if (output.length <= maxFailureChars) return output;

  const omitted = '\n… output truncated …\n';
  const keep = maxFailureChars - omitted.length;
  const head = Math.ceil(keep / 2);
  return output.slice(0, head) + omitted + output.slice(-(keep - head));
}

export function formatFailureLines(output) {
  const lines = limitFailureOutput(output).split(/\r?\n/).filter(line => line.trim());
  if (lines.length <= maxFailureLines) return lines;

  // Keep failure headlines and source locations even when a test prints many routine lines.
  const diagnostic = /^\s*(?:not ok\b|location:|✖|test at\b)|\.[cm]?[jt]s:\d+(?::\d+)?\b/;
  const selected = new Set([0, lines.length - 1]);
  for (let index = 0; index < lines.length && selected.size < maxFailureLines; index++) {
    if (diagnostic.test(lines[index])) selected.add(index);
  }
  for (let offset = 1; selected.size < maxFailureLines; offset++) {
    selected.add(offset);
    if (selected.size < maxFailureLines) selected.add(lines.length - 1 - offset);
  }
  return lines.filter((_, index) => selected.has(index));
}

function failureOutput(error, stdout, stderr, timeoutMs) {
  let reason = error.message;
  if (error.signal) {
    reason = [error.killed && `Timeout after ${timeoutMs} ms`, `Terminated: ${error.signal}`].filter(Boolean).join('\n');
  } else if (typeof error.code === 'number') {
    reason = `Exit code: ${error.code}`;
  }
  return limitFailureOutput([stdout, stderr, reason].filter(Boolean).join('\n'));
}

function runTest(file, timeoutMs) {
  const start = performance.now();
  return new Promise(finish => {
    const child = execFile(process.execPath, [file], {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      finish({
        elapsedMs: performance.now() - start,
        output: error ? failureOutput(error, stdout, stderr, timeoutMs) : null,
      });
    });
    child.stdin?.end();
  });
}

export async function runTests(files, {
  extensionDir = extension,
  jobs = defaultJobs,
  timeoutMs = defaultTimeoutMs,
  write = console.log,
} = {}) {
  const start = performance.now();
  if (!files.length) {
    const elapsedMs = performance.now() - start;
    write('  no matching tests');
    return { passed: 0, failed: 0, failures: [], elapsedMs, exitCode: 1 };
  }
  const tests = files.map(file => ({
    file,
    name: basename(file).replace(/\.(?:mjs|js)$/, ''),
    path: extensionPath(extensionDir, file),
  })).sort((a, b) => comparePaths(a.path, b.path));
  const nameCounts = new Map();
  for (const { name } of tests) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);

  const timeout = testTimeout(timeoutMs);
  const workerCount = Math.min(tests.length, Math.max(1, integer(jobs) ?? defaultJobs));
  const failures = [];
  let next = 0;
  let passed = 0;

  async function worker() {
    while (next < tests.length) {
      const { file, name, path } = tests[next++];
      const label = nameCounts.get(name) > 1 ? path : name;
      const { elapsedMs, output } = await runTest(file, timeout);
      const prefix = `  RUN   ${label} ...`;
      if (output === null) {
        passed++;
        const duration = elapsedMs > 2000 ? ` (${(elapsedMs / 1000).toFixed(1)}s)` : '';
        write(`${prefix} \x1b[32mPASS\x1b[0m${duration}`);
      } else {
        failures.push({ label, path, output });
        write(`${prefix} \x1b[31mFAIL\x1b[0m`);
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, worker));

  const elapsedMs = performance.now() - start;
  const failed = failures.length;
  const summary = [];
  if (passed) summary.push(`\x1b[32m${passed} passed\x1b[0m`);
  if (failed) summary.push(`\x1b[31m${failed} failed\x1b[0m`);
  write(`\n${'─'.repeat(55)}`);
  write(`  ${summary.join(', ')}  (${(elapsedMs / 1000).toFixed(1)}s)`);

  failures.sort((a, b) => comparePaths(a.path, b.path));
  if (failed) {
    write('\n\x1b[31mFailures:\x1b[0m');
    for (const { label, output } of failures) {
      write(`\n  ✗ ${label}`);
      for (const line of formatFailureLines(output)) write(`    ${line}`);
    }
  }

  return { passed, failed, failures, elapsedMs, exitCode: failed ? 1 : 0 };
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  if (typeof import.meta.main === 'boolean') return import.meta.main;

  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

const isMain = isMainModule();
if (isMain) {
  const { filters, jobs, timeoutMs } = parseRunnerArgs();
  const files = discoverExtensionTests().filter(file =>
    !filters.length || filters.some(filter => extensionPath(extension, file).includes(filter)),
  );
  const { exitCode } = await runTests(files, { jobs, timeoutMs });
  process.exitCode = exitCode;
}
