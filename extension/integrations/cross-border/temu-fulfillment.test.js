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
    assert.equal((await prepareTemuFulfillment(api, target, async () => {})).status, 'unverified');
  }
  assert.equal(sent, 0);
});

function fixture(html) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url: 'https://agentseller.temu.com/mmsos/shipping-address.html' });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 100 });
  const step = window.eval('(' + fulfillmentStep.toString() + ')');
  return { step: opened => step(window.location.href, 'warehouse', target.draft, opened), doc: window.document };
}
test('same-name warehouse prevents opening another form', async () => {
  const { step } = fixture('<button>创建发货仓库</button><table><tr><th>仓库名称</th></tr><tr><td>London</td></tr></table>');
  assert.equal(await step(false), 'duplicate');
});
test('prefill only the new form, retaining existing contact and leaving consent and submit untouched', async () => {
  const { step, doc } = fixture('<div data-testid="beast-core-form-item"><label>仓库名称</label><input></div>' +
    '<div data-testid="beast-core-form-item"><label>联系人</label><input value="original"></div>' +
    '<input type="checkbox"><button>提交</button>');
  let submitted = false;
  doc.querySelector('button').onclick = () => { submitted = true; };
  assert.equal(await step(true), 'review');
  assert.deepEqual([...doc.querySelectorAll('input')].map(n => n.value), ['London', 'original', 'on']);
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
