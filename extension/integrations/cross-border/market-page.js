/** Operates on the visible Temu storefront in a tab opened for this task. */
export function temuMarketPage(operation, keyword, attemptedImages = [], waitForDom = false, requestedSort = 'default') {
  const page = new URL(location.href);
  if (page.protocol !== 'https:' || !/^(?:www\.)?temu\.com$/u.test(page.hostname)) {
    return { code: 'site-changed' };
  }
  if (!document.body || (waitForDom && document.readyState === 'loading')) return null;
  const normalize = value => String(value || '').replace(/[\u200b-\u200f\u2060\ufeff]/gu, '')
    .replace(/\s+/gu, ' ').trim();
  const label = node => normalize(node.getAttribute('aria-label') || node.getAttribute('title') || node.innerText || node.textContent);
  const titleText = label(document.querySelector('title') || document.documentElement);
  const intro = normalize((document.body?.innerText || document.body?.textContent || '').slice(0, 2000));
  if (document.querySelector('iframe[src*="captcha" i], input[name="captcha"]') ||
      /security verification|verify (?:that )?you are human|please complete the verification to continue|安全验证|验证码/u.test(
        (titleText + ' ' + intro).toLowerCase(),
      )) {
    return { code: 'verification-required' };
  }
  const names = node => [
    node?.getAttribute('aria-label'), node?.getAttribute('title'),
    (node?.getAttribute('aria-labelledby') || '').split(/\s+/u)
      .map(id => document.getElementById(id)?.textContent || '').join(' '),
    node?.innerText || node?.textContent,
  ].map(normalize).filter(name => name && name.length <= 120);
  const visible = node => {
    if (!node || node.disabled || node.getAttribute('aria-disabled') === 'true' ||
        node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    for (let parent = node, depth = 0; parent && depth < 6; parent = parent.parentElement, depth++) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const selector = 'button, [role="button"], [role="combobox"], [role="option"], [role="menuitem"], [role="radio"], [aria-haspopup], [tabindex], input[type="submit"]';
  const choice = pattern => [...document.querySelectorAll(selector)].find(node =>
    names(node).some(name => pattern.test(name)) && visible(node),
  );
  const sortName = /^(?:sort by\b|排序(?:方式)?|sortieren nach\b)/iu;
  const topSales = /^(?:top sales|销量(?:优先|排序)?|按销量|meistverkauft)$/iu;
  const selectedSales = /^(?:sort by|排序(?:方式)?|sortieren nach)\s*(?:[：:\-–]\s*)?(?:top sales|销量(?:优先|排序)?|按销量|meistverkauft)(?:[\s,，.()（）]+(?:selected|current|已选|当前排序)[()（）.]*)?$/iu;
  const moreButton = () => choice(/^(?:see more items|load more(?: items)?|查看更多(?:商品)?|mehr artikel anzeigen)$/iu);
  const sortHeading = () => [...document.querySelectorAll('h2,h3,h4,h5,[role="heading"]')].find(node =>
    names(node).some(name => sortName.test(name)) && visible(node),
  );
  const sortButton = () => choice(sortName) || [...(sortHeading()?.querySelectorAll(selector) || [])].find(visible);
  const term = value => normalize(value).normalize('NFKC').replace(/[‘’ʼ]/gu, "'").toLowerCase();
  const hasSearchRoute = /\/search_result\.html\/?$/u.test(page.pathname);
  // Temu can rewrite form-encoded spaces to literal %2B in the results URL.
  // Only accept this ambiguous spelling when the visible search box agrees.
  function matchesSearch() {
    const key = page.searchParams.get('search_key');
    if (!hasSearchRoute || !key) return false;
    if (term(key) === term(keyword)) return true;
    return key.includes('+') && !keyword.includes('+') && term(key.replaceAll('+', ' ')) === term(keyword) &&
      term(searchInput()?.value) === term(keyword);
  }
  function sortSource() {
    const labels = [...names(sortButton()), ...names(sortHeading())];
    if (labels.some(name => selectedSales.test(name) || topSales.test(name))) return 'control';
    const option = choice(topSales);
    if (option && ['aria-selected', 'aria-checked', 'aria-current'].some(key => option.getAttribute(key) === 'true')) {
      return 'selected-option';
    }
    // Temu's visible Top sales option applied this exact public result filter in Chrome.
    if (!labels.some(name => /(?:relevance|相关性|relevanz|price low to high|price high to low)$/iu.test(name)) &&
        searchResult && page.searchParams.getAll('filter_items').length === 1 &&
        page.searchParams.get('filter_items') === '1:1') return 'result-filter';
    return '';
  }
  const sorted = () => Boolean(sortSource());
  const searchInput = () => [...document.querySelectorAll('input[type="search"], input[role="searchbox"], input[aria-label*="search" i], input[placeholder*="search" i], input[placeholder*="suchen" i], input[placeholder*="搜索"]')]
    .find(visible);
  const searchResult = matchesSearch();
  function state() {
    const sort = sortButton();
    return {
      route: hasSearchRoute ? 'search-results' : page.pathname === '/' ? 'home' : 'storefront',
      keywordMatches: searchResult,
      searchBoxFound: Boolean(searchInput()),
      sortControlFound: Boolean(sort),
      sortState: sorted() ? 'top-sales' : [...names(sort), ...names(sortHeading())].some(name => /relevance\b|相关性|relevanz\b/iu.test(name)) ? 'relevance' : 'unknown',
      ...(sortSource() && { sortSource: sortSource() }),
      topSalesOptionFound: Boolean(choice(topSales)),
    };
  }
  if (operation === 'search-state' || operation === 'diagnose') return { ready: searchResult, diagnostic: state() };

  // The results URL can be live while Temu is still rendering, or while it
  // shows an empty state above unrelated recommendations. Never infer empty
  // from a missing sort button or a slow product list.
  const empty = searchResult && /(?:no results for|keine ergebnisse für|未找到相关商品|暂无搜索结果)/iu.test(intro);
  const retry = operation === 'search-retry';
  if (retry && !empty) return { code: 'page-changed' };
  if (empty && !retry) return { code: 'search-empty' };
  if (operation === 'search' || operation === 'search-submit' || retry) {
    if (searchResult && !retry) return { prepared: true, clicked: true };
    const input = searchInput();
    if (!input) return { code: 'search-missing' };
    if (operation === 'search') {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, keyword);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { prepared: true };
    }
    if (term(input.value) !== term(keyword)) return { code: 'search-field-not-ready' };
    const submit = choice(/^(?:submit search|search|搜索|suchen)$/iu);
    if (!submit && !input.form?.requestSubmit) return { code: 'search-missing' };
    if (submit) submit.click();
    else input.form.requestSubmit();
    return { clicked: true };
  }

  if (!searchResult) return { code: 'search-not-ready' };
  if (operation === 'sort') {
    if (sorted()) return { sorted: true };
    const option = choice(topSales);
    if (option) {
      option.click();
      return { chosen: true };
    }
    const sort = sortButton();
    if (!sort) return { code: 'sort-missing' };
    if (sort.getAttribute('aria-expanded') !== 'true') sort.click();
    return { opened: true };
  }
  if (operation === 'sort-state') return { sorted: sorted() };
  const salesSelected = sorted();
  if (requestedSort === 'top-sales' && !salesSelected) return { code: 'sort-not-ready' };

  if (operation === 'next') {
    const more = moreButton();
    if (!more) return { ended: true };
    more.click();
    return { clicked: true };
  }

  function reference(anchor) {
    try {
      const url = new URL(anchor.href, page);
      if (url.origin !== page.origin) return null;
      const pathId = url.pathname.match(/-g-(\d{7,24})\.html$/u)?.[1];
      const goodsId = /\/goods(?:\.html)?\/?$/u.test(url.pathname) ? url.searchParams.get('goods_id') : '';
      const id = pathId || goodsId;
      if (!/^\d{7,24}$/u.test(id || '')) return null;
      return { id, url: url.origin + url.pathname + (pathId ? '' : '?goods_id=' + id) };
    } catch {
      return null;
    }
  }
  const linkedProducts = [...document.querySelectorAll('a[href]')]
    .map(anchor => ({ anchor, product: reference(anchor) })).filter(row => row.product);
  function productCard(anchor, id) {
    let card = anchor;
    for (let parent = anchor.parentElement, depth = 0; parent && depth < 7; parent = parent.parentElement, depth++) {
      if (/^(?:BODY|HTML|MAIN|SECTION)$/u.test(parent.tagName)) break;
      const nearby = [...parent.querySelectorAll('a[href]')].map(reference).filter(Boolean);
      if (nearby.some(product => product.id !== id)) break;
      card = parent;
    }
    return card;
  }
  const titleFor = anchor => label(anchor).replace(/[\s,.]*(?:opens? in (?:a )?new tab)[.!]?$/iu, '').trim();
  const safeImage = source => {
    try {
      const url = new URL(source, page);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
          !/(?:^|\.)kwcdn\.com$/iu.test(url.hostname) || !/^\/product\//iu.test(url.pathname)) return '';
      return url.href;
    } catch { return ''; }
  };
  function imagesFrom(card) {
    const photos = [...card.querySelectorAll('img,video[poster],[style*="background-image" i]')];
    return photos.flatMap(node => {
      if (/sprite|avatar|badge|logo/i.test(node.getAttribute('class') || '') ||
          (node.naturalWidth > 0 && Math.min(node.naturalWidth, node.naturalHeight) < 120)) return [];
      const inline = node.style.backgroundImage.match(/url\(["']?(https:[^"'()]+)["']?\)/iu)?.[1];
      const responsive = [node.getAttribute('srcset'), node.getAttribute('data-srcset'),
        ...[...node.closest('picture')?.querySelectorAll('source[srcset]') || []].map(tag => tag.getAttribute('srcset'))];
      const alternatives = responsive.filter(Boolean).flatMap(value =>
        value.split(/,\s+(?=https?:|\/\/)/iu).map(entry => entry.trim().split(/\s+/u)[0]).reverse());
      const sources = [node.currentSrc, node.getAttribute('data-src'), node.getAttribute('src'), node.poster, inline, ...alternatives];
      const urls = [...new Set(sources.map(safeImage).filter(Boolean))].slice(0, 4);
      return urls.length ? [urls] : [];
    });
  }

  const currencies = { '€': 'EUR', '£': 'GBP', 'US$': 'USD', 'CA$': 'CAD', 'AU$': 'AUD', 'MX$': 'MXN',
    'NZ$': 'NZD', 'C$': 'CAD', 'A$': 'AUD', 'R$': 'BRL', '₩': 'KRW', '¥': '', '$': '' };
  const explicitCurrency = page.pathname.match(/^\/(us|ca|au|mx|nz|jp|kr|br)(?:[-/])/iu)?.[1]?.toLowerCase();
  const dollarLocale = { us: 'USD', ca: 'CAD', au: 'AUD', mx: 'MXN', nz: 'NZD' };
  function readPrice(text) {
    const currencyPattern = '(?:US\\$|CA\\$|AU\\$|MX\\$|NZ\\$|C\\$|A\\$|R\\$|EUR|USD|GBP|CAD|AUD|NZD|MXN|BRL|JPY|KRW|CHF|PLN|SEK|NOK|DKK|CZK|[€£¥₩$])';
    const numberPattern = '(\\d[\\d\\s.,]*\\d|\\d)';
    const before = text.match(new RegExp('^(' + currencyPattern + ')\\s*' + numberPattern + '$', 'iu'));
    const after = before ? null : text.match(new RegExp('^' + numberPattern + '\\s*(' + currencyPattern + ')$', 'iu'));
    if (!before && !after) return null;
    const token = (before?.[1] || after[2]).toUpperCase();
    const currency = currencies[token] ?? token;
    const resolvedCurrency = currency || (token === '$' ? dollarLocale[explicitCurrency] : explicitCurrency === 'jp' ? 'JPY' : undefined);
    if (!resolvedCurrency) return null;
    const value = (before?.[2] || after[1]).replace(/\s/gu, '');
    const decimal = value.match(/[.,](\d{1,2})$/u);
    const amount = decimal ? Number(value.slice(0, decimal.index).replace(/[.,]/gu, '') + '.' + decimal[1])
      : Number(value.replace(/[.,]/gu, ''));
    return Number.isFinite(amount) ? { amount, currency: resolvedCurrency } : null;
  }
  const seen = new Map();
  for (const { anchor, product } of linkedProducts) {
    const title = titleFor(anchor);
    if (title.length < 4 || !title.match(/[\p{L}\p{N}]/u)) continue;
    const card = productCard(anchor, product.id);
    const imageOffers = new Map(imagesFrom(card).map(group => [group[0], group]));
    const images = [...imageOffers.keys()];
    const imageAlternates = Object.fromEntries([...imageOffers.entries()].filter(([, group]) => group.length > 1));
    if (seen.has(product.id) && (!images.length || seen.get(product.id).images.length)) continue;
    const ratings = [...card.querySelectorAll('[aria-label], [title]')].map(label);
    const ratingValue = ratings.map(value => value.match(/([0-5](?:[.,]\d{1,2})?)\s*(?:out of (?:five|5) stars|\/\s*5|von 5 sternen|星[评分]?)/iu))
      .find(Boolean)?.[1];
    const rating = ratingValue == null ? null : Number(ratingValue.replace(',', '.'));
    const visibleText = (card.innerText || card.textContent || '').split('\n').map(normalize).filter(Boolean);
    const leaves = [...card.querySelectorAll('div,span,p,b,strong')].filter(node => !node.children.length).map(label);
    const cardText = [...leaves, ...visibleText].join(' ');
    const reviewText = cardText.match(/(?<![\d.,])\b[\d.,]+\s*(?:reviews?|bewertungen)\b/iu)?.[0] || '';
    const soldText = cardText.match(/(?<![\d.,])\b[\d.,]+\s*[kmb]?\+?\s*(?:sold|verkauft)\b/iu)?.[0] || '';
    const reviewCount = reviewText ? Number(reviewText.match(/[\d.,]+/u)[0].replace(/[.,]/gu, '')) : null;
    const displayedPrices = [...card.querySelectorAll('[class*="price" i], [itemprop="price"], div, span, p, b, strong')]
      .filter(node => {
        if (node.closest('del,s,[class*="original" i],[class*="strike" i]')) return false;
        const control = node.closest('button,[role="button"]');
        return !control || !/^(?:rrp|original price|list price|uvp|参考价|划线价)\b/iu.test(label(control));
      })
      .map(node => normalize(node.innerText || node.textContent)).filter(value => value.length <= 36);
    const price = displayedPrices.map(readPrice).find(Boolean) || null;
    seen.set(product.id, {
      ...product, title: title.slice(0, 400), price,
      rating: rating != null && rating <= 5 ? rating : null, reviewCount, soldText, images,
      ...(Object.keys(imageAlternates).length && { imageAlternates }),
    });
  }
  const products = [...seen.values()];
  if (operation === 'reveal') {
    const missing = products.find(row => !row.images.length && !attemptedImages.includes(row.id));
    const anchor = linkedProducts.find(row => row.product.id === missing?.id)?.anchor;
    if (anchor) anchor.scrollIntoView({ block: 'center' });
    return { revealed: missing?.id };
  }
  return { sorted: salesSelected, hasMore: Boolean(moreButton()), products };
}
