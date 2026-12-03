import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareHostedTemuExcelAll } from '../excel-batch-runtime.js';
import { previewConsolidatedTemuWorkbook } from '../excel-template-runtime.js';
import { stageTemuWorkbookInput } from '../enrollment-workbook-stage.js';
import { operateTemuCampaignExcel } from '../excel-template-page.js';

const url = 'https://agentseller.temu.com/activity/marketing-activity';
const scope = { tabId: 1, shopName: 'Test shop', site: '欧盟地区', maxBatchProducts: 2 };
const topics = [{ topicName: '主题活动', dates: '2026-12-01 ～ 2026-12-03', minimumActivityStock: 5 }];
const sites = ['德国站', '法国站'];
const discovery = { status: 'discovered', site: '欧盟地区', sites,
  productIds: ['4', '3', '2', '1'], workbookActivities: { activityTypes: ['官方大促'], topics }, missingTopicCount: 0 };
const themes = [{ activityTheme: '5-长期活动-官方大促', activityType: '官方大促', sites: ['德国', '法国'] }];
const file = { themes, priceRowCount: 8, stockRowCount: 2 };
const combined = { files: [file], productCount: 3, priceRowCount: 8, stockRowCount: 2, conflictingGroupCount: 0 };
const withCollection = (result, events) => async (_scope, run) => run({ collectionId: 'test-collection',
  finish: async () => { events.push('merge'); return result; }, file: async () => 'compiled-file' });

function collected({ productIds }) {
  return { status: 'collected', candidateCount: productIds.length, templateProductCount: productIds.length,
    templateProductIds: productIds };
}

test('collects verified source scopes and only stages and imports a single consolidated file', async () => {
  const events = [];
  const result = await prepareHostedTemuExcelAll(scope, {
    discover: async () => discovery,
    withCollection: withCollection(combined, events),
    prepare: async item => {
      assert.equal(item.collectionId, 'test-collection');
      events.push(item.productIds.join(','));
      if (item.productIds.join() === '1,2') return { status: 'unavailable', failureCode: 'template-export' };
      if (item.productIds[0] === '2') return { ...collected(item), status: 'no-match' };
      return collected(item);
    },
    preview: async ({ tabId, file: input }) => {
      events.push('preview');
      assert.equal(tabId, 1);
      assert.deepEqual(input, { ...file, encoded: 'compiled-file' });
      return { status: 'staged', importStatus: 'validated', importAccepted: 2, importRejected: 0, filledCount: 8, url, submitted: false };
    },
  });
  assert.deepEqual(events, ['1,2', '1', '2', '3,4', 'merge', 'preview']);
  assert.equal(result.importMode, 'consolidated-workbook');
  assert.equal(result.coveredProductCount, 4);
  assert.equal(result.qualifiedProductCount, 3);
  assert.equal(result.exportBatchCount, 3);
  assert.equal(result.fileCount, 1);
  assert.equal(result.importBatchCount, 1);
  assert.equal(result.importAccepted, 2);
  assert.equal(result.submitted, false);
});

test('keeps an incomplete export and unknown Temu validation visible as partial coverage', async () => {
  const events = [];
  const result = await prepareHostedTemuExcelAll(scope, {
    discover: async () => discovery,
    withCollection: withCollection(combined, events),
    prepare: async item => item.productIds[0] === '1' ? collected(item) : { status: 'unavailable', issue: 'source scope failed' },
    preview: async () => ({ status: 'attached', filledCount: 8, url, issue: 'no native result', submitted: false }),
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.importStatus, 'partial');
  assert.equal(result.coveredProductCount, 2);
  assert.equal(result.uninspectedProductCount, 2);
  assert.equal(result.importBatchCount, 0);
  assert.equal(result.importAccepted, undefined);
  assert.match(result.issue, /source scope failed.*no native result/);
});

test('only opens additional preview tabs when the merged output really exceeds one file', async () => {
  const events = [];
  const result = await prepareHostedTemuExcelAll(scope, {
    discover: async () => discovery,
    withCollection: withCollection({ ...combined, files: [file, file], priceRowCount: 16, stockRowCount: 4 }, events),
    prepare: async item => collected(item),
    createTab: async () => ({ id: 2 }),
    preview: async ({ tabId }) => {
      events.push(tabId);
      return { status: 'staged', importStatus: 'validated', importAccepted: 2, importRejected: 0, filledCount: 8, url, submitted: false };
    },
  });
  assert.deepEqual(events, ['merge', 1, 2]);
  assert.equal(result.importBatchCount, 2);
  assert.equal(result.importAccepted, 4);
  assert.deepEqual(result.previewTabs.map(tab => tab.tabId), [1, 2]);
});

test('the combined file uses a fresh guarded drawer and exact site scenes, then leaves the native preview open', async () => {
  const events = [];
  const result = await previewConsolidatedTemuWorkbook({ ...scope, sites, file: { ...file, encoded: 'compiled-file' } }, {
    api: { tabs: { update: async () => {}, get: async () => ({ url }) }, scripting: {
      executeScript: async ({ func, args: [input] }) => {
        assert.equal(input.expectedAccount, scope.shopName);
        if (func === operateTemuCampaignExcel) return [{ frameId: 0, result: { ok: true, stage: 'template',
          selectedTypes: [], selectedSites: [], templateProductCount: 0 } }];
        assert.equal(func, stageTemuWorkbookInput);
        assert.equal(input.encoded, 'compiled-file');
        events.push('upload');
        return [{ frameId: 0, result: { ok: true, staged: true, submitted: false } }];
      },
    } },
    prepareScene: async ({ activitySites }) => {
      assert.deepEqual(activitySites, sites.map(siteName => ({ type: '官方大促', siteName })));
      events.push('scenes');
      return { ok: true, selectedCount: 2 };
    },
    previewImport: async ({ expectedRows, sessionCount }) => {
      assert.equal(expectedRows, 2);
      assert.equal(sessionCount, 2);
      events.push('validate');
      return { ok: true, submitted: false, accepted: 2, rejected: 0 };
    },
  });
  assert.deepEqual(events, ['upload', 'scenes', 'validate']);
  assert.equal(result.importStatus, 'validated');
  assert.equal(result.submitted, false);
});
