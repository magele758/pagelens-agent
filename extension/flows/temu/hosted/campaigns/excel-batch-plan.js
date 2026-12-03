import { isTemuCampaignGroup, temuCampaignMarket } from "./markets.js";

const nativeProductLimit = 500;
export const maxVerifiedWholeSiteProducts = 1299;
export const maxVerifiedWholeSiteActivities = 3;
export const maxVerifiedWholeSiteCountries = 2;
const verifiedWideProductCount = 20;
const targetTemplateScope = 3_600;
const verifiedActivityLimit = 42;
const observedTemplateScope = verifiedWideProductCount * 19 * verifiedActivityLimit;
const topicActivityType = "专题活动";
const regularTypes = new Set(["清仓甩卖", "限时秒杀", "官方大促", "额外降价超级万人团"]);
const validProductId = value => typeof value === "string" && /^[1-9]\d{0,23}$/u.test(value);
const clean = value => typeof value === "string" ? value.normalize("NFKC").replace(/\s+/gu, " ").trim() : "";
const dateTime = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?/gu;

function normalizeTopics(source) {
  const records = new Map();
  let unverified = 0;
  for (const item of source) {
    const name = clean(item?.topicName);
    const period = clean(item?.dates).match(dateTime);
    const stock = item?.minimumActivityStock;
    if (!name || name.length > 180 || period?.length !== 2 || period[0].slice(0, 10) > period[1].slice(0, 10) ||
        !Number.isSafeInteger(stock) || stock < 1) {
      unverified++;
      continue;
    }
    const dates = period.map(value => value.replace("T", " ")).join(" ～ ");
    const key = JSON.stringify([name, dates]);
    const previous = records.get(key);
    if (previous === undefined) {
      records.set(key, { ...item, topicName: name, dates });
    } else if (previous && (previous.minimumActivityStock !== stock ||
        Boolean(previous.registrationOpen) !== Boolean(item.registrationOpen))) {
      records.set(key, null);
      unverified++;
    }
  }
  const verified = [...records.keys()].sort().flatMap(key => records.get(key) || []);
  return { verified, unverified };
}

export function buildTemuExcelBatchPlan({ productIds, sites, activityTypes = [], topics = [], wholeSite = false,
  maxBatchProducts } = {}) {
  const limitOverride = maxBatchProducts ?? nativeProductLimit;
  if (!(Array.isArray(productIds) || productIds instanceof Set) || !Array.isArray(sites) || !sites.length ||
      !Array.isArray(activityTypes) || !Array.isArray(topics) ||
      !Number.isSafeInteger(limitOverride) || limitOverride < 1 || limitOverride > nativeProductLimit)
    throw new TypeError("Temu Excel batch planning needs verified products, sites and a valid batch size.");
  const nativeSites = new Map();
  for (const value of sites) {
    const label = clean(value);
    const market = temuCampaignMarket(label);
    if (!label || !market) throw new TypeError("Temu Excel batch planning needs verified site labels.");
    if (!nativeSites.has(market)) nativeSites.set(market, label);
  }
  const siteLabels = [...nativeSites.values()].sort();
  const sourceIds = [...productIds];
  const validIds = sourceIds.filter(validProductId);
  const ids = [...new Set(validIds)].sort();
  const invalidProductCount = sourceIds.length - validIds.length;
  const types = [...new Set(activityTypes.map(clean).filter(type => regularTypes.has(type)))].sort();
  const { verified, unverified } = normalizeTopics(topics);
  const nativeWholeSite = wholeSite && maxBatchProducts === undefined && siteLabels.length <= maxVerifiedWholeSiteCountries &&
    !siteLabels.some(isTemuCampaignGroup) && !invalidProductCount &&
    ids.length > nativeProductLimit && ids.length <= maxVerifiedWholeSiteProducts;
  const wideWholeSite = wholeSite && maxBatchProducts === undefined && siteLabels.length > maxVerifiedWholeSiteCountries &&
    !siteLabels.some(isTemuCampaignGroup);
  const groupLimit = nativeWholeSite ? maxVerifiedWholeSiteActivities : verifiedActivityLimit;
  const activities = [...types, ...verified];
  const activityGroups = [];
  for (let start = 0; start < activities.length; start += groupLimit) {
    const entries = activities.slice(start, start + groupLimit);
    activityGroups.push({ types: entries.filter(item => typeof item === "string"),
      topics: entries.filter(item => typeof item !== "string") });
  }
  const batches = [];
  for (const [index, group] of activityGroups.entries()) {
    const activityCount = group.types.length + group.topics.length;
    const templateSize = siteLabels.length * activityCount;
    const observedLimit = Math.max(1, Math.floor(observedTemplateScope / templateSize));
    // Whole-store collection consolidates multiple exports before import. Start with
    // the observed source budget and split if Temu returns an oversized template.
    const targetLimit = wideWholeSite ? observedLimit : Math.max(verifiedWideProductCount, Math.floor(targetTemplateScope / templateSize));
    const limit = nativeWholeSite ? maxVerifiedWholeSiteProducts : Math.min(limitOverride, observedLimit, targetLimit);
    const typesForBatch = group.topics.length ? [...group.types, topicActivityType] : group.types;
    for (let start = 0; start < ids.length; start += limit) {
      const productIds = ids.slice(start, start + limit);
      batches.push({ id: `${index + 1}.${Math.floor(start / limit) + 1}`, productIds,
        sites: siteLabels, activityTypes: typesForBatch, topics: group.topics, activityCount,
        ...(nativeWholeSite && { wholeSite: true }),
        estimatedScope: productIds.length * templateSize });
    }
  }
  return { batches, productCount: ids.length, invalidProductCount, siteCount: siteLabels.length,
    activityCount: types.length + verified.length, topicCount: verified.length, unverifiedTopicCount: unverified,
    estimatedMaxScope: batches.reduce((largest, batch) => Math.max(largest, batch.estimatedScope), 0) };
}

// Keep coverage disjoint when an oversized workbook has to be re-exported.
// A known upload-size failure can keep the product range and split activities.
export function splitTemuExcelBatch(batch, { preferActivities = false } = {}) {
  if (preferActivities && Array.isArray(batch?.productIds) && batch.productIds.length) {
    const types = batch.activityTypes.filter(type => type !== topicActivityType);
    const activities = [...types, ...batch.topics];
    if (activities.length > 1) {
      const middle = Math.ceil(activities.length / 2);
      return [activities.slice(0, middle), activities.slice(middle)].map((items, index) => {
        const topics = items.filter(item => typeof item !== "string");
        const activityTypes = items.filter(item => typeof item === "string");
        if (topics.length) activityTypes.push(topicActivityType);
        return { ...batch, id: `${batch.id}.${index + 1}`, activityTypes, topics, activityCount: items.length,
          estimatedScope: batch.productIds.length * batch.sites.length * items.length };
      });
    }
  }
  if (!Array.isArray(batch?.productIds) || batch.productIds.length < 2) return [];
  const limit = Math.min(nativeProductLimit, Math.ceil(batch.productIds.length / 2));
  return Array.from({ length: Math.ceil(batch.productIds.length / limit) }, (_, index) => {
    const productIds = batch.productIds.slice(index * limit, (index + 1) * limit);
    const { wholeSite, ...scope } = batch;
    return { ...scope, id: `${batch.id}.${index + 1}`, productIds,
      estimatedScope: productIds.length * batch.sites.length * batch.activityCount };
  });
}
