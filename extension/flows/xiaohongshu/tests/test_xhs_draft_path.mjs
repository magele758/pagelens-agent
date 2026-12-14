import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { executeXhsOutreachAction } from "../page-extractors.js";
import { applyXhsRemotePayload } from "../remote-config.js";
import { XHS_ORIGIN } from "../routes.js";
import { runXhsOutreach } from "../runtime.js";

test("同一用户的私信演练与受控预填内容一致，均不发送、不记账、不回写 CRM", async t => {
  const lead = {
    userId: "draftUser01", nickname: "小林", role: "commenter", topic: "跨境运营自动化",
    profileUrl: XHS_ORIGIN + "/user/profile/draftUser01",
  };
  const config = {
    channel: "dm", realSendEnabled: true, executionMode: "prefill_only",
    templates: ["{nickname}你好，看到你在关注{topic}。上架、做图和整理广告报表，哪一步最费时间？"],
  };
  const dom = new JSDOM(`
    <textarea id="content-textarea" placeholder="写评论"></textarea>
    <section class="chat-panel" data-peer-id="draftUser01">
      <div class="chat-input"><textarea id="dm" placeholder="发消息"></textarea><button>发送</button></div>
    </section>
  `, { url: lead.profileUrl, runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const dm = document.querySelector("#dm");
  const sends = t.mock.fn();
  document.querySelector("button").addEventListener("click", sends);
  const tab = { id: 7, url: lead.profileUrl, active: true, status: "complete" };
  const opts = {
    leads: [lead], tab,
    now: () => new Date(2026, 5, 15, 12).getTime(),
    requireHost: async () => "", sleep: async () => {},
    storage: { get: async () => ({}), set: t.mock.fn() },
    onVerifiedSend: t.mock.fn(),
    tabs: { get: t.mock.fn(async () => tab), create: async () => assert.fail("不应新开标签页") },
    scripting: {
      // 像浏览器注入一样，在独立页面上下文中执行实际的自包含函数。
      executeScript: t.mock.fn(async ({ func, args }) => {
        const run = dom.window.eval(`(${func.toString()})`);
        return [{ result: await run(...args) }];
      }),
    },
  };

  const pilot = applyXhsRemotePayload(config, null, { allowPrefill: false, allowLiveSend: false });
  const preview = await runXhsOutreach({ ...opts, config: pilot.config });
  assert.equal(preview.mode, "dry_run");
  assert.equal(preview.results[0].status, "dry_run_ready");
  assert.equal(preview.results[0].message, "小林你好，看到你在关注跨境运营自动化。上架、做图和整理广告报表，哪一步最费时间？");
  assert.equal(opts.tabs.get.mock.callCount(), 0);
  assert.equal(opts.scripting.executeScript.mock.callCount(), 0);
  assert.equal(dm.value, "");

  // 仅模拟独立获准预填的环境，使用同一份虚拟用户和内存台账。
  const draft = await runXhsOutreach({ ...opts, config, confirmLiveSend: true });
  assert.equal(draft.mode, "prefill_only");
  assert.equal(draft.results[0].status, "prefilled", draft.results[0].error);
  const actions = opts.scripting.executeScript.mock.calls
    .map(call => call.arguments[0]).filter(script => script.func === executeXhsOutreachAction);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].args[0].mode, "prefill_only");
  assert.equal(actions[0].args[0].targetUserId, lead.userId);
  assert.equal(dm.value, preview.results[0].message);
  assert.equal(document.querySelector("#content-textarea").value, "");
  assert.equal(preview.summary.sent + draft.summary.sent, 0);
  assert.equal(sends.mock.callCount(), 0);
  assert.equal(opts.storage.set.mock.callCount(), 0);
  assert.equal(opts.onVerifiedSend.mock.callCount(), 0);
});
