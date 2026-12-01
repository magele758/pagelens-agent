import { normalizeMediaOrigins } from './media.js';

export const WORKER_ALARM = 'pagelens.crossBorderWorker';
const CONFIG = 'pl.crossBorderWorker.connection';
const JOURNAL = 'pl.crossBorderWorker.journal';
const STATUS = 'pl.crossBorderWorker.status';
const tokenFormat = /^[A-Za-z0-9._~-]{24,700}$/u;

export function workerEndpoint(input) {
  const url = new URL(input);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.hash || url.search ||
      !url.pathname.replace(/\/$/u, '').endsWith('/api/worker')) {
    throw new Error('请输入 HTTPS 派单地址，开发环境可使用本机回环地址。');
  }
  return url.href.replace(/\/$/u, '');
}

export function createCrossBorderWorker({ storage, fetcher = fetch, execute, setAlarm, clearAlarm,
    interval = setInterval, clearInterval: clear = clearInterval } = {}) {
  let running;
  let pairing;
  const current = async () => (await storage.get([CONFIG, JOURNAL, STATUS]));
  const record = async (device, status) => storage.set({ [STATUS]: { deviceName: device?.name, ...status } });

  async function post(base, route, body, token) {
    const response = await fetcher(base + '/' + route, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw Object.assign(new Error('任务服务请求失败（HTTP ' + response.status + '）。'), { status: response.status });
    return response.json();
  }

  async function complete(config, entry) {
    try {
      await post(config.base, 'complete', { id: entry.id, lease: entry.lease, result: entry.result }, config.token);
    } catch (error) {
      if (![404, 409, 410].includes(error.status)) throw error;
      // Stale work has already been reconciled by the task service.
      await record(config, { status: 'lease-ended', taskId: entry.id });
      await storage.remove(JOURNAL);
      return;
    }
    await storage.remove(JOURNAL);
    await record(config, { status: entry.result.status, taskId: entry.id });
  }

  async function receive() {
    if (pairing) return;
    const stored = await current();
    const config = stored[CONFIG];
    if (!config) return;
    const previous = stored[JOURNAL];
    if (previous?.deviceId === config.deviceId) {
      // A worker process may be stopped during a browser operation. Recover only
      // the receipt; never repeat a listing whose click may already have happened.
      const result = previous.result || (previous.action === 'list'
        ? { status: 'submission_unknown', message: '插件在刊登期间重启，请按货号核对平台记录。' }
        : { status: 'failed', message: '插件在读取期间重启，请重新派发读取任务。' });
      await complete(config, { ...previous, result });
      return;
    }
    const { task } = await post(config.base, 'next', {}, config.token);
    if (!task) return;
    if (typeof task.id !== 'string' || !task.id || typeof task.lease !== 'string' || !task.lease) {
      throw new Error('收到无效的任务或租约。');
    }
    const entry = { deviceId: config.deviceId, id: task.id, lease: task.lease, action: task.action };
    await storage.set({ [JOURNAL]: entry });
    await record(config, { status: 'running', taskId: task.id });
    const controller = new AbortController();
    let renewing = Promise.resolve();
    const renew = interval(() => {
      renewing = renewing.then(() => post(config.base, 'renew', { id: task.id, lease: task.lease }, config.token))
        .catch(() => controller.abort(new Error('任务租约无法续期。')));
    }, 30000);
    let result;
    try {
      result = await execute(task, { signal: controller.signal, mediaOrigins: config.mediaOrigins, workerOrigin: new URL(config.base).origin });
    } catch (error) {
      result = { status: task.action === 'list' && controller.signal.aborted
        ? 'submission_unknown' : 'failed',
      message: controller.signal.aborted ? '插件失去任务租约，请核对结果。'
        : String(error?.message || '插件动作未完成。').slice(0, 400) };
    } finally {
      clear(renew);
      await renewing;
    }
    await storage.set({ [JOURNAL]: { ...entry, result } });
    await complete(config, { ...entry, result });
  }

  function tick() {
    running ??= receive().catch(async error => {
      const config = (await current())[CONFIG];
      await record(config, { status: 'connection-error', message: error.message });
    }).finally(() => { running = undefined; });
    return running;
  }

  async function manage({ type, url, code, name, mediaOrigins }) {
    if (type === 'pl.crossBorder.status') {
      const state = await current();
      const config = state[CONFIG];
      return { paired: Boolean(config), name: config?.name, ...(state[STATUS] || {}) };
    }
    if (type === 'pl.crossBorder.poll') {
      void tick();
      return { queued: true };
    }
    if (running || pairing) throw new Error('请等待当前插件任务结束。');
    if (type === 'pl.crossBorder.disconnect') {
      await storage.remove([CONFIG, JOURNAL, STATUS]);
      await clearAlarm();
      return { paired: false };
    }
    if (type !== 'pl.crossBorder.pair') throw new Error('未知的派单设置。');
    const base = workerEndpoint(url);
    const origins = normalizeMediaOrigins(mediaOrigins);
    const deviceName = String(name || '').trim().slice(0, 60);
    if (!deviceName || typeof code !== 'string' || !/^[A-Za-z0-9_-]{5,160}$/u.test(code.trim())) {
      throw new Error('请填写 Bot 提供的配对码和设备名称。');
    }
    pairing = true;
    try {
      const { token, deviceId } = await post(base, 'pair', { code: code.trim(), deviceName });
      if (!tokenFormat.test(token || '') || typeof deviceId !== 'string' || !deviceId) throw new Error('配对响应无效。');
      const config = { base, name: deviceName, deviceId, token, mediaOrigins: origins };
      await storage.remove(JOURNAL);
      await storage.set({ [CONFIG]: config });
      await record(config, { status: 'paired' });
      await setAlarm();
    } finally { pairing = false; }
    void tick();
    return { paired: true, name: deviceName };
  }

  return { manage, tick, async start() {
    if ((await current())[CONFIG]) {
      await setAlarm();
      void tick();
    }
  } };
}

export function installCrossBorderWorker({ api = chrome, execute }) {
  const worker = createCrossBorderWorker({
    storage: api.storage.local, execute,
    setAlarm: () => api.alarms.create(WORKER_ALARM, { periodInMinutes: 1 }),
    clearAlarm: () => api.alarms.clear(WORKER_ALARM),
  });
  api.alarms.onAlarm.addListener(alarm => { if (alarm.name === WORKER_ALARM) void worker.tick(); });
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (!message?.type?.startsWith?.('pl.crossBorder.') || sender?.id !== api.runtime.id ||
        sender.url !== api.runtime.getURL('sidepanel/index.html')) return false;
    worker.manage(message).then(value => respond({ ok: true, value }), error => respond({ ok: false, error: error.message }));
    return true;
  });
  worker.start().catch(() => {});
  return worker;
}
