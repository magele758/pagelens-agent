import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { gunzipSync } from 'node:zlib';
import {
  readOnlineWorkbook, readRenderedWorkbook, tencentSheetLimitError, tencentSheetPermissionError, tencentSheetUnavailableError,
} from '../../flows/temu/hosted/pricing/online.js';
import { isAllowedShopPricingFrame, platformAccountRequest } from './platform-account-bridge.js';
import { executeCrossBorderTask } from './task.js';
import { executeTemuWorkbookRead } from './temu-workbook-read.js';
import { CGW_WORKER_CONTENT_TYPE } from './worker-transport.js';

const url = 'https://docs.qq.com/sheet/exampleWorkbook?tab=first';
const sourceId = '123456ab-cdef-4010-8fed-cba987654321';
const params = { platform: 'temu', shopId: '123', sourceId, url, sheet: '10.CCL' };
const workbench = new URL('http://127.0.0.1:3012/ai-shop-cross-country/');
const payload = { action: 'workbook-sources', operation: 'read', shopId: params.shopId, sourceId, sessionId: 'bot:test', sheet: params.sheet };
const frame = input => 'a'.repeat(43) + '\n' + JSON.stringify(input);

test('Feishu preserves the larger mug blank within the existing image receipt limit', async () => {
  const dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(52_296);
  const result = await executeTemuWorkbookRead({
    ...params, sheet: '杯子素材', url: 'https://example.feishu.cn/sheets/abcdefghijk',
  }, { approved: true }, {
    read: async () => ({ sheets: [{ name: '杯子素材', rows: [[], [], [], ['白底空白杯', null]],
      images: { '3,1': { dataUrl }, '3,2': { dataUrl: dataUrl + 'A'.repeat(8000) } } }] }),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data.sheets[0].imageCells, { B4: { kind: 'embedded', dataUrl } });
});

test('approved source dispatch captures rows and safe image formula references in the exact named sheet', async () => {
  const rows = [['说明', '图片', '预览']];
  const result = await executeCrossBorderTask({ action: 'temu_workbook_read', params, approved: true }, {}, {
    temuWorkbookRead: (input, context) => executeTemuWorkbookRead(input, context, {
      now: () => 1000,
      read: async (actualUrl, options) => {
        assert.equal(actualUrl, url);
        assert.equal(options.sheet, params.sheet);
        assert.equal(options.progressive, true);
        assert.ok(options.limits.cells);
        return {
          sheets: [{
            name: params.sheet, rows, formulas: {
              '0,0': '=A2',
              '0,1': '=DISPIMG("IMG_CCL",1)',
              '0,2': '=IMAGE("https://example.test/private")',
              '1,0': '=DISPIMG("IMG_UNOBSERVED",1)',
            },
          }],
        };
      },
    }),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data, {
    platform: 'temu', shopId: params.shopId, sourceId, capturedAt: '1970-01-01T00:00:01.000Z',
    source: { kind: 'tencent', url },
    sheets: [{ name: params.sheet, rows, imageCells: { B1: { kind: 'formula', identifier: 'IMG_CCL' }, C1: { kind: 'formula' } } }],
  });
});

test('invalid sources or missing approval never reach a browser reader', async () => {
  const options = { read: () => assert.fail('Invalid input reached the reader') };
  await assert.rejects(executeTemuWorkbookRead(params, {}, options), /确认读取/u);
  for (const unsupported of [
    { url: url.replace('docs.qq.com', 'other.test') },
    { sourceId: 'unscoped' },
    { sheet: '\u0001' },
    { extra: 'value' },
  ]) await assert.rejects(executeTemuWorkbookRead({ ...params, ...unsupported }, { approved: true }, options), /核对/u);
});

test('permission, login and worksheet outcomes remain distinct and oversized results are rejected', async () => {
  const api = {
    permissions: { contains: async permission => {
      assert.deepEqual(permission, { origins: ['https://docs.qq.com/*'] });
      return false;
    } },
    tabs: { create: () => assert.fail('Missing permission opened a document tab') },
  };
  await assert.rejects(readOnlineWorkbook(url, { api }), { message: tencentSheetPermissionError });
  const execute = read => executeTemuWorkbookRead(params, { approved: true }, { read });
  for (const [read, outcome] of [
    [() => readOnlineWorkbook(url, { api }), /尚未获准访问腾讯文档/u],
    [() => { throw Error('not logged in'); }, /检查查看权限/u],
    [() => ({ sheets: [{ name: 'other', rows: [[1]] }] }), tencentSheetUnavailableError],
    [() => ({ sheets: [{ name: params.sheet, rows: [['Z'.repeat(2 * 1024 * 1024)]] }] }), tencentSheetLimitError],
    [() => ({ sheets: [{ name: params.sheet, rows: [[randomBytes(150 * 1024).toString('base64')]] }] }), tencentSheetLimitError],
  ]) {
    const result = await execute(read);
    assert.equal(result.status, 'needs_review');
    if (outcome instanceof RegExp) assert.match(result.message, outcome);
    else assert.equal(result.message, outcome);
    assert.equal(result.data, undefined);
  }
});

test('compresses a large complete workbook without replacing its verified source or rows', async () => {
  const rows = [['数据和货品编号'.repeat(18_000)]];
  const result = await executeTemuWorkbookRead(params, { approved: true }, { read: async () =>
    ({ sheets: [{ name: params.sheet, rows }] }) });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.sourceId, sourceId);
  assert.deepEqual(result.data.source, { kind: 'tencent', url });
  assert.equal(result.data.compression, 'gzip-base64');
  assert.equal(result.data.sheets, undefined);
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(result.data.compressedSheets, 'base64')).toString('utf8')),
    [{ name: params.sheet, rows }]);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 144 * 1024);
});

function workbookBrowser(sheetCount, onRead) {
  const close = [];
  const tabs = Array.from({ length: sheetCount }, (_, index) => ({ id: `tab-${index}`, name: `工作表 ${index + 1}` }));
  const api = {
    permissions: { contains: async () => true },
    windows: {
      create: async options => {
        assert.deepEqual(options, { url, type: 'normal', focused: false });
        return { id: 1, tabs: [{ id: 11, active: true }] };
      },
      remove: async id => close.push(id),
    },
    tabs: {
      create: () => assert.fail('An owned normal window is available'),
      remove: () => assert.fail('Only the owned window may be closed'),
      get: async id => { assert.equal(id, 11); return { url, status: 'complete' }; },
    },
    scripting: { executeScript: async ({ target, args, world }) => {
      assert.deepEqual(target, { tabId: 11 });
      assert.equal(world, 'MAIN');
      const [key, remaining, name, mode] = args;
      assert.equal(key, 'exampleWorkbook');
      if (mode.discover) return [{ result: { worksheets: tabs } }];
      const index = tabs.findIndex(tab => tab.id === mode.id && tab.name === name);
      assert(index >= 0);
      assert.equal(remaining.cells, 3_000_000 - index);
      await onRead?.(index);
      return [{ result: { sheets: [{ name, rows: [[name]] }], examinedCells: 1, outputUnits: 5 } }];
    } },
  };
  return { api, close };
}

test('35 sheets can progress past 150 seconds in a single owned normal window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  const { api, close } = workbookBrowser(35, () => { t.mock.timers.tick(5_000); elapsed += 5_000; });
  const frames = [];
  const { sheet, ...full } = params;
  const result = await executeTemuWorkbookRead(full, { approved: true, reportProgress: frame => frames.push(frame) }, {
    read: (link, options) => readOnlineWorkbook(link, { ...options, api }),
  });
  assert.equal(result.status, 'completed');
  assert.equal(elapsed, 175_000);
  assert.equal(result.data.sheets.length, 35);
  assert.deepEqual(close, [1]);
  assert.deepEqual(frames, Array.from({ length: 36 }, (_, current) =>
    ({ step: '读取腾讯工作表', tabId: 11, current, total: 35 })));
});

test('a stalled sheet returns a scoped issue with its last completed count and no partial workbook', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, close } = workbookBrowser(3, index => {
    if (index !== 1) return;
    t.mock.timers.tick(45_000);
    return new Promise(() => {});
  });
  const { sheet, ...full } = params;
  const result = await executeTemuWorkbookRead(full, { approved: true }, {
    read: (link, options) => readOnlineWorkbook(link, { ...options, api }),
  });
  assert.equal(result.status, 'needs_review');
  assert.match(result.message, /已读取 1\/3 张/u);
  assert.equal(result.data, undefined);
  assert.deepEqual(close, [1]);
});

test('cancellation interrupts an unresponsive workbook and only closes the owned window', async () => {
  const cancellation = new AbortController();
  const reason = new Error('fixture user stop');
  const { api, close } = workbookBrowser(1, () => {
    cancellation.abort(reason);
    return new Promise(() => {});
  });
  const { sheet, ...full } = params;
  await assert.rejects(executeTemuWorkbookRead(full, { approved: true, signal: cancellation.signal }, {
    read: (link, options) => readOnlineWorkbook(link, { ...options, api }),
  }), error => error === reason);
  assert.deepEqual(close, [1]);
});

test('the rendered reader captures only the visible worksheet whose name and ID were discovered', async () => {
  const sheets = ['sheet-a', 'sheet-b', 'hidden'].map(id => ({
    getSheetId: () => id,
    getIsInitialized: () => true,
    getRowCount: () => 1,
    getColCount: () => 1,
    getCellDataAtPosition: () => ({ value: id }),
  }));
  const workbook = { activeSheet: sheets[0] };
  const tabs = sheets.map((sheet, index) => ({
    dataset: { tabId: sheet.getSheetId() },
    getAttribute: () => `工作表 ${index + 1}`,
    closest: () => index === 2 ? {} : null,
    click: () => { workbook.activeSheet = sheet; },
  }));
  const render = vm.runInNewContext(`(${readRenderedWorkbook.toString()})`, {
    location: new URL(url), window: { SpreadsheetApp: { workbook } },
    document: { querySelectorAll: () => tabs },
  });
  const manifest = await render('exampleWorkbook', null, null, { discover: true });
  assert.deepEqual(Array.from(manifest.worksheets, item => item.id), ['sheet-a', 'sheet-b']);
  const limits = { sheets: 100, cells: 3_000_000, textUnits: 2 * 1024 * 1024 };
  const wrong = await render('exampleWorkbook', limits, '工作表 2', { id: 'sheet-a' });
  assert.equal(wrong.sheetUnavailable, true);
  assert.equal(workbook.activeSheet, sheets[0]);
  const result = await render('exampleWorkbook', limits, '工作表 2', { id: 'sheet-b' });
  assert.equal(result.sheets[0].rows[0][0], 'sheet-b');
  assert.equal(workbook.activeSheet, sheets[1]);
});

test('signed workbook frames stay limited to the approved same-origin action', async () => {
  assert.deepEqual(platformAccountRequest(payload), { action: 'workbook-sources', payload });
  assert.equal(isAllowedShopPricingFrame(frame(payload)), true);
  let receive;
  const network = [];
  vm.runInNewContext(readFileSync(new URL('./platform-account-marker.js', import.meta.url), 'utf8'), {
    location: workbench, AbortController, AbortSignal,
    document: { createElement: () => ({ dataset: {} }), head: { append() {} } },
    chrome: { runtime: { id: 'extension', onMessage: { addListener: listener => { receive = listener; } }, async sendMessage() {} } },
    fetch: async (path, options) => {
      network.push({ path, body: options.body, credentials: options.credentials });
      return new Response('{}');
    },
  });
  const request = {
    type: 'pl.crossBorder.workbench-worker-request', origin: workbench.origin, pathname: workbench.pathname,
    requestId: sourceId, route: 'shop-pricing', contentType: CGW_WORKER_CONTENT_TYPE, timeout: 12000,
  };
  const own = { id: 'extension' };
  const unexpected = () => assert.fail('Unexpected workbook frame response');
  for (const body of [JSON.stringify(payload), frame({ ...payload, unknown: true }), frame({ action: 'resume-pod-listing' })]) {
    assert.equal(isAllowedShopPricingFrame(body), false);
    assert.equal(receive({ ...request, body }, own, unexpected), false);
  }
  assert.equal(receive({ ...request, body: frame(payload) }, { id: 'unrelated' }, unexpected), false);
  assert.deepEqual(network, []);
  const result = await new Promise(resolve => assert.equal(receive({ ...request, body: frame(payload) }, own, resolve), true));
  assert.equal(result.status, 200);
  assert.deepEqual(network, [{ path: '/aipaas-cgw/ai-agent-node/api/worker/shop-pricing', body: frame(payload), credentials: 'same-origin' }]);
});
