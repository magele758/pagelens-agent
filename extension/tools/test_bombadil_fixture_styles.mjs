import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';
import { browserFixture } from '../../scripts/bombadil/browser-fixture.mjs';

const sidepanelDir = new URL('../sidepanel/', import.meta.url);

async function readProductionStylesheets(htmlFile) {
  const html = await readFile(new URL(htmlFile, sidepanelDir), 'utf8');
  const dom = new JSDOM(html);
  try {
    return [...dom.window.document.querySelectorAll('link[href]')]
      .filter(link => link.rel.toLowerCase().split(/\s+/).includes('stylesheet'))
      .map(link => link.getAttribute('href').trim())
      .filter(Boolean);
  } finally {
    dom.window.close();
  }
}

function parseFixtureDom(html) {
  const errors = [];
  const virtualConsole = new VirtualConsole()
    .on('jsdomError', err => errors.push(err?.message || String(err)))
    .on('error', (...args) => errors.push(args.map(String).join(' ')));
  const dom = new JSDOM(html, {
    url: 'https://fixture.invalid/',
    pretendToBeVisual: true,
    virtualConsole,
  });
  return { dom, errors };
}

test('browserFixture("panel") inlines all production index.html stylesheets in exact order without relative url() leaks', async () => {
  const expected = await readProductionStylesheets('index.html');
  assert.ok(expected.length >= 16, `expected all index.html stylesheets, got ${expected.length}`);
  assert.ok(expected.includes('merchant-mode.css'), 'index.html should include merchant-mode.css');
  assert.ok(expected.includes('focus-mode.css'), 'index.html should include focus-mode.css');

  const html = await browserFixture('panel');
  const { dom, errors } = parseFixtureDom(html);
  try {
    const { document } = dom.window;
    assert.deepEqual(errors, [], `JSDOM CSS parsing errors: ${errors.join('; ')}`);
    assert.equal(document.querySelectorAll('link[rel="stylesheet"]').length, 0, 'all stylesheet links must be inlined');

    const inlined = [...document.head.querySelectorAll('style[data-fixture-stylesheet]')];
    const actual = inlined.map(el => el.dataset.fixtureStylesheet);
    assert.deepEqual(actual, expected, 'panel fixture stylesheets must match index.html list and order exactly');

    for (const styleEl of inlined) {
      assert.ok(styleEl.textContent.trim().length > 0, `inlined stylesheet must not be empty: ${styleEl.dataset.fixtureStylesheet}`);
      const badUrls = [...styleEl.textContent.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)]
        .map(m => m[2].trim())
        .filter(ref => !/^(?:data:|https?:|#|blob:)/i.test(ref));
      assert.deepEqual(
        badUrls,
        [],
        `relative url() references must be sanitized in ${styleEl.dataset.fixtureStylesheet}: ${badUrls.join(', ')}`,
      );
    }
  } finally {
    dom.window.close();
  }
});

test('browserFixture("graph") inlines all production graph.html stylesheets in exact order', async () => {
  const expected = await readProductionStylesheets('graph.html');
  assert.deepEqual(expected, ['graph.css']);

  const html = await browserFixture('graph');
  const { dom, errors } = parseFixtureDom(html);
  try {
    const { document } = dom.window;
    assert.deepEqual(errors, [], `JSDOM CSS parsing errors: ${errors.join('; ')}`);
    assert.equal(document.querySelectorAll('link[rel="stylesheet"]').length, 0, 'all stylesheet links must be inlined');

    const actual = [...document.head.querySelectorAll('style[data-fixture-stylesheet]')]
      .map(el => el.dataset.fixtureStylesheet);
    assert.deepEqual(actual, expected, 'graph fixture stylesheets must match graph.html list and order exactly');
  } finally {
    dom.window.close();
  }
});

test('browserFixture("xhs") and browserFixture("marketplace") inline all production index.html stylesheets in exact order', async () => {
  const expected = await readProductionStylesheets('index.html');
  for (const scenario of ['xhs', 'marketplace']) {
    const html = await browserFixture(scenario);
    const { dom, errors } = parseFixtureDom(html);
    try {
      const { document } = dom.window;
      assert.deepEqual(errors, [], `${scenario} JSDOM CSS parsing errors: ${errors.join('; ')}`);
      assert.equal(document.documentElement.dataset.bombadilScenario, scenario);
      assert.equal(document.querySelectorAll('link[rel="stylesheet"]').length, 0);
      const actual = [...document.head.querySelectorAll('style[data-fixture-stylesheet]')]
        .map(el => el.dataset.fixtureStylesheet);
      assert.deepEqual(actual, expected, `${scenario} fixture stylesheets must match index.html list and order exactly`);
    } finally {
      dom.window.close();
    }
  }
});

test('panel fixture preserves focus-stage flex layout and hides focus/merchant-only chrome in default sidepanel mode', async () => {
  const html = await browserFixture('panel');
  const { dom, errors } = parseFixtureDom(html);
  try {
    const { window } = dom;
    const { document } = window;
    assert.deepEqual(errors, [], `JSDOM CSS parsing errors: ${errors.join('; ')}`);

    const focusStage = document.querySelector('.focus-stage');
    const railToggle = document.getElementById('btn-focus-rail-toggle');
    const focusBadge = document.getElementById('focus-mode-badge');
    const merchantBadge = document.getElementById('merchant-conn-badge');
    const focusSidebar = document.getElementById('focus-sidebar');

    assert.ok(focusStage, '.focus-stage must exist');
    assert.ok(railToggle, '#btn-focus-rail-toggle must exist');
    assert.ok(focusBadge, '#focus-mode-badge must exist');
    assert.ok(merchantBadge, '#merchant-conn-badge must exist');
    assert.ok(focusSidebar, '#focus-sidebar must exist');

    assert.equal(window.getComputedStyle(focusStage).display, 'flex', '.focus-stage must compute to display: flex');
    assert.equal(window.getComputedStyle(railToggle).display, 'none', '#btn-focus-rail-toggle must be hidden in sidepanel mode');
    assert.equal(window.getComputedStyle(focusBadge).display, 'none', '#focus-mode-badge must be hidden in sidepanel mode');
    assert.equal(window.getComputedStyle(merchantBadge).display, 'none', '#merchant-conn-badge must be hidden outside merchant profile');
    assert.equal(window.getComputedStyle(focusSidebar).display, 'none', '#focus-sidebar must be hidden in sidepanel mode');

    // Verify merchant-mode.css rules also remain active when data-ui-profile="merchant" is enabled.
    document.documentElement.dataset.uiProfile = 'merchant';
    assert.equal(window.getComputedStyle(merchantBadge).display, 'inline-flex', '#merchant-conn-badge should show in merchant profile');
    for (const button of document.querySelectorAll('.header .icon-btns > button')) {
      const hidden = window.getComputedStyle(button).display === 'none';
      assert.equal(hidden, button.id !== 'btn-new', 'merchant toolbar: ' + button.id);
    }
    assert.equal(window.getComputedStyle(document.getElementById('btn-debug-export')).display, 'none', 'merchant profile should hide developer chrome');
  } finally {
    dom.window.close();
  }
});
