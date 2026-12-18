import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import { settingsFixture } from '../../scripts/bombadil/settings-fixture.mjs';
import { readSettingsState } from '../../scripts/bombadil/settings-state.js';
import { defaultSettings, normalizeSettings } from '../lib/storage.js';
import { createSettingsPage, settingsFormPatch } from '../sidepanel/settings-page.js';
import { bindCrossBorderWorkerPanel } from '../integrations/cross-border/panel.js';

const errors = [];
const virtualConsole = new VirtualConsole().on('jsdomError', err => errors.push(err));
const dom = new JSDOM(await settingsFixture(), {
  url: 'https://fixture.invalid/', runScripts: 'dangerously', virtualConsole,
});
const { document, KeyboardEvent } = dom.window;
const tab = name => document.querySelector(`[data-settings-tab="${name}"]`);
function click(name) {
  tab(name).focus();
  tab(name).click();
}
function check(expected, action, keyboard = false) {
  const state = readSettingsState({ document });
  assert.ok(state.tabAndPanelAgree, action + ': visible panel must match selected tab');
  assert.ok(state.keyboardAccess, action + ': tab order and focus must match selection');
  assert.equal(state.selected, expected, action);
  if (keyboard) assert.equal(state.focusedTab, expected, action + ': keyboard focus');
  assert.equal(state.draft, 'unsaved-model', action + ': unsaved model');
}

try {
  check('basic', 'initial state');
  for (const start of ['basic', 'advanced']) {
    const other = start === 'basic' ? 'advanced' : 'basic';
    for (const [action, expected] of [
      ['basic', 'basic'], ['advanced', 'advanced'], ['Home', 'basic'], ['End', 'advanced'],
      ['ArrowLeft', other], ['ArrowRight', other],
    ]) {
      click(start);
      check(start, 'prepare ' + start);
      const keyboard = action !== 'basic' && action !== 'advanced';
      if (keyboard) tab(start).dispatchEvent(new KeyboardEvent('keydown', { key: action, bubbles: true }));
      else click(action);
      check(expected, start + ' → ' + action, keyboard);
    }
  }
  assert.deepEqual(errors, []);
  const settingsText = document.getElementById('view-settings').textContent;
  assert.equal(settingsText.includes('语音与配音'), false, 'settings must not offer speech or dubbing');
  assert.equal(settingsText.includes('同声传译'), false, 'settings must not offer interpretation');
  for (const hiddenLabel of ['JEV 决策模型', 'Skill 扩展', '自定义外观', '自定义配色', '运行追踪', '快捷问题', 'PageLens']) {
    assert.equal(settingsText.includes(hiddenLabel), false, `settings must not expose hidden config entry: ${hiddenLabel}`);
  }
  for (const hiddenId of [
    'block-jev', 'jev-enabled', 'btn-jev-test',
    'settings-group-skills', 'skills-enabled', 'btn-skills-pick',
    'settings-group-agents', 'block-agent-gateway', 'agent-gateway', 'hub-outbound-section',
    'settings-group-colors', 'block-custom-appearance', 'btn-theme-reset',
    'settings-group-trace', 'block-langfuse', 'langfuse-enabled',
    'settings-group-shortcuts', 'btn-add-shortcut',
  ]) {
    assert.equal(document.getElementById(hiddenId), null, `hidden config control #${hiddenId} must not render in settings`);
  }
  for (const keptId of [
    'settings-group-parameters',
    'settings-group-native', 'agent-bridge', 'agent-inbox', 'inbox-activity-detail',
    'settings-group-cross-border', 'block-cross-border-worker', 'settings-state-cross-border',
    'settings-group-mx-approval',
    'settings-group-geekbi',
  ]) {
    assert.ok(document.getElementById(keptId), `retained config control #${keptId} must remain in settings`);
  }
  assert.equal(document.querySelectorAll('#block-answer [data-ui-theme]').length, 5, 'preset themes remain in basic settings');
  console.log('Passed all 12 settings navigation transitions.');
} finally {
  dom.window.close();
}

const sidepanelHtml = await readFile(new URL('../sidepanel/index.html', import.meta.url), 'utf8');

function withSettingsPage(settings, run) {
  const pageDom = new JSDOM(sidepanelHtml, { url: 'https://fixture.invalid/' });
  const prevDoc = globalThis.document;
  const prevOption = globalThis.Option;
  const prevStorage = globalThis.localStorage;
  globalThis.document = pageDom.window.document;
  globalThis.Option = pageDom.window.Option;
  globalThis.localStorage = pageDom.window.localStorage;
  try {
    const root = pageDom.window.document.getElementById('view-settings');
    const page = createSettingsPage({
      root,
      getSettings: () => settings,
      onModelChange() {},
    });
    run({ document: pageDom.window.document, root, page });
  } finally {
    globalThis.document = prevDoc;
    globalThis.Option = prevOption;
    globalThis.localStorage = prevStorage;
    pageDom.window.close();
  }
}

// (a) Unconfigured model: reveals basic tab & #block-text, expands provider manager, focuses toggle summary
withSettingsPage(defaultSettings(), ({ root, page }) => {
  const providerManager = root.querySelector('#settings-provider-manager');
  const blockText = root.querySelector('#block-text');
  const toggleBtn = root.querySelector('#btn-toggle-provider-manager');
  const textSelect = root.querySelector('#settings-text-model');
  providerManager.open = false;
  page.showTab('advanced');

  const scrollCalls = [];
  blockText.scrollIntoView = (opts) => scrollCalls.push(opts);
  let focusCalls = 0;
  const origFocus = toggleBtn.focus.bind(toggleBtn);
  toggleBtn.focus = (...args) => {
    focusCalls += 1;
    return origFocus(...args);
  };

  page.openModelSettings();

  assert.equal(root.querySelector('#settings-tab-basic').getAttribute('aria-selected'), 'true');
  assert.equal(root.querySelector('#settings-basic').hidden, false);
  assert.equal(root.querySelector('#settings-advanced').hidden, true);
  assert.equal(providerManager.open, true);
  assert.deepEqual(scrollCalls, [{ block: 'nearest' }]);
  assert.equal(textSelect.disabled, true);
  assert.equal(focusCalls, 1);
});

// (b) Configured & ready text model: reveals basic tab & #block-text, keeps provider manager collapsed, focuses model select
withSettingsPage(
  normalizeSettings({
    textProviders: [
      {
        id: 'openai-ready',
        name: 'OpenAI',
        preset: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-ready',
        models: [{ id: 'gpt-4o-mini', enabled: true }],
      },
    ],
    textRef: { providerId: 'openai-ready', modelId: 'gpt-4o-mini' },
  }),
  ({ document, root, page }) => {
    const providerManager = root.querySelector('#settings-provider-manager');
    const blockText = root.querySelector('#block-text');
    const textSelect = root.querySelector('#settings-text-model');
    providerManager.open = false;
    page.showTab('advanced');

    const scrollCalls = [];
    blockText.scrollIntoView = (opts) => scrollCalls.push(opts);

    page.openModelSettings();

    assert.equal(root.querySelector('#settings-tab-basic').getAttribute('aria-selected'), 'true');
    assert.equal(root.querySelector('#settings-basic').hidden, false);
    assert.equal(root.querySelector('#settings-advanced').hidden, true);
    assert.deepEqual(scrollCalls, [{ block: 'nearest' }]);
    assert.equal(providerManager.open, false);
    assert.equal(textSelect.disabled, false);
    assert.equal(document.activeElement, textSelect);
  },
);

// (c) Enabled model option exists but model is not ready: expands provider manager while focusing model select
withSettingsPage(
  normalizeSettings({
    textProviders: [
      {
        id: 'openai-missing-key',
        name: 'OpenAI',
        preset: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        models: [{ id: 'gpt-4o-mini', enabled: true }],
      },
    ],
    textRef: { providerId: 'openai-missing-key', modelId: 'gpt-4o-mini' },
  }),
  ({ document, root, page }) => {
    const providerManager = root.querySelector('#settings-provider-manager');
    const blockText = root.querySelector('#block-text');
    const textSelect = root.querySelector('#settings-text-model');
    providerManager.open = false;
    page.showTab('advanced');

    const scrollCalls = [];
    blockText.scrollIntoView = (opts) => scrollCalls.push(opts);

    page.openModelSettings();

    assert.equal(root.querySelector('#settings-tab-basic').getAttribute('aria-selected'), 'true');
    assert.equal(root.querySelector('#settings-basic').hidden, false);
    assert.equal(root.querySelector('#settings-advanced').hidden, true);
    assert.deepEqual(scrollCalls, [{ block: 'nearest' }]);
    assert.equal(providerManager.open, true);
    assert.equal(textSelect.disabled, false);
    assert.equal(document.activeElement, textSelect);
  },
);

// (d) Merchant locked: reveals #block-merchant-status and focuses workbench link without touching #block-text
withSettingsPage(defaultSettings(), ({ document, root, page }) => {
  const providerManager = root.querySelector('#settings-provider-manager');
  const blockMerchant = root.querySelector('#block-merchant-status');
  const blockText = root.querySelector('#block-text');
  const workbenchLink = root.querySelector('#merchant-open-workbench');
  workbenchLink.href = 'https://workbench.example/';
  providerManager.open = false;
  page.showTab('advanced');

  const merchantScrollCalls = [];
  const textScrollCalls = [];
  blockMerchant.scrollIntoView = (opts) => merchantScrollCalls.push(opts);
  blockText.scrollIntoView = (opts) => textScrollCalls.push(opts);

  page.openModelSettings({ isMerchantLocked: true });

  assert.equal(root.querySelector('#settings-tab-basic').getAttribute('aria-selected'), 'true');
  assert.equal(root.querySelector('#settings-basic').hidden, false);
  assert.equal(root.querySelector('#settings-advanced').hidden, true);
  assert.deepEqual(merchantScrollCalls, [{ block: 'nearest' }]);
  assert.deepEqual(textScrollCalls, []);
  assert.equal(providerManager.open, false);
  assert.equal(document.activeElement, workbenchLink);
});

// (e) Explicit isMerchantLocked: false (unlocked merchant / full profile) targets #block-text rather than #block-merchant-status
withSettingsPage(defaultSettings(), ({ root, page }) => {
  const providerManager = root.querySelector('#settings-provider-manager');
  const blockMerchant = root.querySelector('#block-merchant-status');
  const blockText = root.querySelector('#block-text');
  providerManager.open = false;
  page.showTab('advanced');

  const merchantScrollCalls = [];
  const textScrollCalls = [];
  blockMerchant.scrollIntoView = (opts) => merchantScrollCalls.push(opts);
  blockText.scrollIntoView = (opts) => textScrollCalls.push(opts);

  page.openModelSettings({ isMerchantLocked: false });

  assert.equal(root.querySelector('#settings-basic').hidden, false);
  assert.deepEqual(textScrollCalls, [{ block: 'nearest' }]);
  assert.deepEqual(merchantScrollCalls, []);
  assert.equal(providerManager.open, true);
});

// (f) Resilient when getSettings() returns null and scrollIntoView is absent in JSDOM
{
  const pageDom = new JSDOM(sidepanelHtml, { url: 'https://fixture.invalid/' });
  const prevDoc = globalThis.document;
  const prevOption = globalThis.Option;
  const prevStorage = globalThis.localStorage;
  globalThis.document = pageDom.window.document;
  globalThis.Option = pageDom.window.Option;
  globalThis.localStorage = pageDom.window.localStorage;
  try {
    const root = pageDom.window.document.getElementById('view-settings');
    let activeSettings = defaultSettings();
    const page = createSettingsPage({
      root,
      getSettings: () => activeSettings,
      onModelChange() {},
    });
    const providerManager = root.querySelector('#settings-provider-manager');
    const toggleBtn = root.querySelector('#btn-toggle-provider-manager');
    providerManager.open = false;
    page.showTab('advanced');
    activeSettings = null;

    let focusCalls = 0;
    const origFocus = toggleBtn.focus.bind(toggleBtn);
    toggleBtn.focus = (...args) => {
      focusCalls += 1;
      return origFocus(...args);
    };

    page.openModelSettings(null);

    assert.equal(root.querySelector('#settings-basic').hidden, false);
    assert.equal(providerManager.open, true);
    assert.equal(focusCalls, 1);
  } finally {
    globalThis.document = prevDoc;
    globalThis.Option = prevOption;
    globalThis.localStorage = prevStorage;
    pageDom.window.close();
  }
}

console.log('Passed openModelSettings direct navigation tests.');

// Relay pair input must not mark the settings form dirty.
{
  const pageDom = new JSDOM(sidepanelHtml, { url: 'https://fixture.invalid/' });
  const prevDoc = globalThis.document;
  const prevOption = globalThis.Option;
  const prevStorage = globalThis.localStorage;
  globalThis.document = pageDom.window.document;
  globalThis.Option = pageDom.window.Option;
  globalThis.localStorage = pageDom.window.localStorage;
  try {
    const root = pageDom.window.document.getElementById('view-settings');
    createSettingsPage({
      root,
      getSettings: () => defaultSettings(),
      onModelChange() {},
    });
    const saveStatus = root.querySelector('#save-status');
    const pairInput = root.querySelector('#flow-release-relay-pair-input');
    pairInput.value = 'Ab12_-Cd';
    pairInput.dispatchEvent(new pageDom.window.Event('input', { bubbles: true }));
    assert.notEqual(saveStatus.textContent, '有未保存的更改');

    const deviceName = root.querySelector('#flow-release-device-name');
    deviceName.value = '办公室 Mac';
    deviceName.dispatchEvent(new pageDom.window.Event('input', { bubbles: true }));
    assert.equal(saveStatus.textContent, '有未保存的更改');
  } finally {
    globalThis.document = prevDoc;
    globalThis.Option = prevOption;
    globalThis.localStorage = prevStorage;
    pageDom.window.close();
  }
}

// Saving settings via settingsFormPatch preserves hidden feature settings intact.
{
  const existing = normalizeSettings({
    skillsEnabled: true,
    jev: { enabled: true, baseUrl: 'https://jev.example/v1/systemone', model: 'jev-latest', apiKey: 'jev-secret' },
    langfuse: { enabled: true, baseUrl: 'https://trace.example', publicKey: 'pk-1', secretKey: 'sk-1', environment: 'prod' },
    uiThemeColors: { cyber: { accent: '#aabbcc' } },
  });
  const patch = settingsFormPatch(existing, null);
  assert.equal(patch.skillsEnabled, true);
  assert.deepEqual(patch.jev, existing.jev);
  assert.deepEqual(patch.langfuse, {
    enabled: true,
    baseUrl: 'https://trace.example',
    publicKey: 'pk-1',
    secretKey: 'sk-1',
    environment: 'prod',
  });
}

// Cross-border worker panel mounts inside standalone #settings-group-cross-border and syncs summary badge.
{
  const pageDom = new JSDOM(sidepanelHtml, { url: 'https://fixture.invalid/' });
  try {
    const doc = pageDom.window.document;
    let statusPayload = { paired: false };
    const listeners = [];
    const fakeApi = {
      runtime: {
        sendMessage: async (msg) => {
          if (msg.type === 'pl.crossBorder.status') return { ok: true, value: statusPayload };
          if (msg.type === 'pl.crossBorder.temu-login-status') return { ok: true, value: { accounts: [], selectedId: '' } };
          return { ok: true, value: {} };
        },
      },
      storage: {
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
      permissions: { request: async () => true },
    };
    bindCrossBorderWorkerPanel(doc.getElementById('block-cross-border-worker'), fakeApi);
    await new Promise((r) => setTimeout(r, 10));
    const badge = doc.getElementById('settings-state-cross-border');
    assert.equal(badge.textContent, '未连接');

    for (const [payload, expected] of [
      [{ paired: true, name: '本机 Chrome', status: 'paired' }, '已连接'],
      [{ paired: true, name: '本机 Chrome', status: 'running' }, '执行中'],
      [{ paired: true, name: '本机 Chrome', status: 'connection-error' }, '连接异常'],
    ]) {
      statusPayload = payload;
      for (const fn of listeners) fn({ 'pl.crossBorderWorker.status': { newValue: payload } }, 'local');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(badge.textContent, expected);
    }
  } finally {
    pageDom.window.close();
  }
}

// Verify top-level sidepanel HTML hides SideChat entry points and uses 跨境助手 branding throughout.
{
  const pageDom = new JSDOM(sidepanelHtml, { url: 'https://fixture.invalid/' });
  try {
    const doc = pageDom.window.document;
    assert.equal(doc.title, '跨境助手');
    assert.equal(doc.querySelector('.brand-name')?.textContent, '跨境助手');
    assert.equal(doc.body.textContent.includes('PageLens'), false, 'sidepanel UI must not expose PageLens wording');
    for (const hiddenId of ['btn-sidechat-header', 'sc-margin-rail', 'sc-selection-bar', 'sidechat-pane', 'review-sidechats-container']) {
      assert.equal(doc.getElementById(hiddenId), null, `SideChat entry #${hiddenId} must be hidden`);
    }
    assert.equal(doc.querySelector('.review-tab[data-type="sidechats"]'), null, 'SideChat review tab must be hidden');
    assert.match(doc.getElementById('agent-bridge')?.closest('label')?.textContent || '', /默认开启/);
    assert.match(doc.getElementById('agent-inbox')?.closest('label')?.textContent || '', /默认开启/);
    assert.equal(doc.getElementById('hitl-mode')?.value, 'balanced');
    assert.equal(doc.getElementById('hitl-mode')?.selectedOptions?.[0]?.textContent, '智能审查（推荐）');
  } finally {
    pageDom.window.close();
  }
}

console.log('Passed relay field dirty-form exclusion, hidden settings preservation, branding, and cross-border summary badge.');
