import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { openWorkbookArchive, readLocalWorkbook } from '../../pricing/xlsx.js';
import { buildTemuEnrollmentBatch, mergeTemuEnrollmentWorkbooks, writeTemuEnrollmentBatch,
  zipWorkbookParts } from '../enrollment-workbook-batch.js';
import { readTemuEnrollmentSource } from '../enrollment-workbook-source.js';
import { createTemuEnrollmentConsolidation } from '../enrollment-workbook-consolidation.js';
import { decodeTemuEnrollmentWorkbook, maximumTemuEnrollmentUploadBytes } from '../enrollment-workbook.js';

const dom = new JSDOM();
globalThis.DOMParser = dom.window.DOMParser;
globalThis.XMLSerializer = dom.window.XMLSerializer;
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const priceHeaders = ['活动类型(活动主题）', 'SPU ID', 'SKC ID', 'SKC货号', 'SKU ID', 'SKU货号', '颜色属性', '尺码属性', '站点', '活动申报价格', '币种'];
const stockHeaders = ['活动类型(活动主题）', 'SPU ID', '活动库存'];
const official = '5-长期活动-官方大促';
const clearance = '4-长期活动-清仓甩卖';
const options = { expectedSite: '英国站', minimumCny: 28 };

function activity(activityTheme, count, { price = '28.00', stock = '30', offset = 0 } = {}) {
  const prices = [priceHeaders.slice()];
  const stocks = [stockHeaders.slice()];
  for (let product = offset; product < count + offset; product++) {
    const id = String(40_000_000_000 + product);
    prices.push([activityTheme, id, String(60_000_000_000 + product), `SKC-${product}`, String(80_000_000_000 + product),
      `UK-${product}`, '蓝色 & 白色', '', '英国站', price, 'CNY']);
    stocks.push([activityTheme, id, stock]);
  }
  return { source: 'temu-native-workbook', activityTheme, site: 'UK',
    sheets: [{ name: '活动申报价格', rows: prices }, { name: '活动库存', rows: stocks }] };
}

async function nativeEnvelope() {
  const strings = [...new Set([...priceHeaders, ...stockHeaders, official, '40000000000', '60000000000', 'SKC-0', '80000000000',
    'UK-0', '英国站', 'CNY'])];
  const refs = values => values.map(value => strings.indexOf(value));
  const record = (values, row, numeric) => `<row r="${row}" s="3">${values.map((value, column) => {
    const at = String.fromCharCode(65 + column) + row;
    if (value == null) return `<c r="${at}" s="3"/>`;
    return `<c r="${at}" s="${row === 1 ? 2 : 3}"${column !== numeric ? ' t="s"' : ''}><v>${value}</v></c>`;
  }).join('')}</row>`;
  const p = refs([official, '40000000000', '60000000000', 'SKC-0', '80000000000', 'UK-0', 'unused', 'unused', '英国站', 'unused', 'CNY']);
  p[6] = p[7] = undefined;
  p[9] = '30.15';
  const s = [...refs([official, '40000000000']), '30'];
  const styles = `<styleSheet xmlns="${main}"><cellXfs count="4">${'<xf/>'.repeat(4)}</cellXfs></styleSheet>`;
  const unused = '<root/>';
  const envelope = {
    '[Content_Types].xml': unused, '_rels/.rels': unused, 'docProps/app.xml': unused, 'docProps/core.xml': unused,
    'xl/_rels/workbook.xml.rels': '<Relationships>' + [1, 2].map(index =>
      `<Relationship Id="rId${index}" Target="worksheets/sheet${index}.xml"/>`).join('') + '</Relationships>',
    'xl/styles.xml': styles, 'xl/theme/theme1.xml': unused,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${relationships}"><sheets>` +
      '<sheet name="活动申报价格" r:id="rId1"/><sheet name="活动库存" r:id="rId2"/></sheets></workbook>',
    'xl/sharedStrings.xml': `<sst xmlns="${main}">${strings.map(value => `<si><t>${value}</t></si>`).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><dimension ref="A1:K2"/><sheetData>` +
      record(refs(priceHeaders), 1) + record(p, 2, 9) + '</sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${main}"><dimension ref="A1:C2"/><sheetData>` +
      record(refs(stockHeaders), 1) + record(s, 2, 2) + '</sheetData></worksheet>',
  };
  const encoder = new TextEncoder();
  return zipWorkbookParts(Object.entries(envelope).map(([path, xml]) => [path, encoder.encode(xml)]));
}

function verifiedMarket(site, { price, stock, count = 2, activityTheme = official, activityType = '官方大促' } = {}) {
  const { sheets } = activity(activityTheme, count, { price, stock });
  for (const row of sheets[0].rows.slice(1)) row[8] = site;
  return { sheets, themes: [{ activityTheme, activityType, sites: [site] }] };
}

test('combines verified workbook fragments across products, distinct site prices and themes in one import', async () => {
  const templateBytes = await nativeEnvelope();
  const consolidation = createTemuEnrollmentConsolidation({ site: '欧盟地区' });
  const italy = verifiedMarket('意大利站', { price: '31', count: 251 });
  await consolidation.add({ ...italy, templateBytes });
  const netherlands = verifiedMarket('荷兰站', { price: '32', count: 251 });
  const bytes = await writeTemuEnrollmentBatch(templateBytes, netherlands);
  await consolidation.add({ bytes, themes: netherlands.themes });
  await consolidation.add({ ...italy, templateBytes });
  await consolidation.add({ ...verifiedMarket('意大利站', { activityTheme: clearance, activityType: '清仓甩卖' }), templateBytes });
  const result = await consolidation.finish();
  assert.equal(result.productCount, 251);
  assert.equal(result.priceRowCount, 504);
  assert.equal(result.stockRowCount, 253);
  assert.equal(result.conflictingGroupCount, 0);
  assert.equal(result.files.length, 1);
  const [file] = result.files;
  const updated = decodeTemuEnrollmentWorkbook(file.encoded);
  assert.equal(file.bytesLength, updated.length);
  const { sheets } = await readLocalWorkbook(updated);
  assert.deepEqual(sheets[0].rows.filter(row => row[1] === '40000000000' && row[0] === official).map(row => row.slice(8, 10)),
    [['意大利站', '31'], ['荷兰站', '32']]);
  assert.deepEqual(sheets[1].rows.filter(row => row[1] === '40000000000'), [
    [official, '40000000000', '30'], [clearance, '40000000000', '30'],
  ]);
  assert.deepEqual(file.themes, [
    { activityType: '官方大促', activityTheme: official, sites: ['意大利', '荷兰'], productCount: 251, priceRowCount: 502 },
    { activityType: '清仓甩卖', activityTheme: clearance, sites: ['意大利'], productCount: 2, priceRowCount: 2 },
  ]);
});

test('omits only exact activity and product groups with conflicting stock or prices', async () => {
  const consolidation = createTemuEnrollmentConsolidation({ site: '欧盟地区' });
  const templateBytes = await nativeEnvelope();
  await consolidation.add({ ...verifiedMarket('意大利站', { count: 3 }), templateBytes });
  const stockConflict = verifiedMarket('荷兰站', { stock: '20', count: 1 });
  await consolidation.add(stockConflict);
  const priceConflict = verifiedMarket('意大利站', { price: '70' });
  await consolidation.add(priceConflict);
  const result = await consolidation.finish();
  assert.equal(result.conflictingGroupCount, 2);
  assert.equal(result.productCount, 1);
  const { sheets } = await readLocalWorkbook(decodeTemuEnrollmentWorkbook(result.files[0].encoded));
  assert.deepEqual(sheets.map(sheet => sheet.rows.slice(1).map(row => row[1])), [
    ['40000000002'], ['40000000002'],
  ]);
});

test('rejects unverified markets from across-shard consolidation', async () => {
  const templateBytes = await nativeEnvelope();
  const consolidation = createTemuEnrollmentConsolidation({ site: '欧盟地区' });
  await assert.rejects(consolidation.add(verifiedMarket('英国站')), /站点/u);
  const altered = verifiedMarket('意大利站');
  altered.sheets[0].rows[1][8] = '荷兰站';
  await assert.rejects(consolidation.add(altered), /站点/u);
  await consolidation.add({ ...verifiedMarket('意大利站'), templateBytes });
  assert.equal((await consolidation.finish()).files.length, 1);
});

test('splits only after a real upload size overflow and keeps each activity product pair intact', async () => {
  const templateBytes = await nativeEnvelope();
  const consolidation = createTemuEnrollmentConsolidation({ site: '欧盟地区' });
  const input = verifiedMarket('意大利站', { count: 1080, price: '32' });
  for (const row of input.sheets[0].rows.slice(1)) row[5] = randomBytes(22_500).toString('base64');
  await consolidation.add({ ...input, templateBytes });
  const result = await consolidation.finish();
  assert.equal(result.files.length, 2);
  assert.equal(result.stockRowCount, 1080);
  assert.equal(result.priceRowCount, 1080);
  assert.ok(result.files.every(file => file.bytesLength <= maximumTemuEnrollmentUploadBytes &&
    file.productCount === file.stockRowCount && file.priceRowCount === file.stockRowCount));
  assert.equal(result.files.reduce((count, file) => count + file.productCount, 0), 1080);
});

test('writes over 500 price rows with distinct prices and stocks for the same SPU across two themes', async () => {
  const sources = [activity(official, 260), activity(clearance, 260, { price: '41.20', stock: '10' })];
  const merged = mergeTemuEnrollmentWorkbooks(sources, options);
  assert.equal(merged.priceRowCount, 520);
  assert.equal(merged.stockRowCount, 520);
  assert.equal(merged.productCount, 260);
  assert.equal(merged.repeatedProductCount, 260);
  assert.equal(merged.minimumPriceCny, 28);
  assert.deepEqual(merged.themes, [official, clearance]);

  const template = await nativeEnvelope();
  const bytes = await writeTemuEnrollmentBatch(template, merged);
  assert.deepEqual(await readLocalWorkbook(bytes), { sheets: merged.sheets });
  const parts = openWorkbookArchive(bytes);
  const xml = await parts.readDocument('xl/worksheets/sheet1.xml');
  assert.equal(xml.querySelector('dimension').getAttribute('ref'), 'A1:K521');
  assert.equal(xml.querySelector('c[r="E262"]').getAttribute('t'), 's');
  assert.equal(xml.querySelector('c[r="J262"]').getAttribute('t'), null);
  assert.equal(xml.querySelector('c[r="J262"] v').textContent, '41.20');
  assert.deepEqual(await parts.readEntry('xl/styles.xml'), await openWorkbookArchive(template).readEntry('xl/styles.xml'));
});

test('rejects below-floor prices, wrong currency, missing stock and duplicate or changed SKU identities', async () => {
  assert.throws(() => mergeTemuEnrollmentWorkbooks([activity(official, 1, { price: '27.99' })], options), /低于/);
  const foreign = activity(official, 1);
  foreign.sheets[0].rows[1][10] = 'GBP';
  assert.throws(() => mergeTemuEnrollmentWorkbooks([foreign], options), /币种/);
  const missingStock = activity(official, 2);
  missingStock.sheets[1].rows.pop();
  assert.throws(() => mergeTemuEnrollmentWorkbooks([missingStock], options), /缺少对应/);
  assert.throws(() => mergeTemuEnrollmentWorkbooks([activity(official, 1), activity(official, 1)], options), /重复/);
  const changedSku = activity(clearance, 1);
  changedSku.sheets[0].rows[1][5] = 'UK-mismatch';
  assert.throws(() => mergeTemuEnrollmentWorkbooks([activity(official, 1), changedSku], options), /不一致/);

  const template = await nativeEnvelope();
  const higherFloor = mergeTemuEnrollmentWorkbooks([activity(official, 1, { price: '30' })], { ...options, minimumCny: 30 });
  higherFloor.sheets[0].rows[1][9] = '29';
  await assert.rejects(() => writeTemuEnrollmentBatch(template, higherFloor), /低于/);
});

test('builds a mixed native export only from confirmed rules, on-sale inventory and the configured price and stock thresholds', async () => {
  const source = mergeTemuEnrollmentWorkbooks([
    activity(official, 2, { price: '33', stock: '30' }), activity(clearance, 2, { price: '39.50', stock: '10' }),
    activity('32-专题活动-额外降价超级万人团', 2, { price: '31', stock: '15' }),
  ], options);
  const native = await writeTemuEnrollmentBatch(await nativeEnvelope(), source);
  const result = await buildTemuEnrollmentBatch(native, { site: '英国站', shopName: 'Shop A',
    policy: { skuPrefix: 'UK', minimumSuggestedCny: 35 },
    inventory: { account: 'Shop A', complete: true,
      products: [0, 1].map(product => ({ id: String(40_000_000_000 + product), skcId: String(60_000_000_000 + product),
        skuId: String(80_000_000_000 + product), sourceSku: `UK-${product}`, listed: true, country: '英国', stock: product ? 8 : 30 })) },
    activityRules: [{ activityType: '官方大促', activityTheme: official, minimumActivityStock: 30 },
      { activityType: '清仓甩卖', activityTheme: clearance, minimumActivityStock: 10 }],
  });
  assert.deepEqual(result.themes, [{ activityType: '清仓甩卖', activityTheme: clearance, productCount: 1, priceRowCount: 1 }]);
  assert.equal(result.candidateCount, 2);
  assert.equal(result.productCount, 1);
  assert.equal(result.priceRowCount, 1);
  assert.equal(result.minimumPriceCny, 39.5);
  assert.equal(result.unverifiedThemeCount, 1);
  const rebuilt = await readLocalWorkbook(Uint8Array.from(atob(result.encoded), byte => byte.charCodeAt(0)));
  assert.equal(rebuilt.sheets[0].rows[1][0], clearance);
  assert.equal(rebuilt.sheets[1].rows[1][2], '10');
});

test('resolves a selected topic by exact native suffix and preserves its long ID and original punctuation', async () => {
  const heading = '【营销热点】春季新品+周末+节日+返场，85折组合主题';
  const theme = '9901010000000001-专题活动-' + heading;
  const ambiguous = '9901010000000002-专题活动-' + heading.normalize('NFKC');
  const envelope = await nativeEnvelope();
  const encode = entries => writeTemuEnrollmentBatch(envelope, mergeTemuEnrollmentWorkbooks(entries, options));
  const scope = { site: '英国站', shopName: 'Shop A', policy: { skuPrefix: 'UK', minimumSuggestedCny: 28 },
    inventory: { account: 'Shop A', complete: true, products: [{ id: '40000000000', skcId: '60000000000',
      skuId: '80000000000', sourceSku: 'UK-0', listed: true, country: '英国', stock: 30 }] },
    activityRules: [{ activityType: '专题活动', topicName: heading.normalize('NFKC'), minimumActivityStock: 15 }],
  };
  const native = await encode([activity(theme, 1, { price: '29', stock: '15' })]);
  const output = await buildTemuEnrollmentBatch(native, scope);
  assert.deepEqual(output.themes, [{ activityType: '专题活动', activityTheme: theme, productCount: 1, priceRowCount: 1 }]);
  const rebuilt = await readLocalWorkbook(Uint8Array.from(atob(output.encoded), byte => byte.charCodeAt(0)));
  assert(rebuilt.sheets.every(sheet => sheet.rows[1][0] === theme));
  const prefixOnly = { ...scope, activityRules: [{ ...scope.activityRules[0], topicName: heading.slice(0, -1) }] };
  assert.equal((await buildTemuEnrollmentBatch(native, prefixOnly)).priceRowCount, 0);
  const dual = await encode([activity(theme, 1, { price: '29', stock: '15' }), activity(ambiguous, 1, { price: '29', stock: '15' })]);
  await assert.rejects(() => buildTemuEnrollmentBatch(dual, scope), /无法唯一/u);
  const withTwoVerifiedDates = { ...scope, activityRules: [{ ...scope.activityRules[0], maximumNativeThemes: 2 }] };
  const combined = await buildTemuEnrollmentBatch(dual, withTwoVerifiedDates);
  assert.deepEqual(combined.themes.map(row => row.activityTheme), [theme, ambiguous]);
  assert.equal(combined.priceRowCount, 2);
});

test('a full-site worker rejects a native template downloaded for a different country', async () => {
  const template = await nativeEnvelope();
  const activityRules = [{ activityType: '官方大促', activityTheme: official, minimumActivityStock: 30 }];
  await assert.rejects(buildTemuEnrollmentBatch(template, {
    wholeSite: true, sites: ['荷兰站'], site: '欧盟地区', activityRules,
  }), /报价站点与本标签页/u);
  const [product] = activity(official, 1).sheets[0].rows.slice(1);
  const result = await buildTemuEnrollmentBatch(template, {
    wholeSite: true, sites: ['英国站'], site: 'UK', shopName: '英国店', activityRules,
    inventory: { account: '英国店', complete: true, products: [{
      id: product[1], skcId: product[2], skuId: product[4], sourceSku: product[5], country: '英国站', listed: true, stock: 40,
    }] },
    policy: { skuPrefix: 'UK-', minimumSuggestedCny: 28 },
  });
  assert.equal(result.productCount, 1);
  assert.equal(result.priceRowCount, 1);
  assert.equal(result.minimumPriceCny, 30.15);
});

test('dense single-country sheets preserve sparse values, positions and styles with implicit addresses', async () => {
  const bytes = await nativeEnvelope();
  const native = openWorkbookArchive(bytes);
  const parts = await Promise.all(native.names.map(async name => {
    const data = await native.readEntry(name);
    if (!name.startsWith('xl/worksheets/')) return [name, data];
    const xml = new TextDecoder().decode(data).replace(/<c r="[A-K]2"/gu, '<c');
    return [name, new TextEncoder().encode(xml)];
  }));
  const compact = await zipWorkbookParts(parts);
  const baseline = await readLocalWorkbook(bytes);
  assert.deepEqual(await readLocalWorkbook(compact), baseline);
  assert.deepEqual((await readTemuEnrollmentSource(compact)).sheets, baseline.sheets);
  assert.deepEqual(await openWorkbookArchive(compact).readEntry('xl/styles.xml'), await native.readEntry('xl/styles.xml'));
});
