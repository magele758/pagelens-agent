import { withTaskIndicator } from './task-indicator.js';
import { sellerPageWait, tabLoading } from '../../lib/seller-page-wait.js';
import { isOnlineSheetUrl, readOnlineWorkbook, feishuSheetPermissionError, tencentSheetPermissionError, tencentSheetLimitError } from '../../flows/temu/hosted/pricing/online.js';
import { templatePage } from './tiktok-template.js';
import { campaignCommand, runCampaign } from './tiktok-campaign.js';
import { readTiktokSellerData } from '../../flows/tiktok-shop/seller-operations/runtime.js';
import { openTiktokWorkflowTab, waitForTiktok } from '../../flows/tiktok-shop/seller-operations/workflow-tab.js';
import { TIKTOK_SELLER_ORIGIN, isTiktokSellerLoginUrl } from '../../flows/tiktok-shop/seller-operations/routes.js';

const localMX = 'https://seller-mx.tiktok.com';
const origins = new Set([localMX, TIKTOK_SELLER_ORIGIN]);
const pages = {
  workbook: ['/product/manage'],
  products: ['/product/manage', 'products'], orders: ['/order', 'orders'],
  campaigns: ['/promotion/campaign-tools/all', 'campaigns'],
  registrations: ['/promotion/campaign-tools/management', 'campaigns'],
  promotions: ['/promotion/marketing-tools/management', 'campaigns'],
  marketing: ['/compass/data-overview', 'marketing'], finance: ['/finance/bills', 'finance'],
  ads: ['/ads-creation'], opportunities: ['/product/opportunity', 'products'],
  stock: ['/product/stock', 'products'], single: ['/product/create'],
  'category-template': ['/product/batch/publish'], template: ['/product/batch/publish'], publish: ['/product/batch/publish'], upload: ['/product/batch/publish'],
};
export function tiktokCommand(input) {
  const { operation, origin, name, file } = input;
  if (operation === 'shops') return { operation };
  if (typeof operation !== 'string' || (!Object.hasOwn(pages, operation) && !operation.startsWith('campaign-')) || !origins.has(origin) || typeof name !== 'string' ||
      !name.trim() || name.length > 160) return null;
  if (operation.startsWith('campaign-')) return campaignCommand(input);
  if (operation === 'workbook') {
    if (!isOnlineSheetUrl(file?.url)) return null;
    return { operation, origin, name, file: { url: file.url } };
  }
  if (operation === 'category-template') {
    const path = file?.path;
    if (!Array.isArray(path) || path.length < 2 || path.length > 6 ||
        path.some(part => typeof part !== 'string' || !part.trim() || part.length > 90)) return null;
    return { operation, origin, name, file: { path } };
  }
  const transfer = operation === 'upload' || operation === 'publish';
  if (operation === 'publish' && (!Number.isInteger(file?.count) || file.count < 1 || file.count > 300 ||
      (file.skuCount != null && (!Number.isInteger(file.skuCount) || file.skuCount < file.count || file.skuCount > 300)) ||
      !/^MX-[0-9]{13}\.xlsx$/.test(file.name))) return null;
  if (transfer && (typeof file?.name !== 'string' || !/^[^/\\\0]{1,180}\.xlsx$/iu.test(file?.name || '') ||
      typeof file?.data !== 'string' || file.data.length > 27962028 ||
      !file.data.startsWith('UEsDB') || !/^[A-Za-z0-9+/=]+$/u.test(file.data))) return null;
  return { operation, origin, name, ...(transfer && { file: { name: file.name, data: file.data, ...(operation === 'publish' && { count: file.count, ...(file.skuCount != null && { skuCount: file.skuCount }) }) } }) };
}

// Serialized into an isolated world. Never accept a selector, script or URL from the workbench.
export function sellerPage({ origin, name, phase, file, path }) {
  const clean = s => s?.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const url = new URL(location.href);
  const region = url.searchParams.get('shop_region') || (url.hostname === 'seller-mx.tiktok.com' ? 'MX' : '');
  if (url.origin !== origin || region !== 'MX' || url.pathname.includes('login')) return { error: '请先登录墨西哥站商家后台。' };
  const nav = document.querySelector('#navbar') || document.querySelector('header');
  const names = new Set([...nav?.querySelectorAll('[class*="shop-name" i],[class*="seller-name" i],[class*="ub-trigger" i] [class*="ub-text" i]') || []]
    .filter(e => e.getClientRects().length).map(e => clean(e.innerText)).filter(Boolean));
  if (names.size !== 1) return { error: '未识别到唯一的店铺，请在商品管理页核对登录。' };
  const current = [...names][0];
  if (name && current !== name) return { error: '店铺已切换，请重新选择店铺。' };
  const shop = { origin, name: current, region, sandbox: /^SANDBOX_MX/i.test(current) };
  if (phase === 'identify') return { shop };
  if (phase === 'first' || phase === 'compact') {
    if (url.pathname !== path || document.querySelector('[aria-modal=true], [role=dialog]'))
      return { error: '请核对商家后台页面或关闭弹窗后重试。' };
    const pagers = [...document.querySelectorAll('[data-tid=m4b_pagination]')].filter(e => e.getClientRects().length);
    if (pagers.length !== 1) return { shop };
    const pager = pagers[0];
    const size = pager.querySelector('.core-select-view-value');
    const total = Number(pager.querySelector('.core-pagination-total-text')?.innerText.match(/[\d,]+/)?.[0].replaceAll(',', ''));
    // Hidden tabs may never hydrate virtual rows. Only shrink when the full shop fits the 25-page limit.
    if (path === '/product/manage' && document.hidden && total > 10 && total <= 250 && parseInt(size?.innerText, 10) > 10) {
      if (phase === 'first') {
        size.click();
        return { compact: true };
      }
      const options = [...document.querySelectorAll('[role=option]')].filter(e => e.getClientRects().length &&
        /^10\s*\/\s*(?:页|page|página)$/i.test(clean(e.innerText)) && !e.closest('a,button,form'));
      if (options.length === 1) {
        options[0].click();
        return { changed: true };
      }
    }
    const first = [...pager.querySelectorAll('li')].find(e => clean(e.innerText) === '1' &&
      !e.querySelector('button,a,input') && !e.closest('form') && e.getClientRects().length);
    if (first && pager.querySelector('li[aria-current=true]') && !first.matches('[aria-current=true]')) {
      first.click();
      return { changed: true };
    }
    return { shop };
  }
  if (url.pathname !== '/product/batch/publish') return { error: '请打开批量上传页面。' };
  const upload = [...document.querySelectorAll('input[type=file]')].filter(e => /\.xlsx/i.test(e.accept));
  if (phase === 'prepare') {
    const header = [...document.querySelectorAll('.pulse-collapse-item-header-title, [role=button]')]
      .find(e => /上传电子表格|upload spreadsheet|subir hoja de c[áa]lculo/i.test(e.innerText));
    if (!upload.length || !upload[0].parentElement.getClientRects().length) header?.click();
    return { shop };
  }
  if (phase === 'attach') {
    const input = upload[0];
    if (/\.xlsx\s*\n\s*[\d.]+\s*(?:KB|MB|B)\b/i.test(document.body.innerText) ||
        upload.length !== 1 || input.disabled || input.files.length ||
        !input.parentElement.getClientRects().length || document.querySelector('[role=dialog][aria-modal=true]'))
      return { error: '上传区尚未就绪或已有文件，请查看商家后台。' };
    const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
    if (bytes.length > 20 * 1024 * 1024 || bytes[0] !== 80 || bytes[1] !== 75) return { error: '请使用 20 MB 以内的 XLSX。' };
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], file.name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { attached: true, shop };
  }
  const text = document.body.innerText;
  const issue = /无法处理该图片 URL|无法导入出错商品|修复\s*[1-9]\d*\s*件出错的商品/.test(text)
    ? '平台预览发现商品或图片错误，未导入，请查看在线编辑器。'
    : text.split('\n').find(s => /上传失败|文件格式错误|模板(?:格式)?错误|请重新下载模板|无法解析|模板不匹配|导入失败|upload failed|invalid template|plantilla incorrecta|error al subir/i.test(s));
  const ready = text.match(/(\d+)\s*款商品准备就绪/);
  const imported = text.match(/(\d+)\s*件商品导入成功/);
  if (phase === 'import') {
    const count = text.match(/你正在上架\s*(\d+)\s*款商品[（(]\s*(\d+)\s*个\s*SKU[）)]/i);
    const buttons = [...document.querySelectorAll('button')].filter(b => b.getClientRects().length &&
      clean(b.innerText) === '导入' && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    if (issue || imported || !text.split('\n').some(s => s.trim() === file.name) ||
        Number(ready?.[1]) !== file.count || Number(count?.[1]) !== file.count || Number(count?.[2]) !== (file.skuCount ?? file.count) ||
        buttons.length !== 1 || document.querySelector('[role=dialog][aria-modal=true]'))
      return { error: '表格、商品数或导入状态不一致，未点击导入。请查看平台预览。' };
    buttons[0].click();
    return { clicked: true };
  }
  return { shop, issue: issue?.slice(0, 120), ready: Number(ready?.[1]) || 0,
    imported: Number(imported?.[1]) || 0, preview: /商品预览|product preview|vista previa del producto/i.test(text) };
}

async function inspect(api, tab, args, documentId) {
  const [out] = await api.scripting.executeScript({
    target: { tabId: tab.id, ...(documentId ? { documentIds: [documentId] } : { frameIds: [0] }) },
    world: 'ISOLATED', func: sellerPage, args: [args],
  });
  if (!out?.result || !out.documentId || out.frameId !== 0) throw Error('无法确认当前页面，请刷新店铺。');
  return { ...out.result, documentId: out.documentId };
}

const orderPrivate = /客户|顾客|联系人|收货人|买家|地址|电话|邮箱|buyer|customer|phone|address|email|cliente|comprador|dirección|correo|teléfono/iu;
export function publicRecords(records, kind) {
  const itemPhotos = ['orders', 'campaigns', 'marketing'].includes(kind);
  return records.map(row => ({ page: row.page, table: row.table,
    ...(itemPhotos && row.productImageUrls?.length && { productImageUrls: row.productImageUrls }),
    ...(kind === 'products' && row.thumbnailUrl && { thumbnailUrl: row.thumbnailUrl }),
    fields: Object.fromEntries(Object.entries(row.fields || {}).filter(([key]) => !orderPrivate.test(key))) }));
}
const inFlight = new Set();
export async function readTikTokWorkbook(api, url, read = readOnlineWorkbook) {
  if (!isOnlineSheetUrl(url)) return { error: '请粘贴飞书表格或腾讯文档的链接。' };
  const limits = { sheets: 100, cells: 500000, textUnits: 2 * 1024 * 1024 };
  try {
    const raw = await read(url, { api, limits, signal: AbortSignal.timeout(180000), progressive: true });
    const sheets = raw.sheets.map(({name, rows}) => ({name, rows}));
    if (!sheets.length || sheets.length > limits.sheets ||
        new TextEncoder().encode(JSON.stringify(sheets)).length > 8 * 1024 * 1024) return { error: tencentSheetLimitError };
    return { sheets };
  } catch (err) {
    if ([feishuSheetPermissionError, tencentSheetPermissionError, tencentSheetLimitError].includes(err?.message))
      return { error: err.message };
    return { error: '在线表格未读取完成，请在当前 Chrome 中确认文档可以打开。' };
  }
}

// Track ownership before navigation starts so redirects and timeouts also release the tab.
const temporaryTabs = new Set();
async function withSellerTab(api, href, accepts, read) {
  let id;
  try {
    const tab = await openTiktokWorkflowTab({ tabs: api.tabs, href, accepts,
      onTemporaryTab(value) { id = value; temporaryTabs.add(id); } });
    return await read(tab);
  } finally {
    if (id !== undefined) {
      temporaryTabs.delete(id);
      const current = await api.tabs.get(id).catch(() => null);
      const url = current?.pendingUrl || current?.url;
      // Leave tabs the user has taken over or navigated elsewhere alone.
      if (current && !current.active && (!url || url === 'about:blank' || accepts(url) || isTiktokSellerLoginUrl(url)))
        await api.tabs.remove(id).catch(() => {});
    }
  }
}

async function identifySeller(api, tab, origin) {
  const waiting = sellerPageWait();
  while (true) {
    const current = await api.tabs.get(tab.id);
    if (isTiktokSellerLoginUrl(current.pendingUrl || current.url)) throw Object.assign(Error('请先登录 TikTok Shop 商家后台。'), { code: 'seller-login' });
    const busy = tabLoading(current);
    if (!busy) {
      if (new URL(current.url).origin !== origin) throw Error('TikTok Shop 页面已跳转。');
      const identity = await inspect(api, tab, { origin, phase: 'identify' });
      if (identity.shop) return identity;
    }
    if (!waiting(busy)) return {};
    await waitForTiktok(null, 300);
  }
}

function visitSeller(api, origin, read) {
  const href = origin + '/product/manage?shop_region=MX';
  return withSellerTab(api, href, value => {
    try {
      const u = new URL(value);
      return u.origin === origin && u.pathname === '/product/manage' &&
        (u.searchParams.get('shop_region') || (origin === localMX ? 'MX' : '')) === 'MX';
    } catch { return false; }
  }, read);
}

const taskLabels = {
  shops: '识别 TikTok Shop 店铺', products: '读取商品', stock: '读取库存', orders: '读取订单',
  marketing: '读取经营数据', finance: '读取账单', opportunities: '查找商品机会',
  campaigns: '读取活动', registrations: '读取报名记录', promotions: '读取促销信息',
  workbook: '读取货品表', publish: '批量上架商品', upload: '上传商品表格',
  'category-template': '读取类目模板', template: '下载商品模板',
};

export async function manageTiktokShop(api, payload, checkConnection, callerId, scope, signal) {
  const label = taskLabels[payload.operation] || (payload.operation.startsWith('campaign-') ? '处理活动报名' : '操作 TikTok Shop');
  // Keep the seller check and both document readers in the initiating workbench window.
  // Relay tasks without a caller tab retain the assigned browser session.
  if (payload.operation === 'workbook' && Number.isInteger(callerId) && api.tabs.get) {
    const caller = await api.tabs.get(callerId);
    if (caller?.incognito) return { error: '请从已连接的普通窗口读取 TikTok Shop 表格。' };
    if (Number.isInteger(caller?.windowId)) {
      const tabs = api.tabs;
      api = Object.assign(Object.create(api), { tabs: Object.assign(Object.create(tabs), {
        create: options => tabs.create({ ...options, active: false, windowId: caller.windowId }),
      }) });
    }
  }
  return withTaskIndicator(api, label, scoped => runShop(scoped, payload, checkConnection, callerId, scope, signal), signal);
}

async function runShop(api, payload, checkConnection, callerId, scope, signal) {
  const { operation, origin, name, file } = payload;
  const tabs = await api.tabs.query({ url: [...origins].map(url => url + '/*') });
  const candidates = tabs.filter(t => !temporaryTabs.has(t.id) && t.url && !t.incognito && !t.pendingUrl && !isTiktokSellerLoginUrl(t.url) &&
    origins.has(new URL(t.url).origin) && (!origin || new URL(t.url).origin === origin));
  if (operation === 'shops') {
    const byShop = new Map();
    for (const t of candidates) {
      const { shop } = await inspect(api, t, { origin: new URL(t.url).origin, phase: 'identify' }).catch(() => ({}));
      if (shop) byShop.set(JSON.stringify([shop.origin, shop.name]), shop);
    }
    if (!byShop.size && api.tabs.create) {
      let failed = false;
      for (const seller of [TIKTOK_SELLER_ORIGIN, localMX]) {
        await checkConnection();
        const identity = await visitSeller(api, seller, tab => identifySeller(api, tab, seller)).catch(error => {
          if (error.code !== 'seller-login') failed = true;
          return null;
        });
        await checkConnection();
        if (identity?.shop) return { shops: [identity.shop] };
      }
      if (failed) return { error: '商家后台暂时无法读取，请检查网络和插件访问权限后重新识别。' };
    }
    return { shops: [...byShop.values()] };
  }
  if (inFlight.has(origin)) return { error: '该站点有任务正在处理，请稍后重试。' };
  inFlight.add(origin);
  let sent = false;
  try {
    if (operation === 'workbook') {
      // The paired workbench supplies a sheet link. Verify the selected MX seller before and after reading.
      await checkConnection();
      return await visitSeller(api, origin, async tab => {
        const { shop, documentId } = await identifySeller(api, tab, origin);
        const mismatch = { error: '请重新核对当前 TikTok Shop 店铺。' };
        if (shop?.name !== name || shop.origin !== origin || shop.region !== 'MX') return mismatch;
        await checkConnection();
        const result = await readTikTokWorkbook(api, file.url);
        await checkConnection();
        const after = await inspect(api, tab, { origin, name, phase: 'identify' }, documentId);
        return after.shop?.name === name ? { shop, ...result } : mismatch;
      });
    }
    if (operation.startsWith('campaign-')) return await runCampaign(api, payload, checkConnection, callerId, scope);
    const [path, kind] = pages[operation];
    const href = origin + path + '?shop_region=MX';
    const accepts = value => {
      try {
        const url = new URL(value);
        return url.origin === origin && (url.pathname === path ||
          (operation === 'ads' && url.pathname.startsWith('/ads-creation/'))) &&
          (url.searchParams.get('shop_region') || (origin === localMX ? 'MX' : '')) === 'MX';
      } catch { return false; }
    };
    // A previous workbook may still be waiting for confirmation in an existing tab.
    const publish = operation === 'publish';
    const discover = operation === 'category-template';
    await checkConnection();
    const verify = async tab => {
      const identity = await identifySeller(api, tab, origin);
      if (identity.shop?.name !== name || identity.shop.origin !== origin || identity.shop.region !== 'MX')
        throw Error('无法核对目标店铺，请返回店铺管理刷新。');
      await checkConnection();
      return identity;
    };
    if (kind || discover) return await withSellerTab(api, href, accepts, async tab => {
      const identity = await verify(tab);
      if (discover) {
        const [output] = await api.scripting.executeScript({
          target: { tabId: tab.id, documentIds: [identity.documentId] }, world: 'ISOLATED',
          func: templatePage, args: [{ origin, name, path: file.path }],
        });
        await checkConnection();
        if (!output?.result || output.documentId !== identity.documentId || output.frameId !== 0)
          return { error: '模板下载页已变化。' };
        return { shop: identity.shop, ...output.result };
      }
      if (['products', 'stock', 'campaigns', 'orders'].includes(operation)) {
        const page = phase => inspect(api, tab, { origin, name, phase, path }, identity.documentId);
        let start = await page('first');
        if (start.compact) {
          await waitForTiktok(null, 320);
          start = await page('compact');
          if (start.changed) {
            await waitForTiktok(null, 900);
            start = await page('first');
          }
        }
        if (start.error) return start;
        if (start.changed) await waitForTiktok(null, 900);
      }
      const current = await api.tabs.get(tab.id);
      if (!accepts(current.url)) return { error: '商家后台页面已发生变化，请重试。' };
      const report = await readTiktokSellerData({ tab: current, kind, allPages: true, opened: true, background: true, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(135_000)]) : AbortSignal.timeout(135_000) });
      if (report.shop?.name !== name || report.shop.origin !== origin || (report.shop.region && report.shop.region !== 'MX'))
        return { error: '采集时店铺已切换，已丢弃结果。' };
      const { records, pages, collectedAt, stats, warnings, total, hasMore, emptyMessage, overview } = report;
      if (kind === 'products' && total && records.length < total && !warnings.length)
        warnings.push(`读取到 ${records.length} / ${total} 条商品，请回到商品第一页刷新。`);
      await checkConnection();
      return { shop: identity.shop, report: { records: publicRecords(records, kind), pages, collectedAt, stats, warnings, total, hasMore, emptyMessage, overview } };
    });
    // Explicit navigation and writes require a visible, verified seller tab.
    const existing = !publish && operation !== 'upload' && candidates.find(t => accepts(t.url));
    const tab = await openTiktokWorkflowTab({ tabs: api.tabs, href, accepts,
      tab: existing && await api.tabs.update(existing.id, { active: true }) });
    const identity = await verify(tab);
    if (!publish && operation !== 'upload') return { shop: identity.shop, opened: true };
    const step = (phase, extra = {}) => inspect(api, tab, { origin, name, phase, ...extra }, identity.documentId);
    const ready = await step('prepare');
    if (ready.error) return ready;
    await waitForTiktok(null, 750);
    await checkConnection();
    if (!(await api.tabs.get(tab.id)).active) return { error: '页面已切换，未上传。' };
    sent = true;
    const receipt = await step('attach', { file });
    if (!receipt.attached) return receipt;
    let clicked = false;
    for (let i = 0; i < (publish ? 70 : 30); i++) {
      await waitForTiktok(null, 700);
      const status = await step('status');
      if (publish && !status.issue && !status.error && !status.imported) {
        if (!clicked && status.ready && status.preview) {
          await checkConnection();
          const result = await step('import', { file: { name: file.name, count: file.count, skuCount: file.skuCount } });
          if (!result.clicked) return result;
          clicked = true;
        }
        continue;
      }
      if (status.issue || status.error || status.ready || status.imported || status.preview)
        return { shop: identity.shop, attached: true, issue: status.error || status.issue,
          preview: status.preview, ready: status.ready, imported: status.imported };
    }
    return { shop: identity.shop, attached: true };
  } catch (err) {
    return { error: sent ? '上传结果待核对，请查看导入历史，避免重复上传。' :
      /TikTok|店铺|页面|登录/.test(err.message) ? err.message.slice(0, 150) : '无法读取该页面，请确认商家后台已登录并允许插件访问。' };
  } finally {
    inFlight.delete(origin);
  }
}
