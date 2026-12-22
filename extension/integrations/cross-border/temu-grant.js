import { restoreTemuShop } from './temu-account-shops.js';
import { inspectHostedSellerPage, TEMU_REGION_ORIGINS, TEMU_REGION_LABELS } from '../../flows/temu/hosted/sessions.js';
import { confirmTemuPageShop } from './temu-shop.js';
import { withTaskIndicator } from './task-indicator.js';

// One grant per call. The workbench persists the result before requesting the next region.
// Never return page text, cookies, screenshots or dialog contents in an error.
export async function grantTemuToken(api, target, check, onSaved, recoverLogin) {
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
      let attemptedLogin = false;
      const loaded = async expected => {
        while (!signal.aborted) {
          const live = await browser.tabs.get(tab.id);
          if (live.windowId !== tab.windowId || live.incognito) throw fail('shop');
          if (live.status === 'complete' && !live.pendingUrl && live.url && live.url !== 'about:blank') {
            const url = new URL(live.url);
            if (url.origin !== origin || url.username || url.password) throw fail('shop');
            if (url.pathname === '/auth/authentication') {
              if (attemptedLogin || product || !recoverLogin) throw fail('login');
              attemptedLogin = true;
              await check();
              const ready = await recoverLogin(tab.id, signal).catch(() => null);
              await check();
              // Regional login can return directly to the authorization list, which
              // is outside the login helper's normal home/catalog destinations.
              const returned = await browser.tabs.get(tab.id);
              if (returned.id !== tab.id || returned.windowId !== tab.windowId || returned.incognito) throw fail('shop');
              if (returned.status === 'complete' && !returned.pendingUrl && returned.url) {
                const dest = new URL(returned.url);
                if (dest.origin !== origin || dest.username || dest.password) throw fail('shop');
                if (dest.pathname.replace(/\/$/u, '') === expected) return returned;
              }
              if (ready?.id !== tab.id || ready.windowId !== tab.windowId ||
                  new URL(ready.url).origin !== origin) throw fail('login');
              await browser.tabs.update(tab.id, { url: origin + (expected || '/') });
              await new Promise(resolve => setTimeout(resolve, 400));
              continue;
            }
            if (url.pathname.replace(/\/$/u, '') === expected) return live;
            if (![path, '/', '/main', '/home', '/portal', '/portal/'].includes(url.pathname)) throw fail('shop');
          }
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        throw fail('shop');
      };
      let page = await loaded(path);
      // Regional seller sessions remember a different mall from the global catalog.
      // Restore once, only in our temporary tab, using verified membership and the native switcher.
      if (!product && origin !== TEMU_REGION_ORIGINS.global &&
          !await confirmTemuPageShop(page, shopName, signal, browser, { mallId: shopId })) {
        await check();
        await browser.tabs.update(tab.id, { url: origin + '/' });
        const home = await loaded('');
        let view;
        do {
          const [reply] = await browser.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] },
            func: inspectHostedSellerPage, args: ['temu', { identityOnly: true, preferSellerHeader: true,
              includeTemuShopId: true, expectedUrl: home.url }] });
          view = reply?.result;
          if (view?.status !== 'loading') break;
          await new Promise(resolve => setTimeout(resolve, 300));
        } while (!signal.aborted);
        if (view?.status !== 'ready' || !view.shopId || !view.name) throw fail('shop');
        await check();
        if (view.name !== shopName) {
          await restoreTemuShop(browser, { tab: home, name: view.name }, target, signal)
            .catch(() => { throw fail('shop'); });
        } else if (view.shopId !== shopId) throw fail('shop');
        await check();
        await browser.tabs.update(tab.id, { url: origin + path });
        page = await loaded(path);
      }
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
      const prepared = await run(target.inspectOnly ? 'inspect' : 'prepare');
      if (prepared === 'missing' && target.inspectOnly) return { shopId, region, missing: true };
      if (prepared === 'unsupported') throw fail('unsupported');
      if (prepared !== 'ready') throw fail(prepared === 'existing' ? 'existing' : 'form');
      const token = await run('submit');
      // Only an explicit pre-click reply is safe to retry. A lost script
      // response may mean the seller has already issued the credential.
      if (token === 'form' || token === 'existing') {
        submitted = false;
        throw fail(token);
      }
      if (token === 'oauth') {
        await browser.tabs.update(tab.id, { active: true }).catch(() => {});
        throw fail('oauth');
      }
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
      if (submitted && error?.code !== 'platform-account-grant-oauth') throw fail('unknown');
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
  const grantHeader = () => {
    const header = one(shown(document, 'th,[role=columnheader]').filter(n => text(n) === '授权类型')) ||
      exact(document, '授权类型');
    return header;
  };
  // Temu can render the header and body in separate tables. Inspect only the
  // application column, never a recommendation, permission description or toast.
  const records = () => {
    const header = grantHeader();
    const table = header?.closest('[class*="TB_outerWrapper_"]') || header?.closest('table,[role=table]');
    if (!table || !text(table).includes('应用信息') || !text(table).includes('授权内容')) return '';
    const rows = shown(table, 'tr,[role=row]').filter(row => row.querySelector('td,[role=cell]'));
    if (rows.some(row => /^探果(?:不支持在线Call面单)?$/iu.test(text(row.querySelector('td,[role=cell]'))) &&
        !/已过期|已失效|已取消/u.test(text(row)))) return 'existing';
    if (shown(table, '[aria-busy=true],[class*="loading" i]').length) return '';
    return rows.length || /暂无数据|暂无授权记录/u.test(text(table)) ? 'loaded' : '';
  };
  const grantEntry = () => {
    const header = grantHeader();
    if (!header) return null;
    for (let root = header.parentElement; root; root = root.parentElement) {
      if (!text(root).includes('应用信息') || !text(root).includes('授权内容')) continue;
      const buttons = shown(root, 'button,[role=button],a')
        .filter(n => /^[+＋]?获取授权$/u.test(text(n)) && !n.closest('tr,[role=row],[role=dialog]') &&
          (n.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (!buttons.length) continue;
      const plus = buttons.filter(n => /^[+＋]/u.test(text(n)) ||
        n.querySelector('[class*="plus" i],[data-icon="plus"],[data-testid="beast-core-icon-plus"],[aria-label="添加"],use[href*="plus" i]'));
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
  // Product grants switch from MDL_modal to MDL_alert after the ERP is selected.
  const dialogs = () => shown(document, '[role=dialog],[data-testid="beast-core-modal"],[class*="MDL_alert_"],[class*="modal" i],[class*="dialog" i]')
    .filter(n => /获取授权|授权成功|授权码|token/iu.test(text(n)));
  const panel = () => {
    const list = dialogs().filter(n => text(n).includes('请选择对接系统') && exact(n, '确认'));
    return one(list.filter(n => !list.some(s => s !== n && n.contains(s))));
  };
  const formRow = n => n?.closest('[data-testid="beast-core-form-item"],[class*="Form_item_"]');
  const field = (root, label) => {
    let n = exact(root, label);
    if (!n && label === '请选择对接系统')
      return one(shown(root, 'input:not([type=checkbox]):not([readonly])'));
    // The collapsed cascader has no input. Do not walk up to the ERP search field.
    const row = formRow(n);
    if (label === '特殊授权' && row) return one(shown(row, '[data-testid="beast-core-cascader-input"]'));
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
  let clicked = false;
  try {
    if (step === 'prepare' || step === 'inspect') {
      const selected = await wait(() => correctView() ? true :
        one(shown(document, '[role=tab]').filter(n => text(n) === title)) || exact(document, title));
      if (selected !== true) click(selected);
      let stableSince;
      const get = await wait(() => {
        const state = correctView() && records();
        if (state === 'existing') return state;
        if (!state) { stableSince = undefined; return null; }
        stableSince ??= Date.now();
        if (Date.now() - stableSince < 1000) return null;
        if (step === 'inspect') return 'missing';
        const entry = grantEntry();
        return enabled(entry) ? entry : null;
      });
      if (get === 'existing' || get === 'missing') return get;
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
      // The search input already contains 探果 before the selection is applied.
      // Reacquire the rendered form, not the potentially detached search dialog.
      await wait(() => {
        const form = panel();
        return form && system(form) && field(form, '特殊授权');
      });
      return 'ready';
    }

    // The caller rechecked the workbench, seller and pinned document after
    // choosing the ERP. Keep the cascader and confirmation in one injection:
    // Temu remounts the checkbox nodes when the selection changes.
    const root = panel();
    const valid = () => root && guard() && panel() === root && correctView() && system(root);
    if (step !== 'submit' || !valid()) return 'form';
    const special = await wait(() => field(root, '特殊授权'));
    click(special);
    const menuSelector = '[class*="CSD_menuWrapper_"],[role=listbox]';
    const all = () => {
      const menus = shown(document, menuSelector);
      return menus.length ? menus.length === 1 && exact(menus[0], '全选') : exact(root, '全选');
    };
    const checkAll = () => {
      const current = all();
      return current && checked(current.closest('label,[role=checkbox],li,[role=option]') || current.parentElement);
    };
    const option = await wait(all);
    if (!checkAll()) click(option);
    await wait(checkAll);

    // Beast closes a portal on outside mousedown, not a label's click().
    // Wait for its selected tags before dismissing the menu, then read them
    // back from the special-permissions field, never from the floating list.
    const popup = all()?.closest(menuSelector);
    const selectedTags = () => {
      const row = formRow(exact(root, '特殊授权'));
      return row && shown(row, '[data-testid="beast-core-tagGroup-tag"]').map(text).join('\n');
    };
    let tags;
    if (popup) {
      tags = await wait(() => checkAll() && selectedTags());
      const heading = one(shown(root, '[class*="MDL_header_"]')) || exact(root, '获取授权');
      if (!valid() || !heading || text(heading) !== '获取授权') return 'form';
      for (const type of ['mousedown', 'mouseup'])
        heading.dispatchEvent(new MouseEvent(type, { bubbles: true, view: window }));
      click(heading);
      await wait(() => !all() && !popup.getClientRects().length);
    }
    const agree = await wait(() => agreement(root));
    if (!checked(agree)) click(agree);
    await wait(() => checked(agreement(root)) && enabled(action(root, '确认')));
    const state = records();
    if (state === 'existing') return state;
    if (state !== 'loaded' || !valid() || !checked(agreement(root)) || !exact(root, '特殊授权') ||
        (popup ? all() || selectedTags() !== tags : !checkAll())) return 'form';
    const confirm = action(root, '确认');
    if (!enabled(confirm) || !confirm.matches('button,[role=button]') || !root.contains(confirm)) return 'form';
    clicked = true;
    click(confirm);
    return await wait(() => {
      // Some 探果 apps use OAuth. A login prompt or a callback code is
      // never an access token. Keep the original tab for the seller.
      if (shown(document, '[role=dialog],[class*="MDL_alert_"],[class*="modal" i]')
        .some(n => /获取成功.*探果.*Temu授权登录/iu.test(text(n)))) return 'oauth';
      const values = new Set();
      for (const box of dialogs()) {
        if (!/授权成功|token|授权码/iu.test(text(box)) || box.contains(root) && root.isConnected && panel()) continue;
        for (const n of shown(box, 'input,textarea,code,pre,span,p,div')) {
          // The product result uses two text nodes in one div:
          // 已生成access_token: <value>. Only accept it from the 探果 success notice.
          const raw = String(n.value || (n.childElementCount ? '' : n.textContent) || '').trim();
          if (/^已生成/iu.test(raw) && !/获取成功.*配置到探果系统/u.test(text(box))) continue;
          const value = raw.replace(/^(?:已生成\s*)?(?:access[_ ]?)?token\s*[:：]\s*/iu, '');
          if (/^[A-Za-z0-9._~+/=-]{16,2048}$/u.test(value)) values.add(value);
        }
      }
      return one([...values]);
    });
  } catch { return step === 'submit' && !clicked ? 'form' : null; }
}
