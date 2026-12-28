// Only the official analytics page and its read-only filter are accepted here.
export function readTemuTrafficPage({ url, account, action }) {
  const review = reason => ({ ok: false, reason });
  if (window.top !== window || location.href !== url ||
      !/^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(location.origin) ||
      !/^\/main\/flux-analysis\/?$/u.test(location.pathname)) return review('Temu 商品流量页面已变化。');
  const label = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const visible = node => node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden=true]') && getComputedStyle(node).visibility !== 'hidden';
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const matches = (text, root = document) => all('button,a,[role=button],[role=tab],span,div,li', root)
    .filter(node => label(node) === text && ![...node.children].some(child => label(child) === text));
  const unique = values => values.length === 1 ? values[0] : null;
  const owners = new Set(all('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .map(label).filter(Boolean));
  if (!account || owners.size !== 1 || !owners.has(account.normalize('NFKC').trim()))
    return review('当前流量页未核实预期的 Temu 店铺。');
  const exactHeader = (table, expected) => [...table.querySelectorAll('thead th,[role=columnheader]')]
    .some(node => label(node) === expected);
  const table = unique(all('table').filter(node => ['商品信息', '商品优化方式', '操作'].every(title => exactHeader(node, title))));
  if (!table || matches('批量开启流量加速器').length !== 1)
    return review('尚未找到 Temu 商品流量的原生商品明细表。');

  const filterName = '流量加速器待开启';
  const labels = matches(filterName);
  let filter;
  let group;
  for (const item of labels) {
    for (let ancestor = item.parentElement, depth = 0; ancestor && depth < 6; ancestor = ancestor.parentElement, depth++) {
      const scope = label(ancestor);
      if (scope.length > 170 || ancestor.contains(table)) break;
      if (!scope.includes('快速筛选')) continue;
      if (filter && filter !== item) return review('未能唯一核实流量加速筛选。');
      filter = item;
      group = ancestor;
      break;
    }
  }
  if (!filter) return review('尚未找到「流量加速器待开启」筛选。');
  const otherFilters = ['流量加速中', 'Max模式待开启', '商品流量待优化'];
  // Beast may mark the individual chip, its label, or a nested native checkbox.
  // Never inherit the state of the entire filter group or a neighbouring chip.
  const selectedMark = '[aria-pressed=true],[aria-selected=true],[aria-checked=true],[data-state=active],[data-state=checked],[data-checked=true],input:checked';
  let marked = false;
  for (let node = filter; node && node !== group; node = node.parentElement) {
    if (otherFilters.some(text => label(node).includes(text)) || label(node).includes('快速筛选')) break;
    if (node.matches(selectedMark) || node.querySelector(selectedMark) ||
        [...node.classList].some(name => /(?:^|[-_])(?:active|selected|checked)(?:[-_]|$)/i.test(name))) {
      marked = true;
      break;
    }
  }
  // Some builds expose no selected attribute, only a colored border and a corner tick.
  // Require both on the named chip and never trust hover color alone.
  if (!marked) {
    for (let node = filter; node && node !== group && label(node) === filterName; node = node.parentElement) {
      const style = getComputedStyle(node);
      const rgb = style.borderTopColor?.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
      if (!rgb || !parseFloat(style.borderTopWidth) || +rgb[1] < 200 || +rgb[1] - +rgb[2] < 60 || +rgb[3] > 100) continue;
      const rect = node.getBoundingClientRect();
      marked = all('svg,i,img,span,div', node).some(child => {
        const tick = child.getBoundingClientRect();
        return !label(child) && tick.width > 0 && tick.width <= 28 && tick.height > 0 && tick.height <= 28 &&
          Math.abs(rect.right - tick.right) < 12 && Math.abs(rect.top - tick.top) < 12;
      });
      if (marked) break;
    }
  }
  const pending = marked || !otherFilters.some(text => label(group).includes(text));
  if (action === 'select-pending') {
    if (pending) return { ok: true };
    const control = filter.closest('button,[role=button],label,[role=checkbox],[role=radio]') || filter;
    if (!group.contains(control) || control.closest('a[href],[disabled],[aria-disabled=true],form') ||
        control.matches('[type=submit],[type=reset]')) return review('流量加速筛选控件已变化。');
    control.click();
    return { ok: true };
  }
  if (action !== 'read') return review('只能读取当前 Temu 商品流量。');
  if (!pending) return review('等待 Temu 应用待开启筛选。');

  let detail;
  let footer;
  for (let node = table.parentElement, depth = 0; node && depth < 7; node = node.parentElement, depth++) {
    const pagination = all('[data-testid=beast-core-pagination],[class*="PGT_outerWrapper_"],nav', node)
      .filter(candidate => label(candidate).includes('每页'));
    footer = unique(pagination.filter(candidate => !pagination.some(inner => inner !== candidate && candidate.contains(inner))));
    if (footer) { detail = node; break; }
  }
  if (!footer) {
    // The native zero-result layout removes pagination altogether. A verified filter,
    // an idle, empty product table and a disabled start button are all required.
    const widget = table.closest('[data-testid=beast-core-table]') || table.closest('[class*="TB_innerMiddle_"]') || table;
    const start = matches('批量开启流量加速器')[0]?.closest('button,[role=button]');
    const busy = '[aria-busy=true],[role=progressbar],[class*="SPN_spinning_"]';
    if (marked && start?.matches('[disabled],[aria-disabled=true]') && !widget.closest(busy) && !all(busy, widget).length &&
        all('td,span,div,p', widget).some(node => label(node) === '暂无数据') &&
        !all('tbody tr', widget).some(row => row.cells.length > 1 || (label(row) && label(row) !== '暂无数据')))
      return { ok:true, total:0, empty:true, variants:[], offers:[] };
    return review('等待商品流量分页加载。');
  }
  const totalLabel = /^(?:共有?|合计)\s*([\d,]+)\s*条$/u;
  const totals = new Set(all('li,span,div,p', footer).map(node => totalLabel.exec(label(node))?.[1]).filter(Boolean)
    .map(value => Number(value.replaceAll(',', ''))));
  if (totals.size !== 1) return review('尚未核实待开启流量加速商品总数。');
  const total = [...totals][0];
  const busy = all('[aria-busy=true],[role=progressbar],[class*="SPN_spinning_"]', detail).length > 0;
  const empty = total === 0 && !busy && all('td,span,div,p', detail).some(node => /^暂无数据$/u.test(label(node)));
  if (!total && !empty) return review('等待 Temu 返回待开启流量加速商品。');
  const variants = [];
  for (const row of all('tbody tr', table)) {
    const value = label(row);
    const id = value.match(/\bSPU\s*ID\s*[:：]?\s*([1-9]\d{0,23})(?!\d)/iu)?.[1];
    const site = value.match(/(?:经营站点|销售站点|站点)\s*[:：]\s*([\p{Script=Han}]{2,20}站)(?=\s|$)/u)?.[1];
    if (id && site) variants.push({ id, site });
  }
  // Require explicit per-SKU price bounds and eligibility when the table supplies them.
  const offers = [];
  const positive = value => /^(?:¥\s*)?\d+(?:\.\d{1,2})?$/u.test(value) ? Number(value.replace(/^¥\s*/u, '')) : null;
  const headerFor = (cells, titles) => cells.findIndex(cell => titles.includes(cell));
  for (const head of all('thead tr', table)) {
    const headers = [...head.cells].map(label);
    const columns = {
      skuId: headerFor(headers, ['SKU ID']),
      market: headerFor(headers, ['经营站点', '站点']),
      spu: headerFor(headers, ['SPU ID', '商品信息']),
      minimum: headerFor(headers, ['最低申报价(CNY)', '最低流量加速价(CNY)']),
      maximum: headerFor(headers, ['最高申报价(CNY)', '最高流量加速价(CNY)']),
      type: headerFor(headers, ['加速类型']),
      status: headerFor(headers, ['加速状态', '流量加速状态']),
    };
    if (Object.values(columns).some(index => index < 0)) continue;
    for (const row of all('tbody tr', table).filter(node => node.cells.length === headers.length)) {
      const values = Object.fromEntries(Object.entries(columns).map(([key, index]) => [key, label(row.cells[index])]));
      const productId = values.spu.match(/(?:^|SPU\s*ID\s*[:：]?\s*)([1-9]\d{0,23})(?!\d)/iu)?.[1];
      const minPrice = positive(values.minimum);
      const maxPrice = positive(values.maximum);
      const quoteType = { '流量加速': 'traffic', '起量流量加速': 'startupTraffic' }[values.type];
      if (productId && /^(?:[1-9]\d{0,23})$/u.test(values.skuId) && quoteType && minPrice && maxPrice &&
          /^(?:待加速|待开启|可加速)$/u.test(values.status))
        offers.push({ productId, skuId: values.skuId, eligible: true, site: values.market, currency: 'CNY', quoteType, minPrice, maxPrice });
    }
  }
  return { ok: true, total, empty, variants, offers };
}
