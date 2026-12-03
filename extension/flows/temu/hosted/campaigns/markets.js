import { countryName } from "../pricing/store.js";

const eu = new Set([
  "奥地利", "比利时", "保加利亚", "克罗地亚", "塞浦路斯", "捷克", "丹麦", "爱沙尼亚", "芬兰",
  "法国", "德国", "希腊", "匈牙利", "爱尔兰", "意大利", "拉脱维亚", "立陶宛", "卢森堡",
  "马耳他", "荷兰", "波兰", "葡萄牙", "罗马尼亚", "斯洛伐克", "斯洛文尼亚", "西班牙", "瑞典",
]);
const aliases = {
  at: "奥地利", be: "比利时", bg: "保加利亚", hr: "克罗地亚", cy: "塞浦路斯", cz: "捷克",
  dk: "丹麦", ee: "爱沙尼亚", fi: "芬兰", gr: "希腊", el: "希腊", hu: "匈牙利", ie: "爱尔兰",
  lv: "拉脱维亚", lt: "立陶宛", lu: "卢森堡", mt: "马耳他", nl: "荷兰", pl: "波兰", pt: "葡萄牙",
  ro: "罗马尼亚", sk: "斯洛伐克", si: "斯洛文尼亚", se: "瑞典", unitedkingdom: "英国",
};
const euMarket = "欧盟地区";
const euWithUK = "欧盟地区+英国";
const groups = new Set([euMarket, euWithUK, "全球"]);
const separator = /[、,，;；|｜\n\r]+/u;
const ellipsis = /\s*(?:…+|\.{2,})\s*$/u;

export function temuCampaignMarket(value) {
  const market = countryName(value);
  const key = market.toLowerCase().replace(/\s+/gu, "");
  if (["欧盟地区", "欧洲", "欧区", "europeanunion"].includes(key)) return euMarket;
  if (/^(?:欧盟(?:地区)?|欧洲|欧区|eu)(?:\+|和|及)(?:英国|uk|gb)$/u.test(key)) return euWithUK;
  return aliases[key] || market;
}

export function isTemuCampaignGroup(value) {
  return groups.has(temuCampaignMarket(value));
}

// A marketplace cell can display an ellipsis. Retain only the named sites.
export function temuProductMarkets(value) {
  if (typeof value !== "string") return [];
  return [...new Set(value.normalize("NFKC").split(separator).map(part =>
    temuCampaignMarket(part.replace(ellipsis, ""))).filter(market => market && !groups.has(market)))];
}

export function temuCountryInMarket(country, selectedMarket) {
  const normalizedCountry = temuCampaignMarket(country);
  if (!normalizedCountry || isTemuCampaignGroup(normalizedCountry)) return false;
  const selected = temuCampaignMarket(selectedMarket);
  if (selected === euMarket || selected === euWithUK)
    return eu.has(normalizedCountry) || selected === euWithUK && normalizedCountry === "英国";
  return selected === normalizedCountry;
}

export function temuProductMatchesMarket(product, selectedMarket) {
  if (product?.listed !== true) return false;
  if (!selectedMarket) return true;
  const selected = temuCampaignMarket(selectedMarket);
  if (isTemuCampaignGroup(selected) && temuCampaignMarket(product.country) === selected) return true;
  return temuProductMarkets(product.country).some(market => temuCountryInMarket(market, selected));
}

export function scopeTemuCampaignProducts(products, selectedMarket) {
  const sitesBySku = new Map();
  const keyOf = row => JSON.stringify([row.id, row.skuId]);
  for (const product of products) {
    const key = keyOf(product);
    const sites = sitesBySku.get(key) || new Set();
    for (const country of temuProductMarkets(product.country)) sites.add(country);
    sitesBySku.set(key, sites);
  }
  return products.filter(product => temuProductMatchesMarket(product, selectedMarket))
    .map(product => sitesBySku.get(keyOf(product)).size > 1 || isTemuCampaignGroup(product.country) ||
      ellipsis.test(product.country?.trim() || "") ? { ...product, multiSiteSku: true } : product);
}

// The product listing proves which countries are present. The current
// activity form must identify its own country before looking up a group price.
export function temuOfferCountry(product, offer, selectedMarket) {
  if (!offer || offer.productId !== product?.id || offer.skuId !== product.skuId ||
      !temuProductMatchesMarket(product, selectedMarket)) return null;
  const countries = temuProductMarkets(product.country);
  if (offer.market) {
    const market = temuCampaignMarket(offer.market);
    const listingMatches = countries.includes(market) ||
      isTemuCampaignGroup(product.country) && temuCountryInMarket(market, product.country);
    if (listingMatches && temuProductMarkets(offer.market).length === 1 &&
        (!selectedMarket || temuCountryInMarket(market, selectedMarket))) return market;
    return null;
  }
  if (isTemuCampaignGroup(selectedMarket) || product.multiSiteSku || countries.length !== 1 ||
      ellipsis.test(product.country?.trim() || "")) return null;
  return countries[0];
}
