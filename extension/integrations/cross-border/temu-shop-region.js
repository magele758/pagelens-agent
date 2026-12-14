// A Temu shop can appear in the native switcher before it has a verified mall ID.
// Keep those preferences under the owning account, separate from verified shops.
export const shopKey = value => String(value || '').trim().normalize('NFKC').replace(/\s+/gu, ' ');
const rowsOf = entry => Array.isArray(entry?.orderRegions) ? entry.orderRegions : [];
export const validRegions = new Set(['global', 'us', 'eu']);
export const normalizeRegion = value => validRegions.has(value) ? value : 'global';

export function shopRegion(entry, name, id) {
  const key = shopKey(name);
  const candidates = (entry.shops || []).filter(shop => shopKey(shop.shopName) === key);
  const shopId = id || (candidates.length === 1 && candidates[0].shopId) || '';
  const rows = rowsOf(entry);
  const byId = shopId && rows.find(row => row.shopId === shopId);
  const named = rows.filter(row => shopKey(row.shopName) === key);
  const byName = key && candidates.length < 2 && named.length === 1 &&
    (!shopId || !named[0].shopId) && named[0];
  const override = (byId || byName)?.region;
  const fallback = normalizeRegion(entry.region);
  return { orderRegion: validRegions.has(override) ? override : fallback,
    defaultOrderRegion: fallback, customOrderRegion: validRegions.has(override) };
}

export function withShopRegion(entry, shop, region) {
  const { shopId, shopName } = shop;
  const orderRegions = rowsOf(entry).filter(row => row.shopId && shopId
    ? row.shopId !== shopId : shopKey(row.shopName) !== shopKey(shopName));
  if (region !== 'inherit') orderRegions.push({ shopName, ...(shopId && { shopId }), region });
  return { ...entry, orderRegions };
}

// Bind a name-only preference once the seller confirms a unique ID. A different
// mall reusing the old name must not inherit an ID-bound preference.
export function bindShopRegions(entry) {
  if (!entry.orderRegions?.length || !entry.shops?.length) return entry;
  const orderRegions = rowsOf(entry).map(row => {
    if (row.shopId) return row;
    const matches = entry.shops.filter(shop => shopKey(shop.shopName) === shopKey(row.shopName));
    const id = matches.length === 1 && matches[0].shopId;
    return id && !entry.orderRegions.some(other => other.shopId === id) ? { ...row, shopId: id } : row;
  });
  return { ...entry, orderRegions };
}
