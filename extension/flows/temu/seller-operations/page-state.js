// Executed in the seller tab. Keep this function independent of extension state.
export function operateTemuSellerData({
  expectedUrl, kind, action = "read", expectedPageKey, inventoryAccount, inventoryScope = "all", scrollTop, pageSizeChoice = 500, targetPage,
  inventoryDiagnostics = false, groupedSweep = false, expandVariants = false, sweepBudgetMs = 15_000, resumeTop = null, completedSkcIds = null,
} = {}) {
  const inventory = Boolean(inventoryAccount);
  const scrollOnly = inventory && kind === "products" && action === "inventory-scroll";
  const sweepOnly = inventory && kind === "products" && action === "inventory-sweep";
  const origin = location.origin;
  const temuSellerOrigins = new Set([
    "https://agentseller.temu.com",
    "https://agentseller-eu.temu.com",
    "https://agentseller-us.temu.com",
  ]);
  if (location.href !== expectedUrl || (inventory ? !temuSellerOrigins.has(origin) : !["https://agentseller.temu.com", "https://seller.kuajingmaihuo.com",
      "https://ads.temu.com"].includes(origin))) {
    return { ok: false, code: "page-changed", error: "Temu 页面已切换，请回到要读取的页面。" };
  }

  const compact = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  const blockTags = new Set(["DIV", "P", "BR", "LI", "TR", "TD", "TH", "H1", "H2", "H3", "H4", "H5", "H6",
    "SECTION", "ARTICLE", "HEADER", "FOOTER", "DT", "DD", "PRE", "BLOCKQUOTE"]);
  function fastText(root) {
    if (!root) return "";
    if (root.childElementCount === 0) return compact(root.textContent);
    let out = "";
    const walk = node => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          const val = child.nodeValue;
          if (val) out += val;
        } else if (child.nodeType === 1) {
          const tag = child.tagName;
          if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" ||
              child.hidden || child.getAttribute("aria-hidden") === "true" ||
              child.style?.display === "none" || child.style?.visibility === "hidden") continue;
          const isBlock = blockTags.has(tag);
          if (isBlock) out += " ";
          if (tag !== "BR") walk(child);
          if (isBlock) out += " ";
        }
      }
    };
    walk(root);
    return compact(out);
  }
  const visibleText = new WeakMap();
  const text = node => {
    if (!node) return "";
    if (!visibleText.has(node)) visibleText.set(node, compact(node.innerText ?? node.textContent));
    return visibleText.get(node);
  };
  const variantControls = "a,button,[role='button'],[role='link']";
  const skuNumber = /^[1-9]\d{0,23}$/u;
  function remainingVariants(value) {
    const count = Number(/^展开剩余\s*([1-9]\d*(?:,\d{3})*)\s*个$/u.exec(compact(value))?.[1]?.replaceAll(",", ""));
    return Number.isSafeInteger(count) ? count : 0;
  }
  const variantLabel = node => text(node) || compact(node.getAttribute("aria-label"));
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
  function dismissInventoryPrompt(todoOnly = false) {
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
    const [modal] = modals;
    const singleModal = modals.length === 1 && dialogs.every(dialog => dialog.contains(modal));
    const modalCloseIcon = 'svg[data-testid="beast-core-modal-icon-close"][class*="MDL_headerCloseIcon_"]';
    // Seller Central's headerless to-do alert can appear after the first inventory read.
    // Only dismiss its own X. Never follow the pricing or other task buttons in the body.
    if (singleModal && [...modal.querySelectorAll('[class*="modal-todo-alert_title__"]')].some(title =>
      visible(title) && title.closest(modalSelector) === modal &&
      normalizeCopy(text(title)) === "您有以下待办任务需要尽快处理")) {
      const icons = [...modal.querySelectorAll(modalCloseIcon)].filter(icon =>
        controlMatches(icon, modalSelector, modal) && !icon.closest("a,button,form,[role='button']"));
      if (icons.length !== 1) return { ok: false, code: "dialog-open", error: "Temu 待办提示尚未关闭。" };
      return close(icons[0]);
    }
    if (todoOnly) return null;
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
    const growth = singleModal && growthPrompt(modal);
    if (singleModal && (growth || titleMatches(modal, modalSelector, title => titles.test(title)))) {
      [prompt] = modals;
      closeSelector = modalCloseIcon;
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
    if (window.top !== window || location.pathname.replace(/\/$/u, "") !== "/goods/list")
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
    if (inventory && kind === "products" && action !== "read") {
      const dismissal = dismissInventoryPrompt(true);
      if (dismissal?.code === "loading") return { ...dismissal, retryBeforeAction: true };
    }
    return { ok: false, code: "dialog-open", error: "当前有弹窗，请回到列表或报表后读取。" };
  }

  const main = [...document.querySelectorAll("main,[role='main']")].find(rendered) ||
    [...document.querySelectorAll("#app [class*='page-content'],#root [class*='page-content']")].find(rendered) ||
    document.body;

  function tableParts(table) {
    // Scrolling and sweeping need only the verified body and header up front, not every rendered SKU.
    if ((scrollOnly || sweepOnly) && table.tBodies?.length) {
      const first = [...table.tBodies].flatMap(body => {
        const rows = Array.from(body.rows);
        return rows.find(row => rendered(row) && row.children.length > 1) || rows.find(rendered) || [];
      });
      const headings = table.tHead?.rows.length ? Array.from(table.tHead.rows).filter(rendered) : [];
      return { table, headings, body: first };
    }
    const all = [...table.querySelectorAll("tr,[role='row']")];
    const content = all.filter(row => rendered(row) && row.closest("table,[role='table'],[role='grid']") === table);
    const headings = content.filter(row => row.parentElement?.tagName === "THEAD" ||
      [...row.children].some(cell => cell.matches("th:not([scope='row']),[role='columnheader']")));
    return { table, headings, body: content.filter(row => !headings.includes(row)) };
  }

  function flattened(rows, readCell = text, { singleCellSpans, thumbnailCells, siteCells } = {}) {
    const expanded = [];
    const thumbnailColumn = thumbnailCells?.column;
    const siteColumn = siteCells?.column;
    for (const [index, row] of rows.entries()) {
      const output = expanded[index] ||= [];
      const cells = [...row.children].filter(cell => cell.matches("td,th,[role='cell'],[role='gridcell'],[role='rowheader'],[role='columnheader']"));
      let column = 0;
      for (const cell of cells) {
        while (output[column] !== undefined) column++;
        const colSpan = Math.min(100, Math.max(1, Number(cell.getAttribute("colspan") || cell.getAttribute("aria-colspan")) || 1));
        const rowSpan = Math.min(rows.length - index, Math.max(1, Number(cell.getAttribute("rowspan") || cell.getAttribute("aria-rowspan")) || 1));
        if (singleCellSpans && cells.length === 1 && colSpan > 1) singleCellSpans.set(index, { cell, column, colSpan });
        const value = readCell(cell, column).slice(0, 4000);
        const coversThumbnail = thumbnailColumn != null && column <= thumbnailColumn && thumbnailColumn < column + colSpan;
        const coversSite = siteColumn != null && column <= siteColumn && siteColumn < column + colSpan;
        for (let rowOffset = 0; rowOffset < rowSpan; rowOffset++) {
          const target = expanded[index + rowOffset] ||= [];
          if (coversThumbnail) thumbnailCells.rows[index + rowOffset] = column === thumbnailColumn ? cell : null;
          if (coversSite) siteCells.rows[index + rowOffset] = column === siteColumn ? cell : null;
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

  function productThumbnail(cell) {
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
  }

  const busySelector = "[role='progressbar'],[aria-busy='true'],[class*='spinning' i],[class*='SPN_mask'],[class*='SPN_dot'],[class*='TB_loading'],[class*='table-loading'],[data-testid='beast-core-loading'],[data-testid='beast-core-spin']";
  const isTableAreaLoading = (scopeRoot = main, tableNode = null) => {
    const tableWrap = tableNode?.closest?.("[class*='TB_'],[class*='table' i],[data-testid*='table' i]") || null;
    const roots = tableWrap && tableWrap !== scopeRoot ? [tableWrap, scopeRoot] : [scopeRoot];
    const mainRect = main?.getBoundingClientRect?.();
    const hasLayout = Boolean(mainRect && (mainRect.width > 0 || mainRect.height > 0));
    for (const root of roots) {
      if (!root) continue;
      if (root.matches?.(busySelector) && rendered(root)) return true;
      const loaders = root.querySelectorAll(busySelector);
      for (const el of loaders) {
        if (!rendered(el)) continue;
        // Full-service shops show an independently loading recommendations strip below pagination.
        const spin = el.closest?.('[data-testid="beast-core-spin"]');
        if (spin?.querySelector('[class*="opportunity-product_opportunitySection__"]') &&
            !spin.querySelector('table,[role="grid"],[role="table"]')) continue;
        if (hasLayout) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          // Skip tiny button-inline spinners unrelated to the product table area.
          if (el.closest("button,[role='button']") && rect.width <= 28 && rect.height <= 28) continue;
        }
        return true;
      }
    }
    return false;
  };
  if (inventory && isTableAreaLoading(main)) {
    return { ok: false, code: "loading", error: "Temu 正在加载商品列表。" };
  }

  const warnings = [];
  const groups = [];
  let productBody, productTableRows = [], productHeadings = null, auxiliaryVariantRows = 0, unresolvedVariantDisclosures = 0;
  const inventoryTables = new Set(), disclosures = new Map(), rowCoverage = new Map(), coverageGroups = [];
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
    let linkedBody = true;
    const next = parts[i + 1];
    if (!body.length && next && next.headings.length === 0 && next.body.length) {
      // Temu uses separate fixed headers and scrollable rows for wide seller tables.
      const wrapper = part.table.parentElement?.parentElement;
      const related = wrapper && (wrapper.contains(next.table) || wrapper.parentElement?.contains(next.table));
      if (related || headerWidth === flattened(next.body.slice(0, 1), () => "")[0]?.length) {
        body = next.body;
        linkedBody = Boolean(related);
        i++;
      }
    }
    if (body.length > rowLimit) warnings.push(inventory ? "可读取的表格行数超过单次上限。" : "表格每页最多读取 500 行。");
    const inventoryTable = inventory && kind === "products" && headings.flat().some(value => /^商品信息$/u.test(value)) &&
      headings.flat().some(value => /^SKU\s*ID$/iu.test(value));
    if (inventoryTable) {
      productBody = body[0]?.closest("table,[role='grid'],[role='table']") ?? part.table;
      productTableRows = body.filter(row => row.children.length > 1);
      productHeadings = headings;
      if (linkedBody) inventoryTables.add(productBody);
    }
    if (scrollOnly || sweepOnly) continue;
    const readRows = body.slice(0, rowLimit);
    const headerColumns = columnNames(headings, headerWidth);
    const infoIndex = inventory ? headerColumns.findIndex(column => column.label === "商品信息") : -1;
    const thumbnailCells = infoIndex < 0 ? undefined : { column: infoIndex, rows: [] };
    const siteIndex = inventoryTable ? headerColumns.findIndex(column => /^(经营站点|站点|市场|销售国家)$/u.test(column.label)) : -1;
    const siteCells = siteIndex < 0 ? undefined : { column: siteIndex, rows: [] };
    const thumbnails = thumbnailCells && new WeakMap();
    const coverage = inventoryTable && linkedBody ? new Map() : undefined;
    const singleCellSpans = coverage && new Map();
    const expanded = flattened(readRows, text, { singleCellSpans, thumbnailCells, siteCells });
    const width = Math.max(headerWidth, 0, ...expanded.map(row => row.length));
    const columns = width === headerWidth ? headerColumns : columnNames(headings, width);
    const skuColumn = inventoryTable ? columns.findIndex(column => /^SKU\s*ID$/iu.test(column.label)) : -1;
    const records = expanded.flatMap((row, rowIndex) => {
      let group;
      if (coverage && skuColumn >= 0) {
        const info = thumbnailCells?.rows[rowIndex], site = siteCells?.rows[rowIndex];
        const span = cell => Number(cell?.getAttribute("rowspan") || cell?.getAttribute("aria-rowspan")) || 0;
        const anchor = span(info) || !span(site) ? info : site;
        const skcId = row[infoIndex]?.match(/(?:商品)?SKC\s*ID\s*[:：]\s*([1-9]\d{0,23})\b/iu)?.[1];
        if (anchor && skcId) {
          group = coverage.get(anchor);
          if (!group) {
            group = { skcId, span: span(anchor), observed: 0, skuIds: new Set(), pending: 0, auxiliary: 0, uncertain: false };
            coverage.set(anchor, group);
          }
          group.observed++;
          group.uncertain ||= group.skcId !== skcId;
          rowCoverage.set(readRows[rowIndex], group);
        }
      }
      const auxiliary = singleCellSpans?.get(rowIndex);
      if (auxiliary && auxiliary.column <= skuColumn && skuColumn < auxiliary.column + auxiliary.colSpan) {
        const value = text(auxiliary.cell);
        const controls = [...auxiliary.cell.querySelectorAll(variantControls)];
        const known = controls.filter(node => remainingVariants(variantLabel(node)) || variantLabel(node) === "收起");
        const control = known.length === 1 && known[0];
        const label = control && variantLabel(control);
        // A native control spans the SKU columns while inheriting product and site rowspans.
        // Excluding it only after flattening keeps the following SKU cells aligned.
        if (label && controls.length === 1 && (!value || value === label)) {
          const remaining = remainingVariants(label);
          const ariaLabel = compact(control.getAttribute("aria-label"));
          const contradiction = ariaLabel && ariaLabel !== label && (remainingVariants(ariaLabel) || ariaLabel === "收起") ||
            control.getAttribute("aria-expanded") === (remaining ? "true" : "false");
          const unresolved = !group || !rendered(control) || contradiction;
          if (unresolved) unresolvedVariantDisclosures++;
          if (remaining) disclosures.set(control, { remaining, safe: !contradiction && rendered(control) });
          if (group) {
            group.auxiliary++;
            group.pending = Math.max(remaining, group.pending);
            group.uncertain ||= unresolved || group.auxiliary !== 1;
          }
          auxiliaryVariantRows++;
          return [];
        }
        if (known.length || remainingVariants(value)) unresolvedVariantDisclosures++;
      }
      if (group) {
        const sku = row[skuColumn];
        if (skuNumber.test(sku) && !group.skuIds.has(sku)) group.skuIds.add(sku);
        else group.uncertain = true;
      }
      if (!row.some(Boolean) || new Set(row.filter(Boolean)).size === 1 && emptyHint.test(row.find(Boolean))) return [];
      const fields = Object.fromEntries(columns.flatMap((column, index) =>
        column.visible && (row[index] || !/^列 \d+$/u.test(column.label)) ? [[column.label, row[index] || ""]] : []));
      const thumbnailCell = thumbnailCells?.rows[rowIndex];
      if (thumbnailCell) {
        if (!thumbnails.has(thumbnailCell)) thumbnails.set(thumbnailCell, productThumbnail(thumbnailCell));
        const image = thumbnails.get(thumbnailCell);
        if (image) fields.商品主图 = image;
      }
      return [fields];
    });
    const filtered = records.filter(row => Object.values(row).some(Boolean)).map(structuredFields);
    if (coverage) coverageGroups.push(...coverage.values());
    const caption = text(part.table.querySelector("caption")) || part.table.getAttribute("aria-label") ||
      "表格 " + (groups.length + 1);
    if (columns.some(column => !/^列 \d+$/u.test(column.label))) {
      groups.push({ table: compact(caption), records: filtered });
    }
  }

  let bodyLines;
  const lines = () => bodyLines ??= String(main.innerText || main.textContent || "").split(/\r?\n/u).map(compact).filter(Boolean);
  const indicatesEmpty = line => emptyHint.test(line) || /^共有?\s*0\s*(条|笔|个)(?:记录|订单|商品)?$/u.test(line);
  const readEmptyMessage = () => lines().find(indicatesEmpty) || text([...main.querySelectorAll("p,span,td,[role='status']")].find(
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
  function readTotal() {
    const countLine = lines().find(line => /^共有?\s*[\d,]+\s*(条|个|笔)/u.test(line));
    return countLine ? Number(countLine.match(/[\d,]+/u)[0].replaceAll(",", "")) : null;
  }
  const records = groups.flatMap(group => group.records.map(row => ({
    table: group.table, fields: row,
  })));
  if (inventory) {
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
    const rowTotal = exactTotal ? Number(exactTotal[1].replaceAll(",", "")) : readTotal();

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
    let prior;
    try { prior = JSON.parse(expectedPageKey); } catch { /* Missing proof for state changes. */ }
    const samePage = verifiedScope && Array.isArray(prior) && prior[0] === page && prior[1] === rowTotal &&
      (prior[2] == null || size == null || prior[2] === size);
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
    if (action === "inventory-sweep") {
      if (!samePage || prior[2] !== size || !productBody || !productHeadings || kind !== "products")
        return { ok: false, code: "pager-changed", error: "快速读取前未能核实商品列表的页码和筛选范围。" };
      const sweepExpectedSkcs = Number.isSafeInteger(rowTotal) && size > 0
        ? Math.max(0, Math.min(size, rowTotal - ((page ?? 1) - 1) * size)) : null;
      const sweepHeaderWidth = Math.max(...productHeadings.map(row => row.length));
      const sweepHeaderColumns = columnNames(productHeadings, sweepHeaderWidth);
      const neededColumnPattern = /^(?:商品信息|商品名称|SPU ID|SKC ID|类目|商品类目|商品分类|SKU\s*ID|经营站点|站点|市场|销售国家|SKU货号|卖家SKU|卖家货号|商家SKU|库存|库存数量|商品状态|SKC状态|上架状态|创建时间|(?:申报价格|售价|销售价|价格)(?:\s*[（(][A-Z]{3}[）)])?)$/iu;
      const neededColumnSet = new Set();
      for (let ci = 0; ci < sweepHeaderColumns.length; ci++) {
        if (sweepHeaderColumns[ci].visible && neededColumnPattern.test(sweepHeaderColumns[ci].label)) {
          neededColumnSet.add(ci);
        }
      }
      const sweepInfoIndex = sweepHeaderColumns.findIndex(col => col.label === "商品信息");
      const sweepSiteIndex = sweepHeaderColumns.findIndex(col => /^(?:经营站点|站点|市场|销售国家)$/u.test(col.label));
      const sweepSkuIndex = sweepHeaderColumns.findIndex(col => /^SKU\s*ID$/iu.test(col.label));
      if (sweepInfoIndex < 0 || sweepSkuIndex < 0)
        return { ok: false, code: "sweep-unsupported", error: "当前表格结构不支持快速页内扫描。" };
      neededColumnSet.add(sweepInfoIndex);
      neededColumnSet.add(sweepSkuIndex);
      if (sweepSiteIndex >= 0) neededColumnSet.add(sweepSiteIndex);

      const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));
      const waitFrame = (fallbackMs = 16) => {
        if (typeof requestAnimationFrame !== "function" || document.visibilityState !== "visible") {
          return waitMs(fallbackMs);
        }
        return new Promise(resolve => {
          let done = false;
          const finish = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
          const t = setTimeout(finish, fallbackMs + 24);
          requestAnimationFrame(finish);
        });
      };
      const waitDomUpdate = (root, timeoutMs, predicate) => new Promise(resolve => {
        if (predicate?.()) { resolve(true); return; }
        let settled = false, observer, settleTimer, maxTimer;
        const finish = matched => {
          if (settled) return;
          settled = true;
          clearTimeout(settleTimer);
          clearTimeout(maxTimer);
          observer?.disconnect();
          resolve(matched);
        };
        maxTimer = setTimeout(() => finish(Boolean(predicate?.())), timeoutMs);
        if (typeof MutationObserver === "function" && root) {
          observer = new MutationObserver(() => {
            if (predicate) {
              if (predicate()) {
                clearTimeout(settleTimer);
                settleTimer = setTimeout(() => finish(true), 12);
              }
            } else {
              clearTimeout(settleTimer);
              settleTimer = setTimeout(() => finish(true), 16);
            }
          });
          observer.observe(root, {
            childList: true, subtree: true, characterData: true,
          });
        }
      });

      const isRowVisible = row => row.isConnected && !row.hidden && row.getAttribute("aria-hidden") !== "true" &&
        row.style?.display !== "none" && row.style?.visibility !== "hidden";
      const readLiveBodyRows = () => {
        const tbodyList = productBody.tBodies;
        if (tbodyList?.length) {
          const out = [];
          for (let bi = 0; bi < tbodyList.length; bi++) {
            const rows = tbodyList[bi].rows;
            for (let ri = 0; ri < rows.length; ri++) {
              const row = rows[ri];
              if (isRowVisible(row)) out.push(row);
            }
          }
          return out;
        }
        return [...productBody.querySelectorAll("tr,[role='row']")].filter(row =>
          isRowVisible(row) && row.closest("table,[role='table'],[role='grid']") === productBody &&
          row.parentElement?.tagName !== "THEAD" &&
          ![...row.children].some(cell => cell.matches("th:not([scope='row']),[role='columnheader']")));
      };

      const checkInvariants = () => {
        if (location.href !== expectedUrl || location.pathname.replace(/\/$/u, "") !== "/goods/list")
          return { ok: false, code: "page-changed", error: "Temu 商品列表已跳转。" };
        const pw = document.querySelector("input[type='password']");
        if (pw && rendered(pw))
          return { ok: false, code: "login-required", error: "Temu 会话已失效，请登录后重新读取。" };
        const dlg = document.querySelector(dialogSelector);
        if (dlg && rendered(dlg)) {
          const dismissal = dismissInventoryPrompt();
          if (dismissal) return dismissal;
          return { ok: false, code: "dialog-open", error: "当前有弹窗，请回到列表或报表后读取。" };
        }
        if (isTableAreaLoading(main, productBody))
          return { ok: false, code: "loading", error: "Temu 正在加载商品列表。" };
        const curActive = footer?.querySelector("[aria-current='page'],[class*='item-active'],[class*='PGT_pagerItemActive_']");
        const curPage = curActive ? Number(fastText(curActive)) : page;
        if (Number.isSafeInteger(page) && Number.isSafeInteger(curPage) && curPage !== page)
          return { ok: false, code: "pager-changed", error: "采集期间商品列表页码发生变化。" };
        if (footer) {
          const footerText = fastText(footer);
          const totalMatch = footerText.match(/共有?\s*([\d,]+)\s*条/u);
          if (totalMatch && Number(totalMatch[1].replaceAll(",", "")) !== rowTotal)
            return { ok: false, code: "pager-changed", error: "盘点期间商品总数发生变化。" };
        }
        return null;
      };

      const readScrollPos = () => viewport ? {
        top: viewport.scrollTop,
        height: viewport.clientHeight,
        end: Math.max(0, viewport.scrollHeight - viewport.clientHeight),
      } : null;

      const thumbCache = new WeakMap();
      const infoTextCache = new WeakMap();
      // Virtual tables can reuse TR and TD nodes for a different product.
      const completedRowNodes = new WeakMap();
      const invalidateRows = mutations => {
        for (const { target } of mutations) {
          const el = target.nodeType === 1 ? target : target.parentElement;
          const row = el?.closest("tr,[role='row']");
          const cell = el?.closest("td,[role='cell']");
          if (row) completedRowNodes.delete(row);
          if (cell) { infoTextCache.delete(cell); thumbCache.delete(cell); }
        }
      };
      const observer = typeof MutationObserver === "function" ? new MutationObserver(invalidateRows) : null;
      const stats = { parseMs: 0, expandMs: 0, loadingMs: 0, backtracks: 0, peakHeapMiB: 0 };
      const heap = () => Math.round((performance.memory?.usedJSHeapSize || 0) / 1048576);
      const gaps = new Map();
      const collectedRecords = new Map();
      const collectedBySku = new Map();
      const seenSkcs = new Set(Array.isArray(completedSkcIds) ? completedSkcIds : []);
      const completeSkcs = new Set(Array.isArray(completedSkcIds) ? completedSkcIds : []);
      const skcMinimums = new Map();
      const skcSkuIds = new Map();

      function scanViewportOnce() {
        const allBodyRows = readLiveBodyRows().slice(0, rowLimit);
        if (observer) invalidateRows(observer.takeRecords());
        const readRows = allBodyRows.filter(row => {
          const group = completedRowNodes.get(row);
          return !group || !group.every(node => node.isConnected && completedRowNodes.has(node));
        });
        if (!readRows.length) {
          return { rows: [], expandable: [], hiddenVariantRows: 0, variantCoverage: [], unresolvedVariantDisclosures: 0, completedGroups: [] };
        }
        const singleCellSpans = new Map();
        const thumbnailCells = { column: sweepInfoIndex, rows: [] };
        const siteCells = sweepSiteIndex < 0 ? undefined : { column: sweepSiteIndex, rows: [] };
        const expanded = [];
        for (let index = 0; index < readRows.length; index++) {
          const row = readRows[index];
          const output = expanded[index] ||= [];
          const children = row.children;
          let cellCount = 0;
          let singleCell = null;
          for (let ci = 0; ci < children.length; ci++) {
            const cell = children[ci];
            const tag = cell.tagName;
            if (tag !== "TD" && tag !== "TH") {
              const role = cell.getAttribute("role");
              if (role !== "cell" && role !== "gridcell" && role !== "rowheader" && role !== "columnheader") continue;
            }
            cellCount++;
            singleCell = cell;
          }
          let column = 0;
          for (let ci = 0; ci < children.length; ci++) {
            const cell = children[ci];
            const tag = cell.tagName;
            if (tag !== "TD" && tag !== "TH") {
              const role = cell.getAttribute("role");
              if (role !== "cell" && role !== "gridcell" && role !== "rowheader" && role !== "columnheader") continue;
            }
            while (output[column] !== undefined) column++;
            const colSpan = Math.min(100, Math.max(1, Number(cell.getAttribute("colspan") || cell.getAttribute("aria-colspan")) || 1));
            const rowSpan = Math.min(readRows.length - index, Math.max(1, Number(cell.getAttribute("rowspan") || cell.getAttribute("aria-rowspan")) || 1));
            if (cellCount === 1 && colSpan > 1 && cell === singleCell) singleCellSpans.set(index, { cell, column, colSpan });
            const coversInfo = column <= sweepInfoIndex && sweepInfoIndex < column + colSpan;
            const coversSite = siteCells && column <= sweepSiteIndex && sweepSiteIndex < column + colSpan;
            let needsText = false;
            for (let d = 0; d < colSpan; d++) {
              if (neededColumnSet.has(column + d)) { needsText = true; break; }
            }
            let value = "";
            if (needsText) {
              if (coversInfo && column === sweepInfoIndex) {
                let cached = infoTextCache.get(cell);
                if (cached === undefined) {
                  cached = fastText(cell).slice(0, 4000);
                  infoTextCache.set(cell, cached);
                }
                value = cached;
              } else {
                value = fastText(cell).slice(0, 4000);
              }
            }
            for (let rowOffset = 0; rowOffset < rowSpan; rowOffset++) {
              const target = expanded[index + rowOffset] ||= [];
              if (coversInfo) thumbnailCells.rows[index + rowOffset] = column === sweepInfoIndex ? cell : null;
              if (coversSite) siteCells.rows[index + rowOffset] = column === sweepSiteIndex ? cell : null;
              for (let displacement = 0; displacement < colSpan; displacement++) {
                target[column + displacement] = value;
              }
            }
            column += colSpan;
          }
        }
        const width = Math.max(sweepHeaderWidth, 0, ...expanded.map(r => r.length));
        const columns = width === sweepHeaderWidth ? sweepHeaderColumns : columnNames(productHeadings, width);
        const coverage = new Map();
        const localRowCoverage = new Map();
        const localDisclosures = new Map();
        let localUnresolved = 0;
        const rowsOut = [];
        for (let rowIndex = 0; rowIndex < expanded.length; rowIndex++) {
          const row = expanded[rowIndex];
          let group;
          const infoCell = thumbnailCells.rows[rowIndex];
          const siteCell = siteCells?.rows[rowIndex];
          const spanOf = cell => Number(cell?.getAttribute("rowspan") || cell?.getAttribute("aria-rowspan")) || 0;
          const anchor = spanOf(infoCell) || !spanOf(siteCell) ? infoCell : siteCell;
          const skcId = row[sweepInfoIndex]?.match(/(?:商品)?SKC\s*ID\s*[:：]\s*([1-9]\d{0,23})\b/iu)?.[1];
          if (anchor && skcId) {
            group = coverage.get(anchor);
            if (!group) {
              group = { skcId, span: spanOf(anchor), observed: 0, skuIds: new Set(), pending: 0, auxiliary: 0, uncertain: false,
                firstRow: readRows[rowIndex], rowNodes: [] };
              coverage.set(anchor, group);
            }
            group.observed++;
            group.rowNodes.push(readRows[rowIndex]);
            group.uncertain ||= group.skcId !== skcId;
            localRowCoverage.set(readRows[rowIndex], group);
          }
          const auxiliary = singleCellSpans.get(rowIndex);
          if (auxiliary && auxiliary.column <= sweepSkuIndex && sweepSkuIndex < auxiliary.column + auxiliary.colSpan) {
            const rawAux = fastText(auxiliary.cell);
            const controls = [...auxiliary.cell.querySelectorAll(variantControls)];
            const labelOf = n => fastText(n) || compact(n.getAttribute("aria-label"));
            const known = controls.filter(n => remainingVariants(labelOf(n)) || labelOf(n) === "收起");
            const control = known.length === 1 && known[0];
            const label = control && labelOf(control);
            if (label && controls.length === 1 && (!rawAux || rawAux === label)) {
              const remaining = remainingVariants(label);
              const ariaLabel = compact(control.getAttribute("aria-label"));
              const contradiction = ariaLabel && ariaLabel !== label && (remainingVariants(ariaLabel) || ariaLabel === "收起") ||
                control.getAttribute("aria-expanded") === (remaining ? "true" : "false");
              const vis = isRowVisible(control);
              const unresolved = !group || !vis || contradiction;
              if (unresolved) localUnresolved++;
              if (remaining) localDisclosures.set(control, { remaining, safe: !contradiction && vis });
              if (group) {
                group.auxiliary++;
                group.pending = Math.max(remaining, group.pending);
                group.uncertain ||= unresolved || group.auxiliary !== 1;
              }
              continue;
            }
            if (known.length || remainingVariants(rawAux)) localUnresolved++;
          }
          if (group) {
            const sku = row[sweepSkuIndex];
            if (skuNumber.test(sku) && !group.skuIds.has(sku)) group.skuIds.add(sku);
            else group.uncertain = true;
          }
          if (!row.some(Boolean) || new Set(row.filter(Boolean)).size === 1 && emptyHint.test(row.find(Boolean))) continue;
          const fields = {};
          for (let ci = 0; ci < columns.length; ci++) {
            if (!neededColumnSet.has(ci)) continue;
            const col = columns[ci];
            if (col.visible && (row[ci] || !/^列 \d+$/u.test(col.label))) fields[col.label] = row[ci] || "";
          }
          if (infoCell) {
            if (!thumbCache.has(infoCell)) thumbCache.set(infoCell, productThumbnail(infoCell));
            const image = thumbCache.get(infoCell);
            if (image) fields.商品主图 = image;
          }
          const structured = structuredFields(fields);
          const skuKey = Object.keys(structured).find(k => /^SKU\s*ID$/iu.test(k));
          if (!Object.hasOwn(structured, "商品信息") || !skuKey || remainingVariants(structured[skuKey]) ||
              (!structured[skuKey] && remainingVariants(structured.商品信息))) continue;
          rowsOut.push({ table: "表格 1", fields: structured });
        }
        // Fast fallback check ONLY on unprocessed rows that contain "展开剩余" (O(new rows), never full-table querySelectorAll)
        for (let ri = 0; ri < readRows.length; ri++) {
          const tr = readRows[ri];
          if (!(tr.textContent || "").includes("展开剩余")) continue;
          for (const node of tr.querySelectorAll(variantControls)) {
            const raw = node.textContent || "";
            const aria = node.getAttribute("aria-label") || "";
            if (!raw.includes("展开剩余") && !aria.includes("展开剩余")) continue;
            const label = fastText(node) || compact(aria);
            const remaining = remainingVariants(label);
            if (remaining && !localDisclosures.has(node) && isRowVisible(node) &&
                node.closest("table,[role='grid'],[role='table']") === productBody) {
              localDisclosures.set(node, { remaining, safe: true });
              const group = localRowCoverage.get(tr);
              if (!group) localUnresolved++;
              else group.pending = Math.max(remaining, group.pending);
            }
          }
        }
        const cand = [...localDisclosures.keys()];
        const toggles = cand.filter(n => !cand.some(inner => inner !== n && n.contains(inner)));
        const expandableNow = toggles.filter(n => localDisclosures.get(n).safe);
        const hiddenNow = toggles.reduce((sum, n) => sum + localDisclosures.get(n).remaining, 0);
        const groupsList = [...coverage.values()];
        const completedGroups = [];
        const covOut = groupsList.flatMap(g => {
          const minimum = g.skuIds.size + g.pending;
          const isComplete = !g.uncertain && !g.pending && g.span > 0 && g.observed === g.span &&
            g.skuIds.size + g.auxiliary === g.span;
          if (isComplete) completedGroups.push(g);
          return minimum <= 0 ? [] : [{
            skcId: g.skcId, minimum, firstRow: g.firstRow, complete: isComplete,
          }];
        });
        return { rows: rowsOut, expandable: expandableNow, hiddenVariantRows: hiddenNow,
          variantCoverage: covOut, unresolvedVariantDisclosures: localUnresolved, completedGroups };
      }

      const skuDigits = /^[1-9]\d{0,23}$/u;
      const extractRowIds = fields => {
        const info = fields.商品信息 || "";
        const spuId = fields["SPU ID"] || info.match(/(?:商品)?SPU\s*ID\s*[:：]\s*(\d+)\b/iu)?.[1] || null;
        const skcId = fields["SKC ID"] || info.match(/(?:商品)?SKC\s*ID\s*[:：]\s*(\d+)\b/iu)?.[1] || null;
        const skuEntry = Object.entries(fields).find(([k]) => /^SKU\s*ID$/iu.test(k));
        const skuId = skuEntry?.[1]?.trim() || null;
        const siteEntry = Object.entries(fields).find(([k]) => /^(?:经营站点|站点|市场|销售国家)$/u.test(k));
        const country = siteEntry?.[1]?.trim() || "";
        return {
          spuId: skuDigits.test(spuId || "") ? spuId : null,
          skcId: skuDigits.test(skcId || "") ? skcId : null,
          skuId: skuDigits.test(skuId || "") ? skuId : null,
          country,
        };
      };

      const mergeViewport = snap => {
        let orphan = false;
        const resolved = [];
        for (const record of snap.rows) {
          const ids = extractRowIds(record.fields);
          let spuId = ids.spuId, skcId = ids.skcId, country = ids.country;
          let known = null;
          if ((!spuId || !skcId) && ids.skuId) {
            const matches = collectedBySku.get(ids.skuId)?.filter(p =>
              (!spuId || p.spuId === spuId) && (!skcId || p.skcId === skcId) && (!country || p.country === country));
            if (matches?.length === 1) {
              known = matches[0];
              spuId ||= known.spuId;
              skcId ||= known.skcId;
              country ||= known.country;
            }
          }
          if (!spuId || !skcId) { orphan = true; continue; }
          resolved.push({ record, spuId, skcId, skuId: ids.skuId, country, known });
        }
        if (orphan) return { orphan: true, added: 0 };
        let added = 0;
        const siteColLabel = sweepSiteIndex >= 0 ? sweepHeaderColumns[sweepSiteIndex]?.label : null;
        for (const item of resolved) {
          const key = JSON.stringify([item.spuId, item.skcId, item.skuId || "", item.country || ""]);
          const existing = collectedRecords.get(key);
          if (!existing) {
            const fields = item.known ? {
              ...item.record.fields,
              ...(!item.record.fields["SPU ID"] && { "SPU ID": item.spuId }),
              ...(!item.record.fields["SKC ID"] && { "SKC ID": item.skcId }),
              ...(!item.record.fields.商品主图 && item.known.fields.商品主图 && { 商品主图: item.known.fields.商品主图 }),
              ...(!item.record.fields.商品信息 && item.known.fields.商品信息 && { 商品信息: item.known.fields.商品信息 }),
              ...(siteColLabel && !item.record.fields[siteColLabel] && item.country && { [siteColLabel]: item.country }),
            } : item.record.fields;
            const entry = { record: { table: item.record.table, fields }, spuId: item.spuId, skcId: item.skcId,
              skuId: item.skuId, country: item.country, fields };
            collectedRecords.set(key, entry);
            if (item.skuId) {
              let list = collectedBySku.get(item.skuId);
              if (!list) collectedBySku.set(item.skuId, list = []);
              list.push(entry);
            }
            added++;
          } else if (!existing.fields.商品主图 && item.record.fields.商品主图) {
            existing.fields.商品主图 = item.record.fields.商品主图;
          }
          seenSkcs.add(item.skcId);
          if (item.skuId) {
            let set = skcSkuIds.get(item.skcId);
            if (!set) skcSkuIds.set(item.skcId, set = new Set());
            set.add(item.skuId);
          }
        }
        for (const cov of snap.variantCoverage) {
          const prevMin = skcMinimums.get(cov.skcId) || 0;
          const nextMin = Math.max(prevMin, cov.minimum);
          skcMinimums.set(cov.skcId, nextMin);
          if (cov.complete && (skcSkuIds.get(cov.skcId)?.size || 0) >= nextMin) {
            completeSkcs.add(cov.skcId);
          }
        }
        for (const group of snap.completedGroups || []) {
          if (completeSkcs.has(group.skcId)) {
            for (const rowNode of group.rowNodes) completedRowNodes.set(rowNode, group.rowNodes);
          }
        }
        return { orphan: false, added };
      };

      const pageSatisfied = () => {
        if (sweepExpectedSkcs == null) return false;
        if (expandVariants) return completeSkcs.size >= sweepExpectedSkcs && maxHidden === 0 && maxUnresolved === 0;
        return seenSkcs.size >= sweepExpectedSkcs;
      };

      let maxHidden = 0, maxUnresolved = 0, steps = 0, expandedClicks = 0, didGapPass = false, incompleteSweep = false;
      const sweepStart = performance.now();

      return (async () => {
        observer?.observe(productBody, { subtree: true, childList: true, characterData: true, attributes: true,
          attributeFilter: ["src", "rowspan", "colspan", "aria-expanded", "data-row-key"] });
        const waitIfLoading = async () => {
          const start = performance.now();
          let inv = checkInvariants();
          if (!inv) return null;
          if (inv.code !== "loading") return inv;
          const loadDeadline = performance.now() + 20_000;
          let waited = false;
          while (inv?.code === "loading" && performance.now() < loadDeadline) {
            waited = true;
            await waitMs(120);
            inv = checkInvariants();
          }
          if (!inv && waited) {
            // Let newly rendered table rows settle after the loading overlay disappears.
            await waitMs(220);
            inv = checkInvariants();
          }
          stats.loadingMs += performance.now() - start;
          return inv;
        };

        const scan = () => {
          const start = performance.now();
          const snap = scanViewportOnce();
          stats.parseMs += performance.now() - start;
          stats.endHeapMiB = heap();
          stats.heapLimitMiB = Math.round((performance.memory?.jsHeapSizeLimit || 0) / 1048576);
          stats.peakHeapMiB = Math.max(stats.peakHeapMiB, stats.endHeapMiB);
          return snap;
        };
        const processStop = async () => {
          let snap = scan();
          for (let round = 0; expandVariants && snap.expandable.length > 0 && round < 8; round++) {
            const clicked = [];
            for (const control of snap.expandable) {
              if (!productBody.contains(control) || !safePaginationTarget(control)) continue;
              const lbl = fastText(control) || compact(control.getAttribute("aria-label"));
              if (!remainingVariants(lbl)) continue;
              control.click();
              clicked.push(control);
            }
            if (!clicked.length) break;
            expandedClicks += clicked.length;
            const expandStart = performance.now();
            await waitDomUpdate(productBody, 2500, () =>
              clicked.every(c => !c.isConnected || !remainingVariants(fastText(c) || compact(c.getAttribute("aria-label")))));
            await waitFrame(16);
            const inv = await waitIfLoading();
            if (inv) return { fatal: inv };
            stats.expandMs += performance.now() - expandStart;
            snap = scan();
          }
          for (const cov of snap.variantCoverage) {
            skcMinimums.set(cov.skcId, Math.max(cov.minimum, skcMinimums.get(cov.skcId) || 0));
          }
          const merged = mergeViewport(snap);
          for (const cov of snap.variantCoverage) {
            if (completeSkcs.has(cov.skcId)) gaps.delete(cov.skcId);
            else if (viewport) gaps.set(cov.skcId, viewport.scrollTop);
          }
          if (!merged.orphan) {
            maxHidden = Math.max(maxHidden, snap.hiddenVariantRows);
            maxUnresolved = Math.max(maxUnresolved, snap.unresolvedVariantDisclosures);
          }
          return { ...merged, snap };
        };

        const scrollAndWait = async targetTop => {
          if (!viewport) return;
          const clamped = Math.max(0, Math.min(targetTop, Math.max(0, viewport.scrollHeight - viewport.clientHeight)));
          const beforeTop = viewport.scrollTop;
          if (Math.abs(beforeTop - clamped) <= 1) return;
          if (typeof viewport.scrollTo === "function") viewport.scrollTo({ top: clamped, behavior: "instant" });
          else viewport.scrollTop = clamped;
          steps++;
          // A settled mutation already includes a frame of quiet time. Only
          // wait for another frame when the virtual list has not responded.
          if (!await waitDomUpdate(productBody, 36)) await waitFrame(16);
        };

        if (viewport) {
          const sc0 = readScrollPos();
          if (Number.isFinite(resumeTop) && resumeTop > 2) {
            await scrollAndWait(resumeTop);
          } else if (sc0.top > 2) {
            await scrollAndWait(0);
          }
        }

        let inv = await waitIfLoading();
        if (inv) return inv;
        let stop = await processStop();
        if (stop.fatal) return stop.fatal;
        if (stop.orphan) incompleteSweep = true;

        let stride = 0.90, stableStops = 0;
        let partialSweep = false;
        let lastTop = viewport ? readScrollPos().top : 0;

        while (viewport && !pageSatisfied() && !incompleteSweep) {
          if (steps > 0 && performance.now() - sweepStart >= sweepBudgetMs) {
            partialSweep = true;
            break;
          }
          const sc = readScrollPos();
          if (sc.top >= sc.end - 2) {
            if (sweepExpectedSkcs != null && !pageSatisfied()) {
              // A known split group is cheaper to revisit than an entire page.
              if (!didGapPass && gaps.size && gaps.size <= 8 && seenSkcs.size === sweepExpectedSkcs) {
                didGapPass = true;
                maxHidden = maxUnresolved = 0;
                for (const top of new Set(gaps.values())) {
                  await scrollAndWait(Math.max(0, top - sc.height * 0.35));
                  inv = await waitIfLoading();
                  if (inv) return inv;
                  stop = await processStop();
                  if (stop.fatal) return stop.fatal;
                  if (pageSatisfied()) break;
                }
                break;
              }
              const prevEnd = sc.end;
              await waitDomUpdate(productBody, 1200, () => Math.max(0, viewport.scrollHeight - viewport.clientHeight) > prevEnd + 2);
              const afterWait = readScrollPos();
              if (afterWait.end > prevEnd + 2) continue;
              if (!didGapPass && !(Number.isFinite(resumeTop) && resumeTop > 2)) {
                didGapPass = true;
                stride = 0.5;
                maxHidden = 0;
                maxUnresolved = 0;
                await scrollAndWait(0);
                lastTop = readScrollPos().top;
                stop = await processStop();
                if (stop.fatal) return stop.fatal;
                continue;
              }
            }
            break;
          }

          let stepStride = stride;
          const tailCov = stop.snap?.variantCoverage?.at(-1);
          if (tailCov && !tailCov.complete && !completeSkcs.has(tailCov.skcId) && stepStride > 0.55) {
            stepStride = 0.68;
          }
          const prevTop = sc.top;
          const nextTop = Math.min(sc.end, prevTop + Math.max(2, Math.floor(sc.height * stepStride)));
          await scrollAndWait(nextTop);
          inv = await waitIfLoading();
          if (inv) return inv;
          stop = await processStop();
          if (stop.fatal) return stop.fatal;
          if (stop.orphan) {
            stats.backtracks++;
            stride = Math.min(stride, 0.7);
            stableStops = 0;
            let recovered = false;
            const distance = readScrollPos().top - prevTop;
            for (const frac of [0.5, 0.25]) {
              const back = prevTop + Math.floor(distance * frac);
              if (back <= prevTop + 2) break;
              await scrollAndWait(back);
              inv = await waitIfLoading();
              if (inv) return inv;
              stop = await processStop();
              if (stop.fatal) return stop.fatal;
              if (!stop.orphan) { recovered = true; break; }
            }
            if (!recovered) {
              incompleteSweep = true;
              break;
            }
          }
          if (!didGapPass && stop.added && ++stableStops >= 3) stride = Math.min(0.98, stride + 0.04);
          const curTop = readScrollPos().top;
          if (curTop <= lastTop + 1 && curTop < readScrollPos().end - 2) {
            incompleteSweep = true;
            break;
          }
          lastTop = curTop;
        }

        const recordsOut = [...collectedRecords.values()].map(entry => entry.record);
        const sweepRecordsKey = JSON.stringify([
          recordsOut.length, recordsOut.slice(0, 2).map(r => r.fields), recordsOut.at(-1)?.fields,
        ]);
        const sweepInventoryKey = JSON.stringify([page, rowTotal, size, sweepRecordsKey, liveCount, maxHidden, maxUnresolved]);
        const sweepMore = nextButtons.length > 0 || Number.isInteger(page) && size > 0 && page * size < rowTotal;
        const emptyMessage = recordsOut.length ? undefined : readEmptyMessage();
        const currentScroll = viewport ? readScrollPos() : null;
        const nextResumeTop = partialSweep && currentScroll
          ? Math.max(0, currentScroll.top - Math.floor(currentScroll.height * 0.2)) : currentScroll?.top ?? 0;
        return {
          ok: true, swept: true, partialSweep, incompleteSweep,
          resumeTop: nextResumeTop,
          records: recordsOut, empty: Boolean(emptyMessage), page, total: rowTotal, size,
          more: sweepMore, allScope, selectedAll, allCount, liveCount, liveScope,
          confirmedEmpty: Boolean(emptyMessage && exactTotal && rowTotal === 0 &&
            (inventoryScope === "active" ? liveScope : selectedAll && allCount === 0)),
          tableFound: Boolean(productBody), pageKey: sweepInventoryKey, recordsKey: sweepRecordsKey,
          fullyRendered: pageSatisfied(), scroll: currentScroll, warnings,
          expectedSkcs: sweepExpectedSkcs, hiddenVariantRows: maxHidden, expandableGroupCount: 0,
          variantCoverage: [...skcMinimums.entries()].map(([skcId, minimum]) => ({
            skcId, minimum, complete: completeSkcs.has(skcId),
          })),
          unresolvedVariantDisclosures: maxUnresolved,
          visibility: document.visibilityState,
          sweepStats: { ...stats, steps, expandedClicks, elapsedMs: Math.round(performance.now() - sweepStart), didGapPass },
        };
      })().finally(() => observer?.disconnect());
    }
    const productRows = records.filter(({ fields }) => {
      const sku = Object.keys(fields).find(key => /^SKU\s*ID$/iu.test(key));
      return Object.hasOwn(fields, "商品信息") && sku && !remainingVariants(fields[sku]) &&
        !(!fields[sku] && remainingVariants(fields.商品信息));
    });
    for (const table of inventoryTables) {
      for (const node of table.querySelectorAll(variantControls)) {
        const raw = node.textContent || "";
        const aria = node.getAttribute("aria-label") || "";
        if (!raw.includes("展开剩余") && !aria.includes("展开剩余")) continue;
        const remaining = remainingVariants(variantLabel(node));
        if (remaining && !disclosures.has(node) && rendered(node) && node.closest("table,[role='grid'],[role='table']") === table &&
            node.closest("tbody,[role='rowgroup'],tr,[role='row']")) {
          disclosures.set(node, { remaining, safe: true });
          const group = rowCoverage.get(node.closest("tr,[role='row']"));
          if (!group) unresolvedVariantDisclosures++;
          else group.pending = Math.max(remaining, group.pending);
        }
      }
    }
    const candidates = [...disclosures.keys()];
    const variantToggles = candidates.filter(node => !candidates.some(inner => inner !== node && node.contains(inner)));
    const expandable = variantToggles.filter(node => disclosures.get(node).safe);
    const hiddenVariantRows = variantToggles.reduce((sum, node) => sum + disclosures.get(node).remaining, 0);
    const variantCoverage = coverageGroups.flatMap(group => {
      const minimum = group.skuIds.size + group.pending;
      return minimum <= 0 ? [] : [{ skcId: group.skcId, minimum,
        complete: !group.uncertain && !group.pending && group.span > 0 && group.observed === group.span &&
          group.skuIds.size + group.auxiliary === group.span }];
    });
    const mountedSkcs = new Set(productRows.map(({ fields }) => fields["SKC ID"]).filter(Boolean)).size;
    const expectedSkcs = Number.isSafeInteger(rowTotal) && size > 0
      ? Math.max(0, Math.min(size, rowTotal - ((page ?? 1) - 1) * size)) : null;
    const viewportDiagnostic = inventoryDiagnostics === true && {
      mountedSkcs, expectedSkcs, mountedRows: productTableRows.length,
      auxiliaryVariantRows, unresolvedVariantDisclosures,
      unresolvedSkuRows: productRows.filter(({ fields }) => !Object.entries(fields)
        .some(([label, value]) => /^SKU\s*ID$/iu.test(label) && /^[1-9]\d{0,23}$/u.test(value))).length,
      ancestors: tableAncestors.map(({ node, height, scrollHeight, top, overflowY, overflowX, outside }) => ({
        tag: node.tagName, role: node.getAttribute("role") || "", classes: [...node.classList].slice(0, 4).map(name => name.slice(0, 48)),
        height, scrollHeight, top, overflowY, overflowX, outside, selected: node === viewport,
      })),
    };
    const recordsKey = JSON.stringify([
      productRows.length, productRows.slice(0, 2).map(row => row.fields), productRows.at(-1)?.fields,
    ]);
    const inventoryKey = JSON.stringify([page, rowTotal, size, recordsKey, liveCount, hiddenVariantRows, unresolvedVariantDisclosures]);
    if (action === "inventory-viewport") {
      if (!samePage || prior[2] !== size || !productBody || kind !== "products")
        return { ok: false, code: "pager-changed", error: "调整可视区域前未能核实商品列表的页码和筛选范围。" };
      if (expectedSkcs != null && mountedSkcs >= expectedSkcs) return { ok: true, applied: false, reason: "already-complete" };
      if (!scrollOwner || !expectedSkcs) return { ok: true, applied: false, reason: "unavailable" };
      const limit = groupedSweep ? Math.min(1900, scrollOwner.height * 3) : size === 500 ? 6000 : 14_000;
      const height = Math.min(limit, scrollOwner.scrollHeight + 40);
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
    if (action === "inventory-expand") {
      if (!samePage || prior[2] !== size || expectedPageKey !== inventoryKey || !productBody || kind !== "products")
        return { ok: false, code: "pager-changed", error: "展开规格前未能核实商品列表的可见数据和筛选范围。" };
      let expandedGroups = 0;
      for (const control of expandable) {
        // A native toggle can synchronously replace its row group. Check that
        // remaining controls still belong to the same table before using them.
        if (!inventoryTables.has(control.closest("table,[role='grid'],[role='table']")) ||
            !remainingVariants(compact(control.innerText || control.textContent || control.getAttribute("aria-label"))) || !safePaginationTarget(control)) continue;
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
    const emptyMessage = productRows.length ? undefined : readEmptyMessage();
    // The recommendations below the pager can have their own empty state.
    // A zero footer alone also appears briefly during initial loading.
    const emptyAll = selectedAll && allScope && allCount === 0;
    const grid = productBody?.closest('[class*="TB_innerMiddle_"]') || productBody;
    const emptyInventory = !productRows.length && !productTableRows.length && rowTotal === 0 &&
      Boolean(grid && [...grid.querySelectorAll('[class*="TB_emptyData_"],td,[role="status"]')]
        .some(node => rendered(node) && emptyHint.test(text(node))));
    return {
      ok: true, records: productRows, empty: Boolean(emptyMessage), page, total: rowTotal, size,
      more, allScope, selectedAll, allCount, liveCount, liveScope,
      confirmedEmpty: Boolean(emptyMessage && exactTotal && rowTotal === 0 &&
        (inventoryScope === "active" ? emptyInventory && liveCount === 0 && (liveScope || emptyAll) : emptyAll)),
      tableFound: Boolean(productBody), pageKey: inventoryKey, recordsKey, fullyRendered, scroll, warnings,
      expectedSkcs, hiddenVariantRows, expandableGroupCount: expandable.length, variantCoverage, unresolvedVariantDisclosures,
      visibility: document.visibilityState,
      ...(viewportDiagnostic && { viewportDiagnostic }),
    };
  }
  const reportKey = JSON.stringify([page, records.length, records.slice(0, 2), records.at(-1)]);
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
    ? [...new Set(lines().filter(line => line.length < 1300 && !ignoredOverview.test(line)))].slice(0, 220)
    : [];
  const emptyMessage = readEmptyMessage();
  if (!records.length && !groups.length && !overview.length && !emptyMessage) {
    return { ok: false, code: "loading", error: "当前页面没有可识别的数据，请等页面加载后重试。" };
  }
  if (kind === "marketing" && [...main.querySelectorAll("canvas")].some(rendered)) {
    warnings.push("保留页面文字指标和表格，图表没有可读取的时间序列时不计算图点。");
  }
  if (nextButtons.length > 1) warnings.push("页面有多个可用的分页控件，仅保留已读数据。");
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
  return {
    ok: true, title: document.title, sectionHeadings, records, filters, stats, overview, emptyMessage,
    page, total: readTotal(), pageKey: reportKey, next: nextButtons.length === 1, warnings,
  };
}
