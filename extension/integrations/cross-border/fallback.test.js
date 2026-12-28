import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { executeListing, listTemu } from './list.js';
import { executePricingPreview } from './pricing-preview.js';
import { executeCrossBorderTask } from './task.js';
import { inspectTemuSellerSite, readCurrentSellerSite } from './temu-current-site.js';
import { executeTemuShopProbe } from './temu-shop-probe.js';

const signal = new AbortController().signal;
const category = 'https://agentseller.temu.com/goods/create/category';
const editor = 'https://agentseller.temu.com/goods/edit?productDraftId=123';
const pricing = 'https://agentseller.temu.com/newon/product-select';

test('read-only shop probe reports only verified selectable sites and closes only its own tab', async () => {
  const tab = { url: category, id: 27, status: 'complete', windowId: 4 };
  let sellerName = 'Sample Shop A';
  const closed = [];
  const deps = {
    api: {
      permissions: { contains: async () => true },
      tabs: { create: async options => {
        assert.deepEqual(options, { url: category, active: false, windowId: 4 });
        return tab;
      }, get: async () => tab, remove: async id => { closed.push(id); } },
      scripting: { executeScript: async () => [{ result: { status: 'ready', name: sellerName } }] },
    },
    session: async () => ({ name: 'Sample Shop A', tab: { windowId: 4 }, release: async () => { closed.push('session'); } }),
    readCurrentSite: async () => '菲律宾',
    createCaller: () => async (name, args) => {
      assert.equal(name, 'temu_sites');
      assert.deepEqual(args, { tabId: 27 });
      return { ok: true, sites: [{ id: '英国站', disabled: false, selected: true },
        { id: '美国站', disabled: true }, { id: '菲律宾站', disabled: false }] };
    },
  };
  const input = { platform: 'temu' };
  const result = await executeCrossBorderTask({ action: 'temu_shop_probe', params: input }, { signal }, {
    temuShopProbe: (params, context) => executeTemuShopProbe(params, context, deps),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data, { platform: 'temu', shopName: 'Sample Shop A', sites: [
    { code: 'UK', name: '英国站' }, { code: 'PH', name: '菲律宾站' },
  ], currentSite: 'PH' });
  assert.deepEqual(closed, [27, 'session']);
  const moved = await executeTemuShopProbe(input, { signal }, { ...deps, createCaller: () => async () => {
    sellerName = '切换后的店铺';
    return { ok: true, sites: [{ id: '英国站', disabled: false }] };
  } });
  assert.equal(moved.status, 'needs_review');
  assert.deepEqual(moved.data, { platform: 'temu', sites: [] });
});

test('reads the active market in the authenticated seller tab, never the new-product form default', () => {
  const navigation = active => `<nav>${['全球', '美国', '欧区', '商家中心'].map(label =>
    `<div class="index-module__drItem___2UzKL${label === active ? ' index-module__active___3Jovd' : ''}">${label}</div>`).join('')}</nav>`;
  const filter = value => `<div><label>站点</label><div data-testid="beast-core-select-header"><input value="${value}"></div></div>`;
  const marketing = 'https://agentseller.temu.com/activity/marketing-activity';
  const inspect = (markup, url = marketing, options = {}) => {
    const dom = new JSDOM(markup, { url, runScripts: 'outside-only' });
    dom.window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
    try { return dom.window.eval(`(${inspectTemuSellerSite})(${JSON.stringify(options)})`); }
    finally { dom.window.close(); }
  };
  assert.equal(inspect(navigation('全球') + filter('')), '');
  assert.equal(inspect(navigation('全球') + filter('英国站')), '英国站');
  assert.equal(inspect(navigation('欧区')), '');
  assert.equal(inspect(navigation('欧区'), marketing, { includeRegion: true }), '欧区');
  assert.equal(inspect(navigation('全球'), marketing, { includeRegion: true }), '全球');
  assert.equal(inspect(navigation('全球') + filter('英国站'), marketing, { includeRegion: true }), '英国站');
  assert.equal(inspect(navigation('美国')), '美国站');
  assert.equal(inspect(navigation('美国') + filter('英国站')), '');
  assert.equal(inspect(navigation('全球') + filter('英国站') + filter('美国站')), '');
  assert.equal(inspect(navigation('美国') + filter('英国站'), category), '');
});

test('the latest same-window seller tab must still show the paired shop', async () => {
  const older = { id: 26, url: 'https://agentseller.temu.com/goods/list', status: 'complete', lastAccessed: 2 };
  const newer = { ...older, id: 27, active: true, lastAccessed: 1 };
  let currentName = 'Sample Shop A';
  const api = {
    permissions: { contains: async () => true },
    tabs: { query: async ({ windowId }) => { assert.equal(windowId, 4); return [older, newer]; },
      get: async () => newer },
    scripting: { executeScript: async ({ target, func }) => {
      assert.equal(target.tabId, newer.id);
      return [{ result: func === inspectTemuSellerSite ? '英国站' : { status: 'ready', name: currentName } }];
    } },
  };
  const seller = { tab: { windowId: 4 }, name: currentName };
  assert.equal(await readCurrentSellerSite(api, seller, signal), '英国站');
  currentName = 'Different shop';
  assert.equal(await readCurrentSellerSite(api, seller, signal), '');
});

test('runs the existing price preview with the synced quote, local binding, and verified current shop', async () => {
  const quote = { style: '卫衣', country: '美国', currency: 'CNY', listing: 20, floor: 15 };
  const params = {
    platform: 'temu', site: 'US', pricingSource: 'online', executionMode: 'demo',
    pricingSheet: { snapshotId: 'e84b823d-aed3-4017-a19b-80cfedeb78c4', sourceUrl: 'https://docs.qq.com/sheet/DZUppbmR6Y1ZFS1dJ',
      readAt: 100, quotes: [quote] },
  };
  let closed = 0;
  const result = await executeCrossBorderTask({ action: 'pricing_preview', params }, { signal }, {
    pricing: (input, context) => executePricingPreview(input, context, {
      api: { permissions: { contains: async () => true } },
      session: async () => ({ name: 'My Shop', tab: { windowId: 4 }, release: async () => { closed++; } }),
      loadPricing: async ({ book }) => ({ book, bindings: [{ alias: 'sku1', style: '卫衣', country: '美国' }],
        options: { decrement: 1.5, executionMode: 'live' } }),
      prepare: async options => {
        assert.equal(options.expectedShop, 'My Shop');
        assert.equal(options.site, 'US');
        assert.equal(options.windowId, 4);
        assert.equal(options.decrement, 1.5);
        assert.equal(options.executionMode, 'demo');
        assert.equal(options.approvedSubmission, false);
        assert.deepEqual(options.getQuote({ sku: 'SKU1', country: '美国站' }), quote);
        return { status: 'review', total: 2, filled: 1, skipped: 1, url: pricing,
          rows: [{ status: 'filled', previous: 20, adjusted: 17, amount: 18.5, floor: 15 }] };
      },
    }),
  });
  assert.equal(closed, 1);
  assert.equal(result.status, 'needs_review');
  const { rows, ...data } = result.data;
  assert.deepEqual(data, { platform: 'temu', site: 'US', shopName: 'My Shop', pricingSource: 'online',
    executionMode: 'demo', decrement: 1.5, total: 2, filled: 1, abandoned: 0, skipped: 1, submitted: false,
    form: { url: pricing, filledCount: 1, drawerOpen: true } });
  assert.equal(rows[0].baselineSource, 'original');
  assert.equal(rows[0].baseline, 20);
  assert.equal(rows[0].adjusted, 17);
});

test('uses the configured live mode only if the plugin is set to submit', async () => {
  const configured = { platform: 'temu', executionMode: 'configured', decrement: 0.75 };
  const result = await executePricingPreview(configured, { signal }, {
    api: { permissions: { contains: async () => true } },
    session: async () => ({ name: 'My Shop', tab: { windowId: 4 }, release: async () => {} }),
    loadPricing: async () => ({ book: { quotes: [{}] }, options: { decrement: 1, executionMode: 'live' } }),
    prepare: async options => {
      assert.equal(options.decrement, 0.75);
      assert.equal(options.executionMode, 'live');
      assert.equal(options.approvedSubmission, true);
      return { status: 'submission_unknown', total: 1, filled: 0, abandoned: 1, skipped: 0, url: pricing, reason: '请核对提交回执' };
    },
  });
  assert.equal(result.status, 'submission_unknown');
  assert.equal(result.data.abandoned, 1);
  assert.equal(result.data.submitted, false);
  assert.equal(result.data.form, undefined);
});

test('an explicit demo floor only fills uncovered CNY rows in the specified market', async () => {
  const real = { style: '卫衣', country: '美国', currency: 'CNY', floor: 15 };
  const deps = {
    api: { permissions: { contains: async () => true } },
    session: async () => ({ name: 'My Shop', tab: { windowId: 4 }, release: async () => {} }),
    loadPricing: async () => ({ book: { quotes: [real] }, options: { executionMode: 'live' } }),
    prepare: async options => {
      assert.equal(options.executionMode, 'demo');
      assert.equal(options.approvedSubmission, false);
      const candidate = { productId: '321', country: '美国站', currency: 'CNY' };
      assert.deepEqual(options.getQuote({ ...candidate, pricingStyle: '卫衣' }), real);
      assert.equal(options.getQuote({ ...candidate, country: '德国' }), null);
      assert.equal(options.getQuote({ ...candidate, currency: 'USD' }), null);
      const demo = options.getQuote(candidate);
      assert.deepEqual(demo, { country: '美国站', currency: 'CNY', floor: 1, floorSource: 'demo' });
      return { status: 'review', total: 1, filled: 1, skipped: 0, url: pricing,
        rows: [{ ...demo, status: 'filled', previous: 10, adjusted: 9.05, amount: 9 }] };
    },
  };
  const input = { platform: 'temu', site: 'US', executionMode: 'demo', demoFloor: 1 };
  const result = await executePricingPreview(input, { signal }, deps);
  assert.equal(result.status, 'completed');
  assert.equal(result.data.demoFloor, 1);
  assert.equal(result.data.rows[0].floorSource, 'demo');
  for (const invalid of [{ site: undefined }, { executionMode: 'configured' }, { demoFloor: 0.001 }])
    await assert.rejects(executePricingPreview({ ...input, ...invalid }, { signal }, deps), /参数不正确/);
});

test('price preview does not open a form for a different shop or unverified login', async () => {
  for (const name of ['Other Shop', '当前登录的 Temu 店铺']) {
    let closed = 0;
    const result = await executePricingPreview({ platform: 'temu', shopName: 'My Shop' }, { signal }, {
      api: { permissions: { contains: async () => true } },
      loadPricing: async () => ({ book: { quotes: [{}] } }),
      session: async () => ({ name, release: async () => { closed++; } }),
      prepare: async () => assert.fail('wrong destination'),
    });
    assert.equal(result.status, 'needs_review');
    assert.equal(closed, 1);
  }
});

test('listing uses the verified browser site and shop only when explicitly requested', async () => {
  const calls = [];
  const tab = { url: category, id: 27, status: 'complete', windowId: 1 };
  const options = [{ id: '美国站', selected: false }, { id: '英国站', selected: true }];
  const deps = {
    api: {
      tabs: { create: async () => tab, get: async () => tab },
      permissions: { contains: async () => true },
      scripting: { executeScript: async () => [{ result: { status: 'ready', name: 'Live Store' } }] },
    },
    openSession: async () => ({ name: 'Live Store', tab, release: async () => {} }),
    createCaller: () => async tool => tool === 'temu_sites' ? { ok: true, sites: options }
      : { ok: true, fields: [{ key: 'productName', value: 'Test' }] },
    replay: async ({ input }) => {
      calls.push(input.sites);
      return { status: 'ready-for-review', verificationComplete: true, draftUrl: editor };
    },
  };
  const params = { platform: 'temu', mode: 'fill', useCurrentShop: true, product: { title: 'Test' } };
  const run = input => executeListing(input, { approved: true, signal }, {
    materialize: async () => ({ root: '/tmp/test-listing', folder: 'product',
      product: { title: 'Test', categoryPath: ['服饰'], mainImages: ['/tmp/test-listing/product/a.jpg'] } }),
    temu: (...args) => listTemu(...args, deps),
  });
  const discovered = await run(params);
  assert.equal(discovered.status, 'completed');
  assert.equal(discovered.data.shopName, 'Live Store');
  assert.equal(discovered.data.site, '英国站');
  const supplied = await run({ ...params, site: 'US' });
  assert.equal(supplied.status, 'completed');
  assert.equal(supplied.data.site, 'US');
  assert.equal((await run({ ...params, shopName: 'wrong shop' })).status, 'needs_review');
  options[1].selected = false;
  assert.equal((await run(params)).status, 'needs_review');
  assert.deepEqual(calls, [['英国站'], ['美国站']]);
  await assert.rejects(run({ ...params, useCurrentShop: false }), /准确的店铺名称/);
});

test('quick pricing uses only confirmed shop and site rules with exact seller styles', async () => {
  const input = { platform: 'temu', shopId: '123', shopName: 'My Shop', site: '英国', decrement: 1,
    executionMode: 'configured', pricingSource: 'workbook_styles', revision: 'r1',
    styleFloors: [{ style: 'A2', floor: 152.94 }, { style: 'CCLY', floor: 125 }, { style: 'VOID', floor: null }] };
  const row = { currency: 'CNY', country: 'GB', skcCode: 'UK-A2-123' };
  const deps = {
    api: { permissions: { contains: async () => true } },
    session: async () => ({ name: 'My Shop', tab: { windowId: 4 }, release: async () => {} }),
    loadPricing: () => assert.fail('must not load cached quotes'),
    prepare: async ({ getQuote, approvedSubmission, executionMode, expectedMallId }) => {
      assert.equal(expectedMallId, input.shopId);
      assert.equal(approvedSubmission, executionMode === 'live');
      assert.equal(getQuote(row).floor, 152.94);
      assert.equal(getQuote({ ...row, skcCode: '', skuCodes: ['CCLY-123'] }).floor, 125);
      for (const patch of [{ skcCode: 'A20' }, { skcCode: 'DE-A2-123' }, { country: 'DE' }, { currency: 'USD' },
        { skuCodes: ['CCLY-123'] }, { skcCode: 'VOID' }, { skcCode: '', productName: 'A2' }])
        assert.equal(getQuote({ ...row, ...patch }), null);
      return { status: 'empty', total: 0, filled: 0, skipped: 0 };
    },
  };
  for (const executionMode of ['configured', 'demo']) {
    const res = await executePricingPreview({ ...input, executionMode }, { signal }, deps);
    assert.equal(res.data.executionMode, executionMode === 'configured' ? 'live' : 'demo');
    assert.equal(res.data.revision, 'r1');
  }
  for (const patch of [{ revision: '' }, { strategyFloor: 1 }, { styleFloors: [] },
    { styleFloors: [...input.styleFloors, { style: 'a2', floor: 2 }] }])
    await assert.rejects(executePricingPreview({ ...input, ...patch }, { signal }, deps), /参数不正确/);
});

test('both workbook readers use a background tab in the paired workbench window', async () => {
  const calls = [];
  const api = { tabs: { create: async options => { calls.push(options); } } };
  const url = 'https://docs.qq.com/sheet/Test?tab=foo';
  const read = async (_params, _context, { api }) => api.tabs.create({ url });
  for (const action of ['temu_workbook_read', 'pricing_sheet_read']) {
    await executeCrossBorderTask({ action, params: { platform: 'temu' } }, { workbookWindowId: 42 },
      { api, pricingSheet: read, temuWorkbookRead: read });
  }
  assert.deepEqual(calls, Array(2).fill({ url, active: false, windowId: 42 }));
  await api.tabs.create({ url });
  assert.deepEqual(calls[2], { url });
});
