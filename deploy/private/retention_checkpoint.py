"""Export cumulative removal facts to independent, restricted custody."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re

from backup_job import identifier, instant, save
from bundle import require
from control import secure
from database_backup import private, sources

HERE = Path(__file__).resolve().parent
INVENTORY = (HERE/'retention-inventory.sql').read_text()
FORMAT = 'harniqo.removals.v1'
KINDS = {'history','audit','traces','inputs','objects','comparison','experiment'}
HASH = r'[a-f0-9]{64}'


def checkpoint(server, platform, epoch):
    from recovery_authority import execute
    data = json.loads(execute(server, INVENTORY + """
      SELECT jsonb_build_object('cluster',system_identifier::text,'captured',
        to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"'),
        'entries',coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY kind,org,project,actor,resource)
          FROM removal_facts f),'[]'::jsonb)) FROM pg_control_system();
    """))
    return dict(data,format=FORMAT,platform=identifier(platform),epoch=identifier(epoch))


def verified(path, status, approval):
    require(isinstance(approval,dict) and set(approval)=={'sha256','coverage'}
            and approval['sha256']!=approval['coverage'] and
            all(isinstance(v,str) and re.fullmatch(HASH,v) and v!='0'*64 for v in approval.values()),
            'independent removal inventory and coverage evidence required')
    raw = secure(path,maximum=256*1024*1024)
    require(sha256(raw).hexdigest()==approval['sha256'], 'removal inventory digest mismatch')
    doc = json.loads(raw)
    require(isinstance(doc,dict) and set(doc)=={'format','platform','epoch','cluster','captured','entries'} and doc['format']==FORMAT
            and doc['platform']==status['platform'] and doc['epoch']==status['prior']
            and isinstance(doc['cluster'],str) and re.fullmatch('[0-9]{1,20}',doc['cluster'])
            and isinstance(doc['captured'],str) and isinstance(doc['entries'],list),
            'wrong removal inventory')
    started = status['checks']['gap/'+status['platform']]['details']['since']
    require(instant(started)<=instant(doc['captured'])<=datetime.now(timezone.utc),
            'removal inventory outside recovery window')
    for entry in doc['entries']:
        require(isinstance(entry,dict) and set(entry)=={'kind','org','project','actor','resource','floor_seq'}
                and isinstance(entry['kind'],str) and entry['kind'] in KINDS
                and type(entry['floor_seq']) is int and 0<=entry['floor_seq']<=9223372036854775807
                and (entry['floor_seq']>0)==(entry['kind']=='traces'), 'invalid removal entry')
        for field in ('org','project','actor','resource'):
            require(isinstance(entry[field],str),'invalid removal identifier')
            identifier(entry[field])
    return doc


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    os.umask(0o077)
    private(args.output.parent)
    platform=json.loads(secure(args.config/'workbench.json'))['platform']
    # Only the control database is needed, even for a bundled identity service.
    server=sources('external')['database']
    data=checkpoint(server,platform['platform_id'],platform['platform_epoch'])
    require(server==sources('external')['database'],'control database changed')
    save(args.output,data)
    raw=secure(args.output,maximum=256*1024*1024)
    require(json.loads(raw)==data,'checkpoint publication mismatch')
    print(json.dumps(dict(sha256=sha256(raw).hexdigest(),captured=data['captured'],entries=len(data['entries']))))
