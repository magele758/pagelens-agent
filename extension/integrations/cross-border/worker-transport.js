export const CGW_WORKER_CONTENT_TYPE = 'application/x-kj-worker+json';
const TEST2_ORIGIN = 'https://10.2.31.12:21006';
const WORKBENCH_PATH = '/ai-shop-cross-country/';
const TEST2_WORKER_BASE = TEST2_ORIGIN + '/aipaas-cgw/ai-agent-node/api/worker';
const WORKER_ROUTES = new Set(['pair', 'next', 'renew', 'complete', 'progress', 'inventory-snapshot']);

export function usesTest2Session(base) {
  return base === TEST2_WORKER_BASE;
}

export function gatewayWorkerBody(token, input) {
  // The gateway logs headers and paths. Keep Worker credentials in the body.
  return token + '\n' + JSON.stringify(input);
}

function isTest2Workbench(value) {
  if (!value) return false;
  const url = new URL(value);
  return url.origin === TEST2_ORIGIN && url.pathname.startsWith(WORKBENCH_PATH);
}

// Runs in the extension's isolated world in the workbench tab.
async function requestInWorkbench({ origin, workbenchPath, requestId, path, body, contentType, timeout }) {
  if (location.origin !== origin || !location.pathname.startsWith(workbenchPath)) return;
  const requests = globalThis.__pageLensTest2WorkerRequests ??= new Map();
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
  return async (url, options, timeout) => {
    if (!url.startsWith(TEST2_WORKER_BASE + '/')) return directFetch(url, options);
    const route = url.slice(TEST2_WORKER_BASE.length + 1);
    if (!WORKER_ROUTES.has(route)) throw new Error('未知的测 2 派单操作。');

    const { signal, headers, body } = options;
    signal.throwIfAborted();
    const tabs = await api.tabs.query({ url: 'https://10.2.31.12' + WORKBENCH_PATH + '*' });
    const candidates = tabs.filter(tab => Number.isInteger(tab.id) && !tab.discarded && !tab.incognito &&
      isTest2Workbench(tab.url) && (!tab.pendingUrl || isTest2Workbench(tab.pendingUrl)));
    const tab = candidates.find(tab => tab.active) || candidates[0];
    if (!tab) throw new Error('请打开并登录测 2 跨境工作台，保持该标签页打开。');
    signal.throwIfAborted();

    const request = { origin: TEST2_ORIGIN, workbenchPath: WORKBENCH_PATH, requestId: crypto.randomUUID() };
    const inject = fields => api.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', func: requestInWorkbench,
      args: [{ ...request, ...fields }],
    });
    const abort = () => { void inject({}).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const path = url.slice(TEST2_ORIGIN.length);
      const [reply] = await inject({ path, body, contentType: headers['Content-Type'], timeout }).catch(() => []);
      if (reply?.result) {
        const { status, body: text } = reply.result;
        return new Response(text || null, { status });
      }
      signal.throwIfAborted();
      throw new Error('测 2 工作台连接中断，请确认该标签页仍打开且已登录。');
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}
