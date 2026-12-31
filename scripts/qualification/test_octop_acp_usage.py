import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from guard_octop_acp import DELEGATED_PROMPT
from octop_acp_usage import attribute, digest, reconcile


def trace():
    action = dict(id='run', name='acp_runner', args=dict(message=DELEGATED_PROMPT, action='start', runner='opencode',
                                                      cwd='/evidence/workspace', max_runtime=90))
    part = dict(type='text', text=DELEGATED_PROMPT)
    outer = dict(input_tokens=30, output_tokens=7, total_tokens=37,
                 input_token_details=dict(cache_read=10), output_token_details=dict(reasoning=2))
    inner = dict(input=7, output=5, reasoning=4, cache=dict(read=12, write=1), total=29)
    return {
        'report.json': dict(outer_thread_id='thread', inner_session_id='session',
                            outer_model_calls=1, inner_model_calls=1, outer_usage=[outer], inner_usage=[inner]),
        'operator-report.json': dict(native_report_sha256=digest('native'), outer_model_calls=1, inner_model_calls=1),
        'outer-input.json': dict(thread_id='thread', prompt='delegate '+DELEGATED_PROMPT, delegated_prompt=DELEGATED_PROMPT),
        'outer-tool-actions.json': [action],
        'outer-history.json': [
            dict(id='reply', type='ai', response_metadata=dict(model_name='common'), usage_metadata=outer,
                 tool_calls=[action]), dict(type='tool', tool_call_id='run', name='acp_runner', content='receipt'),
            dict(type='human', content='delegate '+DELEGATED_PROMPT)],
        'inner-history.json': [
            dict(info=dict(role='user', id='start', sessionID='session'), parts=[part.copy()]),
            dict(info=dict(role='assistant', id='reply', parentID='start', sessionID='session',
                           providerID='harniqo', modelID='common', cost=0, tokens=inner))],
        'outer-http.json': dict(calls=[dict(model='common', status=200, request_sha256=digest('request'),
                                              target_sha256=digest('endpoint'))]),
        'inner-audit-summary.json': [
            dict(kind='request_started', request_id='request', url_sha256=digest('endpoint'),
                 expected_model_sha256=digest('common'), model_matches_expected=True, model_sha256=digest('common')),
            dict(kind='response', request_id='request', status=200, redirected=False, network_error=False,
                 response_url_sha256=digest('endpoint'))],
        'acp-observed.json': [dict(direction='outer-request', method='prompt', kwargs=dict(session_id='session', prompt=[part])),
                              dict(direction='inner-notification', method='session/update',
                                   kwargs=dict(session_id='session', update=dict(sessionUpdate='agent_message_chunk',
                                                                               content=dict(text='receipt'))))],
    }


class Ledger(unittest.TestCase):
    def setUp(self):
        self.report = digest('native')
        self.layers = attribute(trace(), self.report)

    def test_same_model_and_message_id_are_separate(self):
        outer, inner = self.layers['outer'], self.layers['inner']
        self.assertNotEqual(outer['session_sha256'], inner['session_sha256'])
        self.assertEqual(outer['tokens'], dict(input=30, output=7, total=37))
        self.assertEqual(inner['tokens'], dict(input=20, output=9, total=29))
        self.assertEqual(inner['model_evidence'], 'request_only')
        self.assertEqual(inner['cost'], dict(precision='unknown'))

    def test_incomplete_or_cross_session_trace_is_unusable(self):
        for change in [
            lambda d: d['inner-audit-summary.json'].pop(),
            lambda d: d['inner-audit-summary.json'][1].update(redirected=True),
            lambda d: d['inner-history.json'][1]['info'].update(parentID='different'),
            lambda d: d['report.json'].update(inner_session_id='thread'),
            lambda d: d['operator-report.json'].update(native_report_sha256=digest('other')),
            lambda d: d['outer-history.json'][0].update(usage_metadata={}),
            lambda d: d['report.json']['inner_usage'][0].update(total=99),
            lambda d: d['report.json']['outer_usage'][0].update(input_tokens=True),
        ]:
            data = trace()
            change(data)
            with self.assertRaises(ValueError):
                attribute(data, self.report)

    def test_other_task_cannot_supply_delegated_usage(self):
        for change in [
            lambda d: d['outer-input.json'].update(prompt='different task'),
            lambda d: d['outer-input.json'].update(delegated_prompt='different task'),
            lambda d: d['outer-tool-actions.json'][0]['args'].update(message='different task'),
            lambda d: d['acp-observed.json'][0]['kwargs']['prompt'][0].update(text='different task'),
            lambda d: d['inner-history.json'][0]['parts'][0].update(text='different task'),
            lambda d: d['outer-history.json'][1].update(name='other_tool'),
            lambda d: d['outer-history.json'][0]['response_metadata'].update(model='other_model'),
        ]:
            data = trace()
            change(data)
            with self.subTest(change=change), self.assertRaises(ValueError):
                attribute(data, self.report)

    def test_mixed_or_ambiguous_transport_and_history(self):
        for change in [
            lambda d: d['acp-observed.json'][1]['kwargs'].update(session_id='foreign'),
            lambda d: d['inner-history.json'][0]['parts'][0].update(sessionID='foreign'),
            lambda d: d['inner-history.json'][0]['parts'][0].update(messageID='different'),
            lambda d: d['outer-tool-actions.json'][0]['args'].update(runner='different'),
            lambda d: d['inner-audit-summary.json'].append(dict(kind='network_error')),
            lambda d: d['inner-audit-summary.json'][1].update(response_url_sha256=digest('other')),
            lambda d: d['inner-audit-summary.json'][0].update(expected_model_sha256=digest('other')),
            lambda d: d['inner-audit-summary.json'][0].update(model_matches_expected='false'),
            lambda d: d['inner-audit-summary.json'].reverse(),
            lambda d: d['operator-report.json'].update(outer_model_calls=True),
            lambda d: d['report.json'].update(inner_model_calls=True),
            lambda d: d['outer-http.json']['calls'][0].update(target_sha256=digest('other')),
        ]:
            with self.subTest(line=change.__code__.co_firstlineno), self.assertRaises(ValueError):
                data = trace()
                change(data)
                attribute(data, self.report)

    def test_duplicate_outer_send_is_not_a_second_model_call(self):
        data = trace()
        original = data['outer-history.json'][0]
        data['outer-history.json'].append(dict(original, id='reply-2', tool_calls=[]))
        data['report.json']['outer_usage'].append(original['usage_metadata'])
        data['outer-http.json']['calls'] *= 2
        for key in ('report.json', 'operator-report.json'):
            data[key]['outer_model_calls'] = 2
        with self.assertRaises(ValueError):
            attribute(data, self.report)

    def charge(self, role):
        layer = self.layers[role]
        return dict(native_report_sha256=self.report, session_sha256=layer['session_sha256'],
                    model_sha256=layer['model_sha256'], bill_line_sha256=digest(role), currency='CNY', amount='0.000051')

    def test_optional_independent_costs(self):
        outer = self.charge('outer')
        original = copy.deepcopy(self.layers)
        one = reconcile(self.layers, self.report, {'outer': outer})
        self.assertEqual(one['inner']['cost'], dict(precision='unknown'))
        both = reconcile(self.layers, self.report, {'outer': outer, 'inner': dict(self.charge('inner'), amount='0')})
        self.assertEqual(both['outer']['cost']['amount'], '0.000051')
        self.assertEqual(both['inner']['cost']['amount'], '0')
        self.assertEqual(self.layers, original)

    def test_total_remains_exact_across_calls(self):
        data = trace()
        token = dict(input_tokens=2**53-2, output_tokens=1, total_tokens=2**53-1)
        data['outer-history.json'].append(dict(data['outer-history.json'][0], id='second',
                                               tool_calls=[], usage_metadata=token))
        data['report.json']['outer_usage'].append(token)
        calls = data['outer-http.json']['calls']
        calls.append(dict(calls[0], request_sha256=digest('second request')))
        for name in ('report.json', 'operator-report.json'):
            data[name]['outer_model_calls'] = 2
        with self.assertRaisesRegex(ValueError, 'aggregate'):
            attribute(data, self.report)

    def test_later_bill_cannot_reuse_or_replace_a_reconciled_line(self):
        outer = self.charge('outer')
        inner = self.charge('inner')
        first = reconcile(self.layers, self.report, {'outer': outer})
        self.assertEqual(reconcile(first, self.report, {'outer': outer}), first)
        self.assertEqual(reconcile(first, self.report, {'inner': inner}),
                         reconcile(self.layers, self.report, {'outer': outer, 'inner': inner}))
        for changes in [{'inner': dict(inner, bill_line_sha256=outer['bill_line_sha256'])},
                        {'outer': dict(outer, amount='5')}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                reconcile(first, self.report, changes)
        other = digest('other native report')
        with self.assertRaises(ValueError):
            reconcile(first, other, {'inner': dict(inner, native_report_sha256=other)})

    def test_offline_report_requires_unique_keys_and_current_attempt(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / '.private/qualification/octop-acp/attempt'
            (source / 'workspace').mkdir(parents=True)
            for path in (source / 'workspace', source, *list(source.parents)[:3]):
                path.chmod(0o700)
            data = trace()
            data['report.json'].update(scope='octop-harness-acp-delegated', qualified=False, receipt_sha256=digest('receipt'))
            data['outer-history.json'][0]['content'] = 'receipt'
            data['inner-history.json'][1]['parts'] = [dict(type='text', text='receipt')]
            self.report = digest(json.dumps(data['report.json']))
            data['operator-report.json'].update(native_report_sha256=self.report, qualified=False)
            for name, item in data.items():
                (source / name).write_text(json.dumps(item))
                (source / name).chmod(0o600)
            challenge = source / 'workspace/input.txt'
            challenge.write_text('receipt')
            charges = root / 'charges.json'
            outer = json.dumps(self.charge('outer'))
            charges.write_text('{"outer":'+outer+'}')
            charges.chmod(0o600)
            command = [sys.executable, '-B', str(Path(__file__).with_name('summarize_octop_acp.py')),
                       '--root', str(root), '--source-attempt', str(source), '--charges', str(charges)]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = json.loads((root / json.loads(result.stdout)['report']).read_text())
            self.assertTrue(output['original_reports_unchanged'])
            self.assertFalse(output['original_native_qualified'])
            self.assertEqual(output['usage_layers']['outer']['cost']['amount'], '0.000051')
            self.assertEqual(output['usage_layers']['inner']['cost'], {'precision': 'unknown'})
            for invalid in ['{"outer":'+outer+',"outer":'+outer+'}',
                            '{"outer":'+outer.replace('{"native', '{"amount":"1","native')+'}']:
                charges.write_text(invalid)
                with self.subTest(invalid=invalid):
                    self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            charges.write_text('{"outer":'+outer+'}')
            challenge.write_text('unrelated task')
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertEqual(len(list(source.parent.glob('analysis-*'))), 1)

    def test_duplicate_or_misbound_bill_rejected(self):
        for change in [dict(bill_line_sha256=digest('outer')), dict(amount=-1), dict(amount='NaN'),
                       dict(currency=''), dict(native_report_sha256=digest('other')),
                       dict(session_sha256=digest('thread')), dict(model_sha256=digest('wrong'))]:
            with self.assertRaises(ValueError):
                reconcile(self.layers, self.report, dict(outer=self.charge('outer'), inner=dict(self.charge('inner'), **change)))


if __name__ == '__main__':
    unittest.main()
