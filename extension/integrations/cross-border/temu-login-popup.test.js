import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { operateSellerLogin, recoverTemuSession } from './temu-login-popup.js';

const origin = 'https://seller.kuajingmaihuo.com';
const path = '/settle/seller-login';
const fields = { phone: '12345678901', password: 'fixture-password' };
const consent = `<label>
  <input type="checkbox" class="CBX_input_original">
  <span>您授权您的账号ID和店铺名称在卖家中心各板块共享，并已阅读并同意</span>
  <span><button type="button" data-tracking-id="74lCpNsoqxETeslA">《账号使用须知》</button>
  <button type="button" data-tracking-id="yKWtdXqr4RaV5O_f">《隐私政策》</button></span>
</label>`;

function fixture({ terms = consent, additional = '', url = origin + path } = {}) {
  const dom = new JSDOM(`<form>
    <div class="mobile-number-input_prefix__value"><span class="ST_head_code">+86</span></div>
    <input type="tel" placeholder="手机号" value="${fields.phone}">
    <input type="password" value="${fields.password}">
    ${terms}
    <button data-submit type="button">授权登录</button>
  </form>${additional}`, { url, runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  window.Element.prototype.getClientRects = function () { return this.hidden ? [] : [1]; };
  let clicks = 0;
  document.querySelector('[data-submit]').addEventListener('click', () => { clicks++; });
  const operate = window.eval('(' + operateSellerLogin.toString() + ')');
  return {
    document, dom,
    get submitted() { return clicks; },
    get agreed() { return document.querySelector('input[type="checkbox"]')?.checked; },
    run: (action, deadline) => operate(origin, path, action, '+86', fields, deadline),
  };
}

test('approves the known visible authorization only with an unexpired grant', async () => {
  const page = fixture();
  try {
    assert.equal((await page.run('approve')).state, 'agreement-review');
    assert.equal((await page.run('approve', Date.now() - 1)).state, 'agreement-review');
    assert.equal(page.agreed, false);
    assert.equal((await page.run('approve', Date.now() + 10000)).state, 'agreement-checked');
    assert.equal(page.agreed, true);
    assert.equal(page.submitted, 0);
    assert.equal((await page.run('submit', Date.now() + 10000)).state, 'submitted');
    assert.equal(page.submitted, 1);
  } finally { page.dom.window.close(); }
});

test('submits saved credentials on normal forms and leaves a newly required official agreement to the user', async () => {
  const normal = fixture({ terms: '<label><input type="checkbox">记住我</label>' });
  const changed = fixture({ terms: '<label><input type="checkbox">同意新版服务协议</label>' });
  try {
    assert.equal((await normal.run('submit')).state, 'submitted');
    assert.equal(normal.agreed, false);
    assert.equal(normal.submitted, 1);
    assert.equal((await changed.run('submit')).state, 'agreement');
    assert.equal((await changed.run('approve', Date.now() + 10000)).state, 'agreement-review');
    assert.equal(changed.agreed, false);
    const box = changed.document.querySelector('input[type="checkbox"]');
    box.click();
    assert.equal((await changed.run('submit')).state, 'submitted');
    assert.equal(changed.submitted, 1);
  } finally {
    normal.dom.window.close();
    changed.dom.window.close();
  }
});

test('selects +852 through a nested country selector and fills only the saved local phone', async () => {
  const page = fixture();
  try {
    const { document } = page;
    const prefix = document.querySelector('[class*="mobile-number-input_prefix"]');
    prefix.innerHTML = '<div data-testid="beast-core-select-header" class="ST_head_example"><span class="ST_head_code">+86</span></div>';
    const header = prefix.firstElementChild;
    header.addEventListener('click', () => {
      prefix.insertAdjacentHTML('afterend', '<ul class="ST_dropdownPanel_example"><li role="option">中国香港 +852</li></ul>');
      document.querySelector('[role="option"]').addEventListener('click', () => {
        header.firstElementChild.textContent = '+852';
        document.querySelector('[role="option"]').closest('ul').remove();
      });
    }, { once: true });
    const operate = page.dom.window.eval('(' + operateSellerLogin.toString() + ')');
    const saved = { ...fields, phone: '87654321' };
    const action = operation => operate(origin, path, operation, '+852', saved);
    assert.equal((await action('open-region')).state, 'region-open');
    assert.equal((await action('pick-region')).state, 'region-picked');
    assert.equal((await action('fill')).state, 'filled');
    assert.equal(document.querySelector('[type="tel"]').value, saved.phone);
    assert.equal((await action('submit')).state, 'agreement');
    assert.equal(page.agreed, false);
  } finally { page.dom.window.close(); }
});

test('declines changes to the statement or controls, duplicated terms, or another origin', async () => {
  const deadline = Date.now() + 10000;
  for (const options of [
    { terms: consent.replace('在卖家中心各板块共享', '与其他服务共享') },
    { terms: consent.replace('74lCpNsoqxETeslA', 'another-revision') },
    { terms: consent + consent },
    { terms: consent.replace('<button type="button"', '<button href="https://example.com/terms" type="button"') },
    { url: 'https://example.com' + path },
  ]) {
    const page = fixture(options);
    try {
      assert.notEqual((await page.run('approve', deadline)).state, 'agreement-checked');
      assert.equal(page.agreed, false);
      assert.equal(page.submitted, 0);
    } finally { page.dom.window.close(); }
  }
});

test('verifies the controls again before submitting and pauses at security prompts', async () => {
  const deadline = Date.now() + 10000;
  const page = fixture();
  try {
    assert.equal((await page.run('approve', deadline)).state, 'agreement-checked');
    const notice = page.document.querySelector('[data-tracking-id="74lCpNsoqxETeslA"]');
    notice.setAttribute('data-tracking-id', 'changed-at-submit');
    assert.equal((await page.run('submit', deadline)).state, 'agreement-review');
    assert.equal(page.submitted, 0);
    notice.setAttribute('data-tracking-id', '74lCpNsoqxETeslA');
    page.document.body.append(Object.assign(page.document.createElement('p'), { textContent: '当前操作存在风险' }));
    assert.equal((await page.run('submit', deadline)).state, 'verification');
    assert.equal(page.submitted, 0);
  } finally { page.dom.window.close(); }

  const verification = fixture({ additional: '<input autocomplete="one-time-code">' });
  try {
    assert.equal((await verification.run('approve', deadline)).state, 'verification');
    assert.equal(verification.agreed, false);
  } finally { verification.dom.window.close(); }
});

test('background recovery follows the official popup from about:blank and pins submission to its document', async () => {
  const source = { id: 1, windowId: 4, url: 'https://agentseller.temu.com/auth/authentication' };
  const popup = { id: 2, windowId: 4, openerTabId: 1, url: origin + path };
  const documentId = 'official-popup-document';
  const actions = [];
  let credentialLogins = 0;
  let observed;
  let agreed = false;
  const api = {
    webNavigation: { onCreatedNavigationTarget: {
      addListener: listener => { observed = listener; },
      removeListener: listener => { assert.equal(listener, observed); },
    } },
    tabs: {
      async create({ active }) { assert.equal(active, false); return source; },
      async get(id) { return id === source.id ? { ...source } : popup; },
      async update() { assert.fail('Background login requested tab focus'); },
    },
    windows: { async update() { assert.fail('Background login requested window focus'); } },
    scripting: {
      async executeScript({ target, func, args }) {
        const reply = result => [{ frameId: 0, documentId, result }];
        if (func.name === 'openSellerCenter') {
          observed({ sourceTabId: source.id, sourceFrameId: 1, tabId: 3, url: popup.url });
          observed({ sourceTabId: source.id, sourceFrameId: 0, tabId: 4, url: 'https://unrelated.test' + path });
          observed({ sourceTabId: source.id, sourceFrameId: 0, tabId: popup.id, url: 'about:blank' });
          return reply(true);
        }
        if (func.name === 'inspectHostedSellerPage') return reply({ status: 'ready' });
        assert.equal(target.tabId, popup.id);
        const action = args[2];
        if (action === 'inspect') return reply({ state: 'form', countryMatches: true, agreed,
          hasAgreement: true, matchesApproval: true, canSubmit: agreed });
        actions.push(action);
        assert.deepEqual(target.documentIds, [documentId]);
        if (action === 'fill') return reply({ state: 'filled' });
        assert.ok(args[5] > Date.now());
        if (action === 'approve') {
          agreed = true;
          return reply({ state: 'agreement-checked' });
        }
        assert.equal(action, 'submit');
        source.url = 'https://agentseller.temu.com/goods/list';
        return reply({ state: 'submitted' });
      },
    },
  };
  const result = await recoverTemuSession({ ...fields, countryCode: '+86' }, {
    api, signal: AbortSignal.timeout(3000), approvedOfficialLogin: true,
    onCredentialLogin() { credentialLogins++; },
  });
  assert.equal(result.url, source.url);
  assert.deepEqual(actions, ['fill', 'approve', 'submit']);
  assert.equal(credentialLogins, 1);
});
