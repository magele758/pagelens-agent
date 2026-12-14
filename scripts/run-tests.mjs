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
import { spawn } from 'node:child_process';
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

function limitLine(line, maxChars = 400) {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`;
}

export function formatFailureLines(output) {
  const lines = String(output ?? '').split(/\r?\n/).filter(line => line.trim());
  if (!lines.length) return [];

  let chosen = lines;
  if (lines.length > maxFailureLines) {
    // Select failure headlines, error markers, and source locations BEFORE clipping output length.
    const diagnostic = /^\s*(?:not ok\b|location:|✖|test at\b|Error\b|AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|Timeout after\b|Terminated:|Exit code:)|\.[cm]?[jt]s:\d+(?::\d+)?\b/;
    const selected = new Set([0, lines.length - 1]);
    for (let index = 0; index < lines.length && selected.size < maxFailureLines; index++) {
      if (diagnostic.test(lines[index])) selected.add(index);
    }
    for (let offset = 1; selected.size < maxFailureLines; offset++) {
      selected.add(offset);
      if (selected.size < maxFailureLines) selected.add(lines.length - 1 - offset);
    }
    chosen = lines.filter((_, index) => selected.has(index));
  }

  const out = [];
  let chars = 0;
  for (const rawLine of chosen) {
    const line = limitLine(rawLine);
    const nextChars = chars + (out.length ? 1 : 0) + line.length;
    if (nextChars > maxFailureChars) break;
    out.push(line);
    chars = nextChars;
  }
  return out;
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

function failureOutput({ timedOut, exitCode, signal, spawnError }, stdout, stderr, timeoutMs) {
  let reason = '';
  if (timedOut) {
    reason = [`Timeout after ${timeoutMs} ms`, signal ? `Terminated: ${signal}` : 'Terminated: SIGKILL'].join('\n');
  } else if (spawnError) {
    reason = spawnError;
  } else if (signal) {
    reason = `Terminated: ${signal}`;
  } else if (typeof exitCode === 'number') {
    reason = `Exit code: ${exitCode}`;
  }
  // Keep stderr after stdout and clip only huge single streams so diagnostic lines survive intact.
  const clippedStdout = stdout.length > 64_000 ? `${stdout.slice(0, 32_000)}\n… stdout truncated …\n${stdout.slice(-32_000)}` : stdout;
  const clippedStderr = stderr.length > 64_000 ? `${stderr.slice(0, 32_000)}\n… stderr truncated …\n${stderr.slice(-32_000)}` : stderr;
  return [clippedStdout, clippedStderr, reason].filter(Boolean).join('\n');
}

function runTest(file, timeoutMs) {
  const start = performance.now();
  return new Promise(finish => {
    const child = spawn(process.execPath, [file], {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let exited = false;
    let exitCode = null;
    let signal = '';
    let spawnError = '';
    let killTimer = null;
    let forceCloseTimer = null;
    const maxCapture = 10 * 1024 * 1024;

    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (killTimer) clearTimeout(killTimer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const ok = !timedOut && !spawnError && exitCode === 0 && !signal;
      finish({
        elapsedMs: performance.now() - start,
        output: ok ? null : failureOutput({ timedOut, exitCode, signal, spawnError }, stdout, stderr, timeoutMs),
      });
    };

    child.stdout?.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (stdout.length > maxCapture) stdout = stdout.slice(-maxCapture);
    });
    child.stderr?.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (stderr.length > maxCapture) stderr = stderr.slice(-maxCapture);
    });
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        done();
      }, 500);
      killTimer.unref?.();
    }, timeoutMs);
    deadlineTimer.unref?.();

    child.once('error', err => {
      spawnError = err instanceof Error ? err.message : String(err);
      done();
    });

    child.once('exit', (code, sig) => {
      exited = true;
      exitCode = code;
      signal = sig || '';
      if (timedOut) {
        killProcessTree(child, 'SIGKILL');
        done();
        return;
      }
      forceCloseTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        done();
      }, 250);
      forceCloseTimer.unref?.();
    });

    child.once('close', (code, sig) => {
      if (!exited) {
        exitCode = code;
        signal = sig || '';
      }
      done();
    });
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
