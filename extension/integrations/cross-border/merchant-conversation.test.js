import assert from 'node:assert/strict';
import test from 'node:test';
import { installMerchantConversation, MERCHANT_CONVERSATION_CLAIM, MERCHANT_CONVERSATION_OPEN, MERCHANT_PANEL } from './merchant-conversation.js';

function event() {
  const listeners = [];
  return { listeners, addListener(fn) { listeners.push(fn); } };
}

function browser(defaultPath = MERCHANT_PANEL) {
  const state = {};
  const tab = { id: 42, url: '', incognito: false };
  const api = {
    runtime: {
      id: 'merchant-test',
      getManifest: () => ({ side_panel: { default_path: defaultPath } }),
      getURL: path => `chrome-extension://merchant-test/${path}`,
      onMessage: event(),
      onMessageExternal: event(),
    },
    storage: { session: {
      async get(key) { return { [key]: state[key] }; },
      async set(entry) { Object.assign(state, entry); },
      async remove(key) { delete state[key]; },
    } },
    tabs: {
      onRemoved: event(),
      async create({ url }) { tab.url = url; return tab; },
      async update(id, { url }) { assert.equal(id, tab.id); tab.url = url; },
      async remove() {},
    },
  };
  const source = () => ({ url: tab.url, origin: new URL(tab.url).origin, frameId: 0, documentId: 'document', documentLifecycle: 'active', tab });
  const panel = { id: api.runtime.id, url: api.runtime.getURL(MERCHANT_PANEL) };
  return { api, tab, panel, source };
}

function message(event, request, sender) {
  return new Promise(resolve => {
    if (event.listeners[0]?.(request, sender, resolve) !== true) resolve(undefined);
  });
}

test('普通侧栏不注册商家入口', () => {
  const { api } = browser('sidepanel/index.html');
  installMerchantConversation(api);
  assert.equal(api.runtime.onMessage.listeners.length, 0);
  assert.equal(api.runtime.onMessageExternal.listeners.length, 0);
});

test('商家按钮打开新标签，只有该标签的工作台顶层页面可领取一次', async () => {
  const { api, panel, tab, source } = browser();
  installMerchantConversation(api);
  const request = { type: MERCHANT_CONVERSATION_OPEN };
  assert.equal(await message(api.runtime.onMessage, request, { ...panel, url: api.runtime.getURL('sidepanel/index.html') }), undefined);
  assert.equal(tab.url, '');
  assert.deepEqual(await message(api.runtime.onMessage, request, panel), { ok: true });
  const url = new URL(tab.url);
  assert.equal(url.origin + url.pathname, 'https://allinone.uban360.com/ai-shop-cross-country/');
  assert.match(url.hash, /^#\/ai-tools-kj-cross\?view=tools&menu=market&newConversation=/u);
  const token = new URLSearchParams(url.hash.split('?')[1]).get('newConversation');
  const claim = { type: MERCHANT_CONVERSATION_CLAIM, token };
  assert.equal(await message(api.runtime.onMessageExternal, claim, { ...source(), frameId: 2 }), undefined);
  assert.equal(await message(api.runtime.onMessageExternal, claim, { ...source(), origin: 'https://other.invalid' }), undefined);
  assert.deepEqual(await message(api.runtime.onMessageExternal, claim, { ...source(), tab: { id: 43 } }), { ok: false });
  const concurrent = await Promise.all([
    message(api.runtime.onMessageExternal, claim, source()),
    message(api.runtime.onMessageExternal, claim, source()),
  ]);
  assert.deepEqual(concurrent, [{ ok: true }, { ok: false }]);
  assert.deepEqual(await message(api.runtime.onMessageExternal, claim, source()), { ok: false });
});

test('超过入口有效期后不能触发新话题', async () => {
  const { api, panel, tab, source } = browser();
  let now = 100;
  installMerchantConversation(api, () => now);
  await message(api.runtime.onMessage, { type: MERCHANT_CONVERSATION_OPEN }, panel);
  const token = new URLSearchParams(new URL(tab.url).hash.split('?')[1]).get('newConversation');
  now += 11 * 60 * 1000;
  assert.deepEqual(await message(api.runtime.onMessageExternal, { type: MERCHANT_CONVERSATION_CLAIM, token }, source()), { ok: false });
});
