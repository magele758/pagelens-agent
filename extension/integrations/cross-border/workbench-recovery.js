import { loadUiProfile } from '../../lib/ui-profile.js';
import { isWorkbenchPage, loadConfiguredWorkbenchOrigins } from './platform-account-bridge.js';

export async function merchantWorkbench(profile) {
  const fromPackage = profile === undefined;
  if (fromPackage) await loadConfiguredWorkbenchOrigins();
  const config = await (fromPackage ? loadUiProfile() : profile);
  if (!config?.isMerchant) return null;
  try {
    const page = new URL(config.workbenchUrl);
    if (page.protocol === 'https:' && isWorkbenchPage(page) &&
        new URL(config.gatewayBaseUrl).origin === page.origin) return page;
  } catch { /* Missing or invalid package metadata must not select a different environment. */ }
  return null;
}

// The merchant ZIP declares production and loopback pages. Only the test
// package adds the test gateway. Chrome match patterns cannot constrain ports.
export async function workbenchOrigins(profile) {
  const primary = await merchantWorkbench(profile);
  if (!primary) return new Set();
  return new Set([primary.origin, 'https://allinone.uban360.com',
    'http://127.0.0.1:3012', 'http://localhost:3012']);
}

async function workbenchTabs(api, origins) {
  const url = [...origins].map(origin => {
    const page = new URL(origin);
    return page.protocol + '//' + page.hostname + '/ai-shop-cross-country*';
  });
  if (!url.length) return [];
  const tabs = await api.tabs.query({ url });
  return tabs.filter(tab => {
    if (tab.incognito || tab.discarded || tab.pendingUrl || !Number.isInteger(tab.id) || !tab.url) return false;
    try {
      const page = new URL(tab.url);
      return origins.has(page.origin) && isWorkbenchPage(page);
    } catch { return false; }
  });
}

// The worker owns one task queue. Never let background tabs race a foreground
// workbench to claim it when Chrome reloads several environments together.
export async function preferredWorkbenchTab(api, origins, tabId) {
  const tabs = await workbenchTabs(api, origins);
  const sender = tabs.find(tab => tab.id === tabId);
  if (sender) return sender;
  const [preferred] = tabs.sort((a, b) => Number(!!b.active) - Number(!!a.active) ||
    (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.id - b.id);
  return preferred;
}

export async function preferredWorkbench(api, origins) {
  const preferred = await preferredWorkbenchTab(api, origins);
  return preferred && new URL(preferred.url).origin;
}

// Runs once in the isolated world, on the current document only. Check again
// here because the tab may have navigated since tabs.query.
export function refreshIdleWorkbench(origin) {
  if (location.origin !== origin || !['/ai-shop-cross-country', '/ai-shop-cross-country/'].includes(location.pathname)) return;
  // Never discard a draft, upload, running task or another business screen.
  // Attach the live bridge to these pages instead of navigating away.
  if (!/^#\/ai-tools-kj-cross\?/.test(location.hash) ||
      new URLSearchParams(location.hash.split('?')[1]).get('menu') !== 'market' ||
      document.querySelector('[role="dialog"], [aria-busy="true"], [contenteditable="true"]') ||
      [...document.querySelectorAll('input,textarea,select')].some(el =>
        el.type !== 'hidden' && (el.value || el.checked) &&
        !el.matches?.('.kj-platform-accounts__region > select:enabled'))) return 'attach';
  // Both the installation guide and an already connected account panel can
  // outlive the previous extension context.
  // Reopen that panel via the same one-shot key as the manual refresh button.
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    if (!dialog.matches('.kj-bot-dialog') ||
        !dialog.querySelector('.kj-platform-accounts') ||
        dialog.querySelector('.kj-platform-accounts form, .kj-platform-accounts button:disabled') ||
        document.querySelectorAll('dialog[open]').length !== 1) return 'attach';
    const chat = dialog.querySelector('iframe.kj-bot-tango-host')?.contentDocument
      ?.getElementById('tango-root')?.shadowRoot;
    const input = chat?.querySelector('textarea.bot-composer-input');
    if (!input || input.value || input.disabled ||
        chat.querySelector('.bot-stop-button.is-live, [aria-label="待发送附件"], [data-testid="pending-bot-quote"]'))
      return 'attach';
    try { sessionStorage.setItem('kj.bot.reopen-platform-accounts', String(Date.now())); }
    catch { return 'attach'; }
  }
  location.reload();
  return 'reload';
}

export async function recoverWorkbenches(api, reason, profile) {
  if (!['install', 'update'].includes(reason)) return;
  const tabs = await workbenchTabs(api, await workbenchOrigins(profile));
  await Promise.allSettled(tabs.map(async tab => {
    const { origin } = new URL(tab.url);
    const [frame] = await api.scripting.executeScript({
      target: { tabId: tab.id }, func: refreshIdleWorkbench, args: [origin],
    });
    if (frame?.result === 'attach' && frame.documentId) {
      await api.scripting.executeScript({
        target: { tabId: tab.id, documentIds: [frame.documentId] },
        files: ['integrations/cross-border/platform-account-marker.js'],
      });
    }
  }));
}
