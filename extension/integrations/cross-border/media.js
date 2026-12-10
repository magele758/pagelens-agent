import { hostedFs } from '../../flows/temu/hosted/output.js';
import { CGW_NODE_PATH, CGW_WORKER_CONTENT_TYPE, WORKER_MEDIA_MAX_BYTES, WORKER_MEDIA_TIMEOUT,
  gatewayWorkerBody, usesGatewaySession } from './worker-transport.js';

const MAX_TOTAL = 48 * 1024 * 1024;
const MAX_COUNT = 24;
const TEMU_MUG_IMAGE_BYTES = 2 * 1024 * 1024;
const TEMU_MUG_IMAGE_SIDE = 4096;
const WORKER_MEDIA_PATH = /^\/api\/worker\/media\/[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]{1,100}\.jpg$/u;
const GATEWAY_MEDIA_PREFIX = CGW_NODE_PATH + '/api/worker/media/';
const GATEWAY_MEDIA_REFERENCE = /^([A-Za-z0-9_-]{43})\/(\d{1,2})\.jpg$/u;
const LOCAL_MEDIA_REFERENCE = /^([A-Za-z0-9_-]{43})\/([0-9]|1[0-9]|2[0-3])\.jpg$/u;

export function loopbackMediaWorkerBase(value, workbenchOrigin) {
  if (typeof value !== 'string') return undefined;
  try {
    const workbench = new URL(workbenchOrigin);
    const candidate = new URL(value);
    const local = url => url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    if (local(workbench) && local(candidate) && value === candidate.origin + '/api/worker') return value;
  } catch { /* An advertised material reference is optional. */ }
}

function isLoopbackWorkerMedia(url, workerOrigin) {
  return url.protocol === 'http:' && url.origin === workerOrigin &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.href === url.origin + url.pathname && WORKER_MEDIA_PATH.test(url.pathname);
}

export function normalizeMediaOrigins(value) {
  return [...new Set(String(value || '').split(/[,\n]/u).map(part => part.trim()).filter(Boolean).map(part => {
    const url = new URL(part);
    if (url.protocol !== 'https:' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw Error('素材授权范围请输入 HTTPS 站点源（不带路径）。');
    return url.origin;
  }))].slice(0, 8);
}

function encode(bytes) {
  let value = '';
  for (let i = 0; i < bytes.length; i += 16384) value += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(value);
}

function extension(bytes) {
  const at = (start, values) => values.every((item, index) => bytes[start + index] === item);
  if (at(0, [255, 216, 255])) return 'jpg';
  if (at(0, [137,80,78,71,13,10,26,10])) return 'png';
  if (at(0, [82,73,70,70]) && at(8, [87,69,66,80])) return 'webp';
  throw Error('素材格式无法识别，须为 PNG、JPEG 或 WebP。');
}

async function readImage(url, request, limit, signal, fetcher) {
  const response = await fetcher(url, {
    ...request,
    signal: AbortSignal.any([signal, AbortSignal.timeout(WORKER_MEDIA_TIMEOUT)]),
    redirect: 'error', cache: 'no-store',
  });
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    throw Error('素材下载失败或超出大小限制。');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw Error('素材超出大小限制。');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const imageList = value => Array.isArray(value) ? value : [];

function temuMugGalleryReferences(product) {
  const references = new Set([product.imagePath, ...imageList(product.mainImages || product.images),
    ...imageList(product.galleryImages), ...imageList(product.detailImages), ...imageList(product.sharedGalleryImages),
    ...imageList(product.temu?.sharedGalleryImages)]);
  for (const group of imageList(product.variantGroups)) {
    for (const option of imageList(group?.options)) {
      references.add(option?.imagePath);
      for (const reference of imageList(option?.galleryImages)) references.add(reference);
    }
  }
  references.delete(product.sizeChartImagePath);
  references.delete(product.temu?.sizeChartImagePath);
  return references;
}

async function stageSquareMugImage(bytes, limit, signal, decodeImage, makeCanvas) {
  const ext = extension(bytes);
  const type = 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
  let bitmap;
  try { bitmap = await decodeImage(new Blob([bytes], { type })); } catch {
    throw Error('无法读取马克杯素材的图片尺寸。');
  }
  try {
    signal.throwIfAborted();
    const { width, height } = bitmap;
    const side = Math.max(width, height);
    if (![width, height].every(size => Number.isSafeInteger(size) && size >= 1) || side > TEMU_MUG_IMAGE_SIDE)
      throw Error('马克杯素材单边不能超过 4096 像素。');
    if (width === height) {
      if (bytes.byteLength > limit) throw Error('马克杯方图超过上传大小限制。');
      return bytes;
    }
    if (!makeCanvas) throw Error('当前浏览器无法在本机补齐马克杯图片白边。');
    const canvas = makeCanvas(side, side);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw Error('当前浏览器无法在本机补齐马克杯图片白边。');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, side, side);
    ctx.drawImage(bitmap, Math.floor((side - width) / 2), Math.floor((side - height) / 2));
    // Keep the full canvas and prefer lossless PNG when it fits Temu's limit.
    for (const format of [{ type: 'image/png' }, { type: 'image/jpeg', quality: 0.95 }, { type: 'image/jpeg', quality: 0.90 }]) {
      const blob = await canvas.convertToBlob(format);
      signal.throwIfAborted();
      if (blob.size && blob.size <= limit && blob.type === format.type) return new Uint8Array(await blob.arrayBuffer());
    }
    throw Error('补齐白边后的马克杯图片超过上传大小限制。');
  } finally { bitmap.close?.(); }
}

export async function materializeProduct(raw, { signal, mediaOrigins, workerOrigin, workerBase, fs = hostedFs,
    fetcher = fetch, fetchWorkerMedia, loopbackMediaBase, squareTemuMugGallery = false,
    decodeImage = globalThis.createImageBitmap?.bind(globalThis),
    makeCanvas = typeof OffscreenCanvas === 'function' ? (width, height) => new OffscreenCanvas(width, height) : undefined } = {}) {
  const allowed = new Set([...(mediaOrigins || []), workerOrigin]);
  const gatewayOrigin = workerBase && usesGatewaySession(workerBase) ? new URL(workerBase).origin : undefined;
  const loopbackPrefix = fetchWorkerMedia && loopbackMediaWorkerBase(loopbackMediaBase, workerOrigin) &&
    loopbackMediaBase + '/media/';
  let work;
  const batchId = crypto.randomUUID();
  const files = new Map();
  const mugGallery = squareTemuMugGallery ? temuMugGalleryReferences(raw) : undefined;
  let total = 0;
  async function stage(reference) {
    if (typeof reference !== 'string' || !reference.trim()) return undefined;
    let url;
    try { url = new URL(reference); } catch { throw Error('插件只接受已授权的素材链接。'); }
    const loopbackRef = loopbackPrefix && reference === url.href && reference.startsWith(loopbackPrefix) &&
      LOCAL_MEDIA_REFERENCE.exec(reference.slice(loopbackPrefix.length));
    const allowedHttps = url.protocol === 'https:' && !url.username && !url.password &&
      !url.hash && allowed.has(url.origin);
    if (!allowedHttps && !loopbackRef && (fetchWorkerMedia || !isLoopbackWorkerMedia(url, workerOrigin))) {
      throw Error('素材来源未授权，请在插件配对设置中登记对应 HTTPS 站点。');
    }
    if (files.has(url.href)) return files.get(url.href);
    if (files.size >= MAX_COUNT || total >= MAX_TOTAL) throw Error('商品素材超出数量或总大小限制。');
    let downloadUrl = url.href;
    let request = { credentials: 'omit' };
    let downloader = fetcher;
    if (loopbackRef || url.pathname.startsWith(GATEWAY_MEDIA_PREFIX)) {
      const asset = loopbackRef || (url.origin === gatewayOrigin && url.href === url.origin + url.pathname &&
        GATEWAY_MEDIA_REFERENCE.exec(url.pathname.slice(GATEWAY_MEDIA_PREFIX.length)));
      if (!asset)
        throw Error('派单素材链接无效或与当前工作台不匹配。');
      downloadUrl = workerBase + '/media';
      request = {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': CGW_WORKER_CONTENT_TYPE },
        body: gatewayWorkerBody(asset[1], { index: Number(asset[2]) }),
      };
      downloader = fetchWorkerMedia || fetcher;
    }
    const source = await readImage(downloadUrl, request, Math.min(WORKER_MEDIA_MAX_BYTES, MAX_TOTAL - total), signal, downloader);
    const bytes = mugGallery?.has(reference) ? await stageSquareMugImage(source,
      Math.min(TEMU_MUG_IMAGE_BYTES, MAX_TOTAL - total), signal, decodeImage, makeCanvas) : source;
    const index = files.size + 1;
    // Temu's material library shows basenames across products and browser tabs.
    const name = `${batchId}-${index}.${extension(bytes)}`;
    work ||= await fs('openCrossBorderMedia', {});
    if (!work.root || !work.folder) throw Error('本机助手未就绪，无法准备商品素材。');
    await fs('ensureDir', { path: work.root + '/' + work.folder });
    const rel = work.folder + '/' + name;
    for (let offset = 0; offset < bytes.length; offset += 450 * 1024) {
      signal.throwIfAborted();
      const chunk = bytes.subarray(offset, offset + 450 * 1024);
      const end = offset + chunk.length;
      const result = await fs('writeHostedFile', {
        root: work.root, rel, offset, data: encode(chunk), final: end === bytes.length,
      });
      if (result.offset !== end) throw Error('本机未确认商品素材写入。');
    }
    total += bytes.byteLength;
    const path = work.root + '/' + rel;
    files.set(url.href, path);
    return path;
  }
  async function list(value) {
    const result = [];
    for (const ref of imageList(value)) {
      const path = await stage(ref);
      if (path) result.push(path);
    }
    return result;
  }
  const release = async () => { if (work?.folder) await fs('closeCrossBorderMedia', { folder: work.folder }); };
  try {
    const product = { ...raw };
    delete product.images;
    delete product.imageFiles;
    // Reject old raw local paths independently of any remote reference.
    product.imagePath = await stage(raw.imagePath);
    product.mainImages = await list(raw.mainImages || raw.images);
    product.detailImages = await list(raw.detailImages);
    product.sharedGalleryImages = await list(raw.sharedGalleryImages);
    product.galleryImages = await list(raw.galleryImages);
    product.sizeChartImagePath = await stage(raw.sizeChartImagePath);
    if (raw.temu && typeof raw.temu === 'object') {
      product.temu = {
        ...raw.temu,
        sharedGalleryImages: await list(raw.temu.sharedGalleryImages || raw.sharedGalleryImages),
        sizeChartImagePath: await stage(raw.temu.sizeChartImagePath || raw.sizeChartImagePath),
      };
    }
    if (raw.variantGroups != null) {
      product.variantGroups = [];
      for (const group of raw.variantGroups) {
        const options = [];
        for (const option of group.options || []) options.push(typeof option === 'string' ? option : ({
          ...option, imagePath: await stage(option.imagePath), galleryImages: await list(option.galleryImages),
        }));
        product.variantGroups.push({ ...group, options });
      }
    }
    if (raw.skus != null) {
      product.skus = [];
      for (const sku of raw.skus) product.skus.push({ ...sku, imagePath: await stage(sku.imagePath) });
    }
    const variantSource = raw.shopee?.variant || raw.variant;
    if (variantSource && typeof variantSource === 'object') {
      const variant = { ...variantSource, imagePath: await stage(variantSource.imagePath) };
      if (Array.isArray(variantSource.options)) {
        variant.options = [];
        for (const option of variantSource.options)
          variant.options.push({ ...option, imagePath: await stage(option.imagePath) });
      }
      product.variant = variant;
    }
    return { product, approvedPaths: new Set(files.values()), assetPaths: files, root: work?.root, folder: work?.folder, release };
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}
