"""Offline attribution for the two independent ledgers of an Octop ACP probe."""
import hashlib
import re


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


def layer(runtime, session, model, served, calls, usage, outer):
    if len(calls) != len(usage) or not calls or len(set(calls)) != len(calls):
        raise ValueError('ambiguous model calls')
    measured = [counts(v, outer) for v in usage]
    inputs, outputs = map(sum, zip(*measured))
    return dict(runtime=runtime, session_sha256=digest(session), model_sha256=digest(model),
                model_evidence='response' if served else 'request_only',
                calls=len(calls), message_ids_sha256=[digest(v) for v in calls],
                tokens=dict(input=inputs, output=outputs, total=inputs+outputs),
                cost={'precision': 'unknown'})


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
            or len(prompts) != 1 or prompts[0]['session_id'] != session
            or len(actions) != 1 or actions != data['outer-tool-actions.json']
            or actions[0]['name'] != 'acp_runner' or len(tools) != 1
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
    audit = data['inner-audit-summary.json']
    sends = [a for a in audit if a['kind'] == 'request_started']
    replies = [a for a in audit if a['kind'] == 'response']
    ids = [a['request_id'] for a in sends]
    if (not outer or not inner or len(set(ids)) != len(ids)
            or sorted(ids) != sorted(a['request_id'] for a in replies)
            or any(a['status'] != 200 or a['redirected'] or a['network_error'] for a in replies)
            or any(a['status'] != 200 for a in requests)
            or not len(requests) == len(outer) == native['outer_model_calls'] == operator['outer_model_calls']
            or not len(sends) == len(inner) == native['inner_model_calls'] == operator['inner_model_calls']):
        raise ValueError('incomplete request receipts')
    outer_model = outer[0]['response_metadata']['model_name']
    inner_model = inner[0]['modelID']
    if (any(m['response_metadata']['model_name'] != outer_model
            or m['response_metadata'].get('model') not in (None, '', outer_model) for m in outer)
            or any(a['model'] != outer_model for a in requests)
            or any(m['modelID'] != inner_model or m['providerID'] != 'harniqo' for m in inner)
            or any(not a['model_matches_expected'] or a['model_sha256'] != digest(inner_model) for a in sends)
            or [m['usage_metadata'] for m in outer] != native['outer_usage']
            or [m['tokens'] for m in inner] != native['inner_usage']):
        raise ValueError('unconfirmed model or usage')
    return {
        'outer': layer('octop_harness', thread, outer_model, True, [m['id'] for m in outer], native['outer_usage'], True),
        'inner': layer('opencode', session, inner_model, False, [m['id'] for m in inner], native['inner_usage'], False),
    }


def reconcile(layers, report_hash, charges):
    """A bill line belongs to one layer only. Absence of a bill is never zero cost."""
    if not isinstance(charges, dict) or not charges or not charges.keys() <= layers.keys():
        raise ValueError('unknown charge layer')
    seen = set()
    costs = {}
    for role, row in charges.items():
        if not isinstance(row, dict) or set(row) != {
                'native_report_sha256', 'session_sha256', 'model_sha256', 'bill_line_sha256', 'amount', 'currency'}:
            raise ValueError('invalid charge fields')
        line = row['bill_line_sha256']
        if (not all(isinstance(v, str) for v in row.values())
                or row['native_report_sha256'] != report_hash
                or any(row[k] != layers[role][k] for k in ('session_sha256', 'model_sha256'))
                or not re.fullmatch(r'[a-f0-9]{64}', line) or line in seen
                or not re.fullmatch(r'[A-Z]{3}', row['currency'])
                or not re.fullmatch(r'(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?', row['amount'])):
            raise ValueError('invalid, duplicate or unbound charge')
        seen.add(line)
        costs[role] = dict(precision='reconciled', source='operator_reconciliation',
                           bill_line_sha256=line, amount=row['amount'], currency=row['currency'])
    return {role: {**v, 'cost': costs.get(role, v['cost'])} for role, v in layers.items()}
