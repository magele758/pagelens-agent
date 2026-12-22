import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { dailyPlan, dailySelectionKey, dailySelectionVersion, dailySourceForUrl, dailySources, savedDailyPlan } from "../catalog.js";
import { readDailyPage } from "../page.js";
import { addSnapshot, compareSnapshot, dailyScheduleKey, dailyStateKey, dayInChina } from "../history.js";
import { dailyReportData, parseDailyHighlights } from "../report.js";
import { handleDailyMessage, onDailyAlarm, readRequestedDailySections } from "../runtime.js";
import { renderDailyChat, renderDailyReport } from "../../../skill-components/daily-operations/cards.js";
import { bindDailyOperations } from "../../../skill-components/daily-operations/panel.js";

test("the selected plan defaults to all and only keeps checked known sections", () => {
  assert.equal(Object.values(dailyPlan()).flat().length, 39);
  assert.deepEqual(dailyPlan({ orders: ["全部", "全部", "unknown"], refunds: [], fake: ["全部"] }), { orders: ["全部"] });
  assert.deepEqual(dailyPlan({}), {});
  assert.deepEqual(savedDailyPlan({ version: dailySelectionVersion, sources: {} }), {});
  assert.deepEqual(savedDailyPlan({ version: 2, sources: {} }), { home: ["经营概览", "昨日流量"] });
  assert.deepEqual(savedDailyPlan({ chat: ["待回复消息"] }).traffic, ["近1日", "近7日"]);
  assert.equal(savedDailyPlan({ chat: ["待回复消息"] }).orders, undefined);
});

test("daily progress and completed reports remain inside their own dialog", async () => {
  const prior = { chrome: globalThis.chrome, document: globalThis.document };
  const { window } = new JSDOM('<div id="app"><header class="header"></header><div id="msgs">existing chat</div></div>');
  const run = { running: true, startedAt: 1, plan: { chat: ["待回复消息"] }, results: {},
    progress: { total: 1, done: 0, current: { id: "chat", section: "待回复消息" } } };
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  let observe;
  globalThis.document = window.document;
  globalThis.chrome = { storage: {
    local: { get: async () => ({ [dailyStateKey]: run }) },
    onChanged: { addListener: listener => { observe = listener; } },
  } };
  try {
    await bindDailyOperations()();
    assert.equal(document.querySelector("#msgs").textContent, "existing chat");
    assert.ok(document.querySelector("dialog[open] article progress"));
    observe({ [dailyStateKey]: { newValue: { ...run, running: false, finishedAt: 2,
      report: { highlights: ["无待回复消息。"] },
    } } }, "local");
    assert.match(document.querySelector("dialog article").textContent, /本次暂无可用数据/u);
    assert.ok(document.querySelector("#app > .header + button.daily-brief"));
    assert.match(document.querySelector(".daily-brief").textContent, /本次暂无可用数据/u);
    assert.equal(document.querySelector("#msgs").textContent, "existing chat");
  } finally { Object.assign(globalThis, prior); }
});

test("manual runs and alarms only open selected sources and visit selected tabs", async () => {
  const previousChrome = globalThis.chrome;
  const stored = { [dailySelectionKey]: { version: dailySelectionVersion, sources: { violations: ["店铺违规"] } } };
  const calls = [];
  let resolveAlarm;
  globalThis.chrome = {
    storage: { local: {
      get: async keys => Object.fromEntries([keys].flat().map(key => [key, stored[key]])),
      set: async values => {
        Object.assign(stored, structuredClone(values));
        if (values[dailyStateKey]?.running === false) resolveAlarm?.();
      },
    } },
    permissions: { contains: async () => true },
    tabs: {
      create: async ({ url }) => { calls.push(url); return { id: 1 }; },
      get: async () => ({ url: dailySources.violations.url, status: "complete" }),
      remove: async () => {},
    },
    scripting: { executeScript: async ({ args: [{ action, section }] }) => {
      calls.push([action, section]);
      return [{ frameId: 0, documentId: "doc", result: {
        ok: true, records: [], total: 0, next: false, account: "test",
      } }];
    } },
  };
  try {
    const completed = await handleDailyMessage({ type: "pl.daily.run", source: "all" });
    assert.deepEqual(completed.progress, { done: 1, total: 1,
      last: { id: "violations", section: "店铺违规", count: 0, added: null, complete: true } });
    const expected = [dailySources.violations.url, ["section", "店铺违规"], ["read", "店铺违规"]];
    assert.deepEqual(calls.splice(0), expected);
    const done = new Promise(resolve => { resolveAlarm = resolve; });
    onDailyAlarm({ name: "pagelens.dailyOperations" });
    await done;
    assert.deepEqual(calls, expected);
  } finally { globalThis.chrome = previousChrome; }
});

test("the brief shows actionable counts with source shortcuts and keeps technical diagnostics separate", () => {
  const entry = { section: "待回复消息", complete: true, previousDelta: 1, added: ["secret"],
    records: [{ id: "secret", fields: { 最新消息: "customer private message" } }] };
  const state = {
    startedAt: 1, finishedAt: 2,
    plan: { chat: ["待回复消息"], funds: ["限制记录"] },
    results: { chat: { sections: [entry], errors: [] },
      funds: { sections: [], errors: [{ error: "请登录" }] } },
    report: { highlights: ["请查看待回复消息。"] },
  };
  assert.deepEqual(parseDailyHighlights('<think>内部分析</think>{"要点":["核对待回复消息"]}'), ["核对待回复消息"]);
  assert.deepEqual(parseDailyHighlights("不带结构的内部分析"), []);
  const data = dailyReportData(state);
  assert.equal(data[0].count, 1);
  assert.equal(data[1].status, "未完成");
  assert.doesNotMatch(JSON.stringify(data), /customer private message|secret|请登录/u);
  const previousDocument = globalThis.document;
  globalThis.document = new JSDOM("<article></article>").window.document;
  const action = [];
  try {
    const article = document.querySelector("article");
    renderDailyReport(article, { ...state, running: true, phase: "collect", progress: {
      current: { id: "chat", section: "待回复消息" }, done: 0, total: 2,
    } }, {});
    assert.equal(article.querySelector("progress").max, 2);
    assert.match(article.textContent, /正在查看 Temu › 客服 › 待回复消息/u);
    assert.equal(article.querySelector('[aria-label="Temu采集进度"]').max, 2);
    renderDailyReport(article, state, { onOpen: (...args) => action.push(args), onRetry: plan => action.push(plan) });
    assert.match(article.textContent, /AI 摘要/u);
    article.querySelector(".daily-focus-row").click();
    assert.deepEqual(action, [["chat", "待回复消息"]]);
    assert.doesNotMatch(article.textContent, /customer private message|secret|重试|请登录/u);
    assert.match(article.textContent, /1 项未完整读取/u);
  } finally { globalThis.document = previousDocument; }
});

function fixture(source, html, markupVisible = () => true) {
  const config = dailySources[source];
  const dom = new JSDOM(html, { url: config.url, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getClientRects = function () { return markupVisible(this) ? [{}] : []; };
  const run = params => dom.window.eval(`(${readDailyPage.toString()})`)({
    source, targetUrl: config.url, sections: config.sections, translations: config.translations,
    header: config.header, allowedFields: config.fields?.source, mode: config.mode, ...params,
  });
  return { run, doc: dom.window.document };
}

test("the traffic collector verifies the date and each card's selected period", () => {
  const names = ["商品曝光量", "商品点击量", "支付订单数", "支付件数", "点击率", "点击订单转化率", "曝光订单转化率"];
  const { run, doc } = fixture("traffic", `
    <div class="_Wrz4-O9w">shop</div>
    <section><div><span>汇总分析</span> 统计时间：北京时间 2026-11-24</div>
      <div><span>实时</span><span>近1日</span><span id="summary">近7日</span><span>近30日</span><span>本周</span><span>本月</span></div>
      <div>${names.map(name => `<div><span>${name}</span> <b>42</b> <small>较前1日 5%</small></div>`).join("")}</div>
    </section>
    <section><span>商品明细</span><span id="details">近7日</span></section>
  `);
  const reply = run({ section: "近1日" });
  assert.equal(reply.ok, true);
  assert.equal(reply.meta.date, "2026-11-24");
  assert.equal(reply.records[0].fields.数值, "42");
  assert.equal(run({ section: "近7日" }).code, "loading");
  const clicks = [];
  for (const node of doc.querySelectorAll("#summary,#details")) node.onclick = () => clicks.push(node.id);
  assert.equal(run({ action: "section", section: "近7日" }).ok, true);
  assert.deepEqual(clicks, ["summary"]);
  assert.equal(run({ action: "section", section: "近30日" }).ok, true);
  assert.equal(run({ section: "近30日" }).code, "loading");
  for (const node of doc.querySelectorAll("small")) node.textContent = "较前30日 5%";
  assert.equal(run({ section: "近30日" }).ok, true);
});

test("Temu home separates the latest overview from dated yesterday traffic", () => {
  const overview = ["待发货", "已售罄", "低库存预警", "售罄影响交易额占比", "库存可售天数", "在售商品数",
    "今日销量", "近7日销量", "近30日销量", "近90日品质退货率"];
  const traffic = ["商品访客数", "商品浏览量", "商品加购人数", "商品收藏人数", "商详支付买家数", "全部支付买家数"];
  const cards = names => names.map((name, i) => `<div><span>${name}</span> <b>${i}</b></div>`).join("");
  const { run, doc } = fixture("home", `
    <div class="_Wrz4-O9w">shop</div><nav><div>待发货</div></nav>
    <main>${cards(overview)}<section><h2>昨日流量</h2> <small id="date">统计日期2026-11-24</small>
      ${cards(traffic)}</section></main>
  `);
  const summary = run({ section: "经营概览" });
  assert.deepEqual(Array.from(summary.records, row => row.id), overview);
  assert.equal(summary.records[0].fields.数值, "0");
  assert.equal(summary.meta.date, undefined);
  const yesterday = run({ section: "昨日流量" });
  assert.equal(yesterday.meta.date, "2026-11-24");
  assert.deepEqual(Array.from(yesterday.records, row => row.id), traffic);
  doc.querySelector("#date").remove();
  assert.equal(run({ section: "昨日流量" }).code, "loading");
});

test("Temu home keeps full-service metrics separate from dated traffic and preserves missing values", () => {
  const full = ["在售商品数", "今日销量", "近7日销量", "商品流量情况", "即将售罄", "近90天品质售后率",
    "建议备货", "商品信息待修改", "开款价格待确认", "调价待确认"];
  const semi = ["待发货", "已售罄", "低库存预警", "售罄影响交易额占比", "库存可售天数", "在售商品数",
    "今日销量", "近7日销量", "近30日销量", "近90天品质售后率"];
  for (const metrics of [full, semi]) {
    const cards = metrics.map(name => `<div><span>${name}</span> <b>${name.includes("售后率") ? "-" : "0"}</b></div>`);
    const { run, doc } = fixture("home", `<div class="_Wrz4-O9w">shop</div><main>${cards.join("")}</main>`);
    const summary = run({ section: "经营概览" });
    assert.deepEqual(Array.from(summary.records, r => r.id), metrics);
    assert.equal(summary.records.find(row => row.id.includes("售后率")).fields.数值, "-");
    assert.equal(run({ section: "昨日流量" }).code, metrics === full ? "unavailable" : "loading");
    doc.querySelector("main > div").remove();
    assert.equal(run({ section: "经营概览" }).code, "loading");
  }
});

test("campaign shortcuts match the unique row in the selected category and shop", () => {
  const { run, doc } = fixture("campaigns", `
    <div class="_Wrz4-O9w">shop</div>
    <div><div class="card_active_x"><span>直降促销活动</span> 长期流量注入</div><div><span>专属补贴活动</span></div></div>
    <div>符合条件的活动数量：2</div>
    <table><tbody>
      <tr><td>今日活动</td><td>2026-11-19 ～ 2026-11-25</td><td>≤ 7折</td><td>≥ 5件</td><td>0</td><td><a id="older">报名</a></td></tr>
      <tr><td>今日活动</td><td>2026-11-27 ～ 2026-11-30</td><td>≤ 8折</td><td>≥ 5件</td><td>0</td><td><a id="target">报名</a></td></tr>
    </tbody></table><button id="commit">同意活动规则，立即报名</button>
  `);
  const clicks = [];
  for (const node of doc.querySelectorAll("a,button")) node.onclick = () => clicks.push(node.id);
  const result = run({ section: "直降促销活动" });
  assert.equal(result.total, 2);
  assert.equal(result.records[1].action, "报名");
  const shortcut = { action: "campaign-open", section: "直降促销活动", recordId: result.records[1].id };
  assert.equal(run({ ...shortcut, expectedAccount: "other" }).code, "account-changed");
  const view = { ...shortcut, action: "campaign-view", expectedAccount: "shop" };
  assert.equal(run(view).code, "requires-enrollment");
  assert.equal(run({ section: "直降促销活动", viewOnly: true }).records[1].readable, false);
  doc.querySelector("#target").setAttribute("href", "/activity/marketing-activity/detail?activityId=17");
  assert.equal(run(view).url, "https://agentseller.temu.com/activity/marketing-activity/detail?activityId=17");
  assert.equal(run({ section: "直降促销活动", viewOnly: true }).records[1].readable, true);
  doc.querySelector("#target").removeAttribute("href");
  assert.deepEqual(clicks, []);
  const named = doc.createElement("button");
  named.textContent = "活动详情";
  named.onclick = () => clicks.push("named");
  doc.querySelector("#target").parentElement.append(named);
  const catalog = run({ section: "直降促销活动", viewOnly: true });
  assert.equal(catalog.records[1].action, "活动详情");
  assert.equal(catalog.records[1].canRegister, true);
  assert.equal(catalog.records[1].readable, true);
  assert.equal(run(view).ok, true);
  assert.deepEqual(clicks.splice(0), ["named"]);

  const direct = doc.createElement("a");
  direct.textContent = "查看详情";
  direct.href = "/activity/marketing-activity/detail?activityId=18";
  direct.onclick = () => assert.fail("A verified detail link is navigated directly");
  named.parentElement.append(direct);
  assert.equal(run(view).url, "https://agentseller.temu.com/activity/marketing-activity/detail?activityId=18");
  assert.deepEqual(clicks, []);
  named.remove();
  direct.href = "/activity/marketing-activity/signup";
  assert.equal(run(view).code, "requires-enrollment");
  direct.remove();
  assert.equal(run({ ...shortcut, expectedAccount: "shop" }).ok, true);
  assert.deepEqual(clicks, ["target"]);
});

test("a complete marketplace without an invitation entry skips only that section", () => {
  const { run, doc } = fixture("campaigns", `
    <div class="account-info_mallInfo__X">shop</div><h2>活动列表</h2>
    <span>直降促销活动</span><span>专属补贴活动</span><p>符合条件的活动数量：1</p>
    <table><tbody></tbody></table>`);
  const query = { section: "邀约活动" };
  assert.equal(run(query).code, "loading");
  doc.querySelector("tbody").innerHTML = '<tr><td>官方大促</td><td>长期有效</td><td>≤7折</td><td>≥10个</td><td>0</td><td><button>报名</button></td></tr>';
  assert.equal(run(query).code, "section-unavailable");
  assert.equal(run(query).account, "shop");
  doc.body.appendChild(doc.createElement("div")).textContent = "邀约潜力商品";
  assert.equal(run(query).code, "loading");
});

test("the daily entry points are restricted to the business lists", () => {
  assert.equal(dailySourceForUrl(dailySources.violations.url + "?targetType=2"), "violations");
  assert.equal(dailySourceForUrl("https://agentseller-eu.temu.com/labor/account"), undefined);
  assert.equal(dailySourceForUrl("https://fangguo.com.example/business/order"), undefined);
});

test("a modal is dismissed only via its verified close icon", () => {
  const { run, doc } = fixture("orders", `
    <div role="dialog"><button class="el-dialog__headerbtn" aria-label="关闭此对话框">×</button>
      <button id="danger">一键调整</button></div>
  `);
  assert.equal(run({}).code, "dialog-open");
  doc.querySelector("#danger").onclick = () => assert.fail("Business action was clicked");
  let closes = 0;
  doc.querySelector(".el-dialog__headerbtn").onclick = () => closes++;
  assert.equal(run({ action: "dismiss" }).dismissed, true);
  assert.equal(closes, 1);
  doc.querySelector(".el-dialog__headerbtn").remove();
  assert.equal(run({ action: "dismiss" }).code, "popup-unrecognized");
});

test("only pending chats are collected even when the all-conversations pane is open", () => {
  const { run } = fixture("chat", `
    <div class="components_mall-item--selected"><div class="info_name">shop</div></div>
    <div><div class="conv-list_panel-wrapper__1"><div class="conv-list_panel-wrapper_left_label__1">全部会话</div></div>
      <div class="conv-list_panel-content__1"><div class="conv-item_conv-item__1">other</div></div></div>
    <div><div class="conv-list_panel-wrapper__1"><div class="conv-list_panel-wrapper_left_label__1">待回复消息</div></div>
      <div class="conv-list_panel-content__1"><div>暂无会话</div></div></div>
  `);
  const reply = run({ section: "待回复消息" });
  assert.equal(reply.ok, true);
  assert.equal(reply.total, 0);
  assert.deepEqual([...reply.records], []);
});

test("the Fangguo date popper remains available while the range is entered", () => {
  const { run } = fixture("orders", `
    <div class="avatar-box"><span class="name-line">account</span></div>
    <div class="state-wrap"><div class="state active">全部</div></div>
    <div class="date-picker"><input class="el-range-input"><input class="el-range-input"></div>
    <span class="el-select__selected-item">付款时间</span><button>搜索</button>
    <div class="el-picker__popper" role="dialog">日期选择</div>
  `);
  const result = run({ action: "focus-filter", section: "全部", field: "start", start: "2026-11-01 00:00:00" });
  assert.equal(result.ok, true);
  assert.equal(result.value, "2026-11-01 00:00:00");
  assert.equal(run({ action: "focus-filter", section: "待整理", field: "start", start: "2026-11-01 00:00:00" }).code,
    "section-pending");
});

test("a Temu global seller auth redirect keeps the user's tab and reports login required", async () => {
  const previous = globalThis.chrome;
  const anchor = { id: 10, windowId: 7, url: "https://agentseller.temu.com/goods/list", active: true };
  const redirect = { id: 11, url: "https://agentseller.temu.com/auth/authentication" };
  const removed = [];
  try {
    globalThis.chrome = {
      permissions: { contains: async () => true },
      tabs: {
        query: async () => [anchor],
        create: async (args) => {
          assert.deepEqual(args, { url: dailySources.refunds.url, active: false, openerTabId: 10, windowId: 7 });
          return redirect;
        },
        get: async () => redirect,
        remove: async id => removed.push(id),
      },
      scripting: { executeScript: async () => { throw Error("must not inspect seller login page"); } },
    };
    const metrics = await readRequestedDailySections("refunds", ["待处理"], { signal: new AbortController().signal });
    assert.equal(metrics[0].code, "login-required");
    assert.match(metrics[0].message, /登录 Temu 卖家后台/u);
    assert.deepEqual(removed, [11]);
  } finally { globalThis.chrome = previous; }
});

test("the Fangguo order parser reads the virtual row and omits recipient data", () => {
  const { run } = fixture("orders", `
    <div class="avatar-box"><span class="name-line">account</span></div>
    <div class="state-wrap"><div class="state active">全部 16</div></div>
    <div class="dynamic-scroller-ref vue-recycle-scroller">
      <div class="virtual-table-row-tr">${["", "1", "shop", "PO-210-1234567", "待发货", "11-02 04:05",
        "time", "Private recipient and phone", "1", "shipment", "", ""].map(v =>
        `<div class="virtual-table-row-td">${v}</div>`).join("")}</div>
    </div>
    <span class="el-pagination__total">共 1 条</span>
  `);
  const reply = run({ section: "全部" });
  assert.equal(reply.ok, true);
  assert.equal(reply.total, 1);
  assert.equal(reply.records[0].fields.订单号, "PO-210-1234567");
  assert.ok(!JSON.stringify(reply).includes("Private recipient"));
});

test("Fangguo recovery reverses only the payment-time sort", () => {
  const { run, doc } = fixture("orders", `
    <div class="avatar-box"><span class="name-line">account</span></div>
    <div class="state-wrap"><div class="state active">全部</div></div>
    <div class="dynamic-scroller-ref vue-recycle-scroller"><div class="vue-recycle-scroller__slot">
      <div>付款时间<p><i class="icon-shouqi !text-primary"></i><i class="icon-xiala-baise"></i></p></div>
      <div>发货逾期时间<p><i class="icon-shouqi"></i><i class="icon-xiala-baise" id="other"></i></p></div>
    </div></div>
  `);
  const [ascending, descending] = doc.querySelectorAll(".vue-recycle-scroller__slot > div:first-child i");
  let clicked = 0;
  doc.querySelector("#other").onclick = () => assert.fail("The unrelated date sort was clicked");
  descending.onclick = () => {
    clicked++;
    ascending.classList.remove("!text-primary");
    descending.classList.add("!text-primary");
  };
  ascending.onclick = () => clicked++;
  assert.equal(run({ action: "order-sort", section: "全部" }).previousSort, "ascending");
  assert.equal(run({ action: "order-sort", section: "全部", field: "ascending" }).previousSort, "descending");
  assert.equal(clicked, 2);
});

test("order violations use the middle table and ignore duplicated fixed columns", () => {
  const { run } = fixture("violations", `
    <div class="_Wrz4-O9w">shop</div>
    <div class="TAB_lineLabelActive_123" data-testid="beast-core-tab-itemLabel">订单违规</div>
    <div data-testid="beast-core-table">
      <table><thead data-testid="beast-core-table-middle-thead"><tr><th>违规编号</th><th>违规类型</th></tr></thead>
        <tbody data-testid="beast-core-table-middle-tbody"><tr><td>ABC123</td><td>发货超时</td></tr></tbody></table>
      <table><thead data-testid="beast-core-table-left-thead"><tr><th>违规编号</th></tr></thead>
        <tbody data-testid="beast-core-table-left-tbody"><tr><td>ABC123</td></tr></tbody></table>
      <ul data-testid="beast-core-pagination"><li>共有 2 条</li><li data-testid="beast-core-pagination-next"></li></ul>
    </div>
  `);
  const reply = run({ section: "订单违规" });
  assert.equal(reply.ok, true);
  assert.equal(reply.records.length, 1);
  assert.equal(reply.records[0].fields.违规类型, "发货超时");
  assert.equal(reply.total, 2);
  assert.equal(reply.next, true);
});

test("first runs, repeated same-day runs and yesterday use distinct comparisons", () => {
  const day1 = Date.parse("2026-11-24T16:15:00+08:00");
  const day2 = Date.parse("2026-11-25T08:00:00+08:00");
  const row = (id, status) => ({ id, fields: { status } });
  const yesterday = { at: day1, records: [row("a", "open")] };
  const today = { at: day2, records: [row("a", "closed"), row("b", "open")] };
  const again = { at: day2 + 3600000, records: [row("a", "closed"), row("c", "open")] };
  const first = compareSnapshot([], today);
  assert.equal(first.previousDelta, null);
  assert.deepEqual(first.added, []);
  const history = addSnapshot(addSnapshot([], yesterday), today);
  const next = compareSnapshot(history, again);
  assert.equal(next.previousDelta, 0);
  assert.equal(next.yesterdayDelta, 1);
  assert.deepEqual(next.added, ["c"]);
  assert.deepEqual(next.trend.at(-1), ["2026-11-25", 2]);
});

test("daily collection schedules the next Beijing time and clears a disabled alarm", async () => {
  const previousChrome = globalThis.chrome;
  const storage = {};
  const alarms = new Map();
  globalThis.chrome = {
    storage: { local: { set: async values => Object.assign(storage, values) } },
    alarms: {
      clear: async name => alarms.delete(name),
      create: async (name, options) => alarms.set(name, options),
    },
  };
  try {
    const now = Date.now();
    const time = "08:35";
    await handleDailyMessage({ type: "pl.daily.schedule", enabled: true, time });
    const { when, periodInMinutes } = alarms.get("pagelens.dailyOperations");
    assert.ok(when > now && when - now <= 86400000);
    assert.equal(when, Date.parse(dayInChina(when) + "T08:35:00+08:00"));
    assert.equal(periodInMinutes, 1440);
    assert.deepEqual(storage[dailyScheduleKey], { enabled: true, time });
    await handleDailyMessage({ type: "pl.daily.schedule", enabled: false, time });
    assert.equal(alarms.size, 0);
    assert.equal(storage[dailyScheduleKey].enabled, false);
  } finally { globalThis.chrome = previousChrome; }
});

test("independent collection windows overlap, preserve monotonic progress, and keep empty and unavailable distinct", async () => {
  const previousChrome = globalThis.chrome;
  const stored = {};
  const tabs = new Map();
  const byWindow = new Map();
  const progress = [];
  let next = 1;
  const removed = [];
  globalThis.chrome = {
    storage: { local: {
      get: async keys => Object.fromEntries([keys].flat().map(key => [key, stored[key]])),
      set: async values => {
        const state = structuredClone(values);
        if (state[dailyStateKey]) progress.push(state[dailyStateKey].progress.done);
        Object.assign(stored, state);
      },
    } },
    permissions: { contains: async () => true },
    windows: { create: async ({ url, focused }) => {
      assert.equal(focused, false);
      const id = next++;
      const tab = { id: id * 10, url, status: "complete", windowId: id };
      tabs.set(tab.id, tab);
      byWindow.set(id, url);
      return { id, tabs: [tab] };
    } },
    tabs: { get: async id => tabs.get(id), update: async (id, { url }) => {
      const tab = tabs.get(id);
      tab.url = url;
      return tab;
    }, remove: async id => { removed.push(id); tabs.delete(id); } },
    scripting: { executeScript: async ({ target, args: [{ source, action, section }] }) => {
      const tab = tabs.get(target.tabId);
      assert.equal(tab.url, dailySources[source].url);
      const result = source === "campaigns" && section === "邀约活动" && action === "read"
        ? { ok: false, code: "section-unavailable", error: "未展示入口", account: "shop" }
        : source === "funds" ? { ok: false, code: "unavailable", error: "区域未开通" } :
        { ok: true, unchanged: action === "focus-filter", account: "shop", records: [], total: 0, next: false };
      return [{ frameId: 0, documentId: String(target.tabId), result }];
    } },
  };
  try {
    const report = await handleDailyMessage({ type: "pl.daily.run", selection: {
      chat: ["待回复消息"], funds: ["限制记录"], violations: ["店铺违规"], sales: ["销量概览"],
    } });
    assert.equal(report.progress.done, 4);
    assert.equal(report.progress.total, 4);
    assert.equal(report.collection.peak, 3);
    assert.equal(report.collection.windows, 3);
    assert.deepEqual(report.results.funds.skipped, ["限制记录"]);
    assert.equal(report.results.funds.sections.length, 0);
    assert.equal(report.results.violations.sections[0].complete, true);
    assert.equal(tabs.size, 0);
    assert.equal(new Set(removed).size, 3);
    assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
    const frames = [];
    let occupied = 1; // The hosted run is using its third slot for product work.
    let peakOccupied = occupied;
    const withBrowserSlot = async task => {
      occupied++;
      peakOccupied = Math.max(peakOccupied, occupied);
      assert.ok(occupied <= 3);
      try { return await task(); } finally { occupied--; }
    };
    const request = { type: "pl.daily.run", startDay: "2026-11-01", endDay: "2026-11-26",
      selection: { orders: ["全部"], violations: ["店铺违规"], funds: ["限制记录"] } };
    await handleDailyMessage(request, { withBrowserSlot, onProgress: async snapshot => frames.push(snapshot) });
    assert.equal(peakOccupied, 3);
    assert.equal(occupied, 1);
    assert.equal(tabs.size, 0);
    assert.ok(frames.some(({ platforms }) => platforms.temu.active.length && platforms.fangguo.active.length));
    assert.deepEqual(frames[0].platforms.fangguo.active, []);
    const final = frames.at(-1);
    assert.equal(final.running, false);
    assert.deepEqual(final.platforms.fangguo, { done: 1, total: 1, read: 1, skipped: 0, failed: 0, active: [] });
    assert.deepEqual(final.platforms.temu, { done: 2, total: 2, read: 1, skipped: 1, failed: 0, active: [] });
    for (const platform of ["temu", "fangguo"]) {
      const counts = frames.map(frame => frame.platforms[platform].done);
      assert.deepEqual(counts, [...counts].sort((a, b) => a - b));
    }

    const campaigns = await handleDailyMessage({ type: "pl.daily.run", selection: {
      campaigns: ["邀约活动", "直降促销活动", "专属补贴活动"], funds: ["限制记录"],
    } });
    assert.deepEqual(campaigns.results.campaigns.skipped, ["邀约活动"]);
    assert.equal(campaigns.results.campaigns.skipReasons["邀约活动"].account, "shop");
    assert.deepEqual(campaigns.results.campaigns.sections.map(s => [s.section, s.complete]),
      [["直降促销活动", true], ["专属补贴活动", true]]);
    assert.deepEqual(campaigns.results.campaigns.errors, []);

    const stop = new AbortController();
    const interrupted = [];
    await assert.rejects(handleDailyMessage(request, { withBrowserSlot, signal: stop.signal,
      onProgress: snapshot => {
        interrupted.push(snapshot);
        if (Object.values(snapshot.platforms).some(group => group.active.some(item => !item.opening))) {
          stop.abort(new Error("演示停止"));
        }
      },
    }), /演示停止/u);
    assert.equal(tabs.size, 0);
    assert.equal(occupied, 1);
    assert.equal(interrupted.at(-1).running, false);
    assert.equal(stored[dailyStateKey].interrupted, true);
    assert.equal(interrupted.at(-1).platforms.fangguo.failed, 0);
  } finally { globalThis.chrome = previousChrome; }
});

test("Fangguo reuses only the order page and resumes collection after login in an owned tab", async () => {
  const previousChrome = globalThis.chrome;
  const orderUrl = dailySources.orders.url;
  try {
    for (const borrow of [true, false]) {
      const unrelated = { id: 10, url: orderUrl + "-export", windowId: 7, active: true };
      const userTab = { id: 12, url: orderUrl + "?view=mine", windowId: 7 };
      const tabs = new Map([[10, unrelated], ...(borrow ? [[12, userTab]] : [])]);
      const removed = [], created = [], visits = [], snapshots = [];
      globalThis.chrome = {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        permissions: { contains: async () => true },
        windows: { update: async () => {} },
        tabs: {
          query: async () => [...tabs.values()],
          get: async id => tabs.get(id),
          create: async ({ url, windowId }) => {
            created.push(url);
            const tab = { id: 90, url: "https://fangguo.com/login", windowId };
            tabs.set(tab.id, tab);
            return tab;
          },
          update: async (id, patch) => {
            const tab = tabs.get(id);
            if (patch.active && tab.url.endsWith("/login")) tab.url = "https://fangguo.com/business/index";
            if (patch.url) tab.url = patch.url;
            visits.push([id, tab.url]);
            return tab;
          },
          remove: async id => { removed.push(id); tabs.delete(id); },
        },
        scripting: { executeScript: async ({ target, args }) => {
          const url = tabs.get(target.tabId).url;
          if (!args) {
            assert.equal(url, "https://fangguo.com/business/index");
            return [{ result: { login: false, authenticated: true } }];
          }
          assert.equal(dailySourceForUrl(url), "orders");
          return [{ frameId: 0, documentId: "orders-" + target.tabId, result: {
            ok: true, unchanged: true, account: "shop", records: [], total: 0, next: false,
          } }];
        } },
      };
      const report = await handleDailyMessage({ type: "pl.daily.run", windowId: 7,
        selection: { orders: ["全部"] }, startDay: "2026-11-01", endDay: "2026-11-27",
      }, { onProgress: snapshot => snapshots.push(snapshot) });
      assert.equal(report.results.orders.sections[0]?.complete, true);
      assert.deepEqual(report.results.orders.errors, []);
      assert.deepEqual(created, borrow ? [] : [orderUrl]);
      assert.deepEqual(removed, borrow ? [] : [90]);
      assert.equal(tabs.has(10), true);
      assert.equal(tabs.has(12), borrow);
      assert.equal(snapshots.some(s => s.platforms.fangguo.active.some(a => a.waitingLogin)), !borrow);
      assert.deepEqual(visits, borrow ? [] : [[90, "https://fangguo.com/business/index"], [90, orderUrl]]);
    }
  } finally { globalThis.chrome = previousChrome; }
});

test("the report uses aggregate facts and its cards link to and retry the selected sections", () => {
  const entry = { section: "待回复消息", complete: true, previousDelta: 1, added: ["secret"],
    records: [{ id: "secret", fields: { 最新消息: "customer private message" } }] };
  const state = {
    startedAt: 1, finishedAt: 2,
    plan: { chat: ["待回复消息"], funds: ["限制记录"] },
    results: { chat: { sections: [entry], errors: [] },
      funds: { sections: [], errors: [{ error: "请登录" }] } },
    report: { highlights: ["请查看待回复消息。"] },
  };
  assert.deepEqual(parseDailyHighlights('<think>内部分析</think>{"要点":["核对待回复消息"]}'), ["核对待回复消息"]);
  assert.deepEqual(parseDailyHighlights("不带结构的内部分析"), []);
  const data = dailyReportData(state);
  assert.equal(data[0].count, 1);
  assert.equal(data[1].status, "未完成");
  assert.doesNotMatch(JSON.stringify(data), /customer private message|secret|请登录/u);
  const previousDocument = globalThis.document;
  globalThis.document = new JSDOM("<article></article>").window.document;
  const action = [];
  try {
    const article = document.querySelector("article");
    renderDailyChat(article, { ...state, running: true, phase: "collect", progress: {
      current: { id: "chat", section: "待回复消息" }, done: 0, total: 2,
    } }, {});
    assert.equal(article.querySelector("progress").max, 2);
    assert.match(article.textContent, /正在查看 Temu › 客服 › 待回复消息/u);
    renderDailyChat(article, state, { onOpen: (...args) => action.push(args), onRetry: plan => action.push(plan) });
    assert.match(article.textContent, /AI 摘要/u);
    article.querySelector(".daily-issues button").click();
    [...article.querySelectorAll(".daily-issues button")].find(node => node.textContent === "重试").click();
    assert.deepEqual(action, [["chat", "待回复消息"], { funds: ["限制记录"] }]);
  } finally { globalThis.document = previousDocument; }
});

test("waits for the initial analytics shop header and refuses changes after selection", async () => {
  const previous = globalThis.chrome;
  const tab = { id: 42, windowId: 7, url: dailySources.traffic.url };
  let initial = true, changed = false;
  const calls = [];
  try {
    globalThis.chrome = {
      permissions: { contains: async () => true },
      tabs: { query: async () => [tab], create: async () => tab, get: async () => tab, remove: async () => {} },
      scripting: { executeScript: async ({ args: [args] }) => {
        assert.equal(args.expectedAccount, "Test shop");
        calls.push(args.action);
        const result = initial || (changed && args.action === "read")
          ? { ok: false, code: "account-changed", error: "shop mismatch" }
          : { ok: true, account: "Test shop", records: [{ id: "商品曝光量", fields: { 数值: "123" } }],
              total: 1, meta: { type: "metrics", date: "2026-11-21 ~ 2026-12-20" } };
        initial = false;
        return [{ frameId: 0, documentId: "doc", result }];
      } },
    };
    const read = () => readRequestedDailySections("traffic", ["近30日"], {
      expectedAccount: "Test shop", includeMetricValues: true, signal: new AbortController().signal,
    });
    const [ok] = await read();
    assert.equal(ok.points[0].value, "123");
    assert.deepEqual(calls.splice(0), ["section", "section", "read"]);
    changed = true;
    const [blocked] = await read();
    assert.equal(blocked.code, "account-changed");
    assert.equal(blocked.points, undefined);
    assert.deepEqual(calls, ["section", "read"]);
  } finally { globalThis.chrome = previous; }
});

test("home reads wait for sales to settle and preserve genuine missing values", async () => {
  const tab = { id: 42, windowId: 7, url: dailySources.home.url };
  let reads = 0;
  const api = {
    permissions: { contains: async () => true },
    tabs: { query: async () => [tab], create: async () => tab, get: async () => tab, remove: async () => {} },
    scripting: { executeScript: async ({ args: [args] }) => {
      const result = { ok: true, account: "Test shop" };
      if (args.action === "read") Object.assign(result, {
        records: [{ id: "今日销量", fields: { 数值: ++reads === 1 ? "-" : "0" } },
          { id: "近90天品质售后率", fields: { 数值: "-" } }],
        total: 2, meta: { type: "metrics" },
      });
      return [{ frameId: 0, documentId: "doc", result }];
    } },
  };
  const [summary] = await readRequestedDailySections("home", ["经营概览"], {
    api, expectedAccount: "Test shop", includeMetricValues: true, signal: new AbortController().signal,
  });
  assert.equal(reads, 3);
  assert.deepEqual(summary.points.map(row => row.value), ["0", "-"]);
});
