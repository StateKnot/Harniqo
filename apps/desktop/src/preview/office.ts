import { unzipSync } from 'fflate';
import { maxCharacters, type Preview } from '../shared/preview';

function elements(parent: Element | Document, name: string) {
  return Array.from(parent.getElementsByTagNameNS('*', name));
}

function xml(bytes?: Uint8Array) {
  if (!bytes) throw Error('missing_part');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/<!(?:DOCTYPE|ENTITY)|<\?xml-stylesheet/iu.test(text)) throw Error('unsafe_xml');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const all = doc.getElementsByTagName('*');
  if (all.length > 120000 || elements(doc, 'parsererror').length) throw Error('invalid_part');
  // Bound descendant queries and reject nested copies of the same logical record.
  for (const node of Array.from(all)) {
    let depth = 0;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (++depth > 64 || (node.localName === parent.localName && ['p','si','row','c','t'].includes(node.localName))) {
        throw Error('invalid_nesting');
      }
    }
  }
  return doc;
}

function paragraphs(doc: Document) {
  return elements(doc, 'p').map(p => Array.from(p.getElementsByTagName('*'), node => {
    if (node.localName === 't') return node.textContent;
    if (node.localName === 'tab' && node.parentElement?.localName === 'r') return '\t';
    if (node.localName === 'br' || node.localName === 'cr') return '\n';
    return '';
  }).join('')).join('\n');
}

// Follow only the local worksheet/slide identifiers. Ignore hyperlinks, media, scripts and external workbooks.
function orderedParts(parts: Record<string, Uint8Array>, sheet: boolean) {
  const dir = sheet ? 'xl' : 'ppt';
  const main = sheet ? 'workbook.xml' : 'presentation.xml';
  const refs = elements(xml(parts[dir + '/_rels/' + main + '.rels']), 'Relationship');
  const mapping = new Map(refs.filter(ref => !ref.hasAttribute('TargetMode') || ref.getAttribute('TargetMode') === 'Internal')
    .map(ref => [ref.getAttribute('Id'), ref.getAttribute('Target')]));
  return elements(xml(parts[dir + '/' + main]), sheet ? 'sheet' : 'sldId')
    .filter(el => !sheet || !el.hasAttribute('state') || el.getAttribute('state') === 'visible')
    .map(el => {
      const ref = Array.from(el.attributes).find(a => a.localName === 'id' && !!a.prefix);
      const target = ref && mapping.get(ref.value);
      const path = target?.startsWith('/') ? target.slice(1) : dir + '/' + target;
      if (!(sheet ? /^xl\/worksheets\/sheet\d+\.xml$/u : /^ppt\/slides\/slide\d+\.xml$/u).test(path)) throw Error('invalid_reference');
      return { path, name: el.getAttribute('name') ?? '' };
    });
}

function worksheet(doc: Document, shared?: Uint8Array) {
  const rich = (el: Element) => elements(el, 't').map(t => t.textContent).join('');
  const strings = shared ? elements(xml(shared), 'si').map(rich) : [];
  const lines: string[] = [];
  let length = 0;
  for (const row of elements(doc, 'row')) {
    if (['1','true'].includes(row.getAttribute('hidden') ?? '')) continue;
    const cells: string[] = [];
    for (const cell of elements(row, 'c')) {
      const type = cell.getAttribute('t');
      const key = cell.getAttribute('r') ?? '';
      const raw = elements(cell, 'v')[0]?.textContent ?? '';
      let value = raw;
      if (!raw && elements(cell, 'f').length) value = '[公式无缓存值]';
      else if (type === 's') {
        if (!/^\d+$/u.test(raw) || strings[Number(raw)] === undefined) throw Error('missing_string');
        value = strings[Number(raw)]!;
      } else if (type === 'inlineStr') value = rich(cell);
      else if (type === 'b' && raw) {
        if (raw !== '1' && raw !== '0') throw Error('invalid_boolean');
        value = raw === '1' ? 'TRUE' : 'FALSE';
      }
      if (!value) continue;
      length += key.length + value.length + 4;
      if (length > maxCharacters) throw Error('sheet_too_large');
      cells.push(key + ' ' + value);
    }
    if (cells.length) lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}

export function office(data: Uint8Array, format: 'docx' | 'xlsx' | 'pptx', page: number): Preview {
  const seen = new Set<string>();
  let total = 0;
  const parts = unzipSync(data, { filter(entry) {
    const { name, originalSize, size, compression } = entry;
    if (seen.has(name) || seen.size >= 2048 || name.length > 512) throw Error('invalid_archive');
    seen.add(name);
    if (!/^(?:word\/document|xl\/(?:workbook|sharedStrings|worksheets\/sheet\d+)|ppt\/(?:presentation|slides\/slide\d+))\.xml$|^(?:xl\/_rels\/workbook|ppt\/_rels\/presentation)\.xml\.rels$/u.test(name)) return false;
    total += originalSize;
    if (!Number.isSafeInteger(originalSize) || originalSize < 1 || originalSize > 4 * 1024 * 1024
      || total > 16 * 1024 * 1024 || (compression === 0 && size !== originalSize)) throw Error('part_limit');
    return true;
  } });
  if (format === 'docx') {
    if (page !== 1) throw Error('bad_page');
    return { kind: 'text', pages: 1, label: 'Word 正文', text: paragraphs(xml(parts['word/document.xml'])) };
  }
  const sheet = format === 'xlsx';
  const order = orderedParts(parts, sheet);
  const entry = order[page - 1];
  if (!entry) throw Error('bad_page');
  const doc = xml(parts[entry.path]);
  if (doc.documentElement.localName !== (sheet ? 'worksheet' : 'sld')) throw Error('invalid_part');
  return { kind: 'text', pages: order.length, label: sheet ? '工作表 ' + entry.name + ' · 原始值' : '幻灯片文字',
    text: sheet ? worksheet(doc, parts['xl/sharedStrings.xml']) : paragraphs(doc) };
}
