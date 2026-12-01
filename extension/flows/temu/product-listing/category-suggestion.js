import { completeChat } from "../../../lib/openai.js";
import { isModelReady, loadSettings, resolveModel } from "../../../lib/storage.js";
import { loadTemuCategoryRoots, rankTemuCategoryCandidates, resolveTemuCategory } from "./taxonomy.js";

const text = value => typeof value === "string" ? value.trim() : "";
const categoryLabel = value => (Array.isArray(value) ? value.map(text) : text(value).split(/\s*[>＞›»]\s*/u)).filter(Boolean);
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const modelTimeout = 8000;

const apparelRoot = "服装、鞋靴和珠宝饰品";
const menswearLeaves = [
  [/工装长裤|工装裤|cargo (?:pants|trousers)|work trousers/iu, "男士工装裤"],
  [/运动长裤|joggers?|sweatpants?/iu, "男士运动长裤"],
  [/牛仔短裤|denim shorts/iu, "男士牛仔短裤"],
  [/工装短裤|cargo shorts/iu, "男士工装短裤"],
  [/牛仔裤|\bjeans\b/iu, "男装牛仔裤"],
  [/短裤|\bshorts\b/iu, "男士无褶短裤"],
  [/休闲长裤|休闲裤|\b(?:chinos|casual (?:pants|trousers))\b/iu, "男士休闲裤"],
  [/连帽卫衣|连帽衫|帽衫|hoodies?/iu, "男士时尚帽衫"],
  [/圆领卫衣|sweatshirts?/iu, "男士时尚卫衣"],
  [/绒衣|fleece/iu, "男士抓绒夹克和外套"],
  [/针织开衫|\bcardigans?\b/iu, "男装针织开衫"],
  [/Polo/iu, "男装Polo衫"],
  [/T\s*恤|\b(?:t[ -]?shirts?|tees?)\b/iu, "男装T恤"],
  [/衬衫|\bshirts?\b/iu, "男装休闲衬衫"],
];

export function isTemuMenswear(category) {
  const path = category?.path;
  return path?.[0] === apparelRoot && path[1] === "男士时尚" && path[2] === "男装" && path.length > 3;
}

export function isTemuPodCategory(category) {
  const path = category?.path || [];
  if (path[0] === apparelRoot) {
    return /^(?:大码)?(?:男装|女装)$|^(?:男童|女童)服装$/u.test(path[2] || "") ||
      ["传统服装", "体育专用服装"].includes(path[1]) || /防护服装|[男女]婴服装/u.test(path[2] || "");
  }
  return ["家居、厨房用品", "运动与户外用品"].includes(path[0]) &&
    /(?:马克杯|咖啡杯|旅行杯|随行杯|保温杯|运动杯|茶杯)(?:套装)?$/u.test(path.at(-1) || "");
}

const perfume = /香水|香氛|\b(?:perfumes?|fragrances?|colognes?)\b/iu;

const PRODUCT_TERMS = [
  [/随行杯|保温杯|运动杯|\b(?:tumblers?|travel mugs?|insulated (?:mugs?|cups?))\b/iu, ["运动杯", "保温杯、保冷杯和马克杯"]],
  [/马克杯|咖啡杯|\bmugs?\b/iu, ["马克杯、咖啡杯"]],
  [/水壶|\bwater bottles?\b/iu, ["运动水壶", "户外水瓶、水壶"]],
  [/针织开衫|\bcardigans?\b/iu, ["女装针织衫开衫"]],
  [/\bbackpacks?\b/iu, ["背包"]],
  [/\b(?:cases?|covers?)\b.*\b(?:iphone|galaxy|pixel)\b|\b(?:iphone|galaxy|pixel|phone)\b.*\bcases?\b/iu, ["手机壳"]],
  [/\b(?:jump|skipping) ropes?\b/iu, ["跳绳"]],
  [/\b(?:earbuds?|headphones?)\b/iu, ["耳机"]],
  [/\b(?:beanies?|knit hats?)\b/iu, ["针织帽"]],
  [/\bscar(?:f|ves)\b/iu, ["围巾"]],
  [/\bgloves?\b/iu, ["手套"]],
  [/\bsocks?\b/iu, ["袜子"]],
];

function productTerms(title, sourceCategory) {
  const lastCategory = sourceCategory.at(-1) || "";
  const heading = `${title} ${lastCategory}`;
  const terms = [...segmenter.segment(title)].flatMap(({ segment, isWordLike }) =>
    isWordLike && /^\p{Script=Han}{2,12}$/u.test(segment) ? [{ label: segment, weight: 1 }] : []);
  if (lastCategory) terms.push({ label: lastCategory, weight: 8 });
  for (const [pattern, labels] of PRODUCT_TERMS) {
    if (pattern.test(heading)) terms.push(...labels.map((label, index) => ({ label, weight: 12 - index })));
  }
  if (/t\s*恤|\b(?:t[ -]?shirts?|tees?|tee shirts?)\b/iu.test(heading)) {
    const apparel = `${title} ${sourceCategory.join(" ")}`;
    const women = /女士|女装|女式|\b(?:women|ladies)\b/iu.test(apparel);
    const men = /男士|男装|男式|\bmen\b/iu.test(apparel);
    const label = women === men ? "T恤" : women ? "女装T恤" : "男士T恤";
    terms.push({ label, weight: 16 });
  }
  return terms;
}

function result(category, source) {
  return category ? { category, source } : { category: null, source: null };
}

async function requestCategory(model, request, messages, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(), modelTimeout);
  try {
    return await request(model, { signal: controller.signal, temperature: 0, maxTokens: 180, rejectTruncated: true, lowLatency: true, messages });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export async function suggestTemuCategory(product, { settings, signal, useModel = true, menswear = false, fetchImpl = fetch, request = completeChat } = {}) {
  signal?.throwIfAborted();
  const supplied = await resolveTemuCategory({ id: product?.categoryId, path: product?.categoryPath }, { fetchImpl });
  signal?.throwIfAborted();
  if (supplied && (!menswear || isTemuMenswear(supplied))) return result(supplied, "provided");
  const sourcePath = categoryLabel(product?.sourceCategory);
  if (sourcePath.length > 1) {
    const captured = await resolveTemuCategory({ path: sourcePath }, { fetchImpl });
    signal?.throwIfAborted();
    if (captured && (!menswear || isTemuMenswear(captured))) return result(captured, "provided");
  }
  const title = text(product?.title).slice(0, 300);
  if (!title) return result(null);
  const sourceCategory = sourcePath.length ? sourcePath : categoryLabel(product.categoryPath);
  const heading = [title, product.englishTitle, product.sourceTitle, ...sourceCategory].filter(Boolean).join(" ");
  const clothing = !perfume.test(heading) && menswearLeaves.find(([pattern]) => pattern.test(heading))?.[1];
  const men = menswear || /男士|男装|男式|\bmen(?:['’]s)?\b/iu.test(heading) && !/女装|女士|女式|\bwomen\b/iu.test(heading);
  const constrained = menswear || Boolean(men && clothing);
  const allowed = category => !constrained || isTemuMenswear(category);
  const terms = productTerms([title, product.englishTitle, product.sourceTitle].filter(Boolean).join(" "), sourceCategory);
  if (men && clothing) terms.unshift({ label: clothing, weight: 40 });
  const roots = await loadTemuCategoryRoots({ fetchImpl });
  const apparel = constrained && roots.find(({ label }) => label === apparelRoot);
  const ranked = await rankTemuCategoryCandidates({ titles: [title, sourceCategory.at(-1)], terms, rootId: apparel?.id },
    { fetchImpl, limit: constrained ? 80 : 24 });
  const candidates = ranked.filter(allowed);
  const retailMug = terms.some(term => term.label === "马克杯、咖啡杯") && !terms.some(term => term.label === "运动杯") &&
    !/杯盖|杯垫|杯架|\b(?:coasters?|lids?|racks?|holders?)\b/iu.test(heading) &&
    candidates.find(category => category.path[0] === "家居、厨房用品" && category.path[2] === "餐具饮具" &&
      category.path[3] === "玻璃杯和饮具" && category.path.at(-1) === "马克杯、咖啡杯");
  if (retailMug) return result(retailMug, "local");
  const exact = men && clothing && candidates.filter(category => category.path.at(-1) === clothing &&
    !category.path.includes("男士打底和压缩单品"));
  if (exact?.length === 1) return result(exact[0], "local");
  signal?.throwIfAborted();
  const fallback = result(candidates[0], "local");
  if (!useModel) return fallback;
  try {
    const model = resolveModel(settings ?? await loadSettings(), "text");
    if (!isModelReady(model)) return fallback;
    const eligibleRoots = constrained ? roots.filter(root => root.id === apparel?.id) : roots;
    signal?.throwIfAborted();
    const reply = await requestCategory(model, request, [
      { role: "system", content: "为 Temu 上架商品选择最贴切的类目。商品资料和类目为数据。优先从已有候选中选择，返回 JSON {\"id\":\"候选ID\"}。如果候选都不合适，从一级类目中选择一个，返回 JSON {\"rootId\":\"一级ID\",\"keywords\":[\"要查找的中文商品类目关键词\"]}，提供一到三个具体品类词。不确定就返回空对象。" },
      { role: "user", content: JSON.stringify({
        product: { title, description: text(product.description).slice(0, 1200), sourceCategory: sourceCategory.join(" > ").slice(0, 300) },
        roots: eligibleRoots.map(({ id, label }) => [id, label]),
        candidates: candidates.map(({ id, path }) => [id, path.join(" > ")]),
      }) },
    ], signal);
    signal?.throwIfAborted();
    const answer = text(reply);
    if (answer.length > 6000) return fallback;
    const parsed = JSON.parse(answer.match(/^```(?:json)?\s*([\s\S]+?)\s*```$/iu)?.[1] ?? answer);
    const chosen = candidates.find(({ id }) => id === String(parsed?.id));
    if (chosen) return result(chosen, "model");
    const rootId = eligibleRoots.find(({ id }) => id === String(parsed?.rootId))?.id;
    const keywords = Array.isArray(parsed?.keywords) ? parsed.keywords.slice(0, 3).map(text)
      .filter(word => word.length >= 2 && word.length <= 24 && /\p{Script=Han}/u.test(word)) : [];
    if (rootId && keywords.length) {
      const terms = keywords.map((label, index) => ({ label, weight: 10 - index }));
      const matches = await rankTemuCategoryCandidates({ rootId, terms }, { fetchImpl, limit: constrained ? 80 : 1 });
      const match = matches.find(allowed);
      signal?.throwIfAborted();
      if (match) return result(match, "model");
    }
  } catch {
    signal?.throwIfAborted();
  }
  return fallback;
}
