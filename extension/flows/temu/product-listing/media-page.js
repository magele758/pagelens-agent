/** Read and operate the material picker only while the new Temu draft remains open. */
export async function temuMediaPage({ href, kind, key, filenames = [], previous = [], expected = [], name, localFilename, baseline, added, approvedNames, verifySlots = false, reorderUploaded = false, trustedHover = false, trustedClickAvailable = false, gestureToken }) {
  const onPage = () => window === window.top && location.origin === "https://agentseller.temu.com" &&
    location.pathname === "/goods/edit" && location.href === href;
  const clean = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden");
  const fail = (code, message) => ({ ok: false, code, message });
  const modalSelector = '[class*="MDL_inner_"],dialog[open],[role="alertdialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]';
  const modals = () => [...document.querySelectorAll(modalSelector)].filter(visible);
  const unique = items => items.length === 1 ? items[0] : null;
  const hasTitle = (node, text) => [...node.querySelectorAll('h1,h2,h3,[role="heading"],span,div')]
    .some(heading => visible(heading) && heading.childElementCount === 0 && clean(heading.textContent) === text);
  const withTitle = (text, matchesTitle = hasTitle) => {
    const matches = modals().filter(node => matchesTitle(node, text));
    return unique(matches.filter(node => !matches.some(other => node !== other && node.contains(other))));
  };
  const picker = () => withTitle("素材中心");
  const decoration = () => withTitle("详情页装修");
  const buttons = 'button,[role="button"]';
  const enabledButton = (area, label) => unique([...area.querySelectorAll(buttons)].filter(node =>
    visible(node) && !node.disabled && node.getAttribute("aria-disabled") !== "true" && clean(node.textContent) === label));
  const isOrdered = /^productSkcList\[\d{1,3}\]\.carouselImgsI18n\.common$/u.test(key || "");
  const isImageArea = key => key === "noCostumeCarouselImgsI18n.common" ||
    /^productSkuMap\.[\w-]*\.previewImgsI18n\.common$/u.test(key || "") ||
    isOrdered;

  function selected(dialog) {
    const candidates = [...dialog.querySelectorAll("span,div,p")].filter(node => visible(node) && node.childElementCount <= 3)
      .map(node => /已选\s*(\d+)\s*个\s*[，,]?\s*可选\s*(\d+)\s*个/u.exec(clean(node.textContent)))
      .filter(Boolean);
    const states = new Map(candidates.map(match => [`${match[1]}/${match[2]}`, { count: Number(match[1]), available: Number(match[2]) }]));
    return states.size === 1 ? states.values().next().value : null;
  }

  async function waitFor(check, timeout = 2500) {
    const deadline = Date.now() + timeout;
    do {
      if (!onPage()) return null;
      const state = check();
      if (state) return state;
      await new Promise(resolve => setTimeout(resolve, 70));
    } while (Date.now() < deadline);
    return null;
  }

  if (!onPage()) return fail("PAGE_CHANGED", "Temu 商品页已切换。");
  const detail = key === "decoration-images";
  if (!detail && !isImageArea(key)) return fail("UPLOAD_CONTROL_MISSING", "图片目标不属于当前商品轮播或 SKU 预览图。");
  if (kind === "visibility") return { ok: true, visible: document.visibilityState === "visible" };
  if (kind === "detail-target") return detail ? detailTarget() : fail("ACTION_UNSUPPORTED", "悬停只用于详情装修图片组件。");
  if (kind === "detail-click-target") return detail ? openDetails() : fail("ACTION_UNSUPPORTED", "点击只用于详情装修图片组件。");
  if (kind === "open") {
    const opened = detail ? await openDetails() : openListing();
    if (!opened.ok) return opened;
    if (!await waitFor(picker)) return fail("UPLOAD_CONTROL_MISSING", "没有打开当前图片区域对应的素材中心。");
  }

  const dialog = picker();
  const known = decoration();
  const foreignModals = () => modals().filter(node => node !== dialog && !node.contains(dialog) &&
    (!detail || !known || (node !== known && !node.contains(known))));
  if ((kind === "settle-upload" || kind === "settle-batch") && dialog) return settleUpload();
  if (!dialog || foreignModals().length) {
    return fail("MODAL_BLOCKED", "素材中心页面已变化。");
  }
  if (uploadLists(dialog).length) return fail("UPLOAD_PENDING", "素材中心的上传列表尚未关闭。");
  if (kind === "cancel") {
    const button = enabledButton(dialog, "取消");
    if (!button) return fail("UPLOAD_UNVERIFIED", "素材中心暂时不能关闭。");
    button.click();
    return await waitFor(() => !picker()) ? { ok: true } : fail("UPLOAD_UNVERIFIED", "素材中心尚未关闭。");
  }
  const state = selected(dialog);
  if (!state) return fail("UPLOAD_UNVERIFIED", "无法核对素材中心已选图片数。");
  const { count, available } = state;
  if (kind === "open" || kind === "inspect") {
    const input = unique([...dialog.querySelectorAll('[class*="UPD_outerWrapper_"] input[type="file"]')].filter(node => !node.disabled));
    if (!input) {
      return fail("UPLOAD_CONTROL_MISSING", "素材中心没有唯一可用的本地图片上传控件。");
    }
    const parts = [];
    for (let node = input; node && node !== document.body; node = node.parentElement) {
      parts.unshift(`${node.localName}:nth-child(${[...node.parentElement.children].indexOf(node) + 1})`);
    }
    const selector = `body > ${parts.join(" > ")}[type="file"]`;
    return { ok: true, selector, count, available, multiple: input.multiple, ordered: isOrdered,
      knownMedia: mediaCards(dialog).map(receipt) };
  }
  if (kind === "match-approved") {
    if (!Array.isArray(approvedNames) || !filenames.length || approvedNames.length !== filenames.length || count !== baseline ||
        new Set(filenames).size !== filenames.length || new Set(approvedNames).size !== approvedNames.length ||
        approvedNames.some(filename => typeof filename !== "string" || !/^[A-Za-z0-9][\w.-]{0,179}$/u.test(filename))) {
      return fail("UPLOAD_UNVERIFIED", "已批准的素材名称或选择基线与本次图片计划不一致。");
    }
    let previousMatch;
    let refreshed = false;
    const warmed = new Set();
    const found = await waitFor(() => {
      if (picker() !== dialog || foreignModals().length || selected(dialog)?.count !== baseline) {
        return fail("MODAL_BLOCKED", "查找旧素材时素材中心状态已变化。");
      }
      const library = mediaCards(dialog, true);
      const matches = approvedNames.map(filename => library.filter(card => card.libraryFilename === filename));
      if (matches.some(group => group.length > 1)) return fail("UPLOAD_UNVERIFIED", "素材中心存在多个同名素材，无法唯一核对。");
      if (matches.every(group => group.length === 1)) {
        const cards = matches.map(([card], index) => receipt({ ...card, filename: filenames[index] }));
        if (new Set(cards.map(card => card.identity)).size !== cards.length || new Set(cards.map(card => card.src)).size !== cards.length) {
          return fail("UPLOAD_UNVERIFIED", "不同图片对应同一素材，未进行选择。");
        }
        const currentMatch = JSON.stringify(cards);
        if (previousMatch === currentMatch) return { ok: true, cards };
        previousMatch = currentMatch;
      } else {
        previousMatch = null;
        if (!warmMaterialCard(dialog, filename => approvedNames.includes(filename), warmed) && !refreshed) {
          refreshed = refreshLibrary(dialog);
        }
      }
      return null;
    }, 4500);
    return found || fail("UPLOAD_DUPLICATE_UNVERIFIED", "当前素材列表未唯一显示全部已批准的旧素材。");
  }
  if (kind === "match-kit") {
    // Generated product kits use a UUID plus an immutable view and SKC suffix for every asset.
    const generated = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}-(?:skc-\d+-)?(?:front|back|seam|fabric)$/iu;
    if (!filenames.every(file => generated.test(file))) return { ok: true, cards: [] };
    const matching = () => {
      const current = mediaCards(dialog);
      return filenames.flatMap(file => {
        const card = unique(current.filter(candidate => candidate.filename === file && candidate.libraryFilename === file));
        return card ? [receipt(card)] : [];
      });
    };
    const initial = matching();
    if (initial.length === filenames.length) return { ok: true, cards: initial };
    const warmed = new Set();
    const warm = () => warmMaterialCard(dialog, filename => filenames.includes(filename), warmed);
    if (!warm()) refreshLibrary(dialog);
    let latest = initial;
    await waitFor(() => {
      if (picker() !== dialog || foreignModals().length) return true;
      latest = matching();
      if (latest.length < filenames.length) warm();
      return latest.length === filenames.length;
    }, 1600);
    if (picker() !== dialog || foreignModals().length || selected(dialog)?.count !== baseline) {
      return fail("UPLOAD_UNVERIFIED", "核对已有素材期间选择状态已变化。");
    }
    return { ok: true, cards: latest };
  }
  if (kind === "find-new") {
    if (!name || !filenames.includes(name) || count !== baseline) {
      return fail("UPLOAD_UNVERIFIED", "恢复图片选择时文件名或已选数量与计划不一致。");
    }
    const existing = new Set(previous.map(card => card.identity));
    let lastCard;
    const found = await waitFor(() => {
      if (picker() !== dialog || foreignModals().length || uploadLists(dialog).length || selected(dialog)?.count !== baseline) {
        return fail("MODAL_BLOCKED", "重新核对图片时素材中心状态已变化。");
      }
      const matches = mediaCards(dialog).filter(card => card.filename === name && card.libraryFilename === name && !existing.has(card.identity));
      if (matches.length > 1) return fail("UPLOAD_UNVERIFIED", "出现多张同名的新素材，无法核对这次上传的文件。");
      const [card] = matches;
      if (card && card.identity === lastCard?.identity && card.src === lastCard.src) return { ok: true, card: receipt(card) };
      lastCard = card;
      return null;
    }, 4500);
    return found || fail("UPLOAD_PENDING", "重新打开素材中心后，仍未核对到本次上传的图片。");
  }
  if (kind === "select-new") {
    const addedByTemu = count - baseline;
    const verifyAutoSelection = reorderUploaded && Number.isInteger(addedByTemu) &&
      addedByTemu > 0 && addedByTemu <= filenames.length;
    if (!filenames.length || filenames.length > available + (verifyAutoSelection ? addedByTemu : 0) ||
        new Set(filenames).size !== filenames.length || (!verifyAutoSelection && count !== baseline) ||
        (isOrdered || verifyAutoSelection) &&
          (expected.length !== filenames.length || new Set(expected.map(card => card.identity)).size !== expected.length)) {
      return fail("UPLOAD_UNVERIFIED", "当前素材选择或上传文件名与计划不一致。");
    }
    const existing = new Set(previous.map(card => card.identity));
    const approved = new Map(expected.map(card => [card.filename, card]));
    const find = name => {
      const accepted = approved.get(name);
      return unique(mediaCards(dialog).filter(card => card.filename === name && (accepted ?
        card.identity === accepted.identity && card.libraryFilename === (accepted.libraryFilename ?? name) &&
          (!accepted.src || card.src === accepted.src) :
        card.libraryFilename === name && !existing.has(card.identity))));
    };
    const cards = filenames.map(find);
    if (cards.some(card => !card)) return fail("UPLOAD_PENDING", "尚未出现所有新上传的素材卡片。");
    if (verifyAutoSelection) {
      // The detail picker uses checkmarks. Description rendering uses the verified file order.
      if (detail && baseline === 0 && addedByTemu === cards.length && cards.every(card => card.checked)) {
        return { ok: true, count, ordered: false, media: cards.map(receipt) };
      }
      const selectedByTemu = cards.filter(card => Number.isInteger(card.slot)).sort((a, b) => a.slot - b.slot);
      if (selectedByTemu.length !== addedByTemu || selectedByTemu.some((card, i) => card.slot !== baseline + i + 1)) {
        return fail("UPLOAD_UNVERIFIED", "无法核对 Temu 自动选中的图片序号。");
      }
      if (cards.every((card, i) => card.slot === baseline + i + 1)) {
        return { ok: true, count, ordered: isOrdered, media: cards.map(receipt) };
      }
      for (const card of selectedByTemu.reverse()) {
        const current = find(card.filename);
        if (!onPage() || picker() !== dialog || foreignModals().length || current?.slot !== card.slot ||
            selected(dialog)?.count !== card.slot) return fail("UPLOAD_UNVERIFIED", "Temu 自动选中的图片已变化。");
        current.target.click();
        if (!await waitFor(() => picker() === dialog && !foreignModals().length && selected(dialog)?.count === card.slot - 1)) {
          return fail("UPLOAD_UNVERIFIED", "无法清除已识别的自动选择顺序。");
        }
      }
    }
    const media = [];
    for (const [index, name] of filenames.entries()) {
      const current = find(name);
      if (!onPage() || picker() !== dialog || foreignModals().length || !current) return fail("UPLOAD_UNVERIFIED", "新上传的素材卡片已变化。");
      current.target.click();
      const slot = baseline + index + 1;
      if (!await waitFor(() => {
        if (picker() !== dialog || foreignModals().length || selected(dialog)?.count !== slot) return false;
        if (!verifySlots) return true;
        const readback = find(name);
        return isOrdered ? readback?.slot === slot : readback?.checked;
      })) {
        return fail("UPLOAD_UNVERIFIED", "没有核对到刚上传的图片进入选择列表。");
      }
      media.push(receipt(current));
    }
    return { ok: true, count: selected(dialog).count, ordered: isOrdered, media };
  }
  if (kind !== "confirm") return fail("ACTION_UNSUPPORTED", "此操作不属于图片上传流程。");
  if (count !== baseline + added) return fail("UPLOAD_UNVERIFIED", "本次上传的新图片尚未全部选中。");
  const button = enabledButton(dialog, "确认");
  if (!button) return fail("UPLOAD_CONTROL_MISSING", "找不到素材中心内可用的确认按钮。");
  button.click();
  return await waitFor(() => !picker()) ? { ok: true } : fail("UPLOAD_UNVERIFIED", "素材中心尚未关闭。");

  function receipt({ identity, filename, libraryFilename, src }) {
    return { identity, filename, libraryFilename, src };
  }

  function isActiveUploadList(portal) {
    const content = portal.querySelector('[class*="PP_popoverContent_"]');
    return Boolean(content && [portal, content].every(area => {
      if (!visible(area)) return false;
      const style = getComputedStyle(area);
      const box = area.getBoundingClientRect();
      const offscreen = box.bottom < 0 || box.right < 0 || box.top >= innerHeight || box.left >= innerWidth;
      return !(style.opacity === "0" && (offscreen || style.pointerEvents === "none"));
    }));
  }

  function uploadLists(dialog) {
    const modal = dialog.closest('[data-testid="beast-core-modal"]');
    const mask = modal?.parentElement;
    if (!mask?.matches('[data-testid="beast-core-modal-mask"]')) return [];
    return [...mask.children].filter(portal => portal.matches('[data-testid="beast-core-portal"][class*="PP_popover_"]') &&
      isActiveUploadList(portal) && [...portal.querySelectorAll('[class*="PP_popoverContent_"] [class*="index-module_modalContainer"] header')]
        .some(header => visible(header) && clean(header.textContent) === "上传列表"));
  }

  function clickPickerHeading(dialog) {
    const heading = unique([...dialog.querySelectorAll('h1,h2,h3,[role="heading"],span,div')].filter(node =>
      visible(node) && !node.childElementCount && clean(node.textContent) === "素材中心" &&
      !node.closest('button,a,[role="button"],[role="tab"]')));
    if (!heading) return false;
    const { x, y, width, height } = heading.getBoundingClientRect();
    const options = { bubbles: true, cancelable: true, composed: true, button: 0,
      clientX: x + width / 2, clientY: y + height / 2 };
    const pointer = { ...options, pointerId: 1, pointerType: "mouse", isPrimary: true };
    heading.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, buttons: 1 }));
    heading.dispatchEvent(new MouseEvent("mousedown", { ...options, buttons: 1 }));
    heading.dispatchEvent(new PointerEvent("pointerup", pointer));
    heading.dispatchEvent(new MouseEvent("mouseup", options));
    heading.dispatchEvent(new MouseEvent("click", options));
    return true;
  }

  function duplicateTitles(modal, title) {
    return [...modal.querySelectorAll(
      '[data-testid="beast-core-modal-body"] > div[class*="index-module_container__"] > div[class*="index-module_title__"]',
    )].filter(heading => visible(heading) && clean(heading.innerText || heading.textContent) === title);
  }

  function materialSource(image) {
    const url = new URL(image.currentSrc || image.src);
    return url.origin + url.pathname;
  }

  function duplicateItems(modal, title) {
    const heading = unique(duplicateTitles(modal, title));
    return [...heading?.parentElement.querySelectorAll(
      ':scope > div[class*="index-module_materialContainer__"] > div[class*="index-module_materialItem__"]',
    ) || []].filter(visible).map(item => {
      const label = unique([...item.querySelectorAll(':scope > div[class*="index-module_materialName__"]')].filter(visible));
      const image = unique([...item.querySelectorAll("img[src]")].filter(node =>
        visible(node) && /^https:\/\//iu.test(node.currentSrc || node.src)));
      return { filename: clean(label?.innerText || label?.textContent), src: image ? materialSource(image) : "" };
    });
  }

  function duplicateFilename(modal, title, items) {
    if (duplicateTitles(modal, title).length) return unique(items)?.filename;
    return unique([...modal.querySelectorAll('span,div,p,[title]')]
      .filter(node => visible(node) && !node.childElementCount)
      .map(node => clean(node.getAttribute("title") || node.textContent)).filter(filename => /\.(?:jpe?g|png|webp)$/iu.test(filename)));
  }

  async function settleUpload() {
    const batch = kind === "settle-batch";
    const requested = batch ? filenames : [name];
    if (!requested.length || new Set(requested).size !== requested.length || requested.some(file => !file) ||
        batch && (filenames.length < 2 || !Number.isInteger(baseline)) ||
        !batch && (!filenames.includes(name) || localFilename && (
          !/\.(?:jpe?g|png|webp)$/iu.test(localFilename) || localFilename.replace(/\.(?:jpe?g|png|webp)$/iu, "") !== name))) {
      return fail("UPLOAD_UNVERIFIED", "上传文件与素材计划不一致。");
    }
    const existing = new Set(previous.map(card => card.identity));
    const initialCount = Number.isInteger(baseline) ? baseline : selected(dialog)?.count;
    let cropped = false;
    let savedAt = 0;
    let refreshed = false;
    let closingList;
    let lastCard;
    let lastBatch;
    let nextRefresh = Date.now();
    let refreshCount = 0;
    let duplicateDismissed = false;
    let filteredDuplicates = false;
    const warmedDuplicateCards = new Set();
    const duplicateSources = new Map();
    // Library cards can append a thumbnail size path to the uploaded image URL.
    const imageKey = src => src.replace(/\/\d{2,4}x(?:\d{2,4})?$/u, "");
    const bySource = (filename, cards = mediaCards(dialog, true)) => cards
      .filter(card => imageKey(card.src) === duplicateSources.get(filename))
      .map(card => ({ ...card, filename }));
    let duplicateLibraryReadyAt = 0;
    const unverifiedDuplicate = () => fail("UPLOAD_DUPLICATE_UNVERIFIED", "已关闭重复上传提示，素材中心没有可唯一核对的同款图片。");
    const outcome = await waitFor(() => {
      if (picker() !== dialog) return fail("MODAL_BLOCKED", "处理上传时素材中心已切换。");
      const alert = [...document.querySelectorAll('[role="alert"],[data-testid*="toast" i],[class*="Toast_content"]')]
        .filter(visible).map(node => clean(node.textContent))
        .find(message => /图片|裁剪/u.test(message) && /失败|不符合|不支持|超出|不能|无效/u.test(message));
      if (alert) return fail("UPLOAD_REJECTED", alert.slice(0, 180));
      const extra = foreignModals();
      // Temu may place the crop dialog in a portal or nest it within the picker.
      const crop = withTitle("裁剪") || withTitle("图片裁剪");
      const upload = withTitle("本地上传") || withTitle("上传图片");
      const duplicateTitle = "素材中心已有如下素材，无需重复上传";
      const duplicate = withTitle(duplicateTitle, (modal, title) => hasTitle(modal, title) || duplicateTitles(modal, title).length);
      const unknown = extra.find(node => ![crop, upload, duplicate].some(owned => owned && (node === owned || node.contains(owned))));
      if (unknown) {
        const title = [...unknown.querySelectorAll('h1,h2,h3,[role="heading"],[data-testid="beast-core-modal-header"]')].find(visible);
        const label = clean(title?.innerText || title?.textContent).slice(0, 100);
        return fail("MODAL_BLOCKED", label ? `素材上传被「${label}」弹窗阻挡。` : "上传时出现了无法识别的 Temu 弹窗。");
      }
      if (duplicate && duplicate !== dialog && duplicate !== known && !duplicateDismissed) {
        const items = duplicateItems(duplicate, duplicateTitle);
        const stem = filename => filename?.replace(/\.(?:jpe?g|png|webp)$/iu, "");
        const close = enabledButton(duplicate, "关闭");
        const view = enabledButton(duplicate, "在列表中查看");
        const labels = [...new Set([...duplicate.querySelectorAll("span,div,p,[title]")]
          .filter(node => visible(node) && !node.childElementCount)
          .map(node => clean(node.getAttribute("title") || node.textContent))
          .filter(label => /\.(?:jpe?g|png|webp)$/iu.test(label)))];
        const files = items.length ? items.map(item => item.filename) : labels;
        const allDuplicates = files.length === requested.length && files.every(label => requested.includes(stem(label))) &&
          new Set(files.map(stem)).size === requested.length;
        const filename = batch ? "" : duplicateFilename(duplicate, duplicateTitle, items);
        const sameFile = filename && (localFilename ? filename === localFilename : stem(filename) === name);
        const matchedBatch = batch && items.length > 0 && items.every(item => item.src && requested.includes(stem(item.filename))) &&
          new Set(items.map(item => stem(item.filename))).size === items.length &&
          new Set(items.map(item => imageKey(item.src))).size === items.length;
        filteredDuplicates = Boolean(batch && allDuplicates && view);
        if (!(sameFile || matchedBatch || filteredDuplicates) || !close || !Number.isInteger(initialCount) ||
            selected(dialog)?.count !== initialCount) {
          return fail("UPLOAD_UNVERIFIED", "Temu 的重复素材提示与本次上传的文件不一致。");
        }
        for (const item of items) if (item.src) duplicateSources.set(stem(item.filename), imageKey(item.src));
        duplicateDismissed = true;
        lastCard = null;
        (filteredDuplicates ? view : close).click();
        return null;
      }
      if (crop && crop !== dialog && crop !== known && !cropped && !duplicateDismissed) {
        const confirm = enabledButton(crop, "确认裁剪");
        if (confirm) {
          cropped = true;
          confirm.click();
        }
        return null;
      }
      const saveArea = crop || upload;
      if (saveArea && saveArea !== dialog && saveArea !== known && !savedAt && !duplicateDismissed) {
        const save = enabledButton(saveArea, "保存");
        if (save) {
          savedAt = Date.now();
          save.click();
        }
        return null;
      }
      if (extra.length) return null;
      if (closingList && isActiveUploadList(closingList)) return null;
      const lists = uploadLists(dialog);
      if (lists.length > 1) return fail("MODAL_BLOCKED", "素材中心出现多个上传列表，需要核对。");
      if (lists.length) {
        closingList = lists[0];
        if (!clickPickerHeading(dialog)) return fail("UPLOAD_UNVERIFIED", "未找到可安全关闭上传列表的位置。");
        lastCard = null;
        return null;
      }
      if (batch) {
        const selection = selected(dialog);
        if (!selection) return null;
        if (selection.count < initialCount || selection.count > initialCount + requested.length) {
          return fail("UPLOAD_UNVERIFIED", "素材选择数量超出本次上传范围。");
        }
        const all = mediaCards(dialog).filter(card => !existing.has(card.identity));
        const filtered = filteredDuplicates ? duplicateList() : null;
        const groups = requested.map(file => {
          if (filteredDuplicates) {
            return duplicateSources.has(file) ? bySource(file, filtered || []) : matchingDuplicate(filtered, file);
          }
          return duplicateSources.has(file) ? bySource(file) :
            all.filter(card => card.filename === file && card.libraryFilename === file);
        });
        if (groups.some(group => group.length > 1)) return fail("UPLOAD_UNVERIFIED", "出现同名素材，不能唯一核对本批图片。");
        if (groups.every(group => group.length === 1)) {
          const cards = groups.map(([card]) => receipt(card));
          const signature = JSON.stringify([selection.count, cards]);
          if (new Set(cards.map(card => card.identity)).size === cards.length && lastBatch === signature) return { ok: true, cards };
          lastBatch = signature;
        } else if (!filteredDuplicates && refreshCount < 12 && Date.now() >= nextRefresh && refreshLibrary(dialog)) {
          refreshCount++;
          nextRefresh = Date.now() + (refreshCount < 3 ? 1400 : 2500);
        }
        return null;
      }
      if (duplicateDismissed) {
        duplicateLibraryReadyAt ||= Date.now();
        const timedOut = Date.now() - duplicateLibraryReadyAt >= (duplicateSources.size ? 4500 : 1200);
        if (selected(dialog)?.count !== initialCount) {
          lastCard = null;
          return timedOut ? fail("UPLOAD_UNVERIFIED", "关闭重复素材提示后，无法核对原有图片选择。") : null;
        }
        const card = unique(duplicateSources.has(name) ? bySource(name) :
          mediaCards(dialog, true).filter(card => card.libraryFilename === name));
        if (!card && !refreshed && duplicateSources.size) refreshed = refreshLibrary(dialog);
        if (card && card.identity === lastCard?.identity && card.src === lastCard?.src) {
          return { ok: true, duplicate: true, card: receipt(card) };
        }
        lastCard = card;
        return timedOut ? unverifiedDuplicate() : null;
      }
      const matches = mediaCards(dialog).filter(card => card.filename === name && !existing.has(card.identity) &&
        (card.libraryFilename === name || cropped && savedAt));
      if (matches.length > 1) return fail("UPLOAD_UNVERIFIED", "出现多张同名的新素材，无法核对这次上传的文件。");
      const [card] = matches;
      if (card && card.identity === lastCard?.identity && card.src === lastCard?.src) return { ok: true, card: receipt(card) };
      lastCard = card;
      if (!card && !refreshed) refreshed = refreshLibrary(dialog);
      return null;
    }, batch ? 36000 : 18000);
    if (!outcome && filteredDuplicates) return unverifiedDuplicate();
    return outcome || fail("UPLOAD_PENDING", duplicateDismissed ? "Temu 的重复素材提示或上传列表尚未关闭。" :
      closingList && isActiveUploadList(closingList) ? "素材中心的上传列表尚未关闭。" : "尚未核对到本次文件在素材中心生成的新图片。");

    function matchingDuplicate(cards, filename) {
      const original = filename.replace(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}-/iu, "");
      return (cards || []).filter(card => card.libraryFilename === filename ||
        !/^\d+$/u.test(original) && card.libraryFilename === original)
        .map(card => ({ ...card, filename }));
    }

    function duplicateList() {
      const filter = unique([...dialog.querySelectorAll('input[placeholder="请输入素材ID"]')].filter(visible));
      const ids = clean(filter?.value).split(/[\s,，]+/u);
      if (ids.length !== requested.length || new Set(ids).size !== ids.length || ids.some(id => !/^\d{5,30}$/u.test(id))) return null;
      const counts = new Set([...dialog.querySelectorAll("div,span,p")].filter(visible)
        .map(node => /^共有\s*(\d+)\s*条$/u.exec(clean(node.innerText || node.textContent))?.[1]).filter(Boolean));
      if (counts.size !== 1 || !counts.has(String(ids.length))) return null;
      const tiles = materialLibraryCards(dialog);
      if (tiles.some(tile => /^\d{5,30}$/u.test(materialIdentity(tile)) && !ids.includes(materialIdentity(tile)))) return null;
      const cards = mediaCards(dialog, true);
      if (cards.length !== ids.length) {
        // Filtering can reveal old upload names and thumbnails that load only when visible.
        // Warm solely within the exact filtered set; selecting still requires a source match.
        warmMaterialCard(dialog, (_filename, tile) => ids.includes(materialIdentity(tile)) || tiles.length === ids.length,
          warmedDuplicateCards);
        return null;
      }
      if (cards.some(card => /^\d{5,30}$/u.test(card.identity) && !ids.includes(card.identity))) return null;
      return cards;
    }
  }

  function refreshLibrary(dialog) {
    const controls = [...dialog.querySelectorAll('button,a,[role="link"],[role="button"],span,div')]
      .filter(node => visible(node) && !node.disabled && !node.closest('[aria-disabled="true"]') &&
        clean(node.textContent) === "刷新" && ![...node.children].some(child => visible(child) && clean(child.textContent) === "刷新"))
      .map(node => node.closest('button,a,[role="link"],[role="button"]') || node);
    const control = unique([...new Set(controls)].filter(node => {
      const target = node.getAttribute("href");
      return !target || target === "#" || /^javascript:\s*(?:void\(0\))?;?$/u.test(target);
    }));
    if (!control || !dialog.contains(control) || picker() !== dialog) return false;
    control.click();
    return true;
  }

  function materialLibraryCards(dialog) {
    const selector = 'div[class*="index-module_itemContainer__"] > div[class*="index-module_cardContainer__"]';
    return [...dialog.querySelectorAll(selector)].filter(visible);
  }

  function materialLabel(card) {
    const holder = unique([...card.querySelectorAll(':scope > div[class*="index-module_itemContent__"] > div[class*="index-module_materialName__"]')].filter(visible));
    const label = holder && unique([...holder.querySelectorAll('div[data-testid="beast-core-ellipsis"] > div[class*="elli_outerWrapper_"]')]);
    return label ? clean(label.getAttribute("title") || holder.getAttribute("title") || label.innerText || label.textContent) : "";
  }

  function materialPreview(card) {
    return unique([...card.querySelectorAll(':scope > div[class*="index-module_cover__"] > div[class*="index-module_imageContainer__"] > img[src]')]
      .filter(node => visible(node) && /^https:\/\//iu.test(node.currentSrc || node.src)));
  }

  function materialIdentity(card) {
    return clean(card.getAttribute("data-material-id") || card.getAttribute("data-id"));
  }

  function warmMaterialCard(dialog, matches, warmed) {
    for (const card of materialLibraryCards(dialog)) {
      const filename = materialLabel(card).replace(/\.(?:jpe?g|png|webp)$/iu, "");
      const identity = materialIdentity(card) || card;
      if (!matches(filename, card) || warmed.has(identity) || materialPreview(card)) continue;
      warmed.add(identity);
      card.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return true;
    }
    return false;
  }

  function mediaCards(dialog, allNames = false) {
    if (!filenames.length) return [];
    const names = new Set(filenames);
    const found = new Map();
    function matchingNames(text, approvedAliases = false) {
      const libraryFilename = clean(text).replace(/\.(?:jpe?g|png|webp)$/iu, "");
      const sourceOfCrop = libraryFilename.replace(/-\d+$/u, "");
      const aliases = approvedAliases ? expected.filter(card => card.libraryFilename === libraryFilename).map(card => card.filename) : [];
      const candidates = allNames ? libraryFilename ? [libraryFilename] : [] :
        [...new Set([libraryFilename, sourceOfCrop, ...aliases])].filter(filename => names.has(filename));
      return { libraryFilename, candidates };
    }
    function record({ libraryFilename, candidates }, image, card) {
      const src = materialSource(image);
      const identity = materialIdentity(card) || src;
      const marker = unique([...card.querySelectorAll('[class*="index-module_checkedIcon__"]')].filter(visible));
      const selectedOrder = clean(marker?.innerText || marker?.textContent);
      const checked = card.matches('[class*="index-module_checked__"]');
      const slot = checked && /^\d{1,3}$/u.test(selectedOrder) ? Number(selectedOrder) : null;
      for (const filename of candidates) {
        found.set(filename + "\0" + libraryFilename + "\0" + identity, { filename, libraryFilename, identity, src, checked, slot, target: image });
      }
    }

    const libraryCards = materialLibraryCards(dialog);
    if (libraryCards.length) {
      for (const card of libraryCards) {
        const matched = matchingNames(materialLabel(card), true);
        if (!matched.candidates.length) continue;
        const image = materialPreview(card);
        if (image) record(matched, image, card);
      }
      return [...found.values()];
    }
    if (allNames) return [];

    for (const label of dialog.querySelectorAll('span,div,p,[title],img[alt]')) {
      if (!visible(label)) continue;
      const labelText = label.getAttribute("title") || label.getAttribute("alt") ||
        (label.childElementCount <= 1 ? label.textContent : "");
      const matched = matchingNames(labelText);
      if (!matched.candidates.length) continue;
      const start = label.querySelector("img") ? label : label.parentElement;
      for (let card = start, depth = 0; card && card !== dialog && depth < 6; card = card.parentElement, depth++) {
        const image = unique([...card.querySelectorAll("img[src]")].filter(node => visible(node) &&
          /^https:\/\//iu.test(node.src) && !node.closest('a[href]') && !node.matches('[class*="icon" i]')));
        if (!image) continue;
        record(matched, image, card);
        break;
      }
    }
    return [...found.values()];
  }

  function openListing() {
    if (modals().length) return fail("MODAL_BLOCKED", "当前商品页已有弹窗。");
    const root = document.getElementById("page_container_id");
    const holder = document.getElementById(key);
    const label = holder && unique([...holder.querySelectorAll('[class^="upload-trigger_wrap__"],[class^="upload-trigger_wrap__"] *')]
      .filter(node => visible(node) && clean(node.textContent) === "素材中心" && ![...node.children].some(child => clean(child.textContent) === "素材中心")));
    if (!holder || !root?.contains(holder) || !label) return fail("UPLOAD_CONTROL_MISSING", "找不到当前图片区域的素材中心入口。");
    label.click();
    return { ok: true };
  }

  function decorationForeground(active) {
    return active && decoration() === active && modals().every(node => node === active || node.contains(active));
  }

  function imageItem(active) {
    return unique([...active.querySelectorAll('div[draggable="true"] [class*="side-left_sectionItem__"]')].filter(node =>
      visible(node) && [...node.querySelectorAll('span')].some(label => visible(label) && clean(label.textContent) === "图片")));
  }

  async function detailTarget() {
    const active = decoration();
    if (!decorationForeground(active)) return fail("MODAL_BLOCKED", "详情装修弹窗不在前台。");
    const item = imageItem(active);
    if (!item) return fail("UPLOAD_CONTROL_MISSING", "找不到详情装修图片组件。");

    function hitTarget() {
      if (!decorationForeground(active) || item !== imageItem(active)) return null;
      const viewport = active.getBoundingClientRect();
      const bounds = item.getBoundingClientRect();
      const left = Math.max(0, viewport.left, bounds.left);
      const top = Math.max(0, viewport.top, bounds.top);
      const right = Math.min(innerWidth, viewport.right, bounds.right);
      const bottom = Math.min(innerHeight, viewport.bottom, bounds.bottom);
      if (right - left < 2 || bottom - top < 2) return null;
      const x = Math.floor((left + right) / 2);
      const y = Math.floor((top + bottom) / 2);
      const hit = document.elementFromPoint(x, y);
      return hit && item.contains(hit) ? { ok: true, x, y } : null;
    }

    const ready = hitTarget();
    if (ready) return ready;
    // Avoid scrolling the page behind the modal or triggering its sticky controls.
    for (let parent = item.parentElement; parent && active.contains(parent); parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const container = parent.getBoundingClientRect();
      const bounds = item.getBoundingClientRect();
      if (/^(auto|scroll)$/u.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) {
        parent.scrollTop += bounds.top < container.top ? bounds.top - container.top : Math.max(0, bounds.bottom - container.bottom);
      }
      if (/^(auto|scroll)$/u.test(style.overflowX) && parent.scrollWidth > parent.clientWidth) {
        parent.scrollLeft += bounds.left < container.left ? bounds.left - container.left : Math.max(0, bounds.right - container.right);
      }
    }
    const target = await waitFor(hitTarget, 600);
    if (!onPage()) return fail("PAGE_CHANGED", "Temu 商品页已切换。");
    if (!decorationForeground(active)) return fail("MODAL_BLOCKED", "详情装修弹窗已切换。");
    return target || fail("DETAIL_HOVER_TARGET_BLOCKED", "详情装修图片组件当前被遮挡或不在视口内。");
  }

  async function openDetails() {
    const active = decoration();
    const foreground = () => decorationForeground(active);
    if (!foreground()) return fail("MODAL_BLOCKED", "详情装修弹窗不在前台。");
    const item = imageItem(active);
    if (!item) return fail("UPLOAD_CONTROL_MISSING", "找不到详情装修图片组件。");
    const modal = active.closest('[data-testid="beast-core-modal"]');
    const mask = modal?.parentElement;
    const entrySelector = 'button,a,span,div,p,strong,h3,h4,label,[role="menuitem"],[role="button"]';
    const entriesIn = area => [...area.querySelectorAll(entrySelector)].filter(node =>
      clean(node.textContent) === "从素材中心添加" && ![...node.children].some(child => clean(child.textContent) === "从素材中心添加") &&
      visible(node) && !node.closest('[disabled],[aria-disabled="true"]'));
    function materialEntries() {
      const portals = mask?.matches('[data-testid="beast-core-modal-mask"]') ? [...mask.children].filter(node =>
        visible(node) && node.matches('[data-testid="beast-core-portal"]')) : [];
      return [...new Set([active, ...portals].flatMap(entriesIn))];
    }
    const menuRow = node => {
      for (let row = node.parentElement, depth = 0; row && row !== active && row !== mask && row !== document.body && depth < 3; row = row.parentElement, depth++) {
        if ([...row.querySelectorAll(entrySelector)].some(subtitle => !subtitle.childElementCount &&
          clean(subtitle.textContent) === "快速选择已有素材" && visible(subtitle))) return row;
      }
      return null;
    };
    function materialMenu(pressed = false, trustedClick = false) {
      if (!foreground() || item !== imageItem(active)) return [];
      const scoped = materialEntries();
      const entries = pressed ? scoped : scoped.filter(menuRow);

      // Temu can render the menu in a body portal outside the decoration mask.
      const tile = item.getBoundingClientRect();
      const portaled = entriesIn(document.body).filter(node => {
        if (scoped.includes(node)) return false;
        const title = node.getBoundingClientRect();
        if (title.width <= 0 || title.height <= 0 || title.left < tile.left - (trustedClick ? 150 : 8) ||
            title.left > tile.right + (trustedClick ? 220 : 130) || title.top < (trustedClick ? tile.top - 140 : tile.bottom - 10) ||
            title.top > tile.bottom + (trustedClick ? 150 : 100)) return false;
        if (trustedClick && !node.closest('[data-testid="beast-core-portal"],[class*="PP_popover_"],[role="menu"]')) return false;
        const row = menuRow(node) || (pressed ? node.closest('button,[role="menuitem"],[role="button"]') || node : null);
        const hit = row && document.elementFromPoint?.(title.left + title.width / 2, title.top + title.height / 2);
        return Boolean(hit && row.contains(hit));
      });
      return [...entries, ...portaled];
    }
    function waitMenu(candidates, timeout) {
      return waitFor(() => {
        if (!foreground() || item !== imageItem(active)) return fail("MODAL_BLOCKED", "详情装修弹窗已切换。");
        const entries = candidates();
        if (entries.length > 1) return fail("UPLOAD_UNVERIFIED", "详情装修出现多个素材入口，未进行选择。");
        return entries.length ? { ok: true, target: entries[0] } : null;
      }, timeout);
    }
    const gestureKey = Symbol.for("pagelens.temu.detail-click");
    if (kind === "detail-click-target") {
      if (!gestureToken || !/^[a-f\d-]{36}$/u.test(gestureToken)) return fail("UPLOAD_UNVERIFIED", "详情图片点击凭据无效。");
      const target = await detailTarget();
      if (!target.ok) return target;
      if (!foreground() || item !== imageItem(active)) return fail("MODAL_BLOCKED", "详情装修弹窗已切换。");
      globalThis[gestureKey] = { token: gestureToken, href, active, item, visible: new Set(entriesIn(document.body)), expires: Date.now() + 8000 };
      return target;
    }
    let entry;
    if (gestureToken) {
      const gesture = globalThis[gestureKey];
      if (!gesture || gesture.token !== gestureToken || gesture.href !== href || gesture.active !== active || gesture.item !== item ||
          gesture.expires < Date.now()) return fail("UPLOAD_UNVERIFIED", "详情图片点击凭据已变化。");
      delete globalThis[gestureKey];
      entry = await waitMenu(() => materialMenu(true, true).filter(node => !gesture.visible.has(node)), 2500);
      if (!entry) return fail("UPLOAD_CONTROL_MISSING", "点击图片组件后找不到详情装修的素材中心入口。");
    } else if (trustedHover) entry = await waitMenu(materialMenu, 900);
    else {
      const existing = new Set(materialMenu());
      const { x, y, width, height } = item.getBoundingClientRect();
      const mouse = { bubbles: true, cancelable: true, composed: true,
        relatedTarget: document.documentElement, clientX: x + width / 2, clientY: y + height / 2 };
      const pointer = { ...mouse, pointerId: 1, pointerType: "mouse", isPrimary: true };
      item.dispatchEvent(new PointerEvent("pointerover", pointer));
      item.dispatchEvent(new MouseEvent("mouseover", mouse));
      item.dispatchEvent(new PointerEvent("pointerenter", { ...pointer, bubbles: false }));
      item.dispatchEvent(new MouseEvent("mouseenter", { ...mouse, bubbles: false }));
      entry = await waitMenu(() => materialMenu().filter(node => !existing.has(node)), 900);
    }
    if (!entry) {
      if (trustedClickAvailable) return fail("DETAIL_TRUSTED_CLICK_REQUIRED", "详情图片组件需要浏览器点击。");
      if (!onPage()) return fail("PAGE_CHANGED", "Temu 商品页已切换。");
      if (!foreground() || item !== imageItem(active)) return fail("MODAL_BLOCKED", "详情装修弹窗已切换。");
      const label = unique([...item.querySelectorAll('span')].filter(node =>
        visible(node) && clean(node.textContent) === "图片" && !node.closest('[disabled],[aria-disabled="true"]')));
      if (!label) return fail("UPLOAD_CONTROL_MISSING", "找不到唯一可点击的详情装修图片组件。");
      const alreadyVisible = new Set(entriesIn(document.body));
      label.click();
      entry = await waitMenu(() => materialMenu(true).filter(node => !alreadyVisible.has(node)), 2500);
    }
    if (!entry) return fail("UPLOAD_CONTROL_MISSING", "点击图片组件后找不到详情装修的素材中心入口。");
    if (!entry.ok) return entry;
    if (!visible(entry.target) || !foreground() || item !== imageItem(active)) return fail("MODAL_BLOCKED", "详情装修入口已变化。");
    entry.target.click();
    const ready = await waitFor(() => {
      const currentOwner = decoration();
      if (!active.isConnected || !active.contains(item) || (currentOwner && currentOwner !== active)) {
        return fail("MODAL_BLOCKED", "详情装修弹窗已切换。");
      }
      const current = picker();
      if (!current) return null;
      if (modals().some(node => ![active, current].some(owned => owned === node || node.contains(owned)))) {
        return fail("MODAL_BLOCKED", "详情素材中心出现了其他弹窗。");
      }
      return { ok: true };
    });
    return ready || fail("UPLOAD_CONTROL_MISSING", "选择详情图片来源后素材中心尚未打开。");
  }
}
