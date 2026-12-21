import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOperationsNavigator,
  waitForFluxTableReady,
  parseActivityTableRows,
  parseFluxPerformanceRows,
  parseOrderTableRows,
  resolveShopOrderRegion,
  resolveTemuSellerOrigin,
} from './temu-ops-enrichment.js';

test('resolveTemuSellerOrigin supports global, EU, US, and defaults safely', () => {
  assert.equal(resolveTemuSellerOrigin('https://agentseller.temu.com/goods/list'), 'https://agentseller.temu.com');
  assert.equal(resolveTemuSellerOrigin('https://agentseller-eu.temu.com/main/flux-analysis'), 'https://agentseller-eu.temu.com');
  assert.equal(resolveTemuSellerOrigin('https://evil.example/goods/list'), 'https://agentseller.temu.com');
});

test('parseActivityTableRows extracts enrolled activities per SPU/SKC/SKU', () => {
  const rows = parseActivityTableRows([
    {
      商品信息: 'Cute Mug SPU ID: 46991678473 SKC ID: 402386033209',
      生效站点: '英国站',
      '活动类型&名称': '直降促销活动 - 冬季热卖',
      场次信息: '2026-12-01 ~ 2026-12-31',
      活动价: '¥26.50',
      状态: '生效中',
    },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].spuId, '46991678473');
  assert.equal(rows[0].skcId, '402386033209');
  assert.equal(rows[0].site, '英国');
  assert.equal(rows[0].activityPriceCny, 26.5);
  assert.equal(rows[0].startDay, '2026-12-01');
});

test('parseFluxPerformanceRows extracts impressions, clicks, paid units, and revenue', () => {
  const rows = parseFluxPerformanceRows([
    {
      商品信息: 'Mug SKC ID: 402386033209',
      '商品情况 / 曝光量': '12,340',
      '商品情况 / 点击量': '456',
      '支付情况 / 支付件数': '38',
      '支付情况 / 支付金额': '¥1,102.00',
    },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].skcId, '402386033209');
  assert.equal(rows[0].impressions30d, 12340);
  assert.equal(rows[0].clicks30d, 456);
  assert.equal(rows[0].paidUnits30d, 38);
  assert.equal(rows[0].revenueCny, 1102);
});

test('parseOrderTableRows respects incremental watermark and extracts order fields', () => {
  const oldMs = Date.parse('2026-12-08T10:00:00+08:00');
  const parsed = parseOrderTableRows([
    {
      订单号: 'PO-211000999888',
      商品信息: 'Mug SKC ID: 402386033209 SPU ID: 46991678473',
      货号: 'MUG-11OZ-01',
      站点: '英国站',
      数量: '3',
      订单金额: '¥87.00',
      订单状态: '已发货',
      下单时间: '2026-12-09 14:20:00',
    },
    {
      订单号: 'PO-211000111222',
      商品信息: 'Old Mug SKC ID: 402386033209',
      数量: '1',
      订单金额: '¥29.00',
      下单时间: '2026-12-08 09:00:00',
    },
  ], oldMs);
  assert.equal(parsed.orders.length, 1);
  assert.equal(parsed.orders[0].orderSn, 'PO-211000999888');
  assert.equal(parsed.orders[0].quantity, 3);
  assert.equal(parsed.orders[0].amountCny, 87);
  assert.equal(parsed.reachedWatermark, true);
});

test('parseOrderTableRows extracts EU Seller Central order columns (订单信息 / 订单状态 / 子订单信息)', () => {
  const parsed = parseOrderTableRows([
    {
      订单信息: 'PO-210-21654188319350179 站点名: 英国站 国家/地区: 英国 请在21时37分内发货',
      订单状态: '• 待发货',
      子订单信息: 'Cute Red Panda Coffee Mug, K... x1 子订单号: 210-21654222398070179 SKU ID: 544344364608 SKC ID: 537713457874 SPU ID: 52454671634 SKU 货号: UK-mug 属性: 11oz (330ml)',
    },
    {
      订单信息: 'PO-210-05163940577910165 站点名: 英国站 国家/地区: 英国',
      订单状态: '• 已发货',
      子订单信息: 'Cute Orange Tabby Cat with Bl... x2 子订单号: 210-05163961549430165 SKU ID: 539814977279 SKC ID: 434508142088 SPU ID: 48620706099 SKU 货号: UK-mug 属性: one size',
    },
  ]);
  assert.equal(parsed.orders.length, 2);
  assert.equal(parsed.orders[0].orderSn, 'PO-210-21654188319350179');
  assert.equal(parsed.orders[0].skcId, '537713457874');
  assert.equal(parsed.orders[0].spuId, '52454671634');
  assert.equal(parsed.orders[0].skuId, '544344364608');
  assert.equal(parsed.orders[0].sellerSku, 'UK-mug');
  assert.equal(parsed.orders[0].site, '英国');
  assert.equal(parsed.orders[0].status, '待发货');
  assert.equal(parsed.orders[0].quantity, 1);
  assert.equal(parsed.orders[1].orderSn, 'PO-210-05163940577910165');
  assert.equal(parsed.orders[1].skcId, '434508142088');
  assert.equal(parsed.orders[1].quantity, 2);
});

test('resolveShopOrderRegion reads saved region from local Temu account state', async () => {
  const api = {
    storage: {
      local: {
        async get() {
          return {
            'pl.temuLogin.accounts': {
              verifiedId: 'acc-1',
              accounts: [
                { id: 'acc-1', label: '英国-马克杯', region: 'eu', shops: [{ shopId: '1', shopName: 'Zolva one' }] },
                { id: 'acc-2', label: '美国店', region: 'us', shops: [{ shopId: '2', shopName: 'US Store' }] },
              ],
            },
          };
        },
      },
    },
  };
  assert.equal(await resolveShopOrderRegion(api, 'Zolva one'), 'eu');
  assert.equal(await resolveShopOrderRegion(api, 'US Store'), 'us');
  assert.equal(await resolveShopOrderRegion(api, 'Unknown'), 'global');
  assert.equal(await resolveShopOrderRegion(api, 'Zolva one', 'global'), 'global');
});

test('detail table waits for the actual period and two stable samples', async () => {
  const row = { ok: true, items: [{}], range: '近1日', periods: ['近1日'], signature: 'new' };
  const queue = [{ ...row, periods: ['近7日'] }, { ...row, loading: true }, row, row];
  const api = { scripting: { executeScript: async () => [{ result: queue.shift() }] } };
  const opts = { label: '近1日', pause: async () => {} };
  assert.equal(await waitForFluxTableReady(api, 1, undefined, opts), row);
  assert.equal(queue.length, 0);
  queue.push({ ...row, networkError: true, confirmedEmpty: true });
  await assert.rejects(waitForFluxTableReady(api, 1, undefined, opts), /网络错误/);
});

test('verified EU account without cached shop IDs uses EU, not the catalog host', async () => {
  const session = { get: async key => ({ [key]: { verifiedId: 'acc', selectedId: 'acc', verifiedShop: 'Shop',
    accounts: [{ id: 'acc', region: 'eu', shops: [] }] } }) };
  assert.equal(await resolveShopOrderRegion({ storage: { session } }, 'Shop'), 'eu');
});

test('regional data rejects a changed shop or a redirect to the global catalog', async () => {
  const { verifyOperationsShop } = await import('./temu-ops-enrichment.js');
  const origin = 'https://agentseller-eu.temu.com';
  const api = { tabs: { get: async () => ({ status: 'complete', url: origin + '/main/flux-analysis' }) },
    scripting: { executeScript: async () => [{ result: { status: 'ready', name: 'One' } }] } };
  await verifyOperationsShop(api, 1, origin, 'One');
  await assert.rejects(verifyOperationsShop(api, 1, origin, 'Two'), /店铺/);
  await assert.rejects(verifyOperationsShop(api, 1, 'https://agentseller.temu.com', 'One'), /区域/);
});

test('traffic counts only acknowledged rows in the correct period and shop', async () => {
  const { uploadTrafficWindows } = await import('./temu-ops-enrichment.js');
  const counts = [];
  const input = { header: { shopName: 'One' }, traffic1d: Array(401).fill({}), traffic7d: [{}] };
  const saved = await uploadTrafficWindows({ ...input, uploadOpsData: async part => {
    assert.equal(part.moreParts, true);
    counts.push((part.traffic1d || part.traffic7d).length);
    return { saved: true, shopName: 'One', savedTraffic1d: part.traffic1d?.length, savedTraffic7d: 1 };
  } });
  assert.deepEqual(counts, [400, 1, 1]);
  assert.deepEqual(saved, { savedTraffic1d: 401, savedTraffic7d: 1 });
  await assert.rejects(uploadTrafficWindows({ ...input, uploadOpsData: async () =>
    ({ saved: true, shopName: 'Two', savedTraffic1d: 400 }) }), /写入回执/);
});

test('shop-specific choices follow verified mall IDs and cannot move to another shop with the same name', async () => {
  const entry = { id: 'a', region: 'eu',
    shops: [{ shopId: '123', shopName: 'Renamed' }, { shopId: '456', shopName: 'Old' }],
    orderRegions: [{ shopId: '123', shopName: 'Old', region: 'us' }] };
  const state = { accounts: [entry], verifiedId: 'a', verifiedShop: 'Renamed' };
  const api = { storage: { session: { get: async key => ({ [key]: state }) } } };
  assert.equal(await resolveShopOrderRegion(api, 'Renamed'), 'us');
  assert.equal(await resolveShopOrderRegion(api, 'Old'), 'eu');
  assert.equal(await resolveShopOrderRegion(api, 'Renamed', 'global'), 'global');
});

test('regional authentication matches only an official origin and exact path, independent of query', async () => {
  const { isTemuAuthentication } = await import('./temu-login-popup.js');
  for (const [region, host] of [['us', 'agentseller-us'], ['eu','agentseller-eu'], ['global','agentseller']]) {
    const base = 'https://' + host + '.temu.com/auth/authentication';
    assert.ok(isTemuAuthentication(base + '?redirectUrl=different#x', region));
    assert.ok(isTemuAuthentication(base, region));
    assert.ok(!isTemuAuthentication(base + '-fake', region));
    assert.ok(!isTemuAuthentication(base.replace('.com/', '.com.example/'), region));
    assert.ok(!isTemuAuthentication(base.replace('https:', 'http:'), region));
  }
});

test('resume US orders on the same tab only after login and shop verification; no retry loop', async () => {
  const origin = 'https://agentseller-us.temu.com';
  const target = origin + '/mmsos/orders.html?queryType=0';
  const tab = { id: 42, windowId: 2, status: 'complete' };
  const redirects = origin + '/auth/authentication?redirectUrl=https://example.test/';
  for (const scenario of ['success', 'wrong-shop', 'repeated']) {
    let logins = 0;
    const destinations = [];
    const api = {
      tabs: {
        get: async () => tab,
        async update(id, { url }) {
          assert.equal(id, 42);
          destinations.push(url);
          tab.url = !logins || scenario === 'repeated' ? redirects : url;
        },
      },
      scripting: { executeScript: async () => [{ result: { status: 'ready', name: scenario === 'wrong-shop' ? 'Other' : 'Test Shop' } }] },
    };
    const navigate = createOperationsNavigator({ api, tab, shopName: 'Test Shop',
      async recoverAuthorizedTemuLogin({ operationRegion, sourceTabId, shopName }) {
        assert.deepEqual([operationRegion, sourceTabId, shopName], ['us', 42, 'Test Shop']);
        logins++;
        tab.url = origin + '/';
        return tab;
      } });
    if (scenario === 'success') await navigate(target);
    else await assert.rejects(navigate(target), scenario === 'wrong-shop' ? /店铺未核实/ : /登录未恢复/);
    assert.deepEqual(destinations, scenario === 'wrong-shop' ? [target] : [target, target]);
    assert.equal(logins, 1);
  }
});

test('a regional default mall is restored once by verified catalog ID before reading metrics', async t => {
  for (const scenario of ['signed-in', 'login', 'conflicting-id', 'ambiguous', 'wrong-after']) {
    await t.test(scenario, async () => {
      const base = 'https://agentseller-us.temu.com';
      const tab = { id: 17, windowId: 5, status: 'complete', url: base + '/' };
      const shops = [{ shopId: '11', shopName: 'Default' }, { shopId: '22', shopName: 'Target' }];
      if (scenario === 'ambiguous') shops.push({ shopId: '33', shopName: 'Target' });
      let auth = scenario === 'login';
      let clicks = 0;
      const api = {
        tabs: {
          get: async () => ({ ...tab }),
          update: async (_, { url }) => { tab.url = auth ? base + '/auth/authentication' : url; },
        },
        scripting: { async executeScript({ func, args, target }) {
          assert.equal(target.tabId, tab.id);
          const reply = result => [{ frameId: 0, documentId: 'seller', result }];
          if (func.name === 'inspectHostedSellerPage')
            return reply({ status: 'ready', name: clicks ? 'Target' : 'Default', shopId: clicks ? '22' : '11' });
          if (func.name === 'fetchSellerAccountShops') {
            assert.deepEqual(target.documentIds, ['seller']);
            return reply({ shopId: !clicks ? '11' : scenario === 'wrong-after' ? '33' : '22', shops });
          }
          assert.equal(func.name, 'inspectShopMenu');
          assert.deepEqual(args, [tab.url, 'Default', 'Target', ['Default', 'Target']]);
          clicks++;
          return reply(shops);
        } },
      };
      const navigate = createOperationsNavigator({ api, tab, shopName: 'Target',
        catalogShopId: scenario === 'conflicting-id' ? '33' : '22',
        recoverAuthorizedTemuLogin: async () => {
          auth = false;
          tab.url = base + '/';
          return tab;
        } });
      if (['signed-in', 'login'].includes(scenario)) await navigate(base + '/');
      else await assert.rejects(navigate(base + '/'), /店铺未核实/);
      assert.equal(clicks, ['conflicting-id', 'ambiguous'].includes(scenario) ? 0 : 1);
    });
  }
});

test('order periods use complete Beijing days without touching the sync watermark', async () => {
  const { orderPeriod } = await import('./temu-ops-enrichment.js');
  const now = Date.parse('2026-12-20T16:01:00Z');
  assert.deepEqual(orderPeriod(30, now), { days: 30, start: Date.parse('2026-11-20T16:00:00Z'),
    endExclusive: Date.parse('2026-12-20T16:00:00Z') });
  assert.throws(() => orderPeriod(0));
  assert.throws(() => orderPeriod(91));
});
