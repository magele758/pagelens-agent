import { dailySources } from '../../flows/daily-operations/catalog.js';
import { readRequestedDailySections } from '../../flows/daily-operations/runtime.js';
import { readShopeeMarketing } from '../../flows/shopee/marketing-runtime.js';
import { isHostedLoginUrl } from '../../flows/temu/hosted/sessions.js';

const SHOPEE = 'https://seller.shopee.cn';
const shopeeRoutes = {
  'marketing.recommended': ['/portal/marketing'],
  'marketing.official': ['/portal/marketing/cmt-cb/list/campaign', { source: '3' }],
  'marketing.nominations': ['/portal/marketing/cmt-cb/list'],
  'marketing.discounts': ['/portal/marketing/list/discount'],
  'marketing.flashSale': ['/portal/marketing/shop-flash-sale/list'],
  'marketing.globalDiscounts': ['/portal/marketing/global-discount/list'],
  'marketing.vouchers': ['/portal/marketing/vouchers/list'],
};

export function selectReadActions({ platform, metrics, shopId, site }) {
  const collected = new Map();
  if (!['fangguo', 'temu', 'shopee'].includes(platform) || !Array.isArray(metrics) || !metrics.length || metrics.length > 12)
    throw Error('请明确指定平台及 1–12 个数据项。');
  if (platform === 'shopee') {
    if (!/^\d{1,24}$/u.test(shopId || '')) throw Error('Shopee 需要明确目标店铺编号。');
    return [...new Set(metrics)].map(metric => {
      if (!Object.hasOwn(shopeeRoutes, metric)) throw Error('不支持的 Shopee 数据项。');
      const [route, query] = shopeeRoutes[metric];
      const url = new URL(route, SHOPEE);
      url.search = new URLSearchParams({ ...query, cnsc_shop_id: shopId });
      return { metric, url };
    });
  }
  for (const metric of new Set(metrics)) {
    const [source, section, extra] = typeof metric === 'string' ? metric.split(':') : [];
    const target = Object.hasOwn(dailySources, source) ? dailySources[source] : null;
    if (!target || extra != null || !target.sections.includes(section) ||
        (platform === 'fangguo') !== (source === 'orders')) throw Error('指定的数据项不属于当前平台。');
    const region = new URL(target.url).hostname === 'agentseller-eu.temu.com' ? 'eu' : 'global';
    if (platform === 'temu' && site && site !== region) throw Error('指定的平台数据项与站点不一致。');
    if (!collected.has(source)) collected.set(source, { source, region, sections: [] });
    collected.get(source).sections.push(section);
  }
  return [...collected.values()];
}

async function openShopeeMetric(url, signal, api = chrome) {
  if (!await api.permissions.contains({ origins: [SHOPEE + '/*'] })) throw Error('插件无 Shopee 站点读取权限。');
  const tab = await api.tabs.create({ url: url.href, active: false });
  try {
    const start = Date.now();
    let live;
    do {
      signal.throwIfAborted();
      live = await api.tabs.get(tab.id);
      if (isHostedLoginUrl(live.url, 'shopee')) return { complete: false, code: 'login-required', message: '请先登录 Shopee 卖家中心。' };
      if (!live.pendingUrl && live.status === 'complete' && live.url && live.url !== 'about:blank') break;
      await new Promise(resolve => setTimeout(resolve, 300));
    } while (Date.now() - start < 35000);
    const committed = new URL(live.url);
    if (committed.origin !== url.origin || committed.pathname !== url.pathname ||
        committed.searchParams.get('cnsc_shop_id') !== url.searchParams.get('cnsc_shop_id')) {
      throw Error('页面离开了指定的 Shopee 店铺。');
    }
    const report = await readShopeeMarketing({ tab: live, signal, translate: false, allPages: false });
    return {
      complete: !report.sources.some(item => item.failed), count: report.records.length,
      scope: report.scope, capturedAt: report.capturedAt, warnings: report.warnings,
      records: report.records.slice(0, 24).map(row => ({ title: row.title, type: row.type, status: row.status })),
    };
  } finally { await api.tabs.remove(tab.id).catch(() => {}); }
}

export async function executeCollect(params, {
  signal, api, daily = readRequestedDailySections, shopee = openShopeeMetric, includeMetricValues = false,
} = {}) {
  if (params.platform === 'temu' && params.shopId && !params.shopName)
    throw Error('当前 Temu 数据页只支持按准确店铺名称核对目标。');
  const actions = selectReadActions(params);
  const metrics = [];
  for (const item of actions) {
    signal.throwIfAborted();
    try {
      if (item.url) metrics.push({ metric: item.metric, ...await shopee(item.url, signal, api) });
      else metrics.push(...await daily(item.source, item.sections, {
        startDay: params.startDay, endDay: params.endDay, expectedAccount: params.shopName, signal,
        // Return the verified period and aggregate cards on the workbench path as well as the relay.
        includeMetricValues: includeMetricValues || (params.platform === 'temu' && Boolean(params.shopName?.trim()) &&
          dailySources[item.source].mode === 'analytics'),
        ...(api && { api }),
      }));
    } catch (error) {
      signal.throwIfAborted();
      for (const metric of item.url ? [item.metric] : item.sections.map(section => item.source + ':' + section)) {
        metrics.push({ metric, complete: false, code: error.code || 'read-failed', message: error.message });
      }
    }
  }
  return {
    status: metrics.every(item => item.complete) ? 'completed' : 'needs_review',
    data: { platform: params.platform, site: params.site, shopId: params.shopId, shopName: params.shopName, metrics },
  };
}
