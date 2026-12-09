// Executed in the seller tab. Keep this function independent of extension state.
export function operateTemuSellerData({
  expectedUrl, kind, action = "read", expectedPageKey, inventoryAccount, inventoryScope = "all", scrollTop, pageSizeChoice = 500, targetPage,
  inventoryDiagnostics = false,
} = {}) {
  const inventory = Boolean(inventoryAccount);
  const origin = location.origin;
  if (location.href !== expectedUrl || !["https://agentseller.temu.com", "https://seller.kuajingmaihuo.com",
      "https://ads.temu.com"].includes(origin)) {
    return { ok: false, code: "page-changed", error: "Temu 页面已切换，请回到要读取的页面。" };
  }

  const compact = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  const text = node => compact(node?.innerText ?? node?.textContent);
  const visibility = new WeakMap();
  const rendered = node => {
    if (!node?.isConnected) return false;
    if (node.nodeType !== 1) return true;
    if (visibility.has(node)) return visibility.get(node);
    const style = getComputedStyle(node);
    const visible = !node.hidden && node.getAttribute("aria-hidden") !== "true" && style.display !== "none" &&
      style.visibility !== "hidden" && style.visibility !== "collapse" && (!node.parentElement || rendered(node.parentElement));
    visibility.set(node, visible);
    return visible;
  };
  const modalSelector = '[data-testid="beast-core-modal"]';
  const dialogSelector = `dialog[open],[aria-modal="true"],[role="dialog"],${modalSelector}`;
  function dismissInventoryPrompt() {
    const visible = node => rendered(node) && !node.closest("[inert]");
    const titleMatches = (root, selector, matches) => [root, ...root.querySelectorAll("div,span,p,h1,h2,h3,h4")].some(node =>
      visible(node) && node.closest(selector) === root && matches(text(node)));
    const controlMatches = (control, scope, root) => visible(control) && control.getClientRects().length &&
      !control.closest('[disabled],[aria-disabled="true"]') && control.closest(scope) === root;
    const clickKey = Symbol.for("pagelens.temu.inventoryPromptState");
    function close(control, next) {
      const state = window[clickKey] ??= { closed: new WeakSet() };
      if (!state.closed.has(control)) {
        state.closed.add(control);
        if (next) state.followUp = next;
        control.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      }
      return { ok: false, code: "loading", error: "正在关闭 Temu 提示。" };
    }
    const normalizeCopy = value => value.normalize("NFKC").replace(/\s+/gu, "");
    const modals = [...document.querySelectorAll(modalSelector)].filter(visible);
    const growthTitle = /^商品提效,预计最高带来\d+(?:\.\d+)?%\+?流量增长$/u;
    const growthPrompt = root => titleMatches(root, modalSelector, title => growthTitle.test(normalizeCopy(title)));
    const abandonCopy = /^放弃将可能影响商品流量[,。]?确定放弃调整价格[?。]?$/u;
    const dialogs = [...document.querySelectorAll(dialogSelector)].filter(visible);
    const confirms = dialogs.filter(dialog =>
      titleMatches(dialog, dialogSelector, title => abandonCopy.test(normalizeCopy(title))));
    if (confirms.length) {
      const [confirm] = confirms;
      const previous = window[clickKey]?.followUp;
      const followsClose = previous?.shop === inventoryAccount && previous.url === expectedUrl &&
        performance.now() - previous.clickedAt <= 15_000;
      const outer = confirm.parentElement?.closest(modalSelector);
      if (confirms.length === 1 && (followsClose || outer && growthPrompt(outer))) {
        const choices = [...confirm.querySelectorAll('button,[role="button"]')].filter(control =>
          controlMatches(control, dialogSelector, confirm) && text(control) === "放弃调整" &&
          (!control.closest("form") || control.type === "button"));
        if (choices.length === 1) return close(choices[0]);
      }
      return { ok: false, code: "dialog-open", error: "Temu 调价确认提示尚未关闭。" };
    }
    const messageHeaderSelector = '[class*="new-bell_header__"]';
    const titles = /^(?:您的商品可调价提效|商品降价弹窗)$/u;
    let prompt, closeSelector;
    const [modal] = modals;
    const singleModal = modals.length === 1 && dialogs.every(dialog => dialog.contains(modal));
    const growth = singleModal && growthPrompt(modal);
    if (singleModal && (growth || titleMatches(modal, modalSelector, title => titles.test(title)))) {
      [prompt] = modals;
      closeSelector = 'svg[data-testid="beast-core-modal-icon-close"][class*="MDL_headerCloseIcon_"]';
    } else if (!dialogs.length) {
      const headers = [...document.querySelectorAll(messageHeaderSelector)].filter(header => visible(header) &&
        titleMatches(header, messageHeaderSelector, title => title === "全部消息"));
      if (headers.length !== 1) return null;
      [prompt] = headers;
      closeSelector = '[data-testid="beast-core-icon-close"]';
    } else {
      return null;
    }
    const scope = modals.length ? modalSelector : messageHeaderSelector;
    const closeControls = selector => [...prompt.querySelectorAll(selector)].filter(control =>
      controlMatches(control, scope, prompt));
    const icons = closeControls(closeSelector);
    const controls = icons.length ? icons : closeControls('button[type="button"]').filter(button =>
      text(button) === "关闭" || button.getAttribute("aria-label") === "关闭");
    if (controls.length !== 1) return { ok: false, code: "dialog-open", error: "Temu 提示尚未关闭。" };
    const followUp = growth && icons.length === 1
      ? { shop: inventoryAccount, url: expectedUrl, clickedAt: performance.now() } : null;
    return close(controls[0], followUp);
  }
  const viewportStateKey = Symbol.for("pagelens.temu.inventoryViewport");
  const viewportProperty = "min-height";
  function restoreInventoryViewport() {
    const state = window[viewportStateKey];
    if (!state || state.account !== inventoryAccount) return false;
    delete window[viewportStateKey];
    const style = state.node.style;
    if (style.getPropertyValue(viewportProperty) !== `${state.height}px` ||
        style.getPropertyPriority(viewportProperty) !== "important") return false;
    if (state.original) style.setProperty(viewportProperty, state.original, state.priority);
    else style.removeProperty(viewportProperty);
    return true;
  }
  if (inventory) {
    if (window.top !== window || origin !== "https://agentseller.temu.com" || location.pathname.replace(/\/$/u, "") !== "/goods/list")
      return { ok: false, code: "page-changed", error: "Temu 商品列表已跳转。" };
    const identities = [...document.querySelectorAll(
      '[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]',
    )].filter(node => rendered(node) && node.getClientRects().length && !node.closest(dialogSelector))
      .map(node => text(node).normalize("NFKC"));
    // Match the same first visible seller identity used to open the goods-list session.
    // The header also renders nested or secondary shop labels that aren't the active identity.
    const account = identities.find(label => label.length <= 80 && /[\p{L}\p{N}]/u.test(label) &&
      !/^(?:n\/a|undefined|null|正在加载|加载中|loading)(?:[.…\s]*)$/iu.test(label));
    if (!account)
      return { ok: false, code: "loading", error: "正在核实 Temu 店铺名称。" };
    if (account !== inventoryAccount)
      return { ok: false, code: "shop-changed", error: "Temu 商品列表与任务店铺不同。" };
    if (kind === "products" && action === "read") {
      const dismissal = dismissInventoryPrompt();
      if (dismissal) return dismissal;
    }
    if (kind === "products" && action === "inventory-viewport-reset")
      return { ok: true, restored: restoreInventoryViewport() };
  }
  const disabled = node => Boolean(node?.closest("[disabled],[aria-disabled='true'],[inert]")) ||
    /disabled/iu.test(String(node?.className || ""));

  if ([...document.querySelectorAll("input[type='password']")].some(rendered)) {
    return { ok: false, code: "login-required", error: "Temu 会话已失效，请登录后重新读取。" };
  }
  if ([...document.querySelectorAll(dialogSelector)].some(rendered)) {
    return { ok: false, code: "dialog-open", error: "当前有弹窗，请回到列表或报表后读取。" };
  }

  const main = [...document.querySelectorAll("main,[role='main']")].find(rendered) ||
    [...document.querySelectorAll("#app [class*='page-content'],#root [class*='page-content']")].find(rendered) ||
    document.body;

  function tableParts(table) {
    const all = [...table.querySelectorAll("tr,[role='row']")];
    const content = all.filter(row => rendered(row) && row.closest("table,[role='table'],[role='grid']") === table);
    const headings = content.filter(row => row.parentElement?.tagName === "THEAD" ||
      [...row.children].some(cell => cell.matches("th:not([scope='row']),[role='columnheader']")));
    return { table, headings, body: content.filter(row => !headings.includes(row)) };
  }

  function flattened(rows, readCell = text) {
    const expanded = [];
    for (const [index, row] of rows.entries()) {
      const output = expanded[index] ||= [];
      const cells = [...row.children].filter(cell => cell.matches("td,th,[role='cell'],[role='gridcell'],[role='rowheader'],[role='columnheader']"));
      let column = 0;
      for (const cell of cells) {
        while (output[column] !== undefined) column++;
        const colSpan = Math.min(100, Math.max(1, Number(cell.getAttribute("colspan") || cell.getAttribute("aria-colspan")) || 1));
        const rowSpan = Math.min(rows.length - index, Math.max(1, Number(cell.getAttribute("rowspan") || cell.getAttribute("aria-rowspan")) || 1));
        const value = readCell(cell, column).slice(0, 4000);
        for (let rowOffset = 0; rowOffset < rowSpan; rowOffset++) {
          const target = expanded[index + rowOffset] ||= [];
          for (let displacement = 0; displacement < colSpan; displacement++) {
            target[column + displacement] = value;
          }
        }
        column += colSpan;
      }
    }
    return expanded;
  }

  function columnNames(headings, width) {
    const counts = new Map();
    return Array.from({ length: width }, (_, i) => {
      const labels = [...new Set(headings.map(row => row[i]).filter(Boolean))];
      const label = labels.join(" / ") || "列 " + (i + 1);
      const occurrence = (counts.get(label) || 0) + 1;
      counts.set(label, occurrence);
      const controls = /^(操作|勾选|选择|订单操作|Actions?)$/iu.test(labels.at(-1) || "");
      const recipient = kind === "orders" && labels.some(part =>
        /^(收货信息|收件信息|收货人|收件人|买家联系方式|收货地址|联系地址|联系电话|手机号码|收货电话|Recipient|Shipping address|Phone(?: number)?)$/iu.test(part)
      );
      return { label: occurrence === 1 ? label : label + " (" + occurrence + ")", visible: !controls && !recipient };
    });
  }

  function structuredFields(fields) {
    if (kind !== "products" || !fields.商品信息) return fields;
    const value = fields.商品信息;
    const productName = value.match(/^(.*?)\s*类目\s*[:：]/u)?.[1];
    const category = value.match(/类目\s*[:：]\s*(.+?)(?=\s*(?:商品)?(?:SPU|SKC)\s*ID\s*[:：]|$)/iu)?.[1];
    const spu = value.match(/(?:商品)?SPU\s*ID\s*[:：]\s*(\d+)/iu)?.[1];
    const skc = value.match(/(?:商品)?SKC\s*ID\s*[:：]\s*(\d+)/iu)?.[1];
    return {
      ...(productName && { 商品名称: productName.trim() }),
      ...(category && { 类目: category.trim() }),
      ...(spu && { "SPU ID": spu }),
      ...(skc && { "SKC ID": skc }),
      ...fields,
    };
  }

  const busySelector = "[role='progressbar'],[aria-busy='true'],[class*='spinning']";
  if (inventory && (main.matches(busySelector) ||
      [...main.querySelectorAll(busySelector + ",[data-testid='beast-core-loading'],[data-testid='beast-core-spin']")].some(rendered))) {
    return { ok: false, code: "loading", error: "Temu 正在加载商品列表。" };
  }

  const warnings = [];
  const groups = [];
  let productBody, productTableRows = [];
  const rowLimit = inventory ? 10000 : 500;
  const parts = [...main.querySelectorAll("table,[role='grid'],[role='table']")]
    .filter(table => rendered(table) && !table.parentElement?.closest("table,[role='grid'],[role='table']"))
    .map(tableParts);
  const emptyHint = /^(暂无(?:相关)?(?:数据|记录|商品|订单|活动|结果)|未查询到(?:数据|订单|商品)|没有(?:数据|订单|商品)|无数据|No (?:data|results|orders)(?: found)?)[。.!！]?$/iu;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const headings = flattened(part.headings);
    if (!headings.length) continue;
    const headerWidth = Math.max(...headings.map(row => row.length));
    let body = part.body;
    const next = parts[i + 1];
    if (!body.length && next && next.headings.length === 0 && next.body.length) {
      // Temu uses separate fixed headers and scrollable rows for wide seller tables.
      const wrapper = part.table.parentElement?.parentElement;
      const related = wrapper && (wrapper.contains(next.table) || wrapper.parentElement?.contains(next.table));
      const bodyWidth = flattened(next.body.slice(0, 1))[0]?.length;
      if (related || headerWidth === bodyWidth) {
        body = next.body;
        i++;
      }
    }
    if (body.length > rowLimit) warnings.push(inventory ? "可读取的表格行数超过单次上限。" : "表格每页最多读取 500 行。");
    if (inventory && headings.flat().some(value => /^商品信息$/u.test(value)) &&
        headings.flat().some(value => /^SKU\s*ID$/iu.test(value))) {
      productBody = body[0]?.closest("table,[role='grid'],[role='table']") ?? part.table;
      productTableRows = body.filter(row => row.children.length > 1);
    }
    const readRows = body.slice(0, rowLimit);
    const expanded = flattened(readRows);
    const width = Math.max(headerWidth, 0, ...expanded.map(row => row.length));
    const columns = columnNames(headings, width);
    const infoIndex = inventory ? columns.findIndex(column => column.label === "商品信息") : -1;
    const images = infoIndex < 0 ? [] : flattened(readRows, (cell, index) => {
      if (index !== infoIndex) return "";
      const urls = [...cell.querySelectorAll("img,[class*='index-module__img__'][style*='background-image']")]
        .map(image => image.currentSrc || image.getAttribute("src") ||
          /^url\(["']?([^"')]+)["']?\)$/u.exec(image.style.backgroundImage)?.[1]);
      for (const value of urls.filter(Boolean)) {
        try {
          const url = new URL(value, location.href);
          if (url.protocol === "https:" && !url.username && !url.password &&
            /(?:^|\.)kwcdn\.com$/iu.test(url.hostname) && url.pathname.startsWith("/product/") && url.href.length <= 650) {
            if (url.search === "?imageMogr2/thumbnail/60x60") url.search = "imageMogr2/thumbnail/240x240";
            return url.href;
          }
        } catch { /* Placeholder or malformed image. */ }
      }
      return "";
    });
    const records = expanded.flatMap((row, rowIndex) => {
      if (!row.some(Boolean) || new Set(row.filter(Boolean)).size === 1 && emptyHint.test(row.find(Boolean))) return [];
      const fields = Object.fromEntries(columns.flatMap((column, index) =>
        column.visible && (row[index] || !/^列 \d+$/u.test(column.label)) ? [[column.label, row[index] || ""]] : []));
      if (images[rowIndex]?.[infoIndex]) fields.商品主图 = images[rowIndex][infoIndex];
      return [fields];
    });
    const filtered = records.filter(row => Object.values(row).some(Boolean)).map(structuredFields);
    const caption = text(part.table.querySelector("caption")) || part.table.getAttribute("aria-label") ||
      "表格 " + (groups.length + 1);
    if (columns.some(column => !/^列 \d+$/u.test(column.label))) {
      groups.push({ table: compact(caption), records: filtered });
    }
  }

  const lines = String(main.innerText || main.textContent || "").split(/\r?\n/u).map(compact).filter(Boolean);
  const indicatesEmpty = line => emptyHint.test(line) || /^共有?\s*0\s*(条|笔|个)(?:记录|订单|商品)?$/u.test(line);
  const emptyMessage = lines.find(indicatesEmpty) || text([...main.querySelectorAll("p,span,td,[role='status']")].find(
    node => indicatesEmpty(text(node)) && rendered(node)
  )) || undefined;
  if (!inventory && !groups.some(group => group.records.length) && [...main.querySelectorAll(busySelector)].some(rendered)) {
    return { ok: false, code: "loading", error: "Temu 正在加载数据。" };
  }

  function recordsForCampaignCards() {
    const cards = [];
    const seen = new Set();
    const actions = [...main.querySelectorAll("button,a,[role='button']")].filter(rendered).filter(button =>
      /^(报名|查看详情|活动详情|去报名|立即报名|查看|已报名)$/u.test(text(button)));
    for (const button of actions) {
      let node = button.parentElement;
      for (let depth = 0; depth < 5 && node && node !== main; depth++, node = node.parentElement) {
        const block = text(node);
        const controls = actions.filter(action => node.contains(action));
        if (block.length > 1000 || controls.length > 3) break;
        if (!/(活动时间|报名时间|报名截止|申报价格|库存条件|活动站点|\d{2}-\d{2}\s+\d{2}:\d{2})/u.test(block)) continue;
        const title = text(node.querySelector("h1,h2,h3,h4,[role='heading'],[class*='campaignTitle'],[class*='activityTitle']"));
        const original = String(node.innerText || node.textContent || "").split(/\r?\n/u).map(compact).filter(Boolean);
        const name = title || original.find(line => line.length > 5 && !/^(报名|活动时间|报名时间|库存条件|已报名|申报价格)/u.test(line));
        if (name && !seen.has(name)) {
          const values = Object.create(null);
          for (const line of original) {
            const match = line.match(/^(活动时间|报名时间|报名截止|活动站点|申报价格条件|库存条件|已报名|活动状态)[:：]\s*(.+)$/u);
            if (match?.[2]) values[match[1]] = match[2];
          }
          cards.push({ 活动名称: name, ...values, 活动信息: original.join("\n") });
          seen.add(name);
        }
        break;
      }
    }
    return cards.slice(0, 100);
  }

  if (kind === "campaigns" && !groups.some(group => group.records.length)) {
    const cards = recordsForCampaignCards();
    if (cards.length) groups.push({ table: "活动", records: cards });
  }

  function financeBalances() {
    const label = /^(总金额|可用余额|账户预留金额|预留额度)(?:\s*[(（]\s*([A-Z]{3})\s*[)）])?\s*[:：]?\s*(.*)$/u;
    const amount = /^(?:(?:[+-]\s*)?[¥￥$€]\s*|[¥￥$€]\s*[+-]\s*|[+-]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?(?:\s*(?:[A-Z]{3}|元))?$|^(?:—|--|暂无)$/u;
    const values = new Map();
    let hasMerchandiseAccount = false;
    const metricLabel = node => text(node).replace(/([）)])\s*收支明细$/u, "$1");

    function record(name, value) {
      if (!values.has(name)) values.set(name, new Set());
      values.get(name).add(value);
    }

    for (const node of main.querySelectorAll("dt,th,label,h2,h3,h4,span,div,p")) {
      const content = metricLabel(node);
      if (content === "货款账户" && rendered(node)) hasMerchandiseAccount = true;
      const match = content.length <= 60 && content.match(label);
      if (!match || !rendered(node)) continue;
      const tail = match[3].trim();
      const key = match[2] ? match[1] + " (" + match[2] + ")" : match[1];
      if (tail) {
        if (amount.test(tail)) record(key, tail);
        continue;
      }
      // Temu can render a balance label in one child and the number in the next.
      // Only pair an adjacent amount while the parent still represents that metric.
      for (let cardLabel = node, depth = 0; cardLabel && depth < 3; depth++, cardLabel = cardLabel.parentElement) {
        if (metricLabel(cardLabel) !== content) break;
        const next = cardLabel.nextElementSibling;
        const value = text(next);
        if (amount.test(value) && rendered(next)) {
          record(key, value);
          break;
        }
      }
    }
    return [
      ...(hasMerchandiseAccount ? [["账户类型", "货款账户"]] : []),
      ...[...values].flatMap(([key, candidates]) => candidates.size === 1 ? [[key, [...candidates][0]]] : []),
    ];
  }

  const definitionStats = [...main.querySelectorAll("dl")].filter(rendered).flatMap(list =>
    [...list.querySelectorAll("dt")].flatMap(term => term.nextElementSibling?.tagName === "DD" && rendered(term)
      ? [[text(term), text(term.nextElementSibling)]] : [])
  ).filter(([label, value]) => label && value).slice(0, 80);
  const stats = Object.fromEntries([...definitionStats, ...(kind === "finance" ? financeBalances() : [])]);

  const sectionHeadings = [...main.querySelectorAll("h1,h2,h3,[role='heading'],[class*='pageTitle']")]
    .filter(rendered).map(text).filter(Boolean).slice(0, 20);
  const filters = [...main.querySelectorAll("[role='tab'][aria-selected='true'],select")]
    .filter(rendered).map(control => control.tagName === "SELECT"
      ? text(control.selectedOptions[0]) : text(control)).filter(Boolean).slice(0, 25);
  const pagers = [...main.querySelectorAll("[data-testid='beast-core-pagination'],[class*='pagination' i],[class*='PGT_outerWrapper_'],[aria-label*='分页']")].filter(rendered);

  function safePaginationTarget(node) {
    const submit = node.closest("button,input");
    if (!rendered(node) || disabled(node) || submit?.form && submit.type === "submit" ||
        /提现|退货|退款|提交|Withdraw|Refund|Confirm/iu.test(text(node))) return false;
    const anchor = node.closest("a[href]") || node.querySelector("a[href]");
    if (!anchor) return true;
    const href = anchor.getAttribute("href")?.trim();
    if (/^(#|javascript:\s*(?:void\(0\))?\s*;?)$/iu.test(href || "")) return true;
    let destination;
    try { destination = new URL(href, location.href); } catch { return false; }
    if (destination.origin !== origin || destination.pathname !== location.pathname ||
        destination.hash !== location.hash || destination.username || destination.password) return false;
    const current = new URL(location.href);
    const names = ["page", "pageNum", "pageNo", "pageIndex", "currentPage", "current", "pn"];
    for (const name of names) {
      current.searchParams.delete(name);
      destination.searchParams.delete(name);
    }
    current.searchParams.sort();
    destination.searchParams.sort();
    return current.href === destination.href;
  }

  const nextCandidates = [...new Set(pagers.flatMap(pager =>
    [...pager.querySelectorAll("button,a,[role='button'],li[title],[data-testid='beast-core-pagination-next']")]))].filter(node => {
    const isNext = /^(下一页|Next page|Next|Go to next page)$/iu.test(compact(node.getAttribute("title") || node.getAttribute("aria-label") || text(node))) ||
      /\bpagination[-_]+next\b/iu.test(String(node.className || "")) ||
      node.getAttribute("data-testid") === "beast-core-pagination-next";
    return isNext && safePaginationTarget(node);
  });
  const nextButtons = nextCandidates.filter(candidate => !nextCandidates.some(other => other !== candidate && candidate.contains(other)));
  const activePageNode = pagers.flatMap(pager => [...pager.querySelectorAll("[aria-current='page'],[class*='item-active'],[class*='PGT_pagerItemActive_']")])
    .find(node => rendered(node) && /^\d+$/u.test(text(node)));
  const page = activePageNode ? Number(text(activePageNode)) : null;
  const countLine = lines.find(line => /^共有?\s*[\d,]+\s*(条|个|笔)/u.test(line));
  const total = countLine ? Number(countLine.match(/[\d,]+/u)[0].replaceAll(",", "")) : null;
  const records = groups.flatMap(group => group.records.map(row => ({
    table: group.table, fields: row,
  })));
  const reportKey = JSON.stringify([page, records.length, records.slice(0, 2), records.at(-1)]);
  if (inventory) {
    const remainingVariants = value => {
      const count = Number(/^展开剩余\s*([\d,]+)\s*个$/u.exec(compact(value))?.[1]?.replaceAll(",", ""));
      return Number.isSafeInteger(count) && count > 0 ? count : 0;
    };
    const productRows = records.filter(({ fields }) => {
      const sku = Object.keys(fields).find(key => /^SKU\s*ID$/iu.test(key));
      return Object.hasOwn(fields, "商品信息") && sku && !remainingVariants(fields[sku]) &&
        !(!fields[sku] && remainingVariants(fields.商品信息));
    });
    const variantToggles = [...(productBody?.querySelectorAll('a,button,[role="button"],[role="link"]') || [])].filter(node =>
      rendered(node) && remainingVariants(text(node)) > 0 &&
      node.closest("table,[role='grid'],[role='table']") === productBody && node.closest("tbody,[role='rowgroup'],tr,[role='row']"));
    const expandable = variantToggles.filter(node => !variantToggles.some(inner => inner !== node && node.contains(inner)));
    const hiddenVariantRows = expandable.reduce((sum, node) => sum + remainingVariants(text(node)), 0);
    const zone = [...new Set(pagers.map(pager => pager.closest(
      '[data-testid="beast-core-pagination"],[class*="PGT_outerWrapper_"],[class*="PGT_pagination_"]',
    ) || pager).filter(pager => pager.querySelector("[data-testid='beast-core-pagination-next']") ||
      /每页/u.test(text(pager))))];
    const footer = zone.find(node => /每页/u.test(text(node))) || zone[0];
    const pageSizeValue = node => {
      const value = text(node?.selectedOptions?.[0]) || node?.querySelector("input")?.value || node?.value || text(node);
      const match = /^(?:每页\s*)?([\d,]+)\s*(?:条(?:\s*\/\s*页)?)?$/u.exec(compact(value));
      return match ? Number(match[1].replaceAll(",", "")) : null;
    };
    const choices = [...(footer?.querySelectorAll(
      'select,[data-testid="beast-core-select-header"],[role="combobox"],[data-testid="beast-core-select-htmlInput"],input[readonly]',
    ) || [])].filter(node => rendered(node) && pageSizeValue(node) > 0);
    const controls = choices.filter(node => !choices.some(other => other !== node && other.contains(node)));
    const sizeControl = controls.length === 1 ? controls[0] : null;
    const sizeLabel = footer && text(footer).match(/每页\s*([\d,]+)\s*条/u);
    const size = pageSizeValue(sizeControl) || Number(sizeLabel?.[1]?.replaceAll(",", "") || 0) || null;
    const sizeChoices = [20, 50, 100, 200, 300, 500];
    const sizeOptionSelector = '[role="option"],[data-testid="beast-core-select-option"],[class*="ST_option_"]';
    const popupSelector = '[role="listbox"],[data-testid="beast-core-select-options"],[class*="ST_dropdown_"]';
    function sizeMenu() {
      const owner = sizeControl?.getAttribute("aria-controls") || sizeControl?.querySelector("[aria-controls]")?.getAttribute("aria-controls");
      const ownedPopup = owner && document.getElementById(owner);
      if (ownedPopup && rendered(ownedPopup) && ownedPopup.matches(popupSelector)) return ownedPopup;
      const menus = [...document.querySelectorAll(popupSelector)].filter(node => {
        if (!rendered(node) || text(node).length > 100) return false;
        const values = text(node).match(/\d+/gu)?.map(Number) || [];
        return new Set(values).size === values.length && values.length > 1 && values.includes(size) &&
          values.every(value => sizeChoices.includes(value)) && !/[\p{L}&&[^条页]]/v.test(text(node));
      });
      const innermostMenus = menus.filter(node => !menus.some(other => other !== node && node.contains(other)));
      return innermostMenus.length === 1 ? innermostMenus[0] : null;
    }
    const exactTotal = footer && text(footer).match(/共有?\s*([\d,]+)\s*条/u);
    const rowTotal = exactTotal ? Number(exactTotal[1].replaceAll(",", "")) : total;

    const allLabel = /^(?:全部|全部商品)\s*[（(]?\s*(?:[\d,]+\s*[)）]?)?$/u;
    const liveLabel = /^在售中?\s*[（(]?\s*([\d,]+)\s*[)）]?$/u;
    const selectedTabs = [...main.querySelectorAll(
      '[role="tab"][aria-selected="true"],[role="tab"][data-state="active"],[class*="TAB_active_"],[class*="tab--active"]',
    )].filter(rendered);
    const tabLabels = selectedTabs.map(text);
    const selectedAll = tabLabels.some(label => allLabel.test(label));
    // Temu's goods status strip also uses plain sibling divs. Identify the
    // strip from a verified selected status, before looking for a click target.
    const statusGroups = new Set();
    for (const node of selectedTabs) {
      const label = text(node);
      const counterpart = allLabel.test(label) ? liveLabel : liveLabel.test(label) ? allLabel : null;
      if (!counterpart) continue;
      for (let tab = node; tab !== main && tab.parentElement && text(tab) === label; tab = tab.parentElement) {
        const siblings = [...tab.parentElement.children];
        if (siblings.some(other => other !== tab && counterpart.test(text(other)) && rendered(other))) {
          statusGroups.add(tab.parentElement);
          break;
        }
      }
    }
    const [statusGroup] = statusGroups;
    const statusTabs = statusGroups.size === 1 ? [...statusGroup.children].filter(rendered) : [];
    const liveTabs = statusTabs.filter(tab => liveLabel.test(text(tab)));
    const selectedLive = liveTabs.length === 1 && selectedTabs.some(node => liveTabs[0].contains(node));
    const bucketLabels = statusTabs.length ? statusTabs.map(text) : [...main.querySelectorAll(
      '[role="tab"],[class*="TAB_tab_"],button,span,div,li',
    )].map(node => ({ node, label: text(node) })).filter(({ node, label }) =>
      label.length < 30 && /^(?:全部|在售)/u.test(label) && rendered(node)).map(({ label }) => label);
    const matchingCounts = pattern => bucketLabels.map(label => pattern.exec(label))
      .filter(Boolean).map(match => Number(match[1].replaceAll(",", "")));
    const allCandidates = matchingCounts(/^(?:全部|全部商品)\s*[（(]?\s*([\d,]+)\s*[)）]?$/u);
    const liveCandidates = matchingCounts(liveLabel);
    const liveCounts = new Set(liveCandidates);
    const liveCount = liveCounts.size === 1 ? liveCandidates[0] : null;
    const counts = new Set(allCandidates);
    const allCount = counts.size === 1 ? allCandidates[0] : null;
    const activeFilters = tabLabels.filter(label => !/^(?:全部|全部商品)(?:$|[^\p{L}])/u.test(label));
    const allScope = !activeFilters.length && (selectedAll || allCount !== null && allCount === rowTotal);
    const liveScope = selectedLive && liveCount !== null && liveCount === rowTotal;
    const verifiedScope = inventoryScope === "active" ? liveScope : allScope;
    const mountedSkcs = new Set(productRows.map(({ fields }) => fields["SKC ID"]).filter(Boolean)).size;
    const expectedSkcs = Number.isSafeInteger(rowTotal) && size > 0
      ? Math.max(0, Math.min(size, rowTotal - ((page ?? 1) - 1) * size)) : null;
    const tableAncestors = [];
    const tableStart = productTableRows[0]?.parentElement || productBody;
    for (let node = tableStart; node && node !== main && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      tableAncestors.push({ node, height: node.clientHeight, scrollHeight: node.scrollHeight, top: node.scrollTop,
        overflowY: style.overflowY || style.overflow, overflowX: style.overflowX || style.overflow,
        outside: footer ? node.contains(footer) : zone.some(item => node.contains(item)) });
      if (tableAncestors.length === 16) break;
    }
    const scrollable = tableAncestors.filter(item => !item.outside && item.height > 0 && item.scrollHeight - item.height > 2 &&
      /^(?:auto|scroll|overlay|hidden)$/u.test(item.overflowY));
    // The body may scroll while the header and footer remain fixed. A table
    // also has horizontal wrappers that appear vertically scrollable by only
    // a few pixels. Prefer the actual vertical travel inside the table scope.
    const travel = item => item.scrollHeight - item.height;
    scrollable.sort((a, b) => travel(b) - travel(a) || Number(a.overflowY === "hidden") - Number(b.overflowY === "hidden"));
    const scrollOwner = scrollable[0];
    const viewport = scrollOwner?.node;
    const scroll = scrollOwner ? { top: scrollOwner.top, height: scrollOwner.height, end: travel(scrollOwner) } : null;
    const viewportDiagnostic = inventoryDiagnostics === true && {
      mountedSkcs, expectedSkcs, mountedRows: productTableRows.length,
      ancestors: tableAncestors.map(({ node, height, scrollHeight, top, overflowY, overflowX, outside }) => ({
        tag: node.tagName, role: node.getAttribute("role") || "", classes: [...node.classList].slice(0, 4).map(name => name.slice(0, 48)),
        height, scrollHeight, top, overflowY, overflowX, outside, selected: node === viewport,
      })),
    };
    const recordsKey = JSON.stringify([
      productRows.length, productRows.slice(0, 2).map(row => row.fields), productRows.at(-1)?.fields,
    ]);
    const inventoryKey = JSON.stringify([page, rowTotal, size, recordsKey, liveCount]);
    let prior;
    try { prior = JSON.parse(expectedPageKey); } catch { /* Missing proof for state changes. */ }
    const samePage = verifiedScope && Array.isArray(prior) && prior[0] === page && prior[1] === rowTotal &&
      (prior[2] == null || size == null || prior[2] === size);
    if (action === "inventory-viewport") {
      if (!samePage || prior[2] !== size || !productBody || kind !== "products")
        return { ok: false, code: "pager-changed", error: "调整可视区域前未能核实商品列表的页码和筛选范围。" };
      if (expectedSkcs != null && mountedSkcs >= expectedSkcs) return { ok: true, applied: false, reason: "already-complete" };
      if (!scrollOwner || !expectedSkcs) return { ok: true, applied: false, reason: "unavailable" };
      const height = Math.min(14_000, scrollOwner.scrollHeight + 40);
      const state = window[viewportStateKey];
      const style = viewport.style;
      const stillApplied = state?.account === inventoryAccount && state.node === viewport &&
        style.getPropertyValue(viewportProperty) === `${state.height}px` && style.getPropertyPriority(viewportProperty) === "important";
      if (height <= scrollOwner.height || stillApplied && height <= state.height)
        return { ok: true, applied: false, reason: "unchanged" };
      // The caller owns this work tab. Resize only the verified table body
      // and leave its original inline value available for cleanup across pages.
      if (!stillApplied) {
        restoreInventoryViewport();
        window[viewportStateKey] = { account: inventoryAccount, node: viewport,
          original: style.getPropertyValue(viewportProperty), priority: style.getPropertyPriority(viewportProperty), height };
      } else state.height = height;
      style.setProperty(viewportProperty, `${height}px`, "important");
      return { ok: true, applied: true, reason: "expanded", height, previousHeight: scrollOwner.height,
        scrollHeight: scrollOwner.scrollHeight, style: viewportProperty };
    }
    if (action === "inventory-live") {
      if (inventoryScope !== "active")
        return { ok: false, code: "scope-unavailable", error: "未能核实 Temu 在售商品筛选。" };
      if (liveScope) return { ok: true, alreadySelected: true };
      // Virtual rows may change while the seller status and pagination remain
      // the same. Switching the status does not depend on a row fingerprint.
      if (!selectedAll || !allScope || !productBody || !Number.isSafeInteger(liveCount) ||
          !Number.isSafeInteger(rowTotal) || !Number.isSafeInteger(size) || size <= 0 ||
          (page !== null && page !== 1) || (allCount !== null && allCount !== rowTotal) ||
          !Array.isArray(prior) || prior[0] !== page || prior[1] !== rowTotal || prior[2] !== size || prior[4] !== liveCount)
        return { ok: false, code: "scope-changed", error: "未能核实 Temu 在售商品筛选。" };
      if (liveTabs.length !== 1 || !safePaginationTarget(liveTabs[0]))
        return { ok: false, code: "scope-unavailable", error: "未能唯一核对 Temu 在售商品页签。" };
      liveTabs[0].click();
      return { ok: true };
    }
    if (action === "inventory-scroll") {
      // Virtual rows can refresh between a read and a scroll. The account,
      // scope, page, total and size must still agree with the readback.
      if (!samePage || prior[2] !== size || !Number.isFinite(scrollTop) || scrollTop < 0)
        return { ok: false, code: "pager-changed", error: "无法核对商品列表滚动位置。" };
      if (!scroll && scrollTop > 0)
        return { ok: false, code: "scroll-unavailable", error: "未找到商品表格内可以滚动的区域。" };
      const top = Math.min(scrollTop, scroll?.end ?? 0);
      if (scroll && typeof viewport.scrollTo === "function") viewport.scrollTo({ top, behavior: "instant" });
      else if (scroll) viewport.scrollTop = top;
      return { ok: true, top };
    }
    if (action === "inventory-expand") {
      if (!samePage || prior[2] !== size || expectedPageKey !== inventoryKey || !productBody || kind !== "products")
        return { ok: false, code: "pager-changed", error: "展开规格前未能核实商品列表的可见数据和筛选范围。" };
      let expandedGroups = 0;
      for (const control of expandable) {
        // A native toggle can synchronously replace its row group. Check that
        // remaining controls still belong to the same table before using them.
        if (!productBody.contains(control) || !remainingVariants(text(control)) || !safePaginationTarget(control)) continue;
        control.click();
        expandedGroups++;
      }
      if (hiddenVariantRows && !expandedGroups)
        return { ok: false, code: "expansion-control", error: "未能核实可以安全展开的商品规格控件。", hiddenVariantRows };
      return { ok: true, expandedGroups, hiddenVariantRows };
    }
    if (action === "inventory-size" || action === "inventory-size-option") {
      const unavailable = { ok: false, code: "size-unavailable" };
      if (!verifiedScope || !sizeChoices.includes(pageSizeChoice)) return unavailable;
      if (size === pageSizeChoice) return { ok: true };
      if (!samePage) return unavailable;
      const matches = node => pageSizeValue(node) === pageSizeChoice;
      if (action === "inventory-size") {
        if (!sizeControl || disabled(sizeControl)) return unavailable;
        if (sizeControl.tagName !== "SELECT") {
          // The caller may try another size on the same open menu when Temu
          // doesn't offer its preferred value. Do not toggle that menu closed.
          const expanded = sizeControl.matches('[aria-expanded="true"]') || sizeControl.querySelector('[aria-expanded="true"]') || sizeMenu();
          if (!expanded) sizeControl.click();
          return { ok: true };
        }
        const option = [...sizeControl.options].find(item => !item.disabled && matches(item));
        if (!option) return unavailable;
        sizeControl.value = option.value;
        sizeControl.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true };
      }
      if (!sizeControl || disabled(sizeControl)) return unavailable;
      const menu = sizeMenu();
      const options = [...(menu || document).querySelectorAll(menu ? `${sizeOptionSelector},button,li,div,span` : sizeOptionSelector)]
        .filter(node => safePaginationTarget(node) && matches(node));
      const unique = options.filter(node => !options.some(other => other !== node && node.contains(other)));
      if (unique.length !== 1) return unavailable;
      unique[0].click();
      return { ok: true };
    }
    if (action === "inventory-seek") {
      if (!samePage || prior[2] !== size || !productBody || kind !== "products")
        return { ok: false, code: "pager-changed", error: "翻页前未能核实商品列表的页码和筛选范围。" };
      const lastPage = Number.isSafeInteger(rowTotal) && size > 0 ? Math.max(1, Math.ceil(rowTotal / size)) : null;
      const current = page ?? (lastPage === 1 ? 1 : null);
      if (!Number.isSafeInteger(lastPage) || !Number.isSafeInteger(current) || current < 1 || current > lastPage ||
          !Number.isSafeInteger(targetPage) || targetPage < 1 || targetPage > lastPage)
        return { ok: false, code: "pagination-target", error: "请求页码超出已经核实的商品页数。" };
      if (current === targetPage) return { ok: true, page: current, targetPage, strategy: "already" };

      const containing = pagers.filter(pager => pager !== activePageNode && pager.contains(activePageNode) &&
        !pager.matches('button,a,li,[role="button"]'));
      const scopes = containing.filter(pager => !containing.some(inner => inner !== pager && pager.contains(inner)));
      const pager = scopes.length === 1 && scopes[0];
      if (!pager) return { ok: false, code: "pagination-control", error: "未能唯一核实商品列表的分页控件。" };
      const controlSelector = 'button,a,[role="button"],li,[data-testid*="beast-core-pagination-"],[class*="PGT_pagerItem"]';
      const candidates = [...pager.querySelectorAll(controlSelector)].filter(node =>
        node.namespaceURI === pager.namespaceURI && !node.closest('select,[role="combobox"],[role="listbox"],[role="option"]'));
      const innermost = nodes => nodes.filter(node => !nodes.some(inner => inner !== node && node.contains(inner)));
      const numeric = innermost(candidates.filter(node => rendered(node) && /^[1-9]\d*$/u.test(text(node))))
        .map(node => ({ node, number: Number(text(node)) })).filter(item => item.number <= lastPage);
      const direction = Math.sign(targetPage - current);
      const toward = number => Math.sign(number - current) === direction && (targetPage - number) * direction >= 0;
      const labelled = numeric.filter(({ node, number }) => toward(number) && safePaginationTarget(node) &&
        numeric.filter(item => item.number === number).length === 1)
        .map(({ node, number }) => ({ node, number, strategy: "number" }));

      // Jump controls have either a native directional marker or a unique gap
      // between the middle numbers and a fixed endpoint. Never infer direction
      // from an unrelated ellipsis or jump past the requested page.
      const labels = node => compact([node.getAttribute("title"), node.getAttribute("aria-label"),
        node.getAttribute("data-tooltip-content"), text(node)].filter(Boolean).join(" "));
      const marker = node => `${node.getAttribute("data-testid") || ""} ${node.getAttribute("class") || ""}`;
      const prevJump = /jump[-_ ]?(?:prev|back)|(?:prev|back)[-_ ]?jump|向前跳|上一组|previous 5 pages/iu;
      const nextJump = /jump[-_ ]?(?:next|forward)|(?:next|forward)[-_ ]?jump|向后跳|下一组|next 5 pages/iu;
      const jumpCandidates = innermost(candidates.filter(node => safePaginationTarget(node) &&
        (prevJump.test(marker(node) + ' ' + labels(node)) || nextJump.test(marker(node) + ' ' + labels(node)) ||
          /^\s*(?:\.{3}|…{1,3}|⋯{1,3}|[·•]{3})\s*$/u.test(text(node)))));
      function jumpDirection(node) {
        const description = marker(node) + ' ' + labels(node);
        const previous = prevJump.test(description), next = nextJump.test(description);
        const pages = labels(node).match(/(\d+)\s*(?:页|pages?)/iu)?.[1];
        if (previous && next || pages && Number(pages) !== 5) return 0;
        if (previous || next) return previous ? -1 : 1;
        const before = numeric.filter(({ node: item }) => item.compareDocumentPosition(node) & 4).at(-1)?.number;
        const after = numeric.find(({ node: item }) => node.compareDocumentPosition(item) & 4)?.number;
        if (before === 1 && after > 2 && after <= current) return -1;
        if (after === lastPage && before >= current && before + 1 < lastPage) return 1;
        return 0;
      }
      const jump = jumpCandidates.filter(node => jumpDirection(node) === direction);
      const jumpingTo = Math.max(1, Math.min(lastPage, current + direction * 5));
      if (jump.length === 1 && toward(jumpingTo)) labelled.push({ node: jump[0], number: jumpingTo, strategy: "jump" });
      const adjacent = direction > 0 ? nextButtons.filter(node => pager.contains(node)) : innermost(candidates.filter(node =>
        safePaginationTarget(node) && (/^(上一页|Prev(?:ious)?(?: page)?|Go to previous page)$/iu.test(labels(node)) ||
          /beast-core-pagination-prev\b|PGT_pagerItemPrev_|\bpagination[-_]+prev\b/iu.test(marker(node)))));
      if (adjacent.length === 1) labelled.push({ node: adjacent[0], number: current + direction, strategy: direction > 0 ? "next" : "previous" });

      labelled.sort((a, b) => Math.abs(targetPage - a.number) - Math.abs(targetPage - b.number));
      const choice = labelled[0];
      if (!choice) return { ok: false, code: "pagination-control", error: `未能核实前往第 ${targetPage} 页的分页控件。` };
      choice.node.click();
      return { ok: true, page: choice.number, targetPage, strategy: choice.strategy };
    }
    if (action === "inventory-next" || action === "inventory-first") {
      if (!samePage) {
        return { ok: false, code: "pager-changed",
          error: `翻页前范围或页码变化（当前页 ${page}，共 ${rowTotal} 条，每页 ${size}）。` };
      }
      const desired = action === "inventory-first" ? 1 : page + 1;
      const labelled = zone.flatMap(node => [...node.querySelectorAll(
        'button,a,[role="button"],li,[data-testid="beast-core-pagination-item"],[class*="PGT_pagerItem_"]',
      )]).filter(node => text(node) === String(desired) && safePaginationTarget(node));
      const numbered = [...new Set(labelled)].filter(node => !labelled.some(other => other !== node && node.contains(other)));
      const controls = action === "inventory-next" && nextButtons.length === 1 ? nextButtons : numbered;
      if (controls.length !== 1) {
        return { ok: false, code: "pagination-control",
          error: `未能唯一核对第 ${desired} 页的分页按钮（下一页 ${nextButtons.length}，页码 ${numbered.length}）。` };
      }
      controls[0].click();
      return { ok: true };
    }
    const more = nextButtons.length > 0 || Number.isInteger(page) && size > 0 && page * size < rowTotal;
    let fullyRendered = false;
    if (scroll && productTableRows.length && scroll.top <= 2 && expectedSkcs > 0 && mountedSkcs >= expectedSkcs) {
      const first = productTableRows[0].getBoundingClientRect();
      const last = productTableRows.at(-1).getBoundingClientRect();
      const track = viewport.getBoundingClientRect();
      // The scroll extent includes spacer elements when the grid only mounts a
      // slice. Require data rows themselves to reach the bottom before skipping.
      fullyRendered = first.height > 0 && last.height > 0 && first.top - track.top >= -2 && first.top - track.top <= 160 &&
        last.bottom - track.top >= viewport.scrollHeight - 16;
    }
    return {
      ok: true, records: productRows, empty: Boolean(emptyMessage), page, total: rowTotal, size,
      more, allScope, selectedAll, allCount, liveCount, liveScope,
      confirmedEmpty: Boolean(emptyMessage && exactTotal && rowTotal === 0 &&
        (inventoryScope === "active" ? liveScope : selectedAll && allCount === 0)),
      tableFound: Boolean(productBody), pageKey: inventoryKey, recordsKey, fullyRendered, scroll, warnings,
      expectedSkcs, hiddenVariantRows, expandableGroupCount: expandable.length, visibility: document.visibilityState,
      ...(viewportDiagnostic && { viewportDiagnostic }),
    };
  }
  if (action === "next-page") {
    if (!records.length || nextButtons.length !== 1 || expectedPageKey !== reportKey) {
      return { ok: false, code: "pager-changed", error: "未能验证当前表格的下一页，已停止翻页。" };
    }
    nextButtons[0].click();
    return { ok: true };
  }
  if (action !== "read") return { ok: false, code: "unsupported-action", error: "无效的读取操作。" };

  // Dashboards sometimes render cards, dates and charts outside data tables. Preserve
  // their visible text separately instead of generating amounts or graph coordinates.
  const readOverview = kind === "marketing" || kind === "finance" || kind === "campaigns" && !records.length;
  const ignoredOverview = /^(Temu|账户资金|资金管理|经营分析|商品推广|店铺营销|首页|客服|反馈|消息|规则中心|履约中心|服务市场|全部|刷新|下载)$/iu;
  const overview = readOverview
    ? [...new Set(lines.filter(line => line.length < 1300 && !ignoredOverview.test(line)))].slice(0, 220)
    : [];
  if (!records.length && !groups.length && !overview.length && !emptyMessage) {
    return { ok: false, code: "loading", error: "当前页面没有可识别的数据，请等页面加载后重试。" };
  }
  if (kind === "marketing" && [...main.querySelectorAll("canvas")].some(rendered)) {
    warnings.push("保留页面文字指标和表格，图表没有可读取的时间序列时不计算图点。");
  }
  if (nextButtons.length > 1) warnings.push("页面有多个可用的分页控件，仅保留已读数据。");
  return {
    ok: true, title: document.title, sectionHeadings, records, filters, stats, overview, emptyMessage,
    page, total, pageKey: reportKey, next: nextButtons.length === 1, warnings,
  };
}
