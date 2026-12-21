import { TEMU_REGION_ORIGINS, TEMU_REGION_LABELS } from '../../flows/temu/hosted/sessions.js';
import { confirmTemuPageShop } from './temu-shop.js';
import { withTaskIndicator } from './task-indicator.js';

// One grant per call. The workbench persists the result before requesting the next region.
// Never return page text, cookies, screenshots or dialog contents in an error.
export async function grantTemuToken(api, target, check, onSaved) {
  const { shopId, shopName, region } = target;
  const product = region === 'product';
  const origin = TEMU_REGION_ORIGINS[product ? 'global' : region];
  const path = product ? '/open/system-manage/client-manage' : '/open-platform/system-manage/client-manage';
  const fail = code => Object.assign(Error('Temu authorization incomplete'), { code: 'platform-account-grant-' + code });
  if (!origin || !shopName || !/^[1-9]\d{0,23}$/u.test(shopId)) throw fail('shop');
  const label = product ? '商品' : TEMU_REGION_LABELS[region] + '订单';
  return withTaskIndicator(api, '为' + shopName + '获取' + label + '授权', async browser => {
    await check();
    // Navigate directly to the regional seller host (same destinations as the region switch).
    const tab = await browser.tabs.create({ url: origin + path, active: false });
    const signal = AbortSignal.timeout(125000);
    let submitted = false;
    try {
      let page;
      do {
        page = await browser.tabs.get(tab.id);
        if (page.status === 'complete' && !page.pendingUrl && page.url && page.url !== 'about:blank') break;
        await new Promise(resolve => setTimeout(resolve, 300));
      } while (!signal.aborted);
      const url = new URL(page.url);
      if (url.origin === origin && url.pathname === '/auth/authentication') throw fail('login');
      if (signal.aborted || url.origin !== origin || url.pathname.replace(/\/$/u, '') !== path ||
          url.username || url.password || page.incognito) throw fail('shop');
      let documentId;
      const run = async step => {
        await check();
        if (!await confirmTemuPageShop(page, shopName, signal, browser, { mallId: shopId })) throw fail('shop');
        await check();
        signal.throwIfAborted();
        if (step === 'submit') submitted = true;
        const [reply] = await browser.scripting.executeScript({
          target: { tabId: tab.id, ...(documentId ? { documentIds: [documentId] } : { frameIds: [0] }) },
          world: 'ISOLATED', func: grantPageStep,
          args: [step, page.url, shopId, product ? '商品' : '订单', product ? '' : TEMU_REGION_LABELS[region]],
        });
        if (!reply?.documentId || (documentId && reply.documentId !== documentId)) throw fail('shop');
        documentId = reply.documentId;
        return reply.result;
      };
      const prepared = await run('prepare');
      if (prepared === 'unsupported') throw fail('unsupported');
      if (prepared !== 'ready') throw fail(prepared === 'existing' ? 'existing' : 'form');
      const token = await run('submit');
      if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]{16,2048}$/u.test(token)) throw fail('unknown');
      await check();
      if (!await confirmTemuPageShop(page, shopName, signal, browser, { mallId: shopId })) throw fail('shop');
      const receipt = crypto.randomUUID();
      onSaved(receipt, async () => {
        const live = await browser.tabs.get(tab.id);
        if (live.pendingUrl || live.url !== page.url) return;
        const [same] = await browser.scripting.executeScript({ target: { tabId: tab.id, documentIds: [documentId] },
          func: expected => location.href === expected, args: [page.url] });
        if (same?.result) await browser.tabs.remove(tab.id);
      });
      return { shopId, region, token, receipt };
    } catch (error) {
      if (submitted) throw fail('unknown');
      if (error?.code?.startsWith('platform-account-')) throw error;
      throw fail('form');
    } finally {
      // Never discard the seller's one-time result on an uncertain submission.
      if (!submitted) await browser.tabs.remove(tab.id).catch(() => {});
    }
  });
}

// Serialized by chrome.scripting. Restrict queries to the active dialog and its popup.
export async function grantPageStep(step, href, shopId, kind, area) {
  const norm = value => String(value || '').replace(/\s+/gu, '').replace(/（/gu, '(').replace(/）/gu, ')');
  const text = node => norm(node?.innerText || node?.textContent);
  const shown = (root, selector) => [...root.querySelectorAll(selector)].filter(n =>
    n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden' && !n.closest('[hidden],[aria-hidden=true]'));
  const one = rows => rows.length === 1 ? rows[0] : null;
  const exact = (root, value) => one(shown(root, 'span,div,li,label,a,button,p,strong,[role=option],[role=tab]')
    .filter(n => text(n) === norm(value) && ![...n.children].some(c => text(c) === text(n))));
  const guard = () => location.href === href && document.cookie.split(';').filter(p =>
    /^mallid=/u.test(p.trim())).map(p => p.trim()).join('') === 'mallid=' + shopId;
  const enabled = n => n && !n.disabled && !n.closest('[aria-disabled=true],:disabled,[class*="disabled" i]');
  const click = n => {
    if (!guard() || !enabled(n)) throw Error('inactive');
    n.click();
  };
  const end = Date.now() + (step === 'prepare' ? 48000 : 30000);
  async function wait(read) {
    while (guard() && Date.now() < end) {
      const result = read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw Error('timeout');
  }
  const active = n => {
    for (let el = n, depth = 0; el && depth < 4; el = el.parentElement, depth++) {
      if (el.matches('[aria-selected=false],[aria-checked=false]')) return false;
      if (el.matches('[aria-selected=true],[aria-checked=true],[data-state=active],[aria-current=true]') ||
          /(?:^|[-_ ]|tab)(?:active|selected)(?:$|[-_ ])/iu.test(el.className)) return true;
    }
    return false;
  };
  const checked = n => n && (n.matches(':checked,[aria-checked=true]') ||
    n.querySelector('input:checked,[aria-checked=true]') || /(?:^|[-_ ])checked(?:$|[-_ ])/iu.test(n.className));
  const action = (root, value) => {
    const n = exact(root, value);
    return n?.closest('button,[role=button],a') || n;
  };
  // Recommendations have their own 获取授权 buttons. Only use the toolbar
  // next to the authorization records, never a card or a positional fallback.
  const grantEntry = () => {
    const header = one(shown(document, 'th,[role=columnheader]').filter(n => text(n) === '授权类型')) ||
      exact(document, '授权类型');
    if (!header) return null;
    for (let root = header.parentElement; root; root = root.parentElement) {
      if (!text(root).includes('应用信息') || !text(root).includes('授权内容')) continue;
      const buttons = shown(root, 'button,[role=button],a')
        .filter(n => /^[+＋]?获取授权$/u.test(text(n)) && !n.closest('tr,[role=row],[role=dialog]') &&
          (n.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (!buttons.length) continue;
      const plus = buttons.filter(n => /^[+＋]/u.test(text(n)) ||
        n.querySelector('[class*="plus" i],[data-icon="plus"],[aria-label="添加"],use[href*="plus" i]'));
      if (plus.length) return one(plus);
      // A plus rendered as an unlabelled SVG has no text. The toolbar
      // must then be unambiguous and outside the recommendation section.
      if (/应用推荐|服务商推荐/u.test(text(root))) {
        // Recommendations and the toolbar can share a parent. Require a
        // separate branch, containing only the toolbar, just before the list.
        let list = header;
        while (list.parentElement !== root) list = list.parentElement;
        const bar = list.previousElementSibling;
        if (!bar || /应用推荐|服务商推荐/u.test(text(bar))) return null;
        return one(buttons.filter(n => bar.contains(n) && n.querySelector('svg')));
      }
      return one(buttons);
    }
    return null;
  };
  const dialogs = () => shown(document, '[role=dialog],[class*="modal" i],[class*="dialog" i]')
    .filter(n => /获取授权|授权成功|授权码|token/iu.test(text(n)));
  const panel = () => {
    const list = dialogs().filter(n => text(n).includes('请选择对接系统') && exact(n, '确认'));
    return one(list.filter(n => !list.some(s => s !== n && n.contains(s))));
  };
  const field = (root, label) => {
    let n = exact(root, label);
    if (!n && label === '请选择对接系统')
      return one(shown(root, 'input:not([type=checkbox]):not([readonly])'));
    while (n && n !== root) {
      const options = shown(n, 'input:not([type=checkbox]),[role=combobox],[class*="select" i]');
      if (options.length) return options.find(x => x.matches('input,[role=combobox]')) || options[0];
      n = n.parentElement;
    }
    return null;
  };
  // The page title, side navigation and tab share the same label, and
  // the current region appears both in the title and the region switch.
  // The caller already pinned the regional origin and exact management path.
  const title = '授权管理(' + kind + ')';
  const correctView = () => {
    const expected = title + (area || '全球');
    return shown(document, 'h1,h2,h3,div,span').some(n =>
      text(n).replace(/[·•]/gu, '') === expected) || active(exact(document, title)) ||
      shown(document, '[role=tab]').some(n => text(n) === title && active(n));
  };
  const agreement = root => one(shown(root, 'label,[role=checkbox]').filter(n => /同意.*探果/u.test(text(n)))) ||
    one(shown(root, 'input[type=checkbox]').filter(n => /同意.*探果/u.test(text(n.parentElement?.parentElement))));
  const system = root => {
    const input = field(root, '请选择对接系统');
    return input?.value === '探果' || !!exact(root, '探果');
  };
  try {
    if (step === 'prepare') {
      const selected = await wait(() => correctView() ? true :
        one(shown(document, '[role=tab]').filter(n => text(n) === title)) || exact(document, title));
      if (selected !== true) click(selected);
      const get = await wait(() => {
        if (!correctView()) return null;
        const entry = grantEntry();
        return enabled(entry) ? entry : null;
      });
      if (shown(document, 'tr,[role=row]').some(n => /探果/u.test(text(n)) && !/已过期|已失效|已取消/u.test(text(n)))) return 'existing';
      click(get);
      const root = await wait(panel);
      const select = await wait(() => field(root, '请选择对接系统'));
      click(select);
      select.focus();
      const search = await wait(() => select.matches('input') ? select :
        one(shown(document, '[role=combobox] input,input[placeholder*="搜索"],input[placeholder*="输入系统"]')));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, '探果');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      let emptySince;
      const vendor = await wait(() => {
        // US order options append a capability notice to the vendor name.
        const menu = one(shown(document, '[role=listbox]')) || document;
        const option = exact(menu, '探果') || exact(menu, '探果不支持在线Call面单');
        if (option) return option;
        if (!shown(document, '[role=listbox],[class*="dropdown" i]').some(n => text(n) === '无结果')) {
          emptySince = undefined;
          return null;
        }
        emptySince ??= Date.now();
        return Date.now() - emptySince >= 2500 && 'unsupported';
      });
      if (vendor === 'unsupported') return vendor;
      click(vendor);
      await wait(() => system(root));
      const special = await wait(() => field(root, '特殊授权'));
      click(special);
      const all = await wait(() => exact(document, '全选'));
      const checkAll = () => checked(all.closest('label,[role=checkbox],li,[role=option]') || all.parentElement);
      if (!checkAll()) click(all);
      await wait(checkAll);
      click(exact(root, '请选择授权内容') || exact(root, '特殊授权'));
      const agree = await wait(() => agreement(root));
      if (!checked(agree)) click(agree);
      await wait(() => checked(agree) && enabled(action(root, '确认')));
      globalThis.__plTemuGrant = { root, shopId, href, checkAll, all };
      return 'ready';
    }
    const root = panel();
    const prepared = globalThis.__plTemuGrant;
    delete globalThis.__plTemuGrant;
    if (!prepared || prepared.root !== root || prepared.href !== href || prepared.shopId !== shopId ||
        (prepared.all.isConnected && !prepared.checkAll())) return null;
    if (step !== 'submit' || !root || !guard() || !correctView() || !system(root) ||
        !checked(agreement(root)) || !exact(root, '特殊授权')) return null;
    click(action(root, '确认'));
    return await wait(() => {
      const values = new Set();
      for (const box of dialogs()) {
        if (!/授权成功|token|授权码/iu.test(text(box)) || box.contains(root) && root.isConnected && panel()) continue;
        for (const n of shown(box, 'input,textarea,code,pre,span,p,div')) {
          const value = String(n.value || (n.childElementCount ? '' : n.textContent) || '').trim().replace(/^(?:access[_ ]?)?token\s*[:：]\s*/iu, '');
          if (/^[A-Za-z0-9._~+/=-]{16,2048}$/u.test(value)) values.add(value);
        }
      }
      return one([...values]);
    });
  } catch { return null; }
}
