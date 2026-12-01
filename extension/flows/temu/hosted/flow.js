import { candidatePreview } from "./selection.js";
import { defaultHostedShopId } from "./sessions.js";
import { normalizeSellerDefaults } from "./seller-terms.js";
import { dayInChina } from "../../daily-operations/history.js";

export const hostedConfigKey = "pagelens.temuHosted.config";
export const hostedStateKey = "pagelens.temuHosted.state";
export const hostedCursorKey = "pagelens.temuHosted.cursor";
export const hostedAlarm = "pagelens.temuHosted.next";
export const hostedKeywords = [
  "men's hoodie", "men's casual work trousers", "men's graphic t-shirt",
  "men's printed joggers", "men's crewneck sweatshirt", "men's graphic shorts",
  "men's quarter zip fleece", "men's printed bomber jacket",
  "men's aloha shirt", "men's graphic polo shirt",
];

export function canResumeHostedProduct(row, platform) {
  if (!row?.folder || !["已保存", "图片待核对"].includes(row.state)) return false;
  if (platform === "temu") return !row.temu || ["needs-review","waiting-review-slot"].includes(row.temu.status);
  if (platform !== "shopee") return false;
  const job = row.shopee;
  if (!job) return true;
  if (job.globalItemId || job.receipt?.globalItemId) return false;
  return job.phase === "needs-review" && (!job.receipt || job.receipt.status === "needs-review");
}

export function retainedTemuProduct(state, runId, folder) {
  if (!runId || state?.id !== runId || !state.output || typeof folder !== "string" || !folder) return null;
  const rows = state.products?.filter(row => row.folder === folder && ["已保存","图片待核对"].includes(row.state));
  return rows?.length === 1 ? rows[0] : null;
}

function integer(value, min, max, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(label + "超出范围。");
  return number;
}

export function hostedSettings(data = {}) {
  const dataSource = data.dataSource ?? "geekbi";
  if (!["geekbi", "demo"].includes(dataSource)) throw new Error("请选择商品来源。");
  const terms = dataSource === "demo" && !data.keywords?.some?.(word => String(word).trim()) ? hostedKeywords : data.keywords;
  const keywords = [...new Set((Array.isArray(terms) ? terms : hostedKeywords)
    .map(value => String(value).trim().replace(/\s+/gu, " ").toLowerCase()).filter(Boolean))];
  if (!keywords.length || keywords.length > 40 || keywords.some(word => word.length > 140)) {
    throw new Error("请输入 1–40 个关键词，每行一个。");
  }
  const root = String(data.root || "").trim();
  if (!/^(?:\/[^/]|[A-Za-z]:[/\\])/u.test(root) || /[\0\r\n]/u.test(root) ||
      root.split(/[/\\]/u).some(part => part === ".." || part === ".")) {
    throw new Error("请输入本地输出目录的绝对路径。");
  }
  const shopId = String(data.shopId || defaultHostedShopId).trim();
  if (!/^\d{3,30}$/u.test(shopId)) throw new Error("请填写目标 Shopee 店铺 ID。");
  return {
    keywords, root: /^[A-Za-z]:[/\\]$/u.test(root) ? root : root.replace(/[/\\]+$/u, ""), shopId,
    dataSource,
    count: integer(data.count ?? 2, 1, 20, "每轮商品数"),
    skcs: Math.min(2, integer(data.skcs ?? 2, 1, 6, "每件 SKC 数")),
    minutes: integer(data.minutes ?? 20, 1, 1440, "间隔分钟数"),
    marginPct: integer(data.marginPct ?? 20, 0, 99, "最低毛利率"), sellerDefaults: normalizeSellerDefaults(data.sellerDefaults), approved: data.approved === true, enabled: data.enabled === true,
  };
}

export function nextKeyword(keywords, last) {
  const index = keywords.indexOf(last);
  return keywords[(index + 1) % keywords.length];
}

export function sameDayReceipt(report, day) {
  if (!Number.isFinite(report?.finishedAt) || report.interrupted || dayInChina(report.finishedAt) !== day) return undefined;
  const groups = Object.values(report.results || {});
  return {
    at: report.finishedAt,
    errors: groups.reduce((count, group) => count + (group?.errors?.length || 0), 0),
    incomplete: groups.reduce((count, group) => count + (group?.sections?.filter(section => section.complete === false).length || 0), 0),
  };
}

export function hostedDailyLabel(daily) {
  if (!daily) return "";
  if (daily.error) return "每日运营采集失败 · " + daily.error;
  if (!daily.at) return daily.skipped ? "当日采集已执行，暂无报告明细" : "";
  const collected = daily.skipped ? "已复用当日运营报告" : "已执行每日运营采集";
  const details = [daily.errors && `采集异常 ${daily.errors} 项`, daily.incomplete && `数据不完整 ${daily.incomplete} 项`].filter(Boolean);
  return [collected, ...details].join(" · ");
}

export async function runHostedRound({ config, memory, state, forceDaily, resetDemo, dailyState, signal, deps }) {
  const { save, saveMemory, daily, now = Date.now } = deps;
  const collect = async () => {
    const today = dayInChina(now());
    const cached = sameDayReceipt(dailyState, today);
    if (forceDaily || (memory.daily !== today && !cached)) {
      try {
        const receipt = await daily(today, snapshot => {
          state.dailyProgress = snapshot;
          return save();
        });
        state.daily = Number.isFinite(receipt?.finishedAt) && sameDayReceipt(receipt, dayInChina(receipt.finishedAt));
        if (!state.daily) throw new Error("本次采集未生成完整的执行记录。");
        memory.daily = today;
        memory.dailyReceipt = state.daily;
        await saveMemory();
      } catch (error) {
        if (signal.aborted) throw error;
        state.daily = { error: error.message };
      }
    } else {
      const prior = memory.daily === today ? memory.dailyReceipt : null;
      state.daily = { ...(cached || prior), skipped: true };
      if (cached && (memory.daily !== today || prior?.at !== cached.at)) {
        memory.daily = today;
        memory.dailyReceipt = cached;
        await saveMemory();
      }
    }
    await save();
  };
  let collecting = true;
  const dailyJob = collect().finally(() => { collecting = false; });
  const productJob = runHostedProducts({ config, memory, state, resetDemo, signal, deps }).then(async result => {
    if (collecting && !signal.aborted) {
      state.stage = "report";
      state.stageAt = now();
      state.detail = "商品流程已结束，正在完成本轮经营日报";
      await save();
    }
    return result;
  }, async error => {
    if (collecting && !signal.aborted) {
      state.detail = error.message;
      await save();
    }
    throw error;
  });
  // Both branches may still be writing progress or closing their windows when the other finishes.
  const [products, collected] = await Promise.allSettled([productJob, dailyJob]);
  signal.throwIfAborted();
  if (products.status === "rejected") throw products.reason;
  if (collected.status === "rejected") throw collected.reason;
  const created = state.products.filter(row => row.shopee?.phase === "created").length;
  const filled = state.products.filter(row => row.temu?.status === "ready-for-review").length;
  state.detail = `本轮已保存 ${state.products.filter(row => row.folder).length} 件 · Shopee 已创建 ${created} 件 · Temu 已填表 ${filled} 件`;
  return products.value;
}

async function runHostedProducts({ config, memory, state, resetDemo, signal, deps }) {
  const { save, saveMemory, market, prepare, generate, directory, list, now = Date.now } = deps;
  const step = async (stage, detail) => {
    signal.throwIfAborted();
    if (state.stage !== stage) state.stageAt = now();
    state.stage = stage;
    state.detail = detail;
    await save();
  };
  const demo = config.dataSource === "demo";
  if (demo && resetDemo) memory.demoCatalog = {};
  const cursor = demo ? (memory.demoCatalog ||= {}) : memory;
  const keyword = demo ? "内置商品库" : nextKeyword(config.keywords, cursor.keyword);
  state.dataSource = demo ? "demo" : "geekbi";
  state.keyword = keyword;
  const pages = cursor.pages ||= {};
  const consumed = cursor.consumed ||= {};
  const saved = [];
  const attempted = new Set();
  const pageKey = "keyword:" + keyword;
  let page = pages[pageKey] || 1;
  let output;
  let opening;
  let stalled = false;
  let searchError;
  const visited = new Set();
  async function generatePage(sourceKeyword, page, result) {
    visited.add(JSON.stringify([sourceKeyword, page]));
    const pageIds = new Set();
    const eligible = result.candidates.filter(item => {
      if (Object.hasOwn(consumed, item.id) || attempted.has(item.id) || pageIds.has(item.id)) return false;
      pageIds.add(item.id);
      return true;
    });
    const count = Math.min(eligible.length, config.count - attempted.size);
    const snapshot = { keyword: sourceKeyword, page, count: result.candidates.length, cached: result.cached,
      eligible: eligible.length, candidates: result.candidates.map(candidatePreview), picks: [], selected: 0 };
    state.pages.push(snapshot);
    if (!count) { await save(); return; }
    await step("review", `已找到 ${snapshot.count} 件商品，正在选款`);
    let rankedIds = [];
    if (deps.rank && eligible.length > count) {
      try { rankedIds = await deps.rank(eligible, count, signal); }
      catch { signal.throwIfAborted(); }
    }
    const byId = new Map(eligible.map(item => [String(item.id), item]));
    const ranked = [...new Set(rankedIds)].filter(id => byId.has(id)).slice(0,count);
    const selected = [...new Set([...ranked.map(id => byId.get(id)), ...eligible])].slice(0, count);
    snapshot.picks = selected.map(item => ({ id: item.id, by: ranked.includes(String(item.id)) ? "AI" : "source" }));
    snapshot.selected = selected.length;
    for (const item of selected) attempted.add(item.id);
    await step("review", `已选 ${selected.length} 件，正在准备商品主图`);
    async function generateOne(candidate) {
      signal.throwIfAborted();
      const row = { id: candidate.id, keyword: sourceKeyword, page, title: candidate.title, image: candidatePreview(candidate).image, state: "生成中", startedAt: now() };
      state.products.push(row);
      await step("generate", row.title);
      try {
        const item = await prepare({ candidate }, signal);
        const kit = await generate(item, config.skcs, signal, (done, total, tasks) => {
          row.generation = { done, total, tasks, updatedAt: now() };
          state.detail = `${row.title} · ${done}/${total}`;
          void save().catch(() => {});
        });
        signal.throwIfAborted();
        row.state = "保存中";
        opening ||= directory(state.id);
        output = await opening;
        row.folder = await output.write(item, kit);
        state.output = output.path;
        row.state = "已保存";
        // A folder that has reached platform operations cannot be scheduled again automatically.
        consumed[candidate.id] = now();
        saved.push(row);
        await saveMemory();
        await save();
      } catch (error) {
        signal.throwIfAborted();
        row.state = row.state === "保存中" ? "保存失败" : "生成失败";
        row.error = error.message;
        await save();
      }
    }
    for (let offset = 0; offset < selected.length; offset += 2) {
      await Promise.all(selected.slice(offset, offset + 2).map(generateOne));
    }
  }
  for (let scanned = 0; scanned < 8 && attempted.size < config.count; scanned++) {
    await step("search", `正在搜索 ${keyword} · 第 ${page} 页`);
    let result;
    try { result = await market(keyword, page, signal); }
    catch (error) {
      if (!error.retryAt) throw error;
      state.retryAt = error.retryAt;
      searchError = error.message;
      stalled = true;
      break;
    }
    await generatePage(keyword, page, result);
    pages[pageKey] = result.hasMore ? page + 1 : 1;
    await saveMemory();
    if (!result.hasMore) break;
    page++;
  }
  if (stalled && deps.peekMarket && attempted.size < config.count) {
    const others = config.keywords.filter(other => other !== keyword);
    for (const cachedKeyword of [...others, keyword]) {
      if (attempted.size >= config.count) break;
      const next = Math.min(416, pages["keyword:" + cachedKeyword] || 1);
      // At most two search pages can have been fetched within the cache lifetime.
      for (const cachedPage of new Set([next, Math.max(1, next - 1), 1])) {
        signal.throwIfAborted();
        if (attempted.size >= config.count || visited.has(JSON.stringify([cachedKeyword, cachedPage]))) continue;
        const hit = await deps.peekMarket(cachedKeyword, cachedPage, signal);
        if (!hit?.cached) continue;
        state.notice = "本次选品使用近 12 小时的搜索缓存";
        await generatePage(cachedKeyword, cachedPage, hit);
        await saveMemory();
      }
    }
    if (attempted.size === config.count) delete state.retryAt;
  }
  if (!stalled || saved.length) cursor.keyword = keyword;
  await saveMemory();
  state.output = output?.path;
  if (saved.length < config.count) state.notice = demo && !state.products.length ? "商品库已处理完。勾选「从第一件重新开始」可再次运行。" : searchError || `本轮已选 ${attempted.size}/${config.count} 件，已保存 ${saved.length} 件，失败 ${attempted.size - saved.length} 件。`;
  if (saved.length) {
    await step("list", "Shopee 创建商品与 Temu 填表并行执行");
    await list(state.output, saved, { config, signal, save });
  }
  return saved.length === config.count &&
    saved.every(row => row.shopee?.phase === "created" && row.temu?.status === "ready-for-review") ? "done" : "review";
}
