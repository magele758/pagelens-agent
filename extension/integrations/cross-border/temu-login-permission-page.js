import { TEMU_LOGIN_ACCESS } from './temu-login-permission.js';

const nonce = location.hash.slice(1);
const allow = document.getElementById('allow');
const close = document.getElementById('close');
const status = document.getElementById('status');
const send = action => chrome.runtime.sendMessage({ type: 'pl.crossBorder.temu-login-permission', nonce, action });
const messages = {
  expired: '这个授权窗口已失效，请回到跨境工作台重新点击登录。',
  'platform-account-busy': 'PageLens 正在处理其他任务，请稍后回到跨境工作台重试。',
  'platform-account-credentials': '请回到跨境工作台，在原 Temu 账号上重新登录。',
  'platform-account-identity': '工作台账号已切换，请确认账号后重新登录 Temu。',
  'platform-account-missing': '找不到原先选中的 Temu 账号，请回到跨境工作台重新选择。',
  'platform-account-pairing': 'PageLens 连接已变更，请回到跨境工作台重新连接。',
  'platform-account-workbench': '暂时无法核验工作台登录，请回到跨境工作台刷新后重试。',
};
const showError = code => { status.textContent = messages[code] || '暂时无法继续 Temu 登录，请回到跨境工作台重试。'; };

async function closeTab() {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined) await chrome.tabs.remove(tab.id);
}

allow.addEventListener('click', async () => {
  allow.disabled = true;
  close.disabled = true;
  try {
    // Chrome's optional permission prompt must start directly in the extension page's click.
    if (!await chrome.permissions.request(TEMU_LOGIN_ACCESS)) {
      status.textContent = '尚未允许访问 Temu 卖家中心。可以再次授权，也可以关闭此页。';
      allow.disabled = false;
      return;
    }
    const reply = await send('complete');
    if (reply?.ok) {
      status.textContent = '已授权，正在继续登录。';
      await closeTab();
    } else if (reply?.code === 'platform-account-seller-permission') {
      status.textContent = 'Chrome 尚未授予全部权限，请再次授权。';
      allow.disabled = false;
    } else {
      showError(reply?.code);
    }
  } catch {
    showError();
  } finally {
    close.disabled = false;
  }
});

close.addEventListener('click', async () => {
  await send('cancel').catch(() => {});
  await closeTab();
});

send('status').then(reply => {
  if (reply?.ok) allow.disabled = false;
  else showError(reply?.code);
}, () => showError('expired'));
