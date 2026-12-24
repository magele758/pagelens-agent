import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { dismissTemuNotices, withTemuNotices } from './temu-notices.js';

const url = 'https://agentseller-us.temu.com/mmsos/shipping-templates.html';
function page(html, current = url) {
  const { window } = new JSDOM(html, { url: current, runScripts: 'outside-only' });
  window.Element.prototype.getBoundingClientRect = () => ({ width: 40 });
  const clicks = [];
  window.document.addEventListener('click', e => {
    clicks.push(e.target.id);
    e.target.closest('[data-testid=beast-core-modal],[role=dialog]')?.remove();
  });
  const run = window.eval('(' + dismissTemuNotices.toString() + ')');
  return { clicks, doc: window.document, run: ms => run(url, ms) };
}

const terms = '<div data-testid="beast-core-modal"><svg data-testid="beast-core-modal-icon-close" id="x"></svg>' +
  '<input type="checkbox">我已阅读并同意《订单包邮服务条款》<button>确定</button></div>';
test('closes stacked notices by their own explicit controls, leaves business forms and consent alone', async () => {
  const p = page('<button>关闭</button><div role="dialog">创建发货仓库<input><button>关闭</button></div>' +
    '<div role="dialog">待办任务<button>去填写</button><button id="later">稍后再说</button></div>' + terms);
  await p.run();
  assert.deepEqual(p.clicks, ['x', 'later']);
});

test('no confirmation fallback or click through on blocked, hidden, changed or unrelated dialogs', async () => {
  for (const content of ['<button>确定</button>', '<button>我知道了</button>', '<button>同意</button>',
    '<button aria-label="关闭">开通</button>', '<button hidden>关闭</button>',
    '<button>确认<svg data-testid="beast-core-modal-icon-close"></svg></button>']) {
    const p = page('<div role="dialog">包邮条件' + content + '</div>');
    assert.equal(await p.run(), 'blocked');
    assert.deepEqual(p.clicks, []);
  }
  for (const p of [page(terms, url + '?changed'), page('<div role="dialog">确认提交<button>关闭</button></div>')]) {
    await p.run();
    assert.deepEqual(p.clicks, []);
  }
});

test('rechecks for late popups before each script on flow-created seller tabs only', async () => {
  const calls = [];
  const tab = { id: 3, url };
  const api = withTemuNotices({ tabs: { create: async () => tab, get: async () => tab },
    scripting: { async executeScript({func}) { calls.push(func.name); return [{ result: calls.length > 3 ? 'blocked' : 'clear' }]; } } });
  const step = () => api.scripting.executeScript({ target: { tabId: 3 }, func: function business() {} });
  await step();
  await api.tabs.create({});
  await step();
  await assert.rejects(step, /提示未能关闭/);
  assert.deepEqual(calls, ['business', 'dismissTemuNotices', 'business', 'dismissTemuNotices']);
});

test('initial shipping page waits for the asynchronously mounted agreement, closes it without accepting', async () => {
  const p = page('<button>创建运费模板</button>');
  const result = p.run(400);
  setTimeout(() => p.doc.body.insertAdjacentHTML('beforeend', terms), 65);
  assert.equal(await result, 'closed');
  assert.deepEqual(p.clicks, ['x']);
});
