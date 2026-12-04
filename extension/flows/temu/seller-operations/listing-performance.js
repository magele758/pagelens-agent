import { operateTemuSellerData } from "./page-state.js";
import { isTemuCampaignGroup, temuCampaignMarket } from "../hosted/campaigns/markets.js";
import { waitForTemu } from "../workflow-tab.js";

export const temuListingPerformanceUrl = "https://agentseller.temu.com/main/flux-analysis";

// Runs inside the seller tab. Scope every control to the per-product table.
export function inspectTemuListingPerformance({ expectedUrl, expectedAccount, expectedSite, action = "inspect" } = {}) {
  const error = (code, issue) => ({ ok: false, code, issue });
  const visible = node => node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden";
  const text = node => String(node?.innerText ?? node?.textContent ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const nodes = (scope, selector) => [...scope.querySelectorAll(selector)].filter(visible);
  if (window.top !== window || location.href !== expectedUrl || location.origin !== "https://agentseller.temu.com" ||
      !/^\/main\/flux-analysis\/?$/u.test(location.pathname))
    return error("page-changed", "Temu 商品流量页面已变化。");
  const header = nodes(document, '[class*="account-info_mallInfo__"]');
  const identities = new Set((header.length ? header : nodes(document, '._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]'))
    .map(text).filter(name => name && name.length <= 120));
  if (identities.size !== 1 || !identities.has(String(expectedAccount || "").normalize("NFKC").replace(/\s+/gu, " ").trim()))
    return error("shop-unverified", "尚未核实商品流量页面所属店铺。");

  const labelOf = node => text(node).replace(/\s+/gu, "").replace(/:$/u, "");
  const leafLabels = (scope, label) => nodes(scope, "button,span,div,label,li,[role='tab'],[role='radio']")
    .filter(node => labelOf(node) === label && ![...node.children].some(child => labelOf(child) === label));
  const regions = new Set();
  let filtersFound = false;
  const idLabels = leafLabels(document, "商品ID查询");
  for (const label of idLabels) {
    for (let node = label.parentElement; node && node !== document.body; node = node.parentElement) {
      if (leafLabels(node, "首次加入站点日期").length !== 1 || leafLabels(node, "站点").length !== 1) continue;
      filtersFound = true;
      const headings = nodes(node, "th,[role='columnheader']").map(labelOf);
      // Fixed headers and pinned columns can live in separate tables.
      if (leafLabels(node, "近30日").length === 1 && ["商品信息", "商品情况"].every(heading => headings.includes(heading))) {
        regions.add(node);
        break;
      }
    }
  }
  if (regions.size !== 1) return error("loading", filtersFound
    ? "已找到商品明细筛选，仍无法唯一核实商品情况表头和近 30 日控件。"
    : "尚未找到同时包含商品 ID、经营站点及首次加入站点日期的商品级查询区。");
  const [region] = regions;
  const busy = "[aria-busy='true'],[role='progressbar'],[data-testid='beast-core-loading'],[class*='SPN_spinning_']";
  if (region.matches(busy) || nodes(region, busy).length)
    return error("loading", "Temu 正在加载商品流量明细。");

  const siteLabel = leafLabels(region, "站点")[0];
  const siteSelector = "select,[role='combobox'],[data-testid='beast-core-select-header'],[data-testid='beast-core-select-htmlInput'],input[readonly]";
  let siteGroup;
  for (let node = siteLabel.parentElement; node && node !== region; node = node.parentElement) {
    if (nodes(node, siteSelector).length) {
      siteGroup = node;
      break;
    }
  }
  const normalizeSite = value => value.toLowerCase().replace(/\s+/gu, "").replace(/站点?$/u, "");
  const siteControls = siteGroup ? nodes(siteGroup, siteSelector) : [];
  const selectedSite = siteGroup && [
    ...siteControls.map(node => text(node.selectedOptions?.[0]) || (node.readOnly ? node.value : "") || text(node)),
    text(siteGroup).replace(/^站点\s*[:：]?\s*/u, ""),
  ].some(value => normalizeSite(value) === normalizeSite(expectedSite || ""));

  const click = node => {
    const target = node?.closest("button,[role='button'],[role='tab'],[role='radio']") || node;
    if (!target || !region.contains(target) || target.disabled || target.getAttribute("aria-disabled") === "true" ||
        target.closest("a[href]") || target.matches("[type='submit']") && target.form) return false;
    target.click();
    return true;
  };
  if (action === "select-30-days")
    return click(leafLabels(region, "近30日")[0]) ? { ok: true }
      : error("filter-unverified", "未能执行商品明细的近 30 日筛选。");
  if (action === "query") {
    if (!selectedSite) return error("site-unverified", "商品流量查询前尚未核实当前站点。");
    const buttons = leafLabels(region, "查询");
    return buttons.length === 1 && click(buttons[0]) ? { ok: true }
      : error("filter-unverified", "未能唯一核实商品明细查询控件。");
  }
  if (action === "open-site" || action === "choose-site") {
    if (!expectedSite) return error("site-unverified", "任务未指定可核实的经营站点。");
    if (selectedSite) return { ok: true };
    const controls = siteControls.filter(node => !siteControls.some(other => node !== other && other.contains(node)));
    const control = controls.length === 1 ? controls[0] : null;
    if (!control) return error("site-unverified", "未能唯一核实商品流量的站点控件。");
    if (control.matches("select")) {
      if (action === "open-site") return { ok: true };
      const options = [...control.options].filter(option => !option.disabled && normalizeSite(text(option)) === normalizeSite(expectedSite));
      if (options.length !== 1) return error("site-not-offered", `Temu 商品流量报表的站点列表未提供${expectedSite}站。`);
      control.value = options[0].value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (action === "open-site") return click(control) ? { ok: true }
      : error("site-unverified", "未能打开商品流量的站点下拉。");

    const panelId = control.getAttribute("aria-controls") || control.querySelector("[aria-controls]")?.getAttribute("aria-controls");
    const panel = panelId && document.getElementById(panelId);
    const panels = panel && visible(panel) ? [panel] : nodes(document,
      "[role='listbox'],[data-testid='beast-core-select-options'],[class*='ST_dropdown_']");
    const scopedPanels = panels.filter(node => !panels.some(other => other !== node && node.contains(other)));
    if (scopedPanels.length !== 1) return error("site-unverified", "站点下拉尚未显示可唯一核实的菜单。");
    const [menu] = scopedPanels;
    const options = nodes(menu, "[role='option'],[data-testid='beast-core-select-option'],[class*='ST_option_']")
      .filter(option => normalizeSite(text(option)) === normalizeSite(expectedSite) &&
        option.getAttribute("aria-disabled") !== "true" && !option.closest("a[href]"));
    const matches = options.filter(option => !options.some(other => other !== option && option.contains(other)));
    if (matches.length === 1) {
      matches[0].click();
      return { ok: true };
    }
    const searchSelector = "input:not([readonly]):not([disabled]):not([type='hidden'])";
    const searches = [...new Set([...nodes(menu, searchSelector), ...nodes(control, searchSelector),
      ...(control.matches(searchSelector) ? [control] : [])])];
    if (searches.length === 1) {
      const [search] = searches;
      if (search.value.trim() !== expectedSite) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(search, expectedSite);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (/(?:无结果|未找到|暂无数据)/u.test(text(menu))) {
        return error("site-not-offered", `Temu 商品流量报表搜索${expectedSite}站显示无结果。`);
      }
    }
    return error("site-unverified", `站点下拉尚未返回可核实的${expectedSite}站选项。`);
  }
  if (action !== "inspect") return error("unsupported", "不支持此商品流量操作。");
  if (!expectedSite || !selectedSite) return error("site-unverified", "商品级流量明细未明确限定到当前经营站点。");

  const matches = [...text(region).matchAll(/统计时间\s*:\s*(?:北京时间\s*)?(\d{4}-\d{2}-\d{2})\s*[~～至—–-]\s*(\d{4}-\d{2}-\d{2})/gu)];
  const windows = [...new Set(matches.map(match => JSON.stringify(match.slice(1))))];
  if (windows.length !== 1)
    return error("period-unverified", "尚未读到可唯一核实的商品明细统计日期。");
  const [from, through] = JSON.parse(windows[0]);
  const totalMatch = /共有?\s*([\d,]+)\s*条/u.exec(text(region));
  const total = totalMatch ? Number(totalMatch[1].replaceAll(",", "")) : null;
  return { ok: true, account: expectedAccount, site: expectedSite, from, through, total,
    empty: total === 0 && /暂无数据/u.test(text(region)) };
}

const amount = value => typeof value === "string" && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(value)
  && Number.isSafeInteger(Number(value.replaceAll(",", ""))) ? Number(value.replaceAll(",", "")) : undefined;

export function listingPerformanceReports(scope, records) {
  const rows = { SKC: [], SKU: [] };
  const tables = new Set();
  for (const { table, fields } of records) {
    if (!fields?.商品信息 || !["商品情况 / 曝光量", "商品情况 / 点击量", "支付情况 / 支付件数"]
      .every(label => Object.hasOwn(fields, label))) continue;
    const info = fields.商品信息.normalize("NFKC");
    const skcId = /(?:商品)?SKC\s*ID\s*:\s*([1-9]\d{0,23})\b/iu.exec(info)?.[1];
    const skuId = /(?:商品)?SKU\s*ID\s*:\s*([1-9]\d{0,23})\b/iu.exec(info)?.[1];
    const id = skuId || skcId;
    if (!id) continue;
    tables.add(table);
    rows[skuId ? "SKU" : "SKC"].push({ id, exposures: amount(fields["商品情况 / 曝光量"]),
      clicks: amount(fields["商品情况 / 点击量"]), unitsSold: amount(fields["支付情况 / 支付件数"]) });
  }
  if (tables.size > 1) return { issue: "商品流量页面存在多个无法区分的商品指标表格。" };
  const grain = rows.SKC.length && !rows.SKU.length ? "SKC" : rows.SKU.length && !rows.SKC.length ? "SKU" : null;
  if (!grain) return { issue: "商品明细没有可唯一关联的 SKC 或 SKU 指标。" };
  const { account, site, from, through } = scope;
  const report = { account, site: temuCampaignMarket(site), from, through, grain, rows: rows[grain] };
  return { traffic: report, sales: report };
}

export async function readTemuListingPerformance({ tabId, expectedAccount, expectedSite, action = "inspect", expectedPageKey },
  api = globalThis.chrome) {
  const tab = await api.tabs.get(tabId);
  const evaluate = async (func, args) => {
    const [reply] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "ISOLATED", func, args });
    if (reply?.frameId !== 0 || !reply.result) throw Error("未能读取 Temu 商品级流量。");
    return reply.result;
  };
  const scope = { expectedUrl: tab.url, expectedAccount, expectedSite, action: action === "next-page" ? "inspect" : action };
  const first = await evaluate(inspectTemuListingPerformance, [scope]);
  if (!first.ok) return first;
  if (action === "next-page")
    return evaluate(operateTemuSellerData, [{ expectedUrl: tab.url, kind: "product-performance", action, expectedPageKey }]);
  if (action !== "inspect") return first;
  if (first.empty) return { ...first, issue: `Temu 商品级流量明细在 ${first.from} 至 ${first.through} 显示 0 条数据。` };
  const table = await evaluate(operateTemuSellerData, [{ expectedUrl: tab.url, kind: "product-performance" }]);
  const last = await evaluate(inspectTemuListingPerformance, [scope]);
  if (!table.ok || table.warnings?.length || JSON.stringify(last) !== JSON.stringify(first))
    return { ok: false, code: "scope-changed", issue: "读取期间商品明细的店铺、日期或分页尚未稳定。" };
  return { ...first, ...listingPerformanceReports(first, table.records), page: table.page, next: table.next, pageKey: table.pageKey };
}

export async function readTemuPerformance({ api = globalThis.chrome, windowId, account, site, signal, reportProgress } = {}) {
  const market = temuCampaignMarket(site);
  const incomplete = issue => ({ issues: [issue] });
  if (!account || !market || isTemuCampaignGroup(market))
    return incomplete("尚未确定需要核对商品指标的店铺和单一经营站点。");
  if (!await api.permissions.contains({ origins: ["https://agentseller.temu.com/*"] }))
    return incomplete("插件还没有读取 Temu 卖家页面的权限。");

  let tab;
  try {
    signal?.throwIfAborted();
    tab = await api.tabs.create({ url: temuListingPerformanceUrl, active: false,
      ...(Number.isSafeInteger(windowId) && { windowId }) });
    await reportProgress?.({ step: "核对 Temu 近 30 日商品指标", detail: market, tabId: tab.id });
    const wait = async (action, milliseconds, verified = () => true) => {
      const deadline = Date.now() + milliseconds;
      let result;
      do {
        signal?.throwIfAborted();
        result = await readTemuListingPerformance({ tabId: tab.id, expectedAccount: account, expectedSite: market, action }, api);
        if (result.ok && verified(result) || result.code === "site-not-offered") return result;
        await waitForTemu(signal, 300);
      } while (Date.now() < deadline);
      return result;
    };

    const range = await wait("select-30-days", 16_000);
    if (!range.ok) return incomplete(range.issue);
    const opened = await wait("open-site", 5000);
    if (!opened.ok) return incomplete(opened.issue);
    const selected = await wait("choose-site", 5000);
    if (!selected.ok) return incomplete(selected.issue);
    const queried = await wait("query", 5000);
    if (!queried.ok) return incomplete(queried.issue);
    const data = await wait("inspect", 12_000);
    if (!data.traffic || !data.sales) return incomplete(data.issue || "商品流量明细未返回可关联的 SKU 或 SKC 指标。");
    const { traffic, sales } = data;
    let current = data;
    while (current.next && current.pageKey) {
      signal?.throwIfAborted();
      const prior = current;
      const turn = await readTemuListingPerformance({ tabId: tab.id, expectedAccount: account,
        expectedSite: market, action: "next-page", expectedPageKey: prior.pageKey }, api);
      if (!turn.ok) break;
      const changed = page => page.pageKey !== prior.pageKey && (!Number.isInteger(prior.page) || page.page === prior.page + 1);
      current = await wait("inspect", 12_000, changed);
      if (!current.ok || !changed(current) || !current.traffic || !current.sales || current.total !== data.total ||
        current.from !== data.from || current.through !== data.through || current.traffic.grain !== traffic.grain) break;
      await reportProgress?.({ step: "读取 Temu 商品流量明细", detail: `第 ${current.page || "下一"} 页`, tabId: tab.id });
      traffic.rows.push(...current.traffic.rows);
      if (sales.rows !== traffic.rows) sales.rows.push(...current.sales.rows);
    }
    const readCount = new Set(traffic.rows.map(row => row.id)).size;
    return { traffic: data.traffic, sales: data.sales, issues: data.total != null && readCount < data.total
      ? [`Temu 明细当前核对到 ${readCount} / ${data.total} 项，缺少的商品指标会保留待核对。`] : [] };
  } catch (error) {
    signal?.throwIfAborted();
    return incomplete("暂时无法读取 Temu 商品级流量明细。");
  } finally {
    if (tab?.id) await api.tabs.remove(tab.id).catch(() => {});
  }
}
