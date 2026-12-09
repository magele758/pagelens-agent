import assert from 'node:assert/strict';
import test from 'node:test';
import { executeTemuInventory } from './temu-inventory.js';

const account = 'Sample shop';
const snapshot = { account, complete: true, scannedAt: 1796236800000, total: 1, pages: 1, pageSize: 100,
  products: [{ id: '1', skcId: '2', skuId: '3' }] };
const incomplete = { account, complete: false, issues: ['等待 Temu 更新商品列表时超时。'] };
const params = { platform: 'temu', shopName: account, inventoryWorkerMode: 'tabs', inventoryTabs: 1 };

function fixture(results, saved = null) {
  const options = [];
  return { options, deps: {
    api: { permissions: { contains: async () => true }, tabs: { create: async () => ({ id: 21 }), remove: async () => {} } },
    session: async () => ({ name: account, tab: { windowId: 20 } }),
    scan: async request => { options.push(request); return results.shift(); },
    loadInventory: async (name, storage, { scope }) => {
      assert.equal(name, account);
      assert.equal(scope, 'active');
      return saved;
    },
  } };
}

test('prefers 500 and tries exactly 100 once before returning a fresh successful result', async () => {
  const { options, deps } = fixture([incomplete, snapshot]);
  const receipt = await executeTemuInventory(params, {}, deps);
  assert.deepEqual(options.map(x => [x.preferPageSize, x.strictPageSize]), [[500, true], [100, true]]);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.data.cachedFallback, undefined);
  assert.equal(receipt.data.pageSize, 100);
});

test('shows the exact same-shop complete cache and timestamp after both reads fail', async () => {
  const { options, deps } = fixture([incomplete, incomplete], snapshot);
  const receipt = await executeTemuInventory(params, {}, deps);
  assert.equal(options.length, 2);
  assert.deepEqual(receipt.data, { platform: 'temu', inventoryScope: 'active', shopName: account, complete: true,
    cached: true, cachedFallback: true, observedAt: snapshot.scannedAt, productCount: 1, skcCount: 1, skuCount: 1, total: 1 });
});

test('an explicitly selected 100-row read goes directly to neutral empty when a matching cache does not exist', async () => {
  const { options, deps } = fixture([incomplete], { ...snapshot, account: 'Another shop' });
  const receipt = await executeTemuInventory({ ...params, inventoryPageSize: 100 }, {}, deps);
  assert.deepEqual(options.map(x => x.preferPageSize), [100]);
  assert.equal(receipt.message, '暂无可用商品数据。');
  assert.equal(receipt.data.issues, undefined);
});

test('stop after the first inventory page closes owned browser work and skips cache and upload', async () => {
  const { deps } = fixture([], snapshot);
  const controller = new AbortController();
  const stopped = Error('stopped');
  const released = [];
  deps.session = async () => ({ name: account, tab: { windowId: 20 }, release: async () => released.push('seller') });
  deps.api.tabs.remove = async id => { released.push(id); };
  deps.loadInventory = () => assert.fail('A stopped read returned a cached receipt');
  deps.scan = async ({ signal, onProgress }) => {
    assert.equal(signal.aborted, false);
    await onProgress({ page: 1, pages: 1, total: 3101, pageSize: 500, skcCount: 500 });
    return incomplete;
  };
  await assert.rejects(executeTemuInventory(params, {
    signal: controller.signal,
    reportProgress: async ({ step }) => {
      if (step === '读取 Temu 商品分页') controller.abort(stopped);
    },
    uploadInventory: () => assert.fail('A stopped read tried to stage an inventory snapshot'),
  }, deps), stopped);
  assert.deepEqual(released, [21, 'seller']);
});
