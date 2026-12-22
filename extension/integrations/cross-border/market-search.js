import { hostedFs } from '../../flows/temu/hosted/output.js';
import { nativeMarketOutputDirectory } from '../../lib/native-host.js';
import { temuMarketPage } from './market-page.js';

const storefront = 'https://www.temu.com/';
const storefrontPermissionMessage = '请在跨境助手设置的「跨境 Bot 派单」中点击「允许 Temu 选品访问」。';
const maxFileBytes = 8 * 1024 * 1024;
const maxCatalogImageBytes = 160 * 1024 * 1024;
const defaultProductLimit = 90;
const inputSettleMs = 2_000;
const searchSettleMs = 3_000;
const sortSettleMs = 3_000;
const resultAttempts = 100; // 30s at the 300ms polling interval, excluding script execution.
const maxPreviewBytes = 150 * 1024;
const maxDecodePixels = 24_000_000;
const imageFailure = code => Object.assign(Error('商品图片读取失败。'), { code });

function normalizeOutputRoot(destination) {
  const windows = /^[A-Za-z]:[/\\]/u.test(destination);
  const normalized = windows ? destination.replace(/\\/gu, '/') : destination;
  const root = /^[A-Za-z]:\/+$/u.test(normalized) ? normalized.slice(0, 3) : normalized.replace(/\/+$/u, '');
  if (!/^(?:\/[^/]|[A-Za-z]:\/)/u.test(root) || root.length > 600 || /[\u0000-\u001f\u007f\\]/u.test(root) ||
      root.split('/').some(part => part === '.' || part === '..')) throw Error('请填写一个已存在的绝对输出目录。');
  return root;
}

function validateRequest(params) {
  const keyword = typeof params?.keyword === 'string' ? params.keyword.normalize('NFKC').trim() : '';
  const destination = typeof params?.outputRoot === 'string' ? params.outputRoot.trim() : '';
  const maxPages = params?.maxPages ?? 1;
  if (!keyword || keyword.length > 100 || /[\u0000-\u001f\u007f]/u.test(keyword)) throw Error('请输入有效的商品关键词。');
  const root = destination ? normalizeOutputRoot(destination) : '';
  if (params?.outputDirectory != null && params.outputDirectory !== 'choose') throw Error('请选择有效的商品输出目录。');
  if (root && params?.outputDirectory === 'choose') throw Error('请仅选择一种商品输出目录。');
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 3) throw Error('一次可读取 1–3 页 Temu 搜索结果。');
  const maxProducts = params?.maxProducts;
  if (maxProducts !== undefined && (!Number.isInteger(maxProducts) || maxProducts < 1 || maxProducts > 60)) {
    throw Error('指定的选品数量须为 1–60 之间的整数。');
  }
  const sort = params.sort ?? 'default';
  if (!['default', 'top-sales'].includes(sort)) throw Error('请选择有效的 Temu 选品排序。');
  return { keyword, root, maxPages, maxProducts, sort };
}

const review = (code, message, diagnostic) => ({
  status: 'needs_review', message, data: { code, ...(diagnostic && { diagnostic }) },
});
const verification = result => result?.code === 'verification-required';
const changedSite = result => result?.code === 'site-changed';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function poll(run, ready, signal, pause, attempts = 45) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    signal.throwIfAborted();
    const result = await run();
    if (verification(result) || changedSite(result) || ready(result)) return result;
    await pause(300);
  }
  return null;
}

function publicImage(reference) {
  try {
    const url = new URL(reference);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      /(?:^|\.)kwcdn\.com$/iu.test(url.hostname) && /^\/product\//iu.test(url.pathname) ? url : null;
  } catch { return null; }
}

function imageExtension(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  const sig = (...values) => values.every((value, index) => bytes[index] === value);
  if (sig(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (sig(0x52, 0x49, 0x46, 0x46) && [0x57, 0x45, 0x42, 0x50].every((value, index) => bytes[8 + index] === value)) return 'webp';
  const prefix = String.fromCharCode(...bytes.subarray(0, 32));
  if (prefix.slice(4, 8) === 'ftyp' && /avi[fs]/u.test(prefix.slice(8))) return 'avif';
  if (/^GIF8[79]a/u.test(prefix)) return 'gif';
  return '';
}

async function loadImage(url, signal, limit, fetcher) {
  let response;
  try {
    response = await fetcher(url.href, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      credentials: 'omit', redirect: 'follow', cache: 'no-store',
      headers: { Accept: 'image/webp,image/png,image/jpeg,image/*;q=0.7' },
    });
  } catch {
    signal.throwIfAborted();
    throw imageFailure('transport');
  }
  if (response.redirected && !publicImage(response.url)) {
    await response.body?.cancel();
    throw imageFailure('redirect');
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw imageFailure(response.status >= 400 && response.status <= 599 ? 'http-' + response.status : 'transport');
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw imageFailure('size');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw imageFailure('size');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function prepareImage(bytes, limit, decodeImage, makeCanvas) {
  const ext = imageExtension(bytes);
  if (!ext) throw imageFailure('format');
  if (!decodeImage) {
    if (ext === 'avif' || ext === 'gif') throw imageFailure('decoder');
    return { bytes, ext };
  }
  let bitmap;
  try {
    bitmap = await decodeImage(new Blob([bytes], { type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }));
  } catch { throw imageFailure('decoder'); }
  try {
    const { width, height } = bitmap;
    if (Math.min(width, height) < 120 || Math.max(width, height) / Math.min(width, height) > 4) {
      throw imageFailure('dimensions');
    }
    if (width * height > maxDecodePixels) throw imageFailure('size');
    if (ext !== 'avif' && ext !== 'gif') return { bytes, ext };
    if (!makeCanvas) throw imageFailure('decoder');
    const canvas = makeCanvas(width, height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const converted = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: 0.94 })).arrayBuffer());
    if (converted.byteLength > limit) throw imageFailure('size');
    const convertedExt = imageExtension(converted);
    if (convertedExt !== 'webp' && convertedExt !== 'png') throw imageFailure('format');
    return { bytes: converted, ext: convertedExt };
  } finally {
    bitmap.close?.();
  }
}
async function writeFile(fs, root, rel, bytes, signal) {
  for (let offset = 0; offset < bytes.length; offset += 450 * 1024) {
    signal.throwIfAborted();
    const part = bytes.subarray(offset, offset + 450 * 1024);
    let text = '';
    for (let index = 0; index < part.length; index += 16384) {
      text += String.fromCharCode(...part.subarray(index, index + 16384));
    }
    const end = offset + part.length;
    const ack = await fs('writeHostedFile', { root, rel, offset, data: btoa(text), final: end === bytes.length });
    if (ack.offset !== end) throw Error('本机助手未确认本次文件写入。');
  }
}

async function exportProducts(products, { keyword, sort, root, pages, hasMore, limitReached, interrupted },
    { fs, signal, fetcher, date, makeId, decodeImage, makeCanvas }) {
  const folder = 'Temu-选品-' + date.toISOString().replace(/\D/gu, '').slice(0, 14) + '-' + makeId();
  const path = root + (root.endsWith('/') ? '' : '/') + folder;
  await fs('ensureDir', { path });
  let imageCount = 0;
  let imageFailures = 0;
  let totalBytes = 0;
  const failureReasons = {};
  const saved = [];
  for (const { imageAlternates, ...row } of products) {
    const images = [];
    for (const reference of row.images) {
      signal.throwIfAborted();
      const candidates = [...new Set([reference, ...(imageAlternates?.[reference] || [])])].slice(0, 4);
      let asset, reason = 'source';
      const limit = Math.min(maxFileBytes, maxCatalogImageBytes - totalBytes);
      for (const candidate of candidates) {
        if (limit <= 0) { reason = 'size'; break; }
        const source = publicImage(candidate);
        if (!source) continue;
        try {
          const bytes = await loadImage(source, signal, limit, fetcher);
          asset = { source, ...await prepareImage(bytes, limit, decodeImage, makeCanvas) };
          break;
        } catch (error) {
          signal.throwIfAborted();
          reason = error.code || 'transport';
        }
      }
      if (!asset) {
        signal.throwIfAborted();
        imageFailures++;
        failureReasons[reason] = (failureReasons[reason] || 0) + 1;
        continue;
      }
      const { source, bytes, ext } = asset;
      await fs('ensureDir', { path: path + '/images/' + row.id });
      const imagePath = 'images/' + row.id + '/' + (images.length + 1) + '.' + ext;
      await writeFile(fs, path, imagePath, bytes, signal);
      images.push({ url: source.href, path: imagePath });
      totalBytes += bytes.length;
      imageCount++;
    }
    saved.push({ ...row, images });
  }
  const missingImages = saved.filter(row => !row.images.length).length;
  const catalog = {
    schemaVersion: 1, source: 'temu-storefront', keyword, sort,
    capturedAt: date.toISOString(), count: saved.length, imageCount, pages,
    hasMore, limitReached, interrupted, missingImages, imageFailures, imageFailureReasons: failureReasons, products: saved,
  };
  const encoder = new TextEncoder();
  await writeFile(fs, path, 'catalog.json', encoder.encode(JSON.stringify(catalog, null, 2) + '\n'), signal);
  const { products: rows, ...summary } = catalog;
  const preview = [];
  let previewBytes = 0;
  for (const row of rows) {
    const bytes = encoder.encode(JSON.stringify(row)).length + 1;
    if (previewBytes + bytes > maxPreviewBytes) break;
    previewBytes += bytes;
    preview.push(row);
  }
  return {
    status: imageFailures || missingImages || limitReached || interrupted ? 'needs_review' : 'completed',
    message: '已保存 ' + saved.length + ' 件商品和 ' + imageCount + ' 张图片。' +
      (missingImages ? '其中 ' + missingImages + ' 件没有可保存的图片。' : '') +
      (imageFailures ? ' 图片读取或格式失败 ' + imageFailures + ' 张。' : '') +
      (limitReached ? '本次结果达到采集上限。' : '') +
      (interrupted ? '下一批结果未能读取，目录保留了已经采集的商品。' : ''),
    data: { ...summary, path, outputRoot: root, manifest: 'catalog.json', products: preview, previewCount: preview.length },
  };
}

export async function executeMarketSearch(params, context = {}, {
  api = globalThis.chrome, fs = hostedFs, fetcher = fetch,
  localDirectory = nativeMarketOutputDirectory,
  pause = wait, date = new Date(), makeId = () => crypto.randomUUID(),
  decodeImage = typeof createImageBitmap === 'function' ? createImageBitmap.bind(globalThis) : undefined,
  makeCanvas = typeof OffscreenCanvas === 'function' ? (width, height) => new OffscreenCanvas(width, height) : undefined,
} = {}) {
  if (!context.approved) throw Error('请核对选品关键词和本地输出目录。');
  const { signal = new AbortController().signal } = context;
  const input = validateRequest(params);
  // A requested count is a successful stopping point. The default safety cap still needs review.
  const maxProducts = input.maxProducts ?? defaultProductLimit;
  signal.throwIfAborted();
  if (!input.root) {
    const choice = await localDirectory({ choose: params?.outputDirectory === 'choose', signal });
    signal.throwIfAborted();
    if (choice?.cancelled) return review('directory-cancelled', '已取消选择文件夹。');
    if (!choice?.ok || typeof choice.path !== 'string') {
      return review('directory-unavailable', choice?.error || '本机商品目录暂不可用。');
    }
    input.root = normalizeOutputRoot(choice.path);
  }
  const directory = await fs('stat', { path: input.root });
  if (directory.kind !== 'directory') return review('invalid-directory', '输出目录无效，请填入已存在的目录。');
  const [granted, bareGranted] = await Promise.all([
    api.permissions.contains({ origins: ['https://www.temu.com/*'] }),
    api.permissions.contains({ origins: ['https://temu.com/*'] }),
  ]);
  if (!granted && !bareGranted) return review('permission-required', storefrontPermissionMessage);

  const tab = await api.tabs.create({ url: storefront, active: false });
  try {
    let currentOrigin = new URL(storefront).origin;
    const run = async (operation, tabId = tab.id, attemptedImages) => {
      signal.throwIfAborted();
      const live = await api.tabs.get(tabId);
      // Lazy storefront images can keep the tab loading long after DOMContentLoaded.
      // Never inject during a pending navigation. The page script checks the DOM and route.
      if (live?.pendingUrl || !live?.url || live.url === 'about:blank' || live.discarded) return null;
      if (!/^https:\/\/(?:www\.)?temu\.com(?:\/|$)/u.test(live.url)) return { code: 'site-changed' };
      if (new URL(live.url).hostname === 'www.temu.com' ? !granted : !bareGranted) return { code: 'permission-required' };
      if (tabId === tab.id) currentOrigin = new URL(live.url).origin;
      try {
        const [response] = await api.scripting.executeScript({
          target: { tabId }, func: temuMarketPage,
          args: [operation, input.keyword, attemptedImages || [], live.status === 'loading', input.sort],
        });
        return response?.result;
      } catch (error) {
        if (/frame was removed|frame with id \d+ was removed|document (?:was unloaded|is unloading)/iu.test(error.message || '')) return null;
        throw error;
      }
    };
    const issue = result => verification(result)
      ? review('verification-required', 'Temu 前台显示验证提示，本轮暂停。')
      : result?.code === 'permission-required'
        ? review('permission-required', storefrontPermissionMessage)
        : changedSite(result) ? review('site-changed', '浏览器离开了 Temu 前台。') : null;
    const stop = result => Boolean(issue(result));
    const failure = async (code, message, phase) => {
      const observed = await run('diagnose');
      return issue(observed) || review(code, message, { phase, ...observed?.diagnostic });
    };
    const reuseSortedPage = async () => {
      if (typeof api.tabs.query !== 'function') return null;
      const activeOrigins = [
        ...(granted ? ['https://www.temu.com/*'] : []),
        ...(bareGranted ? ['https://temu.com/*'] : []),
      ];
      const candidates = (await api.tabs.query({ url: activeOrigins })).filter(candidate => {
        if (candidate.id === tab.id || !candidate.url || candidate.pendingUrl || candidate.status !== 'complete') return false;
        try {
          const url = new URL(candidate.url);
          const normalizeKeyword = value => String(value || '').normalize('NFKC').replace(/[‘’ʼ]/gu, "'")
            .trim().replace(/\s+/gu, ' ').toLowerCase();
          const key = normalizeKeyword(url.searchParams.get('search_key'));
          const expected = normalizeKeyword(input.keyword);
          // The injected snapshot still requires an exact input match for encoded plus signs.
          return /\/search_result\.html\/?$/u.test(url.pathname) &&
            (key === expected || (!expected.includes('+') && key.replaceAll('+', ' ') === expected));
        } catch { return false; }
      }).slice(0, 4);
      for (const candidate of candidates) {
        const snapshot = await run('snapshot', candidate.id);
        if (!snapshot?.sorted || !snapshot.products?.length) continue;
        const limitReached = input.maxProducts === undefined && snapshot.products.length > maxProducts;
        return exportProducts(snapshot.products.slice(0, maxProducts), { ...input, pages: 1,
          hasMore: snapshot.hasMore || snapshot.products.length > maxProducts, limitReached,
          interrupted: snapshot.hasMore && input.maxPages > 1 &&
            (input.maxProducts === undefined || snapshot.products.length < maxProducts) },
        { fs, signal, fetcher, date, makeId, decodeImage, makeCanvas });
      }
      return null;
    };
    const prepared = await poll(() => run('search'), result => result?.prepared || result?.clicked || stop(result), signal, pause, 20);
    if (stop(prepared)) return issue(prepared);
    if (prepared && !prepared.clicked) {
      // Let the storefront commit its controlled input before we verify and submit it.
      await pause(inputSettleMs);
      const submitted = await poll(() => run('search-submit'), result => result?.clicked || stop(result), signal, pause, 12);
      if (stop(submitted)) return issue(submitted);
    }
    let ready = await poll(() => run('search-state'), result => result?.ready || stop(result), signal, pause, 16);
    if (stop(ready)) return issue(ready);
    if (!ready && typeof api.tabs.update === 'function') {
      const checked = await run('diagnose');
      if (stop(checked)) return issue(checked);
      if (!checked) {
        // Search navigation may still be committing. Avoid starting a second search.
        ready = await poll(() => run('search-state'), result => result?.ready || stop(result), signal, pause);
      } else if (checked.diagnostic && !checked.ready) {
        // This is the public results page reached by Temu's own search button.
        const url = new URL('/search_result.html', currentOrigin);
        url.search = '?search_key=' + encodeURIComponent(input.keyword);
        await api.tabs.update(tab.id, { url: url.href });
        ready = await poll(() => run('search-state'), result => result?.ready || stop(result), signal, pause);
      } else if (checked?.ready) ready = checked;
    }
    if (stop(ready)) return issue(ready);
    if (!ready?.ready) return await failure('search-not-ready', '未能确认 Temu 已显示该关键词的搜索结果。', 'search');
    // Re-check the visible state for ~1.8s. A transient empty placeholder
    // must not cause a second submission or a premature "no results".
    const empty = result => result?.code === 'search-empty';
    const waitForResults = (operation, accept) => {
      let emptySamples = 0;
      return poll(() => run(operation), result => {
        emptySamples = empty(result) ? emptySamples + 1 : 0;
        return emptySamples >= 7 || accept(result) || stop(result);
      }, signal, pause, operation === 'snapshot' ? resultAttempts : undefined);
    };
    const firstPage = async () => {
      // The URL changes before the search data and controls finish rendering.
      await pause(searchSettleMs);
      if (input.sort !== 'top-sales') return waitForResults('snapshot', result => result?.products?.length);
      const selection = await waitForResults('sort', result => result?.chosen || result?.sorted);
      if (stop(selection) || empty(selection)) return selection;
      if (!selection) return { code: 'sort-missing' };
      if (!selection.sorted) {
        const sort = await waitForResults('sort-state', result => result?.sorted);
        if (stop(sort) || empty(sort)) return sort;
        if (!sort) return { code: 'sort-not-confirmed' };
      }
      // Top sales can be marked selected before the new list replaces the old one.
      await pause(sortSettleMs);
      return waitForResults('snapshot', result => result?.sorted && result.products?.length);
    };
    let first = await firstPage();
    if (empty(first)) {
      // Re-submit only the unchanged visible query in this task's tab. The
      // injected script checks both the route and empty state again at click time.
      const retry = await run('search-retry');
      if (stop(retry)) return issue(retry);
      if (retry && !retry.clicked && retry.code !== 'page-changed') {
        return review('search-empty', 'Temu 未显示商品，无法确认原搜索框，请核对后再试。');
      }
      first = await firstPage();
      if (empty(first)) return review('search-empty', retry?.clicked
        ? 'Temu 再次搜索同一关键词后仍没有结果，请稍后再试或更换关键词。'
        : 'Temu 暂无搜索结果，请稍后再试。');
    }
    if (stop(first)) return issue(first);
    if (first?.code === 'sort-missing') return await reuseSortedPage() || await failure('sort-missing', '未能选择 Temu 的 Top sales。', 'sort-select');
    if (first?.code === 'sort-not-confirmed') return await reuseSortedPage() || await failure('sort-not-confirmed', '未能确认 Temu 已选择 Top sales。', 'sort-verify');

    if (!first) {
      const observed = await run('diagnose');
      if (stop(observed)) return issue(observed);
      const diagnostic = observed?.diagnostic;
      const message = diagnostic?.keywordMatches === false
        ? 'Temu 搜索页面已变化，无法确认当前关键词。请重新选品。'
        : input.sort === 'top-sales' && diagnostic?.sortState && diagnostic.sortState !== 'top-sales'
          ? 'Temu 的销量排序未保持，已暂停采集。请重新选品。'
          : '等待商品列表约 30 秒后仍未读到可识别的商品，请稍后重试。';
      return review('results-missing', message, { phase: 'products', ...diagnostic });
    }

    const productsById = new Map();
    let page, pages = 0, interrupted = false;
    while (pages < input.maxPages) {
      const nextPage = pages === 0 ? first : await poll(() => run('snapshot'), result =>
        result?.products?.some(row => !productsById.has(row.id)) || stop(result), signal, pause);
      if (!nextPage || stop(nextPage)) {
        interrupted = true;
        break;
      }
      page = nextPage;
      pages++;
      const attemptedImages = [];
      while (attemptedImages.length < 8 && page.products.some(row => !row.images.length)) {
        const position = await run('reveal', tab.id, attemptedImages);
        if (!position?.revealed) break;
        attemptedImages.push(position.revealed);
        await pause(300);
        const current = await run('snapshot');
        if (stop(current)) return issue(current);
        if (current?.products?.length >= page.products.length) page = current;
      }
      for (const row of page.products) {
        if (!productsById.has(row.id) || row.images.length > productsById.get(row.id).images.length) productsById.set(row.id, row);
      }
      if (!page.hasMore || productsById.size >= maxProducts || pages === input.maxPages) break;
      const next = await run('next');
      if (stop(next)) {
        interrupted = true;
        break;
      }
      if (!next?.clicked) break;
    }
    const limitReached = input.maxProducts === undefined && (productsById.size > maxProducts ||
      productsById.size === maxProducts && page.hasMore && pages < input.maxPages);
    const products = [...productsById.values()].slice(0, maxProducts);
    return await exportProducts(products, { ...input, pages,
      hasMore: page.hasMore || productsById.size > maxProducts, limitReached, interrupted }, { fs, signal, fetcher, date, makeId, decodeImage, makeCanvas });
  } finally {
    await api.tabs.remove(tab.id).catch(() => {});
  }
}
