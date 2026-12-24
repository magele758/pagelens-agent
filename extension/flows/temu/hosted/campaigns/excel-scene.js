import { cdpAvailable, getCdp } from '../../../../lib/cdp.js';

export function operateTemuOfficialScene({ expectedUrl, expectedAccount, siteName, action, expectedScene, expectedScenes,
  activityTypes = ['官方大促'], activitySites, activeOn } = {}) {
  const review = reason => ({ ok: false, reason });
  const scope = /^https:\/\/agentseller\.temu\.com\/activity\/marketing-activity\/?(?:\?[^#]*)?$/u;
  if (window.top !== window || location.href !== expectedUrl || !scope.test(location.href))
    return review('Temu 营销活动页面已变化。');
  const allowedTypes = ['清仓甩卖', '限时秒杀', '官方大促'];
  const normalizedSite = value => typeof value === 'string' && value.length <= 64 && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value.normalize('NFKC').trim().replace(/站点?$/u, '').trim() : '';
  const requested = activitySites === undefined && Array.isArray(activityTypes)
    ? activityTypes.map(type => ({ type, siteName })) : activitySites;
  if (!Array.isArray(requested) || !requested.length || requested.length > 90 ||
      requested.some(pair => !allowedTypes.includes(pair?.type) || !normalizedSite(pair.siteName)))
    return review('长期活动场次范围无法核实。');
  const pairs = requested.map(pair => ({ type: pair.type, site: normalizedSite(pair.siteName) }));
  if (new Set(pairs.map(pair => JSON.stringify([pair.type, pair.site]))).size !== pairs.length)
    return review('长期活动场次范围包含重复的活动和站点。');

  const text = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const rendered = node => node.isConnected && node.getClientRects().length > 0 &&
    !node.closest('[hidden]') && getComputedStyle(node).visibility !== 'hidden';
  const visible = node => rendered(node) && !node.closest('[aria-hidden=true],[inert]');
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const unique = values => values.length === 1 ? values[0] : null;
  const minimal = nodes => nodes.filter(node => !nodes.some(other => other !== node && node.contains(other)));
  const exact = (root, label, selector = 'button,[role=button],a') => exactAny(root, value => value === label, selector);
  const exactAny = (root, matches, selector) => unique(minimal(all(selector, root).filter(node => matches(text(node)))));
  const safelyClick = button => {
    if (!button || button.disabled || button.closest('[disabled],[aria-disabled=true]') ||
        button.matches('[type=submit],[type=reset]') || button.form && button.tagName === 'BUTTON' && button.type !== 'button')
      return review('未能唯一核实场次选择控件。');
    button.click();
    return { ok: true };
  };
  const identities = new Set(all('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
    .map(text).filter(Boolean));
  if (!expectedAccount || identities.size !== 1 || !identities.has(expectedAccount.normalize('NFKC').trim()))
    return review('当前 Temu 店铺与活动任务不一致。');
  // The child dialog can be a sibling portal of the outer drawer.
  const heading = exact(document, '选择需要报名的活动场次', 'h1,h2,h3,span,div,p');
  let modal;
  for (let node = heading?.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
    if (exact(node, '快速选择') && exact(node, '确认') && exact(node, '取消')) { modal = node; break; }
  }
  const drawerSelector = '[role=dialog],[aria-modal=true],[data-testid=beast-core-drawer],[class*="DRW_content_"]';
  const inPanel = modal ? rendered : visible;
  const panel = unique(minimal([...document.querySelectorAll(drawerSelector)].filter(node =>
    inPanel(node) && text(node).includes('下载导入模板') && text(node).includes('导入报名文件') &&
    [...node.querySelectorAll('button,[role=button]')].some(control => inPanel(control) && text(control) === '开始导入'))));
  if (!panel || ![...panel.querySelectorAll('a')].some(node => inPanel(node) &&
    /^报名商品信息(?:\s*\(\d+\))?\.xlsx$/iu.test(text(node)))) return review('未能核实已暂存报名文件的抽屉。');
  if (!modal) {
    if (action === 'open') return safelyClick(exact(panel, '选择场次'));
    if (action === 'readback' &&
        (Array.isArray(expectedScenes) && expectedScenes.length === pairs.length || pairs.length === 1 && expectedScene)) {
      const label = exactAny(panel, value => /^\*?\s*已选场次$/u.test(value), 'label,span,div,p');
      for (let group = label?.parentElement, depth = 0; group && group !== panel && depth < 4;
        group = group.parentElement, depth++) {
        if (text(group).length > 90 || text(group).includes('开始导入')) break;
        const counts = [...new Set(all('span,div,p', group).map(text).filter(value => /^\d+$/u.test(value)))];
        if (counts.length === 1 && Number(counts[0]) === pairs.length)
          return { ok: true, selectedCount: pairs.length };
      }
    }
    return review('活动场次选择尚未回显。');
  }

  const selectedLabel = exactAny(modal, label => /^已选择\s*\(\d+\)$/u.test(label), 'span,div,p,h3');
  const selectedCount = Number(text(selectedLabel).match(/\d+/u)?.[0]);
  const dates = /^(.+?)-(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})/u;
  const beastCheckbox = 'label[data-testid=beast-core-checkbox][data-checked]';
  const controls = 'input[type=checkbox],[role=checkbox]';
  const rows = all('tr,[role=row]', modal).map(row => {
    const cells = all('td,[role=cell],[role=gridcell]', row);
    const [type, dateLabel, status] = cells.slice(-3).map(text);
    const date = dates.exec(dateLabel || '');
    const region = normalizedSite(date?.[1]);
    const beast = all(beastCheckbox, row);
    const mark = unique(minimal(beast.length ? beast : all(controls, row)));
    return { type, status, region, mark, scene: date?.[0], starts: date?.[2], ends: date?.[3] };
  });
  const targets = pairs.map(pair => {
    const available = rows.filter(row => row.type === pair.type && row.region === pair.site && row.scene &&
      row.mark && !row.mark.disabled && !row.mark.closest('[disabled],[aria-disabled=true]') &&
      !row.mark.querySelector('input[type=checkbox]:disabled'));
    const current = available.filter(row => row.status === '进行中');
    if (current.length || !activitySites || !/^\d{4}-\d{2}-\d{2}$/u.test(activeOn || '')) return unique(current);
    const future = available.filter(row => row.status === '未开始' && row.starts > activeOn && row.ends >= row.starts)
      .sort((a, b) => a.starts.localeCompare(b.starts));
    return unique(future.filter(row => row.starts === future[0]?.starts));
  });
  if (targets.some(target => !target)) {
    const missing = pairs.filter((_pair, index) => !targets[index]).map(pair => `${pair.type}·${pair.site}`);
    return review(`未核实可选择的长期活动场次（${missing.join('、')}）。`);
  }
  const checked = ({ mark }) => mark.checked === true || mark.getAttribute('aria-checked') === 'true' ||
    mark.getAttribute('data-checked') === 'true' || mark.querySelector('input[type=checkbox]')?.checked;
  const checkedTargets = targets.filter(checked);
  const scenes = targets.map(target => `${target.type}|${target.scene}`);
  if (action === 'select' && selectedCount === checkedTargets.length) {
    const next = targets.find(target => !checked(target));
    if (!next) return { ok: true, scene: targets[0].scene, scenes };
    const result = safelyClick(next.mark);
    if (!result.ok) return result;
    return targets.length === 1 ? { ok: true, scene: next.scene, scenes } : review('正在逐项核对长期活动场次。');
  }
  const sameScenes = Array.isArray(expectedScenes) ? expectedScenes.length === scenes.length &&
    scenes.every((scene, index) => scene === expectedScenes[index]) : targets.length === 1 && expectedScene === targets[0].scene;
  if (action === 'confirm' && sameScenes && checkedTargets.length === targets.length && selectedCount === targets.length)
    return safelyClick(exact(modal, '确认'));
  return review('自动报名场次的选择数量或状态无法核对。');
}

export async function prepareTemuOfficialScene({ api = globalThis.chrome, tabId, platform, shopName, siteName, signal,
  activityTypes, activitySites, activeOn }) {
  if (platform !== 'temu' || !shopName || (!siteName && activitySites === undefined) ||
      (activitySites !== undefined && (!Array.isArray(activitySites) || !activitySites.length || activitySites.length > 90)))
    return { ok: false, selectedCount: 0 };
  const { url: expectedUrl } = await api.tabs.get(tabId);
  const execute = async (action, expected) => {
    signal?.throwIfAborted();
    const [outcome] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] },
      func: operateTemuOfficialScene, args: [{ expectedUrl, expectedAccount: shopName, siteName, action,
        expectedScene: expected?.scene, expectedScenes: expected?.scenes, activityTypes, activitySites, activeOn }] });
    return outcome?.frameId === 0 && outcome.result;
  };
  const waitFor = async (action, scene) => {
    const attempts = action === 'select' && activitySites ? activitySites.length + 20 : 20;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const result = await execute(action, scene);
      if (result?.ok) return result;
      if (attempt === attempts - 1) return result;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  };
  const opened = await execute('open');
  if (!opened?.ok) return { ok: false, selectedCount: 0, reason: opened?.reason };
  const selection = await waitFor('select');
  if (!selection?.ok) return { ok: false, selectedCount: 0, reason: selection?.reason };
  const confirmed = await waitFor('confirm', selection);
  if (!confirmed?.ok) return { ok: false, selectedCount: 0, reason: confirmed?.reason };
  const readback = await waitFor('readback', selection);
  return readback?.ok ? { ...readback, scene: selection.scene, ...(activitySites && { scenes: selection.scenes }) }
    : { ok: false, selectedCount: 0, reason: readback?.reason };
}

export function operateTemuImportPreview({ expectedUrl, expectedAccount, fileName, sessionCount, expectedRows,
  action, operationId, point, requireStaged = false }) {
  const failure = (reason, status = 'blocked') => ({ ok: false, reason, status });
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (window.top !== window || location.href !== expectedUrl || location.origin !== 'https://agentseller.temu.com' ||
      !/^\/activity\/marketing-activity\/?$/u.test(location.pathname) || !count(sessionCount) || !count(expectedRows) ||
      !expectedRows || typeof expectedAccount !== 'string' || !expectedAccount.trim() ||
      !/^报名商品信息(?:\s*\(\d+\))?\.xlsx$/iu.test(fileName)) return failure('活动文件或页面范围无法核实。');
  const text = node => String(node?.innerText ?? node?.textContent ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const rendered = node => node.isConnected && node.getClientRects().length > 0 && !node.closest('[hidden]') &&
    getComputedStyle(node).visibility !== 'hidden';
  const visible = node => rendered(node) && !node.closest('[aria-hidden=true],[inert]');
  const all = (scope, selector) => [...scope.querySelectorAll(selector)].filter(visible);
  const matches = (scope, selector, label) => all(scope, selector).filter(node => text(node) === label);
  const stateKey = Symbol.for('pagelens.temu.campaign.import-click.v1');
  const state = window[stateKey];
  const sameOperation = state && state.operationId === operationId && state.fileName === fileName &&
    state.sessionCount === sessionCount && state.expectedRows === expectedRows;
  const accountNodes = [...document.querySelectorAll('[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')];
  const visibleAccounts = accountNodes.filter(visible);
  // Temu can make the rest of the page inert while its receipt overlay is open.
  const account = new Set((['read', 'submit', 'receipt'].includes(action) && sameOperation && !visibleAccounts.length ? accountNodes.filter(rendered) : visibleAccounts)
    .map(text).filter(Boolean));
  if (account.size !== 1 || !account.has(expectedAccount.normalize('NFKC').trim())) return failure('当前店铺与活动文件不一致。');
  const drawerSelector = '[role=dialog],[aria-modal=true],[data-testid=beast-core-drawer],[class*="DRW_content_"]';
  const toastSelector = '[role=alert],[data-testid*="toast" i],[class*="Toast_content"],[class*="MSG_"],[class*="notification" i]';
  const busySelector = '[aria-busy="true"],[role=progressbar],[data-testid*="loading" i],[class*="SPN_spinning_"]';
  const acceptedPattern = /导入(?:成功|失败|结果|预览).*?([\d,]+)\s*(?:条\s*)?校验成功\s*([\d,]+)\s*(?:条\s*)?校验失败/u;
  const explicitFailure = /^(?:报名文件.{0,15}(?:上传失败|错误|过大|未上传|不符)|(?:导入|上传|校验)(?:失败|出错)|请选择.{0,8}场次|请(?:先)?上传.{0,12}文件|(?:文件|表格|Excel).{0,24}(?:不支持|格式错误|格式不正确|校验失败|过大|超出|超过)|(?:网络|系统|服务)(?:异常|繁忙|错误))/iu;
  const alerts = () => [...new Set(all(document, toastSelector).map(text)
    .filter(message => message.length > 0 && message.length <= 180 && (explicitFailure.test(message) || /(?:HTTP(?:状态码)?\s*413\b|413\s+(?:Payload|Request Entity|Content) Too Large|文件.{0,16}(?:不能超过|限制为|仅支持|不得超过))/iu.test(message))))];
  const final = matches(document, 'button,[role=button]', '确认并报名活动');
  const dialogs = all(document, drawerSelector);
  const receipt = new Map();
  function readCounts(dialog) {
    const result = text(dialog);
    const summary = result.match(acceptedPattern);
    if (!summary || result.includes('下载导入模板')) return false;
    const amounts = summary.slice(1).map(value => Number(value.replaceAll(',', '')));
    if (!amounts.every(count)) return false;
    receipt.set(amounts.join(','), amounts);
    return true;
  }
  for (const dialog of dialogs) readCounts(dialog);
  // The native receipt is sometimes rendered by a portal without a dialog role.
  // Use its exact final-action label as a read-only anchor, or its exact heading
  // when every row was rejected and the action is absent.
  function readAncestors(anchor) {
    for (let node = anchor; node && node !== document.body; node = node.parentElement) {
      if (!visible(node) || text(node).includes('下载导入模板')) break;
      if (readCounts(node)) return;
    }
  }
  for (const button of final) readAncestors(button);
  if (action === 'submit' || action === 'receipt') {
    if (!sameOperation) return failure('活动导入页面已变化。');
    const messages = () => [...new Set([...dialogs, ...all(document, toastSelector)].map(text)
      .filter(value => value.length <= 240 && /^(?:活动)?报名(?:成功|已提交|提交成功|失败)|^已成功报名|^提交报名成功/u.test(value)))];
    if (action === 'receipt') {
      if (!state.confirmSent) return failure('尚未提交报名。');
      const fresh = messages().filter(value => !state.beforeConfirm.includes(value));
      if (fresh.length === 1 && !/失败|部分|未成功|异常|错误/u.test(fresh[0]) && !final.length)
        return { ok: true, submitted: true, accepted: expectedRows };
      return failure('等待 Temu 报名回执。', fresh.length ? 'uncertain' : 'processing');
    }
    const [button] = final;
    if (state.confirmSent || !state.validatedButton || state.validatedButton !== button || final.length !== 1 ||
        receipt.size !== 1 || !receipt.has(expectedRows + ',0') || !state.receiptRoot?.contains(button) ||
        text(state.receiptRoot) !== state.receiptText || button.matches(':disabled,[disabled],[aria-disabled=true]') ||
        button.closest('[aria-disabled=true]') || all(state.receiptRoot, busySelector).length)
      return failure('报名预览已变化或确认按钮不可用，未重复提交。');
    state.beforeConfirm = messages();
    state.confirmSent = true;
    state.disarm?.();
    button.click();
    return { ok: true, clicked: true };
  }
  if (action === 'read' && !receipt.size) {
    const receiptHeadings = [...document.querySelectorAll('h1,h2,h3,h4,header,span,p,div')].filter(node => {
      const value = node.textContent.trim();
      return value.length <= 160 && /^导入(?:成功|失败|结果|预览)/u.test(value) && visible(node);
    });
    for (const heading of receiptHeadings) readAncestors(heading);
  }
  if (action === 'read') {
    if (!sameOperation) return failure('未核实本轮已触发的导入。');
    if (receipt.size > 1) return failure('页面出现多份导入结果，无法核对本轮报价。');
    if (receipt.size === 1) {
      const [[accepted, rejected]] = [...receipt.values()];
      if (accepted !== expectedRows || rejected !== 0)
        return { ...failure('Temu 导入预览有未通过或数量不一致的报价。', 'rejected'), accepted, rejected, submitted: false };
      if (final.length === 1) {
        for (let root = final[0].parentElement; root && root !== document.body; root = root.parentElement) {
          if (!acceptedPattern.test(text(root)) || text(root).includes('下载导入模板')) continue;
          state.validatedButton = final[0];
          state.receiptRoot = root;
          state.receiptText = text(root);
          break;
        }
        return { ok: true, accepted, rejected, submitted: false };
      }
      return failure('Temu 已返回校验数量，报名预览仍未完整显示。', 'processing');
    }
    const warning = alerts().find(message => !state.alerts.includes(message));
    if (warning) return { ...failure('Temu 未通过导入。' + warning, 'rejected'),
      ...(!final.length && !all(document,busySelector).length && { terminalFileError:warning }) };
    const failures = dialogs.filter(dialog => !text(dialog).includes('下载导入模板') &&
      /^(?:导入失败|校验失败|报名文件导入失败)/u.test(text(dialog).slice(0,80)));
    if (failures.length) return { ...failure('Temu 显示导入失败，未返回可核对的校验数量。', 'rejected'),
      ...(failures.length === 1 && !final.length && !all(document,busySelector).length &&
          text(failures[0]).length <= 200 && { terminalFileError:text(failures[0]) }) };
    const processing = dialogs.some(dialog => /(?:导入中|正在导入|校验中|正在校验|正在解析报名文件)/u.test(text(dialog))) ||
      [...state.panel.querySelectorAll(busySelector)].some(visible);
    return failure(processing ? 'Temu 正在导入并校验报名文件。' : '已触发开始导入，Temu 尚未返回校验结果。', 'processing');
  }
  if (action === 'release-before-input') {
    if (!sameOperation || state.inputObserved !== false || !state.guardActive || typeof state.disarm !== 'function' || final.length || receipt.size)
      return failure('已检测到输入或回执，继续等待本轮校验。', 'uncertain');
    state.disarm();
    delete window[stateKey];
    return {ok:true};
  }
  if (!['target', 'arm', 'open'].includes(action) || final.length || receipt.size || state)
    return failure('活动导入预览已经打开或开始处理。');
  const entries = matches(document, 'button,[role=button]', '开始导入');
  if (entries.length !== 1) return failure('无法唯一定位活动导入预览入口。');
  const [entry] = entries;
  const ownDrawers = dialogs.filter(panel => panel.contains(entry) && text(panel).includes('下载导入模板') &&
    text(panel).includes('导入报名文件') && matches(panel, 'a', fileName.normalize('NFKC')).length === 1);
  const panels = ownDrawers.filter(panel => !ownDrawers.some(inner => panel !== inner && panel.contains(inner)));
  if (panels.length !== 1) return failure('导入前无法核对本轮报名文件。');
  const [panel] = panels;
  if (requireStaged) {
    const proof = window[Symbol.for('pagelens.temu.campaign.staged-import.v1')];
    if (proof?.fileName !== fileName || proof.expectedUrl !== expectedUrl || proof.expectedAccount !== expectedAccount ||
        !panel.contains(proof.uploadArea) || matches(proof.uploadArea, 'a', fileName.normalize('NFKC')).length !== 1)
      return failure('报名文件已变化，无法核对本轮暂存的文件。');
    const fileInputs = [...proof.uploadArea.querySelectorAll('input[type=file]')];
    if (proof.file && fileInputs.some(input => input.files?.length && input.files[0] !== proof.file))
      return failure('报名文件已被替换，无法核对本轮暂存的文件。');
    if (all(proof.uploadArea, busySelector).length) return failure('报名文件仍在上传。', 'waiting');
  }
  const labels = all(panel, 'span,div,label,p').filter(node => /^\*?\s*已选场次$/u.test(text(node)) &&
    ![...node.children].some(child => text(child) === text(node)));
  let selection = false;
  for (let group = labels.length === 1 ? labels[0].parentElement : null, depth = 0;
    group && group !== panel && depth < 4; group = group.parentElement, depth++) {
    if (text(group).length > 90 || text(group).includes('开始导入')) break;
    const numbers = new Set(all(group, 'span,div,p').map(text).filter(value => /^\d+$/u.test(value)));
    if (numbers.size === 1 && numbers.has(String(sessionCount))) { selection = true; break; }
  }
  if (sessionCount ? !selection : labels.length > 0) return failure('导入前无法核对已选场次。');
  if (entry.matches('[type=submit],[type=reset]') || entry.form && entry.tagName === 'BUTTON' && entry.type !== 'button')
    return failure('导入控件与预览操作不一致。');
  if (entry.disabled || entry.closest('[disabled],[aria-disabled=true]') || entry.matches(busySelector) || all(entry, busySelector).length)
    return failure('Temu 开始导入按钮仍未就绪。', 'waiting');
  const ownsPoint = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 &&
    x < window.innerWidth && y < window.innerHeight && entry.contains(document.elementFromPoint(x, y));
  if (action === 'target') {
    entry.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const bounds = entry.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2;
    if (!ownsPoint(x, y)) return failure('开始导入按钮被遮挡或还没有出现在视窗内。', 'waiting');
    return { ok: true, x, y };
  }
  let releaseGuard;
  if (action === 'arm') {
    if (!ownsPoint(point?.x, point?.y)) return failure('开始导入按钮位置已变化。', 'waiting');
    // Temu can replace its drawer between CDP's target check and its trusted pointer click.
    // Suppress the gesture if it lands anywhere except the exact Start Import button we armed.
    const eventNames = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    const disarm = () => {
      if (window[stateKey]?.operationId === operationId) window[stateKey].guardActive = false;
      for (const name of eventNames) window.removeEventListener(name, guard, true);
      window.clearTimeout(timer);
    };
    const guard = event => {
      if (window[stateKey]?.operationId === operationId) window[stateKey].inputObserved = true;
      if (!entry.isConnected || !panel.contains(entry) || text(entry) !== '开始导入' ||
          !entry.contains(event.target) || location.href !== expectedUrl) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      if (event.type === 'click') disarm();
    };
    const timer = window.setTimeout(disarm, 3000);
    releaseGuard = disarm;
    for (const name of eventNames) window.addEventListener(name, guard, true);
  }
  window[stateKey] = { operationId, fileName, sessionCount, expectedRows, panel, alerts: alerts(),
    ...(releaseGuard && {inputObserved:false, guardActive:true, disarm:releaseGuard}) };
  if (action === 'open') entry.click();
  return { ok: true };
}

const importActivationLocks = new WeakMap();

// CDP sends trusted coordinates. Reserve focus only until the native Start Import click finishes.
async function activateAndOpenImport(api, tabId, open, signal) {
  const previous = importActivationLocks.get(api) || Promise.resolve();
  let release;
  const next = new Promise(resolve => { release = resolve; });
  importActivationLocks.set(api, next);
  try {
    await previous;
    signal?.throwIfAborted();
    await api.tabs.update(tabId, { active: true });
    return await open();
  } finally {
    release();
    if (importActivationLocks.get(api) === next) importActivationLocks.delete(api);
  }
}

export async function previewTemuEnrollmentImport({ api = globalThis.chrome, tabId, expectedUrl, expectedAccount,
  fileName, sessionCount, expectedRows, signal, onValidated, expectedDocumentId, exclusiveActivation = false, cdp = api === globalThis.chrome && cdpAvailable() ? getCdp() : null }) {
  const operationId = crypto.randomUUID();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let documentId = expectedDocumentId;
  let usingNativeClick = false;
  const pageChanged = () => ({ ok: false, status: 'blocked', reason: 'Temu 活动报名页面已变化。' });
  async function execute(action, point, activeSignal = signal) {
    activeSignal?.throwIfAborted();
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
    const [result] = await api.scripting.executeScript({ target, func: operateTemuImportPreview,
      args: [{ expectedUrl, expectedAccount, fileName, sessionCount, expectedRows, action, operationId, point, requireStaged: true }] });
    if (result?.frameId !== 0 || (documentId && result.documentId !== documentId)) return pageChanged();
    documentId ||= result.documentId;
    return result.result || pageChanged();
  }
  let focusRetries = 0;
  async function currentTab() {
    const tab = await api.tabs.get(tabId);
    if (tab?.url !== expectedUrl || tab.pendingUrl || cdp?.pendingDialog?.(tabId)) return 'changed';
    return tab.active === false ? 'inactive' : 'active';
  }
  async function restoreFocus() {
    if (!exclusiveActivation || usingNativeClick || focusRetries >= 2) return false;
    focusRetries++;
    await api.tabs.update(tabId, {active:true});
    return (await currentTab()) === 'active';
  }
  async function open() {
    if (!cdp) return execute('open');
    const alreadyAttached = cdp.isAttached(tabId);
    try {
      const initialState = await currentTab();
      if (initialState !== 'active' && (initialState !== 'inactive' || !await restoreFocus())) return pageChanged();
      await cdp.ensure(tabId);
      for (let attempt = 0; attempt < 20; attempt++) {
        const point = await execute('target');
        if (!point.ok) {
          if (point.status !== 'waiting' || attempt === 19) return point;
          await wait(250);
          continue;
        }
        const { x, y } = point;
        await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
        const armed = await execute('arm', { x, y });
        if (!armed.ok) {
          if (armed.status !== 'waiting' || attempt === 19) return armed;
          await wait(250);
          continue;
        }
        const beforePress = await currentTab();
        if (beforePress !== 'active') {
          if (beforePress !== 'inactive') return pageChanged();
          // No native press was sent. Disarm only this gesture in the pinned document.
          // If a person already pressed here, the existing operation becomes observation-only.
          const released = await execute('release-before-input');
          if (!released.ok) return {ok:true,clickUncertain:true};
          if (!await restoreFocus()) return {ok:false,status:'blocked',reason:'按下开始导入前标签页失去焦点，报名文件仍在原页。',beforeInput:true};
          continue;
        }
        signal?.throwIfAborted();
        usingNativeClick = true;
        await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
        return { ok: true };
      }
    } catch {
      signal?.throwIfAborted();
      return usingNativeClick ? { ok: true, clickUncertain: true } :
        { ok: false, status: 'blocked', reason: '无法操作 Temu 开始导入按钮。' };
    } finally {
      if (!alreadyAttached && cdp.isAttached(tabId)) await cdp.detach(tabId);
    }
  }
  const opened = await (exclusiveActivation ? activateAndOpenImport(api, tabId, open, signal) : open());
  if (!opened?.ok) return opened;
  const deadline = Date.now() + (exclusiveActivation ? 300_000 : 75_000);
  while (Date.now() < deadline && !signal?.aborted) {
    const result = await execute('read');
    if (result.ok && documentId && onValidated) {
      // Keep the document and operation capability local to this task, never in a serialized receipt.
      onValidated(tabId, expectedRows, async taskSignal => {
        const pressed = await execute('submit', undefined, taskSignal);
        if (!pressed.clicked) return 'blocked';
        for (let i = 0; i < 60; i++) {
          await wait(250);
          const receipt = await execute('receipt', undefined, taskSignal);
          if (receipt.submitted === true && receipt.accepted === expectedRows) return 'confirmed';
          if (receipt.status !== 'processing') break;
        }
        return 'unknown';
      });
    }
    if (result.status !== 'processing') return result;
    await wait(500);
  }
  return { ok: false, status: 'pending', reason: opened.clickUncertain ? '开始导入操作回执中断，Temu 尚未返回校验结果。' :
    '已触发开始导入，Temu 尚未返回校验结果。', submitted: false };
}
