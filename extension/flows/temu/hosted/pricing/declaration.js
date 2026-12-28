import { countryName } from './store.js';
import { declarationPage } from './declaration-page.js';

const url = 'https://agentseller.temu.com/newon/product-select';
const cents = v => (typeof v === 'number' || typeof v === 'string') && /^\d+(?:\.\d{1,2})?$/.test(String(v)) &&
  Number.isSafeInteger(Math.round(Number(v) * 100)) ? Math.round(Number(v) * 100) : null;

export function planTemuDeclaration(row, quote, decrement = 1) {
  const demo = quote?.floorSource === 'demo';
  if ((!quote?.style && !demo) || !quote.country || countryName(quote.country) !== countryName(row.country) ||
      row.currency !== 'CNY' || (quote.currency && quote.currency !== 'CNY')) {
    return { status: 'skipped', reason: '未关联同款同站点的人民币申报价' };
  }
  const previous = cents(row.previous), floor = cents(quote.floor), reduce = cents(decrement);
  if (!previous || !floor || !reduce) return { status: 'skipped', reason: '原申报价格、价格下限或降幅无效' };
  const next = previous - reduce;
  const pricing = { floor: floor / 100, ...(demo ? { floorSource: 'demo' } : { style: quote.style }) };
  if (next < floor) return { status: 'abandon', reason: '降价后低于可过申报价', proposed: next / 100, ...pricing };
  return { status: 'eligible', amount: next / 100, ...pricing };
}

// Sellers sometimes reuse a short SKC/SKU code (e.g. 1111) across completely different SPUs.
export function quoteLookupRows(rows) {
  const owners = new Map();
  const normalize = v => String(v || '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
  for (const row of rows) {
    const identity = row.productId || row.skcId;
    for (const v of [row.skcCode, ...(row.skuCodes || []), row.productName]) {
      const code = normalize(v);
      if (!code) continue;
      if (!owners.has(code)) owners.set(code, new Set());
      owners.get(code).add(identity);
    }
  }
  const unique = v => owners.get(normalize(v))?.size === 1;
  return rows.map(row => ({ ...row, skcCode: unique(row.skcCode) ? row.skcCode : '',
    skuCodes: (row.skuCodes || []).filter(unique), productName: unique(row.productName) ? row.productName : '' }));
}

// Pricing is prepared for review by default. A live run requires its own approval and a verified shop.
export async function prepareTemuDeclarations({ getQuote, decrement = 1, windowId, expectedShop, expectedMallId, site, signal, api = chrome,
  executionMode = 'demo', approvedSubmission = false, productIds } = {}) {
  if (typeof getQuote !== 'function') throw Error('报价表尚未配置');
  if (!(cents(decrement) > 0)) throw Error('降价金额必须为正数，最多两位小数');
  if (!['demo', 'live'].includes(executionMode)) throw Error('核价运行模式无效');
  if (executionMode === 'live' && (approvedSubmission !== true || typeof expectedShop !== 'string' || !expectedShop.trim()))
    throw Error('正式提交报价须确认本次操作和目标店铺');
  const scoped = productIds !== undefined;
  if (scoped && (executionMode !== 'demo' || approvedSubmission || !expectedShop || !site || !Array.isArray(productIds) ||
      !productIds.length || productIds.length > 50 || new Set(productIds).size !== productIds.length ||
      !productIds.every(id => typeof id === 'string' && /^[1-9]\d{0,23}$/u.test(id)))) throw Error('请核对本批核价商品和站点');
  let productScope = scoped ? { productIds, site } : undefined;
  const tabs = scoped ? [] : await api.tabs.query({ url: url + '*', ...(Number.isInteger(windowId) && { windowId }) });
  const matches = tabs.filter(t => t.url && new URL(t.url).origin + new URL(t.url).pathname === url);
  const old = matches.find(t => t.active) || matches.at(-1);
  const tab = old ? await api.tabs.update(old.id, { active: true }) :
    await api.tabs.create({ active: true, url, ...(Number.isInteger(windowId) && { windowId }) });
  await api.windows.update(tab.windowId, { focused: true });
  const result = { tabId: tab.id, url, status: 'review', total: 0, filled: 0, abandoned: 0, skipped: 0, rows: [],
    executionMode, submitted: false, drawerOpen: false };
  const pause = reason => ({ ...result, status: 'paused', reason });
  let documentId;
  let dispatching = false;
  const unknown = reason => ({ ...result, status: 'submission_unknown', reason });
  const run = async command => {
    signal?.throwIfAborted();
    const target = documentId ? { tabId: tab.id, documentIds: [documentId] } : { tabId: tab.id, frameIds: [0] };
    const [response] = await api.scripting.executeScript({ target, func: declarationPage, args: [{ ...command, expectedShop, expectedMallId, productScope }] });
    if (!response?.result || documentId && response.documentId !== documentId) return { ok: false, reason: '原核价文档已离开' };
    documentId ||= response.documentId;
    return response.result;
  };
  try {
    const deadline = Date.now() + 25000;
    for (;;) {
      signal?.throwIfAborted();
      const page = await api.tabs.get(tab.id);
      if (page.status === 'complete' && !page.pendingUrl && page.url?.startsWith(url)) break;
      if (Date.now() >= deadline) return pause('未打开核价页，请核对 Temu 登录状态');
      await new Promise(resolve => setTimeout(resolve, 260));
    }
    if (old && !(await run({ kind: 'context' })).drawer) {
      // Reopen the canonical route to drop a manually selected quick filter before switching the price tabs.
      const previousDocument = documentId;
      if ((await api.tabs.get(tab.id)).url === url && typeof api.tabs.reload === 'function') await api.tabs.reload(tab.id);
      else await api.tabs.update(tab.id, { url });
      const deadline = Date.now() + 12000;
      for (;;) {
        signal?.throwIfAborted();
        const current = await api.tabs.get(tab.id);
        if (current.url === url && current.status === 'complete' && !current.pendingUrl) {
          documentId = undefined;
          await run({ kind: 'context' });
          if (documentId && documentId !== previousDocument) break;
        }
        if (Date.now() >= deadline) return pause('未能重新打开干净的核价列表');
        await new Promise(resolve => setTimeout(resolve, 260));
      }
    }
    const opened = await run({ kind: 'open' });
    if (!opened.ok) return pause(opened.reason);
    result.drawerOpen = opened.drawer === true;
    if (opened.empty) return { ...result, status: 'empty' };
    if (scoped) {
      const selected = opened.productIds;
      if (!Array.isArray(selected) || !selected.length || selected.some(id => !productIds.includes(id)) ||
          new Set(selected).size !== selected.length) return pause('抽屉未核实本批选中的商品');
      productScope = { productIds: selected, site };
    }
    let snapshot = await run({ kind: 'read' });
    if (snapshot.retryCurrency) snapshot = await run({ kind: 'read' });
    if (!snapshot.ok || snapshot.retryCurrency || !Array.isArray(snapshot.rows)) return pause(snapshot.reason || '人民币币种未确认');
    if (scoped && (snapshot.ambiguous || snapshot.rows.some(row => !productScope.productIds.includes(row.productId) ||
      countryName(row.country) !== countryName(site) || row.currency !== 'CNY')))
      return pause('核价抽屉与本批商品、站点或币种不一致');
    result.total = snapshot.rows.length + snapshot.ambiguous;
    result.skipped = snapshot.ambiguous;
    const lookupRows = quoteLookupRows(snapshot.rows);
    const decisions = [];
    for (const [index, row] of snapshot.rows.entries()) {
      const plan = site && countryName(site) !== countryName(row.country)
        ? { status: 'skipped', reason: '不属于本次指定的经营站点' }
        : planTemuDeclaration(row, await getQuote(lookupRows[index]), decrement);
      if (plan.status === 'skipped' || scoped && plan.status === 'abandon' || (executionMode === 'live' && plan.floorSource === 'demo')) {
        result.skipped++;
        result.rows.push({ ...row, status: 'skipped', reason: plan.reason || '提交前需核实同款同站点的正式底价' });
        continue;
      }
      decisions.push({ row, plan, operation: plan.status === 'abandon' ? 'abandon' : 'adjust' });
    }
    for (const { row, plan, operation } of decisions) {
      const applied = await run({ kind: operation === 'abandon' ? 'abandon' : 'fill', row, amount: plan.amount,
        ...(snapshot.positions && { position: snapshot.positions[row.key], expectedCount: result.total }),
        floor: plan.floor, proposed: plan.proposed });
      if (!applied.ok) return pause(applied.reason);
      const status = operation === 'abandon' ? 'abandoned' : 'filled';
      result[status]++;
      result.rows.push({ ...row, ...plan, status });
    }
    if (executionMode === 'live' && (result.skipped || !decisions.length))
      return pause('已预填可核实项，另有 ' + result.skipped + ' 项未核实。请核对货号、站点与底价，未提交整批。');
    if (executionMode === 'live') {
      signal?.throwIfAborted();
      dispatching = true;
      const submitted = await run({ kind: 'submit', approvedSubmission, decisions: decisions.map(({ row, plan, operation }) => ({
        row, operation, floor: plan.floor,
        ...(operation === 'adjust' ? { amount: plan.amount } : { proposed: plan.proposed }),
      })) });
      if (!submitted.ok && submitted.preflight === true) return pause(submitted.reason);
      if (typeof submitted.drawerOpen === 'boolean') result.drawerOpen = submitted.drawerOpen;
      if (!submitted.ok || !submitted.acknowledgement) return unknown(submitted.reason || '报价提交结果待核对');
      return { ...result, status: 'submitted', submitted: true, acknowledgement: submitted.acknowledgement };
    }
    return result;
  } catch (error) {
    if (dispatching) return unknown('报价提交结果待核对');
    if (signal?.aborted) throw error;
    return pause(error.message || '无法复核原核价抽屉');
  }
}
