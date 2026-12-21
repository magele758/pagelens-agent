const errors = {
  workbench: '请打开并登录已配置的跨境工作台，保持该标签页打开。',
  identity: '当前工作台登录人与账号选择不一致，请重新选择。',
  selection: '选定的 Temu 运营账号或店铺不可用，请重新选择。',
  disabled: '该 Temu 运营账号已关闭自动登录。',
  credentials: '该 Temu 运营账号缺少可用的登录资料，请手动登录。',
  cancelled: '读取 Temu 登录资料已取消。',
};

function failure(code) {
  return Object.assign(new Error(Object.hasOwn(errors, code) ? errors[code] : errors.workbench), { code });
}

function checkWorkbenchDocument({ origin, pathname }) {
  return location.origin === origin && location.pathname.replace(/\/+$/u, '') === pathname;
}

// Executed in the workbench's isolated world. Only the projections below cross into the worker.
async function requestTemuAccount({ origin, pathname, requestId, mode, selection }) {
  const currentDocument = document;
  const isCurrent = () => document === currentDocument && location.origin === origin &&
    location.pathname.replace(/\/+$/u, '') === pathname;
  if (!isCurrent()) return { error: 'workbench' };
  const requests = globalThis.__pageLensTemuAccountRequests ??= new Map();
  if (mode === 'cancel') {
    requests.get(requestId)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(requestId, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
  const id = value => {
    if (Number.isSafeInteger(value) && value > 0) return String(value);
    return typeof value === 'string' && value.length <= 128 && value === value.trim() &&
      !/[\u0000-\u001f\u007f]/u.test(value) ? value : '';
  };
  const identifier = value => {
    const text = id(value);
    return /^[1-9]\d{0,18}$/u.test(text) ? text : '';
  };
  const temuRow = row => typeof row?.platform === 'string' && row.platform.toUpperCase() === 'TEMU';
  const read = async path => {
    if (!isCurrent()) throw new Error();
    signal.throwIfAborted();
    const response = await fetch(origin + path, {
      method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { Accept: 'application/json' },
    });
    if (!isCurrent() || !response.ok || response.redirected) throw new Error();
    const body = await response.json();
    if (!isCurrent() || signal.aborted || body?.success === false ||
        (body?.code !== undefined && ![0, 200, '0', '200'].includes(body.code))) throw new Error();
    return body?.data;
  };
  const profile = async () => {
    const user = await read('/aipaas-cgw/baas-authlink-facade/user/getUserInfo');
    const userId = id(user?.uid) || id(user?.userId) || id(user?.id);
    const personal = /(?:^|;\s*)identify=0(?:;|$)/u.test(document.cookie);
    const tenantId = personal ? '0' : id(user?.orgCode) || id(user?.tenantId);
    if (selection?.expectedScope && (selection.expectedScope.userId !== userId ||
        selection.expectedScope.tenantId !== tenantId)) return '';
    return userId && tenantId ? JSON.stringify([userId, tenantId]) : '';
  };
  const accountsPath = '/aipaas-cgw/ai-tools-kj/tools/temu/activity/account/';
  try {
    const identity = await profile();
    if (!identity) return { error: 'identity' };
    const salt = mode === 'list' ? crypto.randomUUID() : selection?.principal?.split('.')[0];
    const bytes = new TextEncoder().encode(JSON.stringify([salt, origin, pathname, identity]));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const principal = salt + '.' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    if (mode === 'list') {
      const rows = await read(accountsPath + 'list-with-malls');
      if (!Array.isArray(rows)) return { error: 'workbench' };
      if (await profile() !== identity) return { error: 'identity' };
      const aliases = new Map();
      for (const row of rows) {
        const accountId = id(row?.accountId);
        const identifierId = identifier(row?.id);
        if (!accountId || !identifierId || !temuRow(row) || row.autoLogin !== true || !Array.isArray(row.mallList)) continue;
        if (selection?.expectedScope && (row.loginType === 2 || !/^\+?\d{6,15}$/u.test(row.maskMobile?.trim?.() || '') ||
            typeof row.pwd !== 'string' || !row.pwd.trim() || row.pwd.length > 4096)) continue;
        for (const mall of row.mallList) {
          const mallId = id(mall?.mallId);
          const label = typeof mall?.mallName === 'string' ? mall.mallName.trim() : '';
          if (!mallId || !label || label.length > 120 || /[\u0000-\u001f\u007f]/u.test(label)) continue;
          aliases.set(JSON.stringify([accountId, identifierId, mallId]), { accountId, identifierId, mallId, label, principal,
            ...(selection?.expectedScope && { linked: true, region: ({ EU_MALL: 'eu', US_MALL: 'us' })[row.targetMall] || 'global' }) });
        }
      }
      return isCurrent() ? { value: [...aliases.values()] } : { error: 'workbench' };
    }
    if (mode !== 'read' || principal !== selection.principal) return { error: 'identity' };
    const { accountId, identifierId, mallId } = selection;
    if (!accountId || id(accountId) !== accountId || !identifierId || identifier(identifierId) !== identifierId ||
        !mallId || id(mallId) !== mallId) return { error: 'selection' };
    const query = new URLSearchParams({ accountId, identifierId });
    const row = await read(accountsPath + 'get-with-malls?' + query);
    if (selection.linked && row?.loginType === 2) return { error: 'selection' };
    if (await profile() !== identity) return { error: 'identity' };
    if (!temuRow(row) || id(row.accountId) !== accountId || identifier(row.id) !== identifierId ||
        !Array.isArray(row.mallList) || row.mallList.filter(mall => id(mall?.mallId) === mallId).length !== 1)
      return { error: 'selection' };
    if (row.autoLogin !== true) return { error: 'disabled' };
    const code = typeof row.countryCode === 'string' ? row.countryCode.trim() : '';
    if (code && !/^\+?[1-9]\d{0,3}$/u.test(code)) return { error: 'credentials' };
    const countryCode = code ? '+' + code.replace(/^\+/u, '') : '';
    const mobile = typeof row.maskMobile === 'string' ? row.maskMobile.trim() : '';
    const phone = countryCode && mobile.startsWith(countryCode) ? mobile.slice(countryCode.length) : mobile;
    if (!/^\d{6,15}$/u.test(phone) || typeof row.pwd !== 'string' || !row.pwd.trim() || row.pwd.length > 4096)
      return { error: 'credentials' };
    return isCurrent() ? { value: { phone, countryCode, password: row.pwd } } : { error: 'workbench' };
  } catch {
    return { error: controller.signal.aborted ? 'cancelled' : 'workbench' };
  } finally {
    requests.delete(requestId);
  }
}

async function run(api, workbenchUrl, mode, selection, signal) {
  if (signal?.aborted) throw failure('cancelled');
  let scope;
  let tabPattern;
  try {
    const url = new URL(workbenchUrl);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
      scope = { origin: url.origin, pathname: url.pathname.replace(/\/+$/u, '') };
      tabPattern = 'https://' + url.hostname + '/*';
    }
  } catch { /* An unset or invalid workbench has no eligible document. */ }
  if (!scope) throw failure('workbench');
  if (mode === 'read' && (typeof selection?.principal !== 'string' ||
      !/^[\da-f-]{36}\.[\da-f]{64}$/u.test(selection.principal)))
    throw failure('selection');
  const matches = tab => {
    if (!Number.isInteger(tab?.id) || tab.incognito || tab.discarded || tab.pendingUrl || tab.status === 'loading') return false;
    try {
      const url = new URL(tab.url);
      return !url.username && !url.password && url.origin === scope.origin && url.pathname.replace(/\/+$/u, '') === scope.pathname;
    } catch { return false; }
  };
  const requestId = crypto.randomUUID();
  let abort;
  try {
    const candidates = (await api.tabs.query({ url: tabPattern })).filter(matches);
    const tab = candidates.find(candidate => candidate.active) ?? candidates[0];
    if (!tab) throw failure('workbench');
    const inject = (target, func, options) =>
      api.scripting.executeScript({ target: { tabId: tab.id, ...target }, world: 'ISOLATED', func, args: [options] });
    const [before] = await inject({ frameIds: [0] }, checkWorkbenchDocument, scope);
    if (!before?.result || before.frameId !== 0 || !before.documentId) throw failure('workbench');
    const target = { documentIds: [before.documentId] };
    if (signal?.aborted) throw failure('cancelled');
    const pending = inject(target, requestTemuAccount, { ...scope, requestId, mode, selection });
    const [reply] = signal ? await Promise.race([pending, new Promise((_, reject) => {
      abort = () => {
        void inject(target, requestTemuAccount, { ...scope, requestId, mode: 'cancel' }).catch(() => {});
        reject(failure('cancelled'));
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]) : await pending;
    if (reply?.documentId !== before.documentId || reply.frameId !== 0 || !reply.result) throw failure('workbench');
    const [after] = await inject({ frameIds: [0] }, checkWorkbenchDocument, scope);
    if (signal?.aborted) throw failure('cancelled');
    if (after?.documentId !== before.documentId || after.frameId !== 0 || !after.result ||
        !matches(await api.tabs.get(tab.id))) throw failure('workbench');
    if (signal?.aborted) throw failure('cancelled');
    if (reply.result.error) throw failure(reply.result.error);
    return reply.result.value;
  } catch (error) {
    throw failure(Object.hasOwn(errors, error?.code) ? error.code : 'workbench');
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

export function listTemuPlatformAccounts(api, workbenchUrl, signal, expectedScope) {
  return run(api, workbenchUrl, 'list', expectedScope ? { expectedScope } : undefined, signal);
}

export function readTemuPlatformLogin(api, workbenchUrl, selection, signal) {
  const { accountId, identifierId, mallId, principal } = selection ?? {};
  return run(api, workbenchUrl, 'read', { accountId, identifierId, mallId, principal }, signal);
}
