import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  readOnlineWorkbook, tencentSheetLimitError, tencentSheetPermissionError, tencentSheetUnavailableError,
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

test('approved source dispatch captures rows and safe image formula references in the exact named sheet', async () => {
  const rows = [['说明', '图片', '预览']];
  const result = await executeCrossBorderTask({ action: 'temu_workbook_read', params, approved: true }, {}, {
    temuWorkbookRead: (input, context) => executeTemuWorkbookRead(input, context, {
      now: () => 1000,
      read: async (actualUrl, options) => {
        assert.equal(actualUrl, url);
        assert.equal(options.sheet, params.sheet);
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
    [() => ({ sheets: [{ name: params.sheet, rows: [['Z'.repeat(150 * 1024)]] }] }), tencentSheetLimitError],
  ]) {
    const result = await execute(read);
    assert.equal(result.status, 'needs_review');
    if (outcome instanceof RegExp) assert.match(result.message, outcome);
    else assert.equal(result.message, outcome);
    assert.equal(result.data, undefined);
  }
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
