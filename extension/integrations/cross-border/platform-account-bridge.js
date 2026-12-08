export const PLATFORM_ACCOUNT_MESSAGE = 'pl.crossBorder.platform-accounts';
const PLATFORM_SCOPE_MESSAGE = 'pl.crossBorder.platform-account-scope';
const WORKBENCH_PATH = '/ai-shop-cross-country';
const WORKBENCH_ORIGIN = 'https://allinone.uban360.com';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const EDITION = '0-6';

const failures = {
  'platform-account-pairing': '请先连接本页面对应的 PageLens 派单服务。',
  'platform-account-identity': '当前工作台账号与 PageLens 配对账号不一致，请核对后重新配对。',
  'platform-account-workbench': '无法核对当前工作台登录，请刷新工作台后重试。',
  'platform-account-unavailable': '暂时无法读取平台与账号，请检查 PageLens 连接后重试。',
  'platform-account-agreement': 'Temu 登录协议已更新，请刷新状态后重新授权。',
  'platform-account-invalid': '请核对平台与账号信息后重试。',
  'platform-account-busy': '浏览器正在处理任务，请稍后再操作平台账号。',
  'platform-account-unsupported': '此平台暂未接入浏览器登录。',
  'platform-account-missing': '此账号已移除，请刷新账号列表。',
  'platform-account-credentials': '请检查账号和密码后重试。',
  'platform-account-window': '暂时无法打开官方登录窗口，请检查 Chrome 的弹窗设置。',
  'platform-account-signout': '暂时无法核实 Temu 已退出，请查看当前浏览器里的 Temu 页面。',
  'platform-account-seller-permission': '请允许 PageLens 访问 Temu 卖家中心。',
};

export function platformAccountError(code) {
  return Object.assign(new Error(failures[code]), { code });
}

export function platformAccountFailure(error) {
  const code = Object.hasOwn(failures, error?.code) ? error.code : 'platform-account-unavailable';
  return { ok: false, code, error: failures[code] };
}

function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}

function isLocalPage(page) {
  return page.protocol === 'http:' && LOOPBACK_HOSTS.has(page.hostname) && page.port === '3012';
}

export function isWorkbenchPage(page) {
  return page && !page.username && !page.password &&
    [WORKBENCH_PATH, WORKBENCH_PATH + '/'].includes(page.pathname) &&
    (page.origin === WORKBENCH_ORIGIN || isLocalPage(page));
}

function readWorkbenchSender(sender) {
  const page = parseUrl(sender?.url);
  if (!isWorkbenchPage(page) || page.origin !== sender.origin || sender.frameId !== 0 ||
      sender.documentLifecycle !== 'active' || !Number.isInteger(sender.tab?.id) || sender.tab.incognito ||
      typeof sender.documentId !== 'string' || !sender.documentId) return null;
  return { page, tabId: sender.tab.id, documentId: sender.documentId };
}

export function platformAccountSender(sender) {
  return sender?.id ? null : readWorkbenchSender(sender);
}

export function platformAccountContentSender(sender, extensionId) {
  return extensionId && sender?.id === extensionId ? readWorkbenchSender(sender) : null;
}

export function checkPlatformAccountPairing(config, page) {
  const endpoint = parseUrl(config?.base);
  if (!config?.deviceId || !config?.token || !endpoint)
    throw platformAccountError('platform-account-pairing');
  if (config.workbenchUrl) {
    const workbench = parseUrl(config.workbenchUrl);
    if (!isWorkbenchPage(workbench) || workbench.origin !== page.origin ||
        endpoint.origin !== workbench.origin) throw platformAccountError('platform-account-pairing');
  } else if (isLocalPage(page)
    ? !LOOPBACK_HOSTS.has(endpoint.hostname)
    : endpoint.origin !== page.origin || !endpoint.pathname.startsWith('/aipaas-cgw/ai-agent-node/')) {
    throw platformAccountError('platform-account-pairing');
  }
}

export async function readPlatformAccountScope(api, sender) {
  return api.tabs.sendMessage(sender.tabId, {
    type: PLATFORM_SCOPE_MESSAGE, origin: sender.page.origin, pathname: sender.page.pathname,
  }, { documentId: sender.documentId }).catch(() => null);
}

export function validPlatformAccountScope(scope) {
  return Boolean(scope?.edition === EDITION && ['0', '1'].includes(scope.identify) &&
    typeof scope.userId === 'string' && scope.userId && typeof scope.tenantId === 'string' && scope.tenantId &&
    ((scope.identify === '0') === (scope.tenantId === '0')));
}

export function matchesPlatformAccountScope(pairingScope, browserScope) {
  return Boolean(validPlatformAccountScope(pairingScope) && validPlatformAccountScope(browserScope) &&
    ['userId', 'tenantId', 'identify'].every(key => pairingScope[key] === browserScope[key]));
}

function field(input, key, maxLength, required = false) {
  const value = input[key];
  if (!required && value === undefined) return undefined;
  if (typeof value !== 'string' || !value.length || value.length > maxLength ||
      (key !== 'password' && (value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value))))
    throw platformAccountError('platform-account-invalid');
  return value;
}

export function platformAccountRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw platformAccountError('platform-account-invalid');
  const { action } = input;
  switch (action) {
    case 'task-center': {
      const command = input.command;
      if (command === 'list' && Object.keys(input).length === 2) return { action, payload: { action: command } };
      if (command === 'cancel' && Object.keys(input).length === 3)
        return { action, payload: { action: command, id: field(input, 'id', 128, true) } };
      throw platformAccountError('platform-account-invalid');
    }
    case 'connect':
      if (Object.keys(input).length !== 1) throw platformAccountError('platform-account-invalid');
      return { action, payload: {} };
    case 'list':
      return { action, payload: {} };
    case 'save':
      return { action, payload: {
        id: field(input, 'id', 128), platformId: field(input, 'platformId', 128, true),
        label: field(input, 'label', 64, true), countryCode: field(input, 'countryCode', 8),
        identifier: field(input, 'identifier', 32), password: field(input, 'password', 160),
        agreementRevision: field(input, 'agreementRevision', 64),
      } };
    case 'set-auto-login':
      if (typeof input.enabled !== 'boolean') throw platformAccountError('platform-account-invalid');
      return { action, payload: { id: field(input, 'id', 128, true),
        platformId: field(input, 'platformId', 128, true), enabled: input.enabled,
        agreementRevision: field(input, 'agreementRevision', 64, input.enabled) } };
    case 'delete':
    case 'login':
      return { action, payload: { id: field(input, 'id', 128, true),
        platformId: field(input, 'platformId', 128, true) } };
    case 'logout':
    case 'refresh':
    case 'open':
      return { action, payload: { platformId: field(input, 'platformId', 128) } };
    case 'save-platform':
      return { action, payload: { id: field(input, 'id', 128), name: field(input, 'name', 64, true) } };
    case 'delete-platform':
      return { action, payload: { id: field(input, 'id', 128, true) } };
    default:
      throw platformAccountError('platform-account-invalid');
  }
}
