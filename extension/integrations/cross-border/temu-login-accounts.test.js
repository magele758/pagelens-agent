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

test('creates a Temu account with the accepted agreement without opening a login window', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api, {
    recover: async () => assert.fail('Saving must not start login'),
    session: async () => assert.fail('Saving must not open a seller session'),
  });
  const revision = TEMU_LOGIN_AGREEMENT_REVISION;
  const save = input => {
    const { action, payload } = platformAccountRequest({ action: 'save', ...input });
    return manager.managePlatformAccounts(action, payload, config);
  };
  const result = await save({ ...credential, agreementRevision: revision });
  const [first] = result.accounts;
  assert.equal(result.supportsAutoLoginOnCreate, true);
  assert.equal(result.temuLoginAgreementRevision, revision);
  assert.equal(first.autoLoginEnabled, true);
  assert.equal(first.hasPassword, true);
  assert.equal(result.running, false);
  assert.equal(result.current.status, 'unknown');
  const [session] = Object.values(api.storage.session.values);
  assert.equal(session.selectedId, first.id);
  assert.equal(session.accounts[0].agreementRevision, revision);
  assert.equal(session.accounts[0].credential.password, credential.password);
  const secondSave = await save({ ...credential, identifier: '10000005678', agreementRevision: revision });
  assert.equal(secondSave.accounts[1].autoLoginEnabled, true);
  assert.equal(Object.values(api.storage.session.values)[0].selectedId, first.id);
  const backup = JSON.stringify(api.storage.local.values);
  assert.equal(backup.includes(credential.password), false);
  assert.equal(backup.includes(credential.identifier), false);
  assert.equal(JSON.stringify(result).includes(credential.password), false);
});

test('rejects stale or inapplicable save consent before changing credentials or authorization', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api);
  const call = (action, payload) => manager.managePlatformAccounts(action, payload, config);
  await assert.rejects(call('save', { ...credential, agreementRevision: 'previous-revision' }),
    { code: 'platform-account-agreement' });
  assert.deepEqual(api.storage.session.values, {});
  assert.deepEqual(api.storage.local.values, {});
  const [legacy] = (await call('save', credential)).accounts;
  assert.equal(legacy.autoLoginEnabled, false);
  const [, platform] = (await call('save-platform', { name: 'Example platform' })).platforms;
  const snapshot = structuredClone([api.storage.session.values, api.storage.local.values]);
  const agreementRevision = TEMU_LOGIN_AGREEMENT_REVISION;
  await assert.rejects(call('save', { ...credential, id: legacy.id, agreementRevision }),
    { code: 'platform-account-invalid' });
  await assert.rejects(call('save', { platformId: platform.id, label: 'Example account', agreementRevision }),
    { code: 'platform-account-invalid' });
  assert.deepEqual([api.storage.session.values, api.storage.local.values], snapshot);
});

test('rolls back credentials and consent together if the account metadata cannot be saved', async () => {
  const api = apiFor();
  api.storage.local.set = async () => { throw Error('fixture storage failure'); };
  const manager = createTemuLoginAccounts(api);
  await assert.rejects(manager.managePlatformAccounts('save', {
    ...credential, agreementRevision: TEMU_LOGIN_AGREEMENT_REVISION,
  }, config), /fixture storage failure/);
  assert.deepEqual(api.storage.session.values, {});
  assert.deepEqual(api.storage.local.values, {});
});

test('card account edits rename only, including accounts restored without credentials', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api);
  const save = payload => manager.managePlatformAccounts('save', payload, config);
  const initial = await save(credential);
  const [account] = initial.accounts;
  assert.equal(account.identifierMasked, '•••• 1234');
  assert.equal(account.hasPassword, true);
  const before = structuredClone([api.storage.session.values, api.storage.local.values]);
  const rename = { id: account.id, platformId, label: '英国站二号' };
  for (const field of [{ countryCode: '+86' }, { identifier: '10000004567' }, { password: '' },
    { password: 'different-fixture-password' }]) {
    await assert.rejects(save({ ...rename, ...field }), { code: 'platform-account-invalid' });
  }
  assert.deepEqual([api.storage.session.values, api.storage.local.values], before);
  const edited = await save(rename);
  assert.equal(edited.accounts[0].hasPassword, true);
  assert.equal(Object.values(api.storage.session.values)[0].accounts[0].credential.password, credential.password);
  for (const value of [credential.password, credential.identifier]) {
    assert.equal(JSON.stringify(edited).includes(value), false);
    assert.equal(JSON.stringify(api.storage.local.values).includes(value), false);
  }
  const restarted = createTemuLoginAccounts({ ...api, storage: { ...api.storage, session: memory() } });
  const persisted = await restarted.managePlatformAccounts('list', {}, config);
  assert.equal(persisted.accounts[0].label, '英国站二号');
  assert.equal(persisted.accounts[0].hasPassword, false);
  assert.equal(persisted.accounts[0].identifierMasked, '•••• 1234');
  const renamed = await restarted.managePlatformAccounts('save', { ...rename, label: '重启后改名' }, config);
  assert.equal(renamed.accounts[0].label, '重启后改名');
  assert.equal(renamed.accounts[0].hasPassword, false);
  assert.equal(renamed.accounts[0].identifierMasked, '•••• 1234');
  await assert.rejects(restarted.managePlatformAccounts('set-auto-login', {
    id: account.id, platformId, enabled: true, agreementRevision: TEMU_LOGIN_AGREEMENT_REVISION,
  }, config), { code: 'platform-account-credentials' });
  assert.deepEqual((await restarted.managePlatformAccounts('list', {}, { deviceId: 'other-device' })).accounts, []);
});

test('login waits at the official prompt and rejects edits to the verified seller identity', async () => {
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
  assert.equal(pending.current.canOpenLoginWindow, true);
  assert.equal(JSON.stringify(pending).includes('456'), false);
  settle();
  while (manager.isSwitching()) await new Promise(setImmediate);
  const complete = await call('list');
  assert.equal(complete.current.accountId, id);
  assert.equal(complete.current.shopName, 'Sample Shop');
  assert.equal(complete.current.site, '英国站');
  assert.equal(complete.current.canOpenLoginWindow, false);
  await assert.rejects(call('save', { ...credential, id, identifier: '10000004567' }),
    { code: 'platform-account-invalid' });
  const renamed = await call('save', { id, platformId, label: '重新命名' });
  assert.equal(renamed.current.accountId, id);
  assert.equal(renamed.current.shopName, 'Sample Shop');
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

test('a first Temu login reports the exact missing Chrome permission without opening a seller tab', async () => {
  const api = apiFor();
  const requested = [];
  api.permissions.contains = async access => { requested.push(access); return false; };
  const manager = createTemuLoginAccounts(api, { session: async () => assert.fail('must not open a seller tab') });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const [{ id }] = (await call('save', credential)).accounts;
  const view = await call('refresh');
  assert.equal(view.current.status, 'unknown');
  assert.match(view.current.message, /在登录时允许/u);
  assert.equal(view.current.canOpenLoginWindow, false);
  await assert.rejects(call('login', { id, platformId }), { code: 'platform-account-seller-permission' });
  assert.deepEqual(requested, [
    { origins: ['https://agentseller.temu.com/*'] },
    { origins: ['https://agentseller.temu.com/*', 'https://seller.kuajingmaihuo.com/*'], permissions: ['webNavigation'] },
  ]);
});

test('the workbench receives a safe description of official Temu login failure', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api, {
    session: async () => { throw Object.assign(new Error('signed out'), { code: 'login-required' }); },
    recover: async () => { throw Object.assign(new Error(credential.password), { code: 'temu-login-rejected' }); },
  });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const [{ id }] = (await call('save', credential)).accounts;
  await call('login', { id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  const result = await call('list');
  assert.equal(result.current.status, 'unknown');
  assert.match(result.current.message, /Temu 未接受登录/u);
  assert.equal(result.current.canOpenLoginWindow, false);
  assert.equal(JSON.stringify(result).includes(credential.password), false);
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
  await assert.rejects(call('save', { ...credential, id, identifier: '10000009876' }),
    { code: 'platform-account-invalid' });
  const renamed = await call('save', { id, platformId, label: '保留已有授权' });
  assert.equal(renamed.accounts[0].autoLoginEnabled, true);
  assert.equal(renamed.accounts[0].identifierMasked, '•••• 1234');
});
