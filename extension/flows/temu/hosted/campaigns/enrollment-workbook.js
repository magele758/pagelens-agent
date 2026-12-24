import { countryName } from '../pricing/store.js';
import { readLocalWorkbook } from '../pricing/xlsx.js';
import { campaignPriceResolver, workbookCampaignPriceFloor } from './campaign-price-policy.js';
import { isTemuCampaignGroup, temuCampaignMarket, temuCountryInMarket, temuProductMatchesMarket } from './markets.js';

const priceSheetName = '活动申报价格';
const stockSheetName = '活动库存';
const theme = '活动类型(活动主题)';
const priceHeaders = [theme, 'SPU ID', 'SKC ID', 'SKC货号', 'SKU ID', 'SKU货号', '颜色属性', '尺码属性', '站点', '活动申报价格', '币种'];
const stockHeaders = [theme, 'SPU ID', '活动库存'];
const clean = value => typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
const exactId = value => typeof value === 'string' && /^[1-9]\d{0,23}$/u.test(value) ? value : '';
const wholeStock = value => /^\d{1,9}$/u.test(value) ? Number(value) : null;
const cnyCents = value => /^\d{1,8}(?:\.\d{1,2})?$/u.test(value) ? Math.round(Number(value) * 100) : null;

function table(sheets, name, required) {
  const matches = sheets.filter(sheet => clean(sheet?.name) === name);
  const [sheet] = matches;
  if (matches.length !== 1 || !Array.isArray(sheet.rows) || !sheet.rows.length || !sheet.rows.every(Array.isArray))
    throw new Error(`缺少唯一的 Temu「${name}」工作表。`);
  const [header, ...rows] = sheet.rows;
  const columns = new Map();
  for (const field of required) {
    const positions = header.flatMap((cell, index) => clean(cell) === field ? [index] : []);
    if (positions.length !== 1) throw new Error(`Temu「${name}」工作表缺少唯一的「${field}」列。`);
    columns.set(field, positions[0]);
  }
  return { name, header, rows, cell: (row, field) => row[columns.get(field)] };
}

function activityGroups({ rows, cell }, activityTheme) {
  const groups = new Map();
  for (const row of rows) {
    if (row.every(value => value == null || clean(value) === '' && typeof value === 'string')) continue;
    const rowTheme = clean(cell(row, theme));
    if (!rowTheme) throw new Error('Temu 工作表有未关联到活动主题的数据行。');
    if (rowTheme !== activityTheme) continue;
    const productId = exactId(cell(row, 'SPU ID'));
    if (!productId) throw new Error('Temu 工作表有无法核对 SPU ID 的活动行。');
    if (!groups.has(productId)) groups.set(productId, []);
    groups.get(productId).push(row);
  }
  return groups;
}

// The workbook is price/stock evidence for one already verified activity,
// market, shop and complete inventory. No result acknowledges a form mutation.
export function filterTemuEnrollmentWorkbook(workbook, {
  activityTheme, activityType, site, sites, shopName, inventory, policy, nativeProductMarkets, minimumActivityStock = 1,
} = {}) {
  const activityName = clean(activityTheme), type = clean(activityType);
  const reference = policy?.kind === 'workbookReference';
  const exactSpu = reference && policy.exactSpuQuotes === true;
  const market = reference ? temuCampaignMarket(site) : countryName(site);
  const marketOf = reference ? temuCampaignMarket : countryName;
  const inMarket = value => marketOf(value) === market ||
    reference && isTemuCampaignGroup(market) && temuCountryInMarket(value, market);
  const expectedMarkets = Array.isArray(sites) ? new Set(sites.map(marketOf)) : null;
  if (sites !== undefined && (!expectedMarkets?.size || expectedMarkets.size !== sites.length ||
      sites.some(value => !inMarket(value)) ||
      expectedMarkets.size > 1 && (!reference || [...expectedMarkets].some(isTemuCampaignGroup))))
    throw Error('Temu 报名模板的实际站点超出本轮经营范围。');
  const siteAllowed = value => inMarket(value) && (!expectedMarkets ||
    expectedMarkets.has(marketOf(value)) || expectedMarkets.size === 1 && expectedMarkets.has(market));
  const resolve = reference ? campaignPriceResolver(policy, { reference: !policy.requireExactPrice }) : null;
  const skuPrefix = policy?.skuPrefix;
  const minimumCny = policy?.minimumSuggestedCny;
  const requiredCategory = clean(policy?.requiredCategory);
  if (policy?.requiredCategory !== undefined && (!requiredCategory || requiredCategory.length > 120 ||
      /[\u0000-\u001f\u007f]/u.test(policy.requiredCategory))) throw Error('Temu 报名类目必须使用店铺中可核对的完整类目名称。');
  const minCents = typeof minimumCny === 'number' ? cnyCents(String(minimumCny)) : null;
  if ((!activityName && !type) || !market || market === '全球' ||
      !reference && ['欧洲', '欧区', '欧盟地区', '欧盟地区+英国'].includes(market) ||
      !clean(shopName) || clean(inventory?.account) !== clean(shopName) || inventory?.complete !== true ||
      !Array.isArray(inventory.products) ||
      (reference ? !Array.isArray(policy.book?.quotes) || !policy.book.quotes.length :
        typeof skuPrefix !== 'string' || !skuPrefix.length || skuPrefix.trim() !== skuPrefix) ||
      minCents === null || minCents <= 0 || !Number.isSafeInteger(minimumActivityStock) || minimumActivityStock < 1)
    throw new Error('请先核实 Temu 同一店铺的完整在售商品、活动、单一站点及报名策略。');
  if (!Array.isArray(workbook?.sheets)) throw new Error('未读取到 Temu 报名工作簿。');

  const prices = table(workbook.sheets, priceSheetName, priceHeaders);
  const stocks = table(workbook.sheets, stockSheetName, stockHeaders);
  let activity = activityName;
  if (type) {
    const nativeThemes = table => [...new Set(table.rows.map(row => clean(table.cell(row, theme))).filter(Boolean))];
    const [priceThemes, stockThemes] = [prices, stocks].map(nativeThemes);
    const [nativeTheme] = priceThemes;
    if (priceThemes.length !== 1 || stockThemes.length !== 1 || nativeTheme !== stockThemes[0] ||
        nativeTheme.split('-').at(-1) !== type || (activity && activity !== nativeTheme))
      throw new Error('没有从两张 Temu 工作表核实同一个活动主题。');
    activity = nativeTheme;
  }
  const byPrice = activityGroups(prices, activity);
  const byStock = activityGroups(stocks, activity);
  if (!byPrice.size && !byStock.size) throw new Error('Temu 报名工作簿不含指定活动的记录。');
  const verified = new Map();
  const parents = new Map();
  const nativeMarkets = new Map(reference && Array.isArray(nativeProductMarkets) ? nativeProductMarkets.map(([id, values]) =>
    [id, new Set(values.filter(siteAllowed).map(marketOf))]) : []);
  for (const product of inventory.products) {
    if (product?.listed !== true || !exactId(product.id) ||
        (reference ? !temuProductMatchesMarket(product, market) : countryName(product.country) !== market)) continue;
    if (!verified.has(product.id)) verified.set(product.id, new Map());
    const parentKey = JSON.stringify([product.id, product.skcId]);
    if (reference && exactId(product.skcId) && !parents.has(parentKey)) parents.set(parentKey, product);
    const skus = verified.get(product.id);
    const skuId = exactId(product.skuId);
    if (reference && skuId) {
      if (!skus.has(skuId)) skus.set(skuId, []);
      skus.get(skuId).push(product);
    } else skus.set(skuId, skuId && !skus.has(skuId) ? product : null);
  }

  const products = [];
  const eligiblePrices = [prices.header];
  const eligibleStocks = [stocks.header];
  const rejected = { scope: 0, group: 0, stock: 0, policy: 0, ...(requiredCategory && { category: 0 }) };
  const productIds = new Set([...byPrice.keys(), ...byStock.keys()]);
  let skuCount = 0;
  for (const productId of productIds) {
    const rows = byPrice.get(productId) || [];
    const stockRows = byStock.get(productId) || [];
    const skus = verified.get(productId);
    if (!skus || rows.some(row => !siteAllowed(prices.cell(row, '站点')))) { rejected.scope++; continue; }
    if (stockRows.length !== 1 || !rows.length || !reference && rows.length !== skus.size) { rejected.group++; continue; }
    const activityStock = wholeStock(stocks.cell(stockRows[0], '活动库存'));
    if (activityStock === null || activityStock < minimumActivityStock) { rejected.stock++; continue; }

    const seen = new Map();
    const items = [];
    const colorPrices = new Map();
    let reject;
    for (const row of rows) {
      const skuId = exactId(prices.cell(row, 'SKU ID'));
      const skcId = exactId(prices.cell(row, 'SKC ID'));
      const sourceSku = prices.cell(row, 'SKU货号');
      const nativeSite = marketOf(prices.cell(row, '站点'));
      const sourceSkus = reference ? skus.get(skuId) || [] : [];
      const parentMatches = sourceSkus.filter(product => product.skcId === skcId &&
        (!product.sourceSku || !sourceSku || product.sourceSku === sourceSku));
      const identities = parentMatches.filter(product => temuProductMatchesMarket(product, nativeSite));
      let verifiedSku = reference ? (identities.length === 1 ? identities[0] : null) : skus.get(skuId);
      if (reference && !exactSpu && !verifiedSku && !identities.length && nativeMarkets.get(productId)?.has(nativeSite) &&
          (!sourceSkus.length || sourceSkus.length === 1 && parentMatches.length === 1)) {
        // Native templates can contain a SKU folded in the catalog. The current picker
        // proves the SPU/site, and the catalog must still prove the listed parent SKC.
        const parent = parents.get(JSON.stringify([productId, skcId]));
        if (parent) verifiedSku = parentMatches[0] || { id: productId, skcId, title: parent.title, category: parent.category };
      }
      const skuMarkets = seen.get(skuId) || new Set();
      const overlaps = skuMarkets.has(nativeSite) ||
        (isTemuCampaignGroup(nativeSite) ? skuMarkets.size > 0 : [...skuMarkets].some(isTemuCampaignGroup));
      if (!skuId || !skcId || overlaps || !verifiedSku ||
          verifiedSku.skcId !== skcId || !reference && verifiedSku.sourceSku !== sourceSku) { reject = 'group'; break; }
      skuMarkets.add(nativeSite);
      seen.set(skuId, skuMarkets);
      if (requiredCategory && clean(verifiedSku.category) !== requiredCategory) { reject = 'category'; break; }
      if (((!reference || exactSpu) && !Number.isSafeInteger(verifiedSku.stock)) ||
          (Number.isSafeInteger(verifiedSku.stock) && verifiedSku.stock < activityStock)) { reject = 'stock'; break; }
      const currency = prices.cell(row, '币种');
      const suggestedCents = cnyCents(prices.cell(row, '活动申报价格'));
      if (currency !== 'CNY' || suggestedCents === null || suggestedCents < minCents ||
          !reference && (typeof sourceSku !== 'string' || !sourceSku.startsWith(skuPrefix))) { reject = 'policy'; break; }
      if (reference) {
        const amount = suggestedCents / 100;
        const declared = verifiedSku.currency === 'CNY' && verifiedSku.price > 0 ? verifiedSku.price : null;
        const product = { ...verifiedSku, ...(sourceSku && { sourceSku }) };
        const floorFor = priceBasis => workbookCampaignPriceFloor(resolve(product, nativeSite, { priceBasis, currency }), policy.marginPct, exactSpu);
        const floor = floorFor(declared || amount);
        if (floor === null || amount < floor || (declared !== null && amount > declared)) { reject = 'policy'; break; }
        // Historical prices can veto a row, but cannot establish today's qualification.
        // The proposed amount and currency come from this exact native row.
        if (policy.requireNativePriceBasis && declared !== null && declared !== amount) {
          const nativeFloor = floorFor(amount);
          if (nativeFloor === null || amount < nativeFloor) { reject = 'policy'; break; }
        }
        // Temu takes the first SKU price for apparel of the same SKC.
        // Preserve all native prices only when they agree for the market.
        const color = JSON.stringify([skcId, nativeSite]);
        if (colorPrices.has(color) && colorPrices.get(color) !== suggestedCents) { reject = 'policy'; break; }
        colorPrices.set(color, suggestedCents);
      }
      items.push({ skuId, skcId, sourceSku, suggestedPrice: suggestedCents / 100, currency, site: nativeSite });
    }
    if (reject) { rejected[reject]++; continue; }
    products.push({ productId, activityStock, items });
    eligiblePrices.push(...rows);
    eligibleStocks.push(stockRows[0]);
    skuCount += items.length;
  }
  return {
    source: 'temu-native-workbook', activityTheme: activity, site: clean(site), market, products, skuCount,
    inspectedProductCount: productIds.size, productCount: products.length, rejected,
    sheets: [{ name: prices.name, rows: eligiblePrices }, { name: stocks.name, rows: eligibleStocks }],
  };
}

export async function readTemuEnrollmentWorkbook(bytes, scope) {
  return filterTemuEnrollmentWorkbook(await readLocalWorkbook(bytes), scope);
}

export const maximumTemuEnrollmentUploadBytes = 20 * 1024 * 1024;
const maximumSourceBytes = 4 * 1024 * 1024;
// Leaves headroom for inventory and rules in Chrome’s 64 MiB JSON message.
export const maximumTemuEnrollmentSourceBytes = 24 * 1024 * 1024;

function verifyWorkbookBytes(bytes, maximumBytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 32 || bytes.length > maximumBytes ||
      bytes[0] !== 80 || bytes[1] !== 75 || bytes[2] !== 3 || bytes[3] !== 4)
    throw new Error('未收到有效的 Temu 报名工作簿文件。');
  return bytes;
}

function encodeWorkbook(bytes, maximumBytes) {
  verifyWorkbookBytes(bytes, maximumBytes);
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 0x5000)
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x5000)));
  return btoa(chunks.join(''));
}

export const encodeTemuEnrollmentWorkbook = bytes => encodeWorkbook(bytes, maximumTemuEnrollmentUploadBytes);
export const verifyTemuEnrollmentWorkbookSource = (bytes, wholeSite = false) =>
  verifyWorkbookBytes(bytes, wholeSite === true ? maximumTemuEnrollmentSourceBytes : maximumSourceBytes);
export const encodeTemuEnrollmentWorkbookSource = (bytes, wholeSite = false) =>
  encodeWorkbook(bytes, wholeSite === true ? maximumTemuEnrollmentSourceBytes : maximumSourceBytes);

function decodeWorkbook(encoded, maximumBytes) {
  if (typeof encoded !== 'string' || encoded.length < 44 || encoded.length > 4 * Math.ceil(maximumBytes / 3) ||
      encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded))
    throw Error('未收到有效的 Temu 报名工作簿文件。');
  if (typeof Uint8Array.fromBase64 === 'function') return verifyWorkbookBytes(Uint8Array.fromBase64(encoded), maximumBytes);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let offset = 0; offset < binary.length; offset++) bytes[offset] = binary.charCodeAt(offset);
  return verifyWorkbookBytes(bytes, maximumBytes);
}

export const decodeTemuEnrollmentWorkbook = encoded => decodeWorkbook(encoded, maximumTemuEnrollmentUploadBytes);
export const decodeTemuEnrollmentWorkbookSource = (encoded, wholeSite = false) =>
  decodeWorkbook(encoded, wholeSite === true ? maximumTemuEnrollmentSourceBytes : maximumSourceBytes);
