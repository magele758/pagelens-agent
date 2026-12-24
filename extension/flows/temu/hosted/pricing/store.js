import { nativeSend } from "../../../../lib/native-host.js";

export const bookKey = "pagelens.temuHosted.pricing.book";
const bindingKey = "pagelens.temuHosted.pricing.bindings";
const settingsKey = "pagelens.temuHosted.pricing.options";
const tidy = v => String(v ?? "").normalize("NFKC").trim();
const key = v => tidy(v).replace(/\s+/gu, "").toLowerCase();
const countryAliases = {de:"德国",germany:"德国",us:"美国",usa:"美国","unitedstates":"美国",gb:"英国",uk:"英国",fr:"法国",it:"意大利",es:"西班牙",jp:"日本",ca:"加拿大",au:"澳大利亚",
  ph:"菲律宾",my:"马来西亚",sg:"新加坡",br:"巴西",mx:"墨西哥",global:"全球",eu:"欧洲",欧盟:"欧洲"};
export function countryName(val) {
  const s = tidy(val).replace(/\s+/gu," ").replace(/站点$|站$/u,"").trim();
  return countryAliases[key(s)] || s;
}
const yuan = v => {
  if (!/^(?:¥|￥)?\s*\d[\d,]*(?:\.\d+)?$/u.test(tidy(v))) return null;
  const n = Number(tidy(v).replace(/[,¥￥\s]/gu,""));
  return Number.isFinite(n) && n > 0 ? Math.round(n*100)/100 : null;
};
function headerKind(v) {
  const h = key(v).replace(/[()（）]/gu,"");
  if (/美元|usd|欧元|eur/iu.test(h)) return "";
  if (/^(?:站点|国家名称|国家|国家地区|国家\/地区|销售国家|站点国家|销售站点|市场)$/u.test(h)) return "country";
  if (/^(?:发品价|发布价|发品价格)(?:格|cny|rmb|人民币|元)?$/u.test(h)) return "listing";
  if (/^(?:可过申报价|申报价|可过申报价格)(?:cny|rmb|人民币|元)?$/u.test(h)) return "floor";
  if (h === "流量加速价") return "traffic";
  if (h === "起量流量加速价") return "startupTraffic";
  if (h === "成本含售后") return "costAfterSales";
  if (h === "售价") return "selling";
  if (/^(?:最低活动(?:价|价格)?|活动底价|活动价)(?:cny|rmb|人民币|元)?$/u.test(h)) return "activity";
  return "";
}
export function indexWorkbook({sheets}, source) {
  const quotes = [], inventory = [];
  for (const {name,rows} of sheets) {
    let columns, count = 0;
    for (const row of rows) {
      const kinds = row.map(headerKind);
      if (kinds.includes("listing") && kinds.includes("floor")) {
        columns = Object.fromEntries(kinds.flatMap((kind,i)=>kind?[[kind,i]]:[]).reverse()); continue;
      }
      if (!columns) continue;
      const country = countryName(row[columns.country]);
      const listing = yuan(row[columns.listing]), floor = yuan(row[columns.floor]), activity = yuan(row[columns.activity]);
      if (!country || listing === null || floor === null) continue;
      const extras = Object.fromEntries(["traffic","startupTraffic","costAfterSales","selling"].map(k=>[k,yuan(row[columns[k]])]));
      quotes.push({style:name,country,currency:"CNY",listing,floor,activity,...extras}); count++;
    }
    inventory.push({name,count});
  }
  if (!quotes.length) throw Error("工作簿中没有同时包含站点、发品价和申报价的有效行。");
  return {version:1,source,at:Date.now(),inventory,quotes};
}
export async function loadPricingState({book} = {}) {
  const hostedKey = "pagelens.temuHosted.config";
  const keys = book ? [bindingKey,settingsKey,hostedKey] : [bookKey,bindingKey,settingsKey,hostedKey];
  const data = await chrome.storage.local.get(keys);
  const root = data[hostedKey]?.root;
  if (!book && !data[bookKey] && root) {
    const disk = await nativeSend({op:"fs",action:"readText",root,rel:"核价源表索引.json"},{interactive:false});
    if (disk.ok && disk.text) {
      const book = JSON.parse(disk.text);
      if (book.version === 1 && Array.isArray(book.inventory) && book.quotes?.length &&
          book.quotes.every(q=>q.currency==="CNY" && q.country && q.style && q.listing>0 && q.floor>0)) {
        data[bookKey] = book;
        await saveBook(book);
      }
    }
  }
  const settings = data[settingsKey];
  const options = {decrement:1,enabled:true,...settings,executionMode:settings?.executionMode === 'live' ? 'live' : 'demo'};
  const margin = data[hostedKey]?.marginPct;
  return {book:book || data[bookKey],bindings:data[bindingKey] || [],options,
    ...(Number.isFinite(margin) && margin >= 0 && margin < 100 && { campaignMarginPct: margin })};
}
export const saveBook = book => chrome.storage.local.set({[bookKey]:book});
export async function savePricingOptions(options) {
  if (!Number.isFinite(options.decrement) || options.decrement <= 0 || !/^\d+(?:\.\d{1,2})?$/u.test(String(options.decrement))) throw Error("降价金额必须为正数，最多两位小数。");
  if (!['demo', 'live'].includes(options.executionMode)) throw Error("请选择核价运行模式。");
  await chrome.storage.local.set({[settingsKey]:options});
}
export function productAliases(p = {}) {
  const objects = [p,p.input,p.temu,p.input?.temu,p.input?.marketResearch].filter(Boolean);
  return [...new Set(objects.flatMap(o => [
    ...["id","sku","sellerSku","sourceSku","sourceId","productId","goodsId","skcId","skcCode","spuId","productName","folder"].map(k=>o[k]),
    ...[o.skuIds,o.skuCodes,o.skus,o.variant?.options].filter(Array.isArray).flat().flatMap(v=>typeof v === "object" && v ? [v.sku,v.sellerSku,v.id] : [v])
  ]).filter(v=>typeof v === "string" || typeof v === "number").map(key).filter(Boolean))];
}
export async function bindStyle(aliases, style, country) {
  const state = await loadPricingState();
  country = countryName(country);
  if (!state.book?.quotes.some(q=>q.style===style && countryName(q.country)===country)) throw Error("表中找不到该款式和站点。");
  const identities = [...new Set(aliases.map(key).filter(Boolean))];
  if (!identities.length) throw Error("请填入商品货号、SPU 或 SKC。");
  const next = state.bindings.filter(b=>countryName(b.country)!==country || !identities.includes(b.alias));
  next.push(...identities.map(alias=>({alias,style,country})));
  await chrome.storage.local.set({[bindingKey]:next});
}
export function lookupProductQuote(state, product = {}) {
  if (!state?.book) return null;
  if (state.book.bySku === true) {
    // Shop campaigns must never inherit another shop's local SKU aliases or title guesses.
    const country = countryName(product.pricingCountry || product.country || product.site);
    const matches = state.book.quotes.filter(q => country && countryName(q.country) === country &&
      q.skuIds.includes(String(product.skuId)));
    return matches.length === 1 ? matches[0] : null;
  }
  const aliases = productAliases(product);
  const sites = [].concat(product.pricingCountry || product.targetCountry || product.country || product.site || product.input?.pricingCountry || product.input?.targetCountry || product.input?.temu?.sites || product.input?.temu?.site || product.input?.sites || []).map(countryName).filter(Boolean);
  if (sites.length>1) return null;
  const country = sites[0], mapped = (state.bindings || []).filter(b=>aliases.includes(b.alias) && (!country || countryName(b.country)===country));
  const explicit = product.pricingStyle || product.input?.pricingStyle;
  if (!explicit && !mapped.length) return null;
  const matches = state.book.quotes.filter(q=>{
    const quotedCountry = countryName(q.country);
    return (!country || quotedCountry===country) && (explicit ? !!country && q.style===explicit :
      mapped.some(b=>b.style===q.style && countryName(b.country)===quotedCountry));
  });
  return matches.length===1 ? matches[0] : null;
}

// Keep the source product and its generated seller SKUs linked to the same style on this site.
export async function rememberPricingVariants(products) {
  const state = await loadPricingState();
  if (!state.book) return;
  const additions = [];
  for (const product of products) {
    const quote = lookupProductQuote(state, product);
    if (!quote) continue;
    const input = product.input || {};
    const variants = [input.sku,input.sellerSku,...(input.skus || []).map(v=>v.sellerSku || v.sku),
      ...(input.variant?.options || []).map(v=>v.sku)].map(key).filter(Boolean);
    for (const alias of variants) {
      if (![...state.bindings,...additions].some(b=>b.alias===alias && b.style===quote.style && countryName(b.country)===countryName(quote.country))) {
        additions.push({alias,style:quote.style,country:quote.country});
      }
    }
  }
  if (additions.length) await chrome.storage.local.set({[bindingKey]:[...state.bindings,...additions]});
}
