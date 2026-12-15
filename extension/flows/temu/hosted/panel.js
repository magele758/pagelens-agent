import { bindPricingPanel } from "./pricing/panel.js";
import { bindCampaignPanel } from "./campaigns/panel.js";
import { bindHostedJourney } from "./journey.js";
import { sellerTermLabels } from "./seller-terms.js";
import { canResumeHostedProduct, hostedConfigKey, hostedStateKey, hostedKeywords, hostedDailyLabel, sameDayReceipt } from "./flow.js";
import { dailySources, dailySelectionKey, savedDailyPlan } from "../../daily-operations/catalog.js";
import { dailyStateKey, dayInChina } from "../../daily-operations/history.js";
import { renderDailyPlatformProgress, renderDailyReport } from "../../../skill-components/daily-operations/cards.js";

const time = value => new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const phases = { running: "执行中", done: "已完成", review: "待核对", failed: "执行失败", interrupted: "已中断", "waiting-login": "等待店铺登录", stopped: "已停止" };
const temuStatuses = { "waiting-review-slot":"等待关闭前一张表", filling: "填表中", "ready-for-review": "已填表", "needs-review": "待核对", cancelled: "已停止" };
const shopeeStatuses = { running: "填表中", opening: "正在打开", submitting: "创建中", created: "已创建",
  "needs-review": "待核对", "submission-unknown": "提交结果待核实", cancelled: "已停止" };
const stageEstimates = { report: [97, 99, 35], prepare: [0, 5, 15], daily: [5, 23, 90], search: [23, 31, 40],
  review: [31, 43, 45], generate: [43, 79, 150], list: [79, 99, 180] };
const estimate = (from, to, seconds, at) => from + (to - from) *
  (1 - Math.exp(-Math.max(0, Date.now() - (at || Date.now())) / (seconds * 1000)));
const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text, ...(cls && { className: cls }) });

export function bindTemuHosted({ getTargetTab, onBack }) {
  const hostedDraftKey = "pagelens.temuHosted.draft.v1";
  const dialog = el("dialog", "", "pod-dialog hosted-dialog");
  dialog.id = "temu-hosted-dialog";
  dialog.setAttribute("aria-label", "Temu 全托管");
  dialog.innerHTML = `
    <header class="pod-header"><button type="button" class="pod-icon" data-action="back" aria-label="返回工作流">←</button>
      <h2>Temu 全托管</h2><button type="button" class="pod-icon" data-action="close" aria-label="关闭">×</button>
    </header>
    <main class="pod-body">
      <form class="pod-form">
        <label class="field">商品来源<select name="dataSource"><option value="geekbi">极鲸云实时搜索</option><option value="demo">内置样品库 · 20 件</option></select></label>
        <label class="field">轮换关键词<textarea name="keywords" rows="5" required spellcheck="false"></textarea></label>
        <div class="pod-grid">
          <label class="field">每轮商品数<input name="count" type="number" min="1" max="20" required></label>
          <label class="field">每件 SKC 数<input name="skcs" type="number" min="1" max="2" required></label>
          <label class="field">执行间隔（分钟）<input name="minutes" type="number" min="1" max="1440" required></label>
          <label class="field">活动最低毛利率（%）<input name="marginPct" type="number" min="0" max="99" step="1" required></label>
          <div class="field">Shopee 店铺<span data-ui="shop-name">运行时自动识别</span></div>
        </div>
        <label class="field">本地输出目录<input name="root" placeholder="/Users/…/Desktop/跨境/全托管" required></label>
        <details class="hosted-terms" data-ui="pricing"></details>
        <details class="hosted-terms" data-ui="seller-terms">
          <summary>商品经营参数</summary>
          <p class="hint">实时选品缺少卖家数据时，使用以下参数。金额单位为人民币，重量为千克，尺寸为厘米。</p>
          <div class="pod-grid">${Object.entries(sellerTermLabels).map(([key, label]) =>
            `<label class="field">${label}<input name="term-${key}" type="number" min="${key === "quantity" ? "0" : "0.000001"}" step="${key === "quantity" ? "1" : "any"}"></label>`).join("")}</div>
        </details>
        <div class="hosted-checks">
          <label><input type="checkbox" name="forceDaily"><span>本轮重新执行每日运营数据</span></label>
          <label hidden><input type="checkbox" name="resetDemo"><span>从第一件重新开始</span></label>
          <label><input type="checkbox" name="approved" required><span>允许模型处理商品资料和图片，并在目标 Shopee 店铺创建全球商品、在 Temu 填表</span></label>
        </div>
        <p class="hint">Shopee 只创建全球商品。Temu 填写后可从结果打开原表单核对。</p>
        <div class="pod-actions">
          <button type="submit" class="primary" value="run">执行一轮</button>
          <button type="submit" class="secondary" value="schedule">开启循环</button>
          <button type="button" class="secondary" data-action="stop">停止托管</button>
        </div>
        <p role="alert" class="hint" data-ui="error"></p>
      </form>
      <section aria-label="运行状态">
        <h3 data-ui="status">尚未运行</h3>
        <progress max="100" data-ui="progress" aria-label="全托管预计进度" hidden></progress>
        <p aria-live="polite" data-ui="detail"></p>
        <p data-ui="source-note" class="hint" hidden></p>
        <div data-ui="daily-progress" class="daily-source-lanes" aria-label="分平台采集进度" hidden></div>
        <div data-ui="journey"></div>
        <div data-ui="review-counts" class="hint"></div>
        <p data-ui="next" class="hint"></p>
        <p data-ui="output" class="hint" style="overflow-wrap:anywhere"></p>
        <div class="pod-actions">
          <button type="button" class="secondary" data-action="open-login" hidden>打开登录页</button>
          <button type="button" class="primary" data-action="resume-login" hidden>登录后继续</button>
          <button type="button" class="secondary" data-action="both" hidden>继续上传两平台</button>
          <button type="button" class="secondary" data-action="temu" hidden>继续填写 Temu</button>
          <button type="button" class="secondary" data-action="shopee" hidden>继续创建 Shopee 商品</button>
        </div>
        <div class="pod-list" data-ui="products"></div>
        <details data-ui="form-history" hidden><summary>已归档的 Temu 表单</summary>
          <div class="pod-list" data-ui="archived-forms"></div>
        </details>
        <p data-ui="restored-form" role="status" class="hint" hidden></p>
        <p data-ui="daily-note" class="hint" hidden></p>
        <article class="daily-report" data-ui="daily" hidden></article>
        <section data-ui="campaigns"></section>
      </section>
    </main>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form");
  const field = name => form.elements.namedItem(name);
  const ui = name => dialog.querySelector(`[data-ui="${name}"]`);
  const action = name => dialog.querySelector(`[data-action="${name}"]`);
  const call = async payload => {
    const reply = await chrome.runtime.sendMessage(payload);
    if (!reply?.ok) throw new Error(reply?.error || "无法联系全托管服务。");
    return reply.value;
  };
  bindPricingPanel(ui("pricing"), async () => call({type:"pl.hosted.pricingPrepare",windowId:(await getTargetTab?.())?.windowId}));
  const journey = bindHostedJourney(ui("journey"));
  const campaignKey = "pagelens.temuHosted.campaigns";
  let campaignData;
  const renderCampaigns = bindCampaignPanel(ui("campaigns"), {
    margin: () => Number(field("marginPct").value || 20),
    onRefresh: async () => {
      const access = { origins:["https://seller.shopee.cn/*","https://agentseller.temu.com/*"], permissions:["tabs"] };
      if (!await chrome.permissions.contains(access) && !await chrome.permissions.request(access)) throw Error("活动读取需要访问卖家后台。");
      return call({type:"pl.hosted.campaigns",windowId:(await getTargetTab?.())?.windowId});
    },
    onDetails: async (platform,id) => call({type:"pl.hosted.campaignDetail",platform,id,windowId:(await getTargetTab?.())?.windowId}),
    onPrefill: async (platform,id) => call({type:"pl.hosted.prefillCampaign",platform,id,marginPct:Number(field("marginPct").value || 20),windowId:(await getTargetTab?.())?.windowId}),
  });
  field("marginPct").addEventListener("input", () => renderCampaigns(campaignData));
  let config;
  let state;
  let sending = false;
  let unsavedDraft = null;
  let openingProduct = false;
  let dailyState;
  let renderedDaily;
  let timer;
  let progressRun;
  let progress = 0;

  function snapshotFormDraft() {
    return {
      dataSource: field("dataSource").value === "demo" ? "demo" : "geekbi",
      keywords: field("keywords").value.split(/\r?\n/u),
      count: field("count").value,
      skcs: field("skcs").value,
      minutes: field("minutes").value,
      marginPct: field("marginPct").value,
      root: field("root").value,
      approved: field("approved").checked === true,
      sellerDefaults: Object.fromEntries(Object.keys(sellerTermLabels).map(key => [key, field("term-" + key).value])),
    };
  }

  function persistDraft() {
    unsavedDraft = snapshotFormDraft();
    void chrome.storage?.local?.set?.({ [hostedDraftKey]: unsavedDraft }).catch?.(() => {});
  }

  function clearDraft() {
    unsavedDraft = null;
    void chrome.storage?.local?.remove?.(hostedDraftKey).catch?.(() => {});
  }

  for (const eventName of ["input", "change"]) {
    form.addEventListener(eventName, event => {
      const name = event.target?.name;
      if (!name || name === "forceDaily" || name === "resetDemo") return;
      persistDraft();
    });
  }

  function tick() {
    const bar = ui("progress");
    bar.hidden = state?.status !== "running";
    if (bar.hidden) return;
    const run = state.id + ":" + (state.resumedAt || "");
    if (progressRun !== run) {
      progressRun = run;
      progress = 0;
    }
    const [from, to, duration] = stageEstimates[state.stage] || stageEstimates.prepare;
    progress = Math.max(progress, estimate(from, to, duration, state.stageAt || state.startedAt));
    bar.value = progress;
    journey.tick(state);
    for (const [index, row] of (state.products || []).entries()) {
      const element = ui("generation-" + index);
      if (!element) continue;
      const { done = 0, total = 0, updatedAt = row.startedAt } = row.generation || {};
      const completed = total ? Math.min(94, done * 94 / total) : 0;
      element.value = estimate(completed, total ? Math.min(98, completed + 94 / total) : 25, 50, updatedAt);
    }
  }

  async function dailyAction(type, request, ids = []) {
    const status = ui("daily").querySelector("[data-daily-action-status]");
    try {
      const origins = [...new Set(ids.map(id => new URL(dailySources[id].url).origin + "/*"))];
      if (origins.length && !await chrome.permissions.contains({ origins }) &&
          !await chrome.permissions.request({ origins })) throw new Error("请允许访问所选站点。");
      const windowId = (await getTargetTab?.())?.windowId;
      await call({ type, ...request, windowId });
      if (status?.isConnected && type === "pl.daily.open") status.textContent = "已打开源页面。";
    } catch (error) { if (status?.isConnected) status.textContent = error.message; }
  }

  function renderDaily() {
    renderDailyPlatformProgress(ui("daily-progress"), state?.dailyProgress);
    const article = ui("daily");
    const reportTime = dailyState?.finishedAt || dailyState?.startedAt;
    const sameRunDay = reportTime && state?.startedAt && dayInChina(reportTime) === dayInChina(state.daily?.at || state.startedAt);
    article.hidden = !sameRunDay || !state.daily && state.stage !== "daily";
    if (article.hidden || renderedDaily === dailyState) return;
    renderedDaily = dailyState;
    renderDailyReport(article, dailyState, {
      onOpen: (source, section, details) => dailyAction("pl.daily.open",
        { source, section, ...details, ...dailyState.dates }, [source]),
      onRetry: selection => dailyAction("pl.daily.run", { source: "all", selection, ...dailyState.dates }, Object.keys(selection)),
      onSummarize: () => dailyAction("pl.daily.report", { startedAt: dailyState.startedAt }),
    });
  }
  async function renderHistory() {
    if (!dialog.open) return;
    try {
      const entries = await call({type: "pl.hosted.replayHistory"});
      ui("form-history").hidden = !entries.length;
      ui("archived-forms").replaceChildren(...entries.map(entry => {
        const line = el("article", "", "pod-card");
        const name = el("strong", entry.folder, "hosted-short-title");
        name.title = entry.root + "/" + entry.folder;
        const button = el("button", "从本地重新填写", "secondary");
        button.type = "button";
        button.disabled = state?.status === "running" || state?.restoredForm?.status === "running";
        button.onclick = async () => {
          button.disabled = true;
          try { await call({type: "pl.hosted.restoreArchivedForm", root:entry.root, folder:entry.folder}); }
          catch (error) { ui("error").textContent = error.message; }
          finally { await refresh(); }
        };
        line.append(name, button);
        return line;
      }));
    } catch (error) { ui("error").textContent = error.message; }
  }
  ui("form-history").addEventListener("toggle", () => { if (ui("form-history").open) void renderHistory(); });
  function render() {
    if (!dialog.open) return;
    const restoring = state?.restoredForm;
    const running = state?.status === "running" || restoring?.status === "running";
    const replayStatus = ui("restored-form");
    replayStatus.hidden = !restoring;
    if (restoring) replayStatus.textContent = [restoring.folder, phases[restoring.status], restoring.error].filter(Boolean).join(" · ");
    for (const button of form.querySelectorAll('button[type="submit"]')) button.disabled = sending || running;
    const waitingLogin = state?.status === "waiting-login";
    action("stop").disabled = sending || (!running && !waitingLogin && !config?.enabled);
    action("open-login").hidden = !waitingLogin;
    action("open-login").disabled = sending;
    action("resume-login").hidden = !waitingLogin;
    action("resume-login").disabled = sending;
    if (state?.shops?.shopee?.name) ui("shop-name").textContent = state.shops.shopee.name;
    for (const platform of ["temu", "shopee"]) {
      action(platform).hidden = running || !state?.output || !state.products?.some(row => canResumeHostedProduct(row, platform));
      action(platform).disabled = sending;
    }
    action("both").hidden = action("temu").hidden || action("shopee").hidden;
    action("both").disabled = sending;
    // Older runs stored only the skip marker. Recover the summary from their day's report.
    const receipt = state?.daily?.skipped && !state.daily.at && state.startedAt
      ? { ...sameDayReceipt(dailyState, dayInChina(state.startedAt)), skipped: true } : state?.daily;
    const daily = hostedDailyLabel(receipt);
    ui("status").textContent = phases[state?.status] || "尚未运行";
    ui("detail").textContent = state?.error || state?.detail || "";
    ui("source-note").textContent = state?.notice || "";
    ui("source-note").hidden = !state?.notice;
    ui("daily-note").textContent = daily;
    ui("daily-note").hidden = !daily;
    journey.render(state);
    ui("review-counts").replaceChildren(...(state?.pages || []).filter(page => !page.candidates).map(page => {
      const source = [page.keyword, `第 ${page.page} 页`].filter(Boolean).join(" · ");
      if (Number.isInteger(page.selected)) return el("p", `${source} · 可选 ${page.eligible} 件 · 本轮选用 ${page.selected} 件`);
      return el("p", `${source} · ${page.count} 件候选`);
    }));
    ui("next").textContent = config?.enabled && state?.nextAt ? "下次执行（北京时间） " + time(state.nextAt) :
      state?.retryAt ? "搜索额度预计恢复（北京时间） " + time(state.retryAt) : "";
    ui("output").textContent = state?.output || "";
    ui("products").replaceChildren(...(state?.products || []).map((row, index) => {
      const card = el("article", "", "pod-card");
      const status = row.state === "待处理" ? "上轮未完成" : row.state;
      card.append(el("strong", row.title), el("p", [status, row.error, row.review].filter(Boolean).join(" · "), "hint"));
      if (running && row.state === "生成中" && !row.image) {
        const bar = el("progress");
        bar.max = 100;
        bar.dataset.ui = "generation-" + index;
        bar.setAttribute("aria-label", "套图生成预计进度");
        card.append(bar);
      }
      for (const platform of ["shopee", "temu"]) {
        const item = row[platform];
        if (!item) continue;
        const title = platform === "shopee" ? "Shopee" : "Temu";
        const stage = platform === "shopee" ? shopeeStatuses[item.phase] : temuStatuses[item.status];
        const id = item.receipt?.globalItemId || item.globalItemId;
        card.append(el("p", [title, stage || "处理中", item.category, id].filter(Boolean).join(" · ")));
        const receipt = item.receipt;
        const issues = item.issues || [receipt?.code, typeof receipt?.details === "string" ? receipt.details : receipt?.details?.error,
          ...(receipt?.requiredIssues || receipt?.details?.issues || []).map(issue =>
            [issue.label, issue.message].filter(Boolean).join(" · "))].filter(Boolean);
        if (issues.length) card.append(el("p", issues.join("、"), "hint"));
        if (platform === "temu" && row.folder && state?.output && item.status !== "waiting-review-slot") {
          const button = el("button", Number.isInteger(item.tabId) ? "打开 Temu 表单" : "用本地资料重新填表", "secondary");
          button.type = "button";
          button.disabled = running || sending || openingProduct;
          const runId = state.id;
          button.onclick = async () => {
            if (openingProduct || sending || running) return;
            openingProduct = true;
            button.disabled = true;
            try {
              await call({type:"pl.hosted.openTemuProduct",runId,folder:row.folder});
            } catch(error) { ui("error").textContent = error.message; }
            finally { openingProduct = false; render(); }
          };
          card.append(button);
          continue;
        }
        if (platform === "temu") continue;
        if (Number.isInteger(item.tabId) || /^\d+$/u.test(id || "")) {
          const button = el("button", "打开 " + title, "secondary");
          button.type = "button";
          button.disabled = openingProduct;
          button.onclick = async () => {
            if (openingProduct) return;
            openingProduct = true;
            button.disabled = true;
            try {
              const savedUrl = /^\d+$/u.test(id || "") &&
                /^\d+$/u.test(config?.shopId || "") ? `https://seller.shopee.cn/portal/mtsku/${id}?cnsc_shop_id=${config.shopId}` : null;
              const tab = Number.isInteger(item.tabId) ? await chrome.tabs.get(item.tabId).catch(() => null) : null;
              if (tab && (tab.url === item.url || tab.url === savedUrl || !item.url && !savedUrl)) {
                await chrome.windows.update(tab.windowId, { focused: true });
                await chrome.tabs.update(tab.id, { active: true });
              } else if (savedUrl) {
                await chrome.tabs.create({ url:savedUrl });
              } else {
                throw new Error("该工作标签已关闭或已离开商品表单。");
              }
            } catch (error) { ui("error").textContent = error.message; }
            finally { openingProduct = false; render(); }
          };
          card.append(button);
        }
      }
      return card;
    }));
    renderDaily();
    renderCampaigns(campaignData);
    tick();
  }

  async function refresh() {
    const saved = await chrome.storage.local.get([hostedConfigKey, hostedStateKey]);
    config = saved[hostedConfigKey];
    state = saved[hostedStateKey];
    render();
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes["pagelens.temuHosted.replayable.v1"] && dialog.open) void renderHistory();
    if (changes[campaignKey]) {campaignData = changes[campaignKey].newValue; if (dialog.open) renderCampaigns(campaignData);}
    if (changes[dailyStateKey]) {
      dailyState = changes[dailyStateKey].newValue;
      if (dialog.open) render();
    }
    if (changes[hostedConfigKey] || changes[hostedStateKey]) {
      const statusChanged = changes[hostedStateKey] && (
        changes[hostedStateKey].oldValue?.status !== changes[hostedStateKey].newValue?.status ||
        changes[hostedStateKey].oldValue?.restoredForm?.status !== changes[hostedStateKey].newValue?.restoredForm?.status);
      void refresh().then(() => { if (statusChanged && ui("form-history").open) void renderHistory(); });
    }
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (sending) return;
    sending = true;
    const submittedDraft = unsavedDraft;
    ui("error").textContent = "";
    render();
    try {
      const data = Object.fromEntries(new FormData(form));
      if (config?.shopId) data.shopId = config.shopId;
      const access = { permissions: ["nativeMessaging", "tabs"], origins: [...(data.dataSource === "demo" ? [] : ["https://open.geekbi.com/*", "https://*.kwcdn.com/*"]), "https://agentseller.temu.com/*", "https://seller.shopee.cn/*"] };
      if (field("forceDaily").checked || !sameDayReceipt(dailyState, dayInChina())) {
        const selected = await chrome.storage.local.get(dailySelectionKey);
        const plan = savedDailyPlan(selected[dailySelectionKey]);
        access.origins = [...new Set([...access.origins, ...Object.keys(plan).map(key => new URL(dailySources[key].url).origin + "/*")])];
      }
      if (!await chrome.permissions.contains(access) && !await chrome.permissions.request(access)) {
        throw new Error("请允许 PageLens 访问商品图片、目标店铺和本机商品目录。");
      }
      const tab = await getTargetTab?.();
      await call({ type: event.submitter?.value === "schedule" ? "pl.hosted.schedule" : "pl.hosted.run",
        windowId: tab?.windowId, resetDemo: data.dataSource === "demo" && field("resetDemo").checked, forceDaily: field("forceDaily").checked,
        config: { ...data, keywords: data.keywords.split(/\r?\n/u), sellerDefaults: Object.fromEntries(Object.keys(sellerTermLabels).map(key => [key, field("term-" + key).value])), approved: field("approved").checked } });
      field("forceDaily").checked = false;
      field("resetDemo").checked = false;
      if (unsavedDraft === submittedDraft) clearDraft();
    } catch (error) { ui("error").textContent = error.message; }
    finally { sending = false; await refresh(); }
  });
  action("open-login").onclick = async () => {
    if (sending) return;
    sending = true;
    ui("error").textContent = "";
    render();
    try { await call({ type: "pl.hosted.openLogin" }); }
    catch (error) { ui("error").textContent = error.message; }
    finally { sending = false; render(); }
  };
  action("resume-login").onclick = async () => {
    if (sending) return;
    sending = true;
    ui("error").textContent = "";
    render();
    try { await call({ type: "pl.hosted.resume" }); }
    catch (error) { ui("error").textContent = error.message; }
    finally { sending = false; await refresh(); }
  };
  action("stop").onclick = async () => {
    if (sending) return;
    sending = true;
    ui("error").textContent = "";
    render();
    try { await call({ type: "pl.hosted.stop" }); }
    catch (error) { ui("error").textContent = error.message; }
    finally { sending = false; await refresh(); }
  };
  for (const platform of ["temu", "shopee", "both"]) action(platform).onclick = async () => {
    if (sending) return;
    sending = true;
    ui("error").textContent = "";
    render();
    try { await call({ type: "pl.hosted.retry", platform }); }
    catch (error) { ui("error").textContent = error.message; }
    finally { sending = false; await refresh(); }
  };
  dialog.addEventListener("close", () => {
    clearInterval(timer);
    timer = undefined;
  });
  function updateSource() {
    const demo = field("dataSource").value === "demo";
    field("keywords").closest("label").hidden = demo;
    field("keywords").required = !demo;
    field("resetDemo").closest("label").hidden = !demo;
    ui("seller-terms").hidden = demo;
  }
  field("dataSource").onchange = updateSource;
  action("close").onclick = () => dialog.close();
  action("back").onclick = () => { dialog.close(); onBack?.(); };
  return async () => {
    await refresh();
    const reports = await chrome.storage.local.get([dailyStateKey, campaignKey, hostedDraftKey]);
    dailyState = reports[dailyStateKey];
    campaignData = reports[campaignKey];
    const storedDraft = reports[hostedDraftKey];
    const activeDraft = unsavedDraft || (storedDraft && typeof storedDraft === "object" && !Array.isArray(storedDraft) ? storedDraft : null);
    const sourceValues = activeDraft || config;
    const tab = await getTargetTab?.();
    ui("shop-name").textContent = state?.shops?.shopee?.name || "运行时自动识别";
    void call({ type: "pl.hosted.shop", windowId: tab?.windowId }).then(shop => {
      if (shop?.name) ui("shop-name").textContent = shop.name;
    }).catch(() => {});
    field("keywords").value = (Array.isArray(sourceValues?.keywords) ? sourceValues.keywords : hostedKeywords).join("\n");
    for (const [key, value] of Object.entries({ root: "", count: 2, skcs: 2, minutes: 20, marginPct: 20 })) {
      const saved = sourceValues?.[key] ?? value;
      field(key).value = key === "skcs" && saved !== "" ? Math.min(2, Number(saved)) : saved;
    }
    field("dataSource").value = sourceValues?.dataSource === "demo" ? "demo" : "geekbi";
    updateSource();
    field("approved").checked = sourceValues?.approved === true;
    field("forceDaily").checked = false;
    field("resetDemo").checked = false;
    for (const key of Object.keys(sellerTermLabels)) field("term-" + key).value = sourceValues?.sellerDefaults?.[key] ?? "";
    if (!dialog.open) dialog.showModal();
    void renderHistory();
    timer ||= setInterval(tick, 500);
    render();
    return true;
  };
}
