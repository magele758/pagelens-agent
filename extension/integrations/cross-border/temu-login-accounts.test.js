import test from 'node:test';
import assert from 'node:assert/strict';
import { createTemuLoginAccounts as createManager } from './temu-login-accounts.js';
import { createTemuCredentialVault } from './temu-credential-vault.js';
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

const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const accountStateKey = 'pl.temuLogin.accounts';
const createTemuLoginAccounts = (api, options) => createManager(api, {
  vault: createTemuCredentialVault({ keyProvider: async () => key }), ...options,
});

test('saving credentials immediately selects the first Temu account without opening a login window', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api, {
    recover: async () => assert.fail('Saving must not start login'),
    session: async () => assert.fail('Saving must not open a seller session'),
  });
  const save = input => {
    const { action, payload } = platformAccountRequest({ action: 'save', ...input });
    return manager.managePlatformAccounts(action, payload, config);
  };
  const result = await save(credential);
  const [first] = result.accounts;
  assert.equal(first.hasPassword, true);
  assert.equal(result.running, false);
  assert.equal(result.current.status, 'unknown');
  const [session] = Object.values(api.storage.session.values);
  assert.equal(session.selectedId, first.id);
  assert.equal(session.accounts[0].credential.password, credential.password);
  const secondSave = await save({ ...credential, identifier: '10000005678' });
  assert.equal(secondSave.accounts[1].hasPassword, true);
  assert.equal(Object.values(api.storage.session.values)[0].selectedId, first.id);
  assert.doesNotMatch(JSON.stringify([result, api.storage.local.values]), /example-only-password|10000001234/u);
  for (const action of ['set-auto-login', 'restore-auto-login'])
    assert.throws(() => platformAccountRequest({ action, id: first.id, platformId }), { code: 'platform-account-invalid' });
});

test('uses the exact stored phone for repeated add and never changes credentials from rename', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api);
  const call = (action, payload) => manager.managePlatformAccounts(action, payload, config);
  const [first] = (await call('save', credential)).accounts;
  const [updated] = (await call('save', { ...credential, label: '换过登录密码', password: 'new-example-password' })).accounts;
  assert.equal(updated.id, first.id);
  assert.equal(updated.label, '换过登录密码');
  const [, platform] = (await call('save-platform', { name: 'Example platform' })).platforms;
  const snapshot = structuredClone([api.storage.session.values, api.storage.local.values]);
  await assert.rejects(call('save', { ...credential, id: first.id }), { code: 'platform-account-invalid' });
  await assert.rejects(call('save', { ...credential, platformId: platform.id }), { code: 'platform-account-invalid' });
  assert.deepEqual([api.storage.session.values, api.storage.local.values], snapshot);
});

test('rolls back credentials if the durable account data cannot be saved', async () => {
  const api = apiFor();
  api.storage.local.set = async () => { throw Error('fixture storage failure'); };
  const manager = createTemuLoginAccounts(api);
  await assert.rejects(manager.managePlatformAccounts('save', credential, config), /fixture storage failure/);
  assert.deepEqual(api.storage.session.values, {});
  assert.deepEqual(api.storage.local.values, {});
});

test('durable credentials work after restarting while rename leaves them intact', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api);
  const save = payload => manager.managePlatformAccounts('save', payload, config);
  const [account] = (await save(credential)).accounts;
  assert.equal(account.identifierMasked, '•••• 1234');
  const before = structuredClone([api.storage.session.values, api.storage.local.values]);
  const rename = { id: account.id, platformId, label: '英国站二号' };
  for (const field of [{ countryCode: '+86' }, { identifier: '10000004567' }, { password: '' },
    { password: 'different-fixture-password' }]) {
    await assert.rejects(save({ ...rename, ...field }), { code: 'platform-account-invalid' });
  }
  assert.deepEqual([api.storage.session.values, api.storage.local.values], before);
  assert.equal((await save(rename)).accounts[0].hasPassword, true);
  const restarted = createTemuLoginAccounts({ ...api, storage: { ...api.storage, session: memory() } });
  const persisted = await restarted.managePlatformAccounts('list', {}, config);
  assert.equal(persisted.accounts[0].label, '英国站二号');
  assert.equal(persisted.accounts[0].hasPassword, true);
  assert.equal(persisted.accounts[0].identifierMasked, '•••• 1234');
  assert.doesNotMatch(JSON.stringify([persisted, api.storage.local.values]), /example-only-password|10000001234/u);
  assert.deepEqual((await restarted.managePlatformAccounts('list', {}, { deviceId: 'other-device' })).accounts, []);
  await restarted.managePlatformAccounts('delete', { platformId, id: account.id }, config);
  assert.doesNotMatch(JSON.stringify(api.storage.local.values), /sealedCredential/u);
});

test('preserves passwords that are still available in the old extension session', async () => {
  const api = apiFor();
  const entry = { id: 'legacy-id', kind: 'local', platformId, label: 'Old account', agreementRevision: 'older-unknown',
    credential: { countryCode: credential.countryCode, phone: credential.identifier, password: credential.password } };
  await api.storage.session.set({ [accountStateKey]: { owner: config.deviceId, accounts: [entry], selectedId: '' } });
  const manager = createTemuLoginAccounts(api);
  assert.equal((await manager.managePlatformAccounts('list', {}, config)).accounts[0].hasPassword, true);
  assert.equal(api.storage.session.values[accountStateKey].selectedId, entry.id);
  assert.doesNotMatch(JSON.stringify(api.storage.local.values), /example-only-password|10000001234/u);
  const restarted = createTemuLoginAccounts({ ...api, storage: { ...api.storage, session: memory() } });
  assert.equal((await restarted.managePlatformAccounts('list', {}, config)).accounts[0].hasPassword, true);
});

test('uses a saved Hong Kong password independently of a legacy approval preference', async () => {
  const api = apiFor();
  const saved = { countryCode: '+852', phone: '87654321', password: 'example-only-password' };
  const previous = { id: 'legacy-hk', kind: 'local', platformId, label: 'Sample EU Account',
    agreementRevision: 'temu-seller-authorization-v1', credential: saved };
  await api.storage.session.set({
    [accountStateKey]: { owner: config.deviceId, accounts: [previous], selectedId: previous.id },
  });
  const tab = { id: 123, windowId: 1 };
  const manager = createTemuLoginAccounts(api, {
    session: async () => ({ tab, name: 'Sample EU Shop' }),
    recover: async (value, { approvedOfficialLogin }) => {
      assert.deepEqual(value, saved);
      assert.equal(approvedOfficialLogin, false);
      return tab;
    },
  });
  assert.equal(await manager.recoverForBot(config, { savedAccountOnly: true }), tab);
});

test('old masked records can open official manual login without a restore flow or ambiguous account reassignment', async () => {
  const api = apiFor();
  const entry = { id: 'expired-id', kind: 'local', platformId, label: credential.label, identifierMasked: '•••• 1234', countryCode: '+86' };
  await api.storage.local.set({ [accountStateKey + ':' + config.deviceId]: { owner: config.deviceId, accounts: [entry] } });
  const tab = { id: 123, windowId: 1 };
  let loggedIn = false;
  const manager = createTemuLoginAccounts(api, {
    recover: async value => { assert.equal(value, null); loggedIn = true; return tab; },
    session: async () => {
      if (loggedIn) return { tab, name: 'Sample Shop' };
      throw Object.assign(Error(), { code: 'login-required' });
    },
  });
  const call = (action, payload) => manager.managePlatformAccounts(action, payload, config);
  assert.equal((await call('list', {})).accounts[0].hasPassword, false);
  assert.equal(await manager.recoverForBot(config, { savedAccountOnly: true }), null);
  await call('login', { platformId, id: entry.id });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal((await call('list', {})).current.shopName, 'Sample Shop');
  assert.equal((await call('list', {})).current.accountId, '');
  const [old, saved] = (await call('save', credential)).accounts;
  assert.equal(old.hasPassword, false);
  assert.equal(saved.hasPassword, true);
  assert.notEqual(saved.id, old.id);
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
  assert.doesNotMatch(JSON.stringify(pending), /"(?:tabId|windowId|loginTabId)"\s*:/u);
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

test('saved credentials power account selection and Bot task login without an authorization flag', async () => {
  const api = apiFor();
  let seller;
  const loginRequests = [];
  const tab = { id: 123, windowId: 1 };
  const manager = createTemuLoginAccounts(api, {
    session: async () => {
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async value => {
      loginRequests.push(value.phone);
      seller = { tab, name: 'Sample Shop' };
      return tab;
    },
    signOut: async () => { seller = undefined; },
    readSite: async () => '全球',
  });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const [{ id }] = (await call('save', credential)).accounts;
  const other = (await call('save', { ...credential, identifier: '10000005678' })).accounts[1];
  await call('login', { id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal((await call('list')).current.site, '全球');
  seller = undefined;
  await manager.recoverForBot(config, { savedAccountOnly: true });
  assert.deepEqual(loginRequests, [credential.identifier, credential.identifier]);
  await call('login', { id: other.id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal(loginRequests.at(-1), '10000005678');
  await call('logout', { platformId });
  assert.equal(await manager.recoverForBot(config, { savedAccountOnly: true }), null);
});

test('persists only shops returned after a saved-credential login and checks the active shop on refresh', async () => {
  const api = apiFor();
  const tab = { id: 123, windowId: 1 };
  const first = { shopId: '1001', shopName: 'Sample Shop' };
  const second = { shopId: '1002', shopName: 'Sample Shop EU' };
  let seller;
  let reads = 0;
  let officialLogin = true;
  const options = {
    session: async () => {
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async (_value, { onCredentialLogin }) => {
      if (officialLogin) {
        onCredentialLogin();
        seller = { tab, name: first.shopName, membership: { shopId: first.shopId, shops: [first, second] } };
      } else {
        seller = { tab, name: second.shopName, membership: { shopId: second.shopId, shops: [second] } };
      }
      return tab;
    },
    signOut: async () => { seller = undefined; },
    readSite: async () => '欧区',
    readAccountShops: async (_api, seller) => {
      reads++;
      return seller.membership;
    },
  };
  const manager = createTemuLoginAccounts(api, options);
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const login = async id => {
    await call('login', { id, platformId });
    while (manager.isSwitching()) await new Promise(setImmediate);
    return call('list');
  };
  const [account] = (await call('save', credential)).accounts;
  const [, other] = (await call('save', { ...credential, identifier: '10000004567' })).accounts;
  const duringLogin = await login(account.id);
  const shops = [{ ...first, site: '欧区' }, second];
  assert.deepEqual(duringLogin.accounts.map(entry => entry.shops), [shops, []]);
  assert.equal(duringLogin.current.shopId, first.shopId);
  assert.equal(reads, 1);
  const restarted = createTemuLoginAccounts({ ...api, storage: { ...api.storage, session: memory() } }, options);
  assert.deepEqual((await restarted.managePlatformAccounts('list', {}, config)).accounts[0].shops, shops);
  assert.equal(reads, 1);
  assert.deepEqual((await restarted.managePlatformAccounts('list', {}, { deviceId: 'different-pairing' })).accounts, []);

  seller = { tab, name: second.shopName, membership: { shopId: second.shopId, shops: [first, second] } };
  const switchedShop = await call('refresh');
  assert.equal(switchedShop.current.accountId, account.id);
  assert.equal(switchedShop.current.shopId, second.shopId);
  assert.equal(reads, 2);
  seller = { tab, name: second.shopName, membership: { shopId: second.shopId, shops: [second] } };
  assert.equal((await call('refresh')).current.accountId, '');
  officialLogin = false;
  const manual = await login(other.id);
  assert.deepEqual(manual.accounts.map(entry => entry.shops), [shops, []]);
  assert.equal(reads, 3);
});

test('credential ciphertext can only be opened for the original account in the same profile', async () => {
  const vault = createTemuCredentialVault({ keyProvider: async () => key });
  const sealed = await vault.seal(config.deviceId, 'one', credential);
  assert.deepEqual(await vault.open(config.deviceId, 'one', sealed), credential);
  assert.equal(await vault.open(config.deviceId, 'two', sealed), undefined);
  assert.equal(await vault.open('other-device', 'one', sealed), undefined);
});
