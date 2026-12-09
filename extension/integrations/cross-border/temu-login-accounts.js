import { hostedSession, isHostedLoginUrl } from '../../flows/temu/hosted/sessions.js';
import { waitForTemu } from '../../flows/temu/workflow-tab.js';
import { loginTemuFromSource, recoverTemuSession } from './temu-login-popup.js';
import { createTemuCredentialVault } from './temu-credential-vault.js';
import { listTemuPlatformAccounts, readTemuPlatformLogin } from './temu-platform-login.js';
import { readCurrentSellerSite } from './temu-current-site.js';
import { TEMU_LOGIN_ACCESS } from './temu-login-permission.js';
import { readTemuAccountShops } from './temu-account-shops.js';

const stateKey = 'pl.temuLogin.accounts';
const usableLogin = new Set(['hosted-login', 'login-required']);
const emptyState = () => ({ accounts: [], selectedId: '', verifiedId: '', verifiedShop: '', pendingId: '' });
const shopKey = value => String(value || '').trim().normalize('NFKC').replace(/\s+/gu, ' ');
const loginError = message => Object.assign(Error(message), { code: 'temu-login-account' });
const temuPlatform = { id: 'temu', name: 'Temu', canLogin: true, managed: false, countryCodes: ['+86', '+852'] };
const platformIdOf = entry => entry.platformId || 'temu';
const accountError = (code, message) => Object.assign(Error(message), { code: 'platform-account-' + code });
const invalid = () => accountError('invalid', '请核对平台或账号资料。');
const boundedLabel = value => typeof value === 'string' && value.length <= 120 && !/\p{Cc}/u.test(value) ? value.trim() : '';
const maskPhone = value => /^\d{6,15}$/u.test(value || '') ? '•••• ' + value.slice(-4) : '';
const signedOut = () => ({ status: 'signed-out' });
const officialLoginFailures = Object.freeze({
  'temu-login-account': '暂时无法确认登录的 Temu 店铺与所选账号一致。',
  'temu-login-closed': 'Temu 登录窗口已关闭，请重新点击登录。',
  'temu-login-form': '无法核对 Temu 登录表单，请在官方窗口确认后重试。',
  'temu-login-popup': '未能核实 Temu 官方登录窗口，请检查 Chrome 的弹窗设置。',
  'temu-login-rejected': 'Temu 未接受登录，请在官方窗口核对账户状态及密码。',
  'temu-login-route': 'Temu 登录页已离开卖家中心，请重新点击登录。',
  'temu-login-timeout': '等待 Temu 登录超时，请在官方窗口确认后重试。',
  'temu-manual-signout': '请在当前 Chrome 的 Temu 卖家中心退出原账号，然后重新点选目标账号。',
});

function safeAccountLabel(label, credential) {
  const text = boundedLabel(label);
  const password = credential?.password;
  if (password && (text === password || password.length >= 4 && text.includes(password))) return '平台账号';
  return text.replace(/(?:\+\d{1,4}[ -]?)?\d{6,15}(?!\d)/gu, value => '•••• ' + value.slice(-4))
    .replace(/[^\s@]+@[^\s@]+/gu, '••••');
}

function safeEntry(entry, availableWorkbench) {
  return {
    id: entry.id, platformId: platformIdOf(entry), kind: entry.kind,
    label: safeAccountLabel(entry.label, entry.credential),
    identifierMasked: maskPhone(entry.credential?.phone) ||
      (/^•••• \d{4}$/u.test(entry.identifierMasked || '') ? entry.identifierMasked : ''),
    countryCode: entry.credential?.countryCode || entry.countryCode || '',
    shops: entry.shops || [],
    hasPassword: entry.kind === 'platform' ? Boolean(availableWorkbench && entry.workbenchUrl === availableWorkbench)
      : Boolean(entry.credential?.password),
  };
}

function localCredential(input) {
  const countryCode = String(input?.countryCode ?? '');
  const phone = typeof input?.phone === 'string' ? input.phone.trim() : '';
  const password = input?.password;
  const valid = countryCode === '+86' && /^\d{11}$/u.test(phone) || countryCode === '+852' && /^\d{8}$/u.test(phone);
  if (!valid ||
      typeof password !== 'string' || !password.length || password.length > 160) {
    throw Error('请核对区号、手机号和密码。');
  }
  return { phone, countryCode, password };
}

function knownOfficialApproval(entry) {
  return entry.approvedOfficialLogin === true;
}

export function createTemuLoginAccounts(api, {
  recover = recoverTemuSession, recoverFromSource = loginTemuFromSource, session = hostedSession, listPlatform = listTemuPlatformAccounts,
  readPlatform = readTemuPlatformLogin, signOut = signOutTemu, readSite = readCurrentSellerSite,
  readAccountShops = readTemuAccountShops,
  vault = createTemuCredentialVault(),
} = {}) {
  const storage = api.storage.session;
  const result = state => ({
    accounts: state.accounts.filter(entry => platformIdOf(entry) === 'temu')
      .map(entry => ({ id: entry.id, label: safeAccountLabel(entry.label, entry.credential), kind: entry.kind })),
    selectedId: state.selectedId,
    pendingId: state.pendingId,
    message: state.message || '',
    running: Boolean(switching),
  });
  let switching;
  let switchAbort;
  let discovered = [];
  const localKey = owner => stateKey + ':' + encodeURIComponent(owner);
  async function state(device) {
    const owner = device?.deviceId || 'standalone';
    const value = (await storage.get(stateKey))[stateKey];
    if (value?.owner === owner) {
      if (!value.savedInVault && value.accounts.some(entry => entry.kind === 'local' && entry.credential)) {
        const available = value.accounts.filter(entry => platformIdOf(entry) === 'temu' && entry.credential?.password);
        const selectedId = value.selectedId || (!value.selectionCleared && available.length === 1 ? available[0].id : '');
        const upgraded = { ...value, selectedId };
        await save(upgraded, true);
        return upgraded;
      }
      return value;
    }
    const key = localKey(owner);
    const backup = await api.storage.local.get([key, stateKey]);
    const saved = backup[key] || backup[stateKey];
    if (saved?.owner !== owner) return { ...emptyState(), owner };
    const accounts = await Promise.all(saved.accounts.map(async entry => {
      if (!entry.sealedCredential || entry.kind !== 'local' || platformIdOf(entry) !== 'temu') return entry;
      const value = await vault.open(owner, entry.id, entry.sealedCredential);
      try { return { ...entry, credential: localCredential(value) }; }
      catch { return entry; }
    }));
    return { ...saved, accounts, savedInVault: true };
  }
  async function save(value, rememberAccounts = false) {
    if (!rememberAccounts) {
      await storage.set({ [stateKey]: value });
      return;
    }
    const accounts = await Promise.all(value.accounts.map(async entry => {
      const approval = knownOfficialApproval(entry) ? { approvedOfficialLogin: true } : {};
      if (entry.kind === 'platform') return {
        id: entry.id, kind: entry.kind, label: safeAccountLabel(entry.label),
        selection: entry.selection, workbenchUrl: entry.workbenchUrl, shops: entry.shops || [], ...approval,
      };
      const { id, platformId, kind, label, identifierMasked, countryCode, shops } = safeEntry(entry);
      const sealedCredential = entry.credential ? await vault.seal(value.owner, id, localCredential(entry.credential)) : entry.sealedCredential;
      return { id, platformId, kind, label, identifierMasked, countryCode, shops, ...approval, ...(sealedCredential && { sealedCredential }) };
    }));
    const ref = id => accounts.some(entry => entry.id === id) ? id : '';
    const previous = (await storage.get(stateKey))[stateKey];
    await storage.set({ [stateKey]: { ...value, savedInVault: true } });
    try {
      const verifiedId = ref(value.verifiedId);
      await api.storage.local.set({ [localKey(value.owner)]: {
        owner: value.owner, accounts, selectedId: ref(value.selectedId),
        verifiedId, verifiedShop: verifiedId ? value.verifiedShop : '', platforms: value.platforms || [],
        selectionCleared: value.selectionCleared === true,
      } });
    } catch (error) {
      if (previous) await storage.set({ [stateKey]: previous });
      else await storage.remove(stateKey);
      throw error;
    }
  }
  const credentials = (entry, config, signal) => {
    if (entry.kind === 'local') return localCredential(entry.credential);
    if (!config?.workbenchUrl || config.workbenchUrl !== entry.workbenchUrl)
      throw Error('请重新关联当前工作台的 Temu 账号。');
    return readPlatform(api, config.workbenchUrl, entry.selection, signal);
  };
  async function openLogin(value, { signal, reportProgress, sourceTabId, approvedOfficialLogin, onOfficialApproval, onCredentialLogin } = {}) {
    const source = Number.isInteger(sourceTabId) && await api.tabs.get(sourceTabId).catch(() => null);
    const response = { api, signal, reportProgress, approvedOfficialLogin, onOfficialApproval, onCredentialLogin };
    return source ? recoverFromSource(source, value, response) : recover(value, response);
  }
  async function readShopMembership(seller, signal) {
    const verified = await readAccountShops(api, seller, signal).catch(() => null);
    signal?.throwIfAborted();
    return verified;
  }
  async function sellerCurrent(current, seller, signal, entry, observedOnLogin) {
    const site = boundedLabel(await readSite(api, seller, signal, { includeRegion: true }).catch(() => ''));
    signal?.throwIfAborted();
    const known = current.accounts.find(row => row.id === current.verifiedId);
    const shops = known?.shops || [];
    const membership = observedOnLogin === undefined && shops.length ? await readShopMembership(seller, signal) : observedOnLogin;
    const knownIds = new Set(shops.map(shop => shop.shopId));
    const knownAccount = shops.length
      ? knownIds.has(membership?.shopId) && membership.shops.length === knownIds.size &&
        membership.shops.every(shop => knownIds.has(shop.shopId))
      : entry?.id || shopKey(current.verifiedShop) === shopKey(seller.name);
    return {
      status: 'logged-in', accountId: (observedOnLogin && entry?.id) || (knownAccount && (known?.id || entry?.id)) || '',
      shopId: membership?.shopId || '', shopName: boundedLabel(seller.name), site,
    };
  }
  async function finishLogin(current, entry, config, options = {}) {
    const { signal } = options;
    const value = options.credential === undefined ? await credentials(entry, config, signal) : options.credential;
    let approvedOfficialLogin = knownOfficialApproval(entry);
    let credentialLogin = false;
    const tab = await openLogin(value, { ...options, approvedOfficialLogin,
      onOfficialApproval: () => { approvedOfficialLogin = true; }, onCredentialLogin: () => { credentialLogin = true; },
    });
    const seller = await session('temu', {
      signal, chromeApi: api, keep: true, previousTabId: tab.id, windowId: tab.windowId,
      preferredTabId: tab.id,
    });
    try {
      if (!seller.name || seller.name === '当前登录的 Temu 店铺' ||
          options.expectedShop && shopKey(seller.name) !== shopKey(options.expectedShop) ||
          entry.kind === 'platform' && shopKey(seller.name) !== shopKey(entry.selection.label)) {
        throw loginError('当前登录的 Temu 店铺与所选工作台店铺无法核对。');
      }
      const membership = credentialLogin && value ? await readShopMembership(seller, signal) : undefined;
      const verifiedEntry = value || options.expectedShop || entry.kind === 'platform' ? entry : null;
      const currentView = await sellerCurrent({ ...current, verifiedId: verifiedEntry?.id || '' }, seller, signal, verifiedEntry, membership);
      const shops = membership?.shops.map(shop => shop.shopId === currentView.shopId ? { ...shop, site: currentView.site } : shop);
      const accounts = current.accounts.map(row => row.id === entry.id
        ? { ...row, approvedOfficialLogin, ...(shops && { shops }) } : row);
      await save({ ...current, accounts, verifiedId: verifiedEntry?.id || '', verifiedShop: verifiedEntry ? seller.name : '', pendingId: '',
        currentView, message: '已核验 Temu 店铺 · ' + seller.name }, true);
      return tab;
    } finally {
      await seller.release?.().catch(() => {});
    }
  }

  const platformsFor = current => [temuPlatform, ...(current.platforms || [])];
  const viewOf = (current, config) => {
    const active = current.currentView || { status: 'unknown' };
    const accounts = current.accounts.map(entry => safeEntry(entry, config.workbenchUrl));
    const account = accounts.find(row => row.id === active.accountId);
    return {
      platforms: platformsFor(current),
      accounts,
      current: {
        platformId: 'temu', status: active.status, accountId: account?.id || '',
        identifierMasked: account?.identifierMasked || '', shopName: safeAccountLabel(active.shopName),
        ...(active.shopId && { shopId: active.shopId }),
        site: safeAccountLabel(active.site), message: boundedLabel(active.message),
        canOpenLoginWindow: active.status === 'requires-action' && Number.isInteger(active.tabId),
      },
      running: Boolean(switching),
    };
  };
  const currentSeller = async signal => {
    try { return await session('temu', { signal, chromeApi: api, keep: true }); }
    catch (error) { if (!usableLogin.has(error.code)) throw error; }
    return null;
  };
  const officialLoginTab = value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && (
        url.origin === 'https://seller.kuajingmaihuo.com' && url.pathname === '/settle/seller-login' ||
        url.origin === 'https://agentseller.temu.com' && url.pathname === '/auth/authentication'
      );
    } catch { return false; }
  };
  const requireAvailable = () => {
    if (switching) throw accountError('busy', '请先完成当前账号操作。');
  };
  const requireTemu = platformId => {
    if (platformId !== 'temu') throw accountError('unsupported', '该平台暂未接入浏览器登录。');
  };
  const readSellerRights = async (login = false) => {
    const access = login ? TEMU_LOGIN_ACCESS : { origins: TEMU_LOGIN_ACCESS.origins.slice(0, 1) };
    if (!await api.permissions.contains(access))
      throw accountError(login ? 'seller-permission' : 'unavailable', '请在登录时允许 PageLens 访问 Temu 卖家中心。');
  };
  async function managePlatformAccounts(action, payload, config) {
    if (!config?.deviceId) throw accountError('unavailable', '请先连接当前浏览器。');
    const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const input = action === 'refresh' && fields.platformId == null ? { ...fields, platformId: 'temu' } : fields;
    const current = await state(config);
    const result = async () => viewOf(await state(config), config);
    if (action === 'list') return viewOf(current, config);
    if (action === 'open') {
      requireTemu(input.platformId);
      const id = current.currentView?.tabId;
      const tab = Number.isInteger(id) && await api.tabs.get(id).catch(() => null);
      if (!tab || tab.pendingUrl || !officialLoginTab(tab.url))
        throw accountError('window', '暂时找不到官方登录窗口。');
      await api.tabs.update(tab.id, { active: true });
      await api.windows.update(tab.windowId, { focused: true });
      return viewOf(current, config);
    }
    if (action === 'refresh' && switching) return viewOf(current, config);
    requireAvailable();
    const platforms = current.platforms || [];
    if (action === 'save-platform') {
      const name = boundedLabel(input.name);
      if (!name || name.length > 64) throw invalid();
      const existing = platforms.find(row => row.id === input.id);
      if (input.id && !existing || !existing && platforms.length >= 20 ||
          platformsFor(current).some(row => row.id !== input.id && row.name.toLowerCase() === name.toLowerCase())) throw invalid();
      const updated = { id: existing?.id || crypto.randomUUID(), name, canLogin: false, managed: true };
      await save({ ...current, platforms: [...platforms.filter(row => row.id !== updated.id), updated] }, true);
      return result();
    }
    if (action === 'delete-platform') {
      if (!platforms.some(row => row.id === input.id)) throw invalid();
      await save({ ...current, platforms: platforms.filter(row => row.id !== input.id),
        accounts: current.accounts.filter(row => platformIdOf(row) !== input.id) }, true);
      return result();
    }
    if (!platformsFor(current).some(row => row.id === input.platformId)) throw invalid();
    if (action === 'refresh' || action === 'logout') {
      requireTemu(input.platformId);
      const signal = AbortSignal.timeout(30000);
      try {
        await readSellerRights();
        const seller = await currentSeller(signal);
        let active = signedOut();
        if (seller) {
          try {
            if (!boundedLabel(seller.name) || seller.name === '当前登录的 Temu 店铺')
              throw accountError('unavailable', '暂时无法核实浏览器当前的 Temu 店铺。');
            if (action === 'logout') await signOut(api, seller, signal);
            else active = await sellerCurrent(current, seller, signal);
          } finally { await seller.release?.().catch(() => {}); }
        }
        await save({ ...current, currentView: active, pendingId: '',
          ...(action === 'logout' && { selectedId: '', verifiedId: '', verifiedShop: '', selectionCleared: true }),
        }, true);
      } catch (error) {
        if (action === 'refresh') return viewOf({ ...current, currentView: { status: 'unknown',
          message: error.code === 'platform-account-unavailable' ? error.message : '暂时无法核对 Temu 登录状态。' },
        }, config);
        if (error.code?.startsWith('platform-account-')) throw error;
        throw accountError('signout', '暂时无法确认已退出 Temu，请核对卖家中心。');
      }
      return result();
    }
    const entry = current.accounts.find(row => row.id === input.id && platformIdOf(row) === input.platformId);
    if (input.id && !entry || action !== 'save' && !entry)
      throw accountError('missing', '找不到该账号，请刷新后重试。');
    if (action === 'save') {
      if (!boundedLabel(input.label) || input.label.length > 64) throw invalid();
      const hasCredentialFields = [input.identifier, input.countryCode, input.password]
        .some(value => value !== undefined);
      if (entry) {
        if (hasCredentialFields) throw invalid();
        const updated = { ...entry, label: safeAccountLabel(input.label, entry.credential) };
        await save({ ...current, accounts: current.accounts.map(row => row === entry ? updated : row) }, true);
        return result();
      }

      let credential;
      if (input.platformId === 'temu') {
        try {
          credential = localCredential({
            countryCode: input.countryCode, phone: input.identifier, password: input.password,
          });
        } catch { throw accountError('credentials', '请填写有效的区号、手机号和密码。'); }
      } else if (hasCredentialFields) {
        throw invalid();
      }
      const existing = credential && current.accounts.find(row => row.kind === 'local' && platformIdOf(row) === 'temu' &&
        row.credential?.phone === credential.phone && row.credential?.countryCode === credential.countryCode);
      if (!existing && current.accounts.length >= 25) throw invalid();
      const created = { ...existing, id: existing?.id || crypto.randomUUID(), kind: 'local', platformId: input.platformId,
        label: safeAccountLabel(input.label, credential),
        ...(credential && { credential, countryCode: credential.countryCode, identifierMasked: maskPhone(credential.phone) }) };
      await save({ ...current, accounts: existing ? current.accounts.map(row => row === existing ? created : row) : [...current.accounts, created],
        ...(credential && !current.selectedId && { selectedId: created.id, selectionCleared: false }),
      }, true);
      return result();
    }
    if (action === 'delete') {
      await save({ ...current, accounts: current.accounts.filter(row => row.id !== entry.id),
        selectedId: entry.id === current.selectedId ? '' : current.selectedId,
        verifiedId: entry.id === current.verifiedId ? '' : current.verifiedId,
        verifiedShop: entry.id === current.verifiedId ? '' : current.verifiedShop,
      }, true);
      return result();
    }
    if (action !== 'login') throw invalid();
    requireTemu(input.platformId);
    await readSellerRights(true);
    try {
      await manager.manage({ type: 'pl.crossBorder.temu-login-switch', id: entry.id, useAccountCard: true }, config);
    } catch {
      throw accountError('credentials', '暂时无法读取该账号的登录资料。');
    }
    return result();
  }

  const manager = {
    async status(config) { return result(await state(config)); },
    managePlatformAccounts,
    async manage(message, config) {
      const current = await state(config);
      if (message.type === 'pl.crossBorder.temu-login-cancel') {
        switchAbort?.abort();
        await switching;
        await save({ ...current, pendingId: '', verifiedId: '', verifiedShop: '', currentView: { status: 'unknown' },
          message: '已取消切换，请核对当前浏览器店铺。' }, true);
        return result(await state(config));
      }
      if (switching || current.pendingId && message.type === 'pl.crossBorder.temu-login-remove') {
        throw Error('有一项账号切换未完成，请先完成或取消。');
      }
      if (message.type === 'pl.crossBorder.temu-login-platform') {
        if (!config?.workbenchUrl) throw Error('请先配置已登录的工作台连接地址。');
        const accounts = await listPlatform(api, config.workbenchUrl, AbortSignal.timeout(10000));
        discovered = accounts.map(selection => ({ id: crypto.randomUUID(), selection,
          owner: current.owner, workbenchUrl: config.workbenchUrl }));
        return discovered.map(({ id, selection }) => ({ id, label: selection.label }));
      }
      if (message.type === 'pl.crossBorder.temu-login-add') {
        if (current.accounts.length >= 25) throw Error('本次 Chrome 会话最多管理 25 个登录选项。');
        const platform = discovered.find(item => item.id === message.platformId &&
          item.owner === current.owner && item.workbenchUrl === config?.workbenchUrl);
        const label = String(message.label ?? '').trim().slice(0, 64);
        if (message.platformId && !platform) throw Error('请重新读取工作台账号。');
        if (!platform && !label) throw Error('请给登录账号填写名称。');
        const entry = platform
          ? { id: crypto.randomUUID(), kind: 'platform', label: platform.selection.label,
              selection: platform.selection, workbenchUrl: platform.workbenchUrl }
          : { id: crypto.randomUUID(), kind: 'local', label, credential: localCredential(message.credential) };
        await save({ ...current, accounts: [...current.accounts, entry], selectedId: current.selectedId || entry.id,
          message: '账号已添加' }, true);
        return result(await state(config));
      }
      if (message.type === 'pl.crossBorder.temu-login-remove') {
        const accounts = current.accounts.filter(entry => entry.id !== message.id);
        await save({ ...current, accounts, selectedId: message.id === current.selectedId ? '' : current.selectedId,
          verifiedId: message.id === current.verifiedId ? '' : current.verifiedId, message: '已移除登录选项' }, true);
        return result(await state(config));
      }
      if (message.type !== 'pl.crossBorder.temu-login-switch') throw Error('未知的 Temu 登录操作。');
      const entry = current.accounts.find(row => row.id === message.id && platformIdOf(row) === 'temu');
      if (!entry) throw Error('请先选择 Temu 账号。');
      switchAbort = new AbortController();
      const signal = AbortSignal.any([switchAbort.signal, AbortSignal.timeout(300000)]);
      // Resolve the new account before signing out a working seller session.
      let credential;
      try { credential = localCredential(await credentials(entry, config, signal)); }
      catch (error) {
        if (!message.useAccountCard || entry.kind !== 'local' || entry.credential) throw error;
        credential = null;
      }
      const expectedShop = current.verifiedId === entry.id ? current.verifiedShop : '';
      const switchingState = { ...current, selectedId: entry.id, pendingId: entry.id, selectionCleared: false,
        currentView: { status: 'signing-in' }, message: '正在核对 Chrome 中的 Temu 登录状态' };
      await save(switchingState);
      switching = (async () => {
        let seller;
        let sourceTabId;
        try { seller = await session('temu', { signal, chromeApi: api, keep: true }); }
        catch (error) {
          if (!usableLogin.has(error.code)) throw error;
          sourceTabId = error.login?.tabId;
        }
        if (seller) {
          try {
            const knownShop = expectedShop ||
              (!message.useAccountCard && entry.kind === 'platform' ? entry.selection.label : '');
            if (knownShop && shopKey(seller.name) === shopKey(knownShop)) {
              await save({ ...switchingState, verifiedId: entry.id, verifiedShop: seller.name, pendingId: '',
                currentView: await sellerCurrent(current, seller, signal, entry),
                message: '已复用当前登录 · ' + seller.name }, true);
              return;
            }
            await signOut(api, seller, signal);
          } finally { await seller.release?.().catch(() => {}); }
        }
        await finishLogin(switchingState, entry, config, { signal, credential, sourceTabId, expectedShop,
          reportProgress: ({ step, tabId }) => save({ ...switchingState, message: step,
            currentView: { status: step.startsWith('请在') ? 'requires-action' : 'signing-in', message: step, tabId },
          }),
        });
      })().catch(async error => {
        const message = Object.hasOwn(officialLoginFailures, error?.code)
          ? officialLoginFailures[error.code] : 'Temu 登录尚未完成，请检查官方窗口后重试。';
        await save({ ...current, pendingId: '',
          currentView: { status: 'unknown', message }, message });
      }).finally(() => { switching = undefined; switchAbort = undefined; });
      return result(switchingState);
    },
    isSwitching: () => Boolean(switching),
    async validateBotSession(config, { shopName } = {}) {
      const current = await state(config);
      if (current.pendingId || switching) throw loginError('Temu 账号切换尚未完成，请先核对官方登录窗口。');
      const entry = current.accounts.find(row => row.id === current.selectedId);
      const expected = entry?.kind === 'platform' ? entry.selection.label : current.verifiedId === entry?.id && current.verifiedShop;
      if (expected && shopName && shopKey(shopName) !== shopKey(expected))
        throw loginError('当前 Chrome 登录的店铺与选择的 Temu 账号不一致。');
    },
    async recoverForBot(config, { signal, reportProgress, sourceTabId, savedAccountOnly = false } = {}) {
      const current = await state(config);
      if (current.pendingId || switching) throw loginError('Temu 账号切换尚未完成，请先核对官方登录窗口。');
      const entry = current.accounts.find(row => row.id === current.selectedId);
      if (!entry) return savedAccountOnly ? null : openLogin(null, { signal, reportProgress, sourceTabId });
      let credential;
      try { credential = localCredential(await credentials(entry, config, signal)); }
      catch {
        signal?.throwIfAborted();
        if (savedAccountOnly) return null;
        // A manual login can restore the browser session without proving the saved account's identity.
        return openLogin(null, { signal, reportProgress, sourceTabId });
      }
      const expectedShop = current.verifiedId === entry.id ? current.verifiedShop : '';
      return finishLogin(current, entry, config, { signal, reportProgress, sourceTabId, credential, expectedShop });
    },
  };
  return manager;
}

async function signOutTemu(api, seller, signal) {
  signal.throwIfAborted();
  const target = seller?.tab;
  const manual = () => Object.assign(Error('Temu 账号退出入口未核实。'), { code: 'temu-manual-signout' });
  if (!Number.isInteger(target?.id) || !seller.name) throw manual();
  const act = async action => {
    signal.throwIfAborted();
    const [view] = await api.scripting.executeScript({
      target: { tabId: target.id, frameIds: [0] },
      args: [target.url, seller.name, action], func: changeTemuSellerMenu,
    });
    return view?.result;
  };
  if (!await act('open')) throw manual();
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await act('logout')) {
      let confirmed = false;
      for (let check = 0; check < 80; check++) {
        signal.throwIfAborted();
        const live = await api.tabs.get(target.id).catch(() => null);
        if (!live) break;
        if (!live.pendingUrl && isHostedLoginUrl(live.url, 'temu')) return;
        if (!confirmed && !live.pendingUrl && live.url === target.url) {
          confirmed = Boolean(await act('confirm-logout').catch(() => false));
        }
        await waitForTemu(signal, 250);
      }
      break;
    }
    await waitForTemu(signal, 250);
  }
  throw manual();
}

// Serialized into the official seller tab by chrome.scripting.
function changeTemuSellerMenu(url, shopName, action) {
  if (location.href !== url || location.origin !== 'https://agentseller.temu.com' ||
      location.pathname.replace(/\/$/u, '') !== '/goods/list') return false;
  const normalize = value => value.trim().normalize('NFKC').replace(/\s+/gu, ' ');
  const text = el => normalize(el.innerText || el.textContent || '');
  const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]');
  const enabled = el => shown(el) && !el.closest('[disabled],[aria-disabled="true"]');
  const identities = '[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]';
  const triggers = [...document.querySelectorAll('[class*="account-info_accountInfo__"]')].filter(el =>
    enabled(el) && [...el.querySelectorAll(identities)].some(name => shown(name) && text(name) === normalize(shopName)));
  if (triggers.length !== 1) return false;

  if (action === 'confirm-logout') {
    const modals = [...document.querySelectorAll('[data-testid="beast-core-modal"]')].filter(el => {
      const body = el.querySelector('[data-testid="beast-core-modal-body"]');
      return body && shown(el) && shown(body) && text(body).startsWith('确认退出账号吗?') &&
        text(body).endsWith('将一并退出。');
    });
    if (modals.length !== 1) return false;
    const buttons = [...modals[0].querySelectorAll('button[data-testid="beast-core-modal-ok-button"]')]
      .filter(el => shown(el) && text(el) === '确认');
    if (buttons.length !== 1 || !enabled(buttons[0])) return false;
    buttons[0].click();
    return true;
  }

  const menus = [...document.querySelectorAll('[data-testid="beast-core-portal-main"] [class*="account-info_accountUserInfo__"]')]
    .filter(shown);
  if (action === 'open') {
    if (menus.length > 1) return false;
    if (!menus.length) triggers[0].click();
    return true;
  }

  if (menus.length !== 1) return false;
  const controls = [...menus[0].querySelectorAll('[class*="account-info_btnGroup__"] [class*="account-info_btnItem__"]')]
    .filter(el => shown(el) && /^(退出登录|登出|Log out|Sign out)$/iu.test(text(el)));
  if (controls.length !== 1 || !enabled(controls[0])) return false;
  controls[0].click();
  return true;
}
