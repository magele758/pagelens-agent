import test from 'node:test';
import assert from 'node:assert/strict';
import { createTemuCredentialVault } from './temu-credential-vault.js';
import { createTemuLoginAccounts as createManager } from './temu-login-accounts.js';
import { TEMU_LOGIN_AGREEMENT_REVISION } from './temu-login-popup.js';
import { platformAccountRequest } from './platform-account-bridge.js';

// Node has no IndexedDB. Keep real AES-GCM, and reuse its key across simulated browser restarts.
const key = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const createTemuLoginAccounts = (api, opts) => createManager(api, {
  vault: createTemuCredentialVault({ keyProvider: () => key }), ...opts,
});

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
  assert.equal(first.autoLoginEnabled, undefined);
  assert.equal(first.hasPassword, true);
  assert.equal(result.running, false);
  assert.equal(result.current.status, 'unknown');
  const [session] = Object.values(api.storage.session.values);
  assert.equal(session.selectedId, first.id);
  assert.equal(session.accounts[0].credential.password, credential.password);
  const secondSave = await save({ ...credential, identifier: '10000005678', agreementRevision: revision });
  assert.equal(secondSave.accounts[1].hasPassword, true);
  assert.equal(Object.values(api.storage.session.values)[0].selectedId, first.id);
  const backup = JSON.stringify(api.storage.local.values);
  assert.equal(backup.includes(credential.password), false);
  assert.equal(backup.includes(credential.identifier), false);
  assert.equal(JSON.stringify(result).includes(credential.password), false);
});

test('obsolete consent options do not expose an auto-login switch or permit credential edits', async () => {
  const api = apiFor();
  const manager = createTemuLoginAccounts(api);
  const call = (action, payload) => manager.managePlatformAccounts(action, payload, config);
  const [saved] = (await call('save', credential)).accounts;
  assert.equal(saved.hasPassword, true);
  assert.throws(() => platformAccountRequest({ action: 'set-auto-login', id: saved.id, platformId, enabled: false }),
    { code: 'platform-account-invalid' });
  const snapshot = structuredClone([api.storage.session.values, api.storage.local.values]);
  await assert.rejects(call('save', { ...credential, id: saved.id }), { code: 'platform-account-invalid' });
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

test('card account edits rename only, including accounts restored after restart', async () => {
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
  assert.equal(persisted.accounts[0].hasPassword, true);
  assert.equal(persisted.accounts[0].identifierMasked, '•••• 1234');
  const renamed = await restarted.managePlatformAccounts('save', { ...rename, label: '重启后改名' }, config);
  assert.equal(renamed.accounts[0].label, '重启后改名');
  assert.equal(renamed.accounts[0].hasPassword, true);
  assert.equal(renamed.accounts[0].identifierMasked, '•••• 1234');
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
    session: async (_, options) => {
      if (seller && options.previousTabId === tab.id) assert.equal(options.previousOwned, true);
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async (_, { reportProgress }) => {
      await reportProgress({ step: '请在 Temu 官方窗口阅读并确认登录协议', tabId: 1234567890 });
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
  assert.equal(JSON.stringify(pending).includes('1234567890'), false);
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
    { origins: ['https://agentseller.temu.com/*', 'https://agentseller-eu.temu.com/*', 'https://agentseller-us.temu.com/*', 'https://seller.kuajingmaihuo.com/*'], permissions: ['webNavigation'] },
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

test('saved credentials support both direct login and Bot recovery without additional setup', async () => {
  const api = apiFor();
  let seller;
  const loginRequests = [];
  const tab = { id: 123, windowId: 1 };
  const manager = createTemuLoginAccounts(api, {
    recoverFromSource: async (source, value, options) => {
      assert.equal(source.id, tab.id);
      assert.equal(value.phone, credential.identifier);
      assert.equal(options.region, 'global');
      assert.equal(options.targetPath, '/');
      return source;
    },
    session: async () => {
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async (value, { approvedOfficialLogin }) => {
      loginRequests.push({ phone: value.phone, approvedOfficialLogin });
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
  const other = (await call('save', { ...credential, identifier: '10000005678' })).accounts[1];
  assert.equal(JSON.stringify(api.storage.local.values).includes(credential.password), false);
  await call('login', { id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal((await call('list')).current.site, '全球');
  seller = undefined;
  await manager.recoverForBot(config);
  assert.equal(loginRequests.length, 2);
  assert.ok(loginRequests.every(req => req.phone === credential.identifier &&
    req.approvedOfficialLogin === true));
  api.tabs = { get: async id => ({ id, url: 'https://agentseller.temu.com/auth/authentication?redirectUrl=abc' }) };
  const regional = { operationRegion: 'global', shopName: 'Sample Shop', sourceTabId: tab.id, savedAccountOnly: true };
  assert.equal((await manager.recoverForBot(config, regional)).id, tab.id);
  await assert.rejects(manager.recoverForBot(config, { ...regional, shopName: 'Different' }), /不匹配/);
  await assert.rejects(manager.recoverForBot(config, { ...regional, operationRegion: 'us' }), /不匹配/);
  await call('login', { id: other.id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal(loginRequests.at(-1).phone, '10000005678');
  await assert.rejects(call('save', { ...credential, id, identifier: '10000009876' }),
    { code: 'platform-account-invalid' });
  const renamed = await call('save', { id, platformId, label: '保留已有授权' });
  assert.equal(renamed.accounts[0].hasPassword, true);
  assert.equal(renamed.accounts[0].identifierMasked, '•••• 1234');
});

for (const partial of [false, true]) test(`local account follows native shops and rejects stale switches (partial IDs: ${partial})`, async () => {
  const api = apiFor();
  const tab = { id: 42, windowId: 7 };
  const names = ['One', 'Two', 'Three'];
  let current = '', clicks = 0, stale = false;
  const steps = [];
  const manager = createTemuLoginAccounts(api, {
    session: async (_, { fresh }) => {
      if (!current) throw Object.assign(Error(), { code: 'login-required' });
      const name = stale && !fresh && !clicks ? 'Older account' : current;
      steps.push('read:' + name);
      return { tab, name, release: async () => steps.push('release:' + name) };
    },
    recover: async (_, options) => {
      options.onCredentialLogin();
      current = names[0];
      return tab;
    },
    readAccountShops: async () => {
      const shopId = String(100 + names.indexOf(current));
      return partial ? { shopId, shops: [{ shopId, shopName: current }] } : null;
    },
    readSite: async () => '英国站',
    readShopMenu: async (_api, seller, _signal, target, expected) => {
      assert.equal(seller.name, current);
      if (target) {
        assert.deepEqual(expected, names);
        clicks++;
        current = target;
      }
      return (names.includes(seller.name) ? names : [seller.name]).map(shopName =>
        ({ shopName, managementType: shopName === 'Two' ? 'semi' : 'full' }));
    },
  });
  const call = (action, fields = {}) => manager.managePlatformAccounts(action, fields, config);
  const [{ id }] = (await call('save', { ...credential, region: 'eu' })).accounts;
  await call('login', { platformId, id });
  while (manager.isSwitching()) await new Promise(setImmediate);
  const first = await call('list');
  assert.deepEqual(first.accounts[0].shops.map(row => row.shopName), names);
  assert.equal(first.accounts[0].shops[2].shopId, undefined);
  assert.equal(first.current.managementType, 'full');
  assert.deepEqual(first.accounts[0].shops.map(row => row.managementType), ['full', 'semi', 'full']);
  assert.equal(await manager.operationRegion(config, 'One'), 'eu');
  const setRegion = (shopName, region, shopId) => {
    const request = platformAccountRequest({ action: 'set-shop-region', id, platformId, shopName, region,
      ...(shopId && { shopId }) });
    return call(request.action, request.payload);
  };
  assert.equal(first.platforms[0].shopOrderRegions, true);
  await assert.rejects(setRegion('Foreign', 'us'), { code: 'platform-account-invalid' });
  await assert.rejects(setRegion('Two', 'us', '991'), { code: 'platform-account-invalid' });
  assert.throws(() => setRegion('Two', 'invalid'), { code: 'platform-account-invalid' });
  const updated = await setRegion('Two', 'us');
  assert.deepEqual(updated.accounts[0].shops.map(row => row.orderRegion), ['eu', 'us', 'eu']);
  assert.equal(await manager.operationRegion(config, 'One'), 'eu');
  assert.equal(clicks, 0);
  const input = { id, platformId, fromShopName: 'One', shopName: 'Two' };
  assert.throws(() => platformAccountRequest({ ...input, action: 'switch-shop', url: 'bad' }));
  stale = partial;
  const switched = await call('switch-shop', platformAccountRequest({ ...input, action: 'switch-shop' }).payload);
  if (partial) assert.ok(steps.includes('release:Older account'));
  assert.deepEqual(steps.slice(-4), ['read:One', 'read:Two', 'release:Two', 'release:One']);
  assert.equal(switched.current.accountId, id);
  assert.equal(switched.current.shopName, 'Two');
  assert.equal(switched.current.managementType, 'semi');
  assert.deepEqual(switched.accounts[0].shops.map(row => row.managementType), ['full', 'semi', 'full']);
  assert.equal(switched.current.orderRegion, 'us');
  assert.equal(await manager.operationRegion(config, 'Two'), 'us');
  const saved = api.storage.local.values['pl.temuLogin.accounts:' + config.deviceId];
  if (partial) assert.deepEqual(saved.accounts[0].shops.map(row => [row.shopId, row.managementType]),
    [['101', 'semi'], ['100', 'full']]);
  assert.deepEqual(saved.accounts[0].orderRegions, [{ shopName: 'Two', region: 'us', ...(partial && { shopId: '101' }) }]);
  const restarted = createTemuLoginAccounts({ ...api, storage: { ...api.storage, session: memory() } });
  assert.equal(await restarted.operationRegion(config, 'Two'), 'us');
  await setRegion('Two', 'inherit', partial ? '101' : undefined);
  assert.equal(await manager.operationRegion(config, 'Two'), 'eu');
  assert.equal((await call('list')).accounts[0].shops[1].customOrderRegion, false);
  if (partial) assert.deepEqual(switched.accounts[0].shops.map(row => row.shopId), ['100', '101', undefined]);
  await assert.rejects(call('switch-shop', input), { code: 'platform-account-shop-switch' });
  assert.equal(clicks, 1);
  current = 'Three';
  assert.equal((await call('observe')).current.accountId, id);
  await manager.validateBotSession(config, { shopName: 'Three' });
  assert.equal(await manager.operationRegion(config, 'Three'), 'eu');
  assert.equal(await manager.operationRegion(config, 'One'), null);
  current = 'Other';
  assert.equal((await call('refresh')).current.accountId, '');
  await assert.rejects(manager.validateBotSession(config, { shopName: 'Other', inventoryTab: tab }));
  assert.equal(await manager.operationRegion(config, 'Other'), null);
});

test('check-shop accepts manual login without saving an account and rejects stale seller headers', async () => {
  const api = apiFor();
  let membership = { shopId: '201', shops: [{ shopId: '201', shopName: 'One' }] };
  let released = 0;
  const manager = createTemuLoginAccounts(api, {
    session: async (_, options) => {
      assert.equal(options.keepLoginTab, false);
      return { name: 'One', release: async () => { released++; } };
    },
    readAccountShops: async () => membership,
    readSite: async () => '英国站',
    recover: async () => assert.fail('Must not start login'),
    signOut: async () => assert.fail('Must not sign out'),
  });
  const check = () => manager.managePlatformAccounts('check-shop', {}, config);
  assert.throws(() => platformAccountRequest({ action: 'check-shop', shopId: '201' }));
  assert.deepEqual(platformAccountRequest({ action: 'check-shop' }).payload, {});
  const view = await check();
  assert.equal(view.current.shopId, '201');
  assert.equal(view.current.accountId, '');
  assert.equal(view.current.status, 'logged-in');
  assert.equal(view.accounts.length, 0);
  membership = { signedOut: true };
  assert.equal((await check()).current.status, 'signed-out');
  membership = null;
  assert.equal((await check()).current.status, 'unknown');
  assert.equal(released, 3);
});

test('check-shop retries an unverified seller tab once without treating an unavailable identity as logout', async () => {
  for (const status of ['logged-in', 'signed-out', 'unknown']) {
    const opens = [], released = [];
    const manager = createTemuLoginAccounts(apiFor(), {
      session: async (_, { fresh, keepLoginTab, waitForSellerRedirect }) => {
        opens.push(fresh);
        assert.equal(keepLoginTab, false);
        assert.equal(waitForSellerRedirect, true);
        if (fresh && status === 'signed-out') throw Object.assign(new Error(), { code: 'hosted-login' });
        return { tab: { id: fresh ? 2 : 1 }, name: 'One', release: async () => { released.push(fresh); } };
      },
      readAccountShops: async (_, seller) => seller.tab.id === 2 && status === 'logged-in'
        ? { shopId: '201', shops: [{ shopName: 'One', shopId: '201' }] } : null,
      readSite: async () => '',
      signOut: async () => assert.fail('must not sign out'),
      recover: async () => assert.fail('must not start login'),
    });
    const view = await manager.managePlatformAccounts('check-shop', {}, config);
    assert.equal(view.current.status, status);
    assert.deepEqual(opens, [false, true]);
    assert.deepEqual(released, status === 'signed-out' ? [false] : [false, true]);
  }
});

test('a matched shop is associated after a verified account login and never by label', async () => {
  const api = apiFor();
  let mall = '201';
  const manager = createTemuLoginAccounts(api, {
    session: async () => {
      if (!mall) throw Object.assign(new Error(), { code: 'login-required' });
      return { name: 'One', tab: { id: 1, windowId: 1 } };
    },
    recover: async (_, options) => {
      options.onCredentialLogin();
      mall = '201';
      return { id: 1, windowId: 1 };
    },
    readAccountShops: async () => ({ shopId: mall, shops: [{ shopId: mall, shopName: 'One' }] }),
    readShopMenu: async () => ['One'],
    readSite: async () => '英国站',
  });
  const call = (op, data = {}) => manager.managePlatformAccounts(op, data, config);
  assert.equal((await call('check-shop')).current.accountId, '');
  const [{ id }] = (await call('save', credential)).accounts;
  mall = '';
  await call('login', { id, platformId });
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal((await call('check-shop')).current.accountId, id);
  mall = '202';
  assert.equal((await call('check-shop')).current.accountId, '');
  mall = '201';
  assert.equal((await call('check-shop')).current.accountId, id);
});

test('the popup help flag is limited to missing login windows and timeouts', async () => {
  for (const code of ['temu-login-timeout', 'temu-login-popup', 'temu-login-rejected']) {
    const manager = createTemuLoginAccounts(apiFor(), {
      session: async () => { throw Object.assign(new Error(), { code: 'login-required' }); },
      recover: async () => { throw Object.assign(new Error(), { code }); },
    });
    const call = (op, data = {}) => manager.managePlatformAccounts(op, data, config);
    const [{ id }] = (await call('save', credential)).accounts;
    await call('login', { id, platformId });
    while (manager.isSwitching()) await new Promise(setImmediate);
    assert.equal(Boolean((await call('list')).current.popupHelp), code !== 'temu-login-rejected');
  }
});

test('saving a matching account after direct Temu login binds shop IDs without submitting another login', async () => {
  const manager = createTemuLoginAccounts(apiFor(), {
    session: async () => ({ name: 'One' }),
    recover: async () => assert.fail('Unexpected login'),
    readShopMenu: async () => [{ shopName: 'One', managementType: 'semi' }, { shopName: 'Two', managementType: 'full' }],
    readAccountShops: async (_, seller, signal, opts) => ({
      sameLogin: opts.matchPhone === '+86' + credential.identifier,
      shopId: '202', shops: [{ shopId: '202', shopName: 'One' }],
    }),
    readSite: async () => '英国站',
  });
  const call = (op, data = {}) => manager.managePlatformAccounts(op, data, config);
  assert.equal((await call('check-shop')).current.accountId, '');
  const result = await call('save', credential);
  assert.equal(result.current.accountId, result.accounts[0].id);
  assert.equal(result.accounts[0].shops[0].shopId, '202');
  assert.equal(result.current.managementType, 'semi');
  assert.deepEqual(result.accounts[0].shops.map(row => row.managementType), ['semi', 'full']);
  assert.equal(JSON.stringify(result).includes(credential.identifier), false);
});

test('first native connection preserves additional accounts for the same owner once', async () => {
  const api = apiFor();
  const device = { ...config, workbenchUrl: 'https://allinone.uban360.com/ai-shop-cross-country/' };
  const scope = { tenantId: 't', userId: 'u', identify: '1', edition: '0-6' };
  let primary, writes = 0;
  const manager = createTemuLoginAccounts(api, { nativeStore: {
    read: async () => primary || null,
    write: async (owner, revision, state) => {
      assert.equal(owner, primary.state.owner);
      assert.equal(revision, primary.revision);
      writes++;
      primary = { state, revision: 'new' };
      return primary.revision;
    },
  } });
  const run = (action, input) => manager.managePlatformAccounts(action, input, device, scope);
  await run('save', credential);
  await run('save', { ...credential, identifier: '10000005678' });
  const [{ owner, accounts }] = Object.values(api.storage.session.values);
  primary = { revision: 'old', state: { owner, accounts: [{ ...accounts[0], id: crypto.randomUUID() }] } };
  const merged = await run('list');
  assert.equal(merged.accounts.length, 2);
  assert.equal(merged.accounts[0].id, primary.state.accounts[0].id);
  assert.equal(merged.accounts[1].id, accounts[1].id);
  assert.ok(merged.accounts.every(row => row.hasPassword));
  assert.equal((await run('list')).accounts.length, 2);
  assert.equal(writes, 1);
  assert.equal(JSON.stringify(api.storage.local.values).includes(credential.password), false);
});

for (const succeeds of [true, false]) test(`account deletion survives pending login and restart (success=${succeeds})`, async () => {
  const api = apiFor();
  let finish, ready, seller;
  const waiting = new Promise(resolve => { ready = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const manager = createTemuLoginAccounts(api, {
    session: async () => {
      if (seller) return seller;
      throw Object.assign(Error(), { code: 'login-required' });
    },
    recover: async (_, { reportProgress }) => {
      ready();
      await gate;
      await reportProgress({ step: '正在核对登录', tabId: 45 });
      if (!succeeds) throw Error('stopped');
      seller = { tab: { id: 45, windowId: 2 }, name: 'Sample' };
      return seller.tab;
    },
    readSite: async () => '英国站',
  });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const [first] = (await call('save', credential)).accounts;
  const other = (await call('save', { ...credential, label: '另一账号', identifier: '13800000000' }))
    .accounts.find(row => row.id !== first.id);
  await call('login', { platformId, id: first.id });
  await waiting;
  await assert.rejects(call('delete', { platformId, id: first.id }), { code: 'platform-account-logging-in' });
  const result = await call('delete', { platformId, id: other.id });
  assert.deepEqual(result.accounts.map(row => row.id), [first.id]);
  assert.equal(manager.isSwitching(), true);
  finish();
  while (manager.isSwitching()) await new Promise(setImmediate);
  assert.equal((await call('list')).current.status, succeeds ? 'logged-in' : 'unknown');
  api.storage.session = memory();
  const restored = await createTemuLoginAccounts(api).managePlatformAccounts('list', {}, config);
  assert.deepEqual(restored.accounts.map(row => row.id), [first.id]);
});

test('explicitly confirming deletion of the pending account stops only its login', async () => {
  const api = apiFor();
  let started;
  const prompt = new Promise(resolve => { started = resolve; });
  const manager = createTemuLoginAccounts(api, {
    session: async () => { throw Object.assign(Error(), { code: 'login-required' }); },
    recover: async (_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    }),
  });
  const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
  const [{ id }] = (await call('save', credential)).accounts;
  await call('login', { platformId, id });
  await prompt;
  const request = platformAccountRequest({ action: 'delete', id, platformId, stopLogin: true });
  const value = await call(request.action, request.payload);
  assert.equal(manager.isSwitching(), false);
  assert.equal(value.accounts.length, 0);
});

test('direct inventory request only admits an exact shop, session and sync mode', () => {
  const request = { action: 'temu-inventory', sessionId: 'chat-123', shopName: 'Sample shop', cacheMode: 'full' };
  assert.deepEqual(platformAccountRequest(request).payload, { ...request, action: 'launch-temu-inventory' });
  for (const changes of [{ deviceId: 'another' }, { shopName: '' }, { cacheMode: 'bad' }, { sessionId: ' ' }])
    assert.throws(() => platformAccountRequest({ ...request, ...changes }), { code: 'platform-account-invalid' });
});

test('interactive login only returns ownership to the lease for assistant-created source tabs', async () => {
  for (const owned of [true, false]) {
    const tab = { id: 123, windowId: 10 };
    const api = { ...apiFor(), tabs: { get: async () => tab } };
    const removed = [];
    const manager = createTemuLoginAccounts(api, {
      session: async (_, options) => {
        if (!options.previousTabId) throw Object.assign(Error(), { code: 'hosted-login', login: { tabId: tab.id, owned } });
        return { name: 'Shop A', tab, release: async () => { if (options.previousOwned) removed.push(tab.id); } };
      },
      recoverFromSource: async source => source,
      readSite: async () => '英国站',
    });
    const call = (action, payload = {}) => manager.managePlatformAccounts(action, payload, config);
    const [{ id }] = (await call('save', credential)).accounts;
    await call('login', { platformId, id });
    while (manager.isSwitching()) await new Promise(setImmediate);
    assert.equal((await call('list')).current.shopName, 'Shop A');
    assert.deepEqual(removed, owned ? [tab.id] : []);
  }
});

test('automatic login warns once at 20s across tabs and preserves specific verification instructions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const api = apiFor();
  const paints = [];
  const updates = new Set();
  api.tabs = {
    onUpdated: { addListener: cb => updates.add(cb), removeListener: cb => updates.delete(cb) },
    get: async id => ({ id }),
  };
  api.scripting = {
    async executeScript({ target, func, args }) {
      if (func?.name === 'paintTaskIndicator') paints.push({ tab: target.tabId, label: args[1], warning: args[3] });
      return [];
    },
  };
  const steps = [];
  const manager = createTemuLoginAccounts(api, {
    recoverFromSource: async (source, value, { api: scoped, reportProgress }) => {
      await scoped.scripting.executeScript({ target: { tabId: source.id } });
      await reportProgress({ step: '登录窗口未打开，请点击页面中的「商家中心」继续登录', tabId: source.id });
      t.mock.timers.tick(18_000);
      await scoped.scripting.executeScript({ target: { tabId: 456 } });
      for (const update of updates) update(source.id, { status: 'complete' });
      t.mock.timers.tick(1_999);
      assert.ok(paints.every(p => !p.warning));
      t.mock.timers.tick(1);
      assert.deepEqual(paints.filter(p => p.warning).map(p => p.tab), [123, 456]);
      assert.match(paints.at(-1).warning.title, /超过 20 秒/);
      assert.match(steps.at(-1).step, /超过 20 秒.*商家中心/);
      await reportProgress({ step: '请在 Temu 官方登录窗口完成验证', tabId: 456 });
      t.mock.timers.tick(6_000);
      assert.match(paints.at(-1).warning.hint, /完成验证/);
      assert.equal(steps.filter(p => p.step.includes('超过 20 秒')).length, 1);
      return source;
    },
    session: async () => ({ name: 'Sample Shop', tab: { id: 123 } }),
    readSite: async () => '全球',
  });
  await manager.managePlatformAccounts('save', credential, config);
  await manager.recoverForBot(config, { sourceTabId: 123, reportProgress: p => steps.push(p) });
  assert.deepEqual(paints.slice(-2).map(p => [p.tab, p.label]), [[123, null], [456, null]]);
  assert.equal(updates.size, 0);
});

test('a manual login, a quick login and an aborted login do not produce delayed alerts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steps = [];
  const controller = new AbortController();
  let count = 0;
  const manager = createTemuLoginAccounts(apiFor(), {
    recover: async value => {
      if (!value) t.mock.timers.tick(21_000);
      else if (++count === 2) {
        controller.abort();
        t.mock.timers.tick(21_000);
        controller.signal.throwIfAborted();
      }
      return { id: 123 };
    },
    session: async () => ({ name: 'Sample Shop', tab: { id: 123 } }),
    readSite: async () => '全球',
  });
  const reportProgress = p => steps.push(p);
  await manager.recoverForBot(config, { reportProgress });
  await manager.managePlatformAccounts('save', credential, config);
  await manager.recoverForBot(config, { reportProgress });
  t.mock.timers.tick(21_000);
  await assert.rejects(manager.recoverForBot(config, { reportProgress, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(steps, []);
});

test('verified account list links unique platform malls without publishing credentials or duplicating entries', async () => {
  const api = apiFor();
  const device = { ...config, workbenchUrl: 'https://allinone.uban360.com/ai-shop-cross-country/' };
  const scope = { tenantId: '22', userId: '101', identify: '1', edition: '0-6' };
  const row = { accountId: '35', identifierId: '44', mallId: '59', label: 'Mugs', linked: true, region: 'eu',
    principal: 'internal-only', pwd: 'never-save-this' };
  let requests = 0;
  const manager = createTemuLoginAccounts(api, { nativeStore: { read: async () => null },
    listPlatform: async (_api, url, signal, expected) => {
      assert.deepEqual(expected, scope);
      requests++;
      return [row, row, { ...row, mallId: '60' }, { ...row, mallId: '60', accountId: '36' }];
    } });
  const list = () => manager.managePlatformAccounts('list', {}, device, scope);
  const [first, concurrent] = await Promise.all([list(), list()]);
  assert.deepEqual(first.accounts, concurrent.accounts);
  assert.equal(first.accounts.length, 1);
  assert.equal(first.accounts[0].shops[0].shopId, '59');
  assert.equal(first.accounts[0].hasPassword, true);
  assert.equal((await list()).accounts[0].id, first.accounts[0].id);
  assert.equal(requests, 1);
  assert.doesNotMatch(JSON.stringify(first), /internal-only|never-save-this/);
  assert.doesNotMatch(JSON.stringify(api.storage), /never-save-this/);
});

test('workbench link checks the identity, excludes masked and disabled credentials and rechecks details at login', async () => {
  const { listTemuPlatformAccounts, readTemuPlatformLogin } = await import('./temu-platform-login.js');
  const { runInNewContext } = await import('node:vm');
  const location = new URL('https://example.com/ai-shop-cross-country');
  const tab = { id: 1, url: location.href };
  const profile = { uid: '101', orgCode: '22' };
  const row = { id: 42, accountId: '35', platform: 'temu', loginType: 1, targetMall: 'EU_MALL',
    mallList: [{ mallId: '59', mallName: 'Mugs' }], autoLogin: true, maskMobile: credential.identifier, pwd: credential.password };
  const context = { document: { cookie: 'identify=1' }, location, crypto, AbortSignal, AbortController, TextEncoder,
    URLSearchParams, fetch: async url => ({ ok: true, json: async () => ({ code: 200, data:
      url.endsWith('getUserInfo') ? profile : url.endsWith('list-with-malls') ? [row,
        { ...row, id: 43, autoLogin: false }, { ...row, id: 44, maskMobile: '****1234' }] : row }) }) };
  const api = { tabs: { query: async () => [tab], get: async () => tab },
    scripting: { executeScript: async ({ func, args }) => [{ frameId: 0, documentId: 'doc',
      result: await runInNewContext('(' + func.toString() + ')', context)(...args) }] } };
  const list = () => listTemuPlatformAccounts(api, location.href, undefined, { userId: '101', tenantId: '22' });
  const rows = await list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].region, 'eu');
  assert.equal(JSON.stringify(rows).includes(credential.password), false);
  const login = () => readTemuPlatformLogin(api, location.href, rows[0]);
  assert.equal((await login()).phone, credential.identifier);
  row.autoLogin = false;
  await assert.rejects(login, { code: 'disabled' });
  profile.uid = '102';
  await assert.rejects(list, { code: 'identity' });
  await assert.rejects(login, { code: 'identity' });
});

test('private and regular automatic login reject reuse of the same seller before entering credentials', async () => {
  const api = apiFor();
  const device = { ...config, workbenchUrl: 'https://allinone.uban360.com/ai-shop-cross-country/' };
  const scope = { tenantId: 't', userId: 'u', identify: '1', edition: '0-6' };
  let released = 0;
  const manager = createTemuLoginAccounts(api, {
    nativeStore: { read: async () => null },
    session: async (_, options) => {
      assert.equal(options.chromeApi, api);
      assert.ok(options.fresh && options.accountOnly);
      return { release: async () => { released++; } };
    },
    readAccountShops: async () => ({ shopId: '1', shops: [{ shopId: '1' }, { shopId: '2' }] }),
    recoverFromSource: () => assert.fail('must not submit credentials'),
  });
  const { accounts: [entry] } = await manager.managePlatformAccounts('save', credential, device, scope);
  const state = api.storage.session.values['pl.temuLogin.accounts'];
  state.accounts[0].shops = [{ shopId: '2', shopName: 'second shop' }];
  const account = await manager.privateAccount(device, scope, entry.id, { privateWindowId: 2 }, async () => {});
  await account.check();
  await assert.rejects(account.login({ incognito: true, windowId: 2,
    url: 'https://agentseller.temu.com/auth/authentication' }, AbortSignal.timeout(2000)), /正在普通窗口/);
  assert.equal(released, 1);
  await api.storage.session.set({ 'pl.temu.private.window': { id: entry.id } });
  await assert.rejects(manager.manage({ type: 'pl.crossBorder.temu-login-switch', id: entry.id }, device), /已分配给隐身窗口/);
  await assert.rejects(manager.recoverForBot(device), /已分配给隐身窗口/);
  state.accounts = [];
  await assert.rejects(account.check(), /账号目录/);
});
