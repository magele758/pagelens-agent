import { applyXhsRemotePayload, formatXhsRemoteRuleLabel } from "./remote-config.js";
import { isXiaohongshuNoteUrl, XHS_FEATURES } from "./routes.js";
import { buildDmPreview } from "./dm-copy.js";
import { emitXhsRunReport } from "./telemetry.js";

const INTENT_LABELS = { high: "高意向", medium: "中意向", watch: "观察", irrelevant: "无关/排除" };
const PACING_LABELS = {
  standard: "标准拟人（推荐）",
  relaxed: "深度慢读（更稳）",
  fast: "快速浏览",
};
const OUTREACH_LABELS = {
  dry_run_ready: "演练可触达",
  scheduled: "已计划",
  prefilled: "已预填",
  sent: "已发送",
  failed: "失败",
  halted: "已停止",
  blocked_quiet_hours: "夜间静默",
  blocked_sensitive: "敏感词拦截",
  blocked_duplicate_text: "话术过于相似",
  skipped_cooldown: "冷却中",
  skipped_stranger_limit: "陌生人未回复",
  skipped_quota: "已达配额",
};

function withPanelRequestId(message, requestId) {
  const text = String(message ?? "");
  const id = String(requestId ?? "").trim();
  if (!id || text.includes(id)) return text;
  return `${text}（请求号 ${id}）`;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function panelMarkup(policy, scoring, pacingProfiles) {
  const css = element("link");
  css.rel = "stylesheet";
  css.href = new URL("./panel.css", import.meta.url).href;
  document.head.append(css);

  const dialog = element("dialog");
  dialog.id = "xhs-lead-dialog";
  dialog.setAttribute("aria-labelledby", "xhs-title");
  dialog.innerHTML = `
    <header class="xhs-heading">
      <button id="xhs-back" class="icon-btn" type="button" aria-label="返回工作流" title="返回工作流">
        <svg class="ico" aria-hidden="true"><use href="#i-back"></use></svg>
      </button>
      <h2 id="xhs-title"></h2>
      <button id="xhs-close" class="icon-btn" type="button" aria-label="关闭小红书工作流" title="关闭">
        <svg class="ico" aria-hidden="true"><use href="#i-close"></use></svg>
      </button>
    </header>
    <div class="xhs-body">
      <section aria-labelledby="xhs-collection-title">
        <h3 id="xhs-collection-title">热点话题与高质量笔记采集</h3>
        <label class="xhs-field">市场获客目标与目标客户画像
          <textarea id="xhs-marketing-goal" rows="3" maxlength="1000" placeholder="例如：我们卖什么产品或服务；目标买家是谁、有哪些痛点；需要排除的人群（同行、代运营、广告号）" aria-label="市场获客目标与目标客户画像"></textarea>
        </label>
        <p class="xhs-muted">单人私信会参考原帖和留言。填写产品、适用人群和能解决的问题后，模型可据此推荐。留空也能起草。</p>
        <label class="xhs-field">关键词或话题
          <textarea id="xhs-keywords" rows="2" placeholder="AI工具, 独立开发, 效率神器" aria-label="关键词或话题" aria-describedby="xhs-keywords-hint"></textarea>
        </label>
        <p id="xhs-keywords-hint" class="xhs-muted">以逗号或换行分隔。留空时从发现页选取热点。</p>
        <div id="xhs-hot-topics" class="xhs-row" role="group" aria-label="发现页热点话题" hidden></div>
        <div class="xhs-row">
          <button id="xhs-fetch-topics" type="button" aria-label="读取当前页热点">读取当前页热点</button>
          <button id="xhs-suggest-keywords" type="button" aria-label="AI 建议搜索词">AI 建议搜索词</button>
        </div>
        <div class="xhs-grid">
          <label class="xhs-field">排序
            <select id="xhs-sort" aria-label="排序">
              <option value="general">综合推荐</option>
              <option value="hot">最热</option>
              <option value="latest">最新</option>
            </select>
          </label>
          <label class="xhs-field">最低点赞
            <input id="xhs-min-likes" type="number" min="0" step="1" required aria-label="最低点赞">
          </label>
          <label class="xhs-field">最低评论
            <input id="xhs-min-comments" type="number" min="0" step="1" required aria-label="最低评论">
          </label>
          <label class="xhs-field">采集笔记上限
            <input id="xhs-max-notes" type="number" min="1" step="1" required aria-label="采集笔记上限">
          </label>
        </div>
        <label class="xhs-check">
          <input id="xhs-include-authors" type="checkbox" aria-label="包含笔记作者">包含笔记作者
        </label>
        <label class="xhs-field">意向关键词
          <textarea id="xhs-intent-keywords" rows="2" aria-label="意向关键词"></textarea>
        </label>
        <label class="xhs-field">阅读节奏
          <select id="xhs-pacing" aria-label="阅读节奏" aria-describedby="xhs-pacing-hint"></select>
        </label>
        <p id="xhs-pacing-hint" class="xhs-muted">当前页模拟点击打开笔记，并按拟人阅读节奏停留、滚动（避免批量直跳链接触发风控）。</p>
        <label class="xhs-check">
          <input id="xhs-use-model" type="checkbox" aria-label="启用模型分析和单人私信建议">启用模型分析和单人私信建议
        </label>
        <label class="xhs-field">分类标签（用于 CRM 关联搜索）
          <input id="xhs-category-tags" type="text" placeholder="例如：AI工具, 独立开发, 热点选题（逗号分隔）" aria-label="分类标签（用于 CRM 关联搜索）" autocomplete="off">
        </label>
        <div class="xhs-row">
          <button id="xhs-tags-from-keywords" type="button" aria-label="从关键词填入分类标签">填入当前关键词</button>
          <label class="xhs-check">
            <input id="xhs-auto-tag-keywords" type="checkbox" aria-label="上报时自动附带关键词与话题标签">上报时自动附带关键词与话题标签
          </label>
        </div>
        <label class="xhs-check">
          <input id="xhs-auto-upload-crm" type="checkbox" aria-label="采集完成后自动上传有价值用户到 CRM">采集完成后自动上传有价值用户到 CRM
        </label>
        <div class="xhs-row">
          <button id="xhs-collect" class="xhs-primary" type="button" aria-label="开始搜索并收集潜在用户">开始搜索并收集潜在用户</button>
          <button id="xhs-stop" type="button" aria-label="停止当前操作" hidden>停止</button>
        </div>
      </section>
      <section aria-labelledby="xhs-results-title">
        <h3 id="xhs-results-title">潜在用户列表与导出</h3>
        <p id="xhs-summary" class="xhs-caption"></p>
        <p id="xhs-status" role="status" aria-label="工作流状态"></p>
        <div id="xhs-ai-summary" role="region" aria-label="AI 市场洞察" hidden></div>
        <div class="xhs-row">
          <label class="xhs-field">意向筛选
            <select id="xhs-intent-filter" aria-label="意向筛选">
              <option value="qualified">AI 匹配客户（过滤无关）</option>
              <option value="all">全部</option>
              <option value="signaled">有信号（&gt;0分）</option>
              <option value="high">高意向</option>
              <option value="medium">中意向</option>
              <option value="irrelevant">已排除无关/同行</option>
            </select>
          </label>
          <button id="xhs-reanalyze" type="button" aria-label="用模型重新分析">用模型重新分析</button>
          <button id="xhs-select-all" type="button" aria-label="全选当前筛选结果">全选</button>
          <button id="xhs-invert-selection" type="button" aria-label="反选当前筛选结果">反选</button>
        </div>
        <ul id="xhs-lead-list" aria-label="潜在用户列表"></ul>
        <div class="xhs-row">
          <button id="xhs-export-json" type="button" aria-label="导出 JSON">导出 JSON</button>
          <button id="xhs-export-csv" type="button" aria-label="导出 CSV">导出 CSV</button>
          <button id="xhs-upload-crm" class="xhs-primary" type="button" aria-label="上传有价值用户到 CRM (0)">上传有价值用户到 CRM (0)</button>
          <a id="xhs-open-crm" target="_blank" rel="noopener" hidden>打开 CRM</a>
        </div>
        <div class="xhs-row">
          <button id="xhs-crm-config-toggle" type="button" aria-expanded="false" aria-controls="xhs-crm-config">CRM 地址</button>
          <p id="xhs-crm-lock-hint" class="xhs-muted" hidden></p>
        </div>
        <div id="xhs-crm-config" hidden>
          <label class="xhs-field">ai-agent-node 地址
            <input id="xhs-crm-base-url" type="url" placeholder="http://127.0.0.1:8811" aria-label="CRM 地址" autocomplete="off">
          </label>
          <div class="xhs-row">
            <button id="xhs-crm-save-url" type="button">保存</button>
          </div>
          <p class="xhs-muted">例如 http://127.0.0.1:8811 或公司网关地址。</p>
        </div>
      </section>
      <section aria-labelledby="xhs-outreach-title">
        <h3 id="xhs-outreach-title">安全触达策略</h3>
        <label class="xhs-field">账号风控档位
          <select id="xhs-policy-tier" aria-label="账号风控档位"></select>
        </label>
        <p id="xhs-policy-summary" class="xhs-muted"></p>
        <p id="xhs-quota-status" class="xhs-caption" role="status" aria-label="剩余配额"></p>
        <div class="xhs-grid">
          <label class="xhs-field">触达渠道
            <select id="xhs-channel" aria-label="触达渠道">
              <option value="comment_reply">评论区回复</option>
              <option value="dm">私信触达</option>
            </select>
          </label>
          <label class="xhs-field">执行方式
            <select id="xhs-exec-mode" aria-label="执行方式">
              <option value="prefill_only">仅预填不点发送</option>
              <option value="live_send">受控自动发送</option>
            </select>
          </label>
        </div>
        <label class="xhs-check">
          <input id="xhs-real-send-toggle" type="checkbox" autocomplete="off">
          允许真实发送运营消息（默认关闭，填写私信草稿无需开启）
        </label>
        <p id="xhs-dry-run-hint" class="xhs-caption">演练不会向小红书发送任何真实消息。只选 1 位用户并选择「私信触达」，演练后可确认填入站内草稿。</p>
        <div id="xhs-live-warning" class="xhs-warning" hidden>
          <p>已开启真实触达。选择自动发送会直接发出评论或私信，请核对话术、所选用户与执行方式。</p>
          <label class="xhs-check">
            <input id="xhs-live-confirm" type="checkbox" autocomplete="off" aria-label="确认按当前设置执行本次触达">
            确认按当前设置执行本次触达
          </label>
        </div>
        <label class="xhs-field">话术模板（每行一条）
          <textarea id="xhs-templates" rows="4" aria-label="话术模板（每行一条）" aria-describedby="xhs-safety-check"></textarea>
        </label>
        <p class="xhs-muted">单人私信演练会根据原帖改写默认开场，保留自定义模板。请核对下方实际草稿。</p>
        <p id="xhs-safety-check" role="status" aria-label="敏感词检测"></p>
        <div class="xhs-row">
          <button id="xhs-run-outreach" class="xhs-primary" type="button"></button>
          <button id="xhs-stop-outreach" type="button" aria-label="停止触达" hidden>停止触达</button>
        </div>
        <div id="xhs-outreach-preview" class="xhs-preview" role="region" aria-label="触达计划与回执" aria-live="polite" hidden></div>
      </section>
    </div>`;
  document.body.append(dialog);
  const panel = Object.fromEntries([...dialog.querySelectorAll("[id]")].map(node => [node.id.slice(4), node]));
  panel.title.textContent = XHS_FEATURES["xhs-lead-discovery"].title;
  const defaults = scoring.DEFAULT_COLLECTION_CRITERIA;
  panel["min-likes"].value = defaults.minLikes;
  panel["min-comments"].value = defaults.minComments;
  panel["max-notes"].value = defaults.maxNotes;
  panel["include-authors"].checked = defaults.includeAuthors;
  panel["use-model"].checked = true;
  panel["auto-tag-keywords"].checked = true;
  panel["auto-upload-crm"].checked = false;
  for (const [id, profile] of Object.entries(pacingProfiles)) {
    const option = element("option", PACING_LABELS[id] || profile?.label || id);
    option.value = id;
    panel.pacing.append(option);
  }
  panel.pacing.value = "standard";
  panel["intent-keywords"].value = defaults.intentKeywords.join("，");
  panel.templates.value = policy.DEFAULT_MESSAGE_TEMPLATES.join("\n");
  for (const { id, label } of Object.values(policy.XHS_OUTREACH_TIERS)) {
    const option = element("option", label);
    option.value = id;
    panel["policy-tier"].append(option);
  }
  return { panel, dialog };
}

function inCooldown(record, days, now) {
  const duration = days * 24 * 60 * 60 * 1000;
  if (typeof record === "number") return record + duration > now;
  if (!record || !(record.realTouch || record.mode === "live_send" || record.lastMode === "live_send")) return false;
  const until = Number(record.cooldownUntil ?? record.until);
  return (Number.isFinite(until) && until > 0 ? until : Number(record.lastAt ?? record.at) + duration) > now;
}

function leadDisplayTags(lead) {
  const source = Array.isArray(lead?.tags) && lead.tags.length
    ? lead.tags
    : Array.isArray(lead?.crmTags) && lead.crmTags.length
      ? lead.crmTags
      : (lead?.matchedTopic ? [lead.matchedTopic] : []);
  const seen = new Set();
  const out = [];
  for (const raw of source) {
    const clean = String(raw ?? "").replace(/^#+|#+$/g, "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

function leadRow(index, lead, checked, cooldown, onSelect) {
  const row = element("li", "", "xhs-lead");
  const label = element("label", "", "xhs-check");
  const check = element("input");
  const name = lead.nickname || "未显示昵称";
  check.id = `xhs-lead-select-${index}`;
  check.type = "checkbox";
  check.checked = checked;
  check.setAttribute("aria-label", `选择 ${name}`);
  check.addEventListener("change", () => onSelect(index, check.checked));
  const identity = element("span", "", "xhs-row");
  const intent = element("span", `${INTENT_LABELS[lead.tier] ?? "观察"} · ${lead.intentScore ?? 0} 分`, "xhs-badge");
  intent.dataset.intent = lead.tier || "watch";
  identity.append(element("strong", name), element("span", lead.role === "author" ? "作者" : "评论用户", "xhs-badge"), intent);
  if (cooldown) identity.append(element("span", "冷却中", "xhs-badge xhs-warning"));
  if (lead.aiAnalyzed) {
    identity.append(element("span", "AI 精准", "xhs-badge xhs-ai-badge"));
    if (lead.buyerStage) identity.append(element("span", lead.buyerStage, "xhs-badge xhs-stage-badge"));
  }
  if (lead.crmSyncedAt) identity.append(element("span", "已入 CRM", "xhs-badge xhs-crm-badge"));
  for (const tag of leadDisplayTags(lead)) {
    identity.append(element("span", `#${tag}`, "xhs-badge xhs-tag-badge"));
  }
  label.append(check, identity);
  row.append(label);
  if (isXiaohongshuNoteUrl(lead.sourceNoteUrl)) {
    const link = element("a", lead.sourceNoteTitle || "来源笔记");
    link.id = `xhs-lead-note-${index}`;
    link.href = lead.sourceNoteUrl;
    link.target = "_blank";
    link.rel = "noopener";
    link.setAttribute("aria-label", `查看来源笔记 ${link.textContent}`);
    row.append(link);
  } else if (lead.sourceNoteTitle) {
    row.append(element("p", lead.sourceNoteTitle));
  }
  if (lead.commentExcerpt) row.append(element("p", lead.commentExcerpt));
  if (lead.intentKeywords?.length) row.append(element("p", `命中意向词　${lead.intentKeywords.join("、")}`, "xhs-muted"));
  if (lead.aiAnalyzed) {
    for (const [prefix, value] of [["痛点", lead.painPoint], ["匹配理由", lead.matchReason], ["建议切入", lead.suggestedAngle]]) {
      if (value) row.append(element("p", `${prefix}　${value}`, "xhs-lead-insight"));
    }
  }
  return row;
}

function showDmContext(row, copy) {
  const source = element(isXiaohongshuNoteUrl(copy.sourceNoteUrl) ? "a" : "span", copy.title || "查看来源笔记");
  if (source.tagName === "A") {
    source.href = copy.sourceNoteUrl;
    source.target = "_blank";
    source.rel = "noopener";
  }
  if (copy.title || source.href) {
    const line = element("div", "原帖　");
    line.append(source);
    row.append(line);
  }
  if (copy.excerpt) row.append(element("div", (copy.role === "author" ? "正文　" : "留言　") + copy.excerpt));
  if (copy.reason) row.append(element("div", "联系理由　" + copy.reason, "xhs-muted"));
  row.append(element("div", copy.label, "xhs-muted"));
}

function showReceipt(target, receipt, dmCopy) {
  const { mode, results = [], summary = {}, plan, warnings = [] } = receipt;
  const titles = { dry_run: "演练计划", prefill_only: "预填回执", live_send: "发送回执" };
  const counts = mode === "dry_run" ? `可触达 ${summary.dryRunReady ?? 0} 条 · 跳过 ${summary.skipped ?? 0} 条`
    : `已发送 ${summary.sent ?? 0} 条 · 已预填 ${summary.prefilled ?? 0} 条 · 失败 ${summary.failed ?? 0} 条`;
  const list = element("ol");
  for (const item of results) {
    const row = element("li");
    const nickname = plan?.items?.[item.index]?.lead?.nickname || item.userId;
    const delay = item.delaySec > 0
      ? `预计等待 ${item.delaySec} 秒`
      : (item.status === "dry_run_ready" || item.status === "scheduled")
        ? "预计等待 0 秒（首条）"
        : "";
    row.append(element("strong", [nickname, OUTREACH_LABELS[item.status] || item.status, delay].filter(Boolean).join(" · ")));
    if (dmCopy) showDmContext(row, dmCopy);
    if (item.message) {
      if (dmCopy) row.append(element("strong", "私信草稿"));
      row.append(element("p", item.message, dmCopy ? "xhs-dm-text" : ""));
    }
    if (item.status === "prefilled" && item.unchanged) row.append(element("p", "输入框已有相同草稿，已保留原文。", "xhs-muted"));
    for (const detail of [item.error, ...(item.reasons || []), ...(item.warnings || [])].filter(Boolean)) {
      row.append(element("p", detail, "xhs-muted"));
    }
    list.append(row);
  }
  const notices = [...new Set([receipt.error, receipt.blockedAllReason, ...warnings,
    plan?.activeHoursOk === false && mode !== "live_send" ? "当前处于夜间静默时段" : "",
  ].filter(Boolean))];
  target.replaceChildren(element("strong", `${titles[mode] ?? "触达结果"} · ${counts}`),
    ...notices.map(text => element("p", text, "xhs-muted")), list);
  target.hidden = false;
}

function connectPanel(deps, policy, scoring) {
  const { getTargetTab, isAgentBusy, downloadText, onBack, storage, getSettings,
    collectTopics, discoverLeads, runOutreach, loadReport, loadLedger,
    suggestKeywords, suggestDmAdvice, reanalyzeReport, loadGoal, saveGoal, pacingProfiles, prepareRemoteFlow,
    getCrmGatewayStatus, uploadToCrm, syncCrmOutcome, confirmContact, saveReport, loadCrmBaseUrl, saveCrmBaseUrl,
    loadCrmPrefs, saveCrmPrefs, ensureCrmPermission, reportRemoteEvent = null, crm } = deps;
  const { selectValuableLeads, resolveCrmBaseUrl, buildCrmPageUrl, normalizeCrmBaseUrl, parseCategoryTags, stampCrmLeads } = crm;
  const { panel: p, dialog } = panelMarkup(policy, scoring, pacingProfiles);
  const numberFields = [p["min-likes"], p["min-comments"], p["max-notes"]];
  const filter = p["intent-filter"];
  const selected = new Set();
  const toggle = p["real-send-toggle"];
  const confirm = p["live-confirm"];
  const executionMode = p["exec-mode"];
  const outreach = p["run-outreach"];
  const preview = p["outreach-preview"];
  const tier = () => policy.XHS_OUTREACH_TIERS[p["policy-tier"].value];
  const leads = () => report?.leads ?? [];
  const visibleIndices = () => leads().map((_, index) => index)
    .filter(index => {
      if (filter.value === "all") return true;
      if (filter.value === "qualified") return leads()[index].tier !== "irrelevant";
      if (filter.value === "signaled") return Number(leads()[index].intentScore || 0) > 0;
      return leads()[index].tier === filter.value;
    });
  let report, ledger, working;
  let topics = [];
  let templateErrors = [];
  const suggestions = new Map();
  let generation = 0;
  let restoring = false;
  let remoteGate = false;
  let prechecking = false;
  let remoteRuleLabel = "";
  let lastRemoteRelease = null;
  let gatewayStatus = null;
  let crmResolved = { baseUrl: "", source: "none", locked: false, crmUrl: "" };
  const missingCrmUrlMessage = "请先填写 ai-agent-node 地址，例如 http://127.0.0.1:8811 或公司网关地址。";

  function status(message, failed = false) {
    const text = remoteRuleLabel
      ? [remoteRuleLabel, message].filter(Boolean).join(" · ")
      : (message || "");
    p.status.textContent = text;
    p.status.toggleAttribute("data-error", failed);
  }

  function renderPolicy() {
    const spec = tier();
    const rest = `${spec.restBreakMinSec / 60}–${spec.restBreakMaxSec / 60} 分钟`;
    p["policy-summary"].textContent =
      `私信 ${spec.dm.hourlyCap} 人/小时 · ${spec.dm.dailyCap} 人/日 · 间隔 ${spec.dm.minIntervalSec}–${spec.dm.maxIntervalSec} 秒。\n` +
      `评论 ${spec.comment.hourlyCap} 条/小时 · ${spec.comment.dailyCap} 条/日 · 间隔 ${spec.comment.minIntervalSec}–${spec.comment.maxIntervalSec} 秒。\n` +
      `达到 ${spec.sessionBurstLimit} 条或累计间隔 20 分钟后休息 ${rest}。真实发送限本机时间 08:30–22:30，同一用户冷却 ${spec.userCooldownDays} 天，陌生人未回复前最多 1 条私信。`;
    if (!ledger) {
      p["quota-status"].textContent = restoring ? "正在读取触达配额…" : "暂时无法读取触达配额。";
      return;
    }
    const { hourly, daily } = policy.getQuotaSnapshot(ledger, { tier: spec.id, channel: p.channel.value });
    p["quota-status"].textContent = `剩余配额　小时 ${hourly.remaining}/${hourly.cap} · 今日 ${daily.remaining}/${daily.cap}`;
  }

  function currentSettings() {
    if (typeof getSettings !== "function") return undefined;
    try { return getSettings() ?? undefined; } catch { return undefined; }
  }

  function setCrmLink(url) {
    const link = p["open-crm"];
    const href = normalizeCrmBaseUrl(url);
    if (!href) {
      link.hidden = true;
      link.removeAttribute("href");
      return;
    }
    link.href = href;
    link.hidden = false;
  }

  function paintCrmChrome() {
    const locked = crmResolved.locked === true;
    setCrmLink(crmResolved.crmUrl);
    if (locked) {
      p["crm-config-toggle"].hidden = true;
      p["crm-config"].hidden = true;
      p["crm-lock-hint"].hidden = false;
      p["crm-lock-hint"].textContent = crmResolved.baseUrl
        ? `已绑定企业网关 ${crmResolved.baseUrl}`
        : "暂时无法读取网关配置，已暂停编辑 CRM 地址。";
      return;
    }
    p["crm-lock-hint"].hidden = true;
    p["crm-lock-hint"].textContent = "";
    p["crm-config-toggle"].hidden = false;
    if (crmResolved.baseUrl && document.activeElement !== p["crm-base-url"]) {
      p["crm-base-url"].value = crmResolved.baseUrl;
    }
  }

  function revealCrmConfig() {
    if (crmResolved.locked === true) return;
    p["crm-config-toggle"].hidden = false;
    p["crm-config"].hidden = false;
    p["crm-config-toggle"].setAttribute("aria-expanded", "true");
  }

  function crmPick() {
    if (!report) return { leads: [] };
    return selectValuableLeads(report, selected.size ? [...selected] : undefined);
  }

  function nonNegative(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return Math.floor(number);
  }

  function crmIdentityLabel(identity) {
    const tenant = String(identity?.tenantId || "").trim();
    const userId = String(identity?.userId || "").trim();
    if (!tenant && !userId) return "";
    const who = [tenant, userId ? `…${userId.slice(-4)}` : ""].filter(Boolean).join(" · ");
    const identify = String(identity?.identify || "").trim();
    const edition = identify === "1" ? "企业" : identify === "0" ? "个人" : "";
    return edition ? `${who}（${edition}）` : who;
  }

  function readCrmPrefs() {
    return {
      categoryTags: parseCategoryTags(p["category-tags"].value),
      autoTagKeywords: p["auto-tag-keywords"].checked === true,
      autoUploadCrm: p["auto-upload-crm"].checked === true,
    };
  }

  async function persistCrmPrefs(prefs = readCrmPrefs()) {
    try {
      await saveCrmPrefs?.(prefs, storage);
    } catch {
      // CRM 偏好保存失败不影响本次运行
    }
  }

  async function precheckCrmPermission(baseUrl) {
    if (!baseUrl || typeof ensureCrmPermission !== "function") return;
    try {
      await ensureCrmPermission(baseUrl);
    } catch {
      // 权限预检失败不阻断操作，由上传阶段统一提示
    }
  }

  function crmSummary(result) {
    const created = nonNegative(result?.created);
    const updated = nonNegative(result?.updated);
    const synced = Array.isArray(result?.syncedIndices) ? result.syncedIndices.length : 0;
    const uploaded = created + updated || synced;
    const bits = [`已上传 ${uploaded} 位用户到 CRM（新增 ${created} · 更新 ${updated}）`];
    const irrelevant = nonNegative(result?.skippedIrrelevant);
    if (irrelevant > 0) bits.push(`已排除无关 ${irrelevant} 位`);
    const skipped = nonNegative(result?.skipped);
    if (skipped > 0) bits.push(`跳过 ${skipped} 位`);
    const identityLabel = crmIdentityLabel(result?.identity);
    if (identityLabel) bits.push(`CRM 账号：${identityLabel}`);
    const appliedTags = Array.isArray(result?.appliedTags)
      ? result.appliedTags.map(tag => String(tag ?? "").trim()).filter(Boolean)
      : [];
    if (appliedTags.length) {
      const head = appliedTags.slice(0, 4).join("、");
      const extra = appliedTags.length > 4 ? ` +${appliedTags.length - 4}` : "";
      bits.push(`标签：${head}${extra}`);
    }
    return bits.join("，");
  }

  async function refreshCrmTarget(current) {
    try {
      const [savedBaseUrl, gatewayOutcome] = await Promise.all([
        Promise.resolve().then(() => loadCrmBaseUrl?.(storage)).catch(() => ""),
        typeof getCrmGatewayStatus === "function"
          ? Promise.resolve().then(() => getCrmGatewayStatus()).then(
              value => ({ ok: true, value }),
              error => ({ ok: false, error }),
            )
          : Promise.resolve({ ok: true, value: null }),
      ]);
      if (!stillOpen(current)) return;
      if (!gatewayOutcome.ok) {
        gatewayStatus = null;
        crmResolved = { baseUrl: "", source: "gateway-error", locked: true, crmUrl: "" };
        paintCrmChrome();
        return;
      }
      const flowReleaseStatus = gatewayOutcome.value;
      gatewayStatus = flowReleaseStatus && typeof flowReleaseStatus === "object" ? flowReleaseStatus : null;
      const resolved = await resolveCrmBaseUrl({
        flowReleaseStatus: gatewayStatus,
        savedBaseUrl,
        settings: currentSettings(),
      });
      if (!stillOpen(current)) return;
      crmResolved = { ...resolved, crmUrl: buildCrmPageUrl(resolved.baseUrl) };
      paintCrmChrome();
    } catch {
      if (!stillOpen(current)) return;
      const failClosed = typeof getCrmGatewayStatus === "function";
      crmResolved = { baseUrl: "", source: failClosed ? "gateway-error" : "none", locked: failClosed, crmUrl: "" };
      paintCrmChrome();
    }
  }

  function rememberCrmResult(result) {
    if (!result?.crmUrl && !result?.baseUrl) return;
    const baseUrl = normalizeCrmBaseUrl(result.baseUrl) || crmResolved.baseUrl;
    const crmUrl = normalizeCrmBaseUrl(result.crmUrl) || buildCrmPageUrl(baseUrl);
    crmResolved = {
      ...crmResolved,
      baseUrl,
      crmUrl,
    };
    if (crmResolved.crmUrl) setCrmLink(crmResolved.crmUrl);
  }

  async function finishCrmUpload(result, target, current) {
    rememberCrmResult(result);
    const hasSynced = Array.isArray(result?.syncedIndices) && result.syncedIndices.length > 0;
    if (result?.ok === true) {
      stampCrmLeads(target, result);
      if (report === target && stillOpen(current)) renderLeads();
      const summary = crmSummary(result);
      try {
        if (typeof saveReport === "function") await saveReport(target, storage);
      } catch (error) {
        if (stillOpen(current)) status(`${summary} ${error?.message || "本地报告未能保存。"}`, true);
        return;
      }
      if (stillOpen(current)) status(summary);
      return;
    }
    if (hasSynced) {
      stampCrmLeads(target, result);
      if (report === target && stillOpen(current)) renderLeads();
      try {
        if (typeof saveReport === "function") await saveReport(target, storage);
      } catch {
        // 后续状态栏已提示部分上传失败，不吞主错误。
      }
    }
    if (!stillOpen(current)) return;
    if (result?.code === "aborted") {
      status(hasSynced ? `已停止，已同步前 ${result.syncedIndices.length} 位。` : "已停止。", false);
      return;
    }
    const partialPrefix = hasSynced ? `已同步前 ${result.syncedIndices.length} 位，` : "";
    if (result?.code === "missing_base_url") {
      revealCrmConfig();
      status(withPanelRequestId(result.message || missingCrmUrlMessage, result.requestId), true);
      p["crm-base-url"].focus();
      return;
    }
    if (result?.code === "auth_required") {
      status(withPanelRequestId(`${partialPrefix}${result?.message || "请先登录 ai-agent-node，再上传到 CRM。"}`, result.requestId), true);
      return;
    }
    status(withPanelRequestId(`${partialPrefix}${result?.message || "上传到 CRM 失败。"}`, result.requestId), true);
  }

  function startCrmUpload() {
    if (!crmResolved.baseUrl || working || restoring || !report || !dialog.open) return;
    const target = report;
    const current = generation;
    const selectedIndices = selected.size ? [...selected] : undefined;
    const flowReleaseStatus = gatewayStatus;
    const settings = currentSettings();
    const prefs = readCrmPrefs();
    const { categoryTags, autoTagKeywords } = prefs;
    const startedAt = Date.now();
    let reported = false;
    const reportCrmUpload = (extra) => {
      if (reported) return;
      reported = true;
      void emitXhsRunReport(reportRemoteEvent, {
        ...extra,
        trigger: "panel",
        kind: "crm_upload",
        durationMs: Date.now() - startedAt,
        release: lastRemoteRelease,
        autoUploadCrm: false,
        useModel: false,
      });
    };
    void run({
      kind: "crm_upload",
      needsPage: false,
      message: selectedIndices ? "正在上传已选用户到 CRM…" : "正在上传有价值用户到 CRM…",
      action: async ({ signal }) => {
        await persistCrmPrefs(prefs);
        return uploadToCrm({
          report: target,
          selectedIndices,
          ledger,
          categoryTags,
          autoTagKeywords,
          resolveIdentity: true,
          baseUrl: crmResolved.baseUrl,
          flowReleaseStatus,
          settings,
          storage,
          signal,
        });
      },
      onComplete(result) {
        reportCrmUpload({ result: target, crmUpload: result });
      },
      async onResult(result) {
        try {
          await finishCrmUpload(result, target, current);
        } catch (error) {
          if (stillOpen(current)) status(error?.message || "上传到 CRM 失败。", true);
        }
      },
      onError(error) {
        reportCrmUpload({
          result: error?.partialReport ?? target,
          crmUpload: error?.partialReport?.crmUpload ?? null,
          error,
        });
      },
    });
  }

  function renderControls() {
    const busy = Boolean(working);
    const unavailable = busy || remoteGate || restoring || prechecking;
    p["fetch-topics"].disabled = p.collect.disabled = p["suggest-keywords"].disabled = unavailable;
    p.reanalyze.disabled = unavailable || !report;
    p.stop.hidden = !busy;
    p.stop.disabled = busy && working.controller.signal.aborted;
    p["stop-outreach"].hidden = working?.kind !== "outreach";
    p["stop-outreach"].disabled = p.stop.disabled;
    for (const input of [p.keywords, p["marketing-goal"], p.pacing, p["use-model"], p.sort, ...numberFields,
      p["include-authors"], p["intent-keywords"], p["policy-tier"], p.channel, toggle, p.templates,
      ...p["hot-topics"].children, ...p["ai-summary"].querySelectorAll("button"), ...p["lead-list"].querySelectorAll("input")]) {
      input.disabled = busy || remoteGate;
    }
    for (const button of p["lead-list"].querySelectorAll("button")) button.disabled = unavailable;
    p["crm-base-url"].disabled = p["crm-save-url"].disabled = p["crm-config-toggle"].disabled = unavailable;
    p["category-tags"].disabled = p["tags-from-keywords"].disabled = p["auto-tag-keywords"].disabled = p["auto-upload-crm"].disabled = unavailable;
    filter.disabled = busy;
    p["marketing-goal"].disabled = unavailable;
    const hasVisible = visibleIndices().length > 0;
    p["select-all"].disabled = p["invert-selection"].disabled = busy || remoteGate || !hasVisible;
    p["export-json"].disabled = p["export-csv"].disabled = !report || !downloadText;
    p["dry-run-hint"].hidden = toggle.checked;
    p["live-warning"].hidden = !toggle.checked;
    confirm.disabled = executionMode.disabled = busy || remoteGate || !toggle.checked;
    const fillDraft = preview.querySelector("#xhs-fill-dm-draft");
    if (fillDraft) fillDraft.disabled = unavailable;
    outreach.disabled = unavailable || !selected.size || Boolean(templateErrors.length) || (toggle.checked && !confirm.checked);
    outreach.textContent = toggle.checked ? "按频控执行触达" : "演练生成安全发送计划";
    outreach.setAttribute("aria-label", outreach.textContent);
    const crmCount = crmPick().leads.length;
    const crmLabel = selected.size ? `上传已选到 CRM (${crmCount})` : `上传有价值用户到 CRM (${crmCount})`;
    p["upload-crm"].textContent = crmLabel;
    p["upload-crm"].setAttribute("aria-label", crmLabel);
    p["upload-crm"].disabled = unavailable || crmCount === 0;
  }

  function renderSummary() {
    if (!report) {
      p.summary.textContent = restoring ? "正在恢复上次采集结果…" : "暂无采集结果。";
      return;
    }
    const count = intent => leads().filter(lead => lead.tier === intent).length;
    const excluded = count("irrelevant");
    p.summary.textContent = `扫描 ${report.scannedNotes ?? 0} 篇 · 入选 ${report.qualifiedNotes ?? 0} 篇 · 潜在用户 ${leads().length - excluded} 位\n` +
      `高意向 ${count("high")} · 中意向 ${count("medium")} · 已选 ${selected.size} 位` +
      (excluded > 0 ? ` · 已排除无关 ${excluded} 位` : "");
  }

  function renderOutcomeControls(row, lead, index) {
    const actions = element("div", "", "xhs-row");
    const pending = lead.crmPendingOutcomes || [];
    if (lead.crmLastSentAt) actions.append(element("span", "已发送 · CRM 已同步", "xhs-badge xhs-crm-badge"));
    if (lead.crmContactProvidedAt) actions.append(element("span", "已留资 · CRM 已同步", "xhs-badge xhs-crm-badge"));
    function button(id, text, action) {
      const control = element("button", text);
      control.id = `xhs-crm-${id}-${index}`;
      control.type = "button";
      control.setAttribute("aria-label", text + " · " + (lead.nickname || lead.userId));
      control.addEventListener("click", action);
      actions.append(control);
    }
    if (pending.length) {
      const labels = new Set(pending.map(item => item.type === "sent" ? "已发送" : "已留资"));
      actions.append(element("span", [...labels].join("、") + " · CRM 待同步", "xhs-badge xhs-warning"));
      button("retry", "仅重试 CRM 同步", () => runOutcomeSync(lead));
    }
    if (!lead.crmContactProvidedAt && !pending.some(item => item.type === "contact_provided")) {
      button("contact", "标记已留资", () => {
        if (confirmContact(lead.nickname || lead.userId) === true) {
          runOutcomeSync(lead, { type: "contact_provided", at: Date.now() });
        }
      });
    }
    row.append(actions);
  }

  // 持久化原事件，重试只调用 CRM，禁止重新执行站内操作。
  async function syncOutcome(target, lead, event, signal) {
    const pending = lead.crmPendingOutcomes ??= [];
    if (!pending.includes(event)) pending.push(event);
    try {
      await saveReport(target, storage);
      signal.throwIfAborted();
      await refreshCrmTarget(generation);
      signal.throwIfAborted();
      const baseUrl = crmResolved.baseUrl;
      if (!baseUrl) throw new Error("无法确认当前 CRM 地址。");
      // 旧版自动上传只有批次回执，手动上传只有线索 ID。写入前仍须由 CRM 详情核实平台及用户。
      const receipt = target.crmUpload;
      const previous = receipt?.items?.some(item => item.crmLeadId === lead.crmLeadId)
        ? receipt.baseUrl : "";
      const bound = normalizeCrmBaseUrl(lead.crmBaseUrl || previous || baseUrl);
      if (bound !== baseUrl) throw new Error("当前 CRM 与原上传地址不一致，请切回原网关。");
      const permission = await ensureCrmPermission(baseUrl);
      if (permission !== true && !permission?.ok) throw new Error("请授予 CRM 网关访问权限。");
      signal.throwIfAborted();
      const result = await syncCrmOutcome({
        baseUrl, signal, outcome: event,
        lead: { userId: lead.userId, crmLeadId: lead.crmLeadId, crmBaseUrl: bound },
      });
      if (!result?.ok) throw new Error(result?.error || "CRM 未确认同步。");
      lead.crmBaseUrl = bound;
      if (event.type === "sent") lead.crmLastSentAt = Math.max(lead.crmLastSentAt || 0, event.at);
      else lead.crmContactProvidedAt = event.at;
      lead.crmPendingOutcomes = pending.filter(item => item !== event);
      await saveReport(target, storage);
    } finally {
      if (dialog.open && report === target) renderLeads();
    }
  }

  function runOutcomeSync(lead, event) {
    if (remoteGate || prechecking || !leads().includes(lead)) return;
    const target = report;
    const events = event ? [event] : [...lead.crmPendingOutcomes];
    void run({
      kind: "crm_sync", needsPage: false, message: "正在更新 CRM…",
      action: async ({ signal }) => {
        for (const item of events) await syncOutcome(target, lead, item, signal);
      },
      onResult: () => status("CRM 状态已同步。"),
    });
  }

  function renderLeads() {
    const now = Date.now();
    const rows = visibleIndices().map(index => {
      const lead = leads()[index];
      const cooldown = inCooldown(ledger?.reachedUsers?.[lead.userId], tier().userCooldownDays, now);
      const row = leadRow(index, lead, selected.has(index), cooldown, (id, checked) => {
        if (checked) selected.add(id);
        else selected.delete(id);
        clearOutreachPreview({ clearStatus: true });
        confirm.checked = false;
        renderSummary();
        renderControls();
      });
      if (lead.crmSyncedAt && lead.crmLeadId && lead.userId) renderOutcomeControls(row, lead, index);
      return row;
    });
    if (report && !rows.length) rows.push(element("li", "当前筛选没有潜在用户。", "xhs-muted"));
    p["lead-list"].replaceChildren(...rows);
    renderSummary();
    renderControls();
  }

  function renderTopics() {
    const container = p["hot-topics"];
    container.replaceChildren(...topics.map(({ topic }, index) => {
      const chip = element("button", topic, "xhs-topic");
      chip.id = `xhs-topic-${index}`;
      chip.type = "button";
      chip.setAttribute("aria-label", `添加热点话题 ${topic}`);
      const hint = suggestions.get(topic.toLowerCase());
      if (hint) {
        chip.title = [hint.intent, hint.rationale].filter(Boolean).join("：");
        chip.classList.add("xhs-suggested");
      }
      chip.addEventListener("click", () => addKeyword(topic));
      return chip;
    }));
    container.hidden = !topics.length;
  }

  function addKeyword(keyword) {
    p.keywords.value = scoring.parseKeywordList([...scoring.parseKeywordList(p.keywords.value), keyword]).join("\n");
    p.keywords.focus();
  }

  function renderAiSummary() {
    const market = report?.marketSummary;
    const overview = typeof market?.overview === "string" ? market.overview.trim() : "";
    const pains = Array.isArray(market?.topPainPoints) ? market.topPainPoints.filter(Boolean) : [];
    const recommended = Array.isArray(market?.recommendedKeywords) ? market.recommendedKeywords.filter(Boolean) : [];
    const box = p["ai-summary"];
    box.hidden = !(overview || pains.length || recommended.length);
    if (box.hidden) {
      box.replaceChildren();
      return;
    }
    const nodes = [element("strong", "AI 市场洞察")];
    if (overview) nodes.push(element("p", overview));
    if (pains.length) {
      const row = element("div", "", "xhs-row");
      row.append(element("span", "高频痛点", "xhs-muted"), ...pains.map(text => element("span", text, "xhs-badge")));
      nodes.push(row);
    }
    if (recommended.length) {
      const row = element("div", "", "xhs-row");
      row.append(element("span", "推荐搜索词", "xhs-muted"), ...recommended.map((keyword, index) => {
        const chip = element("button", String(keyword), "xhs-topic");
        chip.id = `xhs-ai-keyword-${index}`;
        chip.type = "button";
        chip.setAttribute("aria-label", `添加推荐搜索词 ${keyword}`);
        chip.addEventListener("click", () => addKeyword(String(keyword)));
        return chip;
      }));
      nodes.push(row);
    }
    box.replaceChildren(...nodes);
  }

  function showReport(value) {
    clearOutreachPreview();
    report = value;
    selected.clear();
    confirm.checked = false;
    filter.value = leads().some(lead => lead.tier === "irrelevant") ? "qualified" : "all";
    renderAiSummary();
    if (report?.hotTopics?.length) {
      topics = scoring.mergeHotTopics(topics, report.hotTopics);
      renderTopics();
    }
    renderLeads();
  }

  function templates() {
    return p.templates.value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  }

  function clearOutreachPreview({ clearStatus = false } = {}) {
    preview.replaceChildren();
    preview.hidden = true;
    if (clearStatus && /(?:演练|私信|草稿|触达|回执)/u.test(p.status.textContent)) {
      status("");
    }
  }

  // 单人草稿沿用工作流权限，写入前仍需在线复核账号、版本和额度。
  async function prepareDmDraft(previous, config) {
    if (!prepareRemoteFlow) return config;
    const decision = await prepareRemoteFlow({ requireWrite: true });
    if (decision?.allowed !== true) throw new Error(decision?.message || "当前未获准填写私信草稿。");
    if (previous?.mode === "local" && decision.mode === "local") return config;
    if (previous?.mode !== "remote" || decision.mode !== "remote" || previous.degradedOffline || decision.degradedOffline !== false) {
      throw new Error("请联网后重新演练，再填写私信草稿。");
    }
    const cap = decision.paramsCap ?? {};
    for (const key of ["maxPerRun", "max_per_run"]) {
      if (Object.hasOwn(cap, key) && (!Number.isSafeInteger(cap[key]) || cap[key] < 1)) {
        throw new Error("工作流单次额度无效，无法填写私信草稿。");
      }
    }
    const applied = applyXhsRemotePayload(config, decision.payload, decision.paramsCap);
    const next = applied.config;
    if (previous.scopeRevision !== decision.scopeRevision) throw new Error("当前账号已变化，请重新演练。");
    if (!decision.contentSha256 || previous.contentSha256 !== decision.contentSha256 ||
        previous.releaseId !== decision.releaseId || previous.release?.version !== decision.release?.version ||
        next.tier !== config.tier || JSON.stringify(next.templates) !== JSON.stringify(config.templates)) {
      throw new Error("远程规则已变化，请重新演练并核对私信文案。");
    }
    return { ...next, maxPerRun: 1 };
  }

  // 复核原远程规则后，只复用演练时生成的这一条文案，预填时不再次调用模型。
  function withDmCopy(config, copy) {
    return copy?.message ? { ...config, templates: [copy.message] } : config;
  }

  function offerDmDraft(receipt, lead, config, decision, current, copy, goal, useModel) {
    const item = receipt.results?.[0];
    if (receipt.ok !== true || receipt.mode !== "dry_run" || receipt.results?.length !== 1 ||
        item?.status !== "dry_run_ready" || item.channel !== "dm" || !item.message ||
        !lead.userId || item.userId !== lead.userId || !lead.nickname?.trim()) return;
    const samePreview = () => {
      const selectedLead = leads()[selected.values().next().value];
      return stillOpen(current) && selected.size === 1 && selectedLead?.userId === lead.userId &&
        selectedLead.nickname === lead.nickname && selectedLead.profileUrl === lead.profileUrl &&
        !toggle.checked && p.channel.value === "dm" && tier().id === config.tier &&
        goal === p["marketing-goal"].value.trim() && useModel === p["use-model"].checked &&
        JSON.stringify(templates()) === JSON.stringify(config.templates);
    };
    if (!samePreview()) return;
    const confirmedDmDraft = { userId: lead.userId, nickname: lead.nickname, message: item.message };
    const button = element("button", "打开私信并填入草稿", "xhs-primary");
    button.type = "button";
    button.id = "xhs-fill-dm-draft";
    button.addEventListener("click", () => {
      if (!preview.contains(button) || button.disabled || working || remoteGate || prechecking || restoring) return;
      button.disabled = true;
      const checkPreview = () => {
        if (!samePreview()) throw new Error("目标或话术已变化，请重新演练。");
      };
      let draftConfig;
      void run({
        kind: "outreach",
        message: "正在核对工作流和私信草稿…",
        async beforePage(signal) {
          checkPreview();
          draftConfig = await prepareDmDraft(decision, config);
          signal.throwIfAborted();
          checkPreview();
        },
        action(request) {
          checkPreview();
          return runOutreach({ ...request, leads: [lead], config: withDmCopy(draftConfig, copy), storage, confirmedDmDraft });
        },
        onResult(result) {
          showReceipt(preview, result, copy);
          const done = result.ok && result.results?.[0]?.status === "prefilled";
          const detail = done ? "草稿已预填至小红书私信，未发送。"
            : result.error || result.blockedAllReason || result.results?.[0]?.error || "私信草稿未完成，请检查会话。";
          status(detail, !done);
          if (done) preview.append(element("p", detail));
          preview.scrollIntoView?.({ block: "nearest" });
        },
      });
    });
    preview.append(element("p", "只填入私信草稿，不包含分析内容，不发送，不覆盖其他草稿。", "xhs-muted"), button);
    preview.scrollIntoView?.({ block: "nearest" });
  }

  function checkTemplates() {
    const lines = templates();
    templateErrors = [...new Set((lines.length ? lines : [""]).flatMap(line => policy.checkMessageSafety(line).reasons))];
    p.templates.setAttribute("aria-invalid", String(Boolean(templateErrors.length)));
    p["safety-check"].toggleAttribute("data-error", Boolean(templateErrors.length));
    p["safety-check"].textContent = templateErrors.length ? `已拦截　${templateErrors.join("、")}` : "话术模板已通过敏感词检查。";
  }

  function stillOpen(current) {
    return current === generation && dialog.open;
  }

  async function refreshLedger(current) {
    const result = await Promise.resolve().then(() => loadLedger(storage)).catch(() => null);
    if (!stillOpen(current)) return;
    ledger = result;
    renderPolicy();
    renderLeads();
  }

  async function run({ kind, message, needsPage = true, beforePage, action, onComplete, onResult, onPartial, onError }) {
    if (working || restoring || !dialog.open) return;
    if (needsPage && isAgentBusy?.()) {
      const busyMessage = "当前聊天正在使用网页，请等操作结束后重试。";
      status(busyMessage, true);
      if (kind === "outreach") {
        preview.hidden = false;
        preview.textContent = busyMessage;
      }
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = generation;
    working = { controller, kind };
    status(message);
    if (kind === "outreach") {
      preview.hidden = false;
      preview.textContent = message;
    }
    renderControls();
    const onProgress = ({ message: update }) => {
      if (!stillOpen(current) || signal.aborted || !update) return;
      status(update);
      if (kind === "outreach") preview.textContent = update;
    };
    try {
      if (beforePage) {
        await beforePage(signal);
        signal.throwIfAborted();
      }
      const tab = needsPage ? await getTargetTab?.() : undefined;
      signal.throwIfAborted();
      const result = await action({ tab, signal, onProgress });
      if (typeof onComplete === "function") {
        try { onComplete(result); } catch { /* 遥测失败不影响面板 */ }
      }
      if (!stillOpen(current)) return;
      await onResult(result);
      if (signal.aborted && stillOpen(current) && !(kind === "crm_upload" && result?.syncedIndices?.length)) {
        status("已停止。");
      }
    } catch (error) {
      if (typeof onError === "function") {
        try { onError(error); } catch { /* 遥测失败不影响面板 */ }
      }
      if (!stillOpen(current)) return;
      if (signal.aborted) onPartial?.(error);
      const message = signal.aborted ? "已停止。" : error?.message || "小红书工作流执行失败。";
      status(message, !signal.aborted);
      if (kind === "outreach" && !(signal.aborted && error?.partialReceipt)) preview.textContent = message;
    } finally {
      if (kind === "outreach" && needsPage && stillOpen(current)) await refreshLedger(current);
      working = undefined;
      if (dialog.open) renderControls();
    }
  }

  function stop() {
    if (!working || working.controller.signal.aborted) return;
    working.controller.abort();
    status("正在停止…");
    renderControls();
  }

  function resetLive() {
    toggle.checked = false;
    confirm.checked = false;
    executionMode.value = "prefill_only";
  }

  function dismiss() {
    stop();
    clearOutreachPreview();
    resetLive();
    remoteRuleLabel = "";
    generation += 1;
  }

  function readLocalConfig() {
    const realSendEnabled = toggle.checked === true;
    return {
      realSendEnabled,
      tier: tier().id,
      channel: p.channel.value,
      executionMode: realSendEnabled ? executionMode.value : "dry_run",
      templates: templates(),
      respectActiveHours: true,
      maxNotes: p["max-notes"].valueAsNumber,
    };
  }

  function paintRemoteApplied(applied) {
    const { config, restrictions } = applied;
    if (config.tier && p["policy-tier"].value !== config.tier) p["policy-tier"].value = config.tier;
    if (Number.isFinite(config.maxNotes) && config.maxNotes < p["max-notes"].valueAsNumber) {
      p["max-notes"].value = String(config.maxNotes);
    }
    if (restrictions.includes("templates_applied")) {
      p.templates.value = config.templates.join("\n");
      checkTemplates();
    }
    if (!config.realSendEnabled) {
      toggle.checked = false;
      confirm.checked = false;
    } else if (config.executionMode === "prefill_only" || config.executionMode === "live_send") {
      executionMode.value = config.executionMode;
    }
    renderPolicy();
    renderControls();
  }

  async function consultRemote({ requireWrite }) {
    if (remoteGate || working || restoring || !dialog.open) return { proceed: false };
    if (typeof prepareRemoteFlow !== "function") return { proceed: true, applied: null, decision: null };
    const current = generation;
    remoteGate = true;
    renderControls();
    try {
      const decision = await prepareRemoteFlow({ requireWrite: requireWrite === true });
      if (!stillOpen(current)) return { proceed: false };
      if (!decision || decision.allowed !== true) {
        remoteRuleLabel = "";
        status(decision?.message || "远程规则未允许本次操作。", true);
        return { proceed: false };
      }
      if (decision.mode === "local") {
        lastRemoteRelease = null;
        remoteRuleLabel = "";
        return { proceed: true, applied: null, decision };
      }
      lastRemoteRelease = decision;
      const applied = applyXhsRemotePayload(readLocalConfig(), decision.payload ?? null, decision.paramsCap ?? null);
      paintRemoteApplied(applied);
      remoteRuleLabel = formatXhsRemoteRuleLabel(decision.release?.version || applied.appliedVersion);
      return { proceed: true, applied, decision };
    } catch (error) {
      if (!stillOpen(current)) return { proceed: false };
      remoteRuleLabel = "";
      status(error?.message || "远程规则暂时无法确认，已停止本次操作。", true);
      return { proceed: false };
    } finally {
      remoteGate = false;
      if (dialog.open && !working) renderControls();
    }
  }

  p.close.addEventListener("click", () => { dismiss(); dialog.close(); });
  p.back.addEventListener("click", () => { dismiss(); dialog.close(); onBack?.(); });
  dialog.addEventListener("cancel", dismiss);
  p.stop.addEventListener("click", stop);
  p["stop-outreach"].addEventListener("click", stop);
  p["fetch-topics"].addEventListener("click", () => void run({
    kind: "topics",
    message: "正在读取当前页热点…",
    action: request => collectTopics(request),
    onResult(result) {
      topics = scoring.mergeHotTopics(result.hotTopics);
      renderTopics();
      status(result.error || (topics.length ? `已读取 ${topics.length} 个热点话题。` : "当前页没有读取到热点话题。"),
        result.ok === false);
    },
  }));
  async function persistGoal(goal) {
    try {
      await saveGoal?.(goal, storage);
    } catch {
      // 目标保存失败不影响本次运行
    }
  }

  p["marketing-goal"].addEventListener("input", () => clearOutreachPreview());
  p["use-model"].addEventListener("change", () => clearOutreachPreview());
  p["marketing-goal"].addEventListener("blur", () => void persistGoal(p["marketing-goal"].value.trim()));
  p["category-tags"].addEventListener("blur", () => void persistCrmPrefs());
  p["tags-from-keywords"].addEventListener("click", () => {
    if (p["tags-from-keywords"].disabled || working || restoring) return;
    const fromKeywords = scoring.parseKeywordList(p.keywords.value);
    const merged = parseCategoryTags([p["category-tags"].value, fromKeywords]);
    p["category-tags"].value = merged.join(", ");
    void persistCrmPrefs({ ...readCrmPrefs(), categoryTags: merged });
    p["category-tags"].focus();
  });
  p["auto-tag-keywords"].addEventListener("change", () => void persistCrmPrefs());
  p["auto-upload-crm"].addEventListener("change", () => {
    void persistCrmPrefs();
    if (!p["auto-upload-crm"].checked) return;
    if (!crmResolved.baseUrl && !crmResolved.locked) {
      revealCrmConfig();
      status("已开启采集后自动上传 CRM，请先填写并保存 ai-agent-node 地址。", false);
      return;
    }
    if (crmResolved.baseUrl) void precheckCrmPermission(crmResolved.baseUrl);
  });
  p["suggest-keywords"].addEventListener("click", () => {
    const marketingGoal = p["marketing-goal"].value.trim();
    const existingKeywords = scoring.parseKeywordList(p.keywords.value);
    void run({
      kind: "suggest", needsPage: false,
      message: "正在让模型建议搜索词…",
      action: async ({ signal }) => {
        await persistGoal(marketingGoal);
        return suggestKeywords({ marketingGoal, hotTopics: topics, existingKeywords, getSettings, signal });
      },
      onResult(result) {
        const added = Array.isArray(result?.keywords) ? result.keywords : [];
        if (result?.ok === false || !added.length) {
          status(result?.error || "模型没有给出新的搜索词。", result?.ok === false);
          return;
        }
        for (const item of added) {
          const keyword = typeof item === "string" ? item : item?.keyword;
          if (!keyword) continue;
          suggestions.set(String(keyword).toLowerCase(), {
            intent: typeof item === "object" ? item.intent : "", rationale: typeof item === "object" ? item.rationale : "",
          });
        }
        topics = scoring.mergeHotTopics(topics, added.map(item => ({
          topic: typeof item === "string" ? item : item?.keyword, count: 1, source: "AI 建议",
        })));
        renderTopics();
        renderControls();
        status(`已生成 ${added.length} 个建议搜索词，点击即可加入关键词。`);
      },
    });
  });
  p.reanalyze.addEventListener("click", () => {
    if (!report) return;
    const marketingGoal = p["marketing-goal"].value.trim();
    const keywords = scoring.parseKeywordList(p.keywords.value);
    const target = report;
    void run({
      kind: "reanalyze", needsPage: false,
      message: "正在用模型重新分析已采集的笔记与潜在用户…",
      action: async ({ signal, onProgress }) => {
        await persistGoal(marketingGoal);
        return reanalyzeReport({
          report: target, marketingGoal, keywords, storage, getSettings, signal,
          onProgress: info => onProgress({
            message: info?.message || (info?.batch ? `正在分析第 ${info.batch}/${info.batches} 批笔记与线索…` : ""),
          }),
        });
      },
      onResult(result) {
        showReport(result);
        const analysis = result?.aiAnalysis;
        const message = analysis?.warning || (result?.warnings || []).at(-1) || "";
        status(`重新分析完成，识别 ${leads().filter(lead => lead.tier !== "irrelevant").length} 位匹配用户。${message}`.trim());
      },
    });
  });
  p.collect.addEventListener("click", () => {
    if (working || restoring || remoteGate || prechecking || !dialog.open) return;
    if (numberFields.some(input => !input.reportValidity())) return;
    const current = generation;
    const marketingGoal = p["marketing-goal"].value.trim();
    const prefs = readCrmPrefs();
    const { categoryTags, autoTagKeywords, autoUploadCrm } = prefs;
    void (async () => {
      if (autoUploadCrm && crmResolved.baseUrl) {
        prechecking = true;
        renderControls();
        try {
          await precheckCrmPermission(crmResolved.baseUrl);
        } finally {
          prechecking = false;
          if (dialog.open && !working && !remoteGate) renderControls();
        }
        if (!stillOpen(current)) return;
      }
      const gate = await consultRemote({ requireWrite: false });
      if (!gate.proceed || !stillOpen(current)) return;
      const crmUploadFn = crmResolved.source === "gateway-error"
        ? async () => ({ ok: false, code: "gateway_error", message: "暂时无法读取网关配置，未能自动上传 CRM。" })
        : uploadToCrm;
      const request = {
        storage, getSettings, keywords: scoring.parseKeywordList(p.keywords.value), sort: p.sort.value,
        marketingGoal, pacing: p.pacing.value, useModel: p["use-model"].checked,
        categoryTags, autoTagKeywords, autoUploadCrm,
        crm: {
          baseUrl: crmResolved.baseUrl,
          flowReleaseStatus: gatewayStatus,
          settings: currentSettings(),
          resolveIdentity: true,
          uploadFn: crmUploadFn,
        },
        criteria: {
          minLikes: p["min-likes"].valueAsNumber, minComments: p["min-comments"].valueAsNumber,
          maxNotes: p["max-notes"].valueAsNumber, includeAuthors: p["include-authors"].checked,
          intentKeywords: scoring.parseKeywordList(p["intent-keywords"].value),
        },
      };
      if (gate.applied?.selectorsOverride) request.selectors = gate.applied.selectorsOverride;
      const startedAt = Date.now();
      let reported = false;
      const reportCollection = (extra) => {
        if (reported) return;
        reported = true;
        void emitXhsRunReport(reportRemoteEvent, {
          ...extra,
          trigger: "panel",
          kind: "collection",
          durationMs: Date.now() - startedAt,
          release: gate.decision ?? lastRemoteRelease,
          autoUploadCrm,
          useModel: request.useModel,
        });
      };
      void run({
        kind: "collection",
        message: "正在搜索话题与笔记…",
        action: async runRequest => {
          await Promise.all([persistGoal(marketingGoal), persistCrmPrefs(prefs)]);
          const result = await discoverLeads({ ...runRequest, ...request });
          if (
            autoUploadCrm
            && result
            && result.ok !== false
            && !result.crmUpload
            && Array.isArray(result.leads)
            && result.leads.length > 0
            && !runRequest.signal?.aborted
          ) {
            runRequest.onProgress?.({ message: "采集完成，正在自动上传有价值用户到 CRM…" });
            let receipt;
            try {
              receipt = await crmUploadFn({
                report: result,
                ledger,
                categoryTags,
                autoTagKeywords,
                resolveIdentity: true,
                baseUrl: crmResolved.baseUrl,
                flowReleaseStatus: gatewayStatus,
                settings: currentSettings(),
                storage,
                signal: runRequest.signal,
              });
            } catch (error) {
              if (error?.name === "AbortError" || runRequest.signal?.aborted) {
                if (error && typeof error === "object" && !error.partialReport) error.partialReport = result;
                throw error;
              }
              receipt = { ok: false, code: "upload_error", message: error?.message || "上传到 CRM 失败。" };
            }
            stampCrmLeads(result, receipt);
            result.crmUpload = receipt;
            await Promise.resolve().then(() => saveReport?.(result, storage)).catch(() => {});
          }
          return result;
        },
        onComplete(result) {
          reportCollection({ result, crmUpload: result?.crmUpload ?? null });
        },
        onResult(result) {
          if (result && (result.ok !== false || result.riskSignal || result.leads?.length)) showReport(result);
          if (result?.crmUpload) rememberCrmResult(result.crmUpload);
          const matched = leads().filter(lead => lead.tier !== "irrelevant").length;
          if (!result || result.ok === false || !result.crmUpload) {
            const message = result?.error || [`采集完成，识别 ${matched} 位潜在用户。`, ...(result?.warnings || [])].join(" ");
            status(message, result?.ok === false);
            return;
          }
          const base = `采集完成，识别 ${matched} 位潜在用户。`;
          const crmResult = result.crmUpload;
          if (crmResult.ok === true) {
            status([base, crmSummary(crmResult), ...(result.warnings || [])].filter(Boolean).join(" "), false);
            return;
          }
          if (crmResult.code === "missing_base_url") {
            revealCrmConfig();
            status(withPanelRequestId(`${base} 未自动上传 CRM：${crmResult.message || missingCrmUrlMessage}`, crmResult.requestId), true);
            return;
          }
          if (crmResult.code === "no_valuable_leads") {
            status(`${base} ${crmResult.message || "没有可自动上传到 CRM 的有价值用户。"}`, false);
            return;
          }
          if (crmResult.code === "aborted") {
            const syncedCount = Array.isArray(crmResult.syncedIndices) ? crmResult.syncedIndices.length : 0;
            status(syncedCount ? `${base} 自动上传已停止，已同步前 ${syncedCount} 位。` : `${base} 自动上传已停止。`, false);
            return;
          }
          const syncedCount = Array.isArray(crmResult.syncedIndices) ? crmResult.syncedIndices.length : 0;
          const partial = syncedCount ? `已同步前 ${syncedCount} 位，` : "";
          status(withPanelRequestId(`${base} 自动上传 CRM 失败：${partial}${crmResult.message || "上传到 CRM 失败。"}`, crmResult.requestId), true);
        },
        onError(error) {
          reportCollection({
            result: error?.partialReport ?? null,
            crmUpload: error?.partialReport?.crmUpload ?? null,
            error,
          });
        },
        onPartial: error => { if (error?.partialReport) showReport(error.partialReport); },
      });
    })();
  });
  filter.addEventListener("change", renderLeads);
  for (const [button, invert] of [[p["select-all"], false], [p["invert-selection"], true]]) {
    button.addEventListener("click", () => {
      for (const index of visibleIndices()) {
        if (invert && selected.has(index)) selected.delete(index);
        else selected.add(index);
      }
      clearOutreachPreview({ clearStatus: true });
      confirm.checked = false;
      renderLeads();
    });
  }
  p["export-json"].addEventListener("click", () => {
    if (report) downloadText?.("xiaohongshu-leads.json", JSON.stringify(report, null, 2) + "\n", "application/json");
  });
  p["export-csv"].addEventListener("click", () => {
    if (report) downloadText?.("xiaohongshu-leads.csv", scoring.xhsLeadsToCsv(report), "text/csv");
  });
  p["crm-config-toggle"].addEventListener("click", () => {
    if (crmResolved.locked === true) return;
    const open = p["crm-config"].hidden;
    p["crm-config"].hidden = !open;
    p["crm-config-toggle"].setAttribute("aria-expanded", String(open));
  });
  p["crm-save-url"].addEventListener("click", () => {
    if (crmResolved.locked === true || working || restoring) return;
    const current = generation;
    const raw = p["crm-base-url"].value;
    void (async () => {
      let saved = "";
      try {
        saved = await saveCrmBaseUrl(raw, storage);
      } catch (error) {
        if (!stillOpen(current)) return;
        revealCrmConfig();
        status(error?.message || "CRM 地址保存失败。", true);
        return;
      }
      if (!stillOpen(current)) return;
      if (!saved) {
        revealCrmConfig();
        status("请填写有效的 CRM 地址，例如 http://127.0.0.1:8811 或公司网关地址。", true);
        return;
      }
      await refreshCrmTarget(current);
      if (!stillOpen(current)) return;
      if (crmResolved.locked === true) {
        status(crmResolved.baseUrl
          ? `当前为企业绑定网关 ${crmResolved.baseUrl}，无法修改 CRM 地址。`
          : "暂时无法读取网关配置，未能确认 CRM 地址。", true);
        return;
      }
      status(`已保存 CRM 地址 ${crmResolved.baseUrl || saved}`);
    })();
  });
  p["upload-crm"].addEventListener("click", () => {
    if (p["upload-crm"].disabled || working || restoring) return;
    if (!crmResolved.baseUrl) {
      if (crmResolved.locked === true) {
        status("暂时无法读取网关配置，请刷新侧栏后重试。", true);
        return;
      }
      revealCrmConfig();
      status(missingCrmUrlMessage, true);
      p["crm-base-url"].focus();
      return;
    }
    startCrmUpload();
  });
  for (const control of [p["policy-tier"], p.channel, executionMode, toggle]) {
    control.addEventListener("change", () => {
      clearOutreachPreview();
      confirm.checked = false;
      if (!toggle.checked) executionMode.value = "prefill_only";
      renderPolicy();
      renderLeads();
    });
  }
  confirm.addEventListener("change", renderControls);
  p.templates.addEventListener("input", () => {
    clearOutreachPreview();
    confirm.checked = false;
    checkTemplates();
    renderControls();
  });
  outreach.addEventListener("click", () => {
    if (working || remoteGate || restoring || prechecking || !dialog.open) return;
    clearOutreachPreview();
    const current = generation;
    checkTemplates();
    const realSendEnabled = toggle.checked === true;
    const confirmLiveSend = realSendEnabled && confirm.checked === true;
    if (!selected.size || templateErrors.length || (realSendEnabled && !confirmLiveSend)) {
      renderControls();
      return;
    }
    const target = report;
    const selectedLeads = leads().filter((_, index) => selected.has(index));
    const chosen = selectedLeads.map(lead => ({
      ...lead,
      noteTitle: lead.sourceNoteTitle,
      topic: lead.matchedTopic || lead.matchedTopics?.[0],
      commentSnippet: lead.commentExcerpt,
      intent: lead.intentKeywords?.join("、"),
    }));
    void (async () => {
      const gate = await consultRemote({ requireWrite: realSendEnabled });
      if (!stillOpen(current)) return;
      if (!gate.proceed) {
        preview.hidden = false;
        preview.textContent = p.status.textContent;
        return;
      }
      if (templateErrors.length) {
        status("远程话术未通过敏感词检查，已停止本次触达。", true);
        renderControls();
        return;
      }
      const appliedConfig = gate.applied?.config;
      const config = appliedConfig ? {
        realSendEnabled: appliedConfig.realSendEnabled,
        tier: appliedConfig.tier,
        channel: appliedConfig.channel,
        executionMode: appliedConfig.executionMode,
        templates: appliedConfig.templates,
        respectActiveHours: appliedConfig.respectActiveHours,
        maxPerRun: appliedConfig.maxPerRun,
      } : {
        realSendEnabled, tier: tier().id, channel: p.channel.value,
        executionMode: realSendEnabled ? executionMode.value : "dry_run", templates: templates(),
      };
      const effectiveReal = config.realSendEnabled === true && config.executionMode !== "dry_run";
      const singleDm = !realSendEnabled && config.channel === "dm" && chosen.length === 1;
      const goal = p["marketing-goal"].value.trim();
      const useModel = p["use-model"].checked;
      let copy;
      void run({
        kind: "outreach", needsPage: effectiveReal,
        message: effectiveReal ? "正在按频控执行触达…" : "正在生成演练计划…",
        async beforePage(signal) {
          if (!singleDm) return;
          copy = await buildDmPreview({
            lead: chosen[0], report: target, templates: config.templates, marketingGoal: goal,
            useModel, getSettings, suggest: suggestDmAdvice, signal,
          });
          if (copy.insufficient) throw new Error(copy.reason + "，" + copy.label + "。");
        },
        action: request => runOutreach({
          ...request, leads: chosen, config: withDmCopy(config, copy), storage,
          confirmLiveSend: effectiveReal && confirmLiveSend,
          ...(effectiveReal && confirmLiveSend && config.executionMode === "live_send" && {
            onVerifiedSend: async ({ lead, channel, at }) => {
              const original = selectedLeads.find(item => item.userId === lead.userId && item.crmLeadId === lead.crmLeadId);
              if (!original?.crmSyncedAt || !original.crmLeadId || !original.userId || channel !== config.channel) return;
              await syncOutcome(target, original, { type: "sent", channel, at }, request.signal);
            },
          }),
          ...(gate.applied?.selectorsOverride ? { selectors: gate.applied.selectorsOverride } : {}),
        }),
        onResult(receipt) {
          showReceipt(preview, receipt, copy);
          if (singleDm) {
            offerDmDraft(receipt, chosen[0], config, gate.decision, current, copy, goal, useModel);
          }
          status(receipt.error || receipt.blockedAllReason || (effectiveReal ? "触达结束，请查看回执。" : "演练完成。"),
            receipt.ok === false);
        },
        onPartial: error => { if (error?.partialReceipt) showReceipt(preview, error.partialReceipt); },
      });
      confirm.checked = false;
      renderControls();
    })();
  });

  return async function open() {
    if (dialog.open) return true;
    const current = ++generation;
    resetLive();
    remoteRuleLabel = "";
    lastRemoteRelease = null;
    checkTemplates();
    restoring = true;
    ledger = undefined;
    status("");
    clearOutreachPreview();
    topics = [];
    suggestions.clear();
    p["marketing-goal"].value = "";
    p["category-tags"].value = "";
    p["auto-tag-keywords"].checked = true;
    p["auto-upload-crm"].checked = false;
    renderTopics();
    showReport(null);
    renderPolicy();
    dialog.showModal();
    const [saved, , savedGoal, savedPrefs] = await Promise.allSettled([
      Promise.resolve().then(() => loadReport(storage)), refreshLedger(current),
      Promise.resolve().then(() => loadGoal?.(storage)),
      Promise.resolve().then(() => loadCrmPrefs?.(storage)),
      refreshCrmTarget(current),
    ]);
    if (stillOpen(current)) {
      restoring = false;
      const savedReport = saved.status === "fulfilled" ? saved.value : null;
      const goal = savedGoal.status === "fulfilled" && typeof savedGoal.value === "string" ? savedGoal.value.trim() : "";
      p["marketing-goal"].value = goal || (typeof savedReport?.marketingGoal === "string" ? savedReport.marketingGoal : "");
      const prefs = savedPrefs.status === "fulfilled" && savedPrefs.value && typeof savedPrefs.value === "object"
        ? savedPrefs.value
        : null;
      const restoredTags = parseCategoryTags(prefs?.categoryTags);
      const effectiveTags = restoredTags.length ? restoredTags : parseCategoryTags(savedReport?.categoryTags);
      p["category-tags"].value = effectiveTags.join(", ");
      p["auto-tag-keywords"].checked = prefs ? prefs.autoTagKeywords !== false : (savedReport?.autoTagKeywords !== false);
      p["auto-upload-crm"].checked = prefs?.autoUploadCrm === true;
      showReport(savedReport);
      if (saved.status === "rejected") status("暂时无法读取上次采集结果。", true);
      renderPolicy();
    }
    return true;
  };
}

export function bindXiaohongshuLeadPanel({
  getTargetTab, isAgentBusy, downloadText, onBack, storage,
  collectTopics = request => import("./runtime.js").then(module => module.collectXhsHotTopics(request)),
  discoverLeads = request => import("./runtime.js").then(module => module.runXhsLeadDiscovery(request)),
  runOutreach = request => import("./runtime.js").then(module => module.runXhsOutreach(request)),
  loadReport = storage => import("./runtime.js").then(module => module.loadLastXhsReport(storage)),
  loadLedger,
  getSettings,
  suggestDmAdvice = request => import("./ai-analyzer.js").then(module => module.suggestXhsDmAdvice(request)),
  suggestKeywords = request => import("./runtime.js").then(module => module.suggestXhsKeywords(request)),
  reanalyzeReport = request => import("./runtime.js").then(module => module.reanalyzeXhsReport(request)),
  loadGoal = storage => import("./runtime.js").then(module => module.loadMarketingGoal(storage)),
  saveGoal = (goal, storage) => import("./runtime.js").then(module => module.saveMarketingGoal(goal, storage)),
  prepareRemoteFlow = null,
  reportRemoteEvent = null,
  getCrmGatewayStatus = async () => null,
  uploadToCrm = request => import("./crm-upload.js").then(module => module.uploadXhsLeadsToCrm(request)),
  syncCrmOutcome = request => import("./crm-outcomes.js").then(module => module.syncXhsCrmOutcome(request)),
  confirmContact = name => globalThis.confirm(`确认「${name}」已主动提供联系方式？将向 CRM 添加“已留资”标签，不上传联系方式。`),
  saveReport = (report, storage) => import("./runtime.js").then(module => module.saveLastXhsReport(report, storage)),
  loadCrmBaseUrl = storage => import("./crm-upload.js").then(module => module.loadSavedCrmBaseUrl(storage)),
  saveCrmBaseUrl = (baseUrl, storage) => import("./crm-upload.js").then(module => module.saveCrmBaseUrl(baseUrl, storage)),
  loadCrmPrefs = storage => import("./crm-upload.js").then(module => module.loadXhsCrmPrefs(storage)),
  saveCrmPrefs = (prefs, storage) => import("./crm-upload.js").then(module => module.saveXhsCrmPrefs(prefs, storage)),
  ensureCrmPermission = baseUrl => import("./crm-upload.js").then(module => module.ensureCrmHostPermission(baseUrl)),
} = {}) {
  let open;
  return async function openXiaohongshuLeadDiscovery() {
    if (!open) {
      const [policy, scoring, pacing, crm] = await Promise.all([
        import("./outreach-policy.js"), import("./scoring.js"), import("./human-pacing.js"), import("./crm-upload.js"),
      ]);
      open ??= connectPanel({
        getTargetTab, isAgentBusy, downloadText, onBack, storage, getSettings, collectTopics, discoverLeads, runOutreach,
        loadReport, loadLedger: loadLedger ?? policy.loadOutreachLedger,
        suggestKeywords, suggestDmAdvice, reanalyzeReport, loadGoal, saveGoal, pacingProfiles: pacing.XHS_PACING_PROFILES,
        prepareRemoteFlow, reportRemoteEvent, getCrmGatewayStatus, uploadToCrm, syncCrmOutcome, confirmContact, saveReport, loadCrmBaseUrl, saveCrmBaseUrl,
        loadCrmPrefs, saveCrmPrefs, ensureCrmPermission, crm,
      }, policy, scoring);
    }
    return open();
  };
}
