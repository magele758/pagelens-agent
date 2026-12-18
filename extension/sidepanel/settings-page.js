import { isImageGenerationOnlyModel } from "../lib/model-capabilities.js";
import { enabledModelOptions, enabledMultimodalOptions, hasCustomMultimodal } from "../lib/text-providers.js";
import { isCookieProxyModel } from "../lib/cookie-proxy.js";
import { isModelReady } from "../lib/storage.js";
import { normalizeJevSettings, isJevConfigured, testJevConnection } from "../lib/jev.js";
import { createSettingsSearch } from "./settings-search.js";

const CUSTOM_MULTIMODAL_VALUE = "__custom__";

const SETTINGS_DISCLOSURE_PREFIX = "pagelens.settingsDisclosure.";

function rememberDisclosures(root) {
  for (const node of root.querySelectorAll("details.accordion, details.settings-group")) {
    if (!node.id) continue;
    const key = SETTINGS_DISCLOSURE_PREFIX + node.id;
    let stored = null;
    try { stored = localStorage.getItem(key); } catch { stored = null; }
    if (stored === "open") node.open = true;
    else if (stored === "collapsed") node.open = false;
    node.addEventListener("toggle", () => {
      try { localStorage.setItem(key, node.open ? "open" : "collapsed"); } catch { /* 存储不可用时仍可展开 */ }
    });
  }
}

// Catalog choices and the follow-text switch persist on change. Only an edited
// standalone vision connection belongs in an explicit settings form save.
export function settingsFormPatch(settings, customMultimodalDraft) {
  const { enabled, baseUrl, publicKey, secretKey, environment } = settings.langfuse || {};
  return {
    skillsEnabled: settings.skillsEnabled,
    dailyNotesFolder: settings.dailyNotesFolder,
    langfuse: { enabled, baseUrl, publicKey, secretKey, environment },
    shortcuts: settings.shortcuts,
    answerLanguage: settings.answerLanguage,
    uiFont: settings.uiFont,
    ...customMultimodalDraft,
    jev: settings.jev,
    nativeShell: settings.nativeShell,
    cdpInput: settings.cdpInput,
    agentBridgeEnabled: settings.agentBridgeEnabled,
    agentInboxEnabled: settings.agentInboxEnabled,
    hitlMode: settings.hitlMode,
    irreversibleActions: settings.irreversibleActions,
  };
}

/** Grouping is presentational: never recreate forms when switching tabs. */
export function createSettingsPage({ root, getSettings, onModelChange, onMultimodalChange }) {
  const find = (id) => root.querySelector(`#${id}`);
  const tabs = [...root.querySelectorAll("[data-settings-tab]")];
  const scroll = find("settings-scroll");
  const providerManager = find("settings-provider-manager");
  const positions = { basic: 0, advanced: 0 };
  let active = "basic";
  let modelPreviouslyAvailable;
  let customMultimodal = false;
  let activeHitNode = null;
  let activeHitTimer = null;
  const setText = (id, text) => {
    const el = find(id);
    if (el) el.textContent = text;
  };

  function clearHitHighlight() {
    if (activeHitTimer) {
      clearTimeout(activeHitTimer);
      activeHitTimer = null;
    }
    if (activeHitNode) {
      activeHitNode.classList.remove("settings-search-hit");
      activeHitNode = null;
    }
  }

  function flashHighlight(node) {
    clearHitHighlight();
    if (!node?.classList) return;
    activeHitNode = node;
    node.classList.add("settings-search-hit");
    activeHitTimer = setTimeout(() => {
      if (activeHitNode === node) {
        node.classList.remove("settings-search-hit");
        activeHitNode = null;
      }
      activeHitTimer = null;
    }, 1800);
  }

  const searchController = createSettingsSearch({
    root,
    onSelect(entry) {
      revealElement(entry.target, {
        block: entry.target?.tagName === "DETAILS" ? "start" : "center",
        highlight: true,
        focusTarget: entry.focusTarget,
      });
    },
  });

  function showTab(name, focus = false) {
    if (!["basic", "advanced"].includes(name)) return;
    if (searchController.isActive()) searchController.clear({ focusInput: false });
    positions[active] = scroll.scrollTop;
    active = name;
    for (const tab of tabs) {
      const selected = tab.dataset.settingsTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      find(tab.getAttribute("aria-controls")).hidden = !selected;
      if (selected && focus) tab.focus();
    }
    scroll.scrollTop = positions[name];
  }

  function revealElement(target, { block = "nearest", highlight = false, focusTarget = null } = {}) {
    if (!target) return;
    if (searchController.isActive()) searchController.clear({ focusInput: false });
    const panel = target.closest('[role="tabpanel"]');
    if (panel) showTab(panel.id === "settings-basic" ? "basic" : "advanced");
    for (let node = target; node && node !== root; node = node.parentElement) {
      if (node.tagName === "DETAILS") node.open = true;
    }
    target.scrollIntoView?.({ block });
    if (highlight) flashHighlight(target);
    if (focusTarget && typeof focusTarget.focus === "function" && !focusTarget.disabled) {
      focusTarget.focus();
    }
  }

  function reveal(id) {
    revealElement(find(id), { block: "nearest" });
  }

  function openModelSettings(opts = {}) {
    if (opts?.isMerchantLocked === true) {
      reveal("block-merchant-status");
      find("merchant-open-workbench")?.focus?.();
      return;
    }
    reveal("block-text");
    const settings = getSettings();
    const options = enabledModelOptions(settings?.textProviders);
    if (providerManager && (!isModelReady(settings?.text) || !options.length)) {
      providerManager.open = true;
    }
    const textSelect = find("settings-text-model");
    const focusTarget = options.length && textSelect && !textSelect.disabled
      ? textSelect
      : find("btn-toggle-provider-manager");
    focusTarget?.focus?.();
  }

  function refreshSummary() {
    const settings = getSettings();
    setText("settings-model-state", isModelReady(settings.text) ? "已配置" : "待配置");
    setText("settings-state-parameters", Number(settings.text?.summaryInputTokens) === 200000 ? "默认" : "自定义");
    setText("settings-state-skills", settings.skillsEnabled ? "已启用" : "未启用");
    setText("settings-state-native", settings.nativeShell === false ? "命令已关闭" : ({ strict: "严格", balanced: "智能审查", autonomous: "全自动" }[settings.hitlMode] || "智能审查"));
    setText("settings-state-trace", settings.langfuse?.enabled ? "已启用" : "未启用");
    setText("settings-state-colors", Object.keys(settings.uiThemeColors?.[settings.uiTheme] || {}).length ? "自定义" : "默认");
    setText("settings-state-shortcuts", `${settings.shortcuts?.length || 0} 条`);
    setText("jev-toggle-label", settings.jev?.enabled ? "已开启" : "已关闭");
    setText("settings-state-jev", isJevConfigured(settings.jev) ? "已填写" : "待配置");
  }

  function refreshModels() {
    const settings = getSettings();
    const select = find("settings-text-model");
    const options = enabledModelOptions(settings.textProviders);
    select.replaceChildren();
    if (!options.length) select.append(new Option("请先添加服务商和模型", ""));
    for (const option of options) {
      select.append(new Option(`${option.providerName} · ${option.modelId}`, `${option.providerId}::${option.modelId}`));
    }
    select.disabled = !options.length;
    if (settings.textRef) select.value = `${settings.textRef.providerId}::${settings.textRef.modelId}`;
    if (!options.length && modelPreviouslyAvailable !== false) providerManager.open = true;
    modelPreviouslyAvailable = options.length > 0;

    const activeProvider = (settings.textRef && settings.textProviders?.find((p) => p.id === settings.textRef.providerId))
      || settings.textProviders?.[0];
    if (find("settings-provider-name")) {
      find("settings-provider-name").textContent = activeProvider?.name || "尚未添加服务商";
    }
    if (find("settings-provider-type")) {
      find("settings-provider-type").textContent = isModelReady(settings.text)
        ? (isCookieProxyModel(activeProvider)
          ? (activeProvider.preset === "ai-agent-node" ? "ai-agent-node · Cookie 代理" : "Cookie 代理转发")
          : activeProvider?.preset === "custom" ? "OpenAI 兼容服务" : (activeProvider?.name ? `${activeProvider.name} · 服务` : "OpenAI 兼容服务"))
        : "尚未配置模型服务";
    }

    const mmSelect = find("settings-mm-model");
    const mmField = find("mm-model-field");
    const mmFields = find("mm-fields");
    if (mmSelect) {
      const visionOptions = enabledMultimodalOptions(settings.textProviders);
      const ref = settings.multimodalRef;
      const invalidModel = isImageGenerationOnlyModel(ref?.modelId || settings.multimodal?.model);
      const refKey = ref?.providerId && ref?.modelId ? `${ref.providerId}::${ref.modelId}` : "";
      const hasRefOption = Boolean(refKey && visionOptions.some((o) => `${o.providerId}::${o.modelId}` === refKey));
      if (hasRefOption) customMultimodal = false;
      const showCustom = customMultimodal || (!hasRefOption && !invalidModel && hasCustomMultimodal(settings.multimodal));
      mmSelect.replaceChildren();
      if (!hasRefOption && !showCustom) {
        let hint = visionOptions.length ? "请选择已配置的模型" : "请先添加支持图片理解的模型";
        if (invalidModel) hint = "原模型仅支持生图，请重选图片理解模型";
        const placeholder = new Option(hint, "");
        placeholder.disabled = true;
        mmSelect.append(placeholder);
      }
      for (const option of visionOptions) {
        mmSelect.append(new Option(`${option.providerName} · ${option.modelId}`, `${option.providerId}::${option.modelId}`));
      }
      mmSelect.append(new Option("独立连接配置（手动填写）", CUSTOM_MULTIMODAL_VALUE));
      if (hasRefOption) mmSelect.value = refKey;
      else if (showCustom) mmSelect.value = CUSTOM_MULTIMODAL_VALUE;
      else mmSelect.value = "";
      const sameAsText = Boolean(settings.multimodalSameAsText);
      if (mmField) mmField.hidden = sameAsText;
      if (mmFields) mmFields.hidden = sameAsText || mmSelect.value !== CUSTOM_MULTIMODAL_VALUE;
    }

    refreshSummary();
  }

  function render() {
    const settings = getSettings();
    customMultimodal = !settings.multimodalRef && !isImageGenerationOnlyModel(settings.multimodal?.model) && hasCustomMultimodal(settings.multimodal);
    const jev = normalizeJevSettings(settings.jev);
    if (find("jev-enabled")) find("jev-enabled").checked = jev.enabled;
    if (find("jev-model")) find("jev-model").value = jev.model;
    if (find("jev-api-key")) find("jev-api-key").value = jev.apiKey;
    if (find("jev-url")) find("jev-url").value = jev.baseUrl;
    const summaryInput = root.querySelector('[data-k="text.summaryInputTokens"]');
    if (summaryInput) summaryInput.value = settings.text?.summaryInputTokens || 200000;
    refreshModels();
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => showTab(tab.dataset.settingsTab));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      showTab(event.key === "Home" ? "basic" : event.key === "End" ? "advanced" : active === "basic" ? "advanced" : "basic", true);
    });
  }
  root.querySelectorAll("[data-settings-link]").forEach(button => {
    button.addEventListener("click", () => reveal(button.dataset.settingsLink));
  });
  find("settings-text-model").addEventListener("change", (event) => onModelChange(event.target.value));
  find("settings-mm-model")?.addEventListener("change", (event) => {
    customMultimodal = event.target.value === CUSTOM_MULTIMODAL_VALUE;
    onMultimodalChange?.(event.target.value);
  });

  function writeJev() {
    const jevEnabled = find("jev-enabled");
    const jevModel = find("jev-model");
    const jevApiKey = find("jev-api-key");
    const jevUrl = find("jev-url");
    if (!jevEnabled || !jevModel || !jevApiKey || !jevUrl) return;
    const settings = getSettings();
    settings.jev = {
      ...normalizeJevSettings(settings.jev),
      enabled: jevEnabled.checked,
      model: jevModel.value.trim(),
      apiKey: jevApiKey.value.trim(),
      baseUrl: jevUrl.value.trim(),
    };
    setText("jev-test-status", "");
    refreshSummary();
  }
  find("jev-enabled")?.addEventListener("change", () => {
    writeJev();
    const connection = find("jev-connection");
    if (find("jev-enabled")?.checked && connection) connection.open = true;
  });
  for (const id of ["jev-model", "jev-api-key", "jev-url"]) find(id)?.addEventListener("input", writeJev);
  find("btn-jev-test")?.addEventListener("click", async () => {
    writeJev();
    const config = { ...getSettings().jev };
    const button = find("btn-jev-test");
    const status = find("jev-test-status");
    if (!button || !status) return;
    button.disabled = true;
    status.textContent = "正在检查连接…";
    status.className = "status";
    try {
      const result = await testJevConnection(config);
      if (JSON.stringify(config) !== JSON.stringify(getSettings().jev)) {
        status.textContent = "配置已更改，请重新检查连接。";
      } else {
        status.textContent = `连接可用 · ${result.ms}ms（循环待接入）`;
        status.className = "status ok";
      }
    } catch (error) {
      status.textContent = error.message;
      status.className = "status bad";
    } finally { button.disabled = false; }
  });
  root.addEventListener("input", (event) => {
    const target = event.target;
    if (target?.id === "settings-search") return;
    const relayField = target?.closest?.("#flow-release-relay")
      && target.matches?.("input, select, textarea");
    if (!relayField && !target.matches("[data-theme-color], #mx-approval-enabled")) {
      setText("save-status", "有未保存的更改");
      const saveStatus = find("save-status");
      if (saveStatus) saveStatus.className = "status";
    }
    queueMicrotask(refreshSummary);
  });
  root.addEventListener("change", () => queueMicrotask(refreshSummary));
  root.addEventListener("click", (event) => {
    if (event.target.closest('[data-ui-theme],#btn-theme-reset,#btn-add-shortcut,[data-del]')) queueMicrotask(refreshSummary);
  });
  rememberDisclosures(root);
  render();
  return {
    render,
    refreshModels,
    refreshSummary,
    showTab,
    reveal,
    openModelSettings,
    clearSearch: (opts) => searchController.clear(opts),
    focusSearch: () => searchController.focus(),
    searchSettings: (query) => searchController.search(query),
  };
}
