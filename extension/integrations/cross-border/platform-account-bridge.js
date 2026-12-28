import { tiktokCommand } from './tiktok-shop.js';
import { isTencentWorksheetName } from '../../flows/temu/hosted/pricing/online.js';

export const PLATFORM_ACCOUNT_MESSAGE = 'pl.crossBorder.platform-accounts';
const PLATFORM_SCOPE_MESSAGE = 'pl.crossBorder.platform-account-scope';
const WORKBENCH_PATH = '/ai-shop-cross-country';
const DEFAULT_WORKBENCH_ORIGINS = Object.freeze(['https://allinone.uban360.com', 'https://10.2.31.12:21006']);
const WORKBENCH_ORIGINS = new Set(DEFAULT_WORKBENCH_ORIGINS);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const EDITION = '0-6';
let configuredWorkbenchOrigins = new Set();
let configuredOriginsPromise = null;

const failures = {
  'platform-account-fulfillment-route': '未能唯一核实已授权的店铺窗口，请检查中继在线状态和店铺名称。',
  'platform-account-grant-login': '请先登录对应区域的 Temu 商家后台。',
  'platform-account-grant-unsupported': '当前区域暂未找到探果，可稍后补齐授权。',
  'platform-account-grant-shop': '未核实店铺或区域，已停止授权。',
  'platform-account-grant-form': '未能核对探果授权表单，请检查商家后台。',
  'platform-account-grant-oauth': '已在 Temu 创建授权，请在保留的页面完成探果授权登录。',
  'platform-account-grant-existing': '已有探果授权，请核对原授权，避免重复签发。',
  'platform-account-grant-unknown': '未核实签发结果，请查看保留的授权页，勿重复申请。',
  'platform-account-pairing': '请先连接本页面对应的跨境助手派单服务。',
  'platform-account-device-limit': '该工作台的浏览器连接数已满，请联系管理员清理闲置连接。无需重新安装插件。',
  'platform-account-identity': '当前工作台账号与跨境助手配对账号不一致，请核对后重新配对。',
  'platform-account-workbench': '无法核对当前工作台登录，请刷新工作台后重试。',
  'platform-account-unavailable': '暂时无法读取平台与账号，请检查跨境助手连接后重试。',
  'platform-account-agreement': 'Temu 登录协议已更新，请刷新状态后重新授权。',
  'platform-account-invalid': '请核对平台与账号信息后重试。',
  'platform-account-busy': '浏览器正在处理任务，请稍后再操作平台账号。',
  'platform-account-logging-in': '该账号正在登录，请先完成或取消登录。',
  'platform-account-unsupported': '此平台暂未接入浏览器登录。',
  'platform-account-shop-switch': '未核实店铺切换结果，请刷新状态。',
  'platform-account-missing': '此账号已移除，请刷新账号列表。',
  'platform-account-local-storage': '暂时无法访问本机 Temu 账号目录，请检查跨境助手本机助手后重试。',
  'platform-account-credentials': '请检查账号和密码后重试。',
  'platform-account-restore-identity': '请填写与所选账号区号、手机尾号一致的登录资料。',
  'platform-account-window': '暂时无法打开官方登录窗口，请检查 Chrome 的弹窗设置。',
  'platform-account-signout': '暂时无法核实 Temu 已退出，请查看当前浏览器里的 Temu 页面。',
  'platform-account-seller-permission': '请允许跨境助手访问 Temu 卖家中心。',
  'platform-account-workbook-sources': '工作簿来源操作未完成，请核对工作台登录和店铺设置后重试。',
  'platform-account-temu-inventory': '未能启动单标签商品同步，请核对跨境助手服务版本及当前店铺。',
  'platform-account-temu-operations-probe': '暂时无法读取本次经营流程的 Temu 店铺，请核对当前对话和浏览器连接。',
  'platform-account-shop-pricing': '本批 Temu 商品操作未受理，请核对店铺、工作簿和原任务。',
  'platform-account-pricing-shop-unverified': '未能核实当前 Temu 店铺信息，请确认卖家中心已登录。',
  'platform-account-pricing-shop-changed': '当前 Temu 店铺已切换，请核对后重试。',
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

export function extractWorkbenchOrigin(value) {
  const parsed = parseUrl(value);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
  if (!parsed.hostname || parsed.hostname === '*') return '';
  return parsed.origin;
}

export function setConfiguredWorkbenchOrigins(origins) {
  const next = new Set();
  for (const item of origins || []) {
    const origin = extractWorkbenchOrigin(item);
    if (origin) next.add(origin);
  }
  configuredWorkbenchOrigins = next;
  configuredOriginsPromise = null;
  return new Set([...WORKBENCH_ORIGINS, ...configuredWorkbenchOrigins]);
}

export function resetConfiguredWorkbenchOrigins() {
  configuredWorkbenchOrigins = new Set();
  configuredOriginsPromise = null;
}

async function readBundledJson(runtime, fetchImpl, relativePath) {
  if (typeof runtime?.getURL !== 'function' || typeof fetchImpl !== 'function') return null;
  try {
    const url = runtime.getURL(relativePath);
    if (!url) return null;
    const response = await fetchImpl(url, { cache: 'no-store' });
    if (!response?.ok) return null;
    const json = await response.json();
    return json && typeof json === 'object' && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

export async function loadConfiguredWorkbenchOrigins({
  runtime = globalThis.chrome?.runtime,
  fetchImpl = globalThis.fetch,
  force = false,
} = {}) {
  if (!force && configuredOriginsPromise) return configuredOriginsPromise;
  const loader = (async () => {
    const [profile, defaults] = await Promise.all([
      readBundledJson(runtime, fetchImpl, 'ui-profile.json'),
      readBundledJson(runtime, fetchImpl, 'flow-release-defaults.json'),
    ]);
    const next = new Set(configuredWorkbenchOrigins);
    for (const candidate of [profile?.workbenchUrl, profile?.gatewayBaseUrl, defaults?.baseUrl]) {
      const origin = extractWorkbenchOrigin(candidate);
      if (origin) next.add(origin);
    }
    configuredWorkbenchOrigins = next;
    return new Set([...WORKBENCH_ORIGINS, ...configuredWorkbenchOrigins]);
  })();
  configuredOriginsPromise = loader;
  try {
    return await loader;
  } catch {
    if (configuredOriginsPromise === loader) configuredOriginsPromise = null;
    return new Set([...WORKBENCH_ORIGINS, ...configuredWorkbenchOrigins]);
  }
}

function isLocalPage(page) {
  return page.protocol === 'http:' && LOOPBACK_HOSTS.has(page.hostname) && page.port === '3012';
}

export function isWorkbenchPage(page, extraOrigins) {
  return Boolean(page && !page.username && !page.password &&
    [WORKBENCH_PATH, WORKBENCH_PATH + '/'].includes(page.pathname) &&
    (WORKBENCH_ORIGINS.has(page.origin) || configuredWorkbenchOrigins.has(page.origin) ||
      Boolean(extraOrigins?.has?.(page.origin)) || isLocalPage(page)));
}

function readWorkbenchSender(sender, extraOrigins) {
  const page = parseUrl(sender?.url);
  if (!isWorkbenchPage(page, extraOrigins) || page.origin !== sender.origin || sender.frameId !== 0 ||
      sender.documentLifecycle !== 'active' || !Number.isInteger(sender.tab?.id) || sender.tab.incognito ||
      typeof sender.documentId !== 'string' || !sender.documentId) return null;
  return { page, tabId: sender.tab.id, documentId: sender.documentId,
    ...(Number.isInteger(sender.tab.windowId) && { windowId: sender.tab.windowId }) };
}

export function platformAccountSender(sender, extraOrigins) {
  return sender?.id ? null : readWorkbenchSender(sender, extraOrigins);
}

export function platformAccountContentSender(sender, extensionId, extraOrigins) {
  return extensionId && sender?.id === extensionId ? readWorkbenchSender(sender, extraOrigins) : null;
}

export function checkPlatformAccountPairing(config, page, extraOrigins) {
  const endpoint = parseUrl(config?.base);
  if (!config?.deviceId || !config?.token || !endpoint)
    throw platformAccountError('platform-account-pairing');
  if (config.workbenchUrl) {
    const workbench = parseUrl(config.workbenchUrl);
    if (!isWorkbenchPage(workbench, extraOrigins) || workbench.origin !== page.origin ||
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

const numericIdentity = /^[1-9][0-9]{0,23}$/u;
const sourceUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const compatibleSession = /^[A-Za-z0-9._:-]+$/u;
const podPricingActions = ['launch-pod-shop-probe', 'resume-pod-listing'];
const draftRecoveries = ['temu-english-title-punctuation', 'temu-package-confirmation', 'temu-verify-created-product'];
const validCny = value => typeof value === 'number' && value > 0 && value <= 1_000_000 && Math.round(value * 100) / 100 === value;

function exactFields(input, fields) {
  if (Object.keys(input).length !== fields.length || !fields.every(key => Object.hasOwn(input, key)))
    throw platformAccountError('platform-account-invalid');
}

function sessionField(input, limit) {
  const id = field(input, 'sessionId', limit, true);
  if (!compatibleSession.test(id)) throw platformAccountError('platform-account-invalid');
  return id;
}

function uuidField(input, key, required = true) {
  const value = field(input, key, 36, required);
  if (value !== undefined && !sourceUuid.test(value)) throw platformAccountError('platform-account-invalid');
  return value;
}

function workbookAssociationReference(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw platformAccountError('platform-account-invalid');
  const sheet = field(input, 'sheet', 120);
  const upload = Object.hasOwn(input, 'file');
  const sourceId = uuidField(input, 'sourceId', !upload);
  const payload = { ...(sourceId && { sourceId }), ...(sheet && { sheet }) };
  if (upload) {
    const file = field(input, 'file', 160, true);
    if (!/^\/workspace\/uploads\/[^\\]+\.(?:xlsx|csv)$/iu.test(file) ||
        file.split('/').some(part => part === '.' || part === '..'))
      throw platformAccountError('platform-account-invalid');
    payload.file = file;
  } else payload.taskId = uuidField(input, 'taskId');
  exactFields(input, Object.keys(payload));
  return payload;
}

function workbookSourcePayload(input) {
  const { operation } = input;
  if (!['shops', 'list', 'save', 'remove', 'read', 'association-originals', 'preview-association', 'bind-base', 'bound-base', 'base-asset'].includes(operation))
    throw platformAccountError('platform-account-invalid');
  const payload = { action: 'workbook-sources', operation };
  if (operation !== 'shops') {
    payload.shopId = field(input, 'shopId', 24, true);
    if (!numericIdentity.test(payload.shopId)) throw platformAccountError('platform-account-invalid');
  }
  if (operation === 'save') {
    const { kind } = input;
    if (!['pricing', 'catalog', 'image-brief'].includes(kind)) throw platformAccountError('platform-account-invalid');
    payload.kind = kind;
    payload.url = field(input, 'url', 256, true);
  }
  if (operation === 'read' || operation === 'remove') payload.sourceId = uuidField(input, 'sourceId');
  if (['read', 'association-originals', 'preview-association', 'base-asset'].includes(operation)) payload.sessionId = sessionField(input, 192);
  if (operation === 'read' && Object.hasOwn(input, 'sheet')) {
    if (!isTencentWorksheetName(input.sheet)) throw platformAccountError('platform-account-invalid');
    payload.sheet = input.sheet;
  }
  if (operation === 'preview-association') {
    payload.catalog = workbookAssociationReference(input.catalog);
    payload.pricing = workbookAssociationReference(input.pricing);
    const style = field(input, 'style', 96);
    if (style !== undefined) payload.style = style;
  }
  if (operation === 'bind-base') {
    payload.previewId = uuidField(input, 'previewId');
    payload.style = field(input, 'style', 96, true);
  }
  if (operation === 'base-asset') {
    if (!['base-image', 'size-chart'].includes(input.purpose)) throw platformAccountError('platform-account-invalid');
    payload.purpose = input.purpose;
    const style = field(input, 'style', 96);
    const sheet = field(input, 'sheet', 120);
    const cell = field(input, 'cell', 10);
    if ((sheet === undefined) !== (cell === undefined) || cell && !/^[A-Z]{1,3}[1-9][0-9]{0,6}$/u.test(cell))
      throw platformAccountError('platform-account-invalid');
    if (style !== undefined) payload.style = style;
    if (sheet !== undefined) Object.assign(payload, { sheet, cell });
  }
  exactFields(input, Object.keys(payload));
  return payload;
}

function inventoryPayload(input) {
  exactFields(input, ['action', 'sessionId', 'shopName', 'cacheMode']);
  if (!['auto', 'full'].includes(input.cacheMode)) throw platformAccountError('platform-account-invalid');
  return { action: 'launch-temu-inventory', sessionId: sessionField(input, 192),
    shopName: field(input, 'shopName', 120, true), cacheMode: input.cacheMode };
}

function operationsProbePayload(input) {
  exactFields(input, ['action', 'sessionId']);
  return { action: 'launch-temu-operations-probe', sessionId: sessionField(input, 192) };
}

function podPricingPayload(input, operation, fromWorkbench) {
  if (!podPricingActions.includes(operation)) throw platformAccountError('platform-account-invalid');
  const payload = { action: operation, sessionId: sessionField(input, 256) };
  if (operation === 'launch-pod-shop-probe') {
    const { productIds, minimumCny, workbookProduct, browserDrafts } = input;
    const shopId = field(input, 'shopId', 24, true);
    if (!numericIdentity.test(shopId) || !validCny(minimumCny) || minimumCny < 30 ||
        !Array.isArray(productIds) || productIds.length < 1 || productIds.length > 60 ||
        !productIds.every(id => typeof id === 'string' && /^[1-9][0-9]{0,18}$/u.test(id)) ||
        new Set(productIds).size !== productIds.length || browserDrafts !== undefined && browserDrafts !== true ||
        !workbookProduct || typeof workbookProduct !== 'object' || Array.isArray(workbookProduct))
      throw platformAccountError('platform-account-invalid');
    exactFields(workbookProduct, ['identityType', 'identity', 'snapshotId']);
    const snapshotId = field(workbookProduct, 'snapshotId', 96, true);
    if (workbookProduct.identityType !== 'style' || !/^[A-Za-z0-9_-]+$/u.test(snapshotId))
      throw platformAccountError('platform-account-invalid');
    Object.assign(payload, { shopId, shopName: field(input, 'shopName', 80, true), site: field(input, 'site', 48, true),
      minimumCny, productIds, workbookProduct: { identityType: 'style', identity: field(workbookProduct, 'identity', 120, true), snapshotId },
      ...(browserDrafts === true && { browserDrafts }) });
  } else {
    const { priceCny, quantity, recovery, recoveryTaskId } = input;
    const draftId = field(input, 'draftId', 24, true);
    const followupNotBefore = field(input, 'followupNotBefore', 24, true);
    const timestamp = Date.parse(followupNotBefore);
    if (!numericIdentity.test(draftId) || !validCny(priceCny) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000 ||
        !Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== followupNotBefore ||
        ((recovery !== undefined || recoveryTaskId !== undefined) && (!draftRecoveries.includes(recovery) ||
          typeof recoveryTaskId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(recoveryTaskId))))
      throw platformAccountError('platform-account-invalid');
    Object.assign(payload, { draftId, priceCny, quantity, followupNotBefore, ...(recovery && { recovery, recoveryTaskId }) });
  }
  exactFields(input, [...Object.keys(payload), ...(fromWorkbench ? ['operation'] : [])]);
  return payload;
}

const pricingProfileFields = new Map([
  ['list', []], ['list-platform', []], ['inspect-current', []],
  ['register-current', ['shopId', 'shopName', 'sourceUrl']],
  ['read', ['shopId', 'shopName']], ['product', ['shopId', 'shopName', 'identityType', 'identity']],
  ['save', ['shopId', 'shopName', 'revision', 'sourceUrl', 'decrement', 'workbookMinimumCny']],
  ['sync', ['shopId', 'shopName', 'revision', 'syncSource']],
  ['status', ['shopId', 'shopName']], ['extract', ['shopId', 'shopName', 'revision']],
]);

function pricingProfilePayload(input, operation, fromWorkbench) {
  const allowed = pricingProfileFields.get(operation);
  const invalid = () => platformAccountError('platform-account-invalid');
  if (!allowed || !fromWorkbench && operation === 'inspect-current' ||
      Object.keys(input).some(key => key !== 'action' && !(fromWorkbench && key === 'operation') && !allowed.includes(key)))
    throw invalid();
  const payload = { action: operation };
  if (allowed.includes('shopId')) {
    payload.shopId = field(input, 'shopId', 24, true);
    if (!numericIdentity.test(payload.shopId)) throw invalid();
  }
  if (input.shopName !== undefined || operation === 'register-current')
    payload.shopName = field(input, 'shopName', 120, true);
  if (input.sourceUrl !== undefined || operation === 'register-current')
    payload.sourceUrl = operation === 'save' && input.sourceUrl === null ? null : field(input, 'sourceUrl', 256, true);
  if (input.revision !== undefined || operation === 'save' || operation === 'extract') {
    if (!Number.isSafeInteger(input.revision) || input.revision < 0 || input.revision > 2147483646) throw invalid();
    payload.revision = input.revision;
  }
  if (input.syncSource !== undefined) {
    if (typeof input.syncSource !== 'boolean') throw invalid();
    payload.syncSource = input.syncSource;
  }
  for (const key of ['decrement', 'workbookMinimumCny']) {
    if (input[key] === undefined) continue;
    if (input[key] !== null && !validCny(input[key])) throw invalid();
    payload[key] = input[key];
  }
  if (operation === 'product') {
    if (!['skuId', 'skcId', 'spuId', 'sellerSku', 'skcCode', 'style'].includes(input.identityType)) throw invalid();
    payload.identityType = input.identityType;
    payload.identity = field(input, 'identity', 120, true);
  }
  return payload;
}

export function isAllowedShopPricingFrame(body) {
  if (typeof body !== 'string' || body.length > 4096 || !/^[A-Za-z0-9_-]{43}\n/u.test(body)) return false;
  try {
    const input = JSON.parse(body.slice(44));
    if (input?.action === 'launch-temu-inventory') return Boolean(inventoryPayload(input));
    if (input?.action === 'launch-temu-operations-probe') return Boolean(operationsProbePayload(input));
    if (podPricingActions.includes(input?.action)) return Boolean(podPricingPayload(input, input.action, false));
    if (pricingProfileFields.has(input?.action)) return Boolean(pricingProfilePayload(input, input.action, false));
    return input?.action === 'workbook-sources' && Boolean(workbookSourcePayload(input));
  } catch {
    return false;
  }
}

const localInventoryDay = /^\d{4}-\d{2}-\d{2}$/u;

function localInventoryPayload(input) {
  const allowed = new Set(['action', 'shopName', 'site', 'fromDay', 'throughDay', 'eligibleOnly', 'keyword', 'skcId', 'skuId', 'page', 'pageSize']);
  if (Object.keys(input).some(k => !allowed.has(k))) throw platformAccountError('platform-account-invalid');
  const payload = {};
  for (const [key, max] of [['shopName', 120], ['site', 48], ['keyword', 120]]) {
    const val = field(input, key, max);
    if (val !== undefined) payload[key] = val;
  }
  for (const key of ['fromDay', 'throughDay']) {
    const val = field(input, key, 10);
    if (val !== undefined) {
      if (!localInventoryDay.test(val)) throw platformAccountError('platform-account-invalid');
      payload[key] = val;
    }
  }
  for (const key of ['skcId', 'skuId']) {
    const val = field(input, key, 24);
    if (val !== undefined) {
      if (!numericIdentity.test(val)) throw platformAccountError('platform-account-invalid');
      payload[key] = val;
    }
  }
  if (input.eligibleOnly !== undefined) {
    if (typeof input.eligibleOnly !== 'boolean') throw platformAccountError('platform-account-invalid');
    payload.eligibleOnly = input.eligibleOnly;
  }
  if (input.page !== undefined) {
    if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 10000) throw platformAccountError('platform-account-invalid');
    payload.page = input.page;
  }
  if (input.pageSize !== undefined) {
    if (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > 200) throw platformAccountError('platform-account-invalid');
    payload.pageSize = input.pageSize;
  }
  return payload;
}

export function platformAccountRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw platformAccountError('platform-account-invalid');
  const { action } = input;
  switch (action) {
    case 'temu-fulfillment-shop':
    case 'temu-fulfillment-draft': {
      const invalid = () => { throw platformAccountError('platform-account-invalid'); };
      const routed = Object.hasOwn(input, 'route');
      const route = input.route;
      if (routed) {
        if (!route || typeof route !== 'object') invalid();
        exactFields(route, ['botId', 'relayId', 'deviceId']);
        for (const k of Object.keys(route)) field(route, k, 180, true);
      }
      if ((routed || action === 'temu-fulfillment-shop') && ['.', '..'].includes((route || input).botId)) invalid();
      if (action === 'temu-fulfillment-shop') {
        if (input.verifyWindow === true) {
          exactFields(input, ['action', 'shopName', 'windowMode', 'botId', 'verifyWindow']);
          if (input.windowMode !== 'normal' || input.shopName !== '') invalid();
          field(input, 'botId', 180, true);
          return { action, payload: input };
        }
        exactFields(input, ['action', 'shopName', 'windowMode', ...(routed ? ['route', 'shopId'] : ['botId'])]);
        if (!['normal', 'private', ''].includes(input.windowMode) || (!input.shopName && !input.windowMode) ||
            (routed && (!input.shopName || !numericIdentity.test(field(input, 'shopId', 24, true))))) invalid();
        if (input.shopName !== '') field(input, 'shopName', 80, true);
        if (!routed) field(input, 'botId', 180, true);
        return { action, payload: input };
      }
      const viewOnly = input.viewOnly === true;
      const syncOnly = input.syncOnly === true;
      if (viewOnly && (!routed || syncOnly)) invalid();
      exactFields(input, ['action', 'kind', 'draft', 'shopId', 'accountId', 'shopName',
        ...(routed ? ['route'] : []), ...(viewOnly ? ['viewOnly'] : []), ...(syncOnly ? ['syncOnly'] : [])]);
      const { kind, draft, shopId } = input;
      const keys = kind === 'warehouse' ? ['site', 'warehouse', 'type', 'country', 'contact', 'address', 'phone']
        : kind === 'template' ? ['site', 'warehouse', 'template', 'currency', 'fee', 'extra', 'transit'] : [];
      if (typeof shopId !== 'string' || !numericIdentity.test(shopId) || !keys.length || !draft ||
          typeof draft !== 'object' || Array.isArray(draft) || Object.keys(draft).some(k => !keys.includes(k)) ||
          !/^[A-Z]{2}$/u.test(draft.site) || draft.site === 'EU' ||
          (draft.currency !== undefined && !/^[A-Z]{3}$/u.test(draft.currency)) ||
          [draft.fee, draft.extra].some(x => x !== undefined && !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/u.test(x)))
        throw platformAccountError('platform-account-invalid');
      if (viewOnly || syncOnly) {
        exactFields(draft, ['site']);
        field(draft, 'site', 2, true);
      } else for (const k of keys) field(draft, k, 220, ['site', 'warehouse', 'template'].includes(k));
      return { action, payload: { kind, draft, shopId, ...(routed && { route }), ...(viewOnly && { viewOnly }), ...(syncOnly && { syncOnly }), shopName: field(input, 'shopName', 80, true),
        accountId: input.accountId === '' ? '' : field(input, 'accountId', 128, true) } };
    }
    case 'temu-grant-saved':
      exactFields(input, ['action', 'receipt']);
      return { action, payload: { receipt: uuidField(input, 'receipt') } };
    case 'temu-grant': {
      exactFields(input, ['action', 'shopId', 'shopName', 'accountId', 'region', ...(input.inspectOnly === true ? ['inspectOnly'] : [])]);
      if (input.inspectOnly !== undefined && input.inspectOnly !== true) throw platformAccountError('platform-account-invalid');
      const { region, shopId, accountId } = input;
      if (!['product', 'global', 'us', 'eu'].includes(region) || typeof shopId !== 'string' || !numericIdentity.test(shopId))
        throw platformAccountError('platform-account-invalid');
      return { action, payload: { region, ...(input.inspectOnly && { inspectOnly: true }), shopId, shopName: field(input, 'shopName', 80, true),
        accountId: accountId === '' ? '' : field(input, 'accountId', 128, true) } };
    }
    case 'tiktok-shop':
      return { action, payload: tiktokCommand(input) };
    case 'local-inventory-query':
      return { action, payload: localInventoryPayload(input) };
    case 'workbook-sources':
      return { action, payload: workbookSourcePayload(input) };
    case 'temu-inventory':
      return { action, payload: inventoryPayload(input) };
    case 'temu-operations-probe':
      return { action, payload: operationsProbePayload(input) };
    case 'shop-pricing':
      return { action, payload: podPricingActions.includes(input.operation)
        ? podPricingPayload(input, input.operation, true) : pricingProfilePayload(input, input.operation, true) };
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
    case 'save': {
      const region = field(input, 'region', 16);
      if (region !== undefined && !['global', 'us', 'eu'].includes(region))
        throw platformAccountError('platform-account-invalid');
      return { action, payload: {
        id: field(input, 'id', 128), platformId: field(input, 'platformId', 128, true),
        label: field(input, 'label', 64, true), countryCode: field(input, 'countryCode', 8),
        identifier: field(input, 'identifier', 32), password: field(input, 'password', 160),
        ...(region !== undefined && { region }),
      } };
    }
    case 'delete':
      return { action, payload: { ...(input.stopLogin === true && { stopLogin: true }), id: field(input, 'id', 128, true),
        platformId: field(input, 'platformId', 128, true) } };
    case 'check-shop':
    case 'observe':
      exactFields(input, ['action']);
      return { action, payload: {} };
    case 'set-shop-region': {
      exactFields(input, ['action', 'id', 'platformId', 'shopName', 'region', ...(Object.hasOwn(input, 'shopId') ? ['shopId'] : [])]);
      const region = field(input, 'region', 16, true);
      const shopId = field(input, 'shopId', 32);
      if (input.platformId !== 'temu' || !['global', 'us', 'eu', 'inherit'].includes(region) ||
          (shopId !== undefined && !/^[1-9]\d{0,31}$/u.test(shopId))) throw platformAccountError('platform-account-invalid');
      return { action, payload: { id: field(input, 'id', 128, true), platformId: 'temu',
        shopName: field(input, 'shopName', 120, true), ...(shopId && { shopId }), region } };
    }
    case 'switch-shop':
      exactFields(input, ['action', 'id', 'platformId', 'shopName', 'fromShopName']);
      return { action, payload: { id: field(input, 'id', 128, true), platformId: field(input, 'platformId', 128, true),
        shopName: field(input, 'shopName', 120, true), fromShopName: field(input, 'fromShopName', 120, true) } };
    case 'login': {
      const account = { id: field(input, 'id', 128, true), platformId: field(input, 'platformId', 128, true) };
      const details = ['identifier', 'countryCode', 'password'];
      if (!details.some(key => Object.hasOwn(input, key))) {
        exactFields(input, ['action', 'id', 'platformId']);
        return { action, payload: account };
      }
      exactFields(input, ['action', 'id', 'platformId', ...details]);
      return { action, payload: {
        ...account, identifier: field(input, 'identifier', 32, true),
        countryCode: field(input, 'countryCode', 8, true), password: field(input, 'password', 160, true),
      } };
    }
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
