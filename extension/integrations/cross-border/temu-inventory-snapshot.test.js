import assert from 'node:assert/strict';
import test from 'node:test';
import { enrichTemuInventoryThumbnails, syncTemuShopInventory, temuShopInventoryProducts } from './temu-inventory-snapshot.js';

const fixture = count => ({ account: 'Sample Shop', scannedAt: 1796236800000, complete: true,
  products: Array.from({ length: count }, (_, index) => ({ id: String(1000 + index), skcId: String(2000 + index),
    skuId: String(3000 + index), listed: true, country: '英国站', title: `Product ${index}`, createdAt: '2026-11-30 08:30:00',
    price: 28, currency: 'CNY' })) });

test('uploads only a verified complete shop, in 100-item pages, and commits at the end', async () => {
  const calls = [];
  const upload = async body => { calls.push(body); return { snapshotId: 'stable-id' }; };
  assert.equal(await syncTemuShopInventory({ ...fixture(1), complete: false }, { upload }), null);
  const result = await syncTemuShopInventory(fixture(101), { upload,
    candidates: [{ skcId: '2100', impressions30d: 9, clicks30d: 0, paidUnits30d: 0 }] });
  assert.deepEqual(calls.map(call => call.phase), ['begin', 'page', 'page', 'commit']);
  assert.equal(calls[0].productCount, 101);
  assert.equal(calls[1].products.length, 100);
  assert.equal(calls[2].products[0].delistCandidate, true);
  assert.equal(calls[2].products[0].paidUnits30d, 0);
  assert.equal(result.count, 101);
});

test('does not commit an interrupted upload and keeps ambiguous markets available for viewing', async () => {
  const inventory = fixture(1);
  inventory.products.push({ ...inventory.products[0], skuId: '4000', country: '英国站、德国站、…', currency: 'GBP' });
  assert.deepEqual(temuShopInventoryProducts(inventory)[0].skuIds, ['3000', '4000']);
  assert.equal(temuShopInventoryProducts(inventory)[0].siteAmbiguous, true);
  const phases = [];
  await assert.rejects(syncTemuShopInventory(inventory, { upload: async payload => {
    phases.push(payload.phase);
    if (payload.phase === 'page') throw Error('network error');
    return { snapshotId: 'incomplete' };
  } }), /network error/u);
  assert.deepEqual(phases, ['begin', 'page']);
});

test('preserves exact merchant SKUs and omits contradictory codes for the same Temu SKU', () => {
  const inventory = fixture(1);
  const [row] = inventory.products;
  row.sourceSku = 'CCLY';
  inventory.products.push({ ...row, skuId: '4000', sourceSku: 'CCL' },
    { ...row, skuId: '4000', sourceSku: 'CCWY', country: '德国站' },
    { ...row, skuId: '4000', sourceSku: 'CCL', country: '法国站' });
  assert.deepEqual(temuShopInventoryProducts(inventory)[0].skuIds, ['3000', '4000']);
  assert.deepEqual(temuShopInventoryProducts(inventory)[0].sellerSkus, ['CCLY', null]);
});

test('stop between pages of a 3101-product upload does not send remaining pages or commit', async () => {
  const controller = new AbortController();
  const stopped = Error('stopped');
  const sent = [];
  await assert.rejects(syncTemuShopInventory(fixture(3101), {
    signal: controller.signal,
    async reportProgress({ current }) {
      if (current === 2) controller.abort(stopped);
    },
    async upload(fields) {
      sent.push(fields.phase);
      return { snapshotId: 'not-published' };
    },
  }), stopped);
  assert.deepEqual(sent, ['begin', 'page']);
});

test('a partially read viewport can only fill missing images on exact cached identities', () => {
  const cached = fixture(3);
  const thumbnailUrl = 'https://img.kwcdn.com/product/open/original.jpeg';
  cached.products[1].thumbnailUrl = 'https://img.kwcdn.com/product/open/keep.jpeg';
  const observations = { account: cached.account, complete: false, products: [
    { ...cached.products[0], thumbnailUrl, price: 500 }, { ...cached.products[1], thumbnailUrl },
    { ...cached.products[2], skuId: '3999', thumbnailUrl },
  ] };
  const result = enrichTemuInventoryThumbnails(cached, observations);
  assert.equal(result.scannedAt, cached.scannedAt);
  assert.equal(result.products[0].thumbnailUrl, thumbnailUrl);
  assert.equal(result.products[0].price, 28);
  assert.equal(result.products[1].thumbnailUrl, cached.products[1].thumbnailUrl);
  assert.equal(result.products[2].thumbnailUrl, undefined);
  assert.equal(enrichTemuInventoryThumbnails(cached, { ...observations, account: 'Other Shop' }), null);
});
