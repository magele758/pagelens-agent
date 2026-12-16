import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readTikTokWorkbook, sellerPage, publicRecords, tiktokCommand } from './tiktok-shop.js';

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
  for (const text of [ready.replace('2 个','3 个'),ready.replace('2 款','1 款'),ready.replace('MX','other'),ready+'\n上传失败']) {
    doc.body.innerText = text;
    assert.ok(read(args).error);
  }
  doc.body.innerText = ready;
  assert.ok(read({...args,name:'diff'}).error);
  assert.equal(read(args).clicked,true);
  button.disabled = true;
  assert.ok(read(args).error);
  assert.equal(clicks,1);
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
