"""Prepare a private Harniqo source candidate from one exact Git commit."""
import argparse
import gzip
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile
import tempfile

REQUIRED = {'LICENSE', 'README.md', '.node-version', 'package.json', 'pnpm-lock.yaml',
            'pnpm-workspace.yaml', 'deploy/private/notices/index.json', 'CONTRIBUTING.md', 'SECURITY.md',
            'scripts/release/restore.sh', 'THIRD_PARTY_NOTICES.md', 'deploy/qualification/octop/acp-upstream-LICENSE',
            'deploy/private/notices/abstract-logging.LICENSE', 'deploy/private/notices/aws-sdk.LICENSE',
            'deploy/private/notices/fastmcp.LICENSE', 'deploy/private/notices/tokenizers.LICENSE'}
DENIED = {'.git', '.private', '.state', '.ssh', '.aws', '.venv', 'node_modules', '__pycache__'}
PATTERNS = {
    'private-key': re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----'),
    'access-token': re.compile(r'\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?|AKIA)[A-Za-z0-9_-]{20,}'),
    'bearer': re.compile(r'(?i)\bBearer\s+[A-Za-z0-9_.-]{32,}'),
    'signed-token': re.compile(r'\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}'),
    'provider-workspace': re.compile(r'https?://[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com', re.I),
}
PRIVATE = re.compile(r'(?<![\d.])(?:192\.168|10\.\d+|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+(?!\d)')
FIXTURES = Path(__file__).with_name('public-fixtures.json')


def literals(text):
    values = set(re.findall(r'/(?:Users|home)/[a-zA-Z0-9_.-]+/', text))
    values.update(re.findall(r'(?i)\b[a-z]:[\\/]+users[\\/]+[^\s\\/"<>:]+[\\/]+', text))
    values.update(re.findall(r'(?i)\bpostgres(?:ql)?://[^\s/@:]+:[^\s/@]+@[^\s/]+', text))
    for match in PRIVATE.finditer(text):
        try:
            values.add(str(ipaddress.IPv4Address(match.group())))
        except ipaddress.AddressValueError:
            continue  # e.g. a Windows SDK version
    return sorted(values)


def inspect(name, raw, fixtures):
    path = PurePosixPath(name)
    if (not re.fullmatch(r'[-_A-Za-z0-9./@]+', name) or path.is_absolute() or str(path) != name or
            '..' in path.parts or DENIED.intersection(name.lower().split('/')) or
            (path.name.lower().startswith('.env') and path.name != '.env.example') or
            path.suffix.lower() in {'.pem', '.key', '.p12', '.pfx', '.sqlite', '.log'}):
        raise ValueError('forbidden distribution path')
    if b'\0' in raw:
        raise ValueError('binary content requires review')
    text = raw.decode('utf-8')
    for reason, pattern in PATTERNS.items():
        match = pattern.search(text)
        if match:
            raise ValueError(f'{reason} in {name} line {text.count(chr(10), 0, match.start()) + 1}')
    values = literals(text)
    if values and fixtures.get(name) != hashlib.sha256('\n'.join(values).encode()).hexdigest():
        raise ValueError('review private endpoint or home literals in ' + name)


def git(repo, *args, data=None):
    return subprocess.run(['git', '--no-replace-objects', *args], cwd=repo, input=data,
                          stdout=subprocess.PIPE, check=True).stdout


def entries(repo, commit):
    listing = git(repo, 'ls-tree', '-r', '-l', '-z', commit)
    files = {}
    for record in listing.rstrip(b'\0').split(b'\0'):
        header, name = record.split(b'\t', 1)
        mode, kind, oid, size = header.split()
        if kind != b'blob' or mode not in (b'100644', b'100755') or int(size) > 8 * 1024**2:
            raise ValueError('unexpected type or oversized source')
        files[name.decode()] = (int(mode, 8) & 0o777, oid, int(size))
    if not REQUIRED <= files.keys() or sum(size for _, _, size in files.values()) > 128 * 1024**2:
        raise ValueError('missing required files or oversized tree')
    return files


def checked_files(repo, commit):
    if not re.fullmatch('[0-9a-f]{40}', commit) or git(repo, 'cat-file', '-t', commit) != b'commit\n':
        raise ValueError('expected full commit ID')
    files = entries(repo, commit)
    fixtures = json.loads(FIXTURES.read_bytes())
    request = b''.join(oid + b'\n' for _, oid, _ in files.values())
    blobs = io.BytesIO(git(repo, 'cat-file', '--batch', data=request))
    metadata = git(repo, 'cat-file', 'commit', commit)
    inspect('Harniqo.commit', metadata, {})
    yield 'Harniqo.commit', 0o644, metadata
    for name, (mode, oid, size) in files.items():
        if blobs.readline().split() != [oid, b'blob', str(size).encode()]:
            raise ValueError('unexpected Git object')
        data = blobs.read(size)
        if blobs.read(1) != b'\n':
            raise ValueError('truncated object')
        inspect(name, data, fixtures)
        yield 'Harniqo/' + name, mode, data


def summary(repo, commit, count):
    return dict(commit=commit, tree=git(repo, 'rev-parse', commit + '^{tree}').decode().strip(),
                files=count - 1, approved_for_distribution=False)


def check(repo, commit):
    return summary(repo, commit, sum(1 for _ in checked_files(repo, commit)))


def export(repo, commit, output):
    if output.exists() or output.is_symlink():
        raise FileExistsError(output)
    with tempfile.TemporaryDirectory(dir=output.parent) as work:
        stage = Path(work) / 'candidate'
        stage.mkdir(mode=0o700)
        payload = stage / f'Harniqo-{commit}.tar.gz'
        with payload.open('xb') as stream, gzip.GzipFile(filename='', mode='wb', fileobj=stream, mtime=0) as zipped, \
                tarfile.open(fileobj=zipped, mode='w|') as archive:
            def add(name, mode, data):
                info = tarfile.TarInfo(name)
                info.mode, info.size = mode, len(data)
                archive.addfile(info, io.BytesIO(data))

            count = 0
            for name, mode, data in checked_files(repo, commit):
                add(name, mode, data)
                count += 1
        with payload.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        report = dict(summary(repo, commit, count), archive=payload.name, sha256=digest)
        (stage / 'source.json').write_text(json.dumps(report, indent=2) + '\n')
        stage.rename(output)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('commit')
    parser.add_argument('output', type=Path, nargs='?')
    parser.add_argument('--check', action='store_true', help='inspect the commit without creating an archive')
    args = parser.parse_args()
    os.umask(0o077)
    if args.check == (args.output is not None):
        parser.error('specify either --check or an output directory')
    print(json.dumps(check(Path.cwd(), args.commit) if args.check else export(Path.cwd(), args.commit, args.output)))
