import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { readCurrentTemuPricingShop } from './temu-pricing-shop.js';

const sellerTab = { id: 7, windowId: 3, url: 'https://agentseller.temu.com/goods/list', status: 'complete' };
const shop = { shopId: '810000000001', shopName: 'Current shop' };
const node = (name, isHeader) => ({
  textContent: name, isConnected: true, getClientRects: () => [{}], closest: () => null,
  matches: selector => isHeader && selector === '[class*="account-info_mallInfo__"]',
});

function browserView(args, cookie = 'privateSession=fixture; mallid=' + shop.shopId, url = sellerTab.url) {
  return { ...vm.runInNewContext('(' + inspectHostedSellerPage.toString() + ')(...args)', {
    args, location: { href: url }, getComputedStyle: () => ({ visibility: 'visible' }),
    document: { body: { textContent: '商品列表' }, readyState: 'complete', cookie,
      querySelectorAll: selector => selector.includes('mallName') ? [node(shop.shopName, true), node('Another shop', false)] : [] },
  }) };
}

test('pricing view projects only an unambiguous active shop selector from the expected page', () => {
  const args = ['temu', { identityOnly: true, includeTemuShopId: true, expectedUrl: sellerTab.url }];
  assert.deepEqual(browserView(args), { status: 'ready', name: shop.shopName, shopId: shop.shopId });
  assert.deepEqual(browserView(args, 'mallid=100; mallid=200'), { status: 'ready', name: shop.shopName });
  assert.deepEqual(browserView(args, 'MALL_ID=' + shop.shopId), { status: 'ready', name: shop.shopName });
  assert.deepEqual(browserView(args, 'mallid=' + shop.shopId, sellerTab.url + '?moved'), { status: 'changed' });
});

test('pricing registration reuses the open seller tab and verifies its actual document twice', async () => {
  let alternate;
  let call = 0;
  const api = {
    tabs: { async get() { return sellerTab; } },
    scripting: {
      async executeScript({ target, args }) {
        assert.equal(target.tabId, sellerTab.id);
        if (call++ === 0) {
          assert.deepEqual(target.frameIds, [0]);
          return [{ frameId: 0, documentId: 'seller-doc', result: browserView(args) }];
        }
        assert.deepEqual(target.documentIds, ['seller-doc']);
        return [alternate ? { frameId: 0, ...alternate } :
          { frameId: 0, documentId: 'seller-doc', result: browserView(args) }];
      },
    },
  };
  const session = async (platform, options) => {
    assert.equal(platform, 'temu');
    assert.equal(options.create, false);
    assert.equal(options.windowId, sellerTab.windowId);
    return { tab: sellerTab, name: shop.shopName };
  };
  assert.deepEqual(await readCurrentTemuPricingShop(api, { windowId: sellerTab.windowId }, session), shop);
  call = 0;
  alternate = { documentId: 'new-doc', result: { status: 'ready', name: shop.shopName, shopId: shop.shopId } };
  assert.equal(await readCurrentTemuPricingShop(api, { windowId: sellerTab.windowId }, session), null);
  call = 0;
  alternate = { documentId: 'seller-doc', result: { status: 'ready', name: shop.shopName, shopId: '42' } };
  assert.equal(await readCurrentTemuPricingShop(api, { windowId: sellerTab.windowId }, session), null);
});
