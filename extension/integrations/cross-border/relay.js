import { selectReadActions } from './collect.js';
import { executeCrossBorderTask } from './task.js';
import { manageTiktokShop, tiktokCommand } from './tiktok-shop.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { hostedSession, isHostedLoginUrl, TEMU_REGION_ORIGINS } from '../../flows/temu/hosted/sessions.js';

// A valid EU/US seller session may coexist with a logged-out global site.
// Tabs are hints only. Verify the actual account in a fresh, owned tab.
export async function relaySellerSession(platform, options, session = hostedSession) {
  const origins = Object.entries(TEMU_REGION_ORIGINS);
  const tabs = await options.chromeApi.tabs.query({ url: origins.map(([, origin]) => origin + '/*') });
  const regions = new Set();
  for (const tab of tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0))) {
    const entry = origins.find(([, origin]) => tab.url?.startsWith(origin + '/'));
    if (entry && !isHostedLoginUrl(tab.url, 'temu')) regions.add(entry[0]);
  }
  for (const [region] of origins) regions.add(region);
  let loginError, requiredShop;
  for (const region of regions) {
    if (requiredShop && region !== 'global') continue;
    options.signal?.throwIfAborted();
    try {
      const seller = await session(platform, { ...options, fresh: true, keepLoginTab: false, waitForSellerRedirect: true, region });
      const name = normalizeShopName(seller.name);
      if (requiredShop && name !== requiredShop) {
        await seller.release();
        throw Error('全球站与区域站店铺不一致，已停止读取。');
      }
      if (options.requireCatalog && seller.catalogUnavailable) {
        await seller.release();
        if (!isVerifiedTemuShop(name)) throw Error('没有商品权限，无法核对当前店铺。');
        requiredShop = name;
        continue;
      }
      return { ...seller, relayRegion: region };
    } catch (error) {
      if (!['hosted-login', 'login-required'].includes(error.code)) throw error;
      loginError = error;
    }
  }
  if (requiredShop) throw Error('当前区域无商品权限，请在全球站登录同一家店铺。');
  throw loginError;
}

// The capability, never params.action/operation, selects a bundled handler.
// Local files, external sheets, form fills and submissions require local consent.
const operations = new Map();
function register(platform, action, title, approval = false) {
  const id = (platform === 'temu' ? action.startsWith('temu_') ? action : 'temu_' + action :
    'tiktok_' + action.replaceAll('-', '_'));
  operations.set(id, { platform, action, approval, descriptor: {
    kind: 'cross_border', id, sideEffect: approval ? 'write' : 'read',
    title: (platform === 'temu' ? 'Temu · ' : 'TikTok Shop MX · ') + title,
  } });
}
for (const args of [
  ['temu_shop_probe', '识别店铺'], ['temu_inventory', '在售商品及价格'], ['temu_orders', '读取订单'], ['collect', '读取经营指标'],
  ['temu_listing_review', '核对上架结果'], ['temu_verify_created_product', '核验商品'],
  ['pricing_preview', '核价与调价', true], ['daily_operations', '同步每日经营数据', true],
  ['campaign_preview', '活动核算与预填', true], ['market_search', '选品并保存图片', true],
  ['pricing_sheet_read', '读取核价表', true], ['temu_workbook_read', '读取货盘', true],
  ['list', '商品上架', true], ['temu_seller_support', '处理卖家服务', true],
  ['temu_seller_support_batch', '批量处理卖家服务', true],
]) register('temu', ...args);
for (const args of [
  ['shops', '识别店铺'], ['products', '商品列表'], ['stock', 'SKU 库存'], ['orders', '订单'],
  ['campaigns', '平台活动'], ['registrations', '报名记录'], ['promotions', '促销'],
  ['marketing', '经营分析'], ['finance', '账单'], ['opportunities', '商品机会'],
  ['campaign-scan', '筛选活动商品'], ['campaign-preview', '预览活动报名'],
  ['campaign-continue', '继续筛选活动商品'], ['campaign-submit', '提交活动报名', true],
  ['campaign-apply', '批量报名', true], ['workbook', '读取货品和价格表', true],
  ['category-template', '读取类目模板'], ['template', '打开模板页'], ['single', '打开发布页'],
  ['ads', '打开广告页'], ['upload', '上传商品表格', true], ['publish', '批量发布', true],
]) register('tiktok', ...args);

function page(rows, offset, limit) {
  const records = rows.slice(offset, offset + limit);
  const next = offset + records.length;
  return { records, recordCount: rows.length, nextOffset: next < rows.length ? next : null };
}

function inventoryRows(products) {
  const rows = new Map();
  for (const { id, skcId, skuId, title, listed, price, currency, country, thumbnailUrl } of products) {
    if (!skcId || rows.has(skcId)) continue;
    rows.set(skcId, { id, skcId, skuId, title, listed, price, currency, country, thumbnailUrl });
  }
  return [...rows.values()];
}

const failure = (errorCode, errorMessage, result = null) => ({ status: 'failed', errorCode, errorMessage, result });

export function createCrossBorderRelay({ api, confirm, worker, temu = executeCrossBorderTask, tiktok = manageTiktokShop }) {
  async function execute({ taskId, flowId, params = {} }, { signal, scope, baseUrl, check, confirmShop }) {
    const op = operations.get(flowId);
    if (!op) return failure('unsupported_capability', '未注册的跨境操作');
    const { platform, action, approval, descriptor } = op;
    const { offset = 0, limit = 20, approved: ignored, ...input } = params;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
        (input.platform && input.platform !== platform))
      return failure('invalid_params', '请核对平台和分页参数，每次可返回 1 至 50 条。');
    await check();
    if (approval && platform === 'tiktok' && (!input.origin || !(input.name || input.shopName)))
      return failure('shop_required', '请用店铺识别结果指定店铺名称和商家后台地址，核对后再操作。');
    if (approval) {
      const preview = JSON.stringify(input, (key, value) =>
        /^(?:password|cookie|authorization|token|data)$/i.test(key) ? '[已省略]' : value, 2);
      if (!confirm) return failure('approval_required', '请在本机确认操作。');
      const decision = await confirm({ source: 'cross_border', action: flowId, title: descriptor.title,
        origin: new URL(baseUrl).origin, jobId: taskId, tabTitle: input.shopName || input.name || '当前店铺',
        platforms: [platform], chars: preview.length, preview });
      await check();
      if (decision?.approved !== true) return failure('approval_required', '未获得本机确认，未执行操作。');
      await confirmShop?.();
    }
    let result;
    if (platform === 'temu') {
      let items;
      const context = { signal, includeMetricValues: true,
        relaySellerSession: (platform, options) => relaySellerSession(platform, { ...options,
          accountOnly: action === 'temu_shop_probe' || action === 'temu_orders', requireCatalog: action === 'temu_inventory' }),
        workerBase: baseUrl, workerOrigin: new URL(baseUrl).origin,
        onInventory: products => { items = page(inventoryRows(products), offset, limit); } };
      if (action === 'temu_shop_probe' && input.identityOnly === true) {
        const seller = await context.relaySellerSession('temu', { chromeApi: api, signal, keep: true });
        try {
          await check();
          const shopName = normalizeShopName(seller.name);
          if (!isVerifiedTemuShop(shopName)) return failure('shop_unavailable', '未核实当前店铺。');
          return { status: 'succeeded', result: { status: 'completed', data: { shopName, platform } } };
        } finally { await seller.release(); }
      }
      if (action === 'list' && worker) {
        Object.assign(context, await worker.relayListingContext(scope, baseUrl));
        await check();
      }
      if (confirmShop) {
        context.validateTemuSession = async ({ shopName }) => {
          if (input.shopName && shopName !== input.shopName) throw Error('店铺已变化，请核对。');
          await confirmShop();
        };
      }
      if (action === 'collect' && input.days != null) {
        if (![1, 7, 14, 30].includes(input.days) || (input.metrics != null &&
          (!Array.isArray(input.metrics) || input.metrics.some(metric => !/^traffic:近(1|7|14|30)日$/u.test(metric)))))
          return failure('invalid_params', '流量仅支持后台可选的近 1、7、14 或 30 日，其他指标请单独查询。');
        input.metrics = ['traffic:近' + input.days + '日'];
      }
      const args = { ...(action === 'temu_inventory' && { inventoryWorkerMode: 'tabs', cacheMode: 'full', inventoryPageSize: 50 }), ...input, platform };
      if (action === 'collect') {
        try { selectReadActions(args); }
        catch (error) {
          return failure('invalid_params', error.message + ' 首页可单独指定 home:经营概览、home:昨日流量，无需传 days 或 site。');
        }
      }
      const receipt = await temu({ id: taskId, action, params: args, approved: approval }, context, { api });
      await check();
      if (action === 'temu_orders' && receipt.data?.orders) {
        const { orders, ...summary } = receipt.data;
        result = { ...receipt, data: { ...summary, ...page(orders, offset, limit) } };
      } else result = { ...receipt, data: { ...receipt.data, ...items } };
      if (receipt.status !== 'completed' || receipt.data?.cachedFallback)
        return failure('needs_review', receipt.message || '请核对 Temu 任务结果。', result);
    } else {
      let callerId;
      if (action.startsWith('campaign-')) {
        const base = new URL(baseUrl);
        const tabs = await api.tabs.query({ url: base.origin + '/*' });
        callerId = tabs.find(t => t.url?.startsWith(baseUrl.replace(/\/$/, '') + '/ai-agent-web/bot/'))?.id;
      }
      const run = async command => {
        await check();
        const response = await tiktok(api, command, check, callerId, scope, signal);
        await check();
        return response;
      };
      let name = input.name || input.shopName;
      let origin = input.origin;
      if (action === 'shops' || !name || !origin) {
        const found = await run({ operation: 'shops' });
        if (found.error || !found.shops?.length)
          return failure('shop_unavailable', found.error || '请先登录 TikTok Shop 墨西哥站商家后台。');
        if (action === 'shops') return { status: 'succeeded', result: found };
        const matches = found.shops.filter(shop => (!name || shop.name === name) && (!origin || shop.origin === origin));
        if (matches.length !== 1) return failure('shop_mismatch', '请指定已登录的店铺名称和站点。', found);
        ({ name, origin } = matches[0]);
      }
      const command = tiktokCommand({ ...input, name, origin, operation: action });
      if (!command) return failure('invalid_params', '请核对 TikTok Shop 任务参数。');
      result = await run(command);
      if (result.error || result.issue) return failure('needs_review', result.error || result.issue);
      if (result.report) {
        const { records, ...summary } = result.report;
        result = { ...result, report: { ...summary, ...page(records, offset, limit) } };
      }
    }
    return { status: 'succeeded', result };
  }
  return { capabilities: [...operations.values()].map(op => op.descriptor), execute };
}
