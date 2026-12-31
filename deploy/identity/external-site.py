"""Render a disposable external site using the actual private installer."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

private = Path(__file__).resolve().parents[1] / 'private'
sys.path.insert(0, str(private))
import control
from bundle import IMAGES

os.umask(0o077)
directory = Path(os.environ['HARNIQO_TEST_SITE'])
site = json.loads((private / 'site.example.json').read_text())
issuer = 'https://127.0.0.1:10055/realms/company'
site.update(host='127.0.0.1', httpPort=10056, httpsPort=10057, databasePort=10083,
            identity=dict(mode='external', issuer=issuer, audience='company-api', clientId='company-native',
                          jwks=issuer + '/protocol/openid-connect/certs', subject=os.environ['HARNIQO_TEST_EXTERNAL_SUBJECT'],
                          algorithm='RS256', profile='keycloak'))
files = os.environ.get('HARNIQO_TEST_EXTERNAL_FILES') == '1'
if files:
    site.pop('openbao')
control.validate(site, 'external')
revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
control.settings(directory, site, dict(revision=revision))
profile = json.loads((directory / 'profile.json').read_text())
bootstrap = ['node', 'deploy/workbench/bootstrap.mjs', directory]
subprocess.run([*bootstrap, directory / 'seed.json'], check=True, stdout=subprocess.DEVNULL)
subprocess.run([*bootstrap, 'deployment-permission', 'grant', profile['organizationId'],
                profile['projectId'], profile['principalId']], check=True, stdout=subprocess.DEVNULL)

session = ['node', 'apps/control-plane/workbench-access/qualify-session.mjs']
if not files:
    os.execvp('node', session)

control.write(directory / 'site.json', site)
control.services.prepare(directory, site, control.write)
project = 'harniqo-m207-' + secrets.token_hex(8)
repository, digest = IMAGES['seaweed'].split('@')
repository = os.environ.get('HARNIQO_TEST_SEAWEED_REPOSITORY', repository)


def compose(*args):
    control.services.compose(directory, site, {'seaweed': repository + '@' + digest}, args, project,
                             subnets={'seaweed': '192.0.2.216/29'})


try:
    compose('up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '100')
    subprocess.run(['node', 'deploy/private/check.mjs', directory, 'objects'], check=True, timeout=90)
    sys.exit(subprocess.run(session, timeout=120).returncode)
finally:
    compose('down', '--volumes')
