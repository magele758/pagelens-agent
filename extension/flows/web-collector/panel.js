import { runWebPageCollector } from "./runtime.js";

const MODES = [
  ["text", "正文"],
  ["links", "链接"],
  ["table", "表格"],
  ["selectors", "选择器"],
];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function mountPanel({ onBack, run }) {
  const style = element("style");
  style.textContent = `
    #web-collector-dialog { width: min(560px, calc(100vw - 24px)); max-height: calc(100vh - 24px); border: 0; padding: 0; color: CanvasText; background: Canvas; }
    #web-collector-dialog::backdrop { background: rgb(0 0 0 / 35%); }
    .web-collector-heading { display: flex; align-items: center; gap: 8px; margin: 0; padding: 12px 16px; }
    .web-collector-heading h2 { flex: 1; margin: 0; font-size: 16px; }
    .web-collector-body { display: grid; gap: 12px; padding: 0 16px 16px; }
    .web-collector-field { display: grid; gap: 4px; font-size: 13px; }
    .web-collector-field input, .web-collector-field select, .web-collector-field textarea { font: inherit; padding: 8px; border: 1px solid ButtonBorder; border-radius: 8px; }
    .web-collector-actions { display: flex; gap: 8px; }
    #web-collector-result { margin: 0; min-height: 96px; max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-word; padding: 8px; border-radius: 8px; background: color-mix(in srgb, CanvasText 6%, Canvas); font-size: 12px; }
  `;
  document.head.append(style);

  const dialog = element("dialog");
  dialog.id = "web-collector-dialog";
  dialog.setAttribute("aria-labelledby", "web-collector-title");
  const heading = element("header", "", "web-collector-heading");
  const back = element("button", "返回");
  back.id = "web-collector-back";
  back.type = "button";
  back.setAttribute("aria-label", "返回工作流");
  const title = element("h2", "网页自动化采集");
  title.id = "web-collector-title";
  const close = element("button", "关闭");
  close.id = "web-collector-close";
  close.type = "button";
  close.setAttribute("aria-label", "关闭网页采集");
  heading.append(back, title, close);

  const body = element("div", "", "web-collector-body");
  const urlField = element("label", "", "web-collector-field");
  urlField.append(document.createTextNode("目标网址"));
  const urlInput = element("input");
  urlInput.id = "web-collector-url";
  urlInput.type = "url";
  urlInput.placeholder = "https://example.com/article";
  urlInput.setAttribute("aria-label", "目标网址");
  urlInput.autocomplete = "off";
  urlField.append(urlInput);

  const modeField = element("label", "", "web-collector-field");
  modeField.append(document.createTextNode("提取方式"));
  const mode = element("select");
  mode.id = "web-collector-mode";
  mode.setAttribute("aria-label", "提取方式");
  for (const [value, label] of MODES) {
    const option = element("option", label);
    option.value = value;
    mode.append(option);
  }
  modeField.append(mode);

  const selectorField = element("label", "", "web-collector-field");
  selectorField.append(document.createTextNode("选择器 JSON（可选）"));
  const selectors = element("textarea");
  selectors.id = "web-collector-selectors";
  selectors.rows = 4;
  selectors.placeholder = '{"title":"h1","price":".price"}';
  selectors.setAttribute("aria-label", "选择器 JSON");
  selectorField.append(selectors);

  const actions = element("div", "", "web-collector-actions");
  const runButton = element("button", "开始采集");
  runButton.id = "web-collector-run";
  runButton.type = "button";
  actions.append(runButton);
  const status = element("p", "", "web-collector-status");
  status.id = "web-collector-status";
  status.setAttribute("role", "status");
  const preview = element("pre", "", "web-collector-result");
  preview.id = "web-collector-result";
  preview.setAttribute("aria-label", "采集结果");
  body.append(urlField, modeField, selectorField, actions, status, preview);
  dialog.append(heading, body);
  document.body.append(dialog);

  const closeDialog = () => {
    dialog.close();
  };
  back.addEventListener("click", () => {
    closeDialog();
    onBack?.();
  });
  close.addEventListener("click", closeDialog);
  runButton.addEventListener("click", () => {
    void (async () => {
      const rawSelectors = selectors.value.trim();
      let parsedSelectors;
      if (rawSelectors) {
        try {
          parsedSelectors = JSON.parse(rawSelectors);
        } catch {
          status.textContent = "选择器 JSON 无法解析。";
          preview.textContent = "";
          return;
        }
      }
      runButton.disabled = true;
      status.textContent = "正在采集…";
      preview.textContent = "";
      try {
        const result = await run({
          url: urlInput.value.trim(),
          extractMode: mode.value,
          ...(parsedSelectors == null ? {} : { selectors: parsedSelectors }),
        }, { headless: false });
        preview.textContent = JSON.stringify(result, null, 2);
        status.textContent = result?.ok === false ? (result.error || "采集失败。") : "采集完成。";
      } catch (error) {
        const message = error?.message || "采集失败。";
        status.textContent = message;
        preview.textContent = JSON.stringify({ ok: false, error: message }, null, 2);
      } finally {
        runButton.disabled = false;
      }
    })();
  });

  return { dialog };
}

export function bindWebPageCollector({
  onBack,
  run = (params, opts) => runWebPageCollector(params, opts),
} = {}) {
  let ui = null;
  return async function openWebPageCollector() {
    if (typeof document === "undefined") throw new Error("网页采集面板只能在侧栏中打开。");
    ui ??= mountPanel({ onBack, run });
    if (!ui.dialog.open) ui.dialog.showModal();
    return true;
  };
}
