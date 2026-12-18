import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const REMOVED_CONTROLS = [
  '#btn-summarize-video', '#btn-transcribe', '#btn-interpret', '#btn-download-audio', '#dub-queue',
  '#block-jev', '#jev-enabled', '#btn-jev-test',
  '#settings-group-skills', '#skills-enabled', '#btn-skills-pick',
  '#settings-group-agents', '#agent-gateway', '#agent-token-list', '#hub-outbound-section',
  '#settings-group-colors', '#btn-theme-reset',
  '#settings-group-trace', '#langfuse-enabled', '#btn-langfuse-test',
  '#settings-group-shortcuts', '#btn-add-shortcut',
  '#btn-sidechat-header', '#sidechat-pane', '#sc-selection-bar', '#sc-margin-rail',
];

const map = new URL('../../docs/feature-map.md', import.meta.url);
const markdown = await readFile(map, 'utf8');
for (const [, target] of markdown.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
  if (target.startsWith('https://')) continue;
  await access(new URL(target, map));
}

const html = await readFile(new URL('../sidepanel/index.html', import.meta.url), 'utf8');
const dom = new JSDOM(html);
for (const selector of REMOVED_CONTROLS) {
  assert.equal(markdown.includes('`' + selector + '`'), false, selector + ' must not return to the feature map');
  assert.equal(dom.window.document.querySelector(selector), null, selector + ' must stay out of the side panel');
}
const controls = [...markdown.matchAll(/`(#[\w-]+)`/g)];
assert.ok(controls.length, 'Feature map must reference side panel controls');
for (const [, selector] of controls) {
  assert.equal(dom.window.document.querySelectorAll(selector).length, 1, selector + ' must identify one control');
}
dom.window.close();
console.log('Feature map links and ' + controls.length + ' UI references verified.');
