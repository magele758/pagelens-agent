import { executeCollect } from './collect.js';
import { executeDailyOperations } from './daily-operations.js';
import { executeCampaignPreview } from './campaign-preview.js';
import { executeListing } from './list.js';
import { executeMarketSearch } from './market-search.js';
import { executePricingSheetRead } from './pricing-sheet-read.js';
import { executePricingPreview } from './pricing-preview.js';

export async function executeCrossBorderTask(task, context, {
  collect = executeCollect, list = executeListing, campaign = executeCampaignPreview, market = executeMarketSearch,
  pricingSheet = executePricingSheetRead, pricing = executePricingPreview, dailyOperations = executeDailyOperations,
} = {}) {
  if (task.action === 'collect') return collect(task.params, context);
  if (task.action === 'daily_operations') return dailyOperations(task.params, { ...context, approved: task.approved });
  if (task.action === 'list') return list(task.params, { ...context, approved: task.approved });
  if (task.action === 'campaign_preview') return campaign(task.params, { ...context, approved: task.approved });
  if (task.action === 'market_search') return market(task.params, { ...context, approved: task.approved });
  if (task.action === 'pricing_sheet_read') return pricingSheet(task.params, { ...context, approved: task.approved });
  if (task.action === 'pricing_preview') return pricing(task.params, context);
  throw Error('插件没有该派单动作。');
}
