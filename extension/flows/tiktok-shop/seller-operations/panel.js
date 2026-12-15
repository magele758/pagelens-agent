import {
  canReadTiktokSellerData, readTiktokSellerData, tiktokSellerCsv,
} from "./runtime.js";
import {
  isAllowedTiktokSellerOrigin, resolveTiktokSourceHref, TIKTOK_SELLER_OPERATIONS,
} from "./routes.js";
import { openTiktokWorkflowTab } from "./workflow-tab.js";
import { requireHostUrl } from "../../../lib/optional-permissions.js";

const STYLE_ID = "tiktok-operations-style";
const STYLE_PATH = "flows/tiktok-shop/seller-operations/panel.css";

function element(tag, value = "", className = "") {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function button(value, className = "tiktok-operations-button") {
  const node = element("button", value, className);
  node.type = "button";
  return node;
}

function iconButton({ id, action, label, icon }) {
  const node = button("", "icon-btn");
  node.id = id;
  node.dataset.action = action;
  node.setAttribute("aria-label", label);
  node.title = label;
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(namespace, "use");
  use.setAttribute("href", `#${icon}`);
  svg.append(use);
  node.append(svg);
  return node;
}

function stylesheetHref() {
  const getURL = globalThis.chrome?.runtime?.getURL;
  if (typeof getURL === "function") {
    return getURL.call(globalThis.chrome.runtime, STYLE_PATH);
  }
  return new URL("./panel.css", import.meta.url).href;
}

function panelMarkup() {
  if (!document.getElementById(STYLE_ID)) {
    const css = element("link");
    css.id = STYLE_ID;
    css.rel = "stylesheet";
    css.href = stylesheetHref();
    (document.head || document.documentElement).append(css);
  }

  const dialog = element("dialog", "", "tiktok-operations-dialog");
  dialog.id = "tiktok-operations-dialog";
  dialog.setAttribute("aria-labelledby", "tiktok-operations-title");

  const heading = element("header", "", "tiktok-operations-heading");
  const title = element("h2");
  title.id = "tiktok-operations-title";
  const back = iconButton({
    id: "tiktok-operations-back",
    action: "back",
    label: "返回工作流",
    icon: "i-back",
  });
  const close = iconButton({
    id: "tiktok-operations-close",
    action: "close",
    label: "关闭",
    icon: "i-close",
  });
  heading.append(back, title, close);

  const sources = element("nav", "", "tiktok-operations-sources");
  sources.setAttribute("aria-label", "数据来源");
  const allPages = element("input");
  allPages.type = "checkbox";
  const pagination = element("label", "", "tiktok-operations-pagination");
  pagination.append(allPages, document.createTextNode("读取多页（最多 25 页）"));
  const status = element("p", "", "tiktok-operations-status");
  status.setAttribute("role", "status");
  const preview = element("div", "", "tiktok-operations-preview");

  const actions = element("footer", "", "tiktok-operations-actions");
  const stop = button("停止读取");
  stop.dataset.action = "stop";
  const json = button("下载 JSON");
  json.dataset.action = "download-json";
  const csv = button("下载 CSV");
  csv.dataset.action = "download-csv";
  const load = button("重新读取", "tiktok-operations-button is-primary");
  load.dataset.action = "reload";
  actions.append(stop, json, csv, load);

  const body = element("div", "", "tiktok-operations-body");
  body.append(sources, preview, status, pagination, actions);
  dialog.append(heading, body);
  document.body.append(dialog);
  return { dialog, title, back, close, sources, allPages, pagination, status, preview, load, stop, json, csv };
}

function normalizePath(pathname) {
  return String(pathname || "").replace(/\/+$/u, "");
}

function matchesSource(source, value, links = []) {
  if (!source || !value || !isAllowedTiktokSellerOrigin(value)) return false;
  let expected;
  let actual;
  try {
    expected = new URL(source.href);
    actual = new URL(value);
  } catch {
    return false;
  }
  const expectedPath = normalizePath(expected.pathname);
  const actualPath = normalizePath(actual.pathname);
  if (actualPath === expectedPath) return true;
  if (!actualPath.startsWith(expectedPath + "/")) return false;
  return !links.some(link => link !== source && normalizePath(new URL(link.href).pathname) === actualPath);
}

function shopLabel(shop) {
  const name = shop?.name ? String(shop.name).trim() : "";
  const region = shop?.region ? String(shop.region).trim() : "";
  if (name && region) return `${name}(${region})`;
  return name || region;
}

function showReport(report, target) {
  const records = Array.isArray(report.records) ? report.records : [];
  const filters = Array.isArray(report.filters) ? report.filters : [];
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  const stats = report.stats && typeof report.stats === "object" ? report.stats : {};
  const overview = Array.isArray(report.overview) ? report.overview : [];
  const summary = [
    report.title,
    shopLabel(report.shop),
    records.length + " 条记录",
    (report.pages ?? 0) + " 页",
    report.total != null && "总数 " + report.total,
    report.hasMore && "尚有后续页",
  ].filter(Boolean);
  const fragments = [
    element("strong", summary.join(" · ")),
    ...(filters.length ? [element("p", "当前筛选：" + filters.join("、"))] : []),
    ...(report.emptyMessage ? [element("p", report.emptyMessage)] : []),
    ...warnings.map(warning => element("p", warning)),
  ];
  const rows = records
    .map(({ fields }) => Object.fromEntries(Object.entries(fields || {}).filter(([, value]) => value)))
    .filter(row => Object.keys(row).length > 0)
    .slice(0, 5);
  const content = rows.length ? rows : Object.keys(stats).length ? stats : overview.slice(0, 12);
  if (Array.isArray(content) ? content.length : Object.keys(content).length) {
    const detail = element("details");
    const label = element("summary", rows.length ? "查看前 " + rows.length + " 条记录" : "查看页面指标");
    detail.append(label, element("pre", JSON.stringify(content, null, 2)));
    fragments.push(detail);
  }
  target.replaceChildren(...fragments);
}

export function bindTiktokSellerOperationsPanel({ getTargetTab, isAgentBusy, downloadText, onBack } = {}) {
  let panel;
  let modeId;
  let mode;
  let active;
  let preferredSource;
  let report;
  let inProgress;

  function status(message, failed = false) {
    panel.status.textContent = message || "";
    panel.status.toggleAttribute("data-error", failed);
  }

  function cancelPending() {
    const pending = inProgress;
    inProgress = undefined;
    pending?.abort();
  }

  function present() {
    panel.load.hidden = Boolean(inProgress);
    panel.stop.hidden = !inProgress;
    panel.allPages.disabled = Boolean(inProgress);
    panel.preview.hidden = !report;
    panel.json.hidden = !report;
    panel.csv.hidden = !report;
    const links = mode?.links || [];
    const currentSource = preferredSource || links.find(item => matchesSource(item, active?.url, links)) || links[0];
    for (const [index, source] of [...panel.sources.children].entries()) {
      source.disabled = Boolean(inProgress);
      source.setAttribute("aria-pressed", String(links[index] === currentSource));
    }
  }

  async function run(message, action) {
    if (inProgress && !inProgress.signal.aborted) return;
    if (isAgentBusy?.()) {
      status("当前聊天正在使用网页，请等操作结束后重试。", true);
      return;
    }
    const controller = new AbortController();
    inProgress = controller;
    status(message);
    present();
    try {
      await action(controller.signal);
    } catch (error) {
      if (inProgress === controller && panel.dialog.open) {
        status(
          controller.signal.aborted ? "已停止。" : error?.message || "TikTok Shop 操作失败。",
          !controller.signal.aborted,
        );
      }
    } finally {
      if (inProgress === controller) {
        inProgress = undefined;
        present();
      }
    }
  }

  function read(source = preferredSource) {
    return run("正在打开 TikTok Shop 页面…", async signal => {
      const { kind, links = [] } = mode;
      const rawHref = source?.href || mode.href;
      preferredSource = source;
      report = undefined;
      panel.preview.replaceChildren();
      present();
      // Chrome requires any new host grant to start while the workflow click is active.
      const initialHref = resolveTiktokSourceHref(rawHref, active?.url);
      if (globalThis.navigator?.userActivation?.isActive) {
        const denied = await requireHostUrl(initialHref, { userGesture: true, force: true });
        if (denied) throw new Error(denied);
      }
      signal.throwIfAborted();
      const tab = await getTargetTab?.();
      signal.throwIfAborted();
      const href = resolveTiktokSourceHref(rawHref, tab?.url);
      const accepts = url =>
        canReadTiktokSellerData(url, kind) && (!source || matchesSource(source, url, links));
      active = await openTiktokWorkflowTab({ tab, href, accepts, signal });
      signal.throwIfAborted();
      status("正在读取 TikTok Shop 页面…");
      present();
      report = await readTiktokSellerData({
        tab: active,
        kind,
        allPages: panel.allPages.checked,
        opened: active.id !== tab?.id,
        signal,
        onProgress: ({ pages, count }) => {
          if (!signal.aborted) status("已读取 " + pages + " 页 · " + count + " 条");
        },
      });
      signal.throwIfAborted();
      showReport(report, panel.preview);
      const hasData = Boolean(
        report.records?.length || report.overview?.length || Object.keys(report.stats || {}).length,
      );
      status(hasData ? "" : "已核对当前页。");
    });
  }

  function configureMode(id) {
    modeId = id;
    mode = TIKTOK_SELLER_OPERATIONS[id];
    active = undefined;
    preferredSource = undefined;
    report = undefined;
    panel.title.textContent = mode.title;
    panel.allPages.checked = false;
    panel.preview.replaceChildren();
    const sources = mode.links || [];
    panel.sources.replaceChildren(...sources.map(source => {
      const target = button(source.label, "tiktok-operations-source");
      target.addEventListener("click", () => void read(source));
      return target;
    }));
    panel.sources.hidden = !sources.length;
    status("");
    present();
  }

  function connect() {
    panel = panelMarkup();
    const { dialog, back, close, stop, load, json, csv } = panel;
    const dismiss = () => {
      cancelPending();
      if (dialog.open) dialog.close();
    };
    close.addEventListener("click", dismiss);
    back.addEventListener("click", () => {
      dismiss();
      onBack?.();
    });
    stop.addEventListener("click", () => inProgress?.abort());
    dialog.addEventListener("cancel", cancelPending);
    dialog.addEventListener("close", cancelPending);
    load.addEventListener("click", () => void read());
    json.addEventListener("click", () => {
      if (!report) return;
      const kind = report.kind || mode.kind;
      downloadText?.(`tiktok-shop-${kind}.json`, JSON.stringify(report, null, 2) + "\n", "application/json");
    });
    csv.addEventListener("click", () => {
      if (!report) return;
      const kind = report.kind || mode.kind;
      downloadText?.(`tiktok-shop-${kind}.csv`, tiktokSellerCsv(report), "text/csv");
    });
  }

  return async function openTiktokSellerOperations({ mode: id } = {}) {
    if (!Object.hasOwn(TIKTOK_SELLER_OPERATIONS, id)) return false;
    if (!panel) connect();
    if (panel.dialog.open) {
      if (modeId === id) return true;
      cancelPending();
      configureMode(id);
      void read();
      return true;
    }
    cancelPending();
    configureMode(id);
    panel.dialog.showModal();
    void read();
    return true;
  };
}
