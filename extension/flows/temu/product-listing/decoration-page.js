/** Edit only the independent details decoration dialog on a scoped Temu draft. */
export async function temuDecorationPage({ href, description = "", kind = "fill", hasImages, images = [], expectedImageCount,
  textPosition, before, from }) {
  const clean = value => String(value ?? "").replace(/\s+/gu, " ").trim();
  const onPage = () => window === window.top && location.origin === "https://agentseller.temu.com" &&
    location.pathname === "/goods/edit" && location.href === href;
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden");
  const fail = (code, message) => ({ ok: false, code, message });
  const root = document.getElementById("page_container_id");
  const modalSelector = '[class*="MDL_inner_"],dialog[open],[role="alertdialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]';
  const modals = () => [...document.querySelectorAll(modalSelector)].filter(visible);
  const unique = items => items.length === 1 ? items[0] : null;
  const exact = (area, selector, label) => unique([...area.querySelectorAll(selector)]
    .filter(node => visible(node) && !node.disabled && node.getAttribute("aria-disabled") !== "true" && clean(node.textContent) === label));
  const buttons = 'button,[role="button"]';
  const decoration = () => {
    const candidates = modals().filter(node => [...node.querySelectorAll('h1,h2,h3,[role="heading"],span,div')]
      .some(heading => visible(heading) && heading.childElementCount === 0 && clean(heading.textContent) === "详情页装修"));
    return unique(candidates.filter(node => !candidates.some(other => node !== other && node.contains(other))));
  };
  const textControl = dialog => unique([...dialog.querySelectorAll('textarea[placeholder="请输入"]')]
    .filter(node => visible(node) && !node.disabled && !node.readOnly));
  const isOnlyDecoration = dialog => dialog && modals().every(node => node === dialog || node.contains(dialog));

  function imageIdentity(source) {
    try {
      const url = new URL(source);
      return url.protocol === "https:" ? url.origin + url.pathname.replace(/\/\d{2,4}x(?:\d{2,4})?$/u, "") : "";
    } catch { return ""; }
  }

  function imagesVerified(dialog) {
    if (!images.length) return hasImages !== true;
    const present = new Set([...dialog.querySelectorAll("img[src]")].filter(visible)
      .map(node => imageIdentity(node.currentSrc || node.src)).filter(Boolean));
    return images.every(source => present.has(imageIdentity(source)));
  }

  async function waitFor(resolve) {
    const deadline = Date.now() + 3000;
    do {
      if (!onPage()) return null;
      const result = resolve();
      if (result) return result;
      await new Promise(next => setTimeout(next, 45));
    } while (Date.now() < deadline);
    return null;
  }

  async function cancel(dialog) {
    if (decoration() !== dialog || !isOnlyDecoration(dialog)) return false;
    const button = exact(dialog, buttons, "取消");
    if (!button) return false;
    button.click();
    const done = await waitFor(() => {
      if (!decoration()) return { closed: true };
      const match = unique([...document.querySelectorAll("div,span,p")].filter(node =>
        visible(node) && !node.childElementCount && clean(node.textContent) === "确认直接退出吗？当前已填写内容将不会被保存"));
      // This confirmation is outside the decoration dialog on the live page.
      const confirmation = match && modals().filter(node => node.contains(match) && !node.contains(dialog));
      const area = confirmation && unique(confirmation.filter(node =>
        !confirmation.some(other => node !== other && node.contains(other))));
      const confirm = area && exact(area, buttons, "确认");
      return confirm && { confirm };
    });
    if (!done || done.closed) return Boolean(done);
    done.confirm.click();
    return Boolean(await waitFor(() => !decoration()));
  }

  function boundedText(input, value) {
    if (input.maxLength < 0 || value.length <= input.maxLength) return value;
    const prefix = value.slice(0, input.maxLength).replace(/[\uD800-\uDBFF]$/u, "");
    return prefix.trimEnd();
  }

  const expected = images.map(imageIdentity);
  const exactSourceProof = expected.length === expectedImageCount && new Set(expected).size === expectedImageCount &&
    expected.every(source => /^https:\/\/(?:[a-z\d-]+\.)*kwcdn\.com\//iu.test(source));
  const orderMatches = (a, b) => Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);
  const beforeText = (photos, paragraph) => {
    const positions = new Set();
    const reader = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    for (let node = reader.nextNode(); node; node = reader.nextNode()) {
      if (clean(node.textContent)) positions.add(photos.filter(photo =>
        photo.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).length);
    }
    return positions.size === 1 ? [...positions][0] : null;
  };
  const plainText = node => String(node.textContent ?? "").replace(/\r\n?/gu, "\n");
  const savedPreviewTextVerified = (preview, photos, paragraph, control) => {
    if (clean(preview.textContent) === clean(description)) return true;

    const textNodes = [];
    const reader = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
    for (let node = reader.nextNode(); node; node = reader.nextNode()) {
      if (clean(node.textContent)) textNodes.push(node);
    }
    const label = unique(textNodes.filter(node => clean(node.textContent) === "页面预览" &&
      visible(node.parentElement) && !paragraph.contains(node)));
    if (!label) return false;

    // The native heading precedes a single sibling body that owns every approved image and the exact paragraph.
    for (let header = label, depth = 0; header && header !== preview && depth < 5; header = header.parentElement, depth++) {
      if (clean(header.textContent) !== "页面预览") break;
      let body = header.nextSibling;
      while (body && (body.nodeType === Node.COMMENT_NODE || body.nodeType === Node.TEXT_NODE && !clean(body.textContent)))
        body = body.nextSibling;
      if (body?.nodeType !== Node.ELEMENT_NODE || !visible(body) || !body.contains(paragraph) ||
          !photos.every(photo => body.contains(photo)) || clean(body.textContent) !== clean(description)) continue;
      const followingText = textNodes.filter(node => node !== label && !body.contains(node));
      if (!followingText.length) return true;
      // The saved native preview may share its wrapper with the editor instructions and launch button.
      const editorLabels = ["装修详情页", "可添加文字图片", "开始装修", "更多功能开发中，敬请期待"];
      const open = exact(control, "button", "开始装修");
      return followingText.length === editorLabels.length && Boolean(open?.contains(followingText[2])) &&
        followingText.every((node, index) => visible(node.parentElement) && clean(node.textContent) === editorLabels[index] &&
          Boolean(body.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
    }
    return false;
  };

  function savedPreviewStructure(preview, photos, paragraph) {
    const textNodes = [];
    const reader = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
    for (let index = 0, node = reader.nextNode(); node; index++, node = reader.nextNode()) {
      if (index >= 256) return "预览节点超过结构诊断范围。";
      if (clean(node.textContent)) textNodes.push(node);
    }
    const headings = textNodes.filter(node => clean(node.textContent) === "页面预览" && !paragraph.contains(node));
    const visibleHeadings = headings.filter(node => visible(node.parentElement));
    const title = unique(visibleHeadings);
    let body = paragraph;
    for (let depth = 0; body && body !== preview && depth < 12 && !photos.every(photo => body.contains(photo)); depth++)
      body = body.parentElement;
    if (!body || !photos.every(photo => body.contains(photo))) return "未识别到图片与说明共用的预览容器。";

    let relation = "标题未唯一确认";
    if (title && body.contains(title)) relation = "标题位于内容区内";
    else if (title) {
      relation = "标题和内容分属其他分支";
      for (let header = title, depth = 0; header && header !== preview && depth < 8; header = header.parentElement, depth++) {
        if (clean(header.textContent) !== "页面预览") break;
        let next = header.nextSibling;
        while (next && (next.nodeType === Node.COMMENT_NODE || next.nodeType === Node.TEXT_NODE && !clean(next.textContent)))
          next = next.nextSibling;
        if (next === body || next?.nodeType === Node.ELEMENT_NODE && next.contains(body)) {
          relation = next === body ? "标题紧邻内容区" : "标题紧邻内容区的外层容器";
          break;
        }
        if (header.parentElement === body.parentElement) relation = "标题和内容同层但不紧邻";
      }
    }
    const extra = textNodes.filter(node => !paragraph.contains(node) && !headings.includes(node));
    const cssHidden = extra.filter(node => {
      const parent = node.parentElement;
      const style = getComputedStyle(parent);
      return !parent.getClientRects().length || ['hidden', 'collapse'].includes(style.visibility) || style.opacity === '0';
    });
    const visibleExtra = extra.filter(node => !cssHidden.includes(node) && visible(node.parentElement));
    const formatCount = size => size > 9 ? "9+" : String(size);
    const inside = visibleExtra.filter(node => body.contains(node)).length;
    return `预览结构。可见标题 ${formatCount(visibleHeadings.length)} 个，非可见标题 ${formatCount(headings.length - visibleHeadings.length)} 个。${relation}。` +
      `说明${body === paragraph ? "与图片共用容器" : "有独立节点"}。其他可见文字节点区内 ${formatCount(inside)}、区外 ${formatCount(visibleExtra.length - inside)}，` +
      `样式不可见 ${formatCount(cssHidden.length)}，其余非可见 ${formatCount(extra.length - visibleExtra.length - cssHidden.length)}。`;
  }

  function inspectExisting() {
    if (!root || modals().length) return fail("MODAL_BLOCKED", "无法核对当前商品的已保存详情。");
    if (!Number.isSafeInteger(expectedImageCount) || expectedImageCount < 1 || expectedImageCount > 10 || !clean(description))
      return fail("DECORATION_UNVERIFIED", "本轮没有可核对的原始详情资料。");
    const controls = [...root.querySelectorAll('[class^="decoration_operate__"]')].filter(visible);
    const control = unique(controls);
    if (!control) return fail("DECORATION_UNVERIFIED", "未定位到当前商品的唯一详情图文区域。");
    for (let area = control.parentElement, depth = 0; area && area !== root && depth < 5; area = area.parentElement, depth++) {
      const previews = [...area.querySelectorAll('[class^="decoration_preview__"]')].filter(visible);
      if (!previews.length) continue;
      const preview = unique(previews);
      if (!preview) return fail("DECORATION_UNVERIFIED", "发现多个详情预览区域，无法绑定到当前草稿。");
      const available = [...area.querySelectorAll('img[src]')].filter(node => visible(node) &&
        !node.closest('button,[role="button"],[aria-busy="true"]'));
      const emptyPhoto = node => {
        const marker = node.parentElement?.closest('[class*="Empty_emptyContainer_"]');
        return marker?.closest('[class^="decoration_preview__"]') === preview && visible(marker) && node.matches('[class*="Empty_emptyImg_"]') &&
          clean(marker.innerText || marker.textContent) === "暂未编辑详情页" &&
          imageIdentity(node.currentSrc || node.src) === "https://bstatic.kwcdn.com/static/temu-sca-goods/e3a42165ac5550642755.png";
      };
      const empty = available.some(emptyPhoto);
      if (empty && available.length === 1) return { ok: true, status: "empty" };
      if (empty) return fail("DECORATION_OCCUPIED", "详情空白提示旁还有图片，无法核对当前草稿的详情内容。");
      const photos = available.filter(node => preview.contains(node));
      const uploaded = photos.map(node => imageIdentity(node.currentSrc || node.src));
      const matches = [...preview.querySelectorAll("p,div,span")].filter(node => visible(node) &&
        clean(node.innerText || node.textContent) === clean(description) &&
        ![...node.children].some(child => clean(child.innerText || child.textContent) === clean(description)));
      if (!exactSourceProof) {
        const known = new Set(expected.filter(source => /^https:\/\/(?:[a-z\d-]+\.)*kwcdn\.com\//iu.test(source)));
        return fail("DECORATION_OCCUPIED", `原草稿已有详情内容，已核实的源图 ${known.size}/${expectedImageCount} 张，详情图 ${uploaded.length} 张。`);
      }
      if (uploaded.length !== expectedImageCount) return fail("DECORATION_OCCUPIED", `原草稿预览显示 ${uploaded.length} 张详情图，本轮批准 ${expectedImageCount} 张。`);
      if (new Set(uploaded).size !== expectedImageCount || uploaded.some(source => !expected.includes(source)))
        return fail("DECORATION_OCCUPIED", "原草稿的详情图片与批准的源图无法逐张对应。");
      if (matches.length !== 1) return fail("DECORATION_OCCUPIED", "已核实原草稿详情图来源，未能唯一读回本轮批准的完整说明。");
      const paragraph = matches[0];
      if (!savedPreviewTextVerified(preview, photos, paragraph, control))
        return fail("DECORATION_OCCUPIED", "排序预检未通过。原详情预览除已批准的说明外还有其他文字，未打开装修弹窗。" +
          savedPreviewStructure(preview, photos, paragraph));
      if (plainText(paragraph) !== description.replace(/\r\n?/gu, "\n"))
        return fail("DECORATION_OCCUPIED", "排序预检未通过。原详情说明的实际文字或空白与批准原文不完全一致，未打开装修弹窗。");
      const unsupported = [...preview.querySelectorAll('video,audio,iframe,embed,object,table,canvas,svg,hr')].filter(visible);
      if (unsupported.length) {
        const icons = unsupported.filter(node => node.localName === 'svg').length;
        return fail("DECORATION_OCCUPIED", `排序预检未通过。原详情预览还有 ${unsupported.length} 个未核实组件，其中 ${icons} 个为矢量元素，未打开装修弹窗。`);
      }
      const originalTextPosition = beforeText(photos, paragraph);
      if (originalTextPosition === null)
        return fail("DECORATION_OCCUPIED", "排序预检未通过。原详情说明分布在不同图片位置，未打开装修弹窗。");
      if (!orderMatches(uploaded, expected)) {
        return { ...fail("DECORATION_OCCUPIED", "原草稿的详情图片和说明已匹配，但图片顺序与本轮批准的顺序不同。"),
          orderRepairReady: true, textPosition: originalTextPosition };
      }
      return { ok: true, status: "unchanged", uploaded: expectedImageCount, textPosition: originalTextPosition };
    }
    return fail("DECORATION_UNVERIFIED", "未读取到原草稿的详情预览或平台的空白提示。");
  }
  if (!onPage()) return fail("PAGE_CHANGED", "Temu 商品页已切换。");
  if (kind === "inspect-existing") return inspectExisting();
  if (kind === "repair-order-open") {
    const saved = inspectExisting();
    if (!saved.orderRepairReady) return saved;
    const open = exact(root, '[class^="decoration_operate__"] button', "开始装修");
    if (!open) return fail("DECORATION_UNVERIFIED", "详情排序未开始。未找到原详情的唯一「开始装修」入口。");
    open.click();
    const dialog = await waitFor(decoration);
    if (!isOnlyDecoration(dialog)) return fail("MODAL_BLOCKED", "详情排序打开失败。点击「开始装修」后未核实到唯一的详情装修弹窗。");
    return { ok: true, status: "opened", textPosition: saved.textPosition };
  }
  if (["repair-order-next", "repair-order-control", "repair-order-check", "repair-order-save"].includes(kind)) {
    const blocked = message => fail("DECORATION_UNVERIFIED", message);
    let observed = "详情排序核对中止。当前草稿页面已切换。";
    const state = () => {
      observed = "详情排序弹窗核对失败。当前页面没有唯一的详情装修弹窗。";
      const dialog = decoration();
      if (!onPage() || !isOnlyDecoration(dialog) || !exactSourceProof || !Number.isInteger(textPosition)) return null;
      const leaves = area => [...area.querySelectorAll('h1,h2,h3,h4,p,span,div')].filter(node => visible(node) && !node.childElementCount);
      const heading = unique(leaves(dialog).filter(node => clean(node.textContent) === "页面预览"));
      const expectedText = description.replace(/\r\n?/gu, "\n");
      observed = "详情排序预览定位失败。装修弹窗内没有唯一的「页面预览」标题或有效原文。";
      if (!heading || !expectedText.trim()) return null;
      let bestEvidence = 0;
      const note = (level, message) => {
        if (level > bestEvidence) { bestEvidence = level; observed = message; }
      };
      for (let area = heading.parentElement, depth = 0; area && area !== dialog && depth < 7; area = area.parentElement, depth++) {
        const photos = [...area.querySelectorAll('img[src]')].filter(node => visible(node) && node.getBoundingClientRect().width >= 100);
        if (photos.length !== expectedImageCount) {
          note(1, "详情排序图片核对失败。未读到与批准数量相同的预览图片。");
          continue;
        }
        const order = photos.map(node => expected.indexOf(imageIdentity(node.currentSrc || node.src)));
        if (order.includes(-1) || new Set(order).size !== expectedImageCount) {
          note(2, "详情排序图片核对失败。弹窗预览的图片无法逐张对应到已批准素材。");
          continue;
        }
        const content = leaves(area);
        const paragraph = unique(content.filter(node => plainText(node) === expectedText));
        if (!paragraph) {
          note(3, "详情排序说明核对失败。弹窗没有唯一的已批准完整说明。");
          continue;
        }
        if (beforeText(photos, paragraph) !== textPosition ||
            [...area.querySelectorAll('video,audio,iframe,embed,object,table,canvas,hr')].some(visible)) {
          note(4, "详情排序布局核对失败。说明位置已变化，或弹窗包含未核实的非图片组件。");
          continue;
        }
        const nativeTextLabel = unique(content.filter(node => {
          if (clean(node.textContent) !== "文本 1") return false;
          // The native label must belong to the same component as the one exact approved paragraph.
          for (let parent = node.parentElement, step = 0; parent && parent !== area && step < 4; parent = parent.parentElement, step++) {
            if (parent.contains(paragraph) && !photos.some(photo => parent.contains(photo))) return true;
          }
          return false;
        }));
        const extraText = content.some(node => {
          const label = clean(node.textContent);
          return node !== paragraph && node !== heading && node !== nativeTextLabel && label && !/^图片\s*[1-9]\d?$/u.test(label);
        });
        if (!extraText) return { dialog, area, photos, order };
        note(5, "详情排序布局核对失败。预览包含未绑定到批准说明或图片的额外文字。");
      }
      return null;
    };
    const point = node => {
      const rect = node.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit && (node === hit || node.contains(hit)) ? { ok: true, x, y } : null;
    };
    if (kind === "repair-order-check") {
      if (!Array.isArray(before) || !Number.isInteger(from) || from < 0 || from + 1 >= before.length)
        return blocked("详情排序移动核对失败。缺少移动前的有效图片顺序。");
      const wanted = before.slice();
      [wanted[from], wanted[from + 1]] = [wanted[from + 1], wanted[from]];
      let unchanged = false;
      const moved = await waitFor(() => {
        const current = state();
        unchanged = Boolean(current && orderMatches(current.order, before));
        if (!current || unchanged) return null;
        return orderMatches(current.order, wanted) ? { ok: true }
          : blocked("详情排序移动核对失败。实际变化与预期的相邻交换不同，未保存。");
      });
      return moved || blocked(unchanged ? "详情排序移动核对失败。点击下移后图片顺序未变化，未保存。" : observed);
    }
    const current = await waitFor(state);
    if (!current) return blocked(observed);
    const { dialog, area, photos, order } = current;
    const inversion = order.findIndex((index, position) => index > order[position + 1]);
    if (kind === "repair-order-next") {
      if (inversion < 0) return { ok: true, done: true };
      const photo = photos[inversion];
      photo.scrollIntoView({ block: "center", inline: "nearest" });
      const target = point(photo);
      return target ? { ...target, before: order, from: inversion }
        : blocked("详情排序选图失败。待移动图片的中心点被遮挡或不在可见区域。");
    }
    if (kind === "repair-order-control") {
      if (!orderMatches(order, before) || inversion < 0 || from !== inversion)
        return blocked("详情排序选图失败。待移动图片或预览顺序在点击前已经变化。");
      const photo = photos[from];
      const selected = [...dialog.querySelectorAll('h1,h2,h3,h4,p,span,div')].filter(node => visible(node) &&
        !node.childElementCount && plainText(node) === "图片" + (from + 1) &&
        node.getBoundingClientRect().left >= photo.getBoundingClientRect().right + 8);
      if (selected.length !== 1) return blocked("详情排序选图失败。右侧未读到唯一的当前图片编号。");
      const imageRect = photo.getBoundingClientRect();
      const icons = [...area.querySelectorAll('img,svg,[role="img"]')].flatMap(node => {
        if (!visible(node) || node.querySelector('img,svg,[role="img"]')) return [];
        const rect = node.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        return rect.width >= 8 && rect.width <= 32 && rect.height >= 8 && rect.height <= 32 &&
          x >= imageRect.right - 150 && x <= imageRect.right + 110 && Math.abs(y - imageRect.top) <= 45 ? [{ node, x, y }] : [];
      }).sort((a, b) => a.x - b.x);
      if (icons.length !== 3) return blocked(`详情排序控件核对失败。图片操作区读到 ${icons.length} 个候选图标，预期为 3 个。`);
      if (icons.slice(1).some((icon, index) => icon.x - icons[index].x < 8 ||
          icon.x - icons[index].x > 45 || Math.abs(icon.y - icons[0].y) > 4))
        return blocked("详情排序控件核对失败。三个图标未在预计的同一行排列。");
      let strip = icons[0].node.parentElement;
      while (strip && area.contains(strip) && !icons.every(icon => strip.contains(icon.node))) strip = strip.parentElement;
      const bounds = strip?.getBoundingClientRect();
      if (!strip || !area.contains(strip) || strip.contains(photo) || !bounds.width || bounds.width > 145 || !bounds.height ||
          bounds.height > 48 || icons.some(icon => icon.x < bounds.left || icon.x > bounds.right || icon.y < bounds.top || icon.y > bounds.bottom))
        return blocked("详情排序控件核对失败。三个图标不属于同一条已核实的图片操作栏。");
      const down = icons[1].node;
      if (down.closest('[disabled],[aria-disabled="true"],[data-disabled="true"]'))
        return blocked("详情排序下移失败。当前图片的下移控件不可用。");
      return point(down) || blocked("详情排序下移失败。下移图标的中心点被遮挡或不在可见区域。");
    }
    if (inversion !== -1) return blocked("详情排序保存前核对失败。图片顺序仍与本轮批准的顺序不同。");
    const save = exact(dialog, buttons, "保存");
    if (!save) return blocked("详情排序保存前核对失败。装修弹窗中没有唯一可用的「保存」按钮。");
    save.click();
    let settled = false;
    let finalState;
    const verified = await waitFor(() => {
      if (modals().length) return null;
      settled = true;
      finalState = inspectExisting();
      return finalState.ok && finalState.status === "unchanged" && finalState.textPosition === textPosition ? finalState : null;
    });
    return verified || blocked(settled
      ? "详情排序保存后核对失败。弹窗已关闭，最新草稿预览尚未确认批准的图片顺序和说明位置。"
      : "详情排序保存未确认。已点击「保存」，装修弹窗尚未关闭，请检查当前草稿。");
  }
  if (kind === "cancel") return { ok: await cancel(decoration()) };
  async function apply(text) {
    const active = decoration();
    if (!isOnlyDecoration(active)) return fail("MODAL_BLOCKED", "详情装修弹窗不在前台，请先核对。");
    if (!imagesVerified(active)) {
      return fail("DETAIL_IMAGE_REQUIRED", "没有在详情装修预览中核对到已选图片。");
    }
    if (text.trim() && textControl(active)?.value !== text) {
      return fail("READBACK_MISMATCH", "详情图文内容已变化。");
    }
    const save = exact(active, buttons, "保存");
    if (!save) return fail("DECORATION_UNVERIFIED", "找不到详情页装修弹窗内的保存按钮。");
    save.click();
    const outcome = await waitFor(() => {
      if (!decoration()) return { ok: true, status: "verified" };
      const imageRequired = [...document.querySelectorAll('div,span,[role="alert"]')].some(node =>
        visible(node) && !node.childElementCount && clean(node.textContent) === "详情图文需至少上传一张图片");
      return imageRequired ? fail("DETAIL_IMAGE_REQUIRED", "Temu 要求详情图文至少有一张图片。请选含详情图的商品目录，并勾选上传图片后重试。") : null;
    });
    return outcome || fail("DECORATION_UNVERIFIED", "详情页装修弹窗尚未关闭，请核对后继续。");
  }

  if (typeof description !== "string" || description.length > 10000) return fail("VALUE_INVALID", "商品详情文本超长。");
  if (kind === "apply") return apply(description);
  if (!["begin", "write", "prepare", "fill"].includes(kind)) return fail("ACTION_UNSUPPORTED", "此操作不属于详情装修。");
  if (kind === "write") {
    const dialog = decoration();
    if (!isOnlyDecoration(dialog)) return fail("MODAL_BLOCKED", "详情装修弹窗不在前台。");
    if (!await waitFor(() => isOnlyDecoration(dialog) && imagesVerified(dialog))) {
      return fail("DETAIL_IMAGE_REQUIRED", "没有在详情装修预览中核对到已选图片，详情文本尚未填写。");
    }
    return write(dialog);
  }
  if (modals().length) return fail("MODAL_BLOCKED", "页面已有弹窗，详情图文尚未开始填写。");
  if (hasImages === false && [...root?.querySelectorAll("p,div,span") || []].some(node =>
    visible(node) && node.childElementCount <= 1 && /详情装修请同时具备图片展示及文字描述/u.test(clean(node.textContent)) &&
    clean(node.textContent).length <= 220)) {
    return fail("DETAIL_IMAGE_REQUIRED", "Temu 要求详情图文包含图片。请选择含详情图的商品目录并勾选上传图片。");
  }
  const open = root && exact(root, '[class^="decoration_operate__"] button', "开始装修");
  if (!open) return fail("DECORATION_MISSING", "当前类目没有可核对的详情图文装修入口。");
  open.click();
  const dialog = await waitFor(decoration);
  if (!dialog) return fail("DECORATION_UNVERIFIED", "详情页装修弹窗未出现。");
  if (kind === "begin") return { ok: true, status: "opened" };
  if (!imagesVerified(dialog)) return fail("DETAIL_IMAGE_REQUIRED", "请先在详情装修中加入图片，再填写详情文本。");
  return write(dialog);

  async function write(dialog) {
    if (!description.trim()) return kind === "fill" ? apply("") : { ok: true, status: "opened", written: "" };
    async function recover(code, message) {
      if (kind === "write") return fail(code, message);
      const closed = await cancel(dialog);
      return fail(code, closed ? message : message + " 请在 Temu 关闭详情装修后继续。");
    }

    const item = exact(dialog, '[class^="side-left_sectionItem__"] span', "文本");
    if (!item) return recover("DECORATION_UNVERIFIED", "没有唯一匹配的装修文本组件。");
    if (textControl(dialog)) return recover("DECORATION_OCCUPIED", "详情图文已有编辑内容，请核对现有内容。");
    if (decoration() !== dialog || !isOnlyDecoration(dialog)) return fail("MODAL_BLOCKED", "详情装修弹窗已切换。");
    item.click();
    const input = await waitFor(() => decoration() === dialog && isOnlyDecoration(dialog) && textControl(dialog));
    if (!input || input.value) return recover("DECORATION_UNVERIFIED", "详情文本编辑框缺失或已有内容。");
    const written = boundedText(input, description);
    if (!written.trim()) return recover("VALUE_INVALID", "详情文本超过此类目的输入限制。");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set.call(input, written);
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    if (input.isConnected && onPage()) input.dispatchEvent(new Event("change", { bubbles: true }));
    input.blur();
    const verified = await waitFor(() => decoration() === dialog && textControl(dialog)?.value === written);
    if (!verified) return recover("READBACK_MISMATCH", "平台未接受填写的详情图文。");
    const detailIssue = written.length < description.length ?
      { code: "DESCRIPTION_TRUNCATED", message: `Temu 此组件限 ${input.maxLength} 字，已填写前 ${written.length} 字，原文保留在商品资料中。` } : null;
    if (kind === "fill") return apply(written);
    return { ok: true, status: "opened", written, ...(detailIssue && { detailIssue }) };
  }
}
