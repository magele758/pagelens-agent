import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { manageTiktokShop, readTikTokWorkbook, sellerPage, publicRecords, tiktokCommand } from './tiktok-shop.js';

const origin = 'https://seller-mx.tiktok.com';
const name = 'SANDBOX_MX123';
const input = { operation: 'upload', origin, name, file: { data: 'UEsDBA==', name: 'upload.xlsx' } };
test('only known merchant operations and small xlsx uploads are accepted', () => {
  assert.deepEqual(tiktokCommand({ ...input, code: 'x', target: 'y' }), input);
  for (const change of [{ origin: 'https://partner.tiktokshop.com' }, { operation: 'submit' }, { operation: ['upload'] },
    { file: { ...input.file, name: '../x.xlsx' } }, { file: { ...input.file, name: 'x.xlsm' } }, { file: {} }])
    assert.equal(tiktokCommand({ ...input, ...change }), null);
});
test('the serialized page operation checks shop, region and distinguishes scanning, refusal, preview and import', () => {
  const { window } = new JSDOM('<header><span class="shop-name"></span></header>', {
    url: origin + '/product/batch/publish', runScripts: 'outside-only',
  });
  const label = window.document.querySelector('span');
  label.innerText = name;
  label.getClientRects = () => [{}];
  const page = window.eval('(' + sellerPage.toString() + ')');
  const status = message => {
    window.document.body.innerText = message;
    return page({ origin, name, phase: 'status' });
  };
  assert.ok(status('正在扫描文件').shop.sandbox);
  assert.equal(status('正在扫描文件').ready, 0);
  assert.match(status('模板格式错误，请重新下载模板。').issue, /格式错误/);
  assert.equal(status('2 款商品准备就绪\n导入\n商品预览').ready, 2);
  assert.equal(status('2 件商品导入成功').imported, 2);
  assert.match(page({ origin, name: 'other', phase: 'attach' }).error, /店铺已切换/);
  window.history.replaceState(null, '', '?shop_region=US');
  assert.ok(status('商品预览').error);
  window.close();
});
test('customer fields stay out of Bot results', () => {
  const [record] = publicRecords([{ fields: { 买家地址: 'x', 'Customer email': 'y', Cliente: 'z', 订单号: '1' }, raw: 'secret' }]);
  assert.deepEqual(record.fields, { 订单号: '1' });
  assert.ok(!record.raw);
});

test('the Bot bridge ignores generic thumbnails on orders and uses only item photos', () => {
  const row = { thumbnailUrl: 'https://p16-oec-sg.ibyteimg.com/p.jpeg', fields: { SKU: 'A' } };
  assert.equal(publicRecords([row], 'products')[0].thumbnailUrl, row.thumbnailUrl);
  assert.equal(publicRecords([row], 'orders')[0].thumbnailUrl, undefined);
  const productImageUrls = [row.thumbnailUrl, 'https://p16-oec-sg.ibyteimg.com/second.jpeg'];
  assert.deepEqual(publicRecords([{ ...row, productImageUrls }], 'orders')[0].productImageUrls, productImageUrls);
  assert.equal(publicRecords([{ ...row, productImageUrls }], 'finance')[0].productImageUrls, undefined);
});

test('category downloads accept only bounded category paths, publish requires generated file and count', () => {
  const template = { ...input, operation: 'category-template', file: { path: ['厨具', '饮具', '马克杯'] } };
  assert.deepEqual(tiktokCommand(template), template);
  for (const path of [[], ['a'], ['a', null], new Array(7).fill('a')]) assert.equal(tiktokCommand({ ...template, file: { path } }), null);
  const publish = { ...input, operation:'publish', file:{ ...input.file, name:'MX-1234567890123.xlsx', count:2 } };
  assert.deepEqual(tiktokCommand(publish),publish);
  const multi = {...publish,file:{...publish.file,skuCount:5}};
  assert.deepEqual(tiktokCommand(multi),multi);
  for(const skuCount of [0,1,'5',301,2.5]) assert.equal(tiktokCommand({...publish,file:{...publish.file,skuCount}}),null);
  for (const count of [0,1.5,'1',301]) assert.equal(tiktokCommand({...publish,file:{...publish.file,count}}),null);
});

test('one-click import is bound to exact workbook, shop, product and SKU counts and a unique control', () => {
  const {window} = new JSDOM('<header><span class="shop-name"></span></header><button></button>', {
    url: origin + '/product/batch/publish', runScripts:'outside-only',
  });
  const doc = window.document;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  doc.querySelector('span').innerText = name;
  const button = doc.querySelector('button');
  button.innerText = '导入';
  let clicks = 0;
  button.onclick = () => clicks++;
  const read = window.eval('(' + sellerPage.toString() + ')');
  const args = { origin, name, phase: 'import', file: {name:'MX-1234567890123.xlsx', count:2} };
  const ready = 'MX-1234567890123.xlsx\n2 款商品准备就绪\n你正在上架 2 款商品（2 个 SKU）。';
  for (const text of [ready.replace('2 个','3 个'),ready.replace('2 款','1 款'),ready.replace('MX','other'),ready+'\n上传失败',ready+'\n无法处理该图片 URL：https://example.invalid',ready+'\n修复 1 件出错的商品']) {
    doc.body.innerText = text;
    assert.ok(read(args).error);
  }
  doc.body.innerText = ready;
  assert.ok(read({...args,name:'diff'}).error);
  assert.equal(read(args).clicked,true);
  doc.body.innerText = ready.replace('2 个','5 个');
  const multi = {...args,file:{...args.file,skuCount:5}};
  assert.ok(read(args).error);
  assert.equal(read(multi).clicked,true);
  button.disabled = true;
  assert.ok(read(multi).error);
  assert.equal(clicks,2);
  window.close();
});

test('TikTok reads only supported online sheets and returns values without session or script metadata', async () => {
  for (const url of ['https://docs.qq.com/sheet/ABCdef123?tab=xyz','https://abc.feishu.cn/sheets/ABCdef123?sheet=a']) {
    const req = { operation:'workbook',origin,name,file:{url} };
    assert.deepEqual(tiktokCommand(req), req);
    const result = await readTikTokWorkbook({}, url, async (link, options) => {
      assert.equal(link,url);
      assert.equal(options.progressive,true);
      return {sheets:[{name:'价格', rows:[['商品 ID','零售价']],formulas:{},images:{}}]};
    });
    assert.deepEqual(result, {sheets:[{name:'价格',rows:[['商品 ID','零售价']]}]});
  }
  for (const url of ['http://docs.qq.com/sheet/ABCdef123','https://a.feishu.cn.fake.org/sheets/ABCdef123','https://docs.qq.com/other/ABCdef123']) {
    assert.equal(tiktokCommand({operation:'workbook',origin,name,file:{url}}),null);
  }
});

function mockSeller({ existing = [], redirect, fail, changed } = {}) {
  const created = [], removed = [];
  const api = {
    tabs: {
      query: async () => existing,
      create: async options => {
        const id = created.length + 10;
        const tab = { ...options, id, status: 'complete' };
        created.push(tab);
        return tab;
      },
      get: async id => {
        const tab = created.find(t => t.id === id);
        return redirect ? { ...tab, url: redirect(tab.url) } : tab;
      },
      update: async () => { throw Error('unexpected focus'); },
      remove: async id => { removed.push(id); },
    },
    scripting: { executeScript: async ({ target, args: [arg] }) => {
      const tab = [...created, ...existing].find(t => t.id === target.tabId);
      const shop = { name, origin: new URL(tab.url).origin, region: 'MX' };
      if (fail) throw Error('页面读取失败');
      const result = arg.phase ? { shop } : { ok: true, records: [{ fields: { SKU: 'A' } }],
        shop: changed ? { ...shop, name: 'Another shop' } : shop };
      return [{ frameId: 0, documentId: 'd' + tab.id, result }];
    } },
  };
  return { api, created, removed };
}

test('shop identification prefers existing sessions without changing or closing their tabs', async () => {
  const { api, created, removed } = mockSeller({ existing: [{ id: 1, url: origin + '/order', active: false }] });
  const result = await manageTiktokShop(api, { operation: 'shops' }, async () => {});
  assert.equal(result.shops[0].name, name);
  assert.deepEqual([created, removed], [[], []]);
});

test('no open seller page: discover MX in the background and clean up login redirects', async () => {
  for (const loggedIn of [true, false]) {
    const { api, created, removed } = mockSeller({
      redirect: url => loggedIn && url.startsWith(origin) ? url : 'https://accounts.tiktok.com/login',
    });
    const result = await manageTiktokShop(api, { operation: 'shops' }, async () => {});
    assert.equal(result.shops.length, Number(loggedIn));
    assert.ok(created.every(t => !t.active));
    assert.deepEqual(removed, [10, 11]);
  }
});

test('background reports with no open seller tab clean up on success, exceptions and shop changes', async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  for (const options of [{}, { fail: true }, { changed: true }]) {
    const { api, created, removed } = mockSeller(options);
    globalThis.chrome = api;
    for (const operation of ['orders', 'products', 'stock', 'marketing', 'opportunities', 'finance', 'campaigns', 'promotions', 'registrations']) {
      const result = await manageTiktokShop(api, { operation, origin, name }, async () => {}, 7);
      if (options.fail || options.changed) assert.ok(result.error && !result.report);
      else assert.equal(result.report?.records[0].fields.SKU, 'A', operation + ': ' + result.error);
    }
    assert.ok(created.every(t => !t.active));
    assert.deepEqual(removed, created.map(t => t.id));
  }
});

test('do not close tabs taken over by the user on another site', async () => {
  const { api, removed } = mockSeller({ redirect: () => 'https://example.org/' });
  await manageTiktokShop(api, { operation: 'orders', origin, name }, async () => {});
  assert.deepEqual(removed, []);
});

test('discovery failures do not masquerade as logged-out shops or leak tabs', async () => {
  const { api, removed } = mockSeller({ fail: true });
  const result = await manageTiktokShop(api, { operation: 'shops' }, async () => {});
  assert.match(result.error, /网络和插件访问权限/);
  assert.deepEqual(removed, [10, 11]);
});

test('slow MX tab, navbar and product list each get time to finish without re-opening the page', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const { api, created, removed } = mockSeller();
  globalThis.chrome = api;
  const get = api.tabs.get;
  let nav = 0, header = 0, table = 0;
  api.tabs.get = async id => {
    const tab = await get(id);
    if (nav++ === 0) {
      t.mock.timers.tick(28_000);
      return { ...tab, status: 'loading', pendingUrl: tab.url };
    }
    return tab;
  };
  const execute = api.scripting.executeScript;
  api.scripting.executeScript = async args => {
    const [reply] = await execute(args);
    const { phase } = args.args[0];
    if (phase === 'identify' && !header++) {
      t.mock.timers.tick(23_000);
      return [{ ...reply, result: {} }];
    }
    if (!phase && !table++) {
      t.mock.timers.tick(24_000);
      return [{ ...reply, result: { ok: false, code: 'loading' } }];
    }
    return [reply];
  };
  const result = await manageTiktokShop(api, { operation: 'products', origin, name }, async () => {});
  assert.equal(result.report?.records[0].fields.SKU, 'A', result.error);
  assert.equal(created.length, 1);
  assert.deepEqual(removed, [10]);
});
