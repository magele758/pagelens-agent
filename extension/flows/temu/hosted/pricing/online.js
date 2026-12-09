export const tencentSheetPermissionError = "请允许插件读取 docs.qq.com 后再同步在线核价表。";
export const tencentSheetLimitError = "工作簿超出在线读取范围，请导出 XLSX 后上传。";
export const tencentSheetUnavailableError = "未在当前腾讯文档中找到唯一匹配的工作表，请核对原始页签名称。";
const tencentSheetUrl = /^https:\/\/docs\.qq\.com\/sheet\/[A-Za-z0-9_-]{8,96}(?:\?tab=[A-Za-z0-9_-]{1,64})?$/u;
export const isTencentSheetUrl = input => typeof input === "string" && input === input.trim() && tencentSheetUrl.test(input);
export const isTencentWorksheetName = value => typeof value === "string" && value.length <= 120 &&
  Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/u.test(value);

function documentKey(input) {
  const u = new URL(input);
  const match = /^\/sheet\/([a-z0-9_-]+)\/?$/i.exec(u.pathname);
  if (u.origin !== "https://docs.qq.com" || !match || u.username || u.password) {
    throw Error("请输入腾讯文档在线表格链接。");
  }
  return match[1];
}

// Executed in the Tencent Docs tab. Only the sheets shown in the tab bar are read.
export async function readRenderedWorkbook(key, limits, requestedSheet) {
  const checkPage = () => location.origin === "https://docs.qq.com"
    && location.pathname.replace(/\/$/, "") === "/sheet/" + key;
  async function waitFor(read, message) {
    for (let i = 0; i < 120; i++) {
      if (!checkPage()) throw Error("腾讯文档地址已经改变。");
      const result = read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error(message);
  }
  const workbook = await waitFor(() => window.SpreadsheetApp?.workbook?.activeSheet
    && window.SpreadsheetApp.workbook, "无法打开腾讯表格，请检查浏览器的登录状态和查看权限。");
  const tabs = () => [...document.querySelectorAll('[role="tab"][data-tab-id]')].filter(tab =>
    requestedSheet === undefined || !tab.closest('[hidden],[aria-hidden="true"],[inert]'));
  const displayed = await waitFor(() => tabs().length && tabs()
    .map(tab => ({id: tab.dataset.tabId, name: tab.getAttribute("aria-label")})), "未读到工作表标签。");
  const selected = requestedSheet === undefined ? displayed : displayed.filter(tab => tab.name === requestedSheet);
  if (requestedSheet !== undefined && selected.length !== 1) return { sheetUnavailable: true };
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
        throw Error("工作表「" + name + "」超出在线读取容量，请从腾讯文档导出 XLSX。");
      }
      examinedCells += height * width;
      if (limits && examinedCells > limits.cells) throw overLimit();
      const rows = [], formulas = {}, formats = {};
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
          if ((value == null || value === "") && !formula) continue;
          if (limits) {
            outputUnits += JSON.stringify(value ?? null).length + (typeof formula === "string" ? formula.length : 0);
            if (outputUnits > limits.textUnits) throw overLimit();
          }
          row[c] = value ?? null;
          const addr = r + "," + c;
          if (formula) formulas[addr] = formula;
          if (!limits && cell.style?.numberFormat?.formatCode) formats[addr] = cell.style.numberFormat.formatCode;
        }
        if (row.length) rows[r] = Array.from(row, v => v ?? null);
      }
      sheets.push({name, rows:Array.from(rows, row => row || []), formulas, formats});
    }
  } finally {
    if (checkPage() && workbook.activeSheet?.getSheetId() !== original) clickTab(original);
  }
  return {sheets};
}

export async function readOnlineWorkbook(url, {signal, api = globalThis.chrome, limits, sheet} = {}) {
  const key = documentKey(url);
  if (sheet !== undefined && !isTencentWorksheetName(sheet)) throw Error(tencentSheetUnavailableError);
  const origin = "https://docs.qq.com/*";
  signal?.throwIfAborted();
  if (!await api.permissions.contains({origins:[origin]})) {
    throw Error(tencentSheetPermissionError);
  }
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
