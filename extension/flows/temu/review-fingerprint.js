import { temuControls } from "./product-listing/controls.js";
import { temuEditorPage } from "./product-listing/editor-page.js";
import { isTemuDraftEditor } from "./product-listing/tool-adapter.js";

// Runs in Chrome's isolated world. Never opens a selector, scrolls or changes the draft.
async function readEditorFingerprint(href) {
  const root = document.getElementById("page_container_id");
  if (window !== window.top || location.href !== href || document.readyState === "loading" || !root?.isConnected) return null;
  const visible = el => el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(el).visibility !== "hidden";
  const dialog = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="MDL_inner_"]';
  const menu = '[role="listbox"],[aria-busy="true"],[class*="ST_dropdown_"]';
  if ([...document.querySelectorAll(dialog + "," + menu)].some(visible) ||
      [...root.querySelectorAll('iframe,object,embed,canvas')].some(visible)) return null;
  // A closed size-chart / decoration editor may show only “已添加”. Its contents are not in
  // the main DOM. Invalidate the baseline on human interaction with this form or its portals.
  const slot = Symbol.for("pagelens.temu.reviewFingerprint.v1");
  let guard = globalThis[slot];
  if (!guard) {
    guard = { token: crypto.randomUUID(), revision: 0 };
    globalThis[slot] = guard;
    const watch = event => {
      const el = event.target instanceof Element ? event.target : event.target?.parentElement;
      if (!event.isTrusted || !el) return;
      const form = document.getElementById("page_container_id");
      if (form?.contains(el) || el.closest(dialog + ',[data-testid="beast-core-portal"]')) guard.revision++;
    };
    for (const type of ["pointerdown", "keydown", "input", "change", "paste", "cut", "drop", "submit", "reset"]) {
      window.addEventListener(type, watch, true);
    }
  }
  const revision = guard.revision;
  const compress = str => String(str || "").replace(/\s+/gu, " ").trim();
  const attr = (node, names) => names.map(name => node.getAttribute(name));
  const nodes = root.querySelectorAll('*');
  if (nodes.length > 75000 || root.querySelector('[role="grid"][aria-rowcount="-1"]')) return null;
  const parts = [];
  for (const node of nodes) {
    if (node.shadowRoot) return null;
    if (node.matches("script,style,svg,svg *,template,noscript") || node.closest('[role="tooltip"]')) continue;
    // Every text node is included once, maintaining the association and order of cells/rows.
    const words = [...node.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => compress(n.nodeValue)).filter(Boolean);
    const attrs = attr(node, ["id","name","role","type","aria-label","aria-checked","aria-selected","aria-valuenow","data-value"]);
    const props = [];
    if (node.matches("input,textarea,select")) {
      if (node.type === "password" || node.type === "file" && node.files?.length) return null;
      props.push(node.value, node.checked ?? null, node.indeterminate ?? null, node.disabled, node.readOnly ?? null,
        node.required, node.placeholder ?? null, node.getAttribute("aria-invalid"));
      if (node.tagName === "SELECT") props.push([...node.selectedOptions].map(o => [o.value, o.text]));
    }
    if (node.hasAttribute("contenteditable") && node.contentEditable !== "false") props.push(node.innerHTML);
    if (node.matches("a[href]")) props.push(node.getAttribute("href"));
    if (node.matches("img,video,source")) props.push(...attr(node, ["src","srcset","data-src","data-original","poster"]));
    if (node.style.backgroundImage) props.push(node.style.backgroundImage);
    if (node.matches("[aria-rowcount]") && Number(node.getAttribute("aria-rowcount")) >
        node.querySelectorAll('tr,[role="row"]').length) return null;
    if (words.length || attrs.some(v => v !== null) || props.length) parts.push([node.localName, attrs, words, props]);
  }
  const serialized = JSON.stringify([1, href, guard.token, revision, parts]);
  if (serialized.length > 4_000_000) return null;
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  if (guard.revision !== revision || !root.isConnected || root !== document.getElementById("page_container_id")) return null;
  return Array.from(new Uint8Array(sum), b => b.toString(16).padStart(2, "0")).join("");
}

/** Compare with an immediate post-fill baseline in the same document. Any inconclusive read prevents release. */
export async function captureTemuReviewFingerprint(tabId, api = chrome) {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  try {
    const tab = await api.tabs.get(tabId);
    if (tab.pendingUrl || tab.status === "loading" || !isTemuDraftEditor(tab.url)) return null;
    let documentId;
    const read = async (func, args) => {
      const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
      const replies = await api.scripting.executeScript({ target, func, args: [args], world: "ISOLATED" });
      const first = replies[0];
      if (replies.length !== 1 || first.frameId !== 0 || !first.documentId ||
          documentId && first.documentId !== documentId) throw Error("editor document changed");
      documentId = first.documentId;
      return first.result;
    };
    const digest = await read(readEditorFingerprint, tab.url);
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) return null;
    const form = await read(temuEditorPage, { kind: "inspect", href: tab.url });
    const controls = await read(temuControls, { kind: "inspect", scope: { href: tab.url } });
    if (![form, controls].every(r => r?.ok && !r.truncated && Array.isArray(r.fields) &&
        !r.unsupported?.some(f => f.required && f.valuePresent !== true)) || form.validation?.length || form.issues?.length) return null;
    const filled = value => (Array.isArray(value) ? value : [value]).some(v =>
      Number.isFinite(v) || v === true || typeof v === "string" && v.trim() && !/^(请选择|请输入)/u.test(v.trim()));
    const allFields = [...form.fields, ...controls.fields];
    if (allFields.some(f => f.required && !filled(f.value))) return null;
    const fields = new Map(allFields.map(f => [f.key, f.value]));
    const skus = form.fields.filter(f => f.skuMember === "skuCode");
    if (!["productName", "freightTemplateId", "shipmentLimitSecond"].every(k => filled(fields.get(k))) ||
        !skus.length || !skus.every(f => filled(f.value)) || new Set(skus.map(f => f.value)).size !== skus.length ||
        !form.uploads?.some(u => u.markers > 0) ||
        form.uploads.some(u => u.minimum && u.markers < u.minimum)) return null;
    if (await read(readEditorFingerprint, tab.url) !== digest) return null;
    const current = await api.tabs.get(tabId);
    if (current.pendingUrl || current.status === "loading" || current.url !== tab.url) return null;
    if (api.webNavigation?.getFrame) {
      const frame = await api.webNavigation.getFrame({ tabId, frameId: 0 });
      if (!frame || frame.documentId !== documentId || frame.url !== tab.url) return null;
    }
    return { documentId, digest };
  } catch {
    return null;
  }
}
