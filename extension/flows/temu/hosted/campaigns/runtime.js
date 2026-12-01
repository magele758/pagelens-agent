import { collectHostedCampaigns, openHostedCampaignDetails, prefillHostedCampaign } from "./platform.js";
import { campaignMatches } from "./costs.js";
import { loadPricingState, lookupProductQuote } from "../pricing/store.js";

export const campaignKey = "pagelens.temuHosted.campaigns";
const platforms = ["temu", "shopee"];
const aliasPrefix = "pagelens.hosted.costSku.";
export async function rememberPodVariants(products) {
  const record = {};
  for (const { input } of products) {
    const sourceSku = input.sellerSku || input.sku || input.marketResearch?.goodsId;
    if (!sourceSku) continue;
    const source = { sku: String(sourceSku) };
    for (const key of ["pricingStyle","country","pricingCountry","targetCountry","site"]) {
      if (typeof input[key] === "string" && input[key]) source[key] = input[key];
    }
    const variants = [
      ...(input.skus || []).map((v) => v.sellerSku),
      ...(input.variant?.options || []).map((v) => v.sku),
    ];
    for (const variant of variants)
      if (typeof variant === "string" && variant) record[aliasPrefix + variant] = source;
  }
  if (Object.keys(record).length) await chrome.storage.local.set(record);
}
export async function linkCostRows(snapshot) {
  const missing = (snapshot.products || []).filter(p => p.sourceSku);
  if (!missing.length) return snapshot;
  const aliases = await chrome.storage.local.get(missing.map((p) => aliasPrefix + p.sourceSku));
  for (const product of missing) {
    const alias = aliases[aliasPrefix + product.sourceSku];
    if (typeof alias === "string") product.input = { sku: alias };
    else if (alias?.sku) {
      product.input = alias;
      if (!product.country) product.pricingCountry = alias.pricingCountry || alias.targetCountry || alias.country || alias.site;
    }
  }
  return snapshot;
}
async function newTab(windowId) {
  return chrome.tabs.create({
    url: "about:blank",
    active: false,
    ...(Number.isInteger(windowId) && { windowId }),
  });
}
export async function readHostedCampaigns({ config, withBrowserSlot, signal, windowId }) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(150000)]);
  const settled = await Promise.allSettled(
    platforms.map((platform) =>
      withBrowserSlot(async () => {
        const tab = await newTab(windowId);
        try {
          return await linkCostRows(
            await collectHostedCampaigns({ platform, tabId: tab.id, shopId: config.shopId, signal }),
          );
        } catch (error) {
          signal.throwIfAborted();
          return { platform, campaigns: [], products: [], issues: [error.message] };
        } finally {
          await chrome.tabs.remove(tab.id).catch(() => {});
        }
      }, signal),
    ),
  );
  signal.throwIfAborted();
  const entries = settled.map((result,i) => result.status === "fulfilled" ? result.value : {
    platform:platforms[i], campaigns:[], products:[], issues:[result.reason?.message || "活动页未能打开。"],
  });
  const snapshot = { at: Date.now(), shopId: config.shopId, platforms: entries };
  await chrome.storage.local.set({ [campaignKey]: snapshot });
  return snapshot;
}

export async function fillCampaignFromSnapshot(
  { platform, id, windowId, marginPct },
  config,
  detailsOnly = false,
) {
  if (!platforms.includes(platform) || !config?.shopId) throw Error("缺少活动或店铺。");
  const saved = (await chrome.storage.local.get(campaignKey))[campaignKey];
  const storedCampaign = saved?.platforms
    ?.find((p) => p.platform === platform)
    ?.campaigns.find((c) => c.id === id);
  if (saved?.shopId !== config.shopId || !storedCampaign) {
    throw Error("请刷新当前店铺的活动。");
  }
  const tab = await newTab(windowId);
  const signal = AbortSignal.timeout(120000);
  try {
    if (detailsOnly) {
      const details = await openHostedCampaignDetails({
        platform,
        tabId: tab.id,
        shopId: config.shopId,
        campaign: storedCampaign,
        signal,
      });
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { status: details.status, issues: details.issues, tabId: tab.id };
    }
    // Prices, available units and eligibility can change between the report and the click.
    const fresh = await linkCostRows(
      await collectHostedCampaigns({ platform, tabId: tab.id, shopId: config.shopId, signal }),
    );
    const campaign = fresh.campaigns.find((c) => c.id === id);
    const pricing = await loadPricingState();
    if (!pricing?.book) throw Error("请先导入核价表，再填写活动报名表。");
    const items = campaignMatches(fresh, product => lookupProductQuote(pricing, product), Date.now(), marginPct ?? config.marginPct ?? 20)
      .filter(m => m.campaignId === id);
    if (!campaign || !items.length) throw Error("复核后没有同时满足近七天在售、款式及国家映射、同币种活动核价、目标毛利和库存要求的 SKU。");
    const result = await prefillHostedCampaign({
      platform,
      tabId: tab.id,
      shopId: config.shopId,
      campaign,
      items,
      signal,
    });
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { status: result.status, filled: result.filled, issues: result.issues, tabId: tab.id };
  } catch (error) {
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (current?.url?.startsWith("https://")) {
      await chrome.tabs.update(tab.id,{active:true}).catch(() => {});
      await chrome.windows.update(tab.windowId,{focused:true}).catch(() => {});
    } else {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
    throw error;
  }
}
