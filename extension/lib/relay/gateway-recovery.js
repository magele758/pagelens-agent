// Only the test gateway needs browser navigation to refresh its session.
// No token, cookie or redirect URL is passed to the tab.
export const TEST_GATEWAY = "https://10.2.31.12:21006/aipaas-cgw/ai-agent-node";
const OPS = TEST_GATEWAY + "/ai-agent-web/ops";
const RETRY_KEY = "pagelens.relay.test2RecoveryAfter";
const COOLDOWN = 10 * 60_000;

export function createGatewayRecovery({ chromeApi, sessionStorage, now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  let failures = 0;
  let retryAfter = 0;
  let running = false;
  let status = "";
  const reset = () => { failures = 0; status = ""; };

  async function check({ baseUrl, probe, eligible, retry, publish }) {
    if (running) return;
    if (baseUrl !== TEST_GATEWAY || !eligible() || probe?.loggedIn || !probe?.failure) {
      reset();
      return;
    }
    if (probe.failure === "login") {
      failures = 0;
      status = "login";
      return;
    }
    failures++;
    if (failures < 3) {
      status = "checking";
      return;
    }
    running = true;
    let owned;
    let blocked = false;
    const tabs = chromeApi?.tabs;
    const errors = chromeApi?.webNavigation?.onErrorOccurred;
    let target;
    function onError(ev) {
      if (ev.frameId === 0 && ev.url === OPS && ev.tabId === target && ev.error?.startsWith("net::ERR_CERT_")) {
        blocked = true;
      }
    }
    try {
      if (sessionStorage) retryAfter = Math.max(retryAfter, Number(await sessionStorage.get(RETRY_KEY)) || 0);
      if (!eligible()) return;
      if (now() < retryAfter || !tabs || globalThis.navigator?.onLine === false) {
        if (status !== "certificate") status = "network";
        return;
      }
      retryAfter = now() + COOLDOWN;
      if (sessionStorage) await sessionStorage.set(RETRY_KEY, retryAfter);
      status = "recovering";
      await publish();
      const existing = (await tabs.query({ url: "https://10.2.31.12/*" }))
        .find(tab => tab.url === OPS && !tab.pendingUrl && !tab.discarded);
      if (!eligible()) return;
      errors?.addListener(onError);
      if (existing) {
        target = existing.id;
        const live = await tabs.get(target);
        if (!eligible() || live.url !== OPS || live.pendingUrl) return;
        await tabs.reload(target);
      } else {
        const created = await tabs.create({ url: OPS, active: false });
        target = owned = created.id;
      }
      // Use the actual extension identity request, never infer success from a loaded tab.
      for (const delay of [2000, 3000, 5000]) {
        await sleep(delay);
        if (!eligible()) return;
        const next = await retry();
        if (next?.loggedIn) return reset();
        if (next?.failure === "login") { status = "login"; return; }
        if (blocked) break;
      }
      status = blocked ? "certificate" : "network";
    } catch {
      status = blocked ? "certificate" : "network";
    } finally {
      errors?.removeListener(onError);
      if (status === "recovering") status = "network";
      if (owned != null && !blocked && status !== "login") {
        try {
          const tab = await tabs.get(owned);
          if (!tab.active && !tab.pendingUrl && tab.url === OPS) await tabs.remove(owned);
        } catch { /* Closed or taken over by the user. */ }
      }
      running = false;
    }
  }
  return { check, get status() { return status; } };
}
