"""Check the four desktop samples against small packages. No model or VM required."""
import io
import json
from pathlib import Path
import sys
import unittest
from uuid import uuid4
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from apps.runner.evaluation import document_verifier as v
from scripts.deploy import grading_slot

TASKS = json.loads((ROOT/'apps/desktop/src/renderer/dataset-documents.json').read_text())['tasks']
RULES = {t['verifier']['format']: t['verifier'] for t in TASKS}


def rels(*links):
    content = ''.join(f'<Relationship Id="{rid}" Target="{target}" Type="{v.R[1:-1]}/{kind}"/>'
                      for rid,kind,target in links)
    return f'<Relationships xmlns="{v.REL[1:-1]}">{content}</Relationships>'


def package(path, suffix, body, parts=None):
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w', compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', f'<Types xmlns="{v.NS}package/2006/content-types">'
                   f'<Override PartName="/{path}" ContentType="application/vnd.openxmlformats-officedocument.'
                   f'{suffix}.main+xml"/></Types>')
        z.writestr('_rels/.rels', rels(('o','officeDocument',path)))
        z.writestr(path,body)
        for name,part in (parts or {}).items():
            z.writestr(name,part)
    return data.getvalue()


def run(fmt, raw, *, stream=None, spec=None, **changes):
    policy = spec or RULES[fmt]
    digest = v.sha(json.dumps(['condition',policy],ensure_ascii=False,sort_keys=True,separators=(',',':')).encode())
    material = dict(owner=dict(kind='verification_attempt',trial_id=str(uuid4()),verification_attempt_id=str(uuid4())),
                    agent_attempt_id=str(uuid4()),verifier_revision_id=v.REVISION,
                    version_sha256=v.sha(Path(v.__file__).read_bytes()),kind='file',
                    success_condition='condition',verifier=policy,verifier_sha256=digest,
                    output='',output_sha256=v.sha(b''),
                    artifact=dict(filename=policy['filename'],size_bytes=len(raw),sha256=v.sha(raw)))
    return v.grade({**material, **changes},io.BytesIO(raw if stream is None else stream))


class Documents(unittest.TestCase):
    def passed(self, fmt, raw):
        report = run(fmt,raw)
        self.assertEqual('matched',report['reason'])
        self.assertEqual([True]*len(RULES[fmt]['checks']),report['result']['checks'])
        self.assertNotIn('expected',json.dumps(report))

    def test_seed(self):
        digest = v.sha(Path(v.__file__).read_bytes())
        self.assertEqual(grading_slot.PROFILES['documents'],('document_verifier.py',v.REVISION,digest))
        self.assertIn(digest,str(grading_slot.seed(str(uuid4()),bytes(32),'documents')))
        migration = (ROOT/'apps/control-plane/workbench-store/094-document-verification.sql').read_text()
        self.assertIn(f"'{v.REVISION}','{digest}'",migration)

    def test_csv(self):
        data = '\ufeff区域,金额\r\n"东区",120\r\n西区,80\r\n'.encode()
        self.passed('csv',data)
        failed = run('csv',data.replace(b'120',b'200'))
        self.assertEqual('structure_mismatch',failed['reason'])
        self.assertEqual([True]*4+[False,True,True],failed['result']['checks'])
        self.assertEqual(0,failed['result']['score'])
        self.assertEqual('artifact_missing',run('csv',b'',artifact=None)['reason'])
        self.assertEqual('invalid_document',run('csv',b'"unterminated')['reason'])

    def test_transport_and_limits(self):
        for reason, args in [('VERIFIER_VERSION_MISMATCH',dict(version_sha256='0'*64)),
                             ('VERIFIER_MATERIAL_MISMATCH',dict(verifier_sha256='0'*64)),
                             ('ARTIFACT_INTEGRITY',dict(stream=b'ab')),
                             ('ARTIFACT_INTEGRITY',dict(stream=b'abcd')),
                             ('OUTPUT_INTEGRITY',dict(output='changed'))]:
            report = run('csv',b'abc',**args)
            self.assertEqual(reason,report['reason'])
            self.assertEqual('verifier_error',report['result']['outcome'])
            self.assertNotIn('score',report['result'])
        self.assertEqual('VERIFIER_UNSUPPORTED',run('csv',b','*16384)['reason'])

    def test_word(self):
        def row(*items):
            cells = ''.join(f'<tc><p><r><t>{s}</t></r></p></tc>' for s in items)
            return f'<tr>{cells}</tr>'
        content = row('区域','金额')+row('东区','120')+row('西区','80')
        body = (f'<document xmlns="{v.W[1:-1]}"><body><p><r><t>区域</t></r><r><t>销售简报</t></r></p>'
                f'<tbl>{content}</tbl></body></document>')
        def word(xml):
            return package('word/document.xml','wordprocessingml.document',xml)
        self.passed('docx',word(body))
        for bad in [body.replace('东区','西区'), body.replace('金额','单位')]:
            self.assertEqual('structure_mismatch',run('docx',word(bad))['reason'])
        for malformed in [b'bad zip',word('<!DOCTYPE document>'+body),word('<invalid/>'),word(body)[:-1]]:
            self.assertEqual('invalid_document',run('docx',malformed)['reason'])
        self.assertEqual('invalid_document',run('xlsx',word(body))['reason'])

    def test_workbook(self):
        ns = v.X[1:-1]
        body = (f'<workbook xmlns="{ns}" xmlns:r="{v.R[1:-1]}"><sheets>'
                '<sheet name="销售" r:id="sheet"/></sheets></workbook>')
        parts = {'xl/_rels/workbook.xml.rels':rels(('sheet','worksheet','/xl/worksheets/q.xml'),
                                                   ('strings','sharedStrings','sharedStrings.xml')),
                 'xl/sharedStrings.xml':f'<sst xmlns="{ns}"><si><r><t>东</t></r><r><t>区</t></r></si></sst>',
                 'xl/worksheets/q.xml':f'<worksheet xmlns="{ns}"><sheetData>'
                    '<row r="1"><c r="A1" t="inlineStr"><is><t>区域</t></is></c>'
                    '<c r="B1" t="inlineStr"><is><t>金额</t></is></c></row>'
                    '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2"><v>120</v></c></row>'
                    '<row r="3"><c r="A3" t="inlineStr"><is><t>西区</t></is></c><c r="B3"><v>80</v></c></row>'
                    '<row r="4"><c r="B4"><f>SUM(B2:B3)</f><v>999</v></c></row></sheetData></worksheet>'}
        def book():
            return package('xl/workbook.xml','spreadsheetml.sheet',body,parts)
        self.passed('xlsx',book())
        for path,old,new in [('xl/sharedStrings.xml','东','西'),('xl/worksheets/q.xml','金额','单位')]:
            original=parts[path]
            parts[path]=original.replace(old,new)
            self.assertEqual('structure_mismatch',run('xlsx',book())['reason'])
            parts[path]=original
        checks = [dict(op='cell',sheet='销售',address=k,expected=s)
                  for k,s in [('A2','东区'),('A3','西区'),('B4','999')]]
        self.assertEqual([True,True,False],v.inspect_file(book(),'xlsx',checks))
        parts['xl/_rels/workbook.xml.rels'] = rels(('sheet','worksheet','https://example.invalid/data'))
        self.assertEqual('invalid_document',run('xlsx',book())['reason'])

    def test_slide_order(self):
        def slide(text):
            return (f'<sld xmlns="{v.P[1:-1]}" xmlns:a="{v.A[1:-1]}"><cSld><spTree><sp><txBody>'
                    f'<a:p><a:r><a:t>{text}</a:t></a:r></a:p></txBody></sp></spTree></cSld></sld>')
        def deck(first,second,details='东区 120 元，西区 80 元，合计 200 元'):
            body = (f'<presentation xmlns="{v.P[1:-1]}" xmlns:r="{v.R[1:-1]}"><sldIdLst>'
                    f'<sldId r:id="{first}"/><sldId r:id="{second}"/></sldIdLst></presentation>')
            return package('ppt/presentation.xml','presentationml.presentation',body,{
                'ppt/_rels/presentation.xml.rels':rels(('a','slide','slides/1.xml'),('b','slide','slides/2.xml')),
                'ppt/slides/1.xml':slide(details),'ppt/slides/2.xml':slide('区域销售简报')})
        self.passed('pptx',deck('b','a'))
        self.assertEqual([True,False,False,False,False],run('pptx',deck('a','b'))['result']['checks'])
        for details in ('西区 120 元，东区 80 元，合计 200 元','东区 120 元，西区 80 元，合计 2000 元'):
            self.assertEqual('structure_mismatch',run('pptx',deck('b','a',details))['reason'])


if __name__ == '__main__':
    unittest.main()
