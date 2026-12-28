import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { readTemuTrafficPage } from '../traffic-page.js';
import { readHostedTemuTraffic, temuTrafficPage } from '../traffic-runtime.js';

function fixture() {
  const html = `<header class="_Wrz4-O9w">Sample Shop A</header><article>
    <section><span>快速筛选</span><button id="pending" aria-pressed="false"><span>流量加速器待开启</span></button>
      <button>流量加速中</button><button>Max模式待开启</button><button>商品流量待优化</button></section>
    <button id="start" type="button" disabled>批量开启流量加速器</button>
    <table><thead><tr><th>商品信息</th><th>商品优化方式</th><th>操作</th></tr></thead>
      <tbody><tr><td colspan="3">暂无数据</td></tr></tbody></table>
    <nav data-testid="beast-core-pagination"><span>共有 0 条</span><span>每页</span></nav>
  </article>`;
  const { window } = new JSDOM(html, { url: temuTrafficPage, runScripts: 'outside-only' });
  const { document } = window;
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  const run = (action, options) => window.eval(`(${readTemuTrafficPage.toString()})`)({
    url: temuTrafficPage, account: 'Sample Shop A', action, ...options,
  });
  document.querySelector('#pending').onclick = event => event.currentTarget.setAttribute('aria-pressed', 'true');
  return { document, run };
}

test('opens the native read-only filter and requires both zero total and an empty-table marker', () => {
  const { document, run } = fixture();
  let starts = 0;
  document.querySelector('#start').onclick = () => starts++;
  assert.equal(run('select-pending', { account: 'Other' }).ok, false);
  assert.equal(run('read').ok, false);
  assert.equal(run('select-pending').ok, true);
  assert.equal(run('read').empty, true);
  document.querySelector('td').textContent = '正在加载';
  assert.equal(run('read').ok, false);
  assert.equal(run('submit').ok, false);
  assert.equal(starts, 0);
});

test('the browser runtime waits for a stable empty list and skips an unnecessary inventory scan', async () => {
  let ms = 0;
  let read = 0;
  const api = { tabs: { update: async (_id, change) => { assert.equal(change.url, temuTrafficPage); },
    get: async () => ({ url: temuTrafficPage, status: 'complete' }) }, scripting: {
      executeScript: async ({ args: [{ account, action }] }) => {
        assert.equal(account, 'Sample Shop A');
        assert.equal(action, ms === 0 ? 'select-pending' : 'read');
        if (action === 'read') read++;
        return [{ frameId: 0, result: { ok: true, total: 0, empty: true, variants: [], offers: [] } }];
      },
    } };
  const out = await readHostedTemuTraffic({ tabId: 2, seller: { name: 'Sample Shop A' }, site: 'UK' }, {
    api, now: () => ms, pause: async (_signal, time) => { ms += time; }, inventory: () => assert.fail('unexpected inventory scan'),
  });
  assert.equal(out.data.status, 'empty');
  assert.equal(out.data.candidateCount, 0);
  assert.ok(read > 5);
  assert.match(out.issues[0], /全球商品流量页/);
});

test('detects a Beast selected chip or native checkbox, never the neighbouring selection', () => {
  const { document, run } = fixture();
  const chip = document.querySelector('#pending');
  chip.removeAttribute('aria-pressed');
  chip.nextElementSibling.className = 'filter_active_34';
  assert.equal(run('read').ok, false);
  chip.className = 'filter_selected_34';
  assert.equal(run('read').empty, true);
  chip.className = 'inactive';
  chip.insertAdjacentHTML('beforeend', '<input type="checkbox" checked>');
  assert.equal(run('read').empty, true);
});

test('recognizes an idle filtered empty table without pagination, never a stale or busy result', () => {
  const { document, run } = fixture();
  document.querySelector('nav').remove();
  assert.equal(run('read').ok, false);
  run('select-pending');
  assert.equal(run('read').empty, true);
  const table = document.querySelector('table');
  table.setAttribute('aria-busy', 'true');
  assert.equal(run('read').ok, false);
  table.removeAttribute('aria-busy');
  table.tBodies[0].insertRow().insertCell().textContent = 'SPU ID: 123456';
  assert.equal(run('read').ok, false);
});

test('a CSS-only selected filter must show the corner tick as well as the active border', () => {
  const { document, run } = fixture();
  const chip = document.querySelector('#pending');
  chip.removeAttribute('aria-pressed');
  chip.style.border = '1px solid rgb(255, 108, 0)';
  chip.getBoundingClientRect = () => ({ right:220, top:10 });
  assert.equal(run('read').ok, false);
  const tick = document.createElement('i');
  chip.append(tick);
  tick.getBoundingClientRect = () => ({ right:218, top:11, width:12, height:12 });
  assert.equal(run('read').empty, true);
});
