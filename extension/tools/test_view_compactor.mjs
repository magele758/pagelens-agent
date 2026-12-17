import assert from "node:assert/strict";
import {
  DEFAULT_VIEW_COMPACT_CONFIG,
  createKernelViewPreparer,
  estimateSessionMessagesTokens,
} from "../lib/agent/view-compactor.js";
import { readArtifactPage } from "../lib/agent/artifact-store.js";

const MARKER = "表头甲乙丙";
const TABLE = MARKER.repeat(1600);
assert.equal(TABLE.length, 8000);

assert.equal(DEFAULT_VIEW_COMPACT_CONFIG.triggerRatio, 0.6);
assert.equal(DEFAULT_VIEW_COMPACT_CONFIG.targetRatio, 0.5);
assert.equal(DEFAULT_VIEW_COMPACT_CONFIG.keepRecentSubstantive, 6);
assert.equal(DEFAULT_VIEW_COMPACT_CONFIG.lazyArchiveThresholdChars, 800);
console.log("PASS: DEFAULT_VIEW_COMPACT_CONFIG ratios");

function assistantCall(id, input) {
  return {
    role: "assistant",
    parts: [{ type: "tool_call", toolCallId: id, name: "extract_page", input }],
  };
}

function toolResult(id, content) {
  return {
    role: "tool",
    parts: [{ type: "tool_result", toolCallId: id, name: "extract_page", ok: true, content }],
  };
}

function assistantText(text) {
  return { role: "assistant", parts: [{ type: "text", text }] };
}

{
  const content = TABLE;
  const messages = [
    { role: "user", parts: [{ type: "text", text: "读这张表" }] },
    assistantCall("below-1", { url: "https://seller.example/a" }),
    toolResult("below-1", content),
    assistantText("已阅读"),
  ];
  const budget = 24000;
  const tokens = estimateSessionMessagesTokens(messages);
  assert.ok(tokens < 0.6 * budget, `below-budget tokens ${tokens} should be < ${0.6 * budget}`);
  const preparer = createKernelViewPreparer({
    sessionId: "below",
    getHistoryBudgetTokens: () => budget,
  });
  const out = await preparer({ id: "below" }, messages);
  assert.equal(out, messages);
  assert.equal(JSON.stringify(out), JSON.stringify(messages));
  assert.equal(out[2].parts[0].content, content);
  assert.equal(out[2].parts[0].content, messages[2].parts[0].content);
  console.log("PASS: below 60% budget returns the same messages");
}

{
  const filler = "丙".repeat(220);
  assert.ok(filler.length >= 200 && filler.length < 500);
  const messages = [{ role: "user", parts: [{ type: "text", text: "整理旧表" }] }];
  messages.push(assistantCall("old", { url: "https://seller.example/old" }));
  messages.push(toolResult("old", TABLE));
  const oldMsg = messages.length - 1;
  for (let i = 1; i <= 6; i += 1) {
    messages.push(assistantCall(`keep-${i}`, { url: `https://seller.example/k${i}` }));
    messages.push(toolResult(`keep-${i}`, filler + i));
  }
  messages.push(assistantText("旧结果已用完"));
  const running = `${MARKER}运行中${"丁".repeat(800)}`;
  messages.push(assistantCall("run", { url: "https://seller.example/run" }));
  messages.push(toolResult("run", running));
  const runMsg = messages.length - 1;

  const tokens = estimateSessionMessagesTokens(messages);
  const budget = Math.floor(tokens / 0.6);
  assert.ok(tokens >= 0.6 * budget, `fold tokens ${tokens} budget ${budget}`);

  const originalTable = messages[oldMsg].parts[0].content;
  const originalRunning = messages[runMsg].parts[0].content;
  const preparer = createKernelViewPreparer({
    sessionId: "fold",
    getHistoryBudgetTokens: () => budget,
  });
  const out = await preparer({ id: "fold" }, messages);

  assert.equal(messages[oldMsg].parts[0].content, originalTable);
  assert.equal(originalTable.length, 8000);
  assert.equal(out[runMsg], messages[runMsg]);
  assert.equal(out[runMsg].parts[0].content, originalRunning);

  const folded = out[oldMsg].parts[0].content;
  assert.notEqual(folded, originalTable);
  assert.ok(folded.length <= 280, `folded length ${folded.length}: ${folded}`);
  assert.ok(folded.includes("pl.art."), folded);
  const handle = folded.match(/pl\.art\.art_[a-zA-Z0-9_-]+/)?.[0];
  assert.ok(handle, `public handle missing: ${folded}`);
  const page = await readArtifactPage({ handle, page: 1 });
  assert.equal(page.ok, true, page.error || "readArtifactPage failed");
  assert.ok(page.content.includes(MARKER), "archived page lost the table marker");
  console.log("PASS: old consumed table folds to pl.art. stub; running result stays");
}

{
  const chromeLoop = await import("../lib/agent/chrome-loop-tools.js");
  const { assessChromeToolRepeat, createChromeToolGate, applyReadRepeatGuard } = chromeLoop;
  assert.equal(typeof createChromeToolGate, "function");
  assert.equal(typeof assessChromeToolRepeat, "function", "assessChromeToolRepeat is not exported");

  const rawArgs = JSON.stringify({ url: "https://seller.example/a" });
  const call = (id) => ({
    role: "assistant",
    tool_calls: [{ id, type: "function", function: { name: "extract_page", arguments: rawArgs } }],
  });
  const result = (id) => ({ role: "tool", tool_call_id: id, content: `extracted ${id}` });
  const history = [call("c1"), result("c1"), call("c2"), result("c2")];
  const gate = createChromeToolGate();
  const assessed = assessChromeToolRepeat(gate, { name: "extract_page", rawArgs, history });
  const decision = typeof assessed === "string" ? assessed : assessed?.decision;
  assert.notEqual(decision, "allow", `expected a repeat block, got ${JSON.stringify(assessed)}`);

  if (typeof applyReadRepeatGuard === "function") {
    const traceSteps = [];
    const third = { id: "c3", name: "extract_page", arguments: rawArgs };
    const gated = applyReadRepeatGuard({ gate: createChromeToolGate(), calls: [third], history, traceSteps });
    assert.ok(traceSteps.some((step) => step && step.type === "repeat"), JSON.stringify(traceSteps));
    const allowed = Array.isArray(gated?.allowed) ? gated.allowed : Array.isArray(gated) ? gated : [];
    assert.equal(allowed.some((item) => item && (item.id === "c3" || item.toolCallId === "c3")), false);
    console.log("PASS: applyReadRepeatGuard blocks the third extract_page");
  }

  console.log("PASS: assessChromeToolRepeat blocks the third identical extract_page");
}

console.log("PASS: test_view_compactor");
