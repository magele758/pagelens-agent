import { temuControls } from "./product-listing/controls.js";
import { temuEditorPage } from "./product-listing/editor-page.js";
import { isTemuDraftEditor } from "./product-listing/tool-adapter.js";

/** A worker owns its tab or window until the entire product has finished. */
export async function runListingWorkers(count, concurrency, work) {
  let next = 0;
  async function run(lane) {
    while (next < count) {
      const index = next++;
      await work(index, lane);
    }
  }
  return Promise.all(Array.from({ length: Math.min(count, concurrency) }, (_, lane) => run(lane)));
}

/** A draft URL identifies a Temu record, but can reopen an empty editor. Read the live controls. */
export async function inspectHostedTemuReview(row, api = chrome) {
  const { tabId, url, documentId } = row?.temu || {};
  const ref = { tabId, url };
  if (!Number.isInteger(tabId)) return { ...ref, status: "closed" };
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return { ...ref, status: "closed" };
  if (tab.pendingUrl || tab.status === "loading") return { ...ref, status: "unverified" };
  if (!sameDraft(tab.url, url)) return { ...ref, status: "changed" };
  try {
    const [editor] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: temuEditorPage,
      args: [{ kind: "inspect", href: tab.url }] });
    if (!editor?.documentId || editor.frameId !== 0 || !editor.result?.ok) return { ...ref, status: "unverified" };
    const [selects] = await api.scripting.executeScript({ target: { tabId, documentIds: [editor.documentId] },
      func: temuControls, args: [{ kind: "inspect", scope: { href: tab.url } }] });
    const after = await api.tabs.get(tabId);
    if (after.pendingUrl || after.url !== tab.url || selects?.documentId !== editor.documentId ||
        !selects.result?.ok || selects.result.truncated || editor.result.truncated) return { ...ref, status: "unverified" };
    const entered = value => Array.isArray(value) ? value.some(entered) :
      Boolean(String(value ?? "").trim()) && !/^(请选择|请输入)/u.test(String(value));
    const controls = new Map([...editor.result.fields, ...selects.result.fields].map(f => [f.key, f]));
    const properties = [...controls.values()].filter(f => /^(?:productProperties\[|temu-property:)/u.test(f.key));
    const attributes = properties.filter(f => entered(f.value)).length;
    const services = ["shipmentLimitSecond", "freightTemplateId"].filter(key => entered(controls.get(key)?.value)).length;
    const skus = editor.result.fields.filter(f => f.skuMember === "skuCode" && entered(f.value)).length;
    const images = editor.result.uploads.reduce((sum, item) => sum + Math.max(item.markers || 0, item.selectedFiles || 0), 0);
    const title = entered(controls.get("productName")?.value);
    const evidence = { tabId, windowId: tab.windowId, url: tab.url, documentId: editor.documentId, attributes, services, skus, images };
    if (!properties.length && !skus && !images) return { ...evidence, status: "unverified" };
    // Empty server drafts can retain their title and category defaults. Require evidence belonging to the filled product.
    if ((skus || images || services === 2) && (attributes || skus || images)) return { ...evidence, status: "live" };
    if (title && attributes >= 2 && documentId === editor.documentId) return { ...evidence, status: "live" };
    return { ...evidence, status: attributes > 1 || services || images || skus ? "unverified" : "empty" };
  } catch {
    return { ...ref, status: "unverified" };
  }
}

function sameDraft(a, b) {
  return isTemuDraftEditor(a) && isTemuDraftEditor(b) &&
    new URL(a).searchParams.get("productDraftId") === new URL(b).searchParams.get("productDraftId");
}

const reviewKey = "pagelens.temuHosted.reviewTabs.v1";
const maxReviewTabs = 2;
const writers = new Map();
const writerKey = id => reviewKey + ".writer." + id;

async function beginWriting(tabId, api) {
  const locks = api.locks || navigator.locks;
  if (!locks.query) return false;
  const claimed = Promise.withResolvers(), finished = Promise.withResolvers();
  void locks.request(writerKey(tabId), () => {
    writers.set(tabId, finished.resolve);
    claimed.resolve(true);
    return finished.promise;
  }).catch(claimed.reject);
  return claimed.promise;
}

const replayKey = "pagelens.temuHosted.replayable.v1";
export async function listHostedTemuReplays(api = chrome) {
  const saved = (await api.storage.local.get(replayKey))[replayKey] || [];
  const results = [];
  for (const entry of saved) {
    if (entry.status === "releasing") {
      const tab = await api.tabs.get(entry.sourceTabId).catch(() => null);
      if (tab && sameDraft(tab.url, entry.url)) continue;
    }
    results.push({ ...entry, status: "replayable" });
  }
  return results.sort((a, b) => b.releasedAt - a.releasedAt);
}

async function replayProduct(entry, api) {
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(entry.root || "") || !entry.folder ||
      /[/\\\0]/u.test(entry.folder) || /^\.{1,2}$/u.test(entry.folder)) return null;
  try {
    const read = api.readReviewProducts || (async path => {
      const { nativeSend } = await import("../../lib/native-host.js");
      return nativeSend({ op: "fs", action: "loadProductDirectory", path }, { interactive: false });
    });
    const loaded = await read(entry.root);
    if (!loaded?.ok || loaded.root !== entry.root || !Array.isArray(loaded.products)) return null;
    const matches = loaded.products.filter(p => p.folder === entry.folder && p.input?.imagePath && p.input?.title &&
      (!entry.productSku || p.input.sku === entry.productSku));
    return matches.length === 1 ? matches[0] : null;
  } catch { return null; }
}

// Only watch trusted human actions in the original document. A missing guard after an extension reload is inconclusive.
async function reviewGuard(tabId, documentId, install, api) {
  try {
    const [frame] = await api.scripting.executeScript({ target: { tabId, documentIds: [documentId] },
      args: [install], func: add => {
        const name = "__pageLensTemuReviewInteractionV1";
        if (add && !globalThis[name]) {
          const guard = globalThis[name] = { touched: false };
          const touch = event => { if (event.isTrusted) guard.touched = true; };
          for (const event of ["pointerdown", "keydown", "input", "change", "paste", "drop"]) {
            window.addEventListener(event, touch, { capture: true, passive: true });
          }
        }
        return globalThis[name]?.touched === false;
      } });
    return frame?.frameId === 0 && frame.documentId === documentId && frame.result === true;
  } catch { return false; }
}

async function reviewFingerprint(tabId, api) {
  try {
    const capture = api.captureReviewFingerprint || (await import("./review-fingerprint.js")).captureTemuReviewFingerprint;
    const result = await capture(tabId, api);
    return result?.documentId && /^[\da-f]{64}$/iu.test(result.digest) ? result : null;
  } catch { return null; }
}

async function reviewBaseline(entry, api, previous) {
  const ref = await inspectHostedTemuReview({ temu: entry }, api);
  if (ref.status !== "live" || !await replayProduct(entry, api) ||
      !await reviewGuard(entry.tabId, ref.documentId, true, api)) return null;
  const captured = await reviewFingerprint(entry.tabId, api);
  if (!captured || captured.documentId !== ref.documentId ||
      previous && (previous.documentId !== captured.documentId || previous.digest !== captured.digest)) return null;
  return captured;
}

async function rotateReviewTab(entries, api) {
  // Preserve the newest form while an older form is safe to recover.
  const candidates = entries.filter(e => e.reviewFingerprint && e.status === "ready-for-review")
    .sort((a, b) => a.completedAt - b.completedAt);
  const isBackground = async entry => {
    const tab = await api.tabs.get(entry.tabId);
    if (tab.pendingUrl || !sameDraft(tab.url, entry.url) || tab.highlighted && tab.active === false) return false;
    const win = await api.windows.get(tab.windowId);
    return !tab.active || win.focused === false;
  };
  for (const entry of candidates) {
    try {
      if (!await isBackground(entry) || !await reviewGuard(entry.tabId, entry.reviewFingerprint.documentId, false, api)) continue;
      const product = await replayProduct(entry, api);
      if (!product) continue;
      const current = await reviewFingerprint(entry.tabId, api);
      const baseline = entry.reviewFingerprint;
      if (!current || current.documentId !== baseline.documentId || current.digest !== baseline.digest) continue;
      const local = api.storage.local;
      const saved = (await local.get(replayKey))[replayKey] || [];
      const other = saved.filter(r => r.root !== entry.root || r.folder !== entry.folder);
      // Persist a route back to this exact local product before releasing its invisible editor.
      const replay = { root: entry.root, folder: entry.folder, title: product.title || product.input.title,
        productSku: product.input.sku, url: entry.url, tabId: null, status: "replayable", releasedAt: Date.now() };
      await local.set({ [replayKey]: [{ ...replay, status: "releasing", sourceTabId: entry.tabId }, ...other] });
      const final = await reviewFingerprint(entry.tabId, api);
      if (!final || final.documentId !== baseline.documentId || final.digest !== baseline.digest ||
          !await isBackground(entry) || !await reviewGuard(entry.tabId, baseline.documentId, false, api)) {
        await local.set({ [replayKey]: saved });
        continue;
      }
      await api.tabs.remove(entry.tabId);
      await local.set({ [replayKey]: [replay, ...other] });
      entries.splice(entries.indexOf(entry), 1);
      return true;
    } catch { /* Keep the form when Chrome or the local product directory cannot be verified. */ }
  }
  return false;
}


// The Web Lock serializes opening a window and recording its ID across side panels and the service worker.
async function updateReviewTabs(api, update) {
  return (api.locks || navigator.locks).request(reviewKey, async () => {
    const store = api.storage.local;
    const stored = (await store.get(reviewKey))[reviewKey] || [];
    const entries = [];
    const locks = api.locks || navigator.locks;
    const held = stored.some(e => e.writer && !e.url) && locks.query ? (await locks.query()).held : [];
    for (const entry of stored) {
      const tab = await api.tabs.get(entry.tabId).catch(() => null);
      if (!tab) continue;
      const href = tab.pendingUrl || tab.url;
      if (entry.writer && !entry.url && !held.some(lock => lock.name === writerKey(entry.tabId))) {
        // Chrome released this writer's Web Lock on context shutdown. Preserve a partial editor;
        // let another product use the slot if the writer never left category selection.
        if (isTemuDraftEditor(href)) entries.push({ ...entry, url: href, status: "needs-review" });
      } else if (!entry.url || sameDraft(href, entry.url)) entries.push({ ...entry });
    }
    const result = await update(entries);
    if (JSON.stringify(entries) !== JSON.stringify(stored)) await store.set({ [reviewKey]: entries });
    return result;
  });
}

/** Import still-live review tabs from a pre-upgrade run before its state is replaced. */
export async function adoptHostedTemuReviewTabs(state, api = chrome) {
  if (!state?.output || !Array.isArray(state.products)) return;
  const registered = (await api.storage.local.get(reviewKey))[reviewKey] || [];
  const candidates = [];
  for (const row of state.products) {
    // Never reset a tracked document's human-interaction guard as a side effect of reading a historical round.
    if (registered.some(e => e.tabId === row.temu?.tabId && e.reviewFingerprint && sameDraft(e.url, row.temu?.url))) continue;
    if (!row.folder || !isTemuDraftEditor(row.temu?.url) || !Number.isInteger(row.temu?.tabId)) continue;
    const ref = await inspectHostedTemuReview(row, api);
    if (["live", "unverified"].includes(ref.status)) {
      const entry = { root: state.output, folder: row.folder, tabId: row.temu.tabId, url: row.temu.url,
        documentId: ref.documentId, status: row.temu.status, completedAt: state.finishedAt || state.startedAt || Date.now() };
      if (row.temu.status === "ready-for-review" && row.temu.reviewFingerprint && ref.status === "live") {
        entry.reviewFingerprint = await reviewBaseline(entry, api, row.temu.reviewFingerprint);
      }
      candidates.push(entry);
    }
  }
  if (candidates.length) await updateReviewTabs(api, entries => {
    for (const item of candidates) {
      const existing = entries.find(e => e.tabId === item.tabId);
      if (!existing) entries.push(item);
      else if (!existing.reviewFingerprint && item.reviewFingerprint && existing.root === item.root && existing.folder === item.folder) {
        Object.assign(existing, item);
      }
    }
  });
}

// Register before counting the tabs: a tab may be closed while the count or the queued state is being written.
function reviewSlotChange(api, signal) {
  let wake;
  const promise = new Promise(resolve => { wake = resolve; });
  const stored = (changes, area) => { if (area === "local" && changes[reviewKey]) wake(); };
  api.tabs.onRemoved.addListener(wake);
  api.tabs.onActivated?.addListener(wake);
  api.windows?.onFocusChanged?.addListener(wake);
  api.storage.onChanged.addListener(stored);
  signal?.addEventListener("abort", wake, { once: true });
  return { promise, dispose() {
    api.tabs.onRemoved.removeListener(wake);
    api.tabs.onActivated?.removeListener(wake);
    api.windows?.onFocusChanged?.removeListener(wake);
    api.storage.onChanged.removeListener(stored);
    signal?.removeEventListener("abort", wake);
  } };
}

export async function acquireTemuReviewTab({ root, folder, signal, create, onWait, api = chrome }) {
  let waiting = false;
  for (;;) {
    const changed = reviewSlotChange(api, signal);
    try {
      signal?.throwIfAborted();
      const result = await updateReviewTabs(api, async entries => {
        signal?.throwIfAborted();
        const same = entries.find(entry => entry.root === root && entry.folder === folder);
        if (same?.url) {
          const review = await inspectHostedTemuReview({ temu: same }, api);
          if (review.status === "live" || review.status === "unverified") return { existing: { ...review, previousStatus: same.status } };
          entries.splice(entries.indexOf(same), 1);
        } else if (same) {
          // Another job may still be writing to this exact form.
          return null;
        }
        while (entries.length >= maxReviewTabs) if (!await rotateReviewTab(entries, api)) return null;
        const tab = await create();
        entries.push({ root, folder, tabId: tab.id, writer: await beginWriting(tab.id, api) });
        return { tab };
      });
      if (result) return result;
      if (!waiting) { waiting = true; await onWait?.(); }
      signal?.throwIfAborted();
      await changed.promise;
    } finally { changed.dispose(); }
  }
}

/** Preserve every editor, including incomplete forms. Only dispose of a worker that stopped before entering the form. */
export async function finishTemuWorkerTab(tabs, tab, status, draftUrl) {
  const live = await tabs.get(tab.id).catch(() => null);
  if (!live) return { tabId: null };
  const target = live.pendingUrl || live.url;
  const url = isTemuDraftEditor(live.url) && (!draftUrl || sameDraft(live.url, draftUrl)) ? live.url : undefined;
  if (url || isTemuDraftEditor(draftUrl) || live.windowId !== tab.windowId || target !== tab.url ||
      status === "ready-for-review") return { tabId: tab.id, windowId: live.windowId, url: url || draftUrl };
  try { await tabs.remove(tab.id); return { tabId: null }; }
  catch { return { tabId: tab.id, windowId: live.windowId }; }
}

export async function recordTemuReviewTab(ref, status, api = chrome) {
  if (!Number.isInteger(ref.tabId)) return;
  return updateReviewTabs(api, async entries => {
    const i = entries.findIndex(e => e.tabId === ref.tabId);
    if (i < 0) return;
    if (!isTemuDraftEditor(ref.url)) { entries.splice(i, 1); return; }
    const entry = entries[i];
    Object.assign(entry, { url: ref.url, status, documentId: ref.documentId, productSku: ref.productSku, completedAt: Date.now() });
    if (status === "ready-for-review") {
      entry.reviewFingerprint = await reviewBaseline(entry, api);
      return entry.reviewFingerprint;
    }
  }).finally(() => {
    writers.get(ref.tabId)?.();
    writers.delete(ref.tabId);
  });
}
