import { clearTemuNotices } from './temu-notices.js';
import { TEMU_REGION_ORIGINS } from '../../flows/temu/hosted/sessions.js';
import { confirmTemuPageShop } from './temu-shop.js';

const europe = new Set('GB DE FR IT ES NL IE AT BE PL PT SE DK FI CZ HU RO BG GR CY EE HR LT LU LV MT SI SK'.split(' '));

// No arbitrary URL, script, consent or submit operation is exposed to the workbench.
// Only our own newly created tab can receive the supplier's contact data.
export async function prepareTemuFulfillment(api, target, check) {
  const { kind, draft, shopName, shopId } = target;
  const region = draft.site === 'US' ? 'us' : europe.has(draft.site) ? 'eu' : 'global';
  const origin = TEMU_REGION_ORIGINS[region];
  const path = '/mmsos/shipping-' + (kind === 'warehouse' ? 'address' : 'templates') + '.html';
  const signal = AbortSignal.timeout(55000);
  await check();
  const tab = await api.tabs.create({ url: origin + path, active: true });
  const targetFrame = { tabId: tab.id, frameIds: [0] };
  let opened = false;
  let checkedUrl;
  while (!signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 350));
    const page = await api.tabs.get(tab.id);
    if (page.windowId !== tab.windowId || page.incognito !== tab.incognito) break;
    if (page.pendingUrl || page.status !== 'complete' || page.url === 'about:blank') continue;
    const url = new URL(page.url);
    const createPath = kind === 'template' && opened && url.pathname === '/mmsos/shipping-templates-create.html';
    if (url.origin === origin && url.pathname.startsWith('/auth/')) return { status: 'region-login' };
    if (url.origin !== origin || (!createPath && url.pathname !== path)) break;
    if (!await confirmTemuPageShop(page, shopName, signal, api, { mallId: shopId })) return { status: 'region-shop' };
    await check();
    const notice = await clearTemuNotices(api, page, checkedUrl === page.url ? 0 : 3200);
    checkedUrl = page.url;
    if (notice === 'blocked') return { status: 'blocked' };
    if (notice === 'closed' || notice === 'changed') continue;
    if (notice === 'protected' && !opened && !target.viewOnly) return { status: 'blocked' };
    if (target.viewOnly) return { status: 'view' };
    await check();
    if (!await confirmTemuPageShop(page, shopName, signal, api, { mallId: shopId })) return { status: 'region-shop' };
    const [reply] = await api.scripting.executeScript({ target: targetFrame, func: fulfillmentStep,
      args: [page.url, kind, opened ? draft : { warehouse: draft.warehouse, template: draft.template || '' }, opened] });
    const result = reply?.result;
    if (result === 'opened') opened = true;
    else if (result === 'duplicate' || result === 'review') return { status: result };
    else if (result !== 'wait') break;
  }
  return { status: 'unverified' };
}

// Serialized by chrome.scripting. Restrict input to the exact creation form.
// Never trigger a submit, toggle consent, change defaults or overwrite merchant input.
export async function fulfillmentStep(expectedUrl, kind, draft, opened) {
  if (location.href !== expectedUrl) return 'stop';
  const visible = n => n?.getBoundingClientRect().width > 0;
  const all = (q, root = document) => [...root.querySelectorAll(q)].filter(visible);
  const text = n => (n?.innerText || n?.textContent || '').trim();
  const one = rows => rows.length === 1 ? rows[0] : null;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const warehouse = kind === 'warehouse';
  if (!opened) {
    if (all('[data-testid="beast-core-modal"],[role="dialog"],[role="alertdialog"],[aria-modal=true]').length) return 'wait';
    const label = warehouse ? '创建发货仓库' : '创建运费模板';
    const btn = one(all('button').filter(n => text(n) === label && !n.disabled));
    const heading = warehouse ? '仓库名称' : '模板名称';
    const name = warehouse ? draft.warehouse : draft.template;
    const head = all('tr').find(tr => [...tr.cells].some(c => text(c) === heading));
    if (!btn || !head || all('[aria-busy=true]').length) return 'wait';
    const i = [...head.cells].findIndex(c => text(c) === heading);
    const rows = all('tbody tr');
    if (!rows.length && !text(document.body).includes('暂无数据')) return 'wait';
    if (rows.some(r => text(r.cells[i]) === name)) return 'duplicate';
    btn.click();
    return 'opened';
  }
  if (!warehouse && location.pathname !== '/mmsos/shipping-templates-create.html') return 'wait';
  const group = label => one(all('[data-testid="beast-core-form-item"]').filter(n =>
    text(n.querySelector('label')).replace(/^\*\s*/u, '') === label));
  const input = label => one(group(label) ? all('input', group(label)).filter(n =>
    n.type === 'text' && !n.disabled && !n.readOnly && !n.dataset.testid?.includes('select')) : []);
  const write = (node, value) => {
    if (!node || !visible(node) || !value || node.value || node.disabled || node.readOnly || location.href !== expectedUrl) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const name = input(warehouse ? '仓库名称' : '模板名称');
  if (!name) return 'wait';
  if (name.value) return 'review';
  write(name, warehouse ? draft.warehouse : draft.template);
  const select = async (label, allowed) => {
    const field = group(label);
    const box = field && one(all('input[data-testid*="select"]', field));
    if (location.href !== expectedUrl || !box || box.disabled || !allowed.length || all('[role=option]').length) return false;
    box.focus();
    box.click();
    await wait(350);
    const hit = one(all('[role=option]').filter(n => n.dataset.disabled !== 'true' &&
      allowed.includes(text(n).split('\n')[0].trim())));
    if (location.href !== expectedUrl || !hit) { box.blur(); return false; }
    hit.click();
    await wait(350);
    return true;
  };
  if (warehouse) {
    // Supplier sheets and the workbench often use Chinese names, but Temu's
    // Chinese UI renders the origin selector in English. Never infer origin from site.
    if (draft.country) {
      const regions = ['zh', 'en'].map(lang => new Intl.DisplayNames(lang, { type: 'region', fallback: 'none' }));
      const aliases = code => regions.map(r => r.of(code)).filter(Boolean);
      let names = [draft.country];
      if (/^[a-z]{2}$/iu.test(draft.country)) names = aliases(draft.country.toUpperCase());
      else {
        for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
          const pair = aliases(String.fromCharCode(a, b));
          if (pair.includes(draft.country)) names = pair;
        }
      }
      const regionBox = () => group('国家/地区')?.querySelector('input[data-testid*="select"]');
      if (!names.includes(regionBox()?.value) &&
          (!await select('国家/地区', names) || !names.includes(regionBox()?.value))) return 'unverified';
    }
    if (location.href !== expectedUrl) return 'stop';
    const type = group('仓库类型');
    if (type && draft.type && !type.querySelector('input:checked'))
      one(all('label', type).filter(n => text(n).split('\n')[0] === draft.type && n.querySelector('input[type=radio]')))?.click();
    await wait(200);
    write(input('联系人'), draft.contact);
    // Temu's masked phone field consumes one keystroke per change. A bulk
    // value setter leaves only the last digit. Do not type into a moved focus.
    const phone = input('联系方式');
    if (phone && !phone.value && draft.phone && draft.country) {
      const digits = draft.phone.replace(/\s/gu, '');
      if (!/^\d{1,15}$/u.test(digits)) return 'unverified';
      phone.focus();
      let typed = '';
      for (const key of digits) {
        if (location.href !== expectedUrl || document.activeElement !== phone ||
            phone.value.replace(/\D/gu, '') !== typed) return 'unverified';
        phone.setSelectionRange(phone.value.length, phone.value.length);
        const event = { key, code: 'Digit' + key, keyCode: key.charCodeAt(0), bubbles: true };
        phone.dispatchEvent(new KeyboardEvent('keydown', event));
        if (document.activeElement !== phone || !document.execCommand('insertText', false, key)) return 'unverified';
        phone.dispatchEvent(new KeyboardEvent('keyup', event));
        typed += key;
        await wait(60);
      }
      if (phone.value.replace(/\D/gu, '') !== digits) return 'unverified';
    }
    if (draft.country && draft.address && location.href === expectedUrl) {
      const address = input('详细地址');
      const search = group('地址搜索')?.querySelector('input[placeholder*="街道"]');
      if (address) write(address, draft.address);
      else if (search && visible(search) && !search.value && !search.disabled && !search.readOnly) {
        search.focus();
        if (document.activeElement === search) document.execCommand('insertText', false, draft.address);
      }
    }
  } else {
    if (!await select('发货仓库', [draft.warehouse])) return 'review';
    const selected = text(group('发货仓库')).split('\n').map(s => s.trim());
    if (!selected.includes(draft.warehouse)) return 'review';
    // A per-order amount may only populate a single explicitly denominated zone.
    // Do not repeat a shipping cost across zones, convert currencies, or assume free shipping.
    const money = node => {
      const parts = text(node).split(/\s+/u);
      const symbol = { GBP: '£', EUR: '€', CAD: 'CA$', AUD: 'AU$', USD: 'US$', NZD: 'NZ$' }[draft.currency];
      return draft.currency && (parts.includes(draft.currency) || (symbol && parts.includes(symbol)));
    };
    const fee = group('每单收费');
    if (fee && money(fee))
      write(input('每单收费'), draft.fee);
    const extra = group('额外收费');
    if (extra && money(extra))
      write(input('额外收费'), draft.extra);
    if (draft.transit) await select('运输时效', [draft.transit]);
  }
  return 'review';
}
