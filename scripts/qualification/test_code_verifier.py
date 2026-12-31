"""Run only in a disposable, non-root Linux test container with no network."""
import io
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'apps/runner/evaluation'))
import code_verifier as v

SPEC = json.loads((ROOT/'apps/desktop/src/renderer/dataset-code.json').read_text())['tasks'][0]['verifier']
SOLUTION = b'print(sum(x*x for x in map(int, input().split())))'


def run(source=SOLUTION, *, policy=SPEC, **changes):
    data = json.dumps(['condition',policy],ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()
    material = dict(owner=dict(kind='verification_attempt',trial_id=str(uuid4()),verification_attempt_id=str(uuid4())),
                    agent_attempt_id=str(uuid4()),verifier_revision_id=v.REVISION,
                    version_sha256=v.sha(Path(v.__file__).read_bytes()),kind='code',
                    success_condition='condition',verifier=policy,verifier_sha256=v.sha(data),
                    output='',output_sha256=v.sha(b''),
                    artifact=dict(filename=policy['filename'],size_bytes=len(source),sha256=v.sha(source)))
    return v.grade({**material,**changes},io.BytesIO(source))


def case(src, expected='', stdin=''):
    return v.test_case(src.encode(),dict(stdin=stdin,expected=expected))


class CodeVerifier(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if sys.platform!='linux' or os.geteuid()==0 or sys.version_info[:2]!=(3,12):
            raise RuntimeError('requires non-root Linux Python 3.12')
        print(sys.version,os.uname().machine)

    def test_four_desktop_examples(self):
        report=run()
        self.assertEqual(report['reason'],'matched')
        self.assertEqual(report['result']['score'],1)
        self.assertEqual(report['result']['verdicts'],['passed']*4)
        bad=run(b'print(0)')
        self.assertEqual(bad['reason'],'tests_failed')
        self.assertEqual(bad['result']['score'],0)
        self.assertEqual(bad['result']['verdicts'],['wrong_output']*2+['passed','wrong_output'])
        for field in ['stdin','expected','solution.py','condition']:
            self.assertNotIn(field,json.dumps(bad))

    def test_stdio(self):
        self.assertEqual(case("import math;print(math.isqrt(int(input())))",'5\n','25\n'),'passed')
        self.assertEqual(case('print(input())','区域\n','区域\n'),'passed')
        self.assertEqual(case('print(1)','1'),'wrong_output')
        self.assertEqual(case('print(1);raise ValueError()','1\n'),'runtime_error')
        self.assertEqual(case('def broken('),'runtime_error')
        self.assertEqual(case('import sys; print(sys.stdin.read(),end="")','A\nB\n','A\nB\n'),'passed')

    def test_new_interpreter_per_case(self):
        policy=dict(SPEC,cases=[dict(stdin=str(i),expected='0\n') for i in range(4)])
        report=run(b"import builtins; print(getattr(builtins,'counter',0)); builtins.counter=1",policy=policy)
        self.assertEqual(report['result']['verdicts'],['passed']*4)

    def test_denied_resources(self):
        # Synthetic boundary checks, no access to real user data.
        self.assertEqual(case("open('/dev/null','rb')"),'runtime_error')
        self.assertEqual(case("import os; os.pipe()"),'runtime_error')
        self.assertEqual(case("import os; print(os.environ.get('HARNIQO_TEST_ONLY'))",'None\n'),'passed')
        self.assertEqual(case("import os; os.fstat(3)"),'runtime_error')
        self.assertEqual(case("import os; os.write(0,b'x')"),'runtime_error')

    def test_limits(self):
        self.assertEqual(case("print('a'*100000)"),'output_limit')
        self.assertEqual(case("b=bytes(256*1024**2)"),'runtime_error')
        self.assertEqual(case("while True: pass"),'time_limit')
        self.assertEqual(run(b'x'*(v.MAX_SOURCE+1))['reason'],'source_limit')
        self.assertEqual(run(b'',artifact=None)['reason'],'artifact_missing')

    def test_fail_closed(self):
        with patch.object(v,'BOOTSTRAP','raise RuntimeError()'):
            self.assertEqual(run()['reason'],'VERIFIER_UNAVAILABLE')
        for change in [dict(output='wrong'),dict(version_sha256='0'*64),dict(verifier_sha256='0'*64),
                       dict(artifact=dict(filename='solution.py',size_bytes=len(SOLUTION),sha256=v.sha(b'x')))]:
            result=run(**change)['result']
            self.assertEqual(result['outcome'],'verifier_error')
            self.assertNotIn('score',result)
            self.assertNotIn('verdicts',result)


if __name__=='__main__':
    unittest.main()
