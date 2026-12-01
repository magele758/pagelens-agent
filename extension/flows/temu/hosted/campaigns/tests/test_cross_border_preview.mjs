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
  id: 'visible-1', name: '限时秒杀', account: 'ZHIYOU ONE',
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
      tab: { id: 90, windowId: 9 }, name: 'ZHIYOU ONE',
      release: async () => { calls.push(['releaseSession']); },
    }),
    loadPricing: async () => ({ book, bindings: [] }),
    link: async (snapshot) => snapshot,
    scan: async ({ expectedAccount }) => {
      assert.equal(expectedAccount, 'ZHIYOU ONE');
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
    platform: 'temu', shopName: 'ZHIYOU ONE', minMargin: 20, ...params,
  }, { signal: new AbortController().signal, approved }, deps);
  return { calls, run };
}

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
