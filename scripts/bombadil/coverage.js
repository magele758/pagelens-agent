// This function is also serialized into the generated page. Report only states reached through the UI.
export function observeCoverage(scenario) {
  const seen = new Set();
  const get = id => document.getElementById(id);
  const visible = el => el && !el.closest('.hidden,[hidden]');
  let sawSubWorkflow = false;
  let sawChatDraftAlpha = false;
  let sawChatDraftBeta = false;
  let firstHitlBadge = '';
  let sawHitlQueueAdvance = false;
  function visit(name) {
    if (seen.has(name)) return;
    seen.add(name);
    document.documentElement.dataset.bombadilVisits = [...seen].join(' ');
    navigator.sendBeacon('/observed/' + name);
  }
  function parseHitlRequests() {
    try {
      const raw = document.documentElement.dataset.fixtureHitl;
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }
  function activeOwner() {
    const activeTab = document.querySelector('.session-tab.is-active');
    if (activeTab?.dataset.sessionId) return activeTab.dataset.sessionId;
    const msg = document.querySelector('#msgs .msg.bot[data-msg-id]');
    return msg?.dataset.msgId?.replace(/^a-/, '') || '';
  }
  function tabStatus(id) {
    return document.querySelector(`.session-tab[data-session-id="${id}"]`)?.dataset.status || '';
  }
  function sample() {
    if (scenario === 'settings') {
      const tab = document.querySelector('[role=tab][aria-selected=true]');
      if (tab && !get(tab.getAttribute('aria-controls')).hidden) visit(tab.dataset.settingsTab);
    } else if (scenario === 'graph') {
      if (!get('domain').options.length) return;
      const n = get('sources').children.length;
      if (n === 2) visit('two-sources');
      if (n === 1) visit('one-source');
      if (!n && get('heading').textContent === '无匹配主题') visit('empty');
      if (get('domain').value) visit('domain-filter');
    } else {
      for (const name of ['history', 'settings', 'review']) {
        if (visible(get('view-' + name))) visit(name);
      }
      if (visible(get('settings-group-native')) && get('settings-group-native').open) visit('settings-consent');
      if (get('compose-chip-label')?.textContent === '未带网页') visit('context-off');
      if (seen.has('context-off') && get('compose-chip-label')?.textContent === '当前网页：Fixture article') visit('article-context');

      // Workflow catalog open & return from a sub-workflow dialog
      if (get('ptc-flow-dialog')?.open || get('shopee-marketing-dialog')?.open || get('shein-listing-dialog')?.open) {
        sawSubWorkflow = true;
      }
      if (sawSubWorkflow && get('workflow-catalog-dialog')?.open) visit('workflow-catalog-return');

      // Cross-platform tabs 19-22 & on-demand address permission
      const shortcuts = get('workflow-shortcuts');
      if (shortcuts && !shortcuts.hidden) {
        const site = get('workflow-shortcut-site')?.textContent || '';
        const hasWorkflow = name => Boolean(shortcuts.querySelector(`[data-workflow="${name}"]`));
        if (hasWorkflow('campaign-data') && hasWorkflow('product-listing') && !hasWorkflow('product-capture')) {
          visit('shopee-seller');
        }
        if (site === 'Amazon' && hasWorkflow('product-capture')) visit('amazon-product');
        if (hasWorkflow('temu-product-listing') && !hasWorkflow('product-capture')) visit('temu-seller');
        if (hasWorkflow('identify-tab')) visit('temu-permission');
        if (seen.has('temu-permission') && site === 'Temu' && hasWorkflow('product-capture')) visit('temu-granted');
      }

      // Parallel session draft isolation, concurrent streaming, and independent stop
      const owner = activeOwner();
      const chatInput = get('input')?.value || '';
      if (visible(get('session-bar'))) {
        if (owner === 'Alpha' && chatInput === 'chat-draft-Alpha') {
          sawChatDraftAlpha = true;
          if (sawChatDraftBeta) visit('parallel-draft-isolated');
        }
        if (owner === 'Beta' && chatInput === 'chat-draft-Beta' && sawChatDraftAlpha) {
          sawChatDraftBeta = true;
        }
      }
      const alphaStatus = tabStatus('Alpha');
      const betaStatus = tabStatus('Beta');
      if (alphaStatus === 'running' && betaStatus === 'running') visit('parallel-streaming');
      if (seen.has('parallel-streaming') && alphaStatus && alphaStatus !== 'running' && betaStatus === 'running') {
        visit('parallel-stop-isolated');
      }
      const msgsText = get('msgs')?.textContent || '';
      if (seen.has('parallel-stop-isolated') && owner === 'Beta' &&
        msgsText.includes('[REPLY:Beta#DONE]') && !msgsText.includes('[REPLY:Alpha#')) {
        visit('parallel-b-completed');
      }

      // Multi-session HITL serial queue, source session badge, approve & reject without duplicate execution
      const hitlModal = get('hitl-modal');
      const hitlBadge = get('hitl-session-badge');
      const hitlTabs = document.querySelectorAll('.session-tab[data-status="hitl"]').length;
      const hitlReqs = parseHitlRequests();
      if (visible(hitlModal) && visible(hitlBadge) && /^会话：.+/.test(hitlBadge.textContent) && hitlTabs >= 2) {
        if (!firstHitlBadge) firstHitlBadge = hitlBadge.textContent;
        visit('hitl-queued');
      }
      if (seen.has('hitl-queued') && visible(hitlModal) && visible(hitlBadge) &&
        firstHitlBadge && hitlBadge.textContent !== firstHitlBadge) {
        sawHitlQueueAdvance = true;
      }
      if (sawHitlQueueAdvance && hitlReqs.some(r => r.execCount === 1)) {
        visit('hitl-approved');
      }
      if (seen.has('hitl-approved') && !visible(hitlModal) &&
        hitlReqs.some(r => r.outcome === 'approved' && r.execCount === 1) &&
        hitlReqs.some(r => r.outcome === 'rejected' && r.execCount === 0)) {
        visit('hitl-rejected');
      }

      // SideChat branch draft round-trip
      if (!visible(get('sc-thread-view'))) return;
      const title = get('sc-thread-title').textContent;
      if (title === 'Note Alpha' && get('sc-input').value === 'draft-Alpha') {
        visit('alpha-draft');
        if (seen.has('beta-draft')) visit('alpha-restored');
      }
      if (title === 'Note Beta' && get('sc-input').value === 'draft-Beta') visit('beta-draft');
    }
  }
  new MutationObserver(sample).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  new MutationObserver(sample).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-fixture-hitl', 'data-fixture-tab-id', 'data-fixture-tab-address-granted'],
  });
  document.addEventListener('input', sample);
  document.addEventListener('change', sample);
  sample();
}

export const requiredVisits = {
  settings: ['basic', 'advanced'],
  panel: [
    'alpha-draft',
    'history',
    'beta-draft',
    'alpha-restored',
    'context-off',
    'article-context',
    'settings-consent',
    'workflow-catalog-return',
    'shopee-seller',
    'amazon-product',
    'temu-seller',
    'temu-permission',
    'temu-granted',
    'parallel-draft-isolated',
    'parallel-streaming',
    'parallel-stop-isolated',
    'parallel-b-completed',
    'hitl-queued',
    'hitl-approved',
    'hitl-rejected',
  ],
  graph: ['two-sources', 'one-source', 'domain-filter', 'empty'],
};
