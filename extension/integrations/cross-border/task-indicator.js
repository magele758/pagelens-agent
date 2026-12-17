// Executed in Chrome's isolated world. Keep the text out of seller page scans.
export function paintTaskIndicator(id, label, foreground) {
  const key = Symbol.for('pagelens.crossBorder.indicator');
  let state = document[key];
  if (!state) {
    if (!label || !document.documentElement || location.protocol !== 'https:' ||
        !/(^|\.)(temu\.com|kuajingmaihuo\.com|seller(?:-[a-z]+)?\.tiktok\.com|seller\.tiktokshopglobalselling\.com|seller\.tiktokshop\.com|feishu\.cn|docs\.qq\.com|seller\.shopee\.cn)$/i.test(location.hostname)) return;
    const host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;display:block!important';
    const shadow = host.attachShadow({ mode: 'closed' });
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
          radial-gradient(ellipse 22% 92% at 14% 0%, #8071ff38, #8071ff16 48%, transparent),
          radial-gradient(ellipse 21% 68% at 36% 0%, #25c6ff38, #25c6ff15 46%, transparent),
          radial-gradient(ellipse 19% 100% at 56% 0%, #437cff3b, #437cff14 52%, transparent),
          radial-gradient(ellipse 24% 77% at 76% 0%, #a56aff32, #a56aff12 48%, transparent),
          radial-gradient(ellipse 20% 92% at 97% 0%, #32d9ec38, #32d9ec15 46%, transparent);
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
      .notice { position:absolute; top:12px; left:50%; transform:translateX(-50%);
        display:flex; align-items:center; gap:9px; width:max-content; max-width:94%;
        border:1px solid #a8ccff88; border-radius:22px; background:#112045ed; color:white;
        padding:8px 15px; box-shadow:0 4px 16px #13255330; font:500 13px/1.5 system-ui,sans-serif }
      svg { flex:none; color:#7de9ff }
      small { font:inherit; color:#cbe0ff; border-left:1px solid #bdd7ff55; padding-left:9px }
    </style><div class="edge" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="notice" role="status">
      <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor"><path d="M8 2Q9 9 16 10Q9 11 8 18Q7 11 0 10Q7 9 8 2M16 0Q16 4 20 4Q16 5 16 8Q15 5 12 4Q15 4 16 0"/></svg>
      <span></span><small></small></div>`;
    state = document[key] = { host, entries: new Map(), title: shadow.querySelector('span'), hint: shadow.querySelector('small') };
  }
  clearTimeout(state.entries.get(id)?.timer);
  if (label) {
    const timer = setTimeout(() => paintTaskIndicator(id, null), 65000);
    state.entries.set(id, { label, foreground, timer });
  } else state.entries.delete(id);
  if (!state.entries.size) {
    state.host.remove();
    delete document[key];
    return;
  }
  if (!state.host.isConnected) document.documentElement.append(state.host);
  const tasks = [...state.entries.values()];
  const active = tasks.find(task => task.foreground) || tasks[0];
  state.title.textContent = '跨境助手正在' + active.label;
  state.hint.textContent = active.foreground ? '请保持前台，勿关闭或最小化' : '可切换标签页，请勿关闭此页';
}

// Scope observers to the task's own API. Do not change focus or patch shared Chrome APIs.
export async function withTaskIndicator(api, label, run, signal) {
  if (!api?.tabs?.onUpdated?.addListener || !api.scripting?.executeScript || typeof label !== 'string') return run(api);
  const id = crypto.randomUUID();
  const tracked = new Map();
  let done = false;
  function paint(tabId, remove = false) {
    try {
      void api.scripting.executeScript({ target: { tabId }, world: 'ISOLATED',
        func: paintTaskIndicator, args: [id, remove ? null : label, tracked.get(tabId)] }).catch(() => {});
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
  try { return await run(scoped); }
  finally { dispose(); }
}
