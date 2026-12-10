import { isCreatedTemuProductUrl } from './temu-created-product.js';

// Used only on the official product-list redirect of an already dispatched publish.
export async function temuCreatedQueryPage({ href, expectedMallId, shopName, sellerSku, token, action }) {
  const stateKey = 'pagelensTemuCreatedProductQuery';
  const onPage = () => window === window.top && location.origin === 'https://agentseller.temu.com' &&
    location.pathname === '/goods/list' && location.href === href;
  const normalize = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const text = element => normalize(element?.innerText || element?.textContent);
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden');
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const unique = values => values.length === 1 ? values[0] : null;
  const available = button => visible(button) && !button.matches(':disabled,[disabled],[aria-disabled="true"]');
  const blocked = () => all('[role="dialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]').length > 0;
  function sellerIsCurrent() {
    const ids = new Set(document.cookie.split(';').flatMap(value => {
      const match = /^mallid=(.*)$/u.exec(value.trim());
      if (!match) return [];
      try { return [decodeURIComponent(match[1]).trim()]; } catch { return ['invalid']; }
    }));
    return ids.size === 1 && ids.has(expectedMallId) &&
      all('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
        .some(node => text(node) === normalize(shopName));
  }
  if (!onPage() || !sellerIsCurrent() || blocked() || !/^[1-9]\d{0,31}$/u.test(expectedMallId || '') ||
      !/^[\p{L}\p{N}._-]{1,64}$/u.test(sellerSku || '') || !/^[a-f\d-]{36}$/u.test(token || '')) return { ok: false };

  const field = unique(all('[class*="__row_field___"]').filter(node => text(node.previousElementSibling) === '货号'));
  const form = field?.closest('[class*="__twf-form-wrap___"]');
  const mode = field && all('[role="combobox"],span,div,button', field)
    .some(node => text(node).replace(/\s+/gu, '') === 'SKU(精准查询)');
  const input = field && unique(all('input[placeholder="多个查询请空格或逗号依次输入"]', field));
  const query = form && unique(all('[class*="__col-query-btn-wrapper___"]', form));
  const button = query && unique(all('button', query).filter(node => text(node) === '查询'));
  if (!form || !mode || !input || !button || input.matches(':disabled,[readonly],[type=hidden]')) return { ok: false };

  const peers = () => all('input,textarea,select,[role="combobox"]', form).filter(node => !field.contains(node));
  const snapshot = nodes => JSON.stringify(nodes.map(node =>
    [node.value ?? '', node.checked === true, node.getAttribute('aria-checked'), node.getAttribute('aria-selected'), text(node)]));
  const claim = globalThis[stateKey];
  const sameQuery = candidate => {
    const controls = peers();
    return candidate?.token === token && candidate.href === href && candidate.input === input &&
      candidate.button === button && candidate.form === form && candidate.expires > Date.now() &&
      !candidate.changed && input.value === sellerSku && controls.length === candidate.peers.length &&
      controls.every((node, index) => node === candidate.peers[index]) && snapshot(controls) === candidate.snapshot;
  };
  if (action === 'check') return { ok: claim?.clicks > 0 && sameQuery(claim) };
  if (action === 'retry-counter') {
    const compact = node => text(node).replace(/\s+/gu, '');
    const counters = new Set(all('div[class*="TAB_tabItem_"],div[class*="TAB_lineLabel_"]').map(compact));
    const pagination = all('li[class*="PGT_totalText_"]').map(compact);
    if (claim?.clicks !== 1 || !sameQuery(claim) || !available(button) ||
        !counters.has('全部0') || !counters.has('未发布到站点0') ||
        [...counters].some(value => /^(?:全部|未发布到站点)[1-9]\d*$/u.test(value)) ||
        pagination.length !== 1 || pagination[0] !== '共有1条') return { ok: false };
    return clickQuery(claim);
  }
  if (action !== 'start' || input.value !== '' || claim?.expires > Date.now()) return { ok: false };
  const peerControls = peers();
  if (peerControls.some(node => node.matches('input:not([type]),input[type="text"],input[type="search"],textarea') &&
      !node.readOnly && Boolean(node.value))) return { ok: false };

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setter) return { ok: false };
  const events = new AbortController();
  const next = { token, href, form, input, button, peers: peerControls, snapshot: snapshot(peerControls),
    changed: false, clicks: 0, clicking: false, typing: false, expires: Date.now() + 20_000 };
  globalThis[stateKey] = next;
  const clear = () => {
    events.abort();
    if (globalThis[stateKey] === next) delete globalThis[stateKey];
  };
  const expiry = setTimeout(clear, 20_000);
  for (const type of ['input', 'change', 'keydown', 'click']) form.addEventListener(type, event => {
    const ownInput = !event.isTrusted && next.typing && event.target === input && ['input', 'change'].includes(event.type);
    const ownQuery = !event.isTrusted && next.clicking && event.target === button && event.type === 'click';
    if (!ownInput && !ownQuery) next.changed = true;
  }, { capture: true, signal: events.signal });

  try {
    next.typing = true;
    try {
      setter.call(input, sellerSku);
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      if (input.isConnected) input.dispatchEvent(new Event('change', { bubbles: true }));
    } finally {
      next.typing = false;
    }
    const deadline = Date.now() + 420;
    do {
      if (!onPage() || !sellerIsCurrent() || blocked() || !sameQuery(next)) return { ok: false };
      if (available(button)) return clickQuery(next);
      await new Promise(resolve => setTimeout(resolve, 30));
    } while (Date.now() < deadline);
    return { ok: false };
  } finally {
    if (!next.clicks || next.changed) {
      clearTimeout(expiry);
      clear();
    }
  }

  function clickQuery(candidate) {
    // Increment before invoking the page so a failed callback cannot repeat the same read-only query.
    candidate.clicks++;
    candidate.clicking = true;
    try {
      button.click();
      return { ok: !candidate.changed };
    } finally {
      candidate.clicking = false;
    }
  }
}

export async function queryCreatedTemuSku(tabId, href, scope, signal, api, ticket, { retryCounters = false } = {}) {
  if (retryCounters && !ticket) return null;
  if (!isCreatedTemuProductUrl(href, scope.productId)) return null;
  signal?.throwIfAborted();
  const tab = await api.tabs.get(tabId);
  if (tab?.url !== href || tab.pendingUrl) return null;
  const token = ticket?.token || crypto.randomUUID();
  const [reply] = await api.scripting.executeScript({
    target: ticket ? { tabId, documentIds: [ticket.documentId] } : { tabId, frameIds: [0] },
    func: temuCreatedQueryPage, args: [{ href, expectedMallId: scope.expectedMallId,
      shopName: scope.shopName, sellerSku: scope.sellerSku, token, action: retryCounters ? 'retry-counter' : ticket ? 'check' : 'start' }],
  });
  signal?.throwIfAborted();
  const current = await api.tabs.get(tabId);
  if (current?.url !== href || current.pendingUrl || reply?.frameId !== 0 || !reply.documentId ||
      (ticket && reply.documentId !== ticket.documentId) || reply.result?.ok !== true) return null;
  return { token, documentId: reply.documentId };
}
