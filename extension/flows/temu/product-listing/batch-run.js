import { acquireTemuReviewTab, finishTemuWorkerTab, recordTemuReviewTab, runListingWorkers } from "../listing-workers.js";
import { waitForTemu } from "../workflow-tab.js";
import { isTemuCategoryPage } from "./stage1.js";
import { isTemuDraftEditor, readTemuResumeCandidate } from "./tool-adapter.js";

export const TEMU_BATCH_LIMIT = 20;
const categoryPage = "https://agentseller.temu.com/goods/create/category";
const loadTimeout = 16000;

async function waitForProductTab(tabs, tabId, windowId, signal, resume) {
  const accepts = resume ? href => href === resume.href : isTemuCategoryPage;
  const before = await tabs.get(tabId);
  signal?.throwIfAborted();
  if (before?.id !== tabId || before.windowId !== windowId ||
      !accepts(before.url) && !accepts(before.pendingUrl)) {
    throw new Error("该商品标签已离开原 Temu 页面。");
  }
  const deadline = Date.now() + loadTimeout;
  do {
    signal?.throwIfAborted();
    const tab = await tabs.get(tabId);
    signal?.throwIfAborted();
    if (tab?.id !== tabId || tab.windowId !== windowId ||
        tab.pendingUrl && !accepts(tab.pendingUrl)) {
      throw new Error("该商品标签已切换，请检查 Temu 登录状态。");
    }
    if (tab.status === "complete" && !tab.pendingUrl) {
      if (accepts(tab.url)) return tab;
      throw new Error("未进入预期的 Temu 商品页，请检查登录状态。");
    }
    await waitForTemu(signal, 160);
  } while (Date.now() < deadline);
  throw new Error("Temu 商品页加载超时。");
}

/** Finds a unique, incomplete editor for each title in the current window. */
export async function findTemuBatchResumeTabs(products, windowId, signal, api = chrome) {
  const titleKey = value => value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const byTitle = new Map();
  const expectedProducts = products.map(({ input }) => ({
    title: input.title,
    sizes: input.sizes || input.temu?.sizes,
    skuCodes: (input.skus || []).map(row => String(row.sellerSku || row.sku || "").trim()),
  }));
  for (const tab of await api.tabs.query({ windowId, url: "https://agentseller.temu.com/goods/edit*" })) {
    signal?.throwIfAborted();
    if (tab.pendingUrl || !isTemuDraftEditor(tab.url)) continue;
    const candidate = await readTemuResumeCandidate({ tabId: tab.id, href: tab.url, expectedProducts, api, signal }).catch(() => null);
    if (!candidate?.ok) continue;
    const title = titleKey(candidate.title);
    byTitle.set(title, byTitle.has(title) ? null : {
      tabId: tab.id, href: tab.url, documentId: candidate.documentId,
      ...(candidate.skuCodes && { skuCodes: candidate.skuCodes }), ...(candidate.sizes && { sizes: candidate.sizes }),
    });
  }
  signal?.throwIfAborted();
  return products.map(product => byTitle.get(titleKey(product.input.title)) || null);
}

/**
 * Open a product tab only as a worker becomes available; resume tabs remain user-owned.
 * Each replay binds its own tab, including background tabs.
 */
export async function runTemuBatchPrefill({
  products, root, sourceTab, signal, api = globalThis.chrome, tabs = api.tabs, runProduct, onJob = () => {}, resumeTabs, concurrency = 3,
}) {
  if (!Array.isArray(products) || !products.length || products.length > TEMU_BATCH_LIMIT) {
    throw new Error(`一次可批量填写 1–${TEMU_BATCH_LIMIT} 件商品。`);
  }
  if (!Number.isInteger(sourceTab?.id) || !Number.isInteger(sourceTab.windowId) || typeof runProduct !== "function") {
    throw new Error("没有找到本次填表使用的 Chrome 窗口。");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) throw new RangeError("并发数须为 1 至 10。");
  signal?.throwIfAborted();
  const source = await tabs.get(sourceTab.id);
  if (source?.id !== sourceTab.id || source.windowId !== sourceTab.windowId) {
    throw new Error("本次填表使用的 Chrome 窗口已变化。");
  }
  if (resumeTabs) {
    const matched = resumeTabs.filter(Boolean);
    if (resumeTabs.length !== products.length || !matched.length ||
        matched.some(tab => !Number.isInteger(tab.tabId) || !isTemuDraftEditor(tab.href) || !tab.documentId) ||
        new Set(matched.map(tab => tab.tabId)).size !== matched.length ||
        new Set(matched.map(tab => new URL(tab.href).searchParams.get("productDraftId"))).size !== matched.length) {
      throw new Error("未找到和目录唯一匹配、尚未填写规格或上传图片的 Temu 商品标签。");
    }
  }

  const jobs = products.map(() => ({ status: "queued", tabId: null }));
  const ownedTabIds = new Set([source.id]);
  const update = (index, patch) => onJob(index, jobs[index] = { ...jobs[index], ...patch });
  const markError = (index, error) => signal?.aborted
    ? update(index, { status: "cancelled", message: "已停止。" })
    : update(index, { status: "needs-review", message: error?.message || "填表未完成，请查看商品标签。" });

  const batchRoot = root || crypto.randomUUID();
  await runListingWorkers(products.length, concurrency, async index => {
    const product = products[index];
    let ownedTab;
    try {
      signal?.throwIfAborted();
      const resume = resumeTabs?.[index];
      let tabId = resume?.tabId;
      if (resumeTabs && !resume) throw new Error("未找到唯一匹配、可安全续填的商品标签。");
      if (!resume) {
        update(index, { status: "opening" });
        const allocation = await acquireTemuReviewTab({
          root: batchRoot, folder: product.folder || String(index), signal, api,
          create: () => tabs.create({ url: categoryPage, windowId: source.windowId, active: false }),
          onWait: () => update(index, { status: "waiting-review-slot", message: "请核对并关闭一张已填表单，关闭后继续。" }),
        });
        if (allocation.existing) {
          const ref = allocation.existing;
          const completed = ref.status === "live" && ref.previousStatus === "ready-for-review";
          update(index, { tabId: ref.tabId, url: ref.url, documentId: ref.documentId,
            status: completed ? "completed" : "needs-review", message: "请在已有的商品标签核对。" });
          return;
        }
        const created = allocation.tab;
        if (!Number.isInteger(created?.id) || ownedTabIds.has(created.id)) throw new Error("Chrome 没有返回独立的商品标签。");
        ownedTabIds.add(created.id);
        ownedTab = { ...created, url: categoryPage };
        tabId = created.id;
      }
      update(index, { tabId });
      const tab = await waitForProductTab(tabs, tabId, source.windowId, signal, resume);
      update(index, { status: "running", message: "正在填写 Temu 商品表单…" });
      const receipt = await runProduct(product, {
        tab, index, signal, resume, onStep: ({ label }) => update(index, { message: label }),
      });
      if (!["ready-for-review", "needs-review", "cancelled"].includes(receipt?.status)) {
        throw new Error("未取得此商品的填表结果。");
      }
      update(index, {
        status: receipt.status === "ready-for-review" ? "completed" : receipt.status, receipt,
        message: receipt.status === "cancelled" ? "已停止。" :
          receipt.status === "needs-review" ? "请查看待核对项。" : "填写完成，可在商品标签页核对。",
      });
    } catch (error) {
      markError(index, error);
    } finally {
      if (ownedTab) {
        const job = jobs[index];
        const ref = await finishTemuWorkerTab(tabs, ownedTab, job.receipt?.status || job.status, job.receipt?.draftUrl);
        await recordTemuReviewTab({ ...ref, tabId: ownedTab.id }, job.receipt?.status || job.status, api);
        update(index, ref);
      }
    }
  });
  return jobs;
}
