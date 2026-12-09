import { MERCHANT_CONVERSATION_OPEN } from '../integrations/cross-border/merchant-conversation.js';

const button = document.getElementById('new-conversation');
const status = document.getElementById('status');
button.addEventListener('click', async () => {
  button.disabled = true;
  status.hidden = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: MERCHANT_CONVERSATION_OPEN });
    if (!result?.ok) throw new Error('open failed');
  } catch {
    status.textContent = '暂时打不开跨境助手，请再试一次。';
    status.hidden = false;
  } finally {
    button.disabled = false;
  }
});
