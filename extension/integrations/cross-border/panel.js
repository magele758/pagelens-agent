import { originPatternFromUrl } from '../../lib/optional-permissions.js';
import { workerEndpoint } from './worker.js';
import { normalizeMediaOrigins } from './media.js';
import { workbenchEndpoint } from './worker-transport.js';

const sellerOrigins = {
  fangguo: ['https://fangguo.com/*'],
  temu: ['https://agentseller.temu.com/*', 'https://agentseller-eu.temu.com/*'],
  shopee: ['https://seller.shopee.cn/*'],
  tencent: ['https://docs.qq.com/*'],
};

const stateLabel = {
  paired: '已连接，等待任务',
  running: '执行中',
  completed: '已完成，回执已送回 Bot',
  needs_review: '待核对，回执已送回 Bot',
  submission_unknown: '提交结果待核对，回执已送回 Bot',
  failed: '任务失败，回执已送回 Bot',
  'lease-ended': '任务租约已结束',
  'connection-error': '连接暂时不可用',
};

export function bindCrossBorderWorkerPanel(root, api = chrome) {
  if (!root) return;
  const get = key => root.querySelector('[data-cross-border="' + key + '"]');
  const workbench = get('workbench');
  let savedWorkbench = '';
  const send = async (name, fields) => {
    const answer = await api.runtime.sendMessage({ type: 'pl.crossBorder.' + name, ...fields });
    if (!answer?.ok) throw Error(answer?.error || '插件任务服务未响应。');
    return answer.value;
  };
  const paint = data => {
    get('status').textContent = data.paired
      ? [data.name, stateLabel[data.status] || stateLabel.paired, data.taskId, data.message].filter(Boolean).join(' · ')
      : '未连接';
    get('login').hidden = data.paired;
    get('controls').hidden = !data.paired;
    const value = data.workbenchUrl || '';
    if (value !== savedWorkbench) {
      savedWorkbench = value;
      workbench.value = value;
    }
  };
  const sync = () => send('status').then(paint, error => { get('status').textContent = error.message; });
  const connect = get('pair');
  const disconnect = get('disconnect');
  connect.addEventListener('click', async () => {
    connect.disabled = true;
    try {
      const url = workerEndpoint(get('url').value.trim());
      const workbenchUrl = workbenchEndpoint(workbench.value, url);
      const media = normalizeMediaOrigins(get('media').value);
      const origins = media.map(originPatternFromUrl);
      if (workbenchUrl) origins.push(originPatternFromUrl(workbenchUrl));
      if (origins.length && api.permissions?.request && !await api.permissions.request({ origins }))
        throw Error('尚未允许访问工作台或素材站点。');
      await send('pair', { url, code: get('code').value,
        name: get('name').value, mediaOrigins: get('media').value, workbenchUrl });
      get('code').value = '';
      await sync();
    } catch (error) { get('status').textContent = error.message; }
    finally { connect.disabled = false; }
  });
  const saveWorkbench = get('save-workbench');
  saveWorkbench.addEventListener('click', async () => {
    saveWorkbench.disabled = true;
    try {
      await send('configure-workbench', { workbenchUrl: workbench.value });
      await sync();
    } catch (error) { get('status').textContent = error.message; }
    finally { saveWorkbench.disabled = false; }
  });
  for (const button of root.querySelectorAll('[data-cross-border-access]')) {
    button.addEventListener('click', async () => {
      try {
        const platform = button.dataset.crossBorderAccess;
        const access = platform === 'native'
          ? { permissions: ['nativeMessaging'] }
          : { origins: sellerOrigins[platform] };
        const granted = await api.permissions.request(access);
        get('access-status').textContent = granted ? '已允许 ' + button.textContent : '该权限尚未授予。';
      } catch (error) { get('access-status').textContent = error.message; }
    });
  }
  get('poll').addEventListener('click', async () => {
    try {
      await send('poll');
      await sync();
    } catch (error) { get('status').textContent = error.message; }
  });
  disconnect.addEventListener('click', async () => {
    try {
      await send('disconnect');
      await sync();
    } catch (error) { get('status').textContent = error.message; }
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && ['pl.crossBorderWorker.status', 'pl.crossBorderWorker.connection'].some(key => Object.hasOwn(changes, key)))
      void sync();
  });
  void sync();
}
