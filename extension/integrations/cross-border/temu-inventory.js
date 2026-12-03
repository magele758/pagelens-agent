import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuInventoryWorker, readTemuInventory } from '../../flows/temu/hosted/campaigns/inventory.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';

const sizes = new Set(['auto', 20, 50, 100, 200, 500]);

export async function executeTemuInventory(params, { signal: callerSignal, reportProgress } = {}, {
  api = globalThis.chrome, session = hostedSession, scan = readTemuInventory,
} = {}) {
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
  try {
    await reportProgress?.({ step: '核对 Temu 店铺' });
    seller = await session('temu', { signal, keep: true, chromeApi: api });
    account = normalizeShopName(seller?.name);
    if (!isVerifiedTemuShop(account) || shopName && normalizeShopName(shopName) !== account)
      return { status: 'needs_review', message: '当前 Temu 店铺与任务指定店铺不同。', data: base };
    workerTab = await openTemuInventoryWorker(api, { url: 'about:blank', windowId: seller.tab.windowId,
      mode: inventoryWorkerMode, count: inventoryTabs, visible: inventoryWorkerMode === 'tabs' && inventoryTabs === 1 && inventoryPageSize === 500 });
    await reportProgress?.({ step: '打开 Temu 商品列表', tabId: workerTab.id });
    const result = await scan({ tabId: workerTab.id, expectedAccount: account, signal, activeOnly: inventoryScope === 'active',
      preferPageSize: inventoryPageSize, concurrency: inventoryTabs, maxPages: inventoryMaxPages, cacheMode, accelerateViewport: true,
      workerMode: inventoryWorkerMode, workerAnchor: seller.tab.windowId,
      onProgress: ({ pages, page, tabId, total, pageSize, skcCount }) => {
        const expectedPages = Math.min(inventoryMaxPages || Infinity, Math.max(1, Math.ceil(total / (pageSize || 1))));
        return reportProgress?.({ step: '读取 Temu 商品分页', detail: `第 ${page} 页 · 已核对 ${skcCount} 个 SKC`,
          tabId, current: pages, total: Math.max(pages, expectedPages) });
      },
    }, { api });
    const { complete, sampled, productCount, skuCount, skcCount, total, pages, pageSize, elapsedMs, concurrency, cached,
      incremental, fresh, issues, order, hiddenVariantRows, workerMode, visibleWorkers } = result;
    const successfulSample = sampled === true && inventoryMaxPages && pages === inventoryMaxPages;
    return { status: complete || successfulSample ? 'completed' : 'needs_review',
      message: `已读取 ${pages} 页，核对 ${skcCount} 个 SKC${sampled ? '（测速样本）' : ''}。`,
      data: { ...base, shopName: account, complete: complete && !inventoryMaxPages, ...(inventoryMaxPages && { sampled: true }),
        productCount, skuCount, skcCount, total, pages, pageSize, elapsedMs, concurrency, cached, fresh, order,
        ...(incremental && { incremental: true, addedCount: incremental.added }),
        hiddenVariantRows, workerMode, visibleWorkers, issues } };
  } catch (error) {
    if (!isVerifiedTemuShop(account) || shopName && normalizeShopName(shopName) !== account) throw error;
    return { status: 'needs_review', message: '商品读取已中断。',
      data: { ...base, shopName: account, complete: false,
        ...(inventoryMaxPages && { sampled: true }), issues: [String(error.message || '浏览器任务中断。').slice(0, 160)] } };
  } finally {
    if (workerTab) await api.tabs.remove(workerTab.id).catch(() => {});
    await seller?.release?.().catch(() => {});
  }
}
