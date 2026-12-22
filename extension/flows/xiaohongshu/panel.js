import { fetchGatewayIdentity } from "../../lib/flow-release/client.js";
import { applyXhsRemotePayload, formatXhsRemoteRuleLabel } from "./remote-config.js";
import { DEFAULT_XHS_TIME_RANGE, isXiaohongshuNoteUrl, normalizeXhsTimeRange, XHS_FEATURES } from "./routes.js";
import { emitXhsRunReport } from "./telemetry.js";
import {
  clearXhsNoteLedger, getXhsNoteLedgerStats, loadXhsDedupPref, saveXhsDedupPref,
} from "./note-ledger.js";

const INTENT_LABELS = { high: "高意向", medium: "中意向", watch: "观察", irrelevant: "无关/排除" };
const XHS_LAST_REPORT_KEY = "pagelens.xhs.lastReport.v1";
export const XHS_FILTER_PREFS_KEY = "pagelens.xhs.filterPrefs.v1";
const XHS_MAX_LEAD_AGE_DAYS = 3650;
const XHS_FILTER_KEYWORD_LIMIT = 50;
const XHS_FILTER_KEYWORD_CHARS = 40;
const TIME_RANGE_LABELS = Object.freeze({ all: "不限", day: "一天内", week: "一周内", half_year: "半年内" });
const PACING_LABELS = {
  standard: "标准拟人（推荐）",
  relaxed: "深度慢读（更稳）",
  fast: "快速浏览",
};

function withPanelRequestId(message, requestId) {
  const text = String(message ?? "");
  const id = String(requestId ?? "").trim();
  if (!id || text.includes(id)) return text;
  return `${text}（请求号 ${id}）`;
}

function clampLeadAge(value) {
  const number = typeof value === "string" ? (value.trim() ? Number(value) : 0) : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(XHS_MAX_LEAD_AGE_DAYS, Math.max(0, Math.floor(number)));
}

function cleanFilterWords(value) {
  if (!Array.isArray(value) && typeof value !== "string") return [];
  const items = Array.isArray(value) ? value.flat(Infinity) : String(value ?? "").split(/[,，、;；\n\r]+/u);
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const word = String(raw).trim().slice(0, XHS_FILTER_KEYWORD_CHARS).trim();
    const key = word.toLowerCase();
    if (!word || seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= XHS_FILTER_KEYWORD_LIMIT) break;
  }
  return out;
}

// Normalizes a stored filter preference object. `intentKeywords: null` means
// "never customized" so the caller keeps the built-in default list.
export function normalizeXhsFilterPrefs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const hasIntent = Array.isArray(raw.intentKeywords) || typeof raw.intentKeywords === "string";
  return {
    timeRange: normalizeXhsTimeRange(raw.timeRange, DEFAULT_XHS_TIME_RANGE),
    maxLeadAgeDays: clampLeadAge(raw.maxLeadAgeDays),
    intentKeywords: hasIntent ? cleanFilterWords(raw.intentKeywords) : null,
    excludeKeywords: cleanFilterWords(raw.excludeKeywords),
  };
}

function prefsStore(storage) {
  if (storage instanceof Map) return storage;
  if (storage?.local && typeof storage.local.get === "function") return storage.local;
  if (storage && typeof storage.get === "function") return storage;
  const chromeStore = globalThis.chrome?.storage?.local;
  return chromeStore && typeof chromeStore.get === "function" ? chromeStore : null;
}

function isKeyValueStore(store) {
  return store instanceof Map || (typeof store.remove !== "function" && typeof store.clear !== "function"
    && store.get.length < 2 && store.set?.length >= 2);
}

function storageCall(store, method, arg) {
  const fn = store[method];
  const viaCallback = () => new Promise((resolve, reject) => {
    fn.call(store, arg, value => {
      const reason = globalThis.chrome?.runtime?.lastError;
      if (reason) reject(new Error(reason.message || String(reason)));
      else resolve(value);
    });
  });
  if (fn.length >= 2) return viaCallback();
  const result = fn.call(store, arg);
  return method === "get" && result === undefined ? viaCallback() : result;
}

export async function loadXhsFilterPrefs(storage) {
  const store = prefsStore(storage);
  if (!store) return null;
  try {
    const keyed = isKeyValueStore(store);
    const items = keyed ? await store.get(XHS_FILTER_PREFS_KEY) : await storageCall(store, "get", XHS_FILTER_PREFS_KEY);
    const raw = items && Object.prototype.hasOwnProperty.call(items, XHS_FILTER_PREFS_KEY)
      ? items[XHS_FILTER_PREFS_KEY]
      : (store instanceof Map ? items : null);
    return normalizeXhsFilterPrefs(raw);
  } catch {
    return null;
  }
}

export async function saveXhsFilterPrefs(prefs, storage) {
  const next = normalizeXhsFilterPrefs(prefs) ?? normalizeXhsFilterPrefs({});
  const value = { version: 1, ...next, intentKeywords: next.intentKeywords ?? [] };
  const store = prefsStore(storage);
  if (!store || typeof store.set !== "function") return value;
  if (isKeyValueStore(store)) await store.set(XHS_FILTER_PREFS_KEY, value);
  else await storageCall(store, "set", { [XHS_FILTER_PREFS_KEY]: value });
  return value;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function panelMarkup(scoring, pacingProfiles) {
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
          <textarea id="xhs-marketing-goal" rows="3" maxlength="2400" placeholder="例如：我们卖什么产品或服务；目标买家是谁、有哪些痛点；需要排除的人群（同行、代运营、广告号）" aria-label="市场获客目标与目标客户画像"></textarea>
        </label>
        <p class="xhs-muted">写明产品、客户痛点、购买信号和需要排除的人群，帮助模型区分潜在客户与同行。</p>
        <label class="xhs-field">关键词或话题
          <textarea id="xhs-keywords" rows="2" placeholder="AI工具, 独立开发, 效率神器" aria-label="关键词或话题" aria-describedby="xhs-keywords-hint"></textarea>
        </label>
        <p id="xhs-keywords-hint" class="xhs-muted">用逗号或换行分隔。留空时，手动采集读取热点，Bot 可按目标生成搜索词。</p>
        <div id="xhs-hot-topics" class="xhs-row" role="group" aria-label="发现页热点话题" hidden></div>
        <div class="xhs-row">
          <button id="xhs-fetch-topics" type="button" aria-label="读取当前页热点">读取当前页热点</button>
          <button id="xhs-suggest-keywords" type="button" aria-label="AI 建议搜索词">AI 建议搜索词</button>
        </div>
        <label class="xhs-check">
          <input id="xhs-use-model" type="checkbox" aria-label="启用模型分析">启用模型分析
        </label>
        <div class="xhs-model-card" id="xhs-model-box" role="group" aria-labelledby="xhs-model-title">
          <div class="xhs-model-head">
            <div class="xhs-model-meta">
              <strong id="xhs-model-title">分析文本模型</strong>
              <span id="xhs-model-badge" class="xhs-badge xhs-model-badge"></span>
            </div>
            <button id="xhs-open-model-settings" class="xhs-model-config-btn" type="button" aria-label="配置文本模型">配置模型</button>
          </div>
          <label class="xhs-field" id="xhs-model-select-wrap">模型选择
            <select id="xhs-model-select" aria-label="分析文本模型"></select>
          </label>
          <p id="xhs-model-hint" class="xhs-muted"></p>
        </div>
        <div class="xhs-automation" role="group" aria-labelledby="xhs-automation-title">
          <h3 id="xhs-automation-title">CRM 自动上传</h3>
          <label class="xhs-check">
            <input id="xhs-auto-upload-crm" type="checkbox" aria-label="采集完成后自动上传有价值用户到 CRM">手动采集完成后自动上传有价值用户
          </label>
          <label class="xhs-check">
            <input id="xhs-bot-auto-upload-crm" type="checkbox" aria-describedby="xhs-bot-upload-hint">允许 Bot 按本机配置自动上传至同一账号 CRM
          </label>
          <div class="xhs-row">
            <label class="xhs-field">Bot 入库条件
              <select id="xhs-bot-upload-tier" aria-label="Bot 入库条件">
                <option value="high">仅高意向</option>
                <option value="high_medium">高意向和中意向</option>
              </select>
            </label>
            <button type="button" id="xhs-save-bot-settings">保存 Bot 采集配置</button>
          </div>
          <p id="xhs-bot-upload-hint" class="xhs-muted">AI 意图分级和同账号 CRM 自动上传默认开启（高/中意向），可随时取消勾选并保存关闭；获客目标在输入框失焦时自动保存，也会随 Bot 配置一并同步。保存上方目标、搜索词、模型开关和 Bot 入库条件时，意向词、排除/过滤词、发布时间筛选与线索时效也会一并保存给 Bot，仅自动上传模型确认的匹配用户。</p>
          <p id="xhs-target-hint" class="xhs-muted"></p>
          <p id="xhs-bot-settings-status" aria-live="polite"></p>
        </div>
        <div class="xhs-grid">
          <label class="xhs-field">排序
            <select id="xhs-sort" aria-label="排序">
              <option value="auto">智能防重（自动轮换）</option>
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
          <label class="xhs-field">滚动翻页轮次
            <input id="xhs-max-scroll-rounds" type="number" min="0" max="16" step="1" required aria-label="滚动翻页轮次">
          </label>
          <label class="xhs-field">单篇评论上限
            <input id="xhs-max-comments" type="number" min="1" max="200" step="1" required aria-label="单篇评论上限">
          </label>
          <label class="xhs-field">发布时间筛选
            <select id="xhs-time-range" aria-label="发布时间筛选" aria-describedby="xhs-freshness-hint">
              <option value="all">不限</option>
              <option value="day">一天内</option>
              <option value="week">一周内</option>
              <option value="half_year" selected>半年内</option>
            </select>
          </label>
          <label class="xhs-field">线索时效（天）
            <input id="xhs-max-lead-age-days" type="number" min="0" max="3650" step="1" inputmode="numeric" aria-label="线索时效（天）" aria-describedby="xhs-freshness-hint">
          </label>
        </div>
        <p id="xhs-freshness-hint" class="xhs-muted">搜索默认筛选「半年内」帖子以提升时效性（可改回不限/一天内/一周内）；时效填 0 表示不限；评论按评论时间、作者按发帖时间过滤，老爆文下的新评论会保留。</p>
        <label class="xhs-check">
          <input id="xhs-include-authors" type="checkbox" aria-label="包含笔记作者">包含笔记作者
        </label>
        <label class="xhs-check">
          <input id="xhs-close-created-tab" type="checkbox" aria-label="采集完成后自动关闭新建网页">采集完成后自动关闭新建网页
        </label>
        <label class="xhs-check">
          <input id="xhs-dedup-enabled" type="checkbox" aria-label="跳过已采集帖子（跨轮去重 + 同步 CRM）">跳过已采集帖子（跨轮去重 + 同步 CRM）
        </label>
        <div class="xhs-row" role="group" aria-label="已采集笔记管理">
          <p id="xhs-dedup-stats" class="xhs-muted" aria-live="polite">暂无历史去重记录</p>
          <button id="xhs-clear-dedup" type="button" aria-label="清空已采集记录">清空已采集记录</button>
        </div>
        <p id="xhs-ledger-status" role="status" aria-live="polite"></p>
        <label class="xhs-field">意向关键词
          <textarea id="xhs-intent-keywords" rows="2" aria-label="意向关键词"></textarea>
        </label>
        <label class="xhs-field">排除/过滤词
          <textarea id="xhs-exclude-keywords" rows="2" placeholder="例如：代运营, 招商加盟, 刷单, 广告号（用逗号或换行分隔，命中词的帖子与评论会直接过滤）" aria-label="排除/过滤词"></textarea>
        </label>
        <div class="xhs-row xhs-exclude-actions" role="group" aria-label="排除词快捷操作">
          <button id="xhs-fill-default-excludes" type="button" aria-label="填入常用排除词">填入常用排除词</button>
          <button id="xhs-clear-excludes" type="button" aria-label="清空排除词">清空排除词</button>
          <span id="xhs-exclude-count" class="xhs-muted" aria-live="polite"></span>
        </div>
        <label class="xhs-field">阅读节奏
          <select id="xhs-pacing" aria-label="阅读节奏" aria-describedby="xhs-pacing-hint"></select>
        </label>
        <p id="xhs-pacing-hint" class="xhs-muted">当前页模拟点击打开笔记，并按拟人阅读节奏停留、滚动（避免批量直跳链接触发风控）。</p>
        <label class="xhs-field">分类标签（用于 CRM 关联搜索）
          <input id="xhs-category-tags" type="text" placeholder="例如：AI工具, 独立开发, 热点选题（逗号分隔）" aria-label="分类标签（用于 CRM 关联搜索）" autocomplete="off">
        </label>
        <div class="xhs-row">
          <button id="xhs-tags-from-keywords" type="button" aria-label="从关键词填入分类标签">填入当前关键词</button>
          <label class="xhs-check">
            <input id="xhs-auto-tag-keywords" type="checkbox" aria-label="上报时自动附带关键词与话题标签">上报时自动附带关键词与话题标签
          </label>
        </div>
        <div class="xhs-row">
          <button id="xhs-collect" class="xhs-primary" type="button" aria-label="开始搜索并收集潜在用户">开始搜索并收集潜在用户</button>
          <button id="xhs-stop" type="button" aria-label="停止当前操作" hidden>停止</button>
        </div>
      </section>
      <section aria-labelledby="xhs-results-title">
        <h3 id="xhs-results-title">潜在用户列表与导出</h3>
        <p id="xhs-summary" class="xhs-caption"></p>
        <p id="xhs-report-criteria" class="xhs-muted" hidden></p>
        <p id="xhs-status" role="status" aria-label="工作流状态"></p>
        <div id="xhs-model-action" class="xhs-model-action" hidden>
          <span>尚未配置文本模型，当前仅使用规则评分</span>
          <button id="xhs-status-config-model" type="button">去配置文本模型</button>
        </div>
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
        <div class="xhs-row">
          <button id="xhs-export-json" type="button" aria-label="导出 JSON">导出 JSON</button>
          <button id="xhs-export-csv" type="button" aria-label="导出 CSV">导出 CSV</button>
          <button id="xhs-upload-crm" class="xhs-primary" type="button" aria-label="上传有价值用户到 CRM (0)">上传有价值用户到 CRM (0)</button>
          <a id="xhs-open-crm" target="_blank" rel="noopener" hidden>打开 CRM</a>
        </div>
        <ul id="xhs-lead-list" aria-label="潜在用户列表"></ul>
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
    </div>`;
  document.body.append(dialog);
  const panel = Object.fromEntries([...dialog.querySelectorAll("[id]")].map(node => [node.id.slice(4), node]));
  panel.title.textContent = XHS_FEATURES["xhs-lead-discovery"].title;
  const defaults = scoring.DEFAULT_COLLECTION_CRITERIA;
  panel["min-likes"].value = defaults.minLikes;
  panel["min-comments"].value = defaults.minComments;
  panel["max-notes"].value = defaults.maxNotes;
  panel["max-scroll-rounds"].value = defaults.maxScrollRounds;
  panel["max-comments"].value = 40;
  panel["include-authors"].checked = defaults.includeAuthors;
  panel["close-created-tab"].checked = true;
  panel.sort.value = "auto";
  panel["dedup-enabled"].checked = true;
  panel["use-model"].checked = true;
  panel["auto-tag-keywords"].checked = true;
  panel["auto-upload-crm"].checked = true;
  panel["bot-auto-upload-crm"].checked = true;
  panel["bot-upload-tier"].value = "high_medium";
  for (const [id, profile] of Object.entries(pacingProfiles)) {
    const option = element("option", PACING_LABELS[id] || profile?.label || id);
    option.value = id;
    panel.pacing.append(option);
  }
  panel.pacing.value = "standard";
  panel["intent-keywords"].value = defaults.intentKeywords.join("，");
  panel["time-range"].value = "all";
  panel["max-lead-age-days"].value = "0";
  panel["exclude-keywords"].value = "";
  return { panel, dialog };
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

function leadRow(index, lead, checked, onSelect) {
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
  const leadTime = String(lead.leadTime || lead.commentTime || lead.notePublishTime || "").trim();
  const ipLocation = String(lead.ipLocation || "").trim();
  if (leadTime) {
    const prefix = lead.role === "author" ? "发布" : "评论";
    const time = element("span", `${prefix} ${leadTime}`, "xhs-badge xhs-time-badge");
    time.title = lead.role === "author" ? "笔记发布时间" : "评论时间";
    identity.append(time);
  }
  if (ipLocation && !leadTime.includes(ipLocation)) {
    identity.append(element("span", `IP ${ipLocation}`, "xhs-badge xhs-ip-badge"));
  }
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

function connectPanel(deps, scoring) {
  const { getTargetTab, isAgentBusy, downloadText, onBack, storage, getSettings,
    collectTopics, discoverLeads, loadReport,
    suggestKeywords, reanalyzeReport, loadGoal, saveGoal, loadKeywords, saveKeywords, pacingProfiles, prepareRemoteFlow,
    getCrmGatewayStatus, uploadToCrm, syncCrmOutcome, confirmContact, saveReport, loadCrmBaseUrl, saveCrmBaseUrl,
    loadCrmPrefs, saveCrmPrefs, bot, ensureCrmPermission, reportRemoteEvent = null, crm,
    loadDedupPref = loadXhsDedupPref, saveDedupPref = saveXhsDedupPref,
    getLedgerStats = getXhsNoteLedgerStats, clearLedger = clearXhsNoteLedger,
    loadModelPref, saveModelPref, onOpenModelSettings = null, analyzer,
    loadFilterPrefs = loadXhsFilterPrefs, saveFilterPrefs = saveXhsFilterPrefs } = deps;
  const { listXhsModelChoices, XHS_AUTO_MODEL, XHS_GATEWAY_DEFAULT_MODEL } = analyzer;
  const { selectValuableLeads, resolveCrmBaseUrl, buildCrmPageUrl, normalizeCrmBaseUrl, parseCategoryTags, stampCrmLeads } = crm;
  const { panel: p, dialog } = panelMarkup(scoring, pacingProfiles);
  const numberFields = [p["min-likes"], p["min-comments"], p["max-notes"], p["max-scroll-rounds"], p["max-comments"],
    p["max-lead-age-days"]];
  const filterFields = [p["time-range"], p["max-lead-age-days"], p["intent-keywords"], p["exclude-keywords"]];
  const filter = p["intent-filter"];
  const selected = new Set();
  const leads = () => report?.leads ?? [];
  const visibleIndices = () => leads().map((_, index) => index)
    .filter(index => {
      if (filter.value === "all") return true;
      if (filter.value === "qualified") return leads()[index].tier !== "irrelevant";
      if (filter.value === "signaled") return Number(leads()[index].intentScore || 0) > 0;
      return leads()[index].tier === filter.value;
    });
  let report, working;
  let topics = [];
  const suggestions = new Map();
  let generation = 0;
  let restoring = false;
  let remoteGate = false;
  let prechecking = false;
  let remoteRuleLabel = "";
  let lastRemoteRelease = null;
  let gatewayStatus = null;
  let crmRefresh = 0;
  let ledgerStatsRefresh = 0;
  let botGateway = null;
  let botSettings = null;
  let savingBot = false;
  const botAuto = p["bot-auto-upload-crm"];
  const botTier = p["bot-upload-tier"];
  const saveBot = p["save-bot-settings"];
  const botStatus = p["bot-settings-status"];
  const edited = new Set();
  let crmResolved = { baseUrl: "", source: "none", locked: false, crmUrl: "" };
  let modelPref = XHS_AUTO_MODEL;
  const missingCrmUrlMessage = "请先填写 ai-agent-node 地址，例如 http://127.0.0.1:8811 或公司网关地址。";

  function ledgerOptions() {
    return { storage, flowReleaseStatus: gatewayStatus, baseUrl: crmResolved.baseUrl };
  }

  async function refreshLedgerStats(current = generation) {
    const revision = ++ledgerStatsRefresh;
    try {
      const stats = await getLedgerStats(ledgerOptions());
      if (!stillOpen(current) || revision !== ledgerStatsRefresh) return;
      const total = nonNegative(stats?.total);
      p["dedup-stats"].textContent = total > 0
        ? `历史记录 ${total} 篇 · 已采集 ${nonNegative(stats?.collected)} · 跳过 ${nonNegative(stats?.skipped)} · 失败 ${nonNegative(stats?.failed)}`
        : "暂无历史去重记录";
    } catch {
      if (stillOpen(current) && revision === ledgerStatsRefresh) p["dedup-stats"].textContent = "暂时无法读取历史去重记录。";
    }
  }

  function status(message, failed = false) {
    const text = remoteRuleLabel
      ? [remoteRuleLabel, message].filter(Boolean).join(" · ")
      : (message || "");
    p.status.textContent = text;
    p.status.toggleAttribute("data-error", failed);
  }

  function currentSettings() {
    if (typeof getSettings !== "function") return undefined;
    try { return getSettings() ?? undefined; } catch { return undefined; }
  }

  function selectedModelRef() {
    return modelPref || XHS_AUTO_MODEL;
  }

  function modelCallOptions() {
    return {
      modelRef: selectedModelRef(),
      flowReleaseStatus: gatewayStatus,
      gatewayBaseUrl: crmResolved.baseUrl,
    };
  }

  function currentModelChoices() {
    return listXhsModelChoices({
      settings: currentSettings(),
      flowReleaseStatus: gatewayStatus,
      gatewayBaseUrl: crmResolved.baseUrl,
    });
  }

  function autoOptionLabel(choices) {
    const configured = choices.defaultSettingsModel;
    if (configured?.modelName) {
      const provider = choices.autoTarget?.providerName ? `${choices.autoTarget.providerName} · ` : "";
      return `自动（默认：${provider}${configured.modelName}）`;
    }
    if (choices.gatewayCandidate) return "自动（网关默认模型 · auto）";
    return "自动（未配置文本模型）";
  }

  function describeModel(choices, useModel) {
    if (!useModel) {
      return {
        state: "off",
        badge: "已关闭",
        hint: "模型分析已关闭，当前仅使用规则评分。",
        available: false,
      };
    }
    const selected = (choices.options || []).find(option => option.value === modelPref);
    if (selected) {
      const modelName = selected.modelId || selected.label;
      return {
        state: "ready",
        badge: `已配置 · ${modelName}`,
        hint: `当前使用自定义文本模型 ${selected.label}。`,
        available: true,
      };
    }
    if (modelPref === XHS_GATEWAY_DEFAULT_MODEL && choices.gatewayCandidate) {
      return {
        state: "default",
        badge: "网关默认 · auto",
        hint: "当前固定使用工作流网关默认模型（免配）。",
        available: true,
      };
    }
    const auto = choices.autoTarget || {};
    if ((modelPref === XHS_AUTO_MODEL || !modelPref) && auto.source === "settings" && auto.modelName) {
      const name = `${auto.providerName ? `${auto.providerName} · ` : ""}${auto.modelName}`;
      return {
        state: "ready",
        badge: `已配置 · ${auto.modelName}`,
        hint: `当前自动使用已配置的文本模型 ${name}。`,
        available: true,
      };
    }
    if ((modelPref === XHS_AUTO_MODEL || !modelPref) && (auto.source === "gateway-default" || choices.gatewayCandidate)) {
      return {
        state: "default",
        badge: "网关默认 · auto",
        hint: "当前使用工作流网关默认模型（免配），无需单独配置文本模型。",
        available: true,
      };
    }
    return {
      state: "missing",
      badge: "未配置",
      hint: "尚未配置文本模型。点击「配置模型」后即可用于搜索词建议与线索分析。",
      available: false,
    };
  }

  function modelAvailable(choices) {
    if (modelPref === XHS_GATEWAY_DEFAULT_MODEL) return Boolean(choices.gatewayCandidate);
    if ((choices.options || []).some(option => option.value === modelPref)) return true;
    if (modelPref === XHS_AUTO_MODEL || !modelPref) return Boolean(choices.autoTarget?.ready);
    return false;
  }

  function renderModelState() {
    const choices = currentModelChoices();
    const specs = [{ value: XHS_AUTO_MODEL, label: autoOptionLabel(choices) }];
    if (choices.gatewayCandidate) {
      specs.push({ value: XHS_GATEWAY_DEFAULT_MODEL, label: "工作流网关 · auto（默认免配）" });
    }
    for (const option of choices.options || []) {
      if (!option?.value) continue;
      specs.push({ value: option.value, label: option.label || option.value });
    }
    if (!specs.some(item => item.value === modelPref)) modelPref = XHS_AUTO_MODEL;
    const select = p["model-select"];
    select.replaceChildren(...specs.map(item => {
      const node = element("option", item.label);
      node.value = item.value;
      return node;
    }));
    select.value = modelPref;
    const useModel = p["use-model"].checked;
    p["model-select-wrap"].hidden = !useModel;
    const view = describeModel(choices, useModel);
    const badge = p["model-badge"];
    badge.dataset.state = view.state;
    badge.textContent = view.badge;
    badge.title = view.badge;
    p["model-hint"].textContent = view.hint;
    const ready = modelAvailable(choices);
    const reportMissing = report?.aiAnalysis?.status === "model-unavailable";
    p["model-action"].hidden = ready || (!useModel && !reportMissing);
  }

  function closeDialog() {
    dismiss();
    dialog.close();
  }

  function openModelSettings(event) {
    if (event?.currentTarget?.disabled || working) return;
    if (typeof onOpenModelSettings === "function") {
      closeDialog();
      onOpenModelSettings();
      return;
    }
    status("请前往侧栏「设置 → 基础配置 → 模型连接」配置文本模型。");
  }

  function crmPageUrl(baseUrl) {
    return buildCrmPageUrl(baseUrl, crm.crmIndustryCode(baseUrl, gatewayStatus));
  }

  function setCrmLink(href) {
    const link = p["open-crm"];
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

  function readMaxLeadAgeDays() {
    return clampLeadAge(p["max-lead-age-days"].value);
  }

  function readExcludeKeywords() {
    return cleanFilterWords(p["exclude-keywords"].value);
  }

  function readTimeRange() {
    return normalizeXhsTimeRange(p["time-range"].value, DEFAULT_XHS_TIME_RANGE);
  }

  function readFilterPrefs() {
    return {
      timeRange: readTimeRange(),
      maxLeadAgeDays: readMaxLeadAgeDays(),
      intentKeywords: scoring.parseKeywordList(p["intent-keywords"].value),
      excludeKeywords: readExcludeKeywords(),
    };
  }

  function renderExcludeCount() {
    const count = readExcludeKeywords().length;
    p["exclude-count"].textContent = count ? `已启用 ${count} 个排除词` : "未启用排除词";
  }

  let filterWrite = Promise.resolve();
  function persistFilterPrefs() {
    // Serialize writes; each write reads the latest form values so the last edit wins.
    filterWrite = filterWrite.then(() => saveFilterPrefs?.(readFilterPrefs(), storage)).catch(() => {
      // 筛选偏好保存失败不影响本次运行
    });
    return filterWrite;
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

  async function refreshCrmTarget(current, { verifyIdentity = false, failClosed = true, fallbackIdentity = null } = {}) {
    const revision = ++crmRefresh;
    const currentRefresh = () => stillOpen(current) && revision === crmRefresh;
    try {
      const [savedBaseUrl, flowReleaseStatus] = await Promise.all([
        Promise.resolve().then(() => loadCrmBaseUrl?.(storage)).catch(() => ""),
        typeof getCrmGatewayStatus === "function" ? getCrmGatewayStatus() : null,
      ]);
      if (!currentRefresh()) return;
      let refreshedStatus = flowReleaseStatus && typeof flowReleaseStatus === "object" ? flowReleaseStatus : null;
      // Gateway status caches the previous cookie account next to host permission.
      // A live identity replaces that cache; a miss must not keep the stale account.
      if (verifyIdentity && refreshedStatus?.enabled === true && refreshedStatus.baseUrl
        && typeof refreshedStatus.hasHostPermission === "boolean") {
        let identity = null;
        if (refreshedStatus.hasHostPermission && !refreshedStatus.revokedState) {
          try {
            identity = await fetchGatewayIdentity(refreshedStatus.baseUrl, globalThis.fetch, refreshedStatus.industryCode);
          } catch {
            identity = null;
          }
        }
        if (identity) refreshedStatus = { ...refreshedStatus, identity };
        else if (failClosed) throw new Error("无法确认当前网关账号。");
        else refreshedStatus = { ...refreshedStatus, identity: null };
      } else if (typeof refreshedStatus?.hasHostPermission !== "boolean"
        && fallbackIdentity && refreshedStatus?.enabled === true && !refreshedStatus.revokedState) {
        refreshedStatus = { ...refreshedStatus, identity: fallbackIdentity };
      }
      const resolved = await resolveCrmBaseUrl({
        flowReleaseStatus: refreshedStatus,
        savedBaseUrl,
        settings: currentSettings(),
      });
      if (!currentRefresh()) return;
      gatewayStatus = refreshedStatus;
      crmResolved = { ...resolved, crmUrl: crmPageUrl(resolved.baseUrl) };
    } catch {
      if (!currentRefresh()) return;
      gatewayStatus = null;
      const lockGateway = typeof getCrmGatewayStatus === "function";
      crmResolved = { baseUrl: "", source: lockGateway ? "gateway-error" : "none", locked: lockGateway, crmUrl: "" };
    }
    paintCrmChrome();
    renderModelState();
    return crmResolved.source !== "gateway-error";
  }

  function rememberCrmResult(result) {
    if (!result?.crmUrl && !result?.baseUrl) return;
    const baseUrl = normalizeCrmBaseUrl(result.baseUrl) || crmResolved.baseUrl;
    const crmUrl = crmPageUrl(baseUrl);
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
    const unavailable = busy || remoteGate || restoring || prechecking || savingBot;
    botAuto.disabled = saveBot.disabled = unavailable || !botSettings?.available;
    botTier.disabled = botAuto.disabled || !botAuto.checked;
    p["fetch-topics"].disabled = p.collect.disabled = p["suggest-keywords"].disabled = unavailable;
    p.reanalyze.disabled = unavailable || !report;
    p.stop.hidden = !busy;
    p.stop.disabled = busy && working.controller.signal.aborted;
    for (const input of [p.keywords, p["marketing-goal"], p.pacing, p["use-model"], p.sort, ...numberFields,
      p["include-authors"], p["close-created-tab"], p["intent-keywords"], p["time-range"], p["exclude-keywords"],
      p["fill-default-excludes"], p["clear-excludes"],
      ...p["hot-topics"].children, ...p["ai-summary"].querySelectorAll("button"), ...p["lead-list"].querySelectorAll("input")]) {
      input.disabled = busy || remoteGate || savingBot;
    }
    for (const button of p["lead-list"].querySelectorAll("button")) button.disabled = unavailable;
    p["crm-base-url"].disabled = p["crm-save-url"].disabled = p["crm-config-toggle"].disabled = unavailable;
    p["category-tags"].disabled = p["tags-from-keywords"].disabled = p["auto-tag-keywords"].disabled = p["auto-upload-crm"].disabled = unavailable;
    filter.disabled = busy;
    p["marketing-goal"].disabled = unavailable;
    const hasVisible = visibleIndices().length > 0;
    p["select-all"].disabled = p["invert-selection"].disabled = busy || remoteGate || !hasVisible;
    p["export-json"].disabled = p["export-csv"].disabled = !report || !downloadText;
    const crmCount = crmPick().leads.length;
    const crmLabel = selected.size ? `上传已选到 CRM (${crmCount})` : `上传有价值用户到 CRM (${crmCount})`;
    p["upload-crm"].textContent = crmLabel;
    p["upload-crm"].setAttribute("aria-label", crmLabel);
    p["upload-crm"].disabled = unavailable || crmCount === 0;
    p["model-select"].disabled = p["open-model-settings"].disabled = p["status-config-model"].disabled = unavailable;
    p["dedup-enabled"].disabled = p["clear-dedup"].disabled = unavailable;
  }

  function renderSummary() {
    if (!report) {
      p.summary.textContent = restoring ? "正在恢复上次采集结果…" : "暂无采集结果。";
      return;
    }
    const count = intent => leads().filter(lead => lead.tier === intent).length;
    const excluded = count("irrelevant");
    const filteredByWords = nonNegative(report.summary?.excludedByKeywords);
    const filteredExpired = nonNegative(report.summary?.excludedExpired);
    const filterBits = [
      filteredByWords > 0 ? `排除词过滤 ${filteredByWords}` : "",
      filteredExpired > 0 ? `超期过滤 ${filteredExpired}` : "",
    ].filter(Boolean);
    p.summary.textContent = `扫描 ${report.scannedNotes ?? 0} 篇 · 入选 ${report.qualifiedNotes ?? 0} 篇 · 潜在用户 ${leads().length - excluded} 位\n` +
      `高意向 ${count("high")} · 中意向 ${count("medium")} · 已选 ${selected.size} 位` +
      (excluded > 0 ? ` · 已排除无关 ${excluded} 位` : "") +
      (filterBits.length ? `\n${filterBits.join(" · ")}` : "");
  }

  function contactPendingOutcomes(lead) {
    return (Array.isArray(lead?.crmPendingOutcomes) ? lead.crmPendingOutcomes : [])
      .filter(item => item?.type === "contact_provided");
  }

  function renderOutcomeControls(row, lead, index) {
    const actions = element("div", "", "xhs-row");
    const pending = contactPendingOutcomes(lead);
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
      actions.append(element("span", "已留资 · CRM 待同步", "xhs-badge xhs-warning"));
      button("retry", "仅重试 CRM 同步", () => runOutcomeSync(lead));
    }
    if (!lead.crmContactProvidedAt && !pending.length) {
      button("contact", "标记已留资", () => {
        if (confirmContact(lead.nickname || lead.userId) === true) {
          runOutcomeSync(lead, { type: "contact_provided", at: Date.now() });
        }
      });
    }
    row.append(actions);
  }

  // 持久化留资事件，重试只调用 CRM，不执行任何站内写入。
  async function syncOutcome(target, lead, event, signal) {
    if (event?.type !== "contact_provided") return;
    const pending = contactPendingOutcomes(lead);
    if (!pending.includes(event)) pending.push(event);
    lead.crmPendingOutcomes = pending;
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
        baseUrl, signal, outcome: event, flowReleaseStatus: gatewayStatus,
        lead: {
          userId: lead.userId, crmLeadId: lead.crmLeadId, crmBaseUrl: bound,
          ...(lead.crmIndustryCode != null ? { crmIndustryCode: lead.crmIndustryCode } : {}),
        },
      });
      if (!result?.ok) throw new Error(result?.error || "CRM 未确认同步。");
      lead.crmBaseUrl = bound;
      lead.crmContactProvidedAt = event.at;
      lead.crmPendingOutcomes = pending.filter(item => item !== event && item?.type === "contact_provided");
      await saveReport(target, storage);
    } finally {
      if (dialog.open && report === target) renderLeads();
    }
  }

  function runOutcomeSync(lead, event) {
    if (remoteGate || prechecking || !leads().includes(lead)) return;
    const target = report;
    const events = event
      ? (event.type === "contact_provided" ? [event] : [])
      : contactPendingOutcomes(lead);
    if (!events.length) return;
    void run({
      kind: "crm_sync", needsPage: false, message: "正在更新 CRM…",
      action: async ({ signal }) => {
        for (const item of events) await syncOutcome(target, lead, item, signal);
      },
      onResult: () => status("CRM 状态已同步。"),
    });
  }

  function renderLeads() {
    const rows = visibleIndices().map(index => {
      const lead = leads()[index];
      const row = leadRow(index, lead, selected.has(index), (id, checked) => {
        if (checked) selected.add(id);
        else selected.delete(id);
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
    draftChanged(p.keywords);
    void persistKeywords(p.keywords.value);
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

  function reportFilterLines(value) {
    const lines = [];
    const range = normalizeXhsTimeRange(value?.timeRange ?? value?.criteria?.timeRange, "all");
    const age = clampLeadAge(value?.maxLeadAgeDays ?? value?.criteria?.maxLeadAgeDays);
    const words = cleanFilterWords(value?.excludeKeywords ?? value?.criteria?.excludeKeywords ?? []);
    const byWords = nonNegative(value?.summary?.excludedByKeywords);
    const expired = nonNegative(value?.summary?.excludedExpired);
    if (range !== "all") lines.push(`发布时间筛选　${TIME_RANGE_LABELS[range] || range}`);
    if (age > 0 || expired > 0) {
      lines.push(`线索时效　${age > 0 ? `最近 ${age} 天` : "不限"}${expired > 0 ? ` · 超期过滤 ${expired}` : ""}`);
    }
    if (words.length || byWords > 0) {
      const head = words.slice(0, 6).join("、");
      const extra = words.length > 6 ? ` 等 ${words.length} 个` : "";
      lines.push(`排除词　${head ? `${head}${extra}` : "未记录"}${byWords > 0 ? ` · 排除词过滤 ${byWords}` : ""}`);
    }
    return lines;
  }

  function showReport(value) {
    report = value;
    selected.clear();
    const criteria = p["report-criteria"];
    criteria.hidden = !report;
    if (report) {
      const goal = report.marketingGoal?.trim?.() || "未填写";
      const terms = scoring.parseKeywordList(report.keywords).join("、") || "未指定";
      const receipt = report.crmUpload;
      const crmInfo = receipt?.ok ? crmSummary(receipt) : receipt?.message || "未自动上传 CRM";
      criteria.textContent = [
        `采集目标与画像　${goal}`, `实际搜索词　${terms}`, ...reportFilterLines(report), crmInfo,
      ].join("\n");
    }
    filter.value = leads().some(lead => lead.tier === "irrelevant") ? "qualified" : "all";
    renderAiSummary();
    if (report?.hotTopics?.length) {
      topics = scoring.mergeHotTopics(topics, report.hotTopics);
      renderTopics();
    }
    renderLeads();
    renderModelState();
  }

  function stillOpen(current) {
    return current === generation && dialog.open;
  }

  async function run({ kind, message, needsPage = true, action, onComplete, onResult, onPartial, onError }) {
    if (working || restoring || !dialog.open) return;
    if (needsPage && isAgentBusy?.()) {
      status("当前聊天正在使用网页，请等操作结束后重试。", true);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = generation;
    working = { controller, kind };
    status(message);
    renderControls();
    const onProgress = ({ message: update }) => {
      if (!stillOpen(current) || signal.aborted || !update) return;
      status(update);
    };
    try {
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
    } finally {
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

  const storageEvents = storage?.onChanged ?? (storage == null ? globalThis.chrome?.storage?.onChanged : null);
  let watchingStorage = false;
  function parseStoredReport(raw) {
    let value = raw;
    if (typeof value === "string") {
      try { value = JSON.parse(value); } catch { return null; }
    }
    return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.leads)
      ? value
      : null;
  }
  const onStorageChanged = (changes, areaName) => {
    if (areaName && areaName !== "local") return;
    if (!changes || !Object.prototype.hasOwnProperty.call(changes, XHS_LAST_REPORT_KEY)) return;
    if (!dialog.open || working || restoring) return;
    const next = parseStoredReport(changes[XHS_LAST_REPORT_KEY]?.newValue);
    if (next) showReport(next);
  };
  function stopWatchingStorage() {
    if (!watchingStorage) return;
    watchingStorage = false;
    storageEvents?.removeListener?.(onStorageChanged);
  }
  function startWatchingStorage() {
    if (watchingStorage || typeof storageEvents?.addListener !== "function") return;
    watchingStorage = true;
    storageEvents.addListener(onStorageChanged);
  }

  function dismiss() {
    stopWatchingStorage();
    stop();
    remoteRuleLabel = "";
    generation += 1;
  }

  function readLocalConfig() {
    return {
      maxNotes: p["max-notes"].valueAsNumber,
    };
  }

  function paintRemoteApplied(applied) {
    const { config } = applied;
    if (Number.isFinite(config.maxNotes) && config.maxNotes < p["max-notes"].valueAsNumber) {
      p["max-notes"].value = String(config.maxNotes);
    }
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
      const identity = decision?.verifiedIdentity || decision?.identity;
      // A configured gateway can change while the panel is open. Grafting the new
      // admission identity onto the previous status pairs that account with the old URL.
      if (identity && typeof getCrmGatewayStatus !== "function") {
        crmRefresh += 1;
        gatewayStatus = { ...(gatewayStatus || {}), identity };
        void refreshLedgerStats(current);
      }
      if (!decision || decision.allowed !== true) {
        remoteRuleLabel = "";
        status(decision?.message || "远程规则未允许本次操作。", true);
        return { proceed: false };
      }
      if (decision.mode === "local") {
        lastRemoteRelease = null;
        remoteRuleLabel = "";
        return { proceed: true, applied: null, decision, identity };
      }
      lastRemoteRelease = decision;
      const applied = applyXhsRemotePayload(readLocalConfig(), decision.payload ?? null, decision.paramsCap ?? null);
      paintRemoteApplied(applied);
      remoteRuleLabel = formatXhsRemoteRuleLabel(decision.release?.version || applied.appliedVersion);
      return { proceed: true, applied, decision, identity };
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
  dialog.addEventListener("close", stopWatchingStorage);
  p.stop.addEventListener("click", stop);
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
  // The form is a draft. Only an explicit save can authorize future remote uploads.
  function botMessage(message, error = false) {
    botStatus.textContent = message;
    botStatus.toggleAttribute("data-error", error);
  }

  function renderTargetHint() {
    const hint = p["target-hint"];
    hint.textContent = !p["use-model"].checked ? "当前仅用规则评分。Bot 自动入库需要开启模型分析。"
      : !p["marketing-goal"].value.trim() ? "未填写获客目标时，将按关键词自动推导默认目标；填写具体目标与客户画像可提高 AI 匹配准确度。"
      : !p.keywords.value.trim() ? "未填搜索词，Bot 将按目标建议搜索词。"
      : "";
    hint.hidden = !hint.textContent;
  }

  function draftChanged(field) {
    edited.add(field);
    renderTargetHint();
    if (botSettings?.available) botMessage("配置有改动，请保存后供 Bot 使用。");
  }

  function botLabel() {
    const label = crmIdentityLabel(botGateway?.identity);
    const bucket = botGateway?.identity?.edition;
    const target = [label, bucket].filter(Boolean).join(" · ");
    if (!botSettings.configured) {
      const defaultState = "默认已开启 AI 意图分级与同账号 CRM 自动上传（高/中意向）；修改后点「保存 Bot 采集配置」即可自定义或关闭。";
      return [target, defaultState].filter(Boolean).join(" · ");
    }
    const state = botSettings.autoUploadCrm
      ? (botSettings.autoUploadTier === "high_medium" ? "自动上传高、中意向用户" : "仅自动上传高意向用户")
      : "自动上传已关闭";
    return [target, state].filter(Boolean).join(" · ");
  }

  async function persistBotSettings(revoke = false) {
    if (!botSettings?.available || savingBot || restoring || working || !dialog.open) return;
    const current = generation;
    // Disabling uses the saved settings so that it never commits a partially edited draft.
    const config = revoke ? { ...botSettings, autoUploadCrm: false } : {
      marketingGoal: p["marketing-goal"].value.trim(),
      keywords: scoring.parseKeywordList(p.keywords.value),
      useModel: p["use-model"].checked,
      autoUploadCrm: botAuto.checked,
      autoUploadTier: botTier.value,
      ...readFilterPrefs(),
    };
    if (!revoke && (config.keywords.length > 5 || config.keywords.some(term => term.length > 100))) {
      botMessage("Bot 最多保存 5 个搜索词，每个不超过 100 个字符。", true);
      p.keywords.focus();
      return;
    }
    if (config.autoUploadCrm && !config.useModel) {
      botMessage("自动上传需要启用模型分析并确认用户意向。", true);
      p["use-model"].focus();
      return;
    }
    const target = botGateway;
    savingBot = true;
    botMessage("正在保存…");
    renderControls();
    try {
      if (!revoke) {
        const active = await getCrmGatewayStatus();
        if (!stillOpen(current)) return;
        if (bot.xhsBotSettingsKey(active) !== bot.xhsBotSettingsKey(target)) throw new Error("账号或行业已切换，请重新打开工作流。");
      }
      const saved = await bot.saveXhsBotSettings(target, config, storage);
      if (!stillOpen(current)) return;
      if (!saved?.available || saved.autoUploadCrm !== config.autoUploadCrm) throw new Error("未能保存 Bot 采集配置，请重试。");
      botSettings = saved;
      if (!revoke) {
        if (config.marketingGoal || edited.has(p["marketing-goal"])) {
          await persistGoal(config.marketingGoal);
        }
        await persistKeywords(config.keywords);
        if (!stillOpen(current)) return;
        edited.clear();
      }
      botMessage(revoke ? "已关闭 Bot 自动上传。" : `已保存 · ${botLabel()}`);
    } catch (error) {
      if (!stillOpen(current)) return;
      botAuto.checked = botSettings.autoUploadCrm === true;
      botMessage(error?.message || "未能保存 Bot 采集配置，请重试。", true);
    } finally {
      savingBot = false;
      if (dialog.open) renderControls();
    }
  }

  for (const input of [p["marketing-goal"], p.keywords, p["use-model"]]) {
    input.addEventListener("change", () => draftChanged(input));
    if (input.type !== "checkbox") input.addEventListener("input", () => draftChanged(input));
  }
  p["use-model"].addEventListener("change", () => renderModelState());
  p["open-model-settings"].addEventListener("click", openModelSettings);
  p["status-config-model"].addEventListener("click", openModelSettings);
  p["model-select"].addEventListener("change", () => {
    modelPref = p["model-select"].value || XHS_AUTO_MODEL;
    renderModelState();
    void saveModelPref?.(modelPref, storage);
  });
  botTier.addEventListener("change", () => draftChanged(botTier));
  for (const field of filterFields) {
    field.addEventListener("change", () => {
      if (field === p["max-lead-age-days"]) field.value = String(readMaxLeadAgeDays());
      draftChanged(field);
      renderExcludeCount();
      void persistFilterPrefs();
    });
    if (field.tagName === "TEXTAREA") {
      field.addEventListener("input", () => {
        draftChanged(field);
        renderExcludeCount();
        void persistFilterPrefs();
      });
    }
  }
  function setExcludeKeywords(words) {
    const field = p["exclude-keywords"];
    field.value = words.join("，");
    draftChanged(field);
    renderExcludeCount();
    void persistFilterPrefs();
  }
  p["fill-default-excludes"].addEventListener("click", () => {
    if (p["fill-default-excludes"].disabled || working || restoring) return;
    const defaults = Array.isArray(scoring.DEFAULT_EXCLUDE_KEYWORDS) ? scoring.DEFAULT_EXCLUDE_KEYWORDS : [];
    const current = readExcludeKeywords();
    const merged = cleanFilterWords([...current, ...defaults]);
    const added = merged.length - current.length;
    setExcludeKeywords(merged);
    p["exclude-count"].textContent = added > 0
      ? `已填入 ${added} 个常用排除词，共 ${merged.length} 个。`
      : `常用排除词已全部在列表中，共 ${merged.length} 个。`;
    p["exclude-keywords"].focus();
  });
  p["clear-excludes"].addEventListener("click", () => {
    if (p["clear-excludes"].disabled || working || restoring) return;
    setExcludeKeywords([]);
    p["exclude-count"].textContent = "已清空排除词。";
    p["exclude-keywords"].focus();
  });
  botAuto.addEventListener("change", () => {
    if (!botAuto.checked && botSettings?.autoUploadCrm) void persistBotSettings(true);
    else draftChanged(botAuto);
    renderControls();
  });
  saveBot.addEventListener("click", () => void persistBotSettings());

  async function persistGoal(goal) {
    try {
      await saveGoal?.(goal, storage);
    } catch {
      // 目标保存失败不影响本次运行
    }
  }

  async function persistKeywords(value) {
    try {
      await saveKeywords?.(value, storage);
    } catch {
      // 关键词保存失败不影响本次运行
    }
  }

  for (const eventName of ["blur", "change"]) {
    p["marketing-goal"].addEventListener(eventName, () => {
      if (restoring || working) return;
      void persistGoal(p["marketing-goal"].value.trim());
    });
    p.keywords.addEventListener(eventName, () => {
      if (restoring || working) return;
      void persistKeywords(p.keywords.value);
    });
  }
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
        await persistKeywords(p.keywords.value);
        return suggestKeywords({
          marketingGoal, hotTopics: topics, existingKeywords, getSettings, signal, ...modelCallOptions(),
        });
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
    const excludeKeywords = readExcludeKeywords();
    const maxLeadAgeDays = readMaxLeadAgeDays();
    const target = report;
    void run({
      kind: "reanalyze", needsPage: false,
      message: "正在用模型重新分析已采集的笔记与潜在用户…",
      action: async ({ signal, onProgress }) => {
        await persistGoal(marketingGoal);
        await persistKeywords(keywords);
        return reanalyzeReport({
          report: target, marketingGoal, keywords, storage, getSettings, signal, ...modelCallOptions(),
          excludeKeywords, maxLeadAgeDays,
          onProgress: info => onProgress({
            message: info?.message || (info?.batch ? `正在分析第 ${info.batch}/${info.batches} 批笔记与线索…` : ""),
          }),
        });
      },
      onResult(result) {
        showReport(result);
        const analysis = result?.aiAnalysis;
        const matched = leads().filter(lead => lead.tier !== "irrelevant").length;
        const warning = analysis?.warning || "";
        const message = warning || (result?.warnings || []).at(-1) || "";
        const modelNote = !warning && analysis?.modelName ? `（模型：${analysis.modelName}）` : "";
        status(`重新分析完成，识别 ${matched} 位匹配用户。${modelNote}${message}`.trim());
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
      const precheckedBaseUrl = autoUploadCrm && crmResolved.baseUrl ? crmResolved.baseUrl : "";
      if (precheckedBaseUrl) {
        prechecking = true;
        renderControls();
        try {
          await precheckCrmPermission(precheckedBaseUrl);
        } finally {
          prechecking = false;
          if (dialog.open && !working && !remoteGate) renderControls();
        }
        if (!stillOpen(current)) return;
      }
      const gate = await consultRemote({ requireWrite: false });
      if (!gate.proceed || !stillOpen(current)) return;
      if (typeof getCrmGatewayStatus === "function") {
        prechecking = true;
        renderControls();
        let refreshed;
        try {
          refreshed = await refreshCrmTarget(current, {
            verifyIdentity: true,
            failClosed: true,
            fallbackIdentity: gate.identity || null,
          });
          if (stillOpen(current) && refreshed !== undefined && autoUploadCrm && crmResolved.baseUrl
            && crmResolved.baseUrl !== precheckedBaseUrl) {
            await precheckCrmPermission(crmResolved.baseUrl);
          }
        } finally {
          prechecking = false;
          if (dialog.open) renderControls();
        }
        if (!stillOpen(current)) return;
        if (refreshed === undefined) {
          status("CRM 网关配置正在更新，请重试采集。", true);
          return;
        }
        void refreshLedgerStats(current);
      }
      const crmUploadFn = crmResolved.source === "gateway-error"
        ? async () => ({ ok: false, code: "gateway_error", message: "暂时无法读取网关配置，未能自动上传 CRM。" })
        : uploadToCrm;
      const request = {
        storage, getSettings, keywords: scoring.parseKeywordList(p.keywords.value), sort: p.sort.value,
        timeRange: readTimeRange(),
        dedup: p["dedup-enabled"].checked,
        closeCreatedTab: p["close-created-tab"].checked,
        allowBackendDedupWrite: Boolean(autoUploadCrm),
        marketingGoal, pacing: p.pacing.value, useModel: p["use-model"].checked,
        ...modelCallOptions(),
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
          maxNotes: p["max-notes"].valueAsNumber,
          maxScrollRounds: p["max-scroll-rounds"].valueAsNumber,
          maxComments: p["max-comments"].valueAsNumber,
          includeAuthors: p["include-authors"].checked,
          intentKeywords: scoring.parseKeywordList(p["intent-keywords"].value),
          maxLeadAgeDays: readMaxLeadAgeDays(),
          excludeKeywords: readExcludeKeywords(),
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
          await Promise.all([persistGoal(marketingGoal), persistKeywords(p.keywords.value), persistCrmPrefs(prefs)]);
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
          void refreshLedgerStats(current);
          if (result?.crmUpload) rememberCrmResult(result.crmUpload);
          const matched = leads().filter(lead => lead.tier !== "irrelevant").length;
          const skippedPreviously = nonNegative(result?.summary?.skippedPreviouslyCollected);
          const skippedSummary = skippedPreviously ? `已跳过 ${skippedPreviously} 篇历史重复帖子。` : "";
          const base = [`采集完成，识别 ${matched} 位潜在用户。`, skippedSummary].filter(Boolean).join(" ");
          if (!result || result.ok === false || !result.crmUpload) {
            const message = [result?.error, base, ...(result?.warnings || [])].filter(Boolean).join(" ");
            status(message, result?.ok === false);
            return;
          }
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
  p["dedup-enabled"].addEventListener("change", () => {
    void (async () => {
      try {
        const pref = await saveDedupPref({ enabled: p["dedup-enabled"].checked }, storage);
        p["dedup-enabled"].checked = pref?.enabled !== false;
        p["ledger-status"].textContent = p["dedup-enabled"].checked ? "已开启跨轮去重与 CRM 同步。" : "已关闭跨轮去重与 CRM 同步。";
      } catch {
        p["ledger-status"].textContent = "去重偏好保存失败。";
      }
    })();
  });
  p["clear-dedup"].addEventListener("click", () => {
    if (working || restoring || remoteGate || prechecking || !dialog.open) return;
    const current = generation;
    prechecking = true;
    renderControls();
    p["ledger-status"].textContent = "正在清空已采集帖子记录…";
    void (async () => {
      try {
        if (typeof getCrmGatewayStatus === "function") {
          const refreshed = await refreshCrmTarget(current, { verifyIdentity: true });
          if (!stillOpen(current)) return;
          if (!refreshed) throw new Error("无法确认当前网关账号，未清空已采集笔记记录。");
        }
        await clearLedger(ledgerOptions());
        if (!stillOpen(current)) return;
        await refreshLedgerStats(current);
        if (stillOpen(current)) p["ledger-status"].textContent = "已清空本机已采集帖子记录。";
      } catch (error) {
        if (stillOpen(current)) p["ledger-status"].textContent = error?.message || "清空已采集笔记记录失败。";
      } finally {
        prechecking = false;
        if (dialog.open) renderControls();
      }
    })();
  });

  filter.addEventListener("change", renderLeads);
  for (const [button, invert] of [[p["select-all"], false], [p["invert-selection"], true]]) {
    button.addEventListener("click", () => {
      for (const index of visibleIndices()) {
        if (invert && selected.has(index)) selected.delete(index);
        else selected.add(index);
      }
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

  return async function open() {
    if (dialog.open) return true;
    const current = ++generation;
    remoteRuleLabel = "";
    lastRemoteRelease = null;
    restoring = true;
    status("");
    topics = [];
    suggestions.clear();
    const draft = new Map([...edited].filter(field => field !== botAuto && field !== botTier)
      .map(field => [field, field.type === "checkbox" ? field.checked : field.value]));
    edited.clear();
    botSettings = null;
    botAuto.checked = true;
    botTier.value = "high_medium";
    botMessage("正在读取当前账号的配置…");
    p["marketing-goal"].value = "";
    p.keywords.value = "";
    p["category-tags"].value = "";
    p["auto-tag-keywords"].checked = true;
    p["auto-upload-crm"].checked = true;
    p["dedup-stats"].textContent = "正在读取去重记录…";
    p["ledger-status"].textContent = "";
    renderTopics();
    showReport(null);
    dialog.showModal();
    startWatchingStorage();
    const [saved, savedGoal, savedKeywords, savedPrefs, savedBot, savedModelPref, savedDedupPref, savedFilterPrefs] = await Promise.allSettled([
      Promise.resolve().then(() => loadReport(storage)),
      Promise.resolve().then(() => loadGoal?.(storage)),
      Promise.resolve().then(() => loadKeywords?.(storage)),
      Promise.resolve().then(() => loadCrmPrefs?.(storage)),
      refreshCrmTarget(current, { verifyIdentity: true, failClosed: false }).then(() => stillOpen(current) ? bot.loadXhsBotSettings(gatewayStatus, storage) : null),
      Promise.resolve().then(() => loadModelPref?.(storage)),
      Promise.resolve().then(() => loadDedupPref(storage)),
      Promise.resolve().then(() => loadFilterPrefs?.(storage)),
    ]);
    if (stillOpen(current)) {
      restoring = false;
      const savedReport = saved.status === "fulfilled" ? saved.value : null;
      const goal = savedGoal.status === "fulfilled" && typeof savedGoal.value === "string" ? savedGoal.value.trim() : "";
      const sameAccount = bot.xhsBotSettingsKey(botGateway) === bot.xhsBotSettingsKey(gatewayStatus);
      botGateway = gatewayStatus;
      botSettings = savedBot.status === "fulfilled" ? savedBot.value : null;
      const configured = botSettings?.available && botSettings.configured;
      const reportGoal = typeof savedReport?.marketingGoal === "string" ? savedReport.marketingGoal : "";
      const restore = (field, value) => {
        if (edited.has(field)) return;
        if (sameAccount && draft.has(field)) {
          value = draft.get(field);
          edited.add(field);
        }
        if (field.type === "checkbox") field.checked = value;
        else field.value = value;
      };
      restore(p["marketing-goal"], (configured && botSettings.marketingGoal) ? botSettings.marketingGoal : (goal || reportGoal));
      const botKeywords = configured ? scoring.parseKeywordList(botSettings.keywords) : [];
      const panelKeywords = scoring.parseKeywordList(savedKeywords.status === "fulfilled" ? savedKeywords.value : []);
      const reportKeywords = scoring.parseKeywordList(savedReport?.keywords);
      restore(p.keywords, (
        botKeywords.length ? botKeywords
          : panelKeywords.length ? panelKeywords
          : configured ? []
          : reportKeywords
      ).join("\n"));
      restore(p["use-model"], configured ? botSettings.useModel : true);
      // Local filter prefs win; a fresh browser inherits what was last saved for the Bot.
      const localFilters = savedFilterPrefs.status === "fulfilled" ? normalizeXhsFilterPrefs(savedFilterPrefs.value) : null;
      const botFilters = configured ? normalizeXhsFilterPrefs(botSettings) : null;
      if (botFilters && !botFilters.intentKeywords?.length) botFilters.intentKeywords = null;
      const filters = localFilters ?? botFilters;
      restore(p["time-range"], filters?.timeRange ?? DEFAULT_XHS_TIME_RANGE);
      restore(p["max-lead-age-days"], String(filters?.maxLeadAgeDays ?? 0));
      restore(p["intent-keywords"], (filters?.intentKeywords ?? scoring.DEFAULT_COLLECTION_CRITERIA.intentKeywords).join("，"));
      restore(p["exclude-keywords"], (filters?.excludeKeywords ?? []).join("，"));
      renderExcludeCount();
      botAuto.checked = configured ? botSettings.autoUploadCrm === true : true;
      botTier.value = configured ? botSettings.autoUploadTier : "high_medium";
      renderTargetHint();
      botMessage(!botSettings?.available ? "请连接工作台并同步当前账号，再配置 Bot。"
        : edited.size ? "配置有改动，请保存后供 Bot 使用。" : botLabel());
      const prefs = savedPrefs.status === "fulfilled" && savedPrefs.value && typeof savedPrefs.value === "object"
        ? savedPrefs.value
        : null;
      const restoredTags = parseCategoryTags(prefs?.categoryTags);
      const effectiveTags = restoredTags.length ? restoredTags : parseCategoryTags(savedReport?.categoryTags);
      p["category-tags"].value = effectiveTags.join(", ");
      p["auto-tag-keywords"].checked = prefs ? prefs.autoTagKeywords !== false : (savedReport?.autoTagKeywords !== false);
      p["auto-upload-crm"].checked = prefs ? prefs.autoUploadCrm !== false : true;
      p["dedup-enabled"].checked = savedDedupPref.status !== "fulfilled" || savedDedupPref.value?.enabled !== false;
      p["ledger-status"].textContent = "";
      await refreshLedgerStats(current);
      if (!stillOpen(current)) return true;
      modelPref = savedModelPref.status === "fulfilled" && typeof savedModelPref.value === "string" && savedModelPref.value
        ? savedModelPref.value
        : XHS_AUTO_MODEL;
      showReport(savedReport);
      if (saved.status === "rejected") status("暂时无法读取上次采集结果。", true);
    }
    return true;
  };
}

export function bindXiaohongshuLeadPanel({
  getTargetTab, isAgentBusy, downloadText, onBack, storage,
  collectTopics = request => import("./runtime.js").then(module => module.collectXhsHotTopics(request)),
  discoverLeads = request => import("./runtime.js").then(module => module.runXhsLeadDiscovery(request)),
  loadReport = storage => import("./runtime.js").then(module => module.loadLastXhsReport(storage)),
  getSettings,
  suggestKeywords = request => import("./runtime.js").then(module => module.suggestXhsKeywords(request)),
  reanalyzeReport = request => import("./runtime.js").then(module => module.reanalyzeXhsReport(request)),
  loadGoal = storage => import("./runtime.js").then(module => module.loadMarketingGoal(storage)),
  saveGoal = (goal, storage) => import("./runtime.js").then(module => module.saveMarketingGoal(goal, storage)),
  loadKeywords = storage => import("./runtime.js").then(module => module.loadXhsKeywords(storage)),
  saveKeywords = (keywords, storage) => import("./runtime.js").then(module => module.saveXhsKeywords(keywords, storage)),
  prepareRemoteFlow = null,
  reportRemoteEvent = null,
  getCrmGatewayStatus = null,
  uploadToCrm = request => import("./crm-upload.js").then(module => module.uploadXhsLeadsToCrm(request)),
  syncCrmOutcome = request => import("./crm-outcomes.js").then(module => module.syncXhsCrmOutcome(request)),
  confirmContact = name => globalThis.confirm(`确认「${name}」已主动提供联系方式？将向 CRM 添加“已留资”标签，不上传联系方式。`),
  saveReport = (report, storage) => import("./runtime.js").then(module => module.saveLastXhsReport(report, storage)),
  loadCrmBaseUrl = storage => import("./crm-upload.js").then(module => module.loadSavedCrmBaseUrl(storage)),
  saveCrmBaseUrl = (baseUrl, storage) => import("./crm-upload.js").then(module => module.saveCrmBaseUrl(baseUrl, storage)),
  loadCrmPrefs = storage => import("./crm-upload.js").then(module => module.loadXhsCrmPrefs(storage)),
  saveCrmPrefs = (prefs, storage) => import("./crm-upload.js").then(module => module.saveXhsCrmPrefs(prefs, storage)),
  ensureCrmPermission = baseUrl => import("./crm-upload.js").then(module => module.ensureCrmHostPermission(baseUrl)),
  onOpenModelSettings = null,
  loadModelPref = storage => import("./ai-analyzer.js").then(module => module.loadXhsModelPref(storage)),
  saveModelPref = (pref, storage) => import("./ai-analyzer.js").then(module => module.saveXhsModelPref(pref, storage)),
  loadDedupPref = loadXhsDedupPref,
  saveDedupPref = saveXhsDedupPref,
  getLedgerStats = getXhsNoteLedgerStats,
  clearLedger = clearXhsNoteLedger,
  loadFilterPrefs = loadXhsFilterPrefs,
  saveFilterPrefs = saveXhsFilterPrefs,
} = {}) {
  let open;
  return async function openXiaohongshuLeadDiscovery() {
    if (!open) {
      const [scoring, pacing, crm, bot, analyzer] = await Promise.all([
        import("./scoring.js"), import("./human-pacing.js"), import("./crm-upload.js"), import("./bot-settings.js"),
        import("./ai-analyzer.js"),
      ]);
      open ??= connectPanel({
        getTargetTab, isAgentBusy, downloadText, onBack, storage: storage ?? globalThis.chrome?.storage,
        getSettings, collectTopics, discoverLeads,
        loadReport, suggestKeywords, reanalyzeReport, loadGoal, saveGoal, loadKeywords, saveKeywords, pacingProfiles: pacing.XHS_PACING_PROFILES,
        prepareRemoteFlow, reportRemoteEvent, getCrmGatewayStatus, uploadToCrm, syncCrmOutcome, confirmContact, saveReport, loadCrmBaseUrl, saveCrmBaseUrl,
        loadCrmPrefs, saveCrmPrefs, bot, ensureCrmPermission, crm,
        loadDedupPref, saveDedupPref, getLedgerStats, clearLedger,
        loadModelPref, saveModelPref, onOpenModelSettings, analyzer, loadFilterPrefs, saveFilterPrefs,
      }, scoring);
    }
    return open();
  };
}
