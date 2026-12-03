// Executed in the checked seller page. This operation fills an enrollment form and
// can follow a verified non-final step, but contains no submission action.
export function operateTemuEnrollment({ expectedUrl, action = "inspect", expectedKey, items, explicitSuggestions, invitationName } = {}) {
  const error = (code, message) => ({ ok: false, code, error: message });
  if (location.href !== expectedUrl || location.origin !== "https://agentseller.temu.com" ||
      !/^\/activity\/marketing-activity(?:\/detail)?\/?$/u.test(location.pathname)) {
    return error("page-changed", "Temu 活动页面已变化。");
  }
  const compact = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  if (explicitSuggestions && action !== "inspect") return error("unsupported-action", "仅查看平台活动建议价。");
  const text = node => compact(node?.innerText ?? node?.textContent);
  const visible = node => {
    for (let current = node; current?.nodeType === 1; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (current.hidden || current.getAttribute("aria-hidden") === "true" || style.display === "none" ||
          style.visibility === "hidden" || style.visibility === "collapse") return false;
    }
    return Boolean(node?.isConnected);
  };
  const blocked = node => Boolean(node?.closest("fieldset[disabled],[disabled],[readonly],[aria-disabled='true'],[inert]")) ||
    /disabled/iu.test(String(node?.className || ""));
  const enabled = node => visible(node) && !blocked(node);
  if ([...document.querySelectorAll("input[type='password']")].some(visible)) {
    return error("login-required", "Temu 会话已失效，请登录后重新打开活动报名表。");
  }

  const priceHeader = /^(活动(?:申报)?价(?:格)?|Campaign (?:offer )?price)(?:\s|[:：]|[\(（]|$)/iu;
  const stockHeader = /^(活动库存|报名库存|Campaign (?:stock|inventory))(?:\s|[:：]|[\(（]|$)/iu;
  const priceSuggestionHeader = /^(建议申报(?:价|价格)|建议活动价|参考价|建议价)/u;
  const officialPriceHeader = /^(?:(?:平台)?(?:建议(?:活动|商品)?申报|(?:建议活动|活动建议))价(?:格)?|(?:Suggested|Recommended) (?:campaign|enrollment|declaration) price)(?:\s|[:：]|[（(]|$)/iu;
  const officialDiscountHeader = /^(?:(?:平台)?(?:建议(?:活动)?申报折扣|建议活动折扣|活动建议折扣)|(?:Suggested|Recommended) campaign discount)(?:\s|[:：]|[（(]|$)/iu;
  const officialDailyHeader = /^(?:日常申报(?:价|价格)|Daily (?:declaration|offer) price)(?:\s|[:：]|[（(]|$)/iu;
  const stockSuggestionHeader = /^(建议(?:活动)?库存|推荐库存|参考库存)/u;
  const enrollmentHeading = /^(选择活动商品|活动报名|报名活动|Select campaign products|Campaign enrollment)(?:\s|[:：]|$)/iu;
  const selectionHeading = /^(?:可报名商品|Eligible products)(?:\s|[:：]|[（(]|\d|$)/iu;
  const dialogSelectors = "dialog[open],[aria-modal='true'],[role='dialog']";
  const contexts = [...document.querySelectorAll(dialogSelectors)].filter(visible);
  const hasNoEligibleProducts = context =>
    /(?:没有|暂无|无)(?:符合条件的|可)报名商品|(?:共|有)\s*0\s*个商品可报名/u.test(text(context));
  const eligibleContext = context => [...context.querySelectorAll("[aria-selected=true],[data-state='active'],[aria-current=true],[class*='tabActive'],[class*='tab-active']")]
    .some(node => visible(node) && selectionHeading.test(text(node)) && text(node).length <= 35);
  function officialMoney(value, header) {
    const evidence = [...header, value].join(" ");
    if (!/(?:人民币|\bCNY\b|\bRMB\b)/iu.test(evidence) ||
        /(?:JPY|USD|EUR|GBP|AUD|CAD|THB|MXN|IDR|MYR|SGD|美元|日[元圆]|英镑|欧元|[$€£])/iu.test(evidence)) return undefined;
    const normalized = value.replace(/(?:[（(]\s*(?:人民币|CNY|RMB)\s*[）)]|人民币|\bCNY\b|\bRMB\b|[¥￥元])/giu, "").trim();
    if (!/^\d+(?:,\d{3})*(?:\.\d+)?$/u.test(normalized)) return undefined;
    const price = Number(normalized.replaceAll(",", ""));
    return Number.isFinite(price) && price > 0 ? price : undefined;
  }
  function officialDiscount(value) {
    const match = value.match(/^(\d+(?:\.\d+)?)\s*(%|折)$/u);
    if (!match) return undefined;
    const discount = Number(match[1]) * (match[2] === "折" ? 10 : 1);
    return discount > 0 && discount <= 100 ? discount : undefined;
  }
  if (!contexts.length) contexts.push(document.body);
  function rowCells(row) {
    return [...row.children].filter(cell => cell.matches("th,td,[role='gridcell'],[role='cell'],[role='columnheader']"));
  }
  function tableRows(table) {
    return [...table.querySelectorAll("tr,[role='row']")].filter(row =>
      visible(row) && row.closest("table,[role='grid'],[role='table']") === table);
  }
  const isHeader = row => rowCells(row).some(cell => cell.matches("th,[role='columnheader']"));
  const cellSpans = (row, span) => Math.max(1, Math.min(100, Number(row.getAttribute(span) || row.getAttribute("aria-" + span)) || 1));
  function tableBody(rows, table, following) {
    const body = rows.filter(row => !isHeader(row));
    if (!body.length && following && following.parentElement?.parentElement === table.parentElement?.parentElement) {
      const candidates = tableRows(following);
      if (!candidates.some(isHeader)) return candidates;
    }
    return body;
  }

  function expandedRows(rows) {
    const grid = [];
    for (const [rowIndex, row] of rows.entries()) {
      const current = grid[rowIndex] ||= [];
      let offset = 0;
      for (const cell of rowCells(row)) {
        while (current[offset]) offset++;
        const horizontal = cellSpans(cell, "colspan");
        const vertical = Math.min(rows.length - rowIndex, cellSpans(cell, "rowspan"));
        for (let height = 0; height < vertical; height++) {
          const target = grid[rowIndex + height] ||= [];
          for (let width = 0; width < horizontal; width++) target[offset + width] = cell;
        }
        offset += horizontal;
      }
    }
    return grid;
  }

  function invitePriceObservations() {
    if (!invitationName) return [];
    const drawers = contexts.filter(context => context !== document.body && text(context).includes(invitationName) &&
      [...context.querySelectorAll("button,[role='button']")].some(node => visible(node) && text(node) === "接受邀约"));
    const context = drawers.length === 1 ? drawers[0] : undefined;
    if (!context) return [];
    const caps = [...text(context).matchAll(/申报折扣\s*[:：]?\s*(?:≤|<=|不高于)\s*(\d+(?:\.\d+)?)\s*折/gu)];
    const maxRate = caps.length === 1 ? Number(caps[0][1]) : 0;
    if (maxRate <= 0 || maxRate > 10) return [];
    const tables = [...context.querySelectorAll("table,[role='grid'],[role='table']")].filter(visible);
    const labels = ["商品信息", "报名站点", "SKC信息", "SKU属性集", "活动申报价格"];
    const matched = tables.flatMap((table, idx) => {
      const rows = tableRows(table);
      const headers = expandedRows(rows.filter(isHeader));
      const columns = labels.map(label => headers.find(row => row.some(cell => text(cell) === label))
        ?.findIndex(cell => text(cell) === label) ?? -1);
      if (columns.includes(-1) || new Set(columns).size !== labels.length) return [];
      return [{ columns, body: tableBody(rows, table, tables[idx + 1]) }];
    });
    if (matched.length !== 1) return [];
    const [{ columns, body }] = matched;
    return expandedRows(body).slice(0, 200).flatMap(row => {
      const [info, country, skc, attributes, prices] = columns.map(column => text(row[column]));
      const productId = info.match(/(?:^|\s)SPU\s*ID\s*[:：]\s*([1-9]\d{0,23})\b/iu)?.[1];
      const skcId = skc.match(/(?:^|\s)SKC\s*ID\s*[:：]\s*([1-9]\d{0,23})\b/iu)?.[1];
      const sourceSku = attributes.match(/(?:^|\s)货号\s*[:：]\s*([\p{L}\p{N}._-]{1,64})(?=\s|$)/u)?.[1];
      const day = prices.match(/(?:^|\s)日常价\s*[:：]\s*[¥￥]\s*(\d+(?:\.\d{1,2})?)(?=\s|$)/u)?.[1];
      const reference = prices.match(/(?:^|\s)参考价\s*[:：]\s*[¥￥]\s*(\d+(?:\.\d{1,2})?)(?=\s|$)/u)?.[1];
      if (!productId || !skcId || !country || !sourceSku || !day || !reference ||
        /(?:JPY|USD|EUR|GBP|美元|日元|欧元|英镑|[$€£])/iu.test(prices)) return [];
      const dailyPrice = Number(day);
      const referencePrice = Number(reference);
      if (dailyPrice <= 0 || referencePrice <= 0) return [];
      return [{ productId, skcId, country, sourceSku, dailyPrice, referencePrice, maxRate,
        currency: /(?:CNY|RMB|人民币)/iu.test(prices) ? "CNY" : undefined }];
    });
  }

  const priceObservations = explicitSuggestions ? invitePriceObservations() : [];
  const matches = [];
  const activeEligible = new Set();
  for (const context of contexts) {
    const headings = [...context.querySelectorAll("h1,h2,h3,h4,[role='heading'],[class*='title' i],strong")]
      .filter(visible).map(text).filter(value => value.length <= 100);
    const active = explicitSuggestions && eligibleContext(context);
    if (active) activeEligible.add(context);
    const title = headings.find(value => enrollmentHeading.test(value)) ||
      [...context.querySelectorAll("span,div")].find(node => node.children.length === 0 && enrollmentHeading.test(text(node)) && visible(node))?.textContent?.trim() ||
      (active ? "可报名商品" : "");
    if (!title) continue;
    const tables = [...context.querySelectorAll("table,[role='grid'],[role='table']")].filter(visible);
    for (const [i, table] of tables.entries()) {
      const allRows = tableRows(table);
      const headers = expandedRows(allRows.filter(isHeader));
      const width = Math.max(0, ...headers.map(row => row.length));
      const columns = Array.from({ length: width }, (_, index) =>
        [...new Set(headers.map(row => text(row[index])).filter(Boolean))]);
      const price = columns.findIndex(column => column.some(label => priceHeader.test(label)));
      const inventory = columns.findIndex(column => column.some(label => stockHeader.test(label)));
      const columnFor = pattern => {
        const indices = columns.flatMap((column, index) => column.some(label => pattern.test(label)) ? [index] : []);
        return indices.length === 1 ? indices[0] : -1;
      };
      const selectedId = columnFor(/^(SKU ID|SKU编号)$/iu);
      const officialPrice = columnFor(officialPriceHeader);
      const officialDaily = columnFor(officialDailyHeader);
      const officialRate = columnFor(officialDiscountHeader);
      if (explicitSuggestions
        ? (!active && (price === -1 || inventory === -1 || price === inventory)) || selectedId === -1
        : price === -1 || inventory === -1 || price === inventory) continue;
      matches.push({
        context, title, bodyRows: tableBody(allRows, table, tables[i + 1]),
        price, inventory, selectedId, active, columns, officialPrice, officialDaily, officialRate,
        productId: columnFor(/^(?:商品ID|SPU ID|SPU编号|Product ID)$/iu),
        market: columnFor(/^(?:报名站点|站点|销售站点|Site|Market)$/iu),
        priceSuggestion: columns.findIndex(column => column.some(label => priceSuggestionHeader.test(label))),
        stockSuggestion: columns.findIndex(column => column.some(label => stockSuggestionHeader.test(label))),
      });
    }
  }

  if (matches.length !== 1) {
    if (action === "inspect" && matches.length === 0) {
      const noOffers = explicitSuggestions && !priceObservations.length && activeEligible.size === 1 &&
        [...activeEligible].some(hasNoEligibleProducts);
      return {
        ok: true, ready: false, items: [],
        ...(explicitSuggestions && { noOffers, suggestionCoverage: noOffers ? "complete" : "partial" }),
        ...(priceObservations.length && { priceObservations }),
        reason: hasNoEligibleProducts(contexts.at(-1)) ? "当前活动没有可报名商品。" : "请先打开明确显示活动申报价和活动库存的报名表。",
      };
    }
    if (priceObservations.length) return { ok: true, items: [], suggestionCoverage: "partial", priceObservations };
    return error("enrollment-form-changed", "无法确认唯一的活动报名表。");
  }

  const match = matches[0];
  if (explicitSuggestions) {
    const entries = expandedRows(match.bodyRows).flatMap((cells, index) => {
      const skuId = text(cells[match.selectedId]);
      if (!/^[1-9]\d{0,23}$/u.test(skuId)) return [];
      const row = match.bodyRows[index];
      const choices = [...row.querySelectorAll("input[type='checkbox'],[role='checkbox']")].filter(visible);
      const editable = cell => [...(cell?.querySelectorAll("input:not([type]),input[type='text'],input[type='number'],input[type='tel']") || [])].some(enabled);
      const selectable = choices.length <= 1 && (!choices.length || enabled(choices[0]));
      const eligible = selectable && (match.active || editable(cells[match.price]) && editable(cells[match.inventory]));
      const rawSuggestion = text(cells[match.officialPrice]);
      const explicit = officialMoney(rawSuggestion, match.columns[match.officialPrice] || []);
      const daily = officialMoney(text(cells[match.officialDaily]), match.columns[match.officialDaily] || []);
      const discount = officialDiscount(text(cells[match.officialRate]));
      const noDirectSuggestion = /^(?:[-—]+|)$/u.test(rawSuggestion);
      const suggestion = explicit ?? (noDirectSuggestion && daily && discount
        ? Math.floor(daily * discount + 1e-8) / 100 : undefined);
      const quantity = text(cells[match.stockSuggestion]).match(/^(\d[\d,]*)(?:\s*[件个])?$/u)?.[1];
      return [{ skuId, eligible, productId: text(cells[match.productId]), country: text(cells[match.market]),
        ...(suggestion && { suggestedPrice: suggestion, suggestedCurrency: "CNY" }),
        ...(suggestion && explicit === undefined && { suggestedPriceSource: "official-daily-discount" }),
        ...(quantity && { quantity: Number(quantity.replaceAll(",", "")) }),
      }];
    });
    const hasMore = [...match.context.querySelectorAll("button,[role='button'],[aria-label],[title]")]
      .some(node => enabled(node) && /^(?:下一页|Next page)$/iu.test(compact(node.getAttribute("aria-label") ||
        node.getAttribute("title") || text(node))));
    const noOffers = !entries.length && !priceObservations.length && match.active &&
      hasNoEligibleProducts(match.context) && !hasMore;
    const complete = !hasMore && (entries.length > 0 || noOffers);
    return { ok: true, ready: true, items: entries, noOffers, suggestionCoverage: complete ? "complete" : "partial",
      ...(priceObservations.length && { priceObservations }) };
  }
  const numericText = node => {
    const value = text(node);
    const parsed = value.match(/^[¥￥$]?\s*(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s*件)?$/u);
    return parsed ? parsed[1].replaceAll(",", "") : "";
  };
  const editable = cell => [...(cell?.querySelectorAll("input:not([type]),input[type='text'],input[type='number'],input[type='tel']") || [])]
    .filter(input => visible(input) && !input.readOnly);
  const seen = new Map();
  const rows = expandedRows(match.bodyRows.slice(0, 200)).flatMap((cells, i) => {
    const row = match.bodyRows[i];
    const price = editable(cells[match.price]);
    const inventory = editable(cells[match.inventory]);
    const checks = [...row.querySelectorAll("input[type='checkbox'],[role='checkbox']")].filter(visible);
    const ownInputs = price.concat(inventory).every(input => row.contains(input));
    if (price.length !== 1 || inventory.length !== 1 || price[0] === inventory[0] || !ownInputs || checks.length > 1) return [];
    const sources = [...new Set(cells.slice(0, Math.min(match.price, match.inventory)).map(text).filter(Boolean))];
    const label = sources.slice(0, 5).join(" · ").slice(0, 250);
    if (!label) return [];
    const sku = text(cells[match.selectedId]);
    const id = sku ? "sku:" + sku : "row:" + label;
    const count = (seen.get(id) || 0) + 1;
    seen.set(id, count);
    return [{
      id, label, check: checks[0], price: price[0], inventory: inventory[0],
      priceSuggestion: numericText(cells[match.priceSuggestion]),
      inventorySuggestion: numericText(cells[match.stockSuggestion]),
    }];
  });
  const uniqueRows = rows.filter(row => seen.get(row.id) === 1);
  const scope = match.context;
  const activity = [...scope.querySelectorAll("h1,h2,h3,[role='heading'],[class*='campaignTitle'],[class*='activityTitle']")]
    .filter(visible).map(text).filter(value => value && value.length <= 180).slice(0, 12);
  const key = JSON.stringify([match.title, activity, uniqueRows.map(row => row.id)]);
  const selected = node => node?.checked === true || node?.getAttribute("aria-checked") === "true";
  const possibleNext = [...scope.querySelectorAll("button[type='button']")]
    .filter(button => enabled(button) && /^(下一步|继续填写|Next step)$/iu.test(text(button)));
  const stepSelector = "li,[role='listitem'],[data-step],[class*='step-item']";
  const wizard = [...scope.querySelectorAll("[aria-current='step'],[class*='step-process'],[class*='step-active']")].some(active => {
    const step = active.closest(stepSelector) || active;
    const following = step.nextElementSibling;
    return visible(step) && following?.matches(stepSelector) && visible(following);
  });
  const canNext = wizard && possibleNext.length === 1;
  const readRow = row => ({
    id: row.id, label: row.label, selected: !row.check || selected(row.check),
    selectable: Boolean(row.check && enabled(row.check)),
    price: row.price.value, inventory: row.inventory.value,
    priceSuggestion: row.priceSuggestion, inventorySuggestion: row.inventorySuggestion,
    editable: enabled(row.price) && enabled(row.inventory),
  });
  const snapshot = () => ({
    ok: true, ready: true, title: match.title, key, canNext, items: uniqueRows.map(readRow),
    ...(uniqueRows.length ? {} : {
      reason: hasNoEligibleProducts(scope) ? "当前活动没有可报名商品。" : "这个报名表没有唯一且可填写的商品行。",
    }),
  });
  if (action === "inspect") return snapshot();
  if (key !== expectedKey) return error("enrollment-form-changed", "活动商品或步骤已更新，请先重新读取。");
  if (!["fill", "next"].includes(action)) return error("unsupported-action", "可填写报名表，或继续到下一步。");
  if (!Array.isArray(items) || !items.length || items.length > 200) return error("no-items", "请选择要填写报名信息的商品。");
  const verified = [];
  const failures = [];
  const write = (input, value) => {
    if (!enabled(input)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) return false;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return input.isConnected && Number(input.value) === Number(value) && input.value !== "" && input.validity.valid;
  };

  const inputIds = new Set(items.map(item => item?.id));
  if (inputIds.size !== items.length) return error("duplicate-items", "报名表数据包含重复的商品。");
  const inputs = [];
  for (const item of items) {
    const row = uniqueRows.find(candidate => candidate.id === item?.id);
    if (!row) return error("row-changed", "报名商品已变化，请重新读取。");
    const price = String(item.price ?? "");
    const inventory = String(item.inventory ?? "");
    if (!/^\d+(?:\.\d{1,4})?$/u.test(price) || Number(price) <= 0 ||
        !/^\d+$/u.test(inventory) || !Number.isSafeInteger(Number(inventory)) || Number(inventory) <= 0) {
      return error("invalid-values", "活动申报价必须大于 0，活动库存必须为正整数。");
    }
    inputs.push({ row, price, inventory });
  }
  for (const { row, price, inventory } of inputs) {
    const current = readRow(row);
    if (action === "next") {
      if (!current.selected || Number(current.price) !== Number(price) || Number(current.inventory) !== Number(inventory)) {
        return error("unverified-fields", "表单内容与填写记录不符，已停在当前步骤。");
      }
      continue;
    }
    if (!current.selected && current.selectable) row.check.click();
    const chosen = !row.check || selected(row.check);
    const ok = chosen && write(row.price, price) && write(row.inventory, inventory);
    (ok ? verified : failures).push({ id: row.id, label: row.label });
  }
  if (action === "next") {
    if (!canNext) return error("final-step", "这个页面没有可验证的下一步，已停在提交前。");
    possibleNext[0].click();
    return { ok: true, advanced: true };
  }
  return { ...snapshot(), verified, failures };
}
