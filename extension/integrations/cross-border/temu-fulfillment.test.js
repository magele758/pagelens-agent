import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { platformAccountRequest } from './platform-account-bridge.js';
import { fulfillmentStep, prepareTemuFulfillment } from './temu-fulfillment.js';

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
    option.onclick = () => { region.value = option.textContent; option.remove(); };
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
  assert.equal(phone.value, '4165550100');
  assert.equal(search.value, '12 Example Road');
});

test('missing origin option does not send phone or address into a default US form', async () => {
  const { step, doc } = fixture(warehouseForm, { warehouse: 'CD', country: 'CA', phone: '4165550100', address: '12 Example Road' });
  assert.equal(await step(true), 'unverified');
  assert.deepEqual(Array.from(doc.querySelectorAll('input'), n => n.value), ['CD', 'United States', '', '']);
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
