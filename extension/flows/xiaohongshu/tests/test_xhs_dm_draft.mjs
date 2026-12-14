import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { prefillXhsChatDraft } from "../dm-draft.js";

const userId = "abcd12340000000012345678";
const url = `https://www.xiaohongshu.com/chat?openUid=${userId}`;
const message = "你好，我想了解 <A> & B。你更关心哪一项？";
const chat = `
  <div class="xhs-im-chat-window__header-name">小林</div>
  <div class="xhs-im-input-bar-editor" contenteditable="true"><br></div>
  <button>发送</button>`;

function fixture(t, body = chat) {
  const dom = new JSDOM(`
    <textarea placeholder="写评论"></textarea>
    <div class="xhs-im-conv-item__name">小林</div>
    <section>${body}</section>`, { url, pretendToBeVisual: true, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const events = [];
  for (const type of ["input", "keydown", "keyup", "keypress", "click", "submit"]) {
    document.addEventListener(type, e => events.push([e.type, e.target, e.data]), true);
  }
  const run = dom.window.eval(`(${prefillXhsChatDraft.toString()})`);
  return {
    dom, document, events,
    header: document.querySelector(".xhs-im-chat-window__header-name"),
    editor: document.querySelector(".xhs-im-input-bar-editor"),
    draft: options => run({ targetUserId: userId, targetNickname: "小林", message, timeoutMs: 0, ...options }),
  };
}

test("独立私信会话只写一次纯文本，不触发按键、点击、提交或重复写入", async t => {
  const { document, editor, events, draft } = fixture(t, chat + `<div hidden>${chat}</div>`);
  const result = await draft();
  assert.deepEqual({ ...result }, { ok: true, prefilled: true, sent: false, unchanged: false });
  assert.equal(editor.textContent, message);
  assert.equal(editor.childElementCount, 0);
  assert.equal(document.querySelector("textarea").value, "");
  editor.blur();
  assert.deepEqual({ ...await draft() }, { ok: true, prefilled: true, sent: false, unchanged: true });
  assert.notEqual(document.activeElement, editor);
  assert.deepEqual(events, [["input", editor, message]]);
});

test("探测等待空白标题和编辑器异步就绪，不聚焦、不预填", async t => {
  const { document, events, draft } = fixture(t, "");
  setTimeout(() => { document.querySelector("section").innerHTML = chat; }, 20);
  const result = await draft({ probeOnly: true, timeoutMs: 1500 });
  assert.deepEqual({ ...result }, { ok: true, ready: true, sent: false });
  assert.equal(document.activeElement, document.body);
  assert.equal(document.querySelector(".xhs-im-input-bar-editor").textContent, "");
  assert.equal(events.length, 0);
  document.querySelector(".xhs-im-chat-window__header-name").textContent = "小李";
  assert.match((await draft()).error, /昵称/);
  assert.equal(events.length, 0);
});

test("拒绝错人、重复参数、错误域名和非独立私信页", async t => {
  const { dom, editor, events, draft } = fixture(t);
  for (const other of [
    url + "&openUid=bad", url + "#other", url.replace(userId, "other"),
    url.replace("/chat", "/chatting"), url.replace("https:", "http:"),
    url.replace("www.", ""), url.replace("www.", "www.xiaohongshu.com.bad."),
  ]) {
    dom.reconfigure({ url: other });
    assert.match((await draft()).error, /地址/);
  }
  dom.reconfigure({ url });
  assert.match((await draft({ targetNickname: "小" })).error, /昵称/);
  assert.equal((await draft({ targetNickname: "  " })).ok, false);
  assert.equal((await draft({ targetUserId: userId + "#test" })).ok, false);
  assert.equal((await draft({ message: " " })).ok, false);
  editor.parentElement.dataset.peerId = "anotherUser";
  assert.match((await draft()).error, /ID/);
  assert.equal(events.length, 0);
});

test("没有唯一可见的指定标题和可编辑私信框时不回退到公开评论", async t => {
  const { document, editor, header, events, draft } = fixture(t);
  for (const el of [editor, header]) {
    el.style.display = "none";
    assert.equal((await draft()).ok, false);
    el.style.display = "";
    const extra = el.cloneNode(true);
    el.after(extra);
    assert.match((await draft()).error, /多个/);
    extra.remove();
  }
  editor.setAttribute("contenteditable", "false");
  assert.equal((await draft()).ok, false);
  editor.remove();
  assert.equal((await draft()).ok, false);
  assert.equal(document.querySelector("textarea").value, "");
  assert.equal(events.length, 0);
});

test("两个不同会话里各有一个可见标题和一个可见编辑器时拒绝写入", async t => {
  const { events, draft } = fixture(t, `
    <div class="xhs-im-chat-window"><div class="xhs-im-chat-window__header-name">小林</div></div>
    <div class="xhs-im-chat-window"><div class="xhs-im-input-bar-editor" contenteditable="true"></div></div>`);
  assert.match((await draft()).error, /同一会话/);
  assert.equal(events.length, 0);
});

test("保护其他草稿、空白字符和图片表情", async t => {
  const { editor, events, draft } = fixture(t);
  for (const html of ["其他草稿", " ", '<img alt="表情">', "<span>草稿</span>"]) {
    editor.innerHTML = html;
    assert.match((await draft()).error, /已有其他草稿/);
    assert.equal(editor.innerHTML, html);
  }
  assert.equal(events.length, 0);
});

test("聚焦导致异步草稿恢复或输入框失焦时拒绝写入", async t => {
  const { editor, events, draft } = fixture(t);
  editor.addEventListener("focus", () => { editor.textContent = "恢复的手写草稿"; }, { once: true });
  assert.match((await draft()).error, /其他草稿/);
  assert.equal(editor.textContent, "恢复的手写草稿");
  editor.blur();
  editor.textContent = "";
  editor.addEventListener("focus", () => editor.blur(), { once: true });
  assert.match((await draft()).error, /聚焦/);
  assert.equal(events.length, 0);
});

test("重绘替换编辑器、切换会话或清空内容均不可误报预填成功", async t => {
  for (const mutate of [
    ({ editor }) => editor.replaceWith(editor.cloneNode(true)),
    ({ header }) => { header.textContent = "小李"; },
    ({ editor }) => { editor.textContent = ""; },
    ({ dom }) => dom.reconfigure({ url: url.replace(userId, "anotherUser") }),
  ]) {
    const f = fixture(t);
    f.editor.addEventListener("input", () => setTimeout(() => mutate(f), 20));
    const result = await f.draft();
    assert.equal(result.ok, false);
    assert.equal(result.sent, false);
    assert.equal(f.events.length, 1);
  }
});

test("登录、验证、限流与切换后台时不预填", async t => {
  const { document, events, draft } = fixture(t);
  for (const [html, kind] of [
    ['<div class="login-modal"></div>', "login"],
    ['<div class="captcha-container"></div>', "captcha"],
    ['<div role="alert">操作频繁</div>', "throttle"],
  ]) {
    document.body.insertAdjacentHTML("beforeend", html);
    assert.equal((await draft()).riskSignal?.kind, kind);
    document.body.lastElementChild.remove();
  }
  Object.defineProperty(document, "hidden", { value: true });
  assert.match((await draft()).error, /后台/);
  assert.equal(events.length, 0);
});
