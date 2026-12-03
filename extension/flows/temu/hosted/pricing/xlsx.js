// Read the displayed (cached) values of a standard Excel export, including sparse cells.
export function openWorkbookArchive(bytes) {
  const data = new Uint8Array(bytes), view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const word = at => view.getUint16(at, true), long = at => view.getUint32(at, true);
  let end = data.length - 22;
  const limit = Math.max(0, end - 65535);
  while (end >= limit && (long(end) !== 0x06054b50 || end + 22 + word(end + 20) !== data.length)) end--;
  if (end < limit) throw Error("文件不是有效的 XLSX 工作簿。");
  const directoryStart = long(end + 16), directoryEnd = directoryStart + long(end + 12);
  const count = word(end + 10);
  if (directoryEnd > end || word(end + 4) || word(end + 6) || word(end + 8) !== count)
    throw Error("工作簿目录损坏。");
  let pos = directoryStart;
  const decoder = new TextDecoder(), entries = new Map();
  for (let i = 0; i < count; i++) {
    if (pos + 46 > directoryEnd || long(pos) !== 0x02014b50) throw Error("工作簿目录损坏。");
    const length = word(pos + 28);
    const next = pos + 46 + length + word(pos + 30) + word(pos + 32);
    if (!length || next > directoryEnd || word(pos + 34)) throw Error("工作簿目录损坏。");
    const name = decoder.decode(data.subarray(pos + 46, pos + 46 + length));
    if (entries.has(name)) throw Error("工作簿包含重复的文件名。");
    entries.set(name, {offset:long(pos + 42), size:long(pos + 20), rawSize:long(pos + 24), method:word(pos + 10)});
    pos = next;
  }
  const entryStream = (name, maximumExpandedBytes = 64000000) => {
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.rawSize > maximumExpandedBytes) throw Error("工作表过大。");
    if (entry.offset + 30 > directoryStart || long(entry.offset) !== 0x04034b50)
      throw Error("工作簿文件位置损坏。");
    const start = entry.offset + 30 + word(entry.offset + 26) + word(entry.offset + 28);
    if (start + entry.size > directoryStart) throw Error("工作簿文件位置损坏。");
    const compressed = data.subarray(start, start + entry.size);
    let stream = new Blob([compressed]).stream();
    if (entry.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));
    else if (entry.method !== 0 || entry.size !== entry.rawSize) throw Error("工作簿压缩格式不受支持。");
    let length = 0;
    return stream.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        length += chunk.length;
        if (length > entry.rawSize) throw Error("工作簿文件解压长度不一致。");
        controller.enqueue(chunk);
      },
      flush() { if (length !== entry.rawSize) throw Error("工作簿文件解压长度不一致。"); },
    }));
  };
  const readEntry = async name => {
    const stream = entryStream(name);
    return stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : null;
  };
  const readDocument = async name => {
    const entry = await readEntry(name);
    if (!entry) return null;
    const xml = decoder.decode(entry);
    if (/<!DOCTYPE/iu.test(xml)) throw Error("工作簿包含无效的 XML 声明。");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error("工作簿内容损坏。");
    return doc;
  };
  return { names: [...entries.keys()], readEntry, readDocument, entryStream };
}
const nodes = (root, name) => Array.from(root?.getElementsByTagNameNS("*", name) || []);
const richText = node => nodes(node, "t").map(n => n.textContent).join("");
export async function readLocalWorkbook(bytes) {
  const { readDocument: read } = openWorkbookArchive(bytes);
  const [book, rels, shared] = await Promise.all([read("xl/workbook.xml"),read("xl/_rels/workbook.xml.rels"),read("xl/sharedStrings.xml")]);
  if (!book || !rels) throw Error("缺少工作簿目录。");
  const strings = nodes(shared,"si").map(richText);
  const targets = new Map(nodes(rels,"Relationship").map(r => [r.getAttribute("Id"),r.getAttribute("Target")]));
  const sheets = [];
  for (const sheet of nodes(book,"sheet")) {
    const path = targets.get(sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","id"));
    if (!path) continue;
    const doc = await read(new URL(path, "https://xlsx.local/xl/workbook.xml").pathname.slice(1));
    const rows = [];
    for (const row of nodes(doc,"row")) {
      const cells = [];
      let previousColumn = -1;
      for (const c of nodes(row,"c")) {
        const col = (c.getAttribute("r") || "").match(/^[A-Z]+/)?.[0];
        if (c.hasAttribute("r") && !col) continue;
        const index = col ? [...col].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64,0) - 1 : previousColumn + 1;
        previousColumn = index;
        if (index >= 16384) throw Error("工作表列号超出 XLSX 范围。");
        const type = c.getAttribute("t"), val = nodes(c,"v")[0]?.textContent;
        cells[index] = type === "s" ? strings[Number(val)] : type === "inlineStr" ? richText(c) : val ?? "";
      }
      if (cells.some(v=>v !== "" && v != null)) rows.push(cells);
    }
    sheets.push({name:sheet.getAttribute("name"),rows});
  }
  return {sheets};
}
