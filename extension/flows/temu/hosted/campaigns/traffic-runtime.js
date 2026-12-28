import { countryName } from '../pricing/store.js';
import { waitForTemu } from '../../workflow-tab.js';
import { readTemuInventory } from './inventory.js';
import { readTemuTrafficPage } from './traffic-page.js';
import { matchTrafficOffers } from './traffic-pricing.js';

export const temuTrafficPage = 'https://agentseller.temu.com/main/flux-analysis';

export async function readHostedTemuTraffic({ tabId, seller, site, pricing, fallbackPricing, policy, minMargin, signal, link }, {
  api = globalThis.chrome, now = Date.now, pause = waitForTemu, inventory = readTemuInventory,
} = {}) {
  const data = { status: 'unavailable', url: temuTrafficPage };
  const issues = [];
  if (!seller?.name || !countryName(site)) return { data, issues: ['当前流量任务缺少经核实的店铺或站点。'] };
  await api.tabs.update(tabId, { url: temuTrafficPage });
  let reason;
  let filteredAt;
  let emptySince;
  let result;
  const until = now() + 13_000;
  do {
    signal?.throwIfAborted();
    const tab = await api.tabs.get(tabId);
    if (!tab.pendingUrl && tab.url === temuTrafficPage && tab.status !== 'loading') {
      const [read] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'ISOLATED',
        func: readTemuTrafficPage, args: [{ url: tab.url, account: seller.name, action: filteredAt == null ? 'select-pending' : 'read' }] });
      if (read?.frameId === 0 && read.result?.ok) {
        if (filteredAt == null) { filteredAt = now(); await pause(signal, 800); }
        else if (read.result.total > 0) { result = read.result; break; }
        else if (read.result.empty === true) {
          emptySince ??= now();
          if (now() - emptySince > 1_000) { result = read.result; break; }
        }
      } else {
        emptySince = undefined;
        reason = read?.result?.reason || reason;
      }
    }
    await pause(signal, 200);
  } while (now() < until);
  if (!result && reason === '等待 Temu 应用待开启筛选。')
    reason = '未能核实「流量加速器待开启」筛选已生效，未开启加速。请检查商品流量页后重试。';
  if (!result) return { data, issues: [reason || '未能读取当前店铺的流量加速入口。'] };
  data.candidateCount = result.total;
  if (result.empty) {
    data.status = 'empty';
    return { data, issues: ['Temu 全球商品流量页显示待开启商品 0 条。当前站点暂无可核实的加速规格。'] };
  }

  const targetMarket = countryName(site);
  const offers = (result.offers || []).filter(offer => countryName(offer.site) === targetMarket);
  data.status = 'needs-review';
  data.visibleCandidateCount = new Set(result.variants.filter(row => countryName(row.site) === targetMarket).map(row => row.id)).size;
  if (!offers.length) return { data, issues: ['商品流量列表未显示该站点 SKU 的加速类型或人民币价格区间，尚未核价。'] };
  const liveInventory = await inventory({ tabId: seller.tab.id, expectedAccount: seller.name, signal, activeOnly: true }, { api });
  if (!liveInventory.complete) return { data, issues: ['无法核实完整的店铺商品与货号，尚未计算加速价。'] };
  const traits = await link?.(liveInventory) || liveInventory;
  const quotes = matchTrafficOffers({ inventory: traits, offers, shopName: seller.name,
    site, pricing, fallbackPricing: await fallbackPricing?.(), policy, minMargin });
  data.matchedSkuCount = quotes.rows.length;
  data.eligibleProductCount = quotes.eligibleProductCount;
  data.missingQuoteCount = quotes.missingQuoteCount;
  data.blockedSkuCount = quotes.blockedSkuCount;
  data.items = quotes.rows.slice(0, 12);
  if (quotes.missingQuoteCount) issues.push(`${quotes.missingQuoteCount} 个规格缺少已关联的流量加速报价。`);
  issues.push('当前只核对到可加速规格和价格，Temu 尚未显示可安全预填的开启表单。');
  return { data, issues };
}
