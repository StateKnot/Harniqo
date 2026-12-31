"""Offline Judge receipt validation. The guest has neither network nor provider credentials."""
import hashlib
import json
from pathlib import Path
from uuid import UUID

REVISION = '0e977841-e69f-4674-a490-8c76298e4fda'
MAX_FILE = 0


def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError()
    return obj


def sha(data):
    return hashlib.sha256(data).hexdigest()


def grade(material, stream):
    owner = material['owner']
    ids = [owner['trial_id'], owner['verification_attempt_id'], material['agent_attempt_id']]
    if owner['kind'] != 'verification_attempt' or len(set(ids)) != 3 or any(str(UUID(i)) != i for i in ids):
        raise ValueError()
    base = dict(trial_id=ids[0], verification_attempt_id=ids[1], agent_attempt_id=ids[2],
                verifier_revision_id=material['verifier_revision_id'],
                input_artifact_sha256s=[material['output_sha256']], evidence_file_ids=[])

    def error(code):
        return dict(result=dict(base, outcome='verifier_error', error_code=code), reason=code)

    if base['verifier_revision_id'] != REVISION or sha(Path(__file__).read_bytes()) != material['version_sha256']:
        return error('VERIFIER_VERSION_MISMATCH')
    spec = material['verifier']
    data = json.dumps([material['success_condition'], spec], sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    if (spec['kind'] != 'judge' or material['kind'] != 'judge' or material['artifact'] is not None
            or sha(data.encode()) != material['verifier_sha256'] or not 1 <= len(spec['rubric']) <= 8):
        return error('VERIFIER_MATERIAL_MISMATCH')
    if sha(material['output'].encode()) != material['output_sha256']:
        return error('OUTPUT_INTEGRITY')
    reply = material['judge_reply']
    if reply.get('error') in ('JUDGE_ROUTE_MISMATCH', 'JUDGE_INVALID_REPLY', 'VERIFIER_UNAVAILABLE'):
        return error(reply['error'])
    try:
        if reply['model'] != spec['model'] or reply['profile_id'] != spec['profile_id']:
            return error('JUDGE_ROUTE_MISMATCH')
        value = json.loads(reply['content'], object_pairs_hook=unique)
        if not isinstance(value, dict) or set(value) != {'checks'}:
            raise ValueError()
        checks = value['checks']
        if (not isinstance(checks, list) or len(checks) != len(spec['rubric'])
                or any(type(x) is not bool for x in checks)):
            raise ValueError()
    except (KeyError, ValueError, TypeError, RecursionError):
        return error('JUDGE_INVALID_REPLY')
    ok = all(checks)
    return dict(result=dict(base, outcome='passed' if ok else 'failed', score=int(ok), checks=checks),
                reason='matched' if ok else 'rubric_mismatch')
