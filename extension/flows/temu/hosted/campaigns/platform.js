import { readDailyPage } from "../../../daily-operations/page.js";
import { dailySources } from "../../../daily-operations/catalog.js";
import { readShopeeCampaigns } from "../../../shopee/campaign-data/page-state.js";
import { campaignPage } from "./pages.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const temuMarket = dailySources.campaigns.url;
const shopeeOrigin = "https://seller.shopee.cn";
function urls(platform, shopId) {
  if (platform === "temu") return { catalog: temuMarket, goods: "https://agentseller.temu.com/goods/list" };
  if (platform !== "shopee" || !/^\d+$/u.test(String(shopId || "")))
    throw new Error("请先选择已登录的 Shopee 店铺");
  const site = (path) => shopeeOrigin + path + "?cnsc_shop_id=" + shopId;
  return {
    catalog: site("/portal/marketing/cmt-cb/list/campaign"),
    goods: site("/portal/product/list/all"),
  };
}

export function campaignRules(fields) {
  const price = String(fields.申报条件 || fields.活动价条件 || "").trim();
  const inventory = String(fields.库存条件 || "").trim();
  const statedBasis = String(fields.折扣基准 || fields.折扣基准价 || fields["Discount basis"] || "").trim();
  const directBasis = /^(?:当前售价|当前销售价|current selling price)$/iu.test(statedBasis);
  const currentPhrase =
    /^(?:(?:相对当前售价|以当前售价为基准)\s*[，,：:]?\s*((?:≤|<=|不高于)\s*\d+(?:\.\d+)?\s*折)|((?:≤|<=|不高于)\s*\d+(?:\.\d+)?\s*折)\s*[（(](?:相对当前售价|以当前售价为基准)[）)])$/u.exec(
      price,
    );
  const directRate = /^(?:≤|<=|不高于)\s*当前售价的\s*(\d+(?:\.\d+)?)\s*折$/u.exec(price);
  const simpleRate = (currentPhrase?.[1] || currentPhrase?.[2] || price).match(
    /^(?:≤|<=|不高于)\s*(\d+(?:\.\d+)?)\s*折$/u,
  );
  const rate = directRate || simpleRate;
  const min = inventory.match(/^(?:≥|>=|不少于)\s*(\d+)\s*(?:个|件)?$/u);
  const cap = price.match(/^(?:≤|<=|不高于)\s*(CNY|USD|THB|EUR)\s*(\d+(?:\.\d+)?)$/iu);
  const minDiscountPct =
    rate && +rate[1] > 0 && +rate[1] <= 10 ? Math.round((10 - Number(rate[1])) * 100) / 10 : null;
  const minQuantity = min && Number(min[1]) > 0 ? Number(min[1]) : null;
  return {
    confirmed: false,
    currency: cap?.[1]?.toUpperCase() || null,
    maxPrice: cap && Number(cap[2]) > 0 ? Number(cap[2]) : null,
    minQuantity,
    minDiscountPct,
    ...((directBasis || (!statedBasis && (currentPhrase || directRate))) && {
      discountBasis: "current-price",
    }),
    requirements: [price, inventory, statedBasis].filter(Boolean),
    evidence: [price, inventory, statedBasis].filter(Boolean),
  };
}

export function applyVerifiedFormRules(campaign, form) {
  const rules = campaign.rules;
  const offers = form.offers || [];
  campaign.offers = offers;
  campaign.eligibleIds = [...new Set(offers.map((offer) => offer.productId))];
  if (form.basisEvidence) {
    rules.evidence = [...new Set([...rules.evidence, form.basisEvidence])];
    if (form.discountBasis === "current-price") rules.discountBasis = form.discountBasis;
    else delete rules.discountBasis;
  }
  const knownCurrencies = new Set(offers.map((offer) => offer.currency).filter(Boolean));
  if (!rules.currency && knownCurrencies.size === 1) rules.currency = [...knownCurrencies][0];
  const positive = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
  const verifiable = offers.some(
    (offer) =>
      offer.currency &&
      offer.currency === rules.currency &&
      (positive(rules.maxPrice) ||
        positive(offer.maxPrice) ||
        (positive(rules.minDiscountPct) &&
          (positive(offer.referencePrice) || rules.discountBasis === "current-price"))),
  );
  rules.confirmed = verifiable && (campaign.platform !== "temu" || rules.minQuantity != null);
  campaign.reason =
    form.reason || (rules.confirmed ? "" : "活动的 SKU、币种、折扣基准或最高申报价尚未完整核实");
}

async function page(tabId, func, args, signal) {
  signal?.throwIfAborted();
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func,
    args,
    injectImmediately: true,
  });
  signal?.throwIfAborted();
  if (!result || result.frameId !== 0) throw new Error("页面尚未返回活动数据");
  return result.result;
}

async function wait(read, accepted, signal, duration = 12000) {
  const end = Date.now() + duration;
  let last, error;
  do {
    signal?.throwIfAborted();
    try {
      last = await read();
      if (accepted(last)) return last;
    } catch (e) {
      signal?.throwIfAborted();
      error = e;
    }
    await delay(220);
  } while (Date.now() < end);
  if (last) return last;
  throw error || new Error("页面加载超时");
}

async function navigate(tabId, target, signal) {
  signal?.throwIfAborted();
  const expected = new URL(target);
  await chrome.tabs.update(tabId, { url: target });
  const ready = await wait(
    () => chrome.tabs.get(tabId),
    (tab) => {
      const actual = new URL(tab.url || "about:blank");
      return actual.origin === expected.origin && actual.pathname === expected.pathname && !tab.pendingUrl;
    },
    signal,
  );
  const actual = new URL(ready.url || "about:blank");
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname)
    throw new Error("店铺页面跳转，请核对登录与站点权限");
  return actual.href;
}

const readTemu = (tabId, section, action, signal, extra = {}) =>
  page(
    tabId,
    readDailyPage,
    [
      {
        source: "campaigns",
        targetUrl: temuMarket,
        mode: "campaigns",
        sections: dailySources.campaigns.sections,
        section,
        action,
        ...extra,
      },
    ],
    signal,
  );

async function temuRecords(tabId, section, signal) {
  const selected = await wait(
    () => readTemu(tabId, section, "section", signal),
    (v) => v?.ok || v?.code === "dialog-open",
    signal,
  );
  if (!selected?.ok && selected?.code === "dialog-open") {
    const closed = await readTemu(tabId, section, "dismiss", signal);
    if (!closed?.ok) return closed;
    await readTemu(tabId, section, "section", signal);
  }
  return wait(
    () => readTemu(tabId, section, "read", signal),
    (v) => v?.ok,
    signal,
    section === "邀约活动" ? 1300 : 8000,
  );
}

async function readCatalog({ platform, shopId, tabId, signal }, catalog) {
  const actual = await navigate(tabId, catalog, signal);
  const campaigns = [],
    issues = [];
  if (platform === "temu") {
    for (const section of dailySources.campaigns.sections) {
      const row = await temuRecords(tabId, section, signal);
      if (!row?.ok) {
        issues.push(
          section === "邀约活动" && row?.code === "loading"
            ? "页面未显示可核实的邀约活动入口"
            : section + "：" + (row?.error || "未读取到活动"),
        );
        continue;
      }
      for (const rec of row.records) {
        campaigns.push({
          platform,
          id: JSON.stringify([section, rec.id]),
          recordId: rec.id,
          name: rec.fields.活动名称,
          url: catalog,
          section,
          account: row.account,
          action: rec.action,
          dates: rec.fields.活动周期,
          rules: campaignRules(rec.fields),
          eligibleIds: [],
          offers: [],
        });
      }
    }
  } else {
    const read = () => page(tabId, readShopeeCampaigns, [actual], signal);
    const seen = new Set();
    let data = await wait(
      read,
      (r) => r.rows?.length || (r.meta?.tabs?.length && !r.warnings?.length),
      signal,
    );
    for (let n = 0; n < 100; n++) {
      if (data.kind !== "campaign-catalog" || String(data.meta?.shopId) !== String(shopId)) {
        issues.push("未核实当前店铺的活动目录");
        break;
      }
      for (const r of data.rows) {
        const key = r.id || JSON.stringify([r.title, r.campaignTime, r.category]);
        if (seen.has(key)) continue;
        seen.add(key);
        campaigns.push({
          platform,
          id: key,
          name: r.title,
          url: r.url || catalog,
          shopId: String(shopId),
          section: r.category,
          dates: r.campaignTime,
          eligibleIds: [],
          offers: [],
          rules: campaignRules(r.fields),
          reason: /^(?:商品活动|Shopee限时抢购|Dynamic Discount)$/iu.test(r.category)
            ? "等待核实活动规则"
            : "此活动类型未提供商品提报",
        });
      }
      if (!data.next) break;
      const prior = data.meta.page;
      const go = await page(tabId, readShopeeCampaigns, [actual, "next-page"], signal);
      if (!go.changed) {
        issues.push("活动分页未通过核对");
        break;
      }
      data = await wait(read, (d) => d.meta?.page > prior, signal);
      if (!(data.meta?.page > prior)) {
        issues.push("活动分页没有更新");
        break;
      }
      if (n === 99) issues.push("活动列表超过100页，尚未全部读取");
    }
    if (campaigns.length && campaigns.every((c) => c.reason === "此活动类型未提供商品提报"))
      issues.push("可报名活动均未提供商品提报");
    if (!campaigns.length) issues.push("未读到可报名的商品活动");
  }
  return { campaigns, issues };
}

async function recentProducts({ platform, tabId, signal, now, expectedAccount }, goods) {
  const actual = await navigate(tabId, goods, signal);
  const read = (action) =>
    page(tabId, campaignPage, [{ expectedUrl: actual, platform, now, action, expectedAccount }], signal);
  let result = await wait(
    () => read("list"),
    // Both sites can render the table before the asynchronously loaded in-stock tab count.
    (reply) => reply?.ok && (reply.empty || reply.hasLiveTab || reply.products?.length > 0),
    signal,
  );
  if (result.hasLiveTab && !result.selected && !result.empty) {
    await read("list-live");
    result = await wait(
      () => read("list"),
      (r) => r.empty || r.selected || r.products?.length,
      signal,
    );
  }
  const byId = new Map();
  const issues = [];
  if (result.reason) issues.push(result.reason);
  for (let n = 0; n < 100; n++) {
    for (const prod of result.products || []) byId.set(JSON.stringify([prod.id, prod.skuId]), prod);
    if (!result.more) break;
    const prior = result.pageKey;
    if (!(await read("list-next")).ok) {
      issues.push("商品分页未通过核对");
      break;
    }
    result = await wait(
      () => read("list"),
      (r) => r.ok && r.pageKey !== prior,
      signal,
    );
    if (!result.ok || result.pageKey === prior) {
      issues.push("商品分页没有更新");
      break;
    }
    if (n === 99) issues.push("商品列表超过100页，尚未全部读取");
  }
  return { products: [...byId.values()], issues, empty: result.empty === true };
}

export async function openHostedCampaignDetails({ tabId, platform, shopId, campaign, signal }) {
  const { catalog } = urls(platform, shopId);
  if (campaign.platform !== platform) throw new Error("活动所属平台不匹配");
  if (platform === "temu") {
    await navigate(tabId, catalog, signal);
    const rows = await temuRecords(tabId, campaign.section, signal);
    const found = rows?.records?.find(
      (r) => r.id === campaign.recordId && r.fields.活动名称 === campaign.name && r.action,
    );
    if (!found || rows.account !== campaign.account) throw new Error("活动或店铺已变化");
    const opened = await readTemu(tabId, campaign.section, "campaign-open", signal, {
      recordId: found.id,
      expectedAccount: rows.account,
    });
    if (!opened?.ok) throw new Error(opened?.error || "未能打开活动详情");
  } else {
    const link = new URL(campaign.url);
    if (campaign.shopId !== String(shopId)) throw new Error("活动店铺不同");
    if (
      link.origin !== shopeeOrigin ||
      !/^\/portal\/marketing\/cmt-cb\/(?:campaign|nomination|detail)\//u.test(link.pathname)
    ) {
      const url = await navigate(tabId, catalog, signal);
      return { status: "catalog", url, issues: ["平台没有提供可核实的活动详情链接，已打开活动目录"] };
    }
    if (link.searchParams.has("cnsc_shop_id") && link.searchParams.get("cnsc_shop_id") !== String(shopId))
      throw new Error("活动店铺不同");
    link.searchParams.set("cnsc_shop_id", shopId);
    await navigate(tabId, link.href, signal);
  }
  return { status: "opened", url: (await chrome.tabs.get(tabId)).url, issues: [] };
}

async function openForm(ctx) {
  const { tabId, platform, campaign, shopId, signal } = ctx;
  const opened = await openHostedCampaignDetails(ctx);
  if (opened.status !== "opened") return { ok: false, url: opened.url, reason: opened.issues.join("、") };
  const inspect = async () => {
    const tab = await chrome.tabs.get(tabId);
    const current = new URL(tab.url || "about:blank");
    if (
      platform === "temu"
        ? current.origin !== new URL(temuMarket).origin ||
          !/^\/activity\/marketing-activity(?:\/detail)?\/?$/u.test(current.pathname)
        : current.origin !== shopeeOrigin || current.searchParams.get("cnsc_shop_id") !== String(shopId)
    )
      throw new Error("当前提报名单或店铺已切换");
    return {
      url: tab.url,
      ...(await page(
        tabId,
        campaignPage,
        [{ action: "form", expectedUrl: tab.url, platform, name: campaign.name }],
        signal,
      )),
    };
  };
  return wait(inspect, (r) => r.gate || r.ok, signal, 3500);
}

export async function collectHostedCampaigns({
  platform,
  tabId,
  shopId,
  expectedAccount,
  matchCampaign,
  signal,
  now = Date.now(),
  onProgress,
}) {
  const ctx = { platform, tabId, shopId, signal, now, expectedAccount };
  const { goods, catalog } = urls(platform, shopId);
  const out = {
    platform,
    campaigns: [],
    products: [],
    coverage: { catalog: false, products: false },
    issues: [],
  };
  await onProgress?.("读取可报名活动和门槛");
  try {
    const found = await readCatalog(ctx, catalog);
    if (expectedAccount && found.campaigns.some((campaign) => campaign.account !== expectedAccount))
      throw new Error("活动目录的店铺与本轮核对的店铺不同");
    out.campaigns = found.campaigns;
    out.issues.push(...found.issues);
    out.coverage.catalog = true;
  } catch (e) {
    signal?.throwIfAborted();
    out.issues.push(e.message);
  }
  await onProgress?.("核对近七天已上架商品");
  try {
    const found = await recentProducts(ctx, goods);
    out.products = found.products;
    out.issues.push(...found.issues);
    out.coverage.products = found.empty || found.products.length > 0;
  } catch (e) {
    signal?.throwIfAborted();
    out.issues.push(e.message);
  }
  if (out.products.length)
    for (const c of out.campaigns) {
      signal?.throwIfAborted();
      if (matchCampaign && !await matchCampaign(c)) continue;
      if (c.platform === "shopee" && c.reason === "此活动类型未提供商品提报") continue;
      await onProgress?.("核实可提报商品 · " + c.name);
      try {
        const form = await openForm({ ...ctx, campaign: c });
        applyVerifiedFormRules(c, form);
      } catch (e) {
        signal?.throwIfAborted();
        c.reason = e.message;
      }
    }
  return out;
}

export async function prefillHostedCampaign({ tabId, platform, shopId, campaign, items, signal }) {
  if (!Array.isArray(items) || !items.length || campaign.rules?.confirmed !== true)
    throw new Error("活动门槛或推荐商品尚未核实");
  if (
    items.some(
      (i) =>
        !campaign.eligibleIds.includes(i.productId) ||
        !campaign.offers.some(
          (o) => o.productId === i.productId && o.skuId === i.skuId && o.currency === i.currency,
        ) ||
        i.quantity < (campaign.rules.minQuantity ?? 1) ||
        (campaign.rules.maxPrice != null && i.price > campaign.rules.maxPrice),
    )
  )
    throw new Error("候选商品或活动门槛已变化");
  const form = await openForm({ tabId, platform, shopId, campaign, signal });
  if (!form.ok || form.gate || !form.offers?.length)
    return { status: "blocked", filled: [], issues: [form.reason || "平台没有可添加到报名表的商品"], url: form.url };
  const changed = items.some((item) => {
    const match = (o) => o.productId === item.productId && o.skuId === item.skuId;
    const previous = campaign.offers.find(match);
    const current = form.offers.find(match);
    return (
      !current ||
      current.currency !== item.currency ||
      previous.referencePrice !== current.referencePrice ||
      previous.maxPrice !== current.maxPrice
    );
  });
  if (changed || (form.basisEvidence && campaign.rules.discountBasis !== form.discountBasis)) {
    return {
      status: "blocked",
      filled: [],
      issues: ["活动参考价、币种或定价条件已变更，请重新核价"],
      url: form.url,
    };
  }
  const request = { platform, expectedUrl: form.url, name: campaign.name, wanted: items };
  let result = await page(tabId, campaignPage, [{ ...request, action: "form" }], signal);
  if (result.ok) {
    await delay(300);
    result = await page(tabId, campaignPage, [{ ...request, action: "verify" }], signal);
  }
  const verified = result.ok && result.filled?.length === items.length;
  return {
    status: verified ? "prefilled" : "blocked",
    filled: result.filled || [],
    issues: verified ? [] : [result.reason || "活动报名表尚未核对完整"],
    url: form.url,
  };
}
