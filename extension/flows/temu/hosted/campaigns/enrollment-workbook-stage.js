import { countryName } from '../pricing/store.js';
import { maximumTemuEnrollmentUploadBytes } from './enrollment-workbook.js';
import { maxVerifiedWholeSiteCountries, maxVerifiedWholeSiteProducts } from './excel-batch-plan.js';
import { operateTemuCampaignExcel } from './excel-template-page.js';
import { temuCampaignMarket, temuCountryInMarket } from './markets.js';

// Serialized into the verified Temu seller tab. This changes only the file input.
export async function stageTemuWorkbookInput({ expectedUrl, expectedAccount, name, encoded, maximumBytes } = {}) {
  const error = reason => ({ ok: false, reason });
  const samePage = () => window.top === window && location.href === expectedUrl &&
    location.origin === 'https://agentseller.temu.com' && /^\/activity\/marketing-activity\/?$/u.test(location.pathname);
  if (!samePage()) return error('Temu 营销活动页面已切换。');
  const namePattern = /^报名商品信息(?:\s*\(\d+\))?\.xlsx$/iu;
  if (!namePattern.test(name || '') || !Number.isSafeInteger(maximumBytes) || maximumBytes < 32 || maximumBytes > 20 * 1024 * 1024 ||
      typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(maximumBytes / 3) || encoded.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return error('没有可暂存的本轮 Temu 报名工作簿。');
  const text = element => String(element?.innerText ?? element?.textContent ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const visible = element => element.isConnected && element.getClientRects().length &&
    !element.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(element).visibility !== 'hidden';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const identity = () => {
    const accounts = new Set(all(document, '[class*="account-info_mallInfo__"],._Wrz4-O9w,[class*="mallName"],[class*="mall-name"]')
      .map(text).filter(Boolean));
    return typeof expectedAccount === 'string' && expectedAccount.length > 0 && accounts.size === 1 && accounts.has(expectedAccount.normalize('NFKC'));
  };
  const headings = (scope, value) => all(scope, 'h1,h2,h3,h4,legend,span,div,p,label')
    .filter(node => text(node) === value && ![...node.children].some(child => text(child) === value));
  const templates = all(document, '[role="dialog"],[aria-modal="true"],[data-testid="beast-core-drawer"],[class*="DRW_content_"]')
    .filter(node => headings(node, '下载导入模板').length === 1 && headings(node, '导入报名文件').length === 1 &&
      all(node, 'button,[role="button"]').filter(button => text(button) === '开始导入').length === 1);
  const panels = templates.filter(node => !templates.some(child => child !== node && node.contains(child)));
  if (!identity() || panels.length !== 1) return error('未能核对当前店铺的报名导入抽屉。');
  const [panel] = panels;
  const importCount = () => {
    const counts = new Set(all(panel, 'span,div,p').map(text)
      .flatMap(label => label.match(/^共有?\s*([\d,]+)\s*条$/u)?.[1] || [])
      .map(value => Number(value.replaceAll(',', ''))));
    return counts.size === 1 ? [...counts][0] : null;
  };
  const historyCount = importCount();
  const inputs = [...panel.querySelectorAll('input[type="file"]')];
  const [input] = inputs;
  if (inputs.length !== 1 || input.disabled || input.closest('[disabled],[aria-disabled="true"],[inert]') ||
      input.accept && !/xlsx|spreadsheet|excel/iu.test(input.accept)) return error('未能核对报名文件输入框。');
  const uploadLabels = [...headings(panel, '上传报名文件'), ...headings(panel, '* 上传报名文件'), ...headings(panel, '*上传报名文件')];
  const uploadArea = uploadLabels.map(label => {
    for (let at = label.parentElement, depth = 0; at && at !== panel && depth < 6; at = at.parentElement) {
      if (at.contains(input)) return at;
    }
    return null;
  }).find(Boolean);
  if (!uploadArea || input.files?.length || all(panel, 'a').some(link => namePattern.test(text(link))))
    return error('报名文件位置无法核对，或表单已经有文件。');

  let bytes;
  try {
    if (typeof Uint8Array.fromBase64 === 'function') bytes = Uint8Array.fromBase64(encoded);
    else {
      const binary = atob(encoded);
      bytes = new Uint8Array(binary.length);
      for (let offset = 0; offset < binary.length; offset++) bytes[offset] = binary.charCodeAt(offset);
    }
  } catch { return error('Temu 报名文件无法读取。'); }
  if (bytes.length < 32 || bytes.length > maximumBytes || bytes[0] !== 80 || bytes[1] !== 75 || bytes[2] !== 3 || bytes[3] !== 4)
    return error('未收到有效的 Temu 报名工作簿文件。');
  try {
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    input.files = transfer.files;
  } catch { return error('浏览器未能暂存本轮报名文件。'); }
  if (input.files?.length !== 1 || input.files[0].name !== name) return error('浏览器未能暂存本轮报名文件。');
  const proofKey = Symbol.for('pagelens.temu.campaign.staged-import.v1');
  const file = input.files[0];
  let settled = false;
  const errors = () => all(uploadArea, '[role="alert"],[data-testid*="toast" i],[class*="error" i]').map(text);
  const initialErrors = new Set(errors());
  input.dispatchEvent(new Event('change', { bubbles: true }));
  const deadline = Date.now() + 40_000;
  do {
    if (!samePage() || !identity() || !panel.isConnected || (historyCount !== null && importCount() !== historyCount))
      return error('暂存报名文件后无法复核原表单或导入记录。');
    const feedback = errors().find(message => message.length <= 160 && !initialErrors.has(message) &&
      /(?:上传|文件|格式).{0,20}(?:失败|错误|不支持|超出|过大|超过|限制)|(?:HTTP(?:状态码)?\s*413\b|413\s+(?:Payload|Request Entity|Content) Too Large)/iu.test(message));
    const links = all(uploadArea, 'a').filter(link => text(link) === name.normalize('NFKC'));
    const actions = all(panel, 'button,[role="button"]').filter(button => text(button) === '开始导入');
    const uploading = all(uploadArea, '[aria-busy="true"],[role="progressbar"],[class*="SPN_spinning_"]').length > 0;
    if (feedback) return { ...error(`Temu 未接收报名文件。${feedback}`),
      ...(!uploading && !links.length && { terminalFileError:feedback }) };
    if (links.length === 1 && actions.length === 1 && !uploading) {
      if (settled) {
        window[proofKey] = { expectedUrl, expectedAccount, fileName: name, file, uploadArea };
        return { ok: true, fileName: name, staged: true, submitted: false };
      }
      settled = true;
    } else settled = false;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  return error('报名页没有回显已暂存的工作簿。');
}

export async function stageTemuEnrollmentWorkbookInSeller({ tabId, expectedUrl, expectedAccount, expectedActivityType,
  expectedActivityTypes, expectedSite, expectedSites, expectedProductCount, singleCountryExport = false, name, encoded }, api = globalThis.chrome) {
  const types = expectedActivityTypes ?? [expectedActivityType];
  const markets = expectedSites ?? [expectedSite];
  if (!Number.isInteger(tabId) || !Array.isArray(types) || !types.length || types.length > 30 || new Set(types).size !== types.length ||
      types.some(type => typeof type !== 'string' || !type.trim()) || !countryName(expectedSite) ||
      !Array.isArray(markets) || !markets.length || new Set(markets.map(temuCampaignMarket)).size !== markets.length ||
      markets.some(market => !temuCampaignMarket(market) || (markets.length > 1 && !temuCountryInMarket(market, expectedSite))) ||
      !Number.isSafeInteger(expectedProductCount) || expectedProductCount < 1 ||
      expectedProductCount > (singleCountryExport && expectedActivityTypes && markets.length === 1 && temuCountryInMarket(markets[0], expectedSite) ? 1_048_575 : expectedActivityTypes ?
        (markets.length <= maxVerifiedWholeSiteCountries ? maxVerifiedWholeSiteProducts : 1000) : 500))
    return { ok: false, reason: '缺少已核对的 Temu 报名模板范围。' };
  const execute = async (func, input) => (await api.scripting.executeScript({
    target: { tabId, frameIds: [0] }, func, args: [input],
  }))[0]?.result;
  const seller = { expectedUrl, expectedAccount };
  const read = () => execute(operateTemuCampaignExcel, { ...seller, action: 'inspect' });
  const inScope = state => {
    if (!state?.ok || state.stage !== 'template') return false;
    const selected = (state.selectedSites?.length ? state.selectedSites : state.site ? [state.site] : []).map(temuCampaignMarket);
    const resetAfterExport = state.selectedTypes?.length === 0 && selected.length === 0 &&
      (state.templateProductCount === 0 || state.templateProductCount === null);
    return resetAfterExport || (state.selectedTypes?.length === types.length && types.every(type => state.selectedTypes.includes(type)) &&
      selected.length === markets.length && markets.every(market => selected.includes(temuCampaignMarket(market))) &&
      state.templateProductCount === expectedProductCount);
  };
  if (!inScope(await read())) return { ok: false, reason: 'Temu 报名模板与本轮核算范围不一致。' };
  const staged = await execute(stageTemuWorkbookInput, { ...seller, name, encoded, maximumBytes: maximumTemuEnrollmentUploadBytes });
  if (!staged?.staged || !inScope(await read()))
    return { ok: false, reason: staged?.reason || '未能回读本轮报名文件及模板的范围。',
      ...(staged?.terminalFileError && inScope(await read()) && {terminalFileError:staged.terminalFileError}) };
  return staged;
}
