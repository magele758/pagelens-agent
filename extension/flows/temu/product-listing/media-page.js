/** Read and operate the material picker only while the new Temu draft remains open. */
export async function temuMediaPage({ href, kind, key, filenames = [], previous = [], expected = [], name, localFilename, baseline,
  added, approvedNames, verifySlots = false, reorderUploaded = false, trustedHover = false, trustedClickAvailable = false,
  gestureToken, uploadToken, previouslySelected = [], verifyNativeFilter = false, duplicateOnly = false }) {
  const onPage = () => window === window.top && location.origin === "https://agentseller.temu.com" &&
    location.pathname === "/goods/edit" && location.href === href;
  const clean = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden");
  const fail = (code, message) => ({ ok: false, code, message });
  const modalSelector = '[class*="MDL_inner_"],dialog[open],[role="alertdialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]';
  const modals = () => [...document.querySelectorAll(modalSelector)].filter(visible);
  const unique = items => items.length === 1 ? items[0] : null;
  const generatedFilename = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}-[1-9]\d?\.(?:jpe?g|png|webp)$/iu;
  const uploadKey = "pagelensTemuSingleUpload";
  const priorSelection = JSON.stringify(previouslySelected.map(card => [card.identity, card.src]));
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
  if (kind === "open" || kind === "inspect" || kind === "arm-single-upload") {
    const input = unique([...dialog.querySelectorAll('[class*="UPD_outerWrapper_"] input[type="file"]')].filter(node => !node.disabled));
    if (!input) {
      return fail("UPLOAD_CONTROL_MISSING", "素材中心没有唯一可用的本地图片上传控件。");
    }
    const parts = [];
    for (let node = input; node && node !== document.body; node = node.parentElement) {
      parts.unshift(`${node.localName}:nth-child(${[...node.parentElement.children].indexOf(node) + 1})`);
    }
    const selector = `body > ${parts.join(" > ")}[type="file"]`;
    if (kind === "arm-single-upload") {
      if (filenames.length !== 1 || filenames[0] !== name || name !== localFilename?.replace(/\.[^.]+$/u, "") ||
          !generatedFilename.test(localFilename || "") || !/^[a-f\d-]{36}$/u.test(uploadToken || "") || count !== baseline)
        return fail("UPLOAD_UNVERIFIED", "无法核对单张图片的上传来源。");
      const armed = { uploadToken, href, key, dialog, baseline, localFilename, priorSelection, expires: Date.now() + 30_000, observed: false };
      const abort = new AbortController();
      const previousArm = globalThis[uploadKey];
      previousArm?.dispose();
      const timer = setTimeout(() => armed.dispose(), 30_000);
      armed.dispose = () => {
        abort.abort();
        clearTimeout(timer);
        if (globalThis[uploadKey] === armed) delete globalThis[uploadKey];
      };
      input.addEventListener("change", () => {
        armed.observed = picker() === dialog && selected(dialog)?.count === baseline &&
          input.files?.length === 1 && input.files[0].name === localFilename;
      }, { capture: true, once: true, signal: abort.signal });
      globalThis[uploadKey] = armed;
    }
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
  if (kind === "select-verified-details") return await selectVerifiedDetails();
  if (kind === "select-new") {
    const addedByTemu = count - baseline;
    const verifyNativeSelection = addedByTemu === 1 && filenames.length === 1 &&
      expected.length === 1 && expected[0].nativeDuplicate === true;
    const verifyAutoSelection = reorderUploaded && Number.isInteger(addedByTemu) &&
      addedByTemu > 0 && addedByTemu <= filenames.length;
    if (!filenames.length || filenames.length > available + (verifyAutoSelection || verifyNativeSelection ? addedByTemu : 0) ||
        new Set(filenames).size !== filenames.length || (!verifyAutoSelection && !verifyNativeSelection && count !== baseline) ||
        (isOrdered || verifyAutoSelection) &&
          (expected.length !== filenames.length || new Set(expected.map(card => card.identity)).size !== expected.length)) {
      return fail("UPLOAD_UNVERIFIED", "当前素材选择或上传文件名与计划不一致。");
    }
    const existing = new Set(previous.map(card => card.identity));
    const approved = new Map(expected.map(card => [card.filename, card]));
    const find = name => {
      const accepted = approved.get(name);
      const matches = mediaCards(dialog).filter(card => card.filename === name && (accepted ?
        card.libraryFilename === (accepted.libraryFilename ?? name) && (!accepted.src || card.src === accepted.src) &&
          (card.identity === accepted.identity || accepted.nativeDuplicate && !card.materialId && accepted.src === card.src &&
            (!verifyNativeFilter && !verifyNativeSelection || uniqueNativeMaterialId(dialog) === accepted.identity)) :
        card.libraryFilename === name && !existing.has(card.identity)));
      const card = unique(matches);
      return card && accepted?.nativeDuplicate ? { ...card, identity: accepted.identity, nativeDuplicate: true } : card;
    };
    const cards = filenames.map(find);
    if (cards.some(card => !card)) return fail("UPLOAD_PENDING", "尚未出现所有新上传的素材卡片。");
    if (verifyNativeSelection) {
      const [card] = cards;
      if (!(isOrdered ? card.slot === count : card.checked)) {
        return fail("UPLOAD_UNVERIFIED", "Temu 新增的素材选择与本次筛选结果不一致。");
      }
      return { ok: true, count, ordered: isOrdered, media: [receipt({ ...card, nativeDuplicate: true })] };
    }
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
      const waitMs = detail && approved.get(name)?.src ? 4500 : 2500;
      if (!await waitFor(() => {
        if (picker() !== dialog || foreignModals().length || selected(dialog)?.count !== slot) return false;
        if (!verifySlots) return true;
        const readback = find(name);
        return isOrdered ? readback?.slot === slot : readback?.checked;
      }, waitMs)) {
        const readback = picker() === dialog && !foreignModals().length ? selected(dialog) : null;
        const state = readback ? "预计 " + slot + " 张，已选 " + Math.min(readback.count, 99) + " 张" : "原素材对话框未回读";
        return fail("UPLOAD_UNVERIFIED", "没有核对到刚上传的图片进入选择列表（" + state + "）。");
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

  async function selectVerifiedDetails() {
    const imageKey = source => {
      try {
        const url = new URL(source);
        return url.protocol === "https:" ? url.origin + url.pathname.replace(/\/\d{2,4}x(?:\d{2,4})?$/u, "") : "";
      } catch { return ""; }
    };
    const sources = expected.map(card => imageKey(card.src));
    if (!detail || baseline !== 0 || count !== baseline || !expected.length || expected.length > available ||
        expected.length !== filenames.length || new Set(filenames).size !== filenames.length ||
        expected.some((card, index) => !card.identity || card.filename !== filenames[index] || !sources[index]) ||
        new Set(expected.map(card => card.identity)).size !== expected.length || new Set(sources).size !== sources.length) {
      return fail("UPLOAD_UNVERIFIED", "详情选图范围与已核对的主图库不一致。");
    }
    const samePicker = () => picker() === dialog && !foreignModals().length && !uploadLists(dialog).length;
    const find = (card, index) => {
      const matching = materialLibraryCards(dialog).flatMap(tile => {
        const img = materialPreview(tile);
        return img && imageKey(materialSource(img)) === sources[index] ? [{ tile, img }] : [];
      });
      const found = unique(matching);
      if (!found) return null;
      const id = materialIdentity(found.tile);
      const label = materialLabel(found.tile).replace(/\.(?:jpe?g|png|webp)$/iu, "");
      if ((/^\d{5,30}$/u.test(card.identity) && id && id !== card.identity) ||
          (label && card.libraryFilename && label !== card.libraryFilename && id !== card.identity)) return null;
      return found;
    };
    const warmed = new Set();
    let refreshed = false;
    const ready = await waitFor(() => {
      if (!samePicker() || selected(dialog)?.count !== baseline) {
        return fail("MODAL_BLOCKED", "查找详情图片时素材中心状态已变化。");
      }
      const cards = expected.map(find);
      if (cards.every(Boolean)) return { ok: true };
      if (!warmMaterialCard(dialog, (filename, tile) => expected.some(card =>
        (filename && filename === card.libraryFilename) || materialIdentity(tile) === card.identity), warmed) && !refreshed) {
        refreshed = refreshLibrary(dialog);
      }
      return null;
    }, 3500);
    if (ready && !ready.ok) return ready;
    const nameInput = () => unique([...dialog.querySelectorAll('input[placeholder="请输入素材名称"]')].filter(visible));
    async function searchExact(card, index) {
      const name = card.libraryFilename;
      const input = nameInput();
      const block = input?.closest('[class*="IPT_inputBlock_"]');
      const button = block && unique([...block.querySelectorAll('[data-testid="beast-core-icon-search"]')].filter(visible));
      if (!samePicker() || selected(dialog)?.count !== index || !input || input.disabled || input.readOnly ||
          !button || button.closest('[disabled],[aria-disabled="true"]') ||
          typeof name !== "string" || !/^[A-Za-z0-9][\w.-]{0,179}$/u.test(name)) return null;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      await new Promise(resolve => setTimeout(resolve, 70));
      if (!samePicker() || selected(dialog)?.count !== index || nameInput() !== input || input.value !== name ||
          !visible(button) || !block.contains(button) || button.closest('[disabled],[aria-disabled="true"]')) return null;
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
      return await waitFor(() => {
        if (!samePicker() || selected(dialog)?.count !== index || nameInput()?.value !== name) {
          return fail("MODAL_BLOCKED", "搜索详情图片时素材中心状态已变化。");
        }
        const totals = new Set([...dialog.querySelectorAll('div,span,p,li[class*="PGT_totalText_"]')].filter(visible)
          .map(node => /^共有\s*(\d+)\s*条$/u.exec(clean(node.innerText || node.textContent))?.[1]).filter(Boolean));
        const match = find(card, index);
        if (totals.size === 1 && totals.has("1") && materialLibraryCards(dialog).length === 1 && match) return match;
        warmMaterialCard(dialog, (filename, tile) => filename === name || materialIdentity(tile) === card.identity, warmed);
        return null;
      }, 4500);
    }
    for (const [index, card] of expected.entries()) {
      const match = find(card, index) || await searchExact(card, index);
      if (match?.ok === false) return match;
      if (!match) return fail("UPLOAD_DUPLICATE_UNVERIFIED", "详情素材中心未唯一找到本次批准的对应图片。");
      if (!samePicker() || selected(dialog)?.count !== index || materialSelection(match.tile).checked) {
        return fail("UPLOAD_UNVERIFIED", "详情素材或已选图片在加入前已变化。");
      }
      match.img.click();
      const read = await waitFor(() => {
        if (!samePicker()) return fail("MODAL_BLOCKED", "详情素材中心已切换。");
        const currentCount = selected(dialog)?.count;
        if (typeof currentCount === "number" && (currentCount < index || currentCount > index + 1)) {
          return fail("UPLOAD_UNVERIFIED", "详情图片的选择数量超出本轮范围。");
        }
        const current = find(card, index);
        const priorVisibleSelections = expected.slice(0, index).every((previous, slot) => {
          const present = find(previous, slot);
          return !present || materialSelection(present.tile).checked;
        });
        return currentCount === index + 1 && current && materialSelection(current.tile).checked &&
          priorVisibleSelections ? { ok: true } : null;
      }, 3500);
      if (!read?.ok) return read || fail("UPLOAD_UNVERIFIED", "没有核对到本次指定的详情图片进入选择列表。");
    }
    return { ok: true, media: expected.map(receipt) };
  }

  function receipt({ identity, filename, libraryFilename, src, nativeDuplicate }) {
    return { identity, filename, libraryFilename, src, ...(nativeDuplicate && { nativeDuplicate: true }) };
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
      isActiveUploadList(portal) && uploadListHeader(portal));
  }

  function uploadListHeader(portal) {
    return unique([...portal.querySelectorAll('[class*="PP_popoverContent_"] [class*="index-module_modalContainer"] header')]
      .filter(header => visible(header) && clean(header.textContent) === "上传列表"));
  }

  function hitsButton(button) {
    const { left, top, width, height } = button.getBoundingClientRect();
    if (width < 2 || height < 2) return false;
    return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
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
    const armed = globalThis[uploadKey];
    const ownedSingle = !batch && Boolean(armed && uploadToken && armed.uploadToken === uploadToken &&
      armed.href === href && armed.key === key && armed.dialog === dialog && armed.baseline === baseline &&
      armed.localFilename === localFilename && armed.priorSelection === priorSelection && armed.observed && armed.expires > Date.now());
    if (ownedSingle) armed.dispose();
    let cropped = false;
    let cropUploadList;
    let savedAt = 0;
    let refreshed = false;
    let closingList;
    let lastCard;
    let lastBatch;
    let nextRefresh = Date.now();
    let refreshCount = 0;
    let duplicateDismissed = false;
    let filteredDuplicates = false;
    let renamedDuplicate;
    let nativeSingleDuplicate;
    let observedSingleDuplicate;
    let duplicateFilterState = "";
    const warmedDuplicateCards = new Set();
    const duplicateSources = new Map();
    // Library cards can append a thumbnail size path to the uploaded image URL.
    const imageKey = src => src.replace(/\/\d{2,4}x(?:\d{2,4})?$/u, "");
    const bySource = (filename, cards = mediaCards(dialog, true)) => cards
      .filter(card => imageKey(card.src) === duplicateSources.get(filename))
      .map(card => ({ ...card, filename }));
    let duplicateLibraryReadyAt = 0;
    function unverifiedDuplicate() {
      const fallback = "已关闭重复上传提示，素材中心没有可唯一核对的同款图片。";
      if (!observedSingleDuplicate) return fail("UPLOAD_DUPLICATE_UNVERIFIED", fallback);
      const { filename, src } = observedSingleDuplicate;
      const tiles = materialLibraryCards(dialog);
      const aliases = tiles.filter(tile => clean(materialLabel(tile)).replace(/\.(?:jpe?g|png|webp)$/iu, "") === filename);
      const visibleAliases = [...dialog.querySelectorAll("span,div,p,[title]")].filter(node => visible(node) &&
        !node.childElementCount && clean(node.getAttribute("title") || node.textContent).replace(/\.(?:jpe?g|png|webp)$/iu, "") === filename);
      const thumbnails = aliases.map(materialPreview).filter(Boolean);
      const matching = src ? thumbnails.filter(img => imageKey(materialSource(img)) === src).length : 0;
      const amount = size => size > 99 ? "99+" : String(size);
      return fail("UPLOAD_DUPLICATE_UNVERIFIED", fallback +
        `核对结果（弹窗缩略图${src ? "有" : "无"}，${renamedDuplicate || nativeSingleDuplicate ? duplicateFilterState || "筛选未读取" : "同名复用"}，` +
        `卡片${amount(tiles.length)}，同名标签${amount(visibleAliases.length)}，同名卡片${amount(aliases.length)}，` +
        `有效缩略图${amount(thumbnails.length)}，同源缩略图${amount(matching)}）。`);
    }
    const outcome = await waitFor(() => {
      if (picker() !== dialog) return fail("MODAL_BLOCKED", "处理上传时素材中心已切换。");
      const alert = [...document.querySelectorAll('[role="alert"],[data-testid*="toast" i],[class*="Toast_content"]')]
        .filter(visible).map(node => clean(node.textContent))
        .find(message => /图片|裁剪/u.test(message) && /失败|不符合|不支持|超出|不能|无效/u.test(message));
      if (alert) return fail("UPLOAD_REJECTED", alert.slice(0, 180));
      const extra = foreignModals();
      // Temu may place the crop dialog in a portal or nest it within the picker.
      const crop = withTitle("裁剪", (node, title) => hasTitle(node, title) || hasTitle(node, "图片裁剪"));
      const upload = withTitle("本地上传") || withTitle("上传图片");
      const duplicateTitle = "素材中心已有如下素材，无需重复上传";
      const duplicate = withTitle(duplicateTitle, (modal, title) => hasTitle(modal, title) || duplicateTitles(modal, title).length);
      const lists = uploadLists(dialog);
      if (lists.length > 1) return fail("MODAL_BLOCKED", "素材中心出现多个上传列表，需要核对。");
      const [list] = lists;
      const liveCrop = !batch && crop && crop !== dialog && crop !== known &&
        Number.isInteger(initialCount) && selected(dialog)?.count === initialCount;
      const cropList = list && !duplicate && !duplicateDismissed &&
        (liveCrop && (!cropUploadList || cropUploadList === list) || cropped && cropUploadList === list);
      const closedCropList = cropUploadList && !isActiveUploadList(cropUploadList) ? cropUploadList : null;
      const allowedList = cropList ? list : closedCropList;
      const listHeader = allowedList && uploadListHeader(allowedList);
      const listModal = node => listHeader && allowedList.contains(node) && node.contains(listHeader);
      const unknown = extra.find(node => !listModal(node) &&
        ![crop, upload, duplicate].some(owned => owned && (node === owned || node.contains(owned))));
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
        const renamed = ownedSingle && !sameFile && view && items.length === 1 &&
          generatedFilename.test(filename || "") && generatedFilename.test(localFilename || "");
        filteredDuplicates = Boolean(batch && allDuplicates && view);
        if (!(sameFile || matchedBatch || filteredDuplicates || renamed) || !close || !Number.isInteger(initialCount) ||
            selected(dialog)?.count !== initialCount) {
          return fail("UPLOAD_UNVERIFIED", "Temu 的重复素材提示与本次上传的文件不一致。");
        }
        for (const item of items) if (item.src) duplicateSources.set(stem(item.filename), imageKey(item.src));
        if (!batch && filename)
          observedSingleDuplicate = { filename: stem(filename), src: duplicateSources.get(stem(filename)) };
        if (renamed) renamedDuplicate = observedSingleDuplicate;
        if (ownedSingle && sameFile && view) {
          nativeSingleDuplicate = {
            ...observedSingleDuplicate,
            previousFilters: materialIdInputs(dialog).map(input => clean(input.value)),
          };
        }
        duplicateDismissed = true;
        lastCard = null;
        (filteredDuplicates || renamedDuplicate || nativeSingleDuplicate ? view : close).click();
        return null;
      }
      if (duplicateOnly && !duplicateDismissed && [crop, upload].some(area => area && area !== dialog && area !== known)) {
        return fail("UPLOAD_UNVERIFIED", "Temu 未提供原图库图片的重复素材提示，停止处理现有图片。");
      }
      if (crop && crop !== dialog && crop !== known && !cropped && !duplicateDismissed) {
        const confirm = enabledButton(crop, "确认裁剪");
        if (confirm) {
          if (list && !(cropList && hitsButton(confirm))) return fail("MODAL_BLOCKED", "无法核对上传列表前方的「确认裁剪」按钮。");
          if (cropList) cropUploadList = list;
          cropped = true;
          confirm.click();
        }
        return null;
      }
      const saveArea = crop || upload;
      if (saveArea && saveArea !== dialog && saveArea !== known && !savedAt && !duplicateDismissed) {
        const save = enabledButton(saveArea, "保存");
        if (save) {
          if (list && (crop || cropped) && !(cropList && hitsButton(save)))
            return fail("MODAL_BLOCKED", "无法核对上传列表前方的「保存」按钮。");
          savedAt = Date.now();
          save.click();
        }
        return null;
      }
      if (extra.some(node => !listModal(node))) return null;
      if (closingList && isActiveUploadList(closingList)) return null;
      if (list) {
        closingList = list;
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
        const waitMs = nativeSingleDuplicate ? 6500 : duplicateSources.size || renamedDuplicate ? 4500 : 1200;
        const timedOut = Date.now() - duplicateLibraryReadyAt >= waitMs;
        const selection = selected(dialog);
        const nativeCard = nativeSingleDuplicate && unique(duplicateList(nativeSingleDuplicate, selection?.count) || []);
        const checkedByTemu = selection?.count === initialCount + 1 && nativeCard &&
          (isOrdered ? nativeCard.slot === selection.count : nativeCard.checked);
        if (selection?.count !== initialCount && !checkedByTemu) {
          lastCard = null;
          if (!timedOut) return null;
          const state = selection ? "读回 " + Math.min(selection.count, 99) + " 张" : "计数未核实";
          const proof = nativeSingleDuplicate ? "（开始 " + Math.min(initialCount, 99) + " 张，" + state + "，" +
            (duplicateFilterState || "筛选未读取") + (nativeCard?.checked ? "，筛选素材已选" : "") + "）" : "";
          return fail("UPLOAD_UNVERIFIED", "关闭重复素材提示后，无法核对原有图片选择。" + proof);
        }
        const filtered = renamedDuplicate && duplicateList();
        // A single server-reported existing alias plus its exact canonical
        // image source also identifies the card when this picker omits the
        // ID filter/counter. Never use a name-only scan of the unfiltered library.
        const exactSource = renamedDuplicate?.src && mediaCards(dialog, true).filter(card =>
          card.libraryFilename === renamedDuplicate.filename && imageKey(card.src) === renamedDuplicate.src);
        const card = nativeSingleDuplicate
          ? nativeCard
          : renamedDuplicate
          ? unique((filtered || exactSource || []).filter(card => card.libraryFilename === renamedDuplicate.filename &&
              (!renamedDuplicate.src || imageKey(card.src) === renamedDuplicate.src)).map(card => ({ ...card, filename: name })))
          : unique(duplicateSources.has(name) ? bySource(name) : mediaCards(dialog, true).filter(card => card.libraryFilename === name));
        if (!card && renamedDuplicate?.src)
          warmMaterialCard(dialog, filename => filename === renamedDuplicate.filename, warmedDuplicateCards);
        if (!card && !renamedDuplicate && !nativeSingleDuplicate && !refreshed && duplicateSources.size) refreshed = refreshLibrary(dialog);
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
      if (card && card.identity === lastCard?.identity && card.src === lastCard?.src) {
        return duplicateOnly ? fail("UPLOAD_UNVERIFIED", "Temu 未提供原图库图片的重复素材提示。") : { ok: true, card: receipt(card) };
      }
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

    function duplicateList(nativeSingle, selectedCount) {
      const inputs = materialIdInputs(dialog);
      const filter = unique(inputs);
      const unresolved = reason => { duplicateFilterState = reason; return null; };
      if (!filter) return unresolved(inputs.length ? "多个素材编号筛选框" : "缺少素材编号筛选框");
      const ids = clean(filter?.value).split(/[\s,，]+/u);
      if (ids.length !== requested.length || new Set(ids).size !== ids.length || ids.some(id => !/^\d{5,30}$/u.test(id)))
        return unresolved("筛选框未回读到指定数量的素材编号");
      if (nativeSingle?.previousFilters.includes(ids[0])) return unresolved("未观察到新的素材编号筛选");
      const counts = new Set([...dialog.querySelectorAll("div,span,p")].filter(visible)
        .map(node => /^共有\s*(\d+)\s*条$/u.exec(clean(node.innerText || node.textContent))?.[1]).filter(Boolean));
      if (counts.size !== 1 || !counts.has(String(ids.length))) return unresolved("筛选结果总数未通过核对");
      const tiles = materialLibraryCards(dialog);
      if (tiles.some(tile => /^\d{5,30}$/u.test(materialIdentity(tile)) && !ids.includes(materialIdentity(tile))))
        return unresolved("筛选编号和卡片编号不符");
      if (nativeSingle) {
        const tile = unique(tiles);
        if (!tile) return unresolved("原生筛选未显示唯一素材卡片");
        const tileId = materialIdentity(tile);
        if (tileId && tileId !== ids[0]) return unresolved("筛选编号和卡片编号不符");
        const libraryFilename = clean(materialLabel(tile)).replace(/\.(?:jpe?g|png|webp)$/iu, "");
        const proof = materialSelection(tile);
        const thumbnail = materialPreview(tile);
        if (!thumbnail) {
          warmMaterialCard(dialog, (_name, candidate) => candidate === tile, warmedDuplicateCards);
          return unresolved("原生筛选卡片的缩略图尚未加载");
        }
        const src = materialSource(thumbnail);
        if (!src || (nativeSingle.src && imageKey(src) !== nativeSingle.src)) return unresolved("缩略图来源与弹窗不符");
        if (libraryFilename !== nativeSingle.filename && !tileId) {
          // Temu may omit the card's ID after picking this result for us.
          const priorIds = new Set(previouslySelected.map(card => clean(card.identity)).filter(Boolean));
          const priorSources = new Set(previouslySelected.map(card => imageKey(clean(card.src))).filter(Boolean));
          const exactBaseline = previouslySelected.length === initialCount &&
            priorIds.size === initialCount && priorSources.size === initialCount &&
            !priorIds.has(ids[0]) && !priorSources.has(imageKey(src));
          const alreadySelected = selectedCount === initialCount + 1 &&
            (isOrdered ? proof.slot === selectedCount : proof.checked);
          const readyToSelect = selectedCount === initialCount && !proof.checked;
          if (!exactBaseline) return unresolved("原选择或新素材来源未通过核对");
          if (!(alreadySelected || readyToSelect)) return unresolved("素材选择未到预期（开始 " + Math.min(initialCount, 99) +
            " 张，前序已核对 " + Math.min(previouslySelected.length, 99) + " 张，读回 " +
            (Number.isInteger(selectedCount) ? Math.min(selectedCount, 99) : "未知") +
            "，筛选卡片" + (proof.checked ? "已选" : "未选") + (proof.slot ? "，第 " + proof.slot + " 槽" : "") + "）");
        }
        duplicateFilterState = "已核对原生筛选的唯一素材";
        return [{ filename: name, libraryFilename, identity: ids[0], src, ...proof, nativeDuplicate: true }];
      }
      const cards = mediaCards(dialog, true);
      if (cards.length !== ids.length) {
        // Filtering can reveal old upload names and thumbnails that load only when visible.
        // Warm solely within the exact filtered set; selecting still requires a source match.
        warmMaterialCard(dialog, (_filename, tile) => ids.includes(materialIdentity(tile)) || tiles.length === ids.length,
          warmedDuplicateCards);
        return unresolved("可读取的卡片数与筛选结果总数不符");
      }
      if (cards.some(card => /^\d{5,30}$/u.test(card.identity) && !ids.includes(card.identity)))
        return unresolved("筛选编号和素材回读编号不符");
      duplicateFilterState = "筛选编号和结果数量已核对";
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

  function materialIdInputs(dialog) {
    return [...dialog.querySelectorAll('input[placeholder="请输入素材ID"]')].filter(visible);
  }

  function uniqueNativeMaterialId(dialog) {
    const filter = unique(materialIdInputs(dialog));
    const tiles = materialLibraryCards(dialog);
    const count = new Set([...dialog.querySelectorAll("div,span,p")].filter(visible)
      .map(node => /^共有\s*(\d+)\s*条$/u.exec(clean(node.innerText || node.textContent))?.[1]).filter(Boolean));
    const id = clean(filter?.value);
    return count.size === 1 && count.has("1") && tiles.length === 1 && /^\d{5,30}$/u.test(id) ? id : "";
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

  function materialSelection(card) {
    const marker = unique([...card.querySelectorAll('[class*="index-module_checkedIcon__"]')].filter(visible));
    const selectedOrder = clean(marker?.innerText || marker?.textContent);
    const checked = card.matches('[class*="index-module_checked__"]');
    const slot = checked && /^\d{1,3}$/u.test(selectedOrder) ? Number(selectedOrder) : null;
    return { checked, slot };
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
      const materialId = materialIdentity(card);
      const identity = materialId || src;
      const { checked, slot } = materialSelection(card);
      for (const filename of candidates) {
        found.set(filename + "\0" + libraryFilename + "\0" + identity, { filename, libraryFilename, identity, materialId, src, checked, slot, target: image });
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
