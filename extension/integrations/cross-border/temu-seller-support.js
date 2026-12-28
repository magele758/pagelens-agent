import { hostedSession } from '../../flows/temu/hosted/sessions.js';
import { openTemuTaskSession } from './temu-task-session.js';
import { waitForTemu } from '../../flows/temu/workflow-tab.js';
import { loadTemuCampaignInventory } from '../../flows/temu/hosted/campaigns/inventory-cache.js';
import { readTemuInventory } from '../../flows/temu/hosted/campaigns/inventory.js';
import { isTemuCampaignGroup, temuCampaignMarket, temuProductMarkets } from '../../flows/temu/hosted/campaigns/markets.js';
import { operateTemuSupport } from '../../flows/temu/seller-operations/support-page.js';
import { verifyTemuActiveCampaignSku } from '../../flows/temu/seller-operations/active-campaign-sku.js';
import { cdpAvailable, getCdp } from '../../lib/cdp.js';
import { isVerifiedTemuShop, normalizeShopName } from './temu-shop.js';

const sellerOrigin = 'https://agentseller.temu.com';
const goodsUrl = sellerOrigin + '/goods/list';
const reasons = ['经营/库存策略下架', '亏损下架'];
const steps = {
  inspect: '核对客服面板', 'open-support': '打开右上角客服', 'support-point': '定位右上角客服', 'open-contact': '进入官方客服',
  'contact-point': '定位联系官方客服按钮', 'open-tools': '打开自助工具', 'choose-tool': '选择客服服务', 'open-form': '打开发商品表单',
  'open-id-type': '打开商品编号类型', 'choose-id-type': '选择商品编号类型', 'fill-id': '填写商品编号',
  'open-reason': '打开下架原因', 'choose-reason': '选择下架原因', 'query-price': '查询指定 SKU', receipt: '取得客服回执',
};

export async function executeTemuSellerSupport(params, context = {}, {
  api = globalThis.chrome, session = hostedSession, loadInventory = loadTemuCampaignInventory, scan = readTemuInventory,
  pause = waitForTemu, now = Date.now, verifyActivity = verifyTemuActiveCampaignSku,
} = {}) {
  return runTemuSellerSupport(params, context, { api, session, loadInventory, scan, pause, now, verifyActivity });
}

async function runTemuSellerSupport(params, context, { api, session, loadInventory, scan, pause, now, verifyActivity }, shared) {
  const { platform, shopName, site, operation, idType, itemId, reason } = params || {};
  const { approved, reportProgress } = context;
  const timeout = AbortSignal.timeout(7 * 60_000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const expectedAccount = normalizeShopName(shopName);
  const country = temuCampaignMarket(site);
  const price = operation === 'price-refresh';
  if (platform !== 'temu' || !isVerifiedTemuShop(expectedAccount) || !country ||
      isTemuCampaignGroup(country) && !(shared && price && country === '全球') ||
      !['delist', 'price-refresh'].includes(operation) || !['SKC', 'SKU'].includes(idType) ||
      !/^[1-9]\d{4,19}$/u.test(itemId || '') || (price ? idType !== 'SKU' || reason !== undefined : !reasons.includes(reason)))
    throw Error('Temu 客服操作的店铺、站点、商品编号或原因不正确。');

  const data = { platform, shopName, site, operation, idType, itemId, submitted: false, outcome: 'not-submitted' };
  const review = (message) => ({ status: 'needs_review', message, data });
  if (approved !== true) return review('请先在 Bot 确认这一个商品。');
  if (!await api.permissions.contains({ origins: [sellerOrigin + '/*'] }))
    return review('浏览器助手尚未获得 Temu 店铺访问权限。');

  let seller, tab, attempted = false;
  const progress = (step) => reportProgress?.({ step, ...(tab && { tabId: tab.id }) });
  try {
    await progress('核对 Temu 登录店铺和商品');
    seller = shared?.seller ?? await openTemuTaskSession(session, { signal, keep: true, chromeApi: api }, context);
    if (normalizeShopName(seller?.name) !== expectedAccount) return review('当前 Temu 店铺与任务指定店铺不同。');
    tab = shared?.tab ?? await api.tabs.create({ url: goodsUrl, active: true, windowId: seller.tab.windowId });
    let candidates;
    if (!(price && shared)) {
      const inventory = shared?.inventory ?? (api.privateWindowId ? null : await loadInventory(expectedAccount, { storage: api.storage?.local, signal }).catch(() => null)) ??
        await scan({ tabId: tab.id, expectedAccount, signal, activeOnly: true, preferPageSize: 500, concurrency: 1 }, { api });
      candidates = inventory?.products?.filter(row => row.listed === true && row[idType === 'SKC' ? 'skcId' : 'skuId'] === itemId);
      if (inventory?.complete !== true || !candidates?.length || candidates.some(row => {
        const countries = temuProductMarkets(row.country);
        return /(?:…|\.\.\.)/u.test(row.country || '') || countries.length !== 1 || countries[0] !== country;
      })) return review('未在本店指定站点的完整在售清单中唯一核实该商品编号。');
    }
    if (price && !shared) {
      const spus = [...new Set(candidates.map(row => row.id))];
      if (spus.length !== 1 || !/^[1-9]\d{4,23}$/u.test(spus[0] || ''))
        return review('未能唯一核实本店在售 SKU 对应的 SPU。');
      const { proof, issue } = await verifyActivity({ api, account: expectedAccount, site: country, skuId: itemId,
        spuId: spus[0], windowId: seller.tab.windowId, signal, reportProgress });
      if (proof?.skuId !== itemId || proof.spuId !== spus[0] || proof.site !== country)
        return review(issue || '未能核实该 SKU 当前有生效的 Temu 活动。');
    }

    const nonce = crypto.randomUUID();
    async function page(action, waitMs = 10_000, { entryOnly = false } = {}) {
      const end = now() + waitMs;
      do {
        signal.throwIfAborted();
        const live = await api.tabs.get(tab.id);
        if (!live.url || live.pendingUrl || live.status === 'loading' || live.url === 'about:blank') {
          await pause(signal, 200);
          continue;
        }
        if (new URL(live.url).origin !== sellerOrigin || new URL(live.url).pathname !== '/goods/list')
          throw Error('客服申请前 Temu 页面发生变化。');
        const [reply] = await api.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] }, func: operateTemuSupport,
          args: [{ expectedUrl: live.url, expectedAccount, nonce, action, operation, idType, itemId, reason, entryOnly,
            allowMutation: action === 'submit' && approved === true }],
        });
        if (reply?.frameId !== 0 || !reply.result) throw Error('未读取到 Temu 客服页面。');
        if (!reply.result.ok && reply.result.code !== 'shop-not-verified')
          throw Error(reply.result.code === 'shop-changed' ? '当前 Temu 店铺已切换。' : 'Temu 未能核实当前客服操作。');
        if (reply.result.ok && !reply.result.pending) return reply.result;
        if (action === 'submit') throw Error('申请按钮已经变化，当前结果须核对。');
        await pause(signal, 200);
      } while (now() < end);
      throw Error(`等待 Temu ${steps[action] || '客服请求'}超时。`);
    }

    const entryState = () => page('inspect', 60_000, { entryOnly: true });
    const panelOpen = state => state.contactPanel || state.contact || state.tools;

    async function clickEntry(kind) {
      const action = kind === 'header' ? 'open-support' : 'open-contact';
      const locate = kind === 'header' ? 'support-point' : 'contact-point';
      if (!cdpAvailable(api.debugger)) return page(action, 60_000);
      const cdp = getCdp();
      const wasAttached = cdp.isAttached(tab.id);
      try {
        const point = await page(locate, 60_000);
        if (point.alreadyOpen) return;
        try {
          await cdp.ensure(tab.id);
        } catch {
          // A separately opened DevTools window can own the debugger.
          return page(action, 60_000);
        }
        const before = await api.tabs.get(tab.id);
        if (before.active === false || before.pendingUrl || !Number.isFinite(point.x) || !Number.isFinite(point.y))
          throw Error('未能核实 Temu 客服入口位置。');
        signal.throwIfAborted();
        await cdp.send(tab.id, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0,
        });
        if (kind === 'header') {
          // Temu can open the panel on hover, before its contact button is mounted.
          const hoverUntil = now() + 850;
          do {
            if (panelOpen(await entryState())) return;
            await pause(signal, 150);
          } while (now() < hoverUntil);
        }
        // Re-read the control after hover/layout instead of clicking stale coordinates.
        const hit = await page(locate, 60_000);
        if (hit.alreadyOpen) return;
        const live = await api.tabs.get(tab.id);
        if (!Number.isFinite(hit.x) || !Number.isFinite(hit.y) || live.active === false || live.pendingUrl || live.url !== before.url)
          throw Error('Temu 客服入口发生变化。');
        signal.throwIfAborted();
        const input = { x: hit.x, y: hit.y, button: 'left', clickCount: 1 };
        await cdp.send(tab.id, 'Input.dispatchMouseEvent', { ...input, type: 'mousePressed', buttons: 1 });
        await cdp.send(tab.id, 'Input.dispatchMouseEvent', { ...input, type: 'mouseReleased', buttons: 0 });
      } finally {
        if (!wasAttached && cdp.isAttached(tab.id)) await cdp.detach(tab.id).catch(() => {});
      }
    }

    await progress('等待商品页加载并定位右上角客服');
    const initial = await entryState();
    if (!initial.tools) {
      if (!panelOpen(initial)) await clickEntry('header');
      await progress('等待官方客服面板并点击联系官方客服');
      await clickEntry('contact');
    }
    await progress('打开官方客服的自助工具');
    await page('open-tools', 60_000);
    // The hover menu mounts before the permanent tools panel. Let both settle,
    // then re-query the current document instead of clicking a detached item.
    await pause(signal, 1_000);
    await page('choose-tool', 30_000);
    await page('open-form', 30_000);
    const form = await page('inspect');
    if (!form.correctIdType && !price) {
      await page('open-id-type');
      await page('choose-id-type');
    }
    await page('fill-id');
    if (price) {
      await page('query-price');
      await progress('核对客服查询返回的 SKU');
      const end = now() + 15_000;
      while (!(await page('inspect')).priceResult) {
        if (now() >= end) return review('Temu 客服未返回与指定 SKU 一致的查询结果。');
        await pause(signal, 200);
      }
    } else {
      await page('open-reason');
      await page('choose-reason');
      const ready = await page('inspect');
      if (!ready.idFilled || !ready.reasonSelected)
        return review('Temu 客服表单的商品编号或下架原因未通过回读核对。');
    }
    await progress(price ? '提交指定 SKU 的价格刷新请求' : '申请下架指定商品');
    // Once the final browser action starts, an interruption cannot prove that
    // the click was lost. Never issue the final action a second time.
    attempted = true;
    const click = await page('submit');
    if (!click.clicked) throw Error('Temu 客服申请结果无法确定。');
    data.submitted = true;
    await progress('等待 Temu 官方客服回执');
    const receipt = await page('receipt', 45_000);
    if (!['verified', 'requested', 'rejected'].includes(receipt.status) || !receipt.message)
      throw Error('Temu 客服回执内容无法核实。');
    if (receipt.status === 'rejected') {
      data.outcome = 'request-rejected';
      return review(receipt.message);
    }
    data.outcome = receipt.status === 'verified' ? 'effect-verified' : 'request-accepted';
    return { status: 'completed', message: receipt.message, data };
  } catch (error) {
    if (attempted) {
      data.outcome = 'unknown';
      return { status: 'submission_unknown', message: '已尝试提交，请核对 Temu 客服回执。', data };
    }
    return review(String(error.message || 'Temu 客服操作中断。').slice(0, 180));
  } finally {
    if (!shared) {
      if (tab && !attempted) await api.tabs.remove(tab.id).catch(() => {});
      await seller?.release?.().catch(() => {});
    }
  }
}

export async function executeTemuSellerSupportBatch(params, context = {}, {
  api = globalThis.chrome, session = hostedSession, loadInventory = loadTemuCampaignInventory, scan = readTemuInventory,
  pause = waitForTemu, now = Date.now,
} = {}) {
  const { platform, shopName, site, operation, idType, items, reason, batchOffset, itemCount } = params || {};
  const { signal, approved, reportProgress } = context;
  const names = new Set(Array.isArray(items) ? items.map(item => item?.itemId) : []);
  const country = temuCampaignMarket(site);
  if (approved !== true || platform !== 'temu' || !isVerifiedTemuShop(normalizeShopName(shopName)) || !country ||
      isTemuCampaignGroup(country) && !(operation === 'price-refresh' && country === '全球') ||
      !['delist', 'price-refresh'].includes(operation) ||
      idType !== (operation === 'delist' ? 'SKC' : 'SKU') || !Array.isArray(items) || !items.length ||
      items.length > 5 || names.size !== items.length || items.some(item => !/^[1-9]\d{4,19}$/u.test(item?.itemId || '')) ||
      !Number.isSafeInteger(batchOffset) || batchOffset < 0 || !Number.isSafeInteger(itemCount) || batchOffset + items.length > itemCount ||
      (operation === 'delist' ? !reasons.includes(reason) : reason !== undefined))
    throw Error('Temu 批量客服任务未获确认，或单批商品范围无法核实。');

  const unavailable = itemId => ({ itemId, submitted: false, outcome: 'not-submitted' });
  const outcomes = items.map(({ itemId }) => unavailable(itemId));
  const data = { platform, shopName, site, operation, idType, items: outcomes };
  const result = (status, message) => ({ status, message, data });
  if (!await api.permissions.contains({ origins: [sellerOrigin + '/*'] }))
    return result('needs_review', '浏览器助手尚未获得 Temu 店铺访问权限。');
  const expectedAccount = normalizeShopName(shopName);
  let seller, tab, retain = false;
  try {
    await reportProgress?.({ step: '核对 Temu 登录店铺', current: batchOffset, total: itemCount });
    seller = await openTemuTaskSession(session, { signal, keep: true, chromeApi: api }, context);
    if (normalizeShopName(seller?.name) !== expectedAccount) return result('needs_review', '当前 Temu 店铺与任务指定店铺不同。');
    tab = await api.tabs.create({ url: goodsUrl, active: true, windowId: seller.tab.windowId });
    const inventory = operation === 'delist' ? (api.privateWindowId ? null : await loadInventory(expectedAccount, { signal }).catch(() => null)) ??
      await scan({ tabId: tab.id, expectedAccount, signal, activeOnly: true, preferPageSize: 500, concurrency: 1 }, { api }) : undefined;
    if (operation === 'delist' && inventory?.complete !== true)
      return result('needs_review', '无法核实当前店铺的完整在售清单。');
    for (const [index, { itemId }] of items.entries()) {
      signal?.throwIfAborted();
      const current = batchOffset + index + 1;
      const progress = step => reportProgress?.({ ...step, tabId: tab.id, current, total: itemCount,
        detail: `第 ${current} / ${itemCount} 个${idType}` });
      const item = await runTemuSellerSupport({ platform, shopName, site, operation, idType, itemId, reason },
        { signal, approved, reportProgress: progress }, { api, session, loadInventory, scan, pause, now },
        { seller, tab, inventory });
      const { submitted, outcome } = item.data;
      outcomes[index] = { itemId, submitted, outcome };
      retain ||= item.status !== 'completed';
      if (outcome === 'unknown') return result('submission_unknown', item.message);
      if (item.status !== 'completed') return result('needs_review', item.message);
    }
    return result('completed', `已核对本批 ${items.length} 个 Temu 客服回执。`);
  } catch (error) {
    return result('needs_review', String(error.message || 'Temu 批量客服任务中断。').slice(0, 180));
  } finally {
    if (tab && !retain) await api.tabs.remove(tab.id).catch(() => {});
    await seller?.release?.().catch(() => {});
  }
}
