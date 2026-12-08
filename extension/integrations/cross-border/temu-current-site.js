import { inspectHostedSellerPage } from '../../flows/temu/hosted/sessions.js';
import { normalizeShopName } from './temu-shop.js';

const sellerOrigins = ['https://agentseller.temu.com', 'https://agentseller-us.temu.com', 'https://agentseller-eu.temu.com'];
const sellerPages = /^\/(?:goods\/list|activity\/marketing-activity)\/?$/u;

// Runs in the seller page. A seller site's list filter or its selected region
// can identify the active market. The new-product form has no such authority.
export function inspectTemuSellerSite({ includeRegion = false } = {}) {
  if (window.top !== window || !/^https:\/\/agentseller(?:-us|-eu)?\.temu\.com$/u.test(location.origin) ||
      !/^\/(?:goods\/list|activity\/marketing-activity)\/?$/u.test(location.pathname)) return '';
  const visible = node => node.getClientRects().length > 0 &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const clean = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const labelOf = node => clean(node?.innerText ?? node?.textContent);
  const regionItems = [...document.querySelectorAll('[class*="__drItem___"]')].filter(visible);
  const visibleRegions = new Set(regionItems.map(labelOf));
  const geographicPicker = ['全球', '美国', '欧区'].every(label => visibleRegions.has(label));
  const regions = geographicPicker ? regionItems.filter(node => node.matches('[class*="__active___"],[aria-selected="true"],[aria-current="true"]')) : [];
  const region = regions.length === 1 ? labelOf(regions[0]) : '';
  const usaRegion = region === '美国' || (!region && location.origin === 'https://agentseller-us.temu.com');

  const selector = 'select,[data-testid="beast-core-select-header"],[role="combobox"]';
  const filters = new Set();
  const labels = [...document.querySelectorAll('label,[data-field-label],[class*="Form_itemLabelContent_"],span,div')]
    .filter(node => node.childElementCount <= 1 &&
      !node.closest('table,[role="grid"],[role="listbox"],[role="dialog"],[aria-modal="true"]') &&
      /^(?:经营)?站点\s*[:：]?$/u.test(labelOf(node)) && visible(node));
  for (const label of labels) {
    for (let holder = label.parentElement, depth = 0; holder && holder !== document.body && depth < 4; holder = holder.parentElement, depth++) {
      if (holder.querySelector('table,[role="grid"],[role="dialog"]')) break;
      const controls = [...holder.querySelectorAll(selector)].filter(visible);
      if (!controls.length) continue;
      const select = controls.filter(node => !controls.some(inner => node !== inner && node.contains(inner)));
      if (select.length !== 1) break;
      const control = select[0];
      const wrapper = control.closest('[role="combobox"],[class*="ST_outerWrapper_"]') || control;
      if (wrapper.querySelector('[aria-expanded="true"]') || wrapper.matches('[aria-expanded="true"]')) break;
      const native = control.selectedOptions?.length === 1 ? control.selectedOptions[0] : null;
      const chosen = control.querySelector('[class*="ST_selectValueSingle_"],[class*="ST_selectValue_"]');
      const input = control.matches('input') ? control : control.querySelector('input');
      const value = clean(native?.textContent || chosen?.textContent || input?.value);
      if (value && input !== document.activeElement && !/^(?:全部|请选择|全球|欧区|所有站点|all(?: sites)?|select)$/iu.test(value)) filters.add(value);
      break;
    }
  }
  if (filters.size > 1) return '';
  const [market] = filters;
  if (usaRegion && market && !/^(?:美国(?:站)?|US|USA|United States)$/iu.test(market)) return '';
  if (market) return market;
  if (usaRegion) return '美国站';
  return includeRegion && (region === '全球' || region === '欧区') ? region : '';
}

export async function readCurrentSellerSite(api, seller, signal, { includeRegion = false } = {}) {
  const allowed = await Promise.all(sellerOrigins.map(async origin =>
    await api.permissions.contains({ origins: [origin + '/*'] }).catch(() => false) ? origin + '/*' : null));
  const urls = allowed.filter(Boolean);
  if (!urls.length) return '';
  const tabs = await api.tabs.query({ windowId: seller.tab.windowId, url: urls }).catch(() => []);
  const candidates = tabs.filter(tab => {
    if (!tab.url || tab.pendingUrl || tab.status === 'loading') return false;
    try {
      const url = new URL(tab.url);
      return urls.includes(url.origin + '/*') && sellerPages.test(url.pathname);
    } catch { return false; }
  }).sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const tab = candidates[0];
  if (!tab) return '';
  const execute = (func, args = []) => api.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, func, args });
  signal?.throwIfAborted();
  const [before] = await execute(inspectHostedSellerPage, ['temu', { identityOnly: true }]).catch(() => []);
  if (before?.result?.status !== 'ready' || normalizeShopName(before.result.name) !== normalizeShopName(seller.name)) return '';
  const [market] = await execute(inspectTemuSellerSite, [{ includeRegion }]).catch(() => []);
  if (!market?.result) return '';
  const [after] = await execute(inspectHostedSellerPage, ['temu', { identityOnly: true }]).catch(() => []);
  const live = await api.tabs.get(tab.id).catch(() => null);
  signal?.throwIfAborted();
  return live?.url === tab.url && !live.pendingUrl && after?.result?.status === 'ready' &&
    normalizeShopName(after.result.name) === normalizeShopName(seller.name) ? market.result : '';
}
