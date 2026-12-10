import { temuEnglishTitlePage } from '../../flows/temu/product-listing/english-title.js';
import { isTemuDraftEditor } from '../../flows/temu/product-listing/tool-adapter.js';
import { isCreatedTemuProductUrl, readCreatedTemuProduct } from './temu-created-product.js';
import { queryCreatedTemuSku } from './temu-created-query.js';

const seller = 'https://agentseller.temu.com';

// serialized into the top-level seller page by chrome.scripting
export function temuSubmitPage({ href, shopName, mode, action, initialAlerts = [], minimumCny,
  expectedSkuCount, expectedPrices, expectedMallId, packageApproval }) {
  if (location.origin !== 'https://agentseller.temu.com') return { code: 'seller-changed' };
  if (expectedMallId !== undefined) {
    const mallIds = new Set(document.cookie.split(';').flatMap(part => {
      const match = /^mallid=(.*)$/u.exec(part.trim());
      if (!match) return [];
      try { return [decodeURIComponent(match[1]).trim()]; } catch { return ['invalid']; }
    }));
    if (!/^[1-9]\d{0,31}$/u.test(expectedMallId) || mallIds.size !== 1 || !mallIds.has(expectedMallId))
      return { code: 'seller-changed' };
  }
  const visible = (node) => node.getClientRects().length && !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(node).visibility !== 'hidden';
  const text = (node) => (node.innerText || node.textContent || '').replace(/\s+/gu, ' ').trim();
  const visibleNodes = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const dialogs = visibleNodes('[role="dialog"],[aria-modal="true"]');
  const verifiedShop = visibleNodes('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .some(node => text(node) === shopName);
  const valid = location.href === href && verifiedShop;
  const alerts = visibleNodes('[role="alert"],[role="status"],[class*="Toast_"],[class*="message_content"]').map(text);
  const validPrices = () => {
    if (minimumCny === undefined) return true;
    const fields = [...document.querySelectorAll('[id*=".siteSupplierPriceMap."]')].flatMap(holder => {
      const sku = /^(?:productSkuMap|productSkuVolumeWeightMap)\.([\w-]*)\.siteSupplierPriceMap\.[\w-]+$/u.exec(holder.id)?.[1];
      if (sku === undefined || holder.closest('[data-placeholder="true"],[class*="skeleton" i]')) return [];
      const inputs = holder.matches('input') ? [holder] : [...holder.querySelectorAll('input')];
      return [{ sku, key: holder.id, price: inputs.length === 1 && inputs[0].value }];
    });
    return Number.isSafeInteger(expectedSkuCount) && expectedSkuCount > 0 && new Set(fields.map(field => field.sku)).size === expectedSkuCount &&
      (!expectedPrices || fields.length === Object.keys(expectedPrices).length && new Set(fields.map(field => field.key)).size === fields.length) &&
      fields.every(({ key, price }) => /^\d+(?:\.\d{1,2})?$/u.test(price) && Number(price) >= minimumCny &&
        (!expectedPrices || Object.hasOwn(expectedPrices, key) && Number(price) === expectedPrices[key]));
  };
  function packageModal() {
    const candidates = visibleNodes('[class*="body-module__modal__"]').filter(node =>
      node.closest('[data-testid="beast-core-modal-body"]') &&
      visibleNodes('h1,h2,h3,div,span,p', node).some(part => text(part).replace(/\s+/gu, '') === '当前存在1个异常，确认录入'));
    return candidates.length === 1 ? candidates[0] : null;
  }
  let packageCheck = '无法定位唯一的原草稿包装提示';
  function packageConfirmation(modal) {
    if (!valid || !packageApproval || !modal || !expectedMallId || expectedSkuCount !== 1 || !validPrices()) return null;
    const roots = visibleNodes('[role="dialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"],[data-testid="beast-core-modal-inner"]');
    if (!roots.every(root => root === modal || root.contains(modal))) return null;
    packageCheck = '包装及 SKU 任务范围不完整';
    const { title, englishTitle, site, sku, option, price, quantity, sideCm } = packageApproval;
    const normalize = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const compact = value => normalize(value).replace(/\s+/gu, '');
    if (!title || !englishTitle || !site || !/^[\p{L}\p{N}._-]{1,64}$/u.test(sku || '') || !option ||
        !Number.isFinite(price) || price < minimumCny || !Number.isSafeInteger(quantity) || quantity < 1 ||
        !Number.isFinite(sideCm) || sideCm <= 0) return null;
    packageCheck = '商品标题或经营站点未通过核对';
    const root = document.getElementById('page_container_id');
    if (!root) return null;
    const inputOf = (holder, selector = 'input,textarea') => {
      if (!holder) return null;
      const controls = holder.matches(selector) ? [holder] : [...holder.querySelectorAll(selector)];
      const candidates = selector === 'textarea' ? controls.filter(visible) : controls;
      return candidates.length === 1 ? candidates[0] : null;
    };
    const exactHolder = id => {
      const matches = [...root.querySelectorAll('[id]')].filter(node => node.id === id);
      return matches.length === 1 ? matches[0] : null;
    };
    if (normalize(inputOf(exactHolder('productName'), 'textarea')?.value) !== normalize(title) ||
        normalize(inputOf(exactHolder('productEnName'), 'textarea')?.value).toLowerCase() !== normalize(englishTitle).toLowerCase()) return null;
    const sites = new Set();
    for (const label of visibleNodes('label,span,div,[data-field-label]', root).filter(node => text(node) === '经营站点' &&
      ![...node.children].some(child => text(child) === '经营站点'))) {
      for (let node = label, depth = 0; node && node !== root && depth < 4; node = node.parentElement, depth++) {
        if (text(node) !== '经营站点') break;
        const next = node.nextElementSibling;
        if (next && /^[\p{L} .'-]{2,40}(?:站|地区)$/u.test(text(next))) { sites.add(text(next)); break; }
      }
    }
    if (sites.size !== 1 || !sites.has(site)) return null;
    packageCheck = '同一 SKU 的经营站点、申报价或库存未通过核对';
    const prices = [...root.querySelectorAll('[id*=".siteSupplierPriceMap."]')].filter(holder =>
      /^(?:productSkuMap|productSkuVolumeWeightMap)\.([\w-]+)\.siteSupplierPriceMap\.[\w-]+$/u.test(holder.id) &&
      !holder.closest('[data-placeholder="true"],[class*="skeleton" i]'));
    if (prices.length !== 1) return null;
    const [priceField] = prices;
    const group = /^(?:productSkuMap|productSkuVolumeWeightMap)\.([\w-]+)\./u.exec(priceField.id)?.[1];
    const row = priceField.closest('tbody tr,[role="row"]');
    const sitePriceCell = priceField.closest('td,[role="cell"]');
    const optionCell = row?.querySelector(':scope > td, :scope > [role="cell"]');
    if (!group || !row || !optionCell || normalize(text(optionCell)) !== normalize(option) ||
        !sitePriceCell || !text(sitePriceCell).includes(site) ||
        !/[¥￥]/u.test(text(sitePriceCell)) || Number(inputOf(priceField)?.value) !== price ||
        normalize(inputOf(exactHolder('productSkuMap.' + group + '.skuCode'))?.value) !== sku) return null;
    const stock = exactHolder('sku_stock_' + group);
    const stockText = stock && compact(text(stock));
    if (!stock || !row.contains(stock) || !/^\d+$/u.test(stockText) || Number(stockText) !== quantity ||
        stock.querySelectorAll('svg[data-testid="beast-core-icon-edit"],img[alt="编辑库存"]').length !== 1) return null;
    packageCheck = '包装提示并非已确认的单条等边尺寸提示';
    const rows = visibleNodes('table tbody tr', modal);
    const cells = rows.length === 1 ? [...rows[0].cells] : [];
    const dimension = /^\s*最长边\s*=\s*(\d+(?:\.\d+)?)\s*cm[，,]\s*次长边\s*=\s*(\d+(?:\.\d+)?)\s*cm[，,]\s*最短边\s*=\s*(\d+(?:\.\d+)?)\s*cm\s*$/iu;
    const measures = cells.length === 4 && dimension.exec(compact(text(cells[2])));
    if (!measures || text(cells[0]) !== '体积与重量' || normalize(text(cells[1])) !== normalize(option) ||
        compact(text(cells[3])) !== '最长边=次长边=最短边' || !measures.slice(1).every(value => Number(value) === sideCm)) return null;
    packageCheck = '原提交按钮状态或包装提示按钮未通过核对';
    const footer = visibleNodes('[class*="body-module__footer__"]', modal);
    const buttons = footer.length === 1 ? visibleNodes('button[data-testid="beast-core-button"]', footer[0]) : [];
    const choice = buttons.filter(button => text(button) === '没问题继续提交' && !button.matches(':disabled,[aria-disabled="true"],[disabled]'));
    const edit = buttons.filter(button => text(button) === '再检查一下');
    const editorButtons = visibleNodes('button,[role="button"]', root).filter(button =>
      !modal.contains(button) && ['创建', '发布商品', '提交发布', '保存草稿'].includes(text(button)));
    if (buttons.length !== 2 || edit.length !== 1 || choice.length !== 1 || editorButtons.length !== 2 ||
        !editorButtons.some(button => text(button) === '保存草稿') ||
        !editorButtons.every(button => button.matches(':disabled,[aria-disabled="true"],[disabled]'))) return null;
    return choice[0];
  }
  const knownPackage = mode === 'publish' && (action === 'confirm' || action === 'inspect-package' ||
    action === 'continue-package') ? packageModal() : null;
  if (knownPackage || action === 'inspect-package' || action === 'continue-package') {
    const choice = packageConfirmation(knownPackage);
    if (!choice) return { code: 'package-confirmation-unverified', reason: packageCheck };
    if (action === 'inspect-package') return { packageVerified: true };
    choice.click();
    return { dispatched: true, packageVerified: true, alerts };
  }
  if (action === 'submit') {
    if (!valid || dialogs.length) return { code: 'page-changed' };
    if (!validPrices()) return { code: 'price-floor-unverified' };
    const labels = mode === 'draft' ? ['保存草稿'] : ['发布商品', '提交发布', '创建'];
    const visibleButtons = visibleNodes('button,[role="button"]');
    const draftButtons = visibleButtons.filter(button => text(button) === '保存草稿');
    const buttons = visibleButtons.filter(button => labels.includes(text(button)) &&
      !button.matches(':disabled,[aria-disabled="true"],[disabled]') &&
      (text(button) !== '创建' || [button.parentElement, button.parentElement?.parentElement]
        .some(container => draftButtons.some(draft => container?.contains(draft)))));
    if (buttons.length !== 1) return { code: 'submit-button-unverified' };
    buttons[0].click();
    return { dispatched: true, alerts };
  }
  const success = mode === 'draft'
    ? /^(?:草稿保存成功|已保存为草稿|保存草稿成功)[。！!]?$/u
    : /^(?:商品发布成功|提交成功，?等待审核|已提交审核|商品创建成功|商品已提交审核)[。！!]?$/u;
  const outcome = verifiedShop && alerts.find(label => success.test(label) && !initialAlerts.includes(label));
  if (outcome) {
    const current = new URL(location.href);
    const values = current.pathname.startsWith('/goods/') && current.pathname.replace(/\/$/u, '') !== '/goods/list' ? [
      ...current.searchParams.getAll('productId'), ...current.searchParams.getAll('goodsId'),
    ].filter(value => /^\d{1,24}$/u.test(value)) : [];
    return { confirmed: true, acknowledgement: outcome, ...(values.length === 1 && { productId: values[0] }) };
  }
  if (valid && mode === 'publish' && action === 'confirm' && dialogs.length === 1 &&
      visibleNodes('h1,h2,h3,[role="heading"]', dialogs[0]).some(node => ['确认发布', '确认发布商品'].includes(text(node)))) {
    const choices = visibleNodes('button,[role="button"]', dialogs[0]).filter(button =>
      text(button) === '确认发布' && !button.matches(':disabled,[aria-disabled="true"],[disabled]'));
    if (choices.length === 1) {
      if (!validPrices()) return { code: 'price-floor-unverified' };
      choices[0].click();
      return { dispatched: true };
    }
  }
  return { confirmed: false };
}

export async function submitTemuByReceipt({ tabId, href, shopName, mode, signal, minimumCny, documentId,
  expectedSkuCount, expectedPrices, expectedMallId, packageApproval, createdScope,
  resumePendingPackageConfirmation = false, allowCreatedSkuQuery = false }, api = chrome) {
  if (!isTemuDraftEditor(href) || !shopName || !['publish', 'draft'].includes(mode))
    return { status: 'needs_review', message: '未核对 Temu 草稿页、目标店铺或刊登动作。' };
  let dispatched = false;
  let packageRecoveryProof = {};
  let acknowledgement;
  let createdQueryAttempted = false;
  let createdQueryTicket;
  let createdQueryRetryAt;
  let createdQueryRetried = false;
  async function invoke(action, initialAlerts) {
    signal.throwIfAborted();
    const tab = await api.tabs.get(tabId);
    const current = new URL(tab.url);
    if (current.origin !== seller || tab.pendingUrl && tab.pendingUrl !== tab.url) return null;
    const titleRead = action === 'read-title';
    if ((titleRead || ['inspect-package', 'continue-package'].includes(action)) && tab.url !== href) return null;
    const [reply] = await api.scripting.executeScript({
      target: documentId && tab.url === href ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
      func: titleRead ? temuEnglishTitlePage : temuSubmitPage,
      args: [titleRead ? { href, expectedMallId } :
        { href, shopName, mode, action, initialAlerts, minimumCny, expectedSkuCount, expectedPrices, expectedMallId, packageApproval }],
    });
    if (reply?.frameId !== 0) return null;
    if (action === 'inspect-package' && reply.result?.packageVerified) {
      if (!reply.documentId || documentId && documentId !== reply.documentId) return null;
      documentId = reply.documentId;
    }
    return reply.result;
  }
  const titleRejected = preflight => ({
    status: 'needs_review',
    message: 'Temu 要求英文标题使用英文标点，商品仍在原草稿。',
    data: { code: 'title-punctuation-rejected', phase: 'form_rejected', preflight },
  });
  const packageUnverified = (preflight, reason) => ({
    status: 'needs_review',
    message: reason || 'Temu 的待确认包装提示或原草稿数据与已确认的资料无法核对。',
    data: { code: 'package-confirmation-unverified', phase: 'pending_package_confirmation', preflight },
  });
  try {
    if (resumePendingPackageConfirmation) {
      const checked = await invoke('inspect-package');
      if (mode !== 'publish' || !packageApproval || !documentId || checked?.packageVerified !== true)
        return packageUnverified(true, checked?.reason);
    } else if (mode === 'publish' && (await invoke('read-title'))?.rejected) return titleRejected(true);
    // Once Chrome begins dispatching the DOM operation, any callback failure
    // is unresolved. A new worker must never click again to infer its outcome.
    dispatched = true;
    const first = await invoke(resumePendingPackageConfirmation ? 'continue-package' : 'submit');
    if (first?.code === 'package-confirmation-unverified') return packageUnverified(true, first.reason);
    if (first?.code) return { status: 'needs_review', message: first.code === 'price-floor-unverified'
      ? '提交前未能核对所有 SKU 达到本轮人民币申报底价。' : '无法核对 Temu 店铺及唯一提交按钮。',
    data: { code: first.code, preflight: true } };
    let confirm = mode === 'publish' && !resumePendingPackageConfirmation;
    if (resumePendingPackageConfirmation && first?.packageVerified === true) {
      packageRecoveryProof = { pendingPackageConfirmationRecovery: true };
    }
    for (let step = 0; first?.dispatched && step < 30; step++) {
      await new Promise(resolve => setTimeout(resolve, 450));
      const checked = await invoke(confirm ? 'confirm' : 'read', first.alerts);
      if (checked?.code === 'package-confirmation-unverified') return packageUnverified(false, checked.reason);
      if (checked?.code === 'price-floor-unverified' || checked?.code === 'seller-changed') break;
      if (checked?.dispatched) confirm = false;
      if (checked?.confirmed && (mode === 'draft' || checked.productId)) return {
        status: 'completed',
        ...(checked.productId && { receipt: { productId: checked.productId } }),
        data: { phase: mode === 'publish' ? 'submitted' : 'draft_saved', acknowledgement: checked.acknowledgement, ...packageRecoveryProof },
      };
      if (checked?.confirmed) acknowledgement = checked.acknowledgement;
      if (mode === 'publish' && createdScope) {
        const tab = await api.tabs.get(tabId);
        if (isCreatedTemuProductUrl(tab?.url, createdScope.productId)) {
          const row = await readCreatedTemuProduct(tabId, tab.url, createdScope, signal, api);
          if (row?.productId === createdScope.productId) {
            const sameQuery = !createdQueryAttempted || createdQueryTicket &&
              await queryCreatedTemuSku(tabId, tab.url, createdScope, signal, api, createdQueryTicket);
            if (sameQuery) {
              const { listingStatus, ...receipt } = row;
              return { status: 'completed', message: '已在 Temu 核实商品编号，站点状态为未发布到站点。',
                receipt, data: { phase: 'submitted', createdProductVerification: true, submitted: true, listingStatus,
                  sellerSku: createdScope.sellerSku, verifiedSkuCount: 1, lowestCny: createdScope.priceCny,
                  verifiedQuantity: createdScope.quantity, ...(acknowledgement && { acknowledgement }), ...packageRecoveryProof } };
            }
          } else if (row?.verificationStage === 'query-scope' && allowCreatedSkuQuery &&
              !resumePendingPackageConfirmation && !createdQueryAttempted) {
            createdQueryAttempted = true;
            createdQueryTicket = await queryCreatedTemuSku(tabId, tab.url, createdScope, signal, api);
            if (createdQueryTicket) createdQueryRetryAt = Date.now() + 1400;
          } else if (row?.retryableCounters === true && createdQueryTicket && !createdQueryRetried &&
              Date.now() >= createdQueryRetryAt) {
            createdQueryRetried = true;
            await queryCreatedTemuSku(tabId, tab.url, createdScope, signal, api, createdQueryTicket, { retryCounters: true });
          }
        }
      }
      if (mode === 'publish' && (await invoke('read-title'))?.rejected) return titleRejected(false);
    }
  } catch (error) {
    if (!dispatched) throw error;
  }
  return { status: 'submission_unknown', message: acknowledgement
    ? 'Temu 显示已受理，但没有返回可核对的线上商品编号。' : '已尝试提交，页面没有返回可核对的回执，请按商品货号核验。',
    ...(!acknowledgement && packageRecoveryProof.pendingPackageConfirmationRecovery && { data: packageRecoveryProof }),
    ...(acknowledgement && { data: { phase: 'submitted', acknowledgement, ...packageRecoveryProof } }) };
}
