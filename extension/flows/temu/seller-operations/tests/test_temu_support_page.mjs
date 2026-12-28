import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { operateTemuSupport } from "../support-page.js";

const url = "https://agentseller.temu.com/goods/list";
const account = "测试店铺";
const item = "901234567890";
const other = "801234567890";
const reason = "经营/库存策略下架";
const nonce = "9c70ad54-d704-4c6c-bd44-cf15a25706a4";

function fixture(operation) {
  const delist = operation === "delist";
  const label = delist ? "商品下架" : "价格刷新";
  const link = delist ? "发商品" : "发SKU信息";
  const prompt = delist ? "请发送商品信息给客服核实。" : "请发送SKU信息给客服查询。";
  const idType = delist ? "SKC" : "SKU";
  const completed = delist ? "您好，该商品已下架。" : "价格已刷新。";
  const response = id => `【${idType} ID：${id}】：${completed}`;
  const state = { submissions: 0, oldLinkClicks: 0, toolClicks: 0, queries: 0 };
  const dom = new JSDOM(`<header><span class="account-info_mallInfo__test">${account}</span>
    <button id="support">客服</button><button id="contact" hidden>联系官方客服</button></header>
    <main hidden><button id="tools">自助工具</button><button id="tool" hidden>${label}</button>
    <section id="history"><p>${response(item)}</p><p>${prompt}</p><a id="older">${link}</a></section>
    <section id="dialog" hidden></section></main>`, { url, pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const element = name => doc.getElementById(name);
  const addMessage = (id = item) => element("history").append(Object.assign(doc.createElement("p"), { textContent: response(id) }));
  // JSDOM does not run layout. Match explicit visibility attributes.
  win.Element.prototype.getClientRects = function () { return this.closest("[hidden]") ? [] : [{}]; };
  const old = { window: globalThis.window, location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  Object.assign(globalThis, { window: win, location: win.location, document: doc, getComputedStyle: win.getComputedStyle.bind(win) });
  element("support").onclick = () => { element("contact").hidden = false; };
  element("contact").onclick = () => { doc.querySelector("main").hidden = false; };
  element("tools").onclick = () => { element("tool").hidden = false; };
  element("older").onclick = () => state.oldLinkClicks++;
  element("tool").onclick = () => {
    state.toolClicks++;
    const wrapper = doc.createElement("p");
    wrapper.textContent = prompt;
    const next = doc.createElement("a");
    next.textContent = link;
    next.onclick = () => openForm();
    element("history").append(wrapper, next);
  };
  function openForm() {
    const form = element("dialog");
    form.hidden = false;
    if (delist) {
      form.innerHTML = `<h2>发送下架商品信息</h2>
        <div><label>商品ID</label><input id="item" placeholder="请输入完整SKC ID"></div>
        <div id="reasonField"><label>下架原因</label><div id="reason" role="combobox" aria-expanded="false">请选择</div></div>
        <button id="submit">申请下架</button><button>取消</button>`;
      element("reason").onclick = () => {
        element("reason").setAttribute("aria-expanded", "true");
        form.insertAdjacentHTML("beforeend", `<div role="listbox"><div role="option">${reason}</div><div role="option">亏损下架</div></div>`);
        form.querySelector("[role=option]").onclick = () => {
          element("reason").textContent = reason;
          element("reason").setAttribute("aria-expanded", "false");
          form.querySelector("[role=listbox]").remove();
        };
      };
      element("submit").onclick = () => { state.submissions++; form.hidden = true; };
    } else {
      form.innerHTML = `<h2>请选择要咨询的商品</h2><input id="item" placeholder="请输入完整的SKU ID"><button id="search">查询</button><div id="results"></div>`;
      element("search").onclick = () => { state.queries++; };
    }
  }
  return {
    actions: (action, overrides) => operateTemuSupport({
      expectedUrl: url, expectedAccount: account, nonce, operation, idType, itemId: item,
      ...(delist && { reason }), action, ...overrides,
    }),
    setPriceResult(id) {
      element("results").innerHTML = `<article><span>SKU ID：${id}</span><button id="consult">咨询</button></article>`;
      element("consult").onclick = () => { state.submissions++; element("dialog").hidden = true; };
    },
    addMessage,
    state,
    close() { dom.window.close(); Object.assign(globalThis, old); },
  };
}

function open(operate) {
  for (const action of ["open-support", "open-contact", "open-tools", "choose-tool", "open-form", "fill-id"])
    assert.equal(operate(action).ok, true, action);
}

test("delists once when the selected reason and ID match, then waits for a new same-item receipt", t => {
  const scenario = fixture("delist");
  const run = scenario.actions;
  t.after(scenario.close);
  assert.equal(run("open-support", { expectedAccount: "另一个店铺" }).code, "shop-changed");
  open(run);
  assert.equal(run("inspect").idFilled, true);
  assert.equal(run("open-reason").clicked, true);
  assert.equal(run("submit", { allowMutation: true }).pending, true, "A visible option is not a selected reason");
  assert.equal(run("choose-reason").clicked, true);
  assert.equal(run("inspect").reasonSelected, true);
  assert.equal(run("submit").code, "review-required");
  assert.equal(run("submit", { allowMutation: true }).clicked, true);
  assert.equal(run("submit", { allowMutation: true }).code, "already-requested");
  assert.equal(run("receipt").pending, true);
  scenario.addMessage(other);
  assert.equal(run("receipt").pending, true);
  scenario.addMessage();
  assert.equal(run("receipt").status, "verified");
  assert.deepEqual(scenario.state, { submissions: 1, oldLinkClicks: 0, toolClicks: 1, queries: 0 });
});

test("refreshes only the exact SKU result from the current query", t => {
  const scenario = fixture("price-refresh");
  const run = scenario.actions;
  t.after(scenario.close);
  open(run);
  scenario.setPriceResult(item);
  assert.equal(run("submit", { allowMutation: true }).pending, true, "A prior result cannot be submitted");
  assert.equal(run("query-price").clicked, true);
  assert.equal(run("submit", { allowMutation: true }).pending, true, "The old matching card stays gated during the query");
  scenario.setPriceResult(other);
  assert.equal(run("inspect").priceResult, false);
  assert.equal(run("submit", { allowMutation: true }).pending, true);
  scenario.setPriceResult(item);
  assert.equal(run("inspect").priceResult, true);
  assert.equal(run("submit", { allowMutation: true }).clicked, true);
  assert.equal(run("receipt").pending, true);
  scenario.addMessage();
  assert.equal(run("receipt").status, "verified");
  assert.deepEqual(scenario.state, { submissions: 1, oldLinkClicks: 0, toolClicks: 1, queries: 1 });
});

test("selects the official price refresh panel once when the hover menu duplicates the same actions", t => {
  const f = fixture("price-refresh");
  t.after(f.close);
  const panel = document.createElement("aside");
  const menu = "<div><button>商品下架</button><button>商品发布到站点</button><button>价格刷新</button><button>商品站点/信息异常查询</button></div>";
  panel.innerHTML = "<h3>自助工具</h3>" + menu;
  const tool = document.getElementById("tool");
  panel.querySelectorAll("button")[2].replaceWith(tool);
  tool.hidden = false;
  const main = document.querySelector("main");
  main.append(panel);
  main.insertAdjacentHTML("beforeend", menu);
  main.hidden = false;
  document.getElementById("tools").onclick = () => { throw Error("menu already open"); };
  assert.equal(f.actions("open-tools").clicked, false);
  assert.equal(f.actions("choose-tool").ok, true);
  assert.equal(f.actions("choose-tool").ok, true);
  assert.equal(f.state.toolClicks, 1);
  assert.equal(f.actions("open-form").ok, true);
  assert.equal(f.state.oldLinkClicks, 0);
  assert.equal(f.state.submissions, 0);
});

test("a matching old chat message is not a service menu", t => {
  const f = fixture("price-refresh");
  t.after(f.close);
  document.querySelector("main").hidden = false;
  document.getElementById("history").insertAdjacentHTML("afterbegin", "<div>价格刷新</div>");
  assert.notEqual(f.actions("choose-tool").clicked, true);
  assert.equal(f.actions("open-tools").clicked, true);
  assert.equal(f.state.toolClicks, 0);
});
