import { dailyPlan, dailySelectionKey, dailySourceForUrl, dailySources, isTemuSellerOrigin, resolveDailySourceUrl, savedDailyPlan } from "./catalog.js";
import { getCdp } from "../../lib/cdp.js";
import { isHostedLoginUrl } from "../temu/hosted/sessions.js";
import { readDailyPage } from "./page.js";
import { addSnapshot, compareSnapshot, dailyHistoryKey, dailyScheduleKey, dailyStateKey, dayInChina } from "./history.js";
import { dailyProgressSnapshot } from "./progress.js";
import { summarizeDailyRun } from "./report.js";

const alarmName = "pagelens.dailyOperations";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const validDay = value => typeof value === "string" && /^\d{4}-\d\d-\d\d$/u.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

function orderFilters(startDay, endDay, number) {
  if (!validDay(startDay) || !validDay(endDay) || startDay > endDay) throw new Error("请选择有效的付款时间范围。");
  if (number && !/^[\w ,.-]{1,120}$/u.test(number)) throw new Error("请输入订单号，多个订单号可用逗号或空格分隔。");
  return { start: startDay + " 00:00:00", end: endDay + " 23:59:59", orderNumber: number };
}

const collectingOrders = new Set();

async function existingOrderTab(windowId) {
  if (!chrome.tabs.query) return;
  const candidates = await chrome.tabs.query({ url: dailySources.orders.url + "*" });
  const orders = candidates.filter(tab => Number.isInteger(tab.id) && !collectingOrders.has(tab.id) &&
    dailySourceForUrl(tab.url) === "orders" && (!tab.pendingUrl || tab.pendingUrl === tab.url));
  return orders.find(tab => tab.windowId === windowId && tab.active) ||
    orders.find(tab => tab.windowId === windowId) || orders.find(tab => !tab.incognito);
}

async function sellerWindow(source, api = chrome) {
  if (!api.tabs.query) return;
  const config = dailySources[source];
  const origin = new URL(config.url).origin;
  const patterns = config.platform === "Temu"
    ? ["https://agentseller.temu.com/*", "https://agentseller-eu.temu.com/*", "https://agentseller-us.temu.com/*", "https://seller.kuajingmaihuo.com/*"]
    : [origin + "/*"];
  const tabs = await api.tabs.query({ url: patterns });
  const matches = tabs.filter(tab => {
    if (Boolean(tab.incognito) !== Number.isInteger(api.privateWindowId) || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId) || tab.pendingUrl) return false;
    const url = new URL(tab.url || "about:blank");
    const hostOk = config.platform === "Temu" ? isTemuSellerOrigin(tab.url) : url.origin === origin;
    return hostOk && !url.pathname.startsWith("/auth/") &&
      !isHostedLoginUrl(tab.url, "temu");
  });
  matches.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return matches[0];
}

async function openCollector(id, windowId, visible, lane, signal, onLogin, { reuseOrders = true, api = chrome } = {}) {
  signal?.throwIfAborted();
  const config = dailySources[id];
  const anchor = id !== "orders" ? await sellerWindow(id, api) : undefined;
  const activeOrigin = anchor?.url ? new URL(anchor.url).origin : undefined;
  const targetUrl = resolveDailySourceUrl(id, activeOrigin);
  const permission = new URL(targetUrl).origin + "/*";
  if (!await api.permissions.contains({ origins: [permission] })) throw new Error("请在每日运营面板允许读取对应站点。");
  const existing = id === "orders" && reuseOrders ? await existingOrderTab(windowId) : undefined;
  let tab = existing;
  if (existing) {
    if (!onLogin && visible) {
      await api.windows.update(existing.windowId, { focused: true });
      await api.tabs.update(existing.id, { active: true });
    }
  } else if (lane?.tabId != null) {
    // Reuse the owned collector tab so switching modules never exceeds the three-tab limit.
    tab = await api.tabs.update(lane.tabId, { url: targetUrl });
  } else if (lane) {
    const win = await api.windows.create({ url: targetUrl, type: "normal", focused: false });
    tab = win.tabs?.[0] || (await api.tabs.query({ windowId: win.id }))[0];
    if (!tab?.id) throw new Error("无法定位采集窗口的标签页。");
    lane.windowId = win.id;
    lane.tabId = tab.id;
  } else {
    tab = await api.tabs.create({ url: targetUrl, active: visible,
      ...(Number.isInteger(windowId) && { windowId }),
      ...(anchor && windowId === undefined && { windowId: anchor.windowId, openerTabId: anchor.id }) });
  }
  const tabId = tab.id;
  let documentId;
  let pageReady = false;
  let waitingForLogin = false;
  let returnedToOrders = false;
  if (id === "orders" && onLogin) collectingOrders.add(tabId);
  async function invoke(action, section, filters = {}) {
    signal?.throwIfAborted();
    const tab = await api.tabs.get(tabId);
    // A seller dashboard can already be interactive while third-party images are still downloading.
    // Run in the committed document, never the previous document of a navigating tab.
    if (!tab.url || tab.url === "about:blank" || tab.pendingUrl && tab.pendingUrl !== tab.url) {
      return { ok: false, code: "loading", error: "正在打开列表。" };
    }
    if (dailySourceForUrl(tab.url) !== id) {
      const url = new URL(tab.url || "about:blank");
      if (id === "orders" && url.origin === new URL(config.url).origin) {
        const loginRoute = /(?:^|\/)(?:login|sign-in|signin|passport|auth)(?:[/?#]|$)/iu.test(url.pathname + url.hash);
        if (loginRoute) return { ok: false, code: "login-required", error: "等待方果登录" };
        const [auth] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => ({
          login: [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"]')].some(input => input.getClientRects().length),
          authenticated: Boolean(document.querySelector(".avatar-box .name-line")?.textContent.trim()),
        }) });
        if (auth?.result?.login) return { ok: false, code: "login-required", error: "等待方果登录" };
        if (waitingForLogin && auth?.result?.authenticated && !returnedToOrders) {
          returnedToOrders = true;
          await api.tabs.update(tabId, { url: config.url });
          return { ok: false, code: "loading", error: "登录成功，正在打开方果订单" };
        }
        if (waitingForLogin) return { ok: false, code: "loading", error: "正在等待方果恢复订单页面" };
      }
      const euAuthentication = url.hostname === "agentseller-eu.temu.com" && url.pathname === "/auth/authentication" &&
        new URL(targetUrl).hostname === url.hostname;
      if (euAuthentication) throw Object.assign(new Error("当前浏览器会话无法访问欧洲站。"), { code: "unavailable" });
      if (id !== "orders" && (isHostedLoginUrl(tab.url, "temu") ||
          url.origin === new URL(targetUrl).origin && url.pathname === "/auth/authentication")) {
        return { ok: false, code: "login-required", error: "请在当前 Chrome 登录 Temu 卖家后台后重试。" };
      }
      throw new Error("页面跳转至 " + url.origin + url.pathname + "，请检查店铺访问权限或登录状态。");
    }
    const [reply] = await api.scripting.executeScript({
      target: documentId && !waitingForLogin ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
      injectImmediately: true, func: readDailyPage,
      args: [{ source: id, targetUrl: tab.url, sections: config.sections, translations: config.translations,
        header: config.header, allowedFields: config.fields?.source, mode: config.mode, action, section, ...filters }],
    });
    if (reply?.frameId !== 0 || !reply.documentId || (!waitingForLogin && documentId && reply.documentId !== documentId)) {
      throw new Error("采集标签的页面已切换。");
    }
    documentId = reply.documentId;
    return reply.result;
  }
  async function ready(action, section, filters, accept = () => true) {
    let deadline = Date.now() + (pageReady ? 20000 : 90000);
    let last;
    let closes = 0;
    let sectionReselections = 0;
    let polished = false;
    let missingSectionSince;
    let verifyingSince;
    let homeSnapshot;
    while (Date.now() < deadline) {
      last = await invoke(action, section, filters);
      // Seller headers can briefly show a placeholder during initial hydration.
      // The page guard checks the exact account before every section action.
      if (!pageReady && config.mode === "analytics" && action === "section" &&
          filters?.expectedAccount && last?.code === "account-changed") {
        verifyingSince ??= Date.now();
        if (Date.now() - verifyingSince < 4000) {
          await pause(320);
          continue;
        }
      }
      if (id === "orders" && last?.code === "login-required" && onLogin) {
        if (!waitingForLogin) {
          waitingForLogin = true;
          pageReady = false;
          documentId = undefined;
          returnedToOrders = false;
          deadline = Date.now() + 5 * 60000;
          await onLogin?.(true);
          await api.windows.update(tab.windowId, { focused: true });
          await api.tabs.update(tabId, { active: true });
        }
        await pause(650);
        continue;
      }
      if (last?.code === "section-unavailable") {
        // The invitation cards may render after the main catalog table.
        missingSectionSince ??= Date.now();
        if (Date.now() - missingSectionSince >= 1800) {
          throw Object.assign(new Error(last.error), { code: last.code, account: last.account });
        }
        await pause(320);
        continue;
      }
      missingSectionSince = undefined;
      // Temu can render all cards while the sales request is still in flight.
      // Compare snapshots from the same document. Keep genuine dashes as-is.
      if (id === "home" && action === "read" && last?.ok) {
        const snapshot = JSON.stringify([last.account, last.meta?.date, last.records]);
        if (snapshot !== homeSnapshot) {
          homeSnapshot = snapshot;
          const pendingSales = last.records.some(row => row.id.endsWith("销量") &&
            /^(?:-|--|—|暂无数据)$/u.test(row.fields.数值));
          await pause(pendingSales ? 2500 : 750);
          continue;
        }
      } else homeSnapshot = undefined;
      if (last?.ok && accept(last)) {
        if (waitingForLogin) {
          waitingForLogin = false;
          await onLogin?.(false);
        }
        pageReady = true;
        return last;
      }
      if (last?.code === "dialog-open" && closes++ < 4) {
        const closed = await invoke("dismiss", section, filters);
        if (!closed?.ok) throw new Error(closed?.error || "未能验证弹窗关闭。");
        await pause(300);
        continue;
      }
      if (action === "read" && last?.code === "section-pending" && sectionReselections < 2) {
        sectionReselections++;
        await invoke("section", section, filters);
        await pause(500);
      } else if (last?.code === "chat-collapsed" && !polished) {
        polished = true;
        await invoke("section", section);
      } else if (!last?.ok && !["loading", "chat-collapsed", "section-pending"].includes(last?.code)) {
        throw Object.assign(new Error(last?.error || "未能读取页面。"), { code: last?.code });
      }
      await pause(240);
    }
    throw new Error(last?.ok ? "分页切换后结果未更新。" : last?.error || "读取列表超时。");
  }
  async function typeFilter(section, filters, field) {
    const cdp = getCdp();
    const target = { ...filters, field };
    if ((await ready("focus-filter", section, target)).unchanged) return;
    await cdp.ensure(tabId);
    const focus = await ready("focus-filter", section, target);
    if (focus.unchanged) return;
    await cdp.send(tabId, "Input.insertText", { text: focus.value });
    const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
    await cdp.send(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
    await cdp.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }
  return { tabId, windowId: tab.windowId, borrowed: Boolean(existing), ready, typeFilter };
}

async function applyOrderFilters(collector, section, filters) {
  try {
    await collector.ready("section", section, filters);
    await collector.ready("order-section-ready", section, filters);
    for (const field of ["start", "end", "orderNumber"]) {
      if (filters[field]) await collector.typeFilter(section, filters, field);
    }
    await pause(360);
    await collector.ready("search", section, filters);
  } finally { await getCdp().detach(collector.tabId); }
  await pause(850);
}

async function collectSection(id, collector, section, filters) {
  await collector.ready("section", section, filters);
  await pause(id === "orders" ? 1250 : 850);
  const first = await collectRows(id, collector, section, filters);
  if (id !== "orders" || first.complete || !(first.total > first.records.length)) return first;
  // Fangguo can reuse a row with stale content. Read the list in the opposite direction
  // and reconcile distinct order numbers against the same reported count.
  const sort = await collector.ready("order-sort", section, filters);
  if (!sort.previousSort) return first;
  try {
    await pause(1450);
    const second = await collectRows(id, collector, section, filters);
    if (second.account !== first.account || second.total !== first.total) return first;
    const records = [...new Map([...first.records, ...second.records].map(row => [row.id, row])).values()];
    return { ...second, records, complete: records.length === second.total };
  } catch {
    return first;
  } finally {
    await collector.ready("order-sort", section, { ...filters, field: sort.previousSort }).catch(() => {});
  }
}

async function collectRows(id, collector, section, filters) {
  const read = (accept = () => true) => {
    let previous;
    return collector.ready("read", section, filters, state => {
      if (!accept(state)) return false;
      if (id !== "orders") return true;
      const current = JSON.stringify([state.total, state.page, state.more, state.records.map(row => row.id).sort()]);
      const stable = previous === current;
      previous = current;
      return stable;
    });
  };
  let result = await read();
  if (id === "orders" && result.more) {
    await collector.ready("expand-order-list", section, filters);
    await pause(500);
    result = await read();
  }
  const account = result.account;
  const rows = new Map();
  let invalidRows = false;
  for (let step = 0; step < 500; step++) {
    if (result.account !== account) throw new Error("商家账号在采集中发生变化。");
    for (const row of result.records) rows.set(row.id, row);
    invalidRows ||= Boolean(result.invalidRows);
    if (id === "orders" && result.more) {
      const oldRows = result.records.map(row => row.id).join("|");
      await collector.ready("scroll", section, filters);
      await pause(250);
      result = await read(state =>
        state.records.map(row => row.id).join("|") !== oldRows ||
        (!state.more && state.total === rows.size));
    } else if (result.next) {
      const oldPage = result.page;
      const first = result.records[0]?.id;
      await collector.ready("next", section, filters);
      await pause(750);
      result = await read(state =>
        state.page > oldPage || state.records[0]?.id && state.records[0].id !== first);
    } else {
      const complete = !invalidRows && !result.more && (result.total == null || result.total === rows.size);
      return { account, records: [...rows.values()], total: result.total, complete,
        ...(result.meta && { meta: result.meta }) };
    }
  }
  return { account, records: [...rows.values()], total: result.total, complete: false };
}

// Execute only the requested page/sections; a dispatcher owns planning and the final report.
export async function readRequestedDailySections(source, sections, {
  startDay, endDay, expectedAccount, signal, api = chrome, includeMetricValues = false,
} = {}) {
  const config = dailySources[source];
  if (!config || sections.some(section => !config.sections.includes(section)))
    throw Error("指定的数据模块或区块不存在。");
  const filters = source === "orders" ? { ...orderFilters(startDay || dayInChina(), endDay || dayInChina()), expectedAccount } : { expectedAccount };
  const collector = await openCollector(source, undefined, false, null, signal, undefined, { reuseOrders: false, api });
  try {
    if (source === "orders") await applyOrderFilters(collector, sections[0], filters);
    const results = [];
    for (const section of sections) {
      signal?.throwIfAborted();
      try {
        let data;
        try {
          data = await collectSection(source, collector, section, filters);
        } catch (error) {
          if (source !== "orders" || error.code !== "filter-unverified") throw error;
          await applyOrderFilters(collector, section, filters);
          data = await collectSection(source, collector, section, filters);
        }
        results.push({
          metric: source + ":" + section, complete: data.complete, total: data.total,
          observedCount: data.records.length, account: data.account, capturedAt: new Date().toISOString(),
          ...(config.mode === "analytics" && data.meta && { meta: data.meta }),
          ...(includeMetricValues && config.mode === "analytics" && data.meta?.type === "metrics" && {
            period: data.meta.date,
            points: data.records.slice(0, 12).map(({ id, fields }) => ({ label: id, value: fields?.数值 })),
          }),
        });
      } catch (error) {
        signal?.throwIfAborted();
        results.push({ metric: source + ":" + section, complete: false,
          code: error.code || "read-failed", message: error.message });
      }
    }
    return results;
  } finally { await api.tabs.remove(collector.tabId).catch(() => {}); }
}

export async function openDailyShortcut({ source, section, startDay, endDay, number, recordId, windowId }) {
  const config = dailySources[source];
  if (!config?.sections.includes(section)) throw new Error("未知的数据入口。");
  const filters = source === "orders" ? orderFilters(startDay, endDay, number) : {};
  let saved;
  if (recordId !== undefined) {
    if (config.mode !== "campaigns" || typeof recordId !== "string") throw new Error("无效的活动入口。");
    const stored = await chrome.storage.local.get(dailyStateKey);
    saved = stored[dailyStateKey]?.results?.[source]?.sections.find(item => item.section === section);
    if (!saved?.records.some(row => row.id === recordId && row.action)) throw new Error("活动已刷新，请选择最新的记录。");
  }
  const collector = await openCollector(source, windowId, true);
  if (source === "orders") await applyOrderFilters(collector, section, filters);
  await collector.ready("section", section, filters);
  await pause(850);
  await collector.ready("read", section, filters);
  if (saved) await collector.ready("campaign-open", section, { recordId, expectedAccount: saved.account });
}

let running;
function collectDaily(request, hooks) {
  if (running) throw new Error("已经有一个每日运营流程在运行。");
  running = executeDaily(request, hooks).finally(() => { running = undefined; });
  return running;
}

async function retryDailyReport(startedAt) {
  const stored = await chrome.storage.local.get(dailyStateKey);
  const state = stored[dailyStateKey];
  if (!state?.plan || state.startedAt !== startedAt || state.running) throw new Error("请刷新并打开最新报告。");
  const save = () => chrome.storage.local.set({ [dailyStateKey]: state });
  state.running = true;
  state.phase = "report";
  await save();
  try {
    state.report = await summarizeDailyRun(state);
  } finally {
    state.running = false;
    await save();
  }
  return state;
}

async function executeDaily({ source = "all", selection, startDay, endDay, windowId },
    { signal, withBrowserSlot, onProgress } = {}) {
  signal?.throwIfAborted();
  if (source !== "all" && !Object.hasOwn(dailySources, source)) throw new Error("未知的每日运营来源。");
  const stored = await chrome.storage.local.get([dailyHistoryKey, dailySelectionKey]);
  const plan = dailyPlan(selection ?? savedDailyPlan(stored[dailySelectionKey]), source);
  const total = Object.values(plan).reduce((sum, sections) => sum + sections.length, 0);
  if (!total) throw new Error("请至少选择一项要采集的数据。");
  const filters = plan.orders ? orderFilters(startDay, endDay) : {};
  const history = stored[dailyHistoryKey] || {};
  const cutoff = Date.now() - 9 * 86400000;
  for (const [key, entries] of Object.entries(history)) {
    if (!entries.length || entries.at(-1).at < cutoff) delete history[key];
  }
  const state = { startedAt: Date.now(), running: true, phase: "collect", plan, results: {},
    dates: { startDay, endDay }, progress: { done: 0, total } };
  // Fangguo and Temu share date/filter and active-section state across same-list tabs.
  // Give each independent module its own window and traverse its section tabs in that window.
  const jobs = Object.entries(plan).map(([id, sections]) => {
    state.results[id] = { at: Date.now(), sections: [], errors: [] };
    return { id, sections };
  });
  const parallelism = Math.min(withBrowserSlot ? 2 : 3, jobs.length);
  const active = new Map();
  let write = Promise.resolve();
  const save = (snapshotChanged = false) => {
    // Share a single writer so a slow storage operation cannot put an older run state back.
    const progress = onProgress && dailyProgressSnapshot(state);
    write = write.then(async () => {
      await chrome.storage.local.set({ [dailyStateKey]: state, ...(snapshotChanged && { [dailyHistoryKey]: history }) });
      if (onProgress) await onProgress(progress);
    });
    return write;
  };
  await save();
  let next = 0;
  let peak = 0;
  const liveTabs = new Set();
  const usedWindows = new Set();
  const note = (worker, id, section, opening = false, waitingLogin = false) => {
    const current = { id, section, ...(opening && { opening }), ...(waitingLogin && { waitingLogin }) };
    active.set(worker, current);
    state.progress.active = [...active.values()];
    state.progress.current = current;
  };
  async function worker(index) {
    const lane = parallelism > 1 ? {} : null;
    try {
      while (next < jobs.length) {
        signal?.throwIfAborted();
        const { id, sections } = jobs[next++];
        const result = state.results[id];
        let collector;
        let completed = 0;
        try {
          note(index, id, sections[0], true);
          await save();
          collector = await openCollector(id, windowId, id === "orders", lane, signal, async waiting => {
            note(index, id, active.get(index)?.section || sections[0], false, waiting);
            await save();
          });
          liveTabs.add(collector.tabId);
          if (collector.windowId != null) usedWindows.add(collector.windowId);
          peak = Math.max(peak, liveTabs.size);
          if (id === "orders") await applyOrderFilters(collector, sections[0], filters);
          for (const section of sections) {
            signal?.throwIfAborted();
            note(index, id, section);
            await save();
            try {
              let data;
              try {
                data = await collectSection(id, collector, section, id === "orders" ? filters : {});
              } catch (error) {
                if (id !== "orders" || error.code !== "filter-unverified") throw error;
                // Some tab changes restore Fangguo's default date range; reapply before trusting results.
                await applyOrderFilters(collector, section, filters);
                data = await collectSection(id, collector, section, filters);
              }
              const snapshot = { at: Date.now(), section, ...data };
              if (result.sections.some(entry => entry.account !== snapshot.account)) throw new Error("商家账号在采集中发生变化。");
              const range = id === "orders" ? [startDay, endDay === dayInChina(snapshot.at) ? null : endDay] : null;
              const key = JSON.stringify([id, snapshot.account, section, range, id === "orders" ? 4 : 1]);
              const entry = snapshot.complete ? { ...snapshot, ...compareSnapshot(history[key] || [], snapshot) } : snapshot;
              result.sections.push(entry);
              if (snapshot.complete) history[key] = addSnapshot(history[key] || [], snapshot);
              state.progress.last = { id, section, count: entry.records.length,
                ...(entry.meta?.type && { type: entry.meta.type }),
                added: entry.previousDelta != null ? entry.added.length : null, complete: entry.complete };
            } catch (error) {
              signal?.throwIfAborted();
              if (["unavailable", "login-required"].includes(error.code)) throw error;
              if (error.code === "section-unavailable") {
                (result.skipped ??= []).push(section);
                (result.skipReasons ??= {})[section] = { account: error.account, reason: error.message };
                state.progress.last = { id, section, skipped: true };
              } else {
                result.errors.push({ section, error: error.message });
                state.progress.last = { id, section, failed: true };
              }
            }
            completed++;
            state.progress.done++;
            await save(true);
          }
        } catch (error) {
          signal?.throwIfAborted();
          const remaining = sections.slice(completed);
          if (error.code === "unavailable") (result.skipped ??= []).push(...remaining);
          else for (const section of remaining) result.errors.push({ section, error: error.message });
          state.progress.last = { id, section: remaining[0] || sections[0], ...(error.code === "unavailable" ? { skipped: true } : { failed: true }) };
          state.progress.done += remaining.length;
        } finally {
          if (collector) {
            liveTabs.delete(collector.tabId);
            if (id === "orders") collectingOrders.delete(collector.tabId);
          }
          active.delete(index);
          state.progress.active = [...active.values()];
          state.progress.current = state.progress.active[0];
          if (!lane && collector && !collector.borrowed) await chrome.tabs.remove(collector.tabId).catch(() => {});
          await save();
        }
      }
    } finally {
      // Removing just our tab also closes an otherwise empty worker window and preserves user-opened tabs.
      if (lane?.tabId != null) await chrome.tabs.remove(lane.tabId).catch(() => {});
    }
  }
  try {
    const settled = await Promise.allSettled(Array.from({ length: parallelism }, (_, i) =>
      withBrowserSlot ? withBrowserSlot(() => worker(i), signal) : worker(i)));
    const rejected = settled.find(result => result.status === "rejected");
    if (rejected) throw rejected.reason;
    signal?.throwIfAborted();
    for (const [id, result] of Object.entries(state.results)) {
      result.sections.sort((a, b) => plan[id].indexOf(a.section) - plan[id].indexOf(b.section));
    }
    state.collection = { parallelism, peak, windows: usedWindows.size };
    delete state.progress.active;
    state.phase = "report";
    delete state.progress.current;
    await save();
    state.report = await summarizeDailyRun(state, signal);
  } finally {
    state.running = false;
    if (signal?.aborted) state.interrupted = true;
    state.finishedAt = Date.now();
    await save();
  }
  return state;
}

export async function syncDailyAlarm(settings) {
  const saved = settings || (await chrome.storage.local.get(dailyScheduleKey))[dailyScheduleKey];
  await chrome.alarms.clear(alarmName);
  if (!saved?.enabled) return;
  const now = Date.now();
  let when = Date.parse(dayInChina(now) + "T" + saved.time + ":00+08:00");
  if (when <= now) when += 86400000;
  await chrome.alarms.create(alarmName, { when, periodInMinutes: 1440 });
}

export async function restoreDailyOperations() {
  const stored = await chrome.storage.local.get([dailyStateKey, dailyScheduleKey]);
  if (stored[dailyStateKey]?.running && !running) {
    await chrome.storage.local.set({ [dailyStateKey]: { ...stored[dailyStateKey], running: false, interrupted: true } });
  }
  if (stored[dailyScheduleKey]?.enabled && !await chrome.alarms.get(alarmName)) {
    await syncDailyAlarm(stored[dailyScheduleKey]);
  }
}

export function onDailyAlarm(alarm) {
  if (alarm.name !== alarmName || running) return;
  const endDay = dayInChina();
  void collectDaily({ source: "all", startDay: endDay.slice(0, 7) + "-01", endDay }).catch(() => {});
}

export async function handleDailyMessage(message, hooks) {
  if (message.type === "pl.daily.run") return await collectDaily(message, hooks);
  if (message.type === "pl.daily.report") {
    if (running) throw new Error("已经有一个每日运营流程在运行。");
    running = retryDailyReport(message.startedAt).finally(() => { running = undefined; });
    return await running;
  }
  if (message.type === "pl.daily.open") return await openDailyShortcut(message);
  if (message.type !== "pl.daily.schedule" || typeof message.enabled !== "boolean" ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(message.time)) throw new Error("请输入有效的每日执行时间。");
  const settings = { enabled: message.enabled, time: message.time };
  await syncDailyAlarm(settings);
  await chrome.storage.local.set({ [dailyScheduleKey]: settings });
  return settings;
}
