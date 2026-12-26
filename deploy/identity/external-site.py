"""Render a disposable external site using the actual private installer."""
import json
import os
from pathlib import Path
import subprocess
import sys

private = Path(__file__).resolve().parents[1] / 'private'
sys.path.insert(0, str(private))
import control

os.umask(0o077)
directory = Path(os.environ['HARNIQO_TEST_SITE'])
site = json.loads((private / 'site.example.json').read_text())
issuer = 'https://127.0.0.1:10055/realms/company'
site.update(host='127.0.0.1', httpPort=10056, httpsPort=10057, databasePort=10083,
            identity=dict(mode='external', issuer=issuer, audience='company-api', clientId='company-native',
                          jwks=issuer + '/protocol/openid-connect/certs', subject=os.environ['HARNIQO_TEST_EXTERNAL_SUBJECT'],
                          algorithm='RS256', profile='keycloak'))
control.validate(site, 'external')
revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
control.settings(directory, site, dict(revision=revision))
profile = json.loads((directory / 'profile.json').read_text())
bootstrap = ['node', 'deploy/workbench/bootstrap.mjs', directory]
subprocess.run([*bootstrap, directory / 'seed.json'], check=True, stdout=subprocess.DEVNULL)
subprocess.run([*bootstrap, 'deployment-permission', 'grant', profile['organizationId'],
                profile['projectId'], profile['principalId']], check=True, stdout=subprocess.DEVNULL)
