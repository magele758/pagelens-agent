import { isTemuCampaignGroup, temuCampaignMarket, temuCountryInMarket, temuProductMarkets } from "./markets.js";
import { maxVerifiedWholeSiteActivities, maxVerifiedWholeSiteCountries, maxVerifiedWholeSiteProducts } from "./excel-batch-plan.js";
import { decodeTemuEnrollmentWorkbookSource, maximumTemuEnrollmentSourceBytes, maximumTemuEnrollmentUploadBytes } from "./enrollment-workbook.js";
import { stageTemuWorkbookInput } from "./enrollment-workbook-stage.js";
import { observeTemuCampaignExcel } from "./excel-download.js";
import { recoverTemuTemplateExport } from "./excel-export-retry.js";
import { operateTemuCampaignExcel } from "./excel-template-page.js";
import { operateTemuExcelTopics } from "./excel-topic-page.js";
import { analyzeTemuEnrollmentBatch, analyzeTemuEnrollmentWorkbook,
  stageTemuEnrollmentBatch, stageTemuEnrollmentWorkbook } from "./enrollment-workbook-offscreen.js";
import { prepareTemuOfficialScene, previewTemuEnrollmentImport } from "./excel-scene.js";

const marketingUrl = "https://agentseller.temu.com/activity/marketing-activity";
const activityType = "官方大促";
const maxTemplateProductIds = 500;
const nativeThemes = {
  "清仓甩卖": "27-长期活动-清仓甩卖", "限时秒杀": "1-长期活动-限时秒杀",
  "官方大促": "5-长期活动-官方大促", "额外降价超级万人团": "32-专题活动-额外降价超级万人团",
};

function liveWorkbookRules(campaigns) {
  return Object.entries(nativeThemes).flatMap(([type, theme]) => {
    const matching = (campaigns || []).filter(campaign => campaign.name === type &&
      campaign.section !== "邀约活动" && String(campaign.dates || "").includes("长期有效"));
    const quantities = new Set(matching.map(campaign => campaign.rules?.minQuantity));
    const minimumActivityStock = quantities.size === 1 ? [...quantities][0] : undefined;
    return Number.isSafeInteger(minimumActivityStock) && minimumActivityStock > 0
      ? [{ activityType: type, activityTheme: theme, minimumActivityStock }] : [];
  });
}
const clean = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();

function liveWorkbookTopics(campaigns, day) {
  const byName = new Map();
  for (const campaign of campaigns || []) {
    const topicName = clean(campaign.name);
    const dates = clean(campaign.dates);
    const days = dates.match(/\d{4}-\d{2}-\d{2}/gu);
    const minimumActivityStock = campaign.rules?.minQuantity;
    const upcoming = days?.[0] > day;
    if (!topicName || topicName.length > 180 || Object.hasOwn(nativeThemes, topicName) || campaign.section === "邀约活动" ||
        days?.length !== 2 || days[1] < day || upcoming && campaign.registrationOpen !== true ||
        !Number.isSafeInteger(minimumActivityStock) || minimumActivityStock <= 0) continue;
    const normalizedDates = days.join(" ～ ");
    const candidates = byName.get(topicName) || new Map();
    const candidate = { topicName, dates: normalizedDates, minimumActivityStock, ...(upcoming && { registrationOpen: true }) };
    const previous = candidates.get(normalizedDates);
    if (previous === undefined) candidates.set(normalizedDates, candidate);
    else if (previous && previous.minimumActivityStock !== minimumActivityStock) candidates.set(normalizedDates, null);
    byName.set(topicName, candidates);
  }
  const rank = (a, b) => Number(!!a.registrationOpen) - Number(!!b.registrationOpen) || a.dates.localeCompare(b.dates);
  return [...byName.values()].flatMap(candidates => [...candidates.values()].filter(Boolean)).sort(rank);
}

function rulesForWorkbookTopics(topics) {
  const grouped = new Map();
  for (const { topicName, minimumActivityStock } of topics) {
    const previous = grouped.get(topicName);
    grouped.set(topicName, { activityType: "专题活动", topicName,
      minimumActivityStock: Math.max(previous?.minimumActivityStock ?? 0, minimumActivityStock),
      maximumNativeThemes: (previous?.maximumNativeThemes ?? 0) + 1 });
  }
  return [...grouped.values()];
}
const stepNames = {
  "choose-type": "选择活动类型", "open-sites": "展开活动站点", "open-products": "打开活动商品选择",
  "choose-sites": "选择并核实活动站点",
  "open-page-sizes": "展开每页数量", "select-all": "选择当前页商品", "next-page": "翻页读取商品",
  "confirm-products": "确认选中的商品", "generate-template": "生成 Temu 官方模板",
  "type-product-ids": "填写已核实的商品编号", "query-product-ids": "查询已核实的商品编号",
};
const wait = time => new Promise(resolve => setTimeout(resolve, time));
const normalizeSite = temuCampaignMarket;

function workbookProductsByMarket(inventory) {
  const distinctCountries = new Map();
  const byMarket = new Map();
  const products = [];
  for (const product of inventory || []) {
    if (!product || product.listed !== true || !product.skuId || typeof product.id !== "string" ||
        !/^[1-9]\d{0,23}$/u.test(product.id)) continue;
    if (!distinctCountries.has(product.country)) distinctCountries.set(product.country, {
      country: normalizeSite(product.country), markets: temuProductMarkets(product.country),
    });
    const location = distinctCountries.get(product.country);
    products.push({ id: product.id, ...location });
    for (const market of location.markets) {
      if (!byMarket.has(market)) byMarket.set(market, new Set());
      byMarket.get(market).add(product.id);
    }
  }
  return label => {
    const market = normalizeSite(label);
    if (!byMarket.has(market)) {
      const matches = !market ? products : isTemuCampaignGroup(market)
        ? products.filter(product => product.country === market || product.markets.some(country => temuCountryInMarket(country, market)))
        : [];
      byMarket.set(market, new Set(matches.map(product => product.id)));
    }
    return byMarket.get(market);
  };
}

function chooseWorkbookMarkets(state, requestedMarket, productsByMarket, book, requestedSites) {
  const options = state?.ok ? state.options : undefined;
  if (!Array.isArray(options)) return null;
  const available = [...new Set([...(state.selectedSites || []), state.selectedSite, ...options].filter(Boolean))];
  const quoteCountries = new Set((book?.quotes || []).filter(quote => quote.currency === "CNY" &&
    Number.isFinite(quote.floor) && quote.floor > 0).map(quote => normalizeSite(quote.country)));
  const countries = available.filter(label => quoteCountries.has(normalizeSite(label)) &&
    temuCountryInMarket(label, requestedMarket) && productsByMarket(label).size > 0);
  const direct = available.find(label => normalizeSite(label) === requestedMarket);
  const allowed = [...new Set([...countries, ...(direct ? [direct] : [])])];
  const labels = requestedSites ? requestedSites.map(site => allowed.find(label => normalizeSite(label) === normalizeSite(site)))
    : countries.length ? countries : direct ? [direct] : [];
  if (!labels.length || labels.some(label => !label)) return null;
  const products = new Set(labels.flatMap(label => [...productsByMarket(label)]));
  return products.size ? { labels, products } : null;
}

// Only a fresh terminal error from the native file flow qualifies. Missing or partial receipts never do.
function rejectedFileSize(result) {
  const text = result?.terminalFileError;
  return typeof text === "string" && result.submitted !== true && result.staged !== true &&
    !Number.isSafeInteger(result.accepted) && !Number.isSafeInteger(result.rejected) &&
    /(?:HTTP(?:状态码)?\s*[:：]?\s*413\b|413\s+(?:Payload|Request Entity|Content) Too Large|(?:文件|表格|Excel).{0,35}(?:文件过大|体积过大|大小超限|过大|(?:超过|超出|限制为|仅支持|最多支持).{0,16}\d+(?:\.\d+)?\s*(?:[KMG]i?B|兆))|(?:file|payload|content|request entity) (?:size.{0,10}(?:exceeds|exceeded)|too large))/iu.test(text);
}

function importReceipt(validation) {
  const counts = {
    ...(Number.isSafeInteger(validation?.accepted) && { importAccepted: validation.accepted }),
    ...(Number.isSafeInteger(validation?.rejected) && { importRejected: validation.rejected }),
  };
  return validation?.ok === true && validation.submitted === false
    ? { ...counts, importStatus: "validated" }
    : { ...counts, importStatus: validation?.status || "blocked",
      issue: validation?.reason || "报名表已准备，Temu 尚未回传导入预览。" };
}

export async function previewConsolidatedTemuWorkbook({ tabId, shopName, site, sites, file, signal, reportProgress }, {
  api = globalThis.chrome, prepareScene = prepareTemuOfficialScene, previewImport = previewTemuEnrollmentImport, now = Date.now,
} = {}) {
  const { encoded, priceRowCount, stockRowCount, themes } = file;
  if (!Number.isSafeInteger(stockRowCount) || stockRowCount < 1 || !Number.isSafeInteger(priceRowCount) ||
      priceRowCount < stockRowCount || !Array.isArray(themes) || !themes.length)
    return { status: "qualified", issue: "无法核对汇总 Excel 的活动和商品数量。" };
  const name = "报名商品信息.xlsx";
  const marketLabels = new Map(sites.map(label => [normalizeSite(label), label]));
  const activitySites = [...new Map(themes.filter(theme => theme.activityTheme.includes("-长期活动-")).flatMap(theme =>
    (theme.sites || []).map(country => [JSON.stringify([theme.activityType, normalizeSite(country)]),
      { type: theme.activityType, siteName: marketLabels.get(normalizeSite(country)) }]))).values()];
  if (activitySites.some(scene => !scene.siteName))
    return { status: "qualified", issue: "汇总 Excel 的长期活动包含未核实的站点。" };
  const longTerm = themes.filter(theme => theme.activityTheme.includes("-长期活动-"));
  if (longTerm.some(theme => !theme.sites?.length))
    return { status: "qualified", issue: "汇总 Excel 缺少长期活动的站点。" };
  const progress = (step, detail) => reportProgress?.({ step, detail, tabId });
  const run = async (func, input) => {
    signal?.throwIfAborted();
    const [result] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args: [input] });
    signal?.throwIfAborted();
    return result?.frameId === 0 ? result.result : null;
  };
  await api.tabs.update(tabId, { url: "about:blank" });
  await api.tabs.update(tabId, { url: marketingUrl });
  let expectedUrl;
  let ready;
  const deadline = Date.now() + 20_000;
  do {
    signal?.throwIfAborted();
    const tab = await api.tabs.get(tabId);
    if (!tab.pendingUrl && /^https:\/\/agentseller\.temu\.com\/activity\/marketing-activity\/?(?:\?[^#]*)?$/u.test(tab.url || "")) {
      expectedUrl = tab.url;
      const seller = { expectedUrl, expectedAccount: shopName };
      const inspected = await run(operateTemuCampaignExcel, { ...seller, action: "inspect" }).catch(() => null);
      if (inspected?.ok && inspected.stage === "template") {
        ready = inspected.selectedTypes?.length === 0 && !inspected.selectedSites?.length && !inspected.site &&
          (inspected.templateProductCount === 0 || inspected.templateProductCount === null);
        break;
      }
      await run(operateTemuCampaignExcel, { ...seller, action: "open" }).catch(() => null);
    }
    await wait(200);
  } while (Date.now() < deadline);
  if (!ready) return { status: "qualified", issue: "未能核对当前店铺空白的 Temu 报名抽屉。" };
  await progress("上传汇总报名 Excel", `${priceRowCount} 条报价`);
  const uploaded = await run(stageTemuWorkbookInput, { expectedUrl, expectedAccount: shopName, name, encoded,
    maximumBytes: maximumTemuEnrollmentUploadBytes });
  if (!uploaded?.ok || uploaded.staged !== true || uploaded.submitted !== false)
    return { status: "qualified", issue: uploaded?.reason || "Temu 未回显已上传的汇总 Excel。" };
  const attached = { status: "attached", url: expectedUrl, tabId, filledCount: priceRowCount, submitted: false };
  const sceneCount = activitySites.length;
  if (sceneCount) {
    await progress("选择汇总文件的活动场次", `${sceneCount} 个长期活动场次`);
    const activeOn = new Date(now() + 8 * 3_600_000).toISOString().slice(0, 10);
    const scene = await prepareScene({ api, tabId, platform: "temu", shopName, siteName: site,
      activitySites, activeOn, signal });
    if (!scene?.ok || scene.selectedCount !== sceneCount)
      return { ...attached, issue: scene?.reason || "未能核对汇总工作簿对应的场次。" };
  }
  await api.tabs.update(tabId, { active: true });
  await progress("等待 Temu 校验汇总报名 Excel", `${stockRowCount} 个报名项 · ${priceRowCount} 条报价`);
  const validation = await previewImport({ api, tabId, expectedUrl, expectedAccount: shopName,
    fileName: name, sessionCount: sceneCount, expectedRows: stockRowCount, signal });
  return { ...attached, status: "staged", sessionCount: sceneCount,
    importItemCount: stockRowCount, ...importReceipt(validation) };
}

export async function prepareHostedTemuExcel({ tabId, shopName, site, inventory, policy, signal, campaigns, reportProgress,
  productIds, requestedSites, workbookActivities, discoverOnly = false, wholeSite = false, independentSite = false,
  indexNativeProducts = false, batchProductIds, collectionId, freshSiteTab = false },
  { api = globalThis.chrome, analyze = analyzeTemuEnrollmentWorkbook, stage = stageTemuEnrollmentWorkbook,
    analyzeBatch = analyzeTemuEnrollmentBatch, stageBatch = stageTemuEnrollmentBatch,
    prepareScene = prepareTemuOfficialScene, previewImport = previewTemuEnrollmentImport, now = Date.now } = {}) {
  const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(independentSite ? 1_200_000 : wholeSite ? 360_000 : 180_000)]);
  const activeOn = new Date(now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const progress = (step, detail) => reportProgress?.({ step, detail, tabId });
  let market = temuCampaignMarket(site);
  let siteLabel = isTemuCampaignGroup(market) ? market : market + "站";
  let siteLabels = [siteLabel];
  const exactSpu = policy?.kind === "workbookReference" && policy.exactSpuQuotes === true;
  const data = { activityType, site: siteLabel, status: "reading", ...(independentSite && { tabId, submitted: false, sites: requestedSites }),
    ...(exactSpu && { submitted: false, templateProductIds: [], eligibleProductIds: [] }) };
  if (exactSpu && (independentSite || wholeSite || discoverOnly || collectionId || isTemuCampaignGroup(market) || !productIds?.length))
    return { ...data, status: "unavailable", issue: "本批活动要求已核实的单一国家站点和商品范围。" };
  if (independentSite && (productIds !== undefined || collectionId || wholeSite || discoverOnly ||
      !Array.isArray(requestedSites) || requestedSites.length !== 1 || isTemuCampaignGroup(requestedSites[0]) ||
      !temuCountryInMarket(requestedSites[0], market) || policy?.kind !== "workbookReference" || !workbookActivities))
    return { ...data, status: "unavailable", issue: "独立报名模板需要一个已核实的国家站点、活动范围和核价表。" };
  if ((indexNativeProducts || batchProductIds !== undefined) && (!independentSite || indexNativeProducts && batchProductIds !== undefined ||
      batchProductIds !== undefined && (!Array.isArray(batchProductIds) || !batchProductIds.length || batchProductIds.length > 500 ||
        new Set(batchProductIds).size !== batchProductIds.length || batchProductIds.some(id => typeof id !== "string" || !/^[1-9]\d{0,23}$/u.test(id)))))
    return { ...data, status: "unavailable", issue: "单站分批的商品范围有误。" };
  const workbookReference = policy?.kind === "workbookReference";
  const plannedBatch = productIds !== undefined || workbookActivities !== undefined;
  const category = clean(policy?.requiredCategory);
  const productLimit = wholeSite ? maxVerifiedWholeSiteProducts : maxTemplateProductIds;
  if (productIds !== undefined && (!Array.isArray(productIds) || productIds.length > productLimit ||
      new Set(productIds).size !== productIds.length || productIds.some(id => typeof id !== "string" || !/^[1-9]\d{0,23}$/u.test(id))))
    return { ...data, status: "unavailable", issue: "本批商品编号无法核实。" };
  if (requestedSites !== undefined && (!Array.isArray(requestedSites) || !requestedSites.length ||
      requestedSites.some(label => typeof label !== "string" || !label) ||
      new Set(requestedSites.map(normalizeSite)).size !== requestedSites.length ||
      requestedSites.length > 1 && requestedSites.some(isTemuCampaignGroup) ||
      !isTemuCampaignGroup(market) && (requestedSites.length !== 1 || normalizeSite(requestedSites[0]) !== market)))
    return { ...data, status: "unavailable", issue: "本批站点无法核实。" };
  if (workbookActivities && (!Array.isArray(workbookActivities.activityTypes) || !Array.isArray(workbookActivities.topics)))
    return { ...data, status: "unavailable", issue: "本批活动范围无法核实。" };
  const productsByMarket = workbookReference || plannedBatch || discoverOnly ? workbookProductsByMarket(inventory) : null;
  let approvedProducts = new Set();
  if (workbookReference) {
    approvedProducts = productsByMarket(market);
    data.uninspectedProductCount = Math.max(0, approvedProducts.size - maxTemplateProductIds);
  } else if (category) {
    const excluded = new Set();
    for (const product of inventory || []) {
      if (product.listed !== true || normalizeSite(product.country) !== normalizeSite(site)) continue;
      if (clean(product.category) !== category || !product.sourceSku?.startsWith(policy.skuPrefix)) excluded.add(product.id);
      else approvedProducts.add(product.id);
    }
    for (const id of excluded) approvedProducts.delete(id);
  } else if (plannedBatch || discoverOnly) {
    approvedProducts = productsByMarket(market);
  }
  let expectedUrl;
  let uploadStarted = false;
  let exportRequested = false;
  async function inject(func, args, world = "ISOLATED") {
    bounded.throwIfAborted();
    const [result] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world,
      func, args: [{ expectedUrl, expectedAccount: shopName, ...args }] });
    bounded.throwIfAborted();
    if (result?.frameId !== 0 || !result.result) throw Error("Temu 未返回 Excel 模板页面。");
    return result.result;
  }
  function page(action, args) { return inject(operateTemuCampaignExcel, { action, site: siteLabel, sites: siteLabels, ...args }); }
  function confirmsSites(state) {
    const selected = (state.selectedSites || (state.site ? [state.site] : [])).map(normalizeSite);
    return selected.length === siteLabels.length && siteLabels.every(label => selected.includes(normalizeSite(label)));
  }
  async function doStep(action, args) {
    const result = await page(action, args);
    if (!result.ok && result.diagnostic) data.diagnostic = result.diagnostic;
    if (!result.ok) throw Error(`${stepNames[action] || action}：${result.reason || "未核实 Excel 模板步骤。"}`);
    return result;
  }
  async function until(examine, accepts, message, timeout = 6500, interval = 140, timeoutCode) {
    const deadline = Date.now() + timeout;
    let last;
    do {
      bounded.throwIfAborted();
      const result = await examine();
      last = result;
      if (accepts(result)) return result;
      await wait(interval);
    } while (Date.now() < deadline);
    if (last?.diagnostic) data.diagnostic = last.diagnostic;
    const error = Error(last?.reason ? `${message}：${last.reason}` : message);
    if (timeoutCode) error.code = timeoutCode;
    throw error;
  }
  // Chrome can unload frame 0 after tabs.get sees the seller URL. Restrict retries
  // of an indeterminate injection to read-only probes on the verified route.
  async function startupProbe(action) {
    try {
      const state = await page(action);
      return state;
    } catch (error) {
      bounded.throwIfAborted();
      if (!/frame (?:with id ['"]?0['"]? )?(?:was |is |has been )?(?:removed|detached|not found)|no frame with id|document (?:was |is )?unloaded|cannot access.*about:blank|Temu 未返回 Excel 模板页面/iu.test(error.message))
        throw error;
      return { ok: false, reason: "Temu 标签页正在载入。" };
    }
  }
  async function discoverSites() {
    await doStep("open-sites");
    const read = await until(async () => {
      const state = await page("read-sites");
      const choice = workbookReference && isTemuCampaignGroup(market)
        ? chooseWorkbookMarkets(state, market, productsByMarket, policy.book, requestedSites)
        : state.ok && [...(state.options || []), ...(state.selectedSites || []), state.selectedSite]
          .some(label => normalizeSite(label) === market) ? { labels: [siteLabel], products: approvedProducts } : null;
      return { ...state, choice };
    }, result => Boolean(result.choice), "未核实本区域可报名的原生站点、在售商品与核价表。");
    return read.choice;
  }
  async function offerTemplate(spuIds, types = [activityType], topics = [], scanUnfiltered = false,
    productLimit = maxTemplateProductIds) {
    const coldStart = independentSite || discoverOnly;
    const startupTimeout = coldStart ? 90_000 : 6_500;
    const isMarketingUrl = value => {
      try {
        const url = new URL(value);
        return url.origin === "https://agentseller.temu.com" && /^\/activity\/marketing-activity\/?$/u.test(url.pathname);
      } catch { return false; }
    };
    const changedFreshRoute = tab => {
      // Chrome may still report the previous document as committed while the
      // requested seller URL is pending. Nothing is injected into that document.
      if (tab.pendingUrl && tab.pendingUrl !== "about:blank") return !isMarketingUrl(tab.pendingUrl);
      return Boolean(tab.url && tab.url !== "about:blank" && !isMarketingUrl(tab.url));
    };
    let sellerPage;
    try {
      await progress("打开 Temu 批量报名", siteLabel);
      if (freshSiteTab && independentSite) {
        const first = await api.tabs.get(tabId);
        if (changedFreshRoute(first))
          throw Error("新标签已导航至其它页面。");
        // Normal createTab already requested the seller URL. Older callers create a
        // blank tab; navigate it directly without waiting for about:blank to commit.
        if (first.pendingUrl === "about:blank" || first.url === "about:blank" && !first.pendingUrl)
          await api.tabs.update(tabId, { url: marketingUrl });
      } else {
        // Only the runner's own previous selection needs clearing between scopes.
        await api.tabs.update(tabId, { url: "about:blank" });
        await until(() => api.tabs.get(tabId), tab => tab.url === "about:blank" && !tab.pendingUrl,
          "未能重置 Excel 模板的临时页面。", coldStart ? 30_000 : 6_500, coldStart ? 300 : 140);
        await api.tabs.update(tabId, { url: marketingUrl });
      }
      sellerPage = await until(() => api.tabs.get(tabId), tab => {
        if (freshSiteTab && independentSite && changedFreshRoute(tab)) throw Error("新标签已导航至其它页面。");
        return !tab.pendingUrl && isMarketingUrl(tab.url);
      }, "未能打开 Temu 营销活动。", startupTimeout, coldStart ? 400 : 140);
    } catch (error) {
      bounded.throwIfAborted();
      if (independentSite && !exportRequested && !uploadStarted)
        throw Object.assign(new Error(error.message, { cause: error }), { code: "TEMU_SITE_TAB_INITIALIZATION" });
      throw error;
    }
    expectedUrl = sellerPage.url;
    if (coldStart) {
      await progress("等待 Temu 店铺和报名入口", siteLabel);
      let requestedOpen = false;
      await until(async () => {
        const entry = await startupProbe("inspect-entry");
        if (freshSiteTab && entry.drawerOpen && !requestedOpen)
          throw Object.assign(Error("新标签已有打开的报名抽屉，已保留当前页面。"), {code:"TEMU_SITE_TAB_INITIALIZATION"});
        if (!entry.ready || entry.drawerOpen) return entry;
        // A verified unsuccessful result means the DOM changed before the click.
        // An ambiguous scripting exception propagates without replaying the click.
        requestedOpen = true;
        const opened = await page("open");
        return opened.ok ? { ready: true } : opened;
      }, state => state.ready === true, "未能载入当前店铺的批量报名入口。", startupTimeout, 500);
    } else await until(() => page("open"), result => result.ok, "未能打开批量 Excel 报名。");
    await until(() => coldStart ? startupProbe("inspect") : page("inspect"), result => result.ok && result.stage === "template",
      "批量活动模板未就绪。", coldStart ? 45_000 : 6_500, coldStart ? 400 : 140);
    if (discoverOnly || types.includes("专题活动") && !plannedBatch) {
      const readDirectory = () => inject(operateTemuExcelTopics, { action: "catalog" });
      let direct = await readDirectory();
      // The bulk drawer can finish rendering before its underlying marketing table.
      // Wait for the seller's dated rules if an upcoming schedule has no opening evidence.
      if (discoverOnly && direct.ok && !direct.campaigns?.length && !topics.some(topic => topic.registrationOpen) &&
          (campaigns || []).some(row => clean(row.dates).slice(0, 10) > activeOn &&
            /^\d{4}-/u.test(clean(row.dates)) && row.registrationOpen !== true && row.section !== "邀约活动")) {
        try {
          direct = await until(readDirectory, row => row.ok && row.campaigns?.length > 0,
            "正在读取当前店铺的专题报名窗口", 5_000, 250);
        } catch { bounded.throwIfAborted(); }
      }
      if (direct.ok && Array.isArray(direct.campaigns))
        topics = liveWorkbookTopics([...(campaigns || []), ...direct.campaigns], activeOn)
          .slice(0, discoverOnly ? Infinity : 100 - types.length);
    }
    if (discoverOnly) types = [...types.filter(type => type !== "专题活动"), ...(topics.length ? ["专题活动"] : [])];
    if (discoverOnly && !types.length)
      return { ...data, status: "unavailable", issue: "当前站点未核实可用于 Excel 的活动主题和库存条件。" };
    for (const type of types)
      await until(() => page("choose-type", { type }), result => result.ok, "选择活动类型", 12_000);
    const typesSelected = result => result.selectedTypes?.length === types.length && types.every(type => result.selectedTypes.includes(type));
    await until(() => page("inspect"), result => result.ok && typesSelected(result), "未能回读活动类型已选中。");
    if (discoverOnly) {
      const choice = await discoverSites();
      const selectedSites = await page("inspect");
      if (selectedSites.siteMenuOpen) await doStep("dismiss-sites");
      const verifiedTopics = [];
      const unavailableTopics = [];
      let pickerRows = 0, pickerTotal = null, pickerSelectable = null, pickerSource;
      if (topics.length) {
        const topic = (action, wanted) => inject(operateTemuExcelTopics, { action, topics: wanted, activeOn });
        try {
          await until(() => topic("open", topics.slice(0, 200)), result => result.ok, "未能打开专题活动选择器。", 4_000);
          for (let start = 0; start < topics.length; start += 200) {
            const wanted = topics.slice(start, start + 200);
            const readable = await until(() => topic("available", wanted), result => result.ok &&
              Array.isArray(result.availableIndices) && result.rowCount > 0, "未能读取专题活动选项。");
            const available = new Set(readable.availableIndices);
            verifiedTopics.push(...[...available].flatMap(index => wanted[index] || []));
            pickerRows = readable.rowCount;
            pickerTotal = readable.nativeTotal ?? null;
            pickerSource = readable.coverageSource;
            if (readable.coverage === "complete" && Number.isSafeInteger(readable.selectableCount))
              pickerSelectable = readable.selectableCount;
            for (const { index, reason } of readable.unavailable || []) {
              if (wanted[index] && !available.has(index) && (reason === "disabled" ||
                readable.coverage === "complete" && ["not-in-picker", "different-period"].includes(reason)))
                unavailableTopics.push({ name: wanted[index].topicName, dates: wanted[index].dates, reason });
            }
          }
        } catch (error) {
          bounded.throwIfAborted();
          data.topicIssue = error.message;
        }
      }
      const unmatchedNative = Math.max(0, (pickerSelectable ?? 0) - verifiedTopics.length);
      return { status: "discovered", site: siteLabel, sites: choice.labels, productIds: [...choice.products],
        workbookActivities: { activityTypes: types.filter(type => type !== "专题活动"), topics: verifiedTopics },
        missingTopicCount: Math.max(unmatchedNative, topics.length - verifiedTopics.length - unavailableTopics.length),
        ...(topics.length && { topicCoverage: { requested: topics.length, matched: verifiedTopics.length,
          pickerRows, pickerTotal, ...(pickerSource && { pickerSource }), ...(pickerSelectable !== null && { pickerSelectable, unmatchedNative }), unavailable: unavailableTopics }, unavailableTopicCount: unavailableTopics.length }),
        ...(data.topicIssue && { topicIssue: data.topicIssue }) };
    }
    if (topics.length) {
      await progress("核对专题活动和时间", `匹配 ${topics.length} 个活动`);
      const requestedTopicCount = topics.length;
      const topic = (action, wanted = topics) => inject(operateTemuExcelTopics, { action, topics: wanted, activeOn });
      try {
        await until(() => topic("open"), result => result.ok, "未能打开专题活动选择器。", 4_000);
        const readable = await until(() => topic("available"), result => result.ok && Array.isArray(result.availableIndices) &&
          result.rowCount > 0, "未能读取专题活动选项。");
        topics = [...new Set(readable.availableIndices)].flatMap(index => topics[index] || []);
        data.topicSelector = { requested: requestedTopicCount, visible: readable.rowCount, matched: topics.length };
        if (independentSite && requestedTopicCount !== topics.length)
          throw Error("单站可选专题已变化，未能核实本次全部活动。");
        if (plannedBatch && requestedTopicCount > topics.length) {
          data.skippedTopicCount = requestedTopicCount - topics.length;
          data.processedTopics = topics;
        }
        if (!topics.length) throw Error("模板没有核实到本轮可选的专题活动。");
        let observed = -1;
        const selectTopic = async () => {
          const result = await topic("select");
          if (Number.isSafeInteger(result.selectedCount) && result.selectedCount !== observed) {
            observed = result.selectedCount;
            if (observed === topics.length || observed % 10 === 0)
              await progress("核对专题活动和时间", `已核实 ${observed}/${topics.length} 项`);
          }
          return result;
        };
        // Every checked topic is read back before the next click. In hidden seller tabs
        // the browser can defer a React update for a second; budget per topic.
        await until(selectTopic, result => result.ok && result.confirmed && result.selectedCount === topics.length,
          "未能核对本轮专题活动。", independentSite ? Math.min(360_000, 25_000 + topics.length * 3_000) : 25_000);
        await until(() => topic("readback"), result => result.ok && result.selectedCount === topics.length,
          "未能回读已选专题活动。", independentSite ? 15_000 : 4_000);
      } catch (error) {
        bounded.throwIfAborted();
        throw new Error(error.message, { cause: "topic-selection" });
      }
    }
    await progress(workbookReference ? "核对店铺在售商品与活动名单" : "选择符合类目和货号的商品",
      `${siteLabel} · ${types.length} 类活动`);
    if (workbookReference && isTemuCampaignGroup(market)) {
      const choice = await discoverSites();
      siteLabels = choice.labels;
      if (siteLabels.length === 1 && normalizeSite(siteLabels[0]) !== market) {
        data.requestedSite = siteLabel;
        siteLabel = siteLabels[0];
        market = normalizeSite(siteLabel);
        data.site = siteLabel;
      }
      approvedProducts = choice.products;
      data.sites = siteLabels;
      data.uninspectedProductCount = Math.max(0, approvedProducts.size - maxTemplateProductIds);
      await progress("核对区域内实际可选的国家站点", siteLabels.join("、"));
    }
    const chosenScope = await doStep("choose-sites", { expectedTypes: types });
    if (!typesSelected(chosenScope) || !confirmsSites(chosenScope))
      throw Error("未能回读活动类型和经营站点。");
    if (chosenScope.siteMenuOpen) await page("close-sites");
    if (wholeSite && (siteLabels.length > maxVerifiedWholeSiteCountries || siteLabels.some(isTemuCampaignGroup) || !productIds?.length ||
        productIds.length !== approvedProducts.size || productIds.some(id => !approvedProducts.has(id)) ||
        types.filter(type => type !== "专题活动").length + topics.length > maxVerifiedWholeSiteActivities))
      throw new Error("整站商品、经营站点或活动范围已变化。", { cause: "template-export" });
    await doStep("open-products");
    const openedAt = Date.now();
    let retriedOpening = false;
    let picker = await until(async () => {
      const state = await page("inspect");
      // Temu may consume the first click to dismiss the station dropdown.
      if (!retriedOpening && state.ok && state.stage === "template" && Date.now() - openedAt >= 1200) {
        retriedOpening = true;
        if (state.siteMenuOpen) await page("close-sites");
        await doStep("open-products");
      }
      return state;
    }, result => result.ok && result.stage === "products" && Number.isSafeInteger(result.total) && result.selectedCount === 0 &&
      (result.total > 0 && Number.isSafeInteger(result.page) ||
        result.total === 0 && result.explicitEmpty === true && Date.now() - openedAt >= 2_500),
      "未能读取可报名商品选择器。", 12_000);
    if (!picker.total) return { empty: true, topics };
    // A native export expands by country and campaign. Bound that expansion
    // before clicking Generate on a multi-site request.
    const scopeSize = siteLabels.length * (types.length + topics.length);
    const sourceLimit = workbookReference && siteLabels.length > 1
      ? Math.min(productLimit, Math.max(20, Math.floor(3600 / scopeSize))) : productLimit;
    const searchIds = batchProductIds || (wholeSite || independentSite ? null : spuIds || (productIds ? productIds.filter(id => approvedProducts.has(id))
      : workbookReference ? [...approvedProducts].slice(0, sourceLimit)
      : !scanUnfiltered && category && approvedProducts.size <= maxTemplateProductIds ? [...approvedProducts] : null));
    if (productIds) {
      data.unverifiedProductCount = searchIds ? productIds.length - searchIds.length : 0;
      data.uninspectedProductCount = 0;
      if (searchIds && !searchIds.length) return { empty: true, topics };
    }
    if (workbookReference && searchIds && !productIds)
      data.uninspectedProductCount = Math.max(0, approvedProducts.size - searchIds.length);
    const queryScope = searchIds && new Set(searchIds);
    if (searchIds) {
      try {
        await doStep("type-product-ids", { spuIds: searchIds });
        await doStep("query-product-ids", { spuIds: searchIds });
        picker = await until(() => page("inspect"), result => result.ok && result.stage === "products" &&
          ((!spuIds && !batchProductIds && result.total === 0 && result.explicitEmpty) || (result.total > 0 &&
            (batchProductIds ? result.total === queryScope.size : spuIds ? result.total === spuIds.length : result.total <= queryScope.size) && result.page === 1 && result.products?.length &&
            result.products.every(row => queryScope.has(row.id)))), "未能核对当前站点和待报名的商品。");
      } catch (error) {
        bounded.throwIfAborted();
        if (spuIds || workbookReference || plannedBatch) throw error;
        return offerTemplate(undefined, types, topics, true);
      }
      if (!picker.total && !spuIds && !workbookReference && !plannedBatch) return offerTemplate(undefined, types, topics, true);
    }
    const total = picker.total;
    if (!total) return { empty: true, topics };
    if ((!independentSite && total > (wholeSite ? maxVerifiedWholeSiteProducts : 1_000)) || picker.selectedCount !== 0)
      throw new Error("模板范围过大或已有选中商品，未改变现有选择。",
        wholeSite && picker.selectedCount === 0 ? { cause: "template-export" } : undefined);
    const scope = { expectedTotal: total };
    const bestSize = total > 50 ? 100 : total > 20 ? 50 : 20;
    const seenProducts = new Set();
    const selectedProducts = new Set();
    const selectedProductMarkets = new Map();
    const requestedMarkets = new Set(siteLabels.map(normalizeSite));
    const renderedMarkets = product => product.sites || [product.site];
    const isInRequestedMarket = product => renderedMarkets(product).some(label => requestedMarkets.has(normalizeSite(label)));
    let totalSelected = 0;
    const newProducts = state => (state.products || []).filter(product => product.inGrid !== false && !seenProducts.has(product.id));
    if (picker.pageSize !== bestSize) {
      await doStep("open-page-sizes", { ...scope, expectedPage: picker.page });
      await until(() => page("choose-page-size", { ...scope, expectedPage: picker.page, size: bestSize }), result => result.ok,
        "未能选择 Temu 商品列表的每页数量。");
      picker = await until(() => page("inspect"), result => result.ok && result.pageSize === bestSize && result.page === 1 &&
        result.total === total, "未能回读每页商品数量。");
    }
    for (let current = 1; current <= Math.ceil(total / bestSize); current++) {
      const stepScope = { ...scope, expectedPage: current };
      const expectedSelected = Math.min(current * bestSize, total);
      // The pager changes before Temu has replaced the cards. Selecting sooner
      // toggles just the old page (for example 20 rows under the new 100 label).
      const expectedRows = expectedSelected - seenProducts.size;
      const pageReady = state => {
        const rows = newProducts(state);
        return state.ok && state.stage === "products" && state.page === current && state.pageSize === bestSize && confirmsSites(state) &&
          state.total === total && state.selectedCount === totalSelected && rows.length === expectedRows &&
          new Set(rows.map(product => product.id)).size === rows.length &&
          (!queryScope || rows.every(product => queryScope.has(product.id)));
      };
      if (!pageReady(picker)) picker = await until(() => page("inspect"), pageReady,
        "Temu 商品页未加载本页全部商品。", 10_000);
      const rows = newProducts(picker);
      const eligibleRows = indexNativeProducts ? [] : independentSite ? rows : rows.filter(product => isInRequestedMarket(product) &&
        (!(category || workbookReference || plannedBatch) || approvedProducts.has(product.id)));
      const allowed = eligibleRows.map(product => product.id);
      const wanted = totalSelected + allowed.length;
      if (independentSite && !indexNativeProducts) {
        await doStep("select-native-country-page", { ...stepScope, spuIds: allowed, expectedSelectedBefore: totalSelected });
      } else if (!indexNativeProducts && (workbookReference || plannedBatch || category && !searchIds || allowed.length !== rows.length)) {
        await until(() => page("select-scoped", { ...stepScope, spuIds: allowed, expectedSelectedBefore: totalSelected }),
          result => result.ok && !result.pending && result.selectedCount === wanted, "未能核对已选的同类目商品。", 25_000);
      } else if (!indexNativeProducts) await doStep("select-all", stepScope);
      await until(() => page("inspect"), result => result.ok && result.stage === "products" && result.page === current &&
        result.total === total && confirmsSites(result) && result.selectedCount === wanted,
      "未能核实本页的可报名商品已加入模板选择。");
      totalSelected = wanted;
      for (const product of eligibleRows) {
        selectedProducts.add(product.id);
        selectedProductMarkets.set(product.id, renderedMarkets(product));
      }
      await reportProgress?.({ step: indexNativeProducts ? "读取本站可报商品编号" : "核对模板商品分页",
        detail: indexNativeProducts ? `已读 ${expectedSelected} 件商品` : `已选 ${totalSelected} 件商品`, tabId,
        current, total: Math.ceil(total / bestSize) });
      for (const { id } of rows) seenProducts.add(id);
      if (expectedSelected === total) break;
      await doStep("next-page", { ...stepScope, expectedSelectedCount: totalSelected });
      picker = await until(() => page("inspect"), result => result.ok && result.page === current + 1 &&
        result.selectedCount === totalSelected && result.total === total, "活动商品分页未保留已选商品。");
    }
    if (indexNativeProducts) {
      if (seenProducts.size !== total || totalSelected) throw Error("本站原生可报商品未读全。");
      return { indexed: true, productIds: [...seenProducts] };
    }
    if (batchProductIds && (selectedProducts.size !== queryScope.size || batchProductIds.some(id => !selectedProducts.has(id))))
      throw Error("Temu 回显的商品编号与本批范围不一致，未请求生成模板。");
    if (exactSpu && (seenProducts.size !== total || selectedProducts.size !== total || !queryScope ||
        [...selectedProducts].some(id => !queryScope.has(id))))
      throw Error("Temu 未完整回显本批可报商品，未请求生成模板。");
    if (!totalSelected) return { empty: true, topics };
    await doStep("confirm-products", { ...scope, expectedPage: Math.ceil(total / bestSize), expectedSelectedCount: totalSelected });
    await until(() => page("inspect"), result => result.ok && result.stage === "template" && result.templateProductCount === totalSelected,
      "未能核实模板的商品总数。");
    if (independentSite) {
      data.templateProductIds = [...selectedProducts];
      data.templateProductCount = totalSelected;
    }
    const nonce = crypto.randomUUID();
    const listen = action => inject(observeTemuCampaignExcel, { action, nonce,
      ...(independentSite && { maximumSourceBytes: maximumTemuEnrollmentSourceBytes }),
      timeoutMs: independentSite ? 625_000 : wholeSite || collectionId ? 65_000 : 25_000 }, "MAIN");
    if (!(await listen("listen")).ok) throw Error("当前页面无法读取 Temu 生成的 Excel 模板。");
    try {
      await progress("生成并读取 Temu 官方 Excel", `已核实 ${totalSelected} 件商品`);
      exportRequested = true;
      const exportArgs = { expectedTotal: totalSelected, ...(independentSite && {
        expectedTypes: types, exportScope: { nonce, productIds: [...selectedProducts], topics },
      }) };
      await doStep("generate-template", exportArgs);
      const read = () => listen("read");
      const waitForFile = timeoutMs => until(async () => {
        const result = await read();
        if (!result.ok) throw Error("当前 Temu 页面已无法核对原生模板导出状态。");
        return result;
      }, result => ["captured", "source-too-large", "export-rejected"].includes(result.state),
      "Temu 未回传生成的工作簿，页面已保留。", timeoutMs, independentSite ? 1_000 : 140, "TEMU_WORKBOOK_DOWNLOAD_TIMEOUT");
      let file;
      try {
        try { file = await waitForFile(independentSite ? 300_000 : wholeSite || collectionId ? 60_000 : 20_000); }
        catch (error) {
          if (!independentSite || error.code !== "TEMU_WORKBOOK_DOWNLOAD_TIMEOUT") throw error;
          file = await recoverTemuTemplateExport({ read, regenerate: () => doStep("regenerate-template", exportArgs),
            waitForFile, uploadStarted: () => uploadStarted, signal: bounded, tabId,
            reportProgress: () => progress("重新生成 Temu 官方模板", siteLabel) });
        }
        if (file.state === "source-too-large") throw Object.assign(Error("Temu 源模板超过本地读取上限，需要缩小本次读取范围。"),
          { code: "TEMU_WORKBOOK_SOURCE_LIMIT" });
        if (file.state === "export-rejected") {
          const reason = file.reason || "Temu 返回了生成模板失败。";
          data.exportFailure = { stage: "template-export", ...(file.platformCode && { platformCode: file.platformCode }), reason };
          await progress("Temu 未能生成官方 Excel", reason);
          throw Object.assign(Error(reason), { code: "TEMU_WORKBOOK_NATIVE_REJECTED" });
        }
      } catch (error) {
        bounded.throwIfAborted();
        if (["TEMU_WORKBOOK_SOURCE_LIMIT", "TEMU_WORKBOOK_NATIVE_REJECTED"].includes(error.code)) throw error;
        throw new Error(error.message, { cause: "template-export" });
      }
      return { name: file.name, total: totalSelected, topics, selectedProducts, selectedProductMarkets,
        bytes: decodeTemuEnrollmentWorkbookSource(file.bytes, independentSite) };
    } finally {
      await listen("close").catch(() => {});
      if (independentSite) await page("release-template-export", { exportScope: { nonce } }).catch(() => {});
    }
  }

  try {
    if ((category || workbookReference) && !approvedProducts.size)
      return { ...data, status: "no-candidates", candidateCount: 0, qualifyingSkuCount: 0 };
    const standardRules = liveWorkbookRules(campaigns).filter(rule => !workbookActivities ||
      workbookActivities.activityTypes?.includes(rule.activityType));
    const candidates = workbookActivities ? workbookActivities.topics : liveWorkbookTopics(campaigns, activeOn);
    if (independentSite && (candidates.length > 200 || standardRules.length + rulesForWorkbookTopics(candidates).length > 100))
      return { ...data, status: "unavailable", issue: "本次单站活动数量超出工作簿可核实范围，未开始导出。" };
    let topics = discoverOnly || independentSite ? [...candidates] : candidates.slice(0, 100 - standardRules.length);
    const rulesFor = () => [...standardRules, ...rulesForWorkbookTopics(topics)];
    let activityRules = rulesFor();
    if (discoverOnly) return await offerTemplate(undefined, [...new Set(activityRules.map(rule => rule.activityType))], topics);
    if ((workbookReference || plannedBatch) && !activityRules.length)
      return { ...data, status: "unavailable", issue: "当前站点未核实可用于 Excel 的活动主题和库存条件。" };
    if (workbookReference || plannedBatch || activityRules.length > 1 || topics.length) {
      let capturedActivityTypes = [...new Set(activityRules.map(rule => rule.activityType))];
      let full;
      try { full = await offerTemplate(undefined, capturedActivityTypes, topics); }
      catch (error) {
        if (plannedBatch) throw error;
        const limited = error.cause === "template-export" && workbookReference && siteLabels.length > 1;
        if ((!limited && error.cause !== "topic-selection") || !standardRules.length) throw error;
        if (limited) {
          data.exportIssue = error.message;
          await progress("缩小范围重新生成多站点 Excel", `${siteLabels.length} 个经营站点`);
        } else data.topicIssue = error.message;
        topics = [];
        activityRules = limited ? [standardRules.find(rule => rule.activityType === activityType) || standardRules[0]] : rulesFor();
        capturedActivityTypes = activityRules.map(rule => rule.activityType);
        full = await offerTemplate(undefined, capturedActivityTypes, [], false, limited ? 60 : maxTemplateProductIds);
      }
      if (indexNativeProducts) return { ...data, status: full.indexed || full.empty ? "indexed" : "unavailable",
        templateProductIds: full.productIds || [], templateProductCount: full.productIds?.length || 0 };
      if (!full.empty && full.topics?.length) { topics = full.topics; activityRules = rulesFor(); }
      const requestedTopics = data.topicSelector?.requested ?? candidates.length;
      if (requestedTopics > topics.length) data.skippedTopicCount = requestedTopics - topics.length;
      if (plannedBatch) {
        data.processedTopics = full.topics || topics;
        data.templateProductIds = [...(full.selectedProducts || [])];
      }
      if (full.empty) return { ...data, status: "no-candidates", candidateCount: 0, qualifyingSkuCount: 0 };
      data.templateProductCount = full.total;
      if (exactSpu) data.templateProductIds = productIds.filter(id => full.selectedProducts.has(id));
      if (independentSite) data.uninspectedProductCount = 0;
      await progress("按报名规则核算并整理 Excel", `${full.total} 件商品 · ${activityRules.length} 个活动`);
      const analyzedInventory = workbookReference ? inventory.filter(product => full.selectedProducts.has(product.id)) : inventory;
      const multiSite = siteLabels.length > 1;
      const pricingMarket = independentSite ? normalizeSite(site) : market;
      const batch = await analyzeBatch(full.bytes, { site: pricingMarket, ...((multiSite || independentSite) && { sites: siteLabels }),
        ...(independentSite && { wholeSite: true }),
        shopName, policy, activityRules, capturedActivityTypes,
        ...(full.selectedProductMarkets && { nativeProductMarkets: [...full.selectedProductMarkets] }),
        sourceTabId: tabId, sourceUrl: expectedUrl, sourceProductCount: full.total,
        ...(collectionId && { collectionId, collectionPieceId: crypto.randomUUID() }),
        inventory: { account: shopName, complete: true, products: analyzedInventory } }, api);
      Object.assign(data, { activityType: activityRules.length === 1 ? activityRules[0].activityType : "多活动报名", candidateCount: batch.candidateCount,
        qualifyingSkuCount: batch.priceRowCount, productCount: batch.productCount,
        themes: batch.themes, minimumPriceCny: batch.minimumPriceCny, repeatedProductCount: batch.repeatedProductCount,
        templateProductCount: full.total, ...(collectionId && { candidateProductIds: batch.candidateProductIds }),
        ...(batch.rejected && { rejected: batch.rejected }) });
      if (!batch.priceRowCount) return { ...data, status: "no-match" };
      if (exactSpu) {
        const eligible = new Set(Array.isArray(batch.productIds) ? batch.productIds : []);
        if (!eligible.size || eligible.size !== batch.productCount ||
            eligible.size !== batch.productIds.length || [...eligible].some(id => !full.selectedProducts.has(id)) ||
            !Number.isFinite(batch.minimumPriceCny) || batch.minimumPriceCny < policy.minimumSuggestedCny)
          return { ...data, status: "unavailable", issue: "导入报价与本批商品或人民币底线不一致。" };
        data.eligibleProductIds = data.templateProductIds.filter(id => eligible.has(id));
      }
      if (collectionId) return { ...data, status: "collected" };
      await progress("上传已核对的报名 Excel", `${batch.priceRowCount} 条报价${Number.isFinite(batch.minimumPriceCny)
        ? ` · 最低 ¥${batch.minimumPriceCny.toFixed(2)}` : ""}`);
      uploadStarted = true;
      const outcome = await stageBatch({ analysis: batch, tabId, expectedUrl, expectedAccount: shopName,
        expectedSite: independentSite ? pricingMarket : siteLabel, ...((multiSite || independentSite) && { expectedSites: siteLabels }), name: full.name }, api);
      if (!outcome?.ok || outcome.staged !== true || outcome.submitted !== false)
        return { ...data, status: "qualified", issue: outcome?.reason || "已核实报价，报名文件尚未放入表单。",
          ...(independentSite && rejectedFileSize(outcome) && {batchFallbackReason:"TEMU_NATIVE_FILE_SIZE", fileDeclined:true}) };
      const longTerm = batch.themes.filter(theme => theme.activityTheme.includes("-长期活动-"));
      const activityTypes = [...new Set(longTerm.map(theme => theme.activityType))];
      const activitySites = multiSite || independentSite ? [...new Map(longTerm.flatMap(theme => theme.sites.map(site => {
        const type = theme.activityType, siteName = siteLabels.find(label => normalizeSite(label) === normalizeSite(site));
        return [JSON.stringify([type, siteName]), { type, siteName }];
      }))).values()] : undefined;
      const expectedScenes = activitySites?.length ?? activityTypes.length;
      const attached = { ...data, status: "attached", url: expectedUrl, filledCount: batch.priceRowCount };
      if (expectedScenes) await progress("核对站点并选择活动场次", `${siteLabel} · ${expectedScenes} 个长期活动场次`);
      const scene = expectedScenes ? await prepareScene({ api, tabId, platform: "temu", shopName, siteName: siteLabel,
        activityTypes, activitySites, activeOn, signal: bounded }).catch(error => ({ reason: error.message })) : { ok: true, selectedCount: 0 };
      if (!scene?.ok || scene.selectedCount !== expectedScenes)
        return { ...attached, issue: scene?.reason || "已暂存多活动文件，长期活动场次尚未核实。" };
      // The native preview reports one enrollment item per theme and SPU,
      // as recorded by the stock sheet. Price rows repeat across SKUs and sites.
      const importItemCount = batch.stockRowCount;
      if (!Number.isSafeInteger(importItemCount) || importItemCount < 1 || importItemCount > batch.priceRowCount)
        return { ...attached, issue: "未能核实本轮活动与款式的报名项数量。" };
      if (!independentSite) await api.tabs.update(tabId, { active: true });
      await progress("开始导入并等待 Temu 校验", `${importItemCount} 条报名项 · ${batch.priceRowCount} 条报价`);
      const validation = await previewImport({ api, tabId, expectedUrl, expectedAccount: shopName,
        fileName: full.name, sessionCount: scene.selectedCount, expectedRows: importItemCount, exclusiveActivation: independentSite,
        signal: bounded }).catch(error => ({ reason: error.message }));
      if (independentSite && validation?.status === "rejected" && rejectedFileSize(validation))
        return { ...data, status:"qualified", batchFallbackReason:"TEMU_NATIVE_FILE_SIZE", fileDeclined:true, issue:validation.reason };
      return { ...attached, status: "staged", sessionCount: scene.selectedCount, importItemCount, ...importReceipt(validation) };
    }
    const full = await offerTemplate();
    if (full.empty) return { ...data, status: "no-candidates", candidateCount: 0, qualifyingSkuCount: 0 };
    await progress("按报名规则核算并整理 Excel", `${full.total} 件商品`);
    const scope = { activityType, shopName, site, inventory: { account: shopName, complete: true, products: inventory },
      policy, minimumActivityStock: 30 };
    const analysis = await analyze(full.bytes, scope, api);
    data.activityTheme = analysis.activityTheme;
    data.candidateCount = analysis.candidateCount;
    data.qualifyingSkuCount = analysis.eligibleRows?.length || 0;
    const spuIds = analysis.eligibleSpuIds || [];
    if (!spuIds.length) return { ...data, status: "no-match" };
    const narrowed = await offerTemplate(spuIds);
    if (narrowed.empty) throw Error("符合门槛的商品已从活动移除。");
    const checked = await analyze(narrowed.bytes, { ...scope, activityTheme: analysis.activityTheme,
      sourceTabId: tabId, sourceUrl: expectedUrl }, api);
    const line = row => JSON.stringify([row.productId, row.skuId, row.price, row.quantity]);
    const wanted = new Set(analysis.eligibleRows.filter(row => spuIds.includes(row.productId)).map(line));
    const actual = new Set((checked.eligibleRows || []).map(line));
    if (checked.candidateCount !== spuIds.length || actual.size !== wanted.size || [...actual].some(record => !wanted.has(record)))
      throw Error("重新生成时 Temu 活动商品或价格发生变化，未填写报名表。");
    data.qualifyingSkuCount = actual.size;
    await progress("上传已核对的报名 Excel", `${actual.size} 条报价`);
    const outcome = await stage({ tabId, expectedUrl, expectedAccount: shopName, expectedActivityType: activityType,
      expectedSite: siteLabel, expectedProductCount: spuIds.length, name: narrowed.name, bytes: narrowed.bytes, analysis: checked }, api);
    if (!outcome?.ok || outcome.staged !== true || outcome.submitted !== false)
      return { ...data, status: "qualified", issue: outcome?.reason || "已核实价格，报名文件尚未放入表单。" };
    let scene;
    await progress("核对站点并选择活动场次", siteLabel);
    try { scene = await prepareScene({ api, tabId, platform: "temu", shopName, siteName: siteLabel, signal: bounded }); }
    catch (error) { scene = { reason: error.message }; }
    if (!scene?.ok || !Number.isSafeInteger(scene.selectedCount) || scene.selectedCount <= 0)
      return { ...data, status: "attached", url: expectedUrl, filledCount: actual.size,
        issue: scene?.reason || "已暂存报名文件，尚未核实活动场次。" };
    await api.tabs.update(tabId, { active: true });
    await progress("开始导入并等待 Temu 校验", `${actual.size} 条报价`);
    const validation = await previewImport({ api, tabId, expectedUrl, expectedAccount: shopName,
      fileName: narrowed.name, sessionCount: scene.selectedCount, expectedRows: spuIds.length,
      signal: bounded }).catch(error => ({ reason: error.message }));
    return { ...data, status: "staged", url: expectedUrl, filledCount: actual.size, sessionCount: scene.selectedCount,
      importItemCount: spuIds.length, ...importReceipt(validation) };
  } catch (error) {
    signal?.throwIfAborted();
    return { ...data, status: data.qualifyingSkuCount > 0 ? "qualified" : "unavailable",
      ...(independentSite && !uploadStarted && !bounded.aborted && ["TEMU_WORKBOOK_SOURCE_LIMIT", "TEMU_WORKBOOK_UPLOAD_LIMIT"].includes(error.code) &&
        { batchFallbackReason: error.code }),
      ...(independentSite && error.code === "TEMU_SITE_TAB_INITIALIZATION" && !exportRequested && !uploadStarted &&
        !bounded.aborted && { failureCode: "site-tab-initialization", exportRequested: false }),
      ...(error.code === "TEMU_WORKBOOK_NATIVE_REJECTED" && { failureCode: "template-export-rejected" }),
      ...(plannedBatch && !uploadStarted && !bounded.aborted && (error.cause === "template-export" ||
        error.code === "TEMU_WORKBOOK_SOURCE_LIMIT" || error.code === "TEMU_WORKBOOK_UPLOAD_LIMIT") &&
        { failureCode: error.code === "TEMU_WORKBOOK_UPLOAD_LIMIT" ? "upload-size" : "template-export" }),
      issue: bounded.aborted ? "读取或准备 Temu Excel 模板超时。" : error.message };
  }
}
