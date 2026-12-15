#!/usr/bin/env node
/**
 * Discover and run PageLens repo suites under tools/ and native/.
 *
 *   node scripts/run-repo-tests.mjs
 *   node scripts/run-repo-tests.mjs --suite tools
 *   node scripts/run-repo-tests.mjs --suite native --jobs 1
 *   node scripts/run-repo-tests.mjs --suite native --repeat 10 test_relay_e2e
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
export const REPO_TEST_DIAGNOSTIC_MAX_LINES = 80;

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

function positiveInt(value, label) {
  if (
    (typeof value !== 'number' && typeof value !== 'string')
    || (typeof value === 'string' && value.trim() === '')
  ) {
    throw new Error(`${label} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

export function parseRepoTestArgs(argv) {
  const filters = [];
  let suite = 'all';
  let list = false;
  let jobs = null;
  let repeat = 1;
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
      jobs = positiveInt(value, '--jobs');
      continue;
    }
    if (arg === '--repeat' || arg.startsWith('--repeat=')) {
      const value = arg === '--repeat' ? argv[++i] : arg.slice('--repeat='.length);
      if (value == null || value === '' || String(value).startsWith('--')) {
        throw new Error('--repeat requires a positive integer');
      }
      repeat = positiveInt(value, '--repeat');
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    filters.push(arg);
  }
  return { suite, list, jobs, repeat, filters };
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

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const TAP_NOT_OK_RE = /^\s*not ok\b/;
const TAP_OK_RE = /^\s*ok(?:\s+\d+\b|\s+-|\s*$)/;
const TAP_YAML_START_RE = /^\s*---\s*$/;
const TAP_YAML_END_RE = /^\s*\.\.\.\s*$/;
const TAP_BOUNDARY_RE = /^\s*(?:ok(?:\s+\d+\b|\s+-|\s*$)|not ok\b|1\.\.\d+|TAP version\b|#\s*(?:Subtest:|tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b)/;

const SPEC_FAILING_SECTION_RE = /^\s*✖\s*failing tests:\s*$/i;
const SPEC_SECTION_STOP_RE = /^\s*(?:ok(?:\s+\d+\b|\s+-|\s*$)|✔|#\s*Subtest:)/;
const PASSING_LINE_RE = /^\s*(?:ok(?:\s+\d+\b|\s+-|\s*$)|✔|#\s*Subtest:|▶)/;
const SUMMARY_ALL_RE = /^\s*(?:#|ℹ)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;
const SUMMARY_KEY_RE = /^\s*(?:#|ℹ)\s*(?:tests|pass|fail)\b/;

const INLINE_SPEC_FAIL_RE = /^\s*✖/;
const GENERIC_FAIL_START_RE = /(?:\bFAIL\b|\bAssertionError\b|\b(?:[A-Za-z_$][\w$]*)?Error(?:\s*\[[^\]]+\])?:)/;
const STACK_FRAME_RE = /^\s+at\s+/;
const ERROR_DETAIL_RE = /^(?:\s*[+-](?:\s|$)|.*(?:!==|===)|\s*\^+\s*$|\s*[{}]\s*$|\s*(?:Expected|Actual|Received|Caused by|cause:|\[cause\]:))/i;
const TEST_LOCATION_RE = /^\s*test at\s+/;

function stripAnsi(line) {
  return line.replace(ANSI_ESCAPE_RE, '');
}

function leadingIndent(line) {
  const match = line.match(/^\s*/);
  return match ? match[0].length : 0;
}

function hasUpcomingStackFrame(cleanLines, startIndex, maxLookahead = 4) {
  const limit = Math.min(cleanLines.length, startIndex + maxLookahead + 1);
  for (let k = startIndex + 1; k < limit; k += 1) {
    const line = cleanLines[k];
    if (
      TAP_NOT_OK_RE.test(line)
      || SPEC_FAILING_SECTION_RE.test(line)
      || PASSING_LINE_RE.test(line)
      || SUMMARY_ALL_RE.test(line)
    ) {
      return false;
    }
    if (STACK_FRAME_RE.test(line)) return true;
  }
  return false;
}

function updateBraceDepth(depth, cleanLine) {
  const trimmed = cleanLine.trim();
  let next = depth;
  if (trimmed.endsWith('{')) next += 1;
  if (trimmed === '}' || trimmed === '},') next = Math.max(0, next - 1);
  return next;
}

function extractFailureDiagnostics(stdoutLines) {
  const cleanLines = stdoutLines.map(stripAnsi);
  const blocks = [];
  const summaryEntries = [];
  let hasFailingSection = false;
  let lastClaimedIndex = -1;

  for (let i = 0; i < stdoutLines.length; i += 1) {
    const clean = cleanLines[i];

    if (SUMMARY_KEY_RE.test(clean)) {
      summaryEntries.push({ index: i, line: stdoutLines[i] });
      continue;
    }
    if (SUMMARY_ALL_RE.test(clean)) continue;

    // Skip passing TAP entries (and their indented YAML metadata) so they never match as failures.
    if (TAP_OK_RE.test(clean)) {
      const baseIndent = leadingIndent(clean);
      if (i + 1 < stdoutLines.length && TAP_YAML_START_RE.test(cleanLines[i + 1])) {
        const yamlIndent = leadingIndent(cleanLines[i + 1]);
        i += 1;
        while (i + 1 < stdoutLines.length) {
          const nextClean = cleanLines[i + 1];
          const nextIndent = leadingIndent(nextClean);
          if (TAP_YAML_END_RE.test(nextClean) && nextIndent <= yamlIndent) {
            i += 1;
            break;
          }
          if (nextIndent <= baseIndent && TAP_BOUNDARY_RE.test(nextClean)) break;
          i += 1;
        }
      }
      continue;
    }

    // Tier 1: TAP `not ok` + optional indented YAML diagnostic block (`---` .. `...`).
    if (TAP_NOT_OK_RE.test(clean)) {
      const baseIndent = leadingIndent(clean);
      const start = i;
      const entries = [{ index: i, line: stdoutLines[i] }];
      if (i + 1 < stdoutLines.length && TAP_YAML_START_RE.test(cleanLines[i + 1])) {
        const yamlIndent = leadingIndent(cleanLines[i + 1]);
        i += 1;
        entries.push({ index: i, line: stdoutLines[i] });
        while (i + 1 < stdoutLines.length) {
          const nextClean = cleanLines[i + 1];
          const nextIndent = leadingIndent(nextClean);
          if (TAP_YAML_END_RE.test(nextClean) && nextIndent <= yamlIndent) {
            i += 1;
            entries.push({ index: i, line: stdoutLines[i] });
            break;
          }
          if (nextIndent <= baseIndent && TAP_BOUNDARY_RE.test(nextClean)) break;
          i += 1;
          entries.push({ index: i, line: stdoutLines[i] });
        }
      }
      lastClaimedIndex = i;
      blocks.push({ tier: 1, kind: 'tap', start, entries });
      continue;
    }

    // Tier 1: Node spec reporter `✖ failing tests:` section.
    if (SPEC_FAILING_SECTION_RE.test(clean)) {
      hasFailingSection = true;
      const start = i;
      const entries = [{ index: i, line: stdoutLines[i] }];
      while (i + 1 < stdoutLines.length) {
        const nextClean = cleanLines[i + 1];
        if (SPEC_SECTION_STOP_RE.test(nextClean) || SUMMARY_ALL_RE.test(nextClean) || TAP_NOT_OK_RE.test(nextClean)) {
          break;
        }
        i += 1;
        entries.push({ index: i, line: stdoutLines[i] });
      }
      lastClaimedIndex = i;
      blocks.push({ tier: 1, kind: 'spec-section', start, entries });
      continue;
    }

    if (PASSING_LINE_RE.test(clean)) continue;

    // Tier 2: Inline spec `✖` or generic `FAIL` / `AssertionError` / `Error:` blocks.
    const isInlineX = INLINE_SPEC_FAIL_RE.test(clean);
    const isGenericFail = GENERIC_FAIL_START_RE.test(clean);
    if (!isInlineX && !isGenericFail) continue;

    const entries = [];
    let start = i;
    if (i > 0 && i - 1 > lastClaimedIndex && TEST_LOCATION_RE.test(cleanLines[i - 1])) {
      start = i - 1;
      entries.push({ index: i - 1, line: stdoutLines[i - 1] });
    }
    entries.push({ index: i, line: stdoutLines[i] });

    const baseIndent = leadingIndent(clean);
    const pureInlineX = isInlineX && !isGenericFail;
    let seenStack = false;
    let braceDepth = updateBraceDepth(0, clean);

    while (i + 1 < stdoutLines.length) {
      const nextClean = cleanLines[i + 1];
      const nextIndent = leadingIndent(nextClean);
      if (
        TAP_NOT_OK_RE.test(nextClean)
        || TAP_OK_RE.test(nextClean)
        || SPEC_FAILING_SECTION_RE.test(nextClean)
        || PASSING_LINE_RE.test(nextClean)
        || SUMMARY_ALL_RE.test(nextClean)
      ) {
        break;
      }
      if (INLINE_SPEC_FAIL_RE.test(nextClean) && (pureInlineX || nextIndent <= baseIndent)) {
        break;
      }
      if (GENERIC_FAIL_START_RE.test(nextClean) && nextIndent <= baseIndent && braceDepth === 0 && seenStack) {
        break;
      }

      const continues = braceDepth > 0
        || STACK_FRAME_RE.test(nextClean)
        || nextIndent > baseIndent
        || (!pureInlineX && ERROR_DETAIL_RE.test(nextClean))
        || (!pureInlineX && !seenStack && hasUpcomingStackFrame(cleanLines, i + 1));

      if (!continues) break;

      if (STACK_FRAME_RE.test(nextClean)) seenStack = true;
      braceDepth = updateBraceDepth(braceDepth, nextClean);
      i += 1;
      entries.push({ index: i, line: stdoutLines[i] });
    }

    lastClaimedIndex = i;
    blocks.push({ tier: 2, kind: pureInlineX ? 'inline-x' : 'error', start, entries });
  }

  const filteredBlocks = hasFailingSection
    ? blocks.filter(block => !(block.kind === 'inline-x' && block.entries.length === 1))
    : blocks;

  return { blocks: filteredBlocks, summaryEntries };
}

function selectFailureLines(blocks, budget) {
  if (budget <= 0 || !blocks.length) return { lines: [], selectedIndices: new Set() };

  const totalLines = blocks.reduce((sum, block) => sum + block.entries.length, 0);
  if (totalLines <= budget) {
    const selectedIndices = new Set();
    const lines = [];
    for (const block of blocks) {
      for (const entry of block.entries) {
        selectedIndices.add(entry.index);
        lines.push(entry.line);
      }
    }
    return { lines, selectedIndices };
  }

  const reserveOmissionLine = budget >= 2;
  const effectiveBudget = reserveOmissionLine ? budget - 1 : budget;
  const tier1 = blocks.filter(block => block.tier === 1);
  const tier2 = blocks.filter(block => block.tier === 2);
  const primary = tier1.length ? tier1 : tier2;
  const secondary = tier1.length ? tier2 : [];

  const chosenBlocks = [];
  let used = 0;
  let primaryTruncated = false;

  for (const block of primary) {
    if (used + block.entries.length <= effectiveBudget) {
      chosenBlocks.push(block);
      used += block.entries.length;
    } else {
      const remaining = effectiveBudget - used;
      if (remaining > 0) {
        chosenBlocks.push({ ...block, entries: block.entries.slice(0, remaining) });
        used += remaining;
      }
      primaryTruncated = true;
      break;
    }
  }

  if (!primaryTruncated && secondary.length) {
    for (const block of secondary) {
      if (used + block.entries.length <= effectiveBudget) {
        chosenBlocks.push(block);
        used += block.entries.length;
      }
    }
  }

  chosenBlocks.sort((a, b) => a.start - b.start);

  const selectedIndices = new Set();
  const lines = [];
  for (const block of chosenBlocks) {
    for (const entry of block.entries) {
      selectedIndices.add(entry.index);
      lines.push(entry.line);
    }
  }

  const omitted = totalLines - lines.length;
  if (omitted > 0 && reserveOmissionLine) {
    lines.push(`... (${omitted} more diagnostic lines omitted)`);
  }

  return { lines, selectedIndices };
}

export function diagnosticLines(result, timeoutMs, maxLines = REPO_TEST_DIAGNOSTIC_MAX_LINES) {
  const stderrLines = String(result.stderr || '').split(/\r?\n/).filter(line => line.trim() !== '');
  const stdoutLines = String(result.stdout || '').split(/\r?\n/).filter(line => line.trim() !== '');
  const statusLines = [];
  if (result.timedOut) statusLines.push(`TIMEOUT after ${timeoutMs}ms`);
  else if (result.signal) statusLines.push(`Terminated: ${result.signal}`);
  else if (!stderrLines.length && !stdoutLines.length && result.message) statusLines.push(result.message.split('\n')[0]);

  const combined = [...stdoutLines, ...stderrLines, ...statusLines];
  if (combined.length <= REPO_TEST_FAILURE_LINES) return combined;

  const { blocks, summaryEntries } = extractFailureDiagnostics(stdoutLines);
  if (blocks.length) {
    const budget = Math.max(REPO_TEST_FAILURE_LINES, maxLines);
    const trailingSummary = summaryEntries.slice(-3);
    const totalFailureLines = blocks.reduce((sum, block) => sum + block.entries.length, 0);
    const reservedTailCount = statusLines.length + trailingSummary.length;
    const sharedBudget = Math.max(0, budget - reservedTailCount);
    const failureBudget = Math.min(
      totalFailureLines,
      Math.max(sharedBudget - stderrLines.length, Math.ceil(sharedBudget * 0.7)),
    );
    const { lines: failureLines, selectedIndices } = selectFailureLines(blocks, failureBudget);
    const summaryLines = trailingSummary
      .filter(entry => !selectedIndices.has(entry.index))
      .map(entry => entry.line);
    const stderrBudget = Math.max(0, budget - statusLines.length - summaryLines.length - failureLines.length);
    const keptStderr = stderrBudget > 0 ? stderrLines.slice(-stderrBudget) : [];
    return [...failureLines, ...summaryLines, ...keptStderr, ...statusLines];
  }

  // Fallback when no failure markers matched: preserve status lines and root-cause stderr before tailing stdout.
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
  if (jobs != null) return [{ files, jobs: positiveInt(jobs, '--jobs') }];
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
  const repeat = options.repeat == null ? 1 : positiveInt(options.repeat, 'repeat');
  const files = discoverRepoSuiteTests(repoRoot, suite)
    .filter(file => filters.length === 0 || filters.some(filter => file.includes(filter)));
  const writer = createWriter(stdout);

  if (list) {
    await writer.write(files.length ? `${files.join('\n')}\n` : '');
    await writer.flush();
    return {
      ok: true,
      code: 0,
      files,
      passed: 0,
      failed: 0,
      failures: [],
      timeoutMs,
      repeat,
      roundsCompleted: 0,
      failedRound: null,
    };
  }

  if (!files.length) {
    await writer.write(`no matching tests for suite "${suite}"\n`);
    await writer.flush();
    return {
      ok: false,
      code: 1,
      files,
      passed: 0,
      failed: 0,
      failures: [],
      timeoutMs,
      repeat,
      roundsCompleted: 0,
      failedRound: null,
    };
  }

  const started = Date.now();
  const failures = [];
  const results = [];
  const groups = groupsFor(files, suite, options.jobs);
  let passed = 0;
  let failed = 0;
  let roundsCompleted = 0;
  let failedRound = null;

  for (let round = 1; round <= repeat; round += 1) {
    if (repeat > 1) {
      await writer.write(`=== round ${round}/${repeat} ===\n`);
    }
    let roundFailed = 0;

    const runOne = async file => {
      const t0 = Date.now();
      const result = await runFile(resolve(repoRoot, file), repoRoot, timeoutMs);
      const ms = Date.now() - t0;
      if (result.ok) {
        passed += 1;
        await writer.write(`  RUN   ${file} ... PASS ${ms}ms\n`);
        return { file, round, ok: true, code: 0, lines: [] };
      }
      failed += 1;
      roundFailed += 1;
      const lines = diagnosticLines(result, timeoutMs);
      failures.push({ file, round, lines });
      const body = lines.length ? lines.map(line => `    ${line}`).join('\n') : '    (no output)';
      await writer.write(`  RUN   ${file} ... FAIL ${ms}ms\n${body}\n`);
      return { file, round, ok: false, code: result.code || 1, lines };
    };

    for (const group of groups) {
      results.push(...await runPool(group.files, group.jobs, runOne));
    }
    roundsCompleted = round;
    if (roundFailed > 0) {
      failedRound = round;
      break;
    }
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  if (repeat === 1) {
    await writer.write(`\n${passed} passed, ${failed} failed (${elapsed}s)\n`);
  } else if (failed === 0) {
    await writer.write(`\n${passed} passed, ${failed} failed across ${roundsCompleted}/${repeat} rounds (${elapsed}s)\n`);
  } else {
    await writer.write(`\n${passed} passed, ${failed} failed (failed at round ${failedRound}/${repeat}, ${elapsed}s)\n`);
  }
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
    repeat,
    roundsCompleted,
    failedRound,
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
    repeat: parsed.repeat,
    list: parsed.list,
  });
  return result.code;
}
