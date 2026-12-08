export const CGW_NODE_PATH = '/aipaas-cgw/ai-agent-node';
export const CGW_WORKER_CONTENT_TYPE = 'application/x-kj-worker+json';
const WORKER_ROUTES = new Set(['pair', 'next', 'renew', 'complete', 'progress', 'inventory-snapshot', 'device-scope']);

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

export function usesGatewaySession(base) {
  const url = new URL(base);
  return url.protocol === 'https:' && url.href === url.origin + CGW_NODE_PATH + '/api/worker';
}
