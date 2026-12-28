import { withTemuNotices } from './temu-notices.js';
import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { enrichTemuShopOperations } from './temu-ops-enrichment.js';
import { normalizeShopName, isVerifiedTemuShop } from './temu-shop.js';
import { withTaskIndicator } from './task-indicator.js';
import { executeCollect } from './collect.js';
import { executeDailyOperations } from './daily-operations.js';
import { executeCampaignPreview } from './campaign-preview.js';
import { executeListing } from './list.js';
import { executeMarketSearch } from './market-search.js';
import { executePricingSheetRead } from './pricing-sheet-read.js';
import { executePricingPreview } from './pricing-preview.js';
import { executeTemuShopProbe } from './temu-shop-probe.js';
import { executeTemuWorkbookRead } from './temu-workbook-read.js';
import { executeTemuVerifyCreatedProduct } from './temu-created-product.js';
import { executeTemuInventory } from './temu-inventory.js';
import { executeTemuListingReview } from './temu-listing-review.js';
import { executeTemuSellerSupport, executeTemuSellerSupportBatch } from './temu-seller-support.js';

const labels = {
  temu_orders: '读取订单', collect: '采集经营数据', daily_operations: '同步经营数据', list: '处理商品上架',
  campaign_preview: '核对活动商品', market_search: '采集热销商品',
  pricing_sheet_read: '读取价格表', pricing_preview: '核对商品价格',
  temu_shop_probe: '识别 Temu 店铺', temu_workbook_read: '读取货品表',
  temu_inventory: '同步商品与订单', temu_listing_review: '检查上架结果',
  temu_verify_created_product: '核验商品', temu_seller_support: '处理卖家服务',
  temu_seller_support_batch: '批量处理卖家服务',
};

export async function executeCrossBorderTask(task, context, overrides = {}) {
  let source = overrides.api ?? globalThis.chrome;
  if (['pricing_sheet_read', 'temu_workbook_read'].includes(task.action) && Number.isInteger(context?.workbookWindowId)) {
    const tabs = source.tabs;
    source = Object.assign(Object.create(source), {
      tabs: Object.assign(Object.create(tabs), {
        create: options => tabs.create({ ...options, active: false, windowId: context.workbookWindowId }),
      }),
    });
  }
  return withTaskIndicator(source, labels[task.action],
    api => dispatch(task, context, overrides, { api: withTemuNotices(api, context?.signal) }), context?.signal);
}

async function dispatch(task, context, {
  collect = executeCollect, list = executeListing, campaign = executeCampaignPreview, market = executeMarketSearch,
  pricingSheet = executePricingSheetRead, pricing = executePricingPreview, dailyOperations = executeDailyOperations,
  temuShopProbe = executeTemuShopProbe, temuWorkbookRead = executeTemuWorkbookRead, temuInventory = executeTemuInventory,
  temuListingReview = executeTemuListingReview, temuVerifyCreatedProduct = executeTemuVerifyCreatedProduct,
  temuSellerSupport = executeTemuSellerSupport,
  temuSellerSupportBatch = executeTemuSellerSupportBatch,
}, options) {
  if (task.action === 'temu_orders') {
    const { signal } = context;
    const seller = await (context.relaySellerSession || hostedSession)('temu', { signal, keep: true, chromeApi: options.api });
    try {
      const shopName = normalizeShopName(seller.name);
      if (!isVerifiedTemuShop(shopName) || task.params.shopName && normalizeShopName(task.params.shopName) !== shopName)
        throw Error('请核对当前 Temu 店铺。');
      const data = await enrichTemuShopOperations({ api: options.api, shopName, sellerUrl: seller.tab.url,
        windowId: seller.tab.windowId, orderRegion: task.params.orderRegion, signal, cacheMode: 'full', ordersOnly: true, days: task.params.days });
      if (!data?.orders) throw Error(data?.error || '未能核实 Temu 订单。');
      return { status: 'completed', data };
    } finally {
      await seller.release();
    }
  }
  if (task.action === 'collect') return collect(task.params, { ...context, ...options });
  if (task.action === 'daily_operations') return dailyOperations(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'list') return list(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'campaign_preview') return campaign(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'market_search') return market(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'pricing_sheet_read') return pricingSheet(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'pricing_preview') return pricing(task.params, context, options);
  if (task.action === 'temu_shop_probe') return temuShopProbe(task.params, context, { ...options, session: context.relaySellerSession });
  if (task.action === 'temu_workbook_read') return temuWorkbookRead(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'temu_inventory') return temuInventory(task.params, context, { ...options, session: context.relaySellerSession });
  if (task.action === 'temu_listing_review') return temuListingReview(task.params, context, options);
  if (task.action === 'temu_verify_created_product') return temuVerifyCreatedProduct(task.params, context, options);
  if (task.action === 'temu_seller_support') return temuSellerSupport(task.params, { ...context, approved: task.approved }, options);
  if (task.action === 'temu_seller_support_batch') return temuSellerSupportBatch(task.params, { ...context, approved: task.approved }, options);
  throw Error('插件没有该派单动作。');
}
