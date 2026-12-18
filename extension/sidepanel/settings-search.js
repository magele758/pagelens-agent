const TAB_LABELS = Object.freeze({
  basic: "基础配置",
  advanced: "高级配置",
});

const MERCHANT_LOCKED_EXCLUDED_SELECTOR = [
  "#settings-advanced",
  "#block-text",
  "#settings-heading-model",
  "#block-library",
  "#settings-heading-library",
  "#settings-group-shortcuts",
  "#flow-release-dev-form",
  "#flow-release-ops-link",
  '[data-flow-release="base"]',
  '[data-flow-release="device"]',
  '[data-flow-release="local-guide"]',
].join(",");

const SECTION_ALIASES = Object.freeze({
  "block-merchant-status": "merchant workbench 跨境 工作台 配对 连接",
  "block-text": "model llm openai anthropic deepseek gemini api key baseurl cookie proxy 代理 服务商 文本模型 图片理解 视觉 多模态",
  "settings-provider-manager": "provider api key model cookie proxy 代理 服务商 模型管理",
  "block-answer": "language font theme 回答语言 字体 界面主题 配色 默认 赛博 终端 暖纸 青柠 cyber terminal warm mint",
  "block-library": "obsidian notes markdown vault folder daily 日记 文稿 保存 目录 笔记",
  "block-flow-release": "flow release gateway ai-agent-node bot 远程工作流 版本 更新 同步 网关 轮询 行业 设备 一键连接",
  "flow-release-relay-drawer": "relay multi-browser 多浏览器 本机中继 中继 共享登录 指纹浏览器 配对码 批量票据 leader follower 抽屉 高级",
  "flow-release-relay": "relay multi-browser 多浏览器 本机中继 中继 共享登录 指纹浏览器 配对码 批量票据",
  "flow-release-dev-form": "gateway url baseurl 公司网关 地址 8811 localhost 连接 断开 公钥",
  "settings-group-shortcuts": "shortcut prompt 快捷问题 快捷指令 预设",
  "block-jev": "jev typesafe decision 决策模型 结构化决策",
  "jev-connection": "jev api key url model typesafe 连接配置",
  "settings-group-geekbi": "geekbi temu 极鲸云 男装 选品 图搜 数据源",
  "settings-group-parameters": "token summary context length 模型参数 正文上限 分段总结",
  "settings-group-skills": "skill slash 斜杠 技能 扩展 目录",
  "settings-group-native": "native shell cdp hitl inbox host 调试器 命令行 本机命令 安全授权 智能审查 严格 全自动 独立研究窗口 后台窗口 不可逆",
  "inbox-activity-detail": "inbox activity 外部 Agent 活动 轮询",
  "settings-group-mx-approval": "tiktok shop mx 墨西哥 审核 跟踪 商品 标题",
  "settings-group-agents": "agent hub mcp gateway socket token cursor claude codex opc herdr orca 跨境 bot 派单 白名单 审计 外部",
  "hub-outbound-section": "hub outbound opc-os agent-home herdr orca 交给本机 Agent 委派 仓库映射",
  "settings-group-cross-border": "cross border worker temu shopee fangguo 跨境 bot 派单 工作台 配对码 账号切换 按需授权",
  "block-cross-border-worker": "cross border worker temu shopee fangguo 跨境 bot 派单 工作台 配对码 账号切换",
  "settings-group-colors": "color theme palette custom 自定义外观 配色 颜色 背景色 正文色 主题主色 辅助色 错误框 重置",
  "settings-group-trace": "langfuse trace observability 追踪 监控 耗时 用量 host public secret key",
});

const DEFAULT_SUGGESTIONS = Object.freeze([
  "多浏览器中继",
  "公司网关",
  "模型连接",
  "界面主题",
  "本机命令",
  "跨境 Bot 派单",
  "极鲸云",
]);

const MERCHANT_SUGGESTIONS = Object.freeze([
  "多浏览器中继",
  "界面主题",
  "回答语言",
  "Bot 接单",
]);

const SECRET_ATTR_RE = /(?:password|secret|api[-_]?key|langfuse-sk|langfuse-pk|appsecret|appkey|agent-token-value|agent-token-setup)/i;
const SKIP_ACTION_BUTTON_IDS = new Set([
  "btn-toggle-provider-manager",
  "btn-library-path",
  "btn-library-clear",
  "btn-library-reauth",
  "btn-skills-path",
  "btn-skills-clear",
  "btn-skills-reauth",
  "btn-skills-refresh",
  "btn-flow-release-load-industries",
  "btn-flow-release-save-device",
  "btn-flow-relay-copy-install-cmd",
  "btn-flow-relay-copy-pair-code",
  "btn-flow-relay-copy-batch-ticket",
  "btn-inbox-clear",
  "btn-hub-refresh",
  "btn-hub-save-mappings",
  "btn-agent-gateway-reconnect",
  "btn-agent-token-copy",
  "btn-agent-token-copy-setup",
  "btn-agent-token-hide",
  "btn-agent-audit-clear",
]);
const COMPACT_STRIP_RE = /[\s:：·•/／\-_—–()（）\[\]【】「」『』,，.。!！?？;；"'“”‘’<>《》→]+/g;

function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeSearch(value) {
  return normalizeWhitespace(value).toLowerCase();
}

function compactText(value) {
  return normalizeSearch(value).replace(COMPACT_STRIP_RE, "");
}

function isMerchantLocked(doc) {
  const el = doc?.documentElement;
  return el?.dataset?.uiProfile === "merchant" && el?.dataset?.merchantUnlocked !== "1";
}

function isExcludedElement(el, root, merchantLocked) {
  if (!el || el === root) return true;
  if (el.closest?.("#block-skill-folder.skills-off #skill-body")) return true;
  for (let node = el; node && node !== root; node = node.parentElement) {
    if (node.id === "settings-basic") return false;
    if (node.id === "settings-advanced") return merchantLocked;
    if (node.hidden || node.classList?.contains("hidden")) return true;
    if (!merchantLocked && (node.id === "block-merchant-status" || node.id === "settings-heading-merchant")) {
      return true;
    }
    if (merchantLocked && node.matches?.(MERCHANT_LOCKED_EXCLUDED_SELECTOR)) {
      return true;
    }
  }
  return false;
}

function isSecretValueControl(control) {
  if (!control) return true;
  const tag = control.tagName;
  const type = String(control.type || "").toLowerCase();
  if (tag === "INPUT" && (type === "password" || type === "tel")) return true;
  const id = String(control.id || "");
  const name = String(control.name || "");
  const dataKey = String(control.dataset?.k || "");
  const crossBorder = String(control.dataset?.crossBorder || "");
  if (id === "agent-token-value" || id === "agent-token-setup" || id === "flow-release-relay-pair-input") {
    return true;
  }
  if (crossBorder === "code" || crossBorder === "temu-login-phone" || crossBorder === "temu-login-password") {
    return true;
  }
  if (SECRET_ATTR_RE.test(id) || SECRET_ATTR_RE.test(name) || SECRET_ATTR_RE.test(dataKey)) {
    return true;
  }
  return false;
}

function extractDirectLabelText(node) {
  if (!node) return "";
  const parts = [];
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      parts.push(child.textContent || "");
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = child.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON" || tag === "DETAILS" || tag === "SVG") {
      continue;
    }
    if (child.classList?.contains("hint")
      || child.classList?.contains("status")
      || child.classList?.contains("themes")
      || child.classList?.contains("theme-picker")
      || child.classList?.contains("path-row")
      || child.classList?.contains("row-btns")
      || child.classList?.contains("flow-release-dev-actions")
      || child.classList?.contains("badge")
      || child.classList?.contains("state")
      || child.classList?.contains("settings-state")
      || child.classList?.contains("chev")) {
      continue;
    }
    parts.push(extractDirectLabelText(child));
  }
  return normalizeWhitespace(parts.join(" "));
}

function summaryTitle(details) {
  const summary = details?.querySelector?.(":scope > summary");
  if (!summary) return "";
  const strong = summary.querySelector("strong");
  if (strong) return normalizeWhitespace(strong.textContent);
  return extractDirectLabelText(summary);
}

function summarySubtitle(details) {
  const summary = details?.querySelector?.(":scope > summary");
  if (!summary) return "";
  const small = summary.querySelector("small");
  return small ? normalizeWhitespace(small.textContent) : "";
}

function sectionTitleOf(section) {
  if (!section) return "";
  if (section.tagName === "DETAILS") return summaryTitle(section);
  const heading = section.previousElementSibling;
  if (heading && heading.classList?.contains("section-label")) {
    return extractDirectLabelText(heading);
  }
  const strong = section.querySelector(".jev-heading strong, .merchant-status-meta strong, h3, h4");
  if (strong) return normalizeWhitespace(strong.textContent);
  return normalizeWhitespace(section.getAttribute("aria-label") || "");
}

function sectionSubtitleOf(section) {
  if (!section) return "";
  if (section.tagName === "DETAILS") return summarySubtitle(section);
  const small = section.querySelector(".jev-heading small, .merchant-status-meta small");
  if (small) return normalizeWhitespace(small.textContent);
  const aria = normalizeWhitespace(section.getAttribute("aria-label") || "");
  return aria && aria !== sectionTitleOf(section) ? aria : "";
}

function readSafeLiveValues(container) {
  if (!container) return [];
  const values = [];
  const controls = container.matches?.("input, select, textarea")
    ? [container]
    : [...container.querySelectorAll("input, select, textarea")];
  for (const control of controls) {
    if (isSecretValueControl(control)) continue;
    if (control.type === "checkbox" || control.type === "radio" || control.type === "color") continue;
    if (control.tagName === "SELECT") {
      const selected = control.options?.[control.selectedIndex];
      const label = normalizeWhitespace(selected?.textContent || "");
      if (label) values.push(label);
      continue;
    }
    const raw = normalizeWhitespace(control.value || "");
    if (raw) values.push(raw);
  }
  return values;
}

function readOptionTexts(container) {
  if (!container) return [];
  const texts = [];
  for (const opt of container.querySelectorAll("select option")) {
    const t = normalizeWhitespace(opt.textContent);
    if (t) texts.push(t);
  }
  for (const theme of container.querySelectorAll(".theme-option")) {
    const t = normalizeWhitespace(theme.textContent);
    if (t) texts.push(t);
  }
  return texts;
}

function readPlaceholders(container) {
  if (!container) return [];
  const values = [];
  for (const control of container.querySelectorAll("input, textarea")) {
    if (String(control.type || "").toLowerCase() === "password") continue;
    const ph = normalizeWhitespace(control.getAttribute("placeholder") || "");
    if (ph) values.push(ph);
  }
  return values;
}

function collectSafeTextPreview(container, maxLen = 140) {
  if (!container) return "";
  if (container.id === "flow-release-relay-drawer") {
    const detail = normalizeWhitespace(container.querySelector('[data-flow-relay="detail"]')?.textContent || "");
    if (detail) return detail.length > maxLen ? `${detail.slice(0, maxLen - 1)}…` : detail;
  }
  const parts = [];
  const seen = new Set();
  for (const node of container.querySelectorAll("p.hint, small, code:not(#agent-token-value)")) {
    if (node.closest?.("#agent-token-reveal")) continue;
    const text = normalizeWhitespace(node.textContent);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
    if (parts.join(" · ").length >= maxLen) break;
  }
  const joined = parts.join(" · ");
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
}

function firstFocusable(target) {
  if (!target) return null;
  if (target.tagName === "DETAILS") {
    return target.querySelector(":scope > summary") || target;
  }
  if (target.matches?.("input, select, textarea, button, a[href], summary")) {
    return target;
  }
  return target.querySelector?.("input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], summary")
    || target;
}

function ancestorDrawerTitles(el, section) {
  const titles = [];
  for (let node = el.parentElement; node && node !== section; node = node.parentElement) {
    if (node.tagName === "DETAILS") {
      const t = summaryTitle(node);
      if (t) titles.unshift(t);
    } else if (node.tagName === "SECTION" && node.id && node !== section) {
      const h = node.querySelector(":scope > h4, :scope > .hub-outbound-head > h4");
      const t = normalizeWhitespace(h?.textContent || node.getAttribute("aria-label") || "");
      if (t) titles.unshift(t);
    }
  }
  return titles;
}

function nearestHintText(el) {
  const inside = el.querySelector?.(".hint");
  if (inside) return normalizeWhitespace(inside.textContent);
  const described = el.querySelector?.("[aria-describedby]")?.getAttribute("aria-describedby")
    || el.getAttribute?.("aria-describedby");
  if (described) {
    const doc = el.ownerDocument;
    const ref = doc?.getElementById(described);
    if (ref) return normalizeWhitespace(ref.textContent);
  }
  const next = el.nextElementSibling;
  if (next && next.classList?.contains("hint")) {
    return normalizeWhitespace(next.textContent);
  }
  return "";
}

function makeEntry({
  tab,
  title,
  subtitle = "",
  pathParts,
  description = "",
  keywords = "",
  liveValues = [],
  extraSearch = "",
  kind = "field",
  target,
  focusTarget = null,
}) {
  const cleanTitle = normalizeWhitespace(title);
  if (!cleanTitle || !target) return null;
  const cleanSubtitle = normalizeWhitespace(subtitle);
  const tabLabel = TAB_LABELS[tab] || tab;
  const path = [tabLabel, ...pathParts.filter(Boolean)].join(" › ");
  const cleanDesc = normalizeWhitespace(description);
  const cleanLive = liveValues.map(normalizeWhitespace).filter(Boolean);
  const ownCorpus = normalizeSearch([cleanTitle, cleanSubtitle, cleanDesc, keywords, ...cleanLive, extraSearch].join(" "));
  const fullCorpus = normalizeSearch([ownCorpus, path].join(" "));
  return {
    tab,
    tabLabel,
    title: cleanTitle,
    subtitle: cleanSubtitle,
    path,
    description: cleanDesc,
    liveValues: cleanLive,
    keywords: normalizeSearch(keywords),
    kind,
    target,
    focusTarget: focusTarget || firstFocusable(target),
    titleNorm: normalizeSearch(cleanTitle),
    titleCompact: compactText(cleanTitle),
    subtitleNorm: normalizeSearch(cleanSubtitle),
    subtitleCompact: compactText(cleanSubtitle),
    ownNorm: ownCorpus,
    ownCompact: compactText(ownCorpus),
    fullNorm: fullCorpus,
    fullCompact: compactText(fullCorpus),
  };
}

export function collectSettingsIndex(root) {
  if (!root) return [];
  const doc = root.ownerDocument;
  const merchantLocked = isMerchantLocked(doc);
  const entries = [];
  const seenTargets = new Set();

  const add = (entry) => {
    if (!entry || seenTargets.has(entry.target)) return;
    seenTargets.add(entry.target);
    entries.push(entry);
  };

  for (const tab of ["basic", "advanced"]) {
    const panel = root.querySelector(`#settings-${tab}`);
    if (!panel) continue;
    if (tab === "advanced" && merchantLocked) continue;

    const topSections = [...panel.children].filter((el) =>
      el.matches("section, .card, details.accordion, details.settings-group, .jev-card"));

    for (const section of topSections) {
      if (isExcludedElement(section, root, merchantLocked)) continue;
      const sectionTitle = sectionTitleOf(section);
      if (!sectionTitle) continue;
      const sectionSub = sectionSubtitleOf(section);
      const sectionAliases = SECTION_ALIASES[section.id] || "";

      // Collect safe dynamic text (e.g. configured provider cards, live gateway URL line).
      const sectionPreview = sectionSub || collectSafeTextPreview(section, 110);
      const gatewayBaseLine = section.id === "block-flow-release" && !merchantLocked
        ? normalizeWhitespace(section.querySelector('[data-flow-release="base"]')?.textContent || "")
        : "";
      add(makeEntry({
        tab,
        title: sectionTitle,
        subtitle: sectionSub,
        pathParts: [],
        description: sectionPreview,
        keywords: sectionAliases,
        liveValues: readSafeLiveValues(section).slice(0, 4),
        extraSearch: [section.getAttribute("aria-label") || "", gatewayBaseLine].filter(Boolean).join(" "),
        kind: "section",
        target: section,
        focusTarget: firstFocusable(section),
      }));

      // 1. Nested <details> drawers (e.g. #flow-release-relay-drawer, #settings-provider-manager, #jev-connection)
      for (const drawer of section.querySelectorAll("details")) {
        if (isExcludedElement(drawer, root, merchantLocked)) continue;
        const drawerTitle = summaryTitle(drawer);
        if (!drawerTitle) continue;
        const parentTrail = ancestorDrawerTitles(drawer, section);
        const drawerAliases = SECTION_ALIASES[drawer.id] || "";
        const innerSection = drawer.querySelector("[id]");
        const innerAliases = innerSection && SECTION_ALIASES[innerSection.id] ? SECTION_ALIASES[innerSection.id] : "";
        const preview = collectSafeTextPreview(drawer, 130);
        const dynamicProviderText = drawer.id === "settings-provider-manager"
          ? [...drawer.querySelectorAll("strong, .provider-name, .cookie-badge")].map((n) => normalizeWhitespace(n.textContent)).join(" ")
          : "";
        add(makeEntry({
          tab,
          title: drawerTitle,
          pathParts: [sectionTitle, ...parentTrail],
          description: preview,
          keywords: `${drawerAliases} ${innerAliases}`.trim(),
          liveValues: readSafeLiveValues(drawer).slice(0, 4),
          extraSearch: [
            dynamicProviderText,
            ...readPlaceholders(drawer),
            ...[...drawer.querySelectorAll("label, button")].map((n) => extractDirectLabelText(n)),
          ].join(" "),
          kind: "drawer",
          target: drawer,
          focusTarget: drawer.querySelector(":scope > summary") || drawer,
        }));
      }

      // 2. Named subsections (inner <section id> or <h4> groups)
      for (const sub of section.querySelectorAll("section[id]")) {
        if (isExcludedElement(sub, root, merchantLocked)) continue;
        const heading = sub.querySelector(":scope > h4, :scope > .hub-outbound-head > h4");
        const subTitle = normalizeWhitespace(heading?.textContent || sub.getAttribute("aria-label") || "");
        if (!subTitle) continue;
        const parentTrail = ancestorDrawerTitles(sub, section);
        add(makeEntry({
          tab,
          title: subTitle,
          pathParts: [sectionTitle, ...parentTrail],
          description: collectSafeTextPreview(sub, 120),
          keywords: SECTION_ALIASES[sub.id] || "",
          liveValues: readSafeLiveValues(sub).slice(0, 3),
          extraSearch: [...sub.querySelectorAll("button")].map((b) => normalizeWhitespace(b.textContent)).join(" "),
          kind: "subsection",
          target: sub,
          focusTarget: firstFocusable(sub),
        }));
      }

      for (const h4 of section.querySelectorAll("h4")) {
        if (isExcludedElement(h4, root, merchantLocked)) continue;
        const owningSub = h4.closest("section[id]");
        if (owningSub && owningSub !== section && seenTargets.has(owningSub)) {
          const ownHeading = owningSub.querySelector(":scope > h4, :scope > .hub-outbound-head > h4");
          if (ownHeading === h4) continue;
        }
        const h4Title = normalizeWhitespace(h4.textContent);
        if (!h4Title) continue;
        const parentTrail = ancestorDrawerTitles(h4, section);
        const nextHint = h4.nextElementSibling?.classList?.contains("hint")
          ? normalizeWhitespace(h4.nextElementSibling.textContent)
          : "";
        add(makeEntry({
          tab,
          title: h4Title,
          pathParts: [sectionTitle, ...parentTrail],
          description: nextHint,
          kind: "subsection",
          target: h4,
          focusTarget: firstFocusable(h4.nextElementSibling) || h4,
        }));
      }

      // 3. Individual fields, checkboxes, switches, theme color fields, confirm actions
      const fieldSelector = [
        ".field",
        "label.check",
        "label.settings-switch",
        ".theme-color-field",
        "fieldset.confirm-actions",
      ].join(",");

      for (const field of section.querySelectorAll(fieldSelector)) {
        if (isExcludedElement(field, root, merchantLocked)) continue;
        // Skip fields inside an already-indexed .field / confirm-actions (e.g. irreversible-list checkboxes)
        if (field.parentElement?.closest?.("fieldset.confirm-actions")) continue;
        if (field.parentElement?.closest?.(".field")) continue;
        // Skip dynamic provider sub-inputs inside #text-providers (covered by #settings-provider-manager)
        if (field.closest?.("#text-providers")) continue;

        let title = "";
        let description = "";
        let extraSearch = "";
        let focusTarget = firstFocusable(field);

        if (field.matches("fieldset.confirm-actions")) {
          title = normalizeWhitespace(field.querySelector("legend")?.textContent || "");
          const items = [...field.querySelectorAll("label.check")].map((l) => extractDirectLabelText(l)).filter(Boolean);
          description = items.join(" · ");
          extraSearch = `不可逆 确认 授权 ${description}`;
        } else if (field.matches(".theme-color-field")) {
          title = normalizeWhitespace(field.querySelector("label")?.textContent || "");
          description = "自定义当前主题配色";
          extraSearch = "color 配色 颜色";
          focusTarget = field.querySelector('input[type="text"], input[type="color"]') || field;
        } else {
          const explicitLabel = field.tagName === "LABEL"
            ? field
            : field.querySelector(":scope > label");
          title = explicitLabel ? extractDirectLabelText(explicitLabel) : extractDirectLabelText(field);
          if (field.matches(".settings-switch") && !title) {
            const input = field.querySelector("input");
            title = normalizeWhitespace(input?.getAttribute("aria-label") || "");
          }
          description = nearestHintText(field);
          const options = readOptionTexts(field);
          const placeholders = readPlaceholders(field);
          if (!description && options.length) {
            description = options.slice(0, 5).join(" / ");
          }
          extraSearch = [...options, ...placeholders].join(" ");
        }

        if (!title) continue;
        const parentTrail = ancestorDrawerTitles(field, section);
        const liveValues = readSafeLiveValues(field);
        const control = field.querySelector("input, select, textarea");
        const fieldAliases = [
          control?.id && SECTION_ALIASES[control.id] ? SECTION_ALIASES[control.id] : "",
          field.closest("#flow-release-dev-form") ? SECTION_ALIASES["flow-release-dev-form"] : "",
        ].filter(Boolean).join(" ");

        add(makeEntry({
          tab,
          title,
          pathParts: [sectionTitle, ...parentTrail],
          description: liveValues.length && !description ? `当前：${liveValues[0]}` : description,
          keywords: fieldAliases,
          liveValues,
          extraSearch,
          kind: "field",
          target: field,
          focusTarget,
        }));
      }

      // 4. Key standalone action buttons (outside .field)
      for (const btn of section.querySelectorAll("button[id], a[id]")) {
        if (isExcludedElement(btn, root, merchantLocked)) continue;
        if (btn.closest(".field, .theme-picker, #text-providers, #shortcut-list")) continue;
        if (SKIP_ACTION_BUTTON_IDS.has(btn.id)) continue;
        const btnTitle = normalizeWhitespace(btn.textContent);
        if (!btnTitle || btnTitle.length < 3) continue;
        const parentTrail = ancestorDrawerTitles(btn, section);
        const desc = btn.id === "btn-flow-release-quick-connect"
          ? normalizeWhitespace(section.querySelector('[data-flow-release="quick-status"]')?.textContent || "")
          : "";
        add(makeEntry({
          tab,
          title: btnTitle,
          pathParts: [sectionTitle, ...parentTrail],
          description: desc,
          keywords: btn.id === "btn-flow-release-quick-connect" ? "quick connect bot 一键连接 接单" : "",
          kind: "action",
          target: btn,
          focusTarget: btn,
        }));
      }
    }
  }

  return entries;
}

const KIND_BONUS = Object.freeze({
  drawer: 18,
  section: 14,
  subsection: 10,
  field: 6,
  action: 2,
});

export function searchSettingsEntries(entries, rawQuery, { limit = 24 } = {}) {
  const query = normalizeSearch(rawQuery);
  if (!query) return [];
  const compactQuery = compactText(query);
  const tokens = query.split(" ").filter(Boolean);
  const compactTokens = tokens.map(compactText).filter(Boolean);
  if (!tokens.length) return [];

  const ranked = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];

    // Every token must match full corpus (own fields + breadcrumb path).
    const allMatch = tokens.every((tok, idx) => {
      const cTok = compactTokens[idx];
      return entry.fullNorm.includes(tok) || (cTok && entry.fullCompact.includes(cTok));
    });
    if (!allMatch) continue;

    // Require at least one token to match the entry's OWN text so child controls
    // do not flood results merely by inheriting their parent section's path.
    const ownHitCount = tokens.reduce((acc, tok, idx) => {
      const cTok = compactTokens[idx];
      const hit = entry.ownNorm.includes(tok) || (cTok && entry.ownCompact.includes(cTok));
      return acc + (hit ? 1 : 0);
    }, 0);
    if (ownHitCount === 0) continue;

    let score = KIND_BONUS[entry.kind] || 0;

    // Whole-query boosts
    if (entry.titleNorm === query || (compactQuery && entry.titleCompact === compactQuery)) {
      score += 220;
    } else if (entry.titleNorm.startsWith(query) || (compactQuery && entry.titleCompact.startsWith(compactQuery))) {
      score += 150;
    } else if (entry.titleNorm.includes(query) || (compactQuery && entry.titleCompact.includes(compactQuery))) {
      score += 110;
    } else if (entry.subtitleNorm && (entry.subtitleNorm.includes(query) || (compactQuery && entry.subtitleCompact.includes(compactQuery)))) {
      score += 112;
    } else if (entry.ownNorm.includes(query) || (compactQuery && entry.ownCompact.includes(compactQuery))) {
      score += 65;
    }

    // Per-token scoring
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t];
      const cTok = compactTokens[t];
      if (entry.titleNorm.includes(tok) || (cTok && entry.titleCompact.includes(cTok))) {
        score += 42;
      } else if (entry.subtitleNorm && (entry.subtitleNorm.includes(tok) || (cTok && entry.subtitleCompact.includes(cTok)))) {
        score += 40;
      } else if (entry.liveValues.some((v) => normalizeSearch(v).includes(tok))) {
        score += 36;
      } else if (entry.keywords.includes(tok)) {
        score += 24;
      } else if (entry.ownNorm.includes(tok) || (cTok && entry.ownCompact.includes(cTok))) {
        score += 18;
      } else {
        score += 6;
      }
    }

    // Bonus when every token matches entry's own corpus (not just path).
    if (ownHitCount === tokens.length) score += 20;

    ranked.push({ entry, score, index: i });
  }

  ranked.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return ranked.slice(0, limit).map((item) => item.entry);
}

function appendHighlightedText(doc, parent, text, tokens) {
  const source = String(text || "");
  if (!source) return;
  const cleanTokens = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (!cleanTokens.length) {
    parent.append(doc.createTextNode(source));
    return;
  }
  const escaped = cleanTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  let lastIndex = 0;
  let match;
  while ((match = re.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parent.append(doc.createTextNode(source.slice(lastIndex, match.index)));
    }
    const mark = doc.createElement("mark");
    mark.className = "settings-search-mark";
    mark.textContent = match[0];
    parent.append(mark);
    lastIndex = match.index + match[0].length;
    if (match[0].length === 0) break;
  }
  if (lastIndex < source.length) {
    parent.append(doc.createTextNode(source.slice(lastIndex)));
  }
}

function isEditableElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function createSettingsSearch({ root, onSelect }) {
  const doc = root?.ownerDocument;
  const input = root?.querySelector("#settings-search");
  const clearBtn = root?.querySelector("#btn-settings-search-clear");
  const countBadge = root?.querySelector("#settings-search-count");
  const resultsBox = root?.querySelector("#settings-search-results");
  const scroll = root?.querySelector("#settings-scroll");

  if (!root || !doc || !input || !resultsBox) {
    return {
      clear() {},
      focus() {},
      isActive: () => false,
      refresh() {},
      search: () => [],
    };
  }

  let currentResults = [];
  let activeIndex = -1;

  function setSearching(active) {
    if (active) root.dataset.settingsSearching = "true";
    else delete root.dataset.settingsSearching;
    resultsBox.hidden = !active;
    if (clearBtn) clearBtn.hidden = !active;
    if (countBadge) countBadge.hidden = !active;
  }

  function updateActiveOption(nextIndex) {
    const buttons = [...resultsBox.querySelectorAll(".settings-search-item")];
    if (!buttons.length) {
      activeIndex = -1;
      return;
    }
    activeIndex = ((nextIndex % buttons.length) + buttons.length) % buttons.length;
    for (let i = 0; i < buttons.length; i += 1) {
      const selected = i === activeIndex;
      buttons[i].classList.toggle("is-active", selected);
      buttons[i].setAttribute("aria-selected", String(selected));
      if (selected) buttons[i].scrollIntoView?.({ block: "nearest" });
    }
  }

  function clear({ focusInput = false } = {}) {
    const wasActive = root.dataset.settingsSearching === "true" || input.value !== "";
    input.value = "";
    currentResults = [];
    activeIndex = -1;
    setSearching(false);
    resultsBox.replaceChildren();
    if (countBadge) countBadge.textContent = "";
    if (focusInput) input.focus?.();
    return wasActive;
  }

  function selectResult(entry) {
    if (!entry) return;
    clear({ focusInput: false });
    onSelect?.(entry);
  }

  function renderEmptyState(rawQuery) {
    const card = doc.createElement("div");
    card.className = "settings-search-empty";

    const title = doc.createElement("strong");
    title.textContent = `未找到与「${rawQuery}」相关的设置`;

    const hint = doc.createElement("p");
    hint.className = "hint";
    hint.textContent = "可以尝试功能名称、英文关键词（如 relay、CDP、Temu）或当前配置值。";

    const chips = doc.createElement("div");
    chips.className = "settings-search-chips";
    const suggestions = isMerchantLocked(doc) ? MERCHANT_SUGGESTIONS : DEFAULT_SUGGESTIONS;
    for (const term of suggestions) {
      const chip = doc.createElement("button");
      chip.type = "button";
      chip.className = "settings-search-chip";
      chip.dataset.searchSuggestion = term;
      chip.textContent = term;
      chip.addEventListener("click", () => {
        input.value = term;
        runSearch(term);
        input.focus?.();
      });
      chips.append(chip);
    }

    const resetBtn = doc.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "compact secondary";
    resetBtn.textContent = "清空搜索";
    resetBtn.addEventListener("click", () => clear({ focusInput: true }));

    card.append(title, hint, chips, resetBtn);
    resultsBox.replaceChildren(card);
  }

  function renderResults(rawQuery, matches) {
    const tokens = normalizeSearch(rawQuery).split(" ").filter(Boolean);
    if (countBadge) countBadge.textContent = `${matches.length} 项`;

    if (!matches.length) {
      renderEmptyState(rawQuery);
      return;
    }

    const fragment = doc.createDocumentFragment();

    const summary = doc.createElement("div");
    summary.className = "settings-search-summary";
    const summaryText = doc.createElement("span");
    summaryText.textContent = `找到 ${matches.length} 项相关设置`;
    const kbdHint = doc.createElement("span");
    kbdHint.className = "settings-search-kbd";
    kbdHint.textContent = "↑↓ 选择 · Enter 定位";
    summary.append(summaryText, kbdHint);
    fragment.append(summary);

    const list = doc.createElement("div");
    list.className = "settings-search-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "匹配的设置项");

    matches.forEach((entry, idx) => {
      const item = doc.createElement("button");
      item.type = "button";
      item.className = "settings-search-item";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(idx === 0));
      if (idx === 0) item.classList.add("is-active");
      const targetId = entry.target?.id || entry.focusTarget?.id || "";
      if (targetId) item.dataset.targetId = targetId;
      item.dataset.targetTab = entry.tab;

      const head = doc.createElement("div");
      head.className = "settings-search-item-head";

      const title = doc.createElement("span");
      title.className = "settings-search-item-title";
      appendHighlightedText(doc, title, entry.title, tokens);

      const badge = doc.createElement("span");
      badge.className = "settings-search-item-tab";
      badge.dataset.tab = entry.tab;
      badge.textContent = entry.tabLabel;

      head.append(title, badge);
      item.append(head);

      const pathEl = doc.createElement("span");
      pathEl.className = "settings-search-item-path";
      appendHighlightedText(doc, pathEl, entry.path, tokens);
      item.append(pathEl);

      const matchedLive = entry.liveValues.find((v) =>
        tokens.some((tok) => normalizeSearch(v).includes(tok)));
      const snippet = matchedLive && !entry.description.includes(matchedLive)
        ? `当前值：${matchedLive}${entry.description ? ` · ${entry.description}` : ""}`
        : entry.description;
      if (snippet) {
        const desc = doc.createElement("span");
        desc.className = "settings-search-item-desc";
        appendHighlightedText(doc, desc, snippet, tokens);
        item.append(desc);
      }

      item.addEventListener("mouseenter", () => updateActiveOption(idx));
      item.addEventListener("click", () => selectResult(entry));
      list.append(item);
    });

    fragment.append(list);
    resultsBox.replaceChildren(fragment);
    activeIndex = 0;
  }

  function runSearch(rawQuery) {
    const trimmed = String(rawQuery || "").trim();
    if (!trimmed) {
      currentResults = [];
      activeIndex = -1;
      setSearching(false);
      resultsBox.replaceChildren();
      if (countBadge) countBadge.textContent = "";
      return [];
    }
    const index = collectSettingsIndex(root);
    currentResults = searchSettingsEntries(index, trimmed);
    setSearching(true);
    renderResults(trimmed, currentResults);
    if (scroll) scroll.scrollTop = 0;
    return currentResults;
  }

  input.addEventListener("input", () => {
    runSearch(input.value);
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      if (!currentResults.length) return;
      event.preventDefault();
      updateActiveOption(activeIndex + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      if (!currentResults.length) return;
      event.preventDefault();
      updateActiveOption(activeIndex - 1);
      return;
    }
    if (event.key === "Enter") {
      if (!currentResults.length) return;
      event.preventDefault();
      const chosen = currentResults[activeIndex >= 0 ? activeIndex : 0];
      selectResult(chosen);
      return;
    }
    if (event.key === "Escape") {
      if (input.value || root.dataset.settingsSearching === "true") {
        event.preventDefault();
        event.stopPropagation();
        clear({ focusInput: true });
      }
    }
  });

  clearBtn?.addEventListener("click", () => {
    clear({ focusInput: true });
  });

  // Pressing `/` while settings view is active focuses the search box.
  const onDocKeydown = (event) => {
    if (!root.isConnected) return;
    if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
    if (root.classList?.contains("hidden")) return;
    if (isEditableElement(doc.activeElement)) return;
    event.preventDefault();
    input.focus?.();
    input.select?.();
  };
  doc.addEventListener("keydown", onDocKeydown);

  return {
    clear,
    destroy() {
      doc.removeEventListener("keydown", onDocKeydown);
    },
    focus() {
      input.focus?.();
      input.select?.();
    },
    isActive: () => root.dataset.settingsSearching === "true",
    refresh() {
      if (input.value.trim()) runSearch(input.value);
    },
    search(query) {
      input.value = String(query || "");
      return runSearch(input.value);
    },
  };
}
