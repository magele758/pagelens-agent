import { readTemuAccountShops } from './temu-account-shops.js';
import { readCatalog, mergeBrowserCatalog } from './temu-catalog.js';
import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { openTemuInventoryWorker, readTemuInventory } from '../../flows/temu/hosted/campaigns/inventory.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { createTemuInventoryStream, enrichTemuInventoryThumbnails, syncTemuShopInventory } from './temu-inventory-snapshot.js';
import { saveTemuInventory, loadTemuCampaignInventory, loadTemuInventory, recordTemuInventoryServerSnapshot } from '../../flows/temu/hosted/campaigns/inventory-cache.js';
import { enrichTemuShopOperations } from './temu-ops-enrichment.js';

const sizes = new Set(['auto', 20, 50, 100, 200, 500]);
const idleMs = 10 * 60_000;
const viewportReportMs = 10_000;
const noProgress = '连续 10 分钟没有读到新的商品或保存进度，已停止本轮读取。';

function inventoryIssue(message) {
  if (typeof message !== 'string') return null;
  if (/No tab with id|The tab was closed|frame was detached|Frame with ID 0 was removed/iu.test(message))
    return '商品读取标签已关闭或页面已重新加载。';
  if (!/\p{Script=Han}/u.test(message) ||
      /[\p{Cc}<>]|(?:https?|chrome-extension):|authorization|password|token|\d{8,}/iu.test(message)) return null;
  return message.replace(/\s+/gu, ' ').trim().slice(0, 180);
}

export async function executeTemuInventory(params, context = {}, {
  api = globalThis.chrome, session = hostedSession, scan = readTemuInventory, loadInventory = loadTemuInventory,
  membership = readTemuAccountShops, enrich = enrichTemuShopOperations, saveInventory = saveTemuInventory, recordServerSnapshot = recordTemuInventoryServerSnapshot, now = Date.now,
} = {}) {
  const { signal: callerSignal, reportProgress, uploadInventory, uploadOpsData, workerBase } = context;
  const { platform, shopName, inventoryScope = 'active', inventoryTabs = 1, inventoryPageSize = 200,
    inventoryMaxPages, cacheMode = 'auto', inventoryWorkerMode: requestedMode = 'windows' } = params || {};
  if (platform !== 'temu' || !['active', 'all'].includes(inventoryScope) || !['auto', 'full'].includes(cacheMode) ||
      !sizes.has(inventoryPageSize) || !['tabs', 'windows'].includes(requestedMode) ||
      !Number.isSafeInteger(inventoryTabs) || inventoryTabs < 1 || inventoryTabs > 10 ||
      inventoryMaxPages !== undefined && (!Number.isSafeInteger(inventoryMaxPages) || inventoryMaxPages < 1 || inventoryMaxPages > 50))
    throw Error('Temu 商品读取参数不正确。');
  const singleTab = inventoryTabs === 1;
  const inventoryWorkerMode = singleTab ? 'tabs' : requestedMode;
  const base = { platform, inventoryScope };
  callerSignal?.throwIfAborted();
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return { status: 'needs_review', message: '浏览器助手尚未获得 Temu 店铺访问权限。', data: base };
  callerSignal?.throwIfAborted();
  const stalled = new AbortController();
  const signal = callerSignal ? AbortSignal.any([callerSignal, stalled.signal]) : stalled.signal;
  let timer;
  function clearIdleTimer() {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  }
  function restartIdleTimer() {
    clearIdleTimer();
    timer = setTimeout(() => {
      timer = undefined;
      stalled.abort(new Error(noProgress));
    }, idleMs);
  }
  let seller, workerTab, account;
  let completedPages = 0, lastProgressAt = -Infinity, reportedSkcCount = 0;
  let readPosition = {};
  const verifiedSkcs = new Set();
  const pageIssues = new Set();
  const pageMetrics = new Map();
  const fullCloudScan = inventoryScope === 'active' && !inventoryMaxPages && Boolean(uploadInventory);
  let acknowledgedBatches = 0;
  const upload = async fields => {
    signal.throwIfAborted();
    const uploaded = await uploadInventory(fields, { signal });
    signal.throwIfAborted();
    if (fields.phase === 'page' && Number.isSafeInteger(uploaded?.receivedPages) && uploaded.receivedPages > acknowledgedBatches) {
      acknowledgedBatches = uploaded.receivedPages;
      restartIdleTimer();
    }
    return uploaded;
  };
  const safeScope = () => isVerifiedTemuShop(account) && (!shopName || normalizeShopName(shopName) === account);
  async function cachedReceipt(issues, stopReason) {
    if (!safeScope() || inventoryMaxPages || api.privateWindowId) return;
    const snapshot = await loadInventory(account, api.storage?.local,
      { scope: inventoryScope, signal: callerSignal }).catch(() => null);
    callerSignal?.throwIfAborted();
    if (snapshot?.complete !== true || snapshot.account !== account || !Number.isFinite(snapshot.scannedAt)) return;
    const { products, scannedAt: observedAt } = snapshot;
    const productCount = new Set(products.map(row => row.id).filter(Boolean)).size;
    const skuCount = new Set(products.map(row => row.skuId).filter(Boolean)).size;
    const skcCount = new Set(products.map(row => row.skcId).filter(Boolean)).size;
    return { status: stopReason === 'no-progress' ? 'needs_review' : 'completed',
      message: `${issues[0]} 已显示上次读取的商品。`, data: { ...base, shopName: account,
      complete: true, cached: true, cachedFallback: true, observedAt, productCount, skcCount, skuCount,
      total: Number.isSafeInteger(snapshot.total) ? snapshot.total : skcCount, issues, stopReason } };
  }
  async function readFailure(issues, stopReason, partial) {
    clearIdleTimer();
    callerSignal?.throwIfAborted();
    return (await cachedReceipt(issues, stopReason)) || { status: 'needs_review', message: issues[0],
      data: { ...base, ...(safeScope() && { shopName: account }), complete: false, unavailable: true, issues,
        ...(inventoryMaxPages && { sampled: true }), stopReason, ...partial } };
  }
  function reportScan({ page, tabId, total, pageSize, pageDone, stats }) {
    if (pageDone && stats && pageMetrics.size < 250) {
      const { pageMs, navMs, scanMs, parseMs, expandMs, loadingMs, skcs, skus,
        peakHeapMiB, endHeapMiB, heapLimitMiB, steps, expandedClicks, backtracks, recycled, fallback, gapPass } = stats;
      pageMetrics.set(page, { page, pageMs, navMs, scanMs, parseMs, expandMs, loadingMs, skcs, skus,
        peakHeapMiB, endHeapMiB, heapLimitMiB, steps, expandedClicks, backtracks, recycled, fallback, gapPass });
    }
    const expectedPages = Math.min(inventoryMaxPages || Infinity, Math.max(1, Math.ceil(total / (pageSize || 1))));
    lastProgressAt = now();
    reportedSkcCount = verifiedSkcs.size;
    return reportProgress?.({ step: '读取 Temu 商品分页',
      detail: `第 ${page} 页${pageDone ? '' : '读取中'} · 已核对 ${verifiedSkcs.size} 个不同 SKC` +
        (pageDone && stats ? ` · 本页 ${stats.skcs}款/${stats.skus}行 · ${stats.pageMs}ms（扫描${stats.scanMs}ms，翻页${stats.navMs}ms）` +
          ` · JS堆${stats.peakHeapMiB || "—"}MiB · ${stats.steps}步/展开${stats.expandedClicks}/回退${stats.backtracks}` +
          (stats.recycled ? " 重建" : "") + (stats.fallback ? " 补扫" : "") + (stats.gapPass ? " 查漏" : "") : ""),
      tabId, current: completedPages, total: Math.max(completedPages, expectedPages), verifiedSkcCount: verifiedSkcs.size });
  }
  async function readOperations() {
    if (!fullCloudScan || !uploadOpsData || context.supplementShopId) return null;
    const orderRegion = context.resolveInventoryRegion
      ? await Promise.resolve().then(() => context.resolveInventoryRegion(account)).catch(() => null) ?? null
      : undefined;
    let opsSummary = orderRegion === null ? { error: '未核实账号经营区域，未同步经营数据' } : await enrich({
      orderRegion,
      recoverAuthorizedTemuLogin: context.recoverAuthorizedTemuLogin,
      ...(singleTab && { inventoryTab: workerTab }),
      api,
      windowId: seller?.tab?.windowId,
      shopName: account,
      sellerUrl: seller?.tab?.url,
      cacheMode,
      signal,
      reportProgress: progress => {
        signal.throwIfAborted();
        restartIdleTimer();
        return reportProgress?.(progress);
      },
      uploadOpsData,
    }).catch(() => null);
    signal.throwIfAborted();
    if (!opsSummary) opsSummary = { error: '未能读取店铺经营数据' };
    return opsSummary;
  }
  restartIdleTimer();
  try {
    await reportProgress?.({ step: '核对 Temu 店铺' });
    signal.throwIfAborted();
    seller = await openTemuTaskSession(session, { signal, keep: true, chromeApi: api,
      ...(singleTab && { fresh: true, region: 'global' }) }, context);
    signal.throwIfAborted();
    account = normalizeShopName(seller?.name);
    if (!isVerifiedTemuShop(account) || shopName && normalizeShopName(shopName) !== account)
      return { status: 'needs_review', message: '当前 Temu 店铺与任务指定店铺不同。', data: base };
    workerTab = singleTab ? seller.tab : await openTemuInventoryWorker(api, { url: 'about:blank', windowId: seller.tab.windowId,
      mode: inventoryWorkerMode, count: inventoryTabs });
    // Only negotiate with a worker host that advertised the split on this lease.
    // The cloud owns pagination; this tab can navigate away immediately.
    if (fullCloudScan && singleTab && shopName && (context.supplementShopId || (context.startCatalog && uploadOpsData))) {
      const shopId = (await membership(api, seller, signal))?.shopId;
      signal.throwIfAborted();
      if (context.supplementShopId && context.supplementShopId !== shopId)
        return { status: 'needs_review', message: '店铺已变化，未继续补采。', data: base };
      if (!context.supplementShopId && typeof shopId === 'string' && /^[1-9]\d{0,18}$/u.test(shopId)) {
        const response = await context.startCatalog({ shopName: account, shopId }, { signal });
        if (response?.source === 'background') {
          const opsSummary = await readOperations();
          signal.throwIfAborted();
          return { status: 'completed', message: '经营采集已结束，商品由后台单独核对。',
            data: { ...base, shopName: account, catalogBackground: true, opsSummary } };
        }
      }
    }
    let reuseCurrent = singleTab;
    let catalogRead;
    if (fullCloudScan && context.readCatalogPage && singleTab) {
      await reportProgress?.({ step: '通过商品授权读取在售商品', tabId: workerTab.id });
      catalogRead = await readCatalog({ seller, account, api, signal, membership, now, read: context.readCatalogPage,
        progress: update => { restartIdleTimer(); return reportProgress?.(update); },
      }).catch(error => {
        signal.throwIfAborted();
        if (error?.code === 'shop-changed' || [401, 403, 409].includes(error?.status)) throw error;
        return null;
      });
    }
    const browserScan = !catalogRead || catalogRead.needScan;
    if (browserScan) await reportProgress?.({ step: catalogRead ? '核对缺少的商品字段' : '打开 Temu 商品列表', tabId: workerTab.id });
    let stream;
    const attempt = async (preferPageSize, strictPageSize, allowStream = !catalogRead) => {
      signal.throwIfAborted();
      const attemptSkcs = new Set();
      completedPages = 0;
      pageMetrics.clear();
      readPosition = {};
      restartIdleTimer();
      stream = allowStream && fullCloudScan && [100, 200, 500].includes(preferPageSize) && strictPageSize
        ? createTemuInventoryStream(account, { upload, signal }) : undefined;
      const reuse = reuseCurrent;
      reuseCurrent = false;
      const result = await scan({ tabId: workerTab.id, expectedAccount: account, singleTab, reuseCurrent: reuse,
        ...(context.relaySellerSession && { sellerOrigin: new URL(seller.tab.url).origin }),
        signal, activeOnly: inventoryScope === 'active', preferPageSize, strictPageSize, concurrency: inventoryTabs,
        maxPages: inventoryMaxPages, cacheMode: catalogRead ? 'full' : cacheMode, accelerateViewport: true, expandVariants: fullCloudScan,
        recoverPages: fullCloudScan, fastSweep: true, asyncStream: Boolean(stream), cacheStreamed: Boolean(stream),
        ...(stream && { streamInventory: stream.writePage }),
        workerMode: inventoryWorkerMode, workerAnchor: seller.tab.windowId,
        onStartInventoryPages: ({ total, pageSize, tabId }) => {
          const expectedPages = Math.min(inventoryMaxPages || Infinity, Math.max(1, Math.ceil(total / (pageSize || 1))));
          readPosition = { total, pageSize };
          return reportProgress?.({ step: '读取 Temu 商品分页', detail: `已核实每页 ${pageSize} 条，正在展开并核对第 1 页`,
            tabId, current: completedPages, total: expectedPages });
        },
        onPageIssue: ({ page, issue, pages, total, pageSize }) => {
          const detail = inventoryIssue(issue);
          if (!detail) return;
          if (pageIssues.size < 7) pageIssues.add(detail);
          const expectedPages = Math.min(inventoryMaxPages || Infinity, Math.max(1, Math.ceil(total / (pageSize || 1))));
          return reportProgress?.({ step: Number.isSafeInteger(page) ? `核对 Temu 商品第 ${page} 页时遇到问题` : '核对 Temu 商品时遇到问题',
            detail, tabId: workerTab.id, current: pages, ...(Number.isFinite(expectedPages) && { total: expectedPages }) });
        },
        onVerifiedSkcs: ({ skcs, ...progress }) => {
          signal.throwIfAborted();
          readPosition = { total: progress.total, pageSize: progress.pageSize };
          const previousCount = attemptSkcs.size;
          for (const skc of skcs) {
            attemptSkcs.add(skc);
            verifiedSkcs.add(skc);
          }
          if (attemptSkcs.size > previousCount) restartIdleTimer();
          if (verifiedSkcs.size > reportedSkcCount && now() - lastProgressAt >= viewportReportMs)
            return reportScan({ ...progress, pageDone: false });
        },
        onProgress: ({ pages, ...progress }) => {
          signal.throwIfAborted();
          completedPages = pages;
          readPosition = { total: progress.total, pageSize: progress.pageSize };
          return reportScan({ ...progress, pageDone: true });
        },
      }, { api });
      if (result.streamUnsupported && stream && !stream.started) {
        await reportProgress?.({ step: '继续读取 Temu 商品', detail: '按当前列表布局重新核对商品', tabId: workerTab.id });
        return attempt(preferPageSize, strictPageSize, false);
      }
      return result;
    };
    const firstSize = inventoryPageSize === 'auto' ? 500 : inventoryPageSize;
    let result = browserScan ? await attempt(firstSize, [100, 200, 500].includes(firstSize)) : catalogRead;
    signal.throwIfAborted();
    const sameStore = value => !value.issues?.some(issue => /登录|店铺(?:不同|变化)|店铺与任务/u.test(issue));
    let firstAttemptIssues = [];
    if (!result.complete && !stream?.started && inventoryPageSize === 'auto' && !inventoryMaxPages && sameStore(result)) {
      firstAttemptIssues = result.issues || [];
      await reportProgress?.({ step: '继续读取 Temu 商品', detail: '改用每页 100 条重新核对', tabId: workerTab.id });
      const smaller = await attempt(100, true);
      signal.throwIfAborted();
      if (smaller.complete || stream?.started || (smaller.products?.length ?? 0) >= (result.products?.length ?? 0)) result = smaller;
    }
    if (catalogRead && browserScan && result.complete) result = mergeBrowserCatalog(catalogRead, result);
    const { complete, sampled, productCount, skuCount, skcCount, total, pages, pageSize, elapsedMs, concurrency, cached,
      incremental, fresh, issues, order, hiddenVariantRows, workerMode, visibleWorkers } = result;
    const successfulSample = sampled === true && inventoryMaxPages && pages === inventoryMaxPages;
    let catalog, uploadIssue;
    const resultIssues = [...new Set([...(issues || []), ...firstAttemptIssues, ...pageIssues].map(inventoryIssue).filter(Boolean))].slice(0, 8);
    if (fullCloudScan) {
      try {
        if (result.cacheHit && complete) {
          const savedServer = workerBase && result.serverSnapshots?.[workerBase];
          if (savedServer?.snapshotId && Number.isFinite(savedServer.committedAt) &&
              now() - savedServer.committedAt < 24 * 60 * 60_000) {
            catalog = { snapshotId: savedServer.snapshotId, reused: true };
          } else {
            catalog = await syncTemuShopInventory(result, { upload, signal, reportProgress });
          }
        } else if (result.streamed || stream?.started) {
          if (complete) {
            if (!stream) throw Error('未能核对本批商品的分批写入记录。');
            catalog = await stream.commit(result);
          }
        } else {
          const snapshot = complete ? result : enrichTemuInventoryThumbnails(
            await loadTemuCampaignInventory(account, { signal }), result);
          catalog = await syncTemuShopInventory(snapshot, { upload, signal, reportProgress });
        }
        if (catalogRead && complete && catalog?.snapshotId && !browserScan) {
          await saveInventory(result, { storage: api.storage?.local, signal }).catch(() => false);
        }
        if (catalog?.snapshotId && !catalog.reused && workerBase) {
          await recordServerSnapshot(account, workerBase, {
            snapshotId: catalog.snapshotId, observedAt: result.scannedAt, committedAt: now(),
          }, { scope: inventoryScope, storage: api.storage?.local, signal }).catch(() => false);
        }
      } catch (error) {
        signal.throwIfAborted();
        uploadIssue = inventoryIssue(error?.message) || '本轮读取的商品未同步到服务端清单。';
        resultIssues.push(uploadIssue);
      }
    }
    if (!complete && !successfulSample) {
      return await readFailure(resultIssues.length ? resultIssues : ['未能核实完整的 Temu 商品列表。'], 'inventory-incomplete',
        { pages, total, pageSize, productCount, skcCount, skuCount });
    }
    signal.throwIfAborted();
    const opsSummary = await readOperations();
    if (opsSummary?.error) resultIssues.unshift(inventoryIssue(opsSummary.error) || '未能核实本轮经营数据');
    if (catalogRead && complete) {
      const missingPrices = new Set(result.products.filter(r => !(r.price > 0) || !r.currency).map(r => r.skuId));
      const missingCodes = new Set(result.products.filter(r => !r.sourceSku).map(r => r.skuId));
      if (missingPrices.size || missingCodes.size)
        resultIssues.push('缺少有效价格 ' + missingPrices.size + ' 个 SKU，缺少货号 ' + missingCodes.size + ' 个 SKU。');
    }
    const opsNote = opsSummary?.error ? " 部分经营数据未核实，请查看同步详情。" : opsSummary
      ? ` 已同步订单 ${opsSummary.orderCount} 条、活动 ${opsSummary.activityCount} 条、商品流量 ${opsSummary.performanceCount} 条。`
      : '';
    const summary = inventoryScope === 'active' && complete && !inventoryMaxPages && total === 0 && skcCount === 0
      ? `当前店铺没有在售商品。${opsNote}`
      : `已读取 ${pages} 页，核对 ${skcCount} 个 SKC${sampled ? '（测速样本）' : ''}。${opsNote}`;
    context.onInventory?.(result.products ?? []);
    return { status: uploadIssue ? 'needs_review' : 'completed',
      message: uploadIssue ? `${summary} ${uploadIssue}` : summary,
      data: { ...base, shopName: account, complete: complete && !inventoryMaxPages && !uploadIssue,
        ...(inventoryMaxPages && { sampled: true }),
        productCount, skuCount, skcCount, total, pages, pageSize, elapsedMs, concurrency, cached, fresh, order,
        ...(incremental && { incremental: true, addedCount: incremental.added }),
        hiddenVariantRows, workerMode, visibleWorkers, issues: resultIssues,
        ...(pageMetrics.size && { pageMetrics: [...pageMetrics.values()].sort((a, b) => a.page - b.page), acknowledgedBatches }),
        ...(uploadIssue && { unavailable: true, stopReason: 'snapshot-write-failed' }),
        ...(catalog && { catalogSnapshotId: catalog.snapshotId }),
        ...(opsSummary && { opsSummary }) } };
  } catch (error) {
    callerSignal?.throwIfAborted();
    const partial = { ...readPosition, pages: completedPages, skcCount: verifiedSkcs.size };
    if (stalled.signal.aborted)
      return await readFailure([noProgress, ...pageIssues], 'no-progress', partial);
    return await readFailure([inventoryIssue(error?.message) || '读取过程中浏览器未返回可用数据。'],
      'inventory-incomplete', partial);
  } finally {
    clearIdleTimer();
    if (workerTab && !singleTab) await api.tabs.remove(workerTab.id).catch(() => {});
    await seller?.release?.().catch(() => {});
  }
}
