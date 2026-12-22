import hashlib
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest

import source


class SourceTest(unittest.TestCase):
    def test_disallowed_material_is_rejected_without_echoing_content(self):
        for name, data in [
            ('.private/example', b'only-local'), ('.env.prod', b'only-local'),
            ('fixture.txt', b'-----BEGIN ' + b'PRIVATE KEY-----'),
            ('config.json', b'Bearer ' + b'k' * 36),
            ('fixture.txt', b'/home/' + b'example/project'),
            ('native.txt', b'C:' + br'\Users\private\work'),
            ('native.json', b'C:' + br'\\Users\\private\\work'),
            ('native.txt', b'D:' + b'/users/example/work'),
            ('evidence.json', b'eyJ' + b'b'*28 + b'.eyJ' + b'a'*23 + b'.' + b'k'*40),
            ('url.txt', b'postgresql:' + b'//sample:example@localhost/database'),
            ('file.txt', b'192.' + b'168.3.5'), ('example', b'\x00'),
        ]:
            with self.subTest(name=name), self.assertRaises(ValueError) as failure:
                source.inspect(name, data, {})
            self.assertNotIn(data.decode(), str(failure.exception))

    def test_exact_fixture_does_not_exempt_file(self):
        address = b'10.' + b'23.45.67'
        allowed = {'sample': hashlib.sha256(address).hexdigest()}
        source.inspect('sample', address, allowed)
        with self.assertRaises(ValueError):
            source.inspect('other', address, allowed)
        with self.assertRaises(ValueError):
            source.inspect('sample', address + b'8' + b'\nBearer ' + b'x' * 44, allowed)
        with self.assertRaises(ValueError):
            source.inspect('sample', address + b'\n' + address[:-1] + b'6', allowed)

    def test_export_uses_only_commit_and_round_trips_original_git_tree(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            repo = root / 'input'
            repo.mkdir()
            git = lambda *args: source.git(repo, *args)
            git('init', '-q', '--template=', '--object-format=sha1')
            for name in source.REQUIRED:
                path = repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b'original\n')
            (repo / 'start').write_text('#!/bin/sh\n')
            (repo / 'start').chmod(0o755)
            git('add', '-f', '.')
            git('-c', 'user.email=ci@example.invalid', '-c', 'user.name=CI',
                '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture')
            commit = git('rev-parse', 'HEAD').decode().strip()
            (repo / '.private').mkdir()
            (repo / '.private/key').write_bytes(b'private')
            (repo / 'README.md').write_bytes(b'uncommitted')
            report = source.export(repo, commit, root / 'one')
            self.assertEqual(report, source.export(repo, commit, root / 'two'))
            checked = source.check(repo, commit)
            self.assertEqual(checked, {key: report[key] for key in ('commit','tree','files','approved_for_distribution')})
            self.assertFalse(report['approved_for_distribution'])
            archive = root / 'one' / report['archive']
            with tarfile.open(archive) as tar:
                self.assertEqual(len(tar.getmembers()), len(source.REQUIRED) + 2)
                self.assertEqual(tar.extractfile('Harniqo/README.md').read(), b'original\n')
            restore = ['sh', Path(__file__).resolve().with_name('restore.sh'), commit]
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.run([*restore, '0' * 64, archive], cwd=root, check=True, capture_output=True)
            result = subprocess.run([*restore, report['sha256'], archive], cwd=root, check=True,
                                    capture_output=True, text=True)
            self.assertEqual(result.stdout.splitlines()[-2:], [commit, report['tree']])
            git('add', '-f', '.private/key')
            git('-c', 'user.email=ci@example.invalid', '-c', 'user.name=CI',
                '-c', 'commit.gpgSign=false', 'commit', '-qm', 'invalid')
            with self.assertRaisesRegex(ValueError, 'forbidden'):
                source.export(repo, git('rev-parse', 'HEAD').decode().strip(), root / 'rejected')
            self.assertFalse((root / 'rejected').exists())
            with self.assertRaisesRegex(ValueError, 'forbidden'):
                source.check(repo, git('rev-parse', 'HEAD').decode().strip())
