import { readOnlineWorkbook } from '../../flows/temu/hosted/pricing/online.js';
import { indexWorkbook, saveBook } from '../../flows/temu/hosted/pricing/store.js';

const sheetUrl = /^https:\/\/docs\.qq\.com\/sheet\/[A-Za-z0-9_-]{8,96}(?:\?tab=[A-Za-z0-9_-]{1,64})?$/u;
const maxSheets = 100;
const maxQuotes = 600;
const maxReceiptBytes = 144 * 1024;
const snapshotIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const issue = message => ({ status: 'needs_review', message });
const validName = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit &&
  value === value.trim() && !/[\u0000-\u001F\u007F]/u.test(value);
const validUrl = value => typeof value === 'string' && value === value.trim() && sheetUrl.test(value);
const validIdentity = quote => quote?.currency === 'CNY' && validName(quote.style, 120) && validName(quote.country, 64);
const withinByteLimit = data => new TextEncoder().encode(JSON.stringify(data)).length <= maxReceiptBytes;

export function onlinePricingBook(snapshot) {
  const { sourceUrl, readAt, quotes, snapshotId } = snapshot || {};
  const positive = value => Number.isFinite(value) && value > 0;
  if (typeof snapshotId !== 'string' || snapshotId.length !== 36 || !snapshotIdPattern.test(snapshotId) ||
    !validUrl(sourceUrl) || !Number.isSafeInteger(readAt) || readAt <= 0 || !Array.isArray(quotes) ||
    !quotes.length || quotes.length > maxQuotes || !quotes.every(quote => validIdentity(quote) &&
      positive(quote.listing) && positive(quote.floor) &&
      ['activity', 'traffic', 'startupTraffic', 'costAfterSales', 'selling'].every(key => quote[key] == null || positive(quote[key]))) ||
    !withinByteLimit({ sourceUrl, readAt, quotes })) return;
  return { source: sourceUrl, at: readAt, quotes, snapshotId };
}

export async function executePricingSheetRead({ platform, url } = {}, { approved, signal } = {}, {
  read = readOnlineWorkbook, save = saveBook,
} = {}) {
  if (approved !== true) throw Error('请先确认同步腾讯核价表。');
  if (platform !== 'temu' || !validUrl(url)) {
    throw Error('请输入有效的腾讯文档在线表格链接。');
  }
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(150_000);
  const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let book;
  try {
    const workbook = await read(url, { signal: readSignal });
    if (!workbook.sheets?.length || workbook.sheets.length > maxSheets) {
      return issue('工作表数量超出在线同步范围，或未读取到工作表。');
    }
    book = indexWorkbook(workbook, url);
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) return issue('腾讯核价表加载超时，请稍后重试。');
    if (error.message === '请允许插件读取 docs.qq.com 后再同步在线核价表。') {
      return issue('请在 PageLens「设置 → 高级配置 → 跨境 Bot 派单 → 腾讯文档」授权后，再重试同步。');
    }
    if (error.message === '工作簿中没有同时包含站点、发品价和申报价的有效行。') return issue(error.message);
    return issue('未能读取腾讯核价表的全部工作表，请在当前 Chrome 中打开链接并检查查看权限。');
  }

  const quotes = book.quotes;
  if (quotes.length > maxQuotes) return issue(`读到 ${quotes.length} 条核价记录，超过 ${maxQuotes} 条的在线同步范围。`);
  const invalidCount = quotes.filter(quote => !validIdentity(quote)).length;
  if (invalidCount) return issue(`${invalidCount} 条核价记录的款式或站点名称格式不符合在线同步要求。`);
  const uniquePairs = new Set(quotes.map(({ style, country }) => JSON.stringify([style, country])));
  const issues = uniquePairs.size < quotes.length ? ['有款式和站点组合重复，使用前需要核对这些报价。'] : [];
  const sheetCount = book.inventory.length;
  const quoteCount = quotes.length;
  const data = { platform, sourceUrl: url, readAt: book.at, sheetCount, quoteCount, quotes, issues };
  if (!withinByteLimit(data)) {
    return issue('核价记录超过在线同步容量。');
  }
  signal?.throwIfAborted();
  if (timeout.aborted) return issue('腾讯核价表加载超时，请稍后重试。');
  await save(book);
  return { status: 'completed', message: `已同步 ${sheetCount} 张工作表、${quoteCount} 条核价记录。`, data };
}
