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
  let sawShopeeDraftEdited = false;
  let sawShopeeClosedAfterEdit = false;
  let sawTemuProductANote = false;
  let sawTemuProductBNote = false;
  let sawTemuClosedAfterEdit = false;
  let sawHostedDraftEdited = false;
  let sawHostedClosedAfterEdit = false;
  let sawTiktokValidA = false;
  let sawTiktokValidB = false;
  function visit(name) {
    if (seen.has(name)) return;
    seen.add(name);
    document.documentElement.dataset.bombadilVisits = [...seen].join(' ');
    navigator.sendBeacon('/observed/' + name);
  }
  function parseDatasetJson(attr, fallback) {
    try {
      const raw = document.documentElement.dataset[attr];
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
  function parseHitlRequests() {
    return parseDatasetJson('fixtureHitl', []);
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
    if (typeof document === 'undefined' || !document || !document.documentElement) return;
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
    } else if (scenario === 'xhs') {
      const dialog = get('xhs-lead-dialog');
      const lead0 = get('xhs-lead-select-0');
      const lead1 = get('xhs-lead-select-1');
      const lead2 = get('xhs-lead-select-2');
      const filter = get('xhs-intent-filter');
      const insight = get('xhs-ai-summary');
      const insightText = insight && !insight.hidden ? (insight.textContent || '') : '';
      const xhs = parseDatasetJson('fixtureXhs', {
        externalFetchCount: 0,
        ledgerWriteCount: 0,
        crmUploadCount: 0,
        exportedJsonCount: 0,
        exportedCsvCount: 0,
      });
      const noOutreach = !get('xhs-outreach-title') && !get('xhs-run-outreach') && !get('xhs-fill-dm-draft') &&
        !get('xhs-real-send-toggle') && !get('xhs-outreach-preview');
      const cleanTelemetry = xhs.externalFetchCount === 0 && xhs.ledgerWriteCount === 0;
      if (dialog?.open && lead0 && lead1 && lead2 && noOutreach && cleanTelemetry) visit('xhs-opened');
      if (dialog?.open && cleanTelemetry && /离线洞察|重分析洞察/.test(insightText)) visit('insight-visible');
      if (dialog?.open && cleanTelemetry && filter?.value === 'high' && lead0 && lead1 && !lead2) visit('intent-filtered');
      if (dialog?.open && cleanTelemetry && filter?.value === 'high' && lead0?.checked && !lead1?.checked && !lead2?.checked) {
        visit('lead-selected');
      }
      const suggested = document.querySelector('#xhs-hot-topics button.xhs-suggested');
      if (dialog?.open && cleanTelemetry && suggested && /SKU表格核对/.test(suggested.textContent || '')) visit('keywords-suggested');
      if (dialog?.open && cleanTelemetry && xhs.exportedJsonCount > 0) visit('exported-json');
      if (dialog?.open && cleanTelemetry && xhs.exportedCsvCount > 0) visit('exported-csv');
      const badge = document.querySelector('#xhs-lead-list .xhs-crm-badge');
      if (dialog?.open && cleanTelemetry && xhs.crmUploadCount > 0 && badge && /已入 CRM/.test(badge.textContent || '')) visit('crm-uploaded');
      if (dialog?.open && cleanTelemetry && /重分析洞察：优先核对广告单次成本与SKU表格/.test(insightText)) visit('reanalyzed');
    } else if (scenario === 'marketplace') {
      const m = parseDatasetJson('fixtureMarketplace', {
        externalFetchCount: 0, shopeeSubmitCount: 0, shopeeBlockedSkuCount: 0,
        temuSubmitCount: 0, temuBlockedSkuCount: 0, hostedRunCount: 0, hostedRetryCount: 0,
        tiktokSubmitCount: 0, tiktokBlockedSkuCount: 0, mxApprovalCancelCount: 0, productSaveCount: 0,
        boundSkus: { shopee: [], temu: [], tiktok: [] },
      });
      // 1. Product Library SKU save & preview
      const captureStatus = get('product-capture-status')?.textContent || '';
      const captureSummary = get('product-capture-summary')?.textContent || '';
      if (get('product-capture-dialog')?.open && captureSummary.includes('SKU 2') &&
          (captureStatus.includes('已保存到插件商品库') || m.productSaveCount >= 1)) {
        visit('product-library-saved');
      }
      // 2. Shopee SKU bound, bad SKU blocked, form restored
      const ptcDialog = get('ptc-flow-dialog');
      const ptcStatus = get('ptc-batch-status')?.textContent || '';
      const ptcManual = get('ptc-manual-directory')?.value || '';
      const ptcConc = get('ptc-batch-concurrency')?.value || '';
      if (m.shopeeSubmitCount === 1 && m.boundSkus?.shopee?.length === 2 && ptcStatus.includes('已创建 1/1')) {
        visit('shopee-sku-bound');
      }
      if (m.shopeeBlockedSkuCount >= 1 && m.shopeeSubmitCount <= 1 &&
          (get('ptc-batch-jobs')?.textContent || '').includes('未找到唯一匹配的 SKU 行')) {
        visit('shopee-bad-sku-blocked');
      }
      if (ptcDialog?.open && ptcManual === '/offline/shopee-restored' && ptcConc === '6') {
        sawShopeeDraftEdited = true;
        if (sawShopeeClosedAfterEdit) visit('shopee-form-restored');
      }
      if (sawShopeeDraftEdited && !ptcDialog?.open) {
        if (document.querySelector('#workflow-platform [aria-pressed="true"]')?.dataset?.platform === 'temu') {
          document.documentElement.dataset.bombadilShopeeSwitched = '1';
        }
        sawShopeeClosedAfterEdit = true;
      }

      // 3. Temu Listing per-product notes isolation, form restored, SKU bound, bad SKU blocked
      const temuDialog = get('temu-listing-dialog');
      const temuProduct = get('temu-product-item-value')?.textContent || '';
      const temuSite = get('temu-listing-site-value')?.textContent || '';
      const temuNotes = get('temu-product-notes')?.value || '';
      if (temuDialog?.open) {
        if (temuProduct === 'Temu Insulated Bottle' && temuNotes === 'SKU:BOTTLE-BLK-500 专属备注') {
          sawTemuProductANote = true;
          if (sawTemuProductBNote) visit('temu-notes-isolated');
          if (sawTemuClosedAfterEdit && temuSite === '加拿大站') visit('temu-form-restored');
        }
        if (sawTemuProductANote && temuProduct === 'Temu Yoga Mat' && temuNotes === 'SKU:MAT-GRN-6MM 专属备注') {
          sawTemuProductBNote = true;
        }
      } else if (seen.has('temu-notes-isolated') && temuSite === '加拿大站') {
        sawTemuClosedAfterEdit = true;
      }
      if (m.temuSubmitCount === 1 && m.boundSkus?.temu?.length >= 2) {
        visit('temu-sku-bound');
      }
      if (m.temuBlockedSkuCount >= 1 && m.temuSubmitCount <= 1 &&
          (get('temu-listing-issues')?.textContent || '').includes('SKU')) {
        visit('temu-bad-sku-blocked');
      }

      // 4. Temu Hosted form restored & dedup submit
      const hostedDialog = get('temu-hosted-dialog');
      if (hostedDialog?.open) {
        const form = hostedDialog.querySelector('form');
        const margin = form?.elements?.namedItem('marginPct')?.value || '';
        const root = form?.elements?.namedItem('root')?.value || '';
        const price = form?.elements?.namedItem('term-price')?.value || '';
        if (margin === '35' && root === '/offline/hosted-restored' && price === '99') {
          sawHostedDraftEdited = true;
          if (sawHostedClosedAfterEdit) visit('hosted-form-restored');
        }
      } else if (sawHostedDraftEdited) {
        sawHostedClosedAfterEdit = true;
      }
      if (m.hostedRunCount === 1 && (hostedDialog?.querySelector('[data-ui="detail"]')?.textContent || '').includes('离线托管完成')) {
        visit('hosted-dedup-submitted');
      }

      // 5. TikTok MX SKU bound / product switch / bad SKU blocked / dedup submit & approval cancel
      const msgsText = get('msgs')?.textContent || '';
      if (msgsText.includes('[TIKTOK-MX:BOUND:A]')) sawTiktokValidA = true;
      if (sawTiktokValidA && msgsText.includes('[TIKTOK-MX:BOUND:B]') &&
          m.boundSkus?.tiktok?.length === 1 && m.boundSkus.tiktok[0].startsWith('JP-B1:')) {
        sawTiktokValidB = true;
      }
      if (sawTiktokValidB && m.tiktokBlockedSkuCount >= 1 && msgsText.includes('[TIKTOK-MX:SKU-BLOCKED]')) {
        visit('tiktok-sku-bound-and-blocked');
      }
      if (m.tiktokSubmitCount === 1 && msgsText.includes('[TIKTOK-MX:SUBMITTED:draft-01]') &&
          msgsText.includes('[TIKTOK-MX:DEDUP:draft-01]') && m.mxApprovalCancelCount === 1 &&
          document.querySelectorAll('#mx-approval-pending button').length === 0) {
        visit('tiktok-dedup-submitted');
      }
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
    attributeFilter: [
      'data-fixture-hitl',
      'data-fixture-tab-id',
      'data-fixture-tab-address-granted',
      'data-fixture-xhs',
      'data-fixture-marketplace',
    ],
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
  xhs: [
    'xhs-opened',
    'insight-visible',
    'intent-filtered',
    'lead-selected',
    'keywords-suggested',
    'exported-json',
    'exported-csv',
    'crm-uploaded',
    'reanalyzed',
  ],
  marketplace: [
    'product-library-saved',
    'shopee-sku-bound',
    'shopee-bad-sku-blocked',
    'shopee-form-restored',
    'temu-notes-isolated',
    'temu-form-restored',
    'temu-sku-bound',
    'temu-bad-sku-blocked',
    'hosted-form-restored',
    'hosted-dedup-submitted',
    'tiktok-sku-bound-and-blocked',
    'tiktok-dedup-submitted',
  ],
};
