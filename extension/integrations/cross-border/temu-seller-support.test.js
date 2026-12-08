import assert from 'node:assert/strict';
import test from 'node:test';
import { executeTemuSellerSupport, executeTemuSellerSupportBatch } from './temu-seller-support.js';
import { executeCrossBorderTask } from './task.js';
import { operateTemuSupport } from '../../flows/temu/seller-operations/support-page.js';

const shop = 'Sample Shop A';
const id = '901234567890';
const params = { platform: 'temu', shopName: shop, site: 'UK', operation: 'delist', idType: 'SKC',
  itemId: id, reason: '经营/库存策略下架' };
const tab = { id: 310, url: 'https://agentseller.temu.com/goods/list', status: 'complete', windowId: 7 };

function fixture({ currentShop = shop, country = '英国站', changeShop = false, submitThrows = false, receipt,
  active = true, expectedIds = [id] } = {}) {
  let clock = 0;
  const actions = [];
  const closed = [];
  const deps = {
    now: () => clock,
    pause: async (signal, ms) => { signal.throwIfAborted(); clock += ms; },
    session: async (platform) => {
      assert.equal(platform, 'temu');
      actions.push('session');
      return { name: currentShop, tab, release: async () => { closed.push('session'); } };
    },
    loadInventory: async () => ({ complete: true, products: [{ id: '1234567', skcId: id, skuId: id, country, listed: true }] }),
    verifyActivity: async ({ account, skuId, spuId, site }) => {
      assert.equal(account, shop);
      assert.equal(skuId, id);
      return { proof: active ? { skuId, spuId, site } : null, issue: '未找到生效活动。' };
    },
    scan: async () => assert.fail('A verified complete inventory was already provided'),
    api: {
      permissions: { contains: async () => true },
      tabs: {
        create: async options => {
          assert.deepEqual(options, { url: tab.url, active: true, windowId: tab.windowId });
          actions.push('create');
          return tab;
        },
        get: async () => tab,
        remove: async (id) => { closed.push(id); },
      },
      scripting: { executeScript: async ({ target, func, args: [args] }) => {
        const { action, allowMutation } = args;
        actions.push(action);
        assert.equal(func, operateTemuSupport);
        assert.deepEqual(target, { tabId: tab.id, frameIds: [0] });
        assert.ok(expectedIds.includes(args.itemId));
        assert.equal(args.expectedAccount, shop);
        assert.equal(allowMutation, action === 'submit');
        const reply = result => [{ frameId: 0, result }];
        if (action === 'inspect') return reply(changeShop ? { ok: false, code: 'shop-changed' } :
          { ok: true, tools: true, correctIdType: true, idFilled: true, reasonSelected: true, priceResult: true });
        if (action === 'submit' && submitThrows) throw Error('browser connection interrupted');
        if (action === 'receipt') return reply(receipt ?? { ok: true, pending: true, step: 'receipt' });
        return reply({ ok: true, clicked: true, step: action });
      } },
    },
  };
  return { deps, actions, closed };
}

test('the worker requires task approval before consulting the seller page', async () => {
  const { deps, actions, closed } = fixture();
  const task = { action: 'temu_seller_support', params, approved: false };
  const result = await executeCrossBorderTask(task, { approved: true }, {
    temuSellerSupport: (args, context) => executeTemuSellerSupport(args, context, deps),
  });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.data.submitted, false);
  assert.match(result.message, /请先在 Bot 确认/u);
  assert.deepEqual(actions, []);
  assert.deepEqual(closed, []);
});

test('checks the authenticated shop, scope, and page again before any support request', async () => {
  for (const [options, closedTabs] of [
    [{ currentShop: 'Sample Shop B' }, ['session']],
    [{ country: '美国站' }, [tab.id, 'session']],
    [{ country: '英国站、美国站' }, [tab.id, 'session']],
    [{ changeShop: true }, [tab.id, 'session']],
  ]) {
    const { deps, actions, closed } = fixture(options);
    const result = await executeTemuSellerSupport(params, { approved: true }, deps);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.data.submitted, false);
    assert.equal(actions.includes('choose-tool'), false);
    assert.equal(actions.includes('submit'), false);
    assert.deepEqual(closed, closedTabs);
  }
});

test('does not re-submit a final action after a missing receipt or interrupted browser click', async () => {
  for (const submitThrows of [false, true]) {
    const { deps, actions, closed } = fixture({ submitThrows });
    const result = await executeTemuSellerSupport(params, { approved: true }, deps);
    assert.equal(result.status, 'submission_unknown');
    assert.equal(result.data.outcome, 'unknown');
    assert.equal(result.data.submitted, !submitThrows);
    assert.equal(actions.filter(action => action === 'submit').length, 1);
    assert.equal(actions.includes('receipt'), !submitThrows);
    assert.deepEqual(closed, ['session'], 'Preserve the request tab for manual verification');
  }
});

test('a same-SKU price result and an explicitly requested receipt are distinct from verified refresh', async () => {
  const { reason: ignored, ...base } = params;
  const { deps, actions, closed } = fixture({ receipt: { ok: true, status: 'requested', message: '刷新申请已提交，稍后生效。' } });
  const result = await executeTemuSellerSupport({ ...base, operation: 'price-refresh', idType: 'SKU' }, { approved: true }, deps);
  assert.equal(result.status, 'completed');
  assert.equal(result.data.outcome, 'request-accepted');
  assert.equal(result.data.submitted, true);
  assert.ok(actions.indexOf('query-price') < actions.indexOf('submit'));
  assert.deepEqual(closed, ['session']);
});

test('price refresh stops before opening support when no active campaign is verified', async () => {
  const { reason: ignored, ...base } = params;
  const { deps, actions } = fixture({ active: false });
  const result = await executeTemuSellerSupport({ ...base, operation: 'price-refresh', idType: 'SKU' }, { approved: true }, deps);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.data.submitted, false);
  assert.deepEqual(actions, ['session', 'create']);
});

test('one approved price batch walks every SKU individually in a shared support tab', async () => {
  const skuIds = [id, '800000000000'];
  const { reason: ignored, itemId, ...base } = params;
  const { deps, actions, closed } = fixture({ expectedIds: skuIds, active: false,
    receipt: { ok: true, status: 'verified', message: '价格已刷新。' } });
  deps.loadInventory = async () => assert.fail('Price batch checks the exact SKU directly through support');
  const result = await executeTemuSellerSupportBatch({ ...base, operation: 'price-refresh', idType: 'SKU',
    items: skuIds.map(itemId => ({ itemId })), batchOffset: 0, itemCount: skuIds.length }, { approved: true }, deps);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data.items.map(item => [item.itemId, item.outcome]), skuIds.map(id => [id, 'effect-verified']));
  assert.equal(actions.filter(action => action === 'create').length, 1);
  assert.equal(actions.filter(action => action === 'submit').length, 2);
  assert.deepEqual(closed, [tab.id, 'session']);
});

test('a price batch never sends the next SKU after an uncertain receipt', async () => {
  const skuIds = [id, '800000000000'];
  const { reason: ignored, itemId, ...base } = params;
  const { deps, actions, closed } = fixture({ expectedIds: skuIds, submitThrows: true });
  const result = await executeTemuSellerSupportBatch({ ...base, operation: 'price-refresh', idType: 'SKU',
    items: skuIds.map(itemId => ({ itemId })), batchOffset: 0, itemCount: skuIds.length }, { approved: true }, deps);
  assert.equal(result.status, 'submission_unknown');
  assert.deepEqual(result.data.items.map(item => item.outcome), ['unknown', 'not-submitted']);
  assert.equal(actions.filter(action => action === 'submit').length, 1);
  assert.deepEqual(closed, ['session']);
});
