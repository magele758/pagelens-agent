import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { paintTaskIndicator, withTaskIndicator } from './task-indicator.js';

test('indicators follow owned tabs, navigation and focus changes, then clean up on failure', async () => {
  const listeners = new Set();
  const onUpdated = { addListener: cb => listeners.add(cb), removeListener: cb => listeners.delete(cb) };
  const calls = [];
  const api = {
    tabs: { onUpdated, create: async () => ({ id: 7 }), update: async id => ({ id }) },
    windows: { create: async () => ({ tabs: [{ id: 9 }] }) },
    scripting: { async executeScript({ target, args }) { calls.push([target.tabId, ...args.slice(1)]); } },
  };
  await assert.rejects(withTaskIndicator(api, '读取库存', async scoped => {
    await scoped.tabs.create({ active: false });
    for (const cb of listeners) {
      cb(10, { status: 'complete' });
      cb(7, { status: 'complete' });
    }
    await scoped.tabs.update(7, { active: true });
    await scoped.windows.create({ focused: true });
    throw Error('test failure');
  }), /test failure/);
  assert.deepEqual(calls, [[7,'读取库存',false], [7,'读取库存',false], [7,'读取库存',true],
    [9,'读取库存',true], [7,null,true], [9,null,true]]);
  assert.equal(listeners.size, 0);
});

test('the centered notice uses the extension logo and leaves seller content untouched', () => {
  const dom = new JSDOM('<main>商品列表</main>', { url: 'https://agentseller.temu.com/goods/list', runScripts: 'outside-only' });
  try {
    const { document, Element } = dom.window;
    const attach = Element.prototype.attachShadow;
    let root;
    Element.prototype.attachShadow = function (options) { return root = attach.call(this, options); };
    const paint = dom.window.eval(`(${paintTaskIndicator})`);
    paint('one', '同步商品与订单', true);
    const logo = readFileSync(new URL('../../icons/logo.svg', import.meta.url), 'utf8');
    assert.ok(paintTaskIndicator.toString().includes(logo.trim()));
    assert.ok(root.querySelector('.notice svg'));
    assert.match(root.querySelector('style').textContent, /top:50%; left:50%; transform:translate\(-50%,-50%\)/);
    assert.equal(root.host.style.pointerEvents, 'none');
    assert.equal(document.body.textContent, '商品列表');
    assert.match(root.querySelector('.notice').textContent, /请保持前台/);
    assert.equal(root.querySelectorAll('.dots[aria-hidden="true"] i').length, 3);
    const warning = { title: 'Temu 自动登录已超过 20 秒', hint: '请点击「商家中心」继续登录' };
    paint('login', '登录 Temu', false, warning);
    paint('one', '同步商品与订单', true);
    assert.equal(root.querySelector('.notice.warn span').textContent, warning.title);
    assert.equal(root.querySelector('small').textContent, warning.hint);
    paint('login', null);
    assert.equal(root.querySelector('.notice.warn'), null);
    assert.match(root.querySelector('.notice').textContent, /正在同步商品与订单/);
    paint('one', '同步商品与订单', false);
    assert.match(root.querySelector('.notice').textContent, /可切换标签页/);
    const css = root.querySelector('style').textContent;
    assert.match(css, /small \{[^}]*color:#b42318; background:#fff1f0/);
    assert.match(css, /font:600 16px/);
    paint('one', null);
    assert.equal(root.host.isConnected, false);
  } finally {
    dom.window.close();
  }
});
