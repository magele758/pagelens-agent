import { dailySources } from "./catalog.js";

export function dailyProgressSnapshot(state) {
  const groups = { fangguo: {}, temu: {} };
  for (const key of Object.keys(groups)) {
    groups[key] = { done: 0, total: 0, read: 0, skipped: 0, failed: 0, active: [] };
  }
  const platform = id => dailySources[id]?.platform === "方果" ? "fangguo" : "temu";
  for (const [id, sections] of Object.entries(state.plan || {})) {
    const group = groups[platform(id)];
    const result = state.results?.[id];
    group.total += sections.length;
    group.skipped += result?.skipped?.length || 0;
    group.failed += result?.errors?.length || 0;
    for (const item of result?.sections || []) {
      if (item.complete) group.read++;
      else group.failed++;
    }
    group.done = group.read + group.skipped + group.failed;
  }
  const active = state.progress?.active ?? (state.progress?.current ? [state.progress.current] : []);
  for (const item of active) {
    if (state.running && dailySources[item.id]) groups[platform(item.id)].active.push({ ...item });
  }
  return { startedAt: state.startedAt, running: state.running, phase: state.phase,
    done: state.progress?.done ?? 0, total: state.progress?.total ?? 0, platforms: groups };
}
