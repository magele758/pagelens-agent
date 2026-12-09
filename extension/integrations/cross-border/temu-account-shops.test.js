import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { fetchSellerAccountShops, readTemuAccountShops } from './temu-account-shops.js';

const url = 'https://agentseller.temu.com/goods/list';
const tab = { id: 2, windowId: 5, url, status: 'complete' };
const shop = { shopId: '501', shopName: 'Sample Shop' };
const sibling = { shopId: '502', shopName: 'Sibling Shop' };
const rows = [
  { mallId: 501, mallName: shop.shopName, irrelevantField: 'private-data' },
  { mallId: '502', mallName: sibling.shopName },
];

async function runSellerRead({ result, cookie = 'mallid=501', change } = {}) {
  const document = { cookie };
  const read = runInNewContext('(' + fetchSellerAccountShops.toString() + ')', {
    AbortSignal, document, location: new URL(url),
    async fetch(path, request) {
      assert.equal(path, '/api/seller/auth/userInfo');
      assert.equal(request.method, 'GET');
      assert.equal(request.credentials, 'same-origin');
      return { ok: true, async json() {
        if (change) document.cookie = change;
        return { success: true, result };
      } };
    },
  });
  return JSON.parse(JSON.stringify(await read(url, shop.shopName)));
}

test('projects all authorized shop identities only when the active Temu shop belongs to the same response', async () => {
  const expected = { shopId: shop.shopId, shops: [shop, sibling] };
  assert.deepEqual(await runSellerRead({ result: { mallList: rows, account: 'private' } }), expected);
  assert.deepEqual(await runSellerRead({ result: { companyList: [{ malInfoList: rows }] } }), expected);
  assert.equal(await runSellerRead({ result: { mallList: rows }, cookie: 'mallid=502' }), null);
  assert.equal(await runSellerRead({ result: { mallList: rows }, change: 'mallid=502' }), null);
  assert.equal(await runSellerRead({ result: { mallList: [...rows, { mallId: 501, mallName: 'Conflicting Shop' }] } }), null);
});

test('rejects a storefront that changes document or shop while reading the account list', async () => {
  let changed;
  const api = {
    tabs: { async get() { return tab; } },
    scripting: { async executeScript({ func, target }) {
      const checked = 'first-catalog-document';
      if (func.name === 'fetchSellerAccountShops') {
        assert.deepEqual(target.documentIds, [checked]);
        return [{ frameId: 0, documentId: checked, result: { shopId: shop.shopId, shops: [shop, sibling] } }];
      }
      return [{ frameId: 0, documentId: changed && target.documentIds ? 'next-document' : checked,
        result: { status: 'ready', name: shop.shopName } }];
    } },
  };
  const seller = { tab, name: shop.shopName };
  assert.deepEqual(await readTemuAccountShops(api, seller), { shopId: shop.shopId, shops: [shop, sibling] });
  changed = true;
  assert.equal(await readTemuAccountShops(api, seller), null);
});
