import { dailySectionName } from "../../flows/daily-operations/catalog.js";
import { dailyProgressSnapshot } from "../../flows/daily-operations/progress.js";
import { attentionItems, briefText, reportCoverage } from "../../flows/daily-operations/attention.js";

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function button(label, action, className) {
  const node = element("button", label, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function weekChart(item) {
  const points = item.trend;
  const chart = element("figure", null, "daily-week");
  chart.append(element("figcaption", `${item.platform} · ${item.label} · 近七日`));
  const plot = element("div", null, "daily-chart");
  const max = Math.max(1, ...points.map(([, count]) => count || 0));
  for (const [day, count] of points) {
    const point = element("div");
    point.title = `${day} · ${count ?? "未采集"}`;
    const track = element("span", null, "daily-chart-track");
    const bar = element("span", null, "daily-chart-bar");
    bar.style.height = count ? `${100 * count / max}%` : "0";
    track.append(bar);
    point.append(element("b", count ?? "—"), track, element("small", day.slice(5)));
    plot.append(point);
  }
  chart.append(plot);
  return chart;
}

export function renderDailyPlatformProgress(container, snapshot) {
  container.replaceChildren();
  container.hidden = !snapshot?.platforms;
  if (container.hidden) return;
  for (const [key, label] of [["fangguo", "方果"], ["temu", "Temu"]]) {
    const group = snapshot.platforms[key];
    if (!group?.total) continue;
    const row = element("div", null, "daily-source-progress");
    const header = element("div", null, "daily-progress-status");
    header.append(element("strong", label), element("small", `${group.done}/${group.total} 项`));
    const bar = element("progress");
    bar.max = group.total;
    bar.value = group.done;
    bar.setAttribute("aria-label", label + "采集进度");
    const notes = [];
    for (const item of group.active) {
      notes.push(item.waitingLogin ? "等待方果登录" : (item.opening ? "正在打开 " : "正在查看 ") + dailySectionName(item.id, item.section));
    }
    if (group.read) notes.push(`已核对 ${group.read} 项`);
    if (group.skipped) notes.push(`跳过 ${group.skipped} 项`);
    if (group.failed) notes.push(`${group.failed} 项未完整读取`);
    row.append(header, bar, element("small", notes.join(" · ") || (snapshot.running ? "等待采集" : "未采集")));
    container.append(row);
  }
}

export function renderDailyReport(article, state, { onOpen } = {}) {
  const header = element("header", null, "daily-report-header");
  const date = new Date(state.finishedAt || state.startedAt);
  header.append(element("h3", "经营日报"), element("time", date.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }), "daily-report-state"));
  const body = element("div", null, "daily-report-body");
  article.replaceChildren(header, body);
  if (state.running) {
    const { done = 0, total = 1, current, active = [] } = state.progress || {};
    const progress = element("progress");
    progress.max = total;
    progress.value = done;
    progress.setAttribute("aria-label", "采集进度");
    const text = state.phase === "report" ? "正在生成经营简报" : active.length > 1 ? `${active.length} 个窗口并行采集` :
      current ? `正在查看 ${dailySectionName(current.id, current.section)}` : "正在准备采集";
    const status = element("div", null, "daily-progress-status");
    status.setAttribute("role", "status");
    status.append(element("span", text), element("small", `${done}/${total} 项`));
    body.append(progress, status);
    const platforms = element("div", null, "daily-source-lanes");
    renderDailyPlatformProgress(platforms, dailyProgressSnapshot(state));
    body.append(platforms);
    return;
  }

  const items = attentionItems(state);
  const coverage = reportCoverage(state);
  if (!items.length) body.append(element("p", briefText(state, items), "daily-empty"));
  else {
    body.append(element("h4", "需要关注"));
    const bars = element("div", null, "daily-focus-bars");
    const peak = Math.max(...items.map(item => item.value));
    for (const item of items) {
      const row = button("", () => onOpen?.(item.id, item.section), "daily-focus-row");
      const label = `${item.platform} · ${item.label}`;
      row.title = `${label} · ${item.account || ""} · 打开源页面`;
      const track = element("span", null, "daily-focus-track");
      const bar = element("i");
      bar.style.width = `${100 * item.value / peak}%`;
      track.append(bar);
      row.append(element("span", label), track, element("strong", `${item.partial ? "≥" : ""}${item.value}`));
      bars.append(row);
      if (item.campaigns?.length) {
        const more = element("details", null, "daily-campaigns");
        more.append(element("summary", "选择活动"));
        for (const campaign of item.campaigns) more.append(button(`${campaign.name} · ${campaign.action}`,
          () => onOpen?.(item.id, item.section, { recordId: campaign.id }), "daily-campaign-link"));
        bars.append(more);
      }
    }
    body.append(bars);
    const trending = items.find(item => item.trend?.filter(([, count]) => count != null).length >= 2);
    if (trending) body.append(weekChart(trending));
    if (state.report?.highlights?.length) {
      const note = element("aside", null, "daily-summary");
      note.append(element("h4", "AI 摘要"), ...state.report.highlights.slice(0, 2).map(line => element("p", line)));
      body.append(note);
    }
  }
  const details = [`已核对 ${coverage.checked} 项`];
  if (coverage.skipped) details.push(`${coverage.skipped} 项已跳过`);
  if (coverage.incomplete) details.push(`采集待核对 · ${coverage.incomplete} 项未完整读取`);
  if (state.interrupted) details.push("上次采集中断");
  body.append(element("small", details.join(" · "), "daily-coverage"));
  const actionStatus = element("p", null, "daily-action-status");
  actionStatus.dataset.dailyActionStatus = "";
  actionStatus.setAttribute("role", "status");
  body.append(actionStatus);
}
