import { isTemuDraftEditor } from '../../flows/temu/product-listing/tool-adapter.js';

const seller = 'https://agentseller.temu.com';

// serialized into the top-level seller page by chrome.scripting
export function temuSubmitPage({ href, shopName, mode, action, initialAlerts = [] }) {
  if (location.origin !== 'https://agentseller.temu.com') return { code: 'seller-changed' };
  const visible = (node) => node.getClientRects().length && !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(node).visibility !== 'hidden';
  const text = (node) => (node.innerText || node.textContent || '').replace(/\s+/gu, ' ').trim();
  const visibleNodes = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const dialogs = visibleNodes('[role="dialog"],[aria-modal="true"]');
  const verifiedShop = visibleNodes('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .some(node => text(node) === shopName);
  const valid = location.href === href && verifiedShop;
  const alerts = visibleNodes('[role="alert"],[role="status"],[class*="Toast_"],[class*="message_content"]').map(text);
  if (action === 'submit') {
    if (!valid || dialogs.length) return { code: 'page-changed' };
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
    const values = current.pathname.startsWith('/goods/') ? [
      ...current.searchParams.getAll('productId'), ...current.searchParams.getAll('goodsId'),
    ].filter(value => /^\d{1,24}$/u.test(value)) : [];
    return { confirmed: true, acknowledgement: outcome, ...(values.length === 1 && { productId: values[0] }) };
  }
  if (valid && mode === 'publish' && action === 'confirm' && dialogs.length === 1 &&
      visibleNodes('h1,h2,h3,[role="heading"]', dialogs[0]).some(node => ['确认发布', '确认发布商品'].includes(text(node)))) {
    const choices = visibleNodes('button,[role="button"]', dialogs[0]).filter(button =>
      text(button) === '确认发布' && !button.matches(':disabled,[aria-disabled="true"],[disabled]'));
    if (choices.length === 1) {
      choices[0].click();
      return { dispatched: true };
    }
  }
  return { confirmed: false };
}

export async function submitTemuByReceipt({ tabId, href, shopName, mode, signal }, api = chrome) {
  if (!isTemuDraftEditor(href) || !shopName || !['publish', 'draft'].includes(mode))
    return { status: 'needs_review', message: '未核对 Temu 草稿页、目标店铺或刊登动作。' };
  let dispatched = false;
  async function invoke(action, initialAlerts) {
    signal.throwIfAborted();
    const tab = await api.tabs.get(tabId);
    const current = new URL(tab.url);
    if (current.origin !== seller || tab.pendingUrl && tab.pendingUrl !== tab.url) return null;
    const [reply] = await api.scripting.executeScript({
      target: { tabId, frameIds: [0] }, func: temuSubmitPage, args: [{ href, shopName, mode, action, initialAlerts }],
    });
    return reply?.frameId === 0 ? reply.result : null;
  }
  try {
    // Once Chrome begins dispatching the DOM operation, any callback failure
    // is unresolved. A new worker must never click again to infer its outcome.
    dispatched = true;
    const first = await invoke('submit');
    if (first?.code) return { status: 'needs_review', message: '无法核对 Temu 店铺及唯一提交按钮。', data: { code: first.code, preflight: true } };
    let confirm = mode === 'publish';
    for (let step = 0; first?.dispatched && step < 30; step++) {
      await new Promise(resolve => setTimeout(resolve, 450));
      const checked = await invoke(confirm ? 'confirm' : 'read', first.alerts);
      if (checked?.dispatched) confirm = false;
      if (checked?.confirmed) return {
        status: mode === 'publish' && !checked.productId ? 'submission_unknown' : 'completed',
        ...(checked.productId && { receipt: { productId: checked.productId } }),
        ...(mode === 'publish' && !checked.productId && { message: 'Temu 显示已受理，但没有返回可核对的线上商品编号。' }),
        data: { phase: mode === 'publish' ? 'submitted' : 'draft_saved', acknowledgement: checked.acknowledgement },
      };
    }
  } catch (error) {
    if (!dispatched) throw error;
  }
  return { status: 'submission_unknown', message: '已尝试提交，页面没有返回可核对的回执，请按商品货号核验。' };
}
