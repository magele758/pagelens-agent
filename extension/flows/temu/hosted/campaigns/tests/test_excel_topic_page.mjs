import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { operateTemuExcelTopics } from "../excel-topic-page.js";

const url = "https://agentseller.temu.com/activity/marketing-activity";
const day = offset => new Date(Date.now() + offset * 24 * 60 * 60_000).toISOString().slice(0, 10);
const dates = `${day(-2)} ～ ${day(2)}`;
const request = { expectedUrl: url, expectedAccount: "Sample Shop A", topics: [{ topicName: "英国马克杯专题", dates }] };

function setup() {
  const dom = new JSDOM(`<header><span class="account-info_mallInfo__X">Sample Shop A</span></header>
    <section role="dialog" id="drawer"><h2>下载导入模板</h2><h2>导入报名文件</h2>
    <div><label>* 选择专题活动主题</label> <div id="outer">0 <i></i><span class="operation-link">修改</span></div></div>
    <button id="import">开始导入</button></section>
    <section role="dialog" id="chooser" hidden><h3>选择专题活动主题</h3>
    <table><thead><tr><th></th><th>专题活动类型</th><th>活动主题</th><th>活动时间</th></tr></thead><tbody>
      <tr><td><label id="target" data-testid="beast-core-checkbox" data-checked="false"></label></td>
      <td>专题</td><td><span>英国马克杯专题</span><span>热门</span></td><td>${dates}</td></tr>
      <tr><td><input id="other" type="checkbox"></td><td>专题</td><td>英国马克杯专题</td>
      <td>${day(-1)} ～ ${day(2)}</td></tr>
    </tbody></table><span id="picked">已选：0</span><button id="confirm">确认</button><button>取消</button></section>`,
  { url, runScripts: "outside-only" });
  const { window } = dom;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  const get = id => window.document.getElementById(id);
  const invoke = window.eval(`(${operateTemuExcelTopics.toString()})`);
  let clicks = 0;
  const edit = window.document.querySelector(".operation-link");
  edit.onclick = () => { get("chooser").hidden = false; get("drawer").setAttribute("aria-hidden", "true"); };
  get("target").onclick = () => { clicks++; };
  get("import").onclick = () => assert.fail("Final import must stay untouched");
  get("confirm").onclick = () => {
    get("chooser").hidden = true;
    get("drawer").removeAttribute("aria-hidden");
    get("outer").firstChild.nodeValue = "1 ";
  };
  const run = (action, overrides = {}) => invoke({ ...request, action, ...overrides });
  return { window, get, run, clicks: () => clicks };
}

test("requires exact title and dates, waits for one selection, and keeps final import untouched", () => {
  const { window, get, run, clicks } = setup();
  assert.equal(run("open").ok, true);
  assert.equal(run("select", { topics: [{ topicName: "马克杯专题", dates }] }).ok, false);
  assert.equal(run("select", { expectedAccount: "Another seller" }).ok, false);
  assert.equal(run("select").pending, true);
  assert.equal(run("select").pending, true);
  assert.equal(clicks(), 1);
  assert.equal(get("other").checked, false);
  get("target").setAttribute("data-checked", "true");
  get("picked").textContent = "已选：1";
  assert.equal(run("select").confirmed, true);
  assert.equal(run("readback").selectedCount, 1);
  window.close();
});

test("discovers the exact available topic subset without changing any selection", () => {
  const { window, get, run, clicks } = setup();
  const topics = [{ topicName: "无匹配专题", dates }, ...request.topics,
    { topicName: "英国马克杯专题", dates: `${day(2)} ～ ${day(4)}` }];
  assert.equal(run("open", { topics }).ok, true);
  const result = run("available", { topics });
  assert.equal(result.ok, true);
  assert.equal(result.rowCount, 2);
  assert.equal(result.coverage, "visible-only");
  assert.deepEqual([...result.availableIndices], [1]);
  assert.equal(clicks(), 0);
  assert.equal(get("picked").textContent, "已选：0");
  window.close();
});

test("rejects an extra existing selection and a title outside its active window", () => {
  const { window, get, run, clicks } = setup();
  assert.equal(run("open").ok, true);
  get("other").checked = true;
  get("picked").textContent = "已选：1";
  assert.equal(run("select").ok, false);
  get("other").closest("tr").lastElementChild.textContent = `${day(2)} ～ ${day(4)}`;
  assert.equal(run("select", { topics: [{ topicName: "英国马克杯专题", dates: `${day(2)} ～ ${day(4)}` }] }).ok, false);
  assert.equal(clicks(), 0);
  window.close();
});

test("upcoming topics require an open registration and an enabled exact choice", () => {
  const { window, get, run } = setup();
  const future = `${day(2)} ～ ${day(5)}`;
  const topic = { topicName: "英国马克杯专题", dates: future };
  get("other").closest("tr").lastElementChild.textContent = future;
  assert.equal(run("open", { topics: [topic] }).ok, true);
  assert.deepEqual([...run("available", { topics: [topic] }).availableIndices], []);
  const open = { ...topic, registrationOpen: true };
  assert.deepEqual([...run("available", { topics: [open] }).availableIndices], [0]);
  get("other").disabled = true;
  assert.deepEqual([...run("available", { topics: [open] }).availableIndices], []);
  window.close();
});

test("a native row cannot stand for two requested topics", () => {
  const { window, run, clicks } = setup();
  const [topic] = request.topics;
  const topics = [topic, { ...topic, registrationOpen: true }];
  assert.equal(run("open", { topics }).ok, true);
  assert.deepEqual([...run("available", { topics }).availableIndices], []);
  assert.equal(run("select", { topics }).ok, false);
  assert.equal(clicks(), 0);
  window.close();
});

test("reads published topic dates and stock from the native activity list without clicking sign-up", () => {
  const { window, run } = setup();
  const table = window.document.createElement("table");
  table.innerHTML = `<tr><td>英国马克杯专题 NEW</td><td>${dates} （4 天）</td><td>≤ 9折</td><td>≥ 15个</td>
    <td>0</td><td><a href="#">报名</a>2 天后截止</td></tr>`;
  table.querySelector("a").onclick = () => assert.fail("Reading rules must not open the registration");
  window.document.body.append(table);
  const records = run("catalog").campaigns;
  assert.equal(records.length, 1);
  assert.equal(records[0].name, "英国马克杯专题");
  assert.equal(records[0].rules.minQuantity, 15);
  assert.equal(records[0].registrationOpen, true);
  window.close();
});

test("enumerates and confirms across a verified chooser pager while waiting for new page rows", () => {
  const { window, get, run } = setup();
  const table = get("chooser").querySelector("tbody");
  const pager = window.document.createElement("nav");
  pager.setAttribute("data-testid", "beast-core-pagination");
  pager.innerHTML = '<span>共有 2 条</span><button aria-label="上一页"></button>' +
    '<span aria-current="page">1</span><button aria-label="下一页"></button>';
  get("chooser").append(pager);
  const [previous, next] = pager.querySelectorAll("button");
  const number = pager.querySelector('[aria-current="page"]');
  const picked = new Set();
  const names = ["英国马克杯专题", "法国通勤专题"];
  let current = 1;
  function render() {
    const name = names[current - 1];
    table.innerHTML = `<tr><td><input type="checkbox"></td><td>专题</td><td>${name}</td><td>${dates}</td></tr>`;
    const checkbox = table.querySelector("input");
    checkbox.checked = picked.has(name);
    checkbox.onchange = () => {
      if (checkbox.checked) picked.add(name);
      else picked.delete(name);
      get("picked").textContent = `已选：${picked.size}`;
    };
  }
  function move(page, refresh) {
    current = page;
    number.textContent = String(page);
    previous.disabled = page === 1;
    next.disabled = page === 2;
    if (refresh) render();
  }
  previous.onclick = () => move(1, true);
  next.onclick = () => move(2, false);
  move(1, true);
  get("confirm").onclick = () => {
    get("chooser").hidden = true;
    get("drawer").removeAttribute("aria-hidden");
    get("outer").firstChild.nodeValue = `${picked.size} `;
  };
  const two = names.map(topicName => ({ topicName, dates }));
  const all = [...two, { topicName: "目录中有但不可选择", dates }];
  assert.equal(run("open", { topics: all }).ok, true);
  assert.equal(run("available", { topics: all }).pending, true);
  assert.equal(number.textContent, "2");
  assert.equal(run("available", { topics: all }).pending, true);
  assert.equal(picked.size, 0);
  render();
  const options = run("available", { topics: all });
  assert.equal(options.nativeTotal, 2);
  assert.equal(options.coverage, "complete");
  assert.deepEqual([...options.availableIndices], [0, 1]);
  assert.deepEqual([...run("available", { topics: [two[0]] }).availableIndices], [0]);
  assert.equal(number.textContent, "2");
  assert.equal(run("select", { topics: all }).ok, false);
  assert.equal(run("select", { topics: two }).pending, true);
  assert.deepEqual([...picked], ["法国通勤专题"]);
  assert.equal(run("select", { topics: two }).pending, true);
  assert.equal(number.textContent, "1");
  assert.equal(run("select", { topics: two }).pending, true);
  assert.equal(run("select", { topics: two }).confirmed, true);
  assert.equal(run("readback", { topics: two }).selectedCount, 2);
  assert.deepEqual([...picked], ["法国通勤专题", "英国马克杯专题"]);
  window.close();
});

test('a complete picker distinguishes missing names, other dates and disabled exact choices',()=>{
  const {window,run,get}=setup();
  assert.equal(run('open').ok,true);
  const topics=[...request.topics,{topicName:'仅其他报名入口',dates},
    {topicName:'英国马克杯专题',dates:day(-4)+' ～ '+day(2)}];
  assert.equal(run('available',{topics}).unavailable.length,0);
  const label=window.document.createElement('span');
  label.textContent='共 2 条';get('chooser').append(label);
  get('target').setAttribute('aria-disabled','true');
  const result=run('available',{topics});
  assert.equal(result.coverage,'complete');
  assert.equal(result.selectableCount, 1);
  assert.deepEqual(Array.from(result.unavailable,x=>[x.index,x.reason]),[[0,'disabled'],[1,'not-in-picker'],[2,'different-period']]);
  window.close();
});

test("a native scrolling tbody with no paging proves absence only after the same rows reach a stable bottom", () => {
  const { window, get, run, clicks } = setup();
  const chooser = get("chooser");
  const table = chooser.querySelector("table");
  const holder = window.document.createElement("div");
  holder.className = "TB_body_5";
  table.before(holder);
  const scroller = window.document.createElement("div");
  scroller.style.overflowY = "scroll";
  holder.append(scroller);
  scroller.append(table);
  table.className = "TB_tableWrapper_5";
  Object.defineProperties(scroller, { clientHeight: { value: 40 }, scrollHeight: { value: 100 } });
  scroller.getBoundingClientRect = () => ({ top: 40, bottom: 80 });
  [...table.tBodies[0].rows].forEach((row, i) => {
    row.getBoundingClientRect = () => ({ top: 40 + i * 50 - scroller.scrollTop,
      bottom: 90 + i * 50 - scroller.scrollTop });
  });
  const realNow = Date.now();
  window.Date.now = () => realNow;
  const topics = [...request.topics, { topicName: "不存在", dates }];
  run("open", { topics });
  assert.equal(run("available", { topics }).pending, true);
  assert.equal(scroller.scrollTop, 60);
  assert.equal(run("available", { topics }).pending, true);
  window.Date.now = () => realNow + 1800;
  const read = run("available", { topics });
  assert.equal(read.coverage, "complete");
  assert.equal(read.coverageSource, "static-table");
  assert.equal(read.selectableCount, 2);
  assert.equal(read.nativeTotal, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(read.unavailable)), [{index:1, reason:"not-in-picker"}]);
  assert.equal(scroller.scrollTop, 0);
  assert.equal(clicks(), 0);
  holder.className = "virtualized";
  assert.equal(run("available", { topics }).coverage, "visible-only");
  window.close();
});
