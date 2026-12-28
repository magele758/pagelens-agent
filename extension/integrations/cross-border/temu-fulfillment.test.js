import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { platformAccountRequest } from './platform-account-bridge.js';
import { readFulfillmentResources, fulfillmentStep, prepareTemuFulfillment } from './temu-fulfillment.js';

const target = { shopId: '123', shopName: 'Store', accountId: 'A', kind: 'warehouse',
  draft: { site: 'GB', warehouse: 'London', country: 'GB', contact: 'Example' } };
test('only accepts limited form fields, never a URL, consent, or submit directive', () => {
  const input = { ...target, action: 'temu-fulfillment-draft' };
  assert.deepEqual(platformAccountRequest(input).payload, target);
  for (const field of [{ url: 'https://example.org' }, { consent: true }, { template: 'a' },
    { submit: true }, { site: 'EU' }, { phone: '123\n4' }, { warehouse: '' }])
    assert.throws(() => platformAccountRequest({ ...input, draft: { ...target.draft, ...field } }));
  assert.throws(() => platformAccountRequest({ ...input, shopId: 'unknown' }));
});

test('a different seller or a regional login redirect never receives any draft fields', async () => {
  let sent = 0;
  for (const redirect of [true, false]) {
    const api = { tabs: { create: async ({ url }) => {
      assert.equal(url, 'https://agentseller-eu.temu.com/mmsos/shipping-address.html');
      return { id: 5, windowId: 4 };
    }, get: async () => ({ id: 5, windowId: 4, status: 'complete',
      url: 'https://agentseller-eu.temu.com/' + (redirect ? 'auth/authentication' : 'mmsos/shipping-address.html') }) },
    scripting: { executeScript: async ({ func }) => {
      if (func === fulfillmentStep) sent++;
      return [{ result: { status: 'ready', name: 'Store', shopId: '999' } }];
    } } };
    assert.equal((await prepareTemuFulfillment(api, target, async () => {})).status, redirect ? 'region-login' : 'region-shop');
  }
  assert.equal(sent, 0);
});

function fixture(html, draft = target.draft) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url: 'https://agentseller.temu.com/mmsos/shipping-address.html' });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 100 });
  const step = window.eval('(' + fulfillmentStep.toString() + ')');
  return { step: opened => step(window.location.href, 'warehouse', draft, opened), doc: window.document };
}
test('same-name warehouse prevents opening another form', async () => {
  const { step } = fixture('<button>创建发货仓库</button><table><tr><th>仓库名称</th></tr><tr><td>London</td></tr></table>');
  assert.equal(await step(false), 'duplicate');
});
test('prefill only the new form, retaining existing contact and leaving consent and submit untouched', async () => {
  const { step, doc } = fixture('<div data-testid="beast-core-form-item"><label>仓库名称</label><input></div>' +
    '<div data-testid="beast-core-form-item"><label>联系人</label><input value="original"></div>' +
    '<div data-testid="beast-core-form-item"><label>国家/地区</label><input data-testid="beast-core-select-htmlInput" value="United Kingdom"></div>' +
    '<input type="checkbox"><button>提交</button>');
  let submitted = false;
  doc.querySelector('button').onclick = () => { submitted = true; };
  assert.equal(await step(true), 'review');
  assert.deepEqual([...doc.querySelectorAll('input')].map(n => n.value), ['London', 'original', 'United Kingdom', 'on']);
  assert.equal(doc.querySelector('input[type=checkbox]').checked, false);
  assert.equal(submitted, false);
});

test('only prefill the exact warehouse and currency, leaving all other fields for review', async () => {
  const { window } = new JSDOM('<div data-testid="beast-core-form-item"><label>模板名称</label><input></div>' +
    '<div data-testid="beast-core-form-item"><label>发货仓库</label>\nCD\n<input data-testid="beast-core-select-htmlInput"></div>' +
    '<div data-testid="beast-core-form-item"><label>每单收费</label>\nCA$<input></div>' +
    '<div data-testid="beast-core-form-item"><label>额外收费</label>\nUS$<input></div>',
    { runScripts: 'outside-only', url: 'https://agentseller.temu.com/mmsos/shipping-templates-create.html' });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 100 });
  const fields = window.document.querySelectorAll('input');
  fields[1].onclick = () => window.document.body.insertAdjacentHTML('beforeend', '<li role="option">CD</li>');
  const run = window.eval('(' + fulfillmentStep.toString() + ')');
  assert.equal(await run(window.location.href, 'template',
    { template: 'Spring', warehouse: 'CD', fee: '3.20', extra: '0', currency: 'CAD' }, true), 'review');
  assert.equal(fields[0].value, 'Spring');
  assert.equal(fields[2].value, '3.20');
  assert.equal(fields[3].value, '');
});

const warehouseForm = ['仓库名称', '国家/地区', '联系方式', '地址搜索'].map((label, i) =>
  '<div data-testid="beast-core-form-item"><label>' + label + '</label><input ' +
  (i === 1 ? 'data-testid="beast-core-select-htmlInput" value="United States"' : i === 3 ? 'placeholder="通过街道、地址进行搜索"' : '') +
  '></div>').join('');

test('matches a Chinese origin against English options and types a masked phone digit by digit', async () => {
  const { step, doc } = fixture(warehouseForm, { warehouse: 'CD', country: '加拿大', site: 'GB', phone: '4165550100', address: '12 Example Road' });
  const [, region, phone, search] = doc.querySelectorAll('input');
  region.onclick = () => {
    const option = doc.createElement('li');
    option.setAttribute('role', 'option');
    option.textContent = 'Canada';
    option.onclick = () => {
      region.value = option.textContent;
      const name = doc.querySelector('input');
      name.replaceWith(doc.createElement('input'));
      option.remove();
    };
    doc.body.append(option);
  };
  doc.execCommand = (command, _, value) => {
    assert.equal(command, 'insertText');
    if (doc.activeElement === phone) assert.match(value, /^\d$/u);
    doc.activeElement.value += value;
    return true;
  };
  assert.equal(await step(true), 'review');
  assert.equal(region.value, 'Canada');
  assert.equal(doc.querySelector('input').value, 'CD');
  assert.equal(phone.value, '4165550100');
  assert.equal(search.value, '12 Example Road');
});

test('missing origin option does not send phone or address into a default US form', async () => {
  const { step, doc } = fixture(warehouseForm, { warehouse: 'CD', country: 'CA', phone: '4165550100', address: '12 Example Road' });
  assert.equal(await step(true), 'unverified');
  assert.deepEqual(Array.from(doc.querySelectorAll('input'), n => n.value), ['', 'United States', '', '']);
});

import { routeFulfillment } from './fulfillment-route.js';

function relayFixture() {
  const scope = { tenantId: 'tenant', userId: 'user', identify: '1', edition: '0-6' };
  const rule = { relayId: 'local', browserIds: ['regular', 'incognito'],
    capabilities: [{ kind: 'cross_border', id: 'temu_shop_probe' }] };
  const seller = { shopName: 'Store B', shopId: '72' };
  const regular = { shopName: 'Store A', shopId: '71', status: 'logged-in', platformId: 'temu' };
  const privateRunner = { status: async () => ({ online: true, deviceId: 'incognito' }),
    withShop: async (owner, id, run) => {
      assert.deepEqual(owner, scope);
      assert.equal(id, 'incognito');
      return run('private-api', async () => seller);
    } };
  const probe = { action: 'temu-fulfillment-shop', botId: 'bot1', shopName: 'Store B', windowMode: '' };
  const options = { scope, privateRunner, api: 'regular-api', check: async () => {},
    primary: { getStatus: async () => ({ enabled: true, authenticated: true, scope, relayId: 'local',
      deviceId: 'regular', baseUrl: 'https://gateway.example' }) },
    identity: async () => scope, normal: async () => ({ current: regular }),
    request: async url => {
      assert.equal(url, 'https://gateway.example/api/bots/bot1/browser-connector');
      return Response.json({ binding: { mode: 'selected', relays: [rule] } });
    },
    prepare: async (api, payload, check) => { await check(); return api; },
  };
  const send = input => routeFulfillment({ ...options, ...platformAccountRequest(input) });
  return { options, rule, seller, regular, probe, send };
}

test('named fulfillment pins the unique authorized shop through recheck, view and draft', async () => {
  const { send, probe, seller } = relayFixture();
  const { route, windowMode } = await send(probe);
  assert.equal(windowMode, 'private');
  assert.equal((await send({ ...probe, shopName: 'Store A' })).windowMode, 'normal');
  const recheck = { action: probe.action, route, windowMode, ...seller };
  assert.deepEqual((await send(recheck)).route, route);
  const draft = { ...target, ...seller, action: 'temu-fulfillment-draft', route, accountId: '' };
  assert.equal(await send(draft), 'private-api');
  const view = { ...draft, viewOnly: true, draft: { site: 'GB' } };
  assert.equal(await send(view), 'private-api');
  assert.throws(() => send({ ...view, draft: { site: ['GB'] } }));
  assert.throws(() => send({ ...view, draft: draft.draft }));
  assert.throws(() => send({ ...probe, botId: '..' }));
  seller.shopId = '73';
  await assert.rejects(send(recheck));
  await assert.rejects(send(draft));
});

test('wrong window, missing or ambiguous shop, changed binding and foreign owner fail closed', async () => {
  const { send, probe, regular, seller, options, rule } = relayFixture();
  const { route } = await send(probe);
  await assert.rejects(send({ ...probe, windowMode: 'normal' }));
  await assert.rejects(send({ ...probe, shopName: 'Unknown' }));
  regular.shopName = seller.shopName;
  await assert.rejects(send(probe));
  const draft = { ...target, ...seller, action: 'temu-fulfillment-draft', route, accountId: '' };
  rule.browserIds = ['regular'];
  await assert.rejects(send(draft));
  rule.capabilities = [];
  await assert.rejects(send(probe));
  rule.capabilities = [{ kind: 'cross_border', id: 'temu_shop_probe' }];
  options.identity = async () => ({ ...options.scope, userId: 'other' });
  await assert.rejects(send(probe));
});

test('regional sign-in resumes the same US tab, checks the mall and never loops or follows a foreign redirect', async () => {
  const base = 'https://agentseller-us.temu.com';
  const path = '/mmsos/shipping-address.html';
  for (const [dest, id, expected] of [['/', '123', 'view'], [path, '999', 'region-shop'],
    ['/auth/authentication', '123', 'region-login'], ['https://example.org/', '123', 'region-login']]) {
    const page = { id: 6, windowId: 2, status: 'complete', incognito: false, url: base + '/auth/authentication' };
    let calls = 0;
    const api = {
      tabs: { create: async () => page, get: async () => ({ ...page }),
        update: async (tab, change) => {
          assert.equal(tab, page.id);
          assert.equal(change.url, base + path);
          page.url = change.url;
        } },
      scripting: { executeScript: async ({ func }) => {
        assert.notEqual(func, fulfillmentStep);
        return [{ result: func.name === 'inspectHostedSellerPage' ? { status: 'ready', name: 'Store', shopId: id } : 'clear' }];
      } },
    };
    const result = await prepareTemuFulfillment(api, { ...target, viewOnly: true, draft: { site: 'US' } },
      async () => {}, async (region, source) => {
        calls++;
        assert.equal(region, 'us');
        assert.equal(source.id, page.id);
        page.url = new URL(dest, base).href;
        return { ...page };
      });
    assert.equal(calls, 1);
    assert.equal(result.status, expected);
  }
});

test('US warehouse handles a formatted phone and binds an exact city and zip before filling street', async () => {
  const item = (label, html) => '<div data-testid="beast-core-form-item"><label>' + label + '</label>' + html + '</div>';
  const { step, doc } = fixture(warehouseForm + item('地址邮编', '<input id="zip">') +
    item('省州/城市', '<input id="city">') + item('街道/门牌号', '<textarea></textarea>') +
    '<input type="checkbox">', { warehouse: 'US stock', country: 'US', phone: '+1(202)555-0123',
      address: '12 Example Street, Seattle, Washington 98101, United States' });
  const zip = doc.querySelector('#zip');
  doc.execCommand = (_, __, digit) => {
    doc.activeElement.value += digit;
    if (doc.activeElement === zip) {
      const option = doc.createElement('li');
      option.setAttribute('role', 'option');
      option.textContent = '98101, Washington, Seattle';
      option.onclick = () => { doc.querySelector('#city').value = 'Washington / Seattle'; };
      doc.body.append(option);
    }
    return true;
  };
  assert.equal(await step(true), 'review');
  assert.equal(doc.querySelectorAll('input')[2].value, '2025550123');
  assert.equal(zip.value, '98101');
  assert.equal(doc.querySelector('textarea').value, '12 Example Street');
  assert.equal(doc.querySelector('[type=checkbox]').checked, false);
});

test('UK warehouse binds the exact postcode, county and town and keeps the building name', async () => {
  const { step, doc } = fixture(warehouseForm.replace('United States', 'United Kingdom') +
    '<div data-testid="beast-core-form-item"><label>地址邮编</label><input id="zip"></div>' +
    '<div data-testid="beast-core-form-item"><label>省州/城市</label><input id="city"></div>' +
    '<div data-testid="beast-core-form-item"><label>街道/门牌号</label><textarea></textarea></div>', {
      warehouse: 'Example stock', country: '英国', address: 'Unit B, 12 Example Road, Leeds, West Yorkshire, ls11aa, United Kingdom',
    });
  const zip = doc.querySelector('#zip');
  doc.hasFocus = () => false;
  doc.execCommand = (_, __, value) => {
    assert.equal(doc.activeElement, zip);
    assert.equal(value, 'LS1 1AA');
    // Temu in a background window only shows the postcode after selection.
    zip.value = '';
    for (const town of ['Other town', 'Leeds']) {
      const option = doc.createElement('li');
      option.setAttribute('role', 'option');
      option.textContent = 'LS1 1AA, West Yorkshire, ' + town;
      option.onclick = () => {
        zip.value = value;
        doc.querySelector('#city').value = 'West Yorkshire / ' + town;
      };
      doc.body.append(option);
    }
    return true;
  };
  assert.equal(await step(true), 'review');
  assert.equal(zip.value, 'LS1 1AA');
  assert.equal(doc.querySelector('#city').value, 'West Yorkshire / Leeds');
  assert.equal(doc.querySelector('textarea').value, 'Unit B, 12 Example Road');
});

test('mismatched country calling code stops before entering a number', async () => {
  const { step, doc } = fixture(warehouseForm, { warehouse:'US', country:'美国', phone:'+44 7700900123' });
  assert.equal(await step(true), 'invalid-phone');
  assert.equal(doc.querySelectorAll('input')[2].value, '');
});

test('login recovery proves this Bot can use the regular window without asserting a seller', async () => {
  const { send, probe, rule, regular } = relayFixture();
  regular.status = 'signed-out';
  const verify = { ...probe, shopName: '', windowMode: 'normal', verifyWindow: true };
  const proof = await send(verify);
  assert.equal(proof.route.deviceId, 'regular');
  assert.equal(proof.current, undefined);
  assert.throws(() => send({ ...verify, windowMode: 'private' }));
  assert.throws(() => send({ ...verify, shopName: 'Store A' }));
  rule.browserIds = ['incognito'];
  await assert.rejects(send(verify));
});

test('a regional redirect to the account home restores only a unique verified target and returns to shipping', async () => {
  const base = 'https://agentseller-us.temu.com';
  const shipping = base + '/mmsos/shipping-address.html';
  for (const verified of [true, false]) {
    const page = { id: 6, windowId: 2, status: 'complete', incognito: false, url: base + '/' };
    let current = { shopId: '456', name: 'Other' };
    let switches = 0;
    const api = {
      tabs: { create: async () => ({ ...page }), get: async () => ({ ...page }),
        update: async (id, change) => {
          assert.equal(id, page.id);
          assert.equal(change.url, shipping);
          assert.equal(current.shopId, '123');
          page.url = change.url;
        } },
      scripting: { executeScript: async ({ func, args }) => {
        let result;
        if (func.name === 'inspectHostedSellerPage') result = { status: 'ready', ...current };
        else if (func.name === 'fetchSellerAccountShops') result = { shopId: current.shopId,
          shops: [{ shopName: 'Store', shopId: verified ? '123' : '789' }, { shopName: 'Other', shopId: '456' }] };
        else if (func.name === 'inspectShopMenu') {
          switches++;
          assert.equal(args[2], 'Store');
          current = { shopId: '123', name: 'Store' };
          result = [];
        } else {
          assert.notEqual(func, fulfillmentStep);
          result = 'clear';
        }
        return [{ result, documentId: 'home', frameId: 0 }];
      } },
    };
    const outcome = await prepareTemuFulfillment(api, { ...target, viewOnly: true, draft: { site: 'US' } }, async () => {});
    assert.equal(outcome.status, verified ? 'view' : 'region-shop');
    assert.equal(switches, verified ? 1 : 0);
  }
});

test('read-only fulfillment sync returns eligible resource IDs and defaults without contacts', () => {
  const input = { ...target, action: 'temu-fulfillment-draft', draft: { site: 'GB' }, syncOnly: true };
  assert.equal(platformAccountRequest(input).payload.syncOnly, true);
  assert.throws(() => platformAccountRequest({ ...input, draft: target.draft }));
  assert.throws(() => platformAccountRequest({ ...input, viewOnly: true }));
  const { window } = new JSDOM(`<div class="TB_innerMiddle_hash"><table><thead><tr><th>仓库ID</th><th>仓库名称</th><th>详细地址</th><th>操作</th></tr></thead></table><table>
    <tbody><tr><td>WH-01234<span>默认</span></td><td>Home</td><td>Private, United Kingdom</td><td>编辑</td></tr>
    <tr><td>WH-4</td><td>Closed</td><td>英国</td><td>无法用于发货</td></tr>
    <tr><td>WH-5</td><td>Abroad</td><td>德国</td><td>设为默认</td></tr></tbody></table></div>
    <table><thead><tr><th>模板id</th><th>模板名称</th><th>发货仓库</th><th>生效国家/地区</th><th>收费方式</th></tr></thead>
    <tbody><tr><td>HFT-01234567890123456789</td><td>Ship</td><td>Home</td><td>英国</td><td>按商品重量收费</td></tr></tbody></table>`,
    { runScripts: 'outside-only' });
  window.HTMLElement.prototype.getClientRects = () => [{}];
  const read = window.eval('(' + readFulfillmentResources.toString() + ')');
  assert.deepEqual(JSON.parse(JSON.stringify(read(window.location.href, 'warehouse', ['GB','DE']))),
    [{ site:'GB', id: 'WH-01234', name: 'Home', isDefault: true },
      { site:'DE', id:'WH-5', name:'Abroad', isDefault:false }]);
  assert.deepEqual(JSON.parse(JSON.stringify(read(window.location.href, 'template', ['GB','DE']))),
    [{ site:'GB', id: 'HFT-01234567890123456789', name: 'Ship', warehouseName: 'Home', isDefault: false }]);
  window.close();
});
