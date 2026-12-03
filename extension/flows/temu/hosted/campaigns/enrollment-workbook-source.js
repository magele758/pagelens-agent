// Temu's native export uses a dense shared-string/numeric table. Retain its
// original styles and XML envelope, without constructing millions of DOM nodes.
import { openWorkbookArchive } from '../pricing/xlsx.js';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const maxWorksheetBytes = 512 * 1024 * 1024;
const maxEnvelopeBytes = 1024 * 1024;
const maxRowLength = 16 * 1024;
const maxRows = 1048576;
const invalid = () => Error('Temu 官方工作表的行结构、列类型或编号已变化。');
const cells = /<c(?: r="([A-K])([1-9]\d*)")? s="\d+"(?: t="(s|n)")?(?:\s*\/>|><v>([0-9]+(?:\.[0-9]+)?)<\/v><\/c>)/gy;

function nativeRow(xml, width, number, strings) {
  const start = xml.match(/^<row\s+r="([1-9]\d*)"(?:\s+[\w:-]+="[^<>"&]*")*\s*>/u);
  if (!start || Number(start[1]) !== number || number > maxRows) throw invalid();
  cells.lastIndex = start[0].length;
  const row = [];
  for (let column = 0; column < width; column++) {
    const cell = cells.exec(xml);
    if (!cell || (cell[1] && (cell[1].charCodeAt(0) - 65 !== column || Number(cell[2]) !== number))) throw invalid();
    const [, , , type, value] = cell;
    if (type === 's') {
      if (!/^\d+$/u.test(value) || strings[Number(value)] == null) throw invalid();
      row.push(strings[Number(value)]);
    } else row.push(value || '');
  }
  if (xml.slice(cells.lastIndex) !== '</row>') throw invalid();
  return row;
}

async function worksheet(archive, path, strings, width) {
  const stream = archive.entryStream(path, maxWorksheetBytes);
  if (!stream) throw invalid();
  const rows = [];
  const samples = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = stream.getReader();
  let buffer = '', before = '', ended = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (!before) {
        const tag = '<sheetData>';
        const offset = buffer.indexOf(tag);
        if (offset >= 0) {
          before = buffer.slice(0, offset + tag.length);
          buffer = buffer.slice(offset + tag.length);
        } else if (buffer.length > maxEnvelopeBytes || done) throw invalid();
      }
      if (before && !ended) {
        let offset = 0;
        for (;;) {
          const end = buffer.indexOf('</row>', offset);
          if (end < 0) break;
          if (end - offset > maxRowLength) throw invalid();
          const xml = buffer.slice(offset, end + 6).trim();
          rows.push(nativeRow(xml, width, rows.length + 1, strings));
          if (samples.length < 2) samples.push(xml);
          offset = end + 6;
        }
        buffer = buffer.slice(offset);
        if (/^\s*<\/sheetData>/u.test(buffer)) ended = true;
      }
      if (before && buffer.length > (ended ? maxEnvelopeBytes : maxRowLength)) throw invalid();
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (!ended || !rows.length || /<!DOCTYPE/iu.test(before + buffer)) throw invalid();
  const template = new DOMParser().parseFromString(before + samples.join('') + buffer, 'application/xml');
  if (template.querySelector('parsererror') || template.documentElement.namespaceURI !== spreadsheet ||
      template.documentElement.localName !== 'worksheet' || template.querySelectorAll('sheetData').length !== 1) throw invalid();
  return { rows, template };
}

export async function readTemuEnrollmentSource(bytes) {
  const archive = openWorkbookArchive(bytes);
  const [book, rels, shared] = await Promise.all(['xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml']
    .map(archive.readDocument));
  if (!book || !rels || shared?.documentElement.namespaceURI !== spreadsheet) throw invalid();
  const strings = [...shared.querySelectorAll('si')].map(item => item.children.length === 1 && item.firstElementChild.localName === 't'
    ? item.firstElementChild.textContent : [...item.querySelectorAll('t')].map(node => node.textContent).join(''));
  const sheets = [];
  const templates = new Map();
  const expected = ['活动申报价格', '活动库存'];
  const names = [...book.querySelectorAll('sheet')];
  if (names.length !== expected.length) throw invalid();
  for (const [index, name] of expected.entries()) {
    const info = names[index];
    const id = info.getAttributeNS(relationships, 'id');
    const targets = [...rels.querySelectorAll('Relationship')].filter(rel => rel.getAttribute('Id') === id);
    const path = 'xl/worksheets/sheet' + (index + 1) + '.xml';
    const resolved = targets.length === 1 && new URL(targets[0].getAttribute('Target'), 'https://xlsx.local/xl/workbook.xml');
    if (info.getAttribute('name') !== name || !resolved || resolved.origin !== 'https://xlsx.local' || resolved.pathname !== '/' + path)
      throw invalid();
    const { rows, template } = await worksheet(archive, path, strings, index ? 3 : 11);
    sheets.push({ name, rows });
    templates.set(path, template);
  }
  // A fresh shared-string document retains just the native root attributes.
  const dictionary = shared.implementation.createDocument(spreadsheet, 'sst');
  dictionary.replaceChild(dictionary.importNode(shared.documentElement, false), dictionary.documentElement);
  templates.set('xl/sharedStrings.xml', dictionary);
  return { sheets, templates };
}
