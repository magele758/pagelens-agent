import { platformAccountSender } from './platform-account-bridge.js';

export const MERCHANT_PANEL = 'sidepanel/merchant.html';
export const MERCHANT_CONVERSATION_OPEN = 'pl.crossBorder.merchant-conversation.open';
export const MERCHANT_CONVERSATION_CLAIM = 'pl.crossBorder.merchant-conversation.claim';
const readyFor = 10 * 60 * 1000;
const tokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const workbench = 'https://allinone.uban360.com/ai-shop-cross-country/';
const keyFor = tabId => `pl.merchant-conversation.${tabId}`;

export function usesMerchantPanel(api) {
  return api.runtime.getManifest().side_panel?.default_path === MERCHANT_PANEL;
}

export function installMerchantConversation(api, now = Date.now) {
  if (!usesMerchantPanel(api)) return;
  const storage = api.storage.session;
  const claiming = new Set();

  async function open() {
    const tab = await api.tabs.create({ url: 'about:blank' });
    if (!Number.isInteger(tab.id)) throw new Error('没有打开工作台标签页。');
    const key = keyFor(tab.id);
    try {
      const token = crypto.randomUUID();
      const url = new URL(workbench);
      url.hash = `#/ai-tools-kj-cross?${new URLSearchParams({ view: 'tools', menu: 'market', newConversation: token })}`;
      await storage.set({ [key]: { token, expiresAt: now() + readyFor } });
      await api.tabs.update(tab.id, { url: url.href });
    } catch (error) {
      await storage.remove(key).catch(() => {});
      await api.tabs.remove(tab.id).catch(() => {});
      throw error;
    }
  }

  async function claim(tabId, token) {
    if (claiming.has(tabId)) return false;
    claiming.add(tabId);
    const key = keyFor(tabId);
    try {
      const record = (await storage.get(key))[key];
      if (!record || record.token !== token || record.expiresAt < now()) return false;
      await storage.remove(key);
      return true;
    } finally {
      claiming.delete(tabId);
    }
  }

  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== MERCHANT_CONVERSATION_OPEN || sender.id !== api.runtime.id ||
        sender.url !== api.runtime.getURL(MERCHANT_PANEL)) return false;
    void open().then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  });
  api.runtime.onMessageExternal.addListener((message, sender, respond) => {
    if (message?.type !== MERCHANT_CONVERSATION_CLAIM || !tokenPattern.test(message.token ?? '')) return false;
    const source = platformAccountSender(sender);
    if (!source || source.page.origin !== new URL(workbench).origin) return false;
    void claim(source.tabId, message.token).then(ok => respond({ ok }), () => respond({ ok: false }));
    return true;
  });
  api.tabs.onRemoved.addListener(tabId => { void storage.remove(keyFor(tabId)).catch(() => {}); });
}
