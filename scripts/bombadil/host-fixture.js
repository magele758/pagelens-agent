import { activeEpochStorageKey, activeWindowStorageKey, INDEX_KEY, itemKey, normalizeSession, PROCESS_EPOCH_KEY, toSummary } from '../../extension/lib/sessions.js';
import { CLIPPINGS_STORAGE_KEY } from '../../extension/lib/clippings.js';

const tabs = ['video', 'article'].map((kind, i) => ({
  id: 17 + i, windowId: 1, title: 'Fixture ' + kind, url: 'https://fixture.invalid/' + kind,
}));
tabs.push(
  { id: 19, windowId: 1, title: 'Fixture Shopee seller', url: 'https://seller.shopee.cn/portal/marketing?cnsc_shop_id=42' },
  { id: 20, windowId: 1, title: 'Fixture Amazon product', url: 'https://www.amazon.com/dp/B07MW4YRY9' },
  { id: 21, windowId: 1, title: 'Fixture Temu seller', url: 'https://agentseller.temu.com/' },
  { id: 22, windowId: 1, title: 'Fixture Temu product', url: 'https://www.temu.com/ca/example-g-607461633310534.html' },
);
const disposableTabs = new Map();
let nextHitlTabId = 9000;
const hitlRequests = new Map();
const pendingAlphaHitlWaiters = new Set();

let tab = tabs[0];
let tabAddressGranted = false;

function syncFixtureDataset() {
  const root = document.documentElement;
  if (!root) return;
  root.dataset.fixtureTabId = String(tab.id);
  root.dataset.fixtureTabAddressGranted = tabAddressGranted ? '1' : '0';
  root.dataset.fixtureHitl = JSON.stringify([...hitlRequests.values()]);
}

function tabMetadata() {
  if (tab.id !== 22 || tabAddressGranted) return tab;
  return { id: tab.id, windowId: tab.windowId };
}

const activations = new Set();
document.addEventListener('fixture-activate-tab', event => {
  const next = tabs.find(t => t.id === event.detail);
  if (!next || next === tab) return;
  tab = next;
  syncFixtureDataset();
  for (const listen of activations) listen({ tabId: tab.id, windowId: 1 });
});

const sessions = ['Alpha', 'Beta'].map((name, i) => normalizeSession({
  id: name, createdAt: i + 1, updatedAt: i + 1, pages: [],
  messages: [{ id: 'q-' + name, role: 'user', text: 'Question ' + name },
    { id: 'a-' + name, role: 'bot', text: 'Reading ' + name }],
  // Migrated threads can share a local id in different sessions.
  sideChats: [{ id: 'sc-0', title: 'Note ' + name, forkType: 'selection', parentMessageId: 'a-' + name,
    anchor: { quoteText: name, plainStart: 8, plainEnd: 8 + name.length, status: 'attached' } }],
}));

const clips = [
  { id: 'one', title: 'Scheduler', topics: ['agent', 'queue'], domains: ['Engineering'] },
  { id: 'two', title: 'Notebook', topics: ['agent', 'notes'], domains: ['Research'] },
].map(({ topics, domains, ...clip }) => ({ ...clip, topicIndex: { version: 1, topics, domains }, note: clip.title }));

const listeners = new Set();
function storageArea(area, data) {
  return {
    async get(keys) {
      const names = keys == null ? Object.keys(data) : [].concat(keys);
      return JSON.parse(JSON.stringify(Object.fromEntries(names.filter(k => k in data).map(k => [k, data[k]]))));
    },
    async set(values) {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = { oldValue: data[key], newValue: value };
        data[key] = JSON.parse(JSON.stringify(value));
      }
      for (const listener of listeners) listener(changes, area);
    },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; },
  };
}

const local = {
  settings: { text: { baseUrl: 'https://model.invalid', model: 'fixture', apiKey: 'fixture' } },
  [INDEX_KEY]: sessions.map(toSummary), [activeWindowStorageKey(1)]: 'Alpha', [activeEpochStorageKey(1)]: 'fixture-process',
  [CLIPPINGS_STORAGE_KEY]: clips, ...Object.fromEntries(sessions.map(s => [itemKey(s.id), s])),
};
const event = { addListener() {}, removeListener() {} };
const runtimeListeners = new Set();
document.addEventListener('fixture-runtime-message', ({ detail }) => {
  for (const listener of runtimeListeners) listener(detail.message, { id: 'fixture' }, detail.respond);
});

Object.assign(globalThis.chrome ??= {}, {
  storage: { local: storageArea('local', local), session: storageArea('session', { [PROCESS_EPOCH_KEY]: 'fixture-process' }),
    onChanged: { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); } } },
  windows: { getCurrent: async () => ({ id: 1 }), getAll: async () => [{ id: 1 }], onCreated: event, onRemoved: event },
  tabs: {
    get: async id => tabs.find(t => t.id === id) || disposableTabs.get(id),
    query: async () => [tabMetadata()],
    remove: async id => {
      const req = hitlRequests.get(Number(id));
      if (req) {
        req.execCount += 1;
        syncFixtureDataset();
      }
      disposableTabs.delete(Number(id));
    },
    onActivated: { addListener(fn) { activations.add(fn); } },
    onUpdated: event,
  },
  permissions: {
    contains: async query => !query?.permissions?.includes('tabs') || tabAddressGranted,
    request: async query => {
      if (JSON.stringify(query) !== '{"permissions":["tabs"]}') return false;
      tabAddressGranted = true;
      syncFixtureDataset();
      return true;
    },
  },
  scripting: { executeScript: async ({ target }) => {
    const source = tabs.find(t => t.id === target.tabId) || disposableTabs.get(target.tabId);
    return [{ result: { ...source, video: source === tabs[0] ? { duration: 120, currentTime: 0 } : null,
      videoIsPrimary: source === tabs[0] } }];
  } },
  runtime: { id: 'fixture',
    onMessage: { addListener(fn) { runtimeListeners.add(fn); }, removeListener(fn) { runtimeListeners.delete(fn); } },
    getURL: path => {
      const clean = String(path || '').replace(/^\/+/, '');
      return globalThis.location?.hostname === '127.0.0.1' ? '/ext/' + clean : 'https://extension.invalid/' + clean;
    },
    getManifest: () => ({ optional_permissions: ['tabs'] }),
    sendMessage: async () => ({ ok: false, error: 'Service unavailable in fixture' }) },
});

const encoder = new TextEncoder();
const sseLine = payload => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
const sseDone = () => encoder.encode('data: [DONE]\n\n');

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('');
  return '';
}

function createAbortableSse(signal, run) {
  let closed = false;
  const timers = new Set();
  const cleanups = new Set();
  const clearAll = () => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }
    cleanups.clear();
  };
  const abortError = () => {
    try { return new DOMException('The operation was aborted.', 'AbortError'); }
    catch { return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }); }
  };
  if (typeof ReadableStream === 'function' && typeof Response === 'function') {
    const stream = new ReadableStream({
      start(ctrl) {
        const failAbort = () => {
          if (closed) return;
          closed = true;
          clearAll();
          try { ctrl.error(abortError()); } catch { /* ignore */ }
        };
        if (signal?.aborted) {
          failAbort();
          return;
        }
        if (signal) {
          signal.addEventListener('abort', failAbort, { once: true });
          cleanups.add(() => signal.removeEventListener('abort', failAbort));
        }
        const api = {
          get closed() { return closed; },
          push(payload) {
            if (closed) return;
            try { ctrl.enqueue(sseLine(payload)); } catch { closed = true; clearAll(); }
          },
          close() {
            if (closed) return;
            closed = true;
            clearAll();
            try {
              ctrl.enqueue(sseDone());
              ctrl.close();
            } catch { /* ignore */ }
          },
          after(ms, fn) {
            if (closed) return;
            const id = setTimeout(() => {
              timers.delete(id);
              if (!closed) fn();
            }, ms);
            timers.add(id);
            return id;
          },
          onCleanup(fn) { cleanups.add(fn); },
        };
        run(api);
      },
      cancel() {
        closed = true;
        clearAll();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  // Fallback minimal SSE Response for JSDOM realms that omit ReadableStream / Response globals.
  const queue = [];
  const waiters = [];
  let failure = null;
  const wake = () => {
    while (waiters.length && (queue.length || closed || failure)) {
      const { resolve, reject } = waiters.shift();
      if (queue.length) resolve({ value: queue.shift(), done: false });
      else if (failure) reject(failure);
      else resolve({ value: undefined, done: true });
    }
  };
  const failAbort = () => {
    if (closed) return;
    closed = true;
    failure = abortError();
    clearAll();
    wake();
  };
  if (signal?.aborted) failAbort();
  else if (signal) {
    signal.addEventListener('abort', failAbort, { once: true });
    cleanups.add(() => signal.removeEventListener('abort', failAbort));
  }
  const api = {
    get closed() { return closed; },
    push(payload) { if (!closed) { queue.push(sseLine(payload)); wake(); } },
    close() { if (!closed) { closed = true; queue.push(sseDone()); clearAll(); wake(); } },
    after(ms, fn) {
      if (closed) return;
      const id = setTimeout(() => { timers.delete(id); if (!closed) fn(); }, ms);
      timers.add(id);
      return id;
    },
    onCleanup(fn) { cleanups.add(fn); },
  };
  if (!closed) run(api);
  return {
    ok: true,
    status: 200,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: {
      getReader: () => ({
        read: () => {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
          if (failure) return Promise.reject(failure);
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
        },
        cancel: async () => { closed = true; clearAll(); wake(); },
      }),
    },
  };
}

function findLastTurnContext(messages = []) {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const userText = lastUserIdx >= 0 ? extractText(messages[lastUserIdx].content) : '';
  const trailing = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [];
  const toolMsg = [...trailing].reverse().find(m => m?.role === 'tool') || null;
  const assistantToolMsg = [...trailing].reverse().find(m => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) || null;
  return { userText, toolMsg, assistantToolMsg };
}

function parseTabIdFromTurn(toolMsg, assistantToolMsg) {
  const rawArgs = assistantToolMsg?.tool_calls?.[0]?.function?.arguments || '';
  try {
    const parsed = JSON.parse(rawArgs);
    if (Number.isInteger(Number(parsed?.tabId))) return Number(parsed.tabId);
  } catch { /* ignore */ }
  const match = extractText(toolMsg?.content).match(/\b(9\d{3,})\b/);
  return match ? Number(match[1]) : null;
}

// Offline-only model endpoint mock for parallel streaming & HITL verification; all other origins stay blocked.
globalThis.fetch = async (url, options = {}) => {
  const target = String(url || '');
  if (!target.startsWith('https://model.invalid/')) {
    throw new Error('Offline UI fixture');
  }
  let body = {};
  try {
    body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
  } catch {
    body = {};
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const sysText = extractText(messages[0]?.content);

  // Guardrail security audit call (non-streaming JSON completion)
  if (!body.stream || sysText.includes('AI Security Guardrail')) {
    const payload = JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({ verdict: 'UNSAFE', risk: 'medium', reason: '需人工确认特权标签操作' }),
        },
      }],
    });
    if (typeof Response === 'function') {
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return {
      ok: true,
      status: 200,
      headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => payload,
      json: async () => JSON.parse(payload),
    };
  }

  const { userText, toolMsg, assistantToolMsg } = findLastTurnContext(messages);

  // 1. Offline HITL privileged tool flow: [HITL:Alpha] / [HITL:Beta]
  const hitlMatch = userText.match(/\[HITL:([A-Za-z0-9_-]+)\]/);
  if (hitlMatch) {
    const tag = hitlMatch[1];
    if (toolMsg) {
      const targetTabId = parseTabIdFromTurn(toolMsg, assistantToolMsg);
      const toolText = extractText(toolMsg.content);
      const approved = targetTabId != null && toolText.includes(`已关闭标签 ${targetTabId}`);
      const req = targetTabId != null ? hitlRequests.get(targetTabId) : null;
      if (req) {
        req.outcome = approved ? 'approved' : 'rejected';
        syncFixtureDataset();
      }
      const reply = approved
        ? `[HITL-APPROVED:${tag}#${targetTabId}] 特权操作已获批准并执行一次。`
        : `[HITL-REJECTED:${tag}#${targetTabId ?? 'none'}] 特权操作已被拒绝，未执行。`;
      return createAbortableSse(options.signal, api => {
        api.after(15, () => {
          api.push({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] });
          api.close();
        });
      });
    }

    const targetTabId = ++nextHitlTabId;
    disposableTabs.set(targetTabId, {
      id: targetTabId,
      windowId: 1,
      title: `Fixture HITL ${tag} #${targetTabId}`,
      url: `https://fixture.invalid/hitl/${targetTabId}`,
    });
    hitlRequests.set(targetTabId, { id: targetTabId, tag, execCount: 0, outcome: 'pending' });
    syncFixtureDataset();

    return createAbortableSse(options.signal, api => {
      const emitToolCall = () => {
        if (api.closed) return;
        api.push({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_hitl_${targetTabId}`,
                type: 'function',
                function: { name: 'close_tab', arguments: JSON.stringify({ tabId: targetTabId }) },
              }],
            },
            finish_reason: 'tool_calls',
          }],
        });
        api.close();
      };

      api.after(10, () => {
        api.push({ choices: [{ delta: { reasoning_content: `准备校验 ${tag} 标签操作…` }, finish_reason: null }] });
      });

      if (tag === 'Alpha') {
        // Hold briefly so a concurrent Beta HITL prompt can enqueue behind Alpha in both JSDOM and Chrome.
        const release = () => {
          pendingAlphaHitlWaiters.delete(release);
          emitToolCall();
        };
        pendingAlphaHitlWaiters.add(release);
        api.onCleanup(() => pendingAlphaHitlWaiters.delete(release));
        api.after(1800, release);
      } else {
        for (const release of [...pendingAlphaHitlWaiters]) release();
        api.after(80, emitToolCall);
      }
    });
  }

  // 2. Offline parallel streaming flow: [STREAM:Alpha] / [STREAM:Beta] (and default offline chat)
  const streamMatch = userText.match(/\[STREAM:([A-Za-z0-9_-]+)\]/);
  const tag = streamMatch ? streamMatch[1] : 'Chat';
  const totalChunks = tag === 'Alpha' ? 24 : tag === 'Beta' ? 14 : 4;
  const intervalMs = tag === 'Alpha' ? 180 : tag === 'Beta' ? 140 : 60;

  return createAbortableSse(options.signal, api => {
    let step = 0;
    const emitNext = () => {
      if (api.closed) return;
      step += 1;
      if (step < totalChunks) {
        api.push({ choices: [{ delta: { content: `[REPLY:${tag}#${step}] ` }, finish_reason: null }] });
        api.after(intervalMs, emitNext);
      } else {
        api.push({ choices: [{ delta: { content: `[REPLY:${tag}#DONE]` }, finish_reason: 'stop' }] });
        api.close();
      }
    };
    api.after(15, emitNext);
  });
};

syncFixtureDataset();
