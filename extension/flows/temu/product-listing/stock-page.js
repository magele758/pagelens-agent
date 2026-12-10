/** Verify all inventory affected by one stock confirmation in the pinned draft. */
export async function temuStockPage({ href, kind, key, value, rows, warehouse, expectedSite, workbookStock, verifyPriceRow = false }) {
  const onPage = () => window === window.top && location.origin === "https://agentseller.temu.com" &&
    location.pathname === "/goods/edit" && location.href === href;
  const clean = text => String(text ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden");
  const enabled = node => visible(node) && !node.matches(':disabled,[readonly]') && !node.closest('[aria-disabled="true"]');
  const unique = list => list.length === 1 ? list[0] : null;
  const fail = (code, message) => ({ ok: false, code, message });
  const root = document.getElementById("page_container_id");
  const modals = () => [...document.querySelectorAll(
    '[class*="MDL_inner_"],dialog[open],[role="alertdialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]',
  )].filter(visible);
  const labelKey = text => clean(text).toLowerCase();
  const scopedSite = verifyPriceRow && typeof expectedSite === "string" ? labelKey(expectedSite) : "";
  const stockGridTimeout = workbookStock ? 10_000 : scopedSite ? 6500 : 2200;
  let lockedDepot;
  function nativeText(node) {
    if (!visible(node) || node.matches("style,script,template")) return "";
    if (typeof node.innerText === "string") return clean(node.innerText);
    return clean([...node.childNodes].map(child => child.nodeType === Node.TEXT_NODE ? child.textContent
      : child.nodeType === Node.ELEMENT_NODE ? nativeText(child) : "").join(""));
  }
  const exact = (node, text) => [node, ...node.querySelectorAll("*")].some(el => {
    if (!visible(el)) return false;
    const direct = [...el.childNodes].filter(child => child.nodeType === Node.TEXT_NODE)
      .map(child => child.textContent).join("");
    return labelKey(el.textContent) === labelKey(text) || labelKey(direct) === labelKey(text);
  });
  const activeStock = () => {
    return unique(modals().filter(node => node.matches('[data-testid="beast-core-modal-inner"]') &&
      [...node.children].some(child => child.matches('[class*="MDL_header_"]') && clean(child.textContent) === "填写库存")));
  };
  const onlyStock = dialog => dialog && modals().every(node => node === dialog || node.contains(dialog));
  const action = (dialog, label) => unique([...dialog.querySelectorAll('button,[role="button"]')]
    .filter(node => enabled(node) && clean(node.textContent) === label));
  const numeric = value => (typeof value === "string" || typeof value === "number") &&
    /^\d+$/u.test(clean(value)) && Number.isSafeInteger(Number(value));
  const validKey = value => typeof value === "string" && /^[\w-]{1,80}$/u.test(value);

  function headerCells(table) {
    const head = table.tHead;
    if (!head) return [];
    const lastRow = head.rows[head.rows.length - 1];
    // Temu's React table also mounts the header cells directly into <thead>.
    return lastRow ? [...lastRow.cells] : [...head.children].filter(cell => cell.matches("th,td"));
  }

  function columns(table, names) {
    return headerCells(table).filter(cell => cell.colSpan === 1 && visible(cell) && names.some(name =>
      exact(cell, name) || name === "当前库存" && /^当前库存\s*\(选填[^()]*\)$/u.test(labelKey(cell.textContent)) ||
      name === "卖家自发货仓" && /^卖家自发货仓\s*多发货仓时[，,]?\s*订单就近发货(?:\s*无可选发货仓\?\s*去创建\s*刷新)?$/u.test(labelKey(nativeText(cell)))));
  }

  function columnIndex(table, header) {
    const cells = headerCells(table);
    return cells.slice(0, cells.indexOf(header)).reduce((total, cell) => total + cell.colSpan, 0);
  }

  function tableRows(table) {
    return [...table.tBodies].flatMap(body => {
      const carried = new Map();
      return [...body.rows].map((row, index) => {
        const cells = [];
        for (const [column, { cell, end }] of carried) {
          if (index < end) cells[column] = cell;
        }
        let column = 0;
        for (const cell of row.cells) {
          while (cells[column]) column++;
          const end = cell.rowSpan === 0 ? body.rows.length : index + cell.rowSpan;
          for (let covered = 0; covered < cell.colSpan; covered++, column++) {
            cells[column] = cell;
            carried.set(column, { cell, end });
          }
        }
        return { row, cells };
      });
    });
  }

  function modalGrid(dialog, names) {
    const tables = [...dialog.querySelectorAll("table")].filter(visible);
    const headers = tables.filter(table => names.every(name => columns(table, [name]).length === 1));
    const head = unique(headers);
    if (!head) return null;
    if (head.tBodies.length) return { head, body: head };
    const grid = head.closest('[class*="TB_innerMiddle_"]');
    if (!grid || !dialog.contains(grid)) return null;
    const body = unique(tables.filter(table => table !== head && table.closest('[class*="TB_innerMiddle_"]') === grid &&
      !headerCells(table).length && table.tBodies.length));
    return body ? { head, body } : null;
  }

  function workbookWarehouse(dialog) {
    const relation = modalGrid(dialog, ["覆盖站点", "卖家自发货仓"]);
    if (!relation) return null;
    const { head, body } = relation;
    const siteIndex = columnIndex(head, columns(head, ["覆盖站点"])[0]);
    const depotIndex = columnIndex(head, columns(head, ["卖家自发货仓"])[0]);
    const entry = unique(tableRows(body).filter(({ row, cells }) => visible(row) && labelKey(nativeText(cells[siteIndex])) === scopedSite));
    const depot = nativeText(entry?.cells[depotIndex]);
    return depot && !/^(?:-|—|请选择|未设置)$/u.test(depot) ? depot : null;
  }

  function workbookSkuMatches() {
    if (!workbookStock) return true;
    const holder = unique([...root.querySelectorAll('[id$=".skuCode"]')].filter(node => visible(node) &&
      /^(?:productSkuMap|productSkuVolumeWeightMap)\.([\w-]+)\.skuCode$/u.exec(node.id)?.[1] === key));
    if (!holder) return false;
    const input = holder.matches("input,textarea") ? holder : unique([...holder.querySelectorAll("input,textarea")].filter(visible));
    return input && clean(input.value) === workbookStock.sellerSku;
  }

  function listingCell(skuKey) {
    if (!root) return null;
    const identified = [...root.querySelectorAll(`[id="sku_stock_${skuKey}"]`)].filter(visible);
    if (identified.length || !verifyPriceRow) return unique(identified);
    const price = unique([...root.querySelectorAll('[id*=".siteSupplierPriceMap."]')].filter(node =>
      visible(node) && /^(?:productSkuMap|productSkuVolumeWeightMap)\.([\w-]+)\.siteSupplierPriceMap\.[\w-]+$/u.exec(node.id)?.[1] === skuKey));
    const row = price?.closest("tbody tr");
    const table = row?.closest("table");
    if (!table) return null;
    const stockHeader = unique(headerCells(table).filter(cell => cell.colSpan === 1 && visible(cell) &&
      (exact(cell, "库存") || /^库存\s*\(/u.test(clean(cell.textContent)))));
    const stockCell = stockHeader && tableRows(table).find(entry => entry.row === row)?.cells[columnIndex(table, stockHeader)];
    return stockCell?.parentElement === row && unique(stockEditors(stockCell)) ? stockCell : null;
  }

  const stockEditors = cell => [...cell.querySelectorAll('svg[data-testid="beast-core-icon-edit"],img[alt="编辑库存"]')].filter(enabled);

  function listingStock(cell) {
    if (!cell) return null;
    const named = [...cell.querySelectorAll('[class*="sku-stock-input_stockView__"]')].filter(visible);
    let display = unique(named);
    if (!named.length) {
      const edit = unique(stockEditors(cell));
      if (!edit) return null;
      // The editable summary also renders as <div><span>0</span><svg …/></div>.
      const sibling = unique([...edit.parentElement.children].filter(node => node !== edit && visible(node)));
      if (!sibling?.matches("span") || sibling.childElementCount ||
          [...edit.parentElement.childNodes].some(node => node.nodeType === Node.TEXT_NODE && clean(node.textContent))) return null;
      display = sibling;
    }
    if (!display) return null;
    const current = clean(display.textContent);
    if (numeric(current)) return { value: current, source: "listing" };
    if (!["", "-", "—"].includes(current)) return null;
    const td = cell.closest("td");
    const table = td?.closest("table");
    if (!table) return null;
    const stockHeader = unique(headerCells(table).filter(header => header.colSpan === 1 && visible(header) &&
      /^库存\s*\(/u.test(clean(header.textContent)) && /未填写则默认为\s*0(?:\D|$)/u.test(clean(header.textContent))));
    if (!stockHeader) return null;
    const row = tableRows(table).find(entry => entry.row === td.parentElement);
    return row?.cells[columnIndex(table, stockHeader)] === td ? { value: "0", source: "platform-default" } : null;
  }

  function modalTargets(dialog, requested) {
    const selector = scopedSite ? "table" : 'table[class*="performance-table_performanceTable__"]';
    const stockHeaders = ["当前库存", "发货仓", "覆盖站点"];
    const grid = workbookStock ? modalGrid(dialog, [...stockHeaders, "容量"]) : null;
    const head = grid?.head ?? (!workbookStock && unique([...dialog.querySelectorAll(selector)].filter(node =>
      visible(node) && stockHeaders.every(name => columns(node, [name]).length === 1))));
    const table = grid?.body ?? head;
    if (!head || !table) return null;
    const boundDepot = workbookStock ? workbookWarehouse(dialog) : null;
    if (workbookStock && (!boundDepot || lockedDepot && boundDepot !== lockedDepot)) return null;
    const [stock] = columns(head, ["当前库存"]);
    const [warehouseColumn] = columns(head, ["发货仓"]);
    const current = /\s*当前\s*sku$/u;
    const marker = unique([...table.querySelectorAll("tbody td")].filter(cell => visible(cell) &&
      (exact(cell, "当前sku") || scopedSite && exact(cell, "当前 sku") || workbookStock &&
        current.test(labelKey(cell.textContent)) && labelKey(cell.textContent).replace(current, "") === labelKey(workbookStock.variation))));
    if (!marker) return null;
    const warehouseIndex = columnIndex(head, warehouseColumn);
    const stockIndex = columnIndex(head, stock);
    const [siteColumn] = columns(head, ["覆盖站点"]);
    const siteIndex = columnIndex(head, siteColumn);
    const capacityIndex = workbookStock ? columnIndex(head, columns(head, ["容量"])[0]) : -1;
    const activeRows = tableRows(table).filter(({ row }) => visible(row));
    // The popup confirms the whole table. Every active row must be accounted for, including
    // rows with shared size cells, before making any changes.
    if (activeRows.length !== requested.length || scopedSite && activeRows.length !== 1) return null;
    const candidates = activeRows.map(({ row, cells }) => ({
      row,
      variation: cells.slice(0, warehouseIndex).map(cell => labelKey(workbookStock ? nativeText(cell) : cell?.textContent).replace(current, "")),
      capacity: labelKey(nativeText(cells[capacityIndex])).replace(current, ""),
      depot: workbookStock ? nativeText(cells[warehouseIndex]) : clean(cells[warehouseIndex]?.textContent),
      stock: cells[stockIndex],
      site: labelKey(scopedSite ? nativeText(cells[siteIndex]) : cells[siteIndex]?.textContent),
    }));
    const targets = new Map();
    const matchedRows = new Set();
    for (const request of requested) {
      const match = request.labels.size ? unique(candidates.filter(({ variation }) =>
        variation.length > 0 && variation.every(label => label && request.labels.has(label)))) : candidates[0];
      if (!match || matchedRows.has(match.row) || !match.depot || (warehouse != null && match.depot !== clean(warehouse)) ||
          (scopedSite && (match.site !== scopedSite || /^(?:-|—|请选择|未设置)$/u.test(match.depot))) ||
          (workbookStock && (match.depot !== boundDepot || match.capacity !== labelKey(workbookStock.variation))) ||
          !match.stock || match.stock.parentElement !== match.row ||
          (request.key === key && match.row !== marker.parentElement)) return null;
      const inputSelector = scopedSite ? 'input[type="text"][placeholder="请输入"],input[type="number"][placeholder="请输入"],input[data-testid="beast-core-inputNumber-htmlInput"][placeholder="请输入"]'
        : 'input[data-testid="beast-core-inputNumber-htmlInput"][placeholder="请输入"]';
      const input = unique([...match.stock.querySelectorAll(inputSelector)].filter(enabled));
      if (!input) return null;
      matchedRows.add(match.row);
      targets.set(request.key, input);
    }
    if (workbookStock) lockedDepot = boundDepot;
    return targets;
  }

  async function waitFor(check, timeout = 2200) {
    const deadline = Date.now() + timeout;
    do {
      if (!onPage()) return null;
      const outcome = check();
      if (outcome) return outcome;
      await new Promise(resolve => setTimeout(resolve, 55));
    } while (Date.now() < deadline);
    return null;
  }

  if (!onPage()) return fail("PAGE_CHANGED", "Temu 商品草稿已切换。");
  if (modals().length) return fail("MODAL_BLOCKED", "当前页已有弹窗，暂不能操作 SKU 库存。");
  if (!validKey(key)) return fail("VALUE_INVALID", "未提供唯一的 SKU 标识。");
  const cell = listingCell(key);
  if (!cell) return fail("SKU_STOCK_CONTROL_MISSING", "未找到当前 SKU 的库存列。");
  if (kind === "inspect") return workbookSkuMatches() ? { ok: true, ...listingStock(cell) }
    : fail("SKU_STOCK_WAREHOUSE_REQUIRED", "未核对到工作簿中指定的 SKU 货号，未读取库存。");
  const inspectRows = kind === "inspect-rows";
  const batch = kind === "write-batch" || inspectRows;
  const changes = kind === "write" ? [{ key, value }] : rows;
  if ((!batch && kind !== "write") || !Array.isArray(changes) || changes[0]?.key !== key ||
      changes.some(request => !validKey(request?.key) || !numeric(request.value) ||
        batch && (!Array.isArray(request.labels) || (changes.length > 1 && !request.labels.length) ||
          request.labels.some(label => typeof label !== "string" || !clean(label)))) ||
      new Set(changes.map(request => request.key)).size !== changes.length) {
    return fail("VALUE_INVALID", "请提供无重复、数量为非负整数的 SKU 库存。");
  }
  if (workbookStock && (!scopedSite || changes.length !== 1 || !/^[\p{L}\p{N}._-]{1,64}$/u.test(workbookStock.sellerSku || "") ||
      typeof workbookStock.variation !== "string" || !clean(workbookStock.variation) ||
      !numeric(workbookStock.quantity) || Number(workbookStock.quantity) !== Number(changes[0].value) ||
      !workbookSkuMatches())) return fail("SKU_STOCK_WAREHOUSE_REQUIRED", "未核对到工作簿中指定的 SKU 货号和库存，库存未更改。");
  const requested = changes.map(({ key, value, labels }) => ({ key, value: Number(value), labels: new Set(labels?.map(labelKey)) }));
  if (requested.some(request => !listingCell(request.key))) return fail("SKU_STOCK_CONTROL_MISSING", "有 SKU 库存列无法核对。");
  const readback = () => {
    const entries = requested.map(request => [request.key, listingStock(listingCell(request.key))]);
    if (!entries.every(([, stock], index) => stock && Number(stock.value) === requested[index].value)) return null;
    return { values: Object.fromEntries(entries.map(([key, stock]) => [key, stock.value])),
      defaultedKeys: entries.flatMap(([key, stock]) => stock.source === "platform-default" ? [key] : []) };
  };
  const success = (status, values) => ({ ok: true, status, ...(batch ? { values } : { value: values[key] }) });
  const alreadySet = readback();
  if (alreadySet) return { ...success("unchanged", alreadySet.values), defaultedKeys: alreadySet.defaultedKeys };

  async function openStock() {
    if (!onPage() || modals().length || !workbookSkuMatches()) return null;
    const current = listingCell(key);
    const trigger = current && unique(stockEditors(current));
    if (!trigger) return null;
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    return await waitFor(activeStock, stockGridTimeout);
  }
  function storedValues(plan) {
    if (!plan) return null;
    const values = requested.map(({ key }) => [key, plan.get(key)?.value]);
    return values.every(([, amount], index) => numeric(amount) && Number(amount) === requested[index].value)
      ? Object.fromEntries(values) : null;
  }
  async function closeStock(dialog) {
    if (!onPage() || !onlyStock(dialog) || activeStock() !== dialog) return false;
    const cancel = action(dialog, "取消");
    if (!cancel) return false;
    cancel.click();
    return Boolean(await waitFor(() => !modals().length));
  }
  let dialog = await openStock();
  if (!onlyStock(dialog)) return modals().length ? fail("MODAL_BLOCKED", "当前页弹窗已变化。")
    : fail("SKU_STOCK_CONTROL_MISSING", "未能打开当前 SKU 的填写库存弹窗。");
  let sent = false;
  try {
    const targets = () => onlyStock(dialog) && activeStock() === dialog ? modalTargets(dialog, requested) : null;
    const initialTargets = () => {
      if (workbookStock && !dialog.isConnected) {
        const current = activeStock();
        if (onlyStock(current)) dialog = current;
      }
      return targets();
    };
    let plan = await waitFor(initialTargets, stockGridTimeout);
    if (!plan) return fail("SKU_STOCK_WAREHOUSE_REQUIRED", "无法逐一核对弹窗中的所有 SKU 与发货仓，库存未更改。");
    const stored = storedValues(plan);
    if (stored || inspectRows) {
      const values = stored ?? Object.fromEntries(requested.map(({ key }) => {
        const current = plan.get(key)?.value;
        return [key, numeric(current) ? current : null];
      }));
      if (!await closeStock(dialog)) return fail("MODAL_BLOCKED", "核对发货仓后未能关闭库存弹窗。");
      return success(stored ? "unchanged" : "inspected", values);
    }
    for (const request of requested) {
      if (!onPage() || !onlyStock(dialog) || activeStock() !== dialog) {
        return fail("SKU_QUANTITY_UNVERIFIED", "填写时 SKU 或发货仓已变化。");
      }
      if (scopedSite || !enabled(plan.get(request.key))) plan = targets();
      const input = plan?.get(request.key);
      if (!enabled(input)) return fail("SKU_QUANTITY_UNVERIFIED", "该 SKU 的库存输入已变化。");
      const desired = String(request.value);
      if (input.maxLength > 0 && desired.length > input.maxLength) return fail("VALUE_INVALID", "库存超出 Temu 输入范围。");
      if (input.value === desired) continue;
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, desired);
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      if (input.isConnected && onPage() && onlyStock(dialog)) input.dispatchEvent(new Event("change", { bubbles: true }));
      input.blur();
    }
    const confirm = await waitFor(() => {
      const finalTargets = targets();
      if (!finalTargets) return null;
      const valid = requested.every(request => {
        const input = finalTargets.get(request.key);
        return numeric(input.value) && Number(input.value) === request.value && input.validity?.valid !== false &&
          input.getAttribute("aria-invalid") !== "true";
      });
      return valid && action(dialog, "确认");
    });
    if (!confirm) return fail("SKU_QUANTITY_UNVERIFIED", "库存未能通过弹窗校验，或当前发货仓已变化。");
    sent = true;
    confirm.click();
    const verified = await waitFor(() => !modals().length && readback());
    if (verified) return { ...success("verified", verified.values), defaultedKeys: verified.defaultedKeys };
    // Some summary cells omit quantities. A dash is never evidence of zero;
    // re-open the confirmed warehouse grid once and read the actual inputs.
    const verificationDialog = await openStock();
    if (onlyStock(verificationDialog)) {
      const persisted = await waitFor(() => onlyStock(verificationDialog) && activeStock() === verificationDialog &&
        storedValues(modalTargets(verificationDialog, requested)), stockGridTimeout);
      if (await closeStock(verificationDialog) && persisted) return success("verified", persisted);
    }
    return fail("SKU_QUANTITY_UNVERIFIED", "库存确认后，未能从商品表格或发货仓核对全部 SKU 数量。");
  } finally {
    if (!sent && onPage() && onlyStock(dialog) && activeStock() === dialog) await closeStock(dialog);
  }
}
