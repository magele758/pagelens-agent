import { normalizeTemuEnglishTitlePunctuation } from '../../flows/temu/product-listing/english-title.js';
import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { createTemuListingToolCaller, isCanonicalTemuDraftEditor, isTemuDraftEditor, readTemuResumeCandidate } from '../../flows/temu/product-listing/tool-adapter.js';
import { replayTemuListing } from '../../flows/temu/product-listing/listing.flow.mjs';
import { createTemuVisibleAttributeSuggestions, normalizeTemuListingInput } from '../../flows/temu/product-listing/input.js';
import { runProductBatch } from '../../flows/shopee/product-listing/sidepanel/batch-run.js';
import { shopeeProductListing } from '../../flows/shopee/product-listing/definition.js';
import { materializeProduct } from './media.js';
import { submitTemuByReceipt } from './temu-submit.js';
import { createdTemuProductScope } from './temu-created-product.js';
import { confirmTemuPageShop, isVerifiedTemuShop, normalizeShopName, temuCategoryUrl, waitTemuCategory } from './temu-shop.js';
import { countryName } from '../../flows/temu/hosted/pricing/store.js';
import { cnyCents, validMinimumCny } from './minimum-cny.js';
import { pricingShopScope } from './shop-pricing.js';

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

async function readOpenedTemuDraft(tab, href, windowId, signal, api) {
  const deadline = Date.now() + 20_000;
  do {
    signal?.throwIfAborted();
    const current = await api.tabs.get(tab.id).catch(() => null);
    if (!current || current.windowId !== windowId ||
        (current.pendingUrl && current.pendingUrl !== href) ||
        (current.url && current.url !== 'about:blank' && current.url !== href)) return null;
    if (current.url === href && !current.pendingUrl && current.status === 'complete') return current;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  return null;
}

async function openWorkbookDraftTabs(href, api) {
  const draftId = new URL(href).searchParams.get('productDraftId');
  const sameDraft = value => isTemuDraftEditor(value) && new URL(value).searchParams.get('productDraftId') === draftId;
  return (await api.tabs.query({ url: 'https://agentseller.temu.com/goods/edit*' })).filter(tab =>
    Boolean(tab.incognito) === Number.isInteger(api.privateWindowId) && Number.isInteger(tab.id) && Number.isInteger(tab.windowId) &&
    (sameDraft(tab.url) || sameDraft(tab.pendingUrl)));
}

async function locateOpenWorkbookDraft({ href, input, site, pricingShop, signal, api }) {
  const open = await openWorkbookDraftTabs(href, api);
  if (!open.length) return { };
  if (open.length !== 1) return { blocked: '当前 Chrome 中打开了多个同一草稿的页面，请只保留原草稿页。' };
  const [tab] = open;
  const mismatch = { blocked: '已打开的页面不是任务指定的原草稿，或店铺、站点及商品资料未通过核对。' };
  if (tab.url !== href || tab.pendingUrl || tab.discarded ||
      !await confirmTemuPageShop(tab, pricingShop.shopName, signal, api, { mallId: pricingShop.mallId })) return mismatch;
  const proof = await readTemuResumeCandidate({ tabId: tab.id, href, expectedWindowId: tab.windowId,
    categoryPath: input.categoryPath, expectedSite: site, publishExisting: true,
    expectedProducts: [{ title: input.title, skuCodes: input.skus.map(row => row.sellerSku) }], signal, api });
  return proof.ok ? { preferred: { tab, documentId: proof.documentId } } : mismatch;
}

function listingResult(params, extra) {
  return { ...extra, data: { platform: params.platform, mode: params.mode,
    shopId: params.shopId, shopName: params.shopName, site: params.site,
    sourceProductId: params.sourceProductId, title: params.product.title, sku: params.product.sku, ...extra.data } };
}

export async function listTemu(params, staged, context, {
  api = globalThis.chrome, openSession = hostedSession, createCaller = createTemuListingToolCaller,
  replay = replayTemuListing, submit = submitTemuByReceipt,
} = {}) {
  const { signal } = context;
  const fillOnly = params.mode === 'fill';
  const minimum = params.minimumCny === undefined ? null : cnyCents(params.minimumCny);
  const pricingShop = pricingShopScope(params.pricingShop);
  if (params.pricingShop !== undefined && (!pricingShop || params.mode !== 'publish' || minimum === null ||
      pricingShop.mallId !== params.shopId || pricingShop.shopName !== normalizeShopName(params.shopName) ||
      !text(params.site) || !context.validateTemuSession))
    return { status: 'needs_review', message: '无法核实本轮刊登的 Temu 店铺、站点和申报底价。', data: { preflight: true } };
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
  const publishExisting = params.resumeMode === 'publish-existing';
  const titleRecovery = params.resumeAfterTitleValidation === true;
  const packageRecovery = params.resumePendingPackageConfirmation === true;
  if (params.resumePendingPackageConfirmation !== undefined && (!packageRecovery || !publishExisting || titleRecovery))
    return { status: 'needs_review', message: '缺少已签发的 Temu 原草稿包装提示续办范围。', data: { preflight: true } };
  if (params.resumeAfterTitleValidation !== undefined && (!titleRecovery || !publishExisting))
    return { status: 'needs_review', message: '缺少已签发的 Temu 英文标题续办范围。', data: { preflight: true } };
  const galleries = params.resumeGalleries;
  const trustedGalleries = Array.isArray(galleries) && galleries.length > 0 && galleries.length <= 20 &&
    galleries.every(row => text(row?.variant) && Number.isInteger(row.count) && row.count >= 3 && row.count <= 10) &&
    new Set(galleries.map(row => text(row.variant))).size === galleries.length;
  if (publishExisting && (params.mode !== 'publish' || params.browserDraft !== true || params.useCurrentShop !== true ||
      params.workbookListing?.identityType !== 'style' || !pricingShop?.browserRegistered ||
      !/^[1-9]\d{0,23}$/u.test(params.sourceProductId || '') || !isCanonicalTemuDraftEditor(params.resumeDraftUrl)))
    return { status: 'needs_review', message: '本次发布未能核实原 Temu 草稿及其店铺。', data: { preflight: true } };
  if (params.resumeMode && !publishExisting && (!(attributesOnly || reviewOnly) || !params.resumeDraftUrl || !trustedGalleries)) {
    return { status: 'needs_review', message: '续填所需的草稿和规格图回读资料不完整。', data: { preflight: true } };
  }
  // Dispatch uses country codes while Temu requires the exact display label.
  let siteLabel = text(params.site).toUpperCase() === 'US' ? '美国站' : params.site;
  if (publishExisting && !/(?:站|地区)$/u.test(siteLabel)) siteLabel = countryName(siteLabel) + '站';
  const input = normalizeTemuListingInput({
    ...product, temu: { ...product.temu, sites: [siteLabel], uploadImages: true },
  }, { root, folder });
  if (titleRecovery && !input.englishTitle)
    return { status: 'needs_review', message: '原始商品缺少已确认的英文标题。', data: { preflight: true } };
  if (minimum !== null) {
    const rows = input.skus.length ? input.skus : [input];
    if (rows.some(row => (cnyCents(row.price ?? input.price) ?? 0) < minimum))
      return { status: 'needs_review', message: `每个 Temu SKU 都需要不低于 ¥${params.minimumCny} 的人民币申报价。`,
        data: { preflight: true, minimumCny: params.minimumCny } };
  }
  if (!input.categoryPath.length) return { status: 'needs_review', message: 'Temu 需要商品类目的完整路径。', data: { preflight: true } };
  if (!attributesOnly && !packageRecovery && !input.mainImages.length) {
    return { status: 'needs_review', message: 'Temu 需要可读取的商品主图。', data: { preflight: true } };
  }
  const makeCreatedScope = href => {
    if (!pricingShop || !params.browserDraft || input.skus.length !== 1) return;
    const [sku] = input.skus;
    return createdTemuProductScope({ href, shopName: pricingShop.shopName, expectedMallId: pricingShop.mallId,
      title: input.title, sellerSku: sku.sellerSku, site: siteLabel,
      price: sku.price ?? input.price, quantity: sku.quantity ?? input.quantity, minimumCny: params.minimumCny });
  };
  const resumeReceiptScope = publishExisting ? makeCreatedScope(params.resumeDraftUrl) : undefined;
  if (publishExisting && !resumeReceiptScope)
    return { status: 'needs_review', message: '原草稿缺少唯一商品货号或可核对的人民币报价和库存。',
      data: { phase: 'form_review', preflight: true, draftUrl: params.resumeDraftUrl } };
  const makePackageApproval = () => {
    if (!params.browserDraft || !pricingShop || input.skus.length !== 1 || minimum === null) return;
    const [sku] = input.skus;
    const options = Object.entries(sku.options || {});
    const sides = ['lengthCm', 'widthCm', 'heightCm'].map(key => Number(sku[key] ?? input[key]));
    const quantity = Number(sku.quantity ?? input.quantity);
    const price = cnyCents(sku.price ?? input.price);
    const englishTitle = normalizeTemuEnglishTitlePunctuation(input.englishTitle);
    if (options.length !== 1 || !['容量', 'capacity'].includes(options[0][0].toLowerCase()) ||
        !englishTitle || !sku.sellerSku || !Number.isSafeInteger(quantity) || quantity < 1 ||
        price === null || price < minimum || !sides.every(side => Number.isFinite(side) && side > 0 && side === sides[0])) return;
    return { title: input.title, englishTitle, site: siteLabel, sku: sku.sellerSku,
      option: options[0][1], price: price / 100, quantity, sideCm: sides[0] };
  };
  if (packageRecovery && !makePackageApproval()) {
    return { status: 'needs_review', message: '原草稿缺少已确认的等边包装、规格、申报价或库存。', data: { preflight: true } };
  }
  if (!await api.permissions.contains({ origins: ['https://agentseller.temu.com/*'] }))
    return { status: 'needs_review', message: '插件还未获 Temu 站点权限。', data: { preflight: true } };
  let preferredDraft;
  if (publishExisting && !titleRecovery && !packageRecovery) {
    const located = await locateOpenWorkbookDraft({ href: params.resumeDraftUrl, input, site: siteLabel, pricingShop, signal, api });
    if (located.blocked) return { status: 'needs_review', message: located.blocked,
      data: { preflight: true, draftUrl: params.resumeDraftUrl } };
    preferredDraft = located.preferred;
  }
  let session;
  try {
    const sessionContext = pricingShop ? { ...context, pricingShop } : context;
    const verifiedBrowserShop = pricingShop?.browserRegistered === true;
    session = await openTemuTaskSession(openSession, { signal, keep: true, chromeApi: api,
      ...(verifiedBrowserShop && { fresh: true, keepLoginTab: false }),
      ...(preferredDraft && { windowId: preferredDraft.tab.windowId }) },
      titleRecovery || packageRecovery || preferredDraft || verifiedBrowserShop
        ? { ...sessionContext, recoverAuthorizedTemuLogin: undefined } : sessionContext);
  } catch (error) {
    if (!pricingShop || !['temu-login-account', 'hosted-login', 'login-required'].includes(error.code)) throw error;
    return { status: 'needs_review', message: '当前浏览器的 Temu 登录店铺无法与核价店铺匹配。', data: { preflight: true } };
  }
  const shopName = normalizeShopName(session.name);
  if (!isVerifiedTemuShop(shopName) || (params.shopName && shopName !== normalizeShopName(params.shopName)) ||
      preferredDraft && session.tab?.windowId !== preferredDraft.tab.windowId) {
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
      if ((params.mode !== 'draft' && !reviewOnly && !publishExisting) || !params.sourceProductId || !isTemuDraftEditor(href)) {
        return { status: 'needs_review', message: '待续填草稿的来源未通过核对。', data: { preflight: true } };
      }
      const windowId = session.tab.windowId;
      const open = publishExisting ? await openWorkbookDraftTabs(href, api) : await api.tabs.query({ windowId });
      if (publishExisting && open.length > 1)
        return scoped({ status: 'needs_review', message: '当前 Chrome 中打开了多个同一草稿的页面，请只保留原草稿页。',
          data: { phase: 'form_review', preflight: true, draftUrl: href } });
      const candidates = open.filter(candidate => candidate.windowId === windowId &&
        (candidate.url === href || candidate.pendingUrl === href));
      if (preferredDraft) {
        live = candidates.find(candidate => candidate.id === preferredDraft.tab.id && candidate.url === href && !candidate.pendingUrl);
      } else if (candidates.length === 1 && candidates[0].url === href &&
          (!candidates[0].pendingUrl || candidates[0].pendingUrl === href)) {
        [live] = candidates;
      } else if (open.length === 0 && publishExisting && !titleRecovery && !packageRecovery &&
          Number.isInteger(windowId)) {
        // The original approved draft can be reopened, never recreated. Recovery modes need their live original dialog.
        tab = await api.tabs.create({ url: href, windowId, active: false });
        live = await readOpenedTemuDraft(tab, href, windowId, signal, api);
      }
      if (!live) {
        return { status: 'needs_review', message: '当前店铺窗口中没有唯一的待续填草稿页。', data: { preflight: true, draftUrl: href } };
      }
      keep = true;
      resume = { href, windowId, title: input.title, site: siteLabel, categoryPath: input.categoryPath,
        ...(preferredDraft && { documentId: preferredDraft.documentId }),
        ...(attributesOnly && { attributesOnly, galleries }),
        ...(reviewOnly && { reviewOnly, galleries }),
        ...(publishExisting && { publishExisting, skuCodes: input.skus.map(row => row.sellerSku) }),
        ...(titleRecovery && { titleRecovery: { mallId: pricingShop.mallId, approvedTitle: input.englishTitle } }),
      };
    } else {
      tab = await api.tabs.create({ url: temuCategoryUrl, active: false, windowId: session.tab.windowId });
      live = await waitTemuCategory(tab.id, signal, api.tabs);
    }
    if ((params.useCurrentShop === true || pricingShop) &&
        !await confirmTemuPageShop(live, shopName, signal, api, { mallId: pricingShop?.mallId }))
      return scoped({ status: 'needs_review', message: '无法核实 Temu 表单与当前登录店铺一致。', data: { preflight: true } });
    if (packageRecovery) {
      const packageApproval = makePackageApproval();
      const result = await submit({
        tabId: live.id, href: resume.href, shopName: session.name, mode: params.mode, signal,
        expectedSkuCount: 1, expectedMallId: pricingShop.mallId, minimumCny: params.minimumCny,
        packageApproval, resumePendingPackageConfirmation: true, createdScope: resumeReceiptScope,
      });
      return scoped({ ...result, data: { ...result.data, draftUrl: resume.href, minimumCny: params.minimumCny,
        ...(result.data?.pendingPackageConfirmationRecovery === true && {
          lowestCny: packageApproval.price, verifiedSkuCount: 1, verifiedQuantity: packageApproval.quantity,
        }),
        ...(result.status === 'completed' && { pricingShop }),
      } });
    }
    input.uploadImages = !attributesOnly;
    const workbookBrowserPublish = params.browserDraft === true && Boolean(pricingShop && params.sourceProductId);
    const workbookParcelOptions = workbookBrowserPublish && input.skus.length === 1
      ? Object.values(input.skus[0].options || {}) : undefined;
    const onlySku = workbookParcelOptions?.length === 1 && input.skus[0];
    const workbookStock = onlySku && onlySku.options?.容量 ? { sellerSku: onlySku.sellerSku, variation: onlySku.options.容量,
      quantity: onlySku.quantity ?? input.quantity } : undefined;
    const call = createCaller({ tabId: live.id, url: live.url, signal, resume, api, materialNames, workbookParcelOptions, workbookStock,
      uploadIndividually: workbookBrowserPublish, verifyStockSite: workbookBrowserPublish,
      confirmUpload: ({ paths }) => !attributesOnly && paths.length > 0 && paths.every(path => approvedPaths.has(path)),
    });
    if (!resume && (params.useCurrentShop === true || pricingShop)) {
      const options = await call('temu_sites', { tabId: live.id });
      siteLabel = options?.ok && currentTemuSite(options.sites, siteLabel);
      if (!siteLabel) return scoped({ status: 'needs_review', message: params.site
        ? '指定经营站点与当前店铺可选站点不匹配。'
        : '当前店铺的经营站点无法唯一核实，请在 Bot 指定站点。',
        data: { preflight: true } });
      input.sites = [siteLabel];
      currentScope.site = params.site || siteLabel;
    }
    const filled = await replay({ tabId: live.id, input, call, signal, resume, workbookParcelOptions, selectAllSizesWhenMissing: false,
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
    const ready = filled.status === 'ready-for-review' && filled.verificationComplete && isTemuDraftEditor(filled.draftUrl) &&
      (!titleRecovery || filled.titleValidationRecovery === true) &&
      (!publishExisting || filled.draftUrl === params.resumeDraftUrl && filled.resumeDocumentId &&
        input.skus.length === 1 && filled.verifiedSkuCount === 1 && Number.isSafeInteger(filled.verifiedQuantity) &&
        filled.verifiedQuantity === Number(input.skus[0].quantity ?? input.quantity));
    const formReadback = {
      draftUrl: filled.draftUrl, verificationComplete: filled.verificationComplete === true,
      verifiedSkuCount: filled.verifiedSkuCount,
      ...(filled.titleValidationRecovery === true && { titleValidationRecovery: true }),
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
    let expectedPrices;
    if (minimum !== null) {
      const prices = editor.fields.filter(field => field.skuMember?.startsWith('siteSupplierPriceMap.'));
      const amounts = prices.map(field => cnyCents(field.value));
      if (editor.truncated || prices.some(field => typeof field.skuGroup !== 'string') || new Set(prices.map(field => field.key)).size !== prices.length ||
          new Set(prices.map(field => field.skuGroup)).size !== (input.skus.length || 1) ||
          amounts.some(amount => amount === null || amount < minimum)) {
        keep = true;
        return scoped({ status: 'needs_review', message: 'Temu 表单未回读到全部符合人民币底价的 SKU 申报价。',
          data: { phase: 'form_review', preflight: true, ...formReadback, verificationComplete: false, minimumCny: params.minimumCny } });
      }
      if (publishExisting) {
        const byGroup = new Map(editor.fields.filter(field => field.skuMember === 'skuCode').map(field => [field.skuGroup, text(field.value)]));
        const skuPrices = new Map(input.skus.map(sku => [sku.sellerSku, cnyCents(sku.price ?? input.price)]));
        if (byGroup.size !== input.skus.length || prices.length !== skuPrices.size ||
            prices.some((field, index) => skuPrices.get(byGroup.get(field.skuGroup)) !== amounts[index]))
          return scoped({ status: 'needs_review', message: '原草稿的 SKU 或申报价与本次确认的逐款报价不一致。',
            data: { phase: 'form_review', preflight: true, ...formReadback } });
      }
      expectedPrices = Object.fromEntries(prices.map((field, index) => [field.key, amounts[index] / 100]));
      Object.assign(currentScope, { minimumCny: params.minimumCny, lowestCny: Math.min(...amounts) / 100 });
    }
    if (fillOnly) {
      return scoped({ status: 'completed', message: 'Temu 商品表单已填好，已保留页面供核对。',
        data: { phase: 'form_ready', ...formReadback } });
    }
    const result = await submit({
      tabId: live.id, href: filled.draftUrl, shopName: session.name, mode: params.mode, signal,
      ...(publishExisting && { documentId: filled.resumeDocumentId }),
      ...(pricingShop && { expectedMallId: pricingShop.mallId }),
      ...(minimum !== null && { minimumCny: params.minimumCny, expectedSkuCount: input.skus.length || 1, expectedPrices }),
      packageApproval: makePackageApproval(), createdScope: resumeReceiptScope ?? makeCreatedScope(filled.draftUrl),
      allowCreatedSkuQuery: workbookBrowserPublish && !titleRecovery,
    });
    keep = result.status !== 'completed';
    return scoped({ ...result, data: { ...result.data, draftUrl: filled.draftUrl,
      ...(publishExisting && { verifiedSkuCount: filled.verifiedSkuCount, verifiedQuantity: filled.verifiedQuantity }),
      ...(filled.titleValidationRecovery === true && { titleValidationRecovery: true }),
      ...(pricingShop && result.status === 'completed' && { pricingShop }) } });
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

export async function listShopee(params, staged, { signal }, { api, openSession = hostedSession, batch = runProductBatch } = {}) {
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
  const session = await openSession('shopee', { shopId, signal, keep: true, ...(api && { chromeApi: api }) });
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

export async function executeListing(params, context, { api, materialize = materializeProduct, temu = listTemu, shopee = listShopee } = {}) {
  const { approved, signal } = context;
  if (approved !== true) throw Error('该刊登任务没有对应的 Bot 确认。');
  if (params?.verifyCreatedProduct !== undefined) throw Error('只读商品回执核对必须使用专用插件任务。');
  const validMode = ['publish', 'draft'].includes(params?.mode) ||
    params?.mode === 'fill' && params.platform === 'temu' &&
    (!params.resumeMode && !params.resumeDraftUrl ||
      params.resumeMode === 'fill-review' && isTemuDraftEditor(params.resumeDraftUrl));
  if (!params || !['temu', 'shopee'].includes(params.platform) || !validMode || !text(params.product?.title))
    throw Error('刊登资料无效。');
  if (params.minimumCny !== undefined && (params.platform !== 'temu' || !validMinimumCny(params.minimumCny)))
    throw Error('Temu 刊登人民币底价无效。');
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
    const pendingPackage = params.resumePendingPackageConfirmation === true && params.mode === 'publish' &&
      params.resumeMode === 'publish-existing' && isCanonicalTemuDraftEditor(params.resumeDraftUrl);
    const product = params.product;
    const pricingShop = pricingShopScope(params.pricingShop);
    const options = Object.entries(product.skus?.[0]?.options || {});
    const singleCapacity = product.skus?.length === 1 && options.length === 1 && options[0][0] === '容量' && text(options[0][1]);
    const mug = Array.isArray(product.categoryPath) && product.categoryPath.at(-1) === '马克杯、咖啡杯';
    const squareTemuMugGallery = params.platform === 'temu' && params.mode === 'publish' && params.browserDraft === true &&
      params.useCurrentShop === true && pricingShop?.browserRegistered === true && pricingShop.mallId === params.shopId &&
      pricingShop.shopName === normalizeShopName(params.shopName) && /^[1-9]\d{0,23}$/u.test(params.sourceProductId || '') &&
      params.workbookListing?.identityType === 'style' && text(params.workbookListing.snapshotId) && text(params.site) &&
      validMinimumCny(params.minimumCny) && singleCapacity && mug &&
      (!params.resumeMode || params.resumeMode === 'publish-existing' && isCanonicalTemuDraftEditor(params.resumeDraftUrl)) &&
      Boolean(text(params.workbookListing.identity));
    staged = params.platform === 'temu' && (params.resumeMode === 'attributes-only' || pendingPackage)
      ? { product: params.product, approvedPaths: new Set() }
      : await materialize(product, { ...context, squareTemuMugGallery: Boolean(squareTemuMugGallery) });
  } catch (error) {
    signal.throwIfAborted();
    return listingResult(params, { status: 'needs_review', message: error.message, data: { preflight: true } });
  }
  try {
    signal.throwIfAborted();
    const run = params.platform === 'temu' ? temu : shopee;
    return listingResult(params, await run(params, staged, context, ...(api ? [{ api }] : [])));
  } catch (error) {
    if (error.code === 'hosted-login' || error.code === 'login-required')
      return listingResult(params, { status: 'needs_review', message: '请先登录对应的卖家中心。', data: { code: 'login-required', preflight: true } });
    throw error;
  } finally { await staged.release?.().catch(() => {}); }
}
