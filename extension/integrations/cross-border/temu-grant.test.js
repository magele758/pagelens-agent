import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { grantPageStep, grantTemuToken } from './temu-grant.js';
import { platformAccountRequest } from './platform-account-bridge.js';

const target = { region: 'product', shopId: '51', shopName: 'One', accountId: 'account' };
const secret = 'opaque-test-value-only';
test('workbench accepts only a fixed seller operation and a single explicit region', () => {
  const input = { action: 'temu-grant', ...target };
  assert.deepEqual(platformAccountRequest(input).payload, target);
  for (const extra of [{ region: 'all' }, { shopId: ' ' }, { shopName: '' }, { url: 'https://invalid.example' }])
    assert.throws(() => platformAccountRequest({ ...input, ...extra }));
});

for (const [region, area] of Object.entries({ product: '', global: '全球', us: '美国', eu: '欧区' })) {
  test('saves and closes only the temporary ' + region + ' authorization document after receipt', async () => {
    const kind = area ? '订单' : '商品';
    let page, win, close, submitted = 0, removed = 0;
    const api = {
      tabs: {
        async create({ url, active }) {
          assert.equal(active, false);
          assert.equal(new URL(url).hostname, 'agentseller' + (['us','eu'].includes(region) ? '-' + region : '') + '.temu.com');
          assert.equal(new URL(url).pathname, (area ? '/open-platform' : '/open') + '/system-manage/client-manage');
          page = { id: 4, status: 'complete', url };
          win = new JSDOM(`<span class="account-info_mallInfo__1">One</span>
            <button aria-selected="true">${area}</button>
            <button role="tab" aria-selected="false">授权管理（${kind}）</button>
            <button id="get">获取授权</button>
            <div role="dialog" style="display:none">
              <h3>获取授权</h3><div><span>请选择对接系统</span><input id="search"><span id="app">探果</span></div>
              <span>请选择授权内容</span><div><span>特殊授权</span><input id="special"></div>
              <label><input id="all" type="checkbox"><span>全选</span></label>
              <label><input id="agree" type="checkbox">同意授权给探果使用</label>
              <button id="confirm">确认</button>
            </div>`, { url, runScripts: 'outside-only' }).window;
          const doc = win.document;
          doc.cookie = 'mallid=51; path=/';
          win.HTMLElement.prototype.getClientRects = function () { return this.closest('[style="display:none"]') ? [] : [{}]; };
          const el = selector => doc.querySelector(selector);
          el('[role=tab]').onclick = e => e.target.setAttribute('aria-selected', 'true');
          el('#get').onclick = () => el('[role=dialog]').removeAttribute('style');
          el('#app').onclick = () => { assert.equal(el('#search').value, '探果'); };
          el('#confirm').onclick = () => {
            assert.ok(el('#agree').checked && el('#all').checked);
            submitted++;
            el('[role=dialog]').innerHTML = '<span>授权成功</span><code>' + secret + '</code>';
          };
          return page;
        },
        async get() { return page; }, async remove(id) { assert.equal(id, 4); removed++; },
      },
      scripting: { async executeScript({ func, args }) {
        const result = await win.eval('(' + func.toString() + ')')(...args);
        return [{ result, documentId: 'fixture' }];
      } },
    };
    const grant = await grantTemuToken(api, { ...target, region }, async () => {}, (_, fn) => { close = fn; });
    assert.equal(grant.token, secret);
    assert.equal(grant.region, region);
    assert.equal(submitted, 1);
    assert.equal(removed, 0);
    await close();
    assert.equal(removed, 1);
    win.close();
  });
}

test('a changed shop cannot reach the grant form', async () => {
  let removed = false;
  const tab = { id: 9, url: 'https://agentseller.temu.com/open/system-manage/client-manage', status: 'complete' };
  const api = { tabs: { create: async () => tab, get: async () => tab, remove: async () => { removed = true; } },
    scripting: { executeScript: async ({ func }) => {
      assert.notEqual(func, grantPageStep);
      return [{ result: { status: 'ready', name: 'One', shopId: '52' } }];
    } } };
  await assert.rejects(grantTemuToken(api, target, async () => {}), { code: 'platform-account-grant-shop' });
  assert.ok(removed);
});
