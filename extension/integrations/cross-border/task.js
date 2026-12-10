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

export async function executeCrossBorderTask(task, context, {
  collect = executeCollect, list = executeListing, campaign = executeCampaignPreview, market = executeMarketSearch,
  pricingSheet = executePricingSheetRead, pricing = executePricingPreview, dailyOperations = executeDailyOperations,
  temuShopProbe = executeTemuShopProbe, temuWorkbookRead = executeTemuWorkbookRead, temuInventory = executeTemuInventory,
  temuListingReview = executeTemuListingReview, temuVerifyCreatedProduct = executeTemuVerifyCreatedProduct,
  temuSellerSupport = executeTemuSellerSupport,
  temuSellerSupportBatch = executeTemuSellerSupportBatch,
} = {}) {
  if (task.action === 'collect') return collect(task.params, context);
  if (task.action === 'daily_operations') return dailyOperations(task.params, { ...context, approved: task.approved });
  if (task.action === 'list') return list(task.params, { ...context, approved: task.approved });
  if (task.action === 'campaign_preview') return campaign(task.params, { ...context, approved: task.approved });
  if (task.action === 'market_search') return market(task.params, { ...context, approved: task.approved });
  if (task.action === 'pricing_sheet_read') return pricingSheet(task.params, { ...context, approved: task.approved });
  if (task.action === 'pricing_preview') return pricing(task.params, context);
  if (task.action === 'temu_shop_probe') return temuShopProbe(task.params, context);
  if (task.action === 'temu_workbook_read') return temuWorkbookRead(task.params, { ...context, approved: task.approved });
  if (task.action === 'temu_inventory') return temuInventory(task.params, context);
  if (task.action === 'temu_listing_review') return temuListingReview(task.params, context);
  if (task.action === 'temu_verify_created_product') return temuVerifyCreatedProduct(task.params, context);
  if (task.action === 'temu_seller_support') return temuSellerSupport(task.params, { ...context, approved: task.approved });
  if (task.action === 'temu_seller_support_batch') return temuSellerSupportBatch(task.params, { ...context, approved: task.approved });
  throw Error('插件没有该派单动作。');
}
