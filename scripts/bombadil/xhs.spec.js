import { always } from '@antithesishq/bombadil';
import { actions, extract } from '@antithesishq/bombadil/browser';
import { collectPointerControls, enter, pointerAction, probePointerTarget } from './dom-actions.js';
import { readXhs } from './xhs-state.js';
export { noUncaughtExceptions } from '@antithesishq/bombadil/browser/defaults/properties';

const DEFAULT_SAFE_TEMPLATE = '你好，看到你在关注这个话题。你最希望解决哪个具体问题？';
const CUSTOM_LEAD_A_TEMPLATE = 'LeadA定制演练文案：{nickname}，可以一起复盘广告投放吗？';
const NEUTRAL_CUSTOM_TEMPLATE = '通用演练模板：{nickname}，方便交流一下当前流程吗？';
const SENSITIVE_TEMPLATE = '加微信私聊详情，发你报价单';

const xhs = extract(readXhs);
const visited = extract(({ document }) => (document.documentElement.dataset.bombadilVisits || '').split(' ').filter(Boolean));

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
    for (const selector of ['#xhs-lead-select-0', '#xhs-lead-select-1', '#xhs-lead-select-2', '#xhs-run-outreach', '#xhs-fill-dm-draft']) {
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

const controls = extract(({ document, window }) => {
  const selectors = [
    '#workflow-shortcuts [data-workflow="xhs-lead-discovery"]',
    '#btn-ptc-flow',
    '#workflow-platform button[data-platform="xiaohongshu"]',
    '#workflow-catalog-dialog [data-workflow="xhs-lead-discovery"]',
    '#xhs-lead-select-0',
    '#xhs-lead-select-1',
    '#xhs-lead-select-2',
    '#xhs-run-outreach',
    '#xhs-fill-dm-draft',
    '#xhs-real-send-toggle',
    '#xhs-use-model',
    '#xhs-close',
  ];
  return collectPointerControls(document, window, selectors);
});

function pickControl(list, selector) {
  return pointerAction(list.find(c => c.selector === selector));
}

export const zeroRealSendInRehearsal = always(() => xhs.current.zeroRealSend);
export const noStaleLeadCopyLeak = always(() => xhs.current.noStaleLeadCopyLeak);
export const draftButtonMatchesSelectedLead = always(() => xhs.current.draftButtonMatchesSelection);
export const sensitiveTemplatesBlockOutreach = always(() => xhs.current.sensitiveGuardAgrees);
export const liveSendRequiresExplicitConfirm = always(() => xhs.current.liveSendGuardAgrees);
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

  // Phase 1: Open XHS lead discovery panel via real pointer click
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

  // Phase 2: Lead A single-DM rehearsal preview
  if (!seen.includes('lead-a-dm-preview')) {
    if (current.channel !== 'dm') return [enter('xhs-channel', 'dm')];
    if (current.realSendChecked) {
      const off = pickControl(list, '#xhs-real-send-toggle');
      return off ? [off] : ['Wait'];
    }
    const sel = ensureOnlyLead(current, list, 0);
    if (sel) return [sel];
    const run = pickControl(list, '#xhs-run-outreach');
    return run ? [run] : ['Wait'];
  }

  // Phase 3: Lead A offline DM draft prefill (zero real send, zero ledger write)
  if (!seen.includes('lead-a-draft-prefilled')) {
    const fill = pickControl(list, '#xhs-fill-dm-draft');
    if (fill) return [fill];
    const run = pickControl(list, '#xhs-run-outreach');
    return run ? [run] : ['Wait'];
  }

  // Phase 4: Switch from Lead A -> Lead B; old Lead A prefill receipt & copy must immediately vanish
  if (!seen.includes('lead-b-invalidated-old')) {
    const sel = ensureOnlyLead(current, list, 1);
    return sel ? [sel] : ['Wait'];
  }

  // Phase 5: Refresh DM rehearsal for Lead B
  if (!seen.includes('lead-b-dm-refreshed')) {
    const sel = ensureOnlyLead(current, list, 1);
    if (sel) return [sel];
    const run = pickControl(list, '#xhs-run-outreach');
    return run ? [run] : ['Wait'];
  }

  // Phase 6: Edit custom template for Lead A, preview Lead A, then switch to Lead B -> custom preview invalidated
  if (!seen.includes('lead-a-custom-edited-invalidated')) {
    const sawCustom = current.sawCustomLeadA || (current.previewVisible && current.previewText.includes('LeadA定制演练文案'));
    if (!sawCustom && current.templatesValue !== CUSTOM_LEAD_A_TEMPLATE) {
      return [enter('xhs-templates', CUSTOM_LEAD_A_TEMPLATE)];
    }
    if (!sawCustom) {
      const sel = ensureOnlyLead(current, list, 0);
      if (sel) return [sel];
      const run = pickControl(list, '#xhs-run-outreach');
      return run ? [run] : ['Wait'];
    }
    const selB = ensureOnlyLead(current, list, 1);
    return selB ? [selB] : ['Wait'];
  }

  // Phase 7: Sensitive words block rehearsal
  if (!seen.includes('sensitive-word-blocked')) {
    return [enter('xhs-templates', SENSITIVE_TEMPLATE)];
  }

  // Phase 8: Cooldown lead (Lead C) blocked without offering draft prefill
  if (!seen.includes('cooldown-lead-blocked')) {
    if (current.safetyError || current.templatesValue !== DEFAULT_SAFE_TEMPLATE) {
      return [enter('xhs-templates', DEFAULT_SAFE_TEMPLATE)];
    }
    const selC = ensureOnlyLead(current, list, 2);
    if (selC) return [selC];
    const run = pickControl(list, '#xhs-run-outreach');
    return run ? [run] : ['Wait'];
  }

  // Phase 9: Live-send toggle without confirmation strictly blocks execution and resets cleanly
  if (!seen.includes('live-toggle-guarded')) {
    const selA = ensureOnlyLead(current, list, 0);
    if (selA) return [selA];
    const toggle = pickControl(list, '#xhs-real-send-toggle');
    return toggle ? [toggle] : ['Wait'];
  }

  // Phase 10: Unconstrained random property-based exploration inside XHS rehearsal
  const options = [];
  for (const sel of ['#xhs-lead-select-0', '#xhs-lead-select-1', '#xhs-lead-select-2', '#xhs-run-outreach', '#xhs-fill-dm-draft', '#xhs-real-send-toggle', '#xhs-use-model']) {
    const act = pickControl(list, sel);
    if (act) options.push(act);
  }
  options.push(
    enter('xhs-channel', 'dm'),
    enter('xhs-channel', 'comment_reply'),
    enter('xhs-policy-tier', 'conservative'),
    enter('xhs-policy-tier', 'standard'),
    enter('xhs-templates', DEFAULT_SAFE_TEMPLATE),
    enter('xhs-templates', NEUTRAL_CUSTOM_TEMPLATE),
    enter('xhs-templates', SENSITIVE_TEMPLATE),
  );
  return options.length ? options : ['Wait'];
});
