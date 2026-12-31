import json
import os
from pathlib import Path
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4
from unittest.mock import patch
import bundle
import control
import gateway
import resources
import services

HERE = Path(__file__).resolve().parent


def site(mode='standalone'):
    result = json.loads((HERE / 'site.example.json').read_text())
    if mode == 'external':
        result['identity'] = json.loads((HERE / 'external.example.json').read_text())
    return result


class Installation(unittest.TestCase):
    def setUp(self):
        self.old = os.umask(0o077)
        self.addCleanup(os.umask, self.old)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    @patch('services.time.sleep')
    @patch('services.request')
    def test_openbao_cold_start(self, request, sleep):
        request.side_effect = [ssl.SSLEOFError(), {'initialized': False}, ssl.SSLEOFError()]
        with self.assertRaises(ssl.SSLEOFError):
            services.initialize(self.root/'site', {}, self.root/'custody')
        self.assertEqual([call.args[2] for call in request.call_args_list],
                         ['sys/seal-status', 'sys/seal-status', 'sys/init'])
        sleep.assert_called_once_with(1)

    @patch('services.time.sleep')
    @patch('services.request')
    def test_openbao_readiness_preserves_tls_failures_and_retry_bound(self, request, sleep):
        request.side_effect = ssl.SSLCertVerificationError()
        with self.assertRaises(ssl.SSLCertVerificationError):
            services.ready(self.root, {})
        sleep.assert_not_called()
        request.reset_mock()
        request.side_effect = ssl.SSLEOFError()
        with self.assertRaisesRegex(ValueError, 'OpenBao startup timeout'):
            services.ready(self.root, {})
        self.assertEqual(request.call_count, 30)

    def test_external_and_standalone(self):
        subprocess.run(['openssl', 'req', '-x509', '-days', '4', '-noenc', '-newkey', 'rsa:2048',
                        '-subj', '/CN=harniqo.example.invalid', '-addext', 'subjectAltName=DNS:harniqo.example.invalid',
                        '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', self.root/'key',
                        '-out', self.root/'pem'], check=True, stderr=subprocess.DEVNULL)
        for mode in ['external', 'standalone']:
            with self.subTest(mode=mode):
                temp = self.root/mode
                subprocess.run([sys.executable, '-I', control.ROOT/'deploy/workbench/prepare.py', '--directory', temp,
                                '--database-image', bundle.IMAGES['postgres']], check=True)
                cfg = site(mode)
                control.validate(cfg, mode)
                control.write(temp/'site.json', cfg)
                control.services.prepare(temp, cfg, control.write)
                for name in ('api', 'runner', 'runner-issuer', 'identity'):
                    for ext in ('key', 'pem'):
                        control.write(temp/(name+'.'+ext), (self.root/ext).read_bytes())
                control.write(temp/'trust.pem', (self.root/'pem').read_bytes())
                control.write(temp/'broker.key', secrets.token_bytes(32))
                control.settings(temp, cfg, {'revision': 'a'*40})
                with patch.object(control, 'NODE', Path(shutil.which('node'))), patch.object(control, 'ADMIN', temp):
                    control.probe(temp, 'local')
                    if shutil.which('docker'):
                        control.services.compose(temp, cfg, bundle.IMAGES, ['config', '-q'])
                        control.compose(cfg, bundle.IMAGES, ['config', '-q'])
                        restored = dict(database='d'*64)
                        if mode=='standalone':
                            restored['identity'] = 'a'*64
                        control.compose(cfg,bundle.IMAGES,['config','-q'],restored)
                    (temp/'broker.key').write_bytes(b'x')
                    with self.assertRaises(subprocess.CalledProcessError):
                        control.probe(temp, 'local')
                member = json.loads(control.secure(temp/'seed.json'))['identities'][0]
                if mode == 'standalone':
                    user = json.loads(control.secure(temp/'realm.json'))['users'][0]
                    self.assertTrue(user['credentials'][0]['temporary'])
                    self.assertIn('UPDATE_PASSWORD', user.get('requiredActions', []))
                    self.assertEqual(member['subject'], user['id'])
                else:
                    self.assertFalse((temp/'first-login.password').exists())
                    self.assertEqual(member['subject'], cfg['identity']['subject'])
                units = control.unit_files(cfg)
                if sys.platform == 'linux' and shutil.which('systemd-analyze') and control.NODE.is_file():
                    for name, content in units.items():
                        control.write(temp/name, content)
                    verified = subprocess.run(['systemd-analyze', 'verify', '--man=no', *(temp/name for name in units)],
                                              check=True, stderr=subprocess.PIPE)
                    self.assertNotIn(b'Unknown key name', verified.stderr)
                self.assertNotIn(b'admin.', b''.join(units.values()))
                self.assertNotIn(b'runner-issuer', units[control.API])
                self.assertNotIn(b'control.database-url', units[control.RUNNER])
                self.assertNotIn(b'assets.json', units[control.HTTP])
                self.assertIn(b'HARNIQO_HARBOR_PYTHON', units[control.API])
                self.assertIn(b'RuntimeDirectoryMode=0700', units[control.API])
                self.assertIn(b'HARNIQO_MONITOR_DIRECTORY=/run/harniqo-private-api', units[control.API])
                for name, unit in units.items():
                    if name != control.API:
                        self.assertNotIn(b'HARNIQO_MONITOR_DIRECTORY', unit)
                cfg['httpPort'] = None
                self.assertNotIn(control.HTTP, control.unit_files(cfg))

    def test_only_api_projections_are_loaded(self):
        directory = self.root/'mcp'
        directory.mkdir()
        name = str(uuid4())+'.1.json'
        with patch.object(control, 'ADMIN', self.root), patch.object(control, 'UNITS', self.root):
            control.write(directory/name, dict(secret_version=1))
            control.projection_unit('up')
            target = self.root/(control.API+'.d')/'70-harniqo-mcp.conf'
            self.assertIn(f'LoadCredential={name}:{directory/name}', target.read_text())
            control.write(directory/(str(uuid4())+'.2.json'), dict(token='forbidden'))
            with self.assertRaises(ValueError):
                control.projection_unit('up')
            control.projection_unit('down')
            self.assertFalse(target.exists())
            self.assertTrue((directory/name).is_file())

    def test_grading_install_does_not_enroll(self):
        subprocess.run(['openssl', 'req', '-x509', '-days', '4', '-noenc', '-newkey', 'rsa:2048',
                        '-subj', '/CN=ca', '-keyout', self.root/'key', '-out', self.root/'ca'],
                       check=True, stderr=subprocess.DEVNULL)
        ticket = secrets.token_urlsafe(32).encode()
        control.write(self.root/'ticket', ticket)
        control.write(self.root/'channel', secrets.token_hex(32).encode())
        config = {k: str(uuid4()) for k in ['platformId', 'organizationId', 'projectId', 'executionTargetId', 'platformEpoch']}
        config.update(buildId='build', platformOrigin='https://runner.example.invalid:10068', targets=[],
                      stateDirectory=str(self.root/'state'), platformCaFile=str(self.root/'ca'),
                      tokenFile=str(self.root/'ticket'), verification=dict(
                          runnerId=str(uuid4()), capacity=1, broker=dict(directory=str(self.root/'broker'), uid=102, gid=103),
                          slots=[dict(channelKeyFile=str(self.root/'channel'), resource_id=str(uuid4()),
                                      workspace_id=str(uuid4()), revision_id=str(uuid4()), recovery_generation=1,
                                      template_id='grading', program_sha256='1'*64, configuration_sha256='2'*64)]))
        control.write(self.root/'config.json', config)
        cmd = ['node', control.ROOT/'apps/runner/supervisor/service.mjs', self.root/'config.json', '--check-install']
        subprocess.run([*cmd, 'grading'], check=True, timeout=10)
        self.assertNotEqual(subprocess.run([*cmd, 'execution'], timeout=10).returncode, 0)
        self.assertEqual((self.root/'ticket').read_bytes(), ticket)
        self.assertFalse((self.root/'state').exists())

    def test_resource_selection_and_import(self):
        sha = 'a'*64
        for invalid in ({}, {'workspace':sha}, {'manifest':sha}, {'grading':sha},
                        {'workspace':'../guest','manifest':sha}, {'browser':sha}, {'live':sha}):
            with self.assertRaises(ValueError):
                resources.inventory(invalid)
        selected = resources.inventory(dict(workspace=sha, manifest=sha, grading=resources.base.NOBLE_SHA, browser=sha))
        self.assertEqual(len(selected), 7)
        self.assertTrue(all(str(path).startswith('vm/base/') for path in selected))
        package = self.root/'package'
        package.mkdir()
        dest = self.root/'images'
        receipt = package/'resources.json'
        control.write(receipt, dict(format=resources.FORMAT, pins=dict(grading=resources.base.NOBLE_SHA), files={}))
        with self.assertRaisesRegex(ValueError,'wrong resource manifest'):
            resources.install(package, sha, dest)
        with self.assertRaisesRegex(ValueError,'partial resource'):
            resources.install(package, bundle.digest(receipt), dest)
        pins = dict(grading=resources.base.NOBLE_SHA)
        receipt.write_text(json.dumps(dict(format=resources.FORMAT, pins=pins,
                            files={str(f):sha for f in resources.inventory(pins)})))
        (package/'guest').symlink_to(self.root)
        with self.assertRaisesRegex(ValueError,'unexpected resource'):
            resources.install(package, bundle.digest(receipt), dest)
        self.assertFalse(dest.exists())

    def test_gateway_link(self):
        unit = gateway.link('192.0.2.10', 22, 'harniqo_link', 10091, 10052)
        for port in (10091, 10052):
            self.assertIn(f'-L 127.0.0.1:{port}:127.0.0.1:{port}', unit)
        self.assertIn('StrictHostKeyChecking=yes', unit)
        self.assertIn('ExitOnForwardFailure=yes', unit)
        for host, user, port in [('0.0.0.0','user',10091), ('192.0.2.10','root',10091),
                                 ('192.0.2.10','user\nExecStart=',10091),('192.0.2.10','user',10052),
                                 ('192.0.2.10','user',10023),('192.0.2.10','user',10101)]:
            with self.assertRaises(ValueError):
                gateway.link(host, 22, user, port, 10052)
        if sys.platform == 'linux' and shutil.which('systemd-analyze'):
            path = self.root/'harniqo-private-link.service'
            path.write_text(unit+'\n')
            subprocess.run(['systemd-analyze','verify','--man=no',path],check=True)
        if shutil.which('ssh'):
            command = next(line for line in unit.splitlines() if line.startswith('ExecStart='))[10:]
            checked = subprocess.run(['ssh','-G',*command.replace('%d', '/run/credentials').split()[1:]],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)
            self.assertEqual(checked.stdout.count(b'localforward '), 2)

    def test_configuration_scope(self):
        for overrides in ({'objects': {'port': 10051, 'bucket': 'abc'}},
                          {'objects': {'port': 10093, 'bucket': '*'}},
                          {'openbao': {'port': 10090}}, {'openbao': {'port': 10023}}):
            with self.assertRaises(ValueError):
                control.validate({**site(), **overrides}, 'standalone')
        legacy = site()
        del legacy['objects'], legacy['openbao']
        control.validate(legacy, 'standalone')
        self.assertNotIn(b'MCP_CONSENT', control.unit_files(legacy)[control.API])
        self.assertIn(b'MCP_CONSENT', control.unit_files(site())[control.API])
        self.assertNotIn(b'MCP_CONSENT', control.unit_files(site())[control.RUNNER])
        for key, value in [('databasePort', 10023), ('bind', '0.0.0.0'), ('httpPort', 10051),
                           ('runnerPort', 10101), ('host', 'x\nPATH=/tmp'), ('extra', 'no')]:
            with self.assertRaises(ValueError):
                control.validate({**site(), key: value}, 'standalone')
        with self.assertRaises(ValueError):
            control.validate(site(), 'external')
        target = self.root/'secret'
        control.write(target, b'x')
        (self.root/'link').symlink_to(target)
        with self.assertRaises(ValueError):
            control.secure(self.root/'link')
        target.chmod(0o640)
        with self.assertRaises(ValueError):
            control.secure(target)

    def test_single_platform_import_without_registry_names(self):
        # Docker's containerd store can identify an untagged import by the
        # linux/amd64 manifest rather than the upstream index or config.
        platform = 'sha256:d13db94ae661d517c5ed57c509a578d5ea64aae639871ba25294f4f42d83de28'
        image = dict(source=bundle.IMAGES['postgres'],config=bundle.CONFIGS['postgres'])

        def inspect(*args):
            if args[-1] != platform:
                raise subprocess.CalledProcessError(1, args)
            return json.dumps([dict(Os='linux',Architecture='amd64',Id=platform,RepoDigests=[])])

        with patch.object(bundle, 'run', side_effect=inspect):
            self.assertEqual(bundle.verify_image(image), platform)
        with patch.object(bundle, 'run', return_value=json.dumps([
                dict(Os='linux',Architecture='amd64',Id='sha256:'+'1'*64)])):
            with self.assertRaises(ValueError):
                bundle.verify_image(dict(image,id='sha256:'+'1'*64))
        with patch.object(bundle, 'run', return_value=json.dumps([
                dict(Os='linux',Architecture='arm64',Id=platform)])):
            with self.assertRaises(ValueError):
                bundle.verify_image(image)

    def test_digest_anchored_closure(self):
        (self.root/'wheels').mkdir()
        files = {}
        for name in ['bundle.py', 'postgres.tar', 'seaweed.tar', 'bao.tar', 'runtime.tar.gz', 'wheels/test-1.0-py3-none-any.whl']:
            p = self.root/name
            p.write_bytes(b'fixture')
            files[name] = bundle.digest(p)
        manifest = self.root/'release.json'
        images = {k: dict(source=bundle.IMAGES[k], config=bundle.CONFIGS[k], id=bundle.CONFIGS[k])
                  for k in ('postgres', 'seaweed', 'bao')}
        control.write(manifest, dict(format=bundle.FORMAT, revision='a'*40, identity='external', node=bundle.NODE_SHA,
                                    images=images, files=files))
        expected = bundle.digest(manifest)
        bundle.verify(self.root, expected)
        with self.assertRaises(ValueError):
            bundle.verify(self.root, '0'*64)
        extra = self.root/'wheels/untrusted.whl'
        extra.write_bytes(b'fixture')
        with self.assertRaises(ValueError):
            bundle.verify(self.root, expected)
        extra.unlink()
        payload = self.root/'postgres.tar'
        payload.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            bundle.verify(self.root, expected)
        payload.unlink()
        with self.assertRaises(ValueError):
            bundle.verify(self.root, expected)
        payload.symlink_to(self.root/'bundle.py')
        with self.assertRaises(ValueError):
            bundle.verify(self.root, expected)


if __name__ == '__main__':
    unittest.main()
