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
