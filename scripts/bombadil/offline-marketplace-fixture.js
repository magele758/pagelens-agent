import { commercialDifferences, commercialPlan, sourceVariants } from '../../extension/skills/tiktok-mx-draft/tiktok-mx-commerce.mjs';

export const XHS_LAST_REPORT_KEY = 'pagelens.xhs.lastReport.v1';
export const XHS_OUTREACH_LEDGER_KEY = 'pagelens.xhs.outreachLedger.v1';
export const XHS_MARKETING_GOAL_KEY = 'pagelens.xhs.marketingGoal.v1';
export const HOSTED_CONFIG_KEY = 'pagelens.temuHosted.config';
export const HOSTED_STATE_KEY = 'pagelens.temuHosted.state';
export const MX_APPROVAL_KEY = 'agentMxApprovalWatch';

const TEMU_CATEGORY_1001_GZ_BASE64 =
  'H4sIAAAAAAAAE4tWMjQwMFTSUXqxf8LTrhVPdvQ969j+dMm051NWPJ3cqKQTHQ1SYISp4MmeiS+nb0JVZgxX9mzueiWd6NhYHbC4iZKO0vOJc57s2ft03mqwOAgAAIi8xK57AAAA';

const TEMU_ORIGINS = [
  { country: '中国大陆', aliases: ['China', 'CN'], regions: ['浙江省', '广东省', '江苏省'] },
  { country: '美国', aliases: ['United States', 'USA', 'US'], regions: [] },
];

const TEMU_ROOTS = [
  ['1001', '运动与户外用品', false],
];

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function decodeBase64Bytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createOfflineResponse(body, { status = 200, contentType = 'application/json' } = {}) {
  if (typeof Response === 'function') {
    return new Response(body, { status, headers: { 'content-type': contentType } });
  }
  const textBody = typeof body === 'string' ? body : '';
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => textBody,
    json: async () => JSON.parse(textBody),
  };
}

export function serveOfflineTemuTaxonomy(url) {
  let pathname = '';
  try {
    const parsed = new URL(url, globalThis.location?.href || 'https://fixture.invalid/');
    if (!['127.0.0.1', 'localhost', 'fixture.invalid'].includes(parsed.hostname)) return null;
    pathname = parsed.pathname;
  } catch {
    return null;
  }
  if (pathname.endsWith('/taxonomy/origins.json')) {
    return createOfflineResponse(JSON.stringify(TEMU_ORIGINS));
  }
  if (pathname.endsWith('/taxonomy/roots.json')) {
    return createOfflineResponse(JSON.stringify(TEMU_ROOTS));
  }
  if (pathname.endsWith('/taxonomy/category-1001.json.gz')) {
    const bytes = decodeBase64Bytes(TEMU_CATEGORY_1001_GZ_BASE64);
    if (typeof Response === 'function' && typeof ReadableStream === 'function') {
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(bytes);
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/gzip' } });
    }
    return createOfflineResponse(bytes, { contentType: 'application/gzip' });
  }
  return null;
}

export function installOfflineIdbShim(onPut) {
  if (typeof globalThis.indexedDB !== 'undefined') return;
  const databases = new Map();
  globalThis.IDBKeyRange ??= {
    bound(lower, upper) {
      return { lower, upper };
    },
  };
  const fire = (req, result) => {
    req.result = result;
    queueMicrotask(() => req.onsuccess?.({ target: req }));
  };
  const makeDb = name => {
    let stores = databases.get(name);
    const created = !stores;
    if (!stores) {
      stores = new Map();
      databases.set(name, stores);
    }
    const db = {
      objectStoreNames: { contains: storeName => stores.has(storeName) },
      createObjectStore(storeName) {
        if (!stores.has(storeName)) stores.set(storeName, new Map());
        return {};
      },
      close() {},
      transaction(storeName) {
        const map = stores.get(storeName) || new Map();
        const tx = { oncomplete: null, onerror: null };
        tx.objectStore = () => ({
          get(key) {
            const req = { result: undefined, onsuccess: null, onerror: null };
            fire(req, map.has(key) ? structuredClone(map.get(key)) : undefined);
            return req;
          },
          put(value, key) {
            map.set(key, structuredClone(value));
            onPut?.(key, value);
            queueMicrotask(() => tx.oncomplete?.({ target: tx }));
            return {};
          },
          delete(key) {
            map.delete(key);
            queueMicrotask(() => tx.oncomplete?.({ target: tx }));
            return {};
          },
          getAllKeys(range) {
            const req = { result: [], onsuccess: null, onerror: null };
            const keys = [...map.keys()].filter(k => !range || (k >= range.lower && k <= range.upper)).sort();
            fire(req, keys);
            return req;
          },
          getAll(range) {
            const req = { result: [], onsuccess: null, onerror: null };
            const vals = [...map.entries()]
              .filter(([k]) => !range || (k >= range.lower && k <= range.upper))
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([, v]) => structuredClone(v));
            fire(req, vals);
            return req;
          },
        });
        return tx;
      },
    };
    return { db, created };
  };
  globalThis.indexedDB = {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      const { db, created } = makeDb(name);
      req.result = db;
      queueMicrotask(() => {
        if (created) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

export function createXhsSeed(now = Date.now()) {
  const goal = '向跨境卖家演示离线表单核对工具';
  const report = {
    ok: true,
    marketingGoal: goal,
    scannedNotes: 3,
    qualifiedNotes: 3,
    hotTopics: [{ topic: '广告投放', count: 2 }, { topic: '多SKU上架', count: 2 }],
    leads: [
      {
        userId: 'leadAlpha01',
        nickname: '安娜运营',
        role: 'commenter',
        tier: 'high',
        intentScore: 91,
        profileUrl: 'https://www.xiaohongshu.com/user/profile/leadAlpha01',
        sourceNoteId: 'noteA001',
        sourceNoteTitle: '跨境铺货广告投放避坑清单',
        sourceNoteUrl: 'https://www.xiaohongshu.com/explore/noteA001',
        commentExcerpt: '请问广告CPC太高了，这套排查方法多少钱？',
        matchedTopic: '广告投放',
        intentKeywords: ['请问', '多少钱'],
        aiAnalyzed: true,
        matchReason: 'LeadA专属理由：关注广告CPC与费用对比',
      },
      {
        userId: 'leadBeta02',
        nickname: '小林上架',
        role: 'author',
        tier: 'high',
        intentScore: 86,
        profileUrl: 'https://www.xiaohongshu.com/user/profile/leadBeta02',
        sourceNoteId: 'noteB002',
        sourceNoteTitle: '新手跨境多SKU上架表格整理心得',
        sourceNoteUrl: 'https://www.xiaohongshu.com/explore/noteB002',
        commentExcerpt: '每次手动整理SKU和主图太慢了，求教自动化上架步骤',
        matchedTopic: '多SKU上架',
        intentKeywords: ['求教', '上架'],
        aiAnalyzed: true,
        matchReason: 'LeadB专属理由：作者希望提效多SKU上架',
      },
      {
        userId: 'leadCool03',
        nickname: '老周冷却',
        role: 'commenter',
        tier: 'medium',
        intentScore: 68,
        profileUrl: 'https://www.xiaohongshu.com/user/profile/leadCool03',
        sourceNoteId: 'noteC003',
        sourceNoteTitle: '跨境电商日常复盘笔记',
        sourceNoteUrl: 'https://www.xiaohongshu.com/explore/noteC003',
        commentExcerpt: '这套流程怎么选更省心',
        matchedTopic: '流程对比',
        intentKeywords: ['怎么选'],
      },
    ],
    details: [
      {
        noteId: 'noteA001',
        title: '跨境铺货广告投放避坑清单',
        url: 'https://www.xiaohongshu.com/explore/noteA001',
        matchedTopic: '广告投放',
        content: '对比了三条广告出价和搜索词排查记录',
      },
      {
        noteId: 'noteB002',
        title: '新手跨境多SKU上架表格整理心得',
        url: 'https://www.xiaohongshu.com/explore/noteB002',
        matchedTopic: '多SKU上架',
        content: '记录了用多规格表格整理SKU、价格和库存的细节',
      },
      {
        noteId: 'noteC003',
        title: '跨境电商日常复盘笔记',
        url: 'https://www.xiaohongshu.com/explore/noteC003',
        matchedTopic: '流程对比',
        content: '对比两套日常运营复盘流程',
      },
    ],
  };
  const ledger = {
    version: 1,
    entries: [],
    reachedUsers: {
      leadCool03: { cooldownUntil: now + 5 * 86400_000, lastMode: 'live_send' },
    },
  };
  return { goal, report, ledger };
}

export function handleXhsDmModelCompletion(sysText, userText) {
  if (!/只输出\s*JSON|advice.*question|小红书.*私信/iu.test(sysText + ' ' + userText)) return null;
  let result;
  if (userText.includes('跨境铺货广告投放避坑清单') || userText.includes('CPC')) {
    result = {
      advice: '先把高点击低转化的搜索词单列出来核对单次成本。',
      question: '现在主要是单次点击偏贵还是落地转化低？',
    };
  } else if (userText.includes('新手跨境多SKU上架表格整理心得') || userText.includes('多SKU')) {
    result = {
      advice: '先拿一款多规格商品把SKU和库存分列核对再复用模板。',
      question: '你更耗时的是整理表格还是逐项核对规格？',
    };
  } else {
    result = {
      advice: '先把最常重复的步骤拆成小清单逐步试用。',
      question: '你目前最想先优化哪一步操作？',
    };
  }
  return createOfflineResponse(JSON.stringify({
    choices: [{ message: { content: JSON.stringify(result) } }],
  }));
}

export function createXhsController(syncDataset) {
  const xhsSeed = createXhsSeed();
  const leadsById = new Map(xhsSeed.report.leads.map(lead => [lead.userId, lead]));
  const telemetry = {
    realSendCount: 0,
    externalFetchCount: 0,
    ledgerWriteCount: 0,
    crmOutcomeWriteCount: 0,
    draftPrefillCount: 0,
    prefilledHistory: [],
  };
  const chatDrafts = new Map();

  function executeScript({ tab, func, args }) {
    const fnName = func?.name || '';
    const fnSrc = typeof func === 'function' ? func.toString() : '';
    if (fnName === 'prefillXhsChatDraft' || fnSrc.includes('xhs-im-input-bar-editor')) {
      const arg = args?.[0] || {};
      const expectedUrl = `https://www.xiaohongshu.com/chat?openUid=${arg.targetUserId}`;
      if (tab?.url !== expectedUrl) {
        return [{ frameId: 0, documentId: tab?.documentId || 'xhs-doc', result: { ok: false, sent: false, error: '私信地址与目标用户不一致。' } }];
      }
      const expectedLead = leadsById.get(arg.targetUserId);
      if (!expectedLead || expectedLead.nickname !== arg.targetNickname) {
        return [{ frameId: 0, documentId: tab?.documentId || 'xhs-doc', result: { ok: false, sent: false, error: '当前会话昵称与目标用户不一致。' } }];
      }
      if (arg.probeOnly) {
        return [{ frameId: 0, documentId: tab?.documentId || 'xhs-doc', result: { ok: true, ready: true, sent: false } }];
      }
      const prev = chatDrafts.get(arg.targetUserId) || '';
      if (prev && prev !== arg.message) {
        return [{ frameId: 0, documentId: tab?.documentId || 'xhs-doc', result: { ok: false, sent: false, error: '私信输入框已有其他草稿，已保留原文。' } }];
      }
      const unchanged = prev === arg.message;
      chatDrafts.set(arg.targetUserId, arg.message);
      telemetry.draftPrefillCount += 1;
      telemetry.prefilledHistory.push({
        userId: arg.targetUserId,
        nickname: arg.targetNickname,
        message: arg.message,
      });
      syncDataset();
      return [{
        frameId: 0,
        documentId: tab?.documentId || 'xhs-doc',
        result: { ok: true, prefilled: true, unchanged, sent: false },
      }];
    }
    if (fnName === 'executeXhsOutreachAction' || fnSrc.includes('mode === "send"')) {
      const arg = args?.[0] || {};
      if (arg.mode === 'send') {
        telemetry.realSendCount += 1;
        syncDataset();
        return [{ frameId: 0, documentId: tab?.documentId || 'xhs-doc', result: { ok: false, sent: false, error: 'Offline fixture blocks live send.' } }];
      }
      return [{ frameId: 0, documentId: tab?.documentId || 'xhs-doc', result: { ok: true, prefilled: true, sent: false } }];
    }
    return null;
  }

  return { xhsSeed, telemetry, executeScript };
}

export function createMarketplaceSeed(now = Date.now()) {
  return {
    [HOSTED_CONFIG_KEY]: {
      dataSource: 'geekbi',
      keywords: ['insulated bottle'],
      count: 2,
      skcs: 2,
      minutes: 20,
      marginPct: 20,
      root: '/offline/temu-hosted',
      approved: false,
      sellerDefaults: { price: '68', quantity: '25' },
    },
    [HOSTED_STATE_KEY]: {
      id: 'hosted-seed-1',
      status: 'review',
      output: '/offline/temu-hosted-out',
      products: [{
        title: 'Hosted Bottle Kit',
        folder: 'bottle-kit',
        state: '已保存',
        temu: { status: 'needs-review' },
        shopee: { phase: 'needs-review' },
      }],
    },
    [MX_APPROVAL_KEY]: {
      enabled: true,
      watches: [{
        key: 'mx:7701',
        productId: '7701',
        title: 'Botella Termica 500ml',
        mode: 'publish_draft',
        state: 'watching',
        lastStatus: 'under_review',
        lastCheckedAt: now - 60_000,
        expiresAt: now + 3600_000,
      }],
    },
  };
}

export function createMarketplaceController({ local, syncDataset, notifyStorageChanged }) {
  const telemetry = {
    externalFetchCount: 0,
    shopeeSubmitCount: 0,
    shopeeBlockedSkuCount: 0,
    temuSubmitCount: 0,
    temuBlockedSkuCount: 0,
    hostedRunCount: 0,
    hostedRetryCount: 0,
    tiktokSubmitCount: 0,
    tiktokBlockedSkuCount: 0,
    mxApprovalCancelCount: 0,
    productSaveCount: 0,
    boundSkus: { shopee: [], temu: [], tiktok: [] },
    lastTiktokError: '',
  };

  const shopeeDirs = {
    '/offline/shopee-valid': {
      ok: true,
      root: '/offline/shopee-valid',
      directoryName: 'shopee-valid',
      issues: [],
      products: [{
        folder: 'shirt-valid',
        title: 'Shopee Linen Shirt',
        input: {
          title: 'Shopee Linen Shirt',
          description: 'Breathable linen shirt for cross-border store',
          sku: 'SHP-SHIRT-01',
          category: '服饰 > 男装 > 衬衫',
          weight: '0.4',
          variant: {
            name: '规格',
            options: [
              { option: 'Red M', sku: 'SHP-RED-M', price: '129', quantity: '12' },
              { option: 'Blue L', sku: 'SHP-BLUE-L', price: '139', quantity: '8' },
            ],
          },
        },
      }],
    },
    '/offline/shopee-bad-sku': {
      ok: true,
      root: '/offline/shopee-bad-sku',
      directoryName: 'shopee-bad-sku',
      issues: [],
      products: [{
        folder: 'shirt-bad',
        title: 'Shopee Bad SKU Shirt',
        input: {
          title: 'Shopee Bad SKU Shirt',
          description: 'Mismatched SKU verification item',
          sku: 'SHP-BAD-01',
          category: '服饰 > 男装 > 衬衫',
          weight: '0.4',
          variant: {
            name: '规格',
            options: [
              { option: 'Missing XL', sku: 'SHP-MISS-XL', price: '149', quantity: '5' },
            ],
          },
        },
      }],
    },
  };

  const temuDirs = {
    '/offline/temu-multi': {
      ok: true,
      root: '/offline/temu-multi',
      directoryName: 'temu-multi',
      issues: [],
      products: [
        {
          folder: 'bottle-a',
          title: 'Temu Insulated Bottle',
          input: {
            title: 'Temu Insulated Bottle',
            description: 'Double-wall insulated sports bottle 500ml',
            categoryPath: ['运动与户外用品', '运动与户外休闲用品', '运动杯'],
            variantGroups: [{ name: '颜色', options: [{ value: '黑色' }, { value: '白色' }] }],
            skus: [
              { sellerSku: 'BOTTLE-BLK-500', skuCode: 'BOTTLE-BLK-500', options: { 颜色: '黑色' }, price: '39.9', quantity: '20' },
              { sellerSku: 'BOTTLE-WHT-500', skuCode: 'BOTTLE-WHT-500', options: { 颜色: '白色' }, price: '41.9', quantity: '15' },
            ],
          },
        },
        {
          folder: 'mat-b',
          title: 'Temu Yoga Mat',
          input: {
            title: 'Temu Yoga Mat',
            description: 'Non-slip 6mm TPE yoga mat',
            categoryPath: ['运动与户外用品', '运动与户外休闲用品', '瑜伽垫'],
            variantGroups: [{ name: '颜色', options: [{ value: '绿色' }] }],
            skus: [
              { sellerSku: 'MAT-GRN-6MM', skuCode: 'MAT-GRN-6MM', options: { 颜色: '绿色' }, price: '59.0', quantity: '18' },
            ],
          },
        },
        {
          folder: 'bad-sku-c',
          title: 'Temu Bad SKU Mug',
          input: {
            title: 'Temu Bad SKU Mug',
            description: 'Mug with mismatched seller SKU row',
            categoryPath: ['运动与户外用品', '运动与户外休闲用品', '运动杯'],
            variantGroups: [{ name: '颜色', options: [{ value: '缺失色' }] }],
            skus: [
              { sellerSku: 'MISSING-SKU-999', skuCode: 'MISSING-SKU-999', options: { 颜色: '缺失色' }, price: '29.0', quantity: '5' },
            ],
          },
        },
      ],
    },
  };

  const shopeeTabs = new Map();
  const temuTabs = new Map();
  let nextShopeeItemId = 88001;
  let nextTemuDraftId = 9461;
  const submittedTiktokDrafts = new Set();
  const inflightTiktokDrafts = new Set();

  function getShopeeForm(tab) {
    let form = shopeeTabs.get(tab.id);
    if (!form) {
      form = {
        fields: Object.fromEntries(
          ['title', 'description', 'price', 'quantity', 'weight', 'width', 'length', 'height', 'shipDays', 'sku', 'batchQuantity']
            .map(key => [key, { selector: '#' + key, value: '' }]),
        ),
        category: null,
        categoryReady: false,
        variant: { enable: '#enable', options: [], rows: [] },
        busy: false,
        accepted: false,
        submitted: false,
        itemId: null,
      };
      shopeeTabs.set(tab.id, form);
    }
    return form;
  }

  function getTemuForm(tab) {
    let form = temuTabs.get(tab.id);
    if (!form) {
      form = {
        draftId: String(nextTemuDraftId++),
        site: '',
        category: [],
        title: '',
        enTitle: '',
        description: '',
        specValues: [],
        skuFields: [],
        skuRows: [],
        originFilled: false,
        stockVerified: false,
        countedSubmit: false,
        countedBlock: false,
      };
      temuTabs.set(tab.id, form);
    }
    return form;
  }

  function buildTemuSkuFields(specValues) {
    const skuFields = [];
    const skuRows = [];
    for (const color of specValues) {
      if (color === '缺失色') continue; // Simulate seller missing this SKU row so real replayTemuListing blocks it.
      const group = `sku-${color}`;
      skuRows.push({ id: group, labels: [color] });
      skuFields.push(
        {
          key: `productSkuMap.${group}.skuCode`,
          label: 'SKU货号',
          kind: 'text',
          required: false,
          value: '',
          skuGroup: group,
          skuMember: 'skuCode',
          rowLabels: [color],
        },
        {
          key: `productSkuMap.${group}.siteSupplierPriceMap.100`,
          label: '申报价格（CNY）',
          kind: 'text',
          required: true,
          value: '',
          skuGroup: group,
          skuMember: 'siteSupplierPriceMap.100',
          rowLabels: [color],
        },
      );
    }
    return { skuFields, skuRows };
  }

  function setLocalKey(key, value) {
    const oldValue = local[key];
    local[key] = structuredClone(value);
    notifyStorageChanged({ [key]: { oldValue, newValue: structuredClone(value) } });
  }

  async function handleRuntimeMessage(message) {
    const type = message?.type || '';
    if (type === 'pl.ptc.chooseDirectory') {
      const temuOpen = document.getElementById('temu-listing-dialog')?.open;
      return structuredClone(temuOpen ? temuDirs['/offline/temu-multi'] : shopeeDirs['/offline/shopee-valid']);
    }
    if (type === 'pl.ptc.readDirectory') {
      const dir = shopeeDirs[message.path] || temuDirs[message.path];
      if (!dir) return { ok: false, error: `离线夹具未配置目录：${message.path}` };
      return structuredClone(dir);
    }
    if (type === 'pl.hosted.shop') {
      return { ok: true, value: { name: 'Fixture Shopee #42' } };
    }
    if (type === 'pl.hosted.replayHistory') {
      return { ok: true, value: [] };
    }
    if (type === 'pl.hosted.run' || type === 'pl.hosted.schedule') {
      telemetry.hostedRunCount += 1;
      syncDataset();
      await delay(140);
      setLocalKey(HOSTED_CONFIG_KEY, { ...(local[HOSTED_CONFIG_KEY] || {}), ...(message.config || {}) });
      setLocalKey(HOSTED_STATE_KEY, {
        ...(local[HOSTED_STATE_KEY] || {}),
        status: 'done',
        detail: `离线托管完成（第 ${telemetry.hostedRunCount} 次执行）`,
      });
      return { ok: true, value: { ok: true } };
    }
    if (type === 'pl.hosted.retry') {
      telemetry.hostedRetryCount += 1;
      syncDataset();
      await delay(140);
      setLocalKey(HOSTED_STATE_KEY, {
        ...(local[HOSTED_STATE_KEY] || {}),
        status: 'review',
        detail: `离线重填 ${message.platform} 完成（第 ${telemetry.hostedRetryCount} 次）`,
      });
      return { ok: true, value: { ok: true } };
    }
    if (type === 'pl.hosted.stop') {
      await delay(60);
      setLocalKey(HOSTED_STATE_KEY, { ...(local[HOSTED_STATE_KEY] || {}), status: 'stopped', detail: '已停止托管' });
      return { ok: true, value: { ok: true } };
    }
    if (type === 'pl.mxApproval.get') {
      return { ok: true, state: structuredClone(local[MX_APPROVAL_KEY]) };
    }
    if (type === 'pl.mxApproval.setEnabled') {
      await delay(80);
      const next = { ...(local[MX_APPROVAL_KEY] || { watches: [] }), enabled: Boolean(message.enabled) };
      setLocalKey(MX_APPROVAL_KEY, next);
      return { ok: true, state: structuredClone(next) };
    }
    if (type === 'pl.mxApproval.cancel') {
      telemetry.mxApprovalCancelCount += 1;
      syncDataset();
      await delay(120);
      const current = structuredClone(local[MX_APPROVAL_KEY] || { enabled: true, watches: [] });
      for (const watch of current.watches) {
        if (watch.key === message.key) {
          watch.state = 'cancelled';
          watch.finishedAt = Date.now();
        }
      }
      setLocalKey(MX_APPROVAL_KEY, current);
      return { ok: true, state: current };
    }
    return null;
  }

  async function executeScript({ tab, func, args }) {
    const fnName = func?.name || '';
    const fnSrc = typeof func === 'function' ? func.toString() : '';
    const docId = tab?.documentId || `doc-${tab?.id || 0}`;

    // 1. Product capture on retail tabs (Amazon / Temu)
    if (fnName === 'readAmazonProduct' || fnSrc.includes('productTitle') && tab?.url?.includes('amazon.com')) {
      return [{
        frameId: 0,
        documentId: docId,
        result: {
          title: 'Amazon Vacuum Flask 500ml',
          description: 'Stainless steel travel flask',
          brand: 'HydroMock',
          category: 'Sports & Outdoors > Water Bottles',
          countryOfOrigin: 'China',
          price: { amount: '24.99', currency: 'USD', display: '$24.99' },
          images: ['https://m.media-amazon.com/images/I/mock-flask-1.jpg'],
          detailImages: [],
          variantGroups: [{ name: 'Color', options: [{ value: 'Black' }, { value: 'White' }] }],
          skus: [
            { id: 'AMZ-BLK-S', options: { Color: 'Black' }, price: { amount: '24.99', currency: 'USD' }, inventory: [{ quantity: '15' }] },
            { id: 'AMZ-WHT-M', options: { Color: 'White' }, price: { amount: '26.99', currency: 'USD' }, inventory: [{ quantity: '10' }] },
          ],
        },
      }];
    }
    if (fnName === 'readTemuProduct' || tab?.url?.includes('www.temu.com')) {
      return [{
        frameId: 0,
        documentId: docId,
        result: {
          title: 'Temu Ceramic Travel Mug',
          description: 'Insulated ceramic travel mug with lid',
          brand: 'TemuMock',
          category: 'Home & Kitchen > Drinkware',
          countryOfOrigin: 'China',
          price: { amount: '16.50', currency: 'CAD', display: 'CA$16.50' },
          images: ['https://img.kwcdn.com/product/mock-mug-1.jpg'],
          detailImages: [],
          variantGroups: [{ name: 'Color', options: [{ value: 'Slate' }, { value: 'Cream' }] }],
          skus: [
            { id: 'TMU-MUG-BLK', options: { Color: 'Slate' }, price: { amount: '16.50', currency: 'CAD' }, inventory: [{ quantity: '30' }] },
            { id: 'TMU-MUG-WHT', options: { Color: 'Cream' }, price: { amount: '17.50', currency: 'CAD' }, inventory: [{ quantity: '22' }] },
          ],
        },
      }];
    }

    // 2. Shopee Seller Virtual Tab
    if (tab?.url?.startsWith('https://seller.shopee.cn/')) {
      const form = getShopeeForm(tab);
      if (fnName === 'plWaitFor' || fnSrc.includes('MutationObserver') && args?.[0]?.selector) {
        return [{ frameId: 0, documentId: docId, result: { ok: true, found: true } }];
      }
      if (fnName === 'readPage' || fnSrc.includes('categoryRecommendations')) {
        return [{
          frameId: 0,
          documentId: docId,
          result: {
            url: tab.url,
            modal: null,
            validation: [],
            unscopedValidation: [],
            missingRequired: 0,
            requiredIssues: [],
            category: form.category,
            categoryReady: form.categoryReady,
            recommendation: null,
            categoryRecommendations: [],
            recommendations: ['服饰 > 男装 > 衬衫'],
            options: [],
            optionOwner: null,
            optionSearch: null,
            fields: structuredClone(form.fields),
            attributes: [],
            image: { count: 0, cover: false, readyCount: 0, pendingCount: 0, coverReady: false, selector: '#cover' },
            variant: structuredClone(form.variant),
          },
        }];
      }
      if (fnName === 'clickCategoryRecommendation' || fnSrc.includes('clickCategoryRecommendation')) {
        form.category = args?.[1] || '服饰 > 男装 > 衬衫';
        form.categoryReady = true;
        return [{ frameId: 0, documentId: docId, result: { ok: true, clicked: true } }];
      }
      if (fnName === 'clickListingControl' || fnSrc.includes('clickListingControl') || args?.[0]?.action === 'variant-enable') {
        const req = args?.[0] || {};
        if (req.action === 'variant-enable' || req.selector === '#enable') {
          form.variant.enable = null;
          form.fields.variantName = { selector: '#variantName', value: '' };
          form.fields.variantOption = { selector: '#variantOption', value: '' };
        }
        return [{ frameId: 0, documentId: docId, result: { ok: true, clicked: true } }];
      }
      if (fnName === 'writeListingVariant' || fnSrc.includes('writeListingVariant')) {
        const req = args?.[0] || {};
        if (req.kind === 'name' && req.name) {
          form.variant.enable = null;
          form.fields.variantName = { selector: '#variantName', value: req.name };
        }
        if (req.kind === 'option' && req.option) {
          const opt = req.option;
          if (!form.variant.options.includes(opt)) form.variant.options.push(opt);
          if (opt === 'Missing XL') {
            telemetry.shopeeBlockedSkuCount += 1;
            syncDataset();
          } else if (!form.variant.rows.some(r => r.option === opt)) {
            const safe = opt.replace(/\s+/g, '-');
            form.variant.rows.push({
              option: opt,
              price: '',
              quantity: '',
              sku: '',
              selectors: { price: `#row-${safe}-price`, quantity: `#row-${safe}-quantity`, sku: `#row-${safe}-sku` },
            });
          }
        }
        return [{ frameId: 0, documentId: docId, result: { ok: true, written: true } }];
      }
      if (fnName === 'queryDom' || (typeof args?.[0] === 'string' && args[0].startsWith('#'))) {
        const sel = args?.[0] || '';
        if (sel === '#cat-rec-0') {
          return [{ frameId: 0, documentId: docId, result: [{ tag: 'button', type: 'button', text: '服饰 > 男装 > 衬衫' }] }];
        }
        if (sel === '#enable') {
          return [{ frameId: 0, documentId: docId, result: [{ tag: 'button', type: 'button', text: '开启商品规格' }] }];
        }
        const isTextarea = sel === '#description';
        return [{ frameId: 0, documentId: docId, result: [{ tag: isTextarea ? 'textarea' : 'input', type: 'text', text: '' }] }];
      }
      if (fnName === 'plSetInputValue' || (args?.[0]?.selector?.startsWith?.('#') && 'value' in args[0])) {
        const { selector, value } = args[0];
        const key = selector.slice(1);
        if (form.fields[key]) {
          form.fields[key].value = String(value);
          if (key === 'title' && String(value).trim()) {
            form.category = '服饰 > 男装 > 衬衫';
            form.categoryReady = true;
          }
          return [{ frameId: 0, documentId: docId, result: { matches: true, value: String(value) } }];
        }
        for (const row of form.variant.rows) {
          for (const col of ['price', 'quantity', 'sku']) {
            if (row.selectors[col] === selector) {
              row[col] = String(value);
              return [{ frameId: 0, documentId: docId, result: { matches: true, value: String(value) } }];
            }
          }
        }
        return [{ frameId: 0, documentId: docId, result: { matches: false, error: 'field not found' } }];
      }
      if (fnName === 'sellerSubmitPage' || args?.[0]?.expectedUrl?.includes('seller.shopee.cn')) {
        const req = args?.[0] || {};
        if (req.action === 'list-receipts') {
          return [{ frameId: 0, documentId: docId, result: { stage: 'list-receipts', records: [], total: 0, page: 1, hasNext: false } }];
        }
        if (tab.url.includes('/portal/product/mtsku/list')) {
          if (form.itemId) {
            return [{ frameId: 0, documentId: docId, result: { stage: 'global-item', itemId: form.itemId } }];
          }
          return [{ frameId: 0, documentId: docId, result: { stage: 'global-list' } }];
        }
        if (req.action === 'prepare-create' || req.action === 'prepare-publish' || req.action === 'read') {
          return [{
            frameId: 0,
            documentId: docId,
            result: {
              stage: 'form',
              foreground: true,
              busy: form.busy,
              accepted: form.accepted,
              reviewOnly: false,
              fieldRejection: false,
              retryable: false,
              buttonReady: !form.busy && !form.accepted,
            },
          }];
        }
        if (req.action === 'create' || req.action === 'publish') {
          telemetry.shopeeSubmitCount += 1;
          telemetry.boundSkus.shopee = form.variant.rows.map(r => `${r.option}:${r.sku}:${r.price}:${r.quantity}`);
          syncDataset();
          if (!form.submitted) {
            form.submitted = true;
            form.busy = true;
            await delay(140);
            form.busy = false;
            form.accepted = true;
            form.itemId = String(nextShopeeItemId++);
            tab.url = 'https://seller.shopee.cn/portal/product/mtsku/list?cnsc_shop_id=42';
            tab.documentId = `shopee-list-${form.itemId}`;
          }
          return [{ frameId: 0, documentId: docId, result: { stage: 'clicked' } }];
        }
        return [{ frameId: 0, documentId: docId, result: { stage: 'form', foreground: true, busy: false, accepted: form.accepted, buttonReady: true } }];
      }
    }

    // 3. Temu Seller Virtual Tab
    if (tab?.url?.startsWith('https://agentseller.temu.com/')) {
      const form = getTemuForm(tab);
      const req = args?.[0] || {};
      if (fnName === 'temuStagePage' || req.siteId || req.kind === 'origin' || req.kind === 'next' || req.kind === 'select') {
        if (req.kind === 'select') {
          form.site = req.siteId || '美国站';
          form.category = req.category || [];
          return [{ frameId: 0, documentId: docId, result: { ok: true, merchantId: 'M-OFFLINE-1' } }];
        }
        if (req.kind === 'next') {
          await delay(140);
          tab.url = `https://agentseller.temu.com/goods/edit?productDraftId=${form.draftId}&from=menu&st_time=${Date.now()}`;
          tab.documentId = `temu-editor-${form.draftId}`;
          return [{ frameId: 0, documentId: docId, result: { ok: true } }];
        }
        if (req.kind === 'origin') {
          form.originFilled = true;
          return [{ frameId: 0, documentId: docId, result: { ok: true, status: 'filled' } }];
        }
        return [{ frameId: 0, documentId: docId, result: { ok: true, sites: ['美国站', '加拿大站'] } }];
      }
      if (fnName === 'temuApparelPage' || fnSrc.includes('temuApparelPage')) {
        return [{ frameId: 0, documentId: docId, result: { ok: true, rows: [] } }];
      }
      if (fnName === 'temuControls' || (req.scope && ['inspect', 'select', 'close', 'visibility'].includes(req.kind))) {
        if (req.kind === 'visibility') return [{ frameId: 0, documentId: docId, result: { ok: true, visible: true } }];
        if (req.kind === 'close') return [{ frameId: 0, documentId: docId, result: { ok: true } }];
        if (req.kind === 'select') return [{ frameId: 0, documentId: docId, result: { ok: true, changed: false, value: req.value } }];
        return [{
          frameId: 0,
          documentId: docId,
          result: {
            ok: true,
            fields: [{
              key: 'minorSpec.0.selectedRootSpecId',
              label: '父规格 1',
              kind: 'select',
              required: false,
              value: '颜色',
              options: [{ label: '颜色', value: 'color' }],
              locator: { adapter: 'mock' },
            }],
            unsupported: [],
            truncated: false,
          },
        }];
      }
      if (fnName === 'temuSensitivePage' || fnSrc.includes('temuSensitivePage')) {
        return [{ frameId: 0, documentId: docId, result: { ok: true, values: {} } }];
      }
      if (fnName === 'temuSpecPage' || Array.isArray(req.values) && Number.isInteger(req.parentIndex)) {
        if (req.kind === 'visibility') return [{ frameId: 0, documentId: docId, result: { ok: true, visible: true } }];
        form.specValues = [...req.values];
        const built = buildTemuSkuFields(form.specValues);
        form.skuFields = built.skuFields;
        form.skuRows = built.skuRows;
        if (form.specValues.includes('缺失色') && !form.countedBlock) {
          form.countedBlock = true;
          telemetry.temuBlockedSkuCount += 1;
          syncDataset();
        }
        return [{
          frameId: 0,
          documentId: docId,
          result: { ok: true, items: req.values.map(label => ({ label, status: 'filled' })) },
        }];
      }
      if (fnName === 'temuStockPage' || fnSrc.includes('temuStockPage')) {
        if (req.kind === 'visibility') return [{ frameId: 0, documentId: docId, result: { ok: true, visible: true } }];
        form.stockVerified = true;
        return [{ frameId: 0, documentId: docId, result: { ok: true, status: 'filled', verified: true } }];
      }
      if (fnName === 'temuDecorationPage' || fnSrc.includes('temuDecorationPage')) {
        form.description = String(req.description ?? form.description);
        return [{ frameId: 0, documentId: docId, result: { ok: true, status: 'filled', written: form.description } }];
      }
      if (fnName === 'temuEditorPage' || req.kind === 'inspect' || req.kind === 'write' || req.kind === 'visibility') {
        if (req.kind === 'visibility') return [{ frameId: 0, documentId: docId, result: { ok: true, visible: true } }];
        if (req.kind === 'write') {
          if (req.key === 'productName') form.title = String(req.value ?? '');
          else if (req.key === 'productEnName') form.enTitle = String(req.value ?? '');
          else if (req.key === 'productDescription') form.description = String(req.value ?? '');
          else {
            const skuField = form.skuFields.find(f => f.key === req.key);
            if (skuField) skuField.value = String(req.value ?? '');
          }
          const bound = form.skuRows.map(row => {
            const code = form.skuFields.find(f => f.skuGroup === row.id && f.skuMember === 'skuCode')?.value || '';
            const price = form.skuFields.find(f => f.skuGroup === row.id && f.skuMember === 'siteSupplierPriceMap.100')?.value || '';
            return `${row.labels.join('/')}:${code}:${price}`;
          }).filter(entry => !entry.endsWith('::'));
          if (bound.length && !form.countedSubmit && !form.specValues.includes('缺失色')) {
            form.countedSubmit = true;
            telemetry.temuSubmitCount += 1;
            telemetry.boundSkus.temu = bound;
            syncDataset();
          } else if (bound.length && !form.specValues.includes('缺失色')) {
            telemetry.boundSkus.temu = bound;
            syncDataset();
          }
          return [{ frameId: 0, documentId: docId, result: { ok: true, status: 'filled', value: String(req.value ?? '') } }];
        }
        const fields = [
          { key: 'productName', label: '商品名称', kind: 'text', required: true, value: form.title },
          { key: 'productEnName', label: '英文商品名称', kind: 'text', required: true, value: form.enTitle },
          { key: 'productDescription', label: '商品描述', kind: 'text', required: false, value: form.description },
          ...structuredClone(form.skuFields),
        ];
        return [{
          frameId: 0,
          documentId: docId,
          result: {
            ok: true,
            fields,
            skuRows: structuredClone(form.skuRows),
            uploads: [],
            issues: [],
            validation: [],
            truncated: false,
          },
        }];
      }
      // Generic fallback (e.g. temu-listing-panel check `func: () => true`)
      if (fnSrc.includes('return true') || fnSrc.includes('=> true')) {
        return [{ frameId: 0, documentId: docId, result: true }];
      }
    }
    return null;
  }

  function runTiktokMxOffline(command) {
    const sourceA = {
      title: 'JP Thermal Bottle 500ml',
      skus: [
        { id: 'JP-A1', options: ['Azul', 'M'], stock: 10, currency: 'JPY' },
        { id: 'JP-A2', options: ['Rojo', 'L'], stock: 6, currency: 'JPY' },
      ],
    };
    const listingA = {
      salesAndShipping: {
        brand: 'Sin marca',
        axis: 'Color',
        skus: [
          { sourceSkuId: 'JP-A1', option: 'Azul / M', stock: 10, priceMXN: 349 },
          { sourceSkuId: 'JP-A2', option: 'Rojo / L', stock: 6, priceMXN: 369 },
        ],
        packagedWeightGrams: 420,
        packageCm: { length: 24, width: 9, height: 9 },
        origins: {
          brand: { kind: 'estimated', basis: '原页未标品牌' },
          packagedWeightGrams: { kind: 'estimated', basis: '机身与包材重量估算' },
          'packageCm.length': { kind: 'estimated', basis: '外箱长度估算' },
          'packageCm.width': { kind: 'estimated', basis: '外箱宽度估算' },
          'packageCm.height': { kind: 'estimated', basis: '外箱高度估算' },
          'Azul / M.option': { kind: 'source', basis: '原页规格' },
          'Azul / M.stock': { kind: 'source', basis: '沿用来源库存' },
          'Azul / M.priceMXN': { kind: 'converted', basis: '汇率 0.12，日期 2026-12-15，来源离线测试' },
          'Rojo / L.option': { kind: 'source', basis: '原页规格' },
          'Rojo / L.stock': { kind: 'source', basis: '沿用来源库存' },
          'Rojo / L.priceMXN': { kind: 'converted', basis: '汇率 0.12，日期 2026-12-15，来源离线测试' },
        },
      },
    };
    const sourceB = {
      title: 'JP Insulated Tumbler 500ml',
      skus: [{ id: 'JP-B1', options: ['Negro', '500ml'], stock: 14, currency: 'JPY' }],
    };
    const listingB = {
      salesAndShipping: {
        brand: 'Sin marca',
        axis: 'Modelo',
        skus: [{ sourceSkuId: 'JP-B1', option: 'Negro / 500ml', stock: 14, priceMXN: 299 }],
        packagedWeightGrams: 360,
        packageCm: { length: 20, width: 8, height: 8 },
        origins: {
          brand: { kind: 'estimated', basis: '原页未标品牌' },
          packagedWeightGrams: { kind: 'estimated', basis: '机身与包材估算' },
          'packageCm.length': { kind: 'estimated', basis: '外箱长度估算' },
          'packageCm.width': { kind: 'estimated', basis: '外箱宽度估算' },
          'packageCm.height': { kind: 'estimated', basis: '外箱高度估算' },
          'Negro / 500ml.option': { kind: 'source', basis: '原页规格' },
          'Negro / 500ml.stock': { kind: 'source', basis: '沿用来源库存' },
          'Negro / 500ml.priceMXN': { kind: 'converted', basis: '汇率 0.12，日期 2026-12-15，来源离线测试' },
        },
      },
    };

    if (command === 'BAD-SKU') {
      const badSource = {
        title: 'JP Thermal Bottle Missing SKU',
        skus: [
          { id: 'JP-A1', options: ['Azul', 'M'], stock: 10, currency: 'JPY' },
          { id: 'JP-SKU-MISSING', options: ['Verde', 'XL'], stock: 4, currency: 'JPY' },
        ],
      };
      const badListing = structuredClone(listingA);
      badListing.salesAndShipping.skus = [listingA.salesAndShipping.skus[0]];
      try {
        sourceVariants(badSource);
        commercialPlan(badListing, badSource);
        return { ok: true, reply: '[TIKTOK-MX:UNEXPECTED]' };
      } catch (error) {
        telemetry.tiktokBlockedSkuCount += 1;
        telemetry.lastTiktokError = error.message;
        syncDataset();
        return { ok: false, reply: `[TIKTOK-MX:SKU-BLOCKED] ${error.message}` };
      }
    }

    const useB = command === 'VALID-B';
    const src = useB ? sourceB : sourceA;
    const listing = useB ? listingB : listingA;
    sourceVariants(src);
    const plan = commercialPlan(listing, src);
    const simulatedState = {
      brand: plan.brand,
      axes: [plan.axis === 'Color' ? '颜色' : plan.axis],
      axisLabels: [[plan.axis, plan.axis === 'Color' ? '颜色' : plan.axis]],
      options: plan.skus.map(s => [s.option]),
      skus: plan.skus.map(s => ({ label: s.option, stock: s.stock, priceMXN: s.priceMXN })),
      packagedWeightGrams: plan.packagedWeightGrams,
      dimensionsInCm: true,
      packageCm: { ...plan.packageCm },
    };
    const diffs = commercialDifferences(simulatedState, plan);
    if (diffs.length) {
      telemetry.tiktokBlockedSkuCount += 1;
      telemetry.lastTiktokError = 'Readback mismatch: ' + diffs.join(', ');
      syncDataset();
      return { ok: false, reply: `[TIKTOK-MX:SKU-BLOCKED] ${telemetry.lastTiktokError}` };
    }
    telemetry.boundSkus.tiktok = plan.skus.map(s => `${s.sourceSkuId}:${s.option}:${s.priceMXN}:${s.stock}`);
    syncDataset();
    if (command.startsWith('SUBMIT')) {
      const draftId = command.split(':')[1] || 'draft-01';
      if (submittedTiktokDrafts.has(draftId) || inflightTiktokDrafts.has(draftId)) {
        return { ok: true, delayed: false, reply: `[TIKTOK-MX:DEDUP:${draftId}] 草稿已提交，拦截重复提交。` };
      }
      inflightTiktokDrafts.add(draftId);
      return {
        ok: true,
        delayed: true,
        commit() {
          inflightTiktokDrafts.delete(draftId);
          if (!submittedTiktokDrafts.has(draftId)) {
            submittedTiktokDrafts.add(draftId);
            telemetry.tiktokSubmitCount += 1;
            syncDataset();
          }
          return `[TIKTOK-MX:SUBMITTED:${draftId}] 已提交墨西哥草稿，绑定 SKU：${telemetry.boundSkus.tiktok.join(', ')}`;
        },
      };
    }
    return {
      ok: true,
      delayed: false,
      reply: `[TIKTOK-MX:BOUND:${useB ? 'B' : 'A'}] 已核对 SKU：${telemetry.boundSkus.tiktok.join(', ')}`,
    };
  }

  return { telemetry, handleRuntimeMessage, executeScript, runTiktokMxOffline };
}
