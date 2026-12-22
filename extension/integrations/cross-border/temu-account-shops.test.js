import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { hostedSession, inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { inspectShopMenu, fetchSellerAccountShops } from './temu-account-shops.js';

const url = 'https://agentseller.temu.com/goods/list';
const names = ['One', 'Two', 'Three'];

test('serialized shop menu handler confines clicks to one unique native shop, never confirms a prompt', async () => {
  const { window } = new JSDOM(`
    <div class="account-info_accountInfo__1"><span class="account-info_mallInfo__1">One</span></div>
    <div class="account-info_accountUserInfo__2" hidden>
      <button>退出登录</button>
      <div class="account-info_changeMallList__3">
        <div class="account-info_renderMallList__4">
          ${names.map(n => `<div class="account-info_mallSection__5">
            <span class="account-info_mallName__6"><span data-testid="beast-core-ellipsis">${n}</span></span>
            <span>半托管</span><span>${n === 'One' ? '当前登录' : ''}</span>
          </div>`).join('')}
        </div>
      </div>
    </div>
    <button>确认提交</button><button>Two</button>`, { url, runScripts: 'outside-only' });
  try {
    const doc = window.document;
    const menu = doc.querySelector('[hidden]');
    const clicked = [];
    window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
    for (const row of doc.querySelectorAll('[class*="mallSection"]'))
      Object.defineProperty(row, 'innerText', { get: () => [...row.children].map(n => n.textContent).join('\n') });
    doc.body.firstElementChild.onclick = () => { menu.hidden = !menu.hidden; };
    doc.addEventListener('click', e => {
      if (e.target !== doc.body.firstElementChild) clicked.push(e.target.className);
    });
    const inspect = window.eval('(' + inspectShopMenu.toString() + ')');
    assert.deepEqual(Array.from(await inspect(url, 'One'), row => [row.shopName, row.managementType]),
      names.map(name => [name, 'semi']));
    assert.equal(menu.hidden, true);
    assert.equal(await inspect(url, 'One', 'Two', ['One', 'Two']), null);
    assert.equal(await inspect(url, 'Two', 'One', names), null);
    assert.equal(await inspect(url, 'One', '退出登录', names), null);
    assert.deepEqual(clicked, []);
    await inspect(url, 'One', 'Two', names);
    assert.deepEqual(clicked, ['account-info_mallName__6']);
    doc.querySelectorAll('[class*="mallName"]')[2].textContent = 'Two';
    assert.equal(await inspect(url, 'One', 'Two', names), null);
    assert.equal(clicked.length, 1);
  } finally { window.close(); }
});

test('verified shop identities combine direct and company rows and reject conflicting IDs', async () => {
  const { window } = new JSDOM('', { url, runScripts: 'outside-only' });
  try {
    const rows = [{ mallId: 11, mallName: 'One' }, { mallId: 22, mallName: 'Two' }];
    window.fetch = async (path, init) => {
      if (path !== '/api/seller/auth/userInfo' || init.method !== 'POST' || init.body !== '{}' ||
          init.headers['Content-Type'] !== 'application/json' || init.credentials !== 'same-origin')
        return { ok: false, status: 500 };
      return { ok: true, json: async () => ({ success: true,
        result: { mallList: [rows[0]], companyList: [{ malInfoList: rows }] } }) };
    };
    const read = window.eval('(' + fetchSellerAccountShops.toString() + ')');
    const result = await read(url, 'One');
    assert.equal(result.shops.length, 2);
    assert.equal(result.shopId, '11');
    rows.push({ mallId: 22, mallName: 'Three' });
    assert.equal(await read(url, 'One'), null);
  } finally { window.close(); }
});

for (const page of [url, new URL('/', url).href, new URL('/home', url).href,
  new URL('/goods/create/category', url).href, 'https://agentseller-us.temu.com/goods/list'])
  test('mixed menu switches only on verified seller pages: ' + page, () => checkMixedMenu(page));

async function checkMixedMenu(url) {
  const shops = ['One', 'Two', 'Three 半托管'];
  const { window } = new JSDOM(`
    <div class="account-info_accountInfo__a"><div class="account-info_mallInfo__b"><div>One</div></div></div>
    <div class="account-info_accountUserInfo__c">
      <div class="account-info_changeMallList__d">切换店铺
        <div class="account-info_renderMallList__e">
          ${shops.map((name, i) => `<div class="account-info_mallSection__f">
            <div class="account-info_mallInfo__b"><div class="outerWrapper account-info_mallName__g">
              <span>${name}</span>${i === 2 ? '<div class="account-info_semiTag__h">半托管</div>' : ''}
            </div></div>
            ${i === 0 ? '<div class="account-info_currentMallTag__i">当前登录</div>' : ''}
          </div>`).join('')}
        </div>
      </div>
    </div>`, { url, runScripts: 'outside-only' });
  try {
    const doc = window.document;
    window.HTMLElement.prototype.getClientRects = () => [{}];
    const rows = [...doc.querySelectorAll('[class*="mallSection"]')];
    const clicks = [];
    rows.forEach((row, i) => {
      Object.defineProperty(row, 'innerText', { get: () => [...row.children].map(n => n.textContent).join('\n') });
      row.onclick = () => clicks.push(i);
    });
    const inspect = window.eval('(' + inspectShopMenu.toString() + ')');
    const identity = window.eval('(' + inspectHostedSellerPage.toString() + ')');
    const read = () => identity('temu', { identityOnly: true, preferSellerHeader: true });
    if (url.includes('/goods/create/') || url.includes('agentseller-us')) {
      assert.equal(await inspect(url, 'One', shops[2], shops), null);
      assert.deepEqual(clicks, []);
      return;
    }
    const original = doc.body.innerHTML;
    assert.deepEqual(Array.from(await inspect(url, 'One'), row => [row.shopName, row.managementType]),
      [['One', 'full'], ['Two', 'full'], ['Three 半托管', 'semi']]);
    assert.equal(read().name, 'One');
    assert.equal(doc.body.innerHTML, original);
    assert.equal(await inspect(url, 'One', 'Two半托管', shops), null);
    assert.deepEqual(clicks, []);
    await inspect(url, 'One', shops[2], shops);
    assert.deepEqual(clicks, [2]);
    rows[2].querySelector('span').textContent = 'Two';
    assert.equal(await inspect(url, 'One', 'Two', shops), null);
    assert.deepEqual(clicks, [2]);
    doc.body.firstElementChild.remove();
    assert.equal(read().status, 'loading');
  } finally { window.close(); }
}

test('only a complete matching Temu mobile can link a manually authenticated shop', async () => {
  const { window } = new JSDOM('', { url, runScripts: 'outside-only' });
  try {
    Object.defineProperty(window, 'crypto', { value: crypto });
    window.TextEncoder = TextEncoder;
    const salt = crypto.randomUUID();
    const input = new TextEncoder().encode(salt + '+8610000001234');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input)).join(',');
    const read = window.eval('(' + fetchSellerAccountShops.toString() + ')');
    for (const maskMobile of ['10000001234', '+8610000001234', '100****1234', '19900001234', '']) {
      window.fetch = async () => ({ ok: true, json: async () => ({ success: true,
        result: { maskMobile, mallList: [{ mallId: 11, mallName: 'One' }] } }) });
      const result = await read(url, 'One', { salt, digest });
      assert.equal(!!result.sameLogin, maskMobile.endsWith('10000001234'));
      assert.equal(JSON.stringify(result).includes('1234'), false);
    }
  } finally { window.close(); }
});

test('account verification reuses seller headers or leases one inactive home, never a product form', async () => {
  const home = new URL('/', url).href;
  for (const existing of [home, url, home + 'goods/create/category', null]) {
    const reuse = existing === home || existing === url;
    const created = [], removed = [];
    const tab = { id: 7, windowId: 1, url: existing, status: 'complete' };
    const chromeApi = {
      tabs: {
        query: async () => existing ? [tab] : [],
        create: async opts => { created.push(opts); return { ...tab, id: 8, ...opts }; },
        get: async id => id === 7 ? tab : { ...tab, id, url: home },
        remove: async id => { removed.push(id); },
      },
      scripting: { executeScript: async ({ args }) => {
        assert.deepEqual(args, ['temu', { identityOnly: true, preferSellerHeader: true, expectedUrl: reuse ? existing : home }]);
        return [{ result: { status: 'ready', name: 'One' } }];
      } },
    };
    const result = await hostedSession('temu', { chromeApi, region: 'global', accountOnly: true, keep: true, timeout: 500 });
    assert.equal(result.name, 'One');
    assert.deepEqual(created, reuse ? [] : [{ url: home, active: false }]);
    assert.deepEqual(removed, []);
    await result.release();
    assert.deepEqual(removed, reuse ? [] : [8]);
  }
});
