export function normalizeTemuEnglishTitlePunctuation(title) {
  return String(title ?? "")
    .replace(/[‐‑‒–—―−]/gu, "-")
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[“”„‟]/gu, '"')
    .replace(/…/gu, "...")
    .replace(/[！＂＇（）［］｛｝，．：；？／＆＃＋％－]/gu, mark => mark.normalize("NFKC"));
}

// The worker executes this function in the exact seller editor document.
export async function temuEnglishTitlePage({ href, expectedMallId, before, after }) {
  const samePage = () => window === window.top && location.origin === "https://agentseller.temu.com" &&
    location.pathname === "/goods/edit" && location.href === href;
  const visible = node => node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility !== "hidden";
  const sameSeller = () => {
    if (!expectedMallId) return true;
    const mallIds = new Set(document.cookie.split(";").flatMap(value => {
      const match = /^mallid=(.*)$/u.exec(value.trim());
      if (!match) return [];
      try { return [decodeURIComponent(match[1]).trim()]; } catch { return ["invalid"]; }
    }));
    return /^[1-9]\d{0,31}$/u.test(expectedMallId) && mallIds.size === 1 && mallIds.has(expectedMallId);
  };
  const blocked = () => [...document.querySelectorAll('dialog[open],[role="alertdialog"],[aria-modal="true"],[data-testid="beast-core-modal-container"]')].some(visible);
  function field() {
    const root = document.getElementById("page_container_id");
    const holders = root && [...root.querySelectorAll('[id="productEnName"]')].filter(visible);
    const holder = holders?.length === 1 && holders[0];
    if (!holder) return null;
    const inputs = (holder.matches("textarea") ? [holder] : [...holder.querySelectorAll("textarea")])
      .filter(node => visible(node) && !node.disabled && !node.readOnly);
    if (inputs.length !== 1) return null;
    const [input] = inputs;
    const wrapper = holder.closest('[data-testid="beast-core-form-item"],[class*="Form_item_"]');
    const scope = wrapper && wrapper !== holder && wrapper.querySelectorAll("input,textarea,[contenteditable=true]").length === 1
      ? wrapper : holder;
    const linked = [input.getAttribute("aria-describedby"), input.getAttribute("aria-errormessage")]
      .filter(Boolean).flatMap(ids => ids.split(/\s+/u).map(id => document.getElementById(id))).filter(node => root.contains(node));
    const messages = [...new Set([...scope.querySelectorAll("span,div,p,small,[role=alert]"), ...linked])].filter(node =>
      visible(node) && !node.childElementCount &&
      /^请输入英文模式标点符号[。！!]?$/u.test((node.innerText || node.textContent || "").trim()));
    return { input, rejected: messages.length === 1 };
  }
  if (!samePage() || !sameSeller() || blocked()) return { ok: false };
  const original = field();
  if (!original) return { ok: false };
  if (after === undefined) return { ok: true, rejected: original.rejected, value: original.input.value };
  if (typeof before !== "string" || typeof after !== "string" || before === after ||
      !original.rejected || original.input.value !== before ||
      original.input.maxLength >= 0 && after.length > original.input.maxLength) return { ok: false };
  const input = original.input;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) return { ok: false };
  setter.call(input, after);
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  if (input.isConnected && samePage() && sameSeller() && !blocked()) {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true }));
  }
  const deadline = Date.now() + 2000;
  do {
    if (!samePage() || !sameSeller() || blocked()) return { ok: false };
    const readback = field();
    if (readback?.input.value === after && !readback.rejected && readback.input.validity.valid) {
      return { ok: true, corrected: true };
    }
    await new Promise(resolve => setTimeout(resolve, 70));
  } while (Date.now() < deadline);
  return { ok: false };
}
