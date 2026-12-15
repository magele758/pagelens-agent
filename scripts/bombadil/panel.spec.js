import { always } from '@antithesishq/bombadil';
import { actions, extract, registerCustomAction } from '@antithesishq/bombadil/browser';
import { collectPointerControls, enter, pointerAction, probePointerTarget } from './dom-actions.js';
import { readPanel } from './panel-state.js';
export { noUncaughtExceptions } from '@antithesishq/bombadil/browser/defaults/properties';

const panel = extract(readPanel);
const settingsLayout = extract(({ document }) => {
  const get = id => document.getElementById(id);
  const rect = id => get(id).getBoundingClientRect();
  const active = !get('view-settings').classList.contains('hidden');
  if (!active) return { basic: false, native: false };
  const basic = !get('settings-basic').hidden;
  if (basic) {
    const model = rect('settings-text-model');
    const card = rect('block-text');
    return {
      basic,
      modelLayout: model.width >= card.width * 0.6 &&
        model.bottom <= rect('settings-provider-manager').top + 1,
      appearanceLayout: [rect('answer-lang'), rect('ui-font')].every(
        control => control.width >= 90 && control.bottom <= get('block-answer').querySelector('.theme-picker').getBoundingClientRect().top + 1),
    };
  }
  const native = get('settings-group-native').open;
  if (!native) return { basic, native };
  const inputs = [...get('irreversible-list').querySelectorAll('input[type=checkbox]')];
  return {
    basic, native,
    consentLayout: inputs.length > 0 && inputs.every(input => {
      const checkbox = input.getBoundingClientRect();
      const label = input.labels[0];
      const text = document.createRange();
      text.setStartAfter(input);
      text.setEndAfter(label.lastChild);
      const firstLine = [...text.getClientRects()].find(part => part.width >= 1);
      const gap = firstLine && firstLine.left - checkbox.right;
      return checkbox.width >= 12 && checkbox.width <= 24 &&
        checkbox.height >= 12 && checkbox.height <= 24 && gap >= 3 && gap <= 18;
    }),
  };
});

const pointerLayout = extract(({ document, window }) => {
  const get = id => document.getElementById(id);
  const visible = el => !!el && !el.closest('.hidden,[hidden]');
  const probeId = id => probePointerTarget(document, window, get(id));
  const hitOf = id => probeId(id).hit;

  const openDialog = document.querySelector('dialog[open]');
  const hitlOpen = visible(get('hitl-modal'));
  const viewChat = visible(get('view-chat'));
  const viewHistory = visible(get('view-history'));
  const viewSettings = visible(get('view-settings'));
  const viewReview = visible(get('view-review'));
  const pane = get('sidechat-pane');
  const sidechatOpen = viewChat && visible(pane);
  const threadOpen = sidechatOpen && visible(get('sc-thread-view'));
  const wide = (get('view-chat').clientWidth || window.innerWidth) >= 680;

  const failures = [];
  const expectHit = (label, elOrId) => {
    const el = typeof elOrId === 'string' ? get(elOrId) : elOrId;
    if (!visible(el) || el.disabled) return;
    const probe = probePointerTarget(document, window, el);
    if (!probe.hit) failures.push(`${label}:expected-hit(${probe.inViewport ? 'occluded-by:' + probe.occluder : 'off-viewport'})`);
  };
  const expectOccluded = (label, elOrId) => {
    const el = typeof elOrId === 'string' ? get(elOrId) : elOrId;
    if (!visible(el)) return;
    const probe = probePointerTarget(document, window, el);
    if (probe.inViewport && probe.hit) failures.push(`${label}:expected-occluded`);
  };

  // Verify production focus-mode.css & merchant-mode.css stay applied in live browser layout.
  const focusStage = document.querySelector('.focus-stage');
  if (!focusStage || window.getComputedStyle(focusStage).display !== 'flex') {
    failures.push('focus-stage:expected-flex');
  }
  for (const hiddenId of ['btn-focus-rail-toggle', 'focus-mode-badge', 'merchant-conn-badge']) {
    const el = get(hiddenId);
    if (el && window.getComputedStyle(el).display !== 'none') {
      failures.push(`${hiddenId}:expected-hidden`);
    }
  }

  if (openDialog) {
    const closeBtn = openDialog.querySelector('[id$="-close"], [id$="-back"]');
    if (closeBtn) expectHit(`dialog(${openDialog.id}):close`, closeBtn);
    expectOccluded('dialog-blocks-header-settings', 'btn-settings');
  } else if (hitlOpen) {
    expectHit('hitl-approve', 'btn-hitl-approve');
    expectHit('hitl-reject', 'btn-hitl-reject');
    expectOccluded('hitl-blocks-send', 'btn-send');
    expectOccluded('hitl-blocks-input', 'input');
  } else if (viewChat) {
    for (const id of [
      'btn-sidechat-header', 'btn-new', 'btn-history', 'btn-debug-export',
      'btn-review', 'btn-obsidian', 'btn-ptc-flow', 'btn-open-tab', 'btn-settings',
    ]) {
      expectHit('header:' + id, id);
    }
    if (sidechatOpen) {
      expectHit('sidechat:close', 'btn-sc-close');
      expectHit('sidechat:list', 'btn-sc-list');
      expectHit('sidechat:new', 'btn-sc-new');
      if (threadOpen) {
        expectHit('sidechat:resolve', 'btn-sc-resolve');
        expectHit('sidechat:input', 'sc-input');
      }
      if (wide) {
        expectHit('split:send', 'btn-send');
        expectHit('split:input', 'input');
      } else {
        expectOccluded('drawer-blocks-send', 'btn-send');
        expectOccluded('drawer-blocks-input', 'input');
      }
    } else {
      expectHit('chat:send', 'btn-send');
      expectHit('chat:input', 'input');
      expectHit('chat:clear-ref', 'btn-clear-ref');
      for (const tabBtn of document.querySelectorAll('.session-tab-main')) {
        const probe = probePointerTarget(document, window, tabBtn);
        if (probe.inViewport && !probe.hit) {
          failures.push(`session-tab:occluded-by:${probe.occluder}`);
        }
      }
      for (const shortcutBtn of document.querySelectorAll('#workflow-shortcut-items [data-workflow]')) {
        const probe = probePointerTarget(document, window, shortcutBtn);
        if (probe.inViewport && !probe.hit) {
          failures.push(`shortcut(${shortcutBtn.dataset.workflow}):occluded-by:${probe.occluder}`);
        }
      }
    }
  } else if (viewHistory) {
    expectHit('history:back', 'btn-hist-back');
  } else if (viewSettings) {
    expectHit('settings:back', 'btn-back');
    expectHit('settings:tab-basic', 'settings-tab-basic');
    expectHit('settings:tab-advanced', 'settings-tab-advanced');
  } else if (viewReview) {
    expectHit('review:back', 'btn-review-back');
  }

  return {
    ok: failures.length === 0,
    failures,
    composerReachable: !openDialog && !hitlOpen && viewChat && hitOf('input') && hitOf('btn-send'),
    sidechatInputReachable: !openDialog && !hitlOpen && threadOpen && hitOf('sc-input'),
  };
});

const switchTab = registerCustomAction('switchFixtureTab', async (document, window, id) => {
  document.dispatchEvent(new window.CustomEvent('fixture-activate-tab', { detail: id }));
  await new Promise(resolve => window.setTimeout(resolve, 35));
});

export const oneActiveView = always(() => !panel.current.ready || panel.current.viewAgrees);
export const branchBelongsToSession = always(() => panel.current.threadAgrees);
export const branchDraftIsIsolated = always(() => panel.current.draftIsLocal);
export const composerDraftIsIsolated = always(() => panel.current.composerDraftIsolated);
export const drawerMatchesHeader = always(() => !panel.current.ready || panel.current.paneAgrees);
export const mediaControlsMatchPanels = always(() => !panel.current.ready || panel.current.mediaAgrees);
export const historyMatchesSearchAndDisclosure = always(() => panel.current.historyMatches);
export const basicSettingsControlsHaveRoom = always(() => !settingsLayout.current.basic ||
  (settingsLayout.current.modelLayout && settingsLayout.current.appearanceLayout));
export const consentCheckboxesStayByTheirLabels = always(() => !settingsLayout.current.native ||
  settingsLayout.current.consentLayout);
export const parallelTabsMatchActiveSession = always(() => panel.current.tabSessionAgrees);
export const parallelStreamsHaveNoCrossTalk = always(() => panel.current.streamNoCrossTalk);
export const hitlQueueAndNoDuplicateExecution = always(() => panel.current.hitlAgrees);
export const atMostOneWorkflowDialogOpen = always(() => panel.current.dialogAgrees);
export const marketplaceShortcutsMatchTab = always(() => !panel.current.ready || panel.current.shortcutsMatch);
export const pointerReachabilityMatchesLayout = always(() => !panel.current.ready || pointerLayout.current.ok);

const visited = extract(({ document }) => (document.documentElement.dataset.bombadilVisits || '').split(' ').filter(Boolean));
const controls = extract(({ document, window }) => {
  const selectors = [
    '#btn-history', '#btn-hist-back', '#btn-hist-sort-recent', '#btn-hist-sort-domain', '.hist-main', '.lab-toggle',
    '#btn-review', '#btn-review-back',
    '#btn-settings', '#btn-back', '#settings-tab-basic', '#settings-tab-advanced', '#settings-group-native > summary',
    '#btn-sidechat-header', '#btn-sc-list', '#btn-sc-close', '#btn-sc-resolve',
    '#btn-clear-ref', '#btn-send', '.session-tab-main',
    '#btn-hitl-approve', '#btn-hitl-reject',
    '#btn-ptc-flow', '#workflow-catalog-close',
    '#workflow-platform button[data-platform]',
    '#workflow-catalog-dialog [data-workflow="campaign-data"]',
    '#workflow-catalog-dialog [data-workflow="product-listing"]',
    '#workflow-catalog-dialog [data-workflow="shein-product-listing"]',
    '#workflow-catalog-dialog [data-workflow="tiktok-mx-draft"]',
    '#ptc-back', '#shopee-marketing-back', '#shopee-marketing-close',
    '#shein-listing-back', '#shein-listing-close',
    '#workflow-shortcuts [data-workflow="identify-tab"]',
    '#workflow-shortcuts [data-workflow="campaign-data"]',
  ];
  return collectPointerControls(document, window, selectors).map(item => {
    const el = document.querySelectorAll(item.selector)[item.index];
    const tab = item.selector === '.session-tab-main' ? el?.closest('.session-tab') : null;
    return {
      ...item,
      sessionId: tab?.dataset.sessionId || '',
      platform: el?.dataset?.platform || '',
    };
  });
});

function pickControl(list, predicate) {
  const match = list.find(predicate);
  return pointerAction(match);
}

function closeOpenDialog(list, dialogId) {
  if (!dialogId) return null;
  const order = dialogId === 'workflow-catalog-dialog'
    ? ['#workflow-catalog-close']
    : dialogId === 'shopee-marketing-dialog'
      ? ['#shopee-marketing-close', '#shopee-marketing-back']
      : dialogId === 'ptc-flow-dialog'
        ? ['#ptc-back']
        : dialogId === 'shein-listing-dialog'
          ? ['#shein-listing-close', '#shein-listing-back']
          : ['#workflow-catalog-close'];
  for (const sel of order) {
    const act = pickControl(list, c => c.selector === sel);
    if (act) return act;
  }
  return null;
}

function returnToUnobstructedChat(current, list) {
  if (current.openDialog) {
    const act = closeOpenDialog(list, current.openDialog);
    if (act) return act;
  }
  if (current.view === 'settings') return pickControl(list, c => c.selector === '#btn-back');
  if (current.view === 'history') return pickControl(list, c => c.selector === '#btn-hist-back');
  if (current.view === 'review') return pickControl(list, c => c.selector === '#btn-review-back');
  if (!current.wide && current.open) return pickControl(list, c => c.selector === '#btn-sc-close');
  return null;
}

export const navigatePanel = actions(() => {
  const current = panel.current;
  if (!current.ready) return ['Wait'];
  const list = controls.current;
  const seen = visited.current;

  // Phase 1: Cross-session SideChat draft round-trip (also opens Alpha & Beta in #session-bar)
  if (!seen.includes('alpha-restored')) {
    const nextOwner = !seen.includes('alpha-draft') ? 'Alpha' : !seen.includes('beta-draft') ? 'Beta' : 'Alpha';
    if (current.view === 'history') {
      const act = pickControl(list, c => c.selector === '.hist-main' && c.text.includes('Question ' + nextOwner));
      return act ? [act] : ['Wait'];
    }
    if (current.owner !== nextOwner) {
      const act = pickControl(list, c => c.selector === '#btn-history');
      return act ? [act] : ['Wait'];
    }
    if (!current.open) {
      const act = pickControl(list, c => c.selector === '#btn-sidechat-header');
      return act ? [act] : ['Wait'];
    }
    if (!current.thread) {
      const act = pickControl(list, c => c.selector === '#btn-sc-list');
      return act ? [act] : ['Wait'];
    }
    if (nextOwner === 'Beta' || !seen.includes('alpha-draft')) return [enter('sc-input', 'draft-' + nextOwner)];
    return ['Wait']; // Restoration must come from the application.
  }

  // Phase 2: Page context removal and tab switch to article
  if (!seen.includes('context-off')) {
    const prep = returnToUnobstructedChat(current, list);
    if (prep) return [prep];
    const act = pickControl(list, c => c.selector === '#btn-clear-ref');
    if (act) return [act];
  }
  if (seen.includes('context-off') && !seen.includes('article-context')) return [switchTab(18)];

  // Phase 3: Settings advanced tab & native consent checkboxes
  if (!seen.includes('settings-consent')) {
    if (current.view !== 'settings') {
      const act = pickControl(list, c => c.selector === '#btn-settings');
      return act ? [act] : ['Wait'];
    }
    if (settingsLayout.current.basic) {
      const act = pickControl(list, c => c.selector === '#settings-tab-advanced');
      return act ? [act] : ['Wait'];
    }
    if (!settingsLayout.current.native) {
      const act = pickControl(list, c => c.selector === '#settings-group-native > summary');
      return act ? [act] : ['Wait'];
    }
    return ['Wait'];
  }

  // Phase 4: Workflow catalog open -> sub-workflow -> back to catalog
  if (!seen.includes('workflow-catalog-return')) {
    if (current.openDialog === 'shopee-marketing-dialog') {
      const act = pickControl(list, c => c.selector === '#shopee-marketing-back');
      return act ? [act] : ['Wait'];
    }
    if (current.openDialog === 'workflow-catalog-dialog') {
      const act = pickControl(list, c => c.selector === '#workflow-catalog-dialog [data-workflow="campaign-data"]');
      if (act) return [act];
      const shopeeTab = pickControl(list, c => c.selector === '#workflow-platform button[data-platform]' && c.platform === 'shopee');
      return shopeeTab ? [shopeeTab] : ['Wait'];
    }
    const prep = returnToUnobstructedChat(current, list);
    if (prep) return [prep];
    const act = pickControl(list, c => c.selector === '#btn-ptc-flow');
    return act ? [act] : ['Wait'];
  }

  // Phase 5: Cross-platform tabs 19-22 & on-demand address permission
  if (!seen.includes('temu-granted')) {
    const prep = returnToUnobstructedChat(current, list);
    if (prep) return [prep];
    if (!seen.includes('shopee-seller')) return [switchTab(19)];
    if (!seen.includes('amazon-product')) return [switchTab(20)];
    if (!seen.includes('temu-seller')) return [switchTab(21)];
    if (!seen.includes('temu-permission')) return [switchTab(22)];
    const grant = pickControl(list, c => c.selector === '#workflow-shortcuts [data-workflow="identify-tab"]');
    return grant ? [grant] : ['Wait'];
  }

  // Phase 6: Parallel sessions — composer draft isolation, concurrent streaming, stop A without stopping B
  if (!seen.includes('parallel-b-completed')) {
    const prep = returnToUnobstructedChat(current, list);
    if (prep) return [prep];
    if (!seen.includes('parallel-draft-isolated')) {
      if (current.owner === 'Alpha') {
        if (current.composerDraft !== 'chat-draft-Alpha') return [enter('input', 'chat-draft-Alpha')];
        const toBeta = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Beta');
        return toBeta ? [toBeta] : ['Wait'];
      }
      if (current.composerDraft !== 'chat-draft-Beta') return [enter('input', 'chat-draft-Beta')];
      const toAlpha = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Alpha');
      return toAlpha ? [toAlpha] : ['Wait'];
    }
    if (!seen.includes('parallel-streaming')) {
      if (current.tabs.Alpha !== 'running') {
        if (current.owner !== 'Alpha') {
          const toAlpha = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Alpha');
          return toAlpha ? [toAlpha] : ['Wait'];
        }
        if (current.composerDraft !== '[STREAM:Alpha] 并行流式验证') return [enter('input', '[STREAM:Alpha] 并行流式验证')];
        const send = pickControl(list, c => c.selector === '#btn-send');
        return send ? [send] : ['Wait'];
      }
      if (current.owner !== 'Beta') {
        const toBeta = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Beta');
        return toBeta ? [toBeta] : ['Wait'];
      }
      if (current.composerDraft !== '[STREAM:Beta] 并行流式验证') return [enter('input', '[STREAM:Beta] 并行流式验证')];
      const send = pickControl(list, c => c.selector === '#btn-send');
      return send ? [send] : ['Wait'];
    }
    if (!seen.includes('parallel-stop-isolated')) {
      if (current.tabs.Alpha === 'running') {
        if (current.owner !== 'Alpha') {
          const toAlpha = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Alpha');
          return toAlpha ? [toAlpha] : ['Wait'];
        }
        const stop = pickControl(list, c => c.selector === '#btn-send');
        return stop ? [stop] : ['Wait'];
      }
      return ['Wait'];
    }
    if (current.tabs.Beta === 'running') return ['Wait'];
    if (current.owner !== 'Beta') {
      const toBeta = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Beta');
      return toBeta ? [toBeta] : ['Wait'];
    }
    return ['Wait'];
  }

  // Phase 7: Multi-session HITL serial queue, source badge, approve once + reject zero
  if (!seen.includes('hitl-rejected')) {
    const prep = returnToUnobstructedChat(current, list);
    if (prep) return [prep];
    if (!seen.includes('hitl-queued')) {
      const alphaBusy = current.tabs.Alpha === 'running' || current.tabs.Alpha === 'hitl';
      const betaBusy = current.tabs.Beta === 'running' || current.tabs.Beta === 'hitl';
      if (!alphaBusy) {
        if (current.owner !== 'Alpha') {
          const toAlpha = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Alpha');
          return toAlpha ? [toAlpha] : ['Wait'];
        }
        if (current.composerDraft !== '[HITL:Alpha] 检查标签管理') return [enter('input', '[HITL:Alpha] 检查标签管理')];
        const send = pickControl(list, c => c.selector === '#btn-send');
        return send ? [send] : ['Wait'];
      }
      if (!betaBusy) {
        if (current.owner !== 'Beta') {
          const toBeta = pickControl(list, c => c.selector === '.session-tab-main' && c.sessionId === 'Beta');
          return toBeta ? [toBeta] : ['Wait'];
        }
        if (current.composerDraft !== '[HITL:Beta] 检查标签管理') return [enter('input', '[HITL:Beta] 检查标签管理')];
        const send = pickControl(list, c => c.selector === '#btn-send');
        return send ? [send] : ['Wait'];
      }
      return ['Wait'];
    }
    if (current.hitlOpen && current.hitlBadgeText.includes('Alpha')) {
      const approve = pickControl(list, c => c.selector === '#btn-hitl-approve');
      return approve ? [approve] : ['Wait'];
    }
    if (current.hitlOpen) {
      const reject = pickControl(list, c => c.selector === '#btn-hitl-reject');
      return reject ? [reject] : ['Wait'];
    }
    return ['Wait'];
  }

  // Phase 8: Unconstrained random property-based exploration across all reachable real-pointer controls
  const options = [];
  for (const control of list) {
    // Only click #btn-send when it stops a running session OR sends a non-empty prompt.
    if (control.selector === '#btn-send' && !current.sendIsStop && !current.composerDraft.trim()) continue;
    const act = pointerAction(control);
    if (act) options.push(act);
  }
  if (!current.openDialog && !current.hitlOpen) {
    options.push(switchTab(17), switchTab(18), switchTab(19), switchTab(20), switchTab(21), switchTab(22));
  }
  if (pointerLayout.current.sidechatInputReachable) {
    options.push(enter('sc-input', 'draft-' + current.owner));
  }
  if (pointerLayout.current.composerReachable && !current.sendIsStop) {
    options.push(
      enter('input', 'chat-draft-' + current.owner),
      enter('input', `[STREAM:${current.owner}] 随机流式验证`),
      enter('input', `[HITL:${current.owner}] 随机标签审批`),
    );
  }
  if (current.view === 'history' && !current.openDialog) {
    for (const query of ['', 'Alpha', 'Beta', 'no-match']) options.push(enter('hist-q', query));
  }
  return options.length ? options : ['Wait'];
});
