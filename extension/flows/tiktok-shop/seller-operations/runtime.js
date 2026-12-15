import { requireHostUrl } from "../../../lib/optional-permissions.js";
import { operateTiktokSellerData } from "./page-state.js";
import { isTiktokSellerLoginUrl, tiktokSellerDataPage } from "./routes.js";
import { waitForTiktok } from "./workflow-tab.js";

const PAGE_LIMIT = 25;
const PAGING_PARAMS = [
  "page", "pageNum", "pageNo", "pageIndex", "currentPage", "current", "pn", "cursor", "page_num", "page_size",
];
const LOGIN_ERROR = "请先在 Chrome 登录 TikTok Shop 卖家中心后重试。";

function normalizedRegion(url) {
  return (new URL(url).searchParams.get("shop_region") || "").trim().toUpperCase();
}

function filterUrl(url, pagination) {
  const normalized = new URL(url);
  normalized.searchParams.delete("shop_region");
  if (pagination) {
    for (const name of PAGING_PARAMS) normalized.searchParams.delete(name);
  }
  normalized.searchParams.sort();
  return normalized.href;
}

export function canReadTiktokSellerData(url, kind) {
  const page = tiktokSellerDataPage(url);
  return Boolean(page && (!kind || page.kind === kind));
}

async function bind(tab, accepts, signal) {
  signal?.throwIfAborted();
  const url = tab?.url;
  if (isTiktokSellerLoginUrl(url) || isTiktokSellerLoginUrl(tab?.pendingUrl)) throw new Error(LOGIN_ERROR);
  if (!url || !Number.isInteger(tab.id) || tab.id < 0 || !accepts(url)) {
    throw new Error("TikTok Shop 页面已变化，请重新读取。");
  }
  const denied = await requireHostUrl(url, { tabId: tab.id, userGesture: true });
  signal?.throwIfAborted();
  if (denied) throw new Error(denied);
  return { id: tab.id, url, accepts, signal, documentId: null };
}

async function getBoundTab(target, { pagination = false } = {}) {
  target.signal?.throwIfAborted();
  const tab = await chrome.tabs.get(target.id);
  target.signal?.throwIfAborted();
  if (isTiktokSellerLoginUrl(tab.url) || isTiktokSellerLoginUrl(tab.pendingUrl)) throw new Error(LOGIN_ERROR);
  if (!tab.active || !target.accepts(tab.url)) throw new Error("TikTok Shop 标签已切换或跳转。");
  if (tab.url === target.url) return tab;
  // The order SPA may remove shop_region before the first read, but switching to another region must still fail.
  const nextRegion = normalizedRegion(tab.url);
  const baseRegion = normalizedRegion(target.url);
  const regionCompatible = !nextRegion || !baseRegion || nextRegion === baseRegion;
  if (regionCompatible && (pagination || !nextRegion) &&
      filterUrl(tab.url, pagination) === filterUrl(target.url, pagination)) return tab;
  throw new Error("TikTok Shop 页面或查询条件已变化，请重新读取。");
}

async function inject(target, func, args, options) {
  const tab = await getBoundTab(target, options);
  const locator = target.documentId ? { documentIds: [target.documentId] } : { frameIds: [0] };
  target.signal?.throwIfAborted();
  const outcomes = await chrome.scripting.executeScript({
    target: { tabId: target.id, ...locator }, world: "ISOLATED", func,
    args: [{ ...args, expectedUrl: tab.url }],
  });
  target.signal?.throwIfAborted();
  const [outcome] = outcomes;
  if (outcomes.length !== 1 || outcome?.frameId !== 0 || !outcome.documentId ||
      (target.documentId && outcome.documentId !== target.documentId) || !outcome.result) {
    throw new Error("未能验证 TikTok Shop 标签的数据来源，请重新读取。");
  }
  target.documentId = outcome.documentId;
  target.url = tab.url;
  return outcome.result;
}

async function waitForPage(target, kind, { oldKey, opened = false, expectedShop } = {}) {
  const deadline = Date.now() + (opened ? 12000 : 5200);
  const supportsSummary = kind === "finance" || kind === "marketing" || kind === "orders";
  let snapshot;
  do {
    snapshot = await inject(target, operateTiktokSellerData, { kind, expectedShop }, { pagination: Boolean(oldKey) });
    if (!snapshot.ok && snapshot.code !== "loading") throw new Error(snapshot.error);
    if (snapshot.ok && (oldKey
      ? snapshot.records.length && snapshot.pageKey !== oldKey
      : snapshot.records.length || supportsSummary &&
        (Object.keys(snapshot.stats || {}).length || snapshot.emptyMessage || (snapshot.overview || []).length))) {
      return snapshot;
    }
    // The seller can show an empty table before its initial fetch returns rows.
    await waitForTiktok(target.signal, 250);
  } while (Date.now() < deadline);
  if (oldKey) return null;
  if (snapshot?.ok) return snapshot;
  throw new Error(snapshot?.error || "TikTok Shop 页面数据加载超时。");
}

export async function readTiktokSellerData({ tab, kind, allPages = false, opened = false, signal, onProgress } = {}) {
  kind ||= tiktokSellerDataPage(tab?.url)?.kind;
  const target = await bind(tab, url => canReadTiktokSellerData(url, kind), signal);
  const sourceUrl = target.url;
  const first = await waitForPage(target, kind, { opened });
  const records = [];
  const pageKeys = new Set();
  const warnings = [...(first.warnings || [])];
  const firstFilters = JSON.stringify(first.filters);
  let page = first;
  let pages = 0;
  function append() {
    pages++;
    pageKeys.add(page.pageKey);
    records.push(...page.records.map(row => ({ ...row, page: page.page || pages })));
    onProgress?.({ pages, count: records.length });
  }
  append();

  while (allPages && page.next && pages < PAGE_LIMIT) {
    let result;
    try {
      const advance = await inject(target, operateTiktokSellerData, {
        kind, action: "next-page", expectedPageKey: page.pageKey, expectedShop: first.shop,
      });
      if (!advance.ok) throw new Error(advance.error);
      result = await waitForPage(target, kind, { oldKey: page.pageKey, expectedShop: first.shop });
      if (!result || pageKeys.has(result.pageKey)) throw new Error("翻页后数据没有更新。");
      if (JSON.stringify(result.filters) !== firstFilters) throw new Error("翻页时筛选条件发生变化。");
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === "AbortError") throw error;
      warnings.push((error?.message || String(error)) + " 已保留之前读取的记录。");
      break;
    }
    page = result;
    warnings.push(...(page.warnings || []));
    append();
  }
  if (page.next && pages === PAGE_LIMIT) warnings.push("已到每次读取 25 页的上限。");
  signal?.throwIfAborted();
  return {
    platform: "tiktok-shop", kind, sourceUrl, title: first.title, shop: first.shop || null,
    collectedAt: new Date().toISOString(), pages, total: first.total ?? null, hasMore: Boolean(page.next),
    records, filters: first.filters || [], sections: first.sectionHeadings || [], stats: first.stats || {},
    overview: first.overview || [], emptyMessage: first.emptyMessage, warnings: [...new Set(warnings)],
  };
}

function csvCell(input) {
  const value = String(input ?? "");
  const formula = typeof input === "string" && /^[\s\u0000-\u001f]*[=+@-]/u.test(value);
  return '"' + ((formula ? "'" : "") + value).replaceAll('"', '""') + '"';
}

export function tiktokSellerCsv(report) {
  const records = report.records.map(record => ({
    "记录类型": "记录", "表格": record.table, "页码": record.page,
    ...Object.fromEntries(Object.entries(record.fields).map(([key, value]) => ["页面 · " + key, value])),
  }));
  for (const [metric, value] of Object.entries(report.stats || {})) {
    records.push({ "记录类型": "指标", "项目": metric, "内容": value });
  }
  for (const item of report.overview || []) records.push({ "记录类型": "页面概况", "内容": item });
  records.push({
    "记录类型": "来源", "表格": report.title, "页码": report.pages,
    "来源": report.sourceUrl, "筛选": report.filters?.join(" · "),
    "内容": [report.emptyMessage, ...(report.warnings || [])].filter(Boolean).join(" · "),
    ...(report.shop?.name ? { "店铺": report.shop.name } : {}),
    ...(report.shop?.region ? { "站点": report.shop.region } : {}),
  });
  const columns = [...new Set(records.flatMap(record => Object.keys(record)))];
  return "\ufeff" + [columns.map(csvCell).join(","), ...records.map(record =>
    columns.map(column => csvCell(record[column])).join(","))].join("\r\n");
}
