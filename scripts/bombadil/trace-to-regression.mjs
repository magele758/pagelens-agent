#!/usr/bin/env node
/**
 * Analyze a Bombadil case directory (`run.json`, `report.json`, `trace/trace.jsonl`),
 * locate the first violation or error, extract and denoise the minimal preceding
 * action sequence, and emit both a structured reproduction summary and deterministic
 * regression skeleton code ready for `extension/tools/test_bombadil_flows.mjs` or a
 * standalone `node:test` file.
 *
 * Usage:
 *   node scripts/bombadil/trace-to-regression.mjs --case-dir /path/to/xhs-400
 *   node scripts/bombadil/trace-to-regression.mjs /path/to/panel-400 --format standalone --out /tmp/reg.mjs
 *   node scripts/bombadil/trace-to-regression.mjs --case-dir /path/to/xhs-400 --json
 */
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const KEY_CODE_NAMES = Object.freeze({
  8: 'Backspace',
  9: 'Tab',
  13: 'Enter',
  27: 'Escape',
  32: ' ',
  35: 'End',
  36: 'Home',
  37: 'ArrowLeft',
  38: 'ArrowUp',
  39: 'ArrowRight',
  40: 'ArrowDown',
});

const SCENARIO_META = Object.freeze({
  settings: {
    readerImport: '../../scripts/bombadil/settings-state.js',
    readerFn: 'readSettingsState',
    defaultWidth: 400,
    readyExpr: 'true',
    invariants: ['tabAndPanelAgree', 'keyboardAccess'],
  },
  panel: {
    readerImport: '../../scripts/bombadil/panel-state.js',
    readerFn: 'readPanel',
    defaultWidth: 400,
    readyExpr: 'state().ready',
    invariants: [
      'viewAgrees',
      'threadAgrees',
      'draftIsLocal',
      'composerDraftIsolated',
      'paneAgrees',
      'historyMatches',
      'tabSessionAgrees',
      'streamNoCrossTalk',
      'hitlAgrees',
      'dialogAgrees',
      'shortcutsMatch',
    ],
  },
  graph: {
    readerImport: '../../scripts/bombadil/graph-state.js',
    readerFn: 'readGraph',
    defaultWidth: 900,
    readyExpr: 'state().ready',
    invariants: ['topicsMatch', 'selectionMatches', 'sourcesMatch'],
  },
  xhs: {
    readerImport: '../../scripts/bombadil/xhs-state.js',
    readerFn: 'readXhs',
    defaultWidth: 400,
    readyExpr: 'state().ready',
    invariants: [
      'zeroRealSend',
      'noStaleLeadCopyLeak',
      'draftButtonMatchesSelection',
      'sensitiveGuardAgrees',
      'liveSendGuardAgrees',
    ],
  },
  marketplace: {
    readerImport: '../../scripts/bombadil/marketplace-state.js',
    readerFn: 'readMarketplace',
    defaultWidth: 400,
    readyExpr: 'state().ready',
    invariants: [
      'zeroExternalFetch',
      'dialogAgrees',
      'boundSkusValid',
      'temuNotesIsolated',
      'noDuplicateSubmits',
    ],
  },
});

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function parseTraceJsonl(text) {
  const entries = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch (err) {
      throw new Error(`Invalid JSON on trace.jsonl line ${i + 1}: ${err.message}`);
    }
  }
  return entries;
}

export function unwrapBombadilViolation(rawViolation) {
  const name = rawViolation?.name || 'unknownProperty';
  const path = [];
  let node = rawViolation?.violation ?? rawViolation;
  let condition = '';
  let time = null;
  let snapshots = [];
  let message = '';

  const visited = new Set();
  while (node && typeof node === 'object' && !visited.has(node)) {
    visited.add(node);
    if (typeof node.condition === 'string' && !condition) condition = node.condition;
    if (typeof node.message === 'string' && !message) message = node.message;
    if (node.time != null && time == null) time = node.time;
    if (Array.isArray(node.snapshots) && node.snapshots.length) snapshots = node.snapshots;
    if (node.subformula?.Thunk?.function && !condition) {
      condition = node.subformula.Thunk.function;
    }

    if (node.violation && typeof node.violation === 'object') {
      node = node.violation;
      continue;
    }

    const keys = Object.keys(node);
    const wrapperKey = keys.find(k =>
      ['Always', 'Eventually', 'Implies', 'And', 'Or', 'Not', 'False', 'Next', 'Until', 'Left', 'Right'].includes(k)
      && node[k] && typeof node[k] === 'object',
    );
    if (wrapperKey) {
      path.push(wrapperKey);
      node = node[wrapperKey];
      continue;
    }
    break;
  }

  return {
    property: name,
    kind: path.length ? path.join(' > ') : 'Violation',
    condition: condition || null,
    message: message || null,
    time,
    snapshots: snapshots.map(s => ({ name: s?.name ?? null, value: s?.value })),
  };
}

function getSnapshot(entry, name) {
  if (!Array.isArray(entry?.snapshots)) return undefined;
  return entry.snapshots.find(s => s?.name === name)?.value;
}

function extractCompactSnapshots(entry) {
  const out = {};
  for (const snap of entry?.snapshots || []) {
    if (!snap?.name) continue;
    if (['clickablePoints', 'body', 'window', 'contentType', 'canGoBack', 'canGoForwardSameOrigin'].includes(snap.name)) {
      continue;
    }
    out[snap.name] = snap.value;
  }
  return out;
}

export function locateFirstFailure(entries, report = null) {
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (Array.isArray(entry?.violations) && entry.violations.length > 0) {
      const violations = entry.violations.map(unwrapBombadilViolation);
      return {
        kind: 'violation',
        traceIndex: i,
        timestamp: entry.timestamp ?? null,
        url: entry.state?.url || null,
        screenshot: entry.state?.screenshot || null,
        primaryViolation: violations[0],
        violations,
        stateSnapshots: extractCompactSnapshots(entry),
      };
    }
  }

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const uncaught = getSnapshot(entry, 'uncaughtExceptions');
    if (Array.isArray(uncaught) && uncaught.length > 0) {
      return {
        kind: 'uncaught-exception',
        traceIndex: i,
        timestamp: entry.timestamp ?? null,
        url: entry.state?.url || null,
        screenshot: entry.state?.screenshot || null,
        exceptions: uncaught,
        stateSnapshots: extractCompactSnapshots(entry),
      };
    }
    const consoleErrors = getSnapshot(entry, 'consoleErrors');
    if (Array.isArray(consoleErrors) && consoleErrors.length > 0) {
      return {
        kind: 'console-error',
        traceIndex: i,
        timestamp: entry.timestamp ?? null,
        url: entry.state?.url || null,
        screenshot: entry.state?.screenshot || null,
        consoleErrors,
        stateSnapshots: extractCompactSnapshots(entry),
      };
    }
  }

  if (report && report.status && report.status !== 'passed') {
    const lastIndex = Math.max(0, entries.length - 1);
    const last = entries[lastIndex];
    return {
      kind: report.status,
      traceIndex: lastIndex,
      timestamp: last?.timestamp ?? null,
      url: last?.state?.url || null,
      screenshot: last?.state?.screenshot || null,
      code: report.code ?? null,
      missing: Array.isArray(report.missing) ? [...report.missing] : [],
      divergenceReason: report.replay?.divergenceReason || null,
      stateSnapshots: last ? extractCompactSnapshots(last) : {},
    };
  }

  return null;
}

function deriveSelectorFromFingerprint(fp) {
  if (!fp || typeof fp !== 'object') return null;
  if (fp.id) return `#${fp.id}`;
  const tag = fp.tag || '*';
  const testId = fp.test_id || fp.testId;
  if (testId) return `[data-testid="${testId}"]`;
  const nameAttr = fp.name_attr || fp.nameAttr;
  if (nameAttr) return `${tag}[name="${nameAttr}"]`;
  if (fp.role) return `${tag}[role="${fp.role}"]`;
  return tag !== '*' ? tag : null;
}

export function normalizeTraceAction(entry, traceIndex) {
  const raw = entry?.action;
  if (raw == null) return null;

  const base = {
    traceIndex,
    timestamp: entry?.timestamp ?? null,
    hashPrevious: entry?.state?.hash_previous ?? null,
    hashCurrent: entry?.state?.hash_current ?? null,
  };

  if (raw === 'Wait' || (typeof raw === 'object' && 'Wait' in raw)) {
    return { ...base, kind: 'wait', signature: 'wait', label: 'Wait' };
  }

  if (raw?.Click) {
    const fp = raw.Click.fingerprint || {};
    const id = fp.id || '';
    const text = fp.text_content ?? fp.textContent ?? '';
    const tag = fp.tag || '';
    const role = fp.role || '';
    const selector = deriveSelectorFromFingerprint(fp);
    const point = raw.Click.point || null;
    const signature = `click:${id || selector || tag}:${text}`;
    const label = id
      ? `click #${id}${text ? ` ("${text}")` : ''}`
      : `click <${tag || 'el'}>${text ? ` ("${text}")` : ''}`;
    return {
      ...base,
      kind: 'click',
      id,
      tag,
      role,
      text,
      selector,
      point,
      fingerprint: fp,
      signature,
      label,
    };
  }

  if (raw?.PressKey) {
    const code = Number(raw.PressKey.code);
    const keyName = KEY_CODE_NAMES[code] || `KeyCode(${code})`;
    return {
      ...base,
      kind: 'pressKey',
      code,
      keyName,
      signature: `pressKey:${code}`,
      label: `press ${keyName} (code ${code})`,
    };
  }

  if (raw?.Custom) {
    const name = raw.Custom.name || 'custom';
    const args = Array.isArray(raw.Custom.arguments) ? raw.Custom.arguments : [];
    if (name === 'changeField') {
      const [id, value] = args;
      return {
        ...base,
        kind: 'field',
        id: String(id ?? ''),
        value: String(value ?? ''),
        signature: `field:${id}:${value}`,
        label: `field #${id} = ${JSON.stringify(String(value ?? ''))}`,
      };
    }
    if (name === 'enterBySelector') {
      const [selector, value] = args;
      return {
        ...base,
        kind: 'fieldSelector',
        selector: String(selector ?? ''),
        value: String(value ?? ''),
        signature: `fieldSelector:${selector}:${value}`,
        label: `field ${selector} = ${JSON.stringify(String(value ?? ''))}`,
      };
    }
    if (name === 'scrollControlIntoView') {
      const [selector, index = 0] = args;
      return {
        ...base,
        kind: 'scroll',
        selector: String(selector ?? ''),
        index: Number(index),
        signature: `scroll:${selector}:${index}`,
        label: `scroll ${selector}[${index}]`,
      };
    }
    if (name === 'switchFixtureTab' || name === 'switchMarketplaceTab') {
      const [tabId] = args;
      return {
        ...base,
        kind: 'switchTab',
        tabId: Number(tabId),
        signature: `switchTab:${tabId}`,
        label: `switchTab(${tabId})`,
      };
    }
    if (name === 'rapidTripleClick') {
      const [selector] = args;
      return {
        ...base,
        kind: 'tripleClick',
        selector: String(selector ?? ''),
        signature: `tripleClick:${selector}`,
        label: `rapidTripleClick(${selector})`,
      };
    }
    if (name === 'clickTemuOption') {
      const [containerId, optionLabel] = args;
      return {
        ...base,
        kind: 'pickTemuOption',
        containerId: String(containerId ?? ''),
        optionLabel: String(optionLabel ?? ''),
        signature: `pickTemuOption:${containerId}:${optionLabel}`,
        label: `pickTemuOption(#${containerId}, ${JSON.stringify(String(optionLabel ?? ''))})`,
      };
    }
    if (name === 'chooseControl') {
      const [selector, index = 0] = args;
      return {
        ...base,
        kind: 'choose',
        selector: String(selector ?? ''),
        index: Number(index),
        signature: `choose:${selector}:${index}`,
        label: `choose ${selector}[${index}]`,
      };
    }
    return {
      ...base,
      kind: 'custom',
      name,
      args,
      signature: `custom:${name}:${JSON.stringify(args)}`,
      label: `${name}(${args.map(a => JSON.stringify(a)).join(', ')})`,
    };
  }

  return {
    ...base,
    kind: 'unknown',
    raw,
    signature: `unknown:${JSON.stringify(raw)}`,
    label: JSON.stringify(raw),
  };
}

function stableSnapshotDigest(entry) {
  return JSON.stringify(extractCompactSnapshots(entry));
}

export function extractAndDenoiseActions(entries, endIndex = entries.length - 1) {
  const limit = Math.min(Math.max(0, endIndex), entries.length - 1);
  const rawSteps = [];
  for (let i = 0; i <= limit; i += 1) {
    const act = normalizeTraceAction(entries[i], i);
    if (act) rawSteps.push(act);
  }

  const removedByRule = {
    dropWait: 0,
    dropScroll: 0,
    coalesceFieldOverwrite: 0,
    dropRedundantDuplicate: 0,
  };

  // Compute window-level state change for each non-wait action (spanning any subsequent Wait steps
  // until the next non-wait action or failure index) so async actions are never misclassified as no-ops.
  const nonWaitSteps = [];
  let pendingWaits = 0;
  for (let i = 0; i < rawSteps.length; i += 1) {
    const step = rawSteps[i];
    if (step.kind === 'wait') {
      removedByRule.dropWait += 1;
      pendingWaits += 1;
      continue;
    }
    if (step.kind === 'scroll') {
      removedByRule.dropScroll += 1;
      continue;
    }
    nonWaitSteps.push({ ...step, waitedBefore: pendingWaits });
    pendingWaits = 0;
  }

  for (let i = 0; i < nonWaitSteps.length; i += 1) {
    const cur = nonWaitSteps[i];
    const nextTraceIdx = i + 1 < nonWaitSteps.length ? nonWaitSteps[i + 1].traceIndex - 1 : limit;
    const beforeEntry = entries[Math.max(0, cur.traceIndex - 1)];
    const afterEntry = entries[Math.max(cur.traceIndex, nextTraceIdx)];
    const hashBefore = cur.hashPrevious ?? beforeEntry?.state?.hash_current ?? null;
    const hashAfter = afterEntry?.state?.hash_current ?? cur.hashCurrent ?? null;
    const snapBefore = beforeEntry ? stableSnapshotDigest(beforeEntry) : '';
    const snapAfter = afterEntry ? stableSnapshotDigest(afterEntry) : '';
    cur.windowStateChanged = hashBefore == null || hashAfter == null
      ? snapBefore !== snapAfter
      : hashBefore !== hashAfter || snapBefore !== snapAfter;
  }

  // Pass 2: Coalesce consecutive writes to the same field and remove redundant consecutive no-ops.
  // Never drop the final causal action (isLast = true). Preserve waitedBefore across dropped steps.
  const denoised = [];
  let lastTabId = null;
  let carriedWaits = 0;

  for (let i = 0; i < nonWaitSteps.length; i += 1) {
    const rawStep = nonWaitSteps[i];
    const step = { ...rawStep, waitedBefore: (rawStep.waitedBefore || 0) + carriedWaits };
    const isLast = i === nonWaitSteps.length - 1;
    const prev = denoised.length ? denoised[denoised.length - 1] : null;

    if (!isLast && step.kind === 'switchTab' && lastTabId === step.tabId) {
      removedByRule.dropRedundantDuplicate += 1;
      carriedWaits = step.waitedBefore;
      continue;
    }

    if (prev && (
      (prev.kind === 'field' && step.kind === 'field' && prev.id === step.id)
      || (prev.kind === 'fieldSelector' && step.kind === 'fieldSelector' && prev.selector === step.selector)
    )) {
      if (prev.value === step.value && !isLast) {
        removedByRule.dropRedundantDuplicate += 1;
        carriedWaits = step.waitedBefore;
        continue;
      }
      // Overwrite the previous intermediate write to the same field, preserving waitedBefore.
      denoised[denoised.length - 1] = {
        ...step,
        waitedBefore: (prev.waitedBefore || 0) + (step.waitedBefore || 0),
      };
      carriedWaits = 0;
      removedByRule.coalesceFieldOverwrite += 1;
      continue;
    }

    if (!isLast && prev && prev.signature === step.signature && !step.windowStateChanged) {
      removedByRule.dropRedundantDuplicate += 1;
      carriedWaits = step.waitedBefore;
      continue;
    }

    carriedWaits = 0;
    if (step.kind === 'switchTab') lastTabId = step.tabId;
    denoised.push(step);
  }

  return {
    rawCount: rawSteps.length,
    denoisedCount: denoised.length,
    trailingWaitCount: pendingWaits,
    removedByRule,
    steps: denoised,
  };
}

function toSafeSlug(text) {
  return String(text || 'failure')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'failure';
}

function renderActionStatement(step, indent = '    ') {
  const lines = [];
  if (step.waitedBefore > 0) {
    lines.push(`${indent}await delay(50); // ${step.waitedBefore} trace Wait tick(s)`);
  }
  switch (step.kind) {
    case 'click':
      if (step.id) {
        lines.push(`${indent}document.getElementById(${JSON.stringify(step.id)}).click();`);
      } else {
        lines.push(
          `${indent}clickByFingerprint(document, ${JSON.stringify({
            tag: step.tag || undefined,
            role: step.role || undefined,
            text: step.text || undefined,
            selector: step.selector || undefined,
          })});`,
        );
      }
      break;
    case 'pressKey':
      lines.push(
        `${indent}document.activeElement?.dispatchEvent(new dom.window.KeyboardEvent('keydown', ` +
        `{ key: ${JSON.stringify(step.keyName)}, keyCode: ${step.code}, which: ${step.code}, bubbles: true }));`,
      );
      break;
    case 'field':
      lines.push(`${indent}field(document, ${JSON.stringify(step.id)}, ${JSON.stringify(step.value)});`);
      break;
    case 'fieldSelector':
      lines.push(`${indent}fieldBySelector(document, ${JSON.stringify(step.selector)}, ${JSON.stringify(step.value)});`);
      break;
    case 'switchTab':
      lines.push(
        `${indent}document.dispatchEvent(new dom.window.CustomEvent('fixture-activate-tab', { detail: ${step.tabId} }));`,
      );
      break;
    case 'tripleClick':
      lines.push(`${indent}rapidTripleClick(document, ${JSON.stringify(step.selector)});`);
      break;
    case 'pickTemuOption':
      lines.push(
        `${indent}await pickTemuOption(document, ${JSON.stringify(step.containerId)}, ${JSON.stringify(step.optionLabel)});`,
      );
      break;
    case 'choose':
      lines.push(`${indent}document.querySelectorAll(${JSON.stringify(step.selector)})[${step.index}]?.click();`);
      break;
    default:
      lines.push(`${indent}// TODO: translate custom action ${step.label}`);
      break;
  }
  return lines;
}

export function generateRegressionCode(analysis, { format = 'flow' } = {}) {
  const scenario = analysis.scenario in SCENARIO_META ? analysis.scenario : 'panel';
  const meta = SCENARIO_META[scenario];
  const width = analysis.width || meta.defaultWidth;
  const failureTitle = analysis.failure?.primaryViolation?.property
    || analysis.failure?.kind
    || 'trace-sequence';
  const testName = `regression(${scenario}-${width}): ${failureTitle}`;

  const needsFingerprintHelper = analysis.actions.steps.some(s => s.kind === 'click' && !s.id);
  const needsFieldSelectorHelper = analysis.actions.steps.some(s => s.kind === 'fieldSelector');
  const needsTripleClickHelper = analysis.actions.steps.some(s => s.kind === 'tripleClick');
  const needsTemuOptionHelper = analysis.actions.steps.some(s => s.kind === 'pickTemuOption');

  const helperLines = [];
  if (needsFingerprintHelper) {
    helperLines.push(
      `function clickByFingerprint(document, fp) {`,
      `  const candidates = [...document.querySelectorAll(fp.selector || fp.tag || '*')];`,
      `  const el = candidates.find(node => (!fp.role || node.getAttribute('role') === fp.role) && (!fp.text || (node.textContent || '').trim() === fp.text));`,
      `  assert.ok(el, 'Missing click target: ' + JSON.stringify(fp));`,
      `  el.click();`,
      `}`,
    );
  }
  if (needsFieldSelectorHelper) {
    helperLines.push(
      `function fieldBySelector(document, selector, value) {`,
      `  const el = document.querySelector(selector);`,
      `  assert.ok(el, 'Missing field: ' + selector);`,
      `  el.value = value;`,
      `  el.dispatchEvent(new document.defaultView.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));`,
      `}`,
    );
  }
  if (needsTripleClickHelper) {
    helperLines.push(
      `function rapidTripleClick(document, selector) {`,
      `  const el = document.querySelector(selector);`,
      `  assert.ok(el, 'Missing submit control: ' + selector);`,
      `  el.click(); el.click(); el.click();`,
      `}`,
    );
  }
  if (needsTemuOptionHelper) {
    helperLines.push(
      `async function pickTemuOption(document, containerId, label) {`,
      `  const container = document.getElementById(containerId);`,
      `  container.querySelector('.temu-select-trigger').click();`,
      `  await delay(20);`,
      `  const opt = [...container.querySelectorAll('.temu-select-option')].find(btn => btn.textContent.trim() === label);`,
      `  assert.ok(opt, 'Missing option ' + label);`,
      `  opt.click();`,
      `}`,
    );
  }

  const actionBody = analysis.actions.steps.flatMap(step => renderActionStatement(step, '    '));
  if (analysis.actions.trailingWaitCount > 0) {
    actionBody.push(`    await delay(50); // ${analysis.actions.trailingWaitCount} trailing Wait tick(s)`);
  }

  const assertionLines = [];
  if (analysis.failure?.kind === 'violation' && analysis.failure.primaryViolation) {
    const pv = analysis.failure.primaryViolation;
    assertionLines.push(`    // Original violation: ${pv.property} (${pv.kind})${pv.condition ? ` -> ${pv.condition}` : ''}`);
  } else if (analysis.failure?.kind === 'insufficient-coverage' && analysis.failure.missing?.length) {
    assertionLines.push(
      `    for (const req of ${JSON.stringify(analysis.failure.missing)}) {`,
      `      assert.ok(visits.has(req), 'Expected required visit: ' + req);`,
      `    }`,
    );
  }
  assertionLines.push(
    `    const finalState = state();`,
    `    for (const key of ${JSON.stringify(meta.invariants)}) {`,
    `      assert.ok(finalState[key], ${JSON.stringify(failureTitle)} + ' / ' + key + ' ' + JSON.stringify(finalState));`,
    `    }`,
    `    assert.deepEqual(errors, []);`,
  );

  if (format === 'standalone') {
    const lines = [
      `// Generated from Bombadil trace: ${analysis.source.tracePath}`,
      `// Scenario: ${scenario}-${width} | Failure: ${failureTitle} | Actions: ${analysis.actions.rawCount} -> ${analysis.actions.denoisedCount}`,
      `import assert from 'node:assert/strict';`,
      `import test from 'node:test';`,
      `import { setTimeout as delay } from 'node:timers/promises';`,
      `import { JSDOM, VirtualConsole } from 'jsdom';`,
      `import { instrumentedFixture } from '../../scripts/bombadil/browser-fixture.mjs';`,
      `import { ${meta.readerFn} } from ${JSON.stringify(meta.readerImport)};`,
      ``,
      `async function mount(html, width) {`,
      `  const errors = [];`,
      `  const visits = new Set();`,
      `  const virtualConsole = new VirtualConsole().on('jsdomError', e => errors.push(e)).on('error', (...args) => errors.push(args));`,
      `  const dom = new JSDOM(html, {`,
      `    url: 'https://fixture.invalid/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole,`,
      `    beforeParse(w) {`,
      `      w.navigator.sendBeacon = path => { visits.add(path.split('/').pop()); return true; };`,
      `      Object.assign(w, { innerWidth: width, TextEncoder, TextDecoder, structuredClone, ReadableStream, Response, CompressionStream, DecompressionStream });`,
      `      w.HTMLElement.prototype.scrollIntoView = () => {};`,
      `      w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };`,
      `      w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };`,
      `    },`,
      `  });`,
      `  return { dom, document: dom.window.document, errors, visits };`,
      `}`,
      ``,
      `async function until(check, label, timeoutMs = 8000) {`,
      `  const limit = Math.ceil(timeoutMs / 10);`,
      `  for (let n = 0; n < limit; n += 1) {`,
      `    if (check()) return;`,
      `    await delay(10);`,
      `  }`,
      `  assert.fail(label);`,
      `}`,
      ``,
      `function field(document, id, value) {`,
      `  const el = document.getElementById(id);`,
      `  assert.ok(el, 'Missing field #' + id);`,
      `  el.value = value;`,
      `  el.dispatchEvent(new document.defaultView.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));`,
      `}`,
      ...(helperLines.length ? ['', ...helperLines] : []),
      ``,
      `test(${JSON.stringify(testName)}, async () => {`,
      `  const { dom, document, errors, visits } = await mount(await instrumentedFixture(${JSON.stringify(scenario)}), ${width});`,
      `  const state = () => ${meta.readerFn}({ document });`,
      `  try {`,
      `    await until(() => ${meta.readyExpr}, 'boot ${scenario} fixture');`,
      ...actionBody,
      ...assertionLines,
      `  } finally {`,
      `    dom.window.close();`,
      `  }`,
      `});`,
      ``,
    ];
    return lines.join('\n');
  }

  // Default format: snippet ready to paste into `extension/tools/test_bombadil_flows.mjs`
  const lines = [
    `// Deterministic regression extracted from Bombadil trace (${scenario}-${width} / ${failureTitle})`,
    `// Source trace: ${analysis.source.tracePath}`,
    `// Denoised actions: ${analysis.actions.rawCount} raw -> ${analysis.actions.denoisedCount} minimal`,
    `{`,
    ...(helperLines.length ? helperLines.map(line => `  ${line}`) : []),
    `  const { document, dom, errors, visits } = await mount(await instrumentedFixture(${JSON.stringify(scenario)}), ${width});`,
    `  const state = () => ${meta.readerFn}({ document });`,
    `  try {`,
    `    await until(() => ${meta.readyExpr}, 'boot ${scenario} fixture');`,
    ...actionBody,
    ...assertionLines,
    `  } finally {`,
    `    dom.window.close();`,
    `  }`,
    `}`,
    ``,
  ];
  return lines.join('\n');
}

export async function analyzeFailedCaseDir(inputDir, { format = 'flow' } = {}) {
  let caseDir = resolve(inputDir);
  if (basename(caseDir) === 'trace.jsonl') {
    caseDir = dirname(dirname(caseDir));
  } else if (basename(caseDir) === 'trace') {
    caseDir = dirname(caseDir);
  }

  const runPath = join(caseDir, 'run.json');
  const reportPath = join(caseDir, 'report.json');
  const tracePath = join(caseDir, 'trace', 'trace.jsonl');

  const [runMeta, report, traceRaw] = await Promise.all([
    readJsonSafe(runPath),
    readJsonSafe(reportPath),
    readFile(tracePath, 'utf8'),
  ]);

  const entries = parseTraceJsonl(traceRaw);
  const inferred = basename(caseDir).match(/^([a-z0-9_-]+)-(\d+)$/i);
  const scenario = runMeta?.name || inferred?.[1] || 'panel';
  const width = Number.isInteger(runMeta?.width) ? runMeta.width : (inferred ? Number(inferred[2]) : 400);

  const failure = locateFirstFailure(entries, report);
  const endIndex = failure ? failure.traceIndex : Math.max(0, entries.length - 1);
  const actions = extractAndDenoiseActions(entries, endIndex);

  const propertySlug = toSafeSlug(
    failure?.primaryViolation?.property || failure?.kind || 'repro',
  );

  const analysis = {
    schemaVersion: 1,
    scenario,
    width,
    caseId: `${scenario}-${width}`,
    failed: Boolean(failure),
    source: {
      caseDir,
      runPath,
      reportPath: report ? reportPath : null,
      tracePath,
      commit: runMeta?.commit || null,
      bombadilVersion: runMeta?.version || null,
      chromeVersion: runMeta?.chromeVersion || null,
      reportStatus: report?.status || null,
    },
    traceEntriesCount: entries.length,
    failure,
    actions,
    suggestedFiles: {
      flowsFile: 'extension/tools/test_bombadil_flows.mjs',
      standaloneFile: `extension/tools/test_regression_${scenario}_${propertySlug}.mjs`,
    },
  };

  analysis.regressionCode = generateRegressionCode(analysis, { format });
  return analysis;
}

export function renderAnalysisSummary(analysis) {
  const lines = [];
  lines.push(`# Bombadil Trace → 确定性回归复现摘要 (${analysis.caseId})`);
  lines.push('');
  lines.push(`- 场景：\`${analysis.scenario}\` @ \`${analysis.width}px\``);
  lines.push(`- 报告状态：\`${analysis.source.reportStatus || 'unknown'}\` | Trace 步数：\`${analysis.traceEntriesCount}\``);
  lines.push(`- 动作去噪：\`${analysis.actions.rawCount}\` → \`${analysis.actions.denoisedCount}\` 步（移除 Wait=${analysis.actions.removedByRule.dropWait}, Scroll=${analysis.actions.removedByRule.dropScroll}, FieldOverwrite=${analysis.actions.removedByRule.coalesceFieldOverwrite}, Redundant=${analysis.actions.removedByRule.dropRedundantDuplicate}）`);
  if (analysis.failure) {
    lines.push(`- 首个失败定位：\`${analysis.failure.kind}\` @ trace #${analysis.failure.traceIndex}`);
    if (analysis.failure.primaryViolation) {
      const pv = analysis.failure.primaryViolation;
      lines.push(`  - 违规属性：\`${pv.property}\` (${pv.kind})`);
      if (pv.condition) lines.push(`  - 条件：\`${pv.condition}\``);
    }
    if (analysis.failure.exceptions?.length) {
      lines.push(`  - 未捕获异常：${JSON.stringify(analysis.failure.exceptions[0])}`);
    }
    if (analysis.failure.consoleErrors?.length) {
      lines.push(`  - 控制台错误：${JSON.stringify(analysis.failure.consoleErrors[0])}`);
    }
    if (analysis.failure.missing?.length) {
      lines.push(`  - 缺失必达状态：${analysis.failure.missing.map(s => `\`${s}\``).join(', ')}`);
    }
    if (analysis.failure.screenshot) {
      lines.push(`  - 截图：\`${analysis.failure.screenshot}\``);
    }
  } else {
    lines.push('- 首个失败定位：无 violation / error（通过 trace，仅提取去噪动作骨架）');
  }
  lines.push('');
  lines.push('## 最短前置动作序列');
  lines.push('');
  if (analysis.actions.steps.length === 0) {
    lines.push('_无前置用户动作（初始状态即触发）。_');
  } else {
    analysis.actions.steps.forEach((step, idx) => {
      const waitNote = step.waitedBefore > 0 ? ` _(after ${step.waitedBefore} Wait ticks)_` : '';
      lines.push(`${idx + 1}. [trace #${step.traceIndex}] \`${step.label}\`${waitNote}`);
    });
  }
  lines.push('');
  lines.push(`## 推荐沉淀位置`);
  lines.push(`- 主流程回归：\`${analysis.suggestedFiles.flowsFile}\``);
  lines.push(`- 或独立单测：\`${analysis.suggestedFiles.standaloneFile}\``);
  lines.push('');
  lines.push('## 确定性回归骨架代码');
  lines.push('');
  lines.push('```js');
  lines.push(analysis.regressionCode.trimEnd());
  lines.push('```');
  return `${lines.join('\n')}\n`;
}

export function parseTraceCliArgs(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'case-dir': { type: 'string' },
      format: { type: 'string', default: 'flow' },
      out: { type: 'string' },
      'summary-out': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const caseDir = values['case-dir'] || positionals[0] || '';
  if (!caseDir) {
    throw new Error('Expected --case-dir <dir> or positional <case-dir>');
  }
  if (!['flow', 'standalone'].includes(values.format)) {
    throw new Error(`Expected --format flow|standalone (got "${values.format}")`);
  }
  return {
    caseDir: resolve(caseDir),
    format: values.format,
    out: values.out ? resolve(values.out) : '',
    summaryOut: values['summary-out'] ? resolve(values['summary-out']) : '',
    json: Boolean(values.json),
  };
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
  process.stdout.on('error', err => {
    if (err?.code === 'EPIPE') process.exit(0);
    throw err;
  });
  const opts = parseTraceCliArgs();
  const analysis = await analyzeFailedCaseDir(opts.caseDir, { format: opts.format });
  if (opts.out) {
    await mkdir(dirname(opts.out), { recursive: true });
    await writeFile(opts.out, analysis.regressionCode, 'utf8');
  }
  if (opts.summaryOut) {
    await mkdir(dirname(opts.summaryOut), { recursive: true });
    await writeFile(opts.summaryOut, `${JSON.stringify(analysis, null, 2)}\n`, 'utf8');
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(analysis, null, 2)}\n`);
  } else {
    process.stdout.write(renderAnalysisSummary(analysis));
  }
}
