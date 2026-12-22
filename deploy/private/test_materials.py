import base64
from unittest.mock import patch
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

import bundle
import materials
import image_materials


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

    def test_native_files_are_bound_to_their_physical_owner(self):
        native = b'\x7fELF' + b'\0' * 8
        self.files['runtime/node/bin/node'] = native
        self.files[self.package + 'prebuilds/linux-x64/demo.node'] = native + b'extension'
        out = self.root / 'native'
        report = materials.inventory(self.folder, self.manifest(), out)
        self.assertEqual(report['native_files'], 2)
        node, demo = json.loads((out / 'sbom.cdx.json').read_bytes())['components']
        self.assertEqual(node['components'][0]['hashes'][0]['content'], materials.sha(native))
        self.assertEqual(demo['components'][0]['name'], 'prebuilds/linux-x64/demo.node')
        self.assertEqual(demo['components'][0]['hashes'][0]['content'], materials.sha(native + b'extension'))
        self.assertIn(['pkg:npm/demo@1.0.0', 'inspect-native-dependencies'], report['review'])
        self.files['runtime/unknown/tool'] = native
        with self.assertRaisesRegex(ValueError, 'unattributed native'):
            materials.inventory(self.folder, self.manifest(), self.root / 'unknown')

    def test_missing_text_is_not_silently_approved(self):
        del self.files[self.package + 'LICENSE']
        self.files[self.package + 'README.md'] = b'## License\nMIT'
        report = materials.inventory(self.folder, self.manifest(), self.root / 'out')
        self.assertEqual(report['review'], [['pkg:npm/demo@1.0.0', 'missing-license-text']])

    def test_supplements_bind_version_digest_and_original_bytes(self):
        ref = 'pkg:pypi/tokenizers@0.23.3'
        entry = materials.INDEX[ref]

        def inspect(purl=ref, digest=entry['digest']):
            review, notices = [], []
            item = materials.component(purl, 'tokenizers', purl.split('@')[-1], None, {}, review, notices,
                                       digest=digest)
            return review, notices, item

        review, notices, item = inspect()
        self.assertEqual(review, [])
        self.assertIn('Apache License', notices[0])
        self.assertEqual(item['licenses'][0]['license']['name'], 'Apache-2.0')
        for review, notices, _ in [inspect(digest='a' * 64), inspect(purl=ref + '1')]:
            self.assertEqual(len(review), 2)
            self.assertFalse(notices)
        with patch.dict(entry['notice'], sha256='0' * 64), self.assertRaisesRegex(ValueError, 'incorrect'):
            inspect()

    def test_image_packages_bound_to_config_and_layer(self):
        layer = 'sha256:' + '1' * 64
        raw = json.dumps({'rootfs': {'diff_ids': [layer]}, 'env': 'private-value'}).encode()
        config = 'sha256:' + materials.sha(raw)
        metadata = dict(imageID=config, config=base64.b64encode(raw).decode(), layers=[dict(digest=layer)])
        artifact = dict(name='test', type='apk', version='1.1', locations=[dict(layerID=layer, path='/private')])
        report = dict(source=dict(type='image', metadata=metadata), artifacts=[artifact])
        items, summary = image_materials.extract(report, 'image-a', config)
        self.assertEqual(summary['without_license_metadata'], 1)
        self.assertEqual(items[0]['bom-ref'], 'image-a-package-0')
        self.assertNotIn('private', json.dumps([items, summary]))
        with self.assertRaisesRegex(ValueError, 'config mismatch'):
            image_materials.extract(report, 'image-a', config + '1')
        artifact['locations'] = [dict(layerID='other')]
        with self.assertRaisesRegex(ValueError, 'unbound'):
            image_materials.extract(report, 'image-a', config)
        metadata['layers'] = []
        with self.assertRaisesRegex(ValueError, 'layer mismatch'):
            image_materials.extract(report, 'image-a', config)

    def test_image_tool_checked_before_execution(self):
        binary = self.root / 'syft'
        binary.write_bytes(b'wrong binary')
        with self.assertRaisesRegex(ValueError, 'unexpected Syft'):
            image_materials.inspect(binary, self.runtime, 'image-a', 'invalid')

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
            wheel.writestr('some_pkg.libs/helper.so.1', b'review bytes')
        checksum = bundle.digest(self.folder / name)
        lock = materials.wheel_lock('some-pkg==1.1 \\\n  --hash=sha256:' + checksum)
        meta = {'files': {name: checksum}, 'identity': 'standalone'}
        review, notices = [], []
        components = materials.wheel_materials(self.folder, meta, lock, review, notices)
        self.assertEqual(review, [['pkg:pypi/some-pkg@1.1','inspect-native-dependencies']])
        native = components[0]['components'][0]
        self.assertEqual(native['name'], 'some_pkg.libs/helper.so.1')
        self.assertEqual(native['hashes'][0]['content'], materials.sha(b'review bytes'))
        self.assertIn('source attribution', notices[0])
        self.assertEqual(components[0]['purl'], 'pkg:pypi/some-pkg@1.1')
        meta['files'][name] = 'a' * 64
        with self.assertRaisesRegex(ValueError, 'unlocked or duplicate wheel'):
            materials.wheel_materials(self.folder, meta, lock, [], [])
