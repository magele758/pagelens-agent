import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { isCanonicalTemuDraftEditor } from '../../flows/temu/product-listing/tool-adapter.js';
import { countryName } from '../../flows/temu/hosted/pricing/store.js';
import { cnyCents, validMinimumCny } from './minimum-cny.js';
import { pricingShopScope } from './shop-pricing.js';
import { normalizeShopName } from './temu-shop.js';
import { openTemuTaskSession } from './temu-task-session.js';

export function isCreatedTemuProductUrl(href, productId) {
  try {
    const url = new URL(href);
    return url.origin === 'https://agentseller.temu.com' && url.pathname === '/goods/list' &&
      !url.username && !url.password && !url.hash && [...url.searchParams].length === 2 &&
      url.searchParams.get('isSemiManagedSupplier') === '1' && url.searchParams.get('productId') === productId &&
      /^[1-9]\d{0,23}$/u.test(productId || '');
  } catch { return false; }
}

// Chrome runs this self-contained reader in the exact official result document.
export function temuCreatedProductPage({ href, productId, expectedMallId, shopName, title, sellerSku, site, priceCny, quantity }) {
  if (window !== window.top || location.href !== href || location.origin !== 'https://agentseller.temu.com' ||
      location.pathname !== '/goods/list') return { verificationStage: 'tab-scope' };
  const mallIds = new Set(document.cookie.split(';').flatMap(value => {
    const match = /^mallid=(.*)$/u.exec(value.trim());
    if (!match) return [];
    try { return [decodeURIComponent(match[1]).trim()]; } catch { return ['invalid']; }
  }));
  if (!/^[1-9]\d{0,31}$/u.test(expectedMallId) || mallIds.size !== 1 || !mallIds.has(expectedMallId))
    return { verificationStage: 'seller-scope' };
  const clean = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const text = node => clean(node?.innerText || node?.textContent);
  const compact = value => clean(value).replace(/\s+/gu, '');
  const visible = node => node?.getClientRects().length && !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(node).visibility !== 'hidden';
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const seller = all('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]');
  if (!seller.some(node => text(node) === clean(shopName))) return { verificationStage: 'seller-scope' };
  const inputs = all('input[placeholder="多个查询请空格或逗号依次输入"]').filter(node => clean(node.value) === sellerSku);
  if (inputs.length !== 1 || !all('span,div,button,[role="combobox"]').some(node => compact(text(node)) === 'SKU(精准查询)'))
    return { verificationStage: 'query-scope' };
  const counters = new Set(all('div[class*="TAB_tabItem_"],div[class*="TAB_lineLabel_"]').map(node => compact(text(node))));
  const pagination = all('li[class*="PGT_totalText_"]').map(node => compact(text(node)));
  const usablePagination = pagination.length === 1 && pagination[0] === '共有1条';
  const usableCounters = usablePagination && counters.has('全部1') && counters.has('未发布到站点1');
  const staleCounters = usablePagination && counters.has('全部0') && counters.has('未发布到站点0') &&
    ![...counters].some(value => /^(?:全部|未发布到站点)[1-9]\d*$/u.test(value));

  function headerColumns(table) {
    const grid = [];
    for (const [rowIndex, row] of [...(table.tHead?.rows || [])].entries()) {
      const slots = grid[rowIndex] ||= [];
      let column = 0;
      for (const cell of row.cells) {
        while (slots[column]) column++;
        for (let y = rowIndex; y < rowIndex + cell.rowSpan; y++) {
          const target = grid[y] ||= [];
          for (let x = column; x < column + cell.colSpan; x++) target[x] = cell;
        }
        column += cell.colSpan;
      }
    }
    return (grid.at(-1) || []).map(cell => compact(text(cell)));
  }

  const tables = all('table[class*="TB_tableWrapper_"]');
  const receipts = [];
  let nativeTable = false;
  for (const header of tables.filter(table => table.tHead)) {
    const titles = headerColumns(header);
    const columns = ['商品信息', '经营站点', 'SKUID', '库存', 'SKU货号', '申报价格(CNY)'].map(label =>
      titles.filter(name => name === label).length === 1 ? titles.indexOf(label) : -1);
    if (columns.includes(-1)) continue;
    nativeTable = true;
    let body = header;
    if (!header.tBodies.length) {
      const owner = header.closest('div[class*="TB_innerMiddle_"]');
      const outer = owner?.closest('div[class*="TB_outerWrapper_"]');
      const headerArea = header.closest('div[class*="TB_header_"]');
      if (!owner || headerArea?.parentElement !== owner || !owner.closest('div[class*="TB_inner_"]') ||
          !outer?.closest('[class*="__table-with-filter___"]')) continue;
      const siblings = tables.filter(table => table.closest('div[class*="TB_innerMiddle_"]') === owner);
      const headerTables = siblings.filter(table => table.tHead);
      const bodyTables = siblings.filter(table => !table.tHead && table.tBodies.length === 1 &&
        table.closest('div[class*="TB_body_"]')?.parentElement === owner);
      if (headerTables.length !== 1 || bodyTables.length !== 1) continue;
      [body] = bodyTables;
    }
    const rows = all('tbody > tr', body).filter(row => row.closest('table') === body && row.cells.length > Math.max(...columns));
    if (rows.length !== 1) continue;
    const [info, market, skuId, stock, code, quote] = columns.map(index => text(rows[0].cells[index]));
    const ids = [...info.matchAll(/(?:^|\s)(SPU|SKC)\s*ID\s*:\s*([1-9]\d{0,23})(?=\D|$)/giu)];
    const spu = ids.filter(([, label]) => label.toUpperCase() === 'SPU');
    const skc = ids.filter(([, label]) => label.toUpperCase() === 'SKC');
    const currentTitle = info.split(/\s*类目\s*:\s*/u)[0];
    const cny = /^(?:¥\s*)?(\d+(?:\.\d{1,2})?)$/u.exec(quote);
    if (spu.length !== 1 || spu[0][2] !== productId || skc.length !== 1 ||
        !/^[1-9]\d{0,23}$/u.test(skuId) || clean(currentTitle).toLowerCase() !== clean(title).toLowerCase() ||
        code !== sellerSku || market !== site || !/^\d+$/u.test(stock) || Number(stock) !== quantity ||
        !cny || Number(cny[1]) !== priceCny) continue;
    receipts.push({ productId, skcId: skc[0][2], skuId, listingStatus: '未发布到站点' });
  }
  if (!usableCounters)
    return { verificationStage: 'counter-scope', ...(staleCounters && receipts.length === 1 && { retryableCounters: true }) };
  return receipts.length === 1 ? receipts[0] : { verificationStage: nativeTable ? 'row-scope' : 'table-scope' };
}

export async function readCreatedTemuProduct(tabId, href, input, signal, api = globalThis.chrome) {
  if (!isCreatedTemuProductUrl(href, input.productId)) return { verificationStage: 'tab-scope' };
  signal?.throwIfAborted();
  const tab = await api.tabs.get(tabId);
  if (tab?.url !== href || tab.pendingUrl) return { verificationStage: 'document-changed' };
  const [reply] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] },
    func: temuCreatedProductPage, args: [{ href, ...input }] });
  if (reply?.frameId !== 0 || !reply.documentId || !reply.result ||
      (await api.tabs.get(tabId))?.url !== href) return { verificationStage: 'document-changed' };
  const [verified] = await api.scripting.executeScript({ target: { tabId, documentIds: [reply.documentId] },
    func: temuCreatedProductPage, args: [{ href, ...input }] });
  signal?.throwIfAborted();
  const current = await api.tabs.get(tabId);
  if (current?.url !== href || current.pendingUrl || verified?.frameId !== 0 ||
      verified.documentId !== reply.documentId || JSON.stringify(verified.result) !== JSON.stringify(reply.result))
    return { verificationStage: 'document-changed' };
  return verified.result;
}

export function createdTemuProductScope({ href, shopName, expectedMallId, title, sellerSku, site, price, quantity, minimumCny }) {
  if (!isCanonicalTemuDraftEditor(href) || !/^[1-9]\d{0,31}$/u.test(expectedMallId || '') ||
      !shopName || typeof title !== 'string' || !title.trim() || !/^[\p{L}\p{N}._-]{1,64}$/u.test(sellerSku || '') ||
      !/^[\p{L} .'-]{2,40}站$/u.test(site || '') || !validMinimumCny(minimumCny) ||
      cnyCents(price) === null || cnyCents(price) < cnyCents(minimumCny) ||
      !Number.isSafeInteger(Number(quantity)) || Number(quantity) < 1) return null;
  const productId = new URL(href).searchParams.get('productDraftId');
  return { productId, expectedMallId, shopName, title, sellerSku, site, priceCny: Number(price), quantity: Number(quantity) };
}

export function createdTemuProductReceipt(row, scope, { draftUrl, site, pricingShop, minimumCny, submitted }) {
  const { productId, skcId, skuId, listingStatus } = row;
  return {
    status: 'completed', message: '已在 Temu 核实商品编号，站点状态为未发布到站点。',
    receipt: { productId, skcId, skuId },
    data: { platform: 'temu', shopId: scope.expectedMallId, shopName: scope.shopName, site, pricingShop,
      draftUrl, createdProductVerification: true, phase: 'created_verified', submitted, sellerSku: scope.sellerSku, listingStatus,
      verifiedSkuCount: 1, lowestCny: scope.priceCny, verifiedQuantity: scope.quantity, minimumCny },
  };
}

export async function executeTemuVerifyCreatedProduct(params, context = {}, {
  api = globalThis.chrome, openSession = hostedSession, read = readCreatedTemuProduct,
} = {}) {
  const miss = (verificationStage, message) => ({ status: 'needs_review', message,
    data: { platform: 'temu', submitted: false, preflight: true, verificationStage } });
  const { signal, validateTemuSession } = context;
  const pricingShop = pricingShopScope(params?.pricingShop);
  const { product, resumeDraftUrl, minimumCny } = params || {};
  if (params?.verifyCreatedProduct !== true || params.platform !== 'temu' || params.mode !== 'publish' ||
      !pricingShop?.browserRegistered || !validateTemuSession || params.shopId !== pricingShop.mallId ||
      normalizeShopName(params.shopName) !== pricingShop.shopName || !Array.isArray(product?.skus) || product.skus.length !== 1) {
    return miss('task-scope', '已创建商品的只读核对范围不完整。');
  }
  const [sku] = product.skus;
  const market = countryName(params.site);
  const site = market === '英国' ? 'UK' : params.site;
  const scope = createdTemuProductScope({ href: resumeDraftUrl, shopName: pricingShop.shopName, expectedMallId: pricingShop.mallId,
    title: product.title, sellerSku: sku.sellerSku, site: market + '站',
    price: sku.price ?? product.price, quantity: sku.quantity ?? product.quantity, minimumCny });
  if (!scope) return miss('task-scope', '当前任务缺少可核实的原草稿或 SKU 数据。');
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return miss('shop-permission', '跨境助手尚未获得 Temu 卖家页读取权限。');
  let session;
  try {
    signal?.throwIfAborted();
    const candidates = (await api.tabs.query({ url: 'https://agentseller.temu.com/goods/list*' })).filter(tab =>
      Boolean(tab.incognito) === Number.isInteger(api.privateWindowId) && !tab.discarded && !tab.pendingUrl && Number.isInteger(tab.id) &&
      Number.isInteger(tab.windowId) && isCreatedTemuProductUrl(tab.url, scope.productId));
    if (candidates.length !== 1) return miss('tab-scope', '未找到当前 Chrome 中已打开的唯一 Temu 商品结果页。');
    const [tab] = candidates;
    session = await openTemuTaskSession(openSession, {
      signal, keep: true, create: false, chromeApi: api, windowId: tab.windowId, preferredTabId: tab.id,
    }, { signal, validateTemuSession, pricingShop });
    if (normalizeShopName(session?.name) !== scope.shopName || session.tab?.windowId !== tab.windowId ||
        session.tab.id !== tab.id || session.tab.url !== tab.url || session.tab.pendingUrl)
      return miss('shop-window', '当前卖家窗口与任务指定店铺或商品结果页不同。');
    const proved = await read(tab.id, tab.url, scope, signal, api);
    if (proved?.productId !== scope.productId) {
      const stage = ['seller-scope', 'tab-scope', 'query-scope', 'counter-scope', 'table-scope', 'row-scope', 'document-changed']
        .includes(proved?.verificationStage) ? proved.verificationStage : 'document-changed';
      return miss(stage, '官方列表未回读到准确匹配的 SKU、商品状态、站点、申报价和库存。');
    }
    return createdTemuProductReceipt(proved, scope, { draftUrl: resumeDraftUrl, site, pricingShop, minimumCny, submitted: false });
  } catch (error) {
    signal?.throwIfAborted();
    return miss(session ? 'document-changed' : 'shop-window', 'Temu 商品核对页已变化，或当前登录店铺没有通过核对。');
  } finally {
    await session?.release?.().catch(() => {});
  }
}
