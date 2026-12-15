#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { instrumentedFixture, scenarios } from './browser-fixture.mjs';
import { requiredVisits } from './coverage.js';
import { generateFeatureMapReport } from './feature-map-report.mjs';

const extensionRoot = resolve(fileURLToPath(new URL('../../extension', import.meta.url)));

export const PROFILE_DEFAULTS = Object.freeze({
  pr: '45s',
  nightly: '20m',
});

export const NIGHTLY_BUDGET_MIN_SECONDS = 15 * 60;
export const NIGHTLY_BUDGET_MAX_SECONDS = 30 * 60;

const STATIC_MIME = {
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gz': 'application/gzip',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export function parseDurationToSeconds(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^([1-9]\d*)([smh])$/);
  if (!match) {
    throw new Error(`Expected a time limit such as 45s, 5m, 15m, 20m, or 30m (got "${text}")`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  if (unit === 's') return amount;
  if (unit === 'm') return amount * 60;
  return amount * 3600;
}

export function resolveRunConfig(argv = process.argv.slice(2), env = process.env) {
  const { values: args } = parseArgs({
    args: argv,
    options: {
      case: { type: 'string' },
      width: { type: 'string' },
      profile: { type: 'string', default: 'pr' },
      time: { type: 'string' },
      output: { type: 'string' },
      replay: { type: 'string' },
      'e2e-report': { type: 'string' },
      'no-feature-map': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const profile = String(args.profile || 'pr').trim();
  if (!(profile in PROFILE_DEFAULTS)) {
    throw new Error(`Expected --profile pr|nightly (got "${profile}")`);
  }

  const replay = args.replay ? resolve(args.replay) : '';
  if (replay && (args.case || args.width)) {
    throw new Error('Replay uses the recorded case and width');
  }
  if (replay && args.time) {
    throw new Error('Replay does not accept --time; it replays the recorded trace');
  }

  const selected = args.case ? [args.case] : [...scenarios];
  if (!selected.every(name => scenarios.includes(name))) {
    throw new Error('Expected --case ' + scenarios.join(', '));
  }
  if (args.width && !/^[1-9]\d{1,3}$/.test(args.width)) {
    throw new Error('Invalid viewport width');
  }

  const rawTime = args.time
    ?? (profile === 'nightly' ? (env.BOMBADIL_NIGHTLY_BUDGET || PROFILE_DEFAULTS.nightly) : PROFILE_DEFAULTS.pr);
  const time = String(rawTime).trim();
  const timeSeconds = replay ? null : parseDurationToSeconds(time);

  if (!replay && profile === 'nightly') {
    if (timeSeconds < NIGHTLY_BUDGET_MIN_SECONDS || timeSeconds > NIGHTLY_BUDGET_MAX_SECONDS) {
      throw new Error(
        `Nightly profile budget must be between 15m and 30m (${NIGHTLY_BUDGET_MIN_SECONDS}s-${NIGHTLY_BUDGET_MAX_SECONDS}s), got "${time}" (${timeSeconds}s)`,
      );
    }
  }

  const cases = replay
    ? []
    : selected.flatMap(name => (
      args.width
        ? [Number(args.width)]
        : name === 'panel'
          ? [400, 900]
          : [name === 'graph' ? 900 : 400]
    ).map(width => ({ name, width })));

  return {
    mode: replay ? 'replay' : 'explore',
    profile: replay ? 'replay' : profile,
    time: replay ? null : time,
    timeSeconds,
    outputRoot: resolve(args.output || tmpdir()),
    replayDir: replay,
    e2eReportPath: args['e2e-report'] ? resolve(args['e2e-report']) : '',
    generateFeatureMap: !args['no-feature-map'] && !replay,
    cases,
  };
}

export function resolveExtensionAsset(reqUrl) {
  let pathname = '';
  try {
    pathname = new URL(reqUrl || '/', 'http://127.0.0.1').pathname;
  } catch {
    pathname = String(reqUrl || '').split('?')[0];
  }
  let rel = null;
  if (pathname.startsWith('/ext/')) rel = pathname.slice('/ext/'.length);
  else if (pathname.startsWith('/flows/icons/')) rel = pathname.slice(1);
  if (!rel) return null;
  const full = resolve(extensionRoot, normalize(rel));
  if (!full.startsWith(extensionRoot + '/')) return null;
  const mime = STATIC_MIME[extname(full).toLowerCase()];
  return mime ? { full, mime } : null;
}

export function createLoopbackFixtureServer({ name, fixture, visits = new Set() }) {
  return createServer((req, res) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = String(req.url || '').split('?')[0];
    }

    if (req.method === 'GET' && pathname === '/' + name) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(fixture);
    } else if (req.method === 'POST' && /^\/observed\/[a-z0-9-]+$/.test(pathname)) {
      visits.add(pathname.slice('/observed/'.length));
      res.writeHead(204).end();
    } else if (req.method === 'GET') {
      const asset = resolveExtensionAsset(pathname);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      readFile(asset.full)
        .then(buf => res.writeHead(200, { 'Content-Type': asset.mime, 'Cache-Control': 'no-store' }).end(buf))
        .catch(() => res.writeHead(404).end());
    } else {
      res.writeHead(404).end();
    }
  });
}

export async function listenLoopbackServer(server, preferredPort = 0) {
  const validPreferred = Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort <= 65535
    ? preferredPort
    : 0;

  const tryListen = port => new Promise((ok, fail) => {
    const onError = err => {
      server.off('listening', onListening);
      fail(err);
    };
    const onListening = () => {
      server.off('error', onError);
      ok(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });

  if (validPreferred > 0) {
    try {
      const port = await tryListen(validPreferred);
      return { port, requestedPort: validPreferred, portFallback: false };
    } catch (err) {
      if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') throw err;
      const port = await tryListen(0);
      return { port, requestedPort: validPreferred, portFallback: true };
    }
  }
  const port = await tryListen(0);
  return { port, requestedPort: 0, portFallback: false };
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function loadReplaySource(inputDir) {
  let sourceDir = resolve(inputDir);
  if (basename(sourceDir) === 'trace' && await fileExists(join(dirname(sourceDir), 'run.json'))) {
    sourceDir = dirname(sourceDir);
  }
  const runPath = join(sourceDir, 'run.json');
  const fixturePath = join(sourceDir, 'fixture.html');
  const specPath = join(sourceDir, 'spec.js');
  const traceDir = join(sourceDir, 'trace');
  const traceFile = join(traceDir, 'trace.jsonl');
  const reportPath = join(sourceDir, 'report.json');

  for (const [label, filePath] of [
    ['run.json', runPath],
    ['fixture.html', fixturePath],
    ['spec.js', specPath],
    ['trace/trace.jsonl', traceFile],
  ]) {
    if (!(await fileExists(filePath))) {
      throw new Error(`Replay directory ${sourceDir} is missing required file: ${label}`);
    }
  }

  const runMeta = JSON.parse(await readFile(runPath, 'utf8'));
  if (!scenarios.includes(runMeta.name) || !Number.isInteger(runMeta.width)) {
    throw new Error(`Invalid replay metadata in ${runPath}: expected valid scenario name and integer width`);
  }
  const [fixtureHtml, specSource, originalReportRaw] = await Promise.all([
    readFile(fixturePath, 'utf8'),
    readFile(specPath, 'utf8'),
    readFile(reportPath, 'utf8').catch(() => null),
  ]);
  let originalReport = null;
  if (originalReportRaw) {
    try {
      originalReport = JSON.parse(originalReportRaw);
    } catch {
      originalReport = null;
    }
  }

  return {
    sourceDir,
    runPath,
    fixturePath,
    specPath,
    traceDir,
    traceFile,
    reportPath: originalReport ? reportPath : null,
    runMeta,
    fixtureHtml,
    specSource,
    originalReport,
  };
}

export function extractDivergenceReason(outputText) {
  const text = String(outputText || '');
  if (!/diverged/i.test(text)) return null;
  const blockMatch = text.match(/no match for original:[\s\S]*?Error:[^\n]*diverged[^\n]*/i);
  if (blockMatch) return blockMatch[0].trim();
  const lineMatch = text.match(/[^\n]*diverged[^\n]*/i);
  return lineMatch ? lineMatch[0].trim() : 'Reproduction diverged from original trace';
}

export function classifyRunStatus({ code, traceExists, missing, replay = false, outputText = '' }) {
  if (code === 2) return 'violation';
  if (replay && code !== 0 && extractDivergenceReason(outputText)) return 'diverged';
  if (code !== 0) return 'runner-error';
  if (!traceExists) return 'missing-trace';
  if (!replay && missing.length > 0) return 'insufficient-coverage';
  return 'passed';
}

export function buildReplayComparison({
  source,
  requestedPort,
  actualPort,
  portFallback,
  replayStatus,
  replayVisited,
  replayMissing,
  outputText = '',
}) {
  const originalStatus = source.originalReport?.status ?? null;
  const originalVisited = Array.isArray(source.originalReport?.visited) ? [...source.originalReport.visited] : [];
  const originalMissing = Array.isArray(source.originalReport?.missing) ? [...source.originalReport.missing] : [];
  const originalVisitedSet = new Set(originalVisited);
  const replayVisitedSet = new Set(replayVisited);
  const divergenceReason = extractDivergenceReason(outputText);

  return {
    sourceDir: source.sourceDir,
    sourceRunPath: source.runPath,
    sourceTracePath: source.traceFile,
    sourceReportPath: source.reportPath,
    requestedPort,
    actualPort,
    portFallback: Boolean(portFallback),
    originalStatus,
    replayStatus,
    statusMatched: originalStatus != null ? originalStatus === replayStatus : null,
    reproducedViolation: replayStatus === 'violation',
    diverged: replayStatus === 'diverged',
    divergenceReason,
    originalVisited,
    replayVisited: [...replayVisited],
    originalMissing,
    replayMissing: [...replayMissing],
    addedVisited: replayVisited.filter(v => !originalVisitedSet.has(v)),
    lostVisited: originalVisited.filter(v => !replayVisitedSet.has(v)),
  };
}

export function buildRunSummary({
  mode,
  profile,
  timeLimit,
  startedAt,
  finishedAt,
  elapsedMs,
  commit,
  bombadilVersion,
  chromeVersion,
  runDir,
  cases,
  featureMapReport = null,
}) {
  const byStatus = {};
  let requiredCount = 0;
  let visitedCount = 0;
  let missingCount = 0;

  for (const item of cases) {
    byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    const req = requiredVisits[item.name]?.length ?? 0;
    requiredCount += req;
    visitedCount += item.visited.length;
    missingCount += item.missing.length;
  }

  const passed = cases.filter(c => c.status === 'passed').length;
  const failed = cases.length - passed;

  return {
    schemaVersion: 1,
    mode,
    profile,
    timeLimit,
    startedAt,
    finishedAt,
    elapsedMs,
    commit: commit || '',
    bombadilVersion: bombadilVersion || '',
    chromeVersion: chromeVersion || null,
    runDir,
    status: failed === 0 && cases.length > 0 ? 'passed' : 'failed',
    totals: {
      cases: cases.length,
      passed,
      failed,
      byStatus,
      requiredStates: requiredCount,
      visitedStates: visitedCount,
      missingStates: missingCount,
    },
    cases,
    featureMapReport,
  };
}

function spawnWithCapturedOutput(command, args) {
  return new Promise((resolveExit, rejectExit) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const maxBufferChars = 65_536;
    let combined = '';
    const appendChunk = (stream, chunk) => {
      stream.write(chunk);
      combined += chunk.toString('utf8');
      if (combined.length > maxBufferChars) {
        combined = combined.slice(combined.length - maxBufferChars);
      }
    };
    child.stdout.on('data', chunk => appendChunk(process.stdout, chunk));
    child.stderr.on('data', chunk => appendChunk(process.stderr, chunk));
    child.once('error', rejectExit);
    child.once('close', status => resolveExit({ code: status ?? 1, outputText: combined }));
  });
}

async function main() {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const config = resolveRunConfig();

  await mkdir(config.outputRoot, { recursive: true });
  const directory = await mkdtemp(join(config.outputRoot, 'pagelens-bombadil-'));
  console.log('Run artifacts:', directory);

  const version = spawnSync('bombadil', ['--version'], { encoding: 'utf8' });
  if (version.status !== 0) {
    console.error(version.error?.code === 'ENOENT'
      ? 'Bombadil CLI missing. See docs/bombadil-testing.md for the pinned npm exec command.'
      : version.error?.message || version.stderr || 'Cannot start Bombadil');
    process.exit(1);
  }
  const bombadilVersion = version.stdout.trim();
  const chromeVersion = process.env.CHROME
    ? spawnSync(process.env.CHROME, ['--version'], { encoding: 'utf8' }).stdout?.trim() || null
    : null;
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || '';

  const replaySource = config.mode === 'replay' ? await loadReplaySource(config.replayDir) : null;
  const cases = replaySource
    ? [{ name: replaySource.runMeta.name, width: replaySource.runMeta.width, port: replaySource.runMeta.port }]
    : config.cases;

  const caseResults = [];

  for (const item of cases) {
    const { name, width } = item;
    if (!scenarios.includes(name) || !Number.isInteger(width)) {
      throw new Error('Invalid scenario metadata');
    }
    const out = join(directory, `${name}-${width}`);
    await mkdir(out, { recursive: true });

    const fixture = replaySource ? replaySource.fixtureHtml : await instrumentedFixture(name);
    await writeFile(join(out, 'fixture.html'), fixture);
    const spec = join(out, 'spec.js');
    if (replaySource) {
      await writeFile(spec, replaySource.specSource);
    } else {
      await build({
        entryPoints: [fileURLToPath(new URL(`${name}.spec.js`, import.meta.url))],
        outfile: spec,
        format: 'esm',
        bundle: true,
        platform: 'neutral',
        packages: 'external',
      });
    }

    const visits = new Set();
    const server = createLoopbackFixtureServer({ name, fixture, visits });
    const { port, requestedPort, portFallback } = await listenLoopbackServer(
      server,
      replaySource ? item.port : 0,
    );

    try {
      const origin = `http://127.0.0.1:${port}/${name}`;
      const trace = join(out, 'trace');
      const flags = ['browser', 'test', '--headless', '--width', String(width), '--output-path', trace];
      if (process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.platform === 'linux') {
        flags.push('--no-sandbox');
      }
      if (replaySource) {
        flags.push('--reproduce', replaySource.traceDir);
      } else {
        flags.push('--exit-on-violation', '--time-limit', config.time);
      }

      const metadata = {
        name,
        width,
        port,
        requestedPort: replaySource ? requestedPort : undefined,
        portFallback: replaySource ? portFallback : undefined,
        origin,
        profile: config.profile,
        mode: config.mode,
        version: bombadilVersion,
        chromeVersion,
        timeLimit: config.time,
        commit,
        replaySourceDir: replaySource?.sourceDir || undefined,
      };
      await writeFile(join(out, 'run.json'), `${JSON.stringify(metadata, null, 2)}\n`);

      const start = Date.now();
      const { code, outputText } = await spawnWithCapturedOutput('bombadil', [...flags, origin, spec]);
      const elapsedMs = Date.now() - start;

      const visited = [...visits];
      const missing = requiredVisits[name].filter(v => !visits.has(v));
      const traceFile = join(trace, 'trace.jsonl');
      const traceExists = ((await stat(traceFile).catch(() => null))?.size ?? 0) > 0;
      const status = classifyRunStatus({
        code,
        traceExists,
        missing,
        replay: Boolean(replaySource),
        outputText,
      });

      const replayComparison = replaySource
        ? buildReplayComparison({
            source: replaySource,
            requestedPort,
            actualPort: port,
            portFallback,
            replayStatus: status,
            replayVisited: visited,
            replayMissing: missing,
            outputText,
          })
        : null;

      const report = {
        status,
        code,
        elapsedMs,
        profile: config.profile,
        timeLimit: config.time,
        visited,
        missing,
        traceExists,
        ...(replayComparison ? { replay: replayComparison } : {}),
      };
      const reportPath = join(out, 'report.json');
      await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      console.log(name, width, JSON.stringify(report), out);

      caseResults.push({
        caseId: `${name}-${width}`,
        name,
        width,
        status,
        code,
        elapsedMs,
        visited,
        missing,
        traceExists,
        reportPath,
        tracePath: traceFile,
        replay: replayComparison,
      });

      if (status !== 'passed') {
        process.exitCode ||= code || 1;
      }
    } finally {
      await new Promise(resolveClose => server.close(resolveClose));
    }
  }

  let featureMapReportInfo = null;
  if (config.generateFeatureMap) {
    const generated = await generateFeatureMapReport({
      inputDirs: [directory],
      outputDir: directory,
      e2eReportPath: config.e2eReportPath,
    });
    featureMapReportInfo = {
      jsonPath: generated.jsonPath,
      markdownPath: generated.markdownPath,
      summary: generated.report.summary,
    };
  }

  const summary = buildRunSummary({
    mode: config.mode,
    profile: config.profile,
    timeLimit: config.time,
    startedAt,
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedMs,
    commit,
    bombadilVersion,
    chromeVersion,
    runDir: directory,
    cases: caseResults,
    featureMapReport: featureMapReportInfo,
  });
  const summaryPath = join(directory, 'summary.json');
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log('Summary:', summaryPath);
  if (featureMapReportInfo) {
    console.log('Feature-map coverage:', featureMapReportInfo.jsonPath, featureMapReportInfo.markdownPath);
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
