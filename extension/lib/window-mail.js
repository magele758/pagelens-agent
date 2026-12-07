import { DELEGATE_STORAGE_KEY, MAX_CONCURRENT_TASKS, TASK_STATUS } from "./agent/delegate.js";
import { isExtensionPanelSender, resolvePanelSenderWindowId } from "./panel-sender.js";

export const mailKey = (id) => `pl.windowMail.${id}`;
const WINDOW_MAIL_PORT = "pagelens-window-mail";

export const WORK_STATUS = { running: "执行中", done: "已完成", failed: "失败", cancelled: "已取消", needs_approval: "待批准" };

// Chrome 新建空白页可能是 about:blank、空地址，或自己的 newtab。
const AUTOMATION_BLANK = new Set(["", "about:blank", "chrome://newtab", "chrome://newtab/"]);

function isAutomationBlankUrl(url) {
  return AUTOMATION_BLANK.has(url || "");
}

function isUntouchedAutomationBlank(tabs) {
  if (!Array.isArray(tabs) || tabs.length !== 1) return false;
  const tab = tabs[0];
  if (!isAutomationBlankUrl(tab?.url)) return false;
  if (tab.pendingUrl && !isAutomationBlankUrl(tab.pendingUrl)) return false;
  return true;
}

async function openSidePanel(windowId) {
  try {
    await chrome.sidePanel?.open({ windowId });
  } catch (err) {
    console.warn("[pagelens] 自动窗口启动失败后无法打开侧栏", err);
  }
}

// 没人碰过的空白页关掉；关不掉或用户已经碰过，就打开侧栏。不要留下没侧栏的空白窗。
async function recoverFailedAutoWindow(windowId) {
  let tabs = null;
  try {
    tabs = await chrome.tabs.query({ windowId });
  } catch {
    tabs = null;
  }
  if (isUntouchedAutomationBlank(tabs)) {
    try {
      await chrome.windows.remove(windowId);
      return;
    } catch { /* 关不掉再打开侧栏 */ }
  }
  await openSidePanel(windowId);
}

async function runningWindowIds() {
  const data = await chrome.storage.session.get([DELEGATE_STORAGE_KEY]);
  const tasks = Array.isArray(data?.[DELEGATE_STORAGE_KEY]) ? data[DELEGATE_STORAGE_KEY] : [];
  return new Set(tasks.filter(t => t?.status === TASK_STATUS.RUNNING && Number.isInteger(t.windowId)).map(t => t.windowId));
}

export async function listPeerWindows(from) {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  const source = windows.find(w => w.id === from);
  if (!source) throw new Error("发起窗口已关闭。");
  const busy = await runningWindowIds();
  return windows
    .filter(w => w.id !== from && w.incognito === source.incognito)
    .map(w => ({ id: w.id, busy: busy.has(w.id) }));
}

function taskEntry(t) {
  return {
    id: t.id, kind: "task", from: t.requesterWindowId, to: t.windowId, text: t.prompt,
    at: t.finishedAt || t.createdAt, status: t.status,
    result: t.status === "running" ? "" : t.error?.message || t.answer || "",
  };
}

export async function readWindowMail(windowId) {
  const key = mailKey(windowId);
  const data = await chrome.storage.session.get([key, DELEGATE_STORAGE_KEY]);
  const tasks = (data[DELEGATE_STORAGE_KEY] || []).filter(t =>
    Number.isInteger(t.requesterWindowId) && (t.windowId === windowId || t.requesterWindowId === windowId));
  return [...(data[key] || []), ...tasks.map(taskEntry)].sort((a, b) => b.at - a.at);
}

function requestThroughPanelPort(request) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: WINDOW_MAIL_PORT });
    port.onDisconnect.addListener(() => reject(new Error("侧栏连接已中断。")));
    port.onMessage.addListener(message => {
      if (message.type === "identify") {
        chrome.windows.getCurrent().then(
          window => port.postMessage({ type: "identity", windowId: window?.id ?? null }),
          () => port.postMessage({ type: "identity", windowId: null }),
        ).catch(() => {});
        return;
      }
      if (message.type !== "result") return;
      resolve(message.response);
      port.disconnect();
    });
    port.postMessage(request);
  });
}

function dispatchWindowMail(request) {
  // Production and the port-identity tests always connect. Callers without connect
  // (standalone tab unit fixtures) fall back to the same onMessage handler.
  if (typeof chrome.runtime.connect === "function") return requestThroughPanelPort(request);
  return chrome.runtime.sendMessage(request);
}

export async function sendWindowMail(from, to, kind, text, capsule, requestKey, extra = {}) {
  const response = await dispatchWindowMail({
    type: "pl.windowMail.send", from, to, kind, text, capsule, requestKey,
    ephemeral: Boolean(extra?.ephemeral), parentLeaseId: extra?.parentLeaseId || null,
  });
  if (!response?.ok) throw new Error(response?.error || "窗口消息发送失败。");
  return response.entry;
}

export function cancelWindowMail(from, id) {
  return dispatchWindowMail({ type: "pl.windowMail.cancel", from, id });
}

// Subscribe before the first read so a fast return cannot race the subscription.
export function waitForWindowResult(from, id, signal) {
  return new Promise((resolve, reject) => {
    function finish(fn, value) {
      chrome.storage.onChanged.removeListener(changed);
      signal?.removeEventListener("abort", abort);
      fn(value);
    }
    async function abort() {
      try {
        await cancelWindowMail(from, id);
      } catch { /* 本地等待仍要结束 */ }
      finish(reject, new Error("已停止等待，该委派已取消，不会再有结果进收件箱。"));
    }
    function inspect(tasks) {
      const task = tasks?.find(t => t.id === id && t.requesterWindowId === from);
      if (!task) finish(reject, new Error("委派记录已过期。"));
      else if (task.status !== "running") finish(resolve, taskEntry(task));
    }
    function changed(changes, area) {
      if (area === "session" && changes[DELEGATE_STORAGE_KEY]) inspect(changes[DELEGATE_STORAGE_KEY].newValue);
    }
    chrome.storage.onChanged.addListener(changed);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    chrome.storage.session.get(DELEGATE_STORAGE_KEY).then(data => inspect(data[DELEGATE_STORAGE_KEY]), err => finish(reject, err));
  });
}

function requireSidePanelSender(sender) {
  if (!isExtensionPanelSender(sender)) throw new Error("仅侧栏或独立标签页可发送窗口消息。");
}

function identifyPortWindow(port) {
  return new Promise(resolve => {
    const finish = (windowId) => {
      clearTimeout(timer);
      port.onMessage.removeListener(receive);
      port.onDisconnect.removeListener(disconnected);
      resolve(windowId);
    };
    const receive = (message) => {
      if (message?.type === "identity") finish(message.windowId);
    };
    const disconnected = () => finish(null);
    const timer = setTimeout(disconnected, 3000);
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(disconnected);
    try {
      port.postMessage({ type: "identify" });
    } catch {
      disconnected();
    }
  });
}

async function boundWindowId(sender, claimedWindowId, port) {
  if (!Number.isInteger(claimedWindowId) || claimedWindowId < 0 || (!sender.documentId && !port)) return null;
  if (!isExtensionPanelSender(sender)) return null;
  if (sender.documentId) {
    const resolved = await resolvePanelSenderWindowId(sender);
    if (resolved != null) return resolved;
    // Full-tab senders must resolve to a real TAB window. Side panels may still
    // report windowId -1; only that case may ask the port which window it is.
    if (sender.tab) return null;
    const panels = await chrome.runtime.getContexts({
      contextTypes: ["SIDE_PANEL"], documentIds: [sender.documentId],
    });
    const mine = (panels || []).find(p => p.documentId === sender.documentId);
    if (!mine || mine.windowId !== -1) return null;
    return port ? identifyPortWindow(port) : null;
  }
  if (sender.tab) return null;
  // Chrome can omit documentId for side-panel senders. The browser-owned port scopes the
  // reply to this extension page, which resolves its own window with chrome.windows.getCurrent().
  const panels = await chrome.runtime.getContexts({
    contextTypes: ["SIDE_PANEL"], documentUrls: [chrome.runtime.getURL("sidepanel/index.html")],
  });
  if (!panels?.length || !port) return null;
  return identifyPortWindow(port);
}

export function installWindowMail(manager, researchWindows = null, options = {}) {
  const minGapMs = options.minWindowGapMs ?? 250;
  const maxGapMs = options.maxWindowGapMs ?? 550;
  let lastWindowCreateAt = 0;
  async function deliver(msg, sender, port) {
    const { from, to, kind } = msg;
    requireSidePanelSender(sender);
    const bound = await boundWindowId(sender, from, port);
    if (bound == null || bound !== from) throw new Error("发送侧栏与窗口不匹配。");
    const text = String(msg.text ?? "").trim();
    if (!text || text.length > 8000) throw new Error("消息长度须为 1 至 8000 个字符。");
    const requestKey = typeof msg.requestKey === "string" ? msg.requestKey.slice(0, 500) : "";
    async function startInWindow(windowId, { ephemeral = false, blankTabId = null } = {}) {
      const [tab] = await chrome.tabs.query({ windowId, active: true });
      const task = await manager.start({
        peerRequestKey: requestKey, requesterWindowId: from, windowId, tabId: tab?.id, sourceUrl: tab?.url || "",
        prompt: text, capsule: kind === "auto_task" ? (msg.capsule || {}) : msg.capsule,
        session: { agentName: `窗口 ${from}`, tokenId: `panel-window:${from}`, modelPlanned: kind === "auto_task" || kind === "task" },
        ephemeral: Boolean(ephemeral),
        blankTabId,
      });
      return taskEntry(task);
    }
    if (kind === "auto_task") {
      if (!requestKey) throw new Error("缺少自动分工的任务标识。");
      // Serialize allocation only. Each model run holds its own window lock.
      return navigator.locks.request("pl.windowMail.allocate", async () => {
        const previous = (await manager.list()).find(t => t.requesterWindowId === from &&
          t.peerRequestKey === requestKey && t.prompt === text);
        if (previous) return taskEntry(previous);
        if (manager.runningCount() >= MAX_CONCURRENT_TASKS) throw new Error("后台委托任务已满，请等待已有任务完成。");
        const parent = await chrome.windows.get(from);
        if (parent.type !== "normal") throw new Error("请从普通浏览器窗口发起自动分工。");
        if (options.minWindowGapMs !== 0 && lastWindowCreateAt) {
          const gap = minGapMs + Math.random() * (maxGapMs - minGapMs);
          const remain = lastWindowCreateAt + gap - Date.now();
          if (remain > 0) await new Promise((r) => setTimeout(r, remain));
        }
        lastWindowCreateAt = Date.now();
        // A fullscreen parent steals focus if the child is created focused or even unfocused-normal.
        const win = await chrome.windows.create(msg.ephemeral === true && parent.state === "fullscreen"
          ? { type: "normal", state: "minimized", incognito: parent.incognito, url: "about:blank" }
          : { type: "normal", incognito: parent.incognito, focused: false, url: "about:blank" });
        const blankTabId = win.tabs?.[0]?.id ?? null;
        try {
          const entry = await startInWindow(win.id, { ephemeral: Boolean(msg.ephemeral), blankTabId });
          if (msg.ephemeral === true && researchWindows?.registerParallelWindow) {
            await researchWindows.registerParallelWindow({
              leaseId: `pt_${entry.id}`,
              ownerWindowId: from,
              sessionId: entry.id,
              runId: msg.parentLeaseId || entry.id,
              taskId: entry.id,
              windowId: win.id,
              anchorTabId: blankTabId,
              incognito: Boolean(parent.incognito),
              mode: "ephemeral",
            }).catch(() => {});
          }
          return entry;
        } catch (err) {
          await recoverFailedAutoWindow(win.id);
          throw err;
        }
      });
    }
    const peer = (await listPeerWindows(from)).find(w => w.id === to);
    if (!peer) throw new Error("请选择同一浏览模式下另一个已打开的窗口。");
    if (peer.busy) throw new Error(`窗口 ${to} 正在执行任务，请等它结束后再发送。`);
    if (kind === "task") return startInWindow(to);
    if (kind !== "message") throw new Error("未知消息类型。");
    return navigator.locks.request("pl.windowMail.write", async () => {
      const keys = [mailKey(from), mailKey(to)];
      const data = await chrome.storage.session.get(keys);
      if (requestKey) {
        const prior = (data[keys[0]] || []).find(e => e.requestKey === requestKey && e.from === from && e.to === to && e.text === text);
        if (prior) return prior;
      }
      const entry = { id: crypto.randomUUID(), kind, from, to, text, at: Date.now(), requestKey };
      const update = {};
      for (const key of keys) update[key] = [...(data[key] || []).slice(-49), entry];
      await chrome.storage.session.set(update);
      return entry;
    });
  }
  async function cancelWaiting(msg, sender, port) {
    requireSidePanelSender(sender);
    const bound = await boundWindowId(sender, msg.from, port);
    if (bound == null || bound !== msg.from) return;
    const task = (await manager.list()).find(t => t.id === msg.id && t.requesterWindowId === bound && t.status === "running");
    if (task) await manager.cancel(task.id);
  }
  function respondToWindowMail(msg, sender, respond, port) {
    if (sender?.id !== chrome.runtime.id) return false;
    const failure = err => respond({ ok: false, error: err.message });
    if (msg?.type === "pl.windowMail.cancel") {
      cancelWaiting(msg, sender, port).then(() => respond({ ok: true }), failure);
      return true;
    }
    if (msg?.type !== "pl.windowMail.send") return false;
    deliver(msg, sender, port).then(entry => respond({ ok: true, entry }), failure);
    return true;
  }
  chrome.runtime.onMessage.addListener((msg, sender, respond) => respondToWindowMail(msg, sender, respond));
  chrome.runtime.onConnect?.addListener(port => {
    if (port.name !== WINDOW_MAIL_PORT) return;
    const receive = (msg) => {
      port.onMessage.removeListener(receive);
      respondToWindowMail(msg, port.sender, response => {
        try { port.postMessage({ type: "result", response }); } catch { /* The panel has closed. */ }
      }, port);
    };
    port.onMessage.addListener(receive);
  });
  chrome.windows.onRemoved.addListener(async id => {
    try {
      await chrome.storage.session.remove(mailKey(id));
      // Host teardown closes this window itself. Cancelling here would race a normal finish.
      if (researchWindows?.isDisposingWindow?.(id)) return;
      const tasks = await manager.list();
      await Promise.all(tasks.filter(t => t.requesterWindowId != null && t.status === "running" &&
        (t.windowId === id || t.requesterWindowId === id)).map(t => manager.cancel(t.id)));
    } catch (err) {
      console.warn("[pagelens] 关闭窗口时清理任务失败", err);
    }
  });
}
