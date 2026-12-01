import { loadPricingState, lookupProductQuote, rememberPricingVariants } from "./pricing/store.js";
import { rememberPodVariants } from "./campaigns/runtime.js";
import { sellerTermsForPod } from "./campaigns/costs.js";
import { prepareHostedShopeeInput } from "./shopee-input.js";
import { missingShopeeTerms } from "./seller-terms.js";
import { acquireTemuReviewTab, adoptHostedTemuReviewTabs, finishTemuWorkerTab, inspectHostedTemuReview, recordTemuReviewTab, runListingWorkers } from "../listing-workers.js";
import { shopeeProductListing } from "../../shopee/product-listing/definition.js";
import { runProductBatch } from "../../shopee/product-listing/sidepanel/batch-run.js";
import { validateProductDirectory, readProductImage, readSizeChartImage, directoryAttributeAdvice,
  prepareSizeChartInput, completeDirectorySizeChartInput } from "../../shopee/product-listing/sidepanel/product-directory.js";
import { createTemuListingToolCaller } from "../product-listing/tool-adapter.js";
import { replayTemuListing } from "../product-listing/listing.flow.mjs";
import { normalizeTemuListingInput, createTemuSuggestionFilter, suggestTemuFields } from "../product-listing/input.js";
import { isTemuMenswear, isTemuPodCategory, suggestTemuCategory } from "../product-listing/category-suggestion.js";
import { suggestTemuSizeChart } from "../product-listing/size-chart-suggestion.js";
import { isTemuCategoryPage } from "../product-listing/stage1.js";
import { waitForTemu } from "../workflow-tab.js";
import { hostedFs } from "./output.js";
import { hostedSession, isHostedLoginUrl } from "./sessions.js";

const categoryUrl = "https://agentseller.temu.com/goods/create/category";
const readImage = request => readProductImage({ ...request, send: args => hostedFs("readProductSizeChartChunk", args) });
const readChart = request => readSizeChartImage({ ...request, send: args => hostedFs("readProductSizeChartChunk", args) });

export async function findHostedShop(shopId) {
  return (await hostedSession("shopee", { shopId, create: false }))?.tab;
}

export async function readHostedShop(windowId, shopId) {
  const shop = await hostedSession("shopee", { windowId, shopId, create: false });
  return shop && { id: shop.id, name: shop.name };
}

function message(error) {
  return error?.message || "平台操作失败。";
}

export const isHostedMenswear = isTemuMenswear;

async function hostedCategory(input, settings, signal) {
  const { category } = await suggestTemuCategory(input, { settings, signal });
  if (!isTemuPodCategory(category)) throw new Error("未匹配到服装或杯具的 Temu 叶子类目，请核对资料中的 Temu 类目路径。");
  return category;
}

async function waitCategory(tabId, windowId, signal) {
  const end = Date.now() + 30000;
  do {
    signal.throwIfAborted();
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId !== windowId) break;
    if (tab.status === "complete" && !tab.pendingUrl) {
      if (isTemuCategoryPage(tab.url)) return tab;
      if (isHostedLoginUrl(tab.url, "temu")) {
        throw Object.assign(new Error("请登录 Temu，然后继续全托管。"), { code: "hosted-login",
          login: { platform: "temu", tabId, windowId, owned: true } });
      }
      if (tab.url && tab.url !== "about:blank") throw new Error("Temu 跳转到了其他页面，请核对该站点商品发布权限。");
    }
    await waitForTemu(signal, 240);
  } while (Date.now() < end);
  throw new Error("Temu 商品类目页尚未加载。");
}

async function fillTemu(products, root, rows, settings, signal, save, concurrency, withBrowserSlot) {
  const pricing = await loadPricingState();
  await adoptHostedTemuReviewTabs({ output: root, products: rows });
  let loginError;
  await hostedSession("temu", { signal });
  await runListingWorkers(products.length, concurrency, async index => {
    if (signal.aborted || loginError) return;
    const product = products[index];
    const row = rows[index];
    let tab;
    try {
      const allocation = await acquireTemuReviewTab({
        root, folder: product.folder, signal,
        create: async () => {
          const window = await chrome.windows.create({ url: categoryUrl, focused: false, type: "normal" });
          const [created] = window.tabs?.length ? window.tabs : await chrome.tabs.query({ windowId: window.id });
          return { ...created, url: categoryUrl };
        },
        onWait: async () => {
          row.temu = { status: "waiting-review-slot", issues: ["请先核对并关闭一张已填的 Temu 表单。"] };
          await save();
        },
      });
      if (allocation.existing) {
        const { status, previousStatus, ...ref } = allocation.existing;
        const complete = status === "live" && previousStatus === "ready-for-review";
        row.temu = { ...row.temu, ...ref, status: complete ? "ready-for-review" : "needs-review",
          issues: complete ? [] : [status === "live" ? "请在原标签核对已填写的表单。" : "原标签正在加载或被弹窗遮挡，请在原标签核对。"] };
        await save();
        return;
      }
      tab = allocation.tab;
      const windowId = tab.windowId;
      const run = async () => {
        let input = normalizeTemuListingInput(product.input, { root, folder: product.folder });
        const quote = lookupProductQuote(pricing, {...row,...product,sourceId:row.id});
        if (pricing.book && !quote) throw Error("该商品尚未关联核价表中的款式和站点。");
        if (quote) {
          input.sites = [quote.country + "站"];
          input.price = String(quote.listing);
          input.skus = input.skus.map(sku => ({...sku,price:input.price}));
        } else if (!input.sites.length) input.sites = ["美国站"];
        const category = await hostedCategory(input, settings, signal);
        input = { ...input, categoryPath: category.path, categoryId: category.id, uploadImages: true };
        const live = await waitCategory(tab.id, windowId, signal);
        row.temu = { status: "filling", tabId: live.id, windowId };
        await save();
        const paths = new Set([...input.mainImages, ...input.variantImages, ...input.detailImages, input.sizeChartImagePath]);
        const call = createTemuListingToolCaller({
          tabId: live.id, url: live.url, signal, confirmUpload: ({ paths: requested }) =>
            requested.length > 0 && requested.every(path => paths.has(path)),
        });
        const readReference = () => readImage({ root, folder: product.folder, path: input.mainImages[0], asset: "main", signal });
        const receipt = await replayTemuListing({
          tabId: live.id, input, call, signal,
          shouldSuggestField: createTemuSuggestionFilter(input, { useModel: true, visual: true }),
          suggestFields: (product, schema, { signal }) =>
            suggestTemuFields(product, schema, { signal, settings, readImage: readReference }),
          suggestSizeChart: (product, { sizes, signal }) =>
            suggestTemuSizeChart(product, { sizes, signal, settings, readImage: readReference }),
        });
        row.temu = { status: receipt.status, tabId: live.id, url: receipt.draftUrl,
          category: category.path.at(-1),
          issues: [...receipt.issues.map(issue => `${issue.label} · ${issue.message}`), ...receipt.missing.map(field => field.label)].slice(0, 30) };
      };
      if (withBrowserSlot) await withBrowserSlot(run, signal, 1);
      else await run();
    } catch (error) {
      row.temu = { status: signal.aborted ? "cancelled" : "needs-review", issues: [message(error)], tabId: tab?.id };
      if (error.code === "hosted-login") loginError ||= error;
    }
    if (tab) {
      if (loginError?.login?.tabId !== tab.id) {
        Object.assign(row.temu, await finishTemuWorkerTab(chrome.tabs, tab, row.temu.status, row.temu.url));
        if (row.temu.url) {
          const evidence = await inspectHostedTemuReview(row);
          if (evidence.documentId) row.temu.documentId = evidence.documentId;
        }
      }
      const fingerprint = await recordTemuReviewTab({ ...row.temu, tabId: tab.id, productSku: product.input.sku }, row.temu.status);
      if (fingerprint) row.temu.reviewFingerprint = fingerprint;
    }
    await save();
  });
  if (loginError) throw loginError;
}

export function runHostedPlatforms(jobs, run, slots = 3) {
  return Promise.allSettled(jobs.map(job => run(job, jobs.length === 1 ? slots : job.platform === "temu" ? 2 : 1)));
}

export async function listHostedProducts(path, rows, { config, settings, signal, save, platform, slots = 3, withBrowserSlot }) {
  const directory = validateProductDirectory(await hostedFs("loadProductDirectory", { path }));
  const matched = rows.flatMap(row => {
    const product = directory.products.find(entry => entry.folder === row.folder);
    if (!product) {
      row.state = "商品目录未通过验证";
      row.error = directory.issues.find(entry => entry.folder === row.folder)?.error;
      return [];
    }
    return [{ row, product }];
  });
  if (!matched.length) return;
  const products = matched.map(entry => entry.product);
  const selectedRows = matched.map(entry => entry.row);
  await rememberPricingVariants(matched.map(({product,row}) => ({...product,sourceId:row.id})));
  await rememberPodVariants(products);
  const fillShopee = async concurrency => {
    const eligible = matched.map(({ product, row }) => ({
      row, product: { ...product, input: prepareHostedShopeeInput(product.input, sellerTermsForPod(product.input)) },
    })).filter(({ product, row }) => {
      const missing = missingShopeeTerms(product.input);
      if (missing.length) row.shopee = { phase: "needs-review", issues: ["请补充商品资料中的" + missing.join("、")] };
      return !missing.length;
    });
    if (!eligible.length) return;
    const root = directory.root;
    const session = await hostedSession("shopee", { shopId: config.shopId, signal, keep: true });
    try {
      await runProductBatch({
        flow: shopeeProductListing, shopId: config.shopId, sourceTab: session.tab, releaseSource: session.release, mode: "create",
        products: eligible.map(({ product }) => product), concurrency: Math.min(concurrency, eligible.length), uploadApproved: true,
        signal, prepareInput: (product, signal) => prepareSizeChartInput(product, { root, signal, readImage: readChart }),
        completeChart: (product, requirements) => completeDirectorySizeChartInput(product, { ...requirements, root, readImage }),
        createAttributeAdvisor: (product, signal) => directoryAttributeAdvice(product, { root, signal, readImage }),
        onJob(index, event) {
          const row = eligible[index].row;
          row.shopee = { ...row.shopee, ...event };
          void save().catch(() => {});
        },
      });
    } finally { await session.release(); }
  };
  const jobs = (platform ? [platform] : ["shopee", "temu"]).map(platform => ({ platform }));
  const settled = await runHostedPlatforms(jobs, (job, quota) => {
    const workers = Math.min(quota, products.length);
    if (job.platform === "temu") return fillTemu(products, directory.root, selectedRows, settings, signal, save, workers, withBrowserSlot);
    return withBrowserSlot ? withBrowserSlot(() => fillShopee(workers), signal, workers) : fillShopee(workers);
  }, slots);
  for (const [index, { platform }] of jobs.entries()) {
    if (settled[index].status !== "rejected") continue;
    for (const row of selectedRows) if (!row[platform]?.receipt && row[platform]?.status !== "ready-for-review") {
      row[platform] = { ...row[platform], phase: "needs-review", status: "needs-review", issues: [message(settled[index].reason)] };
    }
  }
  await save();
  const login = settled.find(result => result.status === "rejected" && result.reason?.code === "hosted-login");
  if (login) throw login.reason;
}
