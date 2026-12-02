import { dialogNote } from "../../../lib/agent/cdp-tools.js";
import { isSensitiveUploadPath } from "../../../lib/bridge/tools-browser.js";
import { getCdp } from "../../../lib/cdp.js";
import { createTemuOptionCache, temuCategoryDropdownShape, usesTemuApparelOptionCache } from "./attribute-cache.js";
import { temuApparelPage } from "./apparel-page.js";
import { temuControls } from "./controls.js";
import { temuDecorationPage } from "./decoration-page.js";
import { temuEditorPage } from "./editor-page.js";
import { temuMediaPage } from "./media-page.js";
import { temuSensitivePage } from "./sensitive-page.js";
import { temuSpecPage } from "./spec-page.js";
import { isTemuCategoryPage, temuStagePage } from "./stage1.js";
import { temuStockPage } from "./stock-page.js";

const SITE = "https://agentseller.temu.com";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const failure = (code, message) => ({ ok: false, code, message });
const productTitle = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
const imagePath = path => typeof path === "string" && /^(?:\/|[A-Za-z]:[\\/]).+\.(?:jpe?g|png|webp)$/iu.test(path) &&
  !isSensitiveUploadPath(path);

export function isTemuDraftEditor(href) {
  try {
    const url = new URL(href);
    const drafts = url.searchParams.getAll("productDraftId");
    return !url.username && !url.password && url.origin === SITE && url.pathname === "/goods/edit" &&
      drafts.length === 1 && /^\d{1,24}$/u.test(drafts[0]) && !url.searchParams.has("productId");
  } catch {
    return false;
  }
}

/** Read a previously opened editor without enabling any writes. */
export async function readTemuResumeCandidate({
  tabId, href, categoryPath, documentId, expectedProducts = [], expectedGalleries, signal, api = globalThis.chrome,
} = {}) {
  const changed = () => failure("PAGE_CHANGED", "待续填的 Temu 页面已关闭或切换。");
  const consistent = async () => {
    signal?.throwIfAborted();
    const tab = await api.tabs.get(tabId);
    signal?.throwIfAborted();
    return tab?.id === tabId && tab.url === href && !tab.pendingUrl;
  };
  if (!Number.isSafeInteger(tabId) || tabId < 1 || !isTemuDraftEditor(href)) return changed();
  try {
    if (!await consistent()) return changed();
    let pinned = documentId;
    async function read(func, request) {
      signal?.throwIfAborted();
      const target = pinned ? { tabId, documentIds: [pinned] } : { tabId, frameIds: [0] };
      const [reply] = await api.scripting.executeScript({ target, func, args: [request] });
      signal?.throwIfAborted();
      if (!reply?.documentId || reply.frameId !== 0 || pinned && pinned !== reply.documentId ||
          !await consistent()) return changed();
      pinned = reply.documentId;
      return reply.result || changed();
    }
    const state = await read(temuEditorPage, { kind: "inspect", href, categoryPath });
    if (!state.ok) return state;
    const titles = state.fields?.filter(field => field.key === "productName");
    const title = titles?.length === 1 ? productTitle(titles[0].value) : "";
    if (!title || state.truncated || !Array.isArray(state.uploads)) {
      return failure("RESUME_UNVERIFIED", "未能核对待续填的服装商品名称或表单。");
    }
    const occupied = () => failure("RESUME_OCCUPIED", "此商品已填写规格或图片，请在 Temu 检查，避免重复添加。");
    const products = expectedProducts.filter(product => productTitle(product.title) === title);
    if (expectedGalleries !== undefined) {
      const seen = state.uploads.filter(item => item.role === "variant" &&
        /^productSkcList\[\d+\]\./u.test(item.key) && item.variant);
      const valid = Array.isArray(expectedGalleries) && expectedGalleries.length > 0 &&
        new Set(expectedGalleries.map(row => productTitle(row?.variant))).size === expectedGalleries.length &&
        expectedGalleries.every(row => productTitle(row?.variant) && Number.isInteger(row?.count) && row.count >= 3 && row.count <= 10);
      const sameGallery = valid && seen.length === expectedGalleries.length && expectedGalleries.every(({ variant, count }) => {
        const matches = seen.filter(item => productTitle(item.variant) === productTitle(variant));
        const row = matches[0];
        return matches.length === 1 && row.markers === count && Array.isArray(row.images) &&
          row.images.length === count && new Set(row.images).size === count;
      });
      if (products.length !== 1 || !categoryPath?.length || !sameGallery) {
        return failure("RESUME_GALLERIES_CHANGED", "当前草稿商品或已上传的颜色图库与原草稿不一致，未修改属性。");
      }
      return { ok: true, title, documentId: pinned };
    }
    if (products.length === 1) {
      const expectedCodes = products[0].skuCodes || [];
      const actualCodes = state.fields.filter(field => field.skuMember === "skuCode").map(field => productTitle(field.value));
      const expected = new Set(expectedCodes);
      if (expected.size && expected.size === expectedCodes.length && actualCodes.length === expected.size &&
          new Set(actualCodes).size === expected.size && actualCodes.every(code => code && expected.has(code))) {
        return { ok: true, title, documentId: pinned, skuCodes: expectedCodes };
      }
    }
    const enteredSku = state.fields.some(field => /^(?:skuCode|siteSupplierPriceMap\.[\w-]+)$/u.test(field.skuMember || "") &&
      productTitle(field.value));
    if (enteredSku || state.skuRows?.some(row => row.labels?.length) ||
        state.uploads.some(target => target.markers || target.selectedFiles)) return occupied();
    const colors = await read(temuApparelPage, { kind: "inspect", href });
    if (!colors.ok) return colors;
    if (!colors.rows?.length) return failure("RESUME_UNVERIFIED", "未能核对待续填的颜色行。");
    if (colors.rows.some(row => productTitle(row.value))) return occupied();
    const sizes = await read(temuApparelPage, { kind: "inspect-sizes", href });
    if (!sizes.ok && sizes.code !== "SPEC_CONTROL_MISSING") return sizes;
    if (sizes.selectedSizes?.length) {
      const expected = new Set(products.length === 1 ? products[0].sizes || [] : []);
      if (expected.size !== sizes.selectedSizes.length || !sizes.selectedSizes.every(size => expected.has(size))) return occupied();
    }
    return { ok: true, title, documentId: pinned, ...(sizes.selectedSizes?.length && { sizes: sizes.selectedSizes }) };
  } catch (error) {
    signal?.throwIfAborted();
    return changed();
  }
}

/** A tool caller starts on the category page or verifies a known draft before resuming. */
function byFormPosition(first, second) {
  if (!first.position) return second.position ? 1 : 0;
  if (!second.position) return -1;
  const [top, left] = first.position;
  const [otherTop, otherLeft] = second.position;
  return Math.round(top / 6) - Math.round(otherTop / 6) || left - otherLeft;
}

export function createTemuListingToolCaller({
  tabId, url, signal, confirmUpload, resume, materialNames, api = globalThis.chrome, cdp = getCdp(),
  optionCache = createTemuOptionCache({ storage: api?.storage?.local }),
} = {}) {
  let href = url;
  let documentId;
  let categoryPath;
  let categoryId;
  let site;
  let merchantId;
  let observedOptionScope;
  let observedDropdownShape;
  let stage = resume ? "resume" : "category";
  let siteAndCategorySet = false;
  let busy = false;
  const probedFields = new Set();
  const cachedChoiceHints = new Map();
  const verifiedMaterials = new Map();
  const currentTab = () => api.tabs.get(tabId).catch(() => null);
  const editorScope = () => ({ origin: SITE, path: "/goods/edit", href });

  const getConsistentTab = async () => {
    const tab = await currentTab();
    if (!tab || tab.url !== href || (stage === "category" ? !isTemuCategoryPage(tab.url) : !isTemuDraftEditor(tab.url))) {
      return failure("PAGE_CHANGED", "商品表单标签页或 Temu 登录状态已变化。");
    }
    const dialog = cdp.pendingDialog?.(tabId);
    return dialog ? failure("MODAL_BLOCKED", dialogNote(dialog)) : null;
  };

  async function runInPage(func, request) {
    signal?.throwIfAborted();
    const stopped = await getConsistentTab();
    if (stopped) return stopped;
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
    const [reply] = await api.scripting.executeScript({
      target, func, args: [func === temuEditorPage ? { ...request, categoryPath } : request],
    });
    signal?.throwIfAborted();
    if (!reply || !reply.documentId || reply.frameId !== 0 || documentId && reply.documentId !== documentId) {
      return failure("PAGE_CHANGED", "商品表单页面已重新加载。");
    }
    documentId ||= reply.documentId;
    const result = reply.result;
    const transition = func === temuStagePage && request.kind === "next" && result?.ok;
    return (!transition && await getConsistentTab()) || result || failure("PAGE_CHANGED", "商品表单页面失去连接。");
  }

  async function enteredEditor() {
    const deadline = Date.now() + 45000;
    do {
      signal?.throwIfAborted();
      const tab = await currentTab();
      if (isTemuDraftEditor(tab?.url)) {
        href = tab.url;
        documentId = undefined;
        stage = "editor";
        return { ok: true, href };
      }
      if (tab?.url !== href) return failure("PAGE_CHANGED", "选择类目后跳出了 Temu 新建商品页。");
      await sleep(180);
    } while (Date.now() < deadline);
    return failure("EDITOR_LOADING", "Temu 未进入第二步，请检查类目、站点或页面提示。");
  }

  async function approveFiles(role, paths) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 10 || paths.some(path => !imagePath(path))) {
      return failure("UPLOAD_DENIED", "只能上传所选商品目录里的 JPG、PNG 或 WebP 图片。");
    }
    if (!(await confirmUpload?.({ role, paths: [...paths] }))) return failure("UPLOAD_DENIED", "未确认本次图片上传。");
    return null;
  }

  async function selectFiles(selector, paths) {
    signal?.throwIfAborted();
    let lease = null;
    try {
      if (typeof cdp.acquire === "function") {
        lease = await cdp.acquire(tabId, { pageEvents: false, idleMs: cdp.shortIdleMs });
      }
      const result = await cdp.send(tabId, "Runtime.evaluate", {
        expression: `(() => { if (location.href !== ${JSON.stringify(href)}) return null; const found = document.querySelectorAll(${JSON.stringify(selector)}); const input = found.length === 1 && found[0]; return input instanceof HTMLInputElement && input.type === "file" && !input.disabled && (${paths.length} === 1 || input.multiple) ? input : null; })()`,
      });
      const objectId = result?.result?.objectId;
      if (!objectId) return failure("PAGE_CHANGED", "图片上传控件已切换。");
      try {
        await cdp.send(tabId, "DOM.setFileInputFiles", { objectId, files: paths });
      } finally {
        const release = typeof cdp.sendIfAttached === "function" ? cdp.sendIfAttached.bind(cdp) : cdp.send.bind(cdp);
        await release(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
      }
      return { ok: true };
    } finally {
      await lease?.release?.();
    }
  }

  async function pointAt(target, click = false) {
    if (!target.ok) return target;
    const { x, y } = target;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      return failure("CONTROL_NOT_VISIBLE", "无法核对当前 Temu 控件的点击位置。");
    }
    const stopped = await getConsistentTab();
    if (stopped) return stopped;
    signal?.throwIfAborted();
    let lease = null;
    try {
      if (typeof cdp.acquire === "function") {
        lease = await cdp.acquire(tabId, { pageEvents: false, idleMs: cdp.shortIdleMs });
      }
      await cdp.send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      if (click) {
        await cdp.send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await cdp.send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      }
      return { ok: true };
    } finally {
      await lease?.release?.();
    }
  }

  async function apparel(args) {
    const request = { href, kind: args.kind, key: args.key, value: args.value, alternate: args.alternate };
    const first = await runInPage(temuApparelPage, request);
    if (args.kind !== "set-color" || first.code !== "COLOR_MENU_UNAVAILABLE") return first;
    return withSellerViewport(
      () => runInPage(temuApparelPage, { href, kind: "visibility" }),
      "颜色选择所属的 Temu 商品标签已切换。",
      async () => {
        const point = await runInPage(temuApparelPage, { href, kind: "color-target", key: args.key, recoverOpened: true });
        if (point.ok && point.opened) return await runInPage(temuApparelPage, { ...request, allowOpened: true });
        const clicked = await pointAt(point, true);
        return clicked.ok ? await runInPage(temuApparelPage, { ...request, allowOpened: true }) : clicked;
      },
    );
  }

  function withMaterialViewport(key, run) {
    return withSellerViewport(
      () => runInPage(temuMediaPage, { href, key, kind: "visibility" }),
      "素材中心所属的 Temu 商品标签已切换。",
      run,
    );
  }

  async function withSellerViewport(readVisibility, changedMessage, run) {
    if (!api.tabs.query || !api.tabs.update) return run();
    async function withVisibleTab() {
      const visibility = await readVisibility();
      if (!visibility.ok) return visibility;
      if (visibility.visible) return run();
      const target = await currentTab();
      if (!Number.isInteger(target?.windowId) || target.url !== href || target.pendingUrl) {
        return failure("PAGE_CHANGED", changedMessage);
      }
      const [previousTab] = await api.tabs.query({ active: true, windowId: target.windowId });
      const previousWindow = await api.windows?.getLastFocused?.().catch(() => null);
      signal?.throwIfAborted();
      try {
        if (!target.active) await api.tabs.update(tabId, { active: true });
        if (!previousWindow?.focused || previousWindow.id !== target.windowId) {
          await api.windows?.update?.(target.windowId, { focused: true });
        }
        return await run();
      } finally {
        const current = await currentTab();
        const focused = await api.windows?.getLastFocused?.().catch(() => null);
        if (current?.active && current.url === href && current.windowId === target.windowId &&
            (!focused || focused.id === target.windowId)) {
          const prior = previousTab?.id !== tabId && Number.isInteger(previousTab?.id)
            ? await api.tabs.get(previousTab.id).catch(() => null) : null;
          if (prior?.windowId === target.windowId) await api.tabs.update(prior.id, { active: true }).catch(() => {});
          if (previousWindow?.focused && previousWindow.id !== target.windowId) {
            await api.windows?.update?.(previousWindow.id, { focused: true }).catch(() => {});
          }
        }
      }
    }
    const locks = globalThis.navigator?.locks;
    // Serialize actions that need a visible seller tab for layout and mouse events.
    return locks ? locks.request("pagelens.temu.material-viewport", { signal }, withVisibleTab) : withVisibleTab();
  }

  async function uploadMaterial(key, paths) {
    const filenames = paths.map(path => path.split(/[/\\]/u).at(-1).replace(/\.(?:jpe?g|png|webp)$/iu, ""));
    if (new Set(filenames).size !== filenames.length) return failure("UPLOAD_DENIED", "一起上传的图片需要不同的文件名。");
    const media = (kind, args) => runInPage(temuMediaPage, { href, kind, key, filenames, ...args });
    async function openPicker() {
      if (key !== "decoration-images") return await media("open", { trustedHover: false });
      const point = await media("detail-target");
      if (!point.ok) return point;
      let trustedHover = false;
      try {
        const hovered = await pointAt(point);
        if (!hovered.ok) return hovered;
        trustedHover = true;
      } catch (error) {
        if (error?.code !== "DEBUGGER_BUSY") throw error;
        // The decoration tile also exposes its own DOM hover menu.
        signal?.throwIfAborted();
      }
      const opened = await media("open", { trustedHover, trustedClickAvailable: trustedHover });
      if (opened.code !== "DETAIL_TRUSTED_CLICK_REQUIRED") return opened;
      const gestureToken = crypto.randomUUID();
      const target = await media("detail-click-target", { gestureToken });
      const pressed = await pointAt(target, true);
      return pressed.ok ? await media("open", { gestureToken }) : pressed;
    }
    const picker = await openPicker();
    if (!picker.ok) return picker;
    let confirmed;
    async function selectMaterialFiles(target, files, count) {
      const first = await selectFiles(target.selector, files);
      if (first.ok || first.code !== "PAGE_CHANGED") return first;
      // Material tabs can remount the input after rebuilding the library list.
      const live = await media("inspect");
      if (!live.ok) return live;
      if (live.count !== count || files.length > 1 && !live.multiple) return first;
      return await selectFiles(live.selector, files);
    }
    try {
      if (Number.isInteger(picker.available) && paths.length > picker.available) {
        return failure("UPLOAD_CAPACITY", `素材中心还可选择 ${picker.available} 张图片。`);
      }
      const approvedNames = paths.map(path => materialNames?.get(path));
      if (approvedNames.some(name => name !== undefined)) {
        if (approvedNames.some(name => typeof name !== "string" || !name)) {
          return failure("UPLOAD_UNVERIFIED", "本批图片缺少完整的已批准素材库名称。");
        }
        const approved = await media("match-approved", { baseline: picker.count, approvedNames });
        if (!approved.ok) return approved;
        const picked = await media("select-new", { baseline: picker.count, expected: approved.cards, verifySlots: true });
        if (!picked.ok) return picked;
        confirmed = await media("confirm", { baseline: picker.count, added: paths.length });
        return confirmed.ok ? { ...confirmed, media: picked.media } : confirmed;
      }
      const planned = paths.map((path, index) => ({ path, filename: filenames[index] }));
      if (filenames.every(name => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}-/iu.test(name))) {
        const kit = await media("match-kit", { baseline: picker.count });
        if (!kit.ok) return kit;
        for (const { path, filename } of planned) {
          const card = kit.cards.find(item => item.filename === filename);
          if (card) verifiedMaterials.set(path, card);
        }
      }
      let missing = planned.filter(({ path }) => !verifiedMaterials.has(path));
      if (picker.multiple && paths.length > 1 && !missing.length) {
        const receipts = paths.map(path => verifiedMaterials.get(path));
        const reused = await media("select-new", { baseline: picker.count, expected: receipts });
        if (reused.ok) {
          confirmed = await media("confirm", { baseline: picker.count, added: paths.length });
          return confirmed.ok ? { ...confirmed, media: receipts } : confirmed;
        }
        if (reused.code !== "UPLOAD_PENDING") return reused;
        // The chooser may list other pages after switching from SKC to description.
        // Submit the batch once so Temu can return its verified existing IDs.
        missing = planned;
      }
      if (picker.multiple && missing.length > 1) {
        const uploaded = await selectMaterialFiles(picker, missing.map(({ path }) => path), picker.count);
        if (!uploaded.ok) return uploaded;
        const settled = await media("settle-batch", { filenames: missing.map(({ filename }) => filename),
          previous: picker.knownMedia || [], baseline: picker.count });
        if (!settled.ok) return settled;
        const fresh = new Map(settled.cards.map(card => [card.filename, card]));
        const receipts = paths.map((path, index) => fresh.get(filenames[index]) || verifiedMaterials.get(path));
        if (receipts.some(card => !card) || new Set(receipts.map(card => card.identity)).size !== paths.length) {
          return failure("UPLOAD_UNVERIFIED", "批量素材无法与所选本地文件一一核对。");
        }
        const selected = await media("select-new", { baseline: picker.count, expected: receipts, reorderUploaded: true });
        if (!selected.ok) return selected;
        confirmed = await media("confirm", { baseline: picker.count, added: paths.length });
        if (!confirmed.ok) return confirmed;
        paths.forEach((path, index) => verifiedMaterials.set(path, receipts[index]));
        return { ...confirmed, media: receipts };
      }
      let snapshot = picker;
      const receipts = [];
      for (const [index, path] of paths.entries()) {
        const filename = filenames[index];
        const localFilename = path.split(/[/\\]/u).at(-1);
        const baseline = picker.count + index;
        const pick = card => media("select-new", { filenames: [filename], baseline, expected: [card] });
        let card = verifiedMaterials.get(path);
        let picked = card && await pick(card);
        if (picked && !picked.ok && picked.code !== "UPLOAD_PENDING") return picked;
        if (!picked?.ok) {
          const selectedFiles = await selectMaterialFiles(snapshot, [path], baseline);
          if (!selectedFiles.ok) return selectedFiles;
          const previous = snapshot.knownMedia || [];
          let settled = await media("settle-upload", { name: filename, previous, baseline, localFilename });
          if (settled.code === "UPLOAD_PENDING") {
            const closed = await media("cancel");
            if (!closed.ok) return settled;
            const reopened = await openPicker();
            if (!reopened.ok) return reopened;
            if (reopened.count !== picker.count) return failure("UPLOAD_UNVERIFIED", "重新打开素材中心后原有图片选择已变化。");
            settled = await media("find-new", { name: filename, previous, baseline: picker.count });
            if (!settled.ok) return settled;
            for (const [slot, receipt] of receipts.entries()) {
              const restored = await media("select-new", { filenames: [receipt.filename], baseline: picker.count + slot,
                expected: [receipt] });
              if (!restored.ok) return restored;
            }
          }
          if (!settled.ok) return settled;
          card = settled.card;
          if (!card) return failure("UPLOAD_UNVERIFIED", "未能核对新上传的素材。");
          snapshot = await media("inspect");
          if (!snapshot.ok) return snapshot;
          if (snapshot.count === baseline) picked = await pick(card);
          else if (snapshot.count === baseline + 1) picked = { ok: true };
          else return failure("UPLOAD_UNVERIFIED", "上传后素材选择顺序已变化。");
          if (!picked.ok) return picked;
        }
        if (receipts.some(previous => previous.identity === card.identity)) {
          return failure("UPLOAD_UNVERIFIED", "多个槽位匹配到同一张素材，请核对目录里的图片。");
        }
        receipts.push(card);
        snapshot = await media("inspect");
        if (!snapshot.ok) return snapshot;
        if (snapshot.count !== baseline + 1) return failure("UPLOAD_UNVERIFIED", "素材没有进入预期的选择槽位。");
      }
      confirmed = await media("confirm", { baseline: picker.count, added: paths.length });
      if (!confirmed.ok) return confirmed;
      for (const [index, path] of paths.entries()) verifiedMaterials.set(path, receipts[index]);
      return { ...confirmed, media: receipts };
    } finally {
      if (!confirmed?.ok) await media("cancel").catch(() => {});
    }
  }

  async function upload({ role, key, identifier, paths }) {
    const request = { kind: "upload-target", href, role, key, identifier, expectedCount: paths?.length };
    const target = await runInPage(temuEditorPage, request);
    if (!target.ok) return target;
    const denied = await approveFiles(role, paths);
    if (denied) return denied;
    const stable = await runInPage(temuEditorPage, request);
    if (!stable.ok || stable.mode !== target.mode || stable.selector !== target.selector) return failure("PAGE_CHANGED", "图片上传控件已变化。");
    const materialPicker = stable.mode === "material";
    async function applyAndVerifyUpload() {
      const selected = materialPicker ? await uploadMaterial(key, paths) : await selectFiles(stable.selector, paths);
      if (!selected.ok) return selected;
      const uploadDeadline = Date.now() + 14000;
      do {
        const next = await runInPage(temuEditorPage, request);
        if (next.ok && next.markers >= stable.markers + paths.length) {
          if (Array.isArray(stable.images)) {
            const desired = [...stable.images, ...(selected.media || []).map(card => card.src)];
            const originalSource = src => src?.replace(/\/\d{2,4}x(?:\d{2,4})?$/u, "");
            if (desired.length !== next.images?.length ||
                desired.some((src, index) => originalSource(src) !== originalSource(next.images[index]))) {
              return failure("SKC_GALLERY_ORDER_UNVERIFIED", "规格图片已经回显，但无法按原定槽位核对顺序。");
            }
          }
          return { ok: true, status: "verified", uploaded: paths.length };
        }
        if (["PAGE_CHANGED", "MODAL_BLOCKED"].includes(next.code)) return next;
        await sleep(250);
      } while (Date.now() < uploadDeadline);
      return failure("UPLOAD_UNVERIFIED", "浏览器已交给页面处理图片，但未能核对 Temu 上传完成状态。");
    }
    return materialPicker ? withMaterialViewport(key, applyAndVerifyUpload) : applyAndVerifyUpload();
  }

  async function fillDetails({ description, paths }) {
    if (!paths?.length) return failure("DETAIL_IMAGE_REQUIRED", "详情图文至少需要一张图片，请在商品目录中提供详情图并启用上传。");
    const denied = await approveFiles("detail", paths);
    if (denied) return denied;
    return withMaterialViewport("decoration-images", async () => {
      const edit = (kind, text, images) => runInPage(temuDecorationPage, { href, kind, description: text, hasImages: true, images });
      const prepared = await edit("begin", description);
      if (!prepared.ok) return prepared;
      let verified;
      try {
        const imageResult = await uploadMaterial("decoration-images", paths);
        if (!imageResult.ok) return imageResult;
        const images = imageResult.media?.map(card => card.src);
        if (images?.length !== paths.length) return failure("UPLOAD_UNVERIFIED", "未能核对放入详情预览的图片。");
        const written = await edit("write", description, images);
        if (!written.ok) return written;
        verified = await edit("apply", written.written ?? description, images);
        return verified.ok ? { ...verified, uploaded: paths.length, ...(written.detailIssue && { detailIssue: written.detailIssue }) } : verified;
      } finally {
        if (!verified?.ok && !signal?.aborted) await edit("cancel").catch(() => {});
      }
    });
  }

  return async (tool, args = {}) => {
    if (args.tabId !== tabId || !Number.isSafeInteger(tabId) || tabId < 1) return failure("PAGE_CHANGED", "商品表单标签页不匹配。");
    if (busy) return failure("FLOW_BUSY", "当前 Temu 商品页正执行另一步。");
    busy = true;
    try {
      if (stage === "resume" && tool === "temu_resume") {
        const expectedCategory = resume.categoryPath;
        const expectedTitle = productTitle(resume.title);
        if (resume.href !== href || args.href !== href || !isTemuDraftEditor(href) || !expectedTitle ||
            typeof resume.site !== "string" || !resume.site.trim() ||
            !Array.isArray(expectedCategory) || !expectedCategory.length ||
            !expectedCategory.every(part => typeof part === "string" && part.trim())) {
          return failure("RESUME_UNVERIFIED", "待续填商品的页面、站点或类目无法核对。");
        }
        const candidate = await readTemuResumeCandidate({
          tabId, href, categoryPath: expectedCategory, documentId: resume.documentId,
          expectedProducts: [{ title: expectedTitle, skuCodes: resume.skuCodes, sizes: resume.sizes }], signal, api,
          ...((resume.attributesOnly === true || resume.reviewOnly === true) && { expectedGalleries: resume.galleries ?? null }),
        });
        if (!candidate.ok) return candidate;
        if (candidate.title !== expectedTitle) {
          return failure("RESUME_UNVERIFIED", "页面商品名称与所选目录不一致。");
        }
        documentId = candidate.documentId;
        categoryPath = expectedCategory;
        categoryId = resume.categoryId;
        site = resume.site;
        stage = "editor";
        siteAndCategorySet = true;
        return { ok: true, href, status: "verified" };
      } else if (stage === "category") {
        if (tool === "temu_sites") return await runInPage(temuStagePage, { kind: "sites", expectedHref: href });
        if (tool === "temu_category") {
          const selection = { expectedHref: href, siteId: args.site, category: args.categoryPath };
          const applied = await runInPage(temuStagePage, { ...selection, kind: "select" });
          if (!applied.ok) return applied;
          siteAndCategorySet = true;
          categoryPath = args.categoryPath;
          categoryId = args.categoryId;
          site = args.site;
          // Only accept a store identifier read back by the bound seller page.
          merchantId = applied.merchantId;
          const next = await runInPage(temuStagePage, { ...selection, kind: "next" });
          return next.ok ? await enteredEditor() : next;
        }
      } else if (siteAndCategorySet) {
        switch (tool) {
          case "temu_editor_state": {
            const state = await runInPage(temuEditorPage, { kind: "inspect", href });
            if (!state.ok) return state;
            const dropdowns = await runInPage(temuControls, { kind: "inspect", scope: editorScope() });
            if (!dropdowns.ok) return dropdowns;
            let controls = dropdowns.fields;
            if (controls.some(field => field.skuMember === "sensitiveAttr") || state.skuRows?.length) {
              const sensitive = await runInPage(temuSensitivePage, { href, kind: "inspect" });
              if (!sensitive.ok) return sensitive;
              controls = controls.map(field => sensitive.values[field.key] ?
                { ...field, value: sensitive.values[field.key] } : field);
              const keys = new Set(controls.map(field => field.key));
              for (const [key, value] of Object.entries(sensitive.values)) {
                if (keys.has(key)) continue;
                const skuGroup = key.split(".")[1];
                const rowLabels = state.skuRows?.find(row => row.id === skuGroup)?.labels ?? [];
                controls.push({ key, value, kind: "select", required: true, label: "敏感属性",
                  skuGroup, rowLabels, skuMember: "sensitiveAttr", locator: { adapter: "temu-sensitive" } });
              }
            }
            const fields = [...state.fields, ...controls].sort(byFormPosition);
            const truncated = Boolean(state.truncated || dropdowns.truncated);
            const cached = await optionCache.observe({ site, categoryPath, categoryId, storeId: merchantId }, fields, { truncated });
            if (observedOptionScope?.attributeShape !== cached.optionsScope?.attributeShape) probedFields.clear();
            observedOptionScope = cached.optionsScope;
            observedDropdownShape = observedOptionScope && temuCategoryDropdownShape(dropdowns.fields);
            cachedChoiceHints.clear();
            for (const field of cached.fields) if (field.cachedOptions) cachedChoiceHints.set(field.key, field.options);
            return { ...state, fields: cached.fields, schemaCache: cached.schemaCache,
              unsupported: [...(state.unsupported || []), ...(dropdowns.unsupported || [])], truncated };
          }
          case "temu_close_options":
          case "temu_field_options":
          case "temu_select": {
            if (/^productSkuMap\.[\w-]{0,80}\.sensitiveAttr$/u.test(args.key || "")) {
              if (tool !== "temu_select") return failure("ACTION_UNSUPPORTED", "敏感属性使用表单回读。");
              return await runInPage(temuSensitivePage, { href, key: args.key, value: args.value });
            }
            const options = await runInPage(temuControls, { kind: "inspect", scope: editorScope() });
            if (!options.ok) return options;
            const fields = options.fields.filter(field => field.key === args.key);
            if (fields.length !== 1) return failure("FIELD_MISSING", "没有唯一匹配的动态下拉字段。");
            const [field] = fields;
            const scope = !options.truncated && observedOptionScope &&
              (usesTemuApparelOptionCache(observedOptionScope) || observedDropdownShape === temuCategoryDropdownShape(options.fields))
              ? observedOptionScope : null;
            const request = { field, query: args.query, scope: editorScope(), keepOpen: args.keepOpen === true, reuseMenu: args.reuseMenu === true };
            if (tool === "temu_close_options") return await runInPage(temuControls, { ...request, kind: "close" });
            if (tool === "temu_select") {
              const hints = !scope || !probedFields.has(field.key) ? cachedChoiceHints.get(field.key) : undefined;
              const values = Array.isArray(args.value) ? args.value : [args.value];
              // Cached opaque IDs can go stale. Resolve their names in the live menu again.
              const targets = hints ? values.map(value => hints.find(option => option.value === String(value))?.label ?? value) : values;
              const skuClassification = field.skuMember === "productSkuMultiPack.skuClassification";
              async function chooseField() {
                let selected = await runInPage(temuControls, { ...request, kind: "select",
                  value: Array.isArray(args.value) ? targets : targets[0] });
                const classificationChanged = selected.changed && skuClassification;
                if (!classificationChanged && !args.reuseMenu && !Array.isArray(args.value) && !field.multiple && !field.value &&
                    ["MENU_UNAVAILABLE", "OPTIONS_NOT_READY", "OPTION_NOT_READY", "READBACK_MISMATCH"].includes(selected.code)) {
                  const trusted = (kind, extra) => runInPage(temuControls, { ...request, kind, value: targets[0], ...extra });
                  const anchor = await trusted("trusted-open");
                  if (anchor.ok && (await pointAt(anchor, true)).ok) {
                    const option = await trusted("trusted-option");
                    if (option.ok && (await pointAt(option, true)).ok) {
                      selected = await trusted("trusted-finish", { label: option.label, aliases: option.aliases });
                    } else {
                      await trusted("trusted-finish", { label: "" });
                    }
                  }
                }
                return selected;
              }
              const selected = (field.key === "freightTemplateId" || skuClassification) && !args.reuseMenu
                ? await withSellerViewport(
                  () => runInPage(temuControls, { ...request, kind: "visibility" }),
                  `${field.label}所属的 Temu 商品标签已切换。`,
                  chooseField,
                )
                : await chooseField();
              if (scope && selected?.options?.length) {
                probedFields.add(field.key);
                await optionCache.write(scope, field, selected.options);
              } else if (scope && ["OPTION_MISSING", "OPTION_AMBIGUOUS"].includes(selected?.code)) {
                probedFields.delete(field.key);
                cachedChoiceHints.delete(field.key);
                await optionCache.invalidate(scope, field);
              }
              return selected;
            }
            const cached = scope && !args.keepOpen && !args.forceLive && !args.query && await optionCache.read(scope, field);
            if (cached) {
              cachedChoiceHints.set(field.key, cached);
              return { ok: true, field, options: cached, cached: true };
            }
            const live = await runInPage(temuControls, { ...request, kind: "probe" });
            if (live.ok && !args.query) {
              cachedChoiceHints.delete(field.key);
              if (scope && live.options?.length) {
                probedFields.add(field.key);
                await optionCache.write(scope, field, live.options);
              } else {
                probedFields.delete(field.key);
                if (scope) await optionCache.invalidate(scope, field);
              }
            }
            return live;
          }
          case "temu_write":
            return await runInPage(temuEditorPage, { kind: "write", href, key: args.key, value: args.value });
          case "temu_add_parent_spec":
            return await runInPage(temuEditorPage, { kind: "add-parent-spec", href });
          case "temu_spec_values":
            return await runInPage(temuSpecPage, { href, parentIndex: args.parentIndex, labels: args.labels, values: args.values });
          case "temu_stock":
            return await runInPage(temuStockPage, { href, kind: args.kind, key: args.key, value: args.value, rows: args.rows });
          case "temu_apparel":
            if (!["inspect", "add-color", "set-color", "inspect-sizes", "set-sizes", "dismiss-size-tip", "select-size-chart", "create-size-chart", "composition-inspect", "composition-add", "composition-percentage",
              "lining-composition-inspect", "lining-composition-add", "lining-composition-percentage"].includes(args.kind)) {
              return failure("ACTION_UNSUPPORTED", "此操作不属于服装表单填写。");
            }
            return await apparel(args);
          case "temu_description":
            return await fillDetails(args);
          case "temu_origin":
            return await runInPage(temuStagePage, { kind: "origin", expectedHref: href, origin: args.origin });
          case "temu_upload":
            return await upload(args);
        }
      }
      return failure("ACTION_UNSUPPORTED", "此操作不属于当前 Temu 商品步骤。");
    } catch (error) {
      if (signal?.aborted) throw error;
      const stopped = await getConsistentTab();
      return stopped || failure("ACTION_FAILED", error?.message || "Temu 商品表单填写失败。");
    } finally {
      busy = false;
    }
  };
}
