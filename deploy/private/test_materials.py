import base64
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

import bundle
import materials


class TestMaterials(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.folder = self.root / 'release'
        self.folder.mkdir()
        self.runtime = self.folder / 'runtime.tar.gz'
        archive_hash = base64.b64encode(b'1' * 64).decode()
        self.files = {
            'runtime/LICENSE': b'project license',
            'runtime/node/LICENSE': b'node license',
            'runtime/pnpm-lock.yaml': ("lockfileVersion: '9.0'\npackages:\n  demo@1.0.0:\n"
                                       "    resolution: {integrity: sha512-" + archive_hash +
                                       "}\nsnapshots:\n").encode(),
            'runtime/' + bundle.REQUIREMENTS: b'sample==1.0 --hash=sha256:' + b'0' * 64,
        }
        self.package = 'runtime/node_modules/.pnpm/demo@1.0.0/node_modules/demo/'
        self.files[self.package + 'package.json'] = json.dumps(
            dict(name='demo', version='1.0.0', license='MIT')).encode()
        self.files[self.package + 'LICENSE'] = b'demo license'
        self.files[self.package + 'NOTICE.txt'] = b'demo attribution'
        self.files[self.package + 'private.js'] = b'private input must not be copied'

    def manifest(self):
        with tarfile.open(self.runtime, 'w:gz') as archive:
            for filename, data in self.files.items():
                member = tarfile.TarInfo(filename)
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
        (self.folder / 'bundle.py').write_text('raise AssertionError("must never execute")')
        info = dict(format=bundle.FORMAT, revision='1' * 40, identity='runner', images={}, node=bundle.NODE_SHA,
                    pnpm_lock=materials.sha(self.files['runtime/pnpm-lock.yaml']), harbor_lock=materials.sha(self.files['runtime/' + bundle.REQUIREMENTS]),
                    files={name: bundle.digest(self.folder / name) for name in ('bundle.py', 'runtime.tar.gz')})
        path = self.folder / 'release.json'
        path.write_text(json.dumps(info))
        return bundle.digest(path)

    def test_binds_manifest_and_keeps_only_distribution_text(self):
        expected = self.manifest()
        output = self.root / 'out'
        report = materials.inventory(self.folder, expected, output)
        self.assertEqual(report['review'], [])
        self.assertFalse(report['approved_for_distribution'])
        doc = (output / 'NOTICE.txt').read_text()
        self.assertIn('demo attribution', doc)
        self.assertNotIn('private input', doc)
        bom = json.loads((output / 'sbom.cdx.json').read_bytes())
        self.assertEqual(bom['dependencies'][0]['dependsOn'], ['node-linux-x64', 'pkg:npm/demo@1.0.0'])
        with self.assertRaises(ValueError):
            materials.inventory(self.folder, 'a' * 64, self.root / 'untrusted')
        self.runtime.write_bytes(b'corrupt')
        with self.assertRaises(ValueError):
            materials.inventory(self.folder, expected, self.root / 'changed')

    def test_missing_text_is_not_silently_approved(self):
        del self.files[self.package + 'LICENSE']
        self.files[self.package + 'README.md'] = b'## License\nMIT'
        report = materials.inventory(self.folder, self.manifest(), self.root / 'out')
        self.assertEqual(report['review'], [['pkg:npm/demo@1.0.0', 'missing-license-text']])

    def test_unlocked_npm_version_stops_export(self):
        self.files[self.package+'package.json'] = b'{"name":"demo","version":"1.0.1","license":"MIT"}'
        with self.assertRaisesRegex(ValueError, 'unlocked npm'):
            materials.inventory(self.folder, self.manifest(), self.root / 'out')

    def test_wheel_matches_name_version_hash_and_notice(self):
        (self.folder / 'wheels').mkdir()
        name = 'wheels/some_pkg-1.1-py3-none-any.whl'
        with zipfile.ZipFile(self.folder / name, 'w') as wheel:
            wheel.writestr('some_pkg-1.1.dist-info/METADATA',
                           'Name: Some_Pkg\nVersion: 1.1\nLicense-Expression: MIT\n\n')
            wheel.writestr('some_pkg-1.1.dist-info/licenses/LICENSE', 'text')
            wheel.writestr('some_pkg-1.1.dist-info/licenses/NOTICE', 'source attribution')
        checksum = bundle.digest(self.folder / name)
        lock = materials.wheel_lock('some-pkg==1.1 \\\n  --hash=sha256:' + checksum)
        meta = {'files': {name: checksum}, 'identity': 'standalone'}
        review, notices = [], []
        components = materials.wheel_materials(self.folder, meta, lock, review, notices)
        self.assertFalse(review)
        self.assertIn('source attribution', notices[0])
        self.assertEqual(components[0]['purl'], 'pkg:pypi/some-pkg@1.1')
        meta['files'][name] = 'a' * 64
        with self.assertRaisesRegex(ValueError, 'unlocked or duplicate wheel'):
            materials.wheel_materials(self.folder, meta, lock, [], [])
