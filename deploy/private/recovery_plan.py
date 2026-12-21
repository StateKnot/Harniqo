"""Bind managed workspace snapshots to the control database on both sides of PG capture."""
import argparse
from datetime import datetime, timezone
import json
import os
import tempfile
from pathlib import Path
from uuid import UUID, uuid4

import database_backup as pg
from bundle import CONFIGS, IMAGES, require, run, verify_image
from vault import read

ROWS = """
SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY workspace_id), '[]'::jsonb) FROM (
 SELECT p.organization_id,p.project_id,p.workspace_id,p.preparation_id,p.runtime_instance_id,
        p.execution_target_id,p.vm_runner_id AS runner_id,p.principal_id,p.platform_epoch,
        p.deployment_id,p.deployment_revision_id AS source_id,r.configuration_sha256 AS source_sha256,
        jsonb_build_object('source',jsonb_build_object('profile','workspace_vm',
          'harness_release_id',r.snapshot->>'harness_release_id','adapter_release_id',r.snapshot->>'adapter_release_id',
          'image_digest',r.snapshot->>'image_digest')) AS releases
 FROM harniqo.deployment_preparations p
 JOIN harniqo.deployment_configuration_revisions r
   USING(organization_id,project_id,deployment_id,deployment_revision_id)
 WHERE p.state <> 'cleaned' AND (p.vm_slot IS NOT NULL OR p.state IN ('ready','awaiting_binding'))
 {exclude}
) t
"""

QUARANTINED = """
 AND NOT EXISTS (
    SELECT FROM harniqo_recovery.review r JOIN harniqo_recovery.sites s USING(generation)
    WHERE r.kind='preparation' AND r.reference=p.preparation_id::text AND s.prior_epoch=p.platform_epoch
      AND s.activated_at IS NOT NULL AND s.evidence ? ('preparation/'||r.reference))
"""


def catalog(container, config):
    profile = read(config/'profile.json')
    platform = read(config/'workbench.json')['platform']
    restored = read(config/'deployment.json').get('recovery')
    query = ROWS.replace('{exclude}',QUARANTINED if restored else '')
    rows = json.loads(run('docker', 'exec', '-u', 'postgres', container, 'psql', '-XAtw', '-U', 'harniqo_admin',
                          '-d', 'harniqo', '-v', 'ON_ERROR_STOP=1', '-c', query))
    catalog = {}
    for binding in rows:
        require(binding['runner_id'] and binding['platform_epoch'] == platform['platform_epoch']
                and binding['organization_id'] == profile['organizationId']
                and binding['project_id'] == profile['projectId'], 'unmanaged or foreign workspace, reconcile first')
        workspace = str(UUID(binding['workspace_id']))
        require(workspace not in catalog, 'duplicate workspace')
        catalog[workspace] = binding
    return catalog


def begin(root, container, custody):
    pg.private(root)
    config = root/'config'
    platform = read(config/'workbench.json')['platform']
    started = datetime.now(timezone.utc).isoformat()
    bindings = catalog(container, config)
    point = dict(id=str(uuid4()), started=started, custody=str(UUID(custody)),
                 workspaces=sorted(bindings), platformEpoch=platform['platform_epoch'])
    with (config/'workspace-bindings.json').open('x') as stream:
        json.dump(bindings, stream, sort_keys=True)
    with (root/'point.json').open('x') as stream:
        json.dump(point, stream, sort_keys=True)
    return point


def compare(root, container):
    config = root/'config'
    bindings = read(config/'workspace-bindings.json')
    point = read(root/'point.json')
    require(bindings == catalog(container, config) and sorted(bindings) == point['workspaces'],
            'database scope changed, discard this recovery point')
    for workspace, binding in bindings.items():
        record = read(root/'workspaces'/workspace/'manifest.json')
        require(record['binding'] == binding and record['point'] == point['id'],
                'wrong execution identity or recovery point')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['begin', 'capture'])
    parser.add_argument('directory', type=Path)
    parser.add_argument('--custody')
    args = parser.parse_args()
    os.umask(0o077)
    root = args.directory
    pg.private(root)
    identity = read(root/'config/site.json')['identity']['mode']
    servers = pg.sources(identity)
    if args.action == 'begin':
        require(args.custody, 'independent custody reference required')
        print(json.dumps(begin(root, servers['database'], args.custody)))
    else:
        compare(root, servers['database'])
        image = verify_image(dict(source=IMAGES['postgres'], config=CONFIGS['postgres']))
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            stage = Path(tmp)/'postgres'
            checksum = pg.capture(stage, servers, image)
            require(servers == pg.sources(identity), 'database container changed')
            compare(root, servers['database'])
            require(not os.path.lexists(root/'postgres'), 'database destination exists')
            stage.rename(root/'postgres')
        print(checksum)
