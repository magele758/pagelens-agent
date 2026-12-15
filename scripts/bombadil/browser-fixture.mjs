import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { build, transform } from 'esbuild';
import { observeCoverage } from './coverage.js';
import { settingsFixture } from './settings-fixture.mjs';

export const scenarios = ['settings', 'panel', 'graph', 'xhs', 'marketplace'];
const sidepanel = new URL('../../extension/sidepanel/', import.meta.url);
const MIME_BY_EXT = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function readStylesheetHrefs(document) {
  return [...document.querySelectorAll('link[href]')]
    .filter(link => link.rel.toLowerCase().split(/\s+/).includes('stylesheet'))
    .map(link => link.getAttribute('href').trim())
    .filter(Boolean);
}

async function inlineStylesheet(href) {
  const fileUrl = new URL(href, sidepanel);
  const raw = await readFile(fileUrl, 'utf8');
  // Lower CSS nesting (e.g. merchant-mode.css) so JSDOM and Chromium apply identical rules.
  const { code } = await transform(raw, { loader: 'css', target: 'chrome100' });
  // Drop @font-face rules referencing relative font files to avoid 404 noise and multi-MB inlining.
  let sanitized = code.replace(/@font-face\s*\{[^}]*\}/gi, block =>
    /url\(\s*["']?(?!data:|https?:|#|blob:)/i.test(block) ? '' : block);
  const urlMatches = [...sanitized.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)];
  for (const match of urlMatches) {
    const ref = match[2].trim();
    if (/^(?:data:|https?:|#|blob:)/i.test(ref)) continue;
    const cleanRef = ref.split(/[?#]/)[0];
    const dot = cleanRef.lastIndexOf('.');
    const mime = dot >= 0 ? MIME_BY_EXT[cleanRef.slice(dot).toLowerCase()] : null;
    if (mime) {
      const bytes = await readFile(new URL(cleanRef, fileUrl));
      sanitized = sanitized.replace(match[0], `url("data:${mime};base64,${bytes.toString('base64')}")`);
    } else {
      sanitized = sanitized.replace(match[0], 'none');
    }
  }
  return sanitized.replace(/<\/style/gi, '<\\/style');
}

export async function productionStylesheets(name) {
  if (!['panel', 'graph', 'xhs', 'marketplace'].includes(name)) throw Error('Unknown stylesheet scenario: ' + name);
  const dom = new JSDOM(await readFile(new URL(name === 'graph' ? 'graph.html' : 'index.html', sidepanel), 'utf8'));
  try {
    return readStylesheetHrefs(dom.window.document);
  } finally {
    dom.window.close();
  }
}

export async function browserFixture(name) {
  if (name === 'settings') return settingsFixture();
  if (!scenarios.includes(name)) throw Error('Unknown scenario: ' + name);
  const graph = name === 'graph';
  const dom = new JSDOM(await readFile(new URL(graph ? 'graph.html' : 'index.html', sidepanel), 'utf8'));
  const { document } = dom.window;
  document.documentElement.dataset.bombadilScenario = name;
  const styles = readStylesheetHrefs(document);
  for (const node of document.querySelectorAll('script, link')) node.remove();
  for (const file of styles) {
    const style = document.createElement('style');
    style.dataset.fixtureStylesheet = file;
    style.textContent = await inlineStylesheet(file);
    document.head.append(style);
  }
  const entry = graph ? 'graph.js' : 'app.js';
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(sidepanel), contents:
      `import '../../scripts/bombadil/host-fixture.js'; import './${entry}';` },
    define: { 'import.meta.url': 'location.href' },
    external: ['../vendor/pdfjs/pdf.min.mjs'], bundle: true, write: false, format: 'iife', target: 'es2022',
  });
  const script = document.createElement('script');
  script.textContent = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  document.body.append(script);
  const html = dom.serialize();
  dom.window.close();
  return html;
}

export async function instrumentedFixture(name) {
  const html = await browserFixture(name);
  const observer = '<script>(' + observeCoverage.toString() + ')(' + JSON.stringify(name) + ')</script>';
  return html.replace(/<\/body>\s*<\/html>\s*$/i, () => observer + '</body></html>');
}
