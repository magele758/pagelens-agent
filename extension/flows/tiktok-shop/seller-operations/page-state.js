// Chrome serializes this function for execution in the seller tab's isolated world.
export function operateTiktokSellerData({
  expectedUrl, kind, action = "read", expectedPageKey, expectedShop,
} = {}) {
  const url = new URL(location.href);
  const sellerHost = /^seller(?:-[a-z0-9]+)?\.(?:tiktok|tiktokglobalshop|tiktokshop|tiktokshopglobalselling)\.com$/u;
  const fail = (code, error) => ({ ok: false, code, error });
  if (location.href !== expectedUrl || url.protocol !== "https:" || url.port ||
      url.username || url.password || !sellerHost.test(url.hostname)) {
    return fail("page-changed", "TikTok Shop 页面已切换，请回到要读取的页面。");
  }

  const compact = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  const normalized = value => compact(value).normalize("NFKC");
  const visibility = new WeakMap();
  function visible(node) {
    if (!node?.isConnected) return false;
    if (!visibility.has(node)) {
      const style = getComputedStyle(node);
      visibility.set(node, !node.hidden && node.getAttribute("aria-hidden") !== "true" &&
        style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" &&
        style.opacity !== "0" && (!node.parentElement || visible(node.parentElement)));
    }
    return visibility.get(node);
  }

  const textCache = new WeakMap();
  const block = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TD|TH|TR|UL)$/u;
  function visibleLines(root, omit = null) {
    const parts = [];
    function walk(node) {
      if (node.nodeType === 3) {
        parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1 || /^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT|SVG)$/iu.test(node.tagName) ||
          omit && node.matches(omit) || !visible(node)) return;
      const section = block.test(node.tagName) || node.matches("[role='row'],[role='cell'],[role='gridcell']");
      if (section) parts.push("\n");
      for (const child of node.childNodes) walk(child);
      if (section) parts.push("\n");
    }
    if (root) walk(root);
    return parts.join("").split(/\n+/u).map(compact).filter(Boolean);
  }
  function text(node) {
    if (!node) return "";
    if (!textCache.has(node)) textCache.set(node, visibleLines(node).join(" "));
    return textCache.get(node);
  }
  const hasLayout = document.documentElement.getClientRects().length > 0;
  const displayed = node => visible(node) && (!hasLayout ||
    Array.from(node.getClientRects()).some(rect => rect.width > 0 && rect.height > 0));
  const query = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);

  if (/\/(?:account\/(?:login|register|sign-?in)|passport\/login|sso\/login|login)(?:[/.]|$)/iu.test(url.pathname) ||
      url.hostname.startsWith("accounts.") || [...document.querySelectorAll("input[type='password']")].some(displayed)) {
    return fail("login-required", "请先在 Chrome 登录 TikTok Shop 卖家中心。");
  }
  const verification = /拖动完成上方拼图|请完成下列验证|verify to continue|drag the slider|desliza.*rompecabezas/iu;
  if ([...document.querySelectorAll("iframe[src]")].some(frame =>
    /captcha|verifycenter|challenge-platform/iu.test(frame.src) && displayed(frame)) || verification.test(text(document.body))) {
    return fail("verification-required", "检测到 TikTok Shop 安全验证，请在页面人工完成后重试。");
  }
  const dialogs = "dialog[open],[aria-modal='true'],[role='dialog'],.p-modal-wrapper,.arco-modal-wrapper";
  if (query(document, dialogs).some(dialog => text(dialog) ||
    query(dialog, "input,button,select,textarea,img,iframe,canvas").some(displayed))) {
    return fail("dialog-open", "当前有弹窗遮挡，请关闭弹窗回到列表或报表后重试。");
  }

  function shopName() {
    const navbar = document.querySelector("#navbar");
    if (!navbar) return null;
    const identity = "[class*='shop-name' i],[class*='seller-name' i],[data-testid*='shop' i]";
    const navigation = /^(?:(?:select|switch|search|messages?|notifications?|language|time\s*zone|help|settings|seller center|loading|UTC|GMT)(?:\b|$)|(?:切换|选择)店铺|(?:中文|简体中文|繁體中文|英语|西班牙语|English|Español)(?:\s*[(（].*[）)])?$|搜索|消息|通知|语言|时区|帮助|设置|卖家中心|加载中|[（(](?:UTC|GMT))/iu;
    const nameOf = node => {
      const label = normalized(node.getAttribute("aria-label") || node.getAttribute("title"));
      if (navigation.test(label) && !/^(?:切换店铺|选择店铺|switch shop|select shop)$/iu.test(label)) return "";
      const name = normalized(text(node)) || label;
      if (!name || name.length > 160 || !/[\p{L}\p{N}]/u.test(name) ||
          /^(?:[-—]+|undefined|null|n\/a)$/iu.test(name) || navigation.test(name)) return "";
      const words = name.split(" ");
      for (let length = 1; length <= words.length / 2; length++) {
        if (words.length % length === 0 && words.every((word, index) => word === words[index % length])) {
          return words.slice(0, length).join(" ");
        }
      }
      return name;
    };
    for (const selector of [identity, "[aria-haspopup]", "button,a,[role='button']", "span,p,strong"]) {
      const candidates = query(navbar, selector).flatMap(node => {
        const name = node.closest("[role='menu'],[role='listbox']") ? "" : nameOf(node);
        return name ? [{ node, name }] : [];
      });
      const names = [...new Set(candidates.filter(({ node }) => !candidates.some(other =>
        other.node !== node && node.contains(other.node))).map(({ name }) => name))];
      if (names.length) return names.length === 1 ? names[0] : null;
    }
    return null;
  }

  const rawRegion = String(document.body?.getAttribute("data-atlas-shop-region") || url.searchParams.get("shop_region") || "")
    .trim().toUpperCase();
  const shop = { name: shopName(), region: /^[A-Z]{2,4}$/u.test(rawRegion) ? rawRegion : null, origin: location.origin };
  const expectedName = expectedShop?.name != null ? normalized(expectedShop.name) : "";
  const expectedRegion = expectedShop?.region != null ? String(expectedShop.region).trim().toUpperCase() : "";
  if (expectedShop && (expectedName && shop.name !== null && shop.name !== expectedName ||
      expectedRegion && shop.region !== null && shop.region !== expectedRegion)) {
    return fail("shop-changed", "当前页面店铺或站点已变化，已停止读取。");
  }

  const main = query(document, "main,[role='main']")[0] ||
    query(document, "#app [class*='page-content'],#root [class*='page-content']")[0] || document.body;
  if (!main) return fail("loading", "TikTok Shop 正在加载数据。");
  const tableSelector = "table,[role='table'],[role='grid']";
  const widgetSelector = ".p-table,.arco-table";
  const rowSelector = "tr,[role='row']";
  const outsideTable = tableSelector + "," + rowSelector;
  const outsideDataRows = node => node && !node.closest(outsideTable) && !node.querySelector(outsideTable);
  const cellSelector = "th,td,[role='columnheader'],[role='rowheader'],[role='cell'],[role='gridcell']";
  const headingSelector = "h1,h2,h3,h4,[role='heading'],[class*='pageTitle'],[class*='page-title']";
  const emptyPattern = /暂无订单|找到\s*0\s*个订单|你的促销活动列表为空|目前暂无任何内容|列表为空|暂无(?:数据|记录|商品|活动|结果)|\bNo\s+(?:data|orders|results)\b|总行数[：:]\s*0(?![\d,])/iu;
  const ordersPrivate = /买家|收货|收件|联系方式|地址|邮编|电话|手机|邮箱|Buyer|Recipient|Customer|Shipping address|Address|Phone|Email/iu;
  const financePrivate = /支付账户|银行卡|银行账号|收款账号|收款人|支付对象|Bank|Account\s*number|Card\s*number|Payment\s*account|Payout\s*account|Payee|Beneficiary|Recipient|IBAN|CLABE|Routing\s*number|Tax\s*ID|\bRFC\b/iu;
  const privateLabel = kind === "orders" ? ordersPrivate : kind === "finance" ? financePrivate : null;
  const operationLabel = /^(?:行选择|勾选|选择|操作|订单操作|操作人|Actions?|Select)$/iu;
  const records = [];
  const warnings = [];

  function tableParts(table) {
    const rows = query(table, rowSelector).filter(row => (row.closest(tableSelector) || row.closest(widgetSelector)) === table);
    const headers = rows.filter(row => {
      if (row.closest("thead")?.closest(tableSelector) === table) return true;
      const cells = [...row.children].filter(cell => cell.matches(cellSelector));
      return cells.length > 0 && cells.every(cell => cell.matches("th:not([scope='row']),[role='columnheader']"));
    });
    const headerRows = new Set(headers);
    const body = rows.filter(row => !headerRows.has(row) && !row.closest(".p-table-empty,.arco-table-empty") &&
      !row.querySelector(".p-table-empty,.arco-table-empty"));
    return { table, headers, body };
  }

  function expand(rows) {
    const grid = rows.map(() => []);
    for (const [index, row] of rows.entries()) {
      let column = 0;
      const group = row.parentElement;
      for (const cell of row.children) {
        if (!cell.matches(cellSelector)) continue;
        const indexHint = Number(cell.getAttribute("aria-colindex"));
        if (Number.isInteger(indexHint) && indexHint <= 1000) column = Math.max(column, indexHint - 1);
        const width = Math.min(1000, Math.max(1, parseInt(cell.getAttribute("colspan") ?? cell.getAttribute("aria-colspan"), 10) || 1));
        const rawHeight = parseInt(cell.getAttribute("rowspan") ?? cell.getAttribute("aria-rowspan"), 10);
        const height = rawHeight === 0 ? rows.length - index : Math.max(1, rawHeight || 1);
        while (grid[index].slice(column, column + width).some(Boolean)) column++;
        for (let rowIndex = index; rowIndex < Math.min(index + height, rows.length) && rows[rowIndex].parentElement === group; rowIndex++) {
          for (let offset = 0; offset < width; offset++) grid[rowIndex][column + offset] = cell;
        }
        column += width;
      }
    }
    return grid;
  }

  function productFields(fields) {
    const product = Object.entries(fields).find(([key]) => /(?:^| \/ )商品(?:信息)?$/u.test(key))?.[1];
    if (!product) return;
    const id = /ID[:：]\s*(\d{12,22})(?!\d)/u.exec(product);
    const name = compact((id ? product.slice(0, id.index) : product).replace(/[|｜·\s]+$/u, ""));
    if (name) fields["商品名称"] = name;
    if (id) fields["商品 ID"] = id[1];
    const statusText = fields["状态"] || fields["Status"] || "";
    const status = statusText
      ? Object.entries({
          审核未通过: "rejected", 需要关注: "attention", 审核中: "under_review", 已下架: "inactive",
          已删除: "deleted", 草稿: "draft", 在售: "active",
          rejected: "rejected", "needs attention": "attention", suspended: "attention",
          "under review": "under_review", reviewing: "under_review",
          deactivated: "inactive", inactive: "inactive", deleted: "deleted", draft: "draft", active: "active",
        }).find(([label]) => statusText.toLowerCase().includes(label))?.[1]
      : undefined;
    if (status) {
      fields["状态码"] = status;
      fields["在售"] = status === "active" ? "是" : "否";
    }
    const price = fields["零售价"] || "";
    const currency = [["MX$", "MXN"], ["US$", "USD"], ["£", "GBP"], ["€", "EUR"], ["¥", "CNY"], ["￥", "CNY"]]
      .find(([symbol]) => price.includes(symbol))?.[1];
    if (currency) fields["币种"] = currency;
    if (shop.region) fields["站点"] = shop.region;
  }

  function tableName(table) {
    const caption = table.querySelector(":scope > caption");
    const label = compact(table.getAttribute("aria-label")) ||
      (table.getAttribute("aria-labelledby") || "").split(/\s+/u).map(id => document.getElementById(id))
        .filter(outsideDataRows).map(text).join(" ");
    if (text(caption) || label) return text(caption) || label;
    for (let scope = table; scope && scope !== main; scope = scope.parentElement) {
      for (let sibling = scope.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (!visible(sibling)) continue;
        if (sibling.matches(tableSelector + "," + widgetSelector) || sibling.querySelector(tableSelector)) break;
        const heading = sibling.matches(headingSelector) ? sibling : query(sibling, headingSelector).at(-1);
        const name = text(heading);
        if (name) return name;
        if (text(sibling) === "GMV 拆解") return "GMV 拆解";
      }
    }
    return { products: "商品", campaigns: "活动", marketing: "营销数据", orders: "订单", finance: "财务" }[kind] || "表格";
  }

  const tables = query(main, tableSelector + "," + widgetSelector).filter(table =>
    !table.parentElement?.closest(tableSelector) &&
    (table.matches(tableSelector) || !table.querySelector(tableSelector) && table.querySelector(rowSelector))).map(tableParts);
  const headerOnly = tables.filter(part => part.headers.length && !part.body.length);
  function splitHeader(part) {
    const widget = part.table.closest(widgetSelector);
    // A split widget owns its header and body. Plain tables must have one unambiguous nearby pair.
    const scopes = widget ? [widget] : [part.table.parentElement, part.table.parentElement?.parentElement];
    for (const scope of scopes) {
      if (!scope || !main.contains(scope)) continue;
      const pair = headerOnly.filter(header => scope.contains(header.table) &&
        (!widget || header.table.closest(widgetSelector) === widget) &&
        (header.table.compareDocumentPosition(part.table) & 4));
      const bodies = tables.filter(body => body.body.length && scope.contains(body.table) &&
        (!widget || body.table.closest(widgetSelector) === widget));
      if (pair.length === 1 && (widget || bodies.length === 1)) return pair[0];
    }
    return null;
  }

  let emptyMessage = null;
  let truncated = false;
  for (const part of tables) {
    if (!part.body.length) continue;
    const split = !part.headers.length && splitHeader(part);
    const headings = expand(split ? split.headers : part.headers);
    const body = [];
    for (const row of part.body) {
      const cells = [...row.children].filter(cell => cell.matches(cellSelector) && visible(cell));
      const empty = cells.length === 1 ? emptyPattern.exec(text(cells[0]))?.[0] : null;
      if (empty) emptyMessage ??= empty;
      else if (cells.length) body.push(row);
    }
    const name = tableName(split ? split.table : part.table);
    const width = Math.max(0, ...headings.map(row => row.length));
    const rowLimit = 500;
    const bodyGrid = expand(body.slice(0, rowLimit + 1));
    const dataWidth = Math.max(0, ...bodyGrid.map(row => row.length));
    const used = new Set();
    const columns = Array.from({ length: Math.max(width, dataWidth) }, (_, index) => {
      const headers = [...new Set(headings.map(row => row[index]).filter(Boolean))];
      const labels = headers.map(text).filter(Boolean);
      const privateColumn = Boolean(privateLabel && (!labels.length || labels.some(label => privateLabel.test(normalized(label)))));
      const last = headers.at(-1);
      if (privateColumn || last && !visible(last) || labels.some(label => operationLabel.test(normalized(label)))) return {};
      const label = labels.join(" / ") ||
        (name === "GMV 拆解" && index === 0 ? "维度" : `列 ${index + 1}`);
      let key = label;
      for (let suffix = 2; used.has(key); suffix++) key = `${label} (${suffix})`;
      used.add(key);
      return { key };
    });
    for (const row of bodyGrid) {
      // A spanning cell may share its content with a suppressed column.
      const suppressed = new Set(row.filter((cell, index) => cell && !columns[index].key));
      const entries = columns.flatMap(({ key }, index) =>
        key ? [[key, suppressed.has(row[index]) ? "" : text(row[index]).slice(0, 4000)]] : []);
      if (!entries.some(([, value]) => value)) continue;
      if (records.length === rowLimit) {
        truncated = true;
        break;
      }
      const fields = Object.fromEntries(entries);
      if (kind === "products") productFields(fields);
      records.push({ table: name, fields });
    }
    if (body.length > rowLimit + 1 && records.length === rowLimit) truncated = true;
  }
  if (truncated) warnings.push("单页超过 500 行，仅保留前 500 行。");

  const campaignLabels = {
    活动名称: "活动名称",
    活动时间: "活动时间|活动期间|活动日期",
    报名截止: "报名截止时间|报名截止日期|报名截止|报名结束时间|报名时间",
    活动权益: "活动权益|商家权益",
    活动要求: "活动要求|报名要求|商家要求",
    活动信息: "活动信息|活动详情|活动介绍|活动说明",
  };
  function readCampaigns() {
    const cardSelector = "article,[class*='campaign-card' i],[class*='campaignCard'],[data-testid*='campaign-card' i]";
    const label = new RegExp(`^(${Object.values(campaignLabels).join("|")})\\s*[:：]?\\s*`, "u");
    const labels = new Map(Object.entries(campaignLabels).flatMap(([key, names]) => names.split("|").map(name => [name, key])));
    const readCard = card => {
      const fields = {};
      let current = null;
      for (const line of visibleLines(card, "button,[role='button']")) {
        if (/^(?:立即报名|全部报名|自动报名|报名|查看详情|了解更多)$/u.test(line)) continue;
        const match = label.exec(line);
        if (match) {
          current = labels.get(match[1]);
          fields[current] = line.slice(match[0].length).trim();
        } else if (current) {
          fields[current] = compact(`${fields[current]} ${line}`);
        }
      }
      const heading = query(card, headingSelector + ",[class*='card-title' i],[class*='cardTitle'],[class*='campaign-name' i]")[0];
      const name = fields["活动名称"] || text(heading) ||
        (card.matches(cardSelector) ? visibleLines(card, "button,[role='button']")[0] : "");
      if (!name || label.test(name) || !Object.keys(fields).some(key => key !== "活动名称" && fields[key])) return null;
      fields["活动名称"] = name;
      return { table: "活动", fields: Object.fromEntries(Object.keys(campaignLabels).flatMap(key =>
        fields[key] ? [[key, fields[key].slice(0, 4000)]] : [])) };
    };

    const cards = new Set(query(main, cardSelector));
    for (const node of query(main, "span,dt,label,p,div")) {
      const match = label.exec(text(node));
      if (!match || text(node) !== compact(match[0])) continue;
      if (node.closest(cardSelector)) continue;
      for (let scope = node.parentElement; scope && scope !== main; scope = scope.parentElement) {
        if (!query(scope, headingSelector + ",[class*='card-title' i],[class*='cardTitle']").length) continue;
        if (readCard(scope)) cards.add(scope);
        break;
      }
    }
    const parsed = [...cards].map(card => ({ card, record: readCard(card) })).filter(item => item.record);
    const unique = new Set();
    for (const { card, record } of parsed) {
      if (parsed.some(other => card !== other.card && card.contains(other.card))) continue;
      const key = JSON.stringify(record);
      if (unique.has(key)) continue;
      unique.add(key);
      if (records.length === 100) {
        warnings.push("活动卡片超过 100 条，仅保留前 100 条。");
        break;
      }
      records.push(record);
    }
  }
  if (kind === "campaigns" && !records.length && !emptyMessage) readCampaigns();

  const outside = visibleLines(main, outsideTable);
  const summary = outside.join(" ");
  const counts = /总行数[：:]\s*([\d,]+)|找到\s*([\d,]+)\s*个订单|共有?\s*([\d,]+)\s*(?:条|个|笔|项)|\bTotal\s*[:：]?\s*([\d,]+)/iu;
  const totalMatch = counts.exec(summary);
  const count = totalMatch?.slice(1).find(Boolean);
  const total = count ? Number(count.replaceAll(",", "")) : null;
  emptyMessage ??= emptyPattern.exec(summary)?.[0] || null;
  if (!emptyMessage && total === 0) emptyMessage = totalMatch[0];
  if (!emptyMessage) {
    const placeholder = query(main, ".p-table-empty,.arco-table-empty").map(text).find(message => emptyPattern.test(message));
    if (placeholder) emptyMessage = emptyPattern.exec(placeholder)[0];
  }

  const activeTab = "[role='tab'][aria-selected='true'],[role='tab'][data-state='active'],.p-tabs-header-title-active";
  const selected = activeTab + ",[role='option'][aria-selected='true'],[aria-pressed='true']," +
    "[class*='filter'][class*='selected'],[class*='filter'][class*='active'],.p-tag-checkable-checked,.arco-tag-checked";
  const controls = "select,[role='combobox'],input[type='date'],input[type='datetime-local'],input[type='month']," +
    "input[class*='date-picker' i],[class*='picker'] input[placeholder*='日期'],input[placeholder*='日期']";
  const filters = [...new Set(query(main, `${selected},${controls}`).flatMap(node => {
    if (!outsideDataRows(node)) return [];
    const fieldLabel = [node.name, node.id, node.getAttribute("aria-label"), node.getAttribute("placeholder"),
      ...[...(node.labels || [])].map(text)].join(" ");
    if (privateLabel?.test(normalized(fieldLabel))) return [];
    const option = node.selectedOptions?.[0];
    const value = compact(option ? option.value && text(option) :
      node.value || node.getAttribute("aria-valuetext") || query(node, "input")[0]?.value || text(node));
    return value && !/^(?:请选择|选择日期|Please select|Select date)$/iu.test(value) &&
      !privateLabel?.test(normalized(value)) ? [value.slice(0, 4000)] : [];
  }))].slice(0, 25);

  const orderStates = "全部(?:订单)?|待支付|待发货|已发货|已完成|已取消";
  const metricLabels = {
    marketing: "GMV|商品成交件数|SKU\\s*订单数|订单数|客户数|商品访客数|商品曝光次数|去重商品曝光次数|销量|转化率|" +
      "成交金额|成交件数|访客数|曝光次数|曝光量|浏览量|商品点击次数|点击率|退款金额|客单价|广告支出|广告花费|投入产出比|ROAS|ROI",
    orders: `${orderStates}|24\\s*小时内发货|24\\s*小时内自动取消|备货超时|已申请取消|已申请退货\\s*/\\s*退款|订单数`,
    finance: "未结算|未结算金额|余额|可用余额|可提现|可提现金额|应付总金额|可结算|可结算金额|净收益|" +
      "总收益|总余额|保证金余额|待结算|待结算金额|已结算|已结算金额|结算金额|账户余额",
  }[kind];
  const stats = {};
  if (metricLabels) {
    const label = new RegExp(`^(?:${metricLabels})$`, "iu");
    const valuePart = "(?:[-—–]{1,2}|[+−-]?\\s*(?:(?:MX\\$|US\\$|[$€£¥￥]|MXN|USD|CNY|GBP|EUR)\\s*)?[+−-]?\\s*\\d[\\d,.]*(?:\\s*(?:%|％|元|万|亿|MXN|USD|CNY|GBP|EUR|[KMB]))?)";
    const amount = new RegExp(`^${valuePart}$`, "iu");
    const pair = new RegExp(`^(${metricLabels})\\s*(?:[:：]\\s*)?(?:[（(]\\s*)?(${valuePart})(?:\\s*[）)])?$`, "iu");
    const reverse = new RegExp(`^(${valuePart})\\s+(${metricLabels})$`, "iu");
    const key = name => name.replace(/^全部订单$/u, "全部").replace(/^24\s*/u, "24 ")
      .replace(/^SKU\s*/iu, "SKU ").replace(/\s*\/\s*/u, "/");
    for (const node of query(main, "dt,dd,span,div,strong,p,li,button,label,[role='tab'],h2,h3,h4")) {
      if (!outsideDataRows(node)) continue;
      const value = text(node);
      if (!value || value.length > 100) continue;
      const inline = pair.exec(value);
      const trailing = reverse.exec(value);
      if (inline) stats[key(inline[1])] ??= inline[2];
      else if (trailing) stats[key(trailing[2])] ??= trailing[1];
      else if (label.test(value)) {
        for (let scope = node; scope !== main && outsideDataRows(scope) && text(scope) === value; scope = scope.parentElement) {
          const adjacent = [scope.nextElementSibling, scope.previousElementSibling].find(neighbor =>
            outsideDataRows(neighbor) && amount.test(text(neighbor)));
          if (!adjacent) continue;
          stats[key(value)] ??= text(adjacent);
          break;
        }
      }
    }
  }
  const orderCount = kind === "orders" && /找到\s*([\d,]+)\s*个订单/u.exec(summary)?.[1];
  if (orderCount) {
    stats["订单数"] ??= orderCount;
    const active = query(main, activeTab).map(text)
      .find(value => new RegExp(`^(?:${orderStates})$`, "u").test(value));
    if (active) stats[active === "全部订单" ? "全部" : active] ??= orderCount;
  }

  const overview = [];
  if (kind === "marketing") {
    if (/^\/ads-creation\/onboarding(?:\/|$)/u.test(url.pathname) || outside.some(line => line.includes("开始使用 TikTok Shop 广告"))) {
      overview.push("开始使用 TikTok Shop 广告");
      warnings.push("当前店铺尚未开通店铺广告，仅读取页面状态，不自动创建广告账号。");
    }
    if (query(main, "canvas").some(displayed)) {
      warnings.push("保留页面文字指标和表格，图表没有可读取的时间序列时不计算图点。");
    }
  }

  const pagerSelector = "[class*='pagination' i],[role='navigation'][aria-label*='分页'],[aria-label*='pagination' i]";
  const nextLabel = /^(?:下一个|下一页|Next page|Next|Go to next page)$/iu;
  const nextClass = /(?:^|[\s_-])pagination-(?:item-)?next(?:[\s_-]|$)/iu;
  const writeLabel = /提现|充值|退货|退款|提交|报名|付款|删除|下架|保存|创建广告|Withdraw|Deposit|Top\s*up|Refund|Submit|Confirm|Delete|Enroll|Sign\s*up|Save|Create\s*ad|\bPay\b/iu;
  const clickable = "button,a,[role='button'],li";
  const labelsOf = node => [text(node), node.getAttribute("title"), node.getAttribute("aria-label")].map(normalized);
  const inPager = node => Boolean(node.parentElement?.closest(pagerSelector));
  function pageNumber(node) {
    for (const label of labelsOf(node)) {
      const match = /^(?:第\s*(\d+)\s*页|(?:Go to page\s+)?(\d+))$/iu.exec(label);
      if (match) return Number(match[1] ?? match[2]);
    }
    return null;
  }
  function safePaginationTarget(node) {
    if (!displayed(node) || !inPager(node) || node.closest("[inert],[disabled],[aria-disabled='true' i]")) return false;
    for (let ancestor = node; ancestor && ancestor !== main; ancestor = ancestor.parentElement) {
      if (/disabled/iu.test(ancestor.getAttribute("class") || "")) return false;
    }
    const controls = new Set([node, ...query(node, clickable), node.closest("button,a,[role='button']")].filter(Boolean));
    for (let parent = node.parentElement; parent && inPager(parent); parent = parent.parentElement) {
      if (parent.matches(clickable)) controls.add(parent);
    }
    for (const control of controls) {
      if (labelsOf(control).some(label => writeLabel.test(label)) ||
          control.closest("[inert],[disabled],[aria-disabled='true' i]") ||
          /disabled/iu.test(control.getAttribute("class") || "") ||
          control.tagName === "BUTTON" && control.form && control.type !== "button") return false;
      const anchor = control.closest("a[href]");
      if (!anchor) continue;
      if (anchor.hasAttribute("download") || anchor.hasAttribute("ping") ||
          anchor.target && anchor.target.toLowerCase() !== "_self") return false;
      const href = anchor.getAttribute("href").trim();
      if (href === "#") continue;
      let destination;
      try { destination = new URL(href, url); } catch { return false; }
      if (destination.origin !== url.origin || destination.pathname !== url.pathname ||
          destination.hash !== url.hash || destination.username || destination.password) return false;
      const current = new URL(url.href);
      for (const param of ["page", "pageNum", "pageNo", "pageIndex", "currentPage", "current", "pn", "cursor", "page_num", "page_size"]) {
        current.searchParams.delete(param);
        destination.searchParams.delete(param);
      }
      if (!destination.searchParams.has("shop_region")) current.searchParams.delete("shop_region");
      current.searchParams.sort();
      destination.searchParams.sort();
      if (destination.href !== current.href) return false;
    }
    return true;
  }

  const activePages = query(main, "[aria-current='page'],[aria-current='true'],[class*='item-active'],[aria-selected='true']")
    .filter(inPager).map(pageNumber).filter(page => page > 0);
  const distinctPages = [...new Set(activePages)];
  const page = distinctPages.length === 1 ? distinctPages[0] : null;
  const pagedControls = query(main, clickable).filter(inPager);
  const lastSinglePage = total != null && page === 1 && records.length >= total &&
    !pagedControls.some(node => pageNumber(node) > 1);
  const candidates = lastSinglePage ? [] : pagedControls.filter(node =>
    nextClass.test(node.getAttribute("class") || "") || labelsOf(node).some(label => nextLabel.test(label)));
  const nextButtons = candidates.filter(node => !candidates.some(other => node !== other && node.contains(other)))
    .filter(node => candidates.every(ancestor => ancestor === node || !ancestor.contains(node) || safePaginationTarget(ancestor)) &&
      safePaginationTarget(node));
  const pageKey = JSON.stringify([page, records.length, records.slice(0, 2), records.at(-1)]);
  const next = distinctPages.length < 2 && nextButtons.length === 1;

  if (action === "next-page") {
    if (!records.length || !next || expectedPageKey !== pageKey) {
      return fail("pager-changed", "未能验证当前表格的下一页，已停止翻页。");
    }
    nextButtons[0].click();
    return { ok: true };
  }
  if (action !== "read") return fail("unsupported-action", "无效的读取操作。");

  const busy = "[aria-busy='true'],[role='progressbar'],.p-spin-loading,.p-spin-icon,.p-spin-dot-list,.p-spin-children-loading,.arco-spin-loading,.arco-spin-icon,.arco-spin-dot-list,.arco-spin-children-loading,[class*='table-loading' i],[class*='spin-loading' i]";
  if (!records.length && (main.matches(busy) && displayed(main) || query(main, busy).some(displayed))) {
    return fail("loading", "TikTok Shop 正在加载数据。");
  }
  if (!records.length && !Object.keys(stats).length && !overview.length && !emptyMessage) {
    return fail("loading", "当前页面没有可识别的数据，请等页面加载后重试。");
  }

  const sectionHeadings = [...new Set(query(main, headingSelector).filter(outsideDataRows)
    .map(text).filter(value => value && !privateLabel?.test(normalized(value))))].slice(0, 20);
  return {
    ok: true, title: document.title, shop, sectionHeadings, records, filters, stats, overview,
    emptyMessage, page, total, pageKey, next, warnings,
  };
}
