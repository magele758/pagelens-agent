import { originPatternFromUrl } from '../../lib/optional-permissions.js';
import { workerEndpoint } from './worker.js';
import { normalizeMediaOrigins } from './media.js';
import { TEMU_LOGIN_ACCESS } from './temu-login-permission.js';
import { usesGatewaySession, workbenchEndpoint } from './worker-transport.js';

const accessOrigins = {
  fangguo: ['https://fangguo.com/*'],
  temu: ['https://agentseller-eu.temu.com/*'],
  'temu-market': ['https://www.temu.com/*', 'https://temu.com/*'],
  shopee: ['https://seller.shopee.cn/*'],
  tencent: ['https://docs.qq.com/*'],
  feishu: ['https://*.feishu.cn/*'],
};

const stateLabel = {
  paired: '已连接，等待任务',
  running: '执行中',
  completed: '已完成，回执已送回 Bot',
  cancelled: '已停止，回执已送回 Bot',
  needs_review: '待核对，回执已送回 Bot',
  submission_unknown: '提交结果待核对，回执已送回 Bot',
  failed: '任务失败，回执已送回 Bot',
  'lease-ended': '任务租约已结束',
  'connection-error': '连接暂时不可用',
};

export function bindCrossBorderWorkerPanel(root, api = chrome) {
  if (!root) return;
  const get = key => root.querySelector('[data-cross-border="' + key + '"]');
  const summaryState = root.closest?.('#settings-group-cross-border')?.querySelector('[data-cross-border="summary-state"]')
    || get('summary-state');
  const workbench = get('workbench');
  let savedWorkbench = '';
  let relaySummary = '';
  const showRelay = state => {
    const note = get('relay-state');
    if (!note) return;
    const online = state?.authenticated && state.scope && ['relay_token', 'leader_proxy'].includes(state.mode);
    relaySummary = !state?.enabled ? '' : online ? '中继在线' : '中继重连中';
    note.hidden = !relaySummary;
    note.textContent = online ? 'Bot 中继在线 · ' + state.browserCount + ' 个窗口。Temu 中继派单无需打开本地工作台。'
      : '正在恢复中继，请确认版本与远程工作流中的网关账号已登录。';
    if (summaryState && relaySummary) summaryState.textContent = relaySummary;
    if (online && get('legacy') && !get('legacy').dataset.initialized) {
      get('legacy').open = false;
      get('legacy').dataset.initialized = '1';
    }
  };
  if (get('relay-state')) void api.runtime.sendMessage({ type: 'pl.relay.status' })
    .then(response => showRelay(response?.value)).catch(() => {});
  const send = async (name, fields) => {
    const answer = await api.runtime.sendMessage({ type: 'pl.crossBorder.' + name, ...fields });
    if (!answer?.ok) throw Error(answer?.error || '插件任务服务未响应。');
    return answer.value;
  };
  const paint = data => {
    get('status').textContent = data.paired
      ? [data.name, stateLabel[data.status] || stateLabel.paired, data.taskId, data.message].filter(Boolean).join(' · ')
      : '未连接';
    if (summaryState && !relaySummary) {
      summaryState.textContent = !data.paired
        ? '未连接'
        : data.status === 'running'
          ? '执行中'
          : data.status === 'connection-error'
            ? '连接异常'
            : '已连接';
    }
    get('login').hidden = data.paired;
    get('controls').hidden = !data.paired;
    const value = data.workbenchUrl || '';
    if (value !== savedWorkbench) {
      savedWorkbench = value;
      workbench.value = value;
    }
  };
  const sync = () => send('status').then(paint, error => { get('status').textContent = error.message; });
  bindTemuLogin(get, send, api);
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
      else if (usesGatewaySession(url)) origins.push(originPatternFromUrl(url));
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
          : { origins: accessOrigins[platform] };
        const granted = await api.permissions.request(access);
        const success = platform === 'temu-market' ? 'Temu 选品访问已允许。' : '已允许 ' + button.textContent;
        get('access-status').textContent = granted ? success : '该权限尚未授予。';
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
    if (area === 'local' && changes['pagelens.relay.status.v1']) {
      showRelay(changes['pagelens.relay.status.v1'].newValue);
      if (!relaySummary) void sync();
    }
    if (area === 'local' && ['pl.crossBorderWorker.status', 'pl.crossBorderWorker.connection'].some(key => Object.hasOwn(changes, key)))
      void sync();
  });
  void sync();
}

function bindTemuLogin(get, send, api) {
  const form = get('temu-login-form');
  if (!form) return;
  const select = get('temu-login-account');
  const platform = get('temu-login-platform');
  const status = get('temu-login-message');
  const switchButton = get('temu-login-switch');
  const remove = get('temu-login-remove');
  const cancel = get('temu-login-cancel');
  const link = get('temu-login-link');
  let activeId = '';
  function options(node, rows, fallback) {
    const doc = node.ownerDocument;
    node.replaceChildren(...(rows.length ? rows : [{ id: '', label: fallback }]).map(({ id, label }) => {
      const option = doc.createElement('option');
      option.value = id;
      option.textContent = label;
      return option;
    }));
  }
  function paintLogin(data) {
    const selected = select.value;
    options(select, data.accounts, '请先添加账号');
    const changed = activeId !== data.selectedId;
    activeId = data.selectedId;
    select.value = !changed && data.accounts.some(row => row.id === selected) ? selected : activeId || data.accounts[0]?.id || '';
    switchButton.disabled = !select.value || data.running;
    remove.disabled = !select.value || Boolean(data.pendingId) || data.running;
    cancel.disabled = !data.pendingId;
    status.textContent = data.message || 'Bot 会优先复用当前浏览器的 Temu 登录。';
  }
  const request = (action, fields) => send('temu-login-' + action, fields);
  const syncLogin = () => request('status').then(paintLogin).catch(error => { status.textContent = error.message; });
  const action = async (button, run) => {
    button.disabled = true;
    try { await run(); }
    catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    const password = get('temu-login-password');
    const credential = { phone: get('temu-login-phone').value, countryCode: get('temu-login-country').value, password: password.value };
    password.value = '';
    void action(form.querySelector('button'), async () => {
      paintLogin(await request('add', { label: get('temu-login-label').value, credential }));
      form.reset();
    });
  });
  get('temu-login-load').addEventListener('click', event => void action(event.currentTarget, async () => {
    const rows = await request('platform');
    options(platform, rows, '暂无可用账号');
    platform.hidden = false;
    link.hidden = rows.length === 0;
    status.textContent = rows.length ? '请选择要使用的工作台店铺。' : '未找到已启用自动登录的工作台账号。';
  }));
  link.addEventListener('click', () => void action(link, async () => paintLogin(await request('add', { platformId: platform.value }))));
  switchButton.addEventListener('click', async () => {
    switchButton.disabled = true;
    try {
      if (api.permissions?.request && !await api.permissions.request(TEMU_LOGIN_ACCESS))
        throw Error('请允许访问 Temu 官方卖家中心和登录窗口。');
      paintLogin(await request('switch', { id: select.value }));
    } catch (error) { status.textContent = error.message; switchButton.disabled = false; }
  });
  remove.addEventListener('click', () => void action(remove, async () => paintLogin(await request('remove', { id: select.value }))));
  cancel.addEventListener('click', () => void action(cancel, async () => paintLogin(await request('cancel'))));
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && Object.hasOwn(changes, 'pl.temuLogin.accounts')) void syncLogin();
    if (area === 'local' && Object.hasOwn(changes, 'pl.crossBorderWorker.connection')) void syncLogin();
  });
  void syncLogin();
  const connect = get('private-connect');
  const existing = get('private-current');
  const stop = get('private-stop');
  const note = get('private-status');
  if (!connect || !existing || !stop || !note) return;
  const authorize = get('private-authorize');
  authorize?.addEventListener('click', async event => {
    if (!event.isTrusted || authorize.disabled) return;
    authorize.disabled = true;
    const message = get('grant-status');
    message.textContent = '正在核对中继、店铺和 Bot 授权…';
    try {
      const response = await api.runtime.sendMessage({ type: 'pl.privateTemu', action: 'authorize' });
      message.textContent = response?.ok ? response.value : response?.error || '未能保存授权。';
    } catch { message.textContent = '未能连接插件，请重试。'; }
    finally { authorize.disabled = false; }
  });
  let busy = false;
  async function privateAction(action) {
    if (busy) return;
    busy = true;
    try {
      const id = select.value;
      if (action === 'connect' || action === 'use-current') {
        if (action === 'connect' && !id) throw Error('请先选择 Temu 账号。');
        if (!await api.permissions.request(TEMU_LOGIN_ACCESS)) throw Error('请允许访问 Temu 卖家中心。');
        note.textContent = '正在核对隐身窗口，请在官方页面完成必要验证…';
        connect.disabled = existing.disabled = true;
      }
      const response = await api.runtime.sendMessage({ type: 'pl.privateTemu', action, id });
      if (!response?.ok) throw Error(response?.error || '暂时无法连接隐身窗口。');
      const state = response.value;
      connect.hidden = existing.hidden = state.enabled;
      stop.hidden = !state.enabled;
      if (authorize) authorize.hidden = !state.online;
      note.textContent = state.enabled ? [state.shopName, state.online ? '中继在线' : state.message || '正在连接中继'].filter(Boolean).join(' · ') : '未连接';
    } catch (error) { note.textContent = error.message; }
    finally { connect.disabled = existing.disabled = false; busy = false; }
  }
  existing.addEventListener('click', () => void privateAction('use-current'));
  connect.addEventListener('click', () => void privateAction('connect'));
  stop.addEventListener('click', () => void privateAction('stop'));
  api.storage.onChanged.addListener(changes => {
    if (changes['pl.temu.private.window'] || changes['pl.temu.private.pagelens.relay.status.v1'])
      void privateAction('status');
  });
  void privateAction('status');
}
