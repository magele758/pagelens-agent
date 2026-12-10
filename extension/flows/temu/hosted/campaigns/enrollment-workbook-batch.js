import { readTemuEnrollmentSource } from './enrollment-workbook-source.js';
import { countryName } from '../pricing/store.js';
import { openWorkbookArchive, readLocalWorkbook } from '../pricing/xlsx.js';
import { encodeTemuEnrollmentWorkbook, verifyTemuEnrollmentWorkbookSource, filterTemuEnrollmentWorkbook,
  maximumTemuEnrollmentUploadBytes } from './enrollment-workbook.js';
import { isTemuCampaignGroup, temuCampaignMarket, temuCountryInMarket } from './markets.js';

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const priceSheet = '活动申报价格';
const stockSheet = '活动库存';
const themeColumn = '活动类型(活动主题)';
const priceHeaders = [themeColumn, 'SPU ID', 'SKC ID', 'SKC货号', 'SKU ID', 'SKU货号', '颜色属性', '尺码属性', '站点', '活动申报价格', '币种'];
const stockHeaders = [themeColumn, 'SPU ID', '活动库存'];
const compact = value => typeof value === 'string' ? value.normalize('NFKC').trim() : '';
const topicTitle = value => compact(value).replace(/\s+/gu, ' ');
const nativeThemePattern = /^[1-9]\d{0,23}-(长期活动|专题活动)-([^\u0000-\u001f]{1,180})$/u;
const id = value => typeof value === 'string' && /^[1-9]\d{0,23}$/u.test(value);
const cents = value => /^\d{1,8}(?:\.\d{1,2})?$/u.test(value) ? Math.round(Number(value) * 100) : null;
const key = (...parts) => JSON.stringify(parts);

function sheetRows(workbook, name, headers) {
  const matches = workbook?.sheets?.filter(sheet => sheet.name === name);
  const rows = matches?.length === 1 ? matches[0].rows : null;
  if (!Array.isArray(rows) || !Array.isArray(rows[0]) || rows[0].length !== headers.length ||
      headers.some((title, column) => compact(rows[0][column]) !== title))
    throw Error(`Temu「${name}」列名或顺序已变化。`);
  return rows;
}

export function readTemuEnrollmentSheetRows(workbook) {
  return [sheetRows(workbook, priceSheet, priceHeaders), sheetRows(workbook, stockSheet, stockHeaders)];
}

function dataRow(row, length) {
  if (!Array.isArray(row) || row.length !== length || row.some(cell => cell != null &&
      (typeof cell !== 'string' || cell.length > 32767 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(cell))))
    throw Error('Temu 报名工作簿存在无效单元格。');
  return Array.from(row, cell => cell ?? '');
}

// Each source is the filtered result of one verified native template. A repeated
// product keeps its own price and stock for each exact Temu activity theme.
export function mergeTemuEnrollmentWorkbooks(entries, { expectedSite, minimumCny = 28, regionalReference = false, includeProductIds = false } = {}) {
  const marketOf = regionalReference ? temuCampaignMarket : countryName;
  const market = marketOf(expectedSite);
  const minCents = typeof minimumCny === 'number' ? cents(String(minimumCny)) : null;
  if (!Array.isArray(entries) || !entries.length || !market ||
      market === '全球' || !regionalReference && ['欧洲', '欧区', '欧盟地区', '欧盟地区+英国'].includes(market) ||
      minCents === null || minCents < 2800)
    throw Error('合并活动工作簿需要明确站点和不低于 28 元人民币的报价底线。');
  const prices = [sheetRows(entries[0], priceSheet, priceHeaders)[0].slice()];
  const stocks = [sheetRows(entries[0], stockSheet, stockHeaders)[0].slice()];
  const themes = new Set();
  const products = new Map();
  const identities = new Map();
  const skuKeys = new Set();
  const stockKeys = new Set();
  let minimumPrice = Infinity;

  for (const entry of entries) {
    const theme = entry?.activityTheme;
    if (entry?.source !== 'temu-native-workbook' || marketOf(entry.site) !== market || !compact(theme) ||
        !Array.isArray(entry.sheets) || entry.sheets.length !== 2)
      throw Error('合并只接受同一站点下已核实的 Temu 活动模板。');
    const priceRows = sheetRows(entry, priceSheet, priceHeaders).slice(1);
    const stockRows = sheetRows(entry, stockSheet, stockHeaders).slice(1);
    if (!priceRows.length || !stockRows.length) throw Error('Temu 活动缺少可报名的价格或库存行。');
    const currentGroups = new Set();
    for (const data of priceRows) {
      const row = dataRow(data, priceHeaders.length);
      const [rowTheme, spuId, skcId, , skuId, sourceSku, , , site, quote, currency] = row;
      const price = cents(quote);
      if (rowTheme !== theme || !id(spuId) || !id(skcId) || !id(skuId) || !regionalReference && !sourceSku ||
          marketOf(site) !== market && !(regionalReference && temuCountryInMarket(site, market)))
        throw Error('Temu 活动的报价行缺少可核实的主题、商品规格或站点。');
      if (currency !== 'CNY' || price === null || price < minCents) throw Error('Temu 活动报价低于本轮底价或币种不是人民币。');
      const skuKey = regionalReference ? key(rowTheme, skuId, marketOf(site)) : key(rowTheme, skuId);
      const metadata = key(spuId, skcId, row[3], sourceSku, row[6], row[7]);
      if (skuKeys.has(skuKey) || identities.has(skuId) && identities.get(skuId) !== metadata)
        throw Error('Temu 活动存在重复商品规格或同一规格的商品资料不一致。');
      skuKeys.add(skuKey);
      identities.set(skuId, metadata);
      currentGroups.add(spuId);
      const active = products.get(spuId) || new Set();
      active.add(theme);
      products.set(spuId, active);
      prices.push(row);
      minimumPrice = Math.min(minimumPrice, price);
    }
    for (const data of stockRows) {
      const row = dataRow(data, stockHeaders.length);
      const [rowTheme, spuId, quantity] = row;
      const stockKey = key(rowTheme, spuId);
      if (rowTheme !== theme || !currentGroups.delete(spuId) || stockKeys.has(stockKey) ||
          !/^\d{1,9}$/u.test(quantity) || Number(quantity) < 1)
        throw Error('Temu 活动库存无法与同一主题的商品逐一对应。');
      stockKeys.add(stockKey);
      stocks.push(row);
    }
    if (currentGroups.size) throw Error('Temu 活动报价行缺少对应的商品库存。');
    themes.add(theme);
  }

  return {
    sheets: [{ name: priceSheet, rows: prices }, { name: stockSheet, rows: stocks }],
    themes: [...themes], priceRowCount: prices.length - 1, stockRowCount: stocks.length - 1,
    productCount: products.size, ...(includeProductIds && { productIds: [...products.keys()] }),
    minimumPriceCny: minimumPrice / 100, minimumRequiredCny: minCents / 100,
    repeatedProductCount: [...products.values()].filter(active => active.size > 1).length,
  };
}

export function verifiedTemuEnrollmentActivityRules(rules) {
  if (!Array.isArray(rules) || !rules.length || rules.length > 100)
    throw Error('缺少本轮从 Temu 核实的活动规则。');
  const themes = new Set();
  return rules.map(({ activityType, activityTheme, topicName, minimumActivityStock, maximumNativeThemes = 1 } = {}) => {
    const theme = typeof activityTheme === 'string' && nativeThemePattern.exec(activityTheme);
    const namedTopic = topicTitle(topicName);
    const exactTheme = topicName === undefined && theme && (theme[2] === activityType ||
      activityType === '专题活动' && theme[1] === '专题活动');
    const exactTopic = activityTheme === undefined && activityType === '专题活动' && namedTopic && namedTopic.length <= 180 &&
      !/[\u0000-\u001f\u007f]/u.test(namedTopic);
    const identity = key(activityType, exactTheme ? activityTheme : namedTopic);
    if ((!exactTheme && !exactTopic) || themes.has(identity) || !Number.isSafeInteger(minimumActivityStock) || minimumActivityStock < 1 ||
        !Number.isSafeInteger(maximumNativeThemes) || maximumNativeThemes < 1 || maximumNativeThemes > (exactTopic ? 100 : 1))
      throw Error('Temu 活动主题、类型或库存规则没有唯一核实。');
    themes.add(identity);
    return { activityType, ...(exactTheme ? { activityTheme } : { topicName: namedTopic, maximumNativeThemes }), minimumActivityStock };
  });
}

export function matchesTemuEnrollmentRule(rule, activityType, activityTheme) {
  if (rule.activityType !== activityType || typeof activityTheme !== 'string') return false;
  if (rule.activityTheme) return rule.activityTheme === activityTheme;
  const parsed = nativeThemePattern.exec(activityTheme);
  return parsed?.[1] === '专题活动' && topicTitle(parsed[2]) === rule.topicName;
}

// Only activity themes tied to live rules are eligible for the generated file.
export async function buildTemuEnrollmentBatch(bytes, scope, { collect } = {}) {
  const activities = verifiedTemuEnrollmentActivityRules(scope?.activityRules);
  const workbook = scope.wholeSite === true ? await readTemuEnrollmentSource(bytes) : await readLocalWorkbook(bytes);
  const prices = sheetRows(workbook, priceSheet, priceHeaders).slice(1);
  const stocks = sheetRows(workbook, stockSheet, stockHeaders).slice(1);
  const minimumCny = Math.max(28, scope.policy?.minimumSuggestedCny || 0);
  const policy = { ...scope.policy, minimumSuggestedCny: minimumCny };
  const candidates = new Set();
  const entries = [];
  const themes = [];
  const rejected = {};
  let nativeProductMarkets = scope.nativeProductMarkets;
  if (scope.wholeSite === true) {
    const expected = scope.sites?.length === 1 && temuCampaignMarket(scope.sites[0]);
    const sitesInFile = new Set(prices.map(row => row[8]));
    if (!expected || isTemuCampaignGroup(expected) || !sitesInFile.size ||
        [...sitesInFile].some(site => temuCampaignMarket(site) !== expected))
      throw Error('Temu 导出文件的报价站点与本标签页选择的国家不一致。');
    // The native picker abbreviates country lists. Its single-country export
    // proves the exact SPU/site pair; listing and SKC identity are checked separately.
    nativeProductMarkets = [...new Set(prices.map(row => row[1]))].map(productId => [productId, [expected]]);
  }
  const byTheme = new Map();
  for (const [index, rows] of [prices, stocks].entries()) {
    for (const row of rows) {
      if (!compact(row[0])) throw Error('Temu 工作表有未关联到活动主题的数据行。');
      if (!byTheme.has(row[0])) byTheme.set(row[0], [[], []]);
      byTheme.get(row[0])[index].push(row);
    }
  }
  const foundThemes = [...byTheme.keys()];
  const usedThemes = new Set();
  for (const rule of activities) {
    const { activityType, minimumActivityStock } = rule;
    const matchingThemes = foundThemes.filter(theme => matchesTemuEnrollmentRule(rule, activityType, theme));
    if (matchingThemes.length > (rule.maximumNativeThemes ?? 1) || matchingThemes.some(theme => usedThemes.has(theme)))
      throw Error('Temu 原生工作簿无法唯一关联所选专题。');
    for (const activityTheme of matchingThemes) {
      usedThemes.add(activityTheme);
      const [candidatePrices, candidateStocks] = byTheme.get(activityTheme);
      if (!candidatePrices.length || !candidateStocks.length) throw Error('Temu 原生工作簿的报价与库存工作表缺少相同主题。');
      for (const row of [...candidatePrices, ...candidateStocks]) {
        if (id(row[1])) candidates.add(row[1]);
      }
      const nativeTheme = { sheets: [
        { name: priceSheet, rows: [workbook.sheets[0].rows[0], ...candidatePrices] },
        { name: stockSheet, rows: [workbook.sheets[1].rows[0], ...candidateStocks] },
      ] };
      const entry = filterTemuEnrollmentWorkbook(nativeTheme, {
        site: scope.site, sites: scope.sites, shopName: scope.shopName, inventory: scope.inventory, policy, activityTheme, minimumActivityStock,
        nativeProductMarkets,
      });
      for (const [reason, count] of Object.entries(entry.rejected)) rejected[reason] = (rejected[reason] || 0) + count;
      if (!entry.productCount || !entry.skuCount) continue;
      entries.push({ source: entry.source, site: entry.site, sheets: entry.sheets, activityTheme });
      const coveredSites = [...new Set(entry.products.flatMap(product => product.items.map(item => item.site)))];
      themes.push({ activityType, activityTheme, productCount: entry.productCount, priceRowCount: entry.skuCount,
        ...(scope.sites && { sites: coveredSites }) });
    }
  }
  const receipt = { source: 'temu-native-batch-workbook', site: scope.site, candidateCount: candidates.size, themes,
    ...(collect && { candidateProductIds: [...candidates] }),
    rejected, unverifiedThemeCount: foundThemes.length - usedThemes.size, ...(scope.sites && { sites: scope.sites }) };
  if (!entries.length)
    return { ...receipt, productCount: 0, priceRowCount: 0, stockRowCount: 0, repeatedProductCount: 0 };
  const batch = mergeTemuEnrollmentWorkbooks(entries, { expectedSite: scope.site, minimumCny,
    regionalReference: scope.policy?.kind === 'workbookReference', includeProductIds: scope.policy?.exactSpuQuotes === true });
  const { productCount, priceRowCount, stockRowCount, repeatedProductCount, minimumPriceCny } = batch;
  const summary = { ...receipt, productCount, priceRowCount, stockRowCount, repeatedProductCount, minimumPriceCny,
    ...(batch.productIds && { productIds: batch.productIds }) };
  if (collect) {
    await collect({ sheets: batch.sheets, templateBytes: bytes, themes });
    return summary;
  }
  return { ...summary, encoded: encodeTemuEnrollmentWorkbook(await writeTemuEnrollmentBatch(bytes, batch, workbook)) };
}

const workbookParts = ['[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml',
  'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml', 'xl/styles.xml', 'xl/theme/theme1.xml', 'xl/workbook.xml',
  'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml'];
const namespaceElements = (root, name) => [...root.getElementsByTagNameNS(main, name)];
const xmlBytes = document => new TextEncoder().encode(new XMLSerializer().serializeToString(document));
const xmlAttribute = value => value.replace(/[<&"\n\r\t]/gu, character => ({
  '<': '&lt;', '&': '&amp;', '"': '&quot;', '\n': '&#10;', '\r': '&#13;', '\t': '&#9;',
})[character]);
const attributesExcept = (node, excluded) => Array.from(node.attributes)
  .filter(({ name }) => !excluded.includes(name))
  .map(({ name, value }) => ` ${name}="${xmlAttribute(value)}"`).join('');

function updateWorksheet(doc, rows, numericColumn, sharedIndex) {
  const sheetData = namespaceElements(doc, 'sheetData')[0];
  const dimension = namespaceElements(doc, 'dimension')[0];
  const samples = sheetData && Array.from(sheetData.children).slice(0, 2);
  const columns = rows[0].length;
  const cells = samples?.map(row => namespaceElements(row, 'c'));
  if (!dimension || samples?.length !== 2 || cells.some(group => group.length !== columns))
    throw Error('Temu 官方模板的表头样式或活动数据列已变化。');
  dimension.setAttribute('ref', `A1:${String.fromCharCode(64 + columns)}${rows.length}`);
  const marker = 'pagelens-workbook-sheet-rows';
  sheetData.replaceChildren(doc.createComment(marker));
  const [before, after, extra] = new XMLSerializer().serializeToString(doc).split(`<!--${marker}-->`);
  if (after === undefined || extra !== undefined) throw Error('Temu 官方工作表无法保留原始格式。');
  const rowFormats = samples.map(row => ({ tag: row.nodeName, attributes: attributesExcept(row, ['r']) }));
  const cellFormats = cells.map(row => row.map(cell => ({
    tag: cell.nodeName, attributes: attributesExcept(cell, ['r', 't']), valueTag: cell.prefix ? cell.prefix + ':v' : 'v',
  })));
  const chunks = [before];
  let chunk = [];
  rows.forEach((row, rowIndex) => {
    const sample = rowIndex === 0 ? 0 : 1;
    const rowNumber = String(rowIndex + 1);
    const format = rowFormats[sample];
    chunk.push(`<${format.tag} r="${rowNumber}"${format.attributes}>`);
    row.forEach((value, column) => {
      const { tag, attributes, valueTag } = cellFormats[sample][column];
      const at = String.fromCharCode(65 + column) + rowNumber;
      const start = `<${tag} r="${at}"${attributes}`;
      if (value === '') chunk.push(start + '/>');
      else {
        const numeric = rowIndex > 0 && column === numericColumn;
        const payload = numeric ? value : sharedIndex(value);
        chunk.push(`${start}${numeric ? '' : ' t="s"'}><${valueTag}>${payload}</${valueTag}></${tag}>`);
      }
    });
    chunk.push(`</${format.tag}>`);
    if (rowIndex % 256 === 255) {
      chunks.push(chunk.join(''));
      chunk = [];
    }
  });
  return new Blob([...chunks, chunk.join(''), after]);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc & 1 ? 0xedb88320 : 0) ^ (crc >>> 1);
  return crc >>> 0;
});

function crcUpdate(crc, bytes) {
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc;
}

// Store the native OOXML parts in a standard ZIP with raw DEFLATE and CRC-32.
export async function zipWorkbookParts(parts) {
  const encoder = new TextEncoder();
  const files = await Promise.all(parts.map(async ([path, raw]) => {
    const file = raw instanceof Blob ? raw : new Blob([raw]);
    let crc = 0xffffffff;
    const checksum = new TransformStream({
      transform(bytes, controller) {
        crc = crcUpdate(crc, bytes);
        controller.enqueue(bytes);
      },
    });
    const stream = file.stream().pipeThrough(checksum).pipeThrough(new CompressionStream('deflate-raw'));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    return { name: encoder.encode(path), size: file.size, crc: (crc ^ 0xffffffff) >>> 0, compressed };
  }));
  const localLength = files.reduce((total, { name, compressed }) => total + 30 + name.length + compressed.length, 0);
  const directoryLength = files.reduce((total, { name }) => total + 46 + name.length, 0);
  const output = new Uint8Array(localLength + directoryLength + 22);
  const view = new DataView(output.buffer);
  const word = (position, value) => view.setUint16(position, value, true);
  const long = (position, value) => view.setUint32(position, value, true);
  let local = 0, central = localLength;
  for (const { name, size, crc, compressed } of files) {
    long(local, 0x04034b50);
    word(local + 4, 20);
    word(local + 6, 0x0800);
    word(local + 8, 8);
    word(local + 12, 0x21);
    long(local + 14, crc);
    long(local + 18, compressed.length);
    long(local + 22, size);
    word(local + 26, name.length);
    output.set(name, local + 30);
    output.set(compressed, local + 30 + name.length);

    long(central, 0x02014b50);
    word(central + 4, 20);
    word(central + 6, 20);
    word(central + 8, 0x0800);
    word(central + 10, 8);
    word(central + 14, 0x21);
    long(central + 16, crc);
    long(central + 20, compressed.length);
    long(central + 24, size);
    word(central + 28, name.length);
    long(central + 42, local);
    output.set(name, central + 46);
    local += 30 + name.length + compressed.length;
    central += 46 + name.length;
  }
  long(central, 0x06054b50);
  word(central + 8, files.length);
  word(central + 10, files.length);
  long(central + 12, directoryLength);
  long(central + 16, localLength);
  return output;
}

export async function writeTemuEnrollmentBatch(bytes, batch, parsedSource) {
  verifyTemuEnrollmentWorkbookSource(bytes, parsedSource?.templates instanceof Map);
  const archive = openWorkbookArchive(bytes);
  const native = parsedSource || await readLocalWorkbook(bytes);
  const archiveFiles = archive.names.filter(path => !path.endsWith('/'));
  if (archiveFiles.length !== workbookParts.length || workbookParts.some(path => !archiveFiles.includes(path)) ||
      native.sheets.length !== 2 || native.sheets[0].name !== priceSheet || native.sheets[1].name !== stockSheet)
    throw Error('Temu 官方 Excel 文件格式已变化，需要重新核对下载模板。');
  const prices = sheetRows(batch, priceSheet, priceHeaders);
  const stocks = sheetRows(batch, stockSheet, stockHeaders);
  const minimum = Math.max(2800, cents(String(batch.minimumRequiredCny ?? '28')) ?? Infinity);
  for (const input of prices.slice(1)) {
    const row = dataRow(input, priceHeaders.length);
    const price = cents(row[9]);
    if (row[10] !== 'CNY' || price === null || price < minimum)
      throw Error('Temu 活动报价低于本轮底价或币种不是人民币。');
  }
  for (const input of stocks.slice(1)) {
    const row = dataRow(input, stockHeaders.length);
    if (!/^\d{1,9}$/u.test(row[2]) || Number(row[2]) < 1) throw Error('Temu 活动库存必须为正整数。');
  }
  const nativePrices = sheetRows(native, priceSheet, priceHeaders);
  const nativeStocks = sheetRows(native, stockSheet, stockHeaders);
  if (priceHeaders.some((_, index) => prices[0][index] !== nativePrices[0][index]) ||
      stockHeaders.some((_, index) => stocks[0][index] !== nativeStocks[0][index]))
    throw Error('合并工作簿与所用 Temu 官方模板的原始表头不同。');
  const pricePath = 'xl/worksheets/sheet1.xml';
  const stockPath = 'xl/worksheets/sheet2.xml';
  const stringsPath = 'xl/sharedStrings.xml';
  const [priceDoc, stockDoc, stringsDoc] = await Promise.all([pricePath, stockPath, stringsPath]
    .map(path => native.templates?.get(path)?.cloneNode(true) || archive.readDocument(path)));
  const strings = stringsDoc.documentElement;
  const dictionary = new Map();
  let uses = 0;
  strings.replaceChildren();
  function sharedIndex(value) {
    uses++;
    if (!dictionary.has(value)) {
      dictionary.set(value, dictionary.size);
      const item = stringsDoc.createElementNS(main, 'si');
      const text = stringsDoc.createElementNS(main, 't');
      text.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
      text.textContent = value;
      item.append(text);
      strings.append(item);
    }
    return dictionary.get(value);
  }
  const updated = new Map([
    [pricePath, updateWorksheet(priceDoc, prices, 9, sharedIndex)],
    [stockPath, updateWorksheet(stockDoc, stocks, 2, sharedIndex)],
  ]);
  strings.setAttribute('count', String(uses));
  strings.setAttribute('uniqueCount', String(dictionary.size));
  updated.set(stringsPath, xmlBytes(stringsDoc));
  const output = await zipWorkbookParts(await Promise.all(workbookParts.map(async path => [path, updated.get(path) || await archive.readEntry(path)])));
  if (output.length > maximumTemuEnrollmentUploadBytes) {
    const error = new Error('本批报名文件超过当前导入大小，需缩小批次。');
    error.code = 'TEMU_WORKBOOK_UPLOAD_LIMIT';
    error.actualBytes = output.length;
    throw error;
  }
  return output;
}
