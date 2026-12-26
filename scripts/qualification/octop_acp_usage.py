"""Offline attribution for the two independent ledgers of an Octop ACP probe."""
import hashlib
import re

from guard_octop_acp import permitted_call


def digest(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError('missing attribution identity')
    return hashlib.sha256(value.encode()).hexdigest()


def counts(sample, outer):
    if outer:
        # LangChain includes cached input and reasoning in its two totals.
        fields = sample['input_tokens'], sample['output_tokens']
    else:
        # OpenCode reports non-overlapping uncached, cache and reasoning buckets.
        fields = (sample['input'], sample['cache']['read'], sample['cache']['write'],
                  sample['output'], sample['reasoning'])
    if any(type(v) is not int or v < 0 for v in fields):
        raise ValueError('invalid token count')
    total = sample['total_tokens' if outer else 'total']
    if type(total) is not int or not 0 < total <= 2**53 - 1 or total != sum(fields):
        raise ValueError('inconsistent token count')
    return (fields if outer else (sum(fields[:3]), sum(fields[3:])))


def layer(runtime, session, model, served, calls, usage, outer, report_hash):
    if len(calls) != len(usage) or not calls or len(set(calls)) != len(calls):
        raise ValueError('ambiguous model calls')
    measured = [counts(v, outer) for v in usage]
    inputs, outputs = map(sum, zip(*measured))
    if inputs + outputs > 2**53 - 1:
        raise ValueError('unsafe aggregate token count')
    return dict(runtime=runtime, native_report_sha256=report_hash, session_sha256=digest(session), model_sha256=digest(model),
                model_evidence='response' if served else 'request_only',
                calls=len(calls), message_ids_sha256=[digest(v) for v in calls],
                tokens=dict(input=inputs, output=outputs, total=inputs+outputs),
                cost={'precision': 'unknown'})


def bound_updates(events, session):
    return all(event.get('direction') == 'inner-notification'
               and event['kwargs'].get('session_id') == session
               for event in events if event.get('method') == 'session/update')


def validate_transport(outer, audit, model):
    """Both native guards use the one approved endpoint for this probe."""
    endpoint = outer[0]['target_sha256']
    keys = [row['request_sha256'] for row in outer]
    if (not all(isinstance(key, str) and re.fullmatch('[0-9a-f]{64}', key) for key in [endpoint, *keys])
            or len(set(keys)) != len(keys)
            or any(row['target_sha256'] != endpoint or row['status'] != 200 for row in outer)):
        raise ValueError('unbound or duplicate outer request')
    pending, sent = set(), set()
    for row in audit:
        kind = row['kind']
        if kind not in ('request_started', 'response'):
            raise ValueError('incomplete inner transport')
        key = row['request_id']
        if not isinstance(key, str) or not key.strip():
            raise ValueError('invalid inner request identity')
        if kind == 'request_started':
            if (key in sent or row['url_sha256'] != endpoint or row['model_matches_expected'] is not True
                    or row['expected_model_sha256'] != model or row['model_sha256'] != model):
                raise ValueError('unbound or duplicate inner request')
            sent.add(key)
            pending.add(key)
        else:
            if (key not in pending or row['response_url_sha256'] != endpoint or row['status'] != 200
                    or row['redirected'] is not False or row['network_error'] is not False):
                raise ValueError('unbound inner response')
            pending.remove(key)
    if pending:
        raise ValueError('incomplete inner response')
    return len(sent)


def attribute(data, report_hash):
    """Use native histories, never ACP notifications or a combined session total."""
    native, operator = data['report.json'], data['operator-report.json']
    thread, session = native['outer_thread_id'], native['inner_session_id']
    outer = [m for m in data['outer-history.json'] if m['type'] == 'ai']
    inner = [m['info'] for m in data['inner-history.json'] if m['info']['role'] == 'assistant']
    users = [m for m in data['inner-history.json'] if m['info']['role'] == 'user']
    source = data['outer-input.json']
    original = [m['content'] for m in data['outer-history.json'] if m['type'] == 'human']
    prompts = [m['kwargs'] for m in data['acp-observed.json']
               if m.get('direction') == 'outer-request' and m.get('method') == 'prompt']
    actions = [call for m in outer for call in m.get('tool_calls', [])]
    tools = [m for m in data['outer-history.json'] if m['type'] == 'tool']
    if (operator['native_report_sha256'] != report_hash or thread == session
            or source['thread_id'] != thread or len(users) != 1
            or not bound_updates(data['acp-observed.json'], session)
            or any(part.get('sessionID', session) != session or part.get('messageID', msg['info']['id']) != msg['info']['id']
                   for msg in data['inner-history.json'] for part in msg.get('parts', []))
            or len(prompts) != 1 or prompts[0]['session_id'] != session
            or len(actions) != 1 or actions != data['outer-tool-actions.json']
            or not permitted_call(actions[0]) or len(tools) != 1
            or tools[0].get('name') != 'acp_runner' or tools[0]['tool_call_id'] != actions[0]['id']
            or users[0]['info']['sessionID'] != session
            or any(m['sessionID'] != session or m['parentID'] != users[0]['info']['id'] for m in inner)):
        raise ValueError('unbound ACP session or tool')
    delegated = source.get('delegated_prompt')
    inner_text = ''.join(p['text'] for p in users[0]['parts'] if p['type'] == 'text')
    if (not isinstance(delegated, str) or not delegated.strip()
            or original != [source['prompt']] or delegated not in source['prompt']
            or actions[0]['args']['message'] != delegated
            or prompts[0]['prompt'] != [dict(type='text', text=delegated)]
            or inner_text != delegated):
        raise ValueError('unbound delegated prompt')
    requests = data['outer-http.json']['calls']
    if (not outer or not inner or len(requests) != len(outer) or data['outer-http.json'].get('auth_failed', False) is not False):
        raise ValueError('incomplete request receipts')
    outer_model = outer[0]['response_metadata']['model_name']
    inner_model = inner[0]['modelID']
    inner_count = validate_transport(requests, data['inner-audit-summary.json'], digest(inner_model))
    for field, count in [('outer_model_calls', len(outer)), ('inner_model_calls', len(inner))]:
        if not 1 <= count <= 4 or any(type(r[field]) is not int or r[field] != count for r in (native, operator)):
            raise ValueError('unbound model call count')
    if (any(m['response_metadata']['model_name'] != outer_model
            or m['response_metadata'].get('model') not in (None, '', outer_model) for m in outer)
            or any(a['model'] != outer_model for a in requests)
            or any(m['modelID'] != inner_model or m['providerID'] != 'harniqo' for m in inner)
            or inner_count != len(inner)
            or [m['usage_metadata'] for m in outer] != native['outer_usage']
            or [m['tokens'] for m in inner] != native['inner_usage']):
        raise ValueError('unconfirmed model or usage')
    return {
        'outer': layer('octop_harness', thread, outer_model, True, [m['id'] for m in outer], native['outer_usage'], True, report_hash),
        'inner': layer('opencode', session, inner_model, False, [m['id'] for m in inner], native['inner_usage'], False, report_hash),
    }


def reconcile(layers, report_hash, charges):
    """A bill line belongs to one layer only. Absence of a bill is never zero cost."""
    if not isinstance(charges, dict) or not charges or not charges.keys() <= layers.keys():
        raise ValueError('unknown charge layer')
    if any(layer.get('native_report_sha256') != report_hash for layer in layers.values()):
        raise ValueError('layer belongs to another report')
    costs = {role: layer['cost'] for role, layer in layers.items()}
    for role, row in charges.items():
        if not isinstance(row, dict) or set(row) != {
                'native_report_sha256', 'session_sha256', 'model_sha256', 'bill_line_sha256', 'amount', 'currency'}:
            raise ValueError('invalid charge fields')
        line = row['bill_line_sha256']
        if (not all(isinstance(v, str) for v in row.values())
                or row['native_report_sha256'] != report_hash
                or any(row[k] != layers[role][k] for k in ('session_sha256', 'model_sha256'))
                or not re.fullmatch(r'[a-f0-9]{64}', line)
                or not re.fullmatch(r'[A-Z]{3}', row['currency'])
                or not re.fullmatch(r'(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?', row['amount'])):
            raise ValueError('invalid, duplicate or unbound charge')
        updated = dict(precision='reconciled', source='operator_reconciliation',
                       bill_line_sha256=line, amount=row['amount'], currency=row['currency'])
        if costs[role]['precision'] != 'unknown' and costs[role] != updated:
            raise ValueError('conflicting charge for reconciled layer')
        costs[role] = updated
    lines = [cost['bill_line_sha256'] for cost in costs.values() if cost['precision'] == 'reconciled']
    if len(set(lines)) != len(lines):
        raise ValueError('duplicate charge across layers')
    return {role: {**v, 'cost': costs[role]} for role, v in layers.items()}
