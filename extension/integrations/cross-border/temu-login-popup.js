import { cdpAvailable, getCdp } from '../../lib/cdp.js';
import {
  TEMU_REGION_LABELS,
  TEMU_REGION_ORIGINS,
  hostedListUrl,
  inspectHostedSellerPage,
  temuRegionOrigin,
} from '../../flows/temu/hosted/sessions.js';
import { waitForTemu } from '../../flows/temu/workflow-tab.js';

const authPath = '/auth/authentication';
const popupOrigin = 'https://seller.kuajingmaihuo.com';
const popupPath = '/settle/seller-login';
const sellerHomes = new Set(['/', '/main', '/home', '/portal', '/portal/']);
const listPaths = new Set(['/goods/list', '/goods/list/', '/mmsos/orders.html', '/mmsos/order-list.html']);
const allowedSellerOrigins = new Set(Object.values(TEMU_REGION_ORIGINS));
const loginError = (code, message) => Object.assign(Error(message), { code: `temu-login-${code}` });
export const TEMU_LOGIN_AGREEMENT_REVISION = 'temu-seller-authorization-v1';

function routeOf(value, origin) {
  try {
    const url = new URL(value);
    return url.origin === origin && !url.username && !url.password ? url.pathname : '';
  } catch { return ''; }
}

function anySellerRouteOf(value) {
  try {
    const url = new URL(value);
    return allowedSellerOrigins.has(url.origin) && !url.username && !url.password ? { origin: url.origin, pathname: url.pathname } : null;
  } catch { return null; }
}

export function isTemuAuthentication(value, region) {
  return Object.hasOwn(TEMU_REGION_ORIGINS, region) && routeOf(value, temuRegionOrigin(region)) === authPath;
}

const isPopupUrl = url => routeOf(url, popupOrigin) === popupPath;

// Recheck the address in the top frame where each action executes.
function openSellerCenter(origin, path, expectedRegionLabel, locate = false) {
  if (location.origin !== origin || location.pathname !== path) return false;
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]'));
  const compact = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();

  // If the top-left Seller Central region dropdown doesn't match the target region, click its inner input to select.
  if (expectedRegionLabel) {
    const regionInput = [...document.querySelectorAll('input[data-testid="beast-core-select-htmlInput"], [data-testid="beast-core-select"] input')]
      .filter(visible)
      .find(el => /^(全球|美国|欧区|商家中心)$/u.test(String(el.value || '').normalize('NFKC').trim()));
    const currentRegionText = regionInput
      ? String(regionInput.value || '').normalize('NFKC').trim()
      : '';
    if (regionInput && currentRegionText !== expectedRegionLabel) {
      const openOption = [...document.querySelectorAll('ul[role="listbox"] li[role="option"], ul[class*="ST_dropdownPanel_"] li, [role="option"]')]
        .filter(visible)
        .find(el => compact(el) === expectedRegionLabel);
      if (openOption) {
        openOption.click();
        return 'region-switched';
      }
      regionInput.click();
      return 'region-opening';
    }
  }

  const activate = node => {
    if (!locate) {
      node.click();
      return true;
    }
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (!rect.width || !rect.height || !node.contains(document.elementFromPoint(x, y))) return false;
    return { x, y };
  };
  const exactGoto = [...document.querySelectorAll('div[class*="authentication_goto__"]')]
    .filter(button => visible(button) && /^商家中心\s*>?$/u.test(compact(button)));
  if (exactGoto.length === 1) return activate(exactGoto[0]);
  const suffixButtons = [...document.querySelectorAll('div[class*="authentication_regionSuffix__"] :is(a, button, div)')]
    .filter(button => visible(button) && /^商家中心\s*>?$/u.test(compact(button)));
  if (suffixButtons.length === 1) return activate(suffixButtons[0]);
  // Temu also ships a layout without the CSS module names. Never click the page heading.
  const links = [...document.querySelectorAll('a,button,[role="button"]')]
    .filter(el => visible(el) && /^商家中心\s*[>›〉]?$/u.test(compact(el)) &&
      /中国地区/u.test(compact(el.parentElement?.parentElement)));
  return links.length === 1 && activate(links[0]);
}

export async function operateSellerLogin(origin, path, action, countryCode, fields, automaticApprovalDeadline) {
  if (location.origin !== origin || location.pathname !== path) return { state: 'route' };
  const norm = value => String(value || '').normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff]/gu, '').trim();
  const label = node => norm(node?.innerText || node?.textContent);
  const visible = node => Boolean(node?.isConnected && node.getClientRects().length &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === 'visible');
  const usable = node => visible(node) && !node.disabled && !node.closest('[aria-disabled="true"]');
  const shown = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const one = nodes => nodes.length === 1 ? nodes[0] : null;
  const innermost = nodes => nodes.filter(node => !nodes.some(other => node !== other && node.contains(other)));
  const renderedBody = document.body?.innerText;
  const body = renderedBody ?? document.body?.textContent ?? '';
  const refusal = '账号异常,无法登录';
  if (body.includes('无法登录') && (
    renderedBody?.slice(-16_000).split('\n').some(line => norm(line) === refusal) ||
    [...document.querySelectorAll('div,p,span')].some(node => node.textContent.length <= 40 &&
      norm(node.innerText ?? node.textContent) === refusal && visible(node))
  )) return { state: 'rejected', reason: 'account-unavailable' };
  const verification = shown(document, 'iframe[src*="captcha" i],iframe[src*="verify" i],input[autocomplete="one-time-code"],input[name*="captcha" i],input[placeholder*="验证码"], [role="dialog"], [aria-modal="true"]').some(node =>
    node.matches('iframe,input') || /安全验证|完成验证|身份验证|拖动滑块|验证码|verify|captcha|verification/iu.test(label(node)));
  if (verification || /请完成(?:安全|身份|人机)?验证|拖动滑块|请进行安全验证|请输入(?:短信)?验证码|verify (?:that )?you are human|complete the security verification/iu.test(body))
    return { state: 'verification' };
  if (/登录环境异常|登录存在风险|当前操作存在风险|账号存在风险|安全风险|登录风险|suspicious sign.in|unusual login activity/iu.test(body))
    return { state: 'verification' };
  const errors = shown(document, '[role="alert"],[aria-live],[class*="error" i]');
  if (errors.some(node => /(?:密码|账号)(?:输入)?错误|账号或密码|登录失败|invalid credentials|incorrect password|incorrect account/iu.test(label(node).slice(0, 150))))
    return { state: 'rejected' };

  const inputs = [...document.querySelectorAll('input')].filter(node => usable(node) && !node.readOnly);
  const phone = one(inputs.filter(node => node.type !== 'password' &&
    (node.type === 'tel' || /手机|手机号|phone|mobile|\btel\b/iu.test([node.placeholder, node.autocomplete, node.getAttribute('aria-label')].join(' ')))));
  const password = one(inputs.filter(node => node.type === 'password'));

  // Detect SSO / region-switch agreement-only login screen (no password field, e.g. "确认授权并前往" or "授权登录").
  const loginLabels = new Set(['确认授权并前往', '确认并前往', '授权并前往', '授权登录', '登录', '立即登录', '确认登录']);
  const docSubmit = one(shown(document, 'button,[role="button"],input[type="submit"]').filter(node =>
    loginLabels.has(node.matches('input') ? norm(node.value) : label(node) || norm(node.getAttribute('aria-label')))))
    || one(innermost(shown(document, 'a,div[class*="btn" i],div[class*="button" i]').filter(node =>
      ['确认授权并前往', '确认并前往', '授权并前往'].includes(label(node)))));
  const ssoOnly = !phone && !password && Boolean(docSubmit);
  if (!ssoOnly && (!phone || !password)) return { state: 'loading' };

  let countryMatches = true;
  if (!ssoOnly) {
    const codeIn = value => norm(value).match(/(?:^|[^\d])\+\s*(86|852)(?!\d)/u)?.[1];
    const code = node => codeIn(label(node)) || codeIn(node.getAttribute('aria-label'));
    const expected = countryCode.slice(1);
    const regionOptions = 'ul[class*="ST_dropdownPanel_"] li[role="option"]';
    const controls = shown(document,
      '[class*="mobile-number-input_prefix__"] :is([data-testid="beast-core-select-header"],[class*="ST_head_"])');
    const prefix = one(controls.filter(control => !controls.some(other => other !== control && other.contains(control))));
    countryMatches = Boolean(prefix && code(prefix) === expected);
    if (action === 'open-region') {
      if (countryMatches) return { state: 'region-ready' };
      if (!usable(prefix)) return { state: 'region-unavailable' };
      prefix.click();
      return { state: 'region-open' };
    }
    if (action === 'pick-region') {
      if (countryMatches) return { state: 'region-ready' };
      const option = one(innermost(shown(document, regionOptions).filter(node =>
        usable(node) && label(node).length <= 45 && code(node) === expected)));
      if (!option) return { state: 'region-waiting' };
      option.click();
      return { state: 'region-picked' };
    }

    if (action === 'fill') {
      if (!countryMatches) return { state: 'region-unavailable' };
      const write = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      for (const [input, value] of [[phone, fields.phone], [password, fields.password]]) {
        input.focus();
        write.call(input, value);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      const filled = phone.isConnected && password.isConnected && phone.value === fields.phone && password.value === fields.password;
      return { state: filled ? 'filled' : 'fill-unconfirmed' };
    }
  } else if (action === 'open-region' || action === 'pick-region' || action === 'fill') {
    return { state: action === 'fill' ? 'filled' : 'region-ready', ssoOnly: true };
  }

  const form = (!ssoOnly && password?.form) || document;
  const agreementText = norm('您授权您的账号ID和店铺名称在卖家中心各板块共享，并已阅读并同意《账号使用须知》《隐私政策》');
  const matchesAgreement = text => norm(text).replace(/\s+/gu, '') === agreementText;
  const boxes = [...form.querySelectorAll('input[type="checkbox"]')];
  const labelsOf = box => [...new Set([...(box.labels || []), box.parentElement, box.parentElement?.parentElement])]
    .filter(visible);
  const statementOf = box => labelsOf(box).filter(node => matchesAgreement(label(node)));
  const agreement = one(boxes.filter(box => {
    return visible(box) && matchesAgreement(box.getAttribute('aria-label')) ||
      statementOf(box).length > 0;
  }));
  const statement = agreement && one(innermost(statementOf(agreement)));
  // These policy destinations open via click handlers, rather than exposing an href.
  const policyControls = statement && shown(statement, 'a,button,[role="button"],[role="link"],[data-tracking-id]');
  const expectedControls = [
    ['《账号使用须知》', '74lCpNsoqxETeslA'],
    ['《隐私政策》', 'yKWtdXqr4RaV5O_f'],
  ];
  const matchesApproval = Boolean(
    ssoOnly ||
    (policyControls && policyControls.length === expectedControls.length &&
      expectedControls.every(([text, trackingId], index) => {
        const control = policyControls[index];
        return usable(control) && label(control) === text &&
          control.getAttribute('data-tracking-id') === trackingId && !control.hasAttribute('href');
      })),
  );
  const agreementWords = /授权|同意|须知|隐私|条款|协议|consent|privacy|terms|agree/iu;
  const agreements = boxes.filter(box => (visible(box) && agreementWords.test(box.getAttribute('aria-label') || '')) ||
    labelsOf(box).some(node => label(node).length <= 340 && agreementWords.test(label(node)) &&
      !node.querySelector('input[type="password"],button[type="submit"],input[type="submit"]')));
  const agreed = agreements.every(box => box.checked && !box.indeterminate);
  const submit = ssoOnly ? docSubmit : one(shown(form, 'button,[role="button"],input[type="submit"]').filter(node =>
    loginLabels.has(node.matches('input') ? norm(node.value) : label(node) || norm(node.getAttribute('aria-label')))));
  const matchesFields = () => ssoOnly || Boolean(countryMatches && phone.form === password.form &&
    phone.value === fields?.phone && password.value === fields?.password);
  if (action === 'approve') {
    if (ssoOnly) {
      for (const box of agreements) {
        if (box.checked && !box.indeterminate) continue;
        const target = usable(box) ? box : one([...(box.labels || [])].filter(node => usable(node) && node.control === box)) || box.parentElement;
        target?.click?.();
      }
      return { state: agreements.every(box => box.checked && !box.indeterminate) ? 'agreement-checked' : 'agreement-review', ssoOnly: true };
    }
    if (!automaticApprovalDeadline || Date.now() >= automaticApprovalDeadline || !matchesApproval ||
        agreements.length !== 1 || agreements[0] !== agreement || !submit || label(submit) !== '授权登录')
      return { state: 'agreement-review' };
    if (agreed) return { state: 'agreement-checked' };
    const target = usable(agreement) ? agreement : one([...(agreement.labels || [])]
      .filter(node => usable(node) && node.control === agreement));
    if (!target || agreement.disabled || agreement.indeterminate || !matchesFields()) return { state: 'agreement-review' };
    target.click();
    return { state: agreement.checked && !agreement.indeterminate ? 'agreement-checked' : 'agreement-review' };
  }
  if (action === 'submit') {
    if (!agreed) return { state: 'agreement' };
    if (!ssoOnly && automaticApprovalDeadline && (Date.now() >= automaticApprovalDeadline || !matchesApproval))
      return { state: 'agreement-review' };
    if (!matchesFields() || !usable(submit))
      return { state: 'manual-submit' };
    submit.click();
    return { state: 'submitted' };
  }
  return { state: 'form', ssoOnly, countryMatches, agreed, hasAgreement: agreements.length > 0,
    matchesApproval, canSubmit: agreed && usable(submit) };
}

export async function recoverTemuSession(credential, {
  api = globalThis.chrome, region = 'global', targetPath = '/goods/list',
  signal, reportProgress, approvedOfficialLogin, onOfficialApproval, onCredentialLogin,
} = {}) {
  signal?.throwIfAborted();
  const origin = temuRegionOrigin(region);
  const startUrl = `${origin}${targetPath.startsWith('/') ? targetPath : '/goods/list'}`;
  const source = await api.tabs.create({ url: startUrl, active: credential == null });
  return loginTemuFromSource(source, credential, {
    api, region, targetPath, signal, reportProgress, approvedOfficialLogin, onOfficialApproval, onCredentialLogin,
  });
}

export async function loginTemuFromSource(source, credential, {
  api = globalThis.chrome, region = 'global', targetPath = '/goods/list',
  cdp = cdpAvailable(api?.debugger) ? getCdp() : null,
  signal, reportProgress, approvedOfficialLogin, onOfficialApproval, onCredentialLogin,
} = {}) {
  const manual = credential == null;
  const regional = targetPath === '/';
  const ssoSwitch = credential?.ssoOnly === true;
  const { countryCode = '+86', phone, password } = credential || {};
  if (!manual && !ssoSwitch && (!['+86', '+852'].includes(countryCode) || typeof phone !== 'string' || !/^\d{1,20}$/u.test(phone) ||
      typeof password !== 'string' || !password.length)) throw loginError('form', 'Temu 登录信息不完整，请重新保存。');
  if (!Number.isInteger(source?.id)) throw loginError('closed', '未能打开 Temu 登录原页。');
  const sellerOrigin = temuRegionOrigin(region);
  const regionLabel = TEMU_REGION_LABELS[region] || TEMU_REGION_LABELS.global;
  const listUrl = `${sellerOrigin}${targetPath.startsWith('/') ? targetPath : '/goods/list'}`;
  const fields = { phone, password };
  const events = api.webNavigation.onCreatedNavigationTarget;
  const popupIds = new Set();
  let watching = false;
  const observePopup = details => {
    if (watching && details.sourceTabId === source.id && details.sourceFrameId === 0 &&
        Number.isInteger(details.tabId) && (isPopupUrl(details.url) || details.url === 'about:blank'))
      popupIds.add(details.tabId);
  };
  const isSourcePopup = tab => Number.isInteger(tab?.id) && tab.id !== source.id && !tab.pendingUrl &&
    isPopupUrl(tab.url) && (tab.openerTabId === undefined || tab.openerTabId === source.id) &&
    Boolean(tab.incognito) === Boolean(source.incognito);
  const privatePopup = api.privateLoginPopup?.(source.id, popupIds, isSourcePopup);
  const popupFor = id => id !== source.id && privatePopup;
  const get = id => (popupFor(id) ? privatePopup.get(id) : api.tabs.get(id)).catch(() => null);
  const executeInDocument = async (id, func, args, documentId) => {
    signal?.throwIfAborted();
    const target = documentId ? { tabId: id, documentIds: [documentId] } : { tabId: id, frameIds: [0] };
    const options = { target, func, args };
    const [reply] = await (popupFor(id) ? privatePopup.execute(options) : api.scripting.executeScript(options)).catch(() => []);
    signal?.throwIfAborted();
    if (reply?.frameId === 0 && (!documentId || reply.documentId === documentId)) return reply;
  };
  const execute = async (...args) => (await executeInDocument(...args))?.result;
  const focus = async (tab, required = manual) => {
    signal?.throwIfAborted();
    if (!required) return;
    if (popupFor(tab.id)) return privatePopup.focus(tab.id);
    await api.tabs.update(tab.id, { active: true });
    await api.windows.update(tab.windowId, { focused: true });
  };
  let lastProgress;
  const progress = async (step, tabId) => {
    if (lastProgress === step) return;
    lastProgress = step;
    await reportProgress?.({ step, tabId });
  };
  const assist = async (step, tab) => {
    if (lastProgress === step) return;
    await focus(tab, true);
    await progress(step, tab.id);
  };
  // Let Temu open its own named window and keep the original opener. DOM
  // click() cannot supply transient user activation for a background task.
  const triggerSellerCenter = async (tab, origin) => {
    const args = [origin, authPath, regionLabel];
    if (!cdp) return execute(tab.id, openSellerCenter, args);
    const locate = [...args, true];
    const first = await executeInDocument(tab.id, openSellerCenter, locate);
    if (!first?.result || typeof first.result !== 'object') return first?.result;
    if (!first.documentId || popupIds.size) return false;
    // Activate only the verified authentication tab, never a normal catalog page.
    await focus(tab, true);
    if (popupIds.size) return false;
    const lease = await cdp.acquire(tab.id).catch(() => null);
    // DevTools or browser policy may disallow attachment. Some sessions can
    // still resume directly, or the user may already allow this site's popups.
    if (!lease) return popupIds.size ? false : execute(tab.id, openSellerCenter, args, first.documentId);
    try {
      // Chrome's debugger infobar animates the viewport. Wait before measuring
      // the hit target again, pinned to the same authentication document.
      await waitForTemu(signal, 350);
      if (popupIds.size) return false;
      const point = await execute(tab.id, openSellerCenter, locate, first.documentId);
      if (typeof point === 'string') return point;
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return false;
      const live = await get(tab.id);
      signal?.throwIfAborted();
      if (!live?.active || live.windowId !== tab.windowId || live.url !== tab.url || live.pendingUrl || popupIds.size)
        return false;
      const input = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
      await cdp.send(tab.id, 'Input.dispatchMouseEvent', { ...input, type: 'mousePressed', buttons: 1 });
      await cdp.send(tab.id, 'Input.dispatchMouseEvent', { ...input, type: 'mouseReleased', buttons: 0 });
      return true;
    } finally {
      lease.release();
    }
  };
  const sellerDeadline = Date.now() + 30_000;
  const deadline = Date.now() + 5 * 60_000;
  let attempts = 0;
  let popupReady = false;
  let loginPopup;
  let openDeadline = 0;
  let retryAt = 0;
  let returnedAt = 0;
  let movedFromHome = false;
  let formDocument;
  let countryAction = 'open-region';
  let fillAttempted = false;
  let filled = false;
  let submitted = false;
  let submittedSavedCredentials = false;
  let formDeadline = 0;
  let human = false;
  let automaticApprovalDocument;
  let requestedOfficialApproval;
  events.addListener(observePopup);
  try {
    const opening = await get(source.id);
    if (!opening) throw loginError('closed', 'Temu 登录原页已关闭。');
    const unexpected = [opening.url, opening.pendingUrl].some(url => {
      if (!url || url === 'about:blank') return false;
      const anyRoute = anySellerRouteOf(url);
      if (!anyRoute) return true;
      const path = anyRoute.pathname;
      return path !== authPath && !listPaths.has(path) && !sellerHomes.has(path);
    });
    if (regional && !isTemuAuthentication(opening.url, region))
      throw loginError('route', 'Temu 区域认证页已切换。');
    if (unexpected) throw loginError('route', 'Temu 登录原页离开了官方卖家中心。');
    // If the reused tab is on a different region's origin, navigate straight to the target region first.
    const openingSeller = anySellerRouteOf(opening.pendingUrl || opening.url);
    if (openingSeller && openingSeller.origin !== sellerOrigin) {
      await api.tabs.update(source.id, { url: listUrl });
    }
    await focus(opening);
    await progress(`打开 Temu 卖家中心登录页（${regionLabel}）`, source.id);
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const original = await get(source.id);
      if (!original) throw loginError('closed', 'Temu 登录原页已关闭。');
      if (!openDeadline && popupIds.size) openDeadline = Date.now() + 20_000;
      if (!original.pendingUrl && original.status !== 'loading') {
        const route = routeOf(original.url, sellerOrigin);
        const anyRoute = anySellerRouteOf(original.url);
        // Regional authentication can return directly to the homepage, orders or traffic.
        // The caller verifies the shop and resumes its own allowlisted URL, never redirectUrl.
        if (listPaths.has(route) || regional && (sellerHomes.has(route) ||
            ['/main/flux-analysis', '/activity/marketing-activity/log', '/mmsos/shipping-address.html',
              '/mmsos/shipping-templates.html'].includes(route))) {
          const view = await execute(original.id, inspectHostedSellerPage, regional
            ? ['temu', { identityOnly: true, preferSellerHeader: true, expectedUrl: original.url }] : ['temu']);
          const live = await get(original.id);
          if (view?.status === 'ready' && !live?.pendingUrl && live?.url === original.url) {
            await focus(live);
            if (submittedSavedCredentials) onCredentialLogin?.();
            // Temu normally closes its own popup. Never close a redirected or detached user tab.
            if (loginPopup) {
              const remaining = await get(loginPopup.id);
              if (isSourcePopup(remaining) && remaining.windowId === loginPopup.windowId &&
                  remaining.url === loginPopup.url && remaining.openerTabId === source.id)
                await (privatePopup ? privatePopup.close(remaining.id) : api.tabs.remove(remaining.id)).catch(() => {});
            }
            return live;
          }
        } else if (anyRoute?.pathname === authPath && !popupIds.size && attempts < 2 && Date.now() >= retryAt) {
          watching = true;
          if (attempts) await progress('正在重新打开 Temu 官方登录窗口', original.id);
          const result = !popupIds.size && await triggerSellerCenter(original, anyRoute.origin);
          if (result === true) {
            // Dispatch is not proof of a popup. Allow one retry only while the
            // auth page is idle and no child (including about:blank) was seen.
            attempts++;
            retryAt = Date.now() + 3_000;
            openDeadline ||= Date.now() + 20_000;
          } else if (anyRoute.origin !== sellerOrigin && !result) {
            const live = await get(original.id);
            signal?.throwIfAborted();
            if (live?.url === original.url && !live.pendingUrl && !popupIds.size)
              await api.tabs.update(original.id, { url: listUrl });
          }
        } else if (sellerHomes.has(route) && !movedFromHome) {
          signal?.throwIfAborted();
          await api.tabs.update(original.id, { url: listUrl });
          movedFromHome = true;
        } else if (!anyRoute && original.url && original.url !== 'about:blank') {
          throw loginError('route', 'Temu 登录原页离开了官方卖家中心。');
        }
      }
      if (!openDeadline) {
        if (Date.now() >= sellerDeadline) throw loginError('timeout', 'Temu 卖家中心登录入口尚未就绪。');
        await waitForTemu(signal, 250);
        continue;
      }
      const candidates = (await Promise.all([...popupIds].map(get))).filter(isSourcePopup);
      if (candidates.length > 1) throw loginError('popup', '无法唯一核对 Temu 官方登录窗口。');
      const [popup] = candidates;
      if (!popup) {
        if (attempts === 2 && retryAt && Date.now() >= retryAt && !popupIds.size && !original.pendingUrl &&
            anySellerRouteOf(original.url)?.pathname === authPath) {
          retryAt = 0;
          openDeadline = Date.now() + 60_000;
          await assist('登录窗口未打开，请点击页面中的「商家中心」继续登录', original);
        }
        if (!popupReady && Date.now() >= openDeadline) throw loginError('popup', '未找到来自 Temu 卖家中心的官方登录窗口。');
        if (popupReady) {
          returnedAt ||= Date.now();
          if (Date.now() - returnedAt >= 20_000) throw loginError('closed', '登录窗口已关闭或离开，卖家中心尚未恢复。');
        }
        await waitForTemu(signal, 250);
        continue;
      }
      returnedAt = 0;
      if (!popupReady) {
        loginPopup = popup;
        await focus(popup);
        popupReady = true;
        formDeadline = Date.now() + 20_000;
      }
      const perform = async (action, values, documentId, authorized = false) => {
        const live = await get(popup.id);
        if (!isSourcePopup(live) || live.windowId !== popup.windowId ||
            !popupIds.has(live.id)) return { state: 'route' };
        const reply = await executeInDocument(live.id, operateSellerLogin,
          [popupOrigin, popupPath, action, countryCode, values || null, authorized ? deadline : null], documentId);
        const result = reply?.result;
        if (result?.state === 'rejected') {
          const reason = result.reason === 'account-unavailable' ? '账号异常，无法登录' : 'Temu 未接受登录，请在官方窗口核对账户及密码。';
          throw loginError('rejected', reason);
        }
        return result && { ...result, documentId: reply.documentId };
      };
      const view = await perform('inspect');
      if (view?.state === 'verification') {
        human = true;
        await assist('请在 Temu 官方登录窗口完成验证', popup);
      } else if (manual) {
        await progress('请在 Temu 官方窗口完成登录', popup.id);
      } else if (ssoSwitch && view?.state === 'form' && !view.ssoOnly) {
        human = true;
        await assist('请在 Temu 官方窗口完成登录', popup);
      } else if (view?.state === 'form' && view.documentId) {
        if (formDocument !== view.documentId && !submitted) {
          formDocument = view.documentId;
          countryAction = 'open-region';
          fillAttempted = false;
          filled = false;
          formDeadline = Date.now() + 20_000;
        }
        if (human) formDeadline = Date.now() + 20_000;
        human = false;
        if (view.ssoOnly) {
          fillAttempted = true;
          filled = true;
        }
        if (!fillAttempted && view.countryMatches) {
          fillAttempted = true;
          filled = (await perform('fill', fields, view.documentId))?.state === 'filled';
        } else if (!fillAttempted && countryAction) {
          const result = await perform(countryAction, null, view.documentId);
          if (result?.state === 'region-open') countryAction = 'pick-region';
          if (result?.state === 'region-picked') countryAction = null;
        } else if (submitted) {
          await progress('正在等待 Temu 卖家中心恢复', popup.id);
        } else if (!filled) {
          await assist('请在 Temu 官方窗口核对表单并完成登录', popup);
        } else if (!view.agreed) {
          if ((view.ssoOnly || approvedOfficialLogin !== false) && view.matchesApproval && !automaticApprovalDocument) {
            automaticApprovalDocument = view.documentId;
            const result = await perform('approve', fields, view.documentId, true);
            if (result?.state === 'agreement-review')
              await assist('请在 Temu 官方窗口完成页面提示', popup);
          } else {
            if (view.matchesApproval) requestedOfficialApproval = view.documentId;
            await assist('请在 Temu 官方窗口完成页面提示', popup);
          }
        } else if (!view.ssoOnly && automaticApprovalDocument && view.hasAgreement &&
            (automaticApprovalDocument !== view.documentId || !view.matchesApproval)) {
          await assist('请在 Temu 官方窗口完成页面提示', popup);
        } else if (view.canSubmit) {
          const reusedApproval = automaticApprovalDocument === view.documentId && view.hasAgreement;
          const result = await perform('submit', fields, view.documentId, reusedApproval);
          // An interrupted script may already have clicked before the popup navigated.
          submitted = !result || result.state === 'submitted';
          submittedSavedCredentials ||= result?.state === 'submitted';
          if (result?.state === 'submitted' &&
              (requestedOfficialApproval === view.documentId || automaticApprovalDocument === view.documentId) &&
              view.matchesApproval)
            onOfficialApproval?.();
          if (result?.state === 'manual-submit') filled = false;
          if (result?.state === 'agreement-review') await assist('请在 Temu 官方窗口完成页面提示', popup);
        } else {
          await assist('请在 Temu 官方窗口点击登录', popup);
        }
      }
      if (!manual && !human && !fillAttempted && Date.now() >= formDeadline && view?.state !== 'verification')
        throw loginError('form', '未能核对 Temu 手机号区号或登录表单，请在官方窗口完成登录。');
      await waitForTemu(signal, 250);
    }
    throw loginError('timeout', '等待 Temu 登录超时，请在官方窗口完成登录后重试。');
  } finally {
    events.removeListener(observePopup);
  }
}
