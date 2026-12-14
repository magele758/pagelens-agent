import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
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
    assert.deepEqual(Array.from(await inspect(url, 'One')), names);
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
    window.fetch = async () => ({ ok: true, json: async () => ({ success: true,
      result: { mallList: [rows[0]], companyList: [{ malInfoList: rows }] } }) });
    const read = window.eval('(' + fetchSellerAccountShops.toString() + ')');
    const result = await read(url, 'One');
    assert.equal(result.shops.length, 2);
    assert.equal(result.shopId, '11');
    rows.push({ mallId: 22, mallName: 'Three' });
    assert.equal(await read(url, 'One'), null);
  } finally { window.close(); }
});
