// Injected into the platform's own listing and nomination pages.
export function campaignPage({ action, expectedUrl, platform, section, name, wanted = [], now, expectedAccount }) {
  const fail = (reason) => ({ ok: false, reason });
  const url = new URL(location.href);
  const expected = new URL(expectedUrl);
  const origins = { temu: "https://agentseller.temu.com", shopee: "https://seller.shopee.cn" };
  if (
    window.top !== window ||
    url.origin !== origins[platform] ||
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    (platform === "temu" && expectedAccount && url.href !== expected.href) ||
    (platform === "shopee" &&
      (!expected.searchParams.get("cnsc_shop_id") ||
        url.searchParams.get("cnsc_shop_id") !== expected.searchParams.get("cnsc_shop_id")))
  ) {
    return fail("页面或店铺已切换");
  }
  const text = (node) => (node?.innerText ?? node?.textContent ?? "").replace(/\s+/gu, " ").trim();
  const shown = (n) =>
    n.getClientRects().length > 0 &&
    !n.closest("[hidden],[aria-hidden=true],[inert]") &&
    getComputedStyle(n).visibility !== "hidden";
  const all = (sel, root = document) => [...root.querySelectorAll(sel)].filter(shown);
  const enabled = (n) => !n.disabled && !n.closest("[disabled],[aria-disabled=true]");
  const body = text(document.body);
  if (platform === "temu" && expectedAccount) {
    const names = new Set(
      all('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
        .map(text).filter(Boolean),
    );
    if (names.size !== 1 || !names.has(expectedAccount)) return fail("当前商品列表未核实预期的店铺");
  }
  const list = ["list", "list-live", "list-next"].includes(action);
  const productRoute = platform === "temu" ? "/goods/list" : "/portal/product/list/all";
  if (list && expected.pathname !== productRoute) return fail("请选择店铺商品列表");
  const tables = all("table");
  const plainNumber = (s) => (/^\d+(?:\.\d+)?$/u.test(s) ? Number(s) : null);
  const currencies = (s) =>
    [
      ...new Set(
        (s || "").toUpperCase().replaceAll("人民币", " CNY ").match(/\b(?:CNY|RMB|USD|EUR|GBP|JPY|CAD|AUD|THB|MYR|SGD|PHP|TWD|BRL|VND|IDR)\b/gu) || [],
      ),
    ].map((c) => (c === "RMB" ? "CNY" : c));
  if (list) {
    const statusLabel = platform === "temu" ? "在售中" : "架上商品";
    const status = all("a,button,span,div,[role=tab]").filter((n) => {
      const t = text(n);
      return (
        t.length < 34 &&
        new RegExp("^" + statusLabel + "\\s*[（(]?\\s*([\\d,]+)\\s*[)）]?$", "u").test(t) &&
        ![...n.children].some((c) => text(c) === t)
      );
    });
    const counts = [
      ...new Set(
        status.map((n) =>
          Number(
            text(n)
              .match(/[\d,]+/u)[0]
              .replaceAll(",", ""),
          ),
        ),
      ),
    ];
    if (counts.length === 1 && counts[0] === 0)
      return { ok: true, products: [], empty: true, reason: statusLabel + "为 0" };
    const selected = status.some((n) =>
      n.closest('[aria-selected=true],[data-state=active],[class*="tab--active"],[class*="TAB_active_"]'),
    );
    if (action === "list-live") {
      if (selected) return { ok: true, selected: true };
      if (status.length !== 1 || !enabled(status[0])) return fail("无法唯一定位在售商品页签");
      status[0].click();
      return { ok: true };
    }
    const nextControls = all(
      'button[aria-label],button[title],[data-testid*="pagination-next"],.eds-pagination__next,[aria-label="Next page"]',
    ).filter(
      (n) =>
        enabled(n) &&
        /下一页|next/i.test(
          [n.getAttribute("aria-label"), n.title, n.getAttribute("data-testid"), n.className].join(" "),
        ),
    );
    if (action === "list-next") {
      if (nextControls.length !== 1) return fail("无法唯一定位商品分页按钮");
      nextControls[0].click();
      return { ok: true };
    }
    const products = [];
    let dateColumn = false;
    for (const table of tables) {
      const headers = [...(table.tHead?.rows[0]?.cells || table.querySelector("tr")?.cells || [])].map(
        text,
      );
      const column = (re) => headers.findIndex((value) => re.test(value));
      const date = column(
        /^(?:首次上架时间|上架时间|上架日期|Listing Date|Listed At)(?:\s*[（(](?:UTC|GMT)[+-]\d{1,2}(?::\d{2})?[）)])?$/iu,
      );
      dateColumn ||= date >= 0;
      const statusIndex = column(/^(?:商品状态|上架状态|Status)$/iu);
      if (date < 0 || (!selected && statusIndex < 0)) continue;
      const idCol = column(/^(?:商品ID|Item ID|商品编号|SPU ID)$/iu);
      const skuId = column(/^(?:SKU ID|货品ID|变体ID|Model ID|Variation ID)$/iu);
      const source = column(/^(?:SKU货号|商家SKU|卖家SKU|卖家货号|Seller SKU|SKU Reference No\.?)$/iu);
      const price = column(/^(?:申报价格|价格|售价|Price)(?:\s*[（(].+[)）])?$/iu);
      const stock = column(/^(?:库存|商品数量|Stock)$/iu);
      const country = column(/^(?:销售国家|目标国家|国家或地区|站点|市场|Sales Country|Country|Market|Marketplace)$/iu);
      const style = column(/^(?:款号|工厂款号|Style Code|Style No\.?)$/iu);
      for (const row of all("tbody tr", table)) {
        if (
          [...row.cells].some((cell) => cell.rowSpan > 1 || cell.colSpan > 1) ||
          row.cells.length !== headers.length
        )
          continue;
        const cell = (i) => text(row.cells[i]);
        if (!selected && !/^(?:在售中|架上商品|已上架|Live|Listed)$/iu.test(cell(statusIndex))) continue;
        // An unqualified platform clock has no reliable timezone. Only confirmed timestamps certify the 7-day interval.
        const dateText = cell(date);
        const iso = /^\d{4}-\d{2}-\d{2}[T ]\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/u.test(dateText)
          ? dateText.replace(" ", "T")
          : null;
        const zone = headers[date].match(/(?:UTC|GMT)([+-])(\d{1,2})(?::(\d{2}))?/iu);
        const zoned =
          zone && /^\d{4}-\d{2}-\d{2}[ T]\d\d:\d\d(?::\d\d)?$/u.test(dateText)
            ? dateText.replace(" ", "T") + zone[1] + zone[2].padStart(2, "0") + ":" + (zone[3] || "00")
            : null;
        const listedAt = (iso || zoned) && Date.parse(iso || zoned);
        if (!Number.isFinite(listedAt) || listedAt < now - 7 * 86400000 || listedAt > now) continue;
        const id = cell(idCol) || text(row).match(/(?:SPU\s*ID|商品ID)\s*[:：]\s*(\d+)\b/iu)?.[1];
        if (!id || !/^\d+$/u.test(id)) continue;
        const units = currencies(headers[price] + " " + cell(price));
        products.push({
          id,
          skuId: cell(skuId),
          sourceSku: cell(source),
          ...(cell(country) && { country: cell(country) }),
          ...(cell(style) && { pricingStyle: cell(style) }),
          listed: true,
          listedAt: new Date(listedAt).toISOString(),
          currency: units.length === 1 ? units[0] : null,
          price: plainNumber(cell(price).replace(/^[A-Z]{3}\s*|^[¥￥$฿]\s*/u, "")),
          stock: plainNumber(cell(stock)),
          title: cell(column(/^(?:商品名称|商品信息|商品基础信息|Product)$/iu)).slice(0, 180),
        });
      }
    }
    return {
      ok: Boolean(counts.length || tables.length),
      products,
      hasLiveTab: status.length === 1,
      selected,
      more: dateColumn && nextControls.length === 1,
      pageKey: tables.map((n) => text(n).slice(0, 330)).join("|"),
      reason: products.length ? "" : "当前商品表没有可核实的近七天上架时间和在售状态",
    };
  }
  if (action === "campaign-kind") {
    const controls = all("button,[role=tab]").filter((n) => text(n) === section && enabled(n));
    if (controls.length !== 1) return fail("未定位到活动类型筛选");
    controls[0].click();
    return { ok: true };
  }
  if (action === "form" || action === "verify") {
    const gate = all("a,button,[role=button]").some((n) =>
      /^(?:同意活动规则[，,、\s]*立即报名|同意并报名)$/u.test(text(n)),
    );
    if (gate)
      return { ok: true, offers: [], gate: true, reason: "平台要求同意规则并立即报名，已停在活动详情" };
    const scopes = all('[role=dialog],[data-testid=beast-core-drawer],[class*="enrollment-form"],form');
    const identified = scopes.filter(
      (n) => name && text(n).includes(name) && /(?:活动申报价|活动价格|Campaign Price)/iu.test(text(n)),
    );
    const scope = identified.find((n) => !identified.some((other) => other !== n && n.contains(other)));
    const emptyEvidence = /(?:暂无|没有|无)(?:符合条件的|可)报名商品|(?:共|有)\s*0\s*个商品可报名/u;
    if (!scope && scopes.some(node => text(node).includes(name) && emptyEvidence.test(text(node))))
      return { ok: true, offers: [], noOffers: true, reason: "当前活动没有可报名商品" };
    if (!scope || identified.some((n) => !n.contains(scope) && !scope.contains(n)))
      return fail("页面没有与活动名称对应的唯一商品报名表");
    const basisPrefixes = /^(?:折扣基准(?:价)?|折扣计算基准|Discount basis)\s*[:：]\s*(.+)$/iu;
    const basisLabels = all("label,span,div,p,dt,dd", scope)
      .filter((n) => !n.closest("table"))
      .map(text)
      .filter((t) => t.length <= 100 && basisPrefixes.test(t));
    const basisValues = [...new Set(basisLabels.map((t) => t.match(basisPrefixes)[1].trim()))];
    const basisEvidence = basisValues.length ? "折扣基准：" + basisValues.join(" / ") : null;
    const discountBasis =
      basisValues.length === 1 && /^(?:当前售价|当前销售价|current selling price)$/iu.test(basisValues[0])
        ? "current-price"
        : undefined;
    const numericMoney = (value) => {
      const cleaned = value.replace(/(?:\b[A-Z]{3}\b|人民币|[¥￥$฿元]\s*)/giu, "").trim();
      if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(cleaned)) return null;
      const n = Number(cleaned.replaceAll(",", ""));
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    function expandRows(rows) {
      const grid = [];
      for (const [index, row] of rows.entries()) {
        const cells = [...row.children].filter(cell => cell.matches("th,td,[role=gridcell],[role=cell],[role=columnheader]"));
        const next = grid[index] ||= [];
        let start = 0;
        for (const cell of cells) {
          while (next[start]) start++;
          const width = Math.max(1, Math.min(80, Number(cell.getAttribute("colspan") || cell.getAttribute("aria-colspan")) || 1));
          const height = Math.max(1, Math.min(rows.length - index, Number(cell.getAttribute("rowspan") || cell.getAttribute("aria-rowspan")) || 1));
          for (let vertical = 0; vertical < height; vertical++) {
            const target = grid[index + vertical] ||= [];
            for (let horizontal = 0; horizontal < width; horizontal++) target[start + horizontal] = cell;
          }
          start += width;
        }
      }
      return grid;
    }
    const tableSelector = 'table,[role=grid],[role=table]';
    const ownRows = table => all('tr,[role=row]', table).filter(row => row.closest(tableSelector) === table);
    const isHeading = row => [...row.children].some(node => node.matches('th,[role=columnheader]'));
    const offers = [];
    const nominationTables = all(tableSelector, scope);
    for (const [index, table] of nominationTables.entries()) {
      const rows = ownRows(table);
      const headerCells = expandRows(rows.filter(isHeading));
      if (!headerCells.length) continue;
      const width = Math.max(...headerCells.map(row => row.length));
      const headers = Array.from({ length: width }, (_, column) => {
        const values = headerCells.flatMap(row => row[column] ? [text(row[column])] : []);
        return [...new Set(values)];
      });
      const col = (re) => {
        const matches = headers.flatMap((labels, column) => labels.some(label => re.test(label)) ? [column] : []);
        return matches.length === 1 ? matches[0] : -1;
      };
      const id = col(/^(商品ID|SPU ID|Item ID)$/iu),
        sku = col(/^(SKU ID|变体ID|Model ID)$/iu);
      const price = col(/^(?:活动申报价|活动价格|Campaign Price)(?:\s*[（(].+[)）])?$/iu);
      const qty = col(/^(?:活动库存|报名库存|Campaign Stock)$/iu);
      const reference = col(
        /^(?:折扣参考价|活动参考价|Reference Price|Discount Reference Price)(?:\s*[（(].+[)）])?$/iu,
      );
      const cap = col(
        /^(?:申报价上限|最高活动价|最高申报价|Maximum Campaign Price)(?:\s*[（(].+[)）])?$/iu,
      );
      const suggestion = col(
        /^(?:(?:平台)?(?:建议(?:活动|商品)?申报|建议活动|活动建议)价(?:格)?|(?:Suggested|Recommended) (?:campaign|enrollment|declaration) price)(?:\s*[（(].+[)）])?$/iu,
      );
      const stock = col(/^(?:可报名库存|可用库存|可售库存|Available stock|Available inventory)$/iu);
      const market = col(/^(?:报名站点|经营站点|销售国家|站点|国家\/地区|Market|Marketplace|Country)$/iu);
      if ([id, sku, price, qty].some((i) => i < 0)) continue;
      let bodyRows = rows.filter(row => !isHeading(row));
      const following = nominationTables[index + 1];
      if (!bodyRows.length && following && table.parentElement?.parentElement === following.parentElement?.parentElement) {
        const available = ownRows(following);
        if (!available.some(isHeading)) bodyRows = available;
      }
      for (const [rowIndex, rowCells] of expandRows(bodyRows).entries()) {
        const row = bodyRows[rowIndex];
        const cell = (i) => text(rowCells[i]);
        const productId = cell(id),
          skuId = cell(sku);
        if (!/^\d+$/u.test(productId) || !/^\d+$/u.test(skuId)) continue;
        const unit = (i) => {
          if (i < 0) return null;
          const codes = new Set(currencies(headers[i].join(" ") + " " + cell(i)));
          const [currency] = codes;
          if (codes.size !== 1 || /[$€£]|美元|欧元|英镑|日元/u.test(cell(i)) && currency === "CNY") return null;
          return currency;
        };
        const currency = unit(price);
        const ref = reference >= 0 ? numericMoney(cell(reference)) : null;
        const upper = cap >= 0 ? numericMoney(cell(cap)) : null;
        const official = suggestion >= 0 && unit(suggestion) === "CNY" &&
          !/[€$£]|美元|欧元|英镑|日元/u.test(cell(suggestion)) ? numericMoney(cell(suggestion)) : null;
        const stockValue = stock >= 0 && cell(stock).match(/^(\d+(?:,\d{3})*)\s*(?:[件个])?$/u)?.[1];
        if (cap >= 0 && upper == null && !/^(?:|[-—–]|无上限|不限)$/u.test(cell(cap))) continue;
        // Comparing a cap or a reference in another (or unknown) currency would change the price.
        if (
          !currency ||
          (ref != null && unit(reference) !== currency) ||
          (upper != null && unit(cap) !== currency)
        )
          continue;
        const input = (i) => rowCells[i] ?
          all("input:not([type]),input[type=text],input[type=number],input[type=tel]", rowCells[i]).filter(
            (n) => enabled(n) && !n.readOnly,
          ) : [];
        const p = input(price),
          q = input(qty),
          checks = all("input[type=checkbox],[role=checkbox]", row);
        if (p.length !== 1 || q.length !== 1 || p[0] === q[0] ||
            !row.contains(p[0]) || !row.contains(q[0]) || checks.length > 1) continue;
        const nativePriceCap = numericMoney(p[0].getAttribute("max") || "");
        const nativeMinimum = Number(q[0].getAttribute("min"));
        const nativeStock = q[0].hasAttribute("max") ? Number(q[0].getAttribute("max")) : NaN;
        const limits = [stockValue && Number(stockValue.replaceAll(",", "")), nativeStock]
          .filter(value => Number.isSafeInteger(value) && value >= 0);
        offers.push({
          productId,
          skuId,
          currency,
          referencePrice: ref,
          maxPrice: upper && nativePriceCap ? Math.min(upper, nativePriceCap) : upper || nativePriceCap,
          ...(cell(market) && { market: cell(market) }),
          ...(Number.isSafeInteger(nativeMinimum) && nativeMinimum > 0 && { minQuantity: nativeMinimum }),
          ...(official && { suggestedPrice: official, suggestedCurrency: "CNY" }),
          ...(limits.length && { availableStock: Math.min(...limits) }),
          p: p[0],
          q: q[0],
          check: checks[0],
        });
      }
    }
    const sanitized = offers.map(({ p, q, check, ...item }) => item);
    if (!wanted.length)
      return {
        ok: true,
        offers: sanitized,
        ...(!offers.length && emptyEvidence.test(text(scope)) && { noOffers: true }),
        ...(basisEvidence && { basisEvidence, discountBasis }),
        reason: offers.length ? "" : "活动表内没有可精确关联的商品及 SKU",
      };
    const matches = [];
    const indexed = new Map();
    const bySku = new Map();
    for (const row of offers) {
      const sku = JSON.stringify([row.productId, row.skuId]);
      const key = JSON.stringify([sku, row.market || ""]);
      indexed.set(key, indexed.has(key) ? null : row);
      bySku.set(sku, bySku.has(sku) ? null : row);
    }
    const seen = new Set();
    for (const item of wanted) {
      const sku = JSON.stringify([item.productId, item.skuId]);
      const key = JSON.stringify([sku, item.formMarket || ""]);
      const r = item.formMarket === undefined ? bySku.get(sku) : indexed.get(key);
      if (
        !r || seen.has(key) ||
        !r.currency ||
        r.currency !== item.currency ||
        !Number.isFinite(item.price) ||
        item.price <= 0 ||
        (r.maxPrice != null && item.price > r.maxPrice) ||
        (item.quoteSource === "seller-suggestion" && (r.suggestedCurrency !== "CNY" || r.suggestedPrice !== item.price)) ||
        !Number.isInteger(item.quantity) ||
        item.quantity <= 0 ||
        (r.minQuantity && item.quantity < r.minQuantity) ||
        (item.liveOfferRequired && !Number.isSafeInteger(r.availableStock)) ||
        (Number.isSafeInteger(r.availableStock) && r.availableStock < item.quantity) ||
        (r.check && !enabled(r.check))
      )
        return fail("商品身份、币种、库存或活动价未通过回读核对");
      seen.add(key);
      matches.push([r, item]);
    }
    const write = (node, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(node, String(value));
      node.dispatchEvent(new Event("input", { bubbles: true }));
      node.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const filled = [];
    for (const [r, item] of matches) {
      if (!r.p.isConnected || !r.q.isConnected)
        return { ok: false, filled, reason: "表单已刷新，请重新核对" };
      if (action !== "verify") {
        if (r.check && !(r.check.checked || r.check.getAttribute("aria-checked") === "true"))
          r.check.click();
        write(r.p, item.price);
        write(r.q, item.quantity);
      }
      if (
        !r.p.isConnected ||
        Number(r.p.value) !== item.price ||
        Number(r.q.value) !== item.quantity ||
        !r.p.validity.valid || !r.q.validity.valid ||
        (r.check && !(r.check.checked || r.check.getAttribute("aria-checked") === "true"))
      )
        return { ok: false, filled, reason: "未核实页面回读值" };
      filled.push({
        productId: item.productId,
        skuId: item.skuId,
        price: item.price,
        quantity: item.quantity,
      });
    }
    return { ok: true, filled };
  }
  return fail("未知活动操作");
}
