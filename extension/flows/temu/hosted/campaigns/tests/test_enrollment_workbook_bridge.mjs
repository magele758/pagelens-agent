import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { decodeTemuEnrollmentWorkbook, decodeTemuEnrollmentWorkbookSource, encodeTemuEnrollmentWorkbook,
  encodeTemuEnrollmentWorkbookSource, maximumTemuEnrollmentUploadBytes } from '../enrollment-workbook.js';
import { zipWorkbookParts } from '../enrollment-workbook-batch.js';
import { openWorkbookArchive } from '../../pricing/xlsx.js';
import { analyzeTemuEnrollmentBatch, analyzeTemuEnrollmentWorkbook, stageTemuEnrollmentBatch,
  stageTemuEnrollmentWorkbook, withTemuEnrollmentWorkbookCollection } from '../enrollment-workbook-offscreen.js';
import { stageTemuEnrollmentWorkbookInSeller, stageTemuWorkbookInput } from '../enrollment-workbook-stage.js';
import { operateTemuCampaignExcel } from '../excel-template-page.js';

const bytes = new Uint8Array(32);
bytes.set([80, 75, 3, 4]);
const url = 'https://agentseller.temu.com/activity/marketing-activity';
const name = '报名商品信息 (2).xlsx';

test('the authorized parse creates one DOM_PARSER offscreen document, sends minimal input and releases it', async () => {
  const opened = [];
  const activity = { candidateCount: 135, productCount: 44 };
  const api = {
    runtime: { getContexts: async () => opened.map(({ url }) => ({ documentUrl: 'chrome-extension://test/' + url })),
      getURL: path => 'chrome-extension://test/' + path,
      sendMessage: async payload => {
        assert.equal(opened.length, 1);
        assert.deepEqual(opened[0].reasons, ['DOM_PARSER']);
        assert.equal(payload.type, 'pl.temu.enrollmentWorkbook.parse.v1');
        assert.equal(payload.bytes, encodeTemuEnrollmentWorkbook(bytes));
        assert.equal(payload.scope.inventory.products[0].title, undefined);
        assert.equal(payload.scope.inventory.products[0].stock, 32);
        assert.equal(payload.scope.inventory.products[0].category, '新奇马克杯');
        return { ok: true, result: activity };
      } },
    offscreen: { createDocument: async options => opened.push(options), closeDocument: async () => opened.pop() },
  };
  const scope = { inventory: { account: 'Shop A', complete: true,
    products: [{ id: '123', stock: 32, title: 'Local', category: '新奇马克杯' }] } };
  assert.deepEqual(await analyzeTemuEnrollmentWorkbook(bytes, scope, api), activity);
  assert.deepEqual(opened, []);
});

test('the parser leaves an existing unrelated offscreen document untouched', async () => {
  const api = {
    runtime: { getContexts: async () => [{ documentUrl: 'chrome-extension://test/offscreen/clipboard.html' }],
      getURL: path => 'chrome-extension://test/' + path, sendMessage: async () => assert.fail('unexpected message') },
    offscreen: { createDocument: async () => assert.fail('unexpected create'), closeDocument: async () => assert.fail('unexpected close') },
  };
  await assert.rejects(() => analyzeTemuEnrollmentWorkbook(bytes, {}, api), /其他浏览器任务/u);
});

test('a source larger than one MiB can be analyzed and verified for staging', async () => {
  const source = new Uint8Array(1_367_360);
  source.set(bytes);
  source[source.length - 1] = 17;
  const valid = { source: 'temu-native-workbook', candidateCount: 1, productCount: 1,
    site: '英国站', activityTheme: '5-长期活动-官方大促' };
  const api = {
    runtime: { getContexts: async () => [{ documentUrl: 'chrome-extension://test/offscreen/enrollment-workbook.html' }],
      getURL: path => 'chrome-extension://test/' + path,
      sendMessage: async ({ bytes: encoded }) => {
        assert.deepEqual(decodeTemuEnrollmentWorkbookSource(encoded), source);
        return { ok: true, result: valid };
      } },
    offscreen: {},
    scripting: { executeScript: async ({ func, args }) => {
      if (func === operateTemuCampaignExcel)
        return [{ result: { ok: true, stage: 'template', site: '英国站', selectedTypes: ['官方大促'], templateProductCount: 1 } }];
      assert.equal(args[0].maximumBytes, maximumTemuEnrollmentUploadBytes);
      assert.deepEqual(decodeTemuEnrollmentWorkbook(args[0].encoded), source);
      return [{ result: { ok: true, staged: true, submitted: false } }];
    } },
  };
  const scope = { activityType: '官方大促', site: 'UK', shopName: 'Shop A', sourceTabId: 5, sourceUrl: url };
  assert.equal(await analyzeTemuEnrollmentWorkbook(source, scope, api), valid);
  assert.equal((await stageTemuEnrollmentWorkbook({ analysis: valid, bytes: source, tabId: 5, expectedAccount: 'Shop A',
    expectedUrl: url, expectedActivityType: '官方大促', expectedSite: '英国站', expectedProductCount: 1, name }, api)).staged, true);
  const excessive = new Uint8Array(4 * 1024 * 1024 + 1);
  excessive.set(bytes);
  assert.throws(() => encodeTemuEnrollmentWorkbookSource(excessive), /有效/u);
  assert.throws(() => decodeTemuEnrollmentWorkbookSource(encodeTemuEnrollmentWorkbookSource(source).slice(1)), /有效/u);
});

test('upload accepts 10 MiB, 10 MiB plus a byte, and 20 MiB exactly, and rejects 20 MiB plus a byte', () => {
  assert.equal(maximumTemuEnrollmentUploadBytes, 20 * 1024 * 1024);
  const oversized = new Uint8Array(maximumTemuEnrollmentUploadBytes + 1);
  oversized.set(bytes);
  oversized[maximumTemuEnrollmentUploadBytes - 1] = 17;
  for (const length of [10 * 1024 * 1024, 10 * 1024 * 1024 + 1]) {
    const input = oversized.subarray(0, length);
    assert.deepEqual(decodeTemuEnrollmentWorkbook(encodeTemuEnrollmentWorkbook(input)), input);
  }
  const exact = oversized.subarray(0, maximumTemuEnrollmentUploadBytes);
  const encoded = encodeTemuEnrollmentWorkbook(exact);
  assert.deepEqual(decodeTemuEnrollmentWorkbook(encoded), exact);
  assert.throws(() => encodeTemuEnrollmentWorkbook(oversized), /有效/u);
  const oversizedEncoded = Buffer.from(oversized).toString('base64');
  assert.equal(oversizedEncoded.length, encoded.length);
  assert.throws(() => decodeTemuEnrollmentWorkbook(oversizedEncoded), /有效/u);
});

test('the workbook collection keeps one offscreen document through verified source reads and releases it after file readback', async () => {
  const events = [];
  let contexts = [];
  const api = {
    runtime: {
      getURL: path => 'chrome-extension://test/' + path,
      getContexts: async () => contexts,
      sendMessage: async payload => {
        events.push(payload.action || 'source');
        assert.match(payload.collectionId, /^[0-9a-f-]{36}$/);
        const theme = { activityTheme: '5-长期活动-官方大促', activityType: '官方大促' };
        if (!payload.action) return { ok: true, result: { source: 'temu-native-batch-workbook', site: 'UK',
          themes: [theme], productCount: 1, priceRowCount: 4 } };
        return { ok: true, result: payload.action === 'finish' ? { files: [{ priceRowCount: 4 }] }
          : payload.action === 'file' ? 'compiled-file' : true };
      },
    },
    offscreen: {
      createDocument: async () => { events.push('open'); contexts = [{ documentUrl: 'chrome-extension://test/offscreen/enrollment-workbook.html' }]; },
      closeDocument: async () => { events.push('close'); contexts = []; },
    },
  };
  await withTemuEnrollmentWorkbookCollection({ site: 'UK', shopName: 'Shop A' }, async collection => {
    const result = await analyzeTemuEnrollmentBatch(bytes, { site: 'UK', shopName: 'Shop A',
      collectionId: collection.collectionId, collectionPieceId: crypto.randomUUID(),
      activityRules: [{ activityTheme: '5-长期活动-官方大促', activityType: '官方大促', minimumActivityStock: 30 }],
    }, api);
    assert.equal(result.priceRowCount, 4);
    assert.equal(result.encoded, undefined);
    assert.deepEqual(await collection.finish(), { files: [{ priceRowCount: 4 }] });
    assert.equal(await collection.file(0), 'compiled-file');
  }, api);
  assert.deepEqual(events, ['open', 'start', 'source', 'finish', 'file', 'discard', 'close']);
});

test('a ZIP part inflating past its recorded length cannot reach the workbook XML parser', async () => {
  const bad = await zipWorkbookParts([['xl/workbook.xml', new TextEncoder().encode('<workbook/>')]]);
  const view = new DataView(bad.buffer);
  const central = view.getUint32(bad.length - 22 + 16, true);
  view.setUint32(central + 24, 5, true);
  await assert.rejects(openWorkbookArchive(bad).readDocument('xl/workbook.xml'), /解压长度/u);
});

test('only a recognized upload size error survives the offscreen bridge', async () => {
  let code = 'TEMU_WORKBOOK_UPLOAD_LIMIT';
  const api = { runtime: { getContexts: async () => [{ documentUrl: 'chrome-extension://test/offscreen/enrollment-workbook.html' }],
    getURL: path => 'chrome-extension://test/' + path, sendMessage: async () => ({ ok: false, error: 'oversize', code }) }, offscreen: {} };
  await assert.rejects(analyzeTemuEnrollmentWorkbook(bytes, {}, api), { message: 'oversize', code });
  code = 'OTHER';
  await assert.rejects(analyzeTemuEnrollmentWorkbook(bytes, {}, api), error => error.message === 'oversize' && !error.code);
});

test('the outer staging controller will not attach a file until all template dimensions agree', async () => {
  const payload = { tabId: 5, expectedUrl: url, expectedAccount: 'Shop A', expectedActivityType: '官方大促',
    expectedSite: 'UK', expectedProductCount: 44, name, encoded: encodeTemuEnrollmentWorkbook(bytes) };
  let selectedSite = '美国站';
  const operations = [];
  const api = { scripting: { executeScript: async ({ func, target, args }) => {
    assert.deepEqual(target, { tabId: 5, frameIds: [0] });
    operations.push(func);
    if (func === operateTemuCampaignExcel) {
      assert.equal(args[0].action, 'inspect');
      return [{ result: { ok: true, stage: 'template', site: selectedSite, selectedTypes: ['官方大促'], templateProductCount: 44 } }];
    }
    assert.equal(args[0].name, name);
    return [{ result: { ok: true, fileName: name, staged: true, submitted: false } }];
  } } };
  assert.equal((await stageTemuEnrollmentWorkbookInSeller(payload, api)).ok, false);
  assert.deepEqual(operations, [operateTemuCampaignExcel]);
  selectedSite = '英国站';
  assert.equal((await stageTemuEnrollmentWorkbookInSeller(payload, api)).staged, true);
  assert.deepEqual(operations.slice(1), [operateTemuCampaignExcel, stageTemuWorkbookInput, operateTemuCampaignExcel]);
});

test('an exported file may fill a reset template once using proof bound to that seller tab and those bytes', async () => {
  const payload = { tabId: 5, expectedUrl: url, expectedAccount: 'Shop A', expectedActivityType: '官方大促',
    expectedSite: 'UK', expectedProductCount: 44, name, bytes };
  let documents = [];
  let staged = 0;
  const api = {
    runtime: { getContexts: async () => documents, getURL: path => 'chrome-extension://test/' + path,
      sendMessage: async () => ({ ok: true, result: { source: 'temu-native-workbook', candidateCount: 44,
        productCount: 44, site: 'UK', activityTheme: '5-长期活动-官方大促' } }) },
    offscreen: { createDocument: async ({ url }) => { documents = [{ documentUrl: 'chrome-extension://test/' + url }]; },
      closeDocument: async () => { documents = []; } },
    scripting: { executeScript: async ({ func }) => {
      if (func === operateTemuCampaignExcel)
        return [{ result: { ok: true, stage: 'template', site: '', selectedTypes: [], templateProductCount: null } }];
      staged++;
      return [{ result: { ok: true, staged: true, submitted: false, fileName: name } }];
    } },
  };
  const analysis = await analyzeTemuEnrollmentWorkbook(bytes,
    { activityType: '官方大促', site: 'UK', shopName: 'Shop A', sourceTabId: 5, sourceUrl: url }, api);
  const differentFile = bytes.slice();
  differentFile[5] = 1;
  assert.equal((await stageTemuEnrollmentWorkbook({ ...payload, analysis: { ...analysis } }, api)).ok, false);
  assert.equal((await stageTemuEnrollmentWorkbook({ ...payload, analysis, tabId: 6 }, api)).ok, false);
  assert.equal((await stageTemuEnrollmentWorkbook({ ...payload, analysis, bytes: differentFile }, api)).ok, false);
  assert.equal(staged, 0);
  assert.equal((await stageTemuEnrollmentWorkbook({ ...payload, analysis }, api)).staged, true);
  assert.equal((await stageTemuEnrollmentWorkbook({ ...payload, analysis }, api)).ok, false);
  assert.equal(staged, 1);
});

test('multi-activity output stays outside the receipt and only fills its checked seller tab once', async () => {
  const activities = [{ activityType: '官方大促', activityTheme: '5-长期活动-官方大促', minimumActivityStock: 30 },
    { activityType: '限时秒杀', activityTheme: '1-长期活动-限时秒杀', minimumActivityStock: 30 }];
  const rebuilt = new Uint8Array(1_367_360);
  rebuilt.set(bytes);
  rebuilt[5] = 1;
  const encoded = encodeTemuEnrollmentWorkbook(rebuilt);
  let stageCount = 0;
  let selectedTypes = ['限时秒杀'];
  const api = {
    runtime: { getContexts: async () => [{ documentUrl: 'chrome-extension://test/offscreen/enrollment-workbook.html' }],
      getURL: path => 'chrome-extension://test/' + path,
      sendMessage: async payload => {
        assert.equal(payload.type, 'pl.temu.enrollmentWorkbook.batch.v1');
        assert.deepEqual(payload.scope.activityRules, activities);
        return { ok: true, result: { source: 'temu-native-batch-workbook', site: '英国站', themes: activities,
          candidateCount: 135, productCount: 44, minimumPriceCny: 28.47, encoded } };
      } },
    offscreen: {},
    scripting: { executeScript: async ({ func, args }) => {
      if (func === operateTemuCampaignExcel)
        return [{ result: { ok: true, stage: 'template', selectedTypes, site: '英国站', templateProductCount: 135 } }];
      assert.equal(args[0].encoded, encoded);
      stageCount++;
      return [{ result: { ok: true, staged: true, submitted: false } }];
    } },
  };
  const scope = { activityRules: activities, site: 'UK', shopName: 'Shop A', sourceTabId: 5, sourceUrl: url,
    sourceProductCount: 135, policy: { minimumSuggestedCny: 28 } };
  const request = { tabId: 5, expectedUrl: url, expectedAccount: 'Shop A', expectedSite: '英国站' };
  const analysis = await analyzeTemuEnrollmentBatch(bytes, scope, api);
  assert.equal(analysis.encoded, undefined);
  assert.equal((await stageTemuEnrollmentBatch({ ...request, analysis: { ...analysis } }, api)).ok, false);
  assert.equal((await stageTemuEnrollmentBatch({ ...request, analysis, tabId: 6 }, api)).ok, false);
  assert.equal((await stageTemuEnrollmentBatch({ ...request, analysis, expectedSite: '美国站' }, api)).ok, false);
  assert.equal((await stageTemuEnrollmentBatch({ ...request, analysis }, api)).ok, false);
  assert.equal(stageCount, 0);

  selectedTypes = activities.map(item => item.activityType).reverse();
  const next = await analyzeTemuEnrollmentBatch(bytes, scope, api);
  assert.equal((await stageTemuEnrollmentBatch({ ...request, analysis: next }, api)).staged, true);
  assert.equal((await stageTemuEnrollmentBatch({ ...request, analysis: next }, api)).ok, false);
  assert.equal(stageCount, 1);
});

test('native staging accepts exactly 20 MiB, rejects one byte more and never submits', async () => {
  const dom = new JSDOM(`<div class="account-info_mallInfo__xxx">Shop A</div>
    <div role="dialog"><h2>批量报名活动</h2><h3>下载导入模板</h3><h3>导入报名文件</h3>
    <form><div id="upload"><label>* 上传报名文件</label><input type="file" accept=".xlsx" hidden><button type="button">选择文件</button></div>
    <button type="button">选择场次</button><button type="submit" id="import">开始导入</button></form></div>`, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.HTMLElement.prototype.getClientRects = function () { return [{}]; };
  window.DataTransfer = class { files = []; items = { add: file => this.files.push(file) }; };
  const form = window.document.querySelector('form');
  const input = form.querySelector('input');
  let selectedFiles = [];
  Object.defineProperty(input, 'files', { get: () => selectedFiles, set: files => { selectedFiles = files; } });
  let clicks = 0, changes = 0;
  form.addEventListener('click', () => { clicks++; });
  form.addEventListener('submit', () => assert.fail('must never submit'));
  input.addEventListener('change', () => {
    changes++;
    const link = window.document.createElement('a');
    link.textContent = input.files[0].name;
    window.document.getElementById('upload').append(link);
  });
  try {
    const large = new Uint8Array(20 * 1024 * 1024);
    large.set(bytes);
    const payload = { expectedUrl: url, expectedAccount: 'Shop A', name, encoded: encodeTemuEnrollmentWorkbook(large) };
    const stage = window.eval(`(${stageTemuWorkbookInput})`);
    const tooLarge = new Uint8Array(large.length + 1);
    tooLarge.set(large);
    const overEncoded = Buffer.from(tooLarge).toString('base64');
    assert.equal((await stage({ ...payload, maximumBytes: 10 * 1024 * 1024 })).ok, false);
    assert.equal((await stage({ ...payload, encoded: overEncoded, maximumBytes: maximumTemuEnrollmentUploadBytes })).ok, false);
    assert.equal((await stage({ ...payload, encoded: overEncoded, maximumBytes: tooLarge.length })).ok, false);
    assert.equal(changes, 0);
    const result = await stage({ ...payload, maximumBytes: maximumTemuEnrollmentUploadBytes });
    assert.equal(result.fileName, name);
    assert.equal(result.staged, true);
    assert.equal(result.submitted, false);
    assert.equal(input.files[0].size, large.length);
    assert.equal(clicks, 0);
    assert.equal(changes, 1);
  } finally { window.close(); }
});

test('offscreen parser accepts its own extension page tab and background, excludes seller tabs and frames', async () => {
  let listener;
  const previous = globalThis.chrome;
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  globalThis.chrome = { runtime: { id, onMessage: { addListener: fn => { listener = fn; } } } };
  try {
    await import('../../../../../offscreen/enrollment-workbook.js?sender-settings');
    const request = { type: 'pl.temu.enrollmentWorkbook.consolidate.v1', action: 'discard', collectionId: crypto.randomUUID() };
    for (const sender of [{ id }, { id, url: 'chrome-extension://' + id + '/sidepanel/index.html', tab: { id: 3 }, frameId: 0 }]) {
      const result = await new Promise(resolve => assert.equal(listener(request, sender, resolve), true));
      assert.deepEqual(result, { ok: true, result: false });
    }
    for (const sender of [
      { id, url: 'https://agentseller.temu.com/activity/marketing-activity', tab: { id: 3 }, frameId: 0 },
      { id, url: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/tools/example.html', tab: { id: 3 }, frameId: 0 },
      { id, url: 'chrome-extension://' + id + '/sidepanel/index.html', tab: { id: 3 }, frameId: 1 },
    ]) assert.equal(listener(request, sender, () => assert.fail('unexpected reply')), false);
  } finally { globalThis.chrome = previous; }
});
