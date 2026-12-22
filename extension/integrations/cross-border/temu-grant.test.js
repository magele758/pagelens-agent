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
    let page, win, close, submitted = 0, removed = 0, vendorClicks = 0;
    const api = {
      tabs: {
        async create({ url, active }) {
          assert.equal(active, false);
          assert.equal(new URL(url).hostname, 'agentseller' + (['us','eu'].includes(region) ? '-' + region : '') + '.temu.com');
          assert.equal(new URL(url).pathname, (area ? '/open-platform' : '/open') + '/system-manage/client-manage');
          page = { id: 4, status: 'complete', url };
          win = new JSDOM(`<span class="account-info_mallInfo__1">One</span>
            <div><span>授权管理(${kind})</span> · <span>${area || '全球'}</span></div>
            <button aria-selected="true">${area}</button>
            <button role="tab" aria-selected="true">授权管理（${kind}）</button>
            <section>发品应用推荐${Array.from({ length: 5 }, (_, i) =>
              `<div>推荐应用${i}<button class="recommend"><span>获取授权</span></button></div>`).join('')}</section>
            <section>
              <div><button id="get">${area ? '+' : '<svg data-testid="beast-core-icon-plus"></svg>'}<span>获取授权</span></button></div>
              <table><thead><tr><th>应用信息</th><th><div>授权类型</div></th><th>授权内容</th></tr></thead><tbody><tr><td>暂无数据</td></tr></tbody></table>
            </section>
            <div role="dialog" style="display:none">
              <h3>获取授权</h3><div><span>请选择对接系统</span><input id="search"><span id="app">探果${area ? ' 不支持在线Call面单' : ''}</span></div>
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
          for (const btn of doc.querySelectorAll('.recommend')) btn.onclick = () => vendorClicks++;
          el('#get').onclick = () => el('[role=dialog]').removeAttribute('style');
          el('#app').onclick = () => {
            assert.equal(el('#search').value, '探果');
            if (!area) {
              // Product management replaces the searchable modal with an alert.
              const old = el('[role=dialog]');
              const form = doc.createElement('div');
              form.className = 'MDL_outerWrapper_5-120-1 MDL_alert_5-120-1';
              old.replaceWith(form);
              win.setTimeout(() => form.append(...old.childNodes), 50);
            }
          };
          el('#all').onchange = () => {
            const label = el('#all').closest('label');
            const fresh = label.cloneNode(true);
            fresh.querySelector('input').checked = true;
            label.replaceWith(fresh);
          };
          el('#confirm').onclick = () => {
            assert.ok(el('#agree').checked && el('#all').checked);
            submitted++;
            const result = el('#confirm').parentElement;
            if (area) result.innerHTML = '<span>授权成功</span><code>' + secret + '</code>';
            else {
              result.innerHTML = '<div>获取成功</div><div id="issued"></div><div>请将上面一串代码配置到探果系统，详情咨询各自对接系统服务商。</div>';
              el('#issued').append('已生成access_token: ', secret);
            }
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
    assert.equal(vendorClicks, 0);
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

for (const variant of ['existing', 'ambiguous', 'recommendations only']) {
  test('never clicks a vendor or issues another grant: ' + variant, async () => {
    const url = 'https://agentseller.temu.com/open/system-manage/client-manage';
    const count = variant === 'existing' ? 1 : variant === 'ambiguous' ? 2 : 0;
    const win = new JSDOM(`
      <button role="tab" data-state="active">授权管理(商品)</button>
      <div>发品应用推荐<button>获取授权</button></div>
      <section><div>${'<button>＋获取授权</button>'.repeat(count)}</div>
        <table><tr><th>应用信息</th><th>授权类型</th><th>授权内容</th></tr>
        ${variant === 'existing' ? '<tr><td>探果</td></tr>' : ''}</table>
      </section>`, { url, runScripts: 'outside-only' }).window;
    win.document.cookie = 'mallid=51; path=/';
    win.HTMLElement.prototype.getClientRects = () => [{}];
    let clicks = 0, now = 0;
    win.document.onclick = () => clicks++;
    win.Date.now = () => now;
    win.setTimeout = resolve => { now += 50000; resolve(); };
    try {
      const result = await win.eval('(' + grantPageStep.toString() + ')')('prepare', url, '51', '商品', '');
      assert.equal(result, variant === 'existing' ? 'existing' : null);
      assert.equal(clicks, 0);
    } finally { win.close(); }
  });
}

test('a missing ERP in the order list does not select a similarly named provider', async () => {
  const url = 'https://agentseller.temu.com/open-platform/system-manage/client-manage';
  const win = new JSDOM(`<div><span>授权管理(订单)</span> · 全球</div>
    <div>授权管理(订单)</div><button>获取授权</button>
    <table><tr><th>应用信息</th><th>授权类型</th><th>授权内容</th></tr><tr><td>暂无数据</td></tr></table>
    <div role="dialog"><h3>获取授权</h3><div>请选择对接系统<input></div><button>确认</button></div>
    <div role="listbox"><span>无结果</span></div><span>方果</span>`, { url, runScripts: 'outside-only' }).window;
  win.document.cookie = 'mallid=51; path=/';
  win.HTMLElement.prototype.getClientRects = () => [{}];
  const clicks = [];
  let now = 0;
  win.Date.now = () => now;
  win.setTimeout = resolve => { now += 500; resolve(); };
  win.document.onclick = event => clicks.push(event.target.textContent);
  try {
    const result = await win.eval('(' + grantPageStep.toString() + ')')('prepare', url, '51', '订单', '全球');
    assert.equal(result, 'unsupported');
    assert.deepEqual(clicks, ['获取授权', '']);
    assert.equal(win.document.querySelector('input').value, '探果');
  } finally { win.close(); }
});

test('recognizes a split table with a capability notice before looking for any button', async () => {
  const url = 'https://agentseller-us.temu.com/open-platform/system-manage/client-manage';
  const win = new JSDOM(`<div>授权管理(订单)美国</div>
    <div class="TB_outerWrapper_5"><table><tr><th>应用信息</th><th>授权类型</th><th>授权内容</th></tr></table>
    <table><tr><td>探果<br>不支持在线Call面单</td><td>常规授权</td><td><button>取消授权</button></td></tr></table></div>`,
    { url, runScripts: 'outside-only' }).window;
  win.document.cookie = 'mallid=51; path=/';
  win.HTMLElement.prototype.getClientRects = () => [{}];
  let clicks = 0;
  win.document.onclick = () => clicks++;
  try {
    for (const op of ['inspect', 'prepare'])
      assert.equal(await win.eval('(' + grantPageStep.toString() + ')')(op, url, '51', '订单', '美国'), 'existing');
    assert.equal(clicks, 0);
  } finally { win.close(); }
});

test('inspect-only observes the delayed application list without opening the grant form', async () => {
  const input = { action: 'temu-grant', ...target, inspectOnly: true };
  assert.equal(platformAccountRequest(input).payload.inspectOnly, true);
  assert.throws(() => platformAccountRequest({ ...input, inspectOnly: false }));
  const url = 'https://agentseller.temu.com/open/system-manage/client-manage';
  const win = new JSDOM(`<div>授权管理(商品)全球</div>
    <button>获取授权</button><table><tr><th>应用信息</th><th>授权类型</th><th>授权内容</th></tr></table>`,
    { url, runScripts: 'outside-only' }).window;
  win.document.cookie = 'mallid=51; path=/';
  win.HTMLElement.prototype.getClientRects = () => [{}];
  let now = 0, clicks = 0;
  win.document.onclick = () => clicks++;
  win.Date.now = () => now;
  win.setTimeout = resolve => {
    now += 250;
    if (now === 1500) win.document.querySelector('table').insertRow().insertCell().textContent = '暂无数据';
    resolve();
  };
  try {
    assert.equal(await win.eval('(' + grantPageStep.toString() + ')')('inspect', url, '51', '商品', ''), 'missing');
    assert.ok(now >= 2500);
    assert.equal(clicks, 0);
  } finally { win.close(); }
});

test('regional login landing on the grant list is rechecked and OAuth is never saved as a token', async () => {
  let page, destination, focused = false, attempts = 0;
  const steps = [];
  const api = {
    tabs: {
      async create({ url }) {
        destination = url;
        return page = { id: 41, windowId: 2, status: 'complete',
          url: new URL('/auth/authentication', url).href };
      },
      async get() { return page; },
      async update(id, params) {
        assert.equal(id, page.id);
        assert.deepEqual(params, { active: true });
        focused = true;
      },
      async remove() { assert.fail('must retain OAuth page'); },
    },
    scripting: { async executeScript({ func, args }) {
      if (func === grantPageStep) {
        steps.push(args[0]);
        return [{ documentId: 'grant', result: args[0] === 'prepare' ? 'ready' : 'oauth' }];
      }
      return [{ result: { status: 'ready', name: target.shopName, shopId: target.shopId } }];
    } },
  };
  await assert.rejects(grantTemuToken(api, { ...target, region: 'us' }, async () => {}, assert.fail, async id => {
    assert.equal(id, page.id);
    attempts++;
    page.url = destination + '?from=login';
    throw Error('not a catalog landing');
  }), { code: 'platform-account-grant-oauth' });
  assert.equal(attempts, 1);
  assert.deepEqual(steps, ['prepare', 'submit']);
  assert.equal(focused, true);
});

for (const scenario of ['product', 'us', 'changed selection', 'new grant', 'wrong shop', 'no response', 'wrong provider']) {
  test('live cascader and one-shot confirmation: ' + scenario, async () => {
    const product = scenario === 'product';
    const kind = product ? '商品' : '订单';
    const area = product ? '' : '美国';
    const url = product ? 'https://agentseller.temu.com/open/system-manage/client-manage'
      : 'https://agentseller-us.temu.com/open-platform/system-manage/client-manage';
    const win = new JSDOM(`
      <div>授权管理(${kind}) · ${area || '全球'}</div>
      <table><tr><th>应用信息</th><th>授权类型</th><th>授权内容</th></tr><tr><td>暂无数据</td></tr></table>
      <label><input type="checkbox"><span>全选</span></label>
      <div class="MDL_modal_5">
        <div class="MDL_header_5">获取授权</div>
        <div><label>请选择对接系统</label><input value="探果"></div>
        <div data-testid="beast-core-form-item"><label>特殊授权</label>
          <div data-testid="beast-core-cascader-input"></div></div>
        <label><input type="checkbox" id="agree">您同意将上述特殊授权接口，授权给到探果使用</label>
        <button disabled><span>确认</span></button>
      </div>`, { url, runScripts: 'outside-only' }).window;
    const doc = win.document;
    doc.cookie = 'mallid=51; path=/';
    win.HTMLElement.prototype.getClientRects = function () { return this.isConnected ? [{}] : []; };
    let now = 0, clicks = 0;
    win.Date.now = () => now;
    win.setTimeout = resolve => { now += 250; resolve(); };
    const cascader = doc.querySelector('[data-testid="beast-core-cascader-input"]');
    const menu = doc.createElement('div');
    menu.className = 'CSD_menuWrapper_5';
    menu.innerHTML = '<label><input type="checkbox"><div>全选</div></label>';
    cascader.onclick = () => doc.body.append(menu);
    menu.onchange = () => {
      menu.innerHTML = '<label><input type="checkbox" checked><div>全选</div></label>';
      cascader.innerHTML = '<span data-testid="beast-core-tagGroup-tag">权限 A</span>';
    };
    doc.querySelector('.MDL_header_5').onmousedown = () => {
      menu.remove();
      if (scenario === 'changed selection') cascader.textContent = '';
      if (scenario === 'wrong shop') doc.cookie = 'mallid=52; path=/';
      if (scenario === 'new grant') doc.querySelector('td').textContent = '探果';
    };
    const button = doc.querySelector('button');
    doc.querySelector('#agree').onchange = () => { button.disabled = menu.isConnected; };
    button.onclick = () => {
      clicks++;
      if (scenario === 'wrong provider') {
        doc.querySelector('.MDL_modal_5').innerHTML =
          '<div>获取成功</div><div>已生成access_token: ' + secret + '</div><div>请将上面一串代码配置到其他系统</div>';
      } else if (scenario !== 'no response') doc.querySelector('.MDL_modal_5').innerHTML = '<span>授权成功</span><code>' + secret + '</code>';
    };
    try {
      const result = await win.eval('(' + grantPageStep.toString() + ')')('submit', url, '51', kind, area);
      const success = scenario === 'us' || product;
      const noReceipt = scenario === 'no response' || scenario === 'wrong provider';
      assert.equal(result, success ? secret : scenario === 'new grant' ? 'existing' : noReceipt ? null : 'form');
      assert.equal(clicks, success || noReceipt ? 1 : 0);
      assert.equal(doc.querySelector('body > label input').checked, false);
    } finally { win.close(); }
  });
}
