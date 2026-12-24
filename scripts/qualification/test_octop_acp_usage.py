import copy
import unittest
from octop_acp_usage import attribute, digest, reconcile


def trace():
    action = dict(id='run', name='acp_runner', args=dict(message='read file'))
    part = dict(type='text', text='read file')
    outer = dict(input_tokens=30, output_tokens=7, total_tokens=37,
                 input_token_details=dict(cache_read=10), output_token_details=dict(reasoning=2))
    inner = dict(input=7, output=5, reasoning=4, cache=dict(read=12, write=1), total=29)
    return {
        'report.json': dict(outer_thread_id='thread', inner_session_id='session',
                            outer_model_calls=1, inner_model_calls=1, outer_usage=[outer], inner_usage=[inner]),
        'operator-report.json': dict(native_report_sha256=digest('native'), outer_model_calls=1, inner_model_calls=1),
        'outer-input.json': dict(thread_id='thread', prompt='delegate read file', delegated_prompt='read file'),
        'outer-tool-actions.json': [action],
        'outer-history.json': [
            dict(id='reply', type='ai', response_metadata=dict(model_name='common'), usage_metadata=outer,
                 tool_calls=[action]), dict(type='tool', tool_call_id='run', name='acp_runner'),
            dict(type='human', content='delegate read file')],
        'inner-history.json': [
            dict(info=dict(role='user', id='start', sessionID='session'), parts=[part.copy()]),
            dict(info=dict(role='assistant', id='reply', parentID='start', sessionID='session',
                           providerID='harniqo', modelID='common', cost=0, tokens=inner))],
        'outer-http.json': dict(calls=[dict(model='common', status=200)]),
        'inner-audit-summary.json': [
            dict(kind='request_started', request_id='request', model_matches_expected=True, model_sha256=digest('common')),
            dict(kind='response', request_id='request', status=200, redirected=False, network_error=False)],
        'acp-observed.json': [dict(direction='outer-request', method='prompt', kwargs=dict(session_id='session', prompt=[part]))],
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

    def test_duplicate_or_misbound_bill_rejected(self):
        for change in [dict(bill_line_sha256=digest('outer')), dict(amount=-1), dict(amount='NaN'),
                       dict(currency=''), dict(native_report_sha256=digest('other')),
                       dict(session_sha256=digest('thread')), dict(model_sha256=digest('wrong'))]:
            with self.assertRaises(ValueError):
                reconcile(self.layers, self.report, dict(outer=self.charge('outer'), inner=dict(self.charge('inner'), **change)))


if __name__ == '__main__':
    unittest.main()
