import assert from 'node:assert/strict';
import test from 'node:test';
import { executeTemuInventory } from './temu-inventory.js';

const account = 'Sample shop';
const snapshot = { account, complete: true, scannedAt: 1796236800000, total: 1, pages: 1, pageSize: 100,
  skcCount: 1, products: [{ id: '1', skcId: '2', skuId: '3', listed: true, country: '英国站' }] };
const timeout = '等待 Temu 更新商品列表时超时。';
const incomplete = { account, complete: false, pages: 4, pageSize: 500, total: 3800, skcCount: 2000, issues: [timeout] };
const params = { platform: 'temu', shopName: account, inventoryWorkerMode: 'tabs', inventoryTabs: 1 };

function fixture(results, saved = null) {
  const options = [];
  return { options, deps: {
    api: { permissions: { contains: async () => true }, tabs: { create: async () => ({ id: 21 }), remove: async () => {} } },
    session: async (_, { chromeApi }) => ({ name: account, tab: { id: 21, windowId: 20 },
      release: () => chromeApi.tabs.remove(21) }),
    scan: async request => { options.push(request); return results.shift(); },
    loadInventory: async (name, storage, { scope }) => {
      assert.equal(name, account);
      assert.equal(scope, 'active');
      return saved;
    },
  } };
}

test('prefers 500 and tries exactly 100 once before returning a fresh successful result', async () => {
  const { options, deps } = fixture([incomplete, snapshot]);
  const receipt = await executeTemuInventory({ ...params, inventoryPageSize: 'auto' }, {}, deps);
  assert.deepEqual(options.map(x => [x.preferPageSize, x.strictPageSize]), [[500, true], [100, true]]);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.data.cachedFallback, undefined);
  assert.equal(receipt.data.pageSize, 100);
});

test('starts at 200 for a full cloud scan and publishes only a completed snapshot', async () => {
  const { options, deps } = fixture([snapshot]);
  const phases = [];
  const receipt = await executeTemuInventory(params, {
    uploadInventory: async ({ phase }) => {
      phases.push(phase);
      return { snapshotId: 'fixture-snapshot' };
    },
  }, deps);
  assert.deepEqual(options.map(x => [x.preferPageSize, x.strictPageSize, x.expandVariants]), [[200, true, true]]);
  assert.deepEqual(phases, ['begin', 'page', 'commit']);
  assert.equal(receipt.data.catalogSnapshotId, 'fixture-snapshot');
});

test('shows the exact same-shop complete cache and timestamp after both reads fail', async () => {
  const { options, deps } = fixture([incomplete, incomplete], snapshot);
  const receipt = await executeTemuInventory({ ...params, inventoryPageSize: 'auto' }, {}, deps);
  assert.equal(options.length, 2);
  assert.deepEqual(receipt.data, { platform: 'temu', inventoryScope: 'active', shopName: account, complete: true,
    cached: true, cachedFallback: true, observedAt: snapshot.scannedAt, productCount: 1, skcCount: 1, skuCount: 1, total: 1,
    issues: [timeout], stopReason: 'inventory-incomplete' });
  assert.match(receipt.message, /更新商品列表时超时/);
});

test('an explicitly selected 100-row read preserves verified partial counts and the actual read issue', async () => {
  const { options, deps } = fixture([incomplete], { ...snapshot, account: 'Another shop' });
  const receipt = await executeTemuInventory({ ...params, inventoryPageSize: 100 }, {}, deps);
  assert.deepEqual(options.map(x => x.preferPageSize), [100]);
  assert.equal(receipt.status, 'needs_review');
  assert.equal(receipt.message, timeout);
  assert.equal(receipt.data.pages, 4);
  assert.equal(receipt.data.skcCount, 2000);
  assert.equal(receipt.data.stopReason, 'inventory-incomplete');
});

test('steady viewport progress keeps the read alive for longer than 20 minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps } = fixture([]);
  const reported = [];
  let clock = 0;
  deps.now = () => clock;
  deps.scan = async ({ onVerifiedSkcs, signal }) => {
    for (const id of ['1', '2', '3', '4']) {
      t.mock.timers.tick(8 * 60_000);
      clock += 8 * 60_000;
      signal.throwIfAborted();
      await onVerifiedSkcs({ page: 1, tabId: 21, total: 100, pageSize: 100, skcs: new Set([id]) });
    }
    return snapshot;
  };
  const receipt = await executeTemuInventory(params, { reportProgress: frame => reported.push(frame) }, deps);
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(reported.filter(frame => 'verifiedSkcCount' in frame).map(frame => frame.verifiedSkcCount), [1, 2, 3, 4]);
});

test('repeated rows do not postpone a no-progress stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps } = fixture([]);
  deps.scan = async ({ onVerifiedSkcs, signal }) => {
    const viewport = { page: 1, tabId: 21, total: 3800, pageSize: 100, skcs: new Set(['1']) };
    await onVerifiedSkcs(viewport);
    t.mock.timers.tick(9 * 60_000);
    await onVerifiedSkcs(viewport);
    t.mock.timers.tick(60_000);
    signal.throwIfAborted();
    return snapshot;
  };
  const receipt = await executeTemuInventory(params, {}, deps);
  assert.equal(receipt.status, 'needs_review');
  assert.equal(receipt.data.stopReason, 'no-progress');
  assert.equal(receipt.data.skcCount, 1);
  assert.equal(receipt.data.total, 3800);
  assert.match(receipt.message, /连续 10 分钟/);
});

test('viewport telemetry is throttled and does not count repeated SKCs when page size falls back', async () => {
  const { deps } = fixture([]);
  const counts = [];
  let clock = 0;
  deps.now = () => clock;
  deps.scan = async ({ onVerifiedSkcs, onProgress, preferPageSize }) => {
    const viewport = { page: 1, tabId: 21, pageSize: preferPageSize, total: 5000 };
    if (preferPageSize === 500) {
      await onVerifiedSkcs({ ...viewport, skcs: new Set(['1', '2']) });
      await onVerifiedSkcs({ ...viewport, skcs: new Set(['3']) });
      await onProgress({ ...viewport, pages: 1 });
      return incomplete;
    }
    clock += 10_000;
    await onVerifiedSkcs({ ...viewport, skcs: new Set(['2', '3']) });
    await onVerifiedSkcs({ ...viewport, skcs: new Set(['4']) });
    return snapshot;
  };
  await executeTemuInventory({ ...params, inventoryPageSize: 'auto' }, { reportProgress: frame => {
    if ('verifiedSkcCount' in frame) counts.push(frame.verifiedSkcCount);
  } }, deps);
  assert.deepEqual(counts, [2, 3, 4]);
});

test('a progressing fallback may take over ten minutes to overtake the failed attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps } = fixture([]);
  const counts = [];
  let clock = 0;
  deps.now = () => clock;
  deps.scan = async ({ onVerifiedSkcs, preferPageSize, signal }) => {
    const viewport = { page: 1, tabId: 21, pageSize: preferPageSize, total: 5000 };
    if (preferPageSize === 500) {
      await onVerifiedSkcs({ ...viewport, skcs: new Set(['1', '2', '3']) });
      return incomplete;
    }
    for (const id of ['1', '2', '3', '4']) {
      t.mock.timers.tick(8 * 60_000);
      clock += 8 * 60_000;
      signal.throwIfAborted();
      await onVerifiedSkcs({ ...viewport, skcs: new Set([id]) });
    }
    return snapshot;
  };
  const receipt = await executeTemuInventory({ ...params, inventoryPageSize: 'auto' }, { reportProgress: frame => {
    if ('verifiedSkcCount' in frame) counts.push(frame.verifiedSkcCount);
  } }, deps);
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(counts, [3, 4]);
});

test('a user stop remains cancellation and cleans up the worker tab', async () => {
  const { deps } = fixture([]);
  const controller = new AbortController();
  const reason = new Error('fixture user stop');
  const removed = [];
  deps.api.tabs.remove = async id => removed.push(id);
  deps.scan = async ({ signal }) => {
    controller.abort(reason);
    signal.throwIfAborted();
  };
  await assert.rejects(executeTemuInventory(params, { signal: controller.signal }, deps), error => error === reason);
  assert.deepEqual(removed, [21]);
});

test('a sensitive snapshot error leaves a readable needs-review receipt without its private details', async () => {
  const { deps } = fixture([snapshot]);
  const receipt = await executeTemuInventory(params, {
    uploadInventory: async () => { throw Error('数据库异常 https://example.test/?password=fixture'); },
  }, deps);
  assert.equal(receipt.status, 'needs_review');
  assert.equal(receipt.data.complete, false);
  assert.equal(receipt.data.catalogSnapshotId, undefined);
  assert.equal(receipt.data.stopReason, 'snapshot-write-failed');
  assert.match(receipt.message, /未同步到服务端清单/);
  assert.doesNotMatch(JSON.stringify(receipt), /example\.test|password/);
});

test('stop after the first inventory page closes owned browser work and skips cache and upload', async () => {
  const { deps } = fixture([], snapshot);
  const controller = new AbortController();
  const stopped = Error('stopped');
  const released = [];
  deps.session = async () => ({ name: account, tab: { id: 21, windowId: 20 }, release: async () => released.push('seller') });
  deps.api.tabs.remove = async id => { released.push(id); };
  deps.loadInventory = () => assert.fail('A stopped read returned a cached receipt');
  deps.scan = async ({ signal, onProgress }) => {
    assert.equal(signal.aborted, false);
    await onProgress({ page: 1, pages: 1, total: 3101, pageSize: 500, skcCount: 500 });
    return incomplete;
  };
  await assert.rejects(executeTemuInventory(params, {
    signal: controller.signal,
    reportProgress: async ({ step }) => {
      if (step === '读取 Temu 商品分页') controller.abort(stopped);
    },
    uploadInventory: () => assert.fail('A stopped read tried to stage an inventory snapshot'),
  }, deps), stopped);
  assert.deepEqual(released, ['seller']);
});

test('heap recycling tolerates transient spikes and caps sustained pressure and small heaps', async () => {
  const { inventoryHeapPressure } = await import('../../flows/temu/hosted/campaigns/inventory.js');
  assert.equal(inventoryHeapPressure({ peakHeapMiB: 1100, endHeapMiB: 650 }), 0);
  assert.equal(inventoryHeapPressure({ peakHeapMiB: 1100, endHeapMiB: 900 }), 1);
  assert.equal(inventoryHeapPressure({ peakHeapMiB: 1100, endHeapMiB: 900 }, 1), 2);
  assert.equal(inventoryHeapPressure({ peakHeapMiB: 1550, endHeapMiB: 800 }), 2);
  assert.equal(inventoryHeapPressure({ peakHeapMiB: 1050, heapLimitMiB: 2048 }), 2);
});

test('unknown operating region keeps the product snapshot but does not collect global traffic', async () => {
  const { deps } = fixture([snapshot]);
  let uploads = 0;
  const result = await executeTemuInventory(params, {
    uploadInventory: async () => ({ snapshotId: 'fixture-snapshot' }),
    resolveInventoryRegion: async () => null,
    uploadOpsData: async () => { uploads++; },
  }, deps);
  assert.equal(result.status, 'completed');
  assert.equal(result.data.catalogSnapshotId, 'fixture-snapshot');
  assert.match(result.data.issues[0], /未核实账号经营区域/u);
  assert.equal(uploads, 0);
});

test('publishes a verified empty active snapshot without sending a page', async () => {
  const empty = { ...snapshot, total: 0, productCount: 0, skcCount: 0, skuCount: 0, products: [], pageSize: null };
  const { deps } = fixture([empty], snapshot);
  const phases = [];
  const receipt = await executeTemuInventory(params, {
    uploadInventory: async ({ phase }) => {
      phases.push(phase);
      return { snapshotId: 'empty-snapshot' };
    },
  }, deps);
  assert.deepEqual(phases, ['begin', 'commit']);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.message, '当前店铺没有在售商品。');
  assert.equal(receipt.data.catalogSnapshotId, 'empty-snapshot');
});

test('single-worker sync uses the same fresh verified list tab even on retry with legacy windows settings', async () => {
  const { deps, options } = fixture([incomplete, snapshot]);
  const events = [];
  deps.api.tabs.create = async () => assert.fail('unexpected extra tab');
  deps.api.windows = { create: async () => assert.fail('unexpected window') };
  deps.session = async (_, config) => {
    assert.equal(config.fresh, true);
    assert.equal(config.region, 'global');
    events.push('verify');
    return { name: account, tab: { id: 56, windowId: 1 }, release: async () => events.push('release') };
  };
  const result = await executeTemuInventory({ ...params, inventoryPageSize: 'auto', inventoryWorkerMode: 'windows' }, {}, deps);
  assert.equal(result.status, 'completed');
  assert.deepEqual(options.map(o => [o.tabId, o.workerMode, o.reuseCurrent]), [[56, 'tabs', true], [56, 'tabs', false]]);
  assert.deepEqual(events, ['verify', 'release']);
});

const product = { ...snapshot.products[0], title: 'Cup', sourceSku: 'C1', siteId: '10',
  thumbnailUrl: 'https://img.kwcdn.com/1.jpg', price: 21.5, currency: 'CNY' };
const membership = async () => ({ shopId: '99' });
const batch = { source: 'token', page: 1, total: 1, shopId: '99', rows: [product] };
const fast = (data, uploads) => ({
  readCatalogPage: async ({ shopId, shopName }) => {
    assert.equal(shopId, '99');
    assert.equal(shopName, account);
    return structuredClone(data);
  },
  uploadInventory: async fields => { uploads.push(fields); return { snapshotId: 'saved', saved: true }; },
});

test('a verified API catalogue uses the normal snapshot commit without walking product pages', async () => {
  const { deps, options } = fixture([]);
  const uploads = [];
  const result = await executeTemuInventory(params, fast(batch, uploads), { ...deps, membership });
  assert.equal(result.data.catalogSnapshotId, 'saved');
  assert.equal(options.length, 0);
  assert.deepEqual(uploads.map(r => r.phase), ['begin', 'page', 'commit']);
  assert.equal(uploads[1].products[0].priceCny, 21.5);
});

test('seller fallback fills prices by exact site and SKU, never by row position', async () => {
  for (const siteId of ['10', '11']) {
    const { deps, options } = fixture([{ ...snapshot, products: [{ ...product, price: 17, sourceSku: '' }] }]);
    const uploads = [];
    deps.api.scripting = { executeScript: async () => [{ frameId: 0, result: [
      { ...product, skuId: '44', prices: [{ siteId, fen: 9999, currency: 'CNY' }] },
      { ...product, prices: [{ siteId, fen: 450, currency: 'CNY' }] },
    ] }] };
    const result = await executeTemuInventory(params, fast({ ...batch, rows: [{ ...product, price: null }] }, uploads),
      { ...deps, membership });
    assert.equal(result.status, 'completed');
    assert.equal(options.length, siteId === '10' ? 0 : 1);
    assert.equal(uploads[1].products[0].priceCny, siteId === '10' ? 4.5 : 17);
    assert.deepEqual(uploads[1].products[0].sellerSkus, ['C1']);
  }
});

test('short pages and duplicate SKUs cannot replace a snapshot, shop switches abort', async () => {
  for (const invalid of [{ ...batch, total: 2 }, { ...batch, rows: [product, product] }, null, batch]) {
    const { deps, options } = fixture([incomplete]);
    const uploads = [];
    let n = 0;
    const result = await executeTemuInventory(params, fast(invalid, uploads),
      { ...deps, membership: async () => ({ shopId: n++ ? '100' : '99' }) });
    assert.equal(result.status, 'needs_review');
    assert.equal(uploads.length, 0);
    assert.equal(options.length, invalid === batch ? 0 : 1);
  }
});

test('50-row API pages are collected once and committed in the server snapshot format', async () => {
  const { deps, options } = fixture([]);
  const uploads = [];
  const stub = fast(batch, uploads);
  stub.readCatalogPage = async ({ page }) => ({ ...batch, page, total: 101,
    rows: Array.from({ length: page === 3 ? 1 : 50 }, (_, i) =>
      ({ ...product, skuId: String(page * 100 + i), skcId: String(page * 100 + i) })) });
  const result = await executeTemuInventory(params, stub, { ...deps, membership });
  assert.equal(result.data.skcCount, 101);
  assert.equal(options.length, 0);
  assert.deepEqual(uploads.filter(i => i.products).map(i => i.products.length), [100, 1]);
});

test('catalogue probes one page then reads at most four pages, preserving order across busy replies', async () => {
  const { readCatalog } = await import('./temu-catalog.js');
  const attempts = [], waits = [];
  let active = 0, peak = 0;
  const result = await readCatalog({ membership, account, api: {}, signal: new AbortController().signal,
    seller: { tab: { id: 1 } }, progress: async () => {}, now: Date.now, wait: async ms => waits.push(ms),
    read: async ({ page }) => {
      attempts.push(page);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 8 - page));
      active--;
      if (page === 3 && waits.length < 2) return { source: 'busy' };
      return { ...batch, page, total: 251, rows: Array.from({ length: page === 6 ? 1 : 50 }, (_, i) =>
        ({ ...product, skcId: String(page * 100 + i), skuId: String(page * 100 + i) })) };
    } });
  assert.equal(peak, 4);
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, 2, 3, 2, 3, 4, 5, 6]);
  assert.deepEqual(waits, [20000, 40000]);
  assert.equal(result.products.length, 251);
  assert.equal(result.products[250].skcId, '600');
  assert.equal(result.needScan, false);
});

test('cloud pagination releases the browser after operations without waiting for the catalog', async () => {
  const { deps, options } = fixture([]);
  const events = [];
  deps.membership = async () => ({ shopId: '11' });
  deps.enrich = async ({ inventoryTab }) => {
    assert.equal(inventoryTab.id, 21);
    events.push('operations');
    return { orderCount: 4 };
  };
  deps.api.tabs.remove = async () => events.push('released');
  const result = await executeTemuInventory(params, {
    uploadInventory() { assert.fail(); }, uploadOpsData() {},
    async startCatalog(input) {
      assert.deepEqual(input, { shopName: account, shopId: '11' });
      events.push('accepted');
      return { source: 'background' };
    },
    readCatalogPage() { assert.fail(); },
  }, deps);
  assert.deepEqual(events, ['accepted', 'operations', 'released']);
  assert.equal(result.data.catalogBackground, true);
  assert.equal(result.data.opsSummary.orderCount, 4);
  assert.equal(options.length, 0);
});

test('a browser supplement cannot follow an account switch or rerun operations', async () => {
  const { deps, options } = fixture([]);
  deps.membership = async () => ({ shopId: '12' });
  deps.enrich = async () => assert.fail();
  const result = await executeTemuInventory(params, { supplementShopId: '11', uploadInventory() {}, uploadOpsData() {} }, deps);
  assert.equal(result.status, 'needs_review');
  assert.equal(options.length, 0);
});
