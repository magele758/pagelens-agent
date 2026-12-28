// Runs in the verified seller tab. Each mutation is bound to one item and
// initiated once, with its own post-click receipt.
export function operateTemuSupport({
  expectedUrl, expectedAccount, nonce, action = "inspect", operation, idType = "SKC", itemId, reason,
  allowMutation = false, entryOnly = false,
} = {}) {
  const fail = (code) => ({ ok: false, code });
  const pending = (step) => ({ ok: true, pending: true, step });
  if (window.top !== window || location.origin !== "https://agentseller.temu.com" || location.href !== expectedUrl)
    return fail("page-changed");
  if (!["delist", "price-refresh"].includes(operation) || !/^[a-f0-9-]{36}$/u.test(nonce || "") ||
      !/^\d{5,20}$/u.test(itemId || "") || !["SKC", "SKU"].includes(idType) ||
      (operation === "delist" && !["经营/库存策略下架", "亏损下架"].includes(reason)) ||
      (operation === "price-refresh" && idType !== "SKU")) return fail("invalid-input");

  const normalize = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const text = node => normalize(node?.innerText ?? node?.textContent);
  const visible = node => node?.isConnected && node.getClientRects().length > 0 &&
    !node.closest("[hidden],[aria-hidden=true],[inert]") && getComputedStyle(node).visibility !== "hidden";
  const navigationRoots = [document];
  const shown = (selector, scope = document) => (scope === document ? navigationRoots : [scope])
    .flatMap(root => Array.from(root.querySelectorAll(selector))).filter(visible);
  const uniq = values => values.length === 1 ? values[0] : undefined;
  const leaves = (nodes) => nodes.filter(node => !nodes.some(other => node !== other && node.contains(other)));
  // Match the same first visible active identity as the inventory reader.
  const identity = shown('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .map(text).find(value => value.length <= 80 && /[\p{L}\p{N}]/u.test(value) &&
      !/^(?:n\/a|undefined|null|正在加载|加载中|loading)(?:[.…\s]*)$/iu.test(value));
  if (identity !== normalize(expectedAccount)) return fail(identity ? "shop-changed" : "shop-not-verified");

  // Native navigation can sit in a portal or an open shadow root. Skip the
  // virtualized goods table while locating these few controls on every poll.
  const navigation = new Map();
  const labels = new Set(["客服", "官方客服", "联系官方客服", "自助工具"]);
  const remember = (label, node) => {
    if (!navigation.has(label)) navigation.set(label, []);
    navigation.get(label).push(node);
  };
  for (const root of navigationRoots) {
    const doc = root.ownerDocument || document;
    const walker = doc.createTreeWalker(root, window.NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        return node.matches('table,[role=table],[role=grid],script,style,template,[hidden],[aria-hidden=true],[inert]')
          ? window.NodeFilter.FILTER_REJECT : window.NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.shadowRoot && visible(node)) navigationRoots.push(node.shadowRoot);
      if (node.tagName === "IFRAME" && visible(node)) {
        const frameDoc = node.contentDocument;
        if (frameDoc?.documentElement && frameDoc.location.origin === location.origin) navigationRoots.push(frameDoc);
      }
      const label = [node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("alt"),
        ...Array.from(node.childNodes, child => child.nodeType === 3 ? child.textContent : null)]
        .filter(Boolean).map(normalize).find(value => labels.has(value));
      if (label && visible(node)) remember(label, node);
      if (node.matches('input[placeholder*="想问的问题"]') && visible(node)) remember("客服搜索框", node);
    }
  }
  const entry = label => {
    const hits = leaves(navigation.get(label) || []);
    const control = n => n.closest('button,a,[role=button],[role=link]') || n;
    if (label === "客服") {
      const top = hits.filter(n => {
        const rect = n.getBoundingClientRect();
        return n.closest('header,[role=banner]') || (rect.top >= 0 && rect.top < 145 && rect.right > window.innerWidth / 2);
      });
      const icons = top.map(n => {
        const button = control(n);
        if (button !== n) return button;
        for (let parent = n.parentElement, level = 0; parent && level < 3; parent = parent.parentElement, level++) {
          const rect = parent.getBoundingClientRect();
          if (rect.width > 160 || rect.height > 120 || text(parent) !== label) break;
          if (parent.querySelector("svg,img,i,[role=img]")) return parent;
        }
        return n;
      });
      return uniq([...new Set(icons)]);
    }
    return uniq([...new Set(hits.map(control))]);
  };
  const support = entry("客服"), contact = entry("联系官方客服"), tools = entry("自助工具");
  const hasTools = Boolean(navigation.get("自助工具")?.length);
  const panelHeading = navigation.get("官方客服")?.some(node =>
    text(node) === "官方客服" && !node.closest("button,a,[role=button]") &&
    !node.matches("svg,title,img"));
  const contactPanel = Boolean(contact || panelHeading || navigation.get("客服搜索框")?.length);

  const exactNodes = (label, scope = document) => leaves(shown(
    "button,a,span,div,li,label,h1,h2,h3,h4,[role=heading],[role=option],[role=menuitem]", scope)
    .filter(node => text(node) === normalize(label)));
  const exact = (label, scope) => uniq(exactNodes(label, scope));
  const clickable = node => node && !node.closest("button:disabled,[disabled],[aria-disabled=true]") &&
    !node.closest('a[href^="javascript:" i]') &&
    (!node.closest("a[href]") || new URL(node.closest("a[href]").href, location.href).origin === location.origin);
  const click = (node, step) => {
    if (!clickable(node)) return pending(step);
    node.click();
    return { ok: true, clicked: true, step };
  };
  if (action === "support-point" || action === "contact-point") {
    if (hasTools || (action === "support-point" && contactPanel)) return { ok: true, alreadyOpen: true };
    const target = action === "support-point" ? support : contact;
    if (!clickable(target)) return pending(action);
    const bounds = target.getBoundingClientRect();
    let x = (bounds.left + bounds.right) / 2, y = (bounds.top + bounds.bottom) / 2;
    let candidate = target;
    // Validate the hit inside each root, then translate to top viewport coordinates.
    while (candidate) {
      const root = candidate.getRootNode();
      const hit = root.elementFromPoint(x, y);
      if (hit !== candidate && !candidate.contains(hit)) return pending(action);
      if (root.host) candidate = root.host;
      else {
        candidate = root.defaultView?.frameElement;
        if (candidate) {
          const frame = candidate.getBoundingClientRect();
          x += frame.left + candidate.clientLeft;
          y += frame.top + candidate.clientTop;
        }
      }
    }
    return { ok: true, x, y };
  }
  if (action === "open-support") return contactPanel || hasTools
    ? { ok: true, clicked: false, step: action } : click(support, action);
  if (action === "open-contact") return hasTools
    ? { ok: true, clicked: false, step: action } : click(contact, action);
  const entryState = { ok: true, shopName: expectedAccount, support: Boolean(support), contact: Boolean(contact),
    contactPanel, tools: hasTools };
  if (action === "inspect" && entryOnly) return entryState;
  const supportLabel = operation === "delist" ? "商品下架" : "价格刷新";
  const supportTool = () => {
    const labels = ["商品发布到站点", "商品下架", "价格刷新", "商品站点/信息异常查询"];
    const targets = exactNodes(supportLabel);
    // The permanent side panel and the hover menu can coexist. Prefer the
    // complete, titled panel. Never pick an arbitrary matching chat message.
    const panels = [], menus = [];
    for (const target of targets) {
      let menu = false;
      for (let node = target.parentElement, depth = 0; node && node !== node.ownerDocument.body && depth < 8; node = node.parentElement, depth++) {
        if (text(node).length > 250 || exactNodes(supportLabel, node).length !== 1) break;
        if (!menu && labels.every(label => exact(label, node))) {
          menu = true;
          menus.push(target);
        }
        if (menu && exact("自助工具", node)) {
          panels.push(target);
          break;
        }
      }
    }
    if (panels.length) return uniq(panels);
    if (menus.length) return uniq(menus);
    const target = uniq(targets);
    return target?.closest("button,[role=menuitem],[role=button]") || undefined;
  };
  if (action === "open-tools") {
    if (hasTools && supportTool()) return { ok: true, clicked: false, step: action };
    return click(tools, action);
  }
  const formLinkLabel = operation === "delist" ? "发商品" : "发SKU信息";
  const promptPattern = operation === "delist" ? /请发送商品信息给客服/u : /请发送\s*SKU\s*信息给客服/iu;
  const title = operation === "delist" ? "发送下架商品信息" : "请选择要咨询的商品";
  const skcInput = 'input[placeholder="请输入完整SKC ID"]';
  const skuInput = 'input[placeholder="请输入完整SKU ID"],input[placeholder="请输入完整的SKU ID"]';
  const idSelector = idType === "SKC" ? skcInput : skuInput;
  const dialog = (() => {
    const heading = exact(title);
    if (!heading) return;
    for (let node = heading.parentElement, depth = 0; node && depth < 9; node = node.parentElement, depth++) {
      if (node === document.body || node === document.documentElement) return;
      const fields = shown(`${skcInput},${skuInput}`, node);
      const primary = exact(operation === "delist" ? "申请下架" : "查询", node);
      if (fields.length === 1 && primary) return node;
    }
  })();
  const input = dialog && uniq(shown(idSelector, dialog));
  const nearestField = label => {
    if (!dialog) return;
    const hint = exact(label, dialog) || exact(`* ${label}`, dialog) || exact(`*${label}`, dialog);
    for (let node = hint?.parentElement, depth = 0; node && node !== dialog && depth < 6; node = node.parentElement, depth++) {
      const control = uniq(shown('[role="combobox"],[data-testid="beast-core-select-header"],select', node)
        .filter(candidate => !candidate.parentElement?.closest('[role="combobox"],[data-testid="beast-core-select-header"]')));
      if (control) return { node, control };
    }
  };
  const reasonField = nearestField("下架原因");
  const chosenReason = () => {
    const control = reasonField?.control;
    return control && control.getAttribute("aria-expanded") !== "true" &&
      (normalize(control.selectedOptions?.[0]?.text) === reason || normalize(control.querySelector("input")?.value) === reason ||
        text(control) === reason || Boolean(exact(reason, control)));
  };
  const option = label => {
    const hit = leaves(shown("[role=option],[data-testid=beast-core-select-option],[class*='ST_option_'],option")
      .filter(node => text(node) === normalize(label)));
    return uniq(hit);
  };
  function chooseOption(label, step) {
    const control = option(label);
    if (control?.tagName !== "OPTION") return click(control, step);
    const select = control.parentElement;
    if (!dialog?.contains(select) || select.disabled) return pending(step);
    select.value = control.value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
    return { ok: true, clicked: true, step };
  }
  const store = Symbol.for("pagelens.temu.sellerSupportRequest.v1");
  const context = window[store];
  const state = context?.nonce === nonce && context.account === expectedAccount && context.operation === operation &&
    context.itemId === itemId && context.idType === idType && context.reason === reason ? context : undefined;
  const messagePattern = operation === "delist"
    ? /该商品已下架|商品已下架|下架成功|已提交下架申请|申请已提交|下架失败|无法下架|申请被拒/u
    : /价格已刷新|刷新成功|已完成价格刷新|已提交价格刷新|刷新申请已提交|价格刷新失败|无法刷新|申请被拒/u;
  const identifier = new RegExp(`(?:${idType})\\s*ID\\s*[:：]\\s*${itemId}(?!\\d)`, "iu");
  const receipts = () => leaves(shown("div,p,span,li,article").filter(node => {
    const value = text(node);
    return value.length <= 600 && identifier.test(value) && messagePattern.test(value);
  })).filter(node => !dialog?.contains(node));
  const confirmDelistButton = () => {
    const headings = leaves(shown("div,p,span,h1,h2,h3,h4,[role=heading]")
      .filter(node => !dialog?.contains(node) && /^确认下架[？?]?$/u.test(text(node))));
    for (const heading of headings) {
      for (let node = heading.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
        if (node === document.body || node === document.documentElement || node === dialog) break;
        const okBtn = exact("确认", node) || exact("确定", node) || exact("确认下架", node);
        const cancelBtn = exact("取消", node);
        if (okBtn && cancelBtn) return okBtn.closest("button,[role=button]") || okBtn;
      }
    }
  };
  function response() {
    if (!state?.submitted) return fail("not-requested");
    const messages = receipts();
    if (messages.length <= state.receiptCount) {
      if (operation === "delist" && state.mutationAllowed === true && !state.confirmed) {
        const confirmBtn = confirmDelistButton();
        if (clickable(confirmBtn)) {
          state.confirmed = true;
          confirmBtn.click();
          return pending("confirm-delist");
        }
      }
      return pending("receipt");
    }
    const message = text(messages.at(-1));
    if (/失败|无法|被拒/u.test(message)) return { ok: true, status: "rejected", message };
    if (/已下架|下架成功|价格已刷新|刷新成功|已完成价格刷新/u.test(message))
      return { ok: true, status: "verified", message };
    return { ok: true, status: "requested", message };
  }
  const links = () => exactNodes(formLinkLabel);
  const toolPrompt = () => leaves(shown("div,p,span,li,article").filter(node => {
    const value = text(node);
    return value.length <= 240 && promptPattern.test(value);
  }));
  const freshFormLink = () => state && links().length > state.formLinkCount && toolPrompt().length > state.promptCount
    ? links().at(-1) : undefined;
  const matchingConsult = () => {
    if (!dialog || input?.value !== itemId) return;
    const matches = exactNodes("咨询", dialog).filter(button => {
      for (let node = button.parentElement, depth = 0; node && node !== dialog && depth < 5; node = node.parentElement, depth++) {
        const value = text(node);
        if (value.length > 600) break;
        if (identifier.test(value)) return exactNodes("咨询", node).length === 1;
      }
      return false;
    });
    return uniq(matches);
  };
  const consult = () => {
    if (!state?.queried) return;
    const target = matchingConsult();
    if (target && target !== state.oldConsult) return target;
  };

  if (action === "inspect") return {
    ...entryState,
    tool: Boolean(supportTool()), formLink: Boolean(freshFormLink()), form: Boolean(dialog),
    correctIdType: Boolean(input), idFilled: input?.value === itemId, reasonSelected: Boolean(dialog && chosenReason()),
    priceResult: Boolean(consult()), submitted: state?.submitted === true,
  };
  if (action === "choose-tool") {
    if (state) return { ok: true, clicked: true, step: action };
    if (context?.submitted && context.account === expectedAccount && context.operation === operation && context.itemId === itemId)
      return fail("already-requested");
    const target = supportTool();
    if (!clickable(target) || !hasTools) return pending(action);
    window[store] = { nonce, account: expectedAccount, operation, itemId, idType, reason,
      formLinkCount: links().length, promptCount: toolPrompt().length };
    return click(target, action);
  }
  if (action === "receipt") return response();
  if (!state || state.submitted) return fail(state?.submitted ? "already-requested" : "tool-not-opened");
  if (action === "open-form") {
    if (dialog && state.formOpened) return { ok: true, clicked: true, step: action };
    const opened = click(freshFormLink(), action);
    if (opened.clicked) state.formOpened = true;
    return opened;
  }
  if (!dialog || !state.formOpened) return pending("form");
  if (action === "open-id-type" && operation === "delist") {
    if (input) return { ok: true, clicked: true, step: action };
    const control = nearestField("商品ID")?.control || exact("SKC ID", dialog);
    return click(control, action);
  }
  if (action === "choose-id-type" && operation === "delist") return chooseOption(idType + " ID", action);
  if (action === "fill-id") {
    if (!input || input.disabled || input.readOnly) return pending(action);
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, itemId);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    return { ok: true, step: action, filled: true };
  }
  if (action === "open-reason" && operation === "delist") return click(reasonField?.control, action);
  if (action === "choose-reason" && operation === "delist") return chooseOption(reason, action);
  if (action === "query-price" && operation === "price-refresh") {
    if (input?.value !== itemId) return pending("id");
    if (state.queried) return { ok: true, clicked: true, step: action };
    state.oldConsult = matchingConsult();
    const queried = click(exact("查询", dialog), action);
    if (queried.clicked) state.queried = true;
    return queried;
  }
  if (action === "submit") {
    if (allowMutation !== true) return fail("review-required");
    if (input?.value !== itemId) return pending("id");
    const target = operation === "delist" ? (chosenReason() && exact("申请下架", dialog)) : consult();
    if (!clickable(target)) return pending(operation === "delist" ? "reason" : "price-result");
    state.receiptCount = receipts().length;
    state.submitted = true;
    state.mutationAllowed = true;
    return click(target, action);
  }
  return fail("unknown-action");
}
