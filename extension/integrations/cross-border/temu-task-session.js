const loginCodes = new Set(['hosted-login', 'login-required']);

// Use only at the initial seller check. A later login error must follow the runner's normal failure path.
export async function openTemuTaskSession(session, options, context = {}) {
  const { recoverAuthorizedTemuLogin, validateTemuSession, reportProgress } = context;
  const { signal } = options;
  let seller;
  try {
    seller = await session('temu', options);
  } catch (error) {
    if (!recoverAuthorizedTemuLogin || !loginCodes.has(error.code)) throw error;
    signal?.throwIfAborted();
    const ready = await recoverAuthorizedTemuLogin({
      signal, reportProgress, sourceTabId: error.login?.tabId,
    });
    if (!Number.isInteger(ready?.id)) throw error;
    signal?.throwIfAborted();
    seller = await session('temu', {
      ...options, preferredTabId: ready.id, previousTabId: ready.id,
      windowId: ready.windowId ?? options.windowId,
    });
  }
  if (seller && validateTemuSession) {
    try { await validateTemuSession({ shopName: seller.name }); }
    catch (error) {
      await seller.release?.().catch(() => {});
      throw error;
    }
  }
  return seller;
}
