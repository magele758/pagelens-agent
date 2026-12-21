import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { loginTemuFromSource, operateSellerLogin, recoverTemuSession, TEMU_LOGIN_AGREEMENT_REVISION } from './temu-login-popup.js';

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
    get agreed() { return document.querySelector('input[type="checkbox"]').checked; },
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

test('background recovery pins authorization and submission to the same official popup document', async () => {
  const source = { id: 1, windowId: 4, url: 'https://agentseller.temu.com/auth/authentication' };
  const popup = { id: 2, windowId: 5, openerTabId: 1, url: origin + path };
  const documentId = 'official-popup-document';
  const actions = [];
  const closed = [];
  let observed;
  let agreed = false;
  const api = {
    webNavigation: { onCreatedNavigationTarget: {
      addListener: (listener) => {
        observed = listener;
      },
      removeListener: listener => { assert.equal(listener, observed); },
    } },
    tabs: {
      async remove(id) { closed.push(id); },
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
          observed({ sourceTabId: source.id, sourceFrameId: 0, tabId: popup.id, url: popup.url });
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
  let approvedCallback = 0;
  const result = await recoverTemuSession({ ...fields, countryCode: '+86' }, {
    api, signal: AbortSignal.timeout(3000), onOfficialApproval: () => { approvedCallback++; },
  });
  assert.equal(result.url, source.url);
  assert.deepEqual(closed, [popup.id]);
  assert.deepEqual(actions, ['fill', 'approve', 'submit']);
  assert.equal(approvedCallback, 1);
});

test('US authentication selects the China merchant link and accepts a verified home without reopening the catalog', async () => {
  const base = 'https://agentseller-us.temu.com';
  const tab = { id: 42, status: 'complete', url: base + '/auth/authentication?redirectUrl=random' };
  const dom = new JSDOM('<h2>商家中心</h2><div><span>中国地区</span><div><button>商家中心 ›</button></div></div>',
    { url: tab.url, runScripts: 'outside-only' });
  const { document } = dom.window;
  dom.window.Element.prototype.getClientRects = () => [{}];
  document.querySelector('button').onclick = () => {
    tab.url = base + '/';
    dom.reconfigure({ url: tab.url });
    document.body.innerHTML = '<header><span class="account-info_mallInfo__sample">Test Shop</span></header>';
  };
  try {
    const api = {
      tabs: { get: async () => tab },
      webNavigation: { onCreatedNavigationTarget: { addListener() {}, removeListener() {} } },
      scripting: { executeScript: async ({ func, args }) =>
        [{ frameId: 0, result: dom.window.eval(`(${func})`)(...args) }] },
    };
    const ready = await loginTemuFromSource(tab, { ssoOnly: true }, {
      api, region: 'us', targetPath: '/', signal: AbortSignal.timeout(2800),
    });
    assert.equal(ready.id, tab.id);
    assert.equal(ready.url, base + '/');
  } finally { dom.window.close(); }
});

test('opens the official merchant window with browser clicks pinned to the original auth document', async t => {
  for (const scenario of ['normal', 'obscured', 'navigating', 'replaced', 'attach-denied', 'retry']) {
    await t.test(scenario, async () => {
      const base = 'https://agentseller-us.temu.com';
      const source = { id: 7, windowId: 2, active: false, url: base + '/auth/authentication?redirectUrl=random' };
      const dom = new JSDOM('<h2>商家中心</h2><div class="authentication_goto__abc"><span>商家中心</span></div>',
        { url: source.url, runScripts: 'outside-only' });
      const { document } = dom.window;
      const link = document.querySelector('div');
      let leases = 0;
      let released = 0;
      let scriptClicks = 0;
      const events = [];
      const controller = new AbortController();
      const complete = () => { source.url = base + '/'; };
      link.onclick = () => { scriptClicks++; complete(); };
      link.getClientRects = () => [{}];
      link.scrollIntoView = () => {};
      link.getBoundingClientRect = () => ({ left: 100, top: leases ? 80 : 40, width: 60, height: 20 });
      document.elementFromPoint = () => leases && scenario === 'obscured' ? document.body : link.firstChild;
      const api = {
        tabs: {
          get: async () => ({ ...source }),
          async update(id, changes) {
            assert.equal(id, source.id);
            assert.deepEqual(changes, { active: true });
            source.active = true;
          },
        },
        windows: { async update(id, changes) {
          assert.equal(id, source.windowId);
          assert.deepEqual(changes, { focused: true });
        } },
        webNavigation: { onCreatedNavigationTarget: { addListener() {}, removeListener() {} } },
        scripting: { executeScript: async ({ target, func, args }) => {
          if (func.name === 'inspectHostedSellerPage') return [{ frameId: 0, result: { status: 'ready' } }];
          if (leases > released || scenario === 'attach-denied' && leases) assert.deepEqual(target.documentIds, ['auth']);
          const documentId = leases && scenario === 'replaced' ? 'other' : 'auth';
          return [{ frameId: 0, documentId, result: dom.window.eval(`(${func})`)(...args) }];
        } },
      };
      const cdp = {
        async acquire(id) {
          assert.equal(id, source.id);
          assert.equal(source.active, true);
          leases++;
          if (scenario === 'attach-denied') throw Error('busy');
          if (scenario === 'navigating') source.pendingUrl = 'https://unrelated.test/';
          return { release() {
            released++;
            if (!['normal', 'retry'].includes(scenario)) controller.abort();
          } };
        },
        async send(id, method, input) {
          events.push([id, method, input.type, input.x, input.y, input.buttons]);
          if (input.type === 'mouseReleased' && (scenario !== 'retry' || leases === 2)) complete();
        },
      };
      try {
        const ready = loginTemuFromSource(source, { ssoOnly: true }, {
          api, cdp, region: 'us', targetPath: '/', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]),
        });
        if (['normal', 'attach-denied', 'retry'].includes(scenario)) assert.equal((await ready).id, source.id);
        else await assert.rejects(ready, { name: 'AbortError' });
        const expected = scenario === 'retry' ? 2 : 1;
        assert.equal(leases, expected);
        assert.equal(released, scenario === 'attach-denied' ? 0 : expected);
        assert.equal(scriptClicks, scenario === 'attach-denied' ? 1 : 0);
        const pair = [
          [7, 'Input.dispatchMouseEvent', 'mousePressed', 130, 90, 1],
          [7, 'Input.dispatchMouseEvent', 'mouseReleased', 130, 90, 0],
        ];
        assert.deepEqual(events, scenario === 'normal' ? pair : scenario === 'retry' ? pair.concat(pair) : []);
      } finally { dom.window.close(); }
    });
  }
});
