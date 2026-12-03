import { readLocalWorkbook } from '../pricing/xlsx.js';
import { readTemuEnrollmentSheetRows, writeTemuEnrollmentBatch } from './enrollment-workbook-batch.js';
import { encodeTemuEnrollmentWorkbook, maximumTemuEnrollmentUploadBytes } from './enrollment-workbook.js';
import { isTemuCampaignGroup, temuCampaignMarket, temuCountryInMarket } from './markets.js';

const sheetNames = ['活动申报价格', '活动库存'];
const excelDataRowLimit = 1_048_575;
const validId = value => typeof value === 'string' && /^[1-9]\d{0,23}$/u.test(value);
const validAmount = value => typeof value === 'string' && /^\d{1,8}(?:\.\d{1,2})?$/u.test(value);
const sameRow = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
const key = (...values) => JSON.stringify(values);

export function createTemuEnrollmentConsolidation({ site, minimumCny = 28 } = {}) {
  const market = temuCampaignMarket(site);
  if (!market || market === '全球' || !Number.isFinite(minimumCny) || minimumCny < 28)
    throw Error('合并 Temu 报名 Excel 需要明确的活动市场和人民币底价。');
  const withinMarket = value => value === market || temuCountryInMarket(value, market);
  const groups = new Map();
  const conflicting = new Set();
  const identities = new Map();
  const types = new Map();
  let template;
  let headers;
  let sealed = false;

  async function add({ bytes, sheets, templateBytes, themes } = {}) {
    if (sealed) throw Error('本轮 Temu 报名 Excel 已整理完成。');
    const workbook = sheets ? { sheets } : await readLocalWorkbook(bytes);
    const [prices, stocks] = readTemuEnrollmentSheetRows(workbook);
    if (headers?.some((row, index) => !sameRow(row, [prices, stocks][index][0])))
      throw Error('Temu 报名 Excel 的表头不一致。');
    if (!Array.isArray(themes) || !themes.length) throw Error('缺少已核对的 Temu 活动范围。');
    const rules = new Map();
    for (const { activityTheme, activityType, sites } of themes) {
      if (!activityTheme || !activityType || rules.has(activityTheme) ||
          types.has(activityTheme) && types.get(activityTheme) !== activityType)
        throw Error('Temu 报名 Excel 的活动主题无法核对。');
      if (sites !== undefined && !Array.isArray(sites)) throw Error('Temu 报名 Excel 的站点范围无法核对。');
      const markets = sites && new Set(sites.map(temuCampaignMarket));
      if (markets && (!markets.size || [...markets].some(value => !withinMarket(value))))
        throw Error('Temu 报名 Excel 有未核对的活动站点。');
      rules.set(activityTheme, { activityType, markets });
    }

    const incoming = new Map();
    for (const input of stocks.slice(1)) {
      const row = Array.from(input, cell => cell ?? '');
      const [theme, id, quantity] = row;
      const groupKey = key(theme, id);
      if (row.length !== 3 || !rules.has(theme) || !validId(id) || !/^\d{1,9}$/u.test(quantity) ||
          Number(quantity) < 1 || incoming.has(groupKey))
        throw Error('Temu 报名 Excel 的活动库存行无法核对。');
      incoming.set(groupKey, { theme, id, stock: row, quotes: [] });
    }
    for (const input of prices.slice(1)) {
      const row = Array.from(input, cell => cell ?? '');
      const [theme, id, skcId, , skuId, , , , rowSite, quote, currency] = row;
      const market = temuCampaignMarket(rowSite);
      const group = incoming.get(key(theme, id));
      const rule = rules.get(theme);
      if (row.length !== 11 || !group || !validId(skcId) || !validId(skuId) ||
          !withinMarket(market) || rule.markets && !rule.markets.has(market) ||
          currency !== 'CNY' || !validAmount(quote) || Number(quote) < minimumCny)
        throw Error('Temu 报名 Excel 的报价、商品规格或站点无法核对。');
      group.quotes.push({ row, market, skuId });
    }
    if (!incoming.size || [...incoming.values()].some(group => !group.quotes.length))
      throw Error('Temu 报名 Excel 的库存与报价范围不一致。');

    headers ??= [prices[0], stocks[0]];
    const candidateTemplate = templateBytes ?? bytes;
    if (candidateTemplate && (!template || candidateTemplate.byteLength < template.byteLength))
      template = candidateTemplate;
    if (!template) throw Error('缺少已核对的 Temu 官方 Excel 模板。');
    for (const [theme, rule] of rules) types.set(theme, rule.activityType);
    for (const [groupKey, incomingGroup] of incoming) {
      if (!groups.has(groupKey))
        groups.set(groupKey, { ...incomingGroup, quotes: new Map(), marketsBySku: new Map() });
      const group = groups.get(groupKey);
      if (Number(group.stock[2]) !== Number(incomingGroup.stock[2])) conflicting.add(groupKey);
      for (const { row, market, skuId } of incomingGroup.quotes) {
        const identity = key(row[1], row[2], row[3], row[5], row[6], row[7]);
        if (!identities.has(skuId)) identities.set(skuId, { identity, groups: new Set() });
        const known = identities.get(skuId);
        known.groups.add(groupKey);
        if (known.conflicted) conflicting.add(groupKey);
        else if (known.identity !== identity) {
          known.conflicted = true;
          for (const affected of known.groups) conflicting.add(affected);
        }
        const byMarket = group.marketsBySku.get(skuId) || new Map();
        const previous = byMarket.get(market);
        if (previous) {
          if (!sameRow(previous, row)) conflicting.add(groupKey);
          continue;
        }
        if (isTemuCampaignGroup(market) ? byMarket.size > 0 : [...byMarket.keys()].some(isTemuCampaignGroup))
          conflicting.add(groupKey);
        byMarket.set(market, row);
        group.marketsBySku.set(skuId, byMarket);
        group.quotes.set(key(skuId, market), row);
      }
    }
  }

  function summarize(entries, includeSheets = false) {
    const themes = new Map();
    const productIds = new Set();
    const prices = includeSheets ? [headers[0]] : undefined;
    const stocks = includeSheets ? [headers[1]] : undefined;
    let priceRowCount = 0;
    let minimumPriceCny = Infinity;
    for (const group of entries) {
      if (!themes.has(group.theme))
        themes.set(group.theme, { activityType: types.get(group.theme), activityTheme: group.theme,
          sites: new Set(), productCount: 0, priceRowCount: 0 });
      const theme = themes.get(group.theme);
      theme.productCount++;
      productIds.add(group.id);
      stocks?.push(group.stock);
      for (const row of group.quotes.values()) {
        theme.sites.add(temuCampaignMarket(row[8]));
        theme.priceRowCount++;
        priceRowCount++;
        minimumPriceCny = Math.min(minimumPriceCny, Number(row[9]));
        prices?.push(row);
      }
    }
    return {
      themes: [...themes.values()].map(theme => ({ ...theme, sites: [...theme.sites] })),
      productCount: productIds.size, priceRowCount, stockRowCount: entries.length,
      ...(priceRowCount && { minimumPriceCny }),
      ...(includeSheets && { sheets: sheetNames.map((name, index) => ({ name, rows: [prices, stocks][index] })) }),
    };
  }

  async function fit(entries, files) {
    const { sheets, ...summary } = summarize(entries, true);
    try {
      // The native export was parsed and checked before collection. Preserve its
      // cover data while avoiding a second parse of every original worksheet row.
      const verifiedTemplate = { sheets: sheetNames.map((name, index) => ({ name, rows: [headers[index]] })) };
      const output = await writeTemuEnrollmentBatch(template, { sheets, minimumRequiredCny: minimumCny }, verifiedTemplate);
      files.push({ ...summary, bytesLength: output.byteLength, encoded: encodeTemuEnrollmentWorkbook(output) });
    } catch (error) {
      if (error.code !== 'TEMU_WORKBOOK_UPLOAD_LIMIT' || entries.length < 2) throw error;
      const target = summary.priceRowCount * (error.actualBytes
        ? 0.97 * maximumTemuEnrollmentUploadBytes / error.actualBytes : 0.5);
      let split = 1;
      let rows = entries[0].quotes.size;
      while (split < entries.length - 1 && rows + entries[split].quotes.size <= target) {
        rows += entries[split].quotes.size;
        split++;
      }
      await fit(entries.slice(0, split), files);
      await fit(entries.slice(split), files);
    }
  }

  async function finish() {
    if (sealed) throw Error('本轮 Temu 报名 Excel 已整理完成。');
    sealed = true;
    const entries = [...groups].filter(([group]) => !conflicting.has(group)).map(([, entry]) => entry);
    const files = [];
    let start = 0;
    let rows = 0;
    for (let end = 0; end < entries.length; end++) {
      const count = entries[end].quotes.size;
      if (count > excelDataRowLimit) throw Error('同一 Temu 商品的单个活动明细超过 Excel 行数上限。');
      if (rows + count > excelDataRowLimit || end - start >= excelDataRowLimit) {
        await fit(entries.slice(start, end), files);
        start = end;
        rows = 0;
      }
      rows += count;
    }
    if (start < entries.length) await fit(entries.slice(start), files);
    return { ...summarize(entries), files, conflictingGroupCount: conflicting.size };
  }

  return { add, finish };
}
