// Navigation, then SPA hydration. A slow navigation must not consume the DOM
// readiness window. Bound both stages even if the page loops between states.
export const SELLER_LOADING_MS = 90_000;
export const SELLER_READY_MS = 45_000;

export function tabLoading(tab) {
  return Boolean(tab.pendingUrl || tab.status === 'loading' || !tab.url || tab.url === 'about:blank');
}

export function sellerPageWait({ readyMs = SELLER_READY_MS, loadingMs = SELLER_LOADING_MS } = {}) {
  const started = Date.now();
  const limit = started + loadingMs + readyMs;
  let loading = false;
  let deadline = started + readyMs;
  return busy => {
    const now = Date.now();
    if (loading !== busy) {
      loading = busy;
      deadline = Math.min(limit, now + (busy ? loadingMs : readyMs));
    }
    return now < deadline;
  };
}
