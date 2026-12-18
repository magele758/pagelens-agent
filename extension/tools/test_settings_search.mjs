import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { defaultSettings } from "../lib/storage.js";
import { createSettingsPage } from "../sidepanel/settings-page.js";
import { collectSettingsIndex, searchSettingsEntries } from "../sidepanel/settings-search.js";

const sidepanelHtml = await readFile(new URL("../sidepanel/index.html", import.meta.url), "utf8");
const settingsCss = await readFile(new URL("../sidepanel/settings.css", import.meta.url), "utf8");

function mountSettings(t, { settings = defaultSettings(), merchantLocked = false, setup } = {}) {
  const dom = new JSDOM(sidepanelHtml, { url: "https://fixture.invalid/" });
  const prevDoc = globalThis.document;
  const prevOption = globalThis.Option;
  const prevStorage = globalThis.localStorage;
  globalThis.document = dom.window.document;
  globalThis.Option = dom.window.Option;
  globalThis.localStorage = dom.window.localStorage;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.Option = prevOption;
    globalThis.localStorage = prevStorage;
    dom.window.close();
  });

  const { document, Event, KeyboardEvent } = dom.window;
  const root = document.getElementById("view-settings");
  root.classList.remove("hidden");
  if (merchantLocked) {
    document.documentElement.dataset.uiProfile = "merchant";
  }
  setup?.({ document, root });
  const page = createSettingsPage({
    root,
    getSettings: () => settings,
    onModelChange() {},
  });

  const input = root.querySelector("#settings-search");
  const typeQuery = (value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  return { dom, document, root, page, input, typeQuery, Event, KeyboardEvent };
}

test("searching for relay finds the collapsed multi-browser relay drawer, switches tabs, expands it, and highlights it", (t) => {
  const { document, root, page, typeQuery } = mountSettings(t);
  const drawer = root.querySelector("#flow-release-relay-drawer");
  const drawerSummary = root.querySelector("#flow-release-relay-drawer-summary");
  assert.equal(drawer.open, false);

  // Start on Advanced tab so jumping must switch back to Basic tab.
  page.showTab("advanced");
  assert.equal(root.querySelector("#settings-basic").hidden, true);
  assert.equal(root.querySelector("#settings-advanced").hidden, false);

  const scrollCalls = [];
  drawer.scrollIntoView = (opts) => scrollCalls.push(opts);

  typeQuery("高级：多浏览器本机中继");
  assert.equal(root.dataset.settingsSearching, "true");
  const results = [...root.querySelectorAll(".settings-search-item")];
  assert.ok(results.length > 0, "expected matching settings results");
  assert.equal(results[0].dataset.targetId, "flow-release-relay-drawer");
  assert.equal(results[0].dataset.targetTab, "basic");
  assert.match(root.querySelector("#settings-search-count").textContent, /\d+ 项/);
  assert.equal(root.querySelector("#btn-settings-search-clear").hidden, false);

  // Clicking the top result closes search, switches to basic, opens the drawer, scrolls and highlights.
  results[0].click();
  assert.equal(root.dataset.settingsSearching, undefined);
  assert.equal(root.querySelector("#settings-search").value, "");
  assert.equal(root.querySelector("#settings-basic").hidden, false);
  assert.equal(root.querySelector("#settings-advanced").hidden, true);
  assert.equal(drawer.open, true);
  assert.equal(drawer.classList.contains("settings-search-hit"), true);
  assert.deepEqual(scrollCalls, [{ block: "start" }]);
  assert.equal(document.activeElement, drawerSummary);
});

test("searching across tabs finds collapsed advanced settings (跨境 Bot 派单, 极鲸云, CDP) and excludes hidden entries", (t) => {
  const { root, typeQuery } = mountSettings(t);
  const crossBorderGroup = root.querySelector("#settings-group-cross-border");
  const geekbiGroup = root.querySelector("#settings-group-geekbi");
  const nativeGroup = root.querySelector("#settings-group-native");
  crossBorderGroup.open = false;
  geekbiGroup.open = false;
  nativeGroup.open = false;

  // English alias query for 极鲸云
  typeQuery("geekbi");
  let results = [...root.querySelectorAll(".settings-search-item")];
  assert.ok(results.length > 0);
  assert.equal(results[0].dataset.targetId, "settings-group-geekbi");
  assert.equal(results[0].dataset.targetTab, "advanced");
  results[0].click();
  assert.equal(root.querySelector("#settings-advanced").hidden, false);
  assert.equal(geekbiGroup.open, true);

  // Multi-token query spanning standalone 跨境 Bot 派单 accordion and child field
  typeQuery("跨境 配对码");
  results = [...root.querySelectorAll(".settings-search-item")];
  assert.ok(results.length > 0, "expected multi-token match under cross-border worker");
  assert.equal(results.every((item) => item.dataset.targetTab === "advanced"), true);
  results[0].click();
  assert.equal(crossBorderGroup.open, true);

  // Nested control inside collapsed native group
  typeQuery("调试器");
  results = [...root.querySelectorAll(".settings-search-item")];
  assert.ok(results.length > 0);
  results[0].click();
  assert.equal(nativeGroup.open, true);

  // Hidden configuration entries must not appear in search results
  for (const hiddenQuery of ["Langfuse", "JEV 决策模型", "Skill 扩展", "自定义外观", "快捷问题"]) {
    typeQuery(hiddenQuery);
    assert.equal(root.querySelectorAll(".settings-search-item").length, 0, `hidden setting query "${hiddenQuery}" must return no matches`);
  }
});

test("searching matches non-secret live values like http://localhost:8811 while never indexing secrets or PII", (t) => {
  const { root, typeQuery } = mountSettings(t, {
    setup({ root: r }) {
      r.querySelector("#flow-release-dev-form").hidden = false;
      r.querySelector("#flow-release-base-url").value = "http://localhost:8811";
      r.querySelector('#settings-group-geekbi input[name="appKey"]').value = "geekbi-key-991122";
      r.querySelector('#settings-group-geekbi input[name="appSecret"]').value = "geekbi-secret-773344";
      r.querySelector("#flow-release-relay-pair-input").value = "AbCd1234";
      r.querySelector('[data-cross-border="code"]').value = "cb_pair_secret_556677";
      r.querySelector('[data-cross-border="temu-login-phone"]').value = "13800138000";
      r.querySelector('[data-cross-border="temu-login-password"]').value = "temu-pass-448899";
    },
  });

  // Live gateway port is searchable
  typeQuery("8811");
  const gatewayMatches = [...root.querySelectorAll(".settings-search-item")];
  assert.ok(gatewayMatches.length > 0, "expected live gateway port 8811 to match");
  assert.ok(
    gatewayMatches.some((el) => el.textContent.includes("公司网关地址") && el.textContent.includes("http://localhost:8811")),
    "expected gateway field with live URL preview",
  );

  // Secrets, pairing codes, and phone numbers must never appear in the search index or results
  const index = collectSettingsIndex(root);
  const blob = index.map((e) => `${e.title} ${e.description} ${e.liveValues.join(" ")} ${e.fullNorm}`).join("\n");
  for (const secret of ["991122", "773344", "556677", "448899", "abcd1234", "13800138000"]) {
    assert.equal(blob.includes(secret), false, `secret/PII ${secret} must never be indexed`);
    assert.equal(searchSettingsEntries(index, secret).length, 0);
  }
});

test("typing in settings search never marks the settings form dirty", (t) => {
  const { root, typeQuery } = mountSettings(t);
  const saveStatus = root.querySelector("#save-status");
  assert.equal(saveStatus.textContent, "");

  typeQuery("中继");
  assert.equal(saveStatus.textContent, "");

  typeQuery("");
  assert.equal(saveStatus.textContent, "");
});

test("keyboard navigation (ArrowDown, ArrowUp, Enter, Escape, and / shortcut) works cleanly", (t) => {
  const { document, root, input, typeQuery, KeyboardEvent } = mountSettings(t);

  // `/` focuses search when settings view is visible and focus is not on an editable field
  document.body.focus();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
  assert.equal(document.activeElement, input);

  typeQuery("中继");
  const items = () => [...root.querySelectorAll(".settings-search-item")];
  assert.ok(items().length >= 2, "expected multiple relay matches");
  assert.equal(items()[0].getAttribute("aria-selected"), "true");

  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  assert.equal(items()[0].getAttribute("aria-selected"), "false");
  assert.equal(items()[1].getAttribute("aria-selected"), "true");

  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  assert.equal(items()[0].getAttribute("aria-selected"), "true");

  // Escape clears query and closes results
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(input.value, "");
  assert.equal(root.dataset.settingsSearching, undefined);
  assert.equal(root.querySelector("#settings-search-results").hidden, true);

  // Enter jumps to active result
  typeQuery("中继");
  const drawer = root.querySelector("#flow-release-relay-drawer");
  assert.equal(drawer.open, false);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.equal(drawer.open, true);
  assert.equal(root.dataset.settingsSearching, undefined);
});

test("clicking a tab while searching clears search and switches cleanly; empty state offers clickable suggestions", (t) => {
  const { root, typeQuery } = mountSettings(t);

  typeQuery("不存在的配置XYZ");
  assert.equal(root.querySelector("#settings-search-count").textContent, "0 项");
  const emptyCard = root.querySelector(".settings-search-empty");
  assert.ok(emptyCard, "expected designed empty state");
  const relayChip = root.querySelector('[data-search-suggestion="多浏览器中继"]');
  assert.ok(relayChip, "expected clickable suggestion chip");
  relayChip.click();
  assert.equal(root.querySelector("#settings-search").value, "多浏览器中继");
  assert.ok(root.querySelectorAll(".settings-search-item").length > 0);

  // Switching tab while searching clears search mode
  root.querySelector("#settings-tab-advanced").click();
  assert.equal(root.dataset.settingsSearching, undefined);
  assert.equal(root.querySelector("#settings-search").value, "");
  assert.equal(root.querySelector("#settings-advanced").hidden, false);
});

test("merchant-locked profile excludes hidden developer/advanced settings from search index and suggestions", (t) => {
  const { root, typeQuery } = mountSettings(t, { merchantLocked: true });
  const index = collectSettingsIndex(root);
  assert.equal(index.some((e) => e.tab === "advanced"), false, "merchant locked mode must not index advanced tab");
  assert.equal(index.some((e) => e.target?.id === "block-text"), false, "merchant locked mode must not index API model card");
  assert.equal(index.some((e) => e.target?.id === "block-merchant-status"), true, "merchant status card should be indexed");
  assert.equal(index.some((e) => e.target?.id === "flow-release-relay-drawer"), true, "relay drawer stays visible and searchable");

  typeQuery("跨境 Bot 派单");
  assert.equal(root.querySelectorAll(".settings-search-item").length, 0);
  assert.equal(root.querySelector('[data-search-suggestion="跨境 Bot 派单"]'), null);
  assert.ok(root.querySelector('[data-search-suggestion="多浏览器中继"]'));
});

test("relay drawer summary keeps a visible +/- disclosure affordance in settings.css", () => {
  assert.match(settingsCss, /#block-flow-release\s+\.flow-release-relay-drawer\s*>\s*summary::after[\s\S]*?content:\s*"＋"/);
  assert.match(settingsCss, /#block-flow-release\s+\.flow-release-relay-drawer\[open\]\s*>\s*summary::after[\s\S]*?content:\s*"−"/);
});
