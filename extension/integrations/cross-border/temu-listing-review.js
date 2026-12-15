import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { readTemuInventory } from '../../flows/temu/hosted/campaigns/inventory.js';
import { loadTemuCampaignInventory } from '../../flows/temu/hosted/campaigns/inventory-cache.js';
import { isTemuCampaignGroup, temuCampaignMarket, temuProductMarkets } from '../../flows/temu/hosted/campaigns/markets.js';
import { recommendTemuDelists } from '../../flows/temu/seller-operations/delist-candidates.js';
import { readTemuPerformance } from '../../flows/temu/seller-operations/listing-performance.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { syncTemuShopInventory } from './temu-inventory-snapshot.js';

export async function executeTemuListingReview(params, context = {}, {
  api = globalThis.chrome, session = hostedSession, scan = readTemuInventory,
  inventoryCache = loadTemuCampaignInventory, performance = readTemuPerformance,
} = {}) {
  const { shopName, site: requestedSite, inventoryTabs = 1, inventoryWorkerMode = 'tabs', cacheMode = 'auto' } = params;
  const { reportProgress, uploadInventory } = context;
  const deadline = AbortSignal.timeout(20 * 60_000);
  const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
  let seller, tab, inventory, account, site;
  const issues = [];
  const receipt = async metrics => {
    signal.throwIfAborted();
    let candidates;
    const result = recommendTemuDelists({ inventory: inventory ?? { account }, site, ...metrics,
      onCandidates: rows => { candidates = rows; } });
    if (inventory?.complete && uploadInventory) {
      try { await syncTemuShopInventory(inventory, { upload: uploadInventory, candidates,
        signal, reportProgress }); }
      catch {
        signal.throwIfAborted();
        issues.push('本次未能同步服务端商品清单。');
      }
    }
    if (requestedSite) result.data.requestedSite = requestedSite;
    result.data.issues = [...new Set(issues)].slice(0, 6);
    return result;
  };
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    throw Error('浏览器助手尚未获得 Temu 店铺访问权限。');
  try {
    await reportProgress?.({ step: '核对 Temu 登录店铺' });
    seller = await openTemuTaskSession(session, { signal, keep: true, chromeApi: api }, context);
    account = normalizeShopName(seller?.name);
    if (!isVerifiedTemuShop(account) || shopName && normalizeShopName(shopName) !== account)
      throw Error('当前 Temu 店铺与任务指定店铺不同。');
    if (cacheMode !== 'full') inventory = await inventoryCache(account, { signal }).catch(() => null);
    if (!inventory || inventory.hiddenVariantRows > 0) {
      tab = await api.tabs.create({ url: 'about:blank', windowId: seller.tab.windowId, active: true });
      inventory = await scan({ tabId: tab.id, expectedAccount: account, signal, activeOnly: true, preferPageSize: 500,
        concurrency: inventoryTabs, cacheMode: inventory?.hiddenVariantRows > 0 ? 'full' : cacheMode,
        accelerateViewport: true, expandVariants: Boolean(uploadInventory), workerMode: inventoryWorkerMode,
        workerAnchor: seller.tab.windowId, onProgress: ({ tabId, page }) => reportProgress?.({ step: '读取 Temu 在售商品',
          detail: `第 ${page} 页`, tabId }), }, { api });
    }
    issues.push(...(inventory.issues || []));
    site = temuCampaignMarket(requestedSite);
    if (!site && !requestedSite && inventory.complete) {
      const countryCells = inventory.products.map(row => row.country || '');
      const markets = new Set(countryCells.flatMap(temuProductMarkets));
      if (markets.size === 1 && countryCells.every(cell => !/(?:…|\.\.\.)/u.test(cell) &&
        temuProductMarkets(cell).length === 1)) [site] = markets;
    }
    if (!inventory.complete) return receipt();
    if (inventory.total === 0 && inventory.liveCount === 0 && inventory.products.length === 0) return receipt();
    if (!site || isTemuCampaignGroup(site)) {
      issues.push('还未从在售商品核实唯一经营站点，请指定具体国家站。');
      return receipt();
    }
    const { traffic, sales, issues: metricIssues } = await performance({ api, account, site,
      windowId: seller.tab.windowId, signal, reportProgress });
    issues.push(...(metricIssues || []));
    return receipt({ traffic, sales });
  } catch (error) {
    signal.throwIfAborted();
    if (!isVerifiedTemuShop(account) || shopName && normalizeShopName(shopName) !== account) throw error;
    issues.push(String(error.message || 'Temu 商品筛选中断。').slice(0, 180));
    return receipt();
  } finally {
    if (tab) await api.tabs.remove(tab.id).catch(() => {});
    await seller?.release?.().catch(() => {});
  }
}
