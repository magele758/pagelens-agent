// Executed in the same, dedicated seller tab as the native template controls.
// Observe the native export response and generated file without making another request.
export function observeTemuCampaignExcel({ action, nonce, expectedUrl, expectedAccount, timeoutMs = 25_000, maximumSourceBytes } = {}) {
  const failure = (code) => ({ ok: false, code });
  if (window.top !== window || !/^[a-f0-9-]{36}$/u.test(nonce || "") || location.href !== expectedUrl ||
      location.origin !== "https://agentseller.temu.com" ||
      !/^\/activity\/marketing-activity\/?$/u.test(location.pathname)) return failure("page-changed");
  const text = element => String(element?.innerText ?? element?.textContent ?? "").replace(/\s+/gu, " ").trim();
  const visible = element => element?.isConnected && element.getClientRects().length > 0 &&
    !element.closest("[hidden],[aria-hidden=true],[inert]") && getComputedStyle(element).visibility !== "hidden";
  const account = new Set([...document.querySelectorAll('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')]
    .filter(visible).map(text).filter(Boolean));
  if (!expectedAccount || account.size !== 1 || !account.has(expectedAccount)) return failure("shop-changed");
  const key = Symbol.for("pagelens.temu.campaign.excel-observer.v1");
  const existing = window[key];
  if (action === "read" || action === "close") {
    if (existing?.nonce !== nonce) return failure("observation-closed");
    if (action === "close") {
      existing.close();
      return { ok: true };
    }
    return existing.read();
  }
  if (action !== "listen" || existing) return failure("observation-busy");
  const originalObjectURL = URL.createObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  if (typeof originalObjectURL !== "function" || typeof originalAnchorClick !== "function") return failure("unsupported-download");
  // This observer only captures Temu's source template. File staging has its own limit.
  const maxBytes = Number.isSafeInteger(maximumSourceBytes) && maximumSourceBytes > 0 && maximumSourceBytes <= 24 * 1024 * 1024
    ? maximumSourceBytes : 4 * 1024 * 1024;
  let armed = false;
  let detached = false;
  let capture;
  const expectedFile = /^报名商品信息(?:\s*\(\d+\))?\.xlsx$/iu;
  const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const exportPath = "/api/kiana/gamblers/marketing/enroll/batchimport/genTemplate";
  const maxErrorBytes = 8_192;
  const nativeFetch = window.fetch;
  const responseMethods = window.Response?.prototype;
  const nativeJson = responseMethods?.json;
  const nativeText = responseMethods?.text;
  const xhrMethods = window.XMLHttpRequest?.prototype;
  const nativeOpen = xhrMethods?.open;
  const nativeSend = xhrMethods?.send;
  const fetchResponses = new WeakSet();
  const xhrRequests = new WeakMap();

  function exactExport(raw, method = "POST") {
    if (String(method).toUpperCase() !== "POST") return false;
    try {
      const url = new URL(raw, location.href);
      return url.origin === location.origin && url.pathname === exportPath && !url.username && !url.password;
    } catch { return false; }
  }
  function exportError(status, envelope) {
    if (!armed || detached || capture || location.href !== expectedUrl) return;
    const code = String(envelope?.errorCode ?? "");
    const platformCode = /^-?[1-9]\d{0,8}$/u.test(code) ? code : undefined;
    const badStatus = Number.isInteger(status) && status >= 400 && status <= 599;
    if (!badStatus && envelope?.success !== false && !(envelope?.success !== true && platformCode && envelope?.result === null)) return;
    const raw = typeof envelope?.errorMsg === "string" ? envelope.errorMsg.trim() : "";
    const hint = /^(?:系统异常|服务异常|系统繁忙|请求超时|没有可报名的商品|没有符合条件的商品)[。！!]?$/u.test(raw)
      ? raw.replace(/[。！!]$/u, "") : badStatus ? "平台请求失败" : "平台返回失败标记";
    capture = { state: "export-rejected", phase: "template-export", platformCode: platformCode || (badStatus ? `HTTP ${status}` : undefined),
      reason: `Temu 生成模板失败${platformCode ? `（错误码 ${platformCode}）` : badStatus ? `（HTTP ${status}）` : ""}，${hint}。` };
    detach();
  }
  function readSmallText(status, body) {
    if (typeof body !== "string" || body.length > maxErrorBytes) return;
    try { exportError(status, JSON.parse(body)); } catch { /* An unknown response is not an export failure. */ }
  }
  function watchFetch(input, options) {
    const promise = Reflect.apply(nativeFetch, this, arguments);
    if (!armed || detached || !exactExport(typeof input === "string" || input instanceof URL ? input : input?.url,
      options?.method ?? input?.method ?? "GET")) return promise;
    // Tag the response the page will consume. Never clone or read the response body here.
    void promise.then(response => {
      if (detached || response.redirected || !exactExport(response.url)) return;
      fetchResponses.add(response);
      exportError(response.status);
    }).catch(() => {});
    return promise;
  }
  function watchJson() {
    const promise = Reflect.apply(nativeJson, this, arguments);
    if (fetchResponses.has(this)) void promise.then(value => exportError(this.status, value)).catch(() => {});
    return promise;
  }
  function watchText() {
    const promise = Reflect.apply(nativeText, this, arguments);
    if (fetchResponses.has(this)) void promise.then(value => readSmallText(this.status, value)).catch(() => {});
    return promise;
  }
  function watchOpen(method, url) {
    const output = Reflect.apply(nativeOpen, this, arguments);
    if (exactExport(url, method)) xhrRequests.set(this, true);
    else xhrRequests.delete(this);
    return output;
  }
  function watchSend() {
    if (!armed || detached || !xhrRequests.has(this)) return Reflect.apply(nativeSend, this, arguments);
    const read = event => {
      if (detached || !xhrRequests.has(this) || !exactExport(this.responseURL)) return;
      if (this.status >= 400) { exportError(this.status); return; }
      if (!/\bjson\b/iu.test(this.getResponseHeader("Content-Type") || "")) return;
      try {
        if (this.responseType === "json") exportError(this.status, this.response);
        // Read a text body only if Chrome reports a small completed transfer. The
        // character limit also protects compressed or incorrectly labelled bodies.
        else if ((!this.responseType || this.responseType === "text") && Number.isFinite(event.loaded) &&
            event.loaded > 0 && event.loaded <= maxErrorBytes) readSmallText(this.status, this.responseText);
      } catch { /* The native export owns response parsing and errors. */ }
    };
    this.addEventListener("loadend", read, { once: true });
    try { return Reflect.apply(nativeSend, this, arguments); }
    catch (error) { this.removeEventListener("loadend", read); throw error; }
  }
  function onGenerate(event) {
    const node = event.target?.closest?.('button,[role="button"]');
    if (text(node) !== "生成模板" || !visible(node) || node.disabled || node.matches('[type="submit"]')) return;
    const drawer = node.closest('[role="dialog"],[aria-modal="true"],[data-testid="beast-core-drawer"],[class*="DRW_content_"]');
    if (!drawer || !/下载导入模板/u.test(text(drawer)) || !/开始导入/u.test(text(drawer))) return;
    armed = true;
  }
  async function remember(blob, name) {
    if (detached || !armed || capture || !blob || blob.size < 32) return;
    const oversized = blob.size > maxBytes;
    const knownName = expectedFile.test(name || "");
    if (oversized && !knownName && blob.type !== xlsxMime) return;
    try {
      const bytes = new Uint8Array(await (oversized ? blob.slice(0, 4) : blob).arrayBuffer());
      if (detached || capture || bytes.length !== (oversized ? 4 : blob.size) ||
          bytes[0] !== 0x50 || bytes[1] !== 0x4B || bytes[2] !== 3 || bytes[3] !== 4) return;
      // The next stage also validates both sheet names and exact column identities.
      if (oversized) {
        capture = { state: "source-too-large", size: blob.size, maximumBytes: maxBytes };
      } else {
        let encoded;
        if (typeof bytes.toBase64 === "function") encoded = bytes.toBase64();
        else {
          const chunks = [];
          for (let offset = 0; offset < bytes.length; offset += 0x5000)
            chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x5000)));
          encoded = btoa(chunks.join(""));
        }
        capture = { state: "captured", name: knownName ? name : "报名商品信息.xlsx", bytes: encoded };
      }
      detach();
    } catch { /* No captured file if the workbook bytes are unavailable. */ }
  }
  function objectURL(asset) {
    const url = Reflect.apply(originalObjectURL, this, arguments);
    if (armed && asset instanceof Blob && (!asset.type || /spreadsheet|excel|octet-stream|zip/iu.test(asset.type)))
      void remember(asset);
    return url;
  }
  function anchorClick() {
    if (armed && !capture && typeof this.download === "string" && expectedFile.test(this.download)) {
      try {
        const url = new URL(this.href, location.href);
        // Downloads from a different host remain visible as native downloads.
        if (url.protocol === "blob:" && url.origin === location.origin) {
          const name = this.download;
          void fetch(url).then(response => response.ok && response.blob()).then(blob => remember(blob, name)).catch(() => {});
        }
      } catch { /* Never follow an unexpected link. */ }
    }
    return Reflect.apply(originalAnchorClick, this, arguments);
  }
  function detach() {
    if (detached) return;
    detached = true;
    document.removeEventListener("click", onGenerate, true);
    if (URL.createObjectURL === objectURL) URL.createObjectURL = originalObjectURL;
    if (HTMLAnchorElement.prototype.click === anchorClick) HTMLAnchorElement.prototype.click = originalAnchorClick;
    if (window.fetch === watchFetch) window.fetch = nativeFetch;
    if (responseMethods?.json === watchJson) responseMethods.json = nativeJson;
    if (responseMethods?.text === watchText) responseMethods.text = nativeText;
    if (xhrMethods?.open === watchOpen) xhrMethods.open = nativeOpen;
    if (xhrMethods?.send === watchSend) xhrMethods.send = nativeSend;
  }
  function close() {
    detach();
    window.clearTimeout(expire);
    if (window[key] === observation) delete window[key];
  }
  const observation = { nonce, close, read: () => ({ ok: true,
    ...(capture || { state: armed ? "waiting-download" : "waiting-template" }) }) };
  const expire = window.setTimeout(close, Math.min(maximumSourceBytes ? 625_000 : 65_000, Math.max(25_000, Number(timeoutMs) || 0)));
  // Briefly wrap only the browser operation that hands an already generated Blob to the existing UI.
  window[key] = observation;
  document.addEventListener("click", onGenerate, true);
  URL.createObjectURL = objectURL;
  HTMLAnchorElement.prototype.click = anchorClick;
  if (typeof nativeFetch === "function") window.fetch = watchFetch;
  if (typeof nativeJson === "function") responseMethods.json = watchJson;
  if (typeof nativeText === "function") responseMethods.text = watchText;
  if (typeof nativeOpen === "function" && typeof nativeSend === "function") {
    xhrMethods.open = watchOpen;
    xhrMethods.send = watchSend;
  }
  return { ok: true, state: "waiting-template" };
}
