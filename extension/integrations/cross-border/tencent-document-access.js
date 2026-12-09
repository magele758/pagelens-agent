import { platformAccountError } from './platform-account-bridge.js';

export const TENCENT_DOCUMENT_ACCESS = Object.freeze({ origins: Object.freeze(['https://docs.qq.com/*']) });
const guidePath = 'integrations/cross-border/tencent-document-access.html';

export function createTencentDocumentAccess(api) {
  return async (command, tabId) => {
    try {
      if (await api.permissions.contains(TENCENT_DOCUMENT_ACCESS)) return { status: 'ready' };
      if (command === 'status') return { status: 'blocked' };
      if (command !== 'open') throw new Error('Unknown access command');
      const source = await api.tabs.get(tabId);
      if (!source || source.incognito || !Number.isInteger(source.windowId)) throw new Error('Invalid workbench tab');
      const url = api.runtime.getURL(guidePath);
      const guide = (await api.tabs.query({ windowId: source.windowId })).find(tab =>
        !tab.incognito && tab.openerTabId === tabId && (tab.pendingUrl || tab.url) === url);
      if (guide?.id !== undefined) await api.tabs.update(guide.id, { active: true });
      else await api.tabs.create({ url, windowId: source.windowId, openerTabId: tabId, active: true });
      return { status: 'opened' };
    } catch {
      throw platformAccountError('platform-account-document-access');
    }
  };
}
