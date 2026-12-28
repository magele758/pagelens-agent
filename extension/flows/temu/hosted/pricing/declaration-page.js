// Chrome serializes this function. All selectors below are scoped to the seller lifecycle page.
export async function declarationPage(command) {
  const fail = reason => ({ ok: false, reason, ...(command.kind === 'submit' && { preflight: true }) });
  if (location.origin !== 'https://agentseller.temu.com' || location.pathname !== '/newon/product-select') return fail('核价页已切换');
  const text = n => (n?.innerText ?? n?.textContent ?? '').trim();
  const norm = s => s.replace(/\s+/g, '');
  const direct = n => [...n.childNodes].filter(c => c.nodeType === 3).map(c => c.textContent.trim()).join('');
  const visible = n => n.getClientRects().length && !n.closest('[inert],[hidden],[aria-hidden="true"]') && getComputedStyle(n).visibility !== 'hidden';
  const nodes = (root, selector) => [...(root?.querySelectorAll(selector) || [])].filter(visible);
  const only = xs => xs.length === 1 ? xs[0] : null;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const poll = async (get, timeout = 3500) => {
    const end = Date.now() + timeout;
    do { const found = get(); if (found) return found; await wait(110); } while (Date.now() < end);
    return null;
  };
  const normalizedShop = value => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const scope = command.productScope;
  if (scope !== undefined && (!command.expectedShop || typeof scope?.site !== 'string' || !scope.site.trim() ||
      !Array.isArray(scope.productIds) || !scope.productIds.length || scope.productIds.length > 50 ||
      new Set(scope.productIds).size !== scope.productIds.length || !scope.productIds.every(id => typeof id === 'string' && /^[1-9]\d{0,23}$/u.test(id)) ||
      ['submit', 'abandon'].includes(command.kind))) return fail('本批核价仅允许核对指定商品和站点');
  // The seller switcher renders another copy of the header for each available shop.
  // A modal can make the verified header inert without removing it from the layout.
  const identityError = () => {
    if (!command.expectedShop) return '';
    if (command.expectedMallId) {
      const ids = new Set(document.cookie.split(';').flatMap(part => {
        const match = /^mallid=(.*)$/u.exec(part.trim());
        if (!match) return [];
        try { return [decodeURIComponent(match[1]).trim()]; } catch { return ['invalid']; }
      }));
      if (!ids.size) return '未读到核价页店铺编号，请在同一浏览器窗口登录目标店铺后重试';
      if (ids.size !== 1 || !ids.has(command.expectedMallId)) return '核价页店铺编号与本次任务不一致，请切回目标店铺后重试';
    }
    const primary = '[class*="account-info_mallInfo__"]';
    const candidates = [...document.querySelectorAll(primary + ',._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')]
      .filter(n => !n.closest('[class*="account-info_accountUserInfo__"],table,[role="listbox"],[data-testid="beast-core-drawer"]'))
      .filter(n => visible(n) || (command.expectedMallId && n.matches(primary) && n.getClientRects().length &&
        !n.closest('[hidden]') && getComputedStyle(n).visibility !== 'hidden' && nodes(document, '[data-testid="beast-core-drawer"]').length));
    const header = candidates.filter(n => n.matches(primary));
    const names = new Set((header.length ? header : candidates).map(n => normalizedShop(text(n))).filter(Boolean));
    if (!names.size) return '未读到核价页当前店铺名称，请等待页面加载完毕后重试';
    if (names.size !== 1) return '核价页显示多个店铺，请收起店铺切换列表后重试';
    return names.has(normalizedShop(command.expectedShop)) ? '' : '核价页店名与本次任务不一致，请切回目标店铺后重试';
  };
  const sameShop = () => !identityError();
  if (command.kind === 'open') await poll(sameShop, 12000);
  const mismatch = identityError();
  if (mismatch) return fail(mismatch);
  const drawers = () => nodes(document, '[data-testid="beast-core-drawer"]');
  const drawer = () => only(drawers().filter(n => text(n.querySelector('[data-testid="bgb-pc-show-drawer-title"]')).includes('批量查看并确认申报价格')));
  const tab = (shape) => only(nodes(document, '[data-testid="beast-core-tab-itemLabel"]').filter(n =>
    n.className.includes('TAB_' + shape + 'Label_') && [...n.children].some(child => direct(child) === '价格申报中')));
  const active = n => !!n && /(?:^|\s)TAB_active_/.test(n.className);
  const filterNames = ['待卖家确认', '价格申报中', '已生效', '已作废'];
  const box = name => only(nodes(document, 'label[data-testid="beast-core-checkbox"]').filter(n => text(n) === name && !n.closest('table')));
  const filterReady = () => active(tab('line')) && active(tab('card')) && filterNames.every(s => box(s)?.getAttribute('data-checked') === String(s === '待卖家确认'));
  if (command.kind === 'context') return { ok: true, drawer: Boolean(drawer()) && filterReady() };
  const tableFor = (scope, label) => {
    const header = only(nodes(scope, 'table').filter(t => t.tHead && [...t.tHead.rows].some(r => [...r.cells].some(c => norm(text(c)).includes(label)))));
    if (!header) return null;
    // Beast renders sticky headers and body as two sibling tables in the same scroll panel.
    const root = header.closest('[class*="TB_innerMiddle_"]') || header;
    const widget = header.closest('[data-testid="beast-core-table"]') || root;
    const body = header.tBodies?.length ? header : only(nodes(root, 'table').filter(t => t.tBodies.length));
    return {root, widget, tHead:header.tHead, tBodies:body?.tBodies || []};
  };
  const priceTable = () => drawer() && tableFor(drawer(), '原申报价格');
  const mainTable = () => tableFor(document, '重要事项待办');
  const money = node => {
    const match = /^[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*(?:元)?$/.exec(text(node));
    return match ? Number(match[1]) : null;
  };
  const siteKey = site => norm(site.normalize('NFKC')).replace(/站点?$/u, '');
  const pendingPriceKey = (skcId, site) => JSON.stringify([skcId, siteKey(site)]);
  const priceStatus = '[class*="site-supplier-price_status__"]';
  function sourcePrices(table) {
    const skuKeys = new Map();
    const source = new Map();
    const heads = [...table.tHead.rows[0].cells].map(cell => norm(text(cell)));
    const columns = ['商品信息', 'SKC属性', 'SKU属性集'].map(label => heads.indexOf(label));
    if (columns.some(index => index < 0)) return null;
    for (const line of expand(table)) {
      const [product, skc, sku] = columns.map(index => text(line[index]));
      const productId = product.match(/SPU[：:]\s*(\d+)/u)?.[1];
      const skcId = skc.match(/^(\d+)/u)?.[1];
      const skuId = sku.match(/^(\d+)/u)?.[1];
      if (!productId || !skcId || !skuId) continue;
      const key = `${skuId}_${productId}`;
      const prior = skuKeys.get(key);
      if (prior && prior !== skcId) return null;
      skuKeys.set(key, skcId);
      const refs = source.get(skcId) || { productId, skuIds: [], skuCodes: [] };
      if (refs.productId !== productId) return null;
      if (!refs.skuIds.includes(skuId)) refs.skuIds.push(skuId);
      const code = sku.match(/货号[：:]\s*([^\n]+)/u)?.[1]?.trim();
      if (code && code !== '-' && !refs.skuCodes.includes(code)) refs.skuCodes.push(code);
      source.set(skcId, refs);
    }
    const bySite = new Map();
    for (const panel of nodes(table.root, '[class*="site-supplier-price_container__"]')) {
      const skcId = skuKeys.get(panel.getAttribute('data-limit-list-exposure-key'));
      const heading = only(nodes(panel, '[class*="site-supplier-price_priceTitle__"]'));
      if (!skcId || !/^申报价格[（(]CNY[）)]$/iu.test(norm(text(heading)))) return null;
      for (const site of nodes(panel, '[class*="site-supplier-price_site__"]')) {
        const siblings = [...site.parentElement.children].filter(visible);
        const status = text(only(siblings.filter(node => node.matches(priceStatus))));
        const price = money(only(siblings.filter(node => node.matches('[class*="site-supplier-price_price__"]'))));
        const country = text(site);
        if (!country || !filterNames.includes(status) || !(price > 0)) return null;
        const key = pendingPriceKey(skcId, country);
        const values = bySite.get(key) || [];
        values.push({ skcId, price, status });
        bySite.set(key, values);
      }
    }
    const pending = new Map();
    const verified = new Set();
    for (const [key, outcomes] of bySite) {
      const [{ skcId, price }] = outcomes;
      if (outcomes.every(row => row.status === '待卖家确认' && row.price === price)) {
        pending.set(key, price);
        verified.add(skcId);
      }
    }
    const complete = skuKeys.size > 0 && [...skuKeys.values()].every(skcId => verified.has(skcId));
    return { pending, complete, source };
  }
  const checked = node => node.getAttribute('data-checked') === 'true';
  const checkboxesForProducts = (table, evidence) => {
    const checkbox = 'label[data-testid="beast-core-checkbox"]';
    const headings = [...table.tHead.rows[0].cells].map(cell => norm(text(cell)));
    const productColumn = headings.indexOf('商品信息');
    const controls = new Map();
    for (const line of expand(table)) {
      const productId = text(line[productColumn]).match(/SPU[：:]\s*(\d+)/u)?.[1];
      const control = only(nodes(line[0], checkbox));
      if (!productId || !control || !['true', 'false'].includes(control.getAttribute('data-checked')) ||
          controls.has(control) && controls.get(control) !== productId) return null;
      controls.set(control, productId);
    }
    if (!controls.size || nodes(table.root, 'tbody ' + checkbox).some(control => !controls.has(control))) return null;
    const pending = new Set([...evidence.source].filter(([skcId]) => evidence.pending.has(pendingPriceKey(skcId, scope.site)))
      .map(([, row]) => row.productId));
    return { controls, wanted: new Set([...controls].filter(([, id]) => pending.has(id) && scope.productIds.includes(id)).map(([control]) => control)) };
  };
  const opened = () => ({ ok: true, drawer: !!drawer() });
  if (command.kind === 'open') {
    if (drawer()) return !scope && filterReady() ? opened() : fail('已打开抽屉的筛选状态无法核实');
    if (drawers().length) return fail('请核对已打开的其他抽屉');
    const dialog = nodes(document, '[role="dialog"],[data-testid="beast-core-modal-container"]').at(-1);
    if (dialog) {
      const close = only(nodes(dialog, '[aria-label="关闭"],[data-testid="beast-core-icon-close"]').filter(n => !n.closest('button[type="submit"]')));
      if (!close) return fail('请关闭遮挡核价页的弹窗');
      close.click();
      if (!await poll(() => !visible(dialog))) return fail('弹窗遮挡核价页');
    }
    for (const shape of ['line', 'card']) {
      const el = await poll(() => tab(shape), 8000);
      if (!el) return fail('未找到价格申报中标签');
      if (!active(el)) el.click();
      if (!await poll(() => active(tab(shape)))) return fail('未切换到价格申报中');
    }
    for (const name of filterNames) {
      const want = String(name === '待卖家确认');
      const n = await poll(() => box(name)); if (!n) return fail('未找到状态筛选项：' + name);
      if (n.getAttribute('data-checked') !== want) {
        n.click();
        if (!await poll(() => box(name)?.getAttribute('data-checked') === want)) return fail('未选中预期筛选项：' + name);
      }
    }
    if (!filterReady()) return fail('请核对待卖家确认筛选');
    // Wait for a completed table with exclusively pending statuses; the original rows may linger during filtering.
    const emptyText = /^(?:暂无数据|暂无记录|暂无商品|暂无符合条件的商品|没有符合条件的商品|No data|No results)[。.!！]?$/iu;
    const loading = '[aria-busy="true"],[role="progressbar"],[data-testid="beast-core-loading"]';
    let emptySince;
    const ready = await poll(() => {
      const t = mainTable();
      if (!t || !sameShop() || !filterReady() || t.widget.matches(loading) || nodes(t.widget, loading).length) {
        emptySince = undefined;
        return null;
      }
      const evidence = sourcePrices(t);
      if (evidence?.complete) return { t, evidence };
      const businessRows = nodes(t.widget, 'tbody tr').some(row => row.cells.length > 1 && !!text(row));
      const emptyMessage = nodes(t.widget, 'div,span,td').some(node => emptyText.test(text(node)));
      if (!businessRows && emptyMessage) {
        emptySince ??= Date.now();
        if (Date.now() - emptySince >= 350) return { empty: true };
      } else emptySince = undefined;
      return null;
    }, 10500);
    if (ready?.empty) return { ok: true, empty: true };
    if (!ready) return fail('未核对到只含待卖家确认的商品表');
    let selectionReady;
    let productIds;
    if (scope) {
      const target = checkboxesForProducts(ready.t, ready.evidence);
      if (!target || [...target.controls.keys()].some(checked)) return fail('无法核对本批开始前的商品选择');
      if (!target.wanted.size) return { ok: true, empty: true };
      for (const control of target.wanted) {
        if (!sameShop() || !control.isConnected || control.closest('[disabled],[aria-disabled="true"]'))
          return fail('本批商品选择控件已变化');
        control.click();
        if (!await poll(() => control.isConnected && checked(control))) return fail('未核实本批商品已选中');
      }
      selectionReady = () => sameShop() && filterReady() && [...target.controls]
        .every(([control]) => control.isConnected && checked(control) === target.wanted.has(control));
      productIds = [...new Set([...target.wanted].map(control => target.controls.get(control)))];
    } else {
      const selectAll = only(nodes(ready.t.tHead, 'label[data-testid="beast-core-checkbox"]'));
      if (!selectAll) return fail('未找到商品列表全选框');
      if (!checked(selectAll)) selectAll.click();
      selectionReady = () => checked(selectAll);
    }
    const batch = await poll(() => only(nodes(document, 'button').filter(b => text(b) === '批量管理申报价' && !b.disabled)));
    if (!batch || !selectionReady()) return fail('未核实当前页的商品选择');
    batch.click();
    batch.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const entry = await poll(() => only(nodes(document, 'li,span,a,div').filter(n =>
      !n.closest('table,button') && direct(n) === '查看并确认申报价格' && !n.closest('[aria-disabled="true"],[data-disabled="true"]'))));
    if (!entry || scope && !selectionReady()) return fail('未找到与商品范围匹配的批量查看并确认申报价格菜单');
    entry.click();
    return await poll(drawer, 6000) ? { ...opened(), ...(scope && { productIds }) } : fail('批量核价抽屉未打开');
  }
  if (!drawer() || !filterReady()) return fail('抽屉或状态筛选已发生变化');
  const table = await poll(() => {
    const current = priceTable();
    return current && Array.from(current.tBodies).some(body => /SKC\s*(?:ID\s*)?[：:]\s*\d+/i.test(text(body))) && current;
  }, 5000) || priceTable();
  if (!table) return fail('未读到核价抽屉表格');
  const headers = [...table.tHead.rows[0].cells].map(c => norm(text(c)));
  const col = key => headers.findIndex(h => h.startsWith(key));
  const ix = { skc: col('SKC信息'), sku: col('SKU属性集'), country: col('站点'), previous: col('原申报价格'), action: col('操作'), next: col('新申报价格') };
  if (Object.values(ix).some(v => v < 0)) return fail('价格表的列发生变化');
  const cny = index => /[（(]CNY[）)]/i.test(headers[index]);
  const adjustedColumn = col('调整后申报价格') >= 0 ? col('调整后申报价格') : col('调整后价格方案');
  if (!cny(ix.previous) || !cny(ix.next)) {
    if (command.kind !== 'read') return fail('币种未切换为人民币');
    const controls = nodes(drawer(),'[data-testid="beast-core-select-header"]').filter(n =>
      !n.closest('tbody') && /^(?:USD|EUR|GBP|美元|欧元|英镑)$/.test(n.querySelector('input')?.value || text(n)));
    if (controls.length !== 1) return fail('无法确认或切换报价币种为人民币');
    controls[0].click();
    const option = await poll(() => only(nodes(document,'[role="option"]').filter(n => /^(?:CNY|人民币|CNY[（(]人民币[）)]|人民币[（(]CNY[）)])$/i.test(norm(text(n))))));
    if (!option) return fail('币种列表未提供人民币');
    option.click();
    return { ok: true, retryCurrency: true };
  }
  // Rebuild the logical table so merged SKC/country/price cells stay associated with every SKU.
  function expand(t) {
    const out=[];
    for (const body of Array.from(t?.tBodies || [])) {
      const carry=[];
      for (const row of body.rows) {
        if (!visible(row)) continue;
        const logical = [];
        let i = 0;
        for (const cell of row.cells) {
          while (carry[i]?.left > 0) i++;
          for (let col = 0; col < (cell.colSpan || 1); col++) carry[i++] = { cell, left: cell.rowSpan || 1 };
        }
        carry.forEach((span, j) => {
          if (span.left > 0) { logical[j] = span.cell; span.left--; }
        });
        out.push(logical);
      }
    }
    return out;
  }
  const sourceTable = mainTable();
  const evidence = sourceTable && sourcePrices(sourceTable);
  if (!evidence?.complete) return fail('无法复核当前店铺待卖家确认的原报价');
  function mountedRows(current) {
    const groups = new Map();
    for (const line of expand(current)) {
      const cell = line[ix.skc], site = line[ix.country];if (!cell||!site) continue;
      const value = text(cell), marker = /SKC\s*(?:ID\s*)?[：:]\s*(\d+)/i.exec(value);
      const skcId = marker?.[1], name = value.slice(0, marker?.index).trim().split('\n')[0], country=text(site);
      if (!skcId||!name||!country) continue;
      const key = skcId+'|'+country;
      const first=groups.get(key);
      const previous = money(line[ix.previous]);
      const adjusted = cny(adjustedColumn) ? money(line[adjustedColumn]) : null;
      if (first) {
        if (first.cell !== cell || first.line[ix.action] !== line[ix.action] || first.line[ix.next] !== line[ix.next] ||
            first.data.previous !== previous) first.invalid = true;
        if (first.data.adjusted !== adjusted) first.data.adjusted = null;
        continue;
      }
      const refs=evidence.source.get(skcId);
      const code=value.match(/SKC货号[：:]\s*([^\n]+)/)?.[1]?.trim();
      const verifiedPrice = evidence.pending.get(pendingPriceKey(skcId, country));
      groups.set(key,{ cell, line, invalid:!refs || !line[ix.action] || !line[ix.next] || previous !== verifiedPrice, data:{key,skcId,productId:refs?.productId||'',skuIds:refs?.skuIds||[],skuCodes:refs?.skuCodes||[],skcCode:code&&code!=='-'?code:'',name,productName:name,country,currency:'CNY',previous,adjusted} });
    }
    return groups;
  }
  const expected = Number(headers[ix.skc].match(/[（(](\d+)[）)]/)?.[1]);
  if (!Number.isSafeInteger(expected) || expected < 1) return fail('核价抽屉缺少 SKC 总数');
  const operationNames = { adjust: '重新调整报价', abandon: '放弃调整报价' };
  const enabled = node => !node.matches(':disabled,[disabled],[aria-disabled="true"],[data-disabled="true"]');
  const matchesRow = (item, row) => item && !item.invalid && item.data.key === row?.key &&
    Object.keys(item.data).every(key => key === 'adjusted' || JSON.stringify(item.data[key]) === JSON.stringify(row[key]));
  const validAmount = (item, amount) => /^\d+(?:\.\d{1,2})?$/u.test(String(amount)) &&
    Number.isFinite(amount) && amount > 0 && amount < item.data.previous;
  const validFloor = floor => Number.isFinite(floor) && floor > 0 && /^\d+(?:\.\d{1,2})?$/u.test(String(floor));
  const validAbandon = (item, plan) => item.data.previous > 0 && validFloor(plan.floor) &&
    Number.isFinite(plan.proposed) && plan.proposed < plan.floor && plan.proposed < item.data.previous;
  const rowOperation = item => only(nodes(item.line[ix.action], '[data-testid="beast-core-select-header"]'));
  const selection = item => {
    const selector = rowOperation(item);
    return norm(selector?.querySelector('input')?.value || text(selector));
  };
  const editablePrice = item => only(nodes(item.line[ix.next], 'input').filter(node =>
    !node.closest('[data-testid="beast-core-select"]') && enabled(node) && !node.readOnly && node.type !== 'checkbox'));
  const rowCurrency = item => {
    const next = item.line[ix.next];
    const currency=nodes(next,'select,[data-testid="beast-core-select-header"]').map(n=>(n.value||n.querySelector('input')?.value||text(n)).trim()).filter(Boolean);
    if(currency.length) return currency.length===1 && /^(CNY|人民币|CNY[（(]人民币[）)]|人民币[（(]CNY[）)])$/i.test(norm(currency[0]));
    return !/[$€£]|USD|EUR|GBP|美元|欧元|英镑/i.test(text(next));
  };
  const decisionVerified = (item, operation, amount) => {
    if (!operationNames[operation] || selection(item) !== operationNames[operation]) return false;
    if (operation === 'abandon') return true;
    const input = editablePrice(item);
    return validAmount(item, amount) && rowCurrency(item) && input?.value.trim() && Number(input.value) === amount;
  };
  const sameDrawer = () => sameShop() && filterReady() && drawer() && table.tHead.isConnected;
  // The drawer virtualizes entire SKCs. Re-resolve the table on each stop and keep only
  // scalar evidence, never detached controls. Changing one row requires the original full read.
  const currentRows = () => {
    const current = priceTable();
    if (!sameDrawer() || current?.tHead !== table.tHead ||
        JSON.stringify([...current.tHead.rows[0].cells].map(c => norm(text(c)))) !== JSON.stringify(headers)) return null;
    return mountedRows(current);
  };
  let scroll;
  for (let n = table.tBodies[0]?.parentElement; n && drawer()?.contains(n); n = n.parentElement) {
    if (n.clientHeight && n.scrollHeight > n.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(n).overflowY)) {
      scroll = n;
      break;
    }
  }
  const seek = async top => {
    if (!scroll?.isConnected || !sameDrawer()) return null;
    scroll.scrollTop = top;
    await wait(180);
    return Math.abs(scroll.scrollTop - top) < 2 ? currentRows() : null;
  };
  const verify = command.kind === 'submit';
  const decisions = new Map();
  if (verify) {
    if (command.approvedSubmission !== true || !command.expectedShop || !Array.isArray(command.decisions) ||
        command.decisions.length !== expected) return fail('正式提交缺少本次操作确认或完整报价计划');
    for (const plan of command.decisions) decisions.set(plan?.row?.key, plan);
    if (decisions.size !== expected) return fail('正式提交缺少本次操作确认或完整报价计划');
  }
  let groups = mountedRows(table);
  const seen = new Map();
  const positions = {};
  const checks = new Set();
  if (command.kind === 'read' || verify) {
    const virtual = groups.size < expected && scroll;
    if (virtual) groups = await seek(0);
    for (let step = 0; groups && step < 90; step++) {
      for (const [key, item] of groups) {
        const old = seen.get(key);
        if (old && (old.invalid !== item.invalid || JSON.stringify(old.data) !== JSON.stringify(item.data)))
          return fail('滚动核对时发现同一 SKC 报价发生变化');
        seen.set(key, { invalid: item.invalid, data: item.data });
        if (virtual) positions[key] = scroll.scrollTop;
        if (!verify) continue;
        const plan = decisions.get(key);
        if (!matchesRow(item, plan?.row) || !decisionVerified(item, plan.operation, plan.amount) ||
            !(plan.operation === 'abandon' ? validAbandon(item, plan) : validFloor(plan.floor) && plan.amount >= plan.floor))
          return fail('报价明细与已核对计划不同，正式提交已停止');
        for (const label of nodes(item.line[0], 'label[data-testid="beast-core-checkbox"]'))
          checks.add(label.getAttribute('data-checked'));
      }
      if (!virtual || seen.size >= expected) break;
      const next = Math.min(scroll.scrollHeight - scroll.clientHeight, scroll.scrollTop + Math.floor(scroll.clientHeight * 0.75));
      if (next <= scroll.scrollTop) break;
      groups = await seek(next);
    }
    if (seen.size !== expected || !sameDrawer()) return fail('未读全核价抽屉，已核实 ' + seen.size + ' / ' + expected + ' 项，已停止');
    const available = [...seen.values()].filter(item => !item.invalid).map(item => item.data);
    if (scope && (available.length !== expected || available.some(row =>
      !scope.productIds.includes(row.productId) || siteKey(row.country) !== siteKey(scope.site))))
      return fail('核价抽屉含其他商品、站点或无法核对的报价');
    if (!verify) return { ok: true, rows: available, ambiguous: expected - available.length, ...(virtual && { positions }) };
  }
  if (verify) {
    // On the counted "submit all" variant, unchecked boxes apply to the separate bulk-edit bar.
    // Mixed selections or an uncounted submission with unchecked rows are never actionable.
    if (checks.size > 1 || [...checks].some(v => !['true', 'false'].includes(v)))
      return fail('核价抽屉勾选范围已变化');
    if (!sameDrawer() || nodes(document, '[role="dialog"],[aria-modal="true"]').some(node => !node.contains(drawer())))
      return fail('正式提交前核价抽屉已变化');
    const button = only(nodes(drawer(), 'button,[role="button"]').filter(node => {
      const label = norm(text(node));
      const count = /^全部提交[（(](\d+)项[）)]$/u.exec(label)?.[1];
      return enabled(node) && ((label === '全部提交' && !checks.has('false')) || Number(count) === expected);
    }));
    if (!button) return fail('未找到唯一且范围一致的全部提交按钮');
    const feedback = () => nodes(document, '[role="status"],[role="alert"],[class*="Toast_"],[class*="message_content"]');
    const old = new Map(feedback().map(node => [node, text(node)]));
    button.click();
    const acknowledgement = await poll(() => {
      if (!sameShop() || location.pathname !== '/newon/product-select') return null;
      for (const node of feedback()) {
        const label = text(node);
        if (old.get(node) === label) continue;
        if (/^(?:申报价格提交成功|报价提交成功|全部提交成功)[。！!]?$/u.test(label) ||
            !drawer() && /^提交成功[。！!]?$/u.test(label)) return label;
      }
      return null;
    }, 4500);
    return acknowledgement ? { ok: true, acknowledgement, drawerOpen: Boolean(drawer()) }
      : { ok: false, reason: '已触发全部提交，未取得可核对的成功回执', drawerOpen: Boolean(drawer()) };
  }
  if (!['fill', 'abandon'].includes(command.kind)) return fail('未知核价操作');
  if (command.expectedCount != null && command.expectedCount !== expected) return fail('核价抽屉范围已变动');
  if (groups.size !== expected) {
    if (command.expectedCount !== expected || !Number.isFinite(command.position) || command.position < 0)
      return fail('核价抽屉范围已变动');
    if (!groups.has(command.row?.key)) groups = await seek(command.position);
  }
  const item = groups?.get(command.row?.key);
  if (!matchesRow(item, command.row) || !sameDrawer()) return fail('核价行或申报价已变动');
  const operation = command.kind === 'fill' ? 'adjust' : 'abandon';
  const actionName = operationNames[operation];
  if (operation === 'adjust' && (!validAmount(item, command.amount) || !validFloor(command.floor) || command.amount < command.floor))
    return fail('新申报价或价格下限无效');
  if (operation === 'abandon' && !validAbandon(item, command)) return fail('未核实预测报价低于价格下限');
  const selector = rowOperation(item);
  if (!selector || !enabled(selector)) return fail('缺少可用的行操作下拉');
  if (selection(item) !== actionName) {
    selector.click();
    const choice = await poll(() => only(nodes(document, '[role="option"],[data-testid=beast-core-select-option],[class*="ST_option_"]')
      .filter(node => norm(text(node)) === actionName && enabled(node))));
    if (!choice || !sameDrawer()) return fail('未找到可核实的「' + actionName + '」选项');
    choice.click();
    if (!await poll(() => selection(item) === actionName)) return fail('未确认「' + actionName + '」');
  }
  if (operation === 'abandon') return sameDrawer() && decisionVerified(item, operation)
    ? { ok: true, operation } : fail('放弃调整报价回读未通过');
  if (!rowCurrency(item)) {
    const picker=only(nodes(item.line[ix.next],'[data-testid="beast-core-select-header"]'));
    if (!picker) return fail('此行币种未切换为人民币');
    picker.click();
    const cnyOption=await poll(()=>only(nodes(document,'[role="option"]').filter(n=>/^(?:CNY|人民币|CNY[（(]人民币[）)]|人民币[（(]CNY[）)])$/i.test(norm(text(n))))));
    if (!cnyOption) return fail('此行无法选择人民币');
    cnyOption.click();
    if (!await poll(() => rowCurrency(item))) return fail('此行币种未确认为人民币');
  }
  const input = await poll(() => editablePrice(item));
  if(!input)return fail('人民币报价输入框不可编辑');
  if (!sameDrawer() || !cny(ix.next) || !rowCurrency(item) || !input.isConnected) return fail('核价店铺或人民币报价输入框已变更');
  if (decisionVerified(item, operation, command.amount)) return { ok: true, operation, amount: command.amount, currency: 'CNY' };
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
  setter.call(input,String(command.amount));input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));input.blur();
  await wait(160);
  return sameDrawer() && decisionVerified(item, operation, command.amount)
    ? { ok: true, operation, amount: command.amount, currency: 'CNY' } : fail('报价回读未通过');
}
