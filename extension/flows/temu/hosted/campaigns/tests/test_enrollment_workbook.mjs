import assert from 'node:assert/strict';
import test from 'node:test';
import { filterTemuEnrollmentWorkbook } from '../enrollment-workbook.js';

const theme = '5-长期活动-官方大促';
const heading = '活动类型(活动主题）';
const priceHeaders = [heading, 'SPU ID', 'SKC ID', 'SKC货号', 'SKU ID', 'SKU货号', '颜色属性', '尺码属性', '站点', '活动申报价格', '币种'];
const stockHeaders = [heading, 'SPU ID', '活动库存'];
const price = (id, sku, value = '29.03', { prefix = 'UK', country = '英国站', currency = 'CNY' } = {}) =>
  [theme, id, '21', '', sku, prefix + sku, '', 'one size', country, value, currency];
const stock = (id, value = '30') => [theme, id, value];
const live = (id, skuId, patch) => ({ id, skcId: '21', skuId, sourceSku: 'UK' + skuId,
  country: '英国站', listed: true, stock: 40, ...patch });
const workbook = (prices, stocks) => ({ sheets: [
  { name: '活动库存', rows: [stockHeaders, ...stocks] },
  { name: '活动申报价格', rows: [priceHeaders, ...prices] },
] });
const scope = (rows, patch) => ({ activityTheme: theme, site: 'UK', shopName: 'Sample Shop A',
  inventory: { account: 'Sample Shop A', complete: true, products: rows },
  policy: { skuPrefix: 'UK', minimumSuggestedCny: 28 }, minimumActivityStock: 30, ...patch });

test('keeps exact native CNY rows and accepts a price equal to the configured floor', () => {
  const id = '9999999999999999001';
  const prices = [price(id, '41', '28.00'), price(id, '42')];
  const inventory = [live(id, '41'), live(id, '42')];
  const result = filterTemuEnrollmentWorkbook(workbook(prices, [stock(id)]), scope(inventory));
  assert.deepEqual(result.products, [{ productId: id, activityStock: 30, items: [
    { skuId: '41', skcId: '21', sourceSku: 'UK41', suggestedPrice: 28, currency: 'CNY', site: '英国' },
    { skuId: '42', skcId: '21', sourceSku: 'UK42', suggestedPrice: 29.03, currency: 'CNY', site: '英国' },
  ] }]);
  assert.equal(result.source, 'temu-native-workbook');
  assert.equal(result.productCount, 1);
  assert.equal(result.skuCount, 2);
  assert.equal(result.filled, undefined);
  assert.deepEqual(result.sheets[0].rows, [priceHeaders, ...prices]);
  assert.deepEqual(result.sheets[1].rows, [stockHeaders, stock(id)]);
});

test('26.10 CNY, mixed currency, foreign site, absent SKU or insufficient stock reject the whole SPU', () => {
  for (const [failingPrice, livePatch, reason] of [
    [price('31', '42', '26.10'), {}, 'policy'],
    [price('31', '42', '29', { currency: 'GBP' }), {}, 'policy'],
    [price('31', '42', '29', { country: '美国站' }), {}, 'scope'],
    [price('31', '42', '29', { prefix: 'uk' }), { sourceSku: 'uk42' }, 'policy'],
    [price('31', '42'), { skuId: '43' }, 'group'],
    [price('31', '42'), { stock: 29 }, 'stock'],
  ]) {
    const result = filterTemuEnrollmentWorkbook(workbook([price('31', '41'), failingPrice], [stock('31')]),
      scope([live('31', '41'), live('31', '42', livePatch)]));
    assert.equal(result.productCount, 0);
    assert.equal(result.skuCount, 0);
    assert.equal(result.rejected[reason], 1);
    assert.deepEqual(result.sheets.map(sheet => sheet.rows.length), [1, 1]);
  }
});

test('drops unstable groups with a duplicate inventory row, duplicate price row, or missing sibling', () => {
  const inventory = [live('31', '41'), live('31', '42')];
  const variant = price('31', '41');
  for (const [prices, stocks] of [
    [[variant, variant], [stock('31')]],
    [[variant, price('31', '42')], [stock('31'), stock('31')]],
    [[variant], [stock('31')]],
  ]) {
    const result = filterTemuEnrollmentWorkbook(workbook(prices, stocks), scope(inventory));
    assert.equal(result.rejected.group, 1);
    assert.equal(result.productCount, 0);
  }
});

test('an exact required category uses seller inventory and rejects the whole SPU if any SKU is unverified or other-category', () => {
  const prices = [price('31', '41'), price('31', '42'), price('32', '43'), price('33', '44'), price('34', '45')];
  const products = [live('31', '41', { category: '新奇马克杯' }), live('31', '42', { category: '男士上衣' }),
    live('32', '43', { category: '新奇马克杯' }), live('33', '44', { title: 'Ceramic Coffee Mug' }),
    live('34', '45', { category: '新奇马克杯配件' })];
  const source = workbook(prices, ['31', '32', '33', '34'].map(id => stock(id)));
  const policy = { skuPrefix: 'UK', minimumSuggestedCny: 28, requiredCategory: '新奇马克杯' };
  const result = filterTemuEnrollmentWorkbook(source, scope(products, { policy }));
  assert.deepEqual(result.products.map(({ productId }) => productId), ['32']);
  assert.equal(result.rejected.category, 3);
  assert.throws(() => filterTemuEnrollmentWorkbook(source, scope(products, { policy: { ...policy, requiredCategory: ' ' } })), /类目/u);
});

test('rejects a different shop, unvalidated stock scope, unknown activity or missing price schema', () => {
  const source = workbook([price('31', '41')], [stock('31')]);
  const inventory = [live('31', '41')];
  assert.throws(() => filterTemuEnrollmentWorkbook(source, scope(inventory, { shopName: 'Other' })), /同一店铺/u);
  assert.throws(() => filterTemuEnrollmentWorkbook(source, scope(inventory, {
    inventory: { account: 'Sample Shop A', products: inventory },
  })), /完整在售商品/u);
  assert.throws(() => filterTemuEnrollmentWorkbook(source, scope(inventory, { activityTheme: '不同活动' })), /不含指定活动/u);
  const unstable = { sheets: [...source.sheets, source.sheets[1]] };
  assert.throws(() => filterTemuEnrollmentWorkbook(unstable, scope(inventory)), /缺少唯一的/u);
});

test('normalizes the native workbook headers and filters a full 135-product export down to 44', () => {
  const exportPrices = [
    ...Array(91).fill('26.1'), ...Array(14).fill('30.52'), ...Array(27).fill('31.1'), '31.5', '43.82', '30.15',
  ];
  const priceRows = exportPrices.map((value, index) => price(String(index + 1000), String(index + 10000), value));
  const stockRows = priceRows.map(row => stock(row[1]));
  const inventoryRows = priceRows.map(row => live(row[1], row[4], { stock: 30 }));
  const result = filterTemuEnrollmentWorkbook(workbook(priceRows, stockRows), scope(inventoryRows));
  assert.equal(result.inspectedProductCount, 135);
  assert.equal(result.site, 'UK');
  assert.equal(result.productCount, 44);
  assert.equal(result.skuCount, 44);
  assert.deepEqual(result.rejected, { scope: 0, group: 0, stock: 0, policy: 91 });
  assert.deepEqual(result.sheets.map(sheet => sheet.rows.length), [45, 45]);
  assert.equal(result.filled, undefined);
});

test('an activity type resolves only one identical theme from both native sheets', () => {
  const valid = workbook([price('31', '41')], [stock('31')]);
  const settings = scope([live('31', '41')], { activityTheme: undefined, activityType: '官方大促' });
  assert.equal(filterTemuEnrollmentWorkbook(valid, settings).activityTheme, theme);
  const mixed = workbook([price('31', '41')], [stock('31'), ['9-长期活动-官方大促', '42', '30']]);
  assert.throws(() => filterTemuEnrollmentWorkbook(mixed, settings), /同一个活动主题/u);
  assert.throws(() => filterTemuEnrollmentWorkbook(valid, { ...settings, activityType: '限时秒杀' }), /同一个活动主题/u);
});

test('a regional official file respects each native country and the Tencent declaration floor', () => {
  const eligible = price('31', '41', '189.99', { country: '德国站' });
  const belowFloor = price('32', '42', '179.99', { country: '德国站' });
  const foreign = price('33', '43', '200', { country: '英国站' });
  const exact = { price: 240, currency: 'CNY', country: '德国站、法国站', pricingStyle: '连帽卫衣' };
  const policy = { kind: 'workbookReference', marginPct: 20, minimumSuggestedCny: 28,
    book: { quotes: [{ style: '连帽卫衣', country: '德国', currency: 'CNY', listing: 250,
      floor: 180, activity: 145, costAfterSales: 100 }] } };
  const result = filterTemuEnrollmentWorkbook(workbook([eligible, belowFloor, foreign],
    ['31', '32', '33'].map(id => stock(id))), scope([
    live('31', '41', exact), live('32', '42', exact), live('33', '43', { ...exact, country: '德国站、英国站' }),
  ], { policy, site: '欧盟地区' }));
  assert.equal(result.skuCount, 1);
  assert.equal(result.rejected.policy, 1);
  assert.equal(result.rejected.scope, 1);
  assert.deepEqual(result.sheets[0].rows.slice(1), [eligible]);
});

test('an unbound reference uses comparable CNY prices without reducing an official price', () => {
  const policy = { kind: 'workbookReference', marginPct: 20, minimumSuggestedCny: 28,
    book: { quotes: [
      { style: '长袖上衣', country: '德国', currency: 'CNY', listing: 220, floor: 120 },
      { style: '连帽卫衣', country: '德国', currency: 'CNY', listing: 230, floor: 145 },
      { style: '其他站点', country: '英国', currency: 'CNY', listing: 220, floor: 210 },
    ] } };
  const products = [live('31', '41', { country: '德国站', price: 230, currency: 'CNY' })];
  const settings = scope(products, { policy, site: '欧盟地区' });
  assert.equal(filterTemuEnrollmentWorkbook(workbook([price('31', '41', '170', { country: '德国站' })],
    [stock('31')]), settings).skuCount, 1);
  assert.equal(filterTemuEnrollmentWorkbook(workbook([price('31', '41', '140', { country: '德国站' })],
    [stock('31')]), settings).rejected.policy, 1);
});

test('cached identities require the current template CNY price, workbook floors and the lower known stock', () => {
  const quoted = (listing, floor) => ({ style: String(listing), country: '德国', currency: 'CNY', listing, floor });
  const policy = { kind: 'workbookReference', requireNativePriceBasis: true, marginPct: 20, minimumSuggestedCny: 28,
    book: { quotes: [quoted(250, 100), quoted(170, 160)] } };
  const native = workbook([price('31', '41', '150', { country: '德国站' })], [stock('31')]);
  const check = (policy, patch) => filterTemuEnrollmentWorkbook(native, scope(
    [live('31', '41', { country: '德国站', price: 250, stock: 50, currency: 'CNY', ...patch })], { policy, site: '德国站' }));
  assert.equal(check({ ...policy, requireNativePriceBasis: false }).skuCount, 1);
  assert.equal(check(policy).rejected.policy, 1, 'historical low floor cannot qualify a higher current workbook floor');
  assert.equal(check({ ...policy, book: { quotes: [quoted(250, 200), quoted(170, 120)] } }).rejected.policy, 1,
    'the historical higher floor remains binding');
  const acceptable = { ...policy, book: { quotes: [quoted(250, 100), quoted(170, 120)] } };
  assert.equal(check(acceptable).skuCount, 1);
  assert.equal(check(acceptable, { stock: 29 }).rejected.stock, 1, 'native recommendation cannot override lower known stock');
});

test('combines explicit country prices and trusts folded SKUs only under a verified on-sale SKC and native site', () => {
  const policy = { kind: 'workbookReference', marginPct: 20, minimumSuggestedCny: 28,
    book: { quotes: [{ style: '夹克', country: '德国', currency: 'CNY', listing: 230, floor: 150 }] } };
  const settings = scope([live('31', '41', { country: '德国站、奥地利站、...' })], {
    policy, site: '欧盟地区', sites: ['德国站', '法国站'], nativeProductMarkets: [['31', ['德国站', '法国站']]],
  });
  const german = price('31', '41', '185', { country: '德国站' });
  const french = price('31', '41', '196', { country: '法国站' });
  const folded = price('31', '42', '196', { country: '法国站' });
  const nativeFile = prices => workbook(prices, [stock('31')]);
  assert.equal(filterTemuEnrollmentWorkbook(nativeFile([german, french, folded]), settings).skuCount, 3);
  assert.equal(filterTemuEnrollmentWorkbook(nativeFile([german, french, folded]),
    { ...settings, nativeProductMarkets: [] }).rejected.group, 1);
  assert.equal(filterTemuEnrollmentWorkbook(nativeFile([german, french, folded.map((v, i) => i === 2 ? '99' : v)]),
    settings).rejected.group, 1);
  assert.equal(filterTemuEnrollmentWorkbook(nativeFile([german, price('31', '42', '190', { country: '奥地利站' })]),
    settings).rejected.scope, 1);
});
