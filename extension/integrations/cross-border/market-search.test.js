import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { executeMarketSearch } from './market-search.js';
import { temuMarketPage } from './market-page.js';

const resultPage = 'https://www.temu.com/search_result.html?search_key=men%27s%20hoodie';
const keyword = "men's hoodie";
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const image = 'https://img.kwcdn.com/product/fancy/photo.png';

function pageRun(html, { url = resultPage } = {}) {
  const { window } = new JSDOM(html, { url, runScripts: 'outside-only' });
  const run = window.eval('(' + temuMarketPage.toString() + ')');
  return { window, invoke: operation => JSON.parse(JSON.stringify(run(operation, keyword))) };
}

test('uses the visible storefront search and Top sales controls', () => {
  const home = pageRun('<input aria-label="Search box. Enter a search term"><button aria-label="Submit search"></button>', {
    url: 'https://www.temu.com/',
  });
  let text;
  home.window.document.querySelector('button').addEventListener('click', () => {
    text = home.window.document.querySelector('input').value;
  });
  assert.deepEqual(home.invoke('search'), { prepared: true });
  assert.equal(text, undefined);
  assert.deepEqual(home.invoke('search-submit'), { clicked: true });
  assert.equal(text, keyword);

  const sorted = pageRun('<button aria-label="Sort by: Relevance"></button><button hidden>Top sales</button>');
  const [sort, option] = sorted.window.document.querySelectorAll('button');
  sort.onclick = () => { option.hidden = false; };
  option.onclick = () => { sort.setAttribute('aria-label', 'Sort by: Top sales'); };
  assert.deepEqual(sorted.invoke('sort'), { opened: true });
  assert.deepEqual(sorted.invoke('sort'), { chosen: true });
  assert.deepEqual(sorted.invoke('sort-state'), { sorted: true });
});

test('uses a visible sort button with its heading semantics and normalizes the search apostrophe', () => {
  const page = pageRun([
    '<h4 aria-label="Sort by: Relevance"><button title="Change sorting"><span>Open</span></button></h4>',
    '<div role="option" tabindex="0" style="display:none"><span>Top sales</span></div>',
  ].join(''), { url: 'https://www.temu.com/de-en/search_result.html?search_key=men%E2%80%99s%20hoodie' });
  const [heading, button, sales] = page.window.document.querySelectorAll('h4,button,[role="option"]');
  button.onclick = () => { sales.style.display = 'block'; };
  sales.onclick = () => { heading.setAttribute('aria-label', 'Sort by: Top sales'); };
  assert.deepEqual(page.invoke('search-state'), {
    ready: true, diagnostic: { route: 'search-results', keywordMatches: true, searchBoxFound: false,
      sortControlFound: true, sortState: 'relevance', topSalesOptionFound: false },
  });
  assert.deepEqual(page.invoke('sort'), { opened: true });
  assert.deepEqual(page.invoke('sort'), { chosen: true });
  assert.deepEqual(page.invoke('sort-state'), { sorted: true });
});

test('confirms selected standalone value or exact observed result filter, never an open menu alone', () => {
  const control = pageRun('<h4 aria-label="Sort by"><button>Top sales</button></h4>');
  assert.deepEqual(control.invoke('sort-state'), { sorted: true });
  const open = pageRun('<h4><button>Sort by: Relevance</button></h4><button role="option">Top sales</button>');
  assert.deepEqual(open.invoke('sort-state'), { sorted: false });
  const filtered = pageRun('<h4 aria-label="Sort by"><button>Current order</button></h4>', {
    url: resultPage + '&filter_items=1%3A1',
  });
  assert.equal(filtered.invoke('diagnose').diagnostic.sortSource, 'result-filter');
  const contradicted = pageRun('<button aria-label="Sort by: Relevance"></button>', { url: resultPage + '&filter_items=1%3A1' });
  assert.deepEqual(contradicted.invoke('sort-state'), { sorted: false });
});

test('parses visible product card facts, preserves currency and avoids original prices', () => {
  const sorted = pageRun([
    '<button aria-label="Sort by: Top sales">Top sales</button>',
    '<main><div><a aria-label="Long hoodie, Open in new tab." href="/de-en/long-hoodie-g-601099589300586.html?tracking=discard">',
    '<img src="' + image + '"></a><button aria-label="RRP €25.07 Details"><span>€25.07</span></button><div class="selling-price">€11.86</div>',
    '<span>150K+sold</span><img role="img" aria-label="4.7 out of five stars"><span>19.007 reviews</span></div>',
    '<div><a href="/de-en/winter-hoodie-g-601099589300587.html">Winter hoodie</a><img src="https://unrelated.invalid/private.png">',
    '<div>12,49 €</div></div></main><button>See more items</button>',
  ].join('\n'));
  const snapshot = sorted.invoke('snapshot');
  assert.equal(snapshot.sorted, true);
  assert.equal(snapshot.hasMore, true);
  assert.deepEqual(snapshot.products[0], {
    id: '601099589300586', title: 'Long hoodie',
    url: 'https://www.temu.com/de-en/long-hoodie-g-601099589300586.html',
    price: { amount: 11.86, currency: 'EUR' }, rating: 4.7,
    reviewCount: 19007, soldText: '150K+sold', images: [image],
  });
  assert.deepEqual(snapshot.products[1].price, { amount: 12.49, currency: 'EUR' });
  assert.equal(snapshot.products[1].rating, null);
  assert.deepEqual(snapshot.products[1].images, []);
});

test('recognizes a verification interstitial and never clicks a control there', () => {
  const page = pageRun('<title>Security Verification</title><input type="search"><button>Submit search</button>');
  page.window.document.querySelector('button').onclick = () => { throw Error('unexpected click'); };
  assert.deepEqual(page.invoke('search'), { code: 'verification-required' });
  assert.deepEqual(page.invoke('snapshot'), { code: 'verification-required' });
});

test('ignores the store badges and captures alternate URLs only from the same product photo', () => {
  const alternate = image + '?format=webp';
  const page = pageRun([
    '<button aria-label="Sort by: Top sales"></button>',
    '<main><div><a href="/hoodie-g-601099589300586.html" aria-label="Plain hoodie">',
    '<picture><source srcset="' + alternate + ' 640w"><img src="' + image + '"></picture></a>',
    '<img src="https://aimg.kwcdn.com/material-put/bestseller.png">',
    '<img src="https://aimg.kwcdn.com/upload_aimg/temu/merchant.jpg">',
    '</div></main>',
  ].join(''));
  const [row] = page.invoke('snapshot').products;
  assert.deepEqual(row.images, [image]);
  assert.deepEqual(row.imageAlternates, { [image]: [image, alternate] });
});

test('worker exports verified rows with local images and a UTF-8 catalog', async () => {
  let page = 1;
  const clicks = [];
  const files = new Map();
  const product = index => ({
    id: '60109958930058' + index,
    title: index === 1 ? '连帽卫衣' : 'Winter hoodie',
    url: 'https://www.temu.com/hoodie-g-60109958930058' + index + '.html',
    price: { amount: 11.86, currency: 'EUR' }, rating: 4.7,
    reviewCount: 500, soldText: '4K+ sold', images: [image],
  });
  const api = {
    permissions: { contains: async () => true },
    tabs: {
      create: async ({ url }) => { assert.equal(url, 'https://www.temu.com/'); return { id: 73 }; },
      get: async () => ({ id: 73, status: 'complete', url: resultPage }),
      remove: async id => clicks.push(['closed', id]),
    },
    scripting: { executeScript: async ({ func, args }) => {
      assert.equal(func, temuMarketPage);
      assert.equal(args[1], keyword);
      const [operation] = args;
      clicks.push(operation);
      if (operation === 'search') return [{ result: { clicked: true } }];
      if (operation === 'search-state') return [{ result: { ready: true } }];
      if (operation === 'sort') return [{ result: { chosen: true } }];
      if (operation === 'sort-state') return [{ result: { sorted: true } }];
      if (operation === 'next') { page++; return [{ result: { clicked: true } }]; }
      // A storefront that replaces its product list must preserve the preceding page too.
      return [{ result: { sorted: true, hasMore: page === 1, products: [product(page)] } }];
    } },
  };
  const fs = async (action, req) => {
    if (action === 'stat') return { kind: 'directory' };
    if (action === 'writeHostedFile') {
      const bytes = Buffer.from(req.data, 'base64');
      files.set(req.rel, bytes);
      return { offset: req.offset + bytes.length };
    }
    assert.equal(action, 'ensureDir');
    return { ok: true };
  };
  const result = await executeMarketSearch({ sort: 'top-sales', keyword, outputRoot: '/Users/work/output', maxPages: 2 }, { approved: true }, {
    api, fs, pause: async () => {}, makeId: () => 'fixture-id', date: new Date('2026-11-30T08:00:00Z'),
    fetcher: async (url, options) => {
      assert.match(url, /^https:\/\/img\.kwcdn\.com\//u);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'follow');
      return new Response(png);
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.count, 2);
  assert.equal(result.data.imageCount, 2);
  assert.equal(result.data.pages, 2);
  const catalog = JSON.parse(files.get('catalog.json').toString('utf8'));
  assert.equal(catalog.sort, 'top-sales');
  assert.equal(catalog.products[0].title, '连帽卫衣');
  assert.notEqual(catalog.products[0].images[0].path, catalog.products[1].images[0].path);
  for (const row of catalog.products) {
    for (const photo of row.images) assert.deepEqual(files.get(photo.path), Buffer.from(png));
  }
  assert.deepEqual(clicks, ['search', 'search-state', 'sort', 'sort-state', 'snapshot', 'next', 'snapshot', ['closed', 73]]);

  page = 1;
  clicks.length = 0;
  files.clear();
  const limited = await executeMarketSearch({ keyword, outputRoot: '/tmp', maxPages: 2, maxProducts: 1 },
    { approved: true }, { api, fs, pause: async () => {}, fetcher: async () => new Response(png) });
  assert.equal(limited.status, 'completed');
  assert.equal(limited.data.count, 1);
  assert.deepEqual(clicks, ['search', 'search-state', 'snapshot', ['closed', 73]]);
  assert.equal(limited.data.sort, 'default');
  assert.equal(JSON.parse(files.get('catalog.json')).sort, 'default');
  assert.equal(limited.data.imageCount, 1);
  assert.equal(clicks.includes('next'), false);
  assert.equal(JSON.parse(files.get('catalog.json')).products.length, 1);
});

test('invalid product limits are rejected before opening a storefront', async () => {
  for (const maxProducts of [0, -1, 1.5, '2', null, 61]) {
    await assert.rejects(executeMarketSearch({ keyword, outputRoot: '/tmp', maxProducts }, { approved: true }), /选品数量/u);
  }
});

test('blocked storefront permissions or an unapproved task never open a shopping tab', async () => {
  await assert.rejects(executeMarketSearch({ keyword, outputRoot: '/tmp' }), /核对/u);
  const result = await executeMarketSearch({ keyword, outputRoot: '/tmp' }, { approved: true }, {
    fs: async () => ({ kind: 'directory' }),
    api: { permissions: { contains: async () => false }, tabs: { create: () => { throw Error('unexpected tab'); } } },
  });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.data.code, 'permission-required');
});

test('scheduled Windows exports pass a drive-qualified local directory to the native host', async () => {
  const api = { permissions: { contains: async () => false } };
  const fs = async (action, request) => {
    assert.equal(action, 'stat');
    assert.equal(request.path, 'D:/Products/Temu');
    return { kind: 'directory' };
  };
  const result = await executeMarketSearch({ keyword, outputRoot: 'D:\\Products\\Temu\\' }, { approved: true }, { api, fs });
  assert.equal(result.data.code, 'permission-required');
  for (const path of ['D:Products', 'D:\\Products\\..\\Elsewhere', '\\\\host\\share\\Products']) {
    await assert.rejects(executeMarketSearch({ keyword, outputRoot: path }, { approved: true }, { api, fs }), /绝对输出目录/u);
  }
});

test('the observed public results route is a fallback and a missing sort never exports rows', async () => {
  let navigated;
  const diagnostics = { route: 'home', keywordMatches: false, searchBoxFound: true,
    sortControlFound: false, sortState: 'unknown', topSalesOptionFound: false };
  const api = {
    permissions: { contains: async () => true },
    tabs: {
      create: async () => ({ id: 73 }),
      get: async () => ({ status: 'complete', url: navigated || 'https://www.temu.com/' }),
      update: async (_id, { url }) => { navigated = url; },
      remove: async () => {},
    },
    scripting: { executeScript: async ({ args: [operation] }) => [{
      result: operation === 'search' ? { prepared: true } : operation === 'search-submit' ? { clicked: true }
        : operation === 'search-state' || operation === 'diagnose' ? {
            ready: Boolean(navigated),
            diagnostic: { ...diagnostics, ...(navigated && { route: 'search-results', keywordMatches: true }) },
          } : { code: 'sort-missing' },
    }] },
  };
  const result = await executeMarketSearch({ sort: 'top-sales', keyword, outputRoot: '/tmp' }, { approved: true }, {
    api, pause: async () => {},
    fs: async (action) => { assert.equal(action, 'stat'); return { kind: 'directory' }; },
    fetcher: () => { throw Error('must not fetch an unsorted result'); },
  });
  const fallback = new URL(navigated);
  assert.equal(fallback.origin + fallback.pathname, 'https://www.temu.com/search_result.html');
  assert.deepEqual([...fallback.searchParams], [['search_key', keyword]]);
  assert.match(fallback.search, /%20/u);
  assert.equal(result.data.code, 'sort-missing');
  assert.deepEqual(result.data.diagnostic, { ...diagnostics, phase: 'sort-select', route: 'search-results', keywordMatches: true });
});

test('an already sorted exact-keyword tab is a read-only fallback', async () => {
  const calls = [];
  const owned = { id: 73, status: 'complete', url: resultPage };
  const existing = { id: 74, status: 'complete', url: resultPage + '&filter_items=1%3A1' };
  const mismatched = { id: 75, status: 'complete', url: existing.url.replace('hoodie', 'coat') };
  const api = {
    permissions: { contains: async () => true },
    tabs: {
      create: async () => owned,
      query: async () => [owned, mismatched, existing],
      get: async id => id === owned.id ? owned : existing,
      remove: async id => { calls.push(['close', id]); },
    },
    scripting: { executeScript: async ({ target: { tabId }, args: [operation] }) => {
      if (tabId !== owned.id) {
        calls.push([operation, tabId]);
        assert.equal(operation, 'snapshot');
        return [{ result: { sorted: true, hasMore: true, products: [{
          id: '601099589300586', title: 'Long hoodie', images: [image],
          url: 'https://www.temu.com/long-hoodie-g-601099589300586.html',
        }, {
          id: '601099589300587', title: 'Short hoodie', images: [image],
          url: 'https://www.temu.com/short-hoodie-g-601099589300587.html',
        }] } }];
      }
      return [{ result: operation === 'search' ? { clicked: true }
        : operation === 'search-state' ? { ready: true } : operation === 'sort' ? { chosen: true } : { sorted: false } }];
    } },
  };
  const result = await executeMarketSearch({ sort: 'top-sales', keyword, outputRoot: '/tmp', maxProducts: 1, maxPages: 2 }, { approved: true }, {
    api, pause: async () => {},
    fs: async (action, req) => action === 'stat' ? { kind: 'directory' }
      : action === 'ensureDir' ? { ok: true }
        : { offset: req.offset + Buffer.from(req.data, 'base64').length },
    fetcher: async () => new Response(png),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.count, 1);
  assert.equal(result.data.imageCount, 1);
  assert.deepEqual(calls, [['snapshot', existing.id], ['close', owned.id]]);
});

test('after a missing image source, recovers from same-image AVIF and stores browser-converted WebP', async () => {
  const primary = image + '?source=primary';
  const alternate = image + '?source=alternate';
  const seen = [];
  const files = new Map();
  const avif = Uint8Array.from([0, 0, 0, 20, ...Buffer.from('ftypavif'), 0, 0, 0, 0, ...Buffer.from('avif')]);
  const webp = Uint8Array.from(Buffer.from('RIFF1234WEBP'));
  const result = await executeMarketSearch({ keyword, outputRoot: '/tmp' }, { approved: true }, {
    api: {
      permissions: { contains: async () => true },
      tabs: { create: async () => ({ id: 77 }), get: async () => ({ status: 'complete', url: resultPage }), remove: async () => {} },
      scripting: { executeScript: async ({ args: [operation] }) => [{
        result: operation === 'search' ? { clicked: true } : operation === 'search-state' ? { ready: true }
          : operation === 'sort' ? { sorted: true } : { sorted: true, products: [{
              id: '601099589300586', title: 'Plain hoodie',
              url: 'https://www.temu.com/long-hoodie-g-601099589300586.html',
              images: [primary], imageAlternates: { [primary]: [alternate] },
            }] },
      }] },
    },
    fs: async (action, req) => {
      if (action === 'stat') return { kind: 'directory' };
      if (action === 'ensureDir') return { ok: true };
      const bytes = Buffer.from(req.data, 'base64');
      files.set(req.rel, bytes);
      return { offset: req.offset + bytes.length };
    },
    fetcher: async url => {
      seen.push(url);
      return url === primary ? new Response(null, { status: 404 }) : new Response(avif);
    },
    decodeImage: async blob => {
      assert.equal(blob.type, 'image/avif');
      return { width: 200, height: 250, close: () => {} };
    },
    makeCanvas: (width, height) => {
      assert.deepEqual([width, height], [200, 250]);
      return {
        getContext: () => ({ drawImage() {} }),
        convertToBlob: async ({ type }) => {
          assert.equal(type, 'image/webp');
          return new Blob([webp], { type });
        },
      };
    },
    pause: async () => {},
  });
  assert.deepEqual(seen, [primary, alternate]);
  assert.equal(result.status, 'completed');
  const [product] = result.data.products;
  assert.equal(product.imageAlternates, undefined);
  assert.deepEqual(product.images, [{ url: alternate, path: 'images/601099589300586/1.webp' }]);
  assert.deepEqual(files.get(product.images[0].path), Buffer.from(webp));
});

test('encoded plus separators require a matching visible storefront query', () => {
  const url = resultPage.replace('%20', '%2B');
  const page = pageRun('<input type="search">', { url });
  const input = page.window.document.querySelector('input');
  input.value = keyword;
  assert.equal(page.invoke('search-state').ready, true);
  input.value = "men's+hoodie";
  assert.equal(page.invoke('search-state').ready, false);
  input.value = keyword;
  input.hidden = true;
  assert.equal(page.invoke('search-state').ready, false);
  assert.equal(pageRun('<input type="search" value="other">', { url }).invoke('search-state').ready, false);
});

test('a still-loading results tab can be inspected once interactive, never during pending navigation', async () => {
  let navigations = 0, closed = false, diagnosed = false;
  const api = {
    permissions: { contains: async () => true },
    tabs: {
      create: async () => ({ id: 5 }),
      get: async () => ({ status: 'loading', url: resultPage, pendingUrl: navigations++ < 2 ? resultPage : '' }),
      remove: async () => { closed = true; },
    },
    scripting: { executeScript: async ({ args }) => {
      assert.ok(navigations > 2);
      assert.equal(args[3], true);
      if (args[0] === 'search') return [{ result: { clicked: true } }];
      if (args[0] === 'search-state') return [{ result: { ready: true } }];
      if (args[0] === 'diagnose') {
        await Promise.resolve();
        assert.equal(closed, false);
        diagnosed = true;
        return [{ result: { diagnostic: { keywordMatches: true } } }];
      }
      return [{ result: {} }];
    } },
  };
  const result = await executeMarketSearch({ sort: 'top-sales', keyword, outputRoot: '/tmp' }, { approved: true }, {
    api, pause: async () => {}, fs: async () => ({ kind: 'directory' }),
  });
  assert.equal(result.data.code, 'sort-missing');
  assert.ok(diagnosed && closed);
});

async function runEmptySearch(scenario) {
  const { window, invoke } = pageRun('<input type="search"><button aria-label="Submit search"></button><main></main>',
    { url: 'https://www.temu.com/' });
  const { document } = window;
  const input = document.querySelector('input');
  const main = document.querySelector('main');
  const submissions = [];
  const operations = [];
  let elapsed = 0, closed = 0, writes = 0;
  function showResults() {
    main.innerHTML = '<button aria-label="Sort by: Relevance"></button><button hidden>Top sales</button>' +
      '<article><a href="/hoodie-g-601099589300581.html">Winter hoodie</a><img src="' + image + '"></article>';
    const [sort, option] = main.querySelectorAll('button');
    sort.onclick = () => { option.hidden = false; };
    option.onclick = () => { sort.setAttribute('aria-label', 'Sort by: Top sales'); };
  }
  document.querySelector('button').onclick = () => {
    submissions.push({ value: input.value, elapsed });
    window.history.replaceState(null, '', resultPage);
    main.innerHTML = '<h2>No results for "' + keyword + '"</h2>' +
      '<a href="/unrelated-g-601099589300582.html">Recommended item</a>';
    if (scenario === 'recover' && submissions.length === 2) showResults();
  };
  const api = {
    permissions: { contains: async () => true },
    tabs: {
      create: async () => ({ id: 73 }),
      get: async () => ({ status: 'complete', url: window.location.href }),
      remove: async id => { assert.equal(id, 73); closed++; },
    },
    scripting: { executeScript: async ({ args: [operation], target }) => {
      assert.equal(target.tabId, 73);
      operations.push(operation);
      if (operation === 'search-retry') {
        if (scenario === 'edited') input.value = 'other';
        if (scenario === 'verification') main.innerHTML = 'Security verification';
        if (scenario === 'late') showResults();
      }
      return [{ result: invoke(operation) }];
    } },
  };
  try {
    const result = await executeMarketSearch({ keyword, outputRoot: '/tmp' }, { approved: true }, {
      api, pause: async ms => {
        elapsed += ms;
        if (scenario === 'transient' && submissions.length && main.querySelector('h2')) showResults();
      },
      fs: async (operation, req) => {
        if (operation === 'stat') return { kind: 'directory' };
        writes++;
        if (operation === 'writeHostedFile') return { offset: req.offset + Buffer.from(req.data, 'base64').length };
      },
      fetcher: async () => new Response(png),
    });
    assert.equal(closed, 1);
    assert.ok(!operations.includes('sort') && !operations.includes('sort-state'));
    assert.ok(submissions[0].elapsed >= 500);
    assert.ok(submissions.every(s => s.value === keyword));
    if (submissions[1]) assert.ok(submissions[1].elapsed - submissions[0].elapsed >= 1500);
    return { result, clicks: submissions.length, writes };
  } finally { window.close(); }
}

test('retries persistent empty results once with the same keyword, then exports without touching sort controls', async () => {
  const { result, clicks } = await runEmptySearch('recover');
  assert.equal(clicks, 2);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data.products.map(p => p.id), ['601099589300581']);
});

test('does not resubmit if results arrive during the wait or just before clicking', async () => {
  for (const scenario of ['transient', 'late']) {
    const { result, clicks } = await runEmptySearch(scenario);
    assert.equal(clicks, 1);
    assert.equal(result.status, 'completed');
  }
});

test('does not export recommendations or repeat clicks after an empty retry, user edit or verification', async () => {
  for (const scenario of ['empty', 'edited', 'verification']) {
    const { result, clicks, writes } = await runEmptySearch(scenario);
    assert.equal(clicks, scenario === 'empty' ? 2 : 1);
    assert.equal(writes, 0);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.data.code, scenario === 'verification' ? 'verification-required' : 'search-empty');
  }
});

async function slowFirstPage(scenario) {
  const timeline = new Map();
  let elapsed = 0;
  let writes = 0;
  const product = { id: '601099589300581', title: 'Printed shirt',
    url: 'https://www.temu.com/shirt-g-601099589300581.html', images: [image] };
  function answer(operation) {
    if (!timeline.has(operation)) timeline.set(operation, elapsed);
    switch (operation) {
      case 'search': return { prepared: true };
      case 'search-submit': return { clicked: true };
      case 'search-state': return { ready: true };
      case 'sort': return { chosen: true };
      case 'sort-state': return { sorted: true };
      case 'snapshot': {
        const loading = elapsed - timeline.get('sort-state');
        if (scenario === 'verification') return { code: 'verification-required' };
        if (scenario === 'lost') return { code: 'sort-not-ready' };
        return { sorted: true, products: scenario === 'slow' && loading >= 22000 ? [product] : [] };
      }
      case 'diagnose': return { diagnostic: { keywordMatches: true, sortState: scenario === 'lost' ? 'relevance' : 'top-sales' } };
      default: assert.fail('Unexpected operation ' + operation);
    }
  }
  const result = await executeMarketSearch({ sort: 'top-sales', keyword: 'printed shirt', outputRoot: '/tmp' }, { approved: true }, {
    api: {
      permissions: { contains: async () => true },
      tabs: { create: async () => ({ id: 1 }), get: async () => ({ url: resultPage }), remove: async () => {} },
      scripting: { executeScript: async ({ args }) => [{ result: answer(args[0]) }] },
    },
    fs: async (action, req) => {
      if (action === 'stat') return { kind: 'directory' };
      writes++;
      if (action === 'writeHostedFile') return { offset: req.offset + Buffer.from(req.data, 'base64').length };
    },
    pause: async ms => { elapsed += ms; },
    fetcher: async () => new Response(png),
  });
  assert.ok(timeline.get('search-submit') - timeline.get('search') >= 2000);
  assert.ok(timeline.get('sort') - timeline.get('search-state') >= 3000);
  assert.ok(timeline.get('snapshot') - timeline.get('sort-state') >= 3000);
  return { result, writes, waitMs: elapsed - timeline.get('snapshot') };
}

test('paces search and sorting and accepts products arriving 22s after Top sales', async () => {
  const { result } = await slowFirstPage('slow');
  assert.equal(result.status, 'completed');
  assert.equal(result.data.count, 1);
});

test('bounds empty list polling, distinguishes lost sorting and stops on verification', async () => {
  for (const scenario of ['lost', 'blank', 'verification']) {
    const { result, writes, waitMs } = await slowFirstPage(scenario);
    assert.equal(writes, 0);
    assert.equal(result.status, 'needs_review');
    if (scenario === 'verification') {
      assert.equal(result.data.code, 'verification-required');
      assert.equal(waitMs, 0);
    } else {
      assert.equal(result.data.code, 'results-missing');
      assert.equal(waitMs, 30000);
      assert.match(result.message, scenario === 'lost' ? /销量排序/ : /商品列表/);
    }
  }
});

test('default snapshots and pagination preserve storefront order without requiring a sort control', () => {
  const { window } = pageRun('<main><a href="/a-g-601099589300589.html">A hoodie</a>' +
    '<a href="/b-g-601099589300581.html">B hoodie</a></main><button>See more items</button>');
  const run = window.eval('(' + temuMarketPage.toString() + ')');
  const read = (op, sort) => run(op, keyword, [], false, sort);
  assert.equal(read('snapshot', 'top-sales').code, 'sort-not-ready');
  const page = read('snapshot');
  assert.equal(page.sorted, false);
  assert.deepEqual(Array.from(page.products, row => row.title), ['A hoodie', 'B hoodie']);
  assert.equal(read('next', 'top-sales').code, 'sort-not-ready');
  assert.equal(read('next', 'default').clicked, true);
  window.close();
});
