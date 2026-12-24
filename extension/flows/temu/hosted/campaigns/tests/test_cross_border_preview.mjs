import assert from 'node:assert/strict';
import test from 'node:test';
import { executeCampaignPreview } from '../../../../../integrations/cross-border/campaign-preview.js';

const now = Date.parse('2026-11-30T08:00:00Z');
const product = {
  id: '440001', skuId: '550001', title: '松枝连帽卫衣', sourceSku: 'POD-001-WHITE-S',
  pricingStyle: '9.运动型夹克', country: 'US', currency: 'CNY', price: 240,
  stock: 50, listed: true, listedAt: '2026-11-27T08:00:00Z',
};
const offer = { productId: product.id, skuId: product.skuId, currency: 'CNY', maxPrice: 200 };
const campaign = {
  id: 'visible-1', name: '限时秒杀', account: 'SAMPLE SHOP',
  rules: { confirmed: true, minQuantity: 30, currency: 'CNY' },
  eligibleIds: [product.id], offers: [offer],
};
const quote = { style: '9.运动型夹克', country: '美国', currency: 'CNY', activity: 175, costAfterSales: 145 };
const book = { source: '/跨境/工作表.xlsx', inventory: [{ name: quote.style }], quotes: [quote] };
const url = 'https://agentseller.temu.com/activity/marketing-activity/detail?activityId=17';

function harness(overrides = {}) {
  const calls = [];
  const deps = {
    now: () => now,
    api: {
      permissions: { contains: async () => true },
      tabs: {
        create: async (value) => { calls.push(['createTab', value]); return { id: 91, windowId: 9 }; },
        remove: async (id) => { calls.push(['removeTab', id]); },
        update: async (id, value) => { calls.push(['showTab', id, value]); },
      },
      windows: { update: async (id, value) => { calls.push(['focusWindow', id, value]); } },
    },
    session: async () => ({
      tab: { id: 90, windowId: 9 }, name: 'SAMPLE SHOP',
      release: async () => { calls.push(['releaseSession']); },
    }),
    loadPricing: async () => ({ book, bindings: [] }),
    link: async (snapshot) => snapshot,
    scan: async ({ expectedAccount }) => {
      assert.equal(expectedAccount, 'SAMPLE SHOP');
      calls.push(['scan']);
      return { campaigns: [campaign], products: [product], coverage: { catalog: true, products: true } };
    },
    prefill: async ({ items, campaign: selected }) => {
      assert.equal(selected.id, campaign.id);
      calls.push(['prefill', items]);
      return { status: 'prefilled', filled: items, url };
    },
    ...overrides,
  };
  const run = (params, approved) => executeCampaignPreview({
    platform: 'temu', shopName: 'SAMPLE SHOP', ...params,
  }, { signal: new AbortController().signal, approved }, deps);
  return { calls, run };
}

test('the automatic traffic program uses a separate seller route and preserves the policy without touching marketing', async () => {
  const policy = { kind: 'suggestedPrice', skuPrefix: 'UK', minimumSuggestedCny: 28 };
  const { calls, run } = harness({
    scan: async () => assert.fail('traffic must not open marketing'),
    prefill: async () => assert.fail('traffic must not open a marketing enrollment form'),
    traffic: async ({ seller, site, policy: actual }) => {
      assert.equal(seller.name, 'SAMPLE SHOP');
      assert.equal(site, 'UK');
      assert.deepEqual(actual, policy);
      return { data: { status: 'empty', candidateCount: 0 }, issues: ['全球商品流量没有待开启商品。'] };
    },
  });
  const result = await run({ phase: 'auto', program: 'traffic', fullInventory: true, site: 'UK', enrollmentPolicy: policy });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.data.program, 'traffic');
  assert.equal(result.data.traffic.candidateCount, 0);
  assert.deepEqual(result.data.forms, []);
  assert.deepEqual(calls.map(([name]) => name), ['createTab', 'removeTab', 'releaseSession']);
  await assert.rejects(run({ phase: 'scan', program: 'traffic', site: 'UK' }), /活动核算参数不正确/);
});

test('SKU prefix scan uses the complete shop inventory and exact SKU-level CNY suggestions', async () => {
  const strategy = { skuPrefix: 'UK', minimumSuggestedCny: 28 };
  const british = { ...product, sourceSku: 'UK-001', country: 'GB' };
  const items = [
    british,
    { ...british, country: 'US', sourceSku: 'US-001' },
    { ...british, skuId: '550002', sourceSku: 'UK-002' },
    { ...british, skuId: '550003', sourceSku: 'UK-003' },
    { ...british, skuId: '550004', sourceSku: 'UK-004', country: 'US' },
    { ...british, skuId: '550005', sourceSku: 'UK-005', listed: false },
    { ...british, skuId: '550006', sourceSku: 'ITEM-UK' },
    { ...british, skuId: '550007', sourceSku: 'UK-007' },
  ];
  const actual = { ...offer, eligible: true, suggestedCurrency: 'CNY', suggestedPrice: 28 };
  const offers = [
    actual,
    { ...actual, skuId: '550002', suggestedPrice: 27.99 },
    { ...actual, skuId: '550003', suggestedCurrency: 'USD' },
    { ...actual, skuId: '550004' },
    { ...actual, skuId: '550005' },
    { ...actual, skuId: '550006' },
    { ...offer, eligible: true, skuId: '550007', maxPrice: 200, referencePrice: 120 },
  ];
  const { calls, run } = harness({
    loadPricing: () => assert.fail('strategy must not load Excel'),
    link: () => assert.fail('strategy must not resolve price-table bindings'),
    prefill: () => assert.fail('strategy must not prefill'),
    scan: async options => {
      assert.equal(options.fullInventory, true);
      assert.equal(options.readOnlySuggestedPrices, true);
      assert.equal(options.expectedAccount, 'SAMPLE SHOP');
      assert.equal(options.site, '英国');
      assert.equal(options.skuPrefix, 'UK');
      return {
        campaigns: [{ ...campaign, offers, suggestionCoverage: 'complete' }],
        products: items, coverage: { catalog: true, products: true },
        inventory: { complete: true, pages: 2, productCount: 831 },
      };
    },
  });
  const params = { phase: 'scan', site: '英国站', strategy };
  const result = await run({ ...params, shopName: 'Sample shop' });
  assert.equal(result.status, 'needs_review', 'unknown offer origins are not a definitive no-match');
  assert.deepEqual(result.data.strategy, strategy);
  assert.equal(result.data.inventoryProductCount, 831);
  assert.equal(result.data.productCount, 1);
  assert.equal(result.data.skuCount, 4);
  assert.equal(result.data.verifiedSuggestionCount, 2);
  assert.equal(result.data.unverifiedCampaignCount, 1);
  assert.deepEqual(result.data.eligibleCampaigns, [{
    name: campaign.name,
    qualifyingSkuCount: 1,
    items: [{
      productId: british.id, skuId: british.skuId, title: british.title,
      sourceSku: british.sourceSku, country: '英国', price: 28, currency: 'CNY', suggestedCny: 28,
    }],
  }]);
  assert.deepEqual(calls.map(([entry]) => entry), ['createTab', 'removeTab', 'releaseSession']);
  for (const mismatch of [{ phase: 'prefill' }, { pricingSource: 'online' }, { minMargin: 1 },
    { spuIds: [british.id] }, { site: undefined }, { shopName: undefined }]) {
    await assert.rejects(run({ ...params, ...mismatch }, true), /活动核算参数不正确/);
  }
});

test('SKU scan with unidentified candidate site or gated activity distinguishes partial coverage from a complete zero', async () => {
  const params = { phase: 'scan', site: 'UK', strategy: { skuPrefix: 'POD-', minimumSuggestedCny: 25.5 } };
  const gated = { ...campaign, suggestionGate: true, offers: [] };
  const read = {
    campaigns: [gated], products: [{ ...product, country: 'GB' }],
    coverage: { catalog: true, products: true },
    inventory: { complete: true, pages: 2, productCount: 831 },
  };
  const { run } = harness({ scan: async () => read });
  const blocked = await run(params);
  assert.equal(blocked.status, 'needs_review');
  assert.equal(blocked.data.gatedCampaignCount, 1);
  assert.ok(blocked.data.issues.some(issue => issue.includes('同意规则')));
  read.campaigns = [{ ...campaign, offers: [], suggestionCoverage: 'complete', noEligibleOffers: true }];
  const empty = await run(params);
  assert.equal(empty.status, 'completed');
  assert.equal(empty.data.eligibleCampaignCount, 0);
  assert.ok(empty.data.issues.some(issue => issue.includes('已核实 1 个活动暂无可报名商品（限时秒杀）')));
  read.products = [{ ...product, country: undefined }];
  const unknown = await run(params);
  assert.equal(unknown.data.unresolvedSkuCount, 1);
  assert.equal(unknown.status, 'needs_review');
});

test('the scan receipt identifies the source of derived campaign suggestions', async () => {
  const params = { phase: 'scan', site: 'US', strategy: { skuPrefix: 'POD-', minimumSuggestedCny: 28 } };
  const read = {
    campaigns: [{ ...campaign, suggestionCoverage: 'complete', offers: [{
      ...offer, eligible: true, suggestedPrice: 28.83, suggestedCurrency: 'CNY',
      suggestedPriceSource: 'official-daily-discount',
    }] }],
    products: [product], coverage: { catalog: true, products: true },
    inventory: { complete: true },
  };
  const { run } = harness({ scan: async () => read });
  const result = await run(params);
  assert.equal(result.status, 'completed');
  assert.equal(result.data.eligibleCampaigns[0].items[0].suggestedCny, 28.83);
  assert.ok(result.data.issues.some(issue => issue.includes('1 条依据活动页的日常价和建议折扣换算')));
});

test('an invitation visible cap is shown as advisory when its currency is unverified', async () => {
  const params = { phase: 'scan', site: '英国站', strategy: { skuPrefix: 'UK', minimumSuggestedCny: 28 } };
  const observation = {
    productId: product.id, skcId: '555023', sourceSku: 'UK-mug', country: '英国站', dailyPrice: 29,
    referencePrice: 23.20, maxRate: 8,
  };
  const read = {
    campaigns: [{ ...campaign, offers: [], suggestionCoverage: 'partial', priceObservations: [
      observation, { ...observation, country: '美国站' }, { ...observation, skcId: '555029' },
    ] }],
    products: [{ ...product, skcId: '555023', sourceSku: 'UK-mug', country: 'UK' }],
    coverage: { catalog: true, products: true }, inventory: { complete: true },
  };
  const { run } = harness({ scan: async () => read });
  const result = await run(params);
  assert.equal(result.status, 'needs_review');
  assert.deepEqual(result.data.eligibleCampaigns, []);
  assert.ok(result.data.issues.some(issue => /可见 1 行.*上限 ¥23.20.*页面未明确币种/u.test(issue)));
});

test('scan computes eligible SKUs from workbook and platform cap without prefill', async () => {
  const { calls, run } = harness();
  const result = await run({ phase: 'scan' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data.book, { styleCount: 1, quoteCount: 1, source: '工作表.xlsx' });
  assert.equal(result.data.eligibleCampaigns.length, 1);
  const [eligible] = result.data.eligibleCampaigns;
  assert.match(eligible.ref, /^[a-f0-9]{64}$/);
  assert.equal(eligible.items[0].price, 200);
  assert.equal(eligible.items[0].margin, 27.5);
  assert.equal(eligible.items[0].quantity, 30);
  assert.deepEqual(calls.map(([entry]) => entry), ['createTab', 'scan', 'removeTab', 'releaseSession']);
});

test('the exact approved campaign is re-read and prefilled once, preserving its form tab', async () => {
  const { calls, run } = harness();
  const scan = await run({ phase: 'scan' });
  calls.length = 0;
  await assert.rejects(run({ phase: 'prefill', campaignRef: scan.data.eligibleCampaigns[0].ref }), /确认预填活动报名表/);
  assert.equal(calls.length, 0);
  const result = await run({ phase: 'prefill', campaignRef: scan.data.eligibleCampaigns[0].ref }, true);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data.form, { url, filledCount: 1 });
  assert.deepEqual(calls.map(([entry]) => entry), [
    'createTab', 'scan', 'prefill', 'showTab', 'focusWindow', 'releaseSession',
  ]);
});

test('shop-wide campaigns include older live goods at the selected site only and keep prefill scoped', async () => {
  const older = { ...product, skcId: '770001', listedAt: undefined };
  const overseas = { ...older, id: '440002', skcId: '770002', skuId: '550002', country: 'UK' };
  const unlisted = { ...older, id: '440003', skcId: '770003', skuId: '550003', listed: false };
  const offers = [offer, ...[overseas, unlisted].map(row => ({ ...offer, productId: row.id, skuId: row.skuId }))];
  const read = {
    campaigns: [{ ...campaign, offers, eligibleIds: offers.map(row => row.productId) }],
    products: [older, overseas, unlisted, { ...older, skuId: '550004' },
      { ...older, skuId: '550005', skcId: '770004' }, { ...older, skuId: '', skcId: '770005' }],
    coverage: { catalog: true, products: true },
    inventory: { complete: true, pages: 2, productCount: 3, skcCount: 5 },
  };
  const { run } = harness({
    scan: async ({ fullInventory, site }) => {
      if (fullInventory) assert.equal(site, '美国');
      return read;
    },
    prefill: async ({ items, requireSafeView }) => {
      assert.equal(requireSafeView, true);
      assert.deepEqual(items.map(item => item.skuId), [older.skuId]);
      return { status: 'prefilled', filled: items, url };
    },
  });
  assert.deepEqual((await run({ phase: 'scan', site: 'US' })).data.eligibleCampaigns, []);
  const wide = { site: 'US', fullInventory: true };
  const first = await run({ phase: 'scan', ...wide });
  assert.equal(first.status, 'completed');
  assert.equal(first.data.productCount, 1);
  assert.equal(first.data.inventoryComplete, true);
  assert.equal(first.data.inventoryProductCount, 3);
  assert.equal(first.data.inventorySkcCount, 5);
  assert.equal(first.data.scopedSkcCount, 2);
  const [only] = first.data.eligibleCampaigns;
  assert.equal(only.qualifyingSkuCount, 1);
  const prefilled = await run({ phase: 'prefill', campaignRef: only.ref, ...wide }, true);
  assert.equal(prefilled.status, 'completed');
  assert.equal(prefilled.data.form.filledCount, 1);
  read.inventory.complete = false;
  const partial = await run({ phase: 'prefill', campaignRef: only.ref, ...wide }, true);
  assert.equal(partial.status, 'needs_review');
  assert.equal(partial.data.form, undefined);
});

test('automatic campaign prefill keeps a verified batch of 260 eligible SKUs even when other activities are gated', async () => {
  const products = Array.from({ length: 260 }, (_, index) => ({ ...product,
    country: 'UK', skuId: String(600000 + index), sourceSku: 'UK-' + index, pricingStyle: undefined,
  }));
  const offers = products.map(row => ({ ...offer, skuId: row.skuId, suggestedPrice: 28, suggestedCurrency: 'CNY' }));
  const wrong = { ...products[0], skuId: '999000', sourceSku: 'US-001' };
  const notEnoughStock = { ...products[0], skuId: '999001', stock: 1 };
  const wrongPrice = { ...products[0], skuId: '999002' };
  const matched = { ...campaign, offers: [...offers,
    { ...offers[0], skuId: wrong.skuId }, { ...offers[0], skuId: notEnoughStock.skuId },
    { ...offers[0], skuId: wrongPrice.skuId, suggestedCurrency: 'USD' },
  ] };
  const { calls, run } = harness({
    loadPricing: async () => ({ bindings: [], campaignMarginPct: 25 }),
    scan: async opts => {
      assert.equal(opts.activeInventory, true);
      assert.equal(opts.parallelRead, true);
      assert.equal(opts.site, '英国');
      return {
        campaigns: [matched, { ...matched, id: 'gated', suggestionGate: true, rules: { confirmed: false } },
          { ...matched, id: 'traffic', name: '流量加速' }],
        products: [...products, wrong, notEnoughStock, wrongPrice], coverage: { catalog: true, products: true },
        inventory: { complete: true, pages: 2, productCount: 1 },
      };
    },
    prefill: async ({ items, requireSafeView, verifySeller }) => {
      assert.equal(requireSafeView, true);
      assert.equal(verifySeller, true);
      assert.equal(items.length, 260);
      assert.ok(items.every(item => item.price === 28 && item.quantity === 30 && item.quoteSource === 'seller-suggestion' && !('margin' in item)));
      return { status: 'prefilled', filled: items, url };
    },
  });
  const result = await run({ phase: 'auto', site: 'UK', fullInventory: true,
    enrollmentPolicy: { kind: 'suggestedPrice', skuPrefix: 'UK', minimumSuggestedCny: 28 },
  });
  assert.equal(result.status, 'needs_review', 'the verified batch is done but the unrelated gated activity is unresolved');
  assert.equal(result.data.minMargin, 25);
  assert.equal(result.data.eligibleCampaignCount, 1);
  assert.equal(result.data.filledSkuCount, 260);
  assert.equal(result.data.pendingFormCount, 0);
  assert.deepEqual(result.data.forms, [{ name: campaign.name, url, filledCount: 260, expectedCount: 260, complete: true }]);
  assert.deepEqual(calls.map(([call]) => call), ['createTab', 'showTab', 'focusWindow', 'releaseSession']);
});

test('automatic prefill bounds open forms and does not close tabs that hold verified input', async () => {
  let nextTab = 0;
  const opened = [], removed = [];
  const campaigns = Array.from({ length: 5 }, (_, i) => ({ ...campaign, id: String(i), name: `活动 ${i}` }));
  const { run } = harness({
    api: {
      permissions: { contains: async () => true },
      tabs: {
        create: async () => ({ id: ++nextTab, windowId: 9 }),
        remove: async id => { removed.push(id); },
        update: async () => {},
      },
      windows: { update: async () => {} },
    },
    scan: async () => ({ campaigns, products: [product], coverage: { catalog: true, products: true }, inventory: { complete: true } }),
    prefill: async ({ tabId, campaign, items }) => {
      opened.push([tabId, campaign.id]);
      return { status: 'prefilled', filled: items, url: url + campaign.id };
    },
  });
  const result = await run({ phase: 'auto', site: 'US', fullInventory: true });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.data.eligibleCampaignCount, 5);
  assert.equal(result.data.pendingFormCount, 2);
  assert.equal(result.data.forms.length, 3);
  assert.equal(nextTab, 3);
  assert.equal(opened.length, 3);
  assert.equal(removed.length, 0);
});

test('the scoped official template fallback preserves a staged file without claiming scene selection', async () => {
  const british = { ...product, sourceSku: 'UK-001', country: 'UK' };
  const policy = { kind: 'suggestedPrice', skuPrefix: 'UK', minimumSuggestedCny: 28 };
  const { calls, run } = harness({
    scan: async () => ({ campaigns: [{ ...campaign, rules: { confirmed: false }, suggestionGate: true }],
      products: [british], coverage: { catalog: true, products: true }, inventory: { complete: true } }),
    prefill: () => assert.fail('unverified catalog offer must not prefill'),
    prepareExcel: async ({ shopName, site, inventory, policy: requested }) => {
      assert.equal(shopName, 'SAMPLE SHOP');
      assert.equal(site, 'UK');
      assert.deepEqual(inventory, [british]);
      assert.deepEqual(requested, policy);
      return { status: 'attached', candidateCount: 135, qualifyingSkuCount: 44, filledCount: 44,
        activityType: '官方大促', url, issue: '尚未核实活动场次' };
    },
  });
  const result = await run({ phase: 'auto', site: 'UK', fullInventory: true, enrollmentPolicy: policy });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.data.forms[0].complete, false);
  assert.equal(result.data.officialTemplate.status, 'attached');
  assert.equal(result.data.pendingFormCount, 1);
  assert.equal(result.data.filledSkuCount, 44);
  assert.deepEqual(calls.map(([call]) => call), ['createTab', 'showTab', 'focusWindow', 'releaseSession']);
});

test('fallback matches the selected campaign, product and site on readback and prefill', async () => {
  const { calls, run } = harness();
  const scope = { site: 'US', keyword: '秒杀', activityIds: [campaign.id], spuIds: [product.id] };
  const scanned = await run({ phase: 'scan', ...scope });
  assert.equal(scanned.status, 'completed');
  assert.equal(scanned.data.eligibleCampaigns.length, 1);
  const [{ ref }] = scanned.data.eligibleCampaigns;
  assert.equal((await run({ phase: 'prefill', campaignRef: ref, ...scope }, true)).status, 'completed');
  calls.length = 0;
  for (const mismatch of [{ site: 'GB' }, { activityIds: ['unknown'] }, { spuIds: ['99999'] }, { keyword: '别的活动' }])
    assert.equal((await run({ phase: 'prefill', campaignRef: ref, ...scope, ...mismatch }, true)).status, 'needs_review');
  assert.ok(!calls.some(([entry]) => entry === 'prefill'));
});

test('online scan and prefill both use the dispatched version of the Tencent price sheet', async () => {
  const pricingSheet = {
    sourceUrl: 'https://docs.qq.com/sheet/exampleWorkbook', readAt: now - 1000,
    snapshotId: '9e698abc-1c78-4a8f-9bf5-70a36e516c91',
    quotes: [{ ...quote, listing: 240, floor: 150, costAfterSales: 155 }],
  };
  const { calls, run } = harness({
    loadPricing: async ({ book: onlineBook }) => {
      assert.equal(onlineBook.at, pricingSheet.readAt);
      return { book, bindings: [] };
    },
  });
  const online = { pricingSource: 'online', pricingSheet };
  const scanned = await run({ phase: 'scan', ...online });
  assert.equal(scanned.status, 'completed');
  assert.deepEqual(scanned.data.book, { styleCount: 1, quoteCount: 1, source: '腾讯文档', readAt: pricingSheet.readAt });
  const [match] = scanned.data.eligibleCampaigns;
  assert.equal(match.items[0].margin, 22.5);
  const filled = await run({ phase: 'prefill', campaignRef: match.ref, ...online }, true);
  assert.equal(filled.status, 'completed');
  assert.equal(calls.find(([entry]) => entry === 'prefill')[1][0].costAfterSales, 155);

  calls.length = 0;
  const afterSync = await run({
    phase: 'prefill', campaignRef: match.ref, ...online,
    pricingSheet: { ...pricingSheet, snapshotId: '2e698abc-1c78-4a8f-9bf5-70a36e516c92' },
  }, true);
  assert.equal(afterSync.status, 'needs_review');
  assert.ok(!calls.some(([entry]) => entry === 'prefill'));
});

test('an explicit online campaign never uses a previously imported workbook when the snapshot is missing', async () => {
  const { calls, run } = harness({ loadPricing: () => assert.fail('the local workbook must not be used') });
  const result = await run({ phase: 'scan', pricingSource: 'online' });
  assert.equal(result.status, 'needs_review');
  assert.match(result.message, /请先同步/u);
  assert.deepEqual(calls, []);
});

test('a changed campaign, unknown shop, missing workbook or currency mismatch stays read-only', async () => {
  const changed = harness();
  assert.equal((await changed.run({ phase: 'prefill', campaignRef: 'a'.repeat(64) }, true)).status, 'needs_review');
  assert.ok(!changed.calls.some(([entry]) => entry === 'prefill'));
  const wrongSeller = harness();
  assert.equal((await wrongSeller.run({ phase: 'prefill', shopName: '另一个店铺' }, true)).status, 'needs_review');
  assert.deepEqual(wrongSeller.calls, [['releaseSession']]);
  const noBook = harness({ loadPricing: async () => ({}) });
  assert.equal((await noBook.run({ phase: 'prefill' }, true)).status, 'needs_review');
  assert.deepEqual(noBook.calls, []);
  const otherCurrency = harness({
    scan: async () => ({
      campaigns: [campaign], products: [{ ...product, currency: 'USD' }],
      coverage: { catalog: true, products: true },
    }),
  });
  assert.equal((await otherCurrency.run({ phase: 'prefill' }, true)).data.eligibleCampaigns.length, 0);
  assert.ok(!otherCurrency.calls.some(([entry]) => entry === 'prefill'));
});

test('ambiguous or partially read campaigns are shown for review only', async () => {
  for (const coverage of [{ catalog: true, products: true }, { catalog: true, products: false }]) {
    const { calls, run } = harness({
      scan: async () => ({
        campaigns: [campaign, { ...campaign, id: 'another', name: '另一项秒杀' }],
        products: [product], coverage,
      }),
    });
    const result = await run({ phase: 'prefill' }, true);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.data.eligibleCampaigns.length, 2);
    assert.ok(!calls.some(([entry]) => entry === 'prefill'));
  }
});

test('whole-shop automation with recent identities uses the official workbook even if a direct form offered a match', async () => {
  let preparations = 0;
  const { run } = harness({
    loadPricing: async () => ({ book: { ...book, quotes: [{ ...quote, listing: 240, floor: 160 }] }, bindings: [] }),
    scan: async options => {
      assert.equal(options.workbookReference, true);
      return { campaigns: [campaign], products: [product], coverage: { catalog: true, products: true },
        workbookOnly: true, inventory: { complete: true, source: 'cache', workbookIdentityCache: true } };
    },
    prepareExcel: async ({ policy, inventory }) => {
      preparations++;
      assert.equal(policy.kind, 'workbookReference');
      assert.equal(policy.requireNativePriceBasis, true);
      assert.equal(inventory[0].stock, 50);
      return { status: 'no-match', templateProductCount: 1, qualifyingSkuCount: 0 };
    },
    prefill: () => assert.fail('historical cache must never trigger a direct activity form'),
  });
  await run({ phase: 'auto', site: '美国站', fullInventory: true });
  assert.equal(preparations, 1);
});

test('a price sheet without a positive CNY floor for the requested country cannot enable cross-day reuse', async () => {
  for (const row of [{ ...quote, floor: 0, listing: 240 }, { ...quote, listing: 240, floor: 160, country: '英国' },
    { ...quote, listing: 240, floor: 160, currency: 'USD' }]) {
    const { run } = harness({ loadPricing: async () => ({ book: { ...book, quotes: [row] } }),
      scan: async options => {
        assert.equal(options.workbookReference, false);
        return { campaigns: [], products: [], coverage: { catalog: true, products: true }, inventory: { complete: true } };
      } });
    await run({ phase: 'auto', site: '美国站', fullInventory: true });
  }
});

test('a failed native workbook produces a review receipt even with complete historical bindings', async () => {
  const { run } = harness({
    loadPricing: async () => ({ book: { ...book, quotes: [{ ...quote, listing: 240, floor: 160 }] }, bindings: [] }),
    scan: async () => ({ campaigns: [], products: [product], coverage: { catalog: true, products: true }, workbookOnly: true,
      inventory: { complete: true, source: 'cache', workbookIdentityCache: true } }),
    prepareExcel: async () => { throw Error('Temu 未返回原生模板'); },
    prefill: () => assert.fail('must not open a direct form'),
  });
  const result = await run({ phase: 'auto', site: '美国站', fullInventory: true });
  assert.equal(result.status, 'needs_review');
  assert.ok(result.data.issues.includes('Temu 未返回原生模板'));
});

test('automatic enrollment requires a complete Excel preview and reports the final receipt separately', async () => {
  for (const outcome of ['preview', 'confirmed', 'unknown', 'wrong-count']) {
    let clicks = 0;
    const { run } = harness({
      loadPricing: async () => ({ book: { ...book, quotes: [{ ...quote, listing: 240, floor: 160 }] }, bindings: [] }),
      scan: async () => ({ campaigns: [campaign], products: [product], coverage: { catalog: true, products: true },
        workbookOnly: true, inventory: { complete: true } }),
      prepareExcel: async ({ tabId, policy }, create, register) => {
        if (outcome !== 'preview') assert.equal(policy.requireExactPrice, true);
        register(tabId, outcome === 'wrong-count' ? 2 : 1, async () => { clicks++; return outcome; });
        return { tabId, url: 'https://agentseller.temu.com/activity/marketing-activity', status: 'staged',
          importStatus: 'validated', importAccepted: 1, importRejected: 0, filledCount: 1, qualifyingSkuCount: 1, submitted: false };
      },
    });
    const params = { phase: 'auto', site: '美国站', fullInventory: true, submitEnrollment: outcome !== 'preview' };
    if (params.submitEnrollment) await assert.rejects(run(params), /自动报名/);
    const result = await run(params, true);
    assert.equal(clicks, ['confirmed', 'unknown'].includes(outcome) ? 1 : 0, result.message);
    assert.equal(result.data.submitted === true, outcome === 'confirmed');
    if (outcome === 'unknown') assert.equal(result.status, 'submission_unknown');
  }
});

test('campaign workbook is bound to this shop, SKU and country without a local Excel dependency', async () => {
  const { run } = harness({ loadPricing: () => assert.fail('must not use unrelated local pricing') });
  const row = { ...quote, listing: 240, floor: 160, skuIds: [product.skuId] };
  const pricingSheet = { shopName: 'SAMPLE SHOP', shopId: '123', snapshotId: 'r1', quotes: [row] };
  const scan = patch => run({ phase: 'scan', pricingSource: 'campaign_workbook', pricingSheet: { ...pricingSheet, ...patch } });
  const ok = await scan({});
  assert.equal(ok.data.book.source, '店铺货盘');
  assert.equal(ok.data.unmatchedProducts, 0);
  assert.equal((await scan({ shopName: 'Other' })).status, 'needs_review');
  assert.equal((await scan({ quotes: [{ ...row, skuIds: ['111111'] }] })).data.unmatchedProducts, 1);
  assert.equal((await scan({ quotes: [{ ...row, country: '英国' }] })).data.unmatchedProducts, 1);
});
