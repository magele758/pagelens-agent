import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const catalogPattern = /^[^/\\:\p{Cc}]{1,140}$/u;
const productPattern = /^[A-Za-z0-9_-]{1,100}$/u;
const fingerprintPattern = /^[a-f0-9]{64}$/u;
const transferPattern = /^[a-f0-9]{32}$/u;
const imagePattern = /^([1-9]\d?)\.(jpg|png|webp)$/u;
const archiveImagePattern = /^(main|reverse|print|construction|texture)\.(jpg|png|webp)$/u;
const receiptPattern = /^(main|construction|texture)(?:\.task)?\.json$/u;
const mimeByExtension = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const transportChunk = 384 * 1024;
const maxFile = 20 * 1024 * 1024;

function missing(error) {
  return ["ENOENT", "ENOTDIR"].includes(error?.code);
}

function child(base, name, kind, create = false) {
  const target = path.join(base, name);
  if (create) {
    try { fs.mkdirSync(target, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const info = fs.lstatSync(target);
  if (kind === "directory" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) {
    const error = new Error("本机商品目录包含无法使用的文件。");
    error.code = "ENOENT";
    throw error;
  }
  return target;
}

function readRegular(filename, maxSize) {
  const file = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > maxSize) return;
    return fs.readFileSync(file);
  } finally {
    fs.closeSync(file);
  }
}

function readJson(directory, name, maxSize) {
  try {
    const bytes = readRegular(path.join(directory, name), maxSize);
    if (bytes) return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u, ""));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !missing(error) && error?.code !== "ELOOP") throw error;
  }
}

function fsDirectories(directory, matches) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && matches.test(entry.name))
      .map(entry => entry.name);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

function directoryEntries(base, folder, matches) {
  try { return fsDirectories(child(base, folder, "directory"), matches); }
  catch (error) {
    if (!missing(error)) throw error;
    return [];
  }
}

function goodCatalog(value) {
  return value?.schemaVersion === 1 && value.source === "temu-storefront" && value.sort === "top-sales" &&
    Array.isArray(value.products) && value.products.length > 0 && value.products.length <= 500;
}

function validPhoto(file, type, size, digest, full) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size < 12 || info.size > maxFile ||
          (size !== undefined && size !== info.size)) return false;
      const head = Buffer.alloc(Math.min(info.size, 16 * 1024));
      if (fs.readSync(fd, head, 0, head.length, 0) !== head.length) return false;
      const first = head.subarray(0, 12);
      const raster = first[0] === 255 && first[1] === 216 && first[2] === 255 ? "image/jpeg"
        : first.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
          : first.toString("ascii", 0, 4) === "RIFF" && first.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : "";
      if (type !== raster) return false;
      if (digest === undefined) return true;
      const hash = createHash("sha256");
      if (full) hash.update(fs.readFileSync(fd));
      else {
        hash.update(head);
        const offset = Math.max(head.length, info.size - 16 * 1024);
        const tail = Buffer.alloc(info.size - offset);
        if (fs.readSync(fd, tail, 0, tail.length, offset) !== tail.length) return false;
        hash.update(tail);
      }
      return hash.digest("hex") === digest;
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!missing(error) && error?.code !== "ELOOP") throw error;
    return false;
  }
}

function confirmedSku(sku, fingerprint, id, variant) {
  const recorded = readJson(sku, "main.json", 1024);
  if (recorded?.version !== 1 || recorded.fingerprint !== fingerprint || recorded.jobId !== id + "/" + variant)
    return false;
  const matches = (entry, stem, companion = false) => {
    const ext = Object.keys(mimeByExtension).find(key => mimeByExtension[key] === entry?.type);
    return ext && fingerprintPattern.test(entry.digest || "") &&
      validPhoto(path.join(sku, stem + "." + ext), entry.type, entry.size, entry.digest, companion);
  };
  if (!matches(recorded, "main")) return false;
  const parts = recorded.companions;
  return parts === undefined || (parts && Object.keys(parts).length === 2 &&
    matches(parts.reverse, "reverse", true) && parts.print?.type === "image/png" && matches(parts.print, "print", true));
}

function confirmedLegacy(folder, id) {
  const receipt = readJson(folder, "images.json", 32 * 1024);
  return receipt?.catalogSourceId === id && typeof receipt.taskId === "string" && receipt.taskId &&
    Array.isArray(receipt.assets) && receipt.assets.length >= 1 && receipt.assets.length <= 24 &&
    receipt.assets.every(item => {
      const match = imagePattern.exec(item?.filename || "");
      return match && validPhoto(path.join(folder, item.filename), mimeByExtension[match[2]]);
    });
}

function archivedIds(base, candidates) {
  const completed = new Set();
  for (const fingerprint of directoryEntries(base, "rich-image-batches", fingerprintPattern)) {
    const run = path.join(base, "rich-image-batches", fingerprint);
    for (const id of fsDirectories(run, productPattern)) {
      if (!candidates.has(id) || completed.has(id)) continue;
      const product = path.join(run, id);
      if (fsDirectories(product, /^skc-[1-5]$/u)
        .some(variant => confirmedSku(path.join(product, variant), fingerprint, id, variant))) completed.add(id);
    }
  }
  const olderRuns = directoryEntries(base, "enriched", productPattern).map(name => path.join(base, "enriched", name));
  for (const folder of fsDirectories(base, /^temu-mug-pod-[a-f0-9]{24}$/u)) {
    const pod = path.join(base, folder);
    for (const preview of fsDirectories(pod, /^image-preview-[a-f0-9-]{36}$/u)) olderRuns.push(path.join(pod, preview));
    olderRuns.push(pod);
  }
  for (const run of olderRuns) {
    for (const id of fsDirectories(run, productPattern)) {
      if (candidates.has(id) && !completed.has(id) && confirmedLegacy(path.join(run, id), id)) completed.add(id);
    }
  }
  return completed;
}

function recentCatalogs(root) {
  const sources = [];
  for (const folder of fsDirectories(root, catalogPattern)) {
    const directory = path.join(root, folder);
    const catalog = readJson(directory, "catalog.json", 2 * 1024 * 1024);
    if (!goodCatalog(catalog)) continue;
    const capturedAt = Date.parse(catalog.capturedAt);
    if (!Number.isFinite(capturedAt)) continue;
    sources.push({ folder, capturedAt, products: catalog.products });
  }
  sources.sort((left, right) => right.capturedAt - left.capturedAt || left.folder.localeCompare(right.folder));
  const recent = sources.slice(0, 15);
  const candidates = new Set(recent.flatMap(source => source.products.map(row => row?.id).filter(id => productPattern.test(id || ""))));
  const completedIds = new Set();
  // A newer capture can repeat products whose verified images were saved in an older folder.
  for (const { folder } of sources) {
    for (const id of archivedIds(path.join(root, folder), candidates)) completedIds.add(id);
  }
  return { folders: recent.map(({ folder }) => folder), completedIds: [...completedIds] };
}

function permitted(parts) {
  const [archive, run, id, view, file] = parts;
  if (archive !== "rich-image-batches" || (run !== undefined && !fingerprintPattern.test(run)) ||
      (id !== undefined && !productPattern.test(id))) return;
  if (parts.length < 4) return "directory";
  if (parts.length === 4 && view === "print-analysis.json") return "receipt";
  if (!/^(?:skc-[1-5]|shared)$/u.test(view)) return;
  if (parts.length === 4) return "directory";
  if (parts.length === 5 && receiptPattern.test(file)) return "receipt";
  if (parts.length === 5 && archiveImagePattern.test(file)) return "image";
}

function chunk(filename, offset, limit) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("无效的本机文件读取位置。");
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit || offset > stat.size)
      throw new Error("本机商品文件过大或已变化。");
    const bytes = Buffer.alloc(Math.min(stat.size - offset, transportChunk));
    if (fs.readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length)
      throw new Error("本机商品文件已变化。");
    return { data: bytes.toString("base64"), size: stat.size,
      fileVersion: stat.mtimeMs + "/" + stat.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function writeChunk(directory, name, { offset, data, transfer, final }, limit) {
  if (!Number.isSafeInteger(offset) || offset < 0 || typeof final !== "boolean" ||
      !transferPattern.test(transfer || "") || typeof data !== "string" || data.length % 4 ||
      data.length > transportChunk * 4 / 3 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data))
    throw new Error("无效的本机图片分块。");
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || offset + bytes.length > limit) throw new Error("本机文件大小无效。");
  const temporary = path.join(directory, "." + name + "." + transfer + ".part");
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW |
    (offset === 0 ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== offset ||
        fs.writeSync(fd, bytes, 0, bytes.length, offset) !== bytes.length)
      throw new Error("本机文件写入已中断。");
  } finally {
    fs.closeSync(fd);
  }
  if (final) fs.renameSync(temporary, path.join(directory, name));
  return { offset: offset + bytes.length };
}

function removeFile(filename) {
  try { fs.unlinkSync(filename); } catch (error) { if (!missing(error)) throw error; }
}

function operation(root, req) {
  if (req.action === "recent") return recentCatalogs(root);
  if (typeof req.folder !== "string" || !catalogPattern.test(req.folder) ||
      [".", ".."].includes(req.folder) || !Array.isArray(req.parts) || req.parts.length > 5 ||
      req.parts.some(part => typeof part !== "string" || !catalogPattern.test(part) || [".", ".."].includes(part)))
    throw new Error("无效的本机商品目录。");
  const source = child(root, req.folder, "directory");
  const catalog = readJson(source, "catalog.json", 2 * 1024 * 1024);
  if (!goodCatalog(catalog)) throw new Error("所选目录没有有效的选品记录。");
  const parts = req.parts;
  let type = permitted(parts);
  if (req.action === "read" && parts.length === 1 && parts[0] === "catalog.json") type = "manifest";
  if (req.action === "read" && parts.length === 3 && parts[0] === "images" &&
      productPattern.test(parts[1]) && imagePattern.test(parts[2]) &&
      catalog.products.some(row => row.id === parts[1] && Array.isArray(row.images) &&
        row.images.some(image => image?.path === parts.join("/")))) type = "image";
  if (!type) throw new Error("此操作仅支持本机选品和富图文件。");
  if (req.action === "mkdir" && type === "directory") {
    parts.reduce((base, name) => child(base, name, "directory", true), source);
    return {};
  }
  if (type === "directory" || !parts.length) throw new Error("请选择本机富图文件。");
  const name = parts.at(-1);
  const directory = parts.slice(0, -1).reduce((base, part) => child(base, part, "directory"), source);
  const limit = type === "manifest" ? 2 * 1024 * 1024 : type === "receipt" ? 32 * 1024 : maxFile;
  if (req.action === "read") return chunk(child(directory, name, "file"), req.offset, limit);
  if (parts[0] !== "rich-image-batches") throw new Error("只能写入本机富图目录。");
  if (req.action === "write") return writeChunk(directory, name, req, limit);
  if (req.action === "abort" && transferPattern.test(req.transfer || "")) {
    removeFile(path.join(directory, "." + name + "." + req.transfer + ".part"));
    return {};
  }
  if (req.action === "remove-task" && type === "receipt" && name.endsWith(".task.json")) {
    removeFile(path.join(directory, name));
    return {};
  }
  throw new Error("此操作仅支持本机选品和富图文件。");
}

export function handleRichImageCatalog(request, home) {
  if (request?.scope === "agent") return { ok: false, error: "仅允许 PageLens 工作台访问本机选品。" };
  try {
    const root = child(child(fs.realpathSync(home), "PageLens", "directory"), "跨境商品", "directory");
    return { ok: true, ...operation(root, request) };
  } catch (error) {
    if (missing(error) && request.action === "recent") return { ok: true, folders: [], completedIds: [] };
    if (missing(error)) return { ok: false, code: "not-found", error: "本机商品文件不存在。" };
    return { ok: false, error: error?.code ? "无法读取或保存本机商品文件。" : error.message };
  }
}
