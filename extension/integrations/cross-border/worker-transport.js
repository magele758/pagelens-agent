import { isAllowedShopPricingFrame, isWorkbenchPage } from './platform-account-bridge.js';

export const CGW_NODE_PATH = '/aipaas-cgw/ai-agent-node';
export const CGW_WORKER_CONTENT_TYPE = 'application/x-kj-worker+json';
export const WORKER_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
export const WORKER_MEDIA_TIMEOUT = 20000;
const WORKER_ROUTES = new Set(['pair', 'next', 'renew', 'complete', 'progress', 'inventory-snapshot', 'shop-ops-sync', 'device-scope']);
const contentRegistryKey = 'pl.crossBorderWorker.workbenchDocuments';
const contentMessage = 'pl.crossBorder.workbench-worker-request';
const mediaMaximumBase64Length = Math.ceil(WORKER_MEDIA_MAX_BYTES / 3) * 4;
const mediaBody = /^[A-Za-z0-9_-]{43}\n\{"index":(?:[0-9]|1[0-9]|2[0-3])\}$/u;

function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}

export function workbenchEndpoint(value, base) {
  if (!value?.trim()) return '';
  const url = parseUrl(value.trim());
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.origin !== new URL(base).origin) {
    throw new Error('请输入与派单地址同源的 HTTPS 工作台地址。');
  }
  return url.origin + url.pathname.replace(/\/+$/u, '');
}

export function gatewayWorkerBody(token, input) {
  // The gateway logs headers and paths. Keep Worker credentials in the body.
  return token + '\n' + JSON.stringify(input);
}

// Runs in the extension's isolated world in the workbench tab.
async function requestInWorkbench({ origin, workbenchPath, requestId, path, body, contentType, timeout }) {
  if (location.origin !== origin || location.pathname.replace(/\/+$/u, '') !== workbenchPath) return;
  const requests = globalThis.__pageLensWorkerRequests ??= new Map();
  if (!path) {
    requests.get(requestId)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(requestId, controller);
  try {
    const response = await fetch(origin + path, {
      method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': contentType }, body,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
    });
    return { status: response.status, body: await response.text() };
  } catch {
    return;
  } finally {
    requests.delete(requestId);
  }
}

export function createWorkerFetcher(api, directFetch = fetch) {
  return async (url, options, { workbenchUrl, timeout } = {}) => {
    if (!workbenchUrl) return directFetch(url, options);
    const endpoint = new URL(url);
    const workbench = new URL(workbenchEndpoint(workbenchUrl, endpoint.origin));
    const route = endpoint.pathname.split('/').at(-1);
    if (!WORKER_ROUTES.has(route) || !endpoint.pathname.endsWith('/api/worker/' + route) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('未知的工作台派单操作。');
    }
    const workbenchPath = workbench.pathname.replace(/\/+$/u, '');
    const matches = value => {
      const page = value && parseUrl(value);
      return page && page.origin === workbench.origin && page.pathname.replace(/\/+$/u, '') === workbenchPath;
    };

    const { signal, headers, body } = options;
    signal.throwIfAborted();
    const tabs = await api.tabs.query({ url: 'https://' + workbench.hostname + '/*' });
    const candidates = tabs.filter(tab => Number.isInteger(tab.id) && !tab.discarded && !tab.incognito &&
      matches(tab.url) && (!tab.pendingUrl || matches(tab.pendingUrl)));
    const tab = candidates.find(tab => tab.active) || candidates[0];
    if (!tab) throw new Error('请打开并登录已配置的工作台，保持该标签页打开。');
    signal.throwIfAborted();

    const request = { origin: workbench.origin, workbenchPath, requestId: crypto.randomUUID() };
    const inject = fields => api.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', func: requestInWorkbench,
      args: [{ ...request, ...fields }],
    });
    const abort = () => { void inject({}).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const [reply] = await inject({ path: endpoint.pathname, body, contentType: headers['Content-Type'], timeout }).catch(() => []);
      if (reply?.result) {
        const { status, body: text } = reply.result;
        return new Response(text || null, { status });
      }
      signal.throwIfAborted();
      throw new Error('工作台连接中断，请确认该标签页仍打开且已登录。');
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}

// Registered static content scripts relay only the fixed same-origin worker API.
// No browser host grant or workbench-page script receives the worker token.
export function createContentWorkbenchTransport(api) {
  const storage = api.storage.session;
  let registering = Promise.resolve();
  const documents = async () => (await storage.get(contentRegistryKey))[contentRegistryKey] || [];
  const recordOf = ({ page, tabId, documentId }) => ({
    origin: page.origin, pathname: page.pathname, tabId, documentId,
  });
  const exactPage = (document, page) => document.origin === page.origin &&
    document.pathname.replace(/\/$/u, '') === page.pathname.replace(/\/$/u, '');

  function register(sender) {
    const document = recordOf(sender);
    registering = registering.catch(() => {}).then(async () => {
      const previous = (await documents()).filter(row => row.tabId !== document.tabId);
      await storage.set({ [contentRegistryKey]: [document, ...previous].slice(0, 6) });
    });
    return registering;
  }

  async function request(url, options, { workbenchUrl, source, timeout }) {
    const page = parseUrl(workbenchUrl);
    const endpoint = new URL(url);
    const route = endpoint.pathname.split('/').at(-1);
    const { method, signal, body, headers } = options;
    const contentType = headers?.['Content-Type'];
    const media = route === 'media' && method === 'POST' && contentType === CGW_WORKER_CONTENT_TYPE &&
      typeof body === 'string' && mediaBody.test(body) && timeout <= WORKER_MEDIA_TIMEOUT;
    const taskCenter = route === 'task-center' && source && method === 'POST' && contentType === CGW_WORKER_CONTENT_TYPE;
    const shopPricing = route === 'shop-pricing' && source && method === 'POST' &&
      contentType === CGW_WORKER_CONTENT_TYPE && isAllowedShopPricingFrame(body);
    if (!isWorkbenchPage(page) || endpoint.origin !== page.origin || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || endpoint.pathname !== CGW_NODE_PATH + '/api/worker/' + route ||
        (!WORKER_ROUTES.has(route) && !(route === 'workbench-pair' && source) && !taskCenter && !shopPricing && !media)) {
      throw new Error('未知的工作台派单操作。');
    }
    await registering;
    signal.throwIfAborted();
    const targets = (source ? [recordOf(source)] : await documents()).filter(row => exactPage(row, page));
    for (const document of targets) {
      signal.throwIfAborted();
      const requestId = crypto.randomUUID();
      const { tabId, documentId, origin, pathname } = document;
      const send = message => api.tabs.sendMessage(tabId, {
        type: contentMessage, origin, pathname, requestId, ...message,
      }, { documentId });
      const abort = () => { void send({ abort: true }).catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        const reply = await send({ route, body, contentType, timeout });
        signal.throwIfAborted();
        if (reply && Number.isInteger(reply.status)) {
          if (!media) return new Response(reply.body || null, { status: reply.status });
          const data = reply.media;
          if (typeof data !== 'string' || !data || data.length > mediaMaximumBase64Length)
            return new Response(null, { status: reply.status });
          const bytes = atob(data);
          const output = bytes.length <= WORKER_MEDIA_MAX_BYTES ? Uint8Array.from(bytes, value => value.charCodeAt(0)) : null;
          return new Response(output, { status: reply.status });
        }
        break;
      } catch (error) {
        signal.throwIfAborted();
        // No receiver is the only failure that proves this request was never handled.
        if (!/Receiving end does not exist|No tab with id|No document with id/u.test(error?.message || '')) break;
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    throw new Error('工作台连接中断，请确认该标签页仍打开且已登录。');
  }

  return { register, request };
}

export function usesGatewaySession(base) {
  const url = new URL(base);
  return url.protocol === 'https:' && url.href === url.origin + CGW_NODE_PATH + '/api/worker';
}
