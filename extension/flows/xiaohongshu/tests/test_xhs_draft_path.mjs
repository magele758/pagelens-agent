import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { prefillXhsChatDraft } from "../dm-draft.js";
import { XHS_ORIGIN, xhsChatUrl } from "../routes.js";
import { runXhsOutreach } from "../runtime.js";
import { XHS_OUTREACH_LEDGER_KEY } from "../outreach-policy.js";

const lead = {
  userId: "draftUser01", nickname: "小林", role: "commenter", topic: "跨境运营自动化",
  profileUrl: XHS_ORIGIN + "/user/profile/draftUser01",
};
const config = {
  channel: "dm", realSendEnabled: false, executionMode: "dry_run",
  templates: ["{nickname}你好，看到你在关注{topic}。上架、做图和整理广告报表，哪一步最费时间？"],
};
const href = XHS_ORIGIN + "/chat?openUid=draftUser01";
const message = "小林你好，看到你在关注跨境运营自动化。上架、做图和整理广告报表，哪一步最费时间？";
const confirmation = { userId: lead.userId, nickname: lead.nickname, message };

function fixture(t) {
  const dom = new JSDOM(`
    <textarea id="content-textarea" placeholder="写评论"></textarea>
    <section class="xhs-im-chat-window">
      <div class="xhs-im-chat-window__header-name">小林</div>
      <div class="xhs-im-input-bar-editor" contenteditable="true"></div><button>发送</button>
    </section>
  `, { url: href, runScripts: "outside-only", pretendToBeVisual: true });
  const doc = dom.window.document;
  const editor = doc.querySelector(".xhs-im-input-bar-editor");
  const events = [];
  for (const type of ["input", "click", "keydown", "submit"]) doc.addEventListener(type, e => events.push(e.type));
  const source = { id: 7, windowId: 2, url: lead.profileUrl, active: true, status: "complete" };
  const chat = { ...source, id: 9, url: href, active: false };
  const open = [source];
  const activate = () => { source.active = false; chat.active = true; return chat; };
  const tabs = {
    query: t.mock.fn(async () => open),
    get: async id => open.find(tab => tab.id === id),
    update: t.mock.fn(async (id, flags) => {
      assert.equal(id, chat.id);
      assert.deepEqual(flags, { active: true });
      return activate();
    }),
    create: t.mock.fn(async args => {
      assert.deepEqual(args, { windowId: 2, url: href, active: true });
      open.push(chat);
      return activate();
    }),
  };
  const scripting = {
    executeScript: t.mock.fn(async ({ target, func, args }) => {
      assert.deepEqual(target, { tabId: 9 });
      assert.equal(func, prefillXhsChatDraft);
      assert.equal(args[0].targetUserId, lead.userId);
      assert.equal(args[0].message, message);
      const run = dom.window.eval(`(${func.toString()})`);
      return [{ result: await run(...args) }];
    }),
  };
  const opts = {
    leads: [lead], config, tab: source, tabs, scripting, pacer: { run: (_, fn) => fn() },
    now: () => new Date(2026, 5, 15, 12).getTime(), requireHost: async () => "",
    storage: { get: async () => ({}), set: t.mock.fn() }, onVerifiedSend: t.mock.fn(),
  };
  const draft = overrides => runXhsOutreach({ ...opts, confirmedDmDraft: confirmation, ...overrides });
  t.after(() => {
    assert.equal(opts.storage.set.mock.callCount(), 0);
    assert.equal(opts.onVerifiedSend.mock.callCount(), 0);
    assert.equal(doc.querySelector("textarea").value, "");
    assert.ok(events.every(type => type === "input"));
    dom.window.close();
  });
  return { editor, events, source, chat, open, tabs, scripting, opts, draft };
}

test("演练完全只读；单人确认在同一窗口新建目标私信页，回读原文，不发消息、不记账、不回写 CRM", async t => {
  const { opts, draft, editor, events, tabs, scripting, source } = fixture(t);
  const preview = await runXhsOutreach(opts);
  assert.equal(preview.results[0].status, "dry_run_ready");
  assert.equal(preview.results[0].message, message);
  assert.equal(tabs.query.mock.callCount(), 0);
  assert.equal(scripting.executeScript.mock.callCount(), 0);
  const receipt = await draft();
  assert.equal(receipt.mode, "prefill_only");
  assert.equal(receipt.realSendEnabled, false);
  assert.equal(receipt.summary.prefilled, 1, receipt.error);
  assert.equal(receipt.summary.sent, 0);
  assert.equal(receipt.results[0].url, href);
  assert.equal(receipt.results[0].unchanged, false);
  assert.equal(editor.textContent, preview.results[0].message);
  assert.equal(source.url, lead.profileUrl);
  assert.equal(tabs.update.mock.callCount(), 0);
  assert.equal(tabs.create.mock.callCount(), 1);
  assert.deepEqual(events, ["input"]);
});

test("已有相同草稿时复用标签，不刷新、不重复写；原有本地预填模式也走独立聊天页", async t => {
  const { draft, editor, chat, open, tabs, opts, events } = fixture(t);
  open.push(chat);
  editor.textContent = message;
  const receipt = await draft();
  assert.equal(receipt.results[0].unchanged, true);
  assert.equal(tabs.update.mock.callCount(), 1);
  assert.equal(tabs.create.mock.callCount(), 0);
  editor.textContent = "";
  const previous = await runXhsOutreach({
    ...opts, tab: chat, confirmLiveSend: true,
    config: { ...config, realSendEnabled: true, executionMode: "prefill_only" },
  });
  assert.equal(previous.summary.prefilled, 1, previous.error);
  assert.equal(editor.textContent, message);
  assert.deepEqual(events, ["input"]);
});

test("演练后用户或文案变化、混入实发、多人、冷却及无权限均不得打开私信", async t => {
  const { draft, tabs } = fixture(t);
  for (const overrides of [
    { leads: [lead, lead] }, { config: { ...config, realSendEnabled: true } },
    { config: { ...config, executionMode: "live_send" } }, { confirmLiveSend: true },
    { config: { ...config, executionMode: "prefill_only" } },
    { config: { ...config, channel: "comment_reply" } },
    { config: { ...config, templates: ["另一条私信"] } },
    { leads: [{ ...lead, userId: "otherUser" }] }, { leads: [{ ...lead, nickname: "其他人" }] },
  ]) await assert.rejects(draft(overrides), /重新演练|仅可/);
  const cold = await draft({ storage: { get: async () => ({
    [XHS_OUTREACH_LEDGER_KEY]: { reachedUsers: { [lead.userId]: { cooldownUntil: 2e12, lastMode: "live_send" } }, entries: [] },
  }) } });
  assert.equal(cold.results[0].status, "skipped_cooldown");
  assert.equal((await draft({ requireHost: async () => "拒绝访问" })).executed, false);
  assert.equal(tabs.query.mock.callCount(), 0);
});

test("拒绝无效 ID、主页冲突、多标签歧义与来源标签切换", async t => {
  for (const profileUrl of ["https://example.org/user/profile/draftUser01", "/user/profile/otherUser", "/user/profile/draftUser01-other"]) {
    assert.throws(() => xhsChatUrl({ ...lead, profileUrl }), /不一致/);
  }
  assert.throws(() => xhsChatUrl({ userId: "foo&openUid=other" }), /无效/);
  assert.equal(xhsChatUrl({ ...lead, profileUrl: lead.profileUrl + "?source=test" }), href);
  const { draft, tabs, chat, open } = fixture(t);
  open.push(chat, { ...chat, id: 10 });
  assert.match((await draft()).error, /多个/);
  assert.equal(tabs.update.mock.callCount(), 0);
  open.pop();
  open[0].active = false;
  assert.match((await draft()).error, /来源标签已切换/);
  assert.equal(tabs.update.mock.callCount(), 0);
  assert.equal(tabs.create.mock.callCount(), 0);
});

test("其他窗口的同一用户会话保持原样，在来源窗口新建私信页", async t => {
  const { draft, tabs, open, chat } = fixture(t);
  const other = { ...chat, id: 44, windowId: 4 };
  open.push(other);
  const receipt = await draft();
  assert.equal(receipt.summary.prefilled, 1, receipt.error);
  assert.equal(tabs.update.mock.callCount(), 0);
  assert.equal(tabs.create.mock.callCount(), 1);
  assert.equal(other.active, false);
});

test("探测完成后切换标签或中止不会写入；回执异常不报成功", async t => {
  for (const event of ["switch", "abort", "bad-receipt", "pending"]) {
    const { draft, chat, editor } = fixture(t);
    const controller = new AbortController();
    let calls = 0;
    const result = draft({ signal: controller.signal, scripting: { async executeScript({ args: [arg] }) {
      calls++;
      if (!arg.probeOnly) return [{ result: { ok: true, sent: true, prefilled: true } }];
      if (event === "switch") chat.active = false;
      if (event === "pending") chat.pendingUrl = lead.profileUrl;
      if (event === "abort") controller.abort();
      return [{ result: { ok: true, ready: true, sent: false } }];
    } } });
    if (event === "abort") await assert.rejects(result, { name: "AbortError" });
    else assert.equal((await result).ok, false);
    assert.equal(calls, event === "bad-receipt" ? 2 : 1);
    assert.equal(editor.textContent, "");
  }
});
