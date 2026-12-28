import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { merchantWorkbench, preferredWorkbench, preferredWorkbenchTab, recoverWorkbenches, refreshIdleWorkbench, workbenchOrigins } from './workbench-recovery.js';
import { resetConfiguredWorkbenchOrigins, setConfiguredWorkbenchOrigins } from './platform-account-bridge.js';

const test2 = 'https://10.2.31.12:21006';
const prod = 'https://allinone.uban360.com';
const page = '/ai-shop-cross-country/#/ai-tools-kj-cross?view=tools&menu=market';
const merchant = origin => ({
  isMerchant: true, workbenchUrl: origin + page, gatewayBaseUrl: origin + '/aipaas-cgw/ai-agent-node',
});

test('ignore unrelated profiles, origins and mismatched workbench/gateway pairs', async () => {
  for (const profile of [{}, merchant('https://10.2.31.12:21007'), merchant('https://example.com'),
    { ...merchant(prod), gatewayBaseUrl: test2 }, { ...merchant(prod), isMerchant: false }]) {
    assert.equal(await merchantWorkbench(profile), null);
  }
  await recoverWorkbenches({}, 'chrome_update', merchant(test2));
});

for (const [origin, other] of [[test2, prod], [prod, test2]]) {
  test('limit install/update to live normal top frames of ' + origin, async () => {
    const url = origin + page;
    const calls = [];
    const api = {
      tabs: { query: async () => [
        { id: 1, url }, { id: 2, url, pendingUrl: other }, { id: 3, url, discarded: true },
        { id: 4, url, incognito: true }, { id: 5, url: other + page },
        { id: 6, url: origin + '/ai-shop-cross-country/bot/conversation.html' },
        { id: 7, url: origin + '/ai-shop-cross-country-fake' }, { id: 8, url },
        { id: 9, url: 'https://agentseller-eu.temu.com/main/flux-analysis' },
      ] },
      scripting: { executeScript: async params => {
        calls.push(params);
        if (params.target.tabId === 1) throw new Error('tab closed');
        return [{ result: 'attach', documentId: 'same-document' }];
      } },
    };
    await recoverWorkbenches(api, origin === test2 ? 'install' : 'update', merchant(origin));
    assert.deepEqual(calls.map(c => c.target.tabId), origin === test2 ? [1, 5, 8, 5, 8] : [1, 8, 8]);
    assert.deepEqual(calls.at(-1).target.documentIds, ['same-document']);
    assert.deepEqual(calls.at(-1).files, ['integrations/cross-border/platform-account-marker.js']);
  });
}

test('refresh idle market only, retain drafts, dialogs and business pages', () => {
  let refreshes = 0;
  const run = (hash, busy, value, origin = test2) => vm.runInNewContext(
    '(' + refreshIdleWorkbench.toString() + ')(expected)', {
      expected: test2, URLSearchParams,
      location: { origin, pathname: '/ai-shop-cross-country/', hash, reload() { refreshes++; } },
      document: { querySelector: () => busy, querySelectorAll: () => [{ type: 'text', value }] },
    });
  const hash = new URL(test2 + page).hash;
  assert.equal(run(hash, false, ''), 'reload');
  assert.equal(run(hash, true, ''), 'attach');
  assert.equal(run(hash, false, '未发出的消息'), 'attach');
  assert.equal(run('#/ai-tools-kj-cross?menu=pricing', false, ''), 'attach');
  assert.equal(run(hash, false, '', prod), undefined);
  assert.equal(refreshes, 1);
});

test('static and recovery script race registers just one receiver, replacing stale marker', () => {
  let listeners = 0, ready = 0;
  const id = 'a'.repeat(32);
  const markers = [{ content: id, remove() { markers.shift(); } }];
  const scope = vm.createContext({
    location: new URL(test2 + page),
    chrome: { runtime: { id, onMessage: { addListener() { listeners++; } }, async sendMessage() { ready++; } } },
    document: { createElement: () => ({ dataset: {} }), head: {
      querySelectorAll: () => [...markers], append: el => markers.push(el),
    } },
  });
  const script = readFileSync(new URL('./platform-account-marker.js', import.meta.url), 'utf8');
  vm.runInContext(script, scope);
  vm.runInContext(script, scope);
  assert.deepEqual([markers.length, listeners, ready], [1, 1, 1]);
  assert.equal(markers[0].dataset.workbenchConnect, '1');
});

test('existing account panel including the installation guide reopens only with an empty inactive composer', () => {
  const writes = [];
  const run = (value, active, editing = false) => {
    const chat = { querySelector: selector => selector.startsWith('textarea') ? { value } : active };
    const dialog = { matches: () => true, querySelector: selector => selector.startsWith('iframe')
      ? { contentDocument: { getElementById: () => ({ shadowRoot: chat }) } }
      : selector === '.kj-platform-accounts' || editing };
    return vm.runInNewContext('(' + refreshIdleWorkbench.toString() + ')(expected)', {
      expected: test2, URLSearchParams,
      location: { origin: test2, pathname: '/ai-shop-cross-country/', hash: new URL(test2 + page).hash, reload() { writes.push('reload'); } },
      document: { querySelector: s => s === 'dialog[open]' ? dialog : null, querySelectorAll: s => s === 'dialog[open]' ? [dialog] :
        [{ value: 'eu', matches: selector => selector === '.kj-platform-accounts__region > select:enabled' }] },
      sessionStorage: { setItem(key) { writes.push(key); } },
    });
  };
  assert.equal(run('draft', false), 'attach');
  assert.equal(run('', true), 'attach');
  assert.equal(run('', false, true), 'attach');
  assert.equal(run('', false), 'reload');
  assert.deepEqual(writes, ['kj.bot.reopen-platform-accounts', 'reload']);
});

test('test build recovers each workbench in its own origin, not lookalike ports or seller tabs', async () => {
  const local = 'http://127.0.0.1:3012';
  const localhost = 'http://localhost:3012';
  const origins = [local, localhost, test2, prod, 'http://localhost:3000', 'https://10.2.31.12:8443'];
  const tabs = origins.map((origin, id) => ({ id, url: origin + page, active: id === 0, lastAccessed: id }));
  const calls = [];
  const api = {
    tabs: { query: async ({ url }) => {
      assert.ok(url.includes('http://127.0.0.1/ai-shop-cross-country*'));
      assert.ok(url.includes('http://localhost/ai-shop-cross-country*'));
      assert.ok(url.includes('https://allinone.uban360.com/ai-shop-cross-country*'));
      return [...tabs];
    } },
    scripting: { executeScript: async ({ target, args }) => {
      calls.push([target.tabId, args[0]]);
      return [{ result: 'reload' }];
    } },
  };
  const profile = merchant(test2);
  await recoverWorkbenches(api, 'update', profile);
  assert.deepEqual(calls, origins.slice(0, 4).map((origin, i) => [i, origin]));
  assert.equal(await preferredWorkbench(api, await workbenchOrigins(profile)), local);
  tabs[0].active = false;
  assert.equal(await preferredWorkbench(api, await workbenchOrigins(profile)), prod);
  tabs[2].active = true;
  assert.equal(await preferredWorkbench(api, await workbenchOrigins(profile)), test2);
  calls.length = 0;
  await recoverWorkbenches(api, 'install', merchant(prod));
  assert.deepEqual(calls, [[0, local], [1, localhost], [3, prod]]);
});

test('serialized reload reads an ordinary account panel with the composer in an iframe shadow tree', async () => {
  const { JSDOM } = await import('jsdom');
  const local = 'http://127.0.0.1:3012';
  const { window } = new JSDOM(`
    <dialog open class="kj-bot-dialog kj-bot-dialog--resized">
      <iframe class="kj-bot-tango-host"></iframe>
      <section class="kj-platform-accounts"><button>刷新状态</button><ul><li>当前店铺</li></ul></section>
    </dialog>`, { url: local + page });
  try {
    const { document, sessionStorage } = window;
    const inner = document.querySelector('iframe').contentDocument;
    inner.body.innerHTML = '<div id="tango-root"></div>';
    const chat = inner.getElementById('tango-root').attachShadow({ mode: 'open' });
    chat.innerHTML = '<textarea class="bot-composer-input"></textarea><button class="bot-stop-button sr-only"></button>';
    let reloads = 0;
    const run = () => vm.runInNewContext('(' + refreshIdleWorkbench.toString() + ')(expected)', {
      expected: local, URLSearchParams, document, sessionStorage,
      location: { origin: local, pathname: window.location.pathname, hash: window.location.hash, reload() { reloads++; } },
    });
    chat.querySelector('textarea').value = '未发送';
    assert.equal(run(), 'attach');
    chat.querySelector('textarea').value = '';
    chat.querySelector('button').classList.add('is-live');
    assert.equal(run(), 'attach');
    chat.querySelector('button').classList.remove('is-live');
    assert.equal(sessionStorage.length, 0);
    assert.equal(run(), 'reload');
    assert.equal(reloads, 1);
    assert.ok(Number(sessionStorage.getItem('kj.bot.reopen-platform-accounts')) > 0);
  } finally { window.close(); }
});

test('marker and recovery enforce exact origin + port for default and dynamic hosts via SW check', async t => {
  t.after(() => resetConfiguredWorkbenchOrigins());
  const script = readFileSync(new URL('./platform-account-marker.js', import.meta.url), 'utf8');
  const runMarker = async (targetOrigin, matches, allowedDynamicOrigins = []) => {
    let ready = 0;
    let listeners = 0;
    const markers = [];
    const scope = vm.createContext({
      location: new URL(targetOrigin + page),
      chrome: {
        runtime: {
          id: 'b'.repeat(32),
          getManifest: () => ({ externally_connectable: { matches } }),
          onMessage: { addListener() { listeners++; } },
          async sendMessage(message) {
            if (message?.type === 'pl.crossBorder.workbench-allow-origin') {
              return { allowed: allowedDynamicOrigins.includes(message.origin) };
            }
            if (message?.type === 'pl.crossBorder.workbench-ready') ready++;
            return true;
          },
        },
      },
      document: {
        createElement: () => ({ dataset: {} }),
        head: { querySelectorAll: () => [], append: el => markers.push(el) },
      },
    });
    vm.runInContext(script, scope);
    await new Promise(resolve => setImmediate(resolve));
    return { markers: markers.length, listeners, ready };
  };

  const allowedDynamic = [
    'https://aio-test.uban360.com',
    'https://10.2.31.10:21006',
    'https://10.2.31.12:21009',
    'https://[::1]:8443',
  ];
  assert.deepEqual(
    await runMarker('https://aio-test.uban360.com', ['https://aio-test.uban360.com/ai-shop-cross-country*'], allowedDynamic),
    { markers: 1, listeners: 1, ready: 1 },
  );
  assert.deepEqual(
    await runMarker('https://10.2.31.10:21006', ['https://10.2.31.10/ai-shop-cross-country*'], allowedDynamic),
    { markers: 1, listeners: 1, ready: 1 },
  );
  // Explicitly configured alternate port on a pinned default host and IPv6 HTTPS workbench both activate via SW check.
  assert.deepEqual(
    await runMarker('https://10.2.31.12:21009', ['https://10.2.31.12/ai-shop-cross-country*'], allowedDynamic),
    { markers: 1, listeners: 1, ready: 1 },
  );
  assert.deepEqual(
    await runMarker('https://[::1]:8443', ['https://[::1]/ai-shop-cross-country*'], allowedDynamic),
    { markers: 1, listeners: 1, ready: 1 },
  );
  // Unconfigured lookalike ports on default, dynamic, and IPv6 hosts must NEVER install listeners or markers.
  assert.deepEqual(
    await runMarker('https://allinone.uban360.com:8443', ['https://allinone.uban360.com/ai-shop-cross-country*'], allowedDynamic),
    { markers: 0, listeners: 0, ready: 0 },
  );
  assert.deepEqual(
    await runMarker('https://10.2.31.12:21007', ['https://10.2.31.12/ai-shop-cross-country*'], allowedDynamic),
    { markers: 0, listeners: 0, ready: 0 },
  );
  assert.deepEqual(
    await runMarker('https://[::1]:8444', ['https://[::1]/ai-shop-cross-country*'], allowedDynamic),
    { markers: 0, listeners: 0, ready: 0 },
  );
  assert.deepEqual(
    await runMarker('https://aio-test.uban360.com:9999', ['https://aio-test.uban360.com/ai-shop-cross-country*'], allowedDynamic),
    { markers: 0, listeners: 0, ready: 0 },
  );
  assert.deepEqual(
    await runMarker('https://10.2.31.10:21007', ['https://10.2.31.10/ai-shop-cross-country*'], allowedDynamic),
    { markers: 0, listeners: 0, ready: 0 },
  );
  assert.deepEqual(
    await runMarker('https://evil.example', ['https://aio-test.uban360.com/ai-shop-cross-country*'], allowedDynamic),
    { markers: 0, listeners: 0, ready: 0 },
  );

  setConfiguredWorkbenchOrigins(allowedDynamic);
  assert.equal((await merchantWorkbench(merchant('https://aio-test.uban360.com')))?.origin, 'https://aio-test.uban360.com');
  assert.equal((await merchantWorkbench(merchant('https://10.2.31.10:21006')))?.origin, 'https://10.2.31.10:21006');
  assert.equal(await merchantWorkbench(merchant('https://10.2.31.12:21007')), null);
});

test('workbook tabs stay with their sender instead of the most recent Chrome window', async () => {
  const tabs = [
    { id: 1, windowId: 101, url: test2 + page },
    { id: 2, windowId: 102, url: test2 + page, active: true },
    { id: 3, windowId: 103, url: prod + page },
    { id: 4, windowId: 104, url: test2 + page, incognito: true },
  ];
  const api = { tabs: { query: async () => tabs } };
  const choose = id => preferredWorkbenchTab(api, new Set([test2]), id);
  assert.equal((await choose(1)).windowId, 101);
  assert.equal((await choose(3)).windowId, 102);
  assert.equal((await choose(4)).windowId, 102);
});
