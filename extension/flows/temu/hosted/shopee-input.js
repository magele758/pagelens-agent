// Shopee needs a price and stock count on each selectable variation.
export function prepareHostedShopeeInput(input, sellerTerms = {}) {
  const result = { ...input, attributesFromSharedCatalog: true };
  for (const [key, value] of Object.entries(sellerTerms || {})) {
    if (result[key] == null || result[key] === "") result[key] = value;
  }
  const sample = input.localPodSample;
  if (sample?.sourceSku && sample.sourceSku === input.sku && sample.simulatedShopeeTerms?.attributes) {
    result.attributes = { ...sample.simulatedShopeeTerms.attributes, ...input.attributes };
  }
  const title = [input.marketResearch?.referenceTitle, input.englishTitle, input.title].filter(Boolean).join(" ");
  if (!result.category && /\b(?:men(?:'s|s)?|male)\b|男士|男装/iu.test(title) &&
      /\bhoodies?\b|连帽卫衣/iu.test(title)) result.category = "男装 > 连帽衣&卫衣 > 连帽衣";
  const lengthSource = [title, input.pod?.analysis?.garment].filter(Boolean).join(" ");
  const sleeve = /短袖|short[- ]sleeve/iu.test(lengthSource) ? "短袖" :
    /长袖|long[- ]sleeve/iu.test(lengthSource) ? "长袖" : "";
  if (sleeve && !result.attributes?.袖长) result.attributes = { ...result.attributes, 袖长: sleeve };
  if (!result.variant) return result;
  const options = Array.isArray(input.variant.options) ? input.variant.options : [input.variant];
  const missingStock = row => row.quantity == null || row.quantity === "";
  const missing = options.filter(missingStock).length;
  const allocated = options.reduce((sum, row) => sum + (missingStock(row) ? 0 : Number(row.quantity)), 0);
  const rest = Number(result.quantity) - allocated;
  const splitStock = missing && /^\d+$/u.test(String(result.quantity)) && Number.isSafeInteger(rest) && rest >= 0;
  let ordinal = 0;
  const normalized = options.map(row => {
    const option = { ...row };
    if ((option.price == null || option.price === "") && result.price != null) option.price = result.price;
    if (splitStock && missingStock(row)) {
      option.quantity = String(Math.floor(rest / missing) + Number(ordinal++ < rest % missing));
    }
    return option;
  });
  result.variant = Array.isArray(input.variant.options) ? { ...input.variant, options: normalized } : normalized[0];
  return result;
}
