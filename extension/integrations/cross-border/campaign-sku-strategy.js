import { countryName } from '../../flows/temu/hosted/pricing/store.js';

export function validSkuCampaignStrategy(strategy) {
  return strategy && Object.keys(strategy).length === 2 &&
    typeof strategy.skuPrefix === 'string' && strategy.skuPrefix.length > 0 && strategy.skuPrefix.length <= 64 &&
    strategy.skuPrefix === strategy.skuPrefix.trim().normalize('NFKC') && !/[\u0000-\u001f\u007f]/u.test(strategy.skuPrefix) &&
    typeof strategy.minimumSuggestedCny === 'number' && Number.isFinite(strategy.minimumSuggestedCny) &&
    strategy.minimumSuggestedCny > 0 && strategy.minimumSuggestedCny <= 10_000_000 &&
    Number(strategy.minimumSuggestedCny.toFixed(2)) === strategy.minimumSuggestedCny;
}

export function calculateSkuCampaigns(snapshot, strategy, site) {
  const country = countryName(site);
  const bySku = new Map();
  for (const product of snapshot.products) {
    const skuId = String(product.skuId || '');
    if (!product.id || !skuId || product.listed !== true || countryName(product.country) !== country) continue;
    const previous = bySku.get(skuId);
    if (previous === null) continue;
    if (previous && (previous.id !== product.id || previous.skcId !== product.skcId ||
      previous.sourceSku !== product.sourceSku)) {
      bySku.set(skuId, null);
    } else {
      bySku.set(skuId, product);
    }
  }
  const prefixMatches = snapshot.products.filter(product => product.listed !== false &&
    typeof product.sourceSku === 'string' && product.sourceSku.startsWith(strategy.skuPrefix));
  const unresolvedSkuCount = prefixMatches.filter(product =>
    (!countryName(product.country) || countryName(product.country) === country) &&
    (product.listed !== true || !product.id || !bySku.get(String(product.skuId || '')) || !countryName(product.country))
  ).length;
  const scoped = new Map(prefixMatches.filter(product => countryName(product.country) === country &&
    bySku.get(String(product.skuId || '')) === product).map(product => [String(product.skuId), product]));
  const inventoryKeys = new Set([...scoped.values()].filter(product => product.skcId).map(product =>
    JSON.stringify([String(product.id), String(product.skcId), product.sourceSku])));
  const eligibleCampaigns = [];
  const priceAdvisories = [];
  let unverifiedCampaignCount = 0, gatedCampaignCount = 0, verifiedSuggestionCount = 0, derivedQualifyingSkuCount = 0;
  for (const campaign of snapshot.campaigns) {
    if (!scoped.size) break;
    let incomplete = campaign.suggestionCoverage !== 'complete';
    const items = [];
    const seen = new Map();
    for (const offer of campaign.offers || []) {
      const skuId = String(offer.skuId || '');
      const product = scoped.get(skuId);
      if (!product || offer.eligible !== true ||
        (offer.productId && String(offer.productId) !== String(product.id)) ||
        (offer.country && countryName(offer.country) !== country)) continue;
      const existing = seen.get(skuId);
      if (existing && (existing.ambiguous || existing.suggestedPrice !== offer.suggestedPrice ||
        existing.suggestedCurrency !== offer.suggestedCurrency || existing.quantity !== offer.quantity)) {
        seen.set(skuId, { ambiguous: true });
        continue;
      }
      if (!existing || existing.suggestedPriceSource === 'official-daily-discount') seen.set(skuId, offer);
    }
    for (const [skuId, offer] of seen) {
      const price = offer.suggestedPrice;
      if (offer.suggestedCurrency !== 'CNY' || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        incomplete = true;
        continue;
      }
      verifiedSuggestionCount++;
      if (price < strategy.minimumSuggestedCny) continue;
      const product = scoped.get(skuId);
      const quantity = offer.quantity;
      if (quantity === 0 || (campaign.rules?.minQuantity > 0 && (
        Number.isFinite(quantity) && quantity < campaign.rules.minQuantity ||
        Number.isFinite(product.stock) && product.stock < campaign.rules.minQuantity
      ))) continue;
      const derived = offer.suggestedPriceSource === 'official-daily-discount';
      if (derived) derivedQualifyingSkuCount++;
      items.push({
        productId: String(product.id), skuId, title: String(product.title || '').slice(0, 180),
        sourceSku: product.sourceSku.slice(0, 100), country, price, suggestedCny: price, currency: 'CNY',
        ...(Number.isSafeInteger(quantity) && quantity > 0 && { quantity }),
      });
    }
    if (incomplete) unverifiedCampaignCount++;
    if (campaign.suggestionGate) gatedCampaignCount++;
    const examples = new Map();
    for (const entry of campaign.priceObservations || []) {
      if (countryName(entry.country) !== country ||
        !inventoryKeys.has(JSON.stringify([entry.productId, entry.skcId, entry.sourceSku]))) continue;
      const upperLimit = Math.floor(entry.dailyPrice * entry.maxRate * 10 + 1e-8) / 100;
      if (!Number.isFinite(upperLimit) || upperLimit >= strategy.minimumSuggestedCny) continue;
      const key = JSON.stringify([entry.dailyPrice, entry.maxRate, entry.referencePrice, entry.currency]);
      const example = examples.get(key) || { ...entry, upperLimit, count: 0 };
      example.count++;
      examples.set(key, example);
    }
    for (const example of examples.values()) {
      const name = String(campaign.name || '').slice(0, 72);
      const currencyText = example.currency === 'CNY'
        ? '此价格上限低于筛选门槛。' : '页面未明确币种，仍待核实。';
      priceAdvisories.push(`「${name}」可见 ${example.count} 行：日常价 ¥${example.dailyPrice.toFixed(2)}，申报折扣 ≤${example.maxRate} 折，按日常价计算上限 ¥${example.upperLimit.toFixed(2)}，页面参考价 ¥${example.referencePrice.toFixed(2)}。${currencyText}`);
    }
    if (items.length) eligibleCampaigns.push({
      name: String(campaign.name || '').slice(0, 180), qualifyingSkuCount: items.length, items: items.slice(0, 12),
    });
  }
  return {
    productCount: new Set([...scoped.values()].map(row => String(row.id))).size,
    skuCount: scoped.size,
    campaignCount: snapshot.campaigns.length,
    eligibleCampaignCount: eligibleCampaigns.length,
    qualifyingSkuCount: eligibleCampaigns.reduce((count, campaign) => count + campaign.qualifyingSkuCount, 0),
    verifiedSuggestionCount,
    derivedQualifyingSkuCount,
    priceAdvisories: priceAdvisories.slice(0, 6),
    unverifiedCampaignCount,
    unresolvedSkuCount,
    gatedCampaignCount,
    eligibleCampaigns: eligibleCampaigns.slice(0, 30),
  };
}
