import { applySellerTerms } from "./seller-terms.js";
import { isMug } from "../pod/drinkware.js";
import { hostedGeekbi } from "../../../integrations/geekbi/runtime.js";
import { kitOptions, makeKitPlan, createKit, kitTasks, kitComplete, kitViews, kitCoverView, kitSizeLabels, prepareKitChart } from "../pod/product-kit.js";
import { editPodImage } from "../pod/image-model.js";
import { europeanSites, sourcingParams, normalizeCandidates, productForCandidate, readPodCdn,
  mapPodJobs } from "../pod/service.js";

export function hostedMarket() {
  let site;
  return async (keyword, page, signal, { cacheOnly = false } = {}) => {
    signal.throwIfAborted();
    if (!site) {
      const sites = await hostedGeekbi("sites", {}, { cacheOnly });
      if (!sites && cacheOnly) return undefined;
      site = europeanSites(sites?.data).find(row => row.name === "Germany");
      if (!site && cacheOnly) return undefined;
      if (!site) throw new Error("极鲸云未返回德国站点。");
    }
    signal.throwIfAborted();
    const params = sourcingParams({ keyword, page, siteId: site.siteId, weekSoldMin: 1 });
    const result = await hostedGeekbi("search", params, { cacheOnly });
    if (!result && cacheOnly) return undefined;
    const { data, cached } = result;
    if (!Array.isArray(data?.list)) throw new Error("极鲸云未返回商品列表。");
    const hasMore = page < 416 && (typeof data.hasMore === "boolean" ? data.hasMore :
      Number.isFinite(data.total) ? page * 24 < data.total : data.list.length >= 24);
    const mugSearch = isMug(undefined, keyword);
    const rows = normalizeCandidates(data.list, site, { mensOnly: !mugSearch });
    const candidates = rows.filter(row => row.image && (!mugSearch || isMug(undefined, row.title + " " + row.categories)));
    // Prefer explicitly printable or patterned products within the sales-ranked results.
    const printable = /\b(?:blank|print(?:ed|able)?|graphic|customizable|solid|plaid|striped|floral)\b|纯色|印花|格纹|条纹|定制/iu;
    candidates.sort((a, b) => Number(printable.test(b.title)) - Number(printable.test(a.title)));
    return { candidates, hasMore, cached };
  };
}

export async function loadHostedCandidate(candidate, config, signal) {
  if (!candidate.image) throw new Error("商品缺少可读取的主图。");
  const photo = await readPodCdn(candidate.image, fetch, signal);
  return prepareHostedProduct({ candidate, photo }, config, signal);
}

const garmentNames = [
  [/工装裤|cargo|work trousers/iu, "男士工装裤", "Men's Cargo Trousers", true],
  [/joggers?|sweatpants?|束脚裤|运动长裤/iu, "男士运动长裤", "Men's Joggers", true],
  [/shorts|短裤/iu, "男士休闲短裤", "Men's Casual Shorts", true],
  [/trousers|pants|长裤/iu, "男士休闲长裤", "Men's Casual Trousers", true],
  [/hoodie|hooded|连帽/iu, "男士连帽卫衣", "Men's Hoodie", false],
  [/fleece|quarter.zip|绒衣/iu, "男士半拉链绒衣", "Men's Quarter Zip Fleece", false],
  [/jacket|夹克/iu, "男士休闲夹克", "Men's Casual Jacket", false],
  [/sweatshirt|crewneck|卫衣/iu, "男士圆领卫衣", "Men's Crewneck Sweatshirt", false],
  [/polo/iu, "男士 Polo 衫", "Men's Polo Shirt", false],
  [/t[ -]?shirt|T恤/iu, "男士印花T恤", "Men's Graphic T-shirt", false],
  [/shirt|衬衫/iu, "男士休闲衬衫", "Men's Casual Shirt", false],
];

function demoLining(description) {
  return /(?:sherpa|fleece|plush|pile)[- ]lined|(?:lined with|lining.{0,2}[:：]).{0,12}(?:sherpa|fleece|plush)|(?:毛绒|绒毛|羊羔绒|摇粒绒)(?:内里|里料|内衬)|(?:内侧|内里|内衬|里料).{0,12}(?:毛绒|绒毛|羊羔绒|摇粒绒)/iu.test(description)
    ? "绒面/PU" : "无里料/无内衬";
}

export async function prepareHostedProduct({ candidate, verdict, photo }, config, signal) {
  signal.throwIfAborted();
  if (isMug(undefined, candidate.title + " " + candidate.categories)) {
    const captured = productForCandidate(candidate);
    const sku = "PL-POD-" + candidate.id;
    const name = "马克杯 · POD " + candidate.id.slice(-6);
    const product = {
      title: name, englishTitle: candidate.title, description: captured.description || candidate.title,
      productFamily: "mug", sku, sellerSku: sku, sourceCategory: candidate.categories,
      attributes: captured.attributes, marketResearch: captured.marketResearch,
      temu: { site: "美国站", categoryId: "10585", englishTitle: candidate.title, sku },
    };
    return applySellerTerms({ name, photo, product }, config.sellerDefaults);
  }
  const [, label, english, bottom] = garmentNames.find(([pattern]) =>
    pattern.test(candidate.title)) || [null, "男士休闲上衣", "Men's Casual Top", false];
  const sampleSku = "PL-POD-" + candidate.id;
  const name = `${label} · POD ${candidate.id.slice(-6)}`;
  const captured = productForCandidate(candidate);
  const sizeGroup = captured.variantGroups.find(group => /^(?:size|尺寸|尺码)$/iu.test(group.name));
  const sourceSizes = [...new Set([...(sizeGroup?.options || []).map(option => option.value),
    ...captured.skus.flatMap(sku => Object.entries(sku.options || {}).filter(([key]) => /^(?:size|尺寸|尺码)$/iu.test(key)).map(([, value]) => value))])];
  const product = {
    ...(sourceSizes.length && { sizes: sourceSizes }),
    ...(captured.sizeChart && { sizeChart: captured.sizeChart }),
    ...(captured.sizeChartImage && { sizeChartImage: captured.sizeChartImage }),
    title: name, englishTitle: english, description: captured.description || candidate.title || label,
    sellerSku: sampleSku, sku: sampleSku, sourceCategory: candidate.categories,
    attributes: { ...captured.attributes },
    marketResearch: { source: captured.source.url, goodsId: candidate.id,
      referenceDescription: captured.description, referenceTitle: candidate.title, site: candidate.site.name, weekSold: candidate.raw.weekSold,
      assessment: verdict },
    temu: { site: "美国站", englishTitle: english, sizeSystem: "欧美尺码", sku: sampleSku },
  };
  if (!bottom) {
    const sourceSleeve = Object.entries(captured.attributes || {}).find(([key]) => /^(袖长|sleeve length)$/iu.test(key));
    const sleeveText = [sourceSleeve?.[1], candidate.title].filter(Boolean).join(" ");
    const sleeve = /短袖|short[- ]sleeve/iu.test(sleeveText) ? "短袖" : /长袖|long[- ]sleeve/iu.test(sleeveText) ? "长袖" : "";
    if (sleeve) product.attributes.袖长 = sleeve;
  }
  const size = captured.sizeChartImage && await readPodCdn(captured.sizeChartImage, fetch, signal);
  return applySellerTerms({ name, photo, product, ...(size && { size }) }, config.sellerDefaults);
}

async function normalizeGallery(photo) {
  const bitmap = await createImageBitmap(photo);
  try {
    const canvas = new OffscreenCanvas(1440, 1920);
    const context = canvas.getContext("2d");
    const scale = Math.min(1440 / bitmap.width, 1920 / bitmap.height);
    const width = bitmap.width * scale, height = bitmap.height * scale;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, 1440, 1920);
    context.drawImage(bitmap, (1440 - width) / 2, (1920 - height) / 2, width, height);
    const image = await canvas.convertToBlob({ type: "image/jpeg", quality: .9 });
    return image.size < 2_000_000 ? image : canvas.convertToBlob({ type: "image/jpeg", quality: .78 });
  } finally { bitmap.close(); }
}

// Used only for explicitly marked, zero-stock demo products with no supplied sizing material.
export function demoKitSize(product, sizes = []) {
  if (product?.testFixture?.draftOnly !== true || ![0, "0"].includes(product.quantity) ||
      product.sizeChart || product.sizeChartImagePath || product.sizeChartImage || product.temu?.sizeChart) return undefined;
  const alpha = ["S", "M", "L", "XL"];
  const selected = sizes.length ? sizes : alpha;
  if (selected.some(size => !alpha.includes(size))) return undefined;
  const bottom = /裤|\b(?:shorts|trousers|joggers|pants)\b/iu.test(product.title || product.englishTitle || "");
  const shorts = /短裤|\bshorts\b/iu.test(product.title || product.englishTitle || "");
  const fields = bottom ? ["腰围", "臀围", "裤长", "裤内长"] : ["胸围", "上衣长度"];
  const rows = selected.map(size => {
    const i = alpha.indexOf(size);
    const values = bottom ? [76 + 4 * i, 102 + 4 * i, (shorts ? 47 : 100) + i, (shorts ? 20 : 74) + i] : [108 + 4 * i, 68 + 2 * i];
    return Object.fromEntries([["尺寸（国际）", size], ...fields.map((name, index) => [name, String(values[index])])]);
  });
  return { source: "estimated", estimateMethod: "demo-reference", chart: {
    name: "男装参考尺码表", unit: "cm", columns: ["尺寸（国际）", ...fields], rows, estimatedColumns: fields,
  } };
}

export async function ensureHostedKitSize(item, kit, retry, signal) {
  signal.throwIfAborted();
  const wanted = kit.plan.sizes?.length ? kit.plan.sizes : item.product.sizes || [];
  if (kit.size?.chart) {
    try {
      kitSizeLabels(kit.size.chart, wanted);
      return;
    } catch (error) {
      kit.errors.size = error.message;
    }
  }
  try {
    kit.size = await retry();
    signal.throwIfAborted();
    kitSizeLabels(kit.size?.chart, wanted);
  } catch (error) {
    signal.throwIfAborted();
    const fallback = !item.size && demoKitSize(item.product, wanted);
    if (!fallback) throw new Error("尺码表重试失败：" + (error?.message || "未取得有效尺码表。"));
    kit.size = fallback;
  }
  delete kit.errors.size;
}

export async function reviewHostedKit(kit, original, { signal, inspect, repair }) {
  const cover = kitCoverView(kit.plan);
  const groups = [{ label: kit.plan.baseColor || "原款", photos: kit.photos },
    ...kit.variants.filter(row => row.mode !== "original")];
  const reviews = await mapPodJobs(groups, 2, async ({ label, photos }) => {
    const check = async views => {
      signal.throwIfAborted();
      return inspect([original, views.front, views.back, views.seam, views.fabric]);
    };
    const first = await check(photos);
    const fixes = Object.entries(first.repairs || {}).filter(([key, why]) =>
      (key === "seam" || key === "fabric") && key !== kit.plan.source && typeof why === "string" && why.trim());
    if (first.result !== "需修改" || first.detailOnly !== true || !fixes.length) return { ...first, label };
    const revised = { ...photos };
    const results = await Promise.allSettled(fixes.map(async ([key, reason]) => {
      signal.throwIfAborted();
      revised[key] = await repair(key, photos[cover], original, reason);
    }));
    signal.throwIfAborted();
    const repaired = fixes.map(([key]) => kitViews[key]).join("、");
    const failed = results.find(row => row.status === "rejected");
    if (failed) return { label, result: "待核对", evidence: `${first.evidence}。${repaired}返修失败：${failed.reason?.message || "未返回图片"}` };
    const recheck = await check(revised);
    if (recheck.result === "通过") {
      for (const [key] of fixes) photos[key] = revised[key];
      return { ...recheck, label, evidence: `${repaired}已重做并复核。${recheck.evidence || ""}` };
    }
    return { ...recheck, label, evidence: `${repaired}重做后仍待核对，保留初次生成图。初检：${first.evidence}。复核：${recheck.evidence}` };
  });
  signal.throwIfAborted();
  const labelled = reviews.map((row, i) => row.value || { result: "待核对", label: groups[i].label, evidence: row.error });
  const issues = labelled.filter(row => row.result !== "通过");
  return {
    result: issues.length ? "待核对" : "通过",
    evidence: (issues.length ? issues : labelled).map(row =>
      `${row.label}：${row.evidence || row.result}`).join("；").slice(0, 700),
  };
}

const temporaryImageFailure = /网络|超时|请求过多|HTTP\s*(?:408|425|429|5\d\d)\b|failed to fetch|network|tim(?:eout|ed? ?out)|rate.?limit/iu;

export async function generateHostedKit(item, count, settings, imageModel, signal, progress) {
  const plan = await makeKitPlan(item, settings, kitOptions({
    count: Math.max(1, count - 1), source: "front", recolor: count > 1, redesign: false, allowOriginal: false, distinctBaseColors: count > 1,
  }), { signal, hosted: true });
  signal.throwIfAborted();
  if (plan.family !== "mug" && item.product?.testFixture?.draftOnly === true && item.product.temu?.attributes &&
      demoLining(plan.analysis?.garment || "") === "绒面/PU") {
    item.product.temu.attributes.里料纹理 = "绒面/PU";
  }
  const kit = createKit(item, plan);
  const edit = (model, photo, prompt, options) => editPodImage(model, photo, prompt, { ...options, signal });
  const pending = () => kitTasks(item, kit, imageModel, settings, {
    edit, prioritizeCovers: true,
    prepareChart: (item, settings, plan) => prepareKitChart(item, settings, plan, { signal }),
  });
  const tasks = pending();
  const operations = new Map(tasks.map(task => [task.id, {label:task.label, status:"queued"}]));
  function publish() {
    const items = [...operations.values()].map(task => ({...task}));
    progress?.(items.filter(t => t.status === "done").length,items.length,items);
  }
  const run = batch => mapPodJobs(batch,4,async task => {
    signal.throwIfAborted();
    const item = operations.get(task.id);
    item.status = "working";
    publish();
    try { await task.run(); item.status = "done"; }
    catch (error) { item.status = "failed"; throw error; }
    finally { publish(); }
  });
  await run(tasks);
  signal.throwIfAborted();
  if (!kitComplete(kit) && Object.entries(kit.errors).some(([id, message]) => id !== "size" && temporaryImageFailure.test(message))) {
    const retry = pending().filter(task => task.id !== "size" &&
      (temporaryImageFailure.test(kit.errors[task.id]) || String(kit.errors[task.id]).startsWith("需先完成")));
    await new Promise(resolve => setTimeout(resolve, 1000));
    signal.throwIfAborted();
    await run(retry);
  }
  signal.throwIfAborted();
  if (!kitComplete(kit)) throw new Error(Object.values(kit.errors).join("；") || "套图未完成。");
  if (plan.family !== "mug") await ensureHostedKitSize(item, kit, () => prepareKitChart(item, settings, plan, { signal }), signal);
  kit.hostedReview = { result: "已跳过", evidence: "全托管已跳过 AI 图片审核，可手动核对套图。" };
  if (plan.family === "mug") return kit; // The shared exporter formats cup photographs into square galleries.
  const variants = [kit.photos, ...kit.variants.filter(row => row.mode !== "original").map(row => row.photos)];
  await Promise.all(variants.flatMap(views => Object.keys(kitViews).map(async key => {
    views[key] = await normalizeGallery(views[key]);
  })));
  return kit;
}
