import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readOnlineWorkbook } from '../../flows/temu/hosted/pricing/online.js';
import { lookupProductQuote } from '../../flows/temu/hosted/pricing/store.js';
import { executeCrossBorderTask } from './task.js';
import { executePricingSheetRead } from './pricing-sheet-read.js';

const url = 'https://docs.qq.com/sheet/exampleWorkbook?tab=first';
const params = { platform: 'temu', url };
const header = ['国家', '发品价', '申报价', '流量加速价', '起量流量加速价', '最低活动价'];
const source = {
  sheets: [
    { name: '工作表1', rows: [['说明']] },
    { name: '运动型夹克', rows: [header, ['DE', 292.5, 162.5, 143, 115, 173, '备注']] },
  ],
};

test('the dispatcher uses the approved online workbook to update the same pricing index as the panel', async () => {
  let saved;
  const result = await executeCrossBorderTask({ action: 'pricing_sheet_read', params, approved: true }, {}, {
    pricingSheet: (input, context) => executePricingSheetRead(input, context, {
      read: async inputUrl => {
        assert.equal(inputUrl, url);
        return source;
      },
      save: async book => { saved = book; },
    }),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.sourceUrl, url);
  assert.equal(result.data.sheetCount, 2);
  assert.equal(result.data.quoteCount, 1);
  assert.deepEqual(result.data.quotes, [{
    style: '运动型夹克', country: '德国', currency: 'CNY', listing: 292.5, floor: 162.5,
    activity: 173, traffic: 143, startupTraffic: 115, costAfterSales: null, selling: null,
  }]);
  assert.deepEqual(saved.inventory, [{ name: '工作表1', count: 0 }, { name: '运动型夹克', count: 1 }]);
  assert.deepEqual(saved.quotes, result.data.quotes);
  assert.equal(saved.at, result.data.readAt);
  assert.doesNotMatch(JSON.stringify(result), /备注|说明/u);
});

test('an unapproved or out-of-scope request never reaches the browser', async () => {
  const read = () => assert.fail('the browser should not be called');
  await assert.rejects(executePricingSheetRead(params, { approved: false }, { read }), /确认同步/u);
  await assert.rejects(executePricingSheetRead({ ...params, url: url + '&token=extra' }, { approved: true }, { read }), /有效/u);
});

test('multiline market labels retain their qualifiers and existing SKU bindings', async () => {
  const style = '运动型夹克';
  const country = '瑞典\n(无偏远)';
  let saved;
  const result = await executePricingSheetRead(params, { approved: true }, {
    read: async () => ({ sheets: [{ name: style, rows: [header, [country, 292.5, 162.5]] }] }),
    save: async book => { saved = book; },
  });
  assert.equal(result.status, 'completed');
  const [quote] = result.data.quotes;
  assert.equal(quote.country, '瑞典 (无偏远)');
  const state = { book: saved, bindings: [{ alias: 'sku1', style, country }] };
  assert.equal(lookupProductQuote(state, { sku: 'SKU1' }), quote);
  assert.equal(lookupProductQuote(state, { sku: 'SKU1', site: '瑞典' }), null);
});

test('oversize, aborted or unavailable reads preserve the previous index', async () => {
  const save = () => assert.fail('the previous index should be preserved');
  const read = async () => ({ sheets: [{ name: '运动型夹克', rows: [header, ...Array(601).fill(['德国', 292.5, 162.5])] }] });
  assert.equal((await executePricingSheetRead(params, { approved: true }, { read, save })).status, 'needs_review');

  const denied = async () => { throw Error('请允许插件读取 docs.qq.com 后再同步在线核价表。'); };
  const result = await executePricingSheetRead(params, { approved: true }, { read: denied, save });
  assert.equal(result.status, 'needs_review');
  assert.match(result.message, /设置 → 高级配置 → 跨境 Bot 派单 → 腾讯文档/u);

  const controller = new AbortController();
  await assert.rejects(executePricingSheetRead(params, { approved: true, signal: controller.signal }, {
    read: async () => { controller.abort(); return source; }, save,
  }), { name: 'AbortError' });
});

test('the workbook reader closes its own inactive tab even if the request is aborted', async () => {
  const controller = new AbortController();
  const removed = [];
  const api = {
    permissions: { contains: async () => true },
    tabs: {
      create: async options => { assert.deepEqual(options, { url, active: false }); return { id: 7 }; },
      get: async id => { assert.equal(id, 7); return { status: 'complete', url }; },
      remove: async id => { removed.push(id); },
    },
    scripting: { executeScript: async () => { controller.abort(); return [{ result: source }]; } },
  };
  await assert.rejects(readOnlineWorkbook(url, { api, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(removed, [7]);
});
