// Executed in Chrome's isolated world. Keep the text out of seller page scans.
export function paintTaskIndicator(id, label, foreground, warning) {
  const key = Symbol.for('pagelens.crossBorder.indicator');
  let state = document[key];
  if (!state) {
    if (!label || !document.documentElement || location.protocol !== 'https:' ||
        !/(^|\.)(temu\.com|kuajingmaihuo\.com|seller(?:-[a-z]+)?\.tiktok\.com|seller\.tiktokshopglobalselling\.com|seller\.tiktokshop\.com|feishu\.cn|docs\.qq\.com|seller\.shopee\.cn)$/i.test(location.hostname)) return;
    const host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;display:block!important';
    const shadow = host.attachShadow({ mode: 'closed' });
    // Inline icons/logo.svg so the isolated indicator needs no seller-page asset permissions.
    shadow.innerHTML = `<style>
      * { box-sizing:border-box; pointer-events:none }
      /* Each side has its own phase. Only the shallow glow strips move, never the page. */
      .edge { position:absolute; inset:0; overflow:clip; animation:arrive .55s ease-out both }
      .edge i { position:absolute; width:100%; height:clamp(72px,11vmin,148px); transform-origin:0 0 }
      .edge i:nth-child(1) { left:0; top:0; --phase:-3s }
      .edge i:nth-child(2) { left:100%; top:0; width:100vh; transform:rotate(90deg); --phase:-9s }
      .edge i:nth-child(3) { left:100%; top:100%; transform:rotate(180deg); --phase:-15s }
      .edge i:nth-child(4) { left:0; top:100%; width:100vh; transform:rotate(-90deg); --phase:-21s }
      .edge i::before {
        content:""; position:absolute; inset:0 -40%; transform-origin:50% 0;
        background:
          radial-gradient(ellipse 22% 92% at 14% 0%, #5241ea75, #5241ea2c 48%, transparent),
          radial-gradient(ellipse 21% 68% at 36% 0%, #058ce573, #058ce52a 46%, transparent),
          radial-gradient(ellipse 19% 100% at 56% 0%, #2455ed7a, #2455ed30 52%, transparent),
          radial-gradient(ellipse 24% 77% at 76% 0%, #783ae972, #783ae92a 48%, transparent),
          radial-gradient(ellipse 20% 92% at 97% 0%, #07a6ce72, #07a6ce2c 46%, transparent);
        animation:drift 12s ease-in-out var(--phase) infinite alternate,
                  swell 4s ease-in-out var(--phase) infinite alternate
      }
      @keyframes arrive { from { opacity:0 } }
      @keyframes drift {
        from { translate:-20% 0 }
        to { translate:20% 0 }
      }
      @keyframes swell {
        from { scale:1 .72; opacity:.70 }
        to { scale:1 1; opacity:.94 }
      }
      @media (prefers-reduced-motion:reduce) {
        .edge, .edge i::before { animation:none; opacity:.86 }
      }
      .notice { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
        display:flex; align-items:center; gap:12px; width:max-content; max-width:94%;
        border:1px solid #a8ccff88; border-radius:28px; background:#112045ed; color:white;
        padding:12px 16px; box-shadow:0 6px 24px #13255338; font:600 16px/1.5 system-ui,sans-serif }
      .copy { min-width:0; overflow-wrap:anywhere }
      .dots { display:inline-flex; gap:3px; margin-left:5px; vertical-align:baseline }
      .dots i { width:4px; height:4px; border-radius:50%; background:currentColor }
      @media (prefers-reduced-motion:no-preference) {
        .dots i:nth-child(2) { animation:second 1.2s step-end infinite }
        .dots i:nth-child(3) { animation:third 1.2s step-end infinite }
      }
      @keyframes second { 0% { opacity:0 } 33.33% { opacity:1 } }
      @keyframes third { 0% { opacity:0 } 66.67% { opacity:1 } }
      .notice.warn { border-color:#ffb572; background:#36243bf5 }
      svg { flex:none; width:28px; height:28px }
      small { font:650 15px/1.5 system-ui,sans-serif; color:#b42318; background:#fff1f0; padding:4px 11px; border-radius:18px }
      @media (max-width:610px) {
        .notice { display:grid; grid-template-columns:auto 1fr; gap:2px 10px; border-radius:18px }
        svg { grid-row:span 2 }
        small { padding:2px 8px; border-radius:9px; font-size:14px }
      }
    </style><div class="edge" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="notice" role="status">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
<rect width="24" height="24" rx="8" fill="url(#paint0_linear_0_10852)"/>
<path d="M11.8262 4.17383C12.0709 4.17383 12.3862 4.19828 12.7715 4.24707C12.7926 4.24974 12.8142 4.25323 12.835 4.25781C13.2099 4.34084 13.4461 4.71284 13.3633 5.08789L13.1006 6.27637C13.0238 6.62416 12.6967 6.8586 12.3428 6.81836C12.137 6.79492 11.9646 6.7832 11.8262 6.7832C8.94489 6.78338 6.60945 9.11869 6.60938 12C6.60938 14.8814 8.94484 17.2176 11.8262 17.2178C14.7077 17.2178 17.0439 14.8815 17.0439 12C17.0439 11.8647 17.0331 11.6967 17.0107 11.4961C16.9715 11.1444 17.2019 10.8189 17.5469 10.7402L18.7354 10.4697C18.7575 10.4647 18.7802 10.4609 18.8027 10.458C19.1837 10.4099 19.5317 10.6796 19.5801 11.0605C19.6284 11.4431 19.6523 11.7565 19.6523 12C19.6523 16.3222 16.1484 19.8262 11.8262 19.8262C7.5041 19.826 4 16.3221 4 12C4.00008 7.67795 7.50414 4.17401 11.8262 4.17383ZM16.6523 5.2793C16.6984 5.19503 16.8044 5.16387 16.8887 5.20996C16.9177 5.2259 16.9411 5.25023 16.957 5.2793L17.5195 6.30664L18.5479 6.86914C18.6321 6.91523 18.6632 7.02123 18.6172 7.10547C18.6012 7.13465 18.577 7.15885 18.5479 7.1748L17.5195 7.73633L16.957 8.76465C16.9109 8.84869 16.8058 8.87985 16.7217 8.83398C16.6925 8.81802 16.6683 8.79383 16.6523 8.76465L16.0898 7.73633L15.0625 7.1748C14.9782 7.12872 14.9471 7.02275 14.9932 6.93848C15.0091 6.90931 15.0333 6.88509 15.0625 6.86914L16.0898 6.30664L16.6523 5.2793Z" fill="white"/>
<defs>
<linearGradient id="paint0_linear_0_10852" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse">
<stop stop-color="#43CEE4"/>
<stop offset="1" stop-color="#A396FF"/>
</linearGradient>
</defs>
</svg>
      <div class="copy"><span></span><b class="dots" aria-hidden="true"><i></i><i></i><i></i></b></div>
      <small></small></div>`;
    state = document[key] = { host, entries: new Map(), title: shadow.querySelector('span'), hint: shadow.querySelector('small') };
  }
  clearTimeout(state.entries.get(id)?.timer);
  if (label) {
    const timer = setTimeout(() => paintTaskIndicator(id, null), 65000);
    state.entries.set(id, { label, foreground, timer, warning });
  } else state.entries.delete(id);
  if (!state.entries.size) {
    state.host.remove();
    delete document[key];
    return;
  }
  if (!state.host.isConnected) document.documentElement.append(state.host);
  const tasks = [...state.entries.values()];
  // A login can share the same tab with an inventory sync. Surface its warning first.
  const active = tasks.find(task => task.warning) || tasks.find(task => task.foreground) || tasks[0];
  state.title.closest('.notice').classList.toggle('warn', Boolean(active.warning));
  state.title.textContent = active.warning?.title || '跨境助手正在' + active.label;
  state.hint.textContent = active.warning?.hint ||
    (active.foreground ? '请保持前台，勿关闭或最小化' : '可切换标签页，请勿关闭此页');
}

// Scope observers to the task's own API. Do not change focus or patch shared Chrome APIs.
export async function withTaskIndicator(api, label, run, signal) {
  if (!api?.tabs?.onUpdated?.addListener || !api.scripting?.executeScript || typeof label !== 'string') return run(api);
  const id = crypto.randomUUID();
  const tracked = new Map();
  let done = false;
  let warning;
  function warn(title, hint) {
    if (done) return;
    warning = { title, hint };
    for (const tabId of tracked.keys()) paint(tabId);
  }
  function paint(tabId, remove = false) {
    try {
      void api.scripting.executeScript({ target: { tabId }, world: 'ISOLATED',
        func: paintTaskIndicator, args: [id, remove ? null : label, tracked.get(tabId), ...(warning && !remove ? [warning] : [])] }).catch(() => {});
    } catch { /* closed tab or revoked host permission */ }
  }
  function track(tabId, foreground = false) {
    if (done || !Number.isInteger(tabId) || (tracked.has(tabId) && (!foreground || tracked.get(tabId)))) return;
    tracked.set(tabId, foreground);
    paint(tabId);
  }
  const updated = (tabId, change) => {
    if (tracked.has(tabId) && change.status === 'complete') paint(tabId);
  };
  const removed = tabId => tracked.delete(tabId);
  const wrap = (base, methods) => Object.assign(Object.create(base), methods);
  const scoped = wrap(api, {
    tabs: wrap(api.tabs, {
      async create(options) {
        const tab = await api.tabs.create(options);
        track(tab?.id, options.active !== false);
        return tab;
      },
      async update(tabId, changes) {
        const tab = await api.tabs.update(tabId, changes);
        track(tabId, changes?.active === true);
        return tab;
      },
    }),
    scripting: wrap(api.scripting, {
      executeScript(options) {
        track(options.target?.tabId);
        return api.scripting.executeScript(options);
      },
    }),
    ...(api.windows?.create && { windows: wrap(api.windows, {
      async create(options) {
        const win = await api.windows.create(options);
        for (const tab of win?.tabs || []) track(tab.id, options.focused !== false);
        return win;
      },
    }) }),
  });
  api.tabs.onUpdated.addListener(updated);
  api.tabs.onRemoved?.addListener(removed);
  const timer = setInterval(() => { for (const tabId of tracked.keys()) paint(tabId); }, 25000);
  function dispose() {
    if (done) return;
    done = true;
    clearInterval(timer);
    api.tabs.onUpdated.removeListener(updated);
    api.tabs.onRemoved?.removeListener(removed);
    signal?.removeEventListener('abort', dispose);
    for (const tabId of tracked.keys()) paint(tabId, true);
    tracked.clear();
  }
  signal?.addEventListener('abort', dispose, { once: true });
  try { return await run(scoped, warn); }
  finally { dispose(); }
}
