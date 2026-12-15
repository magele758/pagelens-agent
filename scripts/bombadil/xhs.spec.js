import { always } from '@antithesishq/bombadil';
import { actions, extract } from '@antithesishq/bombadil/browser';
import { collectPointerControls, enter, pointerAction, probePointerTarget } from './dom-actions.js';
import { readXhs } from './xhs-state.js';
export { noUncaughtExceptions } from '@antithesishq/bombadil/browser/defaults/properties';

const xhs = extract(readXhs);
const visited = extract(({ document }) => (document.documentElement.dataset.bombadilVisits || '').split(' ').filter(Boolean));

const REACHABLE = [
  '#xhs-lead-select-0',
  '#xhs-lead-select-1',
  '#xhs-lead-select-2',
  '#xhs-intent-filter',
  '#xhs-reanalyze',
  '#xhs-export-json',
  '#xhs-export-csv',
  '#xhs-upload-crm',
  '#xhs-suggest-keywords',
];

const pointerLayout = extract(({ document, window }) => {
  const get = id => document.getElementById(id);
  const visible = el => !!el && !el.closest('.hidden,[hidden]');
  const dialog = get('xhs-lead-dialog');
  const failures = [];
  if (dialog?.open) {
    for (const id of ['xhs-close', 'xhs-back']) {
      const el = get(id);
      if (visible(el) && !el.disabled) {
        const probe = probePointerTarget(document, window, el);
        if (probe.inViewport && !probe.hit) {
          failures.push(`${id}:occluded-by:${probe.occluder}`);
        }
      }
    }
    const bgSettings = probePointerTarget(document, window, get('btn-settings'));
    if (bgSettings.inViewport && bgSettings.hit) {
      failures.push('xhs-dialog-should-block-btn-settings');
    }
    for (const selector of REACHABLE) {
      const el = document.querySelector(selector);
      if (!visible(el) || el.disabled) continue;
      const probe = probePointerTarget(document, window, el);
      if (probe.inViewport && !probe.hit) {
        failures.push(`${selector}:occluded-by:${probe.occluder}`);
      }
    }
  }
  return { ok: failures.length === 0, failures };
});

const controls = extract(({ document, window }) => collectPointerControls(document, window, [
  '#workflow-shortcuts [data-workflow="xhs-lead-discovery"]',
  '#btn-ptc-flow',
  '#workflow-platform button[data-platform="xiaohongshu"]',
  '#workflow-catalog-dialog [data-workflow="xhs-lead-discovery"]',
  ...REACHABLE,
  '#xhs-select-all',
  '#xhs-invert-selection',
  '#xhs-use-model',
  '#xhs-close',
]));

function pickControl(list, selector) {
  return pointerAction(list.find(c => c.selector === selector));
}

export const zeroExternal = always(() => xhs.current.zeroExternal);
export const noOutreachControls = always(() => xhs.current.noOutreachControls);
export const filterAgrees = always(() => xhs.current.filterAgrees);
export const xhsPointerReachability = always(() => !xhs.current.ready || pointerLayout.current.ok);

function ensureOnlyLead(current, list, targetIndex) {
  for (const idx of [0, 1, 2]) {
    const isChecked = current.checkedIndices.includes(idx);
    const wantChecked = idx === targetIndex;
    if (isChecked !== wantChecked) {
      const act = pickControl(list, `#xhs-lead-select-${idx}`);
      if (act) return act;
    }
  }
  return null;
}

export const exploreXhs = actions(() => {
  const current = xhs.current;
  if (!current.ready) return ['Wait'];
  const list = controls.current;
  const seen = visited.current;

  if (!current.dialogOpen) {
    const shortcut = pickControl(list, '#workflow-shortcuts [data-workflow="xhs-lead-discovery"]');
    if (shortcut) return [shortcut];
    const fromCatalog = pickControl(list, '#workflow-catalog-dialog [data-workflow="xhs-lead-discovery"]');
    if (fromCatalog) return [fromCatalog];
    const xhsChip = pickControl(list, '#workflow-platform button[data-platform="xiaohongshu"]');
    if (xhsChip) return [xhsChip];
    const openCat = pickControl(list, '#btn-ptc-flow');
    return openCat ? [openCat] : ['Wait'];
  }
  if (!current.leadsReady || current.stopVisible) return ['Wait'];
  if (!seen.includes('xhs-opened') || !seen.includes('insight-visible')) return ['Wait'];

  if (!seen.includes('intent-filtered')) {
    if (current.filter !== 'high') return [enter('xhs-intent-filter', 'high')];
    return ['Wait'];
  }
  if (!seen.includes('lead-selected')) {
    const sel = ensureOnlyLead(current, list, 0);
    return sel ? [sel] : ['Wait'];
  }
  if (!seen.includes('exported-json')) {
    const exp = pickControl(list, '#xhs-export-json');
    return exp ? [exp] : ['Wait'];
  }
  if (!seen.includes('exported-csv')) {
    const exp = pickControl(list, '#xhs-export-csv');
    return exp ? [exp] : ['Wait'];
  }
  if (!seen.includes('keywords-suggested')) {
    const suggest = pickControl(list, '#xhs-suggest-keywords');
    return suggest ? [suggest] : ['Wait'];
  }
  if (!seen.includes('crm-uploaded')) {
    const upload = pickControl(list, '#xhs-upload-crm');
    return upload ? [upload] : ['Wait'];
  }
  if (!seen.includes('reanalyzed')) {
    const again = pickControl(list, '#xhs-reanalyze');
    return again ? [again] : ['Wait'];
  }

  const options = [];
  for (const sel of ['#xhs-lead-select-0', '#xhs-lead-select-1', '#xhs-lead-select-2', '#xhs-export-json', '#xhs-export-csv', '#xhs-upload-crm', '#xhs-reanalyze', '#xhs-suggest-keywords', '#xhs-select-all', '#xhs-invert-selection', '#xhs-use-model']) {
    const act = pickControl(list, sel);
    if (act) options.push(act);
  }
  options.push(
    enter('xhs-intent-filter', 'all'),
    enter('xhs-intent-filter', 'qualified'),
    enter('xhs-intent-filter', 'high'),
    enter('xhs-intent-filter', 'medium'),
    enter('xhs-intent-filter', 'signaled'),
  );
  return options.length ? options : ['Wait'];
});
