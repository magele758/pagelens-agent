import { isTiktokSellerLoginUrl } from '../../flows/tiktok-shop/seller-operations/routes.js';

// Serialized by chrome.scripting. Only operate on the MX online registration form.
export function campaignPage({ origin, name, phase, title, page = 1, id, items = [] }) {
  const clean = value => (value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const text = e => clean(e?.innerText);
  const visible = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const all = (css, root = document) => [...root.querySelectorAll(css)].filter(visible);
  const one = nodes => nodes.length === 1 ? nodes[0] : null;
  const enabled = e => e && !e.disabled && !e.closest('[aria-disabled=true],[class*="item-disabled"]');
  const button = (label, root) => one(all('button', root).filter(b => text(b) === label && enabled(b)));
  const fail = error => ({ error });
  const wait = { wait: true };
  const click = e => {
    if (!enabled(e)) return wait;
    e.click();
    return { clicked: true };
  };
  const url = new URL(location.href);
  if (url.origin !== origin || !['https://seller-mx.tiktok.com', 'https://seller.tiktokshopglobalselling.com'].includes(origin) ||
      (url.searchParams.get('shop_region') || (url.hostname === 'seller-mx.tiktok.com' ? 'MX' : '')) !== 'MX')
    return fail('站点已变化，请重新筛选。');
  const header = document.querySelector('#navbar') || document.querySelector('header');
  if (!header) return wait;
  const shops = new Set(all('[class*="shop-name" i],[class*="seller-name" i],[class*="ub-trigger" i] [class*="ub-text" i]', header).map(text).filter(Boolean));
  if (!shops.size) return wait;
  if (shops.size !== 1 || !shops.has(name)) return fail('店铺已切换，已停止报名。');
  if (url.searchParams.getAll('shop_region').some(region => region !== 'MX')) return fail('站点已变化，请重新筛选。');
  const path = url.pathname;
  const body = document.body.innerText;
  const modals = all('.theme-arco-modal,[role=dialog],[aria-modal=true]').filter(e => !e.closest('.theme-arco-drawer'));
  if (all('iframe[src*="captcha"],#captcha_container').length) return fail('请在商家后台完成安全验证。');
  const register = '/promotion/campaign/register/' + id;
  const form = register + '/select-online';
  const rawMoney = s => {
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return null;
    return Math.round(Number(s) * 100);
  };
  const money = s => /^MX\$[\d,.]+$/.test(s) ? rawMoney(s.slice(3).replaceAll(',', '')) : null;
  if (phase === 'confirm') {
    if (path === form && body.includes('报名提交成功') && button('查看已报名商品')) return { alreadySubmitted: true };
    if (path !== form || !modals.length) return wait;
    const modal = one(modals);
    if (!modal?.closest('[data-uid^="previewproductmodal:"]') || !text(modal).startsWith('报名预览') ||
        all('th', modal).map(text).join('|') !== '商品和 SKU|零售价|活动价|可用库存' ||
        all('input,select,textarea', modal).length || /广告|锁定库存|同意|协议|自动报名/.test(text(modal)))
      return fail('报名预览有额外条件，请在后台核对。');
    if (!items.length) return fail('未选择商品。');
    const pending = new Map(items.map(i => [i.id, i]));
    const rows = all('tbody tr', modal);
    if (!rows.length) return wait;
    for (let i = 0; i < rows.length;) {
      const heading = text(rows[i++].cells[0]).match(/ID\s*[:：]\s*(\d{12,22})\s*\|\s*(\d+)\s*个SKU/i);
      const product = pending.get(heading?.[1]);
      if (!product || !Number(heading[2])) return fail('预览商品不匹配，请在后台核对。');
      pending.delete(product.id);
      let total = 0;
      for (let j = 0; j < Number(heading[2]); j++) {
        const cells = rows[i++]?.cells;
        if (!cells || money(text(cells[1])) !== product.price ||
            money(text(cells[2]).split(' ')[0]) !== product.price) return fail('预览价格已变化，未确认报名。');
        total += Number(text(cells[3]).replaceAll(',', ''));
      }
      if (total !== product.stock) return fail('预览库存已变化，未确认报名。');
    }
    if (pending.size) return fail('预览不完整，未确认报名。');
    return click(button('确定', modal));
  }
  if (phase === 'result') {
    if (path === form && body.split('\n').some(line => clean(line) === '报名提交成功') && button('查看已报名商品')) return { submitted: true, review: body.includes('正在审核中') };
    return wait;
  }
  if (phase === 'review') {
    if (path !== form || !body.includes('报名提交成功')) return wait;
    return click(button('查看已报名商品'));
  }
  if (phase === 'records') {
    if (path !== '/promotion/campaign/detail/' + id || !body.split('\n').some(s => clean(s) === clean(title))) return wait;
    const headers = all('th').map(text);
    const confirmed = [];
    for (const tr of all('tbody tr')) {
      const product = text(tr.cells[headers.indexOf('商品名称')]).match(/ID\s*[:：]\s*(\d{12,22})/i)?.[1];
      const item = items.find(i => i.id === product);
      if (item && money(text(tr.cells[headers.indexOf('活动价')])) === item.price)
        confirmed.push({ id: item.id, status: text(tr.cells[headers.indexOf('状态')]).slice(0, 30) });
    }
    return confirmed.length ? { confirmed } : wait;
  }
  if (phase === 'method' && path === '/promotion/campaign/detail/' + id && all('button[data-uid^="signagreement:"]').length)
    return { terms: true };
  if (modals.length) return fail('请先在商家后台核对弹窗。');
  const pager = root => Number(text(one(all('li[class*="pagination-item-active"]', root))) || 1);
  if (phase === 'open') {
    if (path !== '/promotion/campaign-tools/all') return wait;
    const active = pager(document);
    if (active !== page) {
      const next = one(all('li[class*="pagination-item"]').filter(e => text(e) === String(page))) ||
        one(all('li[class*="pagination-item-next"]'));
      return next && enabled(next) ? { navigate: true, ...click(next) } : wait;
    }
    if (all('[aria-busy=true],.theme-arco-spin-loading').length) return wait;
    const matches = all('button[data-uid^="onelinkregistrationcard:"],button[data-uid^="subcampaigncardv3:"]').filter(b => {
      const card = b.dataset.uid.startsWith('onelink') ? b.parentElement : b.parentElement.parentElement;
      return text(b) === '立即报名' && clean(card.innerText.split('\n')[0]) === clean(title);
    });
    if (matches.length > 1) return fail('本页存在同名活动，请在商家后台核对具体场次。');
    return click(one(matches));
  }
  if (phase === 'detail') {
    const match = path.match(/^\/promotion\/campaign\/detail\/(\d{12,22})$/u);
    if (!match) return wait;
    if (!body.split('\n').some(s => clean(s) === clean(title))) return wait;
    if (/店铺不符合|无报名资格|报名已结束|报名未开始/.test(body)) return fail('当前店铺或报名时间不符合活动要求。');
    const enter = button('报名商品') || (body.includes('活动商品') && button('添加商品'));
    return enter ? { id: match[1], ...click(enter) } : wait;
  }
  if (phase === 'method') {
    if (path === form) return { ready: true };
    if (path !== register) return wait;
    const radio = one(all('input[type=radio][value="select-online"]'));
    if (!radio && /上传文件|在线批量报名/.test(body)) return fail('该活动未提供逐件选品的在线报名方式。');
    if (!enabled(radio)) return wait;
    if (!radio.checked) { radio.click(); return wait; }
    return click(button('下一个'));
  }
  if (path !== form) return wait;
  if (/需开启广告|需开通广告|需锁定库存|锁定活动库存|开启 GMV Max|广告预算|自动报名后续/.test(body))
    return fail('该活动有额外广告、库存或连续报名要求，请在后台核对。');
  const drawer = one(all('.theme-arco-drawer'));
  if (phase === 'list' || phase === 'pick' || phase === 'add' || phase === 'turn') {
    if (!drawer || !text(drawer).startsWith('添加商品')) return wait;
    const current = pager(drawer);
    if (phase === 'turn') {
      if (all('[aria-busy=true],.theme-arco-spin-loading', drawer).length) return wait;
      if (current === page) return { ready: true };
      const dest = one(all('li[class*="pagination-item"]', drawer).filter(e => text(e) === String(page))) ||
        one(all(current < page ? 'li[class*="pagination-item-next"]' : 'li[class*="pagination-item-prev"]', drawer));
      return dest && text(dest) !== String(page) ? { navigate: true, ...click(dest) } : click(dest);
    }
    if (current !== page || all('[aria-busy=true],.theme-arco-spin-loading', drawer).length) return wait;
    const columns = all('th', drawer).map(text);
    const index = columns.indexOf('商品名称');
    if (index < 0 || !columns.includes('可用库存') || !columns.includes('零售价')) return wait;
    const rows = [];
    for (const tr of all('tbody tr', drawer)) {
      const box = one(all('input[type=checkbox]', tr));
      if (!box || !/^\d{12,22}$/.test(box.value)) continue;
      const item = tr.cells[index];
      if (!text(item).includes(box.value)) return fail('商品编号不匹配，请重新筛选。');
      const stock = text(tr.cells[columns.indexOf('可用库存')]).replaceAll(',', '');
      const price = money(text(tr.cells[columns.indexOf('零售价')]));
      const src = all('img', item)[0]?.src;
      const thumbnailUrl = /^https:\/\/[\w.-]+\.(?:ibyteimg|tiktokcdn|tiktokcdn-us|tiktokcdn-eu)\.com\//i.test(src) ? src : '';
      const reason = !enabled(box) ? '平台不可选' : !/^\d+$/.test(stock) || Number(stock) < 1 ? '无可用库存' : !price ? '需逐 SKU 核价' : '';
      rows.push({ box, item: { id: box.value, title: text(item).split(/ID\s*[:：]/)[0].trim(), thumbnailUrl, price, stock: Number(stock), page, reason } });
    }
    if (!rows.length && !/暂无商品|暂无数据|没有符合/.test(text(drawer))) return wait;
    if (rows.length !== new Set(rows.map(r => r.item.id)).size) return fail('页面存在重复商品，请重新筛选。');
    const next = one(all('li[class*="pagination-item-next"]', drawer));
    const count = Number(text(drawer).match(/已选择\s*(\d+)\s*\//)?.[1]);
    if (phase === 'list') return { rows: rows.map(r => r.item), next: !!enabled(next), count };
    if (phase === 'add') {
      if (count !== items.length || !items.length) return fail('已选数量变化，停止报名。');
      return click(button('添加', drawer));
    }
    const wanted = items.filter(i => i.page === page);
    for (const { item, box } of rows) {
      if (enabled(box) && box.checked && !wanted.some(i => i.id === item.id)) return fail('表单有额外勾选，请重新筛选。');
    }
    const matches = wanted.map(i => one(rows.filter(({ item }) => !item.reason && item.id === i.id && item.price === i.price && item.stock === i.stock)));
    if (matches.some(x => !x)) return fail('价格、库存或报名资格已变化，请重新筛选。');
    for (const { box } of matches) if (!box.checked) box.click();
    return { picked: matches.length };
  }
  if (drawer) return wait;
  if (!['fill', 'submit'].includes(phase) || !items.length) return fail('报名步骤不正确。');
  if (all('[role=alert],.theme-arco-form-message-error').some(e => text(e) && !/^商品添加成功[!！]?$/.test(text(e)))) return wait;
  const headers = all('.theme-arco-table-th').map(text);
  if (!['零售价', '活动价范围', '活动价', '可用库存'].every(v => headers.includes(v))) return wait;
  const productRows = all('[id^=row-]').filter(e => /^row-\d+$/.test(e.id));
  const skuRows = all('[id^=row-]').filter(e => /^row-\d+-\d+$/.test(e.id));
  if (!skuRows.length) return wait;
  if (productRows.length !== items.length || items.some(i => !productRows.some(r => r.id === 'row-' + i.id)) ||
      skuRows.some(r => !items.some(i => r.id.startsWith('row-' + i.id + '-'))))
    return fail('提报商品与所选商品不一致，未提交。');
  const prices = [];
  for (const item of items) {
    const sku = skuRows.filter(r => r.id.startsWith('row-' + item.id + '-'));
    const product = productRows.find(r => r.id === 'row-' + item.id);
    if (!sku.length || Number(text(product).match(/(\d+)\s*个\s*SKU/i)?.[1]) !== sku.length)
      return fail('无法完整核对 SKU，请在后台核对。');
    let stock = 0;
    for (const row of sku) {
      const cell = label => row.children[headers.indexOf(label)];
      const range = text(cell('活动价范围')).split(/\s*[-~–]\s*/).map(money);
      const price = money(text(cell('零售价')));
      const input = one(all('input[data-uid^="priceinput"]', cell('活动价')));
      const available = Number(text(cell('可用库存')).replaceAll(',', ''));
      if (!enabled(input) || !price || price !== item.price || range.length !== 2 || !range[0] || !range[1] ||
          price < range[0] || price > range[1] || !Number.isInteger(available) || available < 1)
        return fail('存在库存不足、价格变动或需额外降价的 SKU，已停止提交。');
      stock += available;
      prices.push({ input, price });
    }
    if (stock !== item.stock) return fail('库存有变化，请重新筛选。');
  }
  if (phase === 'fill') {
    for (const { input, price } of prices) {
      if (input.value && rawMoney(input.value) !== price) return fail('活动价已被修改，已停止填价。');
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, (price / 100).toFixed(2));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
    }
    return { filled: prices.length };
  }
  if (prices.some(({ input, price }) => rawMoney(input.value) !== price)) return fail('活动价回读不一致，未提交。');
  const submit = button('提交');
  if (!submit?.dataset.uid?.startsWith('productform:')) return fail('未找到唯一提交按钮。');
  return click(submit);
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const prefix = 'tk-campaign:';
export function campaignCommand({ operation, origin, name, campaign }) {
  if (!campaign || typeof campaign !== 'object') return null;
  const { title, page, token, ids } = campaign;
  const base = { origin, name, operation };
  if (['campaign-preview', 'campaign-scan'].includes(operation) && typeof title === 'string' && title.trim() && title.length <= 320 &&
      Number.isInteger(page) && page > 0 && page <= 25)
    return { ...base, campaign: { title, page } };
  if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/.test(token)) return null;
  if (operation === 'campaign-continue') return { ...base, campaign: { token } };
  if (['campaign-submit', 'campaign-apply'].includes(operation) && Array.isArray(ids) && ids.length && ids.length <= 50 &&
      new Set(ids).size === ids.length && ids.every(id => typeof id === 'string' && /^\d{12,22}$/.test(id)))
    return { ...base, campaign: { token, ids } };
  return null;
}

// Only a preview made by this workbench, in this shop and tab, can be used once for submission.
export async function runCampaign(api, payload, check, callerId, scope) {
  const { origin, name, operation, campaign } = payload;
  const storage = api.storage.session;
  if (!Number.isInteger(callerId) || !storage) return { error: '请从已连接的工作台发起报名。' };
  const scan = operation === 'campaign-scan';
  const apply = operation === 'campaign-apply';
  const batch = scan || apply;
  const preview = scan || operation === 'campaign-preview';
  const submit = apply || operation === 'campaign-submit';
  const slot = prefix + callerId;
  const token = scan ? crypto.randomUUID() : campaign.token;
  const key = batch ? slot + ':' + token : slot;
  const owner = JSON.stringify([scope?.tenantId, scope?.userId, scope?.identify]);
  const state = preview ? { origin, name, owner, title: campaign.title, page: campaign.page } : (await storage.get(key))[key];
  if (!state || (!preview && (state.owner !== owner || state.origin !== origin || state.name !== name || state.token !== campaign.token ||
      Date.now() >= state.expires || submit !== !!state.products)))
    return { error: '报名清单已变更或过期，请重新筛选。' };
  const shop = { origin, name, region: 'MX', sandbox: /^SANDBOX_MX/i.test(name) };
  const deadline = Date.now() + 75000;
  let attempted = false;
  let stepDocument;
  let created;
  async function openPage(path) {
    const tab = await api.tabs.create({ url: origin + path + '?shop_region=MX', active: !batch });
    created = tab.id;
    state.tabId = tab.id;
    delete state.documentId;
  }
  async function step(phase, args = {}, timeout = 12000) {
    if (Date.now() >= deadline) throw Error('页面读取超时，请重新筛选。');
    const stop = Math.min(Date.now() + timeout, deadline);
    do {
      await check();
      const tab = await api.tabs.get(state.tabId);
      if (isTiktokSellerLoginUrl(tab.pendingUrl || tab.url)) throw Error('请先登录 TikTok Shop 商家后台。');
      if (!tab.url || tab.url === 'about:blank' || tab.pendingUrl || tab.status === 'loading') { await pause(250); continue; }
      if (tab.incognito || new URL(tab.url).origin !== origin) throw Error('商家页面已切换，请重新识别。');
      const [response] = await api.scripting.executeScript({
        target: { tabId: state.tabId, ...(state.documentId ? { documentIds: [state.documentId] } : { frameIds: [0] }) },
        world: 'ISOLATED', func: campaignPage, args: [{ phase, origin, name, id: state.id, title: state.title, ...args }],
      });
      if (response?.frameId !== 0 || !response.documentId || !response.result) throw Error('无法核对商家页面。');
      stepDocument = response.documentId;
      const result = response.result;
      if (result.error) throw Error(result.error);
      if (!result.wait && !result.navigate) return result;
      await pause(result.navigate ? 1100 : 300);
    } while (Date.now() < stop);
    throw Error('当前活动未找到可用的在线报名表，请在商家后台核对。');
  }
  async function move(page) {
    const result = await step('turn', { page });
    if (!result.ready) await pause(650);
    return step('list', { page });
  }
  async function save(products) {
    const ticket = scan ? token : crypto.randomUUID();
    await storage.set({ [key]: { ...state, token: ticket, expires: Date.now() + (scan ? 45 : 15) * 60000,
      products: products?.map(({ id, price, stock, page }) => ({ id, price, stock, page })) || null } });
    return ticket;
  }
  try {
    if (preview) {
      await check();
      if (!scan) await storage.remove(key);
      else if (storage.getKeys) {
        const keys = (await storage.getKeys()).filter(k => k.startsWith(prefix) && k.slice(prefix.length).includes(':'));
        if (keys.length) {
          const saved = await storage.get(keys);
          const expired = keys.filter(k => saved[k]?.expires <= Date.now());
          if (expired.length) await storage.remove(expired);
        }
      }
      await openPage('/promotion/campaign-tools/all');
      await step('open', { page: state.page });
      state.id = (await step('detail')).id;
    } else if (apply) {
      await check();
      if (campaign.ids.some(id => !state.products.some(i => i.id === id)))
        return { error: '商品已处理或不在本次清单中，请重新筛选。' };
      // Consume before any write. A delayed or lost response must not cause a second submission.
      const remaining = state.products.filter(i => !campaign.ids.includes(i.id));
      if (remaining.length) await storage.set({ [key]: { ...state, products: remaining } });
      else await storage.remove(key);
      await openPage('/promotion/campaign/detail/' + state.id);
      if ((await step('detail')).id !== state.id) throw Error('活动已变化，请重新筛选。');
      if ((await step('method')).terms) throw Error('需要在平台确认活动条款。');
      await step('list', {}, 22000);
      state.documentId = stepDocument;
    } else {
      await api.tabs.update(state.tabId, { active: true });
    }
    const context = { shop, title: state.title, id: state.id };
    if (!submit) {
      if ((await step('method')).terms) return { ...context, token: scan ? undefined : await save(), terms: true };
      const products = [];
      const excluded = {};
      const seen = new Set();
      let partial = false;
      for (let page = 1; page <= 25; page++) {
        const list = page === 1 ? await step('list', { page }) : await move(page);
        if (list.count !== 0) throw Error('报名页已有选择，请重新筛选。');
        if (page === 1) state.documentId = stepDocument;
        for (const item of list.rows) {
          if (seen.has(item.id)) throw Error('商品分页发生变化，请重新筛选。');
          seen.add(item.id);
          if (item.reason) excluded[item.reason] = (excluded[item.reason] || 0) + 1;
          else products.push(item);
        }
        partial = list.next;
        if (!list.next) break;
      }
      if (!scan && products.length) await move(1);
      const token = products.length ? await save(products) : undefined;
      if (!scan) await api.tabs.update(callerId, { active: true });
      return { ...context, products, token, excluded, partial };
    }
    const items = campaign.ids.map(id => state.products.find(item => item.id === id));
    if (items.some(i => !i)) return { error: '商品不在本次报名清单中。' };
    if (!apply) await storage.remove(key);
    let count = 0;
    const pages = [...new Set(items.map(item => item.page))].sort((a, b) => a - b);
    for (const page of pages) {
      const list = await move(page);
      if (list.count !== count) throw Error('后台勾选已变化，请重新筛选。');
      count += (await step('pick', { page, items })).picked;
      await pause(350);
    }
    await step('add', { page: pages.at(-1), items });
    await step('fill', { items });
    await pause(600);
    attempted = true;
    await step('submit', { items });
    await step('confirm', { items });
    const receipt = await step('result');
    let confirmed = [];
    try {
      await step('review', {}, 3000);
      confirmed = (await step('records', { items }, 6000)).confirmed;
    } catch { /* A positive receipt remains valid when the detail page has not refreshed yet. */ }
    if (!apply) await api.tabs.update(callerId, { active: true }).catch(() => {});
    return { ...context, ...receipt, confirmed, ids: campaign.ids };
  } catch (error) {
    if (error.message.includes('未提交') || error.message.includes('未确认') || error.message.includes('报名预览'))
      return { error: error.message };
    return { error: attempted ? '尚未核实报名结果，请先到活动管理核对，避免重复提交。' :
      /[\u4e00-\u9fff]/u.test(error.message) ? error.message.slice(0, 130) : '报名页已变化或关闭，请重新筛选。' };
  } finally {
    // Only close the temporary tab created for this scan, never a pre-existing seller tab.
    if (batch && created) {
      const tab = await api.tabs.get(created).catch(() => null);
      const url = tab?.pendingUrl || tab?.url;
      if (tab && !tab.active && (!url || url === 'about:blank' || isTiktokSellerLoginUrl(url) ||
          url.startsWith(origin + '/promotion/campaign/') || url.startsWith(origin + '/promotion/campaign-tools/all')))
        await api.tabs.remove(created).catch(() => {});
    }
  }
}
