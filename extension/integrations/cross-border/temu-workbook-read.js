import {
  feishuSheetPermissionError, isFeishuSheetUrl, isOnlineSheetUrl, isTencentWorksheetName, readOnlineWorkbook,
  TencentWorkbookReadError, tencentSheetLimitError, tencentSheetPermissionError, tencentSheetUnavailableError,
} from '../../flows/temu/hosted/pricing/online.js';

const maxReceiptBytes = 144 * 1024;
const maxEmbeddedImageReceiptBytes = 512 * 1024;
const maxRawBytes = 2 * 1024 * 1024;
const limits = { sheets: 100, cells: 3_000_000, textUnits: maxRawBytes };
const sourceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const shopIdPattern = /^[1-9][0-9]{0,23}$/u;
const sheetName = value => typeof value === 'string' && value.trim() && value.length <= 128 &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const needsReview = message => ({ status: 'needs_review', message });
const encoder = new TextEncoder();
const withinReceiptLimit = (result, limit = maxReceiptBytes) => encoder.encode(JSON.stringify(result)).byteLength <= limit;

async function compressedWorkbook(bytes, limit = maxReceiptBytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  if (compressed.byteLength > Math.floor(limit * 3 / 4)) return null;
  let binary = '';
  for (let offset = 0; offset < compressed.length; offset += 32_768)
    binary += String.fromCharCode(...compressed.subarray(offset, offset + 32_768));
  return btoa(binary);
}

function cellAddress(row, col) {
  let label = '';
  for (let index = col + 1; index > 0; index = Math.floor((index - 1) / 26))
    label = String.fromCharCode(65 + (index - 1) % 26) + label;
  return label + (row + 1);
}

const allowedImageHosts = /(?:^|\.)(?:docs\.gtimg\.com|gtimg\.com|qpic\.cn|myqcloud\.com|docs\.qq\.com|feishu\.cn|byteimg\.com|kwcdn\.com|temustatic\.com)$/iu;

function safeImageUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
      allowedImageHosts.test(parsed.hostname) ? parsed.href : undefined;
  } catch { return undefined; }
}

const safeDataImageUrl = value =>
  typeof value === 'string' && value.length <= 60_000 &&
  /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]{16,}$/u.test(value) ? value : undefined;

function observedImageCells(rows, formulas, images) {
  const result = {};
  for (const [position, formula] of Object.entries(formulas ?? {})) {
    if (!/^\d{1,7},\d{1,5}$/u.test(position) || typeof formula !== 'string') continue;
    const [row, col] = position.split(',').map(Number);
    if (!rows[row] || col >= rows[row].length) continue;
    const call = /^\s*=?\s*(?:_xlfn\.)?(?:_xlws\.)?(DISPIMG|IMAGE)\s*\(/iu.exec(formula);
    if (!call) continue;
    const identifier = call[1].toUpperCase() === 'DISPIMG' &&
      /^\s*"([A-Za-z0-9_-]{1,120})"\s*[,)]/u.exec(formula.slice(call[0].length))?.[1];
    result[cellAddress(row, col)] = { kind: 'formula', ...(identifier && { identifier }) };
  }
  for (const [position, entry] of Object.entries(images ?? {})) {
    if (!/^\d{1,7},\d{1,5}$/u.test(position) || !entry || typeof entry !== 'object') continue;
    const [row, col] = position.split(',').map(Number);
    const url = safeImageUrl(entry.url);
    const dataUrl = safeDataImageUrl(entry.dataUrl);
    if (!url && !dataUrl) continue;
    const addr = cellAddress(row, col);
    const prev = result[addr];
    const identifier = typeof entry.identifier === 'string' && /^[A-Za-z0-9_-]{1,120}$/u.test(entry.identifier)
      ? entry.identifier : prev?.identifier;
    result[addr] = url
      ? { kind: prev?.kind || 'link', url, ...(identifier && { identifier }) }
      : { kind: 'embedded', dataUrl, ...(identifier && { identifier }) };
  }
  return result;
}

function capturedSheets(workbook) {
  const { sheets } = workbook || {};
  if (!Array.isArray(sheets) || !sheets.length || sheets.length > limits.sheets) return;
  const names = new Set();
  const result = [];
  for (const sheet of sheets) {
    const { name, rows, formulas, images } = sheet || {};
    if (!sheetName(name) || names.has(name) || !Array.isArray(rows) || rows.length > 1_048_576 ||
        !rows.every(row => Array.isArray(row) && row.length <= 16_384 && row.every(value => value === null ||
          typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)))) return;
    names.add(name);
    const imageCells = observedImageCells(rows, formulas, images);
    result.push({ name, rows, ...(Object.keys(imageCells).length && { imageCells }) });
  }
  return result;
}

export async function executeTemuWorkbookRead(input, { approved, signal, reportProgress } = {}, { api, read = readOnlineWorkbook, now = Date.now } = {}) {
  if (approved !== true) throw Error('请先确认读取此店铺的工作簿。');
  const { platform, shopId, sourceId, url, sheet } = input || {};
  if (platform !== 'temu' || typeof shopId !== 'string' || !shopIdPattern.test(shopId) ||
      typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId) || !isOnlineSheetUrl(url) ||
      sheet !== undefined && !isTencentWorksheetName(sheet) ||
      Object.keys(input).some(key => !['platform', 'shopId', 'sourceId', 'url', 'sheet'].includes(key)))
    throw Error('请核对已保存的 Temu 在线工作簿来源。');
  const isFeishu = isFeishuSheetUrl(url);
  signal?.throwIfAborted();
  let sheets;
  try {
    sheets = capturedSheets(await read(url, { ...(api && { api }), signal, limits, progressive: true, reportProgress,
      ...(sheet !== undefined && { sheet }) }));
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.message === tencentSheetPermissionError)
      return needsReview('PageLens 尚未获准访问腾讯文档。请回到工作台允许读取后继续同步。');
    if (error?.message === feishuSheetPermissionError)
      return needsReview('PageLens 尚未获准访问飞书文档。请重载扩展或允许访问 feishu.cn 后继续同步。');
    if (error instanceof TencentWorkbookReadError) return needsReview(error.message);
    if ([tencentSheetLimitError, tencentSheetUnavailableError].includes(error?.message)) return needsReview(error.message);
    return needsReview(`未能读取${isFeishu ? '飞书' : '腾讯'}表格，请在当前 Chrome 中打开该链接并检查查看权限。`);
  }
  signal?.throwIfAborted();
  if (!sheets) return needsReview('未收到可核对的工作表数据，请上传 Excel 原件。');
  if (sheet !== undefined && (sheets.length !== 1 || sheets[0].name !== sheet)) return needsReview(tencentSheetUnavailableError);
  const scope = { platform, shopId, sourceId, capturedAt: new Date(now()).toISOString(), source: { kind: isFeishu ? 'feishu' : 'tencent', url } };
  const completed = { status: 'completed', message: `已读取 ${sheets.length} 张${isFeishu ? '飞书' : '腾讯'}工作表。` };
  const hasEmbeddedData = sheets.some(s => Object.values(s.imageCells || {}).some(img => Boolean(img?.dataUrl)));
  const receiptLimit = hasEmbeddedData ? maxEmbeddedImageReceiptBytes : maxReceiptBytes;
  const bytes = encoder.encode(JSON.stringify(sheets));
  if (bytes.byteLength > maxRawBytes) return needsReview(tencentSheetLimitError);
  const result = { ...completed, data: { ...scope, sheets } };
  if (withinReceiptLimit(result, maxReceiptBytes)) return result;
  const compressedSheets = await compressedWorkbook(bytes, receiptLimit).catch(() => null);
  signal?.throwIfAborted();
  if (!compressedSheets) return needsReview(tencentSheetLimitError);
  const packed = { ...completed, data: { ...scope, compression: 'gzip-base64', compressedSheets } };
  return withinReceiptLimit(packed, receiptLimit) ? packed : needsReview(tencentSheetLimitError);
}
