/** Executed as a self-contained function in the pinned Temu editor document. */
export async function temuEditorPage({ kind, href, categoryPath, expectedSite, workbookParcelOptions, key, value, role, identifier, expectedCount }) {
  const scope = () => window === window.top && location.origin === "https://agentseller.temu.com" &&
    location.pathname === "/goods/edit" && location.href === href;
  const fail = (code, message) => ({ ok: false, code, message });
  const clean = (text, limit = 200) => String(text ?? "").replace(/\s+/gu, " ").trim().slice(0, limit);
  const translated = (text) => clean(text).normalize("NFKC").replace(/^[*＊]\s*|[：:]$/gu, "").trim();
  const visible = (element) => Boolean(element?.isConnected && element.getClientRects().length &&
    !element.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(element).visibility !== "hidden");
  const control = 'input,textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"]';
  const labels = 'label,[data-field-label],[class*="Form_itemLabelContent_"],[class*="STF_label_"]';
  const formItem = '[data-testid="beast-core-form-item"],[class*="Form_item_"]';
  const requiredMarker = '[class*="Form_itemRequired_"],[class*="Form_required"],[class*="itemLabelRequired"],[data-required="true"]';
  const modals = 'dialog[open],[role="alertdialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]';
  const csselect = '[data-testid="beast-core-select"],[class*="ST_outerWrapper_"],[role="combobox"],[aria-haspopup="listbox"],[class*="colour-spec-select_colorSpecSelect__"]';
  const root = document.getElementById("page_container_id");
  const blocked = () => [...document.querySelectorAll(modals)].some(visible);
  const ready = () => scope() && root && visible(root) && !blocked();
  const isStable = (id) => /^[A-Za-z_][A-Za-z0-9_[\].:-]{1,230}$/u.test(id);
  const itemLabel = (el) => el.matches(labels) ? el : el.querySelector(labels);
  const titleLabels = {
    productName: ["商品名称", "中文名称", "中文商品名称", "商品中文名称"],
    productEnName: ["英文名称", "英文商品名称", "商品英文名称"],
  };
  const names = {
    productName: "中文商品名称", productEnName: "英文商品名称", productDesc: "商品描述",
    productDescription: "商品描述", productEnDesc: "英文商品描述",
    productOriginCode: "商品产地", "productProperties[15]": "成分比例",
    "productProperties[7817]": "辅料成分比例",
  };
  const shipping = { inputLen: "最长边", inputWidth: "次长边", inputHeight: "最短边", inputWeight: "重量" };
  const skuNames = {
    skuCode: "SKU 货号", usSuggestSalesPrice: "制造商建议零售价", stock: "库存", quantity: "库存",
    "productSkuMultiPack.packIncludeInfo": "共计内含数量", "productSkuSameReferPrice.url": "参考链接",
  };

  if (!scope()) return fail("PAGE_CHANGED", "Temu 商品页已切换。");
  if (kind === "visibility") return { ok: true, visible: document.visibilityState === "visible" && document.hasFocus() };
  if (blocked()) return fail("MODAL_BLOCKED", "Temu 表单上有弹窗，请核对后继续。");
  if (!ready()) return fail("EDITOR_LOADING", "商品信息表单还在加载。");
  if (expectedSite) {
    const siteLabels = [...root.querySelectorAll('label,span,div,[data-field-label]')].filter(node =>
      visible(node) && translated(node.innerText || node.textContent) === "经营站点" &&
      ![...node.children].some(child => translated(child.innerText || child.textContent) === "经营站点"));
    const visibleSites = new Set();
    for (const label of siteLabels) {
      for (let node = label, depth = 0; node && node !== root && depth < 4; node = node.parentElement, depth++) {
        if (translated(node.innerText || node.textContent) !== "经营站点") break;
        const value = node.nextElementSibling;
        const text = visible(value) && translated(value.innerText || value.textContent);
        if (/^[\p{L} .'-]{2,40}(?:站|地区)$/u.test(text)) { visibleSites.add(text); break; }
      }
    }
    if (visibleSites.size !== 1 || !visibleSites.has(expectedSite))
      return fail("RESUME_SITE_CHANGED", "原草稿经营站点与本次指定站点未能核对。");
  }
  const titleFields = kind === "inspect" ? resolveTitles() : null;
  if (titleFields?.size === 0) return fail("EDITOR_LOADING", "商品名称输入框尚未加载或无法唯一定位。");
  if (categoryPath?.length) {
    const normalized = text => translated(text).replace(/\s*[>＞›→]\s*/gu, ">");
    const wanted = normalized(categoryPath.join(">"));
    const crumbs = [...root.querySelectorAll('label,[class*="itemLabelContent_"],span,div')].filter(el =>
      visible(el) && el.childElementCount <= 6).map(el => normalized(el.innerText || el.textContent || ""));
    const seen = crumbs.some(crumb => crumb === wanted || crumb.endsWith(">" + wanted) ||
      /^(?:\*?商品(?:分类|类目)[:>]?|>)/u.test(crumb) && crumb.endsWith(wanted) ||
      crumb.startsWith(wanted + "修改") || crumb.startsWith(wanted + " 重新选择"));
    if (!seen) return fail("EDITOR_LOADING", "暂时无法核对第二步的已选商品类目。");
  }

  const skuId = id => /^(?:productSkuMap|productSkuVolumeWeightMap)\.([\w-]*)\.(.+)$/u.exec(id);

  function resolveTitles() {
    const aliases = new Map(Object.entries(titleLabels).flatMap(([id, labels]) => labels.map(label => [label, id])));
    const eligible = input => visible(input) && !input.matches(':disabled,[readonly]') &&
      !input.closest(csselect + ',[aria-disabled="true"],[aria-readonly="true"]');
    const candidates = new Map(Object.keys(titleLabels).map(id => [id, new Set()]));
    for (const label of root.querySelectorAll('label,[data-field-label],span,div')) {
      const text = label.textContent;
      if (text.length > 45) continue;
      const id = aliases.get(translated(text));
      if (!id || !visible(label) || label.querySelector(control)) continue;
      const linked = label.control ? [label.control] : label.id ? [...root.querySelectorAll('textarea[aria-labelledby]')]
        .filter(input => input.getAttribute("aria-labelledby").split(/\s+/u).includes(label.id)) : [];
      const direct = linked.filter(input => input.matches("textarea") && root.contains(input) && eligible(input));
      if (direct.length) {
        for (const input of direct) candidates.get(id).add(input);
        continue;
      }
      for (let area = label.parentElement, depth = 0; area && area !== root && depth < 6; area = area.parentElement, depth++) {
        const inputs = [...area.querySelectorAll("textarea")].filter(eligible);
        if (inputs.length === 1) candidates.get(id).add(inputs[0]);
        if (inputs.length || area.matches('[data-testid="beast-core-form-item"],[class*="Form_item_"]')) break;
      }
    }
    const uniqueTitles = new Map();
    for (const [key, inferred] of candidates) {
      const holder = document.getElementById(key);
      const selector = 'textarea,input[type="text"],input:not([type])';
      const pinned = holder && root.contains(holder) ? (holder.matches(selector) ? [holder] :
        [...holder.querySelectorAll(selector)]).filter(eligible) : [];
      if (pinned.length === 1) uniqueTitles.set(key, pinned[0]);
      else if (inferred.size === 1) uniqueTitles.set(key, [...inferred][0]);
    }
    const titles = [...uniqueTitles];
    return new Map(titles.filter(([, input]) => titles.filter(([, other]) => other === input).length === 1));
  }

  const propertyItem = '[id^="productProperties["],[class*="product-property_propertyItem__"]';
  const markerSelector = '[class*="Form_itemRequired_"],[class*="Form_required"],[class*="itemLabelRequired"],[data-required="true"]';
  const nativeInputs = item => [...item.querySelectorAll(control)].filter(el => visible(el) &&
    !el.matches('[type="hidden"],:disabled') && !el.closest(csselect));
  function propertyLabel(item) {
    return item && [...new Set([...item.querySelectorAll(labels)].filter(el => visible(el) &&
      !el.querySelector(control)).map(el => translated(el.textContent)).filter(Boolean))];
  }
  function signedRequired(item) {
    return item && [...item.querySelectorAll(markerSelector)].some(el => el.getClientRects().length &&
      !el.closest('[hidden],[inert]') && getComputedStyle(el).visibility !== "hidden");
  }
  function singleProperty(input) {
    const item = input.closest(propertyItem);
    if (!item || item.querySelector('table') || input.closest(csselect) || !root.contains(item)) return null;
    const inputs = nativeInputs(item);
    const names = propertyLabel(item);
    if (inputs.length !== 1 || inputs[0] !== input || names.length !== 1) return null;
    const id = isStable(item.id) && document.querySelectorAll(`[id="${item.id}"]`).length === 1 ? item.id : "temu-property:" + names[0];
    return { key: id, label: names[0], required: signedRequired(item) };
  }

  function holderFor(input) {
    let closest = null;
    for (let node = input, depth = 0; node && node !== root && depth < 12; node = node.parentElement, depth++) {
      if (isStable(node.id) && document.getElementById(node.id) === node &&
          (node === input || [...node.querySelectorAll(control)].filter(el => el.type !== "hidden").length === 1)) {
        if (Object.hasOwn(names, node.id) || skuId(node.id)) return node;
        closest ||= node;
      }
    }
    return closest;
  }

  function nearby(input) {
    const linked = clean(input.getAttribute("aria-label")) || clean(input.getAttribute("aria-labelledby")?.split(/\s+/u)
      .map(id => document.getElementById(id)?.textContent).filter(Boolean).join(" ")) ||
      [...(input.labels || [])].filter(visible).map(el => clean(el.textContent)).join(" ");
    if (linked) return linked;
    for (let node = input, depth = 0; node?.parentElement && node !== root && depth < 7; node = node.parentElement, depth++) {
      const parent = node.parentElement;
      const options = [...parent.querySelectorAll(labels)].filter(el => visible(el) && !el.querySelector(control));
      if (options.length === 1) return clean(options[0].textContent);
      if (options.length > 1) {
        const previous = node.previousElementSibling && itemLabel(node.previousElementSibling);
        return previous && visible(previous) ? clean(previous.textContent) : "";
      }
    }
    return "";
  }

  function rowLabelSet(input) {
    const row = input.closest('tr,[role="row"]');
    if (!row) return [];
    const cells = [...row.cells || row.querySelectorAll(':scope > [role="cell"],:scope > [role="gridcell"],:scope > [role="rowheader"]')];
    for (let index = (row.sectionRowIndex ?? 0) - 1; index >= 0; index--) {
      for (const cell of row.parentElement.rows[index]?.cells || []) {
        if (cell.rowSpan === 0 || index + cell.rowSpan > row.sectionRowIndex) cells.push(cell);
      }
    }
    return cells.filter(cell => !cell.querySelector(control) && !cell.querySelector('button,a,[role="combobox"]'))
      .map(cell => clean(cell.dataset.value || cell.getAttribute("aria-label") || cell.textContent))
      .filter(text => text && !/^[-–—]+$/u.test(text)).slice(0, 12);
  }

  function workbookParcelBindings() {
    const bound = new Map();
    const normalize = text => translated(text).replace(/\s+/gu, "").toLowerCase();
    if (!Array.isArray(workbookParcelOptions) || !workbookParcelOptions.length ||
        workbookParcelOptions.some(value => typeof value !== "string" || !normalize(value))) return bound;
    const expected = workbookParcelOptions.map(normalize);
    const belongs = node => {
      const row = node.closest('tbody tr,[role="row"]');
      if (!row) return false;
      const observed = new Set(rowLabelSet(node).map(normalize));
      return expected.every(label => observed.has(label));
    };
    const ids = new Set([...root.querySelectorAll('[id*=".siteSupplierPriceMap."]')].filter(node => visible(node) && belongs(node))
      .map(node => skuId(node.id)?.[1]).filter(Boolean));
    if (ids.size !== 1) return bound;
    const [skuGroup] = ids;
    const logisticsTables = [...root.querySelectorAll("table")].filter(table => {
      if (!visible(table) || !table.tHead) return false;
      const cells = [...(table.tHead.rows[table.tHead.rows.length - 1]?.cells ?? table.tHead.children)];
      const headings = cells.filter(visible).map(cell => normalize(cell.innerText || cell.textContent));
      return headings.length === 4 && headings[0] === "容量" && /^敏感属性(?:说明及测量示例)?$/u.test(headings[1]) &&
        /^体积\(单位:cm\)(?:货品体积测量示例)?$/u.test(headings[2]) && headings[3] === "重量";
    });
    if (logisticsTables.length !== 1) return bound;
    const rows = [...logisticsTables[0].tBodies].flatMap(body => [...body.rows]).filter(row => visible(row) &&
      row.cells.length === 4 && expected.includes(normalize(row.cells[0].innerText || row.cells[0].textContent)) && belongs(row.cells[0]));
    if (rows.length !== 1) return bound;
    const [, , volume, weight] = rows[0].cells;
    const inputTypes = 'input[type="text"],input[type="number"],input:not([type])';
    const editable = node => visible(node) && !node.matches(':disabled,[readonly]') && !node.closest(csselect);
    const lengthInputs = [...volume.querySelectorAll(inputTypes)].filter(editable);
    const weightInputs = [...weight.querySelectorAll(inputTypes)].filter(editable);
    if (lengthInputs.length !== 3 || weightInputs.length !== 1 ||
        !/^(?:g|克)$/u.test(normalize(weight.innerText || weight.textContent))) return bound;
    const axes = new Map([["最长边", "inputLen"], ["次长边", "inputWidth"], ["最短边", "inputHeight"]]);
    const members = new Map();
    for (const input of lengthInputs) {
      const known = [input.getAttribute("aria-label"), input.getAttribute("placeholder"),
        ...[...input.labels || []].filter(visible).map(node => node.textContent)];
      for (let holder = input.parentElement; holder && holder !== volume; holder = holder.parentElement) {
        if ([...holder.querySelectorAll(inputTypes)].filter(editable).length !== 1) break;
        known.push(holder.innerText || holder.textContent);
      }
      const axis = new Set(known.map(text => axes.get(normalize(text).replace(/(?:\((?:cm|厘米)\)|cm|厘米)$/u, "")))
        .filter(Boolean));
      if (axis.size !== 1) return bound;
      const [member] = axis;
      if (members.has(member)) return bound;
      members.set(member, input);
    }
    members.set("inputWeight", weightInputs[0]);
    for (const [member, input] of members) {
      bound.set(input, { key: `temu-parcel:${skuGroup}:${member}`, skuGroup, member });
    }
    return bound;
  }

  let parcelBindings;

  function fromField(input, titleKey) {
    const holder = holderFor(input);
    const property = !titleKey && singleProperty(input);
    const parcel = workbookParcelOptions && !titleKey && !property && (parcelBindings ??= workbookParcelBindings()).get(input);
    const id = titleKey || property?.key || parcel?.key || holder?.id;
    if (!id || !titleKey && Object.hasOwn(titleLabels, id) || input.matches(':disabled,[readonly]') ||
        input.closest('[aria-disabled="true"],[aria-readonly="true"]')) return null;
    const section = input.closest(formItem);
    const sku = parcel ? [id, parcel.skuGroup, parcel.member] : skuId(id);
    if (sku && input.closest('[data-placeholder="true"],[class*="skeleton" i]')) return null;
    const label = property?.label || names[id] || shipping[sku?.[2]] || skuNames[sku?.[2]] ||
      (sku?.[2]?.startsWith("siteSupplierPriceMap.") ? "申报价格（CNY）" : "") ||
      (/^productSkcList\[\d+\]\.extCode$/u.test(id) ? "颜色货号" : "") || nearby(input);
    let fieldKind;
    if (input.localName === "select") fieldKind = "select";
    else if (input.type === "checkbox" || input.type === "radio") fieldKind = input.type;
    else if (input.isContentEditable || input.matches('textarea,input[type="text"],input[type="number"],input[type="url"],input:not([type])')) fieldKind = "text";
    if (!fieldKind || input.closest(csselect) || !label || /密码|验证码|password|captcha|otp/iu.test(label)) return null;
    const required = Boolean(titleKey || property?.required || input.required || input.getAttribute("aria-required") === "true" ||
      shipping[sku?.[2]] || sku?.[2]?.startsWith("siteSupplierPriceMap.") ||
      /^[*＊]/u.test(label) || [holder, section].some(area => area && (
        area.matches('[aria-required="true"],[data-required="true"]') ||
        [...area.querySelectorAll(control)].filter(visible).length === 1 &&
        [...area.querySelectorAll(requiredMarker)].some(marker => marker.getClientRects().length &&
          !marker.closest('[hidden],[inert]') && getComputedStyle(marker).visibility !== "hidden"))));
    const options = fieldKind === "select" ? [...input.options].filter(option => option.value && !option.disabled &&
      !option.closest("optgroup[disabled]")).map(option => ({ label: clean(option.textContent), value: option.value })) : [];
    const constraint = (attr) => input.hasAttribute(attr) && input.getAttribute(attr) !== "" && Number.isFinite(Number(input.getAttribute(attr)))
      ? Number(input.getAttribute(attr)) : undefined;
    const box = input.getBoundingClientRect();
    return {
      input, field: {
        key: id, label: translated(label), kind: fieldKind, required,
        value: fieldKind === "checkbox" || fieldKind === "radio" ? input.checked :
          input.isContentEditable ? input.textContent : input.value,
        options, min: constraint("min"), max: constraint("max"), maxLength: constraint("maxlength"),
        ...(box.width && box.height && { position: [box.top, box.left] }),
        ...(sku && { skuGroup: sku[1], skuMember: sku[2], rowLabels: rowLabelSet(parcel ? input : holder) }),
      },
    };
  }

  const visibleField = input => visible(input) ||
    (["checkbox", "radio"].includes(input.type) && [...(input.labels || [])].some(visible));
  const fields = () => {
    const titleByInput = new Map([...titleFields].map(([id, input]) => [input, id]));
    return [...root.querySelectorAll(control)].filter(visibleField).map(input => fromField(input, titleByInput.get(input))).filter(Boolean);
  };
  const getField = (id) => {
    if (Object.hasOwn(titleLabels, id)) {
      const title = resolveTitles().get(id);
      return title && fromField(title, id);
    }
    if (id.startsWith("temu-property:") || id.startsWith("temu-parcel:")) {
      const matches = [...root.querySelectorAll(control)].filter(visibleField)
        .map(input => fromField(input)).filter(entry => entry?.field.key === id);
      return matches.length === 1 ? matches[0] : null;
    }
    const holder = document.getElementById(id);
    if (!holder || !root.contains(holder)) return null;
    const inputs = holder.matches(control) ? [holder] : [...holder.querySelectorAll(control)];
    const matches = inputs.filter(visibleField).map(input => fromField(input)).filter(item => item?.field.key === id);
    return matches.length === 1 ? matches[0] : null;
  };
  function validation(entries, media) {
    const marker = '[aria-invalid="true"],[data-invalid="true"],[data-testid*="error"],[role="alert"],[class*="Form_error_"],[class*="itemError_"],[data-testid="beast-core-select-header"][data-status="error"],[data-testid="beast-core-input"][data-status="error"]';
    const wording = /请(?:输入|填写|选择|上传|补充|检查).+|必填|非空|不能为?空|不可为?空|不能为0|未填写|超出|有误|格式不正确|不符合|不合法|must be|required|out of range|invalid|please (?:enter|select|upload).+/iu;
    const errors = [...root.querySelectorAll(marker)];
    const notifications = [...document.querySelectorAll('[role="alert"],[data-testid*="toast"],[class*="Toast_content"]')]
      .filter(el => /失败|错误|未成功|有误|超出|没有权限|error|failed|invalid/iu.test(clean(el.textContent)));
    const owners = entries.map(({ input, field }) => ({
      input, holder: holderFor(input) || input, key: field.key, label: field.label, kind: field.kind,
      ...(field.skuGroup != null && { rowLabels: field.rowLabels }),
    }));
    // The dropdown adapter reads these controls separately. Use only unique platform attribute IDs to associate their errors.
    for (const holder of root.querySelectorAll('[id^="productProperties"]')) {
      if (!/^productProperties\[\d+\]$/u.test(holder.id) || document.querySelectorAll(`[id="${holder.id}"]`).length !== 1) continue;
      const candidates = [...holder.querySelectorAll("input")].filter(input => visible(input) && input.closest(csselect));
      if (candidates.length === 1 && !owners.some(owner => owner.key === holder.id)) {
        owners.push({ input: candidates[0], holder, key: holder.id, label: nearby(candidates[0]), kind: "select" });
      }
    }
    const uploadLabels = { main: "商品轮播图", detail: "详情图", "size-chart": "尺码图", variant: "规格图" };
    for (const upload of media) {
      const holder = document.getElementById(upload.key);
      if (holder && root.contains(holder)) {
        const label = upload.variant ? `${upload.variant}规格图` : uploadLabels[upload.role];
        owners.push({ holder, key: upload.key, label, kind: "upload", rowLabels: upload.rowLabels });
      }
    }
    const within = node => node.closest('td,[role="cell"]') || node.closest(formItem);
    const scopes = new Map();
    for (const owner of owners) {
      owner.scope = within(owner.input || owner.holder) || owner.holder;
      owner.references = [owner.input?.getAttribute("aria-describedby"), owner.input?.getAttribute("aria-errormessage")]
        .filter(Boolean).flatMap(value => value.split(/\s+/u));
      const list = scopes.get(owner.scope) || [];
      list.push(owner);
      scopes.set(owner.scope, list);
    }
    const only = options => options.length === 1 ? options[0] : null;
    const ownerFor = error => {
      const direct = owners.filter(owner => owner.input === error || error.id && owner.references.includes(error.id));
      if (direct.length) return only(direct);
      if (!root.contains(error)) return null;
      const contained = owners.filter(({ holder }) => holder.contains(error));
      if (contained.length) return only(contained);
      return only(scopes.get(within(error)) || []);
    };
    const scopedMessage = "当前控件校验未通过";
    const findings = [];
    function add(owner, message) {
      if (!message) return;
      findings.push({
        ...(owner && { key: owner.key, ...(owner.label && { label: translated(owner.label) }), kind: owner.kind,
          ...(owner.rowLabels?.length && { rowLabels: owner.rowLabels }) }),
        message,
      });
    }
    for (const error of new Set([...errors, ...notifications])) {
      if (!visible(error)) continue;
      const owner = ownerFor(error);
      const controlStatus = error.matches('[data-status="error"]');
      const errorReferences = owner?.input?.getAttribute("aria-errormessage")?.split(/\s+/u) || [];
      const detail = owner && (owner.input === error || owner.holder === error || controlStatus) &&
        owner.references.map(id => document.getElementById(id)).filter(el => visible(el) && root.contains(el))
          .filter(el => el.matches(marker) || errorReferences.includes(el.id) || wording.test(clean(el.textContent)))
          .map(el => clean(el.textContent, 160)).find(Boolean);
      add(owner, detail || (!controlStatus && !error.matches(control) ? clean(error.textContent, 160) : "") ||
        clean(error.getAttribute("aria-label"), 160) || (owner ? scopedMessage : nearby(error)));
    }

    const styles = new Map();
    const style = node => {
      if (!styles.has(node)) styles.set(node, getComputedStyle(node));
      return styles.get(node);
    };
    const red = color => {
      const [r = 0, g = r, b = r, opacity = 1] = color?.match(/\d+(?:\.\d+)?/gu)?.map(Number) || [];
      return opacity > 0 && r >= 150 && r > g + 65 && r > b + 65;
    };
    const foreign = labels + ',[role="listbox"],[role="option"],[role="tooltip"]';
    for (const area of scopes.keys()) {
      for (const node of area.querySelectorAll("p,small,span,div")) {
        if (node.matches(marker) || node.closest(foreign)) continue;
        const text = clean([...node.childNodes].filter(child => child.nodeType === 3).map(child => child.nodeValue).join(" "), 160);
        if (!wording.test(text)) continue;
        const owner = ownerFor(node);
        if (owner && visible(node) && red(style(node).color)) add(owner, text);
      }
    }
    for (const owner of owners) {
      const input = owner.input;
      if (input?.value && input.willValidate && !input.validity.valid) {
        add(owner, clean(input.validationMessage, 160) || scopedMessage);
      }
      const singleField = scopes.get(owner.scope).length === 1;
      for (let node = input || owner.holder; node && owner.scope.contains(node); node = node.parentElement) {
        if ((!singleField && !owner.holder.contains(node)) || node.contains(document.activeElement)) continue;
        const computed = style(node);
        if (["Top", "Right", "Bottom", "Left"].some(side => red(computed[`border${side}Color`]) &&
            !["none", "hidden"].includes(computed[`border${side}Style`]) &&
            Number.parseFloat(computed[`border${side}Width`]) > 0)) {
          add(owner, scopedMessage);
          break;
        }
      }
    }
    const described = new Set(findings.filter(row => row.key && row.message !== scopedMessage).map(row => row.key));
    const distinct = new Map(findings.filter(row => row.message !== scopedMessage || !described.has(row.key))
      .map(row => [JSON.stringify([row.key, row.message]), row]));
    return [...distinct.values()].slice(0, 35);
  }

  function uploads() {
    const list = [];
    for (const area of root.querySelectorAll('[id="noCostumeCarouselImgsI18n.common"],[id$=".previewImgsI18n.common"],[id$=".carouselImgsI18n.common"]')) {
      const main = area.id === "noCostumeCarouselImgsI18n.common";
      const sku = /^productSkuMap\.[\w-]*\.previewImgsI18n\.common$/u.test(area.id);
      const skc = /^productSkcList\[(\d{1,3})\]\.carouselImgsI18n\.common$/u.exec(area.id);
      if ((!main && !sku && !skc) || !visible(area)) continue;
      const hasTrigger = Boolean(area.querySelector('[class^="upload-trigger_wrap__"]'));
      // A filled one-image SKU slot replaces its upload trigger with the actual sortable preview.
      if (!hasTrigger && !sku) continue;
      const images = [...area.querySelectorAll('img[src]')].flatMap(node => {
        if (!visible(node) || node.closest('[aria-busy="true"],[class*="uploading" i]') ||
            node.matches('[class*="placeholder" i],[class*="icon" i]') || !/^https?:\/\//iu.test(node.src)) return [];
        const url = new URL(node.currentSrc || node.src);
        const isSellerPhoto = url.protocol === "https:" && /(?:^|\.)kwcdn\.com$/iu.test(url.hostname) &&
          (/^\/product\//u.test(url.pathname) || /\/\d{2,4}x(?:\d{2,4})?$/u.test(url.pathname));
        if (!hasTrigger) {
          const preview = node.closest('[class*="preview-image_itemProduct__"]');
          const sortable = node.closest(".beast-sortable-item");
          if (!isSellerPhoto || !node.matches('[class*="preview-image_img__"]') ||
              !area.contains(preview) || !area.contains(sortable)) return [];
        }
        if (node.closest('[class^="upload-trigger_wrap__"]') && !((main || sku) && isSellerPhoto)) return [];
        return [url.origin + url.pathname];
      });
      const markers = images.length;
      if (!hasTrigger && markers !== 1) continue;
      if (main) {
        list.push({ key: area.id, role: "main", mode: "material", multiple: true, markers, images, minimum: 3 });
      } else if (sku) {
        list.push({ key: area.id, role: "variant", mode: "material", multiple: true, markers, images, filledReadbackOnly: !hasTrigger, rowLabels: rowLabelSet(area) });
      } else {
        const color = document.getElementById(`productSkcList[${skc[1]}].mainSpec[0]`);
        const input = color?.querySelector('input[data-testid="beast-core-input-htmlInput"]');
        // The custom color selector renders committed colors as its input placeholder.
        const prompt = clean(input?.placeholder);
        const saved = prompt && !/^(?:选择或自定义颜色|请选择颜色|请选择|请输入)$/u.test(prompt) &&
          (!input.value || clean(input.value) === prompt) ? prompt : "";
        const legacy = color && !color.querySelector('[class*="colour-spec-select_colorSpecSelect__"]')
          ? color.querySelector('input[placeholder="选择或自定义颜色"]')?.value : "";
        const variant = clean(color?.querySelector('[class*="ST_selectValueSingle_"]')?.textContent || saved || legacy);
        if (variant) list.push({ key: area.id, role: "variant", mode: "material", multiple: true, markers, images, variant, minimum: 3 });
      }
    }
    for (const input of root.querySelectorAll('input[type="file"]')) {
      if (input.disabled || input.closest('[aria-disabled="true"]') || input.accept && !/image|png|jpe?g|webp/iu.test(input.accept)) continue;
      let section = null;
      let uploadRole = "";
      for (let node = input.parentElement, depth = 0; node && node !== root && depth < 7; node = node.parentElement, depth++) {
        const id = node.id;
        const prompt = clean(node.textContent, 210);
        const label = translated(prompt);
        if (/sizeChart|sizeTable|尺码图|尺码表/u.test(id) || /^(?:尺码图|尺码表图片)/u.test(label)) uploadRole = "size-chart";
        else if (/productSkcList|sku.*image/iu.test(id)) uploadRole = "variant";
        else if (/detail.*(?:image|pic)|details.*album/iu.test(id) || /^(?:商品)?详情图/u.test(label)) uploadRole = "detail";
        else if (/(?:album|image|pic)/iu.test(id) || /^(?:商品主图|商品图片|轮播图|素材图片|商品轮播图|正面图)/u.test(label)) uploadRole = "main";
        if (uploadRole && visible(node)) { section = node; break; }
      }
      if (!section || !uploadRole) continue;
      let selector = "";
      if (isStable(input.id) && document.getElementById(input.id) === input) selector = `[id="${input.id}"][type="file"]`;
      else if (isStable(section.id) && document.getElementById(section.id) === section &&
          section.querySelectorAll('input[type="file"]').length === 1) {
        selector = `[id="${section.id}"] input[type="file"]`;
      } else {
        const steps = [];
        for (let node = input; node && node !== root; node = node.parentElement) {
          steps.unshift(`${node.localName}:nth-child(${[...node.parentElement.children].indexOf(node) + 1})`);
        }
        selector = `#page_container_id > ${steps.join(" > ")}[type="file"]`;
      }
      if (document.querySelectorAll(selector).length !== 1 || document.querySelector(selector) !== input) continue;
      const owner = uploadRole === "variant" ? section.id.match(/^productSkcList\[(\d+)\]/u)?.[1] : undefined;
      const spec = owner != null ? document.getElementById(`productSkcList[${owner}].mainSpec[0]`) : null;
      const match = clean(spec?.querySelector("input")?.value || spec?.querySelector('[class*="ST_selectValueSingle_"]')?.textContent);
      const markers = [...section.querySelectorAll('img')]
        .filter(el => visible(el) && !el.closest('button,[role="button"]') &&
          !el.matches('[class*="icon" i]') && !el.closest('[aria-busy="true"],[class*="uploading" i]') &&
          !/^data:image\/svg\+xml/iu.test(el.getAttribute("src") || "")).length;
      const ruleText = clean(section.textContent, 400);
      const minimum = uploadRole === "main" ? Number(/(?:至少|最少|(?:^|[^\d]))\s*(\d{1,2})\s*(?:至|[-~–—～]|张图|张图片)/u.exec(ruleText)?.[1]) || undefined : undefined;
      if (list.some(item => item.key === section.id)) continue;
      list.push({ role: uploadRole, key: section.id || selector, selector, multiple: input.multiple, accept: input.accept,
        selectedFiles: input.files?.length || 0, markers, ...(minimum && { minimum }), ...(match && { variant: match }) });
    }
    return list;
  }

  if (kind === "inspect") {
    const entries = fields();
    const counts = new Map();
    for (const { field: { key } } of entries) counts.set(key, (counts.get(key) || 0) + 1);
    const uniqueFields = entries.filter(({ field }) => counts.get(field.key) === 1);
    const list = uniqueFields.map(({ field }) => field);
    // Account for visible red-star native attributes even when unusual markup prevents safe binding.
    const covered = new Set(uniqueFields.map(entry => entry.input));
    const unsupported = [];
    let compositionRequired = false;
    let liningCompositionRequired = false;
    const items = new Set([...root.querySelectorAll(markerSelector)].map(marker => marker.closest(propertyItem)).filter(Boolean));
    for (const item of items) {
      if (!signedRequired(item)) continue;
      const names = propertyLabel(item);
      if (item.querySelector("table") && (names.some(name => /^成分(?:\s*Composition)?$/iu.test(name)) ||
          !names.length && item.id === "productProperties[15]")) {
        compositionRequired = true;
        continue;
      }
      if (item.querySelector("table") && (names.some(name => /^里衬成分(?:\s*Lining Ingredients)?$/iu.test(name)) ||
          !names.length && item.id === "productProperties[6547]")) {
        liningCompositionRequired = true;
        continue;
      }
      const unbound = nativeInputs(item).filter(input => !covered.has(input));
      if (!unbound.length) continue;
      unsupported.push({ label: names.length === 1 ? names[0] : "未识别的必填商品属性", kind: "attribute",
        required: true, valuePresent: unbound.some(input => input.value === "") ? false : null });
    }
    const rows = new Map();
    for (const { input, field } of uniqueFields) {
      if (!field.skuGroup || !/^(?:siteSupplierPriceMap\.[\w-]+|stock|quantity)$/u.test(field.skuMember) ||
          !visible(input.closest('tbody tr,[role="row"]'))) continue;
      const prior = rows.get(field.skuGroup) || [];
      rows.set(field.skuGroup, [...new Set([...prior, ...field.rowLabels])]);
    }
    const skuRows = rows.size ? [...rows].map(([id, labels]) => ({ id, labels })) : null;
    const hasApparelSizes = [...root.querySelectorAll('button,[role="button"]')].some(button =>
      visible(button) && /^\+?\s*添加尺码表$/u.test(clean(button.textContent)));
    const media = uploads();
    const findings = validation(uniqueFields, media);
    return { ok: true, fields: list.slice(0, 400), unsupported, compositionRequired, liningCompositionRequired, skuRows, uploads: media, validation: findings,
      issues: [...new Set(findings.map(finding => finding.message))], hasApparelSizes,
      truncated: list.length > 400 };
  }
  if (kind === "upload-target") {
    const matches = uploads().filter(item => item.role === role && item.key === key && (identifier == null || item.variant === identifier));
    if (matches.length !== 1) return fail("UPLOAD_CONTROL_MISSING", "没有唯一匹配的图片上传控件。");
    const match = matches[0];
    if (expectedCount > 1 && !match.multiple) return fail("UPLOAD_CONTROL_SINGLE", "此控件每次只接收一张图片。");
    return { ok: true, ...match };
  }
  if (kind === "add-parent-spec") {
    const buttons = [...root.querySelectorAll('button,[role="button"]')].filter(el => visible(el) &&
      !el.matches('[disabled],[aria-disabled="true"]') && /^添加父规格\s*2$/u.test(clean(el.textContent)));
    if (buttons.length !== 1) return fail("SPEC_ADD_MISSING", "未找到可用的添加父规格 2 按钮。");
    buttons[0].click();
    return { ok: true, status: "opened" };
  }
  if (kind !== "write") return fail("UNSUPPORTED_ACTION", "不支持此编辑动作。");
  const entry = getField(key);
  if (!entry) return fail("FIELD_MISSING", "不能在当前商品页唯一定位字段。");
  const { input, field } = entry;
  const defaultOutcome = { key, label: field.label };
  let wanted;
  if (field.kind === "checkbox" || field.kind === "radio") {
    if (typeof value !== "boolean" || field.kind === "radio" && !value) return fail("VALUE_INVALID", "选项需要明确的布尔值。");
    wanted = value;
  } else {
    if (typeof value !== "string" && typeof value !== "number") return fail("VALUE_INVALID", "字段需要文本或数字。");
    wanted = String(value);
    if (field.kind === "select") {
      const matches = field.options.filter(option => translated(option.label) === translated(wanted) || option.value === wanted);
      if (matches.length !== 1) return fail("OPTION_MISSING", "下拉列表没有唯一匹配的可选项。");
      wanted = matches[0].value;
    }
    if ((field.required && !wanted.trim()) || field.maxLength != null && wanted.length > field.maxLength ||
        field.min != null && (!Number.isFinite(Number(wanted)) || Number(wanted) < field.min) ||
        field.max != null && (!Number.isFinite(Number(wanted)) || Number(wanted) > field.max)) {
      return fail("VALUE_INVALID", `「${field.label}」超出平台校验范围。`);
    }
  }
  const titleComparable = text => text.toLowerCase();
  const sameValue = actual => actual === wanted || key === "productEnName" &&
    typeof actual === "string" && typeof wanted === "string" && titleComparable(actual) === titleComparable(wanted);
  if (sameValue(field.value)) return { ok: true, status: "unchanged", ...defaultOutcome };
  if (!ready()) return fail("PAGE_CHANGED", "当前商品或弹窗已变化。");
  if (typeof wanted === "boolean") input.click();
  else {
    if (input.isContentEditable) input.textContent = wanted;
    else {
      const prototype = input.localName === "textarea" ? HTMLTextAreaElement.prototype :
        input.localName === "select" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")?.set.call(input, wanted);
    }
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    if (input.isConnected && ready()) input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await new Promise(resolve => setTimeout(resolve, 35));
  if (!scope() || blocked()) return fail("PAGE_CHANGED", "写入后页面发生变化，请检查结果。");
  if (key.startsWith("temu-parcel:")) parcelBindings = undefined;
  const readback = getField(key);
  if (!readback || !sameValue(readback.field.value) || readback.input.getAttribute("aria-invalid") === "true" ||
      readback?.input.validity?.valid === false) return fail("READBACK_MISMATCH", `「${field.label}」的填写结果未能核对。`);
  return { ok: true, status: "filled", ...defaultOutcome };
}
