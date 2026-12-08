import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { openTemuInventoryWorker, readTemuInventory } from '../../flows/temu/hosted/campaigns/inventory.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { enrichTemuInventoryThumbnails, syncTemuShopInventory } from './temu-inventory-snapshot.js';
import { loadTemuCampaignInventory, loadTemuInventory } from '../../flows/temu/hosted/campaigns/inventory-cache.js';

const sizes = new Set(['auto', 20, 50, 100, 200, 500]);

export async function executeTemuInventory(params, context = {}, {
  api = globalThis.chrome, session = hostedSession, scan = readTemuInventory, loadInventory = loadTemuInventory,
} = {}) {
  const { signal: callerSignal, reportProgress, uploadInventory } = context;
  const { platform, shopName, inventoryScope = 'active', inventoryTabs = 5, inventoryPageSize = 'auto',
    inventoryMaxPages, cacheMode = 'auto', inventoryWorkerMode = 'windows' } = params || {};
  if (platform !== 'temu' || !['active', 'all'].includes(inventoryScope) || !['auto', 'full'].includes(cacheMode) ||
      !sizes.has(inventoryPageSize) || !['tabs', 'windows'].includes(inventoryWorkerMode) ||
      !Number.isSafeInteger(inventoryTabs) || inventoryTabs < 1 || inventoryTabs > 10 ||
      inventoryMaxPages !== undefined && (!Number.isSafeInteger(inventoryMaxPages) || inventoryMaxPages < 1 || inventoryMaxPages > 50))
    throw Error('Temu 商品读取参数不正确。');
  const limit = AbortSignal.timeout(20 * 60_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, limit]) : limit;
  const base = { platform, inventoryScope };
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return { status: 'needs_review', message: '浏览器助手尚未获得 Temu 店铺访问权限。', data: base };
  let seller, workerTab, account;
  const safeScope = () => isVerifiedTemuShop(account) && (!shopName || normalizeShopName(shopName) === account);
  const canUseCache = () => safeScope() && !inventoryMaxPages && !signal.aborted;
  async function cachedReceipt() {
    if (!canUseCache()) return;
    const snapshot = await loadInventory(account, api.storage?.local, { scope: inventoryScope, signal }).catch(() => null);
    signal.throwIfAborted();
    if (snapshot?.complete !== true || snapshot.account !== account || !Number.isFinite(snapshot.scannedAt)) return;
    const { products, scannedAt: observedAt } = snapshot;
    const productCount = new Set(products.map(row => row.id).filter(Boolean)).size;
    const skuCount = new Set(products.map(row => row.skuId).filter(Boolean)).size;
    const skcCount = new Set(products.map(row => row.skcId).filter(Boolean)).size;
    return { status: 'completed', message: '已显示上次读取的商品。', data: { ...base, shopName: account,
      complete: true, cached: true, cachedFallback: true, observedAt, productCount, skcCount, skuCount,
      total: Number.isSafeInteger(snapshot.total) ? snapshot.total : skcCount } };
  }
  try {
    await reportProgress?.({ step: '核对 Temu 店铺' });
    signal.throwIfAborted();
    seller = await openTemuTaskSession(session, { signal, keep: true, chromeApi: api }, context);
    signal.throwIfAborted();
    account = normalizeShopName(seller?.name);
    if (!isVerifiedTemuShop(account) || shopName && normalizeShopName(shopName) !== account)
      return { status: 'needs_review', message: '当前 Temu 店铺与任务指定店铺不同。', data: base };
    workerTab = await openTemuInventoryWorker(api, { url: 'about:blank', windowId: seller.tab.windowId,
      mode: inventoryWorkerMode, count: inventoryTabs, visible: inventoryWorkerMode === 'tabs' && inventoryTabs === 1 && inventoryPageSize === 500 });
    await reportProgress?.({ step: '打开 Temu 商品列表', tabId: workerTab.id });
    signal.throwIfAborted();
    const attempt = (preferPageSize, strictPageSize) => scan({ tabId: workerTab.id, expectedAccount: account,
      signal, activeOnly: inventoryScope === 'active', preferPageSize, strictPageSize, concurrency: inventoryTabs,
      maxPages: inventoryMaxPages, cacheMode, accelerateViewport: true,
      expandVariants: inventoryScope === 'active' && Boolean(uploadInventory) && !inventoryMaxPages,
      workerMode: inventoryWorkerMode, workerAnchor: seller.tab.windowId,
      onProgress: ({ pages, page, tabId, total, pageSize, skcCount }) => {
        const expectedPages = Math.min(inventoryMaxPages || Infinity, Math.max(1, Math.ceil(total / (pageSize || 1))));
        return reportProgress?.({ step: '读取 Temu 商品分页', detail: `第 ${page} 页 · 已核对 ${skcCount} 个 SKC`,
          tabId, current: pages, total: Math.max(pages, expectedPages) });
      },
    }, { api });
    const firstSize = inventoryPageSize === 'auto' ? 500 : inventoryPageSize;
    let result = await attempt(firstSize, firstSize === 500 || firstSize === 100);
    signal.throwIfAborted();
    const sameStore = value => !value.issues?.some(issue => /登录|店铺(?:不同|变化)|店铺与任务/u.test(issue));
    if (!result.complete && firstSize === 500 && !inventoryMaxPages && sameStore(result)) {
      signal.throwIfAborted();
      await reportProgress?.({ step: '继续读取 Temu 商品', tabId: workerTab.id });
      const smaller = await attempt(100, true);
      signal.throwIfAborted();
      if (smaller.complete || (smaller.products?.length ?? 0) >= (result.products?.length ?? 0)) result = smaller;
    }
    const { complete, sampled, productCount, skuCount, skcCount, total, pages, pageSize, elapsedMs, concurrency, cached,
      incremental, fresh, issues, order, hiddenVariantRows, workerMode, visibleWorkers } = result;
    const successfulSample = sampled === true && inventoryMaxPages && pages === inventoryMaxPages;
    let catalog;
    const resultIssues = [...(issues || [])];
    if (inventoryScope === 'active' && !inventoryMaxPages && uploadInventory) {
      try {
        const snapshot = complete ? result : enrichTemuInventoryThumbnails(
          await loadTemuCampaignInventory(account, { signal }), result);
        catalog = await syncTemuShopInventory(snapshot, { upload: uploadInventory, signal, reportProgress });
      } catch {
        signal.throwIfAborted();
        resultIssues.push('本轮读取的商品未同步到服务端清单。');
      }
    }
    if (!complete && !successfulSample && !inventoryMaxPages) {
      signal.throwIfAborted();
      return (await cachedReceipt()) || { status: 'needs_review', message: '暂无可用商品数据。',
        data: { ...base, shopName: account, complete: false, unavailable: true } };
    }
    return { status: complete || successfulSample ? 'completed' : 'needs_review',
      message: `已读取 ${pages} 页，核对 ${skcCount} 个 SKC${sampled ? '（测速样本）' : ''}。`,
      data: { ...base, shopName: account, complete: complete && !inventoryMaxPages, ...(inventoryMaxPages && { sampled: true }),
        productCount, skuCount, skcCount, total, pages, pageSize, elapsedMs, concurrency, cached, fresh, order,
        ...(incremental && { incremental: true, addedCount: incremental.added }),
        hiddenVariantRows, workerMode, visibleWorkers, issues: resultIssues,
        ...(catalog && { catalogSnapshotId: catalog.snapshotId }) } };
  } catch (error) {
    if (!safeScope() || signal.aborted) throw error;
    return (await cachedReceipt()) || { status: 'needs_review', message: '暂无可用商品数据。',
      data: { ...base, shopName: account, complete: false, unavailable: true,
        ...(inventoryMaxPages && { sampled: true }) } };
  } finally {
    if (workerTab) await api.tabs.remove(workerTab.id).catch(() => {});
    await seller?.release?.().catch(() => {});
  }
}
