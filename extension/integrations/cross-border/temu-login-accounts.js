import { privateBindingKey } from './browser-session.js';
import { withTaskIndicator } from './task-indicator.js';
import { shopKey, validRegions, normalizeRegion, shopRegion, withShopRegion, bindShopRegions } from './temu-shop-region.js';
import { hostedSession, isHostedLoginUrl } from '../../flows/temu/hosted/sessions.js';
import { waitForTemu } from '../../flows/temu/workflow-tab.js';
import { isTemuAuthentication, loginTemuFromSource, recoverTemuSession } from './temu-login-popup.js';
import { createTemuCredentialVault } from './temu-credential-vault.js';
import { listTemuPlatformAccounts, readTemuPlatformLogin } from './temu-platform-login.js';
import { readCurrentSellerSite } from './temu-current-site.js';
import { TEMU_LOGIN_ACCESS } from './temu-login-permission.js';
import { readTemuAccountShops, readTemuShopMenu, restoreTemuShop } from './temu-account-shops.js';
import { createNativeTemuAccountStore, temuAccountOwner } from './temu-native-account-store.js';

const stateKey = 'pl.temuLogin.accounts';
const usableLogin = new Set(['hosted-login', 'login-required']);
const emptyState = () => ({ accounts: [], selectedId: '', verifiedId: '', verifiedShop: '', pendingId: '' });
const loginError = message => Object.assign(Error(message), { code: 'temu-login-account' });
const temuPlatform = {
  id: 'temu',
  name: 'Temu',
  canLogin: true,
  managed: false,
  countryCodes: ['+86', '+852'],
  shopOrderRegions: true,
  regions: [
    { value: 'global', label: '全球' },
    { value: 'us', label: '美国' },
    { value: 'eu', label: '欧区' },
  ],
};
const platformIdOf = entry => entry.platformId || 'temu';
const accountError = (code, message) => Object.assign(Error(message), { code: 'platform-account-' + code });
const invalid = () => accountError('invalid', '请核对平台或账号资料。');
const storageError = () => accountError('local-storage', '暂时无法访问本机 Temu 账号目录，请稍后再试。');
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

// Older session caches contain names only. Never infer a mode from those
// names, an account label or a partial userInfo response.
function menuRows(menu) {
  return (menu || []).map(row => typeof row === 'string' ? { shopName: row } : row);
}

function menuNamesOf(view) {
  return view?.menuShops?.map(row => row.shopName) ?? view?.menuNames;
}

function safeEntry(entry, availableWorkbench) {
  return {
    id: entry.id, platformId: platformIdOf(entry), kind: entry.kind,
    label: safeAccountLabel(entry.label, entry.credential),
    identifierMasked: maskPhone(entry.credential?.phone) ||
      (/^•••• \d{4}$/u.test(entry.identifierMasked || '') ? entry.identifierMasked : ''),
    countryCode: entry.credential?.countryCode || entry.countryCode || '',
    region: normalizeRegion(entry.region),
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
  return entry.approvedOfficialLogin !== false;
}

export function createTemuLoginAccounts(api, {
  recover = recoverTemuSession, recoverFromSource = loginTemuFromSource, session = hostedSession, listPlatform = listTemuPlatformAccounts,
  readPlatform = readTemuPlatformLogin, signOut = signOutTemu, readSite = readCurrentSellerSite,
  readAccountShops = readTemuAccountShops, readShopMenu = readTemuShopMenu,
  vault = createTemuCredentialVault(),
  nativeStore = createNativeTemuAccountStore(),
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
  // Serialize only credential commits. Never hold the queue during seller navigation or OTP.
  let commits = Promise.resolve();
  function updateLogin(owner, transform, persist = false) {
    const operation = commits.then(async () => {
      const latest = (await storage.get(stateKey))[stateKey];
      if (!latest || latest.owner !== owner) throw storageError();
      return save(transform(latest), persist);
    });
    commits = operation.catch(() => {});
    return operation;
  }
  let discovered = [];
  const localKey = owner => stateKey + ':' + encodeURIComponent(owner);
  const bindingKey = deviceId => stateKey + ':binding:' + encodeURIComponent(deviceId);
  const nativeSeenKey = owner => stateKey + ':native:' + owner;

  async function bindingFor(device, verifiedScope) {
    if (!device?.deviceId) return;
    const key = bindingKey(device.deviceId);
    const previous = (await api.storage.local.get(key))[key];
    const scope = verifiedScope && {
      tenantId: verifiedScope.tenantId, userId: verifiedScope.userId,
      identify: verifiedScope.identify, edition: verifiedScope.edition,
    };
    const owner = scope && await temuAccountOwner(device, scope);
    if (!owner) {
      if (previous && await temuAccountOwner(device, previous.scope) === previous.owner) return previous;
      return;
    }
    if (previous?.owner === owner) return previous;
    const binding = { owner, scope, canSeedLegacy: !previous };
    await api.storage.local.set({ [key]: binding });
    return binding;
  }

  async function readChromeBackup(owner) {
    const key = localKey(owner);
    const backup = await api.storage.local.get([key, stateKey]);
    const saved = backup[key] || backup[stateKey];
    if (saved?.owner !== owner || !Array.isArray(saved.accounts)) return;
    const accounts = await Promise.all(saved.accounts.map(async entry => {
      if (!entry.sealedCredential || entry.kind !== 'local' || platformIdOf(entry) !== 'temu') return entry;
      try {
        const value = await vault.open(owner, entry.id, entry.sealedCredential);
        return { ...entry, credential: localCredential(value) };
      } catch { return entry; }
    }));
    return { ...saved, accounts, savedInVault: true };
  }

  async function readChromeState(owner) {
    const value = (await storage.get(stateKey))[stateKey];
    if (value?.owner === owner && Array.isArray(value.accounts)) {
      if (!value.savedInVault && value.accounts.some(entry => entry.kind === 'local' && entry.credential)) {
        const available = value.accounts.filter(entry => platformIdOf(entry) === 'temu' && entry.credential?.password);
        const selectedId = value.selectedId || (!value.selectionCleared && available.length === 1 ? available[0].id : '');
        const upgraded = { ...value, selectedId };
        await save(upgraded, true);
        return upgraded;
      }
      return value;
    }
    return await readChromeBackup(owner) || { ...emptyState(), owner };
  }

  async function state(device, verifiedScope) {
    const legacyOwner = device?.deviceId || 'standalone';
    const binding = await bindingFor(device, verifiedScope);
    if (!binding) return readChromeState(legacyOwner);
    const { owner, canSeedLegacy } = binding;
    const scratch = (await storage.get(stateKey))[stateKey];
    if (switching && scratch?.owner === owner) return scratch;
    const seenKey = nativeSeenKey(owner);
    const seen = (await api.storage.local.get(seenKey))[seenKey] === true;
    let primary;
    let failed = false;
    try { primary = await nativeStore.read(owner); }
    catch { failed = true; }
    const stored = primary?.state;
    if (stored?.owner === owner && Array.isArray(stored.accounts) && stored.accounts.length <= 25) {
      const live = scratch?.owner === owner && scratch.native?.revision === primary.revision && !scratch.pendingId;
      // A merchant upgrade can make the native store available for the first time.
      // Preserve additional local accounts from this exact workbench owner only.
      if (!seen) {
        const backup = await readChromeBackup(owner);
        if (backup?.accounts.some(row => row.sealedCredential && !row.credential &&
            !stored.accounts.some(other => other.id === row.id && other.credential))) throw storageError();
        const extra = backup?.accounts.filter(row => row.kind === 'local' && row.credential &&
          !stored.accounts.some(other => other.id === row.id ||
            (other.credential?.countryCode === row.credential.countryCode && other.credential?.phone === row.credential.phone)));
        if (extra?.length) {
          if (stored.accounts.length + extra.length > 25) throw storageError();
          return save({ ...emptyState(), ...stored, accounts: [...stored.accounts, ...extra],
            native: { revision: primary.revision, available: true, seen: false } }, true);
        }
        await api.storage.local.set({ [seenKey]: true });
      }
      return { ...emptyState(), ...stored, native: { revision: primary.revision, available: true, seen: true },
        savedInVault: true, ...(live && { currentView: scratch.currentView, message: scratch.message, shopMenus: scratch.shopMenus }) };
    }
    const chrome = await readChromeBackup(owner);
    if (failed || stored || seen) {
      const fallback = chrome || (!seen && canSeedLegacy && await readChromeBackup(legacyOwner));
      return { ...emptyState(), ...fallback, owner, savedInVault: true,
        accounts: (fallback?.accounts || []).map(({ credential, ...entry }) => entry),
        currentView: { status: 'unknown', message: storageError().message },
        native: { revision: null, available: false, seen: true } };
    }
    if (!primary && scratch?.owner === owner && !scratch.pendingId) return scratch;
    const legacy = !chrome && canSeedLegacy && await readChromeState(legacyOwner);
    const saved = chrome || legacy;
    if (saved?.accounts.some(row => row.sealedCredential && !row.credential)) {
      // A browser key may be temporarily unavailable. Keep the ciphertext under its original owner until it can be decrypted.
      return legacy || { ...chrome, native: { revision: null, available: false, seen: false } };
    }
    const restored = { ...emptyState(), ...saved, owner, savedInVault: true, pendingId: '',
      native: { revision: null, available: Boolean(primary), seen: false } };
    if ((!chrome && restored.accounts.length) || (primary && chrome)) {
      const persisted = await save(restored, true);
      if (legacy) {
        const previousKey = localKey(legacyOwner);
        const backups = await api.storage.local.get([previousKey, stateKey]);
        for (const key of [previousKey, stateKey]) {
          if (backups[key]?.owner === legacyOwner) await api.storage.local.remove(key);
        }
      }
      return persisted;
    }
    return restored;
  }

  async function accountBackup(value, native = false) {
    const accounts = await Promise.all(value.accounts.map(async entry => {
      const approval = { approvedOfficialLogin: knownOfficialApproval(entry),
        ...(entry.orderRegions?.length && { orderRegions: entry.orderRegions }) };
      if (entry.kind === 'platform') return {
        id: entry.id, kind: entry.kind, label: safeAccountLabel(entry.label),
        region: normalizeRegion(entry.region),
        selection: entry.selection, workbenchUrl: entry.workbenchUrl, shops: entry.shops || [], ...approval,
      };
      const { id, platformId, kind, label, identifierMasked, countryCode, region, shops } = safeEntry(entry);
      const credential = entry.credential && localCredential(entry.credential);
      const sealedCredential = !native && credential ? await vault.seal(value.owner, id, credential) : entry.sealedCredential;
      return { id, platformId, kind, label, identifierMasked, countryCode, region, shops, ...approval,
        ...(native && credential ? { credential } : sealedCredential && { sealedCredential }) };
    }));
    const ref = id => accounts.some(entry => entry.id === id) ? id : '';
    const verifiedId = ref(value.verifiedId);
    return { owner: value.owner, accounts, selectedId: ref(value.selectedId),
      verifiedId, verifiedShop: verifiedId ? value.verifiedShop : '', platforms: value.platforms || [],
      selectionCleared: value.selectionCleared === true };
  }

  async function save(value, rememberAccounts = false) {
    // Menu-only names are a scoped display cache, not a durable source of IDs.
    const shopMenus = Object.fromEntries(value.accounts.filter(row => row.kind === 'local' && value.shopMenus?.[row.id])
      .map(row => [row.id, value.shopMenus[row.id]]));
    const view = value.currentView;
    if (view?.accountId && view.menuShops?.length) shopMenus[view.accountId] = view.menuShops;
    value = { ...value, shopMenus };
    if (!rememberAccounts) {
      await storage.set({ [stateKey]: value });
      return value;
    }
    value = { ...value, accounts: value.accounts.map(bindShopRegions) };
    if (value.native?.seen && !value.native.available) throw storageError();
    const usingNative = value.native?.available === true;
    if (usingNative) {
      let revision;
      try { revision = await nativeStore.write(value.owner, value.native.revision, await accountBackup(value, true)); }
      catch { throw storageError(); }
      if (!revision) throw storageError();
      value = { ...value, native: { revision, available: true, seen: true } };
      await api.storage.local.set({ [nativeSeenKey(value.owner)]: true });
    }
    const backup = await accountBackup(value).catch(error => {
      if (!usingNative) throw error;
      return accountBackup({ ...value, accounts: value.accounts.map(({ credential, ...entry }) => entry) });
    });
    const previous = (await storage.get(stateKey))[stateKey];
    await storage.set({ [stateKey]: { ...value, savedInVault: true } });
    try {
      await api.storage.local.set({ [localKey(value.owner)]: backup });
    } catch (error) {
      if (previous) await storage.set({ [stateKey]: previous });
      else await storage.remove(stateKey);
      throw error;
    }
    return value;
  }
  const credentials = (entry, config, signal) => {
    if (entry.kind === 'local') return localCredential(entry.credential);
    if (!config?.workbenchUrl || config.workbenchUrl !== entry.workbenchUrl)
      throw Error('请重新关联当前工作台的 Temu 账号。');
    return readPlatform(api, config.workbenchUrl, entry.selection, signal);
  };
  async function openLogin(value, { signal, reportProgress, sourceTabId, onCreated, region = 'global', regional = false, approvedOfficialLogin, onOfficialApproval, onCredentialLogin } = {}) {
    return withTaskIndicator(api, '登录 Temu', async (loginApi, warn) => {
      const source = Number.isInteger(sourceTabId) && await api.tabs.get(sourceTabId).catch(() => null);
      if (regional && (!source || source.pendingUrl || !isTemuAuthentication(source.url, region)))
        throw loginError('Temu 区域认证页已切换，已停止登录。');
      // One soft deadline per automatic login, shared by the original tab and popup.
      // Keep the official verification flow and its existing hard deadlines intact.
      const title = 'Temu 自动登录已超过 20 秒';
      let slow = false;
      let latest;
      const showDelay = () => {
        const step = latest?.step || '';
        const hint = step.startsWith('登录窗口未打开') ? '请点击「商家中心」继续登录'
          : step.startsWith('请在') ? step : '请检查登录弹窗或验证码，勿关闭此页';
        warn?.(title, hint);
        // Preserve the action prefix used by the account card to open the login window.
        return step.startsWith('请在') ? hint + '（' + title + '）' : title + '，' + hint;
      };
      const onProgress = progress => {
        latest = progress;
        if (slow) showDelay();
        return reportProgress?.(progress);
      };
      const timer = value == null ? undefined : setTimeout(async () => {
        if (signal?.aborted) return;
        slow = true;
        const step = showDelay();
        try { await reportProgress?.({ step, tabId: latest?.tabId ?? sourceTabId }); }
        catch { /* Progress delivery must not interrupt login. */ }
      }, 20_000);
      try {
        const response = { api: loginApi, ...(regional && { targetPath: '/' }), region: normalizeRegion(region),
          signal, reportProgress: onProgress, approvedOfficialLogin, onOfficialApproval, onCredentialLogin };
        if (source) return await recoverFromSource(source, value, response);
        const tab = await recover(value, response);
        onCreated?.(tab.id);
        return tab;
      } finally {
        clearTimeout(timer);
      }
    }, signal);
  }
  async function readShopMembership(seller, signal, reportSignOut = false) {
    const verified = await readAccountShops(api, seller, signal, { reportSignOut }).catch(() => null);
    signal?.throwIfAborted();
    return verified;
  }
  async function sellerCurrent(current, seller, signal, entry, observedOnLogin) {
    const site = boundedLabel(await readSite(api, seller, signal, { includeRegion: true }).catch(() => ''));
    signal?.throwIfAborted();
    const known = entry ?? current.accounts.find(row => row.id === current.verifiedId);
    const shops = known?.shops || [];
    const membership = observedOnLogin === undefined && known ? await readShopMembership(seller, signal) : observedOnLogin;
    const name = shopKey(seller.name);
    const menu = known?.kind === 'local' ? await readShopMenu(api, seller, signal).catch(() => null) : null;
    signal?.throwIfAborted();
    const rows = menuRows(menu);
    const menuShops = rows.some(row => row.shopName === name) ? rows : [];
    const names = menuShops.map(row => row.shopName);
    const prior = shopKey(current.verifiedShop);
    const sameIds = shops.length && membership?.shops.length === shops.length &&
      shops.every(shop => membership.shops.some(row => row.shopId === shop.shopId));
    // Some sessions expose only the selected mall in userInfo. A matching
    // native menu can link partial observations, never conflicting identities.
    const idsConsistent = membership && shops.every(old => membership.shops.every(row =>
      (old.shopId === row.shopId) === (shopKey(old.shopName) === shopKey(row.shopName))));
    const priorMenu = current.currentView?.accountId === known?.id && menuNamesOf(current.currentView);
    const followsMenu = names.includes(prior) && (!priorMenu?.length ||
      (priorMenu.length === names.length && priorMenu.every(n => names.includes(n)))) &&
      !current.accounts.some(row => row !== known && row.shops?.some(shop => names.includes(shopKey(shop.shopName))));
    const partialIds = followsMenu && idsConsistent && shops.every(row => names.includes(shopKey(row.shopName))) &&
      membership.shops.every(row => names.includes(shopKey(row.shopName))) &&
      (priorMenu?.length || shops.some(old => membership.shops.some(row => row.shopId === old.shopId)));
    const knownAccount = known?.selection?.linked ? membership?.shopId === known.selection.mallId : shops.length ? sameIds || partialIds : prior === name || followsMenu;
    const accountId = (entry && (observedOnLogin || !shops.length) && entry.id) || (knownAccount && known?.id) || '';
    const observed = membership && (partialIds
      ? [...membership.shops, ...shops.filter(old => !membership.shops.some(row => row.shopId === old.shopId))]
      : membership.shops);
    const observedShops = observed?.map(shop => {
      const key = shopKey(shop.shopName);
      const unique = !observed.some(other => other !== shop && shopKey(other.shopName) === key);
      const mode = (unique && menuShops.find(row => row.shopName === key)?.managementType) ||
        shops.find(old => old.shopId === shop.shopId && shopKey(old.shopName) === key)?.managementType;
      return mode ? { ...shop, managementType: mode } : shop;
    });
    return {
      status: 'logged-in', accountId, shopId: membership?.shopId || '', shopName: boundedLabel(seller.name), site,
      ...(accountId && names.length && { menuShops }),
      ...(accountId && observedShops && { observedShops }),
    };
  }

  async function browserShop(current, seller, signal, strict = false) {
    const membership = await readShopMembership(seller, signal, true);
    if (membership?.signedOut) return signedOut();
    // A stale header alone must not unlock a chat after the session has expired.
    if (strict && !membership?.shopId) return { status: 'unknown', message: '暂时无法核实当前店铺，请检查 Temu 登录状态。' };
    const matches = membership?.shopId ? current.accounts.filter(row => platformIdOf(row) === 'temu' &&
      (row.kind === 'platform' ? row.selection?.mallId === membership.shopId :
        row.shops?.some(shop => shop.shopId === membership.shopId))) : [];
    const account = matches.length === 1 ? matches[0] : undefined;
    const scoped = membership ? { ...current, verifiedId: account?.id || '' } : current;
    const active = await sellerCurrent(scoped, seller, signal, undefined, membership);
    if (membership && !account) active.accountId = '';
    return active;
  }

  async function matchManualShop(current, entry) {
    const view = current.currentView;
    if (!entry.credential || view?.status !== 'logged-in' || view.accountId || !view.shopId ||
        current.accounts.some(row => row.id !== entry.id && row.shops?.some(shop => shop.shopId === view.shopId))) return;
    const signal = AbortSignal.timeout(12000);
    const seller = await session('temu', { signal, chromeApi: api, keep: true, accountOnly: true, waitForSellerRedirect: true, keepLoginTab: false, region: 'global' });
    if (!seller) return;
    try {
      if (shopKey(seller.name) !== shopKey(view.shopName)) return;
      const { countryCode, phone } = entry.credential;
      const found = await readAccountShops(api, seller, signal, { matchPhone: countryCode + phone });
      if (found?.sameLogin && found.shopId === view.shopId && found.shops.some(shop => shop.shopId === view.shopId))
        return sellerCurrent(current, seller, signal, entry, found);
    } finally { await seller.release?.().catch(() => {}); }
  }

  async function rememberActive(current, active, followBrowser = false) {
    const next = { ...current, currentView: active, pendingId: '' };
    if (!active.accountId) {
      if (followBrowser && active.status === 'logged-in' && active.shopId && current.selectedId)
        return save({ ...next, selectedId: '', verifiedId: '', verifiedShop: '', selectionCleared: true }, true);
      return save(next);
    }
    next.verifiedId = next.selectedId = active.accountId;
    next.selectionCleared = false;
    const entry = current.accounts.find(row => row.id === active.accountId);
    const shops = active.observedShops?.filter(shop => !entry.selection?.linked || shop.shopId === entry.selection.mallId).map(shop => ({ ...shop, site: shop.shopId === active.shopId ? active.site :
      entry.shops?.find(row => row.shopId === shop.shopId)?.site || '' }));
    const changed = current.verifiedId !== active.accountId || current.selectedId !== active.accountId ||
      current.verifiedShop !== active.shopName ||
      (shops && JSON.stringify(shops) !== JSON.stringify(entry.shops));
    if (!changed) return save(next);
    return save({ ...next, verifiedShop: active.shopName,
      accounts: current.accounts.map(row => row === entry && shops ? { ...row, shops } : row) }, true);
  }

  async function finishLogin(current, entry, config, options = {}) {
    const { signal } = options;
    // Temu product catalog (/goods/list) only works under Global; the order region is selected independently per shop.
    const region = normalizeRegion(options.region ?? 'global');
    const value = options.credential === undefined ? await credentials(entry, config, signal) : options.credential;
    let approvedOfficialLogin = knownOfficialApproval(entry);
    let credentialLogin = false;
    let ownedTabId = options.sourceOwned ? options.sourceTabId : undefined;
    const tab = await openLogin(value, { ...options, region, approvedOfficialLogin,
      onCreated: id => { ownedTabId = id; },
      onOfficialApproval: () => { approvedOfficialLogin = true; }, onCredentialLogin: () => { credentialLogin = true; },
    });
    const seller = await session('temu', {
      signal, chromeApi: api, keep: true, region, previousTabId: tab.id, windowId: tab.windowId,
      preferredTabId: tab.id,
      // A resumed Bot task still needs its login tab. Interactive switches end here.
      ...(options.switchingAccount && ownedTabId === tab.id && { previousOwned: true }),
    });
    try {
      if ((entry.kind === 'local' || entry.selection?.linked) && value && options.expectedShop && shopKey(seller.name) !== shopKey(options.expectedShop)) {
        const targets = entry.shops?.filter(row => shopKey(row.shopName) === shopKey(options.expectedShop));
        if (targets?.length === 1 && targets[0].shopId && seller.tab?.id === tab.id) {
          await options.reportProgress?.({ step: '正在恢复上次核实的 Temu 店铺', tabId: tab.id });
          const restored = await restoreTemuShop(api, seller, targets[0], signal).catch(() => null);
          signal?.throwIfAborted();
          if (restored) Object.assign(seller, restored);
        }
      }
      if (!seller.name || seller.name === '当前登录的 Temu 店铺' ||
          options.expectedShop && shopKey(seller.name) !== shopKey(options.expectedShop) ||
          options.saveCredential && !credentialLogin ||
          entry.kind === 'platform' && shopKey(seller.name) !== shopKey(entry.selection.label)) {
        throw loginError('当前登录的 Temu 店铺与所选工作台店铺无法核对。');
      }
      const membership = credentialLogin && value ? await readShopMembership(seller, signal) : undefined;
      const verifiedEntry = value || options.expectedShop || entry.kind === 'platform' ? entry : null;
      const currentView = await sellerCurrent({ ...current, verifiedId: verifiedEntry?.id || '' }, seller, signal, verifiedEntry, membership);
      if (entry.selection?.linked && currentView.shopId !== entry.selection.mallId)
        throw loginError('当前登录店铺的编号与平台关联不符。');
      const shops = entry.selection?.linked ? entry.shops : currentView.observedShops?.map(shop => shop.shopId === currentView.shopId ? { ...shop, site: currentView.site } : shop);
      const update = latest => ({ ...latest, accounts: latest.accounts.map(row => row.id === entry.id
        ? { ...row, approvedOfficialLogin, ...(shops && { shops }), ...(options.saveCredential && { credential: value }) } : row),
        verifiedId: verifiedEntry?.id || '', verifiedShop: verifiedEntry ? seller.name : '', pendingId: '',
        currentView, message: '已核验 Temu 店铺 · ' + seller.name });
      if (options.switchingAccount) await updateLogin(current.owner, update, true);
      else await save(update(current), true);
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
    for (const [index, row] of accounts.entries()) {
      if (row.platformId !== 'temu') continue;
      const entry = current.accounts[index];
      const menu = menuRows(row === account ? active.menuShops ?? active.menuNames : current.shopMenus?.[row.id]);
      const rows = row.shops;
      if (row.kind === 'local' && menu.length) {
        row.shops = menu.map(({ shopName, managementType }) => {
          const matches = rows.filter(shop => shopKey(shop.shopName) === shopName);
          return { ...(matches.length === 1 ? matches[0] : {}), shopName, ...(managementType && { managementType }), fromMenu: true };
        });
      }
      row.shops = row.shops.map(shop => ({ ...shop, ...shopRegion(entry, shop.shopName, shop.shopId) }));
    }
    const managementType = account?.shops.find(shop => shopKey(shop.shopName) === shopKey(active.shopName) &&
      (!active.shopId || shop.shopId === active.shopId))?.managementType;
    return {
      platforms: platformsFor(current),
      accounts,
      current: {
        platformId: 'temu', status: active.status, accountId: account?.id || '',
        identifierMasked: account?.identifierMasked || '', shopName: safeAccountLabel(active.shopName),
        ...(active.shopId && { shopId: active.shopId }),
        ...(managementType && { managementType }),
        ...(account && active.shopName && shopRegion(current.accounts.find(row => row.id === account.id), active.shopName, active.shopId)),
        site: safeAccountLabel(active.site), message: boundedLabel(active.message),
        ...(active.popupHelp && { popupHelp: true }),
        canOpenLoginWindow: active.status === 'requires-action' && Number.isInteger(active.tabId),
      },
      running: Boolean(switching),
    };
  };
  const currentSeller = async (signal, browser) => {
    try { return await session('temu', { signal, chromeApi: browser, keep: true, region: 'global' }); }
    catch (error) { if (!usableLogin.has(error.code)) throw error; }
    return null;
  };
  const officialLoginTab = value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && (
        url.origin === 'https://seller.kuajingmaihuo.com' && url.pathname === '/settle/seller-login' ||
        ['https://agentseller.temu.com', 'https://agentseller-eu.temu.com', 'https://agentseller-us.temu.com'].includes(url.origin) &&
          url.pathname === '/auth/authentication'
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
      throw accountError(login ? 'seller-permission' : 'unavailable', '请在登录时允许跨境助手访问 Temu 卖家中心。');
  };
  function withoutAccount(current, input) {
    const entry = current.accounts.find(row => row.id === input.id && platformIdOf(row) === input.platformId);
    if (!entry) throw accountError('missing', '找不到该账号，请刷新后重试。');
    return { ...current, accounts: current.accounts.filter(row => row.id !== entry.id),
      selectedId: entry.id === current.selectedId ? '' : current.selectedId,
      verifiedId: entry.id === current.verifiedId ? '' : current.verifiedId,
      verifiedShop: entry.id === current.verifiedId ? '' : current.verifiedShop };
  }

  const refreshedAt = new Map();
  const hiddenKey = owner => localKey(owner) + '.hiddenPlatformMalls';
  async function hideLinked(current, entry) {
    if (!entry?.selection?.linked) return;
    const key = hiddenKey(current.owner);
    const hidden = (await api.storage.local.get(key))[key] || [];
    await api.storage.local.set({ [key]: [...new Set([...hidden, entry.selection.mallId])] });
  }
  const refreshing = new Map();
  async function linkPlatform(current, config, scope) {
    if (!scope || current.owner !== await temuAccountOwner(config, scope)) return current;
    let pending = refreshing.get(current.owner);
    if (!pending) {
      pending = refreshLinks(current, config, scope).finally(() => refreshing.delete(current.owner));
      refreshing.set(current.owner, pending);
    }
    return pending;
  }
  async function refreshLinks(current, config, scope) {
    if (!config.workbenchUrl || current.pendingId || switching || (current.native?.seen && !current.native.available) ||
        (refreshedAt.get(current.owner) || 0) > Date.now() - 60_000) return current;
    const rows = await listPlatform(api, config.workbenchUrl, AbortSignal.timeout(5000), scope).catch(() => null);
    if (!Array.isArray(rows) || switching) return current;
    const latest = await state(config);
    if (latest.owner !== current.owner || latest.pendingId) return latest;
    const managed = entry => entry.kind === 'platform' && entry.selection?.linked &&
      entry.workbenchUrl === config.workbenchUrl;
    const accounts = latest.accounts.filter(entry => !managed(entry));
    // A manual entry wins. Never infer ownership from a name or a phone suffix.
    const used = new Set(accounts.flatMap(entry => [entry.selection?.mallId,
      ...(entry.shops || []).map(shop => String(shop.shopId))]));
    const key = hiddenKey(latest.owner);
    for (const mallId of (await api.storage.local.get(key))[key] || []) used.add(mallId);
    for (const row of rows) {
      if (!row.linked || !row.mallId || used.has(row.mallId) || accounts.length >= 25 ||
          rows.some(other => other.mallId === row.mallId && other.accountId !== row.accountId)) continue;
      const old = latest.accounts.find(entry => managed(entry) && entry.selection.mallId === row.mallId &&
        entry.selection.accountId === row.accountId && entry.selection.identifierId === row.identifierId);
      const { accountId, identifierId, mallId, label, principal } = row;
      accounts.push({ ...old, id: old?.id || crypto.randomUUID(), kind: 'platform',
        label: old?.label || label, workbenchUrl: config.workbenchUrl, region: old?.region || row.region,
        selection: { accountId, identifierId, mallId, label, principal: old?.selection.principal || principal, linked: true },
        shops: [{ ...old?.shops?.find(shop => shop.shopId === mallId), shopId: mallId, shopName: label }] });
      used.add(mallId);
    }
    const stillPresent = id => accounts.some(entry => entry.id === id);
    const next = { ...latest, accounts, selectedId: stillPresent(latest.selectedId) ? latest.selectedId : '',
      verifiedId: stillPresent(latest.verifiedId) ? latest.verifiedId : '' };
    if (JSON.stringify(latest.accounts) !== JSON.stringify(accounts)) {
      if (switching) return latest;
      await save(next, true);
    }
    refreshedAt.set(latest.owner, Date.now());
    return next;
  }

  async function managePlatformAccounts(action, payload, config, verifiedScope, browser) {
    if (!config?.deviceId) throw accountError('unavailable', '请先连接当前浏览器。');
    const checking = action === 'check-shop';
    if (checking) action = 'refresh';
    const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const input = (action === 'refresh' || action === 'observe') && fields.platformId == null ? { ...fields, platformId: 'temu' } : fields;
    const current = await state(config, verifiedScope);
    const result = async () => viewOf(await state(config), config);
    if (action === 'list') return viewOf(await linkPlatform(current, config, verifiedScope), config);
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
    if ((action === 'refresh' || action === 'observe') && switching) return viewOf(current, config);
    if (action === 'delete' && switching) {
      if (current.pendingId === input.id && input.stopLogin === true) {
        const target = current.accounts.find(row => row.id === input.id && platformIdOf(row) === input.platformId);
        if (!target) throw accountError('missing', '找不到该账号，请刷新后重试。');
        switchAbort?.abort();
        await switching;
      }
      const updated = await updateLogin(current.owner, latest => {
        if (latest.pendingId === input.id) throw accountError('logging-in', '该账号正在登录，请先完成或取消登录。');
        return withoutAccount(latest, input);
      }, true);
      return viewOf(updated, config);
    }
    requireAvailable();
    if (current.native?.seen && !current.native.available) {
      if (action === 'refresh' || action === 'observe') return viewOf(current, config);
      throw storageError();
    }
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
    if (action === 'observe') {
      // Opening the panel must never create a seller tab or initiate a login.
      if (!current.verifiedId || current.pendingId || switching) return viewOf(current, config);
      const signal = AbortSignal.timeout(15000);
      const seller = await session('temu', { signal, chromeApi: browser, keep: true, accountOnly: true, region: 'global', create: false })
        .catch(() => null);
      if (!seller) return viewOf(current, config);
      try {
        if (current.currentView?.menuShops?.length && shopKey(seller.name) === shopKey(current.currentView.shopName))
          return viewOf(current, config);
        if (boundedLabel(seller.name) && seller.name !== '当前登录的 Temu 店铺')
          await rememberActive(current, await sellerCurrent(current, seller, signal));
      } finally { await seller.release?.().catch(() => {}); }
      return result();
    }
    if (action === 'refresh' || action === 'logout') {
      requireTemu(input.platformId);
      const signal = AbortSignal.timeout(action === 'refresh' ? 160_000 : 30_000);
      try {
        await readSellerRights();
        let active = signedOut();
        // A reused tab can still show a previous login's header. If membership
        // cannot be verified, check once in a fresh home before deciding.
        for (const fresh of [false, true]) {
          const seller = action === 'refresh'
            ? await session('temu', { signal, chromeApi: browser, keep: true, accountOnly: true, fresh,
              waitForSellerRedirect: true, keepLoginTab: false, region: 'global' })
              .catch(error => { if (!usableLogin.has(error.code)) throw error; return null; })
            : await currentSeller(signal, browser);
          if (!seller) {
            active = signedOut();
            break;
          }
          try {
            if (!boundedLabel(seller.name) || seller.name === '当前登录的 Temu 店铺')
              throw accountError('unavailable', '暂时无法核实浏览器当前的 Temu 店铺。');
            if (action === 'logout') await signOut(browser, seller, signal);
            else active = await browserShop(current, seller, signal, checking);
          } finally { await seller.release?.().catch(() => {}); }
          if (!checking || active.status !== 'unknown' || !seller.tab) break;
        }
        if (action === 'refresh') await rememberActive(current, active, checking);
        else await save({ ...current, currentView: active, pendingId: '',
          selectedId: '', verifiedId: '', verifiedShop: '', selectionCleared: true }, true);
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
    if (action === 'set-shop-region') {
      requireTemu(input.platformId);
      if (current.pendingId || switching || !(validRegions.has(input.region) || input.region === 'inherit')) throw invalid();
      const view = viewOf(current, config);
      const visible = view.accounts.find(row => row.id === entry.id).shops;
      const name = shopKey(input.shopName);
      const matches = visible.filter(shop => shopKey(shop.shopName) === name);
      if (view.current.accountId === entry.id && shopKey(view.current.shopName) === name) {
        if (!matches.length) matches.push(view.current);
        else if (matches.length === 1 && !matches[0].shopId && view.current.shopId) matches[0] = view.current;
      }
      const target = input.shopId ? matches.find(shop => shop.shopId === input.shopId) : matches.length === 1 && matches[0];
      if (!name || !target || (!input.shopId && target.shopId)) throw invalid();
      const updated = withShopRegion(entry, target, input.region);
      if (updated.orderRegions.length > 100) throw invalid();
      await save({ ...current, accounts: current.accounts.map(row => row === entry ? updated : row) }, true);
      return result();
    }
    if (action === 'switch-shop') {
      requireTemu(input.platformId);
      const { accountId, shopName } = current.currentView || {};
      const menuNames = menuNamesOf(current.currentView);
      const target = shopKey(input.shopName);
      const fail = () => accountError('shop-switch', '店铺状态已变化，请刷新状态核对当前店铺。');
      if (entry.kind !== 'local' || current.pendingId || switching || entry.id !== current.verifiedId ||
          entry.id !== accountId || entry.id !== current.selectedId || !menuNames?.includes(target) ||
          target === shopName || input.fromShopName !== shopName || current.verifiedShop !== shopName) throw fail();
      await readSellerRights();
      const signal = AbortSignal.timeout(160_000);
      const options = { chromeApi: browser, keep: true, accountOnly: true, region: 'global', signal,
        waitForSellerRedirect: true, keepLoginTab: false };
      // check-shop may have verified a fresh home and closed it, leaving an
      // older goods tab showing the previous account. Only retry before a click.
      let seller;
      try {
        for (const fresh of [false, true]) {
          seller = await session('temu', { ...options, fresh });
          if (Number.isInteger(seller?.tab?.id) && shopKey(seller.name) === shopName) {
            const before = await readShopMembership(seller, signal);
            if (!current.currentView.shopId || current.currentView.shopId === before?.shopId) break;
          }
          if (fresh) throw fail();
          await seller?.release?.().catch(() => {});
          seller = null;
        }
        const tabId = seller.tab.id;
        // Never retry the click. Navigation can destroy the frame before its reply arrives.
        await save({ ...current, currentView: { status: 'unknown' } });
        const clicked = await readShopMenu(browser, seller, signal, target, menuNames).catch(() => undefined);
        if (clicked === null) throw fail();
        while (!signal.aborted) {
          await waitForTemu(signal, 400);
          const next = await session('temu', { ...options, create: false, preferredTabId: tabId }).catch(() => null);
          if (!next) continue;
          try {
            if (next.tab?.id !== tabId) throw fail();
            if (shopKey(next.name) === shopName) continue;
            if (shopKey(next.name) !== target) throw fail();
            const active = await sellerCurrent(current, next, signal);
            const nextNames = menuNamesOf(active);
            if (active.accountId !== entry.id || nextNames?.length !== menuNames.length ||
                !menuNames.every(n => nextNames.includes(n))) throw fail();
            await rememberActive(current, active);
            return result();
          } finally { await next.release?.().catch(() => {}); }
        }
        throw fail();
      } finally { await seller?.release?.().catch(() => {}); }
    }
    if (action === 'save') {
      if (!boundedLabel(input.label) || input.label.length > 64) throw invalid();
      if (input.region !== undefined && !validRegions.has(input.region)) throw invalid();
      const region = input.region !== undefined ? normalizeRegion(input.region) : normalizeRegion(entry?.region);
      const hasCredentialFields = [input.identifier, input.countryCode, input.password]
        .some(value => value !== undefined);
      if (entry) {
        if (hasCredentialFields) throw invalid();
        const updated = { ...entry, label: safeAccountLabel(input.label, entry.credential), region };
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
        label: safeAccountLabel(input.label, credential), region,
        ...(credential && { credential, countryCode: credential.countryCode, identifierMasked: maskPhone(credential.phone) }) };
      const linked = await matchManualShop(current, created).catch(() => null);
      if (linked) created.shops = linked.observedShops.map(shop => ({ ...shop,
        site: shop.shopId === current.currentView.shopId ? current.currentView.site :
          existing?.shops?.find(row => row.shopId === shop.shopId)?.site || '' }));
      await save({ ...current, accounts: existing ? current.accounts.map(row => row === existing ? created : row) : [...current.accounts, created],
        ...(credential && !current.selectedId && current.currentView?.status !== 'logged-in' &&
          { selectedId: created.id, selectionCleared: false }),
        ...(linked && { selectedId: created.id, verifiedId: created.id, selectionCleared: false,
          verifiedShop: current.currentView.shopName, currentView: linked }),
      }, true);
      return result();
    }
    if (action === 'delete') {
      await save(withoutAccount(current, input), true);
      await hideLinked(current, entry);
      return result();
    }
    if (action !== 'login') throw invalid();
    requireTemu(input.platformId);
    await readSellerRights(true);
    let suppliedCredential;
    try {
      if ([input.identifier, input.countryCode, input.password].some(value => value !== undefined)) {
        suppliedCredential = localCredential({ countryCode: input.countryCode, phone: input.identifier, password: input.password });
        if (entry.kind !== 'local' || entry.credential || maskPhone(suppliedCredential.phone) !== entry.identifierMasked ||
            (entry.countryCode && entry.countryCode !== suppliedCredential.countryCode) ||
            current.accounts.some(other => other.id !== entry.id && platformIdOf(other) === 'temu' &&
              other.credential?.phone === suppliedCredential.phone && other.credential.countryCode === suppliedCredential.countryCode))
          throw invalid();
      }
      await manager.manage({ type: 'pl.crossBorder.temu-login-switch', id: entry.id, useAccountCard: true }, config,
        suppliedCredential);
    } catch {
      throw accountError('credentials', '暂时无法读取该账号的登录资料。');
    }
    return result();
  }

  async function guardRegularLogin(entry) {
    const binding = (await storage.get(privateBindingKey))[privateBindingKey];
    if (binding && (binding.id === entry.id || entry.shops?.some(shop => shop.shopId && (shop.shopId === binding.shopId || binding.shopIds?.includes(shop.shopId)))))
      throw loginError('该账号已分配给隐身窗口，请在普通窗口选择其他账号。');
  }

  async function guardPrivateLogin(entry, signal) {
    if (switching) throw loginError('普通窗口正在切换账号，请稍后再试。');
    // A stale seller tab or saved selection does not prove who is currently logged in.
    const seller = await session('temu', { signal, chromeApi: api, keep: true, accountOnly: true,
      region: 'global', fresh: true, waitForSellerRedirect: true, keepLoginTab: false }).catch(error => {
      if (error.code !== 'hosted-login') throw error;
      return null;
    });
    if (!seller) return;
    try {
      const info = await readAccountShops(api, seller, signal);
      if (!info?.shopId) throw loginError('未能核实普通窗口的账号，已停止自动登录。');
      if (entry.shops.some(shop => shop.shopId === info.shopId || info.shops?.some(row => row.shopId === shop.shopId)))
        throw loginError('该账号正在普通窗口使用，请为隐身窗口选择其他账号。');
    } finally { await seller.release(); }
  }

  const manager = {
    // A private window shares the verified directory only. Its login must never
    // overwrite the regular selection, pending login, or verified shop.
    async privateAccount(config, scope, id, privateApi, check) {
      const current = await state(config, scope);
      if (current.owner !== await temuAccountOwner(config, scope)) throw storageError();
      const entry = current.accounts.find(row => row.id === id && platformIdOf(row) === 'temu');
      if (!entry?.shops?.some(shop => shop.shopId)) throw loginError('请先在工作台核实该账号的店铺。');
      const shops = entry.shops.map(({ shopId, shopName }) => ({ shopId, shopName }));
      async function checkAccount() {
        await check();
        const latest = await state(config, scope);
        const account = latest.accounts.find(row => row.id === id && platformIdOf(row) === 'temu');
        if (latest.owner !== current.owner || !account || latest.native?.seen && !latest.native.available)
          throw loginError('账号目录已变化，请重新连接隐身窗口。');
        for (const shop of shops) {
          if (!account.shops?.some(row => row.shopId === shop.shopId && row.shopName === shop.shopName))
            throw loginError('店铺已变化，请重新连接隐身窗口。');
          shop.orderRegion = shopRegion(account, shop.shopName, shop.shopId).orderRegion;
        }
        return account;
      }
      return {
        shops,
        async check() { await checkAccount(); },
        async login(source, signal, region = 'global') {
          if (!source?.incognito || source.windowId !== privateApi.privateWindowId ||
              !isTemuAuthentication(source.url, region)) throw loginError('请核对隐身窗口的官方登录页。');
          const selected = await checkAccount();
          await guardPrivateLogin(selected, signal);
          const value = await credentials(selected, config, signal);
          await check();
          return withTaskIndicator(privateApi, '登录隐身窗口 Temu', loginApi =>
            recoverFromSource(source, value, { api: loginApi, signal, region, targetPath: '/',
              approvedOfficialLogin: knownOfficialApproval(selected) }), signal);
        },
      };
    },
    async status(config) { return result(await state(config)); },
    managePlatformAccounts(action, payload, config, verifiedScope) {
      const label = { 'switch-shop': '切换 Temu 店铺', logout: '退出 Temu 登录',
        refresh: '刷新 Temu 店铺', 'check-shop': '核对 Temu 店铺', observe: '识别 Temu 店铺' }[action];
      return withTaskIndicator(api, label,
        browser => managePlatformAccounts(action, payload, config, verifiedScope, browser));
    },
    async manage(message, config, suppliedCredential) {
      const current = await state(config);
      if (current.native?.seen && !current.native.available) throw storageError();
      if (message.type === 'pl.crossBorder.temu-login-cancel') {
        switchAbort?.abort();
        await switching;
        await save({ ...await state(config), pendingId: '', verifiedId: '', verifiedShop: '', currentView: { status: 'unknown' },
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
        await hideLinked(current, current.accounts.find(entry => entry.id === message.id));
        const accounts = current.accounts.filter(entry => entry.id !== message.id);
        await save({ ...current, accounts, selectedId: message.id === current.selectedId ? '' : current.selectedId,
          verifiedId: message.id === current.verifiedId ? '' : current.verifiedId, message: '已移除登录选项' }, true);
        return result(await state(config));
      }
      if (message.type !== 'pl.crossBorder.temu-login-switch') throw Error('未知的 Temu 登录操作。');
      const entry = current.accounts.find(row => row.id === message.id && platformIdOf(row) === 'temu');
      if (!entry) throw Error('请先选择 Temu 账号。');
      await guardRegularLogin(entry);
      switchAbort = new AbortController();
      const signal = AbortSignal.any([switchAbort.signal, AbortSignal.timeout(300000)]);
      // Resolve the new account before signing out a working seller session.
      let credential;
      try { credential = suppliedCredential || localCredential(await credentials(entry, config, signal)); }
      catch (error) {
        if (!message.useAccountCard || entry.kind !== 'local' || entry.credential) throw error;
        credential = null;
      }
      const expectedShop = entry.selection?.linked ? entry.selection.label : current.verifiedId === entry.id ? current.verifiedShop : '';
      const switchingState = { ...current, selectedId: entry.id, pendingId: entry.id, selectionCleared: false,
        currentView: { status: 'signing-in' }, message: '正在核对 Chrome 中的 Temu 登录状态' };
      await save(switchingState);
      switching = withTaskIndicator(api, '登录 Temu', async loginApi => {
        let seller;
        let sourceTabId, sourceOwned;
        try { seller = await session('temu', { signal, chromeApi: loginApi, keep: true, region: 'global', closeAfterSignOut: true }); }
        catch (error) {
          if (!usableLogin.has(error.code)) throw error;
          sourceTabId = error.login?.tabId;
          sourceOwned = error.login?.owned === true;
        }
        if (seller) {
          try {
            const knownShop = expectedShop ||
              (!message.useAccountCard && entry.kind === 'platform' ? entry.selection.label : '');
            if (!suppliedCredential && knownShop && shopKey(seller.name) === shopKey(knownShop)) {
              const currentView = await sellerCurrent(current, seller, signal, entry);
              if (entry.selection?.linked && currentView.shopId !== entry.selection.mallId)
                throw loginError('当前登录店铺的编号与平台关联不符。');
              await updateLogin(current.owner, latest => ({ ...latest, verifiedId: entry.id, verifiedShop: seller.name, pendingId: '',
                currentView,
                message: '已复用当前登录 · ' + seller.name }), true);
              return;
            }
            await signOut(loginApi, seller, signal);
          } finally { await seller.release?.().catch(() => {}); }
        }
        await finishLogin(switchingState, entry, config, { signal, credential, sourceTabId, sourceOwned, expectedShop,
          switchingAccount: true, saveCredential: Boolean(suppliedCredential),
          reportProgress: ({ step, tabId }) => updateLogin(current.owner, latest => ({ ...latest, message: step,
            currentView: { status: step.startsWith('请在') ? 'requires-action' : 'signing-in', message: step, tabId },
          })),
        });
      }, signal).catch(async error => {
        const message = Object.hasOwn(officialLoginFailures, error?.code)
          ? officialLoginFailures[error.code] : 'Temu 登录尚未完成，请检查官方窗口后重试。';
        await updateLogin(current.owner, latest => ({ ...latest, pendingId: '',
          selectedId: latest.accounts.some(row => row.id === current.selectedId) ? current.selectedId : '',
          currentView: { status: 'unknown', message,
            popupHelp: ['temu-login-popup', 'temu-login-timeout', 'TimeoutError'].includes(error?.code) ||
              error?.name === 'TimeoutError' }, message }));
      }).finally(() => { switching = undefined; switchAbort = undefined; });
      return result(switchingState);
    },
    isSwitching: () => Boolean(switching),
    async operationRegion(config, shopName) {
      const current = await state(config);
      const entry = current.accounts.find(row => row.id === current.verifiedId && platformIdOf(row) === 'temu');
      if (!entry || switching || current.pendingId || current.selectedId !== entry.id ||
          !shopName || shopKey(current.verifiedShop) !== shopKey(shopName) ||
          (current.currentView && (current.currentView.accountId !== entry.id ||
            shopKey(current.currentView.shopName) !== shopKey(shopName)))) return null;
      return shopRegion(entry, shopName, current.currentView?.shopId).orderRegion;
    },
    async validateBotSession(config, { shopName, inventoryTab, signal } = {}) {
      const current = await state(config);
      if (current.pendingId || switching) throw loginError('Temu 账号切换尚未完成，请先核对官方登录窗口。');
      const entry = current.accounts.find(row => row.id === current.selectedId);
      const expected = entry?.kind === 'platform' ? entry.selection.label : current.verifiedId === entry?.id && current.verifiedShop;
      if (expected && shopName && shopKey(shopName) !== shopKey(expected)) {
        if (inventoryTab && entry.kind === 'local') {
          const active = await sellerCurrent(current, { name: shopName, tab: inventoryTab }, signal);
          if (active.accountId === entry.id) {
            await rememberActive(current, active);
            return;
          }
        }
        throw loginError('当前 Chrome 登录的店铺与选择的 Temu 账号不一致。');
      }
    },
    // Order grants are region-specific, independent of the shop's preferred
    // reporting region. Never change that preference or log out another account.
    async recoverForGrant(config, target, sourceTabId, signal) {
      const current = await state(config);
      const entry = current.accounts.find(row => row.id === target.accountId);
      if (!entry || !target.accountId || current.pendingId || switching || !validRegions.has(target.region) ||
          entry.id !== current.selectedId || entry.id !== current.verifiedId || platformIdOf(entry) !== 'temu' ||
          current.currentView?.shopId !== target.shopId || current.verifiedShop !== target.shopName)
        throw loginError('授权店铺未核实，已停止登录。');
      await guardRegularLogin(entry);
      const value = localCredential(await credentials(entry, config, signal));
      return openLogin(value, { signal, sourceTabId, region: target.region, regional: true,
        approvedOfficialLogin: knownOfficialApproval(entry) });
    },
    async recoverForBot(config, { signal, reportProgress, sourceTabId, savedAccountOnly = false, operationRegion, shopName } = {}) {
      const current = await state(config);
      if (current.native?.seen && !current.native.available) throw storageError();
      if (current.pendingId || switching) throw loginError('Temu 账号切换尚未完成，请先核对官方登录窗口。');
      const entry = current.accounts.find(row => row.id === current.selectedId);
      if (operationRegion !== undefined && (!validRegions.has(operationRegion) || !shopName ||
          !entry || entry.id !== current.verifiedId || shopKey(current.verifiedShop) !== shopKey(shopName) ||
          platformIdOf(entry) !== 'temu' || (operationRegion !== 'global' &&
            shopRegion(entry, shopName, current.currentView?.shopId).orderRegion !== operationRegion)))
        throw loginError('当前账号与任务店铺或区域不匹配，已停止登录。');
      if (!entry) return savedAccountOnly ? null : openLogin(null, { signal, reportProgress, sourceTabId });
      let credential;
      await guardRegularLogin(entry);
      try { credential = localCredential(await credentials(entry, config, signal)); }
      catch {
        signal?.throwIfAborted();
        if (savedAccountOnly) return null;
        // A manual login can restore the browser session without proving the saved account's identity.
        return openLogin(null, { signal, reportProgress, sourceTabId });
      }
      if (operationRegion !== undefined) {
        const latest = await state(config);
        if (switching || latest.pendingId || latest.selectedId !== entry.id || latest.verifiedId !== entry.id ||
            shopKey(latest.verifiedShop) !== shopKey(shopName)) throw loginError('店铺已切换，已停止登录。');
        return openLogin(credential, { signal, reportProgress, sourceTabId, region: operationRegion,
          regional: true, approvedOfficialLogin: knownOfficialApproval(entry) });
      }
      const expectedShop = entry.selection?.linked ? entry.selection.label : current.verifiedId === entry.id ? current.verifiedShop : '';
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
  if (location.href !== url ||
      !['https://agentseller.temu.com', 'https://agentseller-eu.temu.com', 'https://agentseller-us.temu.com'].includes(location.origin) ||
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
