import { dayInChina } from "../../daily-operations/history.js";
import { isTemuCampaignGroup, temuCampaignMarket } from "../hosted/campaigns/markets.js";
import { waitForTemu } from "../workflow-tab.js";

export const temuEffectiveCampaignsUrl = "https://agentseller.temu.com/activity/marketing-activity/log";

// The drawer is a read-only search on Temu's existing, effective promotions.
export function operateTemuEffectiveCampaignSku({
  expectedUrl, expectedAccount, expectedSite, skuId, spuId, today, nonce, action = "inspect",
} = {}) {
  const pending = (step) => ({ ok: true, pending: true, step });
  const error = (issue) => ({ ok: false, issue });
  const compact = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const text = node => compact(node?.innerText ?? node?.textContent);
  const visible = node => node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden";
  const nodes = (scope, selector) => [...scope.querySelectorAll(selector)].filter(visible);
  const leaves = elements => elements.filter(node => !elements.some(other => node !== other && node.contains(other)));
  const unique = elements => elements.length === 1 ? elements[0] : null;
  const exact = (scope, label, selector = "button,span,div,a,li,label,h1,h2,h3,[role='heading']") =>
    unique(leaves(nodes(scope, selector).filter(node => text(node) === label)));
  const cleanSite = value => compact(value).replace(/站点?$/u, "");
  const validId = value => /^[1-9]\d{4,23}$/u.test(value || "");
  const day = value => /^\d{4}-\d{2}-\d{2}$/u.test(value || "") && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
  const label = "商品生效的活动";
  if (window.top !== window || location.href !== expectedUrl || location.origin !== "https://agentseller.temu.com" ||
      !/^\/activity\/marketing-activity\/log\/?$/u.test(location.pathname) || !validId(skuId) || !validId(spuId) ||
      !expectedSite || !day(today) || !/^[0-9a-f-]{36}$/u.test(nonce || ""))
    return error("活动报名记录页面或目标 SKU 无法核实。");
  const account = nodes(document, '[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .map(text).find(name => name.length <= 80 && /[\p{L}\p{N}]/u.test(name) &&
      !/^(?:n\/a|undefined|null|正在加载|加载中|loading)(?:[.…\s]*)$/iu.test(name));
  if (!account) return pending("shop");
  if (account !== compact(expectedAccount)) return error("活动报名记录与指定店铺不一致。");

  const inputSelector = 'input[placeholder="请输入，多个请空格或逗号隔开"],input[placeholder="请输入,多个请空格或逗号隔开"]';
  const drawer = unique(leaves(nodes(document, '[role="dialog"],[aria-modal="true"],[data-testid="beast-core-drawer"],[class*="DRW_content_"]')
    .filter(node => exact(node, label) && exact(node, "ID查询") && nodes(node, inputSelector).length === 1)));
  const click = node => {
    const target = node?.closest("button,[role='button'],a,li,[role='option']") || node;
    if (!target || target.closest('[disabled],[aria-disabled="true"]') || target.matches("[type='submit']") && target.form) return false;
    if (target.matches("a[href]")) {
      const url = new URL(target.href, location.href);
      if (url.origin !== location.origin || url.pathname !== location.pathname) return false;
    }
    target.click();
    return true;
  };
  if (action === "open") {
    if (drawer) return { ok: true };
    return click(exact(document, label)) ? { ok: true } : pending("open");
  }
  if (!drawer) return pending("drawer");

  const input = unique(nodes(drawer, inputSelector));
  const typeLabel = exact(drawer, "ID查询");
  const typeSelector = "select,[role='combobox'],[data-testid='beast-core-select-header'],input[readonly]";
  let typeControl;
  for (let parent = typeLabel?.parentElement; parent && parent !== drawer; parent = parent.parentElement) {
    const controls = nodes(parent, typeSelector).filter(node => node !== input);
    typeControl = unique(controls.filter(node => !controls.some(other => node !== other && other.contains(node))));
    if (typeControl) break;
  }
  const currentType = text(typeControl?.selectedOptions?.[0]) ||
    compact(typeControl?.querySelector("input")?.value || typeControl?.value) || text(typeControl);
  if (action === "open-type") {
    if (currentType === "SKU ID" || typeControl?.matches("select")) return { ok: true };
    return click(typeControl) ? { ok: true } : pending("id-type");
  }
  if (action === "choose-sku") {
    if (currentType === "SKU ID") return { ok: true };
    if (typeControl?.matches("select")) {
      const option = unique([...typeControl.options].filter(item => !item.disabled && text(item) === "SKU ID"));
      if (!option) return pending("id-type");
      typeControl.value = option.value;
      typeControl.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    const menuId = typeControl?.getAttribute("aria-controls") || typeControl?.querySelector("[aria-controls]")?.getAttribute("aria-controls");
    const attached = menuId && document.getElementById(menuId);
    const menus = attached && visible(attached) ? [attached]
      : leaves(nodes(document, "[role='listbox'],[data-testid='beast-core-select-options'],[class*='ST_dropdown_']"));
    const menu = unique(menus);
    const option = menu && exact(menu, "SKU ID", "[role='option'],[data-testid='beast-core-select-option'],[class*='ST_option_']");
    return click(option) ? { ok: true } : pending("sku-option");
  }
  if (currentType !== "SKU ID" || !input) return pending("id-type-confirmation");
  if (action === "fill") {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, skuId);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  }
  if (input.value.trim() !== skuId) return pending("sku-confirmation");

  const busy = "[aria-busy='true'],[role='progressbar'],[data-testid='beast-core-loading'],[class*='SPN_spinning_']";
  const loading = drawer.matches(busy) || nodes(drawer, busy).length > 0;
  const tables = nodes(drawer, "table,[role='table'],[role='grid']");
  const headerRows = table => nodes(table, "tr,[role='row']").filter(row =>
    [...row.children].some(cell => cell.matches("th,[role='columnheader']")));
  const headerTable = unique(tables.filter(table => {
    const labels = headerRows(table).flatMap(row => [...row.children].map(text));
    return ["商品信息", "生效站点", "场次信息", "活动类型&名称"].every(label => labels.includes(label));
  }));
  if (!headerTable) return pending("campaign-table");
  const indexes = {};
  const grid = [];
  for (const [line, row] of headerRows(headerTable).entries()) {
    const occupied = grid[line] ||= [];
    let col = 0;
    for (const cell of row.children) {
      while (occupied[col] !== undefined) col++;
      const height = Math.min(8, Math.max(1, Number(cell.getAttribute("rowspan") || cell.getAttribute("aria-rowspan")) || 1));
      const width = Math.min(24, Math.max(1, Number(cell.getAttribute("colspan") || cell.getAttribute("aria-colspan")) || 1));
      const name = text(cell);
      if (["商品信息", "生效站点", "场次信息", "活动类型&名称"].includes(name)) {
        if (Object.hasOwn(indexes, name)) return error("生效活动表的商品、站点或场次列不唯一。");
        indexes[name] = col;
      }
      for (let offset = 0; offset < height; offset++) {
        const next = grid[line + offset] ||= [];
        for (let index = col; index < col + width; index++) next[index] = name;
      }
      col += width;
    }
  }
  const bodyRows = table => nodes(table, "tbody tr,[role='row']").filter(row =>
    [...row.children].some(cell => cell.matches("td,[role='cell'],[role='gridcell']")));
  const inTable = bodyRows(headerTable);
  const wrapper = headerTable.parentElement?.parentElement;
  const splitTable = !inTable.length && unique(tables.filter(table => table !== headerTable &&
    wrapper?.contains(table) && !headerRows(table).length && bodyRows(table).length));
  const rows = (splitTable ? bodyRows(splitTable) : inTable).map(row => [...row.children].map(text));
  const totalMatch = /共有?\s*([\d,]+)\s*条/u.exec(text(drawer));
  const total = totalMatch ? Number(totalMatch[1].replaceAll(",", "")) : null;
  const signature = JSON.stringify([total, rows]);
  const key = Symbol.for("pagelens.temu.effective-campaign-sku");
  if (action === "query") {
    if (loading) return pending("query-ready");
    if (window[key]) return error("该页面已有活动 SKU 查询，请重新打开核对页。");
    const state = { drawer, nonce, skuId, spuId, signature, loadingSeen: false, observer: null };
    const observer = new MutationObserver(() => {
      state.loadingSeen ||= drawer.matches(busy) || nodes(drawer, busy).length > 0;
    });
    state.observer = observer;
    window[key] = state;
    observer.observe(drawer, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "aria-busy", "style", "hidden"] });
    if (click(exact(drawer, "查询"))) return { ok: true };
    observer.disconnect();
    delete window[key];
    return pending("query-ready");
  }
  if (action !== "inspect") return error("不支持此生效活动核对操作。");
  const state = window[key];
  if (state?.drawer !== drawer || state.nonce !== nonce || state.skuId !== skuId || state.spuId !== spuId)
    return pending("query-proof");
  if (loading) {
    state.loadingSeen = true;
    return pending("query-response");
  }
  if (signature === state.signature && !state.loadingSeen) return pending("query-response");

  let resolved = null;
  for (const row of rows) {
    const info = row[indexes.商品信息] || "";
    const id = /SPU\s*ID\s*:\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1];
    const explicitSku = /SKU\s*ID\s*:\s*([1-9]\d{4,23})\b/iu.exec(info)?.[1];
    if (id !== spuId || explicitSku && explicitSku !== skuId ||
        cleanSite(row[indexes.生效站点]) !== cleanSite(expectedSite)) continue;
    const range = /(\d{4}-\d{2}-\d{2})\s*[~～至—–-]\s*(\d{4}-\d{2}-\d{2})/u.exec(row[indexes.场次信息] || "");
    const [, from, through] = range || [];
    const activityName = row[indexes["活动类型&名称"]];
    if (!day(from) || !day(through) || today < from || today > through || !activityName ||
        /^(?:-|暂无数据|暂无活动)$/u.test(activityName)) continue;
    if (!explicitSku && (total !== 1 || rows.length !== 1)) continue;
    resolved = { skuId, spuId, site: expectedSite, activityName, from, through, source: "temu-effective-campaigns" };
    break;
  }
  state.observer.disconnect();
  return { ok: true, proof: resolved };
}

export async function verifyTemuActiveCampaignSku({ api = globalThis.chrome, windowId, account, site, skuId, spuId,
  signal, reportProgress, now = Date.now, pause = waitForTemu } = {}) {
  const country = temuCampaignMarket(site);
  if (!account || !country || isTemuCampaignGroup(country) || !skuId || !spuId)
    return { proof: null, issue: "未能核实同店、同站点的 SKU 与 SPU 关系。" };
  const nonce = crypto.randomUUID();
  const today = dayInChina(now());
  let tab;
  try {
    signal?.throwIfAborted();
    tab = await api.tabs.create({ url: temuEffectiveCampaignsUrl, active: false,
      ...(Number.isSafeInteger(windowId) && { windowId }) });
    await reportProgress?.({ step: "核对指定 SKU 已生效的活动", tabId: tab.id });
    const run = async (action, deadline) => {
      do {
        signal?.throwIfAborted();
        const current = await api.tabs.get(tab.id);
        if (current.url === "about:blank" || current.pendingUrl || current.status === "loading") {
          await pause(signal, 250);
          continue;
        }
        const [reply] = await api.scripting.executeScript({ world: "ISOLATED", target: { tabId: tab.id, frameIds: [0] },
          func: operateTemuEffectiveCampaignSku, args: [{
            expectedUrl: current.url, expectedAccount: account, expectedSite: country, skuId, spuId, today, nonce, action,
          }] });
        if (reply?.frameId !== 0 || !reply.result) return { ok: false, issue: "未能读取指定 SKU 的生效活动页面。" };
        if (!reply.result.ok || !reply.result.pending) return reply.result;
        await pause(signal, 250);
      } while (now() < deadline);
      return { ok: false, issue: "Temu 未在指定 SKU 查询后返回可核实的生效活动。" };
    };
    const deadline = now() + 40_000;
    for (const action of ["open", "open-type", "choose-sku", "fill", "query", "inspect"]) {
      const result = await run(action, deadline);
      if (!result.ok) return { proof: null, issue: result.issue };
      if (action === "inspect") return { proof: result.proof, ...(!result.proof && {
        issue: "未找到与指定 SKU、店铺和经营站点一致的当前生效活动。",
      }) };
    }
  } catch (error) {
    signal?.throwIfAborted();
    return { proof: null, issue: "暂时无法核实指定 SKU 的生效活动记录。" };
  } finally {
    if (tab?.id) await api.tabs.remove(tab.id).catch(() => {});
  }
}
