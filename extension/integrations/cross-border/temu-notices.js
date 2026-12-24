// Serialized into the top frame. Close one visible overlay at a time and recheck
// the page. Never accept a notice, toggle consent, or dismiss a task's form.
export async function dismissTemuNotices(expectedUrl, settleMs = 0) {
  const allowed = () => location.href === expectedUrl &&
    /^https:\/\/agentseller(?:-us|-eu)?\.temu\.com\/(?!auth(?:\/|$)|login)/i.test(location.href);
  const modal = '[data-testid="beast-core-modal"],[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]';
  const visible = n => {
    const style = getComputedStyle(n);
    return !n.closest('[hidden],[inert],[aria-hidden="true"]') && style.display !== 'none' &&
      style.visibility !== 'hidden' && n.getBoundingClientRect().width > 0;
  };
  const label = n => (n.innerText || n.textContent || '').trim();
  const close = /^(关闭|稍后再说|暂不|暂不开启|稍后提醒|跳过|close|not now|dismiss|×|✕|x)$/iu;
  // Temu loads the store header before the shipping list and free-shipping overlay.
  // Bound the extra observation to initial navigation, never leave an observer behind.
  const deadline = Date.now() + Math.min(settleMs, 3500);
  const clicked = new Set();
  while (allowed()) {
    const dialogs = [...document.querySelectorAll(modal)].filter(visible);
    const top = dialogs.reverse().find(n => {
      if (!document.elementFromPoint) return true;
      const box = n.getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest(modal) === n;
    });
    if ((!top || !label(top)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 120));
      continue;
    }
    if (!top) return clicked.size ? 'closed' : 'clear';
    const text = label(top);
    if (top.querySelector('input:not([type="hidden"]):not([type="checkbox"]),textarea,select,iframe,[contenteditable=true],[role=combobox]') ||
      /验证码|安全验证|切换店铺|获取授权|创建发货仓库|创建运费模板|确认(?:提交|报名|上架|下架|修改|删除|保存|发布|操作)|确定要|是否(?:确认|提交|删除|保存|发布)/u.test(text))
      return 'protected';
    const notice = /包邮条件|包邮金额|订单包邮服务条款|待办任务|建议零售价|新功能|公告|温馨提示|立即体验|稍后再说|暂不开启|新手引导|去开通|限时优惠|活动推荐|立即了解|what's new|not now/i.test(text);
    if (!notice && top.querySelector('input[type=checkbox],button[type=submit],[role=checkbox]')) return 'protected';
    const controls = [...top.querySelectorAll('[data-testid="beast-core-modal-icon-close"],[aria-label],button,[role=button],[title]')];
    const button = controls.find(n => {
      if (n.closest(modal) !== top || !visible(n) ||
        n.closest('a,form button:not([type=button]),[type=submit],label,[disabled],[aria-disabled=true]')) return false;
      const wrapper = n.closest('button,[role=button]') || n;
      const labels = [label(n), n.getAttribute('aria-label'), n.title, label(wrapper), wrapper.getAttribute('aria-label')]
        .filter(v => typeof v === 'string' && v.trim());
      if (!labels.every(v => close.test(v.trim()))) return false;
      if (!labels.length && n.dataset.testid !== 'beast-core-modal-icon-close') return false;
      if (!document.elementFromPoint) return true;
      const box = n.getBoundingClientRect();
      return n.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    if (!button && notice && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 120));
      continue;
    }
    if (!button) return notice ? 'blocked' : 'protected';
    if (!notice && [...top.querySelectorAll('button,[role=button]')].some(n =>
      /^(确定|确认|提交|保存|同意|继续|ok|confirm|submit|save)$/i.test(label(n)))) return 'protected';
    if (clicked.has(top) || clicked.size === 5) return 'blocked';
    clicked.add(top);
    if (!allowed()) break;
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 10 && top.isConnected && visible(top); i++)
      await new Promise(resolve => setTimeout(resolve, 65));
  }
  return 'changed';
}

export async function clearTemuNotices(api, tab, settleMs = 0) {
  const [result] = await api.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] },
    world: 'ISOLATED', func: dismissTemuNotices, args: [tab.url, settleMs] });
  return result?.result ?? 'changed';
}

// Only touch tabs opened by this flow. Session discovery may probe several
// windows, including another merchant's active editor.
export function withTemuNotices(api, signal) {
  if (!api?.tabs?.get || !api.tabs.create || !api.scripting?.executeScript) return api;
  const owned = new Set();
  const wrap = (base, methods) => Object.assign(Object.create(base), methods);
  return wrap(api, {
    tabs: wrap(api.tabs, {
      async create(options) {
        const tab = await api.tabs.create(options);
        if (Number.isInteger(tab?.id)) owned.add(tab.id);
        return tab;
      },
    }),
    scripting: wrap(api.scripting, {
      async executeScript(options) {
        const target = options.target;
        if (owned.has(target?.tabId) && (!target.frameIds || target.frameIds.includes(0)) && !target.documentIds) {
          signal?.throwIfAborted();
          const tab = await api.tabs.get(target.tabId);
          if (!tab.pendingUrl && /^https:\/\/agentseller(?:-us|-eu)?\.temu\.com\/(?!auth(?:\/|$)|login)/i.test(tab.url)) {
            const status = await clearTemuNotices(api, tab);
            signal?.throwIfAborted();
            if (status === 'blocked') throw Error('Temu 提示未能关闭，未点击确认或同意。');
            if (status === 'changed') throw Error('Temu 页面已变化，请重新核对。');
          }
        }
        return api.scripting.executeScript(options);
      },
    }),
  });
}
