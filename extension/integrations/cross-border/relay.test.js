import assert from 'node:assert/strict';
import test from 'node:test';
import { createCrossBorderRelay, relaySellerSession } from './relay.js';
import { createMemoryStorage } from '../../lib/flow-release/cache.js';
import { createFlowTaskPoller } from '../../lib/flow-release/task-poller.js';

const relayScope = { tenantId: 'tenant', userId: 'operator', edition: 'edition', identify: '0' };
const shop = { name: 'Store', origin: 'https://seller-mx.tiktok.com', region: 'MX' };
function harness(overrides = {}) {
  const crossBorder = createCrossBorderRelay({ confirm: () => ({ approved: false }), ...overrides });
  const poller = createFlowTaskPoller({
    storage: createMemoryStorage(), sessionStorage: createMemoryStorage(), crossBorder,
    packagedDefaults: { enabled: true, baseUrl: 'https://gateway.example' },
  });
  const dispatch = (flowId, params = {}, options = {}) => poller.executeDispatchedTask({
    capabilityKind: 'cross_border', taskId: 'order', flowId, params,
  }, { relayScope, getRelayScope: () => relayScope, relayBaseUrl: 'https://gateway.example', ...options });
  return { poller, dispatch };
}

test('relay advertises distinct seller actions and returns Temu product rows grouped by SKC', async () => {
  const { poller, dispatch } = harness({ temu(task, context) {
    assert.equal(task.action, 'temu_inventory');
    assert.equal(task.params.platform, 'temu');
    assert.equal(task.approved, false);
    context.onInventory([{ skcId: '1', title: 'Mug', secret: 'omit' }, { skcId: '1' }, { skcId: '2' }]);
    return { status: 'completed', data: { complete: true } };
  } });
  const caps = poller.listCapabilities().filter(c => c.kind === 'cross_border');
  assert.equal(caps.find(c => c.id === 'tiktok_publish').sideEffect, 'write');
  assert.equal(caps.find(c => c.id === 'temu_inventory').sideEffect, 'read');
  const receipt = await dispatch('temu_inventory', { action: 'list', approved: true, limit: 1 });
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.result.data.recordCount, 2);
  assert.equal(receipt.result.data.nextOffset, 1);
  assert.equal(receipt.result.data.records[0].title, 'Mug');
  assert.equal(receipt.result.data.records[0].secret, undefined);
});

test('TK resolves one shop, verifies operation and keeps pagination and warnings', async () => {
  const { dispatch } = harness({ tiktok(api, command) {
    if (command.operation === 'shops') return { shops: [shop] };
    assert.equal(command.operation, 'products');
    assert.equal(command.name, shop.name);
    return { shop, report: { records: [1, 2], warnings: ['partial'] } };
  } });
  const receipt = await dispatch('tiktok_products', { operation: 'publish', offset: 1 });
  assert.equal(receipt.status, 'succeeded');
  assert.deepEqual(receipt.result.report, { records: [2], recordCount: 2, nextOffset: null, warnings: ['partial'] });
});

test('fail closed for ambiguous shop, unapproved writes, scope drift and unsupported operations', async () => {
  let calls = 0;
  const { dispatch } = harness({ tiktok() { calls++; return { shops: [shop, shop] }; }, temu() { calls++; } });
  assert.equal((await dispatch('tiktok_orders')).errorCode, 'shop_mismatch');
  assert.equal((await dispatch('tiktok_publish', { ...shop, approved: true })).errorCode, 'approval_required');
  assert.equal((await dispatch('temu_pricing_preview', { approved: true })).errorCode, 'approval_required');
  assert.equal((await dispatch('temu_list', { approved: true })).errorCode, 'approval_required');
  assert.equal((await dispatch('untrusted')).errorCode, 'unsupported_capability');
  assert.equal((await dispatch('temu_inventory', {}, { relayScope: null })).errorCode, 'relay_required');
  assert.equal((await dispatch('temu_inventory', {}, { getRelayScope: () => null })).status, 'failed');
  assert.equal(calls, 1);
});

test('seller reads use a fresh verified regional session, ignoring login tabs and unrelated domains', async () => {
  const tabs = [{ url: 'https://agentseller.temu.com/auth/authentication', active: true },
    { url: 'https://agentseller.temu.com.fake.example/goods/list' },
    { url: 'https://agentseller-eu.temu.com/mmsos/orders.html' }];
  const options = { chromeApi: { tabs: { query: async () => tabs } } };
  const calls = [];
  const seller = await relaySellerSession('temu', options, async (_, opts) => {
    calls.push(opts.region);
    assert.ok(opts.fresh && !opts.keepLoginTab);
    if (opts.region === 'eu') throw Object.assign(new Error('login'), { code: 'hosted-login' });
    return { name: 'verified' };
  });
  assert.deepEqual(calls, ['eu', 'global']);
  assert.equal(seller.name, 'verified');
  await assert.rejects(relaySellerSession('temu', options, async () => { throw Error('cancel'); }), /cancel/);
});

test('regional catalog denial falls back only to the same shop on the global site', async () => {
  const options = { requireCatalog: true, chromeApi: { tabs: { query: async () => [{ url: 'https://agentseller-eu.temu.com/mmsos/orders.html' }] } } };
  const released = [];
  const read = globalName => relaySellerSession('temu', options, async (_, { region }) => ({
    name: region === 'eu' ? 'Cup shop' : globalName, catalogUnavailable: region === 'eu',
    release: async () => released.push(region),
  }));
  await assert.rejects(read('Other shop'), /不一致/);
  assert.deepEqual(released, ['eu', 'global']);
  assert.equal((await read('Cup shop')).relayRegion, 'global');
  assert.deepEqual(released, ['eu', 'global', 'eu']);
});

test('Temu explicit period replaces default traffic windows and rejects unsupported periods', async () => {
  const { dispatch } = harness({ temu: async task => ({ status: 'completed', data: { metrics: task.params.metrics } }) });
  const result = await dispatch('temu_collect', { days: 30, metrics: ['traffic:近1日', 'traffic:近7日'] });
  assert.deepEqual(result.result.data.metrics, ['traffic:近30日']);
  assert.equal((await dispatch('temu_collect', { days: 9 })).status, 'failed');
});

test('unsupported home metrics return a parameter error instead of a login failure', async () => {
  const { dispatch } = harness({ temu: () => assert.fail('invalid input should not open a tab') });
  const result = await dispatch('temu_collect', { metrics: ['经营概览'] });
  assert.equal(result.errorCode, 'invalid_params');
  assert.match(result.errorMessage, /home:经营概览/);
});
