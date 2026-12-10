import { createTemuCredentialVault } from './temu-credential-vault.js';

export const TEMU_LOGIN_ACCESS = Object.freeze({
  origins: Object.freeze([
    'https://agentseller.temu.com/*',
    'https://agentseller-eu.temu.com/*',
    'https://agentseller-us.temu.com/*',
    'https://seller.kuajingmaihuo.com/*',
  ]),
  permissions: Object.freeze(['webNavigation']),
});

const guidePath = 'integrations/cross-border/temu-login-permission.html';
const guideState = 'pl.crossBorderWorker.temuLoginPermission';
const messageType = 'pl.crossBorder.temu-login-permission';
const guideLifetime = 5 * 60_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const allowedActions = new Set(['status', 'complete', 'cancel']);
const reportedErrors = new Set([
  'platform-account-busy', 'platform-account-credentials', 'platform-account-identity',
  'platform-account-missing', 'platform-account-pairing', 'platform-account-seller-permission',
  'platform-account-workbench',
]);
const guideError = code => Object.assign(new Error('Temu 权限引导无法继续。'), { code });

function requestOwner(sender, config) {
  return {
    page: sender.page.origin + sender.page.pathname, tabId: sender.tabId, documentId: sender.documentId,
    deviceId: config.deviceId, base: config.base, workbenchUrl: config.workbenchUrl || '',
  };
}

const credentialScope = (owner, accountId) => JSON.stringify([
  owner.page, owner.tabId, owner.documentId, owner.deviceId, owner.base, owner.workbenchUrl, accountId,
]);

export function installTemuLoginPermissionFlow(api, resume, { vault = createTemuCredentialVault() } = {}) {
  const storage = api.storage.session;
  const guideUrl = nonce => api.runtime.getURL(guidePath) + '#' + nonce;
  let operations = Promise.resolve();
  function serialize(action) {
    const next = operations.then(action);
    operations = next.catch(() => {});
    return next;
  }

  async function requests() {
    return ((await storage.get(guideState))[guideState] || []).filter(row => row.expiresAt > Date.now());
  }

  async function liveGuide(request) {
    const tab = await api.tabs.get(request.guideTabId).catch(() => null);
    if (!tab || tab.incognito || tab.discarded) return null;
    const expected = guideUrl(request.nonce);
    if (tab.pendingUrl) return tab.pendingUrl === expected ? tab : null;
    return !tab.url || tab.url === expected ? tab : null;
  }

  async function findGuide(rows, owner) {
    const request = rows.find(row => Object.keys(owner).every(key => owner[key] === row.owner[key]));
    const tab = request && await liveGuide(request);
    return tab ? { request, tab } : null;
  }

  async function focus(tab) {
    await api.tabs.update(tab.id, { active: true });
    if (Number.isInteger(tab.windowId)) await api.windows.update(tab.windowId, { focused: true });
  }

  function open({ payload, sender, config }) {
    return serialize(async () => {
      const owner = requestOwner(sender, config);
      const { identifier, countryCode, password } = payload;
      const credentials = identifier && countryCode && password && { identifier, countryCode, password };
      const sealLogin = nonce => credentials && vault.seal(credentialScope(owner, payload.id), nonce, credentials);
      const rows = await requests();
      try {
        const existing = await findGuide(rows, owner);
        if (existing && existing.request.accountId === payload.id) {
          if (credentials) {
            const sealedLogin = await sealLogin(existing.request.nonce);
            await storage.set({ [guideState]: rows.map(row => row === existing.request ? { ...row, sealedLogin } : row) });
          }
          await focus(existing.tab);
          return true;
        }
        const sourceTab = await api.tabs.get(owner.tabId);
        if (!sourceTab || sourceTab.incognito) throw guideError('platform-account-window');
        const nonce = crypto.randomUUID();
        const sealedLogin = await sealLogin(nonce);
        const tab = await api.tabs.create({ url: guideUrl(nonce), openerTabId: owner.tabId, active: true,
          ...(Number.isInteger(sourceTab.windowId) && { windowId: sourceTab.windowId }) });
        if (!Number.isInteger(tab?.id)) throw guideError('platform-account-window');
        const kept = rows.filter(row => row.owner.tabId !== owner.tabId);
        const request = { nonce, owner, accountId: payload.id, guideTabId: tab.id, expiresAt: Date.now() + guideLifetime,
          ...(sealedLogin && { sealedLogin }) };
        try {
          await storage.set({ [guideState]: [...kept, request] });
        } catch (error) {
          await api.tabs.remove(tab.id).catch(() => {});
          throw error;
        }
        for (const previous of rows.filter(row => row.owner.tabId === owner.tabId)) {
          const oldTab = await liveGuide(previous);
          if (oldTab?.url === guideUrl(previous.nonce)) await api.tabs.remove(oldTab.id).catch(() => {});
        }
        return true;
      } catch {
        throw guideError('platform-account-window');
      }
    });
  }

  function pendingFor(sender, config) {
    if (!sender?.page || !config?.deviceId) return Promise.resolve(false);
    return serialize(async () => Boolean(await findGuide(await requests(), requestOwner(sender, config))));
  }

  function focusFor(sender, config) {
    if (!sender?.page || !config?.deviceId) return Promise.resolve(false);
    return serialize(async () => {
      const guide = await findGuide(await requests(), requestOwner(sender, config));
      if (!guide) return false;
      try { await focus(guide.tab); }
      catch { throw guideError('platform-account-window'); }
      return true;
    });
  }

  async function handle(message, guideSender) {
    const request = await serialize(async () => {
      const rows = await requests();
      const pending = rows.find(row => row.nonce === message.nonce && row.guideTabId === guideSender.tab.id);
      if (!pending) throw guideError('expired');
      if (message.action === 'status') return;
      if (message.action === 'complete' && !await api.permissions.contains(TEMU_LOGIN_ACCESS))
        throw guideError('platform-account-seller-permission');
      await storage.set({ [guideState]: rows.filter(row => row !== pending) });
      return pending;
    });
    if (message.action !== 'complete') return;
    const { page, tabId, documentId, deviceId, base, workbenchUrl } = request.owner;
    const credentials = request.sealedLogin && await vault.open(
      credentialScope(request.owner, request.accountId), request.nonce, request.sealedLogin);
    if (request.sealedLogin && !credentials) throw guideError('platform-account-credentials');
    await resume({ ...credentials, id: request.accountId, platformId: 'temu' },
      { page: new URL(page), tabId, documentId }, { deviceId, base, workbenchUrl });
  }

  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== messageType || !allowedActions.has(message.action) ||
        typeof message.nonce !== 'string' || !uuid.test(message.nonce) || sender?.id !== api.runtime.id ||
        sender.url !== guideUrl(message.nonce) || sender.frameId !== 0 || sender.tab?.incognito ||
        !Number.isInteger(sender.tab?.id) || (sender.documentLifecycle && sender.documentLifecycle !== 'active')) return false;
    void handle(message, sender).then(() => respond({ ok: true }), error => {
      const code = error.code === 'expired' || reportedErrors.has(error.code) ? error.code : 'unavailable';
      respond({ ok: false, code });
    });
    return true;
  });
  api.tabs.onRemoved?.addListener(tabId => {
    void serialize(async () => {
      const rows = await requests();
      const kept = rows.filter(row => row.guideTabId !== tabId && row.owner.tabId !== tabId);
      if (kept.length !== rows.length) await storage.set({ [guideState]: kept });
    }).catch(() => {});
  });

  return { open, pendingFor, focusFor };
}
