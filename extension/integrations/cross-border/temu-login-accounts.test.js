import test from 'node:test';
import assert from 'node:assert/strict';
import { createTemuLoginAccounts } from './temu-login-accounts.js';
import { TEMU_LOGIN_AGREEMENT_REVISION } from './temu-login-popup.js';
import { platformAccountRequest } from './platform-account-bridge.js';

function memory(initial = {}) {
  const values = structuredClone(initial);
  return {
    values,
    async get(keys) {
      return Object.fromEntries([keys].flat().map(key => [key, structuredClone(values[key])]));
    },
    async set(update) { Object.assign(values, structuredClone(update)); },
    async remove(key) { delete values[key]; },
  };
}

const config = { deviceId: 'paired-device' };
const platformId = 'temu';
const credential = { platformId, label: '英国站运营', countryCode: '+86', identifier: '10000001234', password: 'example-only-password' };
const apiFor = () => ({
  storage: { local: memory(), session: memory() },
  permissions: { async contains() { return true; } },
});

test('card account edits preserve a blank password and only persist masked metadata', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api);
  const save = payload => manager.managePlatformAccounts('save', payload, config);
  const initial = await save(credential);
  const [account] = initial.accounts;
  assert.equal(account.identifierMasked, '•••• 1234');
  assert.equal(account.hasPassword, true);
  const edited = await save({ id: account.id, platformId, label: '英国站二号', countryCode: '+86' });
  assert.equal(edited.accounts[0].hasPassword, true);
  for (const value of [credential.password, credential.identifier]) {
    assert.equal(JSON.stringify(edited).includes(value), false);
    assert.equal(JSON.stringify(api.storage.local.values).includes(value), false);
  }
  const restarted = createTemuLoginAccounts({ ...api, storage: { ...api.storage, session: memory() } });
  const persisted = await restarted.managePlatformAccounts('list', {}, config);
  assert.equal(persisted.accounts[0].label, '英国站二号');
  assert.equal(persisted.accounts[0].hasPassword, false);
  assert.equal(persisted.accounts[0].identifierMasked, '•••• 1234');
  assert.deepEqual((await restarted.managePlatformAccounts('list', {}, { deviceId: 'other-device' })).accounts, []);
});

test('login waits at the official prompt, verifies the seller, and clears an edited identity', async () => {
  const api = apiFor();
  let seller;
  let settle;
  let whenPrompt;
  const approved = new Promise(resolve => { settle = resolve; });
  const prompting = new Promise(resolve => { whenPrompt = resolve; });
  const tab = { id: 123, windowId: 1 };
  const manager = createTemuLoginAccounts(api, {
    session: async () => {
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async (_, { reportProgress }) => {
      await reportProgress({ step: '请在 Temu 官方窗口阅读并确认登录协议', tabId: 456 });
      whenPrompt();
      await approved;
      seller = { tab, name: 'Sample Shop' };
      return tab;
    },
    readSite: async () => '英国站',
    signOut: async () => { seller = undefined; },
  });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  assert.equal((await call('refresh')).current.status, 'signed-out');
  const [{ id }] = (await call('save', credential)).accounts;
  await call('login', { platformId, id });
  await prompting;
  const pending = await call('list');
  assert.equal(pending.current.status, 'requires-action');
  assert.equal(JSON.stringify(pending).includes('456'), false);
  settle();
  while (manager.isSwitching()) await new Promise(setImmediate);
  const complete = await call('list');
  assert.equal(complete.current.accountId, id);
  assert.equal(complete.current.shopName, 'Sample Shop');
  assert.equal(complete.current.site, '英国站');
  const edited = await call('save', { ...credential, id, identifier: '10000004567' });
  assert.equal(edited.current.accountId, '');
  const signedOut = await call('logout', { platformId });
  assert.equal(signedOut.current.status, 'signed-out');
});

test('custom platform and account metadata remain usable without seller permissions', async () => {
  const api = apiFor();
  api.permissions.contains = async () => false;
  const manager = createTemuLoginAccounts(api);
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const initial = await call('refresh');
  assert.equal(initial.current.status, 'unknown');
  assert.deepEqual(initial.platforms.map(row => row.id), ['temu']);
  const [, platform] = (await call('save-platform', { name: 'Example platform' })).platforms;
  assert.equal(platform.canLogin, false);
  const [account] = (await call('save', { platformId: platform.id, label: 'Account label' })).accounts;
  await assert.rejects(call('login', { platformId: platform.id, id: account.id }), { code: 'platform-account-unsupported' });
  const deleted = await call('delete-platform', { id: platform.id });
  assert.deepEqual(deleted.accounts, []);
  assert.deepEqual(deleted.platforms.map(row => row.id), ['temu']);
});

test('auto-login authorization is account scoped, versioned, and shared by card and Bot recovery', async () => {
  const api = apiFor();
  let seller;
  const loginRequests = [];
  const tab = { id: 123, windowId: 1 };
  const manager = createTemuLoginAccounts(api, {
    session: async () => {
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async (value, { agreementRevision }) => {
      loginRequests.push({ phone: value.phone, agreementRevision });
      seller = { tab, name: 'Sample Shop' };
      return tab;
    },
    signOut: async () => { seller = undefined; },
    readSite: async (_api, _seller, _signal, options) => {
      assert.deepEqual(options, { includeRegion: true });
      return '全球';
    },
  });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const [{ id }] = (await call('save', credential)).accounts;
  const optIn = { id, platformId, enabled: true, agreementRevision: TEMU_LOGIN_AGREEMENT_REVISION };
  const other = (await call('save', { ...credential, identifier: '10000005678' })).accounts[1];
  assert.throws(() => platformAccountRequest({ action: 'set-auto-login', ...optIn, enabled: 'false' }),
    { code: 'platform-account-invalid' });
  assert.equal(platformAccountRequest({ action: 'set-auto-login', ...optIn, password: 'ignored' }).payload.password, undefined);
  await assert.rejects(call('set-auto-login', { ...optIn, agreementRevision: 'old-version' }),
    { code: 'platform-account-agreement' });
  const enabled = await call('set-auto-login', optIn);
  assert.equal(enabled.temuLoginAgreementRevision, TEMU_LOGIN_AGREEMENT_REVISION);
  assert.equal(enabled.accounts[0].autoLoginEnabled, true);
  assert.equal(enabled.accounts[1].autoLoginEnabled, false);
  assert.equal(JSON.stringify(api.storage.local.values).includes(credential.password), false);
  await call('login', { id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal((await call('list')).current.site, '全球');
  seller = undefined;
  await manager.recoverForBot(config);
  assert.equal(loginRequests.length, 2);
  assert.ok(loginRequests.every(req => req.phone === credential.identifier &&
    req.agreementRevision === TEMU_LOGIN_AGREEMENT_REVISION));
  const disabled = await call('set-auto-login', { ...optIn, enabled: false });
  assert.equal(disabled.accounts[0].autoLoginEnabled, false);
  await call('login', { id: other.id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal(loginRequests.at(-1).agreementRevision, undefined);
  await call('set-auto-login', optIn);
  const reidentified = await call('save', { ...credential, id, identifier: '10000009876' });
  assert.equal(reidentified.accounts[0].autoLoginEnabled, false);
});
