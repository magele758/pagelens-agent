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
const currencyNames = /\b(?:CNY|RMB|USD|EUR|GBP|THB|MYR|SGD|PHP|TWD|BRL|VND|IDR|MXN|CAD|AUD|JPY|KRW)\b/giu;

export async function openTemuInventoryWorker(api, { windowId, mode, url = target.href, index = 0, count = 1, visible = false }) {
  if (mode !== "windows") {
    return api.tabs.create({ url, active: visible, ...(Number.isInteger(windowId) && { windowId }) });
  }
  const source = Number.isInteger(windowId) && await api.windows.get?.(windowId).catch(() => null);
  const columns = Math.min(3, Math.ceil(Math.sqrt(count)));
  const rows = Math.ceil(count / columns);
  const width = Math.max(480, Math.floor((source?.width || 0) / columns));
  const height = Math.max(400, Math.floor((source?.height || 0) / rows));
  const placement = source && [source.left, source.top, source.width, source.height].every(Number.isInteger) &&
    source.width >= columns * 480 && source.height >= rows * 400
    ? { left: source.left + index % columns * width, top: source.top + Math.floor(index / columns) * height, width, height }
    : {};
  // Raise each owned window when it opens so an active tab isn't fully
  // occluded by the original browser window.
  const window = await api.windows.create({ url, type: "normal", focused: true, ...placement });
  const tab = window.tabs?.[0] || (await api.tabs.query({ windowId: window.id }))[0];
  if (!Number.isInteger(tab?.id)) {
    await api.windows.remove(window.id).catch(() => {});
    throw Error("未能定位商品读取窗口中的标签页。");
  }
  return tab;
}

function scopedUrl(href) {
  const url = new URL(href || "about:blank");
  if (url.origin !== target.origin || url.username || url.password ||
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
      .trim().slice(0, 220);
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

function appendViewport({ byKey, bySku, skcs, spus, view, viewRows }, records, previous, activeOnly, exactPageTotal = false) {
  const rows = inventoryRows(records);
  const previousBySku = new Map();
  for (const row of previous?.values() || []) {
    if (!row.skuId) continue;
    const matching = previousBySku.get(row.skuId) || [];
    matching.push(row);
    previousBySku.set(row.skuId, matching);
  }
  const verifiedRows = new Map();
  for (const row of rows) {
    if (activeOnly && row.listed === false) throw Error("在售页签仍显示非在售商品，请重试读取。");
    const matches = previousBySku.get(row.skuId)?.filter(prior =>
      (!row.id || prior.id === row.id) && (!row.skcId || prior.skcId === row.skcId) &&
      (!row.country || prior.country === row.country));
    // A logical SKU may appear in multiple explicit product/site rows. Only an
    // unambiguous overlap on this page can bind a row missing its rowspan cell.
    const known = matches?.length === 1 ? matches[0] : null;
    const id = row.id || known?.id;
    const skcId = row.skcId || known?.skcId;
    if (!id || !skcId) throw Error("商品列表有无法核对所属 SPU 或 SKC 的 SKU 行。");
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
    throw Error("滚动窗口之间没有可核对的重叠商品，已停止扩大覆盖范围。");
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
  tabId, expectedAccount, signal, onProgress, preferPageSize: requestedPageSize, activeOnly = false, maxPages,
  nextTarget, initialEndpoint, baseline, reuseCurrent = false, onPage, onPageProgress, expandVariants = false, saveLegacy = true,
  accelerateViewport = false, paceNavigation, strictPageSize = false,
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
  let lastScannedNumber;
  let expandedViewport = false;
  let stage = "initial";
  let waitedForLargePage = false, triedLargeRefresh = false, triedPageRefresh = false;
  let previousPageSize = 20;
  let pageSizeReason, rejectedSize;
  const heavyPages = preferPageSize === 500 || preferPageSize === "auto";
  const inventoryScope = activeOnly ? "active" : "all";
  const inScope = value => activeOnly ? value.liveScope === true : value.allScope === true;
  async function waitForNavigation() {
    const deadline = now() + (heavyPages ? 25_000 : 10_000);
    do {
      signal?.throwIfAborted();
      const tab = await api.tabs.get(inventoryTab);
      if (!tab.pendingUrl && tab.status !== "loading" && scopedUrl(tab.url)) return;
      await pause(signal, 140);
    } while (now() < deadline);
    throw Error("Temu 商品列表尚未打开，请检查浏览器的登录和站点权限。");
  }
  async function inspect(action, expectedPageKey, scrollTop, pageSizeChoice, targetPage) {
    signal?.throwIfAborted();
    const tab = await api.tabs.get(inventoryTab);
    const scope = scopedUrl(tab.pendingUrl || tab.url);
    if (!scope) throw Error("Temu 商品列表跳转，请核对当前登录店铺。");
    if (tab.pendingUrl || tab.status === "loading") return { ok: false, code: "loading" };
    if (expectedScope && scope !== expectedScope) throw Error("盘点期间商品列表的筛选范围发生变化。");
    let result;
    try {
      [result] = await api.scripting.executeScript({
        target: { tabId: inventoryTab, frameIds: [0] }, world: "ISOLATED", func: operateTemuSellerData,
        args: [{ kind: "products", expectedUrl: tab.url, inventoryAccount: account, inventoryScope, action, expectedPageKey,
          scrollTop, pageSizeChoice, targetPage, inventoryDiagnostics: maxPages === 1 }],
      });
    } catch (error) {
      signal?.throwIfAborted();
      // Chrome can replace the main document while the pager is hydrating.
      // Re-read the new document, with the same account and scope assertions.
      if (/Frame with ID 0 was removed|No frame with id 0|frame was detached/iu.test(error.message || "") &&
        ["read", "inventory-scroll"].includes(action)) return { ok: false, code: "loading" };
      throw error;
    }
    signal?.throwIfAborted();
    if (result?.frameId !== 0 || !result.result) throw Error("未获得 Temu 商品列表的读取结果。");
    const value = result.result;
    if (["shop-changed", "page-changed", "login-required"].includes(value.code)) throw Error(value.error);
    if (value.ok && inScope(value)) expectedScope ||= scope;
    return value;
  }

  async function waitFor(readable, timeout = heavyPages ? 60_000 : 9000, scopeMatches = inScope, onUnusable) {
    const expires = now() + timeout;
    let next;
    do {
      next = await inspect("read");
      lastRead = next;
      if (next.ok && scopeMatches(next) && !next.warnings.length) {
        if (readable(next)) return next;
      } else onUnusable?.(next);
      await pause(signal, heavyPages ? 150 : 75);
    } while (now() < expires);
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
      return now() - stableSince >= (oldPageStillVisible ? 8000 : 1250);
    }, heavyPages ? 60_000 : 12_500, inScope, () => { fingerprint = undefined; });
  }

  const firstPage = page => (page.page === 1 || page.page === null) && page.tableFound && Number.isSafeInteger(page.total) &&
    (page.total > 0 && page.records.length > 0 || page.confirmedEmpty && !page.more);

  async function readFirstPage() {
    if (activeOnly) {
      const allowedScope = page => inScope(page) || page.allScope === true && page.selectedAll === true;
      const ready = page => firstPage(page) && Number.isSafeInteger(page.liveCount) &&
        (inScope(page) || Number.isSafeInteger(page.size) && page.size > 0 &&
          (page.allCount == null || page.allCount === page.total));
      const deadline = now() + (heavyPages ? 60_000 : 12_500);
      let initial = await waitFor(ready, deadline - now(), allowedScope);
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
          initial = await waitFor(ready, deadline - now(), allowedScope);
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
      if (error.message !== "等待 Temu 更新商品列表时超时。" || !lastRead?.ok || !inScope(lastRead) ||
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
    if (temporaryTab || typeof api.tabs.create !== "function") return false;
    signal?.throwIfAborted();
    const source = await api.tabs.get(tabId);
    const fresh = await api.tabs.create({ url: target.href, active: false,
      ...(Number.isInteger(source.windowId) && { windowId: source.windowId }) });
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
    if (!advance.ok) throw Error(advance.error || "Temu 商品列表未成功翻页。");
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
      return now() - stableSince >= (heavyPages ? 850 : groupOverlap ? 650 : 300);
    }, undefined, inScope, () => { fingerprint = undefined; });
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

  async function scrollTo(value) {
    const unchanged = current;
    const matchesPage = page => page.page === unchanged.page && page.total === unchanged.total &&
      page.size === unchanged.size && page.tableFound && (page.records.length || page.confirmedEmpty);
    let result = await inspect("inventory-scroll", unchanged.pageKey, value);
    if (!result.ok && ["loading", "pager-changed"].includes(result.code)) {
      const fresh = await waitFor(matchesPage, heavyPages ? 60_000 : 1800);
      const target = Math.min(value, fresh.scroll?.end ?? 0);
      if (Math.abs((fresh.scroll?.top ?? 0) - target) <= 2) return fresh;
      result = await inspect("inventory-scroll", fresh.pageKey, target);
    }
    if (!result.ok) throw Error(result.error || "未能滚动商品列表。");
    const target = Number.isFinite(result.top) ? result.top : value;
    const movedAt = now();
    await pause(signal, 80);
    let reloaded = false;
    return waitFor(page => {
      if (!matchesPage(page)) return false;
      const top = page.scroll?.top ?? 0;
      if (pageSize === 500 && reloaded && target > 2 && top <= 2) return true;
      // Allow static bodies to return the same rows, but give virtualizers time to render first.
      return Math.abs(top - Math.min(target, page.scroll?.end ?? 0)) <= 2 &&
        (page.pageKey !== unchanged.pageKey || now() - movedAt >= 220);
    }, undefined, inScope, page => { reloaded ||= page.code === "loading"; });
  }

  try {
    signal?.throwIfAborted();
    if (!reuseCurrent) {
      await paceNavigation?.();
      await api.tabs.update(tabId, { url: target.href });
    }
    await waitForNavigation();
    current = await readFirstPage();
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
    if (initialEndpoint && current.page !== initialEndpoint) await seekPage(initialEndpoint);
    let number = nextTarget ? nextTarget() : 1;
    let hiddenVariantRows = 0;
    while (number != null) {
      if (number !== 1 || current.page != null && current.page !== 1) await seekPage(number);
      stage = "scan";
      verifySnapshot(current);
      pages++;
      context.view.clear();
      context.viewRows.clear();
      const previouslyVerified = context.byKey.size;
      const onExpectedPage = page => page.page === number || page.page === null && number === 1 &&
        !page.more && page.total <= page.size;
      if (current.page !== number && (current.more || number > 1)) throw Error("无法通过页码核实本页覆盖。");
      if (accelerateViewport && pageSize !== 500 && current.scroll && !current.fullyRendered && current.expectedSkcs >= 20) {
        const before = current;
        const resized = await inspect("inventory-viewport", before.pageKey);
        if (resized.ok && resized.applied) {
          expandedViewport = true;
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
      async function expandCurrent() {
        if (!expandVariants || !current.hiddenVariantRows) return;
        const before = current;
        let expansion = await inspect("inventory-expand", before.pageKey);
        if (!expansion.ok && ["loading", "pager-changed"].includes(expansion.code)) {
          current = await waitFor(page => onExpectedPage(page) && page.records.length > 0);
          if (!current.hiddenVariantRows) return;
          expansion = await inspect("inventory-expand", current.pageKey);
        }
        if (!expansion.ok || !expansion.expandedGroups) throw Error(expansion.error || "未能展开全部商品规格。");
        const prior = current;
        current = await waitFor(page => onExpectedPage(page) && page.records.length > 0 &&
          (page.hiddenVariantRows < prior.hiddenVariantRows || page.recordsKey !== prior.recordsKey));
        verifySnapshot(current);
      }
      await expandCurrent();
      let pageHidden = current.hiddenVariantRows || 0;
      let previous = appendViewport(context, current.records, undefined, activeOnly);
      const remaining = pageSize ? Math.min(pageSize, total - (number - 1) * pageSize) : 0;
      const exactNativePage = current.expectedSkcs != null && supportedPageSizes.includes(pageSize);
      const largePage = pageSize === 500;
      const foundPageGroups = () => remaining > 0 && (largePage && current.expectedSkcs == null
        ? Math.max(context.view.size, context.viewRows.size) : context.view.size) >= remaining;
      async function readRemainder(stride) {
        if (current.fullyRendered || !expandVariants && foundPageGroups()) return;
        let lastGrowth = now();
        while (current.scroll || largePage && !foundPageGroups()) {
          const { top = 0, end = 0, height } = current.scroll || {};
          if (largePage && now() - lastGrowth >= 60_000) break;
          if (!current.scroll || top >= end - 2) {
            if (!(exactNativePage || largePage) || foundPageGroups()) break;
            // Temu extends a virtual table after reaching its provisional bottom.
            // Wait on this particular page for fresh groups or a taller scroll owner.
            let quietUntil = now() + (largePage ? 8000 : 1800);
            const deadline = lastGrowth + (largePage ? 60_000 : 8000);
            let grew = false;
            while (now() < Math.min(deadline, quietUntil) && !grew) {
              await pause(signal, 180);
              const view = await inspect("read");
              if (largePage && view.code === "loading") quietUntil = now() + 8000;
              if (!view.ok || !inScope(view) || view.warnings.length) continue;
              verifySnapshot(view);
              if (!onExpectedPage(view)) throw Error("采集期间商品列表页码发生变化。");
              if (!view.tableFound || !view.records.length) continue;
              grew = (view.scroll?.end ?? 0) > end + 2 ||
                inventoryRows(view.records).some(row => row.skcId && !context.view.has(row.skcId));
              if (grew) current = view;
            }
            if (!grew) break;
          } else {
            const nextTop = Math.min(end, top + Math.max(2, Math.floor(height * stride)));
            current = await scrollTo(nextTop);
          }
          const priorRowCount = context.viewRows.size;
          verifySnapshot(current);
          await expandCurrent();
          // A large SKC can span an entire viewport. The native page must
          // still contain exactly its verified SKC count at the end.
          previous = appendViewport(context, current.records, previous, activeOnly, exactNativePage);
          if (context.viewRows.size > priorRowCount) lastGrowth = now();
          pageHidden = Math.max(pageHidden, current.hiddenVariantRows || 0);
          if (!expandVariants && foundPageGroups()) break;
        }
      }
      await readRemainder(0.75);
      if (exactNativePage && !foundPageGroups() && current.scroll?.top > 2) {
        current = await scrollTo(0);
        verifySnapshot(current);
        await expandCurrent();
        previous = appendViewport(context, current.records, undefined, activeOnly, true);
        await readRemainder(0.45);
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
            await api.tabs.update(inventoryTab, { url: target.href });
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
        throw Error(`第 ${number} 页应有 ${expected} 个 SKC，仅核实 ${context.view.size} 个${describeViewport(current.viewportDiagnostic)}。`);
      }
      if (pageSize === 500 && !foundPageGroups() && expected == null)
        throw Error(`Temu 每页 500 条尚未加载完整（第 ${number} 页）。`);
      lastScannedNumber = number;
      const variantRows = context.viewRows.size;
      hiddenVariantRows += pageHidden;
      pageObservations.push({ page: number, skcCount: context.view.size, variantRows,
        repeatedRows: variantRows - (context.byKey.size - previouslyVerified) });
      const stop = await onPage?.({ page: number, rows: [...context.viewRows.values()], total, pageSize, liveCount,
        more: current.more, order: current.order, hiddenVariantRows: pageHidden });
      await onPageProgress?.({ page: number, tabId: inventoryTab, visible: current.visibility === "visible" });
      await onProgress?.({ pages, total, pageSize, productCount: context.spus.size, skcCount: context.skcs.size });
      if (stop || pages >= maxPages) break;
      if (current.more && pageSize && number >= Math.ceil(total / pageSize)) throw Error("平台页数与商品总数不一致。");
      number = nextTarget ? nextTarget() : current.more ? number + 1 : null;
    }
    const products = [...context.byKey.values()];
    const skuCount = context.bySku.size;
    const completeSkuIds = products.every(row => row.skuId);
    if (nextTarget || maxPages && pages < Math.max(1, Math.ceil(total / (pageSize || 1)))) {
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
    issues.push(error.message);
    let diagnostic;
    if (lastRead) {
      const { allScope, selectedAll, tableFound, page, total, allCount, liveCount, size, records, scroll, code } = lastRead;
      diagnostic = { stage, allScope, selectedAll, tableFound, page, total,
        allCount, liveCount, pageSize: size, renderedRows: records?.length, scroll, code, pages: pageObservations };
    }
    return { account, startedAt, scannedAt: now(), pages, total, pageSize,
      productCount: context.spus.size, skcCount: context.skcs.size, skuCount: context.bySku.size,
      products: [...context.byKey.values()], complete: false, issues, ...(diagnostic && { diagnostic }) };
  } finally {
    if (expandedViewport) await inspect("inventory-viewport-reset").catch(() => {});
    if (temporaryTab) await api.tabs.remove(temporaryTab).catch(() => {});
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

export async function readTemuInventory(options = {}, dependencies = {}) {
  const { concurrency, maxPages, cacheMode = "full", activeOnly = false, signal, tabId, expectedAccount, onProgress,
    workerMode = "tabs", workerAnchor } = options;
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
  const cacheOptions = { scope, storage, idb, signal };
  const cached = cacheMode === "auto" && !maxPages
    ? await loadInventoryCache(account, storage, cacheOptions).catch(() => null) : null;
  const findings = new Map();
  const visibleWorkers = new Set();
  const spus = new Set(), skcs = new Set();
  const head = new Map();
  let incremental;
  const startedAt = now();
  const recordPage = result => {
    findings.set(result.page, result);
    for (const row of result.rows) { spus.add(row.id); skcs.add(row.skcId); }
  };
  const report = async ({ page, tabId: workingTabId, visible }) => {
    if (visible) visibleWorkers.add(workingTabId);
    const current = findings.get(page);
    if (current) await onProgress?.({ pages: findings.size, page, tabId: workingTabId, total: current.total,
      pageSize: current.pageSize, productCount: spus.size, skcCount: skcs.size, sampled: maxPages !== undefined });
  };
  const initial = await readTemuInventoryTab({ ...options, paceNavigation, maxPages: cached?.order === "created-desc" ? 5 : 1,
    onProgress: undefined, onPageProgress: report, saveLegacy: false, onPage(page) {
      recordPage(page);
      if (cached?.order !== "created-desc") return false;
      for (const row of page.rows) head.set(sellerRowsKey(row), row);
      const headProducts = [...head.values()];
      if (!confirmedCreationOrder(headProducts, cached.unit)) return false;
      incremental = reuseTemuInventoryTail(cached, { headProducts, total: page.total, order: "created-desc",
        pageSize: page.pageSize, scope, account, scannedAt: now() });
      return Boolean(incremental);
    },
  }, dependencies);
  if (!initial.complete && !initial.partial) return { ...initial, pages: findings.size, concurrency: 1, workerMode,
    visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt };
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
  const workers = Math.min(concurrency, Math.ceil(targetPages / 5));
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
    return readTemuInventoryTab({ ...options, paceNavigation, tabId: id, preferPageSize: initial.pageSize, reuseCurrent, nextTarget, initialEndpoint,
      baseline: initial, maxPages: undefined, saveLegacy: false, onProgress: undefined, onPage: recordPage, onPageProgress: report }, dependencies);
  }
  const spawned = [];
  const issues = [...initial.issues];
  const readFailures = [];
  try {
    if (chunks.length) {
      const destination = workers > 1 ? await api.tabs.get(tabId) : null;
      for (let i = 1; i < workers; i++) {
        signal?.throwIfAborted();
        const tab = await openTemuInventoryWorker(api, { windowId: workerAnchor ?? destination?.windowId,
          mode: workerMode, index: i, count: workers, ...(paceLargePages && { url: "about:blank" }) }).catch(() => null);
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
        const reverse = start - 1 > totalPages - end;
        let page = reverse ? end : start;
        const next = () => reverse ? page >= start ? page-- : null : page <= end ? page++ : null;
        return runTab(id, reuseCurrent, next, reverse ? totalPages : undefined);
      });
      const outcomes = await Promise.allSettled(jobs);
      signal?.throwIfAborted();
      const missing = Array.from({ length: targetPages }, (_, i) => i + 1).filter(page => !findings.has(page));
      if (missing.length) {
        for (const outcome of outcomes) if (outcome.status === "fulfilled") readFailures.push(...outcome.value.issues);
        const retryTabs = tabs.slice(0, Math.min(tabs.length, Math.ceil(missing.length / 5)));
        const count = missing.length;
        const retries = await Promise.allSettled(retryTabs.map((id, index) => {
          const group = missing.slice(Math.floor(index * count / retryTabs.length), Math.floor((index + 1) * count / retryTabs.length));
          const reverse = group[0] - 1 > totalPages - group.at(-1);
          return runTab(id, false, () => reverse ? group.pop() : group.shift(), reverse ? totalPages : undefined);
        }));
        signal?.throwIfAborted();
        for (const outcome of retries) if (outcome.status === "fulfilled") readFailures.push(...outcome.value.issues);
      }
    }
    const { ordered, ...combined } = combineInventoryPages(findings, initial.total, initial.liveCount, activeOnly);
    const complete = combined.complete && findings.size === totalPages;
    if (findings.size !== targetPages || !sample && !complete) {
      issues.push(...readFailures, `商品覆盖未核实：已读 ${findings.size} / ${targetPages} 页。`);
    }
    const order = complete && confirmedCreationOrder(combined.products, combined.unit) ? "created-desc" : undefined;
    const result = { account, scope, startedAt, scannedAt: now(), total: initial.total, pageSize: initial.pageSize,
      liveCount: initial.liveCount, ...combined, complete, fresh: true, pages: findings.size, ...(sample && { sampled: true }),
      concurrency: spawned.length + 1, workerMode, visibleWorkers: visibleWorkers.size,
      elapsedMs: now() - startedAt, issues: [...new Set(issues)],
      ...(order && { order }), ...(complete && { pageAnchors: ordered.map(page => makeTemuInventoryPageAnchor(page.page, page.rows, combined.unit)) }) };
    if (complete && maxPages === undefined) {
      result.cached = await saveTemuInventory(result, cacheOptions).catch(() => false);
      if (!result.cached) result.issues.push("未能保存本机商品缓存。");
    }
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    return { ...initial, sampled: false, complete: false, issues: [...new Set([...issues, error.message])],
      concurrency: spawned.length + 1, workerMode, visibleWorkers: visibleWorkers.size, elapsedMs: now() - startedAt };
  } finally {
    await Promise.all(spawned.map(id => api.tabs.remove(id).catch(() => {})));
  }
}
