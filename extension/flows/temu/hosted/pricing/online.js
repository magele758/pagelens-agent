export const tencentSheetPermissionError = "请允许插件读取 docs.qq.com 后再同步在线核价表。";
export const feishuSheetPermissionError = "请允许插件读取 feishu.cn 后再同步飞书在线表格。";
export const tencentSheetLimitError = "工作簿超出在线读取范围，请导出 XLSX 后上传。";
export const tencentSheetUnavailableError = "未在当前在线表格中找到唯一匹配的工作表，请核对原始页签名称。";
export class TencentWorkbookReadError extends Error {}
const tencentSheetUrl = /^https:\/\/docs\.qq\.com\/sheet\/[A-Za-z0-9_-]{8,96}(?:\?tab=[A-Za-z0-9_-]{1,64})?$/u;
const feishuSheetUrl = /^https:\/\/[a-z0-9-]+\.feishu\.cn\/sheets\/[A-Za-z0-9_-]{8,96}(?:\?[^\s#]{1,256})?$/u;
export const isTencentSheetUrl = input => typeof input === "string" && input === input.trim() && tencentSheetUrl.test(input);
export const isFeishuSheetUrl = input => typeof input === "string" && input === input.trim() && feishuSheetUrl.test(input);
export const isOnlineSheetUrl = input => isTencentSheetUrl(input) || isFeishuSheetUrl(input);
export const isTencentWorksheetName = value => typeof value === "string" && value.length <= 120 &&
  Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/u.test(value);

function feishuDocumentKey(input) {
  const u = new URL(input);
  const match = /^\/sheets\/([A-Za-z0-9_-]{8,96})\/?$/u.exec(u.pathname);
  if (!/^[a-z0-9-]+\.feishu\.cn$/u.test(u.hostname) || u.protocol !== "https:" || !match || u.username || u.password) {
    throw Error("请输入飞书在线表格链接。");
  }
  return { origin: u.origin, token: match[1] };
}

function documentKey(input) {
  const u = new URL(input);
  const match = /^\/sheet\/([a-z0-9_-]+)\/?$/i.exec(u.pathname);
  if (u.origin !== "https://docs.qq.com" || !match || u.username || u.password) {
    throw Error("请输入腾讯文档在线表格链接。");
  }
  return match[1];
}

// Executed in the Tencent Docs tab. Only the sheets shown in the tab bar are read.
export async function readRenderedWorkbook(key, limits, requestedSheet, capture) {
  const checkPage = () => location.origin === "https://docs.qq.com"
    && location.pathname.replace(/\/$/, "") === "/sheet/" + key;
  async function waitFor(read, message) {
    const deadline = capture ? Date.now() + 60_000 : null;
    for (let i = 0; deadline === null ? i < 120 : Date.now() < deadline; i++) {
      if (!checkPage()) throw Error("腾讯文档地址已经改变。");
      const result = read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error(message);
  }
  const workbook = await waitFor(() => {
    const current = window.SpreadsheetApp?.workbook;
    if (current?.activeSheet && (!capture?.discover || current.activeSheet.getIsInitialized())) return current;
  }, "无法打开腾讯表格，请检查浏览器的登录状态和查看权限。");
  const tabs = () => [...document.querySelectorAll('[role="tab"][data-tab-id]')].filter(tab =>
    (requestedSheet === undefined && !capture) || !tab.closest('[hidden],[aria-hidden="true"],[inert]'));
  const displayed = await waitFor(() => tabs().length && tabs()
    .map(tab => ({id: tab.dataset.tabId, name: tab.getAttribute("aria-label")})), "未读到工作表标签。");
  if (capture?.discover) return { worksheets: displayed };
  const selected = requestedSheet === undefined ? displayed : displayed.filter(tab => tab.name === requestedSheet);
  if (requestedSheet !== undefined && (selected.length !== 1 || capture && selected[0].id !== capture.id))
    return { sheetUnavailable: true };
  const original = workbook.activeSheet.getSheetId();
  const sheets = [];
  const overLimit = () => Error("工作簿超出在线读取范围，请导出 XLSX 后上传。");
  if (limits && selected.length > limits.sheets) throw overLimit();
  let examinedCells = 0, outputUnits = 0;
  const clickTab = id => tabs().find(tab => tab.dataset.tabId === id)?.click();
  try {
    for (const {id, name} of selected) {
      if (workbook.activeSheet.getSheetId() !== id) clickTab(id);
      const sheet = await waitFor(() => {
        const active = workbook.activeSheet;
        return active?.getSheetId() === id && active.getIsInitialized() && active;
      }, "腾讯文档尚未加载工作表「" + name + "」。");
      const height = sheet.getRowCount(), width = sheet.getColCount();
      if (!Number.isSafeInteger(height * width) || height * width > 3000000) {
        if (capture) throw overLimit();
        throw Error("工作表「" + name + "」超出在线读取容量，请从腾讯文档导出 XLSX。");
      }
      examinedCells += height * width;
      if (limits && examinedCells > limits.cells) throw overLimit();
      const rows = [], formulas = {}, formats = {}, images = {};
      const safeImageUrl = candidate => {
        if (typeof candidate !== "string") return "";
        const trimmed = candidate.trim();
        if (!trimmed || trimmed.length > 1024) return "";
        try {
          const parsed = new URL(trimmed);
          return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : "";
        } catch { return ""; }
      };
      const pickUrlFromObj = (obj, depth = 0) => {
        if (!obj || typeof obj !== "object" || depth > 3) return "";
        for (const key of ["url", "src", "imgUrl", "imageUrl", "downloadUrl", "previewUrl", "originUrl", "thumbUrl", "cdnUrl"]) {
          const hit = safeImageUrl(obj[key]);
          if (hit) return hit;
        }
        for (const key of ["image", "img", "cellImage", "media", "data", "info", "value"]) {
          if (obj[key] && typeof obj[key] === "object") {
            const nested = pickUrlFromObj(obj[key], depth + 1);
            if (nested) return nested;
          }
        }
        return "";
      };
      const resolveImageId = id => {
        if (!id || typeof id !== "string") return "";
        const managers = [sheet.imageManager, workbook.imageManager, workbook.worksheetManager?.imageManager, window.SpreadsheetApp?.imageManager];
        for (const mgr of managers) {
          if (!mgr) continue;
          const direct = safeImageUrl(mgr.getImageUrl?.(id) || mgr.getUrl?.(id) || mgr.images?.[id]?.url || mgr.map?.get?.(id)?.url);
          if (direct) return direct;
          const record = mgr.getImage?.(id) || mgr.get?.(id) || mgr.images?.[id];
          const fromRec = pickUrlFromObj(record);
          if (fromRec) return fromRec;
        }
        return "";
      };
      const floatLists = [
        sheet.getImages?.(), sheet.getDrawings?.(), sheet.getFloatingImages?.(),
        sheet.imageList, sheet.drawings, sheet.floatingImages, sheet.cellImages,
      ];
      for (const list of floatLists) {
        if (!list) continue;
        const items = Array.isArray(list) ? list : typeof list.values === "function" ? [...list.values()] : Object.values(list);
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const r = item.row ?? item.fromRow ?? item.anchor?.row ?? item.position?.row ?? item.range?.startRow;
          const c = item.col ?? item.column ?? item.fromCol ?? item.anchor?.col ?? item.position?.col ?? item.range?.startCol;
          if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0) continue;
          const url = pickUrlFromObj(item) || resolveImageId(item.imageId || item.id || item.fileId);
          if (url) images[r + "," + c] = { url, ...(item.imageId && typeof item.imageId === "string" ? { identifier: item.imageId.slice(0, 120) } : {}) };
        }
      }
      // Decode Tencent Docs canvas cell-image coordinates from same-origin opendoc related_sheet protobuf.
      if (typeof DecompressionStream === "function" && typeof fetch === "function") {
        try {
          const opendocRes = await fetch(
            `/dop-api/opendoc?id=${encodeURIComponent(key)}&outformat=1&normal=1&tab=${encodeURIComponent(id)}`,
            { credentials: "same-origin" },
          );
          if (opendocRes.ok) {
            const payload = await opendocRes.json();
            const b64 = payload?.clientVars?.collab_client_vars?.initialAttributedText?.text?.[0]?.related_sheet;
            if (typeof b64 === "string" && b64.length > 16) {
              const rawBin = atob(b64);
              const compressed = new Uint8Array(rawBin.length);
              for (let bi = 0; bi < rawBin.length; bi++) compressed[bi] = rawBin.charCodeAt(bi);
              const inflated = new Uint8Array(await new Response(
                new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate")),
              ).arrayBuffer());
              const readVarint = (b, pos) => {
                let val = 0, shift = 0;
                while (pos < b.length) {
                  const byte = b[pos++];
                  val += (byte & 0x7f) * (2 ** shift);
                  if (!(byte & 0x80)) break;
                  shift += 7;
                }
                return [val, pos];
              };
              const parseProto = b => {
                let pos = 0;
                const out = [];
                while (pos < b.length) {
                  const [tag, p1] = readVarint(b, pos);
                  const field = Math.floor(tag / 8), wire = tag & 7;
                  pos = p1;
                  if (wire === 0) { const [v, p2] = readVarint(b, pos); pos = p2; out.push([field, 0, v]); }
                  else if (wire === 2) { const [len, p2] = readVarint(b, pos); pos = p2; out.push([field, 2, b.subarray(pos, pos + len)]); pos += len; }
                  else if (wire === 5) pos += 4;
                  else if (wire === 1) pos += 8;
                  else break;
                }
                return out;
              };
              const decoder = new TextDecoder("latin1");
              const f1 = parseProto(inflated).find(x => x[0] === 1 && x[1] === 2)?.[2];
              if (f1) {
                for (const [, , f5] of parseProto(f1).filter(x => x[0] === 5 && x[1] === 2)) {
                  const f19 = parseProto(f5).find(x => x[0] === 19 && x[1] === 2)?.[2];
                  if (!f19) continue;
                  for (const [, , f6] of parseProto(f19).filter(x => x[0] === 6 && x[1] === 2)) {
                    const sub = parseProto(f6);
                    const r = sub.find(x => x[0] === 1 && x[1] === 0)?.[2] ?? 0;
                    const c = sub.find(x => x[0] === 2 && x[1] === 0)?.[2] ?? 0;
                    const f3 = sub.find(x => x[0] === 3 && x[1] === 2)?.[2];
                    if (!f3) continue;
                    const hit = decoder.decode(f3).match(/https:\/\/docimg\d+\.docs\.qq\.com\/image\/[A-Za-z0-9_.-]+/);
                    if (hit) {
                      const clean = safeImageUrl(hit[0]);
                      if (clean) images[r + "," + c] = { url: clean };
                    }
                  }
                }
              }
            }
          }
        } catch { /* Keep cell text capture resilient if opendoc image decode is unavailable. */ }
      }
      for (let r = 0; r < height; r++) {
        const row = [];
        for (let c = 0; c < width; c++) {
          const cell = sheet.getCellDataAtPosition(r, c);
          if (!cell) continue;
          const formula = cell.getFormulaModel?.()?.toString(r, c, workbook.worksheetManager);
          const source = formula ? cell.getCellFormulaResult?.()?.value : cell.value;
          const rendered = ["number", "boolean", "string"].includes(typeof source)
            ? source : cell.formattedValue?.value;
          const value = limits && !["number", "boolean", "string"].includes(typeof rendered) ? null : rendered;
          const addr = r + "," + c;
          if (!images[addr]) {
            let imgUrl = pickUrlFromObj(cell.image || cell.cellImage || cell.img || cell.media || (typeof cell.value === "object" ? cell.value : null));
            if (!imgUrl && typeof formula === "string") {
              const imgCall = /^\s*=?\s*(?:_xlfn\.)?(?:_xlws\.)?IMAGE\s*\(\s*"([^"]+)"/iu.exec(formula);
              if (imgCall) imgUrl = safeImageUrl(imgCall[1]);
              const dispCall = !imgUrl && /^\s*=?\s*(?:_xlfn\.)?(?:_xlws\.)?DISPIMG\s*\(\s*"([A-Za-z0-9_-]{1,120})"/iu.exec(formula);
              if (dispCall) imgUrl = resolveImageId(dispCall[1]);
            }
            if (imgUrl) images[addr] = { url: imgUrl };
          }
          if ((value == null || value === "") && !formula && !images[addr]) continue;
          if (limits) {
            outputUnits += JSON.stringify(value ?? null).length + (typeof formula === "string" ? formula.length : 0);
            if (outputUnits > limits.textUnits) throw overLimit();
          }
          row[c] = value ?? null;
          if (formula) formulas[addr] = formula;
          if (!limits && cell.style?.numberFormat?.formatCode) formats[addr] = cell.style.numberFormat.formatCode;
        }
        if (row.length) rows[r] = Array.from(row, v => v ?? null);
      }
      sheets.push({name, rows:Array.from(rows, row => row || []), formulas, formats, ...(Object.keys(images).length ? { images } : {})});
    }
  } finally {
    if (!capture && checkPage() && workbook.activeSheet?.getSheetId() !== original) clickTab(original);
  }
  return capture ? {sheets, examinedCells, outputUnits} : {sheets};
}

async function openWorkbookWindow(api, url, signal) {
  if (api.windows?.create && api.windows?.remove) {
    let owned;
    try {
      owned = await api.windows.create({ url, type: "normal", focused: false });
      const tab = owned?.tabs?.[0] || (Number.isInteger(owned?.id) &&
        (await api.tabs.query({ windowId: owned.id }))[0]);
      if (Number.isInteger(owned?.id) && Number.isInteger(tab?.id))
        return { id: tab.id, close: () => api.windows.remove(owned.id) };
    } catch { /* Retain the private-tab fallback if normal windows are unavailable. */ }
    if (Number.isInteger(owned?.id)) await api.windows.remove(owned.id).catch(() => {});
  }
  signal.throwIfAborted();
  const tab = await api.tabs.create({ url, active: false });
  if (!Number.isInteger(tab?.id)) throw new TencentWorkbookReadError("未能打开用于读取腾讯文档的 Chrome 标签。");
  return { id: tab.id, close: () => api.tabs.remove(tab.id) };
}

async function workbookStage(signal, message, operation, timeoutMs = 45_000) {
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const stageSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(new TencentWorkbookReadError(message)), timeoutMs);
  let onAbort;
  const stop = new Promise((_, reject) => {
    onAbort = () => reject(stageSignal.reason);
    stageSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([stop, Promise.resolve().then(() => operation(stageSignal))]);
  } finally {
    clearTimeout(timer);
    stageSignal.removeEventListener("abort", onAbort);
  }
}

async function readWorkbookByWorksheet(url, { api, key, signal, sheet, limits, reportProgress }) {
  const owned = await workbookStage(signal, "打开腾讯表格窗口超时，请稍后重试。", async stageSignal => {
    stageSignal.throwIfAborted();
    const window = await openWorkbookWindow(api, url, stageSignal);
    if (stageSignal.aborted) {
      await window.close().catch(() => {});
      stageSignal.throwIfAborted();
    }
    return window;
  });
  try {
    await workbookStage(signal, "腾讯表格页面加载超时，请核对当前 Chrome 的查看权限。", async stageSignal => {
      while (true) {
        stageSignal.throwIfAborted();
        const current = await api.tabs.get(owned.id);
        if (current.status === "complete" && current.url && !current.url.startsWith("about:")) {
          let loaded;
          try { loaded = documentKey(current.url); } catch { /* A login or access redirect cannot be read. */ }
          if (loaded !== key)
            throw new TencentWorkbookReadError("腾讯文档链接已跳转，请核对链接和查看权限。");
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    });
    const capture = async (mode, currentLimits, name, failure) => {
      try {
        const [read] = await workbookStage(signal, failure, stageSignal => {
          stageSignal.throwIfAborted();
          return api.scripting.executeScript({ target: { tabId: owned.id }, world: "MAIN", func: readRenderedWorkbook,
            args: [key, currentLimits, name ?? null, mode] });
        });
        signal?.throwIfAborted();
        if (read?.result) return read.result;
        throw Error(read?.error?.message);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof TencentWorkbookReadError || error?.message === tencentSheetLimitError) throw error;
        throw new TencentWorkbookReadError(failure);
      }
    };
    const { worksheets } = await capture({ discover: true }, null, null, "未能读取腾讯工作表目录，请检查当前文档的查看权限。");
    if (!Array.isArray(worksheets) || !worksheets.length ||
        worksheets.some(item => !item || !/^[A-Za-z0-9_-]{1,64}$/u.test(item.id) || !isTencentWorksheetName(item.name)) ||
        new Set(worksheets.map(item => item.id)).size !== worksheets.length)
      throw new TencentWorkbookReadError("未能核实腾讯工作表目录，请刷新文档后重试。");
    const selected = sheet === undefined ? worksheets : worksheets.filter(item => item.name === sheet);
    if (sheet !== undefined && selected.length !== 1) throw Error(tencentSheetUnavailableError);
    if (selected.length > limits.sheets) throw Error(tencentSheetLimitError);
    const sheets = [], remaining = { ...limits };
    const progress = () => reportProgress?.({ step: "读取腾讯工作表", tabId: owned.id,
      current: sheets.length, total: selected.length });
    await progress();
    for (const { id, name } of selected) {
      const failure = `腾讯工作表未能加载（已读取 ${sheets.length}/${selected.length} 张）。请稍后重试。`;
      const prepared = await capture({ id }, remaining, name, failure);
      if (prepared.sheetUnavailable || prepared.sheets?.length !== 1 || prepared.sheets[0].name !== name ||
          !Number.isSafeInteger(prepared.examinedCells) || prepared.examinedCells < 0 ||
          !Number.isSafeInteger(prepared.outputUnits) || prepared.outputUnits < 0)
        throw new TencentWorkbookReadError(failure);
      remaining.cells -= prepared.examinedCells;
      remaining.textUnits -= prepared.outputUnits;
      if (remaining.cells < 0 || remaining.textUnits < 0) throw Error(tencentSheetLimitError);
      sheets.push(prepared.sheets[0]);
      await progress();
    }
    return { sheets };
  } finally {
    await owned.close().catch(() => {});
  }
}

// Executed in the Feishu Sheets tab. Reads all sheets via same-origin export XLSX or v2/v3 sheet APIs.
async function readRenderedFeishuWorkbook(token, limits, requestedSheet) {
  const rawCsrf = document.cookie.match(/(?:^|;\s*)_csrf_token=([^;]+)/)?.[1] || "";
  let csrf = rawCsrf;
  try { csrf = decodeURIComponent(rawCsrf); } catch { /* keep raw */ }
  const headers = { ...(csrf && { "x-csrftoken": csrf }) };
  const safeUrl = candidate => {
    if (typeof candidate !== "string") return "";
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 1024) return "";
    try {
      const p = new URL(trimmed);
      return p.protocol === "https:" && !p.username && !p.password ? p.href : "";
    } catch { return ""; }
  };

  // Helper: minimal browser-native ZIP + XLSX parser using DecompressionStream("deflate-raw").
  async function parseXlsxBytes(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    const dec = new TextDecoder("utf-8");
    const entries = new Map();
    let p = cdOffset;
    while (p < cdOffset + cdSize) {
      if (view.getUint32(p, true) !== 0x02014b50) break;
      const method = view.getUint16(p + 10, true);
      const compSize = view.getUint32(p + 20, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const localOffset = view.getUint32(p + 42, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      entries.set(name, { method, compSize, localOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    const readEntryBytes = async name => {
      const e = entries.get(name);
      if (!e) return null;
      const lNameLen = view.getUint16(e.localOffset + 26, true);
      const lExtraLen = view.getUint16(e.localOffset + 28, true);
      const start = e.localOffset + 30 + lNameLen + lExtraLen;
      const slice = bytes.subarray(start, start + e.compSize);
      if (e.method === 0) return slice;
      if (e.method === 8 && typeof DecompressionStream === "function") {
        const inflated = await new Response(new Blob([slice]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
        return new Uint8Array(inflated);
      }
      return null;
    };
    const readEntryText = async name => {
      const raw = await readEntryBytes(name);
      return raw ? dec.decode(raw) : "";
    };
    const mediaThumbCache = new Map();
    const compressMediaToDataUrl = async (mediaPath, productionBlank) => {
      const key = productionBlank ? "blank:" + mediaPath : mediaPath;
      if (mediaThumbCache.has(key)) return mediaThumbCache.get(key);
      if (mediaThumbCache.size >= 24 && !productionBlank) return "";
      let out = "";
      try {
        const raw = await readEntryBytes(mediaPath);
        if (raw && raw.byteLength > 0 && raw.byteLength <= 8 * 1024 * 1024 && typeof createImageBitmap === "function") {
          const mime = /\.png$/iu.test(mediaPath) ? "image/png" : /\.webp$/iu.test(mediaPath) ? "image/webp" : "image/jpeg";
          const bmp = await createImageBitmap(new Blob([raw], { type: mime }));
          try {
            // The cylinder renderer and the detail crops both require >= 1000 native pixels.
            const maxDim = productionBlank ? 1254 : 360;
            const scale = Math.min(1, maxDim / Math.max(bmp.width || 1, bmp.height || 1));
            const w = Math.max(1, Math.round((bmp.width || 1) * scale));
            const h = Math.max(1, Math.round((bmp.height || 1) * scale));
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(0, 0, w, h);
              ctx.drawImage(bmp, 0, 0, w, h);
              for (const quality of productionBlank ? [0.94, 0.88, 0.82, 0.76, 0.7] : [0.72]) {
                const candidate = canvas.toDataURL("image/jpeg", quality);
                if (candidate.startsWith("data:image/jpeg;base64,") && candidate.length <= (productionBlank ? 60_000 : 45_000)) {
                  out = candidate;
                  break;
                }
              }
            }
          } finally { bmp.close?.(); }
        }
      } catch { /* keep empty on decode error */ }
      mediaThumbCache.set(key, out);
      return out;
    };
    const parser = new DOMParser();
    const sharedStrings = [];
    const sstXml = await readEntryText("xl/sharedStrings.xml");
    if (sstXml) {
      const doc = parser.parseFromString(sstXml, "application/xml");
      for (const si of doc.getElementsByTagName("si")) {
        const parts = [...si.getElementsByTagName("t")].map(t => t.textContent || "");
        sharedStrings.push(parts.join(""));
      }
    }
    const relsMap = new Map();
    const relsXml = await readEntryText("xl/_rels/workbook.xml.rels");
    if (relsXml) {
      const doc = parser.parseFromString(relsXml, "application/xml");
      for (const rel of doc.getElementsByTagName("Relationship")) {
        const id = rel.getAttribute("Id");
        const target = rel.getAttribute("Target") || "";
        if (id && target) relsMap.set(id, target.startsWith("/") ? target.slice(1) : (target.startsWith("xl/") ? target : "xl/" + target.replace(/^\.\//, "")));
      }
    }
    const wbXml = await readEntryText("xl/workbook.xml");
    if (!wbXml) return null;
    const wbDoc = parser.parseFromString(wbXml, "application/xml");
    const colToIndex = colStr => {
      let n = 0;
      for (let i = 0; i < colStr.length; i++) n = n * 26 + (colStr.charCodeAt(i) - 64);
      return n - 1;
    };
    const outSheets = [];
    for (const sh of wbDoc.getElementsByTagName("sheet")) {
      const name = sh.getAttribute("name") || "";
      const rid = sh.getAttribute("r:id") || sh.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") || "";
      const target = relsMap.get(rid);
      if (!name || !target) continue;
      if (requestedSheet && name !== requestedSheet) continue;
      const xml = await readEntryText(target);
      if (!xml) continue;
      const doc = parser.parseFromString(xml, "application/xml");
      const rows = [];
      const formulas = {};
      const images = {};
      for (const rowEl of doc.getElementsByTagName("row")) {
        const rNum = Number(rowEl.getAttribute("r")) - 1;
        if (!Number.isInteger(rNum) || rNum < 0) continue;
        const arr = [];
        for (const cEl of rowEl.getElementsByTagName("c")) {
          const ref = cEl.getAttribute("r") || "";
          const m = /^([A-Z]+)(\d+)$/u.exec(ref);
          if (!m) continue;
          const colIdx = colToIndex(m[1]);
          const t = cEl.getAttribute("t") || "";
          const fEl = cEl.getElementsByTagName("f")[0];
          const vEl = cEl.getElementsByTagName("v")[0];
          let val = null;
          if (t === "s" && vEl) val = sharedStrings[Number(vEl.textContent)] ?? "";
          else if (t === "inlineStr") val = [...cEl.getElementsByTagName("t")].map(x => x.textContent || "").join("");
          else if (t === "b" && vEl) val = vEl.textContent === "1";
          else if (t === "str" && vEl) val = vEl.textContent || "";
          else if (vEl && vEl.textContent !== "") {
            const num = Number(vEl.textContent);
            val = Number.isFinite(num) ? num : vEl.textContent;
          }
          if (fEl?.textContent) formulas[rNum + "," + colIdx] = "=" + fEl.textContent.replace(/^=/, "");
          if (val !== null && val !== "") arr[colIdx] = val;
        }
        if (arr.length) rows[rNum] = Array.from(arr, v => v ?? null);
      }
      // Also record embedded drawing image anchors (xl/drawings/drawing*.xml) so image cells are detected.
      try {
        const sheetDir = target.includes("/") ? target.slice(0, target.lastIndexOf("/") + 1) : "";
        const sheetBase = target.includes("/") ? target.slice(target.lastIndexOf("/") + 1) : target;
        const sheetRelsXml = await readEntryText(`${sheetDir}_rels/${sheetBase}.rels`);
        if (sheetRelsXml) {
          const srDoc = parser.parseFromString(sheetRelsXml, "application/xml");
          for (const rel of srDoc.getElementsByTagName("Relationship")) {
            const relType = rel.getAttribute("Type") || "";
            const relTarget = rel.getAttribute("Target") || "";
            if (!/\/drawing$/iu.test(relType) || !relTarget) continue;
            const drawPath = relTarget.startsWith("/") ? relTarget.slice(1)
              : relTarget.startsWith("../") ? "xl/" + relTarget.replace(/^(?:\.\.\/)+/, "")
              : (sheetDir + relTarget);
            const drawXml = await readEntryText(drawPath);
            if (!drawXml) continue;
            const drawDir = drawPath.includes("/") ? drawPath.slice(0, drawPath.lastIndexOf("/") + 1) : "";
            const drawBase = drawPath.includes("/") ? drawPath.slice(drawPath.lastIndexOf("/") + 1) : drawPath;
            const drawRelsXml = await readEntryText(`${drawDir}_rels/${drawBase}.rels`);
            const mediaByRid = new Map();
            if (drawRelsXml) {
              const drDoc = parser.parseFromString(drawRelsXml, "application/xml");
              for (const drel of drDoc.getElementsByTagName("Relationship")) {
                const did = drel.getAttribute("Id");
                const dt = drel.getAttribute("Target") || "";
                if (did && dt) {
                  const fullMediaPath = dt.startsWith("/") ? dt.slice(1)
                    : dt.startsWith("../") ? "xl/" + dt.replace(/^(?:\.\.\/)+/, "")
                    : (drawDir + dt);
                  mediaByRid.set(did, {
                    tag: dt.replace(/^.*\//, "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80),
                    path: fullMediaPath,
                  });
                }
              }
            }
            const dDoc = parser.parseFromString(drawXml, "application/xml");
            const anchors = [
              ...dDoc.getElementsByTagNameNS("*", "twoCellAnchor"),
              ...dDoc.getElementsByTagNameNS("*", "oneCellAnchor"),
            ];
            for (const anchor of anchors) {
              const fromEl = anchor.getElementsByTagNameNS("*", "from")[0];
              const rowEl = fromEl?.getElementsByTagNameNS("*", "row")[0];
              const colEl = fromEl?.getElementsByTagNameNS("*", "col")[0];
              const blipEl = anchor.getElementsByTagNameNS("*", "blip")[0];
              const embedId = blipEl?.getAttribute("r:embed") || blipEl?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed") || "";
              const rIdx = Number(rowEl?.textContent);
              const cIdx = Number(colEl?.textContent);
              const mediaInfo = mediaByRid.get(embedId);
              const mediaTag = mediaInfo?.tag || embedId.replace(/[^A-Za-z0-9_-]/g, "_");
              if (Number.isInteger(rIdx) && rIdx >= 0 && Number.isInteger(cIdx) && cIdx >= 0 && mediaTag) {
                const addrKey = rIdx + "," + cIdx;
                const productionBlank = name === "杯子素材" && addrKey === "3,1";
                const dataUrl = mediaInfo?.path ? await compressMediaToDataUrl(mediaInfo.path, productionBlank) : "";
                if (dataUrl) {
                  images[addrKey] = { identifier: mediaTag, dataUrl };
                } else if (!formulas[addrKey]) {
                  formulas[addrKey] = `=DISPIMG("${mediaTag}",1)`;
                }
                if (!rows[rIdx]) rows[rIdx] = [];
                if (rows[rIdx].length <= cIdx) {
                  for (let k = rows[rIdx].length; k <= cIdx; k++) rows[rIdx][k] = null;
                }
              }
            }
          }
        }
      } catch { /* Drawing anchor extraction is best-effort. */ }
      outSheets.push({ name, rows: Array.from(rows, row => row || []), formulas, formats: {}, ...(Object.keys(images).length ? { images } : {}) });
    }
    return outSheets.length ? { sheets: outSheets } : null;
  }

  // Strategy 1: Feishu same-origin XLSX export API (complete multi-sheet fidelity).
  try {
    let ticket = "";
    for (const payload of [
      { token, type: "sheet", file_extension: "xlsx", event_source: 1 },
      { token, type: "sheet", file_extension: "xlsx" },
    ]) {
      const createRes = await fetch("/space/api/export/create", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(payload),
      });
      if (!createRes.ok) continue;
      const created = await createRes.json().catch(() => null);
      if (created?.data?.ticket) {
        ticket = created.data.ticket;
        break;
      }
    }
    if (ticket) {
      let fileToken = "";
      for (let attempt = 0; attempt < 45; attempt++) {
        await new Promise(r => setTimeout(r, 700));
        const pollRes = await fetch(`/space/api/export/result/${encodeURIComponent(ticket)}?token=${encodeURIComponent(token)}&type=sheet`, {
          credentials: "same-origin", headers,
        });
        if (!pollRes.ok) break;
        const polled = await pollRes.json().catch(() => null);
        const st = polled?.data?.result?.job_status;
        if (st === 0 && polled?.data?.result?.file_token) {
          fileToken = polled.data.result.file_token;
          break;
        }
        if (st !== undefined && st !== 1 && st !== 2) break;
      }
      if (fileToken) {
        let dlRes = await fetch(`/space/api/box/stream/download/all/${encodeURIComponent(fileToken)}`, {
          credentials: "same-origin", headers,
        }).catch(() => null);
        if (!dlRes || !dlRes.ok) {
          dlRes = await fetch(`https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/all/${encodeURIComponent(fileToken)}/`, {
            credentials: "include", headers,
          }).catch(() => null);
        }
        if (dlRes && dlRes.ok) {
          const buf = await dlRes.arrayBuffer();
          const parsed = await parseXlsxBytes(buf);
          if (parsed?.sheets?.length) return parsed;
        }
      }
    }
  } catch { /* Fall back to v2/v3 sheet API if export is disabled by sheet permission. */ }

  // Strategy 2: Feishu same-origin sheet metadata + values API.
  const extractCell = raw => {
    if (raw == null) return null;
    if (typeof raw === "string" || typeof raw === "boolean") return raw;
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (Array.isArray(raw)) return raw.map(extractCell).filter(v => v != null && v !== "").join("");
    if (typeof raw === "object") {
      if (typeof raw.text === "string") return raw.text;
      if (typeof raw.formattedValue === "string") return raw.formattedValue;
      if (raw.value !== undefined) return extractCell(raw.value);
    }
    return null;
  };
  const extractCellImage = raw => {
    if (!raw || typeof raw !== "object") return "";
    if (Array.isArray(raw)) {
      for (const item of raw) { const hit = extractCellImage(item); if (hit) return hit; }
      return "";
    }
    for (const k of ["url", "src", "link", "imageUrl", "downloadUrl"]) {
      const hit = safeUrl(raw[k]);
      if (hit && /feishu\.cn|byteimg\.com|larksuite\.com/iu.test(hit)) return hit;
    }
    return "";
  };
  try {
    const metaRes = await fetch(`/space/api/v2/sheet/meta?token=${encodeURIComponent(token)}`, { credentials: "same-origin", headers });
    if (metaRes.ok) {
      const meta = await metaRes.json();
      const rawSheets = meta?.data?.sheets || meta?.data?.meta?.sheets || [];
      const sheetList = Object.values(rawSheets).map(s => ({
        id: s.sheetId || s.sheet_id || s.id,
        name: s.title || s.name,
      })).filter(s => s.id && s.name && (!requestedSheet || s.name === requestedSheet));
      const outSheets = [];
      for (const sh of sheetList) {
        const valRes = await fetch(`/space/api/v2/sheet/values_batch_get?spreadsheetToken=${encodeURIComponent(token)}&ranges=${encodeURIComponent(sh.id)}`, {
          credentials: "same-origin", headers,
        });
        if (!valRes.ok) continue;
        const valJson = await valRes.json();
        const grid = valJson?.data?.valueRanges?.[0]?.values || [];
        const rows = [];
        const images = {};
        for (let r = 0; r < grid.length; r++) {
          const srcRow = Array.isArray(grid[r]) ? grid[r] : [];
          const row = [];
          for (let c = 0; c < srcRow.length; c++) {
            const v = extractCell(srcRow[c]);
            const img = extractCellImage(srcRow[c]);
            if (img) images[r + "," + c] = { url: img };
            if (v !== null && v !== "") row[c] = v;
          }
          if (row.length) rows[r] = Array.from(row, v => v ?? null);
        }
        outSheets.push({ name: sh.name, rows: Array.from(rows, row => row || []), formulas: {}, formats: {}, ...(Object.keys(images).length ? { images } : {}) });
      }
      if (outSheets.length) return { sheets: outSheets };
    }
  } catch { /* No fallback left */ }
  return { sheets: [] };
}

async function readFeishuWorkbook(url, { api, signal, sheet, limits, reportProgress }) {
  const { token } = feishuDocumentKey(url);
  if (sheet !== undefined && !isTencentWorksheetName(sheet)) throw Error(tencentSheetUnavailableError);
  const origin = "https://*.feishu.cn/*";
  signal?.throwIfAborted();
  if (!await api.permissions.contains({ origins: [origin] })) {
    throw Error(feishuSheetPermissionError);
  }
  const owned = await workbookStage(signal, "打开飞书表格窗口超时，请稍后重试。", async stageSignal => {
    stageSignal.throwIfAborted();
    const win = await openWorkbookWindow(api, url, stageSignal);
    if (stageSignal.aborted) {
      await win.close().catch(() => {});
      stageSignal.throwIfAborted();
    }
    return win;
  });
  try {
    await reportProgress?.({ step: "正在打开飞书表格", tabId: owned.id, current: 0, total: 1 });
    await workbookStage(signal, "飞书表格加载超时，请在当前 Chrome 中确认已登录飞书并有查看权限。", async stageSignal => {
      while (true) {
        stageSignal.throwIfAborted();
        const current = await api.tabs.get(owned.id);
        if (current.status === "complete" && current.url && !current.url.startsWith("about:")) {
          if (/accounts\.feishu\.cn|passport\.feishu\.cn|login/iu.test(current.url)) {
            throw new TencentWorkbookReadError("请先在当前 Chrome 登录飞书账号，再点击「同步最新资料」。");
          }
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    });
    await reportProgress?.({ step: "正在自动导出并解析飞书工作表", tabId: owned.id, current: 0, total: 1 });
    const [read] = await workbookStage(signal, "飞书表格读取超时，请确认该表格可查看或可导出后重试。", stageSignal => {
      stageSignal.throwIfAborted();
      return api.scripting.executeScript({
        target: { tabId: owned.id },
        world: "MAIN",
        func: readRenderedFeishuWorkbook,
        args: [token, limits ?? null, sheet ?? null],
      });
    }, 120_000);
    signal?.throwIfAborted();
    const sheets = read?.result?.sheets;
    if (!Array.isArray(sheets) || !sheets.length) {
      throw new TencentWorkbookReadError("未能自动读取飞书表格，请确认当前 Chrome 已登录飞书且具备查看权限。");
    }
    if (sheet !== undefined && (sheets.length !== 1 || sheets[0]?.name !== sheet)) {
      throw Error(tencentSheetUnavailableError);
    }
    await reportProgress?.({ step: "飞书工作表读取完成", tabId: owned.id, current: sheets.length, total: sheets.length });
    return { sheets };
  } finally {
    await owned.close().catch(() => {});
  }
}

export async function readOnlineWorkbook(url, {signal, api = globalThis.chrome, limits, sheet, progressive, reportProgress} = {}) {
  if (isFeishuSheetUrl(url)) {
    return readFeishuWorkbook(url, { api, signal, sheet, limits, reportProgress });
  }
  const key = documentKey(url);
  if (sheet !== undefined && !isTencentWorksheetName(sheet)) throw Error(tencentSheetUnavailableError);
  const origin = "https://docs.qq.com/*";
  signal?.throwIfAborted();
  if (!await api.permissions.contains({origins:[origin]})) {
    throw Error(tencentSheetPermissionError);
  }
  if (progressive) return readWorkbookByWorksheet(url, { api, key, signal, sheet, limits, reportProgress });
  // Use a private worker tab so changing sheets never moves the user's selection.
  signal?.throwIfAborted();
  const tab = await api.tabs.create({url, active:false});
  let closing;
  const close = () => closing ??= api.tabs.remove(tab.id).catch(() => {});
  signal?.addEventListener("abort", close, {once:true});
  try {
    let ready = false;
    for (let i = 0; i < 150; i++) {
      signal?.throwIfAborted();
      const current = await api.tabs.get(tab.id);
      if (current.status === "complete" && current.url && !current.url.startsWith("about:")) {
        if (documentKey(current.url) !== key) throw Error("腾讯文档链接已跳转，请核对链接和查看权限。");
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    signal?.throwIfAborted();
    if (!ready) throw Error("腾讯表格网页未加载，请核对链接和查看权限。");
    const [read] = await api.scripting.executeScript({target:{tabId:tab.id},
      world:"MAIN", func:readRenderedWorkbook, args:sheet !== undefined ? [key, limits ?? null, sheet] : limits ? [key, limits] : [key]});
    signal?.throwIfAborted();
    if (sheet !== undefined && (read?.result?.sheetUnavailable || read?.result?.sheets?.length &&
        (read.result.sheets.length !== 1 || read.result.sheets[0]?.name !== sheet))) throw Error(tencentSheetUnavailableError);
    if (!read?.result?.sheets?.length) throw Error(read?.error?.message || "腾讯文档没有返回工作表，请核对当前账号权限。");
    return read.result;
  } finally {
    signal?.removeEventListener("abort", close);
    await close();
  }
}
