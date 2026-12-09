import { TENCENT_DOCUMENT_ACCESS } from './tencent-document-access.js';

const allow = document.getElementById('allow');
const close = document.getElementById('close');
const status = document.getElementById('status');
const restricted = 'Chrome 暂时无法授予访问。可以回到工作台，改用腾讯文档导出的 XLSX 原件。';

async function returnToWorkbench() {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.openerTabId !== undefined) await chrome.tabs.update(tab.openerTabId, { active: true }).catch(() => {});
  if (tab?.id !== undefined) await chrome.tabs.remove(tab.id);
}

allow.addEventListener('click', async () => {
  allow.disabled = true;
  try {
    if (await chrome.permissions.request(TENCENT_DOCUMENT_ACCESS)) {
      status.textContent = '已允许读取腾讯文档。';
      await returnToWorkbench();
      return;
    }
    status.textContent = '尚未允许读取腾讯文档。这次同步已暂停。';
  } catch {
    status.textContent = restricted;
  }
  allow.disabled = false;
});

close.addEventListener('click', () => { void returnToWorkbench().catch(() => {}); });
chrome.permissions.contains(TENCENT_DOCUMENT_ACCESS).then(ready => {
  if (ready) {
    status.textContent = '腾讯文档访问已可用。';
    close.textContent = '返回工作台';
    return;
  }
  allow.disabled = false;
}, () => { status.textContent = restricted; });
