"""SaaS edge checks. Set HARNIQO_EDGE_DOCKER=1 to include offline Nginx validation."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from edge import render

IMAGE='nginx@sha256:dc5069ad14f19660b141b21236140b91656bf89bbc3e2417c70ae650cd66104c'


class Edge(unittest.TestCase):
    def setUp(self):
        self.plan=json.loads(Path(__file__).with_name('edge.example.json').read_text())

    def test_boundaries(self):
        site=render(self.plan)
        for prop in ['proxy_ssl_verify on;', 'limit_conn_zone ', 'limit_req_zone ', 'proxy_buffering off;']:
            self.assertEqual(site.count(prop),4)
        self.assertEqual(site.count('proxy_pass_request_headers off;'),2)
        self.assertEqual(site.count('location = /v1/auth/discovery'),2)
        self.assertIn('ssl_reject_handshake on;',site)

    def test_invalid_routing(self):
        first,second=self.plan['organizations']
        a,b=first['replicas']
        for patch in [dict(host=second['host']),dict(apiName=second['host']),dict(host='site;include x'),
                      dict(organizationId=second['organizationId']),dict(replicas=second['replicas']),
                      dict(replicas=[a]),dict(replicas=[a,dict(b,failureDomain=a['failureDomain'])]),
                      dict(replicas=[a,dict(b,address='127.0.0.1')]),dict(replicas=[a,dict(b,port=10023)]),
                      dict(ipConnections=501),dict(ipRequestsPerSecond=121)]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                render(dict(self.plan,organizations=[{**first,**patch},second]))

    @unittest.skipUnless(os.getenv('HARNIQO_EDGE_DOCKER')=='1','requires local Docker and pinned Nginx')
    def test_nginx(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp).resolve()
            (folder/'nginx.conf').write_text(render(self.plan))
            for org in self.plan['organizations']:
                path=folder/org['organizationId']
                path.mkdir()
                subprocess.run(['openssl','req','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
                                '-x509','-nodes','-days','1','-subj','/CN='+org['host'],
                                '-keyout',path/'edge.key','-out',path/'edge.pem'],check=True,stderr=subprocess.DEVNULL)
                (path/'api-ca.pem').write_bytes((path/'edge.pem').read_bytes())
            subprocess.run(['docker','run','--rm','--pull=never','--network=none','--entrypoint','nginx',
                            '--mount','type=bind,source='+str(folder)+',target=/etc/harniqo-edge,readonly',
                            IMAGE,'-t','-c','/etc/harniqo-edge/nginx.conf'],check=True)


if __name__=='__main__':
    unittest.main()
