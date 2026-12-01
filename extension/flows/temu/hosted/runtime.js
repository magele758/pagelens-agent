import { loadPricingState, lookupProductQuote } from "./pricing/store.js";
import { prepareTemuDeclarations } from "./pricing/declaration.js";
import { adoptHostedTemuReviewTabs, inspectHostedTemuReview, listHostedTemuReplays } from "../listing-workers.js";
import { readHostedCampaigns, fillCampaignFromSnapshot } from "./campaigns/runtime.js";
import { rankHostedCandidates } from "./selection.js";
import { createHostedTabBudget } from "./tab-budget.js";
import { demoMarket, readDemoProduct } from "./demo.js";
import { NATIVE_HOST_NAME } from "../../../lib/native-host.js";
import { loadSettings, isModelReady } from "../../../lib/storage.js";
import { dailyStateKey } from "../../daily-operations/history.js";
import { handleDailyMessage } from "../../daily-operations/runtime.js";
import { geekbiConfigured, geekbiSettingsKey } from "../../../integrations/geekbi/client.js";
import { imageChoices, podImagePreference, resolvePodImageModel } from "../pod/image-model.js";
import { podVisionSetupMessage, resolvePodVisionModel } from "../pod/service.js";
import { retainedTemuProduct, canResumeHostedProduct, hostedSettings, hostedConfigKey, hostedCursorKey, hostedStateKey, hostedAlarm, runHostedRound } from "./flow.js";
import { hostedMarket, loadHostedCandidate, generateHostedKit } from "./products.js";
import { hostedFs, openHostedDirectory } from "./output.js";
import { listHostedProducts, runHostedPlatforms, readHostedShop } from "./listing.js";
import { defaultHostedShopId, hostedLoginReturned, hostedSession, isHostedSellerUrl, openHostedLogin, verifyHostedSessions } from "./sessions.js";
import { isVerifiedTemuShop, normalizeShopName } from "../../../integrations/cross-border/temu-shop.js";

const loginAlarm = "pagelens.temuHosted.login";
let current;
const withBrowserSlot = createHostedTabBudget();
let commands = Promise.resolve();
const read = keys => chrome.storage.local.get(keys);
const store = entries => chrome.storage.local.set(entries);

function serialized(action) {
  const pending = commands.then(action);
  commands = pending.catch(() => {});
  return pending;
}

function schedule(state) {
  return serialized(async () => {
    const config = (await read(hostedConfigKey))[hostedConfigKey];
    await chrome.alarms.clear(hostedAlarm);
    if (state?.status === "waiting-login") {
      if (!await chrome.alarms.get(loginAlarm)) await chrome.alarms.create(loginAlarm, { periodInMinutes: 1 });
      return;
    }
    await chrome.alarms.clear(loginAlarm);
    if (!config?.enabled) return;
    const when = Math.max(Date.now() + config.minutes * 60000, state?.retryAt || 0);
    await chrome.alarms.create(hostedAlarm, { when });
    await store({ [hostedStateKey]: { ...state, nextAt: when } });
  });
}

async function preparePrices(windowId, signal, manual = false) {
  const state = await loadPricingState();
  if (!state.book) {
    if (manual) throw Error("请先导入款式核价表。");
    return null;
  }
  if (!manual && !state.options.enabled) return null;
  const options = {windowId,signal,decrement:state.options.decrement,getQuote:product=>lookupProductQuote(state,product)};
  if (state.options.executionMode !== 'live') return prepareTemuDeclarations(options);
  const seller = await hostedSession('temu', {windowId,signal,keep:true});
  try {
    const expectedShop = normalizeShopName(seller.name);
    if (!isVerifiedTemuShop(expectedShop)) throw Error("未读取到当前登录的 Temu 店铺。");
    return await prepareTemuDeclarations({...options,windowId:seller.tab.windowId,expectedShop,executionMode:'live',approvedSubmission:true});
  } finally {
    await seller.release();
  }
}

async function execute(config, { forceDaily, resetDemo, windowId, previousLogin, signal }) {
  const state = { id: new Date().toISOString().replace(/\D/gu, "").slice(0, 14) + "-" + crypto.randomUUID().slice(0, 8),
    startedAt: Date.now(), status: "running", stage: "prepare", detail: "正在核对配置和店铺", pages: [], products: [] };
  let pendingWrites = Promise.resolve();
  const save = () => {
    const snapshot = structuredClone(state);
    const written = pendingWrites.then(() => store({ [hostedStateKey]: snapshot }));
    pendingWrites = written.catch(() => {});
    return written;
  };
  let port;
  try {
    await save();
    if (!config.approved) throw new Error("请确认本机图片和商品资料可用于模型分析及目标店铺。");
    state.shops = await verifyHostedSessions(config, { windowId, signal, previous: previousLogin });
    await save();
    const settings = await loadSettings();
    const stored = await read([hostedCursorKey, geekbiSettingsKey, dailyStateKey, podImagePreference]);
    const memory = stored[hostedCursorKey] || {};
    let cursorWrites = Promise.resolve();
    const saveMemory = () => {
      const snapshot = structuredClone(memory);
      const written = cursorWrites.then(() => store({ [hostedCursorKey]: snapshot }));
      cursorWrites = written.catch(() => {});
      return written;
    };
    if (config.dataSource !== "demo" && !geekbiConfigured(stored[geekbiSettingsKey])) throw new Error("请先在 PageLens 设置中启用极鲸云。");
    let choice;
    try { choice = JSON.parse(stored[podImagePreference] || "null"); } catch { /* Use the configured default below. */ }
    choice = imageChoices(settings).find(row => row.providerId === choice?.providerId && row.modelId === choice?.modelId) ||
      imageChoices(settings)[0];
    const imageModel = resolvePodImageModel(settings, choice);
    if (!isModelReady(imageModel) || !/(?:seedream|gpt-image|image-edit)/iu.test(imageModel.model)) {
      throw new Error("请先在「选品与富图」中配置图片编辑模型。");
    }
    if (!resolvePodVisionModel(settings)) throw new Error(podVisionSetupMessage);
    const root = await hostedFs("ensureDir", { path: config.root });
    config = { ...config, root: root.path };
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
    port.postMessage({ op: "ping" });
    const demo = config.dataSource === "demo";
    const market = demo ? demoMarket : hostedMarket();
    state.status = await runHostedRound({
      config, memory, state, forceDaily, resetDemo, signal, dailyState: stored[dailyStateKey],
      deps: {
        save, saveMemory,
        daily: (day, onProgress) => handleDailyMessage({ type: "pl.daily.run", source: "all",
          startDay: day.slice(0, 7) + "-01", endDay: day, windowId }, { signal, withBrowserSlot, onProgress }),
        market, rank: (items, count, signal) => rankHostedCandidates(settings, items, count, signal),
        peekMarket: demo ? undefined : (keyword, page, signal) => market(keyword, page, signal, { cacheOnly: true }),
        prepare: (picked, signal) => demo ? readDemoProduct(picked.candidate, signal) : loadHostedCandidate(picked.candidate, config, signal),
        generate: (item, count, signal, progress) => generateHostedKit(item, count, settings, imageModel, signal, progress),
        directory: id => openHostedDirectory(config.root, id, signal),
        list: (path, rows, options) => listHostedProducts(path, rows, { ...options, settings, withBrowserSlot }),
      },
    });
    signal.throwIfAborted();
    state.detail += " · 正在核对近七天活动";
    const finishedStatus = state.status;
    state.status = "running";
    await save();
    try {
      await readHostedCampaigns({config, withBrowserSlot, signal, windowId});
    } catch (error) {
      signal.throwIfAborted();
      state.notice = [state.notice, "活动读取失败 · " + error.message].filter(Boolean).join(" · ");
    }
    try {
      state.pricing = await preparePrices(windowId, signal);
      if (state.pricing?.message) state.notice = [state.notice,state.pricing.message].filter(Boolean).join(" · ");
    } catch (error) {
      signal.throwIfAborted();
      state.notice = [state.notice, "Temu 核价 · " + error.message].filter(Boolean).join(" · ");
    }
    state.detail = state.detail.replace(" · 正在核对近七天活动", "");
    state.status = finishedStatus;
  } catch (error) {
    state.status = signal.aborted ? "stopped" : "failed";
    state.error = error.message;
    if (!signal.aborted && error.code === "hosted-login") {
      state.status = "waiting-login";
      state.login = error.login;
      state.resume = state.output ? { platform: "both" } : { forceDaily, resetDemo, windowId };
    }
    if (error.retryAt) state.retryAt = error.retryAt;
  } finally {
    if (port) port.disconnect();
    state.finishedAt = Date.now();
    await save();
    await schedule(state);
  }
}

async function start(config, options = {}) {
  if (current) throw new Error("全托管已在运行。");
  const controller = new AbortController();
  current = controller;
  let execution;
  try {
    await chrome.alarms.clear(hostedAlarm);
    await adoptHostedTemuReviewTabs((await read(hostedStateKey))[hostedStateKey]);
    execution = execute(config, { ...options, signal: controller.signal });
  } catch (error) {
    current = undefined;
    throw error;
  }
  void execution.finally(() => { current = undefined; }).catch(() => {});
}

export async function restoreHosted() {
  const data = await read([hostedConfigKey, hostedStateKey]);
  if (current) return;
  const previous = data[hostedStateKey];
  await adoptHostedTemuReviewTabs(previous);
  if (current) return;
  if (previous?.restoredForm?.status === "running") {
    await store({ [hostedStateKey]: { ...previous, restoredForm: { ...previous.restoredForm, status: "interrupted" } } });
  }
  if (previous?.status === "waiting-login") {
    await schedule(previous);
    await resumeIfLoggedIn();
    return;
  }
  if (previous?.status === "running") {
    const state = { ...previous, status: "interrupted", finishedAt: Date.now(), error: "Chrome 已中断，已保留本地目录和商品页。" };
    await store({ [hostedStateKey]: state });
    await schedule(state);
  } else if (data[hostedConfigKey]?.enabled && !await chrome.alarms.get(hostedAlarm)) {
    await schedule(previous);
  }
}

function resumeIfLoggedIn(tabId) {
  return serialized(async () => {
    if (current) return;
    const data = await read([hostedStateKey, hostedConfigKey]);
    const state = data[hostedStateKey];
    if (state?.status !== "waiting-login" || !state.login ||
        Number.isInteger(tabId) && state.login.tabId !== tabId) return;
    if (await hostedLoginReturned(state.login, data[hostedConfigKey]?.shopId)) {
      await handleCommand({ type: "pl.hosted.resume" });
    }
  }).catch(() => {});
}

export function onHostedTabUpdated(tabId, change, tab) {
  if ((change.status === "complete" || change.url) && isHostedSellerUrl(tab?.url)) void resumeIfLoggedIn(tabId);
}

export function onHostedAlarm(alarm) {
  if (alarm.name === loginAlarm) { void resumeIfLoggedIn(); return; }
  if (alarm.name !== hostedAlarm || current) return;
  void serialized(async () => {
    const data = await read([hostedConfigKey, hostedStateKey]);
    const config = data[hostedConfigKey];
    if (data[hostedStateKey]?.status === "waiting-login") return;
    return config?.enabled && !current && start(hostedSettings(config));
  }).catch(() => {});
}

export function handleHostedMessage(msg) {
  return serialized(() => handleCommand(msg));
}

async function handleCommand(msg) {
  if (msg.type === "pl.hosted.pricingPrepare") {
    if (current) throw Error("当前全托管正在运行。");
    return preparePrices(msg.windowId, AbortSignal.timeout(120000), true);
  }
  if (["pl.hosted.campaigns","pl.hosted.campaignDetail","pl.hosted.prefillCampaign"].includes(msg.type)) {
    if (current) throw Error("本轮执行完成后可刷新活动或填写报名表。");
    const config = (await read(hostedConfigKey))[hostedConfigKey] || {};
    if (!config.shopId) config.shopId = defaultHostedShopId;
    if (msg.type !== "pl.hosted.campaigns") return fillCampaignFromSnapshot(msg,config,msg.type === "pl.hosted.campaignDetail");
    return readHostedCampaigns({config, withBrowserSlot, signal:AbortSignal.timeout(120000), windowId:msg.windowId});
  }
  if (msg.type === "pl.hosted.shop" || msg.type === "pl.hosted.verifySessions") {
    const config = (await read(hostedConfigKey))[hostedConfigKey] || {};
    return msg.type === "pl.hosted.shop" ? readHostedShop(msg.windowId, config.shopId) :
      verifyHostedSessions(config, { windowId: msg.windowId });
  }
  if (msg.type === "pl.hosted.openLogin") {
    const data = await read([hostedConfigKey, hostedStateKey]);
    if (data[hostedStateKey]?.status !== "waiting-login") throw new Error("当前没有等待登录的平台。");
    const state = data[hostedStateKey];
    const login = await openHostedLogin(state.login, data[hostedConfigKey]?.shopId);
    if (login.tabId !== state.login.tabId) await store({ [hostedStateKey]: { ...state, login } });
    return;
  }
  if (msg.type === "pl.hosted.resume") {
    if (current) throw new Error("全托管已在运行。");
    const data = await read([hostedConfigKey, hostedStateKey]);
    const state = data[hostedStateKey];
    if (state?.status !== "waiting-login") throw new Error("没有等待登录的全托管任务。");
    return state.resume?.platform ? handleCommand({ type: "pl.hosted.retry", ...state.resume }) :
      start(hostedSettings(data[hostedConfigKey]), { ...state.resume, previousLogin: state.login });
  }

  if (msg.type === "pl.hosted.stop") {
    const data = await read([hostedConfigKey, hostedStateKey]);
    const state = data[hostedStateKey];
    await store({ [hostedConfigKey]: { ...data[hostedConfigKey], enabled: false },
      ...(state?.status === "waiting-login" && { [hostedStateKey]: { ...state, status: "stopped", login: null, resume: null, error: null, detail: "已停止托管" } }) });
    await chrome.alarms.clear(hostedAlarm);
    await chrome.alarms.clear(loginAlarm);
    current?.abort();
    return;
  }
  if (msg.type === "pl.hosted.replayHistory") return listHostedTemuReplays();
  if (msg.type === "pl.hosted.restoreArchivedForm") {
    if (current) throw Error("本轮结束后可重新填写历史表单。");
    const entry = (await listHostedTemuReplays()).find(item => item.root === msg.root && item.folder === msg.folder);
    if (!entry) throw Error("未找到这件商品的本地填表记录。");
    const stored = await read([hostedConfigKey, hostedStateKey]);
    const config = hostedSettings(stored[hostedConfigKey]);
    if (!config.approved) throw Error("请先授权在 Temu 填写商品资料。");
    const row = { folder: entry.folder, state: "已保存" };
    const base = stored[hostedStateKey] || {};
    const controller = current = new AbortController();
    const publish = (status, error) => store({ [hostedStateKey]: { ...base, restoredForm: {
      root: entry.root, folder: entry.folder, status, error, tabId: row.temu?.tabId, url: row.temu?.url
    } } });
    async function refill() {
      let port;
      try {
        await publish("running");
        await verifyHostedSessions(config, {signal: controller.signal}, ["temu"]);
        const settings = await loadSettings();
        port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
        port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
        port.postMessage({ op: "ping" });
        await listHostedProducts(entry.root, [row], {config, settings, signal: controller.signal, slots: 1,
          withBrowserSlot, platform: "temu", save: () => publish("running")});
        controller.signal.throwIfAborted();
        if (!row.temu?.tabId) throw Error(row.error || row.temu?.issues?.join("、") || "未能打开商品表单。");
        const checked = await inspectHostedTemuReview(row);
        if (checked.status === "live") {
          await chrome.windows.update(checked.windowId, {focused: true});
          await chrome.tabs.update(checked.tabId, {active: true});
        }
        await publish(row.temu.status === "ready-for-review" && checked.status === "live" ? "done" : "review",
          row.temu.issues?.join("、"));
      } catch (error) {
        await publish(controller.signal.aborted ? "stopped" : "failed", error.message);
      } finally {
        if (port) port.disconnect();
        current = undefined;
        const latest = await read([hostedConfigKey, hostedStateKey]);
        if (latest[hostedConfigKey]?.enabled && !await chrome.alarms.get(hostedAlarm)) await schedule(latest[hostedStateKey]);
      }
    }
    void refill().catch(() => {});
    return {status: "running"};
  }
  if (msg.type === "pl.hosted.openTemuProduct") {
    const state = (await read(hostedStateKey))[hostedStateKey];
    const row = retainedTemuProduct(state,msg.runId,msg.folder);
    if (!row) throw Error("当前结果中的商品目录已变更。");
    const tab = Number.isInteger(row.temu?.tabId) ? await chrome.tabs.get(row.temu.tabId).catch(() => null) : null;
    const filling = current && row.temu?.status === "filling" && /^https:\/\/agentseller(?:-eu)?\.temu\.com\/goods\/(?:edit|create)(?:[/?#]|$)/u.test(tab?.url);
    const checked = filling ? { status: "live", tabId: tab.id, windowId: tab.windowId } : await inspectHostedTemuReview(row);
    if (checked.status === "live") {
      await chrome.windows.update(checked.windowId, { focused: true });
      await chrome.tabs.update(checked.tabId, { active: true });
      return { status: "live", tabId: checked.tabId };
    }
    if (checked.status === "unverified") throw Error("暂未读到原表单，请稍后重试。");
    if (current) throw Error("原表单已关闭，本轮结束后可用本地资料重新填表。");
    return handleCommand({type:"pl.hosted.retry",platform:"temu",runId:msg.runId,folder:msg.folder});
  }
  if (msg.type === "pl.hosted.retry") {
    if (current) throw new Error("全托管已在运行。");
    const platforms = msg.platform === "both" ? ["temu", "shopee"] : [msg.platform];
    if (platforms.some(platform => !["temu", "shopee"].includes(platform))) throw new Error("请选择要重填的平台。");
    const stored = await read([hostedStateKey, hostedConfigKey]);
    const state = stored[hostedStateKey];
    const config = hostedSettings(stored[hostedConfigKey]);
    const targeted = msg.folder !== undefined;
    const selected = targeted ? retainedTemuProduct(state,msg.runId,msg.folder) : null;
    if (targeted && (msg.platform !== "temu" || !selected)) throw Error("原轮次或商品目录已变更，请重新打开面板。");
    const work = platforms.map(platform => ({
      platform, rows: targeted ? [selected] : (state?.products || []).filter(row => canResumeHostedProduct(row, platform)),
    }))
      .filter(job => job.rows.length);
    if (!config.approved || !state?.output || !work.length) throw new Error("没有可以继续上传的平台商品。");
    if (platforms.includes("temu")) await adoptHostedTemuReviewTabs(state);
    const settings = await loadSettings();
    await chrome.alarms.clear(hostedAlarm);
    const controller = current = new AbortController();
    const previousLogin = state.login;
    delete state.login;
    delete state.resume;
    state.status = "running";
    state.stage = "list";
    state.stageAt = state.resumedAt = Date.now();
    delete state.finishedAt;
    state.detail = "用已保存的商品资料继续上传 " + work.map(({ platform }) => platform === "temu" ? "Temu" : "Shopee").join(" 和 ");
    delete state.error;
    let writes = Promise.resolve();
    const save = () => {
      const snapshot = structuredClone(state);
      const saved = writes.then(() => store({ [hostedStateKey]: snapshot }));
      writes = saved.catch(() => {});
      return saved;
    };
    const retry = async () => {
      let port;
      try {
        await save();
        state.shops = { ...state.shops, ...await verifyHostedSessions(config,
          { signal: controller.signal, previous: previousLogin }, work.map(job => job.platform)) };
        port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
        port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
        port.postMessage({ op: "ping" });
        const results = await runHostedPlatforms(work, ({ rows, platform }, slots) =>
          listHostedProducts(state.output, rows, { config, settings, signal: controller.signal, save, platform, slots }));
        const error = results.find(result => result.status === "rejected");
        if (error) throw error.reason;
        state.status = controller.signal.aborted ? "stopped" : state.products.length === config.count &&
          state.products.every(row => row.shopee?.phase === "created" && row.temu?.status === "ready-for-review") ? "done" : "review";
      } catch (error) {
        state.status = controller.signal.aborted ? "stopped" : "failed";
        state.error = error.message;
        if (!controller.signal.aborted && error.code === "hosted-login") {
          state.status = "waiting-login";
          state.login = error.login;
          state.resume = { platform: msg.platform, ...(targeted && { folder:msg.folder, runId:msg.runId }) };
        }
      } finally {
        if (port) port.disconnect();
        state.finishedAt = Date.now();
        await save();
        await schedule(state);
      }
    };
    void retry().finally(() => { current = undefined; }).catch(() => {});
    return;
  }
  if (!["pl.hosted.run", "pl.hosted.schedule"].includes(msg.type)) throw new Error("未知的全托管操作。");
  if (current) throw new Error("全托管已在运行。");
  const config = hostedSettings({ ...msg.config, enabled: msg.type === "pl.hosted.schedule" });
  if (!config.approved) throw new Error("请勾选执行授权。");
  await store({ [hostedConfigKey]: config });
  await start(config, { forceDaily: msg.forceDaily === true, resetDemo: msg.resetDemo === true, windowId: Number.isInteger(msg.windowId) ? msg.windowId : undefined });
}
