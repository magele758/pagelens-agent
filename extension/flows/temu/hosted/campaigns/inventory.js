import { idbSet, idbGet, idbDel, idbListKeys } from "../../../../lib/idb-kv.js";
import { operateTemuSellerData } from "../../seller-operations/page-state.js";
import { waitForTemu } from "../../workflow-tab.js";
import { isVerifiedTemuShop, normalizeShopName } from "../../../../integrations/cross-border/temu-shop.js";
import { loadTemuInventory as loadInventoryCache, saveTemuInventory, reuseTemuInventoryTail,
  makeTemuInventoryPageAnchor, inventoryCreationTime } from "./inventory-cache.js";

const target = new URL("https://agentseller.temu.com/goods/list");
const supportedPageSizes = [500, 300, 200, 100, 50, 20];
const digits = /^[1-9]\d{0,23}$/u;
const pageParams = ["page", "pageNum", "pageNo", "pageIndex", "currentPage", "current", "pn", "pageSize", "limit"];
const cachePrefix = "pagelens.temuHosted.inventory.v1.";
const fullReadWaitMs = 120_000;
const pageRecoveryPasses = 2;
const recoverableReadErrors = new Set(["inventory-wait-timeout", "inventory-page-coverage", "pagination-control",
  "pager-changed", "scroll-unavailable", "expansion-control", "inventory-page-staging", "inventory-orphan-sku",
  "inventory-browser-interrupted", "inventory-variant-disclosure"]);
const browserErrorNames = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "AbortError",
  "InvalidStateError", "NetworkError", "NotAllowedError", "NotFoundError", "OperationError", "SecurityError", "TimeoutError"]);

function inventoryReadError(message, code) {
  return Object.assign(new Error(message), { code });
}

function browserReadError(error, activity) {
  const name = browserErrorNames.has(error?.name) ? error.name : "Error";
  if (["NotAllowedError", "SecurityError"].includes(name) ||
      /missing host permission|cannot access contents of .*url|permission to access this host/iu.test(error?.message || "")) {
    return inventoryReadError(`Chrome 未允许${activity}（${name}）。`, "inventory-browser-unavailable");
  }
  return inventoryReadError(`Chrome ${activity}中断（${name}）。`, "inventory-browser-interrupted");
}
const currencyNames = /\b(?:CNY|RMB|USD|EUR|GBP|THB|MYR|SGD|PHP|TWD|BRL|VND|IDR|MXN|CAD|AUD|JPY|KRW)\b/giu;

export async function openTemuInventoryWorker(api, { windowId, mode, url = target.href, index = 0, count = 1, visible = false }) {
  if (mode !== "windows") {
    return api.tabs.create({ url, active: visible, ...(Number.isInteger(windowId) && { windowId }) });
  }
  const source = Number.isInteger(windowId) && await api.windows.get?.(windowId).catch(() => null);
  const hasBounds = source && [source.left, source.top, source.width, source.height].every(Number.isInteger);
  const sideBySide = count === 2 && hasBounds && source.width >= 1000;
  const width = sideBySide ? Math.floor(source.width / 2)
    : Math.max(1100, Math.round((hasBounds ? source.width : 1400) * (count === 1 ? 1 : 0.8)));
  const height = sideBySide ? Math.max(650, source.height)
    : Math.max(650, Math.round((hasBounds ? source.height : 900) * (count === 1 ? 1 : 0.86)));
  const offset = count > 1 ? index / (count - 1) : 0;
  const placement = hasBounds && (sideBySide ? {
    left: source.left + index * width,
    top: source.top,
  } : {
    left: source.left + Math.round(Math.max(0, source.width - width) * offset),
    top: source.top + Math.round(Math.max(0, source.height - height) * offset),
  });
  // Overlap wide windows to preserve the seller table's desktop layout.
  // Raise each owned window when it opens so an active tab isn't fully
  // occluded by the original browser window.
  const window = await api.windows.create({ url, type: "normal", focused: true, width, height, ...placement });
  const tab = window.tabs?.[0] || (await api.tabs.query({ windowId: window.id }))[0];
  if (!Number.isInteger(tab?.id)) {
    await api.windows.remove(window.id).catch(() => {});
    throw Error("未能定位商品读取窗口中的标签页。");
  }
  return tab;
}

const allowedSellerOrigins = new Set([
  "https://agentseller.temu.com",
  "https://agentseller-eu.temu.com",
  "https://agentseller-us.temu.com",
]);

function productListUrl(origin) {
  if (origin == null) return target.href;
  if (!allowedSellerOrigins.has(origin)) throw Error("未识别的 Temu 卖家中心站点。");
  return origin + target.pathname;
}

function scopedUrl(href) {
  let url;
  try { url = new URL(href || "about:blank"); } catch { return null; }
  if (!allowedSellerOrigins.has(url.origin) || url.username || url.password ||
      url.pathname.replace(/\/$/u, "") !== target.pathname) return null;
  for (const parameter of pageParams) url.searchParams.delete(parameter);
  url.searchParams.sort();
  return url.href;
}

function amount(value, header) {
  const units = new Set(((header + " " + value).match(currencyNames) || [])
    .map(code => code.toUpperCase().replace(/^RMB$/u, "CNY")));
  const money = value.replace(currencyNames, "").replace(/\s/gu, "");
  const renderedCurrency = /[¥￥]/u.test(money) ? "CNY" : /€/u.test(money) ? "EUR" : /£/u.test(money) ? "GBP" : null;
  if (units.size !== 1 || renderedCurrency && !units.has(renderedCurrency)) return {};
  const number = money.replace(/^[¥￥€£$]/u, "");
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,4})?$/u.test(number)) return {};
  return { price: Number(number.replaceAll(",", "")), currency: [...units][0] };
}

function listingState(info) {
  const labels = info.replace(/(?:SPU|SKC)\s*ID\s*[:：]\s*\d+/giu, " ");
  if (/(?:^|\s)(?:已删除|待发布|未发布|已下架|已废弃|审核中|待审核|待上架)(?=\s|$)|\d+\s*天后自动废弃/u.test(labels)) return false;
  if (/(?:^|\s)(?:在售中?|销售中|已上架)(?=\s|$)/u.test(labels)) return true;
  return null;
}

export function inventoryRows(records) {
  return records.map(({ fields }) => {
    const field = pattern => Object.entries(fields).find(([label]) => pattern.test(label));
    const value = pattern => field(pattern)?.[1]?.trim() || "";
    const info = fields.商品信息 || "";
    const id = fields["SPU ID"] || info.match(/(?:商品)?SPU\s*ID\s*[:：]\s*(\d+)\b/iu)?.[1];
    const skcId = fields["SKC ID"] || info.match(/(?:商品)?SKC\s*ID\s*[:：]\s*(\d+)\b/iu)?.[1];
    const rawCategory = value(/^(?:类目|商品类目|商品分类)$/u) ||
      info.match(/类目\s*[:：]\s*(.+?)(?=\s*(?:商品)?(?:SPU|SKC)\s*ID\s*[:：])/iu)?.[1]?.trim();
    const category = rawCategory && rawCategory.length <= 120 ? rawCategory : "";
    const skuId = value(/^SKU\s*ID$/iu);
    const country = value(/^(?:经营站点|站点|市场|销售国家)$/u);
    const sourceSku = value(/^(?:SKU货号|卖家SKU|卖家货号|商家SKU)$/iu);
    const stockText = value(/^(?:库存|库存数量)$/u);
    const stock = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(stockText) ? Number(stockText.replaceAll(",", "")) : null;
    const quoted = field(/^(?:申报价格|售价|销售价|价格)(?:\s*[（(][A-Z]{3}[）)])?$/iu);
    const price = quoted ? amount(quoted[1], quoted[0]) : {};
    const explicitState = value(/^(?:商品状态|SKC状态|上架状态)$/iu);
    const title = (fields.商品名称 || info.split(/\s*类目\s*[:：]|\s*(?:SPU|SKC)\s*ID\s*[:：]/iu)[0] || "")
      .trim().slice(0, 220).trimEnd();
    const createdAt = value(/^创建时间$/u);
    const thumbnailUrl = value(/^商品主图$/u);
    return {
      id: digits.test(id || "") ? id : null,
      skcId: digits.test(skcId || "") ? skcId : null,
      skuId: digits.test(skuId) ? skuId : null,
      sourceSku, title, listed: listingState(explicitState || info), stock,
      price: price.price ?? null, currency: price.currency ?? null,
      ...(country && { country }), ...(category && { category }), ...(createdAt && { createdAt }),
      ...(thumbnailUrl && { thumbnailUrl }),
    };
  });
}

function describeViewport(viewport) {
  const owner = viewport?.ancestors.find(item => item.selected);
  const ancestor = owner || viewport?.ancestors.find(item => item.scrollHeight > item.height + 2);
  if (!ancestor) return "";
  return `，表格视口 ${ancestor.tag}/${ancestor.overflowY} ${ancestor.height}/${ancestor.scrollHeight}`;
}

function savedKey(account) {
  return cachePrefix + encodeURIComponent(account);
}

export async function loadTemuInventory(expectedAccount, storage = globalThis.chrome?.storage?.local) {
  const account = normalizeShopName(expectedAccount);
  if (!isVerifiedTemuShop(account) || !storage) return null;
  const key = savedKey(account);
  const saved = (await storage.get(key))[key];
  return saved?.version === 1 && saved.account === account && saved.complete === true ? saved : null;
}

async function saveComplete(snapshot, storage, signal) {
  if (!storage) return false;
  const key = savedKey(snapshot.account);
  const publish = async () => {
    const earlier = await loadTemuInventory(snapshot.account, storage);
    if (earlier?.startedAt >= snapshot.startedAt) return false;
    signal?.throwIfAborted();
    await storage.set({ [key]: { ...snapshot, version: 1 } });
    return true;
  };
  return globalThis.navigator?.locks
    ? navigator.locks.request(key, signal ? { signal } : {}, publish)
    : publish();
}

function sellerRowsKey({ id, skcId, skuId, country }) {
  return JSON.stringify([id, skcId, skuId || "", country || ""]);
}

function pageRows(records) {
  return new Map(inventoryRows(records).filter(row => row.id && row.skcId)
    .map(row => [sellerRowsKey(row), row]));
}

function indexSkuRows(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!row.skuId) continue;
    const matching = index.get(row.skuId) || [];
    matching.push(row);
    index.set(row.skuId, matching);
  }
  return index;
}

function appendViewport({ byKey, bySku, skcs, spus, view, viewRows }, records, previous, activeOnly,
  exactPageTotal, useVerifiedPage) {
  const rows = inventoryRows(records);
  const previousBySku = indexSkuRows(previous?.values() || []);
  let verifiedPageBySku;
  const verifiedRows = new Map();
  for (const row of rows) {
    if (activeOnly && row.listed === false) throw Error("在售页签仍显示非在售商品，请重试读取。");
    const ownership = useVerifiedPage && (!row.id || !row.skcId)
      ? (verifiedPageBySku ??= indexSkuRows(viewRows.values())) : previousBySku;
    const matches = ownership.get(row.skuId)?.filter(prior =>
      (!row.id || prior.id === row.id) && (!row.skcId || prior.skcId === row.skcId) &&
      (!row.country || prior.country === row.country));
    // A logical SKU may appear in multiple explicit product/site rows. Only an
    // unambiguous overlap on this page can bind a row missing its rowspan cell.
    const known = matches?.length === 1 ? matches[0] : null;
    const id = row.id || known?.id;
    const skcId = row.skcId || known?.skcId;
    if (!id || !skcId) throw inventoryReadError("商品列表有无法核对所属 SPU 或 SKC 的 SKU 行。", "inventory-orphan-sku");
    const country = row.country || known?.country;
    const verified = { ...row, id, skcId, ...(country && { country }),
      title: row.title || known?.title || "", listed: activeOnly ? true : row.listed ?? known?.listed ?? null };
    const key = sellerRowsKey(verified);
    const prior = verifiedRows.get(key) || byKey.get(key);
    verified.thumbnailUrl ||= known?.thumbnailUrl || prior?.thumbnailUrl;
    const category = row.category || known?.category || prior?.category;
    if (category) verified.category = category;
    if (prior && (prior.listed !== verified.listed || prior.stock !== verified.stock || prior.price !== verified.price ||
        prior.currency !== verified.currency || prior.sourceSku !== verified.sourceSku ||
        prior.category && verified.category && prior.category !== verified.category)) {
      throw Error("同一商品规格在扫描期间发生变化，请重新扫描全店商品。");
    }
    verifiedRows.set(key, verified);
  }
  if (!exactPageTotal && previous?.size && ![...verifiedRows.keys()].some(key => previous.has(key))) {
    throw inventoryReadError("滚动窗口之间没有可核对的重叠商品，已停止扩大覆盖范围。", "inventory-scroll-overlap");
  }
  for (const [key, row] of verifiedRows) {
    byKey.set(key, row);
    if (row.skuId) bySku.add(row.skuId);
    skcs.add(row.skcId);
    spus.add(row.id);
    view.add(row.skcId);
    viewRows.set(key, row);
  }
  return verifiedRows;
}

async function readTemuInventoryTab({
  tabId, expectedAccount, sellerOrigin, signal, onProgress, preferPageSize: requestedPageSize, activeOnly = false, maxPages,
  nextTarget, initialEndpoint, baseline, reuseCurrent = false, singleTab = false, onPage, onPageProgress, expandVariants = false, saveLegacy = true,
  accelerateViewport = false, paceNavigation, strictPageSize = false, onVerifiedSkcs, recoverPages = false, streamPages = false,
  onStartInventoryPages, observedVariantMinimums = new Map(), fastSweep = false,
} = {}, {
  api = globalThis.chrome, storage = api?.storage?.local, now = Date.now, pause = waitForTemu,
} = {}) {
  const account = normalizeShopName(expectedAccount);
  let preferPageSize = requestedPageSize ?? 500;
  if (!isVerifiedTemuShop(account) || !Number.isInteger(tabId)) throw Error("全店盘点必须核实 Temu 店铺和商品列表。");
  if (preferPageSize !== "auto" && !supportedPageSizes.includes(preferPageSize)) throw Error("Temu 商品列表每页数量无效。");
  const startedAt = now();
  let inventoryTab = tabId;
  let temporaryTab;
  const context = { byKey: new Map(), bySku: new Set(), spus: new Set(), skcs: new Set(),
    view: new Set(), viewRows: new Map() };
  const pageObservations = [];
  const issues = [];
  let current, lastRead, pages = 0, total = null, pageSize = null, expectedScope, liveCount = null;
  let lastScannedNumber, requestedPage;
  let expandedViewport = false;
  let nativeViewportHeight;
  let expansionFallbackPage;
  let stage = "initial";
  let waitedForLargePage = false, triedLargeRefresh = false, triedPageRefresh = false;
  let previousPageSize = 20;
  let pageSizeReason, rejectedSize;
  const heavyPages = preferPageSize === 500 || preferPageSize === "auto";
  const readWait = recoverPages ? fullReadWaitMs : heavyPages ? 60_000 : 9000;
  const inventoryScope = activeOnly ? "active" : "all";
  const inScope = value => activeOnly ? value.liveScope === true : value.allScope === true;
  async function tabOperation(activity, run) {
    try { return await run(); }
    catch (error) {
      signal?.throwIfAborted();
      throw browserReadError(error, activity);
    }
  }
  const readTabState = id => tabOperation("读取商品标签页", () => api.tabs.get(id));
  const openProductList = id => tabOperation("打开商品列表", () => api.tabs.update(id, { url: productListUrl(sellerOrigin) }));
  async function waitForNavigation() {
    const deadline = now() + (recoverPages ? fullReadWaitMs : heavyPages ? 25_000 : 10_000);
    do {
      signal?.throwIfAborted();
      const tab = await readTabState(inventoryTab);
      if (!tab.pendingUrl && tab.status !== "loading" && scopedUrl(tab.url)) return;
      await pause(signal, 140);
    } while (now() < deadline);
    throw inventoryReadError("Temu 商品列表尚未打开，请检查浏览器的登录和站点权限。", "inventory-wait-timeout");
  }
  async function inspect(...args) {
    // Only retry a command that the page explicitly did not start. Recheck tab,
    // shop, scope and page key on each pass while the alert fades out.
    for (let attempt = 0; ; attempt++) {
      const value = await inspectOnce(...args);
      if (!value.retryBeforeAction || attempt >= 8) return value;
      await pause(signal, 150);
    }
  }
  async function inspectOnce(action, expectedPageKey, scrollTop, pageSizeChoice, targetPage, extraArgs) {
    signal?.throwIfAborted();
    const tab = await readTabState(inventoryTab);
    const scope = scopedUrl(tab.pendingUrl || tab.url);
    if (!scope) throw Error("Temu 商品列表跳转，请核对当前登录店铺。");
    if (tab.pendingUrl || tab.status === "loading") return { ok: false, code: "loading" };
    if (expectedScope && scope !== expectedScope) throw Error("盘点期间商品列表的筛选范围发生变化。");
    let result;
    let abortRead;
    try {
      const read = api.scripting.executeScript({
        target: { tabId: inventoryTab, frameIds: [0] }, world: "ISOLATED", func: operateTemuSellerData,
        args: [{ kind: "products", expectedUrl: tab.url, inventoryAccount: account, inventoryScope, action, expectedPageKey,
          scrollTop, pageSizeChoice, targetPage, inventoryDiagnostics: maxPages === 1, ...extraArgs }],
      });
      [result] = signal ? await Promise.race([read, new Promise((_, reject) => {
        abortRead = () => reject(signal.reason);
        if (signal.aborted) abortRead();
        else signal.addEventListener("abort", abortRead, { once: true });
      })]) : await read;
    } catch (error) {
      signal?.throwIfAborted();
      // Chrome can replace the main document while the pager is hydrating.
      // Re-read the new document, with the same account and scope assertions.
      if (/Frame with ID 0 was removed|No frame with id 0|frame was detached/iu.test(error?.message || "") &&
        ["read", "inventory-scroll"].includes(action)) return { ok: false, code: "loading" };
      throw browserReadError(error, "执行商品列表操作");
    } finally {
      if (abortRead) signal.removeEventListener("abort", abortRead);
    }
    signal?.throwIfAborted();
    if (result?.frameId !== 0 || !result.result)
      throw inventoryReadError("Chrome 未返回商品列表数据。", "inventory-browser-interrupted");
    const value = result.result;
    if (["shop-changed", "page-changed", "login-required"].includes(value.code)) throw Error(value.error);
    if (value.ok && inScope(value)) expectedScope ||= scope;
    return value;
  }

  async function waitFor(readable, timeout = readWait, scopeMatches = inScope, onUnusable, activity) {
    const started = now();
    const expires = started + timeout;
    let next;
    do {
      next = await inspect("read");
      lastRead = next;
      if (next.ok && scopeMatches(next) && !next.warnings.length) {
        if (readable(next)) return next;
      } else onUnusable?.(next);
      await pause(signal, fastSweep && !heavyPages
        ? (now() - started < 3000 ? 60 : now() - started < 10_000 ? 150 : 400)
        : recoverPages ? now() - started < 5000 ? 150 : 600 : heavyPages ? 150 : 75);
    } while (now() < expires);
    if (recoverPages && (!next?.ok || scopeMatches(next))) {
      const operation = activity || ({ initial: "打开商品列表", size: "更新每页条数", scan: "读取商品表格", "next-page": "翻页" })[stage];
      const observed = next?.ok ? `当前第 ${next.page ?? "未知"} 页，每页 ${next.size ?? "未知"} 条，已挂载 ${next.records?.length ?? 0} 行`
        : next?.code === "loading" ? "页面仍在加载" : "未读到可核对的商品表格";
      const scrollPosition = next?.scroll ? `，滚动位置 ${Math.round(next.scroll.top)} / ${Math.round(next.scroll.end)}` : "";
      throw inventoryReadError(`等待 Temu ${operation}超时（${observed}${scrollPosition}）。`, "inventory-wait-timeout");
    }
    throw Error(next?.error || (!scopeMatches(next || {})
      ? `未能核实商品列表处于${activeOnly ? "在售" : "全部商品"}范围。`
      : "等待 Temu 更新商品列表时超时。"));
  }

  function verifySnapshot(snapshot) {
    const scopeCount = activeOnly ? snapshot.liveCount : snapshot.allCount;
    if (scopeCount != null && scopeCount !== total ||
        snapshot.total != null && snapshot.total !== total ||
        snapshot.size != null && pageSize != null && snapshot.size !== pageSize ||
        snapshot.liveCount != null && liveCount != null && snapshot.liveCount !== liveCount) {
      throw Error(`盘点期间商品总数、在售数或每页数量发生变化（预期 ${total}/${liveCount ?? "待核实"}/${pageSize ?? "待核实"}，实际 ${snapshot.total}/${snapshot.liveCount}/${snapshot.size}）。`);
    }
    pageSize ??= snapshot.size;
    liveCount ??= snapshot.liveCount;
  }

  async function stableFirst(matches, previous) {
    let fingerprint, stableSince;
    return waitFor(page => {
      if (!matches(page)) {
        fingerprint = undefined;
        return false;
      }
      const readback = JSON.stringify([page.total, page.allCount, page.liveCount, page.size,
        page.page, page.recordsKey, page.scroll?.end, page.scroll?.height, page.more]);
      if (readback !== fingerprint) {
        fingerprint = readback;
        stableSince = now();
      }
      // The footer can show 500 while the previous smaller page is still
      // mounted. Give its unchanged rows and scroll geometry time to refresh.
      const oldPageStillVisible = page.size === 500 && previous?.size < Math.min(page.size, page.total) &&
        page.recordsKey === previous.recordsKey && page.scroll?.end === previous.scroll?.end &&
        page.scroll?.height === previous.scroll?.height && page.records.length <= previous.size;
      return now() - stableSince >= (oldPageStillVisible ? 8000 : fastSweep && !heavyPages && page.total > 0 ? 350 : 1250);
    }, recoverPages ? readWait : heavyPages ? 60_000 : 12_500, inScope, () => { fingerprint = undefined; });
  }

  const firstPage = page => (page.page === 1 || page.page === null) && page.tableFound && Number.isSafeInteger(page.total) &&
    (page.total > 0 && page.records.length > 0 || page.confirmedEmpty && !page.more);

  async function readFirstPage() {
    if (activeOnly) {
      const allowedScope = page => inScope(page) || page.allScope === true && page.selectedAll === true;
      // Empty shops may have neither a page size nor an operable On Sale tab.
      // Keep polling All while the initial zero counters can still hydrate.
      let emptySince;
      const resetEmpty = () => { emptySince = undefined; };
      const ready = page => {
        if (firstPage(page) && page.confirmedEmpty && page.total === 0 && page.liveCount === 0 &&
            page.allCount === 0 && page.selectedAll && !page.records.length) {
          emptySince ??= now();
          return now() - emptySince >= 1250;
        }
        resetEmpty();
        return firstPage(page) && Number.isSafeInteger(page.liveCount) &&
          (inScope(page) || Number.isSafeInteger(page.size) && page.size > 0 &&
            (page.allCount == null || page.allCount === page.total));
      };
      const deadline = now() + (recoverPages ? readWait : heavyPages ? 60_000 : 12_500);
      let initial = await waitFor(ready, deadline - now(), allowedScope, resetEmpty);
      if (emptySince !== undefined) return initial;
      if (!inScope(initial)) {
        await paceNavigation?.();
        for (;;) {
          const opened = await inspect("inventory-live", initial.pageKey);
          if (opened.ok) break;
          // These outcomes are emitted before clicking. An ambiguous browser
          // error must not retry a status change that might have been applied.
          if (!["loading", "scope-changed"].includes(opened.code) || now() >= deadline)
            throw Error(opened.error || "未能切换到 Temu 在售商品页签。");
          await pause(signal, 150);
          initial = await waitFor(ready, deadline - now(), allowedScope, resetEmpty);
          if (emptySince !== undefined) return initial;
          if (inScope(initial)) break;
        }
      }
    }
    return stableFirst(firstPage);
  }

  async function choosePageSize(size) {
    if (current.size === size) return true;
    await paceNavigation?.();
    const previous = current;
    const previousSize = previous.size;
    stage = "size";
    let opening = await inspect("inventory-size", current.pageKey, null, size);
    if (size === 500 && opening.code === "loading") {
      current = await stableFirst(page => firstPage(page) && page.size === previousSize);
      opening = await inspect("inventory-size", current.pageKey, null, size);
    }
    if (!opening.ok) return false;
    const start = now();
    let choice;
    do {
      await pause(signal, 100);
      choice = await inspect("inventory-size-option", current.pageKey, null, size);
    } while (!choice.ok && now() - start < (size === 500 && choice.code === "loading" ? 60_000 : 900));
    if (!choice.ok) return false;
    try {
      current = await stableFirst(page => firstPage(page) && page.size === size, previous);
    } catch (error) {
      // Some stores show the native option without changing the effective page
      // size. Only downgrade after the same scope and previous size read back.
      signal?.throwIfAborted();
      if (error.code !== "inventory-wait-timeout" && error.message !== "等待 Temu 更新商品列表时超时。" ||
          !lastRead?.ok || !inScope(lastRead) ||
          !firstPage(lastRead) || lastRead.total !== current.total ||
          lastRead.size !== previousSize || lastRead.warnings.length) throw error;
      rejectedSize = size;
      current = lastRead;
      return false;
    }
    if (previousSize && previousSize < size) previousPageSize = previousSize;
    return current.size === size;
  }

  async function chooseFallbackPageSize(maximum) {
    const sizes = supportedPageSizes.filter(size => size < maximum && (!current.size || size >= current.size));
    for (const size of sizes) if (await choosePageSize(size)) return true;
    return current.size > 0 && current.size < maximum;
  }

  async function reopenAtSmallSize() {
    if (singleTab) {
      await openProductList(inventoryTab);
      expectedScope = undefined;
      await waitForNavigation();
      current = await readFirstPage();
      return current.size === 20 || choosePageSize(20);
    }
    if (temporaryTab || typeof api.tabs.create !== "function") return false;
    signal?.throwIfAborted();
    const source = await readTabState(tabId);
    const fresh = await tabOperation("打开商品标签页", () => api.tabs.create({ url: productListUrl(sellerOrigin), active: false,
      ...(Number.isInteger(source.windowId) && { windowId: source.windowId }) }));
    if (!Number.isInteger(fresh?.id)) return false;
    temporaryTab = inventoryTab = fresh.id;
    expectedScope = undefined;
    await waitForNavigation();
    current = await readFirstPage();
    return current.size === 20 || choosePageSize(20);
  }

  async function turnPage(action, requiredPage, priorRows = context.viewRows) {
    stage = "next-page";
    await paceNavigation?.();
    const advance = await inspect(action, current.pageKey, undefined, undefined, requiredPage);
    if (!advance.ok) throw inventoryReadError(recoverPages
      ? `前往 Temu 商品第 ${requiredPage} 页失败。${advance.error || ""}`
      : advance.error || "Temu 商品列表未成功翻页。", advance.code);
    const landedPage = action === "inventory-seek" ? advance.page : requiredPage;
    if (!Number.isSafeInteger(landedPage) || landedPage <= 0 || landedPage === current.page)
      throw Error("Temu 翻页没有返回可核对的目标页码。");
    const priorGroups = new Set([...priorRows.values()].map(row => JSON.stringify([row.id, row.skcId])));
    let fingerprint, stableSince;
    return waitFor(page => {
      const rows = page.page === landedPage && pageRows(page.records);
      if (!rows?.size || ![...rows.keys()].some(key => !priorRows.has(key))) {
        fingerprint = undefined;
        return false;
      }
      const groupOverlap = [...rows.values()].some(row => priorGroups.has(JSON.stringify([row.id, row.skcId])));
      if (groupOverlap && page.expectedSkcs != null) {
        fingerprint = undefined;
        return false;
      }
      const observed = JSON.stringify([...rows.keys()].sort());
      if (observed !== fingerprint) {
        fingerprint = observed;
        stableSince = now();
      }
      // The page number may update before its data is replaced. Fresh logical
      // rows prove navigation, even if one product is split across pages.
      return now() - stableSince >= (heavyPages ? 850 : groupOverlap ? 650 : fastSweep ? 120 : 300);
    }, undefined, inScope, () => { fingerprint = undefined; }, `切换到商品第 ${landedPage} 页`);
  }

  async function seekPage(pageNumber) {
    while (current.page !== pageNumber) {
      const previous = current.page;
      if (!Number.isSafeInteger(previous) || previous <= 0) throw Error("未找到可核对的当前页码。");
      const forward = pageNumber > previous;
      const action = forward && pageNumber === previous + 1 ? "inventory-next" : "inventory-seek";
      const priorRows = previous === lastScannedNumber ? context.viewRows : pageRows(current.records);
      current = await turnPage(action, pageNumber, priorRows);
      if (forward ? current.page <= previous || current.page > pageNumber : current.page >= previous || current.page < pageNumber)
        throw Error("Temu 商品列表跳转方向或页码发生变化。");
      verifySnapshot(current);
    }
  }

  async function scrollTo(value, fastRead = false) {
    const unchanged = current;
    const matchesPage = page => page.page === unchanged.page && page.total === unchanged.total &&
      page.size === unchanged.size && page.tableFound && (page.records.length || page.confirmedEmpty);
    let result = await inspect("inventory-scroll", unchanged.pageKey, value);
    if (!result.ok && ["loading", "pager-changed"].includes(result.code)) {
      const fresh = await waitFor(matchesPage, recoverPages ? readWait : heavyPages ? 60_000 : 1800,
        inScope, undefined, `读取商品第 ${unchanged.page ?? 1} 页滚动位置`);
      const target = Math.min(value, fresh.scroll?.end ?? 0);
      if (Math.abs((fresh.scroll?.top ?? 0) - target) <= 2) return fresh;
      result = await inspect("inventory-scroll", fresh.pageKey, target);
    }
    if (!result.ok) throw inventoryReadError(result.error || "未能滚动商品列表。", result.code);
    const target = Number.isFinite(result.top) ? result.top : value;
    const movedAt = now();
    await pause(signal, fastRead ? 40 : 80);
    let reloaded = false;
    return waitFor(page => {
      if (!matchesPage(page)) return false;
      const top = page.scroll?.top ?? 0;
      if (pageSize === 500 && reloaded && target > 2 && top <= 2) return true;
      // Allow static bodies to return the same rows, but give virtualizers time to render first.
      const updated = fastRead ? top > (unchanged.scroll?.top ?? 0) + 2 &&
        page.recordsKey && page.recordsKey !== unchanged.recordsKey : page.pageKey !== unchanged.pageKey;
      return Math.abs(top - Math.min(target, page.scroll?.end ?? 0)) <= 2 &&
        (updated || now() - movedAt >= 220);
    }, undefined, inScope, page => { reloaded ||= page.code === "loading"; },
    `滚动商品第 ${unchanged.page ?? 1} 页到位置 ${Math.round(target)}`);
  }

  try {
    signal?.throwIfAborted();
    if (!reuseCurrent) {
      await paceNavigation?.();
      await openProductList(tabId);
    }
    await waitForNavigation();
    current = await readFirstPage();
    if (!baseline && activeOnly && current.confirmedEmpty && current.total === 0 && current.liveCount === 0 &&
        !current.records.length && !current.more) {
      const { ordered, ...counts } = combineInventoryPages(new Map(), 0, 0, true);
      return { account, startedAt, scannedAt: now(), pages: 1, total: 0, pageSize: current.size,
        liveCount: 0, ...counts, confirmedEmpty: true, issues };
    }
    if (preferPageSize === "auto") preferPageSize = current.total > 20 ? 500 : 20;
    if (current.total > 0 && current.size !== preferPageSize) {
      let selected = await choosePageSize(preferPageSize);
      if (!selected && requestedPageSize === 500 && rejectedSize !== 500) {
        current = await stableFirst(firstPage);
        selected = await choosePageSize(500);
      }
      if (!selected && preferPageSize === 500 && (requestedPageSize === 500 || rejectedSize === 500))
        throw Error("未能核实 Temu 每页 500 条已生效，请重试读取商品列表。");
      if (!selected && strictPageSize) throw Error(`未能核实 Temu 每页 ${preferPageSize} 条已生效。`);
      if (!selected && preferPageSize === 20 && !await reopenAtSmallSize())
        throw Error("没有核实到可用的每页 20 条选项。");
      if (!selected && preferPageSize > 20) {
        pageSizeReason = rejectedSize === preferPageSize ? "size-not-applied" : "size-option-unavailable";
        await chooseFallbackPageSize(preferPageSize);
      }
    }
    total = current.total;
    pageSize = current.size;
    liveCount = current.liveCount;
    if (baseline && (total !== baseline.total || pageSize !== baseline.pageSize ||
        liveCount != null && baseline.liveCount != null && liveCount !== baseline.liveCount))
      throw Error("并发标签页的商品总数、在售数或每页条数与主标签页不同。");
    await onStartInventoryPages?.({ total, pageSize, tabId: inventoryTab });
    if (initialEndpoint && current.page !== initialEndpoint) await seekPage(initialEndpoint);
    let number = nextTarget ? nextTarget() : 1;
    let hiddenVariantRows = 0;
    let slowPages = 0;
    let heapPressure = 0;
    const canRecycle = fastSweep && recoverPages && typeof api.tabs.create === "function";

    async function replaceWorkerTab() {
      signal?.throwIfAborted();
      const prevTabId = inventoryTab;
      const source = await readTabState(prevTabId);
      const fresh = await tabOperation("重建商品标签页以释放内存", () => api.tabs.create({
        url: productListUrl(sellerOrigin), active: true,
        ...(Number.isInteger(source.windowId) && { windowId: source.windowId }),
      }));
      if (!Number.isInteger(fresh?.id)) return false;
      const oldTemp = temporaryTab;
      temporaryTab = inventoryTab = fresh.id;
      expectedScope = undefined;
      expandedViewport = false;
      nativeViewportHeight = undefined;
      // Tear down the old renderer process to free Temu SPA memory while keeping caller's tabId valid.
      if (oldTemp && oldTemp !== tabId) {
        await api.tabs.remove(oldTemp).catch(() => {});
      } else if (prevTabId === tabId) {
        await api.tabs.update(tabId, { url: "about:blank" }).catch(() => {});
      }
      return true;
    }

    async function recycleWorkerTab() {
      if (singleTab) {
        await openProductList(inventoryTab);
        expectedScope = undefined;
        expandedViewport = false;
        nativeViewportHeight = undefined;
      } else if (!await replaceWorkerTab()) return false;
      await waitForNavigation();
      current = await readFirstPage();
      if (current.total > 0 && current.size !== pageSize) {
        const selected = await choosePageSize(pageSize);
        if (!selected) throw inventoryReadError(`重建标签页后未能核实每页 ${pageSize} 条。`, "inventory-wait-timeout");
      }
      verifySnapshot(current);
      slowPages = 0; heapPressure = 0;
      return true;
    }

    while (number != null) {
      const pageStart = now();
      const stats = { recycled: false, steps: 0, expandedClicks: 0, backtracks: 0, parseMs: 0, expandMs: 0,
        loadingMs: 0, peakHeapMiB: 0, fallback: false };
      if (canRecycle && (heapPressure >= 2 || slowPages >= 2)) {
        stats.recycled = true;
        await recycleWorkerTab();
        if (initialEndpoint && number !== 1 && Math.abs(initialEndpoint - number) < Math.abs(1 - number)) {
          await seekPage(initialEndpoint);
        }
      }
      requestedPage = number;
      if (number !== 1 || current.page != null && current.page !== 1) await seekPage(number);
      stage = "scan";
      const scanStart = now();
      verifySnapshot(current);
      pages++;
      context.view.clear();
      context.viewRows.clear();
      const previouslyVerified = context.byKey.size;
      const onExpectedPage = page => page.page === number || page.page === null && number === 1 &&
        !page.more && page.total <= page.size;
      if (current.page !== number && (current.more || number > 1)) throw Error("无法通过页码核实本页覆盖。");
      const useInPageSweep = fastSweep && current.tableFound && (current.scroll || current.hiddenVariantRows > 0 || !current.fullyRendered);
      // Group more variant controls into each DOM pass, with a bounded
      // viewport on the owned worker instead of mounting the entire catalog.
      const groupedSweep = useInPageSweep && streamPages && recoverPages && [100, 200].includes(pageSize);
      if (accelerateViewport && (!useInPageSweep || groupedSweep) && expansionFallbackPage !== number && (pageSize !== 500 || streamPages && recoverPages) &&
          current.scroll && !current.fullyRendered && current.expectedSkcs >= 20) {
        const before = current;
        const resized = await inspect("inventory-viewport", before.pageKey, undefined, undefined, undefined,
          groupedSweep ? { groupedSweep: true } : undefined);
        if (resized.ok && resized.applied) {
          expandedViewport = true;
          nativeViewportHeight = before.scroll.height;
          try {
            current = await waitFor(page => page.page === before.page && page.total === before.total &&
              page.size === before.size && page.tableFound && page.records.length > 0 &&
              (page.fullyRendered || page.recordsKey !== before.recordsKey || !page.scroll), 2500);
          } catch {
            signal?.throwIfAborted();
            if (lastRead?.ok && inScope(lastRead) && lastRead.page === before.page && lastRead.records.length > 0)
              current = lastRead;
          }
          if (!current.scroll && !current.fullyRendered && pageRows(current.records).size &&
              new Set(inventoryRows(current.records).map(row => row.skcId).filter(Boolean)).size < current.expectedSkcs) {
            await inspect("inventory-viewport-reset");
            expandedViewport = false;
            nativeViewportHeight = undefined;
            current = await waitFor(page => page.page === before.page && page.total === before.total &&
              page.size === before.size && page.records.length > 0 && (page.scroll || page.fullyRendered), 2500);
          }
          verifySnapshot(current);
        }
      }
      if (current.scroll?.top > 2) {
        current = await scrollTo(0);
        verifySnapshot(current);
      }
      const verifyNativeVariants = activeOnly && recoverPages && expandVariants && [100, 200, 500].includes(pageSize);
      const mustExpandAll = streamPages || verifyNativeVariants;
      const verifiedVariantGroups = new Set();
      const verifiedVariantIds = new Map();
      function observeVariantProof(page, verified = false) {
        if (!verifyNativeVariants) return;
        for (const { skcId, minimum, complete } of page.variantCoverage || []) {
          if (typeof skcId !== "string" || !digits.test(skcId) || !Number.isSafeInteger(minimum) || minimum < 1) continue;
          observedVariantMinimums.set(skcId, Math.max(minimum, observedVariantMinimums.get(skcId) || 0));
          if (verified && complete === true) verifiedVariantGroups.add(skcId);
        }
      }
      function unverifiedVariantGroups() {
        if (!verifyNativeVariants) return 0;
        let unverified = 0;
        for (const skcId of context.view) {
          if (!verifiedVariantGroups.has(skcId) ||
              (verifiedVariantIds.get(skcId)?.size || 0) < observedVariantMinimums.get(skcId)) unverified++;
        }
        return unverified;
      }
      let canFastScroll = streamPages && verifyNativeVariants;
      async function expandCurrent() {
        if (!expandVariants || !current.hiddenVariantRows) return;
        const deadline = now() + readWait;
        const changes = new Set();
        const fingerprint = page => JSON.stringify([page.hiddenVariantRows, page.expandableGroupCount,
          page.recordsKey, page.scroll?.top, page.scroll?.end]);
        const activity = `展开商品第 ${number} 页规格`;
        function remaining() {
          if (!mustExpandAll) return readWait;
          const timeLeft = deadline - now();
          if (timeLeft <= 0)
            throw inventoryReadError(`等待 Temu ${activity}超时（仍有 ${current.hiddenVariantRows} 条规格未展开）。`,
              "inventory-wait-timeout");
          return timeLeft;
        }
        let stableZero;
        function settled(page) {
          if (page.hiddenVariantRows !== 0) {
            stableZero = undefined;
            return false;
          }
          const next = fingerprint(page);
          if (stableZero?.key !== next) stableZero = { key: next, at: now() };
          return now() - stableZero.at >= 250;
        }
        const shouldRetry = result => !result.ok && ["loading", "pager-changed"].includes(result.code);
        async function attemptExpansion() {
          remaining();
          const state = mustExpandAll && fingerprint(current);
          if (state && changes.has(state))
            throw inventoryReadError(`等待 Temu ${activity}超时（规格控件重复出现）。`, "inventory-wait-timeout");
          const result = await inspect("inventory-expand", current.pageKey);
          if (state && result.ok && result.expandedGroups) changes.add(state);
          return result;
        }
        async function retryExpansion(result) {
          const retryUntil = now() + Math.min(8000, remaining());
          const samePageAndScope = page => {
            if (!inScope(page)) throw Error("展开规格期间 Temu 商品列表的筛选范围发生变化。");
            if (!onExpectedPage(page)) throw Error("展开规格期间 Temu 商品列表页码发生变化。");
            verifySnapshot(page);
            return page.total === total && page.size === pageSize;
          };
          for (let retry = 0; retry < 4 && shouldRetry(result); retry++) {
            const timeLeft = retryUntil - now();
            if (timeLeft <= 0) break;
            let stable;
            const reset = () => { stable = undefined; stableZero = undefined; };
            current = await waitFor(page => {
              if (!page.tableFound || !page.records.length || !page.pageKey) {
                reset();
                return false;
              }
              observeVariantProof(page);
              if (!page.hiddenVariantRows) {
                stable = undefined;
                return settled(page);
              }
              stableZero = undefined;
              const key = fingerprint(page);
              if (stable?.key !== key) stable = { key, at: now() };
              return now() - stable.at >= 150;
            }, timeLeft, samePageAndScope, reset, activity);
            if (!current.hiddenVariantRows || now() >= retryUntil) return result;
            result = await attemptExpansion();
          }
          return result;
        }
        while (expandVariants && current.hiddenVariantRows) {
          let expansion = await attemptExpansion();
          if (shouldRetry(expansion)) {
            if (mustExpandAll && recoverPages) expansion = await retryExpansion(expansion);
            else {
              current = await waitFor(page => onExpectedPage(page) && page.records.length > 0 &&
                (!mustExpandAll || page.hiddenVariantRows > 0 || settled(page)), remaining(), inScope, undefined, activity);
              if (current.hiddenVariantRows) expansion = await attemptExpansion();
            }
            if (!current.hiddenVariantRows) return;
          }
          if (!expansion.ok || !expansion.expandedGroups)
            throw inventoryReadError(expansion.error || "未能展开全部商品规格。", expansion.code || "expansion-control");
          const prior = current;
          const previous = mustExpandAll && fingerprint(prior);
          // A fully accounted-for expansion can advance on the first readback.
          // If virtualization replaces any group, retain the stable-read fallback.
          const pendingGroups = verifyNativeVariants && prior.variantCoverage?.filter(group => !group.complete);
          const confirmedExpansion = page => {
            if (!pendingGroups?.length || page.hiddenVariantRows !== 0 || page.unresolvedVariantDisclosures !== 0) return false;
            const counts = new Map(page.variantCoverage?.filter(group => group.complete)
              .map(group => [group.skcId, group.minimum]));
            return pendingGroups.every(group => counts.get(group.skcId) >= group.minimum);
          };
          current = await waitFor(page => {
            if (!onExpectedPage(page) || !page.records.length) return false;
            verifySnapshot(page);
            observeVariantProof(page);
            if (!mustExpandAll) return page.hiddenVariantRows < prior.hiddenVariantRows || page.recordsKey !== prior.recordsKey;
            if (confirmedExpansion(page) || settled(page)) return true;
            // Virtual reflow may mount different collapsed groups as earlier ones expand.
            // These intermediate viewports are never appended to the page.
            return page.hiddenVariantRows > 0 && fingerprint(page) !== previous;
          }, remaining(), inScope, undefined, activity);
          verifySnapshot(current);
          if (!mustExpandAll) return;
        }
      }
      async function verifyViewport(previous, exactPageTotal) {
        verifySnapshot(current);
        if (!onExpectedPage(current)) throw Error("采集期间商品列表页码发生变化。");
        observeVariantProof(current);
        await expandCurrent();
        if (verifyNativeVariants && current.unresolvedVariantDisclosures !== 0)
          throw inventoryReadError(`第 ${number} 页仍有无法核对归属的 SKU 展开控件。`, "inventory-variant-disclosure");
        const rows = appendViewport(context, current.records, previous, activeOnly, exactPageTotal, activeOnly && recoverPages);
        observeVariantProof(current, true);
        if (verifyNativeVariants) {
          for (const { skcId, skuId } of rows.values()) {
            if (!skuId) continue;
            let ids = verifiedVariantIds.get(skcId);
            if (!ids) verifiedVariantIds.set(skcId, ids = new Set());
            ids.add(skuId);
          }
        }
        if (onVerifiedSkcs) {
          const skcs = new Set(Array.from(rows.values(), row => row.skcId));
          await onVerifiedSkcs({ skcs, page: number, tabId: inventoryTab, total, pageSize });
        }
        return rows;
      }

      async function readViewport(previous, exactPageTotal, previousTop, requireOverlap = false) {
        const append = anchor => verifyViewport(anchor, exactPageTotal && !requireOverlap);
        const canRecover = failure => ["inventory-orphan-sku", "inventory-variant-disclosure"].includes(failure.code) ||
          requireOverlap && failure.code === "inventory-scroll-overlap";
        try { return await append(previous); }
        catch (error) {
          if (!activeOnly || !recoverPages || !canRecover(error)) throw error;
          if (requireOverlap) canFastScroll = false;

          const failureTop = current.scroll?.top;
          const originalLayout = page => onExpectedPage(page) && page.tableFound && page.records.length > 0;
          const refresh = () => waitFor(originalLayout, undefined, inScope, undefined, `核对商品第 ${number} 页规格归属`);
          const verifyRecovery = async (anchor = previous) => {
            try { return await append(anchor); }
            catch (failure) { if (!canRecover(failure)) throw failure; }
          };

          // A row group can repaint after its SKU rows have already moved into view.
          await pause(signal, 250);
          current = await refresh();
          let verified = await verifyRecovery();
          if (verified) return verified;

          if (Number.isFinite(previousTop) && Number.isFinite(failureTop)) {
            const distance = failureTop - previousTop;
            for (const fraction of [0.5, 0.25, 0.125]) {
              const offset = Math.floor(distance * fraction);
              if (offset <= 2) break;
              current = await scrollTo(previousTop + offset);
              if ((current.scroll?.top ?? 0) <= previousTop + 2) continue;
              verified = await verifyRecovery();
              if (verified) return verified;
            }
          }

          if (expandedViewport) {
            await inspect("inventory-viewport-reset");
            expandedViewport = false;
            nativeViewportHeight = undefined;
            expansionFallbackPage = number;
            current = await refresh();
            if (current.scroll?.top > 2) current = await scrollTo(0);
            return verifyViewport(undefined, exactPageTotal);
          }
          throw error;
        }
      }

      const remaining = pageSize ? Math.min(pageSize, total - (number - 1) * pageSize) : 0;
      const exactNativePage = current.expectedSkcs != null && supportedPageSizes.includes(pageSize);
      const largePage = pageSize === 500;
      const foundPageGroups = () => remaining > 0 && (largePage && current.expectedSkcs == null
        ? Math.max(context.view.size, context.viewRows.size) : context.view.size) >= remaining;
      const hasCompleteCoverage = () => foundPageGroups() && unverifiedVariantGroups() === 0;
      let pageHidden = 0;
      let sweptComplete = false;
      if (useInPageSweep) {
        let resumeTop = null;
        let loadRetries = 0;
        for (let sweepRound = 0; sweepRound < 12; sweepRound++) {
          const completedSkcIds = verifyNativeVariants ? [...verifiedVariantGroups] : [...context.view];
          const swept = await inspect("inventory-sweep", current.pageKey, undefined, undefined, undefined, {
            expandVariants, sweepBudgetMs: 15_000, resumeTop, completedSkcIds,
          });
          if (swept?.code === "loading" && loadRetries < 6) {
            loadRetries += 1;
            current = await waitFor(
              page => onExpectedPage(page) && page.tableFound && page.records.length > 0,
              20_000,
              inScope,
              undefined,
              `等待商品第 ${number} 页列表加载完成`,
            );
            verifySnapshot(current);
            sweepRound -= 1;
            continue;
          }
          if (!swept?.ok || swept.swept !== true) break;
          const measured = swept.sweepStats || {};
          for (const key of ["steps", "expandedClicks", "backtracks", "parseMs", "expandMs", "loadingMs"])
            stats[key] += Math.round(measured[key] || 0);
          stats.peakHeapMiB = Math.max(stats.peakHeapMiB, measured.peakHeapMiB || 0);
          stats.endHeapMiB = measured.endHeapMiB || 0;
          stats.heapLimitMiB = measured.heapLimitMiB || 0;
          stats.gapPass ||= measured.didGapPass;
          verifySnapshot(swept);
          if (!onExpectedPage(swept)) throw Error("采集期间商品列表页码发生变化。");
          observeVariantProof(swept);
          if (swept.records?.length) {
            const rows = appendViewport(context, swept.records, undefined, activeOnly, true, activeOnly && recoverPages);
            observeVariantProof(swept, true);
            if (verifyNativeVariants) {
              for (const { skcId, skuId } of rows.values()) {
                if (!skuId) continue;
                let ids = verifiedVariantIds.get(skcId);
                if (!ids) verifiedVariantIds.set(skcId, ids = new Set());
                ids.add(skuId);
              }
            }
            if (onVerifiedSkcs) {
              const skcs = new Set(Array.from(rows.values(), row => row.skcId));
              await onVerifiedSkcs({ skcs, page: number, tabId: inventoryTab, total, pageSize });
            }
          }
          current = swept;
          pageHidden = Math.max(pageHidden, swept.hiddenVariantRows || 0);
          if (swept.partialSweep && !swept.incompleteSweep) {
            resumeTop = swept.resumeTop;
            continue;
          }
          sweptComplete = !swept.incompleteSweep && hasCompleteCoverage() &&
            (!verifyNativeVariants || (swept.unresolvedVariantDisclosures === 0 && (swept.hiddenVariantRows || 0) === 0));
          break;
        }
      }
      if (!sweptComplete) {
      stats.fallback = useInPageSweep;
      if (useInPageSweep && current.scroll?.top > 2) {
        current = await scrollTo(0);
        verifySnapshot(current);
      }
      let previous = await readViewport();
      pageHidden = Math.max(pageHidden, current.hiddenVariantRows || 0);
      async function restoreNativeViewport() {
        const originalHeight = nativeViewportHeight;
        const reset = await inspect("inventory-viewport-reset");
        if (!reset.ok) throw inventoryReadError(reset.error || "未能恢复 Temu 商品列表的可视区域。", "inventory-wait-timeout");
        expandedViewport = false;
        nativeViewportHeight = undefined;
        expansionFallbackPage = number;
        canFastScroll = false;
        current = await waitFor(page => onExpectedPage(page) && page.tableFound && page.records.length > 0 &&
          (page.fullyRendered || page.scroll?.height <= originalHeight + 2), 5000, inScope, undefined,
        `恢复商品第 ${number} 页的原始可视区域`);
        verifySnapshot(current);
        if (current.scroll?.top > 2) current = await scrollTo(0);
        return readViewport(undefined, exactNativePage);
      }
      async function readRemainder(stride) {
        if (current.fullyRendered && unverifiedVariantGroups() === 0 || !expandVariants && foundPageGroups()) return;
        let lastGrowth = now();
        let stalledFrom;
        while (current.scroll || (largePage || verifyNativeVariants) && !hasCompleteCoverage()) {
          const { top = 0, end = 0, height } = current.scroll || {};
          const priorKey = current.recordsKey;
          let requireOverlap = false;
          if ((largePage || recoverPages) && now() - lastGrowth >= (recoverPages ? readWait : 60_000)) break;
          if (!current.scroll || top >= end - 2) {
            if (!(exactNativePage || largePage) || hasCompleteCoverage()) break;
            // Temu extends a virtual table after reaching its provisional bottom.
            // Wait on this particular page for fresh groups or a taller scroll owner.
            const quietMs = recoverPages ? 15_000 : largePage ? 8000 : 1800;
            let quietUntil = now() + quietMs;
            const deadline = lastGrowth + (recoverPages ? readWait : largePage ? 60_000 : 8000);
            let grew = false;
            while (now() < Math.min(deadline, quietUntil) && !grew) {
              await pause(signal, 180);
              const view = await inspect("read");
              if ((largePage || recoverPages) && view.code === "loading") quietUntil = now() + quietMs;
              if (!view.ok || !inScope(view) || view.warnings.length) continue;
              verifySnapshot(view);
              if (!onExpectedPage(view)) throw Error("采集期间商品列表页码发生变化。");
              if (!view.tableFound || !view.records.length) continue;
              grew = (view.scroll?.end ?? 0) > end + 2 ||
                inventoryRows(view.records).some(row => row.skcId && (!context.view.has(row.skcId) ||
                  verifyNativeVariants && row.skuId && !verifiedVariantIds.get(row.skcId)?.has(row.skuId))) ||
                verifyNativeVariants && view.variantCoverage?.some(proof => proof.complete && !verifiedVariantGroups.has(proof.skcId));
              if (grew) current = view;
            }
            if (!grew) break;
          } else {
            // A larger visible viewport gives a wider absolute overlap even at a faster stride.
            const fast = canFastScroll && expandedViewport && current.visibility === "visible" &&
              nativeViewportHeight > 0 && height >= 3 * nativeViewportHeight && stride === 0.75;
            const nextTop = Math.min(end, top + Math.max(2, Math.floor(height * (fast ? 0.9 : stride))));
            current = await scrollTo(nextTop, fast);
            requireOverlap = fast && current.scroll?.top > top + 2;
          }
          const priorRowCount = context.viewRows.size;
          // A large SKC can span an entire viewport. The native page must
          // still contain exactly its verified SKC count at the end.
          previous = await readViewport(previous, exactNativePage, top, requireOverlap);
          if (context.viewRows.size > priorRowCount) {
            lastGrowth = now();
            stalledFrom = undefined;
          } else if (streamPages && verifyNativeVariants && expandedViewport && !hasCompleteCoverage() &&
              height > 0 && current.scroll?.top > top + 2 && priorKey && current.recordsKey === priorKey) {
            stalledFrom ??= top;
            // Moving past an entire viewport without new rows means the expanded virtual list is stale.
            if (current.scroll.top - stalledFrom >= height) {
              previous = await restoreNativeViewport();
              stalledFrom = undefined;
            }
          } else stalledFrom = undefined;
          pageHidden = Math.max(pageHidden, current.hiddenVariantRows || 0);
          if (!expandVariants && foundPageGroups()) break;
        }
      }
      await readRemainder(0.75);
      if (exactNativePage && !hasCompleteCoverage()) {
        if (verifyNativeVariants && expandedViewport) {
          previous = await restoreNativeViewport();
          await readRemainder(0.45);
        } else if (current.scroll?.top > 2) {
          current = await scrollTo(0);
          previous = await readViewport(undefined, true);
          await readRemainder(0.45);
        }
      }
      }
      const firstPageCount = current.expectedSkcs != null ? context.view.size : Math.max(context.view.size, context.viewRows.size);
      if (!strictPageSize && number === 1 && pages === 1 && !baseline && pageSize !== 500 && pageSize > previousPageSize && firstPageCount < Math.min(pageSize, total)) {
        if (!waitedForLargePage) {
          waitedForLargePage = true;
          const earlier = current;
          try {
            current = await waitFor(page => firstPage(page) && page.size === pageSize && page.total === total &&
              (page.more !== earlier.more || page.recordsKey !== earlier.recordsKey || page.scroll?.end !== earlier.scroll?.end), 5000);
          } catch {
            signal?.throwIfAborted();
          }
        } else if (triedLargeRefresh && !triedPageRefresh && current.more) {
          triedPageRefresh = true;
          try {
            current = await turnPage("inventory-next", 2);
            current = await turnPage("inventory-first", 1, pageRows(current.records));
            current = await stableFirst(firstPage);
          } catch {
            signal?.throwIfAborted();
            await openProductList(inventoryTab);
            expectedScope = undefined;
            await waitForNavigation();
            current = await readFirstPage();
          }
        } else {
          const largeSize = pageSize;
          const selected = await choosePageSize(20);
          if (!selected && !await reopenAtSmallSize()) throw Error("未能刷新 Temu 商品列表的每页条数。");
          if (!triedLargeRefresh) {
            triedLargeRefresh = true;
            if (await choosePageSize(largeSize)) waitedForLargePage = false;
            else pageSizeReason = "size-data-unavailable";
          } else {
            await chooseFallbackPageSize(largeSize);
            pageSizeReason = "size-data-unavailable";
          }
        }
        const scopeCount = activeOnly ? current.liveCount : current.allCount;
        if (current.total !== total || scopeCount != null && scopeCount !== total) {
          throw Error("重选每页数量时商品总数变化。");
        }
        // A displayed 500 can be restored from a preference before the list fetches
        // that size. Only retain rows after the verified size change.
        for (const values of Object.values(context)) values.clear();
        pageSize = current.size;
        pages = 0;
        pageObservations.length = 0;
        continue;
      }
      const expected = current.expectedSkcs ?? current.viewportDiagnostic?.expectedSkcs;
      if (expected != null && context.view.size !== expected) {
        throw inventoryReadError(`第 ${number} 页应有 ${expected} 个 SKC，仅核实 ${context.view.size} 个${describeViewport(current.viewportDiagnostic)}。`,
          "inventory-page-coverage");
      }
      if (pageSize === 500 && !foundPageGroups() && expected == null)
        throw Error(`Temu 每页 500 条尚未加载完整（第 ${number} 页）。`);
      const missingVariantProof = unverifiedVariantGroups();
      if (missingVariantProof)
        throw inventoryReadError(`第 ${number} 页有 ${missingVariantProof} 个 SKC 的完整 SKU 数未能核实。`, "inventory-page-coverage");
      lastScannedNumber = number;
      const variantRows = context.viewRows.size;
      hiddenVariantRows += pageHidden;
      pageObservations.push({ page: number, skcCount: context.view.size, variantRows,
        repeatedRows: variantRows - (context.byKey.size - previouslyVerified) });
      stats.scanMs = now() - scanStart;
      stats.navMs = scanStart - pageStart;
      stats.skus = variantRows;
      stats.skcs = context.view.size;
      const stop = await onPage?.({ page: number, rows: [...context.viewRows.values()], total, pageSize, liveCount,
        more: current.more, order: current.order, hiddenVariantRows: pageHidden });
      stats.pageMs = now() - pageStart;
      await onPageProgress?.({ stats, page: number, tabId: inventoryTab, visible: current.visibility === "visible" });
      await onProgress?.({ pages, total, pageSize, productCount: context.spus.size, skcCount: context.skcs.size });
      if (streamPages) {
        // Keep this viewport for the next navigation proof and release older SKU rows.
        context.byKey.clear();
        context.bySku.clear();
        context.spus.clear();
        context.skcs.clear();
      }
      if (stop || pages >= maxPages) break;
      heapPressure = inventoryHeapPressure(stats, heapPressure);
      slowPages = stats.steps >= 20 && (stats.scanMs - stats.loadingMs - stats.expandMs) / stats.steps > 280
        ? slowPages + 1 : 0;
      if (current.more && pageSize && number >= Math.ceil(total / pageSize)) throw Error("平台页数与商品总数不一致。");
      number = nextTarget ? nextTarget() : current.more ? number + 1 : null;
    }
    const products = [...context.byKey.values()];
    const skuCount = context.bySku.size;
    const completeSkuIds = products.every(row => row.skuId);
    if (streamPages || nextTarget || maxPages && pages < Math.max(1, Math.ceil(total / (pageSize || 1)))) {
      if (!nextTarget && pageSize < preferPageSize) issues.push(`Temu 实际按每页 ${pageSize} 条读取，本轮请求 ${preferPageSize} 条。`);
      return { account, startedAt, scannedAt: now(), pages, total, pageSize, liveCount, products,
        productCount: context.spus.size, skcCount: context.skcs.size, skuCount,
        sampled: !nextTarget, partial: true, complete: false, hiddenVariantRows,
        seedReusable: !temporaryTab && current.page === 1, issues };
    }
    if (activeOnly && !products.every(row => row.skuId && row.country))
      throw Error("部分在售商品缺少可核实的 SKU 或经营站点。");
    const unit = context.spus.size === total && context.skcs.size === total ? "spu-or-skc"
      : context.spus.size === total ? "spu" : context.skcs.size === total ? "skc"
      : completeSkuIds && skuCount === total ? "sku"
      : completeSkuIds && products.length === total && products.every(row => row.country) ? "sku-site" : null;
    if (!unit) throw Error(`平台显示 ${total} 条，实际核对了 ${context.spus.size} 个 SPU、${context.skcs.size} 个 SKC、${skuCount} 个 SKU。`);
    const active = products.filter(row => row.listed === true);
    const countKey = unit === "spu" ? row => row.id : unit === "sku" ? row => row.skuId
      : unit === "sku-site" ? sellerRowsKey : row => row.skcId;
    const observedLive = new Set(active.map(countKey)).size;
    if (liveCount != null && liveCount !== observedLive)
      throw Error(`在售页签显示 ${liveCount} 条，已核对的明确在售记录有 ${observedLive} 条。`);
    const snapshot = { account, startedAt, scannedAt: now(), pages, total, pageSize, unit,
      productCount: context.spus.size, skcCount: context.skcs.size, skuCount,
      liveSkuCount: active.filter(row => row.skuId).length, liveCount,
      products, complete: true, hiddenVariantRows, issues,
      ...(pageSize < preferPageSize && { requestedPageSize: preferPageSize, pageSizeReason }) };
    if (snapshot.requestedPageSize) issues.push(pageSizeReason === "size-option-unavailable"
      ? `Temu 当前未能核实每页 ${preferPageSize} 条选项，已按每页 ${pageSize} 条核对全店商品。`
      : pageSizeReason === "size-not-applied"
      ? `Temu 页面未生效每页 ${preferPageSize} 条设置，本轮已按每页 ${pageSize} 条核对全店商品。`
      : `Temu 每页 ${preferPageSize} 条未返回完整的分页数据，本轮已按每页 ${pageSize} 条核对全店商品。`);
    try { if (!activeOnly && saveLegacy) snapshot.cached = await saveComplete(snapshot, storage, signal); }
    catch {
      signal?.throwIfAborted();
      issues.push("本轮已读取完整库存，但浏览器未能保存本机缓存。");
    }
    return snapshot;
  } catch (error) {
    signal?.throwIfAborted();
    const browserFailure = error.code === "inventory-browser-interrupted" || error.code === "inventory-browser-unavailable";
    issues.push(browserFailure && Number.isSafeInteger(requestedPage) ? `第 ${requestedPage} 页：${error.message}` : error.message);
    let diagnostic;
    if (lastRead) {
      const { allScope, selectedAll, tableFound, page, total, allCount, liveCount, size, records, scroll, code } = lastRead;
      diagnostic = { stage, allScope, selectedAll, tableFound, page, requestedPage, total,
        allCount, liveCount, pageSize: size, renderedRows: records?.length, scroll, code, pages: pageObservations };
    }
    return { account, startedAt, scannedAt: now(), pages, total, pageSize,
      productCount: context.spus.size, skcCount: context.skcs.size, skuCount: context.bySku.size,
      products: [...context.byKey.values()], complete: false, issues, ...(diagnostic && { diagnostic }),
      ...(error.code === "inventory-stream-unsupported" && { streamUnsupported: true }),
      ...(recoverPages && { retryableRead: recoverableReadErrors.has(error.code) }) };
  } finally {
    if (expandedViewport) await inspect("inventory-viewport-reset").catch(() => {});
    if (temporaryTab) await tabOperation("关闭商品标签页", () => api.tabs.remove(temporaryTab)).catch(() => {});
  }
}

function combineInventoryPages(pageMap, total, liveCount, activeOnly) {
  const productsByKey = new Map();
  const ordered = [...pageMap.values()].sort((a, b) => a.page - b.page);
  for (const { rows } of ordered) for (const row of rows) {
    const key = sellerRowsKey(row);
    const prior = productsByKey.get(key);
    if (prior && ["listed", "stock", "price", "currency", "category", "sourceSku"].some(field => prior[field] !== row[field]))
      throw Error("并发扫描期间同一 SKU 数据发生变化。");
    if (!prior) productsByKey.set(key, row);
  }
  const products = [...productsByKey.values()];
  const spu = new Set(products.map(row => row.id));
  const skc = new Set(products.map(row => row.skcId));
  const sku = new Set(products.map(row => row.skuId).filter(Boolean));
  const unit = spu.size === total && skc.size === total ? "spu-or-skc" : skc.size === total ? "skc"
    : spu.size === total ? "spu" : sku.size === total && products.every(row => row.skuId) ? "sku"
    : products.length === total && products.every(row => row.skuId && row.country) ? "sku-site" : null;
  const active = products.filter(row => row.listed === true);
  const unitKey = unit === "spu" ? row => row.id : unit === "sku" ? row => row.skuId
    : unit === "sku-site" ? sellerRowsKey : row => row.skcId;
  const liveMatches = liveCount == null || new Set(active.map(unitKey)).size === liveCount;
  const shape = { products, unit, productCount: spu.size, skcCount: skc.size, skuCount: sku.size,
    liveSkuCount: active.filter(row => row.skuId).length, hiddenVariantRows: ordered.reduce((n, page) => n + page.hiddenVariantRows, 0) };
  return { ...shape, complete: Boolean(unit && liveMatches && (!activeOnly || products.every(row => row.skuId && row.country))), ordered };
}

function confirmedCreationOrder(products, unit) {
  const keyOf = unit === "spu" || unit === "spu-or-skc" ? row => row.id : unit === "sku" ? row => row.skuId
    : unit === "sku-site" ? sellerRowsKey : row => row.skcId;
  let previous = "", lastDate = Infinity;
  const seen = new Set();
  const dates = new Map();
  for (const row of products) {
    const key = keyOf(row);
    if (key !== previous) {
      if (seen.has(key)) return false;
      seen.add(key);
      previous = key;
    }
    const date = inventoryCreationTime(row.createdAt);
    if (date === null) continue;
    if (dates.has(key)) {
      if (dates.get(key) !== date) return false;
    } else {
      if (date > lastDate) return false;
      dates.set(key, date);
      lastDate = date;
    }
  }
  return seen.size > 1 && seen.size === dates.size;
}

function matchesCachedPrefix(cached, page, scope, account) {
  if (!cached?.complete || cached.account !== account || cached.scope !== scope ||
      cached.hiddenVariantRows > 0 || !Array.isArray(cached.products) ||
      cached.total !== page.total || (page.liveCount != null && cached.liveCount != null && cached.liveCount !== page.liveCount) ||
      !Array.isArray(page.rows) || !page.rows.length) return false;
  const liveByKey = new Map();
  const liveSkcs = [];
  const seenLiveSkc = new Set();
  for (const row of page.rows) {
    if (scope === "active" && row.listed !== true) return false;
    if (!row.id || !row.skcId || !row.skuId) return false;
    liveByKey.set(sellerRowsKey(row), row);
    if (!seenLiveSkc.has(row.skcId)) {
      seenLiveSkc.add(row.skcId);
      liveSkcs.push(row.skcId);
    }
  }
  if (!liveSkcs.length) return false;
  const cachedPrefix = new Map();
  const cachedSkcs = [];
  const seenCachedSkc = new Set();
  for (const row of cached.products) {
    if (!seenCachedSkc.has(row.skcId)) {
      if (seenCachedSkc.size >= liveSkcs.length) break;
      seenCachedSkc.add(row.skcId);
      cachedSkcs.push(row.skcId);
    }
    if (seenCachedSkc.has(row.skcId)) cachedPrefix.set(sellerRowsKey(row), row);
  }
  if (cachedSkcs.length !== liveSkcs.length || cachedPrefix.size !== liveByKey.size) return false;
  for (let i = 0; i < liveSkcs.length; i++) {
    if (cachedSkcs[i] !== liveSkcs[i]) return false;
  }
  for (const [key, liveRow] of liveByKey) {
    const savedRow = cachedPrefix.get(key);
    if (!savedRow || savedRow.id !== liveRow.id || savedRow.skcId !== liveRow.skcId ||
        savedRow.skuId !== liveRow.skuId || savedRow.listed !== liveRow.listed ||
        savedRow.price !== liveRow.price || savedRow.currency !== liveRow.currency ||
        savedRow.sourceSku !== liveRow.sourceSku || (savedRow.country || "") !== (liveRow.country || "")) {
      return false;
    }
  }
  return true;
}

// A single high-water mark may already have been reclaimed by GC. Keep a
// hard ceiling for small heaps and recycle on sustained end-of-page pressure.
export function inventoryHeapPressure(stats, previous = 0) {
  const hard = Math.min(1536, stats.heapLimitMiB ? stats.heapLimitMiB * 0.50 : Infinity);
  if (stats.peakHeapMiB >= hard) return 2;
  const end = stats.endHeapMiB || stats.peakHeapMiB;
  return end >= Math.min(768, hard * 0.75) ? previous + 1 : 0;
}

export async function readTemuInventory(options = {}, dependencies = {}) {
  const { concurrency, maxPages, cacheMode = "full", activeOnly = false, signal, tabId, expectedAccount, onProgress,
    workerMode = "tabs", workerAnchor, recoverPages = false, streamInventory, onStartInventoryPages, onPageIssue,
    fastSweep = false, asyncStream = false, cacheStreamed = asyncStream } = options;
  if (concurrency === undefined) return readTemuInventoryTab(options, dependencies);
  if (!["tabs", "windows"].includes(workerMode) || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 10 ||
      maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) throw Error("Temu 商品读取配置无效。");
  const { api = globalThis.chrome, now = Date.now, storage = api?.storage?.local, idb } = dependencies;
  const paceLargePages = options.preferPageSize === 500 || options.preferPageSize === "auto";
  const pause = dependencies.pause || waitForTemu;
  let nextNavigationAt = 0;
  const paceNavigation = paceLargePages ? async () => {
    const at = Math.max(now(), nextNavigationAt);
    nextNavigationAt = at + 2200;
    if (at > now()) await pause(signal, at - now());
  } : undefined;
  const account = normalizeShopName(expectedAccount);
  const scope = activeOnly ? "active" : "all";
  const cacheOptions = { scope, storage, idb: api?.privateWindowId ? false : idb, signal };
  const cached = cacheMode === "auto" && !maxPages
    ? await loadInventoryCache(account, storage, cacheOptions).catch(() => null) : null;
  const nativePageSize = options.preferPageSize;
  const streamPages = typeof streamInventory === "function" && activeOnly && maxPages === undefined &&
    [100, 200, 500].includes(nativePageSize) && options.strictPageSize && options.expandVariants && cached?.order !== "created-desc";
  const findings = new Map();
  const pageRowsCache = new Map();
  const spoolPrefix = "temu.scan.tmp.";
  const spoolKey = globalThis.indexedDB && streamPages && cacheStreamed
    ? spoolPrefix + Date.now() + "." + crypto.randomUUID() + "." : null;
  if (spoolKey) {
    const stale = (await idbListKeys(spoolPrefix)).filter(key =>
      Number(key.slice(spoolPrefix.length).split(".")[0]) < Date.now() - 86400000);
    if (stale.length) await idbDel(stale);
  }
  const visibleWorkers = new Set();
  const spus = new Set(), skcs = new Set();
  const skuIds = streamPages ? new Set() : null;
  const observedVariantMinimums = new Map();
  const head = new Map();
  let incremental, cacheHit = false, announcedSize;
  const startedAt = now();
  const spawned = [];
  let preSpawnPromise = null;
  let preSpawnIssue = false;

  // Non-blocking background upload queue (when asyncStream is enabled)
  let firstStreamConfirmed = false;
  const uploadQueue = [];
  const inFlightUploads = new Set();
  const uploadFailures = new Map();
  const maxUploadConcurrency = 2;

  async function sendStreamPage(result) {
    let accepted;
    try { accepted = await streamInventory({ account, observedAt: startedAt, ...result }); }
    catch (error) {
      signal?.throwIfAborted();
      throw inventoryReadError(error.message || `第 ${result.page} 页商品暂存未确认。`, "inventory-page-staging");
    }
    if (accepted !== true) throw inventoryReadError(`第 ${result.page} 页商品暂存不可用。`, "inventory-stream-unsupported");
  }

  function pumpUploadQueue() {
    while (inFlightUploads.size < maxUploadConcurrency && uploadQueue.length) {
      const job = uploadQueue.shift();
      const task = (async () => {
        try {
          await sendStreamPage(job.result);
          uploadFailures.delete(job.page);
        } catch (error) {
          signal?.throwIfAborted();
          // Retry once for transient staging failure
          if (error.code === "inventory-page-staging") {
            try {
              await sendStreamPage(job.result);
              uploadFailures.delete(job.page);
              return;
            } catch (retryError) {
              signal?.throwIfAborted();
              uploadFailures.set(job.page, retryError);
              return;
            }
          }
          uploadFailures.set(job.page, error);
        }
      })().finally(() => {
        inFlightUploads.delete(task);
        pumpUploadQueue();
      });
      inFlightUploads.add(task);
    }
  }

  async function drainUploadQueue() {
    while (uploadQueue.length || inFlightUploads.size) {
      pumpUploadQueue();
      if (inFlightUploads.size) await Promise.allSettled([...inFlightUploads]);
      signal?.throwIfAborted();
    }
  }

  const recordPage = async result => {
    const { rows, ...page } = result;
    if (streamPages) {
      const count = Math.max(0, Math.min(nativePageSize, page.total - (page.page - 1) * nativePageSize));
      const observed = new Set(rows.map(row => row.skcId)).size;
      let missingSku = 0, missingSite = 0, notLive = 0;
      for (const row of rows) {
        if (!row.skuId) missingSku++;
        if (!row.country) missingSite++;
        if (row.listed !== true) notLive++;
      }
      const reasons = [];
      if (page.pageSize !== nativePageSize) reasons.push(`每页 ${page.pageSize} 条，预期 ${nativePageSize} 条`);
      if (page.liveCount != null && page.liveCount !== page.total)
        reasons.push(`在售数 ${page.liveCount} 与列表总数 ${page.total} 不一致`);
      if (page.hiddenVariantRows) reasons.push(`仍有 ${page.hiddenVariantRows} 条规格未展开`);
      if (observed !== count) reasons.push(`已核对 ${observed}/${count} 个 SKC`);
      if (missingSku) reasons.push(`${missingSku} 条规格缺少 SKU 编号`);
      if (missingSite) reasons.push(`${missingSite} 条规格缺少经营站点`);
      if (notLive) reasons.push(`${notLive} 条规格未核实在售`);
      if (reasons.length)
        throw inventoryReadError(`第 ${page.page} 页未暂存（${reasons.join("，")}）。`, "inventory-page-coverage");
      if (asyncStream && firstStreamConfirmed) {
        while (inFlightUploads.size + uploadQueue.length >= 3) {
          await Promise.race(inFlightUploads);
          signal?.throwIfAborted();
        }
        uploadQueue.push({ page: page.page, result });
        pumpUploadQueue();
      } else {
        await sendStreamPage(result);
        firstStreamConfirmed = true;
      }
      if (cacheStreamed && page.total <= 50_000) {
        const fragment = { page: page.page, rows, hiddenVariantRows: 0 };
        if (spoolKey) {
          const key = spoolKey + page.page;
          if (await idbSet(key, fragment)) pageRowsCache.set(page.page, key);
        } else pageRowsCache.set(page.page, fragment);
      }
    }
    findings.set(page.page, streamPages ? page : result);
    for (const row of rows) {
      spus.add(row.id);
      skcs.add(row.skcId);
      skuIds?.add(row.skuId);
    }
  };
  const report = async ({ page, stats, tabId: workingTabId, visible }) => {
    if (visible) visibleWorkers.add(workingTabId);
    const current = findings.get(page);
    if (current) await onProgress?.({ pages: findings.size, stats, page, tabId: workingTabId, total: current.total,
      pageSize: current.pageSize, productCount: spus.size, skcCount: skcs.size, sampled: maxPages !== undefined });
  };
  const calcWorkerCount = targetPages => Math.min(concurrency,
    fastSweep && targetPages >= 2 ? Math.max(2, Math.ceil(targetPages / 3)) : Math.ceil(targetPages / 5));

  const readSeed = () => readTemuInventoryTab({ ...options, paceNavigation, streamPages, observedVariantMinimums,
    maxPages: cached?.order === "created-desc" ? 5 : 1,
    onProgress: undefined, onPageProgress: report, saveLegacy: false, async onStartInventoryPages(page) {
      if (announcedSize === page.pageSize) return;
      announcedSize = page.pageSize;
      // Pre-spawn concurrent helper windows while Window 1 sweeps Page 1 on fresh full scans.
      if (fastSweep && concurrency > 1 && !cached && !maxPages && !paceLargePages && !preSpawnPromise && page.total > page.pageSize) {
        const expectedTotalPages = Math.max(1, Math.ceil(page.total / (page.pageSize || 1)));
        const desiredWorkers = calcWorkerCount(expectedTotalPages);
        if (desiredWorkers > 1) {
          preSpawnPromise = (async () => {
            const dest = await api.tabs.get(tabId).catch(() => null);
            for (let i = 1; i < desiredWorkers; i++) {
              if (signal?.aborted) break;
              const tab = await openTemuInventoryWorker(api, { windowId: workerAnchor ?? dest?.windowId,
                mode: workerMode, url: productListUrl(options.sellerOrigin), index: i, count: desiredWorkers }).catch(() => null);
              if (!tab) { preSpawnIssue = true; break; }
              spawned.push(tab.id);
            }
          })();
        }
      }
      await onStartInventoryPages?.(page);
    }, async onPage(page) {
      if (page.page === 1 && cached && matchesCachedPrefix(cached, page, scope, account)) {
        cacheHit = true;
        findings.set(1, page);
        for (const row of page.rows) { spus.add(row.id); skcs.add(row.skcId); skuIds?.add(row.skuId); }
        return true;
      }
      await recordPage(page);
      if (cached?.order !== "created-desc") return false;
      for (const row of page.rows) head.set(sellerRowsKey(row), row);
      const headProducts = [...head.values()];
      if (!confirmedCreationOrder(headProducts, cached.unit)) return false;
      incremental = reuseTemuInventoryTail(cached, { headProducts, total: page.total, order: "created-desc",
        pageSize: page.pageSize, scope, account, scannedAt: now() });
      return Boolean(incremental);
    },
  }, dependencies);
  async function reportReadIssue(result) {
    if (result.retryableRead === undefined || !result.issues.length) return;
    try {
      await onPageIssue?.({ page: result.diagnostic?.requestedPage ?? result.diagnostic?.page, issue: result.issues[0],
        pages: findings.size, total: result.total, pageSize: result.pageSize });
    } catch {
      signal?.throwIfAborted();
    }
  }
  let initial;
  try {
    initial = await readSeed();
    await reportReadIssue(initial);
    if (recoverPages && initial.retryableRead && !findings.size) {
      initial = await readSeed();
      await reportReadIssue(initial);
    }
    const canResumeSeed = recoverPages && findings.size > 0 && initial.retryableRead === true;
    if (!initial.complete && !initial.partial && !canResumeSeed)
      return { ...initial, pages: findings.size, concurrency: 1, workerMode,
        visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt };
    // No stream pages to upload. Publish the verified empty snapshot via begin/commit.
    if (initial.confirmedEmpty && initial.complete) {
      const result = { ...initial, scope, fresh: true, concurrency: 1, workerMode,
        visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt };
      if (maxPages === undefined) result.cached = await saveTemuInventory(result, cacheOptions).catch(() => false);
      return result;
    }
    if (cacheHit && cached) {
      const current = combineInventoryPages(new Map([[1, { page: 1, rows: cached.products, hiddenVariantRows: 0 }]]),
        initial.total, initial.liveCount, activeOnly);
      const { ordered, ...counts } = current;
      return { ...initial, ...counts, products: cached.products, complete: true, cached: true, cacheHit: true, fresh: false,
        pages: 1, startedAt, scannedAt: now(), cachedScannedAt: cached.scannedAt,
        ...(cached.serverSnapshots && { serverSnapshots: cached.serverSnapshots }),
        ...(cached.order && { order: cached.order }),
        concurrency: 1, workerMode, visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt };
    }
    if (incremental) {
      const current = combineInventoryPages(new Map([[1, { page: 1, rows: incremental.products, hiddenVariantRows: 0 }]]),
        initial.total, initial.liveCount, activeOnly);
      const { ordered, ...counts } = current;
      const result = { ...initial, ...counts, ...incremental, startedAt, scannedAt: now(), cached: true,
        concurrency: 1, workerMode, visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt, order: "created-desc" };
      result.cached = await saveTemuInventory(result, cacheOptions).catch(() => false);
      if (!result.cached) result.issues.push("未能更新本机商品缓存。");
      return result;
    }
    const totalPages = Math.max(1, Math.ceil(initial.total / (initial.pageSize || 1)));
    const targetPages = Math.min(totalPages, maxPages ?? totalPages);
    const workers = calcWorkerCount(targetPages);
    const sample = targetPages < totalPages;
    const chunks = [];
    for (let page = findings.size + 1; page <= targetPages; page += 5 - (page - 1) % 5) {
      const end = Math.min(targetPages, Math.ceil(page / 5) * 5);
      chunks.push({ start: page, end });
    }
    const firstUnread = findings.size + 1;
    const contiguous = !sample && chunks.length >= workers * 2;
    function nextPage() {
      let chunk;
      return () => {
        if (!chunk || chunk.start > chunk.end) chunk = chunks.shift();
        return chunk ? chunk.start++ : null;
      };
    }
    async function runTab(id, reuseCurrent, nextTarget, initialEndpoint) {
      return readTemuInventoryTab({ ...options, paceNavigation, streamPages, observedVariantMinimums, tabId: id,
        preferPageSize: initial.pageSize, reuseCurrent, nextTarget, initialEndpoint,
        baseline: initial, maxPages: undefined, saveLegacy: false, onProgress: undefined, onStartInventoryPages: undefined,
        onPage: recordPage, onPageProgress: report }, dependencies);
    }
    const issues = canResumeSeed ? [] : [...initial.issues];
    const readFailures = canResumeSeed ? [...initial.issues] : [];
    const missingPages = () => Array.from({ length: targetPages }, (_, i) => i + 1).filter(page => !findings.has(page));
    async function rememberReadResult(result) {
      readFailures.push(...result.issues);
      await reportReadIssue(result);
    }
    async function retryRange(id, group) {
      const reverse = spawned.length > 0 && group[0] - 1 > totalPages - group.at(-1);
      const next = () => reverse ? group.pop() : group.shift();
      do {
        const before = group.length;
        const result = await runTab(id, false, next, reverse ? totalPages : undefined);
        await rememberReadResult(result);
        if (!recoverPages || result.retryableRead === false) return result;
        if (group.length === before) next();
        // A failed page is picked up in the next pass. Keep reading this range.
      } while (group.length);
      return undefined;
    }
    async function settleReadJobs(jobs, rememberFulfilled = true) {
      const settled = await Promise.allSettled(jobs);
      signal?.throwIfAborted();
      const results = [];
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          if (rememberFulfilled && outcome.value) await rememberReadResult(outcome.value);
          results.push(outcome.value);
          continue;
        }
        const unsafe = ["shop-changed", "page-changed", "scope-changed", "login-required"].includes(outcome.reason?.code);
        const failure = browserReadError(outcome.reason, "读取商品工作页");
        const result = { issues: [unsafe ? "Temu 商品工作页的店铺、登录或筛选范围发生变化。" : failure.message],
          retryableRead: !unsafe && recoverableReadErrors.has(failure.code), total: initial.total, pageSize: initial.pageSize };
        await rememberReadResult(result);
        results.push(result);
      }
      return results;
    }
    if (chunks.length) {
      if (preSpawnPromise) await preSpawnPromise;
      if (preSpawnIssue) issues.push("部分浏览器读取窗口未能打开，已使用已就绪的工作页。");
      let destination;
      if (workers > 1 && spawned.length < workers - 1) {
        try { destination = await api.tabs.get(tabId); }
        catch (error) { throw browserReadError(error, "读取商品标签页"); }
      }
      for (let i = spawned.length + 1; i < workers; i++) {
        signal?.throwIfAborted();
        const tab = await openTemuInventoryWorker(api, { windowId: workerAnchor ?? destination?.windowId,
          mode: workerMode, index: i, count: workers, url: paceLargePages ? "about:blank" : productListUrl(options.sellerOrigin) }).catch(() => null);
        if (!tab) {
          issues.push("部分浏览器读取窗口未能打开，已使用已就绪的工作页。");
          break;
        }
        spawned.push(tab.id);
      }
      const tabs = [tabId, ...spawned];
      const unread = targetPages - firstUnread + 1;
      const jobs = tabs.map((id, index) => {
        const reuseCurrent = index > 0 ? !paceLargePages : initial.seedReusable === true;
        if (!contiguous) return runTab(id, reuseCurrent, nextPage());
        const start = firstUnread + Math.floor(index * unread / tabs.length);
        const end = firstUnread + Math.floor((index + 1) * unread / tabs.length) - 1;
        const reverse = tabs.length > 1 && start - 1 > totalPages - end;
        const initialEp = reverse ? totalPages : undefined;
        let page = reverse ? end : start;
        const remaining = () => reverse ? page >= start : page <= end;
        const next = () => reverse ? page >= start ? page-- : null : page <= end ? page++ : null;
        if (!fastSweep || !recoverPages) return runTab(id, reuseCurrent, next, initialEp);
        return (async () => {
          let lastResult;
          let firstAttempt = true;
          while (remaining()) {
            const before = page;
            lastResult = await runTab(id, firstAttempt && reuseCurrent, next, initialEp);
            firstAttempt = false;
            if (!lastResult || lastResult.retryableRead === false || !remaining()) break;
            if (page === before) next();
          }
          return lastResult;
        })();
      });
      let outcomes = await settleReadJobs(jobs);
      const passes = recoverPages ? pageRecoveryPasses : 1;
      for (let pass = 0; pass < passes && (!recoverPages || outcomes.every(result => result?.retryableRead !== false)); pass++) {
        const missing = missingPages();
        if (!missing.length) break;
        const retryTabs = tabs.slice(0, Math.min(tabs.length, Math.ceil(missing.length / 5)));
        const count = missing.length;
        outcomes = await settleReadJobs(retryTabs.map((id, index) => {
          const group = missing.slice(Math.floor(index * count / retryTabs.length), Math.floor((index + 1) * count / retryTabs.length));
          return retryRange(id, group);
        }), false);
      }
    }
    if (streamPages && asyncStream) {
      await drainUploadQueue();
      for (const [failedPage, failedError] of uploadFailures) {
        findings.delete(failedPage);
        readFailures.push(failedError.message || `第 ${failedPage} 页商品暂存未确认。`);
      }
    }
    const { ordered, ...combined } = streamPages ? { ordered: [], streamed: true, unit: "skc",
      productCount: spus.size, skcCount: skcs.size, skuCount: skuIds.size, hiddenVariantRows: 0,
      complete: skcs.size === initial.total } : combineInventoryPages(findings, initial.total, initial.liveCount, activeOnly);
    const complete = combined.complete && findings.size === totalPages;
    if (findings.size !== targetPages || !sample && !complete) {
      issues.push(...readFailures, `商品覆盖未核实：已读 ${findings.size} / ${targetPages} 页。`);
    }
    let order = !streamPages && complete && confirmedCreationOrder(combined.products, combined.unit) ? "created-desc" : undefined;
    let streamCachePayload;
    if (streamPages && cacheStreamed && complete && maxPages === undefined && pageRowsCache.size === totalPages) {
      try {
        const fragments = new Map();
        for (const [page, key] of pageRowsCache) {
          const fragment = spoolKey ? await idbGet(key) : key;
          if (!fragment || fragment.page !== page) throw Error("本机缓存分片不可用");
          fragments.set(page, fragment);
        }
        const assembled = combineInventoryPages(fragments, initial.total, initial.liveCount, activeOnly);
        if (assembled.complete) {
          order = confirmedCreationOrder(assembled.products, assembled.unit) ? "created-desc" : undefined;
          streamCachePayload = {
            account, scope, startedAt, scannedAt: now(), total: initial.total, pageSize: initial.pageSize,
            liveCount: initial.liveCount, unit: assembled.unit, productCount: assembled.productCount,
            skcCount: assembled.skcCount, skuCount: assembled.skuCount, liveSkuCount: assembled.liveSkuCount,
            hiddenVariantRows: 0, products: assembled.products, complete: true, fresh: true, pages: findings.size,
            ...(order && { order }),
            pageAnchors: assembled.ordered.map(p => makeTemuInventoryPageAnchor(p.page, p.rows, assembled.unit)),
          };
        }
      } catch { /* Local cache assembly never blocks a verified streamed scan. */ }
    }
    const result = { account, scope, startedAt, scannedAt: now(), total: initial.total, pageSize: initial.pageSize,
      liveCount: initial.liveCount, ...combined, complete, fresh: true, pages: findings.size, ...(sample && { sampled: true }),
      concurrency: spawned.length + 1, workerMode, visibleWorkers: visibleWorkers.size,
      elapsedMs: now() - startedAt, issues: [...new Set(issues)],
      ...(order && { order }), ...(!streamPages && complete && { pageAnchors: ordered.map(page => makeTemuInventoryPageAnchor(page.page, page.rows, combined.unit)) }) };
    if (complete && maxPages === undefined) {
      const toCache = streamPages ? streamCachePayload : result;
      if (toCache) {
        result.cached = await saveTemuInventory(toCache, cacheOptions).catch(() => false);
        if (!streamPages && !result.cached) result.issues.push("未能保存本机商品缓存。");
      }
    }
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    return { ...(initial || { account, startedAt, total: null, pageSize: null }), sampled: false, complete: false, pages: findings.size,
      ...(streamPages && { streamed: true, productCount: spus.size, skcCount: skcs.size, skuCount: skuIds.size }),
      issues: [...new Set([...(initial?.issues || []), error.message])],
      concurrency: spawned.length + 1, workerMode, visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt };
  } finally {
    if (preSpawnPromise) await preSpawnPromise.catch(() => {});
    if (spoolKey) await idbDel([...pageRowsCache.values()]);
    await Promise.allSettled(spawned.map(async id => api.tabs.remove(id)));
  }
}
