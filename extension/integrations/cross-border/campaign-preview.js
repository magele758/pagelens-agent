import { previewTemuEnrollmentImport } from '../../flows/temu/hosted/campaigns/excel-scene.js';
import { campaignMatches } from '../../flows/temu/hosted/campaigns/costs.js';
import { campaignPriceResolver } from '../../flows/temu/hosted/campaigns/campaign-price-policy.js';
import { isTemuCampaignGroup, scopeTemuCampaignProducts, temuCampaignMarket, temuCountryInMarket } from '../../flows/temu/hosted/campaigns/markets.js';
import {
  collectHostedCampaigns, prefillHostedCampaign,
} from '../../flows/temu/hosted/campaigns/platform.js';
import { linkCostRows } from '../../flows/temu/hosted/campaigns/runtime.js';
import { prepareHostedTemuExcel } from '../../flows/temu/hosted/campaigns/excel-template-runtime.js';
import { prepareHostedTemuExcelBySite } from '../../flows/temu/hosted/campaigns/excel-site-runtime.js';
import { readHostedTemuTraffic } from '../../flows/temu/hosted/campaigns/traffic-runtime.js';
import { countryName, loadPricingState, lookupProductQuote } from '../../flows/temu/hosted/pricing/store.js';
import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { onlinePricingBook } from './pricing-sheet-read.js';
import { publishedWorkbookPricing } from './published-workbook-pricing.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { calculateSkuCampaigns, validSkuCampaignStrategy } from './campaign-sku-strategy.js';

const temuOrigin = 'https://agentseller.temu.com';
const campaignRefPattern = /^[a-f0-9]{64}$/u;
const maxOpenForms = 3;
const shortText = (value, length = 200) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, length) : '';
const bookSource = (book) => {
  const name = String(book.source || '').split(/[\\/]/u).at(-1);
  return /\.xlsx$/iu.test(name) ? shortText(name, 100) : '';
};
const normalizeShop = value => normalizeShopName(shortText(value, 120));
const idList = (values, pattern) => values === undefined || Array.isArray(values) && values.length > 0 && values.length <= 50 &&
  values.every(value => typeof value === 'string' && pattern.test(value));
const spuPattern = /^[1-9]\d{0,23}$/u;

async function campaignRef(shop, id, snapshotId, scope) {
  const key = snapshotId ? [shop, id, snapshotId] : [shop, id];
  if (scope) key.push(scope);
  const bytes = new TextEncoder().encode(JSON.stringify(key));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function campaignFormUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === temuOrigin && !url.username && !url.password &&
      /^\/activity\/marketing-activity(?:\/detail)?\/?$/u.test(url.pathname)) return url.href;
  } catch { /* Responses without a verified Temu form URL remain reviewable. */ }
}

function previewLine({ title, sourceSku, style, country, price, currency, quantity, margin }) {
  return {
    title: shortText(title),
    sourceSku: shortText(sourceSku, 100),
    style: shortText(style, 120),
    country: shortText(country, 60),
    price, currency, quantity, margin,
  };
}

function validEnrollmentPolicy(policy) {
  if (policy?.kind !== 'suggestedPrice') return false;
  const { kind, requiredCategory, ...strategy } = policy;
  return validSkuCampaignStrategy(strategy) && (requiredCategory === undefined ||
    typeof requiredCategory === 'string' && requiredCategory.length <= 120 && requiredCategory.trim() === requiredCategory && !!requiredCategory);
}

export async function executeCampaignPreview(params, context, {
  api = globalThis.chrome,
  session = hostedSession,
  loadPricing = loadPricingState,
  link = linkCostRows,
  scan = collectHostedCampaigns,
  prefill = prefillHostedCampaign,
  prepareExcel = (scope, createTab, onValidated) => {
    const prepare = input => prepareHostedTemuExcel(input, { api,
      previewImport: args => previewTemuEnrollmentImport({ ...args, onValidated }) });
    return scope.policy?.kind === 'workbookReference' && !scope.policy.exactSpuQuotes
      ? prepareHostedTemuExcelBySite(scope, { api, createTab, freshCountryTabs: true, prepare })
      : prepare(scope);
  },
  traffic = (scope) => readHostedTemuTraffic(scope, { api }),
  now = Date.now,
} = {}) {
  const { approved, reportProgress } = context;
  const { platform, phase, shopName, campaignRef: requestedRef, minMargin: requestedMargin, pricingSource, pricingSheet, minimumCny,
    site, keyword, activityIds, spuIds, strategy, fullInventory, enrollmentPolicy, program, inventoryTabs = 5,
    inventoryPageSize = 'auto', inventoryWorkerMode = 'windows' } = params || {};
  const fixed = strategy !== undefined;
  const auto = phase === 'auto';
  const submit = params?.submitEnrollment === true;
  if (submit && (approved !== true || !auto || !fullInventory || !site || !shopName || program || fixed))
    throw Error('仅支持已核实店铺和站点的自动报名。');
  const scopedBook = pricingSource === 'campaign_workbook';
  const published = pricingSource === 'shop_pricing';
  const publishedBook = published ? publishedWorkbookPricing(params) : undefined;
  if (platform !== 'temu' || !['scan', 'prefill', 'auto'].includes(phase) ||
    !Number.isSafeInteger(inventoryTabs) || inventoryTabs < 1 || inventoryTabs > 10 ||
    !['auto', 20, 50, 100, 200, 500].includes(inventoryPageSize) || !['windows', 'tabs'].includes(inventoryWorkerMode) ||
    (requestedMargin !== undefined && (!Number.isFinite(requestedMargin) || requestedMargin < 0 || requestedMargin >= 100)) ||
    (shopName != null && (!normalizeShop(shopName) || shopName.length > 120)) ||
    (site !== undefined && (typeof site !== 'string' || site !== shortText(site, 64))) ||
    (keyword !== undefined && (typeof keyword !== 'string' || keyword !== shortText(keyword, 120))) ||
    (site !== undefined && !site) || (keyword !== undefined && !keyword) ||
    !idList(activityIds, /^[\w.-]{1,128}$/u) || !idList(spuIds, spuPattern) ||
    (requestedRef != null && (phase !== 'prefill' || !campaignRefPattern.test(requestedRef))) ||
    (pricingSource != null && pricingSource !== 'online' && !published && !scopedBook) ||
    (published && (!auto || !publishedBook || program !== undefined || enrollmentPolicy !== undefined)) ||
    (minimumCny !== undefined && !published) ||
    (program !== undefined && (program !== 'traffic' || !auto)) ||
    (auto && (fullInventory !== true || !shopName || !site || keyword !== undefined || activityIds !== undefined)) ||
    (enrollmentPolicy !== undefined && (!auto || !validEnrollmentPolicy(enrollmentPolicy))) ||
    (fullInventory !== undefined && (fullInventory !== true || fixed || !shopName || !site || spuIds && !published ||
      (phase === 'prefill' && !requestedRef))) ||
    (fixed && (!validSkuCampaignStrategy(strategy) || phase !== 'scan' || !shopName || !site ||
      pricingSource !== undefined || pricingSheet !== undefined || params.minMargin !== undefined || requestedRef !== undefined ||
      spuIds !== undefined))) {
    throw Error('活动核算参数不正确。');
  }
  if (phase === 'prefill' && approved !== true) throw Error('请先确认预填活动报名表。');
  const timeout = AbortSignal.timeout(auto && !program ? 57 * 60_000 : fixed || fullInventory ? 18 * 60_000 : 225_000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const data = {
    platform, phase, ...(fixed && { shopName, site, strategy }),
    ...(fullInventory && { fullInventory, shopName, site, inventoryComplete: false }), issues: [], eligibleCampaigns: [],
    ...(auto && { forms: [], filledSkuCount: 0, eligibleCampaignCount: 0, pendingFormCount: 0 }),
    ...(program && { program }),
    ...(enrollmentPolicy && { enrollmentPolicy }),
    ...(published && { minimumCny, submitted: false, requestedProductIds: spuIds, activeProductIds: [] }),
  };
  const country = fixed || !fullInventory ? countryName(site) : temuCampaignMarket(site);
  const search = normalizeShopName(keyword).toLowerCase();
  const requiredActivities = [...new Set(activityIds)].sort();
  const requiredProducts = [...new Set(spuIds)].sort();
  const scoped = country || search || requiredActivities.length || requiredProducts.length
    ? [country, search, requiredActivities, requiredProducts, ...(fullInventory ? ['full-inventory'] : [])] : undefined;
  const matchesActivity = (campaign, id) => campaign.id === id || campaign.recordId === id;
  const meetsScope = (campaign) => (!search || normalizeShopName(campaign.name).toLowerCase().includes(search)) &&
    (!requiredActivities.length || requiredActivities.some(id => matchesActivity(campaign, id)));
  const review = (message) => ({ status: 'needs_review', message, data });
  const progress = (label, { step = label, detail, tabId, current, total } = {}) =>
    reportProgress?.({ step, detail: shortText(detail), tabId, current, total });
  signal.throwIfAborted();
  await progress('读取活动报价规则');
  const onlineBook = pricingSource === 'online' ? onlinePricingBook(pricingSheet) : undefined;
  if (!auto && pricingSource === 'online' && !onlineBook) return review('没有可用于本次活动核算的腾讯核价表，请先同步。');
  if (scopedBook) {
    const positive = value => Number.isFinite(value) && value > 0;
    const rows = pricingSheet?.quotes;
    if (!shopName || pricingSheet?.shopName !== shopName || !pricingSheet.snapshotId || !pricingSheet.shopId ||
        !Array.isArray(rows) || !rows.length || rows.some(row => !row?.style || !row.country ||
          row.currency !== 'CNY' || !positive(row.listing) || !positive(row.floor) || !positive(row.activity) ||
          !positive(row.costAfterSales) || row.listing < row.floor || !Array.isArray(row.skuIds) ||
          !row.skuIds.length || !row.skuIds.every(id => typeof id === 'string' && spuPattern.test(id))))
      return review('请先同步该店货盘和在售商品，核对站点、SKU 与活动底价。');
  }
  let local;
  try {
    local = fixed || published || scopedBook ? undefined : await loadPricing(onlineBook ? { book: onlineBook } : undefined);
  } catch (error) {
    if (!auto) throw error;
    data.issues.push('当前本地报价无法读取。');
  }
  const minMargin = requestedMargin ?? (auto ? local?.campaignMarginPct : undefined) ?? 20;
  if (!fixed) data.minMargin = minMargin;
  const book = scopedBook ? { quotes: pricingSheet.quotes, bySku: true } : onlineBook || local?.book;
  if (!auto && !fixed && !book?.quotes?.length) {
    data.issues.push('请在浏览器助手的「款式核价与活动价」导入本地 Excel 并关联商品货号，然后重新核算。');
    return review('未读取到活动核价表。');
  }
  const pricing = { book, bindings: local?.bindings };
  const referencePolicy = auto && !enrollmentPolicy && book?.quotes?.length
    ? { kind: 'workbookReference', book: { quotes: book.quotes, ...(scopedBook && { bySku: true }) }, bindings: local?.bindings || [], marginPct: minMargin } : undefined;
  const workbookReference = referencePolicy?.book.quotes.some(row => row.currency === 'CNY' &&
    Number.isFinite(row.floor) && row.floor > 0 && Number.isFinite(row.listing) && row.listing >= row.floor &&
    temuCountryInMarket(row.country, country)) === true;
  if (scopedBook && referencePolicy) referencePolicy.requireExactPrice = true;
  if (referencePolicy && !scopedBook && !submit) data.referencePricing = true;
  const resolveQuote = campaignPriceResolver(pricing, { reference: Boolean(referencePolicy) && !scopedBook && !submit });
  if (book) {
    const source = scopedBook ? '店铺货盘' : onlineBook ? '腾讯文档' : bookSource(book);
    data.book = {
      ...(scopedBook && { snapshotId: pricingSheet.snapshotId }),
      styleCount: new Set(book.quotes.map((quote) => quote.style)).size,
      quoteCount: book.quotes.length,
      ...(source && { source }),
      ...(onlineBook && { readAt: onlineBook.at, ...(auto && { url: pricingSheet.sourceUrl }) }),
    };
  }
  if (!await api.permissions.contains({ origins: [temuOrigin + '/*'] }))
    return review('浏览器助手尚未获得 Temu 店铺访问权限。');
  await progress('核对 Temu 店铺和站点', { detail: country });
  const seller = await openTemuTaskSession(session, { signal, chromeApi: api, keep: true, ...(published && { fresh: true }) }, context);
  let tab, keep = false;
  const created = [];
  const retained = [];
  const validated = new Map();
  const register = (id, rows, confirm) => validated.set(id, { rows, confirm });
  async function finishExcel(message) {
    if (!submit) return { status: 'completed', message, data };
    const excel = data.officialTemplate;
    const pages = data.forms.map(form => validated.get(form.tabId ?? tab.id));
    if (excel.status !== 'staged' || excel.importStatus !== 'validated' || excel.issue ||
        excel.submitted !== false || excel.importRejected !== 0 || !data.inventoryComplete || !pages.length || pages.includes(undefined) ||
        pages.length !== validated.size || new Set(pages).size !== pages.length ||
        data.forms.some(form => !form.complete || form.filledCount !== form.expectedCount) ||
        pages.reduce((sum, page) => sum + page.rows, 0) !== excel.importAccepted)
      return review('报名文件未全部通过核对，未点击确认。');
    const receipt = data.enrollmentReceipt = { files: pages.length, confirmed: 0, accepted: 0 };
    for (const page of pages) {
      let result;
      try {
        await context.validateTemuSession?.({ shopName: data.shopName });
        signal.throwIfAborted();
      } catch { return review('店铺状态已变化，已停止后续报名，请核对报名记录。'); }
      try { result = await page.confirm(signal); } catch { result = 'unknown'; }
      if (result === 'blocked') return review('导入页发生变化，已停止后续报名，请核对报名记录。');
      if (result !== 'confirmed') return { status: 'submission_unknown', data,
        message: '报名确认后未核实结果，请查看 Temu 报名记录，勿重复提交。' };
      receipt.confirmed++;
      receipt.accepted += page.rows;
    }
    data.submitted = true;
    return { status: 'completed', message: 'Temu 已确认报名，共 ' + receipt.accepted + ' 条报名项。', data };
  }
  async function createFormTab(seller, initialUrl = 'about:blank') {
    signal.throwIfAborted();
    const next = await api.tabs.create({ url: initialUrl, active: false, windowId: seller.tab.windowId });
    created.push(next);
    return next;
  }
  try {
    const account = normalizeShop(seller.name);
    data.shopName = account;
    if (!isVerifiedTemuShop(account) ||
      (shopName && normalizeShop(shopName).toLowerCase() !== account.toLowerCase()))
      return review('未能核实任务指定的 Temu 店铺。');
    signal.throwIfAborted();
    tab = await createFormTab(seller);
    if (program === 'traffic') {
      await progress('读取 Temu 流量加速入口', { tabId: tab.id });
      const inspected = await traffic({ tabId: tab.id, seller, site, pricing, policy: enrollmentPolicy,
        fallbackPricing: onlineBook ? () => loadPricing().catch(() => undefined) : undefined, minMargin, signal, link });
      data.traffic = inspected.data;
      data.issues.push(...inspected.issues.map(issue => shortText(issue)));
      return review(inspected.data.status === 'unavailable' && data.issues.length ? data.issues.at(-1)
        : inspected.data.status === 'empty' ? '已读取 Temu 商品流量页，当前待开启商品列表为空。'
        : '已核对当前店铺的流量加速入口和报价资料。');
    }
    const refFor = id => campaignRef(account, id, scopedBook ? pricingSheet.snapshotId : onlineBook?.snapshotId, scoped);
    const matchCampaign = async campaign => meetsScope(campaign) && (!requestedRef || await refFor(campaign.id) === requestedRef);
    const read = await scan({
      api,
      platform, tabId: tab.id, signal, now: now(), expectedAccount: seller.name, matchCampaign,
      ...(reportProgress && { onProgress: progress }),
      ...(fullInventory && { fullInventory, activeInventory: true, site: country, inventoryTabs, inventoryPageSize, inventoryWorkerMode }),
      ...(fixed && { fullInventory: true, readOnlySuggestedPrices: true, site: country, skuPrefix: strategy.skuPrefix }),
      ...(auto && { parallelRead: true, windowId: seller.tab.windowId, skuPrefix: enrollmentPolicy?.skuPrefix,
        ...(referencePolicy && { workbookReference, preferWorkbook: isTemuCampaignGroup(country) }) }),
      ...(published && { freshInventory: true, workbookReference: true, preferWorkbook: true }),
    });
    if (read.campaigns.some((item) => item.account !== seller.name))
      return review('活动目录的店铺与本轮核对的店铺不同。');
    if (published) {
      data.inventoryComplete = read.coverage?.products === true && read.inventory?.complete === true;
      data.issues.push(...(read.issues || []).slice(0, 8).map(issue => shortText(issue)));
      if (!data.inventoryComplete || !read.coverage?.catalog)
        return review('未读全当前店铺的在售商品或活动，请重新核对。');
      const active = scopeTemuCampaignProducts(read.products, country).filter(row => row.skuId && requiredProducts.includes(row.id));
      const activeIds = new Set(active.map(row => row.id));
      data.activeProductIds = spuIds.filter(id => activeIds.has(id));
      if (!activeIds.size) return review('本批商品暂未核实为当前站点在售，请查看 Temu 发布审核状态。');
      await progress('仅核算本批已发布商品', { tabId: tab.id, detail: `${activeIds.size}/${spuIds.length} 款在售` });
      const excel = await prepareExcel({ tabId: tab.id, shopName: account, site, inventory: active,
        policy: { kind: 'workbookReference', exactSpuQuotes: true, book: { quotes: publishedBook.quotes },
          minimumSuggestedCny: minimumCny, marginPct: minMargin },
        productIds: data.activeProductIds, campaigns: read.campaigns, signal, reportProgress }, undefined, register);
      data.officialTemplate = excel;
      if (excel.issue) data.issues.push(shortText(excel.issue));
      const url = campaignFormUrl(excel.url);
      if (!url || excel.submitted !== false || !Number.isSafeInteger(excel.filledCount) || excel.filledCount < 1)
        return review(excel.status === 'no-match' || excel.status === 'no-candidates'
          ? '本批商品暂无通过 Temu 活动要求及核价底线的规格。' : 'Temu 未生成可核对的本批活动导入预览。');
      if (!Array.isArray(excel.templateProductIds) || !Array.isArray(excel.eligibleProductIds))
        return review('Temu 导入预览缺少本批商品编号。');
      const templateIds = new Set(excel.templateProductIds);
      const eligibleIds = new Set(excel.eligibleProductIds);
      if (templateIds.size !== excel.templateProductIds.length || [...templateIds].some(id => !activeIds.has(id)) ||
          eligibleIds.size !== excel.eligibleProductIds.length || !eligibleIds.size ||
          [...eligibleIds].some(id => !templateIds.has(id))) return review('Temu 导入预览和本批商品范围不一致。');
      const complete = excel.importStatus === 'validated' && Number.isSafeInteger(excel.importItemCount) &&
        excel.importItemCount > 0 && excel.importItemCount <= excel.filledCount &&
        excel.importAccepted === excel.importItemCount && excel.importRejected === 0 &&
        Number.isFinite(excel.minimumPriceCny) && excel.minimumPriceCny >= minimumCny;
      retained.push(tab);
      data.forms = [{ name: 'Temu 本批商品活动报名', url, filledCount: excel.filledCount,
        expectedCount: excel.filledCount, complete }];
      data.filledSkuCount = excel.filledCount;
      data.eligibleCampaignCount = excel.themes?.length || 0;
      data.pendingFormCount = complete ? 0 : 1;
      await api.tabs.update(tab.id, { active: true }).catch(() => {});
      await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
      const message = complete ? `Temu 已校验通过 ${excel.importAccepted} 条报名项，活动尚未提交。`
        : '已准备本批报名文件，Temu 导入校验待核对。';
      return complete && activeIds.size === spuIds.length ? await finishExcel(message) : review(message);
    }
    await progress('按店铺策略筛选活动和商品', { tabId: tab.id,
      detail: `${read.campaigns.length} 个活动 · ${read.inventory?.productCount ?? read.products.length} 件商品` });
    const metrics = { inventorySource: read.inventory?.source, inventoryScannedAt: read.inventory?.scannedAt,
      inventorySkcCount: read.inventory?.skcCount, inventorySkuCount: read.inventory?.skuCount };
    for (const [key, value] of Object.entries(metrics)) if (value !== undefined) data[key] = value;
    const scopedRead = { ...read,
      campaigns: read.campaigns.filter(meetsScope),
      products: fullInventory ? scopeTemuCampaignProducts(read.products, country)
        : requiredProducts.length ? read.products.filter(row => requiredProducts.includes(String(row.id))) : read.products,
    };
    if (fullInventory) {
      const scopedSkcs = new Set();
      for (const product of scopedRead.products) {
        if (typeof product.skuId === 'string' && product.skuId.trim() &&
            typeof product.skcId === 'string' && product.skcId.trim()) scopedSkcs.add(product.skcId.trim());
      }
      if (scopedSkcs.size) data.scopedSkcCount = scopedSkcs.size;
    }
    if (fixed) {
      const { derivedQualifyingSkuCount, priceAdvisories, ...calculated } = calculateSkuCampaigns(scopedRead, strategy, country);
      Object.assign(data, calculated);
      data.inventoryComplete = read.coverage?.products === true && read.inventory?.complete === true;
      if (Number.isSafeInteger(read.inventory?.pages)) data.inventoryPages = read.inventory.pages;
      if (Number.isSafeInteger(read.inventory?.pageSize)) data.inventoryPageSize = read.inventory.pageSize;
      if (Number.isSafeInteger(read.inventory?.productCount)) data.inventoryProductCount = read.inventory.productCount;
      if (Number.isSafeInteger(read.inventory?.concurrency)) data.inventoryConcurrency = read.inventory.concurrency;
      if (read.inventory?.workerMode) data.inventoryWorkerMode = read.inventory.workerMode;
      data.issues = (read.issues || []).map(issue => shortText(issue)).filter(Boolean).slice(0, 8);
      if (derivedQualifyingSkuCount) {
        data.issues.push(`符合价格条件的活动规格中，有 ${derivedQualifyingSkuCount} 条依据活动页的日常价和建议折扣换算。`);
      }
      const emptyCampaigns = scopedRead.campaigns.filter(campaign => campaign.noEligibleOffers === true);
      if (emptyCampaigns.length) {
        const examples = emptyCampaigns.slice(0, 3).map(campaign => shortText(campaign.name, 42)).filter(Boolean).join('、');
        const details = examples ? '（' + examples + (emptyCampaigns.length > 3 ? '等' : '') + '）' : '';
        data.issues.push(`已核实 ${emptyCampaigns.length} 个活动暂无可报名商品${details}。`);
      }
      if (data.unverifiedCampaignCount) {
        data.issues.push(`${data.unverifiedCampaignCount} 个活动的可报名规格或人民币建议申报价未能完整核实。`);
      }
      if (data.gatedCampaignCount) {
        data.issues.push(`${data.gatedCampaignCount} 个活动没有可直接查看的详情，或平台要求先同意规则才能进入报名。`);
      }
      data.issues.push(...priceAdvisories);
      if (data.unresolvedSkuCount) {
        data.issues.push(`${data.unresolvedSkuCount} 条匹配前缀的规格缺少可核实的站点、SKU 或销售状态。`);
      }
      if (data.eligibleCampaignCount > data.eligibleCampaigns.length ||
          data.eligibleCampaigns.some(campaign => campaign.qualifyingSkuCount > campaign.items.length)) {
        data.issues.push('回执中的活动和规格列表仅展示部分结果，统计包含本次已核实的全部记录。');
      }
      if (!read.coverage?.catalog || !data.inventoryComplete || data.unverifiedCampaignCount || data.unresolvedSkuCount ||
        requiredActivities.some(id => !scopedRead.campaigns.some(campaign => matchesActivity(campaign, id))) ||
        requiredProducts.some(id => !scopedRead.products.some(row => String(row.id) === id))) {
        return review(`已核实 ${data.eligibleCampaignCount} 个活动符合规则，其余范围仍待核对。`);
      }
      return {
        status: 'completed',
        message: `已核对 ${data.skuCount} 个符合前缀的在售 SKU，其中 ${data.eligibleCampaignCount} 个活动有规格达到人民币 ${strategy.minimumSuggestedCny} 元。`,
        data,
      };
    }
    const snapshot = await link(scopedRead);
    data.campaignCount = snapshot.campaigns.length;
    if (read.campaignRuleCache) data.campaignRuleCache = read.campaignRuleCache;
    data.productCount = new Set(snapshot.products.map((product) => product.id)).size;
    data.issues.push(...(snapshot.issues || []).map((issue) => shortText(issue)).filter(Boolean).slice(0, 12));
    let unverifiedCampaigns = 0;
    if (fullInventory) {
      data.inventoryComplete = snapshot.coverage?.products === true && read.inventory?.complete === true;
      if (Number.isSafeInteger(read.inventory?.pages)) data.inventoryPages = read.inventory.pages;
      if (Number.isSafeInteger(read.inventory?.pageSize)) data.inventoryPageSize = read.inventory.pageSize;
      if (Number.isSafeInteger(read.inventory?.productCount)) data.inventoryProductCount = read.inventory.productCount;
      if (Number.isSafeInteger(read.inventory?.concurrency)) data.inventoryConcurrency = read.inventory.concurrency;
      if (read.inventory?.workerMode) data.inventoryWorkerMode = read.inventory.workerMode;
      if ((phase === 'scan' || auto) && !read.workbookOnly) {
        const unresolved = snapshot.campaigns.filter(campaign => campaign.rules?.confirmed !== true);
        unverifiedCampaigns = unresolved.length;
        const gated = unresolved.filter(campaign => campaign.suggestionGate).length;
        if (auto) Object.assign(data, { unverifiedCampaignCount: unverifiedCampaigns, gatedCampaignCount: gated });
        if (gated) data.issues.push(`${gated} 个活动需要在 Temu 中打开报名入口或确认规则，尚未核实。`);
        if (unverifiedCampaigns > gated) data.issues.push(`${unverifiedCampaigns - gated} 个活动的报名规格或价格条件尚未核实。`);
      }
    }
    const missingActivities = requiredActivities.some(id => !snapshot.campaigns.some(campaign => matchesActivity(campaign, id)));
    const missingProducts = requiredProducts.some(id => !snapshot.products.some(row => String(row.id) === id));
    if (missingActivities) data.issues.push('未从当前店铺核实部分指定活动，请核对 Temu 活动编号。');
    if (missingProducts) data.issues.push('未从当前店铺近七天在售商品核实部分指定商品编号。');
    const category = enrollmentPolicy?.requiredCategory;
    const allowed = product => product.sourceSku?.startsWith(enrollmentPolicy.skuPrefix) &&
      (!category || product.category?.normalize('NFKC').trim() === category.normalize('NFKC'));
    const excludedProducts = category ? new Set(snapshot.products.filter(product => !allowed(product)).map(product => product.id)) : new Set();
    const scopedProducts = enrollmentPolicy ? snapshot.products.filter(product => allowed(product) && !excludedProducts.has(product.id))
      : snapshot.products;
    const quotes = new Map(scopedProducts.map(product => [product, lookupProductQuote(pricing, product)]));
    if (auto && onlineBook && [...quotes.values()].some(quote => !quote)) {
      let localPricing;
      try { localPricing = await loadPricing(); }
      catch { /* A missing local workbook does not invalidate the synchronized workbook. */ }
      if (localPricing?.book?.quotes?.length) {
        let localMatches = 0;
        for (const [product, quote] of quotes) {
          if (quote) continue;
          const fallback = lookupProductQuote(localPricing, product);
          if (!fallback) continue;
          quotes.set(product, fallback);
          localMatches++;
        }
        if (localMatches) data.localQuoteMatchCount = localMatches;
      }
    }
    data.unmatchedProducts = new Set(scopedProducts.filter((product) => !quotes.get(product)).map((product) => product.id)).size;
    if (data.unmatchedProducts && !referencePolicy)
      data.issues.push(`${data.unmatchedProducts} 件商品缺少作业簿款式和站点关联。`);
    const matches = campaignMatches({ ...snapshot, products: scopedProducts }, (product, offer, matchedCountry) => {
      if (auto && matchedCountry) {
        const quote = quotes.get(product);
        if (quote && temuCampaignMarket(quote.country) === matchedCountry) return quote;
        const priceBasis = offer?.referencePrice ?? (read.inventory?.source === 'cache' ? undefined : product.price);
        return resolveQuote(product, matchedCountry, { priceBasis, currency: offer?.currency });
      }
      const quote = quotes.get(product);
      return quote && (!country || countryName(quote.country) === country) ? quote : undefined;
    }, now(), minMargin, { fullInventory, enrollmentPolicy,
      ...(auto && { selectedMarket: country, requireLiveOffer: read.inventory?.source === 'cache' }) });
    if (enrollmentPolicy) data.sellerSuggestionMatchCount = new Set(matches.filter(item => item.quoteSource === 'seller-suggestion')
      .map(item => item.skuId)).size;
    const byCampaign = new Map();
    for (const item of matches) {
      const items = byCampaign.get(item.campaignId) || [];
      items.push(item);
      byCampaign.set(item.campaignId, items);
    }
    const choices = await Promise.all(snapshot.campaigns.filter((campaign) => byCampaign.has(campaign.id))
      .map(async (campaign) => ({
        campaign,
        ref: await refFor(campaign.id),
        items: byCampaign.get(campaign.id),
      })));
    data.eligibleCampaigns = choices.slice(0, 25).map(({ campaign, ref, items }) => ({
      ref,
      name: shortText(campaign.name),
      qualifyingSkuCount: items.length,
      items: items.slice(0, 8).map(previewLine),
    }));
    if (choices.length > 25) data.issues.push('本次回执展示前 25 个符合条件的活动。');
    if ((!auto && !snapshot.coverage?.catalog) || !snapshot.coverage?.products || (fullInventory && !data.inventoryComplete))
      return review('部分活动或在售商品未读全，请核对回执后重试。');
    if (missingActivities || missingProducts) return review('未核实本次指定的活动或商品范围。');
    if (submit || !choices.length || (auto && referencePolicy && (workbookReference || isTemuCampaignGroup(country) || read.workbookOnly))) {
      if (auto && (enrollmentPolicy || referencePolicy) && scopedProducts.length) {
        try {
          const excel = await prepareExcel({ tabId: tab.id, shopName: account, site, inventory: snapshot.products,
            policy: enrollmentPolicy || { ...referencePolicy, ...(submit && { requireExactPrice: true }), ...(read.inventory?.workbookIdentityCache && { requireNativePriceBasis: true }) },
            campaigns: snapshot.campaigns, signal, reportProgress },
          initialUrl => createFormTab(seller, initialUrl), register);
          data.officialTemplate = excel;
          if (excel.issue) data.issues.push(shortText(excel.issue));
          if (excel.templateProductCount && excel.uninspectedProductCount > 0)
            data.issues.push(`另有 ${excel.uninspectedProductCount} 款未纳入本批模板核算。`);
          if (excel.skippedTopicCount) data.issues.push(shortText(`${excel.skippedTopicCount} 个专题活动尚未纳入本轮模板。${excel.topicIssue || ''}`));
          if (excel.qualifyingSkuCount > 0) {
            data.eligibleCampaignCount = excel.themes?.length || 1;
            data.pendingFormCount = excel.status === 'staged' && !excel.issue ? 0 : 1;
          }
          const independentSites = excel.importMode === 'independent-sites';
          const consolidated = excel.importMode === 'consolidated-workbook';
          if (independentSites) {
            for (const id of excel.preservedTabIds || []) {
              const own = created.find(current => current.id === id);
              if (own && !retained.includes(own)) retained.push(own);
            }
            for (const item of (excel.siteResults || []).flatMap(row => [row, ...(row.batches || [])])) {
              const opened = created.find(current => current.id === item.tabId);
              if (opened && !retained.includes(opened)) retained.push(opened);
            }
          }
          const preview = excel.lastVerified || excel;
          const previewTab = excel.tabId === undefined || excel.tabId === tab.id ? tab :
            created.find(current => current.id === excel.tabId);
          if (previewTab && ['attached', 'staged', 'partial'].includes(excel.status) &&
              Number.isSafeInteger(preview.filledCount) && preview.filledCount > 0 && campaignFormUrl(excel.url)) {
            if (consolidated) {
              for (const item of excel.previewTabs || []) {
                const opened = created.find(current => current.id === item.tabId);
                if (opened && campaignFormUrl(item.url) && !retained.includes(opened)) retained.push(opened);
              }
            }
            if (!retained.includes(previewTab)) retained.push(previewTab);
            data.filledSkuCount = excel.filledCount;
            data.forms = independentSites ? excel.previewTabs.map(item => ({
              name: item.site + '活动报名' + (item.batch ? ' · 第 ' + item.batch + ' 批' : ''), url: item.url, filledCount: item.filledCount, expectedCount: item.qualifyingSkuCount,
              complete: item.validated, site: item.site, tabId: item.tabId, ...(item.batch && { batch:item.batch }),
            })) : consolidated && Array.isArray(excel.previewTabs) ? excel.previewTabs.slice(0, maxOpenForms).map((item, index) => ({
              name: excel.fileCount > 1 ? `Temu 报名 Excel ${index + 1}` : 'Temu 汇总报名 Excel', url: item.url,
              filledCount: item.filledCount, expectedCount: item.filledCount, complete: item.importStatus === 'validated',
            })) : [{ name: shortText(excel.activityTheme || excel.activityType), url: excel.url,
              filledCount: preview.filledCount, expectedCount: preview.qualifyingSkuCount || preview.filledCount,
              complete: preview.importStatus === 'validated' || excel.status === 'staged' && !excel.issue }];
            await api.tabs.update(previewTab.id, { active: true }).catch(() => {});
            await api.windows.update(previewTab.windowId, { focused: true }).catch(() => {});
            const message = Array.isArray(excel.batches) && Number.isSafeInteger(excel.importAccepted)
              ? `已核算 ${excel.coveredProductCount}/${excel.plannedProductCount} 款，Temu 校验通过 ${excel.importAccepted} 条报名项。`
              : Number.isSafeInteger(excel.importAccepted)
              ? `Temu 导入校验通过 ${excel.importAccepted} 条报名项，未通过 ${excel.importRejected ?? 0} 条。` : excel.status === 'staged'
              ? `已准备 ${excel.filledCount} 条报名报价${excel.sessionCount ? `，选定 ${excel.sessionCount} 个活动场次` : ''}，暂无校验回执。`
              : `已在 Temu 报名表放入 ${excel.filledCount} 条报价，场次尚未核实。`;
            return excel.status !== 'staged' || excel.issue || excel.uninspectedProductCount > 0 || unverifiedCampaigns || !snapshot.coverage?.catalog
              ? review(message) : await finishExcel(message);
          }
          if (excel.qualifyingSkuCount > 0)
            return review(`已核实 ${excel.qualifyingSkuCount} 个符合报价门槛的规格，报名文件尚未放入表单。`);
          if (referencePolicy && excel.status !== 'no-match')
            return review('已核对当前站点商品，Temu 尚未返回可用于报名的官方模板。');
        } catch (error) {
          signal.throwIfAborted();
          data.issues.push(shortText(error.message));
          if (referencePolicy && read.workbookOnly)
            return review('当前 Temu 官方模板未完成核算，请查看本轮校验结果。');
        }
      }
      if (unverifiedCampaigns) return review('部分活动条件尚未核实，暂时没有可预填的活动。');
      const message = referencePolicy && data.officialTemplate?.status === 'no-match'
        ? '本批官方模板没有同时达到申报价底线及活动条件的规格。'
        : '活动核算完成，当前没有可确认符合条件的规格。';
      if (auto && (data.unmatchedProducts || data.officialTemplate?.uninspectedProductCount > 0 || !snapshot.coverage?.catalog))
        return review(message);
      return phase === 'scan' || auto ? { status: 'completed', message, data } : review(message);
    }
    if (phase === 'scan') return {
      status: 'completed', message: `已核算出 ${choices.length} 个可报名活动。`, data,
    };
    if (auto) {
      data.eligibleCampaignCount = choices.length;
      let next = 0;
      const results = new Map();
      const fillNext = async (current) => {
        // Successful forms stay open. A slot with no verifiable form can move to the next campaign.
        while (next < choices.length && !signal.aborted) {
          const index = next++;
          const selected = choices[index];
          try {
            await progress('预填活动报名表', { tabId: current.id, detail: selected.campaign.name });
            const result = await prefill({ platform, tabId: current.id, signal, ...selected, requireSafeView: true, verifySeller: true });
            const url = campaignFormUrl(result.url);
            const filledCount = result.filled?.length || 0;
            (result.issues || []).slice(0, 2).forEach(issue => {
              if (data.issues.length < 18) data.issues.push(`${shortText(selected.campaign.name, 80)}：${shortText(issue, 140)}`);
            });
            if (url && filledCount) {
              retained.push(current);
              results.set(index, { name: shortText(selected.campaign.name), url, filledCount,
                expectedCount: selected.items.length, complete: result.status === 'prefilled' && filledCount === selected.items.length });
              return;
            }
          } catch (error) {
            if (!signal.aborted && data.issues.length < 18)
              data.issues.push(`${shortText(selected.campaign.name, 80)}：${shortText(error.message, 140)}`);
          }
        }
      };
      const tabs = [tab];
      for (let index = 1; index < Math.min(maxOpenForms, choices.length); index++) {
        if (signal.aborted) break;
        try { tabs.push(await createFormTab(seller)); }
        catch { break; }
      }
      await Promise.all(tabs.map(fillNext));
      data.forms = [...results.entries()].sort(([a], [b]) => a - b).map(([, form]) => form);
      data.filledSkuCount = data.forms.reduce((count, form) => count + form.filledCount, 0);
      const completeForms = data.forms.filter(form => form.complete).length;
      data.pendingFormCount = choices.length - completeForms;
      if (retained.length) {
        await api.tabs.update(retained[0].id, { active: true }).catch(() => {});
        await api.windows.update(retained[0].windowId, { focused: true }).catch(() => {});
      }
      const incomplete = data.pendingFormCount || unverifiedCampaigns || !snapshot.coverage?.catalog || signal.aborted;
      const message = completeForms ? `已预填 ${completeForms} 个活动的 ${data.filledSkuCount} 个规格。`
        : '当前没有完成预填的活动表单。';
      return incomplete ? review(message) : { status: 'completed', message, data };
    }
    const selected = requestedRef ? choices.find(({ ref }) => ref === requestedRef)
      : choices.length === 1 ? choices[0] : undefined;
    if (!selected) return review(requestedRef
      ? '复核后该活动暂不可预填，请重新核算。' : '多项活动符合条件，请选择要预填的报名表。');
    signal.throwIfAborted();
    const result = await prefill({ platform, tabId: tab.id, signal, ...selected, ...(fullInventory && { requireSafeView: true }) });
    const formUrl = campaignFormUrl(result.url);
    const filledCount = result.filled?.length || 0;
    if (formUrl) {
      keep = true;
      data.form = { url: formUrl, filledCount };
      try {
        await api.tabs.update(tab.id, { active: true });
        await api.windows.update(tab.windowId, { focused: true });
      } catch { /* A valid form stays available even if the window cannot be focused. */ }
    }
    data.issues.push(...(result.issues || []).map((issue) => shortText(issue)).filter(Boolean).slice(0, 6));
    if (result.status !== 'prefilled' || !formUrl || filledCount !== selected.items.length)
      return review('活动表单还有项目待核对。');
    return { status: 'completed', message: `已预填并核对 ${filledCount} 个规格，活动尚未提交。`, data };
  } finally {
    await Promise.all(created.filter(value => !retained.includes(value) && !(value === tab && keep))
      .map(value => api.tabs.remove(value.id).catch(() => {})));
    await seller.release();
  }
}
