import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createAgentTools } from "../lib/agent/tools.js";
import { loadTabPack } from "../lib/page-pack.js";
import { PDF_MAX_CHARS } from "../lib/pdf-text.js";

test("full article extraction reads past the preview from the original tab", async t => {
  const tab = { id: 37, windowId: 4, url: "https://example.org/posts/field-notes" };
  const conclusion = "The final comparison found that the downstream sample was warmer.";
  const paragraphs = Array.from({ length: 90 }, (_, i) =>
    `<p>Sampling station ${i + 1}. ${"The river temperature was recorded in the morning. ".repeat(5)}</p>`);
  const dom = new JSDOM(`<main><article>${paragraphs.join("")}<p>${conclusion}</p></article></main>`,
    { url: tab.url, runScripts: "outside-only" });
  const { window } = dom;
  Object.defineProperty(window.HTMLElement.prototype, "innerText", { get() { return this.textContent; } });
  const previous = globalThis.chrome;
  t.after(() => { window.close(); globalThis.chrome = previous; });
  globalThis.chrome = {
    tabs: { get: async id => { assert.equal(id, tab.id); return tab; } },
    scripting: { executeScript: async ({ func, target, args }) => {
      assert.equal(target.tabId, tab.id);
      return [{ result: await window.eval(`(${func})`)(...args) }];
    } },
  };

  const preview = await loadTabPack(tab.id);
  assert.equal(preview.tabId, tab.id);
  assert.equal(preview.text.length, 9000);
  assert.equal(preview.textTruncated, true);
  assert.ok(!preview.text.includes(conclusion));
  const article = await loadTabPack(tab.id, { fullArticle: true });
  assert.ok(article.text.endsWith(conclusion));
  assert.equal(article.textTruncated, false);

  window.document.querySelector("article p").textContent = "X".repeat(60001);
  const bounded = await loadTabPack(tab.id, { fullArticle: true });
  assert.equal(bounded.textTruncated, true);
  assert.equal(bounded.text, "X".repeat(60000));

  const sharedPrefix = "Shared measurement conditions. ".repeat(6);
  window.document.querySelector("article").insertAdjacentHTML("beforeend",
    `<p>${sharedPrefix}first sample</p><p>${sharedPrefix}second sample</p>
    <div>DIV_ONLY</div><table><tr><td>18°C</td></tr></table>
    <article data-testid="tweet">Embedded quotation</article><footer>Footnote 1</footer><nav>NOT_ARTICLE</nav>`);
  const source = await loadTabPack(tab.id, { summarySource: true });
  assert.equal(source.textTruncated, false);
  assert.ok(source.text.length > 60000);
  for (const fact of [conclusion, "first sample", "second sample", "DIV_ONLY", "18°C", "Footnote 1"]) {
    assert.ok(source.text.includes(fact), `full article contains ${fact}`);
  }
  assert.doesNotMatch(source.text, /NOT_ARTICLE/);

  tab.url = "https://x.com/fixture/status/1";
  dom.reconfigure({ url: tab.url });
  window.document.body.innerHTML = `<article data-testid="tweet"><div data-testid="twitterArticleRichTextView">
    <p>${"X".repeat(70000)}</p><p>X_ARTICLE_END</p></div></article>`;
  const xSource = await loadTabPack(tab.id, { summarySource: true });
  assert.equal(xSource.kind, "x");
  assert.equal(xSource.textTruncated, false);
  assert.match(xSource.text, /X_ARTICLE_END$/);
});

test("the ordinary PDF tool read stays bounded", async () => {
  const text = "p".repeat(PDF_MAX_CHARS - 14) + "PDF conclusion";
  const pdf = { kind: "pdf", text, title: "Report" };
  const tools = createAgentTools({ getTabId: () => 1, refreshPack: async () => pdf });
  const content = await tools.find(tool => tool.name === "extract_page").execute({});
  assert.doesNotMatch(content, /PDF conclusion/);
});
