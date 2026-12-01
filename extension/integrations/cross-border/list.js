import { hostedSession, inspectHostedSellerPage, isHostedLoginUrl } from '../../flows/temu/hosted/sessions.js';
import { isTemuCategoryPage } from '../../flows/temu/product-listing/stage1.js';
import { createTemuListingToolCaller, isTemuDraftEditor } from '../../flows/temu/product-listing/tool-adapter.js';
import { replayTemuListing } from '../../flows/temu/product-listing/listing.flow.mjs';
import { createTemuVisibleAttributeSuggestions, normalizeTemuListingInput } from '../../flows/temu/product-listing/input.js';
import { runProductBatch } from '../../flows/shopee/product-listing/sidepanel/batch-run.js';
import { shopeeProductListing } from '../../flows/shopee/product-listing/definition.js';
import { materializeProduct } from './media.js';
import { submitTemuByReceipt } from './temu-submit.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';
import { countryName } from '../../flows/temu/hosted/pricing/store.js';

const SEMIHOST = 'https://agentseller.temu.com/goods/create/category';
const text = (value) => typeof value === 'string' ? value.trim() : '';

function currentTemuSite(sites = [], requested) {
  const available = sites.filter(site => !site.disabled && text(site.id));
  if (requested) {
    const matches = available.filter(({ id }) => countryName(id) === countryName(requested));
    return matches.length === 1 ? matches[0].id : undefined;
  }
  const selected = available.filter(site => site.selected === true);
  if (selected.length === 1) return selected[0].id;
  if (available.length === 1) return available[0].id;
}

async function confirmTemuPageShop(live, shopName, signal, api) {
  const deadline = Date.now() + 4_000;
  do {
    signal.throwIfAborted();
    const page = await api.tabs.get(live.id);
    if (page.url !== live.url || page.pendingUrl) return false;
    const [reply] = await api.scripting.executeScript({ target: { tabId: live.id, frameIds: [0] },
      func: inspectHostedSellerPage, args: ['temu', { identityOnly: true }] });
    if (reply?.result?.status === 'ready') return normalizeShopName(reply.result.name) === normalizeShopName(shopName);
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  return false;
}

async function waitTemuCategory(tabId, signal, tabs) {
  for (let i = 0; i < 90; i++) {
    signal.throwIfAborted();
    const tab = await tabs.get(tabId);
    if (isHostedLoginUrl(tab.url, 'temu')) throw Object.assign(Error('请先登录 Temu 卖家中心。'), { code: 'login-required' });
    if (!tab.pendingUrl && isTemuCategoryPage(tab.url) && tab.status === 'complete') return tab;
    if (!tab.pendingUrl && tab.url && tab.url !== 'about:blank' && !isTemuCategoryPage(tab.url))
      throw Error('Temu 页面离开了商品类目选择。');
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw Error('Temu 类目选择页未就绪。');
}

function listingResult(params, extra) {
  return { ...extra, data: { platform: params.platform, mode: params.mode,
    shopId: params.shopId, shopName: params.shopName, site: params.site,
    sourceProductId: params.sourceProductId, title: params.product.title, sku: params.product.sku, ...extra.data } };
}

export async function listTemu(params, staged, { signal }, {
  api = globalThis.chrome, openSession = hostedSession, createCaller = createTemuListingToolCaller,
  replay = replayTemuListing, submit = submitTemuByReceipt,
} = {}) {
  const fillOnly = params.mode === 'fill';
  const { product, root, folder, approvedPaths, assetPaths } = staged;
  const materialNames = new Map();
  if (params.temuMaterialNames !== undefined) {
    if (!fillOnly || !Array.isArray(params.temuMaterialNames) || !assetPaths ||
        params.temuMaterialNames.length < 1 || params.temuMaterialNames.length > 24) {
      return { status: 'needs_review', message: 'Temu 已有素材的关联资料无效。', data: { preflight: true } };
    }
    for (const entry of params.temuMaterialNames) {
      const path = assetPaths.get(entry?.source);
      const name = entry?.name;
      if (!path || !approvedPaths.has(path) || materialNames.has(path) || typeof name !== 'string' ||
          !/^[\w-]{1,100}$/u.test(name) || [...materialNames.values()].includes(name)) {
        return { status: 'needs_review', message: 'Temu 已有素材无法与本次商品一一对应。', data: { preflight: true } };
      }
      materialNames.set(path, name);
    }
  }
  const attributesOnly = params.resumeMode === 'attributes-only';
  const reviewOnly = fillOnly && params.resumeMode === 'fill-review';
  const galleries = params.resumeGalleries;
  const trustedGalleries = Array.isArray(galleries) && galleries.length > 0 && galleries.length <= 20 &&
    galleries.every(row => text(row?.variant) && Number.isInteger(row.count) && row.count >= 3 && row.count <= 10) &&
    new Set(galleries.map(row => text(row.variant))).size === galleries.length;
  if (params.resumeMode && (!(attributesOnly || reviewOnly) || !params.resumeDraftUrl || !trustedGalleries)) {
    return { status: 'needs_review', message: '续填所需的草稿和规格图回读资料不完整。', data: { preflight: true } };
  }
  // Dispatch uses country codes while Temu requires the exact display label.
  let siteLabel = text(params.site).toUpperCase() === 'US' ? '美国站' : params.site;
  const input = normalizeTemuListingInput({
    ...product, temu: { ...product.temu, sites: [siteLabel], uploadImages: true },
  }, { root, folder });
  if (!input.categoryPath.length) return { status: 'needs_review', message: 'Temu 需要商品类目的完整路径。', data: { preflight: true } };
  if (!attributesOnly && !input.mainImages.length) {
    return { status: 'needs_review', message: 'Temu 需要可读取的商品主图。', data: { preflight: true } };
  }
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return { status: 'needs_review', message: '插件还未获 Temu 站点权限。', data: { preflight: true } };
  const session = await openSession('temu', { signal, keep: true });
  const shopName = normalizeShopName(session.name);
  if (!isVerifiedTemuShop(shopName) || (params.shopName && shopName !== normalizeShopName(params.shopName))) {
    await session.release();
    return { status: 'needs_review', message: '已登录 Temu 店铺与任务指定的店铺不同。', data: { preflight: true } };
  }
  let tab;
  let keep = fillOnly;
  const currentScope = params.useCurrentShop === true ? { shopName, site: params.site } : {};
  const scoped = result => ({ ...result, data: { ...currentScope, ...result.data } });
  try {
    let live;
    let resume;
    if (params.resumeDraftUrl) {
      const href = params.resumeDraftUrl;
      if ((params.mode !== 'draft' && !reviewOnly) || !params.sourceProductId || !isTemuDraftEditor(href)) {
        return { status: 'needs_review', message: '待续填草稿的来源未通过核对。', data: { preflight: true } };
      }
      const candidates = (await api.tabs.query({ windowId: session.tab.windowId })).filter(candidate =>
        candidate.url === href && (!candidate.pendingUrl || candidate.pendingUrl === href));
      if (candidates.length !== 1) {
        return { status: 'needs_review', message: '当前店铺窗口中没有唯一的待续填草稿页。', data: { preflight: true, draftUrl: href } };
      }
      [live] = candidates;
      keep = true;
      resume = { href, title: input.title, site: siteLabel, categoryPath: input.categoryPath,
        ...(attributesOnly && { attributesOnly, galleries }),
        ...(reviewOnly && { reviewOnly, galleries }),
      };
    } else {
      tab = await api.tabs.create({ url: SEMIHOST, active: false, windowId: session.tab.windowId });
      live = await waitTemuCategory(tab.id, signal, api.tabs);
    }
    if (params.useCurrentShop === true && !await confirmTemuPageShop(live, shopName, signal, api))
      return scoped({ status: 'needs_review', message: '无法核实 Temu 表单与当前登录店铺一致。', data: { preflight: true } });
    input.uploadImages = !attributesOnly;
    const call = createCaller({ tabId: live.id, url: live.url, signal, resume, api, materialNames,
      confirmUpload: ({ paths }) => !attributesOnly && paths.length > 0 && paths.every(path => approvedPaths.has(path)),
    });
    if (params.useCurrentShop === true) {
      const options = await call('temu_sites', { tabId: live.id });
      siteLabel = options?.ok && currentTemuSite(options.sites, siteLabel);
      if (!siteLabel) return scoped({ status: 'needs_review', message: params.site
        ? '指定经营站点与当前店铺可选站点不匹配。'
        : '当前店铺的经营站点无法唯一核实，请在 Bot 指定站点。',
        data: { preflight: true } });
      input.sites = [siteLabel];
      currentScope.site = params.site || siteLabel;
    }
    const filled = await replay({ tabId: live.id, input, call, signal, resume, selectAllSizesWhenMissing: false,
      ...createTemuVisibleAttributeSuggestions(input),
    });
    if (attributesOnly) {
      return { status: 'needs_review', message: filled.status === 'attributes-filled'
        ? '已补填并核对已知商品属性，请在原草稿核对剩余刊登资料。'
        : '已尝试补填已知商品属性，请按回读结果核对原草稿。',
      data: { phase: 'attributes_review', preflight: true, draftUrl: resume.href,
        filledAttributes: filled.items?.filter(item => /^productProperties\[\d+\]$/u.test(item.key) &&
          ['filled', 'verified', 'unchanged'].includes(item.status)).map(item => item.label).slice(0, 30),
        issues: filled.issues?.slice(0, 20), missing: filled.missing?.slice(0, 20) } };
    }
    const ready = filled.status === 'ready-for-review' && filled.verificationComplete && isTemuDraftEditor(filled.draftUrl);
    const formReadback = {
      draftUrl: filled.draftUrl, verificationComplete: filled.verificationComplete === true,
      verifiedSkuCount: filled.verifiedSkuCount,
      issues: filled.issues?.slice(0, 20), missing: filled.missing?.slice(0, 20),
    };
    if (!ready) {
      keep ||= Boolean(filled.draftUrl);
      return scoped({ status: 'needs_review', message: 'Temu 商品表单尚未完整回读。', data: {
        phase: 'form_review', preflight: true, ...formReadback,
      } });
    }
    const editor = await call("temu_editor_state", { tabId: live.id });
    const sameTitle = value => text(value).normalize("NFKC").replace(/\s+/gu, " ");
    const named = editor.fields?.filter(field => field.key === "productName") || [];
    if (!editor.ok || named.length !== 1 || sameTitle(named[0].value) !== sameTitle(input.title)) {
      keep = true;
      return scoped({ status: 'needs_review', message: 'Temu 未能核实该商品名称。', data: {
        phase: 'form_review', preflight: true, ...formReadback, verificationComplete: false,
      } });
    }
    if (fillOnly) {
      return scoped({ status: 'completed', message: 'Temu 商品表单已填好，已保留页面供核对。',
        data: { phase: 'form_ready', ...formReadback } });
    }
    const result = await submit({
      tabId: live.id, href: filled.draftUrl, shopName: session.name, mode: params.mode, signal,
    });
    keep = result.status !== 'completed';
    return scoped({ ...result, data: { ...result.data, draftUrl: filled.draftUrl } });
  } finally {
    if (tab?.id != null && !keep) await api.tabs.remove(tab.id).catch(() => {});
    await session.release();
  }
}

function shopeeVariant(product, defaults) {
  if (product.variant) return product.variant;
  const groups = product.variantGroups || [];
  const rows = product.skus || [];
  if (!groups.length || !rows.length || rows.length > 30) return undefined;
  const name = groups.map(group => group.name).join(' / ');
  if (name.length > 14) return undefined;
  const axes = groups.map(group => new Map(group.options.map(item =>
    typeof item === 'string' ? [item, {}] : [item.value, item])));
  const usedValues = groups.map(() => new Set());
  // The existing Shopee editor writes one variation axis. Keep one exact row per
  // supplied SKU, including its color image, without inventing combinations.
  const options = rows.map(row => {
    const values = groups.map(group => row.options?.[group.name]);
    if (values.some((value, i) => !axes[i].has(value))) return null;
    const option = values.join(' / ');
    const sku = text(row.sellerSku || row.sku);
    if (!sku || option.length > 30) return null;
    values.forEach((value, i) => usedValues[i].add(value));
    const groupImage = values.map((value, i) => axes[i].get(value).imagePath).find(Boolean);
    return { option, sku, price: row.price ?? defaults.price, quantity: row.quantity ?? defaults.quantity,
      imagePath: row.imagePath || groupImage };
  });
  if (options.some(item => !item) || axes.some((axis, i) => axis.size !== usedValues[i].size) ||
      new Set(options.map(item => item.option)).size !== options.length ||
      new Set(options.map(item => item.sku)).size !== options.length) return undefined;
  if (groups.length === 1) {
    const byLabel = new Map(options.map(option => [option.option, option]));
    return { name, options: [...axes[0].keys()].map(label => byLabel.get(label)) };
  }
  return { name, options };
}

function shopeeInput(product) {
  const data = product.shopee && typeof product.shopee === 'object' ? product.shopee : {};
  const read = key => data[key] ?? product[key];
  const sales = { price: read('price'), quantity: read('quantity') };
  const imagePath = product.imagePath || product.mainImages[0];
  const colorImages = (product.variantGroups || []).flatMap(group => group.options.map(option => option.imagePath));
  return {
    title: product.title, description: read('description'),
    category: read('category') || product.categoryPath?.join(' > '),
    sku: read('sku'), ...sales,
    weight: read('weight') ?? (product.weightG == null ? undefined : Number(product.weightG) / 1000),
    width: read('width') ?? product.widthCm, length: read('length') ?? product.lengthCm,
    height: read('height') ?? product.heightCm, shipDays: read('shipDays'),
    attributes: read('attributes'), sizeChart: read('sizeChart'),
    sizeChartImagePath: product.sizeChartImagePath,
    imagePath,
    galleryImages: [...new Set([...colorImages, ...product.sharedGalleryImages, ...product.mainImages,
      ...product.galleryImages, ...product.detailImages])].filter(path => path && path !== imagePath).slice(0, 8),
    variant: shopeeVariant(product, sales),
  };
}

export async function listShopee(params, staged, { signal }, { openSession = hostedSession, batch = runProductBatch } = {}) {
  const input = { ...shopeeInput(staged.product), publishSite: params.site };
  if (!input.imagePath || !input.description || !text(String(input.sku || '')) ||
      !input.sizeChart && input.sizeChartImagePath || staged.product.variantGroups?.length && !input.variant)
    return { status: 'needs_review', message: '请补充可核对的主图、描述、货号及 Shopee 专属规格或尺码表。', data: { preflight: true } };
  const sales = input.variant ? input.variant.options || [input.variant] : [input];
  if (!(Number(input.weight) > 0) ||
      sales.some(row => !(Number(row.price) > 0) || !/^\d+$/u.test(String(row.quantity))))
    return { status: 'needs_review', message: '请补充 Shopee 售价、库存及包裹重量。', data: { preflight: true } };
  if (input.variant) {
    const options = input.variant.options || [input.variant];
    if (options.some(option => option.imagePath && !staged.approvedPaths.has(option.imagePath)))
      return { status: 'needs_review', message: 'Shopee 规格中有未授权的图片。' };
  }
  if (globalThis.chrome?.permissions && !await chrome.permissions.contains({ origins: ['https://seller.shopee.cn/*'] }))
    return { status: 'needs_review', message: '插件还未获 Shopee 站点权限。', data: { preflight: true } };
  const shopId = String(params.shopId);
  const session = await openSession('shopee', { shopId, signal, keep: true });
  let job;
  try {
    if (params.shopName && session.name !== params.shopName)
      return { status: 'needs_review', message: '已登录 Shopee 店铺与任务指定店铺不同。', data: { preflight: true } };
    await batch({
      flow: shopeeProductListing, shopId,
      sourceTab: session.tab, mode: params.mode === 'publish' ? 'publish' : 'create',
      products: [{ input }], uploadApproved: true, signal, concurrency: 1,
      onJob: (_index, event) => { if (event.receipt) job = event; },
    });
    signal.throwIfAborted();
    const receipt = job?.receipt;
    const phase = receipt?.status;
    const success = params.mode === 'publish'
      ? ['published', 'skipped'].includes(phase) && receipt?.shopItemId
      : ['created', 'skipped'].includes(phase) && receipt?.globalItemId;
    return {
      status: success ? 'completed' : phase === 'submission-unknown' ? 'submission_unknown' : 'needs_review',
      ...(success && { receipt: { globalItemId: receipt.globalItemId, shopItemId: receipt.shopItemId } }),
      ...(typeof receipt?.details === 'string' && { message: receipt.details.slice(0, 300) }),
      data: { phase, productId: receipt?.globalItemId, url: job?.url, code: receipt?.code, issues: receipt?.requiredIssues?.slice(0, 20) },
    };
  } finally { await session.release(); }
}

export async function executeListing(params, context, { materialize = materializeProduct, temu = listTemu, shopee = listShopee } = {}) {
  const { approved, signal } = context;
  if (approved !== true) throw Error('该刊登任务没有对应的 Bot 确认。');
  const validMode = ['publish', 'draft'].includes(params?.mode) ||
    params?.mode === 'fill' && params.platform === 'temu' &&
    (!params.resumeMode && !params.resumeDraftUrl ||
      params.resumeMode === 'fill-review' && isTemuDraftEditor(params.resumeDraftUrl));
  if (!params || !['temu', 'shopee'].includes(params.platform) || !validMode || !text(params.product?.title))
    throw Error('刊登资料无效。');
  const currentTemu = params.platform === 'temu' && params.useCurrentShop === true &&
    !params.resumeMode && !params.resumeDraftUrl &&
    (params.shopName === undefined || text(params.shopName)) && (params.site === undefined || text(params.site));
  if (params.platform === 'temu' && !currentTemu && (!text(params.shopName) || !text(params.site)))
    throw Error('Temu 需要准确的店铺名称及经营站点。');
  if (params.platform === 'shopee' && (!/^\d{1,24}$/u.test(params.shopId || '') ||
      params.mode === 'publish' && !/^[A-Z]{2}$/u.test(params.site || '')))
    throw Error('Shopee 需要明确的店铺编号，发布任务还需两位站点代码。');
  let staged;
  try {
    staged = params.platform === 'temu' && params.resumeMode === 'attributes-only'
      ? { product: params.product, approvedPaths: new Set() }
      : await materialize(params.product, context);
  } catch (error) {
    signal.throwIfAborted();
    return listingResult(params, { status: 'needs_review', message: error.message, data: { preflight: true } });
  }
  try {
    signal.throwIfAborted();
    const run = params.platform === 'temu' ? temu : shopee;
    return listingResult(params, await run(params, staged, context));
  } catch (error) {
    if (error.code === 'hosted-login' || error.code === 'login-required')
      return listingResult(params, { status: 'needs_review', message: '请先登录对应的卖家中心。', data: { code: 'login-required', preflight: true } });
    throw error;
  } finally { await staged.release?.().catch(() => {}); }
}
