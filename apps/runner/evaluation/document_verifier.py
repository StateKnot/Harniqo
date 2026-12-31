"""Offline structural checks on a single immutable candidate artifact, without rendering it."""
import csv
import hashlib
import io
import json
from pathlib import Path
import posixpath
import struct
from uuid import UUID
from xml.etree import ElementTree as ET
import zipfile
import zlib


REVISION = "4c5e2549-97bb-47d2-8af9-ecf75bd225fc"
MAX_FILE = 64 * 1024 * 1024
NS = 'http://schemas.openxmlformats.org/'
R = '{' + NS + 'officeDocument/2006/relationships}'
REL = '{' + NS + 'package/2006/relationships}'
W = '{' + NS + 'wordprocessingml/2006/main}'
P = '{' + NS + 'presentationml/2006/main}'
A = '{' + NS + 'drawingml/2006/main}'
X = '{' + NS + 'spreadsheetml/2006/main}'


class Unsupported(Exception):
    pass


def require(condition):
    if not condition:
        raise ValueError('invalid_document')


def limit(condition):
    if not condition:
        raise Unsupported()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Office:
    """Read only referenced package parts. Never resolve a relationship outside the archive."""
    def __init__(self, archive):
        self.archive = archive
        parts = archive.infolist()
        self.paths = set(archive.namelist())
        require(len(parts) == len(self.paths) and '[Content_Types].xml' in self.paths)
        limit(len(parts) <= 2048 and sum(p.file_size for p in parts) <= MAX_FILE)
        for p in parts:
            require(p.filename == p.orig_filename and not p.filename.startswith('/') and
                    '..' not in p.filename.split('/') and '\\' not in p.filename)
            limit(not p.flag_bits & 1 and p.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
        self.budget = MAX_FILE
        self.nodes = 300000
        self.main = self.targets('', 'officeDocument')
        require(len(self.main) == 1)
        self.main = next(iter(self.main.values()))
        ct = '{' + NS + 'package/2006/content-types}'
        types = self.xml('[Content_Types].xml', ct+'Types')
        overrides = [item.attrib['ContentType'] for item in types.findall(ct+'Override')
                     if item.get('PartName') == '/'+self.main]
        suffix = {'xl/workbook.xml':'spreadsheetml.sheet', 'word/document.xml':'wordprocessingml.document',
                  'ppt/presentation.xml':'presentationml.presentation'}[self.main]
        require(overrides == ['application/vnd.openxmlformats-officedocument.'+suffix+'.main+xml'])

    def xml(self, name, tag):
        size = self.archive.getinfo(name).file_size
        limit(size <= min(self.budget, 12 * 1024**2))
        self.budget -= size
        raw = self.archive.read(name)
        require(len(raw) == size and b'\0' not in raw)
        # Parse UTF-8 exclusively. Reject DTDs before handing any bytes to the parser.
        text = raw.decode('utf-8-sig')
        require('<!DOCTYPE' not in text and '<!ENTITY' not in text)
        self.nodes -= text.count('<')
        limit(self.nodes >= 0)
        root = ET.fromstring(text)
        require(root.tag == tag)
        return root

    def targets(self, source, kind):
        base, part = posixpath.split(source)
        root = self.xml(posixpath.join(base, '_rels', part + '.rels'), REL+'Relationships')
        result = {}
        seen = set()
        for link in root.findall(REL+'Relationship'):
            key = link.attrib['Id']
            require(key and key not in seen)
            seen.add(key)
            if link.attrib['Type'] != NS+'officeDocument/2006/relationships/'+kind:
                continue
            require(link.get('TargetMode', 'Internal') == 'Internal')
            target = link.attrib['Target']
            require(':' not in target and '\\' not in target)
            path = posixpath.normpath(posixpath.join(base, target)).lstrip('/')
            require(path in self.paths)
            result[key] = path
        return result


def paragraph(node, ns):
    return ''.join(t.text or '' for t in node.iter(ns+'t'))


def word(doc, checks):
    require(doc.main == 'word/document.xml')
    body = doc.xml(doc.main, W+'document').find(W+'body')
    require(body is not None)
    tables = body.findall(W+'tbl')
    paragraphs = [paragraph(p, W) for p in body.findall(W+'p')]

    def passes(c):
        if c['op'] == 'tables':
            return len(tables) == c['count']
        if c['op'] == 'paragraph':
            return any(c['contains'] in p for p in paragraphs)
        try:
            row = tables[c['table']-1].findall(W+'tr')[c['row']-1]
            cell = row.findall(W+'tc')[c['column']-1]
        except IndexError:
            return False
        return '\n'.join(paragraph(p, W) for p in cell.findall(W+'p')) == c['expected']
    return [passes(c) for c in checks]


def presentation(doc, checks):
    require(doc.main == 'ppt/presentation.xml')
    root = doc.xml(doc.main, P+'presentation')
    targets = doc.targets(doc.main, 'slide')
    slides = [targets[s.attrib[R+'id']] for s in root.findall(P+'sldIdLst/'+P+'sldId')]
    require(slides and len(set(slides)) == len(slides))
    texts = []
    for path in slides:
        shape = doc.xml(path, P+'sld').find(P+'cSld/'+P+'spTree')
        require(shape is not None)
        texts.append([paragraph(p, A) for p in shape.iter(A+'p')])
    return [len(slides) == c['count'] if c['op'] == 'slides' else
            c['slide'] <= len(slides) and any(c['contains'] in p for p in texts[c['slide']-1])
            for c in checks]


def rich_text(node):
    return ''.join(t.text or '' for t in node.findall(X+'t') + node.findall(X+'r/'+X+'t'))


def workbook(doc, checks):
    require(doc.main == 'xl/workbook.xml')
    root = doc.xml(doc.main, X+'workbook')
    targets = doc.targets(doc.main, 'worksheet')
    shared = doc.targets(doc.main, 'sharedStrings')
    limit(len(shared) <= 1)
    strings = [rich_text(t) for path in shared.values() for t in doc.xml(path, X+'sst').findall(X+'si')]
    sheets = {}
    for entry in root.findall(X+'sheets/'+X+'sheet'):
        name = entry.attrib['name']
        require(name and name not in sheets)
        sheets[name] = targets[entry.attrib[R+'id']]
    require(sheets and len(set(sheets.values())) == len(sheets))
    values = {}
    wanted = {(c['sheet'], c['address']) for c in checks if 'sheet' in c}
    for name, path in sheets.items():
        data = doc.xml(path, X+'worksheet').find(X+'sheetData')
        require(data is not None)
        for cell in data.iter(X+'c'):
            key = name,cell.get('r')
            if key not in wanted:
                continue
            require(key not in values)
            formula = cell.find(X+'f')
            value = cell.findtext(X+'v')
            if formula is not None:
                # Ignore cached formula results. Never evaluate spreadsheet expressions.
                values[key] = ('formula', formula.text)
                continue
            if cell.get('t') == 's':
                require(value is not None and value.isascii() and value.isdigit())
                value = strings[int(value)]
            elif cell.get('t') == 'inlineStr':
                inline = cell.find(X+'is')
                require(inline is not None)
                value = rich_text(inline)
            values[key] = ('cell', value)

    def passes(c):
        if c['op'] == 'sheets':
            return len(sheets) == c['count']
        if c['op'] == 'sheet':
            return c['name'] in sheets
        return values.get((c['sheet'],c['address'])) == (c['op'],c['expected'])
    return [passes(c) for c in checks]


def csv_table(raw, checks):
    limit(len(raw) <= 8 * 1024**2)
    csv.field_size_limit(8 * 1024**2)
    rows = 0
    wanted = {c['row'] for c in checks if c['op'] == 'cell'}
    cells = {}
    for rows, row in enumerate(csv.reader(io.StringIO(raw.decode('utf-8-sig'),newline=''), strict=True), 1):
        limit(rows <= 1000000 and len(row) <= 16384)
        if rows in wanted:
            cells[rows] = row
    return [rows == c['count'] if c['op'] == 'rows' else
            c['column'] <= len(cells.get(c['row'], ())) and cells[c['row']][c['column']-1] == c['expected']
            for c in checks]


def inspect_file(raw, fmt, checks):
    if fmt == 'csv':
        return csv_table(raw, checks)
    # Bound central-directory allocation before constructing ZipInfo objects.
    require(len(raw) >= 22 and raw.startswith(b'PK\x03\x04'))
    end = raw.rfind(b'PK\x05\x06', max(0, len(raw)-65557))
    require(0 <= end <= len(raw)-22)
    count,size,start,comment = struct.unpack_from('<HIIH', raw, end+10)
    limit(count <= 2048 and size <= 2 * 1024**2)
    require(start + size == end and end+22+comment == len(raw))
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        require(len(archive.infolist()) == count)
        return {'docx':word, 'pptx':presentation, 'xlsx':workbook}[fmt](Office(archive), checks)


def grade(material, stream):
    owner = material['owner']
    ids = [owner['trial_id'], owner['verification_attempt_id'], material['agent_attempt_id']]
    require(owner['kind'] == 'verification_attempt' and len(set(ids)) == 3 and all(str(UUID(i)) == i for i in ids))
    file = material['artifact']
    hashes = [material['output_sha256']] + ([file['sha256']] if file else [])
    base = dict(trial_id=ids[0], verification_attempt_id=ids[1], agent_attempt_id=ids[2],
                verifier_revision_id=material['verifier_revision_id'],
                input_artifact_sha256s=list(dict.fromkeys(hashes)), evidence_file_ids=[])

    def error(code):
        return dict(result=dict(base,outcome='verifier_error',error_code=code),reason=code)

    def failed(reason):
        return dict(result=dict(base,outcome='failed',score=0),reason=reason)

    if base['verifier_revision_id'] != REVISION or sha(Path(__file__).read_bytes()) != material['version_sha256']:
        return error('VERIFIER_VERSION_MISMATCH')
    spec = material['verifier']
    data = json.dumps([material['success_condition'],spec],sort_keys=True,ensure_ascii=False,separators=(',',':'))
    if (spec['kind'] != 'file' or material['kind'] != 'file' or
            sha(data.encode()) != material['verifier_sha256'] or spec.get('format') not in {'docx','xlsx','pptx','csv'}
            or not 1 <= len(spec.get('checks',[])) <= 16):
        return error('VERIFIER_MATERIAL_MISMATCH')
    if sha(material['output'].encode()) != hashes[0]:
        return error('OUTPUT_INTEGRITY')
    if file is None:
        return error('ARTIFACT_INTEGRITY') if stream.read(1) else failed('artifact_missing')
    if file['filename'] != spec['filename'] or not 0 <= file['size_bytes'] <= MAX_FILE:
        return error('ARTIFACT_INTEGRITY')
    raw = stream.read(file['size_bytes'])
    if len(raw) != file['size_bytes'] or sha(raw) != file['sha256'] or stream.read(1):
        return error('ARTIFACT_INTEGRITY')
    try:
        checks = inspect_file(raw, spec['format'],spec['checks'])
    except Unsupported:
        return error('VERIFIER_UNSUPPORTED')
    except (ValueError, IndexError, KeyError, ET.ParseError, zipfile.BadZipFile, csv.Error, zlib.error, EOFError):
        return failed('invalid_document')
    passed = all(checks)
    return dict(result=dict(base,outcome='passed' if passed else 'failed',score=int(passed),checks=checks),
                reason='matched' if passed else 'structure_mismatch')
