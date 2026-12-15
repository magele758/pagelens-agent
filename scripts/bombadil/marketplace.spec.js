import { always } from '@antithesishq/bombadil';
import { actions, extract, registerCustomAction } from '@antithesishq/bombadil/browser';
import { collectPointerControls, enter, pointerAction, probePointerTarget } from './dom-actions.js';
import { readMarketplace } from './marketplace-state.js';
export { noUncaughtExceptions } from '@antithesishq/bombadil/browser/defaults/properties';

const state = extract(readMarketplace);
const visited = extract(({ document }) => (document.documentElement.dataset.bombadilVisits || '').split(' ').filter(Boolean));

const switchTab = registerCustomAction('switchMarketplaceTab', async (document, window, id) => {
  document.dispatchEvent(new window.CustomEvent('fixture-activate-tab', { detail: id }));
  await new Promise(resolve => window.setTimeout(resolve, 35));
});

const enterSelector = registerCustomAction('enterBySelector', async (document, window, selector, value) => {
  const el = document.querySelector(selector);
  if (!el || el.disabled || el.closest('.hidden,[hidden]')) throw Error('Unavailable field: ' + selector);
  const details = el.closest('details');
  if (details && !details.open) details.open = true;
  el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  const probe = probePointerTarget(document, window, el);
  if (probe.inViewport && !probe.hit) {
    throw Error('Occluded field: ' + selector + ' covered by ' + probe.occluder);
  }
  el.focus();
  el.value = value;
  el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});

const rapidTripleClick = registerCustomAction('rapidTripleClick', async (document, window, selector) => {
  const el = document.querySelector(selector);
  if (!el || el.disabled || el.closest('.hidden,[hidden]')) throw Error('Unavailable submit control: ' + selector);
  el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  const probe = probePointerTarget(document, window, el);
  if (probe.inViewport && !probe.hit) {
    throw Error('Occluded submit control: ' + selector + ' covered by ' + probe.occluder);
  }
  const fire = () => el.click();
  fire();
  fire();
  fire();
});

const clickOptionText = registerCustomAction('clickTemuOption', async (document, window, containerId, label) => {
  const container = document.getElementById(containerId);
  if (!container) throw Error('Missing select container: ' + containerId);
  const menu = container.querySelector('.temu-select-menu');
  if (menu?.hidden) {
    const trigger = container.querySelector('.temu-select-trigger');
    trigger.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    trigger.click();
    await new Promise(resolve => window.setTimeout(resolve, 25));
  }
  const option = [...container.querySelectorAll('.temu-select-option')].find(btn => btn.textContent.trim() === label);
  if (!option) throw Error('Missing option ' + label + ' in ' + containerId);
  option.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  option.click();
});

const pointerLayout = extract(({ document, window }) => {
  const get = id => document.getElementById(id);
  const visible = el => !!el && !el.closest('.hidden,[hidden]');
  const openDialog = document.querySelector('dialog[open]');
  const failures = [];
  if (openDialog) {
    const closeBtn = openDialog.querySelector('[id$="-close"], [data-action="close"]');
    if (visible(closeBtn) && !closeBtn.disabled) {
      const probe = probePointerTarget(document, window, closeBtn);
      if (probe.inViewport && !probe.hit) {
        failures.push(`dialog(${openDialog.id}):close:occluded-by:${probe.occluder}`);
      }
    }
    const bgSettings = probePointerTarget(document, window, get('btn-settings'));
    if (bgSettings.inViewport && bgSettings.hit) {
      failures.push(`dialog(${openDialog.id}):should-block-btn-settings`);
    }
  }
  return { ok: failures.length === 0, failures };
});

const controls = extract(({ document, window }) => {
  const selectors = [
    '#btn-ptc-flow',
    '#btn-settings',
    '#btn-back',
    '#btn-send',
    '#settings-tab-advanced',
    '#settings-group-mx-approval > summary',
    '#mx-approval-pending button',
    '#workflow-catalog-close',
    '#workflow-platform button[data-platform]',
    '#workflow-catalog-dialog [data-workflow="product-listing"]',
    '#workflow-catalog-dialog [data-workflow="temu-product-listing"]',
    '#workflow-catalog-dialog [data-workflow="temu-hosted"]',
    '#workflow-catalog-dialog [data-workflow="tiktok-mx-draft"]',
    '#workflow-shortcuts [data-workflow="product-capture"]',
    '#workflow-shortcuts [data-workflow="tiktok-mx-draft"]',
    '#product-capture-save',
    '#product-capture-close',
    '#ptc-load-directory',
    '#ptc-load-manual-directory',
    '#ptc-batch-start',
    '#ptc-close',
    '#ptc-back',
    '#temu-listing-dialog [data-action="choose"]',
    '#temu-listing-dialog [data-action="run"]',
    '#temu-listing-dialog [data-action="close"]',
    '#temu-listing-dialog [data-action="back"]',
    '#temu-hosted-dialog input[name="approved"]',
    '#temu-hosted-dialog button[type="submit"][value="run"]',
    '#temu-hosted-dialog [data-action="close"]',
    '#temu-hosted-dialog [data-action="back"]',
  ];
  return collectPointerControls(document, window, selectors).map(item => {
    const el = document.querySelectorAll(item.selector)[item.index];
    return { ...item, platform: el?.dataset?.platform || '' };
  });
});

function pickControl(list, predicate) {
  return pointerAction(list.find(predicate));
}

function closeOpenDialog(current, list) {
  if (!current.openDialog) return null;
  const selMap = {
    'workflow-catalog-dialog': '#workflow-catalog-close',
    'product-capture-dialog': '#product-capture-close',
    'ptc-flow-dialog': '#ptc-close',
    'temu-listing-dialog': '#temu-listing-dialog [data-action="close"]',
    'temu-hosted-dialog': '#temu-hosted-dialog [data-action="close"]',
  };
  const sel = selMap[current.openDialog];
  return sel ? pickControl(list, c => c.selector === sel) : null;
}

function openCatalogWorkflow(current, list, platformId, workflowId) {
  if (current.view === 'settings') return pickControl(list, c => c.selector === '#btn-back');
  if (current.openDialog && current.openDialog !== 'workflow-catalog-dialog') {
    return closeOpenDialog(current, list);
  }
  if (current.openDialog !== 'workflow-catalog-dialog') {
    return pickControl(list, c => c.selector === '#btn-ptc-flow');
  }
  const wf = pickControl(list, c => c.selector === `#workflow-catalog-dialog [data-workflow="${workflowId}"]`);
  if (wf) return wf;
  return pickControl(list, c => c.selector === '#workflow-platform button[data-platform]' && c.platform === platformId);
}

export const zeroExternalNetworkCalls = always(() => state.current.zeroExternalFetch);
export const atMostOneWorkflowDialogOpen = always(() => state.current.dialogAgrees);
export const boundSkusNeverContainMismatches = always(() => state.current.boundSkusValid);
export const temuPerProductNotesNeverCrossTalk = always(() => state.current.temuNotesIsolated);
export const submitHandlersNeverDuplicate = always(() => state.current.noDuplicateSubmits);
export const marketplacePointerReachability = always(() => !state.current.ready || pointerLayout.current.ok);

export const exploreMarketplace = actions(() => {
  const current = state.current;
  if (!current.ready) return ['Wait'];
  const list = controls.current;
  const seen = visited.current;

  // Phase 1: Product Capture & Product Library SKU save (Amazon tab 20)
  if (!seen.includes('product-library-saved')) {
    if (current.openDialog && current.openDialog !== 'product-capture-dialog') {
      const close = closeOpenDialog(current, list);
      return close ? [close] : ['Wait'];
    }
    if (!current.captureOpen) {
      if (current.fixtureTabId !== 20) return [switchTab(20)];
      const cap = pickControl(list, c => c.selector === '#workflow-shortcuts [data-workflow="product-capture"]');
      return cap ? [cap] : ['Wait'];
    }
    if (!current.captureSummary.includes('SKU 2')) return ['Wait'];
    const save = pickControl(list, c => c.selector === '#product-capture-save');
    return save ? [save] : ['Wait'];
  }

  // Phase 2: Shopee valid SKU binding + rapid triple-click duplicate submit prevention
  if (!seen.includes('shopee-sku-bound')) {
    if (current.fixtureTabId !== 19) {
      const close = closeOpenDialog(current, list);
      if (close) return [close];
      return [switchTab(19)];
    }
    if (!current.ptcOpen) {
      const act = openCatalogWorkflow(current, list, 'shopee', 'product-listing');
      return act ? [act] : ['Wait'];
    }
    if (current.ptcStopVisible) return ['Wait'];
    if (!current.ptcJobsText.includes('Shopee Linen Shirt')) {
      const load = pickControl(list, c => c.selector === '#ptc-load-directory');
      return load ? [load] : ['Wait'];
    }
    if (current.ptcConcurrency !== '4') return [enter('ptc-batch-concurrency', '4')];
    if (!current.ptcStartDisabled) return [rapidTripleClick('#ptc-batch-start')];
    return ['Wait'];
  }

  // Phase 3: Shopee mismatched SKU strictly blocked without submitting
  if (!seen.includes('shopee-bad-sku-blocked')) {
    if (!current.ptcOpen) {
      const act = openCatalogWorkflow(current, list, 'shopee', 'product-listing');
      return act ? [act] : ['Wait'];
    }
    if (current.ptcStopVisible) return ['Wait'];
    if (!current.ptcJobsText.includes('Shopee Bad SKU Shirt')) {
      if (current.ptcManual !== '/offline/shopee-bad-sku') {
        return [enterSelector('#ptc-manual-directory', '/offline/shopee-bad-sku')];
      }
      const loadManual = pickControl(list, c => c.selector === '#ptc-load-manual-directory');
      return loadManual ? [loadManual] : ['Wait'];
    }
    if (!current.ptcStartDisabled && !current.ptcJobsText.includes('未找到唯一匹配的 SKU 行')) {
      const submit = pickControl(list, c => c.selector === '#ptc-batch-start');
      return submit ? [submit] : ['Wait'];
    }
    return ['Wait'];
  }

  // Phase 4: Shopee form restoration across close -> platform switch -> reopen
  if (!seen.includes('shopee-form-restored')) {
    if (current.ptcOpen) {
      if (current.ptcManual !== '/offline/shopee-restored') {
        return [enterSelector('#ptc-manual-directory', '/offline/shopee-restored')];
      }
      if (current.ptcConcurrency !== '6') return [enter('ptc-batch-concurrency', '6')];
      const back = pickControl(list, c => c.selector === '#ptc-back');
      return back ? [back] : ['Wait'];
    }
    if (current.openDialog === 'workflow-catalog-dialog' && !current.shopeeSwitchedPlatform) {
      const toTemu = pickControl(list, c => c.selector === '#workflow-platform button[data-platform]' && c.platform === 'temu');
      if (toTemu) return [toTemu];
    }
    const reopen = openCatalogWorkflow(current, list, 'shopee', 'product-listing');
    return reopen ? [reopen] : ['Wait'];
  }

  // Phase 5: Temu Listing multi-product notes isolation (Product A <-> Product B)
  if (!seen.includes('temu-notes-isolated')) {
    if (current.fixtureTabId !== 21) {
      const close = closeOpenDialog(current, list);
      if (close) return [close];
      return [switchTab(21)];
    }
    if (!current.temuOpen) {
      const act = openCatalogWorkflow(current, list, 'temu', 'temu-product-listing');
      return act ? [act] : ['Wait'];
    }
    if (!current.temuDirectorySummary.includes('3 件商品')) {
      const load = pickControl(list, c => c.selector === '#temu-listing-dialog [data-action="choose"]');
      return load ? [load] : ['Wait'];
    }
    if (current.temuProduct === 'Temu Insulated Bottle') {
      if (current.temuNotes !== 'SKU:BOTTLE-BLK-500 专属备注') {
        return [enter('temu-product-notes', 'SKU:BOTTLE-BLK-500 专属备注')];
      }
      return [clickOptionText('temu-product-item', 'Temu Yoga Mat')];
    }
    if (current.temuProduct === 'Temu Yoga Mat') {
      if (current.temuNotes !== 'SKU:MAT-GRN-6MM 专属备注') {
        return [enter('temu-product-notes', 'SKU:MAT-GRN-6MM 专属备注')];
      }
      return [clickOptionText('temu-product-item', 'Temu Insulated Bottle')];
    }
    return [clickOptionText('temu-product-item', 'Temu Insulated Bottle')];
  }

  // Phase 6: Temu Listing form restoration (site + per-product notes across close & reopen)
  if (!seen.includes('temu-form-restored')) {
    if (current.temuOpen) {
      if (current.temuSite !== '加拿大站') {
        return [clickOptionText('temu-listing-site', '加拿大站')];
      }
      const back = pickControl(list, c => c.selector === '#temu-listing-dialog [data-action="back"]');
      return back ? [back] : ['Wait'];
    }
    const reopen = openCatalogWorkflow(current, list, 'temu', 'temu-product-listing');
    return reopen ? [reopen] : ['Wait'];
  }

  // Phase 7: Temu Listing valid SKU binding + rapid triple-click dedup
  if (!seen.includes('temu-sku-bound')) {
    if (!current.temuOpen) {
      const act = openCatalogWorkflow(current, list, 'temu', 'temu-product-listing');
      return act ? [act] : ['Wait'];
    }
    if (current.temuStopVisible) return ['Wait'];
    if (current.temuProduct !== 'Temu Insulated Bottle') {
      return [clickOptionText('temu-product-item', 'Temu Insulated Bottle')];
    }
    if (!current.temuCategory.includes('运动杯')) {
      return ['Wait'];
    }
    if (!current.temuRunDisabled) return [rapidTripleClick('#temu-listing-dialog [data-action="run"]')];
    return ['Wait'];
  }

  // Phase 8: Temu Listing bad SKU blocked (SKU_ROWS_MISSING, temuSubmitCount stays 1)
  if (!seen.includes('temu-bad-sku-blocked')) {
    if (!current.temuOpen) {
      const act = openCatalogWorkflow(current, list, 'temu', 'temu-product-listing');
      return act ? [act] : ['Wait'];
    }
    if (current.temuStopVisible) return ['Wait'];
    if (current.temuProduct !== 'Temu Bad SKU Mug') {
      return [clickOptionText('temu-product-item', 'Temu Bad SKU Mug')];
    }
    if (!current.temuRunDisabled && !current.temuIssuesText.includes('SKU')) {
      const run = pickControl(list, c => c.selector === '#temu-listing-dialog [data-action="run"]');
      return run ? [run] : ['Wait'];
    }
    return ['Wait'];
  }

  // Phase 9: Temu Hosted unsaved form draft restoration across close & reopen
  if (!seen.includes('hosted-form-restored')) {
    if (current.hostedOpen) {
      if (current.hostedMargin !== '35') return [enterSelector('#temu-hosted-dialog input[name="marginPct"]', '35')];
      if (current.hostedRoot !== '/offline/hosted-restored') return [enterSelector('#temu-hosted-dialog input[name="root"]', '/offline/hosted-restored')];
      if (current.hostedPrice !== '99') return [enterSelector('#temu-hosted-dialog input[name="term-price"]', '99')];
      const back = pickControl(list, c => c.selector === '#temu-hosted-dialog [data-action="back"]');
      return back ? [back] : ['Wait'];
    }
    const openHosted = openCatalogWorkflow(current, list, 'temu', 'temu-hosted');
    return openHosted ? [openHosted] : ['Wait'];
  }

  // Phase 10: Temu Hosted rapid triple-click duplicate-submit lock (hostedRunCount === 1)
  if (!seen.includes('hosted-dedup-submitted')) {
    if (!current.hostedOpen) {
      const openHosted = openCatalogWorkflow(current, list, 'temu', 'temu-hosted');
      return openHosted ? [openHosted] : ['Wait'];
    }
    if (!current.hostedApproved) {
      const approve = pickControl(list, c => c.selector === '#temu-hosted-dialog input[name="approved"]');
      return approve ? [approve] : ['Wait'];
    }
    if (!current.hostedRunDisabled && current.telemetry.hostedRunCount === 0) {
      return [rapidTripleClick('#temu-hosted-dialog button[type="submit"][value="run"]')];
    }
    return ['Wait'];
  }

  // Phase 11: TikTok MX draft entry (Tab 24 shortcut), SKU A -> SKU B switch, bad SKU strictly blocked
  if (!seen.includes('tiktok-sku-bound-and-blocked')) {
    if (current.openDialog) {
      const close = closeOpenDialog(current, list);
      return close ? [close] : ['Wait'];
    }
    if (current.sendIsStop) return ['Wait'];
    if (current.fixtureTabId !== 24) return [switchTab(24)];
    if (!current.msgsText.includes('[TIKTOK-MX:BOUND:A]')) {
      if (!current.composerValue.startsWith('使用「TikTok 墨西哥商品草稿」')) {
        const sc = pickControl(list, c => c.selector === '#workflow-shortcuts [data-workflow="tiktok-mx-draft"]');
        if (sc) return [sc];
        const fromCat = openCatalogWorkflow(current, list, 'tiktok-shop', 'tiktok-mx-draft');
        return fromCat ? [fromCat] : ['Wait'];
      }
      if (!current.composerValue.includes('[TIKTOK-MX:VALID-A]')) {
        return [enter('input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:VALID-A]')];
      }
      const send = pickControl(list, c => c.selector === '#btn-send');
      return send ? [send] : ['Wait'];
    }
    if (!current.msgsText.includes('[TIKTOK-MX:BOUND:B]')) {
      if (current.composerValue !== '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:VALID-B]') {
        return [enter('input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:VALID-B]')];
      }
      const send = pickControl(list, c => c.selector === '#btn-send');
      return send ? [send] : ['Wait'];
    }
    if (!current.msgsText.includes('[TIKTOK-MX:SKU-BLOCKED]')) {
      if (current.composerValue !== '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:BAD-SKU]') {
        return [enter('input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:BAD-SKU]')];
      }
      const send = pickControl(list, c => c.selector === '#btn-send');
      return send ? [send] : ['Wait'];
    }
    return ['Wait'];
  }

  // Phase 12: TikTok MX duplicate submit lock + MX approval watch cancel lock
  if (!seen.includes('tiktok-dedup-submitted')) {
    if (current.openDialog) {
      const close = closeOpenDialog(current, list);
      return close ? [close] : ['Wait'];
    }
    if (current.sendIsStop) return ['Wait'];
    if (!current.msgsText.includes('[TIKTOK-MX:SUBMITTED:draft-01]')) {
      if (current.composerValue !== '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:SUBMIT:draft-01]') {
        return [enter('input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:SUBMIT:draft-01]')];
      }
      const send = pickControl(list, c => c.selector === '#btn-send');
      return send ? [send] : ['Wait'];
    }
    if (!current.msgsText.includes('[TIKTOK-MX:DEDUP:draft-01]')) {
      if (current.composerValue !== '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:SUBMIT:draft-01]') {
        return [enter('input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:SUBMIT:draft-01]')];
      }
      const send = pickControl(list, c => c.selector === '#btn-send');
      return send ? [send] : ['Wait'];
    }
    if (current.view !== 'settings') {
      const openSettings = pickControl(list, c => c.selector === '#btn-settings');
      return openSettings ? [openSettings] : ['Wait'];
    }
    if (current.settingsBasic) {
      const adv = pickControl(list, c => c.selector === '#settings-tab-advanced');
      return adv ? [adv] : ['Wait'];
    }
    if (!current.mxApprovalOpen) {
      const toggle = pickControl(list, c => c.selector === '#settings-group-mx-approval > summary');
      return toggle ? [toggle] : ['Wait'];
    }
    if (current.mxPendingCount > 0 && current.telemetry.mxApprovalCancelCount === 0) {
      return [rapidTripleClick('#mx-approval-pending button')];
    }
    return ['Wait'];
  }

  // Phase 13: Random property-based exploration across marketplace dialogs, tabs, and non-submitting controls
  const options = [];
  for (const control of list) {
    if ([
      '#ptc-batch-start',
      '#temu-listing-dialog [data-action="run"]',
      '#temu-hosted-dialog button[type="submit"][value="run"]',
      '#btn-send',
    ].includes(control.selector)) continue;
    const act = pointerAction(control);
    if (act) options.push(act);
  }
  if (!current.openDialog && current.view === 'chat') {
    options.push(switchTab(19), switchTab(20), switchTab(21), switchTab(22), switchTab(24));
  }
  if (current.temuOpen && current.temuDirectorySummary.includes('3 件商品')) {
    options.push(
      clickOptionText('temu-product-item', 'Temu Insulated Bottle'),
      clickOptionText('temu-product-item', 'Temu Yoga Mat'),
    );
  }
  return options.length ? options : ['Wait'];
});
