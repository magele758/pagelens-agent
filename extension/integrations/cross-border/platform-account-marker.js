(() => {
  const edition = '0-6';
  const workbenchPath = '/ai-shop-cross-country';
  const { origin, pathname, protocol, hostname, port } = location;
  if (![workbenchPath, workbenchPath + '/'].includes(pathname)) return;
  const manifestDeclaresDynamicHttpsHost = () => {
    if (protocol !== 'https:' || !hostname) return false;
    const rawHost = hostname.toLowerCase();
    const normalizedHost = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
    let manifest;
    try { manifest = chrome.runtime?.getManifest?.(); } catch { return false; }
    if (!manifest || typeof manifest !== 'object') return false;
    const patterns = [
      ...(Array.isArray(manifest.externally_connectable?.matches) ? manifest.externally_connectable.matches : []),
      ...(Array.isArray(manifest.content_scripts)
        ? manifest.content_scripts.flatMap(script => Array.isArray(script?.matches) ? script.matches : [])
        : []),
    ];
    return patterns.some(pattern => {
      const match = /^https:\/\/(\[[0-9a-f:]+\]|[^/:*\s]+)\/ai-shop-cross-country\*?$/iu.exec(String(pattern || ''));
      return Boolean(match && match[1].toLowerCase() === normalizedHost);
    });
  };
  const exactDefaultAllowed = origin === 'https://allinone.uban360.com' ||
    origin === 'https://10.2.31.12:21006' ||
    (protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(hostname) && port === '3012');
  const dynamicCandidate = !exactDefaultAllowed && manifestDeclaresDynamicHttpsHost();
  if (!exactDefaultAllowed && !dynamicCandidate) return;

  const currentDocument = document;
  const current = () => document === currentDocument && location.origin === origin && location.pathname === pathname;

  function activate() {
    // Install recovery can race the static document_idle script.
    if (!current() || globalThis.__plWorkbenchRuntime === chrome.runtime) return;
    globalThis.__plWorkbenchRuntime = chrome.runtime;
  const workerRoutes = ['workbench-pair', 'pair', 'next', 'renew', 'complete', 'progress', 'inventory-snapshot', 'shop-ops-sync', 'device-scope'];
  const workerRequests = new Map();
  const mediaMaxBytes = 8 * 1024 * 1024;
  const mediaFrame = /^[A-Za-z0-9_-]{43}\n\{"index":(?:[0-9]|1[0-9]|2[0-3])\}$/u;
  const workbookSourceFields = {
    shops: [], list: ['shopId'], save: ['shopId', 'kind', 'url'], remove: ['shopId', 'sourceId'],
    read: ['shopId', 'sourceId', 'sessionId'], 'association-originals': ['shopId', 'sessionId'],
    'preview-association': ['shopId', 'sessionId', 'catalog', 'pricing'],
    'bind-base': ['shopId', 'previewId', 'style'], 'bound-base': ['shopId'],
    'base-asset': ['shopId', 'sessionId', 'purpose'],
  };
  const pricingProfileFields = {
    list: [], 'list-platform': [], 'register-current': ['shopId', 'shopName', 'sourceUrl'],
    read: ['shopId', 'shopName'], product: ['shopId', 'shopName', 'identityType', 'identity'],
    save: ['shopId', 'shopName', 'revision', 'sourceUrl', 'decrement', 'workbookMinimumCny'],
    sync: ['shopId', 'shopName', 'revision', 'syncSource'], status: ['shopId', 'shopName'],
    extract: ['shopId', 'shopName', 'revision'],
  };
  const hasFields = (input, fields) => Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));
  const workbookReferenceShape = input => input && typeof input === 'object' && !Array.isArray(input) &&
    hasFields(input, [...(Object.hasOwn(input, 'file')
      ? ['file', ...(Object.hasOwn(input, 'sourceId') ? ['sourceId'] : [])] : ['taskId', 'sourceId']),
    ...(Object.hasOwn(input, 'sheet') ? ['sheet'] : [])]);

  function isAllowedShopPricingFrame(body) {
    // The worker checks field values before dispatch. The isolated receiver only forwards these operations.
    if (typeof body !== 'string' || body.length > 4096 || !/^[A-Za-z0-9_-]{43}\n/u.test(body)) return false;
    try {
      const input = JSON.parse(body.slice(44));
      if (input?.action === 'launch-temu-inventory') return hasFields(input, ['action', 'sessionId', 'shopName', 'cacheMode']) &&
        typeof input.sessionId === 'string' && /^[A-Za-z0-9._:-]{1,192}$/u.test(input.sessionId) &&
        typeof input.shopName === 'string' && input.shopName.length > 0 && input.shopName.length <= 120 &&
        ['auto', 'full'].includes(input.cacheMode);
      if (input?.action === 'launch-temu-operations-probe') return Object.keys(input).length === 2 &&
        typeof input.sessionId === 'string' && /^[A-Za-z0-9._:-]{1,192}$/u.test(input.sessionId);
      if (input?.action === 'launch-pod-shop-probe') return hasFields(input,
        ['action', 'shopId', 'shopName', 'site', 'sessionId', 'productIds', 'minimumCny', 'workbookProduct',
          ...(Object.hasOwn(input, 'browserDrafts') ? ['browserDrafts'] : [])]);
      if (input?.action === 'resume-pod-listing') return hasFields(input,
        ['action', 'sessionId', 'draftId', 'priceCny', 'quantity', 'followupNotBefore',
          ...(Object.hasOwn(input, 'recovery') ? ['recovery', 'recoveryTaskId'] : [])]);
      if (Object.hasOwn(pricingProfileFields, input?.action)) {
        const allowed = pricingProfileFields[input.action];
        return Object.keys(input).every(field => field === 'action' || allowed.includes(field)) &&
          (!allowed.includes('shopId') || typeof input.shopId === 'string' && /^[1-9][0-9]{0,23}$/u.test(input.shopId));
      }
      if (input?.action !== 'workbook-sources' || typeof input.operation !== 'string' ||
          !Object.hasOwn(workbookSourceFields, input.operation)) return false;
      if (input.operation === 'read' && Object.hasOwn(input, 'sheet')) return typeof input.sheet === 'string' &&
        input.sheet.length <= 120 && Boolean(input.sheet.trim()) && !/[\u0000-\u001f\u007f]/u.test(input.sheet) &&
        hasFields(input, ['action', 'operation', ...workbookSourceFields.read, 'sheet']);
      if (input.operation === 'preview-association') return workbookReferenceShape(input.catalog) && workbookReferenceShape(input.pricing) &&
        hasFields(input, ['action', 'operation', ...workbookSourceFields[input.operation], ...(Object.hasOwn(input, 'style') ? ['style'] : [])]);
      if (input.operation === 'base-asset') return hasFields(input, ['action', 'operation', ...workbookSourceFields[input.operation],
        ...(Object.hasOwn(input, 'style') ? ['style'] : []), ...(Object.hasOwn(input, 'sheet') ? ['sheet', 'cell'] : [])]);
      return hasFields(input, ['action', 'operation', ...workbookSourceFields[input.operation]]);
    } catch {
      return false;
    }
  }

  function identify() {
    const values = document.cookie.split(';').map(item => item.trim()).filter(item => item.startsWith('identify='));
    if (!values.length) return '0';
    return values.length === 1 && /^identify=[01]$/u.test(values[0]) ? values[0].slice(-1) : null;
  }
  function id(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const text = String(value);
    return text === '*' ? '' : text;
  }
  async function readScope() {
    const mode = identify();
    if (!current() || !mode) return null;
    try {
      const response = await fetch('/aipaas-cgw/baas-authlink-facade/user/getUserInfo', {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000),
      });
      if (response.status !== 200 || response.redirected) return null;
      const data = await response.json();
      if (!current() || identify() !== mode || data?.success === false ||
          !['0', '200'].includes(String(data?.code))) return null;
      const userId = id(data.data?.uid ?? data.data?.userId);
      const tenantId = mode === '0' ? '0' : id(data.data?.orgCode);
      if (!userId || !tenantId || (mode === '1' && tenantId === '0')) return null;
      return { userId, tenantId, identify: mode, edition };
    } catch {
      return null;
    }
  }

  async function readMedia(response) {
    if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > mediaMaxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const reader = response.body.getReader();
    let size = 0;
    let binary = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return btoa(binary);
        size += value.byteLength;
        if (size > mediaMaxBytes) return null;
        for (let offset = 0; offset < value.byteLength; offset += 16384)
          binary += String.fromCharCode(...value.subarray(offset, offset + 16384));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async function workerRequest({ requestId, route, body, contentType, timeout }) {
    const controller = new AbortController();
    workerRequests.set(requestId, controller);
    try {
      const response = await fetch('/aipaas-cgw/ai-agent-node/api/worker/' + route, {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': contentType }, body,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
      });
      const data = route === 'media' ? { media: await readMedia(response) } : { body: await response.text() };
      return current() ? { status: response.status, ...data } : null;
    } catch {
      return null;
    } finally {
      workerRequests.delete(requestId);
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || !current() ||
        message?.origin !== origin || message.pathname !== pathname) return false;
    if (message.type === 'pl.crossBorder.platform-account-scope') {
      void readScope().then(respond, () => respond(null));
      return true;
    }
    if (message.type !== 'pl.crossBorder.workbench-worker-request' ||
        !/^[a-f0-9-]{36}$/u.test(message.requestId || '')) return false;
    if (message.abort === true) {
      workerRequests.get(message.requestId)?.abort();
      respond(null);
      return false;
    }
    const media = message.route === 'media' && message.contentType === 'application/x-kj-worker+json' &&
      typeof message.body === 'string' && mediaFrame.test(message.body) && message.timeout <= 20000;
    const taskCenter = message.route === 'task-center' && message.contentType === 'application/x-kj-worker+json' &&
      typeof message.body === 'string' && message.body.length <= 4096;
    const shopPricing = message.route === 'shop-pricing' && message.contentType === 'application/x-kj-worker+json' &&
      isAllowedShopPricingFrame(message.body);
    if (workerRequests.has(message.requestId) || (!workerRoutes.includes(message.route) && !taskCenter && !shopPricing && !media) ||
        !['application/json', 'application/x-kj-worker+json'].includes(message.contentType) ||
        (message.route === 'workbench-pair' && message.contentType !== 'application/json') ||
        typeof message.body !== 'string' || message.body.length > 512 * 1024 ||
        !Number.isSafeInteger(message.timeout) || message.timeout < 1 || message.timeout > 120000) return false;
    void workerRequest(message).then(respond);
    return true;
  });

  const marker = document.createElement('meta');
  marker.name = 'pagelens-cross-border-extension';
  marker.content = chrome.runtime.id;
  marker.dataset.workbenchConnect = '1';
  marker.dataset.existingAccountLogin = '1';
  for (const stale of document.head.querySelectorAll?.('meta[name="pagelens-cross-border-extension"]') || []) {
    if (stale.content === chrome.runtime.id) stale.remove();
  }
  document.head.append(marker);
  void chrome.runtime.sendMessage({ type: 'pl.crossBorder.workbench-ready' }).catch(() => {});
  }

  if (exactDefaultAllowed) {
    activate();
  } else if (typeof chrome.runtime?.sendMessage === 'function') {
    // Dynamic manifest match patterns strip ports; verify the exact origin + port with the SW first.
    void Promise.resolve(chrome.runtime.sendMessage({
      type: 'pl.crossBorder.workbench-allow-origin',
      origin,
      pathname,
    })).then(reply => {
      if (reply?.allowed === true) activate();
    }).catch(() => {});
  }
})();
