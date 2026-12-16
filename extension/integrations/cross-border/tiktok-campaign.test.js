import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { campaignPage, runCampaign } from './tiktok-campaign.js';
import { tiktokCommand } from './tiktok-shop.js';

const base = { origin: 'https://seller-mx.tiktok.com', name: 'SANDBOX_MX123' };
const id = '7552870452618282753';
const item = { id: '1739160579505030834', price: 15000, stock: 2, page: 1 };
const token = '11111111-2222-4333-8444-555555555555';
const request = { ...base, operation: 'campaign-submit', campaign: { token, ids: [item.id] } };
function page(markup, fn) {
  const dom = new JSDOM('<header><span class="shop-name">SANDBOX_MX123</span></header>' + markup, {
    url: base.origin + '/promotion/campaign/register/' + id + '/select-online', runScripts: 'outside-only',
  });
  const win = dom.window;
  win.HTMLElement.prototype.getClientRects = () => [{}];
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  const operate = win.eval('(' + campaignPage.toString() + ')');
  try {
    fn((phase, extra = {}) => operate({ ...base, phase, id, items: [item], ...extra }), win.document);
  } finally { win.close(); }
}

test('campaign commands only accept unique ids from a bounded batch, never arbitrary pricing or navigation', () => {
  assert.deepEqual(tiktokCommand({ ...request, campaign: { ...request.campaign, price: 1, url: 'other' } }), request);
  for (const ids of [[], [item.id, item.id], [1], ['invalid'], Array.from({ length: 51 }, (_, i) => String(100000000000 + i))])
    assert.equal(tiktokCommand({ ...request, campaign: { ids, token } }), null);
  assert.equal(tiktokCommand({ ...request, operation: 'campaign-approve' }), null);
  assert.equal(tiktokCommand({ ...request, origin: 'https://partner.tiktokshop.com' }), null);
});

test('only saleable, available, non-registered items are picked across the platform drawer', () => {
  const row = (key, stock, disabled = '') => '<tr><td><input type="checkbox" value="' + key + '" ' + disabled +
    '></td><td>Mug ID: ' + key + '</td><td>' + stock + '</td><td>MX$150.00</td></tr>';
  page('<div class="theme-arco-drawer">添加商品<table><thead><tr><th></th><th>商品名称</th><th>可用库存</th><th>零售价</th></tr></thead><tbody>' +
    row(item.id, 2) + row('1739160579505030835', 0) + row('1739160579505030836', 1, 'disabled checked') +
    '</tbody></table>已选择 0/50</div>', (read, doc) => {
    assert.equal(read('list').rows.map(i => i.reason).join(','), ',无可用库存,平台不可选');
    assert.ok(read('pick', { name: 'other' }).error);
    assert.ok(read('pick', { items: [{ ...item, price: 1 }] }).error);
    assert.equal(read('pick').picked, 1);
    assert.equal(doc.querySelector('input').checked, true);
    assert.equal(doc.querySelectorAll('input')[1].checked, false);
  });
});

test('submission only confirms an exact preview, never changed stock, price, unsolicited modals or consent', () => {
  page('<div data-uid="previewproductmodal:modal"><div role="dialog">报名预览<table>' +
    '<thead><tr><th>商品和 SKU</th><th>零售价</th><th>活动价</th><th>可用库存</th></tr></thead><tbody>' +
    '<tr><td>ID: ' + item.id + ' | 1个SKU</td></tr><tr><td>SKU1</td><td>MX$150.00</td><td>MX$150.00 (0% off)</td><td>2</td></tr>' +
    '</tbody></table><button>确定</button></div></div>', (read, doc) => {
    let hits = 0;
    doc.querySelector('button').onclick = () => hits++;
    for (const change of [{ id: '1739160579505030835' }, { price: 10 }, { stock: 10 }])
      assert.ok(read('confirm', { items: [{ ...item, ...change }] }).error);
    assert.equal(hits, 0);
    assert.equal(read('confirm').clicked, true);
    doc.querySelector('[role=dialog]').append('确认广告预算');
    assert.ok(read('confirm').error);
    assert.equal(hits, 1);
  });
});

test('wrong tab, expired or mismatched preview and unselected products cannot submit', async () => {
  for (const patch of [{ expires: 1 }, { name: 'other' }, { token: 'other' }, { products: [] }, { owner: 'other' }]) {
    const state = { ...base, owner: '[null,null,null]', token, products: [item], expires: Date.now() + 10000, ...patch };
    const api = { tabs: { update() {} }, storage: { session: { get: () => ({ 'tk-campaign:1': state }) } } };
    for (const tab of [1, 2]) assert.ok((await runCampaign(api, request, async () => {}, tab)).error);
  }
});

test('batch approval is scoped to its own preview token, tab, owner and unexpired ids', async () => {
  const apply = { ...request, operation: 'campaign-apply' };
  assert.deepEqual(tiktokCommand(apply), apply);
  const key = 'tk-campaign:1:' + token;
  for (const patch of [{ expires: 1 }, { products: [] }, { owner:'other' }, { name:'other' }]) {
    const state = { ...base, token, owner:'[null,null,null]', products:[item], expires:Date.now()+5000, ...patch };
    const api = { storage: {session: { get: () => ({[key]:state}) }} };
    for (const tab of [1,2]) assert.ok((await runCampaign(api, apply, async()=>{}, tab)).error);
  }
});
