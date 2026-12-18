const loginCodes = new Set(['hosted-login', 'login-required']);

// Use only at the initial seller check. A later login error must follow the runner's normal failure path.
export async function openTemuTaskSession(session, options, context = {}) {
  const { recoverAuthorizedTemuLogin, validateTemuSession, reportProgress, pricingShop } = context;
  const { signal } = options;
  let seller;
  try {
    seller = await session('temu', options);
  } catch (error) {
    if (!recoverAuthorizedTemuLogin || !loginCodes.has(error.code)) throw error;
    signal?.throwIfAborted();
    const ready = await recoverAuthorizedTemuLogin({
      signal, reportProgress, sourceTabId: error.login?.tabId, ...(pricingShop && { pricingShop }),
    });
    if (!Number.isInteger(ready?.id)) throw error;
    signal?.throwIfAborted();
    seller = await session('temu', {
      ...options, preferredTabId: ready.id, previousTabId: ready.id,
      ...(options.fresh && error.login?.owned && ready.id === error.login.tabId &&
        { fresh: false, previousOwned: true }),
      windowId: ready.windowId ?? options.windowId,
    });
  }
  if (seller && validateTemuSession) {
    try { await validateTemuSession({ shopName: seller.name, ...(pricingShop && { pricingShop }),
      ...(context.resolveInventoryRegion && !pricingShop && { inventoryTab: seller.tab, signal }),
      ...(pricingShop?.browserRegistered === true && { sellerTab: seller.tab, signal }) }); }
    catch (error) {
      await seller.release?.().catch(() => {});
      throw error;
    }
  }
  return seller;
}
