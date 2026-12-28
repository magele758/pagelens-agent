import { isTemuAuthentication, loginTemuFromSource } from './temu-login-popup.js';
import { clearTemuNotices } from './temu-notices.js';
import { restoreTemuShop } from './temu-account-shops.js';
import { inspectHostedSellerPage, TEMU_REGION_ORIGINS } from '../../flows/temu/hosted/sessions.js';
import { confirmTemuPageShop } from './temu-shop.js';

const sellerHome = new Set(['/', '/main', '/home', '/portal', '/portal/']);
const europe = new Set('GB DE FR IT ES NL IE AT BE PL PT SE DK FI CZ HU RO BG GR CY EE HR LT LU LV MT SI SK'.split(' '));

// No arbitrary URL, script, consent or submit operation is exposed to the workbench.
// Only our own newly created tab can receive the supplier's contact data.
export async function prepareTemuFulfillment(api, target, check, recover) {
  const { kind, draft, shopName, shopId } = target;
  const region = draft.site === 'US' ? 'us' : europe.has(draft.site) ? 'eu' : 'global';
  const origin = TEMU_REGION_ORIGINS[region];
  const path = '/mmsos/shipping-' + (kind === 'warehouse' ? 'address' : 'templates') + '.html';
  const signal = AbortSignal.timeout(145000);
  let attemptedLogin = false;
  let attemptedRestore = false;
  let requestedHome = false;
  let identityWait = 0;
  let deadline = Date.now() + (target.syncOnly ? 20000 : 55000);
  await check();
  const tab = await api.tabs.create({ url: origin + path, active: !target.syncOnly });
  const targetFrame = { tabId: tab.id, frameIds: [0] };
  const readIdentity = async page => {
    const [reply] = await api.scripting.executeScript({ target: targetFrame, func: inspectHostedSellerPage,
      args: ['temu', { identityOnly: true, preferSellerHeader: true, includeTemuShopId: true, expectedUrl: page.url }] });
    return reply?.result;
  };
  let opened = false;
  let checkedUrl;
  while (!signal.aborted && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 350));
    const page = await api.tabs.get(tab.id);
    if (page.windowId !== tab.windowId || page.incognito !== tab.incognito) break;
    if (page.pendingUrl || page.status !== 'complete' || page.url === 'about:blank') continue;
    const url = new URL(page.url);
    if (url.username || url.password) break;
    const home = sellerHome.has(url.pathname);
    const createPath = kind === 'template' && opened && url.pathname === '/mmsos/shipping-templates-create.html';
    if (url.origin === origin && url.pathname.startsWith('/auth/')) {
      if (target.syncOnly || attemptedLogin || opened || !isTemuAuthentication(page.url, region) ||
          (!recover && !api.webNavigation?.onCreatedNavigationTarget)) return { status: 'region-login' };
      attemptedLogin = true;
      await check();
      // Use only this window's verified account. With no account, Temu can
      // still offer the signed-in seller a passwordless regional handoff.
      const authSignal = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
      const ready = await (recover ? recover(region, page, authSignal)
        : loginTemuFromSource(page, { ssoOnly: true }, { api, region, targetPath: '/', signal: authSignal }))
        .catch(() => null);
      await check();
      const live = await api.tabs.get(tab.id);
      if (live.id !== tab.id || live.windowId !== tab.windowId || live.incognito !== tab.incognito ||
          live.pendingUrl || !live.url) return { status: 'region-login' };
      const dest = new URL(live.url);
      if (dest.origin !== origin || dest.username || dest.password) return { status: 'region-login' };
      if (dest.pathname !== path) {
        if (ready?.id !== tab.id || ready.url !== live.url ||
            !(sellerHome.has(dest.pathname) || dest.pathname === '/goods/list'))
          return { status: 'region-login' };
        // Verify the landing mall before entering shipping. A full-managed
        // default mall may redirect straight back to the regional home.
        if (!sellerHome.has(dest.pathname) || page.incognito)
          await api.tabs.update(tab.id, { url: origin + path });
      }
      deadline = Date.now() + 45000;
      continue;
    }
    // A regional session can default to a different mall even though the
    // global session is correct. Restore only through the native switcher on
    // our own regional home, after matching the exact membership and mall ID.
    const canRestore = !target.syncOnly && !opened && !attemptedRestore && region !== 'global' && !page.incognito;
    if (canRestore && url.origin === origin && home) {
      const view = await readIdentity(page);
      if (view?.status === 'loading' || view?.identityFailure === 'id-missing') continue;
      if (view?.status !== 'ready' || !view.name || !view.shopId) return { status: 'region-shop' };
      await check();
      attemptedRestore = true;
      if (view.shopId !== shopId || view.name !== shopName) {
        if (view.name === shopName || view.shopId === shopId ||
            !await restoreTemuShop(api, { tab: page, name: view.name }, { shopId, shopName }, signal).catch(() => null))
          return { status: 'region-shop' };
      }
      await check();
      await api.tabs.update(tab.id, { url: origin + path });
      continue;
    }
    if (url.origin !== origin || (!createPath && url.pathname !== path)) break;
    if (!await confirmTemuPageShop(page, shopName, signal, api, { mallId: shopId })) {
      // The app can redirect after the initial load event.
      const latest = await api.tabs.get(tab.id);
      if (!opened && isTemuAuthentication(latest.pendingUrl || latest.url, region)) continue;
      if (canRestore && latest.windowId === tab.windowId) {
        const dest = new URL(latest.pendingUrl || latest.url);
        if (dest.origin === origin && (sellerHome.has(dest.pathname) || dest.pathname === path && latest.url !== page.url)) continue;
      }
      if (canRestore && !requestedHome &&
          latest.url === page.url && !latest.pendingUrl && latest.windowId === tab.windowId && api.tabs.update) {
        const view = await readIdentity(page);
        // The header and mall selector are updated separately during SSO.
        // Hold back the draft while either one is stale or missing.
        if (view?.status !== 'ready' || !view.name || !view.shopId || view.name === shopName || view.shopId === shopId) {
          if (attemptedLogin && identityWait++ < 6) continue;
          return { status: 'region-shop' };
        }
        await check();
        requestedHome = true;
        await api.tabs.update(tab.id, { url: origin + '/' });
        continue;
      }
      return { status: 'region-shop' };
    }
    await check();
    const notice = await clearTemuNotices(api, page, checkedUrl === page.url ? 0 : 3200);
    checkedUrl = page.url;
    if (notice === 'blocked') return { status: 'blocked' };
    if (notice === 'closed' || notice === 'changed') continue;
    if (notice === 'protected' && !opened && !target.viewOnly) return { status: 'blocked' };
    if (target.viewOnly) return { status: 'view' };
    await check();
    if (!await confirmTemuPageShop(page, shopName, signal, api, { mallId: shopId })) return { status: 'region-shop' };
    if (target.syncOnly) {
      const [read] = await api.scripting.executeScript({ target: targetFrame, func: readFulfillmentResources,
        args: [page.url, kind, region === 'eu' ? [...europe] : [draft.site]] });
      if (!Array.isArray(read?.result)) continue;
      await check();
      if (!await confirmTemuPageShop(page, shopName, signal, api, { mallId: shopId })) return { status: 'region-shop' };
      const current = await api.tabs.get(tab.id);
      if (current.url !== page.url || current.windowId !== tab.windowId || current.pendingUrl) return { status: 'unverified' };
      if (!current.active && api.tabs.remove) await api.tabs.remove(tab.id).catch(() => {});
      return { status: 'synced', resources: read.result };
    }
    const [reply] = await api.scripting.executeScript({ target: targetFrame, func: fulfillmentStep,
      args: [page.url, kind, opened ? draft : { warehouse: draft.warehouse, template: draft.template || '' }, opened] });
    const result = reply?.result;
    if (result === 'opened') {
      opened = true;
      // Private-window identity checks can use most of the first page budget.
      // Give the new form its own load window, still under the overall timeout.
      deadline = Date.now() + 45000;
    } else if (['duplicate', 'review', 'partial', 'invalid-phone'].includes(result)) return { status: result };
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
  const until = async (read, ms = 3000) => {
    const end = Date.now() + ms;
    while (location.href === expectedUrl) {
      const found = read();
      if (found) return found;
      if (Date.now() >= end) break;
      await wait(100);
    }
  };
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
    const prototype = node.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const name = input(warehouse ? '仓库名称' : '模板名称');
  if (!name) return 'wait';
  if (name.value) return 'partial';
  if (warehouse && draft.country) {
    // The region picker and country-specific fields mount after the drawer.
    const country = () => group('国家/地区')?.querySelector('input[data-testid*="select"]');
    if (!await until(() => country()?.value, 1400) && !country()) return 'wait';
  }
  if (!warehouse) write(name, draft.template);
  const select = async (label, allowed) => {
    const field = group(label);
    const box = field && one(all('input[data-testid*="select"]', field));
    if (location.href !== expectedUrl || !box || box.disabled || !allowed.length || all('[role=option]').length) return false;
    box.focus();
    box.click();
    const hit = await until(() => one(all('[role=option]').filter(n => n.dataset.disabled !== 'true' &&
      allowed.includes(text(n).split('\n')[0].trim()))));
    if (location.href !== expectedUrl || !hit) { box.blur(); return false; }
    hit.click();
    await wait(350);
    return true;
  };
  if (warehouse) {
    // Supplier sheets and the workbench often use Chinese names, but Temu's
    // Chinese UI renders the origin selector in English. Never infer origin from site.
    let us = false;
    let uk = false;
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
      us = names.includes('United States');
      uk = names.includes('United Kingdom');
      if (!names.includes(regionBox()?.value) &&
          (!await select('国家/地区', names) || !await until(() => names.includes(regionBox()?.value)))) return 'unverified';
    }
    if (location.href !== expectedUrl) return 'stop';
    const type = draft.type && await until(() => group('仓库类型'));
    if (type && draft.type && !type.querySelector('input:checked'))
      one(all('label', type).filter(n => text(n).split('\n')[0] === draft.type && n.querySelector('input[type=radio]')))?.click();
    await wait(200);
    let partial = Boolean(draft.type && text(group('仓库类型')?.querySelector('input:checked')?.closest('label')).split('\n')[0] !== draft.type);
    write(input('联系人'), draft.contact);
    // Temu's masked phone field consumes one keystroke per change. A bulk
    // value setter leaves only the last digit. Do not type into a moved focus.
    const phone = input('联系方式');
    let digits;
    if (draft.phone && draft.country) {
      digits = draft.phone.normalize('NFKC').replace(/[\s().‐–—-]/gu, '');
      const code = group('联系方式')?.querySelector('input[data-testid*="select"]')?.value.match(/^\+(\d+)/u)?.[1];
      const prefix = code || (us ? '1' : '');
      if (/^(?:\+|00)/u.test(digits)) {
        digits = digits.replace(/^(?:\+|00)/u, '');
        if (!prefix || !digits.startsWith(prefix)) return 'invalid-phone';
        digits = digits.slice(prefix.length);
      } else if (prefix === '1' && /^1\d{10}$/u.test(digits)) digits = digits.slice(1);
      if (!/^\d{5,15}$/u.test(digits) || (us && (digits.length !== 10 || prefix !== '1'))) return 'invalid-phone';
    }
    if (phone && !phone.value && digits) {
      phone.focus();
      let typed = '';
      for (const key of digits) {
        if (location.href !== expectedUrl || document.activeElement !== phone ||
            phone.value.replace(/\D/gu, '') !== typed) return 'partial';
        phone.setSelectionRange(phone.value.length, phone.value.length);
        const event = { key, code: 'Digit' + key, keyCode: key.charCodeAt(0), bubbles: true };
        phone.dispatchEvent(new KeyboardEvent('keydown', event));
        if (document.activeElement !== phone || !document.execCommand('insertText', false, key)) return 'partial';
        phone.dispatchEvent(new KeyboardEvent('keyup', event));
        typed += key;
        await wait(60);
      }
      phone.blur();
    }
    if (draft.country && draft.address && location.href === expectedUrl) {
      const address = input('详细地址');
      const search = group('地址搜索')?.querySelector('input[placeholder*="街道"]');
      let parts = us && draft.address.match(/^([^,]+),\s*([^,]+),\s*([a-z .]+?)\s+(\d{5})(?:,\s*(?:USA|US|United States(?: of America)?|美国))?$/iu);
      if (uk) {
        // UK warehouse records may put the building before the street.
        // Match the postcode + county + town exactly, keeping both street components.
        const fields = draft.address.trim().replace(/,\s*(?:United Kingdom|UK|GB|英国)$/iu, '').split(/\s*,\s*/u);
        const postal = fields.pop().match(/^([a-z]{1,2}\d[\da-z]?)\s*(\d[a-z]{2})$/iu);
        const county = fields.pop();
        const town = fields.pop();
        if (postal && county && town && fields.length && fields.every(Boolean))
          parts = [draft.address, fields.join(', '), town, county, (postal[1] + ' ' + postal[2]).toUpperCase()];
      }
      const manual = parts && one(all('div,span,button,a').filter(n =>
        text(n) === '手动输入地址' && ![...n.children].some(c => text(c) === '手动输入地址')));
      if (address) {
        write(address, draft.address);
        partial ||= address.value !== draft.address;
      } else if (parts && (manual || group('地址邮编'))) {
        const [, street, city, state, zip] = parts;
        const normalize = value => value.trim().toLowerCase().replace(/\s+/gu, ' ');
        const postcode = () => group('地址邮编')?.querySelector('input');
        const area = () => group('省州/城市')?.querySelector('input');
        if (!postcode()) manual?.click();
        const box = await until(postcode);
        if (!box || box.disabled || box.readOnly || box.value || area()?.value) return 'partial';
        const background = !document.hasFocus();
        box.focus();
        box.click();
        if (document.activeElement !== box || !document.execCommand('insertText', false, zip)) return 'partial';
        // This is a search field. The real state and city are bound only
        // after clicking a unique matching suggestion, never the nearest one.
        const exact = normalize([zip, state, city].join(', '));
        const option = await until(() => one(all('[data-testid="beast-core-ellipsis"],[role=option]').filter(n =>
          text(n).startsWith(zip) && normalize(text(n)) === exact &&
          !n.querySelector('[data-testid="beast-core-ellipsis"]') && n.getAttribute('aria-disabled') !== 'true')), 5000);
        // When the incognito window is behind the Bot, Temu clears the
        // search text while still showing the matching result. Only accept
        // that state on the same focused input with the exact unique option.
        const cleared = background && !document.hasFocus() && box.value === '';
        if (!option || postcode() !== box || document.activeElement !== box ||
            (!cleared && box.value !== zip)) return 'partial';
        option.click();
        if (!await until(() => postcode()?.value === zip &&
            normalize(area()?.value || '') === normalize(state + ' / ' + city))) return 'partial';
        const line = await until(() => group('街道/门牌号')?.querySelector('textarea'));
        write(line, street);
        await wait(150);
        partial ||= line?.value !== street || postcode()?.value !== zip || normalize(area()?.value || '') !== normalize(state + ' / ' + city);
      } else if (search && visible(search) && !search.value && !search.disabled && !search.readOnly) {
        search.focus();
        if (document.activeElement === search) document.execCommand('insertText', false, draft.address);
        partial ||= search.value !== draft.address || search.dataset.testid?.includes('select');
      } else partial = true;
    }
    // Choosing country/type remounts the drawer and clears the name. Fill
    // the live empty field last, then verify after Temu's controlled re-render.
    write(input('仓库名称'), draft.warehouse);
    await wait(350);
    if (location.href !== expectedUrl || partial || input('仓库名称')?.value !== draft.warehouse ||
        (draft.contact && !input('联系人')?.value) || (draft.phone && (!digits ||
          input('联系方式')?.value.replace(/\D/gu, '') !== digits))) return 'partial';
  } else {
    if (!await select('发货仓库', [draft.warehouse])) return 'partial';
    const selected = text(group('发货仓库')).split('\n').map(s => s.trim());
    if (!selected.includes(draft.warehouse)) return 'partial';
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

// Serialized by chrome.scripting. Match the destination locally. Never return an address or a contact.
export function readFulfillmentResources(url, kind, sites) {
  if (location.href !== url || document.querySelector('[aria-busy=true]')) return null;
  const text = n => (n?.innerText || n?.textContent || '').trim();
  const warehouse = kind === 'warehouse';
  const label = warehouse ? '仓库名称' : '模板名称';
  const headers = [...document.querySelectorAll('thead tr')].filter(row =>
    [...row.cells].some(cell => text(cell) === label) && row.getClientRects().length);
  if (headers.length !== 1) return null;
  const columns = [...headers[0].cells].map(cell => text(cell).replace(/\s/g, '').toUpperCase());
  const cell = (row, name) => text(row.cells[columns.indexOf(name)]);
  const widget = headers[0].closest('[class*="TB_innerMiddle_"]') ||
    headers[0].closest('[data-testid=beast-core-table]') || headers[0].closest('table');
  const rows = [...widget.querySelectorAll('tbody tr')].filter(row => row.getClientRects().length);
  if (!rows.length && !text(widget).includes('暂无数据')) return null;
  const zh = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
  const en = new Intl.DisplayNames(['en'], { type: 'region' });
  const countries = sites.map(site => ({ site, names: [zh.of(site), en.of(site), site, ...(site === 'GB' ? ['UK'] : [])] }));
  const records = new Map();
  for (const row of rows) {
    const raw = cell(row, warehouse ? '仓库ID' : '模板ID');
    const id = raw.match(warehouse ? /^WH-\d+/ : /^HFT-\d+/)?.[0];
    const name = cell(row, label);
    const coverage = cell(row, warehouse ? '详细地址' : '生效国家/地区');
    const parts = coverage.split(/[,，、;；\n/]+/u).map(s => s.trim().replace(/站$/u, ''));
    // A warehouse address ends with a country, not a destination list. Ignore ambiguous addresses.
    const hits = countries.filter(({ names }) => parts.some(part => names.includes(part)));
    if (!id || !name || !hits.length || (warehouse && hits.length !== 1) ||
        /无法用于发货|不可用|禁用|失效|已停用|未启用|已暂停|已关闭/u.test(text(row))) continue;
    const warehouseName = !warehouse && cell(row, '发货仓库');
    const isDefault = /^(?:默认|默认仓库|默认模板)$/u.test(raw.slice(id.length).trim()) ||
      /^(?:默认|默认仓库|默认模板)$/u.test(cell(row, '默认'));
    for (const { site } of hits) {
      const key = site + ':' + id;
      if (records.has(key)) return null;
      records.set(key, { site, id, name, isDefault, ...(warehouseName && { warehouseName }) });
    }
  }
  return [...records.values()];
}
