// Browser-side commands for selecting the scope of Temu's official Excel template.
// The upload and final import controls are deliberately outside this operation.
export function operateTemuCampaignExcel({ expectedUrl, expectedAccount, action = "inspect", type, site, sites, expectedTotal,
  expectedPage, size, spuIds, expectedSelectedBefore, expectedSelectedCount, expectedTypes, exportScope } = {}) {
  const failure = (code, reason) => ({ ok: false, code, reason });
  const currentPageMatches = () => window.top === window && location.href === expectedUrl &&
    location.origin === "https://agentseller.temu.com" && /^\/activity\/marketing-activity\/?$/u.test(location.pathname);
  if (!currentPageMatches()) return failure("page-changed", "Temu 营销活动页面已变化。");
  const text = node => String(node?.innerText ?? node?.textContent ?? "").replace(/\s+/gu, " ").trim();
  let templateBehindPicker;
  const rendered = node => node.isConnected && node.getClientRects().length &&
    !node.closest('[hidden]') && getComputedStyle(node).visibility !== "hidden";
  const visible = node => {
    const concealed = node.closest('[aria-hidden=true],[inert]');
    return rendered(node) && (!concealed || templateBehindPicker?.contains(node) && concealed.contains(templateBehindPicker));
  };
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const exact = (root, label, selector = "button,[role=button],a,span") => all(selector, root)
    .filter(node => text(node) === label && (node.tagName !== 'SPAN' || node.matches('[role=button]') ||
      !node.closest('button,[role=button],a') && getComputedStyle(node).cursor === 'pointer'));
  const unique = rows => rows.length === 1 ? rows[0] : null;
  const enabled = node => node && !node.closest('[disabled],[aria-disabled=true]') && !node.disabled;
  const click = node => {
    const href = node?.closest('a[href]')?.getAttribute('href');
    if (!enabled(node) || node.matches('[type=submit],[type=reset]') || href && !/^(?:#|javascript:\s*(?:void\(0\))?\s*;?)$/iu.test(href) ||
        node.form && node.tagName === 'BUTTON' && node.type !== 'button')
      return failure("control-uncertain", "未能唯一核实本步骤的操作控件。");
    node.click();
    return { ok: true };
  };
  const normalize = value => String(value || "").normalize("NFKC").trim();
  const normalizeSite = value => normalize(value).replace(/\s*(?:站点|站)$/u, "");
  const siteLabelPattern = /^(?:[\p{Script=Han}]{2,20}(?:站点|站)|欧盟地区(?:\+英国)?|全球)$/u;
  const currentIdentities = () => new Set(all('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
      .map(node => normalize(text(node))).filter(Boolean));
  const currentAccountMatches = () => {
    const identities = currentIdentities();
    return expectedAccount && identities.size === 1 && identities.has(normalize(expectedAccount));
  };
  if (action === "inspect-entry" && !currentIdentities().size)
    return failure("seller-loading", "正在等待店铺身份。");
  if (!currentAccountMatches())
    return failure("shop-changed", "当前 Temu 店铺与活动任务不一致。");
  const exportGuardKey = Symbol.for("pagelens.temu.nativeTemplateExport.v1");
  if (action === "release-template-export") {
    const proof = window[exportGuardKey];
    if (proof && proof.nonce === exportScope?.nonce) {
      proof.stop();
      delete window[exportGuardKey];
    }
    return { ok: true };
  }

  const drawerSelector = '[role=dialog],[aria-modal=true],[data-testid=beast-core-drawer],[class*="DRW_content_"],'+
    '[data-testid=beast-core-modal-container],[class*="MDL_inner_"]';
  const drawers = all(drawerSelector);
  const templateStructure = node => /下载导入模板/u.test(text(node)) && /生成模板/u.test(text(node)) && /开始导入/u.test(text(node));
  const innermost = nodes => nodes.filter(node => !nodes.some(other => node !== other && node.contains(other)));
  let template = unique(innermost(drawers.filter(templateStructure)));
  const campaignTypes = ["清仓甩卖", "限时秒杀", "官方大促", "额外降价超级万人团", "专题活动"];
  const beastLabel = 'label[data-testid="beast-core-checkbox"]';
  const checkSelector = `input[type=checkbox],[role=checkbox],${beastLabel}`;
  const checkName = value => normalize(value).replace(/[\u200B\u2060\uFEFF]/gu, '').trim();
  const checked = node => Boolean(node && (node.checked || node.getAttribute("aria-checked") === "true" ||
    node.getAttribute("data-checked") === "true" || node.querySelector('input[type=checkbox]')?.checked));
  const labelNodes = (node) => [...new Set([...(node.labels || []), node.closest('label')])].filter(node => node && visible(node));
  const checkboxNodes = (scope) => [...scope.querySelectorAll(checkSelector)].filter(node => {
    const widget = node.closest(beastLabel);
    if (widget && widget !== node && scope.contains(widget) && visible(widget)) return false;
    return visible(node) || labelNodes(node).length || visible(node.closest('[data-testid*="checkbox"],[class*="CHK_"]') || node);
  });
  function checkbox(scope, label) {
    if (!scope) return null;
    const knownLabels = all(beastLabel, scope).filter(node => checkName(text(node)) === label || checkName(node.getAttribute('aria-label')) === label);
    if (knownLabels.length === 1) return knownLabels[0];
    const inputs = checkboxNodes(scope);
    const named = inputs.filter(node => [text(node), node.getAttribute("aria-label"), ...labelNodes(node).map(text)].map(checkName).includes(label));
    const direct = unique(named.filter(node => !named.some(inner => node !== inner && node.contains(inner))));
    if (direct) return direct;
    const matches = new Set();
    const native = [...scope.querySelectorAll('input[type=checkbox]')];
    for (const display of all('label,span,div,p', scope).filter(node => checkName(text(node)) === label &&
      ![...node.children].some(child => checkName(text(child)) === label))) {
      for (let parent = display, depth = 0; parent && parent !== scope && depth < 6; parent = parent.parentElement, depth++) {
        if (checkName(text(parent)) !== label) break;
        const nativeControls = native.filter(node => parent.contains(node));
        const containedLabels = all(beastLabel, parent);
        const contained = containedLabels.length ? containedLabels : nativeControls.length ? nativeControls : inputs.filter(node => parent.contains(node));
        if (contained.length === 1) { matches.add(contained[0]); break; }
      }
    }
    return unique([...matches]);
  }
  function clickCheckbox(node, label) {
    if (!enabled(node)) return click(null);
    const match = unique(labelNodes(node).filter(element => text(element) === label));
    if (match) return click(match);
    for (let wrapper = node.parentElement, depth = 0; wrapper && depth < 6; wrapper = wrapper.parentElement, depth++) {
      const value = text(wrapper);
      if (value && value !== label) break;
      if (value === label && visible(wrapper) && wrapper.matches('[role=checkbox],[data-testid*="checkbox"],[class*="CHK_"]') &&
          getComputedStyle(wrapper).cursor === 'pointer') return click(wrapper);
    }
    return click(node);
  }
  const pickerInput = 'input[placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开"],textarea[placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开"]';
  const sampleText = 'h2,h3,label,span,div,p,li,small,strong,dt,dd';
  const pickerHeading = "选择您要报名活动的商品";
  const hasPickerHeading = node => all(sampleText, node).some(child => text(child) === pickerHeading);
  function pickerStructure(node) {
    return node !== template && !templateStructure(node) && (hasPickerHeading(node) || /提供可报名的商品/u.test(text(node))) &&
      (all(pickerInput, node).length === 1 || /SPU\s*ID|(?:暂无|没有)(?:可报名|可选|符合要求的)?商品/u.test(text(node))) &&
      exact(node, "确认").length === 1;
  }
  const pickerCandidates = drawers.filter(pickerStructure);
  const pickerHint = /选择您要报名活动的商品|提供可报名的商品/u.test(text(document.body));
  if (!pickerCandidates.length && pickerHint) {
    const candidateNodes = new Set();
    for (const label of all(sampleText).filter(node => (text(node) === pickerHeading || /提供可报名的商品/u.test(text(node))) &&
      text(node).length <= 100 && ![...node.children].some(child => text(child) === pickerHeading || /提供可报名的商品/u.test(text(child))))) {
      for (let parent = label.parentElement, depth = 0; parent && parent !== document.body && depth < 8;
        parent = parent.parentElement, depth++) {
        if (templateStructure(parent)) break;
        if (pickerStructure(parent)) { candidateNodes.add(parent); break; }
      }
    }
    pickerCandidates.push(...candidateNodes);
  }
  const picker = unique(innermost(pickerCandidates));
  const pickerHeadingVisible = pickerHint && all(sampleText).some(node => text(node) === pickerHeading);
  if (!template && picker) {
    const retained = [...document.querySelectorAll(drawerSelector)].filter(node => rendered(node) && templateStructure(node));
    templateBehindPicker = template = unique(innermost(retained));
  }

  if (action === "open" || action === "inspect-entry") {
    if (template) return { ok: true, ...(action === "inspect-entry" && { ready: true, drawerOpen: true }) };
    const open = unique(exact(document, "批量报名活动").filter(node => {
      for (let parent = node.parentElement, depth = 0; parent && depth < 5; parent = parent.parentElement, depth++) {
        const description = text(parent).replace(/\s+/gu, "");
        if (description.length > 350) break;
        if (description.includes("批量Excel报名") && description.includes("在Excel模板中填入活动及商品信息批量报名")) return true;
      }
      return false;
    }));
    if (action === "inspect-entry") return enabled(open) ? { ok: true, ready: true, drawerOpen: false } :
      failure("entry-loading", "正在等待批量 Excel 报名入口。");
    return click(open);
  }
  if (!template) return action === "inspect" ? { ok: true, stage: "catalog", diagnostic: {
    templateReady: false, chooserCandidates: Math.min(20, pickerCandidates.length), chooserReady: Boolean(picker),
  } }
    : failure("template-closed", "请先打开批量 Excel 报名模板。");

  const typeFields = new Set();
  for (const title of all('label,span,div,p', template).filter(node => /^\*?\s*报名活动类型$/u.test(text(node)))) {
    for (let field = title.parentElement, depth = 0; field && field !== template && depth < 6; field = field.parentElement, depth++) {
      const value = text(field);
      if (value.includes('选择活动站点') || value.includes('报名活动商品')) break;
      if (campaignTypes.filter(label => value.includes(label)).length >= 2) { typeFields.add(field); break; }
    }
  }
  const typeField = unique([...typeFields]);
  const readSelectedTypes = () => campaignTypes.filter(label => checked(checkbox(
    typeField?.isConnected ? typeField : template, label)));
  const selectedTypes = readSelectedTypes();
  const siteSelector = '[role=combobox],[data-testid=beast-core-select-header],[data-testid=beast-core-select-htmlInput]';
  const siteFields = new Set();
  for (const label of all("label,div,span,p", template).filter(node => /^\*?\s*选择活动站点$/u.test(text(node)))) {
    for (let parent = label.parentElement, depth = 0; parent && parent !== template && depth < 5; parent = parent.parentElement, depth++) {
      const controls = all(siteSelector, parent);
      if (text(parent).length > 140 || text(parent).includes("选择商品")) break;
      if (controls.some(node => !controls.some(other => other !== node && other.contains(node)))) {
        siteFields.add(parent);
        break;
      }
    }
  }
  let siteField = unique([...siteFields]);
  if (!siteFields.size && /选择活动站点/u.test(text(template))) {
    const controls = all(siteSelector, template).filter(node => !picker?.contains(node));
    const single = unique(controls.filter(node => !controls.some(parent => parent !== node && parent.contains(node))));
    if (single) siteField = single.parentElement;
  }
  const readSiteControl = () => {
    const controls = siteField ? all(siteSelector, siteField) : [];
    return unique(controls.filter(node => !controls.some(other => other !== node && other.contains(node))));
  };
  const siteControl = readSiteControl();
  const siteOption = '[role=option],[data-testid=beast-core-select-option],[class*="ST_option_"]';
  const siteLabelsFrom = values => [...new Set(values.flatMap(label => normalize(label).split(/[、,]/u))
    .map(normalize).filter(label => siteLabelPattern.test(label)))];
  const readSelectedSites = control => {
    const visibleSites = siteField ? all('span,[title],[data-testid*="select-value"]', siteField)
      .filter(node => !node.closest(`[role=listbox],${siteOption}`))
      .flatMap(node => [text(node), node.getAttribute('title')]) : [];
    const chips = siteLabelsFrom(visibleSites);
    return chips.length ? chips : siteLabelsFrom([control?.querySelector("input")?.value, control?.value, text(control)]);
  };
  const selectedSites = readSelectedSites(siteControl);
  const selectedSite = unique(selectedSites) || "";
  const requestedSites = new Set((Array.isArray(sites) ? sites : site ? [site] : []).map(normalizeSite));
  const actualSites = new Set(selectedSites.map(normalizeSite));
  const siteConfirmed = requestedSites.size > 0 && actualSites.size === requestedSites.size &&
    [...requestedSites].every(label => actualSites.has(label));
  const readSiteOptions = control => {
    const menuId = control?.getAttribute("aria-controls") || control?.querySelector("[aria-controls]")?.getAttribute("aria-controls");
    const linked = menuId && document.getElementById(menuId);
    const nodes = menuId ? linked ? all(siteOption, linked) : [] : all(siteOption);
    const labels = new Map();
    const wrappers = new Set();
    for (const node of nodes) {
      if (!enabled(node)) continue;
      const label = normalize(text(node));
      if (siteLabelPattern.test(label)) labels.set(node, [normalizeSite(label), label]);
    }
    for (const [node, [key]] of labels) {
      for (let ancestor = node.parentElement; ancestor && ancestor !== linked; ancestor = ancestor.parentElement) {
        if (labels.get(ancestor)?.[0] === key) wrappers.add(ancestor);
      }
    }
    const exactOptions = new Map();
    for (const [node, [key, label]] of labels) {
      if (!wrappers.has(node)) exactOptions.set(key, exactOptions.has(key) ? null : { label, node });
    }
    return exactOptions;
  };
  const isSiteMenuOpen = (control, options) => Boolean(control &&
    (control.getAttribute('aria-expanded') === 'true' || [...options.values()].some(Boolean)));
  let options;
  const siteOptions = () => options ??= readSiteOptions(siteControl);
  const siteMenuOpen = Boolean(!picker && siteControl &&
    (siteControl.getAttribute('aria-expanded') === 'true' || isSiteMenuOpen(siteControl, siteOptions())));
  if (action === "open-sites") return picker || pickerHeadingVisible ? failure("product-picker-open", "请先结束商品选择。") :
    siteMenuOpen ? { ok: true } : click(siteControl);
  if (action === "read-sites") {
    if (!siteControl || picker || pickerHeadingVisible || !selectedTypes.length)
      return failure("scope-unverified", "未核实活动类型和站点选择器。");
    return { ok: true, selectedSite, selectedSites,
      options: [...siteOptions().values()].flatMap(option => option?.label || []).slice(0, 64) };
  }
  if (action === "choose-site") {
    if (picker || pickerHeadingVisible || typeof site !== "string" || !site || site.length > 50)
      return failure("invalid-site", "请选择已核实的活动站点。");
    if (actualSites.has(normalizeSite(site))) return { ok: true };
    return click(siteOptions().get(normalizeSite(site))?.node);
  }
  if (action === "choose-sites") {
    const matchesTypes = values => Array.isArray(expectedTypes) && expectedTypes.length === values.length && values.length > 0 &&
      new Set(expectedTypes).size === values.length && expectedTypes.every(label => values.includes(label));
    if (picker || pickerHeadingVisible || !siteControl || !Array.isArray(sites) || !sites.length || sites.length > 64 ||
        requestedSites.size !== sites.length || sites.some(label => typeof label !== "string" || !siteLabelPattern.test(normalize(label))) ||
        !matchesTypes(selectedTypes))
      return failure("site-scope-unverified", "未核实本轮活动类型和经营站点。");
    const waitForUpdate = () => new Promise(resolve => {
      const done = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
      const observer = new MutationObserver(done);
      const timer = setTimeout(done, 65);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    });
    return (async () => {
      const deadline = Date.now() + 8000;
      let readback = actualSites;
      let pendingSite;
      let openedAtCount;
      while (Date.now() < deadline) {
        if (!currentPageMatches() || !currentAccountMatches() || !visible(template) || all(pickerInput).length ||
            !matchesTypes(readSelectedTypes()))
          return failure("site-scope-changed", "选择站点时，Temu 店铺、页面或活动类型发生变化。");
        const control = readSiteControl();
        if (!control) return failure("site-scope-changed", "Temu 活动站点下拉框发生变化。");
        const selectedSites = readSelectedSites(control);
        const actual = new Set(selectedSites.map(normalizeSite));
        if ([...readback].some(label => !actual.has(label)) || [...actual].some(label => !requestedSites.has(label)) ||
            actual.size > readback.size + (pendingSite ? 1 : 0) ||
            actual.size > readback.size && !actual.has(pendingSite))
          return failure("site-selection-changed", "当前已选站点与任务范围不一致。");
        if (pendingSite && !actual.has(pendingSite)) { await waitForUpdate(); continue; }
        pendingSite = undefined;
        readback = actual;
        const available = readSiteOptions(control);
        const open = isSiteMenuOpen(control, available);
        if (actual.size === requestedSites.size)
          return { ok: true, selectedSites, selectedTypes, siteMenuOpen: open };
        const missing = [...requestedSites].filter(label => !actual.has(label));
        if (missing.every(label => available.get(label))) {
          const [next] = missing;
          const outcome = click(available.get(next)?.node);
          if (!outcome.ok) return outcome;
          pendingSite = next;
          continue;
        }
        if (!open && openedAtCount !== actual.size) {
          const outcome = click(control);
          if (!outcome.ok) return outcome;
          openedAtCount = actual.size;
          continue;
        }
        await waitForUpdate();
      }
      return failure("site-selection-timeout", "未能回读全部选定的活动站点。");
    })();
  }
  const productLabel = all('label,div,span,p', template).filter(node => /^\*?\s*报名活动商品$/u.test(text(node)) &&
    ![...node.children].some(child => /^\*?\s*报名活动商品$/u.test(text(child))));
  const productFields = new Set();
  for (const label of productLabel) {
    for (let parent = label.parentElement, depth = 0; parent && parent !== template && depth < 6; parent = parent.parentElement, depth++) {
      if (text(parent).includes('生成模板') || text(parent).includes('选择活动站点')) break;
      if (unique(exact(parent, "选择商品")) || unique(exact(parent, "修改"))) { productFields.add(parent); break; }
    }
  }
  const productField = unique([...productFields]);
  const productsControl = productField && (unique(exact(productField, "选择商品")) || unique(exact(productField, "修改")));
  let templateProductCount = null;
  if (productField && text(productField).includes('已选商品')) {
    for (const label of all('label,span,div,p', productField).filter(node => /^\*?\s*已选商品$/u.test(text(node)))) {
      for (let group = label.parentElement, depth = 0; group && productField.contains(group) && depth < 4;
        group = group.parentElement, depth++) {
        const counts = [...new Set(all('span,div,p', group).map(text)
          .filter(value => /^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(value))
          .map(value => Number(value.replaceAll(',', ''))))];
        if (counts.length === 1) { templateProductCount = counts[0]; break; }
      }
    }
  }
  const selectAll = picker && checkbox(picker, "全选");
  const selectedText = /^已选择\s*[（(]\s*([\d,]+)\s*[)）]$/u;
  const selectedMarker = picker && unique(innermost(all(sampleText, picker).filter(node => selectedText.test(text(node)))));
  const productCards = new Map();
  let renderedProductCards = 0;
  if (picker) {
    const identity = /(?:^|\b)SPU\s*ID\s*[:：]?\s*([1-9]\d{0,23})(?!\d)/iu;
    const stationName = String.raw`(?:欧盟地区(?:\+英国)?|全球|[\p{Script=Han}]{2,20}?站点?)`;
    const marketList = new RegExp(String.raw`经营站点\s*[:：]?\s*(${stationName}(?:\s*、\s*${stationName})*)(?!\s*、)(?=\s|$)`, 'u');
    const bareMarket = /经营站点\s*[:：]?\s*([\p{Script=Han}]{2,20})(?!\s*、)(?=\s|$)/u;
    const marketOf = content => {
      const normalized = normalize(content);
      const label = (marketList.exec(normalized) || bareMarket.exec(normalized))?.[1];
      return label ? [...new Set(label.split('、').map(normalize))] : [];
    };
    const marketKey = labels => JSON.stringify(labels.map(normalizeSite).sort());
    for (const idLabel of all(sampleText, picker)) {
      const labelText = text(idLabel);
      const id = identity.exec(labelText)?.[1];
      if (!id || [...labelText.matchAll(/SPU\s*ID/giu)].length !== 1 ||
          [...idLabel.children].some(child => identity.test(text(child)))) continue;
      // In the verified chooser the selected-items rail starts after its own
      // `已选择(n)` marker. The card echoed there cannot act as a picker tile.
      const chosenRail = Boolean(selectedMarker && !idLabel.contains(selectedMarker) &&
        (selectedMarker.compareDocumentPosition(idLabel) & Node.DOCUMENT_POSITION_FOLLOWING));
      let countries = [], mark, tile;
      for (let card = idLabel, depth = 0; card && card !== picker && depth < 7;
        card = card.parentElement, depth++) {
        const content = text(card);
        if (content.length > 600 || [...content.matchAll(/SPU\s*ID/giu)].length > 1 ||
            !chosenRail && /已选择\s*[(（]\s*\d+|共有\s*\d+\s*条|每页\s*\d+\s*条/u.test(content)) break;
        const seenCountries = marketOf(content);
        if (countries.length && seenCountries.length && marketKey(countries) !== marketKey(seenCountries)) {
          countries = [];
          break;
        }
        if (!countries.length) countries = seenCountries;
        if (!countries.length) continue;
        if (chosenRail) break;
        const eligibleMarks = checkboxNodes(card).filter(node => node !== selectAll && !node.contains(selectAll) &&
          !(selectAll?.contains(node)) && !/^(?:全选|选择全部)$/u.test(checkName(text(node) || node.getAttribute('aria-label'))));
        if (eligibleMarks.length > 1) break;
        if (eligibleMarks.length === 1) { mark = eligibleMarks[0]; break; }
        // Real Temu uses an image tile that responds to its own exact SPU text
        // click, without a checkbox. Require the native selected rail to verify it.
        if (selectedMarker && all('img,[role=img]', card).length === 1 &&
            !idLabel.closest('a[href],button[type=submit],button[type=reset]') && !tile) tile = idLabel;
      }
      renderedProductCards++;
      const key = JSON.stringify([marketKey(countries), id]);
      const prior = productCards.get(key);
      const controls = prior?.controls || new Set();
      const tiles = prior?.tiles || new Set();
      if (mark) controls.add(mark);
      if (tile) tiles.add(tile);
      // Select-all/readback still works for a tile that lacks its own checkbox.
      const selected = chosenRail || (mark ? checked(mark) : checked(selectAll));
      productCards.set(key, { id, sites: countries, selected: Boolean(prior?.selected || selected), controls, tiles,
        selectedRail: Boolean(prior?.selectedRail || chosenRail), inGrid: Boolean(prior?.inGrid || !chosenRail) });
    }
  }
  const products = [...productCards.values()];
  const withinSites = product => product.sites.some(label => requestedSites.has(normalizeSite(label)));
  const counts = (pattern, scope = picker) => [...new Set((scope ? all(sampleText, scope) : [])
    .flatMap(node => pattern.exec(text(node))?.[1] || []).map(value => Number(value.replaceAll(",", ""))))];
  const selectedCount = unique(counts(selectedText));
  const selectable = product => product.controls.size === 1 || !product.controls.size && product.tiles.size === 1;
  const pageSizeValue = node => /^(20|50|100)\s*条?$/u.test(node.value || text(node));
  const pagers = picker ? all('[data-testid=beast-core-pagination],[class*="PGT_outerWrapper_"],[class*="pagination" i],[aria-label*="分页"],[role=navigation]', picker)
    .filter(node => /每页/u.test(text(node)) || all(`${siteSelector},input`, node).some(pageSizeValue)) : [];
  const pager = unique(pagers.filter(node => !pagers.some(inner => node !== inner && node.contains(inner))));
  const totalLabel = /^(?:共有?|合计)\s*([\d,]+)\s*(?:件|个|条)(?:(?:可(?:报名|选择)的?)?(?:商品|数据))?$/u;
  let total = null;
  for (let footer = pager, depth = 0; footer && footer !== picker && depth < 4; footer = footer.parentElement, depth++) {
    if (text(footer).length > 350 || /SPU\s*ID/u.test(text(footer))) break;
    const found = counts(totalLabel, footer);
    if (found.length) { total = unique(found); break; }
  }
  const loading = picker && all('[aria-busy=true],[role=progressbar],[data-testid=beast-core-spin],[class*="SPN_spinning_"]', picker).length > 0;
  const emptyMessage = /^(?:暂无|没有|当前没有)(?:符合条件的|可报名的?|可选择的?)商品[。！]?$/u;
  const explicitEmpty = Boolean(picker && selectedCount === 0 && !loading && !products.length &&
    (total === null || total === 0) && all(sampleText, picker).some(node => emptyMessage.test(text(node))));
  if (explicitEmpty) total = 0;
  const pageSizes = pager ? all(`${siteSelector},input`, pager).filter(pageSizeValue) : [];
  const pageSizeControl = unique(pageSizes.filter(node => !pageSizes.some(outer => node !== outer && outer.contains(node))));
  const pageSize = Number((pageSizeControl?.value || text(pageSizeControl) || text(pager).match(/每页\s*(20|50|100)\s*条/u)?.[1])
    ?.match(/\d+/u)?.[0]) || null;
  const currentPages = pager ? [...new Set(all('[aria-current=page],[aria-selected=true],[data-state=active],[class*="PGT_pagerItemActive_"],[class*="PGT_pagerItemSelected_"],[class*="item-active"],[class*="page-active"]', pager)
    .map(node => /^\d+$/u.test(text(node)) ? Number(text(node)) : null).filter(Boolean))] : [];
  const innermostControl = nodes => unique(nodes.filter(node => !nodes.some(inner => inner !== node && node.contains(inner))));
  const previous = pager && innermostControl(all('[data-testid=beast-core-pagination-prev],[aria-label="上一页"],[title="上一页"],'+
    '.PGT_prev,[class*="PGT_prev_"],[class*="PGT_pagerItemPrev_"]', pager));
  const firstPage = previous && (!enabled(previous) || /(?:^|[\s_-])disabled(?:$|[\s_-])/iu.test(String(previous.className)));
  const page = unique(currentPages) || (!currentPages.length && (firstPage || total != null && pageSize != null && total <= pageSize) ? 1 : null);
  if (action === "inspect") return { ok: true, stage: picker || pickerHeadingVisible ? "products" : "template", selectedTypes,
    site: selectedSite, selectedSites, templateProductCount, siteMenuOpen,
    diagnostic: { templateReady: true, chooserCandidates: Math.min(20, pickerCandidates.length), chooserReady: Boolean(picker),
      countReady: total !== null, selectionCountReady: selectedCount !== null, pagerCandidates: Math.min(20, pagers.length),
      currentPage: page, currentPageSize: pageSize, visibleProducts: Math.min(1000, products.length),
      renderedProductCards: Math.min(2000, renderedProductCards), selectedProducts: products.filter(product => product.selected).length,
      selectedCount, selectAllReady: Boolean(selectAll), selectedAll: checked(selectAll),
      explicitEmpty, loading: Boolean(loading) },
    ...(picker && { total, selectedCount, page, pageSize, explicitEmpty, selectedAll: checked(selectAll),
      products: products.map(product => ({ id: product.id, site: product.sites.join('、'), sites: product.sites,
        inGrid: product.inGrid, selected: product.selected, selectable: selectable(product) })) }) };
  if (action === "choose-type") {
    if (picker || !campaignTypes.includes(type)) return failure("campaign-type", "未核实活动类型或商品选择已打开。");
    const control = checkbox(typeField || template, type);
    if (checked(control)) return { ok: true };
    const result = clickCheckbox(control, type);
    if (result.ok) return result;
    const scope = typeField || template;
    const candidates = [...scope.querySelectorAll(checkSelector)];
    return { ...result, diagnostic: {
      typeGroups: Math.min(typeFields.size, 20), widgetLabels: Math.min(all(beastLabel, scope).length, 100),
      candidateControls: Math.min(candidates.length, 100), visibleControls: Math.min(checkboxNodes(scope).length, 100),
      exactTexts: Math.min(all('label,span,div,p', scope).filter(node => checkName(text(node)) === type).length, 100),
      targetFound: Boolean(control), targetEnabled: Boolean(enabled(control)),
    } };
  }
  if ((action === "close-sites" && siteConfirmed || action === "dismiss-sites") && selectedTypes.length) {
    if (!siteMenuOpen) return { ok: true };
    const aside = unique(productLabel.filter(node => !node.closest('button,[role=button],a')));
    if (!aside) return failure("site-popover-open", "活动站点下拉仍打开，未核实旁边的说明区域。");
    aside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    aside.click();
    return { ok: true };
  }
  if (!siteConfirmed || !selectedTypes.length) return failure("scope-unverified", "未核实模板选中的活动类型和站点。");
  if (action === "open-products") return picker || pickerHeadingVisible ? { ok: true } : click(productsControl);
  if ((action === "generate-template" || action === "regenerate-template") && !picker && !pickerHeadingVisible &&
      Number.isSafeInteger(expectedTotal) && expectedTotal > 0 && templateProductCount === expectedTotal) {
    const generate = unique(exact(template, "生成模板"));
    if (!exportScope && action === "generate-template") return click(generate);
    const mismatch = () => failure("export-selection-changed", "原模板的商品、专题或站点无法核实，已保留页面。");
    const { nonce, productIds, topics } = exportScope || {};
    if (!/^[a-f\d-]{36}$/iu.test(nonce || "") || !Array.isArray(productIds) || productIds.length !== expectedTotal ||
        productIds.some(id => typeof id !== "string" || !/^[1-9]\d{0,23}$/u.test(id)) ||
        new Set(productIds).size !== productIds.length || requestedSites.size !== 1 ||
        !Array.isArray(expectedTypes) || expectedTypes.length !== selectedTypes.length ||
        !selectedTypes.every(label => expectedTypes.includes(label)) || !Array.isArray(topics) ||
        Boolean(topics.length) !== selectedTypes.includes("专题活动") || !enabled(generate) || siteMenuOpen)
      return mismatch();
    const topicProof = topics.length ? window[Symbol.for("pagelens.temu.excelTopics.v1")] : null;
    const topicKey = topic => {
      const dates = [...String(topic?.dates || "").matchAll(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/gu)];
      return { name: normalize(topic?.topicName).replace(/\s+/gu, " "), period: dates.map(date => date.slice(1)),
        registrationOpen: topic?.registrationOpen === true };
    };
    if (topics.length && (!topicProof?.confirmed || topicProof.scopeKey !== JSON.stringify([
      location.href, normalize(expectedAccount).replace(/\s+/gu, " "), topics.map(topicKey)]))) return mismatch();
    const signature = JSON.stringify([nonce, expectedUrl, expectedAccount, [...requestedSites], selectedTypes, productIds, topics.map(topicKey)]);
    const state = window[exportGuardKey];
    const edited = [...template.querySelectorAll('input[type=file]')].some(node => node.files?.length) ||
      all('button,[role=button]').some(node => text(node) === "确认并报名活动") ||
      drawers.some(node => !node.contains(template) && !template.contains(node));
    if (edited) return mismatch();
    if (action === "regenerate-template") {
      if (!state || state.signature !== signature || state.template !== template || state.topicProof !== topicProof ||
          state.document !== document || state.invalid || state.used) return mismatch();
      state.used = true;
      state.stop();
      return click(generate);
    }
    if (state?.signature === signature) return mismatch();
    state?.stop();
    // The collapsed product field exposes only its count. Keep the exact SPUs proven in the picker
    // bound to this drawer, and invalidate that proof on any interaction before another export.
    const proof = { nonce, signature, template, document, topicProof, used: false, invalid: false };
    const events = ["click", "input", "change", "keydown", "submit", "drop"];
    function invalidate() { proof.invalid = true; proof.stop(); }
    const timer = window.setTimeout(invalidate, 900_000);
    timer?.unref?.();
    proof.stop = () => {
      for (const event of events) document.removeEventListener(event, invalidate, true);
      window.clearTimeout(timer);
    };
    const first = click(generate);
    if (!first.ok) { proof.stop(); return first; }
    for (const event of events) document.addEventListener(event, invalidate, true);
    window[exportGuardKey] = proof;
    return first;
  }
  if (action === "type-product-ids" || action === "query-product-ids") {
    if (!picker || !Array.isArray(spuIds) || !spuIds.length || spuIds.length > 500 ||
        new Set(spuIds).size !== spuIds.length || spuIds.some(id => typeof id !== 'string' || !/^[1-9]\d{0,23}$/u.test(id)))
      return failure("invalid-product-filter", "未核实用于查询的商品编号。");
    const value = spuIds.join(' ');
    const input = unique(all('input,textarea', picker).filter(node =>
      node.placeholder === '可通过SPU ID查询，多个ID以空格或逗号隔开' && enabled(node) && !node.readOnly));
    if (!input) return failure("filter-unavailable", "未能核对商品编号查询框。");
    if (action === "query-product-ids") return input.value === value ? click(unique(exact(picker, "查询")))
      : failure("filter-changed", "待查询的商品编号已变化。");
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    if (!setter) return failure("filter-unavailable", "未能使用商品查询框。");
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.isConnected && input.value === value ? { ok: true } : failure("filter-changed", "未能确认商品编号查询条件。");
  }
  if (!picker || !Number.isSafeInteger(expectedTotal) || expectedTotal <= 0 || total !== expectedTotal ||
      !Number.isSafeInteger(expectedPage) || page !== expectedPage)
    return { ...failure("products-unverified", "未能核对可报名商品总数、页码或经营站点。"), diagnostic: {
      chooserReady: Boolean(picker), total, expectedTotal, page, expectedPage, visibleProducts: products.length,
      renderedProductCards, selectedCount, selectAllReady: Boolean(selectAll), selectedAll: checked(selectAll),
      siteMatches: products.filter(withinSites).length,
    } };
  if (action === "open-page-sizes") return click(pageSizeControl);
  if (action === "choose-page-size") {
    if (![20, 50, 100].includes(size)) return failure("size-unavailable", "此商品选择器支持每页 20、50 或 100 条。");
    if (pageSize === size) return { ok: true };
    const options = all('[role=option],[data-testid=beast-core-select-option],[class*="ST_option_"]');
    const candidates = options.filter(node => text(node) === String(size) || text(node) === `${size} 条`);
    return click(unique(candidates.filter(node => !candidates.some(inner => inner !== node && node.contains(inner)))));
  }
  const previousPageTotal = pageSize && (page - 1) * pageSize;
  const currentPageTotal = pageSize && Math.min(page * pageSize, total);
  if (action === "select-scoped") {
    const pageProductCount = currentPageTotal - previousPageTotal;
    if (!pageProductCount || !Array.isArray(spuIds) || spuIds.length > pageProductCount ||
        new Set(spuIds).size !== spuIds.length || spuIds.some(id => typeof id !== 'string' || !/^[1-9]\d{0,23}$/u.test(id)) ||
        !Number.isSafeInteger(expectedSelectedBefore) || expectedSelectedBefore < 0 || expectedSelectedBefore > previousPageTotal)
      return failure("invalid-product-selection", "未能核实本页获准选择的商品范围。");
    const endCount = expectedSelectedBefore + spuIds.length;
    const wanted = new Set(spuIds);
    const targets = spuIds.map(id => unique(products.filter(product => product.id === id && withinSites(product))));
    if (targets.some(product => !product)) return failure("product-not-visible", "本页未显示全部获准选择的商品。");
    const picked = product => product.selectedRail || [...product.controls].some(checked);
    const scope = JSON.stringify([expectedUrl, expectedAccount, [...requestedSites].sort(), total, page, expectedSelectedBefore, spuIds]);
    const key = Symbol.for('pagelens.temu.excelProductSelection.v1');
    let state = window[key]?.scope === scope && window[key]?.picker === picker ? window[key] : null;
    const pending = () => ({ ok: true, pending: true, selectedCount });
    const complete = () => ({ ok: true, pending: false, selectedCount });
    if (loading || selectedCount === null) return pending();
    if (!state) {
      if (selectedCount !== expectedSelectedBefore || targets.some(picked))
        return failure("selection-count-changed", "当前已选商品与核定的范围不一致。");
      if (!spuIds.length) return complete();
      state = { scope, picker, count: expectedSelectedBefore, applied: 0, awaiting: null };
      window[key] = state;
    }
    if (state.awaiting) {
      const { nextCount, index, all } = state.awaiting;
      if (selectedCount < state.count || selectedCount > nextCount)
        return failure("selection-count-changed", "等待 Temu 确认时，已选商品数量发生变化。");
      if (selectedCount !== nextCount || !all && !picked(targets[index])) return pending();
      state.count = nextCount;
      state.applied = all ? targets.length : state.applied + 1;
      state.selectedAsPage = all === true;
      state.awaiting = null;
    }
    if (selectedCount !== state.count) return failure("selection-count-changed", "当前已选数量已变化。");
    if (!state.selectedAsPage && targets.slice(0, state.applied).some(product => !picked(product)))
      return failure("selection-changed", "此前核对过的本页商品选中状态已变化。");
    if (state.applied === targets.length && selectedCount === endCount) return complete();
    // Every distinct card must be approved before selecting an entire native page.
    const grid = products.filter(product => product.inGrid);
    if (state.applied === 0 && targets.length === pageProductCount && grid.length === pageProductCount &&
        grid.every(product => withinSites(product) && wanted.has(product.id)) && enabled(selectAll) && !checked(selectAll)) {
      const result = clickCheckbox(selectAll, "全选");
      if (!result.ok) return result;
      state.awaiting = { nextCount: endCount, all: true };
      return pending();
    }
    const next = targets[state.applied];
    const mark = unique([...next.controls]);
    const tile = !next.controls.size && unique([...next.tiles]);
    if (targets.slice(state.applied).some(product => !selectable(product) || !product.inGrid) || !mark && !tile || picked(next))
      return failure("product-control-unavailable", "Temu 未提供可唯一核对的单品勾选控件，未选择不在名单中的商品。");
    const result = mark ? clickCheckbox(mark, text(mark)) : click(tile);
    if (!result.ok) return result;
    state.awaiting = { nextCount: selectedCount + 1, index: state.applied };
    return pending();
  }
  if (action === "select-native-country-page") {
    const rows = products.filter(product => product.inGrid);
    const ids = new Set(spuIds);
    if (requestedSites.size !== 1 || !siteConfirmed || !Array.isArray(spuIds) ||
        rows.length !== currentPageTotal - previousPageTotal || ids.size !== rows.length ||
        rows.some(product => !ids.has(product.id)) || !enabled(selectAll) ||
        selectedCount !== previousPageTotal || expectedSelectedBefore !== previousPageTotal || checked(selectAll))
      return failure("selection-count-changed", "未核实当前站点本页商品及此前已选数量。");
    return clickCheckbox(selectAll, "全选");
  }
  if (action === "select-all" && currentPageTotal) {
    if (selectedCount === currentPageTotal) return { ok: true };
    const grid = products.filter(product => product.inGrid);
    if (grid.length === currentPageTotal - previousPageTotal && grid.every(withinSites) &&
        selectedCount === previousPageTotal && !checked(selectAll)) return clickCheckbox(selectAll, "全选");
    return failure("selection-count-changed", "已选商品数量发生变化，未重新勾选。");
  }
  const scopedSelectedCount = expectedSelectedCount === undefined ? currentPageTotal : expectedSelectedCount;
  const verifiedSelectedCount = Number.isSafeInteger(scopedSelectedCount) && scopedSelectedCount >= 0 && scopedSelectedCount <= currentPageTotal &&
    selectedCount === scopedSelectedCount;
  if (action === "next-page" && pageSize && page * pageSize < total && verifiedSelectedCount) {
    const forward = all('[data-testid=beast-core-pagination-next],[aria-label="下一页"],[title="下一页"],'+
      '.PGT_next,[class*="PGT_next_"],[class*="PGT_pagerItemNext_"]', pager);
    if (forward.length) return click(innermostControl(forward));
    const digits = all('[class*="PGT_pagerItem_"]', pager).filter(node => text(node) === String(page + 1));
    return click(innermostControl(digits));
  }
  if (action === "confirm-products" && currentPageTotal === total && verifiedSelectedCount && selectedCount > 0)
    return click(unique(exact(picker, "确认")));
  return failure("unsupported-action", "只能读取或选择 Excel 模板的范围。");
}
