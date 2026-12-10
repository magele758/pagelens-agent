import { idbDel, idbGet, idbListKeys, idbSetAll, idbValuesWithPrefix } from "../../../../lib/idb-kv.js";
import { isVerifiedTemuShop, normalizeShopName } from "../../../../integrations/cross-border/temu-shop.js";
import { dayInChina } from "../../../daily-operations/history.js";
import { isTemuCampaignGroup, temuCampaignMarket, temuProductMarkets } from "./markets.js";

const prefix = "pagelens.temuHosted.inventory.v2.";
const legacyPrefix = "pagelens.temuHosted.inventory.v1.";
const chunkSize = 250;
const bucketCount = 64;
const digits = /^[1-9]\d{0,23}$/u;
const pending = new Map();
const browserStore = { get: idbGet, putAll: idbSetAll, values: idbValuesWithPrefix, keys: idbListKeys, delete: idbDel };

function address(expectedAccount, { scope = "all", shopId } = {}) {
  const account = normalizeShopName(expectedAccount);
  if (!isVerifiedTemuShop(account) || !["all", "active"].includes(scope) ||
      shopId !== undefined && (typeof shopId !== "string" || !/^[\w.-]{1,96}$/u.test(shopId))) return null;
  const key = prefix + encodeURIComponent(JSON.stringify([account, shopId ?? "", scope]));
  return { account, scope, shopId, key, meta: key + ":meta", rows: key + ":rows:", index: key + ":index:" };
}

function storeFor(idb) {
  return idb?.get && idb?.putAll ? idb : idb === false || !globalThis.indexedDB ? null : browserStore;
}

async function withInventory(key, mode, signal, run) {
  signal?.throwIfAborted();
  if (globalThis.navigator?.locks) return navigator.locks.request(key, { mode, ...(signal && { signal }) }, run);
  const current = (pending.get(key) || Promise.resolve()).catch(() => {}).then(() => {
    signal?.throwIfAborted();
    return run();
  });
  pending.set(key, current);
  try { return await current; }
  finally { if (pending.get(key) === current) pending.delete(key); }
}

const rowKey = row => JSON.stringify([row.id, row.skcId, row.skuId || "", row.country || ""]);
function groupKey(row, unit) {
  if (unit === "spu" || unit === "spu-or-skc") return row.id;
  if (unit === "skc") return row.skcId;
  if (unit === "sku") return row.skuId;
  if (unit === "sku-site") return row.id && row.skcId && row.skuId && row.country && rowKey(row);
}

function hash(value, seed = 2166136261) {
  let output = seed;
  for (let index = 0; index < value.length; index++) output = Math.imul(output ^ value.charCodeAt(index), 16777619);
  return output >>> 0;
}

export function makeTemuInventoryPageAnchor(page, rows, unit = "sku-site") {
  const ids = [...new Set(rows.map(row => groupKey(row, unit)).filter(Boolean))];
  const sequence = JSON.stringify(ids);
  const digest = [hash(sequence), hash(sequence, 5381)].map(number => number.toString(16).padStart(8, "0")).join("");
  return { page, count: ids.length, first: ids[0] ?? null, last: ids.at(-1) ?? null, digest };
}

function validMeta(meta, scope) {
  return meta?.version === 2 && meta.complete === true && meta.account === scope.account &&
    meta.scope === scope.scope && meta.shopId === scope.shopId && Number.isSafeInteger(meta.rowCount) && meta.rowCount >= 0 &&
    Number.isFinite(meta.startedAt) && Number.isFinite(meta.scannedAt) && Array.isArray(meta.observationRanges);
}

async function fallbackSnapshot(storage, scope) {
  if (!storage?.get) return null;
  const legacy = scope.scope === "all" && scope.shopId === undefined ? legacyPrefix + encodeURIComponent(scope.account) : null;
  const current = (await storage.get(scope.meta))[scope.meta];
  if (validMeta(current, scope) && Array.isArray(current.products) && current.products.length === current.rowCount) return current;
  const saved = legacy && (await storage.get(legacy))[legacy];
  if (saved?.version !== 1 || saved.complete !== true || saved.account !== scope.account || !Array.isArray(saved.products)) return null;
  const { products, ...rest } = saved;
  return { ...rest, version: 2, rowCount: products.length, scope: "all", fresh: true, fullScanAt: saved.scannedAt,
    products, observationRanges: [[products.length, saved.scannedAt]] };
}

const chunkKey = (scope, offset) => `${scope.rows}${String(offset).padStart(8, "0")}`;
const indexKey = (scope, type, id) => `${scope.index}${type}:${hash(id) % bucketCount}`;

function dataView(meta, products) {
  let range = 0;
  return products.map((row, index) => {
    while (range + 1 < meta.observationRanges.length && index >= meta.observationRanges[range][0]) range++;
    return { ...row, observedAt: meta.observationRanges[range]?.[1] ?? meta.scannedAt };
  });
}

export async function loadTemuInventory(expectedAccount, storage = globalThis.chrome?.storage?.local, options = {}) {
  const scope = address(expectedAccount, options);
  if (!scope) return null;
  const db = storeFor(options.idb);
  return withInventory(scope.key, "shared", options.signal, async () => {
    const saved = await db?.get(scope.meta);
    if (validMeta(saved, scope)) {
      const chunks = (await db.values(scope.rows)).filter(chunk => chunk.revision === saved.revision);
      chunks.sort((a, b) => a.offset - b.offset);
      const products = chunks.flatMap(chunk => chunk.rows);
      if (products.length !== saved.rowCount || chunks.some((chunk, index) => chunk.offset !== index * chunkSize)) return null;
      return { ...saved, products: dataView(saved, products) };
    }
    const fallback = await fallbackSnapshot(storage, scope);
    return fallback ? { ...fallback, products: dataView(fallback, fallback.products) } : null;
  });
}

export async function loadTemuCampaignInventory(expectedAccount, { now = Date.now(), storage, forNativeWorkbook = false, ...options } = {}) {
  const snapshot = await loadTemuInventory(expectedAccount, storage, { ...options, scope: "active" });
  if (!snapshot || snapshot.fresh !== true || snapshot.fullScanAt !== snapshot.scannedAt ||
      !Number.isFinite(now) || snapshot.scannedAt > now ||
      (forNativeWorkbook ? now - snapshot.scannedAt > 86_400_000 : dayInChina(snapshot.scannedAt) !== dayInChina(now)) ||
      snapshot.products.some(row => row.listed !== true || row.observedAt !== snapshot.scannedAt))
    return null;
  return snapshot;
}

export function loadSameDayTemuActiveInventory(expectedAccount, options) {
  return loadTemuCampaignInventory(expectedAccount, { ...options, forNativeWorkbook: false });
}

export async function saveTemuInventory(snapshot, { storage = globalThis.chrome?.storage?.local, idb, signal, ...options } = {}) {
  const scope = address(snapshot?.account, { scope: options.scope ?? snapshot?.scope, shopId: options.shopId ?? snapshot?.shopId });
  if (!scope || snapshot.complete !== true || !Array.isArray(snapshot.products) ||
      !Number.isFinite(snapshot.startedAt) || !Number.isFinite(snapshot.scannedAt) ||
      snapshot.scope !== undefined && snapshot.scope !== scope.scope || snapshot.shopId !== undefined && snapshot.shopId !== scope.shopId ||
      scope.scope === "active" && snapshot.products.some(row => row.listed !== true)) return false;
  const db = storeFor(idb);
  if (!db && !storage?.set) return false;
  return withInventory(scope.key, "exclusive", signal, async () => {
    const prior = await db?.get(scope.meta) || await fallbackSnapshot(storage, scope);
    if (prior?.startedAt >= snapshot.startedAt) return false;
    const { products, ...snapshotFields } = snapshot;
    const observationRanges = [];
    const rows = products.map(({ observedAt, ...row }, index) => {
      const at = Number.isFinite(observedAt) ? observedAt : snapshot.scannedAt;
      const end = observationRanges.at(-1);
      if (end?.[1] === at) end[0] = index + 1;
      else observationRanges.push([index + 1, at]);
      return row;
    });
    const revision = `${snapshot.startedAt}:${snapshot.scannedAt}`;
    const serverSnapshots = { ...(prior?.serverSnapshots || {}), ...(snapshot.serverSnapshots || {}) };
    const skcIds = new Set();
    const marketSites = new Set();
    for (const row of rows) {
      if (row?.skcId) skcIds.add(row.skcId);
      for (const s of temuProductMarkets(row?.country)) marketSites.add(s);
    }
    const meta = { ...snapshotFields, version: 2, scope: scope.scope, shopId: scope.shopId, revision,
      rowCount: rows.length, skcCount: skcIds.size, sites: [...marketSites].sort(),
      observationRanges, fresh: snapshot.fresh !== false,
      fullScanAt: snapshot.fullScanAt ?? snapshot.scannedAt,
      ...(Object.keys(serverSnapshots).length && { serverSnapshots }) };
    signal?.throwIfAborted();
    if (!db) { await storage.set({ [scope.meta]: { ...meta, products: rows } }); return true; }
    const writes = { [scope.meta]: meta };
    const indexes = new Map();
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize);
      writes[chunkKey(scope, offset)] = { revision, offset, rows: chunk };
      for (const row of chunk) for (const [type, value] of [["spu", row.id], ["sku", row.skuId]]) {
        if (typeof value !== "string" || !digits.test(value)) continue;
        const key = indexKey(scope, type, value);
        if (!indexes.has(key)) indexes.set(key, new Map());
        const bucket = indexes.get(key);
        if (!bucket.has(value)) bucket.set(value, new Set());
        bucket.get(value).add(offset);
      }
    }
    for (const [key, index] of indexes) writes[key] = { revision, offsets: Object.fromEntries(
      [...index].map(([value, offsets]) => [value, [...offsets]])) };
    signal?.throwIfAborted();
    if (!await db.putAll(writes)) throw Error("Temu 库存缓存写入失败。");
    const obsolete = [];
    for (let offset = Math.ceil(rows.length / chunkSize) * chunkSize; offset < (prior?.rowCount || 0); offset += chunkSize)
      obsolete.push(chunkKey(scope, offset));
    if (obsolete.length) await db.delete?.(obsolete);
    return true;
  });
}

export async function recordTemuInventoryServerSnapshot(expectedAccount, serverOrigin, snapshotMeta, {
  storage = globalThis.chrome?.storage?.local, idb, signal, ...options
} = {}) {
  const scope = address(expectedAccount, options);
  if (!scope || typeof serverOrigin !== "string" || !serverOrigin || typeof snapshotMeta?.snapshotId !== "string" || !snapshotMeta.snapshotId)
    return false;
  const db = storeFor(idb);
  if (!db && !storage?.set) return false;
  return withInventory(scope.key, "exclusive", signal, async () => {
    const saved = await db?.get(scope.meta);
    if (validMeta(saved, scope)) {
      const serverSnapshots = { ...(saved.serverSnapshots || {}), [serverOrigin]: snapshotMeta };
      signal?.throwIfAborted();
      return Boolean(await db.putAll({ [scope.meta]: { ...saved, serverSnapshots } }));
    }
    const fallback = await fallbackSnapshot(storage, scope);
    if (!fallback || !storage?.set) return false;
    const serverSnapshots = { ...(fallback.serverSnapshots || {}), [serverOrigin]: snapshotMeta };
    signal?.throwIfAborted();
    await storage.set({ [scope.meta]: { ...fallback, serverSnapshots } });
    return true;
  });
}

export async function findTemuInventory(expectedAccount, { spuId, skuId, limit = 100, storage = globalThis.chrome?.storage?.local,
  ...options } = {}) {
  const scope = address(expectedAccount, options);
  const invalidId = value => value !== undefined && (typeof value !== "string" || !digits.test(value));
  if (!scope || !spuId && !skuId || invalidId(spuId) || invalidId(skuId) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return null;
  const matches = row => (!spuId || row.id === spuId) && (!skuId || row.skuId === skuId);
  const db = storeFor(options.idb);
  return withInventory(scope.key, "shared", options.signal, async () => {
    const saved = await db?.get(scope.meta);
    if (!validMeta(saved, scope)) {
      const cached = await fallbackSnapshot(storage, scope);
      if (!cached) return null;
      const { products, ...meta } = cached;
      return { ...meta, products: dataView(meta, products).filter(matches).slice(0, limit) };
    }
    const ident = skuId ? ["sku", skuId] : ["spu", spuId];
    const bucket = await db.get(indexKey(scope, ...ident));
    const offsets = bucket?.revision === saved.revision ? bucket.offsets[ident[1]] : [];
    const products = [];
    for (const offset of offsets || []) {
      const chunk = await db.get(chunkKey(scope, offset));
      if (!chunk || chunk.revision !== saved.revision) return null;
      for (const [index, row] of chunk.rows.entries()) if (matches(row) && products.length < limit) {
        const range = saved.observationRanges.find(([end]) => offset + index < end);
        products.push({ ...row, observedAt: range?.[1] ?? saved.scannedAt });
      }
      if (products.length === limit) break;
    }
    return { ...saved, products };
  });
}

export function inventoryCreationTime(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/u.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
  const timestamp = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const date = Date.parse(timestamp);
  return Number.isFinite(date) && new Date(date).toISOString() === timestamp ? date : null;
}

function orderedGroups(products, unit) {
  const ordered = [];
  const ids = new Set();
  for (const row of products) {
    const id = groupKey(row, unit);
    if (!id) return null;
    let group = ordered.at(-1);
    if (group?.id !== id) {
      if (ids.has(id)) return null;
      ids.add(id);
      group = { id, rows: [], createdAt: null, identities: new Set() };
      ordered.push(group);
    }
    const createdAt = inventoryCreationTime(row.createdAt);
    if (createdAt !== null) {
      if (group.createdAt !== null && group.createdAt !== createdAt) return null;
      group.createdAt = createdAt;
    }
    const key = rowKey(row);
    if (group.identities.has(key)) return null;
    group.identities.add(key);
    group.rows.push(row);
  }
  return ordered.every((group, index) => group.createdAt !== null && (!index || group.createdAt <= ordered[index - 1].createdAt))
    ? ordered : null;
}

// This is cache coverage, with prior observations preserved for the unvisited tail.
// Any task needing current prices, inventory, or sale state still needs live evidence.
export function reuseTemuInventoryTail(cached, { headProducts, total, order, pageSize, scope = "all", account, shopId,
  scannedAt = Date.now() } = {}) {
  if (!cached?.complete || cached.account !== normalizeShopName(account) || cached.scope !== scope || cached.shopId !== shopId ||
      order !== "created-desc" || cached.order !== order || !Array.isArray(headProducts) || !Array.isArray(cached.products) ||
      !Number.isSafeInteger(total) || !Number.isSafeInteger(cached.total) || total < cached.total || !Number.isSafeInteger(pageSize) ||
      pageSize < 1 || !Number.isFinite(cached.fullScanAt) || !Number.isFinite(scannedAt) || scannedAt < cached.scannedAt ||
      scope === "active" && (headProducts.some(row => row.listed !== true) || cached.products.some(row => row.listed !== true))) return null;
  const prior = orderedGroups(cached.products, cached.unit);
  const current = orderedGroups(headProducts, cached.unit);
  if (prior?.length !== cached.total || !current?.length || current.length >= total) return null;
  const added = total - cached.total;
  const overlap = current.slice(added);
  if (added >= current.length || overlap.length < Math.min(pageSize, prior.length) || overlap.length >= prior.length) return null;
  const priorIds = new Set(prior.map(group => group.id));
  if (current.slice(0, added).some(group => priorIds.has(group.id) || group.createdAt <= prior[0].createdAt)) return null;
  if (overlap.some((group, index) => {
    const earlier = prior[index];
    return group.id !== earlier.id || group.createdAt !== earlier.createdAt || group.identities.size !== earlier.identities.size ||
      [...group.identities].some(key => !earlier.identities.has(key));
  })) return null;
  const tail = prior.slice(overlap.length).flatMap(group => group.rows);
  const products = [...headProducts.map(row => ({ ...row, observedAt: scannedAt })),
    ...tail.map(row => ({ ...row, observedAt: row.observedAt ?? cached.fullScanAt }))];
  if (cached.unit === "spu-or-skc" && new Set(products.map(row => row.skcId)).size !== total) return null;
  return { products, total, complete: true, fresh: false, fullScanAt: cached.fullScanAt,
    freshHeadRows: headProducts.length, reusedRows: tail.length, incremental: { added, overlap: overlap.length } };
}

function summarizeLocalProducts(rows) {
  const items = new Map();
  for (const row of rows) {
    if (!row?.id || !row?.skcId || !row?.skuId) continue;
    let item = items.get(row.skcId);
    if (!item) {
      item = {
        skcId: row.skcId, spuId: row.id, title: row.title || `商品 ${row.skcId}`,
        skuIds: new Set(), sellerCodes: new Map(), sites: new Set(), siteAmbiguous: false,
      };
      items.set(row.skcId, item);
    }
    item.skuIds.add(row.skuId);
    if (typeof row.sourceSku === "string" && row.sourceSku.trim()) {
      const prev = item.sellerCodes.get(row.skuId);
      item.sellerCodes.set(row.skuId, prev === undefined || prev === row.sourceSku ? row.sourceSku : null);
    }
    const sites = temuProductMarkets(row.country);
    for (const s of sites) item.sites.add(s);
    item.siteAmbiguous ||= !sites.length || /(?:…|\.\.\.)/u.test(row.country || "") ||
      isTemuCampaignGroup(temuCampaignMarket(row.country));
    item.thumbnailUrl ||= row.thumbnailUrl;
    const createdAt = inventoryCreationTime(row.createdAt);
    if (createdAt !== null && (item.createdAt === undefined || createdAt > inventoryCreationTime(item.createdAt)))
      item.createdAt = row.createdAt;
    if (row.currency === "CNY" && Number.isFinite(row.price) && row.price > 0)
      item.priceCny = item.priceCny === undefined ? row.price : Math.min(item.priceCny, row.price);
  }
  return [...items.values()].map(({ skuIds, sellerCodes, sites, thumbnailUrl, ...item }) => {
    const ids = [...skuIds].sort();
    const sellerSkus = ids.map(id => sellerCodes.get(id) ?? null);
    return {
      ...item, skuIds: ids, ...(sellerSkus.some(Boolean) && { sellerSkus }),
      sites: [...sites].sort(), ...(thumbnailUrl && { thumbnailUrl }),
    };
  });
}

export async function listLocalTemuInventories({ scope = "active", storage = globalThis.chrome?.storage?.local, idb, signal, workerBase } = {}) {
  signal?.throwIfAborted();
  const db = storeFor(idb);
  const metas = [];
  let records = [];
  if (db?.keys && db?.get) {
    const keys = (await db.keys(prefix).catch(() => [])).filter(k => typeof k === "string" && k.endsWith(":meta"));
    records = (await Promise.all(keys.map(k => db.get(k).catch(() => null)))).filter(Boolean);
  } else if (db?.values) {
    records = await db.values(prefix).catch(() => []);
  }
  for (const item of records) {
    if (item?.version === 2 && item.complete === true && item.scope === scope &&
        typeof item.account === "string" && Number.isFinite(item.scannedAt)) {
      const srv = workerBase ? item.serverSnapshots?.[workerBase] : undefined;
      metas.push({
        snapshotId: srv?.snapshotId || `local:${item.revision || item.scannedAt}`,
        shopName: item.account,
        site: "全球",
        productCount: item.skcCount ?? item.total ?? item.rowCount ?? 0,
        observedAt: item.scannedAt,
        sites: Array.isArray(item.sites) ? item.sites : [],
        localCached: true,
        cloudSyncedAt: srv?.committedAt ?? null,
        cloudSnapshotId: srv?.snapshotId ?? null,
      });
    }
  }
  metas.sort((a, b) => b.observedAt - a.observedAt);
  return metas;
}

export async function queryLocalTemuInventory(expectedAccount, {
  site = "全球", fromDay, throughDay, eligibleOnly = false, keyword = "", skcId, skuId,
  page = 1, pageSize = 100, scope = "active", storage = globalThis.chrome?.storage?.local, idb, signal, workerBase,
} = {}) {
  const shops = await listLocalTemuInventories({ scope, storage, idb, signal, workerBase });
  if (!expectedAccount) {
    return { shops, page, pageSize, total: 0, eligibleCount: 0, metricsCovered: 0, items: [], source: "local" };
  }
  const snapshot = await loadTemuInventory(expectedAccount, storage, { scope, idb, signal });
  if (!snapshot?.complete || !Array.isArray(snapshot.products)) {
    return { shops, page, pageSize, total: 0, eligibleCount: 0, metricsCovered: 0, items: [], source: "local" };
  }
  const allProducts = summarizeLocalProducts(snapshot.products);
  const allSites = [...new Set(allProducts.flatMap(p => p.sites))].sort();
  const q = typeof keyword === "string" ? keyword.trim().normalize("NFKC").toLowerCase() : "";
  const market = site && site !== "全球" ? site : null;
  const filtered = allProducts.filter(item => {
    if (market && !item.sites.includes(market)) return false;
    const day = typeof item.createdAt === "string" ? item.createdAt.slice(0, 10) : "";
    if (fromDay && (!day || day < fromDay)) return false;
    if (throughDay && (!day || day > throughDay)) return false;
    if (skcId && item.skcId !== skcId) return false;
    if (skuId && !item.skuIds.includes(skuId)) return false;
    if (eligibleOnly && item.delistCandidate !== true) return false;
    if (q) {
      const hay = [item.title, item.skcId, item.spuId, ...(item.skuIds || []), ...(item.sellerSkus || []).filter(Boolean)]
        .join(" ").normalize("NFKC").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const srv = workerBase ? snapshot.serverSnapshots?.[workerBase] : undefined;
  const inventory = {
    snapshotId: srv?.snapshotId || `local:${snapshot.revision || snapshot.scannedAt}`,
    shopName: snapshot.account,
    site: "全球",
    productCount: allProducts.length,
    observedAt: snapshot.scannedAt,
    sites: allSites,
    localCached: true,
    localOnly: !srv?.snapshotId,
    cloudSyncedAt: srv?.committedAt ?? null,
    cloudSnapshotId: srv?.snapshotId ?? null,
  };
  const safePage = Math.max(1, Number.isSafeInteger(page) ? page : 1);
  const safeSize = Math.max(1, Math.min(200, Number.isSafeInteger(pageSize) ? pageSize : 100));
  const offset = (safePage - 1) * safeSize;
  return {
    shops: shops.map(s => s.shopName === inventory.shopName ? { ...s, sites: allSites, productCount: allProducts.length } : s),
    inventory,
    page: safePage,
    pageSize: safeSize,
    total: filtered.length,
    eligibleCount: 0,
    metricsCovered: 0,
    items: filtered.slice(offset, offset + safeSize),
    source: "local",
  };
}
