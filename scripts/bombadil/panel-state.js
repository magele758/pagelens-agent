export function readPanel({ document }) {
  const get = id => document.getElementById(id);
  const visible = el => !!el && !el.closest('.hidden,[hidden]');
  const views = ['chat', 'history', 'settings', 'review'].filter(name => visible(get('view-' + name)));
  const message = document.querySelector('#msgs .msg.bot[data-msg-id]');
  const activeTab = document.querySelector('.session-tab.is-active');
  const owner = activeTab?.dataset.sessionId || message?.dataset.msgId?.replace(/^a-/, '') || '';
  const ready = ['Alpha', 'Beta'].includes(owner) && Boolean(message);
  const pane = get('sidechat-pane');
  const wide = (get('view-chat').clientWidth || document.defaultView.innerWidth) >= 680;
  const thread = visible(get('sc-thread-view'));
  const open = visible(pane);
  const mark = message?.querySelector('mark.sc-anchor');
  const selected = document.querySelectorAll('button[aria-current="page"]');
  const activeNav = views[0] === 'chat' ? selected.length === 0 :
    selected.length === 1 && selected[0].id === 'btn-' + views[0];
  const mediaPairs = [['btn-media-toggle', 'media-body'], ['btn-media-tools', 'media-tools'], ['btn-tasks-toggle', 'media-tasks']];
  const mediaAgrees = mediaPairs.every(([control, panel]) => {
    const controlEl = get(control);
    const panelEl = get(panel);
    if (!controlEl || !panelEl) return true;
    return controlEl.getAttribute('aria-expanded') === String(!panelEl.classList.contains('hidden'));
  });
  const draft = get('sc-input')?.value ?? '';
  const composerDraft = get('input')?.value || '';
  const composerDraftMatch = composerDraft.match(/^chat-draft-(Alpha|Beta)$/);
  const composerDraftIsolated = !ready || !composerDraftMatch || composerDraftMatch[1] === owner;

  const query = get('hist-q').value.toLowerCase();
  const rows = [...document.querySelectorAll('.hist-main .t')];
  const histList = get('hist-list');
  const histSort = histList?.dataset.sortMode || 'recent';
  const sortButtons = [...document.querySelectorAll('button[data-hist-sort]')];
  const sortControlsAgree = sortButtons.length === 2 && sortButtons.every(el =>
    el.getAttribute('aria-pressed') === String(el.dataset.histSort === histSort));
  const itemTimes = [...document.querySelectorAll('#hist-list .hist-item')].map(el => Number(el.dataset.updatedAt || 0));
  const timeDescending = itemTimes.every((t, i) => i === 0 || itemTimes[i - 1] >= t);
  const toggles = [...document.querySelectorAll('.lab-toggle')];
  // The explorer uses names or an explicit no-match query on the two seeded conversations.
  const expected = ['Alpha', 'Beta'].filter(name => ('Question ' + name).toLowerCase().includes(query));
  const layoutMatches = expected.length === 0
    ? toggles.length === 0
    : histSort === 'domain'
      ? toggles.length > 0 && toggles.every(el =>
          el.getAttribute('aria-expanded') === String(!get(el.getAttribute('aria-controls')).hidden))
      : toggles.length === 0 && timeDescending;
  const historyMatches = views[0] !== 'history' || (sortControlsAgree &&
    rows.length === expected.length &&
    expected.every(name => rows.some(el => el.textContent.includes('Question ' + name))) &&
    layoutMatches);

  // Parallel sessions & streaming isolation
  const sessionBarVisible = visible(get('session-bar'));
  const sessionTabs = [...document.querySelectorAll('.session-tab')];
  const tabs = Object.fromEntries(sessionTabs.map(el => [el.dataset.sessionId || '', el.dataset.status || '']));
  const activeTabId = activeTab?.dataset.sessionId || '';
  const activeTabStatus = activeTab?.dataset.status || '';
  const sendIsStop = get('btn-send')?.textContent === '■';
  const tabSessionAgrees = !ready || !sessionBarVisible || views[0] !== 'chat' || (
    activeTabId === owner &&
    sendIsStop === (activeTabStatus === 'running' || activeTabStatus === 'hitl')
  );

  const msgsText = get('msgs')?.textContent || '';
  const otherOwner = owner === 'Alpha' ? 'Beta' : owner === 'Beta' ? 'Alpha' : '';
  const streamNoCrossTalk = !ready || !otherOwner || (
    !msgsText.includes(`[REPLY:${otherOwner}#`) &&
    !msgsText.includes(`[HITL-APPROVED:${otherOwner}`) &&
    !msgsText.includes(`[HITL-REJECTED:${otherOwner}`)
  );

  // HITL approval queue & strict no-duplicate execution
  const hitlModal = get('hitl-modal');
  const hitlBadge = get('hitl-session-badge');
  const hitlOpen = visible(hitlModal);
  const hitlBadgeVisible = visible(hitlBadge);
  const hitlBadgeText = hitlBadge?.textContent || '';
  const hitlQueueCount = sessionTabs.filter(el => el.dataset.status === 'hitl').length;
  let hitlRequests = [];
  try {
    const raw = document.documentElement.dataset.fixtureHitl;
    hitlRequests = raw ? JSON.parse(raw) : [];
  } catch {
    hitlRequests = [];
  }
  const hitlNoDuplicate = hitlRequests.every(req =>
    req.execCount <= 1 &&
    (req.outcome !== 'rejected' || req.execCount === 0) &&
    (req.outcome !== 'approved' || req.execCount === 1)
  );
  const hitlQueueAgrees = !hitlOpen || (
    (sessionTabs.length <= 1 || (hitlBadgeVisible && /^会话：.+/.test(hitlBadgeText))) &&
    hitlQueueCount >= 1
  );
  const hitlAgrees = hitlNoDuplicate && hitlQueueAgrees;

  // Workflow dialogs & cross-platform shortcuts
  const openDialogs = [...document.querySelectorAll('dialog[open]')].map(d => d.id);
  const openDialog = openDialogs[0] || '';
  const dialogAgrees = openDialogs.length <= 1;

  const shortcuts = get('workflow-shortcuts');
  const shortcutTarget = shortcuts?.dataset.target || '';
  const shortcutsVisible = Boolean(shortcuts && !shortcuts.hidden);
  const shortcutSiteEl = get('workflow-shortcut-site');
  const shortcutSite = shortcutSiteEl?.textContent || '';
  const shortcutWorkflows = [...document.querySelectorAll('#workflow-shortcut-items [data-workflow]')].map(b => b.dataset.workflow);
  let shortcutsMatch = true;
  if (!shortcutTarget) {
    shortcutsMatch = !shortcutsVisible;
  } else if (shortcutTarget.startsWith('19:')) {
    shortcutsMatch = shortcutsVisible && shortcutSite === 'Shopee' &&
      shortcutWorkflows.includes('campaign-data') && shortcutWorkflows.includes('product-listing') &&
      !shortcutWorkflows.includes('product-capture');
  } else if (shortcutTarget.startsWith('20:')) {
    shortcutsMatch = shortcutsVisible && shortcutSite === 'Amazon' &&
      shortcutWorkflows.length === 1 && shortcutWorkflows[0] === 'product-capture';
  } else if (shortcutTarget.startsWith('21:')) {
    shortcutsMatch = shortcutsVisible && shortcutSite === 'Temu' &&
      shortcutWorkflows.includes('temu-product-listing') && !shortcutWorkflows.includes('product-capture');
  } else if (shortcutTarget.startsWith('22:identify-tab')) {
    shortcutsMatch = shortcutsVisible && Boolean(shortcutSiteEl?.hidden) &&
      shortcutWorkflows.length === 1 && shortcutWorkflows[0] === 'identify-tab';
  } else if (shortcutTarget.startsWith('22:temu:')) {
    shortcutsMatch = shortcutsVisible && shortcutSite === 'Temu' &&
      shortcutWorkflows.length === 1 && shortcutWorkflows[0] === 'product-capture';
  }

  const sidechatEnabled = Boolean(pane && get('btn-sidechat-header'));
  return {
    ready, owner, view: views[0], open, wide, thread, draft, composerDraft,
    resolved: Boolean(get('btn-sc-resolve')?.classList.contains('is-resolved')),
    viewAgrees: views.length === 1 && activeNav,
    threadAgrees: !sidechatEnabled || !ready || (mark?.textContent === owner && get('sc-header-count')?.textContent === '1' &&
      (!thread || (get('sc-thread-title')?.textContent === 'Note ' + owner &&
        get('sc-detail-quote')?.textContent.includes(owner) &&
        mark.classList.contains('is-resolved') === get('btn-sc-resolve')?.classList.contains('is-resolved')))),
    paneAgrees: !sidechatEnabled || views[0] !== 'chat' || (open === (get('btn-sidechat-header')?.getAttribute('aria-expanded') === 'true') &&
      (!open || (thread !== visible(get('sc-list-view')) &&
        pane.classList.contains('is-split') === wide && pane.classList.contains('is-drawer') === !wide &&
        visible(get('sc-drawer-backdrop')) === !wide))),
    draftIsLocal: !sidechatEnabled || !thread || !draft || draft === 'draft-' + owner,
    composerDraftIsolated,
    mediaAgrees, historyMatches,
    mediaOpen: !!get('media-body') && !get('media-body').classList.contains('hidden'),
    toolsOpen: !!get('media-tools') && !get('media-tools').classList.contains('hidden'),
    sessionBarVisible, tabs, activeTabId, sendIsStop, tabSessionAgrees, streamNoCrossTalk,
    hitlOpen, hitlBadgeText, hitlQueueCount, hitlRequests, hitlAgrees,
    openDialog, dialogAgrees,
    fixtureTabId: Number(document.documentElement.dataset.fixtureTabId || 17),
    tabAddressGranted: document.documentElement.dataset.fixtureTabAddressGranted === '1',
    shortcutsVisible, shortcutSite, shortcutWorkflows, shortcutsMatch,
    betaHasDoneReply: owner === 'Beta' && msgsText.includes('[REPLY:Beta#DONE]'),
  };
}
