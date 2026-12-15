import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import { instrumentedFixture } from '../../scripts/bombadil/browser-fixture.mjs';
import { requiredVisits } from '../../scripts/bombadil/coverage.js';
import { readGraph } from '../../scripts/bombadil/graph-state.js';
import { readMarketplace } from '../../scripts/bombadil/marketplace-state.js';
import { readPanel } from '../../scripts/bombadil/panel-state.js';
import { readXhs } from '../../scripts/bombadil/xhs-state.js';

async function mount(html, width) {
  const errors = [];
  const visits = new Set();
  const virtualConsole = new VirtualConsole().on('jsdomError', e => errors.push(e)).on('error', (...args) => errors.push(args));
  const dom = new JSDOM(html, {
    url: 'https://fixture.invalid/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      w.navigator.sendBeacon = path => { visits.add(path.split('/').pop()); return true; };
      Object.assign(w, {
        innerWidth: width, TextEncoder, TextDecoder, structuredClone, ReadableStream, Response,
        CompressionStream, DecompressionStream,
      });
      w.HTMLElement.prototype.scrollIntoView = () => {};
      w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      w.HTMLDialogElement.prototype.close = function () {
        this.open = false;
        this.dispatchEvent(new w.Event('close'));
      };
    },
  });
  return { dom, document: dom.window.document, errors, visits };
}

async function until(check, label, timeoutMs = 8000) {
  const limit = Math.ceil(timeoutMs / 10);
  for (let n = 0; n < limit; n++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(label);
}

function field(document, id, value) {
  const el = document.getElementById(id);
  el.value = value;
  el.dispatchEvent(new document.defaultView.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

const panelHtml = await instrumentedFixture('panel');
for (const width of [400, 900]) {
  const { document, dom, errors, visits } = await mount(panelHtml, width);
  const state = () => readPanel({ document });
  const check = (label) => {
    const s = state();
    for (const key of [
      'ready', 'viewAgrees', 'threadAgrees', 'draftIsLocal', 'composerDraftIsolated',
      'paneAgrees', 'mediaAgrees', 'historyMatches', 'tabSessionAgrees', 'streamNoCrossTalk',
      'hitlAgrees', 'dialogAgrees', 'shortcutsMatch',
    ]) {
      assert.ok(s[key], label + ' / ' + key + ' ' + JSON.stringify(s));
    }
    assert.deepEqual(errors, []);
    return s;
  };
  const click = id => document.getElementById(id).click();
  const sessionTab = id => document.querySelector(`.session-tab[data-session-id="${id}"]`);
  async function openSession(name) {
    click('btn-history');
    await until(() => state().view === 'history', 'open history');
    check('history');
    field(document, 'hist-q', 'no-match');
    await until(() => document.querySelector('#hist-list .hist-empty'), 'empty search');
    check('empty history');
    field(document, 'hist-q', name);
    await until(() => document.querySelector('.hist-main')?.textContent.includes('Question ' + name), 'matching history');
    click('btn-hist-sort-domain');
    await until(() => document.querySelector('.lab-toggle'), 'domain grouped history');
    check('domain grouped history');
    const group = document.querySelector('.lab-toggle');
    group.click();
    assert.ok(document.getElementById(group.getAttribute('aria-controls')).hidden);
    check('collapsed history group');
    group.click();
    click('btn-hist-sort-recent');
    await until(() => document.getElementById('hist-list').dataset.sortMode === 'recent' && !document.querySelector('.lab-toggle'), 'recent history');
    check('recent history');
    document.querySelector('.hist-main').click();
    await until(() => state().owner === name && state().view === 'chat', 'open ' + name);
    if (!state().open) click('btn-sidechat-header');
    check('session ' + name);
  }
  try {
    await until(() => state().ready, 'boot panel');
    check('boot');
    click('btn-settings');
    assert.equal(check('settings').view, 'settings');
    click('settings-tab-advanced');
    document.querySelector('#settings-group-native > summary').click();
    await until(() => visits.has('settings-consent'), 'open native authorization in advanced settings');
    click('btn-back');
    await until(() => state().view === 'chat', 'return from settings');
    const workflow = document.getElementById('workflow-catalog-dialog');
    const workflowAction = name => workflow.querySelector(`[data-workflow="${name}"]`).click();
    click('btn-ptc-flow');
    workflowAction('product-listing');
    const product = document.getElementById('ptc-flow-dialog');
    await until(() => product.open, 'open Shopee product listing');
    // Give the first click's asynchronous dispatch the same task boundary as a subsequent browser click.
    await delay(0);
    assert.equal(document.getElementById('ptc-batch-start').disabled, true, 'fixture is outside Shopee listing');
    assert.equal(document.getElementById('ptc-input'), null);
    assert.equal(document.getElementById('ptc-batch-pane').hidden, false);
    click('ptc-back');
    assert.ok(workflow.open);
    workflowAction('campaign-data');
    const marketing = document.getElementById('shopee-marketing-dialog');
    await until(() => marketing.open, 'open Shopee campaign data');
    assert.equal(document.getElementById('shopee-marketing-title').textContent, '活动数据');
    assert.equal(document.getElementById('shopee-marketing-read').disabled, true, 'fixture is outside Shopee');
    click('shopee-marketing-back');
    assert.ok(workflow.open);
    workflow.querySelector('#workflow-platform button[data-platform="shein"]').click();
    workflowAction('shein-product-listing');
    await until(() => document.getElementById('shein-listing-dialog').open, 'open SHEIN product listing');
    await delay(0);
    assert.equal(document.getElementById('shein-listing-run').disabled, true, 'fixture is outside SHEIN seller site');
    click('shein-listing-back');
    assert.ok(workflow.open);
    workflow.querySelector('#workflow-platform button[data-platform="tiktok-shop"]').click();
    assert.equal(workflow.querySelector('#workflow-platform [aria-pressed="true"]').dataset.platform, 'tiktok-shop');
    workflowAction('tiktok-mx-draft');
    await until(() => document.getElementById('workflow-catalog-status').textContent.includes('启用 Skill'), 'Skill disabled hint');
    click('workflow-catalog-close');

    click('btn-settings');
    const skills = document.getElementById('skills-enabled');
    skills.checked = true;
    skills.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    click('btn-back');
    await until(() => state().view === 'chat', 'return with Skills enabled');
    field(document, 'input', 'https://shop.example/item');
    const messagesBefore = document.getElementById('msgs').textContent;
    click('btn-ptc-flow');
    assert.equal(workflow.querySelector('#workflow-platform [aria-pressed="true"]').dataset.platform, 'tiktok-shop');
    workflowAction('tiktok-mx-draft');
    await until(() => document.getElementById('input').value.startsWith('使用「TikTok 墨西哥商品草稿」'), 'prefill TikTok Skill');
    assert.equal(document.getElementById('input').value, '使用「TikTok 墨西哥商品草稿」 https://shop.example/item');
    assert.equal(document.getElementById('msgs').textContent, messagesBefore, 'opening a workflow must not submit');
    field(document, 'input', '');
    check('workflow entry and return');
    click('btn-review');
    await until(() => state().view === 'review', 'open review');
    assert.equal(check('review').view, 'review');
    click('btn-review-back');
    if (!state().open) click('btn-sidechat-header');
    if (!state().thread) click('btn-sc-list');
    assert.ok(check('thread opened').thread);
    assert.equal(document.getElementById('sidechat-pane').classList.contains('is-split'), width === 900);
    click('btn-sc-list');
    assert.equal(check('branch list').thread, false);
    click('btn-sc-list');
    click('btn-sc-resolve');
    assert.ok(check('mark resolved').resolved);
    field(document, 'sc-input', 'draft-Alpha');
    await openSession('Beta');
    assert.equal(check('Beta is independent').resolved, false);
    assert.equal(state().draft, '');
    field(document, 'sc-input', 'draft-Beta');
    await openSession('Alpha');
    assert.ok(check('Alpha resolution restored').resolved);
    assert.equal(state().draft, 'draft-Alpha');
    click('btn-clear-ref');
    assert.equal(document.getElementById('compose-chip-label').textContent, '未带网页');
    for (const [id, title] of [[18, 'Fixture article'], [17, 'Fixture video']]) {
      document.dispatchEvent(new dom.window.CustomEvent('fixture-activate-tab', { detail: id }));
      await until(() => document.getElementById('compose-chip-label').textContent === '当前网页：' + title, 'attach ' + title);
      check('tab switch to ' + title);
    }
    const activate = id => document.dispatchEvent(new dom.window.CustomEvent('fixture-activate-tab', { detail: id }));
    const shortcuts = document.getElementById('workflow-shortcuts');
    assert.ok(shortcuts.hidden, 'unrelated site has no marketplace shortcuts');
    activate(19);
    await until(() => !shortcuts.hidden && shortcuts.querySelector('[data-workflow="campaign-data"]'), 'Shopee seller shortcuts');
    assert.ok(shortcuts.querySelector('[data-workflow="product-listing"]'));
    assert.ok(!shortcuts.querySelector('[data-workflow="product-capture"]'));
    shortcuts.querySelector('[data-workflow="campaign-data"]').click();
    await until(() => marketing.open, 'open campaigns without the catalog');
    assert.equal(document.getElementById('shopee-marketing-title').textContent, '活动数据');
    click('shopee-marketing-close');
    activate(20);
    await until(() => !shortcuts.hidden && shortcuts.querySelector('[data-workflow="product-capture"]'), 'Amazon detail shortcut');
    assert.deepEqual([...shortcuts.querySelectorAll('[data-workflow]')].map(button => button.dataset.workflow), ['product-capture']);
    activate(21);
    await until(() => shortcuts.querySelector('[data-workflow="temu-product-listing"]'), 'show Temu seller listing shortcut');
    assert.equal(shortcuts.querySelector('[data-workflow="product-capture"]'), null, 'keep seller and retail entries separate');
    activate(22);
    await until(() => shortcuts.querySelector('[data-workflow="identify-tab"]'), 'show address permission action');
    shortcuts.querySelector('[data-workflow="identify-tab"]').click();
    await until(() => shortcuts.querySelector('[data-workflow="product-capture"]'), 'Temu shortcut after granting tab address access');
    assert.equal(document.getElementById('workflow-shortcut-site').textContent, 'Temu');
    check('marketplace shortcut transitions');

    // Parallel sessions: composer draft isolation, concurrent streaming, and independent stop
    if (state().open) click('btn-sc-close');
    field(document, 'input', 'chat-draft-Alpha');
    sessionTab('Beta').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Beta' && document.getElementById('input').value === '', 'Beta draft starts clean');
    check('Beta composer draft clean');
    field(document, 'input', 'chat-draft-Beta');
    sessionTab('Alpha').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Alpha' && document.getElementById('input').value === 'chat-draft-Alpha', 'Alpha composer draft restored');
    check('Alpha composer draft restored');

    field(document, 'input', '[STREAM:Alpha] 并行流式验证');
    click('btn-send');
    await until(() => sessionTab('Alpha')?.dataset.status === 'running' && document.getElementById('msgs').textContent.includes('[REPLY:Alpha#1]'), 'Alpha streaming');
    sessionTab('Beta').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Beta' && document.getElementById('input').value === 'chat-draft-Beta', 'switch to Beta while Alpha streams');
    check('Beta foreground isolated while Alpha streams');
    field(document, 'input', '[STREAM:Beta] 并行流式验证');
    click('btn-send');
    await until(() => sessionTab('Alpha')?.dataset.status === 'running' && sessionTab('Beta')?.dataset.status === 'running' &&
      document.getElementById('msgs').textContent.includes('[REPLY:Beta#1]'), 'Alpha and Beta streaming concurrently');
    check('concurrent parallel streaming');

    sessionTab('Alpha').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Alpha' && state().sendIsStop, 'switch back to Alpha to stop');
    click('btn-send');
    await until(() => sessionTab('Alpha')?.dataset.status !== 'running', 'Alpha stopped');
    assert.equal(sessionTab('Beta')?.dataset.status, 'running', 'stopping Alpha must not interrupt Beta');
    check('Alpha stopped while Beta still streaming');

    await until(() => sessionTab('Beta')?.dataset.status === 'done', 'Beta finishes streaming in background', 8000);
    sessionTab('Beta').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Beta' && state().betaHasDoneReply, 'Beta displays full reply without Alpha leakage');
    assert.equal(document.getElementById('msgs').textContent.includes('[REPLY:Alpha#'), false, 'Beta must not contain Alpha stream text');
    check('Beta completed cleanly after Alpha stop');

    // Multi-session HITL serial queue: source session badge, approve executes once, reject executes zero
    sessionTab('Alpha').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Alpha', 'focus Alpha for HITL');
    field(document, 'input', '[HITL:Alpha] 检查标签管理');
    click('btn-send');
    await until(() => ['running', 'hitl'].includes(sessionTab('Alpha')?.dataset.status), 'Alpha HITL started');
    sessionTab('Beta').querySelector('.session-tab-main').click();
    await until(() => state().owner === 'Beta', 'focus Beta for HITL');
    field(document, 'input', '[HITL:Beta] 检查标签管理');
    click('btn-send');

    await until(() => state().hitlOpen && state().hitlQueueCount >= 2 && state().hitlBadgeText.includes('Question Alpha'), 'HITL modal queued with Alpha first');
    check('HITL serial queue showing Alpha badge');
    click('btn-hitl-approve');
    await until(() => state().hitlOpen && state().hitlBadgeText.includes('Question Beta'), 'HITL advances to Beta after approving Alpha');
    check('HITL advanced to Beta after approving Alpha');
    click('btn-hitl-reject');
    await until(() => !state().hitlOpen &&
      state().hitlRequests.some(r => r.tag === 'Alpha' && r.outcome === 'approved' && r.execCount === 1) &&
      state().hitlRequests.some(r => r.tag === 'Beta' && r.outcome === 'rejected' && r.execCount === 0), 'HITL approve/reject settled with strict execution counts');
    assert.equal(state().hitlRequests.every(r => r.execCount <= 1), true, 'HITL operations must never execute twice');
    check('HITL strict no-duplicate execution');

    await until(() => requiredVisits.panel.every(v => visits.has(v)), 'missing panel coverage: ' + [...visits]);
    console.log('Passed sidebar navigation, history, parallel streaming, HITL queue, cross-platform workflows and branch isolation at width ' + width);
  } finally { dom.window.close(); }
}

const { document, dom, errors, visits } = await mount(await instrumentedFixture('graph'), 900);
try {
  const seen = new Set();
  const check = () => {
    const s = readGraph({ document });
    for (const key of ['ready', 'topicsMatch', 'selectionMatches', 'sourcesMatch']) assert.ok(s[key], JSON.stringify(s));
    seen.add(s.name);
    assert.deepEqual(errors, []);
  };
  await until(() => readGraph({ document }).ready, 'load clippings');
  for (const domain of ['', 'Research', 'Engineering']) {
    field(document, 'domain', domain);
    for (const query of ['', 'queue', 'Notebook', 'no-match', '']) {
      field(document, 'query', query);
      check();
      for (let i = 0; i < document.querySelectorAll('#topics button').length; i++) {
        document.querySelectorAll('#topics button')[i].click();
        check();
      }
    }
  }
  document.querySelector('#edges button').click();
  assert.equal(document.getElementById('domain').value, '');
  check();
  assert.deepEqual([...seen].sort(), ['agent', 'notes', 'queue', '无匹配主题'].sort());
  await until(() => requiredVisits.graph.every(v => visits.has(v)), 'missing graph coverage: ' + [...visits]);
  console.log('Passed graph topic, source, domain, related-topic and empty-state checks.');
} finally { dom.window.close(); }

// P1 deterministic fixed regression 1: Xiaohongshu offline outreach (lead switch invalidation & zero real sends)
{
  const { document, dom, errors, visits } = await mount(await instrumentedFixture('xhs'), 400);
  const state = () => readXhs({ document });
  const check = (label) => {
    const s = state();
    for (const key of ['zeroRealSend', 'noStaleLeadCopyLeak', 'draftButtonMatchesSelection', 'sensitiveGuardAgrees', 'liveSendGuardAgrees']) {
      assert.ok(s[key], label + ' / ' + key + ' ' + JSON.stringify(s));
    }
    assert.deepEqual(errors, []);
    return s;
  };
  try {
    await until(() => state().ready && document.querySelector('#workflow-shortcuts [data-workflow="xhs-lead-discovery"]'), 'boot xhs fixture');
    document.querySelector('#workflow-shortcuts [data-workflow="xhs-lead-discovery"]').click();
    await until(() => state().dialogOpen && state().leadsReady, 'open xhs lead dialog');
    check('xhs opened');

    field(document, 'xhs-channel', 'dm');
    document.getElementById('xhs-lead-select-0').click();
    document.getElementById('xhs-run-outreach').click();
    await until(() => state().hasDraftButton && state().previewText.includes('LeadA专属理由') && state().previewText.includes('单次点击偏贵'), 'Lead A DM preview');
    check('Lead A DM preview');

    document.getElementById('xhs-fill-dm-draft').click();
    await until(() => !state().hasDraftButton && state().previewText.includes('预填回执') && state().telemetry.draftPrefillCount === 1, 'Lead A draft prefilled');
    check('Lead A draft prefilled');

    // Switch Lead A -> Lead B: old prefill receipt, copy, follow-up, and reason must immediately vanish
    document.getElementById('xhs-lead-select-0').click();
    document.getElementById('xhs-lead-select-1').click();
    assert.equal(state().previewVisible, false, 'Lead A preview must clear immediately on switching to Lead B');
    assert.equal(state().previewText, '', 'Lead A preview text must be empty after switching to Lead B');
    check('Lead B invalidated old Lead A receipt');

    document.getElementById('xhs-run-outreach').click();
    await until(() => state().hasDraftButton && state().previewText.includes('LeadB专属理由') && state().previewText.includes('逐项核对规格'), 'Lead B DM refreshed');
    assert.equal(state().previewText.includes('LeadA专属理由'), false, 'Lead B preview must not contain Lead A reason');
    check('Lead B DM refreshed');

    // Custom edit for Lead A -> switch to Lead B -> old custom preview immediately invalidated
    document.getElementById('xhs-lead-select-1').click();
    document.getElementById('xhs-lead-select-0').click();
    field(document, 'xhs-templates', 'LeadA定制演练文案：{nickname}，可以一起复盘广告投放吗？');
    document.getElementById('xhs-run-outreach').click();
    await until(() => state().previewVisible && state().previewText.includes('LeadA定制演练文案'), 'Lead A custom preview');
    document.getElementById('xhs-lead-select-0').click();
    document.getElementById('xhs-lead-select-1').click();
    assert.equal(state().previewVisible, false, 'Custom Lead A preview must clear when switching to Lead B');
    check('Lead A custom preview invalidated on switch');

    // Sensitive word strictly blocks outreach
    field(document, 'xhs-templates', '加微信私聊详情，发你报价单');
    assert.equal(state().safetyError, true);
    assert.equal(state().runDisabled, true);
    check('Sensitive word blocked');

    // Cooldown lead (Lead C) blocked without draft action
    field(document, 'xhs-templates', '你好，看到你在关注这个话题。你最希望解决哪个具体问题？');
    document.getElementById('xhs-lead-select-1').click();
    document.getElementById('xhs-lead-select-2').click();
    document.getElementById('xhs-run-outreach').click();
    await until(() => state().previewVisible && state().previewText.includes('冷却') && !state().hasDraftButton, 'Lead C cooldown blocked');
    check('Cooldown lead blocked');

    // Live send toggle without explicit confirm blocks execution and resets cleanly
    document.getElementById('xhs-lead-select-2').click();
    document.getElementById('xhs-lead-select-0').click();
    document.getElementById('xhs-real-send-toggle').click();
    assert.equal(state().runDisabled, true, 'Live toggle without confirm must disable submit');
    check('Live toggle guarded');
    document.getElementById('xhs-real-send-toggle').click();
    assert.equal(state().execModeDisabled, true);
    assert.equal(state().execMode, 'prefill_only');
    check('Live toggle reset');

    await until(() => requiredVisits.xhs.every(v => visits.has(v)), 'missing xhs coverage: ' + [...visits]);
    console.log('Passed P1 XHS offline lead-switch invalidation and zero-send rehearsal checks.');
  } finally {
    document.getElementById('xhs-lead-dialog')?.close();
    dom.window.close();
  }
}

// P1 deterministic fixed regression 2: TikTok / Shopee / Temu offline SKU binding, form restoration, duplicate-submit lock
{
  const { document, dom, errors, visits } = await mount(await instrumentedFixture('marketplace'), 400);
  const state = () => readMarketplace({ document });
  const check = (label) => {
    const s = state();
    for (const key of ['zeroExternalFetch', 'dialogAgrees', 'boundSkusValid', 'temuNotesIsolated', 'noDuplicateSubmits']) {
      assert.ok(s[key], label + ' / ' + key + ' ' + JSON.stringify(s));
    }
    assert.deepEqual(errors, []);
    return s;
  };
  const activate = id => document.dispatchEvent(new dom.window.CustomEvent('fixture-activate-tab', { detail: id }));
  const openCatalogPlatform = (platformId, workflowId) => {
    const dialog = document.getElementById('workflow-catalog-dialog');
    if (!dialog.open) document.getElementById('btn-ptc-flow').click();
    dialog.querySelector(`#workflow-platform button[data-platform="${platformId}"]`).click();
    dialog.querySelector(`[data-workflow="${workflowId}"]`).click();
  };
  const pickTemuOption = async (containerId, label) => {
    const container = document.getElementById(containerId);
    container.querySelector('.temu-select-trigger').click();
    await delay(20);
    const opt = [...container.querySelectorAll('.temu-select-option')].find(btn => btn.textContent.trim() === label);
    assert.ok(opt, `missing option ${label} in ${containerId}`);
    opt.click();
  };
  try {
    await until(() => state().ready, 'boot marketplace fixture');

    // 1. Product Capture & Library SKU save
    activate(20);
    await until(() => document.querySelector('#workflow-shortcuts [data-workflow="product-capture"]'), 'Amazon shortcut');
    document.querySelector('#workflow-shortcuts [data-workflow="product-capture"]').click();
    await until(() => state().captureOpen && state().captureSummary.includes('SKU 2'), 'capture Amazon SKUs');
    const saveBtn = document.getElementById('product-capture-save');
    saveBtn.click();
    saveBtn.click();
    await until(() => state().captureStatus.includes('已保存到插件商品库') && state().telemetry.productSaveCount === 1, 'saved product once');
    check('product library saved');
    document.getElementById('product-capture-close').click();

    // 2. Shopee valid SKU binding + rapid triple-click dedup
    activate(19);
    await until(() => state().fixtureTabId === 19, 'Shopee seller tab');
    openCatalogPlatform('shopee', 'product-listing');
    await until(() => state().ptcOpen, 'open Shopee listing dialog');
    document.getElementById('ptc-load-directory').click();
    await until(() => state().ptcJobsText.includes('Shopee Linen Shirt'), 'load valid Shopee dir');
    field(document, 'ptc-batch-concurrency', '4');
    const ptcStart = document.getElementById('ptc-batch-start');
    ptcStart.click();
    ptcStart.click();
    ptcStart.click();
    assert.equal(ptcStart.disabled, true, 'Shopee submit button must disable immediately on click');
    await until(() => state().ptcStatus.includes('已创建 1/1') && state().telemetry.shopeeSubmitCount === 1, 'Shopee created strictly once');
    assert.deepEqual(state().telemetry.boundSkus.shopee, ['Red M:SHP-RED-M:129:12', 'Blue L:SHP-BLUE-L:139:8']);
    check('Shopee SKU bound and deduped');

    // 3. Shopee bad SKU blocked
    field(document, 'ptc-manual-directory', '/offline/shopee-bad-sku');
    document.getElementById('ptc-load-manual-directory').click();
    await until(() => state().ptcJobsText.includes('Shopee Bad SKU Shirt'), 'load bad Shopee SKU dir');
    document.getElementById('ptc-batch-start').click();
    await until(() => state().ptcJobsText.includes('未找到唯一匹配的 SKU 行') && state().telemetry.shopeeBlockedSkuCount >= 1, 'Shopee bad SKU blocked');
    assert.equal(state().telemetry.shopeeSubmitCount, 1, 'Bad SKU must never increment Shopee submit count');
    check('Shopee bad SKU blocked');

    // 4. Shopee form restoration across close -> platform switch -> reopen
    field(document, 'ptc-manual-directory', '/offline/shopee-restored');
    field(document, 'ptc-batch-concurrency', '6');
    document.getElementById('ptc-back').click();
    document.querySelector('#workflow-platform button[data-platform="temu"]').click();
    openCatalogPlatform('shopee', 'product-listing');
    await until(() => state().ptcOpen && state().ptcManual === '/offline/shopee-restored' && state().ptcConcurrency === '6', 'Shopee form restored');
    check('Shopee form restored');
    document.getElementById('ptc-close').click();

    // 5 & 6. Temu Listing multi-product notes isolation + form restoration
    activate(21);
    await until(() => state().fixtureTabId === 21, 'Temu seller tab');
    openCatalogPlatform('temu', 'temu-product-listing');
    await until(() => state().temuOpen, 'open Temu listing dialog');
    document.querySelector('#temu-listing-dialog [data-action="choose"]').click();
    await until(() => state().temuDirectorySummary.includes('3 件商品') && state().temuCategory.includes('运动杯'), 'load Temu multi dir');
    field(document, 'temu-product-notes', 'SKU:BOTTLE-BLK-500 专属备注');
    await pickTemuOption('temu-product-item', 'Temu Yoga Mat');
    await until(() => state().temuProduct === 'Temu Yoga Mat' && state().temuNotes === '', 'Temu Product B clean notes');
    check('Temu Product B isolated');
    field(document, 'temu-product-notes', 'SKU:MAT-GRN-6MM 专属备注');
    await pickTemuOption('temu-product-item', 'Temu Insulated Bottle');
    await until(() => state().temuProduct === 'Temu Insulated Bottle' && state().temuNotes === 'SKU:BOTTLE-BLK-500 专属备注', 'Temu Product A notes restored');
    await pickTemuOption('temu-listing-site', '加拿大站');
    document.querySelector('#temu-listing-dialog [data-action="back"]').click();
    document.querySelector('#workflow-platform button[data-platform="shopee"]').click();
    openCatalogPlatform('temu', 'temu-product-listing');
    await until(() => state().temuOpen && state().temuSite === '加拿大站' && state().temuNotes === 'SKU:BOTTLE-BLK-500 专属备注', 'Temu form restored');
    check('Temu form restored');

    // 7. Temu Listing valid SKU binding + rapid triple-click dedup
    await until(() => state().temuCategory.includes('运动杯') && !state().temuRunDisabled, 'Temu ready to run');
    const temuRun = document.querySelector('#temu-listing-dialog [data-action="run"]');
    temuRun.click();
    temuRun.click();
    temuRun.click();
    assert.equal(temuRun.disabled, true, 'Temu run button must disable immediately on click');
    await until(() => !state().temuStopVisible && state().telemetry.temuSubmitCount === 1, 'Temu prefilled strictly once');
    assert.equal(state().telemetry.boundSkus.temu.length, 2);
    check('Temu SKU bound and deduped');

    // 8. Temu Listing bad SKU blocked
    await pickTemuOption('temu-product-item', 'Temu Bad SKU Mug');
    await until(() => state().temuProduct === 'Temu Bad SKU Mug' && state().temuCategory.includes('运动杯') && !state().temuRunDisabled, 'Temu Bad SKU ready');
    document.querySelector('#temu-listing-dialog [data-action="run"]').click();
    await until(() => !state().temuStopVisible && state().telemetry.temuBlockedSkuCount >= 1 && state().temuIssuesText.includes('SKU'), 'Temu bad SKU blocked');
    assert.equal(state().telemetry.temuSubmitCount, 1, 'Bad SKU must not increment Temu submit count');
    check('Temu bad SKU blocked');
    document.querySelector('#temu-listing-dialog [data-action="close"]').click();

    // 9 & 10. Temu Hosted form restoration + rapid triple-click dedup
    openCatalogPlatform('temu', 'temu-hosted');
    await until(() => state().hostedOpen, 'open Temu hosted dialog');
    const hostedForm = document.querySelector('#temu-hosted-dialog form');
    const setHosted = (name, value) => {
      const el = hostedForm.elements.namedItem(name);
      el.value = value;
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    setHosted('marginPct', '35');
    setHosted('root', '/offline/hosted-restored');
    setHosted('term-price', '99');
    document.querySelector('#temu-hosted-dialog [data-action="back"]').click();
    document.querySelector('#workflow-platform button[data-platform="tiktok-shop"]').click();
    openCatalogPlatform('temu', 'temu-hosted');
    await until(() => state().hostedOpen && state().hostedMargin === '35' && state().hostedRoot === '/offline/hosted-restored' && state().hostedPrice === '99', 'Temu hosted form restored');
    check('Temu hosted form restored');
    const hostedApproved = hostedForm.elements.namedItem('approved');
    hostedApproved.checked = true;
    hostedApproved.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const hostedRunBtn = document.querySelector('#temu-hosted-dialog button[type="submit"][value="run"]');
    hostedRunBtn.click();
    hostedRunBtn.click();
    hostedRunBtn.click();
    assert.equal(hostedRunBtn.disabled, true, 'Temu hosted run button must disable immediately');
    await until(() => state().telemetry.hostedRunCount === 1 && state().hostedDetail.includes('离线托管完成'), 'Temu hosted ran strictly once');
    check('Temu hosted deduped');
    document.querySelector('#temu-hosted-dialog [data-action="close"]').click();

    // 11 & 12. TikTok MX SKU binding / switch / bad SKU blocked / dedup submit + MX approval cancel dedup
    activate(24);
    await until(() => document.querySelector('#workflow-shortcuts [data-workflow="tiktok-mx-draft"]'), 'TikTok MX seller shortcut');
    document.querySelector('#workflow-shortcuts [data-workflow="tiktok-mx-draft"]').click();
    await until(() => state().composerValue.startsWith('使用「TikTok 墨西哥商品草稿」'), 'TikTok MX prefilled without auto-send');
    field(document, 'input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:VALID-A]');
    document.getElementById('btn-send').click();
    await until(() => state().msgsText.includes('[TIKTOK-MX:BOUND:A]') && !state().sendIsStop, 'TikTok MX Product A SKU bound');
    assert.equal(state().telemetry.boundSkus.tiktok.length, 2);

    field(document, 'input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:VALID-B]');
    document.getElementById('btn-send').click();
    await until(() => state().msgsText.includes('[TIKTOK-MX:BOUND:B]') && !state().sendIsStop, 'TikTok MX Product B SKU bound');
    assert.deepEqual(state().telemetry.boundSkus.tiktok, ['JP-B1:Negro / 500ml:299:14']);

    field(document, 'input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:BAD-SKU]');
    document.getElementById('btn-send').click();
    await until(() => state().msgsText.includes('[TIKTOK-MX:SKU-BLOCKED]') && !state().sendIsStop && state().telemetry.tiktokBlockedSkuCount >= 1, 'TikTok MX bad SKU blocked');
    assert.equal(state().telemetry.tiktokSubmitCount, 0);

    field(document, 'input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:SUBMIT:draft-01]');
    document.getElementById('btn-send').click();
    await until(() => state().msgsText.includes('[TIKTOK-MX:SUBMITTED:draft-01]') && !state().sendIsStop, 'TikTok MX draft submitted once');
    field(document, 'input', '使用「TikTok 墨西哥商品草稿」 [TIKTOK-MX:SUBMIT:draft-01]');
    document.getElementById('btn-send').click();
    await until(() => state().msgsText.includes('[TIKTOK-MX:DEDUP:draft-01]') && !state().sendIsStop, 'TikTok MX duplicate submit blocked');
    assert.equal(state().telemetry.tiktokSubmitCount, 1);

    document.getElementById('btn-settings').click();
    document.getElementById('settings-tab-advanced').click();
    document.querySelector('#settings-group-mx-approval > summary').click();
    await until(() => document.querySelector('#mx-approval-pending button'), 'MX approval watch loaded');
    const stopWatchBtn = document.querySelector('#mx-approval-pending button');
    stopWatchBtn.click();
    stopWatchBtn.click();
    stopWatchBtn.click();
    await until(() => state().mxPendingCount === 0 && state().telemetry.mxApprovalCancelCount === 1, 'MX approval cancelled strictly once');
    check('TikTok MX deduped');

    await until(() => requiredVisits.marketplace.every(v => visits.has(v)), 'missing marketplace coverage: ' + [...visits]);

    // Verify localStorage draft persistence survives a fresh sidepanel mount (reload recovery)
    const persistedShopee = dom.window.localStorage.getItem('pagelens.shopee.listingDraft.v1');
    const persistedTemuSite = dom.window.localStorage.getItem('pagelens.temu.listingSite');
    const persistedTemuDraft = dom.window.localStorage.getItem('pagelens.temu.listingDraft.v1');
    assert.ok(persistedShopee && persistedTemuSite === '加拿大站' && persistedTemuDraft, 'drafts persisted to localStorage');
    const reloadDom = new JSDOM(await instrumentedFixture('marketplace'), {
      url: 'https://fixture.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(w) {
        w.navigator.sendBeacon = () => true;
        Object.assign(w, {
          innerWidth: 400, TextEncoder, TextDecoder, structuredClone, ReadableStream, Response,
          CompressionStream, DecompressionStream,
        });
        w.HTMLElement.prototype.scrollIntoView = () => {};
        w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
        w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
        w.localStorage.setItem('pagelens.shopee.listingDraft.v1', persistedShopee);
        w.localStorage.setItem('pagelens.temu.listingSite', persistedTemuSite);
        w.localStorage.setItem('pagelens.temu.listingDraft.v1', persistedTemuDraft);
      },
    });
    try {
      const rdoc = reloadDom.window.document;
      await until(() => readMarketplace({ document: rdoc }).ready, 'boot reloaded marketplace panel');
      rdoc.getElementById('btn-ptc-flow').click();
      rdoc.querySelector('#workflow-platform button[data-platform="shopee"]').click();
      rdoc.querySelector('#workflow-catalog-dialog [data-workflow="product-listing"]').click();
      await until(() => rdoc.getElementById('ptc-flow-dialog')?.open, 'reloaded Shopee dialog');
      assert.equal(rdoc.getElementById('ptc-manual-directory').value, '/offline/shopee-restored');
      assert.equal(rdoc.getElementById('ptc-batch-concurrency').value, '6');
      rdoc.getElementById('ptc-back').click();
      rdoc.querySelector('#workflow-platform button[data-platform="temu"]').click();
      rdoc.querySelector('#workflow-catalog-dialog [data-workflow="temu-product-listing"]').click();
      await until(() => rdoc.getElementById('temu-listing-dialog')?.open, 'reloaded Temu dialog');
      assert.equal(rdoc.getElementById('temu-listing-site-value').textContent, '加拿大站');
      rdoc.querySelector('#temu-listing-dialog [data-action="choose"]').click();
      await until(() => rdoc.getElementById('temu-product-notes').value === 'SKU:BOTTLE-BLK-500 专属备注', 'reloaded Temu Product A notes');
    } finally {
      reloadDom.window.document.getElementById('temu-listing-dialog')?.close();
      reloadDom.window.document.getElementById('ptc-flow-dialog')?.close();
      reloadDom.window.close();
    }

    console.log('Passed P1 marketplace offline SKU binding, form restoration, reload persistence, and duplicate-submit prevention checks.');
  } finally {
    document.getElementById('temu-hosted-dialog')?.close();
    document.getElementById('temu-listing-dialog')?.close();
    document.getElementById('ptc-flow-dialog')?.close();
    dom.window.close();
  }
}
