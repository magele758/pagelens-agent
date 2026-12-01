import { dailySources } from "./catalog.js";

const listPriorities = {
  funds: { 限制记录: 0 }, violations: { 订单违规: 1, 店铺违规: 1 },
  chat: { 待回复消息: 2 }, refunds: { 待处理: 3 },
  orders: { 待整理: 5, 待推送: 5, 工厂待审: 6, 退款中: 6 },
};
const metricPriority = { 未按期补货: 1, 低库存预警: 4, 已售罄: 4, 待补货: 5, 待反馈: 5, 待发货: 5 };
export function attentionItems(state) {
  const items = [];
  for (const [id, group] of Object.entries(state?.results || {})) {
    if (!dailySources[id]) continue;
    for (const snapshot of group.sections || []) {
      const { section, records = [], complete } = snapshot;
      const common = { id, section, platform: dailySources[id].platform, account: snapshot.account };
      if (snapshot.meta?.type === "metrics") {
        for (const row of records) {
          if (!Object.hasOwn(metricPriority, row.id)) continue;
          const raw = String(row.fields?.数值 ?? "").replaceAll(",", "").trim();
          if (!/^\d+$/u.test(raw) || Number(raw) === 0) continue;
          items.push({ ...common, label: row.id, value: Number(raw), priority: metricPriority[row.id] });
        }
      } else if (Object.hasOwn(listPriorities[id] || {}, section)) {
        const open = records.filter(({ fields = {} }) => ![fields.违规状态, fields.限制状态, fields.处理进度]
          .some(status => /^(?:已解除|已撤销|已结案|申诉成功|限制已解除)$/u.test(String(status || "").trim())));
        if (!open.length) continue;
        const label = id === "refunds" ? "退货退款待处理" : id === "funds" ? "资金限制" : section;
        items.push({ ...common, label, value: open.length, partial: !complete, priority: listPriorities[id][section],
          // The saved trend counts every result; only compare it to the same population.
          trend: complete && open.length === records.length ? snapshot.trend : undefined });
      } else if (id === "orders" && section === "全部" && snapshot.added?.length) {
        items.push({ ...common, label: "新增订单", value: snapshot.added.length, priority: 7 });
      } else if (id === "campaigns") {
        const newIds = new Set(snapshot.added);
        const relevant = records.filter(row => row.action && (section === "邀约活动" || newIds.has(row.id)));
        if (relevant.length) items.push({ ...common, label: section, value: relevant.length, priority: 8,
          campaigns: relevant.map(row => ({ id: row.id, name: row.fields?.活动名称 || section, action: row.action })) });
      }
    }
  }
  return items.sort((a, b) => a.priority - b.priority || b.value - a.value);
}

export function reportCoverage(state) {
  let checked = 0, skipped = 0, incomplete = 0;
  for (const group of Object.values(state?.results || {})) {
    checked += group.sections?.filter(section => section.complete).length || 0;
    skipped += group.skipped?.length || 0;
    incomplete += (group.errors?.length || 0) + (group.sections?.filter(section => !section.complete).length || 0);
  }
  return { checked, skipped, incomplete };
}

export function briefText(state, items = attentionItems(state)) {
  if (!state) return "尚未采集";
  if (state.running) return state.phase === "report" ? "正在生成简报" : `采集中 · ${state.progress?.done || 0}/${state.progress?.total || 0}`;
  if (items.length) return items.slice(0, 2).map(item => `${item.label} ${item.partial ? "≥" : ""}${item.value}`).join(" · ");
  const { checked } = reportCoverage(state);
  return state.interrupted ? "上次采集中断" : checked ? "已采集范围内暂无待办" : "本次暂无可用数据";
}
