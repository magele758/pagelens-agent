// Injected into the verified Temu seller tab. Only affects the Step 1 topic chooser.
export function operateTemuExcelTopics({ expectedUrl, expectedAccount, action, topics, activeOn } = {}) {
  const fail = reason => ({ ok: false, reason });
  const current = /^https:\/\/agentseller\.temu\.com\/activity\/marketing-activity\/?(?:\?[^#]*)?$/u;
  if (window.top !== window || location.href !== expectedUrl || !current.test(location.href))
    return fail("Temu 营销活动页面已变化。");
  const tidy = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const text = node => tidy(node?.innerText ?? node?.textContent);
  const rendered = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest("[hidden]") && getComputedStyle(node).visibility !== "hidden");
  const visible = node => rendered(node) && !node.closest('[aria-hidden="true"],[inert]');
  const all = (root, selector, see = visible) => [...root.querySelectorAll(selector)].filter(see);
  const minimal = nodes => nodes.filter(node => !nodes.some(other => node !== other && node.contains(other)));
  const unique = nodes => nodes.length === 1 ? nodes[0] : null;
  const labels = "label,span,div,p,h1,h2,h3,dt";
  const nativeButtons = 'button,[role="button"],a';
  const buttons = nativeButtons + ',span,div';
  const exact = (root, label, selector, see) => unique(minimal(all(root, selector, see).filter(node => text(node) === label &&
    (selector !== buttons || node.matches(nativeButtons) || !node.closest(nativeButtons) &&
      (getComputedStyle(node).cursor === "pointer" || /link|operation/iu.test(String(node.className)))))));
  const enabled = node => {
    const button = node?.closest("button,input,[role=button]");
    return visible(node) && !node.closest('[disabled],[aria-disabled="true"]') && !node.disabled &&
      !button?.matches('[type="submit"],[type="reset"]') && !(button?.form && button.tagName === "BUTTON" && button.type !== "button");
  };
  const click = node => {
    const href = node?.closest("a[href]")?.getAttribute("href");
    if (!enabled(node) || href && !/^(?:#|javascript:void\(0\);?)$/iu.test(href)) return false;
    node.click();
    return true;
  };
  const accounts = new Set(all(document, '[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .map(text).filter(Boolean));
  if (!expectedAccount || accounts.size !== 1 || !accounts.has(tidy(expectedAccount)))
    return fail("当前 Temu 店铺与专题活动任务不一致。");
  function timeRange(value) {
    const dates = [...tidy(value).matchAll(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/gu)];
    if (dates.length !== 2 || dates[0][1] > dates[1][1]) return null;
    return dates.map(match => match.slice(1));
  }
  if (action === "catalog") {
    const campaigns = all(document, "tr", rendered).flatMap(row => {
      const cells = [...row.children].filter(node => node.matches("td"));
      if (cells.length !== 6 || !exact(cells[5], "报名", nativeButtons, rendered)) return [];
      const [theme, dates, discount, stock, , operation] = cells.map(text);
      const period = timeRange(dates);
      const minimum = /^(?:≥|>=|不少于)\s*(\d+)\s*(?:个|件)?$/u.exec(stock);
      const name = theme.replace(/\s+NEW$/iu, "");
      if (!name || !period || !minimum || !/^\s*(?:≤|<=|不高于)\s*\d+(?:\.\d+)?\s*折\s*$/u.test(discount)) return [];
      return [{ name, dates: period.map(([date]) => date).join(" ～ "), action: "报名",
        ...(/(?:^|\D)[1-9]\d*\s*(?:天|小时|分钟)后截止/u.test(operation) && { registrationOpen: true }),
        rules: { minQuantity: Number(minimum[1]) } }];
    });
    return { ok: true, campaigns: campaigns.length <= 200 ? campaigns : [] };
  }
  const wanted = Array.isArray(topics) && topics.length > 0 && topics.length <= 200 && topics.map(topic => ({
    name: tidy(topic?.topicName), period: timeRange(topic?.dates), registrationOpen: topic?.registrationOpen === true,
  }));
  if (!wanted || wanted.some(topic => !topic.name || topic.name.length > 240 || !topic.period) ||
      new Set(wanted.map(topic => JSON.stringify(topic))).size !== wanted.length)
    return fail("未能核实专题活动名称和时间。");
  const scopeKey = JSON.stringify([location.href, tidy(expectedAccount), wanted]);
  const stateKey = Symbol.for("pagelens.temu.excelTopics.v1");
  const state = window[stateKey]?.scopeKey === scopeKey ? window[stateKey] : null;
  const title = "选择专题活动主题";
  const modalHeading = all(document, labels).filter(node => text(node) === title);
  const chooserTables = new Set();
  for (const heading of minimal(modalHeading)) {
    for (let node = heading.parentElement, level = 0; node && node !== document.body && level < 8;
      node = node.parentElement, level++) {
      if (text(node).includes("开始导入")) break;
      const headings = all(node, 'th,[role="columnheader"]').map(text);
      if (["专题活动类型", "活动主题", "活动时间"].every(label => headings.includes(label)) &&
          exact(node, "确认", buttons) && exact(node, "取消", buttons)) {
        chooserTables.add(node);
        break;
      }
    }
  }
  const chooser = unique(minimal([...chooserTables]));
  const seePanel = chooser ? rendered : visible;
  const panels = all(document, '[role="dialog"],[aria-modal="true"],[data-testid="beast-core-drawer"],[class*="DRW_content_"]', seePanel)
    .filter(node => text(node).includes("下载导入模板") && text(node).includes("导入报名文件") &&
      exact(node, "开始导入", buttons, seePanel));
  const panel = unique(minimal(panels));
  if (!panel) return fail("未找到已核实的 Temu 批量报名抽屉。");
  const fields = new Set();
  for (const label of minimal(all(panel, labels, seePanel).filter(node => /^\*?\s*选择专题活动主题$/u.test(text(node))))) {
    for (let field = label.parentElement, depth = 0; field && field !== panel && depth < 6;
      field = field.parentElement, depth++) {
      if (text(field).length > 200 || /生成模板|报名活动商品/u.test(text(field))) break;
      if (exact(field, "修改", buttons, seePanel)) { fields.add(field); break; }
    }
  }
  const field = unique([...fields]);
  if (!field) return fail("未能唯一核实专题活动主题字段。");
  const modify = exact(field, "修改", buttons, seePanel);
  const countText = /^(?:\*?\s*选择专题活动主题\s*)?(?:已选\s*[:：]?\s*)?(\d+)\s*修改$/u;
  const countValues = new Set(all(field, 'span,div,p,strong', seePanel).map(text)
    .flatMap(value => /^(?:已选\s*[:：]?\s*)?(\d+)$/u.exec(value)?.[1] ?? []).map(Number));
  for (let node = modify?.parentElement, depth = 0; node && field.contains(node) && depth < 4;
    node = node.parentElement, depth++) {
    // Temu renders the zero as a raw text node next to its icon and 修改 link.
    const value = countText.exec(text(node));
    if (value) { countValues.add(Number(value[1])); break; }
  }
  const outerCount = unique([...countValues]);
  if (action === "open") {
    if (chooser) return { ok: true };
    if (outerCount !== 0) return fail("专题活动字段已有选项，请核对已选范围。");
    return click(modify) ? { ok: true } : fail("未能打开专题活动选择器。");
  }
  if (action === "readback") {
    if (!chooser && state?.confirmed === true && outerCount === wanted.length)
      return { ok: true, selectedCount: outerCount };
    return fail("所选专题活动尚未回显到报名抽屉。");
  }
  if ((action !== "select" && action !== "available") || !chooser) return fail("专题活动列表尚未打开。");
  if (state?.confirmed) return { ok: true, confirmed: true, selectedCount: wanted.length };

  const today = activeOn || new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(today)) return fail("本轮活动时间无法核实。");
  const headers = all(chooser, 'th,[role="columnheader"]').map(text);
  const nameAt = headers.indexOf("活动主题");
  const timeAt = headers.indexOf("活动时间");
  const rows = all(chooser, 'tr,[role="row"]').flatMap(row => {
    const cells = all(row, 'td,[role="cell"],[role="gridcell"]');
    const nameCell = cells[nameAt];
    const period = timeRange(text(cells[timeAt]));
    const native = all(row, 'label[data-testid="beast-core-checkbox"]');
    const controls = native.length ? native : all(row, 'input[type="checkbox"],[role="checkbox"]');
    const checkbox = unique(minimal(controls));
    if (!nameCell || !period || !checkbox) return [];
    const nameOptions = new Set([text(nameCell), ...all(nameCell, 'span,div,a,[title]').flatMap(node =>
      [text(node), tidy(node.getAttribute("title"))])].filter(Boolean).flatMap(value => [value, value.replace(/\s+NEW$/iu, "")]));
    const checked = checkbox.checked === true || checkbox.getAttribute("aria-checked") === "true" ||
      checkbox.getAttribute("data-checked") === "true" || checkbox.querySelector('input[type="checkbox"]')?.checked === true;
    return [{ nameOptions, period, checkbox, checked }];
  });
  function matchingTopics(options) {
    const matches = wanted.map(topic => options.filter(row => row.nameOptions.has(topic.name) &&
      row.period.every(([day, time], i) => day === topic.period[i][0] && (!topic.period[i][1] || time === topic.period[i][1])) &&
      (row.period[0][0] <= today || topic.registrationOpen) && row.period[1][0] >= today));
    const topicCounts = new Map();
    for (const candidates of matches) for (const row of candidates)
      topicCounts.set(row, (topicCounts.get(row) ?? 0) + 1);
    return matches.map(candidates => {
      const row = unique(candidates);
      return row && topicCounts.get(row) === 1 ? row : null;
    });
  }
  function topicAvailability(options, total, selectable, verifiedScrollTable = false) {
    const matched = matchingTopics(options);
    const complete = verifiedScrollTable || total !== null && total === options.length;
    const availableIndices = [], unavailable = [];
    matched.forEach((row, index) => {
      if (row) {
        if (selectable(row)) availableIndices.push(index);
        else unavailable.push({ index, reason: "disabled" });
        return;
      }
      // A different date or an absent name is conclusive only after every
      // row in the native picker has been accounted for. Ambiguity remains open.
      if (!complete) return;
      const sameName = options.filter(option => option.nameOptions.has(wanted[index].name));
      if (!sameName.length) unavailable.push({ index, reason: "not-in-picker" });
      else if (!sameName.some(option => option.period.every(([day, time], i) =>
        day === wanted[index].period[i][0] && (!wanted[index].period[i][1] || time === wanted[index].period[i][1]))))
        unavailable.push({ index, reason: "different-period" });
    });
    const selectableCount = options.filter(row => selectable(row) && row.period[1][0] >= today).length;
    return { ok: true, rowCount: options.length, selectableCount, ...(total !== null && { nativeTotal: total }),
      coverage: complete ? "complete" : "visible-only", ...(complete && { coverageSource: verifiedScrollTable ? "static-table" : "native-total" }),
      availableIndices, unavailable };
  }
  const selected = matchingTopics(rows);
  const displayedCount = unique([...new Set(all(chooser, labels).map(text).flatMap(value =>
    /^已选\s*[:：]\s*(\d+)$/u.exec(value)?.[1] ?? []).map(Number))]);
  const checked = rows.filter(row => row.checked);
  const total = unique([...new Set(all(chooser, labels).map(text).flatMap(value =>
    /^(?:共|共有|共计)\s*([\d,]+)\s*(?:条|项|个(?:专题活动)?)$/u.exec(value)?.[1] ?? [])
    .map(value => Number(value.replaceAll(",", ""))).filter(value => Number.isSafeInteger(value) && value >= rows.length))]);
  const activePage = '[aria-current="page"],[class*="PGT_pagerItemActive_"]';
  const pager = unique(minimal(all(chooser, '[data-testid="beast-core-pagination"],[class*="PGT_outerWrapper_"],[aria-label*="分页"],[role="navigation"]')
    .filter(node => all(node, activePage).some(page => /^\d+$/u.test(text(page))))));
  const active = pager && unique(minimal(all(pager, activePage).filter(node => /^\d+$/u.test(text(node)))));
  const pageNumber = active ? Number(text(active)) : null;
  const turn = direction => pager && unique(minimal(all(pager, direction === 1
    ? '[data-testid="beast-core-pagination-next"],[aria-label="下一页"],[title="下一页"],[class*="PGT_pagerItemNext_"]'
    : '[data-testid="beast-core-pagination-prev"],[aria-label="上一页"],[title="上一页"],[class*="PGT_pagerItemPrev_"]')));
  const topicKey = topic => JSON.stringify(topic);
  const pagedKey = Symbol.for("pagelens.temu.excelTopics.paged.v1");
  const verifiedPager = total !== null && total > rows.length && pager && Number.isSafeInteger(pageNumber) && pageNumber > 0;
  const account = tidy(expectedAccount);
  let paged = window[pagedKey];
  if (paged?.chooser !== chooser || paged?.total !== total || paged?.today !== today || paged?.account !== account) paged = null;
  if (verifiedPager || paged) {
    if (!verifiedPager) return fail("专题活动分页范围已变化。");
    const signature = JSON.stringify(rows.map(row => [Array.from(row.nameOptions).sort(), row.period]));
    const pending = () => ({ ok: true, pending: true, nativeTotal: total, rowCount: paged?.options.length || rows.length });
    if (!paged) {
      if (action !== "available" || pageNumber !== 1 || displayedCount !== 0 || checked.length)
        return fail("未能从第 1 页核实专题活动选项。");
      paged = window[pagedKey] = { chooser, total, today, account, pages: new Map(), options: [], verifiedKeys: new Set() };
    }
    if (paged.flight) {
      if (pageNumber === paged.flight.from || !rows.length || signature === paged.flight.signature) return pending();
      if (pageNumber !== paged.flight.to) return fail("专题活动页码没有按预期变化。");
      paged.flight = null;
    }
    const move = direction => {
      if (!click(turn(direction))) return fail("未能核实专题活动相邻分页控件。");
      paged.flight = { from: pageNumber, to: pageNumber + direction, signature };
      return pending();
    };
    const remembered = paged.pages.get(pageNumber);
    if (remembered && remembered !== signature) return fail("专题活动列表已变化，请重新读取。");
    if (action === "available") {
      if (displayedCount !== 0 || checked.length || paged.selectionScope)
        return fail("专题活动范围或当前选择已变化。");
      if (!remembered) {
        paged.pages.set(pageNumber, signature);
        paged.options.push(...rows.map(({ nameOptions, period, checkbox }) =>
          ({ nameOptions, period, pageNumber, selectable: enabled(checkbox) })));
      }
      if (paged.options.length > total) return fail("专题活动逐页数量超出平台总数。");
      if (!paged.discovered && paged.options.length < total && enabled(turn(1))) return move(1);
      paged.discovered = true;
      return topicAvailability(paged.options, total, row => row.selectable);
    }
    const keys = wanted.map(topicKey);
    const locations = new Map(matchingTopics(paged.options).flatMap((row, index) =>
      row?.selectable ? [[keys[index], row.pageNumber]] : []));
    if (!paged.discovered || locations.size !== keys.length || paged.selectionScope && paged.selectionScope !== scopeKey)
      return fail("未能核实跨页专题活动选择范围。");
    paged.selectionScope = scopeKey;
    const onPage = keys.filter(key => locations.get(key) === pageNumber);
    if (onPage.some(key => !selected[keys.indexOf(key)])) return fail("专题活动本页选项已经变化。");
    if (!remembered || checked.some(row => !selected.includes(row)))
      return fail("专题活动已选了范围之外的项目。");
    if (paged.pendingKey) {
      const index = keys.indexOf(paged.pendingKey);
      if (!selected[index]?.checked || displayedCount !== paged.verifiedKeys.size + 1) return pending();
      paged.verifiedKeys.add(paged.pendingKey);
      paged.pendingKey = null;
    }
    const verifiedOnPage = onPage.filter(key => paged.verifiedKeys.has(key));
    if (displayedCount !== paged.verifiedKeys.size || checked.length !== verifiedOnPage.length ||
        verifiedOnPage.some(key => !selected[keys.indexOf(key)]?.checked))
      return fail("专题活动已选数量与逐页核对结果不一致。");
    const nextHere = onPage.find(key => !paged.verifiedKeys.has(key));
    if (nextHere) {
      if (!click(selected[keys.indexOf(nextHere)]?.checkbox)) return fail("未能核实下一项专题活动。");
      paged.pendingKey = nextHere;
      return pending();
    }
    const next = keys.find(key => !paged.verifiedKeys.has(key));
    if (next) return move(Math.sign(locations.get(next) - pageNumber));
    if (!click(exact(chooser, "确认", buttons))) return fail("未能确认已逐页核对的专题活动选项。");
    window[stateKey] = { scopeKey, confirmed: true };
    delete window[pagedKey];
    return { ok: true, confirmed: true, selectedCount: keys.length };
  }
  if (action === "available") {
    // The seller's unpaginated table has a separate header and an ordinary scrolling
    // tbody. Prove that every data row spans its full height before classifying absences.
    const table = rows[0]?.checkbox.closest("table");
    const scroller = table?.parentElement;
    const nativeRows = Array.from(table?.tBodies[0]?.rows || []);
    const unpaged = total === null && !pager && table?.matches('[class*="TB_tableWrapper_"]') &&
      scroller?.closest('[class*="TB_body_"]') && scroller.children.length === 1 && table.tBodies.length === 1 &&
      !all(chooser, '[data-testid*="pagination"],[aria-label*="分页"],[role="navigation"],[aria-busy="true"],[role="progressbar"],[data-testid*="loading"],[class*="virtual" i],[class*="infinite" i]').length &&
      nativeRows.length === rows.length && rows.every((row, i) => row.checkbox.closest("tr") === nativeRows[i]) &&
      scroller.clientHeight > 0 && /^(?:scroll|auto)$/u.test(getComputedStyle(scroller).overflowY);
    if (unpaged) {
      const first = nativeRows[0].getBoundingClientRect(), last = nativeRows.at(-1).getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      const coversData = Math.abs(first.top + scroller.scrollTop - viewport.top) <= 2 &&
        Math.abs(last.bottom - first.top - scroller.scrollHeight) <= 2;
      if (coversData) {
        const scrollKey = Symbol.for("pagelens.temu.excelTopics.scroll.v1");
        const signature = JSON.stringify(rows.map(row => [Array.from(row.nameOptions), row.period]));
        let saved = window[scrollKey];
        if (!saved || saved.chooser !== chooser || saved.signature !== signature || saved.height !== scroller.scrollHeight) {
          const original = saved?.chooser === chooser ? saved.original : scroller.scrollTop;
          saved = window[scrollKey] = { chooser, original, signature, height: scroller.scrollHeight, since: Date.now() };
          scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        }
        if (!saved.verified && Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 2) {
          if (Date.now() - saved.since < 1500) return { ok: true, pending: true, rowCount: rows.length };
          if (Math.abs(last.bottom - viewport.bottom) <= 2 || scroller.scrollHeight <= scroller.clientHeight) {
            saved.verified = true;
            scroller.scrollTop = saved.original;
          }
        }
        if (saved.verified) return topicAvailability(rows, null, row => enabled(row.checkbox), true);
      }
    }
    return topicAvailability(rows, total, row => enabled(row.checkbox));
  }
  if (selected.some(row => !row) || new Set(selected).size !== wanted.length)
    return fail("未能唯一核实当前进行中的专题活动名称和时间。");
  if (checked.some(row => !selected.includes(row)) || displayedCount > selected.length)
    return fail("专题活动已经选中其他项目，未改变当前选择。");
  if (displayedCount !== checked.length) return { ok: true, pending: true, selectedCount: checked.length };
  if (checked.length === selected.length) {
    if (!click(exact(chooser, "确认", buttons))) return fail("未能确认已核对的专题活动选项。");
    window[stateKey] = { scopeKey, confirmed: true };
    return { ok: true, confirmed: true, selectedCount: checked.length };
  }
  if (state?.attemptedCount === checked.length) return { ok: true, pending: true, selectedCount: checked.length };
  const next = selected.find(row => !row.checked);
  if (!click(next.checkbox)) return fail("专题活动选择控件不可用。");
  window[stateKey] = { scopeKey, attemptedCount: checked.length };
  return { ok: true, pending: true, selectedCount: checked.length };
}
