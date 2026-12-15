// Contract stub for TikTok Shop workflow tab helper (implemented in Wave 2 shard: routes-and-tab)
export function waitForTiktok(signal, ms) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });
}

export async function openTiktokWorkflowTab({ tab, url, accepts, signal, timeoutMs = 20000 } = {}) {
  throw new Error("openTiktokWorkflowTab stub not implemented");
}
