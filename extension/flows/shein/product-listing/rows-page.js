/** Serialized into the verified SHEIN add-product page. */
export async function sheinRowsPage({ href, categoryPath, kind = "inspect", rows = [], dimensions, upload, expectSupply = false } = {}) {
  const clean = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const measureHeaders = { widthCm: "宽度", lengthCm: "长度", heightCm: "高度", diameterCm: "直径" };
  const editable = node => node && !node.disabled && !node.readOnly && node.getClientRects().length;
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden");
  const fail = (code, message) => ({ ok: false, code, message });
  const one = values => values.length === 1 ? values[0] : undefined;
  const items = [];
  const issues = [];
  const category = () => one([...document.querySelectorAll('[class*="commodityCategoryItem--"] [class*="categoryInfo--"]')].filter(visible));
  const onPage = () => {
    if (window !== window.top || location.origin !== "https://sellerhub.shein.com" || location.href !== href ||
        !location.hash.startsWith("#/spmp/commoditiesInfo?") || new URLSearchParams(location.hash.split("?")[1]).get("mode") !== "add") return false;
    const actual = clean(category()?.textContent).split(/\s*[>›]\s*/u);
    return categoryPath?.length > 0 && actual.length === categoryPath.length && actual.every((name, index) => name === clean(categoryPath[index]));
  };
  const blocked = () => [...document.querySelectorAll('.so-modal-show .so-modal-panel,[role="alertdialog"],[aria-modal="true"]')].some(visible);
  const live = () => onPage() && !blocked();
  if (!live()) return fail("SHEIN_EDIT_CONTEXT_CHANGED", "SHEIN 商品、类目或弹窗已变化。");

  const columns = table => [...table?.querySelectorAll('.so-table-head thead th') || []]
    .map(cell => visible(cell) ? clean(cell.innerText || cell.textContent) : "");
  const cellText = cell => clean((cell?.innerText || cell?.textContent || "").split(/\bSKC\s*[:：]/iu)[0]);
  const wrappers = () => [...document.querySelectorAll(".so-table")].filter(visible);
  const tableRows = table => [...table?.querySelectorAll("tbody tr") || []].filter(row =>
    visible(row) && row.closest(".so-table") === table && row.cells.length > 0);
  const tableFor = search => one(wrappers().filter(table => columns(table).some(search)));
  const refs = {
    supply: () => one(wrappers().filter(table => table.matches('[class*="supplyInfoTable--"]') && columns(table).some(h => /^价格\s*\(USD\)/u.test(h)))),
    package: () => tableFor(h => /^含包装重量/u.test(h)),
    media: () => one(wrappers().filter(table => table.closest(".detail_img_container") && columns(table).includes("方形图"))),
    size: () => one(wrappers().filter(table => table.closest('[class*="sizeContentBox--"]') && columns(table).some(h => /\(cm\)/iu.test(h)))),
  };
  const partition = (table, row) => {
    const names = [];
    const headers = columns(table);
    for (const [index, title] of headers.entries()) {
      if (/^(?:颜色|规格|尺码|尺寸|尺寸大小|容量|款式|样式|Color|Size|Style)$/iu.test(title)) {
        const name = cellText(row.cells[index]);
        if (name) names.push(name);
      }
    }
    return names;
  };
  const rowFor = (table, opts) => one(tableRows(table).filter(row => {
    const names = partition(table, row);
    return names.length > 0 && names.length === opts.length && opts.every((opt, index) => names[index] === clean(opt));
  }));
  const writeable = (cell, selector = 'input:not([type="file"]),textarea') =>
    one([...cell?.querySelectorAll(selector) || []].filter(editable));
  const safeNumber = (value, { integer = false, zero = false } = {}) => {
    const amount = clean(value);
    return /^\d{1,8}(?:\.\d{1,3})?$/u.test(amount) && Number(amount) >= (zero ? 0 : 0.001) &&
      (!integer || Number.isInteger(Number(amount))) ? amount : "";
  };
  async function waitUntil(check, timeout = 2500) {
    const end = Date.now() + timeout;
    do {
      if (!live()) return false;
      if (check()) return true;
      await new Promise(resolve => setTimeout(resolve, 60));
    } while (Date.now() < end);
    return false;
  }
  async function write(field, value, label, options = {}) {
    if (value == null || clean(value) === "") return;
    const expected = options.numeric ? safeNumber(value, options) : clean(value);
    const agrees = node => options.numeric ? safeNumber(node.value, options) && Number(node.value) === Number(expected) : clean(node.value) === expected;
    const first = field();
    if (!expected || !first || first.maxLength >= 0 && expected.length > first.maxLength || !live()) {
      issues.push({ label, code: "SHEIN_ROW_FIELD", message: "缺少唯一控件或所给值不符合输入范围。" });
      return;
    }
    if (agrees(first)) {
      items.push({ label, status: "unchanged" });
      return;
    }
    const setter = Object.getOwnPropertyDescriptor(first.localName === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
    if (!setter) return;
    first.focus({ preventScroll: true });
    setter.call(first, expected);
    first.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    first.dispatchEvent(new Event("change", { bubbles: true }));
    first.blur();
    let agreedAt;
    if (await waitUntil(() => {
      const current = field();
      if (!current || !agrees(current)) { agreedAt = undefined; return false; }
      agreedAt ??= Date.now();
      return Date.now() - agreedAt >= 120;
    })) items.push({ label, status: "filled" });
    else issues.push({ label, code: "SHEIN_ROW_READBACK", message: "SHEIN 未回显写入值。" });
  }
  const rowCell = (role, options, header) => {
    const table = refs[role]();
    const positions = columns(table).flatMap((text, index) => header.test(text) ? [index] : []);
    const row = table && rowFor(table, options);
    return positions.length === 1 && row ? row.cells[positions[0]] : undefined;
  };
  const rowInput = (role, options, header, selector) => writeable(rowCell(role, options, header), selector);

  async function useCentimeters(options, label) {
    const dimension = () => rowCell("package", options, /^含包装尺寸/u);
    const select = () => one([...dimension()?.querySelectorAll('.so-select .so-select-result') || []].filter(visible));
    const chosen = () => {
      const el = select();
      return el && !el.classList.contains("so-select-empty") ? clean(el.innerText || el.textContent) : "";
    };
    const control = select();
    if (!control) return true;
    if (/^cm$/iu.test(chosen())) return true;
    const active = () => [...document.querySelectorAll('.so-list.so-select-options.so-hidable-show')].filter(visible);
    if (!chosen() && !active().length && live()) {
      control.click();
      let target;
      let since;
      if (await waitUntil(() => {
        const candidate = one([...one(active())?.querySelectorAll('.so-select-option') || []].filter(node =>
          visible(node) && !node.matches('[aria-disabled="true"],.so-select-disabled') && /^cm$/iu.test(clean(node.innerText || node.textContent))));
        if (candidate !== target) { target = candidate; since = Date.now(); }
        return candidate && Date.now() - since >= 240;
      }, 1600)) {
        if (target.matches('a[href]')) target.addEventListener("click", event => event.preventDefault(), { once: true });
        target.click();
        if (await waitUntil(() => /^cm$/iu.test(chosen()) && !active().length, 1300)) {
          items.push({ label, status: "verified" });
          return true;
        }
      }
      if (active().length === 1 && live() && select()) select().click();
    }
    issues.push({ label, code: "SHEIN_PACKAGE_UNIT", message: "未能核对商品包装尺寸的厘米单位，请在 SHEIN 检查。" });
    return false;
  }

  const state = () => Object.fromEntries(Object.entries(refs).map(([key, find]) => {
    const table = find();
    return [key, table ? tableRows(table).map(row => partition(table, row)) : []];
  }));
  if (kind === "inspect") return { ok: true, tables: state() };

  if (kind === "upload") {
    const { role, options, files } = upload || {};
    const capacity = role === "detail" ? 5 : 1;
    if (!["detail", "square", "variant", "swatch"].includes(role) || !Array.isArray(options) || !options.length ||
        !Array.isArray(files) || !files.length || files.length > capacity) {
      return fail("SHEIN_IMAGE_INPUT", "请为当前规格选择合适的 SHEIN 图片。");
    }
    const tableRole = role === "variant" ? "supply" : "media";
    const pattern = { detail: /^细节图/u, square: /^方形图/u, swatch: /^色块图/u, variant: /^SKU图/u }[role];
    const findCell = () => rowCell(tableRole, options, pattern);
    const previews = () => [...findCell()?.querySelectorAll("img") || []].filter(visible)
      .map(image => image.currentSrc || image.getAttribute("src"))
      .filter(src => src && /^(?:https?:|blob:|\/\/)/iu.test(src)).map(src => src.startsWith("//") ? "https:" + src : src);
    const initial = previews();
    if (initial.some(src => src.startsWith("blob:"))) {
      return fail("SHEIN_IMAGE_PENDING", "当前规格已有图片正在处理，请等结果回显后再试。");
    }
    const typeByExtension = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif" };
    const decoded = [];
    for (const file of files) {
      const extension = /^[^/\\\0]{1,140}\.(jpe?g|png|gif)$/iu.exec(String(file?.name))?.[1]?.toLowerCase();
      if (!extension || file.type !== typeByExtension[extension] || typeof file.base64 !== "string" ||
          file.base64.length > 12 * 1024 * 1024) return fail("SHEIN_IMAGE_FORMAT", "SHEIN 图片请使用 JPEG、PNG 或 GIF。");
      let bytes;
      try { bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0)); }
      catch { return fail("SHEIN_IMAGE_FORMAT", "无法读取本地图片数据。"); }
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) return fail("SHEIN_IMAGE_SIZE", "请选择 8 MB 以内的有效图片。");
      if (!crypto.subtle) return fail("SHEIN_IMAGE_FINGERPRINT", "无法核对本地图片内容，请重新打开当前标签后重试。");
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const fingerprint = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
      decoded.push({ name: file.name, type: file.type, extension, bytes, fingerprint });
    }
    const fingerprints = decoded.map(file => file.fingerprint);
    if (fingerprints.length !== new Set(fingerprints).size) return fail("SHEIN_IMAGE_INPUT", "同一规格内有内容相同的待上传图片。");
    // The injection world is tied to this document. Receipts are only valid while the same thumbnails remain in the exact cell.
    const mediaReceipts = Symbol.for("pagelens.shein.mediaReceipts.v2");
    const receipts = document[mediaReceipts] ??= new Map();
    const group = JSON.stringify([categoryPath, role, options.map(clean)]);
    const active = (receipts.get(group) || []).filter(entry => initial.includes(entry.thumb));
    const known = src => one(active.filter(entry => entry.thumb === src))?.fingerprint;
    const expected = initial.slice();
    const review = () => fail("SHEIN_IMAGE_REVIEW", "当前规格图与提供的顺序不一致。已保留原有图片，请在 SHEIN 核对。");
    for (const [index, file] of decoded.entries()) {
      const thumb = expected[index];
      if (thumb && known(thumb) !== file.fingerprint) return role === "detail" ? review() :
        fail("SHEIN_IMAGE_OCCUPIED", "该图片位置已有内容，请先核对当前图片。");
      if (!thumb && active.some(entry => entry.fingerprint === file.fingerprint)) return review();
    }
    const pending = decoded.slice(initial.length);
    if (!pending.length) return live() && findCell() ? { ok: true, status: "unchanged" } :
      fail("SHEIN_IMAGE_TARGET", "图片位置已变化。");
    if (initial.length + pending.length > capacity) return fail("SHEIN_IMAGE_LIMIT", "图片数量超过当前位置的容量。");
    const slot = () => one([...findCell()?.querySelectorAll('input[type="file"]') || []].filter(node => !node.disabled &&
      visible(node.parentElement) && /(?:image\/|\.(?:jpe?g|png|gif))/iu.test(node.accept)));
    const accepts = (field, file) => {
      const types = field.accept.toLowerCase().split(",").map(value => value.trim());
      return types.includes("image/*") || types.includes(file.type) || types.includes("." + file.extension);
    };
    const first = slot();
    if (!first) return fail("SHEIN_IMAGE_TARGET", "未定位到规格对应的唯一图片上传位置。");
    if (pending.some(file => !accepts(first, file))) return fail("SHEIN_IMAGE_FORMAT", "图片类型不符合当前上传位置的要求。");
    for (const file of pending) {
      const field = slot();
      const current = previews();
      if (!live() || !field?.isConnected || !accepts(field, file) ||
          current.length !== expected.length || expected.some((src, index) => src !== current[index])) {
        return fail("SHEIN_IMAGE_TARGET", "图片位置或其原有图片已变化。");
      }
      // Wait for each file before selecting the next, so the gallery order follows the planned upload order.
      const transfer = new DataTransfer();
      transfer.items.add(new File([file.bytes], file.name, { type: file.type }));
      field.files = transfer.files;
      field.dispatchEvent(new Event("change", { bubbles: true }));
      let verified;
      let readySince;
      if (!await waitUntil(() => {
        const displayed = previews();
        const added = displayed[expected.length];
        if (displayed.length !== expected.length + 1 || !/^https?:/iu.test(added) || expected.includes(added) ||
            expected.some((src, index) => src !== displayed[index])) { readySince = undefined; return false; }
        if (added !== verified) { verified = added; readySince = undefined; }
        readySince ??= Date.now();
        return Date.now() - readySince >= 120;
      }, 8500)) {
        return fail("SHEIN_IMAGE_READBACK", "未核对到 SHEIN 图片按预期顺序回显，请检查当前规格图片和上传进度。");
      }
      expected.push(verified);
      active.push({ fingerprint: file.fingerprint, thumb: verified });
      receipts.set(group, active);
      if (receipts.size > 100) receipts.delete(receipts.keys().next().value);
    }
    return { ok: true, status: "verified" };
  }

  if (kind !== "fill") return fail("SHEIN_ACTION_UNSUPPORTED", "此 SHEIN 表单操作不可用。");
  if (expectSupply && rows.length) {
    await waitUntil(() => {
      const table = refs.supply();
      return table && tableRows(table).length > 0;
    }, 5000);
  }
  for (const row of rows) {
    if (!live()) return fail("SHEIN_EDIT_CONTEXT_CHANGED", "SHEIN 商品、类目或弹窗已变化。");
    const options = row.options || [];
    if (!options.length) continue;
    const label = options.join(" / ");
    if (!rowFor(refs.supply(), options) && !rowFor(refs.package(), options)) {
      issues.push({ label, code: "SHEIN_SKU_MISSING", message: "当前表格未找到唯一对应规格。" });
      continue;
    }
    await write(() => rowInput("supply", options, /^价格\s*\(USD\)/u), row.priceUsd, label + " 价格 (USD)", { numeric: true });
    await write(() => rowInput("supply", options, /^商家SKU/u), row.sellerSku, label + " 商家 SKU");
    await write(() => rowInput("package", options, /^含包装重量/u), row.weightG, label + " 包装重量 (g)", { numeric: true });
    const edges = [["lengthCm", "长(最长边)"], ["widthCm", "宽(次长边)"], ["heightCm", "高(最短边)"]];
    if (edges.some(([key]) => clean(row[key])) && await useCentimeters(options, label + " 包装尺寸单位")) {
      for (const [key, prompt] of edges) await write(() => rowInput("package", options, /^含包装尺寸/u,
        `input[placeholder="${prompt}"]`), row[key], label + " 包装" + prompt, { numeric: true });
    }
  }
  if (dimensions) for (const [key, name] of Object.entries(measureHeaders)) {
    await write(() => {
      const table = refs.size();
      const row = table && one(tableRows(table));
      const index = table && columns(table).findIndex(header => header === name + " (cm)");
      return row && index >= 0 && writeable(row.cells[index]);
    }, dimensions[key], "产品" + name + " (cm)", { numeric: true });
  }
  return { ok: true, items, issues, tables: state() };
}
