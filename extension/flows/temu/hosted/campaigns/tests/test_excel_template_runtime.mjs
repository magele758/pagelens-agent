import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareHostedTemuExcel } from '../excel-template-runtime.js';

const scope = { tabId: 71, shopName: 'Sample Shop A', site: 'UK', inventory: [{ id: '123' }],
  policy: { kind: 'suggestedPrice', skuPrefix: 'UK', minimumSuggestedCny: 28 } };
const offered = { productId: '123', skuId: '901', price: 31.10, quantity: 30 };
const workbookName = '报名商品信息.xlsx';
const capturedBytes = (attempt = 1) => btoa(String.fromCharCode(80, 75, 3, 4, attempt, ...Array(31).fill(0)));

function makeRunner({ newPrice = offered.price, sceneAvailable = true, hydrationPolls = 0, nativeFailure } = {}) {
  let url, campaignType, selectedSite, picker, confirmed, picked, narrowed;
  const actions = [];
  let exports = 0, staged = 0, scenes = 0;
  const api = {
    tabs: {
      get: async () => ({ url }),
      update: async (_id, route) => {
        if (!route.url) return;
        url = route.url;
        if (url === 'about:blank') { campaignType = selectedSite = ''; picker = confirmed = picked = narrowed = false; }
      },
    },
    scripting: { executeScript: async ({ func, args: [step] }) => {
      const { action, expectedTotal, expectedPage, size, spuIds } = step;
      assert.equal(step.expectedAccount, scope.shopName);
      const outcome = result => [{ frameId: 0, result: { ok: true, ...result } }];
      actions.push(action);
      if (func.name === 'observeTemuCampaignExcel') {
        if (action !== 'read') return outcome({});
        if (nativeFailure) return outcome({ state: 'export-rejected', phase: 'template-export', ...nativeFailure });
        return outcome({ state: 'captured', name: workbookName, bytes: capturedBytes(exports) });
      }
      const total = narrowed ? 1 : 135;
      if (action === 'open') return outcome({});
      if (action === 'choose-type') {
        if (hydrationPolls-- > 0) return outcome({ ok: false, reason: 'types loading' });
        campaignType = step.type;
        return outcome({});
      }
      if (action === 'choose-sites') {
        assert.deepEqual(step.expectedTypes, [campaignType]);
        assert.deepEqual(step.sites, ['英国站']);
        selectedSite = step.sites[0];
        return outcome({ selectedTypes: [campaignType], selectedSites: [selectedSite] });
      }
      if (action === 'open-products') { picker = { page: 1, pageSize: 20, selectedCount: 0, selectedAll: false }; return outcome({}); }
      if (action === 'inspect') {
        const reportedSize = picker?.pageSize;
        const visibleSize = picker?.staleSize || reportedSize;
        if (picker) delete picker.staleSize;
        const offset = picker ? (picker.page - 1) * reportedSize : 0;
        const products = picker && Array.from({ length: Math.min(visibleSize, total - offset) }, (_, index) => ({
          id: String(123 + offset + index), site: '英国站', selected: picker.selectedAll,
        }));
        return outcome({ stage: picker ? 'products' : 'template', site: selectedSite,
          selectedTypes: campaignType ? [campaignType] : [], templateProductCount: confirmed ? total : null,
          ...(picker && { total, ...picker, products }) });
      }
      if (action === 'type-product-ids') { assert.deepEqual(spuIds, ['123']); return outcome({}); }
      if (action === 'query-product-ids') { assert.deepEqual(spuIds, ['123']); narrowed = true; return outcome({}); }
      if (action === 'open-page-sizes') { assert.equal(expectedTotal, total); return outcome({}); }
      if (action === 'choose-page-size') {
        assert.equal(size, 100);
        picker.staleSize = picker.pageSize;
        picker.pageSize = size;
        return outcome({});
      }
      if (action === 'select-all') {
        assert.equal(expectedPage, picker.page);
        assert.equal(expectedTotal, total);
        picker.selectedCount = Math.min(picker.page * picker.pageSize, total);
        picker.selectedAll = true;
        return outcome({});
      }
      if (action === 'next-page') {
        assert.equal(picker.selectedCount, 100);
        picker.page++;
        picker.selectedAll = false;
        return outcome({});
      }
      if (action === 'confirm-products') {
        assert.equal(picker.selectedCount, total);
        picker = null;
        confirmed = true;
        picked = total;
        return outcome({});
      }
      if (action === 'generate-template') {
        assert.equal(picked, expectedTotal);
        assert.equal(confirmed, true);
        exports++;
        return outcome({});
      }
      assert.fail('unexpected action: ' + action);
    } },
  };
  const run = () => prepareHostedTemuExcel(scope, { api,
    analyze: async (bytes, request) => {
      assert.deepEqual(request.inventory, { account: scope.shopName, complete: true, products: scope.inventory });
      if (bytes[4] === 1) return { activityTheme: '5-长期活动-官方大促', candidateCount: 135,
        eligibleRows: [offered], eligibleSpuIds: ['123'] };
      assert.equal(request.sourceTabId, scope.tabId);
      assert.equal(request.activityTheme, '5-长期活动-官方大促');
      return { activityTheme: request.activityTheme, candidateCount: 1,
        eligibleRows: [{ ...offered, price: newPrice }], eligibleSpuIds: ['123'] };
    },
    stage: async (request) => {
      staged++;
      assert.equal(request.expectedProductCount, 1);
      assert.equal(request.name, workbookName);
      assert.equal(request.bytes[4], 2);
      assert.equal(request.analysis.candidateCount, 1);
      return { ok: true, staged: true, submitted: false };
    },
    prepareScene: async ({ tabId, siteName }) => {
      scenes++;
      assert.equal(tabId, scope.tabId);
      assert.equal(siteName, '英国站');
      return { ok: sceneAvailable, selectedCount: sceneAvailable ? 1 : 0 };
    },
    previewImport: async ({ expectedRows, sessionCount }) => {
      assert.equal(expectedRows, 1);
      assert.equal(sessionCount, 1);
      return { ok: true, submitted: false, accepted: 1, rejected: 0 };
    },
  });
  return { actions, run, calls: () => ({ exports, staged, scenes }) };
}

test('pages an official export, regenerates the exact qualifying SPUs, attaches and selects one scene', async () => {
  const { actions, run, calls } = makeRunner({ hydrationPolls: 2 });
  const result = await run();
  assert.deepEqual(calls(), { exports: 2, staged: 1, scenes: 1 });
  assert.deepEqual(actions.filter(action => action === 'select-all'), Array(3).fill('select-all'));
  assert.equal(actions.filter(action => action === 'choose-type').length, 4);
  assert.equal(result.status, 'staged');
  assert.equal(result.candidateCount, 135);
  assert.equal(result.filledCount, 1);
  assert.equal(result.sessionCount, 1);
  assert.equal(result.importAccepted, 1);
});

test('a changed official quote never reaches attachment, and a missing scene leaves a partial form', async () => {
  const changed = makeRunner({ newPrice: 31.11 });
  assert.equal((await changed.run()).status, 'qualified');
  assert.deepEqual(changed.calls(), { exports: 2, staged: 0, scenes: 0 });
  const missing = makeRunner({ sceneAvailable: false });
  const result = await missing.run();
  assert.equal(result.status, 'attached');
  assert.equal(result.filledCount, 1);
  assert.equal(result.sessionCount, undefined);
});

test('an explicit native response ends the export once with its stage, code and safe reason', async () => {
  const nativeFailure = { platformCode: '4000000', reason: 'Temu 生成模板失败（错误码 4000000），系统异常。' };
  const { calls, actions, run } = makeRunner({ nativeFailure });
  const result = await run();
  assert.deepEqual(calls(), { exports: 1, staged: 0, scenes: 0 });
  assert.deepEqual(actions.filter(action => action === 'read' || action === 'close'), ['read', 'close']);
  assert.equal(result.failureCode, 'template-export-rejected');
  assert.deepEqual(result.exportFailure, { stage: 'template-export', ...nativeFailure });
  assert.equal(result.issue, nativeFailure.reason);
});

test('a matching prefix cannot open a template when the product category is apparel or unknown', async () => {
  const inventory = [{ id: '123', country: 'UK', sourceSku: 'UK-1', listed: true, category: '男士卫衣' },
    { id: '456', country: 'UK', sourceSku: 'UK-2', listed: true }];
  const api = { tabs: { update: () => assert.fail('out-of-scope goods must never reach the template') } };
  const result = await prepareHostedTemuExcel({ ...scope, inventory,
    policy: { ...scope.policy, requiredCategory: '马克杯、咖啡杯' } }, { api });
  assert.equal(result.status, 'no-candidates');
});

for (const mode of ['visible-only', 'complete', 'missing-native', 'early-registration']) test(
  `native preflight discovers the requested site and classifies ${mode} topic coverage without selecting goods`, async () => {
  const coverage = mode === "visible-only" ? mode : "complete";
  const asOf = Date.parse('2026-12-02T08:00:00Z');
  const makeCampaign = name => ({ name, dates: '2026-12-01 ～ 2026-12-03', rules: { minQuantity: 20 } });
  const inventory = [{ id: '123', skuId: '901', country: '德国站、法国站', listed: true },
    { id: '124', skuId: '902', country: '德国站', listed: true }];
  const policy = { kind: 'workbookReference', book: { quotes: [
    { country: '德国', currency: 'CNY', floor: 58 }, { country: '法国', currency: 'CNY', floor: 65 },
  ] }, bindings: [], marginPct: 20 };
  const actions = [];
  let url, siteMenuOpen = false;
  const selectedTypes = [];
  const api = {
    tabs: { get: async () => ({ url }), update: async (_id, route) => { url = route.url; } },
    scripting: { executeScript: async ({ func, args: [step] }) => {
      const { action } = step;
      actions.push([func.name, action]);
      const outcome = result => [{ frameId: 0, result: { ok: true, ...result } }];
      if (func.name === 'operateTemuExcelTopics') {
        if (action === 'catalog') return outcome({ campaigns: [makeCampaign('原生可选活动'), ...(mode === 'early-registration'
          ? [{ name: '周末专场', dates:'2026-12-04 ～ 2026-12-07', rules:{minQuantity:20}, registrationOpen:true }] : [])] });
        if (action === 'open') return outcome({});
        if (action === 'available') return outcome({ rowCount: mode === 'missing-native' || mode === 'early-registration' ? 2 : 1,
          selectableCount: mode === 'missing-native' || mode === 'early-registration' ? 2 : 1, coverage,
          ...(coverage === 'complete' && { nativeTotal: 1, unavailable: step.topics.flatMap((topic, index) =>
            topic.topicName === '目录中但原生未出现的活动' ? [{ index, reason: 'not-in-picker' }] : []) }),
          availableIndices: step.topics.flatMap((topic, i) => topic.topicName === '原生可选活动' || topic.topicName === '周末专场' && topic.registrationOpen ? [i] : []) });
        assert.fail(`unexpected topic action ${action}`);
      }
      if (action === 'inspect-entry') {
        const attempts = actions.filter(([, step]) => step === 'inspect-entry').length;
        if (attempts === 1) throw Error('Frame with ID 0 was removed.');
        if (attempts === 2) return outcome({ ok: false, code: 'shop-changed', reason: '店铺正在更新' });
        return outcome({ ready: true });
      }
      if (action === 'open') return outcome({});
      if (action === 'inspect') return outcome({ stage: 'template', selectedTypes, siteMenuOpen });
      if (action === 'choose-type') { selectedTypes.push(step.type); return outcome({}); }
      if (action === 'open-sites') { siteMenuOpen = true; return outcome({}); }
      if (action === 'read-sites') return outcome({ options: ['英国站', '德国站', '法国站'], selectedSites: [] });
      if (action === 'dismiss-sites') { siteMenuOpen = false; return outcome({}); }
      assert.fail(`unexpected preflight action ${action}`);
    } },
  };
  const campaigns = [{ name: '官方大促', section: '营销活动', dates: '长期有效', rules: { minQuantity: 30 } },
    makeCampaign('目录中但原生未出现的活动'), ...(mode === 'early-registration'
      ? [{ name:'周末专场', dates:'2026-12-04 ～ 2026-12-07', rules:{minQuantity:20} }] : [])];
  const result = await prepareHostedTemuExcel({ ...scope, site: '欧盟地区', inventory, policy, campaigns,
    requestedSites: ['法国站'], discoverOnly: true }, { api, now: () => asOf });
  assert.equal(actions.filter(([f, a]) => f === 'operateTemuCampaignExcel' && a === 'open').length, 1);
  assert.equal(result.status, 'discovered', result.issue);
  assert.deepEqual(result.sites, ['法国站']);
  assert.deepEqual(result.productIds, ['123']);
  assert.deepEqual(result.workbookActivities.activityTypes, ['官方大促']);
  assert.deepEqual(result.workbookActivities.topics.map(topic => topic.topicName), ['原生可选活动', ...(mode === 'early-registration' ? ['周末专场'] : [])]);
  assert.equal(result.missingTopicCount, mode === 'complete' || mode === 'early-registration' ? 0 : 1);
  if (mode === 'missing-native') assert.equal(result.topicCoverage.unmatchedNative, 1);
  assert.equal(result.unavailableTopicCount, coverage === 'complete' ? 1 : 0);
  assert.equal(result.topicCoverage.pickerTotal, coverage === 'complete' ? 1 : null);
  if (coverage === 'complete') assert.deepEqual(result.topicCoverage.unavailable, [
    { name: '目录中但原生未出现的活动', dates: '2026-12-01 ～ 2026-12-03', reason: 'not-in-picker' },
  ]);
  assert.ok(!actions.some(([, action]) => ['type-product-ids', 'generate-template', 'select', 'choose-sites'].includes(action)));
});

for (const mode of ['whole', 'independent', 'fresh', 'fresh-blank', 'index', 'batch500']) test(`Netherlands native picker scope ${mode}`, async () => {
  const independent = mode !== 'whole';
  const site = '荷兰站';
  const ids = Array.from({ length: 1299 }, (_, index) => String(10000 + index));
  const noneligible = ids[302];
  const batch = mode === 'batch500' ? ids.slice(500,1000) : null;
  let filteredIds = ids;
  const expectedSelected = batch ? 500 : independent ? 1299 : 1298;
  const inventory = ids.map(id => ({ id, skuId: `7${id}`, country: site, listed: true }));
  const policy = { kind: 'workbookReference', book: { quotes: [{ country: '荷兰', currency: 'CNY', floor: 58 }] },
    bindings: [], marginPct: 20 };
  const campaigns = [{ name: '官方大促', section: '营销活动', dates: '长期有效', rules: { minQuantity: 30 } }];
  let url, siteSelected, typeSelected, picker, generated = 0;
  const advances = [], selected = [];
  const fresh = mode === 'fresh' || mode === 'fresh-blank';
  const marketing = 'https://agentseller.temu.com/activity/marketing-activity';
  if (fresh) url = mode === 'fresh' ? marketing : 'about:blank';
  const api = {
    tabs: { get: async () => ({ url }), update: async (_id, route) => {
      if (fresh) assert.equal(route.url, marketing, 'a fresh independent tab never revisits about:blank');
      url = route.url;
    } },
    scripting: { executeScript: async ({ func, args: [step] }) => {
      const { action, expectedTotal, expectedPage } = step;
      const outcome = result => [{ frameId: 0, result: { ok: true, ...result } }];
      if (func.name === 'observeTemuCampaignExcel') return outcome({ state: 'captured', name: workbookName, bytes: capturedBytes() });
      if (action === 'inspect-entry') return outcome({ ready: true });
      if (action === 'open' || action === 'open-sites') return outcome({});
      if (action === 'choose-type') { typeSelected = step.type; return outcome({}); }
      if (action === 'read-sites') return outcome({ options: [site], selectedSites: siteSelected ? [site] : [] });
      if (action === 'choose-sites') {
        assert.deepEqual(step.sites, [site]);
        assert.deepEqual(step.expectedTypes, [typeSelected]);
        siteSelected = site;
        return outcome({ selectedTypes: [typeSelected], selectedSites: [site] });
      }
      if (action === 'open-products') { picker = { page: 1, pageSize: 20 }; return outcome({}); }
      if (action === 'type-product-ids' || action === 'query-product-ids') {
        assert.deepEqual(step.spuIds, batch);
        if (action === 'query-product-ids') filteredIds = batch;
        return outcome({});
      }
      if (action === 'inspect') return outcome({ stage: picker ? 'products' : 'template', selectedTypes: typeSelected ? [typeSelected] : [],
        site: siteSelected, selectedSites: siteSelected ? [site] : [], templateProductCount: selected.length,
        ...(picker && { ...picker, total: filteredIds.length, selectedCount: selected.length,
          products: filteredIds.slice((picker.page - 1) * picker.pageSize, picker.page * picker.pageSize).map(id => id === noneligible
            ? { id: '99999', sites: ['法国站'] } : { id, sites: [site] }) }), });
      if (action === 'open-page-sizes') { assert.equal(expectedPage, 1); return outcome({}); }
      if (action === 'choose-page-size') { picker.pageSize = step.size; return outcome({}); }
      if (action === (independent ? 'select-native-country-page' : 'select-scoped')) {
        assert.equal(step.expectedSelectedBefore, selected.length);
        assert.equal(expectedTotal, filteredIds.length);
        if (!independent) assert.ok(!step.spuIds.includes('99999'));
        selected.push(...step.spuIds);
        return outcome({ selectedCount: selected.length });
      }
      if (action === 'next-page') {
        assert.equal(picker.page, expectedPage);
        assert.equal(step.expectedSelectedCount, selected.length);
        advances.push(expectedPage);
        picker.page++;
        return outcome({});
      }
      if (action === 'confirm-products') {
        assert.equal(expectedPage, Math.ceil(filteredIds.length / 100));
        assert.equal(step.expectedSelectedCount, expectedSelected);
        picker = null;
        return outcome({});
      }
      if (action === 'generate-template') { generated++; assert.equal(expectedTotal, expectedSelected); return outcome({}); }
      assert.fail(`Unexpected whole-site action ${action}`);
    } },
  };
  const result = await prepareHostedTemuExcel({ ...scope, site, inventory, policy, campaigns, ...(independent ? { independentSite: true, freshSiteTab: fresh } : { wholeSite: true, productIds: ids }),
    requestedSites: [site], ...(batch && {batchProductIds: batch}), ...(mode === 'index' && {indexNativeProducts:true}), workbookActivities: { activityTypes: ['官方大促'], topics: [] } }, {
    api,
    analyzeBatch: async (_bytes, input) => {
      assert.equal(input.sourceProductCount, expectedSelected);
      if (independent) { assert.equal(input.wholeSite, true); assert.deepEqual(input.sites, [site]); }
      assert.equal(input.inventory.products.length, batch ? 500 : 1298);
      return { candidateCount: 1298, priceRowCount: 0 };
    },
  });
  if (mode === 'index') {
    assert.equal(result.status, 'indexed', result.issue);
    assert.deepEqual(result.templateProductIds, ids.map(id => id === noneligible ? '99999' : id));
    assert.equal(selected.length,0);
    assert.equal(generated,0);
    return;
  }
  assert.equal(result.status, 'no-match', result.issue);
  assert.equal(generated, 1);
  assert.equal(result.templateProductCount, expectedSelected);
  assert.deepEqual(advances, Array.from({ length: Math.ceil(filteredIds.length / 100) - 1 }, (_, index) => index + 1));
  assert.deepEqual(result.templateProductIds, batch || (independent ? ids.map(id => id === noneligible ? '99999' : id) : ids.filter(id => id !== noneligible)));
});

for (const scopeType of ['group', 'country', 'multicountry']) test(`a regional workbook policy safely selects its native ${scopeType} scope`, async () => {
  const site = '欧盟地区';
  const nativeGroup = scopeType === 'group';
  const multiCountry = scopeType === 'multicountry';
  const expectedLabels = nativeGroup ? [site] : multiCountry ? ['德国站', '意大利站'] : ['德国站'];
  const expectedLabel = multiCountry ? site : expectedLabels[0];
  const expectedMarket = !nativeGroup && !multiCountry ? '德国' : site;
  const expectedSearchIds = nativeGroup || multiCountry ? ['123', '124'] : ['123'];
  const eligibleId = nativeGroup || multiCountry ? '124' : '123';
  const inventory = [
    { id: '123', skuId: '901', country: '德国站、法国站', listed: true },
    { id: '124', skuId: '902', country: '意大利站', listed: true },
    { id: '125', skuId: '903', country: '英国站', listed: true },
  ];
  const quotes = [{ country: '德国', currency: 'CNY', floor: 58 }, { country: '英国', currency: 'CNY', floor: 74 }];
  if (multiCountry) quotes.push({ country: '意大利', currency: 'CNY', floor: 65 });
  const policy = { kind: 'workbookReference', book: { quotes }, bindings: [], marginPct: 20 };
  const campaigns = [{ name: '官方大促', section: '营销活动', dates: '长期有效', rules: { minQuantity: 30 } }];
  const actions = [];
  let url, type, picker, queried, count, confirmed;
  const selectedSites = [];
  const api = {
    tabs: {
      get: async () => ({ url }),
      update: async (_id, route) => { url = route.url || url; },
    },
    scripting: { executeScript: async ({ func, args: [step] }) => {
      assert.equal(step.expectedAccount, scope.shopName);
      actions.push(step.action);
      const outcome = result => [{ frameId: 0, result: { ok: true, ...result } }];
      if (func.name === 'observeTemuCampaignExcel') return outcome({ state: 'captured', name: workbookName, bytes: capturedBytes() });
      switch (step.action) {
        case 'open':
          return outcome({});
        case 'choose-type':
          type = step.type;
          return outcome({});
        case 'open-sites':
          return outcome({});
        case 'read-sites':
          return outcome({ selectedSites: [...selectedSites], options: nativeGroup ? [site] : ['英国站', '德国站', '意大利站'] });
        case 'choose-sites':
          assert.deepEqual(step.sites, expectedLabels);
          assert.deepEqual(step.expectedTypes, [type]);
          selectedSites.push(...step.sites);
          return outcome({ selectedTypes: [type], selectedSites: [...selectedSites] });
        case 'open-products':
          picker = true;
          count = 0;
          return outcome({});
        case 'inspect':
          return outcome({ stage: picker ? 'products' : 'template', selectedTypes: type ? [type] : [],
            site: selectedSites.length === 1 ? selectedSites[0] : '', selectedSites: [...selectedSites],
            templateProductCount: confirmed ? 1 : null,
            ...(picker && { total: queried ? multiCountry ? 2 : 1 : 1600, selectedCount: count, page: 1, pageSize: 20,
              products: queried ? [{ id: eligibleId, site: expectedLabel,
                sites: multiCountry ? ['意大利站', '西班牙站'] : expectedLabels, selected: count > 0 },
                ...(multiCountry ? [{ id: '123', site: '保加利亚站', sites: ['保加利亚站'], selected: false }] : [])]
                : [{ id: '999', site: expectedLabel, selected: false }] }),
          });
        case 'type-product-ids':
        case 'query-product-ids':
          assert.deepEqual(step.spuIds, expectedSearchIds);
          if (step.action === 'query-product-ids') queried = true;
          return outcome({});
        case 'select-scoped':
          assert.equal(queried, true);
          assert.equal(step.expectedTotal, multiCountry ? 2 : 1);
          assert.deepEqual(step.sites, expectedLabels);
          assert.deepEqual(step.spuIds, [eligibleId]);
          count = 1;
          return outcome({ pending: false, selectedCount: count });
        case 'confirm-products':
          assert.equal(step.expectedSelectedCount, 1);
          picker = false;
          confirmed = true;
          return outcome({});
        case 'generate-template':
          assert.equal(step.expectedTotal, 1);
          return outcome({});
        default:
          assert.fail('Unexpected action ' + step.action);
      }
    } },
  };
  const result = await prepareHostedTemuExcel({ ...scope, site, inventory, policy, campaigns }, {
    api,
    analyzeBatch: async (_bytes, input) => {
      assert.deepEqual(input.inventory.products, inventory.filter(product => product.id === eligibleId));
      assert.equal(input.sourceProductCount, 1);
      assert.equal(input.site, expectedMarket);
      assert.deepEqual(input.sites, multiCountry ? expectedLabels : undefined);
      assert.deepEqual(input.capturedActivityTypes, ['官方大促']);
      assert.equal(input.policy, policy);
      return { candidateCount: 1, priceRowCount: 5, stockRowCount: 1, productCount: 1, minimumPriceCny: 70,
        themes: [{ activityType: '官方大促', activityTheme: '5-长期活动-官方大促', ...(multiCountry && { sites: ['意大利'] }) }] };
    },
    stageBatch: async request => {
      assert.equal(request.expectedSite, expectedLabel);
      assert.deepEqual(request.expectedSites, multiCountry ? expectedLabels : undefined);
      return { ok: true, staged: true, submitted: false };
    },
    prepareScene: async ({ siteName, activitySites }) => {
      assert.equal(siteName, expectedLabel);
      assert.deepEqual(activitySites, multiCountry ? [{ type: '官方大促', siteName: '意大利站' }] : undefined);
      return { ok: true, selectedCount: 1 };
    },
    previewImport: async ({ expectedRows }) => {
      assert.equal(expectedRows, 1);
      return { ok: true, submitted: false, accepted: 1, rejected: 0 };
    },
  });
  assert.equal(result.importStatus, 'validated', result.issue);
  assert.equal(result.importAccepted, 1);
  assert.equal(result.qualifyingSkuCount, 5);
  assert.equal(result.importItemCount, 1);
  assert.equal(result.templateProductCount, 1);
  assert.equal(result.site, expectedLabel);
  assert.deepEqual(result.sites, expectedLabels);
  assert.equal(result.requestedSite, scopeType === 'country' ? site : undefined);
  assert.equal(actions.filter(action => action === 'select-scoped').length, 1);
  assert.equal(actions.filter(action => action === 'choose-sites').length, 1);
  assert.equal(actions.filter(action => action === 'read-sites').length, 1);
});

test('fresh country tab waits for its existing seller navigation, never issues a blank reset or needs focus', async()=>{
  const api={tabs:{
    get:async()=>({url:'about:blank',pendingUrl:'https://agentseller.temu.com/activity/marketing-activity'}),
    update:async()=>assert.fail('no second navigation of a newly created seller tab'),
  }};
  let reads=0;
  api.tabs.get=async()=>++reads===1 ? {url:'about:blank',pendingUrl:'https://agentseller.temu.com/activity/marketing-activity',active:false}
    : {url:'https://agentseller.temu.com/activity/marketing-activity',active:false};
  api.scripting={executeScript:async step=>{
    assert.equal(step.args[0].action,'inspect-entry');
    return [{frameId:0,result:{ok:true,ready:true,drawerOpen:true}}];
  }};
  const result=await prepareHostedTemuExcel({tabId:15,shopName:'店铺',site:'欧盟地区',requestedSites:['爱尔兰站'],
    independentSite:true,freshSiteTab:true,inventory:[{id:'123',skuId:'678',country:'爱尔兰站',listed:true}],
    policy:{kind:'workbookReference',book:{quotes:[{country:'爱尔兰',currency:'CNY',floor:58}]}},
    campaigns:[{name:'官方大促',section:'直降促销活动',dates:'长期有效',rules:{minQuantity:30}}],
    workbookActivities:{activityTypes:['官方大促'],topics:[]}}, {api});
  assert.equal(result.failureCode,'site-tab-initialization');
  assert.equal(result.exportRequested,false);assert.equal(result.submitted,false);
  assert.match(result.issue,/已有打开的报名抽屉/);
});
