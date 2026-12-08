import { hostedFs } from '../../flows/temu/hosted/output.js';
import { chooseNativeCatalogDirectory } from '../../lib/native-host.js';
import { temuMarketPage } from './market-page.js';

const storefront = 'https://www.temu.com/';
const maxFileBytes = 8 * 1024 * 1024;
const maxCatalogImageBytes = 160 * 1024 * 1024;
const defaultMaxProducts = 90;
const maxPreviewBytes = 150 * 1024;
const maxDecodePixels = 24_000_000;
const imageFailure = code => Object.assign(Error('商品图片读取失败。'), { code });
const mugTitle = /\bmugs?\b|\b(?:coffee|tea) cups?\b|马克杯|咖啡杯|陶瓷杯/iu;
const mugAccessory = /\b(?:mug|cup)\s+(?:warmers?|holders?|racks?|lids?|sleeves?|press(?:es)?|decals?|stickers?)\b|杯架|杯套|杯垫|杯盖/iu;
const mugCandidate = ({ title }) => typeof title === 'string' && mugTitle.test(title) && !mugAccessory.test(title);

function catalogRoot(value) {
  if (typeof value !== 'string' || !value || value.length > 600 || /[\u0000-\u001f\u007f]/u.test(value)) return '';
  const normalized = value.replaceAll('\\', '/');
  if (normalized.split('/').some(part => part === '.' || part === '..')) return '';
  if (/^[A-Za-z]:\//u.test(normalized) || /^\/\/[^/]+\/[^/]+(?:\/|$)/u.test(normalized)) {
    if (/[<>:"|?*]/u.test(normalized.replace(/^[A-Za-z]:/u, ''))) return '';
    return (/^[A-Za-z]:\/+$/u.test(normalized) ? normalized.slice(0, 3) : normalized.replace(/\/+$/u, '')).replaceAll('/', '\\');
  }
  return /^\/(?!\/)/u.test(value) && !value.includes('\\') ? value.replace(/\/+$/u, '') || '/' : '';
}

function childPath(parent, ...parts) {
  const separator = parent.includes('\\') ? '\\' : '/';
  return [parent.endsWith(separator) ? parent.slice(0, -1) : parent, ...parts].join(separator);
}

function validateRequest(params) {
  const keyword = typeof params?.keyword === 'string' ? params.keyword.normalize('NFKC').trim() : '';
  const root = typeof params?.outputRoot === 'string' ? catalogRoot(params.outputRoot.trim()) : '';
  const choose = params?.outputDirectory === 'choose';
  const maxPages = params?.maxPages ?? 1;
  const maxProducts = params?.maxProducts ?? defaultMaxProducts;
  if (!keyword || keyword.length > 100 || /[\u0000-\u001f\u007f]/u.test(keyword)) throw Error('请输入有效的商品关键词。');
  if (params?.outputDirectory !== undefined && (!choose || params.outputRoot !== undefined)) throw Error('选品目录的设置无效。');
  if (params?.outputRoot !== undefined && !root) throw Error('选品目录须是有效的绝对路径。');
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 3) throw Error('一次可读取 1–3 页 Temu 搜索结果。');
  if (params?.maxProducts !== undefined && (!Number.isInteger(params.maxProducts) || maxProducts < 1 || maxProducts > 60))
    throw Error('指定 Temu 选品数量时，一次最多保存 60 件。');
  return { keyword, root, choose, maxPages, maxProducts, explicitLimit: params?.maxProducts !== undefined,
    mugs: params?.program === 'mug-pod' };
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

async function exportProducts(products, { keyword, root, pages, hasMore, limitReached, interrupted, maxProducts, explicitLimit },
    { fs, signal, fetcher, date, makeId, decodeImage, makeCanvas }) {
  const folder = 'Temu-选品-' + date.toISOString().replace(/\D/gu, '').slice(0, 14) + '-' + makeId();
  const path = childPath(root, folder);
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
      await fs('ensureDir', { path: childPath(path, 'images', row.id) });
      const imagePath = 'images/' + row.id + '/' + (images.length + 1) + '.' + ext;
      await writeFile(fs, path, imagePath, bytes, signal);
      images.push({ url: source.href, path: imagePath });
      totalBytes += bytes.length;
      imageCount++;
    }
    saved.push({ ...row, images });
  }
  const missingImages = saved.filter(row => !row.images.length).length;
  const shortfall = explicitLimit && saved.length < maxProducts;
  const catalog = {
    schemaVersion: 1, source: 'temu-storefront', keyword, sort: 'top-sales',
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
    status: imageFailures || missingImages || limitReached || interrupted || shortfall ? 'needs_review' : 'completed',
    message: '已保存 ' + saved.length + ' 件商品和 ' + imageCount + ' 张图片。' +
      (missingImages ? '其中 ' + missingImages + ' 件没有可保存的图片。' : '') +
      (imageFailures ? ' 图片读取或格式失败 ' + imageFailures + ' 张。' : '') +
      (limitReached ? '本次结果达到采集上限。' : '') +
      (interrupted ? '下一批结果未能读取，目录保留了已经采集的商品。' : '') +
      (shortfall ? `本轮未读到指定的 ${maxProducts} 件候选。` : ''),
    data: { ...summary, outputRoot: root, path, manifest: 'catalog.json', products: preview, previewCount: preview.length },
  };
}

export async function executeMarketSearch(params, context = {}, {
  api = globalThis.chrome, fs = hostedFs, fetcher = fetch,
  pickDirectory = chooseNativeCatalogDirectory,
  pause = wait, date = new Date(), makeId = () => crypto.randomUUID(),
  decodeImage = typeof createImageBitmap === 'function' ? createImageBitmap.bind(globalThis) : undefined,
  makeCanvas = typeof OffscreenCanvas === 'function' ? (width, height) => new OffscreenCanvas(width, height) : undefined,
} = {}) {
  if (!context.approved) throw Error('请核对选品设置后再开始。');
  const { signal = new AbortController().signal } = context;
  const input = validateRequest(params);
  const { maxProducts } = input;
  const candidatesFrom = rows => input.mugs ? rows.filter(mugCandidate) : rows;
  signal.throwIfAborted();
  try {
    if (input.choose) {
      const picked = await pickDirectory(signal);
      signal.throwIfAborted();
      if (picked?.cancelled) {
        return { status: 'needs_review', message: '已取消选择文件夹。', data: { code: 'directory-cancelled', preflight: true } };
      }
      if (!picked?.ok) return review('directory-picker-unavailable', picked?.error || '无法打开文件夹选择器。');
      input.root = catalogRoot(picked.path);
    } else if (input.root) {
      const directory = await fs('stat', { path: input.root });
      if (directory.kind !== 'directory') return review('invalid-directory', '选品文件夹无效。');
    } else {
      const directory = await fs('defaultCatalogOutputDirectory');
      input.root = catalogRoot(directory.path);
    }
  } catch (error) {
    signal.throwIfAborted();
    return review('directory-unavailable', error.message || '无法访问选品文件夹。');
  }
  if (!input.root) return review('invalid-directory', '选品文件夹无效。');
  const [granted, bareGranted] = await Promise.all([
    api.permissions.contains({ origins: ['https://www.temu.com/*'] }),
    api.permissions.contains({ origins: ['https://temu.com/*'] }),
  ]);
  if (!granted && !bareGranted) return review('permission-required', '当前浏览器助手未获 Temu 前台站点读取权限。');

  const tab = await api.tabs.create({ url: storefront, active: false });
  try {
    let currentOrigin = new URL(storefront).origin;
    const run = async (operation, tabId = tab.id, attemptedImages) => {
      signal.throwIfAborted();
      const live = await api.tabs.get(tabId);
      if (live?.pendingUrl || live?.status !== 'complete' || !live.url || live.url === 'about:blank') return null;
      if (!/^https:\/\/(?:www\.)?temu\.com(?:\/|$)/u.test(live.url)) return { code: 'site-changed' };
      if (new URL(live.url).hostname === 'www.temu.com' ? !granted : !bareGranted) return { code: 'permission-required' };
      if (tabId === tab.id) currentOrigin = new URL(live.url).origin;
      try {
        const [response] = await api.scripting.executeScript({
          target: { tabId }, func: temuMarketPage,
          args: attemptedImages ? [operation, input.keyword, attemptedImages] : [operation, input.keyword],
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
        ? review('permission-required', '当前浏览器助手未获 Temu 前台站点读取权限。')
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
          return /\/search_result\.html\/?$/u.test(url.pathname) &&
            normalizeKeyword(url.searchParams.get('search_key')) === normalizeKeyword(input.keyword);
        } catch { return false; }
      }).slice(0, 4);
      for (const candidate of candidates) {
        const snapshot = await run('snapshot', candidate.id);
        if (!snapshot?.sorted || !snapshot.products?.length) continue;
        const products = candidatesFrom(snapshot.products);
        if (!products.length) continue;
        const limitReached = !input.explicitLimit && products.length > maxProducts;
        return exportProducts(products.slice(0, maxProducts), { ...input, pages: 1,
          hasMore: snapshot.hasMore, limitReached, interrupted: snapshot.hasMore && input.maxPages > 1 && products.length < maxProducts },
        { fs, signal, fetcher, date, makeId, decodeImage, makeCanvas });
      }
      return null;
    };
    const prepared = await poll(() => run('search'), result => result?.prepared || result?.clicked || stop(result), signal, pause, 20);
    if (stop(prepared)) return issue(prepared);
    if (prepared && !prepared.clicked) {
      const submitted = await poll(() => run('search-submit'), result => result?.clicked || stop(result), signal, pause, 12);
      if (stop(submitted)) return issue(submitted);
    }
    let ready = await poll(() => run('search-state'), result => result?.ready || stop(result), signal, pause, 16);
    if (stop(ready)) return issue(ready);
    if (!ready && typeof api.tabs.update === 'function') {
      const checked = await run('diagnose');
      if (stop(checked)) return issue(checked);
      if (checked?.diagnostic && !checked.ready) {
        // This is the public results page reached by Temu's own search button.
        const url = new URL('/search_result.html', currentOrigin);
        url.searchParams.set('search_key', input.keyword);
        await api.tabs.update(tab.id, { url: url.href });
        ready = await poll(() => run('search-state'), result => result?.ready || stop(result), signal, pause);
      } else if (checked?.ready) ready = checked;
    }
    if (stop(ready)) return issue(ready);
    if (!ready?.ready) return failure('search-not-ready', '未能确认 Temu 已显示该关键词的搜索结果。', 'search');
    const selection = await poll(() => run('sort'), result => result?.chosen || result?.sorted || stop(result), signal, pause);
    if (stop(selection)) return issue(selection);
    if (!selection) return await reuseSortedPage() || failure('sort-missing', '未能选择 Temu 的 Top sales。', 'sort-select');
    const sort = selection.sorted ? selection : await poll(() => run('sort-state'), result => result?.sorted || stop(result), signal, pause);
    if (stop(sort)) return issue(sort);
    if (!sort) return await reuseSortedPage() || failure('sort-not-confirmed', '未能确认 Temu 已选择 Top sales。', 'sort-verify');

    const productsById = new Map();
    let page, pages = 0, interrupted = false;
    while (pages < input.maxPages) {
      const nextPage = await poll(() => run('snapshot'), result =>
        result?.products?.some(row => !productsById.has(row.id)) || stop(result), signal, pause);
      if (!nextPage || stop(nextPage)) {
        if (!productsById.size) return issue(nextPage) || failure('results-missing', '未能读取新的 Temu 搜索结果。', 'products');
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
      for (const row of candidatesFrom(page.products)) {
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
    const limitReached = !input.explicitLimit && (productsById.size > maxProducts ||
      productsById.size === maxProducts && page.hasMore && pages < input.maxPages);
    const products = [...productsById.values()].slice(0, maxProducts);
    if (input.mugs && !products.length) return failure('no-candidates', '这个关键词下未读取到可核对的马克杯商品。', 'products');
    return await exportProducts(products, { ...input, pages,
      hasMore: page.hasMore, limitReached, interrupted }, { fs, signal, fetcher, date, makeId, decodeImage, makeCanvas });
  } finally {
    await api.tabs.remove(tab.id).catch(() => {});
  }
}
