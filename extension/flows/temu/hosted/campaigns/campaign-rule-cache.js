import { countryName } from "../pricing/store.js";
import { isVerifiedTemuShop, normalizeShopName } from "../../../../integrations/cross-border/temu-shop.js";

const ttlMs = 20 * 60_000;
const maxEntries = 250;
const cacheVersion = 1;
const cachePrefix = "pagelens.temuHosted.campaignRules.v1.";
const publicCatalogPrefix = "pagelens.temuHosted.publicCampaignCatalog.v1.";
const shopViewPrefix = "pagelens.temuHosted.campaignViewHints.v1.";
export const publicTemuCampaignSection = "直降促销活动";
const catalogSections = new Set([publicTemuCampaignSection, "邀约活动", "专属补贴活动"]);
const explicitTargeting = /(?:邀约|定向|专属|邀请制)/u;
const clean = (value, max) => typeof value === "string" && value.length <= max &&
  !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : "";
const finite = value => Number.isFinite(value) && value >= 0 ? value : null;

// The listing countdown is rounded. Cache only its conservatively open interval;
// the exact same seller's enabled picker row is checked again for every export.
export function temuRegistrationWindow(record, observedAt) {
  if (!Number.isFinite(observedAt) || record?.canRegister !== true && record?.action !== "报名") return {};
  const match = /^([1-9]\d{0,3})\s*(天|小时|分钟)后截止$/u.exec(record.fields?.报名截止 ?? "");
  if (!match) return {};
  const unit = { 天: 86400000, 小时: 3600000, 分钟: 60000 }[match[2]];
  return { registrationOpen: true, registrationCheckedUntil: observedAt + Math.min(ttlMs, (Number(match[1]) - 1) * unit) };
}

function activityExpiry(dates) {
  if (dates === "长期有效") return Infinity;
  const range = /^(\d{4}-\d{2}-\d{2})\s*[~～至-]\s*(\d{4}-\d{2}-\d{2})$/u.exec(dates);
  if (!range) return null;
  const days = range.slice(1).map(day => {
    const value = Date.parse(day + "T00:00:00Z");
    return Number.isFinite(value) && new Date(value).toISOString().startsWith(day) ? value : null;
  });
  if (days.some(day => day === null) || days[0] > days[1]) return null;
  // The list provides dates without a timezone. Bound cache reuse to the
  // earliest possible end of the last day, across real site timezones.
  return days[1] + 10 * 60 * 60_000;
}

function summaryOnly(rules) {
  return {
    confirmed: false,
    currency: /^[A-Z]{3}$/u.test(rules?.currency || "") ? rules.currency : null,
    maxPrice: finite(rules?.maxPrice),
    minQuantity: finite(rules?.minQuantity),
    minDiscountPct: finite(rules?.minDiscountPct),
    ...(rules?.discountBasis === "current-price" && { discountBasis: rules.discountBasis }),
    requirements: Array.isArray(rules?.requirements) ? rules.requirements.map(value => clean(value, 200)).filter(Boolean).slice(0, 3) : [],
    evidence: Array.isArray(rules?.evidence) ? rules.evidence.map(value => clean(value, 200)).filter(Boolean).slice(0, 3) : [],
  };
}

function catalogRegion(site) {
  const market = countryName(site);
  if (!clean(market, 64) || /^(?:全球|全部|所有|global|all)$/iu.test(market)) return "";
  if (/^(?:欧洲|欧区|欧洲区|欧盟地区|European Union)$/iu.test(market)) return "欧盟地区";
  return market;
}

function catalogEntry(campaign, now = -Infinity) {
  const name = clean(campaign?.name, 220);
  const dates = clean(campaign?.dates, 50);
  const expires = activityExpiry(dates);
  if (!name ||
    campaign.recordId !== JSON.stringify([name, dates.replace(/\s/gu, "")]) ||
    expires === null || expires <= now) return null;
  return { recordId: campaign.recordId, name, dates, rules: summaryOnly(campaign.rules) };
}

// The same-day regional list is a source of public activity hints. It does
// not carry another shop's selection controls, offers or eligibility state.
export async function createTemuPublicCampaignCatalog({ shopName, site, now = Date.now(),
  storage = globalThis.chrome?.storage?.local } = {}) {
  const shop = normalizeShopName(shopName);
  const region = catalogRegion(site);
  const day = Number.isFinite(now) ? new Date(now + 8 * 60 * 60_000).toISOString().slice(0, 10) : "";
  const enabled = Boolean(storage && region && day && isVerifiedTemuShop(shop));
  const key = publicCatalogPrefix + encodeURIComponent(region);
  const viewKey = shopViewPrefix + encodeURIComponent(JSON.stringify([shop, region]));
  const stats = { regionalCatalogHit: false, publicCampaigns: 0, sections: Object.create(null) };
  const updatedSections = new Map();
  let saved, view, entries;
  if (enabled) {
    try {
      const objects = await storage.get([key, viewKey]);
      saved = objects[key];
      view = objects[viewKey];
    } catch { /* A store may read the native catalog without local storage. */ }
  }

  function read(url, section = publicTemuCampaignSection, { requireShopRegistration = false } = {}) {
    if (!enabled || !catalogSections.has(section)) return null;
    const scoped = view?.day === day ? view.sections?.[section] : undefined;
    const hasLocal = Array.isArray(scoped) && scoped.length <= maxEntries;
    const regional = section === publicTemuCampaignSection && saved?.day === day &&
      Array.isArray(saved.campaigns) && saved.campaigns.length <= maxEntries
      ? saved.campaigns.map(entry => catalogEntry(entry, now)).filter(entry => entry && !explicitTargeting.test(entry.name)) : [];
    const primary = hasLocal ? scoped : regional;
    if (!hasLocal && !primary.length) return null;
    // Legacy and region-wide rows contain activity rules but cannot prove that
    // early registration is open in this merchant's account.
    if (requireShopRegistration && section !== "邀约活动" && primary.some(item => {
      const start = /^(\d{4}-\d{2}-\d{2})/u.exec(item?.dates || "")?.[1];
      return start > day && (!hasLocal || !(item.registrationCheckedUntil > now));
    })) return null;
    const storedCampaigns = primary.flatMap(item => {
      const entry = catalogEntry(item, now);
      return entry ? [{ ...entry, ...(hasLocal && typeof item.readableView === "boolean" && { readableView: item.readableView }),
        ...(hasLocal && item.registrationOpen === true && item.registrationCheckedUntil > now && { registrationOpen: true }) }] : [];
    });
    if (primary.length && !storedCampaigns.length) return null;
    if (section === publicTemuCampaignSection) {
      stats.regionalCatalogHit = regional.length > 0;
      stats.publicCampaigns = regional.length;
    }
    stats.sections[section] = { source: hasLocal ? "shop-cache" : "region-cache", rows: storedCampaigns.length };
    return storedCampaigns.map(entry => ({
      platform: "temu",
      id: JSON.stringify([section, entry.recordId]),
      section,
      account: shop,
      url,
      ...entry,
      eligibleIds: [],
      offers: [],
    }));
  }

  function record(campaigns, total, section = publicTemuCampaignSection) {
    if (!catalogSections.has(section)) return;
    const reported = stats.sections[section] = { source: "live", rows: campaigns.length, total };
    if (!enabled || !Number.isSafeInteger(total) || total !== campaigns.length || total > maxEntries) return;
    const current = campaigns.filter(campaign => campaign.platform === "temu" &&
      campaign.section === section && normalizeShopName(campaign.account) === shop);
    if (current.length !== total) return;
    const sanitized = current.map(campaign => catalogEntry(campaign));
    if (sanitized.some(entry => entry === null) || new Set(sanitized.map(entry => entry.recordId)).size !== total) return;
    updatedSections.set(section, sanitized.map((entry, index) => ({
      ...entry, ...(typeof current[index].readableView === "boolean" && { readableView: current[index].readableView }),
      ...(entry.dates.slice(0, 10) > day && section !== "邀约活动" && entry.dates !== "长期有效" && {
        registrationCheckedUntil: current[index].registrationOpen === true
          ? Math.min(current[index].registrationCheckedUntil ?? now, now + ttlMs) : now + ttlMs,
        ...(current[index].registrationOpen === true && { registrationOpen: true }),
      }),
    })));
    reported.cacheable = total;
    if (section !== publicTemuCampaignSection) return;
    entries = sanitized.filter(entry => !explicitTargeting.test(entry.name));
    stats.publicCampaigns = entries.length;
  }

  async function save() {
    if (!updatedSections.size) return;
    const write = async () => {
      const stored = await storage.get([key, viewKey]);
      const cached = stored[key];
      const prior = stored[viewKey];
      const sections = { ...(prior?.day === day && prior.sections), ...Object.fromEntries(updatedSections) };
      const values = { [viewKey]: { day, sections } };
      if (entries?.length && (cached?.day !== day || !Array.isArray(cached.campaigns) || cached.campaigns.length < entries.length))
        values[key] = { day, campaigns: entries };
      await storage.set(values);
    };
    try {
      if (globalThis.navigator?.locks) await navigator.locks.request(key, write);
      else await write();
    } catch { /* Cache write failures do not change a completed live catalog. */ }
  }

  return { read, record, save, stats };
}

export async function createTemuCampaignRuleCache({ shopName, site, now = Date.now(), storage = globalThis.chrome?.storage?.local } = {}) {
  const shop = normalizeShopName(shopName);
  const market = countryName(site);
  const key = isVerifiedTemuShop(shop) && clean(market, 32) && !["全球", "欧洲"].includes(market) && storage &&
    cachePrefix + encodeURIComponent(JSON.stringify([shop, market]));
  const entries = new Map();
  const updates = new Map();
  const stats = { hits: 0, refreshed: 0 };

  async function readSaved() {
    try {
      const saved = (await storage.get(key))[key];
      if (saved?.version === cacheVersion && Array.isArray(saved.entries))
        return saved.entries.filter(entry => entry && entry.expiry > now && typeof entry.id === "string");
    } catch { /* Storage is optional for a live catalog read. */ }
    return [];
  }
  if (key) for (const entry of await readSaved()) entries.set(entry.id, entry);

  function observe(campaign, fields, parseRules) {
    const fromPage = () => parseRules(fields);
    if (!key || campaign.platform !== "temu" || normalizeShopName(campaign.account) !== shop ||
        !clean(campaign.name, 220) || !clean(campaign.section, 40) || !clean(campaign.recordId, 450) ||
        !clean(campaign.action, 32)) return fromPage();
    const dates = clean(campaign.dates, 50);
    const closes = activityExpiry(dates);
    if (closes === null || closes <= now) return fromPage();
    const evidence = [fields.申报条件 || fields.活动价条件, fields.库存条件,
      fields.折扣基准 || fields.折扣基准价 || fields["Discount basis"]].map(value => clean(value, 200));
    const id = JSON.stringify([campaign.section, campaign.recordId]);
    const fingerprint = JSON.stringify([campaign.name, dates, campaign.action, ...evidence]);
    const cached = entries.get(id);
    if (cached?.fingerprint === fingerprint && cached.expiry > now) {
      stats.hits++;
      return summaryOnly(cached.rules);
    }
    const rules = summaryOnly(fromPage());
    if (!evidence.some(Boolean)) return rules;
    const entry = { id, fingerprint, rules, expiry: Math.min(now + ttlMs, closes) };
    entries.set(id, entry);
    updates.set(id, entry);
    stats.refreshed++;
    return summaryOnly(rules);
  }

  async function save() {
    if (!updates.size) return;
    const write = async () => {
      const merged = new Map((await readSaved()).map(entry => [entry.id, entry]));
      for (const [id, entry] of updates) merged.set(id, entry);
      const latest = [...merged.values()].sort((a, b) => b.expiry - a.expiry).slice(0, maxEntries);
      await storage.set({ [key]: { version: cacheVersion, entries: latest } });
    };
    try {
      if (globalThis.navigator?.locks) await navigator.locks.request(key, write);
      else await write();
    } catch { /* Current records remain usable if the browser cache is full. */ }
  }

  return { observe, save, stats };
}
