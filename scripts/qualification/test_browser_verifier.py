"""Synthetic offline fixtures only. Use the release-pinned headless shell."""
import base64
import io
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'apps/runner/evaluation'))
import browser_verifier as v

TASK = json.loads((ROOT/'apps/desktop/src/renderer/dataset-browser.json').read_text())['tasks'][0]
BOOK = [dict(op='fill',id='topic',value='周会'),dict(op='select',id='room',value='south'),
        dict(op='click',id='remote'),dict(op='click',id='reserve')]


def run(steps=BOOK, *, html=None, checks=None, **changes):
    spec = dict(TASK['verifier'])
    page = TASK['files'][0]['base64']
    if html is not None:
        page = base64.b64encode(html.encode()).decode()
        spec['page_sha256'] = v.sha(html.encode())
    if checks:
        spec['checks'] = checks
    condition = TASK['success_condition']
    digest = v.sha(json.dumps([condition,spec],sort_keys=True,ensure_ascii=False,separators=(',',':')).encode())
    output = steps if isinstance(steps,str) else json.dumps(steps,ensure_ascii=False)
    material = dict(owner=dict(kind='verification_attempt',trial_id=str(uuid4()),verification_attempt_id=str(uuid4())),
                    agent_attempt_id=str(uuid4()),verifier_revision_id=v.REVISION,
                    version_sha256=v.sha(Path(v.__file__).read_bytes()),kind='browser',
                    success_condition=condition,verifier=spec,verifier_sha256=digest,artifact=None,
                    output=output,output_sha256=v.sha(output.encode()),page_base64=page)
    return v.grade({**material,**changes},io.BytesIO())


class BrowserVerifier(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.browser = patch.object(v,'BROWSER',os.environ.get('HARNIQO_TEST_HEADLESS_SHELL',v.BROWSER))
        cls.browser.start()
        cls.addClassCleanup(cls.browser.stop)
        print('Headless shell',v.VERSION,'sha256',v.sha(Path(v.BROWSER).read_bytes()))

    def test_page_interactions(self):
        report = run()
        self.assertEqual('matched',report['reason'])
        self.assertEqual(1,report['result']['score'])
        self.assertEqual([True]*6,report['result']['checks'])
        self.assertNotIn('receipt',str(report))
        self.assertNotIn('周会',str(report))
        missed = run(BOOK[:2]+BOOK[-1:])
        self.assertEqual('state_mismatch',missed['reason'])
        self.assertEqual([True,True,True,False,True,True],missed['result']['checks'])
        self.assertEqual(0,missed['result']['score'])

    def test_empty_input_and_safe_strings(self):
        html='<input id="topic" value="old">'
        value='引号 " and \\ with <>'
        for target in ['',value]:
            report=run([dict(op='fill',id='topic',value=target)],html=html,
                       checks=[dict(op='value',id='topic',expected=target)])
            self.assertEqual('matched',report['reason'])

    def test_blocked_or_missing_control(self):
        for html in ['<button id="reserve" disabled>ok</button>','<button id="reserve" hidden>ok</button>',
                     '<button id="reserve">ok</button><div style="position:fixed;inset:0"></div>',
                     '<button id="reserve">a</button><button id="reserve">b</button>','<p>none</p>']:
            report=run(BOOK[-1:],html=html)
            self.assertEqual('action_unavailable',report['reason'])
            self.assertNotIn('checks',report['result'])

    def test_isolated_observation_and_no_raw_answer(self):
        html='<input id="a" type="checkbox"><p hidden id="status">done</p>'
        html+='<script>document.querySelectorAll=()=>[];</script>'
        report=run([dict(op='click',id='a')],html=html,
                   checks=[dict(op='checked',id='a',expected=True),dict(op='text',id='status',expected='done'),
                           dict(op='visible',id='status',expected=False),dict(op='visible',id='missing',expected=False)])
        self.assertEqual([True,False,True,False],report['result']['checks'])

    def test_reject_invalid_actions_before_launch(self):
        with patch.object(v,'chromium',side_effect=AssertionError('must not launch')):
            for output in ['success','{"checks":[true]}',[],BOOK*9,[dict(op='click',id='a',url='external')],
                           [dict(op='eval',id='x')],[dict(op='click',id='#a')],
                           '[{"op":"fill","op":"click","id":"a"}]']:
                self.assertEqual('invalid_actions',run(output)['reason'])

    def test_broken_environment_or_binding_is_unscored(self):
        for change in [dict(page_base64='eA=='),dict(verifier_sha256='0'*64),dict(output_sha256='0'*64),
                       dict(version_sha256='0'*64)]:
            result=run(**change)['result']
            self.assertEqual('verifier_error',result['outcome'])
            self.assertNotIn('score',result)
        with patch.object(v,'VERSION','unavailable'):
            self.assertEqual('VERIFIER_VERSION_MISMATCH',run()['reason'])
        with patch.object(v,'BROWSER','/does/not/exist'):
            self.assertEqual('VERIFIER_UNAVAILABLE',run()['reason'])


if __name__=='__main__':
    unittest.main()
