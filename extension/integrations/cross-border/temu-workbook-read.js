import {
  isTencentSheetUrl, isTencentWorksheetName, readOnlineWorkbook, tencentSheetLimitError, tencentSheetPermissionError,
  tencentSheetUnavailableError,
} from '../../flows/temu/hosted/pricing/online.js';

const maxReceiptBytes = 144 * 1024;
const limits = { sheets: 100, cells: 3_000_000, textUnits: maxReceiptBytes * 2 };
const sourceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const shopIdPattern = /^[1-9][0-9]{0,23}$/u;
const sheetName = value => typeof value === 'string' && value.trim() && value.length <= 128 &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const needsReview = message => ({ status: 'needs_review', message });

function cellAddress(row, col) {
  let label = '';
  for (let index = col + 1; index > 0; index = Math.floor((index - 1) / 26))
    label = String.fromCharCode(65 + (index - 1) % 26) + label;
  return label + (row + 1);
}

function observedImageFormulas(rows, formulas) {
  return Object.fromEntries(Object.entries(formulas ?? {}).flatMap(([position, formula]) => {
    if (!/^\d{1,7},\d{1,5}$/u.test(position) || typeof formula !== 'string') return [];
    const [row, col] = position.split(',').map(Number);
    if (!rows[row] || col >= rows[row].length) return [];
    const call = /^\s*=?\s*(?:_xlfn\.)?(?:_xlws\.)?(DISPIMG|IMAGE)\s*\(/iu.exec(formula);
    if (!call) return [];
    const identifier = call[1].toUpperCase() === 'DISPIMG' &&
      /^\s*"([A-Za-z0-9_-]{1,120})"\s*[,)]/u.exec(formula.slice(call[0].length))?.[1];
    return [[cellAddress(row, col), { kind: 'formula', ...(identifier && { identifier }) }]];
  }));
}

function capturedSheets(workbook) {
  const { sheets } = workbook || {};
  if (!Array.isArray(sheets) || !sheets.length || sheets.length > limits.sheets) return;
  const names = new Set();
  const result = [];
  for (const sheet of sheets) {
    const { name, rows, formulas } = sheet || {};
    if (!sheetName(name) || names.has(name) || !Array.isArray(rows) || rows.length > 1_048_576 ||
        !rows.every(row => Array.isArray(row) && row.length <= 16_384 && row.every(value => value === null ||
          typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)))) return;
    names.add(name);
    const imageCells = observedImageFormulas(rows, formulas);
    result.push({ name, rows, ...(Object.keys(imageCells).length && { imageCells }) });
  }
  return result;
}

export async function executeTemuWorkbookRead(input, { approved, signal } = {}, { read = readOnlineWorkbook, now = Date.now } = {}) {
  if (approved !== true) throw Error('请先确认读取此店铺的工作簿。');
  const { platform, shopId, sourceId, url, sheet } = input || {};
  if (platform !== 'temu' || typeof shopId !== 'string' || !shopIdPattern.test(shopId) ||
      typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId) || !isTencentSheetUrl(url) ||
      sheet !== undefined && !isTencentWorksheetName(sheet) ||
      Object.keys(input).some(key => !['platform', 'shopId', 'sourceId', 'url', 'sheet'].includes(key)))
    throw Error('请核对已保存的 Temu 腾讯工作簿来源。');
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(150_000);
  const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let sheets;
  try {
    sheets = capturedSheets(await read(url, { signal: readSignal, limits, ...(sheet !== undefined && { sheet }) }));
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) return needsReview('腾讯表格加载超时，请稍后重试。');
    if (error?.message === tencentSheetPermissionError)
      return needsReview('PageLens 尚未获准访问腾讯文档。请回到工作台允许读取后继续同步。');
    if ([tencentSheetLimitError, tencentSheetUnavailableError].includes(error?.message)) return needsReview(error.message);
    return needsReview('未能读取腾讯表格，请在当前 Chrome 中打开该链接并检查查看权限。');
  }
  readSignal.throwIfAborted();
  if (!sheets) return needsReview('未收到可核对的工作表数据，请上传 Excel 原件。');
  if (sheet !== undefined && (sheets.length !== 1 || sheets[0].name !== sheet)) return needsReview(tencentSheetUnavailableError);
  const data = { platform, shopId, sourceId, capturedAt: new Date(now()).toISOString(), source: { kind: 'tencent', url }, sheets };
  const result = { status: 'completed', message: `已读取 ${sheets.length} 张腾讯工作表。`, data };
  if (new TextEncoder().encode(JSON.stringify(result)).length > maxReceiptBytes) return needsReview(tencentSheetLimitError);
  return result;
}
