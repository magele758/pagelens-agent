export const privateBindingKey = 'pl.temu.private.window';

// Chrome's spanning worker can see both cookie stores. Never let foreground focus
// choose the destination, or let a caller operate on a tab borrowed from the other store.
export function sessionApi(api, privateWindowId) {
  const privateMode = privateWindowId !== undefined;
  const owns = tab => tab && Boolean(tab.incognito) === privateMode;
  const denied = () => Error('目标浏览器窗口已关闭或登录环境不匹配，请重新连接。');
  const get = async id => {
    if (!Number.isInteger(id)) throw denied();
    const tab = await api.tabs.get(id);
    if (!owns(tab) || privateMode && tab.windowId !== privateWindowId) throw denied();
    return tab;
  };
  const windowFor = async requested => {
    if (privateMode && !Number.isInteger(privateWindowId)) throw denied();
    const id = requested ?? privateWindowId;
    const win = id != null ? await api.windows.get(id) :
      (await api.windows.getAll({ windowTypes: ['normal'] })).filter(owns).sort((a, b) => Number(b.focused) - Number(a.focused))[0];
    if (!owns(win) || !Number.isInteger(win.id) || privateMode && win.id !== privateWindowId) throw denied();
    return win.id;
  };
  const wrap = (base, methods) => Object.assign(Object.create(base || null), methods);
  const created = new Set();
  const tabs = wrap(api.tabs, {
    get,
    async query(options) {
      return (await api.tabs.query(options)).filter(tab => owns(tab) && (!privateMode || tab.windowId === privateWindowId));
    },
    async create(options) {
      const windowId = await windowFor(options.windowId);
      const tab = await api.tabs.create({ ...options, windowId });
      if (!owns(tab) || tab.windowId !== windowId) throw denied();
      if (privateMode) created.add(tab.id);
      return tab;
    },
    async update(id, changes) {
      await get(id);
      return api.tabs.update(id, changes);
    },
    async remove(ids) {
      for (const id of [ids].flat()) {
        await get(id);
        if (privateMode && !created.has(id)) throw denied();
      }
      await api.tabs.remove(ids);
      for (const id of [ids].flat()) created.delete(id);
    },
    async sendMessage(id, ...args) {
      await get(id);
      return api.tabs.sendMessage(id, ...args);
    },
  });
  const windows = wrap(api.windows, {
    async update(id, changes) {
      await windowFor(id);
      return api.windows.update(id, changes);
    },
    // Private operations open owned tabs in the pinned window only.
    ...(privateMode ? { create: undefined, remove: undefined } :
      { create: options => api.windows.create({ ...options, incognito: false }) }),
  });
  const scripting = wrap(api.scripting, {
    async executeScript(options) {
      await get(options.target.tabId);
      return api.scripting.executeScript(options);
    },
  });
  // Temu opens its own login window. Keep this exception local to the login
  // attempt, with no ability to navigate, enumerate or close other windows.
  function privateLoginPopup(sourceId, observed, isSourcePopup) {
    const popup = async id => {
      if (!observed.has(id)) throw denied();
      await get(sourceId);
      const tab = await api.tabs.get(id);
      if (!owns(tab) || !isSourcePopup(tab)) throw denied();
      return tab;
    };
    return {
      get: popup,
      async execute(options) {
        await popup(options.target.tabId);
        return api.scripting.executeScript(options);
      },
      async focus(id) {
        const tab = await popup(id);
        await api.tabs.update(id, { active: true });
        await api.windows.update(tab.windowId, { focused: true });
      },
      async close(id) {
        const tab = await popup(id);
        if (tab.openerTabId !== sourceId) throw denied();
        await api.tabs.remove(id);
      },
    };
  }
  // Never persist private order watermarks in the regular profile.
  return wrap(api, { tabs, windows, scripting, ...(privateMode && { privateWindowId, privateLoginPopup, storage: { local: null } }) });
}
