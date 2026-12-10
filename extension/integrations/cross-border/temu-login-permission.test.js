import assert from 'node:assert/strict';
import test from 'node:test';
import { installTemuLoginPermissionFlow, TEMU_LOGIN_ACCESS } from './temu-login-permission.js';

const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
const page = new URL('https://allinone.uban360.com/ai-shop-cross-country/#/platform');
const source = { page, tabId: 2, documentId: 'original-document' };
const config = { deviceId: 'paired-device', base: page.origin + '/api/worker', token: 'worker-token' };
const payload = { platformId: 'temu', id: 'selected-temu-account', password: 'do-not-store' };

function fixture(resume) {
  const tabs = new Map();
  const storage = {};
  const focused = [];
  let onMessage;
  let onRemoved;
  let allowed = false;
  let nextTab = 10;
  const api = {
    storage: {
      session: {
        async get(key) { return { [key]: structuredClone(storage[key]) }; },
        async set(values) { Object.assign(storage, structuredClone(values)); },
      },
    },
    runtime: {
      id: new URL(origin).hostname,
      getURL(path) { return origin + path; },
      onMessage: { addListener(listener) { onMessage = listener; } },
    },
    permissions: {
      async contains(access) {
        assert.deepEqual(access, {
          origins: [
            'https://agentseller.temu.com/*',
            'https://agentseller-eu.temu.com/*',
            'https://agentseller-us.temu.com/*',
            'https://seller.kuajingmaihuo.com/*',
          ],
          permissions: ['webNavigation'],
        });
        return allowed;
      },
    },
    tabs: {
      async create(fields) {
        assert.equal(fields.openerTabId, source.tabId);
        assert.equal(fields.active, true);
        assert.equal(fields.windowId, 3);
        const tab = { ...fields, id: nextTab++, windowId: 3 };
        tabs.set(tab.id, tab);
        return tab;
      },
      async get(id) {
        if (id === source.tabId) return { id, windowId: 3, url: source.page.href };
        if (!tabs.has(id)) throw new Error('no tab');
        return tabs.get(id);
      },
      async update(id, fields) {
        assert.deepEqual(fields, { active: true });
        focused.push(id);
      },
      async remove(id) { tabs.delete(id); onRemoved?.(id); },
      onRemoved: { addListener(listener) { onRemoved = listener; } },
    },
    windows: { async update(_id, fields) { assert.deepEqual(fields, { focused: true }); } },
  };
  const flow = installTemuLoginPermissionFlow(api, resume);
  const guide = () => [...tabs.values()].at(-1);
  const send = (action, { tab = guide(), ...sender } = {}) => new Promise(resolve => {
    const nonce = new URL(tab.url).hash.slice(1);
    if (!onMessage({ type: 'pl.crossBorder.temu-login-permission', action, nonce },
      { id: api.runtime.id, url: tab.url, tab, frameId: 0, documentLifecycle: 'active', ...sender }, resolve)) resolve(false);
  });
  return { api, flow, focused, guide, send, storage, grant: () => { allowed = true; } };
}

test('Temu permission guide stores only the selected account and original workbench binding, and resumes once', async () => {
  const calls = [];
  const { flow, send, grant, guide, storage } = fixture(async (...args) => { calls.push(args); });
  assert.deepEqual(TEMU_LOGIN_ACCESS.permissions, ['webNavigation']);
  assert.equal(await flow.open({ payload, sender: source, config }), true);
  assert.equal(await flow.pendingFor(source, config), true);
  assert.equal(await flow.pendingFor({ ...source, documentId: 'different-document' }, config), false);
  assert.equal(await flow.pendingFor(source, { ...config, deviceId: 'different-device' }), false);
  assert.equal(await flow.pendingFor(source, { ...config, base: 'https://other.example/api/worker' }), false);
  assert.doesNotMatch(JSON.stringify(storage), /do-not-store|worker-token|#\/platform/u);
  assert.deepEqual(await send('status'), { ok: true });
  assert.deepEqual(await send('complete'), { ok: false, code: 'platform-account-seller-permission' });
  assert.deepEqual(calls, []);
  grant();
  assert.deepEqual(await send('complete', { frameId: 1 }), false);
  assert.deepEqual(await send('complete', { url: origin + 'another-page.html' }), false);
  assert.deepEqual(await send('complete', { tab: { ...guide(), id: 88 } }), { ok: false, code: 'expired' });
  assert.deepEqual(await send('complete'), { ok: true });
  assert.deepEqual(calls, [
    [{ platformId: 'temu', id: payload.id }, { ...source, page: new URL(page.origin + page.pathname) },
      { deviceId: config.deviceId, base: config.base, workbenchUrl: '' }],
  ]);
  assert.equal(await flow.pendingFor(source, config), false);
  assert.deepEqual(await send('complete'), { ok: false, code: 'expired' });
  assert.equal(calls.length, 1);
});

test('repeated login focuses the pending guide; a different account supersedes it and closing clears pending', async () => {
  const { api, flow, focused, guide, send } = fixture(async () => assert.fail('must not resume'));
  await Promise.all([flow.open({ payload, sender: source, config }), flow.open({ payload, sender: source, config })]);
  const first = guide();
  assert.deepEqual(focused, [first.id]);
  assert.equal(await flow.focusFor(source, config), true);
  assert.deepEqual(focused, [first.id, first.id]);
  await flow.open({ payload: { ...payload, id: 'new-selection' }, sender: source, config });
  await assert.rejects(api.tabs.get(first.id), /no tab/u);
  assert.deepEqual(await send('status', { tab: first }), { ok: false, code: 'expired' });
  await api.tabs.remove(guide().id);
  assert.equal(await flow.pendingFor(source, config), false);
});

test('returning to a changed workbench fails closed even after granting the Chrome permissions', async () => {
  const { flow, send, grant } = fixture(async () => {
    throw Object.assign(new Error('must not expose raw session information'), { code: 'platform-account-identity' });
  });
  await flow.open({ payload, sender: source, config });
  grant();
  assert.deepEqual(await send('complete'), { ok: false, code: 'platform-account-identity' });
  assert.deepEqual(await send('complete'), { ok: false, code: 'expired' });
  assert.equal(await flow.pendingFor(source, config), false);
});

test('expired and canceled requests cannot resume later', async () => {
  const { flow, send, grant, storage } = fixture(async () => assert.fail('must not resume'));
  await flow.open({ payload, sender: source, config });
  const [request] = Object.values(storage)[0];
  request.expiresAt = Date.now() - 1;
  grant();
  assert.equal(await flow.pendingFor(source, config), false);
  assert.deepEqual(await send('complete'), { ok: false, code: 'expired' });
  await flow.open({ payload, sender: source, config });
  assert.deepEqual(await send('cancel'), { ok: true });
  assert.deepEqual(await send('complete'), { ok: false, code: 'expired' });
});
