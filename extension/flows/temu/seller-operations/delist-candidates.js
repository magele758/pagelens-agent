import { normalizeShopName } from "../../../integrations/cross-border/temu-shop.js";
import { dayInChina, shiftDay } from "../../daily-operations/history.js";
import { inventoryCreationTime } from "../hosted/campaigns/inventory-cache.js";
import { isTemuCampaignGroup, temuCampaignMarket, temuCountryInMarket, temuProductMarkets } from "../hosted/campaigns/markets.js";

const periodDays = 30;
const maximumImpressions = 10;
const maximumCandidates = 40;
const identifier = /^[1-9]\d{0,23}$/u;

function recentReportPeriod(report, today) {
  const { from, through } = report || {};
  if (![from, through].every(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(day) &&
    inventoryCreationTime(day) !== null)) return false;
  return through >= shiftDay(today, -3) && through <= today && from === shiftDay(through, 1 - periodDays);
}

function reportIndex(report, expected, fields) {
  if (normalizeShopName(report?.account) !== expected.account || temuCampaignMarket(report?.site) !== expected.site ||
    !["SKC", "SKU"].includes(report?.grain) || !recentReportPeriod(report, expected.today) || !Array.isArray(report.rows))
    return null;

  const values = new Map();
  for (const row of report.rows) {
    if (typeof row?.id !== "string" || !identifier.test(row.id)) continue;
    const counts = fields.map(field => row[field]);
    if (!counts.every(count => Number.isSafeInteger(count) && count >= 0)) {
      values.set(row.id, null);
      continue;
    }
    if (values.has(row.id)) {
      const previous = values.get(row.id);
      if (!previous || counts.some((value, index) => value !== previous[index])) values.set(row.id, null);
    } else values.set(row.id, counts);
  }
  return { grain: report.grain, from: report.from, through: report.through, values, fieldCount: fields.length };
}

function totalsFor(report, skcId, skuIds) {
  const ids = report.grain === "SKC" ? [skcId] : skuIds;
  const totals = Array(report.fieldCount).fill(0);
  for (const id of ids) {
    const counts = report.values.get(id);
    if (!counts) return null;
    for (let index = 0; index < counts.length; index++) totals[index] += counts[index];
  }
  return totals.every(Number.isSafeInteger) ? totals : null;
}

function groupListings(products) {
  const groups = new Map();
  for (const product of products) {
    if (product?.listed !== true || typeof product.skcId !== "string" || !identifier.test(product.skcId)) continue;
    const group = groups.get(product.skcId) || [];
    group.push(product);
    groups.set(product.skcId, group);
  }
  return groups;
}

function siteCoverage(products, market) {
  if (!market) return "unverified";
  const sites = new Set();
  let ambiguous = false;
  for (const row of products) {
    const value = row.country?.trim() || "";
    const group = temuCampaignMarket(value);
    const countries = temuProductMarkets(value);
    for (const country of countries) sites.add(country);
    if (!value || /(?:\.{2,}|…+)$/u.test(value) ||
        isTemuCampaignGroup(group) && (group === "全球" || temuCountryInMarket(market, group))) ambiguous = true;
  }
  if (ambiguous) return "unverified";
  return !sites.has(market) ? "other" : sites.size === 1 ? "single" : "unverified";
}

export function recommendTemuDelists({ inventory, traffic, sales, site, now = Date.now(), onCandidates } = {}) {
  const account = normalizeShopName(inventory?.account);
  const market = temuCampaignMarket(site ?? traffic?.site ?? sales?.site);
  const today = dayInChina(now);
  const groups = [...groupListings(Array.isArray(inventory?.products) ? inventory.products : [])]
    .map(([skcId, rows]) => ({ skcId, rows, coverage: siteCoverage(rows, market) }))
    .filter(group => group.coverage !== "other");
  const expected = { account, site: market, today };
  const trafficReport = market && !isTemuCampaignGroup(market)
    ? reportIndex(traffic, expected, ["exposures", "clicks"]) : null;
  const salesReport = trafficReport ? reportIndex(sales, expected, ["unitsSold"]) : null;
  const periodVerified = Boolean(trafficReport && salesReport && trafficReport.from === salesReport.from &&
    trafficReport.through === salesReport.through);
  const reportAvailable = periodVerified && (inventory?.hiddenVariantRows > 0
    ? trafficReport.grain === "SKC" && salesReport.grain === "SKC" : true);
  const data = {
    platform: "temu", shopName: account, site: market, days: periodDays, reportAvailable,
    ...(periodVerified && { period: { from: trafficReport.from, through: trafficReport.through } }),
    scannedCount: groups.length, unverifiedCount: groups.length, coverageComplete: false, candidateCount: 0, candidates: [],
  };
  const result = (status, message) => ({ status, message, data });

  if (!account || inventory?.complete !== true)
    return result("needs_review", "在售商品列表未读全，暂不能核对下架建议。");
  if (inventory.total === 0 && inventory.liveCount === 0 && inventory.products?.length === 0 &&
      inventory.fresh === true && !inventory.sampled && !inventory.hiddenVariantRows) {
    data.inventoryEmpty = true;
    data.coverageComplete = true;
    return result("completed", "已核实当前店铺没有在售商品，无需下架。");
  }
  if (!reportAvailable)
    return result("needs_review", "尚未拿到同店、同站点、同周期的近 30 天商品流量和支付件数明细。");

  const todayStart = inventoryCreationTime(today);
  const maximumCreationTime = Math.min(inventoryCreationTime(trafficReport.from), todayStart - periodDays * 86_400_000);
  const candidates = [];
  let unverifiedCount = 0;
  for (const { skcId, rows: products, coverage } of groups) {
    const skuIds = [...new Set(products.map(row => row.skuId))];
    const [{ id: productId, title }] = products;
    if (coverage !== "single" || typeof productId !== "string" || !identifier.test(productId) ||
      products.some(row => row.id !== productId) || skuIds.some(id => typeof id !== "string" || !identifier.test(id))) {
      unverifiedCount++;
      continue;
    }

    const ageBasis = products.every(row => row.listedAt !== undefined) ? "listing" : "creation";
    const dates = products.map(row => inventoryCreationTime(ageBasis === "listing" ? row.listedAt : row.createdAt));
    if (dates.some(date => date === null || date > now)) {
      unverifiedCount++;
      continue;
    }
    const newest = Math.max(...dates);
    if (newest > maximumCreationTime) continue;

    const activity = totalsFor(trafficReport, skcId, skuIds);
    const sold = totalsFor(salesReport, skcId, skuIds);
    if (!activity || !sold) {
      unverifiedCount++;
      continue;
    }
    const [impressions30d, clicks30d] = activity;
    const [paidUnits30d] = sold;
    if (impressions30d > maximumImpressions || clicks30d > 0 || paidUnits30d > 0) continue;

    const ageDays = Math.floor((todayStart - newest) / 86_400_000);
    candidates.push({ productId, skcId, skuIds, title: String(title || "").slice(0, 220), ageDays, ageBasis,
      ...(ageBasis === "listing" && { listedDays: ageDays }), impressions30d, clicks30d, paidUnits30d });
  }
  candidates.sort((a, b) => a.impressions30d - b.impressions30d || b.ageDays - a.ageDays || a.skcId.localeCompare(b.skcId));
  onCandidates?.(candidates);
  Object.assign(data, { coverageComplete: unverifiedCount === 0, unverifiedCount, candidateCount: candidates.length,
    candidates: candidates.slice(0, maximumCandidates) });
  return result(unverifiedCount ? "needs_review" : "completed", candidates.length
    ? `核对出 ${candidates.length} 款下架候选，近 30 天曝光不超过 ${maximumImpressions}，点击和支付件数均为 0。`
    : unverifiedCount ? "部分商品缺少可核实的历史指标，暂未找到有依据的下架候选。"
      : "已核对该站点商品，当前没有符合条件的下架候选。");
}
