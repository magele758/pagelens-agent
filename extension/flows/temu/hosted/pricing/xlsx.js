// Read the displayed (cached) values of a standard Excel export, including sparse cells.
async function zipFiles(bytes) {
  const data = new Uint8Array(bytes), view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const word = at => view.getUint16(at, true), long = at => view.getUint32(at, true);
  let end = data.length - 22;
  const limit = Math.max(0, end - 65535);
  while (end >= limit && long(end) !== 0x06054b50) end--;
  if (end < limit) throw Error("文件不是有效的 XLSX 工作簿。");
  let pos = long(end + 16);
  const decoder = new TextDecoder(), entries = new Map();
  for (let i = 0; i < word(end + 10); i++) {
    if (long(pos) !== 0x02014b50) throw Error("工作簿目录损坏。");
    const length = word(pos + 28);
    const name = decoder.decode(data.subarray(pos + 46, pos + 46 + length));
    entries.set(name, {offset:long(pos + 42), size:long(pos + 20), rawSize:long(pos + 24), method:word(pos + 10)});
    pos += 46 + length + word(pos + 30) + word(pos + 32);
  }
  return async name => {
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.rawSize > 64000000) throw Error("工作表过大。");
    const start = entry.offset + 30 + word(entry.offset + 26) + word(entry.offset + 28);
    const compressed = data.subarray(start, start + entry.size);
    let xml;
    if (entry.method === 0) xml = decoder.decode(compressed);
    else if (entry.method === 8) xml = await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    else throw Error("工作簿压缩格式不受支持。");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error("工作簿内容损坏。");
    return doc;
  };
}
const nodes = (root, name) => Array.from(root?.getElementsByTagNameNS("*", name) || []);
const richText = node => nodes(node, "t").map(n => n.textContent).join("");
export async function readLocalWorkbook(bytes) {
  const read = await zipFiles(bytes);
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
      for (const c of nodes(row,"c")) {
        const col = (c.getAttribute("r") || "").match(/^[A-Z]+/)?.[0];
        if (!col) continue;
        const index = [...col].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64,0) - 1;
        const type = c.getAttribute("t"), val = nodes(c,"v")[0]?.textContent;
        cells[index] = type === "s" ? strings[Number(val)] : type === "inlineStr" ? richText(c) : val ?? "";
      }
      if (cells.some(v=>v !== "" && v != null)) rows.push(cells);
    }
    sheets.push({name:sheet.getAttribute("name"),rows});
  }
  return {sheets};
}
